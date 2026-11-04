// The notification read's discover phase (phase 4 increment 4.22b):
// auth.test, the conversation list, one conversations.info per scanned
// conversation and the enrich selection, over a fake reader ctx.
import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverSlackNotificationRead } from "../../../plugins/slack/server/slack-notifications.js";
import { IDENTITY, ME, TEAM, fakeCtx } from "./read-fixture.mjs";

const AUTH_OK = () => ({ ok: true, team_id: TEAM, user_id: ME, url: "https://acme.example.slack.com/" });

// conversations.info answers by channel id.
const infoFrom = (byId) => ({ channel }) => (byId[channel] ? { ok: true, channel: byId[channel] } : { ok: false, error: "channel_not_found" });

test("no token: configured false, nothing read", async () => {
  const ctx = fakeCtx();
  const out = await discoverSlackNotificationRead({ token: "" }, {}, ctx);
  assert.deepEqual(out.result, {
    configured: false,
    notifications: [],
    meta: { partialFailures: [], recoverable: false },
  });
  assert.deepEqual(ctx.calls, []);
});

test("auth.test failures end the read with the failure's meta", async () => {
  const thrown = fakeCtx({ api: { "auth.test": () => { throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }); } } });
  const offline = await discoverSlackNotificationRead(IDENTITY, {}, thrown);
  assert.equal(offline.result.error, "socket hang up");
  assert.equal(offline.result.meta.recoverable, true);
  assert.deepEqual(offline.result.meta.partialFailures, []);

  const refused = fakeCtx({ api: { "auth.test": () => ({ ok: false, error: "invalid_auth" }) } });
  const denied = await discoverSlackNotificationRead(IDENTITY, {}, refused);
  assert.equal(denied.result.error, "Slack said invalid_auth");
  assert.equal(denied.result.meta.recoverable, false);
  assert.equal(denied.result.configured, true);
  assert.ok(!refused.calls.some(([kind]) => kind === "owner"));
});

test("a Connect during auth.test: an empty recoverable result, no identity-scoped cache touched", async () => {
  const ctx = fakeCtx({ api: { "auth.test": AUTH_OK }, slackNotificationIdentityIsCurrent: () => false });
  const out = await discoverSlackNotificationRead(IDENTITY, {}, ctx);
  assert.deepEqual(out.result, { configured: true, notifications: [], meta: { partialFailures: [], recoverable: true } });
  assert.deepEqual(ctx.calls.map(([kind]) => kind), ["api"]);
});

test("a broad read: membership recorded, unread candidates kept, muted channels last", async () => {
  const list = [{ id: "C0GENERAL" }, { id: "C0QUIET" }, { id: "D0ALICE", is_im: true }, { id: "D0BOB", is_im: true }, { id: "bad id" }];
  list.complete = true;
  const ctx = fakeCtx({
    api: {
      "auth.test": AUTH_OK,
      "conversations.info": infoFrom({
        C0GENERAL: { id: "C0GENERAL", last_read: "1700000000.000100" },
        C0QUIET: { id: "C0QUIET", last_read: "1700000000.000100" },
        // Unread: a display count.
        D0ALICE: { id: "D0ALICE", is_im: true, unread_count_display: 2, latest: { ts: "1700000300.000100" }, last_read: "1700000000.000100" },
        // Read: latest at the cursor.
        D0BOB: { id: "D0BOB", is_im: true, unread_count_display: 0, latest: { ts: "1700000000.000100" }, last_read: "1700000000.000100" },
      }),
    },
    slackListConversations: async () => list,
    slackChannelNotifyLevel: (id) => (id === "C0QUIET" ? "muted" : "all"),
    // Fresher than D0ALICE's latest: only the sort can put the muted one last.
    knownSlackConversationActivity: (id) => ({ C0GENERAL: "1700000400.000100", C0QUIET: "1700000350.000100" })[id] ?? null,
  });
  const { read, result } = await discoverSlackNotificationRead(IDENTITY, { priority: "interactive" }, ctx);
  assert.equal(result, undefined);
  assert.equal(read.teamId, TEAM);
  assert.equal(read.myId, ME);
  assert.equal(read.base.workspaceUrl, "https://acme.example.slack.com/");
  assert.deepEqual(ctx.slackNotif.members, { identityKey: `${TEAM}:${ME}`, ids: new Set(["C0GENERAL", "C0QUIET", "D0ALICE", "D0BOB"]) });
  // The identity-scoped caches are bound before any conversation is read.
  assert.deepEqual(ctx.calls.slice(1, 4), [["owner", TEAM, ME], ["activity-identity", TEAM, ME], ["names", `${TEAM}:${ME}`]]);
  assert.ok(ctx.calls.filter(([kind]) => kind === "api").every(([, , , priority]) => priority === "interactive"));
  // The read DM is no candidate; the muted channel sorts last; the rest by recency.
  assert.deepEqual(read.capped.map((item) => item.info.id), ["C0GENERAL", "D0ALICE", "C0QUIET"]);
  // A failed info read is a partial failure, not the end of the read.
  assert.deepEqual(read.partialFailures.map((f) => [f.stage, f.code]), [["conversations.info", "channel_not_found"]]);
  assert.equal(read.probed.length, 5);
});

test("a targeted read: no list call, and a direct target Slack shows read is proved and completed", async () => {
  const ctx = fakeCtx({
    api: {
      "auth.test": AUTH_OK,
      "conversations.info": infoFrom({
        D0ALICE: { id: "D0ALICE", is_im: true, unread_count_display: 0, latest: { ts: "1700000100.000100" }, last_read: "1700000100.000100" },
      }),
    },
  });
  const targets = [{ conversationId: "D0ALICE", includeConversation: true, activityTs: "1700000100.000100" }];
  const { read } = await discoverSlackNotificationRead(IDENTITY, { targets, limited: true }, ctx);
  assert.equal(read.targeted, true);
  assert.equal(read.limited, true);
  assert.equal(ctx.slackNotif.members, null);
  assert.deepEqual(read.capped, []);
  assert.deepEqual([...read.provedTargetKeys], ["D0ALICE:conversation"]);
  assert.deepEqual([...read.completedTargetKeys], ["D0ALICE:conversation"]);
});

test("a list failure ends the read naming the team and viewer", async () => {
  const ctx = fakeCtx({
    api: { "auth.test": AUTH_OK },
    slackListConversations: async () => {
      throw Object.assign(new Error("ratelimited"), { slackError: "ratelimited", retryAfterMs: 3000 });
    },
  });
  const { result } = await discoverSlackNotificationRead(IDENTITY, {}, ctx);
  assert.equal(result.error, "Slack said ratelimited");
  assert.equal(result.meta.teamId, TEAM);
  assert.equal(result.meta.viewerId, ME);
  assert.equal(result.meta.retryAfterMs, 3000);
  assert.equal(result.workspaceUrl, "https://acme.example.slack.com/");
});

test("activity a ready socket never delivered is noted as missed, and always registered", async () => {
  const ctx = fakeCtx({
    api: { "auth.test": AUTH_OK },
    slackListConversations: async () => [],
    currentSlackSocketObservation: () => ({ ready: true, replaying: false, readyAt: 1_700_000_000_000, generation: 9 }),
  });
  const { read } = await discoverSlackNotificationRead(IDENTITY, {}, ctx);
  read.observeConversationActivity("C0GENERAL", "1700000005.000100");
  read.observeConversationActivity("C0GENERAL", "not-a-ts");
  assert.equal(read.missedRealtimeActivity, true);
  assert.deepEqual(read.missedRealtimeActivities, [{ conversationId: "C0GENERAL", activityTs: "1700000005.000100" }]);
  assert.deepEqual(ctx.calls.filter(([kind]) => kind === "activity"), [["activity", "C0GENERAL", "1700000005.000100"]]);
});

test("only a complete broad list records membership", async () => {
  // A truncated users.conversations page (no `complete`) omits real members.
  const ctx = fakeCtx({
    api: { "auth.test": AUTH_OK, "conversations.info": infoFrom({}) },
    slackListConversations: async () => [{ id: "C0GENERAL" }],
  });
  await discoverSlackNotificationRead(IDENTITY, {}, ctx);
  assert.equal(ctx.slackNotif.members, null);
});

test("a direct target whose cursor is behind the targeted activity is not proved", async () => {
  const ctx = fakeCtx({
    api: {
      "auth.test": AUTH_OK,
      "conversations.info": infoFrom({
        D0ALICE: { id: "D0ALICE", is_im: true, unread_count_display: 0, latest: { ts: "1700000050.000100" }, last_read: "1700000050.000100" },
      }),
    },
  });
  const targets = [{ conversationId: "D0ALICE", includeConversation: true, activityTs: "1700000100.000100" }];
  const { read } = await discoverSlackNotificationRead(IDENTITY, { targets }, ctx);
  assert.deepEqual([...read.provedTargetKeys], []);
  assert.deepEqual([...read.completedTargetKeys], []);
});

test("a targeted read enriches a DM only for its exact targeted thread reply", async () => {
  const dm = { id: "D0ALICE", is_im: true, unread_count_display: 1, latest: { ts: "1700000300.000100", thread_ts: "1700000100.000100" }, last_read: "1700000000.000100" };
  const run = async (activityTs) => {
    const ctx = fakeCtx({ api: { "auth.test": AUTH_OK, "conversations.info": infoFrom({ D0ALICE: dm }) } });
    const targets = [{ conversationId: "D0ALICE", threadTs: "1700000100.000100", activityTs }];
    const { read } = await discoverSlackNotificationRead(IDENTITY, { targets }, ctx);
    return read.capped.map((item) => item.info.id);
  };
  assert.deepEqual(await run("1700000300.000100"), ["D0ALICE"]);
  assert.deepEqual(await run("1700000200.000100"), []);
});

test("activity the socket is not accountable for is registered but never counted missed", async () => {
  const ready = { ready: true, replaying: false, readyAt: 1_700_000_000_000, generation: 9 };
  const cases = [
    ["replaying its backlog", { ...ready, replaying: true }, () => false, "1700000005.000100"],
    ["not ready", { ...ready, ready: false }, () => false, "1700000005.000100"],
    ["before the ready window", ready, () => false, "1699999990.000100"],
    ["covered by a delivered event", ready, () => true, "1700000005.000100"],
  ];
  for (const [label, observation, covers, ts] of cases) {
    const ctx = fakeCtx({
      api: { "auth.test": AUTH_OK },
      slackListConversations: async () => [],
      currentSlackSocketObservation: () => observation,
      slackSocketObservationCoversActivity: covers,
    });
    const { read } = await discoverSlackNotificationRead(IDENTITY, {}, ctx);
    read.observeConversationActivity("C0GENERAL", ts);
    assert.equal(read.missedRealtimeActivity, false, label);
    assert.deepEqual(ctx.calls.filter(([kind]) => kind === "activity"), [["activity", "C0GENERAL", ts]], label);
  }
});
