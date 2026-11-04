// Slack events relay — the laptop half (the Worker half is cloudflare/slack-relay/;
// operator view and runbook: docs/agents/slack.md "Slack events relay").
//
// WHY: a Socket Mode app needs a live consumer to ACK every delivery. While the
// MacBook sleeps lid-closed for hours nothing ACKs, more than 95% of deliveries
// fail within an hour and Slack disables the app's event subscriptions (the
// 2026-10-21 incident; turning them back on is manual). The relay is an
// always-on Cloudflare Worker that takes Slack's HTTP Request URL deliveries,
// ACKs each one only after storing it durably, and forwards them over ONE
// WebSocket to this server whenever it is awake, replaying the buffer on
// reconnect.
//
// The relay speaks Socket Mode's frames (hello, events_api with an envelope_id,
// disconnect; our {envelope_id} ACK deletes the buffered event), so server.js
// runs relay frames through the same handleSlackSocketFrame and the same
// supervisor (slack-socket-supervisor.js). Only the connect step differs: the
// configured URL plus a bearer header instead of apps.connections.open. This
// module holds the relay-only pieces, pure over injected timers, and logs
// nothing; a caller never logs the token or the URL's query
// (describeSlackRelayUrl is the loggable form).
//
// Frames a relay adds to Socket Mode's: hello.relay = {version, buffered,
// oldestReceivedAt, dropped, now} (now: the Worker's clock in ms; an older
// Worker omits it); events_api.relay = {seq, receivedAt, replay} (replay: Slack
// delivered it before this connection was accepted; receivedAt on the Worker's
// clock); and {"type":"pong"}, the Worker's answer to our application ping.

export const SLACK_RELAY_PING_FRAME = '{"type":"ping"}';
export const SLACK_RELAY_PONG_TYPE = "pong";
// The Worker keeps one consumer: a newer connection closes the older one with
// this code. Reconnecting at once would take the relay back and start a
// tug-of-war with that other consumer, so the supervisor waits this long first.
export const SLACK_RELAY_REPLACED_CLOSE_CODE = 4000;
export const SLACK_RELAY_REPLACED_RECONNECT_FLOOR_MS = 60_000;
// event_ids remembered for dedupe: the relay re-sends un-ACKed frames after a
// reconnect and Slack retries a delivery the relay already ACKed and forwarded.
export const SLACK_RELAY_DEDUPE_CAP = 2_000;
// A replay batch ends when every buffered event the hello announced arrived, or
// after this long without a replay frame, or at the latest after REPLAY_MAX_MS.
export const SLACK_RELAY_REPLAY_QUIET_MS = 1_500;
export const SLACK_RELAY_REPLAY_MAX_MS = 60_000;
// A frame that waited in the relay longer than this (on the relay's clock) is a
// replay even when relay.replay is false: the relay decides replay only when it
// accepts a connection, so a backlog that built while this server was
// suspended but its WebSocket survived (a short lid-closed nap) arrives as
// "live". Live frames arrive within milliseconds of Slack's POST.
export const SLACK_RELAY_STALE_FRAME_MS = 30_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function parseRelayUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") return null;
  if (url.username || url.password || url.hash) return null;
  return url;
}

// SLACK_RELAY_URL (wss://<worker host>/relay/connect) + SLACK_RELAY_TOKEN, both
// or none. Returns { enabled: true, url, token } or { enabled: false, problem }
// (problem is null when neither is set: Socket Mode, exactly as before the relay).
// Plain ws:// is accepted for a loopback relay only (the probes' fake one): the
// bearer token must never cross a network in the clear. `env` is required
// (server.js passes the SecretStore's credentialEnv).
export function slackRelayConfig(env) {
  const rawUrl = typeof env.SLACK_RELAY_URL === "string" ? env.SLACK_RELAY_URL.trim() : "";
  const token = typeof env.SLACK_RELAY_TOKEN === "string" ? env.SLACK_RELAY_TOKEN.trim() : "";
  if (!rawUrl && !token) return { enabled: false, problem: null };
  if (!rawUrl) return { enabled: false, problem: "SLACK_RELAY_TOKEN is set without SLACK_RELAY_URL" };
  if (!token) return { enabled: false, problem: "SLACK_RELAY_URL is set without SLACK_RELAY_TOKEN" };
  const url = parseRelayUrl(rawUrl);
  if (!url) return { enabled: false, problem: "SLACK_RELAY_URL is not a wss:// URL" };
  if (url.protocol === "ws:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { enabled: false, problem: "SLACK_RELAY_URL must use wss:// (ws:// only for a loopback relay)" };
  }
  return { enabled: true, url: url.href, token };
}

// The URL without its query (or anything secret), for a log line.
export function describeSlackRelayUrl(value) {
  const url = parseRelayUrl(value);
  return url ? `${url.protocol}//${url.host}${url.pathname}` : "(invalid relay URL)";
}

// The supervisor's open step for the relay: the same result shape as
// openSlackSocketUrl, with no network call. The token rides the Authorization
// header (the Worker never accepts it in the URL).
export function openSlackRelayTarget(config) {
  return {
    data: { ok: true, url: config.url },
    status: 200,
    retryAfter: Number.NaN,
    wsOptions: { headers: { Authorization: `Bearer ${config.token}` } },
  };
}

function nonNegativeInteger(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// Per-connection relay bookkeeping: event_id dedupe and replay batching.
//
// Replay: a hello announcing `buffered` > 0 opens a batch. Every replay frame
// (isReplayFrame; one arriving with no batch open opens one) counts toward it;
// the batch drains when all announced frames arrived, after quietMs without
// one, or after maxMs. onReplayDrained({ generation, frames, expected, reason,
// durationMs }) then fires ONCE, always from a microtask, so the frame that
// completed the batch has been applied before the caller's catch-up read
// starts. noteDown() abandons an open batch without draining it (the caller's
// socket-down catch-up covers it, and the next hello announces what is left).
// liveSince() tells the caller when the connection became accountable for
// live delivery: not while a batch is open, since events Slack sends meanwhile
// queue behind the backlog.
export function createSlackRelayInbox({
  dedupeCap = SLACK_RELAY_DEDUPE_CAP,
  quietMs = SLACK_RELAY_REPLAY_QUIET_MS,
  maxMs = SLACK_RELAY_REPLAY_MAX_MS,
  staleMs = SLACK_RELAY_STALE_FRAME_MS,
  onReplayDrained = () => {},
  now = Date.now,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  queueMicrotaskFn = queueMicrotask,
} = {}) {
  const seen = new Map(); // event_id -> true; Map order = least recently seen first
  let replay = null; // { generation, expected, frames, startedAt, quietTimer, maxTimer }
  let lastReplay = null;
  let batches = 0;
  // The relay's clock minus ours, from the newest hello's `now` (null: that
  // hello had none, an older Worker; ages then use offset 0, as clock skew is
  // small next to staleMs).
  let clockOffsetMs = null;

  // True when this event_id was already seen (the frame must not be applied
  // twice); otherwise remembers it. Frames without an event_id never dedupe.
  function isDuplicate(eventId) {
    if (typeof eventId !== "string" || !eventId) return false;
    if (seen.has(eventId)) {
      seen.delete(eventId);
      seen.set(eventId, true);
      return true;
    }
    seen.set(eventId, true);
    while (seen.size > dedupeCap) seen.delete(seen.keys().next().value);
    return false;
  }

  function arm(fn, ms) {
    const timer = setTimeoutFn(fn, ms);
    timer?.unref?.();
    return timer;
  }

  function clearTimers(batch) {
    if (batch?.quietTimer) clearTimeoutFn(batch.quietTimer);
    if (batch?.maxTimer) clearTimeoutFn(batch.maxTimer);
  }

  function armQuiet(batch) {
    if (batch.quietTimer) clearTimeoutFn(batch.quietTimer);
    batch.quietTimer = arm(() => finish(batch, "quiet"), quietMs);
  }

  function start(generation, expected) {
    clearTimers(replay);
    const batch = { generation, expected, frames: 0, startedAt: now(), quietTimer: null, maxTimer: null };
    replay = batch;
    batches += 1;
    armQuiet(batch);
    batch.maxTimer = arm(() => finish(batch, "max"), maxMs);
    return batch;
  }

  function finish(batch, reason) {
    if (replay !== batch) return;
    clearTimers(batch);
    replay = null;
    const drained = {
      generation: batch.generation,
      frames: batch.frames,
      expected: batch.expected,
      reason,
      durationMs: Math.max(0, now() - batch.startedAt),
    };
    lastReplay = { ...drained, startedAt: batch.startedAt, drainedAt: now() };
    queueMicrotaskFn(() => onReplayDrained(drained));
  }

  // A relay hello on `generation`. Returns true when a replay batch opened.
  function noteHello(generation, relayStats) {
    if (replay) {
      clearTimers(replay);
      replay = null;
    }
    const relayNow = Number(relayStats?.now);
    clockOffsetMs = Number.isFinite(relayNow) && relayNow > 0 ? relayNow - now() : null;
    const expected = nonNegativeInteger(relayStats?.buffered);
    if (expected) start(generation, expected);
    return Boolean(replay);
  }

  // When the relay received this frame's event, on our clock (null: unknown).
  function receivedAtLocal(relayMeta) {
    const receivedAt = Number(relayMeta?.receivedAt);
    if (!Number.isFinite(receivedAt) || receivedAt <= 0) return null;
    return receivedAt - (clockOffsetMs ?? 0);
  }

  // Is this events_api frame (its `relay` block) a replay, to apply as a hint?
  // Either the relay says so (buffered before this connection was accepted) or
  // it waited in the relay longer than staleMs (see SLACK_RELAY_STALE_FRAME_MS).
  function isReplayFrame(relayMeta) {
    if (relayMeta?.replay === true) return true;
    const receivedAt = receivedAtLocal(relayMeta);
    return receivedAt != null && now() - receivedAt > staleMs;
  }

  function noteReplayFrame(generation) {
    const batch = replay && replay.generation === generation ? replay : start(generation, null);
    batch.frames += 1;
    if (batch.expected != null && batch.frames >= batch.expected) finish(batch, "complete");
    else armQuiet(batch);
  }

  function noteDown() {
    if (!replay) return;
    clearTimers(replay);
    replay = null;
  }

  // Since when the connection on `generation` delivers live: null while a
  // batch is open, else when its newest batch drained, else 0 (it never
  // replayed: live since its hello).
  function liveSince(generation) {
    if (replay) return null;
    return lastReplay?.generation === generation ? lastReplay.drainedAt : 0;
  }

  function iso(ms) {
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }

  // Operator view (no ids or content).
  function snapshot() {
    return {
      replaying: Boolean(replay),
      current: replay
        ? { expected: replay.expected, frames: replay.frames, startedAt: iso(replay.startedAt) }
        : null,
      last: lastReplay
        ? {
            expected: lastReplay.expected,
            frames: lastReplay.frames,
            reason: lastReplay.reason,
            startedAt: iso(lastReplay.startedAt),
            drainedAt: iso(lastReplay.drainedAt),
          }
        : null,
      batches,
      clockOffsetMs,
      dedupe: { size: seen.size, cap: dedupeCap },
    };
  }

  return {
    isDuplicate,
    noteHello,
    isReplayFrame,
    receivedAtLocal,
    noteReplayFrame,
    noteDown,
    liveSince,
    isReplaying: () => Boolean(replay),
    snapshot,
  };
}
