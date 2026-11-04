// Claude Sonnet fallback for window descriptions: a one-shot `claude -p` whose
// model traffic goes through ONE server-owned inference gateway that leases
// an account from the cswap-accounts plugin (claude-session-service
// leaseForBackground). The gateway
// factory and the lease come in from the plugin's services
// (claude.inferenceGateway, claude.backgroundLease; server/index.js): this
// module never imports the gateway, and without both there is no describer.
// The child holds only a placeholder token, an empty throwaway config dir and
// an explicit env literal: no user settings, hooks, MCP, history, projects or
// viewer env (an inherited REPORT_VIEWER_* would let its Stop hook POST /signal
// and re-trigger a description). The prompt travels on stdin only, never argv.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../../../plugin-sdk.js";

// Gateway diagnostics, unless createClaudeDescriber is handed its own `log`.
const describerLog = createLogger("window-descriptions");

// Only a placeholder: the gateway replaces Authorization with the lease.
const PLACEHOLDER_TOKEN = "sk-ant-oat01-rv-gateway-placeholder";
// Anything that ignores ANTHROPIC_BASE_URL dies here instead of leaving the box.
const DEAD_PROXY = "http://127.0.0.1:9";
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const MAX_INSTRUCTION_BYTES = 16 * 1024;
const MAX_PROMPT_BYTES = 128 * 1024;
// A crashed server leaves its runtime dirs behind; a live run is far younger.
const STALE_RUNTIME_MS = 10 * 60_000;
const ERRORS = {
  claude_unavailable: "Claude is not installed or could not start.",
  claude_no_account: "No Claude account is available for window descriptions.",
  claude_limits: "Claude usage limits are reached.",
  claude_timeout: "Claude took too long to describe this window.",
  claude_cancelled: "Description cancelled.",
  claude_stopped: "The description service is stopping.",
  claude_output_limit: "Claude exceeded the output size limit.",
  claude_invalid_answer: "Claude returned an unusable description.",
  claude_failed: "Claude could not describe this window.",
};
// Classified from bounded CLI output only; the text itself never leaves here.
const NO_ACCOUNT = /No authenticated Claude account/i;
const LIMITS = /usage limit|rate[ _-]?limit|\b429\b|limit (?:reached|exceeded)|quota|too many requests/i;
const API_ERROR = /API Error|Request timed out|Connection error|ECONNREFUSED|socket hang up/i;

function failure(code) {
  const known = Object.hasOwn(ERRORS, code) ? code : "claude_failed";
  return Object.assign(new Error(ERRORS[known]), { code: known });
}

function plainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resultEvent(stdout) {
  let value;
  try { value = JSON.parse(stdout); } catch { return null; }
  // --verbose prints every message as an array; plain json prints the result.
  if (Array.isArray(value)) value = value.findLast((item) => item?.type === "result");
  return plainObject(value) && value.type === "result" ? value : null;
}

// No --json-schema: the CLI implements it as a forced StructuredOutput tool
// call (an extra tool and turn). Read structured_output if a CLI ever sends
// one; otherwise the result text must be one JSON object, optionally fenced.
function answerValue(result) {
  if (plainObject(result.structured_output)) return result.structured_output;
  if (typeof result.result !== "string") return null;
  let text = result.result.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  try {
    const value = JSON.parse(text);
    return plainObject(value) ? value : null;
  } catch { return null; }
}

// The alias resolves to a dated model id; report it when the run used one.
function usedModel(result, fallback) {
  const used = plainObject(result.modelUsage) ? Object.keys(result.modelUsage) : [];
  return used.length === 1 && /^[\w.[\]-]{1,100}$/.test(used[0]) ? used[0] : fallback;
}

// 2.1.288 reports an API failure as subtype "success" with is_error, an
// api_error_status and terminal_reason "api_error" (pinned by --native).
function interpret({ code, stdout, stderr }, model) {
  const result = resultEvent(stdout);
  if (code === 0 && result && result.is_error !== true && result.subtype === "success") {
    const value = answerValue(result);
    if (!value) throw failure("claude_invalid_answer");
    return { value, model: usedModel(result, model) };
  }
  const errors = Array.isArray(result?.errors) ? result.errors.filter((item) => typeof item === "string") : [];
  const text = [typeof result?.result === "string" ? result.result : "", ...errors, stderr, result ? "" : stdout].join("\n");
  if (NO_ACCOUNT.test(text)) throw failure("claude_no_account");
  if (result?.api_error_status === 429 || LIMITS.test(text)) throw failure("claude_limits");
  // A transport/provider error or a crash is a failed call; a run that reached
  // a result (is_error, a non-success subtype) or exited 0 without one is an
  // unusable answer.
  if (result ? result.terminal_reason === "api_error" || API_ERROR.test(text) : code !== 0) throw failure("claude_failed");
  throw failure("claude_invalid_answer");
}

function childEnvironment({ claudePath, runtimeRoot, configDir, baseUrl }) {
  // A literal allowlist, never a filtered process.env copy.
  return {
    PATH: [path.dirname(claudePath), ...SYSTEM_PATH].join(":"),
    HOME: runtimeRoot, TMPDIR: runtimeRoot, LANG: "en_US.UTF-8",
    CLAUDE_CONFIG_DIR: configDir, CLAUDE_SECURESTORAGE_CONFIG_DIR: configDir,
    CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN, ANTHROPIC_BASE_URL: baseUrl,
    HTTP_PROXY: DEAD_PROXY, HTTPS_PROXY: DEAD_PROXY, ALL_PROXY: DEAD_PROXY, NO_PROXY: "127.0.0.1,localhost",
    DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_AGENT_VIEW: "1",
    ENABLE_CLAUDEAI_MCP_SERVERS: "false", NO_COLOR: "1",
  };
}

function cliArguments(model, instructions) {
  return [
    "-p", "--output-format", "json", "--model", model, "--effort", "low",
    "--tools", "", "--strict-mcp-config", "--setting-sources", "user",
    "--disable-slash-commands", "--no-session-persistence", "--system-prompt", instructions,
  ];
}

// createGateway (claude-inference-gateway.js createClaudeInferenceGateway's
// contract) and route (a background lease) are required; describeFailure
// (describeGatewayFailure's) only words the diagnostic line.
export function createClaudeDescriber({
  claudePath, route, createGateway, describeFailure = () => "inference gateway reported a failure",
  tmpRoot = os.tmpdir(), timeoutMs = 60_000, maxOutputBytes = 64 * 1024,
  spawnImpl = spawn, model = "sonnet",
  runtimePrefix = "rv-window-desc-claude-", log = describerLog,
} = {}) {
  if (typeof claudePath !== "string" || !path.isAbsolute(claudePath)) throw new TypeError("claudePath must be an absolute path");
  if (typeof route !== "function") throw new TypeError("An account route callback is required");
  if (typeof createGateway !== "function") throw new TypeError("An inference gateway factory is required");
  if (typeof describeFailure !== "function") throw new TypeError("describeFailure must be a function");
  if (typeof runtimePrefix !== "string" || !/^[\w.-]+$/.test(runtimePrefix)) throw new TypeError("runtimePrefix must be a plain directory-name prefix");
  if (typeof model !== "string" || !/^[\w.[\]-]{1,100}$/.test(model)) throw new TypeError("model must be a plain model name");
  const active = new Set();
  const pending = new Set();
  let stopped = false;
  let gateway = null;
  let listening = null;

  function sweepStaleRuntimes() {
    void (async () => {
      const cutoff = Date.now() - STALE_RUNTIME_MS;
      for (const name of await fs.readdir(tmpRoot)) {
        if (!name.startsWith(runtimePrefix)) continue;
        const dir = path.join(tmpRoot, name);
        const stat = await fs.lstat(dir).catch(() => null);
        if (stat?.isDirectory() && stat.mtimeMs < cutoff) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    })().catch(() => {});
  }

  function listen() {
    if (!listening) {
      sweepStaleRuntimes();
      const owned = createGateway({
        route, maxConcurrentRequests: 4, upstreamTimeoutMs: 90_000,
        // Bounded fields only (codes, numbers): never a lease, prompt or upstream body.
        diagnostic: (failure) => log.warn(`[window-descriptions] Claude ${describeFailure(failure)}`),
      });
      gateway = owned;
      listening = owned.start().catch((error) => {
        // A failed start may be retried by the next describe, never after stop.
        if (!stopped && gateway === owned) { gateway = null; listening = null; void owned.close().catch(() => {}); }
        throw error;
      });
    }
    return listening;
  }

  function run(args, { cwd, env, input, signal }) {
    return new Promise((resolve, reject) => {
      let child;
      let stdout = "";
      let stderr = "";
      let bytes = 0;
      let error = null;
      let finished = false;
      let timer;
      const killGroup = () => {
        if (!child?.pid) return;
        // Detached: one process group per run, so descendants die with the CLI.
        try { process.kill(-child.pid, "SIGKILL"); } catch {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
        }
      };
      const cancel = (reason) => { error ||= reason; killGroup(); };
      const onAbort = () => cancel(failure("claude_cancelled"));
      const finish = (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        active.delete(cancel);
        killGroup();
        if (error) reject(error);
        else resolve({ code, stdout, stderr });
      };
      try {
        child = spawnImpl(claudePath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
      } catch { reject(failure("claude_unavailable")); return; }
      active.add(cancel);
      timer = setTimeout(() => cancel(failure("claude_timeout")), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      const consume = (chunk, toStderr) => {
        if (error) return;
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxOutputBytes) { cancel(failure("claude_output_limit")); return; }
        if (toStderr) stderr += chunk;
        else stdout += chunk;
      };
      child.stdout.on("data", (chunk) => consume(chunk, false));
      child.stderr.on("data", (chunk) => consume(chunk, true));
      child.on("error", () => { error ||= failure(child.pid ? "claude_failed" : "claude_unavailable"); finish(null); });
      // A leftover descendant holding stdout would otherwise delay "close".
      child.on("exit", killGroup);
      child.on("close", finish);
      // A spawn failure also breaks stdin; its "error" event names the cause.
      child.stdin.on("error", () => { if (child.pid) cancel(failure("claude_failed")); });
      if (signal?.aborted || stopped) cancel(failure(stopped ? "claude_stopped" : "claude_cancelled"));
      else child.stdin.end(input);
    });
  }

  async function describe({ instructions, prompt, signal } = {}) {
    if (stopped) throw failure("claude_stopped");
    if (signal?.aborted) throw failure("claude_cancelled");
    // Instructions are fixed server text (argv); the digest is stdin only.
    if (typeof instructions !== "string" || !instructions.trim() || instructions.startsWith("-") ||
      instructions.includes("\0") || Buffer.byteLength(instructions) > MAX_INSTRUCTION_BYTES ||
      typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw failure("claude_failed");
    const operation = (async () => {
      let runtimeRoot;
      try {
        const { baseUrl } = await listen();
        if (stopped) throw failure("claude_stopped");
        if (signal?.aborted) throw failure("claude_cancelled");
        runtimeRoot = await fs.mkdtemp(path.join(tmpRoot, runtimePrefix));
        await fs.chmod(runtimeRoot, 0o700);
        // An empty, throwaway config: never a cswap profile, whose projects/
        // and history.jsonl are links into the user's real Claude home.
        const configDir = path.join(runtimeRoot, ".claude");
        await fs.mkdir(configDir, { mode: 0o700 });
        const onboarded = JSON.stringify({ hasCompletedOnboarding: true });
        await Promise.all([runtimeRoot, configDir].map((dir) =>
          fs.writeFile(path.join(dir, ".claude.json"), onboarded, { mode: 0o600 })));
        if (stopped) throw failure("claude_stopped");
        const output = await run(cliArguments(model, instructions), {
          cwd: runtimeRoot, input: prompt, signal,
          env: childEnvironment({ claudePath, runtimeRoot, configDir, baseUrl }),
        });
        return interpret(output, model);
      } catch (error) {
        if (Object.hasOwn(ERRORS, error?.code)) throw failure(error.code);
        throw failure(stopped ? "claude_stopped" : "claude_failed");
      } finally {
        if (runtimeRoot) await fs.rm(runtimeRoot, { recursive: true, force: true }).catch(() => {});
      }
    })();
    pending.add(operation);
    const settle = () => pending.delete(operation);
    operation.then(settle, settle);
    return operation;
  }

  async function stop() {
    stopped = true;
    for (const cancel of active) cancel(failure("claude_stopped"));
    const closing = gateway ? gateway.close() : null;
    await Promise.allSettled([...pending, closing]);
  }

  return { describe, stop };
}
