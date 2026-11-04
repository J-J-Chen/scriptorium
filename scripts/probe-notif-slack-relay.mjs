#!/usr/bin/env node
// End-to-end probe for the Slack events relay transport (slack-events-relay.js;
// docs/agents/slack.md "Slack events relay"). A real isolated report-viewer
// with SLACK_RELAY_URL + SLACK_RELAY_TOKEN (and NO app token) talks to a FAKE
// local relay that speaks the Worker's protocol (cloudflare/slack-relay/):
// bearer auth on the upgrade, a Socket-Mode-style hello carrying its buffer
// report, events_api frames with envelope_id "r<seq>" and relay.{seq,
// receivedAt, replay}, {envelope_id} ACKs that delete the record, at most 50
// frames in flight, un-ACKed records re-sent on the next connection, an
// application ping/pong, one consumer (a newer connection closes the older one
// with 4000 "replaced"), and a disconnect frame. Slack's Web API is a local
// mock. Pins:
//   - the relay replaces Socket Mode: no apps.connections.open, the token only
//     in the Authorization header, never in a log line, the status or the URL,
//     and the URL's query never logged;
//   - the heartbeat matches either Worker ping mode (application pong only, or
//     protocol pong only) and the pong frames are not delivery frames;
//   - a live event is ACKed and becomes a card on the normal fast lane; a
//     re-delivered event_id is ACKed and counted as a duplicate, with no read;
//   - an ACK the relay never saw is re-sent with the same envelope_id after a
//     disconnect, ACKed again and deduped;
//   - lid-closed sleep: a half-open relay socket is terminated, and a replay of
//     2,000 events buffered meanwhile is ACKed and applied as hints only (the
//     thread registry and activity index learn them), costing two reads in all
//     (the outage edge's catch-up and ONE after the replay drained) and no
//     missed-activity recycle;
//   - the "stopped sending live events" detector in relay mode: relay copy and
//     the Event Subscriptions link named from the relay's api_app_id; the next
//     live event clears it;
//   - a slow replay (a frame per 5 ms) with new DMs queued behind it: a full
//     correctness read mid-replay is no missed-activity recycle or proof; one
//     batch, then ONE catch-up read;
//   - a nap the socket survived (the server SIGSTOPped while 300 frames that
//     waited 45s in the relay arrive as replay:false; the hello has no `now`):
//     one batch of hints and ONE catch-up read, not a target read per DM; a
//     fresh frame after it keeps the fast lane, and so does one from a relay
//     whose hello `now` says its clock runs 2 minutes behind;
//   - a "replaced" close (another consumer) holds the reconnect back;
//   - a wrong token is refused (401) without logging it, and on an isolated
//     instance a non-loopback relay URL is blanked before any connection.
// All ids, names, hosts and tokens are fictional.

import http from "node:http";
import fsSync from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";

import { bootNotifServer, check, connectNotif, finish, sleep } from "./notif-probe-lib.mjs";
import { bootMockSlackWorld } from "./slack-relay-probe-lib.mjs";

const USER_TOKEN = "xoxp-relay-probe-not-a-secret";
const RELAY_TOKEN = "relay-probe-bearer-not-a-secret";
const APP_ID = "ARELAYPROBE1";
const TEAM_ID = "TRELAYPROBE";
const VIEWER_ID = "URELAYSELF";
const SENDER_ID = "URELAYSENDER";
const REPLAY_CHANNEL = "CRELAYREPLAY";
const REPLAY_DMS = 40;
const REPLAY_THREADS = 10;
const REPLAY_EVENTS = 2_000;
const HEARTBEAT_MS = 300;
const DEAD_MS = 1_200;
const SILENT_WINDOW_MS = 3_000;
const CARD_ID = "system:slack-events-silent";
const DEADLINE_MS = 6_000;
const URL_QUERY = "probe=query-not-logged";
const QUEUE_DMS = 20;
const QUEUE_EVENTS = 1_000;
const QUEUE_PACE_MS = 5;
const NAP_DMS = 60;
const NAP_EVENTS = 300;
const NAP_AGE_MS = 45_000; // older than the laptop's 30s stale-frame threshold
const RELAY_SKEW_MS = -120_000;

const pad = (n, width) => String(n).padStart(width, "0");

function countByMethod(calls) {
  const byMethod = {};
  for (const call of calls) byMethod[call.method] = (byMethod[call.method] || 0) + 1;
  return byMethod;
}

async function waitUntil(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await sleep(20);
  }
  return true;
}

// --- the fake relay: the Worker's protocol, in memory -----------------------------
async function bootFakeRelay() {
  const records = new Map(); // seq -> { seq, body, receivedAt, retryNum, retryReason }; Map order = seq order
  const upgrades = []; // { authorization, pathname, search, accepted }
  const sentFrames = []; // { connection, seq, envelopeId, replay }
  const acks = []; // { seq, at }
  const ignoreAcks = new Set();
  const pongModes = { protocol: true, app: true };
  // The Worker's clock (ms): stamps receivedAt, and hello.relay.now when
  // helloNow is on (a Worker older than that field sends no `now`).
  const clock = { skewMs: 0, helloNow: false };
  const relayNow = () => Date.now() + clock.skewMs;
  let paceMs = 0; // > 0: one frame per paceMs (a slow replay)
  let appPings = 0;
  let nextSeq = 1;
  let connections = 0;
  let consumer = null;

  const wss = new WebSocketServer({ noServer: true, autoPong: false });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const authorized = req.headers.authorization === `Bearer ${RELAY_TOKEN}`;
    upgrades.push({ authorization: req.headers.authorization || "", pathname: url.pathname, search: url.search, accepted: authorized });
    if (url.pathname !== "/relay/connect" || !authorized) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => accept(ws));
  });

  function frameFor(record, c) {
    return {
      type: "events_api",
      envelope_id: `r${record.seq}`,
      payload: record.body,
      retry_attempt: record.retryNum,
      retry_reason: record.retryReason,
      accepts_response_payload: false,
      relay: { seq: record.seq, receivedAt: record.receivedAt, replay: record.seq < c.cutoffSeq },
    };
  }

  // Backlog in seq order, then live, at most 50 un-ACKed frames in flight
  // (paced: one frame per paceMs).
  function pump(c) {
    if (consumer !== c || c.stalled || c.paceTimer) return;
    for (const record of records.values()) {
      if (c.inFlight.size >= 50) break;
      if (c.sent.has(record.seq)) continue;
      c.sent.add(record.seq);
      c.inFlight.add(record.seq);
      const frame = frameFor(record, c);
      sentFrames.push({ connection: c.id, seq: record.seq, envelopeId: frame.envelope_id, replay: frame.relay.replay });
      c.ws.send(JSON.stringify(frame));
      if (paceMs > 0) {
        c.paceTimer = setTimeout(() => {
          c.paceTimer = null;
          pump(c);
        }, paceMs);
        break;
      }
    }
  }

  function accept(ws) {
    if (consumer) {
      try {
        consumer.ws.close(4000, "replaced");
      } catch {
        /* already gone */
      }
    }
    connections += 1;
    const c = { id: connections, ws, acceptedAt: Date.now(), cutoffSeq: nextSeq, inFlight: new Set(), sent: new Set(), stalled: false, paceTimer: null };
    consumer = c;
    ws.on("ping", (data) => {
      if (c.stalled || !pongModes.protocol) return;
      try {
        ws.pong(data);
      } catch {
        /* closing */
      }
    });
    ws.on("message", (raw) => {
      if (c.stalled) return;
      const text = String(raw);
      if (text === '{"type":"ping"}') {
        appPings += 1;
        if (pongModes.app) ws.send('{"type":"pong"}');
        return;
      }
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      const match = /^r(\d+)$/.exec(typeof msg?.envelope_id === "string" ? msg.envelope_id : "");
      if (!match) return;
      const seq = Number(match[1]);
      if (ignoreAcks.delete(seq)) return; // this ACK never reached the relay
      c.inFlight.delete(seq);
      if (records.delete(seq)) acks.push({ seq, at: Date.now() });
      pump(c);
    });
    ws.on("close", () => {
      clearTimeout(c.paceTimer);
      if (consumer === c) consumer = null;
    });
    const all = [...records.values()];
    ws.send(JSON.stringify({
      type: "hello",
      num_connections: 1,
      connection_info: { app_id: all.at(-1)?.body?.api_app_id ?? null },
      relay: {
        version: 1, buffered: all.length, oldestReceivedAt: all[0]?.receivedAt ?? null, dropped: 0,
        ...(clock.helloNow ? { now: relayNow() } : {}),
      },
    }));
    pump(c);
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    port,
    url: `ws://127.0.0.1:${port}/relay/connect?${URL_QUERY}`,
    upgrades,
    sentFrames,
    acks,
    connections: () => connections,
    connected: () => Boolean(consumer && consumer.ws.readyState === consumer.ws.OPEN),
    current: () => consumer,
    buffered: () => records.size,
    appPings: () => appPings,
    peekNextSeq: () => nextSeq,
    ignoreAck: (seq) => ignoreAcks.add(seq),
    setPongModes: (modes) => Object.assign(pongModes, modes),
    setClock: (next) => Object.assign(clock, next),
    setPace: (ms) => {
      paceMs = ms;
    },
    // Slack -> Worker: stored once per event_id while buffered, then pushed.
    // receivedAt (the Worker's clock) defaults to now.
    deliver(body, { retryNum = 0, retryReason = "", receivedAt = relayNow() } = {}) {
      for (const record of records.values()) {
        if (record.body.event_id === body.event_id) return record.seq;
      }
      const record = { seq: nextSeq, body, receivedAt, retryNum, retryReason };
      nextSeq += 1;
      records.set(record.seq, record);
      if (consumer) pump(consumer);
      return record.seq;
    },
    // The laptop sleeps: the connection goes half-open (no answers, no frames).
    stall() {
      if (consumer) consumer.stalled = true;
    },
    disconnect(reason) {
      consumer?.ws.send(JSON.stringify({ type: "disconnect", reason }));
    },
    replaceConsumer() {
      const c = consumer;
      consumer = null;
      c?.ws.close(4000, "replaced");
    },
    async close() {
      for (const ws of wss.clients) {
        try {
          ws.terminate();
        } catch {
          /* best effort */
        }
      }
      await new Promise((resolve) => wss.close(resolve));
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

let eventCounter = 0;
function eventBody(channel, ts, { text = "relay probe message", threadTs = null, channelType = "im", eventId = null } = {}) {
  eventCounter += 1;
  return {
    token: "fictional-verification-token",
    team_id: TEAM_ID,
    api_app_id: APP_ID,
    type: "event_callback",
    event_id: eventId || `EvRELAY${String(eventCounter).padStart(6, "0")}`,
    event_time: Math.floor(Number(ts)),
    authorizations: [{ team_id: TEAM_ID, user_id: VIEWER_ID, is_bot: false }],
    event: {
      type: "message", team: TEAM_ID, channel, channel_type: channelType, user: SENDER_ID, text, ts, event_ts: ts,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    },
  };
}

const mock = await bootMockSlackWorld({ userToken: USER_TOKEN, teamId: TEAM_ID, viewerId: VIEWER_ID, senderId: SENDER_ID });
const relay = await bootFakeRelay();
const CREDENTIALS = { SLACK_API_TOKEN: USER_TOKEN, SLACK_RELAY_URL: relay.url, SLACK_RELAY_TOKEN: RELAY_TOKEN };
let harness = null;
let client = null;

async function refresh(mode) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  return response.json();
}

async function statusText() {
  return (await fetch(`http://127.0.0.1:${harness.port}/api/slack/messages/status`)).text();
}

async function delivery() {
  return JSON.parse(await statusText()).socketDelivery;
}

// No new Web API call for quietMs (bounded by maxMs).
async function settleCalls(quietMs = 500, maxMs = 8_000) {
  const deadline = Date.now() + maxMs;
  let seen = mock.calls.length;
  let quietSince = Date.now();
  while (Date.now() < deadline) {
    await sleep(50);
    if (mock.calls.length !== seen) {
      seen = mock.calls.length;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= quietMs) {
      return;
    }
  }
}

const logs = () => harness.logs();

async function connectClient() {
  const next = await connectNotif(harness.port);
  await next.hello({
    subscriptions: [{ widgetId: "relay-probe", criteria: { source: ["system", "slack"] }, toast: true }],
    focused: false,
  });
  return next;
}

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    // Loopback, so a stray Socket Mode attempt would land on the mock (and count).
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    REPORT_VIEWER_SLACK_RECONNECT_BASE_MS: "50",
    REPORT_VIEWER_SLACK_HEARTBEAT_MS: String(HEARTBEAT_MS),
    REPORT_VIEWER_SLACK_DEAD_MS: String(DEAD_MS),
    // Only the catch-ups, target reads and explicit refreshes below read Slack.
    SLACK_NOTIF_RETRY_BASE_MS: "60000",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
    SLACK_REVALIDATE_FLOOR_MS: "1",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
    REPORT_VIEWER_SLACK_EVENTS_SILENT_MS: String(SILENT_WINDOW_MS),
  });
  // Credentials only after boot (the harness blanks the Slack keys at first boot).
  await harness.restart(CREDENTIALS);
  client = await connectClient();

  // --- the relay replaces Socket Mode ------------------------------------------------
  await waitUntil(() => relay.connected(), DEADLINE_MS, "relay connection");
  await waitUntil(() => mock.count("auth.test") >= 1, DEADLINE_MS, "first catch-up read");
  await settleCalls();
  const upgrade = relay.upgrades[0];
  check(
    "the relay connection carries the token only in the Authorization header",
    upgrade?.accepted === true && upgrade.authorization === `Bearer ${RELAY_TOKEN}` &&
      upgrade.pathname === "/relay/connect" && upgrade.search === `?${URL_QUERY}` && !upgrade.search.includes(RELAY_TOKEN),
    JSON.stringify({ pathname: upgrade?.pathname, search: upgrade?.search, accepted: upgrade?.accepted }),
  );
  check("no apps.connections.open call: Socket Mode is not used", mock.count("apps.connections.open") === 0);
  check(
    "boot names the transport by host and path; the token and the URL query are never logged",
    logs().includes(`Slack realtime: events relay at ws://127.0.0.1:${relay.port}/relay/connect (Socket Mode unused).`) &&
      logs().includes("Slack events relay connected.") &&
      !logs().includes(RELAY_TOKEN) && !logs().includes(URL_QUERY),
  );
  const firstText = await statusText();
  const first = JSON.parse(firstText).socketDelivery;
  check(
    "status: transport relay, the hello's buffer report, connected",
    first?.transport === "relay" && first.enabled === true && first.socket?.ready === true &&
      first.relay?.hello?.buffered === 0 && first.relay?.hello?.version === 1 && first.relay?.replaying === false &&
      first.current?.lastNumConnections === 1,
    JSON.stringify(first),
  );
  check("status never carries the relay token or the URL query", !firstText.includes(RELAY_TOKEN) && !firstText.includes(URL_QUERY));

  // --- the heartbeat matches either Worker ping mode ------------------------------
  const connectionsBeforePings = relay.connections();
  relay.setPongModes({ protocol: false, app: true });
  await sleep(DEAD_MS * 2 + 300);
  const appOnly = relay.connections() === connectionsBeforePings && relay.connected();
  relay.setPongModes({ protocol: true, app: false });
  await sleep(DEAD_MS * 2 + 300);
  const protocolOnly = relay.connections() === connectionsBeforePings && relay.connected();
  relay.setPongModes({ protocol: true, app: true });
  check("an application pong alone keeps a quiet relay link alive", appOnly);
  check("a protocol pong alone keeps it alive too", protocolOnly, `connections ${connectionsBeforePings}->${relay.connections()}`);
  const pingCounters = await delivery();
  check(
    "the server sent application pings, and pong frames are not delivery frames",
    relay.appPings() >= 4 && pingCounters.current.frames === pingCounters.current.hellos,
    JSON.stringify({ appPings: relay.appPings(), frames: pingCounters.current.frames, hellos: pingCounters.current.hellos }),
  );

  // --- a live event: ACKed, then the normal fast lane ---------------------------------
  const liveTs = mock.post("DRELAYLIVE", { text: "Live through the relay" });
  const liveBody = eventBody("DRELAYLIVE", liveTs, { text: "Live through the relay" });
  const liveCard = client.waitFor((m) => m.type === "delta" && m.notification?.id === "slack:DRELAYLIVE", DEADLINE_MS);
  relay.deliver(liveBody);
  const liveDelta = await liveCard.catch((error) => ({ error }));
  await waitUntil(() => relay.buffered() === 0, DEADLINE_MS, "live ACK").catch(() => {});
  check(
    "a live relay event is ACKed (deleted from the relay) and becomes a card",
    !liveDelta.error && relay.buffered() === 0 && client.entities.get("slack:DRELAYLIVE")?.raw?.latestTs === liveTs,
    JSON.stringify({ error: liveDelta.error?.message || null, buffered: relay.buffered() }),
  );
  await settleCalls();

  // --- the same event_id again (a Slack retry stored anew): ACKed, not applied -------
  const readsBeforeDuplicate = mock.calls.filter((c) => c.method.startsWith("conversations.")).length;
  relay.deliver(liveBody, { retryNum: 1, retryReason: "http_timeout" });
  await waitUntil(() => relay.buffered() === 0, DEADLINE_MS, "duplicate ACK").catch(() => {});
  await sleep(500);
  const afterDuplicate = await delivery();
  check(
    "a re-delivered event_id is ACKed, counted as a duplicate and never read again",
    relay.buffered() === 0 && afterDuplicate.current.duplicates === 1 &&
      mock.calls.filter((c) => c.method.startsWith("conversations.")).length === readsBeforeDuplicate,
    JSON.stringify({ current: afterDuplicate.current }),
  );

  // --- an ACK the relay never saw: re-sent with the same envelope after a disconnect ---
  const lostTs = mock.post("DRELAYLOST", { text: "Its ACK gets lost" });
  const lostSeq = relay.peekNextSeq();
  relay.ignoreAck(lostSeq);
  const lostCard = client.waitFor((m) => m.type === "delta" && m.notification?.id === "slack:DRELAYLOST", DEADLINE_MS);
  relay.deliver(eventBody("DRELAYLOST", lostTs, { text: "Its ACK gets lost" }));
  await lostCard.catch(() => {});
  await sleep(200);
  const stillBuffered = relay.buffered();
  const connectionsBeforeDisconnect = relay.connections();
  relay.disconnect("relay_shutdown");
  await waitUntil(
    () => relay.connections() === connectionsBeforeDisconnect + 1 && relay.buffered() === 0,
    DEADLINE_MS,
    "reconnect + re-sent ACK",
  ).catch(() => {});
  await waitUntil(() => /Slack events relay: replayed 1\/1 buffered event in \d+ms \(complete\)/.test(logs()), DEADLINE_MS, "drain log").catch(() => {});
  const resent = relay.sentFrames.filter((f) => f.seq === lostSeq);
  const afterResend = await delivery();
  check(
    "the un-ACKed event stays buffered, is re-sent on the next connection with the same envelope_id, and that ACK deletes it",
    stillBuffered === 1 && resent.length === 2 && resent[0].envelopeId === resent[1].envelopeId &&
      resent[0].replay === false && resent[1].replay === true && relay.buffered() === 0 &&
      relay.acks.filter((a) => a.seq === lostSeq).length === 1,
    JSON.stringify({ stillBuffered, resent, buffered: relay.buffered() }),
  );
  check(
    "the re-sent event is deduped by event_id; the disconnect frame is counted",
    afterResend.current.duplicates === 1 && afterResend.current.replayed === 0 &&
      afterResend.process.lastDisconnectReason === "relay_shutdown" &&
      afterResend.relay?.last?.frames === 1 && afterResend.relay?.last?.reason === "complete",
    JSON.stringify({ current: afterResend.current, last: afterResend.relay?.last }),
  );
  await settleCalls();

  // --- lid-closed sleep: half-open relay socket, 2,000 events buffered meanwhile ------
  mock.conversation(REPLAY_CHANNEL, "channel");
  const roots = [];
  for (let i = 0; i < REPLAY_THREADS; i += 1) {
    roots.push(mock.post(REPLAY_CHANNEL, { kind: "channel", text: `Thread root ${i}` }));
  }
  mock.conversation(REPLAY_CHANNEL).lastRead = roots.at(-1); // the roots were read
  const replayDms = Array.from({ length: REPLAY_DMS }, (_, i) => `DRELAYREPLAY${String(i).padStart(2, "0")}`);
  const connectionsBeforeSleep = relay.connections();
  const sleptAt = Date.now();
  relay.stall();
  const newest = new Map();
  for (let i = 0; i < REPLAY_EVENTS; i += 1) {
    if (i % 5 === 4) {
      const root = roots[i % REPLAY_THREADS];
      const ts = mock.post(REPLAY_CHANNEL, { kind: "channel", threadTs: root, text: `Reply ${i}` });
      relay.deliver(eventBody(REPLAY_CHANNEL, ts, { threadTs: root, channelType: "channel", text: `Reply ${i}` }));
      newest.set(`${REPLAY_CHANNEL}:${root}`, ts);
    } else {
      const dm = replayDms[i % REPLAY_DMS];
      const ts = mock.post(dm, { text: `While asleep ${i}` });
      relay.deliver(eventBody(dm, ts, { text: `While asleep ${i}` }));
      newest.set(dm, ts);
    }
  }
  check(`the relay buffered ${REPLAY_EVENTS} events while the link was half-open`, relay.buffered() === REPLAY_EVENTS);
  await waitUntil(() => relay.connections() === connectionsBeforeSleep + 1, DEADLINE_MS, "heartbeat reconnect");
  const helloAt = relay.current()?.acceptedAt ?? Date.now();
  check(
    "the heartbeat terminated the half-open relay socket and reconnected",
    /Slack events relay: no inbound frames for >\d+s — terminating stale socket\./.test(logs()),
    `${Date.now() - sleptAt}ms`,
  );
  await waitUntil(() => relay.buffered() === 0, 20_000, "replay ACKs");
  const lastAckAt = relay.acks.at(-1)?.at ?? Date.now();
  await waitUntil(
    () => new RegExp(`Slack events relay: replayed ${REPLAY_EVENTS}/${REPLAY_EVENTS} buffered events in \\d+ms \\(complete\\); one catch-up read\\.`).test(logs()),
    DEADLINE_MS,
    "replay drain log",
  ).catch(() => {});
  await waitUntil(() => mock.count("auth.test", lastAckAt) >= 1, DEADLINE_MS, "post-replay catch-up").catch(() => {});
  await settleCalls(700);
  const sleepCalls = mock.since(sleptAt);
  const byMethod = {};
  for (const call of sleepCalls) byMethod[call.method] = (byMethod[call.method] || 0) + 1;
  check(
    `all ${REPLAY_EVENTS} replayed frames were ACKed in seq order`,
    relay.buffered() === 0 && relay.sentFrames.filter((f) => f.connection === relay.connections() && f.replay).length === REPLAY_EVENTS,
  );
  // Every notification read starts with auth.test: the outage edge's catch-up
  // (the heartbeat's close; its paced call may land mid-replay) and ONE
  // catch-up after the replay drained. A read per replayed event would be
  // thousands.
  check(
    "two reads in all: the outage edge's catch-up and ONE catch-up after the last ACK",
    (byMethod["auth.test"] || 0) === 2 && mock.count("auth.test", lastAckAt) >= 1,
    JSON.stringify({ reads: byMethod["auth.test"] || 0, afterLastAck: mock.count("auth.test", lastAckAt), sinceHello: mock.count("auth.test", helloAt) }),
  );
  check(
    `the whole sleep + replay of ${REPLAY_EVENTS} events cost a bounded, small number of Web API calls`,
    sleepCalls.length <= 60 && (byMethod["conversations.history"] || 0) < REPLAY_DMS / 2,
    JSON.stringify(byMethod),
  );
  check("a replay of events from just before the reconnect is not a missed-activity recycle", !/missed by the Slack events relay/.test(logs()));
  const replayed = await delivery();
  check(
    "status: the hello announced the backlog, every frame counted as replayed, the batch drained complete",
    replayed.relay?.hello?.buffered === REPLAY_EVENTS && replayed.current.replayed === REPLAY_EVENTS &&
      replayed.relay?.last?.frames === REPLAY_EVENTS && replayed.relay?.last?.reason === "complete" &&
      replayed.relay?.replaying === false && replayed.relay?.dedupe?.size <= replayed.relay?.dedupe?.cap,
    JSON.stringify({ hello: replayed.relay?.hello, current: replayed.current, last: replayed.relay?.last }),
  );
  await sleep(800); // the notification state's debounced save
  const state = JSON.parse(fsSync.readFileSync(path.join(harness.stateDir, "slack-notifications.json"), "utf8"));
  const threadHints = roots.every((root) => state.threads?.[`${REPLAY_CHANNEL}:${root}`]?.lastActivityTs === newest.get(`${REPLAY_CHANNEL}:${root}`));
  const activityHints = replayDms.every((dm) => state.activity?.conversations?.[dm] === newest.get(dm));
  check("the replay fed the thread registry (each root at its newest reply)", threadHints);
  check("the replay fed the conversation activity index (each DM at its newest message)", activityHints);
  check(
    "the catch-up read built cards for the newest replayed DMs",
    replayDms.some((dm) => client.entities.get(`slack:${dm}`)?.raw?.latestTs === newest.get(dm)),
  );

  // --- the silent detector in relay mode -------------------------------------------------
  const firstMissTs = mock.post("DRELAYSILENT", { text: "The relay never delivered this" });
  const firstMiss = await refresh("full");
  const firstMissAt = Date.now();
  await sleep(SILENT_WINDOW_MS + 400);
  const cardDelta = client.waitFor(
    (m) => m.type === "delta" && m.notification?.id === CARD_ID && m.notification.state === "unread",
    DEADLINE_MS,
  );
  const secondMissTs = mock.post("DRELAYSILENT", { text: "Still nothing from the relay" });
  const secondMiss = await refresh("routine");
  const tripped = await cardDelta.catch((error) => ({ error }));
  const card = client.entities.get(CARD_ID);
  check(
    "relay connected + misses a window apart: ONE card in relay wording, linked from the relay's app id",
    firstMiss.ok && secondMiss.ok && !tripped.error && Date.now() - firstMissAt >= SILENT_WINDOW_MS &&
      card?.title === "Slack stopped sending live events" &&
      /^The events relay is connected, but Slack has sent it no events/.test(card?.body || "") &&
      /Request URL/.test(card?.body || "") &&
      card?.deepLink === `https://api.slack.com/apps/${APP_ID}/event-subscriptions` &&
      card?.raw?.linkLabel === "Open Event Subscriptions" && tripped.alert?.os === false,
    JSON.stringify({ firstMiss, secondMiss, error: tripped.error?.message || null, card }),
  );
  check(
    "the trip and the missed-activity recycle name the relay",
    /The Slack events relay is connected but Slack sent no events/.test(logs()) &&
      /missed by the Slack events relay \(test-full\); reconnecting\. \[relay gen \d+/.test(logs()) &&
      client.entities.get("slack:DRELAYSILENT")?.raw?.latestTs === secondMissTs && firstMissTs !== secondMissTs,
  );
  const clearDelta = client.waitFor(
    (m) => m.type === "delta" && m.notification?.id === CARD_ID && m.notification.state === "resolved-upstream",
    DEADLINE_MS,
  );
  const backTs = mock.post("DRELAYLIVE", { text: "Events are back" });
  relay.deliver(eventBody("DRELAYLIVE", backTs, { text: "Events are back" }));
  const cleared = await clearDelta.catch((error) => ({ error }));
  check("the next live relay event clears the card", !cleared.error, cleared.error?.message || "");
  await settleCalls();

  // --- a slow replay with new messages queued behind it -------------------------------
  // A backlog Slack delivered minutes ago replays a frame every 5 ms, and three
  // new DMs reach the relay right after the reconnect, queued behind it. A
  // correctness read during the replay finds them before their frames arrive:
  // the relay is not accountable for live delivery until the replay drained.
  const queueDms = Array.from({ length: QUEUE_DMS }, (_, i) => `DRELAYQUEUE${pad(i, 2)}`);
  const beforeQueue = await delivery();
  const queueLogMark = logs().length;
  const queueSecond = Math.floor(Date.now() / 1000) - 600;
  relay.stall();
  for (let i = 0; i < QUEUE_EVENTS; i += 1) {
    const dm = queueDms[i % QUEUE_DMS];
    const ts = mock.post(dm, { text: `Queued ${i}`, ts: `${queueSecond}.${pad(i + 1, 6)}` });
    relay.deliver(eventBody(dm, ts, { text: `Queued ${i}` }), { receivedAt: queueSecond * 1000 });
  }
  const queueLastSeq = relay.peekNextSeq() - 1;
  relay.setPace(QUEUE_PACE_MS);
  const connectionsBeforeQueue = relay.connections();
  await waitUntil(() => relay.connections() === connectionsBeforeQueue + 1, DEADLINE_MS, "queue reconnect");
  const newDms = ["DRELAYNEW0", "DRELAYNEW1", "DRELAYNEW2"];
  const newTs = new Map();
  for (const dm of newDms) {
    const ts = mock.post(dm, { text: "Sent right after the reconnect" });
    newTs.set(dm, ts);
    relay.deliver(eventBody(dm, ts, { text: "Sent right after the reconnect" }));
  }
  const midRead = await refresh("full");
  const midReplay = await delivery();
  check(
    "a full correctness read ran while the relay replayed (new messages still queued behind the backlog)",
    midRead.ok && midReplay.relay?.replaying === true && relay.buffered() > newDms.length,
    JSON.stringify({ ok: midRead.ok, replaying: midReplay.relay?.replaying, buffered: relay.buffered() }),
  );
  await waitUntil(() => relay.buffered() === 0, 30_000, "queued replay ACKs").catch(() => {});
  const queueAckAt = relay.acks.find((a) => a.seq === queueLastSeq)?.at ?? Date.now();
  await waitUntil(
    () => newDms.every((dm) => client.entities.get(`slack:${dm}`)?.raw?.latestTs === newTs.get(dm)),
    DEADLINE_MS,
    "queued new DM cards",
  ).catch(() => {});
  await settleCalls(700);
  relay.setPace(0);
  const afterQueue = await delivery();
  check(
    "new messages queued behind a replay are not a missed-activity recycle: no reconnect, no missed-activity proof",
    !/missed by the Slack events relay/.test(logs().slice(queueLogMark)) &&
      relay.connections() === connectionsBeforeQueue + 1 &&
      afterQueue.process.missedRealtimeProofs === beforeQueue.process.missedRealtimeProofs,
    JSON.stringify({
      connections: `${connectionsBeforeQueue}->${relay.connections()}`,
      proofs: `${beforeQueue.process.missedRealtimeProofs}->${afterQueue.process.missedRealtimeProofs}`,
    }),
  );
  check(
    "the replay drained in ONE complete batch, then ONE catch-up read",
    afterQueue.relay?.batches === beforeQueue.relay?.batches + 1 && afterQueue.relay?.last?.frames === QUEUE_EVENTS &&
      afterQueue.relay?.last?.expected === QUEUE_EVENTS && afterQueue.relay?.last?.reason === "complete" &&
      mock.count("users.conversations", queueAckAt) === 1,
    JSON.stringify({
      batches: `${beforeQueue.relay?.batches}->${afterQueue.relay?.batches}`,
      last: afterQueue.relay?.last,
      broadReadsAfterDrain: mock.count("users.conversations", queueAckAt),
    }),
  );
  check(
    "the queued new DMs became cards once their frames arrived",
    newDms.every((dm) => client.entities.get(`slack:${dm}`)?.raw?.latestTs === newTs.get(dm)),
  );

  // --- a nap the relay socket survived: frames that waited 30s+ on a live link -----
  // The laptop is suspended but its WebSocket survives (a short lid-closed nap):
  // the relay's backlog then arrives as replay:false. Measured on the relay's
  // clock (this connection's hello carries no `now`: an older Worker, offset
  // 0), frames that waited 30s+ are replay hints all the same.
  const napDms = Array.from({ length: NAP_DMS }, (_, i) => `DRELAYNAP${pad(i, 2)}`);
  const napReceivedAt = Date.now() - NAP_AGE_MS;
  const napSecond = Math.floor(napReceivedAt / 1000);
  const beforeNap = await delivery();
  const connectionsBeforeNap = relay.connections();
  const napStart = Date.now();
  const napNewest = new Map();
  process.kill(harness.proc.pid, "SIGSTOP");
  try {
    for (let i = 0; i < NAP_EVENTS; i += 1) {
      const dm = napDms[i % NAP_DMS];
      const ts = mock.post(dm, { text: `During the nap ${i}`, ts: `${napSecond}.${pad(i + 1, 6)}` });
      relay.deliver(eventBody(dm, ts, { text: `During the nap ${i}` }), { receivedAt: napReceivedAt + i });
      napNewest.set(dm, ts);
    }
    await sleep(700); // under the heartbeat's dead window: the socket survives
  } finally {
    process.kill(harness.proc.pid, "SIGCONT");
  }
  await waitUntil(() => relay.buffered() === 0, DEADLINE_MS, "nap ACKs").catch(() => {});
  const napAckAt = relay.acks.at(-1)?.at ?? Date.now();
  await waitUntil(
    () => new RegExp(`Slack events relay: replayed ${NAP_EVENTS} buffered events in \\d+ms \\(quiet\\); one catch-up read\\.`).test(logs()),
    DEADLINE_MS,
    "nap drain log",
  ).catch(() => {});
  await waitUntil(() => mock.count("users.conversations", napAckAt) >= 1, DEADLINE_MS, "nap catch-up").catch(() => {});
  await settleCalls(700);
  const napByMethod = countByMethod(mock.since(napStart));
  const napCallCount = mock.since(napStart).length;
  const afterNap = await delivery();
  check(
    `${NAP_EVENTS} frames that waited 30s+ on a live relay link are replay hints: same connection, ONE batch drained on its quiet gap`,
    relay.connections() === connectionsBeforeNap && afterNap.relay?.hello?.version === 1 && afterNap.relay?.clockOffsetMs === null &&
      afterNap.current?.generation === beforeNap.current?.generation &&
      afterNap.current?.replayed - beforeNap.current?.replayed === NAP_EVENTS &&
      afterNap.relay?.batches === beforeNap.relay?.batches + 1 && afterNap.relay?.last?.frames === NAP_EVENTS &&
      afterNap.relay?.last?.expected === null && afterNap.relay?.last?.reason === "quiet",
    JSON.stringify({
      connections: `${connectionsBeforeNap}->${relay.connections()}`,
      replayed: `${beforeNap.current?.replayed}->${afterNap.current?.replayed}`,
      clockOffsetMs: afterNap.relay?.clockOffsetMs,
      last: afterNap.relay?.last,
    }),
  );
  check(
    `the nap's ${NAP_EVENTS} events for ${NAP_DMS} DMs cost ONE catch-up read and a bounded, small number of Web API calls`,
    (napByMethod["users.conversations"] || 0) === 1 && napCallCount <= 30 &&
      (napByMethod["conversations.history"] || 0) < NAP_DMS / 4,
    JSON.stringify({ calls: napCallCount, ...napByMethod }),
  );
  await sleep(800); // the notification state's debounced save
  const napState = JSON.parse(fsSync.readFileSync(path.join(harness.stateDir, "slack-notifications.json"), "utf8"));
  check(
    "the nap's hints fed the conversation activity index (each DM at its newest message)",
    napDms.every((dm) => napState.activity?.conversations?.[dm] === napNewest.get(dm)),
  );
  const awakeTs = mock.post("DRELAYAWAKE", { text: "Fresh after the nap" });
  const awakeCard = client.waitFor((m) => m.type === "delta" && m.notification?.id === "slack:DRELAYAWAKE", DEADLINE_MS);
  relay.deliver(eventBody("DRELAYAWAKE", awakeTs, { text: "Fresh after the nap" }));
  const awake = await awakeCard.catch((error) => ({ error }));
  const afterAwake = await delivery();
  check(
    "a fresh frame on the same connection keeps the fast lane (a card, not a replay hint)",
    !awake.error && afterAwake.current?.replayed === afterNap.current?.replayed &&
      afterAwake.relay?.batches === afterNap.relay?.batches &&
      client.entities.get("slack:DRELAYAWAKE")?.raw?.latestTs === awakeTs,
    JSON.stringify({ error: awake.error?.message || null, replayed: afterAwake.current?.replayed }),
  );
  await settleCalls();

  // --- a Worker that reports its clock: age is measured on the relay's clock -------
  // Its clock runs 2 minutes behind this one: a fresh frame's receivedAt looks
  // 2 minutes old here, yet it must stay on the fast lane.
  relay.setClock({ skewMs: RELAY_SKEW_MS, helloNow: true });
  const connectionsBeforeSkew = relay.connections();
  relay.disconnect("relay_shutdown");
  await waitUntil(() => relay.connections() === connectionsBeforeSkew + 1 && relay.connected(), DEADLINE_MS, "skewed reconnect");
  await settleCalls();
  const skewed = await delivery();
  const skewTs = mock.post("DRELAYSKEW", { text: "Fresh on a skewed relay clock" });
  const skewCard = client.waitFor((m) => m.type === "delta" && m.notification?.id === "slack:DRELAYSKEW", DEADLINE_MS);
  relay.deliver(eventBody("DRELAYSKEW", skewTs, { text: "Fresh on a skewed relay clock" }));
  const skewDelta = await skewCard.catch((error) => ({ error }));
  const afterSkew = await delivery();
  check(
    "a hello carrying the relay's clock (now) sets the offset; a fresh frame stays on the fast lane",
    Math.abs((skewed.relay?.clockOffsetMs ?? 0) - RELAY_SKEW_MS) < 2_000 && !skewDelta.error &&
      afterSkew.current?.replayed === 0 && afterSkew.relay?.batches === skewed.relay?.batches &&
      client.entities.get("slack:DRELAYSKEW")?.raw?.latestTs === skewTs,
    JSON.stringify({ clockOffsetMs: skewed.relay?.clockOffsetMs, error: skewDelta.error?.message || null, replayed: afterSkew.current?.replayed }),
  );
  relay.setClock({ skewMs: 0, helloNow: false });
  await settleCalls();

  // --- another consumer replaces this one: the reconnect waits ------------------------
  const connectionsBeforeReplace = relay.connections();
  relay.replaceConsumer();
  await sleep(1_500);
  check(
    "a 4000 replaced close holds the reconnect back (no tug-of-war) and says why",
    relay.connections() === connectionsBeforeReplace &&
      /Slack events relay: another consumer replaced this connection .*reconnecting in 60s\./.test(logs()),
    `connections ${connectionsBeforeReplace}->${relay.connections()}`,
  );

  // --- a wrong token is refused and never logged ---------------------------------------
  await client.close();
  client = null;
  const upgradesBefore = relay.upgrades.length;
  await harness.restart({ ...CREDENTIALS, SLACK_RELAY_TOKEN: "relay-probe-wrong-token-not-a-secret" });
  await waitUntil(() => relay.upgrades.length >= upgradesBefore + 2, DEADLINE_MS, "rejected retries").catch(() => {});
  const rejected = relay.upgrades.slice(upgradesBefore);
  check(
    "a wrong relay token is refused (401) and retried with backoff, never logged",
    rejected.length >= 2 && rejected.every((u) => !u.accepted) && !relay.connected() &&
      /Slack events relay error: Unexpected server response: 401/.test(logs()) &&
      !logs().includes("relay-probe-wrong-token-not-a-secret"),
    JSON.stringify({ attempts: rejected.length }),
  );

  // --- isolated instance + a non-loopback relay URL: suppressed before any connection ---
  const upgradesBeforeWall = relay.upgrades.length;
  await harness.restart({ ...CREDENTIALS, SLACK_RELAY_URL: "wss://relay.invalid/relay/connect" });
  await sleep(500);
  const walled = await delivery();
  check(
    "an isolated instance suppresses a non-loopback relay URL at boot (upstream-refused; Socket Mode, no app token: inert)",
    /Slack events relay disabled for isolated state \(this instance is probe: [^)]*\)\./.test(logs()) &&
      walled?.transport === "socket" && walled?.enabled === false && !("relay" in walled) &&
      relay.upgrades.length === upgradesBeforeWall && mock.count("apps.connections.open") === 0,
    JSON.stringify({ transport: walled?.transport, enabled: walled?.enabled }),
  );
} catch (error) {
  check("relay probe ran to completion", false, `${error.message}\n${harness?.logs?.().split("\n").slice(-40).join("\n") || ""}`);
} finally {
  try {
    await client?.close();
  } catch {
    /* the harness shutdown is the backstop */
  }
  await harness?.shutdown();
  await relay.close();
  await mock.close();
}

finish("probe-notif-slack-relay");
