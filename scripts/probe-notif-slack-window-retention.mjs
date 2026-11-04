#!/usr/bin/env node
// End-to-end regression for bounded Slack notification reads. A 6-scan/4-enrich
// outage read is a discovery window, not a complete snapshot: rotating windows,
// a partial Slack failure, or the first read after restart must never make
// already-visible cards flicker away. Removal is allowed only after a successful,
// targeted upstream read proves the conversation has been read.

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

const USER_TOKEN = "xoxp-window-probe-not-a-secret";
const APP_TOKEN = "xapp-window-probe-not-a-secret";
const TEAM_ID = "TWINDOWPROBE";
const VIEWER_ID = "UWINDOWSELF";
const SENDER_ID = "UWINDOWSENDER";
const CONVERSATION_COUNT = 30;
const OUTAGE_SCAN_CAP = 6;
const OUTAGE_ENRICH_CAP = 4;
const DEADLINE_MS = 6_000;

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(predicate, ms, label) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`${label} timed out`);
}

async function outcome(promise, timeoutMs = 0, label = "operation") {
  let timer = null;
  try {
    const bounded = timeoutMs > 0
      ? Promise.race([
          promise,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${label} timed out`)),
              timeoutMs,
            );
          }),
        ])
      : promise;
    return { value: await bounded, error: null };
  } catch (error) {
    return { value: null, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function activeSlackIds(client) {
  return new Set(
    [...client.entities.values()]
      .filter(
        (entity) =>
          entity.id?.startsWith("slack:") &&
          entity.state !== "resolved-upstream" &&
          entity.state !== "dismissed",
      )
      .map((entity) => entity.id),
  );
}

function activeSlackCardinalities(messages) {
  let entities = new Map();
  const sizes = [];
  for (const message of messages) {
    if (message.type === "snapshot") {
      entities = new Map(
        (message.notifications || [])
          .filter((entity) => entity.id?.startsWith("slack:"))
          .map((entity) => [entity.id, entity]),
      );
    } else if (message.type === "delta" && message.notification?.id?.startsWith("slack:")) {
      if (message.removed) entities.delete(message.notification.id);
      else entities.set(message.notification.id, message.notification);
    } else {
      continue;
    }
    sizes.push(
      [...entities.values()].filter(
        (entity) =>
          entity.state !== "resolved-upstream" && entity.state !== "dismissed",
      ).length,
    );
  }
  return sizes;
}

async function bootMockSlack() {
  const calls = [];
  const ackWaiters = new Map();
  const sockets = [];
  const conversations = Array.from({ length: CONVERSATION_COUNT }, (_, index) => ({
    id: `DWINDOW${String(index).padStart(2, "0")}`,
    name: `window-${String(index).padStart(2, "0")}`,
    messageTs: null,
    lastRead: null,
    text: `Unread window message ${index}`,
    unread: false,
  }));
  const historyIdsBySweep = new Map();
  let armed = false;
  let armedSweep = 0;
  let currentArmedSweep = 0;
  let failHistory = null;
  let listHold = null;
  let socketConnections = 0;
  let socketOpenGate = deferred();
  let socketOpenReleased = false;
  let socketBaseUrl = "";

  const socketServer = new WebSocketServer({ noServer: true });
  socketServer.on("connection", (ws) => {
    sockets.push(ws);
    socketConnections += 1;
    ws.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      const waiter = ackWaiters.get(message.envelope_id);
      if (waiter) {
        ackWaiters.delete(message.envelope_id);
        waiter.resolve(message);
      }
    });
    ws.send(JSON.stringify({
      type: "hello",
      connection_info: { app_id: "AWINDOWPROBE" },
    }));
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const call = {
      at: Date.now(),
      method,
      channel: url.searchParams.get("channel"),
      sweep: currentArmedSweep,
      provedRead: false,
    };
    calls.push(call);

    if (method === "apps.connections.open") {
      if (req.headers.authorization !== `Bearer ${APP_TOKEN}`) {
        sendJson(res, { ok: false, error: "invalid_auth" });
        return;
      }
      await socketOpenGate.promise;
      if (!socketBaseUrl) {
        sendJson(res, { ok: false, error: "mock_not_bound" }, 500);
        return;
      }
      sendJson(res, { ok: true, url: `${socketBaseUrl}/socket-mode` });
      return;
    }

    if (req.headers.authorization !== `Bearer ${USER_TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }

    if (method === "auth.test") {
      sendJson(res, {
        ok: true,
        url: "https://window-probe.slack.test/",
        team: "Window Probe",
        team_id: TEAM_ID,
        user: "Probe Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }

    if (method === "users.conversations") {
      if (armed) {
        currentArmedSweep = ++armedSweep;
        call.sweep = currentArmedSweep;
      }
      if (listHold && !listHold.used) {
        listHold.used = true;
        listHold.started.resolve(currentArmedSweep);
        await listHold.release.promise;
      }
      sendJson(res, {
        ok: true,
        channels: armed
          ? conversations.map((conversation) => ({
              id: conversation.id,
              is_im: true,
              is_private: true,
              user: SENDER_ID,
              last_read: conversation.lastRead,
            }))
          : [],
        response_metadata: { next_cursor: "" },
      });
      return;
    }

    if (method === "conversations.info") {
      const conversation = conversations.find((item) => item.id === call.channel);
      if (!conversation) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      call.sweep = currentArmedSweep;
      call.provedRead =
        !conversation.unread &&
        Number.parseFloat(conversation.lastRead) >= Number.parseFloat(conversation.messageTs);
      sendJson(res, {
        ok: true,
        channel: {
          id: conversation.id,
          is_im: true,
          is_private: true,
          user: SENDER_ID,
          unread_count_display: conversation.unread ? 1 : 0,
          last_read: conversation.lastRead,
          latest: {
            type: "message",
            user: SENDER_ID,
            ts: conversation.messageTs,
            text: conversation.text,
          },
        },
      });
      return;
    }

    if (method === "conversations.history") {
      const conversation = conversations.find((item) => item.id === call.channel);
      if (!conversation) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      call.sweep = currentArmedSweep;
      if (!historyIdsBySweep.has(currentArmedSweep)) {
        historyIdsBySweep.set(currentArmedSweep, new Set());
      }
      historyIdsBySweep.get(currentArmedSweep).add(conversation.id);
      if (failHistory?.id === conversation.id) {
        const failure = failHistory;
        failHistory = null;
        sendJson(res, { ok: false, error: "internal_error" });
        failure.served.resolve(currentArmedSweep);
        return;
      }
      sendJson(res, {
        ok: true,
        messages: conversation.unread
          ? [
              {
                type: "message",
                user: SENDER_ID,
                ts: conversation.messageTs,
                text: conversation.text,
              },
            ]
          : [],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }

    if (method === "users.info") {
      sendJson(res, {
        ok: true,
        user: {
          id: SENDER_ID,
          name: "window-sender",
          profile: {
            display_name: "Window Sender",
            real_name: "Window Sender",
          },
        },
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
  socketBaseUrl = `ws://127.0.0.1:${address.port}`;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    conversations,
    armUnread() {
      const seconds = Math.floor(Date.now() / 1000) + 2;
      for (let index = 0; index < conversations.length; index += 1) {
        const conversation = conversations[index];
        conversation.messageTs = `${seconds}.${String(900_000 - index).padStart(6, "0")}`;
        conversation.lastRead = `${seconds - 60}.000001`;
        conversation.unread = true;
      }
      armed = true;
    },
    markRead(id) {
      const conversation = conversations.find((item) => item.id === id);
      if (!conversation) throw new Error(`unknown conversation ${id}`);
      conversation.unread = false;
      conversation.lastRead = conversation.messageTs;
    },
    failNextHistory(id) {
      const served = deferred();
      failHistory = { id, served };
      return served.promise;
    },
    holdNextList() {
      const started = deferred();
      const release = deferred();
      listHold = { started, release, used: false };
      return {
        started: started.promise,
        release() {
          release.resolve();
        },
      };
    },
    holdSocketOpen() {
      socketOpenGate = deferred();
      socketOpenReleased = false;
    },
    releaseSocketOpen() {
      if (socketOpenReleased) return;
      socketOpenReleased = true;
      socketOpenGate.resolve();
    },
    sendEvent(id) {
      const conversation = conversations.find((item) => item.id === id);
      const openSockets = sockets.filter((candidate) => candidate.readyState === 1);
      if (!conversation || !openSockets.length) {
        return Promise.reject(new Error("working Socket Mode connection is not open"));
      }
      const envelopeId = `window-${Date.now()}-${Math.random()}`;
      const waiter = deferred();
      ackWaiters.set(envelopeId, waiter);
      const frame = JSON.stringify({
        envelope_id: envelopeId,
        type: "events_api",
        payload: {
          team_id: TEAM_ID,
          authorizations: [{ user_id: VIEWER_ID }],
          event: {
            type: "message",
            team: TEAM_ID,
            channel: conversation.id,
            user: SENDER_ID,
            ts: conversation.messageTs,
            text: conversation.text,
          },
        },
      });
      // A recycled generation can remain OPEN for a few milliseconds after the
      // supervisor has fenced it. Deliver to every still-open mock connection;
      // only the supervisor's current generation invokes the frame handler and
      // ACKs, so this avoids choosing a stale-but-open test transport.
      for (const ws of openSockets) ws.send(frame);
      return waiter.promise;
    },
    armedSweepCount() {
      return armedSweep;
    },
    historyIds(sweep) {
      return new Set(historyIdsBySweep.get(sweep) || []);
    },
    infoIds(sweep) {
      return new Set(
        calls
          .filter(
            (call) =>
              call.method === "conversations.info" &&
              call.sweep === sweep &&
              call.channel,
          )
          .map((call) => call.channel),
      );
    },
    listCallCount() {
      return calls.filter((call) => call.method === "users.conversations" && call.sweep > 0).length;
    },
    socketConnectionCount() {
      return socketConnections;
    },
    provedReadCallsSince(id, callIndex) {
      return calls
        .slice(callIndex)
        .filter(
          (call) =>
            call.method === "conversations.info" &&
            call.channel === id &&
            call.provedRead,
        ).length;
    },
    async close() {
      socketOpenGate.resolve();
      listHold?.release.resolve();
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

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    REPORT_VIEWER_SLACK_CONNECT_TIMEOUT_MS: "1000",
    REPORT_VIEWER_SLACK_HELLO_TIMEOUT_MS: "1000",
    // The probe drives every recovery edge explicitly. Keep background floors
    // and the partial-failure retry out of its short deterministic windows.
    SLACK_NOTIF_RETRY_BASE_MS: "60000",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
  });
  await harness.restart({
    SLACK_API_TOKEN: USER_TOKEN,
    SLACK_APP_TOKEN: APP_TOKEN,
  });

  // The server's immediate correctness-floor read sees an intentionally empty
  // workspace while Socket Mode open is held. Start the measured windows only
  // after the unified subscriber has its empty baseline.
  await outcome(
    waitUntil(
      () => mock.calls.some((call) => call.method === "users.conversations"),
      DEADLINE_MS,
      "initial empty Slack sweep",
    ),
  );
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-window-retention-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  check("window probe starts from an empty unified Slack snapshot", activeSlackIds(client).size === 0);

  mock.armUnread();
  const expectedIds = new Set(
    mock.conversations.map((conversation) => `slack:${conversation.id}`),
  );
  const firstSweepBaseline = mock.armedSweepCount();
  mock.releaseSocketOpen();
  const firstWindow = await outcome(
    waitUntil(
      () => activeSlackIds(client).size === OUTAGE_SCAN_CAP,
      DEADLINE_MS,
      "first bounded outage window",
    ),
  );
  // A missed-realtime recycle may start the next bounded sweep immediately
  // after the one that published these six cards. Select the completed sweep,
  // not whichever newer list call happens to be in flight when the client
  // observes its final delta.
  const firstObservedSweeps = Array.from(
    { length: Math.max(0, mock.armedSweepCount() - firstSweepBaseline) },
    (_, index) => firstSweepBaseline + index + 1,
  );
  const firstSweep = firstObservedSweeps.find(
    (sweep) =>
      mock.infoIds(sweep).size === OUTAGE_SCAN_CAP &&
      mock.historyIds(sweep).size === OUTAGE_ENRICH_CAP,
  ) || mock.armedSweepCount();
  const firstHistoryIds = mock.historyIds(firstSweep);
  const firstInfoIds = mock.infoIds(firstSweep);
  check(
    "the first Socket catch-up stays within the 6-scan/4-enrich outage caps",
    firstWindow.error == null &&
      activeSlackIds(client).size === OUTAGE_SCAN_CAP &&
      firstInfoIds.size === OUTAGE_SCAN_CAP &&
      firstHistoryIds.size === OUTAGE_ENRICH_CAP,
    JSON.stringify({
      error: firstWindow.error?.message || null,
      cards: activeSlackIds(client).size,
      info: firstInfoIds.size,
      histories: firstHistoryIds.size,
      sweep: firstSweep,
    }),
  );

  // A terminal failure on the independent exact-target lane must not let a
  // partial observation retract the card already discovered by the rotation.
  const partialConversation = mock.conversations.find((conversation) =>
    activeSlackIds(client).has(`slack:${conversation.id}`)
  ) || mock.conversations[0];
  const partialFailure = mock.failNextHistory(partialConversation.id);
  const partialAck = outcome(
    mock.sendEvent(partialConversation.id),
    DEADLINE_MS,
    "exact-target Socket ACK",
  );
  const [failureSeen, partialAckResult] = await Promise.all([
    outcome(partialFailure, DEADLINE_MS, "injected exact-target history failure"),
    partialAck,
  ]);
  check(
    "a recoverable exact-target history failure does not retract its existing card",
    partialAckResult.error == null &&
      failureSeen.error == null &&
      activeSlackIds(client).has(`slack:${partialConversation.id}`),
    JSON.stringify({
      ackError: partialAckResult.error?.message || null,
      failureError: failureSeen.error?.message || null,
      id: partialConversation.id,
      retained: activeSlackIds(client).has(`slack:${partialConversation.id}`),
    }),
  );

  // Drive the same outage rotation explicitly. Each observation remains small,
  // while the retained union eventually discovers every unread conversation.
  // Track every sweep opened during the measured interval. An exact-cap sweep
  // is the completion signal below, but a simultaneous broad/over-cap sweep
  // must still fail the final fan-out assertion rather than being hidden.
  const boundedSweeps = new Set(firstObservedSweeps);
  let lastCollectedSweep = firstSweepBaseline;
  let rotationError = null;
  for (let index = 0; index < 8; index += 1) {
    const beforeSweep = mock.armedSweepCount();
    const refresh = await outcome(
      fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: "outage" }),
      }).then((response) => response.json()),
    );
    if (refresh.error || refresh.value?.configured !== true) {
      rotationError = refresh.error || new Error("bounded refresh was not configured");
      break;
    }
    // When this explicit request joins an in-flight Socket catch-up, the
    // endpoint returns that current promise and queues one bounded follow-up.
    // Wait for the follow-up to finish rather than sampling between its list
    // call and the fan-out it is supposed to bound.
    const completedSweep = await outcome(
      waitUntil(() => {
        for (
          let sweep = beforeSweep + 1;
          sweep <= mock.armedSweepCount();
          sweep += 1
        ) {
          if (
            mock.infoIds(sweep).size === OUTAGE_SCAN_CAP &&
            mock.historyIds(sweep).size === OUTAGE_ENRICH_CAP
          ) {
            return sweep;
          }
        }
        return null;
      }, DEADLINE_MS, "completed bounded rotation sweep"),
    );
    if (completedSweep.error) {
      rotationError = completedSweep.error;
      break;
    }
    for (
      let sweep = lastCollectedSweep + 1;
      sweep <= mock.armedSweepCount();
      sweep += 1
    ) {
      boundedSweeps.add(sweep);
    }
    lastCollectedSweep = mock.armedSweepCount();
  }
  // Drain every concurrently-opened measured sweep before checking its cap.
  // Sampling a just-started broad sweep at (say) 3 info calls would otherwise
  // look compliant even though it is about to fan out to all 30 conversations.
  const measuredSweepsSettled = await outcome(
    waitUntil(() => {
      for (
        let sweep = lastCollectedSweep + 1;
        sweep <= mock.armedSweepCount();
        sweep += 1
      ) {
        boundedSweeps.add(sweep);
      }
      lastCollectedSweep = mock.armedSweepCount();
      return [...boundedSweeps].every(
        (sweep) =>
          mock.infoIds(sweep).size >= OUTAGE_SCAN_CAP &&
          mock.historyIds(sweep).size >= OUTAGE_ENRICH_CAP,
      );
    }, DEADLINE_MS, "all measured bounded sweeps to finish"),
  );
  if (!rotationError && measuredSweepsSettled.error) {
    rotationError = measuredSweepsSettled.error;
  }
  const measuredSweeps = [...boundedSweeps].sort((a, b) => a - b);
  const capViolation = measuredSweeps.find(
    (sweep) =>
      mock.infoIds(sweep).size > OUTAGE_SCAN_CAP ||
      mock.historyIds(sweep).size > OUTAGE_ENRICH_CAP,
  );
  check(
    "rotating bounded outage windows advance discovery without exceeding caps",
    rotationError == null &&
      capViolation == null &&
      activeSlackIds(client).size > OUTAGE_SCAN_CAP &&
      [...activeSlackIds(client)].every((id) => expectedIds.has(id)),
    JSON.stringify({
      error: rotationError?.message || null,
      sweeps: measuredSweeps.map((sweep) => ({
        sweep,
        info: mock.infoIds(sweep).size,
        histories: mock.historyIds(sweep).size,
      })),
      capViolation: capViolation || null,
      active: activeSlackIds(client).size,
    }),
  );
  const preRestartSizes = activeSlackCardinalities(client.messages);
  check(
    "the active Slack ID set never shrinks across omissions or the partial failure",
    preRestartSizes.every((size, index) => index === 0 || size >= preRestartSizes[index - 1]) &&
      !client.messages.some(
        (message) =>
          message.type === "delta" &&
          message.notification?.id?.startsWith("slack:") &&
          message.notification.state === "resolved-upstream",
      ),
    JSON.stringify(preRestartSizes),
  );
  const retainedBeforeRestart = activeSlackIds(client);

  // Simulate the one-time rollout from a pre-lastGood state: the canonical
  // notification store already has all 30 active cards, but the newer adjacent
  // source snapshot does not exist yet. A restart with no current identity cache
  // must reconstruct authoritatively without collapsing the retained union.
  await sleep(350);
  mock.holdSocketOpen();
  const sweepsBeforeRestart = mock.armedSweepCount();
  await client.close();
  client = null;
  await harness.stop();
  const slackStatePath = path.join(harness.stateDir, "slack-notifications.json");
  const preLastGoodState = JSON.parse(fsSync.readFileSync(slackStatePath, "utf8"));
  delete preLastGoodState.lastGood;
  fsSync.writeFileSync(slackStatePath, `${JSON.stringify(preLastGoodState, null, 2)}\n`);
  // Main-era raw cards predate the explicit identity fields. The adjacent
  // persisted activity.identityKey, not fields invented by this branch, is the
  // migration owner proof.
  const unifiedStatePath = path.join(harness.stateDir, "notifications.json");
  const preIdentityRawState = JSON.parse(fsSync.readFileSync(unifiedStatePath, "utf8"));
  for (const entity of preIdentityRawState.entities || []) {
    if (entity.source !== "slack" || !entity.raw) continue;
    delete entity.raw.teamId;
    delete entity.raw.viewerId;
  }
  fsSync.writeFileSync(
    unifiedStatePath,
    `${JSON.stringify(preIdentityRawState, null, 2)}\n`,
  );
  await harness.start({
    SLACK_API_TOKEN: USER_TOKEN,
    SLACK_APP_TOKEN: APP_TOKEN,
  });
  const restartedSweep = await outcome(
    waitUntil(
      () => mock.armedSweepCount() > sweepsBeforeRestart,
      DEADLINE_MS,
      "first bounded sweep after restart",
    ),
  );
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-window-retention-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  const afterRestart = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  ).then((response) => response.json());
  const restartedIds = activeSlackIds(client);
  check(
    "pre-lastGood rollout preserves the canonical retained union through restart reconstruction",
    restartedSweep.error == null &&
      restartedIds.size >= retainedBeforeRestart.size &&
      [...retainedBeforeRestart].every((id) => restartedIds.has(id)) &&
      afterRestart.notifications?.length === restartedIds.size,
    JSON.stringify({
      error: restartedSweep.error?.message || null,
      legacy: afterRestart.notifications?.length || 0,
      unified: activeSlackIds(client).size,
    }),
  );
  const restartActiveCount = restartedIds.size;

  mock.releaseSocketOpen();
  const socketSweepBaseline = mock.armedSweepCount();
  await outcome(
    waitUntil(
      () => mock.armedSweepCount() > socketSweepBaseline,
      DEADLINE_MS,
      "post-restart Socket Mode catch-up",
    ),
  );
  await sleep(150);

  // Mark one upstream conversation read. Socket targets remain additive and
  // off the broad lane; the authoritative broad proof pass retires the card.
  const readConversation = mock.conversations[0];
  const readId = `slack:${readConversation.id}`;
  mock.markRead(readConversation.id);
  const messagesBeforeRead = client.messages.length;
  const callsBeforeRead = mock.calls.length;
  const listCallsBeforeTarget = mock.listCallCount();
  const triggerAck = outcome(mock.sendEvent(mock.conversations[1].id));
  const readAck = outcome(mock.sendEvent(readConversation.id));
  const [triggerAckResult, readAckResult] = await Promise.all([triggerAck, readAck]);
  await sleep(180);
  check(
    "Socket targets stay off the broad conversation-list lane",
    triggerAckResult.error == null &&
      readAckResult.error == null &&
      mock.listCallCount() === listCallsBeforeTarget,
    JSON.stringify({
      triggerAckError: triggerAckResult.error?.message || null,
      readAckError: readAckResult.error?.message || null,
      calls: `${listCallsBeforeTarget}->${mock.listCallCount()}`,
    }),
  );

  const proofRefresh = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    }).then((response) => response.json()),
  );
  const readResolved = await outcome(
    waitUntil(
      () => client.entities.get(readId)?.state === "resolved-upstream",
      DEADLINE_MS,
      "positive read-proof resolution",
    ),
  );
  const proofRefreshResult = await proofRefresh;
  await sleep(100);

  const resolvedSlack = client.messages
    .slice(messagesBeforeRead)
    .filter(
      (message) =>
        message.type === "delta" &&
        message.notification?.id?.startsWith("slack:") &&
        message.notification.state === "resolved-upstream",
    )
    .map((message) => message.notification.id);
  const afterRead = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  ).then((response) => response.json());
  check(
    "only positive upstream read proof removes a card from the active ID set",
    readResolved.error == null &&
      proofRefreshResult.error == null &&
      readAckResult.error == null &&
      mock.provedReadCallsSince(readConversation.id, callsBeforeRead) >= 1 &&
      resolvedSlack.length === 1 &&
      resolvedSlack[0] === readId &&
      activeSlackIds(client).size >= restartActiveCount - 1 &&
      !afterRead.notifications?.some((notification) => notification.id === readConversation.id),
    JSON.stringify({
      resolutionError: readResolved.error?.message || null,
      proofError: proofRefreshResult.error?.message || null,
      ackError: readAckResult.error?.message || null,
      proofs: mock.provedReadCallsSince(readConversation.id, callsBeforeRead),
      resolvedSlack,
      active: activeSlackIds(client).size,
      legacy: afterRead.notifications?.length || 0,
    }),
  );
  const priorRestObservations = mock.calls
    .slice(0, callsBeforeRead)
    .filter(
      (call) =>
        call.method === "conversations.history" &&
        call.channel === readConversation.id,
    ).length;
  check(
    "prior REST-observed activity cannot veto a later positive read removal",
    priorRestObservations > 0 &&
      client.entities.get(readId)?.state === "resolved-upstream" &&
      !afterRead.notifications?.some((notification) => notification.id === readConversation.id),
    JSON.stringify({
      priorRestObservations,
      state: client.entities.get(readId)?.state || null,
      legacyPresent: afterRead.notifications?.some(
        (notification) => notification.id === readConversation.id,
      ),
    }),
  );

  // The bounded refresh controller still coalesces one follow-up when two
  // reconnect/floor observations arrive while the first list call is held.
  const listCallsBeforeQueued = mock.listCallCount();
  const heldList = mock.holdNextList();
  const firstRefresh = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "outage" }),
    }).then((response) => response.json()),
  );
  const heldStarted = await outcome(heldList.started);
  const queuedRefresh = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "outage" }),
    }).then((response) => response.json()),
  );
  await sleep(60);
  heldList.release();
  const [firstRefreshResult, queuedRefreshResult] = await Promise.all([
    firstRefresh,
    queuedRefresh,
  ]);
  const followupSeen = await outcome(
    waitUntil(
      () => mock.listCallCount() >= listCallsBeforeQueued + 2,
      DEADLINE_MS,
      "queued bounded follow-up",
    ),
  );
  await sleep(180);
  check(
    "concurrent bounded observations coalesce to one queued follow-up without overlap",
    heldStarted.error == null &&
      firstRefreshResult.error == null &&
      queuedRefreshResult.error == null &&
      followupSeen.error == null &&
      mock.listCallCount() === listCallsBeforeQueued + 2,
    JSON.stringify({
      heldError: heldStarted.error?.message || null,
      firstError: firstRefreshResult.error?.message || null,
      queuedError: queuedRefreshResult.error?.message || null,
      followupError: followupSeen.error?.message || null,
      calls: `${listCallsBeforeQueued}->${mock.listCallCount()}`,
    }),
  );
} finally {
  if (client) {
    try {
      await client.close();
    } catch {
      // Harness shutdown remains the notification connection backstop.
    }
  }
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-notif-slack-window-retention");
