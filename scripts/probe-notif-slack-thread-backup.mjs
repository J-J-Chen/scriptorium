#!/usr/bin/env node
// Slack channel-thread backup: a channel thread card must be born from REST alone
// while Socket Mode is connected but SILENT (the 2026-10-17..22 incident: Slack
// had disabled the app's event delivery, the socket stayed healthy, and channel
// thread replies never surfaced because REST thread discovery was DM-only and the
// bounded thread selector spent every limited-read slot on followed threads).
//
// One isolated server against a local Slack HTTP + Socket Mode double (fictional
// ids only). The socket completes `hello` and then never sends an event. Reads
// are driven explicitly through /api/slack/_test/refresh (the periodic floors
// are pushed out of the way) so every assertion names the read that made it.
//
//   1. A subscribed channel thread (its root newer than the channel cursor) gets
//      an @-mention reply. ONE 4-slot routine read, with five followed threads
//      competing for those slots, births the thread card: discovered from the
//      channel's unread history slice, decided by the normal thread builder.
//      The read probes at most 4 threads (the budget does not grow), and the
//      discovery registers every root with honest hints without carding an
//      unsubscribed one or one already read on its own thread cursor.
//      The root already read on its own thread cursor is not even probed.
//   2. The channel is then read (its cursor passes every root), so the slice no
//      longer shows the thread. A further reply must still reach the card
//      through the registry rotation within two 4-slot routine reads although
//      five followed threads compete (they used to take all four slots), with a
//      Messages recent-threads index load (limit 30) before each read.
//   3. Three subscribed roots get @-mention replies at once and the newest
//      one's first head read fails. One 4-slot read can give discovered channel
//      roots only 2 slots; the overflowed root and the failed one stay pending
//      and the NEXT routine read probes both: all three cards within two reads
//      (they used to lose their novelty to their own registration and wait for
//      the registry rotation).
import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";

import { bootNotifServer, check, finish, sleep } from "./notif-probe-lib.mjs";

const USER_TOKEN = "xoxp-thread-backup-probe-not-a-secret";
const APP_TOKEN = "xapp-1-ATHREADBACKUP-1-thread-backup-probe-not-a-secret";
const TEAM_ID = "TBKPROBE";
const VIEWER_ID = "UBKVIEWER";
const AUTHOR_ID = "UBKAUTHOR";
const REPLIER_ID = "UBKREPLIER";
const CHANNEL_ID = "CBKTEAM01";
const CHANNEL_NAME = "probe-backup-eng";
const FOLLOW_CHANNEL_ID = "CBKFOLLOW1";
const FOLLOW_CHANNEL_NAME = "probe-backup-follows";
const ROUTINE_THREAD_CAP = 4;

const nowSeconds = Math.floor(Date.now() / 1000);
let tsCounter = 0;
// Every top-level message predates the server's boot, so a correctness read
// never treats it as activity the live socket missed (that would recycle the
// socket mid-probe); replies are thread activity and carry "now" timestamps.
function pastTs(secondsAgo) {
  tsCounter += 1;
  return `${nowSeconds - secondsAgo}.${String(100000 + tsCounter).padStart(6, "0")}`;
}
function nowTs() {
  tsCounter += 1;
  return `${Math.floor(Date.now() / 1000)}.${String(100000 + tsCounter).padStart(6, "0")}`;
}
const cmp = (a, b) => Number(a) - Number(b);

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function createSlackModel() {
  const channels = new Map([
    [CHANNEL_ID, { id: CHANNEL_ID, name: CHANNEL_NAME, lastRead: pastTs(7200), roots: [] }],
    [FOLLOW_CHANNEL_ID, { id: FOLLOW_CHANNEL_ID, name: FOLLOW_CHANNEL_NAME, lastRead: pastTs(7200), roots: [] }],
  ]);
  return {
    channels,
    // Root ts values whose next head read (`conversations.replies` limit 1)
    // fails once with a retryable error.
    failHeadOnce: new Set(),
    addRoot(channelId, root) {
      const channel = channels.get(channelId);
      const entry = { replies: [], subscribed: false, lastRead: null, ...root };
      channel.roots.push(entry);
      return entry;
    },
    parent(root, { forHistory = false } = {}) {
      const latestReply = root.replies.length ? root.replies[root.replies.length - 1].ts : null;
      const replyUsers = [...new Set(root.replies.map((reply) => reply.user))];
      return {
        type: "message",
        user: root.user,
        ts: root.ts,
        text: root.text,
        team: TEAM_ID,
        ...(root.replies.length
          ? {
              thread_ts: root.ts,
              reply_count: root.replies.length,
              reply_users_count: replyUsers.length,
              reply_users: replyUsers,
              latest_reply: latestReply,
              is_locked: false,
              subscribed: root.subscribed,
              ...(root.subscribed && root.lastRead ? { last_read: root.lastRead } : {}),
            }
          : forHistory
            ? {}
            : { thread_ts: root.ts, reply_count: 0, subscribed: root.subscribed }),
      };
    },
  };
}

async function bootMockSlack(model) {
  const calls = [];
  let socketConnections = 0;
  const socketServer = new WebSocketServer({ noServer: true });
  socketServer.on("connection", (ws) => {
    socketConnections += 1;
    ws.on("message", () => {});
    // Connected and healthy, then silent: never an events_api envelope.
    ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: "ATHREADBACKUP" } }));
  });

  const users = {
    [VIEWER_ID]: "Probe Viewer",
    [AUTHOR_ID]: "Thread Author",
    [REPLIER_ID]: "Thread Replier",
  };
  const channelInfo = (channel) => ({
    id: channel.id,
    name: channel.name,
    is_channel: true,
    is_group: false,
    is_im: false,
    is_mpim: false,
    is_private: true,
    is_member: true,
    is_archived: false,
    last_read: channel.lastRead,
  });
  const within = (ts, { oldest, latest, inclusive }) => {
    if (oldest) {
      const d = cmp(ts, oldest);
      if (d < 0 || (!inclusive && d === 0)) return false;
    }
    if (latest) {
      const d = cmp(ts, latest);
      if (d > 0 || (!inclusive && d === 0)) return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    let body = "";
    if (req.method === "POST") {
      for await (const chunk of req) body += chunk;
    }
    const params = new URLSearchParams(url.search);
    if (body) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(body))) params.set(k, String(v));
      } catch {
        for (const [k, v] of new URLSearchParams(body)) params.set(k, v);
      }
    }
    calls.push({
      at: Date.now(),
      method,
      channel: params.get("channel"),
      ts: params.get("ts"),
      limit: params.get("limit"),
    });
    if (method === "apps.connections.open") {
      sendJson(res, { ok: true, url: `ws://127.0.0.1:${server.address().port}/socket-mode` });
      return;
    }
    if (String(req.headers.authorization || "") !== `Bearer ${USER_TOKEN}`) {
      sendJson(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (method === "auth.test") {
      sendJson(res, {
        ok: true,
        url: "https://thread-backup-probe.slack.test/",
        team: "Thread Backup Probe",
        team_id: TEAM_ID,
        user: "probe.viewer",
        user_id: VIEWER_ID,
      });
      return;
    }
    if (method === "users.conversations") {
      sendJson(res, {
        ok: true,
        channels: [...model.channels.values()].map((channel) => ({
          ...channelInfo(channel),
          last_read: undefined,
          updated: Date.now() - 86_400_000,
        })),
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    const channel = model.channels.get(params.get("channel"));
    if (method === "conversations.info") {
      if (!channel) sendJson(res, { ok: false, error: "channel_not_found" });
      else sendJson(res, { ok: true, channel: channelInfo(channel) });
      return;
    }
    if (method === "conversations.history") {
      if (!channel) {
        sendJson(res, { ok: false, error: "channel_not_found" });
        return;
      }
      const bounds = {
        oldest: params.get("oldest"),
        latest: params.get("latest"),
        inclusive: params.get("inclusive") === "true",
      };
      const limit = Number(params.get("limit")) || 50;
      const messages = channel.roots
        .filter((root) => within(root.ts, bounds))
        .sort((x, y) => cmp(y.ts, x.ts))
        .slice(0, limit)
        .map((root) => model.parent(root, { forHistory: true }));
      sendJson(res, { ok: true, messages, has_more: false, response_metadata: { next_cursor: "" } });
      return;
    }
    if (method === "conversations.replies") {
      if (params.get("limit") === "1" && model.failHeadOnce.delete(params.get("ts"))) {
        sendJson(res, { ok: false, error: "internal_error" });
        return;
      }
      const root = channel?.roots.find((candidate) => candidate.ts === params.get("ts"));
      if (!root) {
        sendJson(res, { ok: false, error: "thread_not_found" });
        return;
      }
      const bounds = {
        oldest: params.get("oldest"),
        latest: params.get("latest"),
        inclusive: params.get("inclusive") === "true",
      };
      const limit = Number(params.get("limit")) || 1000;
      const replies = root.replies
        .filter((reply) => within(reply.ts, bounds))
        .map((reply) => ({
          type: "message",
          user: reply.user,
          ts: reply.ts,
          text: reply.text,
          thread_ts: root.ts,
          parent_user_id: root.user,
          team: TEAM_ID,
        }));
      const all = [model.parent(root), ...replies];
      sendJson(res, {
        ok: true,
        messages: all.slice(0, Math.max(1, limit)),
        has_more: all.length > limit,
        response_metadata: { next_cursor: "" },
      });
      return;
    }
    if (method === "users.info" || method === "users.list") {
      const profile = (id) => ({
        id,
        team_id: TEAM_ID,
        name: (users[id] || "Unknown Person").toLowerCase().replace(/\s+/g, "."),
        real_name: users[id] || "Unknown Person",
        profile: { display_name: users[id] || "Unknown Person", real_name: users[id] || "Unknown Person" },
      });
      if (method === "users.info") sendJson(res, { ok: true, user: profile(params.get("user")) });
      else {
        sendJson(res, {
          ok: true,
          members: Object.keys(users).map(profile),
          response_metadata: { next_cursor: "" },
        });
      }
      return;
    }
    if (method === "usergroups.list") {
      sendJson(res, { ok: true, usergroups: [] });
      return;
    }
    sendJson(res, { ok: false, error: "unknown_method" });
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
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls,
    socketConnections: () => socketConnections,
    socketOpen: () =>
      [...socketServer.clients].some((ws) => ws.readyState === ws.OPEN),
    async close() {
      for (const ws of socketServer.clients) ws.terminate();
      await new Promise((resolve) => socketServer.close(resolve));
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitUntil(predicate, ms, interval = 50) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(interval);
  }
}

async function getJson(port, route) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`);
  return res.json().catch(() => null);
}

async function postJson(port, route, body) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

// No Slack call for `quietMs`: the single-flight refresh (and any queued
// follow-up) has drained, so the next explicit read runs on its own.
async function waitForQuiet(mock, quietMs = 700, maxMs = 15_000) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const last = mock.calls.at(-1)?.at || 0;
    if (Date.now() - last >= quietMs) return true;
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
}

async function routineRead(port, mock) {
  await waitForQuiet(mock);
  const start = mock.calls.length;
  const response = await postJson(port, "/api/slack/_test/refresh", { mode: "routine" });
  await waitForQuiet(mock);
  const window = mock.calls.slice(start);
  const headProbes = new Set(
    window
      .filter((call) => call.method === "conversations.replies" && call.limit === "1")
      .map((call) => `${call.channel}:${call.ts}`),
  );
  return { response, window, headProbes };
}

async function slackCard(port, id) {
  const snapshot = await getJson(port, "/api/slack/notifications?cached=1");
  return (snapshot?.notifications || []).find((card) => card.id === id) || null;
}

function readState(stateDir) {
  try {
    return JSON.parse(fsSync.readFileSync(path.join(stateDir, "slack-notifications.json"), "utf8"));
  } catch {
    return null;
  }
}

const model = createSlackModel();
// Channel X: the subscribed thread under test, an unsubscribed thread with its
// own fresh replies, and a subscribed thread already read on its thread cursor.
const target = model.addRoot(CHANNEL_ID, {
  ts: pastTs(3600),
  user: AUTHOR_ID,
  text: "the staging preview is up, details in thread",
});
const unsubscribed = model.addRoot(CHANNEL_ID, {
  ts: pastTs(3500),
  user: AUTHOR_ID,
  text: "lunch order thread",
});
unsubscribed.replies.push({ ts: pastTs(3400), user: REPLIER_ID, text: "noodles" });
const caughtUp = model.addRoot(CHANNEL_ID, {
  ts: pastTs(3300),
  user: AUTHOR_ID,
  text: "deploy notes",
  subscribed: true,
});
caughtUp.replies.push({ ts: pastTs(3200), user: REPLIER_ID, text: "rolled out" });
caughtUp.lastRead = caughtUp.replies.at(-1).ts;
// Five followed roots (no replies) compete for every limited read's slots.
const followedRoots = Array.from({ length: 5 }, (_, index) =>
  model.addRoot(FOLLOW_CHANNEL_ID, {
    ts: pastTs(3000 - index * 10),
    user: AUTHOR_ID,
    text: `follow me ${index + 1}`,
  }),
);
const targetId = `${CHANNEL_ID}:${target.ts}`;

const mock = await bootMockSlack(model);
let harness = null;
try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_CONNECTIONS_OPEN_URL: `${mock.baseUrl}/api/apps.connections.open`,
    REPORT_VIEWER_SLACK_CONNECT_TIMEOUT_MS: "1500",
    REPORT_VIEWER_SLACK_HELLO_TIMEOUT_MS: "1500",
    REPORT_VIEWER_SLACK_RECONNECT_BASE_MS: "50",
    // Push the periodic floors out of the way: this probe drives each read.
    SLACK_NOTIF_SERVER_REFRESH_MS: "3600000",
    SLACK_NOTIF_FULL_REFRESH_MS: "3600000",
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS: "3600000",
    SLACK_NOTIF_RECOVERY_TICK_MS: "250",
    SLACK_REVALIDATE_FLOOR_MS: "1",
  });
  await harness.restart({ SLACK_API_TOKEN: USER_TOKEN, SLACK_APP_TOKEN: APP_TOKEN });

  const ready = await waitUntil(
    () =>
      mock.calls.some((call) => call.method === "conversations.history") &&
      mock.socketOpen(),
    15_000,
  );
  check("boot: first broad read ran and Socket Mode is connected (and silent)", Boolean(ready));
  await waitForQuiet(mock);

  for (const root of followedRoots) {
    const followed = await postJson(harness.port, "/api/slack/notifications/thread", {
      conversationId: FOLLOW_CHANNEL_ID,
      threadTs: root.ts,
      name: FOLLOW_CHANNEL_NAME,
      followed: true,
    });
    if (followed.status !== 200) {
      check("setup: follow five threads", false, `status ${followed.status}`);
    }
  }
  await waitForQuiet(mock);

  // ---- 1. REST alone births the channel thread card ------------------------
  const mentionReply = { ts: nowTs(), user: REPLIER_ID, text: `cc <@${VIEWER_ID}> can you look` };
  target.replies.push(mentionReply);
  // Slack auto-subscribes a mentioned viewer; their thread cursor sits at the root.
  target.subscribed = true;
  target.lastRead = target.ts;
  unsubscribed.replies.push({ ts: nowTs(), user: AUTHOR_ID, text: "dumplings too" });
  const socketConnectionsBefore = mock.socketConnections();

  const first = await routineRead(harness.port, mock);
  const card = await slackCard(harness.port, targetId);
  check(
    "one 4-slot routine read births the channel thread card from REST alone",
    first.response.status === 200 &&
      card?.type === "thread" &&
      card?.latestTs === mentionReply.ts &&
      card?.mentionCount === 1 &&
      card?.subscribed === true,
    JSON.stringify({
      status: first.response.status,
      card: card && {
        type: card.type,
        latestTs: card.latestTs === mentionReply.ts,
        mentionCount: card.mentionCount,
        subscribed: card.subscribed,
      },
    }),
  );
  check(
    "the routine read's thread probes stay inside its 4-slot bound",
    first.headProbes.size <= ROUTINE_THREAD_CAP && first.headProbes.has(targetId),
    `${first.headProbes.size} threads probed`,
  );
  check(
    "no card for the unsubscribed thread or the one already read on its own cursor",
    !(await slackCard(harness.port, `${CHANNEL_ID}:${unsubscribed.ts}`)) &&
      !(await slackCard(harness.port, `${CHANNEL_ID}:${caughtUp.ts}`)),
  );
  check(
    "the root its own last_read proves caught up costs no probe slot in that read",
    !first.headProbes.has(`${CHANNEL_ID}:${caughtUp.ts}`),
    [...first.headProbes].join(","),
  );
  const entity = await waitUntil(async () => {
    const live = await getJson(harness.port, "/api/notifications");
    return (live?.notifications || []).find((n) => n.id === `slack:${targetId}`) || null;
  }, 20_000, 200);
  check(
    "the unified store ingests the REST-born thread card",
    entity?.state === "unread" && entity?.raw?.latestTs === mentionReply.ts,
    JSON.stringify({ state: entity?.state || null }),
  );
  const registered = await waitUntil(() => {
    const threads = readState(harness.stateDir)?.threads || {};
    const entry = threads[`${CHANNEL_ID}:${unsubscribed.ts}`];
    return entry?.subscribedHint === false ? threads : null;
  }, 5_000, 100);
  check(
    "discovery registers every channel root with honest hints (as a healthy socket would)",
    registered?.[targetId]?.subscribedHint === true &&
      registered?.[targetId]?.participantHint !== true &&
      registered?.[`${CHANNEL_ID}:${unsubscribed.ts}`]?.lastActivityTs ===
        unsubscribed.replies.at(-1).ts &&
      registered?.[`${CHANNEL_ID}:${caughtUp.ts}`]?.subscribedHint === true,
    JSON.stringify({
      target: registered?.[targetId] && {
        subscribedHint: registered[targetId].subscribedHint,
        participantHint: registered[targetId].participantHint ?? null,
      },
      unsubscribed: Boolean(registered?.[`${CHANNEL_ID}:${unsubscribed.ts}`]),
      caughtUp: Boolean(registered?.[`${CHANNEL_ID}:${caughtUp.ts}`]),
    }),
  );
  check(
    "the silent socket was never recycled by these reads (top-level history predates it)",
    mock.socketConnections() === socketConnectionsBefore,
    `${socketConnectionsBefore} -> ${mock.socketConnections()}`,
  );

  // ---- 2. the registry rotation keeps the card current ----------------------
  // The viewer reads the channel: its cursor passes every root, so no unread
  // history slice shows the thread any more. Only the registry can reach it.
  const xChannel = model.channels.get(CHANNEL_ID);
  xChannel.lastRead = [...xChannel.roots].sort((a, b) => cmp(b.ts, a.ts))[0].ts;
  await postJson(harness.port, "/api/slack/notifications/dismiss", { id: CHANNEL_ID });
  const laterReply = { ts: nowTs(), user: AUTHOR_ID, text: "quota is per pool, we are fine" };
  target.replies.push(laterReply);

  let advancedOnRead = null;
  let maxProbes = 0;
  let indexLoads = 0;
  for (let read = 1; read <= 2 && advancedOnRead === null; read += 1) {
    // The Messages page reloads its recent-threads index on every
    // slack-changed; it runs the same selector and must not reset this
    // rotation.
    const index = await getJson(harness.port, "/api/slack/messages/threads?limit=30");
    if (Array.isArray(index?.threads) && index.threads.length) indexLoads += 1;
    const next = await routineRead(harness.port, mock);
    maxProbes = Math.max(maxProbes, next.headProbes.size);
    const current = await slackCard(harness.port, targetId);
    if (current?.latestTs === laterReply.ts) advancedOnRead = read;
  }
  check(
    "with five follows competing, a 4-slot routine read reaches the subscribed thread within 2 reads",
    advancedOnRead !== null,
    `advanced on read ${advancedOnRead}`,
  );
  check(
    "those routine reads also stay inside the 4-slot bound (each after a Messages index load)",
    maxProbes <= ROUTINE_THREAD_CAP && indexLoads >= 1,
    `max ${maxProbes} threads probed per read, ${indexLoads} index loads`,
  );

  // ---- 3. overflow and a failed head read keep discovered roots pending -----
  // Hold background recovery retries so every read below is one this probe
  // drove: the failed head must be retried by the NEXT routine read itself.
  await postJson(harness.port, "/api/slack/_test/pause-recovery", {});
  const burst = [1, 2, 3].map((n) => {
    const root = model.addRoot(CHANNEL_ID, {
      ts: pastTs(900 - n * 10),
      user: AUTHOR_ID,
      text: `incident review ${n}`,
      subscribed: true,
    });
    root.lastRead = root.ts;
    return root;
  });
  for (const root of burst) {
    root.replies.push({ ts: nowTs(), user: REPLIER_ID, text: `<@${VIEWER_ID}> please confirm` });
  }
  // The newest reply ranks first among the discovered roots; its head fails.
  const failing = burst[2];
  model.failHeadOnce.add(failing.ts);
  const burstIds = burst.map((root) => `${CHANNEL_ID}:${root.ts}`);
  const bornOnRead = new Map();
  const probedOnRead = [];
  let burstMaxProbes = 0;
  for (let read = 1; read <= 2; read += 1) {
    const next = await routineRead(harness.port, mock);
    burstMaxProbes = Math.max(burstMaxProbes, next.headProbes.size);
    probedOnRead.push(next.headProbes);
    for (const id of burstIds) {
      if (bornOnRead.has(id)) continue;
      const current = await slackCard(harness.port, id);
      if (current?.type === "thread" && current?.mentionCount === 1) bornOnRead.set(id, read);
    }
  }
  check(
    "the failed root's head was read in the first burst read and retried by the very next one",
    probedOnRead[0]?.has(`${CHANNEL_ID}:${failing.ts}`) &&
      probedOnRead[1]?.has(`${CHANNEL_ID}:${failing.ts}`) &&
      !model.failHeadOnce.has(failing.ts),
    probedOnRead.map((set) => set.size).join("/"),
  );
  check(
    "all three @-mention thread cards are born within two 4-slot routine reads",
    burstIds.every((id) => bornOnRead.has(id)),
    JSON.stringify(Object.fromEntries(burstIds.map((id, index) => [`root${index + 1}`, bornOnRead.get(id) || null]))),
  );
  check(
    "the burst reads stay inside the 4-slot bound",
    burstMaxProbes <= ROUTINE_THREAD_CAP,
    `max ${burstMaxProbes} threads probed per read`,
  );
} catch (error) {
  check("probe ran without throwing", false, error.stack || String(error));
  if (harness) console.log(harness.logs().slice(-3000));
} finally {
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-notif-slack-thread-backup");
