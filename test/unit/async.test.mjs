// mapLimit (phase 4 increment 4.8): the one bounded-concurrency map that
// replaced the pr-reviews, Slack Wake and Slack notification copies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mapLimit } from "../../src/server/core/async.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
// The gated tests hold calls open until released, so a regression that starts
// an extra item would leave `await done` pending forever: node --test does not
// fail a test whose promise never settles (the event loop just drains). Each
// gated test asserts the starts BEFORE awaiting, releases every gate on the way
// out, and carries a timeout so a stray start fails by name instead of hanging.
const GATED = { timeout: 5000 };

// A fn whose calls stay in flight until released, recording starts and the peak.
function gated() {
  const pending = new Map();
  const started = [];
  let inFlight = 0;
  let peak = 0;
  const fn = (item, index) => {
    started.push([item, index]);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return new Promise((resolve, reject) => {
      pending.set(item, {
        resolve: (value) => { inFlight -= 1; resolve(value); },
        reject: (error) => { inFlight -= 1; reject(error); },
      });
    });
  };
  // Settle every call still held open (a stray start included), so nothing
  // keeps the test waiting once it has failed.
  const releaseAll = () => { for (const gate of pending.values()) gate.resolve("released"); };
  return { fn, started, pending, peak: () => peak, releaseAll };
}

test("results come back in input order whatever order the calls finish in", async () => {
  const delays = [30, 5, 20, 1, 10];
  const out = await mapLimit(delays, 2, (ms, index) =>
    new Promise((resolve) => setTimeout(() => resolve(`${index}:${ms}`), ms)));
  assert.deepEqual(out, ["0:30", "1:5", "2:20", "3:1", "4:10"]);
});

test("fn gets (item, index), and items start in input order", async () => {
  const seen = [];
  const out = await mapLimit(["a", "b", "c"], 2, async (item, index) => {
    seen.push([item, index]);
    return item.toUpperCase();
  });
  assert.deepEqual(seen, [["a", 0], ["b", 1], ["c", 2]]);
  assert.deepEqual(out, ["A", "B", "C"]);
});

test("at most `limit` calls are in flight; a finished call frees a slot", GATED, async (t) => {
  const g = gated();
  t.after(g.releaseAll);
  const done = mapLimit([1, 2, 3, 4, 5], 2, g.fn);
  await tick();
  assert.deepEqual(g.started.map(([item]) => item), [1, 2]);
  g.pending.get(2).resolve("two");
  await tick();
  assert.deepEqual(g.started.map(([item]) => item), [1, 2, 3]);
  for (const item of [1, 3, 4, 5]) {
    await tick();
    g.pending.get(item).resolve(item);
  }
  assert.deepEqual(await done, [1, "two", 3, 4, 5]);
  assert.equal(g.peak(), 2);
});

test("the first rejection rejects the call; the other workers keep draining", GATED, async (t) => {
  const g = gated();
  t.after(g.releaseAll);
  const done = mapLimit([1, 2, 3, 4], 2, g.fn);
  await tick();
  assert.deepEqual(g.started.map(([item]) => item), [1, 2]);
  const boom = new Error("boom");
  g.pending.get(1).reject(boom);
  // Settled by the one rejection alone: item 2 is still held open, so a copy
  // that waits for every call (allSettled) stays pending here.
  const outcome = await Promise.race([
    done.then(() => "resolved", (error) => error),
    tick().then(() => "pending"),
  ]);
  assert.equal(outcome, boom, "the first rejection rejects at once");
  // Worker 2 is still running item 2; once it settles it takes the next item
  // (as every old copy did: Promise.all does not stop its siblings).
  g.pending.get(2).resolve(2);
  await tick();
  assert.deepEqual(g.started.map(([item]) => item), [1, 2, 3]);
  g.pending.get(3).reject(new Error("later"));
  await tick();
  // The failed call's own worker stopped; the surviving one goes on.
  assert.deepEqual(g.started.map(([item]) => item), [1, 2, 3]);
});

test("a synchronous throw from fn rejects like a rejection", async () => {
  await assert.rejects(mapLimit([1], 1, () => { throw new Error("sync"); }), /sync/);
});

test("an aborted signal stops new starts; in-flight calls finish; skipped results stay undefined", GATED, async (t) => {
  const controller = new AbortController();
  const g = gated();
  t.after(g.releaseAll);
  const done = mapLimit([1, 2, 3, 4, 5], 2, g.fn, { signal: controller.signal });
  await tick();
  controller.abort();
  g.pending.get(1).resolve("one");
  g.pending.get(2).resolve("two");
  await tick();
  assert.deepEqual(g.started.map(([item]) => item), [1, 2], "nothing starts after the abort");
  const out = await done;
  assert.equal(out.length, 5);
  assert.deepEqual(out.slice(0, 2), ["one", "two"]);
  for (const index of [2, 3, 4]) assert.ok(!(index in out) || out[index] === undefined);
});

test("a signal already aborted starts nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const out = await mapLimit([1, 2, 3], 3, () => { calls += 1; }, { signal: controller.signal });
  assert.equal(calls, 0);
  assert.equal(out.length, 3);
});

test("empty input resolves to [] without calling fn", async () => {
  let calls = 0;
  assert.deepEqual(await mapLimit([], 4, () => { calls += 1; }), []);
  assert.equal(calls, 0);
});

test("limit edge cases: above length, 0, negative, NaN, undefined", GATED, async (t) => {
  const g = gated();
  t.after(g.releaseAll);
  const done = mapLimit([1, 2, 3], 10, g.fn);
  await tick();
  assert.equal(g.started.length, 3, "a limit above length runs one call per item");
  for (const item of [1, 2, 3]) g.pending.get(item).resolve(item * 10);
  assert.deepEqual(await done, [10, 20, 30]);

  for (const limit of [0, -1, Number.NaN, undefined]) {
    let calls = 0;
    const out = await mapLimit([1, 2], limit, () => { calls += 1; });
    assert.equal(calls, 0, `limit ${limit} runs nothing (as the old copies did)`);
    assert.equal(out.length, 2);
    assert.deepEqual(Object.keys(out), [], "the results are holes");
  }
});

test("callers that ignore the results still work (pr-review-service's use)", async () => {
  const seen = [];
  await mapLimit(["x", "y"], 1, async (key) => { seen.push(key); });
  assert.deepEqual(seen, ["x", "y"]);
});

test("limit is coerced as Math.min does: a numeric string or true counts as its number", GATED, async (t) => {
  for (const [limit, width] of [["2", 2], [true, 1]]) {
    const g = gated();
    t.after(g.releaseAll);
    const done = mapLimit([1, 2, 3], limit, g.fn);
    await tick();
    assert.equal(g.started.length, width, `limit ${JSON.stringify(limit)} runs ${width} at a time`);
    g.releaseAll();
    await tick();
    g.releaseAll();
    await tick();
    g.releaseAll();
    assert.deepEqual(await done, ["released", "released", "released"]);
  }
  for (const limit of [null, "x"]) {
    let calls = 0;
    await mapLimit([1, 2], limit, () => { calls += 1; });
    assert.equal(calls, 0, `limit ${JSON.stringify(limit)} runs nothing`);
  }
});
