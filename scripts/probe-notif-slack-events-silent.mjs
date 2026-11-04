#!/usr/bin/env node
// End-to-end probe for "Slack stopped sending live events" (the 2026-10
// incident: Slack disabled the app's event subscriptions while Socket Mode
// stayed healthy, and the REST floors recycled the socket every few minutes).
// A real isolated report-viewer talks only to a local Slack HTTP/Socket Mode
// double whose socket says hello and keeps pinging but never sends an event,
// while REST keeps showing new DM activity. Pins:
//   - before the (test-shortened) window a missed-activity read still recycles
//     the socket, and the warning line carries the delivery counters;
//   - one miss and then a quiet read after the window raises nothing;
//   - a second miss a window after the first raises ONE system card (title,
//     Event Subscriptions deep link from the app id in the xapp- token), with
//     no OS push, and the missed-activity recycles back off (no new
//     connection, a "not reconnecting" log line), while the DM cards still
//     publish from REST;
//   - re-detection stays one card; a late snapshot carries it without alerts;
//   - /api/slack/messages/status exposes the counters + detector state
//     (socketDelivery) without the token;
//   - across a restart the card stays unread without alerting, the detector
//     starts fresh, and a miss inside the re-armed window leaves the card;
//   - the first events_api frame clears it even when the identity check drops
//     it (another team, a retried envelope), counted before that drop; matching
//     frames count as message events, explicitly authorized or not;
//   - after a delivered event, one stray miss and a quiet read raise nothing;
//   - the heartbeat's half-open repair still terminates a silent socket (it
//     reconnects) and restarts the detector's healthy span.
// All ids, names and tokens are fictional.

import http from "node:http";
import { WebSocketServer } from "ws";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const USER_TOKEN = "xoxp-events-silent-probe-not-a-secret";
const APP_ID = "AEVENTSILENT1";
const APP_TOKEN = `xapp-1-${APP_ID}-1111111111-events-silent-probe-not-a-secret`;
const CREDENTIALS = { SLACK_API_TOKEN: USER_TOKEN, SLACK_APP_TOKEN: APP_TOKEN };
const TEAM_ID = "TEVENTSILENT";
const OTHER_TEAM_ID = "TEVENTOTHERTEAM";
const VIEWER_ID = "UEVENTSELF";
const OTHER_INSTALLER_ID = "UEVENTOTHER";
const SENDER_ID = "UEVENTSENDER";
const CONVERSATION_ID = "DEVENTSILENT";
const SILENT_WINDOW_MS = 4_000;
const CARD_ID = "system:slack-events-silent";
const DEADLINE_MS = 5_000;
const SUBSCRIPTIONS = [
  { widgetId: "events-silent-probe", criteria: { source: ["system", "slack"] }, toast: true },
];

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await sleep(20);
  }
  return true;
}

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function bootMockSlack() {
  const calls = [];
  const sockets = [];
  const stalled = new WeakSet();
  const ackWaiters = new Map();
  let opens = 0;
  let messageSeconds = Math.floor(Date.now() / 1000) - 120;
  let messageVersion = 0;
  let messageTs = `${messageSeconds}.000001`;
  let lastReadTs = messageTs;
  let messageText = "Already read";

  // autoPong off so a socket can go half-open on demand (stallNewestSocket):
  // no Slack keepalive pings and no pongs to the server's probe pings.
  const socketServer = new WebSocketServer({ noServer: true, autoPong: false });
  socketServer.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("ping", (data) => {
      if (stalled.has(ws)) return;
      try {
        ws.pong(data);
      } catch {
        /* closing */
      }
    });
    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      const waiter = ackWaiters.get(message.envelope_id);
      if (!waiter) return;
      ackWaiters.delete(message.envelope_id);
      waiter.resolve(message);
    });
    // Healthy in every way Socket Mode can show: hello, then Slack's own
    // keepalive pings (the heartbeat's primary proof of life). No events.
    ws.send(JSON.stringify({ type: "hello", num_connections: 1, connection_info: { app_id: APP_ID } }));
    const pinger = setInterval(() => {
      if (stalled.has(ws)) return;
      try {
        ws.ping();
      } catch {
        /* closing */
      }
    }, 200);
    ws.on("close", () => clearInterval(pinger));
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    calls.push({ at: Date.now(), method, authorization: req.headers.authorization || "" });

    if (method === "apps.connections.open") {
      opens += 1;
      if (req.headers.authorization !== `Bearer ${APP_TOKEN}`) {
        sendJson(res, { ok: false, error: "invalid_auth" });
        return;
      }
      const address = server.address();
      sendJson(res, { ok: true, url: `ws://127.0.0.1:${address.port}/socket-mode` });
      return;
    }
    if (req.headers.authorization !== `Bearer ${USER_TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (method === "auth.test") {
      sendJson(res, {
        ok: true,
        url: "https://events-silent-probe.slack.test/",
        team: "Events Silent Probe",
        team_id: TEAM_ID,
        user: "Probe Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }
    const dm = {
      id: CONVERSATION_ID,
      is_im: true,
      is_private: true,
      user: SENDER_ID,
      last_read: lastReadTs,
    };
    if (method === "users.conversations") {
      sendJson(res, { ok: true, channels: [dm], response_metadata: { next_cursor: "" } });
      return;
    }
    const latest = { type: "message", user: SENDER_ID, ts: messageTs, text: messageText };
    if (method === "conversations.info") {
      if (url.searchParams.get("channel") !== CONVERSATION_ID) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      sendJson(res, {
        ok: true,
        channel: {
          ...dm,
          unread_count_display: Number.parseFloat(messageTs) > Number.parseFloat(lastReadTs) ? 1 : 0,
          latest,
        },
      });
      return;
    }
    if (method === "conversations.history") {
      if (url.searchParams.get("channel") !== CONVERSATION_ID) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      sendJson(res, {
        ok: true,
        messages: [latest],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "users.info") {
      const userId = url.searchParams.get("user");
      const name = userId === SENDER_ID ? "Silent Sender" : userId === VIEWER_ID ? "Probe Viewer" : null;
      if (!name) {
        sendJson(res, { ok: false, error: "user_not_found" });
        return;
      }
      sendJson(res, {
        ok: true,
        user: { id: userId, name: name.toLowerCase().replaceAll(" ", "-"), profile: { display_name: name, real_name: name } },
      });
      return;
    }
    sendJson(res, { ok: false, error: "unknown_method" }, 404);
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/socket-mode") {
      socket.destroy();
      return;
    }
    socketServer.handleUpgrade(req, socket, head, (ws) => socketServer.emit("connection", ws, req));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    opens: () => opens,
    socketCount: () => sockets.length,
    openSockets: () => sockets.filter((ws) => ws.readyState === ws.OPEN).length,
    // New, unread DM activity visible only to REST (the socket stays silent).
    armUnread(text) {
      messageVersion += 1;
      messageSeconds = Math.max(Math.floor(Date.now() / 1000) + 1, messageSeconds + 1);
      messageTs = `${messageSeconds}.000${String(messageVersion).padStart(3, "0")}`;
      messageText = text;
      return messageTs;
    },
    // The newest socket goes half-open: no pings, no pongs, no frames.
    stallNewestSocket() {
      const ws = sockets.filter((s) => s.readyState === s.OPEN).at(-1);
      if (!ws) throw new Error("no open Socket Mode connection to stall");
      stalled.add(ws);
      return ws;
    },
    // Slack delivering again: one events_api frame on the newest socket.
    sendMessageEvent(
      ts,
      text,
      {
        teamId = TEAM_ID,
        authorizationUserId = VIEWER_ID,
        retryAttempt = 0,
        retryReason = "",
      } = {},
    ) {
      const ws = sockets.filter((s) => s.readyState === s.OPEN).at(-1);
      if (!ws) return Promise.reject(new Error("no open Socket Mode connection"));
      const envelopeId = `events-silent-envelope-${Date.now()}-${Math.random()}`;
      const waiter = deferred();
      ackWaiters.set(envelopeId, waiter);
      ws.send(JSON.stringify({
        envelope_id: envelopeId,
        type: "events_api",
        retry_attempt: retryAttempt,
        retry_reason: retryReason,
        payload: {
          team_id: teamId,
          authorizations: [{ user_id: authorizationUserId }],
          event: {
            type: "message",
            team: teamId,
            channel: CONVERSATION_ID,
            channel_type: "im",
            user: SENDER_ID,
            ts,
            text,
          },
        },
      }));
      return waiter.promise;
    },
    async close() {
      for (const ws of socketServer.clients) {
        try {
          ws.terminate();
        } catch {
          /* best effort */
        }
      }
      await new Promise((resolve) => socketServer.close(resolve));
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const mock = await bootMockSlack();
let harness = null;
let client = null;
let lateClient = null;

async function refresh(mode) {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  return response.json();
}

async function status() {
  const response = await fetch(`http://127.0.0.1:${harness.port}/api/slack/messages/status`);
  return { text: await response.text(), ok: response.ok };
}

async function delivery() {
  return JSON.parse((await status()).text).socketDelivery;
}

const systemDeltas = (c = client) =>
  c.messages.filter((m) => m.type === "delta" && m.notification?.id === CARD_ID);

const logLines = (pattern) => harness.logs().split("\n").filter((line) => pattern.test(line));

async function connectClient() {
  const next = await connectNotif(harness.port);
  await next.hello({ subscriptions: SUBSCRIPTIONS, focused: false });
  return next;
}

async function closeClients() {
  for (const c of [client, lateClient]) {
    if (!c) continue;
    try {
      await c.close();
    } catch {
      /* the harness shutdown is the backstop */
    }
  }
  client = null;
  lateClient = null;
}

// Restart the isolated server with the same credentials (plus `extra`) and
// wait for its first Socket Mode hello.
async function restartServer(extra = {}) {
  await closeClients();
  const opensBefore = mock.opens();
  await harness.restart({ ...CREDENTIALS, ...extra });
  client = await connectClient();
  await waitUntil(
    () => mock.opens() > opensBefore && mock.openSockets() === 1,
    DEADLINE_MS,
    "Socket Mode hello after the restart",
  );
  await sleep(300);
}

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    REPORT_VIEWER_SLACK_RECONNECT_BASE_MS: "50",
    // Only the explicit refreshes below (plus the hello catch-ups) read Slack.
    SLACK_NOTIF_RETRY_BASE_MS: "60000",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
    SLACK_REVALIDATE_FLOOR_MS: "1",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
    REPORT_VIEWER_SLACK_EVENTS_SILENT_MS: String(SILENT_WINDOW_MS),
  });

  // Credentials only after boot (the harness blanks Slack tokens at first boot).
  await harness.restart(CREDENTIALS);

  client = await connectClient();
  await waitUntil(() => mock.openSockets() === 1, DEADLINE_MS, "first Socket Mode hello");
  const firstHelloAt = Date.now();
  // Let the boot/hello catch-up read settle so the activity identity exists.
  await waitUntil(() => mock.calls.some((c) => c.method === "auth.test"), DEADLINE_MS, "first read");
  await sleep(300);

  // --- Before the window: a missed-activity read still recycles. ---------------
  const opensBefore = mock.opens();
  const firstTs = mock.armUnread("First message the socket never delivered");
  const first = await refresh("full");
  const firstMissReadAt = Date.now();
  await waitUntil(
    () => mock.opens() > opensBefore && mock.openSockets() === 1 && mock.socketCount() === 2,
    DEADLINE_MS,
    "recycle after the first miss",
  ).catch(() => {});
  const beforeWindowStatus = await delivery();
  check(
    "inside the window a missed-activity read recycles the socket and raises no card",
    first.ok === true &&
      mock.opens() === opensBefore + 1 &&
      mock.socketCount() === 2 &&
      Date.now() - firstHelloAt < SILENT_WINDOW_MS &&
      beforeWindowStatus?.silent?.active === false &&
      !client.entities.has(CARD_ID),
    JSON.stringify({
      first,
      opens: `${opensBefore}->${mock.opens()}`,
      sockets: mock.socketCount(),
      elapsedMs: Date.now() - firstHelloAt,
      silent: beforeWindowStatus?.silent,
    }),
  );
  check(
    "the recovered DM card still publishes from REST",
    client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.latestTs === firstTs,
  );
  check(
    "the recycle warning carries the delivery counters",
    /missed by Socket Mode \(test-full\); reconnecting\. \[socket gen \d+ up [^:]+: 0 events_api/.test(
      harness.logs(),
    ),
    logLines(/missed by Socket Mode/).join("\n"),
  );

  // --- One miss, then a quiet read past the window: nothing (no stray trip). ---
  // Every later miss is at least a window after the first one.
  await sleep(Math.max(0, firstMissReadAt + SILENT_WINDOW_MS - Date.now()) + 400);
  const quiet = await refresh("routine");
  await sleep(200);
  const quietStatus = await delivery();
  check(
    "one miss and then a quiet read after the window raises no card",
    quiet.ok === true &&
      Date.now() - firstHelloAt > SILENT_WINDOW_MS &&
      !client.entities.has(CARD_ID) &&
      quietStatus?.silent?.active === false &&
      quietStatus.silent.missedProofsInSpan === 1 &&
      quietStatus.silent.quietForMs >= SILENT_WINDOW_MS,
    JSON.stringify({ quiet, silent: quietStatus?.silent }),
  );

  // --- A second miss a window later: one system card, no OS push, recycles held.
  const opensAtTrip = mock.opens();
  const socketsAtTrip = mock.socketCount();
  const secondTs = mock.armUnread("Second message, still no events");
  const cardDelta = client.waitFor(
    (m) => m.type === "delta" && m.notification?.id === CARD_ID && m.notification.state === "unread",
    DEADLINE_MS,
  );
  const second = await refresh("routine");
  const tripped = await cardDelta.catch((error) => ({ error }));
  await sleep(600); // a recycle would have reconnected by now (reconnect base 50ms)
  const card = client.entities.get(CARD_ID);
  check(
    "misses a window apart on a healthy, event-silent socket raise ONE system card",
    second.ok === true &&
      !tripped.error &&
      card?.source === "system" &&
      card?.type === "slack-events-silent" &&
      card?.title === "Slack stopped sending live events" &&
      /Event Subscriptions settings/.test(card?.body || "") &&
      card?.deepLink === `https://api.slack.com/apps/${APP_ID}/event-subscriptions` &&
      card?.raw?.linkLabel === "Open Event Subscriptions" &&
      systemDeltas().length === 1,
    JSON.stringify({ second, error: tripped.error?.message || null, card, deltas: systemDeltas().length }),
  );
  check(
    "the system card toasts in-app but never fires OS push",
    tripped.alert?.toast === true &&
      tripped.alert?.os === false &&
      !harness.osFires().some((fire) => String(fire.id || "").startsWith("system:")),
    JSON.stringify({ alert: tripped.alert || null, fires: harness.osFires().map((f) => f.id) }),
  );
  check(
    "while silent the missed-activity recycle is held (no new connection)",
    mock.opens() === opensAtTrip && mock.socketCount() === socketsAtTrip && mock.openSockets() === 1,
    `opens ${opensAtTrip}->${mock.opens()}, sockets ${socketsAtTrip}->${mock.socketCount()}`,
  );
  check(
    "the trip and the held recycle are each logged once",
    logLines(/not reconnecting: Slack is not sending events/).length === 1 &&
      logLines(/Slack has probably disabled this app's event subscriptions/).length === 1 &&
      /\(2 misses over \d+s\)/.test(harness.logs()),
    logLines(/not reconnecting|event subscriptions/).join("\n"),
  );
  check(
    "the DM card still publishes from REST while silent",
    client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.latestTs === secondTs,
  );

  // --- Re-detection stays one card; a late snapshot carries it, alert-free. ----
  const thirdTs = mock.armUnread("Third message, still no events");
  const third = await refresh("routine");
  await sleep(400);
  check(
    "another missed read neither duplicates the card nor recycles",
    third.ok === true &&
      systemDeltas().length === 1 &&
      mock.opens() === opensAtTrip &&
      client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.latestTs === thirdTs,
    JSON.stringify({ third, deltas: systemDeltas().length, opens: mock.opens() }),
  );
  lateClient = await connectNotif(harness.port);
  await lateClient.hello({
    subscriptions: [{ widgetId: "events-silent-late", criteria: { source: "system" }, toast: true }],
    focused: false,
  });
  await lateClient.settle(150, 800);
  check(
    "a tab that connects later gets the card in its snapshot without an alert",
    lateClient.entities.get(CARD_ID)?.state === "unread" &&
      !lateClient.alerts.some((a) => a.id === CARD_ID),
    JSON.stringify({ state: lateClient.entities.get(CARD_ID)?.state, alerts: lateClient.alerts }),
  );

  const silentStatus = await status();
  const silentDelivery = JSON.parse(silentStatus.text).socketDelivery;
  check(
    "status exposes the delivery counters and the silent state",
    silentStatus.ok &&
      silentDelivery?.enabled === true &&
      silentDelivery.windowMs === SILENT_WINDOW_MS &&
      silentDelivery.silent?.active === true &&
      typeof silentDelivery.silent.declaredAt === "string" &&
      silentDelivery.silent.missedProofsInSpan === 3 &&
      typeof silentDelivery.silent.firstMissedProofAt === "string" &&
      silentDelivery.socket?.ready === true &&
      silentDelivery.process?.eventsApi === 0 &&
      silentDelivery.process?.generations >= 2 &&
      silentDelivery.process?.missedRealtimeProofs >= 3 &&
      silentDelivery.current?.eventsApi === 0 &&
      silentDelivery.current?.lastNumConnections === 1 &&
      Array.isArray(silentDelivery.recentGenerations) &&
      silentDelivery.recentGenerations.length >= 2 &&
      silentDelivery.recycles?.performed === 1 &&
      silentDelivery.recycles?.suppressed >= 2,
    JSON.stringify(silentDelivery),
  );
  check(
    "status never carries a token",
    !silentStatus.text.includes(USER_TOKEN) && !silentStatus.text.includes(APP_TOKEN),
  );

  // --- A restart: the card stays (no alert), the detector starts fresh. -------
  const osFiresBeforeRestart = harness.osFires().length;
  await restartServer();
  await client.settle(150, 800);
  const restartedDelivery = await delivery();
  check(
    "after a restart the card is still unread, and the new tab's snapshot carries it without an alert",
    client.entities.get(CARD_ID)?.state === "unread" &&
      !client.alerts.some((a) => a.id === CARD_ID) &&
      systemDeltas().length === 0,
    JSON.stringify({ state: client.entities.get(CARD_ID)?.state, alerts: client.alerts }),
  );
  check(
    "restoring the card fires no OS push",
    harness.osFires().length === osFiresBeforeRestart &&
      !harness.osFires().some((fire) => String(fire.id || "").startsWith("system:")),
    JSON.stringify(harness.osFires().map((f) => f.id)),
  );
  check(
    "the detector state is in-memory: fresh after the restart",
    restartedDelivery?.enabled === true &&
      restartedDelivery.silent?.active === false &&
      restartedDelivery.silent.declaredAt === null &&
      restartedDelivery.process?.eventsApi === 0,
    JSON.stringify(restartedDelivery),
  );
  const restartMissTs = mock.armUnread("A miss inside the re-armed window");
  const restartMiss = await refresh("full");
  await sleep(400);
  const restartMissDelivery = await delivery();
  check(
    "a miss inside the re-armed window leaves the restored card alone",
    restartMiss.ok === true &&
      client.entities.get(CARD_ID)?.state === "unread" &&
      systemDeltas().length === 0 &&
      restartMissDelivery?.silent?.active === false &&
      client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.latestTs === restartMissTs,
    JSON.stringify({ restartMiss, deltas: systemDeltas().length, silent: restartMissDelivery?.silent }),
  );

  // --- Slack delivers again: even a frame the identity check drops clears it. --
  const clearDelta = client.waitFor(
    (m) => m.type === "delta" && m.notification?.id === CARD_ID && m.notification.state === "resolved-upstream",
    DEADLINE_MS,
  );
  const foreignAck = await mock
    .sendMessageEvent(`${Math.floor(Date.now() / 1000)}.000900`, "Another team's event", {
      teamId: OTHER_TEAM_ID,
      retryAttempt: 1,
      retryReason: "timeout",
    })
    .catch((error) => ({ error }));
  const cleared = await clearDelta.catch((error) => ({ error }));
  const foreignDelivery = await delivery();
  check(
    "an events_api frame from another team (dropped by the identity check) clears the card",
    !foreignAck.error && !cleared.error && client.entities.get(CARD_ID)?.state === "resolved-upstream",
    JSON.stringify({
      ack: foreignAck.error?.message || "acked",
      error: cleared.error?.message || null,
      state: client.entities.get(CARD_ID)?.state,
    }),
  );
  check(
    "it is counted before the identity drop, with its retry",
    foreignDelivery?.silent?.active === false &&
      foreignDelivery.process?.eventsApi === 1 &&
      foreignDelivery.process?.identityDropped === 1 &&
      foreignDelivery.process?.notExplicitlyAuthorized === 0 &&
      foreignDelivery.process?.messageEvents === 1 &&
      foreignDelivery.process?.retried === 1 &&
      foreignDelivery.process?.lastRetryReason === "timeout" &&
      foreignDelivery.current?.identityDropped === 1 &&
      typeof foreignDelivery.process?.lastEventsApiAt === "string",
    JSON.stringify(foreignDelivery?.process),
  );
  check(
    "clearing the card an earlier run raised is logged",
    logLines(/cleared the "stopped sending live events" card an earlier run raised \(events_api frame\)/).length === 1,
    logLines(/stopped sending live events/).join("\n"),
  );

  // Frames that pass the identity check: one naming this viewer, one naming
  // another installer of the same team (proved by REST before it counts as
  // this viewer's, but still a delivered event).
  const authorizedTs = mock.armUnread("Events are back");
  const authorizedAck = await mock.sendMessageEvent(authorizedTs, "Events are back").catch((error) => ({ error }));
  const otherTs = mock.armUnread("Same team, another installer");
  const otherAck = await mock
    .sendMessageEvent(otherTs, "Same team, another installer", { authorizationUserId: OTHER_INSTALLER_ID })
    .catch((error) => ({ error }));
  await sleep(300);
  const matchedDelivery = await delivery();
  check(
    "matching frames count as message events; only the other installer's is not explicitly authorized",
    !authorizedAck.error &&
      !otherAck.error &&
      matchedDelivery?.process?.eventsApi === 3 &&
      matchedDelivery.process.messageEvents === 3 &&
      matchedDelivery.process.identityDropped === 1 &&
      matchedDelivery.process.notExplicitlyAuthorized === 1 &&
      matchedDelivery.process.retried === 1 &&
      systemDeltas().length === 1,
    JSON.stringify(matchedDelivery?.process),
  );

  // --- Events flowing, one stray miss, then quiet: no card (no false alarm). ---
  const strayTs = mock.armUnread("A stray message the socket missed");
  const stray = await refresh("full");
  const strayReadAt = Date.now();
  await sleep(400);
  const strayDelivery = await delivery();
  check(
    "a stray miss after delivered events is one proof in a fresh span",
    stray.ok === true &&
      strayDelivery?.silent?.active === false &&
      strayDelivery.silent.missedProofsInSpan === 1 &&
      client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.latestTs === strayTs,
    JSON.stringify({ stray, silent: strayDelivery?.silent }),
  );
  await sleep(Math.max(0, strayReadAt + SILENT_WINDOW_MS - Date.now()) + 400);
  const strayQuiet = await refresh("routine");
  await sleep(300);
  const strayQuietDelivery = await delivery();
  check(
    "...and a quiet read past the window still raises no card",
    strayQuiet.ok === true &&
      strayQuietDelivery?.silent?.active === false &&
      strayQuietDelivery.silent.quietForMs >= SILENT_WINDOW_MS &&
      client.entities.get(CARD_ID)?.state === "resolved-upstream" &&
      systemDeltas().length === 1,
    JSON.stringify({ strayQuiet, silent: strayQuietDelivery?.silent, deltas: systemDeltas().length }),
  );

  // --- The heartbeat's half-open repair still reconnects a silent socket. ------
  await restartServer({ REPORT_VIEWER_SLACK_HEARTBEAT_MS: "100", REPORT_VIEWER_SLACK_DEAD_MS: "1500" });
  const beforeStall = await delivery();
  const opensBeforeStall = mock.opens();
  const stalledSocket = mock.stallNewestSocket();
  await waitUntil(
    () => stalledSocket.readyState === stalledSocket.CLOSED && mock.opens() > opensBeforeStall && mock.openSockets() === 1,
    DEADLINE_MS,
    "half-open socket repair",
  ).catch(() => {});
  await sleep(300);
  const afterStall = await delivery();
  check(
    "a half-open socket is terminated by the heartbeat and reconnected",
    stalledSocket.readyState === stalledSocket.CLOSED &&
      mock.opens() === opensBeforeStall + 1 &&
      mock.openSockets() === 1 &&
      logLines(/terminating stale socket/).length >= 1,
    JSON.stringify({
      stalledState: stalledSocket.readyState,
      opens: `${opensBeforeStall}->${mock.opens()}`,
      open: mock.openSockets(),
      logs: logLines(/stale socket/),
    }),
  );
  check(
    "...and the detector's healthy span restarts at the next hello",
    beforeStall?.socket?.ready === true &&
      afterStall?.socket?.ready === true &&
      afterStall.socket.generation > beforeStall.socket.generation &&
      Date.parse(afterStall.socket.healthySince) > Date.parse(beforeStall.socket.healthySince),
    JSON.stringify({ before: beforeStall?.socket, after: afterStall?.socket }),
  );
} finally {
  await closeClients();
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-notif-slack-events-silent");
