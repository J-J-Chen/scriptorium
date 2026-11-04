// Pure probe for Slack thread discovery and the bounded thread-probe budget
// (slack-notifications.js selectSlackThreadCandidates, planSlackThreadProbes,
// discoverSlackChannelThreadsFromSlices), the 2026-10-22 missed-channel-thread
// fix. No server, token or network; fictional ids only.
//
// The registry helpers it needs are the slack plugin's thread registry
// (../server/thread-registry.js, server.js's declarations until 3.20a), built
// here over a fake `slackNotif`, so an edit to any of them is exercised here.
//
// Selector (fixture: 24 channels, 11 followed threads, 2 of them in channel X,
// X also holding a subscribed root with an unread reply). It pins:
//   * one 30-slot sweep reaches X's subscribed root (defect i: X's turns used
//     to be spent on its own already-selected followed roots);
//   * the 4-slot limited reads reach it within a few sweeps (defect ii: 11
//     follows used to take every one of the 4 slots);
//   * followed take max(ceil(strong/2), strong - P) slots while P
//     subscribed/participant roots wait (strong = cap minus the weak reserve),
//     every strong slot when none waits, and still all reach a probe in turn;
//   * weak roots keep floor(cap/8) slots (3 of 30, none of 4) even when the
//     strong tiers would fill the bound, rotating channel-fairly, so the
//     unsubscribed mention recovery keeps being fed;
//   * a Messages recent-threads index call (the real registry's route body)
//     between sweeps leaves the sweeps' rotation untouched;
//   * every selection is bounded, duplicate-free and honours excludeKeys.
// Planner: DM roots first, pending channel roots at most ceil(cap/2) and only
// after them, caught-up roots skipped by the registry tier, exact targets
// bypass every tier, and each plan counts one try per pending channel root.
// Discovery: which slice roots are registered, which are offered, and that a
// root stays pending until a probe settles it (overflow and failed reads keep
// it), plus the identity fence.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import {
  discoverSlackChannelThreadsFromSlices,
  planSlackThreadProbes,
  selectSlackThreadCandidates,
} from "../server/slack-notifications.js";
import { createSlackThreadRegistry } from "../server/thread-registry.js";

// One fake plugin scope: a registry, a follow set and the real registry helpers.
function makeServer({ threads = {}, followed = new Set() } = {}) {
  const slackNotif = {
    durable: { threads, dismissed: {}, activityIdentityKey: "TPROBE:UPROBE" },
    offsets: {
      threadWeakProbe: 0,
      threadUnsubscribedProbe: 0,
      threadPriorityProbe: 0,
      followedProbe: 0,
      threadPreferredProbe: 0,
    },
    pendingChannelThreads: new Map(),
  };
  const isSlackThreadFollowed = (channel, threadTs) => followed.has(`${channel}:${threadTs}`);
  const server = createSlackThreadRegistry({
    slackNotif,
    isSlackThreadFollowed,
    scheduleSlackNotifStateSave: () => {},
  });
  slackNotif.offsets.messagesThreadIndex = server.slackMessagesThreadIndexOffsets();
  const deps = {
    slackNotif,
    isSlackThreadFollowed,
    compareSlackTrackedThreads: server.compareSlackTrackedThreads,
    slackTrackedThreadPriority: server.slackTrackedThreadPriority,
    SLACK_THREAD_PROBE_CAP: server.SLACK_THREAD_PROBE_CAP,
    SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP: server.SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
  };
  return { slackNotif, followed, server, deps };
}

const BASE = Math.floor(Date.now() / 1000) - 86_400;
const ts = (offsetSeconds, seq = 1) => `${BASE + offsetSeconds}.${String(seq).padStart(6, "0")}`;
const keyOf = (thread) => `${thread.channel}:${thread.threadTs}`;
const sortedKeys = (list) => list.map(keyOf).sort().join(",");
const CAP = makeServer().deps.SLACK_THREAD_PROBE_CAP;
const LIMITED_CAP = 4;

check(
  "thread registry: the probe bound is 30, the unsubscribed mention budget 4 (Tier-3: never raise them)",
  CAP === 30 && makeServer().deps.SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP === 4,
  `cap=${CAP}`,
);

// --- the 24-channel, 11-follow registry ---------------------------------------
function buildFixture() {
  const threads = {};
  const followed = new Set();
  let seq = 0;
  const add = (channel, offset, hints = {}, { follow = false } = {}) => {
    seq += 1;
    const threadTs = ts(offset, seq);
    const thread = { channel, threadTs, lastActivityTs: ts(offset + 60, seq), ...hints };
    threads[keyOf(thread)] = thread;
    if (follow) followed.add(keyOf(thread));
    return thread;
  };
  const channel = (n) => `CSEL${String(n).padStart(2, "0")}`;
  const X = "CSELXTEAM";

  // Channel X: two followed roots plus the subscribed root whose reply the
  // limited reads kept missing. Its activity is the OLDEST in the fixture.
  add(X, 100, {}, { follow: true });
  add(X, 110, {}, { follow: true });
  const target = add(X, 50, { subscribedHint: true, participantHint: true });

  // Nine more followed roots across six channels, each also holding a weak
  // root; channels 1-2 also hold a fresher subscribed root, so X's is not the
  // first subscribed root in line.
  for (const [n, count] of [[1, 2], [2, 2], [3, 2], [4, 1], [5, 1], [6, 1]]) {
    for (let i = 0; i < count; i += 1) add(channel(n), 200 + n * 10 + i, {}, { follow: true });
    add(channel(n), 9_000 + n, { subscribedHint: false });
    if (n <= 2) add(channel(n), 5_000 + n, { subscribedHint: true });
  }

  // Channels 7-12 hold subscribed / participant roots (the preferred tier).
  for (let n = 7; n <= 12; n += 1) {
    add(channel(n), 1_000 + n, { subscribedHint: true });
    add(channel(n), 1_100 + n, { participantHint: true });
  }

  // Channels 13-23 hold ONLY unsubscribed roots, with the freshest activity.
  for (let n = 13; n <= 23; n += 1) {
    for (let i = 0; i < 6; i += 1) add(channel(n), 20_000 + n * 100 + i, { subscribedHint: false });
  }
  return { threads, followed, target, X };
}

const fixture = buildFixture();
const registrySize = Object.keys(fixture.threads).length;
const targetKey = keyOf(fixture.target);
const preferredKeys = Object.values(fixture.threads)
  .filter((thread) => !fixture.followed.has(keyOf(thread)))
  .filter((thread) => thread.subscribedHint === true || thread.participantHint === true)
  .map(keyOf);
const freshFixtureServer = () =>
  makeServer({ threads: structuredClone(fixture.threads), followed: fixture.followed });
check(
  "fixture: 24 channels, 11 followed (2 in X), a ~100-root registry",
  new Set(Object.values(fixture.threads).map((t) => t.channel)).size === 24 &&
    fixture.followed.size === 11 &&
    [...fixture.followed].filter((key) => key.startsWith(`${fixture.X}:`)).length === 2 &&
    registrySize >= 90 && registrySize <= 100,
  `channels=${new Set(Object.values(fixture.threads).map((t) => t.channel)).size} followed=${fixture.followed.size} registry=${registrySize}`,
);

function wellFormed(selection, cap) {
  const keys = selection.map(keyOf);
  return selection.length <= cap && new Set(keys).size === keys.length;
}

// --- one broad (30-slot) sweep -------------------------------------------------
{
  const { deps } = freshFixtureServer();
  const picked = selectSlackThreadCandidates(CAP, new Set(), deps);
  const keys = new Set(picked.map(keyOf));
  check(
    "30-slot sweep: X's subscribed root is selected in ONE sweep despite X's two follows",
    keys.has(targetKey),
    `selected=${picked.length}`,
  );
  check(
    "30-slot sweep: fills the bound with distinct roots",
    picked.length === CAP && wellFormed(picked, CAP),
    `len=${picked.length}`,
  );
  check(
    "30-slot sweep: all 11 followed and every subscribed/participant root fit, weak roots take the rest",
    [...fixture.followed].every((key) => keys.has(key)) &&
      preferredKeys.every((key) => keys.has(key)),
    `followed=${[...fixture.followed].filter((key) => keys.has(key)).length}/11 preferred=${preferredKeys.filter((key) => keys.has(key)).length}/${preferredKeys.length}`,
  );
}

// --- successive limited (4-slot) sweeps, alone and with the Messages index ----
function runLimitedSweeps({ withIndex }) {
  const { deps, server, slackNotif } = freshFixtureServer();
  const sweeps = 12;
  let targetSweep = null;
  const followedSeenBy = new Map();
  const preferredSeenBy = new Map();
  let maxFollowedPerSweep = 0;
  let allWellFormed = true;
  let allFull = true;
  let indexLeftSweepOffsets = true;
  for (let sweep = 1; sweep <= sweeps; sweep += 1) {
    if (withIndex) {
      // What GET /api/slack/messages/threads?limit=30 runs on every
      // slack-changed while the Messages page is open.
      const before = JSON.stringify({ ...slackNotif.offsets, messagesThreadIndex: null });
      const index = server.readRecentSlackMessageThreads({ limit: 30 });
      indexLeftSweepOffsets &&= index.length === 30 &&
        JSON.stringify({ ...slackNotif.offsets, messagesThreadIndex: null }) === before;
    }
    const picked = selectSlackThreadCandidates(LIMITED_CAP, new Set(), deps);
    allWellFormed &&= wellFormed(picked, LIMITED_CAP);
    allFull &&= picked.length === LIMITED_CAP;
    let followedThisSweep = 0;
    for (const thread of picked) {
      const key = keyOf(thread);
      if (fixture.followed.has(key)) {
        followedThisSweep += 1;
        if (!followedSeenBy.has(key)) followedSeenBy.set(key, sweep);
      } else if (preferredKeys.includes(key) && !preferredSeenBy.has(key)) {
        preferredSeenBy.set(key, sweep);
      }
      if (key === targetKey && targetSweep === null) targetSweep = sweep;
    }
    maxFollowedPerSweep = Math.max(maxFollowedPerSweep, followedThisSweep);
  }
  return {
    targetSweep,
    followedSeenBy,
    preferredSeenBy,
    maxFollowedPerSweep,
    allWellFormed,
    allFull,
    indexLeftSweepOffsets,
  };
}
for (const withIndex of [false, true]) {
  const label = withIndex ? "4-slot sweeps + a limit-30 Messages index call before each" : "4-slot sweeps";
  const run = runLimitedSweeps({ withIndex });
  check(`${label}: every selection is full, bounded and duplicate-free`, run.allWellFormed && run.allFull);
  check(
    `${label}: X's subscribed root is selected within 3 sweeps (was: never while >=4 follows)`,
    run.targetSweep !== null && run.targetSweep <= 3,
    `first selected in sweep ${run.targetSweep}`,
  );
  check(
    `${label}: followed take max(ceil(4/2), 4 - 15) = 2 slots while 15 subscribed/participant roots wait`,
    run.maxFollowedPerSweep === 2,
    `max followed per sweep=${run.maxFollowedPerSweep}`,
  );
  const followedWithin = Math.max(...run.followedSeenBy.values());
  check(
    `${label}: every followed thread is still reached within ceil(11/2) = 6 sweeps`,
    run.followedSeenBy.size === 11 && followedWithin <= Math.ceil(11 / 2),
    `reached ${run.followedSeenBy.size}/11 by sweep ${followedWithin}`,
  );
  const preferredWithin = Math.max(...run.preferredSeenBy.values());
  check(
    `${label}: every subscribed/participant root is reached within ceil(P/2) sweeps`,
    run.preferredSeenBy.size === preferredKeys.length &&
      preferredWithin <= Math.ceil(preferredKeys.length / 2),
    `reached ${run.preferredSeenBy.size}/${preferredKeys.length} by sweep ${preferredWithin}`,
  );
  if (withIndex) {
    check(
      "the Messages index (the registry's readRecentSlackMessageThreads) rotates its OWN offsets, never the sweeps'",
      run.indexLeftSweepOffsets,
    );
  }
}

// --- followed keep every slot when nothing else is preferred ------------------
{
  const onlyFollowedAndWeak = Object.fromEntries(
    Object.entries(structuredClone(fixture.threads)).filter(
      ([key, thread]) =>
        fixture.followed.has(key) ||
        (thread.subscribedHint !== true && thread.participantHint !== true),
    ),
  );
  const { deps } = makeServer({ threads: onlyFollowedAndWeak, followed: fixture.followed });
  const seen = new Set();
  let allFollowed = true;
  for (let sweep = 1; sweep <= 3; sweep += 1) {
    const picked = selectSlackThreadCandidates(LIMITED_CAP, new Set(), deps);
    allFollowed &&= picked.length === LIMITED_CAP &&
      picked.every((thread) => fixture.followed.has(keyOf(thread)));
    for (const thread of picked) seen.add(keyOf(thread));
  }
  check(
    "no subscribed/participant roots: followed claim every slot and keep rotating",
    allFollowed && seen.size === 11,
    `distinct followed over 3 sweeps=${seen.size}`,
  );
}

// --- one waiting subscribed root: followed take the rest (strong - P) --------
{
  const threads = Object.fromEntries(
    Object.entries(structuredClone(fixture.threads)).filter(
      ([key, thread]) => fixture.followed.has(key) || key === targetKey || thread.subscribedHint === false,
    ),
  );
  const { deps } = makeServer({ threads, followed: fixture.followed });
  const picked = selectSlackThreadCandidates(LIMITED_CAP, new Set(), deps);
  check(
    "P=1 < cap/2: followed take max(ceil(4/2), 4 - 1) = 3 slots, the waiting root the 4th",
    picked.length === 4 &&
      picked.filter((thread) => fixture.followed.has(keyOf(thread))).length === 3 &&
      picked.some((thread) => keyOf(thread) === targetKey),
    sortedKeys(picked),
  );
}

// --- the weak reserve: a registry where strong tiers overflow ----------------
{
  // 11 followed + 30 subscribed + 59 unsubscribed over 24 channels: a
  // synthetic registry where the strong tiers overflow the cap.
  const threads = {};
  const followed = new Set();
  let seq = 0;
  const add = (channelIndex, hints, follow) => {
    seq += 1;
    const thread = {
      channel: `CWEAK${String(channelIndex).padStart(2, "0")}`,
      threadTs: ts(seq * 10, seq),
      lastActivityTs: ts(seq * 70, seq),
      ...hints,
    };
    threads[keyOf(thread)] = thread;
    if (follow) followed.add(keyOf(thread));
  };
  for (let i = 0; i < 11; i += 1) add(i % 24, {}, true);
  for (let i = 0; i < 30; i += 1) add((i * 5) % 24, { subscribedHint: true }, false);
  for (let i = 0; i < 59; i += 1) add((i * 7) % 24, { subscribedHint: false }, false);
  const weakKeys = Object.values(threads).filter((t) => t.subscribedHint === false).map(keyOf);
  const subscribedKeys = Object.values(threads).filter((t) => t.subscribedHint === true).map(keyOf);
  const { deps } = makeServer({ threads, followed });
  const weakSeenBy = new Map();
  const subscribedSeenBy = new Map();
  let weakPerSweep = new Set();
  let weakChannelsSpread = true;
  let followedEverySweep = true;
  for (let sweep = 1; sweep <= 20; sweep += 1) {
    const picked = selectSlackThreadCandidates(CAP, new Set(), deps);
    const weak = picked.filter((thread) => thread.subscribedHint === false);
    weakPerSweep.add(weak.length);
    weakChannelsSpread &&= new Set(weak.map((thread) => thread.channel)).size === weak.length;
    followedEverySweep &&= [...followed].every((key) => picked.some((t) => keyOf(t) === key));
    for (const thread of weak) if (!weakSeenBy.has(keyOf(thread))) weakSeenBy.set(keyOf(thread), sweep);
    for (const thread of picked) {
      if (thread.subscribedHint === true && !subscribedSeenBy.has(keyOf(thread))) {
        subscribedSeenBy.set(keyOf(thread), sweep);
      }
    }
  }
  check(
    "11 follows + 30 subscribed overflow 30 slots: every broad sweep still keeps floor(30/8) = 3 weak slots",
    weakPerSweep.size === 1 && weakPerSweep.has(Math.floor(CAP / 8)),
    `weak per sweep=${[...weakPerSweep].join("/")}`,
  );
  check(
    "the weak reserve rotates channel-fairly: all 59 unsubscribed roots are probed within ceil(59/3) = 20 broad sweeps",
    weakSeenBy.size === weakKeys.length && Math.max(...weakSeenBy.values()) <= Math.ceil(59 / 3) &&
      weakChannelsSpread,
    `reached ${weakSeenBy.size}/${weakKeys.length} by sweep ${Math.max(...weakSeenBy.values())}`,
  );
  check(
    "…while all 11 followed fit every broad sweep and all 30 subscribed are reached within 2",
    followedEverySweep &&
      subscribedSeenBy.size === subscribedKeys.length &&
      Math.max(...subscribedSeenBy.values()) <= 2,
    `subscribed reached ${subscribedSeenBy.size}/30 by sweep ${Math.max(...subscribedSeenBy.values())}`,
  );
  const limited = selectSlackThreadCandidates(LIMITED_CAP, new Set(), deps);
  check(
    "a 4-slot read reserves no weak slot (floor(4/8) = 0): 2 followed + 2 subscribed",
    limited.filter((t) => followed.has(keyOf(t))).length === 2 &&
      limited.filter((t) => t.subscribedHint === true).length === 2,
    sortedKeys(limited),
  );
  const plan = planSlackThreadProbes({ probeLimit: CAP }, deps);
  check(
    "the planner keeps the full sweep's unsubscribed mention recovery fed (the 3 reserved weak roots)",
    plan.unsubscribedProbeKeys.size === Math.floor(CAP / 8) &&
      plan.unsubscribedProbeKeys.size <= deps.SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
    `unsubscribed probe keys=${plan.unsubscribedProbeKeys.size}`,
  );
}

// --- a channel's turn goes to its next UNSELECTED root (defect i) -------------
{
  // Channels A and B each hold a followed root and a weak root; channel C holds
  // only weak roots. cap 3 = 2 followed + 1 weak slot. The first channel in
  // line (A) must spend its turn on its own weak root; it used to burn that turn
  // skipping its already-selected followed root, handing the slot to C.
  const thread = (channel, n, activity, hints = {}) => ({
    channel,
    threadTs: ts(n, n),
    lastActivityTs: ts(activity, n),
    ...hints,
  });
  const roots = [
    thread("CSELA", 1, 900),
    thread("CSELA", 2, 800, { subscribedHint: false }),
    thread("CSELB", 3, 700),
    thread("CSELB", 4, 600, { subscribedHint: false }),
    thread("CSELC", 5, 990, { subscribedHint: false }),
    thread("CSELC", 6, 980, { subscribedHint: false }),
  ];
  const threads = () => Object.fromEntries(roots.map((root) => [keyOf(root), { ...root }]));
  const followed = new Set([keyOf(roots[0]), keyOf(roots[2])]);
  const picked = selectSlackThreadCandidates(3, new Set(), makeServer({ threads: threads(), followed }).deps)
    .map(keyOf);
  check(
    "weak fill: the first channel's turn takes its own next root, not a slot handed to the next channel",
    picked.length === 3 &&
      picked.includes(keyOf(roots[0])) &&
      picked.includes(keyOf(roots[2])) &&
      picked.includes(keyOf(roots[1])),
    picked.join(","),
  );
  const excluded = selectSlackThreadCandidates(
    6,
    new Set([keyOf(roots[1])]),
    makeServer({ threads: threads(), followed }).deps,
  );
  check(
    "excludeKeys still removes a root from every tier",
    excluded.length === 5 && !excluded.some((item) => keyOf(item) === keyOf(roots[1])),
    excluded.map(keyOf).join(","),
  );
  check(
    "a zero limit selects nothing",
    selectSlackThreadCandidates(0, new Set(), makeServer({ threads: threads(), followed }).deps).length === 0,
  );
}

// --- planSlackThreadProbes: tier order and bounds ----------------------------
{
  const { deps, slackNotif } = freshFixtureServer();
  const dmRoot = { channel: "DPLANDM1", threadTs: ts(30_000, 901), lastActivityTs: ts(30_050, 901) };
  const channelCandidates = [1, 2, 3].map((n) => ({
    channel: "CPLANCHAN",
    threadTs: ts(30_100 + n, 910 + n),
    lastActivityTs: ts(30_200 + n, 910 + n),
    subscribedHint: true,
  }));
  for (const candidate of channelCandidates) {
    slackNotif.durable.threads[keyOf(candidate)] = candidate;
    slackNotif.pendingChannelThreads.set(keyOf(candidate), {
      lastActivityTs: candidate.lastActivityTs,
      attempts: 0,
    });
  }
  const plan = planSlackThreadProbes(
    {
      probeLimit: LIMITED_CAP,
      priorityTracked: [dmRoot],
      channelPriorityTracked: channelCandidates,
    },
    deps,
  );
  const keys = plan.tracked.map(keyOf);
  check(
    "4-slot plan: the DM root goes first, then at most ceil(4/2) = 2 channel roots, then the registry",
    plan.tracked.length === 4 &&
      keys[0] === keyOf(dmRoot) &&
      keys.slice(1, 3).join(",") === channelCandidates.slice(0, 2).map(keyOf).join(",") &&
      !keys.includes(keyOf(channelCandidates[2])) &&
      slackNotif.durable.threads[keys[3]] !== undefined,
    keys.join(","),
  );
  check(
    "channel roots get the normal subscription gates (they are not DM-priority keys)",
    plan.priorityByKey.has(keyOf(dmRoot)) &&
      !channelCandidates.some((candidate) => plan.priorityByKey.has(keyOf(candidate))),
  );
  check(
    "each plan counts one try per pending channel root it selected",
    slackNotif.pendingChannelThreads.get(keyOf(channelCandidates[0])).attempts === 1 &&
      slackNotif.pendingChannelThreads.get(keyOf(channelCandidates[1])).attempts === 1 &&
      slackNotif.pendingChannelThreads.get(keyOf(channelCandidates[2])).attempts === 0,
  );

  const manyDms = [1, 2, 3, 4].map((n) => ({
    channel: `DPLANDM${n}`,
    threadTs: ts(31_000 + n, 920 + n),
    lastActivityTs: ts(31_100 + n, 920 + n),
  }));
  const dmFirst = planSlackThreadProbes(
    { probeLimit: LIMITED_CAP, priorityTracked: manyDms, channelPriorityTracked: channelCandidates },
    deps,
  );
  check(
    "4 DM roots in a 4-slot plan: channel roots take nothing (they never starve DM discovery)",
    sortedKeys(dmFirst.tracked) === sortedKeys(manyDms) && dmFirst.channelPriorityKeys.size === 0,
    dmFirst.tracked.map(keyOf).join(","),
  );

  const manyChannel = Array.from({ length: 20 }, (_, n) => ({
    channel: `CPLANMANY${String(n).padStart(2, "0")}`,
    threadTs: ts(32_000 + n, 930 + n),
    lastActivityTs: ts(32_100 + n, 930 + n),
    subscribedHint: true,
  }));
  const broad = planSlackThreadProbes(
    { probeLimit: CAP, channelPriorityTracked: manyChannel },
    deps,
  );
  check(
    "30-slot plan: 20 pending channel roots take at most ceil(30/2) = 15, the registry keeps the rest",
    broad.tracked.length === CAP && broad.channelPriorityKeys.size === Math.ceil(CAP / 2),
    `channel=${broad.channelPriorityKeys.size} tracked=${broad.tracked.length}`,
  );

  const caughtUpKeys = new Set([targetKey, ...fixture.followed]);
  const skipping = planSlackThreadProbes({ probeLimit: CAP, caughtUpKeys }, deps);
  check(
    "roots this sweep's slices proved caught up are skipped by the registry tier",
    skipping.tracked.length === CAP && !skipping.tracked.some((thread) => caughtUpKeys.has(keyOf(thread))),
    `tracked=${skipping.tracked.length}`,
  );

  const exact = [{ channel: "CPLANEXACT", threadTs: ts(33_000, 940), lastActivityTs: ts(33_010, 940) }];
  const exactPlan = planSlackThreadProbes(
    {
      probeLimit: LIMITED_CAP,
      trackedOverride: exact,
      priorityTracked: [dmRoot],
      channelPriorityTracked: channelCandidates,
    },
    deps,
  );
  check(
    "exact (Socket target) plans probe only their targets: no DM, channel or registry tier",
    exactPlan.exactTargets === true &&
      exactPlan.tracked === exact &&
      exactPlan.channelPriorityKeys.size === 0 &&
      exactPlan.unsubscribedProbeKeys.size === 0,
  );
}

// --- discoverSlackChannelThreadsFromSlices ------------------------------------
{
  const followed = new Set();
  const { slackNotif, server, deps } = makeServer({ followed });
  const levels = new Map([["CDISMUTED", "muted"]]);
  let registrations = 0;
  let identityCurrent = true;
  const discoveryDeps = {
    slackNotif,
    identityIsCurrent: () => identityCurrent,
    registerSlackThread: (...args) => {
      registrations += 1;
      return server.registerSlackThread(...args);
    },
    isSlackThreadFollowed: deps.isSlackThreadFollowed,
    slackTrackedThreadPriority: deps.slackTrackedThreadPriority,
    slackChannelNotifyLevel: (channel) => levels.get(channel) || "all",
  };
  let seq = 0;
  const root = (hints = {}, { replies = true } = {}) => {
    seq += 1;
    const threadTs = ts(40_000 + seq * 10, 950 + seq);
    return {
      threadTs,
      latestReplyTs: replies ? ts(40_005 + seq * 10, 950 + seq) : threadTs,
      participantHint: false,
      ...hints,
    };
  };
  const roots = {
    subscribed: root({ subscribedHint: true }),
    readOnCursor: root({ subscribedHint: true }),
    dismissed: root({ subscribedHint: true }),
    unsubscribed: root({ subscribedHint: false }),
    participant: root({ participantHint: true }),
    participantUnsubscribed: root({ participantHint: true, subscribedHint: false }),
    alreadyKnown: root({ subscribedHint: true }),
    noReplies: root({ subscribedHint: true }, { replies: false }),
  };
  roots.readOnCursor.lastReadHint = roots.readOnCursor.latestReplyTs;
  slackNotif.durable.dismissed[`CDISTEAM:${roots.dismissed.threadTs}`] =
    parseFloat(roots.dismissed.latestReplyTs);
  server.registerSlackThread("CDISTEAM", roots.alreadyKnown.threadTs, roots.alreadyKnown.latestReplyTs, {
    subscribedHint: true,
  });
  const mutedSubscribed = root({ subscribedHint: true });
  const mutedFollowed = root({});
  followed.add(`CDISMUTED:${mutedFollowed.threadTs}`);
  const dmRoot = root({ subscribedHint: true });
  const failedRoot = root({ subscribedHint: true });
  const items = [
    { info: { id: "CDISTEAM" }, base: {} },
    { info: { id: "CDISMUTED" }, base: {} },
    { info: { id: "DDISDM01", is_im: true }, base: {} },
    { info: { id: "CDISFAIL" }, base: {} },
  ];
  const slices = new Map([
    ["CDISTEAM", { threadRoots: Object.values(roots) }],
    ["CDISMUTED", { threadRoots: [mutedSubscribed, mutedFollowed] }],
    ["DDISDM01", { threadRoots: [dmRoot] }],
    ["CDISFAIL", { readFailure: { code: "ratelimited" }, threadRoots: [failedRoot] }],
  ]);
  const registered = () => slackNotif.durable.threads;
  const k = (channel, item) => `${channel}:${item.threadTs}`;

  identityCurrent = false;
  const fenced = discoverSlackChannelThreadsFromSlices(items, slices, discoveryDeps);
  const before = Object.keys(registered()).length;
  check(
    "identity fence: a read whose identity was replaced registers nothing and offers nothing",
    registrations === 0 && fenced.candidates.length === 0 && before === 1,
    `registrations=${registrations}`,
  );
  identityCurrent = true;

  const first = discoverSlackChannelThreadsFromSlices(items, slices, discoveryDeps);
  const offered = new Set(first.candidates.map(keyOf));
  check(
    "offered: a subscribed root, a participant root, a followed root in a muted channel",
    sortedKeys(first.candidates) ===
      [k("CDISTEAM", roots.subscribed), k("CDISTEAM", roots.participant), k("CDISMUTED", mutedFollowed)]
        .sort()
        .join(","),
    [...offered].join(","),
  );
  check(
    "offered strongest signal first (followed, subscribed, then participant)",
    first.candidates.map(keyOf).join(",") ===
      [k("CDISMUTED", mutedFollowed), k("CDISTEAM", roots.subscribed), k("CDISTEAM", roots.participant)].join(","),
    first.candidates.map(keyOf).join(","),
  );
  check(
    "every channel root with replies is registered with honest hints, offered or not",
    registered()[k("CDISTEAM", roots.unsubscribed)]?.subscribedHint === false &&
      registered()[k("CDISTEAM", roots.participantUnsubscribed)]?.participantHint === true &&
      registered()[k("CDISTEAM", roots.readOnCursor)]?.subscribedHint === true &&
      registered()[k("CDISMUTED", mutedSubscribed)]?.lastActivityTs === mutedSubscribed.latestReplyTs,
  );
  check(
    "never offered: unsubscribed, participant-but-unsubscribed, already known, a muted channel's subscribed root",
    ![
      k("CDISTEAM", roots.unsubscribed),
      k("CDISTEAM", roots.participantUnsubscribed),
      k("CDISTEAM", roots.alreadyKnown),
      k("CDISMUTED", mutedSubscribed),
    ].some((key) => offered.has(key)),
  );
  check(
    "read on its own last_read or dismissed here: not offered, and caught up for this sweep's registry tier",
    !offered.has(k("CDISTEAM", roots.readOnCursor)) &&
      !offered.has(k("CDISTEAM", roots.dismissed)) &&
      [...first.caughtUpKeys].sort().join(",") ===
        [k("CDISTEAM", roots.readOnCursor), k("CDISTEAM", roots.dismissed)].sort().join(","),
    [...first.caughtUpKeys].join(","),
  );
  check(
    "DMs, roots without replies and failed slices are left to their own paths (nothing registered)",
    !registered()[k("DDISDM01", dmRoot)] &&
      !registered()[k("CDISTEAM", roots.noReplies)] &&
      !registered()[k("CDISFAIL", failedRoot)],
  );

  // The same slices again: every root is now registered at its newest reply,
  // yet the unprobed roots must still be offered (overflow or a failed read
  // used to lose its novelty to its own registration).
  const second = discoverSlackChannelThreadsFromSlices(items, slices, discoveryDeps);
  check(
    "an unprobed root stays pending: the next sweep offers it again although the registry has its reply",
    sortedKeys(second.candidates) === sortedKeys(first.candidates),
    second.candidates.map(keyOf).join(","),
  );
  const offSlice = discoverSlackChannelThreadsFromSlices([], new Map(), discoveryDeps);
  check(
    "…even once the channel cursor moved past it (no slice shows it any more)",
    sortedKeys(offSlice.candidates) === sortedKeys(first.candidates),
  );

  // A probe that read Slack settles it (slackThreadNotifications deletes the key).
  slackNotif.pendingChannelThreads.delete(k("CDISTEAM", roots.subscribed));
  const settled = discoverSlackChannelThreadsFromSlices(items, slices, discoveryDeps);
  check(
    "a settled root is not offered again for the reply it was probed for",
    !settled.candidates.some((candidate) => keyOf(candidate) === k("CDISTEAM", roots.subscribed)),
  );
  const newerReply = ts(49_000, 999);
  const advanced = discoverSlackChannelThreadsFromSlices(
    [items[0]],
    new Map([["CDISTEAM", { threadRoots: [{ ...roots.subscribed, latestReplyTs: newerReply }] }]]),
    discoveryDeps,
  );
  check(
    "…but a newer reply makes it pending again",
    advanced.candidates.some((candidate) => keyOf(candidate) === k("CDISTEAM", roots.subscribed)),
  );

  // Bounded tries: three 4-slot plans that never settle (budget 2: the followed
  // root and the subscribed one) drop those two to the registry tier.
  const subscribedKey = k("CDISTEAM", roots.subscribed);
  const mutedFollowedKey = k("CDISMUTED", mutedFollowed);
  const participantKey = k("CDISTEAM", roots.participant);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    planSlackThreadProbes(
      {
        probeLimit: LIMITED_CAP,
        channelPriorityTracked: discoverSlackChannelThreadsFromSlices([], new Map(), discoveryDeps).candidates,
      },
      deps,
    );
  }
  const exhausted = discoverSlackChannelThreadsFromSlices([], new Map(), discoveryDeps);
  check(
    "pending roots planned 3 times without a settling read leave pending (the registry keeps them); an unplanned one stays",
    exhausted.candidates.map(keyOf).join(",") === participantKey &&
      Boolean(registered()[subscribedKey]) &&
      Boolean(registered()[mutedFollowedKey]),
    exhausted.candidates.map(keyOf).join(","),
  );

  slackNotif.durable.dismissed[participantKey] = parseFloat(roots.participant.latestReplyTs);
  const afterDismiss = discoverSlackChannelThreadsFromSlices([], new Map(), discoveryDeps);
  check(
    "a pending root dismissed here through its reply leaves pending",
    afterDismiss.candidates.length === 0 && slackNotif.pendingChannelThreads.size === 0,
    [...slackNotif.pendingChannelThreads.keys()].join(","),
  );

  const lateRoot = root({ subscribedHint: true });
  discoverSlackChannelThreadsFromSlices(
    [items[0]],
    new Map([["CDISTEAM", { threadRoots: [lateRoot] }]]),
    discoveryDeps,
  );
  levels.set("CDISTEAM", "muted");
  const afterMute = discoverSlackChannelThreadsFromSlices([], new Map(), discoveryDeps);
  levels.delete("CDISTEAM");
  check(
    "a pending root leaves pending once its channel is muted (it is not followed)",
    afterMute.candidates.length === 0 && slackNotif.pendingChannelThreads.size === 0,
  );

  slackNotif.pendingChannelThreads.set(k("CDISTEAM", roots.alreadyKnown), {
    lastActivityTs: roots.alreadyKnown.latestReplyTs,
    attempts: 0,
  });
  delete slackNotif.durable.threads[k("CDISTEAM", roots.alreadyKnown)];
  const agedOut = discoverSlackChannelThreadsFromSlices([], new Map(), discoveryDeps);
  check(
    "pending stays a subset of the registry: an aged-out root leaves pending",
    agedOut.candidates.length === 0 && slackNotif.pendingChannelThreads.size === 0,
  );
}

finish("probe-slack-thread-selection");
