// The settings store (phase 2 increment 2.9a): STATE_DIR/settings.json, the
// owner's choices for every schema row whose `sources` lists "settings" (its
// dotted key is its path in the file), plus two metadata fields of its own:
// `onboarding.completedAt` and `migratedFrom`. config.js builds it at load
// (SETTINGS) and serves live(key); server.js calls commitBoot() once, after
// its Slack wall, and serves it on /api/settings and /api/config.
//
// What reads it for behaviour (2.9b): config.js's RESOLVED takes bootLayer()
// (the file as config.js loads, read-only) as its settings layer, so every
// frozen export (ENV, the *_ENABLED constants, readRow) follows a setting no
// env line overrides, from the next restart; the credential-backed four
// (integrations.{slack,linear,gmail,gcal}.enabled) are left out of that layer
// and read through live() at call time, so a PATCH applies to them at once
// (their rows say restartRequired: false).
//
// createSettingsStore({file, schema, workspacesFile, resolveWith, configured,
//   rawEnv, envFiles, budgets, now, lockWaitMs, debounceMs, log})
//   resolveWith(settings) -> config/load.js resolveConfig's {values, sources,
//     spellings, diagnostics} over the launched env, the env files and
//     `settings` (config.js closes over its private layers and mode);
//     resolveWith({}) is the env-only resolution adopt-current copies.
//   configured(id) -> boolean for the credential-backed four (slack, linear,
//     gmail, gcal: config.js integrationConfigured).
//   rawEnv(name) -> the raw env string a RAW_RULE_ROWS reader sees today
//     (config.js RAW_FLAG_ENV: the shell's, either spelling, else an env file's), so
//     adopt-current stores what that flag does, not the bool grammar.
//   workspacesFile's existence is captured when the store is built (a stat,
//     no write), before the workspace store can move a corrupt one aside.
//   budgets() -> {preset, rule}: this boot's budget preset (config.js BUDGETS,
//     config/budgets.js; phase 5 increment 5.13). Called only from a creation,
//     commitBoot and rows(), after config.js has loaded.
//
// The file: read lazily, read-only (state-files.js loadStateFile, the
// `settings` STATE_FILES row: v1, minVersion 1, newer readOnly), so building
// the store at config.js load reads nothing and an --import-check writes
// nothing. A value the schema refuses is not the file's problem: it resolves to
// the row's default (a `warn invalid` diagnostic, source "settings") and rows()
// flags it. A newer file is served and never written: patch() answers 409
// settings-newer and save() answers true without writing.
//
// commitBoot({reporter, log}) (once; later calls return the first result):
//   1. replays what the read-only load logged or reported (the newer card);
//   2. a corrupt file is moved aside (state-file:settings:corrupt), then
//      treated as missing;
//   3. a missing file is created (computeCreation below): adopt-current when
//      workspaces.json existed when the store was built (an existing
//      install), else first-run. It is
//      written under `settings.json.lock` (config/file-lock.js) and only while
//      the file is still missing (one that appeared is loaded instead); a
//      failed write logs, raises state-file:settings:write-failed, keeps the
//      creation in memory and retries through the saver (a later write clears
//      that card through reporter.clear). It logs
//      `[settings] created settings.json (<migratedFrom>)`;
//   4. an existing file without a valid `budgets.preset` (every install from
//      before 5.13) gains `budgets: {preset, rule, at}` (budgets(), the rule
//      that decided it, now()), any other `budgets` fields kept, and logs
//      `[settings] recorded budgets preset=<p> rule=<r>`; a creation carries it
//      already, a newer file is never written, a failed write retries through
//      the saver;
//   5. every boot logs `[settings] <migratedFrom> firstRun=<bool>
//      overridden=<n>` (n: settings rows an env line overrides; no values).
// Before commitBoot a missing (or corrupt) file reads as a provisional
// creation, computed per call and never written, so an early reader sees what
// the boot will create.
//
// live(key): any non-secret input row, resolved process > file > settings >
// default over the store's current document (a row with no settings source
// resolves as config.js's RESOLVED does). Throws on an unknown or secret key.
// rows(): per settings row {key, env, value, stored, source, overriddenBy,
// type, values, default, restartRequired, invalid, doc} (doc: the schema's
// one-line description, the Settings page's hint; default: under this boot's
// budget preset).
// patch({key: value, ...}): all or nothing; every error carries .code and
// .status (the HTTP status a route answers). Besides the rows it takes
// ONBOARDING_KEY ("onboarding.completedAt", 2.10's first-run checklist):
// `true` stamps the store's now() once (a later true changes nothing), any
// other value is setting-invalid; it is never overridden and never needs a
// restart.
//   409 settings-newer      the file is from a newer version: nothing changes;
//   400 setting-unknown     a key that is not a settings row;
//   400 setting-invalid     a value the row's type refuses (null, or a blank
//                           string, unsets the key: the default applies), or
//                           a number outside the row's min..max (the message
//                           names the range: load.js settingInput, which
//                           also stores a 0 under zeroMeans as 0); a
//                           path row's leading ~ or ~/ is the home directory,
//                           and a path still not absolute is refused;
//   409 setting-overridden  an env line (process or file) decides the key; the
//                           error names the spelling and where, and carries
//                           keys (every overridden key asked), source, name;
//   503 settings-not-ready  the file is missing or corrupt and commitBoot has
//                           not run (its creation would replace the change).
// Then the coerced values are applied to a copy, the saver is armed, and it
// returns {changed, restartRequired, values} (keys whose stored value changed;
// those of rows with restartRequired !== false: all but the credential-backed
// four; each changed key's live value, the stamp for ONBOARDING_KEY).
// save() (the debounced saver's, 250 ms): synchronous, never throws, true or
// false (false re-arms it): nothing dirty or a newer file -> true unwritten;
// else under the lock (lockWaitMs) writeAtomicJson at 0600 -> true. A file
// changed on disk since this store last loaded or wrote it (its ino, mtimeMs
// and size) is re-read and only the keys patched since are re-applied
// (`[settings] settings.json changed on disk; merged`), so an offline
// `settings.mjs set` is not reverted. A held lock or a failed write logs
// `[settings] save failed: <code>` (the first, then at most once a minute
// until a write succeeds) -> false.
// flush() saves now ({ok}); server.js's lifecycle runs it on stop and exit.
// firstRun(): onboarding.completedAt is null. meta(): {migratedFrom,
// completedAt, status, newer}. fileStatus(): the load status (missing, ok,
// newer, corrupt, quarantined). current(): the document in memory.
// armBudgetEnforce(at): records retention's Apply-now consent as
// budgets.enforceArmedAt (5.14), saved like a patch; false on a newer file.
// bootLayer(): config.js's settings layer for RESOLVED (2.9b), read once and
// read-only: an ok, migrated or newer file's data less the credential-backed
// four, else {} (missing or corrupt: the creation commitBoot writes resolves
// every other row as the env alone does, so RESOLVED is the same either way).
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDebouncedSaver, writeAtomicJson } from "../atomic-json.js";
import { isPlainObject, loadStateFile, quarantineStateFile, stateFileRow } from "../state-files.js";
import { createFileLock } from "./file-lock.js";
import { storedBudgetPreset } from "./budgets.js";
import { parseEnvText, presetRow, settingInput, settingsValue, settingWant } from "./load.js";

// The integrations a credential backs: creation enables each one exactly when
// its credential resolves (configured(id)).
export const CREDENTIAL_INTEGRATIONS = Object.freeze(["slack", "linear", "gmail", "gcal"]);
export const MIGRATED_FROM = Object.freeze(["adopt-current", "first-run"]);
export const ONBOARDING_KEY = "onboarding.completedAt";
const SILENT = Object.freeze({ log() {}, info() {}, warn() {}, error() {} });
const DEBOUNCE_MS = 250;
const SAVE_FAILED_LOG_MS = 60_000;
const WRITE_FAILED_CARD = "state-file:settings:write-failed";

// The rows server.js still decides from the raw env string, not the schema's
// bool grammar: CURSOR_HOOKS is on only for "1" (cursor-hooks.js
// cursorUserHooksEnabled reads the line as written, config/env.js readRawFlag,
// when an env line sets it). The
// grammar reads `true`/`on`/`yes` as on, so adopt-current takes this row from
// the raw rule instead, keeping what the flag does today. TASKS, WEBGL and
// AGENT_FORK left this table in 2.9b: server.js reads them through readRow
// (the bool grammar, since 2.5a), so adopt-current stores their resolved value.
export const RAW_RULE_ROWS = Object.freeze({
  "host.cursorHooks": Object.freeze({ name: "CURSOR_HOOKS", rule: (raw) => raw === "1" }),
});

// A path row's value as stored: a leading ~ or ~/ is the home directory.
export function expandHome(value, home = os.homedir()) {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

// The rows settings.json holds: a "settings" source, never a credential, wire
// or removed row.
export function settingsRows(schema) {
  return schema.filter((row) => !row.secret && !row.wire && !row.removed && (row.sources || []).includes("settings"));
}

// "slack" for integrations.slack.enabled, else null.
export function credentialIntegrationOf(key) {
  const match = /^integrations\.([^.]+)\.enabled$/.exec(key);
  return match && CREDENTIAL_INTEGRATIONS.includes(match[1]) ? match[1] : null;
}

// A JSON-safe copy of a resolved value (a list row's frozen array), null for unset.
function plain(value) {
  if (value === undefined) return null;
  return Array.isArray(value) ? [...value] : value;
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

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

// The settings.json a missing file is created as (pure). adopt-current (an
// existing install: workspaces.json exists) writes what each row resolves to
// on this boot from the env alone (process > file > default; an unset string
// or path row is null); first-run writes each row's default. Either way a
// credential-backed integration is enabled exactly when its credential
// resolves, and adopt-current marks onboarding done. With rawEnv, adopt-current
// takes the RAW_RULE_ROWS from today's raw rule over rawEnv(name). A row with
// `settingsCreate: false` (logging.maxBytes, agents.stateMode,
// integrations.usage.enabled) is left out either way: unset, it follows the
// row's default, including a later version's new default (the usage row: its
// provider rows decide). So is a row
// with a legacyDefault (5.13): unset, it follows the budget preset. With
// `budgets` ({preset, rule}), the file records it as `budgets: {preset, rule,
// at}` (at: nowIso).
export function computeCreation({ schema, resolved, configured, adopt, nowIso, rawEnv = null, budgets = null }) {
  const doc = { version: stateFileRow("settings").version };
  for (const row of settingsRows(schema)) {
    if (row.settingsCreate === false || row.legacyDefault !== undefined) continue;
    const id = credentialIntegrationOf(row.key);
    const raw = RAW_RULE_ROWS[row.key];
    let value;
    if (id) value = Boolean(configured(id));
    else if (adopt && raw && rawEnv) value = raw.rule(rawEnv(raw.name));
    else if (adopt) value = plain(resolved.values[row.key]);
    else value = plain(row.default);
    setPath(doc, row.key, value);
  }
  doc.onboarding = { completedAt: adopt ? nowIso : null };
  doc.migratedFrom = adopt ? "adopt-current" : "first-run";
  if (budgets) doc.budgets = { preset: budgets.preset, rule: budgets.rule, at: nowIso };
  return doc;
}

// settings.json's shape check (loadStateFile's validate: true or why not): an
// object with a numeric version, each section (a settings row's first key
// segment, and onboarding) an object when present, migratedFrom a string or
// null. A value's own validity is the loader's (resolveConfig), never this.
// scripts/settings.mjs reads the file through it too.
export function settingsFileValidator(schema) {
  const sections = [...new Set([...settingsRows(schema).map((row) => row.key.split(".")[0]), "onboarding"])];
  return (json) => {
    if (!isPlainObject(json)) return "is not an object";
    if (typeof json.version !== "number") return "has no numeric version";
    for (const section of sections) {
      if (json[section] !== undefined && !isPlainObject(json[section])) return `has a \`${section}\` that is not an object`;
    }
    if (json.migratedFrom !== undefined && json.migratedFrom !== null && typeof json.migratedFrom !== "string") {
      return "has a `migratedFrom` that is not a string";
    }
    return true;
  };
}

// A store error: .code and .status, a message naming keys, env names and
// paths only.
function settingsError(code, status, message, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

// The 409 sentence for an overridden key: the spelling to remove and where.
export function settingOverriddenMessage({ key, source, name, file }) {
  const where = source === "file"
    ? `is set in ${file || "an env file"} and overrides the ${key} setting: remove that line and restart.`
    : `is set in the service's environment (the launchd plist or the shell) and overrides the ${key} setting: ` +
      "remove it there and restart.";
  return `${name} ${where}`;
}

const { acquireLock, releaseLock } = createFileLock({
  busyError: (message, extra) => settingsError("settings-locked", 503, message, extra),
  tag: "[settings]",
});

export function createSettingsStore({
  file,
  schema,
  workspacesFile = path.join(path.dirname(file), "workspaces.json"),
  resolveWith,
  configured = () => false,
  rawEnv = null,
  envFiles = [],
  budgets = null,
  now = () => new Date(),
  lockWaitMs = 500,
  debounceMs = DEBOUNCE_MS,
  log = console,
} = {}) {
  const row = stateFileRow("settings");
  const lockPath = `${file}.lock`;
  const rows = settingsRows(schema);
  const keys = Object.freeze(rows.map((r) => r.key));
  const rowOf = new Map(rows.map((r) => [r.key, r]));
  // live() answers any input row a settings.json could not hide either.
  const liveRows = new Map(schema.filter((r) => !r.secret && !r.wire && !r.removed).map((r) => [r.key, r]));
  const validSettingsFile = settingsFileValidator(schema);
  // adopt-current's evidence, taken now: the workspace store's restore (later
  // in the boot) may move a corrupt workspaces.json aside.
  const workspacesExisted = fsSync.existsSync(workspacesFile);

  let loaded = null;
  let committed = null;
  // The document in memory once known: the file's data, or the creation.
  let doc = null;
  // Bumped on every change of `doc`; live() resolves once per revision.
  let revision = 0;
  let liveMemo = null;
  let dirty = false;
  // The creation is not on disk yet: a file that appears first is loaded
  // instead of being written over.
  let pendingCreation = false;
  let newerSeen = false;
  const pendingLog = [];
  const pendingProblems = [];
  // The file as this store last loaded or wrote it ("ino:mtimeMs:size", null
  // when missing), and the keys patched since (key -> value, null unsets):
  // save() re-applies only those over a file another writer changed.
  let diskIdentity = null;
  const patchedSince = new Map();
  // commitBoot's reporter (the write-failed card a later write clears).
  let bootReporter = null;
  let writeFailedRaised = false;
  let saveFailures = 0;
  let saveFailedLoggedAt = null;

  function identityOf() {
    try {
      const stat = fsSync.statSync(file);
      return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  function loadOptions(logTo, onProblem) {
    return {
      name: row.name,
      version: row.version,
      minVersion: row.minVersion ?? 0,
      newerMode: row.newer,
      readOnly: true,
      validate: validSettingsFile,
      defaults: () => null,
      log: logTo,
      onProblem,
    };
  }

  function load() {
    if (loaded) return loaded;
    // Before the read: a change between the two then reads as changed.
    diskIdentity = identityOf();
    const result = loadStateFile(file, loadOptions({
      log: (...args) => pendingLog.push(["log", args]),
      info: (...args) => pendingLog.push(["log", args]),
      warn: (...args) => pendingLog.push(["warn", args]),
    }, (problem) => pendingProblems.push(problem)));
    loaded = { status: result.status, data: isPlainObject(result.data) ? result.data : null };
    if (loaded.status === "newer") newerSeen = true;
    return loaded;
  }

  function adoptDoc(next) {
    doc = deepFreeze(next);
    revision += 1;
  }

  function isNewer() {
    return newerSeen || load().status === "newer";
  }

  function creation() {
    return computeCreation({
      schema,
      resolved: resolveWith({}),
      configured,
      adopt: workspacesExisted,
      nowIso: now().toISOString(),
      rawEnv,
      budgets: budgets?.() ?? null,
    });
  }

  // The document: the file's (a newer one's too, or an empty one when its data
  // did not validate), the creation once commitBoot ran, else a provisional
  // creation for a missing or corrupt file.
  function current() {
    if (doc) return doc;
    const state = load();
    if (state.status === "ok" || state.status === "migrated") adoptDoc(state.data);
    else if (state.status === "newer") adoptDoc(state.data ?? { version: row.version });
    else return deepFreeze(creation());
    return doc;
  }

  function resolveLive() {
    const settings = current();
    if (doc && liveMemo?.revision === revision) return liveMemo.resolved;
    const resolved = resolveWith(settings);
    if (doc) liveMemo = { revision, resolved };
    return resolved;
  }

  function live(key) {
    const r = liveRows.get(key);
    if (!r) throw new Error(`settings: no live value for ${key} (unknown, a credential, wire or removed row)`);
    return resolveLive().values[key];
  }

  // The first env file whose text sets `name` (the 409 path only).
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

  function overriddenBy(key, resolved = resolveLive()) {
    const source = resolved.sources[key];
    if (source !== "process" && source !== "file") return null;
    const name = resolved.spellings?.[key]?.name ?? rowOf.get(key)?.env ?? key;
    return { key, source, name, file: source === "file" ? fileOrigin(name) : null };
  }

  function rowsView() {
    const resolved = resolveLive();
    const settings = current();
    const invalid = new Set(resolved.diagnostics
      .filter((d) => d.source === "settings" && d.code === "invalid").map((d) => d.key));
    return rows.map((r) => {
      const source = resolved.sources[r.key];
      return {
        key: r.key,
        env: r.env,
        value: plain(resolved.values[r.key]),
        stored: plain(settingsValue(settings, r.key)),
        source,
        overriddenBy: source === "process" || source === "file" ? resolved.spellings?.[r.key]?.name ?? r.env : null,
        type: r.type,
        values: r.values ? [...r.values] : null,
        default: plain(presetRow(r, budgets?.()?.preset).default),
        restartRequired: r.restartRequired !== false,
        invalid: invalid.has(r.key),
        doc: typeof r.doc === "string" ? r.doc : null,
      };
    });
  }

  function patch(pairs) {
    if (isNewer()) {
      throw settingsError("settings-newer", 409, "settings.json was written by a newer version: nothing is saved this session");
    }
    if (!isPlainObject(pairs) || !Object.keys(pairs).length) {
      throw settingsError("setting-invalid", 400, "a settings change is an object of one or more key: value pairs");
    }
    const asked = Object.keys(pairs);
    const onboarding = asked.includes(ONBOARDING_KEY);
    const rowKeys = asked.filter((key) => key !== ONBOARDING_KEY);
    const unknown = rowKeys.filter((key) => !rowOf.has(key));
    if (unknown.length) {
      throw settingsError("setting-unknown", 400, `${unknown.join(", ")} ${unknown.length === 1 ? "is not a setting" : "are not settings"}`,
        { keys: unknown });
    }
    if (onboarding && pairs[ONBOARDING_KEY] !== true) {
      throw settingsError("setting-invalid", 400, `${ONBOARDING_KEY} takes true (the server stamps the time)`, { keys: [ONBOARDING_KEY] });
    }
    const next = new Map();
    for (const key of rowKeys) {
      const r = rowOf.get(key);
      const raw = typeof pairs[key] === "string" ? pairs[key].trim() : pairs[key];
      if (raw === null || raw === "") {
        next.set(key, null);
        continue;
      }
      const given = r.type === "path" && typeof raw === "string" ? expandHome(raw) : raw;
      const input = given === undefined ? { invalid: true, want: settingWant(r) } : settingInput(r, given);
      if (input.invalid) {
        throw settingsError("setting-invalid", 400, `${key} takes ${input.want} (or null to unset it)`, { keys: [key] });
      }
      if (r.type === "path" && !path.isAbsolute(String(input.value))) {
        throw settingsError("setting-invalid", 400, `${key} takes an absolute path (a leading ~/ is the home directory), ` +
          "or null to unset it", { keys: [key] });
      }
      next.set(key, plain(input.value));
    }
    const resolved = resolveLive();
    const overridden = rowKeys.map((key) => overriddenBy(key, resolved)).filter(Boolean);
    if (overridden.length) {
      const [first] = overridden;
      throw settingsError("setting-overridden", 409, settingOverriddenMessage(first), {
        keys: overridden.map((o) => o.key), source: first.source, name: first.name, file: first.file,
      });
    }
    if (!doc) {
      throw settingsError("settings-not-ready", 503, "settings.json is not created yet (the server has not finished booting); try again");
    }
    const copy = structuredClone(doc);
    const changed = [];
    for (const [key, value] of next) {
      const before = JSON.stringify(plain(settingsValue(doc, key)));
      if (value === null) deletePath(copy, key);
      else setPath(copy, key, value);
      if (JSON.stringify(plain(settingsValue(copy, key))) !== before) changed.push(key);
    }
    if (onboarding && copy.onboarding?.completedAt == null) {
      const stamp = now().toISOString();
      setPath(copy, ONBOARDING_KEY, stamp);
      next.set(ONBOARDING_KEY, stamp);
      changed.push(ONBOARDING_KEY);
    }
    if (changed.length) {
      adoptDoc(copy);
      for (const key of changed) patchedSince.set(key, next.get(key));
      dirty = true;
      saver.saveSoon();
    }
    return {
      changed,
      restartRequired: changed.filter((key) => key !== ONBOARDING_KEY && rowOf.get(key).restartRequired !== false),
      values: Object.fromEntries(changed.map((key) => [key, key === ONBOARDING_KEY ? next.get(key) : live(key) ?? null])),
    };
  }

  // `[settings] save failed: <code>`: the first failure, then at most once a
  // minute (the saver retries every debounce) until a write succeeds.
  function saveFailed(error) {
    saveFailures += 1;
    const at = now().getTime();
    if (saveFailedLoggedAt !== null && at - saveFailedLoggedAt < SAVE_FAILED_LOG_MS) return false;
    const more = saveFailures > 1 ? ` (${saveFailures} failures so far)` : "";
    saveFailedLoggedAt = at;
    log.warn?.(`[settings] save failed: ${error?.code || "error"}${more}`);
    return false;
  }

  function saved() {
    if (saveFailures > 1) log.log?.(`[settings] settings.json written after ${saveFailures} failed saves`);
    saveFailures = 0;
    saveFailedLoggedAt = null;
    if (writeFailedRaised) {
      writeFailedRaised = false;
      try {
        bootReporter?.clear?.(WRITE_FAILED_CARD);
      } catch (error) {
        log.warn?.("[settings] could not clear the write-failed card:", error?.message || error);
      }
    }
  }

  // The saver's save(): synchronous, never throws, true or false.
  let lastSave = null;
  function save() {
    lastSave = null;
    if (!dirty) return true;
    if (isNewer()) {
      dirty = false;
      lastSave = "newer";
      return true;
    }
    let held;
    try {
      held = acquireLock(lockPath, lockWaitMs, log);
    } catch (error) {
      return saveFailed(error);
    }
    try {
      const onDisk = identityOf();
      const disk = loadStateFile(file, loadOptions(SILENT));
      if (disk.status === "newer") {
        newerSeen = true;
        dirty = false;
        lastSave = "newer";
        return true;
      }
      if (pendingCreation && disk.status !== "missing") {
        // Someone created it first (scripts/settings.mjs set): theirs stands.
        pendingCreation = false;
        dirty = false;
        if ((disk.status === "ok" || disk.status === "migrated") && isPlainObject(disk.data)) {
          loaded = { status: "ok", data: disk.data };
          diskIdentity = onDisk;
          patchedSince.clear();
          adoptDoc(disk.data);
          lastSave = "appeared";
        } else {
          lastSave = "unreadable";
        }
        return true;
      }
      if (!pendingCreation && onDisk !== diskIdentity && (disk.status === "ok" || disk.status === "migrated") &&
        isPlainObject(disk.data)) {
        // Another writer (an offline settings.json set) changed it since this
        // store read it: theirs, with only this process's patches on top.
        const merged = structuredClone(disk.data);
        for (const [key, value] of patchedSince) {
          // recordBudgets only fills a missing preset: one the other writer
          // stored meanwhile stands (scripts/settings.mjs set budgets.preset).
          if (key === "budgets" && storedBudgetPreset(disk.data)) continue;
          if (value === null) deletePath(merged, key);
          else setPath(merged, key, value);
        }
        adoptDoc(merged);
        log.log?.("[settings] settings.json changed on disk; merged");
      }
      writeAtomicJson(file, doc, { mode: 0o600 });
      loaded = { status: "ok", data: doc };
      diskIdentity = identityOf();
      patchedSince.clear();
      pendingCreation = false;
      dirty = false;
      lastSave = "written";
      saved();
      return true;
    } catch (error) {
      return saveFailed(error);
    } finally {
      releaseLock(lockPath, held, log);
    }
  }

  const saver = createDebouncedSaver({ save, debounceMs, log, label: "settings" });

  function flush() {
    return saver.flush();
  }

  function overriddenCount() {
    const resolved = resolveLive();
    return keys.filter((key) => ["process", "file"].includes(resolved.sources[key])).length;
  }

  function firstRun() {
    const settings = current();
    if (isNewer() && !isPlainObject(settings.onboarding)) return false;
    return settings.onboarding?.completedAt == null;
  }

  function meta() {
    const settings = current();
    return {
      migratedFrom: typeof settings.migratedFrom === "string" ? settings.migratedFrom : null,
      completedAt: settings.onboarding?.completedAt ?? null,
      status: fileStatus(),
      newer: isNewer(),
    };
  }

  function fileStatus() {
    return load().status;
  }

  function commitBoot({ reporter, log: out = log } = {}) {
    if (committed) return committed;
    bootReporter = reporter ?? null;
    const report = (problem) => {
      try {
        reporter?.onProblem?.(problem);
      } catch (error) {
        out.warn?.("[settings] problem reporter failed:", error?.message || error);
      }
    };
    const state = load();
    for (const [level, args] of pendingLog.splice(0)) out[level]?.(...args);
    const result = { status: state.status, created: null, written: false };
    if (state.status === "corrupt") {
      pendingProblems.length = 0;
      quarantineStateFile(file, { name: row.name, log: out, detail: "could not be read", onProblem: report });
      loaded = { status: "quarantined", data: null };
      diskIdentity = identityOf();
      result.status = "quarantined";
    } else {
      for (const problem of pendingProblems.splice(0)) report(problem);
    }
    if (state.status === "missing" || result.status === "quarantined") {
      const created = creation();
      result.created = created.migratedFrom;
      adoptDoc(created);
      dirty = true;
      pendingCreation = true;
      if (save()) {
        if (lastSave === "written") {
          result.written = true;
          out.log?.(`[settings] created settings.json (${created.migratedFrom})`);
        } else if (lastSave === "appeared") {
          out.log?.("[settings] settings.json appeared before the creation was written: it is used instead");
        } else {
          out.warn?.("[settings] settings.json appeared but could not be read: the created settings are kept in memory");
        }
      } else {
        report({
          name: row.name,
          file,
          code: "write-failed",
          cardKey: WRITE_FAILED_CARD,
          title: "settings.json could not be written",
          body: `settings.json (${created.migratedFrom}) could not be written in ${path.dirname(file)}; the settings are kept in ` +
            "memory and the write is retried (see the server log).",
        });
        writeFailedRaised = true;
        saver.saveSoon();
      }
    }
    if (!result.created) recordBudgets(out);
    committed = result;
    const settings = current();
    out.log?.(`[settings] ${settings.migratedFrom ?? "unknown"} firstRun=${firstRun()} overridden=${overriddenCount()}`);
    return result;
  }

  // commitBoot's step 4: an existing file that lacks a valid budgets.preset
  // records this boot's, keeping any other budgets fields. Through the
  // patched-keys path, so a file another writer changes first keeps its other
  // keys, and save() drops this patch when that writer stored a valid preset.
  function recordBudgets(out) {
    const chosen = budgets?.();
    if (!chosen || isNewer()) return;
    const settings = current();
    if (!doc || storedBudgetPreset(settings)) return;
    const value = {
      ...(isPlainObject(settings.budgets) ? settings.budgets : {}),
      preset: chosen.preset,
      rule: chosen.rule,
      at: now().toISOString(),
    };
    const copy = structuredClone(doc);
    setPath(copy, "budgets", value);
    adoptDoc(copy);
    patchedSince.set("budgets", value);
    dirty = true;
    if (save() && lastSave === "written") {
      const kept = storedBudgetPreset(current());
      out.log?.(current().budgets?.at === value.at
        ? `[settings] recorded budgets preset=${chosen.preset} rule=${chosen.rule}`
        : `[settings] budgets preset=${kept} was stored meanwhile; kept (this boot runs ${chosen.preset})`);
    } else if (dirty) {
      saver.saveSoon();
    }
  }

  // Retention's Apply now (src/server/core/retention.js, 5.14): an install whose
  // retention.mode resolves enforce from a preset (not env, not a new install)
  // stays in report until the user applies once; this records that consent as
  // `budgets.enforceArmedAt`, keeping the other budgets fields. Through the
  // patched-keys path like recordBudgets; a newer file is never written (false).
  // True once armed, now or before.
  function armBudgetEnforce(at = now().toISOString()) {
    if (isNewer()) return false;
    const settings = current();
    if (!doc) return false;
    if (typeof settings.budgets?.enforceArmedAt === "string") return true;
    const stamp = typeof at === "string" ? at : now().toISOString();
    const copy = structuredClone(doc);
    setPath(copy, "budgets.enforceArmedAt", stamp);
    adoptDoc(copy);
    patchedSince.set("budgets.enforceArmedAt", stamp);
    dirty = true;
    saver.saveSoon();
    return true;
  }

  // config.js's settings layer (see the header): load() buffers its log and
  // problems for commitBoot, so an --import-check stays silent and writes nothing.
  function bootLayer() {
    const state = load();
    if (!["ok", "migrated", "newer"].includes(state.status) || !isPlainObject(state.data)) return {};
    const layer = structuredClone(state.data);
    for (const id of CREDENTIAL_INTEGRATIONS) deletePath(layer, `integrations.${id}.enabled`);
    return deepFreeze(layer);
  }

  return {
    keys,
    live,
    bootLayer,
    rows: rowsView,
    patch,
    overriddenBy: (key) => {
      if (!rowOf.has(key)) throw new Error(`settings: unknown setting ${key}`);
      return overriddenBy(key);
    },
    commitBoot,
    armBudgetEnforce,
    flush,
    firstRun,
    meta,
    fileStatus,
    current,
    get revision() {
      return revision;
    },
  };
}
