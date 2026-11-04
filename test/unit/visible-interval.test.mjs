// everyWhileVisible (phase 5 increment 5.27, public/js/core/visible-interval.js)
// over a fake document and fake timers: the period; no tick (and no timer)
// while hidden; exactly one call on return, and none with runOnReturn false;
// the period re-armed from the return; a throw or a rejection doubling the next
// delay up to the cap, the next success restoring it, the error still
// reported; stop() removing the listener and the timer. The widget probes are
// the oracle for its callers.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { everyWhileVisible, pageHidden } from "../../public/js/core/visible-interval.js";

const TIMER_GLOBALS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "document", "reportError"];
let saved;
let clock;
let doc;
let reported;

// Timers the test advances by hand: each fires at its due time, in order.
function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map(); // id -> { at, fn, every }
  const add = (fn, ms, every) => {
    seq += 1;
    timers.set(seq, { at: now + ms, fn, every: every ? ms : 0 });
    return seq;
  };
  const due = (end) => {
    let next = null;
    for (const [id, timer] of timers) if (timer.at <= end && (!next || timer.at < next.timer.at)) next = { id, timer };
    return next;
  };
  return {
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clear: (id) => timers.delete(id),
    pending: () => [...timers.values()].map(({ at, every }) => ({ in: at - now, every })),
    now: () => now,
    advance(ms) {
      const end = now + ms;
      for (let next = due(end); next; next = due(end)) {
        now = next.timer.at;
        if (next.timer.every) next.timer.at += next.timer.every;
        else timers.delete(next.id);
        next.timer.fn();
      }
      now = end;
    },
  };
}

function fakeDocument() {
  const listeners = new Set();
  return {
    visibilityState: "visible",
    listeners,
    addEventListener(type, fn) {
      if (type === "visibilitychange") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "visibilitychange") listeners.delete(fn);
    },
    show(state) {
      this.visibilityState = state;
      for (const fn of [...listeners]) fn();
    },
  };
}

// Lets settled promises run their handlers (setImmediate is not faked).
const flush = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  saved = Object.fromEntries(TIMER_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  clock = fakeClock();
  doc = fakeDocument();
  reported = [];
  const set = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set("setTimeout", clock.setTimeout);
  set("setInterval", clock.setInterval);
  set("clearTimeout", clock.clear);
  set("clearInterval", clock.clear);
  set("document", doc);
  set("reportError", (error) => reported.push(error));
});

afterEach(() => {
  for (const [name, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

test("it calls fn every ms (not at start), on one interval timer", () => {
  let calls = 0;
  everyWhileVisible(() => {
    calls += 1;
  }, 1000);
  assert.equal(calls, 0);
  assert.deepEqual(clock.pending(), [{ in: 1000, every: 1000 }]);
  clock.advance(999);
  assert.equal(calls, 0);
  clock.advance(1);
  assert.equal(calls, 1);
  clock.advance(3000);
  assert.equal(calls, 4);
});

test("while hidden no tick runs and no timer is armed; a return calls fn exactly once, then the period runs from then", () => {
  const at = [];
  everyWhileVisible(() => at.push(clock.now()), 1000);
  clock.advance(2500);
  assert.deepEqual(at, [1000, 2000]);
  doc.show("hidden");
  assert.equal(pageHidden(), true);
  assert.deepEqual(clock.pending(), [], "the timer is cleared, not skipped");
  clock.advance(60000);
  assert.deepEqual(at, [1000, 2000], "no tick while hidden");
  doc.show("hidden"); // a repeat changes nothing
  doc.show("visible");
  assert.deepEqual(at, [1000, 2000, 62500], "one call at once on return");
  doc.show("visible"); // a repeat is no second return
  assert.equal(at.length, 3);
  clock.advance(999);
  assert.equal(at.length, 3);
  clock.advance(1);
  assert.deepEqual(at.slice(3), [63500], "the period re-armed from the return");
  // A return with no tick missed still makes its one call.
  doc.show("hidden");
  clock.advance(10);
  doc.show("visible");
  assert.deepEqual(at.slice(4), [63510]);
});

test("runOnReturn false: no call on return, the period re-armed from it", () => {
  const at = [];
  everyWhileVisible(() => at.push(clock.now()), 1000, { runOnReturn: false });
  doc.show("hidden");
  clock.advance(5000);
  doc.show("visible");
  assert.deepEqual(at, []);
  clock.advance(1000);
  assert.deepEqual(at, [6000]);
});

test("started hidden: nothing armed until the first return", () => {
  doc.visibilityState = "hidden";
  let calls = 0;
  everyWhileVisible(() => {
    calls += 1;
  }, 1000);
  assert.deepEqual(clock.pending(), []);
  clock.advance(5000);
  assert.equal(calls, 0);
  doc.show("visible");
  assert.equal(calls, 1);
  assert.deepEqual(clock.pending(), [{ in: 1000, every: 1000 }]);
});

test("a throw doubles the next delay up to the cap; the next success restores ms; each error is reported", () => {
  const at = [];
  let failing = true;
  everyWhileVisible(() => {
    at.push(clock.now());
    if (failing) throw new Error("acme read failed");
  }, 1000, { backoffMaxMs: 5000 });
  clock.advance(1000);
  assert.deepEqual(clock.pending(), [{ in: 2000, every: 0 }], "a one-shot timer at the doubled delay");
  clock.advance(2000 + 4000 + 5000 + 5000);
  assert.deepEqual(at, [1000, 3000, 7000, 12000, 17000], "2s, 4s, then the 5s cap");
  assert.equal(reported.length, 5);
  assert.equal(reported[0].message, "acme read failed");
  failing = false;
  clock.advance(5000);
  assert.deepEqual(at.slice(5), [22000]);
  assert.deepEqual(clock.pending(), [{ in: 1000, every: 1000 }], "back on the interval");
  clock.advance(2000);
  assert.deepEqual(at.slice(6), [23000, 24000]);
  assert.equal(reported.length, 5);
});

test("a rejected promise backs off like a throw; a resolved one restores ms", async () => {
  const at = [];
  let failing = true;
  everyWhileVisible(() => {
    at.push(clock.now());
    return failing ? Promise.reject(new Error("acme 503")) : Promise.resolve();
  }, 1000);
  clock.advance(1000);
  await flush();
  assert.deepEqual(clock.pending(), [{ in: 2000, every: 0 }]);
  clock.advance(2000);
  await flush();
  assert.deepEqual(clock.pending(), [{ in: 4000, every: 0 }]);
  assert.equal(reported.length, 2);
  failing = false;
  clock.advance(4000);
  await flush();
  assert.deepEqual(clock.pending(), [{ in: 1000, every: 1000 }]);
  assert.deepEqual(at, [1000, 3000, 7000]);
});

test("a call that never settles does not stall the loop; a stale failure never undoes a newer success", async () => {
  const pending = [];
  everyWhileVisible(() => new Promise((resolve, reject) => pending.push({ resolve, reject })), 1000);
  clock.advance(2000);
  assert.equal(pending.length, 2, "the interval keeps ticking past an unsettled call");
  pending[1].resolve();
  await flush();
  pending[0].reject(new Error("late"));
  await flush();
  assert.deepEqual(clock.pending(), [{ in: 1000, every: 1000 }], "still on the period");
  assert.equal(reported.length, 1, "the late error is still reported");
});

test("a backed-off one-shot re-arms before fn runs, so an unsettled call keeps the loop going", async () => {
  let calls = 0;
  everyWhileVisible(() => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error("first")) : new Promise(() => {});
  }, 1000);
  clock.advance(1000);
  await flush();
  clock.advance(2000);
  assert.equal(calls, 2);
  assert.deepEqual(clock.pending(), [{ in: 2000, every: 0 }]);
  clock.advance(2000);
  assert.equal(calls, 3);
});

test("stop() clears the timer and removes the listener; a call settling after it changes nothing", async () => {
  let release;
  let calls = 0;
  const stop = everyWhileVisible(() => {
    calls += 1;
    return new Promise((resolve, reject) => {
      release = reject;
    });
  }, 1000);
  assert.equal(doc.listeners.size, 1);
  clock.advance(1000);
  stop();
  assert.equal(doc.listeners.size, 0);
  assert.deepEqual(clock.pending(), []);
  release(new Error("after stop"));
  await flush();
  assert.deepEqual(clock.pending(), []);
  doc.show("hidden");
  doc.show("visible");
  clock.advance(10000);
  assert.equal(calls, 1);
  stop(); // idempotent
});

test("a bad argument throws; pageHidden reads the document", () => {
  assert.throws(() => everyWhileVisible(null, 1000), TypeError);
  assert.throws(() => everyWhileVisible(() => {}, 0), TypeError);
  assert.equal(pageHidden(), false);
  doc.visibilityState = "hidden";
  assert.equal(pageHidden(), true);
});
