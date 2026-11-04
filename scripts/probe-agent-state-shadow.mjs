// Unit probe for the hooks-first agent state (phase 4 increment 4.26,
// agent-activity.js "Hooks-first agent state"): one fictional script of agent
// turns run three times, once per agents.stateMode, each through the REAL
// createAgentActivity and createDoneConfirmation wired as server.js wires them
// (fake registry, host, task store and notification store). The script makes
// the calls the /signal route makes (noteAgentHook with agentHookRecord's
// record, then the route's own dispatch) and screen samples through
// observeAgentActivity, the server's path.
//   (a) legacy and shadow: every consumer (WS state frames, card ingest and
//       resolve, hot-lane ops, onAgentActivity/onReviewActivity, registry
//       saves) sees the same calls in the same order, wall-clock values
//       normalised to ordinal tokens; shadow never logs an error;
//   (b) shadow: the keys each scenario counts, the disagreements that end
//       inside the grace (transient, never counted), a running episode the
//       user's Enter started counting fromHooks once its claude-submit lands,
//       a record from before an in-TUI /clear deciding nothing, and legacy
//       keeping none of the shadow's fields;
//   (c) hooks: masked states hold (a busy repaint after a Stop, a Claude
//       dialog while a hook holds running), the 2026-10-05 incident's
//       prompt-gone exit still runs, a Codex approval is fyi with no hot item,
//       a default done commits on a busy screen for Claude while Codex and
//       Cursor keep their veto, a parked confirmation read holds every Stop,
//       and a turn no hook reports (a Cursor auto-turn, a Codex queued
//       prompt) runs as in legacy;
//   (d) a review terminal: no hook record, no episode, no key, and the same
//       consumer calls in all three modes.
// Timings scaled down (live: fence 2500ms, prompt-gone span 1000ms, grace
// 10s; here fence 40, span 150, grace 250, Cursor settle 250). The three
// modes run concurrently on their own rigs; no server boot, no network; the
// temp dir is removed before finish().

import fs from "node:fs";
import path from "node:path";
import { check as probeCheck, finish, tmpDir } from "./probe-lib.mjs";

// probe-lib's check, counting failures: the console captured during the runs
// is printed only when one fails.
let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures += 1;
  probeCheck(name, ok, detail);
}

const tmp = tmpDir("probe-agent-state");
// config.js reads these at module evaluation: point it at the temp dir and at
// no env file, so a checkout's .env.local can never reach this probe.
process.env.REPORT_VIEWER_STATE_DIR = tmp;
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");

const { SCREEN_STATE_ENABLED } = await import("../terminal-screen.js");
const { createAgentActivity } = await import("../agent-activity.js");
const { createDoneConfirmation } = await import("../agent-done-confirmation.js");
const { createAgentStateShadowStore } = await import("../agent-adapter-state.js");
const { agentHookRecord } = await import("../agent-activity-lib.js");

function done(label) {
  fs.rmSync(tmp, { recursive: true, force: true });
  finish(label);
}

if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing; skipping)");
  done("probe-agent-state-shadow");
}

const FENCE_MS = 40;
const THROTTLE_MS = 10;
const SPAN_MS = 150;
const LATE_SIGNAL_MS = 300;
const GRACE_MS = 250;
const CURSOR_SETTLE_MS = 250;
const PAST_GRACE_MS = GRACE_MS + 150;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function until(pred, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await sleep(5);
  return pred();
}

// --- frames (the same rows for every CLI: the footer grammar is shared) -------
const RULE = "─".repeat(60);
const BOX = [RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on (shift+tab to cycle)", "  ? for shortcuts"];
const FRAMES = {
  busy: ["⏺ Reading the fixture.", "", "✻ Thinking… (esc to interrupt)", ...BOX],
  idle: ["⏺ Summarized the fixture.", "", ...BOX],
  dialog: ["⏺ Running the fixture check.", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel · Tab to amend"],
  interrupted: ["⏺ Reading the fixture.", "  ⎿  Interrupted · What should Claude do instead?", ...BOX],
  // A root parked on its own child work (agentFooterParked): busy, background.
  parkedWorkflow: ["⏺ Started the fixture workflow.", "", "✻ Waiting for 1 dynamic workflow to finish", ...BOX],
  parkedAgents: ["⏺ Started the fixture agents.", "", "✻ Waiting for 2 background agents to finish", ...BOX],
};

// --- the rig: what server.js wires, with recording fakes ----------------------
function build(mode) {
  const terminals = new Map();
  const log = [];
  // Every consumer call, deep-copied as it was made.
  const note = (...entry) => log.push(JSON.parse(JSON.stringify(entry)));
  const marks = new Map();
  const hot = new Map();
  const cards = new Map();
  const registry = { terminals, saveTerminalRegistry: () => note("save"), readTerminalRegistry: () => [] };
  const taskStore = {
    get: (id) => hot.get(id) || null,
    hotSignal: (payload) => {
      note("hotSignal", payload);
      hot.set(`hot:${payload.terminalId}`, { lane: "hot", hotType: payload.type, state: "open", hotEpisodeTs: payload.episodeTs });
      return { ok: true };
    },
    flush: () => ({ ok: true }),
    hotResume: (terminalId, ...args) => {
      note("hotResume", terminalId, ...args);
      const item = hot.get(`hot:${terminalId}`);
      if (item?.hotType !== "waiting-for-input" || item.state !== "open") return { ok: true, noop: true };
      item.state = "done";
      return { ok: true, cleared: true };
    },
    hotInput: (terminalId, options) => {
      note("hotInput", terminalId, options);
      return { ok: true, noop: true };
    },
    hotTerminalGone: (terminalId) => {
      note("hotTerminalGone", terminalId);
      return { ok: true, noop: true };
    },
  };
  const notificationStore = {
    ingest: (source, partials) => {
      note("ingest", source, partials);
      for (const partial of partials) cards.set(`${source}:${partial.localId}`, { ...partial, state: "unread" });
    },
    resolve: (id, reason) => {
      note("resolve", id, reason);
      const card = cards.get(id);
      if (card) card.state = "resolved";
    },
    get: (id) => cards.get(id) || null,
  };
  const constants = {
    AI_SIGNAL_FENCE_MS: FENCE_MS,
    AI_FINISH_QUIET_MS: 60_000,
    AI_FINISH_FALLBACK_MS: 120_000,
    CURSOR_TURN_SETTLE_MS: CURSOR_SETTLE_MS,
    CLAUDE_STALE_STOP_PROVIDER_SKEW_MS: 2500,
    AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0,
    SCREEN_FOOTER_ROWS: 12,
    SCREEN_SAMPLE_THROTTLE_MS: THROTTLE_MS,
    HOT_LANE_FLOOR_MAX_AGE_MS: 900_000,
    AI_HISTORY_RECALL_MS: 1000,
    AI_PROMPT_GONE_MIN_SPAN_MS: SPAN_MS,
    AI_PROMPT_LATE_SIGNAL_MS: LATE_SIGNAL_MS,
  };
  const doneConfirmation = createDoneConfirmation({ registry, constants, taskStore, screenStateEnabled: SCREEN_STATE_ENABLED });
  // server.js's store: memory only here, counting only in shadow mode.
  const store = createAgentStateShadowStore({ file: null, recording: mode === "shadow" });
  const activity = createAgentActivity({
    registry,
    host: {
      sessionSocketPath: () => path.join(tmp, "none.sock"),
      broadcastTerminalMessage: (session, message) => note("ws", session.id, message),
      normalizeTerminalOutput: (d) => d,
      waitForAgentBootReconcile: async () => {},
    },
    recovery: {},
    doneConfirmation,
    constants,
    isShuttingDown: () => true, // never a caffeinate
    taskStore,
    notificationStore,
    workspaceStore: null,
    isReviewTerminal: (session) => session.review === true,
    onReviewActivity: (session, state, previousState) => note("review", session.id, state, previousState),
    onAgentActivity: (session, state, previousState, options) => note("activity", session.id, state, previousState, options),
    sleepInhibitor: { mode: "off" },
    stateMode: mode,
    shadowStore: store,
    shadowGraceMs: GRACE_MS,
  });
  doneConfirmation.setActivity(activity);
  doneConfirmation.setRecovery({});

  let seq = 0;
  function session(kind, { review = false } = {}) {
    seq += 1;
    const s = {
      id: `term-fixture-${seq}`,
      cwd: tmp,
      activity: { state: "idle" },
      aiSession: { command: kind, kind },
      agentLifecycleGeneration: 1,
      aiInputBuffer: "",
      frame: "idle",
      reads: 0,
    };
    if (review) s.review = true;
    // The mirror the sampler (and the done confirmation) reads: the LAST frame shown.
    s.screen = {
      broken: false,
      disposed: false,
      readViewport: async () => {
        s.reads += 1;
        return { lines: FRAMES[s.frame] };
      },
    };
    terminals.set(s.id, s);
    return s;
  }
  // Output with `frame` on screen: one throttled sample, run to its end.
  async function show(s, frame) {
    s.frame = frame;
    s.aiSignalAt = Date.now() - 10 * FENCE_MS; // outside the post-signal fence
    const before = s.reads;
    activity.observeAgentActivity(s, "\x1b[0m");
    await until(() => s.reads > before && !s.screenSampling && !s.screenSampleTimer);
    await tick();
  }
  // The /signal route: the hook's record first (stamped with its time), then
  // the dispatch the route makes for it.
  const hook = (s, type, options) => activity.noteAgentHook(s, agentHookRecord(type, options), Date.now());
  async function submit(s, { consumeEnter = false } = {}) {
    // An accepted claude-submit / cursor-submit. `consumeEnter`: the viewer
    // Enter that vouched for it (the route consumes it before it returns).
    hook(s, `${s.aiSession.kind}-submit`, { accepted: true });
    activity.markAiWorkStarted(s, { source: "input" });
    activity.scheduleAiWorkFinished(s);
    if (consumeEnter) activity.consumeClaudeSubmitEnter(s.aiSubmitEnters?.at(-1));
    await tick();
  }
  async function questionStop(s) {
    // A root Stop whose last message asks the user something: waiting/message.
    hook(s, "waiting", { waitOrigin: "message" });
    activity.applyAgentSignal(s, "waiting", { waitOrigin: "message" });
    await tick();
  }
  async function notification(s) {
    // Claude's Notification(permission_prompt): the final dispatch's waiting.
    hook(s, "waiting", { waitOrigin: "prompt" });
    activity.applyAgentSignal(s, "waiting", { waitOrigin: "prompt" });
    await tick();
  }
  async function heldStop(s) {
    // A root Stop that reported background work: running, held.
    hook(s, "running", { waitOrigin: "message" });
    activity.applyAgentSignal(s, "running", { waitOrigin: "message" });
    await tick();
  }
  async function stop(s) {
    // A TUI root Stop (Claude stop, codex-stop, cursor-stop): done, confirmed
    // against the screen after the fence. Waits for the confirmation's read.
    hook(s, "done", { waitOrigin: "message" });
    activity.noteBusyEvidence(s);
    doneConfirmation.scheduleAgentDoneConfirmation(s, {});
    await until(() => !s.aiPendingDone || s.aiPendingDoneMode === "cursor-turn-settle");
    await tick();
  }
  function mark(name, s) {
    const card = cards.get(`agent:${s.id}`);
    marks.set(name, {
      state: s.activity.state,
      hold: s.aiSignalHold === true,
      pendingMode: s.aiPendingDoneMode ?? null,
      lowConfidence: s.aiWaitLowConfidence === true,
      card: card ? { type: card.type, priority: card.priority, state: card.state } : null,
      hot: hot.get(`hot:${s.id}`) ? { ...hot.get(`hot:${s.id}`), hotEpisodeTs: undefined } : null,
      watermarkIsState: s.hotLastFinishTs === Date.parse(s.activity.updatedAt),
      promptSeen: Number.isFinite(s.aiPromptSeenAt),
      hook: s.agentHook ? { state: s.agentHook.state, origin: s.agentHook.origin } : null,
      episode: s.agentShadow
        ? { key: s.agentShadow.key, recorded: s.agentShadow.recorded, fromHooks: s.agentShadow.fromHooks }
        : null,
      snapshot: store.snapshot(),
    });
  }
  return { mode, activity, store, log, marks, terminals, session, show, submit, questionStop, notification, heldStop, stop, mark, hook };
}

// --- the script ----------------------------------------------------------------
async function script(r) {
  const t = {};
  // R. A review terminal (Reviews' own Claude): its Stop on a busy screen is
  // vetoed in every mode. First, so the store is still empty after it.
  t.review = r.session("claude", { review: true });
  await r.submit(t.review);
  await r.show(t.review, "busy");
  await r.stop(t.review);
  r.mark("review: Stop on a busy screen", t.review);
  await r.show(t.review, "idle");
  await r.stop(t.review);
  r.mark("review: done", t.review);
  // A record that reached it anyway (noteAgentHook refuses one) masks no
  // screen verdict and skips no veto.
  t.review.agentHook = {
    state: "finished", origin: "stop", at: Date.now(), aiSession: t.review.aiSession,
    generation: t.review.agentLifecycleGeneration,
  };
  await r.show(t.review, "busy");
  await r.stop(t.review);
  r.mark("review: a stray record", t.review);
  await r.show(t.review, "idle");
  await r.stop(t.review);
  r.mark("review: done again", t.review);

  // A. Claude: the screen opens the dialog's wait, its Notification lands
  // inside the grace (a transient disagreement), the answered turn works on.
  t.a = r.session("claude");
  await r.submit(t.a);
  await r.show(t.a, "busy");
  await r.show(t.a, "dialog");
  r.mark("A: dialog on screen", t.a);
  await sleep(20);
  await r.notification(t.a);
  r.mark("A: Notification", t.a);
  await r.show(t.a, "busy");
  await r.show(t.a, "idle");
  await r.stop(t.a);
  r.mark("A: done", t.a);

  // B. Claude: a dialog with no Notification (an AskUserQuestion-like
  // prompt) while the submit holds running, past the grace; answered on screen.
  t.b = r.session("claude");
  await r.submit(t.b);
  await r.show(t.b, "busy");
  await r.show(t.b, "dialog");
  await sleep(PAST_GRACE_MS);
  r.mark("B: dialog past the grace", t.b);
  await r.show(t.b, "idle");
  await until(() => t.b.activity.state === "running");
  await r.stop(t.b);
  r.mark("B: done", t.b);

  // C. Codex: an approval dialog (no hook reports it), approved, then its Stop.
  t.c = r.session("codex");
  await r.show(t.c, "busy");
  await r.show(t.c, "dialog");
  r.activity.reconcileHotLaneFloor();
  r.mark("C: approval on screen", t.c);
  await r.show(t.c, "busy");
  r.mark("C: approved", t.c);
  await r.show(t.c, "idle");
  await r.stop(t.c);
  r.mark("C: done", t.c);

  // D. Cursor: a Stop on a busy screen holds for its auto-turn
  // (cursor-turn-settle), which settles once the screen is idle.
  t.d = r.session("cursor");
  await r.submit(t.d);
  await r.show(t.d, "busy");
  await r.stop(t.d);
  r.mark("D: Stop on a busy screen", t.d);
  await r.show(t.d, "idle");
  await until(() => t.d.activity.state === "finished");
  r.mark("D: settled", t.d);

  // E. Claude: the user's abort (no hook fires for one).
  t.e = r.session("claude");
  await r.submit(t.e);
  await r.show(t.e, "busy");
  await r.show(t.e, "interrupted");
  r.mark("E: interrupted", t.e);

  // F. Claude: a busy repaint after a committed Stop, past the grace.
  t.f = r.session("claude");
  await r.submit(t.f);
  await r.show(t.f, "busy");
  await r.show(t.f, "idle");
  await r.stop(t.f);
  r.mark("F: done", t.f);
  await r.show(t.f, "busy");
  await sleep(PAST_GRACE_MS);
  r.mark("F: busy repaint after the Stop", t.f);
  await r.show(t.f, "idle");
  await r.stop(t.f);
  r.mark("F: done again", t.f);

  // G, H. A default done confirmation that reads a busy screen: Claude, then
  // Codex. Legacy vetoes the Stop until the next one; hooks mode commits.
  for (const [name, kind] of [["G", "claude"], ["H", "codex"]]) {
    const s = r.session(kind);
    t[name] = s;
    if (kind === "claude") await r.submit(s);
    await r.show(s, "busy");
    await r.stop(s);
    await sleep(PAST_GRACE_MS);
    r.mark(`${name}: Stop on a busy screen`, s);
    await r.show(s, "idle");
    await r.stop(s);
    r.mark(`${name}: done`, s);
  }

  // I. The 2026-10-05 incident: a root held running on its workflow (a Stop
  // that reported work), the workflow's dialog, the root Notification, the
  // user picks "1" (no Enter) and the input box comes back.
  t.i = r.session("claude");
  await r.heldStop(t.i);
  await r.show(t.i, "dialog");
  r.mark("I: dialog over a held root", t.i);
  await r.notification(t.i);
  r.mark("I: Notification", t.i);
  r.activity.observeAiInput(t.i, "1");
  await r.show(t.i, "idle");
  await until(() => t.i.activity.state !== "waiting");
  r.mark("I: answered on screen", t.i);
  await r.stop(t.i);
  r.mark("I: done", t.i);

  // J. Claude: the user's Enter reaches the server before its claude-submit
  // hook (the live order). The Enter voids the last turn's record, so the
  // running episode starts screen-decided; the hook's record then decides the
  // same key (fromHooks raised once, never a second episode).
  t.j = r.session("claude");
  await r.submit(t.j);
  await r.show(t.j, "busy");
  await r.show(t.j, "idle");
  await r.stop(t.j);
  r.activity.observeAiInput(t.j, "summarize the fixture again\r");
  await tick();
  r.mark("J: Enter before its hook", t.j);
  await r.submit(t.j, { consumeEnter: true });
  r.mark("J: claude-submit", t.j);
  await r.show(t.j, "busy");
  r.mark("J: busy", t.j);
  await r.show(t.j, "idle");
  await r.stop(t.j);
  r.mark("J: done", t.j);

  // K. Claude: a turn that ends on a question, then the user's /clear, an
  // in-TUI conversation switch: SessionStart(clear) advances the lifecycle
  // generation (recordAgentResumeHook's in-process switch) and keeps the agent
  // run. The question belongs to the conversation /clear left behind.
  t.k = r.session("claude");
  await r.submit(t.k);
  await r.show(t.k, "busy");
  await r.show(t.k, "idle");
  await r.questionStop(t.k);
  r.mark("K: the turn ended on a question", t.k);
  r.activity.observeAiInput(t.k, "/clear\r");
  await tick();
  t.k.agentLifecycleGeneration += 1;
  await r.show(t.k, "idle");
  await sleep(PAST_GRACE_MS);
  r.mark("K: idle past the grace after /clear", t.k);

  // L, M. Claude: a root Stop whose done confirmation reads the root parked on
  // its own child work (a workflow; background agents), painted after the
  // last sample. The parked row holds the Stop in every mode.
  for (const [name, frame] of [["L", "parkedWorkflow"], ["M", "parkedAgents"]]) {
    const s = r.session("claude");
    t[name] = s;
    await r.submit(s);
    await r.show(s, "busy");
    s.frame = frame;
    await r.stop(s);
    r.mark(`${name}: Stop on a parked screen`, s);
    await r.show(s, frame);
    r.mark(`${name}: parked sample`, s);
    await r.show(s, "idle");
    await r.stop(s);
    r.mark(`${name}: done`, s);
  }

  // N. Cursor: a Stop that commits on an idle screen, then an auto-turn (no
  // hook reports its start) past the grace, then the auto-turn's own Stop.
  t.n = r.session("cursor");
  await r.submit(t.n);
  await r.show(t.n, "busy");
  await r.show(t.n, "idle");
  await r.stop(t.n);
  r.mark("N: done", t.n);
  await r.show(t.n, "busy");
  await sleep(PAST_GRACE_MS);
  r.mark("N: auto-turn past the grace", t.n);
  await r.show(t.n, "idle");
  await r.stop(t.n);
  r.mark("N: auto-turn done", t.n);

  // O. Codex: a prompt queued while it works (its Enter older than the Stop)
  // that Codex starts right at the Stop: the confirmation reads it busy, and
  // no hook reports the queued turn.
  t.o = r.session("codex");
  await r.show(t.o, "busy");
  r.activity.observeAiInput(t.o, "then tidy the fixture notes\r");
  await sleep(5);
  await r.stop(t.o);
  await r.show(t.o, "busy");
  await sleep(PAST_GRACE_MS);
  r.mark("O: the queued prompt past the grace", t.o);
  await r.show(t.o, "idle");
  await r.stop(t.o);
  r.mark("O: done", t.o);

  // P. Codex: the same queued prompt, started after a Stop that committed on
  // an idle screen.
  t.p = r.session("codex");
  await r.show(t.p, "busy");
  r.activity.observeAiInput(t.p, "and then rename the fixture\r");
  await r.show(t.p, "idle");
  await sleep(5);
  await r.stop(t.p);
  r.mark("P: done", t.p);
  await r.show(t.p, "busy");
  await sleep(PAST_GRACE_MS);
  r.mark("P: the queued prompt past the grace", t.p);
  await r.show(t.p, "idle");
  await r.stop(t.p);
  r.mark("P: the queued prompt done", t.p);
  return t;
}

// Wall-clock values (ISO strings and epoch ms) as ordinal tokens, numbered
// per terminal and field name: two runs make the same calls at different
// times, and two terminals' calls may share a millisecond in one run only. A
// terminal's own values never do (its activity clock is strictly monotonic).
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function normalise(entries) {
  const spaces = new Map();
  const tokenFor = (space, ms) => {
    if (!spaces.has(space)) spaces.set(space, new Map());
    const tokens = spaces.get(space);
    if (!tokens.has(ms)) tokens.set(ms, tokens.size);
    return tokens.get(ms);
  };
  return entries.map((entry) => {
    const owner = JSON.stringify(entry).match(/term-fixture-\d+/)?.[0] ?? "-";
    const walk = (value, key) => {
      if (Array.isArray(value)) return value.map((item) => walk(item, key));
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k)]));
      }
      const ms = typeof value === "string" && ISO_RE.test(value)
        ? Date.parse(value)
        : typeof value === "number" && value > 1e12 && value < 1e14 ? value : null;
      if (ms === null) return value;
      const space = `${owner} ${key ?? "arg"}`;
      return `<${space} ${tokenFor(space, ms)}>`;
    };
    return walk(entry, null);
  });
}
function firstDifference(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return `#${i}: ${JSON.stringify(a[i])} vs ${JSON.stringify(b[i])}`;
  }
  return "";
}

// --- run all three, with the console captured ----------------------------------
const consoleLines = [];
const original = { log: console.log, warn: console.warn, error: console.error };
for (const level of ["log", "warn", "error"]) console[level] = (...args) => consoleLines.push(`${level} ${args.join(" ")}`);
let rigs;
let runs;
try {
  rigs = Object.fromEntries(["legacy", "shadow", "hooks"].map((mode) => [mode, build(mode)]));
  runs = Object.fromEntries(
    await Promise.all(Object.entries(rigs).map(async ([mode, rig]) => [mode, await script(rig)])),
  );
  await sleep(50);
} finally {
  Object.assign(console, original);
}
const mark = (mode, name) => rigs[mode].marks.get(name);
const forEachMode = (fn) => ["legacy", "shadow", "hooks"].every(fn);

// --- (a) legacy and shadow: the same consumer calls ---------------------------
{
  const legacy = normalise(rigs.legacy.log);
  const shadow = normalise(rigs.shadow.log);
  check(
    "(a) legacy and shadow make the same consumer calls (WS frames, cards, hot lane, activity hooks, saves)",
    legacy.length > 100 && JSON.stringify(legacy) === JSON.stringify(shadow),
    `${legacy.length} vs ${shadow.length} calls; ${firstDifference(legacy, shadow)}`,
  );
  const kinds = new Set(rigs.legacy.log.map((entry) => entry[0]));
  check("(a) the script reaches every consumer", ["ws", "ingest", "resolve", "hotSignal", "hotResume", "activity", "review", "save"].every((k) => kinds.has(k)), [...kinds].join(","));
  check("(a) no shadow or hooks error was logged", !consoleLines.some((line) => line.includes("[agent-state]")),
    consoleLines.filter((line) => line.includes("[agent-state]")).join(" | "));
  check("(a) every scenario ended where legacy ends it",
    ["A: done", "B: done", "C: done", "D: settled", "F: done again", "G: done", "H: done", "I: done", "J: done",
      "L: done", "M: done", "N: auto-turn done", "O: done", "P: the queued prompt done"]
      .every((name) => mark("legacy", name).state === "finished" && mark("shadow", name).state === "finished") &&
      mark("legacy", "E: interrupted").state === "idle" && mark("legacy", "I: answered on screen").state === "running" &&
      mark("legacy", "K: idle past the grace after /clear").state === "running",
    JSON.stringify([...rigs.legacy.marks].map(([name, m]) => `${name}=${m.state}`)));
}

// --- (b) shadow: the keys ---------------------------------------------------------
{
  const snap = rigs.shadow.store.snapshot();
  const n = (key) => snap.counts[key]?.n ?? 0;
  check("(b) a persistent Claude dialog with no Notification counts claude|waiting|running once (B), from a hook",
    n("claude|waiting|running") === 1 && snap.counts["claude|waiting|running"].fromHooks === 1, JSON.stringify(snap.counts["claude|waiting|running"]));
  check("(b) a screen wait its Notification confirms inside the grace is transient, never counted (A and I)",
    snap.transient["claude|waiting|running"] === 2, JSON.stringify(snap.transient));
  check("(b) the B episode was pending until its grace ended, then counted",
    mark("shadow", "A: dialog on screen").episode?.key === "claude|waiting|running" && mark("shadow", "A: dialog on screen").episode.recorded === false &&
      mark("shadow", "B: dialog past the grace").episode?.key === "claude|waiting|running" && mark("shadow", "B: dialog past the grace").episode.recorded === true,
    JSON.stringify([mark("shadow", "A: dialog on screen").episode, mark("shadow", "B: dialog past the grace").episode]));
  check("(b) a Stop legacy holds running past the grace counts claude|running|finished (the busy repaint F, the veto G), from hooks",
    n("claude|running|finished") >= 2 && snap.counts["claude|running|finished"].fromHooks === n("claude|running|finished"),
    JSON.stringify(snap.counts["claude|running|finished"]));
  // Codex and Cursor report no turn start (turnStartHook false): a busy screen
  // after their Stop is a turn of theirs the hooks-first resolver follows.
  const episodeKey = (name) => mark("shadow", name).episode?.key;
  check("(b) a Codex or Cursor turn no hook reports agrees: never counted as running|finished (H's veto, N's auto-turn, O's and P's queued prompt)",
    n("codex|running|finished") === 0 && n("cursor|running|finished") === 0 &&
      episodeKey("H: Stop on a busy screen") === "codex|running|running" &&
      episodeKey("N: auto-turn past the grace") === "cursor|running|running" &&
      episodeKey("O: the queued prompt past the grace") === "codex|running|running" &&
      episodeKey("P: the queued prompt past the grace") === "codex|running|running",
    JSON.stringify({ codex: snap.counts["codex|running|finished"], cursor: snap.counts["cursor|running|finished"],
      episodes: ["H: Stop on a busy screen", "N: auto-turn past the grace", "O: the queued prompt past the grace",
        "P: the queued prompt past the grace"].map(episodeKey) }));
  check("(b) a Stop the confirmation commits inside the grace is transient (one per adapter at least)",
    ["claude|running|finished", "codex|running|finished", "cursor|running|finished"].every((key) => snap.transient[key] >= 1), JSON.stringify(snap.transient));
  // J: the episode the user's Enter started is the claude-submit's too.
  const entry = (name, key) => mark("shadow", name).snapshot.counts[key] ?? { n: 0, fromHooks: 0 };
  const running = "claude|running|running";
  const [jEnter, jSubmit, jBusy] = ["J: Enter before its hook", "J: claude-submit", "J: busy"].map((name) => mark("shadow", name));
  check("(b) J: the Enter starts a recorded running episode the screen decided (no record yet)",
    jEnter.episode?.key === running && jEnter.episode.recorded === true && jEnter.episode.fromHooks === false,
    JSON.stringify(jEnter.episode));
  check("(b) J: its claude-submit decides the same episode: fromHooks raised once, no new episode",
    jSubmit.episode?.key === running && jSubmit.episode.fromHooks === true &&
      entry("J: claude-submit", running).n === entry("J: Enter before its hook", running).n &&
      entry("J: claude-submit", running).fromHooks === entry("J: Enter before its hook", running).fromHooks + 1 &&
      entry("J: busy", running).n === entry("J: claude-submit", running).n &&
      entry("J: busy", running).fromHooks === entry("J: claude-submit", running).fromHooks && jBusy.episode?.fromHooks === true,
    JSON.stringify(["J: Enter before its hook", "J: claude-submit", "J: busy"].map((name) => entry(name, running))));
  // K: nothing the question decided counts once /clear moved the conversation on.
  const kBefore = mark("shadow", "K: the turn ended on a question");
  const kAfter = mark("shadow", "K: idle past the grace after /clear");
  const kWaiting = Object.entries(kAfter.snapshot.counts)
    .filter(([key, value]) => /^claude\|[a-z]+\|waiting$/.test(key) && value.n > (kBefore.snapshot.counts[key]?.n ?? 0))
    .map(([key]) => key);
  check("(b) K: a record from before an in-TUI /clear decides nothing: no claude|*|waiting counted, the episode agrees",
    kBefore.episode?.key === "claude|waiting|waiting" && kWaiting.length === 0 && kAfter.episode?.key === running,
    JSON.stringify({ counted: kWaiting, episode: kAfter.episode }));
  check("(b) agreements count at once: running, waiting, finished and the abort's idle",
    ["claude|running|running", "claude|waiting|waiting", "claude|finished|finished", "claude|idle|idle", "codex|running|running",
      "codex|waiting|waiting", "codex|finished|finished", "cursor|running|running", "cursor|finished|finished"].every((key) => n(key) >= 1),
    Object.keys(snap.counts).join(","));
  check("(b) a screen-only verdict is the screen's: the Codex approval and the abort agree, not from a hook",
    snap.counts["codex|waiting|waiting"]?.fromHooks === 0 && snap.counts["claude|idle|idle"]?.fromHooks === 0,
    JSON.stringify([snap.counts["codex|waiting|waiting"], snap.counts["claude|idle|idle"]]));
  check("(b) only vocabulary keys, no terminal id", Object.keys(snap.counts).every((key) => /^(claude|codex|cursor)\|[a-z]+\|[a-z]+$/.test(key)) &&
    !JSON.stringify(snap).includes("term-fixture"));
  // (The review terminal's stray record is the script's own, below.)
  const legacyFields = [...rigs.legacy.terminals.values()].filter((s) => !s.review &&
    ["agentHook", "agentShadow", "agentScreenLast", "aiWaitLowConfidence"].some((field) => Object.hasOwn(s, field)));
  check("(b) legacy keeps none of the shadow's fields and counts nothing",
    legacyFields.length === 0 && Object.keys(rigs.legacy.store.snapshot().counts).length === 0, legacyFields.map((s) => s.id).join(","));
  check("(b) shadow never sets a low-confidence wait", [...rigs.shadow.terminals.values()].every((s) => !Object.hasOwn(s, "aiWaitLowConfidence")));
  check("(b) hooks mode counts nothing", Object.keys(rigs.hooks.store.snapshot().counts).length === 0 &&
    Object.keys(rigs.hooks.store.snapshot().transient).length === 0);
}

// --- (c) hooks mode --------------------------------------------------------------
{
  const L = (name) => mark("legacy", name);
  const H = (name) => mark("hooks", name);
  check("(c) a Claude dialog while a submit holds running is masked (no wait opens), the legacy wait opens",
    L("B: dialog past the grace").state === "waiting" && H("B: dialog past the grace").state === "running" &&
      H("B: dialog past the grace").promptSeen,
    `${L("B: dialog past the grace").state} / ${H("B: dialog past the grace").state}`);
  check("(c) a busy repaint after a Stop: legacy promotes it, hooks mode holds finished",
    L("F: busy repaint after the Stop").state === "running" && H("F: busy repaint after the Stop").state === "finished",
    `${L("F: busy repaint after the Stop").state} / ${H("F: busy repaint after the Stop").state}`);
  const incident = H("I: dialog over a held root");
  check("(c) the incident: the workflow's dialog over a held root is masked, its sighting kept",
    incident.state === "running" && incident.hold && incident.promptSeen && L("I: dialog over a held root").state === "waiting",
    JSON.stringify(incident));
  check("(c) the incident: the Notification opens the wait and its WAKE item",
    H("I: Notification").state === "waiting" && H("I: Notification").hot?.hotType === "waiting-for-input" && H("I: Notification").hot.state === "open",
    JSON.stringify(H("I: Notification")));
  const answered = H("I: answered on screen");
  check("(c) the incident: the prompt-gone exit still runs (back to the held run, the item cleared), as in legacy",
    answered.state === "running" && answered.hold && answered.hot?.state === "done" &&
      L("I: answered on screen").state === "running" && L("I: answered on screen").hold,
    JSON.stringify({ hooks: answered, legacy: L("I: answered on screen").state }));
  const approval = H("C: approval on screen");
  const codexId = runs.hooks.c.id;
  const codexHotSignals = rigs.hooks.log.filter((e) => e[0] === "hotSignal" && e[1].terminalId === codexId);
  check("(c) a Codex approval: the wait opens at low confidence, its card is fyi (a toast, no OS push)",
    approval.state === "waiting" && approval.lowConfidence && approval.card?.type === "waiting" && approval.card.priority === "fyi",
    JSON.stringify(approval));
  check("(c) a Codex approval: no WAKE hot item, the watermark advanced, the floor does not re-fire it",
    approval.hot === null && approval.watermarkIsState && !codexHotSignals.some((e) => e[1].type === "waiting-for-input"),
    JSON.stringify(codexHotSignals.map((e) => e[1].type)));
  check("(c) ... while legacy and shadow open an action card and a hot item for it",
    ["legacy", "shadow"].every((mode) => {
      const m = mark(mode, "C: approval on screen");
      return m.state === "waiting" && !m.lowConfidence && m.card?.priority === "action" && m.hot?.hotType === "waiting-for-input";
    }));
  check("(c) a Codex approval's low confidence ends with the wait", H("C: approved").state === "running" && !H("C: approved").lowConfidence);
  check("(c) a default done on a busy screen: legacy vetoes, hooks mode commits for Claude",
    L("G: Stop on a busy screen").state === "running" && H("G: Stop on a busy screen").state === "finished" &&
      H("G: Stop on a busy screen").card?.type === "work-complete" && H("G: Stop on a busy screen").hot?.hotType === "completion",
    JSON.stringify([L("G: Stop on a busy screen").state, H("G: Stop on a busy screen").state]));
  check("(c) ... and Codex keeps its veto in hooks mode (a queued prompt runs on after a Stop, no hook reports it)",
    forEachMode((mode) => mark(mode, "H: Stop on a busy screen").state === "running" && mark(mode, "H: done").state === "finished"),
    JSON.stringify(["legacy", "shadow", "hooks"].map((mode) => mark(mode, "H: Stop on a busy screen").state)));
  check("(c) Cursor keeps its veto in hooks mode: held for its auto-turn, then settled",
    forEachMode((mode) => mark(mode, "D: Stop on a busy screen").state === "running" &&
      mark(mode, "D: Stop on a busy screen").pendingMode === "cursor-turn-settle" && mark(mode, "D: settled").state === "finished"),
    JSON.stringify(["legacy", "shadow", "hooks"].map((mode) => mark(mode, "D: Stop on a busy screen"))));
  check("(c) the user's abort is the screen's in hooks mode too (screen-only)", H("E: interrupted").state === "idle");
  check("(c) a hook record names the last outcome (the incident's prompt, then its Stop)",
    H("I: Notification").hook?.origin === "prompt" && H("I: done").hook?.state === "finished" && H("I: done").hook.origin === "stop");
  // L, M: a parked confirmation read holds the Stop in every mode.
  const held = (m) => m.state === "running" && m.card?.type !== "work-complete" && m.hot?.hotType !== "completion";
  for (const name of ["L", "M"]) {
    check(`(c) ${name}: a Stop whose confirmation reads the root parked (${name === "L" ? "a workflow" : "background agents"}) holds in every mode: no work-complete card, no hot completion, still running`,
      forEachMode((mode) => held(mark(mode, `${name}: Stop on a parked screen`)) && held(mark(mode, `${name}: parked sample`)) &&
        mark(mode, `${name}: done`).state === "finished"),
      JSON.stringify(["legacy", "shadow", "hooks"].map((mode) => {
        const m = mark(mode, `${name}: Stop on a parked screen`);
        return { mode, state: m.state, card: m.card, hot: m.hot };
      })));
  }
  // N, O, P: a turn no hook reports runs as in legacy in hooks mode.
  const terminalStates = (mode, id) => rigs[mode].log.filter((e) => e[0] === "activity" && e[1] === id).map((e) => e[2]);
  const completions = (mode, id) => rigs[mode].log.filter((e) => e[0] === "ingest" &&
    e[2].some((partial) => partial.localId === id && partial.type === "work-complete")).length;
  for (const [name, key, during, count] of [
    ["N", "n", "N: auto-turn past the grace", 2],
    ["O", "o", "O: the queued prompt past the grace", 1],
    ["P", "p", "P: the queued prompt past the grace", 2],
  ]) {
    const id = runs.hooks[key].id;
    const legacy = terminalStates("legacy", runs.legacy[key].id);
    const hooks = terminalStates("hooks", id);
    check(`(c) ${name}: a ${name === "N" ? "Cursor auto-turn" : "Codex queued prompt"} no hook reports runs as in legacy: running during the turn, one completion at its end`,
      H(during).state === "running" && L(during).state === "running" && JSON.stringify(hooks) === JSON.stringify(legacy) &&
        completions("hooks", id) === count && completions("legacy", runs.legacy[key].id) === count,
      JSON.stringify({ during: H(during).state, legacy, hooks, completions: completions("hooks", id) }));
  }
}

// --- (d) a review terminal ----------------------------------------------------------
{
  const reviewEntries = (mode) => {
    const id = runs[mode].review.id;
    return normalise(rigs[mode].log.filter((entry) => entry[1] === id || entry[1]?.terminalId === id));
  };
  const legacy = reviewEntries("legacy");
  check("(d) a review terminal: the same consumer calls in all three modes",
    legacy.length > 0 && ["shadow", "hooks"].every((mode) => JSON.stringify(reviewEntries(mode)) === JSON.stringify(legacy)),
    ["shadow", "hooks"].map((mode) => firstDifference(legacy, reviewEntries(mode))).join(" | "));
  check("(d) a review terminal: Reviews' own activity hook, never a card or a hot item",
    legacy.some((entry) => entry[0] === "review") && !legacy.some((entry) => ["ingest", "hotSignal", "activity"].includes(entry[0])));
  check("(d) a review terminal: its busy Stop is vetoed in every mode (never masked)",
    forEachMode((mode) => mark(mode, "review: Stop on a busy screen").state === "running" && mark(mode, "review: done").state === "finished"));
  check("(d) a review terminal: even a stray finished record masks no busy repaint and skips no veto",
    forEachMode((mode) => mark(mode, "review: a stray record").state === "running" && mark(mode, "review: done again").state === "finished"),
    JSON.stringify(["legacy", "shadow", "hooks"].map((mode) => mark(mode, "review: a stray record").state)));
  check("(d) a review terminal: no hook record and no episode in any mode",
    forEachMode((mode) => mark(mode, "review: done").hook === null && mark(mode, "review: done").episode === null &&
      mark(mode, "review: done again").episode === null && (runs[mode].review.agentShadow ?? null) === null));
  check("(d) a review terminal: no key and no transient",
    forEachMode((mode) => {
      const snap = mark(mode, "review: done again").snapshot;
      return Object.keys(snap.counts).length === 0 && Object.keys(snap.transient).length === 0;
    }));
}

if (failures) {
  console.log("  console during the runs (last 40 lines):");
  for (const line of consoleLines.slice(-40)) console.log(`    ${line}`);
}
done("probe-agent-state-shadow");
