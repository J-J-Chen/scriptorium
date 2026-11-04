// Read effective review-agent settings without starting a thread or a turn.
// Codex resolves its own user/profile/project layers; only model and effort
// leave this module. Raw config, credentials, and subprocess errors stay private.
import path from "node:path";
import { spawn } from "node:child_process";
import { childEnv, validateAgentLaunchSettings } from "../../../plugin-sdk.js";

const CACHE_MS = 15_000;
const ERROR_CACHE_MS = 3_000;
const MAX_CACHE_ENTRIES = 100;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_PAGES = 5;
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const READ_ERROR = "Could not read the effective Codex settings.";
const NOT_INSTALLED_ERROR = "codex not installed";

function cleanModel(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,199}$/.test(value) ? value : null;
}

// `terminalEffort` is the effort the terminal wrapper pins (config.js
// CODEX_DEFAULTS.effort), or null when none is configured and Codex's own
// config decides (phase 0 increment 0.7c).
function initialSettings(preset, terminalEffort = null) {
  const terminal = preset.provider === "codex" ? terminalEffort : null;
  return {
    provider: preset.provider,
    model: preset.model || null,
    effort: preset.effort || terminal,
    modelSource: preset.model ? "preset" : "unavailable",
    effortSource: preset.effort ? "preset" : terminal ? "terminal" : "unavailable",
  };
}

function readCodexSettings({ codexPath, env, spawnImpl, timeoutMs, preset, cwd, terminalEffort }) {
  const selected = initialSettings(preset, terminalEffort);
  const args = terminalEffort ? ["-c", `model_reasoning_effort=${JSON.stringify(terminalEffort)}`] : [];
  if (preset.model) args.push("-c", `model=${JSON.stringify(preset.model)}`);
  if (preset.effort) args.push("-c", `model_reasoning_effort=${JSON.stringify(preset.effort)}`);
  args.push("app-server");
  return new Promise((resolve) => {
    let child, timer, settled = false, buffer = "", receivedBytes = 0;
    let waitingId = 1, phase = "initialize", modelPages = 0;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.stdin.end(); } catch { /* process already gone */ }
      try { child?.kill("SIGKILL"); } catch { /* process already gone */ }
      resolve({ ...selected, ...(error ? { error: READ_ERROR } : {}) });
    };
    const send = (method, params, notification = false) => {
      if (settled) return;
      try {
        child.stdin.write(`${JSON.stringify({ ...(notification ? {} : { id: waitingId }), method, params })}\n`);
      } catch { finish(true); }
    };
    const next = (method, params) => {
      phase = method;
      waitingId += 1;
      send(method, params);
    };
    const readModels = (cursor) => {
      modelPages += 1;
      next("model/list", { includeHidden: true, limit: 100, ...(cursor ? { cursor } : {}) });
    };
    const response = (message) => {
      if (settled || message?.id !== waitingId) return;
      if (message.error || !message.result || typeof message.result !== "object") return finish(true);
      if (phase === "initialize") {
        send("initialized", {}, true);
        next("config/read", { cwd, includeLayers: false });
      } else if (phase === "config/read") {
        const config = message.result.config;
        if (!config || typeof config !== "object" || Array.isArray(config)) return finish(true);
        const model = cleanModel(config.model);
        if (model) {
          selected.model = model;
          selected.modelSource = model === preset.model ? "preset" : "config";
        }
        if (EFFORTS.has(config.model_reasoning_effort)) {
          selected.effort = config.model_reasoning_effort;
          selected.effortSource = selected.effort === preset.effort ? "preset"
            : terminalEffort && selected.effort === terminalEffort ? "terminal" : "config";
        }
        if (selected.model) finish(false);
        else readModels();
      } else if (phase === "model/list") {
        if (!Array.isArray(message.result.data)) return finish(true);
        const model = message.result.data.find((entry) => entry?.isDefault === true && cleanModel(entry.model));
        if (model) {
          selected.model = model.model;
          selected.modelSource = "catalog";
          finish(false);
        } else if (typeof message.result.nextCursor === "string" && message.result.nextCursor && modelPages < MAX_MODEL_PAGES) {
          readModels(message.result.nextCursor);
        } else finish(true);
      }
    };
    try {
      child = spawnImpl(codexPath, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      timer = setTimeout(() => finish(true), timeoutMs);
      child.on("error", () => finish(true));
      child.on("exit", () => finish(true));
      child.stdin.on("error", () => finish(true));
      child.stdout.on("error", () => finish(true));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (settled) return;
        receivedBytes += Buffer.byteLength(chunk);
        if (receivedBytes > MAX_OUTPUT_BYTES) return finish(true);
        buffer += chunk;
        let index;
        while (!settled && (index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let message;
          try { message = JSON.parse(line); } catch { finish(true); return; }
          response(message);
        }
      });
      send("initialize", { clientInfo: { name: "scriptorium-settings", version: "1.0.0" } });
    } catch { finish(true); }
  });
}

export function createPrReviewAgentSettings({
  codexPath = "codex", env = childEnv({}, { purpose: "tool" }), spawnImpl = spawn, timeoutMs = 8_000, now = Date.now,
  terminalEffort = null,
} = {}) {
  const spawnEnv = { ...env };
  const timeout = Math.max(50, Math.min(30_000, Number(timeoutMs) || 8_000));
  const cache = new Map();
  const pending = new Map();

  async function resolve(preset = {}, { cwd = process.cwd(), fresh = false } = {}) {
    const normalized = validateAgentLaunchSettings(preset);
    if (normalized.provider !== "codex") return initialSettings(normalized);
    // config.js resolved no codex binary (""): report it, never spawn.
    if (!codexPath) return { ...initialSettings(normalized, terminalEffort), error: NOT_INSTALLED_ERROR };
    const directory = path.resolve(cwd);
    const key = JSON.stringify([directory, normalized.model, normalized.effort]);
    if (pending.has(key)) return { ...await pending.get(key) };
    const cached = cache.get(key);
    if (!fresh && cached && cached.expiresAt > now()) return { ...cached.value };
    const request = readCodexSettings({ codexPath, env: spawnEnv, spawnImpl, timeoutMs: timeout, preset: normalized, cwd: directory, terminalEffort });
    pending.set(key, request);
    try {
      const value = await request;
      cache.delete(key);
      cache.set(key, { value, expiresAt: now() + (value.error ? ERROR_CACHE_MS : CACHE_MS) });
      while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
      return { ...value };
    } finally { pending.delete(key); }
  }

  return { resolve };
}
