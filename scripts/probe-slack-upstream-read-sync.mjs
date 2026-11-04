#!/usr/bin/env node
// Regression probe for the Slack channel-cursor advance on a thread read
// (2026-08-05).
//
// A DM whose LATEST activity is a read thread reply used to stay UNREAD in Slack:
// subscriptions.thread.mark moves only the per-thread cursor, so the DM's unread
// badge (driven by the CHANNEL cursor) stayed lit. The reconcile builder now
// records a "caught-up" thread-ownership proof (a complete slice with zero
// top-level unread, latest activity a thread reply, AND the owning thread has an
// observed thread card) and the /read endpoint, on a genuine read of that reply,
// also advances the channel cursor (conversations.mark) — clearing the badge.
//
// Asserts, against a real report-viewer + local mock Slack:
//   1. TRACKED ownership publishes only the thread card to the legacy widget in
//      both the exact-target and broad refresh paths; a genuine /read then
//      advances the channel cursor to the reply and clears the thread card.
//   2. UNTRACKED-thread regression guard: the same shape with NO thread card must
//      NOT push a proof — otherwise the ownership-transfer forget loop would
//      silently drop the genuinely-unread DM card. The DM card must SURVIVE and
//      the channel cursor must NOT move (the bug an adversarial review caught).
//   3. SAFE: a conversation with a genuine top-level unread is never channel-
//      marked on a thread read; its card survives.
//   4. DISMISS != READ: dismissing (not reading) the thread notification never
//      advances the Slack channel cursor.
//   5. READ ELSEWHERE (2026-10-30): a DM thread reply read on the phone moves
//      only Slack's thread cursor, leaving the DM badge lit. Its thread card
//      clears, no DM card replaces it, and nothing is written to Slack.

import http from "node:http";

import { bootNotifServer, check, finish, sleep } from "./notif-probe-lib.mjs";

const USER_TOKEN = "xoxp-upstream-read-sync-probe-not-a-secret";
const TEAM_ID = "TUPSTREAMPROBE";
const VIEWER_ID = "UUPSTREAMSELF";
const SENDER_ID = "UUPSTREAMSENDER";
const IDENTITY_KEY = `${TEAM_ID}:${VIEWER_ID}`;

// D_SYNC: caught-up (reply not in history) + TRACKED thread -> read advances the
// channel cursor.
const SYNC_ID = "DUPSTREAMSYNC";
const SYNC_ROOT = "1785900000.000100";
const SYNC_LAST_READ = "1785900500.000200";
const SYNC_REPLY = "1785901000.000300";

// D_CURSOR_GAP: a DM thread reply already read on another device. Slack's
// thread cursor reaches it while the DM's channel cursor (and unread badge)
// stays behind. No card: the reply was read. Reading the thread here still
// advances the DM's channel cursor, clearing Slack's badge.
const CURSOR_GAP_ID = "DUPSTREAMCURSORGAP";
const CURSOR_GAP_ROOT = "1785900000.000325";
const CURSOR_GAP_REPLY = "1785901000.000340";

// D_PHONE: an ordinary unread DM thread reply, then read on the phone mid-probe
// (only threadLastRead moves, exactly as Slack's app does).
const PHONE_ID = "DUPSTREAMPHONE";
const PHONE_ROOT = "1785900000.000360";
const PHONE_REPLY = "1785901000.000365";

// D_CURSOR_GAP_UNSAFE: same cursor disagreement, but a real top-level unread
// remains in the DM history. It must keep the bare DM card: a thread read must
// never claim that unrelated top-level message as read.
const CURSOR_GAP_UNSAFE_ID = "DUPSTREAMCURSORGAPUNSAFE";
const CURSOR_GAP_UNSAFE_ROOT = "1785900000.000345";
const CURSOR_GAP_UNSAFE_TOPLEVEL = "1785900900.000350";
const CURSOR_GAP_UNSAFE_REPLY = "1785901000.000355";

// D_HISTORY_ROOT: Slack sometimes omits latest.thread_ts on a DM even though
// conversations.history still exposes the parent with latest_reply. That must
// produce the thread card (and its exact reply ref), not a bare DM card.
const HISTORY_ROOT_ID = "DUPSTREAMHISTORY";
const HISTORY_ROOT = "1785900000.000350";
const HISTORY_LAST_READ = "1785900500.000375";
const HISTORY_REPLY = "1785901000.000390";

// D_REPLY_HINT: the unread history page can contain the reply itself, but not
// its older root. Its thread_ts is enough to build the exact thread card.
const REPLY_HINT_ID = "DUPSTREAMREPLY";
const REPLY_HINT_ROOT = "1785900000.000395";
const REPLY_HINT_LAST_READ = "1785900500.000397";
const REPLY_HINT_REPLY = "1785901000.000399";

// More root-recovery candidates than the five spare history-burst slots. The
// server must cap each pass and rotate across all of them instead of turning a
// normal 25-history read into a 50-history, deadline-exceeding fan-out.
const DIRECT_ROOT_BUDGET_IDS = Array.from(
  { length: 6 },
  (_, index) => `DUPSTREAMBUDGET${index}`,
);
const DIRECT_ROOT_RECOVERY_IDS = [HISTORY_ROOT_ID, ...DIRECT_ROOT_BUDGET_IDS];

// D_UNTRACK: caught-up + UNTRACKED thread -> DM card must survive (no proof, no
// forget), channel cursor must not move.
const UNTRACK_ID = "DUPSTREAMUNTRACK";
const UNTRACK_ROOT = "1785900000.000400";
const UNTRACK_LAST_READ = "1785900500.000500";
const UNTRACK_REPLY = "1785901000.000600";

// D_UNSAFE: genuine top-level unread -> never channel-marked on a thread read.
const UNSAFE_ID = "DUPSTREAMUNSAFE";
const UNSAFE_ROOT = "1785900000.000700";
const UNSAFE_LAST_READ = "1785900500.000800";
const UNSAFE_TOPLEVEL = "1785901200.000900";
const UNSAFE_REPLY = "1785901000.001000";

// D_DISMISS: same shape as D_SYNC but DISMISSED, not read.
const DISMISS_ID = "DUPSTREAMDISMISS";
const DISMISS_ROOT = "1785900000.001100";
const DISMISS_LAST_READ = "1785900500.001200";
const DISMISS_REPLY = "1785901000.001300";

function sendJson(res, payload, status = 200) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}
function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (String(req.headers["content-type"] || "").includes("application/x-www-form-urlencoded")) {
        resolve(Object.fromEntries(new URLSearchParams(raw)));
        return;
      }
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

// history: main timeline, except D_REPLY_HINT deliberately carries an ordinary
// reply to exercise its parent hint. replies: present only for threads whose
// notification card should be built.
const DM = {
  [SYNC_ID]: { last_read: SYNC_LAST_READ, latest: SYNC_REPLY, latestThread: SYNC_ROOT, history: [], root: SYNC_ROOT, reply: SYNC_REPLY, replies: true },
  [CURSOR_GAP_ID]: {
    last_read: CURSOR_GAP_ROOT,
    latest: CURSOR_GAP_REPLY,
    latestThread: CURSOR_GAP_ROOT,
    history: [],
    root: CURSOR_GAP_ROOT,
    reply: CURSOR_GAP_REPLY,
    // The defining mismatch: this per-thread cursor is caught up even though
    // conversations.info continues to report the direct conversation unread.
    threadLastRead: CURSOR_GAP_REPLY,
    display: 3,
    replies: true,
  },
  [PHONE_ID]: {
    last_read: PHONE_ROOT,
    latest: PHONE_REPLY,
    latestThread: PHONE_ROOT,
    history: [],
    root: PHONE_ROOT,
    reply: PHONE_REPLY,
    display: 1,
    replies: true,
  },
  [CURSOR_GAP_UNSAFE_ID]: {
    last_read: CURSOR_GAP_UNSAFE_ROOT,
    latest: CURSOR_GAP_UNSAFE_REPLY,
    latestThread: CURSOR_GAP_UNSAFE_ROOT,
    history: [{
      type: "message",
      user: SENDER_ID,
      ts: CURSOR_GAP_UNSAFE_TOPLEVEL,
      text: "a real top-level unread beside the cursor gap",
    }],
    root: CURSOR_GAP_UNSAFE_ROOT,
    reply: CURSOR_GAP_UNSAFE_REPLY,
    threadLastRead: CURSOR_GAP_UNSAFE_REPLY,
    display: 3,
    replies: true,
  },
  [HISTORY_ROOT_ID]: {
    last_read: HISTORY_LAST_READ,
    latest: HISTORY_REPLY,
    // Deliberately omit latestThread: this is the live Slack shape that used to
    // lose the thread destination before the notification card was built.
    latestThread: null,
    history: [{
      type: "message",
      user: SENDER_ID,
      ts: HISTORY_ROOT,
      reply_count: 1,
      subscribed: true,
      last_read: HISTORY_ROOT,
      latest_reply: HISTORY_REPLY,
      text: "history-discovered thread root",
    }],
    root: HISTORY_ROOT,
    reply: HISTORY_REPLY,
    replies: true,
  },
  [REPLY_HINT_ID]: {
    last_read: REPLY_HINT_LAST_READ,
    latest: REPLY_HINT_REPLY,
    // Deliberately omit latestThread. The initial history page has only the
    // reply and its thread_ts, not the root it belongs to.
    latestThread: null,
    history: [{
      type: "message",
      user: SENDER_ID,
      ts: REPLY_HINT_REPLY,
      thread_ts: REPLY_HINT_ROOT,
      text: "history reply with parent hint",
    }],
    root: REPLY_HINT_ROOT,
    reply: REPLY_HINT_REPLY,
    replies: true,
  },
  [UNTRACK_ID]: { last_read: UNTRACK_LAST_READ, latest: UNTRACK_REPLY, latestThread: UNTRACK_ROOT, history: [], replies: false },
  [UNSAFE_ID]: { last_read: UNSAFE_LAST_READ, latest: UNSAFE_TOPLEVEL, latestThread: null, history: [{ type: "message", user: SENDER_ID, ts: UNSAFE_TOPLEVEL, text: "a genuine top-level unread" }], replies: false },
  [DISMISS_ID]: { last_read: DISMISS_LAST_READ, latest: DISMISS_REPLY, latestThread: DISMISS_ROOT, history: [], replies: false },
  ...Object.fromEntries(
    DIRECT_ROOT_BUDGET_IDS.map((id, index) => {
      const suffix = String(index).padStart(6, "0");
      return [id, {
        last_read: `1785800000.${suffix}`,
        latest: `1785801000.${suffix}`,
        latestThread: null,
        history: [],
        replies: false,
      }];
    }),
  ),
};

async function bootMockSlack() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    const body = req.method === "POST" ? await readBody(req) : {};
    const param = (k) => url.searchParams.get(k) ?? (body[k] != null ? String(body[k]) : null);
    const channel = param("channel");
    calls.push({
      method,
      channel,
      ts: param("ts"),
      thread_ts: param("thread_ts"),
      read: param("read"),
      contentType: req.headers["content-type"] || "",
      oldest: param("oldest"),
    });

    if (req.headers.authorization !== `Bearer ${USER_TOKEN}`) { sendJson(res, { ok: false, error: "invalid_auth" }); return; }
    if (method === "auth.test") { sendJson(res, { ok: true, url: "https://upstream-probe.slack.test/", team: "Upstream Probe", team_id: TEAM_ID, user: "Probe Viewer", user_id: VIEWER_ID }); return; }
    if (method === "users.conversations") {
      sendJson(res, { ok: true, channels: Object.entries(DM).map(([id, d]) => ({ id, is_im: true, is_private: true, user: SENDER_ID, last_read: d.last_read })), response_metadata: { next_cursor: "" } });
      return;
    }
    if (method === "conversations.info") {
      const d = DM[channel];
      if (!d) { sendJson(res, { ok: false, error: "channel_not_found" }); return; }
      const latest = { type: "message", user: SENDER_ID, ts: d.latest, text: "latest" };
      if (d.latestThread) latest.thread_ts = d.latestThread;
      sendJson(res, { ok: true, channel: { id: channel, is_im: true, is_private: true, user: SENDER_ID, unread_count_display: d.display ?? 1, last_read: d.last_read, latest } });
      return;
    }
    if (method === "conversations.history") {
      const d = DM[channel];
      if (!d) { sendJson(res, { ok: false, error: "channel_not_found" }); return; }
      // The normal unread slice asks for entries after last_read. A root older
      // than that cursor is absent even though its latest reply is the DM's
      // unread activity; the bounded recent-root fallback intentionally omits
      // `oldest` and can recover it.
      const messages =
        channel === HISTORY_ROOT_ID && url.searchParams.has("oldest")
          ? []
          : d.history;
      sendJson(res, { ok: true, messages, has_more: false, response_metadata: { next_cursor: "" } });
      return;
    }
    if (method === "conversations.replies") {
      const d = DM[channel];
      if (d?.repliesError) { sendJson(res, { ok: false, error: d.repliesError }); return; }
      // Only the tracked thread exposes replies; a thread card needs reply_count +
      // subscribed + latest_reply > last_read.
      if (d?.replies && param("ts") === d.root) {
        const root = { type: "message", user: SENDER_ID, ts: d.root, thread_ts: d.root, reply_count: 1, subscribed: true, last_read: d.threadLastRead || d.root, latest_reply: d.reply, text: "thread root" };
        const reply = { type: "message", user: SENDER_ID, ts: d.reply, thread_ts: d.root, text: "the unread reply" };
        sendJson(res, { ok: true, messages: [root, reply], has_more: false, response_metadata: { next_cursor: "" } });
        return;
      }
      sendJson(res, { ok: false, error: "thread_not_found" });
      return;
    }
    if (method === "users.info") { sendJson(res, { ok: true, user: { id: SENDER_ID, name: "upstream-sender", profile: { display_name: "Upstream Sender", real_name: "Upstream Sender" } } }); return; }
    if (method === "conversations.mark") { sendJson(res, { ok: true }); return; }
    if (method === "subscriptions.thread.mark") {
      if (
        req.method !== "POST" ||
        !String(req.headers["content-type"] || "").startsWith(
          "application/x-www-form-urlencoded",
        ) ||
        param("read") !== "true"
      ) {
        sendJson(res, { ok: false, error: "invalid_arguments" });
        return;
      }
      sendJson(res, { ok: true });
      return;
    }
    sendJson(res, { ok: false, error: "unknown_method" }, 404);
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  return { baseUrl: `http://127.0.0.1:${address.port}`, calls, async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); } };
}

const P = (port, path, body) =>
  fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) })
    .then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const readVia = (port, conversationId, threadTs, throughTs) =>
  P(port, `/api/slack/messages/conversations/${conversationId}/read`, { threadTs, throughTs, identityKey: IDENTITY_KEY });
const legacyNotifs = (port, { cached = false } = {}) =>
  fetch(`http://127.0.0.1:${port}/api/slack/notifications${cached ? "?cached=1" : ""}`)
    .then((r) => r.json());
// Trigger the cache refresh (which ingests slack cards into the unified store AND
// runs the ownership-transfer forget loop) via the legacy endpoint, then read the
// UNIFIED STORE. Keep both surfaces observable: the top-bar widget consumes the
// legacy response directly, so the store's ownership-transfer cleanup must not
// hide a duplicate parent card that is still present in that response.
const notifs = async (port) => {
  const legacy = await legacyNotifs(port);
  const unified = await fetch(`http://127.0.0.1:${port}/api/notifications?source=slack`)
    .then((r) => r.json());
  return { ...unified, legacyNotifications: legacy.notifications || [] };
};
const marksFor = (calls, method, channel) => calls.filter((c) => c.method === method && c.channel === channel);
const cardOf = (list, id) => (list?.notifications || []).find((n) => n.id === `slack:${id}`);
const isUnread = (list, id) => cardOf(list, id)?.state === "unread";

const mock = await bootMockSlack();
let harness = null;
try {
  harness = await bootNotifServer({
    REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
    SLACK_NOTIF_CACHE_TTL_MS: "1",
    SLACK_NOTIF_FULL_REFRESH_MS: "1",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
  });
  await harness.restart({ SLACK_API_TOKEN: USER_TOKEN });
  const port = harness.port;

  // Make D_SYNC's thread tracked (a thread card is required for the proof).
  await notifs(port); // establish identity + prime
  const follow = await P(port, "/api/slack/notifications/thread", { conversationId: SYNC_ID, threadTs: SYNC_ROOT, name: "Synced thread", followed: true });
  check("setup: follow the synced thread returns 200", follow.status === 200, JSON.stringify(follow.json));
  const targetedLegacyIds = ((await legacyNotifs(port, { cached: true })).notifications || [])
    .filter((notification) => notification.ref?.conversationId === SYNC_ID)
    .map((notification) => notification.id);
  check(
    "setup: the follow target refresh transfers the widget parent to its thread card",
    targetedLegacyIds.length === 1 && targetedLegacyIds[0] === `${SYNC_ID}:${SYNC_ROOT}`,
    JSON.stringify(targetedLegacyIds),
  );

  // First reconcile: builds the SYNC thread card + records its caught-up proof;
  // builds the UNTRACK / UNSAFE / DISMISS conversation cards.
  const before = await notifs(port);
  check("setup: the tracked thread has an unread thread card", isUnread(before, `${SYNC_ID}:${SYNC_ROOT}`), JSON.stringify((before.notifications || []).map((n) => [n.id, n.state])));
  const syncedLegacyIds = before.legacyNotifications
    .filter((notification) => notification.ref?.conversationId === SYNC_ID)
    .map((notification) => notification.id);
  check(
    "setup: the widget receives only the tracked thread card, never its duplicate DM parent",
    syncedLegacyIds.length === 1 && syncedLegacyIds[0] === `${SYNC_ID}:${SYNC_ROOT}`,
    JSON.stringify(syncedLegacyIds),
  );
  const cursorGapCards = before.legacyNotifications.filter(
    (notification) => notification.ref?.conversationId === CURSOR_GAP_ID,
  );
  check(
    "read elsewhere: a DM thread reply Slack shows read never surfaces, though the DM badge is lit",
    cursorGapCards.length === 0 &&
      !isUnread(before, `${CURSOR_GAP_ID}:${CURSOR_GAP_ROOT}`) &&
      !isUnread(before, CURSOR_GAP_ID),
    JSON.stringify({
      legacy: cursorGapCards,
      store: (before.notifications || []).filter((n) => n.id.startsWith(`slack:${CURSOR_GAP_ID}`)),
    }),
  );
  check(
    "read elsewhere: deciding that writes nothing to Slack",
    marksFor(mock.calls, "conversations.mark", CURSOR_GAP_ID).length === 0 &&
      marksFor(mock.calls, "subscriptions.thread.mark", CURSOR_GAP_ID).length === 0,
    JSON.stringify(mock.calls.filter((c) => c.channel === CURSOR_GAP_ID && c.method.includes("mark"))),
  );
  const phoneCards = before.legacyNotifications.filter(
    (notification) => notification.ref?.conversationId === PHONE_ID,
  );
  check(
    "read elsewhere (setup): an unread DM thread reply is one thread card",
    phoneCards.length === 1 &&
      phoneCards[0]?.id === `${PHONE_ID}:${PHONE_ROOT}` &&
      isUnread(before, `${PHONE_ID}:${PHONE_ROOT}`) &&
      !isUnread(before, PHONE_ID),
    JSON.stringify(phoneCards),
  );
  // The phone reads the thread: Slack moves the thread cursor, never the DM's.
  DM[PHONE_ID].threadLastRead = PHONE_REPLY;
  const phoneCalls0 = mock.calls.length;
  let afterPhone = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await sleep(100);
    afterPhone = await notifs(port);
    if (!isUnread(afterPhone, `${PHONE_ID}:${PHONE_ROOT}`)) break;
  }
  check(
    "read elsewhere: a DM thread reply read on the phone clears its card here",
    !isUnread(afterPhone, `${PHONE_ID}:${PHONE_ROOT}`),
    JSON.stringify((afterPhone?.notifications || []).filter((n) => n.id.startsWith(`slack:${PHONE_ID}`))),
  );
  check(
    "read elsewhere: no DM card takes its place, in the store or the widget",
    !isUnread(afterPhone, PHONE_ID) &&
      afterPhone.legacyNotifications.every((n) => n.ref?.conversationId !== PHONE_ID),
    JSON.stringify({
      store: (afterPhone?.notifications || []).filter((n) => n.id.startsWith(`slack:${PHONE_ID}`)),
      legacy: afterPhone.legacyNotifications.filter((n) => n.ref?.conversationId === PHONE_ID),
    }),
  );
  check(
    "read elsewhere: clearing it writes nothing to Slack",
    marksFor(mock.calls.slice(phoneCalls0), "conversations.mark", PHONE_ID).length === 0 &&
      marksFor(mock.calls.slice(phoneCalls0), "subscriptions.thread.mark", PHONE_ID).length === 0,
    JSON.stringify(mock.calls.slice(phoneCalls0).filter((c) => c.channel === PHONE_ID && c.method.includes("mark"))),
  );
  const cursorGapUnsafeCards = before.legacyNotifications.filter(
    (notification) => notification.ref?.conversationId === CURSOR_GAP_UNSAFE_ID,
  );
  check(
    "cursor gap: a genuine top-level unread keeps the bare DM card and forbids ownership transfer",
    cursorGapUnsafeCards.length === 1 &&
      cursorGapUnsafeCards[0]?.id === CURSOR_GAP_UNSAFE_ID &&
      cursorGapUnsafeCards[0]?.type === "im" &&
      cursorGapUnsafeCards[0]?.ref?.threadTs == null &&
      isUnread(before, CURSOR_GAP_UNSAFE_ID) &&
      !isUnread(before, `${CURSOR_GAP_UNSAFE_ID}:${CURSOR_GAP_UNSAFE_ROOT}`),
    JSON.stringify(cursorGapUnsafeCards),
  );
  const historyRootCards = before.legacyNotifications.filter(
    (notification) => notification.ref?.conversationId === HISTORY_ROOT_ID,
  );
  check(
    "history root: an omitted latest.thread_ts still publishes one exact DM thread card",
    historyRootCards.length === 1 &&
      historyRootCards[0]?.id === `${HISTORY_ROOT_ID}:${HISTORY_ROOT}` &&
      historyRootCards[0]?.type === "thread" &&
      historyRootCards[0]?.ref?.threadTs === HISTORY_ROOT &&
      historyRootCards[0]?.ref?.ts === HISTORY_REPLY &&
      isUnread(before, `${HISTORY_ROOT_ID}:${HISTORY_ROOT}`) &&
      !isUnread(before, HISTORY_ROOT_ID),
    JSON.stringify(historyRootCards),
  );
  const replyHintCards = before.legacyNotifications.filter(
    (notification) => notification.ref?.conversationId === REPLY_HINT_ID,
  );
  check(
    "history reply: its omitted latest.thread_ts still publishes one exact DM thread card",
    replyHintCards.length === 1 &&
      replyHintCards[0]?.id === `${REPLY_HINT_ID}:${REPLY_HINT_ROOT}` &&
      replyHintCards[0]?.type === "thread" &&
      replyHintCards[0]?.ref?.threadTs === REPLY_HINT_ROOT &&
      replyHintCards[0]?.ref?.ts === REPLY_HINT_REPLY &&
      isUnread(before, `${REPLY_HINT_ID}:${REPLY_HINT_ROOT}`) &&
      !isUnread(before, REPLY_HINT_ID),
    JSON.stringify(replyHintCards),
  );

  check("setup: the untracked-thread DM has an unread conversation card", isUnread(before, UNTRACK_ID), JSON.stringify((before.notifications || []).map((n) => [n.id, n.state])));

  const historyRootMark0 = mock.calls.length;
  const historyRootRead = await readVia(
    port,
    HISTORY_ROOT_ID,
    HISTORY_ROOT,
    HISTORY_REPLY,
  );
  await sleep(150);
  check(
    "history root: reading the discovered thread advances its DM cursor",
    historyRootRead.status === 200 &&
      marksFor(mock.calls.slice(historyRootMark0), "conversations.mark", HISTORY_ROOT_ID)
        .some((call) => call.ts === HISTORY_REPLY),
    JSON.stringify({ read: historyRootRead.json, calls: mock.calls.slice(historyRootMark0) }),
  );
  const afterHistoryRootRead = await notifs(port);
  check(
    "history root: reading the discovered thread leaves no DM fallback card behind",
    !isUnread(afterHistoryRootRead, HISTORY_ROOT_ID) &&
      !isUnread(afterHistoryRootRead, `${HISTORY_ROOT_ID}:${HISTORY_ROOT}`),
    JSON.stringify((afterHistoryRootRead.notifications || []).map((n) => [n.id, n.state])),
  );

  // A later read whose thread budget misses that thread (here: its head read
  // fails) must keep the remembered proof, not rebuild the DM card.
  DM[CURSOR_GAP_ID].repliesError = "thread_not_found";
  const unprobed = await notifs(port);
  delete DM[CURSOR_GAP_ID].repliesError;
  check(
    "read elsewhere: a read that cannot reach the thread keeps the remembered proof",
    !isUnread(unprobed, CURSOR_GAP_ID) &&
      unprobed.legacyNotifications.every((n) => n.ref?.conversationId !== CURSOR_GAP_ID),
    JSON.stringify({
      store: (unprobed.notifications || []).filter((n) => n.id.startsWith(`slack:${CURSOR_GAP_ID}`)),
      legacy: unprobed.legacyNotifications.filter((n) => n.ref?.conversationId === CURSOR_GAP_ID),
    }),
  );
  const cursorGapMark0 = mock.calls.length;
  const cursorGapRead = await readVia(
    port,
    CURSOR_GAP_ID,
    CURSOR_GAP_ROOT,
    CURSOR_GAP_REPLY,
  );
  await sleep(150);
  check(
    "read elsewhere: reading that thread here still advances the DM channel cursor",
    cursorGapRead.status === 200 &&
      marksFor(mock.calls.slice(cursorGapMark0), "conversations.mark", CURSOR_GAP_ID)
        .some((call) => call.ts === CURSOR_GAP_REPLY),
    JSON.stringify({ read: cursorGapRead.json, calls: mock.calls.slice(cursorGapMark0) }),
  );
  check(
    "read elsewhere: reading that thread here also advances its thread cursor",
    marksFor(mock.calls.slice(cursorGapMark0), "subscriptions.thread.mark", CURSOR_GAP_ID)
      .some(
        (call) =>
          call.ts === CURSOR_GAP_REPLY &&
          call.read === "true" &&
          call.contentType.startsWith("application/x-www-form-urlencoded"),
      ),
    JSON.stringify(marksFor(mock.calls.slice(cursorGapMark0), "subscriptions.thread.mark", CURSOR_GAP_ID)),
  );
  const afterCursorGapRead = await notifs(port);
  check(
    "read elsewhere: reading that thread here leaves neither thread nor DM card unread",
    !isUnread(afterCursorGapRead, CURSOR_GAP_ID) &&
      !isUnread(afterCursorGapRead, `${CURSOR_GAP_ID}:${CURSOR_GAP_ROOT}`),
    JSON.stringify((afterCursorGapRead.notifications || []).map((n) => [n.id, n.state])),
  );

  const cursorGapUnsafeMark0 = mock.calls.length;
  const cursorGapUnsafeRead = await readVia(
    port,
    CURSOR_GAP_UNSAFE_ID,
    CURSOR_GAP_UNSAFE_ROOT,
    CURSOR_GAP_UNSAFE_REPLY,
  );
  await sleep(150);
  check(
    "cursor gap: a thread read never advances a DM with a genuine top-level unread",
    cursorGapUnsafeRead.status === 200 &&
      marksFor(
        mock.calls.slice(cursorGapUnsafeMark0),
        "conversations.mark",
        CURSOR_GAP_UNSAFE_ID,
      ).length === 0 &&
      isUnread(await notifs(port), CURSOR_GAP_UNSAFE_ID),
    JSON.stringify({
      read: cursorGapUnsafeRead.json,
      calls: mock.calls.slice(cursorGapUnsafeMark0),
    }),
  );

  // (2) UNTRACKED regression guard: a second reconcile must NOT forget the
  // untracked DM card (no proof pushed for it), and its channel cursor untouched.
  const untrackMark0 = mock.calls.length;
  const before2 = await notifs(port);
  check("untracked: the untracked-thread DM card survives a second reconcile as unread (never forgotten)", isUnread(before2, UNTRACK_ID), JSON.stringify((before2.notifications || []).map((n) => [n.id, n.state])));
  check("untracked: reconcile never advances the untracked conversation's channel cursor", marksFor(mock.calls.slice(untrackMark0), "conversations.mark", UNTRACK_ID).length === 0, JSON.stringify(mock.calls.slice(untrackMark0).filter((c) => c.channel === UNTRACK_ID)));

  // (1) READ fires the channel-cursor advance for the tracked thread.
  const mark0 = mock.calls.length;
  const read = await readVia(port, SYNC_ID, SYNC_ROOT, SYNC_REPLY);
  await sleep(150);
  check(
    "read: /read of the tracked thread reply returns upstream success",
    read.status === 200 && read.json?.slack?.ok === true,
    JSON.stringify(read.json),
  );
  check("read: the channel cursor is advanced upstream to the read reply", marksFor(mock.calls.slice(mark0), "conversations.mark", SYNC_ID).some((c) => c.ts === SYNC_REPLY), JSON.stringify(marksFor(mock.calls.slice(mark0), "conversations.mark", SYNC_ID)));
  check(
    "read: the thread cursor is advanced upstream with Slack's exact form contract",
    marksFor(mock.calls.slice(mark0), "subscriptions.thread.mark", SYNC_ID).some(
      (call) =>
        call.ts === SYNC_REPLY &&
        call.read === "true" &&
        call.contentType.startsWith("application/x-www-form-urlencoded"),
    ),
    JSON.stringify(marksFor(mock.calls.slice(mark0), "subscriptions.thread.mark", SYNC_ID)),
  );
  const afterRead = await notifs(port);
  check("read: neither SYNC card is unread any more (both cleared)", !isUnread(afterRead, SYNC_ID) && !isUnread(afterRead, `${SYNC_ID}:${SYNC_ROOT}`), JSON.stringify((afterRead.notifications || []).map((n) => [n.id, n.state])));

  // (3) SAFE: top-level unread -> never channel-marked on a thread read.
  const mark1 = mock.calls.length;
  const unsafeRead = await readVia(port, UNSAFE_ID, UNSAFE_ROOT, UNSAFE_REPLY);
  await sleep(150);
  check("safe: /read for the unsafe conversation returns 200", unsafeRead.status === 200, JSON.stringify(unsafeRead.json));
  check("safe: a conversation with a top-level unread is never channel-marked", marksFor(mock.calls.slice(mark1), "conversations.mark", UNSAFE_ID).length === 0, JSON.stringify(mock.calls.slice(mark1).filter((c) => c.channel === UNSAFE_ID)));
  check("safe: the unsafe conversation keeps its unread card", isUnread(await notifs(port), UNSAFE_ID), "");

  // (4) DISMISS != READ: dismissing the thread card never advances Slack cursors.
  const mark2 = mock.calls.length;
  await P(port, "/api/slack/notifications/dismiss", { id: `${DISMISS_ID}:${DISMISS_ROOT}` });
  await notifs(port);
  await sleep(150);
  check("dismiss: dismissing (not reading) never advances the Slack channel cursor", marksFor(mock.calls.slice(mark2), "conversations.mark", DISMISS_ID).length === 0, JSON.stringify(mock.calls.slice(mark2).filter((c) => c.channel === DISMISS_ID)));
  check("dismiss: dismissing never advances the Slack thread cursor either", marksFor(mock.calls.slice(mark2), "subscriptions.thread.mark", DISMISS_ID).length === 0, JSON.stringify(mock.calls.slice(mark2).filter((c) => c.channel === DISMISS_ID)));

  const directRootRecoveries = (calls) => new Set(
    calls
      .filter(
        (call) =>
          call.method === "conversations.history" &&
          call.oldest == null &&
          DIRECT_ROOT_RECOVERY_IDS.includes(call.channel),
      )
      .map((call) => call.channel),
  );
  const directRootHistory0 = mock.calls.length;
  await sleep(20);
  await legacyNotifs(port);
  const firstDirectRootRecoveries = directRootRecoveries(
    mock.calls.slice(directRootHistory0),
  );
  const directRootHistory1 = mock.calls.length;
  await sleep(20);
  await legacyNotifs(port);
  const secondDirectRootRecoveries = directRootRecoveries(
    mock.calls.slice(directRootHistory1),
  );
  const allDirectRootRecoveries = new Set([
    ...firstDirectRootRecoveries,
    ...secondDirectRootRecoveries,
  ]);
  check(
    "history root recovery stays within five spare history-burst calls per pass",
    firstDirectRootRecoveries.size <= 5 && secondDirectRootRecoveries.size <= 5,
    JSON.stringify({
      first: [...firstDirectRootRecoveries],
      second: [...secondDirectRootRecoveries],
    }),
  );
  check(
    "history root recovery rotates through candidates beyond one pass's budget",
    allDirectRootRecoveries.size === DIRECT_ROOT_RECOVERY_IDS.length,
    JSON.stringify([...allDirectRootRecoveries]),
  );
} finally {
  if (harness) await harness.shutdown();
  await mock.close();
}

finish("probe-slack-upstream-read-sync");
