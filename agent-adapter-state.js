// The hooks-first agent state shadow store (phase 4 increment 4.26): the
// evidence 4.27 reads before it lets the structured (hook) verdict decide an
// agent terminal's turn state. Not an adapter leaf: agent-activity.js keys an
// episode `<adapter>|<legacyState>|<hooksState>` (legacyState the screen
// machine's activity.state, hooksState the hooks-first verdict) and hands it
// here; this module counts the keys and persists them. Pure at import: no fs,
// no timer until a factory call.
//
// STATE_DIR/agent-state-shadow.json (the `agent-state-shadow` STATE_FILES row:
// v1, minVersion 1, newer readOnly):
//   {version: 1, since, counts: {<key>: {n, first, last, examples, fromHooks}},
//    transient: {<key>: n}}
// since is the earliest episode counted (ISO, null while empty); per key n episodes,
// the first and last episode start (ISO), the 3 newest starts, and fromHooks,
// how many of them the structured verdict decided hooksState for at some
// point in the episode, rather than the screen fallback alone (4.27's
// coverage; a field beyond the spec's shape; never above n).
// transient counts the disagreeing episodes that ended inside the grace
// (SHADOW_GRACE_MS), so never reached counts. No terminal id, cwd or text.
// Agreement is literal legacyState === hooksState. A count is evidence for
// 4.27, not a proof that hooks mode would behave identically: hooks mode has
// its own timers and edges.
//
// validateShadowFile checks key SHAPES (SHADOW_KEY_RE), never vocabulary
// membership: a newer version's well-shaped keys, its unknown top-level keys
// and its extra entry fields are kept and written back; record() only ever
// adds vocabulary keys (SHADOW_ADAPTERS x SHADOW_STATES^2), each map capped at
// SHADOW_MAX_KEYS.
//
// createAgentStateShadowStore({file, recording, writeAtomicJson,
//   createDebouncedSaver, backupDir, onStateProblem, saveDebounceMs, summaryMs,
//   now, log, every}) -> {load, record(key, {at, fromHooks}),
//   noteTransient(key), noteFromHooks(key), snapshot, stats, start, stop,
//   flush}
//   file null: memory only (no loader, no saver, no fs at all). recording
//   false (any mode but shadow): load still runs, so a corrupt or newer file
//   raises its card in every mode, but record and noteTransient are no-ops.
//   load(): loadStateFile; a corrupt file is quarantined (a card), a newer
//   one served read-only (save() answers true unwritten), one that is not a
//   regular file moved aside, one over 1 MiB or that cannot be stat'ed kept
//   in memory only, the file untouched. Returns stats().
//   record(key, {at, fromHooks}): at is the episode's START (ms, Date or
//   ISO; anything else is now()); true when counted. noteTransient(key): a
//   disagreeing key whose episode ended inside the grace; true when counted.
//   noteFromHooks(key): an episode already counted under key that the
//   structured verdict decided later (the caller raises it at most once per
//   episode): its entry's fromHooks + 1, never above n, n and the times as
//   they were, the save scheduled; true when raised (a vocabulary key with an
//   entry, while recording).
//   snapshot(): the document as save() writes it (a copy).
//   save() (the debounced saver's): synchronous, never throws; true unwritten
//   for a newer or disabled file; else writeAtomicJson at 0600 -> true, or a
//   warning (the first, then at most once a minute) -> false, which re-arms.
//   start(): while recording, an unref'd summary tick every summaryMs (the
//   every() timer `agents.state-shadow-summary`: server.js passes the
//   lifecycle registry's, a bare interval without one) logs
//   `[agent-state] shadow summary keys=<n> disagreements=<n>` when anything
//   was recorded since the last line (counts only); a second start() is a
//   no-op. stop(): cancels the tick and returns flush(). flush(): {ok}.
import fsSync from "node:fs";
import path from "node:path";
import { createDebouncedSaver as defaultCreateDebouncedSaver, writeAtomicJson as defaultWriteAtomicJson } from "./atomic-json.js";
import { isPlainObject, loadStateFile, quarantineStateFile, stateFileRow } from "./state-files.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

const STATE_ROW = stateFileRow("agent-state-shadow");
const STORE_VERSION = STATE_ROW.version;
// The top-level keys this version writes; any other is a newer version's and
// is written back as it was read.
const FILE_KEYS = ["version", "since", "counts", "transient"];
const MAX_FILE_BYTES = 1024 * 1024;
const SAVE_FAILED_LOG_MS = 60_000;

// The vocabulary record() writes. SHADOW_ADAPTERS is agent-adapters.js
// AGENT_KINDS (a unit test holds them equal; this module never imports the
// registry). SHADOW_STATES is activity.state 1:1 (a stopped turn is finished).
export const SHADOW_ADAPTERS = Object.freeze(["claude", "codex", "cursor"]);
export const SHADOW_STATES = Object.freeze(["idle", "running", "waiting", "finished"]);
export const SHADOW_KEY_RE = /^[a-z0-9-]+\|[a-z]+\|[a-z]+$/;
export const SHADOW_MAX_KEYS = 128;
export const SHADOW_MAX_EXAMPLES = 3;
export const SHADOW_SUMMARY_MS = 3_600_000;
// How long a disagreement must last before it counts (agent-activity.js's
// shadowGraceMs default); a shorter one is transient.
export const SHADOW_GRACE_MS = 10_000;
export const SHADOW_SAVE_DEBOUNCE_MS = 30_000;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const isIso = (value) => typeof value === "string" && ISO_RE.test(value) && Number.isFinite(Date.parse(value));
const isCount = (value, floor) => Number.isSafeInteger(value) && value >= floor;

// The key for one episode, or null outside the vocabulary.
export function shadowKey(adapter, legacyState, hooksState) {
  if (!SHADOW_ADAPTERS.includes(adapter) || !SHADOW_STATES.includes(legacyState) || !SHADOW_STATES.includes(hooksState)) {
    return null;
  }
  return `${adapter}|${legacyState}|${hooksState}`;
}

// {adapter, legacyState, hooksState, agree, known} for any well-shaped key
// (known: inside this version's vocabulary), else null.
export function parseShadowKey(key) {
  if (typeof key !== "string" || !SHADOW_KEY_RE.test(key)) return null;
  const [adapter, legacyState, hooksState] = key.split("|");
  return {
    adapter, legacyState, hooksState, agree: legacyState === hooksState,
    known: shadowKey(adapter, legacyState, hooksState) === key,
  };
}

function entryProblem(entry) {
  if (!isPlainObject(entry)) return "is not an object";
  if (!isCount(entry.n, 1)) return "has an n that is not a whole number >= 1";
  if (!isIso(entry.first) || !isIso(entry.last)) return "has a first or last that is not an ISO time";
  if (!Array.isArray(entry.examples) || entry.examples.length > SHADOW_MAX_EXAMPLES || !entry.examples.every(isIso)) {
    return `has examples that are not at most ${SHADOW_MAX_EXAMPLES} ISO times`;
  }
  if (entry.fromHooks !== undefined && !isCount(entry.fromHooks, 0)) return "has a fromHooks that is not a whole number >= 0";
  return null;
}

// loadStateFile's validate (and the report's): true or why not.
export function validateShadowFile(data) {
  if (!isPlainObject(data)) return "is not an object";
  if (data.since !== undefined && data.since !== null && !isIso(data.since)) return "has a since that is not an ISO time";
  if (!isPlainObject(data.counts)) return "has no counts object";
  const keys = Object.keys(data.counts);
  if (keys.length > SHADOW_MAX_KEYS) return `has more than ${SHADOW_MAX_KEYS} counts keys`;
  for (const key of keys) {
    if (!SHADOW_KEY_RE.test(key)) return "has a counts key that is not <adapter>|<legacy>|<hooks>";
    const problem = entryProblem(data.counts[key]);
    if (problem) return `has a counts entry that ${problem}`;
  }
  if (data.transient !== undefined) {
    if (!isPlainObject(data.transient)) return "has a transient that is not an object";
    const transient = Object.entries(data.transient);
    if (transient.length > SHADOW_MAX_KEYS) return `has more than ${SHADOW_MAX_KEYS} transient keys`;
    for (const [key, n] of transient) {
      if (!SHADOW_KEY_RE.test(key)) return "has a transient key that is not <adapter>|<legacy>|<hooks>";
      if (!isCount(n, 1)) return "has a transient count that is not a whole number >= 1";
    }
  }
  return true;
}

const newer = (a, b) => (Date.parse(a) >= Date.parse(b) ? a : b);
const older = (a, b) => (Date.parse(a) <= Date.parse(b) ? a : b);

// Totals over a document (a snapshot or a validated file): {keys, episodes,
// disagreeingKeys, disagreeingEpisodes, fromHooks, transientKeys,
// transientEpisodes, since, newest (the newest last, or null)}.
export function summarizeShadow(doc) {
  const out = {
    keys: 0, episodes: 0, disagreeingKeys: 0, disagreeingEpisodes: 0, fromHooks: 0, transientKeys: 0, transientEpisodes: 0,
    since: isIso(doc?.since) ? doc.since : null, newest: null,
  };
  for (const [key, entry] of Object.entries(isPlainObject(doc?.counts) ? doc.counts : {})) {
    const parsed = parseShadowKey(key);
    if (!parsed || entryProblem(entry)) continue;
    out.keys += 1;
    out.episodes += entry.n;
    out.fromHooks += entry.fromHooks ?? 0;
    if (!parsed.agree) {
      out.disagreeingKeys += 1;
      out.disagreeingEpisodes += entry.n;
    }
    out.newest = out.newest ? newer(out.newest, entry.last) : entry.last;
  }
  for (const [key, n] of Object.entries(isPlainObject(doc?.transient) ? doc.transient : {})) {
    if (!parseShadowKey(key) || !isCount(n, 1)) continue;
    out.transientKeys += 1;
    out.transientEpisodes += n;
  }
  return out;
}

export function createAgentStateShadowStore({
  file = null, recording = true,
  writeAtomicJson = defaultWriteAtomicJson, createDebouncedSaver = defaultCreateDebouncedSaver,
  // loadStateFile's backup dir (default <dir>/backups) and problem sink
  // (server.js's reporter turns a corrupt or newer file into a card).
  backupDir, onStateProblem,
  saveDebounceMs = SHADOW_SAVE_DEBOUNCE_MS, summaryMs = SHADOW_SUMMARY_MS, now = Date.now, log = console,
  // The summary tick's every(name, ms, fn) (see the header).
  every = intervalEvery,
} = {}) {
  const problemOpts = {
    name: STATE_ROW.name, cardKey: STATE_ROW.cardKey, log,
    onProblem: typeof onStateProblem === "function" ? onStateProblem : undefined,
  };
  let since = null;
  let counts = {};
  let transient = {};
  // The file's own top level as read, this version's keys emptied: unknown
  // keys keep their values and their place when the file is written back.
  let rawTop = {};
  let status = file ? "unloaded" : "memory";
  // A newer version's file: served, never written. A file this version must
  // not touch (not stat'able, over the read limit): memory only.
  let readOnlyNewer = false;
  let disabled = false;
  let cancelSummary = null;
  let recordedSinceSummary = false;
  let saveFailures = 0;
  let saveFailedLoggedAt = 0;

  function payload() {
    return { ...rawTop, version: STORE_VERSION, since, counts, transient };
  }

  function save() {
    if (!file || disabled || readOnlyNewer) return true;
    try {
      writeAtomicJson(file, payload(), { mode: 0o600, pretty: false });
      if (saveFailures) log.log?.(`[agent-state] ${path.basename(file)} written after ${saveFailures} failed saves`);
      saveFailures = 0;
      return true;
    } catch (error) {
      saveFailures += 1;
      const at = now();
      if (saveFailures === 1 || at - saveFailedLoggedAt >= SAVE_FAILED_LOG_MS) {
        saveFailedLoggedAt = at;
        log.warn?.(`[agent-state] shadow save failed: ${error?.code || error?.name || "error"}`);
      }
      return false;
    }
  }
  const saver = file ? createDebouncedSaver({ save, debounceMs: saveDebounceMs, log, label: "agent-state shadow" }) : null;

  function reset() {
    since = null;
    counts = {};
    transient = {};
    rawTop = {};
  }

  function load() {
    reset();
    readOnlyNewer = false;
    disabled = false;
    if (!file) return stats();
    // Before the read: something that isn't a regular file is moved aside
    // unread; one over the read limit, or a stat that fails (not ENOENT),
    // keeps the store in memory only with the file untouched (its version is
    // unknown, and a newer version's file is never moved aside or written).
    try {
      const stat = fsSync.statSync(file);
      if (!stat.isFile()) {
        quarantineStateFile(file, { ...problemOpts, detail: "is not a regular file" });
        status = "quarantined";
        return stats();
      }
      if (stat.size > MAX_FILE_BYTES) {
        disabled = true;
        status = "disabled";
        log.warn?.(`[state] ${STATE_ROW.name}: ${path.basename(file)} is over the 1 MiB read limit; keeping the shadow counts in memory only, the file untouched`);
        return stats();
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        disabled = true;
        status = "disabled";
        log.warn?.(`[state] ${STATE_ROW.name}: ${path.basename(file)} unavailable (${error?.code || "error"}); keeping the shadow counts in memory only`);
        return stats();
      }
    }
    const loaded = loadStateFile(file, {
      ...problemOpts, version: STORE_VERSION, minVersion: STATE_ROW.minVersion ?? 0, newerMode: STATE_ROW.newer,
      validate: validateShadowFile, defaults: () => null, backupDir,
    });
    status = loaded.status;
    readOnlyNewer = loaded.status === "newer";
    const raw = loaded.data;
    try {
      if (isPlainObject(raw)) {
        rawTop = { ...raw };
        for (const key of FILE_KEYS) if (key in rawTop) rawTop[key] = null;
        since = isIso(raw.since) ? raw.since : null;
        for (const [key, entry] of Object.entries(isPlainObject(raw.counts) ? raw.counts : {})) {
          if (SHADOW_KEY_RE.test(key) && !entryProblem(entry)) counts[key] = { ...entry, examples: [...entry.examples] };
        }
        for (const [key, n] of Object.entries(isPlainObject(raw.transient) ? raw.transient : {})) {
          if (SHADOW_KEY_RE.test(key) && isCount(n, 1)) transient[key] = n;
        }
      }
    } catch (error) {
      // Parsed and validated but still not usable: start empty rather than
      // crash the boot, and move a current-version file aside (a newer one
      // stays where it is, unwritten).
      reset();
      if (!readOnlyNewer) {
        quarantineStateFile(file, { ...problemOpts, detail: `could not be loaded (${error?.name || "Error"})` });
        status = "quarantined";
      }
    }
    return stats();
  }

  function isoOf(at) {
    const ms = at instanceof Date ? at.getTime() : typeof at === "string" ? Date.parse(at) : at;
    return new Date(Number.isFinite(ms) ? ms : now()).toISOString();
  }

  // since is the earliest episode start counted (a disagreement recorded
  // after its grace can start before an agreement recorded at once).
  function changed(at) {
    since = since ? older(since, at) : at;
    recordedSinceSummary = true;
    saver?.saveSoon();
  }

  function record(key, { at, fromHooks = false } = {}) {
    if (!recording || !parseShadowKey(key)?.known) return false;
    const when = isoOf(at);
    let entry = Object.hasOwn(counts, key) ? counts[key] : null;
    if (!entry) {
      if (Object.keys(counts).length >= SHADOW_MAX_KEYS) return false;
      entry = { n: 0, first: when, last: when, examples: [], fromHooks: 0 };
      counts[key] = entry;
    }
    entry.n += 1;
    entry.first = older(entry.first, when);
    entry.last = newer(entry.last, when);
    entry.examples = [...entry.examples, when].sort((a, b) => Date.parse(a) - Date.parse(b)).slice(-SHADOW_MAX_EXAMPLES);
    entry.fromHooks = (entry.fromHooks ?? 0) + (fromHooks ? 1 : 0);
    changed(when);
    return true;
  }

  function noteFromHooks(key) {
    if (!recording || !parseShadowKey(key)?.known || !Object.hasOwn(counts, key)) return false;
    const entry = counts[key];
    const fromHooks = entry.fromHooks ?? 0;
    if (fromHooks >= entry.n) return false;
    entry.fromHooks = fromHooks + 1;
    saver?.saveSoon();
    return true;
  }

  function noteTransient(key) {
    const parsed = parseShadowKey(key);
    if (!recording || !parsed?.known || parsed.agree) return false;
    if (!Object.hasOwn(transient, key) && Object.keys(transient).length >= SHADOW_MAX_KEYS) return false;
    transient[key] = (Object.hasOwn(transient, key) ? transient[key] : 0) + 1;
    changed(isoOf(undefined));
    return true;
  }

  function snapshot() {
    return JSON.parse(JSON.stringify(payload()));
  }

  function stats() {
    return {
      file: Boolean(file), status, recording: Boolean(recording), readOnly: readOnlyNewer, disabled,
      keys: Object.keys(counts).length, transientKeys: Object.keys(transient).length, pendingSave: Boolean(saver?.pending),
    };
  }

  function tick() {
    if (!recordedSinceSummary) return;
    recordedSinceSummary = false;
    const summary = summarizeShadow({ counts });
    log.log?.(`[agent-state] shadow summary keys=${summary.keys} disagreements=${summary.disagreeingEpisodes}`);
  }

  function start() {
    if (!recording || cancelSummary) return;
    cancelSummary = every("agents.state-shadow-summary", summaryMs, tick);
  }

  function flush() {
    return saver?.pending ? saver.flush() : { ok: true };
  }

  function stop() {
    cancelSummary?.();
    cancelSummary = null;
    return flush();
  }

  return { load, record, noteTransient, noteFromHooks, snapshot, stats, start, stop, flush };
}
