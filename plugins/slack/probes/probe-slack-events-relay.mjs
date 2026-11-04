// Probe: the Slack events relay client pieces (slack-events-relay.js). Pure:
// fake timers and a captured drain callback, no server, no network. Pins the
// config contract (both keys or none, wss:// except a loopback relay, the
// loggable URL drops its query), the supervisor open result (bearer
// header, the token never in the URL), event_id dedupe (bounded, LRU),
// replay batching: one drain per batch, from a microtask, on count / quiet gap
// / max, never after noteDown or a newer hello; the stale-frame rule (a frame
// that waited longer than staleMs on the relay's clock, from the hello's `now`,
// is a replay) and liveSince (not while a batch is open, then the drain). All
// tokens and hosts are fictional. The isolated-instance wall is config.js's
// upstream guard since 2.11 (probe-config-schema (t), probe-config-env boot 5).
import {
  createSlackRelayInbox,
  describeSlackRelayUrl,
  openSlackRelayTarget,
  slackRelayConfig,
  SLACK_RELAY_PING_FRAME,
  SLACK_RELAY_PONG_TYPE,
  SLACK_RELAY_REPLACED_CLOSE_CODE,
} from "../server/slack-events-relay.js";
import { check, finish } from "../../../scripts/probe-lib.mjs";

const TOKEN = "relay-probe-token-not-a-secret";
const HOST_URL = "wss://relay.example.workers.dev/relay/connect";

// --- config -----------------------------------------------------------------
{
  check("neither key set: off with no problem (Socket Mode as before)",
    JSON.stringify(slackRelayConfig({})) === JSON.stringify({ enabled: false, problem: null }));
  check("blank values count as unset",
    slackRelayConfig({ SLACK_RELAY_URL: "  ", SLACK_RELAY_TOKEN: "" }).problem === null);
  const on = slackRelayConfig({ SLACK_RELAY_URL: ` ${HOST_URL} `, SLACK_RELAY_TOKEN: ` ${TOKEN} ` });
  check("both set: on, trimmed", on.enabled === true && on.url === HOST_URL && on.token === TOKEN, JSON.stringify(on));
  check("a URL without a token is off with a problem",
    slackRelayConfig({ SLACK_RELAY_URL: HOST_URL }).enabled === false &&
      /without SLACK_RELAY_TOKEN/.test(slackRelayConfig({ SLACK_RELAY_URL: HOST_URL }).problem));
  check("a token without a URL is off with a problem",
    /without SLACK_RELAY_URL/.test(slackRelayConfig({ SLACK_RELAY_TOKEN: TOKEN }).problem || ""));
  for (const bad of [
    "https://relay.example.workers.dev/relay/connect",
    "not a url",
    "wss://someone:secret@relay.example.workers.dev/relay/connect",
    "wss://relay.example.workers.dev/relay/connect#frag",
  ]) {
    const result = slackRelayConfig({ SLACK_RELAY_URL: bad, SLACK_RELAY_TOKEN: TOKEN });
    check(`rejected: ${bad}`, result.enabled === false && typeof result.problem === "string" && !result.problem.includes(TOKEN));
  }
  check("plain ws:// to a real host is refused (the token would cross the network in clear)",
    /must use wss/.test(slackRelayConfig({ SLACK_RELAY_URL: "ws://relay.example.workers.dev/relay/connect", SLACK_RELAY_TOKEN: TOKEN }).problem || ""));
  for (const loop of ["ws://127.0.0.1:4100/relay/connect", "ws://localhost:4100/relay/connect", "ws://[::1]:4100/relay/connect"]) {
    check(`plain ws:// to a loopback relay is accepted: ${loop}`,
      slackRelayConfig({ SLACK_RELAY_URL: loop, SLACK_RELAY_TOKEN: TOKEN }).enabled === true);
  }
  check("the loggable URL drops the query", describeSlackRelayUrl(`${HOST_URL}?t=abc`) === HOST_URL);
  check("an invalid URL is never echoed", describeSlackRelayUrl("nope?t=abc") === "(invalid relay URL)");
}

// --- the supervisor's open result -----------------------------------------------
{
  const config = slackRelayConfig({ SLACK_RELAY_URL: HOST_URL, SLACK_RELAY_TOKEN: TOKEN });
  const opened = openSlackRelayTarget(config);
  check(
    "the open result carries the URL and the bearer header, never the token in the URL",
    opened.data.ok === true && opened.data.url === HOST_URL && opened.status === 200 &&
      opened.wsOptions.headers.Authorization === `Bearer ${TOKEN}` && !opened.data.url.includes(TOKEN),
    JSON.stringify({ url: opened.data.url, status: opened.status }),
  );
  check("the application ping is the exact auto-response request string",
    SLACK_RELAY_PING_FRAME === JSON.stringify({ type: "ping" }) && SLACK_RELAY_PONG_TYPE === "pong");
  check("the relay's replaced close code is 4000", SLACK_RELAY_REPLACED_CLOSE_CODE === 4000);
}

// --- fake timers ------------------------------------------------------------------
function fakeTimers() {
  let t = 5_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    setTimeoutFn: (fn, ms) => {
      const id = { id: nextId++, ms, fn, unref() {} };
      timers.set(id.id, id);
      return id;
    },
    clearTimeoutFn: (timer) => {
      if (timer) timers.delete(timer.id);
    },
    // Fire the pending timer(s) armed with this delay.
    fire(ms) {
      for (const timer of [...timers.values()].filter((x) => x.ms === ms)) {
        timers.delete(timer.id);
        timer.fn();
      }
    },
    pending: () => timers.size,
  };
}

function makeInbox(options = {}) {
  const clock = fakeTimers();
  const drains = [];
  const inbox = createSlackRelayInbox({
    quietMs: 100,
    maxMs: 900,
    dedupeCap: 3,
    now: clock.now,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onReplayDrained: (drained) => drains.push(drained),
    ...options,
  });
  return { inbox, clock, drains };
}

const microtask = () => new Promise((resolve) => queueMicrotask(resolve));

// --- dedupe -------------------------------------------------------------------------
{
  const { inbox } = makeInbox();
  check("a new event_id is not a duplicate; the second sighting is",
    inbox.isDuplicate("Ev1") === false && inbox.isDuplicate("Ev1") === true);
  check("frames without an event_id never dedupe",
    inbox.isDuplicate(undefined) === false && inbox.isDuplicate(undefined) === false && inbox.isDuplicate("") === false);
  inbox.isDuplicate("Ev2");
  inbox.isDuplicate("Ev1"); // refresh Ev1: Ev2 is now the least recently seen
  inbox.isDuplicate("Ev3");
  inbox.isDuplicate("Ev4"); // over the cap of 3: Ev2 goes
  check("the set is bounded and evicts the least recently seen id",
    inbox.snapshot().dedupe.size === 3 && inbox.isDuplicate("Ev1") === true && inbox.isDuplicate("Ev2") === false,
    JSON.stringify(inbox.snapshot().dedupe));
}

// --- replay batching ---------------------------------------------------------------
await (async () => {
  // Count: the batch drains once every announced frame arrived, from a microtask.
  {
    const { inbox, drains, clock } = makeInbox();
    check("a hello with no backlog opens no batch", inbox.noteHello(1, { buffered: 0 }) === false && !inbox.isReplaying());
    check("a hello without relay stats opens no batch", inbox.noteHello(1, undefined) === false);
    check("a hello announcing a backlog opens a batch", inbox.noteHello(1, { buffered: 3 }) === true && inbox.isReplaying());
    inbox.noteReplayFrame(1);
    inbox.noteReplayFrame(1);
    clock.advance(40);
    inbox.noteReplayFrame(1);
    check("the last announced frame ends the batch at once, but reports it from a microtask",
      !inbox.isReplaying() && drains.length === 0 && clock.pending() === 0);
    await microtask();
    check("one drain: reason complete, frames + expected + duration",
      drains.length === 1 && drains[0].reason === "complete" && drains[0].frames === 3 &&
        drains[0].expected === 3 && drains[0].generation === 1 && drains[0].durationMs === 40,
      JSON.stringify(drains));
    const snap = inbox.snapshot();
    check("the snapshot keeps the last batch (no ids or content)",
      snap.replaying === false && snap.current === null && snap.batches === 1 &&
        snap.last?.frames === 3 && snap.last?.reason === "complete" && typeof snap.last?.drainedAt === "string",
      JSON.stringify(snap));
  }
  // Quiet gap: fewer frames than announced, then nothing for quietMs.
  {
    const { inbox, drains, clock } = makeInbox();
    inbox.noteHello(2, { buffered: 10 });
    inbox.noteReplayFrame(2);
    clock.fire(100);
    inbox.noteReplayFrame(2); // a straggler after the quiet drain
    await microtask();
    check("a quiet gap ends the batch (the relay dropped some of the backlog)",
      drains.length === 1 && drains[0].reason === "quiet" && drains[0].frames === 1, JSON.stringify(drains));
    // The frame after the drain opened an implicit batch of its own.
    check("a replay frame with no batch open starts an implicit one", inbox.isReplaying() && inbox.snapshot().current.expected === null);
    clock.fire(100);
    await microtask();
    check("...which drains on its quiet gap", drains.length === 2 && drains[1].reason === "quiet" && drains[1].expected === null);
  }
  // Each frame re-arms the quiet timer; the max cap still ends a long batch.
  {
    const { inbox, drains, clock } = makeInbox();
    inbox.noteHello(3, { buffered: 1_000 });
    for (let i = 0; i < 5; i += 1) inbox.noteReplayFrame(3);
    check("frames keep re-arming one quiet timer (plus the max timer)", clock.pending() === 2);
    clock.fire(900);
    await microtask();
    check("the max timer ends a batch that never goes quiet",
      drains.length === 1 && drains[0].reason === "max" && drains[0].frames === 5 && clock.pending() === 0);
  }
  // noteDown abandons without a drain; a newer hello replaces an open batch.
  {
    const { inbox, drains, clock } = makeInbox();
    inbox.noteHello(4, { buffered: 5 });
    inbox.noteReplayFrame(4);
    inbox.noteDown();
    clock.fire(100);
    clock.fire(900);
    await microtask();
    check("noteDown abandons the batch: no drain, no timers", drains.length === 0 && !inbox.isReplaying() && clock.pending() === 0);
    inbox.noteHello(5, { buffered: 4 });
    inbox.noteReplayFrame(5);
    inbox.noteHello(6, { buffered: 2 });
    inbox.noteReplayFrame(6);
    inbox.noteReplayFrame(6);
    await microtask();
    check("a newer hello abandons the older batch; only the newer one drains",
      drains.length === 1 && drains[0].generation === 6 && drains[0].frames === 2, JSON.stringify(drains));
  }
  // A frame from another generation starts that generation's own batch.
  {
    const { inbox, drains } = makeInbox();
    inbox.noteHello(7, { buffered: 2 });
    inbox.noteReplayFrame(8);
    check("a replay frame on a newer generation replaces the batch", inbox.snapshot().current?.expected === null);
    inbox.noteDown();
    await microtask();
    check("...and nothing drained for the abandoned one", drains.length === 0);
  }
})();

// --- stale frames, on the relay's clock ----------------------------------------------
{
  const { inbox, clock } = makeInbox({ staleMs: 1_000 });
  inbox.noteHello(1, { buffered: 0 }); // an older Worker: no `now`
  check("a hello without now leaves the offset unknown (ages use 0)", inbox.snapshot().clockOffsetMs === null);
  check("relay.replay true is a replay whatever its age", inbox.isReplayFrame({ replay: true, receivedAt: clock.now() }) === true);
  check("a frame that waited staleMs or less is live", inbox.isReplayFrame({ replay: false, receivedAt: clock.now() - 1_000 }) === false);
  check("a frame that waited longer is a replay even with replay:false",
    inbox.isReplayFrame({ replay: false, receivedAt: clock.now() - 1_001 }) === true);
  check("no relay block or no usable receivedAt: live",
    [undefined, {}, { receivedAt: "soon" }, { receivedAt: 0 }, { receivedAt: -5 }].every((meta) => inbox.isReplayFrame(meta) === false) &&
      inbox.receivedAtLocal({}) === null);
  inbox.noteHello(2, { buffered: 0, now: clock.now() + 60_000 }); // its clock runs a minute ahead
  check("a hello's now sets the offset", inbox.snapshot().clockOffsetMs === 60_000);
  check("relay clock ahead: a frame it stamped 2s ago (in its time) is a replay",
    inbox.isReplayFrame({ receivedAt: clock.now() + 58_000 }) === true &&
      inbox.receivedAtLocal({ receivedAt: clock.now() + 58_000 }) === clock.now() - 2_000);
  check("relay clock ahead: a frame it stamped just now is live", inbox.isReplayFrame({ receivedAt: clock.now() + 60_000 }) === false);
  inbox.noteHello(3, { buffered: 0, now: clock.now() - 60_000 }); // a minute behind
  check("relay clock behind: a frame it stamped just now is live", inbox.isReplayFrame({ receivedAt: clock.now() - 60_000 }) === false);
  inbox.noteHello(4, { buffered: 0, now: "late" });
  check("a newer hello without a usable now clears the offset", inbox.snapshot().clockOffsetMs === null);
}

// --- liveSince: accountable for live delivery only outside a batch --------------------
{
  const { inbox, clock } = makeInbox();
  inbox.noteHello(1, { buffered: 0 });
  check("a connection that never replayed is live since its hello (0)", inbox.liveSince(1) === 0);
  inbox.noteHello(2, { buffered: 2 });
  check("while a batch is open: not live (null)", inbox.liveSince(2) === null);
  inbox.noteReplayFrame(2);
  clock.advance(250);
  inbox.noteReplayFrame(2);
  check("after the drain: live since the drain", inbox.liveSince(2) === clock.now());
  check("a drain on another generation does not count", inbox.liveSince(3) === 0);
  inbox.noteReplayFrame(2); // a stale frame later on the same connection
  check("a later batch suspends it again", inbox.liveSince(2) === null);
  inbox.noteDown();
}

finish("probe-slack-events-relay");
