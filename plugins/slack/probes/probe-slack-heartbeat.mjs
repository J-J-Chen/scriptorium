// Probe: the Slack Socket Mode liveness watchdog (slack-socket-heartbeat.js).
// Regression target = the reconnect churn: the old inline heartbeat listened
// only for `pong`/`message`, so a quiet-but-live socket receiving Slack's server
// keepalive PINGs (and no events) was falsely terminated every interval and
// reconnected in a loop. These checks pin the fix: inbound pings count as
// liveness, our own probe ping is still sent, and only TOTAL inbound silence
// past deadMs terminates. The onStale hook only observes: the module itself
// always terminates a stale socket, even when the hook throws or a caller
// passes an override. The events relay's appPingFrame (slack-events-relay.js):
// sent beside the protocol ping each interval, its {"type":"pong"} answer keeps
// a quiet relay link alive, and Socket Mode sends no text frame at all.
// Fake ws + fake clock — no live app, no real Slack.
import { EventEmitter } from "node:events";
import { attachSlackHeartbeat } from "../server/slack-socket-heartbeat.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

function makeWs() {
  const ee = new EventEmitter();
  ee.pings = 0;
  ee.sent = [];
  ee.terminated = false;
  ee.ping = () => {
    ee.pings += 1;
  };
  ee.send = (frame) => {
    ee.sent.push(frame);
  };
  ee.terminate = () => {
    ee.terminated = true;
    ee.emit("close");
  };
  return ee;
}

// A controllable clock + a single captured interval callback (attachSlackHeartbeat
// installs exactly one). `tick()` runs it; `set()` moves wall time.
function makeClock() {
  let t = 0;
  let cb = null;
  return {
    now: () => t,
    setInterval: (fn) => {
      cb = fn;
      return { unref() {} };
    },
    clearInterval: () => {
      cb = null;
    },
    set: (ms) => {
      t = ms;
    },
    advance: (ms) => {
      t += ms;
    },
    tick: () => cb && cb(),
    hasTimer: () => cb != null,
  };
}

const INTERVAL = 25000;
const DEAD = 45000;
const attach = (ws, clock) =>
  attachSlackHeartbeat(ws, {
    intervalMs: INTERVAL,
    deadMs: DEAD,
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    log: () => {},
  });

// --- (1) THE FIX: a quiet socket that only ever receives Slack SERVER PINGS
//         (no events, no pong to our probe) must NEVER be falsely killed. ---
{
  const ws = makeWs();
  const clock = makeClock();
  attach(ws, clock);
  let killed = false;
  // Slack pings ~every 20s; our heartbeat ticks every 25s. No 'pong', no 'message'.
  for (let i = 0; i < 20; i += 1) {
    clock.advance(20000);
    ws.emit("ping"); // Slack's server keepalive lands
    clock.advance(5000);
    clock.tick(); // our watchdog fires — must see the recent inbound ping
    if (ws.terminated) killed = true;
  }
  check("inbound Slack server pings keep a quiet socket alive (no false kill)", !killed);
  check("our own probe ping is still sent each interval", ws.pings >= 20, `pings=${ws.pings}`);
}

// --- (2) a reply-pong to our probe also counts (belt-and-suspenders) ---
{
  const ws = makeWs();
  const clock = makeClock();
  attach(ws, clock);
  clock.set(24000);
  ws.emit("pong");
  clock.set(40000);
  clock.tick(); // 40000 - 24000 = 16000 < DEAD -> alive
  check("a pong reply refreshes liveness", !ws.terminated);
}

// --- (3) a genuinely half-open socket (TOTAL inbound silence) IS still killed
//         — the stranded-socket protection must survive the churn fix. ---
{
  const ws = makeWs();
  const clock = makeClock();
  attach(ws, clock);
  clock.set(INTERVAL); // 25s: within dead window -> just probes, no kill
  clock.tick();
  check("silence under the dead window survives (one missed keepalive is fine)", !ws.terminated);
  clock.set(DEAD + 1000); // >45s of total silence
  clock.tick();
  check("total inbound silence past the dead window terminates the socket", ws.terminated);
  check("terminating clears the interval (no leaked timer)", !clock.hasTimer());
}

// --- (4) a close (Slack 'disconnect' cycling, or reconnect) stops the timer ---
{
  const ws = makeWs();
  const clock = makeClock();
  attach(ws, clock);
  check("timer armed while open", clock.hasTimer());
  ws.emit("close");
  check("close stops the heartbeat timer", !clock.hasTimer());
}

// --- (5) the onStale hook (server.js restarts the event-delivery monitor's
//         healthy span there) observes the stale socket but can never stand in
//         for the terminate: the half-open repair stays inside this module. ---
{
  const ws = makeWs();
  const clock = makeClock();
  const order = [];
  const realTerminate = ws.terminate;
  ws.terminate = () => {
    order.push("terminate");
    realTerminate();
  };
  attachSlackHeartbeat(ws, {
    intervalMs: INTERVAL,
    deadMs: DEAD,
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    log: () => {},
    onStale: () => order.push("onStale"),
    // A legacy override must not be able to replace the terminate.
    onDead: () => order.push("onDead"),
  });
  clock.set(DEAD - 1000);
  clock.tick();
  check("onStale is not called while the socket is live", order.length === 0, JSON.stringify(order));
  clock.set(DEAD + 1000);
  clock.tick();
  check(
    "a stale socket calls onStale, THEN the module terminates it (no caller override)",
    JSON.stringify(order) === JSON.stringify(["onStale", "terminate"]) && ws.terminated,
    JSON.stringify(order),
  );
}
{
  const ws = makeWs();
  const clock = makeClock();
  const logs = [];
  attachSlackHeartbeat(ws, {
    intervalMs: INTERVAL,
    deadMs: DEAD,
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    log: (line) => logs.push(line),
    onStale: () => {
      throw new Error("monitor unavailable");
    },
  });
  clock.set(DEAD + 1000);
  let threw = false;
  try {
    clock.tick();
  } catch {
    threw = true;
  }
  check(
    "a throwing onStale is logged and the stale socket is still terminated",
    !threw && ws.terminated && logs.some((line) => line.includes("stale-socket hook failed")),
    JSON.stringify(logs),
  );
}

// --- (6) the relay's application ping: sent each interval beside the protocol
//         ping; a {"type":"pong"} message alone keeps a quiet relay link alive
//         (a Worker that answers only the application ping), total silence
//         still kills it, and Socket Mode (no appPingFrame) sends no text. ---
{
  const PING = '{"type":"ping"}';
  const ws = makeWs();
  const clock = makeClock();
  attachSlackHeartbeat(ws, {
    intervalMs: INTERVAL,
    deadMs: DEAD,
    now: clock.now,
    setInterval: clock.setInterval,
    clearInterval: clock.clearInterval,
    log: () => {},
    appPingFrame: PING,
  });
  for (let i = 1; i <= 10; i += 1) {
    clock.set(i * INTERVAL);
    clock.tick();
    ws.emit("message", '{"type":"pong"}'); // only the application answer, no protocol pong
  }
  check(
    "a relay link answered only by application pongs stays alive",
    !ws.terminated && ws.pings === 10 && ws.sent.length === 10 && ws.sent.every((f) => f === PING),
    JSON.stringify({ pings: ws.pings, sent: ws.sent.length }),
  );
  clock.set(10 * INTERVAL + DEAD + 1000);
  clock.tick();
  check("a relay link that stops answering both probes is terminated", ws.terminated);

  const quiet = makeClock();
  const plain = makeWs();
  attach(plain, quiet);
  quiet.set(INTERVAL);
  quiet.tick();
  check("Socket Mode sends only the protocol ping (no text frame)", plain.pings === 1 && plain.sent.length === 0);
}

finish("probe-slack-heartbeat");
