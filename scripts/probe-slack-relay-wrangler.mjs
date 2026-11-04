// scripts/probe-slack-relay-wrangler.mjs — the relay Worker under REAL workerd:
// `wrangler dev` in local mode (no Cloudflare account, no network to Cloudflare),
// driven over HTTP and a `ws` WebSocket the way Slack and the laptop use it.
//
// What the pure probe (probe-slack-relay-worker) cannot show: the Worker boots
// and routes in workerd, the DO's SQLite schema/RETURNING/AUTOINCREMENT and
// transactionSync work there, the WebSocket upgrade goes through the Worker to
// the DO, protocol pings are answered (also while the object is hibernated,
// WITHOUT waking it), the {"type":"ping"} auto-response, hibernation keeps the
// connection's send cursor, single-consumer replacement, the 50-frame window,
// the retention alarm firing, and the DO's billed rows written per relayed event
// (at most 4: the Workers Free plan allows 100,000 a day). Hibernation, wake-ups
// and rows written are observed through an instrumented temp copy (a
// constructor counter and the SQL cursors' rowsWritten in /relay/health); the
// copy's patch is asserted to apply, so a refactor cannot silently void those
// checks.
//
// Needs the Worker's own pinned wrangler: (cd cloudflare/slack-relay && npm ci).
// Hygiene: everything (copy, .dev.vars with fictional secrets, wrangler state,
// HOME, logs) lives in one reaped tmpDir that probe-lib sweeps; CLOUDFLARE_* are
// removed from the child env and metrics are off. ~55s (three boots, idle waits).
// Run: node scripts/probe-slack-relay-wrangler.mjs
import { WebSocket } from "ws";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";
import { bootRelayWrangler, requireWrangler, slackSignedHeaders } from "./slack-relay-probe-lib.mjs";

const SECRET = "fictional-signing-secret-1111111111";
const TOKEN = "fedcba9876543210".repeat(4);
// workerd hibernates an idle object with only hibernatable sockets after ~10s.
const HIBERNATE_IDLE_MS = 13000;

requireWrangler("probe-slack-relay-wrangler");

const tmp = tmpDir("relay-wrangler", { reap: true });

// The temp copy is instrumented: every constructor run (a fresh object after
// hibernation or eviction) is counted and timestamped, every SQL cursor the
// store opens is kept, and health reports the wakes and the rows written.
const INSTRUMENTATION = [
  ["relay.js", "    this.ctx = ctx;\n", "    this.ctx = ctx;\n    (globalThis.__probeWakes ||= []).push(Date.now());\n"],
  ["relay.js", "      connected: this.consumer() !== null,\n",
    "      wakes: globalThis.__probeWakes,\n      rowsWritten: (globalThis.__probeCursors || []).reduce((n, c) => n + c.rowsWritten, 0),\n      connected: this.consumer() !== null,\n"],
  ["store.js", "    this.sql = sql;\n",
    "    this.sql = { exec: (...args) => { const cursor = sql.exec(...args); (globalThis.__probeCursors ||= []).push(cursor); return cursor; } };\n"],
];

async function bootWrangler(name, vars = "") {
  let patched = 0;
  const patchSource = (file, src) => {
    for (const [target, from, to] of INSTRUMENTATION) {
      if (file === target && src.includes(from)) {
        src = src.replace(from, to);
        patched += 1;
      }
    }
    return src;
  };
  const w = await bootRelayWrangler({ tmp, name, vars, signingSecret: SECRET, relayToken: TOKEN, patchSource });
  return { ...w, patched };
}

function signed(body, { secret = SECRET } = {}) {
  return slackSignedHeaders(body, secret);
}

const messageEvent = (id) => ({
  type: "event_callback", team_id: "TACME0001", api_app_id: "AFICTION01", event_id: id,
  event: { type: "message", channel: "D0ADA0001", user: "UADA0001", text: `text for ${id}`, ts: "1790000000.000100" },
});

function client(base) {
  return {
    async post(obj, { headers = {}, secret } = {}) {
      const body = JSON.stringify(obj);
      const res = await fetch(`${base}/slack/events`, { method: "POST", headers: { ...signed(body, { secret }), ...headers }, body });
      return { status: res.status, text: await res.text() };
    },
    async health(token = TOKEN) {
      const res = await fetch(`${base}/relay/health`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      const text = await res.text();
      try {
        return { status: res.status, json: JSON.parse(text) };
      } catch {
        return { status: res.status, text };
      }
    },
    // Resolves with { ws, frames, closed } or rejects with the HTTP status.
    open({ token = TOKEN, query = "" } = {}) {
      const frames = [];
      const ws = new WebSocket(`ws${base.slice(4)}/relay/connect${query}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      const closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: String(reason) })));
      ws.on("message", (data) => frames.push(JSON.parse(String(data))));
      return new Promise((resolve, reject) => {
        ws.on("open", () => resolve({ ws, frames, closed, events: () => frames.filter((f) => f.type === "events_api") }));
        ws.on("unexpected-response", (_req, res) => reject(new Error(String(res.statusCode))));
        ws.on("error", (error) => reject(error));
      });
    },
  };
}

async function until(predicate, timeoutMs = 3000) {
  for (let waited = 0; waited < timeoutMs; waited += 50) {
    if (predicate()) return true;
    await sleep(50);
  }
  return predicate();
}

function protocolPing(ws, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    ws.once("pong", () => {
      clearTimeout(timer);
      resolve(true);
    });
    ws.ping();
  });
}

const ack = (conn, frame) => conn.ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));

async function streamPhase() {
  const w = await bootWrangler("stream");
  check("wrangler dev (local) boots the Worker", w.ready);
  check("the instrumentation patch applied (3 marks)", w.patched === INSTRUMENTATION.length, `${w.patched}`);
  if (!w.ready) return w.stop();
  const c = client(w.base);

  const anon = await c.health(null);
  check("GET /relay/health without a bearer -> 200 'ok'", anon.status === 200 && anon.text === "ok");
  const verification = await c.post({ type: "url_verification", challenge: "ch4ll3nge" });
  check("signed url_verification -> 200 with the challenge", verification.status === 200 && JSON.parse(verification.text).challenge === "ch4ll3nge");
  check("a wrong signature -> 401", (await c.post(messageEvent("Ev0BAD"), { secret: "not-the-secret" })).status === 401);
  const stored = [await c.post(messageEvent("Ev1")), await c.post(messageEvent("Ev1"), { headers: { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" } }), await c.post(messageEvent("Ev2"))];
  const h1 = await c.health();
  check("events -> 200; a Slack retry of a stored event_id is a no-op", stored.every((r) => r.status === 200) && h1.json?.buffered === 2, JSON.stringify(h1.json));

  const refused = await Promise.allSettled([c.open({ token: null }), c.open({ token: null, query: `?token=${TOKEN}` }), c.open({ token: "f".repeat(64) })]);
  check("WebSocket without the bearer, with the token only in the URL, or a wrong token -> 401",
    refused.every((r) => r.status === "rejected" && r.reason.message === "401"), refused.map((r) => r.reason?.message).join(","));

  const a = await c.open();
  await until(() => a.events().length === 2);
  const hello = a.frames[0];
  check("hello first: num_connections 1, app_id of the newest event, relay stats and clock",
    hello?.type === "hello" && hello.num_connections === 1 && hello.connection_info?.app_id === "AFICTION01"
      && hello.relay?.version === 1 && hello.relay.buffered === 2 && typeof hello.relay.oldestReceivedAt === "number" && hello.relay.dropped === 0
      && Math.abs(hello.relay.now - Date.now()) < 5000,
    JSON.stringify(hello));
  const [e1, e2] = a.events();
  check("backlog in seq order, replay:true, Socket Mode envelope shape",
    e1?.payload?.event_id === "Ev1" && e2?.payload?.event_id === "Ev2" && e1.envelope_id === `r${e1.relay.seq}` && e2.relay.seq > e1.relay.seq
      && e1.relay.replay === true && e1.retry_attempt === 0 && e1.accepts_response_payload === false,
    JSON.stringify(a.events().map((f) => [f.envelope_id, f.relay])));
  check("workerd answers a protocol ping with a pong", await protocolPing(a.ws));
  a.ws.send('{"type":"ping"}');
  check("the {\"type\":\"ping\"} auto-response answers {\"type\":\"pong\"}", await until(() => a.frames.at(-1)?.type === "pong"));

  ack(a, e1);
  await sleep(300);
  const h2 = await c.health();
  check("an ACK deletes the record (buffered 1, lastAckAt set)", h2.json?.buffered === 1 && typeof h2.json?.lastAckAt === "number");
  await c.post(messageEvent("Ev3"));
  await until(() => a.events().length === 3);
  check("a live event arrives at once with replay:false", a.events()[2]?.payload?.event_id === "Ev3" && a.events()[2].relay.replay === false);

  // Hibernation: idle, then a protocol ping must be answered without a wake-up.
  const wakesBefore = (await c.health()).json?.wakes?.length ?? 0;
  await sleep(HIBERNATE_IDLE_MS);
  const pingAt = Date.now();
  const pongWhileHibernated = await protocolPing(a.ws);
  await sleep(1500);
  const h3 = (await c.health()).json;
  const lastWake = h3?.wakes?.at(-1) ?? 0;
  check("after ~13s idle the object hibernated (health re-constructed it)", (h3?.wakes?.length ?? 0) > wakesBefore, JSON.stringify(h3?.wakes));
  check("a protocol ping is answered while hibernated and does NOT wake the object",
    pongWhileHibernated && lastWake >= pingAt + 1000, `pong=${pongWhileHibernated} lastWake-pingAt=${lastWake - pingAt}ms`);
  await sleep(HIBERNATE_IDLE_MS);
  const appPingAt = Date.now();
  const framesBefore = a.frames.length;
  a.ws.send('{"type":"ping"}');
  const appPong = await until(() => a.frames.length > framesBefore && a.frames.at(-1)?.type === "pong", 2000);
  await sleep(1500);
  const h4 = (await c.health()).json;
  check("the app-level ping is auto-answered while hibernated without waking the object",
    appPong && (h4?.wakes?.at(-1) ?? 0) >= appPingAt + 1000, `lastWake-appPingAt=${(h4?.wakes?.at(-1) ?? 0) - appPingAt}ms`);

  // After the wake: the attachment kept the send cursor and replay boundary.
  await sleep(HIBERNATE_IDLE_MS);
  ack(a, e2);
  await c.post(messageEvent("Ev4"));
  await until(() => a.events().length === 4);
  const e4 = a.events()[3];
  check("after hibernation: ACKs still delete, live events still flow (replay:false, next seq, no resend)",
    e4?.payload?.event_id === "Ev4" && e4.relay.replay === false && a.events().length === 4 && (await c.health()).json?.buffered === 2);

  const b = await c.open();
  const aClosed = await Promise.race([a.closed, sleep(3000).then(() => null)]);
  check("a second connection closes the first with 4000 'replaced'", aClosed?.code === 4000 && aClosed?.reason === "replaced", JSON.stringify(aClosed));
  await until(() => b.events().length === 2);
  check("the new connection re-sends the un-ACKed records with the same envelope_id, replay:true",
    JSON.stringify(b.events().map((f) => f.envelope_id)) === JSON.stringify([a.events()[2].envelope_id, e4.envelope_id]) && b.events().every((f) => f.relay.replay));

  await Promise.all(Array.from({ length: 55 }, (_, i) => c.post(messageEvent(`EvW${i}`))));
  await until(() => b.events().length >= 50);
  await sleep(500);
  check("at most 50 un-ACKed frames in flight", b.events().length === 50, `${b.events().length}`);
  ack(b, b.events()[0]);
  await until(() => b.events().length === 51);
  await sleep(300);
  check("one ACK releases exactly one more frame", b.events().length === 51, `${b.events().length}`);
  b.ws.close(1000);
  await b.closed;
  await sleep(300);
  const afterClose = (await c.health()).json;
  check("after the consumer closes, health shows connected:false with the backlog kept",
    afterClose?.connected === false && afterClose?.buffered === 56, JSON.stringify(afterClose));
  await w.stop();
}

// A live event (stored, sent, ACKed) must cost at most 4 rows written: the
// insert (row, event_id index, sqlite_sequence) and the ACK's delete. Per-event
// meta upserts or an extra index would multiply it (it was 10 at first).
async function rowsPhase() {
  const w = await bootWrangler("rows");
  check("wrangler dev boots the instrumented Worker for the rows count", w.ready && w.patched === INSTRUMENTATION.length);
  if (!w.ready) return w.stop();
  const c = client(w.base);
  const consumer = await c.open();
  consumer.ws.on("message", (data) => {
    const frame = JSON.parse(String(data));
    if (frame.envelope_id) consumer.ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
  });
  await c.post(messageEvent("EvRowsWarm")); // the first insert also arms the alarm and the meta rows
  await until(() => consumer.events().length === 1);
  await sleep(300);
  const before = (await c.health()).json;
  const LIVE = 40;
  for (let i = 0; i < LIVE; i += 1) await c.post(messageEvent(`EvRows${i}`));
  await until(() => consumer.events().length === LIVE + 1);
  await sleep(500);
  const after = (await c.health()).json;
  const perEvent = (after.rowsWritten - before.rowsWritten) / LIVE;
  check(`a live event costs at most 4 DO rows written (Free plan: 100,000 a day ~ 25,000 events), measured ${perEvent}`,
    after.buffered === 0 && perEvent > 0 && perEvent <= 4.1, JSON.stringify({ before: before.rowsWritten, after: after.rowsWritten, buffered: after.buffered }));
  consumer.ws.close(1000);
  await consumer.closed;
  await w.stop();
}

async function retentionPhase() {
  const w = await bootWrangler("retention", '\n[vars]\nRELAY_RETENTION_HOURS = "0.0005"\nRELAY_MAX_EVENTS = "3"\n');
  check("wrangler dev boots with the retention vars", w.ready);
  if (!w.ready) return w.stop();
  const c = client(w.base);
  for (let i = 1; i <= 5; i += 1) await c.post(messageEvent(`EvC${i}`));
  const capped = (await c.health()).json;
  check("RELAY_MAX_EVENTS caps the buffer, counting drops", capped?.buffered === 3 && capped?.dropped === 2, JSON.stringify(capped));
  // Retention 0.0005 h = 1.8 s: the alarm armed by the first insert purges.
  await sleep(5000);
  const purged = await c.health();
  check("the retention alarm fires in workerd and purges (buffered 0, drops counted)",
    purged.json?.buffered === 0 && purged.json?.dropped === 5, JSON.stringify(purged.json));
  await w.stop();
}

try {
  await streamPhase();
  await rowsPhase();
  await retentionPhase();
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
}
finish("probe-slack-relay-wrangler");
