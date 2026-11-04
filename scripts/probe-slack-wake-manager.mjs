// Focused server-side probe for exact Slack message/thread WAKE watches.
//
// This uses the real task store with a fake Slack probe + clock. It exercises
// the manager/store handshake without booting server.js or touching Slack.
// 2.2b: the registry's state-files.js load path: the keys a newer version wrote
// survive a refresh's save at the top level and per entry (the sourceRef is
// rebuilt canonical, an entry without them keeps this version's exact shape);
// a newer version's registry is served read-only, never written or moved, with
// one newer problem; purge() removes it and the registry writes v1 again.
// 5.26: the poll is one named interval through the timers facade's every
// ("wake-poll", pollIntervalMs, the default unref): a recording fake pins it,
// that shutdown() and purge() cancel it and that a later start() re-arms it.
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  canonicalSlackWakeRef,
  createSlackMessageWatchSourceRef,
  createSlackWakeManager,
  normalizeSlackWakeObservation,
  parseSlackMessageWatchSourceRef,
  slackWakeObservationMatchesRef,
} from "../plugins/slack/server/slack-wake-manager.js";
import { createTaskAdapters } from "../task-adapters.js";
import { createTaskStore } from "../task-store.js";
import { check, finish } from "./probe-lib.mjs";

const tempDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "report-viewer-slack-wake-"));
const quietLogger = { warn() {} };

function refKey(raw) {
  const ref = canonicalSlackWakeRef(raw);
  return JSON.stringify([ref.conversationId, ref.threadTs, ref.ts]);
}

function rejectsWithCode(fn, code) {
  try {
    fn();
    return false;
  } catch (error) {
    return error?.code === code;
  }
}

const identityOne = { teamId: "T111", viewerId: "U111" };
const identityTwo = { teamId: "T222", viewerId: "U222" };
const rootRef = { conversationId: "C111", ts: "1800000000.000001" };
const threadRef = { conversationId: "C111", threadTs: "1800000100.000001" };
const otherThreadRef = { conversationId: "C222", threadTs: "1800000200.000001" };
const missingRef = { conversationId: "C333", ts: "1800000300.000001" };
const rateLimitedRef = { conversationId: "C444", ts: "1800000400.000001" };

// Pure reference/event contract.
{
  const rootSource = createSlackMessageWatchSourceRef(identityOne, rootRef);
  const otherIdentitySource = createSlackMessageWatchSourceRef(identityTwo, rootRef);
  const wholeThreadSource = createSlackMessageWatchSourceRef(identityOne, {
    conversationId: rootRef.conversationId,
    threadTs: rootRef.ts,
  });
  const parsedProjection = parseSlackMessageWatchSourceRef({
    source: rootSource.source,
    key: rootSource.key,
  });
  check(
    "sourceRef key survives the task store's source/key-only projection",
    parsedProjection?.identity.teamId === identityOne.teamId &&
      parsedProjection?.identity.viewerId === identityOne.viewerId &&
      parsedProjection?.ref.conversationId === rootRef.conversationId &&
      parsedProjection?.ref.ts === rootRef.ts,
  );
  check(
    "watch keys cannot collide across Slack identities",
    rootSource.key !== otherIdentitySource.key,
  );
  check(
    "a prospective single-message watch is distinct from a whole-thread watch",
    rootSource.key !== wholeThreadSource.key,
  );
  const repeatedRootSource = createSlackMessageWatchSourceRef(identityOne, {
    ...rootRef,
    threadTs: rootRef.ts,
  });
  check(
    "an exact root with a repeated thread timestamp canonicalizes to the same watch",
    repeatedRootSource.key === rootSource.key &&
      canonicalSlackWakeRef({ ...rootRef, threadTs: rootRef.ts }).threadTs === null,
  );
  const convoRef = { conversationId: "C111" };
  const convoSource = createSlackMessageWatchSourceRef(identityOne, convoRef);
  check(
    "a conversation-only watch is a legal, distinct shape (only malformed timestamps are rejected)",
    canonicalSlackWakeRef(convoRef).ts === null &&
      canonicalSlackWakeRef(convoRef).threadTs === null &&
      convoSource.key !== rootSource.key &&
      convoSource.key !== wholeThreadSource.key &&
      parseSlackMessageWatchSourceRef({ source: convoSource.source, key: convoSource.key })?.ref
        .conversationId === "C111" &&
      rejectsWithCode(
        () => canonicalSlackWakeRef({ conversationId: "C111", ts: "not-a-ts" }),
        "invalid_message_timestamp",
      ),
  );

  const firstReply = normalizeSlackWakeObservation({
    type: "events_api",
    payload: {
      event_id: "Ev-first-reply",
      event: {
        type: "message",
        channel: rootRef.conversationId,
        ts: "1800000001.000001",
        thread_ts: rootRef.ts,
        event_ts: "1800000001.000002",
      },
    },
  });
  const edit = normalizeSlackWakeObservation({
    type: "message",
    subtype: "message_changed",
    channel: "C111",
    event_ts: "1800000002.000001",
    message: { ts: rootRef.ts, text: "edited", edited: { ts: "1800000002.000001" } },
  });
  const deletion = normalizeSlackWakeObservation({
    type: "message",
    subtype: "message_deleted",
    channel: "C111",
    event_ts: "1800000003.000001",
    deleted_ts: "1800000001.000001",
    previous_message: { ts: "1800000001.000001", thread_ts: rootRef.ts },
  });
  const reaction = normalizeSlackWakeObservation({
    type: "reaction_added",
    event_ts: "1800000004.000001",
    item: { type: "message", channel: "C111", ts: rootRef.ts },
    reaction: "eyes",
    user: "U999",
  });
  const topLevel = normalizeSlackWakeObservation({
    type: "events_api",
    payload: {
      event_id: "Ev-top-level",
      event: {
        type: "message",
        channel: convoRef.conversationId,
        ts: "1800000009.000001",
        event_ts: "1800000009.000002",
      },
    },
  });
  const botTopLevel = normalizeSlackWakeObservation({
    type: "events_api",
    payload: {
      event_id: "Ev-bot",
      event: {
        type: "message",
        subtype: "bot_message",
        channel: convoRef.conversationId,
        ts: "1800000010.000001",
      },
    },
  });
  check(
    "a zero-reply message watch matches the first future reply",
    firstReply?.kind === "reply" && slackWakeObservationMatchesRef(firstReply, rootRef),
  );
  check(
    "Socket observations normalize edits, deletes, and probe-only reactions",
    edit?.kind === "edit" &&
      deletion?.kind === "delete" &&
      reaction?.kind === "reaction" &&
      reaction.requiresProbe === true,
  );
  check(
    "a new top-level message normalizes to a conversation-matchable message observation",
    topLevel?.kind === "message" &&
      topLevel.threadTs === null &&
      slackWakeObservationMatchesRef(topLevel, convoRef),
  );
  check(
    "a conversation watch fires only on new top-level messages, ignoring replies/edits/deletes/bots",
    !slackWakeObservationMatchesRef(firstReply, convoRef) &&
      !slackWakeObservationMatchesRef(edit, convoRef) &&
      !slackWakeObservationMatchesRef(deletion, convoRef) &&
      botTopLevel === null,
  );
  check(
    "a top-level message never spuriously matches an exact message or whole-thread watch",
    !slackWakeObservationMatchesRef(topLevel, rootRef) &&
      !slackWakeObservationMatchesRef(topLevel, threadRef),
  );
}

let clock = 1_800_000_000_000;
let identity = identityOne;
const fingerprints = new Map([
  [refKey(rootRef), "root-v1"],
  [refKey(threadRef), "thread-v1"],
  [refKey(otherThreadRef), "other-v1"],
]);
const probeCalls = [];
const probeErrors = new Map();
let pendingRebaseline = null;
let pendingReaction = null;
let manager = null;
let store = null;
let adapters = null;

try {
  const probe = async (ref, context) => {
    const key = refKey(ref);
    probeCalls.push({ key, reason: context.reason, identity: { ...context.identity } });
    if (probeErrors.has(key)) throw probeErrors.get(key);
    if (
      pendingReaction &&
      context.reason === "reaction" &&
      pendingReaction.key === key &&
      !pendingReaction.started
    ) {
      pendingReaction.started = true;
      return pendingReaction.promise;
    }
    if (
      pendingRebaseline &&
      context.reason === "socket-rebaseline" &&
      pendingRebaseline.key === key
    ) {
      pendingRebaseline.started = true;
      return pendingRebaseline.promise;
    }
    if (!fingerprints.has(key)) throw new Error(`missing fake fingerprint for ${key}`);
    return { fingerprint: fingerprints.get(key) };
  };

  adapters = createTaskAdapters({
    readSlack: () => ({
      configured: true,
      // Legacy channel activity must never stand in for an exact manager ref.
      notifications: [{ id: rootRef.conversationId, latestTs: "1999999999.999999" }],
    }),
    readLinear: () => ({ configured: false, notifications: [] }),
    readGmail: () => ({ configured: false, notifications: [] }),
    isSlackActivityRef: (key) =>
      Boolean(parseSlackMessageWatchSourceRef({ source: "slack", key })),
    getSlackActivityTs: (key) =>
      manager?.getActivityTs({ source: "slack", key }) ?? null,
  });
  store = createTaskStore({
    stateDir: tempDir,
    now: () => clock,
    getActivityTs: adapters.getActivityTs,
    logger: quietLogger,
    config: { saveDebounceMs: 5 },
  });
  manager = createSlackWakeManager({
    stateDir: tempDir,
    taskStore: store,
    probe,
    getIdentity: () => identity,
    now: () => clock,
    logger: quietLogger,
    config: {
      pollIntervalMs: 60_000,
      pollCap: 2,
      pollConcurrency: 2,
      eventProbeCap: 2,
      refreshOnStart: false,
    },
  });
  check(
    "manager stats expose the configured global polling bounds",
    manager.stats().pollIntervalMs === 60_000 &&
      manager.stats().pollCap === 2 &&
      manager.stats().pollConcurrency === 2 &&
      manager.stats().eventProbeCap === 2,
    JSON.stringify(manager.stats()),
  );

  const missingError = Object.assign(new Error("That message is gone."), {
    status: 404,
    code: "message_not_found",
  });
  probeErrors.set(refKey(missingRef), missingError);
  let preservedMissing = null;
  try {
    await manager.watch({ ref: missingRef, title: "missing" });
  } catch (error) {
    preservedMissing = error;
  }
  probeErrors.delete(refKey(missingRef));
  check(
    "watch probe failures preserve safe HTTP status/code semantics",
    preservedMissing?.status === 404 &&
      preservedMissing?.code === "message_not_found" &&
      preservedMissing?.message === "That message is gone.",
  );

  const rateError = Object.assign(new Error("Slack rejected the request."), {
    name: "SlackApiError",
    status: 429,
    code: "ratelimited",
    retryAfterMs: 3_000,
  });
  probeErrors.set(refKey(rateLimitedRef), rateError);
  let preservedRateLimit = null;
  try {
    await manager.watch({ ref: rateLimitedRef, title: "rate limited" });
  } catch (error) {
    preservedRateLimit = error;
  }
  probeErrors.delete(refKey(rateLimitedRef));
  check(
    "watch probe failures preserve Slack auth/scope/rate-limit mapping fields",
    preservedRateLimit?.status === 429 &&
      preservedRateLimit?.slackError === "ratelimited" &&
      preservedRateLimit?.retryAfterMs === 3_000,
  );

  const watchProbeCount = probeCalls.length;
  const longTitle = "x".repeat(300);
  const [created, duplicateFlight] = await Promise.all([
    manager.watch({ ref: rootRef, title: longTitle, deepLink: "/slack/root" }),
    manager.watch({ ref: rootRef, title: "must not replace" }),
  ]);
  const createdTask = store.get(created.id);
  check(
    "concurrent watch creation performs one authoritative probe and one task write",
    probeCalls.length === watchProbeCount + 1 &&
      created.created === true &&
      duplicateFlight.id === created.id &&
      store.list({ watch: true }).length === 1,
  );
  check(
    "the durable baseline crosses adapters synchronously into taskStore.watch watermark capture",
    createdTask?.state === "dropped" &&
      createdTask.trigger?.watermark === created.cursor &&
      adapters.getActivityTs(createdTask.sourceRef) === created.cursor &&
      manager.getActivityTs(created.sourceRef) === created.cursor,
  );
  check(
    "wake title uses the UI/API bound and sourceRef keeps full identity in its key",
    createdTask?.title.length === 240 &&
      parseSlackMessageWatchSourceRef(createdTask?.sourceRef)?.identity.viewerId ===
        identityOne.viewerId,
  );
  check(
    "the manager registry is persisted before watch creation completes",
    fsSync.existsSync(manager.registryPath) &&
      JSON.parse(fsSync.readFileSync(manager.registryPath, "utf8")).entries.length === 1,
  );

  const repeatProbeCount = probeCalls.length;
  const repeated = await manager.watch({ ref: rootRef, title: "still must not replace" });
  check(
    "an extant exact watch is idempotent and preserves its chosen name",
    repeated.created === false &&
      repeated.id === created.id &&
      probeCalls.length === repeatProbeCount &&
      store.get(created.id)?.title === longTitle.slice(0, 240),
  );

  const unchanged = await manager.refresh();
  check(
    "polling an unchanged authoritative fingerprint leaves the watch dormant",
    unchanged.probed === 1 && unchanged.changed === 0 && store.get(created.id)?.state === "dropped",
  );
  fingerprints.set(refKey(rootRef), "root-v2");
  clock += 1_000;
  const polledChange = await manager.refresh();
  const cursorAfterPoll = manager.getActivityTs(created.sourceRef);
  check(
    "a changed poll advances the monotonic cursor and sweeps the task into Wake",
    polledChange.changed === 1 &&
      cursorAfterPoll > created.cursor &&
      store.get(created.id)?.state === "tray",
  );
  store.drop(created.id);
  const stableAfterRearm = await manager.refresh();
  check(
    "rearming followed by an unchanged poll does not wake twice",
    stableAfterRearm.changed === 0 && store.get(created.id)?.state === "dropped",
  );

  // Prospective root -> first reply. The Socket observation wakes immediately,
  // then an authoritative read seeds the post-event fingerprint.
  fingerprints.set(refKey(rootRef), "root-v3-first-reply");
  clock += 1_000;
  const firstReplyEvent = {
    type: "events_api",
    payload: {
      event_id: "Ev-live-first-reply",
      event: {
        type: "message",
        channel: rootRef.conversationId,
        ts: "1800000002.100001",
        thread_ts: rootRef.ts,
        event_ts: "1800000002.100002",
      },
    },
  };
  const firstReplyWake = await manager.observe(firstReplyEvent);
  check(
    "the first reply wakes a watched single message and is rebaselined authoritatively",
    firstReplyWake.changed === 1 &&
      firstReplyWake.rebaseline?.baselined === 1 &&
      store.get(created.id)?.state === "tray" &&
      manager.list().find((item) => item.id === created.id)?.fingerprint ===
        "root-v3-first-reply",
  );
  store.drop(created.id);
  const duplicateEvent = await manager.observe(firstReplyEvent);
  check(
    "a retried Socket event cannot wake the rearmed watch twice",
    duplicateEvent.changed === 0 && store.get(created.id)?.state === "dropped",
  );

  // Race the next event's post-wake probe with an immediate user rearm. The
  // manager must conservatively wake again, never silently absorb the snapshot.
  let resolveRebaseline;
  const rebaselinePromise = new Promise((resolve) => {
    resolveRebaseline = resolve;
  });
  pendingRebaseline = {
    key: refKey(rootRef),
    promise: rebaselinePromise,
    started: false,
  };
  fingerprints.set(refKey(rootRef), "root-v4-raced-reply");
  clock += 1_000;
  const racedEvent = {
    type: "message",
    channel: rootRef.conversationId,
    ts: "1800000003.200001",
    thread_ts: rootRef.ts,
    event_ts: "1800000003.200002",
  };
  const racedObservation = manager.observe(racedEvent);
  for (let turn = 0; turn < 20 && !pendingRebaseline.started; turn += 1) {
    await Promise.resolve();
  }
  check(
    "Socket wake surfaces before its authoritative rebaseline completes",
    pendingRebaseline.started === true && store.get(created.id)?.state === "tray",
  );
  store.drop(created.id);
  resolveRebaseline({ fingerprint: fingerprints.get(refKey(rootRef)) });
  const racedResult = await racedObservation;
  pendingRebaseline = null;
  check(
    "rearm racing rebaseline conservatively advances and wakes instead of losing activity",
    racedResult.rebaseline?.rearmed === 1 && store.get(created.id)?.state === "tray",
  );
  store.drop(created.id);
  const afterRaceStable = await manager.refresh();
  check(
    "the raced rebaseline leaves a stable fingerprint for the next dormant poll",
    afterRaceStable.changed === 0 && store.get(created.id)?.state === "dropped",
  );

  // A reaction on the exact watched root is conclusive even though reactions
  // on unknown replies still require an authoritative thread probe.
  clock += 1_000;
  const quietReaction = await manager.observe({
    type: "reaction_added",
    event_ts: "1800000004.300001",
    item: { type: "message", channel: rootRef.conversationId, ts: rootRef.ts },
    reaction: "eyes",
    user: "U333",
  });
  check(
    "a reaction on the exact watched root wakes immediately and rebaselines",
    quietReaction.probed === 0 &&
      quietReaction.changed === 1 &&
      quietReaction.rebaseline?.probed === 1 &&
      store.get(created.id)?.state === "tray",
  );
  store.drop(created.id);
  fingerprints.set(refKey(rootRef), "root-v5-reaction");
  clock += 1_000;
  const changedReaction = await manager.observe({
    type: "reaction_added",
    event_ts: "1800000005.300001",
    item: { type: "message", channel: rootRef.conversationId, ts: rootRef.ts },
    reaction: "thumbsup",
    user: "U444",
  });
  check(
    "a later exact-root reaction remains a distinct direct wake event",
    changedReaction.probed === 0 &&
      changedReaction.changed === 1 &&
      store.get(created.id)?.state === "tray",
  );

  const second = await manager.watch({ ref: threadRef, title: "thread wake" });
  let resolveReaction;
  const reactionPromise = new Promise((resolve) => {
    resolveReaction = resolve;
  });
  pendingReaction = {
    key: refKey(threadRef),
    promise: reactionPromise,
    started: false,
  };
  const reactionProbeCalls = probeCalls.length;
  const reactionBurst = Array.from({ length: 8 }, (_, index) =>
    manager.observe({
      type: index % 2 ? "reaction_removed" : "reaction_added",
      event_ts: `180000010${index}.300001`,
      item: {
        type: "message",
        channel: threadRef.conversationId,
        ts: "1800000101.000001",
      },
      reaction: `probe_${index}`,
      user: "U333",
    }),
  );
  for (let turn = 0; turn < 20 && !pendingReaction.started; turn += 1) await Promise.resolve();
  resolveReaction({ fingerprint: fingerprints.get(refKey(threadRef)) });
  const burstResults = await Promise.all(reactionBurst);
  pendingReaction = null;
  check(
    "ambiguous reaction bursts are channel-singleflight with one bounded trailing probe",
    burstResults.every((result) => result.changed === 0) &&
      probeCalls.length - reactionProbeCalls === 2 &&
      store.get(second.id)?.state === "dropped",
  );
  const third = await manager.watch({ ref: otherThreadRef, title: "other wake" });
  store.drop(created.id);
  fingerprints.set(refKey(rootRef), "root-v6");
  fingerprints.set(refKey(threadRef), "thread-v2");
  fingerprints.set(refKey(otherThreadRef), "other-v2");
  clock += 1_000;
  const capped = await manager.refresh();
  const surfacedAfterCappedPoll = [created.id, second.id, third.id].filter(
    (id) => store.get(id)?.state === "tray",
  ).length;
  const remainder = await manager.refresh();
  check(
    "polling is round-robin capped and reads only the remaining dormant subscriptions",
    capped.probed === 2 &&
      capped.changed === 2 &&
      surfacedAfterCappedPoll === 2 &&
      remainder.probed === 1 &&
      remainder.changed === 1,
  );

  // Completing a surfaced global task leaves manager state orphaned. Re-watch
  // must probe and reset, rather than reusing the old fingerprint/cursor.
  const oldRootId = created.id;
  const oldRootCursor = manager.getActivityTs(created.sourceRef);
  store.done(oldRootId);
  manager.list();
  check(
    "completed Wake tasks prune their now-orphaned registry fingerprints",
    manager.getActivityTs(created.sourceRef) == null,
  );
  fingerprints.set(refKey(rootRef), "root-v7-while-completed");
  clock += 1_000;
  const recreateProbeCount = probeCalls.length;
  const recreated = await manager.watch({ ref: rootRef, title: "recreated wake" });
  check(
    "recreating a completed Wake probes and resets its baseline without instant false-wake",
    recreated.created === true &&
      recreated.id !== oldRootId &&
      recreated.cursor > oldRootCursor &&
      probeCalls.length === recreateProbeCount + 1 &&
      store.get(recreated.id)?.trigger?.watermark === recreated.cursor &&
      store.get(recreated.id)?.state === "dropped",
  );
  const recreateStable = await manager.refresh();
  check(
    "the recreated watch's first unchanged poll remains dormant",
    recreateStable.changed === 0 && store.get(recreated.id)?.state === "dropped",
  );

  store.drop(second.id);
  identity = identityTwo;
  const t1ProbeCount = probeCalls.length;
  const otherIdentityRefresh = await manager.refresh();
  check(
    "list, activity, and polling are isolated to the current Slack identity",
    manager.list().length === 0 &&
      manager.getActivityTs(recreated.sourceRef) == null &&
      otherIdentityRefresh.probed === 0 &&
      probeCalls.length === t1ProbeCount,
  );
  const identityTwoWatch = await manager.watch({ ref: rootRef, title: "other account wake" });
  check(
    "the same Slack ref can be watched independently by another identity",
    identityTwoWatch.sourceRef.key !== recreated.sourceRef.key &&
      manager.list().length === 1 &&
      store.get(identityTwoWatch.id)?.state === "dropped",
  );

  identity = identityOne;
  const beforeUnwatchCount = manager.list().length;
  const originalUnwatch = store.unwatch;
  let durableUnwatch = null;
  store.unwatch = (input) => {
    durableUnwatch = input?.durable;
    return { ok: false, reason: "persist-failed", removed: 0, ids: [] };
  };
  const rejectedUnwatch = await manager.unwatch({ ref: rootRef });
  store.unwatch = originalUnwatch;
  check(
    "manager requests durable unwatch and retains its registry on persistence failure",
    durableUnwatch === true &&
      rejectedUnwatch.ok === false &&
      manager.getActivityTs(recreated.sourceRef) != null &&
      store.get(recreated.id) != null,
  );
  const removed = await manager.unwatch({ ref: rootRef });
  check(
    "unwatch removes only the current identity's exact watch",
    removed.ok === true &&
      store.get(recreated.id) == null &&
      manager.list().length === beforeUnwatchCount - 1 &&
      store.get(identityTwoWatch.id) != null,
  );
  check(
    "unwatch records the removed watch in task history (dropped, 'unwatch from=<state>')",
    store.historyList().some(
      (item) =>
        item.id === recreated.id && item.watch === true && item.state === "dropped" &&
        item.log.at(-1)?.event === "unwatch" && /^from=/.test(item.log.at(-1)?.detail || ""),
    ),
  );

  identity = identityTwo;
  const persistedCursor = manager.getActivityTs(identityTwoWatch.sourceRef);
  await manager.shutdown();
  manager = createSlackWakeManager({
    stateDir: tempDir,
    taskStore: store,
    probe,
    getIdentity: () => identity,
    now: () => clock,
    logger: quietLogger,
    config: {
      pollIntervalMs: 60_000,
      pollCap: 2,
      pollConcurrency: 2,
      eventProbeCap: 2,
      refreshOnStart: false,
    },
  });
  check(
    "watch cursor/fingerprint state survives manager restart",
    manager.list().length === 1 &&
      manager.getActivityTs(identityTwoWatch.sourceRef) === persistedCursor,
  );
  await manager.start();
  check("manager start/shutdown lifecycle is idempotent and observable", manager.stats().started === true);
  await manager.shutdown();
  await manager.shutdown();
  const removedOtherIdentity = await manager.unwatch({ ref: rootRef });
  check(
    "identity-two unwatch removes its task and durable registry entry",
    removedOtherIdentity.ok === true &&
      store.get(identityTwoWatch.id) == null &&
      manager.getActivityTs(identityTwoWatch.sourceRef) == null,
  );

  const sleepAt = clock + 60 * 60_000;
  const sleepCreateProbes = probeCalls.length;
  const sleepingWatch = await manager.watch({
    ref: rootRef,
    title: "sleeping root",
    sleepAt,
  });
  const sleepingTask = store.get(sleepingWatch.id);
  check(
    "a manager sleepAt watch is created directly asleep with its baseline watermark",
    sleepingWatch.created === true && sleepingWatch.state === "asleep" &&
      sleepingTask?.state === "asleep" && sleepingTask.trigger?.date === sleepAt &&
      sleepingTask.trigger?.watermark === sleepingWatch.cursor &&
      probeCalls.length === sleepCreateProbes + 1,
  );
  const sleepingSeq = sleepingTask?.seq;
  const sleepRetryProbes = probeCalls.length;
  const sleepRetry = await manager.watch({
    ref: rootRef,
    title: "must not reschedule",
    sleepAt,
  });
  check(
    "a repeated sleeping watch preserves its deadline without another probe or delta",
    sleepRetry.created === false && sleepRetry.noop === true &&
      store.get(sleepingWatch.id)?.seq === sleepingSeq &&
      probeCalls.length === sleepRetryProbes,
  );

  store.drop(sleepingWatch.id);
  const rearmAt = sleepAt + 60 * 60_000;
  const rearmProbes = probeCalls.length;
  const rearmedSleep = await manager.watch({ ref: rootRef, sleepAt: rearmAt });
  check(
    "a manager sleepAt watch rearms its quiet dropped task in place without reprobing",
    rearmedSleep.created === false && rearmedSleep.scheduled === true &&
      rearmedSleep.id === sleepingWatch.id && store.get(sleepingWatch.id)?.state === "asleep" &&
      store.get(sleepingWatch.id)?.trigger?.date === rearmAt &&
      probeCalls.length === rearmProbes,
  );

  const invalidSleepProbes = probeCalls.length;
  let invalidSleepError = null;
  try {
    await manager.watch({ ref: rootRef, sleepAt: clock });
  } catch (error) {
    invalidSleepError = error;
  }
  check(
    "an expired manager sleepAt is rejected before an authoritative Slack probe",
    invalidSleepError?.status === 400 && invalidSleepError?.code === "invalid_sleep_at" &&
      probeCalls.length === invalidSleepProbes,
  );

  // A task store serving a newer tasks.json read-only lists nothing it could
  // not read: no proof a watch is gone, so the registry keeps every entry.
  await manager.shutdown();
  const roDir = path.join(tempDir, "newer-tasks");
  fsSync.mkdirSync(roDir);
  fsSync.copyFileSync(path.join(tempDir, "slack-wake-watches.json"), path.join(roDir, "slack-wake-watches.json"));
  fsSync.writeFileSync(path.join(roDir, "tasks.json"), JSON.stringify({ version: 99, tasks: {} }));
  const entriesOf = () => JSON.parse(fsSync.readFileSync(path.join(roDir, "slack-wake-watches.json"), "utf8")).entries || [];
  const entriesBefore = JSON.stringify(entriesOf());
  const roStore = createTaskStore({ stateDir: roDir, now: () => clock, logger: quietLogger, config: { saveDebounceMs: 5 } });
  const roManager = createSlackWakeManager({
    stateDir: roDir,
    taskStore: roStore,
    probe,
    getIdentity: () => identity,
    now: () => clock,
    logger: quietLogger,
    config: { pollIntervalMs: 60_000, pollCap: 2, pollConcurrency: 2, eventProbeCap: 2, refreshOnStart: false },
  });
  roManager.list();
  await roManager.refresh();
  await roManager.shutdown();
  roStore.shutdown();
  check(
    "a read-only task store (a newer tasks.json) never makes the manager prune its registry",
    roStore.isReadOnly() && JSON.parse(entriesBefore).length > 0 && JSON.stringify(entriesOf()) === entriesBefore,
    `readOnly=${roStore.isReadOnly()} entries ${JSON.parse(entriesBefore).length} -> ${entriesOf().length}`,
  );

  // Disconnect (2.7): purge() forgets the registry and removes its file; the
  // WAKE tasks are the task store's and stay.
  manager = createSlackWakeManager({
    stateDir: tempDir,
    taskStore: store,
    probe,
    getIdentity: () => identity,
    now: () => clock,
    logger: quietLogger,
    config: { pollIntervalMs: 60_000, pollCap: 2, pollConcurrency: 2, eventProbeCap: 2, refreshOnStart: false },
  });
  await manager.start();
  const entriesBeforePurge = manager.stats().entries;
  await manager.purge();
  check(
    "purge removes the registry file and every record, stops polling, and keeps the WAKE tasks",
    entriesBeforePurge > 0 && manager.stats().entries === 0 && manager.stats().started === false &&
      !fsSync.existsSync(manager.registryPath) && store.get(sleepingWatch.id) != null,
    `entries ${entriesBeforePurge} -> ${manager.stats().entries}`,
  );

  // A registry file the purge cannot remove rejects it, so the Disconnect
  // route lists the file as kept instead of purged.
  await manager.shutdown();
  const lockedDir = fsSync.mkdtempSync(path.join(tempDir, "locked-"));
  manager = createSlackWakeManager({
    stateDir: tempDir,
    registryPath: path.join(lockedDir, "slack-wake-watches.json"),
    taskStore: store,
    probe,
    getIdentity: () => identity,
    now: () => clock,
    logger: quietLogger,
    config: { pollIntervalMs: 60_000, pollCap: 2, pollConcurrency: 2, eventProbeCap: 2, refreshOnStart: false },
  });
  fsSync.writeFileSync(manager.registryPath, '{"version":1,"entries":[]}\n');
  fsSync.chmodSync(lockedDir, 0o500);
  let purgeError = null;
  try {
    await manager.purge();
  } catch (error) {
    purgeError = error;
  } finally {
    fsSync.chmodSync(lockedDir, 0o700);
  }
  check(
    "a purge whose registry file cannot be removed rejects, the file still there",
    purgeError?.code === "EACCES" && fsSync.existsSync(manager.registryPath),
    purgeError?.code || "resolved",
  );
} finally {
  if (manager) {
    try {
      await manager.shutdown();
    } catch {
      // Probe cleanup should not hide the original assertion/exception.
    }
  }
  if (store) {
    try {
      store.shutdown();
    } catch {
      // Probe cleanup should not hide the original assertion/exception.
    }
  }
  fsSync.rmSync(tempDir, { recursive: true, force: true });
}

// --- 2.2b: the registry's unknown keys, a newer version's registry, purge ---
{
  const regDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "report-viewer-slack-wake-2b-"));
  const registryFile = path.join(regDir, "slack-wake-watches.json");
  const readRegistry = () => JSON.parse(fsSync.readFileSync(registryFile, "utf8"));
  const shaOf = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
  let regClock = 1_800_000_000_000;
  const regPrints = new Map([
    [refKey(rootRef), "root-r1"],
    [refKey(threadRef), "thread-r1"],
    [refKey(otherThreadRef), "other-r1"],
  ]);
  let regManager = null;
  let regStore = null;
  const makeManager = (problems = []) =>
    createSlackWakeManager({
      stateDir: regDir,
      taskStore: regStore,
      probe: async (ref) => ({ fingerprint: regPrints.get(refKey(ref)) }),
      getIdentity: () => identityOne,
      now: () => regClock,
      logger: quietLogger,
      onStateProblem: (problem) => problems.push(problem),
      config: { pollIntervalMs: 60_000, pollCap: 4, pollConcurrency: 2, eventProbeCap: 2, refreshOnStart: false },
    });
  try {
    regStore = createTaskStore({
      stateDir: regDir,
      now: () => regClock,
      getActivityTs: (sourceRef) => regManager?.getActivityTs(sourceRef) ?? null,
      logger: quietLogger,
      config: { saveDebounceMs: 5 },
    });
    regManager = makeManager();
    const rootWatch = await regManager.watch({ ref: rootRef, title: "root" });
    regClock += 1_000;
    const threadWatch = await regManager.watch({ ref: threadRef, title: "thread" });
    await regManager.shutdown();

    // What a newer version might have written beside this one's fields.
    const seeded = readRegistry();
    const plainBefore = seeded.entries.find((entry) => entry.sourceRef.key === threadWatch.sourceRef.key);
    seeded.futureTop = { kept: ["as", "written"] };
    seeded.entries = seeded.entries.map((entry) =>
      entry.sourceRef.key === rootWatch.sourceRef.key
        ? { futureEntry: "e-1", ...entry, sourceRef: { ...entry.sourceRef, futureRef: "r-1" } }
        : entry,
    );
    fsSync.writeFileSync(registryFile, JSON.stringify(seeded));
    const problems = [];
    regManager = makeManager(problems);
    regPrints.set(refKey(rootRef), "root-r2");
    regClock += 1_000;
    const polled = await regManager.refresh();
    const disk = readRegistry();
    const rootDisk = disk.entries.find((entry) => entry.sourceRef?.key === rootWatch.sourceRef.key);
    const threadDisk = disk.entries.find((entry) => entry.sourceRef?.key === threadWatch.sourceRef.key);
    check(
      "registry extras: a refresh that bumps a cursor keeps the top-level and entry keys a newer version wrote",
      polled.changed === 1 && Object.keys(disk).join() === "version,entries,futureTop" && disk.version === 1 &&
        JSON.stringify(disk.futureTop) === JSON.stringify(seeded.futureTop) && rootDisk?.futureEntry === "e-1" &&
        rootDisk.cursor > rootWatch.cursor && rootDisk.fingerprint === "root-r2",
      JSON.stringify(rootDisk),
    );
    check(
      "registry extras: the entry's sourceRef is rebuilt canonical (its unknown key dropped)",
      rootDisk && !("futureRef" in rootDisk.sourceRef) &&
        JSON.stringify(rootDisk.sourceRef) === JSON.stringify(rootWatch.sourceRef),
      JSON.stringify(rootDisk?.sourceRef),
    );
    check(
      "registry extras: an entry without them keeps exactly this version's shape",
      Object.keys(threadDisk || {}).join() === "sourceRef,cursor,fingerprint,lastObservationKey,updatedAt" &&
        JSON.stringify(threadDisk) === JSON.stringify(plainBefore),
      JSON.stringify(threadDisk),
    );
    check("registry extras: a current registry raises no problem", problems.length === 0);
    await regManager.shutdown();

    // A newer version's registry: served, never written, never moved.
    const newer = { ...readRegistry(), version: 2, futureTop: "v2" };
    fsSync.writeFileSync(registryFile, JSON.stringify(newer));
    const newerSha = shaOf(registryFile);
    const newerProblems = [];
    regManager = makeManager(newerProblems);
    const servedCursor = regManager.getActivityTs(rootWatch.sourceRef);
    regStore.drop(rootWatch.id);
    regPrints.set(refKey(rootRef), "root-r3");
    regClock += 1_000;
    const newerPoll = await regManager.refresh();
    const listed = regManager.list();
    await regManager.shutdown();
    check(
      "newer registry (v2): its entries are served (cursors, the watch list)",
      servedCursor === rootDisk?.cursor && listed.length === 2 &&
        regManager.getActivityTs(rootWatch.sourceRef) > servedCursor,
      `served=${servedCursor} listed=${listed.length}`,
    );
    check(
      "newer registry: a refresh that moves a cursor, a list and shutdown leave its bytes unchanged",
      newerPoll.changed === 1 && shaOf(registryFile) === newerSha,
      JSON.stringify(newerPoll),
    );
    check(
      "newer registry: one newer problem (v2, this one reads v1, readOnly); never moved, no backup",
      newerProblems.length === 1 && newerProblems[0].code === "newer" && newerProblems[0].name === "slack-wake" &&
        newerProblems[0].version === 2 && newerProblems[0].supported === 1 && newerProblems[0].mode === "readOnly" &&
        !fsSync.readdirSync(regDir).some((name) => name.includes(".corrupt-")) &&
        !fsSync.existsSync(path.join(regDir, "backups")),
      JSON.stringify(newerProblems.map((p) => [p.code, p.name, p.version, p.supported, p.mode])),
    );

    // Disconnect: purge() removes it; the next watch writes v1 without its keys.
    await regManager.purge();
    const purgedGone = !fsSync.existsSync(registryFile);
    await regManager.watch({ ref: otherThreadRef, title: "after purge" });
    const rewritten = readRegistry();
    check(
      "purge() removes a newer registry; the next watch writes v1 without its top-level keys",
      purgedGone && rewritten.version === 1 && Object.keys(rewritten).join() === "version,entries" &&
        rewritten.entries.length === 1,
      Object.keys(rewritten).join(),
    );
  } finally {
    if (regManager) {
      try {
        await regManager.shutdown();
      } catch {
        // Probe cleanup should not hide the original assertion/exception.
      }
    }
    if (regStore) {
      try {
        regStore.shutdown();
      } catch {
        // Probe cleanup should not hide the original assertion/exception.
      }
    }
    fsSync.rmSync(regDir, { recursive: true, force: true });
  }
}

// --- 5.26: the poll through the facade's every -------------------------------
{
  const everyDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "report-viewer-slack-wake-every-"));
  // The facade's shape: every(name, ms, fn, options) -> cancel.
  const calls = [];
  const timers = {
    every(name, ms, fn, options) {
      const call = { name, ms, fn, options, cancels: 0 };
      calls.push(call);
      return () => {
        call.cancels += 1;
      };
    },
  };
  const shown = () => JSON.stringify(calls.map(({ name, ms, options, cancels }) => ({ name, ms, options, cancels })));
  let everyStore = null;
  let everyManager = null;
  try {
    everyStore = createTaskStore({ stateDir: everyDir, logger: quietLogger, config: { saveDebounceMs: 5 } });
    everyManager = createSlackWakeManager({
      timers,
      stateDir: everyDir,
      taskStore: everyStore,
      probe: async () => ({ fingerprint: "every-v1" }),
      getIdentity: () => identityOne,
      logger: quietLogger,
      config: { pollIntervalMs: 4_321, pollCap: 2, pollConcurrency: 2, eventProbeCap: 2, refreshOnStart: false },
    });
    await everyManager.start();
    await everyManager.start();
    check(
      "every: start() registers one every(\"wake-poll\", pollIntervalMs) with the facade's default unref; a second start() none",
      calls.length === 1 && calls[0].name === "wake-poll" && calls[0].ms === 4_321 && calls[0].options === undefined,
      shown(),
    );
    const stepResult = calls[0].fn();
    check(
      "every: the step starts a refresh and returns nothing (every() times only its synchronous part)",
      stepResult === undefined && everyManager.stats().refreshInFlight === true,
    );
    await everyManager.shutdown();
    await everyManager.shutdown();
    check(
      "every: shutdown() cancels the poll once (a second shutdown() nothing more)",
      calls[0].cancels === 1 && everyManager.stats().started === false,
      shown(),
    );
    await everyManager.start();
    await everyManager.purge();
    check(
      "every: a start() after shutdown() re-arms it under the same name, and purge() cancels that one",
      calls.length === 2 && calls[1].name === "wake-poll" && calls[1].ms === 4_321 &&
        calls[1].cancels === 1 && calls[0].cancels === 1,
      shown(),
    );
  } finally {
    if (everyManager) {
      try {
        await everyManager.shutdown();
      } catch {
        // Probe cleanup should not hide the original assertion/exception.
      }
    }
    if (everyStore) {
      try {
        everyStore.shutdown();
      } catch {
        // Probe cleanup should not hide the original assertion/exception.
      }
    }
    fsSync.rmSync(everyDir, { recursive: true, force: true });
  }
}

finish("slack wake manager probe");
