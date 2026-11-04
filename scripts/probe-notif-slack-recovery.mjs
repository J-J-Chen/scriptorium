#!/usr/bin/env node
// End-to-end Slack notification recovery probe. A real isolated report-viewer
// process talks only to this local Slack HTTP/Socket Mode double. It covers the
// delivery invariants most likely to amplify Slack load or lose a notification:
//
// - stuck connection setup, including a 200 response with a held body, is
//   supervised and recovered without a browser GET;
// - Socket message events use exact conversation/thread reads and never queue a
//   workspace list sweep, including thread pagination and replica-lag retries;
// - ready→down→up edges coalesce into bounded rotating catch-ups, while a clean
//   catch-up cannot stop the 10s outage rotation;
// - the healthy 60s rotation is capped and the five-minute broad reconstruction
//   remains the authoritative silent-miss and stale-card correctness backstop;
// - recoverable/Retry-After failures retain last-good cards and stay method
//   scoped, so an unrelated exact target can still run;
// - telemetry reports sanitized method counts and distinguishes a real upstream
//   429 from a local pacer timeout, which must not create an upstream cooldown.

import http from "node:http";
import fsSync from "node:fs";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const USER_TOKEN = "xoxp-recovery-probe-not-a-secret";
const SECOND_USER_TOKEN = "xoxp-recovery-probe-second-not-a-secret";
const APP_TOKEN = "xapp-recovery-probe-not-a-secret";
const TEAM_ID = "TRECOVERYPROBE";
const VIEWER_ID = "URECOVERYSELF";
const SECOND_TEAM_ID = "TRECOVERYSECOND";
const SECOND_VIEWER_ID = "URECOVERYSECOND";
const SENDER_ID = "URECOVERYSENDER";
const CONVERSATION_ID = "DRECOVERYPROBE";
const TRIGGER_CONVERSATION_ID = "DRECOVERYTRIGGER";
const THREAD_CONVERSATION_ID = "CRECOVERYTHREAD";
const CONNECT_TIMEOUT_MS = 350;
const RETRY_BASE_MS = 800;
const DEADLINE_MS = 5_000;
const PERSISTENT_FLOOR_DEADLINE_MS = 500;
const SOCKET_DOWN_FLOOR_MS = 250;
const IMMEDIATE_OUTAGE_DEADLINE_MS = 125;
const ROOT_ENV_FILE = fileURLToPath(new URL("../.env.local", import.meta.url));

function readOptionalFile(file) {
  try {
    return fsSync.readFileSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function optionalFilesEqual(left, right) {
  if (left == null || right == null) return left === right;
  return left.equals(right);
}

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

function sendJson(res, payload, status = 200, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

async function bootMockSlack() {
  const calls = [];
  const heldUpgradeSockets = new Set();
  const workingSockets = [];
  const ackWaiters = new Map();
  const stuckUpgradeSeen = deferred();
  const stuckUpgradeClosed = deferred();
  const replacementOpenRequested = deferred();
  const replacementOpenGate = deferred();
  const workingConnected = deferred();
  let replacementOpenReleased = false;
  let connectionsOpenCalls = 0;
  let messageTs = null;
  let lastReadTs = null;
  let messageText = "";
  let messageVersion = 0;
  let messageSeconds = Math.floor(Date.now() / 1000) - 30;
  let eventVersion = 0;
  let replayOnNextWorkingConnection = null;
  let threadRootTs = null;
  let threadReplyTs = null;
  let threadReplyText = "";
  let threadReplySubtype = null;
  let threadReplyUser = SENDER_ID;
  let threadSubscribed = true;
  let threadEarlierReplies = [];
  const threadFixtures = new Map();
  let threadConversationHistoryLag = null;
  let failNextConversationList = false;
  let dropNextConversationListTransport = false;
  let threadRepliesRetryAfterSeconds = 0;
  let threadRepliesRateLimitServed = deferred();
  let syntheticThreadRepliesRetryAfterSeconds = 0;
  let syntheticThreadRepliesRateLimitServed = deferred();
  let threadTailFailure = null;
  let failureServed = deferred();
  let successfulListAfterFailure = deferred();
  let waitingForSuccessfulListAfterFailure = false;
  let nextConversationListHold = null;
  let activeConversationListHold = null;
  let nextConnectionOpenHold = null;
  let activeConnectionOpenHold = null;
  let nextConnectionOpenBodyStall = null;
  const stalledConnectionOpenResponses = new Set();
  let syntheticConversationCount = 0;
  let syntheticThreadDiscoveryCount = 0;
  const syntheticThreadFixtures = new Map();
  const syntheticThreadBaseSeconds = Math.floor(Date.now() / 1000) - 900;
  let conversationInfoHold = null;
  let nextConversationInfoBodyStall = null;
  let stalledConversationInfoResponse = null;
  let nextAuthErrorBodyStall = null;
  let stalledAuthErrorResponse = null;
  let socketBaseUrl = "";

  function createOneShotHold() {
    return { started: deferred(), release: deferred() };
  }

  function sendMessageEventOn(
    ws,
    ts,
    text,
    {
      channel = CONVERSATION_ID,
      threadTs = null,
      subtype = null,
      user = SENDER_ID,
      blocks = null,
    } = {},
  ) {
    if (!ws || ws.readyState !== ws.OPEN) {
      return Promise.reject(new Error("working Socket Mode connection is not open"));
    }
    const envelopeId = `recovery-envelope-${Date.now()}-${Math.random()}`;
    const waiter = deferred();
    ackWaiters.set(envelopeId, waiter);
    ws.send(JSON.stringify({
      envelope_id: envelopeId,
      type: "events_api",
      payload: {
        team_id: TEAM_ID,
        authorizations: [{ user_id: VIEWER_ID }],
        event: {
          type: "message",
          team: TEAM_ID,
          channel,
          ...(user ? { user } : {}),
          ts,
          text,
          ...(Array.isArray(blocks) ? { blocks } : {}),
          ...(threadTs ? { thread_ts: threadTs } : {}),
          ...(subtype ? { subtype } : {}),
        },
      },
    }));
    return waiter.promise;
  }

  const socketServer = new WebSocketServer({ noServer: true });
  socketServer.on("connection", (ws) => {
    workingSockets.push(ws);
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
    // A WebSocket transport is not ready Socket Mode until Slack sends hello.
    ws.send(JSON.stringify({
      type: "hello",
      connection_info: { app_id: "ARECOVERYPROBE" },
    }));
    const replay = replayOnNextWorkingConnection;
    if (replay) {
      replayOnNextWorkingConnection = null;
      // Model Slack replaying the missed event on the replacement generation.
      // It arrives after hello but before the debounced correctness read, so the
      // fresh generation proves it is healthy instead of being recycled again.
      setTimeout(() => {
        void sendMessageEventOn(ws, replay.ts, replay.text).catch(() => {});
      }, 0);
    }
    workingConnected.resolve(ws);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const call = {
      at: Date.now(),
      method,
      requestMethod: req.method,
      authorization: req.headers.authorization || "",
      channel: url.searchParams.get("channel"),
      ts: url.searchParams.get("ts"),
      oldest: url.searchParams.get("oldest"),
      latest: url.searchParams.get("latest"),
      inclusive: url.searchParams.get("inclusive"),
      cursor: url.searchParams.get("cursor"),
      completedAt: null,
    };
    calls.push(call);
    res.once("finish", () => {
      call.completedAt = Date.now();
    });

    if (method === "apps.connections.open") {
      connectionsOpenCalls += 1;
      if (req.headers.authorization !== `Bearer ${APP_TOKEN}`) {
        sendJson(res, { ok: false, error: "invalid_auth" });
        return;
      }
      if (!socketBaseUrl) {
        sendJson(res, { ok: false, error: "mock_not_bound" }, 500);
        return;
      }
      if (connectionsOpenCalls === 1) {
        sendJson(res, {
          ok: true,
          url: `${socketBaseUrl}/socket-mode-stuck`,
        });
        return;
      }
      replacementOpenRequested.resolve(connectionsOpenCalls);
      await replacementOpenGate.promise;
      let connectionOpenHold = activeConnectionOpenHold;
      if (nextConnectionOpenHold) {
        connectionOpenHold = nextConnectionOpenHold;
        activeConnectionOpenHold = connectionOpenHold;
        nextConnectionOpenHold = null;
        connectionOpenHold.started.resolve();
      }
      // A timed-out connections.open is retried in place. Keep every retry held
      // behind the same gate too, or the retry silently establishes a replacement
      // Socket while a test believes it is exercising the socket-down floor.
      if (connectionOpenHold) {
        await connectionOpenHold.release.promise;
        if (activeConnectionOpenHold === connectionOpenHold) {
          activeConnectionOpenHold = null;
        }
      }
      if (nextConnectionOpenBodyStall) {
        const stall = nextConnectionOpenBodyStall;
        nextConnectionOpenBodyStall = null;
        stalledConnectionOpenResponses.add(res);
        res.once("close", () => {
          stalledConnectionOpenResponses.delete(res);
          stall.closed.resolve();
        });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.flushHeaders();
        stall.started.resolve(call);
        return;
      }
      sendJson(res, {
        ok: true,
        url: `${socketBaseUrl}/socket-mode-live`,
      });
      return;
    }

    const requestToken = String(req.headers.authorization || "").replace(/^Bearer /, "");
    const secondIdentity = requestToken === SECOND_USER_TOKEN;
    if (requestToken !== USER_TOKEN && !secondIdentity) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }

    if (method === "auth.test") {
      if (nextAuthErrorBodyStall) {
        const stall = nextAuthErrorBodyStall;
        nextAuthErrorBodyStall = null;
        stalledAuthErrorResponse = res;
        res.once("close", () => {
          stalledAuthErrorResponse = null;
          stall.closed.resolve();
        });
        res.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "retry-after": "3",
          "transfer-encoding": "chunked",
        });
        res.flushHeaders();
        stall.started.resolve(call);
        return;
      }
      sendJson(res, {
        ok: true,
        url: secondIdentity
          ? "https://recovery-second.slack.test/"
          : "https://recovery-probe.slack.test/",
        team: secondIdentity ? "Recovery Second" : "Recovery Probe",
        team_id: secondIdentity ? SECOND_TEAM_ID : TEAM_ID,
        user: secondIdentity ? "Second Viewer" : "Probe Viewer",
        user_id: secondIdentity ? SECOND_VIEWER_ID : VIEWER_ID,
      });
      return;
    }

    if (method === "users.conversations") {
      if (dropNextConversationListTransport) {
        dropNextConversationListTransport = false;
        req.socket.destroy();
        return;
      }
      if (nextConversationListHold) {
        activeConversationListHold = nextConversationListHold;
        nextConversationListHold = null;
        activeConversationListHold.started.resolve(call);
        await activeConversationListHold.release.promise;
        activeConversationListHold = null;
      }
      if (failNextConversationList) {
        failNextConversationList = false;
        waitingForSuccessfulListAfterFailure = true;
        sendJson(res, { ok: false, error: "internal_error" });
        failureServed.resolve();
        return;
      }
      if (waitingForSuccessfulListAfterFailure) {
        waitingForSuccessfulListAfterFailure = false;
        successfulListAfterFailure.resolve();
      }
      sendJson(res, {
        ok: true,
        channels: [
          ...(messageTs
            ? [
              {
                id: CONVERSATION_ID,
                is_im: true,
                is_private: true,
                user: SENDER_ID,
                last_read: lastReadTs,
              },
            ]
            : []),
          ...Array.from({
            length: syntheticThreadDiscoveryCount > 0
              ? syntheticConversationCount
              : secondIdentity
                ? 20
                : syntheticConversationCount,
          }, (_, index) => ({
            id: `DSYNTHETIC${String(index).padStart(3, "0")}`,
            is_im: true,
            is_private: true,
            user: SENDER_ID,
            last_read: "1700000000.000001",
          })),
        ],
        response_metadata: { next_cursor: "" },
      });
      return;
    }

    if (method === "conversations.info") {
      const channel = url.searchParams.get("channel");
      if (nextConversationInfoBodyStall) {
        const stall = nextConversationInfoBodyStall;
        nextConversationInfoBodyStall = null;
        stalledConversationInfoResponse = res;
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "transfer-encoding": "chunked",
        });
        res.write('{"ok":true,"channel":');
        stall.started.resolve(call);
        return;
      }
      if (conversationInfoHold) {
        const hold = conversationInfoHold;
        hold.startedCount += 1;
        if (hold.startedCount >= hold.target) {
          hold.started.resolve(hold.startedCount);
        }
        await hold.release.promise;
      }
      if (/^DSYNTHETIC\d{3}$/.test(channel || "")) {
        const fixture = syntheticThreadFixtures.get(channel);
        const fixtureIndex = Number(String(channel).slice("DSYNTHETIC".length));
        const discoverThread = Boolean(
          fixture && fixtureIndex < syntheticThreadDiscoveryCount,
        );
        sendJson(res, {
          ok: true,
          channel: {
            id: channel,
            is_im: true,
            is_private: true,
            user: SENDER_ID,
            unread_count_display: discoverThread ? 1 : 0,
            last_read: discoverThread ? fixture.rootTs : "1700000000.000001",
            latest: discoverThread
              ? {
                  type: "message",
                  user: SENDER_ID,
                  ts: fixture.replyTs,
                  thread_ts: fixture.rootTs,
                  text: fixture.text,
                }
              : { ts: "1700000000.000001" },
          },
        });
        return;
      }
      if (channel === THREAD_CONVERSATION_ID) {
        sendJson(res, {
          ok: true,
          channel: {
            id: THREAD_CONVERSATION_ID,
            is_im: false,
            is_private: false,
            name: "recovery-thread",
            last_read: threadRootTs,
          },
        });
        return;
      }
      sendJson(res, {
        ok: true,
        channel: {
          id: CONVERSATION_ID,
          is_im: true,
          is_private: true,
          user: SENDER_ID,
          unread_count_display: messageTs ? 1 : 0,
          last_read: lastReadTs,
          latest: messageTs
            ? {
                type: "message",
                user: SENDER_ID,
                ts: messageTs,
                text: messageText,
              }
            : null,
        },
      });
      return;
    }

    if (method === "conversations.replies") {
      const channel = url.searchParams.get("channel");
      const ts = url.searchParams.get("ts");
      const syntheticFixture = syntheticThreadFixtures.get(channel);
      if (syntheticFixture && ts === syntheticFixture.rootTs) {
        if (syntheticThreadRepliesRetryAfterSeconds > 0) {
          // A recoverable per-item 429 on a thread a broad read discovered: the
          // reconstruction still COMPLETES (scan + every other item ok), but
          // this one sub-call is a transient partial. Used to prove such a read
          // records a full success (floor advances, no fast recovery-retry)
          // instead of collapsing into a ~60s broad-retry loop.
          const retryAfter = syntheticThreadRepliesRetryAfterSeconds;
          syntheticThreadRepliesRetryAfterSeconds = 0;
          sendJson(
            res,
            { ok: false, error: "ratelimited" },
            429,
            { "retry-after": String(retryAfter) },
          );
          syntheticThreadRepliesRateLimitServed.resolve(call);
          return;
        }
        const parent = {
          type: "message",
          user: secondIdentity ? SECOND_VIEWER_ID : VIEWER_ID,
          ts: syntheticFixture.rootTs,
          text: "Synthetic missed-Socket thread root",
          reply_count: 1,
          reply_users: [SENDER_ID],
          subscribed: true,
          last_read: syntheticFixture.rootTs,
          latest_reply: syntheticFixture.replyTs,
        };
        const reply = {
          type: "message",
          user: SENDER_ID,
          ts: syntheticFixture.replyTs,
          thread_ts: syntheticFixture.rootTs,
          text: syntheticFixture.text,
        };
        sendJson(res, {
          ok: true,
          messages: url.searchParams.has("oldest") ? [parent, reply] : [parent],
          has_more: false,
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      const fixture = threadFixtures.get(ts);
      if (
        channel !== THREAD_CONVERSATION_ID ||
        !fixture
      ) {
        sendJson(res, { ok: false, error: "thread_not_found" });
        return;
      }
      if (threadRepliesRetryAfterSeconds > 0) {
        const retryAfter = threadRepliesRetryAfterSeconds;
        threadRepliesRetryAfterSeconds = 0;
        sendJson(
          res,
          { ok: false, error: "ratelimited" },
          429,
          { "retry-after": String(retryAfter) },
        );
        threadRepliesRateLimitServed.resolve();
        return;
      }
      if (url.searchParams.has("oldest") && threadTailFailure) {
        const failure = threadTailFailure;
        threadTailFailure = null;
        sendJson(res, { ok: false, error: failure.error });
        failure.served.resolve(call);
        return;
      }
      const parent = {
        type: "message",
        user: VIEWER_ID,
        ts,
        text: "Recovery thread root",
        reply_count: fixture.earlierReplies.length + 1,
        reply_users: [SENDER_ID],
        subscribed: fixture.subscribed,
        last_read: fixture.lastRead,
        latest_reply: fixture.replyTs,
      };
      const newestReply = {
        type: "message",
        ...(fixture.user ? { user: fixture.user } : {}),
        ts: fixture.replyTs,
        thread_ts: ts,
        text: fixture.text,
        ...(Array.isArray(fixture.blocks) ? { blocks: fixture.blocks } : {}),
        ...(fixture.subtype ? { subtype: fixture.subtype } : {}),
        ...(fixture.subtype === "bot_message"
          ? { bot_id: "BRECOVERYBOT" }
          : {}),
        ...(fixture.subtype === "file_share"
          ? { files: [{ id: "FRECOVERYFILE" }] }
          : {}),
      };
      const requestedOldest = url.searchParams.get("oldest");
      const requestedCursor = url.searchParams.get("cursor");
      const allTailMessages = [parent, ...fixture.earlierReplies, newestReply];
      const requestedLatest = url.searchParams.get("latest");
      const inclusive = url.searchParams.get("inclusive") === "true";
      const boundedTailMessages = allTailMessages.filter((message, index) => {
        if (index === 0) return true;
        if (requestedOldest) {
          const oldestOrder = Number(message.ts) - Number(requestedOldest);
          if (oldestOrder < 0 || (!inclusive && oldestOrder === 0)) return false;
        }
        if (requestedLatest) {
          const latestOrder = Number(message.ts) - Number(requestedLatest);
          if (latestOrder > 0 || (!inclusive && latestOrder === 0)) return false;
        }
        return true;
      });
      const cursorPage = /^thread-tail-page-(\d+)$/.exec(
        requestedCursor || "",
      );
      const pageNumber = cursorPage ? Number(cursorPage[1]) : 1;
      const pageStart = (pageNumber - 1) * 50;
      const messages = requestedOldest
        ? requestedOldest === fixture.replyTs
          ? [parent, newestReply]
          : boundedTailMessages.slice(pageStart, pageStart + 50)
        : [parent];
      const nextCursor =
        requestedOldest &&
        requestedOldest !== fixture.replyTs &&
        pageStart + 50 < boundedTailMessages.length
          ? `thread-tail-page-${pageNumber + 1}`
          : "";
      sendJson(res, {
        ok: true,
        messages,
        has_more: Boolean(nextCursor),
        response_metadata: {
          next_cursor: nextCursor,
        },
      });
      return;
    }

    if (method === "conversations.history") {
      const channel = url.searchParams.get("channel");
      if (/^DSYNTHETIC\d{3}$/.test(channel || "")) {
        sendJson(res, {
          ok: true,
          messages: [],
          has_more: false,
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      if (channel === THREAD_CONVERSATION_ID) {
        const fixture = threadFixtures.get(threadRootTs);
        if (threadConversationHistoryLag) {
          const lag = threadConversationHistoryLag;
          threadConversationHistoryLag = null;
          lag.served.resolve(call);
          sendJson(res, {
            ok: true,
            messages: [],
            has_more: false,
            response_metadata: { next_cursor: "" },
          });
          return;
        }
        const historyMessages = fixture
          ? [
              ...fixture.earlierReplies,
              {
                type: "message",
                ...(fixture.user ? { user: fixture.user } : {}),
                ts: fixture.replyTs,
                thread_ts: threadRootTs,
                text: fixture.text,
                ...(Array.isArray(fixture.blocks)
                  ? { blocks: fixture.blocks }
                  : {}),
                ...(fixture.subtype ? { subtype: fixture.subtype } : {}),
              },
            ]
              .filter((message) => message.subtype === "thread_broadcast")
              .sort((left, right) => Number(right.ts) - Number(left.ts))
          : [];
        sendJson(res, {
          ok: true,
          messages: historyMessages,
          has_more: false,
          response_metadata: { next_cursor: "" },
        });
        return;
      }
      sendJson(res, {
        ok: true,
        messages: messageTs
          ? [
              {
                type: "message",
                user: SENDER_ID,
                ts: messageTs,
                text: messageText,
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
          name: "recovery-sender",
          profile: {
            display_name: "Recovery Sender",
            real_name: "Recovery Sender",
          },
        },
      });
      return;
    }

    sendJson(res, { ok: false, error: "unknown_method" }, 404);
  });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/socket-mode-stuck") {
      // Accept TCP and then deliberately never complete the WebSocket upgrade.
      // With no client-side open deadline this socket remains CONNECTING forever.
      heldUpgradeSockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        heldUpgradeSockets.delete(socket);
        stuckUpgradeClosed.resolve();
      });
      stuckUpgradeSeen.resolve(socket);
      return;
    }
    if (url.pathname !== "/socket-mode-live") {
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
    stuckUpgradeSeen: stuckUpgradeSeen.promise,
    stuckUpgradeClosed: stuckUpgradeClosed.promise,
    replacementOpenRequested: replacementOpenRequested.promise,
    workingConnected: workingConnected.promise,
    connectionsOpenCalls: () => connectionsOpenCalls,
    workingConnectionCount: () => workingSockets.length,
    armUnread(text, { recent = false } = {}) {
      messageVersion += 1;
      const floor = Math.floor(Date.now() / 1000) + (recent ? 0 : -10);
      const seconds = Math.max(messageSeconds + 1, floor);
      messageSeconds = seconds;
      messageTs = `${seconds}.000${String(messageVersion).padStart(3, "0")}`;
      lastReadTs = `${seconds - 60}.000001`;
      messageText = text;
      return messageTs;
    },
    replayUnreadOnNextConnection(ts, text) {
      replayOnNextWorkingConnection = { ts, text };
    },
    armThreadUnread(
      text,
      {
        subscribed = true,
        subtype = null,
        user = SENDER_ID,
        earlierReplyCount = 0,
        earlierMentionIndex = null,
        earlierBroadcastIndex = null,
        earlierBroadcastText = null,
        earlierBroadcastBlocks = null,
        blocks = null,
      } = {},
    ) {
      const seconds = Math.floor(Date.now() / 1000) + 2 + ++eventVersion;
      threadRootTs = `${seconds - 60}.000100`;
      threadReplyTs = `${seconds}.000200`;
      threadReplyText = text;
      threadReplySubtype = subtype;
      threadReplyUser = user;
      threadSubscribed = subscribed;
      threadEarlierReplies = Array.from(
        { length: Math.max(0, Number(earlierReplyCount) || 0) },
        (_, index) => ({
          type: "message",
          user: SENDER_ID,
          ts: `${seconds - 59 + index}.000150`,
          thread_ts: threadRootTs,
          text:
            index === earlierMentionIndex
              ? `Missed direct mention for <@${VIEWER_ID}>`
              : index === earlierBroadcastIndex &&
                  typeof earlierBroadcastText === "string"
                ? earlierBroadcastText
              : `Earlier backlog reply ${index + 1}`,
          ...(index === earlierBroadcastIndex &&
          Array.isArray(earlierBroadcastBlocks)
            ? { blocks: earlierBroadcastBlocks }
            : {}),
          ...(index === earlierBroadcastIndex
            ? { subtype: "thread_broadcast" }
            : {}),
        }),
      );
      threadFixtures.set(threadRootTs, {
        replyTs: threadReplyTs,
        text: threadReplyText,
        blocks: Array.isArray(blocks) ? blocks : null,
        subtype: threadReplySubtype,
        user: threadReplyUser,
        subscribed: threadSubscribed,
        lastRead: threadRootTs,
        earlierReplies: threadEarlierReplies,
      });
      return {
        threadTs: threadRootTs,
        replyTs: threadReplyTs,
        mentionTs:
          Number.isInteger(earlierMentionIndex) &&
          threadEarlierReplies[earlierMentionIndex]
            ? threadEarlierReplies[earlierMentionIndex].ts
            : null,
        broadcastTs:
          Number.isInteger(earlierBroadcastIndex) &&
          threadEarlierReplies[earlierBroadcastIndex]
            ? threadEarlierReplies[earlierBroadcastIndex].ts
            : null,
      };
    },
    nextEventTs() {
      const seconds = Math.floor(Date.now() / 1000) + 30 + ++eventVersion;
      return `${seconds}.000${String(eventVersion).padStart(3, "0")}`;
    },
    releaseReplacementOpen() {
      if (replacementOpenReleased) return;
      replacementOpenReleased = true;
      replacementOpenGate.resolve();
    },
    failNextList() {
      failNextConversationList = true;
      failureServed = deferred();
      successfulListAfterFailure = deferred();
      return {
        failed: failureServed.promise,
        recovered: successfulListAfterFailure.promise,
      };
    },
    dropNextListTransport() {
      dropNextConversationListTransport = true;
    },
    setSyntheticConversationCount(count) {
      syntheticConversationCount = Math.max(0, Math.min(100, Number(count) || 0));
    },
    setSyntheticThreadDiscoveryCount(count) {
      syntheticThreadDiscoveryCount = Math.max(
        0,
        Math.min(20, Number(count) || 0),
      );
      syntheticConversationCount = Math.max(
        syntheticConversationCount,
        syntheticThreadDiscoveryCount,
      );
      for (let index = 0; index < syntheticThreadDiscoveryCount; index += 1) {
        const channel = `DSYNTHETIC${String(index).padStart(3, "0")}`;
        if (syntheticThreadFixtures.has(channel)) continue;
        const rootSeconds = syntheticThreadBaseSeconds + index * 2;
        syntheticThreadFixtures.set(channel, {
          rootTs: `${rootSeconds}.000100`,
          replyTs: `${rootSeconds + 1}.000200`,
          text: `Synthetic missed-Socket reply ${index + 1}`,
        });
      }
    },
    holdConversationInfo(target = 8) {
      if (conversationInfoHold) throw new Error("conversation info is already held");
      const hold = {
        target,
        startedCount: 0,
        started: deferred(),
        release: deferred(),
      };
      conversationInfoHold = hold;
      return {
        started: hold.started.promise,
        count: () => hold.startedCount,
        release() {
          hold.release.resolve();
        },
      };
    },
    stallNextConversationInfoBody() {
      const stall = { started: deferred() };
      nextConversationInfoBodyStall = stall;
      return { started: stall.started.promise };
    },
    stallNextAuthErrorBody() {
      if (nextAuthErrorBodyStall || stalledAuthErrorResponse) {
        throw new Error("an auth error body stall is already armed");
      }
      const stall = { started: deferred(), closed: deferred() };
      nextAuthErrorBodyStall = stall;
      return {
        started: stall.started.promise,
        closed: stall.closed.promise,
      };
    },
    failNextThreadRepliesRateLimit(retryAfterSeconds) {
      threadRepliesRetryAfterSeconds = retryAfterSeconds;
      threadRepliesRateLimitServed = deferred();
      return threadRepliesRateLimitServed.promise;
    },
    failNextSyntheticThreadRepliesRateLimit(retryAfterSeconds) {
      syntheticThreadRepliesRetryAfterSeconds = retryAfterSeconds;
      syntheticThreadRepliesRateLimitServed = deferred();
      return syntheticThreadRepliesRateLimitServed.promise;
    },
    failNextThreadTail(error = "internal_error") {
      if (threadTailFailure) throw new Error("a thread-tail failure is already armed");
      const served = deferred();
      threadTailFailure = { error, served };
      return served.promise;
    },
    lagNextThreadConversationHistory() {
      if (threadConversationHistoryLag) {
        throw new Error("a thread conversation-history lag is already armed");
      }
      const served = deferred();
      threadConversationHistoryLag = { served };
      return served.promise;
    },
    markThreadRead(threadTs, throughTs) {
      const fixture = threadFixtures.get(threadTs);
      if (!fixture) throw new Error(`unknown thread fixture ${threadTs}`);
      fixture.lastRead = throughTs;
    },
    appendThreadReply(
      threadTs,
      text,
      { subtype = null, user = SENDER_ID, blocks = null } = {},
    ) {
      const fixture = threadFixtures.get(threadTs);
      if (!fixture) throw new Error(`unknown thread fixture ${threadTs}`);
      fixture.earlierReplies.push({
        type: "message",
        ...(fixture.user ? { user: fixture.user } : {}),
        ts: fixture.replyTs,
        thread_ts: threadTs,
        text: fixture.text,
        ...(Array.isArray(fixture.blocks) ? { blocks: fixture.blocks } : {}),
        ...(fixture.subtype ? { subtype: fixture.subtype } : {}),
      });
      const seconds = Math.floor(Date.now() / 1000) + 2 + ++eventVersion;
      fixture.replyTs = `${seconds}.000200`;
      fixture.text = text;
      fixture.subtype = subtype;
      fixture.user = user;
      fixture.blocks = Array.isArray(blocks) ? blocks : null;
      threadRootTs = threadTs;
      threadReplyTs = fixture.replyTs;
      threadReplyText = text;
      threadReplySubtype = subtype;
      threadReplyUser = user;
      return fixture.replyTs;
    },
    holdNextConversationList() {
      if (nextConversationListHold || activeConversationListHold) {
        throw new Error("a conversations-list hold is already armed");
      }
      const hold = createOneShotHold();
      let released = false;
      nextConversationListHold = hold;
      return {
        started: hold.started.promise,
        get released() {
          return released;
        },
        release() {
          if (released) return;
          released = true;
          hold.release.resolve();
        },
      };
    },
    holdNextConnectionOpen() {
      if (nextConnectionOpenHold || activeConnectionOpenHold) {
        throw new Error("a connections-open hold is already armed");
      }
      const hold = createOneShotHold();
      nextConnectionOpenHold = hold;
      return {
        started: hold.started.promise,
        release: () => hold.release.resolve(),
      };
    },
    stallNextConnectionOpenBody() {
      if (nextConnectionOpenBodyStall) {
        throw new Error("a connections-open body stall is already armed");
      }
      const stall = { started: deferred(), closed: deferred() };
      nextConnectionOpenBodyStall = stall;
      return {
        started: stall.started.promise,
        closed: stall.closed.promise,
      };
    },
    dropLatestWorkingSocket() {
      const ws = workingSockets.at(-1);
      if (!ws || ws.readyState !== ws.OPEN) {
        throw new Error("working Socket Mode connection is not open");
      }
      ws.close(1012, "probe socket-down generation race");
    },
    sendMessageEvent(
      ts,
      text,
      {
        channel = CONVERSATION_ID,
        threadTs = null,
        subtype = null,
        user = SENDER_ID,
        blocks = null,
      } = {},
    ) {
      const ws = workingSockets.at(-1);
      return sendMessageEventOn(ws, ts, text, {
        channel,
        threadTs,
        subtype,
        user,
        blocks,
      });
    },
    count(method, channel = null) {
      return calls.filter(
        (call) => call.method === method && (channel == null || call.channel === channel),
      ).length;
    },
    countCompleted(method, channel = null) {
      return calls.filter(
        (call) =>
          call.completedAt != null &&
          call.method === method &&
          (channel == null || call.channel === channel),
      ).length;
    },
    async close() {
      if (!replacementOpenReleased) {
        replacementOpenReleased = true;
        replacementOpenGate.resolve();
      }
      nextConversationListHold?.release.resolve();
      activeConversationListHold?.release.resolve();
      nextConnectionOpenHold?.release.resolve();
      activeConnectionOpenHold?.release.resolve();
      for (const response of stalledConnectionOpenResponses) response.destroy();
      conversationInfoHold?.release.resolve();
      stalledConversationInfoResponse?.destroy();
      stalledAuthErrorResponse?.destroy();
      for (const socket of heldUpgradeSockets) socket.destroy();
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
    REPORT_VIEWER_SLACK_CONNECT_TIMEOUT_MS: String(CONNECT_TIMEOUT_MS),
    REPORT_VIEWER_SLACK_HELLO_TIMEOUT_MS: "500",
    REPORT_VIEWER_SLACK_RECONNECT_BASE_MS: "50",
    SLACK_NOTIF_RETRY_BASE_MS: String(RETRY_BASE_MS),
    // Keep the periodic correctness floor out of these narrowly-driven cases;
    // the explicit handshake and retry paths must be what recovers each card.
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: String(SOCKET_DOWN_FLOOR_MS),
    SLACK_NOTIF_RECOVERY_TICK_MS: "25",
    SLACK_REVALIDATE_FLOOR_MS: "1",
  });

  // The user token is seeded into secrets.json, not the launched env: the
  // owner cutover below Connects a second one, which an env token would hide
  // (409).
  await harness.restart(
    { SLACK_APP_TOKEN: APP_TOKEN },
    { secrets: { "slack.userToken": USER_TOKEN } },
  );

  const stuckSeen = await outcome(mock.stuckUpgradeSeen, DEADLINE_MS, "stuck WebSocket upgrade");
  check(
    "report-viewer connected to the deliberately stuck WebSocket endpoint",
    Boolean(stuckSeen.value),
    stuckSeen.error?.message || "",
  );

  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-recovery-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  const expectedId = `slack:${CONVERSATION_ID}`;
  check(
    "subscriber starts empty while Socket Mode is stuck before open",
    !client.entities.has(expectedId),
  );

  const replacementRequested = await outcome(
    mock.replacementOpenRequested,
    DEADLINE_MS,
    "replacement connections.open",
  );
  check(
    "the WebSocket open deadline fired for the stuck transport",
    harness.logs().includes("websocket did not open within"),
    harness.logs().slice(-500),
  );
  check(
    "the timeout automatically requested a replacement Socket Mode URL",
    replacementRequested.value === 2 && mock.connectionsOpenCalls() === 2,
    replacementRequested.error?.message || `calls=${mock.connectionsOpenCalls()}`,
  );

  const firstTs = mock.armUnread("Recovered without a browser GET");
  const firstDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === firstTs,
    DEADLINE_MS,
  );
  const replacementStartedAt = Date.now();
  mock.releaseReplacementOpen();
  const [workingConnected, firstDelta] = await Promise.all([
    outcome(mock.workingConnected, DEADLINE_MS, "working Socket Mode connection"),
    outcome(firstDeltaPromise, DEADLINE_MS, "recovered Slack notification"),
  ]);
  const firstRecoveryMs = Date.now() - replacementStartedAt;
  check(
    "the replacement completed Socket Mode hello",
    Boolean(workingConnected.value),
    workingConnected.error?.message || "",
  );
  check(
    "open-timeout recovery delivered the notification without a browser GET",
    Boolean(firstDelta.value) &&
      client.entities.get(expectedId)?.raw?.latestTs === firstTs &&
      firstRecoveryMs < DEADLINE_MS,
    JSON.stringify({
      elapsedMs: firstRecoveryMs,
      error: firstDelta.error?.message || null,
      latestTs: client.entities.get(expectedId)?.raw?.latestTs || null,
    }),
  );

  // fetch() resolves when response headers arrive. A deadline cleared at that
  // point leaves apps.connections.open hung forever if Slack's 200 body stalls,
  // preventing the Socket Mode supervisor from ever requesting another URL.
  const openBodyStall = mock.stallNextConnectionOpenBody();
  const opensBeforeBodyStall = mock.connectionsOpenCalls();
  const connectionsBeforeBodyStall = mock.workingConnectionCount();
  const bodyStallStartedAt = Date.now();
  mock.dropLatestWorkingSocket();
  const [bodyStallStarted, bodyStallClosed] = await Promise.all([
    outcome(openBodyStall.started, DEADLINE_MS, "connections.open held body"),
    outcome(openBodyStall.closed, DEADLINE_MS, "connections.open held body abort"),
  ]);
  check(
    "the Socket Mode reconnect reached a 200 response whose body was deliberately held",
    Boolean(bodyStallStarted.value),
    bodyStallStarted.error?.message || "",
  );
  check(
    "the connections.open deadline remains armed through body consumption",
    !bodyStallClosed.error && Date.now() - bodyStallStartedAt < DEADLINE_MS,
    bodyStallClosed.error?.message || `elapsedMs=${Date.now() - bodyStallStartedAt}`,
  );
  const bodyStallRecovery = await outcome(
    waitUntil(
      () =>
        mock.connectionsOpenCalls() >= opensBeforeBodyStall + 2 &&
        mock.workingConnectionCount() > connectionsBeforeBodyStall,
      DEADLINE_MS,
      "Socket Mode recovery after held connections.open body",
    ),
    DEADLINE_MS + 100,
    "Socket Mode recovery after held connections.open body",
  );
  check(
    "a held connections.open body is followed by an autonomous replacement connection",
    Boolean(bodyStallRecovery.value),
    bodyStallRecovery.error?.message ||
      JSON.stringify({
        opens: `${opensBeforeBodyStall}->${mock.connectionsOpenCalls()}`,
        connections: `${connectionsBeforeBodyStall}->${mock.workingConnectionCount()}`,
      }),
  );

  // --- Recoverable REST failure: retain v1, retry autonomously, publish v2. ---
  await sleep(100); // let the hello-triggered read and connector bump fully settle
  const listCallsBeforeFailure = mock.count("users.conversations");
  const messagesBeforeFailure = client.messages.length;
  const failure = mock.failNextList();
  const secondText = "Recovered by the server-owned retry";
  const secondTs = mock.armUnread(secondText);
  const secondDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === secondTs,
    DEADLINE_MS,
  );
  const retryStartedAt = Date.now();
  // Keep v2 OUT of the exact-target path. An unrelated event may read only its
  // own target; it must not launch users.conversations. Then explicitly drive a
  // probe-only full floor so this case can exercise autonomous failure recovery
  // without restoring the old per-event broad fan-out.
  const ack = await outcome(
    mock.sendMessageEvent(
      mock.nextEventTs(),
      "Unrelated event stays on its exact target",
      { channel: TRIGGER_CONVERSATION_ID },
    ),
    DEADLINE_MS,
    "Socket Mode event ACK",
  );
  await sleep(150);
  const listCallsAfterUnrelatedEvent = mock.count("users.conversations");
  check(
    "a Socket message target does not force a broad notification sweep",
    Boolean(ack.value) && listCallsAfterUnrelatedEvent === listCallsBeforeFailure,
    JSON.stringify({
      ackError: ack.error?.message || null,
      listCalls: `${listCallsBeforeFailure}->${listCallsAfterUnrelatedEvent}`,
    }),
  );
  const forcedFullRead = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const failedRead = await outcome(failure.failed, DEADLINE_MS, "recoverable Slack API failure");
  check(
    "the explicitly driven full floor hit the injected recoverable failure",
    Boolean(ack.value) && failedRead.error == null,
    ack.error?.message || failedRead.error?.message || "",
  );

  // The test-only trigger observes the failed publication. It does not perform
  // a second read; after this assertion only the server retry can produce v2.
  await forcedFullRead;
  const duringFailure = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications?cached=1`,
  ).then((response) => response.json());
  const retained = duringFailure.notifications?.find(
    (notification) => notification.id === CONVERSATION_ID,
  );
  const removedDuringFailure = client.messages
    .slice(messagesBeforeFailure)
    .some(
      (message) =>
        message.type === "delta" &&
        message.removed === true &&
        message.notification?.id === expectedId,
    );
  check(
    "a recoverable failed read retains the last good legacy and unified card",
    retained?.latestTs === firstTs &&
      client.entities.get(expectedId)?.raw?.latestTs === firstTs &&
      !removedDuringFailure,
    JSON.stringify({
      error: duringFailure.error || null,
      legacyTs: retained?.latestTs || null,
      unifiedTs: client.entities.get(expectedId)?.raw?.latestTs || null,
      removedDuringFailure,
    }),
  );

  const successfulRetry = await outcome(
    failure.recovered,
    DEADLINE_MS,
    "automatic successful Slack retry",
  );
  const v2BeforeSuccessfulRetry = client.messages.some(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === secondTs,
  );
  const secondDelta = await outcome(
    secondDeltaPromise,
    DEADLINE_MS,
    "notification update after retry",
  );
  const retryRecoveryMs = Date.now() - retryStartedAt;
  check(
    "the recoverable failure scheduled a successful server-owned retry",
    successfulRetry.error == null &&
      !v2BeforeSuccessfulRetry &&
      Boolean(secondDelta.value) &&
      retryRecoveryMs < DEADLINE_MS,
    JSON.stringify({
      elapsedMs: retryRecoveryMs,
      retryError: successfulRetry.error?.message || null,
      v2BeforeSuccessfulRetry,
      deltaError: secondDelta.error?.message || null,
    }),
  );

  const afterRecovery = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  ).then((response) => response.json());
  const recovered = afterRecovery.notifications?.find(
    (notification) => notification.id === CONVERSATION_ID,
  );
  check(
    "the retry replaces the retained card with newer activity and clears the error",
    recovered?.latestTs === secondTs &&
      afterRecovery.error == null &&
      client.entities.get(expectedId)?.raw?.latestTs === secondTs,
    JSON.stringify({
      error: afterRecovery.error || null,
      legacyTs: recovered?.latestTs || null,
      unifiedTs: client.entities.get(expectedId)?.raw?.latestTs || null,
    }),
  );
  check(
    "one failed attempt produced one bounded retry, not overlapping Slack sweeps",
    mock.count("users.conversations") === listCallsBeforeFailure + 2,
    `calls=${listCallsBeforeFailure}->${mock.count("users.conversations")}`,
  );

  // --- Silent-ready generation: REST knowledge must not mask a Socket miss. ---
  // Do NOT send the new DM through Socket Mode. Let the Messages surface read
  // and index that exact timestamp first, then explicitly drive the periodic
  // five-minute broad reconstruction. The card must recover, but that is
  // only half the contract: the generation that silently missed it must also be
  // discarded so future notifications return to push delivery.
  await sleep(120);
  const silentText = "Recovered after Messages REST saw the silent miss";
  const silentTs = mock.armUnread(silentText, { recent: true });
  const historyResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/messages/conversations/${CONVERSATION_ID}/history?fresh=1`,
  );
  const historyData = await historyResponse.json();
  check(
    "Messages REST observes the silently-missed timestamp before notification recovery",
    historyResponse.ok &&
      historyData.messages?.some((message) => message.ts === silentTs),
    JSON.stringify({ status: historyResponse.status, ids: historyData.messages?.map((m) => m.ts) }),
  );

  const socketsBeforeSilentRecovery = mock.workingConnectionCount();
  const opensBeforeSilentRecovery = mock.connectionsOpenCalls();
  mock.replayUnreadOnNextConnection(silentTs, silentText);
  const silentDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === silentTs,
    DEADLINE_MS,
  );
  const silentFloor = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    }).then((response) => response.json()),
    DEADLINE_MS,
    "silent-miss five-minute broad reconstruction",
  );
  const [silentRead, silentDelta, silentReconnect] = await Promise.all([
    silentFloor,
    outcome(silentDeltaPromise, DEADLINE_MS, "silent-miss notification recovery"),
    outcome(
      waitUntil(
        () =>
          mock.connectionsOpenCalls() > opensBeforeSilentRecovery &&
          mock.workingConnectionCount() > socketsBeforeSilentRecovery,
        2_000,
        "fresh Socket generation after silent miss",
      ),
      2_200,
      "silent-miss Socket recycle",
    ),
  ]);
  check(
    "the correctness read publishes activity that the ready Socket missed",
    silentRead.error == null &&
      silentDelta.error == null &&
      client.entities.get(expectedId)?.raw?.latestTs === silentTs,
    JSON.stringify({
      readError: silentRead.error?.message || null,
      deltaError: silentDelta.error?.message || null,
      latestTs: client.entities.get(expectedId)?.raw?.latestTs || null,
    }),
  );
  check(
    "REST-known activity still forces a fresh Socket generation",
    silentReconnect.error == null &&
      mock.connectionsOpenCalls() > opensBeforeSilentRecovery &&
      mock.workingConnectionCount() > socketsBeforeSilentRecovery,
    JSON.stringify({
      error: silentReconnect.error?.message || null,
      opens: `${opensBeforeSilentRecovery}->${mock.connectionsOpenCalls()}`,
      sockets: `${socketsBeforeSilentRecovery}->${mock.workingConnectionCount()}`,
    }),
  );

  // --- Socket-down generation race: old clean A cannot discharge newer B. ---
  // Hold refresh A after it has launched, then drop its ready Socket and hold
  // the replacement connection open. The close must queue a follow-up owned by
  // this newer outage even though A is already in flight; the ordinary 60-second
  // correctness floor cannot be what launches it.
  await sleep(180);
  const heldRefresh = mock.holdNextConversationList();
  const raceText = "Clean refresh A held across newer socket outage B";
  const raceTs = mock.armUnread(raceText);
  const raceDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === raceTs,
    DEADLINE_MS,
  );
  const refreshARequest = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const refreshAHeld = await outcome(
    heldRefresh.started,
    DEADLINE_MS,
    "clean refresh A held in users.conversations",
  );
  const historyBeforeRace = mock.count("conversations.history", CONVERSATION_ID);
  const raceAck = outcome(
    mock.sendMessageEvent(raceTs, raceText),
    DEADLINE_MS,
    "generation-race target ACK",
  );
  // The ACKed event also schedules its exact-target read (75 ms debounce, its
  // own info + history). Let it land before outage B's window opens, or it
  // races the window's end and counts as B's (CI 2026-10-31: info/history 3/3).
  await outcome(
    waitUntil(() => mock.count("conversations.history", CONVERSATION_ID) > historyBeforeRace, 1_000, "race event target read"),
    1_100,
    "race event target read",
  );
  const replacementHold = mock.holdNextConnectionOpen();
  const socketsBeforeGenerationRace = mock.workingConnectionCount();
  mock.dropLatestWorkingSocket();
  const outageBStarted = await outcome(
    replacementHold.started,
    DEADLINE_MS,
    "newer socket outage B replacement attempt",
  );
  const listCallsWithAHeld = mock.count("users.conversations");
  const callsWithAHeld = mock.calls.length;
  const fastCatchupStartedAt = Date.now();
  heldRefresh.release();
  const [raceAckResult, raceDelta, fastCatchup] = await Promise.all([
    raceAck,
    outcome(raceDeltaPromise, DEADLINE_MS, "clean refresh A publication"),
    outcome(
      waitUntil(
        () => mock.count("users.conversations") > listCallsWithAHeld,
        1_200,
        "newer outage B fast REST catch-up",
      ),
      1_300,
      "socket-down generation catch-up",
    ),
  ]);
  const fastCatchupMs = Date.now() - fastCatchupStartedAt;
  await refreshARequest;
  const catchupCalls = mock.calls.slice(callsWithAHeld);
  const catchupInfoCalls = catchupCalls.filter(
    (call) => call.method === "conversations.info",
  ).length;
  const catchupHistoryCalls = catchupCalls.filter(
    (call) => call.method === "conversations.history",
  ).length;
  const catchupReplyCalls = catchupCalls.filter(
    (call) => call.method === "conversations.replies",
  ).length;
  check(
    "a newer socket-down generation queues one bounded catch-up behind an older full read",
    refreshAHeld.error == null &&
      outageBStarted.error == null &&
      raceAckResult.error == null &&
      raceDelta.error == null &&
      fastCatchup.error == null &&
      fastCatchupMs < 1_200 &&
      mock.count("users.conversations") === listCallsWithAHeld + 1 &&
      catchupInfoCalls <= 2 &&
      catchupHistoryCalls <= 2 &&
      catchupReplyCalls <= 4,
    JSON.stringify({
      heldError: refreshAHeld.error?.message || null,
      outageError: outageBStarted.error?.message || null,
      ackError: raceAckResult.error?.message || null,
      deltaError: raceDelta.error?.message || null,
      catchupError: fastCatchup.error?.message || null,
      elapsedMs: fastCatchupMs,
      listCalls: `${listCallsWithAHeld}->${mock.count("users.conversations")}`,
      methodCalls: {
        info: catchupInfoCalls,
        history: catchupHistoryCalls,
        replies: catchupReplyCalls,
      },
    }),
  );

  // Join the already-launched outage catch-up as a barrier: its cache is fresh,
  // so this GET cannot launch another read. With that first clean pass complete,
  // arm newer unread activity WITHOUT a Socket event. The replacement open is
  // still held above, so only another socket-down floor can discover it (the
  // ordinary correctness floor is configured to 60 seconds for this probe).
  const cleanCatchupResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  );
  const cleanCatchup = await cleanCatchupResponse.json();
  const persistentText = "Recovered by a later floor while Socket stayed down";
  const persistentTs = mock.armUnread(persistentText);
  const persistentListCallsBefore = mock.count("users.conversations");
  const persistentStartedAt = Date.now();
  const persistentDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === persistentTs,
    PERSISTENT_FLOOR_DEADLINE_MS,
  );
  const [persistentDelta, persistentRead] = await Promise.all([
    outcome(
      persistentDeltaPromise,
      PERSISTENT_FLOOR_DEADLINE_MS + 100,
      "persistent socket-down floor publication",
    ),
    outcome(
      waitUntil(
        () => mock.count("users.conversations") > persistentListCallsBefore,
        PERSISTENT_FLOOR_DEADLINE_MS,
        "persistent socket-down floor REST read",
      ),
      PERSISTENT_FLOOR_DEADLINE_MS + 100,
      "persistent socket-down floor REST read",
    ),
  ]);
  const persistentCatchupMs = Date.now() - persistentStartedAt;
  check(
    "a clean REST catch-up does not stop the floor while Socket Mode stays down",
    cleanCatchupResponse.ok &&
      cleanCatchup.notifications?.some((notification) => notification.latestTs === raceTs) &&
      persistentRead.error == null &&
      persistentDelta.error == null &&
      persistentCatchupMs < PERSISTENT_FLOOR_DEADLINE_MS &&
      mock.workingConnectionCount() === socketsBeforeGenerationRace,
    JSON.stringify({
      cleanStatus: cleanCatchupResponse.status,
      cleanLatest: cleanCatchup.notifications?.[0]?.latestTs || null,
      readError: persistentRead.error?.message || null,
      deltaError: persistentDelta.error?.message || null,
      elapsedMs: persistentCatchupMs,
      listCalls: `${persistentListCallsBefore}->${mock.count("users.conversations")}`,
      sockets: `${socketsBeforeGenerationRace}->${mock.workingConnectionCount()}`,
    }),
  );
  const listCallsBeforeSocketRestore = mock.count("users.conversations");
  replacementHold.release();
  await waitUntil(
    () => mock.workingConnectionCount() > socketsBeforeGenerationRace,
    DEADLINE_MS,
    "Socket Mode reconnect after generation-race hold",
  );
  await waitUntil(
    () => mock.count("users.conversations") > listCallsBeforeSocketRestore,
    DEADLINE_MS,
    "Socket restoration catch-up",
  );
  const restoredCatchupResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  );
  await restoredCatchupResponse.json();
  check(
    "the restored Socket generation completes its catch-up before target-only cases",
    restoredCatchupResponse.ok,
    `status=${restoredCatchupResponse.status}`,
  );

  // --- Ready -> down owns an immediate catch-up, even after a fresh read. ---
  // The GET above joined the reconnect's bounded reconstruction and returned only
  // after it completed. Drop that ready Socket immediately, while holding both
  // its replacement open and the next workspace list. The close itself must
  // launch exactly one new bounded catch-up well before the scaled 250ms floor.
  const immediateCatchupHold = mock.holdNextConversationList();
  const immediateReplacementHold = mock.holdNextConnectionOpen();
  const immediateListCallsBefore = mock.count("users.conversations");
  const immediateCompletedListsBefore = mock.countCompleted("users.conversations");
  const socketsBeforeImmediateOutage = mock.workingConnectionCount();
  const immediateOutageAt = Date.now();
  mock.dropLatestWorkingSocket();
  const [immediateCatchupStarted, immediateReplacementStarted] = await Promise.all([
    outcome(
      immediateCatchupHold.started,
      SOCKET_DOWN_FLOOR_MS + 100,
      "immediate post-read socket-down catch-up",
    ),
    outcome(
      immediateReplacementHold.started,
      DEADLINE_MS,
      "post-read outage replacement hold",
    ),
  ]);
  const immediateCatchupDelayMs = immediateCatchupStarted.value?.at - immediateOutageAt;
  check(
    "a just-completed read does not suppress this outage's bounded catch-up",
    immediateCatchupStarted.error == null &&
      immediateReplacementStarted.error == null &&
      Number.isFinite(immediateCatchupDelayMs) &&
      immediateCatchupDelayMs < IMMEDIATE_OUTAGE_DEADLINE_MS &&
      mock.count("users.conversations") === immediateListCallsBefore + 1 &&
      immediateCatchupHold.released === false &&
      mock.workingConnectionCount() === socketsBeforeImmediateOutage,
    JSON.stringify({
      catchupError: immediateCatchupStarted.error?.message || null,
      replacementError: immediateReplacementStarted.error?.message || null,
      elapsedMs: immediateCatchupDelayMs,
      deadlineMs: IMMEDIATE_OUTAGE_DEADLINE_MS,
      floorMs: SOCKET_DOWN_FLOOR_MS,
      list: `${immediateListCallsBefore}->${mock.count("users.conversations")}`,
      released: immediateCatchupHold.released,
      sockets: `${socketsBeforeImmediateOutage}->${mock.workingConnectionCount()}`,
    }),
  );

  const immediateCatchupResponsePromise = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  );
  immediateCatchupHold.release();
  const immediateCatchupResponse = await immediateCatchupResponsePromise;
  await immediateCatchupResponse.json();
  await waitUntil(
    () =>
      mock.countCompleted("users.conversations") > immediateCompletedListsBefore,
    DEADLINE_MS,
    "completed immediate post-read outage catch-up",
  );

  const listCallsBeforeImmediateRestore = mock.count("users.conversations");
  immediateReplacementHold.release();
  await waitUntil(
    () => mock.workingConnectionCount() > socketsBeforeImmediateOutage,
    DEADLINE_MS,
    "Socket Mode restore after immediate post-read outage",
  );
  await waitUntil(
    () => mock.count("users.conversations") > listCallsBeforeImmediateRestore,
    DEADLINE_MS,
    "post-read outage restoration catch-up",
  );
  const immediateRestoreResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  );
  await immediateRestoreResponse.json();

  // --- Exact thread target: do not wait for the workspace-wide sweep. ---
  // Hold the full backstop at users.conversations. An ordinary (non-broadcast)
  // reply must still take the target lane through exact info + replies head/tail,
  // birth only the thread card, and publish before the held list is released.
  const targetedThreadText = "Targeted thread reply arrives on the fast lane";
  const targetedThread = mock.armThreadUnread(targetedThreadText);
  const targetedThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${targetedThread.threadTs}`;
  const targetedParentId = `slack:${THREAD_CONVERSATION_ID}`;
  const threadBackstop = mock.holdNextConversationList();
  const completedListsBeforeThread = mock.countCompleted("users.conversations");
  const listCallsBeforeThread = mock.count("users.conversations");
  const callsBeforeThread = mock.calls.length;
  const messagesBeforeThread = client.messages.length;
  const targetedThreadDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === targetedThreadId &&
      message.notification?.raw?.type === "thread" &&
      message.notification?.raw?.latestTs === targetedThread.replyTs &&
      message.notification?.raw?.ref?.threadTs === targetedThread.threadTs,
    1_500,
  );
  const threadBackstopRequest = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const threadBackstopStarted = await outcome(
    threadBackstop.started,
    DEADLINE_MS,
    "held thread full backstop",
  );
  const [targetedThreadAck, targetedThreadDelta] = await Promise.all([
      outcome(
        mock.sendMessageEvent(
          targetedThread.replyTs,
          targetedThreadText,
          {
            channel: THREAD_CONVERSATION_ID,
            threadTs: targetedThread.threadTs,
          },
        ),
        DEADLINE_MS,
        "targeted thread ACK",
      ),
      outcome(targetedThreadDeltaPromise, 1_700, "targeted thread delta"),
    ]);
  const threadCallsWhileHeld = mock.calls.slice(callsBeforeThread);
  const exactThreadInfoCalls = threadCallsWhileHeld.filter(
    (call) =>
      call.method === "conversations.info" &&
      call.channel === THREAD_CONVERSATION_ID,
  );
  const exactThreadReplyCalls = threadCallsWhileHeld.filter(
    (call) =>
      call.method === "conversations.replies" &&
      call.channel === THREAD_CONVERSATION_ID &&
      call.ts === targetedThread.threadTs,
  );
  const targetedThreadEntity = client.entities.get(targetedThreadId);
  const parentBornWhileHeld = client.messages
    .slice(messagesBeforeThread)
    .some(
      (message) =>
        message.type === "delta" &&
        message.removed !== true &&
        message.notification?.id === targetedParentId,
    );
  check(
    "an ordinary Socket thread reply publishes its exact thread card before the full sweep",
    targetedThreadAck.error == null &&
      threadBackstopStarted.error == null &&
      targetedThreadDelta.error == null &&
      threadBackstop.released === false &&
      targetedThreadEntity?.state === "unread" &&
      targetedThreadEntity?.type === "thread-reply" &&
      targetedThreadEntity?.priority === "action" &&
      targetedThreadEntity?.raw?.summary === targetedThreadText &&
      targetedThreadEntity?.raw?.ref?.conversationId === THREAD_CONVERSATION_ID &&
      targetedThreadEntity?.raw?.ref?.threadTs === targetedThread.threadTs &&
      targetedThreadEntity?.raw?.ref?.ts === targetedThread.replyTs &&
      targetedThreadEntity?.raw?.latestTs === targetedThread.replyTs &&
      targetedThreadDelta.value?.alert?.toast === true &&
      targetedThreadDelta.value?.alert?.os === true,
    JSON.stringify({
      ackError: targetedThreadAck.error?.message || null,
      holdError: threadBackstopStarted.error?.message || null,
      deltaError: targetedThreadDelta.error?.message || null,
      released: threadBackstop.released,
      entity: targetedThreadEntity || null,
      alert: targetedThreadDelta.value?.alert || null,
    }),
  );
  check(
    "the thread target uses exact info plus replies head/tail and no workspace list",
    mock.count("users.conversations") === listCallsBeforeThread + 1 &&
      exactThreadInfoCalls.length === 1 &&
      exactThreadReplyCalls.length === 2 &&
      exactThreadReplyCalls.some((call) => call.oldest == null) &&
      exactThreadReplyCalls.some((call) => call.oldest === targetedThread.threadTs) &&
      !threadCallsWhileHeld.some(
        (call) =>
          call.method === "conversations.history" &&
          call.channel === THREAD_CONVERSATION_ID,
      ),
    JSON.stringify({
      list: `${listCallsBeforeThread}->${mock.count("users.conversations")}`,
      info: exactThreadInfoCalls.length,
      replies: exactThreadReplyCalls.map((call) => ({ ts: call.ts, oldest: call.oldest })),
      calls: threadCallsWhileHeld.map(
        (call) => `${call.method}:${call.channel || ""}:${call.oldest || ""}`,
      ),
    }),
  );
  check(
    "an ordinary targeted thread reply does not also birth its parent channel card",
    !client.entities.has(targetedParentId) && !parentBornWhileHeld,
    JSON.stringify({
      parentEntity: client.entities.get(targetedParentId) || null,
      parentBornWhileHeld,
    }),
  );

  // A user-token head can see the event before the unread-tail call succeeds.
  // Visibility is enough to consume viewer-owned activity, but it is not a
  // completed notification decision: the exact target must retry the failed
  // tail and publish without waiting for the held full reconstruction.
  const retriedThreadText = "Thread tail recovers after a transient failure";
  const retriedThread = mock.armThreadUnread(retriedThreadText);
  const retriedThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${retriedThread.threadTs}`;
  const retriedTailServed = mock.failNextThreadTail();
  const retriedCallsBefore = mock.calls.length;
  const retriedDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === retriedThreadId &&
      message.notification?.raw?.latestTs === retriedThread.replyTs,
    2_000,
  );
  const [retriedAck, retriedFailure, retriedDelta] = await Promise.all([
    outcome(
      mock.sendMessageEvent(
        retriedThread.replyTs,
        retriedThreadText,
        {
          channel: THREAD_CONVERSATION_ID,
          threadTs: retriedThread.threadTs,
        },
      ),
      DEADLINE_MS,
      "transient-tail thread ACK",
    ),
    outcome(retriedTailServed, DEADLINE_MS, "transient thread-tail failure"),
    outcome(retriedDeltaPromise, 2_200, "retried thread-target delta"),
  ]);
  const retriedCalls = mock.calls.slice(retriedCallsBefore);
  const retriedHeads = retriedCalls.filter(
    (call) =>
      call.method === "conversations.replies" &&
      call.ts === retriedThread.threadTs &&
      call.oldest == null,
  );
  const retriedTails = retriedCalls.filter(
    (call) =>
      call.method === "conversations.replies" &&
      call.ts === retriedThread.threadTs &&
      call.oldest === retriedThread.threadTs,
  );
  check(
    "a visible thread target retries a transient tail failure before the full sweep",
    retriedAck.error == null &&
      retriedFailure.error == null &&
      retriedDelta.error == null &&
      threadBackstop.released === false &&
      retriedHeads.length === 2 &&
      retriedTails.length === 2 &&
      client.entities.get(retriedThreadId)?.raw?.summary === retriedThreadText &&
      client.entities.get(retriedThreadId)?.raw?.latestTs === retriedThread.replyTs,
    JSON.stringify({
      ackError: retriedAck.error?.message || null,
      failureError: retriedFailure.error?.message || null,
      deltaError: retriedDelta.error?.message || null,
      released: threadBackstop.released,
      heads: retriedHeads.length,
      tails: retriedTails.length,
      entity: client.entities.get(retriedThreadId) || null,
    }),
  );

  const busyThreadText = "Newest reply after a fifty-message thread backlog";
  const busyThread = mock.armThreadUnread(busyThreadText, {
    earlierReplyCount: 55,
  });
  const busyThreadId = `slack:${THREAD_CONVERSATION_ID}:${busyThread.threadTs}`;
  const busyCallsBefore = mock.calls.length;
  const busyDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === busyThreadId &&
      message.notification?.raw?.latestTs === busyThread.replyTs,
    1_500,
  );
  const [busyAck, busyDelta] = await Promise.all([
    outcome(
      mock.sendMessageEvent(
        busyThread.replyTs,
        busyThreadText,
        {
          channel: THREAD_CONVERSATION_ID,
          threadTs: busyThread.threadTs,
        },
      ),
      DEADLINE_MS,
      "busy thread ACK",
    ),
    outcome(busyDeltaPromise, 1_700, "busy thread target delta"),
  ]);
  const busyReplyCalls = mock.calls.slice(busyCallsBefore).filter(
    (call) =>
      call.method === "conversations.replies" &&
      call.ts === busyThread.threadTs,
  );
  check(
    "a >50-reply thread uses a bounded target window instead of rereading page one",
    busyAck.error == null &&
      busyDelta.error == null &&
      threadBackstop.released === false &&
      busyReplyCalls.length === 3 &&
      busyReplyCalls.some((call) => call.oldest == null) &&
      busyReplyCalls.some((call) => call.oldest === busyThread.threadTs) &&
      busyReplyCalls.some(
        (call) =>
          call.oldest === busyThread.replyTs &&
          call.inclusive === "true",
      ) &&
      client.entities.get(busyThreadId)?.raw?.latestTs === busyThread.replyTs &&
      client.entities.get(busyThreadId)?.raw?.summary === busyThreadText,
    JSON.stringify({
      ackError: busyAck.error?.message || null,
      deltaError: busyDelta.error?.message || null,
      released: threadBackstop.released,
      replies: busyReplyCalls.map((call) => ({
        oldest: call.oldest,
        inclusive: call.inclusive,
      })),
      entity: client.entities.get(busyThreadId) || null,
    }),
  );

  // If Socket Mode misses the actual mention but delivers a later ordinary
  // reply, the queue has only the latest activity watermark. Slack returns
  // conversations.replies oldest-first, so the mention can sit just beyond the
  // first 50 while the latest-window proof sees only the ordinary reply. The
  // persisted mention-scan cursor must advance rather than complete no-card.
  const pagedMentionThread = mock.armThreadUnread(
    "Ordinary reply after a missed direct mention",
    {
      subscribed: false,
      earlierReplyCount: 51,
      earlierMentionIndex: 49,
    },
  );
  const pagedMentionThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${pagedMentionThread.threadTs}`;
  const pagedMentionCallsBefore = mock.calls.length;
  const pagedMentionDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === pagedMentionThreadId &&
      message.notification?.raw?.latestMentionTs ===
        pagedMentionThread.mentionTs,
    2_000,
  );
  const [pagedMentionAck, pagedMentionDelta] = await Promise.all([
    outcome(
      mock.sendMessageEvent(
        pagedMentionThread.replyTs,
        "Ordinary reply after a missed direct mention",
        {
          channel: THREAD_CONVERSATION_ID,
          threadTs: pagedMentionThread.threadTs,
        },
      ),
      DEADLINE_MS,
      "paged missed-mention ACK",
    ),
    outcome(pagedMentionDeltaPromise, 2_200, "paged missed-mention delta"),
  ]);
  const pagedMentionReplyCalls = mock.calls
    .slice(pagedMentionCallsBefore)
    .filter(
      (call) =>
        call.method === "conversations.replies" &&
        call.ts === pagedMentionThread.threadTs,
    );
  const pagedMentionEntity = client.entities.get(pagedMentionThreadId);
  check(
    "an oldest-first reply cursor recovers a missed mention beyond page one",
    pagedMentionAck.error == null &&
      pagedMentionDelta.error == null &&
      threadBackstop.released === false &&
      pagedMentionReplyCalls.filter((call) => call.oldest == null).length === 2 &&
      pagedMentionReplyCalls.some(
        (call) =>
          call.oldest === pagedMentionThread.threadTs &&
          call.cursor == null,
      ) &&
      pagedMentionReplyCalls.some(
        (call) =>
          call.oldest === pagedMentionThread.threadTs &&
          call.cursor === "thread-tail-page-2",
      ) &&
      pagedMentionEntity?.raw?.latestTs === pagedMentionThread.mentionTs &&
      pagedMentionEntity?.raw?.latestMentionTs ===
        pagedMentionThread.mentionTs &&
      pagedMentionEntity?.raw?.mentionCount === 1 &&
      !client.entities.has(`slack:${THREAD_CONVERSATION_ID}`),
    JSON.stringify({
      ackError: pagedMentionAck.error?.message || null,
      deltaError: pagedMentionDelta.error?.message || null,
      released: threadBackstop.released,
      replies: pagedMentionReplyCalls.map((call) => ({
        oldest: call.oldest,
        cursor: call.cursor,
      })),
      entity: pagedMentionEntity || null,
    }),
  );

  const mentionsLevelResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: THREAD_CONVERSATION_ID,
        level: "mentions",
        name: "recovery-thread",
      }),
    },
  );
  const subscribedMentionThread = mock.armThreadUnread(
    "Ordinary reply after a missed subscribed-thread mention",
    {
      subscribed: true,
      earlierReplyCount: 51,
      earlierMentionIndex: 49,
    },
  );
  const subscribedMentionThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${subscribedMentionThread.threadTs}`;
  const subscribedMentionCallsBefore = mock.calls.length;
  const subscribedMentionDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === subscribedMentionThreadId &&
      message.notification?.raw?.mentionCount === 1,
    2_000,
  );
  const [subscribedMentionAck, subscribedMentionDelta] = await Promise.all([
    outcome(
      mock.sendMessageEvent(
        subscribedMentionThread.replyTs,
        "Ordinary reply after a missed subscribed-thread mention",
        {
          channel: THREAD_CONVERSATION_ID,
          threadTs: subscribedMentionThread.threadTs,
        },
      ),
      DEADLINE_MS,
      "subscribed paged-mention ACK",
    ),
    outcome(
      subscribedMentionDeltaPromise,
      2_200,
      "subscribed paged-mention delta",
    ),
  ]);
  const subscribedMentionReplies = mock.calls
    .slice(subscribedMentionCallsBefore)
    .filter(
      (call) =>
        call.method === "conversations.replies" &&
        call.ts === subscribedMentionThread.threadTs,
    );
  const subscribedMentionEntity = client.entities.get(
    subscribedMentionThreadId,
  );
  check(
    "mentions-only policy paginates a subscribed thread to a missed middle-page mention",
    mentionsLevelResponse.ok &&
      subscribedMentionAck.error == null &&
      subscribedMentionDelta.error == null &&
      threadBackstop.released === false &&
      subscribedMentionReplies.some(
        (call) => call.cursor === "thread-tail-page-2",
      ) &&
      subscribedMentionEntity?.raw?.mentionCount === 1 &&
      subscribedMentionEntity?.raw?.latestTs ===
        subscribedMentionThread.replyTs,
    JSON.stringify({
      levelStatus: mentionsLevelResponse.status,
      ackError: subscribedMentionAck.error?.message || null,
      deltaError: subscribedMentionDelta.error?.message || null,
      released: threadBackstop.released,
      replies: subscribedMentionReplies.map((call) => ({
        oldest: call.oldest,
        cursor: call.cursor,
      })),
      entity: subscribedMentionEntity || null,
    }),
  );
  const restoreAllResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: THREAD_CONVERSATION_ID,
        level: "all",
        name: "recovery-thread",
      }),
    },
  );
  if (!restoreAllResponse.ok) {
    throw new Error(`failed to restore thread channel level: ${restoreAllResponse.status}`);
  }

  // Slack normally flips `subscribed` when a reply mentions the viewer, but the
  // message can become readable first. The direct mention itself is sufficient
  // notification evidence and must survive the live level/retraction gate.
  const mentionThreadText = "Thread reply carries a Block Kit mention";
  const mentionThreadBlocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Direct mention for <@${VIEWER_ID}>`,
      },
    },
  ];
  const mentionThread = mock.armThreadUnread(mentionThreadText, {
    subscribed: false,
    blocks: mentionThreadBlocks,
  });
  const mentionThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${mentionThread.threadTs}`;
  const mentionParentId = `slack:${THREAD_CONVERSATION_ID}`;
  const mentionDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === mentionThreadId &&
      message.notification?.raw?.latestTs === mentionThread.replyTs,
    1_500,
  );
  const [mentionAck, mentionDelta] = await Promise.all([
    outcome(
      mock.sendMessageEvent(
        mentionThread.replyTs,
        mentionThreadText,
        {
          channel: THREAD_CONVERSATION_ID,
          threadTs: mentionThread.threadTs,
          blocks: mentionThreadBlocks,
        },
      ),
      DEADLINE_MS,
      "unsubscribed thread-mention ACK",
    ),
    outcome(mentionDeltaPromise, 1_700, "unsubscribed thread-mention delta"),
  ]);
  const mentionEntity = client.entities.get(mentionThreadId);
  check(
    "a direct thread mention notifies while Slack's subscribed flag is false",
    mentionAck.error == null &&
      mentionDelta.error == null &&
      threadBackstop.released === false &&
      mentionEntity?.state === "unread" &&
      mentionEntity?.type === "dm" &&
      mentionEntity?.priority === "action" &&
      mentionEntity?.raw?.direct === true &&
      mentionEntity?.raw?.mentionCount === 1 &&
      mentionEntity?.raw?.latestMentionTs === mentionThread.replyTs &&
      mentionEntity?.raw?.subscribed === false &&
      mentionEntity?.raw?.latestTs === mentionThread.replyTs &&
      mentionDelta.value?.alert?.toast === true &&
      mentionDelta.value?.alert?.os === true &&
      !client.entities.has(mentionParentId),
    JSON.stringify({
      ackError: mentionAck.error?.message || null,
      deltaError: mentionDelta.error?.message || null,
      released: threadBackstop.released,
      entity: mentionEntity || null,
      parent: client.entities.get(mentionParentId) || null,
    }),
  );
  // Subtypes decorate genuine posted messages. A file share and a bot/app reply
  // must each publish as a thread card; neither may be confused with Slack's
  // hidden message_changed/deleted/replied wrapper events.
  for (const fixture of [
    { subtype: "file_share", user: SENDER_ID, text: "A file was shared in the thread" },
    { subtype: "bot_message", user: null, text: "An app replied in the thread" },
  ]) {
    const subtypeThread = mock.armThreadUnread(fixture.text, fixture);
    const subtypeThreadId =
      `slack:${THREAD_CONVERSATION_ID}:${subtypeThread.threadTs}`;
    const subtypeCallsBefore = mock.calls.length;
    const subtypeDeltaPromise = client.waitFor(
      (message) =>
        message.type === "delta" &&
        message.removed !== true &&
        message.notification?.id === subtypeThreadId &&
        message.notification?.raw?.latestTs === subtypeThread.replyTs,
      1_500,
    );
    const [subtypeAck, subtypeDelta] = await Promise.all([
      outcome(
        mock.sendMessageEvent(
          subtypeThread.replyTs,
          fixture.text,
          {
            channel: THREAD_CONVERSATION_ID,
            threadTs: subtypeThread.threadTs,
            subtype: fixture.subtype,
            user: fixture.user,
          },
        ),
        DEADLINE_MS,
        `${fixture.subtype} thread ACK`,
      ),
      outcome(
        subtypeDeltaPromise,
        1_700,
        `${fixture.subtype} thread delta`,
      ),
    ]);
    const subtypeCalls = mock.calls.slice(subtypeCallsBefore);
    const subtypeReplies = subtypeCalls.filter(
      (call) =>
        call.method === "conversations.replies" &&
        call.ts === subtypeThread.threadTs,
    );
    const subtypeEntity = client.entities.get(subtypeThreadId);
    check(
      `${fixture.subtype} is delivered as a real thread reply`,
      subtypeAck.error == null &&
        subtypeDelta.error == null &&
        threadBackstop.released === false &&
        subtypeReplies.filter((call) => call.oldest == null).length === 1 &&
        subtypeReplies.filter(
          (call) => call.oldest === subtypeThread.threadTs,
        ).length === 1 &&
        subtypeEntity?.type === "thread-reply" &&
        subtypeEntity?.raw?.summary === fixture.text &&
        subtypeEntity?.raw?.latestTs === subtypeThread.replyTs &&
        subtypeEntity?.raw?.ref?.ts === subtypeThread.replyTs &&
        !client.entities.has(`slack:${THREAD_CONVERSATION_ID}`),
      JSON.stringify({
        ackError: subtypeAck.error?.message || null,
        deltaError: subtypeDelta.error?.message || null,
        released: threadBackstop.released,
        replies: subtypeReplies.map((call) => ({ oldest: call.oldest })),
        entity: subtypeEntity || null,
      }),
    );
  }

  // A thread_broadcast has two notification obligations: its thread card and
  // its channel-timeline card. Coalesce a newer ordinary reply behind the
  // broadcast: the thread obligation advances to the ordinary reply, while the
  // channel obligation can only reach the broadcast. The two watermarks must
  // remain independent while conversations.history is also one replica behind.
  const broadcastModeResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: THREAD_CONVERSATION_ID,
        level: "mentions-broadcasts",
        name: "recovery-thread",
      }),
    },
  );
  const broadcastBlocks = [{
    type: "rich_text",
    elements: [{
      type: "rich_text_section",
      elements: [
        { type: "text", text: "Rich-only " },
        { type: "broadcast", range: "channel" },
        { type: "text", text: " broadcast" },
      ],
    }],
  }];
  const broadcastThread = mock.armThreadUnread(
    "Newer ordinary reply after a channel-visible broadcast",
    {
      subscribed: false,
      earlierReplyCount: 1,
      earlierBroadcastIndex: 0,
      earlierBroadcastText: "Block-only broadcast fallback",
      earlierBroadcastBlocks: broadcastBlocks,
    },
  );
  const broadcastParentId = `slack:${THREAD_CONVERSATION_ID}`;
  const broadcastThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${broadcastThread.threadTs}`;
  const broadcastCallsBefore = mock.calls.length;
  const laggedThreadHistory = mock.lagNextThreadConversationHistory();
  const broadcastDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === broadcastParentId &&
      message.notification?.raw?.latestTs === broadcastThread.broadcastTs,
    2_000,
  );
  const [broadcastAck, ordinaryAck, firstBroadcastHistory, broadcastDelta] =
    await Promise.all([
      outcome(
        mock.sendMessageEvent(
          broadcastThread.broadcastTs,
          "Earlier channel-visible broadcast",
          {
            channel: THREAD_CONVERSATION_ID,
            threadTs: broadcastThread.threadTs,
            subtype: "thread_broadcast",
            blocks: broadcastBlocks,
          },
        ),
        DEADLINE_MS,
        "thread_broadcast ACK",
      ),
      outcome(
        mock.sendMessageEvent(
          broadcastThread.replyTs,
          "Newer ordinary reply after a channel-visible broadcast",
          {
            channel: THREAD_CONVERSATION_ID,
            threadTs: broadcastThread.threadTs,
          },
        ),
        DEADLINE_MS,
        "coalesced ordinary-reply ACK",
      ),
      outcome(
        laggedThreadHistory,
        DEADLINE_MS,
        "lagged thread_broadcast history",
      ),
      outcome(
        broadcastDeltaPromise,
        2_200,
        "thread_broadcast channel delta",
      ),
    ]);
  const broadcastCalls = mock.calls.slice(broadcastCallsBefore);
  const broadcastHistories = broadcastCalls.filter(
    (call) =>
      call.method === "conversations.history" &&
      call.channel === THREAD_CONVERSATION_ID,
  );
  check(
    "thread_broadcast completion waits for both thread and channel observations",
    broadcastModeResponse.ok &&
      broadcastAck.error == null &&
      ordinaryAck.error == null &&
      firstBroadcastHistory.error == null &&
      broadcastDelta.error == null &&
      threadBackstop.released === false &&
      broadcastHistories.length === 2 &&
      !broadcastCalls.some((call) => call.method === "users.conversations") &&
      client.entities.get(broadcastParentId)?.raw?.latestTs ===
        broadcastThread.broadcastTs &&
      client.entities.get(broadcastParentId)?.raw?.broadcastCount === 1 &&
      client.entities.get(broadcastParentId)?.raw?.summary ===
        "Rich-only @channel broadcast" &&
      !client.entities.has(broadcastThreadId),
    JSON.stringify({
      levelStatus: broadcastModeResponse.status,
      ackError: broadcastAck.error?.message || null,
      ordinaryAckError: ordinaryAck.error?.message || null,
      historyError: firstBroadcastHistory.error?.message || null,
      deltaError: broadcastDelta.error?.message || null,
      released: threadBackstop.released,
      histories: broadcastHistories.length,
      calls: broadcastCalls.map(
        (call) => `${call.method}:${call.channel || ""}`,
      ),
      parent: client.entities.get(broadcastParentId) || null,
      thread: client.entities.get(broadcastThreadId) || null,
    }),
  );

  const restoreBroadcastLevelResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: THREAD_CONVERSATION_ID,
        level: "all",
        name: "recovery-thread",
      }),
    },
  );
  if (!restoreBroadcastLevelResponse.ok) {
    throw new Error(
      `failed to restore broadcast level: ${restoreBroadcastLevelResponse.status}`,
    );
  }

  threadBackstop.release();
  await threadBackstopRequest;
  await waitUntil(
    () => mock.countCompleted("users.conversations") > completedListsBeforeThread,
    DEADLINE_MS,
    "released thread full backstop",
  );
  const threadBackstopResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  );
  await threadBackstopResponse.json();

  const threadHeadCount = (threadTs) =>
    mock.calls.filter(
      (call) =>
        call.method === "conversations.replies" &&
        call.ts === threadTs &&
        call.oldest == null,
    ).length;
  const revalidateExactThread = async (threadTs) => {
    const before = threadHeadCount(threadTs);
    let response = null;
    let data = null;
    let attempts = 0;
    for (; attempts < 8; attempts += 1) {
      await sleep(5);
      response = await fetch(
        `http://127.0.0.1:${harness.port}/api/slack/notifications`,
      );
      data = await response.json();
      if (threadHeadCount(threadTs) > before) break;
    }
    return {
      response,
      data,
      before,
      after: threadHeadCount(threadTs),
      attempts: attempts + 1,
    };
  };
  // Subscription does not make every reply notification-worthy when the
  // channel itself is demoted to mentions. Once the qualifying mention is read,
  // a newer ordinary reply must not pin the old mention card indefinitely.
  const subscribedMentionModeResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: THREAD_CONVERSATION_ID,
        level: "mentions",
        name: "recovery-thread",
      }),
    },
  );
  // Consume the mode endpoint's deliberate cache invalidation before mutating
  // Slack state, so the following GETs exercise cheap revalidation rather than
  // a fresh full reconstruction.
  const subscribedMentionPrimeResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  );
  await subscribedMentionPrimeResponse.json();
  const revalidationBackstop = mock.holdNextConversationList();
  const revalidationThread = mock.armThreadUnread(
    "Ordinary reply after a subscribed-thread mention",
    {
      subscribed: true,
      earlierReplyCount: 1,
      earlierMentionIndex: 0,
    },
  );
  const revalidationThreadId =
    `slack:${THREAD_CONVERSATION_ID}:${revalidationThread.threadTs}`;
  const revalidationDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === revalidationThreadId &&
      message.notification?.raw?.mentionCount === 1,
    1_500,
  );
  const completedListsBeforeRevalidation = mock.countCompleted(
    "users.conversations",
  );
  const revalidationBackstopRequest = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const revalidationHoldStarted = await outcome(
    revalidationBackstop.started,
    DEADLINE_MS,
    "subscribed mention full backstop",
  );
  const [revalidationAck, revalidationDelta] = await Promise.all([
      outcome(
        mock.sendMessageEvent(
          revalidationThread.replyTs,
          "Ordinary reply after a subscribed-thread mention",
          {
            channel: THREAD_CONVERSATION_ID,
            threadTs: revalidationThread.threadTs,
          },
        ),
        DEADLINE_MS,
        "subscribed mention revalidation ACK",
      ),
      outcome(
        revalidationDeltaPromise,
        1_700,
        "subscribed mention revalidation birth",
      ),
    ]);
  revalidationBackstop.release();
  await revalidationBackstopRequest;
  await waitUntil(
    () =>
      mock.countCompleted("users.conversations") >
      completedListsBeforeRevalidation,
    DEADLINE_MS,
    "released subscribed mention full backstop",
  );
  for (let index = 0; index < 49; index += 1) {
    mock.appendThreadReply(
      revalidationThread.threadTs,
      `Ordinary unread reply after the subscribed mention ${index + 1}`,
    );
  }
  mock.markThreadRead(
    revalidationThread.threadTs,
    revalidationThread.mentionTs,
  );
  const subscribedMentionResolvedPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === revalidationThreadId &&
      message.notification?.state === "resolved-upstream",
    1_000,
  );
  const subscribedMentionFirstPage = await revalidateExactThread(
    revalidationThread.threadTs,
  );
  const subscribedMentionAfterFirstPage =
    subscribedMentionFirstPage.data.notifications?.find(
      (notification) =>
        notification.id ===
        `${THREAD_CONVERSATION_ID}:${revalidationThread.threadTs}`,
    );
  const subscribedMentionRevalidation = await revalidateExactThread(
    revalidationThread.threadTs,
  );
  const subscribedMentionResolved = await outcome(
    subscribedMentionResolvedPromise,
    1_200,
    "read subscribed mention-only resolution",
  );
  const subscribedMentionAfterRevalidation =
    subscribedMentionRevalidation.data.notifications?.find(
      (notification) =>
        notification.id ===
        `${THREAD_CONVERSATION_ID}:${revalidationThread.threadTs}`,
    );
  check(
    "mentions-only revalidation retires a subscribed thread after its mention is read",
    subscribedMentionModeResponse.ok &&
      subscribedMentionPrimeResponse.ok &&
      revalidationAck.error == null &&
      revalidationDelta.error == null &&
      revalidationHoldStarted.error == null &&
      subscribedMentionFirstPage.response.ok &&
      subscribedMentionFirstPage.after ===
        subscribedMentionFirstPage.before + 1 &&
      subscribedMentionAfterFirstPage?.mentionCount === 1 &&
      subscribedMentionRevalidation.response.ok &&
      subscribedMentionRevalidation.after ===
        subscribedMentionRevalidation.before + 1 &&
      subscribedMentionResolved.error == null &&
      !subscribedMentionAfterRevalidation &&
      client.entities.get(revalidationThreadId)?.state ===
        "resolved-upstream",
    JSON.stringify({
      levelStatus: subscribedMentionModeResponse.status,
      primeStatus: subscribedMentionPrimeResponse.status,
      ackError: revalidationAck.error?.message || null,
      deltaError: revalidationDelta.error?.message || null,
      holdError: revalidationHoldStarted.error?.message || null,
      firstReplies:
        `${subscribedMentionFirstPage.before}->${subscribedMentionFirstPage.after}`,
      firstAttempts: subscribedMentionFirstPage.attempts,
      firstLegacy: subscribedMentionAfterFirstPage || null,
      status: subscribedMentionRevalidation.response.status,
      replies:
        `${subscribedMentionRevalidation.before}->${subscribedMentionRevalidation.after}`,
      attempts: subscribedMentionRevalidation.attempts,
      resolveError: subscribedMentionResolved.error?.message || null,
      legacy: subscribedMentionAfterRevalidation || null,
      unified: client.entities.get(revalidationThreadId) || null,
    }),
  );
  const restoreSubscribedMentionLevelResponse = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/mode`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: THREAD_CONVERSATION_ID,
        level: "all",
        name: "recovery-thread",
      }),
    },
  );
  if (!restoreSubscribedMentionLevelResponse.ok) {
    throw new Error(
      `failed to restore subscribed mention level: ${restoreSubscribedMentionLevelResponse.status}`,
    );
  }
  const mentionRevalidation = await revalidateExactThread(
    mentionThread.threadTs,
  );
  const mentionCacheResponse = mentionRevalidation.response;
  const mentionCache = mentionRevalidation.data;
  const mentionAfterRevalidation = mentionCache.notifications?.find(
    (notification) => notification.id ===
      `${THREAD_CONVERSATION_ID}:${mentionThread.threadTs}`,
  );
  check(
    "cheap cache revalidation preserves the unread direct-mention exception",
    mentionCacheResponse.ok &&
      mentionRevalidation.after === mentionRevalidation.before + 1 &&
      mentionAfterRevalidation?.latestTs === mentionThread.replyTs &&
      mentionAfterRevalidation?.latestMentionTs === mentionThread.replyTs &&
      client.entities.get(mentionThreadId)?.state === "unread",
    JSON.stringify({
      status: mentionCacheResponse.status,
      replies:
        `${mentionRevalidation.before}->${mentionRevalidation.after}`,
      attempts: mentionRevalidation.attempts,
      legacy: mentionAfterRevalidation || null,
      unified: client.entities.get(mentionThreadId) || null,
    }),
  );

  // If the cached mention is read but a newer reply exists, the head cannot say
  // whether that reply is ordinary chatter or another direct mention. The narrow
  // unread-tail proof must fail open for a newer mention even before the full
  // reconstruction updates the cached aggregate.
  const newerMentionTs = mock.appendThreadReply(
    mentionThread.threadTs,
    `A newer direct mention for <@${VIEWER_ID}>`,
  );
  mock.markThreadRead(mentionThread.threadTs, mentionThread.replyTs);
  const newerMentionRevalidation = await revalidateExactThread(
    mentionThread.threadTs,
  );
  const mentionAfterNewerMention =
    newerMentionRevalidation.data.notifications?.find(
      (notification) => notification.id ===
        `${THREAD_CONVERSATION_ID}:${mentionThread.threadTs}`,
    );
  check(
    "revalidation cannot resolve a read cached mention past a newer unread mention",
    newerMentionRevalidation.response.ok &&
      newerMentionRevalidation.after ===
        newerMentionRevalidation.before + 1 &&
      mentionAfterNewerMention?.latestMentionTs === mentionThread.replyTs &&
      client.entities.get(mentionThreadId)?.state === "unread",
    JSON.stringify({
      status: newerMentionRevalidation.response.status,
      replies:
        `${newerMentionRevalidation.before}->${newerMentionRevalidation.after}`,
      attempts: newerMentionRevalidation.attempts,
      newerMentionTs,
      legacy: mentionAfterNewerMention || null,
      unified: client.entities.get(mentionThreadId) || null,
    }),
  );

  // Once that newer mention itself is read, an even newer ordinary reply is not
  // notification-worthy for an unsubscribed/unfollowed thread. Tail proof can
  // now retire the old card despite parent.latest_reply remaining unread.
  mock.markThreadRead(mentionThread.threadTs, newerMentionTs);
  const newerOrdinaryTs = mock.appendThreadReply(
    mentionThread.threadTs,
    "Ordinary reply after the read direct mention",
  );
  const mentionResolvedPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.notification?.id === mentionThreadId &&
      message.notification?.state === "resolved-upstream",
    1_000,
  );
  const mentionReadRevalidation = await revalidateExactThread(
    mentionThread.threadTs,
  );
  const mentionReadResponse = mentionReadRevalidation.response;
  const mentionReadCache = mentionReadRevalidation.data;
  const mentionResolved = await outcome(
    mentionResolvedPromise,
    1_200,
    "read direct-mention resolution",
  );
  check(
    "cheap cache revalidation retires a direct mention once its own timestamp is read",
    mentionReadResponse.ok &&
      mentionResolved.error == null &&
      !mentionReadCache.notifications?.some(
        (notification) => notification.id ===
          `${THREAD_CONVERSATION_ID}:${mentionThread.threadTs}`,
      ) &&
      client.entities.get(mentionThreadId)?.state === "resolved-upstream",
    JSON.stringify({
      status: mentionReadResponse.status,
      resolveError: mentionResolved.error?.message || null,
      replies:
        `${mentionReadRevalidation.before}->${mentionReadRevalidation.after}`,
      attempts: mentionReadRevalidation.attempts,
      newerMentionTs,
      newerOrdinaryTs,
      legacy: mentionReadCache.notifications?.find(
        (notification) => notification.id ===
          `${THREAD_CONVERSATION_ID}:${mentionThread.threadTs}`,
      ) || null,
      unified: client.entities.get(mentionThreadId) || null,
    }),
  );

  // --- Per-method Retry-After: thread throttling must not block a new DM. ---
  // One coalesced Socket-target batch both advances the DM and probes the exact
  // synthetic thread. The replies call returns Retry-After, so the next DM event
  // must still run its unaffected targeted methods immediately while
  // conversations.replies is preflight-blocked for the advertised span.
  const throttleBackstop = mock.holdNextConversationList();
  const completedListsBeforeThrottle = mock.countCompleted("users.conversations");
  const listCallsBeforeThrottle = mock.count("users.conversations");
  const completedHistoryBeforeThrottle = mock.countCompleted(
    "conversations.history",
    CONVERSATION_ID,
  );
  const throttledThread = mock.armThreadUnread("Thread method is throttled");
  const repliesRateLimited = mock.failNextThreadRepliesRateLimit(4);
  const beforeThrottleTs = mock.armUnread("DM delivered alongside thread throttle");
  const beforeThrottleDelta = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === beforeThrottleTs,
    DEADLINE_MS,
  );
  const throttleBackstopRequest = fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const throttleBackstopStarted = await outcome(
    throttleBackstop.started,
    DEADLINE_MS,
    "held Retry-After full backstop",
  );
  const [dmThrottleAck, threadThrottleAck, throttleServed, throttleDelta] =
    await Promise.all([
      outcome(
        mock.sendMessageEvent(beforeThrottleTs, "DM delivered alongside thread throttle"),
        DEADLINE_MS,
        "pre-throttle DM ACK",
      ),
      outcome(
        mock.sendMessageEvent(
          throttledThread.replyTs,
          `Thread reply for <@${VIEWER_ID}>`,
          {
            channel: THREAD_CONVERSATION_ID,
            threadTs: throttledThread.threadTs,
          },
        ),
        DEADLINE_MS,
        "thread throttle ACK",
      ),
      outcome(repliesRateLimited, DEADLINE_MS, "thread replies Retry-After"),
      outcome(beforeThrottleDelta, DEADLINE_MS, "DM published by throttled target batch"),
    ]);
  const throttleHistoryCompleted = await outcome(
    waitUntil(
      () =>
        mock.countCompleted("conversations.history", CONVERSATION_ID) >
        completedHistoryBeforeThrottle,
      DEADLINE_MS,
      "first throttled target-history completion",
    ),
    DEADLINE_MS + 100,
    "first throttled target-history completion",
  );
  check(
    "one tracked-thread method returns Retry-After without losing the target batch's DM",
    dmThrottleAck.error == null &&
      threadThrottleAck.error == null &&
      throttleServed.error == null &&
      throttleDelta.error == null &&
      throttleBackstopStarted.error == null &&
      throttleHistoryCompleted.error == null &&
      throttleBackstop.released === false &&
      mock.count("users.conversations") === listCallsBeforeThrottle + 1,
    JSON.stringify({
      dmAck: dmThrottleAck.error?.message || null,
      threadAck: threadThrottleAck.error?.message || null,
      throttle: throttleServed.error?.message || null,
      delta: throttleDelta.error?.message || null,
      holdError: throttleBackstopStarted.error?.message || null,
      historyError: throttleHistoryCompleted.error?.message || null,
      released: throttleBackstop.released,
      list: `${listCallsBeforeThrottle}->${mock.count("users.conversations")}`,
    }),
  );

  // The completed target-history response above is the mutation barrier. Keep
  // the full sweep held while v2 arrives, so only the unaffected target methods
  // can satisfy the next delta and the replies cooldown stays directly visible.
  const listBeforeMethodCooldown = mock.count("users.conversations");
  const infoBeforeMethodCooldown = mock.count("conversations.info", CONVERSATION_ID);
  const historyBeforeMethodCooldown = mock.count("conversations.history", CONVERSATION_ID);
  const repliesBeforeMethodCooldown = mock.count(
    "conversations.replies",
    THREAD_CONVERSATION_ID,
  );
  const afterThrottleTs = mock.armUnread("Unrelated DM bypasses thread Retry-After");
  const afterThrottleStartedAt = Date.now();
  const afterThrottleDeltaPromise = client.waitFor(
    (message) =>
      message.type === "delta" &&
      message.removed !== true &&
      message.notification?.id === expectedId &&
      message.notification?.raw?.latestTs === afterThrottleTs,
    1_500,
  );
  const [afterThrottleAck, afterThrottleDelta] = await Promise.all([
    outcome(
      mock.sendMessageEvent(afterThrottleTs, "Unrelated DM bypasses thread Retry-After"),
      DEADLINE_MS,
      "post-throttle DM ACK",
    ),
    outcome(afterThrottleDeltaPromise, 1_700, "post-throttle DM recovery"),
  ]);
  const afterThrottleMs = Date.now() - afterThrottleStartedAt;
  const afterThrottleTargetRead = await outcome(
    waitUntil(
      () =>
        mock.count("conversations.info", CONVERSATION_ID) > infoBeforeMethodCooldown &&
        mock.count("conversations.history", CONVERSATION_ID) > historyBeforeMethodCooldown,
      1_500,
      "post-throttle DM exact-target read",
    ),
    1_700,
    "post-throttle DM exact-target read",
  );
  check(
    "thread Retry-After does not suppress an unrelated DM's immediate card or async read",
    afterThrottleAck.error == null &&
      afterThrottleDelta.error == null &&
      afterThrottleTargetRead.error == null &&
      afterThrottleMs < 1_500 &&
      client.entities.get(expectedId)?.raw?.latestTs === afterThrottleTs &&
      mock.count("users.conversations") === listBeforeMethodCooldown &&
      mock.count("conversations.info", CONVERSATION_ID) > infoBeforeMethodCooldown &&
      mock.count("conversations.history", CONVERSATION_ID) > historyBeforeMethodCooldown &&
      mock.count("conversations.replies", THREAD_CONVERSATION_ID) ===
        repliesBeforeMethodCooldown,
    JSON.stringify({
      elapsedMs: afterThrottleMs,
      ackError: afterThrottleAck.error?.message || null,
      deltaError: afterThrottleDelta.error?.message || null,
      targetReadError: afterThrottleTargetRead.error?.message || null,
      list: `${listBeforeMethodCooldown}->${mock.count("users.conversations")}`,
      info: `${infoBeforeMethodCooldown}->${mock.count("conversations.info", CONVERSATION_ID)}`,
      history: `${historyBeforeMethodCooldown}->${mock.count("conversations.history", CONVERSATION_ID)}`,
      replies: `${repliesBeforeMethodCooldown}->${mock.count("conversations.replies", THREAD_CONVERSATION_ID)}`,
    }),
  );
  const listsAtThrottleRelease = mock.count("users.conversations");
  throttleBackstop.release();
  await throttleBackstopRequest;
  await waitUntil(
    () => mock.countCompleted("users.conversations") > completedListsBeforeThrottle,
    DEADLINE_MS,
    "released Retry-After full backstop",
  );
  await sleep(150);
  check(
    "Socket events do not queue a broad follow-up behind a held full floor",
    mock.count("users.conversations") === listsAtThrottleRelease,
    `lists=${listsAtThrottleRelease}->${mock.count("users.conversations")}`,
  );

  mock.setSyntheticConversationCount(20);
  const routineCallsBefore = mock.calls.length;
  const routineRefresh = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "routine" }),
    },
  ).then((response) => response.json());
  const routineCalls = mock.calls.slice(routineCallsBefore);
  const routineInfoCalls = routineCalls.filter(
    (call) => call.method === "conversations.info",
  ).length;
  const fullCallsBefore = mock.calls.length;
  const fullRefresh = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const fullCalls = mock.calls.slice(fullCallsBefore);
  const fullInfoCalls = fullCalls.filter(
    (call) => call.method === "conversations.info",
  ).length;
  check(
    "healthy routine refresh rotates a 12-conversation window while full remains broad",
    routineRefresh.configured === true &&
      fullRefresh.configured === true &&
      routineInfoCalls === 12 &&
      fullInfoCalls > routineInfoCalls,
    JSON.stringify({ routineInfoCalls, fullInfoCalls }),
  );

  // Capture the earlier real-429 sample before the deliberately chatty recovery
  // overlap cases below rotate the bounded telemetry history.
  const telemetryBeforeRecoveryJoins = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/telemetry`,
  ).then((response) => response.json());
  const upstreamRateLimitSummary = telemetryBeforeRecoveryJoins.summaries?.find(
    (summary) =>
      summary.rateLimits > 0 &&
      summary.methods?.some(
        (method) =>
          method.method === "conversations.replies" && method.rateLimits > 0,
      ),
  );

  // A broad failure owns a broad retry. If that retry timer expires while a
  // successful limited rotation is in flight, it may join (never overlap) the
  // singleton — but the limited success cannot consume the broad obligation.
  // Hold the limited list beyond the retry delay, then require a later >cap
  // reconstruction and a reset recovery streak.
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/reset-recovery`,
    { method: "POST" },
  );
  const joinedRecoveryCallsStart = mock.calls.length;
  const joinedRecoveryFailure = mock.failNextList();
  const failedBroadBeforeLimited = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  await joinedRecoveryFailure.failed;
  const recoveryAfterFailure = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/recovery-state`,
  ).then((response) => response.json());

  const heldLimitedList = mock.holdNextConversationList();
  const heldLimitedRefresh = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "routine" }),
    }).then((response) => response.json()),
    DEADLINE_MS,
    "limited refresh overlapping the broad recovery timer",
  );
  const heldLimitedStarted = await outcome(
    heldLimitedList.started,
    DEADLINE_MS,
    "held limited conversations list",
  );
  await sleep(RETRY_BASE_MS + 250);
  const listsWhileLimitedHeld = mock.calls
    .slice(joinedRecoveryCallsStart)
    .filter((call) => call.method === "users.conversations");
  heldLimitedList.release();
  const limitedRefreshResult = await heldLimitedRefresh;

  const recoveredBroad = await outcome((async () => {
    const deadline = Date.now() + DEADLINE_MS;
    while (Date.now() < deadline) {
      const recoveryState = await fetch(
        `http://127.0.0.1:${harness.port}/api/slack/_test/recovery-state`,
      ).then((response) => response.json());
      const calls = mock.calls.slice(joinedRecoveryCallsStart);
      const listCalls = calls.filter((call) => call.method === "users.conversations");
      const broadList = listCalls[2];
      const broadListIndex = broadList ? calls.indexOf(broadList) : -1;
      const broadInfoCalls = broadListIndex >= 0
        ? calls.slice(broadListIndex + 1).filter(
            (call) => call.method === "conversations.info",
          ).length
        : 0;
      if (broadInfoCalls > 12 && recoveryState.attempts === 0) {
        return { recoveryState, listCalls: listCalls.length, broadInfoCalls };
      }
      await sleep(20);
    }
    throw new Error("re-armed broad recovery did not complete");
  })(), DEADLINE_MS + 100, "re-armed broad recovery after limited join");
  check(
    "a recovery timer joining a limited refresh re-arms one later broad sweep",
    failedBroadBeforeLimited.ok === false &&
      recoveryAfterFailure.attempts === 1 &&
      heldLimitedStarted.error == null &&
      listsWhileLimitedHeld.length === 2 &&
      limitedRefreshResult.error == null &&
      limitedRefreshResult.value?.ok === true &&
      recoveredBroad.error == null &&
      recoveredBroad.value?.listCalls === 3 &&
      recoveredBroad.value?.broadInfoCalls > 12 &&
      recoveredBroad.value?.recoveryState?.attempts === 0,
    JSON.stringify({
      failedBroadBeforeLimited,
      recoveryAfterFailure,
      heldError: heldLimitedStarted.error?.message || null,
      listsWhileLimitedHeld: listsWhileLimitedHeld.length,
      limited: limitedRefreshResult,
      recovered: recoveredBroad.value || null,
      recoveryError: recoveredBroad.error?.message || null,
    }),
  );

  // The inverse matters just as much: if the flight the timer joins is itself a
  // complete broad reconstruction, that success satisfies the obligation. Its
  // zeroed attempt streak must keep the timer continuation from adding another
  // broad pass.
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/reset-recovery`,
    { method: "POST" },
  );
  const joinedFullCallsStart = mock.calls.length;
  const joinedFullFailure = mock.failNextList();
  const failedBroadBeforeFull = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  await joinedFullFailure.failed;
  const heldFullList = mock.holdNextConversationList();
  const heldFullRefresh = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    }).then((response) => response.json()),
    DEADLINE_MS,
    "full refresh overlapping the broad recovery timer",
  );
  const heldFullStarted = await outcome(
    heldFullList.started,
    DEADLINE_MS,
    "held full conversations list",
  );
  await sleep(RETRY_BASE_MS + 250);
  const listsWhileFullHeld = mock.calls
    .slice(joinedFullCallsStart)
    .filter((call) => call.method === "users.conversations");
  heldFullList.release();
  const fullRefreshResult = await heldFullRefresh;
  await sleep(RETRY_BASE_MS + 250);
  const joinedFullFinalState = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/recovery-state`,
  ).then((response) => response.json());
  const listsAfterFullSettled = mock.calls
    .slice(joinedFullCallsStart)
    .filter((call) => call.method === "users.conversations");
  check(
    "a recovery timer joining a successful full sweep does not duplicate it",
    failedBroadBeforeFull.ok === false &&
      heldFullStarted.error == null &&
      listsWhileFullHeld.length === 2 &&
      fullRefreshResult.error == null &&
      fullRefreshResult.value?.ok === true &&
      listsAfterFullSettled.length === 2 &&
      joinedFullFinalState.attempts === 0,
    JSON.stringify({
      failedBroadBeforeFull,
      heldError: heldFullStarted.error?.message || null,
      listsWhileFullHeld: listsWhileFullHeld.length,
      full: fullRefreshResult,
      listsAfterFullSettled: listsAfterFullSettled.length,
      recovery: joinedFullFinalState,
    }),
  );
  mock.setSyntheticConversationCount(0);

  const pacedFailure = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/paced-failure`,
    { method: "POST" },
  ).then((response) => response.json());
  const telemetry = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/telemetry`,
  ).then((response) => response.json());
  const telemetryText = JSON.stringify(telemetry);
  const localPacerSummary = telemetry.summaries?.find(
    (summary) =>
      summary.pacedTimeouts > 0 &&
      summary.rateLimits === 0 &&
      summary.methods?.some(
        (method) =>
          method.method === "conversations.info" &&
          method.pacedTimeouts > 0 &&
          method.rateLimits === 0,
      ),
  );
  check(
    "local pacer pressure remains retryable without creating an upstream cooldown",
    pacedFailure.paced === true && pacedFailure.cooldownCreated === false,
    JSON.stringify(pacedFailure),
  );
  check(
    "Slack telemetry distinguishes upstream 429s from local pacing without content",
    Boolean(upstreamRateLimitSummary) &&
      Boolean(localPacerSummary) &&
      !telemetryText.includes(USER_TOKEN) &&
      !telemetryText.includes("Thread method is throttled") &&
      telemetry.policy?.healthyRotationMs === 60_000 &&
      telemetry.policy?.fullRefreshMs === 5 * 60_000 &&
      telemetry.policy?.socketDownRotationMs === SOCKET_DOWN_FLOOR_MS &&
      telemetry.policy?.healthyCaps?.scan === 12 &&
      telemetry.policy?.socketDownCaps?.scan === 6 &&
      telemetry.summaries.every(
        (summary) =>
          Number.isFinite(summary.durationMs) &&
          Number.isInteger(summary.calls) &&
          Array.isArray(summary.methods),
      ),
    JSON.stringify({
      upstreamRateLimitSummary,
      localPacerSummary,
      policy: telemetry.policy,
    }),
  );

  // A broad ATTEMPT is not a correctness success. Age the floor, fail one full
  // pass, then make the coarse cadence due again before its explicit retry. The
  // next periodic pass must remain broad (>12 info calls), not downgrade to the
  // healthy rotation because the failed attempt happened recently.
  mock.setSyntheticConversationCount(20);
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/age-refresh-floor`,
    { method: "POST" },
  );
  const partialFullFailure = mock.failNextList();
  const partialFull = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  await partialFullFailure.failed;
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/age-refresh-floor`,
    { method: "POST" },
  );
  const floorCallsStart = mock.calls.length;
  const periodicFull = await outcome(
    waitUntil(
      () =>
        mock.calls.slice(floorCallsStart).filter(
          (call) => call.method === "conversations.info",
        ).length > 12,
      DEADLINE_MS,
      "broad floor after failed broad attempt",
    ),
    DEADLINE_MS,
    "broad floor after failed broad attempt",
  );
  // Joining the in-flight floor is load-bearing for the next identity-cutover
  // assertion. Merely seeing its 13th info call does not mean all 20 workers
  // have finished, and Connect is intentionally allowed to land between any
  // of those awaits.
  const periodicFloorJoin = await outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications`).then(
      (response) => response.json(),
    ),
    DEADLINE_MS,
    "completed broad floor after failed attempt",
  );
  const periodicFloorCalls = mock.calls.slice(floorCallsStart);
  check(
    "a failed broad attempt leaves the next correctness floor broad",
    partialFull.ok === false &&
      periodicFull.error == null &&
      periodicFloorJoin.error == null &&
      periodicFloorCalls.filter(
        (call) => call.method === "conversations.info",
      ).length > 12,
    JSON.stringify({
      partial: partialFull,
      lists: periodicFloorCalls.filter(
        (call) => call.method === "users.conversations",
      ).length,
      info: periodicFloorCalls.filter(
        (call) => call.method === "conversations.info",
      ).length,
    }),
  );
  mock.setSyntheticConversationCount(0);

  // The mirror of the assertion above, and the reason the broad-read floor stops
  // collapsing into a ~60s loop: a broad reconstruction that COMPLETES with only
  // a transient, recoverable per-item partial (here one thread's replies 429)
  // must record a FULL success — advance lastFullSuccessAt, leave the recovery
  // streak at zero, arm no fast retry — even though the omitted card stays
  // quarantined. Before the split this partial made the whole read "incomplete",
  // stranding lastFullSuccessAt so the five-minute floor degenerated toward the
  // ~60s recovery cadence for any workspace that rarely reads 100% clean.
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/reset-recovery`,
    { method: "POST" },
  );
  mock.setSyntheticConversationCount(6);
  mock.setSyntheticThreadDiscoveryCount(3);
  const floorBeforePartial = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/recovery-state`,
  ).then((response) => response.json());
  const recoverablePartialServed = mock.failNextSyntheticThreadRepliesRateLimit(2);
  const recoverablePartialFull = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  const recoverablePartialHit = await outcome(
    recoverablePartialServed,
    DEADLINE_MS,
    "broad-read recoverable thread 429",
  );
  const floorAfterPartial = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/recovery-state`,
  ).then((response) => response.json());
  check(
    "a completed broad read with only a recoverable partial records a full success",
    recoverablePartialFull.ok === true &&
      recoverablePartialHit.error == null &&
      floorAfterPartial.attempts === 0 &&
      floorAfterPartial.scheduled == null &&
      floorAfterPartial.lastFullSuccessAt > floorBeforePartial.lastFullSuccessAt,
    JSON.stringify({
      full: recoverablePartialFull,
      partialHitError: recoverablePartialHit.error?.message || null,
      attempts: floorAfterPartial.attempts,
      scheduled: floorAfterPartial.scheduled,
      floor: `${floorBeforePartial.lastFullSuccessAt}->${floorAfterPartial.lastFullSuccessAt}`,
    }),
  );
  mock.setSyntheticThreadDiscoveryCount(0);
  mock.setSyntheticConversationCount(0);

  // A credential/owner cutover must not inherit the prior workspace's recent
  // five-minute success. The first ordinary read under the new token must
  // reconstruct all 20 mock conversations rather than stop at the 12-item
  // healthy window.
  const ownerCallsStart = mock.calls.length;
  const rootEnvBeforeConnect = readOptionalFile(ROOT_ENV_FILE);
  const connectedSecondOwner = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications/connect`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: SECOND_USER_TOKEN }),
    },
  ).then((response) => response.json());
  const rootEnvAfterConnect = readOptionalFile(ROOT_ENV_FILE);
  // Connect stores the token in the isolated state dir's secrets.json, never
  // in the checkout's .env.local. Booleans only: the detail never carries it.
  const storedUserToken = (() => {
    try {
      return JSON.parse(fsSync.readFileSync(harness.secretsFile, "utf8")).secrets?.["slack.userToken"] ?? null;
    } catch {
      return null;
    }
  })();
  const secretsMode = fsSync.existsSync(harness.secretsFile) ? fsSync.statSync(harness.secretsFile).mode & 0o777 : null;
  const connectStored = {
    value: storedUserToken?.value === SECOND_USER_TOKEN,
    source: storedUserToken?.source ?? null,
    mode: secretsMode?.toString(8) ?? null,
    rootEnvUntouched: optionalFilesEqual(rootEnvBeforeConnect, rootEnvAfterConnect),
  };
  check(
    "Slack Connect stores the token in the isolated state dir's secrets.json only",
    connectStored.value && connectStored.source === "connect" && secretsMode === 0o600 && connectStored.rootEnvUntouched,
    JSON.stringify(connectStored),
  );
  const secondOwnerRead = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/notifications`,
  ).then((response) => response.json());
  const ownerCalls = mock.calls.slice(ownerCallsStart);
  const secondOwnerInfoCalls = ownerCalls.filter(
    (call) =>
      call.method === "conversations.info" &&
      /^DSYNTHETIC\d{3}$/.test(call.channel || ""),
  ).length;
  check(
    "a new credential and owner gets an immediate broad reconstruction",
    connectedSecondOwner.ok === true &&
      secondOwnerRead.configured === true &&
      secondOwnerInfoCalls === 20,
    JSON.stringify({
      connect: connectedSecondOwner,
      error: secondOwnerRead.error || null,
      lists: ownerCalls.filter(
        (call) => call.method === "users.conversations",
      ).length,
      info: secondOwnerInfoCalls,
    }),
  );

  // A deadline spans the entire fan-out, not each individual Slack call. Hold
  // more conversations.info candidates than the concurrency (20 > 8): only the
  // first worker wave may start, the fail-open response must beat the widget's
  // 10s request timeout, and no worker may dequeue a later wave after expiry.
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/pause-recovery`,
    { method: "POST" },
  );

  // A fresh cache hit still proof-checks up to eight cards, and a proof can
  // contain sequential upstream reads. Pin the overall request deadline on
  // this branch too: headers alone do not count as completion when the JSON
  // body never ends, and the cached last-good result must fail open promptly.
  const cacheInfoCallsBeforeDeadline = mock.count("conversations.info");
  const cacheBodyStall = mock.stallNextConversationInfoBody();
  const cacheDeadlineStartedAt = Date.now();
  const cacheDeadlineRefresh = await outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "cache", timeoutMs: 250 }),
    }).then(async (response) => ({
      status: response.status,
      body: await response.json(),
    })),
    2_000,
    "cache-hit revalidation deadline",
  );
  const cacheBodyStallStarted = await outcome(
    cacheBodyStall.started,
    1_000,
    "cache-hit conversations.info stalled body",
  );
  const cacheDeadlineElapsedMs = Date.now() - cacheDeadlineStartedAt;
  const cacheInfoCallsAtDeadline =
    mock.count("conversations.info") - cacheInfoCallsBeforeDeadline;
  check(
    "a cache-hit revalidation body stall fails open within the widget contract",
    cacheBodyStallStarted.error == null &&
      cacheInfoCallsAtDeadline >= 1 &&
      cacheDeadlineRefresh.error == null &&
      cacheDeadlineRefresh.value?.status === 200 &&
      cacheDeadlineRefresh.value?.body?.configured === true &&
      cacheDeadlineElapsedMs < 2_000,
    JSON.stringify({
      stallError: cacheBodyStallStarted.error?.message || null,
      infoCalls: cacheInfoCallsAtDeadline,
      error: cacheDeadlineRefresh.error?.message || null,
      response: cacheDeadlineRefresh.value || null,
      elapsedMs: cacheDeadlineElapsedMs,
      widgetTimeoutMs: 10_000,
    }),
  );

  // Clear the cache-proof retry observation so the following assertion proves
  // that the BROAD deadline itself enters the bounded recovery path.
  await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/pause-recovery`,
    { method: "POST" },
  );
  const heldInfo = mock.holdConversationInfo(8);
  const infoCallsBeforeDeadline = mock.count("conversations.info");
  const deadlineStartedAt = Date.now();
  const deadlineRefreshPromise = outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full", timeoutMs: 250 }),
    }).then(async (response) => ({
      status: response.status,
      body: await response.json(),
    })),
    2_000,
    "operation-deadline refresh",
  );
  const firstWave = await outcome(
    heldInfo.started,
    1_000,
    "first conversations.info worker wave",
  );
  const deadlineRefresh = await deadlineRefreshPromise;
  const deadlineElapsedMs = Date.now() - deadlineStartedAt;
  const callsAtDeadline = mock.count("conversations.info") - infoCallsBeforeDeadline;
  await sleep(200);
  const callsAfterDeadline = mock.count("conversations.info") - infoCallsBeforeDeadline;
  const deadlineRecovery = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/recovery-state`,
  ).then((response) => response.json());
  heldInfo.release();
  const deadlineLogs = harness.logs()
    .split("\n")
    .filter((line) => line.includes("Slack API telemetry") || line.includes("deadline"))
    .slice(-8);
  check(
    "one overall refresh deadline aborts the first worker wave and prevents later fan-out",
    firstWave.error == null &&
      deadlineRefresh.error == null &&
      deadlineRefresh.value?.status === 200 &&
      deadlineRefresh.value?.body?.ok === false &&
      deadlineElapsedMs < 2_000 &&
      callsAtDeadline === 8 &&
      callsAfterDeadline === callsAtDeadline &&
      deadlineRecovery.attempts === 1 &&
      deadlineRecovery.scheduled?.attempts === 1 &&
      deadlineRecovery.scheduled?.delayMs <= RETRY_BASE_MS,
    JSON.stringify({
      firstWaveError: firstWave.error?.message || null,
      responseError: deadlineRefresh.error?.message || null,
      response: deadlineRefresh.value || null,
      elapsedMs: deadlineElapsedMs,
      callsAtDeadline,
      callsAfterDeadline,
      recovery: deadlineRecovery,
      widgetTimeoutMs: 10_000,
      logs: deadlineLogs,
    }),
  );

  // Fetch resolves as soon as headers arrive. Keep the operation signal wired
  // through JSON consumption too, or a 200 response with a stalled body can
  // hold the refresh singleton forever despite the overall deadline.
  mock.stallNextConversationInfoBody();
  const bodyDeadlineStartedAt = Date.now();
  const bodyDeadlineRefresh = await outcome(
    fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full", timeoutMs: 250 }),
    }).then(async (response) => ({
      status: response.status,
      body: await response.json(),
    })),
    2_000,
    "headers-only body deadline refresh",
  );
  const bodyDeadlineElapsedMs = Date.now() - bodyDeadlineStartedAt;
  check(
    "the overall deadline also aborts a 200 response whose JSON body stalls",
    bodyDeadlineRefresh.error == null &&
      bodyDeadlineRefresh.value?.status === 200 &&
      bodyDeadlineRefresh.value?.body?.ok === false &&
      bodyDeadlineElapsedMs < 2_000,
    JSON.stringify({
      error: bodyDeadlineRefresh.error?.message || null,
      response: bodyDeadlineRefresh.value || null,
      elapsedMs: bodyDeadlineElapsedMs,
    }),
  );

  // The notification scheduler owns retry/backoff. Its individual Slack GET
  // must not also invoke fetchResilient's second 12s attempt and monopolize the
  // refresh lane after the UI has failed open.
  const listsBeforeTransportDrop = mock.count("users.conversations");
  mock.dropNextListTransport();
  const transportDropRefresh = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    },
  ).then((response) => response.json());
  check(
    "one notification transport failure makes one Slack GET attempt",
    transportDropRefresh.ok === false &&
      mock.count("users.conversations") === listsBeforeTransportDrop + 1,
    JSON.stringify({
      response: transportDropRefresh,
      lists: `${listsBeforeTransportDrop}->${mock.count("users.conversations")}`,
    }),
  );

  // Non-2xx responses own bodies too. Hold a 429 body after its headers and
  // require the caller deadline both to preserve the authoritative status /
  // Retry-After and to close the upstream response instead of pinning undici's
  // pooled connection indefinitely.
  const errorBodyStall = mock.stallNextAuthErrorBody();
  const errorBodyStartedAt = Date.now();
  const [errorBodyRequest, errorBodyStarted, errorBodyClosed] = await Promise.all([
    outcome(
      fetch(`http://127.0.0.1:${harness.port}/api/slack/_test/non-ok-body`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timeoutMs: 250 }),
      }).then((response) => response.json()),
      2_000,
      "held non-2xx Slack body request",
    ),
    outcome(errorBodyStall.started, 1_000, "held non-2xx Slack body start"),
    outcome(errorBodyStall.closed, 2_000, "held non-2xx Slack body close"),
  ]);
  const errorBodyElapsedMs = Date.now() - errorBodyStartedAt;
  check(
    "a non-2xx Slack body is deadline-aborted without losing status or Retry-After",
    errorBodyStarted.error == null &&
      errorBodyClosed.error == null &&
      errorBodyRequest.error == null &&
      errorBodyRequest.value?.ok === false &&
      errorBodyRequest.value?.status === 429 &&
      errorBodyRequest.value?.retryAfterMs === 3_000 &&
      errorBodyElapsedMs < 2_000,
    JSON.stringify({
      startError: errorBodyStarted.error?.message || null,
      closeError: errorBodyClosed.error?.message || null,
      requestError: errorBodyRequest.error?.message || null,
      response: errorBodyRequest.value || null,
      elapsedMs: errorBodyElapsedMs,
    }),
  );

  // More missed-Socket DM roots can be visible in conversations.info.latest
  // than the four-thread routine budget can probe at once. Two routine reads
  // must rotate that priority overflow instead of deterministically stranding
  // the roots after the first four. When the priority set later shrinks, the
  // normal tracked-thread selector must fill the remaining budget too.
  // The immediately preceding non-2xx-body check deliberately established a
  // three-second auth.test Retry-After; let that authoritative cooldown expire
  // before measuring actual thread selection.
  await sleep(3_100);
  mock.setSyntheticConversationCount(6);
  mock.setSyntheticThreadDiscoveryCount(6);
  const priorityFirstStart = mock.calls.length;
  const priorityFirst = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "routine" }),
    },
  ).then((response) => response.json());
  const priorityFirstCalls = mock.calls.slice(priorityFirstStart);
  const priorityFirstHeads = priorityFirstCalls.filter(
    (call) =>
      call.method === "conversations.replies" &&
      /^DSYNTHETIC\d{3}$/.test(call.channel || "") &&
      call.oldest == null,
  );

  const prioritySecondStart = mock.calls.length;
  const prioritySecond = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "routine" }),
    },
  ).then((response) => response.json());
  const prioritySecondCalls = mock.calls.slice(prioritySecondStart);
  const prioritySecondHeads = prioritySecondCalls.filter(
    (call) =>
      call.method === "conversations.replies" &&
      /^DSYNTHETIC\d{3}$/.test(call.channel || "") &&
      call.oldest == null,
  );
  const priorityHeadUnion = new Set(
    [...priorityFirstHeads, ...prioritySecondHeads].map((call) => call.channel),
  );
  check(
    "missed-Socket DM roots rotate across the bounded routine thread budget",
    priorityFirst.ok === true &&
      prioritySecond.ok === true &&
      priorityFirstHeads.length === 4 &&
      prioritySecondHeads.length === 4 &&
      priorityHeadUnion.size === 6,
    JSON.stringify({
      first: priorityFirstHeads.map((call) => call.channel),
      second: prioritySecondHeads.map((call) => call.channel),
      union: [...priorityHeadUnion],
    }),
  );

  mock.setSyntheticThreadDiscoveryCount(2);
  const priorityFillStart = mock.calls.length;
  const priorityFill = await fetch(
    `http://127.0.0.1:${harness.port}/api/slack/_test/refresh`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "routine" }),
    },
  ).then((response) => response.json());
  const priorityFillHeads = mock.calls.slice(priorityFillStart).filter(
    (call) => call.method === "conversations.replies" && call.oldest == null,
  );
  const priorityFillKeys = new Set(
    priorityFillHeads.map((call) => `${call.channel}:${call.ts}`),
  );
  check(
    "REST-priority roots leave the remaining thread budget to the fair selector",
    priorityFill.ok === true &&
      priorityFillKeys.size === 4 &&
      priorityFillHeads.some((call) => call.channel === "DSYNTHETIC000") &&
      priorityFillHeads.some((call) => call.channel === "DSYNTHETIC001"),
    JSON.stringify(priorityFillHeads.map((call) => ({
      channel: call.channel,
      ts: call.ts,
    }))),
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

finish("probe-notif-slack-recovery");
