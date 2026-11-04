// Unit probe for the 2026-10-13 `ci` workspace: a Claude root parked on a
// running dynamic workflow showed idle (no green) after a restart.
//
// Claude Code 2.1.288 draws fullscreen with its input box pinned to the
// bottom. In a tall pane the root's "✻ Waiting for 1 dynamic workflow to
// finish" sat 50 rows above the box, so a footer window of the bottom 12 RAW
// rows held only the idle box; the restart's running->idle downgrade was never
// re-promoted. Two fixes, both driven here through the REAL createAgentActivity
// sampling the REAL headless mirror (terminal-screen.js), as the server does:
//   1. the footer window is the bottom 12 NON-BLANK rows (agentFooterLines);
//   2. a workflow row under the input box that MOVES between two samples is
//      live work even with nothing above the box (applyLiveWorkflowSample), and
//      holds the dead-man settle for AI_WORKFLOW_LIVE_HOLD_MS.
// Timings are scaled down and the cases run concurrently. No server boot, no
// network; the temp dir is removed before finish().

import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("probe-workflow");
// config.js reads these at module evaluation: point it at the temp dir and at
// no env file, so a checkout's .env.local can never reach this probe.
process.env.REPORT_VIEWER_STATE_DIR = tmp;
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");

const { createTerminalScreen, SCREEN_STATE_ENABLED } = await import("../terminal-screen.js");
const { createAgentActivity } = await import("../agent-activity.js");
const { createTaskStore } = await import("../task-store.js");
const {
  agentFooterLines,
  classifyAgentFooter,
  agentFooterHasInputChrome,
  agentFooterShowsPendingDialog,
  claudeWorkflowRows,
} = await import("../agent-activity-lib.js");

function done(label) {
  fs.rmSync(tmp, { recursive: true, force: true });
  finish(label);
}

if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing; skipping)");
  done("probe-agent-activity-workflow");
}

const FENCE_MS = 400;
const THROTTLE_MS = 10;
const QUIET_MS = 100;
const HOLD_MS = 900;
const GONE_SPAN_MS = 600; // AI_PROMPT_GONE_MIN_SPAN_MS: well clear of three back-to-back samples
const FOOTER_ROWS = 12;
const COLS = 153;
const ROWS = 60;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(pred, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!pred() && Date.now() < end) await sleep(10);
  return pred();
}

// --- frames (the `ci` capture's shapes, a 60-row pane) -------------------------
const CLEAR = "\x1b[2J\x1b[H";
const at = (row) => `\x1b[${row};1H`;
const rows = (map) => CLEAR + Object.entries(map).map(([r, text]) => at(r) + text).join("");
const RULE = "─".repeat(COLS);
const LAUNCH = {
  1: "⏺ Workflow(Map lessons from the article onto our CI/CD, adversarially check each idea)",
  2: "  ⎿  Running in background · /workflows to monitor and save · medium size (/config)",
  4: "⏺ I've started the workflow. I'll post the ranked list once it finishes.",
};
const WAITING_ROW = { 6: "✻ Waiting for 1 dynamic workflow to finish" };
const LAUNCH_LATER = { 6: "⏺ Workflow(Audit X with 5 agents)", 8: "⏺ Launched. I'll report back when it finishes." };
// Claude's input box at the bottom: rule with its mode label, "❯" row, rule,
// status and mode lines, then the workflow row.
const pill = (stats) => `  ◯ atlas-lessons-brainstorm  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱  ${stats}`;
const box = (stats) => ({
  53: `${"─".repeat(COLS - 13)} ultracode ─`,
  54: "❯ ",
  55: RULE,
  56: "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 89% left · 📁 APP",
  57: "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
  59: pill(stats),
});
const tick = (s) => `10/12 · 41m${String(s).padStart(2, "0")}s · ↓ 2.3m tokens`;
const DIALOG = {
  40: RULE,
  41: ' Bash command · from the "atlas-lessons-brainstorm" workflow',
  44: " Do you want to proceed?",
  45: " ❯ 1. Yes",
  46: "   2. No",
  48: " Esc to cancel · Tab to amend",
};
const FRAMES = {
  // The `ci` screen: the parked root's row 47 rows above the box.
  ciWaiting: rows({ ...LAUNCH, ...WAITING_ROW, ...box(tick(15)) }),
  // The root resumed below its parked row.
  ciResumed: rows({ ...LAUNCH, ...WAITING_ROW, 8: "✻ Cogitating… (esc to interrupt · 3s)", ...box(tick(16)) }),
  // An earlier turn's abort still in view above a held root (no move).
  staleInterrupt: rows({ 1: "❯ audit it", 2: "  ⎿  Interrupted · What should Claude do instead?", 4: "❯ use a small workflow", ...LAUNCH_LATER, ...box(tick(16)) }),
  // The turn that launched the workflow ended on nothing (no waiting row).
  idle15: rows({ ...LAUNCH, ...box(tick(15)) }),
  idle16: rows({ ...LAUNCH, ...box(tick(16)) }),
  idle17: rows({ ...LAUNCH, ...box(tick(17)) }),
  idle18: rows({ ...LAUNCH, ...box(tick(18)) }),
  // A finished workflow's row, frozen for its 30s linger.
  frozen: rows({ ...LAUNCH, 6: "⏺ Here is the ranked list.", 8: "✻ Worked for 2m 10s", ...box("12/12 · 47m29s · ↓ 2.5m tokens") }),
  // Esc on the root while its workflow runs.
  interrupted16: rows({ ...LAUNCH, 50: "  ⎿  Interrupted · What should Claude do instead?", ...box(tick(16)) }),
  interrupted17: rows({ ...LAUNCH, 50: "  ⎿  Interrupted · What should Claude do instead?", ...box(tick(17)) }),
  // A permission request deferred while a draft is typed: still pending.
  deferred16: rows({ ...LAUNCH, 51: "  Waiting for permission…", ...box(tick(16)), 54: "❯ also check" }),
  deferred17: rows({ ...LAUNCH, 51: "  Waiting for permission…", ...box(tick(17)), 54: "❯ also check" }),
  // The same deferral under the root's parked row: the dialog still pending.
  deferredParked: rows({ ...LAUNCH, ...WAITING_ROW, 51: "  Waiting for permission…", ...box(tick(16)), 54: "❯ also check" }),
  // The workflow failed (or was stopped): its row froze short of N/N, and its
  // result woke the root's own turn.
  wokenFailed: rows({ ...LAUNCH, 6: "⏺ The workflow failed: 2 of 12 agents errored.", 8: "✻ Cogitating… (esc to interrupt · 3s)", ...box(tick(16)) }),
  // The workflow agent's permission dialog in the root TUI (no input box).
  dialog: rows({ ...LAUNCH, ...DIALOG }),
  // The same dialog under the root's parked row.
  dialogParked: rows({ ...LAUNCH, ...WAITING_ROW, ...DIALOG }),
  // A top-down repaint caught halfway, with no synchronized update: the
  // finished workflow's stale parked row is painted, the rest not yet.
  painting: rows({ ...LAUNCH, ...WAITING_ROW, 8: "⏺ The workflow finished. I'll join its labels back to the rows" }),
  // A workflow between phases: its row at N/N until the next agents start.
  phaseDone: rows({ ...LAUNCH, ...box("12/12 · 41m20s · ↓ 2.4m tokens") }),
  // "?" in the empty box: the shortcuts panel replaces the chrome and rows.
  helpPanel: rows({
    ...LAUNCH,
    53: `${"─".repeat(COLS - 13)} ultracode ─`,
    54: "❯ ?",
    55: RULE,
    56: "  ! for shell mode        double tap esc to clear input      shift + tab to auto-accept edits",
    57: "  / for commands          ctrl + o for verbose output        ctrl + t to toggle tasks",
  }),
  // Esc on the turn the finished workflow's result woke: the row is at N/N.
  interruptedDone: rows({ ...LAUNCH, 50: "  ⎿  Interrupted · What should Claude do instead?", ...box("12/12 · 47m29s · ↓ 2.5m tokens") }),
};
const LINES = {};
for (const [name, bytes] of Object.entries(FRAMES)) {
  const screen = createTerminalScreen({ cols: COLS, rows: ROWS });
  screen.feed(bytes);
  LINES[name] = (await screen.readViewport()).lines;
  screen.dispose();
}
// Exactly what runAgentScreenSample computes.
const footerOf = (name) => agentFooterLines(LINES[name], FOOTER_ROWS).join("\n");
const sampleOf = (name) => ({
  verdict: classifyAgentFooter(footerOf(name)),
  chrome: agentFooterHasInputChrome(LINES[name].join("\n"), { footerRows: FOOTER_ROWS }),
  pending: agentFooterShowsPendingDialog(footerOf(name)),
  rows: claudeWorkflowRows(LINES[name]).length,
});
const fixture = (name, want) => {
  const got = sampleOf(name);
  check(
    `fixture: ${name} → ${JSON.stringify(want)}`,
    Object.entries(want).every(([k, v]) => got[k] === v),
    JSON.stringify(got),
  );
};
check(
  "fixture: the ci screen's bottom 12 RAW rows read idle (the bug)",
  classifyAgentFooter(LINES.ciWaiting.slice(-FOOTER_ROWS).join("\n")) === "idle",
);
fixture("ciWaiting", { verdict: "busy", chrome: true, rows: 1 });
fixture("idle15", { verdict: "idle", chrome: true, pending: false, rows: 1 });
fixture("frozen", { verdict: "idle", chrome: true, rows: 1 });
fixture("interrupted16", { verdict: "interrupted", chrome: true, rows: 1 });
fixture("deferred16", { verdict: "idle", chrome: false, rows: 1 });
fixture("deferredParked", { verdict: "busy", pending: true, rows: 1 });
fixture("wokenFailed", { verdict: "busy", chrome: true, rows: 1 });
fixture("dialog", { verdict: "waiting", chrome: false, rows: 0 });
fixture("dialogParked", { verdict: "waiting", chrome: false, rows: 0 });
fixture("interruptedDone", { verdict: "interrupted", chrome: true, rows: 1 });
fixture("helpPanel", { verdict: "idle", chrome: true, rows: 0 });
fixture("ciResumed", { verdict: "busy", chrome: true, rows: 1 });
fixture("staleInterrupt", { verdict: "interrupted", chrome: true, rows: 1 });

// --- the activity machine under test ------------------------------------------
const terminals = new Map();
const taskStore = createTaskStore({
  stateDir: path.join(tmp, "tasks"),
  config: { saveDebounceMs: 5 },
  logger: { log() {}, warn() {}, error() {} },
});
const cards = [];
const resolves = [];
const notificationStore = {
  ingest: (source, partials) => partials.forEach((p) => cards.push({ id: `${source}:${p.localId}`, type: p.type })),
  resolve: (id, reason) => resolves.push({ id, reason }),
  get: () => null,
};
function noop() {}
const activity = createAgentActivity({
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
  constants: {
    AI_SIGNAL_FENCE_MS: FENCE_MS,
    AI_FINISH_QUIET_MS: QUIET_MS,
    AI_FINISH_FALLBACK_MS: QUIET_MS,
    AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0,
    SCREEN_FOOTER_ROWS: FOOTER_ROWS,
    SCREEN_SAMPLE_THROTTLE_MS: THROTTLE_MS,
    HOT_LANE_FLOOR_MAX_AGE_MS: 900_000,
    AI_HISTORY_RECALL_MS: 1000,
    AI_PROMPT_GONE_MIN_SPAN_MS: GONE_SPAN_MS,
    AI_PROMPT_LATE_SIGNAL_MS: 200,
    AI_WORKFLOW_LIVE_HOLD_MS: HOLD_MS,
  },
  isShuttingDown: () => true, // keeps updateSleepInhibitor from spawning caffeinate
  taskStore,
  notificationStore,
  workspaceStore: null,
});

let seq = 0;
function newSession(state = "idle") {
  seq += 1;
  const id = `probe-workflow-${seq}`;
  const session = {
    id,
    cwd: tmp,
    activity: { state },
    aiSession: { command: "claude --dangerously-skip-permissions", kind: "claude" },
    frame: "idle15",
  };
  // `sync`: the read lands inside an open synchronized update. `cursorRow`
  // (an alternate-buffer read): where the cursor sits, null for an inline one.
  session.screen = {
    broken: false,
    disposed: false,
    readViewport: async () => ({
      lines: LINES[session.frame],
      syncOutput: session.sync === true,
      alt: Number.isInteger(session.cursorRow),
      cursorRow: session.cursorRow ?? 0,
      cursorCol: session.cursorCol ?? 2,
    }),
  };
  terminals.set(id, session);
  return session;
}
// New output with `frame` now on screen → one throttled screen sample.
async function show(session, frame) {
  session.frame = frame;
  activity.observeAgentActivity(session, "\x1b[0m");
  await sleep(THROTTLE_MS + 30);
}
async function showAll(session, ...frames) {
  for (const frame of frames) await show(session, frame);
}
const ageSignal = (session) => { session.aiSignalAt = Date.now() - 10 * FENCE_MS; };
const state = (session) => session.activity.state;
const supersededCards = (session) => resolves.filter((r) => r.id === `agent:${session.id}` && r.reason === "superseded").length;
const finishedCards = (session) => cards.filter((c) => c.id === `agent:${session.id}` && c.type === "work-complete").length;
const hotItem = (session) => taskStore.get(`hot:${session.id}`);
const questionOpen = (session) => {
  const item = hotItem(session);
  return Boolean(item && item.hotType === "waiting-for-input" && item.state === "open");
};

const cases = [];

// A. THE INCIDENT, fix 1: a restart downgraded the parked root to idle; its
//    "Waiting for 1 dynamic workflow" row sits far above the box.
cases.push(async (check) => {
  const session = newSession("idle");
  await show(session, "ciWaiting");
  check("A: restored idle + the ci screen → running (source screen)",
    state(session) === "running" && session.activity.source === "screen", JSON.stringify(session.activity));
});

// B. Fix 2: nothing above the box, only the workflow row ticking.
cases.push(async (check) => {
  const session = newSession("idle");
  await show(session, "idle15");
  check("B: one look at a workflow row → still idle", state(session) === "idle");
  await show(session, "idle16");
  check("B: the row's elapsed ticked → running (source screen)",
    state(session) === "running" && session.activity.source === "screen", JSON.stringify(session.activity));
  check("B: no Work-completed card on promotion", finishedCards(session) === 0);
});

// C. A finished workflow's frozen row (its 30s linger) never promotes.
cases.push(async (check) => {
  const session = newSession("finished");
  await showAll(session, "frozen", "frozen", "frozen", "frozen");
  check("C: finished + a frozen row repainted → stays finished", state(session) === "finished");
  const idle = newSession("idle");
  await showAll(idle, "idle15", "idle15", "idle15");
  check("C: idle + an unchanged row repainted → stays idle", state(idle) === "idle");
});

// D. The root's turn ended ("done" Stop, no waiting row) while its workflow
//    runs: not inside the post-signal fence, then promoted.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.applyAgentSignal(session, "running");
  activity.applyAgentSignal(session, "done");
  check("D: the root's Stop settles it", state(session) === "finished", state(session));
  await showAll(session, "idle15", "idle16");
  check("D: a moving row inside the post-signal fence → stays finished", state(session) === "finished");
  ageSignal(session);
  await show(session, "idle17");
  check("D: past the fence, the row still moving → running", state(session) === "running", state(session));
});

// E. A pending dialog (deferred while typing) and an open wait are never
//    touched; a done confirmation in flight keeps its decision.
cases.push(async (check) => {
  const deferred = newSession("idle");
  await showAll(deferred, "deferred16", "deferred17");
  check("E: a deferred permission row + a moving row → stays idle", state(deferred) === "idle");

  const waiting = newSession("idle");
  activity.applyAgentSignal(waiting, "running");
  ageSignal(waiting);
  await show(waiting, "dialog");
  check("E: the workflow agent's dialog → waiting", state(waiting) === "waiting", state(waiting));
  ageSignal(waiting);
  // Inside the prompt-gone span the moved rows reach the workflow path, which
  // must leave the wait to the prompt-gone exit.
  await showAll(waiting, "idle16", "idle17", "idle18");
  check("E: answered samples with a moving row, inside the prompt-gone span → still waiting",
    state(waiting) === "waiting", state(waiting));
  check("E: the prompt-gone exit still ends it → running",
    (await until(() => state(waiting) !== "waiting")) && state(waiting) === "running", state(waiting));

  const pending = newSession("finished");
  pending.aiPendingDone = { at: Date.now() };
  await showAll(pending, "idle15", "idle16", "idle17");
  check("E: a pending done confirmation → no promotion", state(pending) === "finished");
});

// F. Esc on the root while its workflow runs: the abort transient must not
//    settle a run the workflow is still doing.
cases.push(async (check) => {
  const session = newSession("idle");
  await showAll(session, "idle15", "idle16");
  check("F: promoted by the moving row", state(session) === "running");
  ageSignal(session);
  await showAll(session, "interrupted16", "interrupted17");
  check("F: interrupted root + a moving row → stays running", state(session) === "running", state(session));
});

// G. The dead-man settle waits AI_WORKFLOW_LIVE_HOLD_MS past the last move,
//    then fires once the row stops.
cases.push(async (check) => {
  const session = newSession("idle");
  await showAll(session, "idle15", "idle16");
  const lastMove = session.aiWorkflowLive?.at;
  check("G: promoted", state(session) === "running" && Number.isFinite(lastMove));
  await sleep(QUIET_MS * 4);
  check("G: well past the quiet window, inside the hold → still running", state(session) === "running");
  // Frozen repaints re-arm the timer, but never past the hold.
  await showAll(session, "idle16", "idle16");
  check("G: the row stopped → settles once the hold ends",
    (await until(() => state(session) !== "running", HOLD_MS + 2000)) &&
      session.aiWorkflowLive?.at === lastMove &&
      Date.now() - lastMove >= HOLD_MS,
    `${state(session)} after ${Date.now() - lastMove}ms`);
});

// H. Rows compare only within one agent invocation: a new aiSession's first
//    look is a first look.
cases.push(async (check) => {
  const session = newSession("idle");
  await show(session, "idle15");
  session.aiSession = { command: "claude --resume", kind: "claude" };
  await show(session, "idle16");
  check("H: a new invocation's first sample → stays idle", state(session) === "idle");
  await show(session, "idle17");
  check("H: its second, moved → running", state(session) === "running");
});

// I. The root's Stop asked a question while its workflow ran (or a dialog
//    was up); a restart downgraded the wait to idle, the WAKE item stays
//    open. The workflow working turns the tab green, but neither the moving
//    row nor the parked row is the user answering: the item stays open until
//    the root's own next turn.
const restoredQuestion = () => {
  const session = newSession("idle");
  activity.applyAgentSignal(session, "running");
  activity.applyAgentSignal(session, "waiting"); // the Stop's question (message origin)
  const opened = state(session) === "waiting" && questionOpen(session);
  session.activity = { ...session.activity, state: "idle" }; // restoreTerminalSessions
  session.aiSignalAt = 0; // memory-only, gone after the restart
  return { session, opened };
};
cases.push(async (check) => {
  const { session, opened } = restoredQuestion();
  check("I: the question opens a WAKE item", opened);
  const supersededBefore = supersededCards(session);
  await showAll(session, "idle15", "idle16", "idle17");
  check("I: restored idle + a moving row → running, the question still open",
    state(session) === "running" && questionOpen(session), `${state(session)} ${JSON.stringify(hotItem(session)?.state)}`);
  check("I: the question's agent card is not resolved as superseded",
    supersededCards(session) === supersededBefore, `${supersededBefore} -> ${supersededCards(session)}`);
  await showAll(session, "ciWaiting", "ciWaiting");
  check("I: running + the parked row → the question still open",
    state(session) === "running" && questionOpen(session), state(session));
  await show(session, "ciResumed");
  check("I: the root's own next turn (a spinner) clears it",
    state(session) === "running" && !questionOpen(session), `${state(session)} open=${questionOpen(session)}`);

  const parked = restoredQuestion().session;
  await showAll(parked, "ciWaiting", "ciWaiting");
  check("I: restored idle + the parked row → running, the question still open",
    state(parked) === "running" && questionOpen(parked), `${state(parked)} open=${questionOpen(parked)}`);
});

// J. The same question, no restart: the parked row in a tall pane must not
//    end the wait; a dialog's wait still ends on it.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.applyAgentSignal(session, "running");
  activity.applyAgentSignal(session, "waiting");
  ageSignal(session);
  await showAll(session, "ciWaiting", "ciWaiting", "ciWaiting");
  check("J: a question wait + the parked row → stays waiting, the item open",
    state(session) === "waiting" && questionOpen(session), state(session));

  const dialog = newSession("idle");
  activity.applyAgentSignal(dialog, "running");
  ageSignal(dialog);
  await show(dialog, "dialog");
  check("J: the workflow agent's dialog → waiting", state(dialog) === "waiting", state(dialog));
  ageSignal(dialog);
  await show(dialog, "ciWaiting");
  check("J: one sample of the dialog gone → still waiting (the prompt-gone streak)", state(dialog) === "waiting", state(dialog));
  check("J: the dialog gone, the root parked → running once the streak spans",
    await until(() => state(dialog) === "running", GONE_SPAN_MS * 3), state(dialog));
});

// O. A workflow agent's permission dialog under the root's parked row: the
//    dialog is what waits on the user. A Notification-opened wait stays open
//    while it is up; answered, the parked root's wait ends.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.applyAgentSignal(session, "running");
  ageSignal(session);
  activity.applyAgentSignal(session, "waiting", { waitOrigin: "prompt" }); // Notification(permission_prompt)
  ageSignal(session);
  await showAll(session, "dialogParked", "dialogParked", "dialogParked");
  check("O: the dialog under the parked row → still waiting, the item open",
    state(session) === "waiting" && questionOpen(session), `${state(session)} open=${questionOpen(session)}`);
  await show(session, "ciWaiting");
  check("O: answered, the root still parked → running, the item cleared",
    (await until(() => state(session) === "running", GONE_SPAN_MS * 3)) && !questionOpen(session),
    `${state(session)} open=${questionOpen(session)}`);
});

// P. The hold ends with the workflow: once the box shows no unfinished row,
//    an Esc on the turn its result woke is a real abort, not a fake
//    "Work completed" when the dead-man settle fires.
cases.push(async (check) => {
  const session = newSession("idle");
  await showAll(session, "idle15", "idle16");
  check("P: promoted by the moving row", state(session) === "running" && Boolean(session.aiWorkflowLive));
  await show(session, "frozen");
  check("P: one sample of the row at N/N → the hold stays (a workflow between phases looks the same)",
    Boolean(session.aiWorkflowLive));
  await show(session, "frozen");
  check("P: two whole samples at N/N under the box → the hold ends", session.aiWorkflowLive === null);
  await showAll(session, "interruptedDone", "interruptedDone");
  await sleep(HOLD_MS + 200);
  check("P: Esc on the woken turn → idle, no Work-completed card",
    state(session) === "idle" && finishedCards(session) === 0, `${state(session)} cards=${finishedCards(session)}`);
});

// R. The hold survives a workflow between phases (N/N for one sample, then
//    more agents) and the "?" shortcuts panel hiding the rows.
cases.push(async (check) => {
  const session = newSession("idle");
  await showAll(session, "idle15", "idle16");
  check("R: promoted by the moving row", state(session) === "running" && Boolean(session.aiWorkflowLive));
  await showAll(session, "phaseDone", "idle17");
  check("R: N/N once, then moving again → the hold stays", Boolean(session.aiWorkflowLive));
  await showAll(session, "helpPanel", "helpPanel", "helpPanel");
  check("R: the shortcuts panel hides the rows → the hold stays", Boolean(session.aiWorkflowLive));
});

// S. After a restart a workflow agent's dialog opens over the root's still
//    open question: answering the dialog does not answer the question.
cases.push(async (check) => {
  const { session } = restoredQuestion();
  await showAll(session, "ciWaiting", "ciWaiting");
  check("S: promoted, the question open", state(session) === "running" && questionOpen(session), state(session));
  ageSignal(session);
  activity.applyAgentSignal(session, "waiting", { waitOrigin: "prompt" }); // the dialog's Notification
  check("S: the dialog wait counts as the question's (message origin)",
    state(session) === "waiting" && session.aiWaitOrigin === "message", `${state(session)} ${session.aiWaitOrigin}`);
  ageSignal(session);
  await showAll(session, "dialogParked", "ciWaiting", "ciWaiting");
  check("S: the dialog answered, the root parked → still waiting, the question open",
    state(session) === "waiting" && questionOpen(session), `${state(session)} open=${questionOpen(session)}`);
});

// T. A dialog's wait over the parked root ends on the prompt-gone proof only:
//    not while the dialog is deferred behind a draft ("Waiting for
//    permission…" above the box), nor while it was never on screen (Claude
//    hides it while the user's `!cmd` runs, the box and the parked row up).
cases.push(async (check) => {
  const deferred = newSession("idle");
  activity.applyAgentSignal(deferred, "running");
  ageSignal(deferred);
  activity.applyAgentSignal(deferred, "waiting", { waitOrigin: "prompt" });
  ageSignal(deferred);
  await show(deferred, "dialogParked");
  await showAll(deferred, "deferredParked", "deferredParked", "deferredParked");
  await sleep(GONE_SPAN_MS + 200);
  await show(deferred, "deferredParked");
  check("T: the dialog deferred under the parked root → still waiting, the item open",
    state(deferred) === "waiting" && questionOpen(deferred), `${state(deferred)} open=${questionOpen(deferred)}`);

  const hidden = newSession("idle");
  activity.applyAgentSignal(hidden, "running");
  ageSignal(hidden);
  activity.applyAgentSignal(hidden, "waiting", { waitOrigin: "prompt" }); // never on screen
  ageSignal(hidden);
  await showAll(hidden, "ciWaiting", "ciWaiting", "ciWaiting");
  await sleep(GONE_SPAN_MS + 200);
  await show(hidden, "ciWaiting");
  check("T: a dialog never on screen, the parked root and its box up → still waiting",
    state(hidden) === "waiting" && questionOpen(hidden), `${state(hidden)} open=${questionOpen(hidden)}`);
  await showAll(hidden, "dialogParked", "ciWaiting");
  check("T: seen, then answered → running, the item cleared",
    (await until(() => state(hidden) === "running", GONE_SPAN_MS * 3)) && !questionOpen(hidden),
    `${state(hidden)} open=${questionOpen(hidden)}`);
});

// U. A failed or stopped workflow's row freezes short of N/N, so its hold
//    outlives it; Esc on the root's turn its result woke is still an abort,
//    not a fake "Work completed" when the dead-man settle fires.
cases.push(async (check) => {
  const session = newSession("idle");
  await showAll(session, "idle15", "idle16");
  check("U: promoted by the moving row", state(session) === "running" && Boolean(session.aiWorkflowLive));
  await showAll(session, "wokenFailed", "wokenFailed");
  check("U: the woken turn, the row frozen at 10/12 → running, the hold kept",
    state(session) === "running" && Boolean(session.aiWorkflowLive), state(session));
  await showAll(session, "interrupted16", "interrupted16");
  check("U: Esc on the woken turn → idle", state(session) === "idle", state(session));
  await sleep(HOLD_MS + 200);
  check("U: no Work-completed card", state(session) === "idle" && finishedCards(session) === 0,
    `${state(session)} cards=${finishedCards(session)}`);
});

// V. A restart inside a workflow agent's dialog wait: the item is the
//    dialog's (hotWaitOrigin persists in the registry), so answering it after
//    the restart clears it and supersedes its card, and the workflow's next
//    dialog is a dialog wait again. An item of unknown origin (opened before
//    the field existed) still counts as a question.
const restoredDialog = (origin) => {
  const session = newSession("idle");
  activity.applyAgentSignal(session, "running");
  ageSignal(session);
  activity.applyAgentSignal(session, "waiting", { waitOrigin: "prompt" }); // Notification(permission_prompt)
  const opened = state(session) === "waiting" && questionOpen(session) && session.hotWaitOrigin === "prompt";
  // restoreTerminalSessions: the registry's fields only.
  Object.assign(session, {
    activity: { ...session.activity, state: "idle" },
    aiSignalAt: null,
    aiSignalHold: false,
    aiWaitOrigin: null,
    aiPreWait: null,
    aiWaitSighted: false,
    hotWaitOrigin: origin,
  });
  return { session, opened };
};
cases.push(async (check) => {
  const { session, opened } = restoredDialog("prompt");
  check("V: the dialog's Notification opens a WAKE item of prompt origin", opened);
  const supersededBefore = supersededCards(session);
  await showAll(session, "dialogParked", "ciWaiting", "ciWaiting");
  check("V: answered after the restart, the root parked → running, the dialog's item cleared",
    state(session) === "running" && !questionOpen(session), `${state(session)} open=${questionOpen(session)}`);
  check("V: the dialog's card resolved as superseded", supersededCards(session) > supersededBefore,
    `${supersededBefore} -> ${supersededCards(session)}`);
  ageSignal(session);
  activity.applyAgentSignal(session, "waiting", { waitOrigin: "prompt" });
  check("V: the workflow's next dialog is a dialog wait",
    state(session) === "waiting" && session.aiWaitOrigin === "prompt", `${state(session)} ${session.aiWaitOrigin}`);
  ageSignal(session);
  await showAll(session, "dialogParked", "ciWaiting");
  check("V: that dialog answered → running",
    await until(() => state(session) === "running", GONE_SPAN_MS * 3), state(session));

  const fromIdle = restoredDialog("prompt").session;
  ageSignal(fromIdle);
  activity.applyAgentSignal(fromIdle, "waiting", { waitOrigin: "prompt" }); // another agent's dialog, the tab idle
  ageSignal(fromIdle);
  await showAll(fromIdle, "dialogParked", "ciWaiting");
  check("V: a dialog wait opened over the restored idle tab, answered under the parked root → running",
    await until(() => state(fromIdle) === "running", GONE_SPAN_MS * 3), state(fromIdle));

  const legacy = restoredDialog(null).session;
  await showAll(legacy, "dialogParked", "ciWaiting", "ciWaiting");
  check("V: an item of unknown origin is kept as a question",
    state(legacy) === "running" && questionOpen(legacy), `${state(legacy)} open=${questionOpen(legacy)}`);
});

// W. An item the user woke from sleep is their reminder (manual clear), not
//    the agent's question: a workflow dialog opening over it is a dialog wait.
cases.push(async (check) => {
  const { session } = restoredQuestion();
  taskStore.sleep(`hot:${session.id}`, { date: Date.now() + 3_600_000 });
  taskStore.wake(`hot:${session.id}`);
  check("W: the woken item is open, manual clear",
    questionOpen(session) && hotItem(session)?.hotClear === "manual", JSON.stringify(hotItem(session)?.hotClear));
  await showAll(session, "ciWaiting", "ciWaiting");
  ageSignal(session);
  activity.applyAgentSignal(session, "waiting", { waitOrigin: "prompt" });
  check("W: a dialog over it is a dialog wait",
    state(session) === "waiting" && session.aiWaitOrigin === "prompt", `${state(session)} ${session.aiWaitOrigin}`);
});

// K. A held root (its Stop reported the running workflow) with an earlier
//    turn's "Interrupted" row still in view: not an abort.
cases.push(async (check) => {
  const session = newSession("idle");
  activity.applyAgentSignal(session, "running");
  check("K: the Stop holds the root", state(session) === "running" && session.aiSignalHold === true);
  ageSignal(session);
  await showAll(session, "staleInterrupt", "staleInterrupt", "staleInterrupt");
  check("K: held + a stale Interrupted row, the row not moving → stays running", state(session) === "running", state(session));

  const live = newSession("idle");
  await showAll(live, "idle15", "idle16");
  check("K: promoted by the moving row (no hold)", state(live) === "running" && !live.aiSignalHold);
  ageSignal(live);
  await showAll(live, "staleInterrupt", "staleInterrupt");
  check("K: inside the workflow hold, a stale Interrupted row → stays running", state(live) === "running", state(live));
});

// M. The hold belongs to the invocation whose row moved, and only to a run
//    with evidence.
cases.push(async (check) => {
  const session = newSession("idle");
  await showAll(session, "idle15", "idle16");
  check("M: promoted", state(session) === "running");
  session.aiSession = { command: "claude --resume", kind: "claude" };
  await show(session, "idle16"); // the new invocation's idle sample re-arms the settle
  check("M: a new invocation settles on the quiet window, not the old hold",
    (await until(() => state(session) !== "running", HOLD_MS / 2)) && state(session) !== "running", state(session));
});

// N. Reads inside a synchronized update never record rows.
cases.push(async (check) => {
  const session = newSession("idle");
  await show(session, "idle15");
  session.sync = true;
  await showAll(session, "idle16", "idle17");
  check("N: moving rows read mid-repaint → stays idle", state(session) === "idle");
  session.sync = false;
  await show(session, "idle18");
  check("N: the next whole frame compares with the last whole one → running", state(session) === "running", state(session));
});

// Q. Without a synchronized update, an alternate-buffer frame caught
//    mid-repaint (the cursor on its last painted row, blank rows below) reads
//    its raw bottom rows and records no workflow rows; a whole frame parks the
//    cursor in the input box, above the chrome, its bottom row blank or not.
cases.push(async (check) => {
  const session = newSession("idle");
  session.cursorRow = 7; // after the text of row 8, still being painted
  session.cursorCol = 63;
  await showAll(session, "painting", "painting");
  check("Q: a half-painted frame never climbs to the stale parked row → stays idle", state(session) === "idle", state(session));
  session.cursorRow = 53; // the "❯" row
  await show(session, "idle15");
  session.cursorRow = 58; // after the workflow row's text, painted last
  session.cursorCol = 70;
  await showAll(session, "idle16", "idle17");
  check("Q: workflow rows read mid-repaint → stays idle", state(session) === "idle", state(session));
  session.cursorRow = 53;
  session.cursorCol = 2;
  await show(session, "idle18");
  check("Q: the next whole frame (cursor in the box) compares with the last whole one → running",
    state(session) === "running", state(session));
  const climbs = newSession("idle");
  climbs.cursorRow = 53;
  await show(climbs, "ciWaiting");
  check("Q: the ci screen as a whole frame (bottom row blank) still climbs to the parked row → running",
    state(climbs) === "running", state(climbs));
});

const results = await Promise.all(
  cases.map(async (run) => {
    const recorded = [];
    await run((name, ok, detail = "") => recorded.push([name, ok, detail]));
    return recorded;
  }),
);
for (const recorded of results) for (const [name, ok, detail] of recorded) check(name, ok, detail);

for (const session of terminals.values()) {
  activity.clearAiFinishTimer(session);
  if (session.aiPromptGoneTimer) clearTimeout(session.aiPromptGoneTimer);
  session.closed = true;
}
done("probe-agent-activity-workflow");
