// @ts-check
// The account rate-limit endpoint can report credit availability without any
// numeric usage. Codex's workspace usage analytics supplies consumed credits;
// it does not supply a monthly allowance, so this reader never invents one.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { codexHome as defaultCodexHome } from "../../../plugin-sdk.js";

const USAGE_ENDPOINT =
  "https://chatgpt.com/backend-api/wham/usage/daily-workspace-user-token-usage-breakdown";

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function totalCredits(payload, startDate, endDate) {
  // The similarly named non-workspace endpoint reports percentages. Those are
  // not additive credits and must never be accepted as this source.
  if (payload?.units !== "credits" || payload?.group_by !== "day" || !Array.isArray(payload.data)) {
    return null;
  }

  const seenDates = new Set();
  let used = 0;
  for (const day of payload.data) {
    if (!isCalendarDate(day?.date) || day.date < startDate || day.date > endDate ||
        seenDates.has(day.date) || !Array.isArray(day.models)) {
      return null;
    }
    seenDates.add(day.date);
    for (const model of day.models) {
      if (!Number.isFinite(model?.credits) || model.credits < 0) return null;
      // premium_usage_values contains another breakdown of the same usage.
      // Adding its surface totals would count those credits twice.
      used += model.credits;
      if (!Number.isFinite(used)) return null;
    }
  }
  return used;
}

export async function readCodexMonthlyCreditUsage({
  codexHome = defaultCodexHome(),
  now = Date.now(),
  fetchImpl = globalThis.fetch,
} = {}) {
  try {
    const currentDate = new Date(now);
    if (!Number.isFinite(currentDate.getTime())) return null;
    const endDate = currentDate.toISOString().slice(0, 10);
    const month = endDate.slice(0, 7);
    const startDate = `${month}-01`;
    const resetsAt = new Date(Date.UTC(
      currentDate.getUTCFullYear(), currentDate.getUTCMonth() + 1, 1,
    )).toISOString();

    // Read Codex's own credentials afresh so its login/token refresh remains
    // authoritative. Tokens stay in memory and are never returned or persisted.
    const auth = JSON.parse(await readFile(path.join(codexHome, "auth.json"), "utf8"));
    const accessToken = auth?.tokens?.access_token;
    const accountId = auth?.tokens?.account_id;
    if (typeof accessToken !== "string" || !accessToken.trim() ||
        typeof accountId !== "string" || !accountId.trim()) return null;

    const url = new URL(USAGE_ENDPOINT);
    url.searchParams.set("start_date", startDate);
    url.searchParams.set("end_date", endDate);
    url.searchParams.set("group_by", "day");
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "ChatGPT-Account-Id": accountId,
        "User-Agent": "codex_cli_rs/0.153.3",
        Originator: "codex_cli_rs",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 200) return null;
    const payload = await response.json();
    const used = totalCredits(payload, startDate, endDate);
    if (used === null) return null;

    const freshness = payload.data_freshness_ts;
    const asOf = typeof freshness === "string" && /^\d{4}-\d{2}-\d{2}T/.test(freshness) &&
      Number.isFinite(Date.parse(freshness)) ? freshness : null;
    return {
      pct: null,
      used,
      limit: null,
      currency: null,
      resetsAt,
      month,
      source: "codex-usage-analytics",
      asOf,
      fetchedAt: currentDate.getTime(),
    };
  } catch {
    // Missing/expired login, unavailable networking and schema changes leave
    // this optional reporting source unavailable; no CLI operation depends on it.
    return null;
  }
}
