// Slack Socket Mode event-delivery monitor: delivery counters + the
// silent-delivery detector ("Slack stopped sending events").
//
// WHY: Slack can DISABLE an app's event subscriptions while its Socket Mode
// connection stays perfectly healthy (hello, pings, refresh disconnects all
// normal). The Events API rule: when more than 95% of deliveries fail over 60
// minutes (for an app receiving at least 1,000 events an hour), Slack turns the
// app's event subscriptions off and emails the owner; turning them back on is
// manual, in the app's Event Subscriptions settings. A Socket Mode app hits it
// when no connection is open for about an hour (laptop asleep, server down).
// Until then the notification reader's REST correctness floors keep finding
// activity "missed by Socket Mode" and recycle the socket every few minutes,
// which cannot help: every fresh connection is just as silent.
//
// This module is pure state over an injected clock. server.js feeds it every
// Socket Mode frame, ready/down edge and heartbeat death; the notification
// reader (slack-notifications.js) feeds it REST missed-activity proofs and asks
// it before each missed-activity recycle. Declared silent when ALL hold:
//   * the socket is ready now, and has been ready across the whole window: the
//     span survives a short reconnect gap (our own recycle, Slack's refresh
//     disconnect) but restarts after a longer outage or a heartbeat death;
//   * no events_api frame arrived in the window (any generation, any event,
//     including frames later dropped by the identity checks);
//   * REST correctness reads kept proving missed realtime activity ACROSS the
//     window: the first and the latest miss inside the span are at least a
//     window apart, and the latest one is recent. A single stray miss (a
//     reconnect race, an event registered late) followed by an ordinary quiet
//     stretch is not evidence: a quiet workspace sends no events either.
// Then onSilentChange({ active: true }) fires ONCE and missed-activity
// recycles back off to one per recycleBackoffMs. The heartbeat's half-open
// repair is untouched (it terminates the socket itself, never through here).
// The first events_api frame clears it (onSilentChange({ active: false })).
// Inert while isEnabled() is false (no app-level token) or windowMs <= 0.
//
// The Slack events relay (slack-events-relay.js) runs through the same
// counters and detector (`transport()` = "relay"): there a connected relay that
// gets no events while REST proves misses means Slack disabled the app's
// Request URL deliveries, the same remedy. A relay replays what Slack
// delivered while this server was away; a replayed frame Slack delivered
// before the current healthy span (relay.receivedAt) is counted but proves
// nothing about delivery now, so it neither clears the state nor restarts the
// span. Duplicates (an event_id seen before) count as frames only.
//
// State is in-memory only: a restart re-arms the window from the first hello.
// A card the previous process raised may still be live in the notification
// store, so the first events_api frame (or an inert evaluate) after boot also
// reports active:false; the caller's clear must be idempotent.

export const SLACK_EVENTS_SILENT_WINDOW_MS = 20 * 60_000;
export const SLACK_EVENTS_SILENT_RECONNECT_GAP_MS = 60_000;
export const SLACK_EVENTS_SILENT_RECYCLE_BACKOFF_MS = 30 * 60_000;
// The latest miss must be at most this old (capped at the window) when the
// detector declares, so it never fires off evidence that has gone stale.
export const SLACK_EVENTS_SILENT_RECENT_PROOF_MS = 5 * 60_000;
export const SLACK_EVENTS_DELIVERY_GENERATION_HISTORY = 4;

function freshCounters() {
  return {
    frames: 0,
    hellos: 0,
    eventsApi: 0,
    messageEvents: 0,
    identityDropped: 0,
    notExplicitlyAuthorized: 0,
    retried: 0,
    lastRetryReason: null,
    disconnects: 0,
    lastDisconnectReason: null,
    // Slack's hello reports how many Socket Mode connections the app has open;
    // more than one means events are being split with another consumer.
    lastNumConnections: null,
    missedRealtimeProofs: 0,
    targetsGaveUp: 0,
    lastEventsApiAt: null,
    // Relay only: frames replayed from its buffer, and frames whose event_id
    // was already seen (a re-send after reconnect, a Slack retry).
    replayed: 0,
    duplicates: 0,
  };
}

function nonNegativeInteger(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function shortReason(value) {
  return typeof value === "string" && value ? value.slice(0, 64) : null;
}

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function formatSlackDeliveryAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function createSlackEventDeliveryMonitor({
  now = Date.now,
  windowMs = SLACK_EVENTS_SILENT_WINDOW_MS,
  reconnectGapMs = SLACK_EVENTS_SILENT_RECONNECT_GAP_MS,
  recycleBackoffMs = SLACK_EVENTS_SILENT_RECYCLE_BACKOFF_MS,
  recentProofMs = SLACK_EVENTS_SILENT_RECENT_PROOF_MS,
  isEnabled = () => true,
  transport = () => "socket",
  onSilentChange = () => {},
  log = console,
} = {}) {
  const totals = { ...freshCounters(), generations: 0 };
  // The newest relay hello's buffer report (relay transport only).
  let relayHello = null;
  // generation -> counters, newest SLACK_EVENTS_DELIVERY_GENERATION_HISTORY only
  // (Slack refreshes the connection about hourly; a long uptime must not grow it).
  const generations = new Map();
  const socket = {
    ready: false,
    generation: null,
    readyAt: null,
    healthySince: null,
    notReadySince: null,
  };
  const recycles = { performed: 0, suppressed: 0, lastAt: null, lastSuppressedGeneration: null };
  // Missed-activity proofs inside the current silent span: the first one, the
  // latest one and how many. A proof from before the span (an older event, an
  // earlier healthy span) no longer counts; see proofsInSpan().
  let firstProofAt = null;
  let lastProofAt = null;
  let proofsSinceFirst = 0;
  let silent = { active: false, since: null, declaredAt: null };
  // A previous process may have left its card live in the store (see header).
  let cardPossiblyLive = true;

  function detectorArmed() {
    return windowMs > 0 && Boolean(isEnabled());
  }

  function countersFor(generation) {
    if (!Number.isSafeInteger(generation)) return null;
    let counters = generations.get(generation);
    if (!counters) {
      counters = { ...freshCounters(), generation, readyAt: null };
      generations.set(generation, counters);
      totals.generations += 1;
      while (generations.size > SLACK_EVENTS_DELIVERY_GENERATION_HISTORY) {
        generations.delete(generations.keys().next().value);
      }
    }
    return counters;
  }

  function bump(generation, field, by = 1) {
    totals[field] += by;
    const counters = countersFor(generation);
    if (counters) counters[field] += by;
    return counters;
  }

  function setLast(generation, field, value) {
    totals[field] = value;
    const counters = countersFor(generation);
    if (counters) counters[field] = value;
  }

  // Like setLast, but a timestamp only ever moves forward (a replayed frame
  // carries the older time Slack delivered it to the relay).
  function setLatest(generation, field, value) {
    if (totals[field] == null || value > totals[field]) totals[field] = value;
    const counters = countersFor(generation);
    if (counters && (counters[field] == null || value > counters[field])) counters[field] = value;
  }

  const isRelay = () => transport() === "relay";

  function changeSilent(active, details) {
    try {
      onSilentChange({ active, ...details });
    } catch (error) {
      log.warn?.("Slack event-delivery state change failed:", error?.message || error);
    }
  }

  function clearSilent(reason) {
    const wasActive = silent.active;
    const since = silent.since;
    silent = { active: false, since: null, declaredAt: null };
    if (!wasActive && !cardPossiblyLive) return false;
    cardPossiblyLive = false;
    if (wasActive) {
      log.log?.(
        `Slack event delivery resumed (${reason}) after ${formatSlackDeliveryAge(now() - since)} without events; cleared the "stopped sending live events" state.`,
      );
    }
    changeSilent(false, { reason, wasActive });
    return wasActive;
  }

  function noteSocketReady(generation) {
    const t = now();
    if (
      socket.healthySince == null ||
      (socket.notReadySince != null && t - socket.notReadySince > reconnectGapMs)
    ) {
      socket.healthySince = t;
    }
    socket.ready = true;
    socket.generation = Number.isSafeInteger(generation) ? generation : socket.generation;
    socket.readyAt = t;
    socket.notReadySince = null;
    const counters = countersFor(generation);
    if (counters) counters.readyAt = t;
  }

  function noteSocketDown() {
    if (socket.ready || socket.notReadySince == null) socket.notReadySince = now();
    socket.ready = false;
  }

  // The heartbeat found a half-open socket: it was NOT healthy, whatever the
  // reconnect gap turns out to be. The healthy span restarts at the next hello.
  function noteHeartbeatDead() {
    socket.healthySince = null;
    noteSocketDown();
  }

  // One Socket Mode (or relay) frame on `generation`. `type` is the envelope
  // type. events_api frames carry the extra classification the handler
  // computed; a relay hello carries its buffer report (`relay`), a relay
  // events_api frame `replay` + `receivedAt`.
  function noteFrame(
    generation,
    {
      type,
      eventType = null,
      retryAttempt = 0,
      retryReason = null,
      identityDropped = false,
      explicitlyAuthorized = false,
      disconnectReason = null,
      numConnections = null,
      relay = null,
      replay = false,
      receivedAt = null,
      duplicate = false,
    } = {},
  ) {
    const t = now();
    bump(generation, "frames");
    if (type === "hello") {
      bump(generation, "hellos");
      if (Number.isSafeInteger(numConnections) && numConnections >= 0) {
        setLast(generation, "lastNumConnections", numConnections);
      }
      if (relay && typeof relay === "object") noteRelayHello(relay, t);
    } else if (type === "disconnect") {
      bump(generation, "disconnects");
      setLast(generation, "lastDisconnectReason", shortReason(disconnectReason));
    } else if (type === "events_api" && duplicate) {
      bump(generation, "duplicates"); // its first copy was counted
    } else if (type === "events_api") {
      noteEventsApi(generation, t, {
        eventType, retryAttempt, retryReason, identityDropped, explicitlyAuthorized, replay, receivedAt,
      });
    }
  }

  function noteEventsApi(
    generation,
    t,
    { eventType, retryAttempt, retryReason, identityDropped, explicitlyAuthorized, replay, receivedAt },
  ) {
    const deliveredAt = replay && Number.isFinite(receivedAt) ? Math.min(t, receivedAt) : t;
    bump(generation, "eventsApi");
    if (replay) bump(generation, "replayed");
    setLatest(generation, "lastEventsApiAt", deliveredAt);
    if (Number(retryAttempt) > 0) {
      bump(generation, "retried");
      setLast(generation, "lastRetryReason", shortReason(retryReason) || "unspecified");
    }
    if (identityDropped) bump(generation, "identityDropped");
    else if (!explicitlyAuthorized) bump(generation, "notExplicitlyAuthorized");
    if (eventType === "message") bump(generation, "messageEvents");
    // A replay of what Slack delivered before the current healthy span says
    // nothing about delivery now (see the header).
    if (replay && socket.healthySince != null && deliveredAt < socket.healthySince) return;
    // Any other events_api frame proves Slack is delivering again, and starts
    // a new silent span: earlier misses no longer count.
    firstProofAt = null;
    proofsSinceFirst = 0;
    clearSilent("events_api frame");
  }

  function noteRelayHello(relay, t) {
    const oldest = Number(relay.oldestReceivedAt);
    relayHello = {
      at: t,
      version: nonNegativeInteger(relay.version),
      buffered: nonNegativeInteger(relay.buffered),
      oldestReceivedAt: Number.isFinite(oldest) && oldest > 0 ? oldest : null,
      dropped: nonNegativeInteger(relay.dropped),
    };
  }

  // A REST correctness read found activity that the CURRENT ready generation
  // never delivered (the reader's missed-realtime evidence).
  function noteMissedRealtime(generation) {
    const t = now();
    const start = silentSpanStart();
    if (firstProofAt == null || start == null || firstProofAt < start) {
      firstProofAt = t;
      proofsSinceFirst = 0;
    }
    lastProofAt = t;
    proofsSinceFirst += 1;
    bump(generation, "missedRealtimeProofs");
  }

  // The proofs that still count: those inside the current silent span.
  function proofsInSpan() {
    const start = silentSpanStart();
    if (start == null || firstProofAt == null || firstProofAt < start) return null;
    return { first: firstProofAt, last: lastProofAt, count: proofsSinceFirst };
  }

  function noteTargetGaveUp(generation) {
    bump(generation, "targetsGaveUp");
  }

  // The start of the current silent span (null while not ready/healthy).
  function silentSpanStart() {
    if (!socket.ready || socket.healthySince == null) return null;
    return Math.max(socket.healthySince, totals.lastEventsApiAt ?? -Infinity);
  }

  function evaluate() {
    if (!detectorArmed()) {
      clearSilent("detector inert");
      return false;
    }
    if (silent.active) return true;
    const start = silentSpanStart();
    if (start == null) return false;
    const t = now();
    if (t - start < windowMs) return false;
    const proofs = proofsInSpan();
    if (!proofs) return false;
    // Misses across the whole window, not one stray miss and then quiet.
    if (proofs.last - proofs.first < windowMs) return false;
    if (t - proofs.last > Math.min(recentProofMs, windowMs)) return false;
    silent = { active: true, since: start, declaredAt: t };
    cardPossiblyLive = true;
    const connection = isRelay() ? "The Slack events relay" : "Slack Socket Mode";
    const disabled = isRelay()
      ? "Slack has probably disabled this app's event subscriptions (its Request URL deliveries)"
      : "Slack has probably disabled this app's event subscriptions";
    log.warn?.(
      `${connection} is connected but Slack sent no events for ${formatSlackDeliveryAge(t - start)} while REST reads kept finding activity it never delivered (${proofs.count} misses over ${formatSlackDeliveryAge(proofs.last - proofs.first)}): ${disabled} (re-enable them in the app's Event Subscriptions settings). Missed-activity reconnects now back off to one per ${formatSlackDeliveryAge(recycleBackoffMs)}. ${summary()}`,
    );
    changeSilent(true, { since: start, declaredAt: t, windowMs });
    return true;
  }

  // Asked before a missed-activity recycle of `generation`. While silent, at
  // most one such recycle per recycleBackoffMs (a fresh connection cannot bring
  // back disabled events). `logSuppressed` is true once per generation so the
  // caller can say why it did not reconnect without logging every read.
  function recycleDecision(generation) {
    const t = now();
    if (!silent.active) return { allowed: true };
    if (recycles.lastAt == null || t - recycles.lastAt >= recycleBackoffMs) {
      return { allowed: true };
    }
    recycles.suppressed += 1;
    const logSuppressed = recycles.lastSuppressedGeneration !== generation;
    recycles.lastSuppressedGeneration = generation;
    return {
      allowed: false,
      logSuppressed,
      nextAllowedInMs: recycleBackoffMs - (t - recycles.lastAt),
    };
  }

  function noteRecycle() {
    recycles.performed += 1;
    recycles.lastAt = now();
  }

  // A new app token (Connect): evidence about the old app no longer applies.
  function reset(reason = "reset") {
    socket.healthySince = null;
    firstProofAt = null;
    lastProofAt = null;
    proofsSinceFirst = 0;
    recycles.lastAt = null;
    recycles.lastSuppressedGeneration = null;
    clearSilent(reason);
  }

  function currentCounters() {
    return socket.generation == null ? null : generations.get(socket.generation) || null;
  }

  // One compact line for the logs (no ids, tokens or message content).
  function summary() {
    const t = now();
    const current = currentCounters();
    const last = totals.lastEventsApiAt == null
      ? "never"
      : `${formatSlackDeliveryAge(t - totals.lastEventsApiAt)} ago`;
    const parts = [];
    if (current) {
      const up = socket.ready && current.readyAt != null
        ? `up ${formatSlackDeliveryAge(t - current.readyAt)}`
        : "down";
      const conns = current.lastNumConnections == null ? "" : `, ${current.lastNumConnections} conns`;
      const relayed = isRelay() ? `, ${current.replayed} replayed, ${current.duplicates} duplicate` : "";
      parts.push(
        `gen ${current.generation} ${up}${conns}: ${current.eventsApi} events_api ` +
          `(${current.messageEvents} message, ${current.identityDropped} identity-dropped, ` +
          `${current.notExplicitlyAuthorized} unauthorized, ${current.retried} retried${relayed})`,
      );
    }
    parts.push(
      `since boot: ${totals.generations} gens, ${totals.eventsApi} events_api ` +
        `(${totals.retried} retried${totals.lastRetryReason ? `, last ${totals.lastRetryReason}` : ""}), ` +
        `last events_api ${last}, ${totals.missedRealtimeProofs} missed-activity proofs, ` +
        `${recycles.performed} recycles (${recycles.suppressed} held), ` +
        `${totals.targetsGaveUp} targets gave up`,
    );
    return `[${isRelay() ? "relay" : "socket"} ${parts.join("; ")}]`;
  }

  function publicCounters(counters) {
    if (!counters) return null;
    const { lastEventsApiAt, readyAt, ...rest } = counters;
    return {
      ...rest,
      ...(readyAt === undefined ? {} : { readyAt: iso(readyAt) }),
      lastEventsApiAt: iso(lastEventsApiAt),
    };
  }

  // Read-only operator view (no ids, tokens or message content).
  function snapshot() {
    const start = silentSpanStart();
    const proofs = proofsInSpan();
    return {
      enabled: detectorArmed(),
      transport: isRelay() ? "relay" : "socket",
      windowMs,
      ...(isRelay()
        ? {
            relay: {
              hello: relayHello && {
                at: iso(relayHello.at),
                version: relayHello.version,
                buffered: relayHello.buffered,
                oldestReceivedAt: iso(relayHello.oldestReceivedAt),
                dropped: relayHello.dropped,
              },
            },
          }
        : {}),
      socket: {
        ready: socket.ready,
        generation: socket.generation,
        readyAt: iso(socket.readyAt),
        healthySince: iso(socket.healthySince),
      },
      current: publicCounters(currentCounters()),
      // The retained per-generation detail, oldest first.
      recentGenerations: [...generations.values()].map(publicCounters),
      process: publicCounters(totals),
      recycles: {
        performed: recycles.performed,
        suppressed: recycles.suppressed,
        lastAt: iso(recycles.lastAt),
        backoffMs: recycleBackoffMs,
      },
      silent: {
        active: silent.active,
        since: iso(silent.since),
        declaredAt: iso(silent.declaredAt),
        quietForMs: start == null ? null : Math.max(0, now() - start),
        // Proofs inside the current silent span (0 and null: none since it began).
        missedProofsInSpan: proofs ? proofs.count : 0,
        firstMissedProofAt: proofs ? iso(proofs.first) : null,
        lastMissedProofAt: iso(lastProofAt),
      },
    };
  }

  return {
    noteSocketReady,
    noteSocketDown,
    noteHeartbeatDead,
    noteFrame,
    noteMissedRealtime,
    noteTargetGaveUp,
    evaluate,
    recycleDecision,
    noteRecycle,
    reset,
    summary,
    snapshot,
    isSilent: () => silent.active,
  };
}
