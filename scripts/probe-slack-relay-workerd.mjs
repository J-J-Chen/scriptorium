#!/usr/bin/env node
// scripts/probe-slack-relay-workerd.mjs — the Slack events relay END TO END
// against REAL workerd (docs/agents/slack.md "Slack events relay";
// cloudflare/slack-relay/README.md). The relay Worker runs under `wrangler dev`
// in LOCAL mode (no Cloudflare account; a temp copy with fictional secrets,
// slack-relay-probe-lib.mjs); a real isolated report-viewer (bootProbeServer,
// temp state dir, a mocked Slack Web API) connects to it with
// SLACK_RELAY_URL/SLACK_RELAY_TOKEN; the probe plays Slack and POSTs correctly
// signed event_callback bodies to /slack/events. Pins:
//   - the Worker's edge: a forged signature, a stale timestamp, a wrong bearer
//     and a token in the URL are refused; nothing they sent is buffered;
//   - setup's Request URL self-test (scripts/slack-relay.sh signing-secret
//     with a loopback --url: real node HMAC + curl, no wrangler): the secret
//     workerd holds comes back Verified, another one fails with the 401
//     diagnosis, nothing entered checks /relay/health only;
//   - a live event becomes a card within ~1s, and the laptop's ACK deletes the
//     record (health buffered -> 0, also through scripts/slack-relay.sh status);
//     the laptop heartbeat (protocol + app ping) keeps a quiet link to workerd
//     alive under a 1.2s dead timeout;
//   - a Slack retry of an ACKed event is relayed again and deduped by the
//     laptop (no second read); a retry of a still-buffered one is a no-op;
//   - laptop down: events buffer; on reconnect they replay in seq order with
//     replay:true, and the catch-up read builds their cards;
//   - an ACK lost on the wire: the record is re-sent with the same envelope_id
//     on the next connection and deduped;
//   - lid-closed sleep: the half-open link is detected by the heartbeat and a
//     burst of 600 buffered events replays in order for a bounded, small
//     number of Web API calls;
//   - a second consumer replaces the laptop (4000 "replaced") and the laptop
//     holds its reconnect back; a wrong token is refused (401) and never logged.
// The order/ACK-loss/sleep phases run through a transparent WebSocket tap (it
// records frames and can drop an ACK or go half-open); the others connect the
// laptop to workerd directly.
//
// MANUAL, not in a default runner: needs the Worker's pinned wrangler,
// `(cd cloudflare/slack-relay && npm ci)` (a download). ~25s.
// Hygiene: wrangler (and its workerd), the probe server and every temp file
// live under rv- temp dirs that teardown pkills and removes (tmpDir's reap is
// the backstop). All ids, names, hosts and secrets are fictional.
// Run: node scripts/probe-slack-relay-workerd.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

import { bootNotifServer, check, connectNotif, finish, sleep } from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";
import { killProcessesUnder, processesUnder } from "./probe-sweep.mjs";
import { bootMockSlackWorld, bootRelayWrangler, requireWrangler, slackSignedHeaders, writeFakeClock } from "./slack-relay-probe-lib.mjs";

const USER_TOKEN = "xoxp-workerd-probe-not-a-secret";
const SIGNING_SECRET = "fictional-workerd-probe-signing-secret";
const WRONG_SIGNING_SECRET = "fictional-not-the-workerd-signing-secret";
const RELAY_TOKEN = "0a1b2c3d4e5f6a7b".repeat(4);
const WRONG_TOKEN = "badc0ffee0ddf00d".repeat(4);
const APP_ID = "AWORKERDPROBE";
const TEAM_ID = "TWORKERD01";
const VIEWER_ID = "UWORKERDSELF";
const SENDER_ID = "UWORKERDSEND";
const HEARTBEAT_MS = 300;
const DEAD_MS = 1_200;
const LIVE_CARD_BUDGET_MS = 1_500; // "within ~1s", with headroom for a loaded box
const DOWNTIME_EVENTS = 30;
const DOWNTIME_DMS = 6;
const BURST_EVENTS = 600;
const BURST_DMS = 40;
const BURST_THREADS = 10;
const BURST_CHANNEL = "CWORKERDBURST";
const DEADLINE_MS = 8_000;
const CONNECTED_LINE = "Slack events relay connected.";
const RELAY_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "slack-relay.sh");

requireWrangler("probe-slack-relay-workerd");

const tmp = tmpDir("relay-workerd", { reap: true });

async function waitUntil(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await sleep(25);
  }
  return true;
}

let eventCounter = 0;
function eventBody(channel, ts, { text = "workerd probe message", threadTs = null, channelType = "im" } = {}) {
  eventCounter += 1;
  return {
    token: "fictional-verification-token",
    team_id: TEAM_ID,
    api_app_id: APP_ID,
    type: "event_callback",
    event_id: `EvWORKERD${String(eventCounter).padStart(6, "0")}`,
    event_time: Math.floor(Number(ts)),
    authorizations: [{ team_id: TEAM_ID, user_id: VIEWER_ID, is_bot: false }],
    event: {
      type: "message", team: TEAM_ID, channel, channel_type: channelType, user: SENDER_ID, text, ts, event_ts: ts,
      ...(threadTs ? { thread_ts: threadTs } : {}),
    },
  };
}

// --- the probe as Slack, and as an operator of the Worker ------------------------
function relayEdge(base) {
  return {
    // POST /slack/events, signed like Slack (or not: secret/timestamp overrides).
    async slackPost(body, { secret = SIGNING_SECRET, timestamp, headers = {} } = {}) {
      const raw = JSON.stringify(body);
      const res = await fetch(`${base}/slack/events`, {
        method: "POST",
        headers: { ...slackSignedHeaders(raw, secret, { timestamp }), ...headers },
        body: raw,
      });
      return { status: res.status, text: await res.text() };
    },
    async health(token = RELAY_TOKEN) {
      const res = await fetch(`${base}/relay/health`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      const text = await res.text();
      try {
        return { status: res.status, json: JSON.parse(text), text };
      } catch {
        return { status: res.status, json: null, text };
      }
    },
    // A consumer of our own, straight to workerd. Resolves { ws, frames, closed }
    // or rejects with the refused upgrade's HTTP status.
    openConsumer({ token = RELAY_TOKEN, query = "" } = {}) {
      const frames = [];
      const ws = new WebSocket(`ws${base.slice(4)}/relay/connect${query}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      const closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: String(reason) })));
      ws.on("message", (data) => frames.push(JSON.parse(String(data))));
      return new Promise((resolve, reject) => {
        ws.on("open", () => resolve({ ws, frames, closed }));
        ws.on("unexpected-response", (req, res) => {
          req.destroy();
          reject(new Error(String(res.statusCode)));
        });
        ws.on("error", reject);
      });
    },
  };
}

// The setup script's real `status` (no --dry-run): it reads the relay pair from
// an env file (a temp one here, never .env.local) and curls /relay/health with
// the bearer on stdin. Nothing in it reaches Cloudflare.
function relayScriptStatus(token) {
  const envFile = path.join(tmp, "status.env.local");
  fs.writeFileSync(envFile, `OTHER_FLAG=keep\nSLACK_RELAY_URL=${wrangler.wsUrl}\nSLACK_RELAY_TOKEN=${token}\n`, { mode: 0o600 });
  const res = spawnSync("bash", [RELAY_SCRIPT, "status"], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, SLACK_RELAY_ENV_FILE: envFile, SLACK_RELAY_URL: "", SLACK_RELAY_TOKEN: "" },
  });
  return { code: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

// signing-secret's self-test (the one setup runs after its deploy), for real
// against workerd. The --url is loopback (a local wrangler dev), so nothing is
// set on any account: npx/wrangler are shims that fail, and must never run.
// Its 60 s / 5 min windows run on a fake clock (writeFakeClock: `date +%s`
// starts at the real time, only its `sleep` moves it), so a 401 run takes
// seconds; workerd checks each try's timestamp against the real clock.
let selfTestClock = null;
function relayScriptSelfTest(input) {
  const shims = path.join(tmp, "selftest-shims");
  const calls = path.join(tmp, "selftest-calls.log");
  fs.mkdirSync(shims, { recursive: true });
  for (const name of ["npx", "wrangler"]) {
    fs.writeFileSync(path.join(shims, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\nexit 97\n`, { mode: 0o755 });
  }
  selfTestClock ??= writeFakeClock(path.join(tmp, "selftest-clock"));
  selfTestClock.reset();
  fs.rmSync(calls, { force: true });
  const envFile = path.join(tmp, "selftest.env.local");
  fs.writeFileSync(envFile, "OTHER_FLAG=keep\n", { mode: 0o600 });
  const env = { ...process.env, PATH: `${shims}:${selfTestClock.dir}:${process.env.PATH}`, SLACK_RELAY_ENV_FILE: envFile };
  for (const key of Object.keys(env)) if (/^(CLOUDFLARE_|CF_|SLACK_RELAY_(URL|TOKEN)$)/.test(key)) delete env[key];
  const res = spawnSync("bash", [RELAY_SCRIPT, "signing-secret", "--url", wrangler.base], { encoding: "utf8", input, timeout: 60_000, env });
  return {
    code: res.status,
    out: `${res.stdout || ""}${res.stderr || ""}`,
    wranglerCalls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "",
    sleeps: selfTestClock.sleeps(),
  };
}

// --- a transparent WebSocket tap between the laptop server and workerd ---------
// Forwards the upgrade's Authorization header, text frames both ways, the
// laptop's protocol pings (workerd answers them) and close codes, and records
// every relay -> laptop frame and every laptop ACK. dropNextAck() loses one ACK
// on the wire; cut() is a network drop; sleep() makes every open link half-open
// (nothing forwarded either way, no close on either side) and fails new
// connections until wake(): a laptop that closed its lid.
const SENDABLE_CLOSE = (code) => (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);

async function bootRelayTap(upstreamPort) {
  const links = []; // { id, laptop, upstream, stalled, frames: [], acks: [] }
  let asleep = false;
  let dropNext = false;
  const wss = new WebSocketServer({ noServer: true, autoPong: false, perMessageDeflate: false });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  function attach(link, laptop) {
    link.laptop = laptop;
    for (const text of link.pending.splice(0)) laptop.send(text);
    laptop.on("message", (data) => {
      if (link.stalled) return;
      const text = String(data);
      let envelopeId = null;
      try {
        envelopeId = JSON.parse(text)?.envelope_id ?? null;
      } catch {
        /* not JSON: forwarded as is */
      }
      if (envelopeId) {
        const dropped = dropNext;
        dropNext = false;
        link.acks.push({ envelopeId, dropped, at: Date.now() });
        if (dropped) return;
      }
      link.upstream.send(text);
    });
    laptop.on("ping", (data) => {
      if (!link.stalled) link.upstream.ping(data);
    });
    laptop.on("close", () => {
      if (link.stalled) return;
      try {
        link.upstream.close(1000);
      } catch {
        /* already closed */
      }
    });
    laptop.on("error", () => {});
  }

  function relayFrame(link, text) {
    if (link.stalled) return;
    try {
      link.frames.push(JSON.parse(text));
    } catch {
      link.frames.push({ unparsed: text });
    }
    if (link.laptop) link.laptop.send(text);
    else link.pending.push(text);
  }

  server.on("upgrade", (req, socket, head) => {
    if (asleep) {
      socket.destroy();
      return;
    }
    const link = { id: links.length + 1, laptop: null, stalled: false, pending: [], frames: [], acks: [], status: null, upstreamClose: null };
    links.push(link);
    const upstream = new WebSocket(`ws://127.0.0.1:${upstreamPort}${req.url}`, {
      headers: { authorization: req.headers.authorization || "" },
      perMessageDeflate: false,
      autoPong: false,
    });
    link.upstream = upstream;
    upstream.on("message", (data) => relayFrame(link, String(data)));
    upstream.on("pong", (data) => {
      if (!link.stalled && link.laptop) link.laptop.pong(data);
    });
    upstream.on("unexpected-response", (upReq, res) => {
      link.status = res.statusCode;
      upReq.destroy();
      socket.end(`HTTP/1.1 ${res.statusCode} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    upstream.on("error", () => {
      if (!link.laptop) socket.destroy();
    });
    upstream.on("open", () => {
      link.status = 101;
      wss.handleUpgrade(req, socket, head, (laptop) => attach(link, laptop));
    });
    upstream.on("close", (code, reason) => {
      link.upstreamClose = { code, reason: String(reason) };
      if (link.stalled || !link.laptop) return;
      if (SENDABLE_CLOSE(code)) link.laptop.close(code, String(reason));
      else link.laptop.terminate();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    url: `ws://127.0.0.1:${port}/relay/connect`,
    links,
    opened: () => links.filter((l) => l.status === 101).length,
    current: () => links.filter((l) => l.status === 101 && !l.stalled).at(-1) || null,
    dropNextAck() {
      dropNext = true;
    },
    cut() {
      const link = this.current();
      link?.laptop?.terminate();
      link?.upstream?.terminate();
    },
    sleep() {
      asleep = true;
      for (const link of links) link.stalled = true;
    },
    wake() {
      asleep = false;
    },
    async close() {
      for (const link of links) {
        try {
          link.laptop?.terminate();
          link.upstream?.terminate();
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

// --- shared probe state -----------------------------------------------------------
let wrangler = null;
let edge = null;
let mock = null;
let tap = null;
let harness = null;
let client = null;
let logMark = 0; // harness log offset at the last (re)start

const logs = () => harness.logs();
const logsSinceStart = () => harness.logs().slice(logMark);
const countIn = (text, needle) => text.split(needle).length - 1;
const credentials = (url, token = RELAY_TOKEN) => ({ SLACK_API_TOKEN: USER_TOKEN, SLACK_RELAY_URL: url, SLACK_RELAY_TOKEN: token });

async function restartLaptop(env) {
  await client?.close().catch(() => {});
  client = null;
  logMark = harness.logs().length;
  await harness.restart(env);
}

async function connectClient() {
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [{ widgetId: "workerd-probe", criteria: { source: ["system", "slack"] }, toast: true }],
    focused: false,
  });
}

async function statusText() {
  return (await fetch(`http://127.0.0.1:${harness.port}/api/slack/messages/status`)).text();
}

async function delivery() {
  return JSON.parse(await statusText()).socketDelivery;
}

async function buffered() {
  return (await edge.health()).json?.buffered;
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

const conversationReads = () => mock.calls.filter((c) => c.method.startsWith("conversations.")).length;
const eventsOf = (link) => (link?.frames || []).filter((f) => f.type === "events_api");
const inSeqOrder = (frames) => frames.every((f, i) => f.envelope_id === `r${f.relay?.seq}` && (i === 0 || f.relay.seq > frames[i - 1].relay.seq));

// --- phases ---------------------------------------------------------------------------
async function edgePhase() {
  const challenge = await edge.slackPost({ type: "url_verification", challenge: "workerd-challenge" });
  check("signed url_verification -> 200 with the challenge", challenge.status === 200 && JSON.parse(challenge.text).challenge === "workerd-challenge");
  const probe = eventBody("DWORKERDEDGE", "1790000000.000100");
  const forged = await edge.slackPost(probe, { secret: "not-the-signing-secret" });
  const stale = await edge.slackPost(probe, { timestamp: Math.floor(Date.now() / 1000) - 600 });
  check("a forged signature -> 401", forged.status === 401, `${forged.status}`);
  check("a correctly signed body with a stale (10 min old) timestamp -> 401", stale.status === 401, `${stale.status}`);
  const anon = await edge.health(null);
  const wrongHealth = await edge.health(WRONG_TOKEN);
  check("health without, or with a wrong, bearer -> 200 'ok' and no details",
    anon.status === 200 && anon.text === "ok" && wrongHealth.status === 200 && wrongHealth.text === "ok");
  const refused = await Promise.allSettled([
    edge.openConsumer({ token: WRONG_TOKEN }),
    edge.openConsumer({ token: null, query: `?token=${RELAY_TOKEN}` }),
  ]);
  check("a WebSocket with a wrong bearer, or the token only in the URL -> 401",
    refused.every((r) => r.status === "rejected" && r.reason.message === "401"), refused.map((r) => r.reason?.message).join(","));
  const verified = relayScriptSelfTest(`${SIGNING_SECRET}\n`);
  check("setup's self-test (signing-secret, loopback --url): the secret workerd holds -> Verified, then the Request URL; no wrangler call",
    verified.code === 0 && verified.out.includes(`Verified: ${wrangler.base}/slack/events echoed a challenge`)
      && verified.out.indexOf("Verified:") < verified.out.indexOf(`Slack Request URL:  ${wrangler.base}/slack/events`)
      && verified.wranglerCalls === "" && !verified.out.includes(SIGNING_SECRET) && !verified.out.includes("activate --url http"),
    verified.out.split("\n").slice(-6).join(" | "));
  const mismatch = relayScriptSelfTest(`${WRONG_SIGNING_SECRET}\n`);
  check("...a secret workerd does not hold: 401 for the 60 s window (tries 5 s apart, 3 progress lines), exit 1, the different-secret diagnosis, the URL under a warning",
    mismatch.code === 1 && mismatch.out.includes("Self-test FAILED: HTTP 401 'invalid signature'") && mismatch.out.includes("holds a different Signing Secret")
      && mismatch.out.includes("refused the signed challenge for 60 s") && mismatch.sleeps.length === 12 && mismatch.sleeps.every((s) => s === "5")
      && (mismatch.out.match(/still trying after/g) || []).length === 3 && mismatch.out.includes("WARNING: the self-test FAILED")
      && mismatch.wranglerCalls === "" && !mismatch.out.includes(WRONG_SIGNING_SECRET),
    mismatch.out.split("\n").slice(-6).join(" | "));
  const reachable = relayScriptSelfTest("\n\n");
  check("...nothing entered: only GET /relay/health, workerd answers 'ok', nothing changed (exit 0)",
    reachable.code === 0 && reachable.out.includes(`Reachable (${wrangler.base}/relay/health: ok)`) && reachable.out.includes("Nothing changed"),
    reachable.out.split("\n").slice(-4).join(" | "));
  const health = await edge.health();
  check("nothing a refused request carried was buffered", health.json?.buffered === 0 && health.json?.connected === false, health.text);
}

async function directPhase() {
  await restartLaptop(credentials(wrangler.wsUrl));
  await connectClient();
  await waitUntil(async () => (await edge.health()).json?.connected === true, DEADLINE_MS, "laptop connected to workerd");
  await waitUntil(() => mock.count("auth.test") >= 1, DEADLINE_MS, "first catch-up read");
  await settleCalls();
  check("the laptop dials workerd with its bearer, not apps.connections.open",
    logsSinceStart().includes(`Slack realtime: events relay at ${wrangler.wsUrl} (Socket Mode unused).`) &&
      logsSinceStart().includes(CONNECTED_LINE) && mock.count("apps.connections.open") === 0);
  const firstText = await statusText();
  const first = JSON.parse(firstText).socketDelivery;
  check("status: transport relay, workerd's hello (version 1, nothing buffered)",
    first?.transport === "relay" && first.socket?.ready === true && first.relay?.hello?.version === 1 &&
      first.relay.hello.buffered === 0 && first.current?.lastNumConnections === 1,
    JSON.stringify(first?.relay));
  check("status never carries the relay token", !firstText.includes(RELAY_TOKEN));

  // A live event: Slack -> workerd -> the laptop's ws -> exact-target read -> card.
  const liveTs = mock.post("DWORKERDLIVE", { text: "Live through workerd" });
  const liveBody = eventBody("DWORKERDLIVE", liveTs, { text: "Live through workerd" });
  const card = client.waitFor((m) => m.type === "delta" && m.notification?.id === "slack:DWORKERDLIVE", DEADLINE_MS);
  const postedAt = Date.now();
  const posted = await edge.slackPost(liveBody);
  const delta = await card.catch((error) => ({ error }));
  const latencyMs = Date.now() - postedAt;
  check(`a live relay event becomes a card within ~1s (budget ${LIVE_CARD_BUDGET_MS}ms)`,
    posted.status === 200 && !delta.error && latencyMs <= LIVE_CARD_BUDGET_MS &&
      client.entities.get("slack:DWORKERDLIVE")?.raw?.latestTs === liveTs,
    `${latencyMs}ms${delta.error ? ` (${delta.error.message})` : ""}`);
  await waitUntil(async () => (await buffered()) === 0, DEADLINE_MS, "live ACK").catch(() => {});
  const acked = (await edge.health()).json;
  check("the laptop's ACK deleted the record (health buffered 0, lastAckAt after the POST)",
    acked?.buffered === 0 && acked.lastAckAt >= postedAt && acked.connected === true, JSON.stringify(acked));
  const status = relayScriptStatus(RELAY_TOKEN);
  check("scripts/slack-relay.sh status (its real curl path) prints workerd's health and never the token",
    status.code === 0 && /"connected": true/.test(status.out) && /"buffered": 0/.test(status.out) &&
      /"lastAckAt": "\d{4}-/.test(status.out) && !status.out.includes(RELAY_TOKEN),
    status.out.split("\n").slice(0, 4).join(" "));
  const refusedStatus = relayScriptStatus(WRONG_TOKEN);
  check("with a token the Worker refuses, status says so and exits 1, never printing it",
    refusedStatus.code === 1 && /refused the token/.test(refusedStatus.out) && !refusedStatus.out.includes(WRONG_TOKEN),
    `${refusedStatus.code}`);
  await settleCalls();

  // The real heartbeat against workerd's answers: no false stale verdicts.
  const connectsBefore = countIn(logsSinceStart(), CONNECTED_LINE);
  await sleep(DEAD_MS * 3);
  check(`the laptop heartbeat keeps a quiet link to workerd alive (${DEAD_MS}ms dead timeout, ${DEAD_MS * 3}ms idle)`,
    countIn(logsSinceStart(), CONNECTED_LINE) === connectsBefore && !/terminating stale socket/.test(logsSinceStart()) &&
      (await edge.health()).json?.connected === true);

  // Slack retries a delivery the relay already ACKed: stored anew, relayed, deduped.
  const readsBefore = conversationReads();
  const retry = await edge.slackPost(liveBody, { headers: { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" } });
  await waitUntil(async () => (await delivery()).current?.duplicates === 1, DEADLINE_MS, "retry deduped").catch(() => {});
  await sleep(500);
  check("a Slack retry of an ACKed event is relayed, ACKed and deduped by event_id, with no second read",
    retry.status === 200 && (await buffered()) === 0 && (await delivery()).current?.duplicates === 1 && conversationReads() === readsBefore);
}

async function downtimePhase() {
  await client?.close().catch(() => {});
  client = null;
  await harness.stop();
  await waitUntil(async () => (await edge.health()).json?.connected === false, DEADLINE_MS, "consumer gone").catch(() => {});
  const dms = Array.from({ length: DOWNTIME_DMS }, (_, i) => `DWORKERDDOWN${i}`);
  const posted = [];
  const newest = new Map();
  for (let i = 0; i < DOWNTIME_EVENTS; i += 1) {
    const dm = dms[i % DOWNTIME_DMS];
    const ts = mock.post(dm, { text: `While the laptop was off ${i}` });
    const body = eventBody(dm, ts, { text: `While the laptop was off ${i}` });
    if ((await edge.slackPost(body)).status === 200) posted.push(body.event_id);
    newest.set(dm, ts);
  }
  const retryOfBuffered = await edge.slackPost({ ...eventBody(dms[0], newest.get(dms[0])), event_id: posted[3] }, {
    headers: { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" },
  });
  const down = (await edge.health()).json;
  check(`laptop down: all ${DOWNTIME_EVENTS} events buffer, and a Slack retry of a buffered one is a no-op`,
    posted.length === DOWNTIME_EVENTS && retryOfBuffered.status === 200 && down?.connected === false && down?.buffered === DOWNTIME_EVENTS,
    JSON.stringify(down));

  logMark = harness.logs().length;
  await harness.start(credentials(tap.url));
  await connectClient();
  await waitUntil(async () => (await buffered()) === 0, 15_000, "downtime replay ACKs");
  const link = tap.current();
  const hello = link?.frames[0];
  const replayed = eventsOf(link);
  check("on reconnect workerd says hello first with the backlog and the app id",
    hello?.type === "hello" && hello.relay?.buffered === DOWNTIME_EVENTS && hello.connection_info?.app_id === APP_ID,
    JSON.stringify(hello));
  check("the backlog replays in order: each event once, seq ascending, replay:true, envelope r<seq>, Slack's own retry count",
    JSON.stringify(replayed.map((f) => f.payload?.event_id)) === JSON.stringify(posted) && inSeqOrder(replayed) &&
      replayed.every((f) => f.relay.replay === true && f.retry_attempt === 0),
    JSON.stringify(replayed.slice(0, 3).map((f) => [f.envelope_id, f.relay])));
  await waitUntil(
    () => new RegExp(`Slack events relay: replayed ${DOWNTIME_EVENTS}/${DOWNTIME_EVENTS} buffered events in \\d+ms \\(complete\\); one catch-up read\\.`).test(logsSinceStart()),
    DEADLINE_MS, "downtime drain log",
  ).catch(() => {});
  const status = await delivery();
  check("the laptop counted the replay and drained the batch complete",
    status.relay?.hello?.buffered === DOWNTIME_EVENTS && status.current?.replayed === DOWNTIME_EVENTS &&
      status.relay?.last?.frames === DOWNTIME_EVENTS && status.relay?.last?.reason === "complete",
    JSON.stringify({ hello: status.relay?.hello, last: status.relay?.last, replayed: status.current?.replayed }));
  await settleCalls();
  // ONE bounded catch-up read (the reconnect path's enrich cap; caps are never
  // raised for a replay) builds the newest conversations first, ranked by the
  // activity index the replay fed. The rest come from the correctness floors:
  // after a real sleep the 5-minute full read is already due, and runs within
  // a minute of the catch-up (the rotating routine floor gets there too, more
  // slowly: it also spends slots re-proving older cards).
  const byNewest = [...dms].sort((a, b) => Number(newest.get(b)) - Number(newest.get(a)));
  const built = () => byNewest.map((dm) => client.entities.get(`slack:${dm}`)?.raw?.latestTs === newest.get(dm));
  const afterCatchup = built();
  const builtCount = afterCatchup.filter(Boolean).length;
  check("the ONE catch-up read after the replay built the newest buffered DMs' cards first",
    builtCount >= 1 && afterCatchup.every((ok, i) => ok === i < builtCount),
    `${builtCount}/${DOWNTIME_DMS} built, newest first: ${JSON.stringify(afterCatchup)}`);
  const floor = await fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "full" }),
  }).then((r) => r.json());
  await waitUntil(() => built().every(Boolean), DEADLINE_MS, "floor cards").catch(() => {});
  check("the full correctness floor builds the rest: no buffered DM is lost",
    floor.ok === true && built().every(Boolean), JSON.stringify(built()));
  await settleCalls();
}

async function lostAckPhase() {
  const ts = mock.post("DWORKERDLOST", { text: "Its ACK is lost" });
  const card = client.waitFor((m) => m.type === "delta" && m.notification?.id === "slack:DWORKERDLOST", DEADLINE_MS);
  tap.dropNextAck();
  await edge.slackPost(eventBody("DWORKERDLOST", ts, { text: "Its ACK is lost" }));
  await card.catch(() => {});
  const first = tap.current();
  await waitUntil(() => first.acks.some((a) => a.dropped), DEADLINE_MS, "dropped ACK").catch(() => {});
  await sleep(300);
  const lost = first.acks.find((a) => a.dropped);
  const stillBuffered = await buffered();
  const opened = tap.opened();
  tap.cut();
  await waitUntil(async () => tap.opened() === opened + 1 && (await buffered()) === 0, DEADLINE_MS, "re-send after the drop").catch(() => {});
  const resent = eventsOf(tap.current()).filter((f) => f.envelope_id === lost?.envelopeId);
  const status = await delivery();
  check("an ACK lost on the wire leaves the record buffered; the next connection re-sends it (same envelope_id, replay:true)",
    Boolean(lost) && stillBuffered === 1 && resent.length === 1 && resent[0].relay.replay === true && (await buffered()) === 0,
    JSON.stringify({ lost, stillBuffered, resent: resent.map((f) => f.relay) }));
  check("the laptop dedupes the re-sent event by event_id (counted, not applied)",
    status.current?.duplicates === 1 && status.current?.replayed === 0 && status.relay?.last?.frames === 1,
    JSON.stringify({ current: status.current, last: status.relay?.last }));
  await settleCalls();
}

// Thread roots in a channel plus DMs; every 5th burst event is a thread reply.
function burstBodies() {
  mock.conversation(BURST_CHANNEL, "channel");
  const roots = Array.from({ length: BURST_THREADS }, (_, i) => mock.post(BURST_CHANNEL, { kind: "channel", text: `Thread root ${i}` }));
  mock.conversation(BURST_CHANNEL).lastRead = roots.at(-1);
  const dms = Array.from({ length: BURST_DMS }, (_, i) => `DWORKERDBURST${String(i).padStart(2, "0")}`);
  const bodies = [];
  const newest = new Map();
  for (let i = 0; i < BURST_EVENTS; i += 1) {
    if (i % 5 === 4) {
      const root = roots[i % BURST_THREADS];
      const ts = mock.post(BURST_CHANNEL, { kind: "channel", threadTs: root, text: `Reply ${i}` });
      bodies.push(eventBody(BURST_CHANNEL, ts, { threadTs: root, channelType: "channel", text: `Reply ${i}` }));
      newest.set(`${BURST_CHANNEL}:${root}`, ts);
    } else {
      const dm = dms[i % BURST_DMS];
      const ts = mock.post(dm, { text: `While asleep ${i}` });
      bodies.push(eventBody(dm, ts, { text: `While asleep ${i}` }));
      newest.set(dm, ts);
    }
  }
  return { roots, dms, bodies, newest };
}

async function sleepPhase() {
  const { roots, dms, bodies, newest } = burstBodies();
  const opened = tap.opened();
  const sleptAt = Date.now();
  tap.sleep();
  let stored = 0;
  for (const body of bodies) if ((await edge.slackPost(body)).status === 200) stored += 1;
  const asleep = (await edge.health()).json;
  check(`lid closed: all ${BURST_EVENTS} events buffer while the relay still holds the half-open link`,
    stored === BURST_EVENTS && asleep?.buffered === BURST_EVENTS && asleep?.connected === true, JSON.stringify(asleep));
  await waitUntil(() => /Slack events relay: no inbound frames for >\d+s — terminating stale socket\./.test(logsSinceStart()), DEADLINE_MS, "stale verdict").catch(() => {});
  check("the laptop heartbeat detects the half-open relay link and terminates it",
    /Slack events relay: no inbound frames for >\d+s — terminating stale socket\./.test(logsSinceStart()));

  tap.wake();
  await waitUntil(async () => tap.opened() > opened && (await buffered()) === 0, 30_000, "burst replay ACKs");
  const link = tap.current();
  const lastAckAt = link.acks.at(-1)?.at ?? Date.now();
  await waitUntil(
    () => new RegExp(`Slack events relay: replayed ${BURST_EVENTS}/${BURST_EVENTS} buffered events in \\d+ms \\(complete\\); one catch-up read\\.`).test(logsSinceStart()),
    DEADLINE_MS, "burst drain log",
  ).catch(() => {});
  await waitUntil(() => mock.count("auth.test", lastAckAt) >= 1, DEADLINE_MS, "post-replay catch-up").catch(() => {});
  await settleCalls(700);

  const replayed = eventsOf(link);
  check(`on wake the ${BURST_EVENTS}-event backlog replays in order and every frame is ACKed`,
    link.frames[0]?.relay?.buffered === BURST_EVENTS &&
      JSON.stringify(replayed.map((f) => f.payload?.event_id)) === JSON.stringify(bodies.map((b) => b.event_id)) &&
      inSeqOrder(replayed) && replayed.every((f) => f.relay.replay === true) &&
      link.acks.filter((a) => !a.dropped).length === BURST_EVENTS && (await buffered()) === 0,
    `frames=${replayed.length} acks=${link.acks.length}`);
  const calls = mock.since(sleptAt);
  const byMethod = {};
  for (const call of calls) byMethod[call.method] = (byMethod[call.method] || 0) + 1;
  // Every notification read starts with auth.test: the outage edge's catch-up
  // and ONE after the replay drained. A read per replayed event would be 600.
  check(`the sleep + a ${BURST_EVENTS}-event replay cost a bounded, small number of Web API calls`,
    (byMethod["auth.test"] || 0) <= 3 && mock.count("auth.test", lastAckAt) >= 1 && calls.length <= 60 &&
      (byMethod["conversations.history"] || 0) < BURST_DMS / 2,
    JSON.stringify(byMethod));
  check("a replay is not a missed-activity recycle", !/missed by the Slack events relay/.test(logsSinceStart()));
  const status = await delivery();
  check("the laptop counted every burst frame as replayed and drained the batch complete",
    status.relay?.hello?.buffered === BURST_EVENTS && status.current?.replayed === BURST_EVENTS &&
      status.relay?.last?.frames === BURST_EVENTS && status.relay?.last?.reason === "complete" &&
      status.relay?.dedupe?.size <= status.relay?.dedupe?.cap,
    JSON.stringify({ hello: status.relay?.hello, last: status.relay?.last, current: status.current }));
  await sleep(800); // the notification state's debounced save
  const state = JSON.parse(fs.readFileSync(path.join(harness.stateDir, "slack-notifications.json"), "utf8"));
  check("the replay fed the thread registry and the activity index as hints",
    roots.every((root) => state.threads?.[`${BURST_CHANNEL}:${root}`]?.lastActivityTs === newest.get(`${BURST_CHANNEL}:${root}`)) &&
      dms.every((dm) => state.activity?.conversations?.[dm] === newest.get(dm)));
  check("the catch-up read built cards for the replayed DMs",
    dms.some((dm) => client.entities.get(`slack:${dm}`)?.raw?.latestTs === newest.get(dm)));
}

async function replacementPhase() {
  await restartLaptop(credentials(wrangler.wsUrl));
  await waitUntil(() => logsSinceStart().includes(CONNECTED_LINE), DEADLINE_MS, "direct reconnect");
  await waitUntil(async () => (await edge.health()).json?.connected === true, DEADLINE_MS, "laptop consumer");
  const eventsBefore = (await delivery()).process?.eventsApi ?? 0;
  const second = await edge.openConsumer();
  await waitUntil(() => /Slack events relay: another consumer replaced this connection .*reconnecting in 60s\./.test(logsSinceStart()), DEADLINE_MS, "replaced warning").catch(() => {});
  const ts = mock.post("DWORKERDOTHER", { text: "For the other consumer" });
  await edge.slackPost(eventBody("DWORKERDOTHER", ts, { text: "For the other consumer" }));
  await waitUntil(() => second.frames.some((f) => f.type === "events_api"), DEADLINE_MS, "second consumer event").catch(() => {});
  await sleep(2_000);
  const other = second.frames.find((f) => f.type === "events_api");
  check("a second consumer replaces the laptop: workerd closes it with 4000 'replaced'",
    /Slack events relay: another consumer replaced this connection .*reconnecting in 60s\./.test(logsSinceStart()) &&
      second.frames[0]?.type === "hello");
  check("the laptop holds its reconnect back (no tug-of-war) and the new consumer gets the live events",
    countIn(logsSinceStart(), CONNECTED_LINE) === 1 && other?.payload?.event?.channel === "DWORKERDOTHER" &&
      other.relay.replay === false && ((await delivery()).process?.eventsApi ?? 0) === eventsBefore &&
      (await edge.health()).json?.connected === true);
  second.ws.send(JSON.stringify({ envelope_id: other?.envelope_id }));
  second.ws.close(1000);
  await second.closed;
}

async function wrongTokenPhase() {
  await restartLaptop(credentials(wrangler.wsUrl, WRONG_TOKEN));
  await waitUntil(() => /Slack events relay error: Unexpected server response: 401/.test(logsSinceStart()), DEADLINE_MS, "401").catch(() => {});
  check("a wrong relay token is refused by workerd (401), retried with backoff, never logged",
    /Slack events relay error: Unexpected server response: 401/.test(logsSinceStart()) &&
      (await edge.health()).json?.connected === false && !logs().includes(WRONG_TOKEN));
}

// --- teardown: every process naming the temp dirs, then the dirs ----------------
function sweepTmp() {
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  killProcessesUnder([tmp], { signal: "SIGKILL" });
}

try {
  wrangler = await bootRelayWrangler({ tmp, name: "relay", signingSecret: SIGNING_SECRET, relayToken: RELAY_TOKEN });
  check("wrangler dev (local workerd, no account) boots the relay Worker", wrangler.ready);
  if (!wrangler.ready) throw new Error("wrangler dev did not start");
  edge = relayEdge(wrangler.base);
  mock = await bootMockSlackWorld({ userToken: USER_TOKEN, teamId: TEAM_ID, viewerId: VIEWER_ID, senderId: SENDER_ID });
  tap = await bootRelayTap(wrangler.port);
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    // Loopback, so a stray Socket Mode attempt would land on the mock (and count).
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    REPORT_VIEWER_SLACK_RECONNECT_BASE_MS: "50",
    REPORT_VIEWER_SLACK_HEARTBEAT_MS: String(HEARTBEAT_MS),
    REPORT_VIEWER_SLACK_DEAD_MS: String(DEAD_MS),
    // Only the catch-ups, target reads and replays below read Slack.
    SLACK_NOTIF_RETRY_BASE_MS: "60000",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
    SLACK_REVALIDATE_FLOOR_MS: "1",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
  });
  await edgePhase();
  await directPhase();
  await downtimePhase();
  await lostAckPhase();
  await sleepPhase();
  await replacementPhase();
  await wrongTokenPhase();
  check("no laptop log line carries the relay token or the signing secret",
    !logs().includes(RELAY_TOKEN) && !logs().includes(SIGNING_SECRET));
  check("wrangler's output carries no secret, token or message text",
    ![SIGNING_SECRET, WRONG_SIGNING_SECRET, RELAY_TOKEN, WRONG_TOKEN, "While asleep", "Live through workerd"].some((s) => wrangler.output().includes(s)));
} catch (error) {
  check("probe ran to completion", false, `${error.message}\n${harness?.logs?.().split("\n").slice(-40).join("\n") || ""}`);
} finally {
  await client?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  await tap?.close().catch(() => {});
  await wrangler?.stop();
  await mock?.close().catch(() => {});
  sweepTmp();
  await sleep(300);
  const left = processesUnder([tmp]);
  check("teardown: no wrangler/workerd process names the temp dir (argv or env)", !left.length, left.join(","));
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-slack-relay-workerd");
