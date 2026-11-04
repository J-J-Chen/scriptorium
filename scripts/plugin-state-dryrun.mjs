#!/usr/bin/env node
// The plugin-state dry run (phase 3 increment 3.3, Move checklist M1,
// docs/agents/plugins.md): the state every plugin in this checkout would come up
// in on the owner's primary instance, before the merge that would restart it.
//
//   node scripts/plugin-state-dryrun.mjs [--plist <file>] [--env-file <file> ...]
//     [--settings-url <url> [-H <header> | -H @<file>] ... | --settings-file <file>]
//     [--root <dir>]
//
//   --plist <file>         The process layer: the plist's EnvironmentVariables
//                          (/usr/libexec/PlistBuddy -x), keeping only
//                          REPORT_VIEWER_*, SCRIPTORIUM_* and REPORTS_DIR. With
//                          no --plist the process layer is empty: no plist is
//                          ever read unless it is named here.
//   --env-file <file>      The file layer, read as the boot reads its env files
//                          (repeatable; an earlier file wins a key). None by
//                          default. Node itself checks that the file exists
//                          (`<file>: not found`, exit 9) before this script runs,
//                          but never loads it into process.env (as with
//                          scripts/config-gen.mjs).
//   --settings-url <url>   settings.json as GET /api/settings answers it (each
//                          row's `stored`); loopback hosts only. -H/--header adds
//                          a request header the curl way: "Name: value", or
//                          @<file> of such lines (the state dir's
//                          api-token.header). Values are sent, never printed.
//   --settings-file <file> settings.json itself, or a saved /api/settings answer.
//   --root <dir>           The checkout whose plugins/ are read (default: this one).
//
// It runs plugin-host.js's resolvePluginStates over every manifest
// (plugins-index.mjs loadPlugins: manifests only, no server module) with mode
// "primary" and this machine's caps.static (capabilities.js's stat-only static
// pass over the resolved env, the primary's agent rules and this shell's PATH)
// and prints [{id, state, reason, features: {<name>: {state, reason}}}] as JSON,
// in plugin order: `[]` with no plugins. It never prints a value: ids, states
// and reasons only, and a reason that would quote a path- or token-like value
// from the layers above has it replaced by <value>. Read-only: it writes
// nothing, spawns only PlistBuddy, and talks only to the settings URL.
//
// Exit 0; 1 when it cannot run (a manifest that fails to load, an input it
// cannot read, a settings URL that does not answer 200 JSON); 2 usage.
// doctor.mjs reports the same rows for the instance this shell would start
// (configAdapter, settingsAdapter, pluginStates below).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCapabilities } from "../capabilities.js";
import {
  CANONICAL_PREFIX, LEGACY_PREFIX, envView, parseEnvText, prefixTwin, resolveConfig, settingsValue, spellingIndex,
} from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { resolvePluginStates } from "../plugin-host.js";
import { loadPlugins } from "./plugins-index.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLIST_BUDDY = "/usr/libexec/PlistBuddy";
const FETCH_TIMEOUT_MS = 5000;
export const USAGE = [
  "usage: node scripts/plugin-state-dryrun.mjs [--plist <file>] [--env-file <file> ...]",
  "         [--settings-url <url> [-H <header> | -H @<file>] ... | --settings-file <file>] [--root <dir>]",
].join("\n");
const HELP = `${USAGE}

Predicts each plugin's state on the primary instance (mode primary, this
machine's capabilities) from the plist's REPORT_VIEWER_*/SCRIPTORIUM_*/REPORTS_DIR
variables, the env files and settings.json, and prints
[{id, state, reason, features}] as JSON ([] with no plugins). Never prints a
value. See the header of scripts/plugin-state-dryrun.mjs.
`;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

// --- the layers ---------------------------------------------------------------

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function xmlText(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity) => (entity[0] === "#"
    ? String.fromCodePoint(entity[1] === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1)))
    : XML_ENTITIES[entity]));
}

// The string entries of the outermost <dict> in a plist's XML (PlistBuddy -x's
// answer for one dict). A value of another type is skipped: launchd hands a
// process only strings.
export function parsePlistDict(xml) {
  const text = String(xml ?? "");
  const open = text.indexOf("<dict>");
  const close = text.lastIndexOf("</dict>");
  const out = {};
  if (open < 0 || close < open) return out;
  const body = text.slice(open + "<dict>".length, close);
  const entry = /<key>([\s\S]*?)<\/key>\s*(?:<string>([\s\S]*?)<\/string>|<string\s*\/>|<(\w+)\s*\/>|<(\w+)\b[^>]*>[\s\S]*?<\/\4>)/g;
  for (let match = entry.exec(body); match; match = entry.exec(body)) {
    const isString = match[2] !== undefined || (match[3] === undefined && match[4] === undefined);
    if (isString) out[xmlText(match[1])] = xmlText(match[2] ?? "");
  }
  return out;
}

// What the dry run keeps of the plist's variables: the app's own names.
export function keepPlistEnv(vars) {
  return Object.fromEntries(Object.entries(vars).filter(([name, value]) => typeof value === "string"
    && (name.startsWith(LEGACY_PREFIX) || name.startsWith(CANONICAL_PREFIX) || name === "REPORTS_DIR")));
}

// The plist's EnvironmentVariables ({} when it sets none). Throws when the file
// is not there or PlistBuddy cannot read it.
export function readPlistEnv(file) {
  if (!fs.existsSync(file)) throw new Error(`no plist at ${file}`);
  let xml;
  try {
    xml = execFileSync(PLIST_BUDDY, ["-x", "-c", "Print :EnvironmentVariables", file], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: FETCH_TIMEOUT_MS,
    });
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error(`${PLIST_BUDDY} is not on this machine (macOS only)`);
    if (/Does Not Exist/.test(`${error?.stdout || ""}${error?.stderr || ""}`)) return {};
    throw new Error(`${PLIST_BUDDY} could not read ${file}`);
  }
  return parsePlistDict(xml);
}

// The file layer as config.js's loadLocalEnvFiles builds it from env files'
// texts (highest priority first): each file parsed whole, the first line of a
// spelling wins, both spellings a file wrote kept as written (the loader picks
// the canonical one), and a key an earlier file set, in either spelling, skipped.
export function fileLayerOf(texts) {
  const out = {};
  const taken = new Set();
  for (const text of texts) {
    const entries = new Map();
    for (const [name, value] of parseEnvText(text)) {
      const internal = name.startsWith(CANONICAL_PREFIX) && name.length > CANONICAL_PREFIX.length ? prefixTwin(name) : name;
      const canonical = internal.startsWith(LEGACY_PREFIX) && internal.length > LEGACY_PREFIX.length ? prefixTwin(internal) : null;
      let entry = entries.get(internal);
      if (!entry) entries.set(internal, (entry = { internal, canonical }));
      const slot = name === canonical ? "canonicalValue" : "internalValue";
      if (entry[slot] === undefined) entry[slot] = value;
    }
    for (const entry of entries.values()) {
      if (taken.has(entry.internal)) continue;
      taken.add(entry.internal);
      if (entry.canonicalValue !== undefined) out[entry.canonical] = entry.canonicalValue;
      if (entry.internalValue !== undefined) out[entry.internal] = entry.internalValue;
    }
  }
  return out;
}

// --- the resolver's inputs (plugin-host.js's adapters) -----------------------

const secretKeys = (schema) => new Set(schema.filter((row) => row.secret === true).map((row) => row.key));

// The config adapter over a resolveConfig result (resolved with `settings: {}`,
// the boot's env layers). value() never answers a credential row.
export function configAdapter(resolved, schema = SCHEMA) {
  const secrets = secretKeys(schema);
  const index = spellingIndex(schema);
  return Object.freeze({
    value: (key) => (secrets.has(key) ? undefined : resolved.values[key]),
    source: (key) => resolved.sources[key] ?? "none",
    keyOf: (env) => index.get(env)?.key ?? null,
    spelling: (key) => resolved.spellings?.[key]?.name,
  });
}

// The settings adapter: {value(key), values()} over a GET /api/settings answer
// (its rows' `stored`), a settings.json document, or nothing (null).
export function settingsAdapter(input) {
  if (input && Array.isArray(input.rows)) {
    const stored = new Map(input.rows.filter((row) => row && typeof row.key === "string" && row.stored != null)
      .map((row) => [row.key, row.stored]));
    return Object.freeze({ value: (key) => stored.get(key), values: () => [...stored.values()] });
  }
  const doc = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const leaves = [];
  const walk = (node) => {
    if (node && typeof node === "object") for (const value of Object.values(node)) walk(value);
    else if (node != null) leaves.push(node);
  };
  walk(doc);
  return Object.freeze({ value: (key) => settingsValue(doc, key), values: () => leaves });
}

// Replaces, in a reason, any path- or token-like value (8+ characters, or one
// with a "/") from `values`: a guard's free-text reason can never carry one out.
export function valueRedactor(values) {
  const forms = new Set();
  for (const value of values) {
    if (typeof value !== "string") continue;
    for (const form of [value, value.trim()]) if (form.length >= 3 && (form.length >= 8 || form.includes("/"))) forms.add(form);
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return (text) => ordered.reduce((out, form) => out.split(form).join("<value>"), String(text ?? ""));
}

// resolvePluginStates' Map as printable rows: ids, states and reasons.
export function pluginStateRows(results, redact = (text) => text) {
  return [...results].map(([id, result]) => ({
    id,
    state: result.state,
    reason: redact(result.reason),
    features: Object.fromEntries(Object.entries(result.features || {})
      .map(([name, feature]) => [name, { state: feature.state, reason: redact(feature.reason) }])),
  }));
}

// Every manifest's row for one instance: `resolved` is resolveConfig's result
// over its env layers (settings: {}), `settings` a settingsAdapter, `caps`
// createCapabilities' result (or its static view), `redactValues` the raw
// values the reasons must not quote.
export function pluginStates({ manifests, resolved, settings, caps, mode, schema = SCHEMA, redactValues = [] }) {
  const results = resolvePluginStates({ manifests, config: configAdapter(resolved, schema), settings, caps, mode });
  return pluginStateRows(results, valueRedactor([...redactValues, ...settings.values()]));
}

// This shell's PATH without what `npm run` prepends.
function shellPath(env = process.env) {
  return String(env.PATH || "").split(path.delimiter).filter((dir) => dir && !/node_modules[/\\]\.bin$/.test(dir))
    .join(path.delimiter);
}

// The dry run proper: the primary's rows from its layers. `caps` defaults to
// this machine's static pass over the resolved env (the primary's agent rules).
export function dryRun({ manifests, processEnv = {}, fileEnv = {}, settings = null, caps = null, schema = SCHEMA }) {
  const mode = "primary";
  const resolved = resolveConfig({ processEnv, fileEnv, settings: {}, schema, mode });
  const view = caps ?? createCapabilities({
    env: envView(schema.filter((row) => row.secret !== true), resolved), platform: process.platform, liveInstance: true,
    pathValue: shellPath(),
  });
  return pluginStates({
    manifests, resolved, settings: settingsAdapter(settings), caps: view, mode, schema,
    redactValues: [...Object.values(processEnv), ...Object.values(fileEnv)],
  });
}

// --- the CLI --------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = { plist: null, envFiles: [], settingsUrl: null, settingsFile: null, headers: [], root: CHECKOUT, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const takesValue = ["--plist", "--env-file", "--settings-url", "--settings-file", "-H", "--header", "--root"].includes(arg);
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (!takesValue) return { error: `unknown argument ${JSON.stringify(arg)}` };
    if (i + 1 >= argv.length || argv[i + 1] === "") return { error: `${arg} needs a value${arg === "--plist" ? " (is $PL set?)" : ""}` };
    i += 1;
    const value = argv[i];
    if (arg === "--plist") opts.plist = value;
    else if (arg === "--env-file") opts.envFiles.push(value);
    else if (arg === "--settings-url") opts.settingsUrl = value;
    else if (arg === "--settings-file") opts.settingsFile = value;
    else if (arg === "--root") opts.root = path.resolve(value);
    else opts.headers.push(value);
  }
  if (opts.settingsUrl && opts.settingsFile) return { error: "give --settings-url or --settings-file, not both" };
  if (opts.headers.length && !opts.settingsUrl) return { error: "-H goes with --settings-url" };
  if (opts.settingsUrl) {
    let url;
    try {
      url = new URL(opts.settingsUrl);
    } catch {
      return { error: "--settings-url is not a URL" };
    }
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) {
      return { error: "--settings-url must be http:// on a loopback host (127.0.0.1, localhost, [::1])" };
    }
  }
  return opts;
}

function readText(file, what) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`cannot read ${what} ${file} (${error?.code || error?.message || error})`);
  }
}

// -H values as a headers object: "Name: value", or @file of such lines.
export function parseHeaders(specs, read = (file) => readText(file, "header file")) {
  const headers = {};
  for (const spec of specs) {
    const lines = spec.startsWith("@") ? read(spec.slice(1)).split(/\r?\n/).filter((line) => line.trim()) : [spec];
    for (const line of lines) {
      const colon = line.indexOf(":");
      const name = colon > 0 ? line.slice(0, colon).trim() : "";
      if (!HEADER_NAME_RE.test(name)) throw new Error(`a header is "Name: value"${spec.startsWith("@") ? ` (in ${spec.slice(1)})` : ""}`);
      headers[name.toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return headers;
}

async function fetchSettings(url, headers) {
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`GET ${url} failed (${error?.cause?.code || error?.name || "error"})`);
  }
  if (!response.ok) throw new Error(`GET ${url} answered HTTP ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error(`GET ${url} did not answer JSON`);
  }
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) {
    process.stderr.write(`plugin-state-dryrun: ${opts.error}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  const plugins = await loadPlugins(opts.root);
  const processEnv = opts.plist ? keepPlistEnv(readPlistEnv(opts.plist)) : {};
  const fileEnv = fileLayerOf(opts.envFiles.map((file) => readText(file, "env file")));
  let settings = null;
  if (opts.settingsUrl) settings = await fetchSettings(opts.settingsUrl, parseHeaders(opts.headers));
  else if (opts.settingsFile) {
    try {
      settings = JSON.parse(readText(opts.settingsFile, "settings file"));
    } catch (error) {
      throw error instanceof SyntaxError ? new Error(`${opts.settingsFile} is not JSON`) : error;
    }
  }
  const rows = dryRun({ manifests: plugins.map((plugin) => plugin.manifest), processEnv, fileEnv, settings });
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  return 0;
}

function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`plugin-state-dryrun: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
