// Unit probe for slack-socket-supervisor.js: the Socket Mode lifecycle state
// machine. Fake WebSocket + fake openSocketUrl + tiny
// real timeouts — no server, no network.
//
// The load-bearing invariant it pins: restart() bumps the generation BEFORE
// terminating the old socket, so the dying socket's close handler is fenced and
// fires NO onDown — onRestart is the only catch-up signal on that path. Also the
// events relay's hooks (slack-events-relay.js): an open result's wsOptions reach
// the WebSocket constructor, `label` names the transport in log lines, and
// reconnectFloorAfterClose holds the next reconnect back after a "replaced" close.
import { check, finish, sleep } from "./probe-lib.mjs";
import {
  createSlackSocketSupervisor,
  openSlackSocketUrl,
} from "../plugins/slack/server/slack-socket-supervisor.js";
import { fetchResilient, readResilientJson } from "../http-resilient.js";

class FakeWs {
  constructor(url, options) {
    this.url = url;
    this.options = options;
    this.argCount = arguments.length;
    this.handlers = {};
    this.terminated = false;
    this.closed = false;
    this.sent = [];
    FakeWs.instances.push(this);
  }
  on(event, cb) {
    this.handlers[event] = cb;
  }
  emit(event, ...args) {
    return this.handlers[event]?.(...args);
  }
  terminate() {
    this.terminated = true;
  }
  close() {
    this.closed = true;
    this.emit("close");
  }
  send(x) {
    this.sent.push(x);
  }
}

const TINY = { connectMs: 40, helloMs: 40, reconnectBaseMs: 10, stableMs: 40 };

function makeSupervisor(overrides = {}) {
  FakeWs.instances = [];
  const events = { ready: 0, down: [], restart: 0, unsafe: 0, frames: 0 };
  let appToken = "xapp-test";
  let shuttingDown = false;
  let openResult = { data: { ok: true, url: "wss://loopback/ws" }, status: 200, retryAfter: NaN };
  let openImpl = null; // when set, overrides openResult (e.g. a deferred promise)
  const supervisor = createSlackSocketSupervisor({
    getCredential: () => appToken,
    openSocketUrl: (...args) => (openImpl ? openImpl(...args) : Promise.resolve(openResult)),
    WebSocketImpl: FakeWs,
    heartbeat: () => {},
    onFrame: (ws, raw) => {
      events.frames += 1;
      return raw; // the test passes the frame "type" directly as raw
    },
    onReady: () => {
      events.ready += 1;
    },
    onDown: ({ wasReady }) => {
      events.down.push(wasReady);
    },
    onRestart: () => {
      events.restart += 1;
    },
    activitySnapshot: () => new Map([["C1", "1.1"]]),
    isSocketUrlAllowed: () => true,
    onUnsafeUrl: () => {
      events.unsafe += 1;
    },
    isShuttingDown: () => shuttingDown,
    now: Date.now,
    log: { warn() {}, log() {} },
    timeouts: TINY,
    ...overrides,
  });
  return {
    supervisor,
    events,
    setAppToken: (t) => { appToken = t; },
    setShuttingDown: (v) => { shuttingDown = v; },
    setOpenResult: (r) => { openResult = r; },
    setOpenImpl: (fn) => { openImpl = fn; },
    last: () => FakeWs.instances[FakeWs.instances.length - 1],
  };
}

async function reachReady(h) {
  await h.supervisor.connect();
  const ws = h.last();
  ws.emit("open");
  ws.emit("message", "hello"); // onFrame returns raw ("hello") → supervisor marks ready
  return ws;
}

async function main() {
  // --- 1. hello deadline → terminate + reconnect ---
  {
    const h = makeSupervisor();
    await h.supervisor.connect();
    const ws1 = h.last();
    ws1.emit("open"); // starts the hello timer; no hello sent
    await sleep(70); // > helloMs + reconnectBase
    check(
      "no hello within the deadline terminates the socket and schedules a reconnect",
      ws1.terminated === true && FakeWs.instances.length >= 2,
      `instances=${FakeWs.instances.length}`,
    );
    h.supervisor.stop();
  }

  // --- 2. generation fencing discards a late open on a superseded socket ---
  {
    const h = makeSupervisor();
    await h.supervisor.connect();
    const ws1 = h.last();
    h.supervisor.restart(); // bumps generation, ws1 superseded
    await sleep(0);
    const before = ws1.terminated;
    ws1.emit("open"); // stale open — must terminate ws1, not adopt it
    check(
      "a late open on a superseded socket is terminated, not adopted",
      ws1.terminated === true && FakeWs.instances.length >= 2 && h.last() !== ws1,
      `beforeTerminated=${before}`,
    );
    h.supervisor.stop();
  }

  // --- 3. restart() fires onRestart once and onDown ZERO times (ordering invariant) ---
  {
    const h = makeSupervisor();
    await reachReady(h); // onReady fired, onDown still empty
    const downBefore = h.events.down.length;
    const restartBefore = h.events.restart;
    h.supervisor.restart();
    await sleep(0);
    check(
      "restart bumps generation before terminating → onRestart once, onDown never",
      h.events.restart === restartBefore + 1 && h.events.down.length === downBefore,
      `restart=${h.events.restart} down=${JSON.stringify(h.events.down)}`,
    );
    h.supervisor.stop();
  }

  // --- 4. a live socket's close fires onDown({ wasReady: true }) once ---
  {
    const h = makeSupervisor();
    const ws = await reachReady(h);
    const downBefore = h.events.down.length;
    ws.emit("close");
    check(
      "a ready socket's close fires onDown({ wasReady:true }) exactly once",
      h.events.down.length === downBefore + 1 && h.events.down[downBefore] === true,
      JSON.stringify(h.events.down),
    );
    h.supervisor.stop();
  }

  // --- 5. setActivityBaseline: non-null for the current generation, null after a bump ---
  {
    const h = makeSupervisor();
    await reachReady(h);
    check("observation carries the hello baseline for the ready generation", h.supervisor.observation().activityBaseline instanceof Map);
    const baseline = new Map([["C9", "9.9"]]);
    h.supervisor.setActivityBaseline(baseline);
    check("setActivityBaseline is visible at the current generation", h.supervisor.observation().activityBaseline === baseline);
    h.supervisor.stop(); // bumps the generation WITHOUT setting a baseline
    check("a generation bump without a new baseline nulls observation().activityBaseline", h.supervisor.observation().activityBaseline === null);
  }

  // --- 6. stop() clears timers: no reconnect fires after stop ---
  {
    const h = makeSupervisor();
    await h.supervisor.connect();
    const countAfterConnect = FakeWs.instances.length;
    h.supervisor.stop();
    await sleep(70); // past every TINY deadline
    check(
      "stop() clears timers so no reconnect is scheduled afterward",
      FakeWs.instances.length === countAfterConnect && h.supervisor.observation().ready === false,
      `instances=${FakeWs.instances.length} vs ${countAfterConnect}`,
    );
  }

  // --- 7. openSlackSocketUrl passes retries:2 and returns {data,status,retryAfter} ---
  {
    let seenRetries = null;
    const fakeFetchResilient = async (url, opts, retryOpts) => {
      seenRetries = retryOpts?.retries;
      return { status: 200, headers: { get: () => null } };
    };
    const fakeReadJson = async () => ({ ok: true, url: "wss://x", retry_after: undefined });
    const out = await openSlackSocketUrl("xapp-1", {
      fetchResilient: fakeFetchResilient,
      readResilientJson: fakeReadJson,
      url: "https://slack.test/api/apps.connections.open",
      timeoutMs: 10_000,
    });
    check(
      "openSlackSocketUrl uses the resilient retries:2 path and returns the parsed open result",
      seenRetries === 2 && out.data.ok === true && out.data.url === "wss://x" && out.status === 200,
      JSON.stringify({ seenRetries, out: out.data }),
    );
  }

  // --- 8. an unsafe (non-loopback) url triggers onUnsafeUrl and does NOT open a ws ---
  {
    const h = makeSupervisor({ isSocketUrlAllowed: () => false });
    await h.supervisor.connect();
    check(
      "a disallowed socket url calls onUnsafeUrl and opens no websocket",
      h.events.unsafe === 1 && FakeWs.instances.length === 0 && h.supervisor.observation().ready === false,
      `unsafe=${h.events.unsafe} instances=${FakeWs.instances.length}`,
    );
    h.supervisor.stop();
  }

  // --- 9. restart/stop cancel held HTTP work through the real retry wrapper ---
  {
    const originalFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = (url, { signal }) => new Promise((resolve, reject) => {
      calls.push({ signal, resolve, reject });
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const h = makeSupervisor({
      openSocketUrl: (appToken, { signal }) => openSlackSocketUrl(appToken, {
        fetchResilient,
        readResilientJson,
        url: "https://slack.test/api/apps.connections.open",
        timeoutMs: 5_000,
        signal,
      }),
    });
    try {
      const firstOpening = h.supervisor.connect();
      h.supervisor.restart();
      const firstSettled = await Promise.race([
        firstOpening.then(() => true),
        sleep(100).then(() => false),
      ]);
      check(
        "restart aborts the superseded HTTP request and settles its opening promptly",
        calls[0].signal.aborted && firstSettled,
      );
      h.supervisor.connect();
      check(
        "a canceled opening cannot clear or duplicate its pending replacement",
        calls.length === 2 && !calls[1].signal.aborted && FakeWs.instances.length === 0,
        `calls=${calls.length} instances=${FakeWs.instances.length}`,
      );
      calls[1].resolve({
        status: 200,
        headers: { get: () => null },
        json: async () => ({ ok: true, url: "wss://loopback/replacement" }),
      });
      await sleep(0);
      const replacement = h.last();
      replacement?.emit("open");
      replacement?.emit("message", "hello");
      await sleep(450); // beyond apps.connections.open's 400ms retry delay
      check(
        "replacement reaches ready while the canceled request neither retries nor reconnects",
        calls.length === 2 && FakeWs.instances.length === 1 && h.supervisor.observation().ready,
        `calls=${calls.length} instances=${FakeWs.instances.length}`,
      );

      h.supervisor.stop();
      const stoppedOpening = h.supervisor.connect();
      const heldCall = calls[calls.length - 1];
      const countBeforeStop = calls.length;
      h.supervisor.stop();
      const stopSettled = await Promise.race([
        stoppedOpening.then(() => true),
        sleep(100).then(() => false),
      ]);
      await sleep(450);
      check(
        "stop aborts held HTTP work without a transport retry or supervisor reconnect",
        heldCall.signal.aborted && stopSettled && calls.length === countBeforeStop
          && FakeWs.instances.length === 1 && !h.supervisor.observation().ready,
        `calls=${calls.length} beforeStop=${countBeforeStop}`,
      );
    } finally {
      h.supervisor.stop();
      for (const call of calls) call.resolve({
        status: 200,
        headers: { get: () => null },
        json: async () => ({ ok: false, error: "probe_cleanup" }),
      });
      globalThis.fetch = originalFetch;
    }
  }

  // --- 10. the relay's open result: wsOptions reach the constructor, Socket Mode passes none ---
  {
    const plain = makeSupervisor();
    await plain.supervisor.connect();
    check(
      "a Socket Mode open result (no wsOptions) constructs the WebSocket with the URL alone",
      plain.last()?.argCount === 1 && plain.last()?.url === "wss://loopback/ws",
      `args=${plain.last()?.argCount}`,
    );
    plain.supervisor.stop();

    const lines = [];
    const headers = { Authorization: "Bearer relay-probe-token-not-a-secret" };
    const relay = makeSupervisor({
      label: () => "Slack events relay",
      log: { warn: (...a) => lines.push(a.join(" ")), log: (...a) => lines.push(a.join(" ")) },
    });
    relay.setOpenResult({
      data: { ok: true, url: "ws://127.0.0.1:9/relay/connect" },
      status: 200,
      retryAfter: NaN,
      wsOptions: { headers },
    });
    const ws = await reachReady(relay);
    check(
      "a relay open result's wsOptions (the bearer header) reach the WebSocket constructor",
      ws.argCount === 2 && ws.options?.headers === headers && ws.url === "ws://127.0.0.1:9/relay/connect",
      JSON.stringify({ args: ws.argCount, url: ws.url }),
    );
    check(
      "log lines name the transport through label()",
      lines.includes("Slack events relay connected.") && !lines.some((l) => l.includes("Socket Mode")),
      JSON.stringify(lines),
    );
    relay.supervisor.stop();
  }

  // --- 11. reconnectFloorAfterClose holds the reconnect back; other closes reconnect at once ---
  {
    const closes = [];
    const h = makeSupervisor({
      reconnectFloorAfterClose: (code, reason) => {
        closes.push([code, reason]);
        return code === 4000 ? 150 : 0;
      },
    });
    let ws = await reachReady(h);
    ws.emit("close", 1006, Buffer.from(""));
    await sleep(40); // reconnect base 10ms
    const afterPlain = FakeWs.instances.length;
    ws = h.last();
    ws.emit("open");
    ws.emit("message", "hello");
    ws.emit("close", 4000, Buffer.from("replaced"));
    await sleep(60);
    const heldAt60 = FakeWs.instances.length;
    await sleep(160);
    check(
      "an ordinary close reconnects on the normal backoff",
      afterPlain === 2 && closes[0]?.[0] === 1006,
      `instances=${afterPlain}`,
    );
    check(
      "a close the hook floors waits that long, then reconnects (code + reason reach the hook)",
      heldAt60 === 2 && FakeWs.instances.length === 3 && closes[1]?.[0] === 4000 && closes[1]?.[1] === "replaced",
      JSON.stringify({ heldAt60, after: FakeWs.instances.length, closes }),
    );
    h.supervisor.stop();
  }

  finish("probe-slack-socket-supervisor");
}

main();
