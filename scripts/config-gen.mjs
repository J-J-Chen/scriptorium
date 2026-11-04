#!/usr/bin/env node
// The files generated from the typed schema, and config checks against it.
//
//   npm run config:gen                  regenerate .env.example and
//                                       docs/reference/environment.md (2.3c)
//   npm run config:gen -- --check       exit 1 when either is stale
//   node scripts/config-gen.mjs --precheck       [inputs]   (2.3b; npm run config:gen -- --precheck …)
//   node scripts/config-gen.mjs --child-env-diff [inputs]
//   node scripts/config-gen.mjs --rename-hints   [inputs]
//
// The renderers live in scripts/env-reference.mjs. The three checks below are
// read-only and print names, sources and classes, never a value.
//
// Inputs:
//   --env-file <file>   an env file (repeatable; earlier files win, as at boot).
//                       None given: this checkout's .env.local, then .env. Node
//                       itself checks that a file named this way exists (it never
//                       loads it): a missing one stops with `node: <file>: not
//                       found`, exit 9, before this script runs.
//   --plist <file>      the process layer is the plist's EnvironmentVariables
//                       (read with `plutil -convert json`; an empty path fails).
//   --launchd-base      the process layer also holds launchd's own names (HOME USER
//                       LOGNAME SHELL TMPDIR PATH), under the plist's.
//   --mode <m>          the instance mode the file layer is judged in. Default: the
//                       process layer's SCRIPTORIUM_MODE, else primary.
//   Neither --plist nor --launchd-base: the process layer is this shell's env,
//                       less npm's names and the names the server exports into
//                       the shells it spawns (wire rows, each row's exportAs, so
//                       REPORT_VIEWER_REAL_CODEX too): in such a shell they are
//                       the parent server's. Judge the service with --plist.
//
// --precheck prints `<NAME>  <file|plist|env>  <row key|->  <class>`, one line per
// name each layer sets, and exits 1 on any invalid, changed, conflict, unknown or
// forbidden.
// Classes:
//   ok                the value means what it meant before 2.3b
//   deprecated-alias  ok, under an older spelling (--rename-hints lists the new ones)
//   removed           a name no longer read (the boot raises a card for a file line)
//   unknown           a SCRIPTORIUM_/REPORT_VIEWER_ name no row claims: add a row
//   forbidden         an env-file line its row only reads from the shell or plist
//   invalid           the loader refuses the value, so the row takes its default
//   conflict          a second spelling of a row, set in the same layer to a different
//                     value: the boot uses the first spelling and warns (an
//                     isolation key: every spelling, and the boot refuses to start)
//   changed           valid, but it reads differently than before 2.3b: a boolean
//                     word other than 1/0, a value (or a list item) with surrounding
//                     spaces, a clamped number, 0 on MAX_MERGE_RETRIES (now "no
//                     retries", was 2), a SLEEP_INHIBITOR other than 1 or display
//                     that now holds the Mac awake, a file line for a row the plist
//                     or shell sets under another name (the process value now wins;
//                     the reader's own name order chose before)
//
// --child-env-diff prints `<NAME>  <base|plist|file|env>  <scope|external|->
// <passed>` (yes/no): whether a shell the server spawns gets the name, by
// config/child-env.js childEnv itself (purpose terminal; 2.4a's schema rule: app
// rows, prefixed names and secrets stripped, external and unclaimed names pass,
// then terminal.passEnv as these inputs set it). It exits 1 when an external
// name the launch env sets is not passed (a wrong schema row). An env-file-only
// name never reached a child, before 2.4a or since: it is listed, and kept only
// through SCRIPTORIUM_TERMINAL_PASS_ENV.
//
// --rename-hints prints `<OLD>  ->  <NEW>  <layer>` for each older spelling set.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANONICAL_PREFIX, INSTANCE_MODES, isPrefixedName, parseEnvText, prefixTwin, resolveConfig, spellingIndex,
} from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { childEnv } from "../config/child-env.js";
import { EXAMPLE_FILE, REFERENCE_FILE, staleGenerated, writeGenerated } from "./env-reference.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BOOL_WORDS = new Set(["1", "0"]);
// The one zeroMeans "value" row whose reader read 0 as its default before 2.4b
// (requests.js's `Number(x) || 2`; the requests plugin reads the row since).
const ZERO_WAS_DEFAULT = new Set(["requests.maxMergeRetries"]);
// The list rows whose reader trimmed each item before 2.3b (http-trust.js).
const ITEMS_WERE_TRIMMED = new Set(["server.allowedHosts"]);

function fail(message) {
  process.stderr.write(`config-gen: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { command: null, envFiles: [], plist: null, launchdBase: false, mode: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) fail(`${arg} needs a value`);
      i += 1;
      return argv[i];
    };
    if (["--check", "--precheck", "--child-env-diff", "--rename-hints"].includes(arg)) {
      if (opts.command) fail("give at most one of --check, --precheck, --child-env-diff, --rename-hints");
      opts.command = arg.slice(2);
    } else if (arg === "--env-file") opts.envFiles.push(value());
    else if (arg === "--plist") {
      opts.plist = value();
      if (!opts.plist) fail("--plist needs a file path (is $PLIST set?)");
    }
    else if (arg === "--launchd-base") opts.launchdBase = true;
    else if (arg === "--mode") opts.mode = value();
    else fail(`unknown argument ${JSON.stringify(arg)} (see the header of scripts/config-gen.mjs)`);
  }
  const inputs = opts.envFiles.length || opts.plist || opts.launchdBase || opts.mode;
  if ((!opts.command || opts.command === "check") && inputs) {
    fail("--env-file, --plist, --launchd-base and --mode go with --precheck, --child-env-diff or --rename-hints");
  }
  if (opts.mode && !INSTANCE_MODES.includes(opts.mode)) fail(`--mode must be one of ${INSTANCE_MODES.join(", ")}`);
  return opts;
}

// launchd's own names, with this user's values (only the names are ever printed).
function launchdBase() {
  const user = os.userInfo();
  return {
    HOME: os.homedir(), USER: user.username, LOGNAME: user.username, SHELL: user.shell || "/bin/zsh",
    TMPDIR: `${os.tmpdir()}/`, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  };
}

function readPlistEnv(file) {
  let json;
  try {
    json = execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    fail(`could not read ${file} with plutil`);
  }
  const vars = JSON.parse(json).EnvironmentVariables || {};
  return Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, String(value)]));
}

// The process layer: name -> {value, source}.
function processLayer(opts) {
  const out = {};
  if (opts.plist !== null || opts.launchdBase) {
    if (opts.launchdBase) for (const [name, value] of Object.entries(launchdBase())) out[name] = { value, source: "base" };
    if (opts.plist !== null) for (const [name, value] of Object.entries(readPlistEnv(opts.plist))) out[name] = { value, source: "plist" };
    return out;
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (typeof value !== "string" || name.startsWith("npm_") || EXPORTED.has(name)) continue;
    out[name] = { value, source: "env" };
  }
  return out;
}

// The internal (folded) key a name fills: SCRIPTORIUM_X -> REPORT_VIEWER_X.
const folded = (name) => (name.startsWith(CANONICAL_PREFIX) ? prefixTwin(name) : name);

// The file layer as the boot reads it: each file parsed whole, one spelling's
// first line wins, and a key an earlier file set (in either spelling) is skipped.
// name -> value, in the spellings the files wrote.
function fileLayer(files) {
  const out = {};
  const taken = new Set();
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") fail(`could not read ${file} (${error.code})`);
      continue;
    }
    const mine = new Set();
    for (const [name, value] of parseEnvText(text)) {
      const key = folded(name);
      if (taken.has(key) || name in out) continue;
      out[name] = value;
      mine.add(key);
    }
    for (const key of mine) taken.add(key);
  }
  return out;
}

const INDEX = spellingIndex(SCHEMA);
const rowFor = (name) => INDEX.get(name) ?? null;
// The names the server exports into the shells it spawns: in such a shell's env
// they are the parent server's, not this shell's config.
const EXPORTED = new Set(SCHEMA.flatMap((row) => (row.wire ? [row.env] : row.exportAs ? [row.exportAs] : [])));

function fileAllowed(row, mode) {
  return row.sources.includes("file") && (!Array.isArray(row.fileModes) || row.fileModes.includes(mode));
}

// One name's class, judged alone in its layer ("process" or "file").
function classify(name, raw, layer, mode) {
  const row = rowFor(name);
  // A wire name's blank SCRIPTORIUM_ twin folds into the wire name: not unknown (as at boot).
  if (!row) {
    const blankWireTwin = rowFor(prefixTwin(name))?.wire && raw.trim() === "";
    return { row: null, cls: isPrefixedName(name) && !blankWireTwin ? "unknown" : "ok" };
  }
  if (row.removed) return { row, cls: "removed" };
  if (row.wire) return { row, cls: "ok" };
  if (layer === "file" && !fileAllowed(row, mode)) return { row, cls: "forbidden" };
  if (layer === "process" && !row.sources.includes("process")) return { row, cls: "forbidden" };
  const env = { [name]: raw };
  const { values, diagnostics } = resolveConfig({
    processEnv: layer === "process" ? env : {}, fileEnv: layer === "file" ? env : {}, schema: [row], mode,
  });
  if (diagnostics.some((d) => d.code === "invalid")) return { row, cls: "invalid" };
  const text = raw.trim();
  const changed =
    diagnostics.some((d) => d.code === "clamped") ||
    text !== raw ||
    (row.type === "list" && !ITEMS_WERE_TRIMMED.has(row.key)
      && text.split(row.separator || ":").some((item) => item !== item.trim())) ||
    (row.type === "bool" && text !== "" && !BOOL_WORDS.has(text)) ||
    (ZERO_WAS_DEFAULT.has(row.key) && text !== "" && Number(text) === 0) ||
    (row.key === "host.sleepInhibitor" && !["1", "display"].includes(text) && values[row.key] !== "off");
  if (changed) return { row, cls: "changed" };
  return { row, cls: name === row.env ? "ok" : "deprecated-alias" };
}

function instanceMode(opts, proc) {
  if (opts.mode) return opts.mode;
  const set = proc.SCRIPTORIUM_MODE?.value ?? proc.REPORT_VIEWER_MODE?.value;
  return INSTANCE_MODES.includes(set) ? set : "primary";
}

function columns(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
  return rows.map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : String(cell).padEnd(widths[i]))).join("  ")).join("\n");
}

// The spellings the boot does not use because another spelling of the same row
// is set in the same layer to a different value. An isolation key's spellings are
// compared raw, as the env-file load compares them (stricter than the loader's
// process layer, which trims): any difference is a conflict here, so every
// spelling is conflict (in a file too, where the row is otherwise forbidden). Any other row is judged by the loader
// itself (the file layer under the process layer, which shadows a spelling it
// set): it warns `conflict` on each spelling that lost.
function conflicts(layerEnv, layer, mode, processEnv = {}) {
  const byRow = new Map();
  for (const name of Object.keys(layerEnv)) {
    const row = rowFor(name);
    if (row && !row.removed && !row.wire) byRow.set(row, [...(byRow.get(row) ?? []), name]);
  }
  const out = new Set();
  for (const [row, names] of byRow) {
    if (names.length < 2) continue;
    if (row.isolation) {
      if (new Set(names.map((name) => layerEnv[name])).size > 1) for (const name of names) out.add(name);
      continue;
    }
    const env = Object.fromEntries(names.map((name) => [name, layerEnv[name]]));
    const { diagnostics } = resolveConfig({
      processEnv: layer === "process" ? env : processEnv, fileEnv: layer === "file" ? env : {}, schema: [row], mode,
    });
    for (const d of diagnostics) if (d.code === "conflict" && d.source === layer) out.add(d.env);
  }
  return out;
}

// 3. The rows the process layer sets (a non-blank value where "" means unset),
// each with the internal names it sets them under. Before 2.3b a file line under
// another internal name still filled process.env and the row's reader chose by
// its own name order (an agent binary's REAL_* first); now the process value wins.
function processRows(procValues) {
  const out = new Map();
  for (const [name, value] of Object.entries(procValues)) {
    const row = rowFor(name);
    if (!row || row.removed || row.wire || (row.emptyMeans === "unset" && value.trim() === "")) continue;
    out.set(row, (out.get(row) ?? new Set()).add(folded(name)));
  }
  return out;
}

function precheck(proc, file, mode) {
  const lines = [];
  const procValues = Object.fromEntries(Object.entries(proc).map(([name, entry]) => [name, entry.value]));
  const procConflicts = conflicts(procValues, "process", mode);
  for (const name of Object.keys(proc).sort()) {
    const { row, cls } = classify(name, proc[name].value, "process", mode);
    // A shell's or launchd's own names are not config unless a row claims them.
    if (!row && cls === "ok" && proc[name].source !== "plist") continue;
    lines.push([name, proc[name].source, row?.key ?? "-", procConflicts.has(name) ? "conflict" : cls]);
  }
  const fileConflicts = conflicts(file, "file", mode, procValues);
  const procRows = processRows(procValues);
  for (const name of Object.keys(file)) {
    const { row, cls } = classify(name, file[name], "file", mode);
    const split = row && ["ok", "deprecated-alias"].includes(cls) && procRows.has(row) && !procRows.get(row).has(folded(name));
    lines.push([name, "file", row?.key ?? "-", fileConflicts.has(name) ? "conflict" : split ? "changed" : cls]);
  }
  if (lines.length) process.stdout.write(`${columns(lines)}\n`);
  const counts = {};
  for (const line of lines) counts[line[3]] = (counts[line[3]] || 0) + 1;
  const summary = Object.entries(counts).map(([cls, n]) => `${n} ${cls}`).join(", ") || "nothing set";
  process.stdout.write(`# ${lines.length} names (mode ${mode}): ${summary}\n`);
  return lines.some((line) => ["invalid", "changed", "conflict", "unknown", "forbidden"].includes(line[3])) ? 1 : 0;
}

// The names a shell the server spawns gets: childEnv itself (purpose terminal),
// with the process layer as the launched env, the env files as its file layer
// and terminal.passEnv resolved from both. Only names come back.
const PASS_ENV_ROW = SCHEMA.find((row) => row.key === "terminal.passEnv");
function passedNames(env, file) {
  const passEnv = resolveConfig({ processEnv: env, fileEnv: file, schema: [PASS_ENV_ROW], mode }).values[PASS_ENV_ROW.key];
  return new Set(Object.keys(childEnv({}, { purpose: "terminal", env, fileEnv: file, settingsEnv: {}, passEnv })));
}

function childEnvDiff(proc, file) {
  const env = Object.fromEntries(Object.entries(proc).map(([name, entry]) => [name, entry.value]));
  const setKeys = new Set(Object.keys(proc).map(folded));
  const passed = passedNames(env, file);
  const lines = [];
  const scope = (name) => {
    const row = rowFor(name);
    if (!row) return "-";
    return row.external ? "external" : row.removed ? "removed" : row.scope;
  };
  for (const name of Object.keys(proc).sort()) {
    lines.push([name, proc[name].source, scope(name), passed.has(name) ? "yes" : "no"]);
  }
  for (const name of Object.keys(file)) {
    if (setKeys.has(folded(name))) continue;
    lines.push([name, "file", scope(name), passed.has(name) ? "yes" : "no"]);
  }
  process.stdout.write("# NAME  source  scope  passed\n");
  if (lines.length) process.stdout.write(`${columns(lines)}\n`);
  const dropped = lines.filter((line) => line[3] === "no");
  const externalLost = dropped.filter((line) => line[2] === "external" && line[1] !== "file");
  process.stdout.write(`# ${lines.length} names: ${dropped.length} not passed (${externalLost.length} external)\n`);
  return externalLost.length ? 1 : 0;
}

function renameHints(proc, file) {
  const lines = [];
  const add = (name, layer) => {
    const row = rowFor(name);
    if (row && !row.removed && !row.wire && name !== row.env) lines.push([name, "->", row.env, layer]);
  };
  for (const name of Object.keys(proc).sort()) add(name, proc[name].source);
  for (const name of Object.keys(file)) add(name, "file");
  if (lines.length) process.stdout.write(`${columns(lines)}\n`);
  process.stdout.write(`# ${lines.length} older spellings in use\n`);
  return 0;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.command) {
  const written = writeGenerated(ROOT);
  process.stdout.write(written.length ? `wrote ${written.join(", ")}\n` : `${REFERENCE_FILE} and ${EXAMPLE_FILE} are current\n`);
  process.exit(0);
}
if (opts.command === "check") {
  const stale = staleGenerated(ROOT);
  if (stale.length) {
    process.stderr.write(`config-gen: stale: ${stale.join(", ")}: run npm run config:gen\n`);
    process.exit(1);
  }
  process.stdout.write(`${REFERENCE_FILE} and ${EXAMPLE_FILE} are current\n`);
  process.exit(0);
}
const proc = processLayer(opts);
const files = opts.envFiles.length ? opts.envFiles : [path.join(ROOT, ".env.local"), path.join(ROOT, ".env")];
const file = fileLayer(files);
const mode = instanceMode(opts, proc);
const commands = {
  precheck: () => precheck(proc, file, mode),
  "child-env-diff": () => childEnvDiff(proc, file),
  "rename-hints": () => renameHints(proc, file),
};
process.exitCode = commands[opts.command]();
