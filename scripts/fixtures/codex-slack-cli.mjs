// Fake Codex subprocess for the Slack runner probe. No credentials,
// Slack traffic, or inference. Modes are argv fixture controls, never prompts.
import { spawn } from "node:child_process";

const [mode, ...args] = process.argv.slice(2);
if (args[0] === "login") {
  // The installed CLI's (0.164) exact status lines; the key is masked there too.
  if (mode === "api-login") process.stderr.write("API key configured - sk-fake-***secret\nAuthentication is checked when you send a request.\n");
  else if (mode === "token-login") process.stderr.write("Logged in using personal access token\n");
  else if (mode === "bedrock-login") process.stderr.write("Logged in using Amazon Bedrock API key\n");
  else if (mode === "login-crash") {
    process.stderr.write("fake-secret crash\n");
    process.exitCode = 2;
  } else if (mode === "logged-out") {
    process.stderr.write("Not logged in\n");
    process.exitCode = 1;
  } else process.stderr.write("Logged in using ChatGPT\n");
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  // Slack prompts are JSON envelopes; the structured runner's may be plain text.
  let payload = {};
  try { payload = JSON.parse(input); } catch { /* plain-text prompt */ }
  const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  const answer = mode === "structured"
    ? { headline: "Fixed the README typo", description: "The agent corrected a typo in README.md and is waiting for review." }
    : {
      paragraphs: [{ text: "The team selected the blue option.", sourceIds: [payload.evidence?.[0]?.id || "message:C456:1780000001.000001"] }],
      insufficientEvidence: false,
    };
  emit({ type: "thread.started", thread_id: "fixture-thread" });
  emit({ type: "turn.started" });
  if (mode === "hang" || mode === "descendant") {
    if (mode === "descendant") {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
      process.stderr.write(`fixture-descendant:${child.pid}\n`);
    }
    setInterval(() => {}, 1000);
  } else if (mode === "flood") process.stdout.write("x".repeat(300_000));
  else if (mode === "tool") emit({ type: "item.started", item: { type: "command_execution", command: "fake-secret-command" } });
  else if (mode === "code-mode") emit({ type: "item.started", item: { type: "code_mode", code: "fake-secret-code" } });
  else if (mode === "request-input") emit({ type: "item.started", item: { type: "request_user_input", questions: [] } });
  else if (mode === "quota") emit({ type: "turn.failed", error: { message: "Usage limit exceeded fake-secret-token" } });
  else if (mode === "auth-error") emit({ type: "error", message: "401 Unauthorized fake-secret-token" });
  else if (mode === "login-enforced") emit({ type: "error", message: "ChatGPT login is required, but an API key is currently being used. Logging out." });
  else if (mode === "model-error") emit({ type: "error", message: "Model gpt-6-luna is not supported fake-secret-token" });
  else if (mode === "config-error") { process.stderr.write("Unknown field features.fixture fake-secret-token\n"); process.exitCode = 1; }
  else if (mode === "malformed-event") process.stdout.write("this is not json\n");
  else {
    if (mode.startsWith("research")) {
      for (const [index, tool] of ["slack_search_public_and_private", "slack_read_thread"].entries()) {
        const item = {
          id: `mcp_${index}`, type: "mcp_tool_call", server: mode === "research-wrong-server" ? "other" : "rv_slack",
          tool: mode === "research-write" ? "slack_send_message" : tool,
          arguments: {}, status: "in_progress",
        };
        emit({ type: "item.started", item });
        emit({ type: "item.completed", item: { ...item, status: "completed", result: { content: [] } } });
      }
      if (mode === "research-forged") answer.paragraphs[0].sourceIds = ["message:C999:1780000001.000001"];
      if (mode === "research-hang") setInterval(() => {}, 1000);
    }
    if (mode === "unknown-citation") answer.paragraphs[0].sourceIds = ["unretrieved-message"];
    if (mode === "uncited") answer.paragraphs[0].sourceIds = [];
    if (mode === "no-evidence") { answer.paragraphs[0].sourceIds = []; answer.insufficientEvidence = true; }
    if (mode === "extra-fields") answer.url = "https://evil.invalid";
    if (mode === "error-advisory") emit({
      type: "item.completed", item: { type: "error", message: "Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`." },
    });
    emit({ type: "item.completed", item: { type: "agent_message", text: mode === "invalid-json" ? "not JSON" : JSON.stringify(answer) } });
    if (mode !== "incomplete") emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  }
}
