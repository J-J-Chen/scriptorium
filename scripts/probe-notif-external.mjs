// Integration probe for the external connectors (Steps 2-5): the cache-read ->
// map -> ingest path end-to-end through the real store, plus connector
// registration. Uses the _test/source-cache seam to seed each source's cache
// (no live tokens). The pure mappers are covered separately by
// probe-notif-sources.mjs.
import {
  bootNotifServer,
  connectNotif,
  sourceCache,
  forceSweep,
  getStats,
  listNotifs,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const isoIn = (mins) => new Date(Date.now() + mins * 60000).toISOString();

const harness = await bootNotifServer();
try {
  // all source connectors registered: agent + wake + slack + linear + gmail +
  // gcal + test (wake registers even with its feature off, its reconcile floor
  // then offering nothing; reviews only with the pr-reviews plugin on, 3.15)
  const stats = await getStats(harness.port);
  check("all connectors registered", stats.connectors === 7, `connectors=${stats.connectors}`);

  // --- Slack: publishing the production cache immediately bumps its passive
  //     connector (never waits for the 60s timer), then maps + ingests with the
  //     correct priorities and boot-backlog rule. D1/C1 are "recent"
  //     (post-boot); OLD1 predates boot and is ingested silently.
  const slack = await connectNotif(harness.port);
  await slack.hello({ subscriptions: [{ widgetId: "slack", criteria: { source: "slack" } }], focused: false });
  const nowSec = (Date.now() / 1000).toFixed(6);
  const slackCache = {
    configured: true,
    notifications: [
      { id: "D1", direct: true, title: "Ada", summary: "ping", latestTs: nowSec },
      { id: "C1", direct: false, mode: "all", title: "#general", latestTs: nowSec },
      { id: "OLD1", direct: true, title: "Old DM", summary: "stale", latestTs: "1700000000.000100" },
    ],
  };
  await sourceCache(harness.port, "slack", slackCache);
  await slack.settle(250, 2500);
  const dm = slack.entities.get("slack:D1");
  const chan = slack.entities.get("slack:C1");
  check(
    "Slack cache publication immediately ingests the DM as action",
    dm && dm.type === "dm" && dm.priority === "action",
  );
  check("slack channel ingested as fyi", chan && chan.priority === "fyi");
  check("recent slack DM (action, away) fired ONE OS notification", harness.osFires().length === 1, `fires=${harness.osFires().length}`);
  const slackOsTarget = decodeURIComponent(
    String(harness.osFires()[0]?.deepLink || "").slice("#open=".length),
  );
  const slackOsRef = slackOsTarget.startsWith("slack:")
    ? JSON.parse(slackOsTarget.slice("slack:".length))
    : null;
  check(
    "Slack OS notification targets the exact internal Messages ref",
    slackOsRef?.conversationId === "D1" && slackOsRef.threadTs === null &&
      slackOsRef.ts === nowSec,
    JSON.stringify(slackOsRef),
  );
  check("fyi channel + OLD backlog DM added NO extra OS fire", harness.osFires().length === 1, `fires=${harness.osFires().length}`);
  check("backlog DM still ingested (present, just silent)", slack.entities.has("slack:OLD1"));

  // re-ingest identical cache -> no churn (idempotent)
  const deltasBefore = slack.messages.filter((m) => m.type === "delta").length;
  await sourceCache(harness.port, "slack", slackCache);
  await sleep(250);
  const deltasAfter = slack.messages.filter((m) => m.type === "delta").length;
  check("identical slack re-poll sent no new deltas", deltasAfter === deltasBefore, `${deltasBefore}->${deltasAfter}`);

  // --- muting a channel RETRACTS its live card -------------------------------
  // Filtering the source only stops future cards. reconcile() is discover-only,
  // the Slack connector has no probe(), and no type rule expires these types, so
  // a card that merely stops being reported would linger `unread` forever — and
  // still toast, because decideAlert returns toast:true for every priority.
  const muteResponse = await fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications/mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "C1", name: "general", level: "muted" }),
  }).then((res) => res.json());
  await slack.settle(250, 2500);
  const mutedChan = slack.entities.get("slack:C1");
  // A WATERMARKED DISMISS, not resolve(). Slack is a snapshot source: it keeps
  // re-reporting the same card with the same ts while the message stays unread,
  // and resolve() only reopens on a strictly ADVANCED ts — so resolving would
  // hide the card past an un-mute and then, once the retention sweep evicted it,
  // let the next reconcile re-create it as new and re-alert. Dismissed entities
  // are eviction-exempt, which is exactly the semantics wanted here.
  check(
    "muting a channel dismisses its live card at its own watermark and broadcasts the delta",
    muteResponse?.ok === true && muteResponse.retracted === 1 &&
      mutedChan?.state === "dismissed" &&
      mutedChan?.dismissWatermarkTs === mutedChan?.ts,
    JSON.stringify({
      response: muteResponse,
      state: mutedChan?.state,
      watermark: mutedChan?.dismissWatermarkTs,
      ts: mutedChan?.ts,
    }),
  );
  check(
    "muting did NOT touch the DM cards, which carry no channel level",
    slack.entities.get("slack:D1")?.state === "unread" &&
      slack.entities.get("slack:OLD1")?.state === "unread",
    JSON.stringify({
      d1: slack.entities.get("slack:D1")?.state,
      old1: slack.entities.get("slack:OLD1")?.state,
    }),
  );
  check("retracting a card fired no OS notification", harness.osFires().length === 1,
    `fires=${harness.osFires().length}`);

  // The counter-invariant, and the more important half: an EMPTY or failed Slack
  // read must resolve nothing. If retraction were proved by a card's absence from
  // the read instead of by the level map, one blip would wipe every live card —
  // and the post-write cache reset makes exactly that read happen.
  await sourceCache(harness.port, "slack", { configured: true, notifications: [] });
  await sleep(250);
  await sourceCache(harness.port, "slack", {
    configured: true,
    notifications: [],
    error: "aborted due to timeout",
  });
  await sleep(250);
  await forceSweep(harness.port);
  await sleep(250);
  check(
    "an empty then failing Slack read resolves NOTHING (reconcile stays discover-only)",
    slack.entities.get("slack:D1")?.state === "unread" &&
      slack.entities.get("slack:OLD1")?.state === "unread",
    JSON.stringify({
      d1: slack.entities.get("slack:D1")?.state,
      old1: slack.entities.get("slack:OLD1")?.state,
    }),
  );

  // Un-mute must not re-buzz for a message the user already dealt with. The
  // snapshot source re-reports the SAME card with the SAME ts, so the retracted
  // card has to stay retracted until something genuinely newer arrives — across
  // an un-mute, an identical re-report, and a retention sweep.
  const firesBeforeUnmute = harness.osFires().length;
  await fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications/mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "C1", name: "general", level: "all" }),
  });
  await sourceCache(harness.port, "slack", slackCache); // byte-identical re-report
  await sleep(250);
  await forceSweep(harness.port);
  await sleep(250);
  await sourceCache(harness.port, "slack", slackCache);
  await sleep(250);
  const afterUnmute = slack.entities.get("slack:C1");
  check(
    "un-muting then re-reporting the identical card does not re-alert",
    harness.osFires().length === firesBeforeUnmute &&
      afterUnmute?.state === "dismissed",
    JSON.stringify({
      fires: `${firesBeforeUnmute}->${harness.osFires().length}`,
      state: afterUnmute?.state,
    }),
  );
  // ...but strictly newer activity in the un-muted channel still surfaces: the
  // watermark hides only what was already seen, and this is the half a bare-id
  // blacklist would get wrong.
  const newerTs = (Date.now() / 1000 + 60).toFixed(6);
  await sourceCache(harness.port, "slack", {
    ...slackCache,
    notifications: slackCache.notifications.map((item) =>
      item.id === "C1" ? { ...item, latestTs: newerTs } : item,
    ),
  });
  await slack.settle(250, 2500);
  const resurfaced = slack.entities.get("slack:C1");
  check(
    "newer activity in the un-muted channel resurfaces the card",
    resurfaced?.state === "unread",
    JSON.stringify({ state: resurfaced?.state, ts: resurfaced?.ts }),
  );

  // --- read/dismiss WATERMARK ledger clears a thread card ---------------------
  // The thread-reply regression (2026-07-28): a thread read is LOCAL-ONLY (Slack
  // has no thread read cursor), so the source re-reports the same thread card on
  // every poll. The read endpoint's dismissUnifiedSlackNotificationThrough can
  // only dismiss an entity that ALREADY exists — if the read raced ahead of the
  // connector creating it, that intent was lost and the card re-ingested `unread`
  // forever. The durable dismissedSlackWatermarks ledger (which the read endpoint
  // and the /dismiss endpoint both write, entity or not — exactly like the legacy
  // widget filter) is now honored by the connector: it RETRACTS live cards the
  // ledger covers and FILTERS the read so a read card is never (re-)born.
  const dismiss = (id) =>
    fetch(`http://127.0.0.1:${harness.port}/api/slack/notifications/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    }).then((r) => r.json());
  // Past (backlog) timestamps -> ingested silently, so no OS-fire bookkeeping.
  const threadTs = "1700000000.500000";
  const threadId = `D9:${threadTs}`;
  const threadCard = {
    id: threadId, // conversationId:threadTs, exactly like slackThreadNotifications
    type: "thread",
    direct: false,
    title: "@Grace · thread",
    summary: "wdym?",
    ref: { conversationId: "D9", threadTs, ts: "1700000000.400000" },
    latestTs: threadTs,
  };
  await sourceCache(harness.port, "slack", { configured: true, notifications: [threadCard] });
  await sleep(250);
  check(
    "thread-reply card ingested (source keeps re-reporting it while unread upstream)",
    slack.entities.get(`slack:${threadId}`)?.state === "unread",
    JSON.stringify({ state: slack.entities.get(`slack:${threadId}`)?.state }),
  );

  // The user reads it -> the durable ledger records the watermark. The unified
  // entity is NOT touched here (mirrors the real read endpoint / dismiss endpoint),
  // so only the connector backstop can clear it on the next re-report.
  await dismiss(threadId);
  await sourceCache(harness.port, "slack", { configured: true, notifications: [threadCard] });
  await sleep(250);
  const clearedThread = slack.entities.get(`slack:${threadId}`);
  check(
    "a read thread card the source keeps re-reporting is retracted in the unified store",
    clearedThread?.state === "dismissed" &&
      clearedThread?.dismissWatermarkTs === clearedThread?.ts,
    JSON.stringify({ state: clearedThread?.state, wm: clearedThread?.dismissWatermarkTs, ts: clearedThread?.ts }),
  );

  // The exact bug: the read landed BEFORE the connector ever created an entity.
  // The ledger has the watermark; a later poll must never (re-)birth the card.
  const raceTs = "1700000000.700000";
  const raceId = `D9:${raceTs}`;
  await dismiss(raceId); // no live card/cache entry -> watermark = now (>> past latestTs)
  await sourceCache(harness.port, "slack", {
    configured: true,
    notifications: [{ ...threadCard, id: raceId, ref: { conversationId: "D9", threadTs: raceTs, ts: raceTs }, latestTs: raceTs }],
  });
  await sleep(250);
  check(
    "a thread read before its entity ever existed is never (re-)born",
    !slack.entities.has(`slack:${raceId}`),
    JSON.stringify({ present: slack.entities.has(`slack:${raceId}`) }),
  );

  // ...but a genuinely newer reply (activity past the watermark) still resurfaces:
  // the ledger hides only already-seen activity, never the whole thread forever.
  const newerReply = (Date.now() / 1000 + 120).toFixed(6);
  await sourceCache(harness.port, "slack", {
    configured: true,
    notifications: [{ ...threadCard, latestTs: newerReply, ref: { conversationId: "D9", threadTs, ts: newerReply } }],
  });
  await slack.settle(250, 2500);
  const resurfacedThread = slack.entities.get(`slack:${threadId}`);
  check(
    "a genuinely newer reply resurfaces the retracted thread card",
    resurfacedThread?.state === "unread",
    JSON.stringify({ state: resurfacedThread?.state, ts: resurfacedThread?.ts }),
  );

  await slack.close();

  // --- GCal: an event inside its lead window becomes an expiring reminder ---
  await sourceCache(harness.port, "gcal", {
    configured: true,
    events: [{ id: "e1", title: "Standup", start: isoIn(2), end: isoIn(30), allDay: false, calendar: "Work" }],
  });
  await sleep(250);
  const gcal = (await listNotifs(harness.port, "source=gcal")).notifications;
  const reminder = gcal.find((n) => n.id === "gcal:e1");
  check("gcal due event ingested as an event-reminder", reminder && reminder.type === "event-reminder" && reminder.priority === "fyi");
  check("gcal reminder carries an expiry", reminder && typeof reminder.expiry === "number");
  await forceSweep(harness.port); // not past end yet -> stays
  const stillThere = (await listNotifs(harness.port, "source=gcal")).notifications.find((n) => n.id === "gcal:e1");
  check("gcal reminder survives a sweep before its end", stillThere && stillThere.state !== "resolved-upstream");

  // --- Linear: url rides through for every type (no dead cards) ---
  await sourceCache(harness.port, "linear", {
    configured: true,
    notifications: [{ id: "L1", type: "", label: "PR review requested", title: "PR #5", url: "https://linear.app/x/pr" }],
  });
  await sleep(250);
  const lin = (await listNotifs(harness.port, "source=linear")).notifications.find((n) => n.id === "linear:L1");
  check("linear PR card ingested with inbox deep link + action priority", lin && lin.deepLink === "#open=linear:L1" && lin.priority === "action");
} finally {
  await harness.shutdown();
}
finish("probe-notif-external");
