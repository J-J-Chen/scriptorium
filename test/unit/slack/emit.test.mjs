// The notification read's emit phase (phase 4 increment 4.22b): the
// conversation cards, then the thread cards, in the tagged result whose
// missed-activity fields are read after the cards observed their activity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { emitSlackNotificationRead } from "../../../plugins/slack/server/slack-notifications.js";
import { ME, TEAM, discoveredRead, fakeCtx, probedItem, slice } from "./read-fixture.mjs";

const general = probedItem(
  { id: "C0GENERAL", name: "general", latest: { ts: "1700000300.000100" } },
  { lastRead: "1700000000.000100", display: 1, base: { id: "C0GENERAL", name: "general" } },
);
const generalSlice = slice({ unreadCount: 1, observedNewestTs: "1700000300.000100", newestTs: "1700000300.000100", newestText: "lunch?" });
// A thread card id is `<conversation>:<thread ts>`.
const threadCard = { id: "C0RANDOM:1700000100.000100", source: "slack" };

function readFor(overrides = {}) {
  return discoveredRead({
    capped: [general],
    unreadSlices: new Map([["C0GENERAL", generalSlice]]),
    unreadSliceSocketEventSeqs: new Map(),
    threadCards: [threadCard],
    observedThreadCardIds: new Set([threadCard.id]),
    threadOwnershipProofs: [],
    directThreadsReadUpstream: new Map(),
    ...overrides,
  });
}

test("conversation cards come before thread cards, under the read's base and meta", async () => {
  const read = readFor({
    provedTargetKeys: new Set(["C0GENERAL:conversation"]),
    completedTargetKeys: new Set(["C0RANDOM:1700000100.000100"]),
    limited: true,
  });
  const out = await emitSlackNotificationRead(read, fakeCtx());
  assert.equal(out.configured, true);
  assert.equal(out.workspaceUrl, "https://acme.example.slack.com/");
  assert.equal(out.notifications.length, 2);
  assert.match(out.notifications[0].title, /general/);
  assert.equal(out.notifications[1], threadCard);
  assert.deepEqual(
    { ...out.meta, partialFailures: undefined },
    {
      partialFailures: undefined,
      recoverable: false,
      missedRealtimeActivity: false,
      missedRealtimeActivities: [],
      socketGeneration: 3,
      teamId: TEAM,
      viewerId: ME,
      threadOwnershipProofs: [],
      targeted: false,
      limited: true,
      provedTargets: ["C0GENERAL:conversation"],
      completedTargets: ["C0RANDOM:1700000100.000100"],
    },
  );
});

test("activity a card observes while it builds reaches the result's missed-activity fields", async () => {
  const read = readFor();
  read.observeConversationActivity = (conversationId, activityTs) => {
    read.missedRealtimeActivity = true;
    read.missedRealtimeActivities.push({ conversationId, activityTs });
  };
  const out = await emitSlackNotificationRead(read, fakeCtx());
  assert.equal(out.meta.missedRealtimeActivity, true);
  assert.deepEqual(out.meta.missedRealtimeActivities, [{ conversationId: "C0GENERAL", activityTs: "1700000300.000100" }]);
});

test("a read past its deadline notes the deadline as a recoverable partial failure", async () => {
  const controller = new AbortController();
  controller.abort("slack_notification_deadline");
  const read = readFor({ capped: [], signal: controller.signal });
  const out = await emitSlackNotificationRead(read, fakeCtx());
  assert.deepEqual(out.meta.partialFailures.map((f) => [f.stage, f.code]), [["notification-deadline", "slack_notification_deadline"]]);
  assert.equal(out.meta.recoverable, true);
  assert.deepEqual(out.notifications, [threadCard]);
});

test("a DM whose only unread is a reply in a thread card it observed yields to that card, with a proof", async () => {
  const reply = { ts: "1700000300.000100", thread_ts: "1700000100.000100" };
  const dm = probedItem(
    { id: "D0ALICE", is_im: true, latest: reply },
    { lastRead: "1700000000.000100", display: 1, base: { id: "D0ALICE" } },
  );
  const dmThreadCard = { id: "D0ALICE:1700000100.000100", source: "slack" };
  const read = readFor({
    capped: [dm],
    unreadSlices: new Map([["D0ALICE", slice({ unreadCount: 1, threadReplies: [reply], observedNewestTs: reply.ts })]]),
    unreadSliceSocketEventSeqs: new Map([["D0ALICE", 7]]),
    threadCards: [dmThreadCard],
    observedThreadCardIds: new Set([dmThreadCard.id]),
  });
  const out = await emitSlackNotificationRead(read, fakeCtx());
  assert.deepEqual(out.notifications, [dmThreadCard]);
  assert.deepEqual(out.meta.threadOwnershipProofs, [
    { id: "D0ALICE", throughTs: "1700000300.000100", threadTs: "1700000100.000100", socketEventSeq: 7 },
  ]);
});
