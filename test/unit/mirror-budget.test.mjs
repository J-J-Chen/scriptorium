// Mirror eviction (phase 5 increment 5.20; src/server/terminals/mirror-budget.js)
// over fake sessions and screens: the timings (off at both 0, under the lazy
// seed kill switch, the probe seam only in probe mode and only while a trigger
// is on), every evictability rule, the eviction itself (a fresh dormant screen,
// the fresh-shell reset pending again only for a non-exited session), the idle
// trigger's used clock (a mirror first seen seeded now is not idle), the budget
// trigger's LRU order with live mirrors counted and never evicted, the timer
// (none when off) and the one log line per sweep that evicted something.
// probe-mirror-evict runs the same rules on a real server.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SWEEP_MS,
  createMirrorEviction,
  evictMirror,
  evictionBlocker,
  evictionTimings,
} from "../../src/server/terminals/mirror-budget.js";

const MIB = 1024 * 1024;

function fakeScreen({ bytes = 0, fed = 5, parsed = 5, demandState = "free" } = {}) {
  return {
    bytes,
    broken: false,
    disposed: false,
    demandState,
    progress: { fed, parsed },
    dispose() {
      this.disposed = true;
    },
  };
}

let seq = 0;
function fakeSession(fields = {}) {
  seq += 1;
  return {
    id: `fx-${seq}`,
    host: "ptyhost",
    closed: false,
    cols: 80,
    rows: 24,
    createdAt: new Date(0).toISOString(),
    lastViewedAt: 1000,
    mirrorSeed: "seeded",
    mirrorDormantReason: null,
    exitedAt: "2026-11-01T10:00:00.000Z",
    hibernatedAt: null,
    hostLink: null,
    hostConnecting: null,
    clients: new Set(),
    freshShellResetApplied: false,
    freshShellResetPending: false,
    screen: fakeScreen({ bytes: MIB }),
    ...fields,
  };
}

const createScreen = () => fakeScreen({ bytes: 1000 });

test("timings: off at both 0 and under the lazy-seed kill switch; the seam only in probe mode with a trigger on", () => {
  assert.equal(evictionTimings({}), null);
  assert.equal(evictionTimings({ idleMin: 0, budgetMb: 0, testMs: 1500, probe: true }), null);
  assert.equal(evictionTimings({ idleMin: 30, lazySeed: false }), null);
  assert.deepEqual(evictionTimings({ idleMin: 30 }), { idleMs: 30 * 60_000, budgetBytes: 0, sweepMs: SWEEP_MS });
  assert.deepEqual(evictionTimings({ budgetMb: 512 }), { idleMs: 0, budgetBytes: 512 * MIB, sweepMs: SWEEP_MS });
  assert.deepEqual(evictionTimings({ idleMin: 30, testMs: 1500 }), { idleMs: 30 * 60_000, budgetBytes: 0, sweepMs: SWEEP_MS },
    "the seam is ignored outside probe mode");
  assert.deepEqual(evictionTimings({ idleMin: 30, testMs: 1500, probe: true }), { idleMs: 1500, budgetBytes: 0, sweepMs: 375 });
  assert.deepEqual(evictionTimings({ budgetMb: 2, testMs: 200, probe: true }), { idleMs: 0, budgetBytes: 2 * MIB, sweepMs: 100 });
});

test("evictable: an exited, a hibernated and a dead-certain ptyhost session nobody reads", () => {
  const dead = (id) => id.startsWith("fx-");
  assert.equal(evictionBlocker(fakeSession()), null);
  assert.equal(evictionBlocker(fakeSession({ exitedAt: null, hibernatedAt: "2026-11-01T10:00:00.000Z" })), null);
  const deadSession = fakeSession({ exitedAt: null, freshShellResetApplied: true });
  assert.equal(evictionBlocker(deadSession, { deadCertain: dead }), null);
  assert.equal(evictionBlocker(deadSession, { deadCertain: () => false }), "live", "a pid that may still run is not dead-certain");
  assert.equal(evictionBlocker(fakeSession({ exitedAt: null, freshShellResetApplied: false }), { deadCertain: dead }), "live",
    "no dead verdict since the last HELLO");
});

test("never evictable: each rule", () => {
  const cases = [
    ["closed", fakeSession({ closed: true }), "closed"],
    ["no mirror", fakeSession({ screen: null }), "no-mirror"],
    ["a broken mirror", fakeSession({ screen: { ...fakeScreen(), broken: true } }), "no-mirror"],
    ["dormant", fakeSession({ mirrorSeed: "dormant" }), "unseeded"],
    ["pending splice", fakeSession({ mirrorSeed: "pending-splice" }), "unseeded"],
    ["foreign", fakeSession({ readOnly: true }), "foreign"],
    ["version-blocked", fakeSession({ hostVersionBlocked: true }), "foreign"],
    ["dtach", fakeSession({ host: "dtach" }), "dtach"],
    ["a live daemon", fakeSession({ exitedAt: null, hostLink: {} }), "live"],
    ["an attach in flight", fakeSession({ exitedAt: null, hostConnecting: Promise.resolve() }), "live"],
    ["a link only down", fakeSession({ exitedAt: null }), "live"],
    ["hibernation still ending", fakeSession({ exitedAt: null, hibernatedAt: "x", hibernating: Promise.resolve() }), "live"],
    ["a viewer", fakeSession({ clients: new Set([{}]) }), "viewed"],
    ["a pending-done confirmation", fakeSession({ aiPendingDone: {} }), "pending-done"],
    ["a persisted pending-done", fakeSession({ aiPendingDoneAt: 5 }), "pending-done"],
    ["a screen sample", fakeSession({ screenSampleTimer: {} }), "sampling"],
    ["a demand", fakeSession({ screen: fakeScreen({ demandState: "queued" }) }), "demand"],
    ["unparsed output", fakeSession({ screen: fakeScreen({ fed: 6, parsed: 5 }) }), "parsing"],
  ];
  for (const [label, session, code] of cases) assert.equal(evictionBlocker(session), code, label);
  assert.equal(evictionBlocker(fakeSession(), { isShuttingDown: () => true }), "shutting-down");
  assert.equal(evictionBlocker(fakeSession(), { bootHeld: () => true }), "boot-hold");
  const spawning = fakeSession({ exitedAt: null, freshShellResetApplied: true });
  assert.equal(evictionBlocker(spawning, { spawning: new Set([spawning.id]), deadCertain: () => true }), "live");
});

test("evictMirror: a fresh dormant screen; the reset is pending again only when not exited", () => {
  const exited = fakeSession();
  const old = exited.screen;
  assert.equal(evictMirror(exited, { createScreen }), true);
  assert.equal(old.disposed, true);
  assert.notEqual(exited.screen, old);
  assert.equal(exited.mirrorSeed, "dormant");
  assert.equal(exited.mirrorDormantReason, "evicted");
  assert.equal(exited.freshShellResetPending, false);
  const dead = fakeSession({ exitedAt: null, freshShellResetApplied: true });
  evictMirror(dead, { createScreen });
  assert.equal(dead.freshShellResetPending, true);
  assert.equal(dead.freshShellResetApplied, false, "the fresh screen holds no reset");
  const kept = fakeSession();
  const keptScreen = kept.screen;
  assert.equal(evictMirror(kept, { createScreen: () => null }), false, "no fresh screen: nothing changes");
  assert.equal(kept.screen, keptScreen);
  assert.equal(keptScreen.disposed, false);
  assert.equal(kept.mirrorSeed, "seeded");
});

function harness({ sessions, idleMin = 0, budgetMb = 0, now }) {
  const lines = [];
  const timers = [];
  const eviction = createMirrorEviction({
    idleMin,
    budgetMb,
    terminals: new Map(sessions.map((session) => [session.id, session])),
    createScreen,
    estBytesOf: (session) => session.screen?.bytes ?? 0,
    lifecycle: { every: (name, ms, fn) => (timers.push({ name, ms, fn }), () => {}) },
    log: { info: (line) => lines.push(line), warn: (line) => lines.push(line) },
    now,
  });
  return { eviction, lines, timers };
}

test("idle: unused that long is evicted; the used clock starts no earlier than the first sweep that saw it seeded", () => {
  let clock = 10 * 60_000;
  const stale = fakeSession({ lastViewedAt: 0 });
  const recent = fakeSession({ lastViewedAt: clock - 60_000 });
  const live = fakeSession({ exitedAt: null, hostLink: {}, lastViewedAt: 0 });
  const { eviction, lines } = harness({ sessions: [stale, recent, live], idleMin: 5, now: () => clock });
  eviction.sweep();
  assert.equal(stale.mirrorSeed, "seeded", "first seen seeded now: not idle yet");
  assert.equal(lines.length, 0, "no line when nothing was evicted");
  clock += 5 * 60_000;
  eviction.sweep();
  assert.equal(stale.mirrorSeed, "dormant");
  assert.equal(recent.mirrorSeed, "dormant");
  assert.equal(live.mirrorSeed, "seeded", "a live mirror is never evicted");
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`^\\[mirror-evict\\] evicted 2: ${stale.id} \\(idle\\), ${recent.id} \\(idle\\); mirrors `));
  eviction.sweep();
  assert.equal(lines.length, 1, "a sweep that evicted nothing logs nothing");
  assert.deepEqual(eviction.stats(), { sweeps: 3, evicted: 2, idle: 2, budget: 0 });
});

test("budget: least recently viewed first until under it; live mirrors count and stay", () => {
  const clock = 1_000_000;
  const a = fakeSession({ lastViewedAt: 100, screen: fakeScreen({ bytes: MIB }) });
  const b = fakeSession({ lastViewedAt: 200, screen: fakeScreen({ bytes: MIB }) });
  const c = fakeSession({ lastViewedAt: 300, screen: fakeScreen({ bytes: MIB }) });
  const live = fakeSession({ exitedAt: null, hostLink: {}, lastViewedAt: 0, screen: fakeScreen({ bytes: 2 * MIB }) });
  const { eviction, lines } = harness({ sessions: [c, live, a, b], budgetMb: 4, now: () => clock });
  eviction.sweep();
  // 5 MiB over 4: a goes (the least recently viewed), then 4 MiB plus a's
  // fresh screen is still over, so b goes; c stays.
  assert.equal(a.mirrorSeed, "dormant");
  assert.equal(b.mirrorSeed, "dormant");
  assert.equal(c.mirrorSeed, "seeded");
  assert.equal(live.mirrorSeed, "seeded");
  assert.match(lines[0], new RegExp(`evicted 2: ${a.id} \\(budget\\), ${b.id} \\(budget\\); mirrors 3 MiB of 4 MiB$`));
  const overLive = fakeSession({ exitedAt: null, hostLink: {}, screen: fakeScreen({ bytes: 9 * MIB }) });
  const only = harness({ sessions: [overLive], budgetMb: 4, now: () => clock });
  only.eviction.sweep();
  assert.equal(overLive.mirrorSeed, "seeded");
  assert.equal(only.lines.length, 0, "over budget with nothing evictable: no line");
});

test("start: no timer when off; once ready, one lifecycle.every timer when on", async () => {
  const off = harness({ sessions: [], now: () => 0 });
  off.eviction.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(off.timers.length, 0);
  assert.equal(off.lines.length, 0, "off: not even a line");
  assert.equal(off.eviction.enabled, false);
  const on = harness({ sessions: [], idleMin: 30, now: () => 0 });
  on.eviction.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(on.timers.map(({ name, ms }) => [name, ms]), [["mirror eviction", SWEEP_MS]]);
  assert.match(on.lines[0], /^\[mirror-evict\] on: idle 30m, budget off, sweep every 1m$/);
  on.eviction.stop();
  on.eviction.sweep();
  assert.equal(on.eviction.stats().sweeps, 0, "a stopped sweep reads nothing");
});
