#!/usr/bin/env node
// Definitive Slack absence is positive proof, unlike a transient API failure.
// Seed cached channel/thread cards that became terminally inaccessible, plus a
// channel card whose message was deleted while its last_read cursor stayed
// behind. Targeted proof must resolve all three while retaining a control card
// backed by real unread history, with no recovery retry loop for conditions
// Slack says can no longer recover.

import http from "node:http";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
  sourceCache,
} from "./notif-probe-lib.mjs";

const TOKEN = "xoxp-terminal-absence-probe-not-a-secret";
const TEAM_ID = "TABSENCEPROBE";
const VIEWER_ID = "UABSENCESELF";
const CHANNEL_ID = "CABSENTCHANNEL";
const THREAD_CHANNEL_ID = "CABSENTTHREAD";
const DELETED_CHANNEL_ID = "CDELETEDMESSAGE";
const LIVE_CHANNEL_ID = "CLIVEUNREAD";
const THREAD_TS = "1785792000.000100";
const THREAD_ID = `${THREAD_CHANNEL_ID}:${THREAD_TS}`;
const CHANNEL_LATEST_TS = "1785792001.000200";
const THREAD_LATEST_TS = "1785792002.000300";
const CHANNEL_LAST_READ_TS = "1785792003.000400";
const DELETED_LATEST_TS = "1785792004.000500";
const LIVE_LATEST_TS = "1785792005.000600";
const DEADLINE_MS = 5_000;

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

async function bootMockSlack() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const channel = url.searchParams.get("channel");
    calls.push({ at: Date.now(), method, channel });

    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (method === "auth.test") {
      sendJson(res, {
        ok: true,
        url: "https://absence-probe.slack.test/",
        team: "Absence Probe",
        team_id: TEAM_ID,
        user: "Absence Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }
    if (method === "users.conversations") {
      // The bounded discovery read is allowed to omit old cache entries. The
      // targeted revalidation below is the only removal authority.
      sendJson(res, {
        ok: true,
        channels: [],
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "conversations.info" && channel === CHANNEL_ID) {
      sendJson(res, { ok: false, error: "channel_not_found" });
      return;
    }
    if (method === "conversations.replies" && channel === THREAD_CHANNEL_ID) {
      sendJson(res, { ok: false, error: "thread_not_found" });
      return;
    }
    if (
      method === "conversations.info" &&
      (channel === DELETED_CHANNEL_ID || channel === LIVE_CHANNEL_ID)
    ) {
      sendJson(res, {
        ok: true,
        channel: {
          id: channel,
          is_im: false,
          is_private: true,
          name: channel === DELETED_CHANNEL_ID ? "deleted-message" : "live-unread",
          last_read: CHANNEL_LAST_READ_TS,
        },
      });
      return;
    }
    if (method === "conversations.history" && channel === DELETED_CHANNEL_ID) {
      // Slack does not advance last_read when an unread channel message is
      // deleted. The successful, complete empty slice is the only positive
      // proof that the cached card's newer timestamp no longer exists.
      sendJson(res, {
        ok: true,
        messages: [],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "conversations.history" && channel === LIVE_CHANNEL_ID) {
      sendJson(res, {
        ok: true,
        messages: [
          {
            type: "message",
            user: "UABSENCESENDER",
            ts: LIVE_LATEST_TS,
            text: "This unread channel message still exists.",
          },
        ],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    sendJson(res, { ok: false, error: "unknown_method" }, 404);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock Slack did not bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    count(method) {
      return calls.filter((call) => call.method === method).length;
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

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_NOTIF_CACHE_TTL_MS: "1",
    SLACK_NOTIF_RETRY_BASE_MS: "100",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
  });
  await harness.restart({ SLACK_API_TOKEN: TOKEN });

  // Let the startup read establish the owner before test-seeding source-shaped
  // cards. Otherwise the first authenticated owner adoption would correctly
  // forget unowned test data as a namespace transition.
  await outcome(
    waitUntil(
      () => mock.count("users.conversations") >= 1,
      DEADLINE_MS,
      "initial Slack identity read",
    ),
  );
  await sleep(80);

  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-terminal-absence-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });

  await sourceCache(harness.port, "slack", {
    configured: true,
    workspaceUrl: "https://absence-probe.slack.test/",
    appUrl: `slack://open?team=${TEAM_ID}`,
    notifications: [
      {
        id: CHANNEL_ID,
        type: "channel",
        teamId: TEAM_ID,
        viewerId: VIEWER_ID,
        direct: false,
        level: "all",
        mode: "all",
        title: "#missing-channel",
        label: "Channel message",
        unreadCount: 1,
        mentionCount: 0,
        broadcastCount: 0,
        latestTs: CHANNEL_LATEST_TS,
        createdAt: new Date(Number.parseFloat(CHANNEL_LATEST_TS) * 1000).toISOString(),
      },
      {
        id: THREAD_ID,
        type: "thread",
        teamId: TEAM_ID,
        viewerId: VIEWER_ID,
        direct: true,
        title: "Missing thread",
        label: "Thread reply",
        ref: {
          conversationId: THREAD_CHANNEL_ID,
          threadTs: THREAD_TS,
          ts: THREAD_LATEST_TS,
        },
        latestTs: THREAD_LATEST_TS,
        createdAt: new Date(Number.parseFloat(THREAD_LATEST_TS) * 1000).toISOString(),
      },
      {
        id: DELETED_CHANNEL_ID,
        type: "group",
        teamId: TEAM_ID,
        viewerId: VIEWER_ID,
        direct: false,
        level: "all",
        mode: "all",
        title: "#deleted-message",
        label: "Channel message",
        unreadCount: 1,
        mentionCount: 0,
        broadcastCount: 0,
        latestTs: DELETED_LATEST_TS,
        createdAt: new Date(Number.parseFloat(DELETED_LATEST_TS) * 1000).toISOString(),
      },
      {
        id: LIVE_CHANNEL_ID,
        type: "group",
        teamId: TEAM_ID,
        viewerId: VIEWER_ID,
        direct: false,
        level: "all",
        mode: "all",
        title: "#live-unread",
        label: "Channel message",
        unreadCount: 1,
        mentionCount: 0,
        broadcastCount: 0,
        latestTs: LIVE_LATEST_TS,
        createdAt: new Date(Number.parseFloat(LIVE_LATEST_TS) * 1000).toISOString(),
      },
    ],
  });
  const seeded = await outcome(
    waitUntil(
      () =>
        client.entities.get(`slack:${CHANNEL_ID}`)?.state === "unread" &&
        client.entities.get(`slack:${THREAD_ID}`)?.state === "unread" &&
        client.entities.get(`slack:${DELETED_CHANNEL_ID}`)?.state === "unread" &&
        client.entities.get(`slack:${LIVE_CHANNEL_ID}`)?.state === "unread",
      DEADLINE_MS,
      "seeded terminal-absence cards",
    ),
  );
  check(
    "absence probe starts with terminal, deleted-message, and live control cards",
    seeded.error == null,
    seeded.error?.message || "",
  );

  const listCallsBeforeProof = mock.count("users.conversations");
  // An ordinary widget GET now joins the small healthy rotation. Drive the
  // five-minute broad reconstruction explicitly through the isolated test seam
  // so this probe still exercises its authoritative retained-card proof pass.
  const forcedProof = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const proofRead = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const resolved = await outcome(
    waitUntil(
      () =>
        client.entities.get(`slack:${CHANNEL_ID}`)?.state === "resolved-upstream" &&
        client.entities.get(`slack:${THREAD_ID}`)?.state === "resolved-upstream" &&
        client.entities.get(`slack:${DELETED_CHANNEL_ID}`)?.state === "resolved-upstream",
      DEADLINE_MS,
      "terminal absence resolution",
    ),
  );
  check(
    "terminal absence and a deleted channel message positively resolve cached cards",
    forcedProof.ok === true &&
      resolved.error == null &&
      proofRead.notifications?.length === 1 &&
      proofRead.notifications?.[0]?.id === LIVE_CHANNEL_ID &&
      mock.calls.some(
        (call) => call.method === "conversations.info" && call.channel === CHANNEL_ID,
      ) &&
      mock.calls.some(
        (call) =>
          call.method === "conversations.replies" && call.channel === THREAD_CHANNEL_ID,
      ) &&
      mock.calls.some(
        (call) =>
          call.method === "conversations.history" && call.channel === DELETED_CHANNEL_ID,
      ) &&
      mock.calls.some(
        (call) => call.method === "conversations.history" && call.channel === LIVE_CHANNEL_ID,
      ) &&
      client.entities.get(`slack:${LIVE_CHANNEL_ID}`)?.state === "unread",
    JSON.stringify({
      error: resolved.error?.message || null,
      legacyCount: proofRead.notifications?.length || 0,
      channelState: client.entities.get(`slack:${CHANNEL_ID}`)?.state || null,
      threadState: client.entities.get(`slack:${THREAD_ID}`)?.state || null,
      deletedState: client.entities.get(`slack:${DELETED_CHANNEL_ID}`)?.state || null,
      liveState: client.entities.get(`slack:${LIVE_CHANNEL_ID}`)?.state || null,
    }),
  );

  // A terminal absence is a successful proof, not recoverable degradation. If
  // it were accidentally fed into the retry controller, the 100ms test backoff
  // would produce another users.conversations call during this 350ms window.
  await sleep(350);
  check(
    "terminal absence does not schedule a perpetual recovery sweep",
    mock.count("users.conversations") === listCallsBeforeProof + 1,
    `calls=${listCallsBeforeProof}->${mock.count("users.conversations")}`,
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

finish("probe-notif-slack-terminal-absence");
