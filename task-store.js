// WAKE task store — the server-authoritative core (design: docs/designs/TASKS-DESIGN.md).
//
// Sibling of notification-store.js / workspace-store.js: one canonical entity
// per task keyed by a global id ("<source>:<localId>"), a single global monotonic
// seq, atomic temp+rename persistence, apply-by-id idempotent commands, and DI
// side effects. It is transport- and source-agnostic. The same entity/state
// machine carries the cool lane (scheduled obligations) and the terminal-fed hot
// lane (in-flight/just-finished work).
//
// The one job of the cool lane: everything owed is either AWAKE (tray/today) or
// holds a GUARANTEED return trigger; "later" without one is unrepresentable, so
// deferral is dormancy, never decay. Nothing enters/leaves ATTENTION (Today) but
// by the user's keystroke; the system's only power is refusing to accept no
// answer. The cool lane PROPOSES (surfaces dormant items into the tray on a
// guaranteed trigger); the user DISPOSES (every tray row leaves only by their
// verdict). A slept hot loop instead returns to hot.
//
// THE SURFACING ENGINE IS PURE + DETERMINISTIC (invariant 13): what returns, when,
// and in what order is dates + watermarks + counters — never an LLM, never a
// "system priority". `evaluateReturn` is exported and unit-probed in isolation.
//
// Load-bearing invariants (docs/designs/TASKS-DESIGN.md §Invariants 1–14), enforced HERE so a
// caller can't reintroduce a rot-hole — the numbering is that doc's:
//   1  No wakeless deferral: sleep/wait/park ALL require a finite future date;
//      no dormant item ever holds a null/NaN trigger.date (dropped is the sole
//      exception — it resurfaces on activity, never on a timer).
//   2  "Not today" = a counted re-sleep: re-sleeping a WOKEN item bumps bounce.
//   3  Silence is scheduled: wait REQUIRES a backstop; backstop fires -> surface
//      + a drafted nudge; ladder 2/4/8d; 3rd silence -> escalate/absorb/release.
//   4  Tray/Today stay dormant-free: dormant states never appear in tray/today
//      (the FE's left strip shows them only in its separate SLEEPING group).
//   5  Age is position, never debt: tray orders by surfacedAt; NO overdue/red count.
//   6  Pressure fires once per staleness period: smolder (bounce>=3) is rate-
//      limited by the per-type clock; while lit, bare re-sleep is removed.
//   7  Evidence PROPOSES, never archives: probe "done" -> a ✓ confirm card;
//      unknown/advanced keeps it; confirm + undo are the user's keystrokes.
//   8  Rituals accelerate, never constitute: every return fires from the clock,
//      no state's only exit lives in a skippable ceremony.
//   9  Zero taxonomy decisions at capture: text + optional ref/return date; type
//      is NEVER a capture arg.
//   10 No voids: park requires a parole date; drop-with-live-upstream is a
//      watermark dismiss (resurfaces once on genuinely new activity), never a
//      permanent bare-id mute.
//   11 Lapse compacts, counters persist: every due wake returns ON its moment
//      (no daily cap since 2026-10-08), oldest-first by trigger.date then seq;
//      bounce/nudge survive into history.
//   13 Deterministic surfacing (above).
//   14 Quiet must be proven: the activity-cursor + probe reads FAIL OPEN (a null/
//      unknown keeps the card and lets the date backstop fire); the store never
//      silently drops. (Health surfacing of a dark source is the manager's job.)
//
// Only the user ends a sleep (2026-10-08): nothing incidental ends a dormant
// task. hotInput/hotResume act on an OPEN loop only (never on evidence from
// before a date/wake reopen), and a slept hot loop, like every agent-referencing
// dormant task, ignores its agent-activity watermark (the user's own typing
// moves that cursor), so it returns by date, a genuinely newer non-quiet typed
// episode (hotSignal), or their wake; a date/wake reopen is manual-clear. An
// unwatch archives (history), a corrupt state file is quarantined (never
// overwritten), a newer version's is served read-only, keys a newer version
// wrote survive a load and save (restore(), state-files.js), and every
// dormant->awake return stamps `lastWake` (alert owed until the server's
// markWakeNotified) + fires the onWake hook.
//
// Hardened against the 2026-07-10 adversarial critique (see the commit / spec):
// the nudge ladder can't index off the end into a NaN backstop; a drop whose
// cursor read was dark can't become a permanent void; ingest is discover-only and
// resurfaces on the same `activityTs > watermark` predicate the engine uses.

import path from "node:path";
import { writeAtomicJson, chmodPrivate } from "./atomic-json.js";
import { loadStateFile, isPlainObject, quarantineStateFile, stateFileRow, toFiniteNumber } from "./state-files.js";
import { createChannelHub } from "./src/server/http/ws-channel.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

const DAY = 24 * 60 * 60 * 1000;

// tasks.json / tasks-history.json: each file's version, newer mode (readOnly)
// and legacy corrupt-card key come from its STATE_FILES row. A version bump
// needs a loadStateFile migration. There is none yet: both files have been v1
// since the first commit, so a file with no version is the v1 shape (backed up,
// then loaded as it is).
const LIVE_FILE = stateFileRow("tasks");
const HISTORY_FILE = stateFileRow("tasks-history");
// The top-level keys this version writes; any other key is a newer version's
// and is written back as it was read.
const LIVE_KEYS = ["version", "globalSeq", "items"];
const HISTORY_KEYS = ["version", "history"];
// An older v1 file's top-level keys this version retired: dropped on read and
// never written back (the drip cap's ledger, gone since 2026-10-08).
const RETIRED_LIVE_KEYS = ["dripLedger"];

// A missing or non-list array is corruption, not "no tasks": booting empty
// would let the next save overwrite whatever the file held.
function validateList(listKey) {
  return (json) => {
    if (!isPlainObject(json)) return "is not an object";
    return Array.isArray(json[listKey]) ? true : `has no ${listKey} list`;
  };
}

const finiteOrNull = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

const DEFAULTS = {
  sweepMs: 5000, // surfacing / evidence sweep cadence
  saveDebounceMs: 1000,
  heartbeatMs: 15000, // app-level ws heartbeat cadence
  connectionStaleMs: 45000, // no inbound traffic for this long -> drop the ws (half-open)
  probeCap: 20, // max probe() targets per sweep (round-robin)
  // "gone is logged + searchable forever" (design). A personal task system
  // completes O(10)/day, so 10k = years of archive — effectively forever, while
  // still bounding the JSON. A trim is LOGGED (never silent) so overflow is
  // visible; a true append-only log is a trivial follow-on if the ceiling is hit.
  historyMax: 10000,
  smolderThreshold: 3, // consecutive bounces before the bounded menu lights (inv 6)
  // Per-type staleness clock (inv 6): rate-limits the smolder escalation to once
  // per period so a thrice-bounced item shows the bounded menu, then goes quiet.
  stalePeriods: {
    reply: 3 * DAY,
    email: 6 * DAY,
    ticket: 14 * DAY,
    idea: 90 * DAY,
    errand: 7 * DAY,
    generic: 7 * DAY,
  },
  // The nudge ladder (inv 3): each unanswered silence backs the next backstop off
  // further; the last entry is the terminal step, after which the wait forces
  // escalate/absorb/release (bare re-nudge removed).
  nudgeLadder: [2 * DAY, 4 * DAY, 8 * DAY],
  // Hot-lane per-type registry (design §The hot lane). Each type declares whether
  // it SURFACES and its CLEAR policy: "manual" = only a keystroke (done/drop) or
  // the terminal ceasing to exist clears it automatically; "auto-on-resume" =
  // the subscriber may ALSO clear it on the proven outcome-transition (the agent
  // resumes running). A submitted terminal line is an explicit user disposition
  // outside this type policy and clears either terminal type via hotInput (an
  // OPEN loop only — a slept loop is the user's to end). Adding
  // a type (CI-done, deploy-finished, PR-review) is a row here + a server-side
  // classifier rule — NOT new store plumbing ("the event processor is aware of
  // the different types"). Terminal-only for v1.
  hotTypes: {
    completion: { surface: true, clear: "manual" },
    "waiting-for-input": { surface: true, clear: "auto-on-resume" },
  },
};

// `open` is the HOT-lane live state (in-flight/just-finished work). It is NEITHER
// dormant (it holds no return trigger — never swept, never expires on a timer) NOR
// a cool tray/today row; the FE renders it in the hot strip + hot section only.
const VALID_STATES = new Set(["tray", "today", "open", "asleep", "waiting", "parked", "done", "dropped"]);
// Dormant = invisible, awaiting a return trigger (inv 4). `dropped` is dormant-ish:
// it holds no timer, only a watermark, and resurfaces at most once on new activity.
// `open` is deliberately NOT dormant — a hot loop is push-driven by its terminal's
// typed events, never a clock, so the sweep + subscription registry skip it.
const DORMANT_STATES = new Set(["asleep", "waiting", "parked", "dropped"]);
const ACTIVITY_REASONS = new Set(["watermark", "signal", "resurface"]);
const VALID_TYPES = new Set(["reply", "email", "ticket", "idea", "errand", "generic"]);
const VALID_LANES = new Set(["cool", "hot"]);

// Source references cross persistence, subscription, and adapter boundaries, so
// their identity cannot rely on string interpolation (`source:key`) or object
// insertion order. Canonicalize JSON-safe keys recursively, dropping optional
// null/empty object fields, then key the exact `{source,key}` pair as a JSON
// tuple. This keeps legacy scalar keys working while allowing structured refs
// such as Slack `{ conversationId, threadTs?, ts? }` without collisions.
function canonicalTaskSourceKey(value, seen = new Set()) {
  if (typeof value === "string") {
    const clean = value.trim();
    return clean || undefined;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (!value || typeof value !== "object" || seen.has(value)) return undefined;

  seen.add(value);
  let result;
  if (Array.isArray(value)) {
    const entries = value.map((entry) => canonicalTaskSourceKey(entry, seen));
    result = entries.every((entry) => entry !== undefined) ? entries : undefined;
  } else {
    const entries = [];
    for (const key of Object.keys(value).sort()) {
      const canonical = canonicalTaskSourceKey(value[key], seen);
      if (canonical !== undefined) entries.push([key, canonical]);
    }
    result = entries.length ? Object.fromEntries(entries) : undefined;
  }
  seen.delete(value);
  return result;
}

export function canonicalTaskSourceRef(ref) {
  if (!ref || typeof ref !== "object") return null;
  const source = typeof ref.source === "string" ? ref.source.trim() : "";
  const key = canonicalTaskSourceKey(ref.key);
  return source && key !== undefined ? { source, key } : null;
}

export function taskSourceRefKey(ref) {
  const canonical = canonicalTaskSourceRef(ref);
  return canonical ? JSON.stringify([canonical.source, canonical.key]) : null;
}

// Start of the next local calendar day — the default "not today" re-sleep target
// (inv 2). Local, because the day loop is the user's morning, not UTC. Uses setDate
// (calendar arithmetic), NOT +DAY: on a DST transition a local day is 23 or 25
// hours, so midnight+24h can land at 23:00 the SAME day (and be rejected as
// past). setDate(getDate()+1) always advances to the next day's local midnight.
function startOfTomorrow(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ---------------------------------------------------------------------------
// THE SURFACING ENGINE (pure — invariant 13). Exported for direct unit probing.
//
// Given an item, the clock, and the current activity cursor for its ref (or null
// when the source is dark / has no ref), decide whether the item RETURNS to the
// tray and WHY. 100% deterministic: dates + watermarks only. No LLM, no priority.
//
// The universal wake signal is `activityTs > watermark` (the same comparison the
// notification store runs, just flipping a task asleep -> tray). `moved` is that
// signal; each dormant state layers its own hard date backstop on top so nothing
// can rot even with every connector dark (inv 1/14).
// ---------------------------------------------------------------------------
export function evaluateReturn(item, ctx = {}) {
  const now = Number(ctx.now);
  const activityTs = ctx.activityTs == null ? null : Number(ctx.activityTs);
  const trigger = item?.trigger || {};
  const wm = trigger.watermark == null ? null : Number(trigger.watermark);
  const date = trigger.date == null ? null : Number(trigger.date);
  // A slept HOT loop, and any asleep/waiting/parked task about an AGENT terminal
  // (2026-10-08, decision 5 generalized to every lane), returns by its date only.
  // That cursor is the terminal's agent-activity ts, which the user's own typing
  // moves as often as the agent does: a watermark/signal wake there was a false
  // alert. The agent's own events already reach them (its agent: "Work completed"
  // card; a genuinely newer typed episode reopens a slept hot loop via hotSignal,
  // not here). A dropped agent task keeps its once-only resurface (below). Read
  // from the item, so persisted sleeps need no migration.
  const activityWakes = item?.lane !== "hot" && item?.sourceRef?.source !== "agent";
  const moved = activityWakes && activityTs != null && wm != null && activityTs > wm;
  const dateFired = date != null && Number.isFinite(date) && now >= date;

  switch (item?.state) {
    case "asleep":
      // A due date is the user's own alarm, so it names the return even when
      // activity also moved (a sweep after a lid-closed night sees both): a
      // "date" wake is never under its source's DND, an activity wake is.
      if (dateFired) return { returns: true, reason: "date" };
      if (moved) return { returns: true, reason: "watermark" };
      return { returns: false, reason: null };
    case "waiting":
      // A reply/completion past the watermark RESOLVES the wait early (the
      // counterparty acted); otherwise the backstop returns the SILENCE itself.
      if (moved) return { returns: true, reason: "signal" };
      if (dateFired) return { returns: true, reason: "backstop" };
      return { returns: false, reason: null };
    case "parked":
      if (dateFired) return { returns: true, reason: "parole" }; // as asleep
      if (moved) return { returns: true, reason: "watermark" };
      return { returns: false, reason: null };
    case "dropped":
      // Watermark dismiss (inv 10): resurface EXACTLY once on genuinely new
      // activity. B3 fix: a drop captured while the cursor was dark leaves wm
      // null — that must resurface on ANY future activity, never become a
      // permanent void (the inverted fail direction of the 7520b23 blacklist rot).
      if (activityTs != null && (wm == null || activityTs > wm)) {
        return { returns: true, reason: "resurface" };
      }
      return { returns: false, reason: null };
    default:
      return { returns: false, reason: null };
  }
}

// The hot-lane RECONCILE-FLOOR decision (pure). The notification store has a
// periodic floor that re-creates the "Work completed" card for any terminal sitting
// in finished/waiting ("so a missed event self-heals", server.js), but the hot lane's
// only birth path is the LIVE setTerminalActivity transition — so a finish the server
// never saw live (a restart's mid-turn boot-downgrade, a race) produced a self-healed
// notif card but NEVER a wake. This decides whether the floor should surface a wake for
// a terminal now, given the finish-episode ts and a per-terminal watermark of the last
// episode the hot lane already surfaced:
//   - only finished/waiting states surface (nothing else is a hot outcome);
//   - a finished episode inside the coalesce window is held (the live path may still
//     settle it — mirrors the notif floor's debounce);
//   - STALE: an episode older than maxAgeMs is NOT surfaced — the floor is a recent-
//     amnesia net, not a resurrector of ancient finishes. In steady state a missed
//     finish is caught within one sweep (~30s), so this only bounds the FIRST boot
//     after deploy (every pre-existing finish has a null watermark) and long-downtime
//     boots from surfacing — or re-surfacing a since-cleared — pile of old finishes;
//   - NO-RESURRECT: only an episode strictly NEWER than the watermark surfaces, so the
//     floor never re-creates a wake the user already cleared while the terminal still
//     sits finished (the watermark advances on every surfaced episode, live or floor).
// Returns the hot type to fire ("completion" | "waiting-for-input") or null.
export function hotFloorDecision(state, tsMs, watermarkMs, nowMs, debounceMs = 0, maxAgeMs = Infinity) {
  if (state !== "finished" && state !== "waiting") return null;
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;
  const ageMs = Number.isFinite(nowMs) ? nowMs - tsMs : 0;
  if (state === "finished" && ageMs < debounceMs) return null;
  if (Number.isFinite(maxAgeMs) && ageMs > maxAgeMs) return null;
  if (tsMs <= (Number.isFinite(watermarkMs) ? watermarkMs : 0)) return null;
  return state === "waiting" ? "waiting-for-input" : "completion";
}

export function createTaskStore(opts = {}) {
  const stateDir = opts.stateDir;
  if (!stateDir) throw new Error("task store requires stateDir");
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  cfg.stalePeriods = { ...DEFAULTS.stalePeriods, ...(opts.config?.stalePeriods || {}) };
  cfg.nudgeLadder = Array.isArray(opts.config?.nudgeLadder) ? opts.config.nudgeLadder : DEFAULTS.nudgeLadder;
  cfg.hotTypes = { ...DEFAULTS.hotTypes, ...(opts.config?.hotTypes || {}) };
  const hotTypeConfig = (type) => {
    if (
      typeof type !== "string" ||
      !Object.prototype.hasOwnProperty.call(cfg.hotTypes, type)
    ) {
      return null;
    }
    const value = cfg.hotTypes[type];
    return value && typeof value === "object" ? value : null;
  };
  const log = opts.logger || console;
  const now = opts.now || Date.now;
  // Echoed on `ready`/`shutdown` for the browser's restart detector.
  const bootId = typeof opts.bootId === "string" && opts.bootId ? opts.bootId : null;
  const shouldFailSave =
    typeof opts.shouldFailSave === "function"
      ? opts.shouldFailSave
      : () => false;

  // Injected side effects (DI) — keep the store decoupled + server-free-testable.
  //  * getActivityTs(sourceRef) -> number|null : the universal activity cursor,
  //    read from the caches the widgets already keep warm. FAIL-OPEN: a throw or
  //    null means "no early wake" (the date backstop still fires) — never a drop.
  //  * probe(refs[]) -> Map<id, "done"|"advanced"|"unknown"> : evidence the USER
  //    acted (inv 7). "done" PROPOSES resolution; everything else keeps the card.
  //  * sendNudge(item, payload) : optional egress; server-policy-gated, OFF by
  //    default (drafts only) — a dumb FE must be unable to drive a send.
  //  * getNudgePolicy(item) -> { send } : server-side egress policy (never FE).
  //  * onDelta(item, {removed}) : every emitted delta (server: wake-card resolve).
  //  * onWake(item, {reason, from}) : every dormant->awake transition, after its
  //    delta (server: the wake notification). Fires for the user's own wake/pick of
  //    a dormant task too (reason "manual"); the caller decides what alerts.
  //  * onStateProblem(problem) : loadStateFile's problem sink (state-files.js):
  //    restore quarantined a corrupt state file (its legacy card key
  //    `tasks-state-corrupt:<file>`), found one from a newer version, or could
  //    not back an older one up (server: a system card). Never rethrown — a
  //    crash-loop under launchd is worse than booting empty with the only copy
  //    preserved aside. `backupDir` holds an older file's copy before it
  //    migrates.
  //  * isHotWaiting(terminalId) -> boolean : the terminal is blocked on a prompt
  //    right now (server: its agent activity is "waiting"). Read when a slept
  //    waiting-for-input loop reopens on its date or the user's wake. FAIL-CLOSED:
  //    a throw or false reopens it manual-clear (it never clears unseen).
  //  * every(name, ms, fn) -> cancel : start()'s two intervals, tasks.sweep and
  //    tasks.heartbeat (server: the lifecycle registry's every(), listed in
  //    /api/diagnostics and cleared by stopAll(); else a bare unref'd interval).
  const getActivityTsRaw = typeof opts.getActivityTs === "function" ? opts.getActivityTs : () => null;
  const probe = typeof opts.probe === "function" ? opts.probe : null;
  const sendNudge = typeof opts.sendNudge === "function" ? opts.sendNudge : null;
  const getNudgePolicy = typeof opts.getNudgePolicy === "function" ? opts.getNudgePolicy : () => ({ send: false });
  const onDelta = typeof opts.onDelta === "function" ? opts.onDelta : null;
  const onWake = typeof opts.onWake === "function" ? opts.onWake : null;
  const onStateProblem = typeof opts.onStateProblem === "function" ? opts.onStateProblem : undefined;
  const backupDir = opts.backupDir || path.join(stateDir, "backups");
  const isHotWaiting = typeof opts.isHotWaiting === "function" ? opts.isHotWaiting : () => false;
  const every = typeof opts.every === "function" ? opts.every : intervalEvery;

  const LIVE_PATH = opts.registryPath || path.join(stateDir, "tasks.json");
  const HISTORY_PATH = opts.historyPath || path.join(stateDir, "tasks-history.json");

  // --- state --------------------------------------------------------------
  const items = new Map(); // id -> TaskItem
  let history = []; // done + sourceless-dropped archive (searchable forever, inv 10)
  let globalSeq = 0;
  let captureCounter = 0; // uniqueness for manual-capture ids within one ms
  let probeCursor = 0;
  let saveTimer = null;
  let cancelSweep = null;
  let cancelHeartbeat = null;
  let started = false;
  let restoring = false;
  // Either file from a newer version: the store serves it from memory and never
  // writes (saveNow() answers true without writing, so neither the debounce nor
  // a flush() caller retries). Both files go together: a save writes both,
  // history first, and restore's split-commit repair assumes one writer.
  let readOnlyNewer = false;
  // Each file's own top level as read, with this version's keys emptied (and
  // the retired ones gone): unknown keys keep their values and their place.
  let rawLiveTop = {};
  let rawHistoryTop = {};
  // Connections (one WS per tab): the shared hub; this store answers hello and ping.
  const channel = createChannelHub({
    label: "task",
    log,
    now,
    onMessage: {
      hello: (conn) => safeSend(conn, snapshot()),
      ping: (conn) => safeSend(conn, { type: "pong", seq: globalSeq }),
    },
  });
  const { connections, safeSend } = channel; // connId -> { id, send, lastSeen }

  // ------------------------------------------------------------------------
  // Persistence (atomic temp+rename, debounced — mirrors the sibling stores)
  // ------------------------------------------------------------------------
  function saveNow() {
    if (readOnlyNewer) return true;
    try {
      if (shouldFailSave()) {
        throw new Error("injected task store save failure");
      }
      // HISTORY first: evictToHistory has already removed the item from the LIVE
      // set, so if the HISTORY write faulted (ENOSPC/read-only FS) AFTER the LIVE
      // rename, a just-completed/dropped item would be in neither file on restart.
      // Writing HISTORY first degrades that worst case to a transient duplicate
      // (item in both files), which restore tolerates.
      writeAtomicJson(
        HISTORY_PATH,
        { ...rawHistoryTop, version: HISTORY_FILE.version, history },
        { mode: 0o600 },
      );
      writeAtomicJson(
        LIVE_PATH,
        {
          ...rawLiveTop,
          version: LIVE_FILE.version,
          globalSeq,
          // (No dripLedger since 2026-10-08: an older file's is dropped on read,
          // and an older server defaults it when absent — rollback-safe.)
          items: [...items.values()],
        },
        { mode: 0o600 },
      );
      return true;
    } catch (error) {
      log.warn?.("task store save failed:", error.message);
      return false;
    }
  }

  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!saveNow()) saveSoon();
    }, cfg.saveDebounceMs);
    saveTimer.unref?.();
  }

  // Mutation APIs normally debounce persistence, but cross-store operations
  // (such as Slack Wake create/delete) need an acknowledgement boundary that
  // is already crash-durable before returning 2xx to the browser.
  function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    const ok = saveNow();
    if (!ok) saveSoon();
    return { ok };
  }

  // Defensive normalizer — every field defaulted so an older/hand-edited file
  // loads without throwing and unknown shapes don't crash the sweep. Also used to
  // mint a fresh entity, as an allowlist: every mint (capture, watch, ingest,
  // hotSignal, hotSleep) builds through it, so a request body never adds a key.
  // restore() reads through itemFromDisk below instead.
  function normalizeItem(raw, base = {}) {
    const t = now();
    const sourceRef = canonicalTaskSourceRef(raw.sourceRef);
    const src =
      (typeof raw.source === "string" && raw.source.trim()) ||
      sourceRef?.source ||
      base.source ||
      "manual";
    const id = typeof raw.id === "string" && raw.id ? raw.id : `${src}:${raw.localId ?? base.localId ?? ""}`;
    const trigger = raw.trigger && typeof raw.trigger === "object" ? raw.trigger : {};
    const st = raw.stateTimes && typeof raw.stateTimes === "object" ? raw.stateTimes : {};
    const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    const normalizedState = VALID_STATES.has(raw.state) ? raw.state : "tray";
    const hotCfg = hotTypeConfig(raw.hotType);
    // Sleeping a real hot loop remains hot-origin so its guaranteed return can
    // reopen in the hot lane. The identity/type gates keep the generic public
    // capture/ingest surface from fabricating one with lane:"hot"; hotSleep is
    // the narrow server-validated terminal shortcut that can mint this shape.
    const validHotIdentity =
      src === "agent" &&
      sourceRef?.source === "agent" &&
      typeof sourceRef.key === "string" &&
      sourceRef.key.length > 0 &&
      id === `hot:${sourceRef.key}`;
    const validHotShape =
      validHotIdentity &&
      Boolean(hotCfg) &&
      (normalizedState === "open" || normalizedState === "asleep");
    const normalizedLane =
      raw.lane === "hot"
        ? validHotShape
          ? "hot"
          : "cool"
        : VALID_LANES.has(raw.lane)
          ? raw.lane
          : "cool";
    return {
      id,
      source: src,
      // A hot lane is legal for a live loop or that same loop while explicitly
      // asleep. Hot loops are created by typed hotSignal events or the narrow
      // server-validated hotSleep shortcut; the identity/type gate above coerces
      // stray generic lane:"hot" input to cool.
      lane: normalizedLane,
      // Hot-lane fields (null/false on a live cool item; archived hot provenance
      // is retained). hotType = the typed event; hotDim = visited-but-not-cleared
      // (dims in place; NEVER reorders, NEVER clears on a mere visit). A sleeping
      // hot loop retains these so it can restore the exact typed loop, then
      // re-brightens when it returns.
      // hotClear = the loop's clear policy ("manual" | "auto-on-resume"), TRACKING
      // the current hotType (completion=manual, waiting-for-input=auto-on-resume);
      // hotSignal re-syncs it on every re-fire and hotResume decides from the live
      // type, so a type flip flips the policy with it (see hotSignal/hotResume).
      hotType:
        normalizedLane === "hot" || base.archived === true
          ? typeof raw.hotType === "string"
            ? raw.hotType
            : null
          : null,
      hotDim:
        (normalizedLane === "hot" || base.archived === true) &&
        Boolean(raw.hotDim),
      hotClear:
        normalizedLane === "hot"
          ? typeof raw.hotClear === "string"
            ? raw.hotClear
            : hotCfg?.clear || null
          : base.archived === true && typeof raw.hotClear === "string"
            ? raw.hotClear
            : null,
      // Exact terminal-activity episode represented by this loop. The server
      // uses it as a cross-store commit token: before any disposition can hide
      // the task, terminals.json durably records this timestamp as surfaced.
      // Retain it when a hot item is bridged cool or archived.
      hotEpisodeTs:
        validHotIdentity || base.archived === true
          ? num(raw.hotEpisodeTs)
          : null,
      // Stable write-ahead identity for this exact hot episode. It lets boot
      // recognize a task-first crash where the task commit won but the terminal
      // cursor and WAL unlink did not.
      hotSignalKey:
        validHotIdentity || base.archived === true
          ? typeof raw.hotSignalKey === "string" &&
            /^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/.test(raw.hotSignalKey)
            ? raw.hotSignalKey
            : null
          : null,
      // Raw filesystem time of the write-ahead record named by hotSignalKey.
      // This is deliberately separate from hotEpisodeTs (the logical ordering
      // token): after a task-first crash it lets replay prove which surviving
      // WALs are older/newer than the already-durable semantic commit.
      hotSignalMtimeMs:
        validHotIdentity || base.archived === true
          ? num(raw.hotSignalMtimeMs)
          : null,
      // A spool-recovered loop must retain its origin marker until clients can
      // observe it. The frontend dedupes the arrival pulse by id@createdAt, so
      // persisting this bit survives repeated pre-client crashes without
      // re-pulsing a loop that a given browser has already seen.
      recoveredPulse:
        (normalizedLane === "hot" || base.archived === true) &&
        Boolean(raw.recoveredPulse),
      type: VALID_TYPES.has(raw.type) ? raw.type : "generic",
      title: typeof raw.title === "string" ? raw.title : "",
      body: typeof raw.body === "string" ? raw.body : "",
      deepLink: typeof raw.deepLink === "string" ? raw.deepLink : "",
      sourceRef,
      // `watch` distinguishes an atomic ref subscription from an ordinary task
      // that happened to be captured and later dropped. That lets unwatch remove
      // only the former while preserving the latter's normal watermark-dismiss
      // semantics.
      watch: Boolean(raw.watch),
      state: normalizedState,
      trigger: {
        date: num(trigger.date),
        watermark: num(trigger.watermark),
        who: typeof trigger.who === "string" ? trigger.who : null,
        anchored: Boolean(trigger.anchored),
      },
      bounceCount: num(raw.bounceCount) ?? 0,
      nudgeCount: num(raw.nudgeCount) ?? 0,
      nudgeExhausted: Boolean(raw.nudgeExhausted),
      pendingBounce: Boolean(raw.pendingBounce),
      needsNudge: Boolean(raw.needsNudge),
      smolder: Boolean(raw.smolder),
      lastSmolderAt: num(raw.lastSmolderAt),
      surfaceReason: typeof raw.surfaceReason === "string" ? raw.surfaceReason : null,
      // The latest dormant->awake transition: { at, reason, from, notified } |
      // null. `at` is the wake episode's identity (the server's wake
      // notification card uses it as its ts: one alert per episode). Set by
      // surface()/reopenHot() and the user's wake/pick of a dormant task; never
      // cleared, so a re-sleep keeps the previous episode until the next return
      // replaces it. `notified` is false from the wake until the server has
      // alerted it (or the episode ended unalerted): markWakeNotified. An alert
      // still owed survives a restart, so the server's floor can deliver it after
      // its boot quiet window. A lastWake persisted without the field predates it
      // and reads as notified (a legacy episode never alerts late).
      lastWake:
        raw.lastWake && typeof raw.lastWake === "object" && num(raw.lastWake.at) != null
          ? {
              at: num(raw.lastWake.at),
              reason: typeof raw.lastWake.reason === "string" ? raw.lastWake.reason : "",
              from: VALID_STATES.has(raw.lastWake.from) ? raw.lastWake.from : null,
              notified: raw.lastWake.notified !== false,
            }
          : null,
      // The date an early activity wake left owed (surface()): the tray task
      // still rings then, unless the user moved it first. null when none is owed.
      alarmAt: num(raw.alarmAt),
      resolutionProposed:
        raw.resolutionProposed && typeof raw.resolutionProposed === "object"
          ? { reason: String(raw.resolutionProposed.reason || ""), evidenceTs: num(raw.resolutionProposed.evidenceTs) }
          : null,
      resolutionDismissedSeq: num(raw.resolutionDismissedSeq),
      resolutionDismissedTs: num(raw.resolutionDismissedTs),
      confirmSurfacedFrom: VALID_STATES.has(raw.confirmSurfacedFrom) ? raw.confirmSurfacedFrom : null,
      createdAt: num(raw.createdAt) ?? t,
      updatedAt: num(raw.updatedAt) ?? t,
      stateTimes: {
        surfacedAt: num(st.surfacedAt),
        sleptAt: num(st.sleptAt),
        waitingAt: num(st.waitingAt),
        parkedAt: num(st.parkedAt),
        doneAt: num(st.doneAt),
        droppedAt: num(st.droppedAt),
      },
      seq: num(raw.seq) ?? 0,
      log: Array.isArray(raw.log) ? raw.log.filter((e) => e && typeof e === "object") : [],
    };
  }

  // Disk only (restore): normalizeItem's fields win, and any other key a newer
  // version wrote is kept as written, on the item and inside trigger,
  // stateTimes, lastWake and resolutionProposed. Never inside sourceRef: its
  // canonical form is the task's identity (taskSourceRefKey). A mutator that
  // replaces one of those objects wholesale (a new trigger, wake or proposal)
  // drops its unknown keys with it; stateTimes is only mutated in place.
  function itemFromDisk(raw, base) {
    const item = normalizeItem(raw, base);
    const keep = (rawObject, normalized) =>
      isPlainObject(rawObject) && isPlainObject(normalized) ? { ...rawObject, ...normalized } : normalized;
    return {
      ...raw,
      ...item,
      trigger: keep(raw.trigger, item.trigger),
      stateTimes: keep(raw.stateTimes, item.stateTimes),
      lastWake: keep(raw.lastWake, item.lastWake),
      resolutionProposed: keep(raw.resolutionProposed, item.resolutionProposed),
    };
  }

  function restore() {
    restoring = true;
    let repairedSplitCommit = false;
    // Tighten pre-existing 0o644 files (written before saves carried
    // { mode: 0o600 }) now, not only after the next save.
    chmodPrivate(LIVE_PATH, { log });
    chmodPrivate(HISTORY_PATH, { log });
    // A corrupt file is moved aside (`<file>.corrupt-<ts>`, its legacy
    // `tasks-state-corrupt:<file>` card raised through onStateProblem) and that
    // half boots empty: booting empty and letting the next save rename a fresh
    // file over it would wipe every sleep (or the whole archive). The two files
    // load independently. Never rethrow: restore runs inside createTaskStore at
    // server load, and a throw crash-loops launchd.
    const load = (file, row, listKey) =>
      loadStateFile(file, {
        name: row.name,
        version: row.version,
        validate: validateList(listKey),
        defaults: () => null,
        backupDir,
        cardKey: row.cardKey,
        newerMode: row.newer,
        onProblem: onStateProblem,
        log,
      });
    const topOf = (data, keys, retired = []) => {
      if (!isPlainObject(data)) return {};
      const top = { ...data };
      for (const key of keys) if (key in top) top[key] = null;
      for (const key of retired) delete top[key];
      return top;
    };
    // Parsed and validated but still unusable (a field no number can be read
    // from): that half starts empty, and a current-version file is moved aside
    // like a corrupt one (a newer one stays where it is, unwritten).
    const unusable = (file, row, loaded, error) => {
      if (loaded.status === "newer") return;
      quarantineStateFile(file, {
        name: row.name,
        cardKey: row.cardKey,
        log,
        onProblem: onStateProblem,
        detail: `could not be loaded (${error?.name || "Error"})`,
      });
    };
    const liveLoad = load(LIVE_PATH, LIVE_FILE, "items");
    const historyLoad = load(HISTORY_PATH, HISTORY_FILE, "history");
    readOnlyNewer = liveLoad.status === "newer" || historyLoad.status === "newer";
    try {
      const live = liveLoad.data;
      rawLiveTop = topOf(live, LIVE_KEYS, RETIRED_LIVE_KEYS);
      for (const raw of Array.isArray(live?.items) ? live.items : []) {
        if (raw && typeof raw.id === "string") items.set(raw.id, itemFromDisk(raw));
      }
      globalSeq = toFiniteNumber(live?.globalSeq);
    } catch (error) {
      items.clear();
      globalSeq = 0; // the seq floor below still lifts it from history
      rawLiveTop = {};
      unusable(LIVE_PATH, LIVE_FILE, liveLoad, error);
    }
    try {
      const hist = historyLoad.data;
      rawHistoryTop = topOf(hist, HISTORY_KEYS);
      // Per-entry guard (mirrors the live branch): one malformed record must not
      // abort the whole .map and wipe the searchable-forever archive (inv 10/11).
      history = (Array.isArray(hist?.history) ? hist.history : [])
        .filter((h) => h && typeof h.id === "string")
        .map((h) => itemFromDisk(h, { archived: true }));

      // A crash can leave more than one archived incarnation of a stable id.
      // Keep the highest-seq row (the first row wins an equal-seq tie because
      // history is newest-first) before reconciling the two persistence files.
      const newestHistoryById = new Map();
      const dedupedHistory = [];
      for (const item of history) {
        const previousIndex = newestHistoryById.get(item.id);
        if (previousIndex == null) {
          newestHistoryById.set(item.id, dedupedHistory.length);
          dedupedHistory.push(item);
        } else if (
          Number(item.seq) > Number(dedupedHistory[previousIndex].seq)
        ) {
          dedupedHistory[previousIndex] = item;
        }
      }
      if (dedupedHistory.length !== history.length) {
        history = dedupedHistory;
        repairedSplitCommit = true;
      }
    } catch (error) {
      history = [];
      rawHistoryTop = {};
      unusable(HISTORY_PATH, HISTORY_FILE, historyLoad, error);
    }
    // When both persistence files retain opposite incarnations of one stable id,
    // resolve that collision by seq before serving a snapshot; history wins an
    // equal tie so an acknowledged clear never resurrects. This does not claim
    // to repair the distinct HISTORY-first reopen window where a crash can leave
    // the id absent from both files; hot births rely on their producer WAL/floor
    // for that missing-both recovery.
    const historyById = new Map(history.map((item, index) => [item.id, { item, index }]));
    const historyIndexesToRemove = new Set();
    for (const [id, liveItem] of items) {
      const archived = historyById.get(id);
      if (!archived) continue;
      if (Number(archived.item.seq) >= Number(liveItem.seq)) {
        items.delete(id);
      } else {
        historyIndexesToRemove.add(archived.index);
      }
      repairedSplitCommit = true;
    }
    if (historyIndexesToRemove.size) {
      history = history.filter((_, index) => !historyIndexesToRemove.has(index));
    }

    // seq floor: never go backward even when the newest mutation exists only in
    // HISTORY because the process died before LIVE could record globalSeq.
    for (const it of [...items.values(), ...history]) {
      globalSeq = Math.max(globalSeq, Number(it.seq) || 0);
    }
    restoring = false;
    if (repairedSplitCommit) saveSoon();
  }

  // ------------------------------------------------------------------------
  // Small mutators — every state change / activity-advance / counter change
  // bumps the global seq (m3: the seq-guarded probe is a no-op otherwise).
  // ------------------------------------------------------------------------
  function bumpSeq(item) {
    item.seq = ++globalSeq;
    item.updatedAt = now();
  }

  function appendLog(item, event, detail = "") {
    item.log.push({ at: now(), event, detail: String(detail) });
    // bound the per-item log so a hot re-poll loop can't grow it without limit.
    if (item.log.length > 200) item.log.splice(0, item.log.length - 200);
  }

  // The single delta emitter — a seq-ordered per-task delta to every connected
  // tab, plus the injected onDelta hook (tests observe deltas through it).
  // Silent during restore (boot pushes no deltas — the snapshot carries state).
  function emitDelta(item, extra = {}) {
    if (restoring) return;
    const msg = { type: "delta", seq: item.seq, task: item, removed: Boolean(extra.removed) };
    for (const conn of connections.values()) safeSend(conn, msg);
    if (onDelta) {
      try {
        onDelta(item, extra);
      } catch (error) {
        log.warn?.("task onDelta threw:", error.message);
      }
    }
  }

  // Activity cursor read — FAIL OPEN (inv 14): a throw or a missing ref yields
  // null, which means "no early wake" (never a silent drop; the date fires).
  function safeActivity(item) {
    if (!item.sourceRef) return null;
    try {
      const v = getActivityTsRaw(item.sourceRef);
      return v == null || !Number.isFinite(Number(v)) ? null : Number(v);
    } catch (error) {
      log.warn?.("getActivityTs threw:", error.message);
      return null;
    }
  }

  function stalePeriod(type) {
    return cfg.stalePeriods[type] ?? cfg.stalePeriods.generic;
  }

  // Clear the smolder pressure flag — called by EVERY verb that resets bounce
  // (m1): a fresh real verdict must not leave a stale "bare re-sleep removed" lock.
  function clearSmolder(item) {
    item.smolder = false;
    item.lastSmolderAt = null;
  }

  // Clear ALL resolution-proposal state — called by every real disposition verb
  // (pick/wake/sleep/wait/park/drop/nudge). A fresh disposition retires any
  // standing ✓ AND its dismissal watermark, so a later probe proposes cleanly
  // against the new disposition rather than being gated by a stale baseline.
  function clearResolution(item) {
    item.resolutionProposed = null;
    item.confirmSurfacedFrom = null;
    item.resolutionDismissedSeq = null;
    item.resolutionDismissedTs = null;
  }

  // Bridge a HOT item into the COOL lane. Pick/wait/park make that permanent
  // ownership change; sleep is deliberately different — it keeps the hot origin
  // while dormant so its timer/activity return reopens the loop in hot.
  // A no-op on an already-cool item.
  function leaveHotLane(item) {
    if (item.lane !== "hot") return;
    item.lane = "cool";
    item.hotType = null;
    item.hotDim = false;
    item.hotClear = null; // retire the clear policy too (it tracks hotType, now null)
  }

  // Stamp a dormant->awake transition. Called by every return path BEFORE its
  // delta, so the delta (and a snapshot) already carries the new episode.
  function stampWake(item, reason, from) {
    item.lastWake = { at: now(), reason: String(reason || ""), from: from || null, notified: false };
  }

  // The server's wake alert for episode `at` went out (or the episode ended
  // without one being owed). Bookkeeping for the server's own floor, not a
  // task change: no seq bump, no delta (no tab acts on it), just persisted so
  // a restart neither loses an owed alert nor repeats a delivered one. A stale
  // `at` (the task has since woken again) is a no-op.
  function markWakeNotified(id, at) {
    const item = items.get(id);
    if (!item?.lastWake || item.lastWake.at !== at || item.lastWake.notified) {
      return { ok: true, noop: true };
    }
    item.lastWake.notified = true;
    saveSoon();
    return { ok: true };
  }

  // When a slept hot loop's date or the user's wake (anything but a fresh typed
  // signal, whose own episode token fences it) last reopened it, else null. Input
  // or resume evidence from at/before this moment was made while it slept.
  function reopenedFromSleepAt(item) {
    const wake = item?.lastWake;
    if (!wake || wake.from !== "asleep" || wake.reason === "signal") return null;
    return Number.isFinite(wake.at) ? wake.at : null;
  }

  function hotTerminalWaiting(item) {
    try {
      return isHotWaiting(item.sourceRef?.key ?? null) === true;
    } catch (error) {
      log.warn?.("task isHotWaiting threw:", error.message);
      return false;
    }
  }

  // The wake hook — after the transition's delta, so the server sees the task
  // exactly as every tab does. Guarded like onDelta: a notifier fault must never
  // break the sweep or a verb.
  function notifyWake(item, reason, from) {
    if (!onWake) return;
    try {
      onWake(item, { reason, from });
    } catch (error) {
      log.warn?.("task onWake threw:", error.message);
    }
  }

  // Restore an explicitly-slept hot loop. This is intentionally NOT the cool
  // surface bookkeeping: a hot return does not enter the tray, count a bounce,
  // or smolder. It resumes the same stable loop (createdAt anchor intact),
  // re-brightened, with no timer on the open state.
  //
  // A fresh typed signal re-arms its type's clear policy. A loop that returns on
  // its date or the user's wake re-arms it only while its terminal is still blocked
  // on a prompt (isHotWaiting): answering that prompt (Enter on an option, a
  // number key, which never reach hotInput) is the resume that clears it, as
  // for any open waiting loop. Otherwise it reopens MANUAL-clear: the agent
  // resumed during the sleep (the user answered anyway), and that run's next busy
  // sample must not clear the alarm the moment it rings. hotResume honors this
  // stored policy for such a loop until a new typed signal re-arms it.
  function reopenHot(item, reason) {
    const from = item.state;
    item.lane = "hot";
    item.state = "open";
    item.hotDim = false;
    const typeClear = hotTypeConfig(item.hotType)?.clear ?? item.hotClear;
    item.hotClear =
      reason === "signal" || (typeClear === "auto-on-resume" && hotTerminalWaiting(item))
        ? typeClear
        : "manual";
    item.trigger = { date: null, watermark: null, who: null, anchored: false };
    item.surfaceReason = "hot";
    item.stateTimes.surfacedAt = now();
    item.pendingBounce = false;
    item.needsNudge = false;
    clearSmolder(item);
    clearResolution(item);
    stampWake(item, reason, from);
    bumpSeq(item);
    appendLog(item, "hot-wake", reason);
    emitDelta(item);
    saveSoon();
    notifyWake(item, reason, from);
  }

  // ------------------------------------------------------------------------
  // surface() — THE single dormant-return transition (M10). Every timer/activity
  // wake routes through here: cool items return to tray; an explicitly-slept hot
  // loop reopens hot.
  //
  // countsAsBounce=true for a genuine RETURN TRIGGER (the item came due / the
  // world moved) — a subsequent bare re-sleep is then a counted bounce (inv 2),
  // and the smolder gate may light. The evidence-resolution propose path does NOT
  // use surface() (M5: a misread ✓ must never manufacture bounce pressure).
  // ------------------------------------------------------------------------
  function surface(item, reason, { countsAsBounce = true } = {}) {
    if (item.lane === "hot" && item.state === "asleep") {
      reopenHot(item, reason);
      return;
    }
    const from = item.state;
    item.state = "tray";
    item.surfaceReason = reason;
    item.stateTimes.surfacedAt = now();
    // An activity wake before the date the user set (someone replied, a ticket
    // moved; their own Slack reaction too, which the watch cannot tell apart)
    // does not use up that date: it stays owed and rings from the tray then,
    // unless they move the task first (2026-10-08: an early wake its source's
    // DND silenced otherwise left the alarm they set never ringing at all).
    const date = Number(item.trigger?.date);
    item.alarmAt =
      reason === "watermark" && item.trigger?.date != null && Number.isFinite(date) && date > now()
        ? date
        : null;
    if (countsAsBounce) item.pendingBounce = true;
    // A backstop-fired wait owes a (drafted) nudge; the FE surfaces the draft.
    if (reason === "backstop") item.needsNudge = true;
    // Smolder gate (inv 6): once bounced past the threshold, escalate to the
    // bounded menu — but at most ONCE per staleness period, else it re-nags every
    // wake (the rejected daily re-presentation). Between escalations it wakes as a
    // normal (re-sleepable) row.
    if (countsAsBounce && item.bounceCount >= cfg.smolderThreshold) {
      const period = stalePeriod(item.type);
      if (item.lastSmolderAt == null || now() - item.lastSmolderAt >= period) {
        item.smolder = true;
        item.lastSmolderAt = now();
      } else {
        item.smolder = false;
      }
    }
    stampWake(item, reason, from);
    bumpSeq(item);
    appendLog(item, "surface", reason);
    emitDelta(item);
    // Durable: an automatic wake (activity/anchored/timer) is a real state change
    // — persist it, or a crash reloads the task as still-dormant (shown awake,
    // reloads asleep). saveSoon is debounced + idempotent, so the sweep's own
    // trailing saveSoon is harmlessly redundant.
    saveSoon();
    notifyWake(item, reason, from);
  }

  // ------------------------------------------------------------------------
  // The sweep — applies the surfacing engine + the evidence pass, on cfg.sweepMs.
  // ------------------------------------------------------------------------
  // An owed alarm (surface()) comes due on a task still in the tray: the same
  // wake notification as a date return, as a new episode. Any move out of the
  // tray (pick, sleep, done...) already answered it, so it is dropped unrung.
  function ringOwedAlarms(t) {
    for (const item of items.values()) {
      if (item.alarmAt == null) continue;
      if (item.state !== "tray") {
        item.alarmAt = null;
        saveSoon();
        continue;
      }
      if (t < item.alarmAt) continue;
      item.alarmAt = null;
      item.surfaceReason = "date";
      stampWake(item, "date", "tray");
      bumpSeq(item);
      appendLog(item, "alarm", "date");
      emitDelta(item);
      saveSoon();
      notifyWake(item, "date", "tray");
    }
  }

  function sweepReturns() {
    const t = now();
    ringOwedAlarms(t);
    const timerCandidates = [];
    for (const item of items.values()) {
      if (!DORMANT_STATES.has(item.state)) continue;
      const activityTs = safeActivity(item);
      const v = evaluateReturn(item, { now: t, activityTs });
      if (!v.returns) continue;
      if (ACTIVITY_REASONS.has(v.reason)) {
        // The world moved (a reply, a completion, a resurfacing drop). Never
        // held back — hiding a real event is exactly what inv 14 forbids.
        surface(item, v.reason, { countsAsBounce: true });
      } else if (item.lane === "hot") {
        // A slept hot loop has a minutes/hours resumption horizon, not cool-lane
        // lapse debt: it returns on its exact timer and is never a bounce.
        surface(item, v.reason, { countsAsBounce: false });
      } else {
        // A cool timer return (date/backstop/parole, anchored or not).
        timerCandidates.push({ item, reason: v.reason });
      }
    }

    // Every due timer return surfaces ON its moment (inv 11, 2026-10-08: the
    // user uses sleep as their notification system, so the old <=3/day drip cap
    // hid the 4th reminder of the day until midnight). Oldest-first by the ORIGINAL
    // trigger.date, seq as the deterministic tiebreak: all of one sweep share
    // surfacedAt, so this order IS the tray order (trayOrdered ties on seq).
    if (timerCandidates.length) {
      timerCandidates.sort((a, b) => (a.item.trigger.date - b.item.trigger.date) || (a.item.seq - b.item.seq));
      for (const { item, reason } of timerCandidates) {
        surface(item, reason || "date", { countsAsBounce: true });
      }
      saveSoon();
    }
  }

  // Evidence-resolution pass (inv 7) — round-robin probe of live items with a ref;
  // seq-guarded so a verdict computed against a now-stale entity is discarded.
  async function sweepEvidence() {
    if (!probe) return;
    const held = [...items.values()].filter(
      (e) =>
        e.lane !== "hot" &&
        e.sourceRef &&
        (e.state === "tray" || e.state === "today" || e.state === "waiting" || e.state === "asleep" || e.state === "parked"),
    );
    if (!held.length) return;
    const start = probeCursor % held.length;
    const slice = [];
    for (let i = 0; i < Math.min(cfg.probeCap, held.length); i += 1) slice.push(held[(start + i) % held.length]);
    probeCursor = (start + slice.length) % held.length;
    // Snapshot seq BEFORE the await; a verdict is only honored if the entity is
    // unchanged when it lands (a concurrent ingest/new-activity wins — fail open).
    const launchSeq = new Map(slice.map((e) => [e.id, e.seq]));
    let verdicts;
    try {
      verdicts = await probe(slice.map((e) => e.id));
    } catch {
      return; // a probe error resolves nothing (fail open)
    }
    if (!verdicts) return;
    for (const item of slice) {
      const verdict = verdicts.get ? verdicts.get(item.id) : verdicts[item.id];
      if (verdict !== "done") continue; // "advanced"/"unknown"/undefined -> keep (reading != doing)
      if (item.seq !== launchSeq.get(item.id)) continue; // advanced mid-probe -> discard
      proposeResolution(item, "probe", safeActivity(item));
    }
  }

  // Drop half-open sockets — a WS can sit ESTABLISHED forever after a network
  // change with no close event (the Slack Socket Mode half-open incident).
  function sweepConnections() {
    const t = now();
    for (const conn of [...connections.values()]) {
      if (t - conn.lastSeen > cfg.connectionStaleMs) {
        try {
          conn.send({ type: "stale-close" });
        } catch {
          /* ignore */
        }
        connections.delete(conn.id);
      }
    }
  }

  function sweep() {
    sweepReturns();
    sweepConnections();
    // evidence pass is best-effort + async; never blocks the deterministic engine.
    // Returns the promise so a transport/test can await it; tasks.sweep's every()
    // times it until it settles (the catch below logs an evidence failure).
    return sweepEvidence().catch((error) => log.warn?.("task evidence sweep threw:", error.message));
  }

  // ------------------------------------------------------------------------
  // Evidence resolution (inv 7) — PROPOSE only, never auto-archive.
  // ------------------------------------------------------------------------
  function proposeResolution(item, reason, evidenceTs) {
    const ev = evidenceTs == null || !Number.isFinite(Number(evidenceTs)) ? null : Number(evidenceTs);
    // Idempotent (M6): an identical standing proposal is a no-op — no re-surface,
    // no surfacedAt reset, no delta (else it re-presents every sweep — the
    // rejected DOCKET wallpaper, and it would reorder the tray every 5s).
    if (item.resolutionProposed && item.resolutionProposed.evidenceTs === ev) return;
    // Dismissal is a WATERMARK (M6): once the user dismisses a ✓, re-propose ONLY
    // on strictly-newer EVIDENCE — never on a bare seq advance (a content re-sync
    // or a scheduled timer wake both bump seq without any new user-action evidence,
    // and keying the watermark on seq resurrected the dismissed ✓ every such
    // event — the very DOCKET wallpaper / anti-blacklist-rot this guards against).
    // resolutionDismissedSeq is the "was dismissed" marker; resolutionDismissedTs
    // is the evidence baseline (null when the cursor was dark at dismissal — then
    // ANY later measurable evidence counts as newer, and a still-dark source never
    // re-proposes: the M8 activity path resurfaces genuinely-new activity instead).
    if (item.resolutionDismissedSeq != null) {
      const dt = item.resolutionDismissedTs;
      const newer = ev != null && (dt == null || ev > dt);
      if (!newer) return;
    }
    item.resolutionProposed = { reason, evidenceTs: ev };
    // A dormant item is surfaced as a ✓ confirm card WITHOUT bounce pressure (M5).
    // Its dormant trigger is left intact so a dismiss can send it back to sleep.
    if (DORMANT_STATES.has(item.state)) {
      item.confirmSurfacedFrom = item.state;
      item.state = "tray";
      item.surfaceReason = "confirm";
      item.stateTimes.surfacedAt = now();
      // pendingBounce deliberately NOT set (M5)
    }
    bumpSeq(item);
    appendLog(item, "propose-resolution", reason);
    emitDelta(item);
    saveSoon(); // durable: a proposed ✓ / dormant->confirm surface survives a crash
  }

  // ------------------------------------------------------------------------
  // Commands — the user's keystroke verbs. Idempotent, apply-by-id. A missing id
  // is a no-op (it may already be in history) so a double-tap never throws.
  // ------------------------------------------------------------------------

  // capture (inv 9): zero taxonomy decisions — text + optional ref only. type is
  // DERIVED (always generic here; source types arrive via ingest), NEVER a
  // capture arg (m4). An explicit wakeAt is the one scheduling option: construct
  // the item directly asleep so creation never emits a transient tray delta.
  function capture({ title, body, sourceRef, deepLink, source, lane, wakeAt } = {}) {
    const hasWakeAt = wakeAt !== undefined;
    const wakeDate = hasWakeAt ? Number(wakeAt) : null;
    // Validate before incrementing captureCounter or touching items/globalSeq.
    if (hasWakeAt && (!Number.isFinite(wakeDate) || wakeDate <= now())) {
      return { ok: false, reason: "invalid-date" };
    }
    const src = source || sourceRef?.source || "manual";
    const localId = `m${now()}-${++captureCounter}`;
    const item = normalizeItem(
      {
        id: `${src}:${localId}`,
        source: src,
        lane: VALID_LANES.has(lane) ? lane : "cool",
        title: title || "",
        body: body || "",
        deepLink: deepLink || "",
        sourceRef: sourceRef || null,
        state: hasWakeAt ? "asleep" : "tray",
        surfaceReason: hasWakeAt ? null : "capture",
      },
      { source: src, localId },
    );
    if (hasWakeAt) {
      item.trigger = {
        date: wakeDate,
        watermark: safeActivity(item),
        who: null,
        anchored: false,
      };
      item.stateTimes.sleptAt = now();
    } else {
      item.stateTimes.surfacedAt = now();
    }
    items.set(item.id, item);
    bumpSeq(item);
    appendLog(item, "capture", src);
    emitDelta(item);
    saveSoon();
    return { ok: true, id: item.id, state: item.state };
  }

  // watch — atomically create a dormant, watermark-backed subscription for one
  // canonical source ref. A normal watch starts `dropped`; a supplied sleepAt
  // starts directly `asleep`, with both its timer and activity watermark. Neither
  // path flashes through Tray. Repeating the same canonical ref preserves its
  // chosen name; sleepAt can rearm only a quiet dropped watch (not hide an
  // already-surfaced/dispositioned task).
  function watch({ title, body, sourceRef, deepLink, sleepAt } = {}) {
    const canonicalRef = canonicalTaskSourceRef(sourceRef);
    const refKey = taskSourceRefKey(canonicalRef);
    if (!canonicalRef || !refKey) return { ok: false, reason: "invalid-source-ref" };

    const hasSleepAt = sleepAt !== undefined;
    const sleepDate = hasSleepAt ? Number(sleepAt) : null;
    // Validate before touching an existing watch as well as before minting one.
    // The manager may spend time on an authoritative source read before it gets
    // here, so this remains the final no-mutation guard for a just-expired time.
    if (hasSleepAt && (!Number.isFinite(sleepDate) || sleepDate <= now())) {
      return { ok: false, reason: "invalid-date" };
    }

    const existing = [...items.values()].find(
      (item) => item.watch === true && taskSourceRefKey(item.sourceRef) === refKey,
    );
    if (existing) {
      // `s` on a quiet Slack watch turns its watermark-only dormant state into a
      // real sleep. Do not repurpose that shortcut to conceal a task already in
      // Tray/Today (or rewrite an extant sleep on a retry).
      if (hasSleepAt && existing.state === "dropped") {
        // This is a new explicit subscription decision, not a bare re-sleep of
        // a just-surfaced task. In particular, a prior dropped task may retain
        // its smolder pressure, which must not make the source-side `s` fail.
        const result = rearmDroppedWatch(existing, sleepDate);
        return { ...result, id: existing.id, created: false, scheduled: result.ok === true };
      }
      return { ok: true, id: existing.id, created: false, state: existing.state, noop: true };
    }

    // A restored store does not persist captureCounter. Avoid overwriting an
    // older watch if a test/frozen clock (or a very fast restart) mints the same
    // timestamp/counter pair again — live or archived (an unwatch archives it,
    // and restore keeps one incarnation per id).
    let localId;
    const mintedId = () => `${canonicalRef.source}:${localId}`;
    do {
      localId = `w${now()}-${++captureCounter}`;
    } while (items.has(mintedId()) || history.some((h) => h.id === mintedId()));
    const item = normalizeItem(
      {
        id: `${canonicalRef.source}:${localId}`,
        source: canonicalRef.source,
        lane: "cool",
        title: title || "",
        body: body || "",
        deepLink: deepLink || "",
        sourceRef: canonicalRef,
        watch: true,
        state: hasSleepAt ? "asleep" : "dropped",
        surfaceReason: null,
      },
      { source: canonicalRef.source, localId },
    );
    if (hasSleepAt) item.stateTimes.sleptAt = now();
    else item.stateTimes.droppedAt = now();
    item.trigger = {
      date: hasSleepAt ? sleepDate : null,
      watermark: safeActivity(item),
      who: null,
      anchored: false,
    };
    items.set(item.id, item);
    bumpSeq(item);
    appendLog(item, "watch", refKey);
    emitDelta(item);
    saveSoon();
    return { ok: true, id: item.id, created: true, state: item.state };
  }

  // Remove every watch-owned item for an exact canonical ref. Ordinary tasks
  // with the same sourceRef are deliberately retained. Each removed watch is
  // ARCHIVED (2026-10-08): state `dropped` + an `unwatch from=<state>` log entry,
  // trigger kept (the record shows what the sleep was), into history like every
  // other exit — "gone is logged + searchable forever". One removed delta per
  // item, durably persisted. history is never matched by watch(), so a re-watch
  // of the same ref still mints a fresh id.
  function unwatch({ sourceRef, durable = false } = {}) {
    const canonicalRef = canonicalTaskSourceRef(sourceRef);
    const refKey = taskSourceRefKey(canonicalRef);
    if (!canonicalRef || !refKey) return { ok: false, reason: "invalid-source-ref" };
    const matches = [...items.values()].filter(
      (item) => item.watch === true && taskSourceRefKey(item.sourceRef) === refKey,
    );
    if (!matches.length) return { ok: true, noop: true, removed: 0, ids: [] };

    const before = new Map();
    const ids = [];
    for (const item of matches) {
      before.set(item.id, structuredClone(item));
      const from = item.state;
      item.state = "dropped";
      item.surfaceReason = null;
      item.stateTimes.droppedAt = now();
      item.pendingBounce = false;
      item.needsNudge = false;
      clearResolution(item);
      bumpSeq(item);
      appendLog(item, "unwatch", `from=${from}`);
      evictToHistory(item);
      ids.push(item.id);
    }
    if (durable) {
      const persisted = flush();
      if (!persisted.ok) {
        // The DELETE cannot be acknowledged while disk still contains these
        // watches. Take the archive rows back out and restore each prior
        // snapshot exactly, so registry orphan pruning and a client retry both
        // see the subscription that will return after a crash. Only seq moves
        // (a fresh mutation): the transport's seq is monotonic, and a newer live
        // seq beats an archived row a partial HISTORY-first write left on disk.
        for (const item of matches) {
          const archivedAt = history.indexOf(item);
          if (archivedAt !== -1) history.splice(archivedAt, 1);
          const prior = before.get(item.id);
          for (const key of Object.keys(item)) delete item[key];
          Object.assign(item, prior);
          items.set(item.id, item);
          bumpSeq(item);
          emitDelta(item);
        }
        saveSoon();
        return { ok: false, reason: "persist-failed", removed: 0, ids: [] };
      }
    }
    else saveSoon();
    return { ok: true, removed: ids.length, ids };
  }

  // ingest — the source firehose / adapters. DISCOVER-ONLY (M7): add-or-update
  // only; an id ABSENT from a batch is NEVER resolved/dropped (a source's query
  // window can omit a still-owed item — the Slack 14-day/100-thread cap is the
  // canonical case). Resolution is reachable only via the seq-guarded probe path.
  //
  // `revive: true` on a partial (2026-10-08) is the user's explicit re-creation
  // of a task they already finished — the Linear Plan's sleep/pick/wait on a ticket
  // whose WAKE task was done. Honored per item, never persisted (normalizeItem
  // is an allowlist), never defaulted; a stale re-delivery without it stays gone.
  function ingest(source, partials) {
    const list = Array.isArray(partials) ? partials : partials ? [partials] : [];
    for (const p of list) {
      if (!p || (!p.id && p.localId == null)) continue;
      const id = p.id || `${source}:${p.localId}`;
      const existing = items.get(id);
      const incomingTs = p.ts == null || !Number.isFinite(Number(p.ts)) ? null : Number(p.ts);
      let revived = false;
      if (!existing) {
        // Done / dropped-sourceless tasks live in history (tombstones). A stale
        // re-delivery of the SAME activity must NOT resurrect a completed task —
        // done is GONE (inv 7); only genuinely-NEW activity (strictly past when it
        // was resolved) or an explicit revive brings it back, mirroring the drop
        // watermark (inv 10). dropped-WITH-ref stays LIVE (found as `existing`),
        // so this guards only done + sourceless drops.
        const histIdx = history.findIndex((h) => h.id === id);
        if (histIdx !== -1) {
          const h = history[histIdx];
          const resolvedTs = h.stateTimes?.doneAt ?? h.stateTimes?.droppedAt ?? h.ts ?? 0;
          const newer = incomingTs != null && incomingTs > resolvedTs;
          if (!newer && p.revive !== true) continue; // stays gone
          revived = !newer;
          // Leaves the archive, comes back. Every same-id row goes: restore keeps
          // one incarnation per id, and a leftover row with a higher seq would
          // re-bury the new task on the next boot.
          for (let i = history.length - 1; i >= 0; i -= 1) {
            if (history[i].id === id) history.splice(i, 1);
          }
        }
        const item = normalizeItem(
          {
            id,
            source,
            lane: p.lane,
            type: p.type,
            title: p.title,
            body: p.body,
            deepLink: p.deepLink,
            sourceRef: p.sourceRef || null,
            state: "tray",
            surfaceReason: "new",
          },
          { source, localId: p.localId },
        );
        item.stateTimes.surfacedAt = now();
        item.pendingBounce = false; // a first arrival is not a re-sleep candidate (inv 2)
        items.set(id, item);
        bumpSeq(item);
        appendLog(item, revived ? "ingest-revive" : "ingest-new", source);
        emitDelta(item);
        continue;
      }
      // Existing — merge content (cheap fields only; state is the store's).
      let mutated = false;
      for (const k of ["title", "body", "deepLink"]) {
        if (p[k] != null && p[k] !== existing[k]) {
          existing[k] = p[k];
          mutated = true;
        }
      }
      if (p.type && VALID_TYPES.has(p.type) && p.type !== existing.type) {
        existing.type = p.type;
        mutated = true;
      }
      // A sourceRef change is a real mutation — it re-points which entity the
      // task watches, so it MUST bump seq + emit (else the FE/registry desync).
      if (p.sourceRef && typeof p.sourceRef === "object") {
        const nextRef = canonicalTaskSourceRef(p.sourceRef);
        if (nextRef && taskSourceRefKey(nextRef) !== taskSourceRefKey(existing.sourceRef)) {
          existing.sourceRef = nextRef;
          mutated = true;
        }
      }
      // Resurface a DORMANT item only on an ACTIVITY return (M8): the exact
      // `activityTs > watermark` predicate the engine uses — NOT a separate
      // last-seen-ts baseline (that would ignore a forward parole watermark). The
      // date/backstop/parole timer returns are the sweep's job.
      if (DORMANT_STATES.has(existing.state)) {
        const v = evaluateReturn(existing, { now: now(), activityTs: incomingTs });
        if (v.returns && ACTIVITY_REASONS.has(v.reason)) {
          surface(existing, v.reason, { countsAsBounce: true }); // full bookkeeping (M10)
          mutated = true;
        } else if (mutated) {
          bumpSeq(existing);
          emitDelta(existing);
        }
      } else if (mutated) {
        bumpSeq(existing);
        emitDelta(existing);
      }
    }
    saveSoon();
  }

  // placeIntoToday — pick (tray/today) and wake (ledger) both land here. Placing
  // into Today is a real verdict: reset bounce + clear smolder (m1) and any
  // standing resolution proposal, and clear pendingBounce (this is not a bounce).
  function placeIntoToday(item, event) {
    // The user's own wake/pick of a DORMANT task is a dormant->awake transition
    // too: stamp it (reason "manual") so lastWake always names the latest return.
    const from = DORMANT_STATES.has(item.state) ? item.state : null;
    leaveHotLane(item); // pick a hot loop into Today = it becomes a cool obligation
    item.state = "today";
    item.surfaceReason = null;
    item.stateTimes.surfacedAt = now();
    item.bounceCount = 0;
    clearSmolder(item);
    item.pendingBounce = false;
    item.needsNudge = false;
    clearResolution(item);
    if (from) stampWake(item, "manual", from);
    bumpSeq(item);
    appendLog(item, event, "");
    emitDelta(item);
    saveSoon();
    if (from) notifyWake(item, "manual", from);
  }

  function pick(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    placeIntoToday(item, "pick");
    return { ok: true, state: item.state };
  }

  function wake(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    if (item.lane === "hot") {
      if (item.state === "asleep") {
        reopenHot(item, "manual");
        return { ok: true, state: item.state };
      }
      // A duplicate/stale ledger wake must not turn the just-reopened loop into
      // cool Today. `pick` is the explicit hot -> Today verb.
      return { ok: true, state: item.state, noop: true };
    }
    placeIntoToday(item, "wake");
    return { ok: true, state: item.state };
  }

  // sleep(date, ⚡) — the general deferral (inv 1). date defaults to start-of-
  // tomorrow ("not today", inv 2) and MUST be finite + future (M1). watermark
  // defaults to the ref's current cursor so the world moving wakes it early.
  // A bare re-sleep of a woken item is a counted bounce (inv 2); once smolder is
  // lit, bare re-sleep is REMOVED (inv 6) — only an `anchored` sleep (a committed
  // calendar block, a real decision) is allowed and resets the bounce.
  function sleep(id, { date, watermark, anchored } = {}) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    const isAnchored = Boolean(anchored);
    if (item.smolder && !isAnchored) return { ok: false, reason: "smolder-bare-resleep-blocked" };
    let d = date == null ? startOfTomorrow(now()) : Number(date);
    if (!Number.isFinite(d) || d <= now()) return { ok: false, reason: "invalid-date" };
    const wasPending = item.pendingBounce;
    // Sleeping hot is a temporary dormancy, not a lane transfer: preserve its
    // typed event + stable anchor so its timer (or a typed signal) reopens hot.
    // Sleeping an already-cool item remains cool without any extra mutation.
    item.state = "asleep";
    item.trigger = {
      date: d,
      watermark: watermark != null && Number.isFinite(Number(watermark)) ? Number(watermark) : safeActivity(item),
      who: null,
      anchored: isAnchored,
    };
    item.stateTimes.sleptAt = now();
    item.pendingBounce = false;
    item.needsNudge = false;
    clearResolution(item);
    if (wasPending) {
      if (isAnchored) {
        // committed to a specific time = a real decision, not a dodge (M3/m1)
        item.bounceCount = 0;
        clearSmolder(item);
      } else {
        item.bounceCount += 1; // inv 2 — declining a woken item, counted
        appendLog(item, "bounce", `count=${item.bounceCount}`);
      }
    }
    // (a first-arrival sleep — !wasPending — is initial triage, never a bounce)
    bumpSeq(item);
    appendLog(item, "sleep", `date=${d}${isAnchored ? " anchored" : ""}`);
    emitDelta(item);
    saveSoon();
    return { ok: true, state: item.state, bounceCount: item.bounceCount };
  }

  // A source watch that is already `dropped` has no visible task to re-sleep;
  // choosing `s` from that source is a fresh subscription decision. Keep this
  // separate from sleep() so public task commands cannot bypass its smolder
  // guard, while the rearmed watch gets the same timer + watermark shape.
  function rearmDroppedWatch(item, date) {
    item.state = "asleep";
    item.trigger = {
      date,
      watermark: safeActivity(item),
      who: null,
      anchored: false,
    };
    item.stateTimes.sleptAt = now();
    item.bounceCount = 0;
    clearSmolder(item);
    item.pendingBounce = false;
    item.needsNudge = false;
    clearResolution(item);
    bumpSeq(item);
    appendLog(item, "sleep", `date=${date} watch-rearm`);
    emitDelta(item);
    saveSoon();
    return { ok: true, state: item.state, bounceCount: item.bounceCount };
  }

  // wait(who, backstop, ⚡) — delegate / waiting-on (inv 3). A backstop is
  // MANDATORY (silence must be scheduled — reject without one). watermark defaults
  // to the ref's cursor so a reply resolves the wait early. A wait on an AGENT
  // terminal returns on its backstop only (2026-10-08: that cursor moves on
  // the user's own typing; the agent's completion alerts through its own card).
  // Fresh wait, fresh ladder.
  function wait(id, { who, backstop, watermark } = {}) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    const b = backstop == null ? null : Number(backstop);
    if (b == null || !Number.isFinite(b) || b <= now()) return { ok: false, reason: "backstop-required" };
    leaveHotLane(item);
    item.state = "waiting";
    item.trigger = {
      date: b,
      watermark: watermark != null && Number.isFinite(Number(watermark)) ? Number(watermark) : safeActivity(item),
      who: who ? String(who) : null,
      anchored: false,
    };
    item.stateTimes.waitingAt = now();
    item.bounceCount = 0;
    clearSmolder(item);
    item.pendingBounce = false;
    item.needsNudge = false;
    item.nudgeCount = 0;
    item.nudgeExhausted = false;
    clearResolution(item);
    bumpSeq(item);
    appendLog(item, "wait", `who=${item.trigger.who || ""} backstop=${b}`);
    emitDelta(item);
    saveSoon();
    return { ok: true, state: item.state };
  }

  // park(parole, ⚡) — the someday state (inv 10). A parole date is MANDATORY (no
  // void). watermark defaults to the ref's cursor (a linked idea wakes if related
  // activity appears).
  function park(id, { parole, watermark } = {}) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    const p = parole == null ? null : Number(parole);
    if (p == null || !Number.isFinite(p) || p <= now()) return { ok: false, reason: "parole-required" };
    leaveHotLane(item);
    item.state = "parked";
    item.trigger = {
      date: p,
      watermark: watermark != null && Number.isFinite(Number(watermark)) ? Number(watermark) : safeActivity(item),
      who: null,
      anchored: false,
    };
    item.stateTimes.parkedAt = now();
    item.bounceCount = 0;
    clearSmolder(item);
    item.pendingBounce = false;
    item.needsNudge = false;
    clearResolution(item);
    bumpSeq(item);
    appendLog(item, "park", `parole=${p}`);
    emitDelta(item);
    saveSoon();
    return { ok: true, state: item.state };
  }

  // nudge — egress on a waiting item whose silence returned (inv 3). Re-arms the
  // backstop up the ladder (2/4/8d) and, on the terminal step, forces escalate/
  // absorb/release (bare re-nudge removed). The ladder index is post-increment and
  // CLAMPED so the 3rd nudge writes a real finite 8d backstop BEFORE exhausting
  // (B1: no NaN backstop can ever strand a waiting item with no return).
  function nudge(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    // Valid on a still-waiting item OR one whose backstop just SURFACED it to the
    // tray (needsNudge) — that's exactly when the user acts on the silence. nudge
    // re-arms the ladder and sends it back to waiting.
    if (item.state !== "waiting" && !item.needsNudge) return { ok: false, reason: "not-waiting" };
    if (item.nudgeExhausted) return { ok: false, reason: "nudge-exhausted" };
    const ladder = cfg.nudgeLadder;
    item.nudgeCount += 1;
    const step = ladder[Math.min(item.nudgeCount, ladder.length) - 1];
    item.trigger.date = now() + step; // a REAL finite backstop, always
    item.state = "waiting"; // back to dormant (out of the tray) on the re-armed backstop
    item.surfaceReason = null;
    item.needsNudge = false;
    item.pendingBounce = false;
    // a re-armed wait is a fresh disposition — retire any ✓ that rode the backstop
    // surface, or it would go invisible-but-not-clean and resurface a stale ✓ (inv 4).
    clearResolution(item);
    if (item.nudgeCount >= ladder.length) item.nudgeExhausted = true; // set AFTER the backstop
    // Egress is server-policy-gated + OFF by default (drafts only) — a dumb FE
    // must be unable to drive a send. Only an explicit-keystroke nudge on a
    // send-enabled policy actually transmits.
    let sent = false;
    const policy = getNudgePolicy(item) || {};
    if (policy.send && sendNudge) {
      try {
        sendNudge(item, { nudgeCount: item.nudgeCount });
        sent = true;
      } catch (error) {
        log.warn?.("sendNudge threw:", error.message);
      }
    }
    bumpSeq(item);
    appendLog(item, "nudge", `count=${item.nudgeCount} next=${item.trigger.date}${sent ? " sent" : " draft"}`);
    emitDelta(item);
    saveSoon();
    return { ok: true, nudgeCount: item.nudgeCount, nextBackstop: item.trigger.date, exhausted: item.nudgeExhausted, sent };
  }

  function evictToHistory(item) {
    items.delete(item.id);
    history.unshift(item);
    if (history.length > cfg.historyMax) {
      log.warn?.(`task history at cap (${cfg.historyMax}) — trimming oldest archived task(s)`);
      history.length = cfg.historyMax;
    }
    emitDelta(item, { removed: true });
  }

  // done — a confirmed resolution. -> history (counters ride along, inv 11).
  function done(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    item.state = "done";
    item.stateTimes.doneAt = now();
    bumpSeq(item);
    appendLog(item, "done", "");
    evictToHistory(item);
    saveSoon();
    return { ok: true };
  }

  // drop — let it go. With a live upstream ref this is a WATERMARK DISMISS (inv
  // 10): stay LIVE (dormant, invisible) so genuinely new activity resurfaces it
  // exactly once — never a permanent bare-id mute. The captured cursor may be null
  // (source dark); evaluateReturn's dropped branch then resurfaces on ANY future
  // activity (B3 — no void). Sourceless -> nothing can resurface it, so -> history.
  function drop(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    // A valid hot item is either open or that same loop explicitly asleep. Both
    // are plain-clear semantics; a sleeping loop must not turn into a cool
    // watermark-dismiss merely because it is temporarily dormant.
    const wasHotLoop =
      item.lane === "hot" && (item.state === "open" || item.state === "asleep");
    item.stateTimes.droppedAt = now();
    item.state = "dropped";
    item.pendingBounce = false;
    item.needsNudge = false;
    clearResolution(item);
    // A HOT-lane drop is a plain CLEAR (design: done/drop remove) — NOT a cool-lane
    // watermark-dismiss. This explicitly discards even a sleeping hot return;
    // evict it and null the trigger so stray agent activity cannot resurface it.
    if (wasHotLoop) {
      leaveHotLane(item);
      item.trigger = { date: null, watermark: null, who: null, anchored: false };
      bumpSeq(item);
      appendLog(item, "drop", "hot-clear");
      evictToHistory(item);
      saveSoon();
      return { ok: true };
    }
    if (item.sourceRef) {
      item.trigger = { date: null, watermark: safeActivity(item), who: null, anchored: false };
      bumpSeq(item);
      appendLog(item, "drop", "watermark-dismiss");
      emitDelta(item);
    } else {
      bumpSeq(item);
      appendLog(item, "drop", "sourceless");
      evictToHistory(item);
    }
    saveSoon();
    return { ok: true };
  }

  // confirmResolution — the user accepts the ✓ (they resolved it) -> done.
  function confirmResolution(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    if (!item.resolutionProposed) return { ok: false, reason: "no-proposal" };
    appendLog(item, "confirm-resolution", item.resolutionProposed.reason);
    return done(id);
  }

  // dismissResolution — "no, not done" (inv 7 one-key undo). Records the dismissed
  // EVIDENCE ts as the watermark (M6: only strictly-newer evidence re-proposes) and,
  // if the card was surfaced purely for the confirm, returns it to its dormant
  // state (its trigger is intact — it wakes on schedule as before).
  function dismissResolution(id) {
    const item = items.get(id);
    if (!item) return { ok: true, noop: true };
    if (!item.resolutionProposed) return { ok: false, reason: "no-proposal" };
    const dismissedTs = item.resolutionProposed.evidenceTs; // snapshot BEFORE nulling (may be null)
    item.resolutionProposed = null;
    if (item.confirmSurfacedFrom && DORMANT_STATES.has(item.confirmSurfacedFrom)) {
      item.state = item.confirmSurfacedFrom;
      item.surfaceReason = null;
    }
    item.confirmSurfacedFrom = null;
    bumpSeq(item);
    item.resolutionDismissedSeq = item.seq; // marker: "has been dismissed"
    item.resolutionDismissedTs = dismissedTs; // evidence baseline for the re-propose gate
    appendLog(item, "dismiss-resolution", "");
    emitDelta(item);
    saveSoon();
    return { ok: true, state: item.state };
  }

  // ------------------------------------------------------------------------
  // THE HOT LANE (design §The hot lane) — in-flight / just-finished work, auto-
  // populated from a typed terminal-event stream. Opposite reflexes to the cool
  // lane: an OPEN loop has no return trigger, oldest-top STABLE position (anchor =
  // createdAt), dim-when-touched, bounded by LIVE terminals (ONE item per terminal
  // — dedupe by id). Explicit sleep is its sole timed dormant form and guarantees
  // a hot return. An open item leaves active attention ONLY by the user's explicit
  // disposition (sleep/done/drop or a submitted terminal line), a proven outcome
  // transition (a waiting-for-input loop when the agent RESUMES RUNNING), or its
  // terminal ceasing to exist. Merely visiting, reading, or drafting does not
  // clear it; a non-empty submitted line clears an OPEN hot-origin loop (never a
  // sleeping one, and never one bridged into the cool lane).
  //
  // hotSignal/hotResume/hotInput/hotTerminalGone are SERVER-driven (the activity
  // machine and terminal input parser call them) — NOT generic FE task-command
  // verbs, so a dumb FE cannot fabricate a typed terminal event. hotSleep is the
  // temporary, narrow exception: server.js first verifies the focused terminal
  // and derives its identity/name. touchHot is the other FE-driven hot command.
  //
  // DELIBERATE — the loop is PER-TERMINAL, not per-run (design: "one item per
  // terminal, dedupe, updates in place"). A new agent run in the same terminal
  // supersedes the previous loop: proven work clears an old waiting-for-input loop
  // (a genuine resume), and a fresh finish/wait re-fires in place. This is a
  // bounded per-terminal SAFETY NET, not a per-run log — starting a new agent in a
  // terminal you'd deliberately moved on from is not the amnesia the lane guards.
  // ------------------------------------------------------------------------

  // hotSignal — the typed-event ingress. Dedupe by terminal (id "<source>:<id>").
  // A LIVE hot item updates IN PLACE and re-brightens (position anchor + createdAt
  // intact — "re-fire re-brightens in place"). A typed event arriving while that
  // loop is asleep wakes it immediately and adopts the newest type/content (a
  // QUIET one is recorded but leaves it asleep). An
  // item deliberately bridged to the cool lane is left alone; a genuinely-new
  // event after a clear re-opens a fresh loop (the history tombstone is dropped).
  function hotSignal({
    terminalId,
    type,
    title,
    body,
    deepLink,
    recoveredPulse,
    episodeTs,
    signalKey,
    signalMtimeMs,
    quiet = false,
  } = {}) {
    if (typeof terminalId !== "string" || !terminalId) {
      return { ok: false, reason: "no-terminal" };
    }
    const typeCfg = hotTypeConfig(type);
    if (!typeCfg || !typeCfg.surface) return { ok: true, noop: true, reason: "type-not-surfaced" };
    // The hot-loop id is NAMESPACED "hot:<terminalId>" — deliberately NOT
    // "agent:<terminalId>" — so a hot loop and a cool DELEGATED-agent wait on the
    // SAME terminal are distinct entities with isolated live-sets AND isolated
    // history (design: "a delegated agent is a cool wait; your in-flight terminal
    // is a hot loop" — separate items; a shared id would let one clobber the
    // other's history tombstone / suppress its event). The sourceRef still points
    // at the agent entity; like every agent-referencing task, a cool-BRIDGED loop
    // returns by date, never on that terminal's activity cursor (evaluateReturn).
    const id = `hot:${terminalId}`;
    const ref = { source: "agent", key: terminalId };
    const existing = items.get(id);
    if (existing) {
      const incomingEpisodeTs = Number(episodeTs);
      const existingEpisodeTs = Number(existing.hotEpisodeTs);
      const incomingEpisodeFinite =
        episodeTs != null && Number.isFinite(incomingEpisodeTs);
      const incomingSignalMtimeMs = Number(signalMtimeMs);
      const incomingSignalMtimeFinite =
        signalMtimeMs != null && Number.isFinite(incomingSignalMtimeMs);
      const existingEpisodeFinite =
        existing.hotEpisodeTs != null && Number.isFinite(existingEpisodeTs);
      const duplicateOrStaleEpisode =
        incomingEpisodeFinite &&
        existingEpisodeFinite &&
        incomingEpisodeTs <= existingEpisodeTs;
      if (duplicateOrStaleEpisode) {
        // A repeated spool/floor delivery for the same episode (or an older one
        // arriving late) must not undo a sleep, re-brighten a reviewed loop, or
        // roll its type/content backward. The one safe repair is restoring the
        // durable recovery-origin marker on an already-open loop.
        let repairedIdentity = false;
        if (
          incomingEpisodeTs === existingEpisodeTs &&
          typeof signalKey === "string" &&
          signalKey === existing.hotSignalKey &&
          incomingSignalMtimeFinite &&
          !Number.isFinite(Number(existing.hotSignalMtimeMs))
        ) {
          existing.hotSignalMtimeMs = incomingSignalMtimeMs;
          repairedIdentity = true;
        }
        if (
          recoveredPulse &&
          incomingEpisodeTs === existingEpisodeTs &&
          existing.lane === "hot" &&
          existing.state === "open" &&
          existing.recoveredPulse !== true
        ) {
          existing.recoveredPulse = true;
          repairedIdentity = true;
        }
        if (repairedIdentity) {
          bumpSeq(existing);
          appendLog(existing, "hot-recovery-marker", type);
          emitDelta(existing);
          saveSoon();
        }
        return {
          ok: true,
          id,
          noop: true,
          reason:
            incomingEpisodeTs === existingEpisodeTs
              ? "duplicate-episode"
              : "stale-episode",
        };
      }
      if (existing.lane === "hot" && existing.state === "asleep") {
        existing.hotType = type;
        existing.hotClear = typeCfg.clear;
        if (recoveredPulse) existing.recoveredPulse = true;
        if (incomingEpisodeFinite) {
          existing.hotEpisodeTs = incomingEpisodeTs;
          existing.hotSignalKey =
            typeof signalKey === "string" ? signalKey : null;
          existing.hotSignalMtimeMs = incomingSignalMtimeFinite
            ? incomingSignalMtimeMs
            : null;
        }
        for (const [k, v] of [["title", title], ["body", body], ["deepLink", deepLink]]) {
          if (v != null) existing[k] = v;
        }
        if (quiet) {
          // A QUIET signal is not new attention (a later Cursor turn in a
          // conversation that already surfaced, or a dismissed dialog's quiet
          // restore): neither card would alert for it, so reopening here would
          // end the user's sleep silently. Record the episode (above) exactly as an
          // open loop's quiet re-fire does, so a later signal is judged against
          // it, and keep the loop asleep until its date or their wake.
          bumpSeq(existing);
          appendLog(existing, "hot-quiet-asleep", type);
          emitDelta(existing);
          saveSoon();
          return { ok: true, id, refire: true, quiet: true, asleep: true };
        }
        reopenHot(existing, "signal");
        return { ok: true, id, refire: true, woke: true };
      }
      if (existing.state !== "open") {
        if (
          incomingEpisodeFinite &&
          (!existingEpisodeFinite || incomingEpisodeTs > existingEpisodeTs)
        ) {
          // A cool-bridged row remains the user's chosen obligation, but record the
          // newer terminal episode it deliberately absorbed. This gives the
          // cross-store watermark protocol a durable task-side commit token.
          existing.hotEpisodeTs = incomingEpisodeTs;
          existing.hotSignalKey =
            typeof signalKey === "string" ? signalKey : null;
          existing.hotSignalMtimeMs = incomingSignalMtimeFinite
            ? incomingSignalMtimeMs
            : null;
          bumpSeq(existing);
          appendLog(existing, "hot-suppressed", type);
          emitDelta(existing);
          saveSoon();
        }
        return { ok: true, id, noop: true, reason: "owned-cool" };
      }
      let mutated = false;
      if (existing.hotType !== type) {
        existing.hotType = type;
        mutated = true;
      }
      // Clear policy TRACKS THE CURRENT TYPE (design §Clear model — the policy is a
      // property of the type the loop is CURRENTLY in: completion = manual,
      // waiting-for-input = auto-on-resume). A re-fire adopts the new type's policy in
      // BOTH directions:
      //   - completion -> waiting-for-input: the agent finished, then raised an
      //     AUTHORITATIVE prompt (server applyAgentSignal honors "waiting" from any
      //     state, incl. finished). The loop is now genuinely waiting on YOU, so a
      //     proven resume clears it — matching the ⌨ "waiting for you" affordance.
      //   - waiting-for-input -> completion: the agent produced un-reviewed output, so
      //     it reverts to manual-clear (the completion tier: stays until you clear it).
      // This REPLACES the old "sticky toward manual" rule (the 2026-07-11 stuck-⌨ bug:
      // a completion-first loop displayed "waiting for you" yet silently refused to
      // clear on resume). What still prevents clearing on mere ENGAGEMENT (BUG-1) is
      // the CALL-SITE evidence gate (server noteAiWorkEvidence fires hotResume only on
      // PROVEN work). Submitted non-empty input is a separate explicit disposition
      // handled by hotInput, regardless of the current type.
      if (existing.hotClear !== typeCfg.clear) {
        existing.hotClear = typeCfg.clear;
        mutated = true;
      }
      if (
        incomingEpisodeFinite &&
        (!existingEpisodeFinite || incomingEpisodeTs > existingEpisodeTs)
      ) {
        existing.hotEpisodeTs = incomingEpisodeTs;
        existing.hotSignalKey =
          typeof signalKey === "string" ? signalKey : null;
        existing.hotSignalMtimeMs = incomingSignalMtimeFinite
          ? incomingSignalMtimeMs
          : null;
        mutated = true;
      }
      if (existing.hotDim && !quiet) {
        existing.hotDim = false; // re-brighten in place (new output to look at)
        mutated = true;
      }
      if (recoveredPulse && existing.recoveredPulse !== true) {
        // A crash may leave both the durable task and its still-unlinked spool.
        // Replay idempotently restores the durable recovery-origin marker before
        // any client receives the snapshot.
        existing.recoveredPulse = true;
        mutated = true;
      }
      for (const [k, v] of [["title", title], ["body", body], ["deepLink", deepLink]]) {
        if (v != null && v !== existing[k]) {
          existing[k] = v;
          mutated = true;
        }
      }
      if (mutated) {
        bumpSeq(existing);
        appendLog(existing, quiet ? "hot-quiet" : "hot-refire", type);
        emitDelta(existing);
        saveSoon();
      }
      return { ok: true, id, refire: true, quiet: Boolean(quiet) };
    }
    // Not live. A done/dropped tombstone in history = a PRIOR loop on this id was
    // cleared. A delayed spool/floor replay from that same (or an older) episode
    // must stay gone; only a strictly newer terminal episode is a NEW loop.
    const histIdx = history.findIndex((h) => h.id === id);
    if (histIdx !== -1) {
      const incomingEpisodeTs = Number(episodeTs);
      const historicalEpisodeTs = Number(history[histIdx]?.hotEpisodeTs);
      const incomingEpisodeFinite =
        episodeTs != null && Number.isFinite(incomingEpisodeTs);
      const historicalEpisodeFinite =
        history[histIdx]?.hotEpisodeTs != null &&
        Number.isFinite(historicalEpisodeTs);
      if (
        incomingEpisodeFinite &&
        historicalEpisodeFinite &&
        incomingEpisodeTs <= historicalEpisodeTs
      ) {
        return {
          ok: true,
          id,
          noop: true,
          reason: "historical-episode",
        };
      }
      history.splice(histIdx, 1);
    }
    const item = normalizeItem(
      {
        id,
        source: "agent",
        lane: "hot",
        state: "open",
        title: title || "",
        body: body || "",
        deepLink: deepLink || "",
        sourceRef: ref,
        hotType: type,
        hotClear: typeCfg.clear,
        hotEpisodeTs:
          episodeTs != null && Number.isFinite(Number(episodeTs))
            ? Number(episodeTs)
            : null,
        hotSignalKey:
          typeof signalKey === "string" ? signalKey : null,
        hotSignalMtimeMs:
          signalMtimeMs != null && Number.isFinite(Number(signalMtimeMs))
            ? Number(signalMtimeMs)
            : null,
        surfaceReason: "hot",
      },
      { source: "agent", localId: terminalId },
    );
    // Spool-recovered loop (a completion/waiting that landed during a server-restart
    // down-window): it reaches every FE ONLY in the reconnect SNAPSHOT — the emitDelta
    // below fires before any client is connected at boot — so the delta-path arrival
    // pulse never runs for it. Persist this marker until the loop is disposed; the FE
    // dedupes by id@createdAt, which both prevents repeated pulses and survives a crash
    // after spool unlink but before any client receives the first snapshot.
    if (recoveredPulse) item.recoveredPulse = true;
    items.set(id, item);
    bumpSeq(item);
    appendLog(item, "hot-open", type);
    emitDelta(item);
    saveSoon();
    return { ok: true, id };
  }

  // hotSleep — the intentionally narrow terminal shortcut behind normal-mode
  // `s`: create the same stable per-terminal entity as a completion hot event,
  // but create it DIRECTLY asleep at the requested time. This is separate from
  // capture() because the generic capture surface must not be able to forge hot
  // identities, and separate from hotSignal()+sleep() because that composition
  // would emit a transient open delta (and a false hot-arrival pulse) before the
  // final asleep state. server.js validates that terminalId names a real terminal
  // and derives title; this store method owns only the atomic state transition.
  //
  // If a real hot signal won the race while the duration editor was open, sleep
  // that live entity in place and preserve its current type/clear policy. A task
  // deliberately bridged into the cool lane still owns the stable id and must not
  // be overwritten by this shortcut.
  function hotSleep({ terminalId, title, date, episodeTs } = {}) {
    if (typeof terminalId !== "string" || !terminalId) {
      return { ok: false, reason: "no-terminal" };
    }
    const d = Number(date);
    if (!Number.isFinite(d) || d <= now()) {
      return { ok: false, reason: "invalid-date" };
    }

    const id = `hot:${terminalId}`;
    const existing = items.get(id);
    if (existing) {
      if (
        existing.lane !== "hot" ||
        (existing.state !== "open" && existing.state !== "asleep")
      ) {
        return { ok: false, reason: "owned-cool", id };
      }
      const previousTitle = existing.title;
      const previousEpisodeTs = existing.hotEpisodeTs;
      const previousSignalKey = existing.hotSignalKey;
      const previousSignalMtimeMs = existing.hotSignalMtimeMs;
      if (typeof title === "string") existing.title = title;
      const incomingEpisodeTs = Number(episodeTs);
      if (
        episodeTs != null &&
        Number.isFinite(incomingEpisodeTs) &&
        (existing.hotEpisodeTs == null ||
          !Number.isFinite(Number(existing.hotEpisodeTs)) ||
        incomingEpisodeTs > Number(existing.hotEpisodeTs))
      ) {
        existing.hotEpisodeTs = incomingEpisodeTs;
        existing.hotSignalKey = null;
        existing.hotSignalMtimeMs = null;
      }
      const result = sleep(id, { date: d });
      if (result.ok === false) {
        existing.title = previousTitle;
        existing.hotEpisodeTs = previousEpisodeTs;
        existing.hotSignalKey = previousSignalKey;
        existing.hotSignalMtimeMs = previousSignalMtimeMs;
      }
      return { ...result, id };
    }

    // A prior done/drop is a tombstone for an older loop on this stable id. This
    // explicit new sleep intent begins a fresh loop, just like a new hot signal.
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].id === id) history.splice(i, 1);
    }

    const type = "completion";
    const typeCfg = hotTypeConfig(type);
    const item = normalizeItem(
      {
        id,
        source: "agent",
        lane: "hot",
        state: "asleep",
        title: typeof title === "string" ? title : "",
        sourceRef: { source: "agent", key: terminalId },
        hotType: type,
        hotClear: typeCfg.clear,
        hotEpisodeTs:
          episodeTs != null && Number.isFinite(Number(episodeTs))
            ? Number(episodeTs)
            : null,
        hotDim: false,
        surfaceReason: "hot",
      },
      { source: "agent", localId: terminalId },
    );
    item.trigger = {
      date: d,
      watermark: safeActivity(item),
      who: null,
      anchored: false,
    };
    item.stateTimes.sleptAt = now();
    items.set(id, item);
    bumpSeq(item);
    appendLog(item, "hot-sleep", `date=${d}`);
    emitDelta(item);
    saveSoon();
    return { ok: true, id, state: item.state };
  }

  // hotResume — outcome-driven hot auto-clear. The server calls this when a
  // blocked terminal shows PROVEN work evidence: a genuine resume. Gating is at
  // the call site (server noteAiWorkEvidence); here we enforce the CURRENT type's
  // clear policy, so it clears only a loop whose type is auto-on-resume RIGHT NOW
  // (waiting-for-input); a completion is a no-op. Deciding from the LIVE type
  // (cfg.hotTypes[hotType]) rather than the stored hotClear means a loop reloaded
  // from disk with a stale sticky field still clears per its current type — which
  // heals the 2026-07-11 stuck-⌨ loop on the first resume after restart.
  //
  // OPEN loops only (2026-10-08, "only the user ends a sleep"): a SLEPT hot loop
  // (lane still "hot", state "asleep") is the user's deliberate deferral, and no
  // incidental outcome evidence ends it — it returns on its date (or a newer
  // typed episode, or their wake), and only then can a resume clear it. This
  // reverses the 2026-07-28 rule that let a resume clear a slept loop. The
  // `lane === "hot"` gate still keeps a loop the user bridged to the COOL lane
  // (pick/wait/park — same `hot:` id, lane flipped) away from any terminal resume.
  // A loop its date or the user's wake reopened answers to reopenHot's stored
  // policy (manual until a new typed signal re-arms it), and resume evidence
  // timed at or before that reopen (a spool replayed after boot's first sweep,
  // a late delivery) happened while it slept, so it is a no-op.
  function hotResume(
    terminalId,
    episodeTs = null,
    signalKey = null,
    signalMtimeMs = null,
  ) {
    if (terminalId == null) return { ok: true, noop: true };
    const item = items.get(`hot:${terminalId}`);
    if (!item || item.lane !== "hot" || item.state !== "open") {
      return { ok: true, noop: true };
    }
    const reopenAt = reopenedFromSleepAt(item);
    const clearPolicy =
      reopenAt != null ? item.hotClear : (hotTypeConfig(item.hotType)?.clear ?? item.hotClear);
    if (clearPolicy !== "auto-on-resume") return { ok: true, noop: true, reason: "no-auto-clear" };
    const evidenceAt = finiteOrNull(signalMtimeMs) ?? finiteOrNull(episodeTs);
    if (reopenAt != null && evidenceAt != null && evidenceAt <= reopenAt) {
      return { ok: true, noop: true, reason: "before-reopen" };
    }
    const incomingEpisodeTs = Number(episodeTs);
    const itemEpisodeTs = Number(item.hotEpisodeTs);
    if (
      episodeTs != null &&
      Number.isFinite(incomingEpisodeTs) &&
      item.hotEpisodeTs != null &&
      Number.isFinite(itemEpisodeTs) &&
      incomingEpisodeTs < itemEpisodeTs
    ) {
      // A delayed running WAL from an older background phase must not clear a
      // newer waiting-for-input episode on the same provider invocation.
      return { ok: true, noop: true, reason: "stale-episode" };
    }
    if (episodeTs != null && Number.isFinite(incomingEpisodeTs)) {
      item.hotEpisodeTs = incomingEpisodeTs;
      item.hotSignalKey = typeof signalKey === "string" ? signalKey : null;
      const incomingSignalMtimeMs = Number(signalMtimeMs);
      item.hotSignalMtimeMs = Number.isFinite(incomingSignalMtimeMs)
        ? incomingSignalMtimeMs
        : null;
    }
    item.state = "done";
    item.stateTimes.doneAt = now();
    bumpSeq(item);
    appendLog(item, "hot-auto-clear", "resume");
    evictToHistory(item);
    saveSoon();
    return { ok: true, cleared: true };
  }

  // hotInput — a semantic non-empty line was SUBMITTED to this terminal. This is
  // explicit user disposition, not inferred outcome evidence: answering a waiting
  // prompt or starting the next turn after reviewing a completion closes the
  // current loop immediately (matching the pre-WAKE agent notification behavior).
  // observeAiInput owns the semantic filter, including the narrow TUI-history case
  // where a plain Up+Enter recalls non-empty text without replaying its bytes to the
  // server; that inferred path fences the exact open completion before calling us.
  // Draft keystrokes, truly empty Enter, bare navigation, mouse/focus reports, and
  // terminal protocol replies never reach this method.
  //
  // OPEN loops only (2026-10-08, "only the user ends a sleep"): a SLEPT hot loop
  // is never cleared by a submitted line — not a typed command, an agent submit,
  // claude-submit, a Cursor submit, or a spool replay. This replaces the
  // 2026-07-28 rule (a submitted line cleared any slept loop): typing in that
  // terminal is not the deliberate end of a sleep the user set as a reminder. The
  // sleep no longer watermark-wakes on their typing either (evaluateReturn ignores
  // a hot sleep's watermark), so it returns on its date; once it is OPEN again,
  // their next line clears it as before. The `lane === "hot"` gate still leaves a
  // loop the user moved into the COOL lane (pick/wait/park) untouched.
  //
  // `submittedAtMs` (optional) is the raw time of a hook-reported submit that may
  // arrive late (a write-ahead record redelivered after a restart). A loop born
  // after that submit is a newer episode the submit cannot have disposed of, so it
  // stays; the boundary is the loop's raw signal time, else its episode token.
  // A loop its date or the user's wake reopened at or after that submit stays too:
  // the line was typed while it slept (a spool replayed after boot's first sweep
  // reopened it, or a claude-submit whose hook landed just after the date).
  function hotInput(terminalId, { submittedAtMs } = {}) {
    if (terminalId == null) return { ok: true, noop: true };
    const item = items.get(`hot:${terminalId}`);
    if (!item || item.lane !== "hot" || item.state !== "open") {
      return { ok: true, noop: true };
    }
    const submitAt = Number(submittedAtMs);
    if (submittedAtMs != null && Number.isFinite(submitAt)) {
      const signalMtimeMs = Number(item.hotSignalMtimeMs);
      const episodeTs = Number(item.hotEpisodeTs);
      const boundary =
        item.hotSignalMtimeMs != null && Number.isFinite(signalMtimeMs)
          ? signalMtimeMs
          : item.hotEpisodeTs != null && Number.isFinite(episodeTs)
            ? episodeTs
            : null;
      if (boundary != null && boundary > submitAt) {
        return { ok: true, noop: true, reason: "newer-episode" };
      }
      const reopenAt = reopenedFromSleepAt(item);
      if (reopenAt != null && reopenAt >= submitAt) {
        return { ok: true, noop: true, reason: "before-reopen" };
      }
    }
    item.state = "done";
    item.stateTimes.doneAt = now();
    bumpSeq(item);
    appendLog(item, "hot-auto-clear", "input");
    evictToHistory(item);
    saveSoon();
    return { ok: true, cleared: true };
  }

  // hotTerminalGone — the terminal ceased to exist (closed / removed from the
  // registry). An open hot loop clears. An explicitly-slept hot loop keeps its
  // guaranteed return but cools: reopening it hot would create a dead terminal
  // row, while deleting it would lose an obligation the user deliberately deferred.
  // Items already bridged to cool remain untouched.
  function hotTerminalGone(terminalId) {
    if (terminalId == null) return { ok: true, noop: true };
    const item = items.get(`hot:${terminalId}`);
    if (!item || item.lane !== "hot") return { ok: true, noop: true };
    if (item.state === "asleep") {
      leaveHotLane(item);
      bumpSeq(item);
      appendLog(item, "hot-terminal-gone", "cooled-sleep");
      emitDelta(item);
      saveSoon();
      return { ok: true, cooled: true };
    }
    if (item.state !== "open") return { ok: true, noop: true };
    item.state = "done";
    item.stateTimes.doneAt = now();
    bumpSeq(item);
    appendLog(item, "hot-terminal-gone", String(terminalId));
    evictToHistory(item);
    saveSoon();
    return { ok: true, cleared: true };
  }

  // hotRetitle — re-label a live loop in place. The title is a SNAPSHOT taken when
  // the event fired (hotSignal writes it once and only rewrites on a re-fire), so a
  // loop outlives the naming it was born with: rename the workspace or the terminal
  // window and the row still advertises the old one — and since the label is what
  // tells two agents in the same workspace apart, a stale one sends the user to
  // the wrong terminal. Deliberately NOT a hotSignal re-fire: this is bookkeeping,
  // not a new event, so it must not re-brighten (hotDim), change hotType/hotClear,
  // or move the loop's position. Idempotent, and confined to an open or sleeping
  // hot item — a loop bridged into the cool lane is the user's own obligation.
  function hotRetitle(terminalId, title) {
    if (terminalId == null || typeof title !== "string" || !title) {
      return { ok: true, noop: true };
    }
    const item = items.get(`hot:${terminalId}`);
    if (
      !item ||
      item.lane !== "hot" ||
      (item.state !== "open" && item.state !== "asleep")
    ) {
      return { ok: true, noop: true };
    }
    if (item.title === title) return { ok: true, noop: true };
    item.title = title;
    bumpSeq(item);
    appendLog(item, "hot-retitle", title);
    emitDelta(item);
    saveSoon();
    return { ok: true, retitled: true };
  }

  // touchHot — dim-on-visit (design: touched items dim IN PLACE so fresh ones stand
  // out). FE-driven. NEVER reorders, NEVER clears — engaging is not closing the
  // loop. Idempotent (a second touch is a no-op).
  function touchHot(id) {
    const item = items.get(id);
    if (!item || item.state !== "open" || item.hotDim) return { ok: true, noop: true };
    item.hotDim = true;
    bumpSeq(item);
    appendLog(item, "hot-touch", "");
    emitDelta(item);
    saveSoon();
    return { ok: true };
  }

  // ------------------------------------------------------------------------
  // Queries
  // ------------------------------------------------------------------------
  // The tray, ordered by AGE AS POSITION (inv 5): oldest surfaced rises to the
  // top, new arrivals append; seq breaks ties deterministically. No overdue count,
  // no "N days late" — position is the only pressure this surface exerts.
  function trayOrdered() {
    return [...items.values()]
      .filter((e) => e.state === "tray")
      .sort((a, b) => (a.stateTimes.surfacedAt || 0) - (b.stateTimes.surfacedAt || 0) || a.seq - b.seq);
  }

  function todayOrdered() {
    return [...items.values()]
      .filter((e) => e.state === "today")
      .sort((a, b) => (a.stateTimes.surfacedAt || 0) - (b.stateTimes.surfacedAt || 0) || a.seq - b.seq);
  }

  // The hot lane: oldest-open at TOP (design: position anchored to when the loop
  // OPENED — createdAt — stable; the longest-neglected loop nags by LOCATION, not a
  // red count; the only repositioning is a cleared item letting the rest slide up).
  // createdAt survives a re-fire-in-place AND a restart, so the anchor never moves.
  function hotOrdered() {
    return [...items.values()]
      .filter((e) => e.state === "open")
      // Tiebreak on the IMMUTABLE id, NOT seq: seq is bumped by re-fire/touch, so a
      // seq tiebreak would MOVE a loop under the user when two opened in the same ms
      // (position must be stable — the whole point of oldest-top anchoring).
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  // The subscription registry (design §Ingestion): the deduped (source, key,
  // watermark) watch set the manager wants kept warm, PINNED BY ITEM EXISTENCE —
  // only DORMANT items with a sourceRef are watching (an awake item is already
  // surfaced; a done/dropped-sourceless item is gone). Deduped across items (ten
  // tasks about one thread = one watch); the watermark is the MIN across items
  // (the earliest activity any watcher cares about) so an on-demand warmer knows
  // how far back to keep the ref alive. This is the seam a Slack thread-un-ager
  // (keep a WAKE-referenced thread past the widget's TTL) will consume — that
  // egress-side warming is a documented follow-on; the query is complete here.
  function subscriptions() {
    const byRef = new Map();
    for (const item of items.values()) {
      const ref = canonicalTaskSourceRef(item.sourceRef);
      const k = taskSourceRefKey(ref);
      if (!ref || !k) continue;
      if (!DORMANT_STATES.has(item.state)) continue;
      const wm = item.trigger?.watermark;
      const prev = byRef.get(k);
      if (!prev) {
        byRef.set(k, { source: ref.source, key: ref.key, watermark: wm ?? null, count: 1 });
      } else {
        prev.count += 1;
        if (wm != null && (prev.watermark == null || wm < prev.watermark)) prev.watermark = wm;
      }
    }
    return [...byRef.values()];
  }

  // Invariant self-check — a probe/dev hook. Returns the list of violations (empty
  // = healthy). The load-bearing one: no dormant TIMER state may hold a null/NaN
  // trigger.date (inv 1/B1/M1). dropped is exempt (it holds a watermark, no timer).
  function assertInvariants() {
    const violations = [];
    for (const item of items.values()) {
      if (item.state === "asleep" || item.state === "waiting" || item.state === "parked") {
        const d = item.trigger?.date;
        if (d == null || !Number.isFinite(Number(d))) {
          violations.push({ id: item.id, state: item.state, problem: "dormant timer state with non-finite trigger.date" });
        }
      }
      // An open hot loop must carry a surfaced type and — load-bearing — hold NO
      // timer. Its sole dormant form is an explicit sleep with a finite return.
      if (item.state === "open") {
        if (item.lane !== "hot") violations.push({ id: item.id, problem: "open item not in hot lane" });
        if (!hotTypeConfig(item.hotType)) violations.push({ id: item.id, problem: `open item invalid hotType ${item.hotType}` });
        if (item.trigger?.date != null) violations.push({ id: item.id, problem: "hot (open) item holds a timer date" });
      }
      if (item.lane === "hot") {
        if (item.state !== "open" && item.state !== "asleep") {
          violations.push({ id: item.id, state: item.state, problem: "hot lane with invalid state" });
        }
        if (!hotTypeConfig(item.hotType)) {
          violations.push({ id: item.id, problem: `hot item invalid hotType ${item.hotType}` });
        }
        if (
          item.source !== "agent" ||
          item.sourceRef?.source !== "agent" ||
          typeof item.sourceRef?.key !== "string" ||
          !item.sourceRef.key ||
          item.id !== `hot:${item.sourceRef?.key}`
        ) {
          violations.push({ id: item.id, problem: "hot item has invalid terminal identity" });
        }
      }
      if (!VALID_STATES.has(item.state)) violations.push({ id: item.id, problem: `invalid state ${item.state}` });
    }
    return violations;
  }

  // ------------------------------------------------------------------------
  // Connections (one WS per tab). server.js wires the transport; we own the
  // protocol (hello -> snapshot -> seq-ordered deltas) + keepalive bookkeeping.
  // Boot/reconnect is SILENT: the snapshot carries current state, deltas alert.
  // ------------------------------------------------------------------------
  function attachConnection({ send }) {
    const conn = channel.attach({ send });
    safeSend(conn, { type: "ready", seq: globalSeq, ...(bootId ? { bootId } : {}) });
    return conn;
  }

  function detachConnection(conn) {
    channel.detach(conn);
  }

  function snapshot() {
    // All live items (tray/today/asleep/waiting/parked/dropped). The FE decides
    // visibility — the tray shows only surfaced rows; the ledger shows dormant
    // ones. Dropped-with-ref items ride along so the FE can render/search them.
    return { type: "snapshot", baseSeq: globalSeq, tasks: [...items.values()] };
  }

  function handleConnectionMessage(conn, raw) {
    channel.handleConnectionMessage(conn, raw);
  }

  // ------------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------------
  function start() {
    if (started) return;
    started = true;
    // The first sweep returns whatever came due while the server was down: cool
    // work to the tray, hot sleeps to hot. Its onWake calls fire before any tab
    // reconnects; the server's boot policy defers those wake alerts to its
    // notification floor (a quiet window), so this store stays policy-free.
    sweep();
    cancelSweep = every("tasks.sweep", cfg.sweepMs, sweep);
    cancelHeartbeat = every("tasks.heartbeat", cfg.heartbeatMs, () => {
      for (const conn of connections.values()) safeSend(conn, { type: "heartbeat", seq: globalSeq, t: now() });
    });
  }

  function shutdown() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    saveNow();
    // Cancelled here too (a no-op once stopAll() cleared them): `started` resets
    // below, and a later start() would find both names still registered.
    cancelSweep?.();
    cancelSweep = null;
    cancelHeartbeat?.();
    cancelHeartbeat = null;
    for (const conn of connections.values()) {
      try {
        conn.send({ type: "shutdown", ...(bootId ? { bootId } : {}) });
      } catch {
        /* ignore */
      }
    }
    connections.clear();
    started = false;
  }

  // load persisted state immediately (silent — no surfacing, no deltas)
  restore();

  return {
    // lifecycle
    start,
    shutdown,
    restore,
    // true while a newer version's file is served unwritten (its list may be
    // empty or partial: never evidence that a task is gone)
    isReadOnly: () => readOnlyNewer,
    // ingest / capture
    capture,
    watch,
    unwatch,
    flush,
    ingest,
    // command verbs (the user's keystrokes)
    pick,
    wake,
    sleep,
    wait,
    park,
    nudge,
    done,
    drop,
    confirmResolution,
    dismissResolution,
    // wake notifications (server bookkeeping: the alert for episode `at` is done)
    markWakeNotified,
    // hot lane (server-driven typed events/input + narrow terminal commands)
    hotSignal,
    hotSleep,
    hotResume,
    hotInput,
    hotTerminalGone,
    hotRetitle,
    touchHot,
    // connections (server.js wires the WS transport to these)
    attachConnection,
    detachConnection,
    handleConnectionMessage,
    snapshot,
    // engine (also exported standalone for direct probing)
    evaluateReturn,
    // sweep is exposed so a transport/test can force a tick
    sweep,
    // queries / introspection
    trayOrdered,
    todayOrdered,
    hotOrdered,
    list: (filter) => {
      const all = [...items.values()];
      if (!filter) return all;
      return all.filter((e) =>
        Object.entries(filter).every(([k, v]) => (Array.isArray(v) ? v.includes(e[k]) : e[k] === v)),
      );
    },
    get: (id) => items.get(id) || null,
    historyList: () => [...history],
    subscriptions,
    assertInvariants,
    stats: () => ({
      items: items.size,
      history: history.length,
      connections: connections.size,
      globalSeq,
      byState: [...items.values()].reduce((acc, e) => {
        acc[e.state] = (acc[e.state] || 0) + 1;
        return acc;
      }, {}),
    }),
    // testing seam
    _sweep: sweep,
  };
}
