// Isolated credit-reader contract probe. Uses synthetic credentials and fetch
// responses only; never reads the user's login or calls an OpenAI endpoint.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readCodexMonthlyCreditUsage } from "../server/codex-credit-usage.js";

const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "rv-credit-reader-"));
const authPath = path.join(codexHome, "auth.json");
const now = Date.parse("2030-09-04T23:30:00.000Z");
const freshness = "2030-09-04T23:00:00Z";
let checks = 0;

function check(name, run) {
  run();
  checks += 1;
  console.log(`PASS ${name}`);
}

function payload(data = [
  {
    date: "2030-09-01",
    models: [{ model: "model-a", credits: 123.25 }, { model: "model-b", credits: 4.125 }],
    premium_usage_values: {
      total_usage_credits: { cli: 127.375 },
      credit_usage_credits: { cli: 127.375 },
    },
  },
  { date: "2030-09-04", models: [{ model: "model-a", credits: 2.5 }] },
]) {
  return { units: "credits", group_by: "day", data_freshness_ts: freshness, data };
}

const writeAuth = (accessToken = "fixture-access-token", accountId = "fixture-account") =>
  fs.writeFile(authPath, JSON.stringify({ tokens: { access_token: accessToken, account_id: accountId } }));
const read = (body, options = {}) => readCodexMonthlyCreditUsage({
  codexHome,
  now,
  fetchImpl: async () => ({ status: 200, json: async () => body }),
  ...options,
});

try {
  await writeAuth();
  let request;
  const result = await read(payload(), {
    fetchImpl: async (url, options) => {
      request = { url: new URL(url), options };
      return { status: 200, json: async () => payload() };
    },
  });
  check("sums decimal model credits once and retains source freshness without inventing a limit", () => {
    assert.deepEqual(result, {
      pct: null, used: 129.875, limit: null, currency: null,
      resetsAt: "2030-10-01T00:00:00.000Z", month: "2030-09",
      source: "codex-usage-analytics", asOf: freshness, fetchedAt: now,
    });
  });
  check("requests UTC month-to-today from the trusted workspace endpoint", () => {
    assert.equal(request.url.origin, "https://chatgpt.com");
    assert.equal(request.url.pathname, "/backend-api/wham/usage/daily-workspace-user-token-usage-breakdown");
    assert.deepEqual(Object.fromEntries(request.url.searchParams), {
      start_date: "2030-09-01", end_date: "2030-09-04", group_by: "day",
    });
    assert.equal(request.options.method, "GET");
    assert.equal(request.options.redirect, "error");
    assert.ok(request.options.signal instanceof AbortSignal);
  });
  check("scopes requests to Codex login without exposing credentials in the result or URL", () => {
    assert.equal(request.options.headers.Authorization, "Bearer fixture-access-token");
    assert.equal(request.options.headers["ChatGPT-Account-Id"], "fixture-account");
    assert.equal(request.options.headers.Originator, "codex_cli_rs");
    assert.match(request.options.headers["User-Agent"], /^codex_cli_rs\//);
    for (const secret of ["fixture-access-token", "fixture-account"]) {
      assert.ok(!JSON.stringify(result).includes(secret));
      assert.ok(!request.url.href.includes(secret));
    }
  });

  for (const [name, body] of [
    ["percentage units", { ...payload(), units: "percent" }],
    ["missing units", { ...payload(), units: undefined }],
    ["non-daily grouping", { ...payload(), group_by: "month" }],
    ["missing data", { ...payload(), data: undefined }],
    ["null payload", null],
    ["null day", payload([null])],
    ["missing models", payload([{ date: "2030-09-01" }])],
    ["null model", payload([{ date: "2030-09-01", models: [null] }])],
    ["missing credits", payload([{ date: "2030-09-01", models: [{}] }])],
    ["null credits", payload([{ date: "2030-09-01", models: [{ credits: null }] }])],
    ["string credits", payload([{ date: "2030-09-01", models: [{ credits: "12.5" }] }])],
    ["negative credits", payload([{ date: "2030-09-01", models: [{ credits: -1 }] }])],
    ["nonfinite credits", payload([{ date: "2030-09-01", models: [{ credits: Infinity }] }])],
    ["overflowing sum", payload([{ date: "2030-09-01", models: [{ credits: Number.MAX_VALUE }, { credits: Number.MAX_VALUE }] }])],
    ["previous month", payload([{ date: "2030-08-31", models: [{ credits: 1 }] }])],
    ["future day", payload([{ date: "2030-09-05", models: [{ credits: 1 }] }])],
    ["invalid calendar date", payload([{ date: "2030-09-31", models: [] }])],
    ["duplicate daily rows", payload([{ date: "2030-09-01", models: [{ credits: 1 }] }, { date: "2030-09-01", models: [{ credits: 1 }] }])],
  ]) {
    const invalid = await read(body);
    check(`rejects ${name}`, () => assert.equal(invalid, null));
  }

  for (const [name, data] of [
    ["explicit zero", [{ date: "2030-09-01", models: [{ credits: 0 }] }]],
    ["empty models", [{ date: "2030-09-01", models: [] }]],
    ["no recorded days", []],
  ]) {
    const zero = await read(payload(data));
    check(`accepts ${name} as zero consumed credits`, () => assert.equal(zero?.used, 0));
  }

  const noFreshness = await read({ ...payload(), data_freshness_ts: "not-a-date" });
  check("invalid optional freshness does not invent a provider timestamp", () => assert.equal(noFreshness.asOf, null));

  const nextMonth = await read(payload([{ date: "2031-01-01", models: [{ credits: 0.25 }] }]), {
    now: Date.parse("2030-12-31T17:00:00-07:00"),
    fetchImpl: async (url) => {
      request = new URL(url);
      return { status: 200, json: async () => payload([{ date: "2031-01-01", models: [{ credits: 0.25 }] }]) };
    },
  });
  check("month totals stay independent across UTC month and year rollover", () => {
    assert.equal(nextMonth.used, 0.25);
    assert.equal(nextMonth.month, "2031-01");
    assert.equal(nextMonth.resetsAt, "2031-02-01T00:00:00.000Z");
    assert.equal(request.searchParams.get("start_date"), "2031-01-01");
    assert.equal(request.searchParams.get("end_date"), "2031-01-01");
  });

  await writeAuth("refreshed-access-token", "different-account");
  await read(payload(), { fetchImpl: async (_url, options) => {
    request = options;
    return { status: 200, json: async () => payload() };
  } });
  check("reads rotated credentials and account identity on each request", () => {
    assert.equal(request.headers.Authorization, "Bearer refreshed-access-token");
    assert.equal(request.headers["ChatGPT-Account-Id"], "different-account");
  });

  for (const status of [204, 301, 401, 403, 429, 500]) {
    const failed = await read(payload(), { fetchImpl: async () => ({ status, json: () => assert.fail("must not parse unsuccessful response") }) });
    check(`HTTP ${status} leaves usage unavailable`, () => assert.equal(failed, null));
  }
  for (const [name, fetchImpl] of [
    ["network failure", async () => { throw new Error("network error with a secret"); }],
    ["request timeout", async () => { throw new DOMException("Timed out", "TimeoutError"); }],
    ["malformed JSON", async () => ({ status: 200, json: async () => { throw new SyntaxError("bad JSON"); } })],
  ]) {
    const failed = await read(payload(), { fetchImpl });
    check(`${name} leaves usage unavailable`, () => assert.equal(failed, null));
  }

  for (const [name, auth] of [
    ["API-key-only login", { OPENAI_API_KEY: "fixture-key" }],
    ["missing account", { tokens: { access_token: "fixture-token" } }],
    ["empty token", { tokens: { access_token: " ", account_id: "fixture-account" } }],
    ["null auth", null],
  ]) {
    await fs.writeFile(authPath, JSON.stringify(auth));
    let called = false;
    const failed = await read(payload(), { fetchImpl: async () => { called = true; } });
    check(`${name} does not make an unauthenticated or unscoped request`, () => {
      assert.equal(failed, null);
      assert.equal(called, false);
    });
  }
  await fs.writeFile(authPath, "{invalid");
  const malformedAuth = await read(payload());
  check("malformed auth is unavailable", () => assert.equal(malformedAuth, null));
  await fs.unlink(authPath);
  const missingAuth = await read(payload());
  check("missing auth is unavailable", () => assert.equal(missingAuth, null));
} finally {
  await fs.rm(codexHome, { recursive: true, force: true });
}

console.log(`\n${checks} Codex credit reader checks passed.`);
