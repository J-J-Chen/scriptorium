// Unit probe for the agent busy/waiting output heuristics (agent-activity-lib.js).
// These regexes decide whether a terminal flips to "running" (busy) or "waiting"
// — i.e. whether the workspace tab/sidebar shows the agent-activity color. The
// 2026-06-26 regression: a Claude turn running SUBAGENTS/WORKFLOWS shows
// "N/M agents done · …" INSTEAD of "esc to interrupt", so observeAiOutput never
// matched and the session sat at "idle" (no color) for the whole run. Samples
// below are taken verbatim from live transcripts, escape codes and all, because
// observeAiOutput tests these patterns against RAW output bytes.
import {
  isAgentBusyOutput,
  isAgentBackgroundWaitOutput,
  isAgentWaitingOutput,
  classifyAgentFooter,
  agentFooterLines,
  agentViewFooterLines,
  agentViewMidFrame,
  agentFooterParked,
  agentFooterHasInputChrome,
  agentFooterShowsPendingDialog,
  claudeWorkflowRows,
  claudeWorkflowRowsAdvanced,
  agentMessageRequestsInput,
  agentMessageIndicatesBackgroundWork,
  claudeBackgroundTaskEvidence,
  claudeTranscriptCoversProviderEpoch,
  isOneShotAgentCommand,
  classifyAiCommand,
  aiCommandStartsWork,
  parseShellCommandMarker,
  cmd3AgentKind,
  agentKindFromExecutable,
  isHookCapableAgentKind,
} from "../agent-activity-lib.js";
import { check, finish } from "./probe-lib.mjs";

// --- BUSY: must match (agent actively working) ---
const BUSY_MATCH = [
  ["classic claude foreground turn", "✻ Cogitating… (12s · esc to interrupt)"],
  ["codex/older ctrl-c hint", "Press ctrl-c to interrupt"],
  // The subagent fan-out status line — the case that regressed. Includes the
  // real surrounding color/cursor escapes from the transcript.
  ["subagent status (raw escapes)", "\x1b[3;153;153m3/4 agents done · 39m 10\x1b[39m\x1b[41;1H"],
  ["subagent status (full footer)", "◯ root-cause … 4/4 agents done · 35m 50s · ↓ 215.5k tokens"],
  ["subagent status (just started)", "1/6 agents done · 5s"],
  // The elapsed timer rolls into hours on a long turn ("· 1h 3m") — must match.
  ["subagent status (hour+ elapsed, raw)", "\x1b[153m5/6 agents done · 1h 5m 10\x1b[39m"],
  ["blocked on a background workflow", "✻ Waiting for 1 dynamic workflow to finish"],
  ["blocked on background agents", "✻ Waiting for 2 background agents to finish"],
];
for (const [name, sample] of BUSY_MATCH) {
  check(`busy matches: ${name}`, isAgentBusyOutput(sample) === true);
}

// --- BUSY: must NOT match (idle / prose / footer) so idle tabs don't spin ---
// The 2026-06-26 false-green: the BARE phrase "N/M agents done" (no elapsed
// suffix) appears in ordinary prose — including this debugging session quoting
// it — and pinned report-viewer green with nothing running. Guard that class.
const BUSY_NOMATCH = [
  ["bare 'N/M agents done' prose (no elapsed)", "I spawned the fan-out; 3/4 agents done so far."],
  ["bare 'agents done' at line end", "Status: 4/4 agents done"],
  ["narrating running agents", "There are 2/5 agents running in the background right now."],
  ["generic 'waiting for' prose", "The build is waiting for 2 upstream jobs."],
  ["workflow mention without 'to finish'", "I have 1 dynamic workflow queued."],
  // The lone token meter is in the idle input-box footer too — must NOT be busy.
  ["idle token-meter footer", "  ⏵⏵ accept edits on · ↓ 215.5k tokens"],
  ["plain prose mentioning tokens", "The run used about 215k tokens in total."],
  ["ordinary tool output", "Compiled successfully in 2.3s; 0 errors, 0 warnings."],
  ["a finished summary line", "Done. 3 files changed, 42 insertions."],
  ["empty-ish output", "   \n  "],
];
for (const [name, sample] of BUSY_NOMATCH) {
  check(`busy does NOT match: ${name}`, isAgentBusyOutput(sample) === false);
}
check(
  "background hold matches the exact live footer",
  isAgentBackgroundWaitOutput("✻ Waiting for 2 background agents to finish") === true,
);
check(
  "background hold rejects generic agent prose",
  isAgentBackgroundWaitOutput("Two background agents finished cleanly.") === false,
);

for (const [name, command, kind] of [
  ["Claude print flag", "claude --model opus --print 'do it'", "claude"],
  ["option-prefixed Codex exec", "codex -m gpt-5 -c effort=high exec do-it", "codex"],
  [
    "env-prefixed Codex exec",
    "CODEX_HOME=/tmp/.codex codex -m gpt-5 exec do-it",
    "codex",
  ],
  ["Codex exec alias", "codex --search e do-it", "codex"],
  ["Codex noninteractive review", "codex -C /tmp review --base main", "codex"],
  ["Cursor print flag", "agent --model gpt-5 --print 'do it'", "cursor"],
  ["Cursor-agent print alias", "cursor-agent -p do-it", "cursor"],
  ["Cursor path print", "/Users/you/.local/bin/agent --print do-it", "cursor"],
]) {
  check(`one-shot agent command: ${name}`, isOneShotAgentCommand(command, kind) === true);
}
for (const [name, command, kind] of [
  ["Claude prompt quotes --print", `claude "explain the --print flag"`, "claude"],
  ["Codex prompt mentions run", "codex please run the tests", "codex"],
  ["provider name only in env value", "TOOL_DIR=/tmp/codex other exec", "codex"],
  ["interactive Codex resume", "codex --model gpt-5 resume", "codex"],
  ["Cursor prompt quotes --print", `agent "explain the --print flag"`, "cursor"],
  ["interactive Cursor resume", "agent --model gpt-5 resume", "cursor"],
]) {
  check(`interactive agent command: ${name}`, isOneShotAgentCommand(command, kind) === false);
}

for (const [name, command, kind] of [
  ["bare Claude", "claude", "claude"],
  ["bare Cursor agent", "agent", "cursor"],
  ["Cursor login", "agent login", "cursor"],
  ["Cursor models", "cursor-agent models", "cursor"],
  ["Cursor mcp", "agent mcp list", "cursor"],
  ["Claude resume", "claude --resume", "claude"],
]) {
  check(`does not start work: ${name}`, aiCommandStartsWork(command, kind) === false);
}
for (const [name, command, kind] of [
  ["Claude prompt", "claude fix the tests", "claude"],
  ["Cursor prompt", "agent fix the tests", "cursor"],
  ["Cursor-agent prompt", "cursor-agent --yolo implement this", "cursor"],
  ["Cursor print starts work", "agent -p do it", "cursor"],
]) {
  check(`starts work: ${name}`, aiCommandStartsWork(command, kind) === true);
}

for (const [name, command, kind] of [
  ["claude token", "claude", "claude"],
  ["codex token", "codex exec", "codex"],
  ["agent alias", "agent", "cursor"],
  ["cursor-agent alias", "cursor-agent --trust", "cursor"],
  ["env-prefixed agent", "CURSOR_API_KEY=x agent --print hi", "cursor"],
  ["command agent", "command agent", "cursor"],
  ["agent path", "/Users/you/.local/bin/agent --yolo", "cursor"],
  ["cursor-agent-sea binary", "/opt/cursor-agent-sea --trust", "cursor"],
]) {
  check(`classify ${name}`, classifyAiCommand(command) === kind);
}
check(
  "exact-hook kinds include Cursor",
  isHookCapableAgentKind("claude") &&
    isHookCapableAgentKind("codex") &&
    isHookCapableAgentKind("cursor") &&
    !isHookCapableAgentKind("gemini"),
);
// Prefixes (phase 3 increment 3.24): env, command, exec and npx with their
// options, in any order; npx's agent packages name their bins; a lookup
// (`command -v`) or a string the prefix parses (`env -S`, `npx -c`) runs none.
for (const [name, command, kind] of [
  ["env options and assignments", "env -i -u HOME PATH=/x claude", "claude"],
  ["assignment before env", "FOO=1 env BAR=2 command agent", "cursor"],
  ["command -p", "command -p codex exec hi", "codex"],
  ["exec -a", "exec -a review codex", "codex"],
  ["npx bin name", "npx -y claude", "claude"],
  ["npx Claude package", "npx -y @anthropic-ai/claude-code@latest 'fix it'", "claude"],
  ["npx Codex package", "npx @openai/codex exec hi", "codex"],
  ["npx --package then its bin", "npx --package=@anthropic-ai/claude-code claude", "claude"],
  ["env then npx", "env FOO=1 npx -y @anthropic-ai/claude-code", "claude"],
  ["a cluster ending in a value option", "env -iu HOME claude", "claude"],
  ["a cluster carrying its value", "env -uHOME codex", "codex"],
  ["the first command of a list", "claude; echo done", "claude"],
  ["the first line of an expanded list", "claude --model opus\r\nmake test", "claude"],
]) {
  check(`classify through a prefix: ${name}`, classifyAiCommand(command) === kind, String(classifyAiCommand(command)));
}
for (const [name, command] of [
  ["command -v is a lookup", "command -v claude"],
  ["command -V is a lookup", "command -V codex"],
  ["env -S splits a string", "env -S 'claude -p'"],
  ["npx -c runs a string", "npx -c 'claude x'"],
  ["a bare env", "env"],
  ["another npm package", "npx @scope/claude-codex"],
  ["a prototype key is no prefix", "constructor claude"],
  ["command -pv is a lookup", "command -pv claude"],
  ["command -Vp is a lookup", "command -Vp codex"],
  ["env -iS splits a string", "env -iS 'claude -p'"],
  ["npx -yc runs a string", "npx -yc 'claude x'"],
  ["an agent after the list's first command", "true; claude"],
  ["an agent after the expanded list's first line", "true\r\nclaude --model opus"],
]) {
  check(`classify through a prefix: ${name} names none`, classifyAiCommand(command) === null, String(classifyAiCommand(command)));
}
check("prefixes: an npx Claude prompt starts work, an npx Codex exec is one-shot",
  aiCommandStartsWork("npx -y @anthropic-ai/claude-code fix the tests", "claude") &&
    isOneShotAgentCommand("env FOO=1 npx @openai/codex exec do-it", "codex") &&
    !aiCommandStartsWork("command -v claude", "claude"));
check("lists: the commands after an agent are not its arguments; a quoted operator is",
  !aiCommandStartsWork("claude; echo done", "claude") &&
    !aiCommandStartsWork("claude --model opus\r\nmake test", "claude") &&
    !aiCommandStartsWork("claude && make", "claude") &&
    !aiCommandStartsWork("claude | tee log", "claude") &&
    aiCommandStartsWork("claude 'fix a; then b' && say done", "claude") &&
    isOneShotAgentCommand("codex exec hi; echo ok", "codex") &&
    !isOneShotAgentCommand("codex; codex exec hi", "codex"));
check("lists: a backslash-newline (CR LF through the pty) continues the line",
  aiCommandStartsWork("claude --model opus \\\r\n  'fix it'", "claude") &&
    isOneShotAgentCommand("claude \\\r\n  -p hi", "claude") &&
    isOneShotAgentCommand("codex \\\r\n  exec hi", "codex") &&
    classifyAiCommand("env FOO=1 \\\r\n  claude") === "claude");

// The shell's command markers (phase 3 increment 3.24): preexec2 carries the
// line as typed, cmd3 (shells rendered since) the same line with aliases
// expanded, under the same token. A shell reduces them the way
// agent-activity.js handleTerminalMarker and agent-recovery.js do.
const shellKinds = (markers) => {
  const kinds = [];
  let preexec = null;
  for (const marker of markers) {
    const parsed = parseShellCommandMarker(marker);
    if (parsed?.type === "preexec") {
      preexec = { invocationToken: parsed.invocationToken, kind: classifyAiCommand(parsed.command) };
      kinds.push(preexec.kind);
    } else if (parsed?.type === "cmd3") {
      const kind = cmd3AgentKind(preexec, parsed);
      preexec = null;
      if (kind) kinds[kinds.length - 1] = kind;
    }
  }
  return kinds;
};
check("markers: preexec2, preexec and cmd3 parse; a token-less cmd3 does not",
  JSON.stringify(parseShellCommandMarker("preexec2;rv_a-1;cc 'x;y'")) ===
    JSON.stringify({ type: "preexec", invocationToken: "rv_a-1", command: "cc 'x;y'" }) &&
    JSON.stringify(parseShellCommandMarker("preexec;claude a;b")) ===
      JSON.stringify({ type: "preexec", invocationToken: null, command: "claude a;b" }) &&
    JSON.stringify(parseShellCommandMarker("cmd3;rv_a-1;claude --model opus 'x;y'")) ===
      JSON.stringify({ type: "cmd3", invocationToken: "rv_a-1", command: "claude --model opus 'x;y'" }) &&
    parseShellCommandMarker("cmd3;claude") === null && parseShellCommandMarker("precmd;0") === null);
check("markers: an old server's parser ignores cmd3 (it starts with neither preexec2; nor preexec;)",
  !"cmd3;rv_a-1;claude".startsWith("preexec2;") && !"cmd3;rv_a-1;claude".startsWith("preexec;"));
check("markers: an old shell (preexec2 only) is detected as today: the typed agent yes, an alias no",
  JSON.stringify(shellKinds(["preexec2;rv_a-1;claude fix it", "preexec2;rv_a-2;cc fix it", "preexec;codex exec x"])) ===
    JSON.stringify(["claude", null, "codex"]));
check("markers: a new shell (both markers) detects the agent an alias expands to",
  JSON.stringify(shellKinds(["preexec2;rv_a-1;cc fix it", "cmd3;rv_a-1;claude --model opus fix it",
    "preexec2;rv_a-2;cx", "cmd3;rv_a-2;env FOO=1 npx -y @openai/codex",
    "preexec2;rv_a-3;ls", "cmd3;rv_a-3;ls -G"])) === JSON.stringify(["claude", "codex", null]) &&
    aiCommandStartsWork("claude --model opus fix it", "claude"));
check("markers: the typed agent stays authoritative (an alias of claude to a wrapper keeps it)",
  JSON.stringify(shellKinds(["preexec2;rv_a-1;claude x", "cmd3;rv_a-1;my-claude-wrapper x"])) === JSON.stringify(["claude"]));
check("markers: a cmd3 with a mismatched or missing token is ignored",
  JSON.stringify(shellKinds(["preexec2;rv_a-1;cc x", "cmd3;rv_b-9;claude x"])) === JSON.stringify([null]) &&
    JSON.stringify(shellKinds(["preexec;cc x", "cmd3;rv_a-1;claude x"])) === JSON.stringify([null]) &&
    cmd3AgentKind(null, { invocationToken: "rv_a-1", command: "claude" }) === null &&
    JSON.stringify(shellKinds(["preexec2;rv_a-1;cc x", "cmd3;rv_a-1;claude x", "cmd3;rv_a-1;codex x"])) === JSON.stringify(["claude"]));

check("classify ignores other agent binaries", classifyAiCommand("distnoted agent") === null);
check("classify ignores worker-sea", classifyAiCommand("cursor-agent-worker-sea --pool x") === null);
check(
  "executable kind maps aliases",
  agentKindFromExecutable("agent") === "cursor" &&
    agentKindFromExecutable("cursor-agent") === "cursor" &&
    agentKindFromExecutable("/tmp/claude") === "claude",
);

// --- WAITING: must match (genuine interactive prompt) ---
const WAIT_MATCH = [
  ["yes/no menu", "Do you want to proceed?"],
  ["(y/n)", "Overwrite file? (y/n)"],
  ["numbered allow menu", "❯ 1. Yes\n  2. No"],
  ["waiting for your input", "Waiting for your input"],
];
for (const [name, sample] of WAIT_MATCH) {
  check(`waiting matches: ${name}`, isAgentWaitingOutput(sample) === true);
}

// --- WAITING: must NOT match (prose / the workflow-wait is BUSY not user-wait) ---
const WAIT_NOMATCH = [
  ["prose with 'allow'", "This change will allow the parser to handle nested tags."],
  ["workflow-wait is busy, not user-waiting", "Waiting for 1 dynamic workflow to finish"],
  ["plain sentence", "I reviewed the file and it looks correct."],
];
for (const [name, sample] of WAIT_NOMATCH) {
  check(`waiting does NOT match: ${name}`, isAgentWaitingOutput(sample) === false);
}

// --- FINAL MESSAGE: Stop means waiting when the agent explicitly asks --------
// Stop hooks carry the final response as `last_assistant_message`. This catches
// plain-text decisions/unblocks that have no interactive TUI menu, while keeping
// ordinary completed summaries (and optional "anything else" footers) done.
const MESSAGE_REQUESTS_INPUT = [
  [
    "live auth-block incident",
    "Still blocked on you: the cloud CLI login needs browser interaction. Confirm and I'll start implementing.",
  ],
  [
    "live sequencing choice",
    "If you'd rather I sequence behind Robin, say so now and I'll build the frontend first.",
  ],
  ["plan confirmation", "The plan is ready.\n\nPlease confirm you want me to implement it."],
  ["direct decision question", "Apply this fix?"],
  ["which-option question", "Which option should I use?"],
  ["explicit user dependency", "I'm blocked on you for the production login."],
  ["missing attachment", "Please attach the missing image again."],
  ["paused for approval", "I'm pausing here for your approval before implementing."],
  [
    "present-tense holding on the user's call",
    "No further action needed from me here; I'm holding on your call for the two open items.",
  ],
  ["direct can-you request", "Can you please authorize the Notion connection?"],
  ["polite let-me-know request", "Please let me know which option you prefer."],
  ["direct tell-me request", "Can you tell me which option you prefer?"],
  ["dependency after a lead-in", "Before I can continue, I need your approval."],
  ["specific follow-up decision", "Implemented and verified. Would you like me to open the PR?"],
  [
    "long final keeps an unblock at the head",
    `I'm blocked on cloud auth. Please run the browser login so I can continue.\n\n${"Detailed timing analysis and evidence. ".repeat(70)}`,
  ],
];
for (const [name, sample] of MESSAGE_REQUESTS_INPUT) {
  check(`final message requests input: ${name}`, agentMessageRequestsInput(sample) === true);
}

const MESSAGE_DOES_NOT_REQUEST_INPUT = [
  ["completed summary", "Implemented the change and all focused validation passed."],
  [
    "optional follow-up footer",
    "Implemented the change and all focused validation passed. Let me know if you'd like anything else.",
  ],
  [
    "polite optional follow-up footer",
    "Implemented and verified. Please let me know if you'd like anything else.",
  ],
  [
    "polite optional tell-me footer",
    "Implemented and verified. Please tell me if you'd like anything else.",
  ],
  ["optional anything-else question", "Implemented and verified. Would you like anything else?"],
  ["explicit no-action ending", "The old flow asked for confirmation. No further action from you is required."],
  ["describes confirmation UI", "The dialog now asks users to confirm before continuing."],
  ["input is a noun modifier", "I need your input parser to handle Unicode correctly."],
  ["historic blocker", "I was blocked on your auth earlier, but it is fixed now."],
  ["non-user blocker", "Deployment is blocked by Vercel; no action is available yet."],
  ["reply capability prose", "Implemented the command. Users can reply with the ID now."],
  ["response assertion prose", "The endpoint should respond with 400 for invalid input."],
  ["reply header", "Reply-To: support@example.com\n\nThe routing checks pass."],
  [
    "completed review advice",
    "Residual risk: Confirm the signed-URL TTL before deploy.\n\nBottom line: approved.",
  ],
  ["log inference prose", "The logs will tell me whether it passed. I'll keep working."],
  ["historic paused state", "The workflow paused for your approval earlier; it now resumes automatically."],
  ["historic holding state", "I was holding on your call earlier, but the work is complete now."],
  ["question followed by completion", "Why did this happen?\n\nThe race is fixed and the regression test passes."],
  [
    "decision question followed by completion in the same paragraph",
    "Which option should I use?\nThe implementation chose A and all tests pass.",
  ],
  [
    "question only inside code",
    "The regression is covered:\n\n```js\nexpect(label).toBe('Apply this fix?');\n```\n\nAll tests pass.",
  ],
  [
    "request wording inside a multi-backtick code span",
    "The expected output is:\n\n``Please confirm your choice.``\n\nAll tests pass.",
  ],
  [
    "request wording only in a quote",
    "The completed email template now reads:\n\n> Please provide the missing order number.\n\nRendering tests pass.",
  ],
  [
    "request wording inside a nested fence",
    "The paste-ready template is:\n\n````markdown\nPlease confirm the ticket id.\n```text\nnested sample\n```\n````\n\nRendering tests pass.",
  ],
  [
    "info-like fence line inside a code block",
    "The parser fixture is:\n\n```markdown\n```text\nPlease confirm the ticket id.\n```\n\nRendering tests pass.",
  ],
];
for (const [name, sample] of MESSAGE_DOES_NOT_REQUEST_INPUT) {
  check(
    `final message does NOT request input: ${name}`,
    agentMessageRequestsInput(sample) === false,
  );
}

for (const [name, sample] of [
  ["exact child-wait close", "Waiting for 2 background agents to finish."],
  ["first-person remaining child close", "I'm waiting on the remaining agent to report back."],
  [
    "live Claude async-worker close",
    "The research worker is running in the background. I'll notify you when it's done.",
  ],
]) {
  check(
    `final message indicates background work: ${name}`,
    agentMessageIndicatesBackgroundWork(sample) === true,
  );
}
for (const [name, sample] of [
  ["historic child wait", "I waited for 2 background agents to finish, and the implementation is complete."],
  [
    "background phrase in code",
    "The fixture is:\n```text\nWaiting for 2 background agents to finish.\n```\nAll tests pass.",
  ],
  ["ordinary completion", "Implemented the change and all focused validation passed."],
]) {
  check(
    `final message does NOT indicate background work: ${name}`,
    agentMessageIndicatesBackgroundWork(sample) === false,
  );
}

// --- CLAUDE STOP: stale background-task evidence ---------------------------
// Only an exact task id with a transcript-terminal lifecycle record can
// disprove a Stop payload's running/pending task. Missing/mixed/malformed tasks
// remain unresolved (the server therefore preserves its running hold).
{
  const sessionId = "12345678-1234-4234-8234-123456789abc";
  const terminalXml = (
    id,
    status,
    operation = "enqueue",
    providerBlocks = "",
  ) => ({
    type: "queue-operation",
    operation,
    sessionId,
    content:
      `<task-notification><task-id>${id}</task-id>` +
      `<tool-use-id>toolu_${id}</tool-use-id>` +
      `<output-file>/tmp/claude/${sessionId}/tasks/${id}.output</output-file>` +
      `<status>${status}</status>` +
      `<summary>${id} ${status}</summary>${providerBlocks}` +
      `</task-notification>`,
  });
  const launched = (toolUseResult, timestamp = undefined) => ({
    type: "user",
    sessionId,
    toolUseResult,
    ...(timestamp ? { timestamp } : {}),
  });
  const incident = claudeBackgroundTaskEvidence(
    [
      { id: "bgtask001", status: "running" },
      { id: "bgtask002", status: "pending" },
    ],
    [
      terminalXml("bgtask001", "completed"),
      terminalXml("bgtask002", "failed", "remove"),
    ],
    sessionId,
  );
  check(
    "Claude stale-task proof accepts exact completed enqueue + failed remove records",
    incident.allDisproved === true &&
      incident.disprovedTaskIds.join(",") === "bgtask001,bgtask002",
    JSON.stringify(incident),
  );

  const orphan = claudeBackgroundTaskEvidence(
    [{ id: "bgtask003", status: "running" }],
    [launched({ backgroundTaskId: "different-task" })],
    sessionId,
    { launchEvidenceComplete: true },
  );
  check(
    "Claude task absent from complete launch evidence is orphan metadata",
    orphan.allStale === true &&
      orphan.orphanTaskIds[0] === "bgtask003" &&
      orphan.unresolvedTaskIds.length === 0,
    JSON.stringify(orphan),
  );

  const unknownCoverage = claudeBackgroundTaskEvidence(
    [{ id: "bgtask003", status: "running" }],
    [],
    sessionId,
  );
  check(
    "Claude task absence without complete launch evidence remains fail-closed",
    unknownCoverage.allStale === false &&
      unknownCoverage.orphanTaskIds.length === 0 &&
      unknownCoverage.unresolvedTaskIds[0] === "bgtask003",
    JSON.stringify(unknownCoverage),
  );

  const bashLaunch = claudeBackgroundTaskEvidence(
    [{ id: "bash-live", status: "running" }],
    [launched({ backgroundTaskId: "bash-live" })],
    sessionId,
    { launchEvidenceComplete: true },
  );
  check(
    "Claude canonical Bash background launch remains live",
    bashLaunch.allStale === false &&
      bashLaunch.launchProvenTaskIds[0] === "bash-live" &&
      bashLaunch.unresolvedTaskIds[0] === "bash-live",
    JSON.stringify(bashLaunch),
  );

  const workflowLaunch = claudeBackgroundTaskEvidence(
    [{ id: "workflow-live", status: "pending" }],
    [launched({ status: "async_launched", taskId: "workflow-live" })],
    sessionId,
    { launchEvidenceComplete: true },
  );
  check(
    "Claude canonical Workflow async launch remains live",
    workflowLaunch.allStale === false &&
      workflowLaunch.launchProvenTaskIds[0] === "workflow-live" &&
      workflowLaunch.unresolvedTaskIds[0] === "workflow-live",
    JSON.stringify(workflowLaunch),
  );

  const asyncAgentLaunch = claudeBackgroundTaskEvidence(
    [{ id: "agent-live", status: "running" }],
    [launched({ status: "async_launched", agentId: "agent-live" })],
    sessionId,
    { launchEvidenceComplete: true },
  );
  check(
    "Claude canonical async agent launch remains live",
    asyncAgentLaunch.launchProvenTaskIds[0] === "agent-live" &&
      asyncAgentLaunch.unresolvedTaskIds[0] === "agent-live",
    JSON.stringify(asyncAgentLaunch),
  );

  const mixedOrphanAndLive = claudeBackgroundTaskEvidence(
    [
      { id: "orphan", status: "running" },
      { id: "workflow-live", status: "pending" },
    ],
    [launched({ status: "async_launched", taskId: "workflow-live" })],
    sessionId,
    { launchEvidenceComplete: true },
  );
  check(
    "Claude mixed orphan and launch-proven task remains live",
    mixedOrphanAndLive.allStale === false &&
      mixedOrphanAndLive.orphanTaskIds[0] === "orphan" &&
      mixedOrphanAndLive.unresolvedTaskIds[0] === "workflow-live",
    JSON.stringify(mixedOrphanAndLive),
  );

  const providerStartedAt = Date.parse("2026-08-20T03:00:00.000Z");
  const priorEpochLaunch = claudeBackgroundTaskEvidence(
    [{ id: "prior-epoch", status: "running" }],
    [
      launched(
        { backgroundTaskId: "prior-epoch" },
        "2026-08-20T02:59:00.000Z",
      ),
    ],
    sessionId,
    {
      launchEvidenceComplete: true,
      launchEvidenceSinceMs: providerStartedAt,
    },
  );
  check(
    "Claude launch from a prior provider epoch is orphan metadata",
    priorEpochLaunch.allStale === true &&
      priorEpochLaunch.orphanTaskIds[0] === "prior-epoch" &&
      priorEpochLaunch.priorEpochLaunchTaskIds[0] === "prior-epoch",
    JSON.stringify(priorEpochLaunch),
  );

  const delayedRegistrationLaunch = claudeBackgroundTaskEvidence(
    [{ id: "registration-lag", status: "running" }],
    [
      launched(
        { backgroundTaskId: "registration-lag" },
        "2026-08-20T03:01:00.000Z",
      ),
    ],
    sessionId,
    {
      launchEvidenceComplete: true,
      // The OS process birth owns this cutoff. Claude's PID-map `startedAt`
      // can lag registration by minutes and must not be substituted here.
      launchEvidenceSinceMs: providerStartedAt,
    },
  );
  check(
    "Claude launch after OS birth remains live despite delayed PID registration",
    delayedRegistrationLaunch.launchProvenTaskIds[0] === "registration-lag" &&
      delayedRegistrationLaunch.unresolvedTaskIds[0] === "registration-lag",
    JSON.stringify(delayedRegistrationLaunch),
  );

  const unscopedLaunch = claudeBackgroundTaskEvidence(
    [{ id: "timestamp-unknown", status: "running" }],
    [launched({ backgroundTaskId: "timestamp-unknown" })],
    sessionId,
    {
      launchEvidenceComplete: true,
      launchEvidenceSinceMs: providerStartedAt,
    },
  );
  check(
    "Claude launch without a timestamp remains fail-closed under epoch scoping",
    unscopedLaunch.allStale === false &&
      unscopedLaunch.unscopedLaunchTaskIds[0] === "timestamp-unknown" &&
      unscopedLaunch.unresolvedTaskIds[0] === "timestamp-unknown",
    JSON.stringify(unscopedLaunch),
  );

  check(
    "full Claude transcript prefix covers the provider epoch",
    claudeTranscriptCoversProviderEpoch(
      {
        records: [],
        startOffset: 0,
        endOffset: 0,
        completeBytes: 0,
        truncatedPrefix: false,
        truncatedRecord: false,
        malformedRecordCount: 0,
      },
    ) === true,
  );
  check(
    "truncated Claude transcript never proves epoch coverage from replayed timestamps",
    claudeTranscriptCoversProviderEpoch(
      {
        records: [{ timestamp: "2026-08-20T02:59:59.000Z" }],
        startOffset: 4096,
        endOffset: 8192,
        completeBytes: 8192,
        truncatedPrefix: true,
        truncatedRecord: false,
        malformedRecordCount: 0,
      },
    ) === false &&
      claudeTranscriptCoversProviderEpoch(
        {
          records: [{ timestamp: "2026-08-20T03:00:01.000Z" }],
          startOffset: 4096,
          endOffset: 8192,
          completeBytes: 8192,
          truncatedPrefix: true,
          truncatedRecord: false,
          malformedRecordCount: 0,
        },
      ) === false,
  );
  check(
    "partial or malformed Claude transcript fences never prove absence",
    claudeTranscriptCoversProviderEpoch(
      {
        records: [],
        startOffset: 0,
        endOffset: 10,
        completeBytes: 5,
        truncatedPrefix: false,
        truncatedRecord: true,
        malformedRecordCount: 1,
      },
    ) === false &&
      claudeTranscriptCoversProviderEpoch(
        {
          records: [],
          startOffset: 0,
          endOffset: 10,
          completeBytes: 10,
          truncatedPrefix: false,
          truncatedRecord: false,
          malformedRecordCount: 1,
        },
      ) === false,
  );

  const workflowWithResult = claudeBackgroundTaskEvidence(
    [{ id: "bgtask001", status: "running" }],
    [
      terminalXml(
        "bgtask001",
        "completed",
        "enqueue",
        "<result>Implemented ENG-186.</result>" +
          "<diagnostics>All focused probes pass.</diagnostics>" +
          '<usage>{"tokens":1234}</usage>',
      ),
    ],
    sessionId,
  );
  check(
    "Claude completed Workflow envelope accepts canonical result/diagnostics/usage blocks",
    workflowWithResult.allDisproved === true &&
      workflowWithResult.disprovedTaskIds[0] === "bgtask001",
    JSON.stringify(workflowWithResult),
  );

  const prefixCollision = claudeBackgroundTaskEvidence(
    [{ id: "task-10", status: "running" }],
    [terminalXml("task-1", "completed")],
    sessionId,
  );
  check(
    "Claude stale-task proof requires an exact id (prefix is unresolved)",
    prefixCollision.allDisproved === false &&
      prefixCollision.unresolvedTaskIds[0] === "task-10",
    JSON.stringify(prefixCollision),
  );

  const mixed = claudeBackgroundTaskEvidence(
    [
      { id: "old", status: "running" },
      { id: "live", status: "pending" },
      { status: "running" },
    ],
    [terminalXml("old", "completed"), terminalXml("live", "running")],
    sessionId,
  );
  check(
    "Claude mixed/unidentified task list remains fail-closed",
    mixed.allDisproved === false &&
      mixed.unresolvedTaskIds[0] === "live" &&
      mixed.malformedTaskCount === 1,
    JSON.stringify(mixed),
  );

  const structured = claudeBackgroundTaskEvidence(
    [{ id: "structured", status: "running" }],
    [
      {
        type: "system",
        subtype: "task_updated",
        sessionId,
        task_id: "structured",
        patch: { status: "cancelled" },
      },
    ],
    sessionId,
  );
  check(
    "Claude structured terminal task update is exact positive evidence",
    structured.allDisproved === true,
    JSON.stringify(structured),
  );

  const pasted = claudeBackgroundTaskEvidence(
    [{ id: "pasted", status: "running" }],
    [
      {
        type: "queue-operation",
        operation: "enqueue",
        sessionId,
        content:
          "Please inspect this pasted fixture: " +
          "<task-notification><task-id>pasted</task-id>" +
          "<tool-use-id>toolu_pasted</tool-use-id>" +
          `<output-file>/tmp/claude/${sessionId}/tasks/pasted.output</output-file>` +
          "<status>completed</status><summary>not lifecycle</summary>" +
          "</task-notification>",
      },
    ],
    sessionId,
  );
  check(
    "Claude queued/pasted task-notification text is not lifecycle evidence",
    pasted.allDisproved === false &&
      pasted.unresolvedTaskIds[0] === "pasted",
    JSON.stringify(pasted),
  );

  const foreignSession = claudeBackgroundTaskEvidence(
    [{ id: "foreign", status: "pending" }],
    [terminalXml("foreign", "completed")].map((record) => ({
      ...record,
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    })),
    sessionId,
  );
  check(
    "Claude terminal task evidence must belong to the exact session",
    foreignSession.allDisproved === false &&
      foreignSession.unresolvedTaskIds[0] === "foreign",
    JSON.stringify(foreignSession),
  );
}

// --- classifyAgentFooter: the screen-FOOTER classifier (robust path) --------
// Drives activity from the live mirror's bottom rows instead of raw chunks.
// busy:
for (const [name, t] of [
  ["claude thinking spinner", "✻ Thinking… (12s)"],
  ["claude subagent status", "✻ 3/4 agents done · 1h 5m 10 · ↓ 215.5k tokens"],
  ["codex working", "• Working (24s · esc to interrupt)"],
  ["subagent status, spinner between frames", "5/6 agents done · 44m 0"],
]) {
  check(`footer busy: ${name}`, classifyAgentFooter(t) === "busy");
}
check(
  "footer background: Claude parked on agents → background hold",
  classifyAgentFooter("✻ Waiting for 2 background agents to finish") === "background",
);
// idle (incl. the completion transient — spinner present but turn is OVER):
for (const [name, t] of [
  ["claude completion transient", "✻ Worked for 13m 23s"],
  ["codex completion", "─ Worked for 11m 25s ─────────"],
  ["claude idle input box", "new task? · /clear to save 648.4k tokens"],
  ["bypass-permissions box", "⏵⏵ bypass permissions on (shift+tab to cycle)"],
  ["codex idle status", "gpt-5.5 xhigh fast · Context 68% left"],
  ["Cursor idle composer after a turn", "Add a follow-up\nComposer 2.5 Fast"],
  ["Cursor fresh-launch composer", "Plan, search, build anything\nComposer 2.5 Fast"],
]) {
  check(`footer idle: ${name}`, classifyAgentFooter(t) === "idle");
}
// waiting (a real interactive prompt):
for (const [name, t] of [
  ["numbered decision menu", "❯ 1. Yes\n  2. No"],
  ["proceed y/n", "Do you want to proceed? (y/n)"],
  ["select menu hint", "Enter to select · ↑/↓ to navigate · Esc to cancel"],
]) {
  check(`footer waiting: ${name}`, classifyAgentFooter(t) === "waiting");
}
// unknown / NOT busy — the prose-collision guard (footer-scoped + spinner-gated):
for (const [name, t] of [
  ["narrated 'agents done' WITHOUT spinner or elapsed", "I noted 3/4 agents done in the summary"],
  ["narrated 'agents running'", "the agents running in parallel finished cleanly"],
  ["plain tool output", "Compiled successfully in 2.3s; 0 errors, 0 warnings."],
  ["empty footer", "   \n  "],
]) {
  check(
    `footer not-busy: ${name}`,
    !["busy", "background"].includes(classifyAgentFooter(t)),
  );
}

// ROW-POSITIONAL busy-vs-completed (the 2026-07-01 fix): the completed
// transient vetoes busy only AT/BELOW the last busy row — the live status line
// is the bottom-most status row. The previous turn's "✻ Brewed for 1m 54s"
// lingers ABOVE the new turn's spinner for its whole thinking phase (nothing
// scrolls), and the old anywhere-in-footer veto read every such turn as idle.
{
  const staleAboveLive =
    "✻ Brewed for 1m 54s\n> fix the flaky test\n✻ Brewing… (esc to interrupt · 5s)\n❯\n⏵⏵ bypass permissions on (shift+tab to cycle)";
  check(
    "footer busy: stale completion ABOVE a live busy line → busy",
    classifyAgentFooter(staleAboveLive) === "busy",
  );
  const liveCompletionBelow =
    "the turn earlier printed esc to interrupt in prose\n✻ Worked for 3m 10s\n❯\n⏵⏵ bypass permissions on";
  check(
    "footer idle: completion BELOW stale busy text → idle",
    classifyAgentFooter(liveCompletionBelow) === "idle",
  );
  check(
    "footer idle: completion + subagent count on the SAME line → idle",
    classifyAgentFooter("✻ Worked for 35m · 6/6 agents done") === "idle",
  );
  // The pinned-workspace incident footer verbatim (resume repaint): idle.
  const resumedRepaint =
    "If I had to rank: 1 and 4 are the ones that decide whether the program works\n✻ Brewed for 1m 54s\n❯\nOpus 4.8 (1M) · xhigh · ▓▓▓ 93% left · 📁 APP\n⏵⏵ bypass permissions on (shift+tab to cycle)";
  check(
    "footer idle: resumed-conversation repaint (incident footer) → idle",
    classifyAgentFooter(resumedRepaint) === "idle",
  );
}

// USER-ABORT transients (verbatim live shapes). No Stop/notify hook fires on an
// interrupt, so the screen transient is the only "the run ended" signal — the
// server settles a running tab to idle on it instead of letting the fallback
// timer fabricate a "finished".
{
  check(
    "footer interrupted: claude Esc transient",
    classifyAgentFooter("⎿  Interrupted · What should Claude do instead?\n❯\n⏵⏵ bypass permissions on (shift+tab to cycle)") ===
      "interrupted",
  );
  check(
    "footer interrupted: codex ctrl-c transient",
    classifyAgentFooter("■ Conversation interrupted - tell the model what to do differently.") ===
      "interrupted",
  );
  check(
    "footer busy: live busy row BELOW an old interrupt transient → busy",
    classifyAgentFooter("⎿  Interrupted · What should Claude do instead?\n> keep going\n✻ Brewing… (esc to interrupt · 3s)") ===
      "busy",
  );
  check(
    "footer waiting: prompt BELOW an old interrupt transient → waiting",
    classifyAgentFooter("⎿  Interrupted · What should Claude do instead?\nDo you want to proceed? (y/n)") ===
      "waiting",
  );
}

// The '·' (U+00B7) spinner frame — Claude cycles it between star glyphs (~1/6
// of live paints); it must count as a spinner at LINE START only, never as the
// mid-row separator in the idle status bar.
{
  check(
    "footer busy: '·' spinner frame + gerund → busy",
    classifyAgentFooter("· Nucleating… (2s · ↓ 1.1k tokens)") === "busy",
  );
  check(
    "footer idle: mid-row '·' separators are not a spinner",
    classifyAgentFooter("Opus 4.8 (1M) · xhigh · ▓▓▓ 93% left · 📁 APP\n⏵⏵ bypass permissions on (shift+tab to cycle)") ===
      "idle",
  );
  check(
    "footer idle: leftover Cursor Working ABOVE Add a follow-up → idle",
    classifyAgentFooter(
      "short answer\n• Working (1s · esc to interrupt)\nAdd a follow-up\nComposer 2.5 Fast",
    ) === "idle",
  );
  check(
    "footer busy: Cursor follow-up placeholder WITH ctrl+c on the same line → busy",
    classifyAgentFooter("Add a follow-up                  ctrl+c to stop\nComposer 2.5 Fast") ===
      "busy",
  );
}

// --- agentFooterHasInputChrome: the prompt-dismissed exit's evidence ---------
// (2026-10-05 stuck waiting-for-input incident.) POSITIVE proof Claude's own
// input box is back: the box's structure (rule, "❯" row, closing rule) with
// idle chrome BELOW its closing rule, no prompt / pending-dialog row in the
// footer window, and no deferred-dialog row just above the box. Stricter than
// classifyAgentFooter's "idle": Codex/Cursor footers and prose never pass.
{
  const rule = "─".repeat(60);
  const chrome =
    "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 86% left · 📁 report-viewer\n" +
    "  ⏵⏵ bypass permissions on · 2 shells, 1 monitor · ← for agents";
  const box = `${"─".repeat(48)} ultracode ─\n❯ after wave 2 lands, do the lazy seeding one too\n${rule}\n${chrome}`;
  const dialog =
    ' Bash command · from the "wave2-minor-fixes" workflow\n' +
    " ⚠ Claude Code will automatically deny this request in 1:54, to avoid blocking progress on an unattended session\n" +
    " Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend";
  const filler = (n, text = "  and one more follow-up,") => Array.from({ length: n }, () => text).join("\n");
  for (const [name, t, opts] of [
    ["Claude's input box (labelled rule, ❯ row, rule, status + mode lines)", box],
    // eslint-disable-next-line no-irregular-whitespace -- the bare input row ends in a no-break space, verbatim
    ["empty input box (bare ❯ + nbsp)", `${rule}\n❯ \n${rule}\n${chrome}`],
    ["input box with the dialog's stale last row lingering below it", `${box}\n\n Esc to cancel · Tab to amend`],
    ["an echoed history prompt above the real box", `❯ continue\n⏺ Done.\n${box}`],
    // A restored long draft: the "❯" row sits above the footer window, the
    // closing rule and the chrome inside it.
    ["box opening above the footer window (tall draft)", `${rule}\n❯ a long draft,\n${filler(12)}\n${rule}\n${chrome}`, { footerRows: 12 }],
    // The vetoes read only the footer window: a quoted dialog far up in
    // history is not a pending prompt.
    ["prompt words far above the footer window", `⏺ It asked "Do you want to proceed?"\n ❯ 1. Yes\n${filler(14, "⏺ history")}\n${box}`, { footerRows: 12 }],
  ]) {
    check(`input chrome: ${name}`, agentFooterHasInputChrome(t, opts) === true);
  }
  for (const [name, t, opts] of [
    ["the permission dialog", dialog],
    ["dialog painted over the old input box (prompt row wins)", `${box}\n${dialog}`],
    ["'Tab to amend' sub-state (question row + inline input)", " Do you want to proceed?\n ❯ 1. Yes, tell Claude what to do next\n   2. No\n\n Esc to cancel"],
    ["bare completion transient (classifies idle)", "✻ Worked for 3s"],
    ["claude idle hint row alone (no box)", "new task? · /clear to save 648.4k tokens"],
    ["Codex composer + status row (no box)", "› Ask Codex to do anything\n\n  gpt-5.5 xhigh fast · Context 68% left"],
    ["Cursor composer + Tip row (no box)", "→ Add a follow-up\n  Composer 2.5 Fast · Tip: shift+tab for Plan Mode"],
    ["prose naming the chrome words (history mid-redraw)", "⏺ I'll switch to plan mode, then accept edits — bypass permissions stays on.\n❯ next\n  Context 86% left · ? for shortcuts"],
    ["ctrl+o transcript view while a dialog is pending", "  dialog waiting · Showing detailed transcript · ctrl+o to toggle · ↑↓ scroll · v to open in editor · ? for shortcuts"],
    ["typing-deferred dialog above the input box", `  Waiting for permission…\n${box}`],
    ["draft-deferred question above the input box", `  Claude has a question for you — it shows once you send or clear what you're typing.\n${box}`],
    // Outside the footer window, but directly above the box's opening rule.
    ["typing-deferred row above a tall draft's box", `  Waiting for permission…\n${rule}\n❯ a long draft,\n${filler(12)}\n${rule}\n${chrome}`, { footerRows: 12 }],
    // Inside the footer window, but further above the box than the lookback.
    ["'⎿ Waiting for permission…' under the tool use, rows above the box", `⏺ Bash(npm test)\n  ⎿  Waiting for permission…\n${filler(5, "")}\n${box}`],
    ["a ruled echo with no chrome under its closing rule", `  Context 86% left · ? for shortcuts\n${rule}\n❯ continue\n${rule}\n⏺ Picking up where we left off.`],
    ["an unclosed box (no closing rule)", `  Context 86% left · ? for shortcuts\n${rule}\n❯ continue\n⏺ Picking up where we left off.`],
    ["a ❯ row with no rule directly above it", `⏺ Earlier.\n❯ continue\n⏺ ok\n${rule}\n${chrome}`],
    ["empty", ""],
  ]) {
    check(`NO input chrome: ${name}`, agentFooterHasInputChrome(t, opts) === false);
  }
  check(
    "classify vs chrome: the bare transient, the transcript view and a Codex status row are 'idle' yet not chrome",
    classifyAgentFooter("✻ Worked for 3s") === "idle" &&
      classifyAgentFooter("  dialog waiting · Showing detailed transcript · ? for shortcuts") === "idle" &&
      classifyAgentFooter("  gpt-5.5 xhigh fast · Context 68% left") === "idle",
  );
  check(
    "pending-dialog markers: transcript view, 'Waiting for permission…', a deferred question yes; dialog residue and prose no",
    agentFooterShowsPendingDialog("dialog waiting · Showing detailed transcript") &&
      agentFooterShowsPendingDialog("  Waiting for permission…") &&
      agentFooterShowsPendingDialog("  ⎿  Waiting for permission…") &&
      agentFooterShowsPendingDialog("  Claude has a suggestion for you — it shows once you send or clear what you're typing.") &&
      !agentFooterShowsPendingDialog(" Esc to cancel · Tab to amend") &&
      !agentFooterShowsPendingDialog("⏺ The hook keeps waiting for permission to land.") &&
      !agentFooterShowsPendingDialog(box),
  );
}

// --- The footer window skips blank rows (2026-10-13 `ci` workspace) ----------
// Claude 2.1.288 draws fullscreen with the input box pinned to the bottom, so a
// short conversation leaves a blank gap above the box. The parked root's
// "✻ Waiting for 1 dynamic workflow to finish" sat 50 rows above the box: the
// bottom 12 rows read "idle" for the workflow's whole run, and a restart's
// running->idle downgrade was never re-promoted.
{
  const rule = "─".repeat(120);
  const pill = "  ◯ atlas-lessons-brainstorm  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱  10/12 · 41m15s · ↓ 2.3m tokens";
  const chrome = [
    "  Opus 5.5 (1M context) (1M) · xhigh · ▓▓▓▓▓▓▓▓░░ 89% left · 📁 APP",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
  ];
  const box = [rule, "❯ ", rule, ...chrome, "", pill];
  const ciScreen = [
    "⏺ Workflow(Map lessons from the article onto our CI/CD, adversarially check each idea)",
    "  ⎿  Running in background · /workflows to monitor and save · medium size (/config)",
    "",
    "  I'll post the ranked list once it finishes.",
    "",
    "✻ Waiting for 1 dynamic workflow to finish",
    ...Array(50).fill(""),
    ...box,
  ];
  check(
    "footer window: the bottom 12 RAW rows of the ci screen read idle (the bug)",
    classifyAgentFooter(ciScreen.slice(-12).join("\n")) === "idle",
  );
  check(
    "footer window: its bottom 12 NON-BLANK rows reach the parked root's row → busy",
    classifyAgentFooter(agentFooterLines(ciScreen, 12).join("\n")) === "busy",
  );
  check(
    "footer window: order kept, whitespace-only rows skipped, at most N rows",
    JSON.stringify(agentFooterLines(["a", "", "b", "   ", "c", "d"], 3)) === JSON.stringify(["b", "c", "d"]) &&
      JSON.stringify(agentFooterLines("a\n\nb", 12)) === JSON.stringify(["a", "b"]) &&
      JSON.stringify(agentFooterLines(["a", "", "b"])) === JSON.stringify(["a", "b"]) &&
      agentFooterLines([], 12).length === 0,
  );
  check(
    "footer window: the same turn finished ('✻ Worked for' below the waiting row) → idle",
    classifyAgentFooter(
      agentFooterLines(
        [...ciScreen.slice(0, 6), "", "⏺ Here is the ranked list.", "", "✻ Worked for 2m 10s", ...Array(40).fill(""), ...box],
        12,
      ).join("\n"),
    ) === "idle",
  );
  check(
    "input chrome: a typing-deferred row across the gap still vetoes the box",
    agentFooterHasInputChrome(["⏺ Bash(npm test)", "  Waiting for permission…", ...Array(30).fill(""), ...box].join("\n"), {
      footerRows: 12,
    }) === false &&
      agentFooterHasInputChrome(["⏺ Bash(npm test)", "  ⎿  Ran 1 command", ...Array(30).fill(""), ...box].join("\n"), {
        footerRows: 12,
      }) === true,
  );

  // --- Claude's workflow rows under the input box ----------------------------
  const rows = claudeWorkflowRows(ciScreen);
  check(
    "workflow rows: the ci row parses (name, tally, elapsed, tokens, bar)",
    rows.length === 1 &&
      rows[0].name === "atlas-lessons-brainstorm" &&
      rows[0].agents === "10/12" &&
      rows[0].elapsed === "41m15s" &&
      rows[0].tokens === "↓ 2.3m tokens" &&
      rows[0].barWidth === 20 &&
      rows[0].fill === 16,
    JSON.stringify(rows),
  );
  const below = (...lines) => claudeWorkflowRows([...box.slice(0, 5), "", ...lines]);
  for (const [name, line, want] of [
    ["at birth", "  ◯ slim-doc-verify  ▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱  0/2 · 3s · ↓ 58.0k tokens", { agents: "0/2", elapsed: "3s" }],
    ["before any tokens", "  ◯ integration-flakiness-revi…  ▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱  0/16 · 0s", { elapsed: "0s", tokens: null }],
    ["past an hour", "  ◯ widget-exporter-redesign  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱  9/10 · 1h10m · ↓ 1.5m tokens", { elapsed: "1h10m" }],
    ["past a day", "  ◯ long-audit  ▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱  40/80 · 1d02h · ↓ 61.2m tokens", { elapsed: "1d02h" }],
    ["selected in the footer", "❯ ◯ reviews-addon-fix-review  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱  14/15 · 15m08s · ↓ 1.5m tokens", { name: "reviews-addon-fix-review" }],
    ["block-bar fallback", "  ◯ ci-flake-audit  ████████░░░░░░░░░░░░  4/10 · 6m02s · ↓ 801.0k tokens", { fill: 8, barWidth: 20 }],
    ["narrow pane, bar only", "  ◯ ci-flake-audit  ▰▰▰▱▱▱▱▱", { elapsed: null, agents: null, barWidth: 8 }],
    ["a large-workflow warning segment", "  ◯ big  ▰▰▱▱▱▱▱▱▱▱▱▱  12/90 · 4m10s · ↓ 3.1m tokens · ⚠ Large workflow · /workflows to stop", { agents: "12/90", tokens: "↓ 3.1m tokens" }],
  ]) {
    const got = below(line);
    check(
      `workflow row parses: ${name}`,
      got.length === 1 && Object.entries(want).every(([k, v]) => got[0][k] === v),
      JSON.stringify(got),
    );
  }
  for (const [name, lines] of [
    ["a background agent in the agents panel", ["  ⏺ main", "  ◯ general-purpose  Reading worker.py start and refresh logic     5m 6s"]],
    ["a workflow paused on the usage limit", ["  ⏸ cache-eviction-policy-doc  paused · usage limit resets at 5:20pm"]],
    ["the status line's context bar", ["  Opus 5.5 · xhigh · ▓▓▓▓▓▓▓▓░░ 89% left"]],
  ]) {
    check(`NOT a workflow row: ${name}`, below(...lines).length === 0, JSON.stringify(below(...lines)));
  }
  check(
    "workflow rows: a row quoted ABOVE the box (prose, a debugging session) never counts",
    claudeWorkflowRows([`⏺ The footer shows: ${pill.trim()}`, pill, ...box.slice(0, 5)]).length === 0,
  );
  check(
    "workflow rows: no input box on screen (a dialog replaced it) → none",
    claudeWorkflowRows(["  Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", pill]).length === 0,
  );
  {
    // claude-session-runner's account notice painted over the closing rule
    // (a replay at 136 cols): the box and its row must still be found.
    const noticed = [
      ...box.slice(0, 2),
      "report-viewer: Claude model requests now use account 3; background work continues.──────────────────────",
      ...box.slice(3, 5),
      "",
      pill,
    ];
    check(
      "workflow rows: the account notice over the closing rule still finds the box",
      claudeWorkflowRows(noticed).length === 1 && agentFooterHasInputChrome(noticed.join("\n"), { footerRows: 12 }),
      JSON.stringify(claudeWorkflowRows(noticed)),
    );
  }

  // --- Two samples: moved (live) vs frozen (finished, failed or stopped) -----
  const at = (line) => below(line);
  const live = (a, b) => claudeWorkflowRowsAdvanced(at(a), at(b));
  const ROW = (stats, bar = "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱") => `  ◯ atlas-lessons-brainstorm  ${bar}  ${stats}`;
  check("moved: the elapsed ticked", live(ROW("10/12 · 41m15s · ↓ 2.3m tokens"), ROW("10/12 · 41m16s · ↓ 2.3m tokens")));
  check("moved: the tally rose (and the total grew)", live(ROW("10/12 · 1h05m · ↓ 2.3m tokens"), ROW("11/13 · 1h05m · ↓ 2.3m tokens")));
  check("moved: the token count rose", live(ROW("10/12 · 1h05m · ↓ 2.3m tokens"), ROW("10/12 · 1h05m · ↓ 2.4m tokens")));
  check(
    "moved: the same-width bar filled",
    live(ROW("10/12 · 1h05m", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱"), ROW("10/12 · 1h05m", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱")),
  );
  check("frozen: an identical row (a finished workflow's 30s linger)", !live(ROW("12/12 · 47m29s · ↓ 2.5m tokens"), ROW("12/12 · 47m29s · ↓ 2.5m tokens")));
  check("frozen: one look proves nothing", !claudeWorkflowRowsAdvanced(null, at(ROW("10/12 · 41m15s"))) && !claudeWorkflowRowsAdvanced([], at(ROW("10/12 · 41m15s"))));
  check(
    "frozen: a row caught half repainted ('10/1', no elapsed yet) is not a move",
    !live(ROW("10/12 · 41m15s · ↓ 2.3m tokens"), ROW("10/1")) && !live(ROW("10/1"), ROW("10/12 · 41m15s · ↓ 2.3m tokens")),
  );
  check(
    "frozen: a resize that drops stats, re-truncates the name or resizes the bar is not a move",
    !live(ROW("10/12 · 41m15s · ↓ 2.3m tokens"), ROW("41m15s · ↓ 2.3m tokens")) &&
      !claudeWorkflowRowsAdvanced(at(ROW("10/12 · 41m15s")), at("  ◯ atlas-lessons-brai…  ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱  10/12 · 41m16s")) &&
      !live(ROW("10/12 · 41m15s", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱"), ROW("10/12 · 41m15s", "▰▰▰▰▰▰▰▰▰▰▱▱")),
  );
  check(
    "frozen: an evicted row, or a new row with nothing to compare, is not a move",
    !claudeWorkflowRowsAdvanced(at(ROW("12/12 · 47m29s")), []) &&
      !claudeWorkflowRowsAdvanced(at(ROW("12/12 · 47m29s")), at("  ◯ next-phase  ▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱  0/3 · 1s")),
  );
  const two = (a, b) => below(`  ◯ audit  ▰▰▰▰▱▱▱▱  ${a}`, `  ◯ audit  ▰▰▰▰▱▱▱▱  ${b}`);
  check(
    "same-named rows compare by rank: a finished twin beside a running one",
    claudeWorkflowRowsAdvanced(two("4/4 · 9m00s", "1/4 · 2m10s"), two("4/4 · 9m00s", "1/4 · 2m11s")) &&
      !claudeWorkflowRowsAdvanced(two("4/4 · 9m00s", "1/4 · 2m10s"), two("4/4 · 9m00s", "1/4 · 2m10s")),
  );
  check(
    "frozen: a same-named twin evicted after its linger, the survivor taking its rank, is not a move",
    !claudeWorkflowRowsAdvanced(two("4/4 · 9m00s", "4/4 · 7m41s"), below("  ◯ audit  ▰▰▰▰▱▱▱▱  4/4 · 7m41s")) &&
      !claudeWorkflowRowsAdvanced(below("  ◯ audit  ▰▰▰▰▱▱▱▱  4/4 · 7m41s"), two("0/3 · 1s", "4/4 · 7m41s")),
  );
  check(
    "frozen: the completion repaint (the row's last change, to N/N or a full bar) is not a move",
    !live(ROW("8/9 · 10m02s", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱"), ROW("9/9 · 10m05s", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰")) &&
      !claudeWorkflowRowsAdvanced(at("  ◯ ci-flake-audit  ▰▰▰▰▰▰▰▱  · 6m02s"), at("  ◯ ci-flake-audit  ▰▰▰▰▰▰▰▰  · 6m03s")),
  );
  check(
    "moved: a workflow at N/N that adds agents moves again",
    live(ROW("9/9 · 10m05s", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰"), ROW("9/10 · 10m06s", "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱")),
  );
  {
    // The account notice leaves fewer than 8 rule cells under ~90 columns.
    const narrow = [box[0].slice(0, 84), "❯ ", "report-viewer: Claude model requests now use account 3; background", "work continues.", ...box.slice(3, 5), "", pill];
    check(
      "workflow rows: the account notice over an 84-column closing rule still finds the box",
      claudeWorkflowRows(narrow).length === 1,
      JSON.stringify(claudeWorkflowRows(narrow)),
    );
  }

  // --- Prompt rows above Claude's own input box are history -----------------
  // Claude 2.1.288 hides the box while a dialog is up.
  const gapScreen = (...above) => [...above, ...Array(40).fill(""), ...box];
  for (const [name, screen] of [
    ["prose 'still waiting for approval'", gapScreen("⏺ The 4 release-review steps are still waiting for approval.", "", "✻ Baked for 5m 10s")],
    ["a prompt echo that starts with a numbered list", gapScreen("❯ 1. run the audit workflow 2. post the summary", "", "⏺ Launched.")],
    ["the agent's own question, its turn over", gapScreen("⏺ Do you want to proceed with the migration?", "", "✻ Worked for 1m 2s")],
  ]) {
    const footer = agentFooterLines(screen, 12).join("\n");
    check(
      `prompt above the box: ${name} → idle, input chrome kept`,
      classifyAgentFooter(footer) === "idle" && agentFooterHasInputChrome(screen.join("\n"), { footerRows: 12 }),
      `${classifyAgentFooter(footer)} chrome=${agentFooterHasInputChrome(screen.join("\n"), { footerRows: 12 })}`,
    );
  }
  check(
    "prompt rows: a dialog (no input box) still reads waiting",
    classifyAgentFooter(["⏺ Bash(rm -rf build)", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"].join("\n")) === "waiting",
  );

  // --- Parked rows: the root's turn ended on its own background work -------
  const parkedFooter = agentFooterLines(ciScreen, 12).join("\n");
  check("parked: the ci footer's busy row is the parked 'Waiting for 1 dynamic workflow' row", agentFooterParked(parkedFooter));
  check(
    "parked: a live spinner below it is not parked; a background-agents wait is",
    !agentFooterParked(`${parkedFooter.split("\n")[0]}\n✻ Waiting for 1 dynamic workflow to finish\n✻ Cogitating… (esc to interrupt · 3s)`) &&
      agentFooterParked("✻ Waiting for 2 background agents to finish") &&
      !agentFooterParked("⏺ Done.\n✻ Worked for 3s"),
  );
  // A dialog drawn under the parked row (a workflow agent's permission
  // request, "Switch model?", /mcp) is what waits on the user; a live spinner
  // above an older prompt row is still busy.
  {
    const dialogRows = [" Bash command · from the \"atlas-lessons-brainstorm\" workflow", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel · Tab to amend"];
    const parkedDialog = ["⏺ Launched. I'll post the ranked list once it finishes.", "", "✻ Waiting for 1 dynamic workflow to finish", "", ...dialogRows].join("\n");
    const backgroundDialog = ["✻ Waiting for 2 background agents to finish", "", " Switch model?", " ❯ 1. Opus 5.5", "   2. Sonnet 5.5", " Enter to confirm · Esc to cancel"].join("\n");
    check(
      "parked: a dialog below the parked row → waiting (parked and background rows alike)",
      classifyAgentFooter(parkedDialog) === "waiting" && classifyAgentFooter(backgroundDialog) === "waiting",
      `${classifyAgentFooter(parkedDialog)} / ${classifyAgentFooter(backgroundDialog)}`,
    );
    // With Claude's box on screen no dialog is up: prompt-like rows in or
    // under it never beat the parked row.
    const parkedBox = (draft, modeRow, ...below) => [
      "✻ Waiting for 3 background agents to finish",
      "",
      "─".repeat(60),
      draft,
      "─".repeat(60),
      "  Opus 5.5 (1M context) (1M) · xhigh · 77% left",
      modeRow,
      ...below,
    ];
    const MODE = "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents";
    const boxCases = {
      summary: parkedBox("❯ ", MODE, "  ⏺ main", "  ◯ general-purpose  Checking which runs are still waiting for approval   3m 47s"),
      // The footer's agent list selected: its hint replaces the mode row.
      selectHint: parkedBox("❯ ", "  ↑/↓ to select · Enter to view · x to stop", "❯ ⏺ main", "  ◯ general-purpose  Reading worker.py"),
      numberedDraft: parkedBox("❯ 1. also check the retry path", MODE),
    };
    check(
      "parked: prompt-like text in or under Claude's box (agent summary, ↑/↓ hint, numbered draft) → still background",
      Object.values(boxCases).every((screen) => classifyAgentFooter(screen.join("\n")) === "background"),
      Object.entries(boxCases).map(([name, screen]) => `${name}=${classifyAgentFooter(screen.join("\n"))}`).join(" "),
    );
    check(
      "parked: a live spinner below an older prompt row stays busy",
      classifyAgentFooter([" Do you want to proceed?", " ❯ 1. Yes", "✻ Cogitating… (esc to interrupt · 3s)"].join("\n")) === "busy",
    );
  }

  // --- Codex's MCP startup row is never work on its own --------------------
  // Launches, resumes (under the last answer), idle restarts after a finished
  // turn and a turn's own start all draw it; only the next Working row (or a
  // running tab's re-armed settle) tells a turn apart.
  {
    const composer = ["» Ask Codex to do anything", "  gpt-5.6-sol ultra · Context 100% left"];
    const mcp = (elapsed) => `• Starting MCP servers (4/6): linear, notion (${elapsed} • esc to interrupt)`;
    const screens = {
      launch: ["╰───────────────────────────────────────────────────╯", "  Tip: Try the Desktop app.", mcp("0s"), ...composer],
      // A resume: the last turn's tail, no header in the window.
      resume: ["• Ran 3 commands", "────────────────────────────────", "• Production was not explicitly redeployed.", mcp("0s"), ...composer],
      // The slash popup under the composer pushes the header out.
      slashPopup: ["  Tip: Use /fast.", mcp("1s"), "› /", "  /model  choose what model and reasoning effort to use", "  /resume resume a saved chat"],
      // A review whose prompt came in argv.
      reviewTurn: ["› Please review this pr: https://github.com/acme/app/pull/14724", "• I’ll review PR #14724.", mcp("9s"), ...composer],
    };
    check(
      "codex: the MCP startup row is not busy (launch, resume, slash popup, a turn's start)",
      Object.values(screens).every((screen) => classifyAgentFooter(screen.join("\n")) !== "busy"),
      Object.entries(screens).map(([name, screen]) => `${name}=${classifyAgentFooter(screen.join("\n"))}`).join(" "),
    );
    check(
      "codex: a Working row is busy",
      classifyAgentFooter("• Working (1m 29s • esc to interrupt)\n\n» Ask Codex to do anything\n\n  gpt-5.6-sol ultra · Context 56% left") === "busy",
    );
  }

  // --- A read inside a synchronized update keeps the raw bottom rows --------
  const halfPainted = ["■ Conversation interrupted - tell the model what to do differently.", "› continue", "• Explored", "", "", "", ""];
  check(
    "sync output: a read mid-repaint keeps the bottom rows as they are (no climb to stale history)",
    agentViewFooterLines({ lines: halfPainted, syncOutput: true }, 3).every((line) => !line.trim()) &&
      agentViewFooterLines({ lines: halfPainted, syncOutput: false }, 3)[0].startsWith("■") &&
      agentViewFooterLines({ lines: halfPainted }, 3)[0].startsWith("■"),
  );
  // Without a synchronized update, a fullscreen frame painted top-down shows
  // its cursor right after the text just painted, or on a row below it; a
  // whole frame parks it in its input box or composer, above the status rows,
  // blank rows below or not.
  {
    const painting = ["✻ Waiting for 1 dynamic workflow to finish", "", "⏺ The workflow finished. I'll join its labels back to the", ...Array(14).fill("")];
    const codexAlt = ["• Working (4s • esc to interrupt)", "", "» Ask Codex to do anything", "", "  GPT-6-Astra ultra · Context 100% left", "  ? for shortcuts", "", ""];
    check(
      "mid-frame: an alternate-buffer read with the cursor after its last painted text (or below it) and blank rows below → raw rows",
      agentViewMidFrame({ lines: painting, alt: true, cursorRow: 2, cursorCol: 57 }) &&
        agentViewMidFrame({ lines: painting, alt: true, cursorRow: 4, cursorCol: 0 }) &&
        agentViewFooterLines({ lines: painting, alt: true, cursorRow: 2, cursorCol: 57 }, 3).every((line) => !line.trim()) &&
        classifyAgentFooter(agentViewFooterLines({ lines: painting, alt: true, cursorRow: 2, cursorCol: 57 }, 12).join("\n")) !== "busy",
    );
    check(
      "mid-frame: a whole frame (cursor in the composer above its status rows), an inline screen or a full bottom row → climbs",
      !agentViewMidFrame({ lines: codexAlt, alt: true, cursorRow: 2, cursorCol: 2 }) &&
        classifyAgentFooter(agentViewFooterLines({ lines: codexAlt, alt: true, cursorRow: 2, cursorCol: 2 }, 12).join("\n")) === "busy" &&
        !agentViewMidFrame({ lines: painting, alt: false, cursorRow: 2, cursorCol: 57 }) &&
        !agentViewMidFrame({ lines: [...painting, "  ? for shortcuts"], alt: true, cursorRow: 6, cursorCol: 0 }) &&
        !agentViewMidFrame({ lines: painting }),
    );
    check(
      "mid-frame: the cursor at the start of the last painted row (Claude's end-of-update stop) is a whole frame",
      !agentViewMidFrame({ lines: painting, alt: true, cursorRow: 2, cursorCol: 0 }),
    );
  }
}

finish("probe-ai-activity");
