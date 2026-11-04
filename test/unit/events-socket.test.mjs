// The events socket (phase 5 increment 5.18, src/server/http/events-socket.js):
// stableJson's key-order independence, diffInventory's per-id diff, and
// createEventsSocket's protocol over fake connections and a manual every():
// ready, subscribe (unknown topics), full frame then seq-ordered deltas,
// nothing on an unchanged tick, the timer only while a subscriber is visible,
// a hidden socket served nothing and resynced on return, ping, a failing read,
// and stop; and (5.19) the push topics: offer's name rules, ready's list, the
// full marker on every subscribe, seq +1 per publish (subscribed or not), a
// hidden socket still served, an unsubscribed one never, withdraw, a payload
// that does not serialize, and the publisher handed to the plugin host. No
// server listens.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EVENTS_TOPICS, createEventsSocket, diffInventory, stableJson } from "../../src/server/http/events-socket.js";

const TICK = "events terminals";

test("stableJson: key order never counts; array order, values and dropped undefined do", () => {
  assert.equal(stableJson({ b: 1, a: { d: [2, { y: 1, x: 0 }], c: null } }), '{"a":{"c":null,"d":[2,{"x":0,"y":1}]},"b":1}');
  assert.equal(stableJson({ a: 1, b: 2 }), stableJson({ b: 2, a: 1 }));
  assert.notEqual(stableJson([1, 2]), stableJson([2, 1]));
  assert.equal(stableJson({ a: undefined, b: 1 }), '{"b":1}', "undefined members drop, as JSON.stringify sends them");
  assert.equal(stableJson({ a: "x" }), JSON.stringify({ a: "x" }));
});

test("diffInventory: new and differing ids are changed, reordered keys are not, gone ids removed", () => {
  const first = diffInventory(new Map(), [{ id: "t1", n: 1 }, { id: "t2", n: 2 }, { n: 9 }, { id: "t1", n: 7 }]);
  assert.deepEqual(first.changed.map((s) => s.id), ["t1", "t2"], "no-id and repeated entries skipped");
  assert.deepEqual(first.removed, []);
  const same = diffInventory(first.next, [{ n: 1, id: "t1" }, { id: "t2", n: 2 }]);
  assert.deepEqual([same.changed, same.removed], [[], []], "key order alone is no change");
  const moved = diffInventory(same.next, [{ id: "t2", n: 3 }, { id: "t3", n: 0 }]);
  assert.deepEqual(moved.changed, [{ id: "t2", n: 3 }, { id: "t3", n: 0 }]);
  assert.deepEqual(moved.removed, ["t1"]);
  assert.deepEqual([...moved.next.keys()], ["t2", "t3"]);
  assert.deepEqual(diffInventory(moved.next, null).removed, ["t2", "t3"]);
});

// A socket over a mutable inventory, a manual every() and recording connections.
function harness({ summaries } = {}) {
  const inventory = { list: [{ id: "t1", activity: { state: "idle" } }] };
  const timers = new Map();
  const every = (name, ms, fn) => {
    assert.ok(!timers.has(name), `${name} registered twice`);
    assert.equal(ms, 1000);
    timers.set(name, fn);
    return () => timers.delete(name);
  };
  const warned = [];
  const events = createEventsSocket({
    bootId: "boot-1",
    terminalSummaries: summaries || (() => inventory.list.map((t) => ({ ...t }))),
    every,
    log: { warn: (...args) => warned.push(args.join(" ")) },
  });
  const connect = () => {
    const frames = [];
    const conn = events.attachConnection({ send: (frame) => frames.push(frame), sendRaw: (text) => frames.push(JSON.parse(text)) });
    const say = (msg) => events.handleConnectionMessage(conn, JSON.stringify(msg));
    const take = () => frames.splice(0);
    return { conn, frames, say, take };
  };
  const tick = () => timers.get(TICK)?.();
  return { events, inventory, timers, connect, tick, warned };
}

test("ready on connect; subscribe answers known and unknown topics, then a full frame", () => {
  const h = harness();
  const a = h.connect();
  assert.deepEqual(a.take(), [{ type: "ready", bootId: "boot-1", topics: [...EVENTS_TOPICS] }]);
  a.say({ type: "subscribe", topics: ["terminals", "nope", 3, "nope"] });
  const [subscribed, full, ...rest] = a.take();
  assert.deepEqual(subscribed, { type: "subscribed", topics: ["terminals"], unknown: ["nope"] });
  assert.deepEqual(full, { type: "terminals", seq: 1, full: true, terminals: [{ id: "t1", activity: { state: "idle" } }] });
  assert.deepEqual(rest, []);
  a.say({ type: "subscribe", topics: ["nope"] });
  assert.deepEqual(a.take(), [{ type: "subscribed", topics: ["terminals"], unknown: ["nope"] }], "no full frame without naming terminals");
});

test("deltas: nothing when nothing changed, seq +1 per change, changed and removed", () => {
  const h = harness();
  const a = h.connect();
  a.say({ type: "subscribe", topics: ["terminals"] });
  const full = a.take().at(-1);
  h.tick();
  h.tick();
  assert.deepEqual(a.take(), [], "an unchanged inventory sends nothing");
  h.inventory.list = [{ activity: { state: "idle" }, id: "t1" }];
  h.tick();
  assert.deepEqual(a.take(), [], "reordered keys are no change");
  h.inventory.list = [{ id: "t1", activity: { state: "running" } }, { id: "t2", activity: { state: "idle" } }];
  h.tick();
  assert.deepEqual(a.take(), [{
    type: "terminals", seq: full.seq + 1, changed: [{ id: "t1", activity: { state: "running" } }, { id: "t2", activity: { state: "idle" } }], removed: [],
  }]);
  h.inventory.list = [{ id: "t2", activity: { state: "idle" } }];
  h.tick();
  assert.deepEqual(a.take(), [{ type: "terminals", seq: full.seq + 2, changed: [], removed: ["t1"] }]);
  a.say({ type: "subscribe", topics: ["terminals"] });
  assert.deepEqual(a.take().at(-1), { type: "terminals", seq: full.seq + 2, full: true, terminals: [{ id: "t2", activity: { state: "idle" } }] },
    "subscribing again is the resync: a full frame at the current seq");
});

test("the tick exists only while a subscriber is visible; hidden gets nothing, visible resyncs", () => {
  const h = harness();
  const a = h.connect();
  assert.equal(h.timers.size, 0, "no subscriber: no timer");
  a.say({ type: "subscribe", topics: ["terminals"] });
  assert.ok(h.timers.has(TICK));
  a.take();
  a.say({ type: "visibility", hidden: true });
  assert.equal(h.timers.size, 0, "the only subscriber hidden: the timer is cancelled");
  h.inventory.list = [{ id: "t1", activity: { state: "running" } }];
  assert.deepEqual(a.take(), []);
  a.say({ type: "visibility", hidden: true });
  a.say({ type: "visibility", hidden: "yes" });
  assert.equal(h.timers.size, 0);
  a.say({ type: "visibility", hidden: false });
  assert.ok(h.timers.has(TICK));
  assert.deepEqual(a.take(), [{ type: "terminals", seq: 2, full: true, terminals: [{ id: "t1", activity: { state: "running" } }] }]);
  a.say({ type: "visibility", hidden: false });
  assert.deepEqual(a.take(), [], "visible again while visible is no change");
  h.events.detachConnection(a.conn);
  assert.equal(h.timers.size, 0, "the last subscriber gone: no timer");
});

test("a socket hidden before subscribing gets no full frame until it turns visible", () => {
  const h = harness();
  const a = h.connect();
  a.take();
  a.say({ type: "visibility", hidden: true });
  a.say({ type: "subscribe", topics: ["terminals"] });
  assert.deepEqual(a.take().map((f) => f.type), ["subscribed"]);
  assert.equal(h.timers.size, 0);
  a.say({ type: "visibility", hidden: false });
  assert.deepEqual(a.take().map((f) => [f.type, f.full]), [["terminals", true]]);
});

test("two sockets: one going hidden leaves the other's stream as it was", () => {
  const h = harness();
  const a = h.connect();
  const b = h.connect();
  a.say({ type: "subscribe", topics: ["terminals"] });
  b.say({ type: "subscribe", topics: ["terminals"] });
  a.take();
  b.take();
  a.say({ type: "visibility", hidden: true });
  assert.ok(h.timers.has(TICK), "b still visible: the timer stays");
  assert.deepEqual(b.take(), [], "b gets no frame from a's change");
  h.inventory.list = [...h.inventory.list, { id: "t2", activity: { state: "idle" } }];
  h.tick();
  assert.deepEqual(a.take(), []);
  assert.deepEqual(b.take(), [{ type: "terminals", seq: 2, changed: [{ id: "t2", activity: { state: "idle" } }], removed: [] }]);
  h.inventory.list = [{ id: "t2", activity: { state: "idle" } }];
  a.say({ type: "visibility", hidden: false });
  assert.deepEqual(b.take(), [{ type: "terminals", seq: 3, changed: [], removed: ["t1"] }], "the turn-visible diff reaches b as a delta");
  assert.deepEqual(a.take(), [{ type: "terminals", seq: 3, full: true, terminals: [{ id: "t2", activity: { state: "idle" } }] }]);
});

test("ping -> pong; junk, unknown types and inherited names are ignored", () => {
  const h = harness();
  const a = h.connect();
  a.take();
  a.say({ type: "ping" });
  assert.deepEqual(a.take(), [{ type: "pong" }]);
  for (const raw of ["not json", "42", "null", "[]", JSON.stringify({ type: "toString" }), JSON.stringify({ type: "hello" })]) {
    h.events.handleConnectionMessage(a.conn, raw);
  }
  assert.deepEqual(a.take(), []);
  h.events.handleConnectionMessage(a.conn, { type: "ping" });
  assert.deepEqual(a.take(), [{ type: "pong" }], "an object frame works too");
});

test("a failing summaries read sends nothing, logs once, and the next good tick sends the full frame", () => {
  let fail = true;
  const h = harness({ summaries: () => {
    if (fail) throw new Error("registry busy");
    return [{ id: "t9" }];
  } });
  const a = h.connect();
  a.take();
  assert.doesNotThrow(() => a.say({ type: "subscribe", topics: ["terminals"] }));
  assert.deepEqual(a.take().map((f) => f.type), ["subscribed"]);
  h.tick();
  assert.equal(h.warned.length, 1);
  fail = false;
  h.tick();
  assert.deepEqual(a.take(), [{ type: "terminals", seq: 1, full: true, terminals: [{ id: "t9" }] }]);
});

test("stop: the timer goes, every socket gets shutdown with the boot id, nothing after", () => {
  const h = harness();
  const a = h.connect();
  a.say({ type: "subscribe", topics: ["terminals"] });
  a.take();
  h.events.stop();
  assert.equal(h.timers.size, 0);
  assert.deepEqual(a.take(), [{ type: "shutdown", bootId: "boot-1" }]);
  a.say({ type: "ping" });
  a.say({ type: "subscribe", topics: ["terminals"] });
  assert.deepEqual(a.take(), []);
  assert.deepEqual(h.events.stats(), { connections: 0, terminalsSubscribers: 0, ticking: false, seq: { terminals: 1 }, subscribers: {} });
});

test("a connection without sendRaw gets frame objects", () => {
  const frames = [];
  const events = createEventsSocket({ bootId: "b", terminalSummaries: () => [], every: () => () => {} });
  events.attachConnection({ send: (frame) => frames.push(frame) });
  assert.deepEqual(frames, [{ type: "ready", bootId: "b", topics: ["terminals"] }]);
  assert.throws(() => createEventsSocket({ every: () => null }), /terminalSummaries/);
  assert.throws(() => createEventsSocket({ terminalSummaries: () => [] }), /every/);
});

// --- push topics (5.19) ---------------------------------------------------------

test("offerTopic: a lowercase id not taken; ready lists terminals, then each push topic in offer order", () => {
  const h = harness();
  const { publisher } = h.events;
  assert.ok(Object.isFrozen(publisher));
  assert.deepEqual(Object.keys(publisher), ["offer", "withdraw", "publish"]);
  assert.equal(publisher.offer("requests"), true);
  assert.equal(publisher.offer("slack"), true);
  assert.equal(publisher.offer("ticket-worktrees"), true, "a dashed id is fine");
  for (const name of ["terminals", "requests", "ready", "subscribed", "pong", "shutdown", "ping", "subscribe", "visibility",
    "Slack", "", "-x", "x-", "a b", "toString", 7, null]) {
    assert.equal(publisher.offer(name), false, `${String(name)} refused`);
  }
  const a = h.connect();
  assert.deepEqual(a.take(), [{ type: "ready", bootId: "boot-1", topics: ["terminals", "requests", "slack", "ticket-worktrees"] }]);
});

test("a push topic: a full marker on each subscribe, seq +1 per publish, the payload as given", () => {
  const h = harness();
  h.events.offerTopic("requests");
  h.events.offerTopic("slack");
  assert.equal(h.events.publish("requests", { requestId: "req_early" }), true, "a publish with nobody subscribed still counts");
  const a = h.connect();
  a.take();
  a.say({ type: "subscribe", topics: ["requests", "slack", "requests", "nope"] });
  assert.deepEqual(a.take(), [
    { type: "subscribed", topics: ["requests", "slack"], unknown: ["nope"] },
    { type: "requests", seq: 1, full: true },
    { type: "slack", seq: 0, full: true },
  ], "one marker per named push topic, at its seq, no data; no terminals frame");
  assert.equal(h.timers.size, 0, "push topics start no tick");
  assert.equal(h.events.publish("requests", { requestId: "req_a1" }), true);
  const slackData = { changedAt: "2026-10-31T09:00:00.000Z", conversations: ["C0FIXTURE1"] };
  assert.equal(h.events.publish("slack", slackData), true);
  assert.deepEqual(a.take(), [
    { type: "requests", seq: 2, payload: { requestId: "req_a1" } },
    { type: "slack", seq: 1, payload: slackData },
  ]);
  a.say({ type: "subscribe", topics: ["requests"] });
  assert.deepEqual(a.take(), [
    { type: "subscribed", topics: ["requests", "slack"], unknown: [] },
    { type: "requests", seq: 2, full: true },
  ], "subscribing again is the resync: a marker at the current seq");
  assert.equal(h.events.publish("requests", { requestId: "req_a2" }), true);
  assert.deepEqual(a.take(), [{ type: "requests", seq: 3, payload: { requestId: "req_a2" } }]);
});

test("a push topic ignores visibility: a hidden socket still gets frames, a turn visible sends no marker", () => {
  const h = harness();
  h.events.offerTopic("requests");
  const hidden = h.connect();
  hidden.take();
  hidden.say({ type: "visibility", hidden: true });
  hidden.say({ type: "subscribe", topics: ["requests"] });
  assert.deepEqual(hidden.take().map((f) => [f.type, f.full ?? false]), [["subscribed", false], ["requests", true]],
    "a hidden socket's subscribe still answers the marker");
  h.events.publish("requests", { requestId: "req_h1" });
  assert.deepEqual(hidden.take(), [{ type: "requests", seq: 1, payload: { requestId: "req_h1" } }]);
  hidden.say({ type: "visibility", hidden: false });
  hidden.say({ type: "visibility", hidden: true });
  assert.deepEqual(hidden.take(), [], "no push frame on a visibility change");
});

test("only subscribers get a push topic's frames; terminals-only and other-topic sockets get none", () => {
  const h = harness();
  h.events.offerTopic("requests");
  h.events.offerTopic("slack");
  const term = h.connect();
  const slackOnly = h.connect();
  const none = h.connect();
  term.say({ type: "subscribe", topics: ["terminals"] });
  slackOnly.say({ type: "subscribe", topics: ["slack"] });
  for (const c of [term, slackOnly, none]) c.take();
  h.events.publish("requests", { requestId: "req_x" });
  assert.deepEqual([term.take(), slackOnly.take(), none.take()], [[], [], []]);
  assert.deepEqual(h.events.stats().subscribers, { requests: 0, slack: 1 });
  assert.deepEqual(h.events.stats().seq, { terminals: 1, requests: 1, slack: 0 });
});

test("publish refuses an unoffered topic and a payload that does not serialize (seq unchanged)", () => {
  const h = harness();
  h.events.offerTopic("requests");
  const a = h.connect();
  a.say({ type: "subscribe", topics: ["requests"] });
  a.take();
  assert.equal(h.events.publish("nope", {}), false);
  assert.equal(h.events.publish("terminals", {}), false, "the core topic is not a push topic");
  const loop = {};
  loop.self = loop;
  assert.equal(h.events.publish("requests", loop), false);
  assert.equal(h.events.publish("requests", { n: 1n }), false);
  assert.equal(h.warned.length, 2);
  assert.deepEqual(a.take(), []);
  assert.equal(h.events.stats().seq.requests, 0);
  assert.equal(h.events.publish("requests", { requestId: "req_ok" }), true);
  assert.deepEqual(a.take(), [{ type: "requests", seq: 1, payload: { requestId: "req_ok" } }]);
});

test("withdraw: no longer offered, out of every socket's list, publishes dropped", () => {
  const h = harness();
  h.events.offerTopic("requests");
  const a = h.connect();
  a.say({ type: "subscribe", topics: ["requests", "terminals"] });
  a.take();
  assert.equal(h.events.withdrawTopic("requests"), true);
  assert.equal(h.events.withdrawTopic("requests"), false);
  assert.equal(h.events.publish("requests", { requestId: "req_gone" }), false);
  assert.deepEqual(a.take(), []);
  a.say({ type: "subscribe", topics: ["requests"] });
  assert.deepEqual(a.take(), [{ type: "subscribed", topics: ["terminals"], unknown: ["requests"] }]);
  assert.deepEqual(h.connect().take()[0].topics, ["terminals"]);
  assert.deepEqual(h.events.stats().subscribers, {});
});

test("after stop: no offer, no publish", () => {
  const h = harness();
  h.events.offerTopic("requests");
  const a = h.connect();
  a.say({ type: "subscribe", topics: ["requests"] });
  a.take();
  h.events.stop();
  assert.deepEqual(a.take(), [{ type: "shutdown", bootId: "boot-1" }]);
  assert.equal(h.events.publish("requests", { requestId: "req_late" }), false);
  assert.equal(h.events.offerTopic("slack"), false);
  assert.deepEqual(a.take(), []);
});
