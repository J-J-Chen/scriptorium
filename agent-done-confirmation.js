// agent-done-confirmation.js — the agent "done" confirmation fence.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).
//
// A provider Stop hook can land a fraction before the final TUI repaint: a root
// parked on child agents looks "done" at the hook boundary and "Waiting for N
// background agents to finish" moments later. So a candidate completion is held
// behind a short fence and confirmed ONCE — against the xterm mirror footer and,
// for Claude, the provider PID-map status — before it publishes a finished
// transition. This module owns that fence:
//   - `scheduleAgentDoneConfirmation` arms it (persisted, so a deploy inside the
//     window resumes the remaining delay instead of losing the ACKed completion),
//   - the pure `decidePendingDone` picks the single branch per (mode, verdict,
//     provider) — unit-tested by `probe-agent-done-confirmation.mjs`,
//   - `rearmStaleBackgroundFallback` / `holdCursorTurnSettle` / `rearmCursorTurnSettle`
//     extend it, and `resumePersistedAgentDoneConfirmation` restores it at boot.
//
// recovery + activity are LATE-BOUND (`setRecovery`/`setActivity` + prelude
// thunks) — this module is created before either, so there is no ESM cycle
// (mirrors `recovery.setActivity` in agent-recovery.js).
//
// LOAD-BEARING (docs/agents/platform.md, "Sync stays sync"): the `/signal`
// route stays SYNC. `confirmPendingDone` is `async` ONLY because it runs from a
// `setTimeout` (a macrotask), so its `await screen.readViewport()` never
// interleaves the `/signal` handler against the pty activity machine. Do not
// make the schedule path itself async without revisiting that invariant.
//
// Hooks mode (agents.stateMode = hooks, phase 4 increment 4.26): a default
// confirmation's live busy/background read no longer vetoes a Claude root
// Stop (agent-activity.js hooksMasksDoneVerdict turns it "unknown", which
// commits). A parked read (agentFooterParked on the same footer: the root
// waiting on its own child work, the row its turn ended on) keeps the veto,
// as the sampler's screenWinsOver keeps it: in practice only a non-parked
// busy read is skipped. Codex and Cursor keep the veto (a queued prompt, an
// auto-turn runs on after a Stop; no hook reports it). Legacy and shadow
// read exactly as before.

import { agentFooterParked, agentViewFooterLines, classifyAgentFooter, isRecognizedAgentKind } from "./agent-activity-lib.js";
import { normalizeAgentResume } from "./agent-resume.js";
import { cleanAgentSignalSpoolKey } from "./terminal-registry.js";
import { createLogger } from "./src/server/core/logger.js";

// The fence's log lines (src/server/core/logger.js).
const log = createLogger("agents");

// Bounded strict-recheck cadence for a Claude stale-background Stop before it
// enters the durable settle fallback.
const CLAUDE_STALE_STOP_RECHECK_MS = 500;
const CLAUDE_STALE_STOP_RECHECK_LIMIT = 2;

// Pure branch selector for one pending-done confirmation. Given the confirmation
// MODE, the screen VERDICT, the Claude PROVIDER status (+ whether it proves live
// work), and the pending marker, decide the ONE action the executor performs.
// No side effects, no session handle, no timers — this is the unit-tested core.
// `logs` carries the exact log messages the executor emits, in order.
export function decidePendingDone({
  terminalId,
  mode,
  verdict,
  provider = null,
  providerProvesWork = false,
  pending,
  constants = {},
}) {
  const { CLAUDE_STALE_STOP_PROVIDER_SKEW_MS, AI_FINISH_FALLBACK_MS } = constants;
  const logs = [];
  let v = verdict;
  // Once the exact foreground provider has returned to the shell, its old
  // mirrored footer can no longer prove live work. This applies to every
  // pending mode: a ptyhost mirror may still contain the pre-Stop spinner
  // after the process-exit proof, and letting that stale frame win would clear
  // the only durable record of an already-ACKed completion.
  if (pending.providerExitProven) v = "idle";

  if (mode === "stale-background") {
    // Claude updates its PID-map status independently of the hook POST. The idle
    // write can legitimately win that race by a few milliseconds, so accept a
    // bounded pre-request skew while still rejecting an idle record left over
    // from before this turn.
    const providerRecordFresh =
      Number.isFinite(provider?.statusUpdatedAt) &&
      provider.statusUpdatedAt >=
        pending.pendingAt - CLAUDE_STALE_STOP_PROVIDER_SKEW_MS;
    const providerIdleNearStop =
      provider?.status === "idle" && providerRecordFresh;
    const providerWorkingNearStop = providerProvesWork && providerRecordFresh;
    const explicitWork =
      (!pending.providerExitProven && (v === "background" || v === "busy")) ||
      providerWorkingNearStop;
    if (explicitWork) {
      logs.push({
        level: "warn",
        message:
          `Terminal ${terminalId}: retained Claude background hold after strict Stop confirmation ` +
          JSON.stringify({
            footer: v,
            providerStatus: provider?.status || "unavailable",
            providerFresh: providerRecordFresh,
          }),
      });
      return { action: "stale-explicit-work", effectiveVerdict: v, logs };
    }
    const completionCorroborated =
      pending.providerExitProven || (v === "idle" && providerIdleNearStop);
    if (!completionCorroborated) {
      if (pending.strictRechecks < CLAUDE_STALE_STOP_RECHECK_LIMIT) {
        return {
          action: "rearm-recheck",
          delayMs: CLAUDE_STALE_STOP_RECHECK_MS,
          effectiveVerdict: v,
          logs,
        };
      }
      // Exact transcript evidence classified every work item as terminal or
      // orphaned. If independent corroboration stays unavailable, enter a durable
      // bounded-settle phase (persisted, not an in-memory quiet timer, so a
      // deploy during the wait resumes the remaining delay).
      logs.push({
        level: "warn",
        message:
          `Terminal ${terminalId}: Claude stale-background confirmation remained uncorroborated; ` +
          `using bounded settle ` +
          JSON.stringify({
            footer: v,
            providerStatus: provider?.status || "unavailable",
            providerFresh: providerRecordFresh,
          }),
      });
      return {
        action: "enter-fallback",
        delayMs: AI_FINISH_FALLBACK_MS,
        effectiveVerdict: v,
        logs,
      };
    }
    logs.push({
      level: "log",
      message: `Terminal ${terminalId}: recovered completion from stale Claude background-task metadata`,
    });
    // Corroborated → fall through to the shared tail (v === "idle" → commit).
  }

  if (mode === "stale-background-fallback") {
    const providerWorkAfterFallback =
      providerProvesWork &&
      Number.isFinite(provider?.statusUpdatedAt) &&
      provider.statusUpdatedAt >=
        pending.pendingAt - CLAUDE_STALE_STOP_PROVIDER_SKEW_MS;
    logs.push({
      level: "log",
      message:
        `Terminal ${terminalId}: checked Claude stale-background fallback provider ` +
        JSON.stringify({
          providerStatus: provider?.status || "unavailable",
          providerStatusUpdatedAt: provider?.statusUpdatedAt || null,
          fallbackAt: pending.pendingAt,
          freshWork: providerWorkAfterFallback,
        }),
    });
    if (providerWorkAfterFallback) {
      logs.push({
        level: "warn",
        message:
          `Terminal ${terminalId}: cancelled Claude stale-background fallback after fresh provider work ` +
          JSON.stringify({ footer: v, providerStatus: provider.status }),
      });
      return { action: "fallback-clear-running", effectiveVerdict: v, logs };
    }
    if (v === "busy") {
      // Positive work during the fallback restarts its durable quiet window; it
      // must not inherit a deadline measured from the older stale Stop.
      return { action: "rearm-fallback", effectiveVerdict: v, logs };
    }
    // Fall through to the shared tail.
  }

  // Shared tail — default/cursor-turn-settle land here directly; a corroborated
  // stale-background and a non-work stale-background-fallback fall through.
  if (v === "waiting" && mode === "cursor-turn-settle") {
    // A live prompt outranks a coalesced Cursor completion: the turn needs the
    // user now, not after another settle window.
    return { action: "clear-and-waiting", effectiveVerdict: v, logs };
  }
  if (v === "background" || v === "busy") {
    if (mode === "cursor-turn-settle") {
      // Cursor's Working footer often survives Stop and the next auto-turn. That
      // is not "parent resumed, cancel the completion" (Codex/Claude); push the
      // quiet window forward until the conversation is actually idle.
      return { action: "rearm-settle", effectiveVerdict: v, logs };
    }
    // A busy footer at the confirmation read proves the parent already resumed
    // after a background phase, so it outranks the older Stop fence: try a Cursor
    // hold, else apply the screen verdict.
    return { action: "cursor-hold-or-verdict", effectiveVerdict: v, logs };
  }
  // A previous background/scheduled-work hold belongs to the earlier phase. This
  // later root Stop, with no current background footer, is authoritative.
  return { action: "commit", effectiveVerdict: v, logs };
}

// A session without seed state (a probe fixture) reads its mirror as before;
// a dormant or pending-splice mirror would read as a blank grid, so never.
export function unseededMirrorGuard(session) {
  return (session?.mirrorSeed ?? "seeded") === "seeded" ? session?.screen ?? null : null;
}

export function createDoneConfirmation({
  registry,
  constants = {},
  taskStore = null,
  screenStateEnabled = false,
  timers = {},
  // Lazy mirror seeding (item 10, terminal-host.js): the grid read goes
  // through the host's accessor (null while unseeded), and a confirmation
  // waits a bounded time for a splice that is still coming. The fallback (a
  // caller that injects none) never reads an unseeded mirror either.
  mirrorForRead = unseededMirrorGuard,
  mirrorPendingSplice = () => false,
  mirrorReadWaitMs = 0,
} = {}) {
  const { saveTerminalRegistry } = registry;
  const setTimer = timers.setTimeout || setTimeout;
  const clearTimer = timers.clearTimeout || clearTimeout;
  const MIRROR_READ_RECHECK_MS = 500;
  const mirrorReadWaitSteps = Math.ceil(mirrorReadWaitMs / MIRROR_READ_RECHECK_MS);
  const {
    AI_SIGNAL_FENCE_MS,
    AI_FINISH_FALLBACK_MS,
    CURSOR_TURN_SETTLE_MS,
    SCREEN_FOOTER_ROWS,
  } = constants;

  // Late-bound peers (no ESM cycle): activity + recovery are created AFTER this
  // factory and wired via setActivity/setRecovery. The thunks read the live
  // handle at CALL time, so any runtime confirmation (a timer fire, a /signal
  // POST, a boot restore) sees them set.
  let activity = {};
  let recovery = {};
  const setActivity = (a) => {
    activity = a || {};
  };
  const setRecovery = (r) => {
    recovery = r || {};
  };
  const setTerminalActivity = (...a) => activity.setTerminalActivity(...a);
  const applyAgentSignal = (...a) => activity.applyAgentSignal(...a);
  const applyAgentScreenVerdict = (...a) => activity.applyAgentScreenVerdict(...a);
  const isCursorActivity = (...a) => activity.isCursorActivity(...a);
  const noteAiWorkEvidence = (...a) => activity.noteAiWorkEvidence(...a);
  const clearAiFinishTimer = (...a) => activity.clearAiFinishTimer(...a);
  const updateSleepInhibitor = (...a) => activity.updateSleepInhibitor(...a);
  const durableHotSignal = (...a) => activity.durableHotSignal(...a);
  const agentLabel = (...a) => activity.agentLabel(...a);
  const cursorConversationAlreadySurfaced = (...a) =>
    activity.cursorConversationAlreadySurfaced(...a);
  const currentClaudeProviderStatus = (...a) =>
    recovery.currentClaudeProviderStatus(...a);
  const claudeProviderStatusProvesWork = (...a) =>
    recovery.claudeProviderStatusProvesWork(...a);

  function clearPendingAgentDone(session, { persist = true } = {}) {
    const pending = session.aiPendingDone;
    const hadPersistedPending =
      Number.isFinite(session.aiPendingDoneAt) || session.aiPendingDoneMode != null;
    if (pending?.timer) clearTimer(pending.timer);
    session.aiPendingDone = null;
    session.aiPendingDoneAt = null;
    session.aiPendingDoneEpisodeTs = null;
    session.aiPendingDoneSpoolKey = null;
    session.aiPendingDoneSpoolMtimeMs = null;
    session.aiPendingDoneMode = null;
    // Exact Stop confirmations are short-lived but durable: a deploy inside the
    // fence must neither lose the completion nor resurrect it after a newer
    // lifecycle transition cleared it.
    if (hadPersistedPending && persist) saveTerminalRegistry();
  }

  function commitPendingAgentDone(session, pending) {
    if (!pending || session.aiPendingDone !== pending) return false;
    // The HTTP hook already ACKed after durably recording this pending intent,
    // so its WAL may be gone by the time the confirmation fence expires. Commit
    // the HOT task first and leave the pending marker intact on a failed flush;
    // the timer/restart path can then retry without losing the sole completion.
    // Whether the conversation was surfaced BEFORE this commit opens its hot
    // item: the finish below would otherwise see its own item as an earlier one.
    let surfacedBefore = null;
    if (taskStore) {
      surfacedBefore = cursorConversationAlreadySurfaced(session);
      const { durable } = durableHotSignal({
        terminalId: session.id,
        type: "completion",
        title: agentLabel(session),
        episodeTs: pending.hotEpisodeTs,
        signalKey: pending.hotSignalKey,
        signalMtimeMs: pending.hotSignalMtimeMs,
        quiet: surfacedBefore,
      });
      if (!durable) return false;
    }
    session.aiSignalHold = false;
    return applyAgentSignal(session, "done", {
      hotEpisodeTs: pending.hotEpisodeTs,
      hotSignalKey: pending.hotSignalKey,
      hotSignalMtimeMs: pending.hotSignalMtimeMs,
      surfacedBefore,
    });
  }

  // The confirmation read itself (a macrotask). Recompute the live screen verdict
  // + provider status, let decidePendingDone pick the branch, then perform it.
  const confirmPendingDone = async (
    session,
    pending,
    confirmationAt,
    confirmationTimer,
  ) => {
    if (
      session.aiPendingDone !== pending ||
      session.closed ||
      session.aiSession !== pending.aiSession ||
      session.agentLifecycleGeneration !== pending.lifecycleGeneration ||
      pending.pendingAt !== confirmationAt ||
      pending.timer !== confirmationTimer
    ) {
      return;
    }
    pending.timer = null;

    let verdict = "unknown";
    // The read's footer shows the root parked on its own child work (hooks
    // mode only reads it: hooksMasksDoneVerdict).
    let parked = false;
    // decidePendingDone forces "idle" once the provider exit is proven, so a
    // read (and a dormant mirror's whole-transcript seed) would be wasted.
    if (screenStateEnabled && !pending.providerExitProven) {
      if (mirrorPendingSplice(session) && (pending.mirrorWaits || 0) < mirrorReadWaitSteps) {
        // The splice or a verdict is still coming. A blank read is "unknown",
        // which commits in default mode without the busy-footer guard.
        pending.mirrorWaits = (pending.mirrorWaits || 0) + 1;
        armPendingDone(session, MIRROR_READ_RECHECK_MS);
        return;
      }
      const screen = mirrorForRead(session, { seed: true });
      if (screen) {
        try {
          const view = await screen.readViewport();
          if (view) {
            const footer = agentViewFooterLines(view, SCREEN_FOOTER_ROWS).join("\n");
            verdict = classifyAgentFooter(footer);
            parked = agentFooterParked(footer);
          }
        } catch {
          // Fail open to the exact Stop below; screen state is only a corroborating
          // guard and must never strand a genuine completion.
        }
      }
    }

    if (
      session.aiPendingDone !== pending ||
      session.closed ||
      session.aiSession !== pending.aiSession ||
      session.agentLifecycleGeneration !== pending.lifecycleGeneration ||
      pending.pendingAt !== confirmationAt
    ) {
      return;
    }

    const mode = pending.confirmationMode;
    // Hooks mode only (see the header): the structured Stop outranks a live,
    // non-parked busy read.
    if (mode === "default" && activity.hooksMasksDoneVerdict?.(session, verdict, { parked })) verdict = "unknown";
    let provider = null;
    let providerProvesWork = false;
    if (mode === "stale-background" || mode === "stale-background-fallback") {
      // Do NOT reuse a cached provider snapshot here: this asks whether Claude
      // returned to the shell NOW; a stale snapshot could mis-verdict.
      provider = currentClaudeProviderStatus(session);
      providerProvesWork = claudeProviderStatusProvesWork(provider);
    }
    const decision = decidePendingDone({
      terminalId: session.id,
      mode,
      verdict,
      provider,
      providerProvesWork,
      pending,
      constants,
    });
    for (const entry of decision.logs) {
      if (entry.level === "warn") log.warn(entry.message);
      else log.info(entry.message);
    }

    switch (decision.action) {
      case "stale-explicit-work":
      case "fallback-clear-running":
        clearPendingAgentDone(session, { persist: false });
        applyAgentSignal(session, "running");
        return;
      case "rearm-recheck":
        pending.strictRechecks += 1;
        armPendingDone(session, decision.delayMs);
        return;
      case "enter-fallback":
        pending.confirmationMode = "stale-background-fallback";
        pending.pendingAt = Date.now();
        pending.strictRechecks = 0;
        session.aiPendingDoneAt = pending.pendingAt;
        session.aiPendingDoneMode = pending.confirmationMode;
        session.aiSignalHold = false;
        if (session.activity?.state !== "running") {
          setTerminalActivity(session, "running", {
            command:
              session.aiSession?.command || session.activity?.command || null,
            kind: session.aiSession?.kind || session.activity?.kind || null,
            source: "signal",
          });
        } else {
          saveTerminalRegistry();
        }
        armPendingDone(session, decision.delayMs);
        return;
      case "rearm-fallback":
        // This confirmation read may be the first observer of the resume, so it
        // must also clear any obsolete waiting-for-input hot loop.
        noteAiWorkEvidence(session);
        rearmStaleBackgroundFallback(session);
        return;
      case "clear-and-waiting":
        clearPendingAgentDone(session, { persist: false });
        applyAgentSignal(session, "waiting");
        return;
      case "rearm-settle":
        session.aiRunEvidence = true;
        rearmCursorTurnSettle(session);
        return;
      case "cursor-hold-or-verdict":
        if (isCursorActivity(session) && holdCursorTurnSettle(session)) {
          session.aiRunEvidence = true;
          return;
        }
        clearPendingAgentDone(session);
        if (decision.effectiveVerdict === "busy") session.aiSignalAt = 0;
        applyAgentScreenVerdict(session, decision.effectiveVerdict);
        return;
      case "commit":
        if (!commitPendingAgentDone(session, pending)) {
          // Persistence is temporarily unavailable. Keep the exact pending marker
          // and retry on the same bounded cadence; never convert this into a lost
          // ACKed completion.
          armPendingDone(session, CLAUDE_STALE_STOP_RECHECK_MS);
          return;
        }
        if (pending.syntheticAiSession && session.aiSession === pending.aiSession) {
          session.aiSession = null;
          updateSleepInhibitor();
        }
        return;
      default:
        return;
    }
  };

  const armPendingDone = (session, delay) => {
    const pending = session.aiPendingDone;
    if (!pending) return;
    const confirmationAt = pending.pendingAt;
    const timer = setTimer(
      () => confirmPendingDone(session, pending, confirmationAt, timer),
      Math.max(0, delay),
    );
    pending.timer = timer;
  };

  // Confirm a candidate completion once, after the sampler's stale-read fence,
  // BEFORE publishing a finished transition — avoiding both the notification and
  // the immediate WAKE completion event. Real completions incur only this small
  // bounded delay. Persistence order is unchanged: arm, then saveTerminalRegistry,
  // rollback on throw.
  function scheduleAgentDoneConfirmation(
    session,
    {
      pendingAt = Date.now(),
      delayMs = AI_SIGNAL_FENCE_MS,
      syntheticAiSession = false,
      confirmationMode = "default",
      providerExitProven = false,
      hotEpisodeTs = null,
      hotSignalKey = null,
      hotSignalMtimeMs = null,
    } = {},
  ) {
    if (!session.aiSession || session.activity?.state === "finished") return;
    clearPendingAgentDone(session, { persist: false });
    clearAiFinishTimer(session);
    session.aiExactCapable = true;
    session.aiSignalSeen = true;
    session.aiRunEvidence = true;
    session.aiSignalAt = Date.now();

    const pending = {
      aiSession: session.aiSession,
      lifecycleGeneration: session.agentLifecycleGeneration,
      pendingAt,
      syntheticAiSession,
      providerExitProven: providerExitProven === true,
      hotEpisodeTs:
        Number.isFinite(Number(hotEpisodeTs)) && Number(hotEpisodeTs) > 0
          ? Number(hotEpisodeTs)
          : null,
      hotSignalKey: cleanAgentSignalSpoolKey(hotSignalKey),
      hotSignalMtimeMs:
        Number.isFinite(Number(hotSignalMtimeMs)) && Number(hotSignalMtimeMs) > 0
          ? Number(hotSignalMtimeMs)
          : null,
      persisted: false,
      confirmationMode: [
        "stale-background",
        "stale-background-fallback",
        "cursor-turn-settle",
      ].includes(confirmationMode)
        ? confirmationMode
        : "default",
      strictRechecks: 0,
      timer: null,
    };
    session.aiPendingDone = pending;
    session.aiPendingDoneAt = pendingAt;
    session.aiPendingDoneEpisodeTs = pending.hotEpisodeTs;
    session.aiPendingDoneSpoolKey = pending.hotSignalKey;
    session.aiPendingDoneSpoolMtimeMs = pending.hotSignalMtimeMs;
    session.aiPendingDoneMode = pending.confirmationMode;
    armPendingDone(session, delayMs);
    try {
      saveTerminalRegistry();
      pending.persisted = true;
    } catch (error) {
      // Roll back the in-memory guard if its durable marker could not be written.
      // The hook receives an HTTP failure and keeps its write-ahead spool, while
      // screen/output heuristics remain free to settle instead of wedging behind
      // a timerless pending object.
      if (pending.timer) clearTimer(pending.timer);
      if (session.aiPendingDone === pending) {
        session.aiPendingDone = null;
        session.aiPendingDoneAt = null;
        session.aiPendingDoneEpisodeTs = null;
        session.aiPendingDoneSpoolKey = null;
        session.aiPendingDoneSpoolMtimeMs = null;
        session.aiPendingDoneMode = null;
      }
      throw error;
    }
  }

  function rearmStaleBackgroundFallback(session) {
    const pending = session.aiPendingDone;
    if (pending?.confirmationMode !== "stale-background-fallback") {
      return false;
    }
    const previousPendingAt = pending.pendingAt;
    const previousTimer = pending.timer;
    if (previousTimer) clearTimer(previousTimer);
    pending.pendingAt = Date.now();
    session.aiPendingDoneAt = pending.pendingAt;
    session.aiPendingDoneMode = pending.confirmationMode;
    armPendingDone(session, AI_FINISH_FALLBACK_MS);
    try {
      saveTerminalRegistry();
      pending.persisted = true;
    } catch (error) {
      // Restore the last durable deadline and its remaining window. A transient
      // write error must not leave the pending confirmation armed only in memory
      // under a newer, non-resumable epoch.
      if (pending.timer) clearTimer(pending.timer);
      pending.pendingAt = previousPendingAt;
      session.aiPendingDoneAt = previousPendingAt;
      session.aiPendingDoneMode = pending.confirmationMode;
      armPendingDone(
        session,
        Math.max(
          CLAUDE_STALE_STOP_RECHECK_MS,
          previousPendingAt + AI_FINISH_FALLBACK_MS - Date.now(),
        ),
      );
      log.error(
        `Terminal ${session.id}: unable to persist rearmed stale-background fallback: ${error?.message || error}`,
      );
      return false;
    }
    return true;
  }

  function holdCursorTurnSettle(session) {
    const pending = session.aiPendingDone;
    if (!pending) return false;
    if (CURSOR_TURN_SETTLE_MS <= 0) return false;
    pending.confirmationMode = "cursor-turn-settle";
    session.aiPendingDoneMode = pending.confirmationMode;
    return rearmCursorTurnSettle(session);
  }

  function rearmCursorTurnSettle(session) {
    const pending = session.aiPendingDone;
    if (pending?.confirmationMode !== "cursor-turn-settle") {
      return false;
    }
    const previousPendingAt = pending.pendingAt;
    const previousTimer = pending.timer;
    if (previousTimer) clearTimer(previousTimer);
    pending.pendingAt = Date.now();
    session.aiPendingDoneAt = pending.pendingAt;
    session.aiPendingDoneMode = pending.confirmationMode;
    armPendingDone(session, Math.max(AI_SIGNAL_FENCE_MS, CURSOR_TURN_SETTLE_MS));
    try {
      saveTerminalRegistry();
      pending.persisted = true;
    } catch (error) {
      if (pending.timer) clearTimer(pending.timer);
      pending.pendingAt = previousPendingAt;
      session.aiPendingDoneAt = previousPendingAt;
      session.aiPendingDoneMode = pending.confirmationMode;
      armPendingDone(
        session,
        Math.max(
          CLAUDE_STALE_STOP_RECHECK_MS,
          previousPendingAt +
            Math.max(AI_SIGNAL_FENCE_MS, CURSOR_TURN_SETTLE_MS) -
            Date.now(),
        ),
      );
      log.error(
        `Terminal ${session.id}: unable to persist rearmed Cursor turn settle: ${error?.message || error}`,
      );
      return false;
    }
    return true;
  }

  function resumePersistedAgentDoneConfirmation(session) {
    const pendingAt = session.aiPendingDoneAt;
    if (!Number.isFinite(pendingAt)) return;
    if (session.closed || session.exitedAt) {
      clearPendingAgentDone(session);
      return;
    }

    let syntheticAiSession = false;
    if (!session.aiSession) {
      const kind = isRecognizedAgentKind(session.activity?.kind)
        ? session.activity.kind
        : null;
      if (!kind) {
        clearPendingAgentDone(session);
        return;
      }
      session.aiSession = {
        command: session.activity.command || kind,
        kind,
        startedAt: session.activity.updatedAt || session.createdAt,
      };
      syntheticAiSession = true;
    }
    const providerExitProven =
      syntheticAiSession &&
      normalizeAgentResume(session.agentResume)?.foregroundActive === false;

    const elapsedMs = Math.max(0, Date.now() - pendingAt);
    const confirmationMode = session.aiPendingDoneMode || "default";
    const confirmationWindowMs =
      confirmationMode === "stale-background-fallback"
        ? AI_FINISH_FALLBACK_MS
        : confirmationMode === "cursor-turn-settle"
          ? Math.max(AI_SIGNAL_FENCE_MS, CURSOR_TURN_SETTLE_MS)
          : AI_SIGNAL_FENCE_MS;
    scheduleAgentDoneConfirmation(session, {
      pendingAt,
      delayMs: Math.max(0, confirmationWindowMs - elapsedMs),
      syntheticAiSession,
      confirmationMode,
      providerExitProven,
      hotEpisodeTs: session.aiPendingDoneEpisodeTs,
      hotSignalKey: session.aiPendingDoneSpoolKey,
      hotSignalMtimeMs: session.aiPendingDoneSpoolMtimeMs,
    });
  }

  return {
    clearPendingAgentDone,
    commitPendingAgentDone,
    scheduleAgentDoneConfirmation,
    rearmStaleBackgroundFallback,
    holdCursorTurnSettle,
    rearmCursorTurnSettle,
    resumePersistedAgentDoneConfirmation,
    setActivity,
    setRecovery,
  };
}
