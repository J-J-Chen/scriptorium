// The lifecycle registry and the debounced-saver backstop (phase 4 increment 4.7).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLifecycle, intervalEvery } from "../../src/server/core/lifecycle.js";
import { createLogger, describeError } from "../../src/server/core/logger.js";
import { createDebouncedSaver, flushPendingSavers } from "../../atomic-json.js";

// Each warn line up to its first newline (an every() failure carries its stack).
function recorder() {
  const lines = [];
  return { lines, logger: { warn: (...args) => lines.push(args.join(" ").split("\n")[0]) } };
}

test("startAll ascends, stopAll and flushAll descend, each phase by its own order", () => {
  const { logger } = recorder();
  const lifecycle = createLifecycle({ logger });
  const ran = [];
  const step = (label) => () => ran.push(label);
  lifecycle.register({ name: "a", order: 10, start: step("start a"), stop: step("stop a"), flush: step("flush a") });
  lifecycle.register({ name: "b", order: { start: 20, stop: 5, flush: 30 }, start: step("start b"), stop: step("stop b"), flush: step("flush b") });
  lifecycle.register({ name: "c", order: { stop: 15 }, stop: step("stop c") });
  lifecycle.startAll();
  assert.deepEqual(ran.splice(0), ["start a", "start b"]);
  lifecycle.stopAll();
  assert.deepEqual(ran.splice(0), ["stop c", "stop a", "stop b"]);
  lifecycle.flushAll();
  assert.deepEqual(ran.splice(0), ["flush b", "flush a"]);
  assert.deepEqual(lifecycle.order("start"), ["a", "b"]);
  assert.deepEqual(lifecycle.order("stop"), ["c", "a", "b"]);
  assert.deepEqual(lifecycle.order("flush"), ["b", "a"]);
});

test("registration refuses a duplicate name, a shared order, a missing order or a non-function step", () => {
  const lifecycle = createLifecycle({ logger: recorder().logger });
  lifecycle.register({ name: "store", order: { stop: 10, flush: 10 }, stop() {}, flush() {} });
  assert.throws(() => lifecycle.register({ name: "store", order: 99, stop() {} }), /store is already registered/);
  assert.throws(() => lifecycle.register({ name: "other", order: { stop: 10 }, stop() {} }), /other and store share stop order 10/);
  assert.throws(() => lifecycle.register({ name: "late", order: { stop: 20 }, flush() {} }), /late has a flush step but no flush order/);
  assert.throws(() => lifecycle.register({ name: "odd", order: 30, start: "yes" }), /odd's start is not a function/);
  assert.throws(() => lifecycle.register({ order: 40, stop() {} }), /needs a name/);
  // A refused entry leaves nothing behind.
  assert.deepEqual(lifecycle.order("stop"), ["store"]);
});

test("a throwing step is logged and the rest still run; stopAll returns each result by name", async () => {
  const { lines, logger } = recorder();
  const lifecycle = createLifecycle({ logger });
  const ran = [];
  lifecycle.register({ name: "first", order: 30, stop: () => { ran.push("first"); return Promise.resolve("drained"); } });
  lifecycle.register({ name: "broken", order: 20, start: () => { throw new Error("boom"); }, stop: () => { throw new Error("bang"); }, flush: () => { throw new Error("pop"); } });
  lifecycle.register({ name: "last", order: 10, start: () => ran.push("start last"), stop: () => ran.push("last"), flush: () => ran.push("flush last") });
  lifecycle.startAll();
  const stopped = lifecycle.stopAll();
  lifecycle.flushAll();
  assert.deepEqual(ran, ["start last", "first", "last", "flush last"]);
  assert.equal(await stopped.get("first"), "drained");
  assert.equal(stopped.has("broken") && stopped.get("broken"), undefined);
  assert.deepEqual(lines, [
    "[lifecycle] start broken failed: boom",
    "[shutdown] broken failed: bang",
    "[lifecycle] flush broken failed: pop",
  ]);
});

test("the backstop flushes a pending saver no one flushed, logs it, and skips idle or disposed ones", () => {
  const { lines, logger } = recorder();
  const saves = [];
  const pending = createDebouncedSaver({ save: () => saves.push("pending") > 0, debounceMs: 60_000, label: "orphan store" });
  const idle = createDebouncedSaver({ save: () => saves.push("idle") > 0, debounceMs: 60_000, label: "idle store" });
  const disposed = createDebouncedSaver({ save: () => saves.push("disposed") > 0, debounceMs: 60_000, label: "gone store" });
  pending.saveSoon();
  disposed.saveSoon();
  disposed.dispose();
  flushPendingSavers(logger);
  assert.deepEqual(saves, ["pending"]);
  assert.deepEqual(lines, ["[lifecycle] backstop flushed orphan store"]);
  assert.equal(pending.pending, false);
  // A flushed saver is no longer pending: a second pass logs nothing.
  flushPendingSavers(logger);
  assert.deepEqual(lines, ["[lifecycle] backstop flushed orphan store"]);
  disposed.cancel();
  for (const saver of [pending, idle, disposed]) saver.dispose();
});

test("a registered store whose exit flush fails is logged as a retry, not as unregistered", () => {
  const { lines, logger } = recorder();
  const quiet = { warn() {} };
  let attempts = 0;
  const failing = createDebouncedSaver({ save: () => (attempts++, false), debounceMs: 60_000, log: quiet, label: "full disk" });
  failing.saveSoon();
  const lifecycle = createLifecycle({ logger });
  lifecycle.register({ name: "full disk", order: { flush: 10 }, flush: () => failing.flush() });
  lifecycle.flushAll();
  flushPendingSavers(logger);
  assert.equal(attempts, 2);
  assert.deepEqual(lines, ["[lifecycle] backstop retried full disk (its flush failed)"]);
  // A new change after the failed flush is an unflushed save again.
  failing.saveSoon();
  flushPendingSavers(logger);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], "[lifecycle] backstop flushed full disk");
  failing.cancel();
  failing.dispose();
});

// A fake interval clock for every(): tick(name) runs that timer's callback once.
function fakeTimers() {
  const live = new Map();
  let seq = 0;
  let clock = 0;
  return {
    live,
    advance: (ms) => {
      clock += ms;
    },
    opts: {
      now: () => clock,
      setInterval: (fn, ms) => {
        const handle = { id: ++seq, fn, ms, unrefed: false, unref() { this.unrefed = true; } };
        live.set(handle.id, handle);
        return handle;
      },
      clearInterval: (handle) => live.delete(handle.id),
    },
  };
}

test("every(): an unref'd named interval, counted {runs, lastMs, maxMs, failures}, listed by timers()", async () => {
  const fake = fakeTimers();
  const lifecycle = createLifecycle({ logger: recorder().logger, ...fake.opts });
  const durations = [5, 2];
  lifecycle.every("sweep", 1000, () => fake.advance(durations.shift()));
  lifecycle.every("kept-ref", 250, () => {}, { unref: false });
  const [sweep, kept] = [...fake.live.values()];
  assert.equal(sweep.ms, 1000);
  assert.equal(sweep.unrefed, true, "unref'd by default");
  assert.equal(kept.unrefed, false, "{unref: false} keeps the loop alive");
  assert.deepEqual(lifecycle.timers(), [
    { name: "sweep", everyMs: 1000, runs: 0, lastMs: null, maxMs: null, failures: 0 },
    { name: "kept-ref", everyMs: 250, runs: 0, lastMs: null, maxMs: null, failures: 0 },
  ]);
  sweep.fn();
  sweep.fn();
  assert.deepEqual(lifecycle.timers()[0], { name: "sweep", everyMs: 1000, runs: 2, lastMs: 2, maxMs: 5, failures: 0 });
  // An async step is timed until it settles.
  let release;
  lifecycle.every("async", 500, () => new Promise((resolve) => { release = resolve; }));
  [...fake.live.values()].at(-1).fn();
  assert.equal(lifecycle.timers()[2].lastMs, null, "not settled yet");
  fake.advance(40);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(lifecycle.timers()[2], { name: "async", everyMs: 500, runs: 1, lastMs: 40, maxMs: 40, failures: 0 });
});

test("every(): a throwing or rejecting step is logged, counted and keeps its interval; refusals; cancel", async () => {
  const fake = fakeTimers();
  const { lines, logger } = recorder();
  const lifecycle = createLifecycle({ logger, ...fake.opts });
  const boom = new Error("boom");
  const nope = new Error("nope");
  lifecycle.every("throws", 100, () => { throw boom; });
  lifecycle.every("rejects", 100, () => Promise.reject(nope));
  for (const handle of fake.live.values()) await handle.fn();
  // The error itself reaches the logger (a real one prints its stack: below).
  assert.deepEqual(lines, ["[lifecycle] every throws failed: Error: boom", "[lifecycle] every rejects failed: Error: nope"]);
  assert.equal(fake.live.size, 2, "both intervals still run");
  assert.deepEqual(lifecycle.timers().map((t) => [t.runs, t.failures]), [[1, 1], [1, 1]]);
  for (const handle of fake.live.values()) await handle.fn();
  assert.deepEqual(lifecycle.timers().map((t) => [t.runs, t.failures]), [[2, 2], [2, 2]]);
  assert.throws(() => lifecycle.every("throws", 100, () => {}), /timer throws is already registered/);
  assert.throws(() => lifecycle.every("", 100, () => {}), /a timer needs a name/);
  assert.throws(() => lifecycle.every("zero", 0, () => {}), /zero needs a positive interval/);
  assert.throws(() => lifecycle.every("odd", 100, "tick"), /odd's step is not a function/);
  const cancel = lifecycle.every("short", 100, () => {});
  cancel();
  cancel();
  assert.deepEqual(lifecycle.timers().map((t) => t.name), ["throws", "rejects"]);
  assert.equal(fake.live.size, 2);
});

test("every(): stopAll clears every timer before its stop steps; later every() starts nothing", () => {
  const fake = fakeTimers();
  const lifecycle = createLifecycle({ logger: recorder().logger, ...fake.opts });
  const seen = [];
  lifecycle.every("poll", 1000, () => {});
  lifecycle.register({ name: "store", order: 10, stop: () => seen.push(fake.live.size) });
  lifecycle.stopAll();
  assert.deepEqual(seen, [0], "the interval is gone when the stop steps run");
  assert.deepEqual(lifecycle.timers(), []);
  assert.equal(lifecycle.every("late", 1000, () => {}), null);
  assert.equal(fake.live.size, 0);
});

test("every(): a failure's stack reaches the server's logger", async () => {
  const written = [];
  const out = { warn: (line) => written.push(line), log() {}, error() {} };
  const fake = fakeTimers();
  const lifecycle = createLifecycle({ logger: createLogger("lifecycle", { console: out }), ...fake.opts });
  lifecycle.every("broken", 100, function brokenStep() { throw new Error("boom"); });
  lifecycle.every("lost", 100, async function lostStep() { throw new Error("nope"); });
  for (const handle of fake.live.values()) await handle.fn();
  assert.equal(written.length, 2);
  assert.match(written[0], /WARN \[lifecycle\] every broken failed: Error: boom\n\s+at brokenStep /);
  assert.match(written[1], /WARN \[lifecycle\] every lost failed: Error: nope\n\s+at lostStep /);
});

test("every(): the log line is the described error, never the error's other own properties", async () => {
  for (const describe of [undefined, describeError]) {
    const written = [];
    const out = { warn: (line) => written.push(line), log() {}, error() {} };
    const fake = fakeTimers();
    const lifecycle = createLifecycle({ logger: createLogger("lifecycle", { console: out }), describeError: describe, ...fake.opts });
    lifecycle.every("leaky", 100, function leakyStep() {
      throw Object.assign(new Error("outer", { cause: new Error("inner") }), { requestBody: { field: "kept-out" } });
    });
    for (const handle of fake.live.values()) await handle.fn();
    assert.equal(written.length, 1);
    assert.match(written[0], /every leaky failed: Error: outer\n\s+at leakyStep /);
    assert.doesNotMatch(written[0], /kept-out|requestBody/);
    if (describe) assert.match(written[0], /inner/, "logger.js's describeError adds the cause");
  }
});

test("every(): an error isFatal accepts is rethrown, synchronously or as the tick's rejection, and not counted", async () => {
  class Fatal extends Error {}
  const fake = fakeTimers();
  const { lines, logger } = recorder();
  const lifecycle = createLifecycle({ logger, isFatal: (error) => error instanceof Fatal, ...fake.opts });
  const sync = new Fatal("never");
  const later = new Fatal("never later");
  lifecycle.every("fatal", 100, () => { throw sync; });
  lifecycle.every("fatal-async", 100, () => Promise.reject(later));
  lifecycle.every("ordinary", 100, () => { throw new Error("plain"); });
  const [fatal, fatalAsync, ordinary] = [...fake.live.values()];
  // Out of the interval callback: an uncaughtException under a real setInterval.
  assert.throws(() => fatal.fn(), (error) => error === sync);
  // The tick's own promise rejects, and nothing handles it under a real
  // setInterval: an unhandledRejection.
  await assert.rejects(fatalAsync.fn(), (error) => error === later);
  ordinary.fn();
  assert.deepEqual(lines, ["[lifecycle] every ordinary failed: Error: plain"]);
  assert.deepEqual(lifecycle.timers().map((t) => [t.name, t.runs, t.failures]), [["fatal", 1, 0], ["fatal-async", 1, 0], ["ordinary", 1, 1]]);
  assert.equal(fake.live.size, 3, "a rethrow leaves the interval to the error policy");
  // A throwing predicate reads as not fatal.
  const lenient = createLifecycle({ logger, isFatal: () => { throw new Error("predicate"); }, ...fake.opts });
  lenient.every("odd", 100, () => { throw new Fatal("kept"); });
  [...fake.live.values()].at(-1).fn();
  assert.equal(lines.at(-1), "[lifecycle] every odd failed: Error: kept");
});

test("intervalEvery(): a bare setInterval, unref'd unless {unref: false}, cancelled by its return; the name is ignored", async () => {
  const fake = fakeTimers();
  const real = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  let cancels;
  try {
    globalThis.setInterval = fake.opts.setInterval;
    globalThis.clearInterval = fake.opts.clearInterval;
    const step = () => {};
    cancels = [intervalEvery("sweep", 1000, step), intervalEvery("sweep", 250, step, { unref: false })];
  } finally {
    Object.assign(globalThis, real);
  }
  const [unrefed, kept] = [...fake.live.values()];
  assert.deepEqual([unrefed.ms, unrefed.unrefed, kept.ms, kept.unrefed], [1000, true, 250, false]);
  try {
    globalThis.clearInterval = fake.opts.clearInterval;
    cancels[0]();
  } finally {
    Object.assign(globalThis, real);
  }
  assert.deepEqual([...fake.live.values()], [kept]);
  // With the real globals: it ticks, and its cancel stops it.
  let ticks = 0;
  const cancel = intervalEvery("real", 5, () => { ticks += 1; });
  await new Promise((resolve) => setTimeout(resolve, 40));
  cancel();
  const seen = ticks;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(seen > 0, "it ticked");
  assert.equal(ticks, seen, "cancelled");
});
