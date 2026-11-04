// The shared FE terminal socket client (phase 4 increment 4.35,
// public/js/core/terminal-socket.js) over a fake WebSocket and node's mock
// timers: the URL, inbound dispatch (ready notes its boot id first; unknown,
// inherited and malformed frames are dropped), the output-ack cadence (one
// credit per parsed frame, its UTF-16 length, never from a superseded or
// disposed socket), the replay gate, send, and the reconnect backoff and its
// hooks. The browser probes (probe-terminal-output-browser, the Reviews
// browser probes, probe-restart-seamless-browser) are the oracle for the views.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static made = [];
  constructor(url) {
    super();
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    FakeWebSocket.made.push(this);
  }
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  receive(message) {
    const data = typeof message === "string" ? message : JSON.stringify(message);
    this.dispatchEvent(Object.assign(new Event("message"), { data }));
  }
  send(raw) {
    this.sent.push(JSON.parse(raw));
  }
  close(code = 1006) {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code, reason: "" }));
  }
}

globalThis.WebSocket = FakeWebSocket;
globalThis.window = { location: { protocol: "http:", host: "127.0.0.1:3999" } };
const { createTerminalSocket, terminalSocketUrl } = await import("../../public/js/core/terminal-socket.js");

// Every client a test made is disposed after it, so a failed assertion never
// leaves a real backoff timer reconnecting forever (the run would hang).
const live = [];
afterEach(() => {
  for (const conn of live.splice(0)) conn.dispose();
});

const acks = (ws) => ws.sent.filter((frame) => frame.type === "output-ack").map((frame) => frame.chars);

// A client whose xterm writes are held until the test parses them.
function harness(overrides = {}) {
  FakeWebSocket.made = [];
  const calls = [];
  const writes = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  const conn = createTerminalSocket({
    terminalId: "term one",
    write: (data, done) => writes.push({ data, done }),
    backoff: (attempts) => 100 * attempts,
    restart: { key: `unit:${Math.random()}`, priority: 0 },
    onSocket: record("socket"),
    onOpen: record("open"),
    onOutput: (frame) => calls.push(["output", frame.isReplay, frame.replayDone]),
    onReplayParsed: record("replay-parsed"),
    onParsed: (frame) => calls.push(["parsed", frame.isReplay]),
    onReady: record("ready"),
    onGeometry: record("geometry"),
    onTerminal: record("terminal"),
    onState: record("state"),
    onNotice: record("notice"),
    onExit: record("exit"),
    onHostBlocked: record("host-blocked"),
    onInputRefused: record("input-refused"),
    onClose: (event, info) => calls.push(["close", event.code, info]),
    ...overrides,
  });
  live.push(conn);
  return { conn, calls, writes, sockets: FakeWebSocket.made };
}

test("the URL asks for parser acknowledgements and encodes the id", () => {
  assert.equal(terminalSocketUrl("term one"), "ws://127.0.0.1:3999/api/terminals/term%20one/socket?outputAck=1");
  const { conn, sockets } = harness();
  conn.connect();
  assert.equal(sockets[0].url, "ws://127.0.0.1:3999/api/terminals/term%20one/socket?outputAck=1");
  conn.dispose();
});

test("inbound frames reach their handler with the socket; anything else is dropped", () => {
  const { conn, calls, sockets } = harness();
  conn.connect();
  const ws = sockets[0];
  ws.open();
  calls.length = 0;
  const frames = [
    { type: "ready", bootId: "boot-unit-1", control: true },
    { type: "geometry", cols: 80, rows: 24 },
    { type: "terminal", terminal: { id: "term one" } },
    { type: "state", activity: { state: "idle" } },
    { type: "notice", code: "read-only" },
    { type: "exit", exitCode: 0 },
    { type: "host-blocked", daemonVersion: 99, supported: [1, 1] },
    { type: "input-refused", reason: "host-blocked" },
  ];
  for (const frame of frames) ws.receive(frame);
  assert.deepEqual(calls, frames.map((frame) => [frame.type, frame, ws]));
  calls.length = 0;
  for (const junk of [{ type: "constructor" }, { type: "__proto__" }, { type: "toString" }, { type: "pong" }, { type: "data", data: 7 }, "{not json"]) {
    ws.receive(junk);
  }
  assert.deepEqual(calls, []);
  conn.dispose();
});

test("each parsed frame returns its UTF-16 length once, only after xterm parsed it", () => {
  const { conn, writes, sockets } = harness();
  conn.connect();
  const ws = sockets[0];
  ws.open();
  ws.receive({ type: "data", data: "héllo 😀" });
  assert.deepEqual(acks(ws), [], "received is not parsed");
  writes[0].done();
  writes[0].done(); // a resize flush revisits a completed callback
  assert.deepEqual(acks(ws), ["héllo 😀".length]);
  assert.equal("héllo 😀".length, 8);
  ws.receive({ type: "data", data: "" });
  writes[1].done();
  assert.deepEqual(acks(ws), [8], "an empty frame carries no credit");
  conn.dispose();
});

test("the replay: its chunks are replay frames until the last, whose parse alone fires onReplayParsed", () => {
  const { conn, calls, writes, sockets } = harness();
  conn.connect();
  const ws = sockets[0];
  ws.open();
  calls.length = 0;
  ws.receive({ type: "data", data: "head", more: true });
  ws.receive({ type: "data", data: "tail" });
  ws.receive({ type: "data", data: "live" });
  assert.deepEqual(calls, [["output", true, false], ["output", true, true], ["output", false, false]]);
  calls.length = 0;
  writes[0].done();
  writes[1].done();
  writes[2].done();
  // The replay-parsed hook runs before its frame's ack, onParsed after it.
  assert.deepEqual(calls, [["parsed", true], ["replay-parsed", ws], ["parsed", true], ["parsed", false]]);
  assert.deepEqual(acks(ws), [4, 4, 4]);
  conn.dispose();
});

test("a superseded or disposed socket's late parse neither acknowledges nor lifts the new replay", () => {
  const { conn, calls, writes, sockets } = harness();
  conn.connect();
  const first = sockets[0];
  first.open();
  first.receive({ type: "data", data: "OLD-FINAL" });
  conn.connect(); // closes `first`, a new socket replays from scratch
  const second = sockets[1];
  second.open();
  second.receive({ type: "data", data: "NEW", more: true });
  calls.length = 0;
  writes[0].done();
  assert.deepEqual([acks(first), acks(second), calls], [[], [], []]);
  second.receive({ type: "ready" });
  first.receive({ type: "data", data: "STALE" });
  assert.equal(writes.length, 2, "a superseded socket writes nothing more");
  // The new socket replays from scratch: its own final chunk lifts its gate.
  second.receive({ type: "data", data: "NEW-END" });
  second.receive({ type: "data", data: "LIVE" });
  writes[1].done();
  writes[2].done();
  assert.deepEqual(calls.filter(([name]) => name === "output"), [["output", true, true], ["output", false, false]]);
  assert.deepEqual(calls.filter(([name]) => name === "replay-parsed"), [["replay-parsed", second]]);
  assert.deepEqual(acks(second), [3, 7]);
  calls.length = 0;
  conn.dispose();
  writes[3].done();
  assert.deepEqual([acks(second), calls], [[3, 7], []], "a disposed socket's late parse does nothing");
});

test("an ack is never sent on a socket that is no longer open", () => {
  const { conn, writes, sockets } = harness();
  conn.connect();
  const ws = sockets[0];
  ws.open();
  ws.receive({ type: "data", data: "x" });
  ws.readyState = FakeWebSocket.CLOSING;
  writes[0].done();
  assert.deepEqual(acks(ws), []);
  conn.dispose();
});

test("send: true only on an open socket", () => {
  const { conn, sockets } = harness();
  assert.equal(conn.send({ type: "input", data: "a" }), false, "before connect");
  conn.connect();
  assert.equal(conn.send({ type: "input", data: "a" }), false, "connecting");
  sockets[0].open();
  assert.equal(conn.send({ type: "input", data: "b" }), true);
  assert.deepEqual(sockets[0].sent, [{ type: "input", data: "b" }]);
  assert.equal(conn.socket, sockets[0]);
  conn.dispose();
  assert.equal(conn.send({ type: "input", data: "c" }), false, "disposed");
  assert.equal(conn.socket, null);
});

test("reconnect: the caller's backoff per attempt, reset on open, and onClose sees whether it opened", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { conn, calls, sockets } = harness();
  conn.connect();
  sockets[0].close();
  assert.deepEqual(calls.filter(([name]) => name === "close"), [["close", 1006, { announced: false, opened: false }]]);
  t.mock.timers.tick(99);
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  assert.equal(sockets.length, 2, "first retry after backoff(1)");
  sockets[1].close();
  t.mock.timers.tick(199);
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sockets.length, 3, "second retry after backoff(2)");
  sockets[2].open();
  sockets[2].close();
  assert.deepEqual(calls.filter(([name]) => name === "close").at(-1), ["close", 1006, { announced: false, opened: true }]);
  t.mock.timers.tick(100);
  assert.equal(sockets.length, 4, "an open reset the attempts");
  sockets[3].close();
  assert.deepEqual(calls.filter(([name]) => name === "close").at(-1), ["close", 1006, { announced: false, opened: false }], "opened is per socket");
  conn.dispose();
  t.mock.timers.tick(10_000);
  assert.equal(sockets.length, 4, "disposed: no reconnect");
});

test("reconnect hooks: onClose false stops it, beforeReconnect answers synchronously, resetOnOpen false keeps counting", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stopped = harness({ onClose: () => false });
  stopped.conn.connect();
  stopped.sockets[0].close();
  t.mock.timers.tick(10_000);
  assert.equal(stopped.sockets.length, 1);

  let answer = false;
  const asked = [];
  const gated = harness({
    resetOnOpen: false,
    beforeReconnect: (ws) => {
      asked.push(ws);
      return answer;
    },
  });
  gated.conn.connect();
  const first = gated.sockets[0];
  first.open();
  first.close();
  t.mock.timers.tick(100);
  assert.deepEqual([asked, gated.sockets.length], [[first], 1], "false skips that connect");
  gated.conn.connect();
  gated.sockets[1].open();
  gated.sockets[1].close();
  answer = true;
  t.mock.timers.tick(199);
  assert.equal(gated.sockets.length, 2, "no reset on open: the second schedule waits backoff(2)");
  t.mock.timers.tick(1);
  assert.equal(gated.sockets.length, 3, "a plain true connects inside the timer, synchronously");
  gated.conn.resetBackoff();
  gated.sockets[2].close();
  t.mock.timers.tick(100);
  assert.equal(gated.sockets.length, 4, "resetBackoff restarts at backoff(1)");
  gated.conn.dispose();
});

test("an async beforeReconnect still connects once it resolves", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { conn, sockets } = harness({ beforeReconnect: async () => true });
  conn.connect();
  sockets[0].close();
  t.mock.timers.tick(100);
  assert.equal(sockets.length, 1, "not before the answer");
  await Promise.resolve();
  assert.equal(sockets.length, 2);
  conn.dispose();
});
