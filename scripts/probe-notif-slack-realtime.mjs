#!/usr/bin/env node
// Regression probe for the Socket Mode -> Slack cache -> unified notification
// handoff. A real report-viewer process connects to fully local Slack HTTP/WS
// mocks. First, the mock holds apps.connections.open until a unified Slack
// subscriber has received its empty snapshot; the production hello catch-up is
// intentionally bounded. Once that rotation settles, an explicitly viewer-
// authorized event must publish before a held exact-target REST read, then be
// silently enriched by that read without another workspace list.
// Next, a full refresh is frozen on a captured v1 history response while a
// same-team Socket event advances the DM to v2. The targeted lane must ACK and
// publish v2 before that sweep is released, without another workspace-wide list,
// its widget snapshot must bypass the still-pending ordinary GET, and the stale
// completion must not move either cache/store back to v1.

import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const USER_TOKEN = "xoxp-realtime-notif-probe-not-a-secret";
const APP_TOKEN = "xapp-realtime-notif-probe-not-a-secret";
const TEAM_ID = "TREALTIMEPROBE";
const VIEWER_ID = "UREALTIMESELF";
const OTHER_AUTHORIZED_ID = "UOTHER";
const SENDER_ID = "UREALTIMESENDER";
const COLD_MENTION_ID = "UCOLDMENTION";
const LATE_MENTION_ID = "ULATEMENTION";
const CONVERSATION_ID = "DREALTIMEPROBE";
const INACCESSIBLE_CONVERSATION_ID = "COTHERINSTALL";
const LISTED_CHANNEL_ID = "CLISTEDNAME";
const MESSAGES_CHANNEL_ID = "CMESSAGESNAME";
const COLD_CHANNEL_ID = "CCOLDNAME";
const UNJOINED_CHANNEL_ID = "CUNJOINED";
const DELTA_DEADLINE_MS = 4_000;
const TARGETED_DELTA_DEADLINE_MS = 3_000;

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function outcome(promise, ms, label) {
  let timer;
  try {
    const value = await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
    return { value, error: null };
  } catch (error) {
    return { value: null, error };
  } finally {
    clearTimeout(timer);
  }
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
  const ackWaiters = new Map();
  const openGate = deferred();
  const socketConnected = deferred();
  let openReleased = false;
  let activeSocket = null;
  let socketConnections = 0;
  let messageTs = null;
  let lastReadTs = null;
  let messageText = "";
  let messageVersion = 0;
  let messageSeconds = Math.floor(Date.now() / 1000);
  let nextInfoHold = null;
  let activeInfoHold = null;
  let nextHistoryHold = null;
  let activeHistoryHold = null;
  let nextHistorySnapshot = null;
  const channels = new Map();
  const channelHolds = new Set();
  const userInfoHolds = new Map();
  const userNames = new Map([
    [SENDER_ID, "Realtime Sender"],
    [VIEWER_ID, "Probe Viewer"],
    [COLD_MENTION_ID, "Cold Mention"],
    [LATE_MENTION_ID, "Late Mention"],
  ]);

  function channelInfo(channel) {
    return {
      id: channel.id,
      name: channel.name,
      is_channel: true,
      is_member: true,
      is_private: false,
      last_read: channel.lastReadTs,
      unread_count_display: channel.messageTs === channel.lastReadTs ? 0 : 1,
      latest: {
        type: "message",
        user: SENDER_ID,
        ts: channel.messageTs,
        text: channel.messageText,
      },
    };
  }

  const socketServer = new WebSocketServer({ noServer: true });
  socketServer.on("connection", (ws) => {
    socketConnections += 1;
    activeSocket = ws;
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
    // Slack does not consider the transport ready at WebSocket `open`: Socket
    // Mode's application-level hello frame completes the handshake. Keep this
    // mock faithful so the production hello timeout/readiness gate is exercised.
    ws.send(JSON.stringify({
      type: "hello",
      connection_info: { app_id: "AREALTIMEPROBE" },
    }));
    socketConnected.resolve(ws);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    calls.push({
      at: Date.now(),
      method,
      requestMethod: req.method,
      authorization: req.headers.authorization || "",
      channel: url.searchParams.get("channel"),
      user: url.searchParams.get("user"),
      ts: url.searchParams.get("ts"),
    });

    if (method === "apps.connections.open") {
      if (req.headers.authorization !== `Bearer ${APP_TOKEN}`) {
        sendJson(res, { ok: false, error: "invalid_auth" });
        return;
      }
      await openGate.promise;
      const address = server.address();
      if (!address || typeof address === "string") {
        sendJson(res, { ok: false, error: "mock_not_bound" }, 500);
        return;
      }
      sendJson(res, {
        ok: true,
        url: `ws://127.0.0.1:${address.port}/socket-mode`,
      });
      return;
    }

    if (req.headers.authorization !== `Bearer ${USER_TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (!messageTs || !lastReadTs) {
      sendJson(res, { ok: false, error: "probe_not_armed" }, 500);
      return;
    }

    if (method === "auth.test") {
      sendJson(res, {
        ok: true,
        url: "https://realtime-probe.slack.test/",
        team: "Realtime Probe",
        team_id: TEAM_ID,
        user: "Probe Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }

    if (method === "users.conversations") {
      sendJson(res, {
        ok: true,
        channels: [
          {
            id: CONVERSATION_ID,
            is_im: true,
            is_private: true,
            user: SENDER_ID,
            last_read: lastReadTs,
          },
          ...[...channels.values()].filter((channel) => channel.listed).map(channelInfo),
        ],
        response_metadata: { next_cursor: "" },
      });
      return;
    }

    const namedChannel = channels.get(url.searchParams.get("channel"));
    if (
      namedChannel &&
      ["conversations.info", "conversations.history"].includes(method)
    ) {
      const hold = namedChannel.holds.get(method);
      if (hold) {
        namedChannel.holds.delete(method);
        hold.started.resolve();
        await hold.release.promise;
      }
      sendJson(res, method === "conversations.info"
        ? {
            ok: true,
            channel: {
              ...channelInfo(namedChannel),
              name: namedChannel.nameInInfo ? namedChannel.name : undefined,
            },
          }
        : {
            ok: true,
            messages: [channelInfo(namedChannel).latest],
            has_more: false,
            response_metadata: { next_cursor: "" },
          });
      return;
    }

    if (method === "conversations.info") {
      // A hold applies only to calls for its own channel (the DM by default).
      if (nextInfoHold && nextInfoHold.channel === url.searchParams.get("channel")) {
        activeInfoHold = nextInfoHold;
        nextInfoHold = null;
        activeInfoHold.started.resolve();
        await activeInfoHold.release.promise;
        activeInfoHold = null;
      }
      if (url.searchParams.get("channel") !== CONVERSATION_ID) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      sendJson(res, {
        ok: true,
        channel: {
          id: CONVERSATION_ID,
          is_im: true,
          is_private: true,
          user: SENDER_ID,
          unread_count_display:
            Number.parseFloat(messageTs) > Number.parseFloat(lastReadTs) ? 1 : 0,
          last_read: lastReadTs,
          latest: {
            type: "message",
            user: SENDER_ID,
            ts: messageTs,
            text: messageText,
          },
        },
      });
      return;
    }

    if (method === "conversations.history") {
      if (url.searchParams.get("channel") !== CONVERSATION_ID) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      const snapshot = nextHistorySnapshot;
      if (snapshot) nextHistorySnapshot = null;
      const payload = {
        ok: true,
        messages: [
          {
            type: "message",
            user: SENDER_ID,
            ts: snapshot?.messageTs || messageTs,
            text: snapshot?.messageText || messageText,
          },
        ],
        has_more: false,
        response_metadata: { next_cursor: "" },
      };
      snapshot?.served.resolve();
      if (nextHistoryHold) {
        activeHistoryHold = nextHistoryHold;
        nextHistoryHold = null;
        activeHistoryHold.started.resolve({
          messageTs: payload.messages[0].ts,
          messageText: payload.messages[0].text,
        });
        await activeHistoryHold.release.promise;
        activeHistoryHold = null;
      }
      sendJson(res, payload);
      return;
    }

    if (method === "users.info") {
      const userId = url.searchParams.get("user");
      const userName = userNames.get(userId);
      if (!userName) {
        sendJson(res, { ok: false, error: "user_not_found" });
        return;
      }
      const hold = userInfoHolds.get(userId);
      if (hold) {
        userInfoHolds.delete(userId);
        hold.started.resolve();
        await hold.release.promise;
      }
      sendJson(res, {
        ok: true,
        user: {
          id: userId,
          name: userName.toLowerCase().replaceAll(" ", "-"),
          profile: {
            display_name: userName,
            real_name: userName,
          },
        },
      });
      hold?.responded.resolve();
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
    socketServer.handleUpgrade(req, socket, head, (ws) => {
      socketServer.emit("connection", ws, req);
    });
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
    socketConnected: socketConnected.promise,
    armUnread(text = "Realtime cache handoff") {
      // Strictly after the restarted report-viewer's boot timestamp, so the
      // store treats this as live activity rather than silent boot backlog.
      messageVersion += 1;
      const seconds = Math.max(Math.floor(Date.now() / 1000) + 1, messageSeconds + 1);
      messageSeconds = seconds;
      messageTs = `${seconds}.000${String(messageVersion).padStart(3, "0")}`;
      lastReadTs = `${seconds - 60}.000001`;
      messageText = text;
      return messageTs;
    },
    markCurrentRead() {
      lastReadTs = messageTs;
      return lastReadTs;
    },
    addChannel(id, name, { listed = true, nameInInfo = true } = {}) {
      const ts = `${Math.floor(Date.now() / 1000) - 60}.000001`;
      channels.set(id, {
        id, name, listed, nameInInfo,
        messageTs: ts,
        lastReadTs: ts,
        messageText: "Already read channel message",
        holds: new Map(),
      });
    },
    armChannelUnread(id, text) {
      const channel = channels.get(id);
      if (!channel) throw new Error(`unknown probe channel ${id}`);
      messageVersion += 1;
      messageSeconds = Math.max(Math.floor(Date.now() / 1000) + 1, messageSeconds + 1);
      channel.messageTs = `${messageSeconds}.000${String(messageVersion).padStart(3, "0")}`;
      channel.messageText = text;
      return channel.messageTs;
    },
    holdChannelRead(id, method) {
      const channel = channels.get(id);
      if (!channel || channel.holds.has(method)) {
        throw new Error(`cannot hold ${method} for ${id}`);
      }
      const hold = { started: deferred(), release: deferred(), released: false };
      channel.holds.set(method, hold);
      channelHolds.add(hold);
      return {
        started: hold.started.promise,
        get released() { return hold.released; },
        release() {
          hold.released = true;
          hold.release.resolve();
          channelHolds.delete(hold);
        },
      };
    },
    holdUserInfo(userId) {
      if (userInfoHolds.has(userId)) throw new Error(`already holding ${userId}`);
      const hold = { started: deferred(), release: deferred(), responded: deferred() };
      userInfoHolds.set(userId, hold);
      channelHolds.add(hold);
      return {
        started: hold.started.promise,
        responded: hold.responded.promise,
        release() {
          hold.release.resolve();
          channelHolds.delete(hold);
        },
      };
    },
    holdNextHistory() {
      if (nextHistoryHold || activeHistoryHold) {
        throw new Error("a conversations.history hold is already armed");
      }
      const hold = {
        started: deferred(),
        release: deferred(),
        released: false,
      };
      nextHistoryHold = hold;
      return {
        started: hold.started.promise,
        get released() {
          return hold.released;
        },
        release() {
          if (hold.released) return;
          hold.released = true;
          hold.release.resolve();
        },
      };
    },
    holdNextInfo({ channel = CONVERSATION_ID } = {}) {
      if (nextInfoHold || activeInfoHold) {
        throw new Error("a conversations.info hold is already armed");
      }
      const hold = {
        channel,
        started: deferred(),
        release: deferred(),
        released: false,
      };
      nextInfoHold = hold;
      return {
        started: hold.started.promise,
        get released() {
          return hold.released;
        },
        release() {
          if (hold.released) return;
          hold.released = true;
          hold.release.resolve();
        },
      };
    },
    lagNextHistory() {
      if (nextHistorySnapshot) {
        throw new Error("a lagged conversations.history response is already armed");
      }
      const served = deferred();
      nextHistorySnapshot = { messageTs, messageText, served };
      return served.promise;
    },
    sendMessageEvent(
      ts,
      text,
      {
        teamId = TEAM_ID,
        channel = CONVERSATION_ID,
        channelType = "im",
        threadTs = null,
        subtype = null,
        authorizationUserId = OTHER_AUTHORIZED_ID,
      } = {},
    ) {
      const ws = activeSocket;
      if (!ws || ws.readyState !== ws.OPEN) {
        return Promise.reject(new Error("Socket Mode connection is not open"));
      }
      const envelopeId = `realtime-envelope-${Date.now()}-${Math.random()}`;
      const waiter = deferred();
      ackWaiters.set(envelopeId, waiter);
      ws.send(JSON.stringify({
        envelope_id: envelopeId,
        type: "events_api",
        payload: {
          team_id: teamId,
          // Slack documents this as one representative installation, not the
          // exhaustive set of viewers allowed to receive the workspace event.
          // A same-team event must therefore survive even when this entry names
          // another installed user rather than the token's current viewer.
          authorizations: [{ user_id: authorizationUserId }],
          event: {
            type: "message",
            team: teamId,
            channel,
            channel_type: channelType,
            user: SENDER_ID,
            ts,
            text,
            ...(threadTs ? { thread_ts: threadTs } : {}),
            ...(subtype ? { subtype } : {}),
          },
        },
      }));
      return waiter.promise;
    },
    count(method, channel = null) {
      return calls.filter(
        (call) =>
          call.method === method &&
          (channel == null || call.channel === channel),
      ).length;
    },
    socketCount() {
      return socketConnections;
    },
    releaseOpen() {
      if (openReleased) return;
      openReleased = true;
      openGate.resolve();
    },
    async close() {
      if (!openReleased) {
        openReleased = true;
        openGate.resolve();
      }
      nextHistoryHold?.release.resolve();
      activeHistoryHold?.release.resolve();
      nextInfoHold?.release.resolve();
      activeInfoHold?.release.resolve();
      for (const hold of channelHolds) hold.release.resolve();
      for (const ws of socketServer.clients) {
        try {
          ws.terminate();
        } catch {
          // Best-effort teardown after the isolated report-viewer is gone.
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

async function checkListedChannelFirstAlert(channelId, name, source) {
  const listedText = `<@${VIEWER_ID}> first message from the quiet channel`;
  const listedTs = mock.armChannelUnread(channelId, listedText);
  const listedHold = mock.holdChannelRead(channelId, "conversations.info");
  const listedDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === `slack:${channelId}` &&
      message.notification?.raw?.latestTs === listedTs,
    DELTA_DEADLINE_MS,
  );
  const [listedAck, listedDelta, listedHeld] = await Promise.all([
    outcome(mock.sendMessageEvent(listedTs, listedText, {
      channel: channelId,
      channelType: "channel",
      authorizationUserId: VIEWER_ID,
    }), 1_000, "listed channel Socket ACK"),
    outcome(listedDeltaPromise, DELTA_DEADLINE_MS, "listed channel delta"),
    outcome(listedHold.started, DELTA_DEADLINE_MS, "listed channel info hold"),
  ]);
  const listedCard = listedDelta.value?.notification;
  const listedSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  check(
    `the first channel alert uses its ${source} listing name before target REST returns`,
    listedAck.error == null && listedDelta.error == null && listedHeld.error == null &&
      !listedHold.released &&
      listedCard?.title === `#${name}` &&
      listedCard?.raw?.name === name &&
      listedCard?.raw?.socketProvisional === true &&
      listedDelta.value?.alert?.toast === true &&
      listedSnapshot.notifications?.find((card) => card.id === channelId)
        ?.title === `#${name}`,
    JSON.stringify({
      ackError: listedAck.error?.message || null,
      deltaError: listedDelta.error?.message || null,
      holdError: listedHeld.error?.message || null,
      title: listedCard?.title,
      name: listedCard?.raw?.name,
      alert: listedDelta.value?.alert || null,
    }),
  );
  listedHold.release();
  await waitUntil(
    () => client.entities.get(`slack:${channelId}`)?.rawAuthoritative === true,
    DELTA_DEADLINE_MS,
    "listed channel authoritative completion",
  );
}

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    // Local Slack mocks normally put the shared rate pacer in pass-through
    // mode. Force its production queues here: the fast lane must stay prompt
    // while a background full sweep is genuinely in flight.
    REPORT_VIEWER_SLACK_PACER_FAST: "0",
    // Keep autonomous retry/floor reads out of the short measured window. The
    // Socket hello, explicit GET, and event are the only refresh triggers.
    SLACK_NOTIF_RETRY_BASE_MS: "60000",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
    SLACK_REVALIDATE_FLOOR_MS: "1",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
  });

  const coldSnapshotCallsBefore = mock.calls.length;
  const coldSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  );
  const coldSnapshotBody = await coldSnapshot.json();
  check(
    "a missing widget snapshot fails promptly without starting a Slack read",
    coldSnapshot.status === 409 &&
      // The HTTP kit's envelope (4.5b), its sentence kept.
      coldSnapshotBody.ok === false &&
      coldSnapshotBody.code === "snapshot_not_ready" &&
      coldSnapshotBody.error === "Slack notification snapshot is not ready." &&
      mock.calls.length === coldSnapshotCallsBefore,
    JSON.stringify({
      status: coldSnapshot.status,
      body: coldSnapshotBody,
      slackCalls: `${coldSnapshotCallsBefore}->${mock.calls.length}`,
    }),
  );

  // bootNotifServer neutralizes credentials on its first process. Restart with
  // probe-only credentials so the production server opens the held local
  // Socket Mode connection; all state/worktrees remain in the harness tmp dir.
  await harness.restart({
    SLACK_API_TOKEN: USER_TOKEN,
    SLACK_APP_TOKEN: APP_TOKEN,
  });

  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-realtime-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  check(
    "unified Slack subscriber starts with an empty snapshot",
    !client.entities.has(`slack:${CONVERSATION_ID}`),
  );

  const catchupTs = mock.armUnread();
  // Establish only the credential-scoped viewer identity. This is one
  // auth.test call and deliberately does not run notification reconstruction;
  // the event below must succeed through its exact-target lane alone.
  const status = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/messages/status`,
  ).then((response) => response.json());
  check(
    "message status establishes the Socket target identity without a broad read",
    status.configured === true && mock.count("users.conversations") === 0,
    JSON.stringify({ configured: status.configured, calls: mock.calls.map((call) => call.method) }),
  );

  const expectedId = `slack:${CONVERSATION_ID}`;
  const catchupDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === catchupTs &&
      message.removed !== true,
    DELTA_DEADLINE_MS,
  );

  // Only now can apps.connections.open complete. Hello launches one bounded
  // rotating catch-up, never a broad reconstruction. Let it settle first so
  // the next measured delta can only come from the Socket exact-target lane.
  mock.releaseOpen();

  let socket = null;
  let catchupDelta = null;
  let deliveryError = null;
  try {
    socket = await Promise.race([
      mock.socketConnected,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Socket Mode connection timed out")), DELTA_DEADLINE_MS),
      ),
    ]);
    catchupDelta = await catchupDeltaPromise;
    // The catch-up observed activity newer than this generation's ready
    // baseline, so the normal correctness guard replaces that generation.
    // Send the measured event on the replacement, not the retiring socket.
    await waitUntil(
      () => mock.socketCount() >= 2,
      DELTA_DEADLINE_MS,
      "Socket replacement after hello catch-up",
    );
  } catch (error) {
    deliveryError = error;
  }
  const initialText = `<@${SENDER_ID}> shared the initial delivery`;
  const initialSummary = "@Realtime Sender shared the initial delivery";
  const messageTs = mock.armUnread(initialText);
  const initialInfoHold = mock.holdNextInfo();
  const initialEventCallIndex = mock.calls.length;
  const initialEventMessageIndex = client.messages.length;
  const startedAt = Date.now();
  const deltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === messageTs &&
      message.notification?.raw?.socketProvisional === true &&
      message.removed !== true,
    DELTA_DEADLINE_MS,
  );
  let delta = null;
  if (!deliveryError) {
    const [ackResult, deltaResult, infoHoldResult] = await Promise.all([
      outcome(
        mock.sendMessageEvent(messageTs, initialText, {
          authorizationUserId: VIEWER_ID,
        }),
        1_000,
        "initial viewer-authorized Socket ACK",
      ),
      outcome(deltaPromise, DELTA_DEADLINE_MS, "initial provisional Socket delta"),
      outcome(initialInfoHold.started, DELTA_DEADLINE_MS, "initial target info hold"),
    ]);
    delta = deltaResult.value;
    deliveryError = ackResult.error || deltaResult.error || infoHoldResult.error;
  }
  const elapsedMs = Date.now() - startedAt;
  const entity = client.entities.get(expectedId);

  check(
    "report-viewer opened the fully local Socket Mode websocket",
    Boolean(socket) && Boolean(catchupDelta),
    deliveryError?.message || "",
  );
  check(
    "viewer-authorized Socket event reaches the unified subscriber before REST",
    Boolean(delta) &&
      entity?.state === "unread" &&
      entity?.raw?.latestTs === messageTs &&
      entity?.raw?.socketProvisional === true &&
      entity?.rawAuthoritative === false &&
      initialInfoHold.released === false &&
      elapsedMs < DELTA_DEADLINE_MS,
    JSON.stringify({
      elapsedMs,
      error: deliveryError?.message || null,
      id: entity?.id || null,
      state: entity?.state || null,
      latestTs: entity?.raw?.latestTs || null,
      provisional: entity?.raw?.socketProvisional || false,
      rawAuthoritative: entity?.rawAuthoritative,
    }),
  );
  check(
    "the live DM delta carries the normal action alert",
    delta?.alert?.toast === true &&
      delta?.alert?.os === true &&
      entity?.priority === "action",
    JSON.stringify({ alert: delta?.alert || null, priority: entity?.priority || null }),
  );

  const provisionalSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  check(
    "the Slack widget can read the provisional card while exact REST is blocked",
    initialInfoHold.released === false &&
      provisionalSnapshot.notifications?.find(
        (notification) => notification.id === CONVERSATION_ID,
      )?.latestTs === messageTs,
    JSON.stringify(provisionalSnapshot.notifications || []),
  );
  check(
    "the first provisional summary resolves a cached mention before target REST",
    initialInfoHold.released === false &&
      delta?.notification?.raw?.summary === initialSummary &&
      delta?.notification?.body?.includes(initialSummary) &&
      provisionalSnapshot.notifications?.find((card) => card.id === CONVERSATION_ID)
        ?.summary === initialSummary,
    JSON.stringify({
      body: delta?.notification?.body,
      summary: delta?.notification?.raw?.summary,
    }),
  );
  // The DM peer (the sender) is already in the profile cache, so the very first
  // provisional card is titled "@peer" — it must NOT flash "Direct message" and
  // then switch to the name once the target REST info read lands.
  check(
    "the first provisional DM card is titled with the cached peer name, not the placeholder",
    initialInfoHold.released === false &&
      delta?.notification?.title === "@Realtime Sender" &&
      provisionalSnapshot.notifications?.find((card) => card.id === CONVERSATION_ID)
        ?.title === "@Realtime Sender",
    JSON.stringify({
      deltaTitle: delta?.notification?.title,
      snapshotTitle: provisionalSnapshot.notifications?.find(
        (card) => card.id === CONVERSATION_ID,
      )?.title,
    }),
  );

  const replayAck = await outcome(
    mock.sendMessageEvent(messageTs, initialText, {
      authorizationUserId: VIEWER_ID,
    }),
    1_000,
    "replayed viewer-authorized Socket ACK",
  );
  await sleep(100);
  const alertingInitialDeltas = client.messages
    .slice(initialEventMessageIndex)
    .filter(
      (message) =>
        message.type === "delta" &&
        message.notification?.id === expectedId &&
        message.notification?.raw?.latestTs === messageTs &&
        message.alert?.toast === true,
    );
  check(
    "a replayed Socket envelope does not alert twice",
    replayAck.error == null && alertingInitialDeltas.length === 1,
    JSON.stringify({
      ackError: replayAck.error?.message || null,
      alertingDeltas: alertingInitialDeltas.length,
    }),
  );

  const correctionPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === messageTs &&
      message.notification?.raw?.socketProvisional !== true &&
      message.notification?.rawAuthoritative === true &&
      message.removed !== true,
    DELTA_DEADLINE_MS,
  );
  initialInfoHold.release();
  const correction = await outcome(
    correctionPromise,
    DELTA_DEADLINE_MS,
    "initial authoritative REST correction",
  );
  check(
    "exact REST silently promotes the same activity to authoritative metadata",
    correction.error == null &&
      correction.value?.alert == null &&
      client.entities.get(expectedId)?.raw?.socketProvisional !== true &&
      client.entities.get(expectedId)?.rawAuthoritative === true,
    JSON.stringify({
      error: correction.error?.message || null,
      alert: correction.value?.alert || null,
      raw: client.entities.get(expectedId)?.raw || null,
      rawAuthoritative: client.entities.get(expectedId)?.rawAuthoritative,
    }),
  );

  const eventMethods = new Set(
    mock.calls.slice(initialEventCallIndex).map((call) => call.method),
  );
  check(
    "the asynchronous correction used only exact-target notification methods",
    ["auth.test", "conversations.info", "conversations.history"].every(
      (method) => eventMethods.has(method),
    ) && !eventMethods.has("users.conversations"),
    JSON.stringify([...eventMethods]),
  );

  // Let the exact-target bookkeeping settle before measuring a noise event's
  // strict zero-call contract.
  await sleep(250);
  const foreignCallsBefore = mock.calls.length;
  const foreignMessagesBefore = client.messages.length;
  const foreignTs = `${Math.floor(Date.now() / 1000) + 30}.999999`;
  const foreignAck = await outcome(
    mock.sendMessageEvent(foreignTs, "Foreign workspace event", {
      teamId: "TFOREIGNREALTIME",
    }),
    1_000,
    "foreign-team Socket ACK",
  );
  await sleep(150);
  const foreignMessages = client.messages.slice(foreignMessagesBefore);
  check(
    "a foreign-team envelope is ACKed but cannot trigger viewer reads or deltas",
    foreignAck.error == null &&
      mock.calls.length === foreignCallsBefore &&
      !foreignMessages.some(
        (message) => message.notification?.raw?.latestTs === foreignTs,
      ),
    JSON.stringify({
      ackError: foreignAck.error?.message || null,
      calls: `${foreignCallsBefore}->${mock.calls.length}`,
      messages: foreignMessages.length,
    }),
  );

  const noiseCallsBefore = mock.calls.length;
  const noiseMessagesBefore = client.messages.length;
  const noiseTs = `${Math.floor(Date.now() / 1000) + 31}.999998`;
  const noiseAck = await outcome(
    mock.sendMessageEvent(noiseTs, "joined the channel", {
      subtype: "channel_join",
    }),
    1_000,
    "structural-noise Socket ACK",
  );
  await sleep(150);
  const noiseMessages = client.messages.slice(noiseMessagesBefore);
  check(
    "a structural Slack event is ACKed without notification REST fan-out",
    noiseAck.error == null &&
      mock.calls.length === noiseCallsBefore &&
      !noiseMessages.some(
        (message) => message.notification?.raw?.latestTs === noiseTs,
      ),
    JSON.stringify({
      ackError: noiseAck.error?.message || null,
      calls: `${noiseCallsBefore}->${mock.calls.length}`,
      messages: noiseMessages.length,
    }),
  );

  // Prime the cheap revalidation floor while v1 is current. The final legacy
  // endpoint read below will then be a pure cache observation (and we assert it
  // makes zero mock Slack calls), so it cannot hide a stale-cache downgrade by
  // silently repairing it from upstream first.
  const infoCallsBeforePrime = mock.calls.filter(
    (call) => call.method === "conversations.info",
  ).length;
  let primedCache = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    primedCache = await fetch(
      `http://127.0.0.1:${harness.port}/api/slack/notifications`,
    ).then((response) => response.json());
    const infoCallsNow = mock.calls.filter(
      (call) => call.method === "conversations.info",
    ).length;
    if (infoCallsNow > infoCallsBeforePrime) break;
    // The first GET can legitimately join the tail of the hello-triggered full
    // refresh whose delta arrived just before it settled. Retry until a cheap
    // revalidation call proves the final cache read below will stay cache-only.
    await sleep(25);
  }
  const infoCallsAfterPrime = mock.calls.filter(
    (call) => call.method === "conversations.info",
  ).length;
  check(
    "the v1 cache is established before the overlap race",
    primedCache.notifications?.find((notification) => notification.id === CONVERSATION_ID)
      ?.latestTs === messageTs && infoCallsAfterPrime > infoCallsBeforePrime,
    JSON.stringify({
      notifications: primedCache.notifications || [],
      infoCalls: `${infoCallsBeforePrime}->${infoCallsAfterPrime}`,
    }),
  );

  // Invalidate without changing policy or reading Slack. The ensuing GET must
  // launch a real full reconstruction even though the normal cache TTL is 60s.
  const invalidated = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "CREALTIMEFORCE", level: "all", name: "probe" }),
    },
  );
  check(
    "probe invalidated the Slack cache without changing notification policy",
    invalidated.ok,
    `status=${invalidated.status}`,
  );

  const staleHistory = mock.holdNextHistory();
  const listCallsBeforeSweep = mock.count("users.conversations");
  const staleSweepPromise = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  ).then(async (response) => ({
    ok: response.ok,
    status: response.status,
    json: await response.json(),
  }));
  const held = await outcome(
    staleHistory.started,
    DELTA_DEADLINE_MS,
    "stale full-sweep conversations.history",
  );
  const listCallsAtHold = mock.count("users.conversations");
  check(
    "a full sweep is held on a captured v1 history response",
    held.error == null &&
      held.value?.messageTs === messageTs &&
      listCallsAtHold === listCallsBeforeSweep + 1,
    JSON.stringify({
      error: held.error?.message || null,
      heldTs: held.value?.messageTs || null,
      expectedTs: messageTs,
      listCalls: `${listCallsBeforeSweep}->${listCallsAtHold}`,
    }),
  );

  // Advance upstream only after the full sweep captured v1. This Socket event's
  // authorizations entry intentionally names another installation in the SAME
  // team. Slack says the entry is representative rather than exhaustive, so the
  // current viewer must not filter the event out on that field.
  const secondText = "Targeted v2 bypasses the stale full sweep";
  const secondTs = mock.armUnread(secondText);
  const eventCallIndex = mock.calls.length;
  const eventMessageIndex = client.messages.length;
  const targetedStartedAt = Date.now();
  const secondDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === secondTs,
    TARGETED_DELTA_DEADLINE_MS,
  );
  const [ackResult, secondDeltaResult] = await Promise.all([
    outcome(mock.sendMessageEvent(secondTs, secondText), 1_000, "Socket event ACK"),
    outcome(
      secondDeltaPromise,
      TARGETED_DELTA_DEADLINE_MS + 200,
      "targeted v2 notification delta",
    ),
  ]);
  const targetedElapsedMs = Date.now() - targetedStartedAt;
  const callsBeforeRelease = mock.calls.slice(eventCallIndex);
  const listCallsBeforeRelease = mock.count("users.conversations");
  const secondEntity = client.entities.get(expectedId);

  check(
    "same-team Socket event is ACKed and publishes v2 before the stale sweep is released",
    ackResult.error == null &&
      secondDeltaResult.error == null &&
      staleHistory.released === false &&
      secondEntity?.state === "unread" &&
      secondEntity?.raw?.latestTs === secondTs &&
      targetedElapsedMs < TARGETED_DELTA_DEADLINE_MS,
    JSON.stringify({
      ackError: ackResult.error?.message || null,
      deltaError: secondDeltaResult.error?.message || null,
      released: staleHistory.released,
      elapsedMs: targetedElapsedMs,
      latestTs: secondEntity?.raw?.latestTs || null,
    }),
  );
  check(
    "targeted delivery reads only the affected conversation before publishing",
    listCallsBeforeRelease === listCallsAtHold &&
      callsBeforeRelease.some(
        (call) =>
          call.method === "conversations.info" && call.channel === CONVERSATION_ID,
      ) &&
      callsBeforeRelease.some(
        (call) =>
          call.method === "conversations.history" && call.channel === CONVERSATION_ID,
      ) &&
      !callsBeforeRelease.some((call) => call.method === "users.conversations"),
    JSON.stringify({
      listCalls: `${listCallsAtHold}->${listCallsBeforeRelease}`,
      calls: callsBeforeRelease.map((call) => `${call.method}:${call.channel || ""}`),
    }),
  );
  check(
    "the targeted v2 delta carries the normal action alert",
    secondDeltaResult.value?.alert?.toast === true &&
      secondDeltaResult.value?.alert?.os === true &&
      secondEntity?.priority === "action",
    JSON.stringify({
      alert: secondDeltaResult.value?.alert || null,
      priority: secondEntity?.priority || null,
    }),
  );

  const snapshotCallsBefore = mock.calls.length;
  const snapshotStartedAt = Date.now();
  const widgetSnapshot = await outcome(
    fetch(
      `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
    ).then(async (response) => ({
      ok: response.ok,
      status: response.status,
      json: await response.json(),
    })),
    750,
    "targeted legacy-widget snapshot",
  );
  const snapshotElapsedMs = Date.now() - snapshotStartedAt;
  const snapshotCallsAfter = mock.calls.length;
  const widgetCard = widgetSnapshot.value?.json?.notifications?.find(
    (notification) => notification.id === CONVERSATION_ID,
  );
  check(
    "the legacy widget reads targeted v2 without joining its older full-sweep GET",
    widgetSnapshot.error == null &&
      widgetSnapshot.value?.ok === true &&
      staleHistory.released === false &&
      widgetCard?.latestTs === secondTs &&
      snapshotElapsedMs < 750 &&
      snapshotCallsAfter === snapshotCallsBefore,
    JSON.stringify({
      error: widgetSnapshot.error?.message || null,
      status: widgetSnapshot.value?.status || null,
      released: staleHistory.released,
      elapsedMs: snapshotElapsedMs,
      latestTs: widgetCard?.latestTs || null,
      slackCalls: `${snapshotCallsBefore}->${snapshotCallsAfter}`,
    }),
  );

  // Now let the older reconstruction return its captured v1. Neither the source
  // cache nor the unified store may move backward after a newer targeted publish.
  staleHistory.release();
  const staleSweep = await outcome(
    staleSweepPromise,
    DELTA_DEADLINE_MS,
    "stale full-sweep completion",
  );
  await sleep(100);
  const mockCallsBeforeCacheRead = mock.calls.length;
  const afterStale = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const mockCallsAfterCacheRead = mock.calls.length;
  const legacyAfterStale = afterStale.notifications?.find(
    (notification) => notification.id === CONVERSATION_ID,
  );
  const messagesAfterEvent = client.messages.slice(eventMessageIndex);
  const downgraded = messagesAfterEvent.some(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === expectedId &&
      (message.removed === true ||
        message.notification?.state === "resolved-upstream" ||
        message.notification?.raw?.latestTs === messageTs),
  );
  check(
    "the stale full sweep cannot downgrade the targeted v2 cache or unified card",
    staleSweep.error == null &&
      staleSweep.value?.ok === true &&
      mockCallsAfterCacheRead === mockCallsBeforeCacheRead &&
      legacyAfterStale?.latestTs === secondTs &&
      client.entities.get(expectedId)?.raw?.latestTs === secondTs &&
      !downgraded,
    JSON.stringify({
      sweepError: staleSweep.error?.message || null,
      sweepStatus: staleSweep.value?.status || null,
      cacheReadSlackCalls: `${mockCallsBeforeCacheRead}->${mockCallsAfterCacheRead}`,
      legacyTs: legacyAfterStale?.latestTs || null,
      unifiedTs: client.entities.get(expectedId)?.raw?.latestTs || null,
      downgraded,
    }),
  );

  // conversations.info and conversations.history are separate Slack replicas.
  // Info may expose v3 first; that proves visibility but cannot complete the
  // notification decision with a stale v2 history slice. The target lane must
  // retry history and publish v3 without falling back to a full list sweep.
  const laggedHistoryServed = mock.lagNextHistory();
  const thirdText = "Targeted v3 survives Slack history replica lag";
  const thirdTs = mock.armUnread(thirdText);
  const laggedCallsBefore = mock.calls.length;
  const thirdDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === thirdTs,
    2_000,
  );
  const laggedStartedAt = Date.now();
  const [thirdAck, firstLaggedHistory, thirdDelta] = await Promise.all([
    outcome(mock.sendMessageEvent(thirdTs, thirdText), 1_000, "lagged-history ACK"),
    outcome(laggedHistoryServed, 1_000, "stale target history response"),
    outcome(thirdDeltaPromise, 2_200, "history-retry v3 delta"),
  ]);
  const laggedElapsedMs = Date.now() - laggedStartedAt;
  const laggedCalls = mock.calls.slice(laggedCallsBefore);
  const laggedHistoryCalls = laggedCalls.filter(
    (call) =>
      call.method === "conversations.history" &&
      call.channel === CONVERSATION_ID,
  );
  check(
    "info visibility cannot complete a target until history reaches the Socket event",
    thirdAck.error == null &&
      firstLaggedHistory.error == null &&
      thirdDelta.error == null &&
      laggedElapsedMs < 2_000 &&
      laggedHistoryCalls.length === 2 &&
      !laggedCalls.some((call) => call.method === "users.conversations") &&
      client.entities.get(expectedId)?.raw?.latestTs === thirdTs &&
      client.entities.get(expectedId)?.raw?.summary === thirdText,
    JSON.stringify({
      ackError: thirdAck.error?.message || null,
      historyError: firstLaggedHistory.error?.message || null,
      deltaError: thirdDelta.error?.message || null,
      elapsedMs: laggedElapsedMs,
      histories: laggedHistoryCalls.length,
      calls: laggedCalls.map((call) => `${call.method}:${call.channel || ""}`),
      latestTs: client.entities.get(expectedId)?.raw?.latestTs || null,
    }),
  );

  // Socket envelopes are app-scoped. A representative authorization naming a
  // different installer is accepted for exact REST proof, but it must not mutate
  // this viewer's durable activity/thread state unless that proof succeeds.
  const inaccessibleThreadTs = `${Math.floor(Date.now() / 1000) - 60}.000700`;
  const inaccessibleReplyTs = `${Math.floor(Date.now() / 1000) + 60}.000800`;
  const inaccessibleCardId =
    `slack:${INACCESSIBLE_CONVERSATION_ID}:${inaccessibleThreadTs}`;
  const inaccessibleInfoBefore = mock.count(
    "conversations.info",
    INACCESSIBLE_CONVERSATION_ID,
  );
  const inaccessibleAck = await outcome(
    mock.sendMessageEvent(
      inaccessibleReplyTs,
      "Same-team activity belonging to another installation",
      {
        channel: INACCESSIBLE_CONVERSATION_ID,
        threadTs: inaccessibleThreadTs,
        subtype: "thread_broadcast",
      },
    ),
    1_000,
    "ambiguous inaccessible Socket ACK",
  );
  const inaccessibleProofs = await outcome(
    waitUntil(
      () =>
        mock.count("conversations.info", INACCESSIBLE_CONVERSATION_ID) >=
        inaccessibleInfoBefore + 4,
      TARGETED_DELTA_DEADLINE_MS,
      "ambiguous inaccessible REST proof attempts",
    ),
    TARGETED_DELTA_DEADLINE_MS + 100,
    "ambiguous inaccessible REST proof attempts",
  );
  // Wait past the backoff a fifth proof would use. This pins the bound itself,
  // rather than merely observing that the first four attempts happened.
  await sleep(1_350);
  const inaccessibleInfoAfter = mock.count(
    "conversations.info",
    INACCESSIBLE_CONVERSATION_ID,
  );
  check(
    "an unproved same-team event is ACKed but cannot birth a viewer notification",
    inaccessibleAck.error == null &&
      inaccessibleProofs.error == null &&
      inaccessibleInfoAfter === inaccessibleInfoBefore + 4 &&
      !client.entities.has(inaccessibleCardId) &&
      !client.entities.has(`slack:${INACCESSIBLE_CONVERSATION_ID}`),
    JSON.stringify({
      ackError: inaccessibleAck.error?.message || null,
      proofError: inaccessibleProofs.error?.message || null,
      infoCalls:
        `${inaccessibleInfoBefore}->${inaccessibleInfoAfter}`,
      threadCard: client.entities.get(inaccessibleCardId) || null,
      parentCard: client.entities.get(`slack:${INACCESSIBLE_CONVERSATION_ID}`) || null,
    }),
  );

  // The exact-target lane gives up after its proof attempts: it says so (kind
  // only, never the conversation id) and counts it for the operator view.
  const gaveUpLines = () =>
    harness.logs().split("\n").filter((line) => line.includes("Slack Socket event target gave up after"));
  const targetsGaveUp = async () =>
    (await fetch(`http://127.0.0.1:${harness.port}/api/slack/messages/status`).then((r) => r.json()))
      .socketDelivery?.process?.targetsGaveUp;
  const firstGiveUpLines = gaveUpLines();
  const firstGiveUpCount = await targetsGaveUp();
  check(
    "a target that exhausts its proof attempts is logged once by kind (no conversation id) and counted",
    firstGiveUpLines.length === 1 &&
      firstGiveUpLines[0].includes("gave up after 4 proof attempts (channel thread)") &&
      !firstGiveUpLines[0].includes(INACCESSIBLE_CONVERSATION_ID) &&
      !firstGiveUpLines[0].includes(inaccessibleThreadTs) &&
      firstGiveUpCount === 1,
    JSON.stringify({ lines: firstGiveUpLines, targetsGaveUp: firstGiveUpCount }),
  );

  // A newer event for the same target arrives while the last proof attempt is
  // in flight: the exhausted attempt is superseded, not a give-up. Only the
  // newer event's own exhaustion is logged and counted.
  const supersededThreadTs = `${Math.floor(Date.now() / 1000) - 50}.000710`;
  const supersededInfoBefore = mock.count("conversations.info", INACCESSIBLE_CONVERSATION_ID);
  const supersededFirstAck = await outcome(
    mock.sendMessageEvent(
      `${Math.floor(Date.now() / 1000) + 70}.000810`,
      "Another installation's thread, first event",
      {
        channel: INACCESSIBLE_CONVERSATION_ID,
        threadTs: supersededThreadTs,
        subtype: "thread_broadcast",
      },
    ),
    1_000,
    "superseded first Socket ACK",
  );
  const supersededThreeProofs = await outcome(
    waitUntil(
      () =>
        mock.count("conversations.info", INACCESSIBLE_CONVERSATION_ID) >=
        supersededInfoBefore + 3,
      TARGETED_DELTA_DEADLINE_MS,
      "superseded first three proof attempts",
    ),
    TARGETED_DELTA_DEADLINE_MS + 100,
    "superseded first three proof attempts",
  );
  // The fourth attempt waits out a backoff; hold it once it starts.
  const lastAttemptHold = mock.holdNextInfo({ channel: INACCESSIBLE_CONVERSATION_ID });
  const lastAttemptStarted = await outcome(
    lastAttemptHold.started,
    TARGETED_DELTA_DEADLINE_MS,
    "superseded fourth proof attempt",
  );
  const supersededSecondAck = await outcome(
    mock.sendMessageEvent(
      `${Math.floor(Date.now() / 1000) + 71}.000811`,
      "Another installation's thread, newer event",
      {
        channel: INACCESSIBLE_CONVERSATION_ID,
        threadTs: supersededThreadTs,
        subtype: "thread_broadcast",
      },
    ),
    1_000,
    "superseded newer Socket ACK",
  );
  lastAttemptHold.release();
  const supersededAllProofs = await outcome(
    waitUntil(
      () =>
        mock.count("conversations.info", INACCESSIBLE_CONVERSATION_ID) >=
        supersededInfoBefore + 8,
      TARGETED_DELTA_DEADLINE_MS * 2,
      "the newer event's four proof attempts",
    ),
    TARGETED_DELTA_DEADLINE_MS * 2 + 100,
    "the newer event's four proof attempts",
  );
  await sleep(1_350);
  const supersededLines = gaveUpLines().slice(firstGiveUpLines.length);
  const supersededCount = await targetsGaveUp();
  check(
    "a superseded last attempt is not a give-up; the newer event's exhaustion is (one line, one count)",
    supersededFirstAck.error == null &&
      supersededThreeProofs.error == null &&
      lastAttemptStarted.error == null &&
      supersededSecondAck.error == null &&
      supersededAllProofs.error == null &&
      mock.count("conversations.info", INACCESSIBLE_CONVERSATION_ID) === supersededInfoBefore + 8 &&
      supersededLines.length === 1 &&
      supersededLines[0].includes("gave up after 4 proof attempts (channel thread)") &&
      supersededCount === 2 &&
      !client.entities.has(`slack:${INACCESSIBLE_CONVERSATION_ID}:${supersededThreadTs}`),
    JSON.stringify({
      errors: [
        supersededFirstAck.error?.message,
        supersededThreeProofs.error?.message,
        lastAttemptStarted.error?.message,
        supersededSecondAck.error?.message,
        supersededAllProofs.error?.message,
      ].filter(Boolean),
      infoCalls: `${supersededInfoBefore}->${mock.count("conversations.info", INACCESSIBLE_CONVERSATION_ID)}`,
      lines: supersededLines,
      targetsGaveUp: supersededCount,
    }),
  );

  // A legitimate event can be read in Slack during the few milliseconds before
  // its target REST request returns. The immediate card is still useful, but the
  // authoritative read cursor must retract it without a second alert.
  const readRaceText = "Read while exact target is in flight";
  const readRaceTs = mock.armUnread(readRaceText);
  const readRaceInfoHold = mock.holdNextInfo();
  const readRaceMessageIndex = client.messages.length;
  const readRaceProvisional = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === readRaceTs &&
      message.notification?.raw?.socketProvisional === true &&
      message.removed !== true,
    DELTA_DEADLINE_MS,
  );
  const [readRaceAck, readRaceCard, readRaceHeld] = await Promise.all([
    outcome(
      mock.sendMessageEvent(readRaceTs, readRaceText, {
        authorizationUserId: VIEWER_ID,
      }),
      1_000,
      "read-race Socket ACK",
    ),
    outcome(readRaceProvisional, DELTA_DEADLINE_MS, "read-race provisional card"),
    outcome(readRaceInfoHold.started, DELTA_DEADLINE_MS, "read-race info hold"),
  ]);
  mock.markCurrentRead();
  const readRaceRetraction = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === readRaceTs &&
      message.notification?.state === "resolved-upstream",
    DELTA_DEADLINE_MS,
  );
  readRaceInfoHold.release();
  const readRaceResolved = await outcome(
    readRaceRetraction,
    DELTA_DEADLINE_MS,
    "read-race authoritative retraction",
  );
  const readRaceSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const readRaceAlerts = client.messages
    .slice(readRaceMessageIndex)
    .filter(
      (message) =>
        message.type === "delta" &&
        message.notification?.id === expectedId &&
        message.notification?.raw?.latestTs === readRaceTs &&
        message.alert?.toast === true,
    );
  check(
    "authoritative read-through retracts a provisional Socket card silently",
    readRaceAck.error == null &&
      readRaceCard.error == null &&
      readRaceHeld.error == null &&
      readRaceResolved.error == null &&
      readRaceResolved.value?.alert == null &&
      readRaceAlerts.length === 1 &&
      !readRaceSnapshot.notifications?.some(
        (notification) => notification.id === CONVERSATION_ID,
      ),
    JSON.stringify({
      ackError: readRaceAck.error?.message || null,
      cardError: readRaceCard.error?.message || null,
      holdError: readRaceHeld.error?.message || null,
      resolveError: readRaceResolved.error?.message || null,
      alertingDeltas: readRaceAlerts.length,
      widgetCards: readRaceSnapshot.notifications || [],
    }),
  );

  const postRetractionMessageIndex = client.messages.length;
  const postRetractionReplay = await outcome(
    mock.sendMessageEvent(readRaceTs, readRaceText, {
      authorizationUserId: VIEWER_ID,
    }),
    1_000,
    "post-retraction replay ACK",
  );
  await sleep(250);
  const postRetractionMessages = client.messages.slice(postRetractionMessageIndex);
  check(
    "a Socket retry after authoritative retraction cannot recreate or re-alert the card",
    postRetractionReplay.error == null &&
      client.entities.get(expectedId)?.state === "resolved-upstream" &&
      !postRetractionMessages.some(
        (message) =>
          message.type === "delta" &&
          message.notification?.id === expectedId &&
          message.notification?.raw?.latestTs === readRaceTs &&
          (message.notification?.state === "unread" || message.alert?.toast === true),
      ),
    JSON.stringify({
      ackError: postRetractionReplay.error?.message || null,
      state: client.entities.get(expectedId)?.state || null,
      deltas: postRetractionMessages.filter(
        (message) =>
          message.type === "delta" && message.notification?.id === expectedId,
      ),
    }),
  );

  // Listing names must outlive the unread-card set. This quiet channel exposes
  // its name ONLY in users.conversations, so neither conversations.info nor an
  // earlier notification can accidentally prime the name used by its first event.
  mock.addChannel(LISTED_CHANNEL_ID, "listed-channel", { nameInInfo: false });
  const listCallsBeforeNames = mock.count("users.conversations");
  await fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications/mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "CREALTIMEFORCE", level: "all", name: "probe" }),
  });
  const quietSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  ).then((response) => response.json());
  check(
    "a quiet channel is listed without creating a notification card",
    mock.count("users.conversations") > listCallsBeforeNames &&
      !quietSnapshot.notifications?.some((card) => card.id === LISTED_CHANNEL_ID) &&
      !client.entities.has(`slack:${LISTED_CHANNEL_ID}`),
    JSON.stringify({
      lists: `${listCallsBeforeNames}->${mock.count("users.conversations")}`,
      card: client.entities.get(`slack:${LISTED_CHANNEL_ID}`) || null,
    }),
  );

  await checkListedChannelFirstAlert(LISTED_CHANNEL_ID, "listed-channel", "notification");

  // The Messages API keeps its own list cache, but learned names must also be
  // available to Socket notifications without another notification list sweep.
  mock.addChannel(MESSAGES_CHANNEL_ID, "messages-channel", { nameInInfo: false });
  const messagesListCalls = mock.count("users.conversations");
  const messageConversations = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/messages/conversations?fresh=1`,
  ).then((response) => response.json());
  check(
    "Messages lists a quiet channel without a notification target read",
    messageConversations.conversations?.some((channel) => channel.id === MESSAGES_CHANNEL_ID) &&
      mock.count("users.conversations") === messagesListCalls + 1 &&
      mock.count("conversations.info", MESSAGES_CHANNEL_ID) === 0 &&
      !client.entities.has(`slack:${MESSAGES_CHANNEL_ID}`),
    JSON.stringify({
      conversations: messageConversations.conversations?.map((channel) => channel.id),
      lists: `${messagesListCalls}->${mock.count("users.conversations")}`,
      infoCalls: mock.count("conversations.info", MESSAGES_CHANNEL_ID),
    }),
  );
  await checkListedChannelFirstAlert(MESSAGES_CHANNEL_ID, "messages-channel", "Messages");

  // A channel first seen in an event genuinely has no cached name. Its exact
  // info response must repair the provisional card as soon as that response
  // arrives, independently of the slower unread-history enrichment.
  mock.addChannel(COLD_CHANNEL_ID, "cold-channel", { listed: false });
  const coldText = `<@${VIEWER_ID}> asked <@${COLD_MENTION_ID}> about a never-listed channel`;
  const coldSummary = "@Probe Viewer asked @Cold Mention about a never-listed channel";
  const coldTs = mock.armChannelUnread(COLD_CHANNEL_ID, coldText);
  const coldInfo = mock.holdChannelRead(COLD_CHANNEL_ID, "conversations.info");
  const coldHistory = mock.holdChannelRead(COLD_CHANNEL_ID, "conversations.history");
  const coldUserInfo = mock.holdUserInfo(COLD_MENTION_ID);
  const coldMessageIndex = client.messages.length;
  const coldDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
      message.notification?.raw?.latestTs === coldTs,
    DELTA_DEADLINE_MS,
  );
  const [coldAck, coldDelta, coldInfoHeld, coldUserHeld] = await Promise.all([
    outcome(mock.sendMessageEvent(coldTs, coldText, {
      channel: COLD_CHANNEL_ID,
      channelType: "channel",
      authorizationUserId: VIEWER_ID,
    }), 1_000, "cold channel Socket ACK"),
    outcome(coldDeltaPromise, DELTA_DEADLINE_MS, "cold channel provisional delta"),
    outcome(coldInfo.started, DELTA_DEADLINE_MS, "cold channel info hold"),
    outcome(coldUserInfo.started, DELTA_DEADLINE_MS, "cold mention user-info hold"),
  ]);
  const coldBefore = coldDelta.value?.notification;
  check(
    "a never-listed channel can deliver immediately while its name is unknown",
    coldAck.error == null && coldDelta.error == null && coldInfoHeld.error == null &&
      coldUserHeld.error == null &&
      coldBefore?.title === COLD_CHANNEL_ID &&
      coldBefore?.raw?.summary?.includes("@member") &&
      coldBefore?.raw?.socketProvisional === true &&
      coldDelta.value?.alert?.toast === true,
    JSON.stringify({
      ackError: coldAck.error?.message || null,
      deltaError: coldDelta.error?.message || null,
      holdError: coldInfoHeld.error?.message || null,
      userError: coldUserHeld.error?.message || null,
      title: coldBefore?.title,
    }),
  );
  const nameRepairPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
      message.notification?.title === "#cold-channel" &&
      message.notification?.raw?.latestTs === coldTs,
    DELTA_DEADLINE_MS,
  );
  coldInfo.release();
  const [nameRepair, coldHistoryHeld] = await Promise.all([
    outcome(nameRepairPromise, DELTA_DEADLINE_MS, "cold channel name repair"),
    outcome(coldHistory.started, DELTA_DEADLINE_MS, "cold channel history hold"),
  ]);
  const coldAfter = client.entities.get(`slack:${COLD_CHANNEL_ID}`);
  const coldSnapshotNamed = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const coldAlerts = client.messages.slice(coldMessageIndex).filter((message) =>
    message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
    (message.alert?.toast === true || message.alert?.os === true)
  );
  check(
    "conversations.info silently repairs a channel name before history completes",
    nameRepair.error == null && coldHistoryHeld.error == null &&
      !coldHistory.released &&
      coldAfter?.title === "#cold-channel" &&
      coldAfter?.raw?.name === "cold-channel" &&
      coldAfter?.raw?.socketProvisional === true &&
      coldAfter?.rawAuthoritative === false &&
      nameRepair.value?.alert == null && coldAlerts.length === 1 &&
      ["latestTs", "createdAt", "unreadCount", "mentionCount", "broadcastCount"]
        .every((key) => coldAfter?.raw?.[key] === coldBefore?.raw?.[key]) &&
      coldSnapshotNamed.notifications?.find((card) => card.id === COLD_CHANNEL_ID)
        ?.title === "#cold-channel",
    JSON.stringify({
      repairError: nameRepair.error?.message || null,
      historyError: coldHistoryHeld.error?.message || null,
      before: coldBefore?.raw,
      after: coldAfter?.raw,
      alert: nameRepair.value?.alert || null,
      alertingDeltas: coldAlerts.length,
    }),
  );

  const summaryRepairPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
      message.notification?.raw?.latestTs === coldTs &&
      message.notification?.raw?.summary === coldSummary,
    DELTA_DEADLINE_MS,
  );
  coldUserInfo.release();
  const summaryRepair = await outcome(
    summaryRepairPromise, DELTA_DEADLINE_MS, "cold mention summary repair",
  );
  const mentionedCard = client.entities.get(`slack:${COLD_CHANNEL_ID}`);
  const mentionedSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const mentionAlerts = client.messages.slice(coldMessageIndex).filter((message) =>
    message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
    (message.alert?.toast === true || message.alert?.os === true)
  );
  check(
    "a cold mention name repairs the preview before history without another alert",
    summaryRepair.error == null && !coldHistory.released &&
      mentionedCard?.raw?.summary === coldSummary &&
      mentionedCard?.body?.includes(coldSummary) &&
      mentionedCard?.title === "#cold-channel" &&
      mentionedCard?.raw?.socketProvisional === true &&
      mentionedCard?.rawAuthoritative === false &&
      summaryRepair.value?.alert == null && mentionAlerts.length === 1 &&
      ["latestTs", "createdAt", "unreadCount", "mentionCount", "broadcastCount"]
        .every((key) => mentionedCard?.raw?.[key] === coldBefore?.raw?.[key]) &&
      mentionedSnapshot.notifications?.find((card) => card.id === COLD_CHANNEL_ID)
        ?.summary === coldSummary,
    JSON.stringify({
      error: summaryRepair.error?.message || null,
      title: mentionedCard?.title,
      summary: mentionedCard?.raw?.summary,
      body: mentionedCard?.body,
      alertingDeltas: mentionAlerts.length,
    }),
  );

  // A slower profile response belongs to the event that requested it. A newer
  // event has its own preview and cannot be overwritten by that older decode.
  const lateText = `<@${VIEWER_ID}> asked <@${LATE_MENTION_ID}> in the older preview`;
  const lateTs = mock.armChannelUnread(COLD_CHANNEL_ID, lateText);
  const lateUserInfo = mock.holdUserInfo(LATE_MENTION_ID);
  const lateDeltaPromise = client.waitFor(
    (message) => message.type === "delta" &&
      message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
      message.notification?.raw?.latestTs === lateTs,
    DELTA_DEADLINE_MS,
  );
  const [lateAck, lateDelta, lateUserHeld] = await Promise.all([
    outcome(mock.sendMessageEvent(lateTs, lateText, {
      channel: COLD_CHANNEL_ID, channelType: "channel", authorizationUserId: VIEWER_ID,
    }), 1_000, "late mention event ACK"),
    outcome(lateDeltaPromise, DELTA_DEADLINE_MS, "late mention provisional delta"),
    outcome(lateUserInfo.started, DELTA_DEADLINE_MS, "late mention user-info hold"),
  ]);
  const newestText = `<@${VIEWER_ID}> asked <@${SENDER_ID}> in the newest preview`;
  const newestSummary = "@Probe Viewer asked @Realtime Sender in the newest preview";
  const newestTs = mock.armChannelUnread(COLD_CHANNEL_ID, newestText);
  const newestDeltaPromise = client.waitFor(
    (message) => message.type === "delta" &&
      message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
      message.notification?.raw?.latestTs === newestTs,
    DELTA_DEADLINE_MS,
  );
  const [newestAck, newestDelta] = await Promise.all([
    outcome(mock.sendMessageEvent(newestTs, newestText, {
      channel: COLD_CHANNEL_ID, channelType: "channel", authorizationUserId: VIEWER_ID,
    }), 1_000, "newest mention event ACK"),
    outcome(newestDeltaPromise, DELTA_DEADLINE_MS, "newest mention provisional delta"),
  ]);
  const afterNewestIndex = client.messages.length;
  lateUserInfo.release();
  const lateUserResponded = await outcome(
    lateUserInfo.responded, DELTA_DEADLINE_MS, "late mention user-info response",
  );
  await client.settle(150, 1_000);
  const newestCard = client.entities.get(`slack:${COLD_CHANNEL_ID}`);
  const lateOverwrites = client.messages.slice(afterNewestIndex).filter((message) =>
    message.type === "delta" &&
    message.notification?.id === `slack:${COLD_CHANNEL_ID}` &&
    (message.notification?.raw?.latestTs !== newestTs ||
      message.notification?.raw?.summary !== newestSummary || message.alert != null)
  );
  check(
    "a delayed mention lookup cannot overwrite or re-alert a newer Socket preview",
    [lateAck, lateDelta, lateUserHeld, newestAck, newestDelta, lateUserResponded]
      .every((result) => result.error == null) &&
      !coldHistory.released && lateOverwrites.length === 0 &&
      newestCard?.raw?.latestTs === newestTs &&
      newestCard?.raw?.summary === newestSummary &&
      newestCard?.raw?.socketProvisional === true &&
      newestCard?.rawAuthoritative === false,
    JSON.stringify({
      errors: [lateAck, lateDelta, lateUserHeld, newestAck, newestDelta, lateUserResponded]
        .map((result) => result.error?.message || null),
      latestTs: newestCard?.raw?.latestTs,
      summary: newestCard?.raw?.summary,
      lateOverwrites,
    }),
  );
  coldHistory.release();

  // --- Non-member channel suppression (the partner-acme class) ---------------
  // Slack delivers message events for channels the token can SEE, which is wider
  // than the channels the viewer JOINED. A plain channel message from a channel
  // absent from users.conversations must NOT birth a card or a REST enrichment;
  // only a direct ping (@you / @channel) still earns one.
  mock.addChannel(UNJOINED_CHANNEL_ID, "partner-acme", { listed: false });
  // A fresh broad read establishes the identity-scoped member set. partner-acme is
  // deliberately never listed, so the set proves the viewer is not a member.
  await outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications`)
      .then((response) => response.json()),
    DELTA_DEADLINE_MS,
    "member-set establishing broad read",
  );
  const unjoinedInfoBefore = mock.count("conversations.info", UNJOINED_CHANNEL_ID);
  const unjoinedMessageIndex = client.messages.length;
  const unjoinedText = "general chatter in a channel nobody here joined";
  const unjoinedTs = mock.armChannelUnread(UNJOINED_CHANNEL_ID, unjoinedText);
  const unjoinedAck = await outcome(
    mock.sendMessageEvent(unjoinedTs, unjoinedText, {
      channel: UNJOINED_CHANNEL_ID,
      channelType: "channel",
      authorizationUserId: VIEWER_ID,
    }),
    1_000,
    "unjoined channel Socket ACK",
  );
  // The ACK proves the frame's synchronous handler ran (publish + enqueue). The
  // settle then outlasts the 75ms event-target debounce, so a NON-suppressed
  // enqueue would have fired conversations.info by now.
  await client.settle(200, 1_000);
  const unjoinedDeltas = client.messages.slice(unjoinedMessageIndex).filter((message) =>
    message.notification?.id === `slack:${UNJOINED_CHANNEL_ID}`
  );
  const unjoinedSnapshot = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  check(
    "a plain message in a channel the viewer never joined builds no card",
    unjoinedAck.error == null &&
      unjoinedDeltas.length === 0 &&
      !client.entities.has(`slack:${UNJOINED_CHANNEL_ID}`) &&
      mock.count("conversations.info", UNJOINED_CHANNEL_ID) === unjoinedInfoBefore &&
      !unjoinedSnapshot.notifications?.some((card) => card.id === UNJOINED_CHANNEL_ID),
    JSON.stringify({
      ackError: unjoinedAck.error?.message || null,
      deltas: unjoinedDeltas.length,
      infoCalls: `${unjoinedInfoBefore}->${mock.count("conversations.info", UNJOINED_CHANNEL_ID)}`,
      inSnapshot: unjoinedSnapshot.notifications?.some((card) => card.id === UNJOINED_CHANNEL_ID),
    }),
  );

  // The same non-member channel keeps a card the moment it @-mentions the viewer.
  const pingText = `<@${VIEWER_ID}> can you take a look at the partner thread?`;
  const pingTs = mock.armChannelUnread(UNJOINED_CHANNEL_ID, pingText);
  const pingDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === `slack:${UNJOINED_CHANNEL_ID}` &&
      message.notification?.raw?.latestTs === pingTs,
    DELTA_DEADLINE_MS,
  );
  const [pingAck, pingDelta] = await Promise.all([
    outcome(mock.sendMessageEvent(pingTs, pingText, {
      channel: UNJOINED_CHANNEL_ID,
      channelType: "channel",
      authorizationUserId: VIEWER_ID,
    }), 1_000, "unjoined mention Socket ACK"),
    outcome(pingDeltaPromise, DELTA_DEADLINE_MS, "unjoined mention delta"),
  ]);
  const pingCard = pingDelta.value?.notification;
  check(
    "an @-mention in a non-member channel still notifies",
    pingAck.error == null && pingDelta.error == null &&
      pingCard?.raw?.mentionCount === 1 &&
      pingCard?.raw?.socketProvisional === true &&
      pingDelta.value?.alert?.toast === true,
    JSON.stringify({
      ackError: pingAck.error?.message || null,
      deltaError: pingDelta.error?.message || null,
      mentionCount: pingCard?.raw?.mentionCount,
      alert: pingDelta.value?.alert || null,
    }),
  );

  // A graceful stop flushes the debounced Slack state, giving the probe a
  // deterministic view of whether the unproved payload polluted the viewer's
  // tracked-thread or conversation-activity registries.
  await harness.stop();
  const slackState = JSON.parse(
    fsSync.readFileSync(
      path.join(harness.stateDir, "slack-notifications.json"),
      "utf8",
    ),
  );
  check(
    "the read-through retraction is absent from durable Slack last-good state",
    !slackState.lastGood?.data?.notifications?.some(
      (notification) => notification.id === CONVERSATION_ID,
    ),
    JSON.stringify(slackState.lastGood?.data?.notifications || []),
  );
  check(
    "an unproved same-team event cannot mutate viewer-owned thread/activity state",
    slackState.threads?.[
      `${INACCESSIBLE_CONVERSATION_ID}:${inaccessibleThreadTs}`
    ] == null &&
      slackState.activity?.conversations?.[INACCESSIBLE_CONVERSATION_ID] == null,
    JSON.stringify({
      trackedThread:
        slackState.threads?.[
          `${INACCESSIBLE_CONVERSATION_ID}:${inaccessibleThreadTs}`
        ] || null,
      conversationActivity:
        slackState.activity?.conversations?.[INACCESSIBLE_CONVERSATION_ID] || null,
    }),
  );
} finally {
  if (client) {
    try {
      await client.close();
    } catch {
      // The harness shutdown below remains the connection backstop.
    }
  }
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-notif-slack-realtime");
