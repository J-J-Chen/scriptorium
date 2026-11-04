// The relay Durable Object: one instance (idFromName("default")) that buffers
// every Slack body durably and streams it to the single laptop consumer over a
// hibernatable WebSocket, in Socket Mode's frame shapes so server.js's
// handleSlackSocketFrame handles both transports.
//
// A plain class (no `cloudflare:workers` import) so plain Node can load it:
// the probe passes a third `runtime` argument with fakes for the workerd-only
// globals; workerd itself only ever passes (ctx, env).
//
// Durability: SQL writes made while handling a request commit before the DO's
// response (and any ws.send in the same turn) leaves the object, the Workers
// output gate. So the 200 the Worker returns to Slack, and a frame the laptop
// sees, always follow the committed write.
//
// Hibernation: nothing keeps a timer running, and eviction loses nothing that
// matters. Per connection state (send cursor, replay boundary) lives in the
// WebSocket's attachment, the buffer in SQLite. The only in-memory state is the
// store's exact lastEventAt/lastAckAt (persisted at most once a minute to save
// rows written), so after an eviction health can show them up to a minute old.

import { RelayStore } from "./store.js";

export const RELAY_PROTOCOL_VERSION = 1;
// Un-ACKed frames allowed in flight to the consumer.
export const RELAY_WINDOW = 50;
// The application-level keepalive, answered by the runtime without waking the
// object (setWebSocketAutoResponse matches the request string exactly).
export const PING_FRAME = '{"type":"ping"}';
export const PONG_FRAME = '{"type":"pong"}';
export const REPLACED_CLOSE_CODE = 4000;
export const DEFAULT_RETENTION_HOURS = 24;
export const DEFAULT_MAX_EVENTS = 50000;
// The retention alarm never re-arms sooner than this (or the retention itself
// when that is shorter), so a full buffer purges in batches, not per record.
const ALARM_FLOOR_MS = 15 * 60 * 1000;
const MAX_CONSUMER_MESSAGE_CHARS = 1024;
const WS_CLOSING = 2; // WebSocket readyState: 2 closing, 3 closed

// The workerd-only pieces, looked up at call time so Node can import this file.
export const WORKERD_RUNTIME = {
  now: () => Date.now(),
  newWebSocketPair() {
    const pair = new globalThis.WebSocketPair();
    return [pair[0], pair[1]];
  },
  upgradeResponse: (client) => new Response(null, { status: 101, webSocket: client }),
  autoResponse: (request, response) => new globalThis.WebSocketRequestResponsePair(request, response),
};

export function relaySettings(env) {
  const hours = Number(env.RELAY_RETENTION_HOURS);
  const maxEvents = Math.floor(Number(env.RELAY_MAX_EVENTS));
  return {
    retentionMs: (hours > 0 ? hours : DEFAULT_RETENTION_HOURS) * 3600 * 1000,
    maxEvents: maxEvents > 0 ? maxEvents : DEFAULT_MAX_EVENTS,
  };
}

// "r<seq>" -> seq, else null (an unknown or malformed id is ignored).
export function seqFromEnvelopeId(envelopeId) {
  const match = /^r([1-9]\d{0,15})$/.exec(typeof envelopeId === "string" ? envelopeId : "");
  return match ? Number(match[1]) : null;
}

function json(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readAttachment(ws) {
  try {
    return ws.deserializeAttachment() || null;
  } catch {
    return null;
  }
}

export class SlackEventsRelay {
  constructor(ctx, env, runtime = WORKERD_RUNTIME) {
    this.ctx = ctx;
    this.env = env;
    this.runtime = runtime;
    this.settings = relaySettings(env);
    this.store = new RelayStore(ctx.storage.sql);
    ctx.setWebSocketAutoResponse(runtime.autoResponse(PING_FRAME, PONG_FRAME));
  }

  // Reached only through the Worker (src/worker.js), which has already checked
  // Slack's signature or the bearer token; /ingest has no public route.
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/ingest" && request.method === "POST") return this.ingest(request);
    if (pathname === "/relay/connect") return this.connect();
    if (pathname === "/relay/health") return json(200, this.health());
    return new Response("not found", { status: 404 });
  }

  async ingest(request) {
    const body = await request.text();
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return json(400, { error: "invalid json" });
    }
    const now = this.runtime.now();
    const seq = this.ctx.storage.transactionSync(() => {
      const stored = this.store.insert({
        eventId: typeof parsed?.event_id === "string" && parsed.event_id ? parsed.event_id : null,
        receivedAt: now,
        retryNum: Number(request.headers.get("x-relay-retry-num")) || 0,
        retryReason: request.headers.get("x-relay-retry-reason") || "",
        body,
      });
      if (stored !== null) this.store.capTo(this.settings.maxEvents);
      return stored;
    });
    if (seq === null) return json(200, { stored: false, duplicate: true });
    this.store.noteStored(now, typeof parsed?.api_app_id === "string" && parsed.api_app_id ? parsed.api_app_id : null);
    this.pump();
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(now + this.settings.retentionMs);
    }
    return json(200, { stored: true, seq });
  }

  // One consumer: a new connection retires every older one (4000 "replaced"),
  // then gets a hello and the backlog in seq order. Records sent on an older
  // connection and never ACKed are sent again with the same envelope_id.
  connect() {
    for (const old of this.ctx.getWebSockets()) this.retire(old);
    const [client, server] = this.runtime.newWebSocketPair();
    this.ctx.acceptWebSocket(server);
    // replayThrough: records at or below it predate this connection (replay:true).
    // sentThrough: the send cursor; everything at or below it went out on this socket.
    server.serializeAttachment({ replayThrough: this.store.maxSeq(), sentThrough: 0, replaced: false });
    server.send(JSON.stringify(this.helloFrame()));
    this.pump();
    return this.runtime.upgradeResponse(client);
  }

  retire(ws) {
    const attachment = readAttachment(ws);
    if (attachment) ws.serializeAttachment({ ...attachment, replaced: true });
    try {
      ws.close(REPLACED_CLOSE_CODE, "replaced");
    } catch {
      /* already closing */
    }
  }

  // The open, not-replaced socket. readyState 2/3 (closing/closed) is skipped
  // too, in case the runtime still lists a socket whose close is under way.
  consumer() {
    let current = null;
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = readAttachment(ws);
      if (attachment && !attachment.replaced && !(ws.readyState >= WS_CLOSING)) current = ws;
    }
    return current;
  }

  helloFrame() {
    const stats = this.store.stats();
    return {
      type: "hello",
      num_connections: 1,
      connection_info: { app_id: stats.appId },
      relay: {
        version: RELAY_PROTOCOL_VERSION,
        buffered: stats.buffered,
        oldestReceivedAt: stats.oldestReceivedAt,
        dropped: stats.dropped,
        // This clock, for the laptop to age frames by (receivedAt is on it too).
        now: this.runtime.now(),
      },
    };
  }

  // Sends buffered records past the consumer's cursor until RELAY_WINDOW are
  // un-ACKed. Called after every insert, ACK, purge and connect.
  pump() {
    const ws = this.consumer();
    if (!ws) return 0;
    const attachment = readAttachment(ws);
    const room = RELAY_WINDOW - this.store.countThrough(attachment.sentThrough);
    if (room <= 0) return 0;
    let sent = 0;
    for (const row of this.store.after(attachment.sentThrough, room)) {
      try {
        ws.send(eventFrame(row, row.seq <= attachment.replayThrough));
      } catch {
        break; // closing; the next connection resends from its own cursor
      }
      attachment.sentThrough = row.seq;
      sent += 1;
    }
    if (sent) ws.serializeAttachment(attachment);
    return sent;
  }

  webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > MAX_CONSUMER_MESSAGE_CHARS) return;
    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    if (parsed?.type === "ping") {
      // A ping the auto-response did not match byte for byte (other spacing).
      ws.send(PONG_FRAME);
      return;
    }
    const seq = seqFromEnvelopeId(parsed?.envelope_id);
    if (seq === null) return;
    if (!this.store.ack(seq)) return;
    this.store.touch("lastAckAt", this.runtime.now());
    this.pump();
  }

  webSocketClose(ws, code, reason) {
    // From compatibility_date 2026-04-07 the runtime replies to a Close frame
    // itself and this is a harmless no-op; an older date needs it. 1005/1006
    // cannot be sent back, and a socket already closed makes close() throw.
    try {
      ws.close(code >= 3000 && code < 5000 ? code : 1000, code >= 3000 ? reason : "closing");
    } catch {
      /* already closed */
    }
  }

  webSocketError() {
    // The runtime closes the socket; its records stay buffered for the next one.
  }

  async alarm() {
    const now = this.runtime.now();
    const { retentionMs, maxEvents } = this.settings;
    this.ctx.storage.transactionSync(() => {
      this.store.purgeOlderThan(now - retentionMs);
      this.store.capTo(maxEvents);
    });
    this.pump();
    const oldest = this.store.oldestReceivedAt();
    if (oldest !== null) {
      await this.ctx.storage.setAlarm(Math.max(oldest + retentionMs, now + Math.min(ALARM_FLOOR_MS, retentionMs)));
    }
  }

  health() {
    const stats = this.store.stats();
    return {
      version: RELAY_PROTOCOL_VERSION,
      connected: this.consumer() !== null,
      buffered: stats.buffered,
      oldestReceivedAt: stats.oldestReceivedAt,
      lastEventAt: stats.lastEventAt,
      lastAckAt: stats.lastAckAt,
      dropped: stats.dropped,
    };
  }
}

// Socket Mode's events_api envelope around the stored Slack body. retry_* is
// Slack's own retry count for the stored request; a relay resend is marked by
// relay.replay instead.
export function eventFrame(row, replay) {
  return JSON.stringify({
    type: "events_api",
    envelope_id: `r${row.seq}`,
    payload: JSON.parse(row.body),
    retry_attempt: row.retry_num,
    retry_reason: row.retry_reason,
    accepts_response_payload: false,
    relay: { seq: row.seq, receivedAt: row.received_at, replay },
  });
}
