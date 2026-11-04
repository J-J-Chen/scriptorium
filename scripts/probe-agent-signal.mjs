#!/usr/bin/env node
// probe-agent-signal.mjs — PURE unit for the shared signal-spool reader/parser,
// classifyAgentSignal, and (phase 3 increment 3.23) the stop-text classifier
// flag, english|off.
// Injects a fake fs so a stat failure (helper rename/unlink mid-scan) is
// deterministic — a real rename race is not reproducible e2e, so this is the pin.
import { readSignalSpool, parseSignalSpoolEntry, signalSpoolCohortKey, classifyAgentSignal, codexRootThreadMatches, isClaudeSubmitHookEvent } from "../agent-signal.js";
import {
  agentMessageIndicatesBackgroundWork, agentMessageRequestsInput, stopTextIndicatesBackgroundWork, stopTextRequestsInput,
} from "../agent-activity-lib.js";
import { check, finish } from "./probe-lib.mjs";

// A fake fs: three spool records; statSync THROWS for b.pending (raced rename).
const FILES = {
  "/spool/a-1.spool": { mtimeMs: 100, content: 'http://127.0.0.1:3777/api/terminals/term-a/signal?type=stop&invocation=rv_tok1\n{"hook_event_name":"Stop"}' },
  "/spool/b-2.pending": { mtimeMs: 200, content: "http://127.0.0.1:3777/api/terminals/term-b/signal?type=done\n" },
  "/spool/c-3.spool": { mtimeMs: 50, content: "not-a-url\n{}" },
  "/spool/ignore.txt": { mtimeMs: 10, content: "x" },
};
const fakeFs = {
  readdirSync: (dir) => (dir === "/spool" ? Object.keys(FILES).map((f) => f.slice("/spool/".length)) : (() => { throw new Error("ENOENT"); })()),
  statSync: (file) => {
    const key = file.replaceAll("\\", "/");
    if (key.endsWith("b-2.pending")) throw new Error("ENOENT: raced a helper rename");
    if (FILES[key]) return { mtimeMs: FILES[key].mtimeMs };
    throw new Error("ENOENT");
  },
  readFileSync: (file) => {
    const key = file.replaceAll("\\", "/");
    if (FILES[key]) return FILES[key].content;
    throw new Error("ENOENT");
  },
};

// --- readSignalSpool ---
{
  const entries = readSignalSpool({ spoolDir: "/spool", fs: fakeFs });
  check("read: only .spool/.pending returned (ignore.txt dropped)", entries.length === 3 && !entries.some((e) => e.name === "ignore.txt"));
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  check("read: stat-failed .pending has mtime null", byName["b-2.pending"].mtime === null);
  check("read: healthy entries carry numeric mtime", byName["a-1.spool"].mtime === 100 && byName["c-3.spool"].mtime === 50);
  check("read: spoolKey is the canonical stem", byName["a-1.spool"].spoolKey === "a-1" && byName["b-2.pending"].spoolKey === "b-2");
  // sort is ((mtime ?? 0), name): null(0) b-2, then 50 c-3, then 100 a-1
  check("read: sorted ((mtime ?? 0), name)", entries.map((e) => e.name).join(",") === "b-2.pending,c-3.spool,a-1.spool", entries.map((e) => e.name).join(","));
}

// --- consumer selections ---
{
  const entries = readSignalSpool({ spoolDir: "/spool", fs: fakeFs });
  // boot cohort: EVERY stem incl. the stat-failed one (membership by stem)
  const cohort = new Set(entries.map((e) => e.spoolKey));
  check("cohort: includes the stat-failed entry's stem", cohort.has("b-2"));
  // currentEntries / replay: DROP stat-failed (mtime != null)
  const live = entries.filter((e) => e.mtime != null);
  check("currentEntries/replay: omit the stat-failed entry", !live.some((e) => e.name === "b-2.pending") && live.length === 2);
  // redelivery: keep ALL (incl. stat-failed), coerced to 0
  const redeliver = entries.map((e) => ({ file: e.file, mtime: e.mtime ?? 0 }));
  check("redelivery: keeps the stat-failed entry with mtime coerced to 0", redeliver.some((e) => e.file.endsWith("b-2.pending") && e.mtime === 0));
}

// --- parseSignalSpoolEntry ---
{
  const a = parseSignalSpoolEntry("/spool/a-1.spool", { fs: fakeFs });
  check("parse: terminalId from the URL path", a.terminalId === "term-a");
  check("parse: rawType from the query", a.rawType === "stop");
  check("parse: invocation cleaned + present flag", a.invocation === "rv_tok1" && a.invocationPresent === true);
  check("parse: body JSON-parsed", a.body?.hook_event_name === "Stop");
  check("parse: bodyStr is the raw body (verbatim re-POST)", a.bodyStr === '{"hook_event_name":"Stop"}');

  const b = parseSignalSpoolEntry("/spool/b-2.pending", { fs: fakeFs });
  check("parse: empty body -> rawType default 'done', body null", b.terminalId === "term-b" && b.rawType === "done" && b.body === null);

  const c = parseSignalSpoolEntry("/spool/c-3.spool", { fs: fakeFs });
  check("parse: unparseable URL -> null terminalId, default rawType", c.terminalId === null && c.rawType === "done" && c.url === null);

  const missing = parseSignalSpoolEntry("/spool/gone.spool", { fs: fakeFs });
  check("parse: unreadable file -> null", missing === null);
}

// --- signalSpoolCohortKey ---
check("cohortKey: strips .pending/.spool from a basename/path", signalSpoolCohortKey("/x/y/term-a.b.c.pending") === "term-a.b.c" && signalSpoolCohortKey("z.spool") === "z");

// --- classifyAgentSignal + codexRootThreadMatches ----------------------------
{
  const noWork = () => ({ indicatesWork: false, staleTaskMetadata: false });
  const work = () => ({ indicatesWork: true, staleTaskMetadata: false });
  const staleWork = () => ({ indicatesWork: false, staleTaskMetadata: true });
  const claudeSession = { agentResume: { provider: "claude", sessionId: "s1" } };
  const codexSession = { activity: { kind: "codex" }, agentBoundSessionId: "root-thread-1" };

  // legacy-done disambiguation
  check("classify: legacy-done + hook_event_name -> stop path (completion)", classifyAgentSignal("legacy-done", { hook_event_name: "Stop", last_assistant_message: "done" }, { session: claudeSession, classifyStopPayloadWork: noWork })?.outcome === "completion");
  check("classify: legacy-done + agent-turn-complete -> codex-legacy-notify path", classifyAgentSignal("legacy-done", { type: "agent-turn-complete", "thread-id": "root-thread-1", "last-assistant-message": "hi" }, { session: codexSession, classifyStopPayloadWork: noWork })?.outcome === "completion");
  check("classify: legacy-done + neither -> null (ignored)", classifyAgentSignal("legacy-done", { foo: 1 }, { session: claudeSession, classifyStopPayloadWork: noWork }) === null);

  // claude-notification agent_id rejection
  check("classify: claude-notification with agent_id -> null", classifyAgentSignal("claude-notification", { hook_event_name: "Notification", agent_id: "child" }, { session: claudeSession, classifyStopPayloadWork: noWork }) === null);
  check("classify: claude-notification (no agent_id) -> waiting", classifyAgentSignal("claude-notification", { hook_event_name: "Notification" }, { session: claudeSession, classifyStopPayloadWork: noWork })?.outcome === "waiting");

  // cursor-submit is_background_agent
  check("classify: cursor-submit background agent -> null", classifyAgentSignal("cursor-submit", { hook_event_name: "beforeSubmitPrompt", prompt: "x", is_background_agent: true }, { session: claudeSession, classifyStopPayloadWork: noWork }) === null);
  check("classify: cursor-submit valid -> input", classifyAgentSignal("cursor-submit", { hook_event_name: "beforeSubmitPrompt", prompt: "x" }, { session: claudeSession, classifyStopPayloadWork: noWork })?.outcome === "input");

  // stop: work-evidence drives running vs completion; requestsInput -> waiting
  check("classify: stop + payload work -> running", classifyAgentSignal("stop", { hook_event_name: "Stop", last_assistant_message: "working on it" }, { session: claudeSession, classifyStopPayloadWork: work })?.outcome === "running");
  check("classify: stop + no work -> completion", classifyAgentSignal("stop", { hook_event_name: "Stop", last_assistant_message: "all set" }, { session: claudeSession, classifyStopPayloadWork: noWork })?.outcome === "completion");
  check("classify: stop + stale task metadata surfaced", classifyAgentSignal("stop", { hook_event_name: "Stop", last_assistant_message: "all set" }, { session: claudeSession, classifyStopPayloadWork: staleWork })?.staleTaskMetadata === true);
  check("classify: stop guard (agent_id) -> null", classifyAgentSignal("stop", { hook_event_name: "Stop", agent_id: "child" }, { session: claudeSession, classifyStopPayloadWork: noWork }) === null);

  // codex-legacy-notify child fail-closed (root-thread discriminator)
  check("classify: codex-legacy-notify matching root thread -> decides", classifyAgentSignal("codex-legacy-notify", { "thread-id": "root-thread-1", "last-assistant-message": "hi" }, { session: codexSession, classifyStopPayloadWork: noWork })?.outcome === "completion");
  check("classify: codex-legacy-notify CHILD thread -> null (fail-closed)", classifyAgentSignal("codex-legacy-notify", { "thread-id": "child-thread-9", "last-assistant-message": "hi" }, { session: codexSession, classifyStopPayloadWork: noWork }) === null);
  check("classify: codex-legacy-notify non-codex session -> null", classifyAgentSignal("codex-legacy-notify", { "thread-id": "root-thread-1" }, { session: claudeSession, classifyStopPayloadWork: noWork }) === null);

  // bare terminal outcomes
  check("classify: bare waiting/running/done pass through", classifyAgentSignal("waiting", {}, {})?.outcome === "waiting" && classifyAgentSignal("running", {}, {})?.outcome === "running" && classifyAgentSignal("done", {}, {})?.outcome === "completion");
  check("classify: session-start/unknown -> null", classifyAgentSignal("codex-session-start", {}, { session: codexSession }) === null);

  // codexRootThreadMatches directly
  check("codexRootThreadMatches: root match true, child false", codexRootThreadMatches(codexSession, { "thread-id": "root-thread-1" }) === true && codexRootThreadMatches(codexSession, { "thread-id": "other" }) === false);
}

// --- isClaudeSubmitHookEvent + the inert claude-submit replay -----------------
{
  const submit = { hook_event_name: "UserPromptSubmit", session_id: "s1", prompt: "what's the status?" };
  check("claude-submit: a root UserPromptSubmit with text is a submit", isClaudeSubmitHookEvent(submit) === true);
  check("claude-submit: a '#…' prompt is an ordinary submit (2.1.288 has no memory mode)",
    isClaudeSubmitHookEvent({ ...submit, prompt: "# remember this" }) === true);
  check("claude-submit: a custom slash command's raw text is a submit",
    isClaudeSubmitHookEvent({ ...submit, prompt: "/rvcmd hello-args" }) === true);
  check("claude-submit: Cursor's beforeSubmitPrompt name is refused",
    isClaudeSubmitHookEvent({ ...submit, hook_event_name: "beforeSubmitPrompt" }) === false);
  check("claude-submit: a lowercase event name is refused",
    isClaudeSubmitHookEvent({ ...submit, hook_event_name: "userPromptSubmit" }) === false);
  check("claude-submit: Cursor's user_prompt field alone is refused",
    isClaudeSubmitHookEvent({ hook_event_name: "UserPromptSubmit", user_prompt: "x" }) === false);
  check("claude-submit: an empty prompt is refused", isClaudeSubmitHookEvent({ ...submit, prompt: "" }) === false);
  check("claude-submit: a whitespace-only prompt is refused", isClaudeSubmitHookEvent({ ...submit, prompt: " \n\t " }) === false);
  check("claude-submit: a non-string prompt is refused",
    isClaudeSubmitHookEvent({ ...submit, prompt: ["x"] }) === false && isClaudeSubmitHookEvent({ ...submit, prompt: 7 }) === false);
  check("claude-submit: agent_id is refused", isClaudeSubmitHookEvent({ ...submit, agent_id: "child" }) === false);
  check("claude-submit: is_background_agent is refused", isClaudeSubmitHookEvent({ ...submit, is_background_agent: true }) === false);
  check("claude-submit: a <task-notification> turn is refused",
    isClaudeSubmitHookEvent({ ...submit, prompt: "<task-notification>\n<task-id>b1</task-id>\n</task-notification>" }) === false);
  check("claude-submit: leading whitespace does not hide a <task-notification>",
    isClaudeSubmitHookEvent({ ...submit, prompt: "\n  <task-notification><status>completed</status></task-notification>" }) === false);
  check("claude-submit: a prompt that merely mentions <task-notification> is a submit",
    isClaudeSubmitHookEvent({ ...submit, prompt: "why did <task-notification> fire?" }) === true);
  check("claude-submit: null/garbage body is refused",
    isClaudeSubmitHookEvent(null) === false && isClaudeSubmitHookEvent("UserPromptSubmit") === false);
  const claudeSession = { aiSession: { kind: "claude" }, agentResume: { provider: "claude", sessionId: "s1" } };
  check("classify: a spooled claude-submit is inert at boot (null), even a valid one",
    classifyAgentSignal("claude-submit", submit, { session: claudeSession, classifyStopPayloadWork: () => ({}) }) === null);
}

// --- the stop-text classifier flag (phase 3 increment 3.23) -------------------
// config.js AGENT_STOP_CLASSIFIER: "english" (the default) reads an agent
// Stop's final message; "off" reads none. Live classification is unchanged
// under the default: english (and no value) equals the raw classifiers.
{
  const ASK = "I changed the parser.\n\nShould I also update the fixtures?";
  const PARKED = "Launched the research agents.\n\nWaiting for the background agents to finish.";
  const DONE = "All set: the parser handles the new field.";
  check("stop text (english, and no classifier given): a question-ending message requests input",
    stopTextRequestsInput(ASK) === true && stopTextRequestsInput(ASK, "english") === true);
  check("stop text (english, and no classifier given): a parked-on-background message indicates work",
    stopTextIndicatesBackgroundWork(PARKED) === true && stopTextIndicatesBackgroundWork(PARKED, "english") === true);
  check("stop text: english and undefined equal the raw classifiers on every sample",
    [ASK, PARKED, DONE, "", null].every((m) => [undefined, "english"].every((classifier) =>
      stopTextRequestsInput(m, classifier) === agentMessageRequestsInput(m) &&
      stopTextIndicatesBackgroundWork(m, classifier) === agentMessageIndicatesBackgroundWork(m))));
  check("stop text (off): never requests input, never indicates work",
    [ASK, PARKED, DONE].every((m) => !stopTextRequestsInput(m, "off") && !stopTextIndicatesBackgroundWork(m, "off")));

  const session = { aiSession: { kind: "claude" }, agentResume: { provider: "claude", sessionId: "s1" } };
  const noWork = () => ({ indicatesWork: false, staleTaskMetadata: false });
  const work = () => ({ indicatesWork: true, staleTaskMetadata: false });
  const stop = (msg) => ({ hook_event_name: "Stop", last_assistant_message: msg });
  const outcome = (type, body, ctx = {}) => classifyAgentSignal(type, body, { session, classifyStopPayloadWork: noWork, ...ctx })?.outcome;
  check("classify (default, english): a question-ending stop -> waiting, a parked one -> running, done -> completion",
    outcome("stop", stop(ASK)) === "waiting" && outcome("stop", stop(PARKED)) === "running" && outcome("stop", stop(DONE)) === "completion" &&
      outcome("stop", stop(ASK), { stopClassifier: "english" }) === "waiting" &&
      outcome("stop", stop(PARKED), { stopClassifier: "english" }) === "running");
  check("classify (off): a question-ending stop -> completion, a parked one -> completion",
    outcome("stop", stop(ASK), { stopClassifier: "off" }) === "completion" &&
      outcome("stop", stop(PARKED), { stopClassifier: "off" }) === "completion");
  check("classify (off): payload work still -> running",
    outcome("stop", stop(DONE), { stopClassifier: "off", classifyStopPayloadWork: work }) === "running" &&
      outcome("stop", stop(ASK), { stopClassifier: "off", classifyStopPayloadWork: work }) === "running");
  check("classify (off): codex-stop and cursor-stop final text is ignored too",
    outcome("codex-stop", stop(ASK), { stopClassifier: "off" }) === "completion" &&
      outcome("cursor-stop", { hook_event_name: "stop", last_assistant_message: ASK }, { stopClassifier: "off" }) === "completion");
  check("classify (off): a Notification hook is still waiting (it reads no text)",
    outcome("claude-notification", { hook_event_name: "Notification" }, { stopClassifier: "off" }) === "waiting");
}

finish("probe-agent-signal");
