// Unit probe for item 10b's viewer demand gate (terminal-screen.js): while a
// viewer's first replay waits on a mirror, every other mirror parks at its next
// op boundary, FIFO across viewers, with a per-screen tenure cap, a boot hold,
// shutdown release and the idle hook the parse budget pokes from.
//
// Real headless mirrors (feeds in MiB, so one op = one 1 MiB batch, ~10-17ms
// of parse each); fake timers and a fake clock for the tenure caps and hold
// stats. The oracle is `progress` ({fed, parsed} ops), never the gate's own
// state, and U1/U12 run the same scenario with the gate off so the oracle is
// proven able to see a violation. Pinned:
//   U1  the head parses while the others finish at most their in-flight op
//       (U1-neg: the same oracle reports the violation with the gate off)
//   U2  FIFO: a queued demand does not start before the head releases
//   U3  tenure is timed from becoming head, not from begin
//   U3b tenure is per screen: a cap releases all of its entries, bars new
//       demands until the mirror parses again; a 2nd entry inherits the clock
//   U4  dispose / fail release the screen's entries (no wedge)
//   U5  idempotent release, non-head release, maxQueue / holds / maxHoldMs
//   U6  byte identity: gated mirrors (resize + snapshot while parked) serialize
//       exactly like ungated ones
//   U7  reads of a parked mirror wait; a caught-up mirror answers at once
//   U8  boot hold: parks, hands off to the first demand without an idle edge,
//       cap / replay / no-op paths, rearmBootHoldCap restarts the clock
//   U9  a release never pumps synchronously (resume is a microtask)
//   U10 idle listeners: once per hold end, never on hand-off or head change,
//       a throwing one stops nothing, unsubscribe
//   U11 shutdown releases everything and refuses new demands
//   U12 gate off: counts only (no parking, no timers, no boot hold)
//   U13 the park bound: a mirror queueing past parkMaxChars parses down to it
//       while parked (counted in backlogStarts); under it, it stays parked
// Mutants (each turns its case red; run by hand before landing): delete the
// _pump gate (U1), synchronous wake (U9), no dispose/fail release (U4), all
// demands pump at once (U2), tenure from begin (U3), per-entry tenure (U3b),
// no boot hold (U8), no park bound (U13). Every awaited parse is raced against
// a timer, so a mutant that never resumes fails a named check (not exit 13).
// No server boot; in probe-unit.sh; ~1s.
import {
  createTerminalScreen,
  SCREEN_STATE_ENABLED,
  configureScreenDemand,
  beginBootHold,
  rearmBootHoldCap,
  releaseBootHold,
  releaseAllScreenDemands,
  screenDemandHeld,
  onScreenDemandIdle,
  screenDemandStats,
} from "../terminal-screen.js";
import { check, finish } from "./probe-lib.mjs";

if (!SCREEN_STATE_ENABLED) {
  console.log("  (screen mirror unavailable — @xterm/headless missing; skipping)");
  finish("probe-mirror-demand");
}

const MIB = 1 << 20;
// Every awaited parse/read is raced against a real (ref'd) timer: a mutant
// that never resumes a mirror fails a NAMED check and the probe carries on,
// instead of Node exiting 13 on an unsettled top-level await.
const RESUME_TIMEOUT_MS = 4000;
let currentCase = "setup";
function within(promise, what = "parse") {
  const label = currentCase;
  let timer = null;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        check(`${label}: a ${what} did not resume within ${RESUME_TIMEOUT_MS}ms`, false);
        resolve(undefined);
      }, RESUME_TIMEOUT_MS);
    }),
  ]);
}
// setImmediate runs after every queued microtask.
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function flushes(n) {
  for (let i = 0; i < n; i += 1) await flush();
}

function fakeTimers() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const handles = [];
  return {
    setTimer(fn, ms) {
      const id = ++nextId;
      timers.set(id, { at: now + ms, fn });
      const handle = { id, unrefd: false, unref() { this.unrefd = true; } };
      handles.push(handle);
      return handle;
    },
    clearTimer(handle) {
      timers.delete(handle?.id);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now || !timers.has(id)) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    now: () => now,
    pending: () => timers.size,
    handles,
  };
}

function gate(holdMs, timers = null) {
  configureScreenDemand(
    timers
      ? { holdMs, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: timers.now }
      : { holdMs },
  );
}

// Exactly n MiB of numbered lines (n ops once fed).
function mib(tag, n) {
  const lines = [];
  let length = 0;
  for (let i = 1; length < n * MIB; i += 1) {
    const line = `${tag}-${String(i).padStart(7, "0")}\r\n`;
    lines.push(line);
    length += line.length;
  }
  return lines.join("").slice(0, n * MIB);
}

const screens = [];
function newScreen() {
  const screen = createTerminalScreen({ cols: 80, rows: 24 });
  screens.push(screen);
  return screen;
}

function quietly(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = warn;
  }
}

function settled(promise) {
  const box = { done: false, value: undefined };
  promise.then((value) => {
    box.done = true;
    box.value = value;
  });
  return box;
}

// U1's scenario: A (6 ops, its first in xterm) vs H (a demand, 3 ops). Returns
// A's parsed ops when H finished.
async function headScenario(holdMs) {
  gate(holdMs);
  let idle = 0;
  const off = onScreenDemandIdle(() => {
    idle += 1;
  });
  const a = newScreen();
  a.feed(mib("A", 6));
  const firstOp = 1;
  const h = newScreen();
  const demand = h.beginDemand();
  h.feed(mib("H", 3));
  await within(h.whenParsed());
  const aAtH = a.progress.parsed;
  const stats = screenDemandStats();
  demand.release();
  const aDone = await within(a.whenParsed());
  await flush();
  off();
  return { aAtH, firstOp, stats, aDone, idle };
}

// --- U1 / U1-neg ---------------------------------------------------------------
currentCase = "U1";
{
  const on = await headScenario(5000);
  check("U1: other mirrors finish at most their in-flight op while the head parses",
    on.aAtH <= on.firstOp, `A parsed ${on.aAtH} ops`);
  check("U1: no op started by a non-head mirror (none past the park bound either)",
    on.stats.startsWhileHeld === 0 && on.stats.backlogStarts === 0, JSON.stringify(on.stats));
  check("U1: the parked mirror resumes after release", on.aDone === true);
  check("U1: the idle hook fired exactly once", on.idle === 1, `idle=${on.idle}`);
  const off = await headScenario(0);
  check("U1-neg: with the gate off the same oracle sees the violation (else U1 is vacuous)",
    off.aAtH >= 2 && off.stats.startsWhileHeld > 0, `A parsed ${off.aAtH} ops, ${JSON.stringify(off.stats)}`);
}

// --- U2: FIFO ------------------------------------------------------------------
currentCase = "U2";
{
  gate(5000);
  const h1 = newScreen();
  const h2 = newScreen();
  const a = newScreen();
  const d1 = h1.beginDemand();
  const d2 = h2.beginDemand();
  h1.feed(mib("H1", 2));
  h2.feed(mib("H2", 2));
  a.feed(mib("A", 2));
  const order = [];
  const seen = {};
  await within(Promise.all([
    h1.whenParsed().then(() => {
      order.push("H1");
      seen.h2AtH1 = h2.progress.parsed;
      seen.aAtH1 = a.progress.parsed;
      d1.release();
    }),
    h2.whenParsed().then(() => {
      order.push("H2");
      seen.aAtH2 = a.progress.parsed;
      d2.release();
    }),
    a.whenParsed().then(() => order.push("A")),
  ]));
  check("U2: parse order follows demand order", order.join(",") === "H1,H2,A", order.join(","));
  check("U2: the queued demand's mirror starts nothing before the head releases", seen.h2AtH1 === 0, JSON.stringify(seen));
  check("U2: a non-demand mirror waits for every queued demand", seen.aAtH1 === 0 && seen.aAtH2 === 0, JSON.stringify(seen));
  check("U2: a demand queued behind an idle head is not counted behind a busy one",
    screenDemandStats().queuedBehindBusy === 0, JSON.stringify(screenDemandStats()));
}

// --- U3: tenure timed from becoming head ----------------------------------------
currentCase = "U3";
{
  const timers = fakeTimers();
  gate(5000, timers);
  const h1 = newScreen();
  const h2 = newScreen();
  const a = newScreen();
  h1.beginDemand(); // awaiting HISTORY: no data
  h2.beginDemand();
  a.feed(mib("A", 1));
  await flushes(3);
  check("U3: a fed mirror parks behind demands", a.progress.parsed === 0 && a.demandState === "parked");
  timers.advance(4999);
  check("U3: the head keeps priority before its cap", h1.demandState === "head");
  timers.advance(1);
  let s = screenDemandStats();
  check("U3: released at the cap", h1.demandState === "free" && s.capped === 1 && s.released.cap === 1, JSON.stringify(s));
  check("U3: the next demand becomes head", h2.demandState === "head");
  timers.advance(4999);
  check("U3: its tenure started when it became head", h2.demandState === "head" && screenDemandHeld());
  timers.advance(1);
  s = screenDemandStats();
  check("U3: capped in turn; the hold ends", s.capped === 2 && s.queue === 0 && !screenDemandHeld(), JSON.stringify(s));
  check("U3: the parked mirror completes", (await within(a.whenParsed())) === true);
  check("U3: every tenure timer is unref'd", timers.handles.length > 0 && timers.handles.every((h) => h.unrefd));
}

// --- U3b: tenure per screen (review F8) ------------------------------------------
currentCase = "U3b";
{
  const timers = fakeTimers();
  gate(5000, timers);
  const s1 = newScreen(); // a stopped daemon: never gets data
  const t = newScreen();
  const tab1 = s1.beginDemand(); // two tabs on the same mirror
  s1.beginDemand();
  const dt = t.beginDemand();
  check("U3b: a queued handle is active", tab1.active === true && dt.active === true);
  timers.advance(5000);
  let s = screenDemandStats();
  check("U3b: one cap releases every entry of the screen", s.capped === 1 && s.released.cap === 2 && t.demandState === "head", JSON.stringify(s));
  check("U3b: a capped handle is no longer active (the host's demands stat)", tab1.active === false && dt.active === true);
  const refused = s1.beginDemand();
  s = screenDemandStats();
  check("U3b: a capped screen is barred from new demands", s.refusedBarred === 1 && s.queue === 1, JSON.stringify(s));
  check("U3b: the refusal's no-op handle is truthy but never active", Boolean(refused) && refused.active === false);
  refused.release(); // the no-op handle
  s1.feed("late history\r\n");
  await flushes(3);
  check("U3b: still barred while it has parsed nothing (parked)", s1.progress.parsed === 0 && s1.beginDemand() && screenDemandStats().refusedBarred === 2);
  dt.release();
  await within(s1.whenParsed());
  const again = s1.beginDemand();
  check("U3b: the bar lifts once the mirror parses", screenDemandStats().queue === 1 && s1.demandState === "head");
  again.release();

  const inherit = fakeTimers();
  gate(5000, inherit);
  const s2 = newScreen();
  const f1 = s2.beginDemand();
  s2.beginDemand();
  inherit.advance(3000);
  f1.release("closed");
  inherit.advance(1999);
  check("U3b: a second entry of the head screen inherits the clock", s2.demandState === "head");
  inherit.advance(1);
  s = screenDemandStats();
  check("U3b: ...and is capped when the screen's tenure runs out", s.capped === 1 && s.queue === 0, JSON.stringify(s));
}

// --- U4: dispose / fail mid-demand --------------------------------------------------
currentCase = "U4";
{
  gate(5000);
  const h = newScreen();
  const q = newScreen();
  const a = newScreen();
  const dh = h.beginDemand();
  h.feed(mib("H", 3));
  q.beginDemand();
  q.feed(mib("Q", 1));
  a.feed(mib("A", 1));
  await flush();
  check("U4: a demand behind a head with unparsed ops is counted", screenDemandStats().queuedBehindBusy === 1);
  h.dispose();
  check("U4: dispose passes the head on", q.demandState === "head" && screenDemandStats().queue === 1);
  quietly(() => q.fail(new Error("seed threw")));
  const s = screenDemandStats();
  check("U4: fail empties the queue", s.queue === 0 && !screenDemandHeld(), JSON.stringify(s));
  check("U4: released.disposed and released.broken counted once each", s.released.disposed === 1 && s.released.broken === 1, JSON.stringify(s.released));
  dh.release();
  check("U4: the disposed screen's handle release is a no-op", screenDemandStats().released.sent === 0);
  check("U4: neither lost screen stays parked", h.demandState === "free" && q.demandState === "free");
  check("U4: the parked mirror resumes", (await within(a.whenParsed())) === true);
}

// --- U5: idempotence and stats -------------------------------------------------------
currentCase = "U5";
{
  const timers = fakeTimers();
  gate(5000, timers);
  let idle = 0;
  const off = onScreenDemandIdle(() => {
    idle += 1;
  });
  const [x, y, z] = [newScreen(), newScreen(), newScreen()];
  const dx = x.beginDemand();
  const dy = y.beginDemand();
  const dz = z.beginDemand();
  let s = screenDemandStats();
  check("U5: maxQueue and holds", s.maxQueue === 3 && s.holds === 1 && s.demands === 3, JSON.stringify(s));
  dy.release("closed");
  check("U5: a non-head release keeps the head and fires no idle", x.demandState === "head" && idle === 0);
  check("U5: a released handle is inactive, the others stay active", !dy.active && dx.active && dz.active);
  dy.release("closed");
  check("U5: a double release is a no-op", screenDemandStats().released.closed === 1);
  timers.advance(250);
  dx.release();
  dz.release();
  s = screenDemandStats();
  check("U5: the hold ends once, with its duration", idle === 1 && s.maxHoldMs === 250 && s.holds === 1, JSON.stringify(s));
  const w = newScreen().beginDemand();
  w.release();
  s = screenDemandStats();
  check("U5: a new hold is counted", s.holds === 2 && idle === 2, JSON.stringify(s));
  off();
}

// --- U6: byte identity ----------------------------------------------------------------
currentCase = "U6";
{
  const data = [mib("D1", 2), mib("D2", 2), mib("D3", 1), mib("D4", 1)];
  gate(0);
  const r1 = newScreen();
  const r2 = newScreen();
  r1.feed(data[0]);
  r2.feed(data[1]);
  r2.resize(100, 30);
  const refMid = await within(r2.snapshot(), "snapshot");
  r1.feed(data[2]);
  r2.feed(data[3]);
  const refFinal = [await within(r1.snapshot(), "snapshot"), await within(r2.snapshot(), "snapshot")];

  gate(5000);
  const g1 = newScreen();
  const g2 = newScreen();
  const d1 = g1.beginDemand();
  g1.feed(data[0]);
  g2.feed(data[1]);
  g2.resize(100, 30);
  const mid = settled(g2.snapshot());
  await flushes(5);
  check("U6: a parked mirror's snapshot waits", !mid.done && g2.demandState === "parked");
  await within(g1.whenParsed());
  d1.release();
  const d2 = g2.beginDemand();
  g1.feed(data[2]);
  g2.feed(data[3]);
  await within(g2.whenParsed());
  check("U6: the parked snapshot resolved after resume", mid.done);
  check("U6: ...and equals the ungated snapshot at the same feed point", mid.value === refMid,
    `${mid.value?.length} vs ${refMid?.length}`);
  d2.release();
  const final = [await within(g1.snapshot(), "snapshot"), await within(g2.snapshot(), "snapshot")];
  check("U6: final snapshots are byte-identical to the ungated mirrors",
    final[0] === refFinal[0] && final[1] === refFinal[1]);
}

// --- U7: reads ----------------------------------------------------------------------
currentCase = "U7";
{
  gate(5000);
  const caughtUp = newScreen();
  caughtUp.feed("caught up\r\n");
  await within(caughtUp.whenParsed());
  const h = newScreen();
  const d = h.beginDemand();
  h.feed(mib("H", 2));
  const parked = newScreen();
  parked.feed("parked line\r\n");
  const read = settled(parked.readViewport());
  await flushes(5);
  check("U7: a parked mirror's read waits", !read.done);
  const quick = settled(caughtUp.readViewport());
  const quickParsed = settled(caughtUp.whenParsed());
  await flush();
  check("U7: a caught-up mirror answers within one flush during a hold", quick.done && quickParsed.value === true);
  await within(h.whenParsed());
  d.release();
  await within(parked.whenParsed()); // registered after the read: resolves after it
  await flush();
  check("U7: the parked read resolves after release", read.done && read.value?.lines?.[0] === "parked line",
    JSON.stringify(read.value?.lines?.[0]));
}

// --- U8: boot hold ----------------------------------------------------------------------
currentCase = "U8";
{
  const timers = fakeTimers();
  gate(5000, timers);
  let idle = 0;
  const off = onScreenDemandIdle(() => {
    idle += 1;
  });
  check("U8: armed", beginBootHold(1500) === true && screenDemandStats().bootHold === "held" && screenDemandHeld());
  const a = newScreen();
  a.feed(mib("A", 1));
  await flushes(3);
  check("U8: background mirrors park under the boot hold", a.progress.parsed === 0);
  const h = newScreen();
  const d = h.beginDemand();
  let s = screenDemandStats();
  check("U8: the first demand takes over without ending the hold",
    s.bootHold === "demand" && idle === 0 && h.demandState === "head" && s.holds === 1 && s.released.demand === 1,
    JSON.stringify(s));
  h.feed("hi\r\n");
  await within(h.whenParsed());
  d.release();
  check("U8: the hold ends with the demand", idle === 1 && (await within(a.whenParsed())) === true);
  off();

  const capTimers = fakeTimers();
  gate(5000, capTimers);
  beginBootHold(1500);
  capTimers.advance(1499);
  check("U8: held until its cap", screenDemandStats().bootHold === "held");
  capTimers.advance(1);
  s = screenDemandStats();
  check("U8: released by its cap (not a viewer cap)", s.bootHold === "cap" && s.queue === 0 && s.capped === 0, JSON.stringify(s));

  const rearm = fakeTimers();
  gate(5000, rearm);
  beginBootHold(1500);
  rearm.advance(1000);
  rearmBootHoldCap();
  rearm.advance(1000);
  check("U8: rearmBootHoldCap restarts the clock", screenDemandStats().bootHold === "held");
  rearm.advance(500);
  s = screenDemandStats();
  check("U8: ...and the cap still fires", s.bootHold === "cap" && s.maxHoldMs === 2500, JSON.stringify(s));

  gate(5000);
  beginBootHold(1500);
  releaseBootHold("replay");
  check("U8: released by the first replay", screenDemandStats().bootHold === "replay" && !screenDemandHeld());

  gate(0);
  check("U8: a no-op with the gate off", beginBootHold(1500) === false && screenDemandStats().bootHold === "off");
  gate(5000);
  const x = newScreen().beginDemand();
  check("U8: a no-op with a queue", beginBootHold(1500) === false && screenDemandStats().queue === 1);
  x.release();
}

// --- U9: no reentrancy ----------------------------------------------------------------
currentCase = "U9";
{
  gate(5000);
  const a = newScreen();
  a.feed("a\r\n");
  await within(a.whenParsed());
  const h = newScreen();
  const d = h.beginDemand();
  h.feed(mib("H", 1));
  a.resize(90, 20); // parks: the resize op is next
  const seen = {};
  await within(h.snapshot().then(() => {
    const before = a.progress.parsed;
    d.release();
    seen.inside = a.progress.parsed === before;
    seen.fed = a.progress.fed;
  }), "snapshot");
  check("U9: a release inside a snapshot .then never pumps another mirror synchronously", seen.inside === true);
  await flush();
  check("U9: the parked resize applies in a microtask", a.progress.parsed === seen.fed);
}

// --- U10: idle listeners ----------------------------------------------------------------
currentCase = "U10";
{
  gate(5000);
  const calls = [];
  const off1 = onScreenDemandIdle(() => {
    calls.push(1);
    throw new Error("listener bug");
  });
  const off2 = onScreenDemandIdle(() => calls.push(2));
  beginBootHold(1500);
  const a = newScreen().beginDemand();
  const b = newScreen().beginDemand();
  check("U10: no idle on a hand-off", calls.length === 0);
  a.release();
  check("U10: no idle on a head change", calls.length === 0);
  b.release();
  check("U10: every listener runs once at the hold end, past a throwing one", calls.join(",") === "1,2", calls.join(","));
  off1();
  newScreen().beginDemand().release();
  check("U10: unsubscribe works; the gate survived the throw", calls.join(",") === "1,2,2" && !screenDemandHeld(), calls.join(","));
  off2();
}

// --- U11: shutdown ------------------------------------------------------------------------
currentCase = "U11";
{
  gate(5000);
  beginBootHold(1500);
  releaseAllScreenDemands("shutdown");
  let s = screenDemandStats();
  check("U11: shutdown releases the boot hold", s.queue === 0 && s.bootHold === "shutdown", JSON.stringify(s));
  gate(5000);
  newScreen().beginDemand();
  const a = newScreen();
  a.feed(mib("A", 1));
  await flush();
  releaseAllScreenDemands("shutdown");
  s = screenDemandStats();
  check("U11: shutdown releases every demand", s.queue === 0 && s.released.shutdown === 1, JSON.stringify(s));
  check("U11: parked mirrors resume", (await within(a.whenParsed())) === true);
  const late = newScreen().beginDemand();
  late.release();
  s = screenDemandStats();
  check("U11: a later demand is the no-op handle", s.queue === 0 && s.demands === 1, JSON.stringify(s));
  const b = newScreen();
  b.feed("after shutdown\r\n");
  check("U11: nothing parks after shutdown", (await within(b.whenParsed())) === true && b.demandState === "free");
}

// --- U12: gate off ----------------------------------------------------------------------
currentCase = "U12";
{
  const timers = fakeTimers();
  gate(0, timers);
  const h = newScreen();
  const d = h.beginDemand();
  const a = newScreen();
  a.feed(mib("A", 1));
  const parsed = await within(a.whenParsed());
  const s = screenDemandStats();
  check("U12: demands are counted", s.demands === 1 && s.queue === 1, JSON.stringify(s));
  check("U12: nothing parks and nothing is held", parsed === true && !screenDemandHeld() && s.parked === 0 && s.startsWhileHeld > 0);
  check("U12: no timers armed", timers.pending() === 0 && timers.handles.length === 0);
  check("U12: no boot hold", beginBootHold(1500) === false);
  d.release();
}

// --- U13: the park bound (review finding 2) -------------------------------------------
currentCase = "U13";
{
  configureScreenDemand({ holdMs: 5000, parkMaxChars: 3 * MIB });
  const h = newScreen();
  const d = h.beginDemand(); // awaiting HISTORY: holds the head, parses nothing
  const flood = newScreen();
  const quiet = newScreen();
  quiet.feed(mib("Q", 2));
  flood.feed(mib("F", 5));
  await flushes(12);
  await within(new Promise((resolve) => {
    const poll = () => (flood.progress.fed - flood.progress.parsed <= 3 ? resolve() : setTimeout(poll, 5));
    poll();
  }), "drain to the bound");
  await new Promise((resolve) => setTimeout(resolve, 100)); // room to overshoot
  await flushes(3);
  let s = screenDemandStats();
  check("U13: a flooding mirror parses down to the bound and parks there",
    flood.progress.parsed === 2 && flood.progress.fed - flood.progress.parsed === 3 && s.backlogStarts === 2,
    `${JSON.stringify(flood.progress)} backlogStarts=${s.backlogStarts}`);
  check("U13: a mirror under the bound stays parked", quiet.progress.parsed === 0);
  check("U13: the head keeps its demand", h.demandState === "head" && screenDemandHeld());
  flood.feed(mib("G", 2));
  await within(new Promise((resolve) => {
    const poll = () => (flood.progress.parsed >= 4 ? resolve() : setTimeout(poll, 5));
    poll();
  }), "second drain");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await flushes(3);
  s = screenDemandStats();
  check("U13: more output is drained to the bound again",
    flood.progress.parsed === 4 && flood.progress.fed - flood.progress.parsed === 3 && s.backlogStarts === 4,
    `${JSON.stringify(flood.progress)} backlogStarts=${s.backlogStarts}`);
  d.release();
  check("U13: both resume after the release",
    (await within(flood.whenParsed())) === true && (await within(quiet.whenParsed())) === true);
  s = screenDemandStats();
  check("U13: only the drains to the bound started off-head (no resize, nothing after the release)",
    s.backlogStarts === 4 && s.startsWhileHeld === 0 && s.parked === 0, JSON.stringify(s));
}

gate(0);
for (const screen of screens) screen.dispose();
finish("probe-mirror-demand");
