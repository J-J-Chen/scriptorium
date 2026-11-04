// The one load path for a JSON state file (phase 2 increment 2.1): read,
// classify, and never let a bad or unfamiliar file be silently overwritten.
// Writes stay in atomic-json.js; this module only loads.
//
// loadStateFile(file, opts) -> { status, data, problem }
//   missing      no file: data = defaults().
//   ok           parsed, the supported version, validates.
//   migrated     an OLDER version: the raw bytes were first copied to
//                <backupDir>/<base>.v<N>.<ts> (0600, newest `keepBackups` per
//                base kept), then migrations[N], migrations[N+1], ... ran and
//                the result validated. The caller persists on its next save.
//   quarantined  unreadable, not JSON, an unrecognised version, a failed
//                validation or a migration that threw: the file is moved aside
//                (quarantineCorruptFile, `<file>.corrupt-<ts>`), onProblem
//                fires once and data = defaults().
//   newer        written by a NEWER version: data is the parsed file when it
//                validates, else null. The caller applies its `newerMode`
//                (STATE_FILES below): readOnly (serve it, save() answers true
//                unwritten), refuseNew (serve it, refuse new entries, never
//                write), roundTrip / writeThrough (keep saving it with the
//                fields this version does not know). It is never moved aside,
//                except a newer file that fails validation under roundTrip or
//                writeThrough: the store is about to write over it, so it is
//                quarantined instead (status quarantined).
//   corrupt      readOnly only: what would have been quarantined. readOnly
//                never renames or copies anything; it only classifies (config
//                load, `settings.mjs preview`, `state.mjs list`).
// A missing or null version reads as 0, so a file from before versions were
// written takes the older path (backup, then migrations from 0). A missing
// migrations[n] step passes the data through unchanged. `minVersion` (default
// 0) is the oldest version a store can migrate: a file below it, version-less
// included, is an unrecognised version and is quarantined, never backed up.
//
// quarantineStateFile(file, {name, cardKey, log, onProblem, detail}) is the
// same move-aside-and-report for a store whose own processing of loaded data
// fails (a parseable but unusable file): it never crashes the boot instead.
// toFiniteNumber(value, fallback) coerces a number read from disk without the
// throw Number() gives an object whose toString/valueOf is not callable.
//
// onProblem({code, name, file, cardKey, quarantinedTo, backupTo, version,
// supported, mode, detail}) fires for "corrupt", "newer" and "backup-failed".
// `cardKey` keys the corrupt card only (a store's legacy key), or a problem
// that brings its own title and body (config.js's config-diagnostics card);
// every other card is `state-file:<name>:<code>`. A
// problem carries file NAMES and paths only, never file content: a JSON.parse
// message quotes the bytes it choked on, so it is never passed on or logged.
//
// createStateProblemReporter({log}) -> {onProblem, attach(store | null),
// problems(), clear(cardKey)} turns
// problems into `system` cards (watchdog pill + in-app toast; never OS push):
// action priority, except the newer card of a store that keeps writing
// (roundTrip, writeThrough), which is fyi, and a custom card that names its own.
// Its problems() lists the last PROBLEM_LOG_LIMIT problems it was handed, oldest
// first, as {at, name, code, file (a base name), quarantinedTo (the moved-aside
// copy's base name, beside the file; else null), cardKey}: names, never paths
// or content (GET /api/settings/status serves it, 2.9a; the Settings page's
// Problems section, 2.10). Its clear(cardKey)
// ends a problem a store recovered from (settings.json's write-failed card once
// a retry writes): a queued one is dropped, a delivered card cleared.
//
// STATE_FILES is the one list of state files that load through here: name,
// file (relative to STATE_DIR), supported version, the oldest one it migrates
// (minVersion, when not 0), newer mode, the corrupt card's legacy key, how
// many backups to keep (keepBackups, when not the default 5) and the doc that
// owns it. `scripts/state.mjs`,
// `probe-state-newer` and the release checks walk it; a store that adopts
// loadStateFile adds its row.
// The stores that restore inside their factories report before the
// notification store exists, so problems queue until server.js attaches it;
// attach(null) (notifications off) drains the queue to the log only.
import fsSync from "node:fs";
import path from "node:path";
import { quarantineCorruptFile } from "./atomic-json.js";

const BACKUP_MODE = 0o600;

export const NEWER_MODES = ["readOnly", "refuseNew", "roundTrip", "writeThrough"];

export const STATE_FILES = Object.freeze(
  [
    { name: "workspaces", file: "workspaces.json", version: 1, newer: "readOnly", doc: "workspaces.md" },
    { name: "notifications", file: "notifications.json", version: 1, newer: "readOnly", doc: "notifications.md" },
    { name: "notifications-history", file: "notifications-history.json", version: 1, newer: "readOnly", doc: "notifications.md" },
    { name: "linear-dismissed", file: "linear-notifications.json", version: 1, newer: "readOnly", doc: "notifications.md" },
    { name: "gmail-dismissed", file: "gmail-notifications.json", version: 1, newer: "readOnly", doc: "notifications.md" },
    { name: "gcal-dnd", file: "notifications-gcal-dnd-occurrences.json", version: 1, newer: "readOnly", doc: "notifications.md" },
    { name: "usage", file: "usage.json", version: 1, newer: "readOnly", doc: "integrations.md" },
    { name: "slack-wake", file: "slack-wake-watches.json", version: 1, newer: "readOnly", doc: "agents.md" },
    {
      name: "terminals",
      file: "terminals.json",
      version: 2,
      newer: "writeThrough",
      cardKey: "terminal-registry-corrupt",
      doc: "terminal-backend.md",
    },
    { name: "tasks", file: "tasks.json", version: 1, newer: "readOnly", cardKey: "tasks-state-corrupt:tasks.json", doc: "agents.md" },
    {
      name: "tasks-history",
      file: "tasks-history.json",
      version: 1,
      newer: "readOnly",
      cardKey: "tasks-state-corrupt:tasks-history.json",
      doc: "agents.md",
    },
    {
      name: "claude-accounts",
      file: "claude-accounts.json",
      version: 2,
      minVersion: 1,
      newer: "refuseNew",
      doc: "claude-accounts.md",
    },
    { name: "window-descriptions", file: "window-descriptions.json", version: 1, newer: "readOnly", doc: "window-descriptions.md" },
    // The ticket-worktrees plugin's repo maps (3.12), under its own state dir (D8).
    { name: "ticket-worktrees-repos", file: "plugins/ticket-worktrees/repos.json", version: 1, newer: "readOnly", doc: "workspaces.md" },
    // The hooks-first agent state shadow counts (4.26, agent-adapter-state.js).
    {
      name: "agent-state-shadow",
      file: "agent-state-shadow.json",
      version: 1,
      minVersion: 1,
      newer: "readOnly",
      doc: "agent-adapters.md",
    },
    // A boot always writes its new token, so a newer file is written through.
    { name: "api-token", file: "api-token.json", version: 1, newer: "writeThrough", doc: "api-auth.md" },
    // npm run open's launch nonces (2.14): hashes that live 60 s; a newer file
    // keeps its fields as entries come and go.
    { name: "api-launch", file: "api-launch.json", version: 1, newer: "writeThrough", keepBackups: 1, doc: "api-auth.md" },
    // Plaintext credentials: one backup copy at most (state.mjs restore's copy of
    // the file it replaces), never the default five.
    { name: "secrets", file: "secrets.json", version: 1, minVersion: 1, newer: "refuseNew", keepBackups: 1, doc: "secrets.md" },
    // The settings store (config/settings.js, 2.9a): a newer file is served and
    // never written; a PATCH answers 409 settings-newer.
    { name: "settings", file: "settings.json", version: 1, minVersion: 1, newer: "readOnly", keepBackups: 1, doc: "settings.md" },
    // 2.2b: the Slack stores (plugins/slack/server), the Reviews store, the DND config.
    { name: "slack-notif-state", file: "slack-notifications.json", version: 6, newer: "readOnly", doc: "slack.md" },
    { name: "slack-user-names", file: "slack-user-names.json", version: 1, minVersion: 1, newer: "readOnly", doc: "slack.md" },
    { name: "slack-search-history", file: "slack-search-history.json", version: 2, minVersion: 1, newer: "readOnly", doc: "slack.md" },
    { name: "pr-reviews", file: "pr-reviews.json", version: 1, minVersion: 1, newer: "readOnly", doc: "pr-reviews.md" },
    // Loads once per boot; saves as usual (v1) with the keys it does not know.
    { name: "notifications-config", file: "notifications-config.json", version: 1, newer: "roundTrip", doc: "notifications.md" },
  ].map((row) => Object.freeze(row)),
);

// A row by name: a store takes its version, newer mode and card key from here,
// so the table cannot drift from the code that loads the file.
export function stateFileRow(name) {
  const row = STATE_FILES.find((r) => r.name === name);
  if (!row) throw new Error(`state-files: no STATE_FILES row named ${name}`);
  return row;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// `<ts>` sorts lexically in time order and is a safe file name (no ':').
function backupStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// This base's backups, oldest first: `<base>.v<N>.<ts>[-<n>]`, sorted by <ts>
// and then by the numeric collision suffix (so `-10` follows `-9`), then by
// <N>, so no order rests on the directory listing's. Exported for
// `scripts/state.mjs` (list counts them; restore takes the newest).
export function listBackups(backupDir, base) {
  const pattern = new RegExp(`^${escapeRegExp(base)}\\.v(\\d+)\\.(.+?)(?:-(\\d+))?$`);
  let names;
  try {
    names = fsSync.readdirSync(backupDir);
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const match = pattern.exec(name);
      return match ? { name, version: Number(match[1]), stamp: match[2], seq: Number(match[3] || 1) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.seq - b.seq || a.version - b.version));
}

// Copy the exact bytes of an older-version file aside before migrating it. An
// identical newest copy of the same version is reused, so a store that does not
// save after loading (a ledger nobody touched) adds no copy per boot. Created
// lazily: the backups dir appears on the first backup, never at load time.
// Pruning never takes the copy just written, whatever the other names' stamps
// (a clock set back, a state dir from another machine). A copy whose
// millisecond already has copies takes the suffix after the highest of them
// (any <N>), never a lower name pruning freed: that would sort it before the
// copies it is newer than, and the next prune would take it.
function backupOlder(file, bytes, { backupDir, version, keepBackups }) {
  const base = path.basename(file);
  fsSync.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const existing = listBackups(backupDir, base);
  const newestSame = existing.filter((b) => b.version === version).at(-1);
  if (newestSame) {
    const at = path.join(backupDir, newestSame.name);
    try {
      if (fsSync.readFileSync(at).equals(bytes)) return at;
    } catch {
      // Unreadable: take a fresh copy below.
    }
  }
  const stamp = backupStamp();
  const nameAt = (n) => path.join(backupDir, `${base}.v${version}.${stamp}${n > 1 ? `-${n}` : ""}`);
  let n = 1 + Math.max(0, ...existing.filter((b) => b.stamp === stamp).map((b) => b.seq));
  while (fsSync.existsSync(nameAt(n))) n += 1;
  const target = nameAt(n);
  fsSync.writeFileSync(target, bytes, { mode: BACKUP_MODE, flag: "wx" });
  fsSync.chmodSync(target, BACKUP_MODE);
  const others = listBackups(backupDir, base).filter((b) => b.name !== path.basename(target));
  const keepOthers = Math.max(1, keepBackups) - 1;
  for (const old of others.slice(0, Math.max(0, others.length - keepOthers))) {
    try {
      fsSync.unlinkSync(path.join(backupDir, old.name));
    } catch {
      // Best effort: a backup that will not go stays one more boot.
    }
  }
  return target;
}

// `scripts/state.mjs restore`'s copy of the file it is about to replace: the
// loader's naming, mode and identical-copy reuse, so `restore` can take it back
// in turn. `bytes` defaults to the file as it is now. It prunes nothing by
// default (a restore never deletes a backup; the loader's next backup prunes).
// Returns the backup's path; throws when the copy could not be made.
export function copyToBackups(file, { bytes, backupDir, version, keepBackups = Infinity }) {
  return backupOlder(file, bytes ?? fsSync.readFileSync(file), { backupDir, version, keepBackups });
}

const NEWER_LOG = {
  readOnly: "not saving it this session",
  refuseNew: "serving it, refusing new entries and not saving it this session",
  roundTrip: "saving it as usual, keeping the fields this version does not know",
  writeThrough: "writing it through, keeping its version and the fields this version does not know",
};

function validationVerdict(validate, data) {
  if (typeof validate !== "function") return true;
  try {
    const verdict = validate(data);
    if (verdict === true) return true;
    return typeof verdict === "string" && verdict ? verdict : "failed validation";
  } catch (error) {
    return `validation threw (${error?.name || "Error"})`;
  }
}

export function loadStateFile(file, {
  name = path.basename(file),
  version = 1,
  minVersion = 0,
  versionOf = (json) => json.version,
  validate,
  migrations = {},
  defaults = () => null,
  backupDir = path.join(path.dirname(file), "backups"),
  keepBackups = 5,
  cardKey,
  newerMode = "readOnly",
  readOnly = false,
  log = console,
  onProblem,
} = {}) {
  const base = path.basename(file);
  const mode = NEWER_MODES.includes(newerMode) ? newerMode : "readOnly";
  const report = (problem) => {
    const full = { name, file, cardKey, ...problem };
    if (typeof onProblem === "function") {
      try {
        onProblem(full);
      } catch (error) {
        log.warn?.(`[state] ${name}: problem reporter failed:`, error?.message || error);
      }
    }
    return full;
  };

  // Everything that would quarantine: in readOnly mode it only classifies.
  const corrupt = (detail) => {
    if (readOnly) {
      return { status: "corrupt", data: defaults(), problem: report({ code: "corrupt", quarantinedTo: null, detail }) };
    }
    const problem = quarantineStateFile(file, { name, cardKey, log, onProblem, detail });
    return { status: "quarantined", data: defaults(), problem };
  };

  // The bytes as read: the backup copies these exactly; parsing decodes them.
  let bytes;
  let raw;
  try {
    bytes = fsSync.readFileSync(file);
    raw = bytes.toString("utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing", data: defaults(), problem: null };
    return corrupt(`could not be read (${error?.code || "error"})`);
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return corrupt("is not valid JSON");
  }

  let onDisk;
  try {
    onDisk = versionOf(json);
  } catch {
    return corrupt("has no readable version");
  }
  if (onDisk === undefined || onDisk === null) onDisk = 0;
  if (!Number.isInteger(onDisk) || onDisk < 0 || onDisk < minVersion) return corrupt("has an unrecognised version");

  if (onDisk > version) {
    const verdict = validationVerdict(validate, json);
    const writes = mode === "roundTrip" || mode === "writeThrough";
    // A store that keeps writing would replace a file it cannot read with its
    // own empty one: move it aside first, so it can be restored.
    if (writes && verdict !== true) return corrupt(`is v${onDisk} from a newer version and ${verdict}`);
    log.warn?.(`[state] ${name}: ${base} is v${onDisk}, written by a newer version (this one reads v${version}); ${NEWER_LOG[mode]}`);
    return {
      status: "newer",
      data: verdict === true ? json : null,
      problem: report({ code: "newer", version: onDisk, supported: version, mode }),
    };
  }

  if (onDisk === version) {
    const verdict = validationVerdict(validate, json);
    if (verdict !== true) return corrupt(verdict);
    return { status: "ok", data: json, problem: null };
  }

  // Older: back up the raw bytes, then migrate step by step.
  let backupTo = null;
  let problem = null;
  if (!readOnly) {
    try {
      backupTo = backupOlder(file, bytes, { backupDir, version: onDisk, keepBackups });
    } catch (error) {
      log.warn?.(`[state] ${name}: could not back up ${base} before migrating (${error?.code || "error"})`);
      problem = report({ code: "backup-failed", version: onDisk, supported: version, detail: error?.code || "error" });
    }
  }
  let data = json;
  for (let step = onDisk; step < version; step += 1) {
    const migrate = migrations[step];
    if (typeof migrate !== "function") continue;
    try {
      data = migrate(data);
    } catch (error) {
      return corrupt(`failed to migrate from v${step} (${error?.name || "Error"})`);
    }
  }
  const verdict = validationVerdict(validate, data);
  if (verdict !== true) return corrupt(`failed validation after migrating from v${onDisk} (${verdict})`);
  if (!readOnly) {
    log.log?.(
      `[state] ${name}: migrated ${base} v${onDisk} -> v${version}${backupTo ? ` (backup ${path.basename(backupTo)})` : ""}`,
    );
  }
  return { status: "migrated", data, problem, backupTo };
}

// Move a state file aside and report it as corrupt (loadStateFile's own path,
// and a store's when its processing of loaded data throws). Never throws.
export function quarantineStateFile(file, { name = path.basename(file), cardKey, log = console, onProblem, detail = "could not be used" } = {}) {
  const base = path.basename(file);
  const quarantinedTo = quarantineCorruptFile(file, log);
  log.warn?.(
    `[state] ${name}: ${base} ${detail}; ${quarantinedTo ? `moved aside as ${path.basename(quarantinedTo)}` : "could not be moved aside"}, starting without it`,
  );
  const problem = { name, file, cardKey, code: "corrupt", quarantinedTo, detail };
  if (typeof onProblem === "function") {
    try {
      onProblem(problem);
    } catch (error) {
      log.warn?.(`[state] ${name}: problem reporter failed:`, error?.message || error);
    }
  }
  return problem;
}

// A number from a state file: a finite number, or a numeric string, else the
// fallback. Never throws (Number() does on {"toString": 1}).
export function toFiniteNumber(value, fallback = 0) {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

// The card a problem becomes. Names files and paths, never content. A problem
// that brings its own title and body (config.js's config-diagnostics card,
// phase 2 increment 2.3b) keeps them, and its priority when it names one.
export function stateProblemCard(problem) {
  const base = path.basename(problem.file || problem.name || "state file");
  // A problem that brings its own title and body is its caller's card, keyed
  // by its cardKey; otherwise cardKey is a store's legacy corrupt-card key.
  const custom = typeof problem.title === "string" && typeof problem.body === "string";
  const key =
    (custom || problem.code === "corrupt") && problem.cardKey ? problem.cardKey : `state-file:${problem.name}:${problem.code}`;
  if (custom) return { key, title: problem.title, body: problem.body, priority: problem.priority };
  if (problem.code === "newer") {
    const written = `${base} was written by a newer version (v${problem.version}; this one reads v${problem.supported}).`;
    const restore = `Upgrade, or run \`node scripts/state.mjs restore ${problem.name}\` to go back to an older copy.`;
    const bodies = {
      readOnly: `${written} It was left as it is, and changes made this session are not saved. ${restore}`,
      refuseNew: `${written} What it holds is still served, but nothing new is added and nothing is saved this session. ${restore}`,
      roundTrip: `${written} This version keeps saving it and keeps the fields it does not know.`,
      writeThrough: `${written} This version keeps saving it, keeping its version and the fields it does not know.`,
    };
    const mode = NEWER_MODES.includes(problem.mode) ? problem.mode : "readOnly";
    return {
      key,
      title: `${base} is from a newer version`,
      body: bodies[mode],
      priority: mode === "roundTrip" || mode === "writeThrough" ? "fyi" : "action",
    };
  }
  if (problem.code === "backup-failed") {
    return {
      key,
      title: `${base} could not be backed up`,
      body: `${base} (v${problem.version}) was migrated to v${problem.supported} without a backup copy; see the server log.`,
    };
  }
  return {
    key,
    title: `${base} was corrupt`,
    body: problem.quarantinedTo
      ? `${base} could not be read and was moved aside as ${problem.quarantinedTo}; the app started without it.`
      : `${base} could not be read or moved aside (see the server log); the app started without it.`,
  };
}

const PROBLEM_LOG_LIMIT = 50;

export function createStateProblemReporter({ log = console, now = () => new Date() } = {}) {
  // undefined: not attached yet (queue); null: notifications off (log only).
  let target;
  const queue = [];
  const seen = [];

  function deliver(problem) {
    const card = stateProblemCard(problem);
    try {
      // A fresh card per problem: an older identical card the owner dismissed
      // must not swallow a later one (the tasks-state-corrupt rule).
      target.clearSystem(card.key);
      target.reportSystem({
        type: problem.type ?? `state-file-${problem.code}`,
        key: card.key,
        title: card.title,
        body: card.body,
        priority: card.priority || "action",
      });
    } catch (error) {
      log.warn?.(`[state] ${problem.name}: could not raise its card:`, error?.message || error);
    }
  }

  function logOnly(problem) {
    const card = stateProblemCard(problem);
    log.warn?.(`[state] ${problem.name}: ${card.title} (no card: notifications are off). ${card.body}`);
  }

  // problems()'s entry: names only, and never a throw on a malformed problem.
  function remember(problem) {
    let cardKey = null;
    try {
      cardKey = stateProblemCard(problem).key;
    } catch {
      cardKey = null;
    }
    seen.push({
      at: now().toISOString(),
      name: typeof problem.name === "string" ? problem.name : null,
      code: typeof problem.code === "string" ? problem.code : null,
      file: typeof problem.file === "string" && problem.file ? path.basename(problem.file) : null,
      quarantinedTo:
        typeof problem.quarantinedTo === "string" && problem.quarantinedTo ? path.basename(problem.quarantinedTo) : null,
      cardKey,
    });
    if (seen.length > PROBLEM_LOG_LIMIT) seen.splice(0, seen.length - PROBLEM_LOG_LIMIT);
  }

  function onProblem(problem) {
    if (!problem || typeof problem !== "object") return;
    remember(problem);
    if (target === undefined) queue.push(problem);
    else if (target === null) logOnly(problem);
    else deliver(problem);
  }

  function attach(store) {
    target =
      store && typeof store.reportSystem === "function" && typeof store.clearSystem === "function"
        ? store
        : null;
    for (const problem of queue.splice(0)) {
      if (target) deliver(problem);
      else logOnly(problem);
    }
  }

  function problems() {
    return seen.map((entry) => ({ ...entry }));
  }

  // The problem behind `cardKey` is over (a store's retry wrote the file): a
  // queued one is dropped, a delivered card cleared. problems() keeps its entry.
  function clear(cardKey) {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      let key = null;
      try {
        key = stateProblemCard(queue[i]).key;
      } catch {
        key = null;
      }
      if (key === cardKey) queue.splice(i, 1);
    }
    if (!target) return;
    try {
      target.clearSystem(cardKey);
    } catch (error) {
      log.warn?.(`[state] could not clear the ${cardKey} card:`, error?.message || error);
    }
  }

  return { onProblem, attach, problems, clear };
}

export { isPlainObject };
