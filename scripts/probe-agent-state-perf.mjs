// probe-agent-state-perf.mjs — the hooks-first shadow's cost and its evidence
// file (phase 4 increment 4.26; agent-activity.js "Hooks-first agent state",
// agent-adapter-state.js). The spec's measurement: 4 fictional agent terminals
// in `shadow` under monitorEventLoopDelay, against the same run in `legacy`,
// and the JSON file round-tripping a restart.
//   Part 1, in-process (no server: a server-side histogram would need a
//     NODE_OPTIONS preload that leaks into every child, and the shadow's whole
//     cost sits in the activity machine and its store). Four sessions (claude
//     x2, codex, cursor) on REAL headless mirrors (terminal-screen.js, 100x28)
//     repainted every TICK_MS with scripted fictional frames, sampled through
//     the REAL createAgentActivity (throttle 20ms), plus one hook every ~2s per
//     terminal the way the /signal route makes it (noteAgentHook with the
//     agentHookRecord, then applyAgentSignal, or a submit's markAiWorkStarted).
//     Passes alternate legacy/shadow (after an unmeasured warm-up of each), each
//     a fresh activity under monitorEventLoopDelay({resolution: 1}): the median
//     p99 of the shadow passes may exceed the legacy median by at most
//     P99_BUDGET_MS. Every shadow pass records a key per adapter and runs both
//     grace paths (a disagreement counted, one transient); no legacy pass
//     records anything. Every fs function is wrapped for the passes and no call
//     may have a shadow frame on its stack (the store, the shadow functions,
//     the new lib readers): the shadow reads and writes nothing per sample or
//     hook. A control flush of a shadow store proves the attribution sees the
//     store's own (debounced) write.
//   Part 2, bootProbeServer with SCRIPTORIUM_AGENT_STATE=shadow and the WAKE
//     test seam (/api/tasks/_test/arm-agent, /_test/agent-state): a fictional
//     Claude terminal takes a waiting then a done hook, the server stops, and
//     STATE_DIR/agent-state-shadow.json is v1 with the two agreeing keys and
//     no terminal id, state dir or fixture text; the restarted server loads it
//     (after its restore barrier settles), the same round runs again, and the
//     second file keeps `since` and every first-boot key with n grown.
// The in-process temp dir is reaped on exit (tmpDir, reap: true); the server's is
// shut down, pkill'ed and removed by the harness, then pkill'ed again here.
// Run: scripts/probe-all.sh agent-state-perf (SINGLE: one run, ~30s).

import { spawn } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { bootProbeServer, check, connectTerminal, finish, sleep, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("probe-state-perf", { reap: true });
// config.js reads these at module evaluation: point it at the temp dir and at
// no env file, so a checkout's .env.local can never reach this probe.
process.env.REPORT_VIEWER_STATE_DIR = tmp;
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");

const { createTerminalScreen, SCREEN_STATE_ENABLED } = await import("../terminal-screen.js");
const { createAgentActivity } = await import("../agent-activity.js");
const { agentHookRecord } = await import("../agent-activity-lib.js");
const { createAgentStateShadowStore, parseShadowKey, validateShadowFile } = await import(
  "../agent-adapter-state.js"
);
const { createTaskStore } = await import("../task-store.js");

const COLS = 100;
const ROWS = 28;
const TICK_MS = 50; // one repaint per terminal per tick (a spinner's pace)
const PHASE_MS = 2000; // one hook per terminal per phase
const THROTTLE_MS = 20;
const FENCE_MS = 600;
// Shrunk from the live 10s so disagreements also record inside a pass (more
// shadow work measured, not less).
const GRACE_MS = 750;
const PASS_MS = 4000;
const WARMUP_MS = 1500;
const PASSES = ["legacy", "shadow", "legacy", "shadow", "legacy", "shadow"];
const P99_BUDGET_MS = 10;
const ADAPTERS = ["claude", "codex", "cursor"];
// Fictional text a frame and a hook body carry; it must reach no evidence file.
const FIXTURE_TEXT = "Sorting the lantern inventory for Marlow Bay";

// --- fs attribution ------------------------------------------------------------
// Every lowercase function of fs and fs.promises is wrapped (named ESM imports
// follow through syncBuiltinESMExports). While `active`, a call's stack is
// captured; one with a shadow frame on it is kept.
const SHADOW_FRAMES = [
  /agent-adapter-state\.js/,
  /\bat (?:noteAgentHook|evaluateAgentShadow|agentShadowPair|recordAgentShadowEpisode|endAgentShadowEpisode|agentShadowEpisodeAgeMs|noteAgentScreenSample|noteAgentStateError|hooksMasksDoneVerdict|isClaudeAutomaticSubmit|isCursorAbortedRootStop)\b[^\n]*agent-activity\.js/,
  /\bat (?:readAgentScreen|resolveAgentState|shadowHooksState|structuredStateFor|agentHookRecord|screenVerdictState|screenWinsOver|screenShowsPromptGone|screenShowsUnhookedTurn|screenContradicts|agentFooterShowsMcpStartup)\b[^\n]*agent-activity-lib\.js/,
  /\bat (?:Object\.)?(?:structuredState|screenState)\b[^\n]*agent-adapters\.js/,
];
const fsCalls = { active: false, total: 0, shadow: [] };
function instrumentFs(target, label) {
  for (const name of Object.keys(target)) {
    const original = target[name];
    if (typeof original !== "function" || !/^[a-z]/.test(name)) continue;
    const wrapped = function (...args) {
      if (fsCalls.active) {
        fsCalls.total += 1;
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 64;
        const holder = {};
        Error.captureStackTrace(holder, wrapped);
        Error.stackTraceLimit = limit;
        const frame = String(holder.stack)
          .split("\n")
          .slice(1)
          .find((line) => SHADOW_FRAMES.some((re) => re.test(line)));
        if (frame) fsCalls.shadow.push(`${label}.${name} ${frame.trim()}`);
      }
      return original.apply(this, args);
    };
    for (const key of Reflect.ownKeys(original)) {
      if (key === "length" || key === "name" || key === "prototype") continue;
      Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(original, key));
    }
    target[name] = wrapped;
  }
}
instrumentFs(fs, "fs");
instrumentFs(fs.promises, "fs.promises");
syncBuiltinESMExports();

// --- frames (fictional; shapes as the CLIs paint them, 100x28) ------------------
const CLEAR = "\x1b[2J\x1b[H";
const at = (row) => `\x1b[${row};1H`;
const rows = (map) => CLEAR + Object.entries(map).map(([r, text]) => at(r) + text).join("");
const RULE = "─".repeat(COLS);
const CLAUDE_BOX = {
  22: `${"─".repeat(COLS - 13)} ultracode ─`,
  23: "❯ ",
  24: RULE,
  25: "  Opus 5.5 (1M context) · xhigh · ▓▓▓▓▓▓▓▓░░ 86% left · 📁 harbor-ledger",
  26: "  ⏵⏵ bypass permissions on · 1 shell · ← for agents",
};
const PROSE = (n) => `⏺ ${FIXTURE_TEXT} (step ${n}).`;
const FRAMES = {
  claude: {
    busy: (n) => rows({ 3: PROSE(n), 19: `✻ Cogitating… (esc to interrupt · ${n}s)`, ...CLAUDE_BOX }),
    dialog: (n) =>
      rows({
        3: PROSE(n),
        8: RULE,
        9: " Bash command",
        10: ` npm test -- --grep lantern-${n}`,
        14: " Do you want to proceed?",
        15: " ❯ 1. Yes",
        16: "   2. No",
        18: " Esc to cancel · Tab to amend",
      }),
    idle: (n) => rows({ 3: PROSE(n), 19: `✻ Worked for ${n}s`, ...CLAUDE_BOX }),
  },
  codex: {
    busy: (n) => rows({ 3: `• ${FIXTURE_TEXT} (${n}).`, 26: `• Working (${n}s · esc to interrupt)` }),
    idle: (n) => rows({ 3: `• ${FIXTURE_TEXT} (${n}).`, 26: "gpt-5.5 xhigh fast · Context 68% left" }),
  },
  cursor: {
    busy: (n) => rows({ 3: `${FIXTURE_TEXT} (${n})`, 26: `• Working (${n}s · esc to interrupt)` }),
    idle: (n) => rows({ 3: `${FIXTURE_TEXT} (${n})`, 25: "Add a follow-up", 26: "Composer 2.5 Fast" }),
  },
};
// Each phase: the frame the agent paints and the hook that ends up reporting
// it, as the route makes it (`submit`: an accepted claude-/cursor-submit;
// `signal`: the route's final dispatch type), `leadMs` after the frame. A
// Claude dialog painted a second before its Notification, over a running
// record, is a disagreement that outlasts GRACE_MS (counted); one painted
// 400ms before it ends inside the grace (transient). So the passes measure
// the grace timers too.
const CYCLES = {
  claude: [
    { frame: "busy", submit: "claude-submit", leadMs: 0 },
    { frame: "dialog", signal: "waiting", waitOrigin: "prompt", leadMs: 1000 },
    { frame: "busy", signal: "running", leadMs: 300 },
    { frame: "dialog", signal: "waiting", waitOrigin: "prompt", leadMs: 400 },
    { frame: "idle", signal: "done", leadMs: 400 },
  ],
  codex: [
    { frame: "busy", signal: "running", leadMs: 0 },
    { frame: "idle", signal: "done", leadMs: 500 },
  ],
  cursor: [
    { frame: "busy", submit: "cursor-submit", leadMs: 0 },
    { frame: "idle", signal: "done", leadMs: 300 },
  ],
};
// A pass is 2-3 phases long: the second Claude starts on its cycle's third
// phase, so the passes see both dialog leads.
const AGENTS = [
  { kind: "claude", offsetMs: 0, startPhase: 0 },
  { kind: "claude", offsetMs: 1000, startPhase: 2 },
  { kind: "codex", offsetMs: 500, startPhase: 0 },
  { kind: "cursor", offsetMs: 1500, startPhase: 0 },
];

function fireHook(activity, session, step) {
  const atMs = Date.now();
  if (step.submit) {
    activity.noteAgentHook(session, agentHookRecord(step.submit, { accepted: true }), atMs);
    activity.markAiWorkStarted(session, { source: "input" });
    activity.scheduleAiWorkFinished(session);
    return;
  }
  const waitOrigin = step.waitOrigin || "message";
  activity.noteAgentHook(session, agentHookRecord(step.signal, { waitOrigin }), atMs);
  activity.applyAgentSignal(session, step.signal, { waitOrigin });
}

// One pass: a fresh activity, task store and sessions, driven for `durationMs`
// under its own histogram. -> the pass's numbers and what it left behind.
let passSeq = 0;
async function runPass(mode, durationMs) {
  passSeq += 1;
  const passDir = path.join(tmp, `pass-${passSeq}`);
  const terminals = new Map();
  const taskStore = createTaskStore({
    stateDir: path.join(passDir, "tasks"),
    logger: { log() {}, warn() {}, error() {} },
  });
  const cards = new Map();
  let ingests = 0;
  const notificationStore = {
    ingest: (source, partials) =>
      partials.forEach((p) => {
        ingests += 1;
        const id = `${source}:${p.localId}`;
        const existing = cards.get(id);
        cards.set(id, { id, type: p.type, ts: Math.max(Number(p.ts) || 0, existing?.ts || 0), state: "unread" });
      }),
    resolve: (id) => cards.delete(id),
    get: (id) => cards.get(id) || null,
  };
  const framed = new Set();
  const store =
    mode === "shadow"
      ? createAgentStateShadowStore({ file: path.join(passDir, "agent-state-shadow.json"), log: { log() {}, warn() {} } })
      : createAgentStateShadowStore({ file: null });
  const noop = () => {};
  const activity = createAgentActivity({
    registry: { terminals, saveTerminalRegistry: noop, readTerminalRegistry: () => [] },
    host: {
      sessionSocketPath: () => path.join(tmp, "none.sock"),
      broadcastTerminalMessage: (session) => framed.add(session.id),
      normalizeTerminalOutput: (d) => d,
      waitForAgentBootReconcile: async () => {},
    },
    recovery: {
      markAgentForegroundExited: noop,
      advanceAgentLifecycle: noop,
      releaseAgentResumeClaim: noop,
      isJustExitedAgentInvocation: () => false,
    },
    doneConfirmation: {
      clearPendingAgentDone: (s) => {
        s.aiPendingDone = null;
        s.aiPendingDoneMode = null;
      },
      commitPendingAgentDone: noop,
      rearmStaleBackgroundFallback: noop,
      rearmCursorTurnSettle: noop,
      resumePersistedAgentDoneConfirmation: noop,
    },
    constants: {
      AI_SIGNAL_FENCE_MS: FENCE_MS,
      AI_FINISH_QUIET_MS: 60_000,
      AI_FINISH_FALLBACK_MS: 120_000,
      AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0,
      SCREEN_FOOTER_ROWS: 12,
      SCREEN_SAMPLE_THROTTLE_MS: THROTTLE_MS,
      HOT_LANE_FLOOR_MAX_AGE_MS: 900_000,
      AI_HISTORY_RECALL_MS: 1000,
    },
    isShuttingDown: () => true, // keeps updateSleepInhibitor from spawning caffeinate
    taskStore,
    notificationStore,
    workspaceStore: null,
    stateMode: mode,
    shadowStore: store,
    shadowGraceMs: GRACE_MS,
  });
  const sessions = AGENTS.map((agent, index) => {
    const session = {
      id: `perf-${passSeq}-${agent.kind}-${index}`,
      cwd: tmp,
      activity: { state: "idle" },
      aiSession: { command: agent.kind === "claude" ? "claude --dangerously-skip-permissions" : agent.kind, kind: agent.kind },
      screen: createTerminalScreen({ cols: COLS, rows: ROWS }),
      agent,
      phase: -1,
      frame: null,
      hookStep: null,
      hookDueAt: 0,
      paints: 0,
    };
    terminals.set(session.id, session);
    return session;
  });
  let hooks = 0;
  const hook = (session) => {
    fireHook(activity, session, session.hookStep);
    session.hookStep = null;
    hooks += 1;
  };
  const tick = (elapsed) => {
    for (const session of sessions) {
      const cycle = CYCLES[session.agent.kind];
      const phase = session.agent.startPhase + Math.floor((elapsed + session.agent.offsetMs) / PHASE_MS);
      if (phase !== session.phase) {
        if (session.hookStep) hook(session);
        session.phase = phase;
        const step = cycle[phase % cycle.length];
        session.frame = step.frame;
        session.hookStep = step;
        session.hookDueAt = elapsed + step.leadMs;
      }
      if (session.hookStep && elapsed >= session.hookDueAt) hook(session);
      session.paints += 1;
      const bytes = FRAMES[session.agent.kind][session.frame](session.paints);
      session.screen.feed(bytes);
      activity.observeAgentActivity(session, bytes);
    }
  };

  // The machine's own log lines (state edges, hot-lane ops) stay out of the
  // probe's output; a shadow error line is looked for afterwards.
  const logged = [];
  const consoleMethods = { log: console.log, warn: console.warn, error: console.error };
  for (const name of Object.keys(consoleMethods)) console[name] = (...args) => logged.push(args.join(" "));
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  const startedAt = Date.now();
  try {
    histogram.enable();
    await new Promise((resolve) => {
      tick(0);
      const timer = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= durationMs) {
          clearInterval(timer);
          resolve();
          return;
        }
        tick(elapsed);
      }, TICK_MS);
    });
    histogram.disable();
  } finally {
    // Teardown: no timer of this pass may fire into the next one.
    for (const session of sessions) {
      session.closed = true;
      clearTimeout(session.screenSampleTimer);
      clearTimeout(session.aiPromptGoneTimer);
      clearTimeout(session.agentShadow?.timer);
      activity.clearAiFinishTimer(session);
      activity.clearAgentNotifyTimer(session);
    }
    await sleep(150); // in-flight samples land (and see `closed`)
    for (const session of sessions) session.screen?.dispose();
    taskStore.flush();
    Object.assign(console, consoleMethods);
  }
  return {
    mode,
    p99Ms: histogram.percentile(99) / 1e6,
    maxMs: histogram.max / 1e6,
    hooks,
    ingests,
    framed: framed.size,
    sampled: sessions.filter((s) => s.aiWorkflowRows !== undefined).length,
    hooked: sessions.filter((s) => s.agentHook || s.agentShadow).length,
    keys: Object.keys(store.snapshot().counts),
    transient: Object.keys(store.snapshot().transient),
    store,
    storeFile: mode === "shadow" ? path.join(passDir, "agent-state-shadow.json") : null,
    sessionIds: sessions.map((s) => s.id),
    shadowErrors: logged.filter((line) => line.includes("[agent-state] shadow error")),
  };
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const fmt = (ms) => ms.toFixed(2);

async function partOne() {
  if (!SCREEN_STATE_ENABLED) {
    console.log("  (screen mirror unavailable — @xterm/headless missing; skipping part 1)");
    return;
  }
  console.log("Part 1: in-process legacy vs shadow (4 terminals, real mirrors)");
  fsCalls.active = true;
  // Unmeasured warm-up of both modes: the first measured pass must not pay
  // the JIT for its mode.
  await runPass("legacy", WARMUP_MS);
  await runPass("shadow", WARMUP_MS);
  const results = [];
  for (const mode of PASSES) {
    results.push(await runPass(mode, PASS_MS));
    await sleep(250);
  }
  fsCalls.active = false;

  const legacy = results.filter((r) => r.mode === "legacy");
  const shadow = results.filter((r) => r.mode === "shadow");
  check(
    "every pass drove all 4 terminals: hooks, state frames and a screen sample each",
    results.every((r) => r.hooks >= AGENTS.length * 2 && r.framed === AGENTS.length && r.sampled === AGENTS.length),
    JSON.stringify(results.map(({ mode, hooks, framed, sampled, ingests }) => ({ mode, hooks, framed, sampled, ingests }))),
  );
  const legacyMedian = median(legacy.map((r) => r.p99Ms));
  const shadowMedian = median(shadow.map((r) => r.p99Ms));
  check(
    `median event-loop p99: shadow - legacy <= ${P99_BUDGET_MS}ms`,
    shadowMedian - legacyMedian <= P99_BUDGET_MS,
    `legacy p99 [${legacy.map((r) => fmt(r.p99Ms)).join(", ")}] median ${fmt(legacyMedian)}ms; ` +
      `shadow p99 [${shadow.map((r) => fmt(r.p99Ms)).join(", ")}] median ${fmt(shadowMedian)}ms; ` +
      `max legacy ${fmt(Math.max(...legacy.map((r) => r.maxMs)))} shadow ${fmt(Math.max(...shadow.map((r) => r.maxMs)))}ms`,
  );
  const adaptersOf = (keys) => new Set(keys.map((key) => parseShadowKey(key)?.adapter));
  check(
    "every shadow pass records at least one key per adapter",
    shadow.every((r) => ADAPTERS.every((adapter) => adaptersOf(r.keys).has(adapter))),
    JSON.stringify(shadow.map((r) => ({ keys: r.keys, transient: r.transient }))),
  );
  check(
    "every shadow pass ran the grace paths: a disagreement counted after GRACE_MS and one ended inside it",
    shadow.every((r) => r.keys.some((key) => parseShadowKey(key)?.agree === false) && r.transient.length > 0),
    JSON.stringify(shadow.map((r) => ({ keys: r.keys, transient: r.transient }))),
  );
  check(
    "no legacy pass records, stores a hook record or opens an episode",
    legacy.every((r) => r.keys.length === 0 && r.transient.length === 0 && r.hooked === 0),
    JSON.stringify(legacy.map((r) => ({ keys: r.keys, hooked: r.hooked }))),
  );
  check(
    "no fs call during any pass has a shadow frame on its stack",
    fsCalls.shadow.length === 0 && fsCalls.total > 0,
    `fs calls seen ${fsCalls.total}; shadow-attributed ${fsCalls.shadow.length}${fsCalls.shadow.length ? `: ${fsCalls.shadow.slice(0, 5).join(" | ")}` : ""}`,
  );
  check(
    "no pass logged a shadow error",
    results.every((r) => r.shadowErrors.length === 0),
    JSON.stringify(results.flatMap((r) => r.shadowErrors).slice(0, 3)),
  );

  // The control: the store's own debounced write (here a flush) IS attributed,
  // so the zero above is not a blind instrument. Its file is the evidence a
  // pass leaves: v1, the shadow's keys, no session id and no fixture text.
  const last = shadow.at(-1);
  fsCalls.active = true;
  fsCalls.shadow = [];
  const flushed = last.store.flush();
  fsCalls.active = false;
  let raw = "";
  try {
    raw = fs.readFileSync(last.storeFile, "utf8");
  } catch {
    /* reported below */
  }
  let doc = null;
  try {
    doc = JSON.parse(raw);
  } catch {
    /* reported below */
  }
  check(
    "control: the shadow store's flush is attributed to the shadow (the instrument sees its fs)",
    flushed.ok === true && fsCalls.shadow.some((line) => line.includes("agent-adapter-state.js")),
    `${fsCalls.shadow.length} attributed: ${fsCalls.shadow.slice(0, 3).join(" | ")}`,
  );
  check(
    "control: the flushed file is a valid v1 shadow file with the pass's keys and no session id or fixture text",
    doc?.version === 1 &&
      validateShadowFile(doc) === true &&
      ADAPTERS.every((adapter) => adaptersOf(Object.keys(doc.counts)).has(adapter)) &&
      !last.sessionIds.some((id) => raw.includes(id)) &&
      !raw.includes(FIXTURE_TEXT) &&
      !raw.includes(tmp),
    raw.slice(0, 400),
  );
}

// --- Part 2: the evidence file through a real server's restart -------------------
async function partTwo() {
  console.log("Part 2: agent-state-shadow.json through a server restart");
  let h = null;
  try {
    h = await bootProbeServer({
      env: {
        SCRIPTORIUM_AGENT_STATE: "shadow",
        REPORT_VIEWER_TASKS: "1",
        REPORT_VIEWER_TASKS_TEST: "1", // exposes /api/tasks/_test/arm-agent + /agent-state
      },
    });
    const base = `http://127.0.0.1:${h.port}`;
    const shadowFile = path.join(h.stateDir, "agent-state-shadow.json");
    const post = (route, body) =>
      fetch(`${base}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body || {}),
      });
    const agentState = async (id) => (await fetch(`${base}/api/tasks/_test/agent-state?id=${id}`)).json();
    const until = async (predicate, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = await predicate();
        if (value) return value;
        if (Date.now() > deadline) return null;
        await sleep(50);
      }
    };
    // The restore barrier (probe-signal-spool's bootReconciled): an unknown
    // type answers "still restoring" until the boot's process-table reconcile
    // settles, then "Agent state is unavailable." on the agent-less restored
    // shell; it mutates nothing on either side.
    const bootReconciled = (id) =>
      until(async () => {
        const res = await post(`/api/terminals/${id}/signal?type=probe-boot-barrier`);
        const body = await res.json().catch(() => ({}));
        if (res.status === 503 && body.error === "Agent state is unavailable.") return true;
        if (!(res.status === 503 && body.error === "Terminal is still restoring.")) {
          throw new Error(`boot barrier on ${id}: unexpected ${res.status} ${JSON.stringify(body)}`);
        }
        return false;
      }, 20_000);
    // One round: arm a fictional Claude (no process), then its waiting and
    // done hooks; each lands an agreeing, hook-sourced key.
    const round = async (id) => {
      const armed = await post("/api/tasks/_test/arm-agent", { id, kind: "claude" });
      const steps = [];
      for (const [type, key] of [
        ["waiting", "claude|waiting|waiting"],
        ["done", "claude|finished|finished"],
      ]) {
        const res = await post(`/api/terminals/${id}/signal?type=${type}`, { last_assistant_message: FIXTURE_TEXT });
        const state = await until(async () => {
          const value = await agentState(id);
          return value.agentShadow?.key === key && value.agentShadow.recorded ? value : null;
        });
        steps.push({ type, status: res.status, state: state || (await agentState(id)) });
      }
      return { armed: armed.status, steps };
    };
    const readFile = () => {
      const raw = fs.readFileSync(shadowFile, "utf8");
      return { raw, doc: JSON.parse(raw) };
    };

    check("the probe server boots in shadow mode", h.logs().includes("[agent-state] mode=shadow"));
    const terminal = await h.createTerminal({ cols: COLS, rows: ROWS });
    // Fixture text on the shell's screen, and the fresh shell's first precmd
    // landed before the test-only arm (a later one would end the armed run).
    const viewer = await connectTerminal(h.port, terminal.id);
    viewer.send(`echo '${FIXTURE_TEXT}'\r`);
    await viewer.waitFor(/Marlow Bay\r?\n/, 8000);
    await viewer.settle(300, 5000);
    viewer.close();
    await sleep(100);

    const first = await round(terminal.id);
    check(
      "boot 1: a waiting then a done hook each record their agreeing key from the hook",
      first.armed === 200 &&
        first.steps.every(
          (s) => s.status === 200 && s.state.agentShadow?.recorded && s.state.agentShadow.fromHooks && s.state.agentHook?.current,
        ),
      JSON.stringify(first),
    );
    await h.stop();
    let one = null;
    try {
      one = readFile();
    } catch (error) {
      check("boot 1's stop writes agent-state-shadow.json", false, error.message);
    }
    if (one) {
      const keys = Object.keys(one.doc.counts || {});
      check(
        "boot 1's file: v1, valid, >= 2 keys incl. both hook-sourced agreements, a since",
        one.doc.version === 1 &&
          validateShadowFile(one.doc) === true &&
          keys.length >= 2 &&
          one.doc.counts["claude|waiting|waiting"]?.fromHooks >= 1 &&
          one.doc.counts["claude|finished|finished"]?.fromHooks >= 1 &&
          typeof one.doc.since === "string",
        one.raw,
      );
      check(
        "boot 1's file holds no terminal id, state dir or fixture text",
        !one.raw.includes(terminal.id) && !one.raw.includes(h.stateDir) && !one.raw.includes(FIXTURE_TEXT),
        one.raw,
      );
    }

    await h.start();
    const reconciled = await bootReconciled(terminal.id);
    const loaded = await agentState(terminal.id);
    check(
      "boot 2 loads the file (status ok, every key) once its restore barrier settles",
      reconciled === true && loaded.store?.status === "ok" && loaded.store.keys === Object.keys(one?.doc.counts || {}).length,
      JSON.stringify(loaded),
    );
    const second = await round(terminal.id);
    check(
      "boot 2: the same round records again",
      second.armed === 200 && second.steps.every((s) => s.status === 200 && s.state.agentShadow?.recorded),
      JSON.stringify(second),
    );
    await h.stop();
    let two = null;
    try {
      two = readFile();
    } catch (error) {
      check("boot 2's stop writes agent-state-shadow.json", false, error.message);
    }
    if (one && two) {
      const grew = Object.entries(one.doc.counts).every(
        ([key, entry]) => two.doc.counts[key]?.n >= entry.n && two.doc.counts[key].first === entry.first,
      );
      check(
        "boot 2's file keeps since and every boot-1 key (same first), and n grew for both agreements",
        two.doc.version === 1 &&
          validateShadowFile(two.doc) === true &&
          two.doc.since === one.doc.since &&
          grew &&
          two.doc.counts["claude|waiting|waiting"]?.n > one.doc.counts["claude|waiting|waiting"].n &&
          two.doc.counts["claude|finished|finished"]?.n > one.doc.counts["claude|finished|finished"].n &&
          !two.raw.includes(terminal.id) &&
          !two.raw.includes(FIXTURE_TEXT),
        `before ${one.raw} after ${two.raw}`,
      );
    }
    check(
      "both stops flushed the store through the lifecycle (no backstop flush of it)",
      !h.logs().includes("backstop flushed agent-state shadow"),
      h.logs().split("\n").filter((line) => line.includes("backstop")).join(" | "),
    );
  } catch (error) {
    check("part 2 ran", false, `${error.stack}\n${h?.logs().slice(-4000) || ""}`);
  } finally {
    const baseDir = h?.baseDir;
    await h?.shutdown();
    if (baseDir) {
      await new Promise((resolve) => {
        const pkill = spawn("pkill", ["-f", baseDir], { stdio: "ignore" });
        pkill.on("exit", resolve);
        pkill.on("error", resolve);
      });
    }
  }
}

try {
  await partOne();
} catch (error) {
  fsCalls.active = false;
  check("part 1 ran", false, error.stack);
}
await partTwo();
fs.rmSync(tmp, { recursive: true, force: true });
finish("probe-agent-state-perf");
