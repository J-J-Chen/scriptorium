// The notification read's enrich phase (phase 4 increment 4.22b): one unread
// slice per capped conversation, its socket fence sampled first, and the
// recent-root page for a DM whose slice can omit its thread root.
import assert from "node:assert/strict";
import { test } from "node:test";
import { enrichSlackNotificationRead } from "../../../plugins/slack/server/slack-notifications.js";
import { ME, discoveredRead, fakeCtx, probedItem, slice } from "./read-fixture.mjs";

const channel = probedItem({ id: "C0GENERAL" }, { lastRead: "1700000000.000100" });
// A DM with unread activity whose info.latest names no parent.
const dm = probedItem(
  { id: "D0ALICE", is_im: true, latest: { ts: "1700000300.000100" } },
  { lastRead: "1700000000.000100", display: 1 },
);

test("one slice per capped conversation, each fenced by the socket generation sampled before it", async () => {
  const ctx = fakeCtx({ slices: { C0GENERAL: slice({ unreadCount: 2 }) } });
  const read = discoveredRead({ capped: [channel] });
  await enrichSlackNotificationRead(read, ctx);
  assert.deepEqual(read.unreadSlices.get("C0GENERAL").unreadCount, 2);
  assert.equal(read.unreadSliceSocketEventSeqs.get("C0GENERAL"), "gen:C0GENERAL");
  assert.deepEqual(ctx.calls.slice(0, 2), [["generation", "C0GENERAL"], ["slice", "C0GENERAL", "1700000000.000100", ME]]);
});

test("a slice's read failure is a partial failure of the read", async () => {
  const failure = { stage: "conversations.history", code: "ratelimited", recoverable: true };
  const ctx = fakeCtx({ slices: { C0GENERAL: slice({ readFailure: failure }) } });
  const read = discoveredRead({ capped: [channel] });
  await enrichSlackNotificationRead(read, ctx);
  assert.deepEqual(read.partialFailures, [failure]);
});

test("a DM whose complete, empty slice omits the root reads one recent page and merges its roots", async () => {
  const known = { threadTs: "1690000000.000100", latestReplyTs: "1690000001.000100", participantHint: "old" };
  const ctx = fakeCtx({
    slices: { D0ALICE: slice({ threadRoots: [known] }) },
    api: {
      "conversations.history": ({ channel: id, limit }) => {
        assert.deepEqual([id, limit], ["D0ALICE", 50]);
        return {
          ok: true,
          messages: [
            { ts: "1690000000.000100", latest_reply: "1690000002.000100" },
            { ts: "1699999999.000100", latest_reply: "1700000300.000100" },
            { ts: "1700000200.000100" },
          ],
        };
      },
    },
  });
  const read = discoveredRead({ capped: [dm] });
  await enrichSlackNotificationRead(read, ctx);
  // One root per thread; the page's copy replaces the slice's.
  assert.deepEqual(read.unreadSlices.get("D0ALICE").threadRoots, [
    { threadTs: "1690000000.000100", latestReplyTs: "1690000002.000100", participantHint: "root" },
    { threadTs: "1699999999.000100", latestReplyTs: "1700000300.000100", participantHint: "root" },
  ]);
});

test("no recovery page when the slice already holds the root, or the burst has no room", async () => {
  const holding = fakeCtx({
    slices: { D0ALICE: slice({ threadRoots: [{ threadTs: "1699999999.000100", latestReplyTs: "1700000300.000100" }] }) },
  });
  await enrichSlackNotificationRead(discoveredRead({ capped: [dm] }), holding);
  assert.ok(!holding.calls.some(([kind, method]) => kind === "api" && method === "conversations.history"));

  // 25 enrich rows plus 5 recovery reads fill the 30-call burst.
  const full = Array.from({ length: 30 }, (_, i) => probedItem(
    { id: `D0FULL${i}`, is_im: true, latest: { ts: "1700000300.000100" } },
    { lastRead: "1700000000.000100", display: 1 },
  ));
  const crowded = fakeCtx();
  await enrichSlackNotificationRead(discoveredRead({ capped: full }), crowded);
  assert.ok(!crowded.calls.some(([kind, method]) => kind === "api" && method === "conversations.history"));
  assert.equal(crowded.calls.filter(([kind]) => kind === "slice").length, 30);
});

test("a failed recovery page is a partial failure and leaves the slice as read", async () => {
  const ctx = fakeCtx({ api: { "conversations.history": () => ({ ok: false, error: "missing_scope" }) } });
  const read = discoveredRead({ capped: [dm] });
  await enrichSlackNotificationRead(read, ctx);
  assert.deepEqual(read.partialFailures.map((f) => [f.stage, f.code, f.recoverable]), [["conversations.history.direct-root", "missing_scope", false]]);
  assert.deepEqual(read.unreadSlices.get("D0ALICE").threadRoots, []);
});

test("only a DM's complete, empty, readable slice with no parent named starts a recovery page", async () => {
  const dmWith = (info = {}) => probedItem(
    { id: "D0ALICE", is_im: true, latest: { ts: "1700000300.000100" }, ...info },
    { lastRead: "1700000000.000100", display: 1 },
  );
  const cases = [
    ["a channel", probedItem({ id: "C0GENERAL", latest: { ts: "1700000300.000100" } }, { display: 1 }), slice()],
    ["a truncated slice", dmWith(), slice({ truncated: true })],
    ["a slice with unread top-level messages", dmWith(), slice({ unreadCount: 1 })],
    ["a slice that failed", dmWith(), slice({ readFailure: { stage: "conversations.history", code: "fatal_error", recoverable: true } })],
    ["info naming the parent", dmWith({ latest: { ts: "1700000300.000100", thread_ts: "1700000100.000100" } }), slice()],
  ];
  for (const [label, item, itemSlice] of cases) {
    const ctx = fakeCtx({ slices: { [item.info.id]: itemSlice } });
    await enrichSlackNotificationRead(discoveredRead({ capped: [item] }), ctx);
    assert.ok(!ctx.calls.some(([kind, method]) => kind === "api" && method === "conversations.history"), label);
  }
});
