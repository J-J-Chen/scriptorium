#!/usr/bin/env node
// Following a thread here also subscribes it in Slack, so Slack keeps a read
// cursor for it and a read on another device can clear the card here. Against
// a mock Slack:
//   - a follow reads the root, then subscribes an unsubscribed thread
//     (form-encoded) and records `added`; a thread Slack already had
//     subscribed is left alone (`existing`) and its unfollow never
//     unsubscribes it;
//   - an add Slack refuses keeps the follow and records `failed`, and only a
//     click sends it again; an add whose answer is lost stays `added`; a
//     rate-limited add records nothing, for the boot sync;
//   - once subscribed, a read on another device clears the card on the tick;
//   - unfollowing an `added` thread unsubscribes it first and retracts its
//     card even though the card still says subscribed; an unfollow Slack
//     can't confirm fails and keeps the follow; a thread the viewer has since
//     replied in stays subscribed;
//   - the records survive a restart, and follows saved without one settle
//     once after boot: the pass never resends a `failed` add, records a
//     thread Slack cannot reach and moves on, and stops at a failure that
//     says nothing about its thread;
//   - with Slack turned off in Settings (2.9b), unfollowing an `added` thread
//     answers 409 integration-disabled, sends nothing and keeps the record;
//   - over a newer version's slack-notifications.json (read-only, 2.2b) a
//     follow holds in memory only and adds nothing in Slack, nor does the
//     boot sync: an add whose record can't be saved would be orphaned.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
  sourceCache,
} from "./notif-probe-lib.mjs";

const TOKEN = "xoxp-follow-subscribe-probe-not-a-secret";
const TEAM_ID = "TFOLLOWPROBE";
const VIEWER_ID = "UFOLLOWSELF";
const SENDER_ID = "UFOLLOWSENDER";
const CHANNEL_ID = "CFOLLOWPROBE";
const GONE_CHANNEL_ID = "CFOLLOWGONE";
const DEADLINE_MS = 5_000;

// Thread roots in CHANNEL_ID.
const ADDED_TS = "1785800000.000100"; // unsubscribed: a follow subscribes it
const EXISTING_TS = "1785800000.000200"; // the viewer already subscribed
const RETRIED_TS = "1785800000.000300"; // its add is refused once, then clicked again
const LEGACY_ADD_TS = "1785800000.000400"; // boot sync: unsubscribed
const LEGACY_EXISTING_TS = "1785800000.000500"; // boot sync: subscribed
const LEGACY_AFTER_GONE_TS = "1785800000.000600"; // boot sync: after an unreachable one
const LEGACY_FLAKY_TS = "1785800000.000700"; // boot sync: its read fails
const LEGACY_UNTOUCHED_TS = "1785800000.000800"; // boot sync: after the stop
const GONE_TS = "1785800000.000900"; // in a channel Slack no longer has
const LOST_TS = "1785800000.001000"; // the add lands, its answer is lost
const REPLIED_TS = "1785800000.001100"; // the viewer replies after following
const REFUSED_TS = "1785800000.001200"; // its add stays refused across a restart
const RATE_LIMITED_TS = "1785800000.001300"; // its add is rate limited, never sent
const NEWER_CLICK_TS = "1785800000.001400"; // followed while the file is a newer version's
const NEWER_BOOT_TS = "1785800000.001500"; // unrecorded in a newer version's file

const upstream = {
  subscribed: { [EXISTING_TS]: true, [LEGACY_EXISTING_TS]: true },
  // The viewer's thread cursor, which Slack only reports while subscribed;
  // unset reads as the root (every reply unread).
  lastRead: {},
  replyUsers: {},
  addError: {},
  repliesError: {},
  // Drop the connection after applying the add (its answer is lost), or
  // before applying the remove (it never happened).
  dropAfterAdd: new Set(),
  dropRemove: new Set(),
  rateLimitAdd: new Set(),
};

async function waitUntil(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`${label} timed out`);
}

async function outcome(promise) {
  try {
    return { value: await promise, error: null };
  } catch (error) {
    return { value: null, error };
  }
}

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => resolve(raw));
    req.on("error", () => resolve(""));
  });
}

const replyOf = (ts) => `${ts.split(".")[0]}.900000`;

async function bootMockSlack() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const raw = req.method === "POST" ? await readBody(req) : "";
    const form = String(req.headers["content-type"] || "").includes("application/x-www-form-urlencoded");
    const params = form ? Object.fromEntries(new URLSearchParams(raw)) : Object.fromEntries(url.searchParams);
    calls.push({ method, form, channel: params.channel || null, ts: params.thread_ts || params.ts || null });

    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (method === "auth.test") {
      sendJson(res, {
        ok: true,
        url: "https://follow-probe.slack.test/",
        team: "Follow Probe",
        team_id: TEAM_ID,
        user: "Follow Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }
    if (method === "users.conversations") {
      sendJson(res, { ok: true, channels: [], response_metadata: { next_cursor: "" } });
      return;
    }
    if (method === "conversations.info") {
      sendJson(res, {
        ok: true,
        channel: { id: params.channel, is_private: true, name: "follow-probe", last_read: "0000000000.000000" },
      });
      return;
    }
    if (method === "conversations.history") {
      sendJson(res, { ok: true, messages: [], has_more: false, response_metadata: { next_cursor: "" } });
      return;
    }
    if (method === "conversations.replies") {
      const ts = params.ts;
      if (params.channel !== CHANNEL_ID) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      if (upstream.repliesError[ts]) {
        sendJson(res, { ok: false, error: upstream.repliesError[ts] });
        return;
      }
      const subscribed = upstream.subscribed[ts] === true;
      sendJson(res, {
        ok: true,
        messages: [
          {
            type: "message",
            user: SENDER_ID,
            ts,
            thread_ts: ts,
            text: "A thread root.",
            reply_count: 1,
            reply_users: upstream.replyUsers[ts] || [SENDER_ID],
            latest_reply: replyOf(ts),
            subscribed,
            ...(subscribed ? { last_read: upstream.lastRead[ts] || ts } : {}),
          },
          { type: "message", user: SENDER_ID, ts: replyOf(ts), thread_ts: ts, text: "A reply." },
        ],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "subscriptions.thread.add" || method === "subscriptions.thread.remove") {
      if (!form) {
        sendJson(res, { ok: false, error: "invalid_form_data" });
        return;
      }
      if (params.channel !== CHANNEL_ID) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      const ts = params.thread_ts;
      const adding = method === "subscriptions.thread.add";
      if (adding && upstream.rateLimitAdd.has(ts)) {
        res.writeHead(429, { "content-type": "application/json; charset=utf-8", "retry-after": "1" });
        res.end(JSON.stringify({ ok: false, error: "ratelimited" }));
        return;
      }
      if (adding && upstream.addError[ts]) {
        sendJson(res, { ok: false, error: upstream.addError[ts] });
        return;
      }
      if (!adding && upstream.dropRemove.has(ts)) {
        req.socket.destroy();
        return;
      }
      upstream.subscribed[ts] = adding;
      if (adding && upstream.dropAfterAdd.has(ts)) {
        req.socket.destroy();
        return;
      }
      sendJson(res, { ok: true });
      return;
    }
    sendJson(res, { ok: false, error: "unknown_method" }, 404);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("mock Slack did not bind");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    writes(method, ts = null) {
      return calls.filter((call) => call.method === method && (ts == null || call.ts === ts));
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const mock = await bootMockSlack();
let harness = null;
let client = null;

async function follow(threadTs, followed, conversationId = CHANNEL_ID) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications/thread`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ conversationId, threadTs, name: "#follow-probe", followed }),
  });
  return { status: response.status, body: await response.json() };
}

async function followedThreads() {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications/threads`);
  return ((await response.json()).threads || []).map((thread) => thread.threadTs);
}

function stateFile() {
  return path.join(harness.stateDir, "slack-notifications.json");
}

function followEntries() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), "utf8")).threadSubscriptions || {};
  } catch {
    return {};
  }
}

const key = (ts) => `${CHANNEL_ID}:${ts}`;
const upstreamOf = (ts) => followEntries()[key(ts)]?.upstream ?? null;
const adds = (ts) => mock.writes("subscriptions.thread.add", ts).length;
const removes = (ts) => mock.writes("subscriptions.thread.remove", ts).length;

// A followed thread's card as the reader builds it, read while subscribed.
function threadCard(threadTs) {
  return {
    id: key(threadTs),
    type: "thread",
    teamId: TEAM_ID,
    viewerId: VIEWER_ID,
    mentionCount: 0,
    subscribed: true,
    followed: true,
    replyCount: 1,
    unreadCount: 1,
    ref: { conversationId: CHANNEL_ID, threadTs, ts: replyOf(threadTs) },
    label: "Thread replies",
    title: "#follow-probe · thread",
    latestTs: replyOf(threadTs),
    createdAt: new Date(Number.parseFloat(threadTs) * 1000).toISOString(),
  };
}

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_NOTIF_SERVER_REFRESH_MS: "600000",
    SLACK_NOTIF_FULL_REFRESH_MS: "600000",
    SLACK_FOLLOW_SYNC_DELAY_MS: "600000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "50",
    SLACK_NOTIF_REVALIDATE_MS: "300",
  });
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  await outcome(
    waitUntil(() => mock.writes("users.conversations").length >= 1, DEADLINE_MS, "initial Slack read"),
  );
  await sleep(80);

  // 1. A follow subscribes an unsubscribed thread, with the form wire shape,
  //    after reading its root.
  const added = await follow(ADDED_TS, true);
  const addCalls = mock.writes("subscriptions.thread.add", ADDED_TS);
  const rootRead = mock.calls.findIndex((call) => call.method === "conversations.replies" && call.ts === ADDED_TS);
  const addIndex = mock.calls.findIndex((call) => call.method === "subscriptions.thread.add");
  check(
    "a follow subscribes an unsubscribed thread in Slack and records it as added",
    added.status === 200 &&
      added.body.slack?.ok === true &&
      added.body.slack?.added === true &&
      addCalls.length === 1 &&
      addCalls[0].form === true &&
      addCalls[0].channel === CHANNEL_ID &&
      rootRead >= 0 &&
      rootRead < addIndex &&
      upstream.subscribed[ADDED_TS] === true &&
      upstreamOf(ADDED_TS) === "added",
    JSON.stringify({ added, addCalls, rootRead, addIndex, upstream: upstreamOf(ADDED_TS) }),
  );

  // 2. A thread Slack already has subscribed is left alone.
  const existing = await follow(EXISTING_TS, true);
  check(
    "a follow of a thread Slack already subscribed sends no write and records it as existing",
    existing.body.slack?.ok === true &&
      existing.body.slack?.added === false &&
      adds(EXISTING_TS) === 0 &&
      upstreamOf(EXISTING_TS) === "existing",
    JSON.stringify({ existing, upstream: upstreamOf(EXISTING_TS) }),
  );

  // 3. A refused add keeps the follow and records failed; following again is
  //    the retry. A re-follow of a recorded thread (a stale tab) sends nothing.
  upstream.addError[RETRIED_TS] = "internal_error";
  const refused = await follow(RETRIED_TS, true);
  check(
    "a refused subscribe keeps the follow, reports the Slack error and records failed",
    refused.status === 200 &&
      refused.body.ok === true &&
      refused.body.slack?.ok === false &&
      refused.body.slack?.code === "internal_error" &&
      refused.body.slack?.outcome === "refused" &&
      (await followedThreads()).includes(RETRIED_TS) &&
      upstreamOf(RETRIED_TS) === "failed" &&
      adds(RETRIED_TS) === 1,
    JSON.stringify({ refused, upstream: upstreamOf(RETRIED_TS) }),
  );
  delete upstream.addError[RETRIED_TS];
  const retried = await follow(RETRIED_TS, true);
  const stale = await follow(RETRIED_TS, true);
  check(
    "following again is the retry, and a re-follow of a recorded thread keeps its record and sends nothing",
    retried.body.slack?.ok === true &&
      retried.body.slack?.added === true &&
      stale.status === 200 &&
      stale.body.slack === undefined &&
      adds(RETRIED_TS) === 2 &&
      upstreamOf(RETRIED_TS) === "added",
    JSON.stringify({ retried, stale, adds: adds(RETRIED_TS), upstream: upstreamOf(RETRIED_TS) }),
  );

  // 4. An add whose answer is lost may have landed: it stays recorded as added.
  upstream.dropAfterAdd.add(LOST_TS);
  const lost = await follow(LOST_TS, true);
  upstream.dropAfterAdd.delete(LOST_TS);
  check(
    "an add whose answer is lost is reported unconfirmed and stays recorded as added",
    lost.status === 200 &&
      lost.body.slack?.ok === false &&
      lost.body.slack?.outcome === "unconfirmed" &&
      upstream.subscribed[LOST_TS] === true &&
      upstreamOf(LOST_TS) === "added",
    JSON.stringify({ lost, upstream: upstreamOf(LOST_TS) }),
  );

  // 5. An unfollow Slack can't confirm fails and keeps the follow; the next
  //    one unsubscribes.
  upstream.dropRemove.add(LOST_TS);
  const blocked = await follow(LOST_TS, false);
  upstream.dropRemove.delete(LOST_TS);
  const blockedKept = (await followedThreads()).includes(LOST_TS);
  const unblocked = await follow(LOST_TS, false);
  check(
    "an unfollow Slack can't confirm fails and keeps the follow; the next one unsubscribes",
    blocked.status === 502 &&
      // The HTTP kit's envelope (4.5b): ok:false, Slack's code, the sentence kept.
      blocked.body.ok === false &&
      typeof blocked.body.code === "string" &&
      typeof blocked.body.error === "string" &&
      blocked.body.error.startsWith(`Couldn't unsubscribe the thread in Slack (${blocked.body.code})`) &&
      blockedKept &&
      unblocked.status === 200 &&
      unblocked.body.slack?.removed === true &&
      upstream.subscribed[LOST_TS] === false &&
      !(await followedThreads()).includes(LOST_TS),
    JSON.stringify({ blocked, blockedKept, unblocked, subscribed: upstream.subscribed[LOST_TS] }),
  );

  // 6. Unfollowing a thread Slack had subscribed before leaves Slack alone.
  const unfollowExisting = await follow(EXISTING_TS, false);
  check(
    "unfollowing a thread Slack had subscribed before never unsubscribes it",
    unfollowExisting.status === 200 &&
      unfollowExisting.body.slack === undefined &&
      removes(EXISTING_TS) === 0 &&
      upstream.subscribed[EXISTING_TS] === true,
    JSON.stringify({ unfollowExisting, subscribed: upstream.subscribed[EXISTING_TS] }),
  );

  // 7. A thread the viewer replied in after following is theirs in Slack now.
  await follow(REPLIED_TS, true);
  upstream.replyUsers[REPLIED_TS] = [SENDER_ID, VIEWER_ID];
  const unfollowReplied = await follow(REPLIED_TS, false);
  check(
    "unfollowing a thread the viewer has since replied in keeps its Slack subscription",
    upstreamOf(REPLIED_TS) === null &&
      unfollowReplied.status === 200 &&
      unfollowReplied.body.slack?.participant === true &&
      removes(REPLIED_TS) === 0 &&
      upstream.subscribed[REPLIED_TS] === true &&
      !(await followedThreads()).includes(REPLIED_TS),
    JSON.stringify({ unfollowReplied, subscribed: upstream.subscribed[REPLIED_TS] }),
  );

  // 8. With the follow subscribed in Slack, a read on another device clears
  //    the card on the revalidation tick. Then unfollowing an added thread
  //    unsubscribes it and retracts its card, whose `subscribed: true` came
  //    from a read taken while it was subscribed.
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [{ widgetId: "slack-follow-probe", criteria: { source: "slack" }, toast: true }],
    focused: false,
  });
  const cardId = key(ADDED_TS);
  const readElsewhereId = key(RETRIED_TS);
  await sourceCache(harness.port, "slack", {
    configured: true,
    workspaceUrl: "https://follow-probe.slack.test/",
    appUrl: `slack://open?team=${TEAM_ID}`,
    notifications: [threadCard(ADDED_TS), threadCard(RETRIED_TS)],
  });
  const state = (id) => client.entities.get(`slack:${id}`)?.state || null;
  const seeded = await outcome(
    waitUntil(
      () => state(cardId) === "unread" && state(readElsewhereId) === "unread",
      DEADLINE_MS,
      "seeded thread cards",
    ),
  );
  await sleep(700);
  const stillUnread = state(readElsewhereId) === "unread";
  upstream.lastRead[RETRIED_TS] = replyOf(RETRIED_TS);
  const readElsewhere = await outcome(
    waitUntil(() => state(readElsewhereId) === "resolved-upstream", DEADLINE_MS, "read-elsewhere thread"),
  );
  check(
    "a followed thread read on another device clears here once Slack has it subscribed",
    seeded.error == null && stillUnread && readElsewhere.error == null && state(cardId) === "unread",
    JSON.stringify({
      seeded: seeded.error?.message || null,
      stillUnread,
      readElsewhere: state(readElsewhereId),
      other: state(cardId),
    }),
  );
  const unfollowAdded = await follow(ADDED_TS, false);
  const retracted = await outcome(
    waitUntil(() => state(cardId) === "dismissed", DEADLINE_MS, "retracted thread card"),
  );
  check(
    "unfollowing an added thread unsubscribes it in Slack and retracts its card",
    seeded.error == null &&
      unfollowAdded.body.slack?.removed === true &&
      unfollowAdded.body.retracted === 1 &&
      retracted.error == null &&
      removes(ADDED_TS) === 1 &&
      mock.writes("subscriptions.thread.remove", ADDED_TS)[0].form === true &&
      upstream.subscribed[ADDED_TS] === false,
    JSON.stringify({
      seeded: seeded.error?.message || null,
      unfollowAdded,
      card: state(cardId),
      subscribed: upstream.subscribed[ADDED_TS],
    }),
  );
  await client.close();
  client = null;

  // 9. Records survive a restart, and follows saved without one (a file from
  //    before this change) settle once after boot. REFUSED stays refused.
  upstream.addError[REFUSED_TS] = "internal_error";
  await follow(REFUSED_TS, true);
  upstream.rateLimitAdd.add(RATE_LIMITED_TS);
  const rateLimited = await follow(RATE_LIMITED_TS, true);
  upstream.rateLimitAdd.delete(RATE_LIMITED_TS);
  const rateLimitedEntry = followEntries()[key(RATE_LIMITED_TS)];
  check(
    "a rate-limited add keeps the follow but takes back its added record, for the boot sync",
    rateLimited.status === 200 &&
      rateLimited.body.slack?.ok === false &&
      rateLimited.body.slack?.outcome === "unsent" &&
      rateLimitedEntry != null &&
      rateLimitedEntry.upstream === undefined,
    JSON.stringify({ rateLimited, entry: rateLimitedEntry }),
  );
  await harness.stop();
  const file = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  const legacy = [
    [CHANNEL_ID, LEGACY_ADD_TS],
    [CHANNEL_ID, LEGACY_EXISTING_TS],
    [GONE_CHANNEL_ID, GONE_TS],
    [CHANNEL_ID, LEGACY_AFTER_GONE_TS],
    [CHANNEL_ID, LEGACY_FLAKY_TS],
    [CHANNEL_ID, LEGACY_UNTOUCHED_TS],
  ];
  for (const [channel, threadTs] of legacy) {
    file.threadSubscriptions[`${channel}:${threadTs}`] = { channel, threadTs, name: "#follow-probe" };
  }
  fs.writeFileSync(stateFile(), JSON.stringify(file));
  upstream.repliesError[LEGACY_FLAKY_TS] = "internal_error";
  const addsBefore = mock.writes("subscriptions.thread.add").length;
  await harness.start({ SLACK_API_TOKEN: TOKEN, SLACK_FOLLOW_SYNC_DELAY_MS: "200" });
  const syncLine = await outcome(
    waitUntil(
      () => harness.logs().split("\n").find((line) => line.includes("[slack-follow] boot sync of")),
      DEADLINE_MS,
      "boot sync line",
    ),
  );
  const entries = followEntries();
  const goneKey = `${GONE_CHANNEL_ID}:${GONE_TS}`;
  const newAdds = mock.writes("subscriptions.thread.add").slice(addsBefore).map((call) => call.ts);
  check(
    "recorded follows survive a restart and the boot sync never resends a refused add",
    entries[key(RETRIED_TS)]?.upstream === "added" &&
      entries[key(REFUSED_TS)]?.upstream === "failed" &&
      !newAdds.includes(REFUSED_TS) &&
      !newAdds.includes(RETRIED_TS),
    JSON.stringify({ retried: entries[key(RETRIED_TS)], refused: entries[key(REFUSED_TS)], newAdds }),
  );
  check(
    "the boot sync subscribes older follows, records each, and moves past a thread Slack cannot reach",
    syncLine.error == null &&
      entries[key(LEGACY_ADD_TS)]?.upstream === "added" &&
      entries[key(LEGACY_EXISTING_TS)]?.upstream === "existing" &&
      entries[goneKey]?.upstream === "failed" &&
      entries[key(LEGACY_AFTER_GONE_TS)]?.upstream === "added" &&
      entries[key(RATE_LIMITED_TS)]?.upstream === "added" &&
      JSON.stringify(newAdds) === JSON.stringify([RATE_LIMITED_TS, LEGACY_ADD_TS, LEGACY_AFTER_GONE_TS]),
    JSON.stringify({ line: syncLine.value || syncLine.error?.message, entries, newAdds }),
  );
  check(
    "the boot sync stops at a failure that says nothing about its thread and leaves the rest for the next boot",
    entries[key(LEGACY_FLAKY_TS)] != null &&
      entries[key(LEGACY_FLAKY_TS)].upstream === undefined &&
      entries[key(LEGACY_UNTOUCHED_TS)]?.upstream === undefined &&
      !newAdds.includes(LEGACY_UNTOUCHED_TS) &&
      /boot sync of 7 older follow\(s\): subscribed 3, already subscribed 1, failed 1; stopped at a failed read \(internal_error\)/.test(
        syncLine.value || "",
      ),
    JSON.stringify({ line: syncLine.value || null, flaky: entries[key(LEGACY_FLAKY_TS)], untouched: entries[key(LEGACY_UNTOUCHED_TS)] }),
  );

  // Slack turned off in Settings (2.9b): an unfollow that must unsubscribe in
  // Slack is the gated upstream writes' 409, not a 502 whose "Try again"
  // cannot succeed; nothing is sent and the follow keeps its record.
  const settingsPatch = (enabled) => fetch(`http://127.0.0.1:${harness.port}/api/settings`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ "integrations.slack.enabled": enabled }),
  });
  const off = await settingsPatch(false);
  const removesBefore = removes(RETRIED_TS);
  const offUnfollow = await follow(RETRIED_TS, false);
  check(
    "with Slack turned off, unfollowing a thread this follow subscribed answers 409 integration-disabled and sends nothing",
    off.status === 200 && offUnfollow.status === 409 && offUnfollow.body?.code === "integration-disabled" &&
      offUnfollow.body.disabled === true && removes(RETRIED_TS) === removesBefore &&
      followEntries()[key(RETRIED_TS)]?.upstream === "added",
    JSON.stringify({ patch: off.status, unfollow: offUnfollow, entry: followEntries()[key(RETRIED_TS)] }),
  );
  await settingsPatch(true);

  // 10. A newer version's slack-notifications.json is served read-only, never
  //     written: a follow stays session-only like every other change under
  //     the newer card, so neither a click nor the boot sync adds a Slack
  //     subscription whose `upstream` record could not be saved.
  await harness.stop();
  const newerFile = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
  newerFile.version = 7;
  newerFile.threadSubscriptions[key(NEWER_BOOT_TS)] = { channel: CHANNEL_ID, threadTs: NEWER_BOOT_TS, name: "#follow-probe" };
  const newerText = JSON.stringify(newerFile);
  fs.writeFileSync(stateFile(), newerText);
  // Every unrecorded follow is now one the boot sync would add.
  delete upstream.repliesError[LEGACY_FLAKY_TS];
  const newerAddsBefore = mock.writes("subscriptions.thread.add").length;
  await harness.start({ SLACK_API_TOKEN: TOKEN, SLACK_FOLLOW_SYNC_DELAY_MS: "200" });
  const newerFollow = await follow(NEWER_CLICK_TS, true);
  const newerFollowed = await followedThreads();
  // Past the boot sync's delay, with room for its reads and adds.
  await sleep(1_500);
  const newerAdds = mock.writes("subscriptions.thread.add").slice(newerAddsBefore).map((call) => call.ts);
  check(
    "over a newer slack-notifications.json a follow holds in memory and adds nothing in Slack, nor does the boot sync; the file is untouched",
    newerFollow.status === 200 &&
      newerFollow.body.ok === true &&
      newerFollow.body.slack === undefined &&
      newerFollowed.includes(NEWER_CLICK_TS) &&
      newerFollowed.includes(NEWER_BOOT_TS) &&
      newerAdds.length === 0 &&
      [NEWER_CLICK_TS, NEWER_BOOT_TS, LEGACY_FLAKY_TS, LEGACY_UNTOUCHED_TS].every((ts) => upstream.subscribed[ts] === undefined) &&
      fs.readFileSync(stateFile(), "utf8") === newerText,
    JSON.stringify({ newerFollow, newerFollowed, newerAdds }),
  );
} finally {
  if (client) {
    try {
      await client.close();
    } catch {
      // Harness shutdown remains the connection backstop.
    }
  }
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-notif-slack-follow-subscribe");
