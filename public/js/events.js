// events.js — the page's events socket (phase 5 increment 5.18): ONE WebSocket
// per tab at /api/events/socket that pushes what the page used to poll or
// stream. Its topics: `terminals` (terminals.js, in place of the 1.5 s
// inventory poll) and, since 5.19, each plugin's push topic (`requests`,
// `slack`: what their SSE streams carried, reached through the FE plugin
// host's host.events.subscribe). The protocol is the server's:
// src/server/http/events-socket.js's header. Subscribers subscribe only when
// /api/config `eventsSocket` is true (an older server has no such route: they
// keep the poll or the EventSource).
//
// This module owns:
//   - the socket, through core/ws-reconnect.js (backoff 500 ms x attempts, 8 s
//     cap) and core/server-restart.js (key "events", RESTART_PRIORITY.events:
//     after notifications, before workspaces); `ready` and `shutdown` carry the
//     boot id the restart detector reads;
//   - the tab's visibility: on every open it sends {visibility, hidden} BEFORE
//     subscribing (a socket starts visible server-side), then on each
//     visibilitychange. A hidden tab gets no terminals frames at all; turning
//     visible gets a full frame. A push topic ignores visibility (its frames
//     reach a hidden tab, and turning visible brings no full marker);
//   - the per-topic seq: after seq S the next frame is S+1 or a full frame.
//     Anything else is a gap: subscribe again (the server's resync) and drop
//     deltas until that full frame lands;
//   - a keepalive: a ping every 30 s; a socket that answered nothing since the
//     last one is replaced (a silent socket is normal, a dead one would freeze
//     the inventory with no fallback poll).
//
// subscribeEventsTopic(topic, { onFrame(frame, reason), onLink(up), onOffer(offered) })
// -> true once registered (false: a bad name, no onFrame, or a second
// subscribe of the topic; the server has no unsubscribe, so it lasts the
// page's life). The first subscribe connects.
//   onFrame gets each in-order frame of `topic`. `reason` is "delta", or why a
//   full frame came: "subscribe" (the first of each socket: page load or a
//   reconnect), "visible" (the tab turned visible; terminals only) or
//   "resync" (after a gap). A push topic's full frame is its marker
//   {type, seq, full:true} (no data: run the resync), its delta {type, seq,
//   payload}.
//   onLink(up): true once a socket's `ready` (or, for a topic subscribed after
//   it, the `subscribed` answer) holds the topic, false at every close, a
//   failed connect, or a server that does not offer it (the caller polls
//   meanwhile).
//   onOffer(offered) (5.19): whether this server offers the topic, called when
//   that answer changes (the first `ready` or `subscribed` that tells, then a
//   later socket's `ready` that differs, e.g. a restart into a server without
//   the topic's plugin). A down socket changes nothing: its reconnect's
//   `ready` tells again. A push topic's subscriber opens its SSE stream only
//   on false.

import { noteServerBootId, noteServerRestart, RESTART_PRIORITY } from "./core/server-restart.js";
import { createReconnectingSocket } from "./core/ws-reconnect.js";

const EVENTS_RESTART_KEY = "events";
const PING_MS = 30000;
// The topics whose frames follow the tab's visibility (the server's core
// EVENTS_TOPICS): only these get a full frame on hidden -> visible.
const VISIBILITY_TOPICS = new Set(["terminals"]);

// name -> { onFrame, onLink, onOffer, up, offered, lastSeq, resyncing, pendingFull }
const topics = new Map();
let started = false;
// What the current socket was last told (null: nothing yet on this socket).
let sentHidden = null;
let pingTimer = null;
// A ping awaiting an answer (any frame answers it).
let pingOutstanding = false;

const pageHidden = () => document.visibilityState === "hidden";

function socketUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/events/socket`;
}

const channel = createReconnectingSocket({
  url: socketUrl,
  backoff: (attempts) => Math.min(8000, 500 * attempts),
  restart: { key: EVENTS_RESTART_KEY, priority: RESTART_PRIORITY.events },
  onOpen: () => {
    sentHidden = null;
    sendVisibility();
    for (const topic of topics.values()) {
      topic.lastSeq = null;
      topic.resyncing = false;
      topic.pendingFull = "subscribe";
    }
    if (topics.size) channel.send({ type: "subscribe", topics: [...topics.keys()] });
    startPing();
  },
  onFrame: () => {
    pingOutstanding = false;
  },
  onMessage: (msg) => handleMessage(msg),
  onClose: () => {
    stopPing();
    setLinks(() => false);
  },
  onConnectError: () => setLinks(() => false),
});

function setLinks(isUp) {
  for (const [name, topic] of topics) {
    const up = Boolean(isUp(name));
    if (topic.up === up) continue;
    topic.up = up;
    topic.onLink?.(up);
  }
}

// offeredOf(name) -> true, false, or null (this frame does not tell).
function setOffers(offeredOf) {
  for (const [name, topic] of topics) {
    const offered = offeredOf(name);
    if (offered === null || topic.offered === offered) continue;
    topic.offered = offered;
    topic.onOffer?.(offered);
  }
}

function sendVisibility() {
  if (channel.socket?.readyState !== WebSocket.OPEN) return;
  const hidden = pageHidden();
  // Hidden -> visible: the server answers each subscribed topic with a full
  // frame (a reason already pending, e.g. this socket's first, stays).
  if (sentHidden === true && !hidden) {
    for (const [name, topic] of topics) if (VISIBILITY_TOPICS.has(name)) topic.pendingFull ||= "visible";
  }
  sentHidden = hidden;
  channel.send({ type: "visibility", hidden });
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    if (pingOutstanding) {
      // Nothing came back for a whole interval: replace the socket (connect()
      // closes this one; its late events are dropped).
      stopPing();
      setLinks(() => false);
      channel.connect();
      return;
    }
    pingOutstanding = true;
    channel.send({ type: "ping" });
  }, PING_MS);
}

function stopPing() {
  clearInterval(pingTimer);
  pingTimer = null;
  pingOutstanding = false;
}

function resync(name, topic) {
  topic.resyncing = true;
  topic.pendingFull ||= "resync";
  channel.send({ type: "subscribe", topics: [name] });
}

function topicFrame(name, topic, msg) {
  if (!Number.isInteger(msg.seq)) return;
  if (msg.full === true) {
    const reason = topic.pendingFull || "resync";
    topic.pendingFull = null;
    topic.resyncing = false;
    topic.lastSeq = msg.seq;
    topic.onFrame(msg, reason);
    return;
  }
  if (topic.resyncing) return;
  if (topic.lastSeq === null || msg.seq !== topic.lastSeq + 1) {
    resync(name, topic);
    return;
  }
  topic.lastSeq = msg.seq;
  topic.onFrame(msg, "delta");
}

function handleMessage(msg) {
  if (!msg || typeof msg.type !== "string") return;
  switch (msg.type) {
    case "ready": {
      noteServerBootId(msg.bootId);
      const offered = new Set(Array.isArray(msg.topics) ? msg.topics : []);
      setLinks((name) => offered.has(name));
      setOffers((name) => offered.has(name));
      break;
    }
    case "shutdown":
      noteServerRestart(msg.bootId);
      break;
    case "subscribed": {
      const unknown = new Set(Array.isArray(msg.unknown) ? msg.unknown : []);
      // What the socket now holds: a topic subscribed after `ready` comes up
      // here; one the server withdrew (its plugin failed) goes down.
      const held = Array.isArray(msg.topics) ? new Set(msg.topics) : null;
      setLinks((name) => (held ? held.has(name) : topics.get(name).up) && !unknown.has(name));
      setOffers((name) => (unknown.has(name) ? false : held?.has(name) ? true : null));
      break;
    }
    case "pong":
      break;
    default: {
      const topic = topics.get(msg.type);
      if (!topic) return;
      try {
        topicFrame(msg.type, topic, msg);
      } catch (error) {
        // A subscriber's bug must not tear out of the socket loop.
        console.error(`[events] ${msg.type} frame:`, error);
      }
    }
  }
}

export function subscribeEventsTopic(name, { onFrame, onLink, onOffer } = {}) {
  if (typeof name !== "string" || !name || typeof onFrame !== "function" || topics.has(name)) return false;
  topics.set(name, {
    onFrame, onLink, onOffer, up: false, offered: null, lastSeq: null, resyncing: false, pendingFull: "subscribe",
  });
  if (!started) {
    started = true;
    document.addEventListener("visibilitychange", sendVisibility);
    channel.connect();
    return true;
  }
  if (channel.socket?.readyState === WebSocket.OPEN) channel.send({ type: "subscribe", topics: [name] });
  return true;
}
