// The store-socket transport (phase 4 increment 4.6, src/server/http/ws-channel.js):
// createChannelHub's connection ids, liveness stamp, frame dispatch and send
// guard, and attachStoreChannel's per-socket pump and 15-second keepalive (a
// bare interval, or the named every() timer with `every` + `name`, 5.26). Fake
// sockets and a fake interval; no server listens.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { STORE_PING_MS, attachStoreChannel, createChannelHub } from "../../src/server/http/ws-channel.js";

test("hub: ids count up per hub, attach stamps lastSeen, detach forgets", () => {
  let t = 100;
  const hub = createChannelHub({ label: "acme", now: () => t });
  const a = hub.attach({ send() {} });
  const b = hub.attach({ send() {}, extra: 1 });
  assert.deepEqual([a.id, b.id, a.lastSeen, b.extra], ["c1", "c2", 100, 1]);
  assert.equal(hub.connections.size, 2);
  hub.detach(a);
  hub.detach(null);
  assert.deepEqual([...hub.connections.keys()], ["c2"]);
  assert.equal(createChannelHub({ label: "other" }).attach({ send() {} }).id, "c1");
  t = 200;
  hub.handleConnectionMessage(b, "{}");
  assert.equal(b.lastSeen, 200);
});

test("hub: a frame goes to its type's handler; junk, non-objects and inherited names do not", () => {
  const seen = [];
  const hub = createChannelHub({ label: "acme", now: () => 5, onMessage: { hello: (conn, msg) => seen.push([conn.id, msg.n]) } });
  const conn = hub.attach({ send() {} });
  conn.lastSeen = 0;
  hub.handleConnectionMessage(conn, "not json");
  hub.handleConnectionMessage(conn, "42");
  hub.handleConnectionMessage(conn, "null");
  assert.equal(conn.lastSeen, 0, "an unparsed or non-object frame is not liveness");
  for (const type of ["toString", "constructor", "__proto__", "hasOwnProperty", "nope"]) {
    hub.handleConnectionMessage(conn, JSON.stringify({ type }));
  }
  hub.handleConnectionMessage(conn, { type: "hello", n: 2 }); // an object frame (probe harnesses)
  hub.handleConnectionMessage(conn, JSON.stringify({ type: "hello", n: 1 }));
  assert.deepEqual(seen, [["c1", 2], ["c1", 1]]);
  assert.equal(conn.lastSeen, 5);
});

test("hub: safeSend logs a throwing send as '<label> send failed:' and carries on", () => {
  const warned = [];
  const hub = createChannelHub({ label: "workspace", log: { warn: (...args) => warned.push(args) } });
  const conn = hub.attach({ send() { throw new Error("socket gone"); } });
  assert.doesNotThrow(() => hub.safeSend(conn, { type: "x" }));
  assert.deepEqual(warned, [["workspace send failed:", "socket gone"]]);
  assert.doesNotThrow(() => createChannelHub({ label: "quiet", log: {} }).safeSend(conn, {}));
});

function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.pings = 0;
  ws.terminated = false;
  ws.send = (data) => ws.sent.push(data);
  ws.ping = () => {
    ws.pings += 1;
  };
  ws.terminate = () => {
    ws.terminated = true;
  };
  return ws;
}

function fakeStore() {
  const store = { attached: [], messages: [], detached: [] };
  store.attachConnection = (fields) => {
    const conn = { id: `c${store.attached.length + 1}`, ...fields };
    store.attached.push(conn);
    return conn;
  };
  store.handleConnectionMessage = (conn, raw) => store.messages.push([conn.id, raw]);
  store.detachConnection = (conn) => store.detached.push(conn.id);
  return store;
}

test("channel: attach with JSON send (open sockets only), raw send when asked, per-socket options", () => {
  const wss = new EventEmitter();
  wss.clients = new Set();
  const store = fakeStore();
  const timers = [];
  attachStoreChannel(wss, store, {
    raw: true,
    connectionOptions: (ws) => ({ policy: { dnd: ws.dnd } }),
    setInterval: (fn, ms) => timers.push({ fn, ms }) && { unref() {} },
  });
  const ws = fakeWs();
  ws.dnd = "on";
  wss.emit("connection", ws);
  const conn = store.attached[0];
  assert.deepEqual(conn.policy, { dnd: "on" });
  conn.send({ type: "ready", seq: 3 });
  conn.sendRaw('{"type":"snapshot"}');
  ws.readyState = 3;
  conn.send({ type: "late" });
  conn.sendRaw("late");
  assert.deepEqual(ws.sent, ['{"type":"ready","seq":3}', '{"type":"snapshot"}']);
  ws.emit("message", Buffer.from('{"type":"hello"}'));
  ws.emit("close");
  assert.deepEqual(store.messages, [["c1", '{"type":"hello"}']]);
  assert.deepEqual(store.detached, ["c1"]);
  assert.doesNotThrow(() => ws.emit("error", new Error("reset")));
  assert.deepEqual(timers.map((t) => t.ms), [STORE_PING_MS]);
  assert.equal(STORE_PING_MS, 15000);

  const plain = fakeStore();
  const plainWss = new EventEmitter();
  plainWss.clients = new Set();
  attachStoreChannel(plainWss, plain, { setInterval: () => null });
  plainWss.emit("connection", fakeWs());
  assert.deepEqual(Object.keys(plain.attached[0]).sort(), ["id", "send"], "no sendRaw unless raw");
});

test("channel: keepalive pings each tick and terminates a socket that missed a pong", () => {
  const wss = new EventEmitter();
  wss.clients = new Set();
  let tick = null;
  let cleared = null;
  const handle = { unref() {} };
  const channel = attachStoreChannel(wss, fakeStore(), {
    setInterval: (fn) => {
      tick = fn;
      return handle;
    },
    clearInterval: (h) => {
      cleared = h;
    },
  });
  const alive = fakeWs();
  const silent = fakeWs();
  for (const ws of [alive, silent]) {
    wss.clients.add(ws);
    wss.emit("connection", ws);
  }
  tick();
  assert.deepEqual([alive.pings, silent.pings], [1, 1]);
  alive.emit("pong");
  tick();
  assert.equal(alive.terminated, false);
  assert.equal(silent.terminated, true);
  assert.equal(alive.pings, 2);
  silent.terminated = false;
  silent.isAlive = false;
  silent.emit("message", Buffer.from("{}"));
  tick();
  assert.equal(silent.terminated, false, "any inbound frame counts as alive");
  channel.stop();
  assert.equal(cleared, handle);
});

test("channel: with every and name the keepalive is that named timer (5.26), and stop() cancels it", () => {
  const wss = new EventEmitter();
  wss.clients = new Set();
  const registered = [];
  let cancelled = 0;
  const every = (name, ms, fn, options) => {
    registered.push({ name, ms, fn, options });
    return () => {
      cancelled += 1;
    };
  };
  const channel = attachStoreChannel(wss, fakeStore(), {
    every,
    name: "acme.ws-ping",
    setInterval: () => assert.fail("no bare interval beside the named one"),
  });
  assert.deepEqual(registered.map(({ name, ms, options }) => [name, ms, options]), [["acme.ws-ping", STORE_PING_MS, undefined]],
    "the registry's default unref (no options), the same 15 s period");
  const silent = fakeWs();
  wss.clients.add(silent);
  wss.emit("connection", silent);
  registered[0].fn();
  registered[0].fn();
  assert.deepEqual([silent.pings, silent.terminated], [1, true], "the same tick: ping, then terminate a missed pong");
  channel.stop();
  assert.equal(cancelled, 1);

  // A registry that already stopped answers null: stop() is still safe.
  assert.doesNotThrow(() => attachStoreChannel(wss, fakeStore(), { every: () => null, name: "acme.ws-ping" }).stop());

  // every without a name (or a name without every): today's setInterval path.
  for (const options of [{ every }, { name: "acme.ws-ping" }]) {
    const intervals = [];
    let cleared = null;
    const handle = { unrefs: 0, unref() { this.unrefs += 1; } };
    const legacy = attachStoreChannel(wss, fakeStore(), {
      ...options,
      setInterval: (fn, ms) => intervals.push(ms) && handle,
      clearInterval: (h) => {
        cleared = h;
      },
    });
    legacy.stop();
    assert.deepEqual([intervals, handle.unrefs, cleared], [[STORE_PING_MS], 1, handle], JSON.stringify(Object.keys(options)));
  }
  assert.equal(registered.length, 1, "the fallback never reaches every");
});
