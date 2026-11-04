// Probe: the Slack Socket Mode event-delivery monitor (slack-event-delivery.js).
// Pure: an injected clock and captured callbacks, no server, no network.
// Regression target = the 2026-10 incident: Slack disabled the app's event
// subscriptions while Socket Mode stayed healthy, and the reader recycled the
// socket every few minutes forever. Pins: the silent detector's three
// conditions (healthy span across short reconnect gaps, zero events_api frames,
// REST missed-activity proofs inside the span that keep coming across the whole
// window, the latest one recent; a lone stray miss and then quiet never trips),
// exactly one state change per
// transition, the events_api clear (including a card left by a previous
// process), the recycle backoff, inertness without an app token, and the
// counters/summary/snapshot shapes (no ids or content). The events relay
// transport: its hello stats and replay/duplicate counters, the relay wording,
// and a replay of what Slack delivered before the healthy span neither clearing
// the state nor restarting the span (a fresher one does).
import {
  createSlackEventDeliveryMonitor,
  formatSlackDeliveryAge,
  SLACK_EVENTS_DELIVERY_GENERATION_HISTORY,
  SLACK_EVENTS_SILENT_RECENT_PROOF_MS,
  SLACK_EVENTS_SILENT_RECYCLE_BACKOFF_MS,
  SLACK_EVENTS_SILENT_WINDOW_MS,
} from "../server/slack-event-delivery.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

const MIN = 60_000;

function harness({ enabled = true, windowMs = 20 * MIN, throwOnChange = false, transport = "socket" } = {}) {
  let t = 1_000_000;
  const changes = [];
  const logs = [];
  const state = { enabled };
  const monitor = createSlackEventDeliveryMonitor({
    now: () => t,
    windowMs,
    isEnabled: () => state.enabled,
    transport: () => transport,
    onSilentChange: (change) => {
      changes.push(change);
      if (throwOnChange) throw new Error("store unavailable");
    },
    log: {
      log: (...args) => logs.push(["log", args.join(" ")]),
      warn: (...args) => logs.push(["warn", args.join(" ")]),
    },
  });
  return {
    monitor,
    changes,
    logs,
    state,
    at: (ms) => {
      t = 1_000_000 + ms;
    },
  };
}

const events = (monitor, generation, extra = {}) =>
  monitor.noteFrame(generation, { type: "events_api", eventType: "message", ...extra });

// --- defaults -----------------------------------------------------------------
check("default window is 20 minutes", SLACK_EVENTS_SILENT_WINDOW_MS === 20 * MIN);
check("default recycle backoff is 30 minutes", SLACK_EVENTS_SILENT_RECYCLE_BACKOFF_MS === 30 * MIN);
check("the latest miss must be at most 5 minutes old", SLACK_EVENTS_SILENT_RECENT_PROOF_MS === 5 * MIN);
check(
  "age formatting covers ms/s/m/h",
  formatSlackDeliveryAge(250) === "250ms" &&
    formatSlackDeliveryAge(4_000) === "4s" &&
    formatSlackDeliveryAge(3 * MIN) === "3m" &&
    formatSlackDeliveryAge(90 * MIN) === "1.5h",
);

// --- (1) the basic trip: misses keep coming across the whole window ---------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.at(1 * MIN);
  h.monitor.noteMissedRealtime(1);
  h.at(20 * MIN);
  check(
    "one miss and then a quiet window does not trip",
    h.monitor.evaluate() === false && h.changes.length === 0,
  );
  h.at(21 * MIN - 1);
  h.monitor.noteMissedRealtime(1);
  check(
    "misses just short of a window apart do not trip",
    h.monitor.evaluate() === false && h.changes.length === 0,
  );
  h.at(21 * MIN);
  h.monitor.noteMissedRealtime(1);
  const tripped = h.monitor.evaluate();
  check(
    "a healthy, event-silent window with misses across it trips exactly once",
    tripped === true && h.changes.length === 1 && h.changes[0].active === true,
    JSON.stringify(h.changes),
  );
  h.at(25 * MIN);
  h.monitor.noteMissedRealtime(1);
  h.monitor.evaluate();
  h.monitor.evaluate();
  check("re-evaluating while silent reports nothing new", h.changes.length === 1);
  check(
    "the trip logs one warning naming the cause, the misses and the backoff",
    h.logs.filter(([level, line]) => level === "warn" && line.includes("event subscriptions")).length === 1 &&
      h.logs.some(([, line]) => line.includes("3 misses over 20m")) &&
      h.logs.some(([, line]) => line.includes("one per 30m")),
    JSON.stringify(h.logs),
  );
  const snap = h.monitor.snapshot();
  check(
    "snapshot reports the silent state with ISO times",
    snap.enabled === true &&
      snap.silent.active === true &&
      snap.silent.since === new Date(1_000_000).toISOString() &&
      snap.silent.declaredAt === new Date(1_000_000 + 21 * MIN).toISOString() &&
      snap.silent.missedProofsInSpan === 4 &&
      snap.silent.firstMissedProofAt === new Date(1_000_000 + 1 * MIN).toISOString() &&
      snap.silent.lastMissedProofAt === new Date(1_000_000 + 25 * MIN).toISOString() &&
      snap.socket.ready === true &&
      snap.socket.generation === 1 &&
      snap.process.eventsApi === 0 &&
      snap.process.missedRealtimeProofs === 4,
    JSON.stringify(snap),
  );

  // (8) the first events_api frame clears it, once.
  h.at(26 * MIN);
  events(h.monitor, 1);
  check(
    "an events_api frame clears the silent state exactly once",
    h.changes.length === 2 && h.changes[1].active === false && h.monitor.isSilent() === false,
    JSON.stringify(h.changes),
  );
  check(
    "...and starts a new span with no misses in it",
    h.monitor.snapshot().silent.missedProofsInSpan === 0 &&
      h.monitor.snapshot().silent.firstMissedProofAt === null,
  );
  events(h.monitor, 1);
  check("later frames do not re-clear", h.changes.length === 2);
  check(
    "the clear is logged",
    h.logs.some(([level, line]) => level === "log" && line.includes("resumed")),
  );
}

// --- (1b) a stray miss right after a delivered event, then a quiet workspace --
// (the review's false positive: events flow, one REST read races a reconnect,
// then nobody writes for an hour).
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.at(2 * MIN);
  events(h.monitor, 1);
  const afterBootClear = h.changes.length;
  h.at(2 * MIN + 500);
  h.monitor.noteMissedRealtime(1);
  let trippedQuiet = false;
  for (let minute = 5; minute <= 60; minute += 5) {
    h.at(minute * MIN);
    if (h.monitor.evaluate()) trippedQuiet = true;
  }
  check(
    "one stray miss after a delivered event and an hour of quiet reads never trips",
    trippedQuiet === false && h.changes.length === afterBootClear && !h.monitor.isSilent(),
    JSON.stringify(h.changes),
  );
  h.at(61 * MIN);
  h.monitor.noteMissedRealtime(1);
  check(
    "a second miss a window later (still no events) does trip",
    h.monitor.evaluate() === true && h.changes.at(-1)?.active === true,
  );
}

// --- (1c) the latest miss must be recent --------------------------------------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.at(1 * MIN);
  h.monitor.noteMissedRealtime(1);
  h.at(21 * MIN);
  h.monitor.noteMissedRealtime(1); // nobody evaluated at this read
  h.at(27 * MIN);
  check("misses across the window, but the latest 6m old, do not trip", h.monitor.evaluate() === false);
  h.at(28 * MIN);
  h.monitor.noteMissedRealtime(1);
  check("...a fresh miss then trips", h.monitor.evaluate() === true);
}

// --- (2) the proofs must fall inside the silent span --------------------------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.at(25 * MIN);
  check("no proof -> no trip", h.monitor.evaluate() === false && h.changes.length === 0);

  const g = harness();
  g.at(0);
  g.monitor.noteSocketReady(1);
  g.at(1 * MIN);
  g.monitor.noteMissedRealtime(1);
  g.at(9 * MIN);
  g.monitor.noteMissedRealtime(1);
  g.at(10 * MIN);
  events(g.monitor, 1); // boot clear (card possibly left by a previous process)
  const afterBootClear = g.changes.length;
  g.at(31 * MIN);
  g.monitor.noteMissedRealtime(1);
  check(
    "misses older than the last events_api frame do not count",
    g.monitor.evaluate() === false && g.changes.length === afterBootClear,
  );
  g.at(51 * MIN);
  g.monitor.noteMissedRealtime(1);
  check(
    "misses a window apart after the last event trip",
    g.monitor.evaluate() === true && g.changes.at(-1)?.active === true,
  );
}

// --- (3) the span survives short reconnect gaps, not long outages -------------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.at(1 * MIN);
  h.monitor.noteMissedRealtime(1);
  h.at(5 * MIN);
  h.monitor.noteSocketDown(); // our own recycle
  h.at(5 * MIN + 2_000);
  h.monitor.noteSocketReady(2);
  h.at(21 * MIN);
  h.monitor.noteMissedRealtime(2);
  check(
    "a 2s recycle gap keeps the healthy span (misses on both generations count)",
    h.monitor.evaluate() === true,
  );

  const g = harness();
  g.at(0);
  g.monitor.noteSocketReady(1);
  g.at(1 * MIN);
  g.monitor.noteMissedRealtime(1);
  g.at(5 * MIN);
  g.monitor.noteSocketDown(); // laptop asleep
  g.at(7 * MIN);
  g.monitor.noteSocketReady(2);
  g.at(8 * MIN);
  g.monitor.noteMissedRealtime(2);
  g.at(21 * MIN);
  g.monitor.noteMissedRealtime(2);
  check("a 2-minute outage restarts the span (the earlier miss no longer counts)", g.monitor.evaluate() === false);
  g.at(28 * MIN);
  g.monitor.noteMissedRealtime(2);
  check("...which then trips once misses span a window after the new hello", g.monitor.evaluate() === true);

  const d = harness();
  d.at(0);
  d.monitor.noteSocketReady(1);
  d.at(1 * MIN);
  d.monitor.noteMissedRealtime(1);
  d.at(5 * MIN);
  d.monitor.noteHeartbeatDead(); // half-open socket: never healthy
  d.at(5 * MIN + 1_000);
  d.monitor.noteSocketReady(2);
  d.at(6 * MIN);
  d.monitor.noteMissedRealtime(2);
  d.at(21 * MIN);
  d.monitor.noteMissedRealtime(2);
  check("a heartbeat death restarts the span even with a 1s gap", d.monitor.evaluate() === false);
  d.at(26 * MIN);
  d.monitor.noteMissedRealtime(2);
  check("...measured from the next hello", d.monitor.evaluate() === true);

  const n = harness();
  n.at(0);
  n.monitor.noteSocketReady(1);
  n.at(1 * MIN);
  n.monitor.noteMissedRealtime(1);
  n.at(21 * MIN);
  n.monitor.noteMissedRealtime(1);
  n.monitor.noteSocketDown();
  n.at(21 * MIN + 500);
  check("a socket that is down right now never trips", n.monitor.evaluate() === false);
}

// --- (4) recycle backoff ------------------------------------------------------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  check("recycles are unrestricted while not silent", h.monitor.recycleDecision(1).allowed === true);
  h.at(1 * MIN);
  h.monitor.noteMissedRealtime(1);
  h.monitor.noteRecycle();
  h.monitor.noteSocketDown();
  h.at(1 * MIN + 1_000);
  h.monitor.noteSocketReady(2);
  h.at(21 * MIN);
  h.monitor.noteMissedRealtime(2);
  h.monitor.evaluate();
  const first = h.monitor.recycleDecision(2);
  const second = h.monitor.recycleDecision(2);
  h.at(22 * MIN);
  const otherGeneration = h.monitor.recycleDecision(3);
  check(
    "while silent a recycle within 30m of the last one is held, logged once per generation",
    h.monitor.isSilent() &&
      first.allowed === false &&
      first.logSuppressed === true &&
      first.nextAllowedInMs === 10 * MIN &&
      second.allowed === false &&
      second.logSuppressed === false &&
      otherGeneration.allowed === false &&
      otherGeneration.logSuppressed === true,
    JSON.stringify({ first, second, otherGeneration }),
  );
  h.at(31 * MIN);
  check("30m after the last recycle one is allowed again", h.monitor.recycleDecision(3).allowed === true);
  h.monitor.noteRecycle();
  h.at(36 * MIN);
  check("...and the next one waits another 30m", h.monitor.recycleDecision(4).allowed === false);
  const snap = h.monitor.snapshot();
  check(
    "recycle counters are reported",
    snap.recycles.performed === 2 && snap.recycles.suppressed === 4 && snap.recycles.backoffMs === 30 * MIN,
    JSON.stringify(snap.recycles),
  );
  events(h.monitor, 4);
  check("events resuming lifts the backoff", h.monitor.recycleDecision(4).allowed === true);
}

// --- (5) inert without an app token, or with window 0 -------------------------
{
  const h = harness({ enabled: false });
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.monitor.noteMissedRealtime(1);
  h.at(60 * MIN);
  h.monitor.noteMissedRealtime(1);
  check("no app token: never trips", h.monitor.evaluate() === false && h.monitor.isSilent() === false);
  check(
    "no app token: the first evaluate clears a card a previous process may have left, once",
    h.changes.length === 1 && h.changes[0].active === false && h.changes[0].wasActive === false,
    JSON.stringify(h.changes),
  );
  h.monitor.evaluate();
  check("...and stays quiet after", h.changes.length === 1);
  check("no app token: snapshot says disabled", h.monitor.snapshot().enabled === false);

  const z = harness({ windowMs: 0 });
  z.at(0);
  z.monitor.noteSocketReady(1);
  z.monitor.noteMissedRealtime(1);
  z.at(60 * MIN);
  z.monitor.noteMissedRealtime(1);
  check("window 0 disables the detector", z.monitor.evaluate() === false && !z.monitor.isSilent());

  // The token goes away while silent: the state and card clear.
  const g = harness();
  g.at(0);
  g.monitor.noteSocketReady(1);
  g.monitor.noteMissedRealtime(1);
  g.at(20 * MIN);
  g.monitor.noteMissedRealtime(1);
  check("(setup) silent before the token goes away", g.monitor.evaluate() === true);
  g.state.enabled = false;
  g.monitor.evaluate();
  check(
    "losing the app token while silent clears it",
    g.changes.length === 2 && g.changes[1].active === false && g.changes[1].wasActive === true,
  );
}

// --- (6) counters, generations, summary ---------------------------------------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(7);
  h.monitor.noteFrame(7, { type: "hello", numConnections: 2 });
  events(h.monitor, 7, { explicitlyAuthorized: true });
  events(h.monitor, 7, { explicitlyAuthorized: false });
  events(h.monitor, 7, { identityDropped: true, eventType: "reaction_added" });
  events(h.monitor, 7, { retryAttempt: 2, retryReason: "timeout", explicitlyAuthorized: true });
  h.monitor.noteFrame(7, { type: "disconnect", disconnectReason: "refresh_requested" });
  h.monitor.noteTargetGaveUp(7);
  const snap = h.monitor.snapshot();
  check(
    "per-generation counters classify every events_api frame",
    snap.current.generation === 7 &&
      snap.current.frames === 6 &&
      snap.current.hellos === 1 &&
      snap.current.eventsApi === 4 &&
      snap.current.messageEvents === 3 &&
      snap.current.identityDropped === 1 &&
      snap.current.notExplicitlyAuthorized === 1 &&
      snap.current.retried === 1 &&
      snap.current.lastRetryReason === "timeout" &&
      snap.current.disconnects === 1 &&
      snap.current.lastDisconnectReason === "refresh_requested" &&
      snap.current.targetsGaveUp === 1 &&
      snap.current.lastNumConnections === 2 &&
      snap.current.lastEventsApiAt === new Date(1_000_000).toISOString(),
    JSON.stringify(snap.current),
  );
  for (const generation of [8, 9, 10, 11]) {
    h.monitor.noteSocketDown();
    h.monitor.noteSocketReady(generation);
    h.monitor.noteFrame(generation, { type: "hello", numConnections: 1 });
    events(h.monitor, generation);
  }
  const later = h.monitor.snapshot();
  check(
    "process totals span all generations",
    later.process.generations === 5 &&
      later.process.eventsApi === 8 &&
      later.process.lastNumConnections === 1 &&
      later.current.generation === 11 &&
      later.current.eventsApi === 1,
    JSON.stringify(later.process),
  );
  check(
    `only the newest ${SLACK_EVENTS_DELIVERY_GENERATION_HISTORY} generations keep detail (the oldest is evicted)`,
    SLACK_EVENTS_DELIVERY_GENERATION_HISTORY === 4 &&
      JSON.stringify(later.recentGenerations.map((g) => g.generation)) === "[8,9,10,11]" &&
      later.recentGenerations.every((g) => g.eventsApi === 1 && g.lastNumConnections === 1),
    JSON.stringify(later.recentGenerations),
  );
  const line = h.monitor.summary();
  check(
    "the summary line is compact and names the generation and totals",
    line.startsWith("[socket gen 11 up") &&
      line.includes(", 1 conns: 1 events_api") &&
      line.includes("1 events_api") &&
      line.includes("since boot: 5 gens, 8 events_api") &&
      line.includes("last timeout") &&
      line.includes("1 targets gave up"),
    line,
  );
  for (const generation of [12, 13, 14, 15, 16, 17, 18, 19]) {
    h.monitor.noteSocketDown();
    h.monitor.noteSocketReady(generation);
  }
  check(
    "a long uptime of reconnects keeps the detail bounded",
    h.monitor.snapshot().recentGenerations.length === SLACK_EVENTS_DELIVERY_GENERATION_HISTORY &&
      h.monitor.snapshot().recentGenerations[0].generation === 16 &&
      h.monitor.snapshot().process.generations === 13,
    JSON.stringify(h.monitor.snapshot().recentGenerations.map((g) => g.generation)),
  );
}

// --- (7) reset (a different app's token) and a throwing store -----------------
{
  const h = harness();
  h.at(0);
  h.monitor.noteSocketReady(1);
  h.monitor.noteMissedRealtime(1);
  h.at(20 * MIN);
  h.monitor.noteMissedRealtime(1);
  check("(setup) silent before the reset", h.monitor.evaluate() === true);
  h.monitor.reset("app token changed");
  check(
    "reset clears the silent state and the card",
    h.monitor.isSilent() === false &&
      h.changes.at(-1)?.active === false &&
      h.changes.at(-1)?.wasActive === true &&
      h.monitor.snapshot().silent.lastMissedProofAt === null,
  );
  h.at(30 * MIN);
  h.monitor.noteSocketReady(2);
  h.monitor.noteMissedRealtime(2);
  h.at(49 * MIN);
  h.monitor.noteMissedRealtime(2);
  check("after reset the span starts over from the next hello", h.monitor.evaluate() === false);
  h.at(50 * MIN);
  h.monitor.noteMissedRealtime(2);
  check("...and trips again once misses span a window in it", h.monitor.evaluate() === true);

  const t = harness({ throwOnChange: true });
  t.at(0);
  t.monitor.noteSocketReady(1);
  t.monitor.noteMissedRealtime(1);
  t.at(20 * MIN);
  t.monitor.noteMissedRealtime(1);
  let threw = false;
  try {
    t.monitor.evaluate();
  } catch {
    threw = true;
  }
  check(
    "a throwing onSilentChange is contained and logged",
    !threw && t.monitor.isSilent() && t.logs.some(([level, l]) => level === "warn" && l.includes("state change failed")),
  );
}

// --- (relay) the events relay transport ----------------------------------------
{
  const socket = harness();
  const socketSnap = socket.monitor.snapshot();
  check(
    "Socket Mode: snapshot says transport socket and carries no relay block",
    socketSnap.transport === "socket" && !("relay" in socketSnap) && socket.monitor.summary().startsWith("[socket"),
  );

  const h = harness({ transport: "relay" });
  const base = 1_000_000;
  h.at(0);
  h.monitor.noteFrame(1, {
    type: "hello",
    numConnections: 1,
    relay: { version: 1, buffered: 3, oldestReceivedAt: base - 8 * MIN, dropped: 2, extra: "ignored" },
  });
  h.monitor.noteSocketReady(1);
  const hello = h.monitor.snapshot().relay?.hello;
  check(
    "a relay hello's buffer report rides the snapshot (numbers only)",
    h.monitor.snapshot().transport === "relay" &&
      hello?.version === 1 && hello.buffered === 3 && hello.dropped === 2 &&
      hello.oldestReceivedAt === new Date(base - 8 * MIN).toISOString() &&
      typeof hello.at === "string" && !("extra" in hello),
    JSON.stringify(hello),
  );
  // Three replayed frames Slack delivered 8 minutes before the hello, one duplicate.
  for (let i = 0; i < 3; i += 1) {
    events(h.monitor, 1, { replay: true, receivedAt: base - 8 * MIN + i, explicitlyAuthorized: true });
  }
  h.monitor.noteFrame(1, { type: "events_api", duplicate: true });
  const counted = h.monitor.snapshot().current;
  check(
    "replayed frames count as events_api + replayed; a duplicate counts only as a frame",
    counted.frames === 5 && counted.eventsApi === 3 && counted.replayed === 3 && counted.duplicates === 1 &&
      counted.lastEventsApiAt === new Date(base - 8 * MIN + 2).toISOString(),
    JSON.stringify(counted),
  );
  check(
    "the relay summary names the transport and its replay counters",
    /^\[relay gen 1 up [^:]+: 3 events_api \(3 message, 0 identity-dropped, 0 unauthorized, 0 retried, 3 replayed, 1 duplicate\)/.test(
      h.monitor.summary(),
    ),
    h.monitor.summary(),
  );

  // A stale replay does not restart the span: misses across the window trip it.
  h.monitor.noteMissedRealtime(1);
  h.at(20 * MIN);
  h.monitor.noteMissedRealtime(1);
  check("misses a window apart trip the relay detector despite the earlier replay", h.monitor.evaluate() === true);
  check(
    "the relay trip names the relay and Slack's Request URL deliveries",
    h.logs.some(([level, line]) => level === "warn" &&
      line.startsWith("The Slack events relay is connected but Slack sent no events") &&
      line.includes("Request URL deliveries") && line.includes("[relay gen 1")),
    JSON.stringify(h.logs.filter(([level]) => level === "warn")),
  );
  h.at(21 * MIN);
  events(h.monitor, 1, { replay: true, receivedAt: base - 5 * MIN });
  check(
    "a replayed frame Slack delivered before the healthy span leaves the silent state",
    h.monitor.isSilent() && h.changes.length === 1,
    JSON.stringify(h.changes),
  );
  events(h.monitor, 1, { replay: true, receivedAt: base + 20 * MIN + 30_000 });
  check(
    "a replayed frame delivered inside the span clears it",
    !h.monitor.isSilent() && h.changes.at(-1)?.active === false,
    JSON.stringify(h.changes),
  );
  h.at(22 * MIN);
  events(h.monitor, 1, { replay: true, receivedAt: base + 99 * MIN });
  check(
    "a replay's receivedAt from the future is clamped to now",
    h.monitor.snapshot().process.lastEventsApiAt === new Date(base + 22 * MIN).toISOString(),
    h.monitor.snapshot().process.lastEventsApiAt,
  );
}

finish("probe-slack-event-delivery");
