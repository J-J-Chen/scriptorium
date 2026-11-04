// agent-activity.js — the terminal activity / hot-lane / signal-spool / marker /
// observe layer. A DI factory (createAgentActivity) receiving the recovery
// factory + the done-confirmation factory's fns. start()/stop() own the
// sleep-inhibitor, spool-replay and hot-lane-floor intervals. The prelude
// destructures injected deps into the names they use.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).

import { default as fsSync } from "node:fs";
import { default as path } from "node:path";
import { STATE_DIR, SIGNAL_SPOOL_DIR, WORKTREES_ROOT, PORT, SLEEP_INHIBITOR_MODE, AGENT_STOP_CLASSIFIER, API_TOKEN_HEADER_PATH } from "./config.js";
import { readTokenHeaderFile } from "./api-token.js";
import { defaultPlatform } from "./platform.js";
import { SCREEN_STATE_ENABLED } from "./terminal-screen.js";
import { psTreeHasAgent, PS_TREE_ARGS } from "./agent-process.js";
import { captureAgentResumeHook, normalizeAgentResume, readJsonlTailThroughSnapshot } from "./agent-resume.js";
import { isAgentBusyOutput, isAgentBackgroundWaitOutput, isAgentWaitingOutput, classifyAgentFooter, agentViewFooterLines, readAgentScreen, resolveAgentState, shadowHooksState, claudeBackgroundTaskEvidence, claudeTranscriptCoversProviderEpoch, classifyAiCommand, cmd3AgentKind, parseShellCommandMarker, aiCommandStartsWork, isRecognizedAgentKind, isHookCapableAgentKind, nextAgentActivityTimestampMs } from "./agent-activity-lib.js";
import { adapterFor } from "./agent-adapters.js";
import { createAgentStateShadowStore, shadowKey, SHADOW_GRACE_MS } from "./agent-adapter-state.js";
import { readSignalSpool, parseSignalSpoolEntry, signalSpoolCohortKey, classifyAgentSignal, isClaudeSubmitHookEvent, isCursorStopHookEvent } from "./agent-signal.js";
import { stepAiInputEscape } from "./agent-input-tracker.js";
import { hotFloorDecision } from "./task-store.js";
import { unseededMirrorGuard } from "./agent-done-confirmation.js";
import { cleanAgentInvocationToken, cleanAgentSignalSpoolKey } from "./terminal-registry.js";
import { buildAgentStop, isAgentStopShape } from "./shared/agent-stop-model.js";
import { createLogger } from "./src/server/core/logger.js";
import { swallow } from "./src/server/core/errors.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

// This module's log lines (src/server/core/logger.js). The sleep inhibitor's
// `logger` seam below keeps its console default (probe-sleep-inhibitor).
const log = createLogger("agents");

// A Claude root UserPromptSubmit is the user's submit only when an Enter the
// server saw from a viewer precedes it within this window (claudeSubmitVerdict).
// Real CLI 2.1.288 fires the hook ~60-95ms after Enter (a queued prompt's
// ~100ms); the window is about 20x that, and it is anchored on the hook's own
// write-ahead time, so a redelivered record is judged by when it fired, not
// when it arrived. It is kept narrow because an Enter that submits nothing
// (a dialog answer, a built-in command, `!` mode) still leaves a stamp, and an
// automatic turn (a /loop or cron wakeup) fires the same unmarked payload. A
// hook slower than this fails closed: the item stays open, as before. The
// skew allows the Enter stamp to land just after the record's mtime.
const CLAUDE_SUBMIT_ENTER_WINDOW_MS = 2_000;
const CLAUDE_SUBMIT_ENTER_SKEW_MS = 1_000;
const CLAUDE_SUBMIT_ENTER_RING = 8;

// --- The agent sleep inhibitor's process side (phase 0 increment 0.8) --------
// One `caffeinate` child holds the Mac awake while an agent works (the "is an
// agent working" scan stays in createAgentActivity below). The mode is
// config.js SLEEP_INHIBITOR_MODE: "off" never spawns (and the scan never
// runs); "display" (=display) is `caffeinate -d -i -w <pid>`, the pre-0.8
// behaviour (-d also keeps display idle from locking the screen while the
// work runs); "ac" (=1) is `caffeinate -i -w <pid>` only while the Mac draws
// from AC power: `pmset -g ps` is read before each start and on every rescan
// (the SLEEP_INHIBITOR_RESCAN_MS tick), and a battery reading stops the
// child. -w ties the assertion to our lifetime: if the server dies without
// running shutdown() (SIGKILL, a crash; launchctl kickstart -k sends SIGTERM,
// so shutdown() does run), caffeinate exits with us instead of lingering as an
// orphan. The child comes from the platform adapter's inhibitSleep
// (platform.js: the caffeinate above on darwin, systemd-inhibit on linux, where
// there is no pmset, so "ac" never holds), and pmset and the ps scan spawn
// through defaultPlatform().exec, read at call time. `spawn` (called with
// caffeinate's argv, as before the adapter), `pmset` (resolves `pmset -g ps`'s
// stdout) and `now` are injected for probe-sleep-inhibitor.
const SLEEP_INHIBITOR_POWER_CACHE_MS = 2000;

export function sleepInhibitorArgs(mode, pid = process.pid) {
  if (mode === "display") return ["-d", "-i", "-w", String(pid)];
  if (mode === "ac") return ["-i", "-w", String(pid)];
  return null;
}

// `pmset -g ps` prints "Now drawing from 'AC Power'" (or 'Battery Power',
// 'UPS Power'). Only AC counts; anything else, an error included, is not AC.
export function pmsetOnAcPower(stdout) {
  return /Now drawing from 'AC Power'/.test(String(stdout || ""));
}

function readPmsetPowerSource() {
  return new Promise((resolve) => {
    defaultPlatform().exec("pmset", ["-g", "ps"], { timeout: 5000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });
}

export function createSleepInhibitor({
  mode = "off",
  // Probe seam: when injected it is spawned as `caffeinate <args>`; the
  // default is the adapter's inhibitSleep({mode, pid}).
  spawn: spawnChild = null,
  pmset = readPmsetPowerSource,
  pid = process.pid,
  now = Date.now,
  isShuttingDown = () => false,
  // An unexpected exit (caffeinate killed from outside, or ours on a release):
  // the caller re-evaluates (createAgentActivity: updateSleepInhibitor, 1s on).
  onChildExit = () => {},
  logger = console,
} = {}) {
  const args = sleepInhibitorArgs(mode, pid);
  let child = null;
  let unavailable = false;
  // Bumped by release(): a power read that resolves after one never spawns.
  let wantSeq = 0;
  let powerRead = null;
  let powerCache = { at: -Infinity, onAc: false };

  function spawnNow() {
    if (child || unavailable || isShuttingDown()) return;
    const proc = spawnChild
      ? spawnChild("caffeinate", args, { stdio: "ignore" })
      : defaultPlatform().inhibitSleep({ mode, pid });
    child = proc;
    proc.on("error", (error) => {
      child = null;
      unavailable = true;
      logger.warn("Unable to prevent sleep while AI work is running:", error.message);
    });
    proc.on("exit", () => {
      if (child === proc) child = null;
      if (!unavailable && !isShuttingDown()) onChildExit();
    });
  }

  function kill() {
    if (!child) return;
    const proc = child;
    child = null;
    proc.kill();
  }

  // One read at a time, and a burst of activity edges shares one reading for
  // SLEEP_INHIBITOR_POWER_CACHE_MS (the rescan's is at most that old).
  function readOnAcPower() {
    if (now() - powerCache.at < SLEEP_INHIBITOR_POWER_CACHE_MS) return Promise.resolve(powerCache.onAc);
    if (!powerRead) {
      powerRead = Promise.resolve()
        .then(() => pmset())
        .then(pmsetOnAcPower, () => false)
        .then((onAc) => {
          powerRead = null;
          powerCache = { at: now(), onAc };
          return onAc;
        });
    }
    return powerRead;
  }

  // An agent is working: hold the Mac awake (mode permitting). `recheckPower`
  // (the rescan) re-reads the power source even while the child runs.
  function hold({ recheckPower = false } = {}) {
    if (!args || unavailable || isShuttingDown()) return;
    if (mode !== "ac") {
      spawnNow();
      return;
    }
    if (child && !recheckPower) return;
    const seq = wantSeq;
    void readOnAcPower().then((onAc) => {
      if (seq !== wantSeq) return;
      if (onAc) spawnNow();
      else kill();
    });
  }

  // No agent is working (or shutdown): let the Mac sleep.
  function release() {
    wantSeq += 1;
    kill();
  }

  return {
    hold,
    release,
    // false when the mode is off or caffeinate could not start: callers skip
    // the "is an agent working" scan entirely.
    get enabled() {
      return Boolean(args) && !unavailable;
    },
    get active() {
      return Boolean(child);
    },
  };
}

export function createAgentActivity(opts = {}) {
  const {
    registry, host, recovery, doneConfirmation = {}, constants = {},
    terminalSummary, isShuttingDown = () => false,
    taskStore, notificationStore, workspaceStore,
    // Reviews isolation (server.js injects both). A review terminal's activity
    // edges go to onReviewActivity (synchronous; the Reviews service owns its one
    // notification) instead of producing agent cards or WAKE hot items.
    isReviewTerminal = () => false, onReviewActivity = () => {},
    // Window hover descriptions (window-description.js): every non-review
    // activity edge, plus a held Stop (options.heldStop). Synchronous and O(1)
    // — it only arms a timer, because it runs inside the /signal handler,
    // which must never await.
    onAgentActivity = () => {},
    // An agent kind appeared in a terminal (zsh preexec ran claude, codex or
    // the Cursor CLI): the server re-reads that CLI's version the first time
    // per boot (agent-adapters.js). Synchronous; it only starts a read.
    onAgentKindSeen = () => {},
    // The English stop-text classifier for the spool replay (config.js
    // AGENT_STOP_CLASSIFIER; the live /signal route reads the same constant).
    stopClassifier = AGENT_STOP_CLASSIFIER,
    // The sleep inhibitor's mode and its injected spawn/pmset
    // (createSleepInhibitor above); the server passes none (config's mode).
    sleepInhibitor: sleepInhibitorOptions = {},
    // Hooks-first agent state (phase 4 increment 4.26; see "Hooks-first agent
    // state" below): agents.stateMode, which server.js reads once at boot
    // ("legacy" | "shadow" | "hooks"), the shadow's evidence store
    // (agent-adapter-state.js; null: a memory-only one), how long a
    // disagreement must last before it counts (probes shrink it) and the
    // monotonic clock an episode's length is measured on (the grace timer's
    // own: a wall-clock step, a sleep or an NTP step, never lengthens one;
    // tests inject one).
    stateMode = "shadow",
    shadowStore = null,
    shadowGraceMs = SHADOW_GRACE_MS,
    shadowMonoNow = () => performance.now(),
    // start()'s named intervals (agents.sleep-inhibitor-rescan, then
    // agents.signal-spool-replay and agents.hot-lane-floor): server.js passes
    // the lifecycle registry's every() (listed in /api/diagnostics, cleared by
    // stopAll()); a probe built without one gets the bare fallback.
    every = intervalEvery,
  } = opts;
  const { terminals, saveTerminalRegistry, readTerminalRegistry } = registry;
  const {
    sessionSocketPath, broadcastTerminalMessage,
    normalizeTerminalOutput, waitForAgentBootReconcile,
    // The one grid accessor: null while the mirror is unseeded.
    mirrorForRead = unseededMirrorGuard,
  } = host;
  const {
    clearPendingAgentDone, commitPendingAgentDone,
    rearmStaleBackgroundFallback, rearmCursorTurnSettle,
    resumePersistedAgentDoneConfirmation,
  } = doneConfirmation;
  const {
    currentClaudeProviderStatus, claudeProviderStatusProvesWork, currentRootAgentResumePayload,
    readCodexThreadState, releaseAgentResumeClaim,
    advanceAgentLifecycle, markAgentForegroundExited, markAgentForegroundStarted,
    isJustExitedAgentInvocation, claimAgentResume, scheduleAgentResumeBootstrap,
  } = recovery;
  const {
    TERMINAL_MARKER_PREFIX, TERMINAL_MARKER_END, SIGNAL_SPOOL_MAX, SIGNAL_SPOOL_TTL_MS,
    SIGNAL_SPOOL_PENDING_GRACE_MS, AGENT_FINISH_NOTIFY_DEBOUNCE_MS, AI_SIGNAL_FENCE_MS,
    AI_HISTORY_RECALL_MS, AI_FINISH_QUIET_MS, AI_FINISH_FALLBACK_MS,
    CLAUDE_STALE_STOP_PROVIDER_SKEW_MS, HOT_LANE_FLOOR_MAX_AGE_MS, SCREEN_SAMPLE_THROTTLE_MS,
    SCREEN_FOOTER_ROWS, SLEEP_INHIBITOR_RESCAN_MS, SIGNAL_SPOOL_REPLAY_INTERVAL_MS,
    HOT_LANE_FLOOR_INTERVAL_MS,
    // The prompt-dismissed exit from a screen/Notification "waiting" (see
    // applyPromptGoneSample). Defaults are the live tuning; probes shrink them.
    AI_PROMPT_GONE_MIN_SAMPLES = 2,
    AI_PROMPT_GONE_MIN_SPAN_MS = 1000,
    AI_PROMPT_SIGHTING_LOOKBACK_MS = 15000,
    // How long after the screen first showed the prompt GONE a Notification may
    // still belong to it: the hook fires while the dialog is mounted (6s after
    // mount and after the last keystroke) but its shell + HTTP hop can land
    // just after the user's answer. A hidden dialog's Notification (under a
    // running `!cmd`) is >= 6s after a keystroke, far outside this window.
    AI_PROMPT_LATE_SIGNAL_MS = 3000,
    // How long a moving Claude workflow row keeps the dead-man settle away
    // (applyLiveWorkflowSample): past an hour its elapsed moves once a minute.
    AI_WORKFLOW_LIVE_HOLD_MS = 150_000,
  } = constants;
  let cancelSleepInhibitorRescan = null;
  // sleep-inhibitor state (moved from server.js with the sleep-inhibitor fns).
  const sleepInhibitor = createSleepInhibitor({
    mode: SLEEP_INHIBITOR_MODE,
    ...sleepInhibitorOptions,
    isShuttingDown,
    onChildExit: () => setTimeout(updateSleepInhibitor, 1000),
  });
  let sleepInhibitorScan = null;
  let sleepInhibitorScanCache = { at: 0, agentRunning: false };
  const STATE_MODE = ["legacy", "shadow", "hooks"].includes(stateMode) ? stateMode : "shadow";
  const agentStateShadow = shadowStore || createAgentStateShadowStore({ file: null });
  let agentStateErrorLogged = false;

function terminalPreventsSleep(session) {
  // Keep the machine awake while a Claude/Codex/Cursor process is actually running in
  // the foreground of a live terminal. We key off `aiSession` — set at the
  // command's preexec and cleared when it returns to the shell prompt (precmd)
  // — rather than the output-derived activity state. That state heuristically
  // drops to "finished" after a few seconds of quiet output (AI_FINISH_QUIET_MS),
  // so a long but quiet agent run (model thinking, a slow tool or build) would
  // otherwise release the inhibitor mid-task and let the Mac sleep.
  return Boolean(
    !session.exitedAt &&
      session.aiSession &&
      isRecognizedAgentKind(session.aiSession.kind),
  );
}

function hasSleepPreventingTerminal() {
  return [...terminals.values()].some(terminalPreventsSleep);
}

// aiSession only reflects markers we've streamed, so it can miss an agent that
// was already mid-run across a server restart (we never saw that preexec, and
// rederiveRestoredAgentSessions only re-arms sessions whose registry recorded
// a kind). The agent PROCESS survives regardless, so before letting the Mac
  // sleep we also check ground truth: a claude/codex/cursor process in the process tree
// under any live terminal's host. Cached briefly so bursts of
// activity updates don't spawn a ps per event.
function scanForRunningAgentProcess() {
  if (Date.now() - sleepInhibitorScanCache.at < 2000) {
    return Promise.resolve(sleepInhibitorScanCache.agentRunning);
  }
  if (sleepInhibitorScan) return sleepInhibitorScan;

  const socketPaths = [...terminals.values()]
    .filter((session) => !session.closed && !session.exitedAt && !session.readOnly)
    .map((session) => sessionSocketPath(session));
  if (!socketPaths.length) return Promise.resolve(false);

  sleepInhibitorScan = new Promise((resolve) => {
    defaultPlatform().exec(
      "ps",
      PS_TREE_ARGS,
      { maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        sleepInhibitorScan = null;
        const agentRunning = !error && psTreeHasAgent(stdout, socketPaths);
        sleepInhibitorScanCache = { at: Date.now(), agentRunning };
        resolve(agentRunning);
      },
    );
  });
  return sleepInhibitorScan;
}

function stopSleepInhibitor() {
  sleepInhibitor.release();
}

// `options.rescan` marks the SLEEP_INHIBITOR_RESCAN_MS tick (start() below,
// agents.sleep-inhibitor-rescan):
// in "ac" mode it re-reads the power source while caffeinate runs, so
// unplugging stops it within one rescan. Every other caller passes nothing.
function updateSleepInhibitor(options) {
  if (!sleepInhibitor.enabled) return;
  const hold = () => sleepInhibitor.hold({ recheckPower: options?.rescan === true });

  if (hasSleepPreventingTerminal()) {
    hold();
    return;
  }

  scanForRunningAgentProcess().then((agentRunning) => {
    if (agentRunning || hasSleepPreventingTerminal()) {
      hold();
    } else {
      stopSleepInhibitor();
    }
  });
}

function clearAiFinishTimer(session) {
  if (session.aiFinishTimer) {
    clearTimeout(session.aiFinishTimer);
    session.aiFinishTimer = null;
  }
}

// Bookkeeping for the prompt-dismissed exit, run BEFORE setTerminalActivity
// resets aiSignalHold: entering "waiting" records what the wait interrupted (the
// state and its signal-hold, so a dismissed dialog can hand the terminal back
// exactly as it was) and where the wait came from. Origin only ever DOWNGRADES
// within one wait: a Stop that ends the turn on a question while a dialog wait
// is open makes the whole wait a message wait, and a later dialog Notification
// must not let that dialog's dismissal clear the question. The same holds for
// a dialog wait that opens over a question whose WAKE item is still open from
// before (boot restores "waiting" as idle; promoteOnChildWork keeps the item).
// session.hotWaitOrigin outlives the wait: it is the origin of the wait whose
// waiting-for-input item may still be open, persisted in the registry, so
// hasOpenQuestion can tell a question's item from an answered dialog's after
// a restart.
function noteWaitOrigin(session, state, waitOrigin) {
  const previousState = session.activity?.state;
  if (state !== "waiting") {
    session.aiWaitOrigin = null;
    session.aiPreWait = null;
    session.aiWaitSighted = false;
    session.aiWaitOpenedAt = null;
    resetPromptGoneStreak(session);
    return;
  }
  let origin = waitOrigin === "prompt" ? "prompt" : "message";
  if (previousState !== "waiting") {
    // Read before this wait's own item is emitted (emitHotLaneSignal runs
    // after this in setTerminalActivity).
    if (origin === "prompt" && hasOpenQuestion(session)) origin = "message";
    session.hotWaitOrigin = origin;
    session.aiPreWait = {
      state: previousState || "idle",
      hold: Boolean(session.aiSignalHold),
    };
    session.aiWaitOrigin = origin;
    // Whether THIS wait's dialog has been on screen (see notePromptSighting).
    // Decided now for a wait a signal opens; a screen-opened wait's own sample
    // is the sighting. A read still waiting now can revoke it when it lands.
    session.aiWaitSighted = promptSightingIsCurrent(session);
    session.aiWaitOpenedAt = Date.now();
    resetPromptGoneStreak(session);
  } else if (origin === "message" || session.aiWaitOrigin !== "prompt") {
    session.aiWaitOrigin = "message";
    session.hotWaitOrigin = "message";
    resetPromptGoneStreak(session);
  }
}

function resetPromptGoneStreak(session) {
  session.aiPromptGone = null;
  if (session.aiPromptGoneTimer) {
    clearTimeout(session.aiPromptGoneTimer);
    session.aiPromptGoneTimer = null;
  }
}

function setTerminalActivity(
  session,
  state,
  extra = {},
  {
    hotEpisodeTs = null,
    hotSignalKey = null,
    hotSignalMtimeMs = null,
    idleEvidenceAtMs = null,
    // "prompt" = a dialog the screen can watch disappear (a screen-confirmed
    // prompt row, or Claude's Notification(permission_prompt)); anything else is
    // a turn that ENDED on a question ("message"). See applyPromptGoneSample.
    waitOrigin = null,
    // Return to an un-reviewed "finished" after a dismissed dialog
    // (resolvePromptGoneWait): no breathe, no new card activity, no hot
    // re-brighten — the completion was already announced once.
    quietRestore = false,
    // A "running" that leaves the agent card as it is (promoteOnChildWork).
    keepAgentCard = false,
    // A screen-confirmed Stop (commitPendingAgentDone) opens its hot item
    // before this transition and passes whether the conversation was already
    // surfaced before that; null = read it here.
    surfacedBefore = null,
    // Hooks mode only: a wait only the screen reported (aiWaitLowConfidence).
    lowConfidence = false,
  } = {},
) {
  // A recalled-input candidate belongs to exactly one settled activity epoch.
  // Any state-machine transition makes an older Up key ineligible to submit or
  // clear the event belonging to the new epoch.
  session.aiInputHistoryRecall = null;
  noteWaitOrigin(session, state, waitOrigin);
  if (state !== "running") {
    clearAiFinishTimer(session);
    // This transition's registry write below persists the cleared marker and
    // new state together, so a crash cannot lose the pending completion in
    // between two writes.
    clearPendingAgentDone(session, { persist: false });
  }
  // Any transition through the state machine ends a signal-hold (a Stop that
  // reported pending background work / session crons). applyAgentSignal re-sets
  // it AFTER its markAiWorkStarted call when the hold should persist.
  session.aiSignalHold = false;

  const previousState = session.activity?.state;
  // Hooks mode only (agents.stateMode): a wait a screen verdict no hook
  // reports opened (a Codex or Cursor approval) is low confidence, so it never
  // fires an OS push or a WAKE hot item on its own: its card is fyi
  // (agentCardPartial) and the hot lane skips it (emitHotLaneSignal,
  // reconcileHotLaneFloor). Set as the wait opens, kept while it lasts (a
  // later hook never upgrades it in 4.26), dropped by any other state.
  // Legacy and shadow never pass lowConfidence, so the field never appears.
  if (state !== "waiting") {
    if (session.aiWaitLowConfidence) session.aiWaitLowConfidence = false;
  } else if (previousState !== "waiting" && (lowConfidence || session.aiWaitLowConfidence)) {
    session.aiWaitLowConfidence = lowConfidence;
  }
  // A quietly restored completion keeps its card's activity ts for as long as
  // the terminal stays finished (only the quiet restore's own ingest below
  // sets it); leaving finished drops it.
  if (state !== "finished") session.aiQuietFinishCardTs = null;
  // activity.stop (a turn an API error ended) exists only while finished: a
  // finish takes it from `extra` (markAiWorkFinished hands over the pending
  // marker), a finished->finished refresh keeps it, and every other transition
  // drops the key (never `stop: null`, so a turn that did not fail keeps
  // today's shape). The pending marker belongs to the turn in flight, so any
  // transition spends or drops it: a newer turn, a wait or a settle.
  const agentStop = state !== "finished"
    ? null
    : Object.prototype.hasOwnProperty.call(extra, "stop")
      ? extra.stop
      : previousState === "finished"
        ? session.activity?.stop
        : null;
  session.aiPendingStop = null;
  if (state === "running" && previousState !== "running") session.aiRunStartedAt = Date.now();
  // Activity timestamps double as exact hot-episode tokens. Two hook-driven
  // transitions can land in one wall-clock millisecond; make the terminal's
  // clock strictly monotonic so a genuine later completion cannot be mistaken
  // for the waiting episode that was just cleared into history.
  const updatedAtMs = nextAgentActivityTimestampMs(
    session.activity?.updatedAt,
    Date.now(),
  );

  session.activity = {
    ...session.activity,
    ...extra,
    state,
    updatedAt: new Date(updatedAtMs).toISOString(),
  };
  // Bound to this finish (`finishedAt`): an older server carries unknown keys
  // through later transitions, so the restore drops a stop whose finish
  // moved on (terminal-host.js).
  if (isAgentStopShape(agentStop)) {
    session.activity.stop = { ...agentStop, finishedAt: session.activity.updatedAt };
  } else delete session.activity.stop;
  // Cheap evidence timestamps (memory only) that the Reviews projection reads
  // instead of the mirror: when the agent last paused for input, and when an
  // evidence-backed turn last settled. An evidence-less settle (the app's own
  // input guess) goes to idle, never finished, so it cannot stamp this. A
  // replayed hook passes its own (earlier) time as idleEvidenceAtMs.
  if (state === "waiting" && previousState !== "waiting") session.waitingAt = Date.now();
  if (state === "finished" && session.aiRunEvidence) {
    session.idleEvidenceAt = Math.max(idleEvidenceAtMs ?? Date.now(), (session.busyEvidenceAt || 0) + 1);
  }

  // "finished" (work completed → blue) and "waiting" (needs input → yellow) each
  // briefly pulse so the workspace tab breathes that color for attention. Start
  // the pulse only on the transition INTO the state so repeated finished/waiting
  // output doesn't keep restarting it — the breathe is a one-shot that settles.
  // A later Cursor turn in the same conversation is not new attention: the first
  // settle already surfaced the loop, so don't restart the breathe.
  const quietCursorFinish =
    state === "finished" &&
    previousState !== state &&
    (quietRestore || cursorConversationAlreadySurfaced(session));
  if ((state === "finished" || state === "waiting") && previousState !== state) {
    session.activity.pulseUntil = quietCursorFinish
      ? null
      : new Date(Date.now() + 5000).toISOString();
  } else if (
    state !== "finished" &&
    state !== "waiting" &&
    !Object.prototype.hasOwnProperty.call(extra, "pulseUntil")
  ) {
    session.activity.pulseUntil = null;
  }

  broadcastTerminalMessage(session, {
    type: "state",
    activity: session.activity,
  });
  if (isReviewTerminal(session)) {
    // Never an agent card / OS push for a Reviews session. The hot lane below
    // still runs: durableHotSignal no-ops it but keeps advancing the watermark,
    // so an older server's floor (rollback) sees these episodes as handled.
    clearAgentNotifyTimer(session);
    try {
      onReviewActivity(session, state, previousState);
    } catch (error) {
      log.error(
        `Reviews activity hook failed for terminal ${session.id}:`,
        error?.message || error,
      );
    }
  } else {
    ingestAgentNotification(session, state, previousState, { quietRestore, keepAgentCard });
    try {
      // repeatSettle: a later Cursor turn settling while its conversation's
      // finish is still surfaced (an auto-turn, not a reply from the user).
      onAgentActivity(session, state, previousState, {
        quietRestore,
        repeatSettle:
          state === "finished" &&
          previousState !== state &&
          !quietRestore &&
          (surfacedBefore ?? cursorConversationAlreadySurfaced(session)),
      });
    } catch (error) {
      log.error(
        `Agent activity hook failed for terminal ${session.id}:`,
        error?.message || error,
      );
    }
  }
  const hotResult = emitHotLaneSignal(
    session,
    state,
    previousState,
    hotEpisodeTs,
    hotSignalKey,
    hotSignalMtimeMs,
    { quiet: quietRestore },
  );
  saveTerminalRegistry();
  updateSleepInhibitor();
  // The shadow's seam A: after the whole fan-out, so it sees the state every
  // consumer just saw (it touches none of them, and never throws).
  if (STATE_MODE === "shadow") evaluateAgentShadow(session);
  return hotResult;
}

// The owning workspace's display name for a terminal — what the user sees in the
// switcher. Agent notifications label by THIS (mirrors the FE toast's
// workspaceTitle), not the raw working dir. null when the terminal is an item in
// no workspace (legacy/unattached) — agentLabel then falls back to the dir.
function workspaceNameForTerminal(terminalId) {
  if (!workspaceStore || !terminalId) return null;
  for (const ws of workspaceStore.list()) {
    const owns = (ws.items || []).some(
      (it) => it.type === "terminal" && it.ref?.terminalId === terminalId,
    );
    if (owns) return ws.name || null;
  }
  return null;
}

// Where a terminal LIVES, for labeling: the owning workspace, this terminal's own
// window title (the name the user gave it, "" if none), and how many terminals
// that workspace holds — the caller only needs to disambiguate when that is > 1.
// Deliberately NOT a positional ordinal: the order the user SEES is device-local
// (state.terminalOrders, reorderable via moveTerminalInStack) and does not track
// workspace item order, so "#2" would assert a position the UI may contradict.
// workspaceNameForTerminal above is left alone — the leak-monitor enrichment
// caches on its output and needs it byte-stable. null when owned by no workspace.
function terminalPlace(terminalId) {
  if (!workspaceStore || !terminalId) return null;
  for (const ws of workspaceStore.list()) {
    const own = (ws.items || []).filter((it) => it.type === "terminal");
    const mine = own.find((it) => it.ref?.terminalId === terminalId);
    if (!mine) continue;
    return { workspace: ws.name || null, title: mine.title || "", count: own.length };
  }
  return null;
}

// A terminal's start time as a bare local HH:MM — the disambiguator of last resort
// for unnamed siblings. Device-independent (unlike stack position) and something
// the user can actually reason about ("the one I started after lunch"), where a
// short uuid slice would mean nothing. "" when the registry has no createdAt.
function terminalStartedAt(session) {
  const ms = Number(session?.createdAt) || Date.parse(session?.createdAt || "") || 0;
  if (!ms) return "";
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function realpathBestEffort(p) {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// Best-effort provenance for a runaway process the leak-monitor flagged: given
// its working dir and argv, name where it came from so the card can say more
// than "pid N is hot". Fail-open — any miss or throw returns null and the card
// stays generic. Returns { origin, label, detail?, hint? } | null. Priority:
//  (a) a macOS system daemon (argv under /System, /usr/libexec, …) is NOT our
//      residue — say so, because the generic "kill it if it's a leftover" advice
//      actively misleads for e.g. a wedged mediaanalysisd;
//  (b) a workspace terminal's cwd -> the owning workspace + what its agent was
//      doing (activity.kind/command);
//  (c) a request-run worktree -> the request's title;
//  (d) a workspace's own dir / base terminal dir.
function describeCwd(cwd, command) {
  try {
    const exe = String(command || "").split(/\s+/)[0] || "";
    if (/^(\/System\/|\/usr\/libexec\/|\/usr\/sbin\/|\/usr\/bin\/|\/Library\/Apple\/)/.test(exe)) {
      return {
        origin: "system",
        name: path.basename(exe),
        label: `This is a macOS system process (${path.basename(exe)}), not a report-viewer workspace`,
        hint: "Killing it is usually safe — launchd relaunches it.",
      };
    }
    if (!cwd) return null;
    const real = realpathBestEffort(cwd);
    const under = (root) => {
      if (!root) return false;
      const r = realpathBestEffort(root);
      return real === r || real.startsWith(r + path.sep);
    };

    // (b) a terminal's cwd -> its owning workspace + activity. Rank by the MOST
    // SPECIFIC match first (longest matching realpath — a terminal at $HOME/a/b
    // beats one at $HOME for a runaway under $HOME/a/b/c), then prefer a still-
    // running session over an exited one, then the most recently created. The
    // createdAt tie-break is parsed robustly (createdAt is an ISO string, so a
    // bare subtraction was NaN -> arbitrary order).
    const createdMs = (s) => Number(s?.createdAt) || Date.parse(s?.createdAt || "") || 0;
    const session = [...terminals.values()]
      .map((s) => (s.cwd ? { s, sc: realpathBestEffort(s.cwd) } : null))
      .filter((e) => e && (real === e.sc || real.startsWith(e.sc + path.sep)))
      .sort(
        (a, b) =>
          b.sc.length - a.sc.length ||
          (a.s.exitedAt ? 1 : 0) - (b.s.exitedAt ? 1 : 0) ||
          createdMs(b.s) - createdMs(a.s),
      )
      .map((e) => e.s)[0];
    if (session) {
      const ws = workspaceNameForTerminal(session.id);
      const kind = session.activity?.kind || null;
      const act = session.activity?.command || null;
      const doing = kind ? `${kind}${act ? `: ${act}` : ""}` : act || null;
      return {
        origin: "workspace",
        name: ws || path.basename(real),
        label: ws
          ? `Originated from workspace "${ws}"`
          : `Originated from a terminal in ${path.basename(real)}`,
        detail: doing,
      };
    }

    // (c) a request-run worktree -> the request title.
    if (under(WORKTREES_ROOT)) {
      const seg =
        real.slice(realpathBestEffort(WORKTREES_ROOT).length + 1).split(path.sep)[0] || "";
      const m = /^req-(.+)-(\d+)$/.exec(seg);
      if (m) {
        let title = null;
        try {
          const req = JSON.parse(
            fsSync.readFileSync(path.join(STATE_DIR, "requests", `${m[1]}.json`), "utf8"),
          );
          title = req?.title || null;
        } catch {
          /* request file gone — still know it's a request */
        }
        return {
          origin: "request",
          name: title || m[1],
          label: title ? `Originated from request "${title}"` : `Originated from request ${m[1]}`,
          detail: `run ${m[2]}`,
        };
      }
      return { origin: "request", label: "Originated from a request-run worktree" };
    }

    // (d) a workspace's own dir / base terminal dir.
    if (workspaceStore) {
      for (const ws of workspaceStore.list()) {
        if (under(ws.dir) || under(ws.baseTerminalDir)) {
          return {
            origin: "workspace",
            name: ws.name || ws.id,
            label: `Originated from workspace "${ws.name || ws.id}"`,
          };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

// Label ONE terminal's agent. This has to identify the TERMINAL, not just its
// workspace: the WAKE hot strip renders it as a click target that navigates to
// that terminal, so two agents in one workspace producing the same string sends
// the user to the wrong one. Names the terminal itself whenever its workspace
// holds more than one — the window title they set if any, else the working-dir
// basename followed by start time — and falls back to the dir when unattached.
// Putting the cwd first keeps ticket worktrees recognizable in a multi-agent
// workspace (e.g. ABC-123_fix_login_redirect), while the time retains
// uniqueness when two unnamed terminals share that cwd.
function agentLabel(session) {
  const kind = session.activity?.kind || session.aiSession?.kind || null;
  const place = terminalPlace(session.id);
  let where = place?.workspace || null;
  if (where) {
    const own =
      place.title ||
      (place.count > 1
        ? [session.cwd ? path.basename(session.cwd) : "", terminalStartedAt(session)]
            .filter(Boolean)
            .join(" · ")
        : "");
    if (own) where += ` › ${own}`;
  }
  if (!where && session.cwd) where = path.basename(session.cwd);
  if (!where) where = "terminal";
  return kind ? `${kind} · ${where}` : where;
}

// Agent connector ingest (design §11 Step 1): a per-terminal-id entity — NEVER a
// workspace aggregate (the aggregate once swallowed a sibling's finish, commit
// 2ddb87d) — so two agents finishing produce two cards. Sticky until the agent
// starts a new turn (running) or goes idle, which resolves it. ts is the
// transition time (activity.updatedAt) so a reconcile re-sync is idempotent and
// never re-alerts. OS firing is the store's job now (server-native, when away),
// which is why the FE's showSystemNotification path is retired.
function isCursorActivity(session) {
  return (
    session?.aiSession?.kind === "cursor" ||
    session?.activity?.kind === "cursor" ||
    session?.agentResume?.provider === "cursor"
  );
}

// One attention episode per Cursor conversation: the first settled finish
// already created the card / hot loop. Later turns in the same session must
// not re-pulse, re-toast, or re-brighten just because Stop fired again.
function cursorConversationAlreadySurfaced(session) {
  if (!session || !isCursorActivity(session)) return false;
  const hot = taskStore?.get(`hot:${session.id}`);
  if (
    hot &&
    hot.lane === "hot" &&
    hot.state === "open" &&
    hot.hotType === "completion"
  ) {
    return true;
  }
  const card = notificationStore?.get(`agent:${session.id}`);
  return Boolean(
    card &&
      card.type === "work-complete" &&
      card.state !== "dismissed" &&
      card.state !== "resolved-upstream",
  );
}

function cursorWorkCompleteCardTs(session, fallbackTs) {
  const card = notificationStore?.get(`agent:${session.id}`);
  if (
    card &&
    card.type === "work-complete" &&
    card.state !== "dismissed" &&
    card.state !== "resolved-upstream" &&
    Number.isFinite(Number(card.ts))
  ) {
    return Number(card.ts);
  }
  return fallbackTs;
}

// The canonical agent card for a session in finished/waiting. Shared by the
// event path (below) and the reconcile floor so their shapes can't drift. A
// finish that an API error caused (activity.stop) is an "agent-stopped" card
// on the same id: same priority, group and ts, so the floor and an in-place
// attach (setFinishedAgentStop) only repurpose it, never re-alert. A hooks-mode
// low-confidence wait (aiWaitLowConfidence) is fyi: a toast, no OS push.
function agentCardPartial(session, state, ts) {
  const fallbackTs = ts || Date.parse(session.activity?.updatedAt) || Date.now();
  const agentStop =
    state === "finished" && isAgentStopShape(session.activity?.stop) ? session.activity.stop : null;
  return {
    localId: session.id,
    type: agentStop ? "agent-stopped" : state === "finished" ? "work-complete" : "waiting",
    priority: state === "waiting" && session.aiWaitLowConfidence ? "fyi" : "action",
    title: agentStop
      ? `Claude stopped — ${agentStop.label}`
      : state === "finished"
        ? "Work completed"
        : "Agent waiting for input",
    body: agentLabel(session),
    groupKey: `agent:${session.id}`,
    ts:
      state === "finished" && Number.isFinite(session.aiQuietFinishCardTs)
        ? session.aiQuietFinishCardTs
        : state === "finished" && isCursorActivity(session)
          ? cursorWorkCompleteCardTs(session, fallbackTs)
          : fallbackTs,
    raw: {
      terminalId: session.id,
      kind: session.activity?.kind || null,
      ...(agentStop ? { stopReason: agentStop.reason } : {}),
    },
  };
}

function clearAgentNotifyTimer(session) {
  if (session.agentNotifyTimer) {
    clearTimeout(session.agentNotifyTimer);
    session.agentNotifyTimer = null;
  }
}

function ingestAgentNotification(
  session,
  state,
  previousState,
  { quietRestore = false, keepAgentCard = false } = {},
) {
  if (!notificationStore || isReviewTerminal(session)) return;
  const id = `agent:${session.id}`;
  if (state === "waiting") {
    if (previousState === state) return;
    // A live permission prompt — surface it immediately (and drop any pending
    // finish ping it supersedes).
    clearAgentNotifyTimer(session);
    notificationStore.ingest("agent", [agentCardPartial(session, "waiting")]);
  } else if (state === "finished") {
    if (previousState === state) return; // only on the transition IN
    if (quietRestore) {
      // A dismissed dialog handing back an un-reviewed completion: turn the
      // card back into "Work completed" at its CURRENT activity ts — a content
      // change, not new activity, so no toast/OS push, and a dismissed card
      // stays dismissed. agentCardPartial keeps answering that ts while the
      // terminal stays finished, so the reconcile floor cannot re-alert it.
      clearAgentNotifyTimer(session);
      const card = notificationStore.get?.(id);
      const cardTs = Number(card?.ts);
      if (card && Number.isFinite(cardTs)) {
        session.aiQuietFinishCardTs = cardTs;
        notificationStore.ingest("agent", [agentCardPartial(session, "finished")]);
      }
      return;
    }
    // Coalesce: hold the ping; if the agent goes running/idle before the window
    // elapses (next phase, or it kept working), it's cancelled below — so a
    // multi-phase run only pings once it has actually settled.
    clearAgentNotifyTimer(session);
    const ts = Date.parse(session.activity?.updatedAt) || Date.now();
    const fire = () => {
      session.agentNotifyTimer = null;
      if (session.activity?.state === "finished" && !isReviewTerminal(session)) {
        notificationStore.ingest("agent", [agentCardPartial(session, "finished", ts)]);
      }
    };
    if (AGENT_FINISH_NOTIFY_DEBOUNCE_MS > 0) {
      session.agentNotifyTimer = setTimeout(fire, AGENT_FINISH_NOTIFY_DEBOUNCE_MS);
    } else {
      fire();
    }
  } else if (state === "running" || state === "idle") {
    clearAgentNotifyTimer(session); // cancel a pending finish ping — not settled
    // A new Cursor turn is still the same conversation. Resolving here would
    // drop the card so the next Stop recreates it as NEW and re-buzzes.
    if (state === "running" && (keepAgentCard || isCursorActivity(session))) return;
    notificationStore.resolve(id, state === "running" ? "superseded" : "cleared");
  }
}

// The WAKE hot-lane subscriber (design §The hot lane). This IS the classifier:
// it maps a per-terminal activity transition to a typed hot event and hands it to
// the task store, which owns dedupe/ordering/clear-policy. Runs beside — and
// independent of — ingestAgentNotification (the hot lane is gated on
// REPORT_VIEWER_TASKS, the notification store on REPORT_VIEWER_NOTIF; either may be
// off). The transitions are already SETTLED by the activity machine (the 6s/120s
// finish quiet-timer, the exact Stop/Notification hooks, the screen classifier) —
// so `finished` means the agent genuinely stopped, not spinner flicker — which is
// why no extra debounce is needed here. Dedupe (one item per terminal, re-fire
// updates in place) lives in the store, so repeated finishes never stack.
//   → finished : a completion loop ("review its output"); no outcome auto-clear.
//   → waiting  : a waiting-for-input loop ("it needs you"); auto-clears on a proven resume.
// The waiting-for-input AUTO-CLEAR is NOT wired here on the waiting→running edge —
// that edge also fires on the evidence-less input guess. Instead, the two reasons
// are explicit: a non-empty submitted line clears either terminal event through
// hotInput (user disposition), while proven work clears a waiting event through
// hotResume (outcome evidence, including resumes observed outside this tab).
// idle / a running that did NOT come from waiting: no hot change — a completion
// loop stays until a submitted line or manual disposition.
function durableHotSignal(payload) {
  // A Reviews session never mints a hot item. durable:true is load-bearing: the
  // /signal route answers 200 (not 503), spool entries are consumed instead of
  // retried forever, and callers still advance the terminal's hot watermark.
  const reviewSession = terminals.get(payload?.terminalId) || { id: payload?.terminalId };
  if (isReviewTerminal(reviewSession)) {
    return { result: { ok: true, noop: true, reason: "review-session" }, durable: true };
  }
  if (!taskStore) return { result: null, durable: false };
  const result = taskStore.hotSignal(payload);
  if (result?.ok === false) return { result, durable: false };
  const persisted = taskStore.flush();
  if (!persisted.ok) {
    log.error(
      `Unable to durably persist hot event for terminal ${payload?.terminalId || "unknown"}`,
    );
  }
  return { result, durable: persisted.ok };
}

function currentTerminalHotEpisodeTs(session) {
  if (!session || !["finished", "waiting"].includes(session.activity?.state)) {
    return null;
  }
  const ts = Date.parse(session.activity?.updatedAt);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

function persistHotTaskWatermark(terminalId, fallbackEpisodeTs = null) {
  if (!taskStore || !terminalId) return true;
  const item = taskStore.get(`hot:${terminalId}`);
  const session = terminals.get(terminalId);
  if (!session) return true;

  let episodeTs =
    item?.hotEpisodeTs == null ? Number.NaN : Number(item.hotEpisodeTs);
  const fallbackTs = Number(fallbackEpisodeTs);
  if (Number.isFinite(fallbackTs) && fallbackTs > 0) {
    episodeTs = Number.isFinite(episodeTs)
      ? Math.max(episodeTs, fallbackTs)
      : fallbackTs;
  }
  if (item && !Number.isFinite(episodeTs)) {
    // Migration fallback for a loop written before hotEpisodeTs existed. Only
    // bind it to the current terminal episode when signal-specific history was
    // written after that episode began. Generic updatedAt is unsafe here: merely
    // touching or disposing an old task after a newer missed finish must not let
    // that old task suppress the new episode.
    const activityTs = Date.parse(session.activity?.updatedAt) || 0;
    const signalAt = [...(Array.isArray(item.log) ? item.log : [])]
      .reverse()
      .find(
        (entry) =>
          entry &&
          (entry.event === "hot-open" ||
            entry.event === "hot-refire" ||
            entry.event === "hot-sleep" ||
            (entry.event === "hot-wake" && entry.detail === "signal")),
      )?.at;
    if (
      ["finished", "waiting"].includes(session.activity?.state) &&
      activityTs > 0 &&
      Number(signalAt) >= activityTs
    ) {
      episodeTs = activityTs;
    }
  }
  if (
    !Number.isFinite(episodeTs) ||
    episodeTs <= (Number.isFinite(session.hotLastFinishTs)
      ? session.hotLastFinishTs
      : 0)
  ) {
    return true;
  }

  const previous = session.hotLastFinishTs;
  session.hotLastFinishTs = episodeTs;
  try {
    // Clearing/bridging is the inverse half of the cross-store protocol: the
    // terminal watermark must be durable BEFORE tasks.json can hide the loop.
    saveTerminalRegistry();
    return true;
  } catch (error) {
    session.hotLastFinishTs = previous;
    log.error(
      `Unable to durably persist hot watermark for terminal ${terminalId}:`,
      error?.message || error,
    );
    return false;
  }
}

function durableHotDisposition(method, terminalId, ...args) {
  if (!taskStore) return { ok: true, noop: true };
  if (!persistHotTaskWatermark(terminalId)) {
    return { ok: false, reason: "watermark-persist-failed" };
  }
  const result = taskStore[method](terminalId, ...args);
  if (result?.cleared || result?.cooled) {
    if (!taskStore.flush().ok) {
      log.error(
        `Unable to durably persist ${method} for terminal ${terminalId || "unknown"}`,
      );
      return { ...result, ok: false, reason: "persist-failed" };
    }
  }
  return result;
}

const durableHotResume = (
  terminalId,
  episodeTs = null,
  signalKey = null,
  signalMtimeMs = null,
) =>
  durableHotDisposition(
    "hotResume",
    terminalId,
    episodeTs,
    cleanAgentSignalSpoolKey(signalKey),
    signalMtimeMs,
  );

const durableHotInput = (terminalId, options = {}) =>
  durableHotDisposition("hotInput", terminalId, options);

// A real user follow-up (typed submit, TUI history recall, Cursor's
// beforeSubmitPrompt hook, or Claude's keystroke-correlated root
// UserPromptSubmit) is an explicit disposition of the current attention
// episode. Auto-injected turns (Cursor Task/stop, Claude task notifications and
// scheduled wakeups) never reach this helper — they stay on the settle/quiet
// path so they cannot retrigger or wipe the loop. A hook-reported submit passes
// its raw time (`submittedAtMs`) so a late delivery never clears a newer loop.
function clearHotAttentionForUserSubmit(session, { submittedAtMs } = {}) {
  if (!session) return { ok: true, noop: true };
  const result = durableHotInput(session.id, { submittedAtMs });
  if (result?.ok === false || result?.reason === "newer-episode") return result;
  if (notificationStore && isCursorActivity(session)) {
    notificationStore.resolve(`agent:${session.id}`, "superseded");
  }
  return result;
}

const durableHotTerminalGone = (terminalId) =>
  durableHotDisposition("hotTerminalGone", terminalId);

function emitHotLaneSignal(
  session,
  state,
  previousState,
  hotEpisodeTs = null,
  hotSignalKey = null,
  hotSignalMtimeMs = null,
  { quiet = false } = {},
) {
  if (!taskStore) return { durable: true };
  if (state === previousState) {
    // Duplicate exact signals/repaints within one settled outcome are not new
    // hot events, but setTerminalActivity still advances its monotonic activity
    // timestamp. Carry an already-committed episode watermark forward with that
    // same-state observation; otherwise clearing the original T1 task followed
    // by the floor would mistake the duplicate T2 timestamp for a missed event
    // and resurrect the loop.
    if (
      ["finished", "waiting"].includes(state) &&
      Number.isFinite(session.hotLastFinishTs)
    ) {
      const observedAt = Date.parse(session.activity?.updatedAt);
      if (
        Number.isFinite(observedAt) &&
        observedAt > session.hotLastFinishTs
      ) {
        session.hotLastFinishTs = observedAt;
      }
    }
    return { durable: true };
  }
  const terminalId = session.id;
  let durable = false;
  const explicitEpisodeTs = Number(hotEpisodeTs);
  const episodeTs =
    hotEpisodeTs != null &&
    Number.isFinite(explicitEpisodeTs) &&
    explicitEpisodeTs > 0
      ? explicitEpisodeTs
      : Date.parse(session.activity?.updatedAt) || Date.now();
  if (state === "waiting" && session.aiWaitLowConfidence) {
    // Hooks mode: a wait only the screen reported opens no hot item on its
    // own; its watermark still advances, as for a review session's no-op.
    durable = true;
  } else if (state === "waiting") {
    ({ durable } = durableHotSignal({
      terminalId,
      type: "waiting-for-input",
      title: agentLabel(session),
      episodeTs,
      signalKey: cleanAgentSignalSpoolKey(hotSignalKey),
      signalMtimeMs: hotSignalMtimeMs,
    }));
  } else if (state === "finished") {
    ({ durable } = durableHotSignal({
      terminalId,
      type: "completion",
      title: agentLabel(session),
      episodeTs,
      signalKey: cleanAgentSignalSpoolKey(hotSignalKey),
      signalMtimeMs: hotSignalMtimeMs,
      quiet: quiet || cursorConversationAlreadySurfaced(session),
    }));
  } else {
    return { durable: true };
  }
  // The task file is the commit record. Advance the separately-persisted
  // terminal watermark only after that record is durable; the inverse order
  // made a SIGKILL permanently suppress the missing task on restart.
  if (durable) {
    session.hotLastFinishTs = Date.parse(session.activity?.updatedAt) || Date.now();
  }
  return { durable };
}

let cancelHotLaneFloor = null;

function reconcileHotLaneFloor({ afterTaskPersist } = {}) {
  if (!taskStore) return [];
  const nowMs = Date.now();
  const surfaced = [];
  let watermarkAdvanced = false;
  for (const session of terminals.values()) {
    if (session.closed) continue;
    // Hooks mode: a low-confidence wait never opens a hot item (emitHotLaneSignal).
    if (session.activity?.state === "waiting" && session.aiWaitLowConfidence) continue;
    const tsMs = Date.parse(session.activity?.updatedAt) || 0;
    const existing = taskStore.get(`hot:${session.id}`);
    const existingEpisodeTs = Number(existing?.hotEpisodeTs);
    if (
      ["finished", "waiting"].includes(session.activity?.state) &&
      tsMs > 0 &&
      existing?.lane === "hot" &&
      existing.state === "asleep" &&
      Number.isFinite(existingEpisodeTs) &&
      existingEpisodeTs >= tsMs &&
      tsMs > (Number.isFinite(session.hotLastFinishTs)
        ? session.hotLastFinishTs
        : 0)
    ) {
      // A task-first direct sleep may survive a crash before the terminal-side
      // watermark commit. The asleep task is itself durable proof that this
      // episode was intentionally handled; repair the watermark without waking
      // the user's reminder.
      session.hotLastFinishTs = tsMs;
      watermarkAdvanced = true;
      continue;
    }
    const type = hotFloorDecision(
      session.activity?.state,
      tsMs,
      session.hotLastFinishTs,
      nowMs,
      AGENT_FINISH_NOTIFY_DEBOUNCE_MS,
      HOT_LANE_FLOOR_MAX_AGE_MS,
    );
    if (!type) continue;
    const { result, durable } = durableHotSignal({
      terminalId: session.id,
      type,
      title: agentLabel(session),
      episodeTs: tsMs,
      quiet: type === "completion" && cursorConversationAlreadySurfaced(session),
    });
    if (!durable) continue;
    if (!result?.noop) afterTaskPersist?.(session);
    session.hotLastFinishTs = tsMs; // advance so the same episode never re-fires
    watermarkAdvanced = true;
    if (!result?.noop) surfaced.push(session.id);
  }
  // Synchronous by design: a clear between a debounced watermark write and a
  // crash could otherwise resurrect the just-cleared loop on the next floor.
  if (watermarkAdvanced) saveTerminalRegistry();
  return surfaced;
}

let cancelSignalSpoolReplay = null;

let signalSpoolReplayActive = false;

let signalSpoolRedeliveryActive = false;

let signalSpoolBootCohort = new Set();

let signalSpoolBootEpisodeTs = new Map();

function commitAgentSignalEpisode(
  session,
  { episodeTs, spoolKey = null, spoolMtimeMs = null } = {},
) {
  const token = Number(episodeTs);
  if (!Number.isFinite(token) || token <= 0) return true;
  const currentToken = Number(session.agentLastSignalEpisodeTs);
  const cleanSpoolKey = cleanAgentSignalSpoolKey(spoolKey);
  const currentSpoolKey = cleanAgentSignalSpoolKey(
    session.agentLastSignalSpoolKey,
  );
  if (Number.isFinite(currentToken) && token < currentToken) {
    return true;
  }
  if (
    Number.isFinite(currentToken) &&
    token === currentToken &&
    currentSpoolKey !== cleanSpoolKey
  ) {
    // Equal logical tokens can occur only at a stale/tie boundary. Never let a
    // different key replace the durable raw frontier; an exact-key retry below
    // may repair a missing mtime, but a peer key is already accounted for.
    return true;
  }
  const previous = {
    episodeTs: session.agentLastSignalEpisodeTs,
    spoolKey: session.agentLastSignalSpoolKey,
    spoolMtimeMs: session.agentLastSignalSpoolMtimeMs,
  };
  session.agentLastSignalEpisodeTs = token;
  session.agentLastSignalSpoolKey = cleanSpoolKey;
  const boundary = Number(spoolMtimeMs);
  if (
    !Number.isFinite(currentToken) ||
    token > currentToken ||
    !Number.isFinite(Number(session.agentLastSignalSpoolMtimeMs))
  ) {
    session.agentLastSignalSpoolMtimeMs =
      Number.isFinite(boundary) && boundary > 0 ? boundary : token;
  }
  try {
    saveTerminalRegistry();
    return true;
  } catch (error) {
    session.agentLastSignalEpisodeTs = previous.episodeTs;
    session.agentLastSignalSpoolKey = previous.spoolKey;
    session.agentLastSignalSpoolMtimeMs = previous.spoolMtimeMs;
    log.error(
      `Unable to persist signal episode for terminal ${session.id}:`,
      error?.message || error,
    );
    return false;
  }
}

function durableSignalEpisodeState() {
  const state = new Map();
  const ensure = (terminalId) => {
    if (!state.has(terminalId)) {
      state.set(terminalId, {
        floor: 0,
        lastSignalEpisodeTs: null,
        lastSignalSpoolKey: null,
        lastSignalSpoolMtimeMs: null,
        acceptedSpoolEpisodes: new Map(),
      });
    }
    return state.get(terminalId);
  };
  const noteFloor = (terminalId, value) => {
    const episodeTs = Number(value);
    if (!terminalId || !Number.isFinite(episodeTs) || episodeTs <= 0) return;
    const entry = ensure(terminalId);
    entry.floor = Math.max(entry.floor, episodeTs);
  };
  const noteAccepted = (
    terminalId,
    spoolKey,
    episodeValue,
    spoolMtimeValue,
    source,
  ) => {
    const key = cleanAgentSignalSpoolKey(spoolKey);
    const episodeTs = Number(episodeValue);
    if (!terminalId || !key || !Number.isFinite(episodeTs) || episodeTs <= 0) {
      return;
    }
    const rawMtime = Number(spoolMtimeValue);
    const identity = {
      episodeTs,
      spoolKey: key,
      spoolMtimeMs:
        Number.isFinite(rawMtime) && rawMtime > 0 ? rawMtime : null,
      source,
    };
    const accepted = ensure(terminalId).acceptedSpoolEpisodes;
    const previous = accepted.get(key);
    if (
      !previous ||
      episodeTs > previous.episodeTs ||
      (episodeTs === previous.episodeTs &&
        !Number.isFinite(previous.spoolMtimeMs) &&
        Number.isFinite(identity.spoolMtimeMs))
    ) {
      accepted.set(key, identity);
    }
    noteFloor(terminalId, episodeTs);
  };
  const noteSession = (item, { registry = false } = {}) => {
    if (!item || typeof item.id !== "string") return;
    noteFloor(item.id, item.hotLastFinishTs);
    noteFloor(item.id, item.agentLastSignalEpisodeTs);
    const entry = ensure(item.id);
    const lastSignalEpisodeTs = Number(item.agentLastSignalEpisodeTs);
    if (Number.isFinite(lastSignalEpisodeTs) && lastSignalEpisodeTs > 0) {
      entry.lastSignalEpisodeTs = lastSignalEpisodeTs;
      entry.lastSignalSpoolKey = cleanAgentSignalSpoolKey(
        item.agentLastSignalSpoolKey,
      );
      const lastSignalSpoolMtimeMs = Number(
        item.agentLastSignalSpoolMtimeMs,
      );
      entry.lastSignalSpoolMtimeMs = Number.isFinite(lastSignalSpoolMtimeMs)
        ? lastSignalSpoolMtimeMs
        : null;
      noteAccepted(
        item.id,
        entry.lastSignalSpoolKey,
        lastSignalEpisodeTs,
        entry.lastSignalSpoolMtimeMs,
        "cursor",
      );
    }
    const pendingEpisodeTs = Number(
      item.agentDonePendingEpisodeTs ?? item.aiPendingDoneEpisodeTs,
    );
    const pendingSpoolKey = cleanAgentSignalSpoolKey(
      item.agentDonePendingSpoolKey ?? item.aiPendingDoneSpoolKey,
    );
    if (
      pendingSpoolKey &&
      Number.isFinite(pendingEpisodeTs) &&
      pendingEpisodeTs > 0 &&
      (registry || !item.aiPendingDone || item.aiPendingDone.persisted === true)
    ) {
      noteAccepted(
        item.id,
        pendingSpoolKey,
        pendingEpisodeTs,
        item.agentDonePendingSpoolMtimeMs ??
          item.aiPendingDoneSpoolMtimeMs,
        "pending",
      );
    }
  };

  for (const item of readTerminalRegistry()) noteSession(item, { registry: true });
  for (const session of terminals.values()) noteSession(session);
  const liveTasks = taskStore?.list() || [];
  const historicalTasks = taskStore?.historyList() || [];
  for (const item of [...liveTasks, ...historicalTasks]) {
    if (typeof item?.id !== "string" || !item.id.startsWith("hot:")) continue;
    const terminalId = item.id.slice("hot:".length);
    noteFloor(terminalId, item.hotEpisodeTs);
    const signalKey = cleanAgentSignalSpoolKey(item.hotSignalKey);
    const episodeTs = Number(item.hotEpisodeTs);
    if (signalKey && Number.isFinite(episodeTs) && episodeTs > 0) {
      noteAccepted(
        terminalId,
        signalKey,
        episodeTs,
        item.hotSignalMtimeMs,
        liveTasks.includes(item) ? "task-live" : "task-history",
      );
    }
  }
  return state;
}

function compareSignalSpoolOrder(left, right) {
  const leftMtime = Number(left?.spoolMtimeMs ?? left?.mtime);
  const rightMtime = Number(right?.spoolMtimeMs ?? right?.mtime);
  if (Number.isFinite(leftMtime) && Number.isFinite(rightMtime)) {
    if (leftMtime !== rightMtime) return leftMtime - rightMtime;
  } else if (Number.isFinite(leftMtime)) {
    return 1;
  } else if (Number.isFinite(rightMtime)) {
    return -1;
  }
  const leftKey = cleanAgentSignalSpoolKey(left?.spoolKey ?? left?.key) || "";
  const rightKey = cleanAgentSignalSpoolKey(right?.spoolKey ?? right?.key) || "";
  return leftKey.localeCompare(rightKey);
}

function ensureTaskSignalStateDurable() {
  if (!taskStore) return true;
  const persisted = taskStore.flush();
  if (!persisted.ok) {
    log.error("Unable to persist task state before signal WAL reconciliation");
  }
  return persisted.ok;
}

function acceptedSignalIdentityForSession(session, spoolKey) {
  const key = cleanAgentSignalSpoolKey(spoolKey);
  if (!session || !key) return null;
  const candidates = [];
  if (
    cleanAgentSignalSpoolKey(session.agentLastSignalSpoolKey) === key &&
    Number.isFinite(session.agentLastSignalEpisodeTs)
  ) {
    candidates.push({
      episodeTs: Number(session.agentLastSignalEpisodeTs),
      spoolKey: key,
      spoolMtimeMs: Number.isFinite(session.agentLastSignalSpoolMtimeMs)
        ? Number(session.agentLastSignalSpoolMtimeMs)
        : null,
      source: "cursor",
    });
  }
  if (
    cleanAgentSignalSpoolKey(session.aiPendingDoneSpoolKey) === key &&
    Number.isFinite(session.aiPendingDoneEpisodeTs) &&
    (!session.aiPendingDone || session.aiPendingDone.persisted === true)
  ) {
    candidates.push({
      episodeTs: Number(session.aiPendingDoneEpisodeTs),
      spoolKey: key,
      spoolMtimeMs: Number.isFinite(session.aiPendingDoneSpoolMtimeMs)
        ? Number(session.aiPendingDoneSpoolMtimeMs)
        : null,
      source: "pending",
    });
  }
  const id = `hot:${session.id}`;
  const item = taskStore?.get(id);
  if (
    cleanAgentSignalSpoolKey(item?.hotSignalKey) === key &&
    Number.isFinite(item?.hotEpisodeTs)
  ) {
    candidates.push({
      episodeTs: Number(item.hotEpisodeTs),
      spoolKey: key,
      spoolMtimeMs: Number.isFinite(item.hotSignalMtimeMs)
        ? Number(item.hotSignalMtimeMs)
        : null,
      source: "task-live",
    });
  }
  const historical = taskStore
    ?.historyList()
    .find((candidate) => candidate.id === id && candidate.hotSignalKey === key);
  if (Number.isFinite(historical?.hotEpisodeTs)) {
    candidates.push({
      episodeTs: Number(historical.hotEpisodeTs),
      spoolKey: key,
      spoolMtimeMs: Number.isFinite(historical.hotSignalMtimeMs)
        ? Number(historical.hotSignalMtimeMs)
        : null,
      source: "task-history",
    });
  }
  return candidates.sort(
    (a, b) =>
      b.episodeTs - a.episodeTs || compareSignalSpoolOrder(b, a),
  )[0] || null;
}

function acceptedSignalEpisodeForSession(session, spoolKey) {
  return acceptedSignalIdentityForSession(session, spoolKey)?.episodeTs ?? null;
}

function signalSpoolEntryIdentity(entry) {
  const file = entry.file || entry.f;
  const spoolKey = signalSpoolCohortKey(entry.name || file);
  return {
    ...entry,
    file,
    terminalId:
      entry.terminalId || parseSignalSpoolEntry(file, { fs: fsSync })?.terminalId || null,
    spoolKey,
    spoolMtimeMs: Number(entry.mtime),
  };
}

function acceptedSignalFrontier(entry, rawByKey) {
  let frontier = null;
  for (const identity of entry?.acceptedSpoolEpisodes?.values?.() || []) {
    const raw = rawByKey.get(identity.spoolKey);
    const candidate = {
      ...identity,
      spoolMtimeMs: Number.isFinite(identity.spoolMtimeMs)
        ? identity.spoolMtimeMs
        : Number.isFinite(raw?.spoolMtimeMs)
          ? raw.spoolMtimeMs
          : null,
    };
    if (
      !frontier ||
      candidate.episodeTs > frontier.episodeTs ||
      (candidate.episodeTs === frontier.episodeTs &&
        compareSignalSpoolOrder(candidate, frontier) > 0)
    ) {
      frontier = candidate;
    }
  }
  return frontier;
}

function allocateSignalSpoolEpisodeTokens(entries, { repairCursors = true } = {}) {
  const tokens = new Map();
  tokens.ok = false;
  if (!ensureTaskSignalStateDurable()) return tokens;
  const normalized = entries
    .map(signalSpoolEntryIdentity)
    .filter(
      (entry) =>
        entry.terminalId &&
        entry.spoolKey &&
        Number.isFinite(entry.spoolMtimeMs) &&
        entry.spoolMtimeMs > 0,
    )
    .sort(
      (a, b) =>
        compareSignalSpoolOrder(a, b) ||
        String(a.terminalId).localeCompare(String(b.terminalId)),
    );
  const durable = durableSignalEpisodeState();
  const rawByTerminalKey = new Map();
  for (const entry of normalized) {
    rawByTerminalKey.set(`${entry.terminalId}\u0000${entry.spoolKey}`, entry);
  }
  const frontierByTerminal = new Map();
  for (const [terminalId, state] of durable) {
    const rawByKey = new Map();
    for (const [key] of state.acceptedSpoolEpisodes) {
      const raw = rawByTerminalKey.get(`${terminalId}\u0000${key}`);
      if (raw) rawByKey.set(key, raw);
    }
    const frontier = acceptedSignalFrontier(state, rawByKey);
    if (!frontier) continue;
    frontierByTerminal.set(terminalId, frontier);
    const session = terminals.get(terminalId);
    if (
      repairCursors &&
      session &&
      (!Number.isFinite(session.agentLastSignalEpisodeTs) ||
        frontier.episodeTs > session.agentLastSignalEpisodeTs ||
        (frontier.episodeTs === session.agentLastSignalEpisodeTs &&
          cleanAgentSignalSpoolKey(session.agentLastSignalSpoolKey) ===
            frontier.spoolKey &&
          !Number.isFinite(session.agentLastSignalSpoolMtimeMs))) &&
      !commitAgentSignalEpisode(session, frontier)
    ) {
      return tokens;
    }
  }
  const lastEpisodeByTerminal = new Map(
    [...durable.entries()].map(([terminalId, entry]) => [terminalId, entry.floor]),
  );
  const assignedByKey = new Map();
  for (const entry of normalized) {
    const { terminalId, spoolKey: key } = entry;
    const baseEpisode = Math.floor(entry.spoolMtimeMs);
    if (!terminalId || !Number.isFinite(baseEpisode) || baseEpisode <= 0) continue;
    const terminalKey = `${terminalId}\u0000${key}`;
    const duplicateKey = assignedByKey.get(terminalKey);
    let episodeTs;
    if (Number.isFinite(duplicateKey)) {
      episodeTs = duplicateKey;
    } else {
      const prior = durable.get(terminalId);
      const accepted = prior?.acceptedSpoolEpisodes?.get(key);
      const frontier = frontierByTerminal.get(terminalId);
      if (Number.isFinite(accepted?.episodeTs)) {
        episodeTs = accepted.episodeTs;
      } else if (
        frontier &&
        Number.isFinite(frontier.spoolMtimeMs) &&
        compareSignalSpoolOrder(entry, frontier) <= 0
      ) {
        // A delayed WAL older than the last accepted journal keeps its original
        // ordering boundary so the endpoint can discard it. Clamp to the accepted
        // logical episode: raw filesystem clocks can be ahead of logical tokens.
        episodeTs = Math.min(baseEpisode, frontier.episodeTs);
      } else if (
        !frontier &&
        Number.isFinite(prior?.floor) &&
        entry.spoolMtimeMs < prior.floor
      ) {
        episodeTs = Math.min(baseEpisode, prior.floor);
      } else {
        episodeTs = Math.max(
          baseEpisode,
          (lastEpisodeByTerminal.get(terminalId) || 0) + 1,
        );
      }
      assignedByKey.set(terminalKey, episodeTs);
    }
    lastEpisodeByTerminal.set(
      terminalId,
      Math.max(lastEpisodeByTerminal.get(terminalId) || 0, episodeTs),
    );
    tokens.set(key, episodeTs);
  }
  tokens.ok = true;
  return tokens;
}

function captureSignalSpoolBootCohort() {
  // Membership by canonical STEM (includes stat-failed entries): a record caught
  // mid `.pending` -> `.spool` rename is still part of the down-window cohort.
  return new Set(
    readSignalSpool({ spoolDir: SIGNAL_SPOOL_DIR, fs: fsSync }).map((e) => e.spoolKey),
  );
}

function currentSignalSpoolEntries() {
  // Drop stat-failed entries (mtime null) — same as the old `mtime > 0` filter.
  return readSignalSpool({ spoolDir: SIGNAL_SPOOL_DIR, fs: fsSync })
    .filter((e) => e.mtime != null)
    .map((e) => ({ name: e.name, file: e.file, mtime: e.mtime }));
}

// The replay-only transcript-size refresh: once the exact trusted claude session +
// real transcript path match, refresh the maximum readable size from that file so a
// persisted resume snapshot that predates a real down-window Stop can still see the
// work. Fail-closed on any mismatch/error. The live route passes evidenceSession
// null instead (bytes appended after Stop must never count retroactively). Returns
// a bounded evidence session or null; classifyAgentSignal uses it only for `stop`.
function boundedStopEvidenceSession(body, session) {
  const resume = normalizeAgentResume(session?.agentResume);
  if (resume?.provider !== "claude") return null;
  let bodyTranscriptPath = null;
  try {
    bodyTranscriptPath = fsSync.realpathSync(path.resolve(String(body?.transcript_path || "")));
  } catch {
    return null; // legacy/malformed spool: stale-task recovery remains fail-closed
  }
  if (
    String(body?.session_id || "").trim().toLowerCase() !== resume.sessionId ||
    bodyTranscriptPath !== resume.transcriptPath
  ) {
    return null;
  }
  try {
    const currentBytes = fsSync.statSync(resume.transcriptPath).size;
    if (Number.isSafeInteger(currentBytes) && currentBytes >= 0) {
      return { agentResume: { ...resume, transcriptBytes: currentBytes } };
    }
  } catch {
    /* missing/truncated transcript remains fail-closed */
  }
  return null;
}

// Boot/redelivery replay decision — the SAME dispatch the live route uses, via the
// shared classifyAgentSignal (agent-signal.js). classifyStopPayloadWork stays here
// (activity/recovery layer); the replay-only transcript refresh is passed as
// evidenceSession.
function resolveSpooledHotDecision(rawType, body, session) {
  return classifyAgentSignal(rawType, body, {
    session,
    evidenceSession: boundedStopEvidenceSession(body, session),
    classifyStopPayloadWork,
    review: isReviewTerminal(session),
    stopClassifier,
  });
}

function resolveSpooledHotOutcome(rawType, body, session) {
  return resolveSpooledHotDecision(rawType, body, session)?.outcome || null;
}

async function corroborateBootStaleBackgroundStop(session, episodeTs) {
  // Process-table reconciliation is the authority for whether the provider
  // survived the outage. Never decide from the persisted pre-crash activity or
  // from a mirror footer while that proof is still in flight.
  await waitForAgentBootReconcile(session);
  const resume = normalizeAgentResume(session.agentResume);
  if (resume?.provider !== "claude") return null;
  if (resume.foregroundActive === false) return "completion";

  let verdict = "unknown";
  const screen = mirrorForRead(session, { seed: true }); // a decision read seeds a dormant mirror
  if (SCREEN_STATE_ENABLED && screen && !screen.broken && !screen.disposed) {
    try {
      const view = await screen.readViewport();
      if (view) {
        verdict = classifyAgentFooter(agentViewFooterLines(view, SCREEN_FOOTER_ROWS).join("\n"));
      }
    } catch {
      /* unavailable corroboration retains the WAL below */
    }
  }

  const provider = currentClaudeProviderStatus(session);
  const providerFresh =
    Number.isFinite(provider?.statusUpdatedAt) &&
    provider.statusUpdatedAt >=
      episodeTs - CLAUDE_STALE_STOP_PROVIDER_SKEW_MS;
  const providerIdle = provider?.status === "idle" && providerFresh;
  const providerWorking =
    claudeProviderStatusProvesWork(provider) && providerFresh;

  // Positive current work wins even when the other observer says idle. A busy
  // footer can be stale across a host link outage, but treating it as work
  // is the fail-safe direction; provider-exit proof above is the sole bypass.
  if (providerWorking || verdict === "busy" || verdict === "background") {
    return "running";
  }
  if (providerIdle && verdict === "idle") return "completion";
  return null; // surviving but unavailable/stale/ambiguous: retain and retry
}

function bootSpooledSignalMatchesSession(
  session,
  { rawType, body, invocation, invocationPresent = false },
) {
  if (
    !session ||
    session.closed ||
    terminals.get(session.id) !== session
  ) {
    return false;
  }
  const resume = normalizeAgentResume(session?.agentResume);
  if (
    invocationPresent &&
    (!invocation ||
      (invocation !== session?.agentInvocationToken &&
        !isJustExitedAgentInvocation(session, invocation)))
  ) {
    return false;
  }
  const claudeStop =
    rawType === "stop" ||
    rawType === "claude-stop-failure" ||
    (rawType === "legacy-done" && body?.hook_event_name === "Stop");
  const payloadSessionId = claudeStop
    ? String(body?.session_id || "").trim().toLowerCase()
    : "";
  if (
    payloadSessionId &&
    (resume?.provider !== "claude" ||
      resume.sessionId !== payloadSessionId)
  ) {
    return false;
  }
  return true;
}

// A Reviews session has no hot loop to carry a turn that ended while the server
// was down: the spooled hook is its only completion record, and restore already
// downgraded the turn to idle. Settle it through the review hook instead, stamped
// at the hook's own time. A spooled wait is a real prompt (a question-only stop
// classifies as a completion for reviews) that nobody could answer meanwhile, so
// it stays ASKING as the live route would have left it — never READY, where a
// verdict's Enter would land in the prompt. Live running/waiting state observed
// since restore is newer than the hook and keeps the turn. Without a re-armed
// foreground agent a completion keeps only its evidence stamp — the projection
// still sees the turn end, and no ready card fires.
function recordSpooledReviewOutcome(session, outcome, signalAtMs, rawType = null) {
  if (["running", "waiting"].includes(session.activity?.state)) return;
  if (outcome === "waiting") {
    if (session.aiSession) {
      setTerminalActivity(
        session,
        "waiting",
        {
          command: session.aiSession.command,
          kind: session.aiSession.kind,
        },
        { waitOrigin: rawType === "claude-notification" ? "prompt" : "message" },
      );
    }
    return;
  }
  session.aiRunEvidence = true;
  const idleEvidenceAtMs = Math.max(
    Math.floor(signalAtMs),
    (session.busyEvidenceAt || 0) + 1,
  );
  session.idleEvidenceAt = idleEvidenceAtMs;
  if (!session.aiSession) return;
  setTerminalActivity(
    session,
    "finished",
    { command: session.aiSession.command, kind: session.aiSession.kind },
    { idleEvidenceAtMs },
  );
}

async function replaySignalSpool({ afterTaskPersist } = {}) {
  if (!taskStore) return { recovered: 0, dropped: 0, pruned: 0 };
  if (signalSpoolReplayActive) {
    return { recovered: 0, dropped: 0, pruned: 0, busy: true };
  }
  signalSpoolReplayActive = true;
  try {
  // Cohort members only, oldest first (so a later "waiting" supersedes an earlier
  // "done" for the same terminal via hotSignal's in-place re-fire). A stat-failed
  // cohort entry (mtime null) is DEFERRED to the next 2s tick rather than sorted
  // as bogus-oldest — it stays a cohort member by stem, so it is never lost.
  const stamped = readSignalSpool({ spoolDir: SIGNAL_SPOOL_DIR, fs: fsSync })
    .filter((e) => signalSpoolBootCohort.has(e.spoolKey) && e.mtime != null)
    .map((e) => ({ f: e.file, mtime: e.mtime }));
  // Reconcile every durable task/pending identity with its surviving WAL BEFORE
  // TTL/cap pruning. A crash after the semantic store commit but before the
  // terminal cursor write leaves this file as the only raw ordering boundary.
  signalSpoolBootEpisodeTs = allocateSignalSpoolEpisodeTokens(stamped);
  if (!signalSpoolBootEpisodeTs.ok) {
    return { recovered: 0, dropped: 0, pruned: 0, persistenceFailed: true };
  }
  let pruned = 0;
  if (stamped.length > SIGNAL_SPOOL_MAX) {
    for (const { f } of stamped.splice(0, stamped.length - SIGNAL_SPOOL_MAX)) {
      try {
        fsSync.unlinkSync(f);
      } catch {
        /* ignore */
      }
      pruned++;
    }
  }
  const nowMs = Date.now();
  let recovered = 0;
  let dropped = 0;
  for (const { f, mtime } of stamped) {
    try {
      // `.pending` is the helper's write-ahead state while curl is in flight.
      // Reclaim it only after well beyond curl's 2s deadline; ordinary failures
      // rename to `.spool` immediately, while a killed helper cannot strand the
      // sole durable copy forever.
      if (
        f.endsWith(".pending") &&
        (!mtime || nowMs - mtime < SIGNAL_SPOOL_PENDING_GRACE_MS)
      ) {
        continue;
      }
      const ttlExpired = Boolean(
        mtime && nowMs - mtime > SIGNAL_SPOOL_TTL_MS,
      );
      const parsed = parseSignalSpoolEntry(f, { fs: fsSync });
      if (!parsed) continue; // unreadable — leave for the next tick / TTL
      const { terminalId, rawType, invocationPresent, invocation, body } = parsed;
      const session = terminalId ? terminals.get(terminalId) : null;
      if (!session) {
        fsSync.unlinkSync(f);
        dropped++;
        continue;
      }
      // A read-only terminal's signal (a newer version's host, 4.13; a live
      // legacy dtach master, 4.14) belongs to no host of this version's: never
      // consumed here, only aged out. Checked again after the barrier below: a
      // legacy entry turns read-only when its liveness probe answers, which can
      // land during that await.
      const readOnlyAgedOut = () => {
        if (!session.readOnly) return false;
        if (ttlExpired) {
          fsSync.unlinkSync(f);
          dropped++;
        }
        return true;
      };
      if (readOnlyAgedOut()) continue;
      // Every down-window signal waits for the process-table barrier. Besides
      // making a provider-exited prompt non-actionable, this prevents direct
      // store replay from bypassing a replacement foreground lifecycle. Recheck
      // the exact invocation/session again after any later corroboration await.
      await waitForAgentBootReconcile(session);
      if (readOnlyAgedOut()) continue;
      // Bounded by live terminals; a since-closed terminal was already handled by
      // hotTerminalGone. Stale-turn / id-reuse guard = the endpoint's invocationMismatch
      // + retired-token checks. When the spooled token is absent we cannot prove it
      // stale, so proceed (the id itself is a UUID that is never reused).
      if (
        !bootSpooledSignalMatchesSession(session, {
          rawType,
          body,
          invocation,
          invocationPresent,
        })
      ) {
        fsSync.unlinkSync(f);
        dropped++;
        continue;
      }
      const resolved = resolveSpooledHotDecision(rawType, body, session);
      // Ordinary old/malformed records remain bounded by the 24h TTL. The one
      // exception is an exact Claude Stop whose task metadata is transcript-
      // proven stale but whose live provider/footer evidence is inconclusive.
      // That WAL is the sole completion record; retain it until corroboration
      // resolves it, while SIGNAL_SPOOL_MAX still bounds total disk growth.
      const retainPastTtlForCorroboration = Boolean(
        resolved?.outcome === "completion" &&
          resolved.staleTaskMetadata,
      );
      if (ttlExpired && !retainPastTtlForCorroboration) {
        fsSync.unlinkSync(f);
        dropped++;
        continue;
      }
      let outcome = resolved?.outcome || null;
      const spoolKey = signalSpoolCohortKey(f);
      const episodeTs =
        signalSpoolBootEpisodeTs.get(spoolKey) ??
        Math.floor(mtime || nowMs);
      const acceptedEpisodeTs = acceptedSignalEpisodeForSession(
        session,
        spoolKey,
      );
      const sameAcceptedWal = Number.isFinite(acceptedEpisodeTs);
      const olderAcceptedWal =
        Number.isFinite(session.agentLastSignalEpisodeTs) &&
        episodeTs <= session.agentLastSignalEpisodeTs;
      if (sameAcceptedWal || olderAcceptedWal) {
        if (
          sameAcceptedWal &&
          !commitAgentSignalEpisode(session, {
            episodeTs: acceptedEpisodeTs,
            spoolKey,
            spoolMtimeMs: mtime,
          })
        ) {
          continue;
        }
        fsSync.unlinkSync(f);
        continue;
      }
      const pendingEpisodeTs = Number.isFinite(session.aiPendingDoneEpisodeTs)
        ? Number(session.aiPendingDoneEpisodeTs)
        : Number(session.aiPendingDoneAt);
      const pendingAlreadyDurable =
        Number.isFinite(pendingEpisodeTs) &&
        pendingEpisodeTs >= episodeTs &&
        (!session.aiPendingDone || session.aiPendingDone.persisted === true);
      const activityAlreadyAccounted =
        !Number.isFinite(session.agentLastSignalEpisodeTs) &&
        Number.isFinite(Number(session.hotLastFinishTs)) &&
        Number(session.hotLastFinishTs) >= episodeTs;
      // Ambiguous delivery can mean the live endpoint committed but its HTTP
      // response was reset. Never bypass a durable pending confirmation, and
      // never resurrect an episode already committed/cleared via its registry
      // watermark. The journal record has served its purpose in both cases.
      if (
        (outcome === "completion" || outcome === "waiting") &&
        (pendingAlreadyDurable || activityAlreadyAccounted)
      ) {
        if (
          !commitAgentSignalEpisode(session, {
            episodeTs,
            spoolKey,
            spoolMtimeMs: mtime,
          })
        ) {
          continue;
        }
        fsSync.unlinkSync(f);
        continue;
      }
      if (outcome === "completion" && resolved?.staleTaskMetadata) {
        outcome = await corroborateBootStaleBackgroundStop(
          session,
          mtime || episodeTs,
        );
        if (
          !bootSpooledSignalMatchesSession(session, {
            rawType,
            body,
            invocation,
            invocationPresent,
          })
        ) {
          fsSync.unlinkSync(f);
          dropped++;
          continue;
        }
        if (!outcome) continue;
      }
      // Corroboration can await process-table and screen evidence while a newer
      // direct hook commits. Recheck the durable cursor at the last possible
      // point so the older boot record cannot win after that await.
      if (!ensureTaskSignalStateDurable()) continue;
      const acceptedAfterAwait = acceptedSignalEpisodeForSession(
        session,
        spoolKey,
      );
      if (
        Number.isFinite(acceptedAfterAwait) ||
        (Number.isFinite(session.agentLastSignalEpisodeTs) &&
          episodeTs <= session.agentLastSignalEpisodeTs)
      ) {
        if (
          Number.isFinite(acceptedAfterAwait) &&
          !commitAgentSignalEpisode(session, {
            episodeTs: acceptedAfterAwait,
            spoolKey,
            spoolMtimeMs: mtime,
          })
        ) {
          continue;
        }
        fsSync.unlinkSync(f);
        continue;
      }
      if (
        outcome === "waiting" &&
        normalizeAgentResume(session.agentResume)?.foregroundActive === false
      ) {
        // A prompt cannot remain actionable after its owning provider exited;
        // match the live redelivery endpoint's recovery semantics.
        if (
          !commitAgentSignalEpisode(session, {
            episodeTs,
            spoolKey,
            spoolMtimeMs: mtime,
          })
        ) {
          continue;
        }
        fsSync.unlinkSync(f);
        continue;
      }
      if (!["completion", "waiting", "running", "input"].includes(outcome)) {
        fsSync.unlinkSync(f);
        dropped++;
        continue;
      }
      if (
        (outcome === "completion" || outcome === "waiting") &&
        isReviewTerminal(session)
      ) {
        recordSpooledReviewOutcome(session, outcome, mtime || episodeTs, rawType);
      }
      // recoveredPulse: this loop is born into the boot snapshot (no client is
      // connected yet), so mark it so the FE fires the one-shot arrival pulse the
      // delta path would have — otherwise a wake dropped during a restart lands as a
      // silent badge increment (the recurring "I didn't get a wake after a restart").
      let durable = true;
      if (outcome === "completion") {
        let hotResult;
        ({ durable, result: hotResult } = durableHotSignal({
          terminalId,
          type: "completion",
          title: agentLabel(session),
          recoveredPulse: true,
          episodeTs,
          signalKey: spoolKey,
          signalMtimeMs: mtime,
        }));
        if (durable && hotResult?.reason !== "review-session") recovered++;
      } else if (outcome === "waiting") {
        let hotResult;
        ({ durable, result: hotResult } = durableHotSignal({
          terminalId,
          type: "waiting-for-input",
          title: agentLabel(session),
          recoveredPulse: true,
          episodeTs,
          signalKey: spoolKey,
          signalMtimeMs: mtime,
        }));
        if (durable && hotResult?.reason !== "review-session") recovered++;
        session.hotWaitOrigin = null; // a recovered wait's origin is unknown (hasOpenQuestion)
      } else if (outcome === "running") {
        const result = durableHotResume(
          terminalId,
          episodeTs,
          spoolKey,
          mtime,
        );
        durable = result?.ok !== false;
      } else if (outcome === "input") {
        // Fenced at the WAL's raw time: a completion that a non-signal path
        // (screen settle, quiet timer, floor) opened after this submit stays.
        const result = clearHotAttentionForUserSubmit(session, {
          submittedAtMs: mtime,
        });
        durable = result?.ok !== false;
      }
      // A recovered loop and its one-shot spool form another two-store commit:
      // retain the spool for the next boot unless tasks.json is already durable.
      if (!durable) continue;
      if (outcome === "completion" || outcome === "waiting") {
        // Test seam at the real split-commit boundary: semantic task is durable,
        // while the terminal cursor and WAL acknowledgement have not committed.
        afterTaskPersist?.({ terminalId, file: f });
      }
      if (
        !commitAgentSignalEpisode(session, {
          episodeTs,
          spoolKey,
          spoolMtimeMs: mtime,
        })
      ) {
        continue;
      }
      fsSync.unlinkSync(f); // one-shot regardless of outcome
    } catch (err) {
      try {
        fsSync.unlinkSync(f);
      } catch {
        /* ignore */
      }
      dropped++;
      log.error("replaySignalSpool: dropped a bad spool entry:", err?.message || err);
    }
  }
  if (recovered || dropped || pruned) {
    log.info(
      `replaySignalSpool: recovered ${recovered} hot loop(s), dropped ${dropped} stale/foreign, pruned ${pruned} over cap`,
    );
  }
  return { recovered, dropped, pruned };
  } finally {
    signalSpoolReplayActive = false;
  }
}

// A write-ahead record can become replayable just after the synchronous boot
// scan. Once the server is live, send such records back through the REAL HTTP
// activity state machine — store-only boot replay intentionally bypasses screen
// confirmation and would leave the tab/activity projection inconsistent here.
// The API token header (api-token.js) rides only on a record addressed to this
// server's own loopback port: a stale record for another port never carries it.
function signalRedeliveryAuth(url) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return {};
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname);
  // URL drops a default port (":80" reads ""), as the loop's own check reads it.
  return target.protocol === "http:" && loopback && Number(target.port || 80) === PORT ? readTokenHeaderFile(API_TOKEN_HEADER_PATH) : {};
}

async function redeliverLiveSignalSpool() {
  if (signalSpoolRedeliveryActive || isShuttingDown()) return;
  signalSpoolRedeliveryActive = true;
  try {
    // Non-cohort (post-down-window) entries only. Keep ALL of them, coercing a
    // stat-failed mtime to 0 (as before) so the token allocator and the overflow
    // prune below account for every entry; the per-entry loop's `if (!mtime)`
    // then skips the stat-failed ones.
    const entries = readSignalSpool({ spoolDir: SIGNAL_SPOOL_DIR, fs: fsSync })
      .filter((e) => !signalSpoolBootCohort.has(e.spoolKey))
      .map((e) => ({ file: e.file, mtime: e.mtime ?? 0 }));
    // Establish accepted raw frontiers before pruning. In particular, an
    // accepted-but-unacknowledged WAL may be the only surviving mtime/key pair
    // after its task/pending semantic commit won a crash race.
    const episodeTokens = allocateSignalSpoolEpisodeTokens(entries);
    if (!episodeTokens.ok) return;
    // Apply the same hard bound as boot replay before choosing retry work.
    // Slicing the oldest N left an unbounded tail invisible forever whenever
    // those N records kept returning 5xx; prune oldest overflow and process the
    // bounded newest set so a fresh actionable WAL cannot starve behind it.
    if (entries.length > SIGNAL_SPOOL_MAX) {
      for (const { file } of entries.splice(
        0,
        entries.length - SIGNAL_SPOOL_MAX,
      )) {
        try {
          fsSync.unlinkSync(file);
        } catch {
          /* raced another disposition */
        }
      }
    }
    const nowMs = Date.now();
    const blockedTerminals = new Set();
    for (let { file, mtime } of entries) {
      if (!mtime) continue;
      const parsed = parseSignalSpoolEntry(file, { fs: fsSync });
      if (!parsed) continue;
      const { url: u, terminalId, bodyStr } = parsed;
      if (terminalId && blockedTerminals.has(terminalId)) continue;
      if (
        file.endsWith(".pending") &&
        nowMs - mtime < SIGNAL_SPOOL_PENDING_GRACE_MS
      ) {
        // The oldest hook for this terminal may still be in flight. Do not let
        // a later outcome overtake it; other terminals remain independent.
        if (terminalId) blockedTerminals.add(terminalId);
        continue;
      }
      if (file.endsWith(".pending")) {
        const promoted = `${file.slice(0, -".pending".length)}.spool`;
        try {
          fsSync.renameSync(file, promoted);
          file = promoted;
        } catch {
          if (terminalId) blockedTerminals.add(terminalId);
          continue;
        }
      }
      const loopback =
        u?.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) &&
        Number(u.port || 80) === PORT &&
        Boolean(terminalId);
      if (!loopback) {
        try {
          fsSync.unlinkSync(file);
        } catch {
          /* ignore malformed/foreign record */
        }
        continue;
      }
      const body = parsed.body;
      const rawType = parsed.rawType;
      const session = terminals.get(terminalId);
      const resolved = session
        ? resolveSpooledHotDecision(rawType, body, session)
        : null;
      const retainPastTtlForCorroboration = Boolean(
        resolved?.outcome === "completion" && resolved.staleTaskMetadata,
      );
      if (
        nowMs - mtime > SIGNAL_SPOOL_TTL_MS &&
        !retainPastTtlForCorroboration
      ) {
        try {
          fsSync.unlinkSync(file);
        } catch {
          /* raced another disposition */
        }
        continue;
      }
      const spoolKey = signalSpoolCohortKey(file);
      const episodeTs =
        episodeTokens.get(spoolKey) ?? Math.floor(mtime);
      try {
        const response = await fetch(u, {
          method: "POST",
          headers: {
            ...signalRedeliveryAuth(u),
            "content-type": "application/json",
            "x-report-viewer-signal-episode": String(episodeTs),
            "x-report-viewer-signal-spool": spoolKey,
            "x-report-viewer-signal-spool-mtime": String(mtime),
          },
          body: bodyStr || undefined,
          signal: AbortSignal.timeout(2500),
        });
        // 2xx = durably accepted/ignored. 4xx = permanently invalid/stale. A
        // server-side failure keeps this WAL. A later higher-order outcome may
        // still proceed and then makes this record stale on the next pass; only
        // a young `.pending` (whose first POST may commit concurrently) blocks a
        // same-terminal suffix above.
        if (response.status < 500) {
          try {
            fsSync.unlinkSync(file);
          } catch {
            /* helper or another pass already removed it */
          }
        }
      } catch {
        // Server is still transitioning; keep the record for the next pass.
      }
    }
  } finally {
    signalSpoolRedeliveryActive = false;
  }
}

function setTerminalCwd(session, cwd) {
  if (!cwd || session.cwd === cwd) return;

  session.cwd = cwd;
  saveTerminalRegistry();
  broadcastTerminalMessage(session, {
    type: "terminal",
    terminal: terminalSummary(session),
  });
}

// PROVEN work evidence — a busy screen/output verdict, a work-start command, or an
// agent hook "running" signal (NEVER the bare input guess). This proves a blocked
// agent genuinely RESUMED, so it is where the WAKE hot-lane waiting-for-input
// outcome clear fires. hotResume is idempotent + a no-op with no live loop or a
// manual-clear (completion) loop. Submitted terminal input has its own explicit
// user-disposition path, hotInput. hotResume is called at each UNFENCED
// evidence-proving site:
// markAiWorkStarted's proven branch + the raw busy-output path (observeAiOutput) —
// a busy chunk while already running sets evidence directly and does NOT go through
// markAiWorkStarted, so the common answer->work resume (input guess promotes to
// running first, real work proves it after) would otherwise never clear the loop
// (BUG-1 fix + its follow-up, review 2026-07-10). NOT called from: (a)
// applyAgentSignal's unconditional evidence-set (that fires for the "waiting" signal
// too — clearing there would kill a loop as it opens); the running signal clears via
// markAiWorkStarted. (b) the throttled screen sampler (applyAgentScreenVerdict),
// which clears via a guarded hotResume AFTER its staleness fence — a fenced stale
// "busy" sample must not clear a loop a fresh "waiting" signal just opened.
// Non-input proof that the agent is (or just was) on a turn: a busy/background
// screen or output verdict, or one of the agent's own hook signals. The Reviews
// projection compares it with a send's timestamp to confirm the agent picked the
// send up; the input path never stamps it (observeAiInput is only a guess), and
// neither does a work-starting command line (it proves submission, not pickup).
function noteBusyEvidence(session) {
  session.busyEvidenceAt = Date.now();
}

function noteAiWorkEvidence(
  session,
  hotEpisodeTs = null,
  hotSignalKey = null,
  hotSignalMtimeMs = null,
) {
  session.aiRunEvidence = true;
  return durableHotResume(
    session.id,
    hotEpisodeTs,
    hotSignalKey,
    hotSignalMtimeMs,
  );
}

function markAiWorkStarted(
  session,
  extra = {},
  hotEpisodeTs = null,
  hotSignalKey = null,
  hotSignalMtimeMs = null,
) {
  if (!session.aiSession) return false;
  clearPendingAgentDone(session, { persist: false });

  // Track whether this run has shown AFFIRMATIVE work evidence. "input" is a
  // guess — Enter in claude's resume-session picker, a menu, or a slash command
  // submits too (the 2026-07-01 pinned-green workspace) — while every other
  // source (a work-starting command, an agent hook signal, a busy screen/output
  // verdict) proves real work. A run that never earns evidence settles back to
  // idle silently instead of firing a fabricated "Work completed".
  let resumeResult = { ok: true };
  if (extra.source === "input") {
    if (session.activity.state !== "running") session.aiRunEvidence = false;
  } else {
    resumeResult = noteAiWorkEvidence(
      session,
      hotEpisodeTs,
      hotSignalKey,
      hotSignalMtimeMs,
    );
  }

  const hotResult = setTerminalActivity(session, "running", {
    command: session.aiSession.command,
    kind: session.aiSession.kind,
    ...extra,
  });
  return resumeResult?.ok !== false && hotResult?.durable !== false;
}

function markAiWorkFinished(
  session,
  extra = {},
  hotEpisodeTs = null,
  hotSignalKey = null,
  hotSignalMtimeMs = null,
  surfacedBefore = null,
) {
  if (!session.aiSession && !session.activity.kind) return false;

  // The turn an API error ended (aiPendingStop: its StopFailure hook or the
  // screen's error frame) finishes as a stop, which the card and the stops
  // chip show; the marker is spent with this finish.
  const agentStop = session.aiPendingStop;
  session.aiPendingStop = null;
  return setTerminalActivity(
    session,
    "finished",
    {
      command: session.activity.command || session.aiSession?.command || null,
      kind: session.activity.kind || session.aiSession?.kind || null,
      ...(agentStop ? { stop: agentStop } : {}),
      ...extra,
    },
    { hotEpisodeTs, hotSignalKey, hotSignalMtimeMs, surfacedBefore },
  )?.durable !== false;
}

// A Claude root turn that its StopFailure hook says an API error ended (the
// /signal route's claude-stop-failure, past its root and invocation guards);
// `atMs` is the hook's own time (its write-ahead record). While the turn is
// not finished the marker waits for its finish (markAiWorkFinished, through
// the route's done confirmation) and outranks a screen marker; a busy screen
// before then proves the root went on and drops it. A turn that already
// finished (a quiet settle or the screen won the race, or a redelivered
// record) gets it in place. A hook older than the current run's start belongs
// to an earlier turn and marks nothing, and neither does one that finds a
// finished terminal whose run start is unknown (a restart since). A Reviews
// session never carries a marker: its turn just ends.
function noteAgentStopFailure(session, { error = null, message = "", atMs = Date.now() } = {}) {
  if (isReviewTerminal(session) || session.aiSession?.kind !== "claude") return false;
  const startedAt = session.aiRunStartedAt;
  if (Number.isFinite(startedAt) && atMs < startedAt) return false;
  const agentStop = buildAgentStop({ error, message, at: atMs, source: "hook" });
  if (session.activity?.state !== "finished") {
    session.aiPendingStop = agentStop;
    return true;
  }
  if (!Number.isFinite(startedAt)) return false;
  // A stop the screen already attached keeps its identity (`at`): the chip
  // keys its one alert on it.
  const current = session.activity.stop;
  return setFinishedAgentStop(
    session,
    isAgentStopShape(current) ? { ...agentStop, at: current.at } : agentStop,
  );
}

// The screen's fallback for the same stop (claudeFooterApiErrorStop, from a
// trusted idle sample of a running Claude turn with work evidence): a session
// launched before its StopFailure hook matched every error. The marker rides
// the ordinary settle; a hook marker already waiting outranks it.
function noteScreenAgentStop(session, apiErrorStop) {
  if (!apiErrorStop || session.aiPendingStop || isReviewTerminal(session)) return;
  if (session.aiSession?.kind !== "claude") return;
  session.aiPendingStop = buildAgentStop({
    error: null,
    message: apiErrorStop.message,
    at: Date.now(),
    source: "screen",
  });
}

// Attach (or, with null, drop) the stop of a terminal that is ALREADY
// finished, in place: the same activity object and epoch (updatedAt, its hot
// item and its card's ts unchanged), the state frame broadcast and the
// registry saved, and an existing agent card repurposed at its own ts, a
// content change that never alerts. A debounced first ingest still pending
// reads the marker itself when it fires.
function setFinishedAgentStop(session, agentStop) {
  if (session.activity?.state !== "finished") return false;
  const next = isAgentStopShape(agentStop)
    ? { ...agentStop, finishedAt: session.activity.updatedAt }
    : null;
  const current = session.activity.stop;
  if (!next && current === undefined) return false;
  if (next && JSON.stringify(next) === JSON.stringify(current)) return false;
  if (next) session.activity.stop = next;
  else delete session.activity.stop;
  broadcastTerminalMessage(session, {
    type: "state",
    activity: session.activity,
  });
  if (notificationStore && !isReviewTerminal(session) && !session.agentNotifyTimer) {
    const card = notificationStore.get?.(`agent:${session.id}`);
    const cardTs = Number(card?.ts);
    if (card && Number.isFinite(cardTs)) {
      notificationStore.ingest("agent", [{ ...agentCardPartial(session, "finished"), ts: cardTs }]);
    }
  }
  saveTerminalRegistry();
  return true;
}

// The stop is actionable only while its Claude is still the foreground
// process: an exit back to the shell (or the host's death) drops it in place.
function dropAgentStopOnExit(session) {
  session.aiPendingStop = null;
  setFinishedAgentStop(session, null);
}

// A dead shell/daemon can never finish, pause, or emit another screen verdict:
// settle a mid-run activity to idle NOW (resolving its agent card via ingest)
// instead of leaving the workspace pinned green/yellow until the next server
// restart. Called from the host exit path (markPtyhostExited);
// closeTerminalSession has its own resolve.
function settleActivityOnSessionExit(session) {
  clearPendingAgentDone(session);
  if (["running", "waiting"].includes(session.activity?.state)) {
    setTerminalActivity(session, "idle", {
      command: null,
      kind: null,
      pulseUntil: null,
    });
  }
  dropAgentStopOnExit(session);
  markAgentForegroundExited(session);
  session.aiSession = null;
  releaseAgentResumeClaim(session);
  updateSleepInhibitor();
}

function scheduleAiWorkFinished(session) {
  if (session.activity.state !== "running") return;
  // A candidate exact Stop owns the completion decision until its own
  // corroboration/fallback phase resolves. Screen/output samples must not arm a
  // parallel heuristic timer that can fire first and discard the durable
  // pending decision (especially across the stale-background recovery window).
  if (session.aiPendingDone) return;

  clearAiFinishTimer(session);
  // A parent parked on background work / a scheduled wake is quiet by design.
  // Its next proven busy phase clears the hold; its next exact Stop is the real
  // completion boundary. A dead-man here manufactures "Work completed" while
  // the agent explicitly says it is still waiting on child work.
  if (session.aiSignalHold) return;
  // Trust the agent's exact "done" signal when this session is known to emit one
  // (a claude/codex run with our hooks); the quiet timer then only guards against
  // a missed signal. Otherwise fall back to the fast 6s heuristic. An
  // EVIDENCE-LESS run (an input promotion that never showed work) always gets
  // the short window regardless of hook capability: no hook will fire for a
  // non-turn, so waiting the 120s fallback just prolongs phantom green while a
  // picker/menu repaints "waiting"/"unknown" verdicts at it.
  // A workflow row that moved recently is live work the root's footer does not
  // show (applyLiveWorkflowSample): no settle inside its hold.
  // Only a run with evidence: an input guess keeps its short window.
  const workflowLiveMs = session.aiRunEvidence ? workflowLiveRemainingMs(session) : 0;
  const quietMs = Math.max(
    session.aiExactCapable && session.aiRunEvidence ? AI_FINISH_FALLBACK_MS : AI_FINISH_QUIET_MS,
    workflowLiveMs,
  );
  session.aiFinishTimer = setTimeout(() => {
    if (session.activity.state !== "running") return;
    if (!session.aiRunEvidence) {
      // This "run" was an input-only guess (Enter in a picker/menu/slash
      // command) that never showed any work: settle silently back to idle.
      // "finished" here would buzz a Work-completed for work that never
      // happened, and doing nothing pins the tab green forever. Also skip the
      // exact-capable downgrade — no signal SHOULD have come for a non-turn.
      setTerminalActivity(session, "idle", {
        command: session.aiSession?.command || session.activity.command || null,
        kind: session.aiSession?.kind || session.activity.kind || null,
      });
      return;
    }
    if (session.aiExactCapable && !session.aiSignalSeen) {
      // We waited the long window for an exact signal that never came — the hooks
      // probably aren't wired (old agent version / launched without our wrapper).
      // Revert to the quiet-timer heuristic for the rest of this session.
      session.aiExactCapable = false;
      // Visible too: the terminal summary's signalHealth reads "missing"
      // (agent-activity-lib.js agentSignalHealth) until a hook signal arrives
      // or the next agent starts.
      session.aiSignalMissingAt = Date.now();
      log.warn(
        `Terminal ${session.id}: no exact agent completion signal arrived; using quiet-timer heuristic.`,
      );
      broadcastTerminalMessage(session, {
        type: "terminal",
        terminal: terminalSummary(session),
      });
    }
    markAiWorkFinished(session);
  }, quietMs);
}

// True when a Claude Stop-hook payload shows the turn isn't really "done" — it
// paused but will resume. Claude fires Stop once per turn even when it merely
// pauses to wait for background work or a self-scheduled wakeup (the agent is
// auto-re-invoked later), so this distinguishes "paused, will resume" from a
// genuine "done". Two DIFFERENT shapes in the payload, NOT one uniform rule:
//   • background_tasks (run_in_background Bash, subagents, Workflows, MCP tasks)
//     carry a per-item `status`; "running" and "pending" both mean work is in
//     flight NOW (Claude emits either across current task implementations).
//   • session_crons (CronCreate / ScheduleWakeup / /loop) carry NO status —
//     their shape is {id, schedule, recurring, prompt}. Their mere PRESENCE
//     means this session is scheduled to wake itself later, i.e. the turn ended
//     but the agent will continue. An autonomous loop re-schedules a one-shot
//     wakeup every iteration, so a pending cron at Stop = "still looping".
// Requiring status==="running" on crons (a field they never have) made that half
// dead code, so every loop iteration read as "done" and fired a spurious "Work
// completed" — the autonomous-loop notification spam this corrects.
function classifyStopPayloadWork(
  body,
  session = null,
  providerSession = session,
) {
  if (!body || typeof body !== "object") {
    return {
      indicatesWork: false,
      runningTaskCount: 0,
      scheduledCronCount: 0,
      staleTaskMetadata: false,
      disprovedTaskIds: [],
      launchProvenTaskIds: [],
      orphanTaskIds: [],
      unresolvedTaskIds: [],
      malformedTaskCount: 0,
      launchEvidenceComplete: false,
    };
  }
  const runningTasks = (Array.isArray(body.background_tasks)
    ? body.background_tasks
    : []
  ).filter(
    (task) => task && (task.status === "running" || task.status === "pending"),
  );
  const scheduledCronCount = Array.isArray(body.session_crons)
    ? body.session_crons.length
    : 0;

  const resume = normalizeAgentResume(session?.agentResume);
  let evidence = claudeBackgroundTaskEvidence(
    runningTasks,
    [],
    resume?.sessionId,
  );
  const stopOffset = body._report_viewer_transcript_bytes;
  const observedTranscriptBytes = resume?.transcriptBytes;
  if (
    runningTasks.length > 0 &&
    resume?.provider === "claude" &&
    resume.transcriptPath &&
    Number.isSafeInteger(stopOffset) &&
    stopOffset >= 0 &&
    Number.isSafeInteger(observedTranscriptBytes) &&
    stopOffset <= observedTranscriptBytes
  ) {
    const provider = currentClaudeProviderStatus(providerSession);
    const snapshot = readJsonlTailThroughSnapshot(
      resume.transcriptPath,
      stopOffset,
    );
    const launchEvidenceComplete =
      claudeTranscriptCoversProviderEpoch(snapshot);
    evidence = claudeBackgroundTaskEvidence(
      runningTasks,
      snapshot?.records || [],
      resume.sessionId,
      {
        launchEvidenceComplete,
        launchEvidenceSinceMs: provider?.processStartedAt,
      },
    );
  }
  const unresolvedTaskCount =
    evidence.unresolvedTaskIds.length + evidence.malformedTaskCount;
  return {
    indicatesWork: scheduledCronCount > 0 || unresolvedTaskCount > 0,
    runningTaskCount: runningTasks.length,
    scheduledCronCount,
    staleTaskMetadata: evidence.allStale && scheduledCronCount === 0,
    ...evidence,
  };
}

function recordAgentResumeHook(
  session,
  provider,
  payload,
  {
    requireForeground = false,
    invocationToken = null,
    allowUnscoped = false,
  } = {},
) {
  const previous = normalizeAgentResume(session.agentResume);
  const recoverySessionId = previous?.sessionId || null;
  const hookInvocationToken = cleanAgentInvocationToken(invocationToken);
  const isSessionStart = payload?.hook_event_name === "SessionStart";
  const hookSource =
    typeof payload?.source === "string" ? payload.source.toLowerCase() : "";
  const retiredInvocation =
    hookInvocationToken &&
    hookInvocationToken !== session.agentInvocationToken &&
    session.agentRetiredInvocationTokens?.has(hookInvocationToken);
  const freshInvocationStart =
    isSessionStart &&
    hookInvocationToken &&
    hookInvocationToken !== session.agentInvocationToken &&
    !retiredInvocation &&
    session.agentRecoveryState !== "launching";

  if (requireForeground && session.aiSession?.kind !== provider) return false;
  if (!allowUnscoped && retiredInvocation) return false;
  if (
    !allowUnscoped &&
    session.agentInvocationToken &&
    hookInvocationToken !== session.agentInvocationToken &&
    !freshInvocationStart
  ) {
    return false;
  }
  if (
    session.aiSession?.kind &&
    session.aiSession.kind !== provider &&
    !freshInvocationStart
  ) {
    return false;
  }
  const currentKind =
    session.aiSession?.kind ||
    session.activity?.kind ||
    session.agentResume?.provider ||
    null;
  if (!isSessionStart && currentKind && currentKind !== provider) return false;

  const result = captureAgentResumeHook(session.agentResume, {
    provider,
    payload,
    fallbackCwd: session.cwd,
    codexThreadState:
      provider === "codex"
        ? readCodexThreadState(payload.session_id)
        : null,
  });
  const captured = normalizeAgentResume(result?.spec || result);
  if (!captured) return false;

  // A Fork window (agent-fork.js) for this launch: never bind the SOURCE's id
  // (a bootstrap, a Stop root refresh or a nested CLI reporting it would steal
  // the source's claim and mark this pane duplicate-session), and before its
  // first bind a Claude fork binds only the id it was launched with, unless
  // the pane's root Claude itself (its PID map) runs the reported id: an
  // in-TUI /clear, /new or /resume <other> before the fork's first turn (its
  // <NEW>.jsonl appears only with that turn, so nothing bound NEW yet). A
  // nested CLI or a stray hook has no such proof. Checked before any side
  // effect below; cleared at the launch's precmd or a non-agent preexec.
  const forkGuard =
    session.agentForkGuard?.provider === provider
      ? session.agentForkGuard
      : null;
  let forkGuardRefuses =
    Boolean(forkGuard) && captured.sessionId === forkGuard.sourceSessionId;
  if (
    forkGuard &&
    !forkGuardRefuses &&
    !forkGuard.bound &&
    forkGuard.expectSessionId &&
    captured.sessionId !== forkGuard.expectSessionId
  ) {
    const rootPayload = currentRootAgentResumePayload(session, provider);
    if (
      String(rootPayload?.session_id || "").trim().toLowerCase() ===
      captured.sessionId
    ) {
      // The CLI moved on from the pre-minted id itself: follow it.
      forkGuard.expectSessionId = null;
    } else {
      forkGuardRefuses = true;
    }
  }
  if (forkGuardRefuses) {
    const key = `${captured.sessionId}:${hookSource || payload?.hook_event_name || "hook"}`;
    forkGuard.refused ??= new Set();
    if (!forkGuard.refused.has(key) && forkGuard.refused.size < 16) {
      forkGuard.refused.add(key);
      log.warn(
        `[agent-fork] ${session.id.slice(0, 8)} refused ${provider} id ${captured.sessionId.slice(0, 8)} (${
          captured.sessionId === forkGuard.sourceSessionId ? "the source's" : "not the fork's"
        }; ${hookSource || payload?.hook_event_name || "hook"})`,
      );
    }
    return false;
  }

  if (freshInvocationStart) {
    // A generated root hook carries the token set by zsh preexec. HTTP can
    // overtake a lagging pty channel (including the prior precmd), so a fresh,
    // non-retired token is authoritative proof of the next invocation.
    releaseAgentResumeClaim(session);
    advanceAgentLifecycle(session);
    session.agentInvocationToken = hookInvocationToken;
    session.agentSessionStartBeforePreexec = true;
    session.aiSession = {
      command: `${provider} resume`,
      kind: provider,
      startedAt: new Date().toISOString(),
    };
  }

  const boundSessionId =
    session.agentBoundGeneration === session.agentLifecycleGeneration
      ? session.agentBoundSessionId
      : null;
  const identityMismatch =
    boundSessionId && captured.sessionId !== boundSessionId;

  if (identityMismatch) {
    // Both TUIs can switch logical conversations without returning to zsh
    // (`/resume`, `/new`, `/clear`, and provider variants). A nested
    // same-provider CLI inherits our token and can emit those same sources, so
    // the hook alone is not identity proof: require the terminal's current root
    // provider process to independently resolve to the reported UUID. The same
    // proof lets a root Stop refresh pre-deployment agents whose old wrapper
    // has no SessionStart hook. Exact process-table bootstrap is the other
    // trusted replacement path. Recovery launch remains stricter: `resume
    // UUID` must confirm that exact UUID.
    const switchSource =
      isSessionStart &&
      ["resume", "clear", "new"].includes(hookSource);
    const rootRefresh = payload?.hook_event_name === "Stop";
    const rootProcessPayload =
      (switchSource || rootRefresh) &&
      session.agentRecoveryState !== "launching"
        ? currentRootAgentResumePayload(session, provider)
        : null;
    const legitimateInProcessSwitch =
      (switchSource || rootRefresh) &&
      String(rootProcessPayload?.session_id || "").trim().toLowerCase() ===
        captured.sessionId;
    const verifiedProcessBootstrap =
      allowUnscoped && hookSource === "bootstrap";
    if (
      (legitimateInProcessSwitch || verifiedProcessBootstrap) &&
      session.agentRecoveryState !== "launching"
    ) {
      releaseAgentResumeClaim(session);
      advanceAgentLifecycle(session);
      session.agentInvocationToken = hookInvocationToken;
    } else if (session.agentRecoveryState === "launching") {
      markAgentForegroundExited(session);
      releaseAgentResumeClaim(session);
      session.aiSession = null;
      session.agentRecoveryState = "failed";
      session.agentRecoveryError = "session-mismatch";
      session.agentRecoveryConfirmed = false;
      session.agentRecoveryEnv = null;
      saveTerminalRegistry();
      broadcastTerminalMessage(session, {
        type: "terminal",
        terminal: terminalSummary(session),
      });
      updateSleepInhibitor();
      return false;
    } else {
      return false;
    }
  }

  const sessionStartBeforePreexec =
    isSessionStart &&
    !session.aiSession &&
    session.agentBoundGeneration !== session.agentLifecycleGeneration;
  if (sessionStartBeforePreexec) {
    // Hook HTTP can overtake the earlier pty frame carrying preexec. Start and
    // bind the lifecycle now; the matching token makes the later marker pair
    // with this generation instead of erasing the just-captured UUID.
    releaseAgentResumeClaim(session);
    advanceAgentLifecycle(session);
    session.agentInvocationToken = hookInvocationToken;
    session.agentSessionStartBeforePreexec = true;
  }

  if (hookInvocationToken) {
    session.agentInvocationToken = hookInvocationToken;
  }
  session.agentBoundGeneration = session.agentLifecycleGeneration;
  session.agentBoundSessionId = captured.sessionId;
  session.agentBoundInvocationToken = hookInvocationToken;
  if (!session.aiSession) {
    session.aiSession = {
      command: `${provider} resume`,
      kind: provider,
      startedAt: new Date().toISOString(),
    };
  }

  if (!claimAgentResume(session, captured)) {
    // The provider is already running this UUID here, but another live pane
    // owns its recovery claim. Persist the observed identity as inactive so a
    // later reboot cannot revive either this duplicate or a stale prior UUID.
    session.agentResume = normalizeAgentResume({
      ...captured,
      foregroundActive: false,
      updatedAt: new Date().toISOString(),
    });
    session.agentRecoveryState = "blocked";
    session.agentRecoveryError = "duplicate-session";
    saveTerminalRegistry();
    broadcastTerminalMessage(session, {
      type: "terminal",
      terminal: terminalSummary(session),
    });
    return false;
  }

  session.agentResume = normalizeAgentResume({
    ...captured,
    foregroundActive: true,
    updatedAt: new Date().toISOString(),
  });
  session.aiExactCapable = true;
  if (forkGuard) forkGuard.bound = true;

  if (
    session.agentRecoveryState === "launching" &&
    captured.sessionId === recoverySessionId
  ) {
    session.agentRecoveryState = "live";
    session.agentRecoveryError = null;
    session.agentRecoveryConfirmed = true;
    session.agentRecoveryEnv = null;
  }

  saveTerminalRegistry();
  broadcastTerminalMessage(session, {
    type: "terminal",
    terminal: terminalSummary(session),
  });
  updateSleepInhibitor();
  return true;
}

// Apply an EXACT turn-state signal emitted by an agent's own hook (Claude Stop /
// Notification, Codex root Stop, Cursor stop) via POST /api/terminals/:id/signal.
// Authoritative: it replaces the 6s quiet-timer guess for this session.
function applyAgentSignal(
  session,
  type,
  {
    hotEpisodeTs = null,
    hotSignalKey = null,
    hotSignalMtimeMs = null,
    waitOrigin = "message",
    surfacedBefore = null,
  } = {},
) {
  if (!session.aiSession) return false;
  clearPendingAgentDone(session, { persist: false });
  session.aiExactCapable = true;
  session.aiSignalSeen = true;
  // A hook only fires from a real agent turn — that IS work evidence.
  session.aiRunEvidence = true;
  noteBusyEvidence(session);
  // Recency fence for the throttled screen sampler: a sample whose barrier
  // covered only pre-signal bytes can resolve AFTER this authoritative signal
  // and read a stale spinner as "busy", flipping a just-finished tab back to
  // running and cancelling its debounced completion ping.
  session.aiSignalAt = Date.now();

  if (type === "waiting") {
    // Authoritative (Claude's Notification hook / a real permission prompt) —
    // honor it from ANY state, not just running: a prompt raised right after a
    // heuristic settle (or across a restart re-promotion gap) is still a real
    // prompt the user must answer; dropping it left no yellow and no card.
    return (
      setTerminalActivity(
        session,
        "waiting",
        {
          command: session.aiSession.command,
          kind: session.aiSession.kind,
        },
        { hotEpisodeTs, hotSignalKey, hotSignalMtimeMs, waitOrigin },
      )?.durable !== false
    );
  }
  if (type === "running") {
    const durable = markAiWorkStarted(
      session,
      { source: "signal" },
      hotEpisodeTs,
      hotSignalKey,
      hotSignalMtimeMs,
    );
    // A Stop fired while a background task / cron is still running: the agent is
    // intentionally paused and will be re-invoked when it completes, so this is
    // NOT idleness. Clear the dead-man finish timer — a long background task
    // (longer than the fallback window) must not settle the tab to "finished".
    // The real completion arrives as a later Stop with no running tasks. The
    // hold (set AFTER markAiWorkStarted — setTerminalActivity resets it) also
    // stops idle SCREEN verdicts from re-arming the settle: a loop sleeping
    // between self-scheduled wakeups shows a plain input box for hours and must
    // not buzz "Work completed" per iteration (the d5c5f5f invariant).
    clearAiFinishTimer(session);
    session.aiSignalHold = true;
    // Still a turn boundary for the window's hover description: the agent
    // stopped to wait on its background work, so describe what it did so far.
    if (!isReviewTerminal(session)) {
      try {
        onAgentActivity(session, "running", "running", { heldStop: true });
      } catch (error) {
        log.error(
          `Agent activity hook failed for terminal ${session.id}:`,
          error?.message || error,
        );
      }
    }
    return durable;
  }
  // "done": the turn is genuinely over. Honored from idle too — a run our
  // heuristics settled early (codex paints no reliable footer; the short
  // evidence-less fuse can drop a real turn to idle mid-run) still ends with
  // this authoritative signal, and it must produce the completion. Only an
  // already-recorded "finished" is skipped (no double pulse/ping).
  if (["running", "waiting", "idle"].includes(session.activity.state)) {
    return markAiWorkFinished(
      session,
      {},
      hotEpisodeTs,
      hotSignalKey,
      hotSignalMtimeMs,
      surfacedBefore,
    );
  }
  return true;
}

function consumePendingAgentDoneOnProviderExit(session) {
  // A provider returning to the shell is stronger evidence than the short
  // post-Stop screen fence: no background spinner or stale repaint can still
  // belong to a live foreground agent. Commit the already-durable exact Stop
  // while aiSession still exists, before precmd/lifecycle cleanup can clear its
  // pending marker and silently settle the terminal to idle.
  if (!session.aiPendingDone || !session.aiSession) return false;
  return commitPendingAgentDone(session, session.aiPendingDone);
}

function observeAiOutput(session, data) {
  if (!session.aiSession || !data.trim()) return;

  if (isAgentBackgroundWaitOutput(data)) {
    clearPendingAgentDone(session);
    noteAiWorkEvidence(session);
    noteBusyEvidence(session);
    if (session.activity.state !== "running") {
      markAiWorkStarted(session, { source: "output" });
    }
    clearAiFinishTimer(session);
    session.aiSignalHold = true;
    return;
  }

  // "running" is anchored to two reliable, live signals only: a work-starting
  // command at the shell prompt (handled at preexec) and the agent's "esc to
  // interrupt" busy indicator, which Claude Code and Codex render continuously
  // for the whole duration of a turn and clear the instant it ends. We DON'T
  // promote a settled tab back to "running" from generic output, because a
  // resize/redraw — which fires every time the page is merely opened — replays
  // the current screen (often full of working-like words) and would otherwise
  // spin a finished tab through running→finished again, re-firing the completion
  // notification on a plain visit. Seeing the busy indicator (re)starts the run
  // and re-arms the quiet timer; not seeing it for AI_FINISH_QUIET_MS lets the
  // run settle to "finished".
  if (isAgentBusyOutput(data)) {
    session.aiSignalHold = false;
    noteAiWorkEvidence(session); // proven busy work — clears a live waiting-for-input loop
    noteBusyEvidence(session);
    if (session.aiPendingDoneMode === "stale-background-fallback") {
      if (session.activity.state !== "running") {
        setTerminalActivity(session, "running", {
          command: session.aiSession?.command || session.activity.command || null,
          kind: session.aiSession?.kind || session.activity.kind || null,
          source: "output",
        });
      }
      rearmStaleBackgroundFallback(session);
      return;
    }
    if (session.aiPendingDoneMode === "cursor-turn-settle") {
      rearmCursorTurnSettle(session);
      return;
    }
    if (session.aiPendingDone && isCursorActivity(session)) {
      // A leftover Working chunk during the TUI fence must not discard the
      // exact Stop. The confirmation read decides whether to coalesce.
      return;
    }
    if (session.activity.state !== "running") {
      markAiWorkStarted(session, { source: "output" });
    }
    scheduleAiWorkFinished(session);
    return;
  }

  // A genuine interactive prompt only counts as "waiting" when the agent was
  // actively working (the turn pausing for input). From an already-settled tab a
  // matching line is almost always a redraw of an old prompt, so ignore it —
  // this keeps a finished/idle tab from re-coloring yellow on a plain visit.
  // Evidence-gated too: an input-promoted guess (Enter in a picker/menu) whose
  // screen shows menu chrome must not flip yellow / card "waiting for input".
  if (
    session.activity.state === "running" &&
    session.aiRunEvidence &&
    isAgentWaitingOutput(data)
  ) {
    setTerminalActivity(
      session,
      "waiting",
      {
        command: session.aiSession.command,
        kind: session.aiSession.kind,
      },
      { waitOrigin: "prompt" },
    );
    return;
  }

  // Output during a live run re-arms the quiet timer (covers non-interactive
  // `claude -p` / `codex exec`, which stream plain text without the indicator).
  if (session.activity.state === "running") {
    scheduleAiWorkFinished(session);
  }
}

function observeAgentActivity(session, data) {
  if (!session.aiSession) return;
  if (SCREEN_STATE_ENABLED && session.screen && !session.screen.broken) {
    scheduleAgentScreenSample(session);
  } else {
    observeAiOutput(session, data); // mirror disabled/broken — raw fallback
  }
}

function scheduleAgentScreenSample(session) {
  if (session.screenSampleTimer || session.screenSampling) {
    session.screenSampleDirty = true; // coalesce a burst into one read
    return;
  }
  session.screenSampleTimer = setTimeout(() => {
    session.screenSampleTimer = null;
    // runAgentScreenSample has try/finally and no catch: a throw would be an
    // unhandled rejection (errors.js logs and survives it); this names it.
    runAgentScreenSample(session).catch((error) => swallow("agent-activity", error, { level: "warn" }));
  }, SCREEN_SAMPLE_THROTTLE_MS);
}

async function runAgentScreenSample(session) {
  if (session.screenSampling) {
    session.screenSampleDirty = true;
    return;
  }
  session.screenSampling = true;
  session.screenSampleDirty = false;
  try {
    if (!session.aiSession || session.closed) return;
    const screen = mirrorForRead(session);
    if (!screen || screen.broken || screen.disposed) return;
    // The viewport shows bytes fed before this call, however long the read
    // waits (a viewer's first replay parses first, item 10b): the post-signal
    // fence is measured from here, not from when the verdict lands.
    const readStartedAt = Date.now();
    const view = await screen.readViewport();
    // aiSession can clear during the await (precmd / a non-agent command).
    if (!view || !session.aiSession || session.closed) return;
    // The screen reader (agent-activity-lib.js readAgentScreen, through the
    // kind's adapter): the footer verdict, its evidence and this frame's
    // workflow rows. Workflow rows prove live work only by moving between two
    // samples of the same agent invocation (claudeWorkflowRows), so every
    // sample records them, whatever its verdict, except one of a frame
    // mid-repaint (agentViewMidFrame), whose rows may be half drawn
    // (workflowRows null).
    const previousRows =
      session.aiWorkflowRows?.aiSession === session.aiSession ? session.aiWorkflowRows.rows : null;
    const adapter = adapterFor(session.aiSession.kind);
    const ctx = { previousRows, footerRows: SCREEN_FOOTER_ROWS };
    const sample = adapter ? adapter.screenState(view, ctx) : readAgentScreen(view, ctx, null);
    if (sample.workflowRows !== null) {
      session.aiWorkflowRows = { aiSession: session.aiSession, rows: sample.workflowRows };
      if (sample.workflowHoldEnded) session.aiWorkflowLive = null;
      if (STATE_MODE === "shadow" && !isReviewTerminal(session)) noteAgentScreenSample(session, sample, readStartedAt);
    }
    const evidence = { readStartedAt, ...sample.evidence };
    // Hooks mode: the hooks-first resolver, after the Reviews exclusion (a
    // review terminal's verdict is the screen's in every mode). A verdict a
    // current hook record contradicts goes in marked (hooksMasked), and
    // applyAgentScreenVerdict masks it only after the prompt sighting and the
    // prompt-gone exit have seen it; a verdict no hook reports is low
    // confidence. Legacy and shadow pass the evidence as it was read.
    if (STATE_MODE === "hooks" && adapter && !isReviewTerminal(session)) {
      try {
        if (resolveAgentState(adapter.structuredState(session), sample, "hooks").masked) {
          evidence.hooksMasked = true;
        }
        if (sample.screenOnly) evidence.lowConfidence = true;
      } catch (error) {
        noteAgentStateError(error);
      }
    }
    applyAgentScreenVerdict(session, sample.verdict, evidence);
    if (STATE_MODE === "shadow") evaluateAgentShadow(session);
  } finally {
    session.screenSampling = false;
    if (session.screenSampleDirty && session.aiSession && !session.closed) {
      scheduleAgentScreenSample(session);
    }
  }
}

// The prompt-dismissed exit from "waiting" (the 2026-10-05 incident). A
// permission dialog raised by a workflow/subagent is drawn in the ROOT TUI and
// reported by a root Notification(permission_prompt) (Claude never tags it with
// agent_id), while the root itself sits idle-but-held "running" on its
// background work. Answering it fires NO hook and paints no spinner: the dialog
// vanishes and the root's input box returns. From "waiting" only a busy or
// background verdict exited, so the yellow tab, the agent card and the WAKE
// waiting-for-input item stayed open until the workflow's own Stop — 20+ minutes
// after the user had answered.
//
// The screen proving the dialog GONE is that missing edge, held to the same
// standard as the busy exit plus more, because "idle" is the screen's quietest
// verdict:
//   • prompt-origin waits only. A Stop/notify whose final message asks a
//     question ("message") also leaves the input box on screen — that box IS
//     the answer field, so its appearance proves nothing.
//   • never for Cursor: its composer has no box this exit can recognise, and a
//     Cursor "running" keeps its agent card (see ingestAgentNotification).
//   • positive proof: Claude's own input box back on screen with its chrome and
//     no prompt or pending-dialog row (agentFooterHasInputChrome — a bare
//     "✻ Worked for 3s" transient, a Codex status row or prose naming "plan
//     mode" is not enough), under the root's parked row or not, or the user's
//     abort ("interrupted").
//   • THIS wait's dialog was SEEN (session.aiWaitSighted, notePromptSighting):
//     a screen-opened wait is its own sighting; a wait a Notification opens
//     counts only a sighting the screen has not yet seen go away (or went away
//     less than AI_PROMPT_LATE_SIGNAL_MS ago — the hook's own transit time);
//     any prompt sample during the wait counts too. Claude 2.1.288 keeps a
//     permission request HIDDEN while the user's own `!cmd` runs — input box
//     and chrome on screen, no veto row — yet still sends its Notification, so
//     an earlier, already-answered dialog's sighting must never vouch for it.
//   • outside the post-signal fence (the sample may predate the Notification)
//     and never while an exact completion is pending.
//   • debounced: AI_PROMPT_GONE_MIN_SAMPLES consecutive trusted gone samples
//     spanning AI_PROMPT_GONE_MIN_SPAN_MS — any waiting/unknown/busy sample in
//     between restarts the streak. The dialog's first paint can briefly show
//     the old input chrome with no prompt row yet (one sample in the incident
//     capture); a real dismissal holds.
// Samples only run on output, and a dismissed dialog over an idle root can go
// quiet at once, so a pending streak schedules its own re-sample.
// Known residual: the wait's pre-wait and sighting are memory-only (its origin
// persists only as hotWaitOrigin, for its item), and boot restores "waiting" as
// idle — a restart inside an open dialog wait leaves its WAKE item for a
// submitted line, a busy or parked verdict or a manual done.
// Returns true when it consumed the sample (the wait ended).
function isPromptGoneSample(verdict, evidence) {
  if (evidence?.pendingDialog) return false;
  if (verdict === "interrupted") return true;
  return evidence?.inputChrome === true && (verdict === "idle" || isParkedVerdict(verdict, evidence));
}

// The root's turn ended on its parked row (agentFooterParked): it waits on its
// own child work, so a screen with its box back under that row is a dialog
// gone too, and the run the dialog interrupted is still going.
function isParkedVerdict(verdict, evidence) {
  return (verdict === "busy" || verdict === "background") && evidence?.parked === true;
}

// Screen facts about dialogs, recorded in ANY state (a Notification can confirm
// a dialog several seconds after the screen showed it): when a prompt row was
// last on screen, and when the screen first showed it gone again — the box back
// (or the user's abort), or the agent busy — after that sighting.
// Both are stamped when the READ began: a read can wait behind a viewer's
// first replay (item 10b, up to the demand hold), and the grid it returns is
// the screen as of its start. Samples of one session run one at a time, so
// they land in read order and need no ordering guard (one would misfire on a
// wall-clock step or on the done confirmation's landing-time verdict). A clear
// that lands after a wait opened, read more than the late-signal window before
// the opening, withdraws the sighting that opening borrowed
// (promptSightingIsCurrent would have refused it had the read not waited).
function notePromptSighting(session, verdict, evidence) {
  const atMs = Number(evidence?.readStartedAt) || Date.now();
  if (verdict === "waiting") {
    session.aiPromptSeenAt = atMs;
    session.aiPromptClearedAt = null;
    if (session.activity?.state === "waiting") session.aiWaitSighted = true;
    return;
  }
  if (
    Number.isFinite(session.aiPromptSeenAt) &&
    !Number.isFinite(session.aiPromptClearedAt) &&
    (verdict === "busy" || verdict === "background" || isPromptGoneSample(verdict, evidence))
  ) {
    session.aiPromptClearedAt = atMs;
    if (
      session.activity?.state === "waiting" &&
      session.aiWaitSighted === true &&
      Number.isFinite(session.aiWaitOpenedAt) &&
      session.aiWaitOpenedAt - atMs > AI_PROMPT_LATE_SIGNAL_MS
    ) {
      session.aiWaitSighted = false;
    }
  }
}

// Is the last dialog sighting still THE dialog a wait opening now reports?
function promptSightingIsCurrent(session) {
  const nowMs = Date.now();
  const seenAt = session.aiPromptSeenAt;
  if (!Number.isFinite(seenAt) || seenAt < nowMs - AI_PROMPT_SIGHTING_LOOKBACK_MS) return false;
  const clearedAt = session.aiPromptClearedAt;
  return !Number.isFinite(clearedAt) || nowMs - clearedAt <= AI_PROMPT_LATE_SIGNAL_MS;
}

function applyPromptGoneSample(session, verdict, evidence, recentSignal) {
  if (
    session.activity?.state !== "waiting" ||
    session.aiWaitOrigin !== "prompt" ||
    isCursorActivity(session)
  ) {
    return false;
  }
  const nowMs = Date.now();
  if (
    !isPromptGoneSample(verdict, evidence) ||
    session.aiWaitSighted !== true ||
    session.aiPendingDone
  ) {
    resetPromptGoneStreak(session);
    return false;
  }
  if (recentSignal) {
    // Possibly older than the signal that just (re)confirmed the wait: start
    // over, and look again once the fence has passed.
    resetPromptGoneStreak(session);
    schedulePromptGoneRecheck(
      session,
      AI_SIGNAL_FENCE_MS - (nowMs - (session.aiSignalAt || 0)),
    );
    return false;
  }
  // The span runs from the first sample's LANDING (the latest its screen can
  // be from) to this sample's read START (the earliest its screen can be
  // from): a second read that waited behind a viewer's replay (item 10b) must
  // not stretch two looks at the first-paint transient into a full span.
  const streak = session.aiPromptGone || { firstAt: nowMs, count: 0 };
  streak.count += 1;
  session.aiPromptGone = streak;
  const spanMs = (Number(evidence?.readStartedAt) || nowMs) - streak.firstAt;
  if (streak.count < AI_PROMPT_GONE_MIN_SAMPLES || spanMs < AI_PROMPT_GONE_MIN_SPAN_MS) {
    schedulePromptGoneRecheck(session, streak.firstAt + AI_PROMPT_GONE_MIN_SPAN_MS - nowMs);
    return false;
  }
  resolvePromptGoneWait(session, verdict);
  return true;
}

function schedulePromptGoneRecheck(session, delayMs) {
  if (session.aiPromptGoneTimer) clearTimeout(session.aiPromptGoneTimer);
  session.aiPromptGoneTimer = setTimeout(() => {
    session.aiPromptGoneTimer = null;
    if (
      session.closed ||
      !session.aiSession ||
      session.activity?.state !== "waiting" ||
      session.aiWaitOrigin !== "prompt"
    ) {
      return;
    }
    scheduleAgentScreenSample(session);
  }, Math.max(0, delayMs));
  session.aiPromptGoneTimer.unref?.();
}

// Hand the terminal back as the dialog found it.
//   • A held "running" (a Stop that reported background work — the incident)
//     goes back to running with its hold restored after the transition resets
//     it, mirroring applyAgentSignal's "running"; an unheld run re-arms its
//     settle. markAiWorkStarted's work evidence is what clears the WAKE item
//     (hotResume — auto-on-resume policy) and its "running" resolves the agent
//     card as superseded. The user's abort ("interrupted") ends the run: idle.
//   • A "finished" (an un-reviewed completion the dialog's Notification turned
//     into a waiting-for-input item) goes back to finished QUIETLY: the WAKE
//     item reverts to a manual-clear completion without re-brightening, the
//     card silently reverts to "Work completed" (same activity ts — no toast,
//     no OS push) and the tab does not breathe. Clearing it would lose an
//     output nobody reviewed. (The browser's own in-app "Work completed" toast
//     still sees a transition into finished, as for a Cursor quiet finish.)
//   • A root parked on its child work (the gone sample showed its parked row)
//     goes back to running whatever the wait interrupted, but a finished one.
//   • Anything else (idle) settles to idle with an explicit resume
//     (setTerminalActivity's idle resolves the card as cleared).
function resolvePromptGoneWait(session, verdict) {
  const preWait = session.aiPreWait;
  const restoreFinished = preWait?.state === "finished";
  // A parked root is still running whatever the wait interrupted.
  const resumeRun =
    verdict !== "interrupted" &&
    (preWait?.state === "running" || (verdict !== "idle" && !restoreFinished));
  resetPromptGoneStreak(session);
  log.info(
    `Terminal ${session.id}: permission prompt dismissed on screen (${verdict}); ` +
      `waiting -> ${
        resumeRun
          ? preWait?.hold
            ? "running (held)"
            : "running"
          : restoreFinished
            ? "finished (quiet)"
            : "idle"
      }.`,
  );
  const activityExtra = {
    command: session.aiSession?.command || session.activity.command || null,
    kind: session.aiSession?.kind || session.activity.kind || null,
  };
  if (resumeRun) {
    markAiWorkStarted(session, { source: "screen" });
    if (preWait?.hold) {
      clearAiFinishTimer(session);
      session.aiSignalHold = true;
    } else {
      scheduleAiWorkFinished(session);
    }
    return;
  }
  if (restoreFinished) {
    // The turn ended when it first finished, not now (Reviews reads
    // idleEvidenceAt); setTerminalActivity still orders it after the
    // Notification's own busy evidence, as Reviews expects.
    setTerminalActivity(session, "finished", activityExtra, {
      quietRestore: true,
      idleEvidenceAtMs: Number.isFinite(session.idleEvidenceAt) ? session.idleEvidenceAt : null,
    });
    return;
  }
  durableHotResume(session.id);
  setTerminalActivity(session, "idle", activityExtra);
}

// A workflow row under Claude's own input box MOVED since the last sample
// (claudeWorkflowRowsAdvanced): the root sits idle on screen, but a dynamic
// workflow it launched is running. That is live work, so the tab is "running"
// even when nothing else says so: after a restart's running->idle downgrade
// (the 2026-10-13 `ci` workspace, held by its Stop until the restart) or after
// a root turn that ended without a "✻ Waiting for … to finish" row. Only an
// idle/unknown/interrupted sample with the box and its chrome on screen and
// nothing pending lands here, so an Esc on the root never settles a run its
// workflow is still doing.
//   • a waiting tab stays waiting: its exits are the prompt-gone path and the
//     hooks, and a candidate exact Stop keeps its completion decision;
//   • a settled tab is promoted (not inside the post-signal fence: the sample
//     may predate a Stop that just landed); a running one is kept running;
//   • the dead-man settle cannot fire within AI_WORKFLOW_LIVE_HOLD_MS of the
//     last move (scheduleAiWorkFinished), so a quiet-timer session never
//     flaps between moves. A frozen row stops moving: the workflow's own
//     result wakes the root, and that turn's Stop is the completion.
//   • a settled tab whose question is still an open WAKE item (a restart
//     downgrades "waiting" to idle) is promoted with the item kept open
//     (promoteOnChildWork): the workflow working is not the user answering.
// Never Reviews pickup evidence (noteBusyEvidence): the root did not move.
function applyLiveWorkflowSample(session, recentSignal) {
  session.aiWorkflowLive = { aiSession: session.aiSession, at: Date.now() };
  if (session.activity.state === "waiting" || session.aiPendingDone) return;
  if (session.activity.state !== "running") {
    if (recentSignal) return;
    promoteOnChildWork(session);
  }
  scheduleAiWorkFinished(session);
}

// Promote a tab that is not waiting on the root's own child work (a parked
// row, a moving workflow row). An open waiting-for-input item stays open:
// that work is not the user answering the question, and markAiWorkStarted's
// hot resume would close it. Boot restores "waiting" as idle and keeps the
// item, and its answer (a dialog's) can land with no hook at all, so the tab
// still turns green; a submitted line (claude-submit) or the root's own next
// turn clears the item as usual. The question's agent card stays too (and
// its OS notification): "superseded" would claim a new turn began.
function promoteOnChildWork(session) {
  if (!hasOpenQuestion(session)) {
    markAiWorkStarted(session, { source: "screen" });
    return;
  }
  clearPendingAgentDone(session, { persist: false });
  session.aiRunEvidence = true;
  setTerminalActivity(
    session,
    "running",
    {
      command: session.aiSession.command,
      kind: session.aiSession.kind,
      source: "screen",
    },
    { keepAgentCard: true },
  );
}

// How much longer the last workflow-row move of THIS agent invocation holds
// the dead-man settle (<= 0: none).
function workflowLiveRemainingMs(session) {
  const live = session.aiWorkflowLive;
  if (!live || live.aiSession !== session.aiSession) return 0;
  return live.at + AI_WORKFLOW_LIVE_HOLD_MS - Date.now();
}

// An open waiting-for-input item that is the agent's own question: not a
// dialog's (a dialog's answer leaves the screen, and the screen proves it),
// and not one the user woke from sleep (manual clear: a reminder they set, which
// says nothing about what the agent waits on). An item whose wait's origin is
// unknown (opened before hotWaitOrigin existed, or recovered from the signal
// spool) counts as a question: keeping it costs a stale item until the root's
// next turn, clearing it would lose a question.
function hasOpenQuestion(session) {
  const item = taskStore?.get(`hot:${session.id}`);
  return Boolean(
    item &&
      item.hotType === "waiting-for-input" &&
      item.state === "open" &&
      item.hotClear !== "manual" &&
      session.hotWaitOrigin !== "prompt",
  );
}

function applyAgentScreenVerdict(session, verdict, evidence = null) {
  // Fenced when the signal came less than the fence before the READ began (a
  // signal that landed while the read waited always fences it). Without
  // evidence (the done confirmation's own verdict) the read is "now".
  const readStartedAt = Number(evidence?.readStartedAt) || Date.now();
  const recentSignal = (session.aiSignalAt || 0) > readStartedAt - AI_SIGNAL_FENCE_MS;
  notePromptSighting(session, verdict, evidence);
  if (applyPromptGoneSample(session, verdict, evidence, recentSignal)) return;
  // Hooks mode (runAgentScreenSample): a current hook record contradicts this
  // verdict, so it moves nothing ("unknown" only re-arms a running settle).
  // The sighting and the prompt-gone exit above still saw the real verdict
  // (the 2026-10-05 stuck-waiting fix needs both), and the workflow, parked
  // and API-error exits below are never masked (readAgentScreen's evidence).
  if (evidence?.hooksMasked === true) verdict = "unknown";
  if (
    evidence?.workflowAdvanced === true &&
    evidence.inputChrome === true &&
    !evidence.pendingDialog &&
    (verdict === "idle" || verdict === "unknown" || verdict === "interrupted")
  ) {
    applyLiveWorkflowSample(session, recentSignal);
    return;
  }
  // A parked row ("✻ Waiting for 1 dynamic workflow to finish", the row the
  // root's turn ENDED on) proves the root's own child work is pending, not
  // that the root moved on. It never ends a wait by itself: the user answers
  // the agent's own question by typing (claude-submit), and a dialog's wait
  // ends only through the prompt-gone exit above, whose proof a parked screen
  // must meet like any other (a dialog deferred behind a draft, or hidden
  // while a `!cmd` runs, leaves the parked row and the box on screen). Out of
  // any other state it keeps a question's open WAKE item (keepQuestion:
  // promoted by promoteOnChildWork, no hot resume while running).
  const parked = isParkedVerdict(verdict, evidence);
  if (parked && session.activity.state === "waiting") return;
  const keepQuestion =
    parked && session.activity.state !== "waiting" && hasOpenQuestion(session);
  if (verdict === "background") {
    // Unlike an ordinary spinner, this is an explicit orchestration hold. It
    // outranks the recent-signal fence: both providers can emit a root Stop at
    // the phase boundary immediately BEFORE painting this footer. Holding here
    // prevents the 120s fallback from firing while the child is still live.
    // Keep a pending exact completion intact, though: this viewport may have
    // been sampled before that newer Stop. Its own post-fence read decides
    // whether the background footer is still current.
    session.aiRunEvidence = true;
    if (!recentSignal) noteBusyEvidence(session);
    // A root parked on its own child work revives when that work finishes: an
    // API error it showed before parking is no stop to continue.
    if (!recentSignal) session.aiPendingStop = null;
    clearAiFinishTimer(session);
    session.aiSignalHold = true;
    if (session.aiPendingDoneMode === "cursor-turn-settle") {
      if (!recentSignal) rearmCursorTurnSettle(session);
      return;
    }
    if (session.aiPendingDone) return;
    if (session.activity.state !== "running") {
      if (keepQuestion) promoteOnChildWork(session);
      else markAiWorkStarted(session, { source: "screen" });
    } else if (!keepQuestion) {
      durableHotResume(session.id);
    }
  } else if (verdict === "busy") {
    // A fenced sample may predate the fresh exact signal; only a trusted one is
    // pickup evidence. A trusted one also proves the root went on (or is parked
    // on its own work, which revives it) after any API error it showed.
    if (!recentSignal) noteBusyEvidence(session);
    if (!recentSignal) session.aiPendingStop = null;
    // The root's own turn on screen (a live spinner, not its parked row): see
    // the interrupted branch.
    if (!recentSignal && !parked) session.aiRootLiveAt = Date.now();
    if (session.aiPendingDoneMode === "cursor-turn-settle") {
      // A genuine next Cursor turn during the settle: push the quiet window
      // forward. Do not markAiWorkStarted — that would discard the pending
      // completion and let the next Stop publish immediately.
      if (!recentSignal) {
        session.aiRunEvidence = true;
        rearmCursorTurnSettle(session);
      }
      return;
    }
    if (session.aiPendingDone && isCursorActivity(session)) {
      // Same as the raw-output guard: the pending Stop owns this fence.
      if (!recentSignal) session.aiRunEvidence = true;
      return;
    }
    if (session.aiPendingDoneMode === "stale-background-fallback") {
      session.aiSignalHold = false;
      session.aiRunEvidence = true;
      if (session.activity.state !== "running") {
        setTerminalActivity(session, "running", {
          command: session.aiSession?.command || session.activity.command || null,
          kind: session.aiSession?.kind || session.activity.kind || null,
          source: "screen",
        });
      } else if (!keepQuestion) {
        durableHotResume(session.id);
      }
      rearmStaleBackgroundFallback(session);
      return;
    }
    if (!recentSignal) session.aiSignalHold = false;
    session.aiRunEvidence = true;
    if (session.activity.state !== "running") {
      if (recentSignal) return; // stale spinner vs a fresh exact signal — signal wins
      if (keepQuestion) promoteOnChildWork(session);
      else markAiWorkStarted(session, { source: "screen" }); // promotes to running (-> hotResume)
    } else if (!recentSignal && !keepQuestion) {
      // Already running + a TRUSTED busy sample: a genuine resume of a
      // waiting-for-input loop that opened while the tab was input-promoted to
      // running (the typed-answer case) — clear it. A FENCED stale sample must NOT:
      // the throttled sampler can resolve a pre-prompt spinner up to
      // AI_SIGNAL_FENCE_MS after a fresh "waiting" hook signal opened the loop, and
      // clearing on it would auto-clear the loop that signal just opened (the fence
      // protects the hot lane, not just the activity state). The raw observeAiOutput
      // path has no such barrier staleness, so it clears via noteAiWorkEvidence.
      durableHotResume(session.id);
    }
    scheduleAiWorkFinished(session); // re-arm the dead-man settle
  } else if (verdict === "interrupted") {
    // The user aborted the turn (Esc/ctrl-c transient on screen). No Stop/
    // notify hook fires for an abort, so without this the armed fallback timer
    // eventually declares the aborted turn "finished" — a fabricated
    // Work-completed buzz ~2 minutes after the user interrupted. Settle to
    // idle silently (resolves any outstanding card via ingest).
    // Not a run parked on its background work (a held Stop) or on a
    // workflow row that moved within its hold: Esc on an idle root stops
    // nothing, so that "interrupted" is an earlier turn's row still in view.
    // The hold counts only for a move AFTER the root's own last live turn: a
    // failed or stopped workflow's row freezes short of N/N, so its hold
    // outlives it, and the root's turn its result wakes is one Esc does abort.
    const workflowHolds =
      workflowLiveRemainingMs(session) > 0 &&
      session.aiWorkflowLive.at > (session.aiRootLiveAt || 0);
    if (
      session.activity.state === "running" &&
      !recentSignal &&
      !session.aiPendingDone &&
      !session.aiSignalHold &&
      !workflowHolds
    ) {
      setTerminalActivity(session, "idle", {
        command: session.aiSession.command,
        kind: session.aiSession.kind,
      });
    }
  } else if (verdict === "waiting") {
    // A prompt row can be a stale pre-Stop sample. Unlike an exact Notification
    // hook it has no provenance, so it must not cancel the short pending-done
    // confirmation; that would lose a genuine completion before the fresh
    // footer is read. A long Cursor settle is different: a live prompt means
    // the conversation needs the user now.
    if (session.aiPendingDoneMode === "cursor-turn-settle") {
      clearPendingAgentDone(session);
    }
    if (session.aiPendingDone) return;
    // Only a working turn can pause for input — never colour a settled/idle tab
    // yellow from a redraw of an old prompt (matches the raw path's guard).
    // Evidence-gated: an input-promoted guess (Enter in the resume picker)
    // repainting menu chrome is not an agent pausing for input.
    if (session.activity.state === "running" && session.aiRunEvidence) {
      setTerminalActivity(
        session,
        "waiting",
        {
          command: session.aiSession.command,
          kind: session.aiSession.kind,
        },
        { waitOrigin: "prompt", lowConfidence: evidence?.lowConfidence === true },
      );
      // This sample is the wait's own sighting, however long its read waited
      // (item 10b): the lookback noteWaitOrigin applies is for borrowed ones.
      if (session.activity.state === "waiting") session.aiWaitSighted = true;
    }
  } else if (verdict === "unknown") {
    // No recognised footer (non-TUI streaming `claude -p`/`codex exec`, or an
    // unfamiliar UI): treat continued output as run-liveness rather than forcing
    // a settle — preserves the old "output re-arms while running" behaviour.
    if (session.activity.state === "running") {
      scheduleAiWorkFinished(session);
    }
  } else if (verdict === "idle") {
    // The input box is back. (Re-)arm the dead-man settle — the raw path armed
    // on ANY output while running, and dropping that here was the pinned-green
    // hole: a running state whose timer was never armed (input-promoted) or was
    // cleared could sit green forever with the mirror KNOWING the screen is
    // idle. A between-phases input-box flash can't end a real run early: the
    // next busy verdict re-arms the full window. One carve-out: a signal-hold
    // (Stop with pending crons/background work — a sleeping loop's idle box is
    // intentional, only its next Stop settles it). Evidence-less runs settle on
    // the short window via scheduleAiWorkFinished's own quietMs choice.
    if (
      session.activity.state === "running" &&
      !session.aiSignalHold &&
      !session.aiPendingDone
    ) {
      // The box came back under an API error that ended the turn: the settle
      // below finishes it as a stop. Only a trusted sample of a turn that
      // showed work, with no dialog still pending behind the box.
      if (!recentSignal && session.aiRunEvidence && !evidence?.pendingDialog) {
        noteScreenAgentStop(session, evidence?.apiErrorStop);
      }
      scheduleAiWorkFinished(session);
    }
  }
}

function visibleTerminalData(session, data) {
  if (!data) return;

  data = normalizeTerminalOutput(data);
  // Order is load-bearing: the screen mirror (chained; a connect's snapshot
  // barrier forks between chunks), then delivery (live clients get it now,
  // snapshot-pending clients queue it). The daemon appended these bytes to the
  // transcript before the frame carrying them existed, so the raw-replay
  // fallback is a superset of anything a pending client has queued.
  session.screen?.feed(data);
  broadcastTerminalMessage(session, { type: "data", data });
  observeAgentActivity(session, data);
}

function trailingMarkerPrefixLength(value) {
  const maxLength = Math.min(value.length, TERMINAL_MARKER_PREFIX.length - 1);
  for (let length = maxLength; length > 0; length -= 1) {
    if (TERMINAL_MARKER_PREFIX.startsWith(value.slice(-length))) {
      return length;
    }
  }
  return 0;
}

function processTerminalData(session, data) {
  let input = `${session.markerBuffer}${data}`;
  session.markerBuffer = "";

  while (input) {
    const markerStart = input.indexOf(TERMINAL_MARKER_PREFIX);
    if (markerStart < 0) {
      const keepLength = trailingMarkerPrefixLength(input);
      visibleTerminalData(session, input.slice(0, input.length - keepLength));
      session.markerBuffer = input.slice(input.length - keepLength);
      return;
    }

    visibleTerminalData(session, input.slice(0, markerStart));
    const markerEnd = input.indexOf(
      TERMINAL_MARKER_END,
      markerStart + TERMINAL_MARKER_PREFIX.length,
    );
    if (markerEnd < 0) {
      session.markerBuffer = input.slice(markerStart);
      return;
    }

    const marker = input.slice(markerStart + TERMINAL_MARKER_PREFIX.length, markerEnd);
    handleTerminalMarker(session, marker);
    input = input.slice(markerEnd + TERMINAL_MARKER_END.length);
  }
}

// A preexec marker (agent-activity-lib.js parseShellCommandMarker) as
// {command, invocationToken}; a preexec2 whose token is malformed is ignored.
function parseAgentPreexecMarker(marker) {
  const parsed = parseShellCommandMarker(marker);
  if (parsed?.type !== "preexec") return null;
  if (parsed.invocationToken === null) return { command: parsed.command, invocationToken: null };
  const invocationToken = cleanAgentInvocationToken(parsed.invocationToken);
  return invocationToken ? { command: parsed.command, invocationToken } : null;
}

// A cmd3 marker (phase 3 increment 3.24) as {command, invocationToken}, or null.
function parseAgentCmd3Marker(marker) {
  const parsed = parseShellCommandMarker(marker);
  if (parsed?.type !== "cmd3") return null;
  const invocationToken = cleanAgentInvocationToken(parsed.invocationToken);
  return invocationToken ? { command: parsed.command, invocationToken } : null;
}

// A SessionStart hook carrying this command line's token overtook its markers
// (recordAgentResumeHook's sessionStartBeforePreexec): the line launched an
// agent that already bound the run, and its start pairs with that binding.
function sessionStartAwaitsMarker(session, invocationToken) {
  return Boolean(
    invocationToken &&
      session.agentSessionStartBeforePreexec &&
      session.agentBoundGeneration === session.agentLifecycleGeneration &&
      session.agentBoundInvocationToken === invocationToken,
  );
}

// A new foreground run's activity: idle under its agent, no evidence or
// signal yet (a previous run's "finished" ends here).
function resetShellAgentRun(session, { command, kind }) {
  // Claude/Codex/Cursor get exact Stop/Notification (Claude) or stop
  // (Codex/Cursor) hooks via our wrappers, so trust those signals from the
  // first turn rather than the 6s quiet timer. Cursor has no permission-
  // prompt Notification, so "waiting" stays heuristic. aiSignalSeen gates
  // the self-heal in scheduleAiWorkFinished.
  session.aiExactCapable = isHookCapableAgentKind(kind);
  session.aiSignalSeen = false;
  session.aiSignalMissingAt = null;
  session.aiRunEvidence = false;
  session.aiInputEsc = null;
  session.aiInputBuffer = "";
  session.aiInputHistoryRecall = null;
  setTerminalActivity(session, "idle", {
    command,
    kind,
  });
}

// A command line that starts an agent in the foreground: from a preexec whose
// typed line names one, or a cmd3 whose expanded line does.
function startShellAgent(session, { command, kind, invocationToken }) {
  session.aiSession = {
    command,
    kind,
    startedAt: new Date().toISOString(),
  };
  markAgentForegroundStarted(session, kind, { invocationToken });
  onAgentKindSeen(kind);
  resetShellAgentRun(session, { command, kind });
  // Always verify the root provider process shortly after launch. Besides
  // backfilling a missed hook, this corrects a nested same-provider hook
  // that happened to arrive before the root SessionStart.
  scheduleAgentResumeBootstrap(
    session,
    session.agentLifecycleGeneration,
  );
  if (aiCommandStartsWork(command, kind)) {
    markAiWorkStarted(session, { source: "command" });
  }
}

function handleTerminalMarker(session, marker) {
  if (marker === "ready") {
    // The hosted shell finished sourcing its rc. A reboot recovery command, if
    // one was armed for this fresh host incarnation, runs immediately after
    // this marker from the generated rc. A surviving host on an ordinary
    // server restart never receives that one-shot environment.
    session.hooksReady = true;
    return;
  }

  const preexec = parseAgentPreexecMarker(marker);
  if (preexec) {
    const { command, invocationToken } = preexec;
    // zsh preexec is authoritative proof that a non-empty shell command was
    // submitted. This covers the next command after a one-shot agent has exited
    // (and aiSession is therefore null); answers submitted inside a live agent
    // are handled by observeAiInput below. The store call is idempotent if both
    // paths happen to observe the same disposition.
    durableHotInput(session.id);
    // Shell-prompt proof (Reviews resume): a command line left the prompt.
    session.shellPreexecAt = Date.now();
    session.aiInputEsc = null;
    session.aiInputBuffer = "";
    session.aiInputHistoryRecall = null;
    const kind = classifyAiCommand(command);
    // What a cmd3 right behind this marker refines (memory only).
    session.shellPreexec = { invocationToken, kind };
    if (kind) {
      startShellAgent(session, { command, kind, invocationToken });
    } else if (sessionStartAwaitsMarker(session, invocationToken)) {
      // The line names no agent, but one it launched (an alias, a function, a
      // script) already reported SessionStart under its token: keep that run,
      // its binding and its claim, as a new run. A cmd3 behind this marker
      // pairs with it.
      resetShellAgentRun(session, { command: session.aiSession.command, kind: session.aiSession.kind });
    } else {
      // A plain shell command: the Fork launch (if any) is over.
      session.agentForkGuard = null;
      const foregroundWasActive = Boolean(
        normalizeAgentResume(session.agentResume)?.foregroundActive,
      );
      if (foregroundWasActive) {
        markAgentForegroundExited(session);
      } else {
        advanceAgentLifecycle(session);
      }
      releaseAgentResumeClaim(session);
      session.agentInvocationToken = invocationToken;
      session.aiSession = null;
      session.aiInputBuffer = "";
      if (session.activity.kind) {
        setTerminalActivity(session, "idle", {
          command: null,
          kind: null,
          pulseUntil: null,
        });
      }
    }
    return;
  }

  const cmd3 = parseAgentCmd3Marker(marker);
  if (cmd3) {
    // The same line with aliases expanded (phase 3 increment 3.24): an alias
    // the typed line hid starts its agent now, pairing with a SessionStart
    // that overtook both markers as a typed line's start does.
    const kind = cmd3AgentKind(session.shellPreexec, cmd3);
    session.shellPreexec = null;
    if (kind) {
      // Otherwise the plain-command branch above already advanced the
      // lifecycle under this token; starting must not retire it as the
      // previous one.
      if (!sessionStartAwaitsMarker(session, cmd3.invocationToken)) session.agentInvocationToken = null;
      startShellAgent(session, { command: cmd3.command, kind, invocationToken: cmd3.invocationToken });
    }
    return;
  }

  if (marker.startsWith("pwd;")) {
    setTerminalCwd(session, marker.slice("pwd;".length));
    return;
  }

  if (marker.startsWith("precmd;")) {
    session.shellPreexec = null;
    // Shell-prompt proof (Reviews resume): zsh is back at a fresh prompt. Kept
    // strictly after the preexec it answers so "precmd newer than preexec" holds.
    session.shellPrecmdAt = Math.max(Date.now(), (session.shellPreexecAt || 0) + 1);
    // The Fork launch's CLI exited back to zsh: its bind guard ends with it.
    session.agentForkGuard = null;
    const consumedPendingDone = consumePendingAgentDoneOnProviderExit(session);
    const pendingDoneCommitFailed =
      !consumedPendingDone && Number.isFinite(session.aiPendingDoneAt);
    if (
      !consumedPendingDone &&
      !pendingDoneCommitFailed &&
      !session.aiExactCapable &&
      session.activity.kind &&
      ["running", "waiting"].includes(session.activity.state) &&
      session.aiRunEvidence
    ) {
      // Heuristic-only session (no exact completion hooks — an old agent, or the
      // hooks never fired and scheduleAiWorkFinished self-healed): the prompt
      // returning is the ONLY completion signal we get, so keep firing it.
      // Evidence-gated: quitting straight out of an input-promoted guess (Enter
      // on a menu, then exit) must settle to idle, not buzz "Work completed".
      markAiWorkFinished(session, {
        exitCode: Number(marker.slice("precmd;".length)),
      });
    } else if (
      !consumedPendingDone &&
      !pendingDoneCommitFailed &&
      session.activity.state !== "finished"
    ) {
      // The foreground agent process has exited back to the bare shell. For a
      // hook-capable claude/codex the Stop hook already drove any real
      // completion DURING the turn — the prompt returning is NOT itself a
      // completion. Critically, a typed `/exit` (or any final line) is mis-read
      // as a new turn by observeAiInput and flips the tab to "running"; without
      // this guard precmd would then fire a spurious "Work completed" on every
      // quit. Settle to idle WITHOUT a completion; this also resolves any
      // outstanding agent card for this terminal, so quitting an agent clears its
      // notification instead of leaving it stuck unread. A state ALREADY
      // "finished" is kept as-is: a one-shot `claude -p`/`codex exec` exits to
      // the prompt milliseconds after its completion hook fired, and stomping that
      // to idle here cancelled the debounced Work-completed ping every time.
      setTerminalActivity(session, "idle", {
        command: null,
        kind: null,
        pulseUntil: null,
      });
    }
    // A kept "finished" is no longer a stopped Claude: nothing is left to
    // continue at a shell prompt.
    dropAgentStopOnExit(session);
    const lifecycleGeneration = session.agentLifecycleGeneration;
    markAgentForegroundExited(session, {
      preservePendingDone: pendingDoneCommitFailed,
    });
    if (
      session.agentLifecycleGeneration === lifecycleGeneration &&
      session.agentInvocationToken
    ) {
      advanceAgentLifecycle(session, {
        preservePendingDone: pendingDoneCommitFailed,
      });
    }
    releaseAgentResumeClaim(session);
    session.aiSession = null;
    session.aiInputEsc = null;
    session.aiInputBuffer = "";
    session.aiInputHistoryRecall = null;
    if (pendingDoneCommitFailed) {
      // The Stop hook was already ACKed once this pending marker became durable,
      // so its WAL may be gone. A task-store failure at provider exit must keep
      // that marker through lifecycle cleanup and re-arm it against the now-
      // proven exit, exactly like a precmd first observed in ptyhost HISTORY.
      resumePersistedAgentDoneConfirmation(session);
    }
    // The foreground agent has returned to the shell prompt — re-evaluate the
    // sleep inhibitor now that aiSession is cleared (the activity transitions
    // above run while it's still set, so they can't release it on their own).
    updateSleepInhibitor();
  }
}

function armAiHistoryRecall(session) {
  session.aiInputHistoryRecall = null;
  if (session.activity?.state !== "finished") return;

  const hotItem = taskStore?.get(`hot:${session.id}`) || null;
  session.aiInputHistoryRecall = {
    at: Date.now(),
    activity: session.activity,
    lifecycleGeneration: session.agentLifecycleGeneration,
    hotId: hotItem?.id ?? null,
    hotSeq: hotItem?.seq ?? null,
  };
}

function consumeAiHistoryRecall(session) {
  const recall = session.aiInputHistoryRecall;
  session.aiInputHistoryRecall = null;
  const sameSettledBoundary =
    session.activity === recall?.activity && session.activity?.state === "finished";
  if (
    !recall ||
    Date.now() - recall.at > AI_HISTORY_RECALL_MS ||
    !sameSettledBoundary ||
    session.agentLifecycleGeneration !== recall.lifecycleGeneration
  ) {
    return null;
  }
  return recall;
}

function clearRecalledHistoryCompletion(session, recall) {
  const current = taskStore?.get(`hot:${session.id}`) || null;
  // Recalled history is inferred from control bytes, unlike ordinary typed text.
  // Clear only the exact completion that was open when Up was pressed: never a
  // slept reminder, a waiting prompt, or an event that changed before Enter.
  if (
    current &&
    current.id === recall.hotId &&
    current.seq === recall.hotSeq &&
    current.lane === "hot" &&
    current.state === "open" &&
    current.hotType === "completion"
  ) {
    clearHotAttentionForUserSubmit(session);
  }
}

// The Enter stamps observeAiInput keeps for claudeSubmitVerdict: a small
// in-memory ring per session (never persisted, so a restart forgets every
// pre-restart keystroke, as it forgets aiInputBuffer).
function noteClaudeSubmitEnter(session) {
  const ring = Array.isArray(session.aiSubmitEnters) ? session.aiSubmitEnters : [];
  ring.push({
    at: Date.now(),
    generation: session.agentLifecycleGeneration,
    consumed: false,
  });
  while (ring.length > CLAUDE_SUBMIT_ENTER_RING) ring.shift();
  session.aiSubmitEnters = ring;
}

// The unconsumed Enter of the current lifecycle closest before the hook's own
// time (its write-ahead record's mtime, stable across redelivery retries).
function matchClaudeSubmitEnter(session, hookAtMs) {
  const hookAt =
    hookAtMs != null && Number.isFinite(Number(hookAtMs))
      ? Number(hookAtMs)
      : Date.now();
  let match = null;
  for (const enter of session.aiSubmitEnters || []) {
    if (enter.consumed || enter.generation !== session.agentLifecycleGeneration) continue;
    if (enter.at < hookAt - CLAUDE_SUBMIT_ENTER_WINDOW_MS) continue;
    if (enter.at > hookAt + CLAUDE_SUBMIT_ENTER_SKEW_MS) continue;
    if (!match || enter.at > match.at) match = enter;
  }
  return match;
}

// The root conversation bound in the current lifecycle (SessionStart, a root
// Stop or the process-table bootstrap). A server restart keeps it: the boot
// reconcile rebinds a surviving root's persisted identity
// (markAgentForegroundStarted preserveIdentity), which the 2026-10-06 incident
// path goes through. Nothing bound means fail closed.
function claudeSubmitRootSessionId(session) {
  if (
    session.agentBoundGeneration === session.agentLifecycleGeneration &&
    session.agentBoundSessionId
  ) {
    return String(session.agentBoundSessionId).trim().toLowerCase();
  }
  return null;
}

// Is this Claude UserPromptSubmit the USER submitting a prompt to this
// terminal's root conversation? The hook also fires for task notifications,
// scheduled wakeups, auto-continuations and every nested `claude` run inside
// the terminal (which inherits the root's env and invocation token), and its
// payload carries no origin field, so a submit must be: a root event
// (isClaudeSubmitHookEvent), of the current invocation, for the root session
// id, and within a window after an Enter the server itself saw arrive from a
// viewer. Pure apart from the mismatch-only process-table proof; it never binds
// or advances identity (that is SessionStart's and Stop's job). Returns
// { ok, reason, enter, submittedAtMs }; the caller consumes `enter` once the
// clear is durable, and fences the clear at `submittedAtMs`: the vouching
// Enter's own time (the hook's, if that is earlier). The prompt was submitted
// at that keystroke, so the clear is the one observeAiInput would have made
// then, and a completion or wait born after it (a turn that ended after a
// dialog-answering Enter, before an automatic submit) is never cleared.
function claudeSubmitVerdict(session, body, { invocationToken = null, hookAtMs = null } = {}) {
  const reject = (reason) => ({ ok: false, reason, enter: null, submittedAtMs: null });
  if (isReviewTerminal(session)) return reject("review-session");
  if (!isClaudeSubmitHookEvent(body)) return reject("not-root-user-prompt");
  if (session.aiSession?.kind !== "claude") return reject("no-claude-foreground");
  // Stricter than the route preamble: a just-exited or retired invocation can
  // still report its final outcome, but never a submit to the current prompt.
  if (
    session.agentInvocationToken &&
    cleanAgentInvocationToken(invocationToken) !== session.agentInvocationToken
  ) {
    return reject("invocation");
  }
  const payloadSessionId = String(body.session_id || "").trim().toLowerCase();
  const rootSessionId = claudeSubmitRootSessionId(session);
  if (!payloadSessionId || !rootSessionId) return reject("session-mismatch");
  const enter = matchClaudeSubmitEnter(session, hookAtMs);
  if (payloadSessionId !== rootSessionId) {
    // An in-TUI switch (/clear, /resume) whose SessionStart was lost in a
    // restart: accept only if the terminal's root Claude process resolves to
    // the reported id. The process-table read is spent only on a submit that
    // could otherwise be accepted (a nested `claude -p` has no viewer Enter).
    const rootProcess = enter ? currentRootAgentResumePayload(session, "claude") : null;
    if (String(rootProcess?.session_id || "").trim().toLowerCase() !== payloadSessionId) {
      return reject("session-mismatch");
    }
  }
  if (!enter) return reject("no-user-enter");
  const hookAt = Number(hookAtMs);
  return {
    ok: true,
    reason: null,
    enter,
    submittedAtMs:
      hookAtMs != null && Number.isFinite(hookAt) ? Math.min(enter.at, hookAt) : enter.at,
  };
}

function consumeClaudeSubmitEnter(enter) {
  if (enter) enter.consumed = true;
}

// --- Hooks-first agent state (phase 4 increment 4.26) -----------------------
// Each agent terminal has two readers (agent-adapters.js, over
// agent-activity-lib.js): structuredState, the last hook record the /signal
// route left (noteAgentHook), and screenState, one mirror sample
// (runAgentScreenSample). agents.stateMode (STATE_MODE) decides what the
// machine above does with them:
//   legacy  the screen rules alone, as before 4.26;
//   shadow  the same (the default): every consumer sees exactly what legacy
//           shows them, and the shadow compares the legacy state with what
//           the hooks-first resolver holds now (shadowHooksState), as edge-
//           triggered episodes keyed <adapter>|<legacyState>|<hooksState>.
//           An agreeing key counts at once; a disagreeing one only once it
//           has lasted shadowGraceMs (a shorter one counts as transient), so
//           a screen that leads its hook by a second or two is not a
//           disagreement. The store (agent-adapter-state.js) persists the
//           counts. Evidence for 4.27, not a proof that hooks mode would
//           behave identically: hooks mode has its own timers and edges;
//   hooks   a screen verdict a current hook record contradicts is masked
//           (applyAgentScreenVerdict), a default done confirmation's live
//           busy veto is skipped for Claude, never on a parked read
//           (hooksMasksDoneVerdict, from agent-done-confirmation.js), and a
//           wait only the screen reported is low confidence
//           (setTerminalActivity aiWaitLowConfidence).
//           The raw-output fallback, the boot stale-background check, the
//           stale-background and cursor-turn-settle confirmations, the spool
//           replay and Reviews stay legacy.
// Review terminals, sessions with no aiSession and kinds with no adapter are
// never compared or masked. Every field here (agentHook, agentShadow,
// agentScreenLast) is memory only and read by nothing else. A throw on any
// of these paths falls back to legacy (no mask, no record) and is logged once.

function noteAgentStateError(error) {
  if (agentStateErrorLogged) return;
  agentStateErrorLogged = true;
  log.warn(`[agent-state] shadow error: ${error?.message || error}`);
}

// The last whole-frame sample's summary for the shadow (shadowHooksState's
// screen half): no rows, no text.
function noteAgentScreenSample(session, sample, atMs) {
  session.agentScreenLast = {
    aiSession: session.aiSession,
    verdict: sample.verdict,
    screenOnly: sample.screenOnly,
    turnStartScreenOnly: sample.turnStartScreenOnly === true,
    evidence: {
      workflowAdvanced: Boolean(sample.evidence?.workflowAdvanced),
      parked: Boolean(sample.evidence?.parked),
      apiErrorStop: Boolean(sample.evidence?.apiErrorStop),
    },
    at: atMs,
  };
}

// A hook's structured outcome (agent-activity-lib.js agentHookRecord, from the
// /signal route), stamped with the hook's own time (`atMs`: its write-ahead
// record's mtime, or now for an unjournaled hook), the agent run it arrived
// in and that run's lifecycle generation: an in-TUI conversation switch
// (/clear, /resume, /new) advances the generation and keeps the run, and
// structuredStateFor then ignores the previous conversation's record. The
// route records after any advance its own hook makes (a Stop's root refresh
// runs in recordAgentResumeHook before the route's final noteHook). A record
// never replaces a newer one of the same run (a late or redelivered hook). It
// only stores: the shadow evaluates once the route's synchronous dispatch is
// done (a microtask), so it never sees a pre-transition state.
// -> true when stored.
function noteAgentHook(session, record, atMs = null) {
  if (STATE_MODE === "legacy" || !record) return false;
  try {
    if (!session?.aiSession || isReviewTerminal(session)) return false;
    const at = atMs != null && Number.isFinite(Number(atMs)) ? Number(atMs) : Date.now();
    const current = session.agentHook;
    if (current && current.aiSession === session.aiSession && current.at > at) return false;
    session.agentHook = {
      state: record.state,
      origin: record.origin,
      at,
      aiSession: session.aiSession,
      generation: session.agentLifecycleGeneration,
    };
    if (STATE_MODE === "shadow") queueMicrotask(() => evaluateAgentShadow(session));
    return true;
  } catch (error) {
    noteAgentStateError(error);
    return false;
  }
}

// A refused Claude root UserPromptSubmit the agent made itself (a task
// notification, a /loop or cron wakeup): a root event of the current
// invocation for the bound root conversation that claudeSubmitVerdict turned
// down (no viewer Enter vouched for it, or its <task-notification> prompt).
// The route still refuses it; this only names its hook record.
function isClaudeAutomaticSubmit(session, body, { invocationToken = null } = {}) {
  try {
    if (isReviewTerminal(session) || session.aiSession?.kind !== "claude") return false;
    if (
      body?.hook_event_name !== "UserPromptSubmit" ||
      body?.agent_id != null ||
      body?.is_background_agent === true
    ) {
      return false;
    }
    if (
      session.agentInvocationToken &&
      cleanAgentInvocationToken(invocationToken) !== session.agentInvocationToken
    ) {
      return false;
    }
    const rootSessionId = claudeSubmitRootSessionId(session);
    return Boolean(rootSessionId) && String(body.session_id || "").trim().toLowerCase() === rootSessionId;
  } catch (error) {
    noteAgentStateError(error);
    return false;
  }
}

// A Cursor root stop the user aborted (status "aborted"), from the root
// conversation of the current invocation: the route still ignores it; this
// only names its hook record (idle/aborted). The non-aborted path's
// provenance, with no side effect: a root stop event (isCursorStopHookEvent
// apart from its status), the current invocation's token whenever one is set,
// and, once this lifecycle bound a conversation, that conversation's id. A
// nested cursor-agent run inherits the token and posts to the same route (its
// hooks are user-level), so another conversation's abort leaves no record.
function isCursorAbortedRootStop(session, body, { invocationToken = null } = {}) {
  if (STATE_MODE === "legacy") return false;
  try {
    if (isReviewTerminal(session)) return false;
    if (String(body?.status || "").toLowerCase() !== "aborted") return false;
    if (!isCursorStopHookEvent({ ...body, status: "completed" })) return false;
    if (
      session.agentInvocationToken &&
      cleanAgentInvocationToken(invocationToken) !== session.agentInvocationToken
    ) {
      return false;
    }
    // The bound root conversation (the same lifecycle test the Claude submit
    // check makes; the provider does not enter it).
    const rootSessionId = claudeSubmitRootSessionId(session);
    if (!rootSessionId) return true;
    return String(body.session_id || body.conversation_id || "").trim().toLowerCase() === rootSessionId;
  } catch (error) {
    noteAgentStateError(error);
    return false;
  }
}

// Hooks mode: does the structured verdict skip a default done confirmation's
// busy veto? A Claude root Stop is the turn's end (every next turn's start
// fires UserPromptSubmit), so a live busy read (a late repaint) no longer
// holds it ("unknown" commits). Never on a parked read (`parked`: the
// confirmation's own footer shows the root waiting on its child work, the
// screenWinsOver rule): the root's turn ended on that row and goes on when
// the work does. Codex and Cursor keep their veto (doneVetoScreenOnly: a
// queued prompt, an auto-turn runs on after a Stop and fires no hook).
// Always false in legacy and shadow, and for a review terminal.
function hooksMasksDoneVerdict(session, verdict, { parked = false } = {}) {
  if (STATE_MODE !== "hooks" || (verdict !== "busy" && verdict !== "background") || parked) return false;
  try {
    if (!session?.aiSession || isReviewTerminal(session)) return false;
    const adapter = adapterFor(session.aiSession.kind);
    if (!adapter || adapter.stateRules?.doneVetoScreenOnly) return false;
    return adapter.structuredState(session)?.state === "finished";
  } catch (error) {
    noteAgentStateError(error);
    return false;
  }
}

// The shadow's pair for a session now, or null when it has none (closed, no
// agent run, a review terminal, a kind with no adapter).
function agentShadowPair(session) {
  if (session.closed || !session.aiSession || isReviewTerminal(session)) return null;
  const adapter = adapterFor(session.aiSession.kind);
  if (!adapter) return null;
  const legacyState = session.activity?.state;
  const screen = session.agentScreenLast?.aiSession === session.aiSession ? session.agentScreenLast : null;
  const { hooksState, fromHooks } = shadowHooksState(legacyState, adapter.structuredState(session), screen);
  const key = shadowKey(adapter.id, legacyState, hooksState);
  return key ? { key, fromHooks, agree: legacyState === hooksState } : null;
}

function recordAgentShadowEpisode(episode) {
  episode.recorded = true;
  agentStateShadow.record(episode.key, { at: episode.startedAt, fromHooks: episode.fromHooks });
}

// How long an episode has lasted, on the monotonic clock its grace timer runs
// on (startedAt, the wall clock, only dates its counts' first/examples).
function agentShadowEpisodeAgeMs(episode) {
  return shadowMonoNow() - episode.startedMono;
}

// End the session's episode. `discard` (the session closed, its agent run
// changed or ended, a review terminal): nothing counts. Otherwise a
// disagreement not yet counted counts if it outlasted the grace (its timer
// was late), else as transient.
function endAgentShadowEpisode(session, { discard = false } = {}) {
  const episode = session.agentShadow;
  if (!episode) return;
  if (episode.timer) clearTimeout(episode.timer);
  episode.timer = null;
  session.agentShadow = null;
  if (discard || episode.recorded) return;
  if (agentShadowEpisodeAgeMs(episode) >= shadowGraceMs) recordAgentShadowEpisode(episode);
  else agentStateShadow.noteTransient(episode.key);
}

// The shadow's evaluation (seam A: setTerminalActivity's tail; seam B: after a
// screen sample; seam C: after a hook's dispatch; and a disagreement's grace
// timer, `graceEnded` its episode). The same key keeps the episode (and counts
// a disagreement whose grace has passed); a new key ends it and starts the
// next. An episode is fromHooks once the structured verdict decided its
// hooksState at any point (a user's Enter can start a running episode the
// screen decides before its claude-submit's record lands): raised at most
// once, and a count it already made gains its fromHooks then
// (noteFromHooks). Shadow mode only; never throws.
function evaluateAgentShadow(session, graceEnded = null) {
  if (STATE_MODE !== "shadow") return;
  try {
    const episode = session.agentShadow || null;
    const pair = agentShadowPair(session);
    if (episode && pair && episode.aiSession === session.aiSession && episode.key === pair.key) {
      if (pair.fromHooks && !episode.fromHooks) {
        episode.fromHooks = true;
        if (episode.recorded) agentStateShadow.noteFromHooks(episode.key);
      }
      if (!episode.recorded && (episode === graceEnded || agentShadowEpisodeAgeMs(episode) >= shadowGraceMs)) {
        recordAgentShadowEpisode(episode);
      }
      return;
    }
    endAgentShadowEpisode(session, { discard: !pair || episode?.aiSession !== session.aiSession });
    if (!pair) return;
    const next = {
      aiSession: session.aiSession,
      key: pair.key,
      startedAt: Date.now(),
      startedMono: shadowMonoNow(),
      fromHooks: pair.fromHooks,
      recorded: false,
      timer: null,
    };
    session.agentShadow = next;
    if (pair.agree) {
      recordAgentShadowEpisode(next);
      return;
    }
    next.timer = setTimeout(() => {
      next.timer = null;
      evaluateAgentShadow(session, next);
    }, shadowGraceMs);
    next.timer.unref?.();
  } catch (error) {
    noteAgentStateError(error);
    try {
      if (session.agentShadow?.timer) clearTimeout(session.agentShadow.timer);
      session.agentShadow = null;
    } catch {
      // A session this broken has no episode to keep.
    }
  }
}

function observeAiInput(session, data) {
  if (!session.aiSession) return;

  for (const character of data) {
    // Keystroke escape sequences (arrows/PgUp/F-keys, mouse reports), terminal
    // protocol replies (OSC/DCS/SOS/PM/APC), and alt-chords must NOT land in the
    // submit buffer (a later empty Enter would become a phantom submit). The pure
    // state machine lives in agent-input-tracker.js; state stays on the session
    // because a sequence can split across ws messages. It also signals when a bare
    // Up should arm history recall ('arm') and when a new sequence resets it ('reset').
    const step = stepAiInputEscape(session.aiInputEsc, character);
    session.aiInputEsc = step.state;
    if (step.historyRecall === "arm") armAiHistoryRecall(session);
    else if (step.historyRecall === "reset") session.aiInputHistoryRecall = null;
    if (step.swallow) continue;

    if (character === "\r" || character === "\n") {
      // Every Enter, blank or not: the user-origin proof a Claude root
      // UserPromptSubmit needs (claudeSubmitVerdict). A restart empties
      // aiInputBuffer, so a draft typed before it submits as a "blank" Enter
      // here; only Claude's hook knows the prompt was non-empty.
      noteClaudeSubmitEnter(session);
      const submitted = session.aiInputBuffer.trim();
      session.aiInputBuffer = "";
      const recalledHistory = submitted ? null : consumeAiHistoryRecall(session);
      if (submitted || recalledHistory) {
        // A submitted answer/new turn is an explicit disposition of the current
        // terminal event. This intentionally clears either a completion or
        // waiting-for-input hot loop immediately. TUI-owned recalled text takes
        // the conservative path above and can clear only its captured open
        // completion; a truly blank Enter remains passive in every state.
        if (submitted) clearHotAttentionForUserSubmit(session);
        else clearRecalledHistoryCompletion(session, recalledHistory);
        markAiWorkStarted(session, { source: "input" });
        // A submit is a GUESS that a turn started (Enter in a picker/menu also
        // lands here). Arm the dead-man settle so a guess that never shows work
        // evidence can't pin the tab "running" forever — before this, input was
        // the one running-promotion with NO armed timer, and an idle screen
        // never re-armed one (the 2026-07-01 pinned-green workspace).
        scheduleAiWorkFinished(session);
      }
      continue;
    }

    // The Up must be the immediately preceding semantic key. Output repaints do
    // not pass through this function and therefore do not disturb a real TUI
    // history recall between its Up and Enter.
    session.aiInputHistoryRecall = null;

    if (character === "\u0003") {
      session.aiInputBuffer = "";
      setTerminalActivity(session, "idle", {
        command: session.aiSession.command,
        kind: session.aiSession.kind,
      });
      continue;
    }

    if (character === "\u007f" || character === "\b") {
      session.aiInputBuffer = session.aiInputBuffer.slice(0, -1);
      continue;
    }

    if (character >= " " && character !== "\u007f") {
      session.aiInputBuffer += character;
    }
  }
}

// Capture the down-window boot cohort (pre-listen, from server.js) AND assign the
// module-level var the moved bodies read. captureSignalSpoolBootCohort itself stays
// a pure returner (byte-faithful); this wrapper owns the assignment server.js did.
function primeSignalSpoolBootCohort() {
  signalSpoolBootCohort = captureSignalSpoolBootCohort();
  return signalSpoolBootCohort;
}

// Timers moved off module-eval / the listen callback, each an unref'd every()
// (5.26): the sleep-inhibitor rescan (agents.sleep-inhibitor-rescan) first
// ticks after listen; the spool replay (agents.signal-spool-replay) and the
// hot-lane floor (agents.hot-lane-floor) stay behind `if (taskStore)`. Keep
// this creation order (equal periods fire in it). The replay's body returns
// undefined, so a rejection of either call stays an unhandled rejection, as
// under a bare setInterval. stop() cancels all three (a no-op once stopAll()
// cleared them; a later start() needs it).
function start() {
  cancelSleepInhibitorRescan = every("agents.sleep-inhibitor-rescan", SLEEP_INHIBITOR_RESCAN_MS, () => updateSleepInhibitor({ rescan: true }));
  if (taskStore) {
    cancelSignalSpoolReplay = every("agents.signal-spool-replay", SIGNAL_SPOOL_REPLAY_INTERVAL_MS, () => {
      void replaySignalSpool();
      void redeliverLiveSignalSpool();
    });
    cancelHotLaneFloor = every("agents.hot-lane-floor", HOT_LANE_FLOOR_INTERVAL_MS, reconcileHotLaneFloor);
  }
}
function stop() {
  cancelSleepInhibitorRescan?.();
  cancelSleepInhibitorRescan = null;
  cancelSignalSpoolReplay?.();
  cancelSignalSpoolReplay = null;
  cancelHotLaneFloor?.();
  cancelHotLaneFloor = null;
}

return { setTerminalActivity, processTerminalData, handleTerminalMarker, observeAiInput, observeAiOutput, applyAgentSignal, classifyStopPayloadWork, recordAgentResumeHook, emitHotLaneSignal, reconcileHotLaneFloor, replaySignalSpool, redeliverLiveSignalSpool, captureSignalSpoolBootCohort, primeSignalSpoolBootCohort, currentSignalSpoolEntries, describeCwd, workspaceNameForTerminal, agentLabel, settleActivityOnSessionExit, updateSleepInhibitor, clearAiFinishTimer, clearAgentNotifyTimer, consumePendingAgentDoneOnProviderExit, durableHotTerminalGone, durableHotResume, durableHotInput, clearHotAttentionForUserSubmit, claudeSubmitVerdict, consumeClaudeSubmitEnter, resolveSpooledHotOutcome, commitAgentSignalEpisode, isCursorActivity, cursorConversationAlreadySurfaced, agentCardPartial, markAiWorkStarted, scheduleAiWorkFinished, noteAgentStopFailure, setFinishedAgentStop, dropAgentStopOnExit, observeAgentActivity, parseAgentPreexecMarker, parseAgentCmd3Marker, persistHotTaskWatermark, durableSignalEpisodeState, durableHotSignal, currentTerminalHotEpisodeTs, stopSleepInhibitor, signalSpoolEntryIdentity, noteAiWorkEvidence, noteBusyEvidence, applyAgentScreenVerdict, workflowLiveRemainingMs, allocateSignalSpoolEpisodeTokens, acceptedSignalIdentityForSession, acceptedSignalEpisodeForSession, setTerminalCwd, noteAgentHook, isClaudeAutomaticSubmit, isCursorAbortedRootStop, hooksMasksDoneVerdict, start, stop };
}
