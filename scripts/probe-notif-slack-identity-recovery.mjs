#!/usr/bin/env node
// End-to-end Slack identity and cold-degradation regression. One fixed DM id and
// timestamp is served through three credentials: token A and token B belong to
// the same team/viewer, while token C belongs to a different viewer. This pins
// the difference between harmless credential rotation and a genuine source-
// namespace change, including the source-local read-watermark ledger and the
// state file's unknown top-level keys (kept for one owner, dropped on a change).

import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  bootNotifServer,
  check,
  connectNotif,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const TOKEN_A = "xoxp-identity-a-not-a-secret";
const TOKEN_B = "xoxp-identity-b-not-a-secret";
const TOKEN_C = "xoxp-identity-c-not-a-secret";
const TOKEN_D = "xoxp-identity-d-not-a-secret";
const TEAM_ID = "TIDENTITYPROBE";
const VIEWER_A = "UIDENTITYA";
const VIEWER_B = "UIDENTITYB";
const SENDER_ID = "UIDENTITYSENDER";
const CONVERSATION_ID = "DIDENTITYPROBE";
const DEADLINE_MS = 6_000;
const RETRY_BASE_MS = 800;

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
    const value = await predicate();
    if (value) return value;
    await sleep(25);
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

async function postJson(port, route, body) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    ok: response.ok,
    status: response.status,
    json: await response.json().catch(() => null),
  };
}

async function getLegacySlack(port) {
  const response = await fetch(`http://127.0.0.1:${port}/api/slack/notifications`);
  return response.json();
}

function activeSlackEntity(client) {
  const entity = client.entities.get(`slack:${CONVERSATION_ID}`);
  if (!entity || entity.state === "dismissed" || entity.state === "resolved-upstream") {
    return null;
  }
  return entity;
}

async function bootMockSlack() {
  const identities = new Map([
    [TOKEN_A, { viewerId: VIEWER_A, viewerName: "Identity A" }],
    [TOKEN_B, { viewerId: VIEWER_A, viewerName: "Identity A" }],
    [TOKEN_C, { viewerId: VIEWER_B, viewerName: "Identity B" }],
    [TOKEN_D, { viewerId: VIEWER_A, viewerName: "Identity A" }],
  ]);
  const calls = [];
  const seconds = Math.floor(Date.now() / 1000) + 2;
  const messageTs = `${seconds}.000777`;
  const lastReadTs = `${seconds - 60}.000001`;
  let failNextAuth = null;
  let waitingForRecoveryToken = null;
  let recoveredAuth = deferred();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/, "");
    const identity = identities.get(token);
    calls.push({
      at: Date.now(),
      method,
      token,
      channel: url.searchParams.get("channel"),
      viewerId: identity?.viewerId || null,
    });

    if (!identity) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }

    if (method === "auth.test") {
      if (failNextAuth) {
        const failure = failNextAuth;
        failNextAuth = null;
        waitingForRecoveryToken = failure.token;
        sendJson(res, { ok: false, error: "internal_error" });
        failure.resolve();
        return;
      }
      if (waitingForRecoveryToken === token) {
        waitingForRecoveryToken = null;
        recoveredAuth.resolve();
      }
      sendJson(res, {
        ok: true,
        url: "https://identity-probe.slack.test/",
        team: "Identity Probe",
        team_id: TEAM_ID,
        user: identity.viewerName,
        user_id: identity.viewerId,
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
        ],
        response_metadata: { next_cursor: "" },
      });
      return;
    }

    if (method === "conversations.info") {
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
          unread_count_display: 1,
          last_read: lastReadTs,
          latest: {
            type: "message",
            user: SENDER_ID,
            ts: messageTs,
            text: "Same activity, different credential owner",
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
      sendJson(res, {
        ok: true,
        messages: [
          {
            type: "message",
            user: SENDER_ID,
            ts: messageTs,
            text: "Same activity, different credential owner",
          },
        ],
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
          name: "identity-sender",
          profile: {
            display_name: "Identity Sender",
            real_name: "Identity Sender",
          },
        },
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
    messageTs,
    failNextAuth(token) {
      const failed = deferred();
      failNextAuth = { ...failed, token };
      recoveredAuth = deferred();
      return {
        failed: failed.promise,
        recovered: recoveredAuth.promise,
      };
    },
    count(method, token = null) {
      return calls.filter(
        (call) => call.method === method && (!token || call.token === token),
      ).length;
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
    SLACK_NOTIF_RETRY_BASE_MS: String(RETRY_BASE_MS),
    SLACK_NOTIF_SERVER_REFRESH_MS: "60000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "60000",
  });
  await harness.restart({ SLACK_API_TOKEN: TOKEN_A });

  const initial = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        return !data.error && data.notifications?.[0]?.id === CONVERSATION_ID ? data : null;
      },
      DEADLINE_MS,
      "initial last-good Slack card",
    ),
  );
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-identity-recovery-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  check(
    "viewer A establishes one persisted last-good Slack card",
    initial.error == null &&
      activeSlackEntity(client)?.raw?.viewerId === VIEWER_A &&
      activeSlackEntity(client)?.raw?.latestTs === mock.messageTs,
    JSON.stringify({
      error: initial.error?.message || null,
      viewerId: activeSlackEntity(client)?.raw?.viewerId || null,
      latestTs: activeSlackEntity(client)?.raw?.latestTs || null,
    }),
  );

  // Let both notification-store.json and Slack's source-local last-good state
  // cross their debounce boundaries before simulating a deploy restart.
  await sleep(700);
  const authFailure = mock.failNextAuth(TOKEN_A);
  await client.close();
  client = null;
  await harness.restart({ SLACK_API_TOKEN: TOKEN_A });
  const failedAttempt = await outcome(authFailure.failed);
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-identity-recovery-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  const degraded = await getLegacySlack(harness.port);
  check(
    "an initial auth.test API failure after restart still serves the persisted card",
    failedAttempt.error == null &&
      Boolean(degraded.error) &&
      degraded.notifications?.[0]?.id === CONVERSATION_ID &&
      activeSlackEntity(client)?.raw?.latestTs === mock.messageTs,
    JSON.stringify({
      failureError: failedAttempt.error?.message || null,
      sourceError: degraded.error || null,
      legacyIds: (degraded.notifications || []).map((notification) => notification.id),
      unifiedState: client.entities.get(`slack:${CONVERSATION_ID}`)?.state || null,
    }),
  );

  const recoveryMessagesAt = client.messages.length;
  const automaticRecovery = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        return !data.error && data.notifications?.[0]?.id === CONVERSATION_ID ? data : null;
      },
      DEADLINE_MS,
      "automatic recovery after cold auth failure",
    ),
  );
  check(
    "the cold auth failure self-recovers without resolving the last-good card",
    automaticRecovery.error == null &&
      mock.count("auth.test", TOKEN_A) >= 3 &&
      activeSlackEntity(client)?.raw?.viewerId === VIEWER_A &&
      !client.messages.slice(recoveryMessagesAt).some(
        (message) =>
          message.type === "delta" &&
          message.notification?.id === `slack:${CONVERSATION_ID}` &&
          message.notification.state === "resolved-upstream",
      ),
    JSON.stringify({
      error: automaticRecovery.error?.message || null,
      authCalls: mock.count("auth.test", TOKEN_A),
      state: client.entities.get(`slack:${CONVERSATION_ID}`)?.state || null,
    }),
  );

  // Rollout safety: older slack-notifications.json files have a valid owner-
  // scoped lastGood snapshot but no credential fingerprint. Absence is not
  // mismatch proof. Stop the isolated server, remove only that new field, and
  // add an archived Slack entity so boot must preserve live + history as well
  // as the legacy source cache through one transient auth failure. The file
  // also gains a top-level key a newer version might write: kept through
  // this owner's saves, dropped by the owner change below (forgetUnknown).
  await sleep(700);
  await client.close();
  client = null;
  await harness.stop();
  const slackStatePath = path.join(harness.stateDir, "slack-notifications.json");
  const slackState = JSON.parse(fsSync.readFileSync(slackStatePath, "utf8"));
  delete slackState.lastGood?.credentialFingerprint;
  slackState.probeUnknownTop = "fixture";
  fsSync.writeFileSync(slackStatePath, `${JSON.stringify(slackState, null, 2)}\n`);

  const notificationHistoryPath = path.join(
    harness.stateDir,
    "notifications-history.json",
  );
  const notificationHistory = JSON.parse(
    fsSync.readFileSync(notificationHistoryPath, "utf8"),
  );
  const archivedSlackId = "slack:DIDENTITYARCHIVED";
  notificationHistory.history = [
    ...(notificationHistory.history || []).filter((entity) => entity.id !== archivedSlackId),
    {
      id: archivedSlackId,
      source: "slack",
      localId: "DIDENTITYARCHIVED",
      type: "dm",
      priority: "action",
      title: "Archived pre-feature Slack card",
      body: "Must survive an unknown rollout fingerprint",
      groupKey: "DIDENTITYARCHIVED",
      ts: Number.parseFloat(mock.messageTs) * 1000,
      state: "resolved-upstream",
      stateTimes: {
        createdAt: Date.now() - 10_000,
        resolvedAt: Date.now() - 5_000,
      },
      resolvedReason: "read-upstream",
      seq: 1,
      raw: {
        id: "DIDENTITYARCHIVED",
        type: "im",
        teamId: TEAM_ID,
        viewerId: VIEWER_A,
        direct: true,
        latestTs: mock.messageTs,
      },
    },
  ];
  fsSync.writeFileSync(
    notificationHistoryPath,
    `${JSON.stringify(notificationHistory, null, 2)}\n`,
  );

  const rolloutFailure = mock.failNextAuth(TOKEN_A);
  // Seeded into secrets.json, not the launched env: the Connects below switch
  // the token, and an env token would hide the stored one (409).
  await harness.start({}, { secrets: { "slack.userToken": TOKEN_A } });
  const rolloutFailed = await outcome(rolloutFailure.failed);
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-identity-recovery-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  const rolloutLegacy = await getLegacySlack(harness.port);
  const rolloutHistory = await fetch(
    `http://127.0.0.1:${harness.port}/api/notifications/history`,
  ).then((response) => response.json());
  check(
    "a missing rollout fingerprint does not purge restored legacy, unified, or history cards",
    rolloutFailed.error == null &&
      Boolean(rolloutLegacy.error) &&
      rolloutLegacy.notifications?.[0]?.id === CONVERSATION_ID &&
      activeSlackEntity(client)?.raw?.viewerId === VIEWER_A &&
      rolloutHistory.history?.some((entity) => entity.id === archivedSlackId),
    JSON.stringify({
      failureError: rolloutFailed.error?.message || null,
      sourceError: rolloutLegacy.error || null,
      legacyIds: (rolloutLegacy.notifications || []).map((notification) => notification.id),
      unifiedState: client.entities.get(`slack:${CONVERSATION_ID}`)?.state || null,
      historyIds: (rolloutHistory.history || [])
        .filter((entity) => entity.source === "slack")
        .map((entity) => entity.id),
    }),
  );
  const rolloutRecovery = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        return !data.error && data.notifications?.[0]?.id === CONVERSATION_ID ? data : null;
      },
      DEADLINE_MS,
      "pre-feature fingerprint automatic recovery",
    ),
  );
  check(
    "the missing-fingerprint rollout state auto-recovers and backfills last-good evidence",
    rolloutRecovery.error == null && activeSlackEntity(client)?.raw?.viewerId === VIEWER_A,
    rolloutRecovery.error?.message || "",
  );

  // Credential B authenticates to the same team and viewer as credential A.
  // It invalidates token-bound caches, but must not rotate the source namespace.
  const sameOwnerMessagesAt = client.messages.length;
  const sameOwnerConnect = await postJson(
    harness.port,
    "/api/slack/notifications/connect",
    { key: TOKEN_B },
  );
  const sameOwnerRead = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        return !data.error && data.notifications?.[0]?.id === CONVERSATION_ID ? data : null;
      },
      DEADLINE_MS,
      "same-owner token refresh",
    ),
  );
  const sameOwnerResolutions = client.messages
    .slice(sameOwnerMessagesAt)
    .filter(
      (message) =>
        message.type === "delta" &&
        message.notification?.id === `slack:${CONVERSATION_ID}` &&
        message.notification.state === "resolved-upstream",
    );
  check(
    "a different token for the same team and viewer preserves the unchanged unified card",
    sameOwnerConnect.ok &&
      sameOwnerRead.error == null &&
      sameOwnerResolutions.length === 0 &&
      activeSlackEntity(client)?.raw?.viewerId === VIEWER_A &&
      activeSlackEntity(client)?.raw?.latestTs === mock.messageTs,
    JSON.stringify({
      connectStatus: sameOwnerConnect.status,
      readError: sameOwnerRead.error?.message || null,
      resolutions: sameOwnerResolutions.length,
      viewerId: activeSlackEntity(client)?.raw?.viewerId || null,
    }),
  );

  // Persist the B credential as the last-good fingerprint, then restart with a
  // third same-owner credential whose first auth read fails. Before auth.test
  // proves its owner, a fingerprint mismatch must not expose B's source cache.
  await sleep(700);
  const mismatchedFailure = mock.failNextAuth(TOKEN_D);
  await client.close();
  client = null;
  await harness.restart({}, { secrets: { "slack.userToken": TOKEN_D } });
  const mismatchedFailed = await outcome(mismatchedFailure.failed);
  client = await connectNotif(harness.port);
  await client.hello({
    subscriptions: [
      {
        widgetId: "slack-identity-recovery-probe",
        criteria: { source: "slack" },
        toast: true,
      },
    ],
    focused: false,
  });
  const isolatedFailure = await getLegacySlack(harness.port);
  const isolatedHistory = await fetch(
    `http://127.0.0.1:${harness.port}/api/notifications/history`,
  ).then((response) => response.json());
  check(
    "a cold auth failure cannot seed last-good cards from a different credential fingerprint",
    mismatchedFailed.error == null &&
      Boolean(isolatedFailure.error) &&
      isolatedFailure.notifications?.length === 0 &&
      activeSlackEntity(client) == null &&
      !isolatedHistory.history?.some((entity) => entity.source === "slack"),
    JSON.stringify({
      failureError: mismatchedFailed.error?.message || null,
      sourceError: isolatedFailure.error || null,
      legacyIds: (isolatedFailure.notifications || []).map((notification) => notification.id),
      unifiedState: client.entities.get(`slack:${CONVERSATION_ID}`)?.state || null,
      slackHistoryIds: (isolatedHistory.history || [])
        .filter((entity) => entity.source === "slack")
        .map((entity) => entity.id),
    }),
  );
  const mismatchedRecovery = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        return !data.error && data.notifications?.[0]?.id === CONVERSATION_ID ? data : null;
      },
      DEADLINE_MS,
      "different-fingerprint recovery after auth proof",
    ),
  );
  check(
    "the different fingerprint may reuse the card only after auth proves the same owner",
    mismatchedRecovery.error == null &&
      activeSlackEntity(client)?.raw?.viewerId === VIEWER_A &&
      activeSlackEntity(client)?.raw?.latestTs === mock.messageTs,
    JSON.stringify({
      error: mismatchedRecovery.error?.message || null,
      viewerId: activeSlackEntity(client)?.raw?.viewerId || null,
      latestTs: activeSlackEntity(client)?.raw?.latestTs || null,
    }),
  );

  // Record a source-local read watermark at this exact timestamp. The legacy
  // source view hides it; the discover-only unified store deliberately retains
  // the live entity until positive proof or an identity namespace change.
  const dismissed = await postJson(
    harness.port,
    "/api/slack/notifications/dismiss",
    { id: CONVERSATION_ID },
  );
  const hiddenForViewerA = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        return !data.notifications?.some((notification) => notification.id === CONVERSATION_ID)
          ? data
          : null;
      },
      DEADLINE_MS,
      "viewer A read-watermark suppression",
    ),
  );
  check(
    "viewer A's read watermark suppresses that exact Slack activity",
    dismissed.ok &&
      hiddenForViewerA.error == null &&
      client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.viewerId === VIEWER_A,
    JSON.stringify({
      error: hiddenForViewerA.error?.message || null,
      entityState: client.entities.get(`slack:${CONVERSATION_ID}`)?.state || null,
      entityViewer: client.entities.get(`slack:${CONVERSATION_ID}`)?.raw?.viewerId || null,
    }),
  );

  // The unknown top-level key rode this owner's saves (the backfilled
  // fingerprint proves a rewrite) and both restarts.
  const beforeOwnerChange = JSON.parse(fsSync.readFileSync(slackStatePath, "utf8"));
  check(
    "an unknown top-level key in slack-notifications.json survives the same owner's saves and restarts",
    beforeOwnerChange.probeUnknownTop === "fixture" && Boolean(beforeOwnerChange.lastGood?.credentialFingerprint),
    JSON.stringify(Object.keys(beforeOwnerChange)),
  );

  // Credential C is the same workspace but a genuinely different viewer. The
  // old entity must be terminally announced then forgotten; clearing the old
  // watermark lets the new viewer birth the SAME id at the SAME timestamp.
  const ownerChangeMessagesAt = client.messages.length;
  const changedOwnerConnect = await postJson(
    harness.port,
    "/api/slack/notifications/connect",
    { key: TOKEN_C },
  );
  const changedOwnerRead = await outcome(
    waitUntil(
      async () => {
        const data = await getLegacySlack(harness.port);
        const entity = activeSlackEntity(client);
        return !data.error &&
          data.notifications?.[0]?.id === CONVERSATION_ID &&
          data.notifications[0].latestTs === mock.messageTs &&
          entity?.raw?.viewerId === VIEWER_B &&
          entity.raw.latestTs === mock.messageTs
          ? data
          : null;
      },
      DEADLINE_MS,
      "new viewer same-timestamp card birth",
    ),
  );
  const ownerChangeDeltas = client.messages
    .slice(ownerChangeMessagesAt)
    .filter(
      (message) =>
        message.type === "delta" &&
        message.notification?.id === `slack:${CONVERSATION_ID}`,
    );
  const forgottenIndex = ownerChangeDeltas.findIndex(
    (message) =>
      message.notification.state === "resolved-upstream" &&
      message.notification.resolvedReason === "identity-changed" &&
      message.notification.raw?.viewerId === VIEWER_A,
  );
  const rebornIndex = ownerChangeDeltas.findIndex(
    (message) =>
      message.notification.state === "unread" &&
      message.notification.raw?.viewerId === VIEWER_B &&
      message.notification.raw?.latestTs === mock.messageTs,
  );
  check(
    "a genuine viewer change forgets the old entity and births the same id/timestamp anew",
    changedOwnerConnect.ok &&
      changedOwnerRead.error == null &&
      forgottenIndex >= 0 &&
      rebornIndex > forgottenIndex &&
      activeSlackEntity(client)?.state === "unread",
    JSON.stringify({
      connectStatus: changedOwnerConnect.status,
      readError: changedOwnerRead.error?.message || null,
      forgottenIndex,
      rebornIndex,
      finalViewer: activeSlackEntity(client)?.raw?.viewerId || null,
      finalState: activeSlackEntity(client)?.state || null,
    }),
  );
  check(
    "the genuine viewer change clears the prior viewer's read-watermark suppression",
    hiddenForViewerA.error == null &&
      changedOwnerRead.value?.notifications?.[0]?.latestTs === mock.messageTs &&
      activeSlackEntity(client)?.raw?.latestTs === mock.messageTs,
    JSON.stringify({
      hiddenBefore: hiddenForViewerA.error == null,
      legacyTs: changedOwnerRead.value?.notifications?.[0]?.latestTs || null,
      unifiedTs: activeSlackEntity(client)?.raw?.latestTs || null,
    }),
  );
  // The owner reset's save is synchronous: the old viewer's unknown top-level
  // key is gone from the file once the new viewer's card is born.
  const afterOwnerChange = JSON.parse(fsSync.readFileSync(slackStatePath, "utf8"));
  check(
    "the genuine viewer change drops the file's unknown top-level keys (forgetUnknown)",
    changedOwnerRead.error == null && !("probeUnknownTop" in afterOwnerChange) && afterOwnerChange.version === 6,
    JSON.stringify(Object.keys(afterOwnerChange)),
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

finish("probe-notif-slack-identity-recovery");
