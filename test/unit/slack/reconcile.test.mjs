// The notification read's reconcile phase (phase 4 increment 4.22b): the
// thread roots REST discovered join the registry and this pass's priority set,
// then the thread cards are built and their direct-thread reads remembered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileSlackNotificationRead } from "../../../plugins/slack/server/slack-notifications.js";
import { IDENTITY, ME, TEAM, discoveredRead, fakeCtx, probedItem, slice } from "./read-fixture.mjs";

// A DM whose info.latest is a reply in thread 1700000100.000100.
const replyDm = probedItem(
  { id: "D0ALICE", is_im: true, latest: { ts: "1700000300.000100", thread_ts: "1700000100.000100", user: "U0ALICE" } },
  { display: 1 },
);
// A DM whose info.latest names no parent, but whose slice holds the root.
const rootDm = probedItem({ id: "D0BOB", is_im: true, latest: { ts: "1700000400.000100" } }, { display: 1 });
const bobRoot = { threadTs: "1700000050.000100", latestReplyTs: "1700000400.000100", participantHint: "root", subscribedHint: true };

const threadArgs = (ctx) => ctx.calls.find(([kind]) => kind === "threads").slice(1);

test("a Connect during the slices: an empty recoverable result, nothing registered", async () => {
  const ctx = fakeCtx({ slackNotificationIdentityIsCurrent: () => false });
  const read = discoveredRead({ probed: [replyDm], capped: [replyDm], unreadSlices: new Map() });
  const out = await reconcileSlackNotificationRead(read, ctx);
  assert.deepEqual(out.result, { configured: true, notifications: [], meta: { partialFailures: [], recoverable: true } });
  assert.deepEqual(ctx.calls, []);
});

test("a broad read registers the REST-discovered roots and probes them first", async () => {
  const ctx = fakeCtx();
  // A channel slice's roots: one the registry lags behind, one already read.
  const general = probedItem({ id: "C0GENERAL" }, { lastRead: "1700000000.000100" });
  const behind = { channel: "C0GENERAL", threadTs: "1700000010.000100", lastActivityTs: "1700000020.000100" };
  ctx.slackNotif.durable.threads["C0GENERAL:1700000010.000100"] = behind;
  const read = discoveredRead({
    probed: [replyDm, null, rootDm, general],
    capped: [rootDm, general],
    unreadSlices: new Map([
      // An older root first: only the one whose latest reply is the DM's latest owns it.
      ["D0BOB", slice({ threadRoots: [{ threadTs: "1700000040.000100", latestReplyTs: "1700000041.000100" }, bobRoot] })],
      ["C0GENERAL", slice({
        threadRoots: [
          { threadTs: "1700000010.000100", latestReplyTs: "1700000030.000100" },
          { threadTs: "1700000060.000100", latestReplyTs: "1700000070.000100", lastReadHint: "1700000070.000100" },
        ],
      })],
    ]),
  });
  assert.deepEqual(await reconcileSlackNotificationRead(read, ctx), {});
  assert.deepEqual(ctx.calls.filter(([kind]) => kind === "register").slice(0, 2), [
    ["register", "D0ALICE", "1700000100.000100", "1700000300.000100", { participantHint: `hint:U0ALICE:${ME}` }],
    ["register", "D0BOB", "1700000050.000100", "1700000400.000100", { participantHint: "root", subscribedHint: true }],
  ]);
  const [identity, myId, teamId, teamUrl, infoById, onReadFailure, options] = threadArgs(ctx);
  assert.deepEqual([identity, myId, teamId, teamUrl], [IDENTITY, ME, TEAM, "https://acme.example.slack.com/"]);
  assert.deepEqual([...infoById.keys()], ["D0ALICE", "D0BOB", "C0GENERAL"]);
  assert.equal(onReadFailure, read.noteFailure);
  assert.equal(options.probeLimit, 12);
  assert.equal(options.trackedOverride, null);
  assert.deepEqual(options.priorityTracked, [
    { channel: "D0ALICE", threadTs: "1700000100.000100", lastActivityTs: "1700000300.000100" },
    { channel: "D0BOB", threadTs: "1700000050.000100", lastActivityTs: "1700000400.000100" },
  ]);
  // The channel slices' discovery: the lagging root to probe, the read one caught up.
  assert.deepEqual(options.channelPriorityTracked, [behind]);
  assert.deepEqual([...options.caughtUpKeys], ["C0GENERAL:1700000060.000100"]);
  assert.equal(options.onTargetProof, undefined);
});

test("a targeted read probes exactly its thread targets and records their proofs", async () => {
  const ctx = fakeCtx({
    slackThreadNotifications: async (_identity, _myId, _teamId, _teamUrl, _infoById, _onReadFailure, options) => {
      seen = options;
      const [thread] = options.trackedOverride;
      options.onTargetProof(thread);
      options.onTargetCompletion(thread);
      return [{ id: "C0GENERAL:1700000100.000100" }];
    },
  });
  let seen = null;
  const thread = { conversationId: "C0GENERAL", threadTs: "1700000100.000100", activityTs: "1700000200.000100", mentionActivityTs: "1700000150.000100" };
  const read = discoveredRead({
    targeted: true,
    targetByConversation: new Map([["C0GENERAL", { includeConversation: false, conversationActivityTs: null, threads: [thread] }]]),
    unreadSlices: new Map(),
  });
  await reconcileSlackNotificationRead(read, ctx);
  assert.deepEqual(seen.trackedOverride, [
    { channel: "C0GENERAL", threadTs: "1700000100.000100", lastActivityTs: "1700000200.000100", mentionActivityTs: "1700000150.000100" },
  ]);
  for (const key of ["probeLimit", "priorityTracked", "channelPriorityTracked", "caughtUpKeys"]) assert.ok(!(key in seen), key);
  assert.deepEqual([...read.provedTargetKeys], ["C0GENERAL:1700000100.000100"]);
  assert.deepEqual([...read.completedTargetKeys], ["C0GENERAL:1700000100.000100"]);
  assert.deepEqual([...read.observedThreadCardIds], ["C0GENERAL:1700000100.000100"]);
  assert.deepEqual(read.threadOwnershipProofs, []);
});

test("the thread pass's direct-thread reads are remembered, but not for a replaced identity", async () => {
  const through = { channel: "D0ALICE", threadTs: "1700000100.000100", readThrough: "1700000300.000100" };
  const passes = (current) => fakeCtx({
    slackNotificationIdentityIsCurrent: current,
    slackThreadNotifications: async (...args) => {
      args[6].directThreadsReadUpstream.set("D0ALICE:1700000100.000100", through);
      return [];
    },
  });
  const ctx = passes(() => true);
  const read = discoveredRead({ unreadSlices: new Map() });
  await reconcileSlackNotificationRead(read, ctx);
  assert.equal(ctx.slackNotif.directThreadReads.get("D0ALICE:1700000100.000100"), through);
  assert.equal(read.directThreadsReadUpstream.get("D0ALICE:1700000100.000100"), through);

  // Current at the phase's start, replaced by the time the thread cards return.
  let checks = 0;
  const late = passes(() => (checks += 1) === 1);
  await reconcileSlackNotificationRead(discoveredRead({ unreadSlices: new Map() }), late);
  assert.equal(late.slackNotif.directThreadReads.size, 0);
});
