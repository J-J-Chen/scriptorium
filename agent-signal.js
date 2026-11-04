// agent-signal.js — the ONE signal-spool reader/parser, shared by the four scan
// sites that used to each re-implement readdir+stat+sort with a subtly different
// stat-failure policy. The spool holds write-ahead
// `<terminal>.<...>.spool|.pending` files: a hook whose POST was connection-refused
// (server mid-restart) writes one here so a boot replay can recover the lost hot
// wake. This module reads/parses them; the boot-cohort / replay / redelivery /
// current-entries policy lives in the callers, which decide per entry.
//
// classifyAgentSignal and the hook-event discriminators it shares with the
// /signal route live here too (below).
import fsSync from "node:fs";
import path from "node:path";
import { cleanAgentInvocationToken } from "./terminal-registry.js";
import {
  stopTextRequestsInput,
  stopTextIndicatesBackgroundWork,
} from "./agent-activity-lib.js";

// The cohort/dedupe key is the canonical stem (both `.pending` and its later
// `.spool` rename map to the same key), so a record mid-rename still matches.
export function signalSpoolCohortKey(file) {
  const name = path.basename(String(file || ""));
  return name.replace(/\.(?:pending|spool)$/, "");
}

// ONE scan. Returns EVERY `.spool`/`.pending` entry, sorted ((mtime ?? 0), name)
// — the historical order. mtime is `null` when statSync fails (the helper
// renamed/unlinked it mid-scan); consumers decide what to do with a null-mtime
// entry (the boot cohort keeps it by stem; current-entries/replay drop it;
// redelivery keeps it, coercing to 0, so the prune/allocator account for it while
// its per-entry loop skips it).
export function readSignalSpool({ spoolDir, fs = fsSync } = {}) {
  let names;
  try {
    names = fs.readdirSync(spoolDir);
  } catch {
    return []; // no spool dir = nothing to recover
  }
  return names
    .filter((name) => name.endsWith(".spool") || name.endsWith(".pending"))
    .map((name) => {
      const file = path.join(spoolDir, name);
      let mtime = null;
      try {
        mtime = fs.statSync(file).mtimeMs;
      } catch {
        mtime = null; // helper promoted/unlinked while the dir was scanned
      }
      return { name, file, spoolKey: signalSpoolCohortKey(name), mtime };
    })
    .sort((a, b) => (a.mtime ?? 0) - (b.mtime ?? 0) || a.name.localeCompare(b.name));
}

// Parse one spooled record: first line is the original signal URL, the rest is
// the JSON body. Returns null only when the file can't be read; a malformed URL
// yields a null `url`/`terminalId` (the caller drops it) and a malformed body
// yields `body: null` — matching the historical inline parses byte-for-byte.
export function parseSignalSpoolEntry(file, { fs = fsSync } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const nl = raw.indexOf("\n");
  const urlStr = nl === -1 ? raw : raw.slice(0, nl);
  const bodyStr = nl === -1 ? "" : raw.slice(nl + 1);
  let url = null;
  try {
    url = new URL(urlStr.trim());
  } catch {
    /* unparseable */
  }
  const terminalId =
    url?.pathname.match(/\/api\/terminals\/([^/]+)\/signal$/)?.[1] || null;
  const rawType = (url && url.searchParams.get("type")) || "done";
  const invocationPresent = Boolean(url?.searchParams.has("invocation"));
  const invocation = cleanAgentInvocationToken(url && url.searchParams.get("invocation"));
  let body = null;
  if (bodyStr) {
    try {
      body = JSON.parse(bodyStr);
    } catch {
      body = null;
    }
  }
  // bodyStr is the RAW body — redelivery re-POSTs it verbatim to the /signal route
  // (replay uses the parsed `body` instead).
  return { url, terminalId, rawType, invocationPresent, invocation, body, bodyStr };
}

// --- signal classification ---------------------------------------------------
// The cursor-CLI hook-event discriminators, shared by classifyAgentSignal AND the
// /signal route.
export function isCursorStopHookEvent(body) {
  const name = body?.hook_event_name;
  if (name !== "stop" && name !== "Stop") return false;
  if (body?.agent_id != null) return false;
  if (body?.is_background_agent === true) return false;
  return String(body?.status || "").toLowerCase() !== "aborted";
}

export function isCursorSubmitHookEvent(body) {
  const name = body?.hook_event_name;
  if (name !== "beforeSubmitPrompt" && name !== "UserPromptSubmit") return false;
  if (body?.agent_id != null) return false;
  if (body?.is_background_agent === true) return false;
  return String(body?.prompt || body?.user_prompt || "").trim().length > 0;
}

// Claude's root UserPromptSubmit (verified on 2.1.288). It also fires with no
// human input for <task-notification> turns (background Bash/Agent/Workflow
// completions), so that prefix is refused here; scheduled wakeups and other
// automatic prompts carry no marker at all and are refused by the route's
// keystroke correlation (claudeSubmitVerdict). Strict on purpose: never the
// Cursor names (beforeSubmitPrompt / user_prompt) isCursorSubmitHookEvent takes.
export function isClaudeSubmitHookEvent(body) {
  if (body?.hook_event_name !== "UserPromptSubmit") return false;
  if (body?.agent_id != null) return false;
  if (body?.is_background_agent === true) return false;
  if (typeof body?.prompt !== "string" || !body.prompt.trim()) return false;
  return !/^\s*<task-notification>/.test(body.prompt);
}

// Claude's root StopFailure (verified on 2.1.288): fired INSTEAD of Stop when
// an API error ends a root turn, never for a subagent. The child guards fail
// closed should a later build start firing it for one. Shared by
// classifyAgentSignal and the route's claude-stop-failure.
export function isClaudeStopFailureHookEvent(body) {
  return (
    body?.hook_event_name === "StopFailure" &&
    body?.agent_id == null &&
    body?.is_background_agent !== true
  );
}

// Codex's legacy notify callback (AfterAgent hook, old dtach sessions) has NO
// agent_id, so it also fires for CHILD threads. Fail closed unless the session is
// codex-foreground AND the payload thread-id equals the terminal's bound ROOT
// thread — the ONLY child discriminator on this path. At boot aiSession is not yet
// re-armed, so codex-foreground + root thread come from the persisted
// activity.kind / agentResume (agentBoundSessionId is null until rederive). Shared
// by classifyAgentSignal AND the route's codex-legacy-notify/codex-stop guards.
export function codexRootThreadMatches(session, body) {
  const codexForeground =
    session?.aiSession?.kind === "codex" ||
    session?.activity?.kind === "codex" ||
    session?.agentResume?.provider === "codex";
  const payloadThreadId = String(
    body?.["thread-id"] || body?.thread_id || body?.threadId || "",
  ).toLowerCase();
  const rootThreadId = String(
    session?.agentBoundSessionId || session?.agentResume?.sessionId || "",
  ).toLowerCase();
  return Boolean(codexForeground && payloadThreadId && payloadThreadId === rootThreadId);
}

// The ONE hot-outcome dispatch, shared by the boot/redelivery replay path
// (resolveSpooledHotDecision) and — after the deferred async rework — the live
// /signal route. Pure over (rawType, body) + ctx; the process-table-touching
// classifyStopPayloadWork and the replay-only transcript-refreshed evidenceSession
// are INJECTED (they belong to the activity/recovery layer). `review` marks a
// Reviews session: an agent stop whose final text merely ends in a question ends
// the turn (READY, question visible in the session) instead of ASKING — the live
// route applies the same rule. `stopClassifier` is config.js
// AGENT_STOP_CLASSIFIER ("off": the final text decides nothing, as on the live
// route). Returns { outcome, staleTaskMetadata } or null (ignored / fail-closed).
//   outcome ∈ "waiting" | "running" | "completion" | "input"
export function classifyAgentSignal(rawType, body, ctx = {}) {
  const {
    session, evidenceSession = null, classifyStopPayloadWork, review = false, stopClassifier = "english",
  } = ctx;
  const decision = (outcome, staleTaskMetadata = false) => ({ outcome, staleTaskMetadata });
  let type = rawType;
  if (type === "legacy-done") {
    if (body?.hook_event_name != null) type = "stop";
    else if (body?.type === "agent-turn-complete") type = "codex-legacy-notify";
    else return null;
  }
  if (type === "waiting") return decision("waiting");
  if (type === "running") return decision("running");
  if (type === "done") return decision("completion");
  if (type === "cursor-submit") {
    if (!isCursorSubmitHookEvent(body)) return null;
    return decision("input");
  }
  // A spooled Claude submit is inert: its user-origin proof is the live
  // process's in-memory Enter stamp, which a replay no longer has. No keystroke
  // reaches Claude while the server is down (browser -> server -> pty is the
  // only input path), so a down-window submit is automatic or already handled.
  if (type === "claude-submit") return null;
  if (type === "claude-notification") {
    // Claude Code (verified on 2.1.288) never puts agent_id on a Notification —
    // a subagent's or workflow agent's permission dialog arrives as a ROOT
    // prompt. This guard is fail-closed forward compatibility only; the
    // screen's prompt-dismissed exit ends such a wait (2026-10-05 incident).
    if (body?.hook_event_name !== "Notification" || body?.agent_id != null) return null;
    return decision("waiting");
  }
  const decide = (msg, checkBackgroundTasks, evSession = null, textAsks = true) => {
    const payloadWork = checkBackgroundTasks
      ? classifyStopPayloadWork(body, evSession, session)
      : null;
    const requestsInput = textAsks && stopTextRequestsInput(msg, stopClassifier);
    const working =
      payloadWork?.indicatesWork || stopTextIndicatesBackgroundWork(msg, stopClassifier);
    const outcome = requestsInput ? "waiting" : working ? "running" : "completion";
    return decision(outcome, Boolean(payloadWork?.staleTaskMetadata));
  };
  if (type === "stop") {
    if (body?.hook_event_name !== "Stop" || body?.agent_id != null) return null;
    // evidenceSession = the replay-only transcript-size refresh (caller computes
    // it; the live route passes null so bytes appended after Stop never count).
    return decide(body?.last_assistant_message, true, evidenceSession, !review);
  }
  // Claude's root StopFailure: an API error ended the turn instead of a Stop.
  // Over is over, whatever its last text (the error line) says, so it is a
  // completion. Replay carries no stop marker: a restored terminal has no turn
  // in flight to attach it to.
  if (type === "claude-stop-failure") {
    return isClaudeStopFailureHookEvent(body) ? decision("completion") : null;
  }
  if (type === "codex-stop") {
    if (body?.hook_event_name !== "Stop" || body?.agent_id != null) return null;
    return decide(body?.last_assistant_message, false, null, !review);
  }
  if (type === "cursor-stop") {
    if (!isCursorStopHookEvent(body)) return null;
    return decide(body?.last_assistant_message, false, null, !review);
  }
  if (type === "codex-legacy-notify") {
    if (!codexRootThreadMatches(session, body)) return null;
    const msg =
      body?.["last-assistant-message"] ||
      body?.last_assistant_message ||
      body?.lastAssistantMessage;
    return decide(msg, false, null, !review);
  }
  return null; // session-start / resume-exited / unknown: not a hot outcome
}
