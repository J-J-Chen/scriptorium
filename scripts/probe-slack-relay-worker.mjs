// scripts/probe-slack-relay-worker.mjs — pure probe: the Cloudflare relay Worker
// (cloudflare/slack-relay/) under plain Node, with node:sqlite standing in for the
// Durable Object's SQLite storage and fake hibernatable WebSockets.
//
// Pins the WORKER half of the relay contract (cloudflare/slack-relay/README.md):
// Slack signature + timestamp checks, url_verification, the 200-only-after-commit
// ingest (a failed store is a 500, rolled back), event_id dedupe, the bearer-only
// laptop routes, the Socket-Mode-shaped hello/events_api frames, the 50-frame
// window, ACK deletes, replay marking, single-consumer replacement (4000
// "replaced"), the send cursor surviving a re-constructed (hibernated) object,
// retention/cap drops, the per-event writes (one insert and one delete; meta at
// most once a minute, so health stays sane after an eviction), and the
// account-agnostic config (no account id, routes or real host anywhere in the
// Worker dir or the setup script).
// The real-workerd round trip is probe-slack-relay-wrangler (needs the Worker's
// own `npm ci`). Run: node scripts/probe-slack-relay-worker.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { check, finish } from "./probe-lib.mjs";
import worker, { SlackEventsRelay as ExportedRelay } from "../cloudflare/slack-relay/src/index.js";
import { handleRequest, MAX_EVENT_BODY_BYTES } from "../cloudflare/slack-relay/src/worker.js";
import {
  SlackEventsRelay, RELAY_WINDOW, PING_FRAME, PONG_FRAME, REPLACED_CLOSE_CODE,
  relaySettings, seqFromEnvelopeId,
} from "../cloudflare/slack-relay/src/relay.js";
import { bearerAuthorized, timingSafeEqualStrings, verifySlackSignature } from "../cloudflare/slack-relay/src/auth.js";

process.env.PROBE_QUIET ??= "1";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_DIR = path.join(ROOT, "cloudflare", "slack-relay");
// Fictional constants: never a real signing secret, token, team or app.
const SECRET = "fictional-signing-secret-0000000000";
const TOKEN = "0123456789abcdef".repeat(4);
const T0 = 1_790_000_000_000;
const HOUR = 3600 * 1000;

// ---- fakes ------------------------------------------------------------------

function fakeStorage() {
  const db = new DatabaseSync(":memory:");
  let alarm = null;
  const writes = []; // "INSERT meta lastEventAt", "DELETE events", ...
  const sql = {
    exec(query, ...bindings) {
      const verb = /^\s*(INSERT INTO|DELETE FROM|UPDATE)\s+(\w+)/i.exec(query);
      if (verb) writes.push(`${verb[1].split(/\s+/)[0].toUpperCase()} ${verb[2]}${verb[2] === "meta" ? ` ${bindings[0]}` : ""}`);
      const stmt = db.prepare(query);
      const rows = stmt.columns().length ? stmt.all(...bindings).map((row) => ({ ...row })) : (stmt.run(...bindings), []);
      return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
  return {
    db,
    sql,
    writes,
    // The DO API's rollback-on-throw semantics (sql.exec may not BEGIN itself).
    transactionSync(fn) {
      db.exec("SAVEPOINT probe_tx");
      try {
        const result = fn();
        db.exec("RELEASE probe_tx");
        return result;
      } catch (error) {
        db.exec("ROLLBACK TO probe_tx");
        db.exec("RELEASE probe_tx");
        throw error;
      }
    },
    getAlarm: async () => alarm,
    setAlarm: async (at) => {
      alarm = Number(at);
    },
    clearAlarm: () => {
      alarm = null;
    },
    alarmAt: () => alarm,
  };
}

class FakeSocket {
  constructor() {
    this.sent = [];
    this.closed = null;
    this.attachment = undefined;
    this.readyState = 1;
  }
  send(data) {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(data);
  }
  close(code, reason) {
    if (this.closed) throw new Error("already closed");
    this.closed = { code, reason };
    this.readyState = 3;
  }
  serializeAttachment(value) {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment() {
    return structuredClone(this.attachment);
  }
  frames() {
    return this.sent.map((data) => JSON.parse(data));
  }
  events() {
    return this.frames().filter((f) => f.type === "events_api");
  }
}

// One "object" = storage + sockets that outlive any single instance, so
// `revive()` re-runs the constructor the way waking from hibernation does.
function fakeObject(envOverrides = {}) {
  const clock = { now: T0 };
  const storage = fakeStorage();
  // Closed sockets stay listed: the code must not rely on the runtime dropping them.
  const sockets = [];
  const ctx = {
    storage,
    autoResponse: null,
    acceptWebSocket: (ws) => sockets.push(ws),
    getWebSockets: () => [...sockets],
    setWebSocketAutoResponse(pair) {
      this.autoResponse = pair;
    },
  };
  const runtime = {
    now: () => clock.now,
    newWebSocketPair: () => {
      const server = new FakeSocket();
      return [{ server }, server];
    },
    upgradeResponse: (client) => ({ status: 101, webSocket: client }),
    autoResponse: (request, response) => ({ request, response }),
  };
  const env = { SLACK_SIGNING_SECRET: SECRET, RELAY_TOKEN: TOKEN, ...envOverrides };
  const object = { clock, storage, sockets, ctx, runtime, env, stubCalls: 0 };
  object.revive = () => {
    object.relay = new SlackEventsRelay(ctx, env, runtime);
    return object.relay;
  };
  object.revive();
  env.RELAY = {
    idFromName: (name) => `id:${name}`,
    get: () => ({
      fetch: (input, init) => {
        object.stubCalls += 1;
        return object.relay.fetch(input instanceof Request ? input : new Request(input, init));
      },
    }),
  };
  object.request = (req) => handleRequest(req, env, () => clock.now);
  object.count = () => storage.db.prepare("SELECT count(*) AS n FROM events").get().n;
  object.seqs = () => storage.db.prepare("SELECT seq FROM events ORDER BY seq").all().map((r) => r.seq);
  object.health = () => object.relay.health();
  object.connect = async () => (await object.request(connectRequest())).webSocket.server;
  return object;
}

function signedHeaders(body, nowMs, { secret = SECRET, skewS = 0 } = {}) {
  const ts = String(Math.floor(nowMs / 1000) + skewS);
  const sig = "v0=" + crypto.createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex");
  return { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": sig };
}

function slackRequest(obj, nowMs, { headers = {}, raw, ...opts } = {}) {
  const body = raw ?? JSON.stringify(obj);
  return new Request("https://relay.example.workers.dev/slack/events", {
    method: "POST",
    headers: { ...signedHeaders(body, nowMs, opts), ...headers },
    body,
  });
}

function connectRequest({ token = TOKEN, query = "", upgrade = true } = {}) {
  const headers = {};
  if (upgrade) headers.upgrade = "websocket";
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return new Request(`https://relay.example.workers.dev/relay/connect${query}`, { headers });
}

function healthRequest(token) {
  return new Request("https://relay.example.workers.dev/relay/health", {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

const messageEvent = (id, text = "hello") => ({
  type: "event_callback",
  team_id: "TACME0001",
  api_app_id: "AFICTION01",
  event_id: id,
  event_time: 1_790_000_000,
  event: { type: "message", channel: "D0ADA0001", user: "UADA0001", text, ts: "1790000000.000100" },
});

async function post(object, obj, opts) {
  return object.request(slackRequest(obj, object.clock.now, opts));
}

function counterMatches(object) {
  return object.health().buffered === object.count();
}

// ---- static: account-agnostic config and Node-importable source --------------

function staticChecks() {
  const toml = fs.readFileSync(path.join(RELAY_DIR, "wrangler.toml"), "utf8");
  const live = toml.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  check("wrangler.toml: no account_id, routes, route, custom domain or zone", !/^\s*(account_id|routes?|custom_domain|zone_id|zone_name)\s*=/m.test(live) && !/\[\[?routes\]?\]/.test(live));
  check("wrangler.toml: default name slack-events-relay, workers_dev = true", /^name = "slack-events-relay"$/m.test(live) && /^workers_dev = true$/m.test(live));
  check("wrangler.toml: a compatibility_date (>= 2026-04-07: Close auto-reply)", (/^compatibility_date = "(\d{4}-\d{2}-\d{2})"$/m.exec(live)?.[1] ?? "") >= "2026-04-07");
  check("wrangler.toml: DO binding RELAY -> SlackEventsRelay with a SQLite migration",
    /name = "RELAY"\s*\nclass_name = "SlackEventsRelay"/.test(live) && /new_sqlite_classes = \["SlackEventsRelay"\]/.test(live));
  check("wrangler.toml: [observability] enabled = false", /\[observability\]\s*\nenabled = false/.test(live));
  check("wrangler.toml: no secret values in [vars]", !/^\s*(SLACK_SIGNING_SECRET|RELAY_TOKEN)\s*=/m.test(live));

  const pkg = JSON.parse(fs.readFileSync(path.join(RELAY_DIR, "package.json"), "utf8"));
  check("package.json pins wrangler exactly, as a devDependency", /^\d+\.\d+\.\d+$/.test(pkg.devDependencies?.wrangler ?? "") && !pkg.dependencies);
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  check("root package.json does not depend on wrangler", !rootPkg.dependencies?.wrangler && !rootPkg.devDependencies?.wrangler);
  const ignore = fs.readFileSync(path.join(RELAY_DIR, ".gitignore"), "utf8");
  check(".gitignore covers node_modules, .wrangler and .dev.vars", ["node_modules/", ".wrangler/", ".dev.vars"].every((p) => ignore.split("\n").includes(p)));

  const srcDir = path.join(RELAY_DIR, "src");
  const sources = fs.readdirSync(srcDir).filter((f) => f.endsWith(".js")).map((f) => [f, fs.readFileSync(path.join(srcDir, f), "utf8")]);
  const code = (text) => text.replace(/^\s*\/\/.*$/gm, "");
  check("src: no cloudflare:* import (plain Node loads it)", sources.every(([, s]) => !/from\s+["']cloudflare:/.test(s)));
  check("src: never logs (no console.*)", sources.every(([, s]) => !/\bconsole\./.test(code(s))), sources.filter(([, s]) => /\bconsole\./.test(code(s))).map(([f]) => f).join(", "));
  check("src: no explicit SQL transaction statements (DO storage refuses them)", sources.every(([, s]) => !/\b(BEGIN|COMMIT|SAVEPOINT|ROLLBACK)\b/.test(code(s))));

  // No account-specific value in what gets committed: hosts are placeholders.
  const scanned = [...sources.map(([f, s]) => [`src/${f}`, s]), ["wrangler.toml", toml],
    ["README.md", fs.readFileSync(path.join(RELAY_DIR, "README.md"), "utf8")],
    ["scripts/slack-relay.sh", fs.readFileSync(path.join(ROOT, "scripts", "slack-relay.sh"), "utf8")]];
  const hosts = scanned.flatMap(([f, s]) => [...s.matchAll(/[\w<>.-]+\.workers\.dev/g)].map((m) => `${f}: ${m[0]}`));
  const realHosts = hosts.filter((h) => !/example|<[^>]+>|\$\{?\w+\}?|\*/.test(h.split(": ")[1]));
  check("no real *.workers.dev host (only example/placeholder hosts)", realHosts.length === 0, realHosts.join(", "));
  const accountIds = scanned.filter(([, s]) => /\b[0-9a-f]{32}\b/.test(s)).map(([f]) => f);
  check("no 32-hex Cloudflare account id anywhere in the Worker dir or setup script", accountIds.length === 0, accountIds.join(", "));
  check("index.js exports the DO class and a fetch handler", ExportedRelay === SlackEventsRelay && typeof worker.fetch === "function");
}

// ---- auth --------------------------------------------------------------------

async function authChecks() {
  check("timingSafeEqualStrings: equal / different / different length / non-string",
    (await timingSafeEqualStrings("abc", "abc")) && !(await timingSafeEqualStrings("abc", "abd"))
      && !(await timingSafeEqualStrings("abc", "abcd")) && !(await timingSafeEqualStrings(undefined, undefined)));
  const body = '{"type":"event_callback"}';
  const bytes = new TextEncoder().encode(body);
  const base = { secret: SECRET, body: bytes, nowMs: T0 };
  const headers = signedHeaders(body, T0);
  const sig = headers["x-slack-signature"];
  const ts = headers["x-slack-request-timestamp"];
  check("signature: a correct v0 signature verifies", await verifySlackSignature({ ...base, timestamp: ts, signature: sig }));
  const flipped = sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0");
  check("signature: one flipped hex digit fails (negative self-test)", !(await verifySlackSignature({ ...base, timestamp: ts, signature: flipped })));
  check("signature: a different body fails", !(await verifySlackSignature({ ...base, body: new TextEncoder().encode(body + " "), timestamp: ts, signature: sig })));
  check("signature: a different secret fails", !(await verifySlackSignature({ ...base, secret: SECRET + "x", timestamp: ts, signature: sig })));
  const at = async (skewS) => {
    const h = signedHeaders(body, T0, { skewS });
    return verifySlackSignature({ ...base, timestamp: h["x-slack-request-timestamp"], signature: h["x-slack-signature"] });
  };
  check("timestamp: 300 s old or ahead passes, 301 s either way fails",
    (await at(-300)) && (await at(300)) && !(await at(-301)) && !(await at(301)));
  check("signature: missing secret, non-numeric timestamp or no v0= prefix fails",
    !(await verifySlackSignature({ ...base, secret: "", timestamp: ts, signature: sig }))
      && !(await verifySlackSignature({ ...base, timestamp: "12a", signature: sig }))
      && !(await verifySlackSignature({ ...base, timestamp: ts, signature: sig.slice(3) })));
  const req = (value) => new Request("https://relay.example.workers.dev/relay/health", { headers: value ? { authorization: value } : {} });
  const env = { RELAY_TOKEN: TOKEN };
  check("bearer: exact token passes (scheme case-insensitive)",
    (await bearerAuthorized(req(`Bearer ${TOKEN}`), env)) && (await bearerAuthorized(req(`bearer ${TOKEN}`), env)));
  check("bearer: wrong token, missing header or Basic scheme fails",
    !(await bearerAuthorized(req(`Bearer ${TOKEN}x`), env)) && !(await bearerAuthorized(req(null), env))
      && !(await bearerAuthorized(req(`Basic ${TOKEN}`), env)));
  check("bearer: an unset or short RELAY_TOKEN refuses everything",
    !(await bearerAuthorized(req("Bearer short"), { RELAY_TOKEN: "short" })) && !(await bearerAuthorized(req("Bearer "), {})));
}

// ---- Worker routes -----------------------------------------------------------

async function routeChecks() {
  const o = fakeObject();
  const challenge = await post(o, { type: "url_verification", token: "legacy", challenge: "ch4ll3nge" });
  check("url_verification -> 200 with the challenge, nothing stored",
    challenge.status === 200 && (await challenge.json()).challenge === "ch4ll3nge" && o.count() === 0);

  const unsigned = await o.request(new Request("https://relay.example.workers.dev/slack/events", { method: "POST", body: JSON.stringify(messageEvent("Ev0UNSIGNED")) }));
  const wrongSecret = await post(o, messageEvent("Ev0WRONG"), { secret: "not-the-secret" });
  const stale = await post(o, messageEvent("Ev0STALE"), { skewS: -301 });
  check("unsigned / wrong secret / stale timestamp -> 401, nothing stored",
    unsigned.status === 401 && wrongSecret.status === 401 && stale.status === 401 && o.count() === 0);
  const noSecret = fakeObject({ SLACK_SIGNING_SECRET: "" });
  check("no SLACK_SIGNING_SECRET -> every event is a 401", (await post(noSecret, messageEvent("Ev0NOSECRET"))).status === 401);

  const get = await o.request(new Request("https://relay.example.workers.dev/slack/events"));
  check("GET /slack/events -> 405", get.status === 405);
  const huge = "x".repeat(MAX_EVENT_BODY_BYTES + 1);
  const tooBig = await post(o, null, { raw: huge });
  const declared = await post(o, messageEvent("Ev0DECLARED"), { headers: { "content-length": String(MAX_EVENT_BODY_BYTES + 1) } });
  check("a body over 1 MiB (or declared over it) -> 413", tooBig.status === 413 && declared.status === 413);
  const badJson = await post(o, null, { raw: "{not json" });
  const noType = await post(o, { event_id: "Ev0NOTYPE" });
  check("signed but invalid JSON or no type -> 400", badJson.status === 400 && noType.status === 400 && o.count() === 0);

  const first = await post(o, messageEvent("Ev01"));
  check("event_callback -> 200 empty body after the store commits", first.status === 200 && (await first.text()) === "" && o.count() === 1);
  const retry = await post(o, messageEvent("Ev01"), { headers: { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" } });
  check("a Slack retry of a stored event_id -> 200, no second record", retry.status === 200 && o.count() === 1 && o.health().buffered === 1);
  const firstRetry = await post(o, messageEvent("Ev02"), { headers: { "x-slack-retry-num": "2", "x-slack-retry-reason": "http_timeout" } });
  const limited = { type: "app_rate_limited", token: "legacy", team_id: "TACME0001", minute_rate_limited: 1_790_000_000, api_app_id: "AFICTION01" };
  await post(o, limited);
  await post(o, limited);
  check("app_rate_limited (no event_id) is stored every time", firstRetry.status === 200 && o.count() === 4 && counterMatches(o));

  const ws = await o.connect();
  const frames = ws.events();
  const byId = Object.fromEntries(frames.map((f) => [f.payload.event_id ?? `rate-${f.relay.seq}`, f]));
  check("a stored record keeps the retry headers of the request that stored it",
    byId.Ev01?.retry_attempt === 0 && byId.Ev01?.retry_reason === "" && byId.Ev02?.retry_attempt === 2 && byId.Ev02?.retry_reason === "http_timeout",
    JSON.stringify(frames.map((f) => [f.envelope_id, f.retry_attempt, f.retry_reason])));

  const throwing = fakeObject();
  throwing.env.RELAY.get = () => ({ fetch: async () => { throw new Error("object reset"); } });
  const failing = fakeObject();
  failing.env.RELAY.get = () => ({ fetch: async () => new Response("no", { status: 500 }) });
  check("a DO that throws or answers 500 -> the Worker answers 500 (Slack retries)",
    (await post(throwing, messageEvent("Ev0T"))).status === 500 && (await post(failing, messageEvent("Ev0F"))).status === 500);
  const rollback = fakeObject();
  rollback.relay.store.capTo = () => {
    throw new Error("simulated storage failure");
  };
  let rollbackStatus = 0;
  try {
    rollbackStatus = (await post(rollback, messageEvent("Ev0RB"))).status;
  } catch {
    rollbackStatus = -1;
  }
  check("a store failure mid-ingest rolls the insert back and answers 500",
    rollbackStatus === 500 && rollback.count() === 0 && rollback.relay.store.buffered() === 0);

  const c = fakeObject();
  const noUpgrade = await c.request(connectRequest({ upgrade: false }));
  const noAuth = await c.request(connectRequest({ token: null }));
  const wrong = await c.request(connectRequest({ token: TOKEN.replace("0", "1") }));
  const inQuery = await c.request(connectRequest({ token: null, query: `?token=${TOKEN}` }));
  const okConnect = await c.request(connectRequest());
  check("/relay/connect: no upgrade 426, no/wrong bearer 401, token in the URL 401, bearer 101",
    noUpgrade.status === 426 && noAuth.status === 401 && wrong.status === 401 && inQuery.status === 401 && okConnect.status === 101,
    [noUpgrade, noAuth, wrong, inQuery, okConnect].map((r) => r.status).join(","));

  const h = fakeObject();
  const before = h.stubCalls;
  const anon = await h.request(healthRequest(null));
  const badToken = await h.request(healthRequest("nope"));
  const anonUntouched = h.stubCalls === before;
  check("/relay/health without a valid bearer -> 200 'ok', no DO call",
    anon.status === 200 && (await anon.text()) === "ok" && badToken.status === 200 && (await badToken.text()) === "ok" && anonUntouched);
  const authed = await h.request(healthRequest(TOKEN));
  const body = await authed.json();
  check("/relay/health with the bearer -> exactly the documented JSON fields",
    authed.status === 200 && JSON.stringify(Object.keys(body)) === JSON.stringify(["version", "connected", "buffered", "oldestReceivedAt", "lastEventAt", "lastAckAt", "dropped"]),
    JSON.stringify(body));
  check("unknown path -> 404", (await h.request(new Request("https://relay.example.workers.dev/ingest", { method: "POST", body: "{}" }))).status === 404);
}

// ---- DO: frames, window, ACK, replay, replacement, hibernation ---------------

async function streamChecks() {
  const o = fakeObject();
  for (let i = 1; i <= 60; i += 1) {
    o.clock.now += 1000;
    await post(o, messageEvent(`Ev${String(i).padStart(3, "0")}`, `message ${i}`));
  }
  check("60 events buffered with no consumer", o.count() === 60 && o.health().buffered === 60 && !o.health().connected);

  o.clock.now += 1000;
  const a = await o.connect();
  const hello = a.frames()[0];
  check("first frame is the Socket-Mode-shaped hello with relay stats",
    hello.type === "hello" && hello.num_connections === 1 && hello.connection_info?.app_id === "AFICTION01"
      && hello.relay?.version === 1 && hello.relay.buffered === 60 && hello.relay.oldestReceivedAt === T0 + 1000 && hello.relay.dropped === 0,
    JSON.stringify(hello));
  const first = a.events();
  check(`exactly RELAY_WINDOW (${RELAY_WINDOW}) frames in flight before any ACK`, first.length === RELAY_WINDOW, `${first.length}`);
  const f1 = first[0];
  check("events_api frame shape: envelope r<seq>, original payload, retry fields, relay {seq, receivedAt, replay}",
    f1.envelope_id === `r${f1.relay.seq}` && f1.payload.event_id === "Ev001" && f1.payload.event.text === "message 1"
      && f1.retry_attempt === 0 && f1.retry_reason === "" && f1.accepts_response_payload === false
      && f1.relay.receivedAt === T0 + 1000 && f1.relay.replay === true,
    JSON.stringify(f1));
  check("backlog goes out in seq order", first.every((f, i) => i === 0 || f.relay.seq > first[i - 1].relay.seq));
  check("the DO registered the {\"type\":\"ping\"} -> {\"type\":\"pong\"} auto-response",
    o.ctx.autoResponse?.request === PING_FRAME && o.ctx.autoResponse?.response === PONG_FRAME);

  o.relay.webSocketMessage(a, JSON.stringify({ envelope_id: first[0].envelope_id }));
  check("an ACK deletes the record and frees one slot", o.count() === 59 && a.events().length === RELAY_WINDOW + 1 && o.health().lastAckAt === o.clock.now);
  for (const junk of ['{"envelope_id":"r999999"}', '{"envelope_id":"x1"}', '{"envelope_id":5}', "not json", JSON.stringify({ envelope_id: "r" + "9".repeat(2000) })]) {
    o.relay.webSocketMessage(a, junk);
  }
  o.relay.webSocketMessage(a, new ArrayBuffer(8));
  check("unknown, malformed, oversized and binary messages are ignored", o.count() === 59 && a.events().length === RELAY_WINDOW + 1 && counterMatches(o));
  o.relay.webSocketMessage(a, '{ "type": "ping" }');
  check("a ping the auto-response misses (other spacing) still gets a pong", a.sent.at(-1) === PONG_FRAME);

  // Hibernation: a fresh instance on the same storage + sockets keeps the cursor.
  const revived = o.revive();
  const sentBefore = a.events().length;
  revived.webSocketMessage(a, JSON.stringify({ envelope_id: first[1].envelope_id }));
  const after = a.events();
  check("after a re-construct (hibernation wake) an ACK continues from the attachment cursor, no duplicates",
    after.length === sentBefore + 1 && after.at(-1).relay.seq === after.at(-2).relay.seq + 1 && new Set(after.map((f) => f.envelope_id)).size === after.length);

  // Live events while connected: replay false, held back while the window is full.
  // Each ACK sends the next record, so walk the growing list until it drains.
  for (let i = 2; i < a.events().length; i += 1) revived.webSocketMessage(a, JSON.stringify({ envelope_id: a.events()[i].envelope_id }));
  check("ACKing everything sent drains the backlog", o.count() === 0 && o.health().buffered === 0 && counterMatches(o));
  o.clock.now += 1000;
  await post(o, messageEvent("EvLIVE1"));
  const live = a.events().at(-1);
  check("a live event goes out at once with replay:false", live.payload.event_id === "EvLIVE1" && live.relay.replay === false);

  // Window full (EvLIVE1 + 49 more) -> the next live event waits; one ACK releases it.
  for (let i = 0; i < RELAY_WINDOW - 1; i += 1) await post(o, messageEvent(`EvFULL${i}`));
  const inFlight = a.events().length;
  await post(o, messageEvent("EvWAIT"));
  check("with RELAY_WINDOW un-ACKed, a new live event is buffered, not sent", a.events().length === inFlight && o.count() === RELAY_WINDOW + 1);
  o.relay.webSocketMessage(a, JSON.stringify({ envelope_id: live.envelope_id }));
  check("one ACK then sends the waiting event", a.events().at(-1).payload.event_id === "EvWAIT");

  // Replacement: the new consumer gets every un-ACKed record again, same ids.
  const unacked = new Set(o.seqs().map((s) => `r${s}`));
  const b = await o.connect();
  check("a new connection closes the old one with 4000 'replaced'", a.closed?.code === REPLACED_CLOSE_CODE && a.closed?.reason === "replaced");
  const bEvents = b.events();
  check("the new connection re-sends un-ACKed records with the same envelope_id, replay:true",
    bEvents.length === Math.min(RELAY_WINDOW, unacked.size) && bEvents.every((f) => unacked.has(f.envelope_id) && f.relay.replay === true));
  a.readyState = 1; // a runtime that still reports the retired socket OPEN
  check("the replaced flag alone keeps a retired socket from being the consumer", o.relay.consumer() === b);
  a.readyState = 3;
  const aSent = a.sent.length;
  await post(o, messageEvent("EvAFTER"));
  check("the replaced socket gets nothing more", a.sent.length === aSent);
  o.relay.webSocketClose(a, 1006, "");
  o.relay.webSocketClose(b, 1005, "");
  check("webSocketClose tolerates 1005/1006 and already-closed sockets", true);
  check("a dropped consumer leaves its records buffered", o.count() === unacked.size + 1 && counterMatches(o) && !o.health().connected);
  const c = await o.connect();
  check("reconnect after a drop: hello reports the backlog, frames restart from the oldest",
    c.frames()[0].relay.buffered === o.count() && c.events()[0].relay.seq === Math.min(...o.seqs()));
}

// ---- retention, cap, settings -----------------------------------------------

async function retentionChecks() {
  const o = fakeObject({ RELAY_RETENTION_HOURS: "1", RELAY_MAX_EVENTS: "5" });
  await post(o, messageEvent("EvR1"));
  check("the first insert arms the retention alarm at receivedAt + retention", o.storage.alarmAt() === T0 + HOUR);
  for (let i = 2; i <= 8; i += 1) {
    o.clock.now += 60_000;
    await post(o, messageEvent(`EvR${i}`));
  }
  check("RELAY_MAX_EVENTS caps the buffer at ingest, dropping the oldest first",
    o.count() === 5 && o.health().dropped === 3 && counterMatches(o)
      && o.storage.db.prepare("SELECT event_id FROM events ORDER BY seq LIMIT 1").get().event_id === "EvR4");

  const ws = await o.connect();
  check("hello reports the cap drops", ws.frames()[0].relay.dropped === 3);
  // Age out the first two kept records (received at +3 and +4 min).
  o.clock.now = T0 + HOUR + 4 * 60_000 + 1;
  o.storage.clearAlarm(); // the runtime clears a fired alarm before alarm() runs
  await o.relay.alarm();
  check("the alarm purges records older than the retention and counts them",
    o.count() === 3 && o.health().dropped === 5 && counterMatches(o));
  check("records remain -> the alarm re-arms no sooner than the 15-min floor",
    o.storage.alarmAt() === o.clock.now + 15 * 60_000, `${o.storage.alarmAt() - o.clock.now}`);
  const before = ws.events().length;
  check("purged in-flight records are simply gone (an ACK for one is ignored)", (() => {
    o.relay.webSocketMessage(ws, JSON.stringify({ envelope_id: ws.events()[0].envelope_id }));
    return o.count() === 3 && ws.events().length === before;
  })());
  o.clock.now += 2 * HOUR;
  o.storage.clearAlarm();
  await o.relay.alarm();
  check("an emptied buffer leaves no alarm armed", o.count() === 0 && o.storage.alarmAt() === null && counterMatches(o));

  const late = fakeObject({ RELAY_RETENTION_HOURS: "1" });
  await post(late, messageEvent("EvL1"));
  late.clock.now = T0 + 30 * 60_000;
  await post(late, messageEvent("EvL2"));
  late.clock.now = T0 + HOUR + 1;
  late.storage.clearAlarm();
  await late.relay.alarm();
  check("...or at the oldest remaining record's expiry when that is later",
    late.count() === 1 && late.storage.alarmAt() === T0 + 30 * 60_000 + HOUR, `${late.storage.alarmAt() - T0}`);

  const d = relaySettings({});
  const bad = relaySettings({ RELAY_RETENTION_HOURS: "-1", RELAY_MAX_EVENTS: "zero" });
  const set = relaySettings({ RELAY_RETENTION_HOURS: "0.5", RELAY_MAX_EVENTS: "1000" });
  check("relaySettings: defaults 24 h / 50000, invalid values fall back, overrides apply",
    d.retentionMs === 24 * HOUR && d.maxEvents === 50000 && bad.retentionMs === 24 * HOUR && bad.maxEvents === 50000
      && set.retentionMs === HOUR / 2 && set.maxEvents === 1000);
  check("seqFromEnvelopeId accepts only r<positive int>",
    seqFromEnvelopeId("r1") === 1 && seqFromEnvelopeId("r42") === 42 && [seqFromEnvelopeId("r0"), seqFromEnvelopeId("r01"), seqFromEnvelopeId("1"), seqFromEnvelopeId(7), seqFromEnvelopeId("r-1")].every((v) => v === null));

  // The cap reads the seq span (an upper bound of the count): a gap left by an
  // out-of-order ACK can only make it drop earlier, never keep more.
  const g = fakeObject({ RELAY_MAX_EVENTS: "5" });
  const gws = await g.connect();
  for (let i = 1; i <= 5; i += 1) await post(g, messageEvent(`EvG${i}`));
  g.relay.webSocketMessage(gws, JSON.stringify({ envelope_id: gws.events()[2].envelope_id }));
  await post(g, messageEvent("EvG6"));
  check("with an ACK gap the cap still keeps at most RELAY_MAX_EVENTS, oldest dropped first",
    g.count() === 4 && JSON.stringify(g.seqs()) === "[2,4,5,6]" && g.health().dropped === 1, JSON.stringify(g.seqs()));
}

// Rows written are billed (the Free plan allows 100,000 a day): per event only
// the events row is inserted and deleted; meta is written once per minute at
// most (lastEventAt, lastAckAt) or on a change (appId).
async function bookkeepingChecks() {
  const o = fakeObject();
  const ws = await o.connect();
  const start = o.storage.writes.length;
  for (let i = 0; i < 100; i += 1) {
    o.clock.now += 100;
    await post(o, messageEvent(`EvB${i}`));
    o.relay.webSocketMessage(ws, JSON.stringify({ envelope_id: ws.events().at(-1).envelope_id }));
  }
  const tally = (writes) => writes.reduce((t, w) => ({ ...t, [w]: (t[w] || 0) + 1 }), {});
  const minute = tally(o.storage.writes.slice(start));
  check("100 live events in a minute: one insert + one delete each, meta written once per key",
    minute["INSERT events"] === 100 && minute["DELETE events"] === 100 && minute["INSERT meta lastEventAt"] === 1
      && minute["INSERT meta lastAckAt"] === 1 && minute["INSERT meta appId"] === 1 && Object.keys(minute).length === 5,
    JSON.stringify(minute));
  const exact = o.clock.now;
  check("health still reports the exact last event and ACK times (kept in memory)",
    o.health().lastEventAt === exact && o.health().lastAckAt === exact && o.health().buffered === 0);

  const mark = o.storage.writes.length;
  o.clock.now += 61_000;
  await post(o, messageEvent("EvB-next-minute"));
  o.relay.webSocketMessage(ws, JSON.stringify({ envelope_id: ws.events().at(-1).envelope_id }));
  const next = tally(o.storage.writes.slice(mark));
  check("a minute later the timestamps are persisted again; appId is unchanged so not rewritten",
    next["INSERT meta lastEventAt"] === 1 && next["INSERT meta lastAckAt"] === 1 && !next["INSERT meta appId"], JSON.stringify(next));

  // Eviction: a fresh instance reads what was persisted, at most a minute old,
  // and a buffered row newer than that wins.
  o.clock.now += 30_000;
  await post(o, messageEvent("EvB-unacked"));
  const unackedAt = o.clock.now;
  o.clock.now += 1_000;
  await post(o, messageEvent("EvB-unacked-2"));
  const persisted = o.storage.db.prepare("SELECT value FROM meta WHERE key = 'lastEventAt'").get().value;
  o.revive();
  check("after an eviction health shows the persisted lastEventAt or a newer buffered row, never older than a minute",
    persisted === unackedAt - 30_000 && o.health().lastEventAt === o.clock.now && o.health().lastAckAt === unackedAt - 30_000
      && o.relay.helloFrame().connection_info.app_id === "AFICTION01",
    JSON.stringify({ persisted, health: o.health() }));
  check("hello carries the relay's clock for the laptop to age frames by", o.relay.helloFrame().relay.now === o.clock.now);
}

staticChecks();
await authChecks();
await routeChecks();
await streamChecks();
await retentionChecks();
await bookkeepingChecks();
finish("probe-slack-relay-worker");
