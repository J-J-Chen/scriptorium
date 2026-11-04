// @ts-check
// plugins/usage/server/index.js — the usage plugin's server entry (phase 3
// increment 3.9; server.js held all of this inline until then). register(ctx)
// builds the reads (usage.js) with the features the host resolved, serves GET
// /api/usage, loads usage.json in the late boot hook and provides the
// anthropic Disconnect's usage.claudeCost service.
import path from "node:path";
import { createUsage } from "./usage.js";

export function register(ctx) {
  const on = (name) => ctx.features[name] === "on";
  const usage = createUsage({
    statePath: ctx.statePath("usage.json"),
    backupDir: path.join(ctx.services.get("core.stateDir"), "backups"),
    onProblem: ctx.services.get("core.stateProblems"),
    readRow: (key) => ctx.config.value(key),
    secrets: ctx.secrets,
    features: Object.freeze({
      claudeOauth: on("claudeOauth"),
      codex: on("codex"),
      codexLive: on("codexLive"),
      cursor: on("cursor"),
      anthropicAdminCost: on("anthropicAdminCost"),
    }),
    codexPath: ctx.caps.tool("codex")?.path || "",
    terminalPath: ctx.services.get("core.terminalPath"),
    keychain: ctx.caps.static?.platform === "darwin" && ctx.caps.has("security"),
    execFileImpl: (file, args, options) => ctx.platform.execAsync(file, args, options),
  });
  ctx.router.get("/api/usage", usage.route);
  ctx.lifecycle.on("late", () => usage.load());
  ctx.services.provide("usage.claudeCost", Object.freeze({ forget: usage.forgetClaudeCost, readOnly: usage.readOnly }));
}
