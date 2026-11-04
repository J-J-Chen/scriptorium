// `node scripts/secrets.mjs`: where each credential the server reads comes
// from, and the CLI's writes of STATE_DIR/secrets.json (phase 2 increments
// 2.6a, 2.6b), through the same SecretStore config.js builds
// (config/secrets.js), so the answer is the server's own layering: process env
// > env files (the primary only) > STATE_DIR/secrets.json. It never imports
// server.js and never calls commitBoot: no quarantine, no import. Run it with
// node; no server is needed.
//
//   status [--state-dir d] [--mode primary|dev|probe] [--json]
//     Read-only. secrets.json's status (missing | ok | newer | corrupt), then
//     one line per credential, in schema order with google.refreshToken last:
//       <key> source=<s> store=yes|no file=yes|no env=yes|no setAt=<iso|-> stored=<import|connect|cli|-> match=yes|no|-
//     source is the layer the server would read (process, file, store,
//     suppressed: a blank env line with nothing stored, none); store= says
//     secrets.json holds it, file= that the env files set a non-blank
//     spelling, env= that this shell's env does; setAt and stored= are the
//     stored entry's; match= whether the stored value equals the env files'
//     (gmail-oauth.json's for google.refreshToken), compared here and never
//     printed (- when either is missing): a no means the stored copy is stale.
//     --mode (default primary) is the instance the answer is for: a dev or
//     probe instance never reads the env files' credentials. --json prints
//     {file, status, keys: [{key, source, store, file, env, setAt,
//     storedSource, match}], ...} (match true | false | null).
//
//   set <key> [--update-existing-env-line f] [--check] [--state-dir d]
//     Stores the value piped on stdin as <key> (source cli) through the
//     store's set: under secrets.json.lock, waiting up to 5 s for another
//     writer, every other entry kept. One trailing \n or \r\n is stripped
//     (echo and PlistBuddy end with one); a value the store refuses (blank,
//     CR, LF, NUL, over 8 KiB) exits 2, as does a terminal on stdin (it would
//     echo the value) and google.refreshToken (the OAuth callback stores it
//     with its email and scope: reconnect Google instead). The store is built
//     for the primary, so a different non-blank value in this shell's env or
//     an env file, which the server would serve instead, refuses with exit 3
//     naming that line. Prints `set <key> (secrets.json)`. A running server
//     reads it at its next restart (or its own next write).
//     --update-existing-env-line <f> (scripts/slack-relay.sh, 2.8): the key's
//     existing lines in env file <f> (any spelling, blank or not; through a
//     symlink) are rewritten in place with the same value, after the store's
//     write, atomically and keeping the file's mode; a line is never added
//     (no line, no file: only the store changes). The 409 rule counts <f>'s
//     lines as rewritten. Prints `updated <NAME> in <f>`. --check stops short
//     of the lock: it refuses as set would, writes nothing and prints
//     `set <key>: --check passed, nothing written`.
//
//   unset <key> [<key> ...] [--update-existing-env-line f] [--check] [--state-dir d]
//     Removes the stored keys in one write (none stored: no write) and prints
//     `unset <key>` or `<key> was not stored` for each. An env line that sets
//     a key still answers for it. --update-existing-env-line <f> then removes
//     the keys' lines from <f> the same way (`removed <NAME> from <f>`).
//     --check refuses as unset would, short of the lock, and writes nothing
//     (`unset <key> ...: --check passed, nothing written`): teardown runs it
//     before deleting the Worker.
//
//   After the store's write, a failed rewrite of <f> exits 1 saying the store
//   was written and the line still holds the old value.
//
//   set and unset exit 1 while the server's one-time import is still to run
//   there (no secrets.json, and a primary boot would import an env-file value
//   or gmail-oauth.json's token: the store's importPending): a file this CLI
//   created would stop that import for good. Start the server once first.
//
//   get <key> --field host|email | --stdout-fd <n> [--state-dir d]
//     secrets.json's own entry, never the env layers. --field host
//     prints only the host of slack.relayUrl (its path and query carry the
//     relay token), --field email google.refreshToken's stored email.
//     --stdout-fd writes the value, with no newline, to fd <n>, which the
//     caller opened (`3>file`), and prints nothing; n is 3 or more, since
//     stdout and stderr end up in logs. Not stored: exit 1.
//
//   export-env <file> [--state-dir d]
//     Creates <file> (O_EXCL, 0600: never overwrites) with one
//     env-file.js formatEnvLine `NAME=value` line per stored credential, under
//     its canonical name in schema order, so config.js reads each value back
//     verbatim: the lines a rollback past 2.6a needs. google.refreshToken
//     has no env name and is skipped. Refused (exit 2): a name the file wall
//     does not deny everywhere (it must look like `.env.<name>.local`: every
//     instance's file routes refuse that, so the export is never served), and
//     a path inside this checkout or any git work tree (real paths, on-disk
//     case): a credential file there could be committed. Prints the names.
//
// The state dir: --state-dir, else SCRIPTORIUM_STATE_DIR (REPORT_VIEWER_ too;
// two different values are a usage error) from the shell, else config.js's own
// STATE_DIR, imported dynamically with its env files set to an empty list (from
// the root checkout that default is the live server's state dir). set and
// unset refuse one that does not exist rather than create it. config.js is
// never imported statically: at import it deletes every credential spelling
// from process.env, so this CLI captures its env first. The env files are
// SCRIPTORIUM_ENV_FILES / REPORT_VIEWER_ENV_FILES (a path.delimiter list, as
// config.js reads it), else the checkout's .env.local then .env, parsed with
// config/load.js parseEnvText, earlier files first.
//
// Exit codes: 0 ok; 1 a failed read or write (the lock still held after 5 s, a
// newer or unreadable secrets.json, the one-time import still to run, an fs
// error, an existing export file, a key get finds nothing stored for); 2 a
// usage error, a value set refuses or an export path refused; 3 an env line
// that overrides a set. Arguments are checked before stdin is read. Output
// names keys, env names and files, never a value: only get's --stdout-fd fd
// carries one. probe-state-cli drives it on temp dirs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INSTANCE_MODES, parseEnvText, resolveConfig, rowSpellings } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { resolveWriteTarget, writeAtomicText } from "../atomic-json.js";
import { STORE_ONLY_KEYS, createSecretStore, credentialRows, credentialSpellings } from "../config/secrets.js";
import { formatEnvLine } from "../env-file.js";
import { isPlainObject, loadStateFile, stateFileRow } from "../state-files.js";

// Before anything else reads it: a later config.js import deletes the
// credential spellings from process.env.
const SHELL_ENV = Object.freeze({ ...process.env });
const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SILENT = { log() {}, info() {}, warn() {}, error() {} };
// The store's own lines during a write (a stale lock replaced) go to stderr.
const TO_STDERR = { log: console.error, info: console.error, warn: console.error, error: console.error };
const LOCK_WAIT_MS = 5000;
// A linked worktree's checkout (its .git is a file): config.js's worktreeRoot,
// so importPending answers as this checkout's server would.
const WORKTREE_ROOT = fs.statSync(path.join(CHECKOUT, ".git"), { throwIfNoEntry: false })?.isFile() ? CHECKOUT : null;
// server.js's PROJECT_DOTENV: the file wall refuses this basename in every root.
const PROJECT_DOTENV = /^\.env(?:\.local|\.[^/]+\.local)?$/;
const KEYS = [...credentialRows(SCHEMA).map((row) => row.key), ...STORE_ONLY_KEYS];
// get --field: which keys each field reads.
const FIELD_KEYS = { host: ["slack.relayUrl"], email: ["google.refreshToken"] };
const USAGE = [
  "usage: node scripts/secrets.mjs status [--state-dir <dir>] [--mode primary|dev|probe] [--json]",
  "       node scripts/secrets.mjs set <key> [--update-existing-env-line <file>] [--check] [--state-dir <dir>]   (the value on stdin)",
  "       node scripts/secrets.mjs unset <key> [<key> ...] [--update-existing-env-line <file>] [--check] [--state-dir <dir>]",
  "       node scripts/secrets.mjs get <key> --field host|email | --stdout-fd <n> [--state-dir <dir>]",
  "       node scripts/secrets.mjs export-env <file> [--state-dir <dir>]",
].join("\n");

function usage(message) {
  if (message) console.error(`secrets: ${message}`);
  console.error(USAGE);
  process.exit(2);
}

// A refused or failed command: one line, exit 1 unless named.
function refuse(message, code = 1) {
  console.error(`secrets: ${message}`);
  process.exit(code);
}

// A store error's message (keys, env names and paths only), without the
// store's own `secrets: ` prefix.
const reason = (error) => String(error?.message || error).replace(/^secrets: /, "");

function parseArgs(argv) {
  const opts = { json: false, stateDir: null, mode: null, field: null, stdoutFd: null, envLine: null, check: false };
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
    else if (flag === "--mode") opts.mode = value();
    else if (flag === "--field") opts.field = value();
    else if (flag === "--stdout-fd") opts.stdoutFd = value();
    else if (flag === "--update-existing-env-line") opts.envLine = value();
    else if (flag === "--json" && eq < 0) opts.json = true;
    else if (flag === "--check" && eq < 0) opts.check = true;
    else if (flag === "-h" || flag === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else if (flag.startsWith("-")) usage(`unknown option ${flag}`);
    else positionals.push(arg);
  }
  return { opts, positionals };
}

// --state-dir, the shell's state dir, or config.js's. Never reads a .env file.
async function resolveStateDir(explicit) {
  if (explicit) return { stateDir: path.resolve(explicit), source: "--state-dir" };
  const canonical = SHELL_ENV.SCRIPTORIUM_STATE_DIR;
  const legacy = SHELL_ENV.REPORT_VIEWER_STATE_DIR;
  if (canonical != null && legacy != null && canonical !== legacy) {
    usage("SCRIPTORIUM_STATE_DIR and REPORT_VIEWER_STATE_DIR differ; unset one or make them equal");
  }
  const fromShell = canonical || legacy;
  if (fromShell) return { stateDir: path.resolve(fromShell), source: canonical ? "SCRIPTORIUM_STATE_DIR" : "REPORT_VIEWER_STATE_DIR" };
  // Both spellings, so a shell's own SCRIPTORIUM_ENV_FILES cannot conflict.
  process.env.SCRIPTORIUM_ENV_FILES = path.delimiter;
  process.env.REPORT_VIEWER_ENV_FILES = path.delimiter;
  try {
    const config = await import("../config.js");
    return { stateDir: config.STATE_DIR, source: `config.js (${config.STATE_DIR_REASON})` };
  } catch (error) {
    return usage(`could not resolve the state dir through config.js: ${error?.message || error}`);
  }
}

// set and unset: a state dir that does not exist is a typo, never one to
// create (the store's write would make it).
async function existingStateDir(explicit) {
  const ctx = await resolveStateDir(explicit);
  if (!fs.statSync(ctx.stateDir, { throwIfNoEntry: false })?.isDirectory()) usage(`no state dir at ${ctx.stateDir}`);
  return ctx;
}

// The env files config.js would load, highest priority first: the shell's
// instance.envFiles row (either spelling, resolved by the loader), else the
// checkout's .env.local and .env.
function envFileList() {
  const row = SCHEMA.find((r) => r.key === "instance.envFiles");
  let named;
  try {
    named = resolveConfig({ processEnv: SHELL_ENV, schema: [row] }).values[row.key];
  } catch (error) {
    return usage(error?.message || String(error));
  }
  return named ?? [path.join(CHECKOUT, ".env.local"), path.join(CHECKOUT, ".env")];
}

// The env files' credential lines, as written: within a file its first line
// of a name wins, and an earlier file wins over a later one (config.js's file
// layer). Only credential names are kept. `plan` (planEnvLines): its file is
// read as the rewrite will leave it.
function readEnvFiles(files, plan = null) {
  const names = new Set(credentialSpellings(SCHEMA));
  const fileEnv = {};
  for (const file of files) {
    let text;
    try {
      text = plan?.count && realpathOr(path.resolve(file)) === plan.real ? plan.next : fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") console.error(`secrets: cannot read ${file} (${error?.code || "error"}); its lines are not counted`);
      continue;
    }
    for (const [name, value] of parseEnvText(text)) {
      if (names.has(name) && !Object.hasOwn(fileEnv, name)) fileEnv[name] = value;
    }
  }
  return fileEnv;
}

// Does this env layer answer for the row: its first set spelling, not blank
// (the store's own rule).
function layerSets(row, env) {
  const name = rowSpellings(row).find((spelling) => typeof env[spelling] === "string");
  return name !== undefined && env[name].trim() !== "";
}

// One field of a status line: `-` for none, quoted when it would split the line.
const field = (value) => (value == null ? "-" : /^[\w:.+-]+$/.test(value) ? value : JSON.stringify(value));
const yesNo = (flag) => (flag ? "yes" : "no");

async function status(opts) {
  const mode = opts.mode ?? "primary";
  const envFiles = envFileList();
  const ctx = await resolveStateDir(opts.stateDir);
  const file = path.join(ctx.stateDir, "secrets.json");
  const fileEnv = readEnvFiles(envFiles);
  const store = createSecretStore({
    file,
    schema: SCHEMA,
    processEnv: SHELL_ENV,
    fileEnv,
    mode,
    stateDir: ctx.stateDir,
    envFiles,
    log: SILENT,
  });
  const rows = new Map(credentialRows(SCHEMA).map((row) => [row.key, row]));
  const keys = store.status().map((entry) => {
    const row = rows.get(entry.key);
    return {
      key: entry.key,
      source: entry.source,
      store: entry.stored,
      file: row ? layerSets(row, fileEnv) : false,
      env: row ? layerSets(row, SHELL_ENV) : false,
      setAt: entry.setAt,
      storedSource: entry.storedSource,
      match: entry.fileMatch,
    };
  });
  const fileStatus = store.fileStatus();
  if (opts.json) {
    console.log(JSON.stringify({ file, status: fileStatus, stateDir: ctx.stateDir, stateDirSource: ctx.source, mode, envFiles, keys }, null, 2));
    return;
  }
  console.log(`secrets.json: ${fileStatus}`);
  for (const k of keys) {
    console.log(
      `${k.key} source=${k.source} store=${yesNo(k.store)} file=${yesNo(k.file)} env=${yesNo(k.env)} ` +
        `setAt=${field(k.setAt)} stored=${field(k.storedSource)} match=${k.match == null ? "-" : yesNo(k.match)}`,
    );
  }
  console.log("");
  console.log(`file:      ${file} (state dir from ${ctx.source})`);
  console.log(`env files: ${envFiles.length ? envFiles.join(", ") : "none"} (a source for the primary only; this is mode ${mode})`);
}

// set's and unset's store: the primary's (process layer: this shell's env;
// file layer: the env files), waiting 5 s for the lock. Refused while the
// one-time import is still to run in this state dir. storeFor(plan) is the
// same store over the env files as `plan` will leave them.
async function writeStore(opts) {
  const envFiles = envFileList();
  const ctx = await existingStateDir(opts.stateDir);
  const file = path.join(ctx.stateDir, "secrets.json");
  const storeFor = (plan) => createSecretStore({
    file,
    schema: SCHEMA,
    processEnv: SHELL_ENV,
    fileEnv: readEnvFiles(envFiles, plan),
    mode: "primary",
    stateDir: ctx.stateDir,
    envFiles,
    worktreeRoot: WORKTREE_ROOT,
    lockWaitMs: LOCK_WAIT_MS,
    log: TO_STDERR,
  });
  const store = storeFor(null);
  const pending = store.importPending();
  if (pending.length) {
    refuse(`${file} does not exist yet and the server's one-time import would copy ${pending.join(", ")} into it, ` +
      "which a file written now would stop for good: start the server once so the import runs, then retry; nothing was written");
  }
  return { store, storeFor };
}

// --update-existing-env-line: env file `file` with the existing lines of
// `keys` (any of their spellings) rewritten to `value`, or removed when value
// is null. Every other byte is kept, line endings included, and no line is
// added. {file, real, target, mode, names, count, next}; count 0 (no such
// line, or no file) writes nothing. Refused before any write: a file that
// cannot be read or a directory the rename cannot write.
function planEnvLines(file, keys, value) {
  const abs = path.resolve(file);
  const plan = { file: abs, real: realpathOr(abs), target: resolveWriteTarget(abs), mode: 0o600, names: [], count: 0, next: null };
  let text;
  try {
    text = fs.readFileSync(plan.target, "utf8");
    plan.mode = fs.statSync(plan.target).mode & 0o7777;
  } catch (error) {
    if (error?.code === "ENOENT") return plan;
    refuse(`cannot read ${abs} (${error?.code || "error"}); nothing was written`);
  }
  const rows = credentialRows(SCHEMA).filter((row) => keys.includes(row.key));
  const wanted = new Set(rows.flatMap(rowSpellings));
  const out = [];
  for (const chunk of text.split(/(?<=\n)/)) {
    const line = chunk.replace(/\r?\n$/, "");
    const name = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1];
    if (!name || !wanted.has(name)) {
      out.push(chunk);
      continue;
    }
    plan.count += 1;
    if (!plan.names.includes(name)) plan.names.push(name);
    if (value === null) continue;
    try {
      out.push(`${formatEnvLine(name, value)}${chunk.slice(line.length)}`);
    } catch {
      // A value no line can hold: the store refuses it first (exit 2).
      out.push(chunk);
    }
  }
  plan.next = out.join("");
  if (plan.count) {
    try {
      fs.accessSync(path.dirname(plan.target), fs.constants.W_OK);
    } catch (error) {
      refuse(`cannot write ${path.dirname(plan.target)} to rewrite ${abs} (${error?.code || "error"}); nothing was written`);
    }
  }
  return plan;
}

// The planned rewrite, after the store's write (atomic, the mode kept).
function writeEnvLines(plan, done) {
  if (!plan?.count) return;
  try {
    writeAtomicText(plan.target, plan.next, { mode: plan.mode });
  } catch (error) {
    refuse(`secrets.json was written, but ${plan.file} could not be (${error?.code || "error"}): ` +
      `its ${plan.names.join(", ")} line(s) still hold the old value, which the server reads first; fix them by hand`);
  }
  console.log(`${done} ${plan.names.join(", ")} ${done === "removed" ? "from" : "in"} ${plan.file}`);
}

async function set(key, opts) {
  if (STORE_ONLY_KEYS.includes(key)) {
    refuse(`${key} is stored by the Gmail OAuth callback, with its email and scope: reconnect Google instead`, 2);
  }
  if (process.stdin.isTTY) usage("pipe the value on stdin (a terminal would echo it)");
  const { store: current, storeFor } = await writeStore(opts);
  let value;
  try {
    value = fs.readFileSync(0, "utf8");
  } catch (error) {
    refuse(`could not read the value from stdin (${error?.code || "error"})`);
  }
  // Exactly one: anything more is part of the value, which the store refuses.
  value = value.replace(/\r?\n$/, "");
  // The 409 rule then reads the file as rewritten: only the other layers count.
  const plan = opts.envLine === null ? null : planEnvLines(opts.envLine, [key], value);
  const store = plan?.count ? storeFor(plan) : current;
  try {
    if (opts.check) store.checkSet([{ key, value }], { source: "cli" });
    else store.set(key, value, { source: "cli" });
  } catch (error) {
    if (error?.code === "credential-overridden") {
      const where = error.source === "file" ? error.file || "an env file" : "this shell's env";
      refuse(`${error.name} in ${where} holds a different value, which would be read instead of the stored ${key}: ` +
        "remove it first; nothing was stored", 3);
    }
    refuse(reason(error), error?.code === "secrets-value" ? 2 : 1);
  }
  if (opts.check) {
    console.log(`set ${key}: --check passed, nothing written`);
    return;
  }
  console.log(`set ${key} (secrets.json)`);
  writeEnvLines(plan, "updated");
}

async function unset(keys, opts) {
  const { store } = await writeStore(opts);
  const plan = opts.envLine === null ? null : planEnvLines(opts.envLine, keys, null);
  let removed;
  try {
    ({ removed } = opts.check ? store.checkUnset(keys) : store.unset(keys));
  } catch (error) {
    refuse(reason(error));
  }
  if (opts.check) {
    console.log(`unset ${[...new Set(keys)].join(" ")}: --check passed, nothing written`);
    return;
  }
  for (const key of new Set(keys)) console.log(removed.includes(key) ? `unset ${key}` : `${key} was not stored`);
  writeEnvLines(plan, "removed");
}

// secrets.json's own entries, read-only as the store loads it (a newer
// file's entries still read; one that cannot be read is refused): get and
// export-env read the store, never the env layers. Returns key -> entry | null.
function readStored(file) {
  const row = stateFileRow("secrets");
  const { status: fileStatus, data } = loadStateFile(file, {
    name: row.name,
    version: row.version,
    minVersion: row.minVersion ?? 0,
    newerMode: row.newer,
    readOnly: true,
    validate: (json) => (isPlainObject(json) && (json.secrets === undefined || isPlainObject(json.secrets))) || "is not a secrets file",
    log: SILENT,
  });
  if (fileStatus !== "missing" && !isPlainObject(data)) refuse(`${file} could not be read (${fileStatus}); nothing was read from it`);
  const secrets = isPlainObject(data?.secrets) ? data.secrets : {};
  return (key) => {
    const entry = Object.hasOwn(secrets, key) ? secrets[key] : null;
    return isPlainObject(entry) && typeof entry.value === "string" && entry.value.trim() !== "" ? entry : null;
  };
}

// All of `text` to `fd`, which may be a non-blocking pipe.
function writeFd(fd, text) {
  const bytes = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    try {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    } catch (error) {
      if (error?.code !== "EAGAIN") refuse(`could not write to fd ${fd} (${error?.code || "error"})`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

async function get(key, opts) {
  const ctx = await resolveStateDir(opts.stateDir);
  const entry = readStored(path.join(ctx.stateDir, "secrets.json"))(key);
  if (!entry) refuse(`${key} is not stored`);
  if (opts.field === "host") {
    let host = "";
    try {
      host = new URL(entry.value).host;
    } catch {
      host = "";
    }
    if (!host) refuse(`the stored ${key} is not a URL with a host`);
    console.log(host);
  } else if (opts.field === "email") {
    if (typeof entry.email !== "string" || !entry.email) refuse(`${key} has no stored email`);
    console.log(entry.email);
  } else {
    writeFd(Number(opts.stdoutFd), entry.value);
  }
}

// The on-disk spelling (.native: a case-insensitive volume's own case, which
// the JS realpath does not restore), else the lexical path.
function realpathOr(abs) {
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return path.resolve(abs);
  }
}

// The git work tree holding `dir`, or null (none, or git cannot tell).
function gitTopLevel(dir) {
  const result = spawnSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    env: { PATH: SHELL_ENV.PATH || "/usr/bin:/bin", HOME: SHELL_ENV.HOME || "" },
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 10_000,
  });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

// Is `target` (lexically or through its parent's real path) inside `root`?
function inside(target, root) {
  const forms = [target, path.join(realpathOr(path.dirname(target)), path.basename(target))];
  return [root, realpathOr(root)].some((base) =>
    forms.some((form) => {
      const rel = path.relative(base, form);
      return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    }));
}

async function exportEnv(target, opts) {
  const file = path.resolve(target);
  if (!PROJECT_DOTENV.test(path.basename(file))) {
    refuse(`export-env writes a file named like .env.<name>.local, which no instance's file routes serve ` +
      `(e.g. ../report-viewer-backups/.env.secrets-export.local); ${path.basename(file)} is not`, 2);
  }
  if (inside(file, CHECKOUT)) refuse(`${file} is inside this checkout (${CHECKOUT}), where a credential file could be committed: export outside it`, 2);
  const top = gitTopLevel(realpathOr(path.dirname(file)));
  if (top) refuse(`${file} is inside the git work tree ${top}, where a credential file could be committed: export outside it`, 2);
  const ctx = await resolveStateDir(opts.stateDir);
  const stored = readStored(path.join(ctx.stateDir, "secrets.json"));
  const names = [];
  const lines = [];
  for (const row of credentialRows(SCHEMA)) {
    const entry = stored(row.key);
    if (!entry) continue;
    try {
      lines.push(`${formatEnvLine(row.env, entry.value)}\n`);
    } catch (error) {
      refuse(`${row.key} cannot be written as an env line (${reason(error)}); nothing was written`);
    }
    names.push(row.env);
  }
  let fd;
  try {
    fd = fs.openSync(file, "wx", 0o600);
  } catch (error) {
    refuse(error?.code === "EEXIST" ? `${file} exists; export-env never overwrites: name a new file` : `could not create ${file} (${error?.code || "error"})`);
  }
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, lines.join(""));
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    refuse(`could not write ${file} (${error?.code || "error"}); it was removed`);
  }
  fs.closeSync(fd);
  for (const name of names) console.log(`exported ${name}`);
  if (!names.length) console.log(`exported nothing: no credential with an env name is stored (${file} is empty)`);
  if (stored("google.refreshToken")) console.error("secrets: google.refreshToken has no env name and was not exported");
}

const { opts, positionals } = parseArgs(process.argv.slice(2));
const [command, ...rest] = positionals;
// Per command: its positionals [min, max] and the flags it takes (--state-dir: all).
const allowed = {
  status: { args: [0, 0], flags: ["json", "mode"] },
  set: { args: [1, 1], what: "a key", flags: ["envLine", "check"] },
  unset: { args: [1, Infinity], what: "a key", flags: ["envLine", "check"] },
  get: { args: [1, 1], what: "a key", flags: ["field", "stdoutFd"] },
  "export-env": { args: [1, 1], what: "a file", flags: [] },
};
const FLAGS = { json: "--json", mode: "--mode", field: "--field", stdoutFd: "--stdout-fd", envLine: "--update-existing-env-line", check: "--check" };
if (!command) usage();
if (!Object.hasOwn(allowed, command)) usage(`unknown command ${command}`);
const spec = allowed[command];
const given = (key) => opts[key] !== null && opts[key] !== false;
for (const [key, flag] of Object.entries(FLAGS)) {
  if (given(key) && !spec.flags.includes(key)) usage(`${flag} does not apply to ${command}`);
}
if (rest.length < spec.args[0]) usage(`${command} needs ${spec.what}`);
if (rest.length > spec.args[1]) usage(`unexpected argument ${rest.at(-1)}`);
if (opts.mode !== null && !INSTANCE_MODES.includes(opts.mode)) usage(`--mode is one of ${INSTANCE_MODES.join(", ")}`);
if (command === "set" || command === "unset" || command === "get") {
  for (const key of rest) if (!KEYS.includes(key)) usage(`unknown key ${key}; one of ${KEYS.join(", ")}`);
}
if (command === "get") {
  if (given("field") === given("stdoutFd")) usage("get takes one of --field or --stdout-fd");
  if (given("field")) {
    if (!Object.hasOwn(FIELD_KEYS, opts.field)) usage("--field is host or email");
    if (!FIELD_KEYS[opts.field].includes(rest[0])) usage(`--field ${opts.field} reads ${FIELD_KEYS[opts.field].join(", ")} only`);
  } else if (!/^\d+$/.test(opts.stdoutFd) || Number(opts.stdoutFd) < 3) {
    usage("--stdout-fd is a descriptor of 3 or more (stdout and stderr end up in logs)");
  }
}

if (command === "status") await status(opts);
else if (command === "set") await set(rest[0], opts);
else if (command === "unset") await unset(rest, opts);
else if (command === "get") await get(rest[0], opts);
else await exportEnv(rest[0], opts);
