// Unit probe for the shell's command markers against the agent lifecycle
// (phase 3 increment 3.24): preexec2 + cmd3 through the REAL
// createAgentActivity.handleTerminalMarker and the REAL createAgentRecovery,
// with recordAgentResumeHook's SessionStart in every order a hook's HTTP and
// the pty frame can arrive. An alias launch (typed `cc`, expanded `claude
// --model opus`) must end exactly where the typed line does: the session id
// bound, its claim held, the invocation token current and never retired. A
// `;` list (`claude; echo done`, which zsh's expanded line joins with a
// newline) starts no turn.
//
// Fake registry/host, no server boot, no network; the temp dir is removed
// before finish().

import fs from "node:fs";
import path from "node:path";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("probe-shell-markers");
// config.js reads these at module evaluation: point it at the temp dir and at
// no env file, so a checkout's .env.local can never reach this probe.
process.env.REPORT_VIEWER_STATE_DIR = tmp;
process.env.REPORT_VIEWER_ENV_FILES = path.join(tmp, "no.env");
const projects = path.join(tmp, "projects");
process.env.REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT = projects;
fs.mkdirSync(path.join(projects, "p"), { recursive: true });

const { createAgentActivity } = await import("../agent-activity.js");
const { createAgentRecovery } = await import("../agent-recovery.js");

const noop = () => {};
const terminals = new Map();
const registry = { terminals, saveTerminalRegistry: noop, readTerminalRegistry: () => [] };
const host = {
  sessionSocketPath: () => path.join(tmp, "none.sock"),
  broadcastTerminalMessage: noop,
  normalizeTerminalOutput: (d) => d,
  waitForAgentBootReconcile: async () => {},
  transcriptPathForId: () => null,
  ptyhostDaemonAlive: () => false,
};
const doneConfirmation = {
  clearPendingAgentDone: (s) => { s.aiPendingDone = null; s.aiPendingDoneMode = null; },
  commitPendingAgentDone: noop,
  rearmStaleBackgroundFallback: noop,
  rearmCursorTurnSettle: noop,
  resumePersistedAgentDoneConfirmation: noop,
};
const terminalSummary = (s) => ({ id: s.id });
const recovery = createAgentRecovery({ registry, host, doneConfirmation, terminalSummary });
const activity = createAgentActivity({
  registry,
  host,
  recovery,
  doneConfirmation,
  terminalSummary,
  constants: {
    AI_SIGNAL_FENCE_MS: 50,
    AI_FINISH_QUIET_MS: 100_000,
    AI_FINISH_FALLBACK_MS: 100_000,
    AGENT_FINISH_NOTIFY_DEBOUNCE_MS: 0,
    SCREEN_FOOTER_ROWS: 12,
    SCREEN_SAMPLE_THROTTLE_MS: 50,
    HOT_LANE_FLOOR_MAX_AGE_MS: 900_000,
    AI_HISTORY_RECALL_MS: 1000,
  },
  isShuttingDown: () => true, // keeps updateSleepInhibitor from spawning caffeinate
  taskStore: null,
  notificationStore: null,
  workspaceStore: null,
});
recovery.setActivity(activity);

const TOKEN = "rv_123-4-5-6-7";
let sessionSeq = 0;
function newTerminal(label) {
  const id = `${label}-${(sessionSeq += 1)}`;
  const session = { id, cwd: tmp, activity: { state: "idle" }, aiSession: null, agentLifecycleGeneration: 0 };
  terminals.set(id, session);
  // A finished `ls` first, so the run below starts from an ordinary prompt.
  activity.handleTerminalMarker(session, "preexec2;rv_1-1-1-1-1;ls");
  activity.handleTerminalMarker(session, "precmd;0");
  return session;
}
function sessionStart(session, sessionId, invocationToken = TOKEN) {
  const transcript = path.join(projects, "p", `${sessionId}.jsonl`);
  fs.writeFileSync(transcript, "{}\n");
  return activity.recordAgentResumeHook(session, "claude", {
    hook_event_name: "SessionStart",
    session_id: sessionId,
    transcript_path: transcript,
    cwd: tmp,
    source: "startup",
  }, { invocationToken });
}
function stop(session, sessionId) {
  return activity.recordAgentResumeHook(session, "claude", {
    hook_event_name: "Stop",
    session_id: sessionId,
    transcript_path: path.join(projects, "p", `${sessionId}.jsonl`),
    cwd: tmp,
  }, { requireForeground: true, invocationToken: TOKEN });
}
function lifecycle(session) {
  return {
    bound: session.agentBoundSessionId,
    resumed: session.agentResume?.sessionId ?? null,
    foreground: session.agentResume?.foregroundActive ?? null,
    claim: session.agentResumeClaim,
    token: session.agentInvocationToken,
    retired: Boolean(session.agentRetiredInvocationTokens?.has(TOKEN)),
    kind: session.aiSession?.kind ?? null,
  };
}
function settle(session) {
  if (session.agentBootstrapTimer) clearTimeout(session.agentBootstrapTimer);
  session.agentBootstrapTimer = null;
}
const id = (n) => `${n}1111111-2222-4333-8444-555555555555`;
const expected = (sessionId) => JSON.stringify({
  bound: sessionId, resumed: sessionId, foreground: true, claim: `claude:${sessionId}`,
  token: TOKEN, retired: false, kind: "claude",
});

// The SessionStart's HTTP overtakes the pty frame carrying both markers.
for (const [label, typed, expanded, sessionId] of [
  ["typed", "claude --model opus", "claude --model opus", id(1)],
  ["alias", "cc", "claude --model opus", id(2)],
]) {
  const session = newTerminal(label);
  const bound = sessionStart(session, sessionId);
  const generation = session.agentLifecycleGeneration;
  activity.handleTerminalMarker(session, `preexec2;${TOKEN};${typed}`);
  activity.handleTerminalMarker(session, `cmd3;${TOKEN};${expanded}`);
  settle(session);
  check(`SessionStart before both markers, ${label} line: the run stays bound, claimed and current`,
    bound && JSON.stringify(lifecycle(session)) === expected(sessionId) &&
      session.agentLifecycleGeneration === generation,
    JSON.stringify({ ...lifecycle(session), generation: [generation, session.agentLifecycleGeneration] }));
  check(`SessionStart before both markers, ${label} line: its Stop still binds`,
    stop(session, sessionId) && JSON.stringify(lifecycle(session)) === expected(sessionId),
    JSON.stringify(lifecycle(session)));
}

// The SessionStart lands between the two markers (they split across frames).
// The hook's own start retires the token the plain line left current, as for
// any plain line; it stays current, and the retired check skips the current
// token, so only `retired` differs.
{
  const session = newTerminal("between");
  activity.handleTerminalMarker(session, `preexec2;${TOKEN};cc`);
  const bound = sessionStart(session, id(3));
  activity.handleTerminalMarker(session, `cmd3;${TOKEN};claude --model opus`);
  settle(session);
  check("SessionStart between preexec2 and cmd3: the alias pairs with it",
    bound && JSON.stringify({ ...lifecycle(session), retired: false }) === expected(id(3)) &&
      stop(session, id(3)),
    JSON.stringify(lifecycle(session)));
}

// The ordinary order: both markers, then the hook.
{
  const session = newTerminal("ordered");
  activity.handleTerminalMarker(session, `preexec2;${TOKEN};cc`);
  activity.handleTerminalMarker(session, `cmd3;${TOKEN};claude --model opus`);
  const bound = sessionStart(session, id(4));
  settle(session);
  check("markers then SessionStart: the alias binds as a typed line does",
    bound && JSON.stringify(lifecycle(session)) === expected(id(4)), JSON.stringify(lifecycle(session)));
}

// A line naming no agent at all (a script that runs one), its SessionStart
// first: the run it launched is kept; without one, the line tears down.
{
  const session = newTerminal("script");
  const bound = sessionStart(session, id(5));
  activity.handleTerminalMarker(session, `preexec2;${TOKEN};./review.sh`);
  activity.handleTerminalMarker(session, `cmd3;${TOKEN};./review.sh`);
  settle(session);
  check("a script whose agent's SessionStart came first keeps that run",
    bound && JSON.stringify(lifecycle(session)) === expected(id(5)), JSON.stringify(lifecycle(session)));
  activity.handleTerminalMarker(session, "precmd;0");
  activity.handleTerminalMarker(session, "preexec2;rv_2-2-2-2-2;ls");
  activity.handleTerminalMarker(session, "cmd3;rv_2-2-2-2-2;ls -G");
  settle(session);
  check("a plain line after it starts nothing and holds no claim",
    session.aiSession === null && session.agentResumeClaim === null &&
      session.agentResume?.foregroundActive === false && session.agentInvocationToken === "rv_2-2-2-2-2",
    JSON.stringify(lifecycle(session)));
}

// A previous one-shot left the pane "finished" at the prompt; a script's
// SessionStart then overtakes its markers. The kept run starts idle under its
// agent (the old finish ends), so its own completion is a new transition.
{
  const session = newTerminal("after-finish");
  activity.handleTerminalMarker(session, "preexec2;rv_4-4-4-4-4;claude -p hi");
  activity.setTerminalActivity(session, "finished", { command: "claude -p hi", kind: "claude" });
  activity.handleTerminalMarker(session, "precmd;0");
  const leftFinished = session.activity.state === "finished";
  sessionStart(session, id(6));
  activity.handleTerminalMarker(session, `preexec2;${TOKEN};./review.sh`);
  activity.handleTerminalMarker(session, `cmd3;${TOKEN};./review.sh`);
  settle(session);
  check("a kept script run after a one-shot's finish starts idle under its agent",
    leftFinished && session.activity.state === "idle" && session.activity.kind === "claude" &&
      session.aiRunEvidence === false && JSON.stringify(lifecycle(session)) === expected(id(6)),
    JSON.stringify({ leftFinished, state: session.activity.state, kind: session.activity.kind, ...lifecycle(session) }));
}

// A typed launch continued with a backslash-newline (CR LF through the pty).
{
  const session = newTerminal("continued");
  activity.handleTerminalMarker(session, "preexec2;rv_5-5-5-5-5;claude \\\r\n  --model opus 'fix the failing test'");
  activity.handleTerminalMarker(session, "cmd3;rv_5-5-5-5-5;claude --model opus 'fix the failing test'");
  settle(session);
  check("a continued typed launch with a prompt starts its turn",
    session.activity.kind === "claude" && session.activity.state === "running" && session.aiRunEvidence === true,
    JSON.stringify({ state: session.activity.state, kind: session.activity.kind, evidence: session.aiRunEvidence }));
  clearTimeout(session.aiFinishTimer);
}

// A `;` list: zsh's expanded line puts each command on its own line.
for (const [label, typed, expanded] of [
  ["typed claude; echo", "claude; echo done", "claude\r\necho done"],
  ["alias cc; make", "cc; make test", "claude --model opus\r\nmake test"],
]) {
  const session = newTerminal("list");
  activity.handleTerminalMarker(session, `preexec2;rv_3-3-3-3-3;${typed}`);
  activity.handleTerminalMarker(session, `cmd3;rv_3-3-3-3-3;${expanded}`);
  settle(session);
  check(`a list (${label}) starts Claude idle, with no turn`,
    session.activity.kind === "claude" && session.activity.state === "idle" &&
      session.aiRunEvidence === false && !session.aiFinishTimer,
    JSON.stringify({ state: session.activity.state, kind: session.activity.kind, evidence: session.aiRunEvidence }));
}

activity.stop?.();
fs.rmSync(tmp, { recursive: true, force: true });
finish("probe-shell-marker-lifecycle");
