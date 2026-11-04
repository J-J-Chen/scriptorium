// The activity harness (phase 5 increment 5.7a): the REAL createAgentActivity
// (agent-activity.js) wired to fakes — a registry of in-memory sessions, a host
// that writes nothing, empty recovery and done-confirmation seams, a notification
// store that records what an alert would see — and the REAL task store on the
// caller's temp dir. Extracted from probe-agent-activity-waiting, which drives
// every case through it; sample() and frames given as lines or a whole view are
// for a probe that replays captured screens (5.7a's TUI corpus).
//
// Each session's mirror is a fake: its readViewport serves `session.frame`, a
// name in the caller's `frames` table (viewport lines, or a whole view) or the
// lines/view themselves, and a sample goes through the same
// observeAgentActivity → runAgentScreenSample path the server uses (the kind's
// adapter screenState, then applyAgentScreenVerdict).
//
// Import order: config.js reads the state dir and env files (STATE_DIR /
// ENV_FILES, either prefix) at module evaluation, and agent-activity.js
// (config.js) and terminal-screen.js (config/env.js) load it. So this module
// imports no server module: the caller calls isolatedStateDir() first, then
// imports what it renders frames with, and createActivityHarness imports the
// machine and the task store dynamically, after both (and refuses a state dir
// config.js did not load with). The waiting probe keeps its order (env, then
// terminal-screen.js) exactly.
// No server boot, no network; the caller removes its temp dir before finish().

import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { sleep } from "../../scripts/probe-lib.mjs";

// A fresh temp state dir, and config.js pointed at it and at no env file, so a
// checkout's .env.local can never reach the probe. Both spellings: config.js
// reads the canonical SCRIPTORIUM_ one first, so a shell's export of it would
// otherwise win. Call before importing any server module.
export function isolatedStateDir(prefix) {
  const tmp = fsSync.mkdtempSync(path.join(os.tmpdir(), prefix));
  const envFiles = path.join(tmp, "no.env");
  for (const spelling of ["SCRIPTORIUM_", "REPORT_VIEWER_"]) {
    process.env[`${spelling}STATE_DIR`] = tmp;
    process.env[`${spelling}ENV_FILES`] = envFiles;
  }
  return tmp;
}

// Positive outcomes are POLLED (a loaded machine only makes them slower, never
// flaky): true once `pred` holds, else its last answer after `timeoutMs`.
export async function until(pred, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await sleep(10);
  return pred();
}

// The machine's timings with no live default the harness can lean on: the
// post-signal fence, the sample throttle and the footer window. The prompt-gone
// span and late-signal window default to the live tuning when left out.
const REQUIRED_CONSTANTS = ["AI_SIGNAL_FENCE_MS", "SCREEN_SAMPLE_THROTTLE_MS", "SCREEN_FOOTER_ROWS"];
// The rest stay out of a probe's way: no settle or fallback timer fires inside
// one, cards ingest at once.
const FIXED_CONSTANTS = Object.freeze({
  AI_FINISH_QUIET_MS: 60_000,
  AI_FINISH_FALLBACK_MS: 120_000,
  AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0,
  HOT_LANE_FLOOR_MAX_AGE_MS: 900_000,
  AI_HISTORY_RECALL_MS: 1000,
});

// Enough of the notification store to see what an alert would see: an ingest
// "advances" (toast + OS push) only with a strictly newer activity ts. `cards`
// logs every op in order; `cardEntities` holds each card's current state.
function createCardRecorder() {
  const cards = [];
  const cardEntities = new Map();
  const notificationStore = {
    ingest: (source, partials) =>
      partials.forEach((p) => {
        const id = `${source}:${p.localId}`;
        const existing = cardEntities.get(id);
        const advanced = !existing || Number(p.ts) > existing.ts;
        cardEntities.set(id, {
          id,
          type: p.type,
          ts: advanced ? Number(p.ts) : existing.ts,
          state: advanced ? "unread" : existing.state,
        });
        cards.push({ op: "ingest", id, type: p.type, advanced });
      }),
    resolve: (id, reason) => {
      cards.push({ op: "resolve", id, reason });
      const entity = cardEntities.get(id);
      if (entity) entity.state = "resolved";
    },
    get: (id) => cardEntities.get(id) || null,
  };
  return { cards, cardEntities, notificationStore };
}

const noop = () => {};
// The registry, host, recovery and done-confirmation seams: nothing persists,
// broadcasts or recovers, and a cleared pending completion just clears.
function fakeSeams(tmp, terminals) {
  return {
    registry: { terminals, saveTerminalRegistry: noop, readTerminalRegistry: () => [] },
    host: {
      sessionSocketPath: () => path.join(tmp, "none.sock"),
      broadcastTerminalMessage: noop,
      normalizeTerminalOutput: (d) => d,
      waitForAgentBootReconcile: async () => {},
    },
    recovery: {},
    doneConfirmation: {
      clearPendingAgentDone: (s) => { s.aiPendingDone = null; s.aiPendingDoneMode = null; },
      commitPendingAgentDone: noop,
      rearmStaleBackgroundFallback: noop,
      rearmCursorTurnSettle: noop,
      resumePersistedAgentDoneConfirmation: noop,
    },
  };
}

// The harness on `tmp` (the dir isolatedStateDir made, and the one config.js
// loaded with; any other is refused, so the machine never reads a live state
// dir). `constants` are the machine's
// (agent-activity.js names) over FIXED_CONSTANTS, REQUIRED_CONSTANTS included.
// `frames` names screens (viewport lines or a whole view); `initialFrame` is
// what a new session's screen shows before its first show() (default: blank).
export async function createActivityHarness({ tmp, constants, frames = {}, initialFrame = [], idPrefix = "probe-activity" }) {
  if (!tmp || process.env.REPORT_VIEWER_STATE_DIR !== tmp) {
    throw new Error("activity-harness: call isolatedStateDir() first and pass its dir as tmp");
  }
  const missing = REQUIRED_CONSTANTS.filter((name) => !Number.isFinite(constants?.[name]));
  if (missing.length) throw new Error(`activity-harness: constants lack ${missing.join(", ")}`);
  // The env is not enough: config.js fixed STATE_DIR (and the signal spool under
  // it) when it first loaded, so a server module imported before
  // isolatedStateDir(), or a second isolatedStateDir() in one process, leaves
  // the machine on another dir whatever the env says now.
  const { STATE_DIR } = await import("../../config.js");
  if (STATE_DIR !== path.resolve(tmp)) {
    throw new Error(`activity-harness: config.js loaded with STATE_DIR ${STATE_DIR}, not ${tmp}: call isolatedStateDir() before importing any server module`);
  }
  const merged = { ...FIXED_CONSTANTS, ...constants };
  const { createAgentActivity } = await import("../../agent-activity.js");
  const { createTaskStore } = await import("../../task-store.js");

  const terminals = new Map();
  const taskStore = createTaskStore({
    stateDir: path.join(tmp, "tasks"),
    config: { saveDebounceMs: 5 },
    logger: { log() {}, warn() {}, error() {} },
  });
  const { cards, cardEntities, notificationStore } = createCardRecorder();
  const activity = createAgentActivity({
    ...fakeSeams(tmp, terminals),
    constants: merged,
    isShuttingDown: () => true, // keeps updateSleepInhibitor from spawning caffeinate
    taskStore,
    notificationStore,
    workspaceStore: null,
  });

  // A frame name, viewport lines or a whole view → what readViewport resolves.
  const viewOf = (frame) => {
    const shown = typeof frame === "string" ? frames[frame] : frame;
    return shown && !Array.isArray(shown) ? shown : { lines: shown };
  };
  const readFrame = (session) => async () => viewOf(session.frame);

  let seq = 0;
  function newSession(state = "idle", kind = "claude") {
    seq += 1;
    const id = `${idPrefix}-${seq}`;
    const session = {
      id,
      cwd: tmp,
      activity: { state },
      aiSession: {
        command: kind === "claude" ? "claude --dangerously-skip-permissions" : kind,
        kind,
      },
      frame: initialFrame,
    };
    // The mirror the sampler reads: always the LAST frame shown.
    session.screen = { broken: false, disposed: false, readViewport: readFrame(session) };
    terminals.set(id, session);
    return session;
  }
  // New output with `frame` now on screen → one throttled screen sample, given
  // a fixed window to land.
  async function show(session, frame) {
    session.frame = frame;
    activity.observeAgentActivity(session, "\x1b[0m");
    await sleep(merged.SCREEN_SAMPLE_THROTTLE_MS + 30);
  }
  // The same, awaited until the sample (and any it coalesced) has landed: true
  // when it did within `timeoutMs`. For a probe that asserts every sample.
  async function sample(session, frame, timeoutMs = 3000) {
    session.frame = frame;
    activity.observeAgentActivity(session, "\x1b[0m");
    return until(() => !session.screenSampleTimer && !session.screenSampling, timeoutMs);
  }
  // The NEXT screen read waits (parked behind a viewer's first replay, item 10b)
  // and returns `frame`, the screen as of when it began. Returns the release:
  // it lands the read and puts reads back on `session.frame`; it reports whether
  // a read was actually waiting.
  function parkedRead(session, frame) {
    let release = null;
    session.screen.readViewport = () =>
      new Promise((resolve) => {
        release = () => resolve(viewOf(frame));
      });
    return () => {
      session.screen.readViewport = readFrame(session);
      if (!release) return false;
      release();
      return true;
    };
  }

  const hotItem = (session) => taskStore.get(`hot:${session.id}`);
  const cardOps = (session) => cards.filter((c) => c.id === `agent:${session.id}`);
  return {
    activity,
    taskStore,
    terminals,
    cards,
    cardEntities,
    constants: merged,
    newSession,
    show,
    sample,
    parkedRead,
    state: (session) => session.activity.state,
    // Time passing since the last hook: move it out of the post-signal fence.
    ageSignal: (session) => { session.aiSignalAt = Date.now() - 10 * merged.AI_SIGNAL_FENCE_MS; },
    // Claude's Notification(permission_prompt) through the /signal route.
    notification: (session) => activity.applyAgentSignal(session, "waiting", { waitOrigin: "prompt" }),
    hotItem,
    hotOpen: (session) => {
      const item = hotItem(session);
      return Boolean(item && item.hotType === "waiting-for-input" && item.state === "open");
    },
    hotCleared: (session) => {
      const item = hotItem(session);
      return !item || item.state === "done";
    },
    cardOps,
    lastCardOp: (session) => cardOps(session).at(-1),
    cardMark: (session) => cardOps(session).length,
    // No resolve since `mark`: the wait never ended, not even for a moment (a
    // premature clear that a later prompt sample re-opens would pass a
    // final-state check alone).
    neverResolvedSince: (session, mark) => !cardOps(session).slice(mark).some((c) => c.op === "resolve"),
    // Every session's timers cleared and the session closed: no timer outlives
    // the probe's last check.
    dispose() {
      for (const session of terminals.values()) {
        activity.clearAiFinishTimer(session);
        if (session.aiPromptGoneTimer) clearTimeout(session.aiPromptGoneTimer);
        session.closed = true;
      }
    },
  };
}
