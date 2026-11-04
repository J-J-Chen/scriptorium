#!/usr/bin/env node
// probe-agent-done-confirmation.mjs — PURE unit for the agent done-confirmation
// fence. Two layers:
//   1. decidePendingDone — the pure branch selector: the action/delay table per
//      (mode, verdict, provider), incl. providerExitProven→idle, fresh-idle skew,
//      waiting-outranks-cursor-settle, busy-under-cursor-settle re-arms.
//   2. createDoneConfirmation — the scheduler: persistence-failure rollback and an
//      end-to-end commit through injected timers/activity (no real timers, no fs),
//      plus the lazy-mirror read path (item 10): the grid read goes through the
//      injected accessor, and a pending splice is waited out in bounded re-arms.
import {
  decidePendingDone,
  createDoneConfirmation,
  unseededMirrorGuard,
} from "../agent-done-confirmation.js";
import { check, finish } from "./probe-lib.mjs";

// Probe-local timing constants (values are arbitrary; the probe asserts the module
// returns THESE, so production values can move without breaking the table).
const C = {
  AI_SIGNAL_FENCE_MS: 2500,
  AI_FINISH_FALLBACK_MS: 45000,
  CURSOR_TURN_SETTLE_MS: 60000,
  SCREEN_FOOTER_ROWS: 12,
  CLAUDE_STALE_STOP_PROVIDER_SKEW_MS: 2500,
};
const RECHECK_MS = 500; // CLAUDE_STALE_STOP_RECHECK_MS, module-internal
const PENDING_AT = 1000;
// A provider record is "fresh" when statusUpdatedAt >= pendingAt - skew.
const FRESH_AT = PENDING_AT - C.CLAUDE_STALE_STOP_PROVIDER_SKEW_MS; // boundary (>=)
const STALE_AT = FRESH_AT - 1; // just past the skew window

function decide(mode, verdict, { provider = null, provesWork = false, p = {} } = {}) {
  return decidePendingDone({
    terminalId: "t1",
    mode,
    verdict,
    provider,
    providerProvesWork: provesWork,
    pending: { pendingAt: PENDING_AT, providerExitProven: false, strictRechecks: 0, ...p },
    constants: C,
  });
}

// ---------------------------------------------------------------------------
// decidePendingDone: default mode
// ---------------------------------------------------------------------------
{
  check("default/idle → commit", decide("default", "idle").action === "commit");
  check("default/unknown → commit", decide("default", "unknown").action === "commit");
  // A plain waiting footer is only special under cursor-turn-settle.
  check("default/waiting → commit (waiting is not special outside cursor settle)",
    decide("default", "waiting").action === "commit");
  check("default/busy → cursor-hold-or-verdict (busy)", (() => {
    const d = decide("default", "busy");
    return d.action === "cursor-hold-or-verdict" && d.effectiveVerdict === "busy";
  })());
  check("default/background → cursor-hold-or-verdict (background)", (() => {
    const d = decide("default", "background");
    return d.action === "cursor-hold-or-verdict" && d.effectiveVerdict === "background";
  })());
}

// ---------------------------------------------------------------------------
// providerExitProven forces idle (every mode; shown via default)
// ---------------------------------------------------------------------------
{
  const d = decide("default", "busy", { p: { providerExitProven: true } });
  check("providerExitProven forces idle → busy becomes commit", d.action === "commit" && d.effectiveVerdict === "idle");
}

// ---------------------------------------------------------------------------
// decidePendingDone: cursor-turn-settle mode
// ---------------------------------------------------------------------------
{
  check("cursor-settle/waiting → clear-and-waiting (waiting outranks settle)",
    decide("cursor-turn-settle", "waiting").action === "clear-and-waiting");
  check("cursor-settle/busy → rearm-settle (busy re-arms)",
    decide("cursor-turn-settle", "busy").action === "rearm-settle");
  check("cursor-settle/background → rearm-settle",
    decide("cursor-turn-settle", "background").action === "rearm-settle");
  check("cursor-settle/idle → commit", decide("cursor-turn-settle", "idle").action === "commit");
}

// ---------------------------------------------------------------------------
// decidePendingDone: stale-background mode (needs provider)
// ---------------------------------------------------------------------------
{
  // Fresh idle provider corroborates an idle footer → commit (+ recovery log).
  const corr = decide("stale-background", "idle", { provider: { status: "idle", statusUpdatedAt: FRESH_AT } });
  check("stale-bg: fresh idle + idle footer → commit (skew boundary accepted)", corr.action === "commit");
  check("stale-bg: corroborated logs 'recovered completion'",
    corr.logs.some((l) => l.message.includes("recovered completion from stale Claude background-task metadata")));

  // Idle provider one ms past the skew window is NOT fresh → uncorroborated → recheck.
  const rc = decide("stale-background", "idle", { provider: { status: "idle", statusUpdatedAt: STALE_AT } });
  check("stale-bg: idle provider past skew → rearm-recheck @500", rc.action === "rearm-recheck" && rc.delayMs === RECHECK_MS);

  // After the recheck budget is spent → durable bounded settle.
  const ef = decide("stale-background", "idle", {
    provider: { status: "idle", statusUpdatedAt: STALE_AT },
    p: { strictRechecks: 2 },
  });
  check("stale-bg: rechecks exhausted → enter-fallback @AI_FINISH_FALLBACK_MS",
    ef.action === "enter-fallback" && ef.delayMs === C.AI_FINISH_FALLBACK_MS);
  check("stale-bg: enter-fallback warns 'using bounded settle'",
    ef.logs.some((l) => l.level === "warn" && l.message.includes("using bounded settle")));

  // Fresh working provider proves live work → retain (running).
  const work = decide("stale-background", "idle", {
    provider: { status: "working", statusUpdatedAt: FRESH_AT }, provesWork: true,
  });
  check("stale-bg: fresh working provider → stale-explicit-work", work.action === "stale-explicit-work");
  check("stale-bg: explicit-work warns 'retained Claude background hold'",
    work.logs.some((l) => l.level === "warn" && l.message.includes("retained Claude background hold")));

  // A busy footer (no provider-exit proof) is explicit work regardless of provider.
  const busy = decide("stale-background", "busy", { provider: { status: "idle", statusUpdatedAt: STALE_AT } });
  check("stale-bg: busy footer → stale-explicit-work", busy.action === "stale-explicit-work");

  // providerExitProven overrides a busy footer → corroborated commit (not explicit work).
  const exit = decide("stale-background", "busy", {
    provider: { status: "idle", statusUpdatedAt: STALE_AT },
    p: { providerExitProven: true },
  });
  check("stale-bg: providerExitProven+busy → commit (idle wins)", exit.action === "commit" && exit.effectiveVerdict === "idle");
}

// ---------------------------------------------------------------------------
// decidePendingDone: stale-background-fallback mode
// ---------------------------------------------------------------------------
{
  const always = decide("stale-background-fallback", "idle", { provider: { status: "idle", statusUpdatedAt: STALE_AT } });
  check("fallback: always logs 'checked ... fallback provider'",
    always.logs.some((l) => l.message.includes("checked Claude stale-background fallback provider")));
  check("fallback: no fresh work + idle → commit", always.action === "commit");

  const work = decide("stale-background-fallback", "idle", {
    provider: { status: "working", statusUpdatedAt: FRESH_AT }, provesWork: true,
  });
  check("fallback: fresh work → fallback-clear-running", work.action === "fallback-clear-running");
  check("fallback: fresh work warns 'cancelled ... after fresh provider work'",
    work.logs.some((l) => l.level === "warn" && l.message.includes("cancelled Claude stale-background fallback after fresh provider work")));

  const busy = decide("stale-background-fallback", "busy", { provider: { status: "idle", statusUpdatedAt: STALE_AT } });
  check("fallback: busy footer → rearm-fallback", busy.action === "rearm-fallback");

  const bg = decide("stale-background-fallback", "background", { provider: { status: "idle", statusUpdatedAt: STALE_AT } });
  check("fallback: background footer → cursor-hold-or-verdict", bg.action === "cursor-hold-or-verdict");
}

// ---------------------------------------------------------------------------
// createDoneConfirmation: persistence-failure rollback (scheduler-level)
// ---------------------------------------------------------------------------
{
  const timers = { setTimeout: (cb, ms) => ({ cb, ms }), clearTimeout: () => {} };
  const dc = createDoneConfirmation({
    registry: { saveTerminalRegistry: () => { throw new Error("ENOSPC"); } },
    constants: C,
    taskStore: null,
    screenStateEnabled: false,
    timers,
  });
  dc.setActivity({ clearAiFinishTimer: () => {} });
  dc.setRecovery({});
  const session = {
    id: "t1",
    aiSession: { command: "claude", kind: "claude" },
    activity: { state: "running" },
    agentLifecycleGeneration: 1,
  };
  let threw = false;
  try {
    dc.scheduleAgentDoneConfirmation(session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  } catch {
    threw = true;
  }
  check("rollback: schedule rethrows a persistence failure", threw);
  check("rollback: session.aiPendingDone cleared", session.aiPendingDone === null);
  check("rollback: session.aiPendingDoneAt cleared", session.aiPendingDoneAt === null);
  check("rollback: session.aiPendingDoneMode cleared", session.aiPendingDoneMode === null);
}

// ---------------------------------------------------------------------------
// createDoneConfirmation: end-to-end schedule → fire → commit
// ---------------------------------------------------------------------------
{
  let armed = [];
  const timers = {
    setTimeout: (cb, ms) => { const id = { cb, ms }; armed.push(id); return id; },
    clearTimeout: (id) => { armed = armed.filter((t) => t !== id); },
  };
  const calls = [];
  let saves = 0;
  const dc = createDoneConfirmation({
    registry: { saveTerminalRegistry: () => { saves += 1; } },
    constants: C,
    taskStore: null, // no hot lane → commit goes straight to applyAgentSignal("done")
    screenStateEnabled: false, // verdict stays "unknown" → commit branch
    timers,
  });
  dc.setActivity({
    clearAiFinishTimer: () => calls.push("clearAiFinishTimer"),
    applyAgentSignal: (_s, type) => { calls.push(`applyAgentSignal:${type}`); return true; },
    setTerminalActivity: () => calls.push("setTerminalActivity"),
    applyAgentScreenVerdict: (_s, v) => calls.push(`applyScreenVerdict:${v}`),
    isCursorActivity: () => false,
    noteAiWorkEvidence: () => {},
    updateSleepInhibitor: () => {},
  });
  dc.setRecovery({
    currentClaudeProviderStatus: () => null,
    claudeProviderStatusProvesWork: () => false,
  });
  const session = {
    id: "t1",
    aiSession: { command: "claude", kind: "claude" },
    activity: { state: "running" },
    agentLifecycleGeneration: 7,
  };
  dc.scheduleAgentDoneConfirmation(session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  check("e2e: schedule armed exactly one timer", armed.length === 1 && armed[0].ms === C.AI_SIGNAL_FENCE_MS);
  check("e2e: schedule persisted the pending", saves === 1 && session.aiPendingDone && session.aiPendingDone.persisted === true);
  check("e2e: schedule cleared the finish timer", calls.includes("clearAiFinishTimer"));

  await armed[0].cb(); // fire the confirmation
  check("e2e: unknown footer + no background → committed via applyAgentSignal('done')", calls.includes("applyAgentSignal:done"));
  // commitPendingAgentDone does NOT null aiPendingDone itself — the real
  // applyAgentSignal('done') clears it on the finished transition. What this
  // module owns is: a successful commit fires the timer once and does not loop.
  check("e2e: committed done cleared its own timer and did not re-arm a retry",
    armed.length === 1 && session.aiPendingDone.timer === null);
}

// ---------------------------------------------------------------------------
// createDoneConfirmation: a stale (mismatched) timer fire is a no-op
// ---------------------------------------------------------------------------
{
  let armed = [];
  const timers = {
    setTimeout: (cb, ms) => { const id = { cb, ms }; armed.push(id); return id; },
    clearTimeout: (id) => { armed = armed.filter((t) => t !== id); },
  };
  const calls = [];
  const dc = createDoneConfirmation({
    registry: { saveTerminalRegistry: () => {} },
    constants: C,
    taskStore: null,
    screenStateEnabled: false,
    timers,
  });
  dc.setActivity({
    clearAiFinishTimer: () => {},
    applyAgentSignal: (_s, type) => { calls.push(`applyAgentSignal:${type}`); return true; },
  });
  dc.setRecovery({});
  const session = {
    id: "t1",
    aiSession: { command: "claude", kind: "claude" },
    activity: { state: "running" },
    agentLifecycleGeneration: 1,
  };
  dc.scheduleAgentDoneConfirmation(session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  const cb = armed[0].cb;
  // A newer lifecycle transition clears the pending before the timer fires.
  dc.clearPendingAgentDone(session, { persist: false });
  await cb();
  check("stale-fire: cleared pending → confirmation is a no-op", !calls.includes("applyAgentSignal:done") && session.aiPendingDone === null);
}

// ---------------------------------------------------------------------------
// createDoneConfirmation: the lazy-mirror read path (item 10)
// ---------------------------------------------------------------------------
function lazyHarness({ mirrorForRead, mirrorPendingSplice = () => false, mirrorReadWaitMs = 0 }) {
  const state = { armed: [], calls: [] };
  const timers = {
    setTimeout: (cb, ms) => { const id = { cb, ms }; state.armed.push(id); return id; },
    clearTimeout: (id) => { state.armed = state.armed.filter((t) => t !== id); },
  };
  const dc = createDoneConfirmation({
    registry: { saveTerminalRegistry: () => {} },
    constants: C,
    taskStore: null,
    screenStateEnabled: true,
    timers,
    mirrorForRead,
    mirrorPendingSplice,
    mirrorReadWaitMs,
  });
  dc.setActivity({
    clearAiFinishTimer: () => {},
    applyAgentSignal: (_s, type) => { state.calls.push(`applyAgentSignal:${type}`); return true; },
    setTerminalActivity: () => state.calls.push("setTerminalActivity"),
    applyAgentScreenVerdict: (_s, v) => state.calls.push(`applyScreenVerdict:${v}`),
    isCursorActivity: () => false,
    noteAiWorkEvidence: () => {},
    updateSleepInhibitor: () => {},
  });
  dc.setRecovery({
    currentClaudeProviderStatus: () => null,
    claudeProviderStatusProvesWork: () => false,
  });
  const session = {
    id: "t1",
    aiSession: { command: "claude", kind: "claude" },
    activity: { state: "running" },
    agentLifecycleGeneration: 3,
  };
  // Fires the newest armed timer (the confirmation re-arms itself).
  state.fire = () => state.armed[state.armed.length - 1].cb();
  return { dc, session, state };
}

function fakeScreen(footer) {
  const screen = { reads: 0 };
  screen.readViewport = async () => {
    screen.reads += 1;
    return { lines: ["", ...footer.split("\n")], rows: 24, cursorRow: 0, cursorCol: 0, alt: false };
  };
  return screen;
}

{
  const asks = [];
  const { dc, session, state } = lazyHarness({
    mirrorForRead: (_s, options) => { asks.push(options); return null; },
  });
  dc.scheduleAgentDoneConfirmation(session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  await state.fire();
  check("lazy: the decision read asks the accessor to seed ({ seed: true })",
    asks.length === 1 && asks[0]?.seed === true, JSON.stringify(asks));
  check("lazy: an unseeded mirror (accessor null) reads unknown → commit",
    state.calls.includes("applyAgentSignal:done"), state.calls.join(","));
}

{
  const idle = fakeScreen("? for shortcuts");
  const { dc, session, state } = lazyHarness({ mirrorForRead: () => idle });
  dc.scheduleAgentDoneConfirmation(session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  await state.fire();
  check("lazy: the accessor's mirror is read (idle footer → commit)",
    idle.reads === 1 && state.calls.includes("applyAgentSignal:done"), state.calls.join(","));
  const busy = fakeScreen("✻ Thinking… (esc to interrupt)");
  const second = lazyHarness({ mirrorForRead: () => busy });
  second.dc.scheduleAgentDoneConfirmation(second.session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  await second.state.fire();
  check("lazy: the accessor's verdict drives the branch (busy footer → screen verdict, no commit)",
    busy.reads === 1 &&
      second.state.calls.includes("applyScreenVerdict:busy") &&
      !second.state.calls.includes("applyAgentSignal:done"),
    second.state.calls.join(","));
}

{
  let asked = 0;
  const { dc, session, state } = lazyHarness({
    mirrorForRead: () => { asked += 1; return null; },
    mirrorPendingSplice: () => true,
    mirrorReadWaitMs: 1000,
  });
  dc.scheduleAgentDoneConfirmation(session, {
    pendingAt: PENDING_AT,
    delayMs: C.AI_SIGNAL_FENCE_MS,
    providerExitProven: true,
  });
  await state.fire();
  check("lazy: providerExitProven never consults the accessor (nor waits on a splice)",
    asked === 0 && state.calls.includes("applyAgentSignal:done"), `asked=${asked} ${state.calls.join(",")}`);
}

{
  let pendingSplice = true;
  const idle = fakeScreen("? for shortcuts");
  const asks = [];
  const { dc, session, state } = lazyHarness({
    mirrorForRead: (_s, options) => { asks.push(options); return idle; },
    mirrorPendingSplice: () => pendingSplice,
    mirrorReadWaitMs: 1000,
  });
  dc.scheduleAgentDoneConfirmation(session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  await state.fire();
  const firstRearm = state.armed.length === 2 && state.armed[1].ms === RECHECK_MS;
  await state.fire();
  const secondRearm = state.armed.length === 3 && state.armed[2].ms === RECHECK_MS;
  check("lazy: a pending splice re-arms twice at 500ms (1000ms bound) without reading",
    firstRearm && secondRearm && asks.length === 0 && idle.reads === 0 && state.calls.length === 0,
    `armed=${state.armed.map((t) => t.ms).join(",")} asks=${asks.length}`);
  await state.fire();
  check("lazy: past the bound it reads (still pending) and commits",
    asks.length === 1 && idle.reads === 1 && state.calls.includes("applyAgentSignal:done"),
    state.calls.join(","));

  const unread = fakeScreen("? for shortcuts");
  const stopped = lazyHarness({
    mirrorForRead: () => unread,
    mirrorPendingSplice: () => pendingSplice,
    mirrorReadWaitMs: 1000,
  });
  stopped.dc.scheduleAgentDoneConfirmation(stopped.session, { pendingAt: PENDING_AT, delayMs: C.AI_SIGNAL_FENCE_MS });
  await stopped.state.fire();
  const rearm = stopped.state.armed[stopped.state.armed.length - 1];
  stopped.dc.clearPendingAgentDone(stopped.session, { persist: false });
  // clearPendingAgentDone already cleared `rearm` itself: a stale fire that
  // armed ANOTHER recheck would only show as a new timer.
  const armedBefore = stopped.state.armed.length;
  await rearm.cb();
  check("lazy: a pending cleared during a splice re-arm stops it (no read, no commit, no re-arm)",
    unread.reads === 0 && stopped.state.calls.length === 0 && !stopped.state.armed.includes(rearm) &&
      stopped.state.armed.length === armedBefore,
    `reads=${unread.reads} calls=${stopped.state.calls.join(",")} armed=${armedBefore}→${stopped.state.armed.length}`);
  // The same stale fire after a NEW pending replaced the cleared one: re-arming
  // through session.aiPendingDone would hijack the new pending's timer.
  stopped.dc.scheduleAgentDoneConfirmation(stopped.session, { pendingAt: PENDING_AT + 1, delayMs: C.AI_SIGNAL_FENCE_MS });
  const fresh = stopped.session.aiPendingDone;
  const freshTimer = fresh?.timer;
  const armedWithFresh = stopped.state.armed.length;
  const callsWithFresh = stopped.state.calls.length;
  await rearm.cb();
  check("lazy: a stale splice re-arm firing after a new pending leaves it alone (no extra timer, same timer)",
    Boolean(fresh) && stopped.session.aiPendingDone === fresh && fresh.timer === freshTimer &&
      stopped.state.armed.length === armedWithFresh && stopped.state.calls.length === callsWithFresh && unread.reads === 0,
    `armed=${armedWithFresh}→${stopped.state.armed.length} sameTimer=${fresh?.timer === freshTimer} reads=${unread.reads}`);
}

// ---------------------------------------------------------------------------
// The fallback accessor (no host injection) never reads an unseeded mirror
// ---------------------------------------------------------------------------
{
  const screen = { id: "grid" };
  check("guard: a session without seed state reads its mirror (fixtures)",
    unseededMirrorGuard({ screen }) === screen);
  check("guard: a seeded mirror is read", unseededMirrorGuard({ screen, mirrorSeed: "seeded" }) === screen);
  check("guard: dormant and pending-splice mirrors read as null, never a blank grid",
    unseededMirrorGuard({ screen, mirrorSeed: "dormant" }) === null &&
      unseededMirrorGuard({ screen, mirrorSeed: "pending-splice" }) === null);
  check("guard: no session or no mirror reads as null",
    unseededMirrorGuard(null) === null && unseededMirrorGuard({ mirrorSeed: "seeded" }) === null);
}

finish("probe-agent-done-confirmation");
