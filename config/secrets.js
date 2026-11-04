// The SecretStore (phase 2 increments 2.6a, 2.6b): every credential the
// server uses, behind one object, so no credential lives in process.env and no
// child can inherit one. config.js builds it at load from the env it captured,
// then deletes every credential spelling from process.env; server.js reads
// through it (get / view), calls config.js's commitBoot() once, after its
// instance lock, for the corrupt-file quarantine and the one-time import into
// STATE_DIR/secrets.json, and stores a Connect's value with set / setMany
// (scripts/secrets.mjs set / unset write through the same calls).
//
// createSecretStore({file, schema, processEnv, fileEnv, mode, stateDir,
//   envFiles, gmailOauthFile, refuseImportUnder, worktreeRoot, canonical, now,
//   lockWaitMs, log})
//   The credential rows are the schema's `secret` rows that are not wire rows,
//   plus the store-only google.refreshToken (no env name: the Gmail OAuth
//   callback's refresh token, with its email and scope).
//
// get(key) takes the first of these layers that answers:
//   suppressed  a suppress([key], reason) (the live-Slack wall, onUnsafeUrl)
//             answers undefined, over every other layer, until a set of that
//             key (a Connect after onUnsafeUrl applies at once).
//   process   the env the server was launched with.
//   file      the env files, only where the row's fileModes allow this mode
//             (the primary): a dev or probe instance never uses the owner's
//             .env.local credentials.
//   store     secrets.json.
// Within the process and file layers a row's first set spelling decides, as
// in config/load.js: "" (or blanks) there skips the other env layer but not
// the store. A value is returned exactly as the env or file held it.
// source(key): suppressed | process | file | store | none
// ("suppressed": a suppress, or an env blank with nothing stored).
// status(): per key its source, whether the store holds it, the stored
// entry's setAt and source, the suppress reason, and fileMatch: whether the
// stored value equals the env files' (gmail-oauth.json's for
// google.refreshToken), null when either is missing. Never a value.
// fileStatus(): secrets.json's load status; meta(key): a stored entry's fields
// other than its value (google.refreshToken's email and scope).
// view(): credentialEnv, a frozen object whose env-named getters read get():
//   `credentialEnv.SLACK_API_TOKEN` is get("slack.userToken"). Its getters are
//   not enumerable and it serializes and inspects as names only, so spreading,
//   logging or JSON-encoding it never carries a value.
//
// Writes: set(key, value, {source, fields}), setMany(entries, {source}) and
// unset(keys) read secrets.json again under `<file>.lock` and write it whole
// (writeAtomicJson, 0600), changing only the keys named: other entries,
// invalid ones, `imported` and unknown top-level fields stay as read, and the
// memo becomes what was written (a CLI write the server missed is adopted).
//   - a value is a non-blank string of at most 8 KiB with no CR, LF or NUL;
//     `source` is connect or cli; only google.refreshToken takes `fields`
//     (email, scope). Else 400 secrets-value, before the lock.
//   - overriddenBy(key, value): a different non-blank value in the process or
//     file layer would hide the stored one until that line goes, so set
//     refuses it (409 credential-overridden, naming the env name and file).
//     The same value (trimmed) or a blank there is no conflict.
//   - a newer secrets.json, at load or on the re-read, refuses every write
//     this session (409 secrets-newer); a corrupt one is never overwritten
//     (500 secrets-corrupt), but once commitBoot has moved it aside a set
//     writes a new file.
//   - the lock (config/file-lock.js) is an O_EXCL file holding {pid, at}.
//     One 10 s old whose pid is dead, unreadable, this process's (a write
//     never spans two calls) or alive but started after the lock was written
//     (recycled: ps) is replaced, under an O_EXCL `<lock>.break` guard so
//     two breakers never both unlink; else a write waits up to lockWaitMs
//     (Atomics.wait blocks the server's event loop: 500 ms there, the CLI
//     5 s), then 503 secrets-locked. Nothing is left behind, written or not.
// checkSet(entries, {source}) and checkUnset(keys) throw what setMany and
// unset would, short of the lock, and write nothing: preflights (`secrets.mjs
// set --check`, `unset --check`).
// importPending(): the keys commitBoot's one-time import would copy were it to
// run now, else []: a write before it would create secrets.json and pre-empt
// the import for good, so scripts/secrets.mjs refuses one.
// Every error carries .code and .status (an fs error 500); none carries a value.
//
// secrets.json is read lazily, read-only (state-files.js loadStateFile,
// readOnly): building the store at config.js load reads nothing, so an
// --import-check, a CLI or a probe that imports config.js never touches it.
// commitBoot({reporter, log}) (once; later calls return the first result):
//   1. a corrupt file is moved aside and raises state-file:secrets:corrupt,
//      whose card names `node scripts/state.mjs restore secrets --from <copy>`;
//      a newer one raises the refuseNew newer card and is served, never written;
//   2. the one-time import runs only when secrets.json is missing, the mode is
//      primary, no secrets.json.corrupt-* sits beside it, and the state dir is
//      under no refuseImportUnder root (default: the OS temp dir and /tmp),
//      not inside worktreeRoot (a linked worktree's checkout: its bare boot is
//      inferred primary) and has no `.gate-state` segment. It copies the FILE
//      layer's values (never the process env's, nor a file value the launched
//      env blanks: the store would turn it back on) and gmail-oauth.json's
//      refresh token, email and scope,
//      with source "import", at 0600 through writeAtomicJson; both sources
//      stay untouched. It writes under the lock, and only while the file is
//      still missing (a concurrent `secrets.mjs set` is never overwritten); a
//      held lock skips it. It logs `[secrets] imported <names>` and raises the
//      secrets-imported card; with nothing to import it writes
//      {version: 1, secrets: {}};
//   3. it logs `[secrets] sources <key>=<source> ...`: names and sources only.
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomicJson } from "../atomic-json.js";
import { isPlainObject, loadStateFile, quarantineStateFile, stateFileRow } from "../state-files.js";
import { createFileLock } from "./file-lock.js";
import { parseEnvText, rowSpellings } from "./load.js";

export const STORE_ONLY_KEYS = Object.freeze(["google.refreshToken"]);
// What a Disconnect (2.7, POST /api/integrations/:id/disconnect) unsets, per
// integration id: its credential rows (google.refreshToken's email and scope
// are that entry's fields). Google's OAuth client goes only with forgetClient.
export const DISCONNECT_KEYS = Object.freeze({
  slack: Object.freeze(["slack.userToken", "slack.appToken", "slack.relayUrl", "slack.relayToken"]),
  linear: Object.freeze(["linear.apiKey"]),
  google: Object.freeze(["google.refreshToken"]),
  anthropic: Object.freeze(["anthropic.adminKey", "anthropic.costWorkspaceId"]),
});
const GOOGLE_CLIENT_KEYS = Object.freeze(["google.clientId", "google.clientSecret"]);
const GATE_STATE_SEGMENT = ".gate-state";
const WRITE_SOURCES = Object.freeze(["connect", "cli"]);
const RESERVED_FIELDS = Object.freeze(["value", "setAt", "source"]);
const MAX_VALUE_BYTES = 8192;
const SILENT = Object.freeze({ log() {}, info() {}, warn() {}, error() {} });

// A Disconnect's plan for integration `id`, or null for an id with none: the
// keys it unsets, and `overridden`, the store's overriddenBy() answer for each
// of them a non-blank process or file value holds (any value: the env line
// would keep the integration connected), which refuses it with 409. A
// file-sourced Google client blocks only a forgetClient Disconnect.
export function disconnectPlan(store, id, { forgetClient = false } = {}) {
  if (!Object.hasOwn(DISCONNECT_KEYS, id)) return null;
  const keys = [...DISCONNECT_KEYS[id], ...(id === "google" && forgetClient ? GOOGLE_CLIENT_KEYS : [])];
  return { keys, overridden: keys.map((key) => store.overriddenBy(key)).filter(Boolean) };
}

// The schema rows the store serves: credentials, not the wire secrets a spawn
// env exports.
export function credentialRows(schema) {
  return schema.filter((row) => row.secret === true && !row.wire && !row.removed);
}

// Every env spelling of every credential row (the names config.js deletes
// from process.env).
export function credentialSpellings(schema) {
  return credentialRows(schema).flatMap(rowSpellings);
}

function fileModeAllows(row, mode) {
  return !Array.isArray(row.fileModes) || row.fileModes.includes(mode);
}

// One env layer's answer for a row: null (no spelling set), {name, blank:
// true} (the first set spelling is empty or blank) or {name, value} (as
// written). The name is what a 409 tells the owner to remove.
function envLayer(row, layerEnv) {
  if (!layerEnv) return null;
  const name = rowSpellings(row).find((spelling) => typeof layerEnv[spelling] === "string");
  if (name === undefined) return null;
  const value = layerEnv[name];
  return value.trim() === "" ? { name, blank: true } : { name, value };
}

function validEntry(entry) {
  return isPlainObject(entry) && typeof entry.value === "string" && entry.value.trim() !== "";
}

// The file's shape: an object whose `secrets`, when present, is an object. An
// entry that is not {value: <non-empty string>, ...} is ignored, not fatal.
function validSecretsFile(json) {
  if (!isPlainObject(json)) return "is not an object";
  if (json.secrets !== undefined && !isPlainObject(json.secrets)) return "has a `secrets` that is not an object";
  return true;
}

function realpathOr(abs) {
  try {
    return fsSync.realpathSync(abs);
  } catch {
    return path.resolve(abs);
  }
}

// Is `dir` (in its lexical or real form) inside one of `roots` (in either form)?
function underAny(dir, roots, canonical) {
  const forms = new Set([path.resolve(dir), canonical(dir)]);
  for (const root of roots) {
    for (const rootForm of new Set([path.resolve(root), canonical(root)])) {
      for (const form of forms) {
        const rel = path.relative(rootForm, form);
        if (rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) return true;
      }
    }
  }
  return false;
}

// Why the one-time import may not run in this state dir, or null.
export function importRefusal({ stateDir, refuseImportUnder, worktreeRoot = null, canonical = realpathOr }) {
  const forms = [path.resolve(stateDir), canonical(stateDir)];
  if (forms.some((form) => form.split(path.sep).includes(GATE_STATE_SEGMENT))) return `under a ${GATE_STATE_SEGMENT} dir`;
  if (worktreeRoot && underAny(stateDir, [worktreeRoot], canonical)) return "inside a linked worktree";
  if (underAny(stateDir, refuseImportUnder, canonical)) return "under the temp dir";
  return null;
}

// gmail-oauth.json's refresh token as a store entry, or null.
function readGmailOauth(file) {
  try {
    const payload = JSON.parse(fsSync.readFileSync(file, "utf8"));
    if (typeof payload?.refreshToken !== "string" || !payload.refreshToken.trim()) return null;
    return {
      value: payload.refreshToken,
      email: typeof payload.email === "string" ? payload.email : "",
      scope: typeof payload.scope === "string" ? payload.scope : "",
    };
  } catch {
    return null;
  }
}

const INSPECT = Symbol.for("nodejs.util.inspect.custom");

// A store error: .code and .status (the HTTP status a route answers), a
// message naming keys, env names and paths only.
function secretsError(code, status, message, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

// The 409 sentence for an overriddenBy() answer: the env name to remove and
// where, never a value. server.js's Connect routes answer it before any
// upstream call, so they build it from overriddenBy() too.
export function credentialOverriddenMessage({ source, name, file }) {
  const where = source === "file"
    ? `is set in ${file || "an env file"} and overrides a Connect: remove that line and restart, then Connect again.`
    : "is set in the server's launch environment (the launchd plist or the shell) and overrides a Connect: " +
      "remove it there and restart, then Connect again.";
  return `${name} ${where}`;
}

// The write lock (config/file-lock.js, moved there in 2.9a): `secrets.json.lock`.
const { acquireLock, releaseLock } = createFileLock({
  busyError: (message, extra) => secretsError("secrets-locked", 503, message, extra),
  tag: "[secrets]",
});

export function createSecretStore({
  file,
  schema,
  processEnv = {},
  fileEnv = {},
  mode,
  stateDir = path.dirname(file),
  envFiles = [],
  gmailOauthFile = path.join(stateDir, "gmail-oauth.json"),
  refuseImportUnder = [os.tmpdir(), "/tmp"],
  worktreeRoot = null,
  canonical = realpathOr,
  now = () => new Date(),
  lockWaitMs = 500,
  log = console,
} = {}) {
  const row = stateFileRow("secrets");
  const lockPath = `${file}.lock`;
  const rows = credentialRows(schema);
  const keys = Object.freeze([...rows.map((r) => r.key), ...STORE_ONLY_KEYS]);
  const known = new Set(keys);

  // The env layers, captured once: process first, then the file where the
  // row's fileModes allow this mode. Nothing else keeps them. A file value the
  // launched env blanks is not imported: the store answers past a blank.
  const envLayers = new Map();
  const fileValues = new Map();
  const blankedFileKeys = [];
  for (const r of rows) {
    const fromProcess = envLayer(r, processEnv);
    const fromFile = fileModeAllows(r, mode) ? envLayer(r, fileEnv) : null;
    if (fromFile?.value !== undefined) fileValues.set(r.key, fromFile.value);
    if (fromFile?.value !== undefined && fromProcess?.blank) blankedFileKeys.push(r.key);
    if (fromProcess) envLayers.set(r.key, { source: "process", ...fromProcess });
    else if (fromFile) envLayers.set(r.key, { source: "file", ...fromFile });
  }

  const suppressed = new Map(); // key -> reason
  let loaded = null;
  let committed = null;
  // A newer secrets.json seen at load or by a write's re-read: no write this
  // session (the refuseNew contract).
  let newerSeen = false;
  // What the read-only load would have logged or reported before server.js has
  // a reporter: replayed by commitBoot.
  const pendingLog = [];
  const pendingProblems = [];

  // The read-only load's options; a write's re-read passes SILENT and no
  // onProblem, so it never replays a line or raises a card again.
  function loadOptions(logTo, onProblem) {
    return {
      name: row.name,
      version: row.version,
      minVersion: row.minVersion ?? 0,
      newerMode: row.newer,
      readOnly: true,
      validate: validSecretsFile,
      defaults: () => null,
      log: logTo,
      onProblem,
    };
  }

  function load() {
    if (loaded) return loaded;
    const result = loadStateFile(file, loadOptions({
      log: (...args) => pendingLog.push(["log", args]),
      info: (...args) => pendingLog.push(["log", args]),
      warn: (...args) => pendingLog.push(["warn", args]),
    }, (problem) => pendingProblems.push(problem)));
    loaded = { status: result.status, data: isPlainObject(result.data) ? result.data : null };
    return loaded;
  }

  function stored(key) {
    const secrets = load().data?.secrets;
    if (!isPlainObject(secrets) || !Object.hasOwn(secrets, key)) return null;
    return validEntry(secrets[key]) ? secrets[key] : null;
  }

  function assertKey(key) {
    if (!known.has(key)) throw new Error(`secrets: unknown key ${key}`);
  }

  function resolve(key) {
    assertKey(key);
    if (suppressed.has(key)) return { value: undefined, source: "suppressed" };
    const env = envLayers.get(key);
    if (env?.value !== undefined) return { value: env.value, source: env.source };
    const entry = stored(key);
    if (entry) return { value: entry.value, source: "store" };
    return { value: undefined, source: env?.blank ? "suppressed" : "none" };
  }

  function get(key) {
    return resolve(key).value;
  }

  function source(key) {
    return resolve(key).source;
  }

  // A stored entry's non-secret fields (google.refreshToken's email and scope).
  function meta(key) {
    assertKey(key);
    const entry = stored(key);
    if (!entry) return null;
    const out = {};
    for (const [field, value] of Object.entries(entry)) if (field !== "value") out[field] = value;
    return out;
  }

  function suppress(list, reason = "") {
    for (const key of list) {
      assertKey(key);
      suppressed.set(key, String(reason));
    }
  }

  // The first env file whose text sets `name` (the file layer is merged, so
  // it keeps no origin): read on the 409 path only.
  function fileOrigin(name) {
    for (const envFile of envFiles) {
      try {
        if (parseEnvText(fsSync.readFileSync(envFile, "utf8")).some(([key]) => key === name)) return envFile;
      } catch {
        // unreadable or gone since load: try the next
      }
    }
    return null;
  }

  // The env line that would hide a stored `value` of `key`, or null. Captured
  // at construction, so a pure function of the launched env; a suppress does
  // not count (a set lifts it).
  function overriddenBy(key, value) {
    assertKey(key);
    const env = envLayers.get(key);
    if (env?.value === undefined) return null;
    if (typeof value === "string" && env.value.trim() === value.trim()) return null;
    return { key, source: env.source, name: env.name, file: env.source === "file" ? fileOrigin(env.name) : null };
  }

  function overriddenError(over) {
    return secretsError("credential-overridden", 409, credentialOverriddenMessage(over), {
      source: over.source, name: over.name, file: over.file,
    });
  }

  const valueError = (message) => secretsError("secrets-value", 400, `secrets: ${message}`);

  // Why `text` may not be stored as `what` (one line of text), or null.
  function badText(text, what) {
    if (typeof text !== "string") return `${what} is not a string`;
    if (/[\r\n\0]/.test(text)) return `${what} contains a CR, LF or NUL`;
    return null;
  }

  // One entry checked before the lock: the key, the value, the fields (an
  // empty field is fine: the callback stores email "" when Google's profile
  // read fails).
  function checkEntry(input) {
    const { key, value, fields } = isPlainObject(input) ? input : {};
    assertKey(key);
    const bad = badText(value, `the value for ${key}`) ?? (value.trim() === "" ? `the value for ${key} is blank` : null);
    if (bad) throw valueError(bad);
    if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) throw valueError(`the value for ${key} is over ${MAX_VALUE_BYTES} bytes`);
    if (fields !== undefined && fields !== null && !isPlainObject(fields)) throw valueError(`the fields for ${key} are not an object`);
    const names = Object.keys(fields ?? {});
    if (names.length && !STORE_ONLY_KEYS.includes(key)) throw valueError(`${key} takes no fields`);
    for (const name of names) {
      if (RESERVED_FIELDS.includes(name)) throw valueError(`${key} cannot take a field named ${name}`);
      const badField = badText(fields[name], `the field ${name} of ${key}`);
      if (badField) throw valueError(badField);
    }
    return { key, value, fields: fields ?? {} };
  }

  function waitOf(opts) {
    const ms = opts?.lockWaitMs;
    return Number.isFinite(ms) && ms >= 0 ? ms : lockWaitMs;
  }

  function newerError() {
    return secretsError("secrets-newer", 409, "secrets.json was written by a newer version: nothing is saved this session");
  }

  // Read-modify-write under the lock. `mutate(secrets)` edits a copy of the
  // file's `secrets` and returns the keys it changed; with none, nothing is
  // written. A throw leaves the file and the memo as they were.
  function writeSecrets(mutate, opts) {
    if (newerSeen || loaded?.status === "newer") {
      newerSeen = true;
      throw newerError();
    }
    const held = acquireLock(lockPath, waitOf(opts), log);
    try {
      const current = loadStateFile(file, loadOptions(SILENT));
      if (current.status === "newer") {
        newerSeen = true;
        throw newerError();
      }
      if (current.status !== "ok" && current.status !== "missing") {
        throw secretsError(
          "secrets-corrupt",
          500,
          `secrets.json could not be read (${current.status}); nothing was saved: restart the server (it moves the file aside) or restore it`,
        );
      }
      const base = current.status === "ok" ? current.data : { version: row.version };
      const secrets = isPlainObject(base.secrets) ? { ...base.secrets } : {};
      const changed = mutate(secrets);
      if (!changed.length) {
        loaded = { status: current.status, data: current.status === "ok" ? current.data : null };
        return changed;
      }
      const doc = { ...base, version: row.version, secrets };
      writeAtomicJson(file, doc, { mode: 0o600 });
      if (committed?.status === "quarantined" && current.status === "missing") {
        log.log?.("[secrets] wrote a new secrets.json; the quarantined copy is kept");
      }
      loaded = { status: "ok", data: doc };
      return changed;
    } finally {
      releaseLock(lockPath, held, log);
    }
  }

  // An fs error from the lock or the write answers 500.
  function withStatus(fn) {
    try {
      return fn();
    } catch (error) {
      if (error && typeof error === "object" && error.status === undefined) error.status = 500;
      throw error;
    }
  }

  // setMany's checks before the lock: the entries, their source and the 409
  // rule for every key, so a refusal changes nothing.
  function checkedEntries(entries, opts) {
    if (!Array.isArray(entries) || !entries.length) throw valueError("a write needs at least one entry");
    if (!WRITE_SOURCES.includes(opts?.source)) throw valueError(`a write's source is ${WRITE_SOURCES.join(" or ")}`);
    const checked = entries.map(checkEntry);
    const keys = checked.map((e) => e.key);
    const twice = keys.find((key, i) => keys.indexOf(key) !== i);
    if (twice) throw valueError(`${twice} is given twice`);
    for (const { key, value } of checked) {
      const over = overriddenBy(key, value);
      if (over) throw overriddenError(over);
    }
    return checked;
  }

  // Store entries [{key, value, fields?}] in one write. A key written is no
  // longer suppressed.
  function setMany(entries, opts = {}) {
    return withStatus(() => {
      const checked = checkedEntries(entries, opts);
      const written = checked.map((e) => e.key);
      const setAt = now().toISOString();
      writeSecrets((secrets) => {
        for (const { key, value, fields } of checked) secrets[key] = { value, ...fields, setAt, source: opts.source };
        return written;
      }, opts);
      for (const key of written) suppressed.delete(key);
      return { written };
    });
  }

  function set(key, value, { fields, ...opts } = {}) {
    return setMany([{ key, value, fields }], opts);
  }

  // What writeSecrets would refuse before its mutate, without the lock: a
  // newer or unreadable secrets.json. Not the lock, which a write may still
  // wait out.
  function checkWritable() {
    if (newerSeen || load().status === "newer") throw newerError();
    const status = load().status;
    if (status !== "ok" && status !== "missing") {
      throw secretsError("secrets-corrupt", 500, `secrets.json could not be read (${status}); nothing would be saved`);
    }
  }

  // What setMany would refuse, without the lock or a write (`secrets.mjs set
  // --check`, a preflight).
  function checkSet(entries, opts = {}) {
    return withStatus(() => {
      const checked = checkedEntries(entries, opts);
      checkWritable();
      return { written: checked.map((e) => e.key) };
    });
  }

  function checkKeys(list) {
    if (!Array.isArray(list) || !list.length) throw valueError("unset needs at least one key");
    for (const key of list) assertKey(key);
  }

  // What unset would refuse, without the lock or a write; `removed` is what it
  // would remove as the file reads now (`secrets.mjs unset --check`).
  function checkUnset(list) {
    return withStatus(() => {
      checkKeys(list);
      checkWritable();
      const secrets = load().data?.secrets;
      return { removed: [...new Set(list)].filter((key) => isPlainObject(secrets) && Object.hasOwn(secrets, key)) };
    });
  }

  // Remove stored keys (the env layers still answer). A suppress stays.
  function unset(list, opts = {}) {
    return withStatus(() => {
      checkKeys(list);
      const removed = writeSecrets((secrets) => {
        const present = [...new Set(list)].filter((key) => Object.hasOwn(secrets, key));
        for (const key of present) delete secrets[key];
        return present;
      }, opts);
      return { removed };
    });
  }

  // Does the stored value equal the one the import would copy today (the env
  // files', gmail-oauth.json's)? null when either side is missing.
  function fileMatch(key, entry) {
    const current = key === "google.refreshToken" ? readGmailOauth(gmailOauthFile)?.value : fileValues.get(key);
    return entry && current !== undefined ? entry.value === current : null;
  }

  // Disconnect (2.7): remove `list` from the copies of secrets.json kept in
  // the state dir, under the lock: its backups (`backups/secrets.json.*`) and
  // the quarantined `secrets.json.corrupt-*`. A parsable copy holding any of
  // them is rewritten without them (writeAtomicJson, 0600); one that does not
  // parse, or is not a regular file (a symlink is never followed), is listed
  // in `unscrubbed` by its path under the state dir. Names only, never a value.
  function scrubCopies(list) {
    return withStatus(() => {
      if (!Array.isArray(list) || !list.length) throw valueError("a scrub needs at least one key");
      for (const key of list) assertKey(key);
      const dir = path.dirname(file);
      const base = path.basename(file);
      const listDir = (at) => {
        try {
          return fsSync.readdirSync(at).sort();
        } catch (error) {
          if (error?.code === "ENOENT") return [];
          throw error;
        }
      };
      const copies = listDir(dir).filter((name) => name.startsWith(`${base}.corrupt-`));
      const scrubbed = [];
      const unscrubbed = [];
      const backups = fsSync.lstatSync(path.join(dir, "backups"), { throwIfNoEntry: false });
      if (backups?.isDirectory()) {
        copies.push(...listDir(path.join(dir, "backups")).filter((name) => name.startsWith(`${base}.`)).map((name) => path.join("backups", name)));
      } else if (backups) {
        unscrubbed.push("backups");
      }
      const held = acquireLock(lockPath, lockWaitMs, log);
      try {
        for (const rel of copies) {
          const at = path.join(dir, rel);
          let doc = null;
          try {
            if (fsSync.lstatSync(at).isFile()) doc = JSON.parse(fsSync.readFileSync(at, "utf8"));
          } catch {
            doc = null;
          }
          if (!isPlainObject(doc) || (doc.secrets !== undefined && !isPlainObject(doc.secrets))) {
            unscrubbed.push(rel);
            continue;
          }
          const present = list.filter((key) => doc.secrets && Object.hasOwn(doc.secrets, key));
          if (!present.length) continue;
          const secrets = { ...doc.secrets };
          for (const key of present) delete secrets[key];
          writeAtomicJson(at, { ...doc, secrets }, { mode: 0o600 });
          scrubbed.push(rel);
        }
      } finally {
        releaseLock(lockPath, held, log);
      }
      return { scrubbed, unscrubbed };
    });
  }

  function status() {
    return keys.map((key) => {
      const entry = stored(key);
      return {
        key,
        source: source(key),
        stored: Boolean(entry),
        setAt: entry && typeof entry.setAt === "string" ? entry.setAt : null,
        storedSource: entry && typeof entry.source === "string" ? entry.source : null,
        suppressed: suppressed.has(key),
        reason: suppressed.has(key) ? suppressed.get(key) : null,
        fileMatch: fileMatch(key, entry),
      };
    });
  }

  function sourcesLine() {
    return `[secrets] sources ${keys.map((key) => `${key}=${source(key)}`).join(" ")}`;
  }

  // The env names a reader of process.env used, each a getter over get().
  const view = (() => {
    const object = {};
    const names = [];
    for (const r of rows) {
      for (const name of rowSpellings(r)) {
        names.push(name);
        const primary = name === r.env;
        Object.defineProperty(object, name, { enumerable: false, get: () => (primary ? get(r.key) : undefined) });
      }
    }
    const describe = () => `[credentialEnv: ${names.join(", ")}]`;
    Object.defineProperty(object, "toJSON", { enumerable: false, value: describe });
    Object.defineProperty(object, INSPECT, { enumerable: false, value: describe });
    Object.defineProperty(object, "toString", { enumerable: false, value: describe });
    return Object.freeze(object);
  })();

  function hasQuarantine() {
    const base = `${path.basename(file)}.corrupt-`;
    try {
      return fsSync.readdirSync(path.dirname(file)).some((name) => name.startsWith(base));
    } catch {
      return false;
    }
  }

  // The file layer's keys the import copies: never one the launched env blanks.
  const importableFileKeys = () => rows.map((r) => r.key).filter((key) => fileValues.has(key) && !blankedFileKeys.includes(key));

  // What the one-time import would copy were commitBoot to run now, or []:
  // only while secrets.json is missing on a primary whose import is not
  // refused (step 2 of commitBoot below). A CLI write then would create the
  // file and the import would never run.
  function importPending() {
    if (mode !== "primary" || load().status !== "missing" || hasQuarantine()) return [];
    if (importRefusal({ stateDir, refuseImportUnder, worktreeRoot, canonical })) return [];
    return [...importableFileKeys(), ...(readGmailOauth(gmailOauthFile) ? ["google.refreshToken"] : [])];
  }

  function runImport(out) {
    const secrets = {};
    const at = now().toISOString();
    for (const key of importableFileKeys()) secrets[key] = { value: fileValues.get(key), setAt: at, source: "import" };
    const gmail = readGmailOauth(gmailOauthFile);
    if (gmail) secrets["google.refreshToken"] = { ...gmail, setAt: at, source: "import" };
    const names = Object.keys(secrets);
    const from = [...envFiles.filter((f) => fsSync.existsSync(f)), ...(gmail ? [gmailOauthFile] : [])];
    const doc = names.length ? { version: row.version, secrets, imported: { at, from, keys: names } } : { version: row.version, secrets: {} };
    const failed = (error) => {
      out.warn?.(`[secrets] import failed: could not write ${path.basename(file)} (${error?.code || "error"}); the env files still serve`);
      return { imported: false, keys: [] };
    };
    // Under the lock, and only while the file is still missing: a
    // `secrets.mjs set` since the load must not be overwritten.
    let held;
    try {
      held = acquireLock(lockPath, lockWaitMs, out);
    } catch (error) {
      if (error?.code !== "secrets-locked") return failed(error);
      const skipped = `${path.basename(lockPath)} is held (pid ${error.pid ?? "unknown"})`;
      out.log?.(`[secrets] import skipped: ${skipped}`);
      return { imported: false, keys: [], skipped };
    }
    try {
      const current = loadStateFile(file, loadOptions(SILENT));
      if (current.status !== "missing") {
        loaded = { status: current.status, data: isPlainObject(current.data) ? current.data : null };
        const skipped = `${path.basename(file)} appeared`;
        out.log?.(`[secrets] import skipped: ${skipped}`);
        return { imported: false, keys: [], skipped };
      }
      writeAtomicJson(file, doc, { mode: 0o600 });
    } catch (error) {
      return failed(error);
    } finally {
      releaseLock(lockPath, held, out);
    }
    loaded = { status: "ok", data: doc };
    out.log?.(`[secrets] imported ${names.length ? names.join(",") : "none"}`);
    if (blankedFileKeys.length) out.log?.(`[secrets] not imported (blank in the launched env): ${blankedFileKeys.join(",")}`);
    return { imported: true, keys: names };
  }

  function commitBoot({ reporter, log: out = log } = {}) {
    if (committed) return committed;
    const report = (problem) => {
      try {
        reporter?.onProblem?.(problem);
      } catch (error) {
        out.warn?.("[secrets] problem reporter failed:", error?.message || error);
      }
    };
    const state = load();
    for (const [level, args] of pendingLog.splice(0)) out[level]?.(...args);
    const result = { status: state.status, imported: false, keys: [], skipped: null };
    if (state.status === "corrupt") {
      pendingProblems.length = 0;
      quarantineStateFile(file, {
        name: row.name,
        log: out,
        detail: "could not be read",
        onProblem: (problem) => {
          const copy = problem.quarantinedTo;
          report({
            ...problem,
            title: "secrets.json was corrupt",
            body: copy
              ? `secrets.json could not be read and was moved aside as ${copy}; credentials come from the env files ` +
                `until it is restored: \`node scripts/state.mjs restore secrets --from ${copy}\` (with the server stopped).`
              : "secrets.json could not be read or moved aside (see the server log); credentials come from the env files.",
          });
        },
      });
      loaded = { status: "quarantined", data: null };
      result.status = "quarantined";
    } else {
      for (const problem of pendingProblems.splice(0)) report(problem);
    }
    if (state.status === "missing" || result.status === "quarantined") {
      let skipped = null;
      if (mode !== "primary") skipped = "not the primary instance";
      else if (result.status === "quarantined" || hasQuarantine()) skipped = "a secrets.json.corrupt-* copy exists";
      else skipped = importRefusal({ stateDir, refuseImportUnder, worktreeRoot, canonical });
      if (skipped) {
        result.skipped = skipped;
        if (mode === "primary") out.log?.(`[secrets] import skipped: ${skipped}`);
      } else {
        Object.assign(result, runImport(out));
        if (result.keys.length) {
          report({
            name: row.name,
            file,
            code: "imported",
            type: "secrets-imported",
            cardKey: "secrets-imported",
            priority: "fyi",
            title: "Credentials copied into secrets.json",
            body:
              `${result.keys.join(", ")} now also live in ${file} (0600). Lines in the env files still take ` +
              "precedence while they are there; deleting one leaves the stored copy in use. " +
              "The env files and gmail-oauth.json were left as they were.",
          });
        }
      }
    }
    out.log?.(sourcesLine());
    committed = result;
    return result;
  }

  // secrets.json's load status (missing, ok, newer, corrupt, quarantined): the
  // read-only load runs on first use.
  function fileStatus() {
    return load().status;
  }

  return {
    keys, get, source, meta, suppress, status, sourcesLine, fileStatus, view: () => view, commitBoot, overriddenBy, set, setMany, checkSet, checkUnset, unset,
    scrubCopies, importPending,
  };
}
