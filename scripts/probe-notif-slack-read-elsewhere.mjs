#!/usr/bin/env node
// A Slack message read on another device clears here on the server's own
// clock. Slack pushes no event for a read cursor, so the recovery tick re-asks
// Slack about the cards it is showing (revalidateSlackCacheOnTick). With no
// browser GET and no broad read, a DM and a channel card whose cursors moved
// upstream must resolve as read-upstream while an unread control card stays;
// the Slack widget stream hears about it. A check that keeps failing stays
// fail-open, logs once, and never arms the broad recovery read. A full read
// that is not perfectly clean logs which cards it left unchecked and why.

import http from "node:http";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
  sourceCache,
} from "./notif-probe-lib.mjs";

const TOKEN = "xoxp-read-elsewhere-probe-not-a-secret";
const TEAM_ID = "TREADPROBE";
const VIEWER_ID = "UREADSELF";
const SENDER_ID = "UREADSENDER";
const DM_ID = "DREADELSEWHERE";
const CHANNEL_ID = "CREADELSEWHERE";
const CONTROL_ID = "CSTILLUNREAD";
const BROKEN_ID = "CBROKENINFO";
const BEFORE_TS = "1785793000.000100";
const DM_LATEST_TS = "1785793001.000200";
const CHANNEL_LATEST_TS = "1785793002.000300";
const CONTROL_LATEST_TS = "1785793003.000400";
const REVALIDATE_MS = 300;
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

// The upstream state the probe moves: each conversation's read cursor, and an
// info failure switch per conversation.
const upstream = {
  lastRead: {
    [DM_ID]: BEFORE_TS,
    [CHANNEL_ID]: BEFORE_TS,
    [CONTROL_ID]: BEFORE_TS,
  },
  latest: {
    [DM_ID]: DM_LATEST_TS,
    [CHANNEL_ID]: CHANNEL_LATEST_TS,
    [CONTROL_ID]: CONTROL_LATEST_TS,
  },
  infoError: { [BROKEN_ID]: "internal_error" },
  listed: [],
};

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
        url: "https://read-probe.slack.test/",
        team: "Read Probe",
        team_id: TEAM_ID,
        user: "Read Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }
    if (method === "users.conversations") {
      sendJson(res, {
        ok: true,
        channels: upstream.listed.map((id) => ({ id, is_private: true, name: id.toLowerCase() })),
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "conversations.info") {
      if (upstream.infoError[channel]) {
        sendJson(res, { ok: false, error: upstream.infoError[channel] });
        return;
      }
      const lastRead = upstream.lastRead[channel];
      const latest = upstream.latest[channel];
      if (channel === DM_ID) {
        sendJson(res, {
          ok: true,
          channel: {
            id: channel,
            is_im: true,
            user: SENDER_ID,
            last_read: lastRead,
            latest: { ts: latest, user: SENDER_ID },
            unread_count_display: lastRead < latest ? 1 : 0,
          },
        });
        return;
      }
      sendJson(res, {
        ok: true,
        channel: { id: channel, is_private: true, name: channel.toLowerCase(), last_read: lastRead },
      });
      return;
    }
    if (method === "conversations.history") {
      const oldest = Number.parseFloat(url.searchParams.get("oldest") || "0");
      const latest = upstream.latest[channel];
      const messages =
        latest && Number.parseFloat(latest) > oldest
          ? [{ type: "message", user: SENDER_ID, ts: latest, text: "An unread message." }]
          : [];
      sendJson(res, {
        ok: true,
        messages,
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
    count(method, channel = null) {
      return calls.filter(
        (call) => call.method === method && (channel == null || call.channel === channel),
      ).length;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// The Slack widget's change stream: count slack-changed events.
async function openSlackStream(port) {
  const controller = new AbortController();
  const response = await fetch(`http://127.0.0.1:${port}/api/slack/notifications/stream`, {
    signal: controller.signal,
  });
  const stream = { changed: 0, controller };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (frame.includes("event: slack-changed")) stream.changed += 1;
        }
      }
    } catch {
      // Aborted at teardown.
    }
  })();
  return stream;
}

function card(id, type, title, latestTs) {
  const direct = type === "im";
  return {
    id,
    type,
    teamId: TEAM_ID,
    viewerId: VIEWER_ID,
    direct,
    ...(direct ? {} : { level: "all", mode: "all" }),
    title,
    label: direct ? "Direct message" : "Channel message",
    unreadCount: 1,
    mentionCount: 0,
    broadcastCount: 0,
    latestTs,
    createdAt: new Date(Number.parseFloat(latestTs) * 1000).toISOString(),
  };
}

const mock = await bootMockSlack();
let harness = null;
let client = null;
let stream = null;

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_NOTIF_RETRY_BASE_MS: "100",
    // No scheduled read during the probe: the startup read is the only one
    // until the explicit full read at the end, so any removal is the tick's.
    SLACK_NOTIF_SERVER_REFRESH_MS: "600000",
    SLACK_NOTIF_FULL_REFRESH_MS: "600000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "50",
    SLACK_NOTIF_REVALIDATE_MS: String(REVALIDATE_MS),
  });
  await harness.restart({ SLACK_API_TOKEN: TOKEN });

  // Let the startup read establish the owner before seeding source-shaped
  // cards (an owner adoption would forget unowned test data).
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
      { widgetId: "slack-read-elsewhere-probe", criteria: { source: "slack" }, toast: true },
    ],
    focused: false,
  });
  stream = await openSlackStream(harness.port);

  await sourceCache(harness.port, "slack", {
    configured: true,
    workspaceUrl: "https://read-probe.slack.test/",
    appUrl: `slack://open?team=${TEAM_ID}`,
    notifications: [
      card(DM_ID, "im", "@Sample Sender", DM_LATEST_TS),
      card(CHANNEL_ID, "group", "#read-elsewhere", CHANNEL_LATEST_TS),
      card(CONTROL_ID, "group", "#still-unread", CONTROL_LATEST_TS),
    ],
  });
  const state = (id) => client.entities.get(`slack:${id}`)?.state || null;
  const seeded = await outcome(
    waitUntil(
      () => [DM_ID, CHANNEL_ID, CONTROL_ID].every((id) => state(id) === "unread"),
      DEADLINE_MS,
      "seeded cards",
    ),
  );
  check("probe starts with a DM, a channel and a control card unread", seeded.error == null,
    seeded.error?.message || "");

  // The tick checks unread cards and keeps them: still unread upstream.
  const checkedUnread = await outcome(
    waitUntil(
      () =>
        mock.count("conversations.info", DM_ID) >= 2 &&
        mock.count("conversations.info", CHANNEL_ID) >= 2,
      DEADLINE_MS,
      "tick checks of unread cards",
    ),
  );
  const listCallsBefore = mock.count("users.conversations");
  const changedBefore = stream.changed;
  check(
    "the tick re-checks shown cards on its own and keeps the ones still unread",
    checkedUnread.error == null &&
      [DM_ID, CHANNEL_ID, CONTROL_ID].every((id) => state(id) === "unread") &&
      !/\[slack-revalidate\]/.test(harness.logs()),
    JSON.stringify({
      error: checkedUnread.error?.message || null,
      dm: state(DM_ID),
      channel: state(CHANNEL_ID),
      control: state(CONTROL_ID),
    }),
  );

  // Read both on "another device": only the upstream cursors move.
  upstream.lastRead[DM_ID] = DM_LATEST_TS;
  upstream.lastRead[CHANNEL_ID] = CHANNEL_LATEST_TS;
  const resolved = await outcome(
    waitUntil(
      () =>
        state(DM_ID) === "resolved-upstream" &&
        state(CHANNEL_ID) === "resolved-upstream" &&
        stream.changed > changedBefore,
      DEADLINE_MS,
      "read-elsewhere resolution",
    ),
  );
  const cachedAfterRead = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const tickLines = harness
    .logs()
    .split("\n")
    .filter((line) => line.includes("[slack-revalidate] tick:"));
  check(
    "a read on another device resolves the DM and channel cards with no tab and no broad read",
    resolved.error == null &&
      state(CONTROL_ID) === "unread" &&
      mock.count("users.conversations") === listCallsBefore &&
      cachedAfterRead.notifications?.length === 1 &&
      cachedAfterRead.notifications[0]?.id === CONTROL_ID,
    JSON.stringify({
      error: resolved.error?.message || null,
      dm: state(DM_ID),
      channel: state(CHANNEL_ID),
      control: state(CONTROL_ID),
      listCalls: `${listCallsBefore}->${mock.count("users.conversations")}`,
      streamChanged: `${changedBefore}->${stream.changed}`,
      cached: cachedAfterRead.notifications?.map((notification) => notification.id),
    }),
  );
  check(
    "the tick logs which cards it cleared",
    [DM_ID, CHANNEL_ID].every((id) =>
      tickLines.some((line) => /read upstream [12] \[/.test(line) && line.includes(id)),
    ),
    tickLines.join(" | ") || "no [slack-revalidate] tick line",
  );

  // The interval paces the tick, not the 50ms recovery tick: over 1.5s a
  // 300ms interval allows at most 6 checks of the control card (an ungated
  // tick makes ~30), and at least 2 prove it keeps running.
  const windowMs = 1_500;
  const paceBefore = mock.count("conversations.info", CONTROL_ID);
  await sleep(windowMs);
  const paced = mock.count("conversations.info", CONTROL_ID) - paceBefore;
  check(
    "the tick re-checks once per SLACK_NOTIF_REVALIDATE_MS, not on every recovery tick",
    paced >= 2 && paced <= Math.ceil(windowMs / REVALIDATE_MS) + 1,
    `control info calls in ${windowMs}ms: ${paced}`,
  );

  // A check that keeps failing keeps its card, logs once, and leaves the broad
  // recovery read alone: with a 100ms retry base, a scheduled recovery would
  // show up as a users.conversations call well inside this window.
  const controlInfoBefore = mock.count("conversations.info", CONTROL_ID);
  upstream.infoError[CONTROL_ID] = "internal_error";
  await sleep(REVALIDATE_MS * 5);
  const failureLines = harness
    .logs()
    .split("\n")
    .filter((line) => line.includes("[slack-revalidate] tick:") && line.includes("failed"));
  check(
    "a failing tick check stays fail-open and never arms the broad recovery read",
    state(CONTROL_ID) === "unread" &&
      mock.count("conversations.info", CONTROL_ID) >= controlInfoBefore + 2 &&
      mock.count("users.conversations") === listCallsBefore,
    JSON.stringify({
      control: state(CONTROL_ID),
      controlInfo: `${controlInfoBefore}->${mock.count("conversations.info", CONTROL_ID)}`,
      listCalls: `${listCallsBefore}->${mock.count("users.conversations")}`,
    }),
  );
  check(
    "repeated failures log one line per 10 minutes",
    failureLines.length === 1 && /failed 1 \(revalidate:internal_error×1\)/.test(failureLines[0]),
    failureLines.join(" | ") || "no failure line",
  );
  delete upstream.infoError[CONTROL_ID];

  // A full read that is not perfectly clean (one conversation's info fails)
  // skips the check of the cards it no longer saw, and says why.
  upstream.listed = [BROKEN_ID];
  const fullRead = await fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "full" }),
  }).then((response) => response.json());
  const skipLines = harness
    .logs()
    .split("\n")
    .filter((line) => line.includes("[slack-revalidate] full read"));
  check(
    "an unclean full read logs the cards it left unchecked and the failures behind it",
    fullRead.ok === true &&
      skipLines.length === 1 &&
      skipLines[0].includes("full read (test-full) did not check 1 card it no longer saw") &&
      skipLines[0].includes("conversations.info:internal_error×1") &&
      state(CONTROL_ID) === "unread",
    JSON.stringify({ ok: fullRead.ok, lines: skipLines, control: state(CONTROL_ID) }),
  );
} finally {
  stream?.controller.abort();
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

finish("probe-notif-slack-read-elsewhere");
