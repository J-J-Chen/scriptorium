// Regression probe: Codex's legacy `notify` callback fires after every agent
// turn, including child agents. Report-viewer must instead configure and trust
// only the root Stop hook, then refuse a SubagentStop payload at the server
// boundary. This uses a fake Codex TUI — no Codex account/API call is made.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bootNotifServer,
  connectNotif,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";
import { connectTerminal, tmpDir } from "./probe-lib.mjs";
import {
  mergeViewerCursorHooks,
  shouldInstallCursorUserHooks,
  writeMergedCursorUserHooks,
} from "../cursor-hooks.js";
import { classifyAgentSignal } from "../agent-signal.js";
import { renderViewerBinFiles, viewerPaths } from "../viewer-bin.js";

// Pure: the shared hot-outcome classifier (spool replay; the live route mirrors
// it). A Reviews session's Codex/Cursor stop whose final text merely asks a
// question is a completed turn; ordinary terminals keep the waiting heuristic,
// a real wait stays waiting, and reported background work still outranks it.
{
  const asks = "Two findings above.\n\nWould you like me to post these findings to the PR?";
  const session = { aiSession: { kind: "codex" }, agentBoundSessionId: "thread-root" };
  const stops = [
    ["codex-stop", { hook_event_name: "Stop", last_assistant_message: asks }],
    ["cursor-stop", { hook_event_name: "stop", status: "completed", last_assistant_message: asks }],
    ["codex-legacy-notify", { "thread-id": "thread-root", "last-assistant-message": asks }],
  ];
  for (const [type, body] of stops) {
    check(`classifier: a plain ${type} ending in a question is waiting`,
      classifyAgentSignal(type, body, { session })?.outcome === "waiting");
    check(`classifier: a review ${type} ending in a question is a completion`,
      classifyAgentSignal(type, body, { session, review: true })?.outcome === "completion");
  }
  // Claude's Stop (Reviews also runs Claude) checks payload work first; none here.
  const claudeStop = { hook_event_name: "Stop", last_assistant_message: asks };
  const noPayloadWork = () => ({ indicatesWork: false, staleTaskMetadata: false });
  check("classifier: a plain Claude stop ending in a question is waiting",
    classifyAgentSignal("stop", claudeStop, { session, classifyStopPayloadWork: noPayloadWork })
      ?.outcome === "waiting");
  check("classifier: a review Claude stop ending in a question is a completion",
    classifyAgentSignal("stop", claudeStop, { session, classifyStopPayloadWork: noPayloadWork, review: true })
      ?.outcome === "completion");
  check("classifier: an explicit wait stays waiting for a review",
    classifyAgentSignal("waiting", {}, { session, review: true })?.outcome === "waiting");
  check("classifier: a root Notification stays waiting for a review",
    classifyAgentSignal("claude-notification", { hook_event_name: "Notification" }, { session, review: true })
      ?.outcome === "waiting");
  check("classifier: background work still outranks completion for a review",
    classifyAgentSignal("codex-stop", {
      hook_event_name: "Stop",
      last_assistant_message: "Kicked off the checks.\n\nThe background agents are still running.",
    }, { session, review: true })?.outcome === "running");
}

const root = tmpDir("codex-stop", { reap: true });
const viewerBin = path.join(root, "viewer-bin");
const fakeCodex = path.join(root, "codex");
const fakeClaude = path.join(root, "claude");
const fakeAgent = path.join(root, "agent");
const cursorHooksPath = path.join(root, "user-hooks.json");
const cursorInvocationTokenPath = path.join(root, "cursor-invocation-token");
// The server's Cursor chat root (agent-adapter-cursor.js cursorChatRoot): a
// fixture, empty until the bound-conversation check adds one store to it.
const cursorChatRoot = path.join(root, "cursor-chats");
fs.mkdirSync(cursorChatRoot, { recursive: true });
const CURSOR_BOUND_ID = "f1f1f1f1-0000-4000-8000-00000000c0de";
const homeCursorHooksPath = path.join(os.homedir(), ".cursor", "hooks.json");
const homeCursorHooksBefore = (() => {
  try {
    return { exists: true, content: fs.readFileSync(homeCursorHooksPath, "utf8") };
  } catch {
    return { exists: false, content: null };
  }
})();
const codexStop = path.join(viewerBin, "codex-stop");
const agentStop = path.join(viewerBin, "agent-stop");
const claudeStopFence = path.join(viewerBin, "claude-stop-fence.cjs");
const invocationTokenPath = path.join(root, "invocation-token");
const claudeInvocationTokenPath = path.join(root, "claude-invocation-token");
const claudePidPath = path.join(root, "claude-pid");
const claudeFramePath = path.join(root, "claude-frame");
const claudeConfig = path.join(root, "claude-config");
const claudeTranscriptRoot = path.join(root, "claude-projects");
const claudeProject = path.join(claudeTranscriptRoot, "fixture");
const CLAUDE_SESSION_ID = "12345678-1234-4234-8234-123456789abc";
const PTYHOST_EXIT_CLAUDE_SESSION_ID = "abcdef12-3456-4789-8abc-def012345678";
const taskNotification = (sessionId, id, status) =>
  `<task-notification><task-id>${id}</task-id>` +
  `<tool-use-id>toolu_${id}</tool-use-id>` +
  `<output-file>/tmp/claude/${sessionId}/tasks/${id}.output</output-file>` +
  `<status>${status}</status><summary>${id} ${status}</summary>` +
  `</task-notification>`;
const claudeTranscript = path.join(claudeProject, `${CLAUDE_SESSION_ID}.jsonl`);
const ptyhostExitClaudeTranscript = path.join(
  claudeProject,
  `${PTYHOST_EXIT_CLAUDE_SESSION_ID}.jsonl`,
);
fs.mkdirSync(path.join(claudeConfig, "sessions"), { recursive: true });
fs.mkdirSync(claudeProject, { recursive: true });
// Match the live placement: .viewer-bin inherits report-viewer's
// `package.json { "type": "module" }`. The fence must remain executable in
// that package scope rather than passing only in an unscoped temp directory.
fs.mkdirSync(viewerBin, { recursive: true });
fs.writeFileSync(
  path.join(viewerBin, "package.json"),
  `${JSON.stringify({ type: "module" })}\n`,
);
fs.writeFileSync(
  claudeTranscript,
  [
    JSON.stringify({
      type: "permission-mode",
      permissionMode: "bypassPermissions",
      sessionId: CLAUDE_SESSION_ID,
    }),
    JSON.stringify({
      type: "assistant",
      effort: "xhigh",
      message: { model: "claude-opus-4-8" },
      sessionId: CLAUDE_SESSION_ID,
    }),
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      sessionId: CLAUDE_SESSION_ID,
      content: taskNotification(
        CLAUDE_SESSION_ID,
        "stale-workflow",
        "completed",
      ),
    }),
  ].join("\n") + "\n",
);
fs.writeFileSync(
  ptyhostExitClaudeTranscript,
  [
    JSON.stringify({
      type: "permission-mode",
      permissionMode: "bypassPermissions",
      sessionId: PTYHOST_EXIT_CLAUDE_SESSION_ID,
    }),
    JSON.stringify({
      type: "assistant",
      effort: "xhigh",
      message: { model: "claude-opus-4-8" },
      sessionId: PTYHOST_EXIT_CLAUDE_SESSION_ID,
    }),
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      sessionId: PTYHOST_EXIT_CLAUDE_SESSION_ID,
      content: taskNotification(
        PTYHOST_EXIT_CLAUDE_SESSION_ID,
        "ptyhost-exit-task",
        "completed",
      ),
    }),
  ].join("\n") + "\n",
);

// Start as visibly busy so the child-stop assertion exercises a real Codex
// session. Test commands deterministically repaint either the child-wait or the
// normal idle footer; no provider account/API call is made.
fs.writeFileSync(
  fakeCodex,
  `#!/bin/zsh
printf '%s' "$REPORT_VIEWER_AGENT_INVOCATION_TOKEN" > ${JSON.stringify(invocationTokenPath)}
printf '\\e[2J\\e[H'
printf '\\e[23;1H• Working (1s · esc to interrupt)'
while IFS= read -r line; do
  case "$line" in
    background)
      printf '\\e[23;1H\\e[2K✻ Waiting for 2 background agents to finish'
      sleep 0.8
      printf '\\e[23;1H\\e[2K• Working (2s · esc to interrupt)'
      ;;
    stale-final)
      printf '\\e[23;1H\\e[2K✻ Waiting for 1 background agent to finish'
      sleep 0.8
      printf '\\e[23;1H\\e[2Kgpt-5.5 xhigh fast · Context 68%% left'
      ;;
    idle) printf '\\e[23;1H\\e[2Kgpt-5.5 xhigh fast · Context 68%% left' ;;
  esac
done
`,
  { mode: 0o755 },
);

// A fake Claude process whose argv is recognizable to psTreeAgentDetails
// (`node …/claude`). The probe controls its footer and writes Claude's separate
// PID-map status record itself, so no provider account/API is involved.
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(claudePidPath)}, String(process.pid));
fs.writeFileSync(
  ${JSON.stringify(claudeInvocationTokenPath)},
  process.env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || "",
);
process.stdout.write("\\x1b[2J\\x1b[H\\x1b[23;1H✻ Thinking… (1s)");
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  const lines = buffered.split(/\\r?\\n/);
  buffered = lines.pop() || "";
  for (const line of lines) {
    if (line === "idle") {
      process.stdout.write(
        "\\x1b[22;1H\\x1b[2KOpus 4.8 (1M) · xhigh · ▓▓▓ 93% left\\n" +
        "\\x1b[2K⏵⏵ bypass permissions on (shift+tab to cycle)",
      );
    } else if (line === "busy") {
      process.stdout.write("\\x1b[23;1H\\x1b[2K✻ Thinking… (2s)");
    } else if (line === "arm-interrupted") {
      setTimeout(() => {
        process.stdout.write(
          "\\x1b[22;1H\\x1b[2K⎿  Interrupted · What should Claude do instead?\\n" +
          "\\x1b[2K⏵⏵ bypass permissions on (shift+tab to cycle)",
        );
      }, 4200);
    } else if (line === "arm-exit-stale") {
      // Leave the last painted frame busy, then return to the shell.
      setTimeout(() => process.exit(0), 150);
    }
  }
});
// Frames painted WITHOUT typing into the terminal (a typed command line is
// itself a submitted line to the activity machine): the probe writes
// "<seq> <pid> <frame>" to the control file; only the addressed process paints.
const frames = {
  // A workflow agent's permission dialog drawn in the root TUI (the 2026-10-05
  // incident shape): the input box hidden, prompt rows shown.
  dialog:
    "\\x1b[2J\\x1b[H\\x1b[5;1H Bash command · from the probe workflow" +
    "\\x1b[14;1H Do you want to proceed?\\x1b[15;1H ❯ 1. Yes\\x1b[16;1H   2. No" +
    "\\x1b[18;1H Esc to cancel · Tab to amend",
  // The dialog answered: Claude's input box (rule, ❯ row, rule) and its chrome
  // are back, and nothing else paints — no hook, no spinner.
  answered:
    "\\x1b[2J\\x1b[H\\x1b[18;1H" + "─".repeat(100) + "\\x1b[19;1H❯ " +
    "\\x1b[20;1H" + "─".repeat(100) +
    "\\x1b[21;1HOpus 4.8 (1M) · xhigh · ▓▓▓ 93% left" +
    "\\x1b[22;1H⏵⏵ bypass permissions on (shift+tab to cycle)",
  // A root turn the computer's sleep ended (the 2026-10-16 capture): the
  // error bullet, the turn's completion row, the runner's notice painted over
  // the box's opening rule, then the box and its chrome.
  sleepStop:
    "\\x1b[2J\\x1b[H\\x1b[3;1H⏺ The workflow stalled; recovering what finished." +
    "\\x1b[5;1H⏺ API Error: Your computer went to sleep mid-response. The response above may be incomplete." +
    "\\x1b[6;1H✻ Cogitated for 8h 54m 57s · done 6:43 AM" +
    "\\x1b[18;1Hreport-viewer: Claude inference connection failed; the request was not replayed." + "─".repeat(19) +
    "\\x1b[19;1H❯ \\x1b[20;1H" + "─".repeat(100) +
    "\\x1b[21;1HOpus 4.8 (1M) · xhigh · ▓▓▓ 93% left" +
    "\\x1b[22;1H⏵⏵ bypass permissions on (shift+tab to cycle)",
  // The same 503, but the root is parked on its workflow: it revives when the
  // workflow finishes, so it is no stop.
  parked503:
    "\\x1b[2J\\x1b[H\\x1b[3;1H⏺ API Error: 503 No authenticated Claude account is available. This is a server-side issue," +
    "\\x1b[4;1H  usually temporary — try again in a moment." +
    "\\x1b[5;1H✻ Waiting for 1 dynamic workflow to finish" +
    "\\x1b[18;1H" + "─".repeat(100) + "\\x1b[19;1H❯ " +
    "\\x1b[20;1H" + "─".repeat(100) +
    "\\x1b[21;1HOpus 4.8 (1M) · xhigh · ▓▓▓ 93% left" +
    "\\x1b[22;1H⏵⏵ bypass permissions on (shift+tab to cycle)",
};
let lastFrameCommand = "";
setInterval(() => {
  let command = "";
  try {
    command = fs.readFileSync(${JSON.stringify(claudeFramePath)}, "utf8");
  } catch {
    return;
  }
  if (command === lastFrameCommand) return;
  lastFrameCommand = command;
  const [, pid, frame] = command.trim().split(" ");
  if (Number(pid) === process.pid && frames[frame]) process.stdout.write(frames[frame]);
}, 50);
setInterval(() => {}, 1000);
`,
  { mode: 0o755 },
);

fs.writeFileSync(
  fakeAgent,
  `#!/bin/zsh
printf '%s' "$REPORT_VIEWER_AGENT_INVOCATION_TOKEN" > ${JSON.stringify(cursorInvocationTokenPath)}
printf '\\e[2J\\e[H'
printf '\\e[23;1H• Working (1s · esc to interrupt)'
while IFS= read -r line; do
  case "$line" in
    idle) printf '\\e[23;1H\\e[2Kgpt-5.5 xhigh fast · Context 68%% left' ;;
    busy) printf '\\e[23;1H\\e[2K• Working (2s · esc to interrupt)' ;;
    short-idle)
      printf '\\e[21;1H\\e[2K• Working (1s · esc to interrupt)'
      printf '\\e[22;1H\\e[2KAdd a follow-up'
      printf '\\e[23;1H\\e[2KComposer 2.5 Fast'
      ;;
  esac
done
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  cursorHooksPath,
  `${JSON.stringify(
    {
      version: 1,
      hooks: {
        afterFileEdit: [{ command: "./hooks/format.sh" }],
      },
    },
    null,
    2,
  )}\n`,
);

function writeClaudePidMap(status, { statusUpdatedAt = Date.now(), sessionId = CLAUDE_SESSION_ID } = {}) {
  const pid = Number(fs.readFileSync(claudePidPath, "utf8"));
  const localStart = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
  }).trim();
  const processStartedAt = Date.parse(localStart);
  const procStart = new Date(processStartedAt).toUTCString().replace(/ GMT$/, "");
  fs.writeFileSync(
    path.join(claudeConfig, "sessions", `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId,
      cwd: os.homedir(),
      startedAt: processStartedAt + 10,
      procStart,
      status,
      updatedAt: statusUpdatedAt,
      statusUpdatedAt,
    }),
  );
  return pid;
}

function activityStates(viewer) {
  return viewer.allMessages
    .filter((message) => message.type === "state" && message.activity)
    .map((message) => message.activity.state);
}

async function waitForState(viewer, state, fromIndex = 0, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const index = activityStates(viewer).indexOf(state, fromIndex);
    if (index !== -1) return index;
    if (Date.now() > deadline) {
      throw new Error(
        `waitForState(${state}) timed out; saw ${JSON.stringify(activityStates(viewer))}`,
      );
    }
    await sleep(50);
  }
}

async function waitForPendingMode(stateDir, terminalId, mode, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const registry = JSON.parse(
        fs.readFileSync(path.join(stateDir, "terminals.json"), "utf8"),
      );
      const terminal = registry.terminals?.find((entry) => entry.id === terminalId);
      if (terminal?.agentDonePendingMode === mode) return { registry, terminal };
    } catch {
      /* atomic rename window */
    }
    if (Date.now() > deadline) return { registry: null, terminal: null };
    await sleep(50);
  }
}

function expectedTrustedHash(eventName, command) {
  const normalized = {
    event_name: eventName,
    hooks: [{ async: false, command, timeout: 5, type: "command" }],
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
}

const harness = await bootNotifServer({
  REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
  REPORT_VIEWER_AI_FINISH_FALLBACK_MS: "5000",
  REPORT_VIEWER_CURSOR_TURN_SETTLE_MS: "0",
  REPORT_VIEWER_BIN_DIR_OVERRIDE: viewerBin,
  REPORT_VIEWER_CURSOR_PLUGIN: path.join(viewerBin, "cursor-plugin"),
  REPORT_VIEWER_REAL_CODEX: fakeCodex,
  REPORT_VIEWER_REAL_CLAUDE: fakeClaude,
  REPORT_VIEWER_REAL_AGENT: fakeAgent,
  // The Cursor user-hooks merge is =1 opt-in (phase 0 increment 0.8); an
  // isolated boot's =1 also needs the explicit _PATH (a temp file here).
  REPORT_VIEWER_CURSOR_HOOKS: "1",
  REPORT_VIEWER_CURSOR_HOOKS_PATH: cursorHooksPath,
  REPORT_VIEWER_CURSOR_CHAT_ROOT: cursorChatRoot,
  REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: claudeTranscriptRoot,
  CLAUDE_CONFIG_DIR: claudeConfig,
  REPORT_VIEWER_TASKS: "1",
  REPORT_VIEWER_TASKS_TEST: "1",
  // The owner's Codex preferences (phase 0 increment 0.7c): bootProbeServer
  // blanks them, so the boot renders Ultra and the legacy overrides only here.
  REPORT_VIEWER_CODEX_EFFORT: "ultra",
  REPORT_VIEWER_CODEX_LEGACY_OVERRIDES: "1",
});

try {
  // A terminal's hooks-first state (agent-activity.js noteAgentHook, 4.26):
  // the boot's agents.stateMode (shadow, the default), the last hook record
  // the route left ({state, origin, at, current}) and its shadow episode.
  const agentStateOf = (terminalId) =>
    fetch(`http://127.0.0.1:${harness.port}/api/tasks/_test/agent-state?id=${terminalId}`).then((response) =>
      response.json(),
    );

  // Both entry paths must disable the child-turn legacy notifier and install
  // the same narrowly trusted root Stop hook. The command is shell-quoted
  // because Codex executes command hooks through a shell.
  const wrapper = fs.readFileSync(path.join(viewerBin, "codex"), "utf8");
  const zshrc = fs.readFileSync(path.join(viewerBin, "zdotdir", ".zshrc"), "utf8");
  const stopHelper = fs.readFileSync(codexStop, "utf8");
  const agentStopHelper = fs.readFileSync(agentStop, "utf8");
  const legacySignalHelper = fs.readFileSync(path.join(viewerBin, "agent-signal"), "utf8");
  const claudeSettings = JSON.parse(
    fs.readFileSync(path.join(viewerBin, "claude-hooks.json"), "utf8"),
  );
  const claudeNotification = path.join(viewerBin, "claude-notification");
  const notificationHelper = fs.readFileSync(claudeNotification, "utf8");
  const rootHookCommand = `'${codexStop}'`;
  const sessionHelper = path.join(viewerBin, "agent-session");
  const sessionHookCommand = `'${sessionHelper}' codex-session-start`;
  const expectedStopHash = expectedTrustedHash("stop", rootHookCommand);
  const expectedSessionHash = expectedTrustedHash("session_start", sessionHookCommand);

  for (const [name, source] of [
    ["wrapper", wrapper],
    ["zsh function", zshrc],
  ]) {
    check(`${name} forces Codex reasoning to Ultra`, source.includes('model_reasoning_effort="ultra"'));
    check(`${name} disables the legacy Codex notifier`, source.includes("notify=[]"));
    check(
      `${name} installs root SessionStart + Stop hooks only`,
      source.includes("hooks.SessionStart=") &&
        source.includes("hooks.Stop=") &&
        !source.includes("hooks.SubagentStart") &&
        !source.includes("hooks.SubagentStop"),
    );
    check(`${name} closes the root Stop hook table`, source.includes("timeout=5}]}]"));
    check(`${name} pins trust to the generated root Stop hook`, source.includes(expectedStopHash));
    check(
      `${name} pins trust to the generated root SessionStart hook`,
      source.includes(expectedSessionHash),
    );
    check(
      `${name} keeps both hook trust entries in one state table`,
      source.includes(":session_start:0:0") &&
        source.includes(":stop:0:0") &&
        (source.match(/hooks\.state=/g) || []).length === 1,
    );
    check(`${name} does not globally bypass hook trust`, !source.includes("dangerously-bypass-hook-trust"));
  }
  // Pure (0.7c): with no Codex options the render drops the effort and the
  // notifier override but keeps both root hooks and their trust hashes.
  {
    const stock = renderViewerBinFiles({ paths: viewerPaths(viewerBin, { nodeExecPath: process.execPath }) });
    for (const [name, rel] of [["default wrapper", "codex"], ["default zsh function", "zdotdir/.zshrc"]]) {
      const source = stock.get(rel).text;
      check(`${name} leaves the effort and notifier to the user's config`,
        !source.includes("model_reasoning_effort=") && !source.includes("notify=[]"));
      check(`${name} keeps the root SessionStart + Stop hooks`,
        source.includes("hooks.SessionStart=") && source.includes("hooks.Stop=") && !source.includes("hooks.SubagentStop"));
      check(`${name} keeps both trust hashes in one state table`,
        source.includes(expectedStopHash) && source.includes(expectedSessionHash) &&
          (source.match(/hooks\.state=/g) || []).length === 1);
    }
  }
  // Codex 0.161.0 drops every root-level `-c` once the subcommand carries its
  // own, so recovery's `codex resume … -c model_reasoning_effort=… <uuid>` lost
  // both hooks (2026-10-08). Both entry points must put the overrides right
  // after a leading session subcommand, ahead of the caller's own `-c`.
  {
    const argvEcho = path.join(root, "codex-argv-echo");
    fs.writeFileSync(argvEcho, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
    const zshFn = zshrc.split("\n").find((line) => line.startsWith("__rv_codex(){"));
    const viaWrapper = (args) =>
      execFileSync(path.join(viewerBin, "codex"), args, {
        env: { ...process.env, REPORT_VIEWER_REAL_CODEX: argvEcho },
        encoding: "utf8",
      }).split("\n").slice(0, -1);
    const viaZsh = (args) =>
      execFileSync("zsh", ["-fc", `${zshFn}\n__rv_codex "$@"`, "rv", ...args], {
        env: { ...process.env, REPORT_VIEWER_REAL_CODEX: argvEcho },
        encoding: "utf8",
      }).split("\n").slice(0, -1);
    const recovery = [
      "resume", "--model", "gpt-x", "-c", 'model_reasoning_effort="high"',
      "-c", 'model_provider="openai"', "-C", "/tmp/w x", "01a0ca5d-0000-7000-8000-000000000000",
    ];
    for (const [name, run] of [["wrapper", viaWrapper], ["zsh function", viaZsh]]) {
      const ours = run([]);
      check(`${name}: a bare launch gets the overrides at the root`,
        ours[0] === "-c" && ours.some((a) => a.startsWith("hooks.Stop=")));
      const resumed = run(recovery);
      const stopAt = resumed.findIndex((a) => a.startsWith("hooks.Stop="));
      const callerEffortAt = resumed.indexOf('model_reasoning_effort="high"');
      check(
        `${name}: recovery's \`resume … -c …\` keeps the hooks after the subcommand`,
        resumed[0] === "resume" && stopAt > 0 &&
          resumed.some((a) => a.startsWith("hooks.SessionStart=")) &&
          resumed.some((a) => a.startsWith("hooks.state=")) && resumed.includes("notify=[]"),
        JSON.stringify(resumed.map((a) => a.slice(0, 40))),
      );
      check(
        `${name}: the caller's own \`-c\` follows ours (last wins) and argv is intact`,
        callerEffortAt > stopAt &&
          JSON.stringify(resumed.slice(-recovery.length + 1)) === JSON.stringify(recovery.slice(1)),
      );
      const execd = run(["exec", "-c", "x=1", "say hi"]);
      check(`${name}: \`exec -c …\` gets the hooks after the subcommand`,
        execd[0] === "exec" && execd.some((a) => a.startsWith("hooks.Stop=")) && execd.at(-1) === "say hi");
      for (const [sub, nested] of [["exec", "resume"], ["e", "fork"], ["exec", "review"]]) {
        const deep = run([sub, nested, "-c", "x=1", "tail"]);
        check(`${name}: \`${sub} ${nested} -c …\` gets the hooks after the nested subcommand`,
          deep[0] === sub && deep[1] === nested && deep[2] === "-c" &&
            deep.some((a) => a.startsWith("hooks.Stop=")) &&
            JSON.stringify(deep.slice(-3)) === JSON.stringify(["-c", "x=1", "tail"]),
          JSON.stringify(deep.map((a) => a.slice(0, 24))));
      }
      // The resume command agent recovery / the Reviews button now types keeps
      // its own `-c` at the root, so even a shell still holding the pre-fix
      // function (root-only injection) keeps the hooks.
      const rootFirst = run(["-c", 'model_reasoning_effort="high"', "resume", "--model", "gpt-x", "uuid"]);
      check(`${name}: a root-\`-c\` resume keeps ours first and the caller's later at the same level`,
        rootFirst[0] === "-c" && rootFirst.findIndex((a) => a.startsWith("hooks.Stop=")) <
          rootFirst.indexOf('model_reasoning_effort="high"') &&
          rootFirst.indexOf('model_reasoning_effort="high"') < rootFirst.indexOf("resume"));
      const prompt = run(["resume me please"]);
      check(`${name}: a prompt that merely starts like a subcommand stays a root launch`,
        prompt[0] === "-c" && prompt.at(-1) === "resume me please");
    }
  }
  check("Codex Stop helper forwards a distinct provenance", stopHelper.includes("?type=codex-stop"));
  const cursorStopHelper = fs.readFileSync(path.join(viewerBin, "rv-cursor-stop"), "utf8");
  const cursorSubmitHelper = fs.readFileSync(path.join(viewerBin, "rv-cursor-submit"), "utf8");
  const cursorPluginDir = path.join(viewerBin, "cursor-plugin");
  const cursorPluginHooks = JSON.parse(
    fs.readFileSync(path.join(cursorPluginDir, "hooks", "hooks.json"), "utf8"),
  );
  const cursorPluginManifest = JSON.parse(
    fs.readFileSync(path.join(cursorPluginDir, ".cursor-plugin", "plugin.json"), "utf8"),
  );
  const agentWrapper = fs.readFileSync(path.join(viewerBin, "agent"), "utf8");
  const cursorAgentWrapper = fs.readFileSync(path.join(viewerBin, "cursor-agent"), "utf8");
  const mergedCursorHooks = JSON.parse(fs.readFileSync(cursorHooksPath, "utf8"));
  const homeCursorHooksAfter = (() => {
    try {
      return { exists: true, content: fs.readFileSync(homeCursorHooksPath, "utf8") };
    } catch {
      return { exists: false, content: null };
    }
  })();
  check(
    "Cursor Stop helper forwards a distinct provenance",
    cursorStopHelper.includes("?type=cursor-stop") &&
      cursorStopHelper.includes("rv-signal-post"),
  );
  check(
    "Cursor submit helper forwards a distinct provenance",
    cursorSubmitHelper.includes("?type=cursor-submit") &&
      cursorSubmitHelper.includes("rv-signal-post") &&
      cursorSubmitHelper.includes('{"continue":true}'),
  );
  check(
    "Cursor plugin lists sessionStart + stop + beforeSubmitPrompt",
    cursorPluginManifest.name === "report-viewer" &&
      cursorPluginHooks.hooks.sessionStart?.[0]?.command.includes("cursor-session-start") &&
      cursorPluginHooks.hooks.stop?.[0]?.command.includes("rv-cursor-stop") &&
      cursorPluginHooks.hooks.beforeSubmitPrompt?.[0]?.command.includes("rv-cursor-submit") &&
      !cursorPluginHooks.hooks.subagentStop,
  );
  for (const [name, source] of [
    ["agent wrapper", agentWrapper],
    ["cursor-agent wrapper", cursorAgentWrapper],
    ["zsh agent function", zshrc],
  ]) {
    check(`${name} injects --plugin-dir`, source.includes("--plugin-dir"));
  }
  check(
    "the opted-in boot logs its Cursor merge (\"[cursor-hooks] merged 3 entries into <_PATH>\")",
    harness.logs().includes(`[cursor-hooks] merged 3 entries into ${cursorHooksPath}`),
    harness.logs().split("\n").filter((line) => line.includes("[cursor-hooks]")).join(" | ").slice(0, 400),
  );
  check(
    "opt-in Cursor user-hook merge preserves unrelated entries",
    mergedCursorHooks.hooks.afterFileEdit?.[0]?.command === "./hooks/format.sh" &&
      mergedCursorHooks.hooks.sessionStart?.some((entry) =>
        String(entry.command).includes("cursor-session-start"),
      ) &&
      mergedCursorHooks.hooks.stop?.some((entry) =>
        String(entry.command).includes("rv-cursor-stop"),
      ) &&
      mergedCursorHooks.hooks.beforeSubmitPrompt?.some((entry) =>
        String(entry.command).includes("rv-cursor-submit"),
      ),
    JSON.stringify(mergedCursorHooks),
  );
  check(
    "isolated boot does not rewrite ~/.cursor/hooks.json",
    homeCursorHooksBefore.exists === homeCursorHooksAfter.exists &&
      homeCursorHooksBefore.content === homeCursorHooksAfter.content,
  );
  check(
    "Cursor user hooks stay off for probe/dev state dirs",
    shouldInstallCursorUserHooks({
      REPORT_VIEWER_STATE_DIR: "/tmp/rv-dev",
    }) === false &&
      shouldInstallCursorUserHooks({
        REPORT_VIEWER_BIN_DIR_OVERRIDE: "/tmp/bin",
      }) === false &&
      shouldInstallCursorUserHooks({
        REPORT_VIEWER_CURSOR_HOOKS: "1",
        REPORT_VIEWER_STATE_DIR: "/tmp/rv-dev",
      }) === false &&
      shouldInstallCursorUserHooks({
        REPORT_VIEWER_CURSOR_HOOKS: "0",
      }) === false,
  );
  // Opt-in since phase 0 increment 0.8: {} and _PATH alone are off, and the
  // flag needs an existing ~/.cursor (a temp HOME without one here) or an
  // explicit _PATH whose parent exists.
  const noCursorHome = path.join(root, "home-without-cursor");
  fs.mkdirSync(noCursorHome, { recursive: true });
  check(
    "Cursor user hooks are opt-in: {} off, _PATH alone off, =1 without ~/.cursor off, =1 + _PATH on",
    shouldInstallCursorUserHooks({}) === false &&
      shouldInstallCursorUserHooks({
        REPORT_VIEWER_CURSOR_HOOKS_PATH: cursorHooksPath,
      }) === false &&
      shouldInstallCursorUserHooks(
        { REPORT_VIEWER_CURSOR_HOOKS: "1" },
        { home: noCursorHome },
      ) === false &&
      !fs.existsSync(path.join(noCursorHome, ".cursor")) &&
      shouldInstallCursorUserHooks({
        REPORT_VIEWER_CURSOR_HOOKS: "1",
        REPORT_VIEWER_CURSOR_HOOKS_PATH: cursorHooksPath,
      }) === true,
  );
  const malformedMerge = mergeViewerCursorHooks("not-json", {
    sessionStart: "/bin/true cursor-session-start",
    stop: "/bin/true rv-cursor-stop",
  });
  check("malformed Cursor hooks.json is fail-open", malformedMerge.ok === false);
  const rewritePath = path.join(root, "rewrite-hooks.json");
  fs.writeFileSync(
    rewritePath,
    `${JSON.stringify({
      version: 1,
      hooks: {
        stop: [{ command: `"/old/rv-cursor-stop"` }, { command: "./keep.sh" }],
      },
    })}\n`,
  );
  const rewritten = writeMergedCursorUserHooks(rewritePath, {
    sessionStart: `"/new/agent-session" cursor-session-start`,
    stop: `"/new/rv-cursor-stop"`,
    beforeSubmitPrompt: `"/new/rv-cursor-submit"`,
  });
  const rewrittenHooks = JSON.parse(fs.readFileSync(rewritePath, "utf8"));
  check(
    "Cursor hook merge replaces only our previous entries",
    rewritten.ok === true &&
      rewrittenHooks.hooks.stop.some((entry) => entry.command === "./keep.sh") &&
      rewrittenHooks.hooks.stop.some((entry) =>
        String(entry.command).includes("/new/rv-cursor-stop"),
      ) &&
      rewrittenHooks.hooks.beforeSubmitPrompt.some((entry) =>
        String(entry.command).includes("/new/rv-cursor-submit"),
      ) &&
      !rewrittenHooks.hooks.stop.some((entry) =>
        String(entry.command).includes("/old/rv-cursor-stop"),
      ),
    JSON.stringify(rewrittenHooks),
  );
  const fencedStop = JSON.parse(
    execFileSync(process.execPath, [claudeStopFence], {
      input: JSON.stringify({
        hook_event_name: "Stop",
        transcript_path: claudeTranscript,
      }),
      encoding: "utf8",
    }),
  );
  check(
    "Claude Stop helper captures the transcript boundary before HTTP delivery",
    agentStopHelper.includes("claude-stop-fence") &&
      fencedStop._report_viewer_transcript_bytes ===
        fs.statSync(claudeTranscript).size,
    JSON.stringify(fencedStop),
  );
  // Managed sessions may hold the supervisor socket for up to 25 seconds
  // while an exact Stop boundary migrates the conversation. Keep a finite
  // outer bound with room for the existing signal helper; unmanaged hooks
  // still return immediately from the supervisor helper without a socket.
  check(
    "Claude Stop and StopFailure hooks bound migration waits to 30 seconds",
    claudeSettings.hooks?.Stop?.[0]?.hooks?.[0]?.timeout === 30 &&
      claudeSettings.hooks?.StopFailure?.[0]?.hooks?.[0]?.timeout === 30,
    JSON.stringify(claudeSettings.hooks?.Stop),
  );
  // Every API error that ends a root turn reaches the server (a sleep cut-off
  // or the gateway's 503 arrives as server_error), not only rate_limit.
  check(
    "Claude StopFailure hook matches every error and posts through claude-session-event",
    claudeSettings.hooks?.StopFailure?.length === 1 &&
      !Object.prototype.hasOwnProperty.call(claudeSettings.hooks.StopFailure[0], "matcher") &&
      claudeSettings.hooks.StopFailure[0].hooks?.[0]?.command ===
        `"${path.join(viewerBin, "claude-session-event")}" StopFailure`,
    JSON.stringify(claudeSettings.hooks?.StopFailure),
  );
  const fallbackPayload = JSON.stringify({
    hook_event_name: "Stop",
    session_id: CLAUDE_SESSION_ID,
    transcript_path: claudeTranscript,
    last_assistant_message: "Preserve this authoritative hook body.",
  });
  const fallbackSpoolDir = path.join(root, "fence-fallback-spool");
  const fenceBackup = `${claudeStopFence}.probe-backup`;
  fs.renameSync(claudeStopFence, fenceBackup);
  try {
    execFileSync(agentStop, [], {
      input: fallbackPayload,
      env: {
        ...process.env,
        REPORT_VIEWER_SIGNAL_URL: "http://127.0.0.1:1/unreachable",
        REPORT_VIEWER_SIGNAL_SPOOL_DIR: fallbackSpoolDir,
      },
      encoding: "utf8",
    });
  } finally {
    fs.renameSync(fenceBackup, claudeStopFence);
  }
  const fallbackRecords = fs
    .readdirSync(fallbackSpoolDir)
    .filter((name) => name.endsWith(".spool"));
  const fallbackRecord =
    fallbackRecords.length === 1
      ? fs.readFileSync(path.join(fallbackSpoolDir, fallbackRecords[0]), "utf8")
      : "";
  const fallbackSeparator = fallbackRecord.indexOf("\n");
  check(
    "Claude Stop helper retains raw JSON when fence enrichment fails",
    fallbackRecords.length === 1 &&
      fallbackSeparator > 0 &&
      fallbackRecord.slice(fallbackSeparator + 1) === fallbackPayload,
    fallbackRecord,
  );
  const notificationHook = claudeSettings.hooks?.Notification?.[0];
  check("Claude notification hook is permission-prompt only", notificationHook?.matcher === "permission_prompt");
  check(
    "Claude notification hook preserves payload provenance",
    notificationHook?.hooks?.[0]?.command === `"${claudeNotification}"`,
  );
  check(
    "Claude notification helper forwards JSON through a distinct type",
    notificationHelper.includes("?type=claude-notification") &&
      notificationHelper.includes('rv-signal-post" "$url"'),
    notificationHelper,
  );
  check(
    "already-running Claude sessions preserve Notification provenance",
    legacySignalHelper.includes('if [ "${1:-done}" = "waiting" ]') &&
      legacySignalHelper.includes("?type=claude-notification") &&
      legacySignalHelper.includes('rv-signal-post" "$url"'),
    legacySignalHelper,
  );
  check(
    "already-running agents upgrade legacy done payloads",
    legacySignalHelper.includes('if [ "${1:-done}" = "done" ]') &&
      legacySignalHelper.includes("?type=legacy-done") &&
      legacySignalHelper.includes('printf %s "$2"'),
    legacySignalHelper,
  );

  const terminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const viewer = await connectTerminal(harness.port, terminal.id);
  const notifications = await connectNotif(harness.port);
  await notifications.hello({
    subscriptions: [{ widgetId: "agent", criteria: { source: "agent" } }],
    focused: false,
  });
  await viewer.settle(700, 10000);

  viewer.send("codex\r");
  await viewer.waitFor(/Working/, 8000);
  const runningAt = await waitForState(viewer, "running");
  const invocationToken = fs.readFileSync(invocationTokenPath, "utf8");
  const scopedSignalUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${terminal.id}/signal?type=${type}&invocation=${encodeURIComponent(invocationToken)}`;

  // A child completion must be ignored entirely, even if a caller accidentally
  // sends it to codex-stop. In particular it must not schedule a notification.
  const childResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${terminal.id}/signal?type=codex-stop`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "SubagentStop", agent_id: "child-1" }),
    },
  );
  const childBody = await childResponse.json();
  await sleep(500);
  check("SubagentStop is explicitly ignored", childResponse.status === 202 && childBody.ignored === true);
  check(
    "SubagentStop leaves Codex running",
    activityStates(viewer).slice(runningAt).at(-1) === "running",
    JSON.stringify(activityStates(viewer)),
  );
  check("SubagentStop creates no completion alert", harness.osFires().length === 0);
  const childHookState = await agentStateOf(terminal.id);
  check(
    "SubagentStop leaves no hooks-first record",
    childHookState.mode === "shadow" && childHookState.agentHook === null,
    JSON.stringify(childHookState),
  );

  // Claude's Stop hook is inherited by child agents and converted to
  // SubagentStop. That provenance must be rejected before it can mutate the
  // terminal-wide root activity.
  const claudeChildResponse = await fetch(scopedSignalUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "SubagentStop",
      agent_id: "claude-child-1",
      last_assistant_message: "Child work finished.",
    }),
  });
  const claudeChildBody = await claudeChildResponse.json();
  await sleep(100);
  check(
    "Claude SubagentStop is explicitly ignored",
    claudeChildResponse.status === 202 && claudeChildBody.ignored === true,
  );
  check(
    "Claude SubagentStop leaves the root running",
    activityStates(viewer).slice(runningAt).at(-1) === "running",
    JSON.stringify(activityStates(viewer)),
  );
  check("Claude SubagentStop creates no completion alert", harness.osFires().length === 0);

  // Current Claude task payloads use both pending and running for in-flight
  // background work. Pending is not completion.
  const pendingTaskResponse = await fetch(scopedSignalUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      background_tasks: [{ id: "child-pending", status: "pending" }],
      session_crons: [],
      last_assistant_message: "Continuing automatically.",
    }),
  });
  await sleep(100);
  check("Claude pending background task is accepted", pendingTaskResponse.ok);
  check(
    "Claude pending background task keeps the root running",
    activityStates(viewer).slice(runningAt).at(-1) === "running",
    JSON.stringify(activityStates(viewer)),
  );
  check("Claude pending background task creates no alert", harness.osFires().length === 0);

  // Codex has no background_tasks field, but its root final message carries the
  // exact phase-boundary statement. Preserve it instead of publishing done.
  const codexBackgroundAt = Date.now();
  const codexBackgroundResponse = await fetch(scopedSignalUrl("codex-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      turn_id: "root-background-turn",
      last_assistant_message: "Waiting for 2 background agents to finish.",
    }),
  });
  await sleep(100);
  check("Codex background phase boundary is accepted", codexBackgroundResponse.ok);
  check(
    "Codex background phase boundary keeps the root running",
    activityStates(viewer).slice(runningAt).at(-1) === "running",
    JSON.stringify(activityStates(viewer)),
  );
  check("Codex background phase boundary creates no alert", harness.osFires().length === 0);
  const codexBackgroundHook = (await agentStateOf(terminal.id)).agentHook;
  check(
    "the Codex root Stop's hooks-first record is running/work (the background phase)",
    codexBackgroundHook?.state === "running" && codexBackgroundHook.origin === "work" &&
      codexBackgroundHook.current === true && codexBackgroundHook.at >= codexBackgroundAt,
    JSON.stringify(codexBackgroundHook),
  );

  // Permission Notification hooks are inherited too. A child's permission
  // prompt must not become a root waiting alert.
  const childNotificationResponse = await fetch(scopedSignalUrl("claude-notification"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Notification",
      notification_type: "permission_prompt",
      agent_id: "claude-child-2",
      message: "Permission needed",
    }),
  });
  const childNotificationBody = await childNotificationResponse.json();
  await sleep(100);
  check(
    "Claude child Notification is explicitly ignored",
    childNotificationResponse.status === 202 && childNotificationBody.ignored === true,
  );
  check(
    "Claude child Notification leaves the root running",
    activityStates(viewer).slice(runningAt).at(-1) === "running",
    JSON.stringify(activityStates(viewer)),
  );
  check("Claude child Notification creates no waiting alert", harness.osFires().length === 0);

  const legacyChildResponse = await fetch(scopedSignalUrl("legacy-done"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "agent-turn-complete",
      "thread-id": "legacy-child-thread",
      "last-assistant-message": "Child work finished.",
    }),
  });
  const legacyChildBody = await legacyChildResponse.json();
  await sleep(100);
  check(
    "legacy Codex child notify fails closed without a root identity match",
    legacyChildResponse.status === 202 && legacyChildBody.ignored === true,
  );
  check("legacy Codex child notify creates no alert", harness.osFires().length === 0);

  // Timing regression: Stop can arrive just BEFORE the TUI paints its explicit
  // background-agent footer. The child then returns and the parent is busy
  // again before the confirmation fires; BOTH states prove this Stop was only
  // a phase boundary and must suppress completion.
  const phaseBoundaryResponse = await fetch(scopedSignalUrl("codex-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      turn_id: "root-pre-footer-boundary",
      last_assistant_message: "The child task is in progress.",
    }),
  });
  viewer.send("background\r");
  await viewer.waitFor(/Waiting for 2 background agents to finish/, 8000);
  await sleep(3200);
  check("pre-footer root Stop is accepted", phaseBoundaryResponse.ok);
  check(
    "background phase resuming busy cancels the pending completion",
    activityStates(viewer).slice(runningAt).at(-1) === "running",
    JSON.stringify(activityStates(viewer)),
  );
  check("background footer produces no completion alert", harness.osFires().length === 0);

  // Simulate the root's final UI repaint. A Claude-style Stop payload whose
  // final message explicitly asks for an unblock must become waiting, not the
  // generic completion. (Claude and Codex share `last_assistant_message`; this
  // route exercises Claude's `type=stop` mapping without a real account.)
  viewer.send("idle\r");
  await viewer.waitFor(/Context 68% left/, 8000);
  const claudeStyleWaitingResponse = await fetch(
    scopedSignalUrl("stop"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        background_tasks: [{ id: "auth-check", status: "completed" }],
        session_crons: [],
        last_assistant_message:
          "Still blocked on you: the cloud CLI login needs browser interaction. Confirm and I'll start implementing.",
      }),
    },
  );
  const waitingAt = await waitForState(viewer, "waiting", runningAt + 1);
  await notifications.settle(150, 2500);
  const waiting = notifications.entities.get(`agent:${terminal.id}`);
  const firstOsFire = harness.osFires()[0];
  check("Claude-style Stop input request is accepted", claudeStyleWaitingResponse.ok);
  check(
    "Stop input request creates a waiting card",
    waiting?.type === "waiting" &&
      waiting?.title === "Agent waiting for input" &&
      waiting?.state === "unread",
    JSON.stringify(waiting && { type: waiting.type, title: waiting.title, state: waiting.state }),
  );
  check(
    "Stop input request OS alert says waiting, not complete",
    harness.osFires().length === 1 && firstOsFire?.title === "Agent waiting for input",
    JSON.stringify(firstOsFire),
  );

  const rootNotificationResponse = await fetch(scopedSignalUrl("claude-notification"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Notification",
      notification_type: "permission_prompt",
      message: "Permission needed",
    }),
  });
  await sleep(100);
  check("Claude root permission Notification is accepted", rootNotificationResponse.ok);
  check(
    "Claude root permission Notification remains waiting without a duplicate alert",
    activityStates(viewer).slice(waitingAt).at(-1) === "waiting" &&
      harness.osFires().length === 1,
    JSON.stringify({ states: activityStates(viewer), fires: harness.osFires() }),
  );

  // Codex uses the same final-message field. A second explicit ask remains
  // waiting and does not duplicate the alert.
  const codexWaitingResponse = await fetch(
    scopedSignalUrl("codex-stop"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        turn_id: "root-waiting-turn",
        last_assistant_message: "Which option should I use?",
      }),
    },
  );
  await sleep(200);
  check("Codex Stop input request is accepted", codexWaitingResponse.ok);
  check(
    "Codex input request remains waiting",
    activityStates(viewer).slice(waitingAt).at(-1) === "waiting",
    JSON.stringify(activityStates(viewer)),
  );
  check(
    "repeated input requests add no duplicate OS alert",
    harness.osFires().length === 1,
    JSON.stringify(harness.osFires()),
  );

  // Empty Enter / arrow+Enter menu choices are intentionally not treated as a
  // semantic submitted line. A subsequent exact completion Stop must still be
  // allowed to end the waiting state instead of stranding the yellow card.
  viewer.send("\r");
  await sleep(100);
  check(
    "empty Enter alone does not guess that work resumed",
    activityStates(viewer).slice(waitingAt).at(-1) === "waiting",
    JSON.stringify(activityStates(viewer)),
  );
  // Start a footer sample while the old background row is visible, then send
  // the newer genuine Stop before the fake TUI repaints idle. That stale read
  // must not cancel the Stop's own post-fence confirmation.
  viewer.send("stale-final\r");
  await viewer.waitFor(/Waiting for 1 background agent to finish/, 8000);
  const rootResponse = await fetch(
    scopedSignalUrl("codex-stop"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        turn_id: "root-complete-turn",
        last_assistant_message: "Implemented the change and all focused validation passed.",
      }),
    },
  );
  await waitForState(viewer, "finished", waitingAt + 1);
  await notifications.settle(150, 2500);
  const completion = notifications.entities.get(`agent:${terminal.id}`);
  check("root Stop is accepted", rootResponse.ok);
  check(
    "root Stop creates one work-complete card",
    completion?.type === "work-complete" && completion?.state === "unread",
    JSON.stringify(completion && { type: completion.type, state: completion.state }),
  );
  const finalOsFire = harness.osFires().at(-1);
  check(
    "root Stop fires one completion alert with completion wording",
    harness.osFires().length === 2 && finalOsFire?.title === "Work completed",
    JSON.stringify(harness.osFires()),
  );
  check(
    "a stale background sample cannot cancel the newer root Stop",
    activityStates(viewer).slice(waitingAt).at(-1) === "finished",
    JSON.stringify(activityStates(viewer)),
  );

  // Claude can retain an already-terminal task in a later Stop payload. Recover
  // only when the exact task id is terminal before the Stop boundary AND the
  // post-repaint footer + trusted provider PID map both freshly say idle.
  const claudeTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const claudeViewer = await connectTerminal(harness.port, claudeTerminal.id);
  await claudeViewer.settle(300, 5000);
  claudeViewer.send("claude\r");
  await claudeViewer.waitFor(/Thinking/, 8000);
  const claudeRunningAt = await waitForState(claudeViewer, "running");
  const claudeInvocationToken = fs.readFileSync(claudeInvocationTokenPath, "utf8");
  writeClaudePidMap("working");
  const claudeSignalUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${claudeTerminal.id}/signal?type=${type}` +
    `&invocation=${encodeURIComponent(claudeInvocationToken)}`;
  const claudeSessionStart = await fetch(claudeSignalUrl("claude-session-start"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: CLAUDE_SESSION_ID,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      source: "startup",
      model: "claude-opus-4-8",
      permission_mode: "bypassPermissions",
    }),
  });
  check("fake Claude root SessionStart is accepted", claudeSessionStart.ok);

  claudeViewer.send("idle\r");
  await claudeViewer.waitFor(/bypass permissions on/, 8000);
  // Claude's PID-map idle write may beat hook HTTP receipt by milliseconds.
  // Pin a one-second pre-request skew so strict confirmation cannot regress to
  // requiring an impossible write ordering.
  writeClaudePidMap("idle", { statusUpdatedAt: Date.now() - 1000 });
  const staleStopPayload = JSON.stringify({
    hook_event_name: "Stop",
    session_id: CLAUDE_SESSION_ID,
    transcript_path: claudeTranscript,
    cwd: os.homedir(),
    background_tasks: [{ id: "stale-workflow", status: "running" }],
    session_crons: [],
    last_assistant_message: "Implemented and verified the requested change.",
  });
  // Exercise the ACTUAL generated Claude Stop chain under a `type: module`
  // package: agent-stop -> transcript fence -> write-ahead sender -> server.
  // Direct fetches cannot catch a generated helper that drops the hook body.
  execFileSync(agentStop, [], {
    input: staleStopPayload,
    env: {
      ...process.env,
      REPORT_VIEWER_SIGNAL_URL:
        `http://127.0.0.1:${harness.port}/api/terminals/${claudeTerminal.id}/signal`,
      REPORT_VIEWER_AGENT_INVOCATION_TOKEN: claudeInvocationToken,
      REPORT_VIEWER_SIGNAL_SPOOL_DIR: path.join(
        harness.stateDir,
        "signal-spool",
      ),
    },
    encoding: "utf8",
  });
  await waitForState(claudeViewer, "finished", claudeRunningAt + 1, 10000);
  await notifications.settle(150, 2500);
  const staleCompletion = notifications.entities.get(`agent:${claudeTerminal.id}`);
  const tasksAfterStale = await fetch(`http://127.0.0.1:${harness.port}/api/tasks`).then(
    (response) => response.json(),
  );
  const staleHot = (tasksAfterStale.tasks || []).find(
    (task) => task.id === `hot:${claudeTerminal.id}`,
  );
  check(
    "generated Claude Stop chain is durably accepted",
    typeof staleHot?.hotSignalKey === "string" &&
      staleHot.hotSignalKey.startsWith("sig."),
    JSON.stringify(staleHot),
  );
  check(
    "stale Claude task metadata recovers one completion card",
    staleCompletion?.type === "work-complete" && staleCompletion?.state === "unread",
    JSON.stringify(staleCompletion),
  );
  check(
    "stale Claude task metadata recovers one hot completion",
    staleHot?.state === "open" && staleHot?.hotType === "completion",
    JSON.stringify(staleHot),
  );

  // A payload-only task ID can survive provider restarts without any launch or
  // lifecycle record. A complete Stop-fenced transcript makes that absence
  // meaningful, but the wake still requires the independent idle footer +
  // trusted PID-map confirmation used for terminal-proven stale metadata.
  await fetch(`http://127.0.0.1:${harness.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${claudeTerminal.id}` }),
  });
  await sleep(2700);
  const phantomStateAt = activityStates(claudeViewer).length;
  claudeViewer.send("busy\r");
  await waitForState(claudeViewer, "running", phantomStateAt, 8000);
  claudeViewer.send("idle\r");
  await claudeViewer.waitFor(/bypass permissions on/, 8000);
  writeClaudePidMap("idle", { statusUpdatedAt: Date.now() - 1000 });
  const malformedFenceResponses = [];
  for (const malformedFence of [null, "", false]) {
    malformedFenceResponses.push(
      await fetch(claudeSignalUrl("stop"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hook_event_name: "Stop",
          session_id: CLAUDE_SESSION_ID,
          transcript_path: claudeTranscript,
          cwd: os.homedir(),
          background_tasks: [{ id: "bgtask003", status: "running" }],
          session_crons: [],
          _report_viewer_transcript_bytes: malformedFence,
          last_assistant_message: "Continuing automatically.",
        }),
      }),
    );
  }
  await sleep(200);
  const tasksAfterMalformedFences = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "non-numeric Claude transcript fences remain fail-closed",
    malformedFenceResponses.every((response) => response.ok) &&
      activityStates(claudeViewer).at(-1) === "running" &&
      !(tasksAfterMalformedFences.tasks || []).some(
        (task) => task.id === `hot:${claudeTerminal.id}`,
      ),
    JSON.stringify({
      statuses: malformedFenceResponses.map((response) => response.status),
      states: activityStates(claudeViewer),
      tasks: tasksAfterMalformedFences.tasks,
    }),
  );
  const phantomStopPayload = JSON.stringify({
    hook_event_name: "Stop",
    session_id: CLAUDE_SESSION_ID,
    transcript_path: claudeTranscript,
    cwd: os.homedir(),
    background_tasks: [{ id: "bgtask003", status: "running" }],
    session_crons: [],
    last_assistant_message: "Implemented and verified the requested change.",
  });
  const phantomStopOutput = execFileSync(agentStop, [], {
    input: phantomStopPayload,
    env: {
      ...process.env,
      REPORT_VIEWER_SIGNAL_URL:
        `http://127.0.0.1:${harness.port}/api/terminals/${claudeTerminal.id}/signal`,
      REPORT_VIEWER_AGENT_INVOCATION_TOKEN: claudeInvocationToken,
      REPORT_VIEWER_SIGNAL_SPOOL_DIR: path.join(
        harness.stateDir,
        "signal-spool",
      ),
    },
    encoding: "utf8",
  });
  await waitForState(claudeViewer, "finished", phantomStateAt, 10000);
  const tasksAfterPhantom = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const phantomHot = (tasksAfterPhantom.tasks || []).find(
    (task) => task.id === `hot:${claudeTerminal.id}`,
  );
  check(
    "Claude phantom background task generated Stop chain is accepted",
    phantomStopOutput === "",
    JSON.stringify(phantomStopOutput),
  );
  check(
    "complete transcript orphan recovers one exact-signal hot completion",
    phantomHot?.state === "open" &&
      phantomHot?.hotType === "completion" &&
      typeof phantomHot?.hotSignalKey === "string" &&
      phantomHot.hotSignalKey.startsWith("sig."),
    JSON.stringify(phantomHot),
  );

  // A canonical launch in the current provider epoch remains authoritative.
  // Even when a terminal record appears after this Stop's transcript fence,
  // it cannot retroactively create a wake for the earlier boundary.
  await fetch(`http://127.0.0.1:${harness.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${claudeTerminal.id}` }),
  });
  await sleep(2700); // leave the prior exact-signal stale-screen fence
  claudeViewer.send("busy\r");
  await waitForState(claudeViewer, "running", claudeRunningAt + 1, 8000);
  claudeViewer.send("idle\r");
  await sleep(300);
  const firesBeforeLiveTask = harness.osFires().length;
  fs.appendFileSync(
    claudeTranscript,
    JSON.stringify({
      type: "user",
      sessionId: CLAUDE_SESSION_ID,
      timestamp: new Date().toISOString(),
      toolUseResult: { backgroundTaskId: "terminal-after-stop" },
    }) + "\n",
  );
  const liveTaskBoundary = fs.statSync(claudeTranscript).size;
  fs.appendFileSync(
    claudeTranscript,
    JSON.stringify({
      type: "queue-operation",
      operation: "remove",
      sessionId: CLAUDE_SESSION_ID,
      content: taskNotification(
        CLAUDE_SESSION_ID,
        "terminal-after-stop",
        "completed",
      ),
    }) + "\n",
  );
  const liveTaskStop = await fetch(claudeSignalUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      session_id: CLAUDE_SESSION_ID,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      background_tasks: [{ id: "terminal-after-stop", status: "pending" }],
      session_crons: [],
      _report_viewer_transcript_bytes: liveTaskBoundary,
      last_assistant_message: "Continuing automatically.",
    }),
  });
  writeClaudePidMap("idle");
  await sleep(3200);
  const tasksAfterLive = await fetch(`http://127.0.0.1:${harness.port}/api/tasks`).then(
    (response) => response.json(),
  );
  check("Claude unresolved background task Stop is accepted", liveTaskStop.ok);
  check(
    "task terminal evidence after the captured Stop boundary remains running",
    activityStates(claudeViewer).at(-1) === "running",
    JSON.stringify(activityStates(claudeViewer)),
  );
  check(
    "unresolved Claude task creates neither alert nor hot completion",
    harness.osFires().length === firesBeforeLiveTask &&
      !(tasksAfterLive.tasks || []).some((task) => task.id === `hot:${claudeTerminal.id}`),
    JSON.stringify({ fires: harness.osFires(), tasks: tasksAfterLive.tasks }),
  );

  // A direct user dependency is independently actionable. It must surface as
  // waiting even when a real background task is also present; autonomous
  // wording above remains running.
  fs.appendFileSync(
    claudeTranscript,
    JSON.stringify({
      type: "user",
      sessionId: CLAUDE_SESSION_ID,
      timestamp: new Date().toISOString(),
      toolUseResult: {
        status: "async_launched",
        taskId: "waiting-live-workflow",
      },
    }) + "\n",
  );
  const waitingWithWorkAt = activityStates(claudeViewer).length;
  const waitingWithWorkStop = await fetch(claudeSignalUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      session_id: CLAUDE_SESSION_ID,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      background_tasks: [{ id: "waiting-live-workflow", status: "running" }],
      session_crons: [],
      _report_viewer_transcript_bytes: fs.statSync(claudeTranscript).size,
      last_assistant_message:
        "No further action needed from me here; I'm holding on your call for the two open items.",
    }),
  });
  await waitForState(claudeViewer, "waiting", waitingWithWorkAt, 8000);
  const tasksAfterWaitingWithWork = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const waitingWithWorkHot = (tasksAfterWaitingWithWork.tasks || []).find(
    (task) => task.id === `hot:${claudeTerminal.id}`,
  );
  check(
    "Claude input request with live background work is accepted",
    waitingWithWorkStop.ok,
  );
  check(
    "explicit user dependency outranks live background work",
    waitingWithWorkHot?.state === "open" &&
      waitingWithWorkHot?.hotType === "waiting-for-input",
    JSON.stringify(waitingWithWorkHot),
  );
  await fetch(`http://127.0.0.1:${harness.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${claudeTerminal.id}` }),
  });

  // Exact transcript proof must also avoid a permanent green hold when the
  // independent PID-map record says `shell` while the root footer is idle.
  // That status can describe a leftover/background child, so after two bounded
  // rechecks fall back to the ordinary quiet settle. Fresh definite provider
  // work or continued output can still re-arm it because the session is live.
  await sleep(2700);
  claudeViewer.send("busy\r");
  await claudeViewer.waitFor(/Thinking… \(2s\)/, 8000);
  claudeViewer.send("idle\r");
  await claudeViewer.waitFor(/bypass permissions on/, 8000);
  const claudePid = Number(fs.readFileSync(claudePidPath, "utf8"));
  writeClaudePidMap("shell");
  // Arm an old/interrupted-looking repaint before the exact Stop. It lands
  // later, during the persisted fallback, without any newer terminal input.
  claudeViewer.send("arm-interrupted\r");
  await sleep(100);
  const fallbackStopResponse = await fetch(claudeSignalUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      session_id: CLAUDE_SESSION_ID,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      background_tasks: [{ id: "stale-workflow", status: "pending" }],
      session_crons: [],
      _report_viewer_transcript_bytes: fs.statSync(claudeTranscript).size,
      last_assistant_message: "Implemented and verified the requested change.",
    }),
  });
  const { terminal: fallbackTerminal } =
    await waitForPendingMode(
      harness.stateDir,
      claudeTerminal.id,
      "stale-background-fallback",
    );
  check(
    "ambiguous shell status enters the bounded stale-Stop fallback",
    fallbackTerminal?.agentDonePendingMode === "stale-background-fallback",
    JSON.stringify(fallbackTerminal),
  );
  await claudeViewer.waitFor(/Interrupted/, 8000);
  await sleep(700);
  const interruptedFallbackRegistry = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"),
  );
  const interruptedFallbackTerminal = interruptedFallbackRegistry.terminals?.find(
    (entry) => entry.id === claudeTerminal.id,
  );
  check(
    "an interrupted footer cannot discard a pending exact Stop fallback",
    interruptedFallbackTerminal?.activity?.state === "running" &&
      interruptedFallbackTerminal?.agentDonePendingMode ===
        "stale-background-fallback",
    JSON.stringify(interruptedFallbackTerminal),
  );
  writeClaudePidMap("busy");
  await sleep(5500);
  const tasksAfterFreshProviderWork = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "fresh busy provider status cancels stale-background fallback without a false completion",
    activityStates(claudeViewer).at(-1) === "running" &&
      !(tasksAfterFreshProviderWork.tasks || []).some(
        (task) => task.id === `hot:${claudeTerminal.id}`,
      ),
    JSON.stringify({
      states: activityStates(claudeViewer),
      tasks: tasksAfterFreshProviderWork.tasks,
      logs: harness.logs().slice(-4000),
    }),
  );

  // Drive another uncorroborated stale Stop and crash specifically during its
  // persisted fallback window. The restarted server must resume the remaining
  // delay and publish exactly one completion.
  claudeViewer.send("busy\r");
  await sleep(500);
  claudeViewer.send("idle\r");
  await sleep(500);
  fs.rmSync(path.join(claudeConfig, "sessions", `${claudePid}.json`), {
    force: true,
  });
  const restartFallbackStopResponse = await fetch(claudeSignalUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      session_id: CLAUDE_SESSION_ID,
      transcript_path: claudeTranscript,
      cwd: os.homedir(),
      background_tasks: [{ id: "stale-workflow", status: "pending" }],
      session_crons: [],
      _report_viewer_transcript_bytes: fs.statSync(claudeTranscript).size,
      last_assistant_message: "Implemented and verified the requested change.",
    }),
  });
  const { terminal: restartFallbackTerminal } = await waitForPendingMode(
    harness.stateDir,
    claudeTerminal.id,
    "stale-background-fallback",
  );
  check(
    "second uncorroborated Stop reaches the persisted fallback before restart",
    restartFallbackTerminal?.agentDonePendingMode ===
      "stale-background-fallback",
  );
  // Refresh the ambiguous record after the fallback starts so the post-restart
  // expiry exercises the fallback predicate, not merely its freshness guard.
  writeClaudePidMap("shell");
  harness.kill9();
  await Promise.race([claudeViewer.closed, sleep(2000)]);
  await harness.start();
  const fallbackViewer = await connectTerminal(harness.port, claudeTerminal.id);
  await waitForState(fallbackViewer, "finished", 0, 15000);
  const tasksAfterFallback = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "stale Claude metadata with ambiguous or unavailable provider evidence is accepted",
    fallbackStopResponse.ok && restartFallbackStopResponse.ok,
  );
  check(
    "fresh shell status remains ambiguous when the restarted fallback expires",
    activityStates(fallbackViewer).at(-1) === "finished" &&
      (tasksAfterFallback.tasks || []).find(
        (task) => task.id === `hot:${claudeTerminal.id}`,
      )?.hotType === "completion",
    JSON.stringify(tasksAfterFallback.tasks),
  );
  fallbackViewer.close();

  await notifications.close();
  viewer.close();

  // A crash during the short Stop/footer fence must resume that exact pending
  // completion from terminals.json. The provider process survives in ptyhost;
  // reconnecting after boot should receive exactly one completion.
  const restartTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const beforeRestartViewer = await connectTerminal(harness.port, restartTerminal.id);
  await beforeRestartViewer.settle(300, 5000);
  beforeRestartViewer.send("codex\r");
  await beforeRestartViewer.waitFor(/Working/, 8000);
  await waitForState(beforeRestartViewer, "running");
  const restartInvocationToken = fs.readFileSync(invocationTokenPath, "utf8");
  beforeRestartViewer.send("idle\r");
  await beforeRestartViewer.waitFor(/Context 68% left/, 8000);
  const firesBeforeRestart = harness.osFires().length;
  const restartStopResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${restartTerminal.id}/signal?type=codex-stop&invocation=${encodeURIComponent(restartInvocationToken)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        turn_id: "root-restart-boundary",
        last_assistant_message: "Finished immediately before the server restart.",
      }),
    },
  );
  harness.kill9();
  await Promise.race([beforeRestartViewer.closed, sleep(2000)]);
  await harness.start();

  const afterRestartViewer = await connectTerminal(harness.port, restartTerminal.id);
  await waitForState(afterRestartViewer, "finished", 0, 10000);
  const afterRestartNotifications = await connectNotif(harness.port);
  await afterRestartNotifications.hello({
    subscriptions: [{ widgetId: "agent", criteria: { source: "agent" } }],
    focused: false,
  });
  await afterRestartNotifications.settle(150, 2500);
  const restartCompletion = afterRestartNotifications.entities.get(
    `agent:${restartTerminal.id}`,
  );
  check("pre-restart root Stop is accepted", restartStopResponse.ok);
  check(
    "pending root completion survives a server restart",
    restartCompletion?.type === "work-complete" &&
      restartCompletion?.state === "unread",
    JSON.stringify(
      restartCompletion && {
        type: restartCompletion.type,
        state: restartCompletion.state,
      },
    ),
  );
  check(
    "restart recovery fires that completion exactly once",
    harness.osFires().length === firesBeforeRestart + 1 &&
      harness.osFires().at(-1)?.title === "Work completed",
    JSON.stringify(harness.osFires()),
  );
  await afterRestartNotifications.close();
  afterRestartViewer.close();

  // A live provider can return to zsh inside the short exact-Stop fence. The
  // precmd marker is authoritative provider-exit proof and must consume that
  // durable pending Stop as completion before ordinary lifecycle cleanup can
  // clear it and settle the terminal to idle.
  const precmdExitTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const precmdExitViewer = await connectTerminal(
    harness.port,
    precmdExitTerminal.id,
  );
  await precmdExitViewer.settle(300, 5000);
  precmdExitViewer.send("claude\r");
  await precmdExitViewer.waitFor(/Thinking/, 8000);
  await waitForState(precmdExitViewer, "running");
  const precmdExitInvocation = fs.readFileSync(
    claudeInvocationTokenPath,
    "utf8",
  );
  precmdExitViewer.send("arm-exit-stale\r");
  await sleep(20);
  const precmdExitStartedAt = Date.now();
  const precmdExitStop = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${precmdExitTerminal.id}/signal?type=stop` +
      `&invocation=${encodeURIComponent(precmdExitInvocation)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        background_tasks: [],
        session_crons: [],
        last_assistant_message: "Finished and returning to the shell.",
      }),
    },
  );
  await waitForState(precmdExitViewer, "finished", 0, 5000);
  const precmdExitElapsedMs = Date.now() - precmdExitStartedAt;
  const precmdExitTasks = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const precmdExitRegistry = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"),
  ).terminals?.find((entry) => entry.id === precmdExitTerminal.id);
  check("live precmd exit fixture accepts an exact pending Stop", precmdExitStop.ok);
  check(
    "live precmd provider exit consumes pending Stop as one completion",
    precmdExitElapsedMs < 2200 &&
      precmdExitRegistry?.agentDonePendingAt == null &&
      precmdExitRegistry?.agentResume?.foregroundActive === false &&
      (precmdExitTasks.tasks || []).some(
        (task) =>
          task.id === `hot:${precmdExitTerminal.id}` &&
          task.hotType === "completion",
      ),
    JSON.stringify({
      elapsedMs: precmdExitElapsedMs,
      registry: precmdExitRegistry,
      tasks: precmdExitTasks.tasks,
    }),
  );
  precmdExitViewer.close();

  // The Stop WAL is gone once its pending confirmation is durable. If the
  // provider exits during that fence and the HOT-task flush fails, precmd must
  // preserve/re-arm the pending marker through lifecycle cleanup so a restart
  // can finish the exact completion instead of losing its only durable record.
  const failedPrecmdTerminal = await harness.createTerminal({
    cols: 100,
    rows: 24,
  });
  const failedPrecmdViewer = await connectTerminal(
    harness.port,
    failedPrecmdTerminal.id,
  );
  await failedPrecmdViewer.settle(300, 5000);
  failedPrecmdViewer.send("claude\r");
  await failedPrecmdViewer.waitFor(/Thinking/, 8000);
  await waitForState(failedPrecmdViewer, "running");
  const failedPrecmdInvocation = fs.readFileSync(
    claudeInvocationTokenPath,
    "utf8",
  );
  const failPrecmdTaskSaves = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks/_test/fail-saves`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ count: 100 }),
    },
  );
  failedPrecmdViewer.send("arm-exit-stale\r");
  await sleep(20);
  const failedPrecmdStop = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${failedPrecmdTerminal.id}/signal?type=stop` +
      `&invocation=${encodeURIComponent(failedPrecmdInvocation)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Stop",
        background_tasks: [],
        session_crons: [],
        last_assistant_message: "Finished before a failed provider-exit flush.",
      }),
    },
  );
  const failedPrecmdExitDeadline = Date.now() + 5000;
  let failedPrecmdRegistry = null;
  while (Date.now() < failedPrecmdExitDeadline) {
    failedPrecmdRegistry = JSON.parse(
      fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"),
    ).terminals?.find((entry) => entry.id === failedPrecmdTerminal.id);
    if (
      failedPrecmdRegistry?.agentResume?.foregroundActive === false &&
      Number.isFinite(failedPrecmdRegistry?.agentDonePendingAt)
    ) {
      break;
    }
    await sleep(25);
  }
  const failedPrecmdDiskTask = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "tasks.json"), "utf8"),
  ).items?.find((item) => item.id === `hot:${failedPrecmdTerminal.id}`);
  check(
    "precmd task-flush failure preserves the ACKed pending completion",
    failPrecmdTaskSaves.ok &&
      failedPrecmdStop.ok &&
      failedPrecmdRegistry?.agentResume?.foregroundActive === false &&
      Number.isFinite(failedPrecmdRegistry?.agentDonePendingAt) &&
      !failedPrecmdDiskTask,
    JSON.stringify({
      registry: failedPrecmdRegistry,
      task: failedPrecmdDiskTask,
    }),
  );
  const failedPrecmdPendingEpisodeTs =
    failedPrecmdRegistry?.agentDonePendingEpisodeTs;
  const failedPrecmdPendingMtimeMs =
    failedPrecmdRegistry?.agentDonePendingSpoolMtimeMs;
  harness.kill9();
  await Promise.race([failedPrecmdViewer.closed, sleep(1500)]);
  await harness.start();
  const failedPrecmdAfterRestart = await connectTerminal(
    harness.port,
    failedPrecmdTerminal.id,
  );
  await waitForState(failedPrecmdAfterRestart, "finished", 0, 10000);
  const failedPrecmdTasks = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const failedPrecmdRecoveredRegistry = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"),
  ).terminals?.find((entry) => entry.id === failedPrecmdTerminal.id);
  const failedPrecmdRecoveredTasks = (failedPrecmdTasks.tasks || []).filter(
    (task) =>
      task.id === `hot:${failedPrecmdTerminal.id}` &&
      task.hotType === "completion",
  );
  const failedPrecmdRecoveredTask = failedPrecmdRecoveredTasks[0] || null;
  check(
    "restart finalizes the preserved precmd completion exactly once",
    failedPrecmdRecoveredRegistry?.agentDonePendingAt == null &&
      Number.isFinite(failedPrecmdPendingEpisodeTs) &&
      Number.isFinite(failedPrecmdPendingMtimeMs) &&
      failedPrecmdRecoveredTasks.length === 1 &&
      failedPrecmdRecoveredTask?.hotEpisodeTs ===
        failedPrecmdPendingEpisodeTs &&
      failedPrecmdRecoveredTask?.hotSignalMtimeMs ===
        failedPrecmdPendingMtimeMs,
    JSON.stringify({
      pendingEpisodeTs: failedPrecmdPendingEpisodeTs,
      pendingMtimeMs: failedPrecmdPendingMtimeMs,
      registry: failedPrecmdRecoveredRegistry,
      task: failedPrecmdRecoveredTask,
    }),
  );
  failedPrecmdAfterRestart.close();

  // A live ptyhost link can drop while an exact Stop confirmation is pending.
  // The daemon keeps capturing, so the provider's later precmd is first seen in
  // the reconnect HISTORY splice. That exit proof must preserve and rehydrate
  // the pending confirmation rather than clearing its sole durable marker.
  const ptyhostExitTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const ptyhostExitViewer = await connectTerminal(
    harness.port,
    ptyhostExitTerminal.id,
  );
  await ptyhostExitViewer.settle(300, 5000);
  ptyhostExitViewer.send("claude\r");
  await ptyhostExitViewer.waitFor(/Thinking/, 8000);
  await waitForState(ptyhostExitViewer, "running");
  const ptyhostExitInvocation = fs.readFileSync(
    claudeInvocationTokenPath,
    "utf8",
  );
  const ptyhostExitUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${ptyhostExitTerminal.id}/signal?type=${type}` +
    `&invocation=${encodeURIComponent(ptyhostExitInvocation)}`;
  const ptyhostExitSessionStart = await fetch(
    ptyhostExitUrl("claude-session-start"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "SessionStart",
        session_id: PTYHOST_EXIT_CLAUDE_SESSION_ID,
        transcript_path: ptyhostExitClaudeTranscript,
        cwd: os.homedir(),
        source: "startup",
        model: "claude-opus-4-8",
        permission_mode: "bypassPermissions",
      }),
    },
  );
  writeClaudePidMap("working", {
    sessionId: PTYHOST_EXIT_CLAUDE_SESSION_ID,
  });
  ptyhostExitViewer.send("arm-exit-stale\r");
  await sleep(20);
  const ptyhostExitStop = await fetch(ptyhostExitUrl("stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "Stop",
      session_id: PTYHOST_EXIT_CLAUDE_SESSION_ID,
      transcript_path: ptyhostExitClaudeTranscript,
      cwd: os.homedir(),
      background_tasks: [{ id: "ptyhost-exit-task", status: "pending" }],
      session_crons: [],
      _report_viewer_transcript_bytes: fs.statSync(
        ptyhostExitClaudeTranscript,
      ).size,
      last_assistant_message: "Implemented and verified the requested change.",
    }),
  });
  const dropPtyhostLink = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks/_test/drop-ptyhost-link`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: ptyhostExitTerminal.id }),
    },
  );
  await waitForState(ptyhostExitViewer, "finished", 0, 10000);
  const ptyhostExitTasks = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const ptyhostExitRegistry = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"),
  ).terminals?.find((entry) => entry.id === ptyhostExitTerminal.id);
  check(
    "ptyhost HISTORY exit fixture binds and drops the live daemon link",
    ptyhostExitSessionStart.ok && ptyhostExitStop.ok && dropPtyhostLink.ok,
  );
  check(
    "ptyhost HISTORY provider exit preserves and releases the pending completion",
    ptyhostExitRegistry?.agentResume?.foregroundActive === false &&
      (ptyhostExitTasks.tasks || []).some(
        (task) =>
          task.id === `hot:${ptyhostExitTerminal.id}` &&
          task.hotType === "completion",
      ),
    JSON.stringify({
      registry: ptyhostExitRegistry,
      tasks: ptyhostExitTasks.tasks,
    }),
  );
  ptyhostExitViewer.close();

  const cursorTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const cursorViewer = await connectTerminal(harness.port, cursorTerminal.id);
  await cursorViewer.settle(700, 10000);
  const cursorFiresBefore = harness.osFires().length;
  cursorViewer.send("agent\r");
  await cursorViewer.waitFor(/Working/, 8000);
  const cursorRunningAt = await waitForState(cursorViewer, "running");
  const cursorInvocationToken = fs.readFileSync(cursorInvocationTokenPath, "utf8");
  const cursorSignalUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${cursorTerminal.id}/signal?type=${type}&invocation=${encodeURIComponent(cursorInvocationToken)}`;
  const cursorChild = await fetch(cursorSignalUrl("cursor-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "stop",
      agent_id: "bg-1",
      status: "completed",
    }),
  }).then((response) => response.json());
  await sleep(150);
  check("Cursor child stop is ignored", cursorChild.ignored === true);
  check(
    "Cursor child stop leaves the root running",
    activityStates(cursorViewer).slice(cursorRunningAt).at(-1) === "running",
    JSON.stringify(activityStates(cursorViewer)),
  );
  const cursorBackground = await fetch(cursorSignalUrl("cursor-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "stop",
      is_background_agent: true,
      status: "completed",
    }),
  }).then((response) => response.json());
  await sleep(150);
  check("Cursor background-agent stop is ignored", cursorBackground.ignored === true);
  const cursorAborted = await fetch(cursorSignalUrl("cursor-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "stop",
      status: "aborted",
      conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    }),
  }).then((response) => response.json());
  await sleep(150);
  check("Cursor aborted stop is ignored", cursorAborted.ignored === true);
  // An aborted root stop stays ignored, but it is the turn's structured end
  // (agent-activity.js isCursorAbortedRootStop): here the current invocation's,
  // with no conversation bound yet.
  const unboundAbortHook = (await agentStateOf(cursorTerminal.id)).agentHook;
  check(
    "an aborted Cursor stop of the current invocation, no conversation bound yet, records idle/aborted",
    unboundAbortHook?.state === "idle" && unboundAbortHook.origin === "aborted" && unboundAbortHook.current === true,
    JSON.stringify(unboundAbortHook),
  );
  check(
    "ignored Cursor stops create no completion alert",
    harness.osFires().length === cursorFiresBefore,
  );
  cursorViewer.send("idle\r");
  await sleep(250);
  const cursorDone = await fetch(cursorSignalUrl("cursor-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "stop",
      status: "completed",
      conversation_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      last_assistant_message: "Implemented the requested change.",
    }),
  });
  await waitForState(cursorViewer, "finished", cursorRunningAt, 10000);
  check("Cursor completed stop is accepted", cursorDone.ok);
  check(
    "Cursor completed stop emits the work-complete alert",
    harness.osFires().length > cursorFiresBefore,
  );
  const cursorTasksAfterFinish = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "Cursor completed stop opens a hot completion",
    (cursorTasksAfterFinish.tasks || []).some(
      (task) =>
        task.id === `hot:${cursorTerminal.id}` &&
        task.hotType === "completion" &&
        task.state === "open",
    ),
    JSON.stringify(cursorTasksAfterFinish.tasks),
  );
  // An aborted stop must pass the route's provenance to leave a record: a
  // hook with no invocation (the current one's token is set) leaves none.
  const abortedCursorStop = (url, conversationId) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hook_event_name: "stop", status: "aborted", conversation_id: conversationId }),
    }).then((response) => response.json());
  const hookBeforeUnscopedAbort = (await agentStateOf(cursorTerminal.id)).agentHook;
  const unscopedAbort = await abortedCursorStop(
    `http://127.0.0.1:${harness.port}/api/terminals/${cursorTerminal.id}/signal?type=cursor-stop`,
    "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  );
  const hookAfterUnscopedAbort = (await agentStateOf(cursorTerminal.id)).agentHook;
  check(
    "an aborted Cursor stop without the current invocation is ignored and leaves the hooks-first record as it was",
    unscopedAbort.ignored === true && hookBeforeUnscopedAbort?.state === "finished" &&
      JSON.stringify(hookAfterUnscopedAbort) === JSON.stringify(hookBeforeUnscopedAbort),
    JSON.stringify({ before: hookBeforeUnscopedAbort, after: hookAfterUnscopedAbort }),
  );
  const cursorEmptySubmit = await fetch(cursorSignalUrl("cursor-submit"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "beforeSubmitPrompt",
      prompt: "   ",
    }),
  }).then((response) => response.json());
  check("empty Cursor beforeSubmitPrompt is ignored", cursorEmptySubmit.ignored === true);
  const cursorChildSubmit = await fetch(cursorSignalUrl("cursor-submit"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "beforeSubmitPrompt",
      agent_id: "bg-1",
      prompt: "child should not clear",
    }),
  }).then((response) => response.json());
  check("Cursor child beforeSubmitPrompt is ignored", cursorChildSubmit.ignored === true);
  const cursorSubmit = await fetch(cursorSignalUrl("cursor-submit"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "beforeSubmitPrompt",
      prompt: "please also update the tests",
    }),
  }).then((response) => response.json());
  check("Cursor beforeSubmitPrompt is accepted", cursorSubmit.ok === true);
  const cursorTasksAfterSubmit = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "Cursor beforeSubmitPrompt clears the hot completion",
    !(cursorTasksAfterSubmit.tasks || []).some(
      (task) => task.id === `hot:${cursorTerminal.id}` && task.state === "open",
    ),
    JSON.stringify(cursorTasksAfterSubmit.tasks),
  );
  cursorViewer.close();

  // Once a lifecycle bound a conversation, an aborted stop must also be that
  // conversation's to leave a record: a nested cursor-agent run (its own
  // conversation, the root's token inherited) leaves none. A terminal of its
  // own, bound through its root's SessionStart to a fixture Cursor store, and
  // removed before the restart below.
  const boundCursorTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const boundCursorViewer = await connectTerminal(harness.port, boundCursorTerminal.id);
  await boundCursorViewer.settle(700, 10000);
  boundCursorViewer.send("agent\r");
  await boundCursorViewer.waitFor(/Working/, 8000);
  await waitForState(boundCursorViewer, "running");
  const boundCursorToken = fs.readFileSync(cursorInvocationTokenPath, "utf8");
  const boundCursorUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${boundCursorTerminal.id}/signal?type=${type}&invocation=${encodeURIComponent(boundCursorToken)}`;
  const boundStore = path.join(cursorChatRoot, "fixture-workspace", CURSOR_BOUND_ID, "store.db");
  fs.mkdirSync(path.dirname(boundStore), { recursive: true });
  fs.writeFileSync(boundStore, "fixture store\n");
  const boundCursorPost = (type, body) =>
    fetch(boundCursorUrl(type), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(async (response) => ({ status: response.status, ...(await response.json()) }));
  const boundStart = await boundCursorPost("cursor-session-start", {
    hook_event_name: "sessionStart",
    conversation_id: CURSOR_BOUND_ID,
  });
  const boundSubmit = await boundCursorPost("cursor-submit", {
    hook_event_name: "beforeSubmitPrompt",
    conversation_id: CURSOR_BOUND_ID,
    prompt: "sort the fixture list",
  });
  const hookBeforeForeignAbort = (await agentStateOf(boundCursorTerminal.id)).agentHook;
  const foreignAbort = await abortedCursorStop(boundCursorUrl("cursor-stop"), "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  const hookAfterForeignAbort = (await agentStateOf(boundCursorTerminal.id)).agentHook;
  check(
    "a foreign-conversation aborted Cursor stop (the bound one is another) is ignored and leaves the hooks-first record as it was",
    boundStart.status === 200 && boundSubmit.status === 200 && foreignAbort.ignored === true &&
      hookBeforeForeignAbort?.state === "running" && hookBeforeForeignAbort.origin === "submit" &&
      JSON.stringify(hookAfterForeignAbort) === JSON.stringify(hookBeforeForeignAbort),
    JSON.stringify({ boundStart, boundSubmit, before: hookBeforeForeignAbort, after: hookAfterForeignAbort }),
  );
  const boundAbortAt = Date.now();
  const boundAbort = await abortedCursorStop(boundCursorUrl("cursor-stop"), CURSOR_BOUND_ID.toUpperCase());
  const boundAbortHook = (await agentStateOf(boundCursorTerminal.id)).agentHook;
  check(
    "the bound conversation's aborted Cursor stop (its id in any case) is ignored but records idle/aborted",
    boundAbort.ignored === true && boundAbortHook?.state === "idle" && boundAbortHook.origin === "aborted" &&
      boundAbortHook.current === true && boundAbortHook.at >= boundAbortAt,
    JSON.stringify(boundAbortHook),
  );
  boundCursorViewer.close();
  await harness.deleteTerminal(boundCursorTerminal.id);

  const CURSOR_SETTLE_MS = 3500;
  await harness.restart({
    REPORT_VIEWER_CURSOR_TURN_SETTLE_MS: String(CURSOR_SETTLE_MS),
  });
  const settleTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const settleViewer = await connectTerminal(harness.port, settleTerminal.id);
  await settleViewer.settle(700, 10000);
  const settleFiresBefore = harness.osFires().length;
  settleViewer.send("agent\r");
  await settleViewer.waitFor(/Working/, 8000);
  const settleRunningAt = await waitForState(settleViewer, "running");
  const settleInvocationToken = fs.readFileSync(cursorInvocationTokenPath, "utf8");
  const settleSignalUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${settleTerminal.id}/signal?type=${type}&invocation=${encodeURIComponent(settleInvocationToken)}`;
  const settleStopBody = {
    hook_event_name: "stop",
    status: "completed",
    conversation_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    last_assistant_message: "Continuing the same conversation.",
  };
  const postCursorStop = (body) =>
    fetch(settleSignalUrl("cursor-stop"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await postCursorStop(settleStopBody);
  await sleep(400);
  await postCursorStop(settleStopBody);
  await sleep(1000);
  check(
    "rapid Cursor stops stay running during the turn-settle window",
    activityStates(settleViewer).slice(settleRunningAt).at(-1) === "running",
    JSON.stringify(activityStates(settleViewer)),
  );
  check(
    "rapid Cursor stops do not alert during the turn-settle window",
    harness.osFires().length === settleFiresBefore,
  );
  await sleep(CURSOR_SETTLE_MS + 500);
  check(
    "a still-busy Cursor footer rearms settle instead of finishing",
    activityStates(settleViewer).slice(settleRunningAt).at(-1) === "running",
    JSON.stringify(activityStates(settleViewer)),
  );
  check(
    "a still-busy Cursor footer does not alert when settle expires",
    harness.osFires().length === settleFiresBefore,
  );
  // Typing "idle" is a submitted line, so it cancels the in-flight settle the
  // same way a real follow-up would. Paint the idle footer, then Stop again so
  // confirmation reads a settled conversation rather than a stale Working line.
  settleViewer.send("idle\r");
  await settleViewer.waitFor(/Context 68% left/, 8000);
  await postCursorStop(settleStopBody);
  await waitForState(settleViewer, "finished", settleRunningAt, CURSOR_SETTLE_MS + 4000);
  check(
    "Cursor conversation settle emits one work-complete alert",
    harness.osFires().length === settleFiresBefore + 1,
    JSON.stringify(harness.osFires().slice(settleFiresBefore)),
  );
  const settleTasksAfterFirst = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const settleHot = (settleTasksAfterFirst.tasks || []).find(
    (task) => task.id === `hot:${settleTerminal.id}`,
  );
  check(
    "first settled Cursor finish opens one hot completion",
    settleHot?.hotType === "completion" && settleHot?.state === "open",
    JSON.stringify(settleHot),
  );
  const settleFinishedAt = activityStates(settleViewer).lastIndexOf("finished");
  await postCursorStop({
    ...settleStopBody,
    last_assistant_message: "Auto-injected follow-up in the same conversation.",
  });
  await sleep(CURSOR_SETTLE_MS + 500);
  const settleTasksAfterAuto = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const settleHotAfterAuto = (settleTasksAfterAuto.tasks || []).find(
    (task) => task.id === `hot:${settleTerminal.id}`,
  );
  check(
    "a later Cursor stop without a user follow-up does not emit a second alert",
    harness.osFires().length === settleFiresBefore + 1,
    JSON.stringify(harness.osFires().slice(settleFiresBefore)),
  );
  check(
    "a later Cursor stop without a user follow-up keeps the same hot loop",
    settleHotAfterAuto?.id === settleHot?.id &&
      settleHotAfterAuto?.state === "open" &&
      settleHotAfterAuto?.hotType === "completion",
    JSON.stringify(settleHotAfterAuto),
  );
  settleViewer.send("next turn please\r");
  await waitForState(settleViewer, "running", settleFinishedAt, 8000);
  const settleTasksAfterFollowup = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "a typed Cursor follow-up clears the hot completion",
    !(settleTasksAfterFollowup.tasks || []).some(
      (task) => task.id === `hot:${settleTerminal.id}` && task.state === "open",
    ),
    JSON.stringify(settleTasksAfterFollowup.tasks),
  );
  await postCursorStop({
    ...settleStopBody,
    last_assistant_message: "Another turn in the same conversation.",
  });
  await waitForState(settleViewer, "finished", settleFinishedAt + 1, CURSOR_SETTLE_MS + 4000);
  const settleTasksAfterSecond = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  const settleHotAfter = (settleTasksAfterSecond.tasks || []).find(
    (task) => task.id === `hot:${settleTerminal.id}`,
  );
  check(
    "the next settled Cursor turn after a follow-up alerts again",
    harness.osFires().length === settleFiresBefore + 2,
    JSON.stringify(harness.osFires().slice(settleFiresBefore)),
  );
  check(
    "the next settled Cursor turn after a follow-up opens a fresh hot completion",
    settleHotAfter?.hotType === "completion" &&
      settleHotAfter?.state === "open" &&
      Array.isArray(settleHotAfter?.log) &&
      settleHotAfter.log.some((entry) => entry.event === "hot-open") &&
      !settleHotAfter.log.some((entry) => entry.event === "hot-quiet"),
    JSON.stringify(settleHotAfter?.log),
  );
  settleViewer.close();

  const fastTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const fastViewer = await connectTerminal(harness.port, fastTerminal.id);
  await fastViewer.settle(700, 10000);
  const fastFiresBefore = harness.osFires().length;
  fastViewer.send("agent\r");
  await fastViewer.waitFor(/Working/, 8000);
  const fastRunningAt = await waitForState(fastViewer, "running");
  const fastInvocationToken = fs.readFileSync(cursorInvocationTokenPath, "utf8");
  const fastSignalUrl = (type) =>
    `http://127.0.0.1:${harness.port}/api/terminals/${fastTerminal.id}/signal?type=${type}&invocation=${encodeURIComponent(fastInvocationToken)}`;
  fastViewer.send("idle\r");
  await fastViewer.waitFor(/Context 68% left/, 8000);
  const fastStopStartedAt = Date.now();
  await fetch(fastSignalUrl("cursor-stop"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      hook_event_name: "stop",
      status: "completed",
      conversation_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      last_assistant_message: "Quick answer.",
    }),
  });
  await waitForState(fastViewer, "finished", fastRunningAt, 5000);
  const fastElapsedMs = Date.now() - fastStopStartedAt;
  const fastTasks = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "an already-idle Cursor stop publishes before the auto-turn coalesce window",
    fastElapsedMs < CURSOR_SETTLE_MS &&
      harness.osFires().length === fastFiresBefore + 1 &&
      (fastTasks.tasks || []).some(
        (task) =>
          task.id === `hot:${fastTerminal.id}` &&
          task.hotType === "completion" &&
          task.state === "open",
      ),
    JSON.stringify({
      elapsedMs: fastElapsedMs,
      settleMs: CURSOR_SETTLE_MS,
      fires: harness.osFires().slice(fastFiresBefore),
      tasks: fastTasks.tasks,
    }),
  );
  fastViewer.close();

  const leftoverTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const leftoverViewer = await connectTerminal(harness.port, leftoverTerminal.id);
  await leftoverViewer.settle(700, 10000);
  leftoverViewer.send("agent\r");
  await leftoverViewer.waitFor(/Working/, 8000);
  const leftoverRunningAt = await waitForState(leftoverViewer, "running");
  const leftoverInvocationToken = fs.readFileSync(cursorInvocationTokenPath, "utf8");
  leftoverViewer.send("short-idle\r");
  await leftoverViewer.waitFor(/Add a follow-up/, 8000);
  const leftoverStopStartedAt = Date.now();
  await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${leftoverTerminal.id}/signal?type=cursor-stop&invocation=${encodeURIComponent(leftoverInvocationToken)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "stop",
        status: "completed",
        conversation_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        last_assistant_message: "Short turn with leftover Working above the composer.",
      }),
    },
  );
  await waitForState(leftoverViewer, "finished", leftoverRunningAt, 5000);
  const leftoverElapsedMs = Date.now() - leftoverStopStartedAt;
  const leftoverTasks = await fetch(
    `http://127.0.0.1:${harness.port}/api/tasks`,
  ).then((response) => response.json());
  check(
    "a leftover Cursor Working row above Add a follow-up still finishes on the TUI fence",
    leftoverElapsedMs < CURSOR_SETTLE_MS &&
      (leftoverTasks.tasks || []).some(
        (task) =>
          task.id === `hot:${leftoverTerminal.id}` &&
          task.hotType === "completion" &&
          task.state === "open",
      ),
    JSON.stringify({
      elapsedMs: leftoverElapsedMs,
      settleMs: CURSOR_SETTLE_MS,
      tasks: leftoverTasks.tasks,
    }),
  );
  leftoverViewer.close();

  // The prompt-dismissed exit through the REAL /signal route (2026-10-05 stuck
  // waiting-for-input incident): Claude's root Notification(permission_prompt)
  // must reach the activity machine as a DIALOG wait (waitOrigin "prompt") —
  // routed as a turn that ended on a question ("message"), it would turn the
  // screen's dialog wait into a question wait whose answer can never end it.
  // No hook fires on the answer; the screen alone ends it.
  const dialogTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const dialogViewer = await connectTerminal(harness.port, dialogTerminal.id);
  await dialogViewer.settle(300, 5000);
  dialogViewer.send("claude\r");
  await dialogViewer.waitFor(/Thinking/, 8000);
  const dialogRunningAt = await waitForState(dialogViewer, "running");
  const dialogToken = fs.readFileSync(claudeInvocationTokenPath, "utf8");
  const dialogClaudePid = Number(fs.readFileSync(claudePidPath, "utf8"));
  let frameSeq = 0;
  const paintFrame = (frame) =>
    fs.writeFileSync(claudeFramePath, `${++frameSeq} ${dialogClaudePid} ${frame}`);
  // The incident's order: the screen sees the dialog and opens the wait, and
  // Claude's Notification follows (it fires seconds after the dialog mounts).
  paintFrame("dialog");
  await dialogViewer.waitFor(/Do you want to proceed/, 8000);
  const dialogWaitingAt = await waitForState(dialogViewer, "waiting", dialogRunningAt + 1);
  await sleep(400);
  const dialogNotification = await fetch(
    `http://127.0.0.1:${harness.port}/api/terminals/${dialogTerminal.id}/signal` +
      `?type=claude-notification&invocation=${encodeURIComponent(dialogToken)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "Notification",
        session_id: CLAUDE_SESSION_ID,
        notification_type: "permission_prompt",
        message: "Claude needs your permission to use Bash",
      }),
    },
  );
  check("root permission Notification for an on-screen dialog is accepted", dialogNotification.ok);
  dialogViewer.send("1"); // the menu pick: a keystroke, never a submitted line
  await sleep(400);
  paintFrame("answered");
  await dialogViewer.waitFor(/bypass permissions on/, 8000);
  let dialogResumedAt = -1;
  try {
    // Post-signal fence (2.5s) + the 1s debounce span, then the re-sample.
    dialogResumedAt = await waitForState(dialogViewer, "running", dialogWaitingAt + 1, 10000);
  } catch {
    /* reported below */
  }
  const dialogTasks = await fetch(`http://127.0.0.1:${harness.port}/api/tasks`).then(
    (response) => response.json(),
  );
  const dialogHot = (dialogTasks.tasks || []).find(
    (task) => task.id === `hot:${dialogTerminal.id}`,
  );
  check(
    "a dialog answered on screen (no hook) ends the Notification's wait: running, WAKE item cleared",
    dialogResumedAt > dialogWaitingAt &&
      (!dialogHot || dialogHot.state !== "open"),
    JSON.stringify({
      states: activityStates(dialogViewer),
      hot: dialogHot && { state: dialogHot.state, type: dialogHot.hotType },
      log: harness.logs().split("\n").filter((line) => line.includes(dialogTerminal.id)).slice(-8),
    }),
  );
  dialogViewer.close();

  // Claude's root UserPromptSubmit (claude-session-event → type=claude-submit),
  // the 2026-10-06 incident's exact submit: a draft typed before a restart
  // submits with an Enter the server sees as blank, so only Claude's hook knows
  // the prompt was real. The hook also fires for task notifications, scheduled
  // wakeups and every nested `claude` run (same env, same invocation token), so
  // the route accepts it only with a recent server-seen Enter, for the root
  // session id, of the current invocation. Ignored submits never commit an
  // episode, and a nested one never spends the user's Enter.
  const SUBMIT_CLAUDE_SESSION_ID = "5ab3c0de-1111-4222-8333-444455556666";
  const SWITCHED_CLAUDE_SESSION_ID = "5ab3c0de-7777-4888-8999-aaaabbbbcccc";
  const CLEARED_CLAUDE_SESSION_ID = "5ab3c0de-dddd-4eee-8fff-000011112222";
  for (const sessionId of [
    SUBMIT_CLAUDE_SESSION_ID,
    SWITCHED_CLAUDE_SESSION_ID,
    CLEARED_CLAUDE_SESSION_ID,
  ]) {
    fs.writeFileSync(
      path.join(claudeProject, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId }),
        JSON.stringify({ type: "assistant", effort: "xhigh", message: { model: "claude-opus-4-8" }, sessionId }),
      ].join("\n") + "\n",
    );
  }
  const submitTranscript = path.join(claudeProject, `${SUBMIT_CLAUDE_SESSION_ID}.jsonl`);
  const submitTerminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const submitViewer = await connectTerminal(harness.port, submitTerminal.id);
  await submitViewer.settle(300, 5000);
  submitViewer.send("claude\r");
  await submitViewer.waitFor(/Thinking/, 8000);
  const submitRunningAt = await waitForState(submitViewer, "running");
  const submitToken = fs.readFileSync(claudeInvocationTokenPath, "utf8");
  const submitClaudePid = Number(fs.readFileSync(claudePidPath, "utf8"));
  writeClaudePidMap("working", { sessionId: SUBMIT_CLAUDE_SESSION_ID });
  const submitBaseUrl =
    `http://127.0.0.1:${harness.port}/api/terminals/${submitTerminal.id}/signal`;
  const submitUrl = (type, invocation = submitToken) =>
    `${submitBaseUrl}?type=${type}` +
    (invocation == null ? "" : `&invocation=${encodeURIComponent(invocation)}`);
  const postSubmitSignal = async (type, body, invocation) => {
    const response = await fetch(submitUrl(type, invocation), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json().catch(() => ({}))) };
  };
  const submitSessionStart = await postSubmitSignal("claude-session-start", {
    hook_event_name: "SessionStart",
    session_id: SUBMIT_CLAUDE_SESSION_ID,
    transcript_path: submitTranscript,
    cwd: os.homedir(),
    source: "startup",
    model: "claude-opus-4-8",
    permission_mode: "bypassPermissions",
  });
  // Paint the idle input box WITHOUT typing (a typed line is itself a submit).
  fs.writeFileSync(claudeFramePath, `${++frameSeq} ${submitClaudePid} answered`);
  await submitViewer.waitFor(/bypass permissions on/, 8000);
  writeClaudePidMap("idle", {
    statusUpdatedAt: Date.now() - 1000,
    sessionId: SUBMIT_CLAUDE_SESSION_ID,
  });
  const submitStop = await postSubmitSignal("stop", {
    hook_event_name: "Stop",
    session_id: SUBMIT_CLAUDE_SESSION_ID,
    transcript_path: submitTranscript,
    cwd: os.homedir(),
    background_tasks: [],
    session_crons: [],
    last_assistant_message: "Implemented and verified the requested change.",
  });
  await waitForState(submitViewer, "finished", submitRunningAt + 1, 10000);
  const submitHot = async () => {
    const tasks = await fetch(`http://127.0.0.1:${harness.port}/api/tasks`).then(
      (response) => response.json(),
    );
    return (tasks.tasks || []).find((task) => task.id === `hot:${submitTerminal.id}`) || null;
  };
  const submitRegistryEpisode = () =>
    JSON.parse(fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8"))
      .terminals?.find((entry) => entry.id === submitTerminal.id)
      ?.agentLastSignalEpisodeTs ?? null;
  const submitOpenHot = await submitHot();
  check(
    "claude-submit fixture: root Claude bound and its Stop opened a hot completion",
    submitSessionStart.status === 200 && submitStop.status === 200 &&
      submitOpenHot?.state === "open" && submitOpenHot?.hotType === "completion",
    JSON.stringify({ submitSessionStart, submitStop, hot: submitOpenHot }),
  );
  const episodeBeforeSubmits = submitRegistryEpisode();
  const userPrompt = (overrides = {}) => ({
    hook_event_name: "UserPromptSubmit",
    session_id: SUBMIT_CLAUDE_SESSION_ID,
    transcript_path: submitTranscript,
    cwd: os.homedir(),
    permission_mode: "bypassPermissions",
    prompt: "please also update the tests",
    ...overrides,
  });

  // No Enter reached the server: an automatic turn (a /loop or cron wakeup, an
  // auto-continuation) carries an ordinary prompt and must not clear anything.
  const noEnterSubmit = await postSubmitSignal("claude-submit", userPrompt());
  check(
    "claude-submit with no server-seen Enter is ignored",
    noEnterSubmit.status === 202 && noEnterSubmit.ignored === true &&
      noEnterSubmit.reason === "no-user-enter",
    JSON.stringify(noEnterSubmit),
  );
  const automaticHook = (await agentStateOf(submitTerminal.id)).agentHook;
  check(
    "the refused root submit records the agent's own turn (running/automatic)",
    automaticHook?.state === "running" && automaticHook.origin === "automatic" && automaticHook.current === true,
    JSON.stringify(automaticHook),
  );
  // The incident's keystroke: Enter on a draft the server never saw (here a
  // blank line, which the fake Claude ignores). Alone it stays passive.
  submitViewer.send("\r");
  await sleep(400);
  check(
    "a blank Enter alone leaves the Claude hot completion open",
    (await submitHot())?.state === "open",
  );
  const taskNotificationSubmit = await postSubmitSignal("claude-submit", userPrompt({
    prompt: taskNotification(SUBMIT_CLAUDE_SESSION_ID, "bg-probe", "completed"),
  }));
  check(
    "claude-submit for a <task-notification> turn is ignored",
    taskNotificationSubmit.status === 202 && taskNotificationSubmit.ignored === true &&
      taskNotificationSubmit.reason === "not-root-user-prompt",
    JSON.stringify(taskNotificationSubmit),
  );
  for (const [label, body] of [
    ["a non-UserPromptSubmit event", userPrompt({ hook_event_name: "Stop" })],
    ["an empty prompt", userPrompt({ prompt: "  " })],
    ["a subagent payload (agent_id)", userPrompt({ agent_id: "agent-1" })],
  ]) {
    const ignored = await postSubmitSignal("claude-submit", body);
    check(
      `claude-submit for ${label} is ignored`,
      ignored.status === 202 && ignored.ignored === true &&
        ignored.reason === "not-root-user-prompt",
      JSON.stringify(ignored),
    );
  }
  const hookBeforeForeign = (await agentStateOf(submitTerminal.id)).agentHook;
  const missingInvocationSubmit = await postSubmitSignal("claude-submit", userPrompt(), null);
  const bogusInvocationSubmit = await postSubmitSignal(
    "claude-submit",
    userPrompt(),
    "not-the-current-invocation",
  );
  check(
    "claude-submit without the current invocation token is ignored",
    missingInvocationSubmit.status === 202 && missingInvocationSubmit.ignored === true &&
      missingInvocationSubmit.reason === "invocation" &&
      bogusInvocationSubmit.status === 202 && bogusInvocationSubmit.ignored === true,
    JSON.stringify({ missingInvocationSubmit, bogusInvocationSubmit }),
  );
  // A nested `claude -p` inherits the root's env and token; only its session id
  // differs, and the root process still resolves to the root id.
  const nestedSubmit = await postSubmitSignal("claude-submit", userPrompt({
    session_id: "0e57ed00-0000-4000-8000-000000000001",
    transcript_path: path.join(claudeProject, "0e57ed00-0000-4000-8000-000000000001.jsonl"),
  }));
  check(
    "claude-submit from a nested session (same token, other session_id) is ignored",
    nestedSubmit.status === 202 && nestedSubmit.ignored === true &&
      nestedSubmit.reason === "session-mismatch",
    JSON.stringify(nestedSubmit),
  );
  const hookAfterForeign = (await agentStateOf(submitTerminal.id)).agentHook;
  check(
    "foreign claude-submits (no or another invocation, a nested session) leave the hooks-first record as it was",
    hookBeforeForeign !== null && JSON.stringify(hookAfterForeign) === JSON.stringify(hookBeforeForeign),
    JSON.stringify({ before: hookBeforeForeign, after: hookAfterForeign }),
  );
  const hotAfterIgnored = await submitHot();
  check(
    "ignored claude-submits leave the hot completion open",
    hotAfterIgnored?.state === "open",
    JSON.stringify(hotAfterIgnored),
  );
  check(
    "ignored claude-submits never advance the signal episode frontier",
    Number.isFinite(episodeBeforeSubmits) &&
      submitRegistryEpisode() === episodeBeforeSubmits,
    JSON.stringify({ before: episodeBeforeSubmits, after: submitRegistryEpisode() }),
  );

  // The matching root submit, through the ACTUAL generated hook (claude-session-
  // event → rv-signal-post → server). It must print nothing (UserPromptSubmit
  // stdout is model context) and leave no write-ahead record behind. The
  // managed-runner forward is blanked: this shell may itself run inside one.
  const submitSpoolDir = path.join(harness.stateDir, "signal-spool");
  const submitStatesBefore = activityStates(submitViewer).length;
  const generatedSubmitStdout = execFileSync(
    path.join(viewerBin, "claude-session-event"),
    ["UserPromptSubmit"],
    {
      input: JSON.stringify(userPrompt()),
      env: {
        ...process.env,
        REPORT_VIEWER_SIGNAL_URL: submitBaseUrl,
        REPORT_VIEWER_AGENT_INVOCATION_TOKEN: submitToken,
        REPORT_VIEWER_SIGNAL_SPOOL_DIR: submitSpoolDir,
        REPORT_VIEWER_CLAUDE_SESSION_SOCKET: "",
        REPORT_VIEWER_CLAUDE_SESSION_HOOK: "",
        REPORT_VIEWER_CLAUDE_SESSION_SECRET: "",
        REPORT_VIEWER_CLAUDE_SESSION_GENERATION: "",
      },
      encoding: "utf8",
    },
  );
  const hotAfterSubmit = await submitHot();
  let submitRunningAfter = -1;
  try {
    submitRunningAfter = await waitForState(submitViewer, "running", submitStatesBefore, 3000);
  } catch {
    /* reported below */
  }
  const leftoverSubmitRecords = (() => {
    try {
      return fs.readdirSync(submitSpoolDir).filter((name) => name.startsWith("sig."));
    } catch {
      return [];
    }
  })();
  check(
    "the generated claude-session-event hook prints nothing and leaves no write-ahead record",
    generatedSubmitStdout === "" && leftoverSubmitRecords.length === 0,
    JSON.stringify({ generatedSubmitStdout, leftoverSubmitRecords }),
  );
  check(
    "a blank Enter then the matching root submit clears the hot completion and marks running",
    (!hotAfterSubmit || hotAfterSubmit.state !== "open") && submitRunningAfter >= submitStatesBefore,
    JSON.stringify({ hot: hotAfterSubmit, states: activityStates(submitViewer) }),
  );
  const acceptedHook = (await agentStateOf(submitTerminal.id)).agentHook;
  check(
    "the accepted submit through the generated shim records running/submit",
    acceptedHook?.state === "running" && acceptedHook.origin === "submit" && acceptedHook.current === true,
    JSON.stringify(acceptedHook),
  );
  check(
    "an accepted claude-submit commits its signal episode",
    submitRegistryEpisode() > episodeBeforeSubmits,
    JSON.stringify({ before: episodeBeforeSubmits, after: submitRegistryEpisode() }),
  );
  const repeatSubmit = await postSubmitSignal("claude-submit", userPrompt());
  check(
    "a second claude-submit cannot reuse the consumed Enter",
    repeatSubmit.status === 202 && repeatSubmit.ignored === true &&
      repeatSubmit.reason === "no-user-enter",
    JSON.stringify(repeatSubmit),
  );

  // An in-TUI /clear or /resume whose SessionStart was lost: the payload's id
  // differs from the bound root, and only the terminal's root Claude process
  // (its trusted PID map) can vouch for it, once a viewer Enter exists.
  writeClaudePidMap("idle", { sessionId: SWITCHED_CLAUDE_SESSION_ID });
  submitViewer.send("\r");
  await sleep(300);
  const switchedSubmit = await postSubmitSignal("claude-submit", userPrompt({
    session_id: SWITCHED_CLAUDE_SESSION_ID,
    transcript_path: path.join(claudeProject, `${SWITCHED_CLAUDE_SESSION_ID}.jsonl`),
  }));
  check(
    "a root process proven to hold the reported session id may submit (lost SessionStart)",
    switchedSubmit.status === 200 && switchedSubmit.ok === true && !switchedSubmit.ignored,
    JSON.stringify(switchedSubmit),
  );

  // The Enter's window, judged by the hook's write-ahead time (its record's
  // mtime, which redelivery keeps), never by arrival. A record is posted the
  // way rv-signal-post posts it: journaled first, then delivered with its key.
  // An Enter that submitted nothing (a dialog answer, /model, `!` mode) leaves
  // a stamp, and a /loop or cron wakeup sends this same unmarked payload, so a
  // stamp must vouch only for a hook fired right after it.
  writeClaudePidMap("idle", { sessionId: SUBMIT_CLAUDE_SESSION_ID });
  let submitRecordSeq = 0;
  const postSubmitRecord = async (body, mtimeMs) => {
    fs.mkdirSync(submitSpoolDir, { recursive: true });
    const key = `sig.probe-window-${++submitRecordSeq}`;
    const file = path.join(submitSpoolDir, `${key}.pending`);
    fs.writeFileSync(file, `${submitUrl("claude-submit")}\n${JSON.stringify(body)}`);
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    try {
      const response = await fetch(submitUrl("claude-submit"), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-report-viewer-signal-spool": key,
        },
        body: JSON.stringify(body),
      });
      return { status: response.status, ...(await response.json().catch(() => ({}))) };
    } finally {
      fs.rmSync(file, { force: true });
    }
  };
  // Every committed episode must predate the records below, or the route would
  // discard an older-mtime record as already accepted before judging it.
  await sleep(2000);
  const windowEnterAt = Date.now();
  submitViewer.send("\r");
  await sleep(300);
  const lateSubmit = await postSubmitRecord(userPrompt(), windowEnterAt + 3000);
  check(
    "claude-submit fired more than the window after the last Enter is ignored",
    lateSubmit.status === 202 && lateSubmit.ignored === true &&
      lateSubmit.reason === "no-user-enter",
    JSON.stringify(lateSubmit),
  );
  const earlySubmit = await postSubmitRecord(userPrompt(), windowEnterAt - 1300);
  check(
    "claude-submit fired before the Enter (beyond the skew) is ignored",
    earlySubmit.status === 202 && earlySubmit.ignored === true &&
      earlySubmit.reason === "no-user-enter",
    JSON.stringify(earlySubmit),
  );
  const inWindowSubmit = await postSubmitRecord(userPrompt(), windowEnterAt + 500);
  check(
    "a claude-submit fired inside the window still finds the Enter the ignored ones left unspent",
    inWindowSubmit.status === 200 && inWindowSubmit.ok === true && !inWindowSubmit.ignored,
    JSON.stringify(inWindowSubmit),
  );

  // The clear is fenced at the vouching Enter, not at the hook: a completion
  // born after that keystroke (a turn that ended after a dialog-answering
  // Enter, before an automatic wakeup's submit) was never seen by the user and
  // must survive, even though the submit itself is accepted.
  const fenceEnterAt = Date.now();
  submitViewer.send("\r");
  await sleep(300);
  const fenceBornAt = Date.now();
  await fetch(`http://127.0.0.1:${harness.port}/api/tasks/_test/hot-signal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      terminalId: submitTerminal.id,
      type: "completion",
      title: "born after the Enter",
      episodeTs: fenceBornAt,
      signalMtimeMs: fenceBornAt,
    }),
  });
  const fenceHotBefore = await submitHot();
  const fenceSubmitAt = Math.max(Date.now(), fenceBornAt + 300);
  const fenceSubmit = await postSubmitRecord(userPrompt(), fenceSubmitAt);
  const fenceHotAfter = await submitHot();
  check(
    "a completion born after the vouching Enter survives the accepted claude-submit",
    fenceSubmitAt - fenceEnterAt < 1800 &&
      fenceHotBefore?.state === "open" &&
      fenceSubmit.status === 200 && fenceSubmit.ok === true && fenceSubmit.cleared === false &&
      fenceHotAfter?.state === "open",
    JSON.stringify({
      offsetMs: fenceSubmitAt - fenceEnterAt,
      fenceSubmit,
      before: fenceHotBefore,
      after: fenceHotAfter,
    }),
  );
  await fetch(`http://127.0.0.1:${harness.port}/api/tasks/done`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: `hot:${submitTerminal.id}` }),
  });

  // An Enter belongs to its lifecycle generation: an in-TUI /clear (a proven
  // root SessionStart for a new id) starts the next one, and an Enter from
  // before it never vouches for a submit after it, however recent.
  const generationEnterAt = Date.now();
  submitViewer.send("\r");
  await sleep(300);
  writeClaudePidMap("idle", { sessionId: CLEARED_CLAUDE_SESSION_ID });
  const clearedSessionStart = await postSubmitSignal("claude-session-start", {
    hook_event_name: "SessionStart",
    session_id: CLEARED_CLAUDE_SESSION_ID,
    transcript_path: path.join(claudeProject, `${CLEARED_CLAUDE_SESSION_ID}.jsonl`),
    cwd: os.homedir(),
    source: "clear",
    model: "claude-opus-4-8",
    permission_mode: "bypassPermissions",
  });
  const clearedPrompt = userPrompt({
    session_id: CLEARED_CLAUDE_SESSION_ID,
    transcript_path: path.join(claudeProject, `${CLEARED_CLAUDE_SESSION_ID}.jsonl`),
  });
  const staleGenerationSubmit = await postSubmitSignal("claude-submit", clearedPrompt);
  check(
    "an Enter from before an in-TUI /clear never vouches for a submit after it",
    clearedSessionStart.status === 200 && Date.now() - generationEnterAt < 1800 &&
      staleGenerationSubmit.status === 202 && staleGenerationSubmit.ignored === true &&
      staleGenerationSubmit.reason === "no-user-enter",
    JSON.stringify({
      clearedSessionStart,
      staleGenerationSubmit,
      elapsedMs: Date.now() - generationEnterAt,
    }),
  );
  submitViewer.send("\r");
  await sleep(300);
  const currentGenerationSubmit = await postSubmitSignal("claude-submit", clearedPrompt);
  check(
    "an Enter in the new generation vouches for its submit",
    currentGenerationSubmit.status === 200 && currentGenerationSubmit.ok === true &&
      !currentGenerationSubmit.ignored,
    JSON.stringify(currentGenerationSubmit),
  );
  submitViewer.close();

  // A root turn an API error ended. Claude 2.1.288 fires StopFailure INSTEAD
  // of Stop (root turns only); the generated claude-session-event posts it
  // through the write-ahead helper as claude-stop-failure, and the route ends
  // the turn like a Stop's "done" with the error as its stop marker
  // (activity.stop) and an agent-stopped card. A child payload is ignored, a
  // root parked on its workflow is no stop, the next turn drops the marker and
  // a normal Stop never sets one. The screen fallback (a session launched
  // before the hook matched every error) finishes the same frame as a stop.
  const STOPPED_CLAUDE_SESSION_ID = "5ab3c0de-5555-4666-8777-888899990000";
  const SCREEN_STOPPED_CLAUDE_SESSION_ID = "5ab3c0de-9999-4aaa-8bbb-ccccddddeeee";
  for (const sessionId of [STOPPED_CLAUDE_SESSION_ID, SCREEN_STOPPED_CLAUDE_SESSION_ID]) {
    fs.writeFileSync(
      path.join(claudeProject, `${sessionId}.jsonl`),
      [
        JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId }),
        JSON.stringify({ type: "assistant", effort: "xhigh", message: { model: "claude-opus-4-8" }, sessionId }),
      ].join("\n") + "\n",
    );
  }
  const SLEEP_ERROR =
    "API Error: Your computer went to sleep mid-response. The response above may be incomplete.";
  const lastActivity = (viewer) =>
    viewer.allMessages.filter((message) => message.type === "state" && message.activity).at(-1)?.activity || null;
  const hasStop = (activityValue) =>
    Boolean(activityValue) && Object.prototype.hasOwnProperty.call(activityValue, "stop");
  // The notification client above is closed by now: read the store over HTTP.
  const agentCard = async (terminalId) => {
    const body = await fetch(`http://127.0.0.1:${harness.port}/api/notifications`).then((response) => response.json());
    return (body.notifications || []).find((entity) => entity.id === `agent:${terminalId}`) || null;
  };
  const hotFor = async (terminalId) => {
    const tasks = await fetch(`http://127.0.0.1:${harness.port}/api/tasks`).then((response) => response.json());
    return (tasks.tasks || []).find((task) => task.id === `hot:${terminalId}`) || null;
  };
  const launchBoundClaude = async (sessionId) => {
    const terminalValue = await harness.createTerminal({ cols: 100, rows: 24 });
    const viewerValue = await connectTerminal(harness.port, terminalValue.id);
    await viewerValue.settle(300, 5000);
    viewerValue.send("claude\r");
    await viewerValue.waitFor(/Thinking/, 8000);
    const runningAt = await waitForState(viewerValue, "running");
    const token = fs.readFileSync(claudeInvocationTokenPath, "utf8");
    const pid = Number(fs.readFileSync(claudePidPath, "utf8"));
    writeClaudePidMap("working", { sessionId });
    const baseUrl = `http://127.0.0.1:${harness.port}/api/terminals/${terminalValue.id}/signal`;
    const post = async (type, body) => {
      const response = await fetch(`${baseUrl}?type=${type}&invocation=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, ...(await response.json().catch(() => ({}))) };
    };
    const started = await post("claude-session-start", {
      hook_event_name: "SessionStart",
      session_id: sessionId,
      transcript_path: path.join(claudeProject, `${sessionId}.jsonl`),
      cwd: os.homedir(),
      source: "startup",
      model: "claude-opus-4-8",
      permission_mode: "bypassPermissions",
    });
    const paint = (frame) => fs.writeFileSync(claudeFramePath, `${++frameSeq} ${pid} ${frame}`);
    return { terminal: terminalValue, viewer: viewerValue, runningAt, token, baseUrl, post, started, paint };
  };

  const stopped = await launchBoundClaude(STOPPED_CLAUDE_SESSION_ID);
  stopped.paint("answered");
  await stopped.viewer.waitFor(/bypass permissions on/, 8000);
  writeClaudePidMap("idle", { statusUpdatedAt: Date.now() - 1000, sessionId: STOPPED_CLAUDE_SESSION_ID });
  const stopFailureBody = (overrides = {}) => ({
    hook_event_name: "StopFailure",
    session_id: STOPPED_CLAUDE_SESSION_ID,
    transcript_path: path.join(claudeProject, `${STOPPED_CLAUDE_SESSION_ID}.jsonl`),
    cwd: os.homedir(),
    error: "server_error",
    error_details: "",
    last_assistant_message: SLEEP_ERROR,
    ...overrides,
  });
  const childStopFailure = await stopped.post("claude-stop-failure", stopFailureBody({ agent_id: "child-agent" }));
  await sleep(300);
  check(
    "a child StopFailure (agent_id) is ignored and the root keeps running",
    stopped.started.status === 200 && childStopFailure.status === 202 && childStopFailure.ignored === true &&
      activityStates(stopped.viewer).at(-1) === "running",
    JSON.stringify({ started: stopped.started, childStopFailure, states: activityStates(stopped.viewer) }),
  );
  const childStopFailureState = await agentStateOf(stopped.terminal.id);
  check(
    "the child StopFailure leaves no hooks-first record",
    childStopFailureState.agentHook === null,
    JSON.stringify(childStopFailureState),
  );
  // The REAL generated shim: claude-session-event -> rv-signal-post -> route.
  // The managed-runner forward is blanked: this probe may itself run in one.
  const stopFailureStdout = execFileSync(path.join(viewerBin, "claude-session-event"), ["StopFailure"], {
    input: JSON.stringify(stopFailureBody()),
    env: {
      ...process.env,
      REPORT_VIEWER_SIGNAL_URL: stopped.baseUrl,
      REPORT_VIEWER_AGENT_INVOCATION_TOKEN: stopped.token,
      REPORT_VIEWER_SIGNAL_SPOOL_DIR: path.join(harness.stateDir, "signal-spool"),
      REPORT_VIEWER_CLAUDE_SESSION_SOCKET: "",
      REPORT_VIEWER_CLAUDE_SESSION_HOOK: "",
    },
    encoding: "utf8",
  });
  const stoppedAt = await waitForState(stopped.viewer, "finished", stopped.runningAt + 1, 10000);
  const stoppedActivity = lastActivity(stopped.viewer);
  const stoppedCard = await agentCard(stopped.terminal.id);
  const stoppedHot = await hotFor(stopped.terminal.id);
  check(
    "a root StopFailure through the generated shim finishes the turn as a stop (sleep, hook)",
    stopFailureStdout === "" &&
      stoppedActivity?.state === "finished" &&
      stoppedActivity.stop?.reason === "sleep" &&
      stoppedActivity.stop.label === "Computer slept" &&
      stoppedActivity.stop.continuable === true &&
      stoppedActivity.stop.error === "server_error" &&
      stoppedActivity.stop.source === "hook" &&
      stoppedActivity.stop.message === SLEEP_ERROR &&
      Number.isFinite(Date.parse(stoppedActivity.stop.at)),
    JSON.stringify({ stopFailureStdout, stoppedActivity }),
  );
  const stopFailureState = await agentStateOf(stopped.terminal.id);
  check(
    "the root StopFailure records finished/stop-failure, and the shadow agrees (claude|finished|finished)",
    stopFailureState.agentHook?.state === "finished" && stopFailureState.agentHook.origin === "stop-failure" &&
      stopFailureState.agentHook.current === true &&
      stopFailureState.agentShadow?.key === "claude|finished|finished" && stopFailureState.agentShadow.recorded === true,
    JSON.stringify(stopFailureState),
  );
  check(
    "the stopped turn's card is agent-stopped",
    stoppedCard?.type === "agent-stopped" && stoppedCard.title === "Claude stopped — Computer slept" &&
      stoppedCard.state === "unread" && stoppedCard.raw?.stopReason === "sleep",
    JSON.stringify(stoppedCard),
  );
  check(
    "the journaled StopFailure is durably accepted (hot completion from its WAL)",
    stoppedHot?.state === "open" && stoppedHot.hotType === "completion" &&
      typeof stoppedHot.hotSignalKey === "string" && stoppedHot.hotSignalKey.startsWith("sig."),
    JSON.stringify(stoppedHot),
  );
  const stoppedSummary = await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)
    .then((response) => response.json())
    .then((body) => (Array.isArray(body) ? body : body.terminals || []).find((entry) => entry.id === stopped.terminal.id));
  check(
    "the terminal summary carries activity.stop",
    stoppedSummary?.activity?.stop?.reason === "sleep",
    JSON.stringify(stoppedSummary?.activity),
  );

  // The next turn drops the stop.
  stopped.viewer.send("busy\r");
  await waitForState(stopped.viewer, "running", stoppedAt + 1, 8000);
  check(
    "the next turn drops the stop key",
    !hasStop(lastActivity(stopped.viewer)),
    JSON.stringify(lastActivity(stopped.viewer)),
  );
  // A root parked on its workflow when the error lands: the confirmation reads
  // it busy, so the turn stays running and no marker survives to its finish
  // (here the dead-man settle once the box comes back).
  stopped.paint("parked503");
  await stopped.viewer.waitFor(/Waiting for 1 dynamic workflow/, 8000);
  await sleep(400);
  const parkedStatesAt = activityStates(stopped.viewer).length;
  const parkedStopFailure = await stopped.post("claude-stop-failure", stopFailureBody({
    last_assistant_message: "API Error: 503 No authenticated Claude account is available.",
  }));
  await sleep(3500);
  check(
    "a StopFailure under a root parked on its workflow keeps it running",
    parkedStopFailure.status === 200 &&
      !activityStates(stopped.viewer).slice(parkedStatesAt).includes("finished") &&
      activityStates(stopped.viewer).at(-1) === "running",
    JSON.stringify({ parkedStopFailure, states: activityStates(stopped.viewer).slice(parkedStatesAt) }),
  );
  stopped.paint("answered");
  await stopped.viewer.waitFor(/bypass permissions on/, 8000);
  await waitForState(stopped.viewer, "finished", parkedStatesAt, 12000);
  check(
    "the parked turn's later settle carries no stop",
    !hasStop(lastActivity(stopped.viewer)),
    JSON.stringify(lastActivity(stopped.viewer)),
  );
  // A normal Stop never sets one.
  const normalStatesAt = activityStates(stopped.viewer).length;
  stopped.viewer.send("busy\r");
  await waitForState(stopped.viewer, "running", normalStatesAt, 8000);
  stopped.paint("answered");
  await stopped.viewer.waitFor(/bypass permissions on/, 8000);
  writeClaudePidMap("idle", { statusUpdatedAt: Date.now() - 1000, sessionId: STOPPED_CLAUDE_SESSION_ID });
  const normalStop = await stopped.post("stop", {
    hook_event_name: "Stop",
    session_id: STOPPED_CLAUDE_SESSION_ID,
    transcript_path: path.join(claudeProject, `${STOPPED_CLAUDE_SESSION_ID}.jsonl`),
    cwd: os.homedir(),
    background_tasks: [],
    session_crons: [],
    last_assistant_message: "Implemented and verified the requested change.",
  });
  await waitForState(stopped.viewer, "finished", normalStatesAt + 1, 10000);
  const normalCard = await agentCard(stopped.terminal.id);
  check(
    "a normal Stop finishes without a stop and with a work-complete card",
    normalStop.status === 200 && !hasStop(lastActivity(stopped.viewer)) && normalCard?.type === "work-complete",
    JSON.stringify({ normalStop, activity: lastActivity(stopped.viewer), normalCard }),
  );
  stopped.viewer.close();

  // The screen fallback: no hook at all (a session launched before the hook
  // matched every error), the error frame alone; the dead-man settle finishes
  // the turn as a screen stop.
  const screenStopped = await launchBoundClaude(SCREEN_STOPPED_CLAUDE_SESSION_ID);
  await sleep(400); // a trusted busy sample of the opening "Thinking…" frame
  screenStopped.paint("sleepStop");
  await screenStopped.viewer.waitFor(/went to sleep mid-response/, 8000);
  await waitForState(screenStopped.viewer, "finished", screenStopped.runningAt + 1, 15000);
  const screenActivity = lastActivity(screenStopped.viewer);
  const screenCard = await agentCard(screenStopped.terminal.id);
  check(
    "the screen fallback finishes an API-error frame as a stop (sleep, screen)",
    screenStopped.started.status === 200 &&
      screenActivity?.stop?.reason === "sleep" && screenActivity.stop.source === "screen" &&
      screenActivity.stop.error === null && screenActivity.stop.message === SLEEP_ERROR &&
      screenCard?.type === "agent-stopped",
    JSON.stringify({ started: screenStopped.started, screenActivity, screenCard }),
  );
  screenStopped.viewer.close();
} finally {
  await harness.shutdown();
  fs.rmSync(root, { recursive: true, force: true });
}

finish("probe-codex-stop");
