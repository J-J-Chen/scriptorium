// Cursor usage for the top-bar widget. Reads the signed-in Cursor CLI/IDE
// login (keychain first, then the IDE state DB) and asks the same dashboard
// RPC the Settings → Usage page uses. Tokens stay in memory and are never
// returned or persisted. The usage plugin calls it only while its cursor
// feature is on (manifest.js); =0 still makes the reader itself return null.
// REPORT_VIEWER_CURSOR_USAGE_FIXTURE=<json> is the isolated-probe seam (an
// isolated instance's =1 needs it).
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const CURSOR_USAGE_API_DEFAULT = "https://api2.cursor.sh";
const CURSOR_OAUTH_CLIENT_ID = "KbZUR41cY7W6zRSdpSUJ7I7mLYBKOCmB";
const KEYCHAIN_ACCOUNT = "cursor-user";
const KEYCHAIN_ACCESS = "cursor-access-token";
const KEYCHAIN_REFRESH = "cursor-refresh-token";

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

function centsToUsd(value) {
  const cents = finiteNumber(value);
  return cents == null ? null : cents / 100;
}

function usdCents(value) {
  const usd = finiteNumber(value);
  return usd == null ? null : Math.round(usd * 100) / 100;
}

export function defaultCursorStateDb(home = os.homedir()) {
  return path.join(
    home,
    "Library",
    "Application Support",
    "Cursor",
    "User",
    "globalStorage",
    "state.vscdb",
  );
}

// Dashboard cycle bounds arrive as unix-ms strings; older shapes use RFC3339.
export function parseCursorTimestamp(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && !/^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  const epoch = finiteNumber(value);
  if (epoch == null || epoch <= 0) return null;
  const millis = epoch > 1e12 ? epoch : epoch * 1000;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Included total usage is planUsage.totalPercentUsed (the seat's whole
// included allowance), not the includedSpend/limit meter.
export function normalizeCursorCredits(plan, resetsAt) {
  if (!plan || typeof plan !== "object") return null;
  const rawPct = finiteNumber(plan.totalPercentUsed);
  const used = centsToUsd(plan.totalSpend);
  const pct = normalizedPercent(rawPct);
  const limit =
    used != null && rawPct != null && rawPct > 0
      ? usdCents(used / (rawPct / 100))
      : null;
  if (pct == null && used == null) return null;
  return {
    pct,
    used,
    limit,
    currency: "USD",
    resetsAt: resetsAt ?? null,
  };
}

export function capLimitUsd(spendLimit) {
  if (!spendLimit || typeof spendLimit !== "object") return null;
  const pooled = centsToUsd(spendLimit.pooledLimit);
  if (pooled != null && pooled > 0) {
    return { limit: pooled, pool: "team" };
  }
  const individual = centsToUsd(spendLimit.individualLimit);
  if (individual != null && individual > 0) {
    return { limit: individual, pool: "individual" };
  }
  return null;
}

// Team pooledUsed/totalSpend is the whole seat pool, not this user's extra.
export function personalExtraUsd(spendLimit, selfSpendCents) {
  if (selfSpendCents != null) return centsToUsd(selfSpendCents);
  if (!spendLimit || typeof spendLimit !== "object") return null;
  const individual = centsToUsd(spendLimit.individualUsed);
  if (individual != null) return individual;
  if (spendLimit.limitType === "team" || finiteNumber(spendLimit.pooledLimit) != null) {
    return null;
  }
  return centsToUsd(spendLimit.totalSpend);
}

export function extraSpendUsd(spendLimit, selfSpendCents) {
  return personalExtraUsd(spendLimit, selfSpendCents);
}

export function normalizeCursorCap(spendLimit, resetsAt) {
  const cap = capLimitUsd(spendLimit);
  if (!cap) return null;
  const used =
    cap.pool === "team"
      ? centsToUsd(spendLimit.pooledUsed) ?? 0
      : centsToUsd(spendLimit.individualUsed) ?? 0;
  const pct = normalizedPercent(cap.limit > 0 ? (used / cap.limit) * 100 : null);
  return {
    pct,
    used,
    limit: cap.limit,
    currency: "USD",
    resetsAt: resetsAt ?? null,
    pool: cap.pool,
  };
}

export function normalizeCursorExtra(spendLimit, extraUsed, resetsAt) {
  if (extraUsed == null) return null;
  const cap = capLimitUsd(spendLimit);
  const limit = cap?.limit ?? null;
  const pct =
    limit != null && limit > 0
      ? normalizedPercent((extraUsed / limit) * 100)
      : null;
  return {
    pct,
    used: extraUsed,
    limit,
    currency: "USD",
    resetsAt: resetsAt ?? null,
    ...(cap?.pool ? { pool: cap.pool } : {}),
  };
}

export function normalizeCursorPeriodUsage(data, selfSpendCents) {
  if (!data || typeof data !== "object") return null;
  const resetsAt = parseCursorTimestamp(data.billingCycleEnd);
  const included = normalizeCursorCredits(data.planUsage, resetsAt);
  const cap = normalizeCursorCap(data.spendLimitUsage, resetsAt);
  let extraUsed = personalExtraUsd(
    data.spendLimitUsage,
    selfSpendCents ?? data.selfSpendCents,
  );
  // Cursor omits a member's spendCents when it is 0. A missed team-spend
  // lookup used to drop the extra row entirely, and the card rendered "–".
  if (extraUsed == null && cap?.pool === "team") extraUsed = 0;
  const extra = normalizeCursorExtra(data.spendLimitUsage, extraUsed, resetsAt);
  if (!included && !extra && !cap) return null;
  return {
    ...(included ? { included } : {}),
    ...(extra ? { extra } : {}),
    ...(cap ? { cap } : {}),
  };
}

function jwtExpMs(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const padded = parts[1] + "=".repeat((4 - (parts[1].length % 4)) % 4);
    const claims = JSON.parse(Buffer.from(padded, "base64url").toString("utf8"));
    const exp = finiteNumber(claims?.exp);
    return exp == null ? null : exp * 1000;
  } catch {
    return null;
  }
}

function jwtIsExpired(token, now, skewMs = 60_000) {
  const expMs = jwtExpMs(token);
  return expMs != null && expMs <= now + skewMs;
}

async function keychainPassword(service, execFileImpl) {
  try {
    const { stdout } = await execFileImpl(
      "security",
      ["find-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT, "-w"],
      { timeout: 4000 },
    );
    const token = String(stdout || "").trim();
    return token || null;
  } catch {
    return null;
  }
}

async function sqliteAccessToken(dbPath, execFileImpl) {
  if (!dbPath) return null;
  try {
    const { stdout } = await execFileImpl(
      "sqlite3",
      ["-readonly", dbPath, "SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken';"],
      { timeout: 4000 },
    );
    const token = String(stdout || "").trim();
    return token || null;
  } catch {
    return null;
  }
}

async function refreshAccessToken(refreshToken, fetchImpl, apiBase) {
  try {
    const response = await fetchImpl(`${apiBase}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: CURSOR_OAUTH_CLIENT_ID,
        refresh_token: refreshToken,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (payload?.shouldLogout) return null;
    const next = payload?.access_token;
    return typeof next === "string" && next.trim() ? next.trim() : null;
  } catch {
    return null;
  }
}

function dashboardHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
  };
}

async function fetchPeriodUsage(token, fetchImpl, apiBase) {
  return fetchImpl(`${apiBase}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`, {
    method: "POST",
    headers: dashboardHeaders(token),
    body: "{}",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
}

async function dashboardJson(token, fetchImpl, apiBase, method, body, httpMethod = "POST") {
  const url = method.startsWith("/")
    ? `${apiBase}${method}`
    : `${apiBase}/aiserver.v1.DashboardService/${method}`;
  const response = await fetchImpl(url, {
    method: httpMethod,
    headers: httpMethod === "GET"
      ? { Authorization: `Bearer ${token}`, Accept: "application/json" }
      : dashboardHeaders(token),
    ...(httpMethod === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

// GetTeamSpend is the only place a team plan reports this user's on-demand
// cents. The response lists the whole team — keep only our row's spendCents
// in memory and never persist the payload.
async function readSelfSpendCents(token, fetchImpl, apiBase) {
  const profile = await dashboardJson(
    token,
    fetchImpl,
    apiBase,
    "/auth/full_stripe_profile",
    null,
    "GET",
  );
  const teamId = finiteNumber(profile?.teamId);
  if (teamId == null) return null;
  const members = await dashboardJson(token, fetchImpl, apiBase, "GetTeamMembers", {
    teamId: String(teamId),
  });
  const userId = finiteNumber(members?.userId);
  if (userId == null) return null;
  let page = 1;
  while (page <= 20) {
    const spend = await dashboardJson(token, fetchImpl, apiBase, "GetTeamSpend", {
      teamId,
      page,
      pageSize: 50,
    });
    if (!spend) return null;
    for (const row of spend.teamMemberSpend || []) {
      if (finiteNumber(row?.userId) !== userId) continue;
      const cents = finiteNumber(row.spendCents);
      return cents == null ? 0 : cents;
    }
    const totalPages = finiteNumber(spend.totalPages) ?? 1;
    if (page >= totalPages) break;
    page += 1;
  }
  return null;
}

function needsTeamSpendLookup(period) {
  const spend = period?.spendLimitUsage;
  if (!spend || typeof spend !== "object") return false;
  if (finiteNumber(spend.individualUsed) != null) return false;
  return spend.limitType === "team" || finiteNumber(spend.pooledLimit) != null;
}

// `env`: the reader's rows by their REPORT_VIEWER_ names, as config.js resolved
// them (process > file > settings); the plugin passes them from ctx.config.
export async function readCursorUsage({
  env = {},
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  // promisify(execFile)'s shape, one seam for the keychain and sqlite3 reads
  // alike: the plugin passes its platform adapter's execAsync (counted, the
  // tool resolved through caps). Absent, both reads find no token.
  execFileImpl,
  homedir = os.homedir(),
} = {}) {
  if (env.REPORT_VIEWER_CURSOR_USAGE === "0") return null;
  if (env.REPORT_VIEWER_CURSOR_USAGE_FIXTURE) {
    try {
      const payload = JSON.parse(
        await readFile(env.REPORT_VIEWER_CURSOR_USAGE_FIXTURE, "utf8"),
      );
      return normalizeCursorPeriodUsage(payload);
    } catch {
      return null;
    }
  }
  const apiBase = String(env.REPORT_VIEWER_CURSOR_USAGE_API_BASE || CURSOR_USAGE_API_DEFAULT)
    .replace(/\/$/, "");
  let access = await keychainPassword(KEYCHAIN_ACCESS, execFileImpl);
  const refresh = await keychainPassword(KEYCHAIN_REFRESH, execFileImpl);
  if (!access) {
    access = await sqliteAccessToken(
      env.REPORT_VIEWER_CURSOR_STATE_DB || defaultCursorStateDb(homedir),
      execFileImpl,
    );
  }
  if (!access && !refresh) return null;
  if (!access || jwtIsExpired(access, now)) {
    if (!refresh) return null;
    access = await refreshAccessToken(refresh, fetchImpl, apiBase);
    if (!access) return null;
  }
  try {
    let response = await fetchPeriodUsage(access, fetchImpl, apiBase);
    if (response.status === 401 && refresh) {
      access = await refreshAccessToken(refresh, fetchImpl, apiBase);
      if (!access) return null;
      response = await fetchPeriodUsage(access, fetchImpl, apiBase);
    }
    if (!response.ok) return null;
    const period = await response.json();
    let selfSpendCents;
    if (needsTeamSpendLookup(period)) {
      try {
        selfSpendCents = await readSelfSpendCents(access, fetchImpl, apiBase);
      } catch {
        selfSpendCents = null;
      }
    }
    return normalizeCursorPeriodUsage(period, selfSpendCents);
  } catch {
    return null;
  }
}
