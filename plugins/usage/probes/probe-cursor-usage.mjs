// Isolated Cursor usage reader + /api/usage wiring. Fake keychain + mocked
// fetch only; never reads the user's login or calls api2.cursor.sh.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  extraSpendUsd,
  normalizeCursorCap,
  normalizeCursorCredits,
  normalizeCursorPeriodUsage,
  parseCursorTimestamp,
  personalExtraUsd,
  readCursorUsage,
} from "../server/cursor-usage.js";
import { bootProbeServer, check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";

// The fixture cycle is anchored to this run's clock. It used to be a fixed
// cycle with a hard-coded end. Once that instant passed,
// server.js's serve-time expiry (publicCreditUsage, 87c8b6b: "zero a
// reset-bound pool when its boundary elapses") correctly served the card as a
// fresh 0% cycle, and the two /api/usage checks below went red on every
// checkout (found 2026-10-05). The elapsed case is now pinned on purpose, by
// its own check further down.
const DAY_MS = 24 * 60 * 60 * 1000;
const cycleEndMs = Math.floor(Date.now() / 1000) * 1000 + 20 * DAY_MS;
const cycleEnd = new Date(cycleEndMs).toISOString();
const livePayload = {
  billingCycleStart: String(cycleEndMs - 30 * DAY_MS),
  billingCycleEnd: String(cycleEndMs),
  planUsage: {
    totalSpend: 30000,
    includedSpend: 2000,
    bonusSpend: 28000,
    limit: 2000,
    remainingBonus: false,
    autoPercentUsed: 25.25,
    apiPercentUsed: 20.5,
    totalPercentUsed: 24,
  },
  spendLimitUsage: {
    totalSpend: 60000,
    pooledLimit: 100000,
    pooledUsed: 60000,
    pooledRemaining: 40000,
    limitType: "team",
  },
};

check(
  "numeric ms string is a billing-cycle timestamp",
  parseCursorTimestamp("1790000000000") === "2026-09-21T14:13:20.000Z" &&
    parseCursorTimestamp(String(cycleEndMs)) === cycleEnd,
);
check(
  "RFC3339 cycle bound is passed through",
  parseCursorTimestamp("2026-09-21T14:13:20.000Z") === "2026-09-21T14:13:20.000Z",
);
check("empty timestamp is null", parseCursorTimestamp("") === null);

const expected = normalizeCursorPeriodUsage(livePayload, 0);
check(
  "Team payload maps included-total percent and extra/cap, not the includedSpend meter",
  JSON.stringify(expected) ===
    JSON.stringify({
      included: {
        pct: 24,
        used: 300,
        limit: 1250,
        currency: "USD",
        resetsAt: cycleEnd,
      },
      extra: {
        pct: 0,
        used: 0,
        limit: 1000,
        currency: "USD",
        resetsAt: cycleEnd,
        pool: "team",
      },
      cap: {
        pct: 60,
        used: 600,
        limit: 1000,
        currency: "USD",
        resetsAt: cycleEnd,
        pool: "team",
      },
    }),
  JSON.stringify(expected),
);

check(
  "included usage is the seat's included-total percent, not includedSpend/limit",
  normalizeCursorCredits({
    includedSpend: 2000,
    limit: 2000,
    totalSpend: 30000,
    totalPercentUsed: 24,
  })?.pct === 24 &&
    normalizeCursorCredits({
      includedSpend: 2000,
      limit: 2000,
      totalSpend: 30000,
      totalPercentUsed: 24,
    })?.used === 300,
);
check(
  "team pooled totals are not this user's extra spend",
  personalExtraUsd({
    totalSpend: 60000,
    pooledUsed: 60000,
    pooledLimit: 100000,
    limitType: "team",
  }) === null,
);
check(
  "a team plan with unknown personal extra still shows $0, not a missing row",
  normalizeCursorPeriodUsage(livePayload)?.extra?.used === 0,
);
check(
  "individualUsed is preferred for extra spend over the team pool total",
  extraSpendUsd({
    totalSpend: 70000,
    pooledUsed: 70000,
    individualUsed: 2500,
  }) === 25,
);
check(
  "self on-demand cents become extra / team cap",
  JSON.stringify(normalizeCursorPeriodUsage(livePayload, 3000).extra) ===
    JSON.stringify({
      pct: 3,
      used: 30,
      limit: 1000,
      currency: "USD",
      resetsAt: cycleEnd,
      pool: "team",
    }),
);
check(
  "individual on-demand cap is used when the team pool is absent",
  JSON.stringify(
    normalizeCursorCap({
      individualLimit: 10000,
      individualUsed: 2500,
    }),
  ) ===
    JSON.stringify({
      pct: 25,
      used: 25,
      limit: 100,
      currency: "USD",
      resetsAt: null,
      pool: "individual",
    }),
);
check("empty dashboard payload is null", normalizeCursorPeriodUsage({}) === null);

const secrets = ["probe-access-token", "probe-refresh-token", "Bearer "];
function assertNoSecrets(value) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    assert.ok(!text.includes(secret), `result leaked ${secret}`);
  }
}

const fixtureAccess = "probe-access-token";
const fixtureRefresh = "probe-refresh-token";
async function fakeSecurity(file, args) {
  const service = args[args.indexOf("-s") + 1];
  if (service === "cursor-access-token") return { stdout: `${fixtureAccess}\n` };
  if (service === "cursor-refresh-token") return { stdout: `${fixtureRefresh}\n` };
  throw new Error("unknown keychain item");
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// Every reader call below passes its own env: the default is process.env, so a
// shell export (REPORT_VIEWER_CURSOR_USAGE=0, or a _FIXTURE path) would skip the
// fake keychain/fetch these checks are about.
{
  const calls = [];
  const result = await readCursorUsage({
    env: {},
    now: Date.parse("2026-09-09T19:00:00.000Z"),
    execFileImpl: fakeSecurity,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), method: options.method, auth: options.headers.Authorization });
      if (String(url).endsWith("/auth/full_stripe_profile")) {
        return jsonResponse(200, { teamId: 7, isTeamMember: true });
      }
      if (String(url).endsWith("/GetTeamMembers")) {
        return jsonResponse(200, { userId: 42, teamMembers: [] });
      }
      if (String(url).endsWith("/GetTeamSpend")) {
        return jsonResponse(200, {
          totalPages: 1,
          teamMemberSpend: [{ userId: 42, spendCents: 3000 }, { userId: 99, spendCents: 99999 }],
        });
      }
      return jsonResponse(200, livePayload);
    },
  });
  try {
    assert.equal(calls.length, 4);
    assert.match(calls[0].url, /\/aiserver\.v1\.DashboardService\/GetCurrentPeriodUsage$/);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].auth, `Bearer ${fixtureAccess}`);
    assert.match(calls[1].url, /\/auth\/full_stripe_profile$/);
    assert.match(calls[2].url, /\/GetTeamMembers$/);
    assert.match(calls[3].url, /\/GetTeamSpend$/);
    assert.equal(result.included.pct, 24);
    assert.equal(result.included.used, 300);
    assert.equal(result.included.limit, 1250);
    assert.equal(result.extra.used, 30);
    assert.equal(result.extra.pct, 3);
    assert.equal(result.extra.limit, 1000);
    assert.equal(result.cap.pct, 60);
    assert.equal(result.cap.used, 600);
    assert.equal(result.cap.pool, "team");
    assertNoSecrets(result);
    check("reader posts the dashboard period-usage RPC with the keychain token", true);
  } catch (error) {
    check("reader posts the dashboard period-usage RPC with the keychain token", false, error.message);
  }
}

{
  const result = await readCursorUsage({
    env: { REPORT_VIEWER_CURSOR_USAGE: "0" },
    execFileImpl: fakeSecurity,
    fetchImpl: async () => {
      throw new Error("fetch should not run when disabled");
    },
  });
  check("REPORT_VIEWER_CURSOR_USAGE=0 skips the dashboard", result === null);
}

{
  const result = await readCursorUsage({
    env: {},
    execFileImpl: async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
    fetchImpl: async () => {
      throw new Error("fetch should not run without credentials");
    },
  });
  check("missing login returns null without calling Cursor", result === null);
}

{
  const expiredJwt = [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(JSON.stringify({ exp: 1_700_000_000 })).toString("base64url"),
    "sig",
  ].join(".");
  const calls = [];
  const result = await readCursorUsage({
    env: {},
    now: Date.parse("2026-09-09T19:00:00.000Z"),
    execFileImpl: async (_file, args) => {
      const service = args[args.indexOf("-s") + 1];
      if (service === "cursor-access-token") return { stdout: expiredJwt };
      if (service === "cursor-refresh-token") return { stdout: `${fixtureRefresh}\n` };
      throw new Error("unknown keychain item");
    },
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), auth: options.headers.Authorization });
      if (String(url).endsWith("/oauth/token")) {
        const body = JSON.parse(options.body);
        assert.equal(body.grant_type, "refresh_token");
        assert.equal(body.refresh_token, fixtureRefresh);
        return jsonResponse(200, { access_token: fixtureAccess, shouldLogout: false });
      }
      return jsonResponse(200, livePayload);
    },
  });
  try {
    assert.match(calls[0].url, /\/oauth\/token$/);
    assert.match(calls[1].url, /\/GetCurrentPeriodUsage$/);
    assert.equal(calls[1].auth, `Bearer ${fixtureAccess}`);
    assert.equal(result.included.pct, 24);
    assertNoSecrets(result);
    check("expired access token refreshes in memory and then reads usage", true);
  } catch (error) {
    check("expired access token refreshes in memory and then reads usage", false, error.message);
  }
}

{
  const result = await readCursorUsage({
    env: {},
    now: Date.parse("2026-09-09T19:00:00.000Z"),
    execFileImpl: async (_file, args) => {
      const service = args[args.indexOf("-s") + 1];
      if (service === "cursor-access-token") return { stdout: "stale-token" };
      if (service === "cursor-refresh-token") return { stdout: `${fixtureRefresh}\n` };
      throw new Error("unknown keychain item");
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        return jsonResponse(200, { access_token: "", shouldLogout: true });
      }
      return jsonResponse(401, { message: "unauthorized" });
    },
  });
  check("shouldLogout refresh leaves the widget empty", result === null);
}

{
  const result = await readCursorUsage({
    env: { REPORT_VIEWER_CURSOR_USAGE_FIXTURE: "/no/such/cursor-fixture.json" },
    execFileImpl: async () => {
      throw new Error("keychain should not run for a fixture path");
    },
    fetchImpl: async () => {
      throw new Error("fetch should not run for a fixture path");
    },
  });
  check("missing usage fixture returns null without touching login", result === null);
}

const fixtureRoot = tmpDir("cursor-usage", { reap: true });
const fixturePath = path.join(fixtureRoot, "cursor-period.json");
fs.writeFileSync(fixturePath, `${JSON.stringify({ ...livePayload, selfSpendCents: 0 })}\n`);

let harness;
try {
  harness = await bootProbeServer({
    env: {
      HOME: fixtureRoot,
      ANTHROPIC_ADMIN_KEY: "",
      REPORT_VIEWER_CURSOR_USAGE_FIXTURE: fixturePath,
      // /api/usage also runs the Codex live read, which spawns REAL_CODEX_PATH
      // (`codex app-server`; live shells export REPORT_VIEWER_REAL_CODEX to the
      // installed CLI). Under the fixture HOME it started a plugin-marketplace
      // clone into $HOME/.codex/.tmp that outlived teardown, re-creating the
      // removed fixtureRoot after every run (seen 2026-10-05). Make codex
      // absent, as probe-codex-usage does.
      REPORT_VIEWER_REAL_CODEX: path.join(fixtureRoot, "no-codex-here"),
      // Cursor usage is a =1 opt-in (phase 0 increment 0.8), and an isolated
      // instance's =1 takes effect only with the fixture above, so the server
      // is on here whatever the shell or the shared .env.local carries (an
      // explicit value beats a .env.local line: config.js fills only unset
      // keys). The off checks below restart with "0" and with "".
      REPORT_VIEWER_CURSOR_USAGE: "1",
    },
  });
  const usagePath = path.join(harness.stateDir, "usage.json");
  // null when the server never persisted usage, so a broken save fails the
  // named checks below instead of aborting the probe before finish().
  const readUsageState = () => {
    try {
      return JSON.parse(fs.readFileSync(usagePath, "utf8"));
    } catch {
      return null;
    }
  };
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const payload = await response.json();
  check("usage route is ok with a Cursor fixture", response.ok);
  check(
    "Cursor card is served from the dashboard snapshot",
    payload.cursor?.included?.pct === 24 &&
      payload.cursor?.included?.used === 300 &&
      payload.cursor?.included?.limit === 1250 &&
      payload.cursor?.included?.resetsAt === cycleEnd &&
      payload.cursor?.extra?.used === 0 &&
      payload.cursor?.extra?.pct === 0 &&
      payload.cursor?.extra?.limit === 1000 &&
      payload.cursor?.extra?.pool === "team" &&
      payload.cursor?.cap?.pct === 60 &&
      payload.cursor?.cap?.used === 600 &&
      payload.cursor?.cap?.pool === "team" &&
      payload.cursor?.auto == null &&
      payload.cursor?.cost == null,
    JSON.stringify(payload.cursor),
  );
  assertNoSecrets(payload);

  const persisted = readUsageState();
  check(
    "Cursor snapshot is persisted for restart fallback",
    persisted?.cursor?.included?.used === 300 && persisted?.cursor?.extra?.used === 0,
    JSON.stringify(persisted?.cursor ?? null),
  );

  fs.writeFileSync(fixturePath, "{");
  await harness.restart();
  const restart = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const restartPayload = await restart.json();
  check(
    "failed refresh keeps the last good Cursor snapshot",
    restart.ok &&
      restartPayload.cursor?.included?.used === 300 &&
      restartPayload.cursor?.included?.resetsAt === cycleEnd &&
      restartPayload.cursor?.extra?.pct === 0 &&
      restartPayload.cursor?.cap?.pct === 60 &&
      restartPayload.cursor?.cap?.resetsAt === cycleEnd,
    JSON.stringify(restartPayload.cursor),
  );

  // A last-good snapshot from the PREVIOUS cycle (its end = this cycle's
  // start) must serve as a fresh 0% cycle: spend zeroed, limits kept, no
  // countdown to an instant that already passed. This is what the old fixed
  // 2026-10-02 fixture tripped over by accident; pin it deliberately. The
  // fixture is still unparseable, so the server can only serve last-good.
  await harness.stop();
  const previousCycleEndMs = cycleEndMs - 30 * DAY_MS;
  const previousCycleEnd = new Date(previousCycleEndMs).toISOString();
  const usageState = readUsageState();
  const agedCursor = usageState?.cursor ?? null;
  if (agedCursor) {
    for (const key of ["included", "extra", "cap"]) {
      if (agedCursor[key]) agedCursor[key].resetsAt = previousCycleEnd;
    }
    fs.writeFileSync(usagePath, `${JSON.stringify(usageState, null, 2)}\n`);
  }
  await harness.start();
  const elapsed = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const elapsedPayload = await elapsed.json();
  // The served card once its cycle has ended: spend zeroed, limits kept, no
  // reset. teamLimit is the extra/cap pool in dollars.
  const elapsedCard = (teamLimit) =>
    JSON.stringify({
      included: { pct: 0, used: 0, limit: 1250, currency: "USD", resetsAt: null },
      extra: {
        pct: 0,
        used: 0,
        limit: teamLimit,
        currency: "USD",
        resetsAt: null,
        pool: "team",
      },
      cap: {
        pct: 0,
        used: 0,
        limit: teamLimit,
        currency: "USD",
        resetsAt: null,
        pool: "team",
      },
    });
  const servedCard = (cursor) =>
    JSON.stringify({ included: cursor?.included, extra: cursor?.extra, cap: cursor?.cap });
  check(
    "an elapsed billing cycle serves 0% with limits kept and no reset",
    Boolean(agedCursor) &&
      elapsed.ok &&
      servedCard(elapsedPayload.cursor) === elapsedCard(1000) &&
      elapsedPayload.cursor?.auto == null &&
      elapsedPayload.cursor?.cost == null,
    agedCursor
      ? JSON.stringify(elapsedPayload.cursor)
      : "no persisted Cursor snapshot to age",
  );

  // The same expiry applies to a FRESH read whose cycle has already ended
  // (the path the old fixed fixture actually hit): serveUsagePayload expires
  // on the way out "so cached and persisted snapshots get the same treatment
  // as fresh ones". The fixture doubles the team cap to $2000 so a pass can
  // only come from this read, not from the $1000 last-good above.
  fs.writeFileSync(
    fixturePath,
    `${JSON.stringify({
      ...livePayload,
      billingCycleStart: String(previousCycleEndMs - 30 * DAY_MS),
      billingCycleEnd: String(previousCycleEndMs),
      spendLimitUsage: {
        ...livePayload.spendLimitUsage,
        pooledLimit: 200000,
        pooledRemaining: 200000 - livePayload.spendLimitUsage.pooledUsed,
      },
      selfSpendCents: 0,
    })}\n`,
  );
  await harness.restart();
  const fresh = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const freshPayload = await fresh.json();
  check(
    "a fresh read of an already-ended cycle is served as 0% too",
    fresh.ok &&
      servedCard(freshPayload.cursor) === elapsedCard(2000) &&
      freshPayload.cursor?.auto == null &&
      freshPayload.cursor?.cost == null,
    JSON.stringify(freshPayload.cursor),
  );

  // The plugin's own row keeps the usage plugin on (3.9: with Cursor its only
  // asked-for provider, an off Cursor would turn the whole plugin off), so the
  // cursor feature alone is what hides the card.
  await harness.restart({ REPORT_VIEWER_CURSOR_USAGE: "0", SCRIPTORIUM_PLUGIN_USAGE: "1" });
  const disabled = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const disabledPayload = await disabled.json();
  check(
    "off switch hides Cursor even when last-good state exists",
    disabled.ok && disabledPayload.cursor == null,
    JSON.stringify(disabledPayload.cursor),
  );

  // Unset (or "") is off now too: before 0.8 only "0" was. Same last-good
  // state, same fixture, so only the flag can hide the card.
  await harness.restart({ REPORT_VIEWER_CURSOR_USAGE: "", SCRIPTORIUM_PLUGIN_USAGE: "1" });
  const unset = await fetch(`http://127.0.0.1:${harness.port}/api/usage`);
  const unsetPayload = await unset.json();
  check(
    'an empty CURSOR_USAGE ("") is off: Cursor hidden even with the fixture and last-good state',
    unset.ok && unsetPayload.cursor == null,
    JSON.stringify(unsetPayload.cursor),
  );
} finally {
  await harness?.shutdown();
  spawnSync("pkill", ["-f", fixtureRoot], { stdio: "ignore" });
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}

finish("cursor usage");
