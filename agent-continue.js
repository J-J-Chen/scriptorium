// agent-continue.js — the stops chip's one-click Continue: type "continue" into
// Claude sessions an API error stopped (a sleep cut-off, the gateway's 503, a
// lost connection; `activity.stop`, shared/agent-stop-model.js), on the user's
// explicit click only (POST /api/agents/continue-stopped).
//
// The one exception to "agent activity never types into a session": nothing
// here runs from a timer, a signal, setTerminalActivity or the activity
// machine, and nothing is ever retried. The route hands over exactly the stops
// the chip showed (terminal id + the stop's `at`); each is re-verified against
// the server's own state, and any doubt refuses that terminal with a code the
// chip shows. Typing into the wrong place is the failure that matters: a
// half-typed draft (the paste would merge into it), a dialog, a root that is
// busy or parked on its own work, a review terminal, or a plain zsh after
// Claude exited (zsh would run its `continue` builtin). So, per terminal and
// under a per-terminal lock, in order:
//   1. the synchronous gate (`gate`): the session is alive and no review
//      terminal, its finished stop is the one clicked and continuable, Claude
//      is its foreground agent with no boot reconcile, done fence, child-work
//      hold or live workflow pending, its ptyhost link is up (the facade would
//      otherwise QUEUE the keys for a later splice) and, for a managed session,
//      the runner's own input tracker does not report a draft. It runs again
//      after every await, pinned to the same session, Claude invocation and
//      lifecycle generation, and refuses any input since the attempt began;
//   2. a fresh ps: Claude holds the terminal's foreground (never a shell), and
//      Claude's own PID-map status is not busy or waiting (a dialog);
//   3. one mirror read: a whole frame, an idle footer with no pending dialog or
//      live workflow row, bracketed paste on, and Claude's box empty
//      (readClaudeComposer: no typed text, no queued prompt, the cursor in it);
//   4. the bracketed paste, Reviews' 300ms gap, a second read that must show
//      no turn or dialog that started in the gap and the box holding exactly
//      "continue", and only then the Enter;
//   5. the Enter is the user's submit (parity with observeAiInput, which the
//      server-side write skips): the completion hot item clears at the Enter,
//      the turn starts running (dropping the stop and resolving its card) and
//      the dead-man settle is armed.
// A refusal after the paste leaves "continue" unsent in the box, never Enter.

import { AGENT_STOP_CONTINUE_TEXT, currentAgentStop, isAgentStopShape } from "./shared/agent-stop-model.js";
import {
  agentFooterShowsPendingDialog,
  agentViewFooterLines,
  agentViewMidFrame,
  classifyAgentFooter,
  claudeWorkflowRowsPending,
  readClaudeComposer,
} from "./agent-activity-lib.js";
import { psTreeAgentDetails } from "./agent-process.js";
import { normalizeAgentResume } from "./agent-resume.js";
import { createLogger } from "./src/server/core/logger.js";

// The `log` seam's default sink (src/server/core/logger.js); the line keeps
// its own `[agent-continue]` tag.
const agentsLog = createLogger("agents");

export const AGENT_CONTINUE_MAX_ITEMS = 64;
// Reviews' gap between a paste and its Enter (pr-review-service.js).
const PASTE_GAP_MS = 300;
const TERMINAL_ID = /^[A-Za-z0-9_-]{1,128}$/;

// The route's body: `{ items: [{ terminalId, stopAt }] }`, at most 64 items,
// deduplicated by terminal (the first wins). -> { ok, items } | { ok:false, error }.
export function parseContinueStoppedItems(body) {
  const items = body && typeof body === "object" && !Array.isArray(body) ? body.items : null;
  if (!Array.isArray(items) || !items.length) return { ok: false, error: "items must be a non-empty list." };
  if (items.length > AGENT_CONTINUE_MAX_ITEMS) {
    return { ok: false, error: `At most ${AGENT_CONTINUE_MAX_ITEMS} items.` };
  }
  const seen = new Set();
  const parsed = [];
  for (const item of items) {
    const terminalId = item?.terminalId;
    const stopAt = item?.stopAt;
    if (typeof terminalId !== "string" || !TERMINAL_ID.test(terminalId)) {
      return { ok: false, error: "Each item needs a terminalId." };
    }
    if (typeof stopAt !== "string" || stopAt.length > 64 || !Number.isFinite(Date.parse(stopAt))) {
      return { ok: false, error: "Each item needs the stop's time (stopAt)." };
    }
    if (seen.has(terminalId)) continue;
    seen.add(terminalId);
    parsed.push({ terminalId, stopAt });
  }
  return { ok: true, items: parsed };
}

export function createAgentContinue({
  terminals,
  isReviewTerminal,
  isShuttingDown = () => false,
  writeTerminalInput,
  // Lazy mirror seeding (item 10): a decision read seeds a dormant mirror;
  // null (unseeded, version-blocked, off) is a refusal, never a blank grid.
  mirrorForRead,
  // Async full process table (agent-process.js PS_TREE_ARGS columns).
  listProcessTree,
  sessionSocketPath,
  // agent-recovery.js: Claude's own PID-map status, or null when unreadable.
  currentClaudeProviderStatus = () => null,
  // claude-session-service.js summary(id).routing of a managed session, or null.
  claudeRoutingStatus = () => null,
  // agent-activity.js: how long a moved workflow row still holds the settle.
  workflowLiveRemainingMs = () => 0,
  clearHotAttentionForUserSubmit,
  markAiWorkStarted,
  scheduleAiWorkFinished,
  footerRows = 12,
  pasteGapMs = PASTE_GAP_MS,
  delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (line) => agentsLog.warn(line),
} = {}) {
  const inFlight = new Set();

  const refuse = (result, detail = null) => ({ result, ...(detail ? { detail } : {}) });

  // The synchronous checks, before the first await and after every one. `pin`
  // (after the first pass) holds the session, its Claude invocation and its
  // lifecycle generation, and the time input last counted: the attempt must
  // still be about that exact Claude, with nothing typed since (the FE's own
  // replies count too). A keystroke whose echo had not reached the mirror read
  // yet still shows in the box after the paste ("xcontinue"), and the Enter is
  // withheld then. -> refusal | null.
  function gate(item, pin = null) {
    const session = terminals.get(item.terminalId);
    if (!session || session.closed || session.exitedAt || session.hibernatedAt || !session.ptyProcess) {
      return refuse("gone");
    }
    if (pin && session !== pin.session) return refuse("gone");
    if (isReviewTerminal(session)) return refuse("review");
    if (isShuttingDown()) return refuse("failed", "restarting");
    const stop = session.activity?.stop;
    if (session.activity?.state !== "finished" || !isAgentStopShape(stop) || stop.at !== item.stopAt) {
      return refuse("stale");
    }
    // Today's rules, not the flag it was stored with (currentAgentStop), as
    // the chip judges it.
    if (!currentAgentStop(stop).continuable) return refuse("not-continuable");
    if (session.agentBootReconcilePromise) return refuse("restoring");
    // The bound root (its SessionStart/Stop hooks) agrees, when there is one.
    const resume = normalizeAgentResume(session.agentResume);
    if (!session.aiSession || (resume?.provider === "claude" && !resume.foregroundActive)) {
      return refuse("exited");
    }
    if (session.aiSession.kind !== "claude" || (resume && resume.provider !== "claude" && resume.foregroundActive)) {
      return refuse("not-claude");
    }
    // zsh drew a prompt after the last command started: Claude is gone.
    if ((Number(session.shellPrecmdAt) || 0) > (Number(session.shellPreexecAt) || 0)) {
      return refuse("exited", "shell-prompt");
    }
    if (pin && (session.aiSession !== pin.aiSession || session.agentLifecycleGeneration !== pin.generation)) {
      return refuse("exited", "agent-changed");
    }
    if (session.aiPendingDone || session.aiSignalHold) return refuse("busy");
    if (workflowLiveRemainingMs(session) > 0) return refuse("busy", "workflow");
    if (session.host === "ptyhost" && (!session.hostLink || session.hostLink.isClosed?.() !== false)) {
      return refuse("link-down");
    }
    if (session.pendingHostInput?.length) return refuse("link-down", "input-queued");
    if (pin && (Number(session.shellInputAt) || 0) > pin.inputAt) return refuse("input-raced");
    // The runner's tracker counts the paste itself as a draft: before it only.
    const routing = pin?.pasted ? null : claudeRoutingStatus(session.id);
    if (routing) {
      // The runner queues input while it moves Claude to another account.
      if (routing.phase !== "active") return refuse("busy", `routing-${routing.phase}`);
      // Only typed text it can see. Its other unclean reasons (a mouse report,
      // a recalled or Tab-completed prompt it never matched) stick until the
      // next manual Enter and say nothing about the box; the screen reads and
      // the post-paste exact match below decide those.
      if (routing.input?.reason === "draft-input") return refuse("draft", "routing-input");
    }
    return null;
  }

  // A mirror read for a decision: the frame, or null (a refusal).
  async function readScreen(session) {
    const screen = mirrorForRead(session, { seed: true });
    if (!screen) return null;
    if (!(await screen.readViewport())) return null;
    return screen.readFrame();
  }

  async function attempt(item) {
    const first = gate(item);
    if (first) return first;
    const session = terminals.get(item.terminalId);
    const pin = {
      session,
      aiSession: session.aiSession,
      generation: session.agentLifecycleGeneration,
      inputAt: Date.now(),
      pasted: false,
    };

    // Claude holds the foreground (a fresh ps), and its own status agrees.
    let psOutput = null;
    try {
      psOutput = await listProcessTree();
    } catch {
      psOutput = null;
    }
    const afterPs = gate(item, pin);
    if (afterPs) return afterPs;
    if (psOutput == null) return refuse("failed", "no-process-sample");
    const socketPath = sessionSocketPath(session);
    const foreground = psTreeAgentDetails(psOutput, [socketPath]).get(socketPath);
    if (!foreground) return refuse("exited", "no-foreground-agent");
    if (foreground.provider !== "claude") return refuse("not-claude");
    let provider = null;
    try {
      provider = currentClaudeProviderStatus(session);
    } catch {
      provider = null;
    }
    if (provider?.status === "busy") return refuse("busy", "claude-status");
    if (provider?.status === "waiting") return refuse("dialog", "claude-status");

    // The screen: an idle, empty box that takes a bracketed paste.
    const read = await readScreen(session);
    const afterRead = gate(item, pin);
    if (afterRead) return afterRead;
    if (!read) return refuse("screen-unknown", "no-mirror");
    if (agentViewMidFrame(read.view)) return refuse("screen-unknown", "mid-frame");
    const footer = agentViewFooterLines(read.view, footerRows).join("\n");
    const verdict = classifyAgentFooter(footer);
    if (verdict === "busy" || verdict === "background") return refuse("busy", "screen");
    if (verdict === "waiting" || agentFooterShowsPendingDialog(footer)) return refuse("dialog");
    if (verdict !== "idle") return refuse("screen-unknown", verdict);
    if (read.modes.bracketedPaste !== true) return refuse("no-paste");
    const composer = readClaudeComposer(read.frame);
    if (claudeWorkflowRowsPending(composer.workflowRows)) return refuse("busy", "workflow");
    if (composer.state === "text") return refuse("draft");
    if (composer.state === "queued") return refuse("queued");
    if (composer.state !== "empty") return refuse("screen-unknown", "composer");

    // The paste, then proof it landed alone in the box, then the Enter.
    if (!writeTerminalInput(session, `\x1b[200~${AGENT_STOP_CONTINUE_TEXT}\x1b[201~`)) {
      return refuse("failed", "paste-rejected");
    }
    pin.inputAt = Number(session.shellInputAt) || Date.now();
    pin.pasted = true;
    await delay(pasteGapMs);
    const afterGap = gate(item, pin);
    if (afterGap) return { ...afterGap, detail: afterGap.detail || "after-paste" };
    const echoed = await readScreen(session);
    const afterEcho = gate(item, pin);
    if (afterEcho) return { ...afterEcho, detail: afterEcho.detail || "after-paste" };
    if (!echoed || agentViewMidFrame(echoed.view)) return refuse("screen-unknown", "after-paste");
    // A turn that started on its own in the gap (a background shell, a
    // wakeup) or a dialog that came up: no Enter. Not a strict "idle" test,
    // since a box holding text may change the hint chrome.
    const echoFooter = agentViewFooterLines(echoed.view, footerRows).join("\n");
    const echoVerdict = classifyAgentFooter(echoFooter);
    if (echoVerdict === "busy" || echoVerdict === "background") return refuse("busy", "after-paste");
    if (echoVerdict === "waiting" || agentFooterShowsPendingDialog(echoFooter)) {
      return refuse("dialog", "after-paste");
    }
    const box = readClaudeComposer(echoed.frame);
    if (claudeWorkflowRowsPending(box.workflowRows)) return refuse("busy", "after-paste");
    if (box.state !== "text" || box.text !== AGENT_STOP_CONTINUE_TEXT) {
      return refuse("input-raced", "box-mismatch");
    }
    const enterAt = Date.now();
    if (!writeTerminalInput(session, "\r")) return refuse("failed", "enter-rejected");

    // The click is the user's submit.
    clearHotAttentionForUserSubmit(session, { submittedAtMs: enterAt });
    markAiWorkStarted(session, { source: "input" });
    // A verified submit, not an input guess: the box held exactly "continue".
    // A retry that fails again before any busy sample still finishes as a stop.
    session.aiRunEvidence = true;
    scheduleAiWorkFinished(session);
    return { result: "continued" };
  }

  async function continueItem(item) {
    let outcome;
    if (inFlight.has(item.terminalId)) {
      outcome = refuse("in-flight");
    } else {
      inFlight.add(item.terminalId);
      try {
        outcome = await attempt(item);
      } catch (error) {
        outcome = refuse("failed", String(error?.message || error).slice(0, 120));
      } finally {
        inFlight.delete(item.terminalId);
      }
    }
    log(`[agent-continue] ${item.terminalId.slice(0, 8)} ${outcome.result}${outcome.detail ? ` (${outcome.detail})` : ""}`);
    return { terminalId: item.terminalId, ...outcome };
  }

  // Items for different terminals run concurrently; the route deduplicates,
  // and a terminal already mid-attempt (another click) answers "in-flight".
  function continueStopped(items) {
    return Promise.all(items.map(continueItem));
  }

  return { continueStopped };
}
