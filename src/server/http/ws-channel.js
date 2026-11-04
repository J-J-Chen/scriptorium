// src/server/http/ws-channel.js — the store-socket transport the notification,
// workspace and task channels share (phase 4 increment 4.6). A store owns its
// protocol (ready, hello -> snapshot, seq-ordered deltas, ping -> pong) and
// keeps its connections in a createChannelHub(); attachStoreChannel() wires one
// WebSocketServer to a store: per socket attach, pump and detach, plus the
// ws-level keepalive. Import-free (S3): the stores and server.js hand in what
// it needs.

export const STORE_PING_MS = 15000;

// The connections one store holds: {connections (id -> conn), safeSend,
// attach, detach, handleConnectionMessage}. `onMessage` maps an inbound
// frame's type to its handler (conn, msg); other types are ignored.
export function createChannelHub({ label, log = console, now = Date.now, onMessage = {} } = {}) {
  const connections = new Map();
  let connSeq = 0;

  function safeSend(conn, msg) {
    try {
      conn.send(msg);
    } catch (error) {
      log.warn?.(`${label} send failed:`, error.message);
    }
  }

  // A new connection: `fields` (its send, and whatever the store tracks per tab).
  function attach(fields) {
    const id = `c${++connSeq}`;
    const conn = { id, lastSeen: now(), ...fields };
    connections.set(id, conn);
    return conn;
  }

  function detach(conn) {
    if (conn) connections.delete(conn.id);
  }

  // One inbound frame: parsed, liveness stamped, handed to its type's handler.
  function handleConnectionMessage(conn, raw) {
    let msg;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    conn.lastSeen = now();
    const handler = typeof msg.type === "string" && Object.hasOwn(onMessage, msg.type) ? onMessage[msg.type] : null;
    handler?.(conn, msg);
  }

  return { connections, safeSend, attach, detach, handleConnectionMessage };
}

// Wires `wss` to `store` (attachConnection, handleConnectionMessage,
// detachConnection): JSON frames out, plus pre-serialized ones through
// `sendRaw` when `raw` is set; `connectionOptions(ws)` adds per-socket fields
// to attachConnection. Every inbound frame marks the socket alive, and every
// `pingMs` a socket that missed the last pong is terminated: a socket can sit
// ESTABLISHED forever after a network change with no close event (the Slack
// Socket Mode half-open incident). Returns {stop()} for the ping timer.
// With `every` and `name` (5.26; server.js: the lifecycle registry's every and
// "<store>.ws-ping") the ping is that named timer (unref'd, cleared by
// stopAll, listed in /api/diagnostics) and stop() cancels it; without both,
// an unref'd `setInterval` (the probes' seam) that stop() clears.
export function attachStoreChannel(wss, store, {
  pingMs = STORE_PING_MS, raw = false, connectionOptions = null,
  setInterval: startInterval = setInterval, clearInterval: endInterval = clearInterval,
  every = null, name = null,
} = {}) {
  wss.on("connection", (ws) => {
    const extra = connectionOptions ? connectionOptions(ws) : {};
    const conn = store.attachConnection({
      send: (msg) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(msg));
      },
      ...(raw
        ? {
          sendRaw: (str) => {
            if (ws.readyState === 1) ws.send(str);
          },
        }
        : {}),
      ...extra,
    });
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("message", (data) => {
      ws.isAlive = true;
      store.handleConnectionMessage(conn, String(data));
    });
    ws.on("close", () => store.detachConnection(conn));
    ws.on("error", () => {});
  });
  const tick = () => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }
  };
  if (typeof every === "function" && name) {
    const cancelPing = every(name, pingMs, tick);
    return { stop: () => cancelPing?.() };
  }
  const timer = startInterval(tick, pingMs);
  timer?.unref?.();
  return { stop: () => endInterval(timer) };
}
