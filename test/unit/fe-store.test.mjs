// FE state slices (phase 4 increment 4.30, public/js/core/store.js): the
// read-only live view (a write through it throws, in sloppy code too), set()'s
// field check, and the subscribers' ordering: in subscription order, every
// set notifying, a set made during any delivery queued after the round
// instead of nested (one queue across slices), a runaway subscriber stopped, a
// throw reaching the caller. The workspace probes and smoke are the oracle for
// the slices in the page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlice } from "../../public/js/core/store.js";

test("get() is the same live view; fields read through it and refuse assignment", () => {
  const slice = createSlice("acmeSlice", { count: 1, items: [] });
  const view = slice.get();
  assert.equal(slice.get(), view);
  slice.set({ count: 2 });
  assert.equal(view.count, 2);
  assert.throws(() => {
    view.count = 3;
  }, /acmeSlice\.count: write it with acmeSlice\.set\(\)/);
  assert.throws(() => {
    view.extra = 1;
  }, TypeError);
  assert.equal(view.count, 2);
  view.items.push("nested");
  assert.deepEqual(slice.get().items, ["nested"]);
  assert.deepEqual(Object.keys(view), ["count", "items"]);
  assert.deepEqual(JSON.parse(JSON.stringify(view)), { count: 2, items: ["nested"] });
  assert.deepEqual({ ...view }, { count: 2, items: ["nested"] });
});

test("a write through the view throws in sloppy code too (a probe's page.evaluate)", () => {
  const slice = createSlice("acmeSlice", { focus: "reader" });
  // new Function bodies are sloppy unless they say "use strict".
  const sloppyWrite = new Function("view", 'view.focus = "list"; return view.focus;');
  assert.throws(() => sloppyWrite(slice.get()), /acmeSlice\.focus: write it with acmeSlice\.set\(\)/);
  assert.equal(slice.get().focus, "reader");
});

test("initial values are copied, and set() refuses a field the slice does not have", () => {
  const initial = { count: 1 };
  const slice = createSlice("acmeSlice", initial);
  initial.count = 9;
  assert.equal(slice.get().count, 1);
  assert.throws(() => slice.set({ count: 2, nope: true }), /acmeSlice: no field "nope"/);
  assert.equal(slice.get().count, 1, "a refused patch assigns nothing");
});

test("every set notifies its keys in subscription order, an unchanged value included", () => {
  const slice = createSlice("acmeSlice", { a: 1, b: 2 });
  const calls = [];
  slice.subscribe((keys) => calls.push(["first", keys, slice.get().a]));
  slice.subscribe((keys) => calls.push(["second", keys]));
  slice.set({ a: 5 });
  slice.set({ a: 5, b: 2 });
  slice.set({});
  assert.deepEqual(calls, [
    ["first", ["a"], 5],
    ["second", ["a"]],
    ["first", ["a", "b"], 5],
    ["second", ["a", "b"]],
  ]);
});

test("a set made during delivery runs after the round, never nested", () => {
  const slice = createSlice("acmeSlice", { index: 7, size: 3 });
  const calls = [];
  slice.subscribe((keys) => {
    const view = slice.get();
    calls.push(["clamp", keys, view.index]);
    // A subscriber writing a slice writes only on a real change.
    const clamped = Math.min(view.index, view.size - 1);
    if (clamped !== view.index) slice.set({ index: clamped });
    calls.push(["clamp done", keys]);
  });
  slice.subscribe((keys) => calls.push(["later", keys, slice.get().index]));
  slice.set({ size: 2 });
  assert.deepEqual(calls, [
    ["clamp", ["size"], 7],
    ["clamp done", ["size"]],
    ["later", ["size"], 1],
    ["clamp", ["index"], 1],
    ["clamp done", ["index"]],
    ["later", ["index"], 1],
  ]);
});

test("one queue serves every slice: a render subscribed to two slices never re-enters itself", () => {
  const focus = createSlice("focusSlice", { focus: "reader" });
  const list = createSlice("listSlice", { index: 4, size: 2 });
  const calls = [];
  let depth = 0;
  const render = (keys) => {
    depth += 1;
    calls.push(["render", keys, depth]);
    const clamped = Math.min(list.get().index, list.get().size - 1);
    if (clamped !== list.get().index) list.set({ index: clamped });
    depth -= 1;
  };
  focus.subscribe(render);
  list.subscribe(render);
  focus.set({ focus: "list" });
  assert.deepEqual(calls, [
    ["render", ["focus"], 1],
    ["render", ["index"], 1],
  ]);
});

test("unsubscribe stops the next rounds; a round runs over the subscribers it started with", () => {
  const slice = createSlice("acmeSlice", { a: 0 });
  const calls = [];
  let offSecond = null;
  const offFirst = slice.subscribe(() => {
    calls.push("first");
    offSecond?.();
  });
  offSecond = slice.subscribe(() => calls.push("second"));
  slice.set({ a: 1 });
  assert.deepEqual(calls, ["first", "second"]);
  slice.set({ a: 2 });
  assert.deepEqual(calls, ["first", "second", "first"]);
  offFirst();
  slice.set({ a: 3 });
  assert.deepEqual(calls, ["first", "second", "first"]);
});

test("a subscriber that keeps setting is stopped, and a throw reaches the caller and clears the queue", () => {
  const slice = createSlice("acmeSlice", { n: 0 });
  const off = slice.subscribe(() => slice.set({ n: slice.get().n + 1 }));
  assert.throws(() => slice.set({ n: 0 }), /state slices: a subscriber keeps setting them/);
  off();
  const calls = [];
  slice.subscribe(() => calls.push("ok"));
  slice.set({ n: 0 });
  assert.deepEqual(calls, ["ok"], "delivery recovers after the runaway was stopped");

  const failing = createSlice("acmeSlice", { n: 0 });
  const seen = [];
  failing.subscribe((keys) => {
    seen.push(keys);
    failing.set({ n: 2 });
    throw new Error("render failed");
  });
  assert.throws(() => failing.set({ n: 1 }), /render failed/);
  assert.equal(failing.get().n, 2, "the queued write still assigned its value");
  assert.deepEqual(seen, [["n"]], "the queued round was dropped with the throw");
  assert.throws(() => failing.set({ n: 3 }), /render failed/, "the next set delivers again");
});
