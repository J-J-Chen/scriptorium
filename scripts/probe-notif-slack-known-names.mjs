#!/usr/bin/env node
// Known Slack names survive a restart on the NOTIFICATION lanes, not only in
// Messages. A real report-viewer learns a DM peer's name, restarts over its own
// 0600 slack-user-names.json (seeded with two more remembered people), and then
// users.info is failed or held so a remembered name is the only way to show
// "@<name>":
//   1. REST lane, users.info failing: the rebuilt DM card keeps the remembered name.
//   2. REST lane, the restart race: users.info is held when the first Messages
//      status (setViewerId null -> viewer => directory.invalidate()) severs the
//      lookup. The card must still be "@<name>", never "Direct message".
//   3. Socket lane: a DM from a remembered (never looked-up) person is born as
//      "@<name>" while its exact-target REST read and users.info are both held.
//   4. Boots never re-stamp remembered names they did not see again, so the
//      store's age expiry can still drop someone who has left.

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

const USER_TOKEN = "xoxp-known-names-probe-not-a-secret";
const APP_TOKEN = "xapp-known-names-probe-not-a-secret";
const TEAM_ID = "TKNOWNNAMES";
const VIEWER_ID = "UKNOWNSELF";
const SENDER_ID = "UKNOWNSENDER";
const GUEST_ID = "UKNOWNGUEST";
const GONE_ID = "UKNOWNGONE";
const REST_DM = "DKNOWNREST";
const SOCKET_DM = "DKNOWNSOCKET";
const DAY = 24 * 60 * 60_000;
const DEADLINE_MS = 6_000;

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

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

async function bootMockSlack() {
  const calls = [];
  const ackWaiters = new Map();
  const socketConnected = deferred();
  let activeSocket = null;
  let socketConnections = 0;
  // The REST DM's activity stays well before any Socket generation's ready time,
  // so a catch-up read never mistakes it for a missed realtime event.
  let restSeconds = Math.floor(Date.now() / 1000) - 600;
  let restTs = `${restSeconds}.000100`;
  const names = new Map([[SENDER_ID, "Known Sender"]]);
  // userId -> "answer" | "fail" | { started, release } (a hold)
  const userInfo = new Map();
  // `${method}:${channel}` -> { started, release }
  const channelHolds = new Map();
  const holds = new Set();

  const makeHold = () => {
    const hold = { started: deferred(), release: deferred(), released: false };
    holds.add(hold);
    return hold;
  };
  const holdApi = (hold) => ({
    started: hold.started.promise,
    get released() {
      return hold.released;
    },
    release() {
      hold.released = true;
      hold.release.resolve();
      holds.delete(hold);
    },
  });
  const restInfo = () => ({
    id: REST_DM,
    is_im: true,
    is_private: true,
    user: SENDER_ID,
    unread_count_display: 1,
    last_read: `${restSeconds - 60}.000001`,
    latest: { type: "message", user: SENDER_ID, ts: restTs, text: "Remember my name" },
  });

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
    ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: "AKNOWNNAMES" } }));
    socketConnected.resolve(ws);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const channel = url.searchParams.get("channel");
    const user = url.searchParams.get("user");
    calls.push({ at: Date.now(), method, channel, user });

    if (method === "apps.connections.open") {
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
        url: "https://known-names-probe.slack.test/",
        team: "Known Names Probe",
        team_id: TEAM_ID,
        user: "Known Viewer",
        user_id: VIEWER_ID,
      });
      return;
    }
    if (method === "users.conversations") {
      sendJson(res, {
        ok: true,
        channels: [{ id: REST_DM, is_im: true, is_private: true, user: SENDER_ID, last_read: restInfo().last_read }],
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    const channelHold = channelHolds.get(`${method}:${channel}`);
    if (channelHold) {
      channelHolds.delete(`${method}:${channel}`);
      channelHold.started.resolve();
      await channelHold.release.promise;
    }
    if (method === "conversations.info" && channel === REST_DM) {
      sendJson(res, { ok: true, channel: restInfo() });
      return;
    }
    if (method === "conversations.history" && channel === REST_DM) {
      sendJson(res, {
        ok: true,
        messages: [restInfo().latest],
        has_more: false,
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "conversations.info" || method === "conversations.history") {
      sendJson(res, { ok: false, error: "channel_not_found" });
      return;
    }
    if (method === "users.info") {
      const mode = userInfo.get(user) || "answer";
      if (mode === "fail") {
        sendJson(res, { ok: false, error: "fatal_error" });
        return;
      }
      if (typeof mode === "object") {
        userInfo.delete(user);
        mode.started.resolve();
        await mode.release.promise;
      }
      const name = names.get(user);
      sendJson(res, name
        ? { ok: true, user: { id: user, name: "known-handle", profile: { display_name: name, real_name: name } } }
        : { ok: false, error: "user_not_found" });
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
    socketConnected: socketConnected.promise,
    socketCount: () => socketConnections,
    // A new (still old-enough) REST DM activity, so each phase's card is
    // provably rebuilt by that phase's read rather than restored from disk.
    advanceRestDm() {
      restSeconds += 5;
      restTs = `${restSeconds}.000100`;
      return restTs;
    },
    failUserInfo(id) {
      userInfo.set(id, "fail");
    },
    answerUserInfo(id) {
      userInfo.delete(id);
    },
    holdUserInfo(id) {
      const hold = makeHold();
      userInfo.set(id, hold);
      return holdApi(hold);
    },
    holdChannel(method, channel) {
      const hold = makeHold();
      channelHolds.set(`${method}:${channel}`, hold);
      return holdApi(hold);
    },
    count(method, { user = null, channel = null } = {}) {
      return calls.filter((call) =>
        call.method === method &&
        (user == null || call.user === user) &&
        (channel == null || call.channel === channel)).length;
    },
    sendDmEvent(ts, text, { channel, user }) {
      const ws = activeSocket;
      if (!ws || ws.readyState !== ws.OPEN) return Promise.reject(new Error("Socket Mode is not open"));
      const envelopeId = `known-names-${Date.now()}-${Math.random()}`;
      const waiter = deferred();
      ackWaiters.set(envelopeId, waiter);
      ws.send(JSON.stringify({
        envelope_id: envelopeId,
        type: "events_api",
        payload: {
          team_id: TEAM_ID,
          authorizations: [{ user_id: VIEWER_ID }],
          event: { type: "message", team: TEAM_ID, channel, channel_type: "im", user, ts, text },
        },
      }));
      return waiter.promise;
    },
    async close() {
      for (const hold of [...holds]) hold.release.resolve();
      for (const ws of socketServer.clients) ws.terminate();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const getSlack = async (port, query = "") => {
  const response = await fetch(`http://127.0.0.1:${port}/api/slack/notifications${query}`);
  return { status: response.status, json: await response.json().catch(() => null) };
};
const cardFor = (result, id) => result.json?.notifications?.find((card) => card.id === id) || null;

const mock = await bootMockSlack();
let harness = null;
let client = null;
const tokenEnv = { SLACK_API_TOKEN: USER_TOKEN };

try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    // Only this probe's explicit reads may touch Slack: no retry/floor timers.
    SLACK_NOTIF_RETRY_BASE_MS: "60000",
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
  });
  const namesPath = path.join(harness.stateDir, "slack-user-names.json");

  // --- learn: the first owner names the DM peer; shutdown persists it ---------
  await harness.restart(tokenEnv);
  const learned = await getSlack(harness.port);
  await harness.stop();
  const ownerFile = JSON.parse(fsSync.readFileSync(namesPath, "utf8"));
  check(
    "the notification lane learns the DM peer and shutdown persists it for the owner",
    cardFor(learned, REST_DM)?.title === "@Known Sender" &&
      ownerFile.identityKey === `${TEAM_ID}:${VIEWER_ID}` && ownerFile.users?.[SENDER_ID]?.d === "Known Sender",
    JSON.stringify({ card: cardFor(learned, REST_DM), file: ownerFile }),
  );
  // Two more remembered people: a Socket DM peer nobody will look up, and
  // someone who has left (last seen 10 days ago, never seen again).
  const guestSeen = Date.now() - 2 * DAY;
  const goneSeen = Date.now() - 10 * DAY;
  ownerFile.users[GUEST_ID] = { d: "Known Guest", r: "", n: "guest", s: guestSeen };
  ownerFile.users[GONE_ID] = { d: "Gone Person", r: "", n: "gone", s: goneSeen };
  fsSync.writeFileSync(namesPath, `${JSON.stringify(ownerFile)}\n`, { mode: 0o600 });
  fsSync.chmodSync(namesPath, 0o600);

  // --- 1. REST lane, users.info failing ---------------------------------------
  mock.failUserInfo(SENDER_ID);
  const failTs = mock.advanceRestDm();
  const infoBeforeFail = mock.count("users.info", { user: SENDER_ID });
  await harness.start(tokenEnv);
  const failed = await getSlack(harness.port);
  check(
    "after a restart a failing users.info still titles the rebuilt DM card with the remembered name",
    cardFor(failed, REST_DM)?.latestTs === failTs && cardFor(failed, REST_DM)?.title === "@Known Sender" &&
      mock.count("users.info", { user: SENDER_ID }) > infoBeforeFail,
    JSON.stringify({ card: cardFor(failed, REST_DM), infoCalls: mock.count("users.info", { user: SENDER_ID }) }),
  );

  // --- 2. REST lane, the restart race: the first Messages viewer invalidates --
  mock.answerUserInfo(SENDER_ID);
  const raceTs = mock.advanceRestDm();
  await harness.restart(tokenEnv);
  const senderHold = mock.holdUserInfo(SENDER_ID);
  const raceRead = getSlack(harness.port);
  const holdStarted = await outcome(senderHold.started, DEADLINE_MS, "held users.info");
  const status = await fetch(`http://127.0.0.1:${harness.port}/api/slack/messages/status`)
    .then((response) => response.json());
  const raced = await outcome(raceRead, DEADLINE_MS, "notification read after invalidate");
  const releasedBeforeAnswer = senderHold.released;
  senderHold.release();
  check(
    "a users.info severed by the first Messages viewer's invalidate still yields the remembered DM title",
    holdStarted.error == null && status.configured === true && raced.error == null &&
      releasedBeforeAnswer === false &&
      cardFor(raced.value, REST_DM)?.latestTs === raceTs &&
      cardFor(raced.value, REST_DM)?.title === "@Known Sender",
    JSON.stringify({
      holdError: holdStarted.error?.message || null,
      readError: raced.error?.message || null,
      configured: status.configured,
      card: cardFor(raced.value || {}, REST_DM),
    }),
  );

  // --- 3. Socket lane: a remembered person's DM is named on arrival -----------
  await harness.restart({ ...tokenEnv, SLACK_APP_TOKEN: APP_TOKEN });
  const guestInfoHold = mock.holdUserInfo(GUEST_ID);
  const targetHold = mock.holdChannel("conversations.info", SOCKET_DM);
  const socketStatus = await fetch(`http://127.0.0.1:${harness.port}/api/slack/messages/status`)
    .then((response) => response.json());
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [{ widgetId: "slack-known-names-probe", criteria: { source: "slack" }, toast: true }],
    focused: false,
  });
  const connected = await outcome(mock.socketConnected, DEADLINE_MS, "Socket Mode connection");
  // Let the hello catch-up (the old REST DM only) settle on this generation.
  await sleep(1_000);
  const socketTs = `${Math.floor(Date.now() / 1000) + 1}.000200`;
  const socketId = `slack:${SOCKET_DM}`;
  const deltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === socketId &&
      message.notification?.raw?.latestTs === socketTs &&
      message.removed !== true,
    DEADLINE_MS,
  );
  const ack = connected.error
    ? connected
    : await outcome(
      mock.sendDmEvent(socketTs, "Hello from a remembered guest", { channel: SOCKET_DM, user: GUEST_ID }),
      2_000,
      "Socket ACK",
    );
  const delta = await outcome(deltaPromise, DEADLINE_MS, "provisional Socket DM delta");
  const targetStarted = await outcome(targetHold.started, DEADLINE_MS, "exact-target REST hold");
  check(
    "a Socket DM from a remembered person is born titled with the restored name while REST is held",
    socketStatus.configured === true && ack.error == null && delta.error == null &&
      delta.value?.notification?.raw?.socketProvisional === true &&
      delta.value?.notification?.title === "@Known Guest" &&
      targetStarted.error == null && !targetHold.released && !guestInfoHold.released &&
      mock.socketCount() >= 1,
    JSON.stringify({
      ackError: ack.error?.message || null,
      deltaError: delta.error?.message || null,
      targetError: targetStarted.error?.message || null,
      title: delta.value?.notification?.title,
      provisional: delta.value?.notification?.raw?.socketProvisional,
    }),
  );
  await client.close();
  client = null;
  targetHold.release();
  guestInfoHold.release();

  // --- 4. boots never re-stamp a remembered name nobody saw again -------------
  await harness.stop();
  const finalFile = JSON.parse(fsSync.readFileSync(namesPath, "utf8"));
  const finalMode = fsSync.statSync(namesPath).mode & 0o777;
  check(
    "four boots keep a remembered name's lastSeen, so the age expiry can still drop it",
    finalFile.users?.[GONE_ID]?.s === goneSeen && finalFile.users?.[GUEST_ID]?.s === guestSeen &&
      finalFile.users?.[SENDER_ID]?.d === "Known Sender" && finalMode === 0o600 &&
      !JSON.stringify(finalFile).includes(USER_TOKEN),
    JSON.stringify({ mode: finalMode.toString(8), users: finalFile.users, goneSeen, guestSeen }),
  );
} catch (error) {
  check("probe completed without a harness error", false, error?.stack || String(error));
} finally {
  if (client) await client.close().catch(() => {});
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-notif-slack-known-names");
