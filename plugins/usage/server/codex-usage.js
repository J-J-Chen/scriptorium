// @ts-check
// Pure Codex usage-shape helpers shared by the server and its regression probe.
// Rollout events use snake_case; app-server responses use camelCase.

export function isAccountCodexLimit(rl) {
  if (!rl || typeof rl !== "object") return false;

  const limitId = rl.limit_id ?? rl.limitId;
  if (limitId != null) return limitId === "codex";

  if (Object.hasOwn(rl, "limit_name")) return rl.limit_name == null;
  if (Object.hasOwn(rl, "limitName")) return rl.limitName == null;
  return false;
}

export function pickAccountRateLimits(result) {
  if (!result || typeof result !== "object") return null;
  if (isAccountCodexLimit(result.rateLimits)) return result.rateLimits;

  const byId = result.rateLimitsByLimitId;
  if (!byId || typeof byId !== "object") return null;
  if (isAccountCodexLimit(byId.codex)) return byId.codex;
  return Object.values(byId).find(isAccountCodexLimit) ?? null;
}
