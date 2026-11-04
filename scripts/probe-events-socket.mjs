// probe-events-socket.mjs — the events socket (phase 5 increment 5.18,
// src/server/http/events-socket.js and its server.js wiring) over a real
// isolated server (bootProbeServer; probe-lib reaps its dir and daemons on
// exit). Standalone: `node scripts/probe-events-socket.mjs`.
//
// Pins:
//   - /api/config.eventsSocket is true;
//   - the trust wall guards the upgrade: a foreign Origin and Origin: null are
//     refused 403, the app's own Origin is admitted (so the refusal is real);
//   - ready carries this boot's id and offers `terminals`; ping -> pong;
//   - subscribe answers the topics held and the unknown names, then a full
//     frame; deltas follow with seq +1 each: a new terminal and a changed one
//     (its activity set to `waiting` through the notification test seam) in
//     `changed`, a closed one in `removed`; the frames applied in order equal
//     GET /api/terminals (same objects, same order);
//   - nothing is sent while nothing changes, though the 1 s tick runs (its
//     runs rise in /api/diagnostics);
//   - /api/diagnostics `events` (the module's stats()) counts the sockets
//     held, those subscribed and visible, the tick and the seq;
//   - with the only subscriber hidden the tick is gone and nothing is sent (a
//     terminal created then reaches nobody; a socket hidden before it
//     subscribes gets no full frame); turning visible resyncs with a full frame
//     at a later seq;
//   - a second visible socket is unaffected by the first going hidden or
//     visible again: it keeps its deltas and gets no extra full frame;
//   - SIGTERM: {type:"shutdown", bootId}, then close 1012 with reason
//     `server restart <bootId>` on every events socket.
//   - 5.19, the push topics (the requests plugin on through REQUESTS=1, slack
//     on by default): ready offers `requests` and `slack`; a subscribe answers
//     each one's full marker (seq, no data), also on a hidden socket; a
//     request change (POST /api/requests/<id>/complete on a planted fixture)
//     reaches every subscribed socket, hidden too, as {type:"requests", seq:
//     marker+1, payload} with payload = the SSE `change` event's data; a Slack
//     change (PATCH integrations.slack.enabled true then false: the runtime
//     stop's broadcast, nothing upstream) as {type:"slack", seq, payload} =
//     the SSE `slack-changed` data (same changedAt), seq +1 each; subscribing
//     again answers a marker at the current seq; sockets not subscribed to
//     them get none; both deprecated SSE routes still answer and still send;
//     /api/diagnostics events counts each topic's seq and subscribers; after a
//     restart with both plugins off, ready offers `terminals` only and a
//     subscribe names both topics unknown.
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { bootProbeServer, check, finish, requireNeeds, scaledMs, sleep, waitFor } from "./probe-lib.mjs";

requireNeeds(["zsh"]);

const TICK_NAME = "events terminals";
const QUIET_MS = 2500;

function openEvents(port, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events/socket`, { headers });
    const client = { ws, frames: [], close: null };
    client.closed = new Promise((done) =>
      ws.once("close", (code, reason) => {
        client.close = { code, reason: String(reason) };
        done(client.close);
      }));
    ws.on("message", (data) => {
      try {
        client.frames.push({ at: Date.now(), ...JSON.parse(String(data)) });
      } catch {
        client.frames.push({ at: Date.now(), type: "unparsed" });
      }
    });
    client.send = (msg) => ws.send(JSON.stringify(msg));
    ws.once("open", () => {
      ws.on("error", () => {});
      resolve(client);
    });
    ws.once("error", reject);
  });
}

// The status the upgrade got: 101 when it opened, else the refusal's.
function upgradeStatus(port, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events/socket`, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      resolve("timeout");
    }, scaledMs(5000));
    ws.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      resolve(res.statusCode);
      res.resume();
      ws.terminate();
    });
    ws.once("open", () => {
      clearTimeout(timer);
      ws.close();
      resolve(101);
    });
    ws.once("error", () => {
      clearTimeout(timer);
      resolve("error");
    });
  });
}

// A Server-Sent Events reader: status, content type and each event's name and data.
async function openSse(port, route) {
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    headers: { accept: "text/event-stream" }, signal: controller.signal,
  });
  const stream = { status: response.status, type: response.headers.get("content-type") || "", events: [], controller };
  if (!response.body) return stream;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const lines = buffer.slice(0, index).split("\n");
          buffer = buffer.slice(index + 2);
          const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
          const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
          if (event) stream.events.push({ event, data });
        }
      }
    } catch {
      // Aborted at teardown, or ended by the server.
    }
  })();
  return stream;
}

const terminalsFrames = (client, from = 0) => client.frames.slice(from).filter((f) => f.type === "terminals");
const frameAfter = (client, from, predicate, label, timeoutMs = 8000) =>
  waitFor(() => client.frames.slice(from).find(predicate), { timeoutMs, label });

// Waits until `client` has had no terminals frame for QUIET_MS (bounded).
async function settle(client, maxMs = 20000) {
  const deadline = Date.now() + scaledMs(maxMs);
  for (;;) {
    const last = terminalsFrames(client).at(-1)?.at ?? 0;
    if (Date.now() - last >= scaledMs(QUIET_MS)) return true;
    if (Date.now() > deadline) return false;
    await sleep(200);
  }
}

// The inventory a client holds after applying its terminals frames in order.
function applyFrames(client) {
  let inventory = new Map();
  for (const frame of terminalsFrames(client)) {
    if (frame.full) {
      inventory = new Map(frame.terminals.map((t) => [t.id, t]));
      continue;
    }
    for (const t of frame.changed) inventory.set(t.id, t);
    for (const id of frame.removed) inventory.delete(id);
  }
  return [...inventory.values()];
}

// Every delta is the previous frame's seq + 1 (a full frame resets the base).
function seqGaps(client) {
  const gaps = [];
  let last = null;
  for (const frame of terminalsFrames(client)) {
    if (!frame.full && last !== null && frame.seq !== last + 1) gaps.push(`${last}->${frame.seq}`);
    last = frame.seq;
  }
  return gaps;
}

const sorted = (value) => JSON.stringify(value, (_k, v) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);

// The notification test seam drives a terminal's activity directly
// (_test/agent-activity); OS alerts stay off.
// REQUESTS=1: the requests plugin (shell-only flag, blank in probe-lib) and so
// its push topic; slack is on by default (its liveSetting) with no credential.
const h = await bootProbeServer({
  env: { REPORT_VIEWER_NOTIF: "1", REPORT_VIEWER_NOTIF_TEST: "1", REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_REQUESTS: "1" },
});
const base = `http://127.0.0.1:${h.port}`;
const getJson = async (route) => (await fetch(`${base}${route}`)).json();
const tickTimer = async () => (await getJson("/api/diagnostics")).timers?.find((t) => t.name === TICK_NAME) ?? null;
const eventsStats = async () => (await getJson("/api/diagnostics")).events ?? null;
// The upgrade checks' sockets close as they go: their detach may trail.
const statsMatch = (want) =>
  waitFor(async () => {
    const got = await eventsStats();
    return Boolean(got) && want(got);
  }, { timeoutMs: 3000, intervalMs: 200, label: "diagnostics events" }).catch(() => false);
const clients = [];
const streams = [];
const pushTypes = new Set(["requests", "slack"]);
const pushFrames = (client, topic, from = 0) => client.frames.slice(from).filter((f) => f.type === topic);
// Every frame of `topic` after its first full marker is the previous one's seq + 1.
function pushGaps(client, topic) {
  const gaps = [];
  let last = null;
  for (const frame of pushFrames(client, topic)) {
    if (!frame.full && last !== null && frame.seq !== last + 1) gaps.push(`${last}->${frame.seq}`);
    last = frame.seq;
  }
  return gaps;
}
try {
  console.log("probe-events-socket");
  const config = await getJson("/api/config");
  check("/api/config.eventsSocket is true", config.eventsSocket === true, String(config.eventsSocket));

  // --- the trust wall on the upgrade -----------------------------------------
  const foreign = await upgradeStatus(h.port, { Origin: "http://evil.example" });
  const nullOrigin = await upgradeStatus(h.port, { Origin: "null" });
  const own = await upgradeStatus(h.port, { Origin: `http://127.0.0.1:${h.port}` });
  check("a foreign Origin is refused at the upgrade (403)", foreign === 403, String(foreign));
  check("Origin: null is refused at the upgrade (403)", nullOrigin === 403, String(nullOrigin));
  check("the app's own Origin is admitted (101)", own === 101, String(own));

  // --- ready, ping, subscribe, the full frame --------------------------------
  const t1 = await h.createTerminal();
  const a = await openEvents(h.port);
  clients.push(a);
  const ready = await frameAfter(a, 0, (f) => f.type === "ready", "ready");
  check("ready carries this boot's id and offers terminals",
    ready.bootId === config.bootId && Array.isArray(ready.topics) && ready.topics.includes("terminals"), JSON.stringify(ready));
  check("no terminals frame before subscribe", terminalsFrames(a).length === 0);
  a.send({ type: "ping" });
  const pong = await frameAfter(a, 0, (f) => f.type === "pong", "pong").catch(() => null);
  check("ping -> pong", Boolean(pong));

  let mark = a.frames.length;
  a.send({ type: "subscribe", topics: ["terminals", "no-such-topic"] });
  const subscribed = await frameAfter(a, mark, (f) => f.type === "subscribed", "subscribed");
  check("subscribe answers the topics held and the unknown ones",
    sorted(subscribed.topics) === sorted(["terminals"]) && sorted(subscribed.unknown) === sorted(["no-such-topic"]), JSON.stringify(subscribed));
  const full = await frameAfter(a, mark, (f) => f.type === "terminals" && f.full, "first full frame");
  check("a full frame follows, with a seq and the existing terminal",
    Number.isInteger(full.seq) && full.seq >= 1 && full.terminals.some((t) => t.id === t1.id), `seq ${full.seq}`);
  check("/api/diagnostics events: one socket, subscribed and visible, the tick on, the seq from the frame on",
    await statsMatch((e) => e.connections === 1 && e.terminalsSubscribers === 1 && e.ticking === true && e.seq?.terminals >= full.seq),
    JSON.stringify(await eventsStats()));

  // --- deltas: a new terminal, a changed one, a removed one ------------------
  mark = a.frames.length;
  const t2 = await h.createTerminal();
  const added = await frameAfter(a, mark, (f) => f.type === "terminals" && !f.full && f.changed.some((t) => t.id === t2.id), "delta with the new terminal");
  check("a new terminal arrives in a delta's changed (full summary, alive)",
    added.changed.find((t) => t.id === t2.id)?.alive === true && Array.isArray(added.removed), `seq ${added.seq}`);

  // The shell's own activity machine may settle `waiting` back before a tick
  // samples it (seen under load); a state shorter than a tick is not pushed, as
  // the 1.5 s poll could not see it either, so the seam is driven up to 3 times.
  let drive = null;
  let waiting = null;
  for (let attempt = 0; attempt < 3 && !waiting; attempt += 1) {
    mark = a.frames.length;
    drive = await fetch(`${base}/api/notifications/_test/agent-activity`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: t1.id, state: "waiting" }),
    });
    waiting = await frameAfter(a, mark,
      (f) => f.type === "terminals" && !f.full && f.changed.some((t) => t.id === t1.id && t.activity?.state === "waiting"),
      "delta with the waiting terminal").catch(() => null);
  }
  check("a changed terminal (its activity set to waiting) arrives in a delta's changed", drive.ok && Boolean(waiting),
    `seam ${drive.status}`);

  mark = a.frames.length;
  await h.deleteTerminal(t2.id);
  const gone = await frameAfter(a, mark, (f) => f.type === "terminals" && !f.full && f.removed.includes(t2.id), "delta with the removed terminal").catch(() => null);
  check("a closed terminal arrives in a delta's removed", Boolean(gone) && !gone.changed.some((t) => t.id === t2.id));

  check("the inventory settles (no frame for 2.5 s)", await settle(a));
  let same = false;
  let detail = "";
  for (let attempt = 0; attempt < 3 && !same; attempt += 1) {
    const listed = (await getJson("/api/terminals")).terminals;
    const held = applyFrames(a);
    same = listed.length === held.length && listed.every((t, i) => sorted(t) === sorted(held[i]));
    detail = `GET ${listed.map((t) => t.id).join(",")} vs frames ${held.map((t) => t.id).join(",")}`;
    if (!same) await settle(a);
  }
  check("the frames applied in order equal GET /api/terminals (objects and order)", same, detail);

  // --- nothing changed: nothing sent, while the tick runs --------------------
  const runsBefore = (await tickTimer())?.runs;
  mark = a.frames.length;
  await sleep(scaledMs(3500));
  const runsAfter = (await tickTimer())?.runs;
  check("nothing changed: no terminals frame in 3.5 s", terminalsFrames(a, mark).length === 0,
    `${terminalsFrames(a, mark).length} frame(s)`);
  check("…while the 1 s tick ran (its runs rose in /api/diagnostics)",
    Number.isInteger(runsBefore) && runsAfter - runsBefore >= 2, `${runsBefore} -> ${runsAfter}`);

  // --- hidden: no tick, no frames; a full resync on visible ------------------
  const lastSeq = terminalsFrames(a).at(-1).seq;
  mark = a.frames.length;
  a.send({ type: "visibility", hidden: true });
  const tickGone = await waitFor(async () => (await tickTimer()) === null, { timeoutMs: 3000, label: "tick gone" }).catch(() => false);
  check("the only subscriber hidden: the tick is gone", tickGone === true);
  const c = await openEvents(h.port);
  clients.push(c);
  c.send({ type: "visibility", hidden: true });
  c.send({ type: "subscribe", topics: ["terminals"] });
  const t3 = await h.createTerminal();
  await sleep(scaledMs(QUIET_MS));
  check("a hidden subscriber gets no terminals frame (a terminal created meanwhile)", terminalsFrames(a, mark).length === 0,
    `${terminalsFrames(a, mark).length} frame(s)`);
  check("a socket hidden before it subscribes gets subscribed but no full frame",
    c.frames.some((f) => f.type === "subscribed") && terminalsFrames(c).length === 0);
  check("still no tick with only hidden subscribers", (await tickTimer()) === null);
  check("/api/diagnostics events: two sockets, none wanting terminals frames, no tick",
    await statsMatch((e) => e.connections === 2 && e.terminalsSubscribers === 0 && e.ticking === false), JSON.stringify(await eventsStats()));

  mark = a.frames.length;
  a.send({ type: "visibility", hidden: false });
  const resync = await frameAfter(a, mark, (f) => f.type === "terminals", "resync frame");
  check("turning visible resyncs with a full frame holding what changed meanwhile",
    resync.full === true && resync.terminals.some((t) => t.id === t3.id) && resync.seq > lastSeq, `seq ${lastSeq} -> ${resync.seq}`);
  check("the tick is back once a subscriber is visible", Boolean(await tickTimer()));

  // --- a second visible socket is unaffected by the first's visibility --------
  const b = await openEvents(h.port);
  clients.push(b);
  b.send({ type: "subscribe", topics: ["terminals"] });
  await frameAfter(b, 0, (f) => f.type === "terminals" && f.full, "b's full frame");
  await settle(b);
  const markA = a.frames.length;
  const markB = b.frames.length;
  a.send({ type: "visibility", hidden: true });
  await sleep(300);
  const t4 = await h.createTerminal();
  const bDelta = await frameAfter(b, markB, (f) => f.type === "terminals" && f.changed?.some((t) => t.id === t4.id), "b's delta").catch(() => null);
  check("b, visible, gets the delta while a is hidden", Boolean(bDelta) && !bDelta.full);
  check("a, hidden, gets nothing meanwhile", terminalsFrames(a, markA).length === 0);
  const markB2 = b.frames.length;
  a.send({ type: "visibility", hidden: false });
  await frameAfter(a, markA, (f) => f.type === "terminals" && f.full, "a's second resync");
  await sleep(scaledMs(1500));
  check("b gets no full frame from a going hidden or visible again",
    terminalsFrames(b, markB).every((f) => !f.full) && terminalsFrames(b, markB2).every((f) => !f.full));
  check("every delta on a and b is the previous frame's seq + 1", seqGaps(a).length === 0 && seqGaps(b).length === 0,
    JSON.stringify({ a: seqGaps(a), b: seqGaps(b) }));

  // --- 5.19: the push topics (requests, slack) --------------------------------
  check("ready offers the requests and slack push topics after terminals (both plugins on)",
    ready.topics[0] === "terminals" && ready.topics.includes("requests") && ready.topics.includes("slack"), JSON.stringify(ready.topics));
  const sseRequests = await openSse(h.port, "/api/requests/events");
  const sseSlack = await openSse(h.port, "/api/slack/notifications/stream");
  streams.push(sseRequests, sseSlack);
  const sseConnected = await waitFor(() => sseRequests.events.some((e) => e.event === "connected")
    && sseSlack.events.some((e) => e.event === "connected"), { timeoutMs: 5000, label: "SSE connected" }).catch(() => false);
  check("the deprecated SSE routes still answer: 200 text/event-stream, then `connected`",
    sseRequests.status === 200 && sseSlack.status === 200 && sseRequests.type.startsWith("text/event-stream")
      && sseSlack.type.startsWith("text/event-stream") && sseConnected === true,
    JSON.stringify({ requests: [sseRequests.status, sseRequests.type], slack: [sseSlack.status, sseSlack.type] }));

  const p = await openEvents(h.port);
  const q = await openEvents(h.port);
  clients.push(p, q);
  q.send({ type: "visibility", hidden: true });
  for (const client of [p, q]) client.send({ type: "subscribe", topics: ["requests", "slack"] });
  const marker = async (client, topic, label) => frameAfter(client, 0, (f) => f.type === topic && f.full === true, label);
  const pReqFull = await marker(p, "requests", "p's requests marker");
  const pSlackFull = await marker(p, "slack", "p's slack marker");
  const qReqFull = await marker(q, "requests", "q's requests marker").catch(() => null);
  const qSlackFull = await marker(q, "slack", "q's slack marker").catch(() => null);
  const pSubscribed = p.frames.find((f) => f.type === "subscribed");
  const bare = (f) => JSON.stringify(Object.keys(f).filter((k) => k !== "at").sort()) === JSON.stringify(["full", "seq", "type"]);
  check("subscribe holds both push topics and answers each one's full marker: {type, seq, full:true}, no data",
    sorted(pSubscribed?.topics) === sorted(["requests", "slack"]) && pSubscribed?.unknown?.length === 0
      && Number.isInteger(pReqFull.seq) && Number.isInteger(pSlackFull.seq) && bare(pReqFull) && bare(pSlackFull),
    JSON.stringify({ pSubscribed, pReqFull, pSlackFull }));
  check("a hidden socket's subscribe gets the markers too (push topics ignore visibility), at the same seqs",
    qReqFull?.seq === pReqFull.seq && qSlackFull?.seq === pSlackFull.seq, JSON.stringify({ qReqFull, qSlackFull }));
  check("a push subscribe starts no terminals frame", terminalsFrames(p).length === 0 && terminalsFrames(q).length === 0);

  // A request change: a planted fixture (a finished request: nothing runs),
  // then Mark complete, whose broadcast is the change.
  const requestId = "req_fx519_c0ffee";
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(h.stateDir, "requests"), { recursive: true });
  fs.writeFileSync(path.join(h.stateDir, "requests", `${requestId}.json`), JSON.stringify({
    id: requestId, title: "Fixture request", kind: "feature", status: "failed", createdAt: now, updatedAt: now,
    needsRestart: false, thread: [], runs: [], mergedCommits: [],
  }));
  const pushMarkA = a.frames.length;
  const pushMarkB = b.frames.length;
  const completed = await fetch(`${base}/api/requests/${requestId}/complete`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ complete: true }),
  });
  const pReq = await frameAfter(p, 0, (f) => f.type === "requests" && !f.full, "p's requests frame").catch(() => null);
  const qReq = await frameAfter(q, 0, (f) => f.type === "requests" && !f.full, "q's requests frame").catch(() => null);
  const sseChange = await waitFor(() => sseRequests.events.find((e) => e.event === "change"), { timeoutMs: 5000, label: "SSE change" })
    .catch(() => null);
  check("a request change reaches a subscribed socket as {type:\"requests\", seq: marker + 1, payload: {requestId}}",
    completed.ok && pReq?.seq === pReqFull.seq + 1 && sorted(pReq?.payload) === sorted({ requestId }), JSON.stringify({ status: completed.status, pReq }));
  check("…its payload is exactly the SSE `change` event's data, which the stream still sends",
    Boolean(sseChange) && sorted(pReq?.payload) === sorted(JSON.parse(sseChange.data)), JSON.stringify(sseChange));
  check("a hidden subscribed socket still gets the push frame (same seq, same payload)",
    qReq?.seq === pReq?.seq && sorted(qReq?.payload) === sorted(pReq?.payload), JSON.stringify(qReq));

  // A Slack change with nothing upstream: turning Slack off at runtime stops
  // its workers and broadcasts (the slack plugin's runtime.stop); on first, so
  // the off is a change whatever the seeded setting said (unconfigured, the on
  // starts nothing and broadcasts nothing).
  const patchSlack = (enabled) => fetch(`${base}/api/settings`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ "integrations.slack.enabled": enabled }),
  });
  const slackMark = sseSlack.events.length;
  const pSlackMark = p.frames.length;
  const onRes = await patchSlack(true);
  const offRes = await patchSlack(false);
  const pSlack = await frameAfter(p, pSlackMark, (f) => f.type === "slack" && !f.full, "p's slack frame").catch(() => null);
  const sseSlackChanged = await waitFor(() => sseSlack.events.slice(slackMark).find((e) => e.event === "slack-changed"
    && JSON.parse(e.data).changedAt === pSlack?.payload?.changedAt), { timeoutMs: 5000, label: "SSE slack-changed" }).catch(() => null);
  const qSlack = await frameAfter(q, 0, (f) => f.type === "slack" && !f.full && f.payload?.changedAt === pSlack?.payload?.changedAt,
    "q's slack frame").catch(() => null);
  check("a Slack change reaches a subscribed socket as {type:\"slack\", seq, payload: {changedAt, conversations}}",
    onRes.ok && offRes.ok && Boolean(pSlack) && typeof pSlack.payload?.changedAt === "string" && Array.isArray(pSlack.payload?.conversations),
    JSON.stringify({ on: onRes.status, off: offRes.status, pSlack }));
  check("…its payload is exactly the SSE `slack-changed` data (the same changedAt), which the stream still sends",
    Boolean(sseSlackChanged) && sorted(pSlack?.payload) === sorted(JSON.parse(sseSlackChanged.data)), JSON.stringify(sseSlackChanged));
  check("…a hidden subscribed socket gets it too", qSlack?.seq === pSlack?.seq, JSON.stringify(qSlack));
  check("the first slack frame after the marker is its seq + 1, and every push frame is the previous one's + 1",
    pushFrames(p, "slack").find((f) => !f.full)?.seq === pSlackFull.seq + 1
      && ["requests", "slack"].every((topic) => pushGaps(p, topic).length === 0 && pushGaps(q, topic).length === 0),
    JSON.stringify({ slackFull: pSlackFull.seq, p: { requests: pushGaps(p, "requests"), slack: pushGaps(p, "slack") } }));

  const resubMark = p.frames.length;
  p.send({ type: "subscribe", topics: ["requests"] });
  const reFull = await frameAfter(p, resubMark, (f) => f.type === "requests" && f.full === true, "p's second requests marker").catch(() => null);
  check("subscribing again answers a marker at the current seq (the resync)", reFull?.seq === pReq?.seq && bare(reFull),
    JSON.stringify({ reFull, last: pReq?.seq }));
  check("sockets not subscribed to them (a and b: terminals only) get no requests or slack frame",
    a.frames.slice(pushMarkA).every((f) => !pushTypes.has(f.type)) && b.frames.slice(pushMarkB).every((f) => !pushTypes.has(f.type)));
  check("/api/diagnostics events: each push topic's seq and its two subscribers (one hidden)",
    await statsMatch((e) => e.subscribers?.requests === 2 && e.subscribers?.slack === 2
      && e.seq?.requests === pReq?.seq && e.seq?.slack >= pSlack?.seq), JSON.stringify(await eventsStats()));
  for (const stream of streams) stream.controller.abort();

  // --- SIGTERM: shutdown frame, then 1012 ------------------------------------
  const closes = Promise.all([a.closed, b.closed]);
  await h.stop();
  await Promise.race([closes, sleep(scaledMs(5000))]);
  const reason = `server restart ${config.bootId}`;
  check("SIGTERM closes every events socket with 1012 and `server restart <bootId>`",
    [a, b].every((client) => client.close?.code === 1012 && client.close?.reason === reason),
    JSON.stringify([a.close, b.close]));
  check("…after a {type:\"shutdown\", bootId} frame",
    [a, b].every((client) => client.frames.some((f) => f.type === "shutdown" && f.bootId === config.bootId)));

  // --- 5.19: both plugins off, their topics unknown ---------------------------
  await h.start({ REPORT_VIEWER_REQUESTS: "", SCRIPTORIUM_SLACK: "0" });
  const offConfig = await getJson("/api/config");
  const offState = Object.fromEntries((offConfig.plugins || []).map((plugin) => [plugin.id, plugin.state]));
  const off = await openEvents(h.port);
  clients.push(off);
  const offReady = await frameAfter(off, 0, (f) => f.type === "ready", "ready (plugins off)");
  off.send({ type: "subscribe", topics: ["requests", "slack"] });
  const offSubscribed = await frameAfter(off, 0, (f) => f.type === "subscribed", "subscribed (plugins off)");
  await sleep(300);
  check("restarted with both plugins off: ready offers terminals only",
    offState.requests === "off" && offState.slack === "off" && sorted(offReady.topics) === sorted(["terminals"]),
    JSON.stringify({ offState, topics: offReady.topics }));
  check("…and a subscribe names requests and slack unknown, with no marker",
    offSubscribed.topics.length === 0 && sorted(offSubscribed.unknown) === sorted(["requests", "slack"])
      && off.frames.every((f) => !pushTypes.has(f.type)), JSON.stringify(offSubscribed));
} catch (error) {
  // A wait that timed out (a frame that never came) fails the run by name.
  check("the probe ran to its end", false, error?.message || String(error));
} finally {
  for (const stream of streams) stream.controller.abort();
  for (const client of clients) {
    try {
      client.ws.terminate();
    } catch {
      /* already closed */
    }
  }
  await h.shutdown();
}
finish("probe-events-socket");
