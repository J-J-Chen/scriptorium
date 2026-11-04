// src/server/http/events-socket.js — the events socket (phase 5 increment
// 5.18): one WS per tab at /api/events/socket that pushes what a tab used to
// poll or stream. Its core topic is `terminals`, the GET /api/terminals
// inventory, which replaces the FE's 1.5 s poll; since 5.19 a plugin's push
// topic (`requests`, `slack`) carries what its SSE stream sent. Import-free
// (S3): server.js hands in the summaries, the lifecycle's every() and the boot
// id, and hands the plugin host `publisher` (offer, withdraw, publish);
// attachStoreChannel (ws-channel.js) is the transport (attach, pump, detach,
// the 15 s ws-level keepalive that terminates a dead socket), wired in
// server.js.
//
// The protocol (JSON text frames; any other or malformed frame is ignored):
//   client -> server
//     {type:"subscribe", topics:[...]}  adds each known topic to this socket
//         (additive). Answered with {type:"subscribed", topics, unknown}: every
//         topic the socket now holds, and the names it sent that this server
//         does not offer (ignored). Naming a topic again is its resync:
//         `terminals` then sends a visible socket a fresh full frame, a push
//         topic its full marker.
//     {type:"visibility", hidden:bool}  the tab's visibility (a socket starts
//         visible, so a hidden tab sends this BEFORE subscribe). Only a change
//         counts: hidden -> visible sends a terminals full frame; a non-boolean
//         is ignored. Push topics never look at it.
//     {type:"ping"}  -> {type:"pong"}
//   server -> client
//     {type:"ready", bootId, topics}  on connect; topics = the ones offered:
//         `terminals`, then each push topic in the order offered.
//     {type:"terminals", seq, full:true, terminals}  the whole inventory, in
//         GET /api/terminals' order, at seq.
//     {type:"terminals", seq, changed, removed}  changed = the full summary of
//         every id that is new or differs (a new id goes at the end, as the
//         server's list adds it), removed = the ids gone; both always arrays,
//         never both empty.
//     {type:<push topic>, seq, full:true}  right after `subscribed`, for each
//         push topic the subscribe named: no data, "you are in sync from seq:
//         run your resync" (the SSE stream's `connected` event).
//     {type:<push topic>, seq, payload}  one publish: payload is exactly what
//         the publisher passed (the SSE event's data).
//     {type:"shutdown", bootId}  at shutdown, ahead of the 1012 close.
//
// seq: one counter per topic per boot, from 0. It rises by exactly 1 each time
// the topic's state changes (a terminals delta, a push topic's publish),
// whether or not any socket gets that frame; a full frame carries the current
// seq and is the state at it. A socket that is subscribed (and, for
// terminals, visible) gets every frame from its full frame on, so after seq S
// the next frame is S+1: anything else is a gap, and the socket resyncs by
// subscribing again. A restart starts again at 0 (ready's bootId).
//
// Visibility: the terminals topic recomputes the summaries every `tickMs` only
// while at least one subscribed socket is visible (the every() timer exists
// only then), diffs them per id by stable JSON (key order never counts) and
// sends nothing when nothing changed. A hidden socket gets no terminals frame;
// turning visible (or subscribing while visible) runs the diff at once (the
// in-sync sockets get its delta) and then sends that socket a full frame.
// A push topic goes to every socket subscribed to it, hidden or not (as its
// SSE stream did), and sends no full marker on a visibility change.
//
// Push topics (5.19): the plugin host offers one per plugin whose manifest
// says `events: true`, named its id, before that plugin's register(), and
// withdraws it if the plugin fails; only an offered name is in ready.topics
// (else it is `unknown`). A withdrawn topic's subscribers keep it in their
// list but get nothing more. offer() refuses a name that is taken (a core
// topic, a control frame's type, one already offered) or not a lowercase id.

export const EVENTS_TICK_MS = 1000;
export const EVENTS_TOPICS = Object.freeze(["terminals"]);
// Frame types a push topic may never take (the FE's switch reads them first).
const RESERVED_TYPES = Object.freeze(["ready", "subscribed", "pong", "shutdown", "subscribe", "visibility", "ping"]);
const PUSH_TOPIC_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const TICK_NAME = "events terminals";
const MAX_TOPICS = 32;

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// JSON with every object's keys sorted, so two equal values serialize equally
// whatever their key order; otherwise exactly JSON.stringify (undefined
// members dropped, toJSON honoured), i.e. the frame a client receives.
export function stableJson(value) {
  return JSON.stringify(value, (_key, member) =>
    isPlainObject(member)
      ? Object.fromEntries(Object.keys(member).sort().map((key) => [key, member[key]]))
      : member);
}

// One diff of the inventory: `baseline` is the previous result's `next` (a Map
// id -> {key, summary}; empty at first), `summaries` the new list. An entry
// without a string id, or a repeated id, is skipped. Pure.
export function diffInventory(baseline, summaries) {
  const next = new Map();
  const changed = [];
  for (const summary of Array.isArray(summaries) ? summaries : []) {
    const id = summary?.id;
    if (typeof id !== "string" || !id || next.has(id)) continue;
    const key = stableJson(summary);
    next.set(id, { key, summary });
    if (baseline.get(id)?.key !== key) changed.push(summary);
  }
  const removed = [...baseline.keys()].filter((id) => !next.has(id));
  return { next, changed, removed };
}

// terminalSummaries() -> the GET /api/terminals list; every(name, ms, fn) ->
// cancel | null (lifecycle.every: unref'd, cleared by stopAll, null after it).
// Returns the store interface attachStoreChannel drives (attachConnection,
// handleConnectionMessage, detachConnection), plus stop() for shutdown,
// stats() for /api/diagnostics `events`, and the push topics' `publisher`
// (also offerTopic, withdrawTopic, publish).
export function createEventsSocket({
  bootId = null, terminalSummaries, every, tickMs = EVENTS_TICK_MS, log = console,
} = {}) {
  if (typeof terminalSummaries !== "function") throw new TypeError("events socket: terminalSummaries is not a function");
  if (typeof every !== "function") throw new TypeError("events socket: every is not a function");
  // name -> {seq}, in the order offered (5.19).
  const pushTopics = new Map();
  const isOffered = (topic) => EVENTS_TOPICS.includes(topic) || pushTopics.has(topic);
  const offeredTopics = () => [...EVENTS_TOPICS, ...pushTopics.keys()];
  const connections = new Map();
  let connSeq = 0;
  let seq = 0;
  let baseline = new Map();
  let cancelTick = null;
  let failing = false;
  let stopped = false;

  // `text` is `frame` serialized once for every recipient (sendRaw, the
  // channel's raw option); a connection without sendRaw gets the object.
  function deliver(conn, frame, text = null) {
    try {
      if (conn.sendRaw) conn.sendRaw(text ?? JSON.stringify(frame));
      else conn.send(frame);
    } catch (error) {
      log.warn?.("[events] send failed:", error?.message || error);
    }
  }
  const send = (conn, frame) => deliver(conn, frame);

  // Subscribed to terminals and visible: the sockets the topic serves.
  const wantsTerminals = (conn) => conn.topics.has("terminals") && !conn.hidden;

  // The every() timer exists exactly while some socket wants terminals.
  function updateTicking() {
    const needed = !stopped && [...connections.values()].some(wantsTerminals);
    if (needed && !cancelTick) {
      cancelTick = every(TICK_NAME, tickMs, pump) || null;
    } else if (!needed && cancelTick) {
      cancelTick();
      cancelTick = null;
    }
  }

  // Recompute and diff; a change advances seq and goes to every in-sync socket.
  // False when the summaries could not be read (nothing changes then).
  function sync() {
    let summaries;
    try {
      summaries = terminalSummaries();
    } catch (error) {
      if (!failing) log.warn?.("[events] terminal summaries failed:", error?.message || error);
      failing = true;
      return false;
    }
    failing = false;
    const { next, changed, removed } = diffInventory(baseline, summaries);
    baseline = next;
    if (!changed.length && !removed.length) return true;
    seq += 1;
    const frame = { type: "terminals", seq, changed, removed };
    const text = JSON.stringify(frame);
    for (const conn of connections.values()) {
      if (wantsTerminals(conn) && conn.synced) deliver(conn, frame, text);
    }
    return true;
  }

  // The tick, and the immediate run after a subscribe or a turn visible: the
  // diff first, then a full frame to each socket that wants one.
  function pump() {
    if (stopped) return;
    if (!sync()) return;
    let frame = null;
    let text = null;
    for (const conn of connections.values()) {
      if (!wantsTerminals(conn) || conn.synced) continue;
      if (!frame) {
        frame = { type: "terminals", seq, full: true, terminals: [...baseline.values()].map((entry) => entry.summary) };
        text = JSON.stringify(frame);
      }
      deliver(conn, frame, text);
      conn.synced = true;
    }
  }

  function subscribe(conn, msg) {
    const known = [];
    const unknown = [];
    for (const topic of Array.isArray(msg.topics) ? msg.topics.slice(0, MAX_TOPICS) : []) {
      if (typeof topic !== "string") continue;
      (isOffered(topic) ? known : unknown).push(topic);
    }
    for (const topic of known) conn.topics.add(topic);
    send(conn, { type: "subscribed", topics: [...conn.topics], unknown: [...new Set(unknown)] });
    // Each push topic named: its full marker, at the seq the next publish follows.
    for (const topic of new Set(known)) {
      const push = pushTopics.get(topic);
      if (push) send(conn, { type: topic, seq: push.seq, full: true });
    }
    if (!known.includes("terminals")) return;
    conn.synced = false;
    updateTicking();
    pump();
  }

  // --- push topics (5.19) ------------------------------------------------------
  // True when `topic` is now offered; false when it is taken or not an id.
  function offerTopic(topic) {
    if (stopped || typeof topic !== "string" || !PUSH_TOPIC_RE.test(topic)
      || RESERVED_TYPES.includes(topic) || isOffered(topic)) return false;
    pushTopics.set(topic, { seq: 0 });
    return true;
  }

  // No longer offered, and out of every socket's list: nothing more is sent.
  function withdrawTopic(topic) {
    if (!pushTopics.delete(topic)) return false;
    for (const conn of connections.values()) conn.topics.delete(topic);
    return true;
  }

  // One frame to every socket subscribed to `topic`, hidden or not; seq +1
  // whether or not any socket holds it. False (seq unchanged) when the topic
  // is not offered, after stop, or when the payload does not serialize.
  function publish(topic, payload) {
    const push = stopped ? null : pushTopics.get(topic);
    if (!push) return false;
    const frame = { type: topic, seq: push.seq + 1, payload };
    let text;
    try {
      text = JSON.stringify(frame);
    } catch (error) {
      log.warn?.(`[events] ${topic} payload does not serialize:`, error?.message || error);
      return false;
    }
    push.seq = frame.seq;
    for (const conn of connections.values()) {
      if (conn.topics.has(topic)) deliver(conn, frame, text);
    }
    return true;
  }

  function visibility(conn, msg) {
    if (typeof msg.hidden !== "boolean" || msg.hidden === conn.hidden) return;
    conn.hidden = msg.hidden;
    conn.synced = false;
    updateTicking();
    if (!conn.hidden && conn.topics.has("terminals")) pump();
  }

  const handlers = {
    subscribe,
    visibility,
    ping: (conn) => send(conn, { type: "pong" }),
  };

  return {
    attachConnection({ send: sendFrame, sendRaw: sendText }) {
      const conn = {
        id: `e${++connSeq}`, send: sendFrame, sendRaw: sendText, topics: new Set(), hidden: false, synced: false,
      };
      connections.set(conn.id, conn);
      send(conn, { type: "ready", bootId, topics: offeredTopics() });
      return conn;
    },
    handleConnectionMessage(conn, raw) {
      if (stopped || !conn || !connections.has(conn.id)) return;
      let msg;
      try {
        msg = typeof raw === "string" ? JSON.parse(raw) : raw;
      } catch {
        return;
      }
      if (!isPlainObject(msg) || typeof msg.type !== "string" || !Object.hasOwn(handlers, msg.type)) return;
      handlers[msg.type](conn, msg);
    },
    detachConnection(conn) {
      if (!conn || !connections.delete(conn.id)) return;
      updateTicking();
    },
    // Shutdown's first pass: no more frames, the timer gone, then each socket
    // told (the 1012 sweep follows).
    stop() {
      if (stopped) return;
      stopped = true;
      if (cancelTick) cancelTick();
      cancelTick = null;
      for (const conn of connections.values()) send(conn, { type: "shutdown", bootId });
      connections.clear();
    },
    // seq: every offered topic's; subscribers: each push topic's sockets
    // (hidden ones too: they get its frames).
    stats: () => ({
      connections: connections.size,
      terminalsSubscribers: [...connections.values()].filter(wantsTerminals).length,
      ticking: Boolean(cancelTick),
      seq: { terminals: seq, ...Object.fromEntries([...pushTopics].map(([name, push]) => [name, push.seq])) },
      subscribers: Object.fromEntries([...pushTopics.keys()].map((name) =>
        [name, [...connections.values()].filter((conn) => conn.topics.has(name)).length])),
    }),
    offerTopic,
    withdrawTopic,
    publish,
    // What server.js hands the plugin host (core.events): nothing else.
    publisher: Object.freeze({ offer: offerTopic, withdraw: withdrawTopic, publish }),
  };
}
