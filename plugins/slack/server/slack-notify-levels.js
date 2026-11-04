// Per-channel Slack notification levels — the whole policy, pure.
//
// Slack decides whether a channel alerts you from your per-channel prefs, but
// those are only readable via users.prefs.get, which needs the legacy `read`
// scope granular apps cannot request. So the level lives in this app's state
// file instead, and this module is the only place that says what a level MEANS.
//
// Four levels, mirroring Slack's own channel notification prefs:
//   all                 every unread message (the default)
//   mentions-broadcasts @-mentions of you, plus @channel/@here/@everyone
//   mentions            @-mentions of you only
//   muted               nothing
//
// DMs and group DMs always notify on every message, as in Slack, so they carry
// no level at all. `all` is stored as ABSENCE from the level map, so a stored
// entry always means "the user changed this".

import { isSlackIdShape } from "./slack-common.js";

export const SLACK_NOTIFY_DEFAULT_LEVEL = "all";
// Noisiest first. Order is the UI's order too.
export const SLACK_NOTIFY_LEVELS = Object.freeze([
  SLACK_NOTIFY_DEFAULT_LEVEL,
  "mentions-broadcasts",
  "mentions",
  "muted",
]);
const LEVEL_SET = new Set(SLACK_NOTIFY_LEVELS);

export function isSlackNotifyLevel(value) {
  return LEVEL_SET.has(value);
}

/**
 * Before the level split there were two values: "all" and "mentions", where
 * "mentions" surfaced a card for a personal mention OR an @channel/@here. That
 * is byte-exactly `mentions-broadcasts`, so a legacy `mode` maps there — both
 * when migrating the state file and when an older tab POSTs it.
 */
export function slackNotifyLevelFromLegacyMode(mode) {
  if (mode === "mentions") return "mentions-broadcasts";
  if (mode === SLACK_NOTIFY_DEFAULT_LEVEL) return SLACK_NOTIFY_DEFAULT_LEVEL;
  return null;
}

/** The 2-value alias to keep reporting, for a tab running older frontend code. */
export function slackLegacyModeForLevel(level) {
  return level === SLACK_NOTIFY_DEFAULT_LEVEL ? "all" : "mentions";
}

/**
 * Does a channel's unread slice earn a notification card at this level?
 *
 * ONE predicate, two callers: the build gate that turns an unread slice into a
 * card, and the retraction pass that pulls an already-live card when the level
 * changes. Both decide from the level plus the card's own counts — NEVER from a
 * card's absence in a Slack read. That distinction is load-bearing: the store's
 * reconcile() is discover-only by design, so "retract what the read omitted"
 * would let one empty or failed read wipe every live Slack card.
 */
export function slackChannelCardPassesLevel(
  level,
  { unreadCount = 0, mentionCount = 0, broadcastCount = 0 } = {},
) {
  switch (level) {
    case "muted":
      return false;
    case "mentions":
      return mentionCount > 0;
    case "mentions-broadcasts":
      return mentionCount > 0 || broadcastCount > 0;
    default:
      // Unknown levels fail OPEN to the every-message default: a level we can't
      // read must never silence a channel.
      return unreadCount > 0 || mentionCount > 0 || broadcastCount > 0;
  }
}

/**
 * Thread replies follow their channel's level: a demoted channel surfaces a
 * thread only when a reply @-mentions you personally, and a muted channel stays
 * silent. Broadcast opt-in is channel-cards-only — an @channel inside a reply is
 * not counted (Slack's own `thread_broadcast` subtype is a different thing:
 * a reply also posted to the channel, not a channel-wide ping).
 *
 * `followed` is an explicit, app-owned "Follow this thread" subscription (the
 * report-viewer equivalent of Slack's "Get notified about this thread"). It
 * overrides the channel level ENTIRELY — every reply surfaces, even in a
 * mentions-only or MUTED channel — because that is exactly what following a
 * thread means in Slack. Checked first so `muted` never wins over it.
 */
export function slackThreadCardPassesLevel(level, { mentionCount = 0, followed = false } = {}) {
  if (followed) return true;
  if (level === "muted") return false;
  if (!isSlackNotifyLevel(level) || level === SLACK_NOTIFY_DEFAULT_LEVEL) return true;
  return mentionCount > 0;
}

/**
 * Does known Slack thread-subscription state still permit this card?
 *
 * A direct mention is independently notification-worthy when the parent briefly
 * reports `subscribed:false`; unknown subscription state fails open for an
 * already-built card. Builders may require stronger positive evidence before
 * creating a new non-mention card.
 */
export function slackThreadCardPassesSubscription({
  subscribed,
  mentionCount = 0,
  followed = false,
} = {}) {
  return followed || subscribed !== false || Number(mentionCount) > 0;
}

/**
 * Would this already-built notification still be produced at `level`? Used by the
 * retraction pass. DMs and group DMs carry no level and always pass.
 *
 * `followed` (thread cards only) is the live app-owned Follow subscription. The
 * caller resolves it FRESH from the subscription map — never from the card's
 * possibly-stale `raw.followed` — so that unfollowing a thread lets the level
 * gate retract its card again.
 */
export function slackNotificationPassesLevel(notification, level, { followed = false } = {}) {
  if (!notification) return true;
  // A direct-DM cursor-gap card (only cached ones: none is built since
  // 2026-10-30, and revalidation retires them) has direct-message semantics, so
  // never apply a channel/thread policy gate to it for its thread route.
  if (notification.dmThreadCursorFallback === true) return true;
  if (notification.type === "im" || notification.type === "mpim") return true;
  if (followed && notification.type === "thread") return true;
  // A thread card normally exists only while (Slack-subscribed OR followed), but
  // a direct @mention is independently notification-worthy: Slack's subscribed
  // flag can lag the reply that mentioned the viewer. Preserve such a card and
  // let the channel level below decide it. `subscribed` is undefined on cards
  // minted before this field existed and remains fail-open.
  if (
    notification.type === "thread" &&
    !slackThreadCardPassesSubscription({
      subscribed: notification.subscribed,
      mentionCount: notification.mentionCount,
      followed,
    })
  ) {
    return false;
  }
  if (!isSlackNotifyLevel(level) || level === SLACK_NOTIFY_DEFAULT_LEVEL) return true;
  // A card minted before the level split carries no counts, so a mention gate is
  // UNPROVABLE against it: it may well contain the mention the new level wants.
  // Only `muted` — which nothing survives — may retract it. Waiting for the next
  // read to re-decide is the safe error, since resolve() is a one-way door.
  const hasCounts =
    notification.unreadCount != null ||
    notification.mentionCount != null ||
    notification.broadcastCount != null;
  if (!hasCounts) return level !== "muted";
  if (notification.type === "thread") {
    return slackThreadCardPassesLevel(level, {
      mentionCount: notification.mentionCount || 0,
    });
  }
  return slackChannelCardPassesLevel(level, {
    unreadCount: notification.unreadCount || 0,
    mentionCount: notification.mentionCount || 0,
    broadcastCount: notification.broadcastCount || 0,
  });
}

/**
 * Read the persisted level map out of an untrusted state-file payload.
 *
 * v6 stores `channels: { id: { name, level } }`. v5 stored `mentionsOnly:
 * { id: name }`, whose single demoted state is `mentions-broadcasts`, so the
 * migration is lossless. `channels` is a new SIBLING key rather than a richer
 * value under the old one on purpose: the v5 loader keeps string values only, so
 * writing objects there would make an older binary drop every entry without a
 * word — the v2→v3 dismissal data-loss class, repeated.
 *
 * Returns { channels, migrated }; `migrated` asks the caller to rewrite the file.
 */
export function normalizeSlackChannelLevels(payload) {
  const channels = {};
  const legacy =
    payload?.mentionsOnly && typeof payload.mentionsOnly === "object"
      ? payload.mentionsOnly
      : {};
  for (const [id, name] of Object.entries(legacy)) {
    if (!isSlackIdShape(id) || typeof name !== "string") continue;
    channels[id] = { name, level: "mentions-broadcasts" };
  }
  if (payload?.channels && typeof payload.channels === "object") {
    for (const [id, raw] of Object.entries(payload.channels)) {
      if (!isSlackIdShape(id)) continue;
      // Fail open: an unreadable level leaves the channel at the default rather
      // than silencing it.
      if (!isSlackNotifyLevel(raw?.level)) continue;
      if (raw.level === SLACK_NOTIFY_DEFAULT_LEVEL) {
        delete channels[id];
        continue;
      }
      channels[id] = {
        name: typeof raw.name === "string" ? raw.name : "",
        level: raw.level,
      };
    }
  }
  return {
    channels,
    migrated: Number(payload?.version) < 6 && Object.keys(channels).length > 0,
  };
}

/** The legacy `mentionsOnly` map to keep writing beside `channels`. */
export function legacySlackMentionsOnly(channels) {
  return Object.fromEntries(
    Object.entries(channels || {}).map(([id, entry]) => [id, entry?.name || ""]),
  );
}

// Slack message timestamps: "<seconds>.<microseconds>".
const THREAD_TS_RE = /^\d{1,20}\.\d{1,20}$/;

/**
 * A follow's `upstream`: "added" (the follow subscribed the thread in Slack,
 * so unfollow unsubscribes it), "existing" (Slack already had it subscribed:
 * unfollow leaves it) or "failed" (the add errored; a re-follow tries again).
 */
export const SLACK_FOLLOW_UPSTREAM_STATES = new Set(["added", "existing", "failed"]);

/** The `channel:threadTs` key a thread subscription (and the tracked-thread registry) is stored under. */
export function slackThreadSubscriptionKey(channel, threadTs) {
  return `${channel}:${threadTs}`;
}

/**
 * Explicit "Follow this thread" subscriptions, read out of an untrusted state
 * file. Stored as a NEW sibling key `threadSubscriptions: { "<channel>:<ts>":
 * { channel, threadTs, name, upstream? } }` — the same additive, forward/back-compatible
 * shape `channels` used beside the legacy `mentionsOnly`, so an older binary
 * rolled back onto this file simply ignores the key (a follow degrades to
 * "not followed", never to broken state). The `name` is display-only.
 */
export function normalizeSlackThreadSubscriptions(payload) {
  const subscriptions = {};
  const raw = payload?.threadSubscriptions;
  if (raw && typeof raw === "object") {
    for (const [key, entry] of Object.entries(raw)) {
      const channel = typeof entry?.channel === "string" ? entry.channel : "";
      const threadTs = typeof entry?.threadTs === "string" ? entry.threadTs : "";
      if (
        !isSlackIdShape(channel) ||
        !THREAD_TS_RE.test(threadTs) ||
        key !== slackThreadSubscriptionKey(channel, threadTs)
      ) {
        continue;
      }
      subscriptions[key] = {
        channel,
        threadTs,
        name: typeof entry.name === "string" ? entry.name : "",
        // What the follow did in Slack (server.js syncSlackFollowSubscription).
        ...(SLACK_FOLLOW_UPSTREAM_STATES.has(entry.upstream) ? { upstream: entry.upstream } : {}),
      };
    }
  }
  return subscriptions;
}
