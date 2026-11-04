// Unit probe for the per-channel Slack notification-level policy
// (slack-notify-levels.js). Pure functions, so every level and every migration
// path is checkable without a server or a live token.
//
// The load-bearing property this pins: the SAME predicate decides whether a card
// is built and whether an already-live card is retracted, and it decides from the
// level plus the card's own counts — never from a card's absence in a Slack read.
// The store's reconcile() is discover-only by design, so an absence-based
// retraction would let one empty or failed read wipe every live Slack card.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import {
  SLACK_NOTIFY_DEFAULT_LEVEL,
  SLACK_NOTIFY_LEVELS,
  isSlackNotifyLevel,
  legacySlackMentionsOnly,
  normalizeSlackChannelLevels,
  normalizeSlackThreadSubscriptions,
  slackChannelCardPassesLevel,
  slackLegacyModeForLevel,
  slackNotificationPassesLevel,
  slackNotifyLevelFromLegacyMode,
  slackThreadCardPassesLevel,
  slackThreadCardPassesSubscription,
  slackThreadSubscriptionKey,
} from "../server/slack-notify-levels.js";

// --- the level set ---
check(
  "four levels, noisiest first, `all` is the default",
  SLACK_NOTIFY_LEVELS.length === 4 &&
    SLACK_NOTIFY_LEVELS[0] === "all" &&
    SLACK_NOTIFY_LEVELS[3] === "muted" &&
    SLACK_NOTIFY_DEFAULT_LEVEL === "all",
  JSON.stringify(SLACK_NOTIFY_LEVELS),
);
check(
  "level validation rejects everything else",
  SLACK_NOTIFY_LEVELS.every(isSlackNotifyLevel) &&
    !isSlackNotifyLevel("mentions_broadcasts") &&
    !isSlackNotifyLevel("mute") &&
    !isSlackNotifyLevel(undefined) &&
    !isSlackNotifyLevel(null) &&
    !isSlackNotifyLevel(""),
);

// --- channel cards, level by level ---
const unreadOnly = { unreadCount: 4 };
const mentioned = { unreadCount: 4, mentionCount: 1 };
const broadcastOnly = { unreadCount: 4, broadcastCount: 1 };
const quiet = { unreadCount: 0 };

check(
  "all: any unread earns a card; nothing unread does not",
  slackChannelCardPassesLevel("all", unreadOnly) &&
    slackChannelCardPassesLevel("all", mentioned) &&
    slackChannelCardPassesLevel("all", broadcastOnly) &&
    !slackChannelCardPassesLevel("all", quiet),
);
check(
  "mentions-broadcasts: @you OR @channel/@here, never plain unread",
  !slackChannelCardPassesLevel("mentions-broadcasts", unreadOnly) &&
    slackChannelCardPassesLevel("mentions-broadcasts", mentioned) &&
    slackChannelCardPassesLevel("mentions-broadcasts", broadcastOnly),
);
check(
  "mentions: @you only — an @channel/@here is NOT enough",
  !slackChannelCardPassesLevel("mentions", unreadOnly) &&
    slackChannelCardPassesLevel("mentions", mentioned) &&
    !slackChannelCardPassesLevel("mentions", broadcastOnly),
);
check(
  "muted: nothing gets through, not even a direct @-mention",
  !slackChannelCardPassesLevel("muted", unreadOnly) &&
    !slackChannelCardPassesLevel("muted", mentioned) &&
    !slackChannelCardPassesLevel("muted", broadcastOnly),
);
check(
  "an unreadable level fails OPEN to every-message, never to silence",
  slackChannelCardPassesLevel("nonsense", unreadOnly) &&
    slackChannelCardPassesLevel(undefined, unreadOnly) &&
    slackChannelCardPassesLevel(null, mentioned),
);
check(
  "absent counts default to zero rather than throwing",
  !slackChannelCardPassesLevel("all", {}) && !slackChannelCardPassesLevel("all"),
);

// --- thread cards follow their channel ---
check(
  "threads: `all` keeps every subscribed thread reply",
  slackThreadCardPassesLevel("all", { mentionCount: 0 }),
);
check(
  "threads: a demoted channel surfaces a thread only on a personal @-mention",
  !slackThreadCardPassesLevel("mentions", { mentionCount: 0 }) &&
    slackThreadCardPassesLevel("mentions", { mentionCount: 1 }) &&
    !slackThreadCardPassesLevel("mentions-broadcasts", { mentionCount: 0 }) &&
    slackThreadCardPassesLevel("mentions-broadcasts", { mentionCount: 2 }),
);
check(
  "threads: muted is silent even on a personal @-mention",
  !slackThreadCardPassesLevel("muted", { mentionCount: 3 }),
);
check(
  "threads: an unreadable level fails open",
  slackThreadCardPassesLevel("nonsense", { mentionCount: 0 }),
);

// --- a FOLLOWED thread overrides the channel level entirely ---
check(
  "follow: a followed thread surfaces every reply regardless of the channel level",
  slackThreadCardPassesLevel("mentions", { mentionCount: 0, followed: true }) &&
    slackThreadCardPassesLevel("mentions-broadcasts", { mentionCount: 0, followed: true }) &&
    slackThreadCardPassesLevel("all", { mentionCount: 0, followed: true }),
);
check(
  "follow: a followed thread beats even a MUTED channel (Slack's own behaviour)",
  slackThreadCardPassesLevel("muted", { mentionCount: 0, followed: true }),
);
check(
  "follow: without the flag, the level still decides (no accidental override)",
  !slackThreadCardPassesLevel("muted", { mentionCount: 0 }) &&
    !slackThreadCardPassesLevel("mentions", { mentionCount: 0 }),
);
check(
  "follow: retraction keeps a followed thread card alive under any level",
  slackNotificationPassesLevel({ type: "thread", mentionCount: 0 }, "muted", { followed: true }) &&
    slackNotificationPassesLevel({ type: "thread", mentionCount: 0 }, "mentions", { followed: true }) &&
    // ...and once unfollowed (followed:false), the level gate applies again.
    !slackNotificationPassesLevel({ type: "thread", mentionCount: 0 }, "muted", { followed: false }),
);
check(
  "follow: the override is thread-only — a channel card is unaffected by `followed`",
  !slackNotificationPassesLevel(
    { type: "channel", unreadCount: 7, mentionCount: 0 },
    "muted",
    { followed: true },
  ),
);
// A thread card normally exists only while (Slack-subscribed OR followed).
// Retraction must mirror that, except for an unread direct mention: the mention
// is independently notification-worthy when Slack's subscription bit lags.
check(
  "follow: an unfollowed, not-Slack-subscribed thread is RETRACTED even at `all`",
  !slackNotificationPassesLevel(
    { type: "thread", subscribed: false, mentionCount: 0 },
    "all",
    { followed: false },
  ),
);
check(
  "mention: a direct thread mention survives a stale false subscribed flag",
  slackNotificationPassesLevel(
    { type: "thread", subscribed: false, mentionCount: 1 },
    "all",
    { followed: false },
  ) &&
    slackNotificationPassesLevel(
      { type: "thread", subscribed: false, mentionCount: 1 },
      "mentions",
      { followed: false },
    ) &&
    !slackNotificationPassesLevel(
      { type: "thread", subscribed: false, mentionCount: 1 },
      "muted",
      { followed: false },
    ),
);
check(
  "thread subscription: cached mention evidence is the only false-subscription exception",
  slackThreadCardPassesSubscription({ subscribed: false, mentionCount: 1 }) &&
    !slackThreadCardPassesSubscription({ subscribed: false, mentionCount: 0 }) &&
    slackThreadCardPassesSubscription({ subscribed: false, followed: true }) &&
    slackThreadCardPassesSubscription({ subscribed: true, mentionCount: 0 }) &&
    slackThreadCardPassesSubscription({ subscribed: undefined, mentionCount: 0 }),
);
check(
  "follow: while still followed, a not-subscribed thread survives any level",
  slackNotificationPassesLevel(
    { type: "thread", subscribed: false, mentionCount: 0 },
    "all",
    { followed: true },
  ) &&
    slackNotificationPassesLevel(
      { type: "thread", subscribed: false, mentionCount: 0 },
      "muted",
      { followed: true },
    ),
);
check(
  "follow: a genuinely Slack-subscribed thread is unaffected by the subscribed gate",
  slackNotificationPassesLevel(
    { type: "thread", subscribed: true, mentionCount: 0 },
    "all",
    { followed: false },
  ) &&
    // demoted channel still needs a mention, exactly as before the feature
    !slackNotificationPassesLevel(
      { type: "thread", subscribed: true, mentionCount: 0 },
      "mentions",
      { followed: false },
    ),
);
check(
  "follow: a pre-feature thread card (no `subscribed` field) is never retracted on that basis",
  slackNotificationPassesLevel({ type: "thread", mentionCount: 0 }, "all", { followed: false }),
);

// --- retraction predicate over built cards ---
const channelCard = { type: "channel", unreadCount: 7, mentionCount: 0, broadcastCount: 0 };
const mentionCard = { type: "channel", unreadCount: 7, mentionCount: 1, broadcastCount: 0 };
const threadCard = { type: "thread", mentionCount: 0 };
const dmCard = { type: "im", unreadCount: 1 };
const groupDmCard = { type: "mpim", unreadCount: 1 };

check(
  "retraction agrees with the build gate for channel cards",
  slackNotificationPassesLevel(channelCard, "all") &&
    !slackNotificationPassesLevel(channelCard, "mentions-broadcasts") &&
    !slackNotificationPassesLevel(channelCard, "muted") &&
    slackNotificationPassesLevel(mentionCard, "mentions") &&
    !slackNotificationPassesLevel(mentionCard, "muted"),
);
check(
  "retraction agrees with the build gate for thread cards",
  slackNotificationPassesLevel(threadCard, "all") &&
    !slackNotificationPassesLevel(threadCard, "mentions") &&
    !slackNotificationPassesLevel(threadCard, "muted"),
);
check(
  "DMs and group DMs carry no level and are never retracted",
  slackNotificationPassesLevel(dmCard, "muted") &&
    slackNotificationPassesLevel(groupDmCard, "muted"),
);
check(
  "a direct-DM thread routing fallback keeps direct-message policy semantics",
  slackNotificationPassesLevel(
    { type: "thread", dmThreadCursorFallback: true, subscribed: false },
    "muted",
  ),
);
check(
  "a missing card is treated as passing (never retract on absence of data)",
  slackNotificationPassesLevel(null, "muted") &&
    slackNotificationPassesLevel(undefined, "muted"),
);
// A card minted before the level split carries no counts, so a mention gate
// cannot be PROVED against it — it may hold the very mention the level wants.
// Only `muted`, which nothing survives, may retract such a card; the next read
// re-decides. resolve() is one-way, so this is the safe direction to err.
check(
  "a card with no counts at all is retracted only by `muted`",
  slackNotificationPassesLevel({ type: "channel" }, "all") &&
    slackNotificationPassesLevel({ type: "channel" }, "mentions") &&
    slackNotificationPassesLevel({ type: "channel" }, "mentions-broadcasts") &&
    slackNotificationPassesLevel({ type: "thread" }, "mentions") &&
    !slackNotificationPassesLevel({ type: "channel" }, "muted") &&
    !slackNotificationPassesLevel({ type: "thread" }, "muted"),
);
check(
  "a zero count is real evidence, unlike a missing one",
  !slackNotificationPassesLevel({ type: "channel", mentionCount: 0 }, "mentions") &&
    !slackNotificationPassesLevel({ type: "thread", mentionCount: 0 }, "mentions"),
);

// --- legacy 2-value mode ---
check(
  "legacy mode 'mentions' means mention-OR-@channel, i.e. mentions-broadcasts",
  slackNotifyLevelFromLegacyMode("mentions") === "mentions-broadcasts" &&
    slackNotifyLevelFromLegacyMode("all") === "all" &&
    slackNotifyLevelFromLegacyMode("muted") === null &&
    slackNotifyLevelFromLegacyMode(undefined) === null,
);
check(
  "the reported legacy alias collapses every demoted level to 'mentions'",
  slackLegacyModeForLevel("all") === "all" &&
    slackLegacyModeForLevel("mentions") === "mentions" &&
    slackLegacyModeForLevel("mentions-broadcasts") === "mentions" &&
    slackLegacyModeForLevel("muted") === "mentions",
);

// --- persisted-state normalization / migration ---
const fromV5 = normalizeSlackChannelLevels({
  version: 5,
  mentionsOnly: { C0123ABC: "general", C0123DEF: "" },
});
check(
  "v5 mentionsOnly migrates losslessly to mentions-broadcasts and asks for a rewrite",
  fromV5.migrated === true &&
    fromV5.channels.C0123ABC?.level === "mentions-broadcasts" &&
    fromV5.channels.C0123ABC?.name === "general" &&
    fromV5.channels.C0123DEF?.level === "mentions-broadcasts",
  JSON.stringify(fromV5),
);
check(
  "an empty v5 file needs no rewrite",
  normalizeSlackChannelLevels({ version: 5, mentionsOnly: {} }).migrated === false &&
    normalizeSlackChannelLevels({}).migrated === false &&
    normalizeSlackChannelLevels(null).migrated === false,
);
const v6 = normalizeSlackChannelLevels({
  version: 6,
  // The legacy alias is still written beside `channels`; `channels` must win, or
  // a rolled-forward file would silently un-mute everything to mentions-only.
  mentionsOnly: { C0123ABC: "general", C0123DEF: "firehose" },
  channels: {
    C0123ABC: { name: "general", level: "muted" },
    C0123DEF: { name: "firehose", level: "mentions" },
  },
});
check(
  "v6 channels win over the legacy alias and need no rewrite",
  v6.migrated === false &&
    v6.channels.C0123ABC?.level === "muted" &&
    v6.channels.C0123DEF?.level === "mentions",
  JSON.stringify(v6),
);
check(
  "an explicit `all` is stored as absence, so 'present' means 'user changed it'",
  normalizeSlackChannelLevels({
    version: 6,
    mentionsOnly: { C0123ABC: "general" },
    channels: { C0123ABC: { name: "general", level: "all" } },
  }).channels.C0123ABC === undefined,
);
check(
  "unreadable entries are dropped (fail open), not coerced into a demotion",
  Object.keys(
    normalizeSlackChannelLevels({
      version: 6,
      channels: {
        C0123ABC: { name: "x", level: "mute" },
        C0123DEF: { name: "x" },
        C0123GHI: null,
        "not a slack id": { name: "x", level: "muted" },
        "c0123lower": { name: "x", level: "muted" },
      },
    }).channels,
  ).length === 0,
);
check(
  "a non-string name degrades to empty rather than dropping the level",
  normalizeSlackChannelLevels({
    version: 6,
    channels: { C0123ABC: { name: 42, level: "muted" } },
  }).channels.C0123ABC?.name === "",
);
check(
  "the legacy alias written back carries names only, never objects",
  JSON.stringify(legacySlackMentionsOnly(v6.channels)) ===
    JSON.stringify({ C0123ABC: "general", C0123DEF: "firehose" }),
  JSON.stringify(legacySlackMentionsOnly(v6.channels)),
);
check(
  "a v5 file whose demotions round-trip through v6 keeps its meaning",
  normalizeSlackChannelLevels({
    version: 6,
    mentionsOnly: legacySlackMentionsOnly(fromV5.channels),
    channels: fromV5.channels,
  }).channels.C0123ABC?.level === "mentions-broadcasts",
);

// --- followed-thread subscription normalization ---
check(
  "the subscription key is `<channel>:<threadTs>`",
  slackThreadSubscriptionKey("C0123ABC", "1699999999.001200") === "C0123ABC:1699999999.001200",
);
const subs = normalizeSlackThreadSubscriptions({
  threadSubscriptions: {
    "C0123ABC:1699999999.001200": {
      channel: "C0123ABC",
      threadTs: "1699999999.001200",
      name: "#general · thread",
    },
    // dropped: key does not match its channel:threadTs
    "C0123ABC:9.9": { channel: "C0123ABC", threadTs: "1699999999.001200", name: "x" },
    // dropped: bad conversation id
    "not-an-id:1.2": { channel: "not-an-id", threadTs: "1.2", name: "x" },
    // dropped: non-slack thread ts
    "C0123DEF:notats": { channel: "C0123DEF", threadTs: "notats", name: "x" },
    // dropped: null entry
    "C0123GHI:1.2": null,
  },
});
check(
  "normalizeSlackThreadSubscriptions keeps only well-formed entries",
  Object.keys(subs).length === 1 &&
    subs["C0123ABC:1699999999.001200"]?.channel === "C0123ABC" &&
    subs["C0123ABC:1699999999.001200"]?.threadTs === "1699999999.001200" &&
    subs["C0123ABC:1699999999.001200"]?.name === "#general · thread",
  JSON.stringify(subs),
);
check(
  "a non-string name degrades to empty rather than dropping the subscription",
  normalizeSlackThreadSubscriptions({
    threadSubscriptions: {
      "C0123ABC:1.2": { channel: "C0123ABC", threadTs: "1.2", name: 42 },
    },
  })["C0123ABC:1.2"]?.name === "",
);
{
  const recorded = normalizeSlackThreadSubscriptions({
    threadSubscriptions: {
      "C0123ABC:1.1": { channel: "C0123ABC", threadTs: "1.1", upstream: "added" },
      "C0123ABC:1.2": { channel: "C0123ABC", threadTs: "1.2", upstream: "existing" },
      "C0123ABC:1.3": { channel: "C0123ABC", threadTs: "1.3", upstream: "failed" },
      "C0123ABC:1.4": { channel: "C0123ABC", threadTs: "1.4", upstream: "subscribed" },
      "C0123ABC:1.5": { channel: "C0123ABC", threadTs: "1.5" },
    },
  });
  check(
    "a follow's Slack record (upstream) survives a load; an unknown value is dropped, never the follow",
    recorded["C0123ABC:1.1"]?.upstream === "added" &&
      recorded["C0123ABC:1.2"]?.upstream === "existing" &&
      recorded["C0123ABC:1.3"]?.upstream === "failed" &&
      recorded["C0123ABC:1.4"] != null &&
      !("upstream" in recorded["C0123ABC:1.4"]) &&
      recorded["C0123ABC:1.5"] != null &&
      !("upstream" in recorded["C0123ABC:1.5"]),
    JSON.stringify(recorded),
  );
}
check(
  "a missing/blank threadSubscriptions key yields an empty map, never a throw",
  Object.keys(normalizeSlackThreadSubscriptions({}) || {}).length === 0 &&
    Object.keys(normalizeSlackThreadSubscriptions(null) || {}).length === 0 &&
    Object.keys(normalizeSlackThreadSubscriptions({ threadSubscriptions: "nope" }) || {}).length === 0,
);

finish("probe-slack-notify-levels");
