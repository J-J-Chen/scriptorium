// @ts-check
// Pure credit-usage shape helpers shared by the server and its regression
// probe. Anthropic reports money in minor units; Codex reports decimal credit
// strings. Normalize both to major numeric values before they reach the FE.

function finiteNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizedPercent(value) {
  const number = finiteNumber(value);
  if (number == null) return null;
  return Math.max(0, Math.min(100, Math.round(number)));
}

function minorToMajor(value, exponent) {
  const amount = finiteNumber(value);
  const places = finiteNumber(exponent);
  if (amount == null || places == null || !Number.isInteger(places)) return null;
  const divisor = 10 ** places;
  return Number.isFinite(divisor) && divisor !== 0 ? amount / divisor : null;
}

function normalizedCurrency(value) {
  return typeof value === "string" && value.trim()
    ? value.trim().toUpperCase()
    : null;
}

function epochReset(value) {
  const epoch = finiteNumber(value);
  if (epoch == null || epoch <= 0) return null;
  const millis = epoch > 1e12 ? epoch : epoch * 1000;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizeClaudeCreditUsage(data) {
  const extra = data?.extra_usage;
  const spend = data?.spend;
  if (!extra?.is_enabled && !spend?.enabled) return null;

  const places = finiteNumber(extra?.decimal_places) ?? 2;
  const used =
    extra?.used_credits != null
      ? minorToMajor(extra.used_credits, places)
      : minorToMajor(spend?.used?.amount_minor, spend?.used?.exponent ?? 2);
  const limit =
    extra?.monthly_limit != null
      ? minorToMajor(extra.monthly_limit, places)
      : minorToMajor(spend?.limit?.amount_minor, spend?.limit?.exponent ?? 2);
  const derivedPercent =
    used != null && limit != null && limit > 0 ? (used / limit) * 100 : null;
  const pct = normalizedPercent(
    extra?.utilization ?? spend?.percent ?? derivedPercent,
  );
  if (pct == null && used == null && limit == null) return null;

  return {
    pct,
    used,
    limit,
    currency: normalizedCurrency(
      extra?.currency ?? spend?.used?.currency ?? spend?.limit?.currency,
    ),
    resetsAt: null,
  };
}

export function normalizeCodexCreditUsage(rateLimits) {
  const individual =
    rateLimits?.individual_limit ?? rateLimits?.individualLimit;
  if (!individual || typeof individual !== "object") return null;

  const used = finiteNumber(individual.used);
  const limit = finiteNumber(individual.limit);
  const remaining = finiteNumber(
    individual.remaining_percent ?? individual.remainingPercent,
  );
  const derivedPercent =
    used != null && limit != null && limit > 0 ? (used / limit) * 100 : null;
  const pct = normalizedPercent(
    remaining == null ? derivedPercent : 100 - remaining,
  );
  if (pct == null && used == null && limit == null) return null;

  return {
    pct,
    used,
    limit,
    currency: null,
    resetsAt: epochReset(individual.resets_at ?? individual.resetsAt),
  };
}
