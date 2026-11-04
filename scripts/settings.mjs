// `node scripts/settings.mjs`: STATE_DIR/settings.json, the owner's settings
// (phase 2 increment 2.9a; config/settings.js, docs/agents/settings.md), from
// the shell: the file a boot would create, how a running server's settings
// compare with what it runs on now, and one setting read or changed. It never
// imports server.js, and config.js only for the default state dir (as
// secrets.mjs does). Read-only except `set`; it never prints a credential.
//
//   preview [--state-dir d] [--env-file f]... [--plist p] [--launchd-base] [--mode m]
//     Read-only. The settings.json a boot would create in that state dir, as
//     the server computes it (config/settings.js computeCreation): adopt-current
//     when workspaces.json exists there, else first-run. One line per settings
//     row, in schema order:
//       <key>  <value-json>  <rule>
//     rule: `process <SPELLING>`, `file <SPELLING> (<file>)` or `default` for
//     adopt-current, which copies what the row resolves to from the env alone;
//     `default` for first-run, which writes each default (naming an env line
//     that still overrides it); `configured (<credential key>=<source> ...)`
//     for the credential-backed four (Gmail and Calendar read the Google
//     client pair and the refresh token, Calendar its calendar scope too);
//     `not created (unset: the default)` (value null) for a row no creation
//     writes (settingsCreate false: logging.maxBytes, agents.stateMode,
//     integrations.usage.enabled).
//     Then `migratedFrom=<adopt-current|first-run> (...)`, `budgets.preset=<p>
//     (<rule>: ...)` (the budget preset a boot resolves there and records,
//     config/budgets.js, 5.13), whether
//     settings.json exists (a boot creates it only when it is missing, or
//     corrupt and moved aside) and the inputs. The process layer: with --plist
//     the plist's EnvironmentVariables (plutil), with --launchd-base launchd's
//     own names (HOME USER LOGNAME SHELL TMPDIR PATH) under them; neither:
//     this shell's env, less npm's names and the names the server exports into
//     its shells (scripts/config-gen.mjs's rule). The file layer: the
//     --env-file files (earlier files win; node itself stops with exit 9 on
//     one that does not exist, before this script runs, and never loads it),
//     else the process layer's SCRIPTORIUM_ENV_FILES, else this checkout's
//     .env.local then .env.
//     Credentials: a read-only SecretStore on the state dir's secrets.json over
//     those layers, judged by config.js integrationConfigured's rule (a
//     non-primary without the live-Slack opt-in reads Slack as suppressed, as
//     the server's wall does; its loopback probe seam is not modelled). --mode
//     is the instance mode the layers are judged in: default the process
//     layer's SCRIPTORIUM_MODE, else primary.
//
//   compare [--port p] [--state-dir d]
//     Read-only GETs of a running server's /api/settings, /api/settings/status
//     and /api/config. One line per settings row:
//       <key>  settings=<stored-json>  effective-now=<json>  <source>  match|MISMATCH|n/a
//     effective-now is what the server runs on now: /api/config's features
//     value for the row (agentFork as on/off), webglTerminals for
//     terminal.webgl, the status route's `configured` for the credential-backed
//     four. The verdict compares it with the row's live value (process > file
//     > settings > default), what 2.9b gates on: a row an env line decides
//     (source process or file) is never a MISMATCH (the env keeps winning), a
//     path row only when a stored path resolves elsewhere, and
//     integrations.reportWatch.enabled is n/a while no reports root is set (the
//     watcher is off either way) and env-decided while an env line sets
//     REPORTS_DIR (the plugin's alias beats the stored value, 3.13). n/a also when the server reports no
//     effective value. Last line: `<n> mismatch(es) on rows without an env
//     override`. Exit 0 whatever it finds. Path rows compare as set resolves
//     them (~ is HOME, relative against this shell's cwd).
//
//   get <key> [--state-dir d] [--port p]
//     A running server: `<key> value=<json> source=<s> stored=<json>` from
//     GET /api/settings. Else settings.json's own entry: `<key> stored=<json>`
//     (null when unset); no settings.json exits 1. A --port while no live
//     server.lock names a server (none or stale) exits 1, never the file.
//
//   set <key> <value> [--state-dir d] [--port p]
//     <value> is JSON when it parses and the row takes it (true, "text",
//     null), else the raw text as an env line would read it (1, on, ac); null
//     or a blank string unsets the key (its default applies). Checked against
//     the row first (exit 2 when it takes neither), and sent or stored as the
//     row's typed value; a path row's as this shell means it: a leading ~ (or
//     ~/) is HOME, the rest resolved against the cwd, so the absolute path is
//     what goes out (~name exits 2). A running server: PATCH /api/settings,
//     which decides as for the Settings page; prints `set <key> (server)`
//     (or `<key> unchanged (server)`) and, on stderr, that a restart applies
//     it. Its 409
//     setting-overridden (an env line in the server's environment decides the
//     key) exits 3, a 400 exits 2, anything else (409 settings-newer too) 1.
//     No running server: refused (exit 1) while settings.json does not exist,
//     since a file written now would stop the boot's adopt-current creation
//     for good (start the server once); refused (exit 3) while a line in this
//     shell's env or an env file decides the key (a blank one too: the store's
//     rule); else written under settings.json.lock
//     (config/file-lock.js, waiting up to 5 s for another writer), read again
//     under the lock (a newer or unreadable file: exit 1, unchanged), every
//     other field kept, at 0600 (writeAtomicJson). server.lock is read again
//     under the lock just before the write: a server that started meanwhile
//     (live, or a lock that does not parse) exits 1 unchanged, "a server
//     started; retry to PATCH it". Prints `set <key> (settings.json)`, or
//     `<key> unchanged (settings.json)` with no write. A --port while no live
//     server.lock names a server (none or stale) exits 1, never the file.
//
//   get budgets.preset / set budgets.preset <default|legacy> [--state-dir d]
//     The budget preset settings.json records (phase 5 increment 5.13, D16;
//     config/budgets.js): not a settings row, read only when the server boots,
//     and no route changes it, so both use settings.json alone (no --port). set
//     refuses (exit 1) while a server holds server.lock (live, or a lock that
//     does not parse): stop it first, the change applies at its next boot. It
//     writes budgets.preset with budgets.rule "set" and budgets.at (now), every
//     other field kept, as set does; a value other than default or legacy
//     exits 2. On stderr it names each budget row whose default the change
//     moves from the preset the install resolved before it (config.js's rule;
//     an env line or a stored value still wins), or says none moves. Settings > Resources'
//     "Use new defaults" (5.17) replaces it.
//
// A running server: the state dir's server.lock names a live pid
// (instance-lock.js holderState, as scripts/state.mjs reads the lock); it is
// reached on the lock's port, or --port. --port is tied to the state dir: a
// live lock on another port refuses it (exit 2) unless --state-dir names the
// dir explicitly. A lock that does not parse: get reads the file, set refuses
// (exit 1), unless --port names the server. Requests carry the state dir's
// api-token.header (api-token.js readTokenHeaderFile; never printed) only to
// the port its live server.lock names, or with an explicit --state-dir (else
// a note on stderr says it was withheld), and no Origin or Sec-Fetch-Site:
// the trust wall (http-trust.js) passes a caller that sends neither, and
// PATCH sends a JSON body, which the route requires.
//
// The state dir: --state-dir, else SCRIPTORIUM_STATE_DIR (REPORT_VIEWER_ too;
// two different values are a usage error) from the shell (preview: from its
// process layer), else config.js's own STATE_DIR, imported dynamically with its
// env files set to an empty list. set refuses one that does not exist.
//
// Exit codes: 0 ok; 1 a failed read or write (no settings.json, the lock still
// held after 5 s, a newer or unreadable file, a server that does not answer or
// refuses for another reason, a server that started under set, no running
// server for compare, a --port get or set cannot tie to a live lock); 2 a
// usage error, a --port off the live lock's port without --state-dir, or a
// value the row refuses; 3 an env line that decides the key set names.
// probe-state-cli drives it on temp dirs, the running server a fake one.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomicJson } from "../atomic-json.js";
import { API_TOKEN_HEADER_FILE, readTokenHeaderFile } from "../api-token.js";
import { createFileLock } from "../config/file-lock.js";
import {
  BUDGET_PRESETS, CANONICAL_PREFIX, INSTANCE_MODES, parseEnvText, prefixTwin, presetRow, resolveConfig, settingInput, settingsValue, settingWant,
} from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { createSecretStore } from "../config/secrets.js";
import { refusedUpstreams, upstreamAllowedFor } from "../config/upstream.js";
import { resolveBudgetPreset, stateDirListing } from "../config/budgets.js";
import { computeCreation, credentialIntegrationOf, settingsFileValidator, settingsRows } from "../config/settings.js";
import { INSTANCE_LOCK_FILE, holderState } from "../instance-lock.js";
import { isPlainObject, loadStateFile, stateFileRow } from "../state-files.js";

// Before anything else reads it: a later config.js import deletes the
// credential spellings from process.env.
const SHELL_ENV = Object.freeze({ ...process.env });
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SILENT = { log() {}, info() {}, warn() {}, error() {} };
// The lock's own lines (a stale lock replaced) go to stderr.
const TO_STDERR = { log: console.error, info: console.error, warn: console.error, error: console.error };
const LOCK_WAIT_MS = 5000;
const REQUEST_TIMEOUT_MS = 8000;
// A linked worktree's checkout (its .git is a file): config.js's worktreeRoot,
// so the SecretStore answers as this checkout's server would.
const WORKTREE_ROOT = fs.statSync(path.join(CHECKOUT, ".git"), { throwIfNoEntry: false })?.isFile() ? CHECKOUT : null;
const ROWS = settingsRows(SCHEMA);
const KEYS = ROWS.map((row) => row.key);
const ROW_OF = new Map(ROWS.map((row) => [row.key, row]));
// The budget preset's own key (5.13): get and set take it beside the rows.
const BUDGET_PRESET_KEY = "budgets.preset";
// preview's words for each budget-preset rule (config/budgets.js).
const BUDGET_RULE_TEXT = {
  stored: "settings.json's budgets.preset",
  settings: "settings.json exists: an install from before 5.13 keeps its budgets",
  state: "the state dir holds state from before 5.13 (workspaces.json, terminals.json, transcripts or ptyhost) or cannot be listed",
  "legacy-dir": "the state dir is this checkout's .logs",
  empty: "a new state dir: a new install's smaller budgets",
};
const FILE_ROW = stateFileRow("settings");
// The names the server exports into the shells it spawns: in such a shell's
// env they are the parent server's, not this shell's config.
const EXPORTED = new Set(SCHEMA.flatMap((row) => (row.wire ? [row.env] : row.exportAs ? [row.exportAs] : [])));
// config.js integrationConfigured's rule, which probe-state-cli pins against
// config.js itself: each credential resolves (source not none, not suppressed);
// Calendar also needs the refresh token's calendar scope (config.js GCAL_SCOPE).
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const GOOGLE_KEYS = ["google.clientId", "google.clientSecret", "google.refreshToken"];
const CREDENTIAL_RULE_KEYS = { slack: ["slack.userToken"], linear: ["linear.apiKey"], gmail: GOOGLE_KEYS, gcal: GOOGLE_KEYS };
// compare: a row whose effective value is not /api/config's features[<last
// key segment>] (or features[<id>] for integrations.<id>.enabled).
const EFFECTIVE_FIELD = {
  "agents.fork.enabled": ["features", "agentFork"],
  "paths.workspacesDir": ["features", "workspacesRoot"],
  "paths.reportsDir": ["features", "reportsRoot"],
  "terminal.webgl": ["config", "webglTerminals"],
};
const USAGE = [
  "usage: node scripts/settings.mjs preview [--state-dir <dir>] [--env-file <file>]... [--plist <file>] [--launchd-base] [--mode primary|dev|probe]",
  "       node scripts/settings.mjs compare [--port <port>] [--state-dir <dir>]",
  "       node scripts/settings.mjs get <key> [--state-dir <dir>] [--port <port>]",
  "       node scripts/settings.mjs set <key> <value> [--state-dir <dir>] [--port <port>]",
].join("\n");

function usage(message) {
  if (message) console.error(`settings: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

// A refused or failed command: one line, exit 1 unless named.
function refuse(message, code = 1) {
  console.error(`settings: ${message}`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { stateDir: null, port: null, envFiles: [], plist: null, launchdBase: false, mode: null };
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const value = () => {
      if (eq > 0) return arg.slice(eq + 1) || usage(`${flag} needs a value`);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) usage(`${flag} needs a value`);
      i += 1;
      return next;
    };
    if (flag === "--state-dir") opts.stateDir = value();
    else if (flag === "--port") opts.port = value();
    else if (flag === "--env-file") opts.envFiles.push(value());
    else if (flag === "--plist") opts.plist = value();
    else if (flag === "--mode") opts.mode = value();
    else if (flag === "--launchd-base" && eq < 0) opts.launchdBase = true;
    else if (flag === "-h" || flag === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else if (flag.startsWith("-")) usage(`unknown option ${flag}`);
    else positionals.push(arg);
  }
  return { opts, positionals };
}

// --state-dir, the layer's state dir (the shell's, or preview's process
// layer), or config.js's. Never reads a .env file.
async function resolveStateDir(explicit, layer = SHELL_ENV, from = "") {
  if (explicit) return { stateDir: path.resolve(explicit), source: "--state-dir" };
  const canonical = layer.SCRIPTORIUM_STATE_DIR;
  const legacy = layer.REPORT_VIEWER_STATE_DIR;
  if (canonical != null && legacy != null && canonical !== legacy) {
    usage(`SCRIPTORIUM_STATE_DIR and REPORT_VIEWER_STATE_DIR differ${from}; unset one or make them equal`);
  }
  const named = canonical || legacy;
  if (named) return { stateDir: path.resolve(named), source: `${canonical ? "SCRIPTORIUM_STATE_DIR" : "REPORT_VIEWER_STATE_DIR"}${from}` };
  // Both spellings, so a shell's own SCRIPTORIUM_ENV_FILES cannot conflict; a
  // shell state dir must not answer for another layer's unset one.
  process.env.SCRIPTORIUM_ENV_FILES = path.delimiter;
  process.env.REPORT_VIEWER_ENV_FILES = path.delimiter;
  delete process.env.SCRIPTORIUM_STATE_DIR;
  delete process.env.REPORT_VIEWER_STATE_DIR;
  try {
    const config = await import("../config.js");
    return { stateDir: config.STATE_DIR, source: `config.js (${config.STATE_DIR_REASON})` };
  } catch (error) {
    return usage(`could not resolve the state dir through config.js: ${error?.message || error}`);
  }
}

// set: a state dir that does not exist is a typo.
async function existingStateDir(explicit) {
  const ctx = await resolveStateDir(explicit);
  if (!fs.statSync(ctx.stateDir, { throwIfNoEntry: false })?.isDirectory()) usage(`no state dir at ${ctx.stateDir}`);
  return ctx;
}

// This shell's env as a process layer: less npm's names and the names the
// server exports into its shells.
function shellLayer() {
  return Object.fromEntries(Object.entries(SHELL_ENV).filter(([name, value]) =>
    typeof value === "string" && !name.startsWith("npm_") && !EXPORTED.has(name)));
}

// launchd's own names, with this user's values (only names are ever printed).
function launchdBase() {
  const user = os.userInfo();
  return {
    HOME: os.homedir(), USER: user.username, LOGNAME: user.username, SHELL: user.shell || "/bin/zsh",
    TMPDIR: `${os.tmpdir()}/`, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
}

function readPlistEnv(file) {
  let text;
  try {
    text = execFileSync("plutil", ["-convert", "json", "-o", "-", "--", file], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000,
    });
  } catch (error) {
    refuse(`cannot read ${file} with plutil: ${String(error?.stderr || error?.code || error?.message || error).trim()}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    refuse(`plutil's JSON for ${file} does not parse`);
  }
  const vars = isPlainObject(json?.EnvironmentVariables) ? json.EnvironmentVariables : {};
  return Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, String(value)]));
}

// preview's process layer and how it was chosen.
function processLayer(opts) {
  if (opts.plist === null && !opts.launchdBase) return { env: shellLayer(), label: "this shell's env" };
  const env = { ...(opts.launchdBase ? launchdBase() : {}), ...(opts.plist !== null ? readPlistEnv(opts.plist) : {}) };
  const parts = [opts.plist !== null ? `${opts.plist}'s EnvironmentVariables` : null, opts.launchdBase ? "launchd's base env" : null];
  return { env, label: parts.filter(Boolean).join(" over ") };
}

// The env files config.js would load, highest priority first: the layer's
// instance.envFiles row (either spelling, resolved by the loader), else the
// checkout's .env.local and .env.
function envFileList(layer) {
  const row = SCHEMA.find((r) => r.key === "instance.envFiles");
  let named;
  try {
    named = resolveConfig({ processEnv: layer, schema: [row] }).values[row.key];
  } catch (error) {
    return usage(error?.message || String(error));
  }
  return named ? [...named] : [path.join(CHECKOUT, ".env.local"), path.join(CHECKOUT, ".env")];
}

// The internal (folded) key a name fills: SCRIPTORIUM_X -> REPORT_VIEWER_X.
const folded = (name) => (name.startsWith(CANONICAL_PREFIX) ? prefixTwin(name) : name);

// The file layer as the boot reads it (config.js loadLocalEnvFiles): each file
// parsed whole, one spelling's first line wins, and a key an earlier file set
// (in either spelling) is skipped. {env: name -> value, origin: name -> file}.
function readFileLayer(files) {
  const env = {};
  const origin = {};
  const taken = new Set();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") console.error(`settings: cannot read ${file} (${error?.code || "error"}); its lines are not counted`);
      continue;
    }
    const mine = new Set();
    for (const [name, value] of parseEnvText(text)) {
      if (taken.has(folded(name)) || Object.hasOwn(env, name)) continue;
      env[name] = value;
      origin[name] = file;
      mine.add(folded(name));
    }
    for (const key of mine) taken.add(key);
  }
  return { env, origin };
}

function resolveLayers(processEnv, fileEnv, mode) {
  try {
    return resolveConfig({ processEnv, fileEnv, settings: {}, schema: SCHEMA, mode });
  } catch (error) {
    return refuse(error?.message || String(error));
  }
}

const show = (value) => JSON.stringify(value === undefined ? null : value);

// Columns padded to their widest cell, the last one unpadded.
function columns(lines) {
  if (!lines.length) return "";
  const widths = lines[0].map((_, i) => Math.max(...lines.map((line) => String(line[i]).length)));
  return lines.map((line) => line.map((cell, i) => (i === line.length - 1 ? cell : String(cell).padEnd(widths[i]))).join("  ")).join("\n");
}

// settings.json as the store reads it: read-only (nothing moved or copied) and
// shape-checked with the store's validator. {status, data}: data is null
// unless the file is ok (or newer and valid).
// The budget preset a boot on `stateDir` resolves, by config.js's own rule:
// settings.json as it loads, the state dir as it is.
function budgetPresetAt(stateDir, data, settingsExists) {
  return resolveBudgetPreset({
    settings: isPlainObject(data) ? data : {},
    settingsExists,
    listing: stateDirListing(stateDir, { readdir: (dir) => fs.readdirSync(dir) }),
    isLegacyStateDir: stateDir === path.join(CHECKOUT, ".logs"),
  });
}

function readSettingsFile(file) {
  const { status, data } = loadStateFile(file, {
    name: FILE_ROW.name,
    version: FILE_ROW.version,
    minVersion: FILE_ROW.minVersion ?? 0,
    newerMode: FILE_ROW.newer,
    readOnly: true,
    validate: settingsFileValidator(SCHEMA),
    defaults: () => null,
    log: SILENT,
  });
  return { status, data: isPlainObject(data) ? data : null };
}

// ---- preview -------------------------------------------------------------------

// One credential-backed integration's creation value and its rule.
function credentialRule(secrets, id) {
  const sources = CREDENTIAL_RULE_KEYS[id].map((key) => [key, secrets.source(key)]);
  let configured = sources.every(([, source]) => source !== "none" && source !== "suppressed");
  let scope = "";
  if (id === "gcal") {
    const calendar = String(secrets.meta("google.refreshToken")?.scope || "").split(/\s+/).includes(GCAL_SCOPE);
    configured &&= calendar;
    scope = ` calendar-scope=${calendar ? "yes" : "no"}`;
  }
  return { configured, rule: `configured (${sources.map(([key, source]) => `${key}=${source}`).join(" ")}${scope})` };
}

// The env line that decides `key` (source process or file): {source, name,
// file}, else null.
function envLine(resolved, key, origin) {
  const source = resolved.sources[key];
  if (source !== "process" && source !== "file") return null;
  const name = resolved.spellings[key]?.name ?? ROW_OF.get(key).env;
  return { source, name, file: source === "file" ? origin[name] ?? "an env file" : null };
}

// `process <SPELLING>` | `file <SPELLING> (<file>)` | null for the default.
function envRule(resolved, key, origin) {
  const line = envLine(resolved, key, origin);
  if (!line) return null;
  return line.source === "file" ? `file ${line.name} (${line.file})` : `process ${line.name}`;
}

async function preview(opts) {
  const proc = processLayer(opts);
  const set = proc.env.SCRIPTORIUM_MODE ?? proc.env.REPORT_VIEWER_MODE;
  const mode = opts.mode ?? (INSTANCE_MODES.includes(set) ? set : "primary");
  const modeFrom = opts.mode ? "--mode" : INSTANCE_MODES.includes(set) ? "the process layer" : "the default";
  const ctx = await resolveStateDir(opts.stateDir, proc.env, proc.label === "this shell's env" ? "" : " (process layer)");
  const envFiles = opts.envFiles.length ? opts.envFiles.map((file) => path.resolve(file)) : envFileList(proc.env);
  const file = readFileLayer(envFiles);
  const resolved = resolveLayers(proc.env, file.env, mode);
  const secrets = createSecretStore({
    file: path.join(ctx.stateDir, "secrets.json"),
    schema: SCHEMA,
    processEnv: proc.env,
    fileEnv: file.env,
    mode,
    stateDir: ctx.stateDir,
    envFiles,
    worktreeRoot: WORKTREE_ROOT,
    log: SILENT,
  });
  // server.js's upstream guard (2.11), which runs before the creation: a
  // refused integration's held keys are suppressed.
  const devAllowUpstream = resolved.values["instance.devAllowUpstream"] === true;
  for (const { held } of refusedUpstreams({
    value: (key) => resolved.values[key], secret: (key) => secrets.get(key),
    allowed: (url) => upstreamAllowedFor(url, { mode, devAllowUpstream }),
  })) secrets.suppress(held, "upstream-refused");
  const rules = new Map();
  const configured = (id) => {
    const answer = credentialRule(secrets, id);
    rules.set(id, answer.rule);
    return answer.configured;
  };
  const workspacesFile = path.join(ctx.stateDir, "workspaces.json");
  const adopt = fs.existsSync(workspacesFile);
  // RAW_RULE_ROWS' readers see the process value (the canonical spelling
  // first, as config.js's launchedText), else the env file's: config.js's RAW_FLAG_ENV.
  const rawEnv = (name) => [proc.env, file.env]
    .map((layer) => layer[`SCRIPTORIUM_${name}`] ?? layer[`REPORT_VIEWER_${name}`])
    .find((value) => value !== undefined);
  const current = readSettingsFile(path.join(ctx.stateDir, "settings.json"));
  const budgets = budgetPresetAt(ctx.stateDir, current.data, current.status !== "missing");
  const doc = computeCreation({ schema: SCHEMA, resolved, configured, adopt, nowIso: new Date().toISOString(), rawEnv, budgets });

  const lines = ROWS.map((row) => {
    const id = credentialIntegrationOf(row.key);
    const env = envRule(resolved, row.key, file.origin);
    let rule;
    if (id) rule = rules.get(id);
    else if (row.settingsCreate === false) rule = env ? `not created (unset); ${env} overrides it` : "not created (unset: the default)";
    else if (adopt) rule = env ?? "default";
    else rule = env ? `default; ${env} overrides it` : "default";
    return [row.key, show(settingsValue(doc, row.key)), rule];
  });
  console.log(columns(lines));
  console.log("");
  console.log(adopt
    ? `migratedFrom=adopt-current (workspaces.json exists: an existing install; onboarding.completedAt is set, so firstRun is false)`
    : `migratedFrom=first-run (no workspaces.json: a fresh state dir; onboarding.completedAt is null, so firstRun is true)`);
  console.log(`budgets.preset=${budgets.preset} (${budgets.rule}: ${BUDGET_RULE_TEXT[budgets.rule]})`);
  if (current.status === "missing") console.log("settings.json: missing; the next boot creates it as above");
  else if (current.status === "corrupt") console.log("settings.json: corrupt; the next boot moves it aside and creates it as above");
  else {
    const from = typeof current.data?.migratedFrom === "string" ? `, migratedFrom=${current.data.migratedFrom}` : "";
    console.log(`settings.json: exists (${current.status}${from}); no boot creates it again, so this is only what a creation would write`);
  }
  const pending = secrets.importPending();
  if (pending.length) {
    console.log(`secrets.json: the boot's one-time import of ${pending.join(", ")} is still to run; it runs before the creation, ` +
      "so a credential it brings in counts there and not here");
  }
  console.log(`state dir:     ${ctx.stateDir} (from ${ctx.source})`);
  console.log(`process layer: ${proc.label}; mode ${mode} (from ${modeFrom})`);
  console.log(`env files:     ${envFiles.length ? envFiles.join(", ") : "none"}`);
}

// ---- the running server ----------------------------------------------------------

// Who holds STATE_DIR/server.lock: none | live | stale | unknown (a lock that
// cannot be read or parsed), as scripts/state.mjs reads it.
function serverLock(stateDir) {
  const lockPath = path.join(stateDir, INSTANCE_LOCK_FILE);
  let raw;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: "none", path: lockPath };
    return { state: "unknown", path: lockPath, detail: `cannot be read (${error?.code || "error"})` };
  }
  let holder = null;
  try {
    holder = JSON.parse(raw);
  } catch {
    holder = null;
  }
  if (!isPlainObject(holder) || !Number.isInteger(holder.pid)) {
    return { state: "unknown", path: lockPath, detail: "does not parse" };
  }
  const port = Number.isInteger(holder.port) && holder.port > 0 ? holder.port : null;
  return { state: holderState(holder), path: lockPath, pid: holder.pid, port };
}

// Where a command's requests go and whether they carry the state dir's token:
// {lock, port, token}; port null: no running server (get and set use the
// file, compare refuses). The token goes only to the port the state dir's
// live server.lock names, or anywhere when --state-dir names the dir
// explicitly (live-snapshot.mjs's rule): a --port off a live lock's port
// without --state-dir is refused (exit 2), and get and set refuse (exit 1) a
// --port while no live lock names a server (none or stale), rather than use
// the file behind the back of the server it names. A lock that does not
// parse (unknown) with --port: that port, the token only with --state-dir.
function serverTarget(ctx, opts, command) {
  const lock = serverLock(ctx.stateDir);
  const explicit = opts.stateDir !== null;
  if (opts.port === null) {
    if (lock.state !== "live") return { lock, port: null, token: false };
    if (!lock.port) refuse(`${lock.path} names no port: pass --port and --state-dir`);
    return { lock, port: lock.port, token: true };
  }
  const port = Number(opts.port);
  if (lock.state === "live") {
    if (lock.port === port) return { lock, port, token: true };
    if (!explicit) {
      refuse(`--port ${port} is not the port of the server holding ${lock.path} (${lock.port ? `port ${lock.port}` : "it names none"}), ` +
        `so that state dir's token is never sent there: pass --state-dir to name the state dir of the server on port ${port}`, 2);
    }
    return { lock, port, token: true };
  }
  if (lock.state === "unknown" || command === "compare") return { lock, port, token: explicit };
  return refuse(`no running server holds ${lock.path} (${lock.state}), so --port ${port} names no server of this state dir: ` +
    "drop --port to use settings.json, or pass --state-dir with that server's state dir; nothing was read or written");
}

// A request that goes without the token says so (once 2.14 enforces it, such
// a request is refused).
function noteToken(ctx, target) {
  if (!target.token) {
    console.error(`settings: ${ctx.stateDir}'s API token is not sent to port ${target.port}: no live server.lock there names that port ` +
      "(pass --state-dir to send it)");
  }
}

// One request to the server on 127.0.0.1:<target.port>, with the state dir's
// token header when target.token: {status, json} (status 0: no answer).
async function request(ctx, target, method, route, body) {
  const { port } = target;
  const headers = target.token ? { ...readTokenHeaderFile(path.join(ctx.stateDir, API_TOKEN_HEADER_FILE)) } : {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // Not JSON: the status says enough.
    }
    return { status: res.status, json };
  } catch (error) {
    return { status: 0, json: null, error: error?.name === "AbortError" ? "timed out" : error?.cause?.code || error?.name || "error" };
  } finally {
    clearTimeout(timer);
  }
}

// What went wrong with a request, in one sentence (the server's own `error`
// sentence when it sent one).
function failure(res, port, what) {
  if (res.status === 0) return `the server on port ${port} did not answer ${what} (${res.error})`;
  const said = typeof res.json?.error === "string" ? `: ${res.json.error}` : "";
  const older = res.status === 404 ? " (a server older than 2.9a has no settings routes)" : "";
  return `${what} on port ${port} answered ${res.status}${said}${older}`;
}

// --- compare

// The value the server runs on now for `key`, from /api/config and the status
// route: {value} or null when it reports none.
function effectiveNow(key, { config, status }) {
  const id = credentialIntegrationOf(key);
  if (id) {
    const row = Array.isArray(status?.integrations) ? status.integrations.find((r) => r?.id === id) : null;
    return typeof row?.configured === "boolean" ? { value: row.configured } : null;
  }
  const integration = /^integrations\.([^.]+)\.enabled$/.exec(key)?.[1];
  const [from, field] = EFFECTIVE_FIELD[key] ?? ["features", integration ?? key.split(".").at(-1)];
  const source = from === "config" ? config : config?.features;
  if (!isPlainObject(source) || !Object.hasOwn(source, field)) return null;
  const value = source[field];
  // features.agentFork: the providers that show Fork, or "off".
  return { value: key === "agents.fork.enabled" ? value !== "off" : value };
}

const ENV_SOURCES = new Set(["process", "file"]);

// rootSource: the paths.reportsDir row's source. An env REPORTS_DIR turns the
// report-watcher plugin on whatever integrations.reportWatch.enabled stores
// (its enable alias, 3.13), so that env line decides the row too.
function verdict(row, now, features, rootSource) {
  if (!now) return "n/a";
  const envDecides = ENV_SOURCES.has(row.source)
    || (row.key === "integrations.reportWatch.enabled" && ENV_SOURCES.has(rootSource));
  const pathRow = ROW_OF.get(row.key)?.type === "path";
  let same;
  if (pathRow) {
    // A path row unset in settings resolves to the server's own default.
    if (!envDecides && (row.value === null || row.value === undefined)) return "match";
    same = typeof row.value === "string" && typeof now.value === "string" && expandPath(row.value) === expandPath(now.value);
  } else {
    same = JSON.stringify(row.value ?? null) === JSON.stringify(now.value ?? null);
  }
  if (envDecides) return same ? "match" : "n/a";
  if (row.key === "integrations.reportWatch.enabled" && features?.reportsRoot == null) return "n/a";
  return same ? "match" : "MISMATCH";
}

async function compare(opts) {
  const ctx = await resolveStateDir(opts.stateDir);
  const target = serverTarget(ctx, opts, "compare");
  if (target.port === null) refuse(`no running server holds ${target.lock.path} (${target.lock.state}): pass --port to name one`);
  const { port } = target;
  noteToken(ctx, target);
  const settings = await request(ctx, target, "GET", "/api/settings");
  if (settings.status !== 200 || !Array.isArray(settings.json?.rows)) refuse(failure(settings, port, "GET /api/settings"));
  const config = await request(ctx, target, "GET", "/api/config");
  if (config.status !== 200 || !isPlainObject(config.json)) refuse(failure(config, port, "GET /api/config"));
  const status = await request(ctx, target, "GET", "/api/settings/status");
  if (status.status !== 200) console.error(`settings: ${failure(status, port, "GET /api/settings/status")}; the credential rows read n/a`);
  const served = { config: config.json, status: status.status === 200 ? status.json : null };
  let mismatches = 0;
  const rows = settings.json.rows.filter((row) => isPlainObject(row) && typeof row.key === "string");
  const rootSource = rows.find((row) => row.key === "paths.reportsDir")?.source;
  const lines = rows.map((row) => {
    const now = effectiveNow(row.key, served);
    const answer = verdict(row, now, config.json.features, rootSource);
    if (answer === "MISMATCH") mismatches += 1;
    const source = `${row.source ?? "-"}${row.invalid ? "(invalid)" : ""}`;
    return [row.key, `settings=${show(row.stored)}`, `effective-now=${now ? show(now.value) : "-"}`, source, answer];
  });
  const head = settings.json;
  console.log(`server on port ${port}: migratedFrom=${head.migratedFrom ?? "-"} firstRun=${head.firstRun} newer=${head.newer}`);
  console.log(columns(lines));
  console.log(`${mismatches} mismatch(es) on rows without an env override`);
}

// --- get and set

async function get(key, opts) {
  const ctx = await resolveStateDir(opts.stateDir);
  if (key === BUDGET_PRESET_KEY) {
    const file = path.join(ctx.stateDir, "settings.json");
    const { status, data } = readSettingsFile(file);
    if (status === "missing") refuse(`${file} does not exist (a server creates it at its first boot)`);
    if (!data) refuse(`${file} could not be read (${status})`);
    console.log(`${key} stored=${show(settingsValue(data, key))} rule=${show(settingsValue(data, "budgets.rule"))}`);
    return;
  }
  const target = serverTarget(ctx, opts, "get");
  const { lock, port } = target;
  if (port !== null) {
    noteToken(ctx, target);
    const res = await request(ctx, target, "GET", "/api/settings");
    if (res.status !== 200 || !Array.isArray(res.json?.rows)) refuse(failure(res, port, "GET /api/settings"));
    const row = res.json.rows.find((r) => r?.key === key);
    if (!row) refuse(`the server on port ${port} has no ${key} setting`);
    console.log(`${key} value=${show(row.value)} source=${row.source} stored=${show(row.stored)}`);
    return;
  }
  if (lock.state === "unknown") console.error(`settings: ${lock.path} ${lock.detail}; reading settings.json itself`);
  const file = path.join(ctx.stateDir, "settings.json");
  const { status, data } = readSettingsFile(file);
  if (status === "missing") refuse(`${file} does not exist (a server creates it at its first boot)`);
  if (!data) refuse(`${file} could not be read (${status})`);
  console.log(`${key} stored=${show(settingsValue(data, key))}`);
}

// The value set stores: <text> as JSON when it parses and the row takes it,
// else the raw text as an env line would read it (1, on, ac); null to unset
// (null or a blank string, as the store's patch), else what the store's patch
// stores (config/load.js settingInput: the coerced value, a number as given;
// a path row's as callerPath resolves it). Exit 2 when the row takes neither,
// a number outside the row's range included (the message names it).
function storedForm(row, text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  for (const value of parsed === text ? [text] : [parsed, text]) {
    const raw = typeof value === "string" ? value.trim() : value;
    if (raw === null || raw === "") return null;
    const input = settingInput(row, raw);
    if (input.invalid) continue;
    if (row.type === "path" && typeof input.value === "string") return callerPath(row.key, input.value);
    return Array.isArray(input.value) ? [...input.value] : input.value;
  }
  return refuse(`${row.key} takes ${settingWant(row)} (or null to unset it); nothing was written`, 2);
}

// A path as this shell means it: a leading `~` (alone or `~/`) is this user's
// home (os.homedir(): HOME), and the rest resolves against this shell's cwd.
// The server has neither (launchd's cwd, no shell), so set sends and stores
// the absolute path, and compare reads both sides the same way.
function expandPath(value) {
  const home = value === "~" || value.startsWith("~/");
  return path.resolve(home ? path.join(os.homedir(), value.slice(1)) : value);
}

// set's path value: expandPath, refusing (exit 2) `~name`, another user's
// home, which this never expands.
function callerPath(key, value) {
  if (/^~[^/]/.test(value)) {
    return refuse(`${key}: ${value} names another user's home, which this never expands: give the path itself; nothing was written`, 2);
  }
  return expandPath(value);
}

function setPath(doc, key, value) {
  const parts = key.split(".");
  let node = doc;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(node[part])) node[part] = {};
    node = node[part];
  }
  node[parts.at(-1)] = value;
}

function deletePath(doc, key) {
  const parts = key.split(".");
  let node = doc;
  for (const part of parts.slice(0, -1)) {
    if (!isPlainObject(node[part])) return;
    node = node[part];
  }
  delete node[parts.at(-1)];
}

async function setOnServer(ctx, target, key, value) {
  const { port } = target;
  noteToken(ctx, target);
  const res = await request(ctx, target, "PATCH", "/api/settings", { [key]: value });
  if (res.status === 200 && res.json?.ok === true) {
    const changed = Array.isArray(res.json.changed) && res.json.changed.includes(key);
    console.log(changed ? `set ${key} (server)` : `${key} unchanged (server)`);
    if (changed && Array.isArray(res.json.restartRequired) && res.json.restartRequired.includes(key)) {
      console.error(`settings: ${key} takes effect at the server's next restart`);
    }
    return;
  }
  const message = failure(res, port, "PATCH /api/settings");
  if (res.status === 409 && res.json?.code === "setting-overridden") refuse(message, 3);
  refuse(message, res.status === 400 ? 2 : 1);
}

const { acquireLock, releaseLock } = createFileLock({
  busyError: (message, extra) => Object.assign(new Error(message), { code: "settings-locked", ...extra }),
  tag: "[settings]",
});

// Read settings.json again under its lock, change `key` and write it whole:
// {changed} or {error}. Never exits while it holds the lock. server.lock is
// read again just before the write: a server that started while this waited
// has loaded (or is loading) the file and would write its own copy over the
// change, so that refuses (the window left is the re-check to the rename).
// `also` (path -> value) is written too, only when `key` changed.
function writeUnderLock(file, key, stored, stateDir, also = {}) {
  const lockPath = `${file}.lock`;
  let held;
  try {
    held = acquireLock(lockPath, LOCK_WAIT_MS, TO_STDERR);
  } catch (error) {
    return { error: `${error?.message || error}; nothing was written` };
  }
  try {
    const { status, data } = readSettingsFile(file);
    if (status === "missing") return { error: `${file} no longer exists; nothing was written` };
    if (status === "newer") return { error: `${file} was written by a newer version, which this one never writes over; nothing was written` };
    if (!data) return { error: `${file} could not be read (${status}); nothing was written` };
    const doc = structuredClone(data);
    const before = show(settingsValue(doc, key));
    if (stored === null) deletePath(doc, key);
    else setPath(doc, key, stored);
    if (show(settingsValue(doc, key)) === before) return { changed: false };
    for (const [alsoKey, value] of Object.entries(also)) setPath(doc, alsoKey, value);
    const server = serverLock(stateDir);
    if (server.state === "live" || server.state === "unknown") {
      const holder = server.state === "live" ? `pid ${server.pid} now holds ${server.path}` : `${server.path} now ${server.detail}`;
      return { error: `a server started; retry to PATCH it (${holder}, and it would write over the change); nothing was written` };
    }
    writeAtomicJson(file, doc, { mode: 0o600 });
    return { changed: true };
  } catch (error) {
    return { error: `could not write ${file} (${error?.code || "error"})` };
  } finally {
    releaseLock(lockPath, held, TO_STDERR);
  }
}

// set budgets.preset (see the header): settings.json only, with no server.
async function setBudgetPreset(text, opts) {
  let value = text;
  try {
    value = JSON.parse(text);
  } catch {
    // the raw word
  }
  if (!BUDGET_PRESETS.includes(value)) refuse(`${BUDGET_PRESET_KEY} takes one of ${BUDGET_PRESETS.join(", ")}; nothing was written`, 2);
  const ctx = await existingStateDir(opts.stateDir);
  const lock = serverLock(ctx.stateDir);
  if (lock.state === "live" || lock.state === "unknown") {
    const holder = lock.state === "live" ? `pid ${lock.pid} holds ${lock.path}` : `${lock.path} ${lock.detail}`;
    refuse(`${holder}: ${BUDGET_PRESET_KEY} is read when the server boots and no route changes it, so stop the server, then retry ` +
      "(it applies at the next boot); nothing was written");
  }
  const file = path.join(ctx.stateDir, "settings.json");
  if (!fs.existsSync(file)) {
    refuse(`${file} does not exist yet: start the server once so it creates settings.json (and records its preset), then retry; ` +
      "nothing was written");
  }
  // The preset the next boot would resolve without this write (config.js's rule).
  const before = readSettingsFile(file);
  const was = budgetPresetAt(ctx.stateDir, before.data, before.status !== "missing").preset;
  const outcome = writeUnderLock(file, BUDGET_PRESET_KEY, value, ctx.stateDir, {
    "budgets.rule": "set", "budgets.at": new Date().toISOString(),
  });
  if (outcome.error) refuse(outcome.error);
  console.log(outcome.changed ? `set ${BUDGET_PRESET_KEY} (settings.json)` : `${BUDGET_PRESET_KEY} unchanged (settings.json)`);
  if (!outcome.changed) return;
  if (was === value) {
    console.error(`settings: no budget default changes (this install already resolved the ${value} preset)`);
    return;
  }
  for (const row of SCHEMA.filter((r) => r.legacyDefault !== undefined)) {
    const from = presetRow(row, was).default;
    const to = presetRow(row, value).default;
    console.error(`settings: at the next boot ${row.key} (${row.env}) defaults to ${show(to)}, was ${show(from)} ` +
      "(an env line or a stored value still wins)");
  }
}

async function set(key, text, opts) {
  if (key === BUDGET_PRESET_KEY) {
    await setBudgetPreset(text, opts);
    return;
  }
  const row = ROW_OF.get(key);
  const stored = storedForm(row, text);
  const ctx = await existingStateDir(opts.stateDir);
  const target = serverTarget(ctx, opts, "set");
  const { lock } = target;
  if (target.port !== null) {
    await setOnServer(ctx, target, key, stored);
    return;
  }
  if (lock.state === "unknown") {
    refuse(`${lock.path} ${lock.detail}, so a server may be running on this state dir and would write over the change: ` +
      "pass --port to change it through that server, or remove the lock if none runs; nothing was written");
  }
  const file = path.join(ctx.stateDir, "settings.json");
  if (!fs.existsSync(file)) {
    refuse(`${file} does not exist yet, and a file written now would stop the server's first boot from creating it ` +
      "(adopt-current or first-run) for good: start the server once so it creates settings.json, then retry; nothing was written");
  }
  // The primary's layers: this shell's env and the env files (the store's own
  // precedence, so a line that decides the key here would at boot too).
  const envFiles = envFileList(shellLayer());
  const fileLayer = readFileLayer(envFiles);
  const resolved = resolveConfig({ processEnv: shellLayer(), fileEnv: fileLayer.env, settings: {}, schema: [row], mode: "primary" });
  const decided = envLine(resolved, key, fileLayer.origin);
  if (decided) {
    refuse(`${decided.name} in ${decided.file ?? "this shell's env"} decides ${key}, so a stored value would not apply: ` +
      "remove that line first; nothing was written", 3);
  }
  const outcome = writeUnderLock(file, key, stored, ctx.stateDir);
  if (outcome.error) refuse(outcome.error);
  console.log(outcome.changed ? `set ${key} (settings.json)` : `${key} unchanged (settings.json)`);
}

const { opts, positionals } = parseArgs(process.argv.slice(2));
const [command, ...rest] = positionals;
// Per command: its positionals [min, max] and the flags it takes (--state-dir: all).
const allowed = {
  preview: { args: [0, 0], flags: ["envFiles", "plist", "launchdBase", "mode"] },
  compare: { args: [0, 0], flags: ["port"] },
  get: { args: [1, 1], what: "a key", flags: ["port"] },
  set: { args: [2, 2], what: "a key and a value", flags: ["port"] },
};
const FLAGS = { port: "--port", envFiles: "--env-file", plist: "--plist", launchdBase: "--launchd-base", mode: "--mode" };
if (!command) usage();
if (!Object.hasOwn(allowed, command)) usage(`unknown command ${command}`);
const spec = allowed[command];
const given = (key) => (Array.isArray(opts[key]) ? opts[key].length > 0 : opts[key] !== null && opts[key] !== false);
for (const [key, flag] of Object.entries(FLAGS)) {
  if (given(key) && !spec.flags.includes(key)) usage(`${flag} does not apply to ${command}`);
}
if (rest.length < spec.args[0]) usage(`${command} needs ${spec.what}`);
if (rest.length > spec.args[1]) usage(`unexpected argument ${rest.at(-1)}`);
if (opts.mode !== null && !INSTANCE_MODES.includes(opts.mode)) usage(`--mode is one of ${INSTANCE_MODES.join(", ")}`);
if (opts.port !== null && !(/^\d+$/.test(opts.port) && Number(opts.port) > 0 && Number(opts.port) <= 65535)) {
  usage("--port is a port number (1-65535)");
}
if (opts.plist === "") usage("--plist needs a file path");
if ((command === "get" || command === "set") && !KEYS.includes(rest[0]) && rest[0] !== BUDGET_PRESET_KEY) {
  usage(`unknown setting ${rest[0]}; one of ${KEYS.join(", ")}, ${BUDGET_PRESET_KEY}`);
}
if ((command === "get" || command === "set") && rest[0] === BUDGET_PRESET_KEY && given("port")) {
  usage(`${BUDGET_PRESET_KEY} is settings.json's alone (the server reads it at boot): drop --port`);
}

if (command === "preview") await preview(opts);
else if (command === "compare") await compare(opts);
else if (command === "get") await get(rest[0], opts);
else await set(rest[0], rest[1], opts);
