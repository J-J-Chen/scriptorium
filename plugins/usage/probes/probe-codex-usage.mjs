// Regression probe for Codex usage bucket selection, live-RPC failure handling,
// and the monthly credit analytics fallback. The integration half uses a fake
// Codex binary, mocked fetch, and an isolated server; it never calls a
// Codex/OpenAI endpoint or touches the live :3777 app.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isAccountCodexLimit,
  pickAccountRateLimits,
} from "../server/codex-usage.js";
import {
  normalizeClaudeCreditUsage,
  normalizeCodexCreditUsage,
} from "../server/usage-credits.js";
import { bootProbeServer, check, finish, requireNeeds, sleep, tmpDir } from "../../../scripts/probe-lib.mjs";

// The Claude legs drive a fake `security` (the Keychain read the usage plugin
// runs on macOS only; elsewhere it reads Claude Code's credentials file, which
// probe-usage-features covers).
requireNeeds(["macos"]);

check("missing bucket is not account-level", !isAccountCodexLimit(undefined));
check("missing RPC result safely returns null", pickAccountRateLimits(undefined) === null);
check(
  "snake_case account rollout is recognized",
  isAccountCodexLimit({ limit_id: "codex", limit_name: null }),
);
check(
  "snake_case model rollout is not account-level",
  !isAccountCodexLimit({
    limit_id: "codex_bengalfox",
    limit_name: "GPT-5.3-Codex-Spark",
  }),
);
check(
  "camelCase account response is recognized",
  isAccountCodexLimit({ limitId: "codex", limitName: null }),
);
check(
  "camelCase model response is not account-level",
  !isAccountCodexLimit({
    limitId: "codex_bengalfox",
    limitName: "GPT-5.3-Codex-Spark",
  }),
);

const resetEpoch = Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60;
const expectedReset = new Date(resetEpoch * 1000).toISOString();
const account = {
  limitId: "codex",
  limitName: "Codex account",
  primary: { usedPercent: 37, windowDurationMins: 10080, resetsAt: resetEpoch },
  secondary: null,
  individualLimit: {
    limit: "40000",
    used: "13200.5",
    remainingPercent: 67,
    resetsAt: resetEpoch,
  },
};
const model = {
  limitId: "codex_bengalfox",
  limitName: "GPT-5.3-Codex-Spark",
  primary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: resetEpoch + 570 },
  secondary: null,
};
check(
  "by-id account bucket wins over a named top-level model bucket",
  pickAccountRateLimits({
    rateLimits: model,
    rateLimitsByLimitId: { codex_bengalfox: model, codex: account },
  }) === account,
);
check(
  "camelCase Codex individual limit normalizes decimal credits",
  JSON.stringify(normalizeCodexCreditUsage(account)) ===
    JSON.stringify({
      pct: 33,
      used: 13200.5,
      limit: 40000,
      currency: null,
      resetsAt: expectedReset,
    }),
  JSON.stringify(normalizeCodexCreditUsage(account)),
);
check(
  "snake_case Codex individual limit uses remaining percent",
  normalizeCodexCreditUsage({
    individual_limit: {
      limit: "1000",
      used: "201.25",
      remaining_percent: 80,
      resets_at: resetEpoch,
    },
  })?.pct === 20,
);
check(
  "Claude extra usage normalizes minor-unit organization credits",
  JSON.stringify(
    normalizeClaudeCreditUsage({
      extra_usage: {
        is_enabled: true,
        monthly_limit: 500000,
        used_credits: 123450,
        utilization: 24.69,
        currency: "usd",
        decimal_places: 2,
      },
    }),
  ) ===
    JSON.stringify({
      pct: 25,
      used: 1234.5,
      limit: 5000,
      currency: "USD",
      resetsAt: null,
    }),
);
check(
  "Claude spend shape is a complete credit fallback",
  normalizeClaudeCreditUsage({
    spend: {
      enabled: true,
      percent: 25,
      used: { amount_minor: "1250", exponent: 2, currency: "USD" },
      limit: { amount_minor: "5000", exponent: 2, currency: "USD" },
    },
  })?.used === 12.5,
);

const fixtureRoot = tmpDir("codex-usage", { reap: true });
const fakeBin = path.join(fixtureRoot, "bin");
const fakeCodex = path.join(fakeBin, "codex");
const fakeSecurity = path.join(fakeBin, "security");
const calledPath = path.join(fixtureRoot, "codex-called");
const modePath = path.join(fixtureRoot, "codex-mode");
const pidPath = path.join(fixtureRoot, "codex-pid");
const codexHome = path.join(fixtureRoot, ".codex");
const analyticsCallsPath = path.join(fixtureRoot, "analytics-calls");
const analyticsCompletedPath = path.join(fixtureRoot, "analytics-completed");
const analyticsModePath = path.join(fixtureRoot, "analytics-mode");
const analyticsPreload = path.join(fixtureRoot, "analytics-preload.mjs");
const securityModePath = path.join(fixtureRoot, "security-mode");
// Every fake `security` call appends its argv here (the Keychain read).
const securityCallsPath = path.join(fixtureRoot, "security-calls");
const analyticsMonth = new Date().toISOString().slice(0, 7);
const analyticsToday = new Date().toISOString().slice(0, 10);
const analyticsAsOf = `${analyticsToday}T00:00:00Z`;
const analyticsReset = new Date(`${analyticsMonth}-01T00:00:00Z`);
analyticsReset.setUTCMonth(analyticsReset.getUTCMonth() + 1);
const analyticsPayload = {
  units: "credits",
  group_by: "day",
  data_freshness_ts: analyticsAsOf,
  data: [
    {
      date: analyticsToday,
      models: [
        { model: "model-a", speed: "standard", credits: 10.25 },
        { model: "model-b", speed: "standard", credits: 15.75 },
      ],
      // This is the same usage grouped a second way, not another 26 credits.
      premium_usage_values: { total_usage_credits: { cli: 20, exec: 6 } },
    },
  ],
};
fs.mkdirSync(fakeBin, { recursive: true });
fs.mkdirSync(codexHome, { recursive: true });
fs.writeFileSync(modePath, "error");
fs.writeFileSync(analyticsModePath, "error");
fs.writeFileSync(securityModePath, "fast");
fs.writeFileSync(
  path.join(codexHome, "auth.json"),
  JSON.stringify({ tokens: { access_token: "probe-token", account_id: "probe-account" } }),
);
fs.writeFileSync(
  analyticsPreload,
  `import fs from "node:fs";
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.origin === "https://chatgpt.com" &&
      url.pathname === "/backend-api/wham/usage/daily-workspace-user-token-usage-breakdown") {
    fs.appendFileSync(${JSON.stringify(analyticsCallsPath)}, "called\\n");
    if (fs.readFileSync(${JSON.stringify(analyticsModePath)}, "utf8").trim() !== "success") {
      return new Response("temporary failure", { status: 503 });
    }
    // Leave the refresh in flight long enough for two widget polls to overlap.
    await new Promise((resolve) => setTimeout(resolve, 150));
    fs.writeFileSync(${JSON.stringify(analyticsCompletedPath)}, "completed");
    return new Response(${JSON.stringify(JSON.stringify(analyticsPayload))}, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.origin === "https://chatgpt.com") {
    throw new Error("unexpected Codex endpoint in isolated probe");
  }
  return originalFetch(input, options);
};
`,
);
function analyticsCallCount() {
  return fs.existsSync(analyticsCallsPath)
    ? fs.readFileSync(analyticsCallsPath, "utf8").trim().split("\n").length
    : 0;
}
fs.writeFileSync(
  fakeCodex,
  `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(calledPath)}, "yes");
fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const newline = input.indexOf("\\n");
    if (newline < 0) break;
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.method === "account/rateLimits/read") {
      const mode = fs.readFileSync(${JSON.stringify(modePath)}, "utf8").trim();
      const account = ${JSON.stringify(account)};
      if (mode === "no-credits") account.individualLimit = null;
      const response = mode === "success" || mode === "no-credits"
        ? {
            id: message.id,
            result: {
              rateLimits: ${JSON.stringify(model)},
              rateLimitsByLimitId: {
                codex_bengalfox: ${JSON.stringify(model)},
                codex: account,
              },
            },
          }
        : {
            id: message.id,
            error: { code: -32000, message: "temporary startup failure" },
          };
      process.stdout.write(JSON.stringify(response) + "\\n");
    }
  }
});
`,
  { mode: 0o755 },
);
fs.writeFileSync(
  fakeSecurity,
  `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(securityCallsPath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const mode = fs.readFileSync(${JSON.stringify(securityModePath)}, "utf8").trim();
if (mode === "token") {
  process.stdout.write(JSON.stringify({ claudeAiOauth: { accessToken: "probe" } }));
  process.exit(0);
}
setTimeout(() => process.exit(44), mode === "slow" ? 1000 : 0);
`,
  { mode: 0o755 },
);

let harness;
async function waitForPidExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return true;
      throw error;
    }
    if (Date.now() >= deadline) return false;
    await sleep(20);
  }
}

// A local stand-in for the Claude usage endpoint that counts hits: the
// isolated seam (REPORT_VIEWER_CLAUDE_USAGE_URL) an isolated instance's
// CLAUDE_USAGE=1 needs before it reads the Keychain at all.
const claudeUsageHits = path.join(fixtureRoot, "claude-usage-hits");
const claudeUsageServer = http.createServer((_req, res) => {
  fs.appendFileSync(claudeUsageHits, "hit\n");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      five_hour: { utilization: 12, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
      seven_day: { utilization: 34, resets_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    }),
  );
});
await new Promise((resolve) => claudeUsageServer.listen(0, "127.0.0.1", resolve));
const claudeUsageUrl = `http://127.0.0.1:${claudeUsageServer.address().port}/usage`;
const claudeHitCount = () =>
  fs.existsSync(claudeUsageHits)
    ? fs.readFileSync(claudeUsageHits, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
const securityCalls = () =>
  fs.existsSync(securityCallsPath)
    ? fs.readFileSync(securityCallsPath, "utf8").trim().split("\n").filter(Boolean)
    : [];

// Every harness.start/restart below layers its own keys over this base. The
// Codex live read and the Claude usage read are =1 opt-ins (phase 0 increment
// 0.8); with both on here every later case keeps its meaning. (An isolated
// instance's Claude =1 also needs the usage URL, which the cases that reach
// the Keychain pass themselves.)
const baseEnv = {
  HOME: fixtureRoot,
  CODEX_HOME: codexHome,
  NODE_OPTIONS: `--import=${pathToFileURL(analyticsPreload).href}`,
  PATH: `${fakeBin}:/usr/bin:/bin:/opt/homebrew/bin`,
  ANTHROPIC_ADMIN_KEY: "",
  REPORT_VIEWER_REAL_CODEX: fakeCodex,
  REPORT_VIEWER_CODEX_LIVE_USAGE: "1",
  REPORT_VIEWER_CLAUDE_USAGE: "1",
};

try {
  // Every flag unset (a stranger's install): the usage plugin is off (3.9),
  // so /api/usage is the host's 503 and nothing reads. Then the plugin's own
  // row turns it on with the defaults alone: /api/usage answers, and neither
  // the fake codex nor the fake `security` is ever run, even with the Claude
  // usage seam set (so it is the feature's flag that holds them back). Cursor
  // is pinned off too, since its reader also asks the Keychain.
  {
    const offEnv = {
      ...baseEnv,
      REPORT_VIEWER_CODEX_LIVE_USAGE: "",
      REPORT_VIEWER_CLAUDE_USAGE: "",
      REPORT_VIEWER_CLAUDE_USAGE_URL: claudeUsageUrl,
      REPORT_VIEWER_CURSOR_USAGE: "",
    };
    const offHarness = await bootProbeServer({ env: offEnv });
    try {
      const pluginOff = await fetch(`http://127.0.0.1:${offHarness.port}/api/usage`);
      const pluginOffBody = await pluginOff.json().catch(() => null);
      const row = (await (await fetch(`http://127.0.0.1:${offHarness.port}/api/plugins`)).json()).plugins
        ?.find((plugin) => plugin.id === "usage");
      check(
        "every flag unset: the usage plugin is off and /api/usage is the host's 503 (no read runs)",
        pluginOff.status === 503 && pluginOffBody?.error?.code === "plugin_disabled" && row?.state === "off" &&
          !fs.existsSync(calledPath) && securityCalls().length === 0 && claudeHitCount() === 0,
        JSON.stringify({ status: pluginOff.status, body: pluginOffBody, row }),
      );
      await offHarness.restart({ SCRIPTORIUM_PLUGIN_USAGE: "1" });
      const offResponse = await fetch(`http://127.0.0.1:${offHarness.port}/api/usage`);
      const offPayload = await offResponse.json();
      const features = (await (await fetch(`http://127.0.0.1:${offHarness.port}/api/plugins`)).json()).plugins
        ?.find((plugin) => plugin.id === "usage")?.features;
      check(
        "the plugin's own row alone: /api/usage answers with no Claude or Cursor row (those features off)",
        offResponse.ok && offPayload.claude == null && offPayload.cursor == null &&
          features?.claudeOauth?.state === "off" && features?.cursor?.state === "off" && features?.codex?.state === "on",
        JSON.stringify({ offPayload, features }),
      );
      check(
        "the provider flags unset: no codex app-server, no `security` call, no analytics or Claude usage request",
        !fs.existsSync(calledPath) && securityCalls().length === 0 && analyticsCallCount() === 0 &&
          claudeHitCount() === 0,
        JSON.stringify({
          codex: fs.existsSync(calledPath),
          security: securityCalls().length,
          analytics: analyticsCallCount(),
          claude: claudeHitCount(),
        }),
      );
      // A last-good Claude row persisted while the read was on (a pre-0.8
      // install, or the flag turned off later) is not served either: windows
      // still live, so only the flag can hold it back. Seeded between stop and
      // start, so no shutdown flush can overwrite it.
      await offHarness.stop();
      fs.writeFileSync(
        path.join(offHarness.stateDir, "usage.json"),
        JSON.stringify({
          claude: {
            fiveHour: { pct: 41, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
            weekly: { pct: 63, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
          },
        }),
      );
      await offHarness.start({ SCRIPTORIUM_PLUGIN_USAGE: "1" });
      const persistedPayload = await (await fetch(`http://127.0.0.1:${offHarness.port}/api/usage`)).json();
      check(
        "flag unset: a persisted last-good Claude row is not served, and still no `security` call",
        persistedPayload.claude == null && securityCalls().length === 0,
        JSON.stringify({ claude: persistedPayload.claude, security: securityCalls().length }),
      );
    } finally {
      await offHarness.shutdown();
    }
  }

  harness = await bootProbeServer({ env: baseEnv });
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const payload = await response.json();
  check("fake Codex live reader was exercised", fs.existsSync(calledPath));
  check("RPC error falls back without failing the usage route", response.ok && payload.codex == null);
  check("missing native credits attempt the analytics fallback", analyticsCallCount() === 1);
  const errorPid = Number(fs.readFileSync(pidPath, "utf8"));
  check("RPC error reaps the short-lived app-server", await waitForPidExit(errorPid));

  const health = await fetch(`http://127.0.0.1:${harness.port}/api/terminals`);
  check("RPC error leaves the report-viewer server alive", health.ok && harness.proc.exitCode === null);

  fs.rmSync(calledPath, { force: true });
  await harness.restart();
  const failedRestartResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/usage`,
  );
  check(
    "failed-attempt floor also survives a restart",
    failedRestartResponse.ok &&
      !fs.existsSync(calledPath) &&
      (await failedRestartResponse.json()).codex == null,
  );
  check("failed analytics attempt floor survives a restart", analyticsCallCount() === 1);

  // A current rollout must remain the source of the weekly window, but its
  // null individual_limit must no longer suppress the bounded live credit read.
  const rolloutResetEpoch = resetEpoch + 3600;
  const rolloutReset = new Date(rolloutResetEpoch * 1000).toISOString();
  const rolloutDir = path.join(
    fixtureRoot,
    ".codex",
    "sessions",
    "2026",
    "08",
    "20",
  );
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, "rollout-credit-probe.jsonl"),
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      payload: {
        rate_limits: {
          limit_id: "codex",
          limit_name: null,
          primary: {
            used_percent: 19,
            window_minutes: 10080,
            resets_at: rolloutResetEpoch,
          },
          secondary: null,
          individual_limit: null,
        },
      },
    })}\n`,
  );
  fs.writeFileSync(modePath, "success");
  fs.rmSync(calledPath, { force: true });
  fs.rmSync(pidPath, { force: true });
  // Shorten the floor for this process so the probe can advance from its
  // intentionally-persisted failure to a success without waiting 30 minutes.
  await harness.restart({ REPORT_VIEWER_CODEX_LIVE_TTL_MS: "1" });
  const successResponse = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const successPayload = await successResponse.json();
  check(
    "fresh rollout still triggers the bounded live credit read",
    fs.existsSync(calledPath),
  );
  check(
    "fresh rollout remains the weekly-window source",
    successResponse.ok &&
      successPayload.codex?.fiveHour === null &&
      successPayload.codex?.weekly?.pct === 19 &&
      successPayload.codex?.weekly?.resetsAt === rolloutReset,
    JSON.stringify(successPayload.codex),
  );
  check(
    "live account individual limit supplies the Codex credit row",
    successPayload.codex?.credits?.pct === 33 &&
      successPayload.codex?.credits?.used === 13200.5 &&
      successPayload.codex?.credits?.limit === 40000 &&
      successPayload.codex?.credits?.currency === null &&
      successPayload.codex?.credits?.resetsAt === expectedReset &&
      !Object.hasOwn(successPayload.codex.credits, "fetchedAt"),
    JSON.stringify(successPayload.codex?.credits),
  );
  check("fresh native credits avoid an unnecessary analytics request", analyticsCallCount() === 1);
  const successPid = Number(fs.readFileSync(pidPath, "utf8"));
  check("successful RPC reaps the short-lived app-server", await waitForPidExit(successPid));

  const persistedUsage = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "usage.json"), "utf8"),
  );
  check(
    "credit fetch timestamp is retained only in persisted server state",
    Number.isFinite(persistedUsage.codex?.credits?.fetchedAt),
  );

  // A deploy inside the 30-minute floor should serve that persisted snapshot
  // without paying for another app-server process.
  fs.rmSync(calledPath, { force: true });
  await harness.restart();
  const restartResponse = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const restartPayload = await restartResponse.json();
  check(
    "restart reuses persisted credits without another live process",
    restartResponse.ok &&
      !fs.existsSync(calledPath) &&
      restartPayload.codex?.weekly?.pct === 19 &&
      restartPayload.codex?.credits?.used === 13200.5,
    JSON.stringify(restartPayload.codex),
  );

  const staleMonthUsage = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "usage.json"), "utf8"),
  );
  staleMonthUsage.claude = {
    fiveHour: null,
    weekly: null,
    credits: {
      pct: 90,
      used: 900,
      limit: 1000,
      currency: "USD",
      resetsAt: null,
    },
  };
  fs.writeFileSync(
    path.join(harness.stateDir, "usage.json"),
    `${JSON.stringify(staleMonthUsage, null, 2)}\n`,
  );
  await harness.restart();
  const staleMonthResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/usage`,
  );
  check(
    "legacy monthless Claude credits cannot outlive their calendar month",
    staleMonthResponse.ok && (await staleMonthResponse.json()).claude == null,
  );

  // Simulate the real regression: the last native response had a numeric cap,
  // but current Codex RPC/rollout data has only rate windows and availability.
  // Analytics must replace the obsolete credit snapshot without borrowing its
  // denominator or percentage, and without replacing the newer rollout window.
  await harness.stop();
  const staleNativeUsage = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "usage.json"), "utf8"),
  );
  staleNativeUsage.codex.credits.fetchedAt = Date.now() - 2 * 60 * 60 * 1000;
  staleNativeUsage.codexLiveAttemptAt = 0;
  staleNativeUsage.codexCreditAttemptAt = 0;
  fs.writeFileSync(
    path.join(harness.stateDir, "usage.json"),
    `${JSON.stringify(staleNativeUsage, null, 2)}\n`,
  );
  fs.writeFileSync(modePath, "no-credits");
  fs.writeFileSync(analyticsModePath, "success");
  fs.writeFileSync(securityModePath, "slow");
  fs.rmSync(calledPath, { force: true });
  // The slow `security` holds the route open through the Claude Keychain read,
  // which an isolated instance runs only with the usage URL set.
  const securityCallsBeforeSlow = securityCalls().length;
  await harness.start({ REPORT_VIEWER_CLAUDE_USAGE_URL: claudeUsageUrl });
  let firstAnalyticsResolved = false;
  const analyticsRequest = fetch(`http://127.0.0.1:${harness.port}/api/usage`).then((response) => {
    firstAnalyticsResolved = true;
    return response;
  });
  const concurrentAnalyticsRequest = fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const analyticsDeadline = Date.now() + 2000;
  while (!fs.existsSync(analyticsCompletedPath) && Date.now() < analyticsDeadline) {
    await sleep(20);
  }
  // The credit read has completed, but a slower provider still holds the route's
  // Promise.all open. A new poll in this gap must see the recovered credits even
  // though the first route has not published lastGoodUsage or usageCache yet.
  await sleep(30);
  check(
    "staggered poll starts after analytics completes while the first route is pending",
    fs.existsSync(analyticsCompletedPath) && !firstAnalyticsResolved,
  );
  const staggeredAnalyticsRequest = fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const [analyticsResponse, concurrentAnalyticsResponse, staggeredAnalyticsResponse] = await Promise.all([
    analyticsRequest,
    concurrentAnalyticsRequest,
    staggeredAnalyticsRequest,
  ]);
  const [analyticsResult, concurrentAnalyticsResult, staggeredAnalyticsResult] = await Promise.all([
    analyticsResponse.json(),
    concurrentAnalyticsResponse.json(),
    staggeredAnalyticsResponse.json(),
  ]);
  fs.writeFileSync(securityModePath, "fast");
  check(
    "the Claude usage read ran its Keychain lookup (the slow provider held the route)",
    securityCalls().length > securityCallsBeforeSlow,
    `security calls: ${securityCalls().length - securityCallsBeforeSlow}`,
  );
  check(
    "null-limit native RPC falls back to monthly credit analytics",
    analyticsResponse.ok && fs.existsSync(calledPath) && analyticsCallCount() === 2,
  );
  check(
    "analytics supplies actual credits without retaining a stale cap or percent",
    analyticsResult.codex?.credits?.used === 26 &&
      analyticsResult.codex?.credits?.pct === null &&
      analyticsResult.codex?.credits?.limit === null &&
      analyticsResult.codex?.credits?.currency === null,
    JSON.stringify(analyticsResult.codex?.credits),
  );
  check(
    "concurrent widget polls share one refresh and both receive recovered credits",
    concurrentAnalyticsResponse.ok && analyticsCallCount() === 2 &&
      concurrentAnalyticsResult.codex?.credits?.used === 26 &&
      JSON.stringify(concurrentAnalyticsResult.codex?.credits) ===
        JSON.stringify(analyticsResult.codex?.credits),
    JSON.stringify(concurrentAnalyticsResult.codex?.credits),
  );
  check(
    "staggered poll reuses completed analytics before the first route publishes its cache",
    staggeredAnalyticsResponse.ok && analyticsCallCount() === 2 &&
      staggeredAnalyticsResult.codex?.credits?.used === 26 &&
      JSON.stringify(staggeredAnalyticsResult.codex?.credits) ===
        JSON.stringify(analyticsResult.codex?.credits),
    JSON.stringify(staggeredAnalyticsResult.codex?.credits),
  );
  check(
    "analytics credit metadata describes the current month and provider freshness",
    analyticsResult.codex?.credits?.source === "codex-usage-analytics" &&
      analyticsResult.codex?.credits?.month === analyticsMonth &&
      analyticsResult.codex?.credits?.asOf === analyticsAsOf &&
      analyticsResult.codex?.credits?.resetsAt === analyticsReset.toISOString() &&
      !Object.hasOwn(analyticsResult.codex.credits, "fetchedAt"),
    JSON.stringify(analyticsResult.codex?.credits),
  );
  check(
    "credit analytics does not replace the current rollout's weekly window",
    analyticsResult.codex?.weekly?.pct === 19 &&
      analyticsResult.codex?.weekly?.resetsAt === rolloutReset,
    JSON.stringify(analyticsResult.codex),
  );
  const savedAnalytics = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "usage.json"), "utf8"),
  );
  check(
    "analytics refresh time and independent attempt floor are persisted",
    Number.isFinite(savedAnalytics.codex?.credits?.fetchedAt) &&
      savedAnalytics.codexCreditAttemptAt > 0,
  );
  fs.rmSync(calledPath, { force: true });
  await harness.restart();
  const analyticsRestart = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const analyticsRestartResult = await analyticsRestart.json();
  check(
    "restart reuses monthly analytics without another RPC or analytics request",
    analyticsRestart.ok &&
      analyticsRestartResult.codex?.credits?.used === 26 &&
      analyticsRestartResult.codex?.weekly?.pct === 19 &&
      !fs.existsSync(calledPath) && analyticsCallCount() === 2,
    JSON.stringify(analyticsRestartResult.codex),
  );

  // A prior month's total must disappear even when the next month's read
  // fails; cache fallback cannot revive that expired number on every restart.
  await harness.stop();
  const priorMonthUsage = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "usage.json"), "utf8"),
  );
  const priorMonth = new Date(`${analyticsMonth}-01T00:00:00Z`);
  priorMonth.setUTCMonth(priorMonth.getUTCMonth() - 1);
  priorMonthUsage.codex.credits.month = priorMonth.toISOString().slice(0, 7);
  priorMonthUsage.codex.credits.resetsAt = `${analyticsMonth}-01T00:00:00.000Z`;
  priorMonthUsage.codexCreditAttemptAt = 0;
  fs.writeFileSync(
    path.join(harness.stateDir, "usage.json"),
    `${JSON.stringify(priorMonthUsage, null, 2)}\n`,
  );
  fs.writeFileSync(analyticsModePath, "error");
  await harness.start();
  const rolloverResponse = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const rolloverResult = await rolloverResponse.json();
  check(
    "prior-month analytics cannot survive a failed current-month refresh",
    rolloverResponse.ok && rolloverResult.codex?.credits == null &&
      rolloverResult.codex?.weekly?.pct === 19 && analyticsCallCount() === 3,
    JSON.stringify(rolloverResult.codex),
  );
  await harness.restart();
  const failedAnalyticsRestart = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const failedAnalyticsRestartResult = await failedAnalyticsRestart.json();
  check(
    "month rollover failure floor survives restart without restoring the old total",
    failedAnalyticsRestart.ok && failedAnalyticsRestartResult.codex?.credits == null &&
      analyticsCallCount() === 3,
    JSON.stringify(failedAnalyticsRestartResult.codex),
  );

  await harness.stop();
  const liveDisabledUsage = JSON.parse(
    fs.readFileSync(path.join(harness.stateDir, "usage.json"), "utf8"),
  );
  liveDisabledUsage.codexCreditAttemptAt = 0;
  liveDisabledUsage.codexLiveAttemptAt = 0;
  fs.writeFileSync(
    path.join(harness.stateDir, "usage.json"),
    `${JSON.stringify(liveDisabledUsage, null, 2)}\n`,
  );
  fs.writeFileSync(analyticsModePath, "success");
  fs.rmSync(calledPath, { force: true });
  await harness.start({ REPORT_VIEWER_CODEX_LIVE_USAGE: "0" });
  const disabledResponse = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const disabledResult = await disabledResponse.json();
  check(
    "live-usage off switch disables both RPC and credit analytics",
    disabledResponse.ok && disabledResult.codex?.weekly?.pct === 19 &&
      disabledResult.codex?.credits == null && !fs.existsSync(calledPath) &&
      analyticsCallCount() === 3,
    JSON.stringify(disabledResult.codex),
  );

  // --- /api/usage single-flight + configured-provider TTL -------------------
  // Resolve a claude token (security "token" mode) and point the usage read at
  // the local server that counts hits (CLAUDE_USAGE=1 from the base env); make
  // codex ABSENT (nonexistent REAL_CODEX) so a null codex must NOT pin the
  // retry TTL.
  fs.rmSync(claudeUsageHits, { force: true });
  {
    fs.writeFileSync(securityModePath, "token");
    await harness.stop();
    await harness.start({
      REPORT_VIEWER_CLAUDE_USAGE_URL: claudeUsageUrl,
      REPORT_VIEWER_REAL_CODEX: path.join(fixtureRoot, "no-codex-here"),
    });
    const [a, b] = await Promise.all([
      fetch(`http://127.0.0.1:${harness.port}/api/usage`).then((r) => r.json()),
      fetch(`http://127.0.0.1:${harness.port}/api/usage`).then((r) => r.json()),
    ]);
    check(
      "two concurrent cold /api/usage share ONE claude read (single-flight)",
      claudeHitCount() === 1,
      `hits=${claudeHitCount()}`,
    );
    check(
      "the shared claude read populates both concurrent responses",
      Boolean(a.claude?.fiveHour) && Boolean(b.claude?.fiveHour),
    );
    const third = await fetch(`http://127.0.0.1:${harness.port}/api/usage`).then((r) => r.json());
    check(
      "codex-absent + claude-present holds the cache (no retry-TTL re-fetch)",
      claudeHitCount() === 1 && Boolean(third.claude?.fiveHour),
      `hits=${claudeHitCount()}`,
    );
  }
} finally {
  claudeUsageServer.close();
  await harness?.shutdown();
  spawnSync("pkill", ["-f", fixtureRoot], { stdio: "ignore" });
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}

finish("codex usage");
