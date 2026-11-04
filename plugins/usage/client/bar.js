// plugins/usage/client/bar.js — token/credit usage bar (Claude + Codex +
// Cursor); public/js/widgets/usage.js until phase 3 increment 3.9. It fills
// index.html's #usageBar (hidden until a provider has numbers; core's
// service-navigation.js keys it).

import { escapeHtml } from "/js/core/util.js";
import { everyWhileVisible } from "/js/core/visible-interval.js";

const usageBarEl = document.querySelector("#usageBar");

const DEFAULT_WINDOWS = [
  { abbr: "5h", windowLabel: "5h", field: "fiveHour" },
  { abbr: "wk", windowLabel: "weekly", field: "weekly" },
];

const USAGE_PROVIDERS = [
  {
    key: "codex",
    label: "codex",
    cls: "usage-codex",
    creditLabel: "individual credits",
  },
  {
    key: "claude",
    label: "claude",
    cls: "usage-claude",
    creditLabel: "shared organization credits this month",
    costRows: [
      { abbr: "api", field: "total" },
      { abbr: "ws", field: "workspace" },
    ],
  },
  {
    key: "cursor",
    label: "cursor",
    cls: "usage-cursor",
    windows: [],
    metrics: [
      { abbr: "in", field: "included", kind: "pct", windowLabel: "included usage" },
      { abbr: "ex", field: "extra", kind: "amount", windowLabel: "extra spend" },
      { abbr: "tm", field: "cap", kind: "pct", windowLabel: "team cap" },
    ],
  },
];

function usagePct(win) {
  return win && win.pct != null ? `${win.pct}%` : "–";
}

// Compact "time until reset" — single most-significant unit (e.g. 45m, 3h, 2d).
// No boundary means the window is idle (it only starts on next use), so label
// it rather than faking a countdown.
function usageReset(win) {
  if (!win || win.pct == null) return "";
  return usageResetAt(win.resetsAt);
}

function usageResetAt(resetsAt) {
  if (!resetsAt) return "idle";
  const ms = new Date(resetsAt).getTime() - Date.now();
  if (Number.isNaN(ms)) return "idle";
  if (ms <= 0) return "now";
  const mins = ms / 60000;
  if (mins < 60) return `${Math.max(1, Math.round(mins))}m`;
  const hours = mins / 60;
  if (hours < 24) return `${Math.round(hours)}h`;
  return `${Math.round(hours / 24)}d`;
}

function usageTitle(label, windowLabel, win) {
  if (!win || win.pct == null) return `${label} ${windowLabel}: no data`;
  let when = ", idle — window starts on next use";
  if (win.resetsAt) {
    const reset = new Date(win.resetsAt);
    if (!Number.isNaN(reset.getTime())) when = `, resets ${reset.toLocaleString()}`;
  }
  return `${label} ${windowLabel}: ${win.pct}% used${when}`;
}

// Compact dollar amount for the cost column: cents up to $100, whole dollars
// to $1000, then $1.2k.
function usageCostAmount(value) {
  const n = Number(value);
  if (value == null || !Number.isFinite(n)) return "–";
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
  if (n >= 100) return `$${Math.round(n)}`;
  return `$${n.toFixed(2)}`;
}

function usageWholeDollars(value) {
  const n = Number(value);
  if (value == null || !Number.isFinite(n)) return "–";
  return `$${Math.round(n).toLocaleString()}`;
}

function usageCostTitle(provider, cost) {
  const total = Number(cost.total ?? 0).toFixed(2);
  const workspace = Number(cost.workspace ?? 0).toFixed(2);
  return `${provider.label} API cost this month: $${total} org total, $${workspace} workspace`;
}

function usageMetricReset(metric) {
  if (!metric) return "";
  return usageResetAt(metric.resetsAt);
}

function usageMetricValue(row, metric) {
  if (row.kind === "amount") {
    if (metric?.used == null && row.field === "extra") return usageWholeDollars(0);
    if (!metric) return "–";
    return row.field === "extra" ? usageWholeDollars(metric.used) : usageCostAmount(metric.used);
  }
  if (!metric) return "–";
  return usagePct(metric);
}

function usageMetricTitle(provider, row, metric) {
  let label = row.windowLabel;
  if (row.field === "cap" && metric?.pool === "individual") label = "spend cap";
  const resolved =
    row.kind === "amount" && row.field === "extra" && metric?.used == null
      ? { ...(metric || {}), used: 0 }
      : metric;
  if (!resolved || (row.kind === "amount" ? resolved.used == null : resolved.pct == null)) {
    return `${provider.label} ${label}: no data`;
  }
  let when = ", reset time unavailable";
  if (resolved.resetsAt) {
    const reset = new Date(resolved.resetsAt);
    if (!Number.isNaN(reset.getTime())) when = `, resets ${reset.toLocaleString()}`;
  }
  const currency = resolved.currency || "USD";
  if (row.kind === "amount") {
    const amount = row.field === "extra"
      ? usageWholeDollars(resolved.used)
      : usageCreditAmount(resolved.used, currency);
    const of = resolved.limit != null
      ? ` of ${row.field === "extra" ? usageWholeDollars(resolved.limit) : usageCreditAmount(resolved.limit, currency)}`
      : "";
    return `${provider.label} ${label}: ${amount}${of}${when}`;
  }
  const exact = resolved.used != null && resolved.limit != null
    ? ` (${usageCreditAmount(resolved.used, currency)} of ${usageCreditAmount(
        resolved.limit,
        currency,
      )})`
    : "";
  return `${provider.label} ${label}: ${resolved.pct}% used${exact}${when}`;
}

function usageCreditAmount(value, currency) {
  const number = Number(value);
  if (value == null || !Number.isFinite(number)) return "–";
  const prefix = currency === "USD" ? "$" : "";
  const digits = currency ? 2 : 3;
  return `${prefix}${number.toLocaleString(undefined, {
    minimumFractionDigits: currency ? 2 : 0,
    maximumFractionDigits: digits,
  })}${currency && currency !== "USD" ? ` ${currency}` : ""}`;
}

function usageCreditReset(credits) {
  if (!credits || !credits.resetsAt) return "–";
  const reset = new Date(credits.resetsAt);
  return Number.isNaN(reset.getTime()) ? "–" : usageResetAt(credits.resetsAt);
}

function usageCreditsRow(provider, credits) {
  const pct = credits.pct != null ? `${credits.pct}%` : "–";
  const usageOnly = credits.source === "codex-usage-analytics" &&
    credits.pct == null && credits.limit == null && Number.isFinite(credits.used);
  const hasAmounts = credits.used != null && credits.limit != null;
  const exact = hasAmounts
    ? ` (${usageCreditAmount(credits.used, credits.currency)} of ${usageCreditAmount(
        credits.limit,
        credits.currency,
      )})`
    : "";
  let reset = ", reset time unavailable";
  if (credits.resetsAt) {
    const date = new Date(credits.resetsAt);
    if (!Number.isNaN(date.getTime())) reset = `, resets ${date.toLocaleString()}`;
  }
  let title = `${provider.label} ${provider.creditLabel}: ${pct} used${exact}${reset}`;
  let value = pct;
  const detail = usageCreditReset(credits);
  if (usageOnly) {
    value = credits.used.toLocaleString(undefined, {
      notation: "compact", maximumFractionDigits: 1,
    }).toLowerCase();
    title = `${provider.label}: ${usageCreditAmount(credits.used, null)} credits used this month${reset}`;
    const asOf = credits.asOf ? new Date(credits.asOf) : null;
    if (asOf && !Number.isNaN(asOf.getTime())) title += `, as of ${asOf.toLocaleString()}`;
  }
  const accessibleTitle = escapeHtml(title);
  return `<span class="usage-line" role="group" aria-label="${accessibleTitle}" title="${accessibleTitle}"><span class="usage-win" aria-hidden="true">cr</span><span class="usage-pct" aria-hidden="true">${escapeHtml(value)}</span><span class="usage-reset" aria-hidden="true">${escapeHtml(
    detail,
  )}</span></span>`;
}

function renderUsage(data) {
  const parts = USAGE_PROVIDERS.map((provider) => {
    const usage = data && data[provider.key];
    if (!usage) return "";
    const metricRows = (provider.metrics ?? []).map((row) => {
      const metric = usage[row.field];
      const title = escapeHtml(usageMetricTitle(provider, row, metric));
      return `<span class="usage-line" role="group" aria-label="${title}" title="${title}"><span class="usage-win" aria-hidden="true">${row.abbr}</span><span class="usage-pct" aria-hidden="true">${usageMetricValue(
        row,
        metric,
      )}</span><span class="usage-reset" aria-hidden="true">${escapeHtml(
        usageMetricReset(metric),
      )}</span></span>`;
    }).join("");
    const rows = metricRows || (provider.windows ?? DEFAULT_WINDOWS)
      .map((row) => {
        const win = usage[row.field];
        return `<span class="usage-line" title="${escapeHtml(
          usageTitle(provider.label, row.windowLabel, win),
        )}"><span class="usage-win">${row.abbr}</span><span class="usage-pct">${usagePct(
          win,
        )}</span><span class="usage-reset">${usageReset(win)}</span></span>`;
      })
      .join("");
    const creditsRow = !provider.metrics && usage.credits
      ? usageCreditsRow(provider, usage.credits)
      : "";
    // Extra column: Claude month-to-date API cost, or Cursor's on-demand pool.
    const costSpecs = provider.costRows ?? [
      { abbr: "api", field: "total" },
      { abbr: "ws", field: "workspace" },
    ];
    const costRows = !provider.metrics && usage.cost
      ? costSpecs
          .map(
            (row) =>
              `<span class="usage-line" title="${escapeHtml(
                usageCostTitle(provider, usage.cost),
              )}"><span class="usage-win">${row.abbr}</span><span class="usage-pct">${usageCostAmount(
                usage.cost[row.field],
              )}</span></span>`,
          )
          .join("")
      : "";
    const lines = costRows
      ? `<span class="usage-cols"><span class="usage-lines">${rows}${creditsRow}</span><span class="usage-lines usage-cost">${costRows}</span></span>`
      : `<span class="usage-lines">${rows}${creditsRow}</span>`;
    return `<div class="usage-prov ${provider.cls}" role="group" aria-label="${escapeHtml(
      `${provider.label} usage`,
    )}">${lines}</div>`;
  }).filter(Boolean);

  if (!parts.length) {
    usageBarEl.hidden = true;
    usageBarEl.innerHTML = "";
    return;
  }
  usageBarEl.innerHTML = parts.join("");
  usageBarEl.hidden = false;
}

export async function refreshUsage() {
  try {
    const response = await fetch("/api/usage");
    if (!response.ok) return;
    renderUsage(await response.json());
  } catch {
    /* usage is best-effort; leave the last good values in place */
  }
}

// The 60s poll rests while the tab is hidden; the host's refresh-on-return
// entry (index.js) is the one refresh on return.
export function startUsagePolling() {
  refreshUsage();
  everyWhileVisible(refreshUsage, 60000, { runOnReturn: false });
}
