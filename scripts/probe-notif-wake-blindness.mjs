// DoD probe: the degraded-watchdog is SLEEP- and EVIDENCE-aware (the 2026-07-10
// "notifications keep being degraded" root cause). The old machinery ran on
// wall-clock time: suspended-process gaps counted as "sustained degradation",
// polls fired during 2-second dark wakes (radio off) counted as evidence, and a
// single transient failed fetch could sit latched in a cache and satisfy any
// time-based floor. This probe drives the store DIRECTLY with an injected clock
// (no server, no real timers) and a health latch that models the real topology
// (connector health() re-serves the cache's last error; `checkedAt` = when the
// underlying fetch actually ran). It pins:
//   1.  boot settle — evidence right after boot is quarantined
//   2.  dark-wake churn mints nothing (the observed incident timeline)
//   3.  post-wake failing polls inside the settle window mint nothing
//   4.  a suspension RESETS an armed streak (pre-sleep evidence is stale)
//   5.  a single transient failed fetch never cards — even when its error
//       lingers in the cache far past the poll interval (frozen checkedAt)
//   6.  a genuine sustained outage still cards — fail-loud preserved
//   7.  a chronic fast flap still cards — flap-aware streak keeping preserved
//   8.  a chronic SLOW alternation (fail/ok at the poll cadence) still cards —
//       the recovery-forget window spans a full poll cycle
//   9.  offline machine holds evidence; back online, sustained failure cards
//   10. offline->online transition wipes stale streaks (no reconnect card)
//   11. widget-stall across sleep is quarantined; a genuine stall still cards —
//       including while OFFLINE (stalls are loopback-local, never network-gated)
// System cards fire ZERO native OS push throughout (decideAlert os:false).
import fsSync from "node:fs";
import { createNotificationStore } from "../notification-store.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const GRACE = 30000; // production-scale values — time is fake, so runtime is instant
const SETTLE = 120000;
const SWEEP = 5000;
const POLL = 60000; // fake connector's reconcileIntervalMs

let osFires = 0;
const tmpRoots = [];

function makeStore({ online = () => true } = {}) {
  const dir = tmpDir("wake-probe");
  tmpRoots.push(dir);
  const clock = { t: 1_000_000_000_000 };
  // The latch models a passive cache reader: state/detail = the cache's last
  // result, checkedAt = when that result was actually fetched. fail()/ok()
  // simulate a fresh fetch landing in the cache.
  const latch = { state: "connected", detail: "", checkedAt: 0 };
  const fail = (detail = "fetch failed") => {
    latch.state = "degraded";
    latch.detail = detail;
    latch.checkedAt = clock.t;
  };
  const ok = () => {
    latch.state = "connected";
    latch.detail = "";
    latch.checkedAt = clock.t;
  };
  const store = createNotificationStore({
    stateDir: dir,
    now: () => clock.t,
    isOnline: online,
    osNotify: async () => {
      osFires += 1;
      return { ok: true };
    },
    config: { degradedGraceMs: GRACE, wakeSettleMs: SETTLE, sweepMs: SWEEP },
    logger: { warn: () => {}, error: () => {} },
  });
  store.registerConnector({
    source: "src",
    reconcileIntervalMs: POLL,
    reconcile: async () => [],
    health: () => ({ ...latch }),
  });
  // never store.start(): the probe owns time, so it drives _sweep by hand.
  return { store, clock, latch, fail, ok, dir };
}

const card = (store) => store.get("system:health:src");
const live = (store) => card(store)?.state === "unread";

// Advance the clock in stepMs ticks, sweeping at each tick. `refit` (optional)
// runs before each sweep and can re-fetch the latch on its own cadence. A jump
// larger than the suspend gap in ONE step simulates a suspension (timers don't
// tick while the OS holds the process).
function run(store, clock, ms, { stepMs = SWEEP, refit = null } = {}) {
  const end = clock.t + ms;
  while (clock.t < end) {
    clock.t = Math.min(clock.t + stepMs, end);
    if (refit) refit();
    store._sweep();
  }
}

// re-fetch the latch every POLL ms with the given outcome (a polling cache)
function pollingRefit(clock, action, everyMs = POLL) {
  let lastFetch = clock.t;
  return () => {
    if (clock.t - lastFetch >= everyMs) {
      lastFetch = clock.t;
      action();
    }
  };
}

// --- (1) boot settle: a degraded latch right after boot is machine noise ------
{
  const { store, clock, fail } = makeStore();
  fail();
  run(store, clock, SETTLE - SWEEP, { refit: pollingRefit(clock, fail) });
  check("boot settle quarantines a degraded latch", !card(store), card(store)?.state || "absent");
  // ...but once the settle ends, a sustained failure becomes real evidence
  run(store, clock, POLL + GRACE + 4 * SWEEP, { refit: pollingRefit(clock, fail) });
  check("sustained failure past the boot settle still cards", live(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (2) dark-wake churn: the observed incident timeline mints NOTHING --------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  for (let i = 0; i < 6; i++) {
    clock.t += 15 * 60 * 1000; // 15 min asleep — timers frozen, ONE big tick
    fail(); // the dark-wake poll fires with the radio off and fails instantly
    store._sweep(); // the dark-wake slice: sweep fires on wake
    run(store, clock, 4000, { stepMs: 2000 }); // 2-4s of dark-wake runtime
  }
  check("six dark-wake cycles with failing polls mint no card", !card(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (3) post-wake: polls fail while wifi re-associates, then recover ---------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  clock.t += 8 * 60 * 60 * 1000; // a night asleep
  fail(); // first polls after lid-open fail instantly
  run(store, clock, 90000, { refit: pollingRefit(clock, fail, 30000) });
  ok(); // wifi up, next poll succeeded
  run(store, clock, 10 * 60 * 1000, { refit: pollingRefit(clock, ok) });
  check("post-wake failing window then recovery mints no card", !card(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (4) suspension resets an ARMED streak (pre-sleep evidence is stale) ------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  fail("blip before sleep");
  run(store, clock, 4 * SWEEP); // armed (20s) but not promoted
  clock.t += 30 * 60 * 1000; // lid closed 30 min
  ok(); // fine again by the time we're back
  run(store, clock, 10 * 60 * 1000, { refit: pollingRefit(clock, ok) });
  check("a pre-sleep armed streak never cards after the wake", !card(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (5) single transient failed fetch: a frozen latch can NEVER promote ------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  fail("one bad fetch"); // ONE failed fetch, then nothing refreshes the cache
  // (hidden/closed tab: the error lingers far past the poll interval)
  run(store, clock, 5 * 60 * 1000); // 5 min of sweeps re-serving the same latch
  check("a lingering single failed fetch never cards", !card(store), card(store)?.state || "absent");
  ok();
  run(store, clock, 2 * 60 * 1000, { refit: pollingRefit(clock, ok) });
  check("...and it clears cleanly once a fetch succeeds", !card(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (6) genuine sustained outage still cards — fail-loud ---------------------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  fail("real outage");
  const refit = pollingRefit(clock, () => fail("real outage"));
  run(store, clock, POLL - 2 * SWEEP, { refit }); // one failed fetch so far
  check("still silent before a second failed fetch", !card(store), card(store)?.state || "absent");
  run(store, clock, POLL, { refit }); // the next poll fails too -> 2 attempts
  check("a sustained outage cards on the second failed fetch", live(store), card(store)?.state || "absent");
  check("the card carries the connector's error detail", card(store)?.body === "real outage", String(card(store)?.body));
  ok();
  run(store, clock, 2 * SWEEP);
  check("recovery resolves the shown card promptly", card(store)?.state === "resolved-upstream", card(store)?.state || "absent");
  store.shutdown();
}

// --- (7) chronic FAST flap still cards — flap-aware streak keeping ------------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  let carded = false;
  for (let i = 0; i < 30 && !carded; i++) {
    // a fast-refreshing cache (15s cadence) flapping fail/ok
    run(store, clock, 20000, { refit: pollingRefit(clock, () => fail("flap"), 15000) });
    carded = Boolean(card(store)); // sample BEFORE recovery resolves the card
    run(store, clock, 10000, { refit: pollingRefit(clock, ok, 15000) });
  }
  check("a chronic fast flap is NOT swallowed", carded, carded ? "carded" : "never carded");
  store.shutdown();
}

// --- (8) chronic SLOW alternation (fail/ok at poll cadence) still cards -------
{
  const { store, clock, fail, ok } = makeStore();
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  // alternate: each poll cycle flips the latch — a one-poll recovery (60s >=
  // grace 30s) must NOT erase the streak, or this pattern is silent forever.
  let carded = false;
  let failNext = true;
  for (let i = 0; i < 20 && !carded; i++) {
    if (failNext) fail("every other poll fails");
    else ok();
    failNext = !failNext;
    run(store, clock, POLL);
    if (!carded) carded = Boolean(card(store));
  }
  check("a slow fail/ok alternation is NOT swallowed", carded, carded ? "carded" : "never carded");
  store.shutdown();
}

// --- (9) offline machine holds evidence; back online it stays fail-loud -------
{
  let online = true;
  const { store, clock, fail, ok } = makeStore({ online: () => online });
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  online = false; // no external network: failures prove nothing about the source
  fail();
  run(store, clock, 15 * 60 * 1000, { refit: pollingRefit(clock, fail) });
  check("15 min of failures while OFFLINE mint no card", !card(store), card(store)?.state || "absent");
  online = true; // network back; the source is genuinely still broken
  run(store, clock, 2 * POLL + GRACE + 4 * SWEEP, { refit: pollingRefit(clock, fail) });
  check("back online, the sustained failure cards", live(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (10) offline->online wipes a stale streak (the reconnect-card hole) ------
{
  let online = true;
  const { store, clock, fail, ok } = makeStore({ online: () => online });
  run(store, clock, SETTLE + 10 * SWEEP, { refit: pollingRefit(clock, ok) });
  fail("blip as wifi died"); // one failed fetch armed a tracker while "online"
  run(store, clock, 2 * SWEEP);
  online = false; // then the machine notices it is offline
  run(store, clock, 3 * 60 * 1000); // sweeps keep ticking; tracker frozen
  online = true; // reconnect — the stale streak must NOT promote
  run(store, clock, 4 * SWEEP); // (latch still stale-degraded, nothing refetched)
  check("reconnect does not promote a stale pre-offline streak", !card(store), card(store)?.state || "absent");
  ok(); // next real fetch succeeds
  run(store, clock, 2 * 60 * 1000, { refit: pollingRefit(clock, ok) });
  check("...and the streak clears cleanly", !card(store), card(store)?.state || "absent");
  store.shutdown();
}

// --- (11) widget-stall: quarantined across sleep, loud for a real stall -------
{
  let online = true;
  const { store, clock } = makeStore({ online: () => online });
  const wcard = () => store.get("system:widget-stalled:w");
  const attach = () => {
    const conn = store.attachConnection({ send: () => {} });
    store.handleConnectionMessage(conn, {
      type: "hello",
      subscriptions: [{ widgetId: "w", criteria: { source: "src" } }],
    });
    return conn;
  };
  const tick = (conn, ms, lastUpdateTs = null) => {
    const end = clock.t + ms;
    while (clock.t < end) {
      clock.t += SWEEP;
      store.handleConnectionMessage(conn, {
        type: "widget-ping",
        widgetId: "w",
        lastUpdateTs: lastUpdateTs ?? clock.t,
      });
      store._sweep();
    }
  };
  let conn = attach();
  tick(conn, SETTLE + 10 * SWEEP); // awake baseline, updates fresh
  clock.t += 8 * 60 * 60 * 1000; // a night asleep — tab frozen too
  run(store, clock, 30000); // tab takes 30s to reconnect; sweeps see 8h staleness
  check("an 8h-stale widget heartbeat after wake mints no card", !wcard(), wcard()?.state || "absent");
  conn = attach(); // tab back (old conn was dropped as stale), updates fresh again
  tick(conn, SETTLE + 10 * SWEEP);
  check("recovered tab still shows no stall card", !wcard() || wcard().state !== "unread", wcard()?.state || "absent");
  // genuine stall — while OFFLINE: pings keep coming (loopback works offline)
  // but updates are frozen. A wedged widget must card regardless of network.
  online = false;
  const frozen = clock.t;
  tick(conn, 60000 + GRACE + 3 * SWEEP, frozen); // widgetStallMs + grace + margin
  check("a genuine widget stall cards even while offline", wcard()?.state === "unread", wcard()?.state || "absent");
  store.shutdown();
}

check("system cards fired ZERO native OS push throughout", osFires === 0, `fires=${osFires}`);

for (const dir of tmpRoots) {
  try {
    fsSync.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
finish("probe-notif-wake-blindness");
