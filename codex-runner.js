// The shared Codex runner: the locked-down `codex exec` and process machinery
// behind Ask Slack (codex-slack-answer.js) and a generic structured runner
// (caller instructions + JSON schema -> one validated final message) for other
// server features, plus nativeCodexPath (agent-adapter-codex.js's, re-exported
// for its callers). The research branch of the exec arguments and event check
// is Ask Slack's; no other caller passes one.
// Moved from codex-slack-answer.js in phase 3 (3.5b).
// Never use viewer-bin's terminal wrapper (configured effort + lifecycle hooks).
// CLI configuration is pinned by the real-CLI loopback probe, not a prompt-only
// "don't use tools" promise. No prompt, answer, or diagnostics are written here.
// References: learn.chatgpt.com/docs/{non-interactive-mode,config-file/config-reference}
// and the official config-schema.json (verified against installed CLI 0.158).
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { codexChildHome } from "./agent-adapter-codex.js";
import { childEnv } from "./config/child-env.js";

export const MAX_PROMPT_BYTES = 96 * 1024;
const MAX_STRUCTURED_FILE_BYTES = 32 * 1024;
export const MAX_ANSWER_CHARS = 16_000;
const DISABLED_FEATURES = [
  "shell_tool", "unified_exec", "shell_snapshot", "apps", "plugins", "remote_plugin",
  "multi_agent", "multi_agent_v2", "goals", "memories", "hooks", "skill_search",
  "skill_mcp_dependency_install", "tool_suggest", "browser_use", "browser_use_external",
  "computer_use", "image_generation", "view_image", "code_mode", "code_mode_host",
  "artifact", "sleep_tool", "context_management", "default_mode_request_user_input",
  "send_message_to_user_async", "request_permissions_tool", "daemon_auto_start",
  "unbounded_connection_retries",
];
export const ERRORS = {
  codex_unavailable: [503, "Codex is not installed or could not start."],
  codex_auth_required: [503, "Sign in to Codex (ChatGPT or an OpenAI API key) to answer Slack questions."],
  codex_quota: [429, "Your Codex allowance or API quota is unavailable. Try again after it resets, or check your OpenAI billing."],
  codex_model_unavailable: [503, "The Codex model is unavailable for this Codex login."],
  codex_timeout: [504, "Codex took too long to answer. You can retry with the current sources."],
  codex_cancelled: [499, "Answer cancelled."],
  codex_busy: [429, "Codex is already answering other questions. Try again shortly."],
  codex_stopped: [503, "The answering service is stopping."],
  codex_output_limit: [502, "Codex exceeded the answer size limit."],
  codex_invalid_answer: [502, "Codex returned an invalid answer. You can retry with the current sources."],
  codex_tools_disallowed: [502, "Codex attempted an unsupported action; the answer was cancelled."],
  codex_configuration: [503, "This Codex version cannot run the restricted answer configuration."],
  codex_failed: [502, "Codex could not answer. Your retrieved messages are still available."],
  invalid_answer_input: [400, "The question or retrieved evidence is invalid or too large."],
};

export function failure(code) {
  const [status, message] = ERRORS[code] || ERRORS.codex_failed;
  return Object.assign(new Error(message), { code, status });
}

// Only classify bounded process output; never expose raw diagnostics, prompts,
// account identifiers, tokens, or provider messages to logs/the browser.
function providerFailure(value) {
  const text = String(value || "").toLowerCase();
  if (/usage.limit|rate.limit|quota|allowance|credits|insufficient_quota/.test(text)) return failure("codex_quota");
  if (/not supported.*model|model.*not supported|model.*not found|model.*unavailable|model_not_found|do not have access.*model/.test(text)) return failure("codex_model_unavailable");
  if (/not logged in|unauthorized|authentication|refresh.token|sign in|login (is )?required|logging out|401/.test(text)) return failure("codex_auth_required");
  if (/unknown (field|variant|feature)|unexpected argument|error (loading|parsing) config|invalid.*config/.test(text)) return failure("codex_configuration");
  return failure("codex_failed");
}

function childEnvironment(env) {
  // Allowlist keeps login identity but not API keys, endpoint overrides, terminal
  // hook context, telemetry exports, or inherited coding-agent session state.
  const clean = {};
  for (const key of ["HOME", "CODEX_HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR"]) {
    if (typeof env[key] === "string") clean[key] = env[key];
  }
  clean.PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
  clean.RUST_LOG = "off";
  clean.NO_COLOR = "1";
  return clean;
}

// `model` is config.js CODEX_DEFAULTS.model; null passes no --model, so with
// --ignore-user-config the CLI's built-in default applies. No
// forced_login_method: it would log out a user's API-key login (phase 0
// increment 0.7c).
function execArguments(runtimeDir, research, model) {
  const config = [
    'model_provider="openai"', 'model_reasoning_effort="low"',
    'web_search="disabled"', 'approval_policy="never"', 'project_doc_max_bytes=0',
    'skills.include_instructions=false', 'skills.bundled.enabled=false',
    'cloud.skills.enabled=false', 'orchestrator.mcp.enabled=false',
    'tools.update_plan.enabled=false', 'tools.experimental_request_user_input.enabled=false',
    'agents.enabled=false', 'history.persistence="none"',
    'memories.generate_memories=false', 'memories.use_memories=false',
    'analytics.enabled=false', 'feedback.enabled=false', 'otel.exporter="none"',
    'otel.trace_exporter="none"', 'otel.metrics_exporter="none"',
    'otel.log_user_prompt=false', 'otel.log_agent_responses=false', 'notify=[]',
    'suppress_unstable_features_warning=true', 'features.skip_host_skill_discovery=true',
    // Keep the existing metadata DB: a fresh sqlite_home synchronously rebuilds
    // it from all old rollouts before exec starts. Ephemeral runs omit their
    // conversation records; history/memory/diagnostic content is disabled above.
    `model_instructions_file=${JSON.stringify(path.join(runtimeDir, "instructions.txt"))}`,
    ...DISABLED_FEATURES.map((key) => `features.${key}=false`),
  ];
  if (research) config.push(
    // A model can advertise code_mode_only (Luna does). Keep the code host disabled and expose
    // only this MCP namespace directly instead of hiding its read tools.
    'features.code_mode={enabled=false,direct_only_tool_namespaces=["mcp__rv_slack"]}',
    `mcp_servers.rv_slack={url=${JSON.stringify(research.url)},bearer_token_env_var="RV_SLACK_RESEARCH_TOKEN",enabled=true,required=true,enabled_tools=${JSON.stringify(research.toolNames)},omit_tools_from=["code_mode","deferred"],startup_timeout_sec=10,tool_timeout_sec=25,default_tools_approval_mode="auto"}`,
  );
  return [
    "exec", "--ignore-user-config", "--ignore-rules", "--strict-config", "--ephemeral",
    "--skip-git-repo-check", "--json", "--sandbox", "read-only", ...(model ? ["--model", model] : []),
    "--output-schema", path.join(runtimeDir, "answer-schema.json"),
    ...config.flatMap((setting) => ["-c", setting]), "-",
  ];
}

function answerEvents(research) {
  let finalText = "";
  let completed = false;
  return {
    line(line) {
      let event;
      try { event = JSON.parse(line); } catch { throw failure("codex_invalid_answer"); }
      if (!event || typeof event !== "object") throw failure("codex_invalid_answer");
      const item = event.item;
      if (event.type === "error" || event.type === "turn.failed") {
        throw providerFailure(event.message || event.error?.message);
      }
      if (event.type === "turn.completed") completed = true;
      if (!item) return;
      if (item.type === "error") {
        // 0.158 emits this fail-closed advisory even with code_mode disabled.
        // It announces the absence of the host, not an attempted action.
        if (item.message === "Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.") return;
        throw providerFailure(item.message);
      }
      if (item.type === "mcp_tool_call" && research && item.server === "rv_slack" && research.toolNames.includes(item.tool)) return;
      // Luna can advertise built-in code-mode/request-input stubs even when
      // disabled. Never accept these (or any other action) as research events.
      if (!["agent_message", "reasoning"].includes(item.type)) throw failure("codex_tools_disallowed");
      if (item.type === "agent_message" && event.type === "item.completed") {
        if (typeof item.text !== "string" || item.text.length > MAX_ANSWER_CHARS * 2) throw failure("codex_output_limit");
        finalText = item.text;
      }
    },
    result(validate) {
      if (!completed || !finalText) throw failure("codex_invalid_answer");
      return validate(finalText);
    },
  };
}

// One process pool per runner. Ask Slack and each structured caller get their
// own, so background work never holds Slack's slots and makes it answer busy.
export function createCodexProcesses({ codexPath, env, spawnImpl, tmpRoot, statusTimeoutMs, maxConcurrent, maxOutputBytes, model = null }) {
  const active = new Set();
  const pending = new Set();
  const processEnv = childEnvironment(env);
  let answering = 0;
  let stopped = false;

  function run(args, { signal, cwd, input = "", deadlineMs, onLine, bridgeToken, outputLimit = maxOutputBytes } = {}) {
    if (stopped) return Promise.reject(failure("codex_stopped"));
    // "" is config.js's "not installed": answer it without a spawn attempt.
    if (!codexPath) return Promise.reject(failure("codex_unavailable"));
    if (signal?.aborted) return Promise.reject(failure("codex_cancelled"));
    if (active.size >= maxConcurrent + 1) return Promise.reject(failure("codex_busy"));
    const operation = new Promise((resolve, reject) => {
      let child;
      let output = "";
      let diagnostic = "";
      let bytes = 0;
      let error = null;
      let finished = false;
      let timer;
      const killGroup = () => {
        if (!child?.pid) return;
        // Detached means one process group per operation. The CLI's node shim
        // launches its native executable as a child; killing just the shim leaks.
        try { process.kill(-child.pid, "SIGKILL"); } catch {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
        }
      };
      const cancel = (reason = failure("codex_cancelled")) => {
        error ||= reason;
        killGroup();
      };
      const onAbort = () => cancel();
      const finish = (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        active.delete(cancel);
        killGroup();
        if (!error && code !== 0) error = providerFailure(diagnostic || output);
        if (!error && onLine && output.trim()) {
          try { onLine(output.trim()); } catch (e) { error = e; }
        }
        if (error) reject(error);
        else resolve(onLine ? undefined : { output, diagnostic });
      };
      try {
        child = spawnImpl(codexPath, args, {
          cwd, env: bridgeToken ? { ...processEnv, RV_SLACK_RESEARCH_TOKEN: bridgeToken } : processEnv,
          stdio: ["pipe", "pipe", "pipe"], detached: true,
        });
      } catch { reject(failure("codex_unavailable")); return; }
      active.add(cancel);
      timer = setTimeout(() => cancel(failure("codex_timeout")), deadlineMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      const consume = (chunk, stderr) => {
        if (error) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > outputLimit) { cancel(failure("codex_output_limit")); return; }
        if (stderr) { diagnostic += chunk; return; }
        output += chunk;
        if (!onLine) return;
        let newline;
        while ((newline = output.indexOf("\n")) >= 0) {
          const line = output.slice(0, newline).trim();
          output = output.slice(newline + 1);
          if (line) {
            try { onLine(line); } catch (e) { cancel(e); return; }
          }
        }
      };
      child.stdout.on("data", (chunk) => consume(chunk, false));
      child.stderr.on("data", (chunk) => consume(chunk, true));
      child.on("error", () => { error ||= failure("codex_unavailable"); finish(null); });
      child.on("close", finish);
      child.stdin.on("error", () => cancel(failure("codex_failed")));
      if (signal?.aborted || stopped) cancel(failure(stopped ? "codex_stopped" : "codex_cancelled"));
      else child.stdin.end(input);
    });
    pending.add(operation);
    operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  }

  async function status({ signal } = {}) {
    try {
      // Any stored OpenAI login counts: "Logged in using ChatGPT" (or a
      // stored access token) and an API key's "API key configured - sk-…"
      // (0.164); env-only logins never reach the child (childEnvironment). Exec pins model_provider="openai",
      // so a Bedrock login ("Logged in using Amazon Bedrock …") does not. Nothing
      // here or in exec forces a login, so checking never changes credentials.
      const result = await run(["login", "status"], { signal, cwd: tmpRoot, deadlineMs: statusTimeoutMs });
      const text = `${result.output}\n${result.diagnostic}`;
      const authenticated = /logged in using\b|\bapi key configured\b/i.test(text) && !/\bbedrock\b/i.test(text);
      return {
        configured: true, authenticated, model,
        ...(authenticated ? {} : { code: "codex_auth_required", error: ERRORS.codex_auth_required[1] }),
      };
    } catch (error) {
      if (error.code === "codex_cancelled") throw error;
      return {
        configured: error.code !== "codex_unavailable", authenticated: false, model,
        code: error.code, error: error.message,
      };
    }
  }

  // A caller holds one slot across its status check and exec; run() admits one
  // process beyond maxConcurrent so a standalone status read still fits.
  function acquire() {
    if (answering >= maxConcurrent) throw failure("codex_busy");
    answering += 1;
  }

  function release() {
    answering -= 1;
  }

  async function stop() {
    stopped = true;
    for (const cancel of active) cancel(failure("codex_stopped"));
    await Promise.allSettled([...pending]);
  }
  return { run, status, acquire, release, stop, isStopped: () => stopped, model };
}

// The instruction and schema files (0600) live in a fresh private directory that
// never outlives the call; the prompt travels on stdin only.
export async function execStructured(processes, { tmpRoot, prefix, instructions, schema, prompt, research = null, signal, deadlineMs, outputLimit }) {
  let runtimeDir;
  try {
    runtimeDir = await fs.mkdtemp(path.join(tmpRoot, prefix));
    await Promise.all([
      fs.writeFile(path.join(runtimeDir, "instructions.txt"), instructions, { mode: 0o600 }),
      fs.writeFile(path.join(runtimeDir, "answer-schema.json"), schema, { mode: 0o600 }),
    ]);
    const events = answerEvents(research);
    await processes.run(execArguments(runtimeDir, research, processes.model), {
      signal, cwd: runtimeDir, input: prompt, deadlineMs,
      bridgeToken: research?.token, outputLimit,
      onLine: (line) => events.line(line),
    });
    return events;
  } finally {
    if (runtimeDir) await fs.rm(runtimeDir, { recursive: true, force: true }).catch(() => {});
  }
}

// Generic one-shot: caller instructions and output schema, a bounded stdin
// prompt, and the final message checked by the caller's validate(text). Same
// low effort and restricted exec as Ask Slack (and the caller's own `model`),
// never research tools.
// Errors carry only the fixed codes/messages above. Unlike Ask Slack, a
// successful login check is reused for statusCacheMs so frequent background
// calls do not pay a second spawn each, but only while the login file is
// untouched: a sign-in, sign-out or switch since the check must be checked
// again. A failed check is never cached.
export function createCodexStructuredRunner({
  codexPath = "/opt/homebrew/bin/codex", env = childEnv({}, { purpose: "tool" }), spawnImpl = spawn,
  tmpRoot = os.tmpdir(), timeoutMs = 60_000, statusTimeoutMs = 5_000,
  maxConcurrent = 1, maxOutputBytes = 64 * 1024,
  runtimePrefix = "rv-codex-structured-", statusCacheMs = 10 * 60_000, model = null,
} = {}) {
  if (typeof runtimePrefix !== "string" || !/^[\w.-]+$/.test(runtimePrefix)) throw new TypeError("runtimePrefix must be a plain directory-name prefix");
  const processes = createCodexProcesses({ codexPath, env, spawnImpl, tmpRoot, statusTimeoutMs, maxConcurrent, maxOutputBytes, model });
  let readyUntil = 0;
  let readyStamp = null;
  const authFile = path.join(codexChildHome({ env }), "auth.json");

  // Every sign-in, sign-out, switch or token refresh rewrites the file.
  async function authStamp() {
    try {
      const st = await fs.stat(authFile);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return "none";
    }
  }

  async function status({ signal } = {}) {
    const stamp = await authStamp();
    const result = await processes.status({ signal });
    readyUntil = result.authenticated ? Date.now() + statusCacheMs : 0;
    readyStamp = result.authenticated ? stamp : null;
    return result;
  }

  async function run({ instructions, schema, prompt, validate, signal } = {}) {
    if (processes.isStopped()) throw failure("codex_stopped");
    if (signal?.aborted) throw failure("codex_cancelled");
    const schemaText = schema && typeof schema === "object" && !Array.isArray(schema) ? safeJson(schema) : null;
    if (typeof instructions !== "string" || !instructions.trim() || Buffer.byteLength(instructions) > MAX_STRUCTURED_FILE_BYTES ||
        typeof schemaText !== "string" || Buffer.byteLength(schemaText) > MAX_STRUCTURED_FILE_BYTES ||
        typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES ||
        typeof validate !== "function") throw failure("invalid_answer_input");
    processes.acquire();
    try {
      if (Date.now() >= readyUntil || await authStamp() !== readyStamp) {
        const readiness = await status({ signal });
        if (!readiness.authenticated) throw failure(readiness.code || "codex_auth_required");
      }
      const events = await execStructured(processes, {
        tmpRoot, prefix: runtimePrefix, instructions, schema: schemaText, prompt, signal,
        deadlineMs: timeoutMs, outputLimit: maxOutputBytes,
      });
      // Awaited so an async validate's rejection maps like a synchronous throw.
      return await events.result(async (text) => {
        try { return await validate(text); } catch (error) {
          throw failure(ERRORS[error?.code] ? error.code : "codex_invalid_answer");
        }
      });
    } catch (error) {
      // A rejected exec login means the cached check is stale.
      if (error?.code === "codex_auth_required") readyUntil = 0;
      // Rebuilt from the fixed table so caller or provider text never rides along.
      throw failure(ERRORS[error?.code] ? error.code : "codex_failed");
    } finally {
      processes.release();
    }
  }

  return { run, status, stop: processes.stop };
}

// The npm launcher's native binary (no Node start per exec); resolved once by
// the caller, at boot.
export { nativeCodexPath } from "./agent-adapter-codex.js";

function safeJson(value) {
  try { return JSON.stringify(value); } catch { return null; }
}
