// Slack notification card builders + pure helpers.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).
//
// The two card builders (buildSlackConversationCard / buildSlackThreadCard)
// take every free variable through a single injected `ctx` (data + the reader's
// state object + side-effecting callbacks), so a builder is decoupled from
// module scope. The pure url/shape/timestamp helpers and the fair
// thread-candidate selection live with them; createSlackNotificationReader
// (below) builds over these.

import {
  compareSlackTimestamps,
  isSlackIdShape,
  isSlackTimestamp,
  slackProfileLabel,
  slackTimestampToIso,
} from "./slack-common.js";
import {
  slackDisplayText,
  slackMpimTitle,
  slackReferencesBroadcast,
} from "./slack-display.js";
import {
  SLACK_NOTIFY_DEFAULT_LEVEL,
  slackChannelCardPassesLevel,
  slackLegacyModeForLevel,
  slackThreadCardPassesLevel,
  slackThreadCardPassesSubscription,
} from "./slack-notify-levels.js";
import { summarizeLinearText } from "../../../shared/linear-inbox-model.js";
import { createLogger, mapLimit } from "../../../plugin-sdk.js";


// ---------------------------------------------------------------------------

// Pure helpers

// ---------------------------------------------------------------------------

const SLACK_NOISE_SUBTYPES = new Set([
  "channel_join",
  "channel_leave",
  "channel_topic",
  "channel_purpose",
  "channel_name",
  "channel_archive",
  "channel_unarchive",
  "group_join",
  "group_leave",
  "group_topic",
  "group_purpose",
  "group_name",
  "channel_convert_to_private",
  "channel_convert_to_public",
  "channel_posting_permissions",
  "group_archive",
  "group_unarchive",
]);

// Socket wrapper/mutation events describe a change to an existing message, not
// a newly posted unread message. Keep this separate from the structural channel
// noise above because Wake observes these wrappers before notification delivery
// filters them out.
const SLACK_REALTIME_IGNORED_SUBTYPES = new Set([
  "message_changed",
  "message_deleted",
  "message_replied",
]);

function latestSlackMessageTs(...values) {
  let latest = null;
  for (const value of values.flat()) {
    if (!isSlackTimestamp(value)) continue;
    if (!latest || compareSlackTimestamps(value, latest) > 0) latest = value;
  }
  return latest;
}

function slackConversationUrl(teamId, teamUrl, id) {
  if (teamId) return `https://app.slack.com/client/${teamId}/${id}`;
  if (teamUrl) return `${teamUrl.replace(/\/?$/, "/")}archives/${id}`;
  return null;
}

// A `slack://` deep link that hands off to the desktop app — to a specific
// conversation when an id is given, otherwise just to the workspace. Returns
// null for a conversation we can't address (no team), so the caller falls back
// to the web URL.
function slackAppUrl(teamId, id) {
  if (id) return teamId ? `slack://channel?team=${teamId}&id=${id}` : null;
  return teamId ? `slack://open?team=${teamId}` : "slack://open";
}

function slackThreadUrl(teamUrl, channel, threadTs, focusTs = threadTs) {
  if (!teamUrl) return null;
  const base = teamUrl.replace(/\/?$/, "/");
  return `${base}archives/${channel}/p${focusTs.replace(".", "")}?thread_ts=${threadTs}&cid=${channel}`;
}

function slackReadFailure(stage, error) {
  const code =
    (typeof error === "string" && error) ||
    error?.error ||
    error?.slackError ||
    error?.code ||
    error?.message ||
    "request_failed";
  const retryAfterMs = Number(error?.retryAfterMs);
  const method =
    (typeof error?.slackMethod === "string" && error.slackMethod) ||
    (typeof error?.method === "string" && error.method) ||
    null;
  const cooldownKey =
    (typeof error?.slackCooldownKey === "string" && error.slackCooldownKey) ||
    (typeof error?.cooldownKey === "string" && error.cooldownKey) ||
    null;
  return {
    stage,
    code: String(code).slice(0, 160),
    // A local pacer deadline is retryable pressure, not an upstream Slack 429.
    // Preserve that distinction through the read metadata so the recovery
    // scheduler does not manufacture a shared method cooldown from it.
    ...(error?.paced === true ? { paced: true } : {}),
    recoverable: ![
      "account_inactive",
      "invalid_auth",
      "missing_scope",
      "no_permission",
      "not_allowed_token_type",
      "not_authed",
      "token_expired",
      "token_revoked",
    ].includes(String(code)),
    ...(Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs } : {}),
    ...(method ? { method } : {}),
    ...(cooldownKey ? { cooldownKey } : {}),
  };
}


// Slack adds subtypes to genuine posted messages (file_share, bot_message,
// workflow/app messages, and future variants). Notification delivery therefore
// fails open for unknown subtypes and rejects only known structural/mutation
// records. Bot/app messages may not carry `user`, so that is not a visibility
// requirement either.
function slackMessageIsNotificationActivity(message) {
  const subtype = typeof message?.subtype === "string" ? message.subtype : "";
  return (
    message?.hidden !== true &&
    !SLACK_NOISE_SUBTYPES.has(subtype) &&
    !SLACK_REALTIME_IGNORED_SUBTYPES.has(subtype)
  );
}

// conversations.history includes ordinary thread replies even though those
// replies are not separate conversation-level notifications in Slack. They
// belong to the thread aggregate instead. A broadcast reply is the exception:
// Slack also publishes it into the conversation, so it remains eligible for
// the parent conversation card.
function slackMessageIsConversationVisible(message) {
  const threadTs = typeof message?.thread_ts === "string" ? message.thread_ts : "";
  const ts = typeof message?.ts === "string" ? message.ts : "";
  return !threadTs || threadTs === ts || message?.subtype === "thread_broadcast";
}

function slackSocketCardIsCurrent(card, eventTs) {
  return Boolean(
    card?.id &&
      isSlackTimestamp(card.latestTs) &&
      compareSlackTimestamps(card.latestTs, eventTs) >= 0,
  );
}

function slackSocketConversationType(event, existing) {
  const channelType = typeof event?.channel_type === "string" ? event.channel_type : "";
  if (["im", "mpim", "channel", "group"].includes(channelType)) return channelType;
  return ["im", "mpim", "channel", "group"].includes(existing?.type)
    ? existing.type
    : null;
}

function slackSocketSummary(event, { userNames } = {}) {
  const text = summarizeLinearText(slackDisplayText(event, { userNames }));
  return text || "New Slack message";
}

function slackSocketConversationTitle(type, event, existing, conversationName, dmPeerName = "") {
  if (type === "im") {
    // Resolve the DM peer's name from the shared profile cache up front so a
    // known contact's card is born as "@name" instead of flashing the generic
    // "Direct message" placeholder and switching once a later REST/enrichment
    // read lands. `dmPeerName` uses the canonical slackProfileLabel order,
    // matching the REST path (slackResolveUserName) so the title never
    // re-switches. A truly unknown peer (never learned, not even stale) or a
    // self-sent DM keeps the prior title or the placeholder.
    if (dmPeerName) return `@${dmPeerName}`;
    return existing?.title || "Direct message";
  }
  // A provisional card can already carry the raw channel id. Prefer newly
  // learned names, including renames, over that earlier display snapshot.
  const name = conversationName || event?.channel_name || existing?.name || "";
  if (type === "mpim") {
    return name ? slackMpimTitle(name) : existing?.title || "Group message";
  }
  return name ? `#${name.replace(/^#/, "")}` : existing?.title || event.channel;
}

function slackSocketThreadReplyCount(card) {
  const explicit = Number(card?.replyCount);
  if (Number.isFinite(explicit) && explicit >= 0) return explicit;
  const match = String(card?.actor || "").match(/(?:^| · )(\d+) new repl(?:y|ies)(?: · |$)/);
  return match ? Number(match[1]) : 0;
}

function buildSlackSocketConversationCard(event, ctx) {
  const {
    broadcast,
    channel,
    conversationName,
    dmPeerName,
    eventTs,
    existingConversation,
    isChannel,
    level,
    personalMention,
    teamId,
    teamUrl,
    type,
    viewerId,
  } = ctx;
  if (slackSocketCardIsCurrent(existingConversation, eventTs)) return null;
  // A channel the viewer never joined only earns a fast-lane card when it pings
  // them directly (@you or @channel/@here). Everything else is noise the periodic
  // member-only scan would never surface. `nonMemberChannel` is supplied by the
  // caller (it needs identity-scoped membership state); the pure builder just
  // honors it. DMs (isChannel=false) are never gated.
  if (isChannel && ctx.nonMemberChannel === true && !personalMention && !broadcast) {
    return null;
  }
  const unreadCount = Math.max(0, Number(existingConversation?.unreadCount) || 0) + 1;
  const mentionCount =
    Math.max(0, Number(existingConversation?.mentionCount) || 0) +
    (personalMention ? 1 : 0);
  const broadcastCount =
    Math.max(0, Number(existingConversation?.broadcastCount) || 0) +
    (broadcast ? 1 : 0);
  if (
    isChannel &&
    !slackChannelCardPassesLevel(level, {
      unreadCount,
      mentionCount,
      broadcastCount,
    })
  ) {
    return null;
  }
  const direct = type === "im" || type === "mpim" || personalMention;
  const label = type === "im"
    ? "Direct message"
    : type === "mpim"
      ? "Group message"
      : personalMention
        ? "Mention"
        : broadcast
          ? "Channel-wide mention"
          : "Channel message";
  const metaBits = [];
  if (mentionCount > 0) {
    metaBits.push(`${mentionCount} mention${mentionCount === 1 ? "" : "s"}`);
  } else if (broadcastCount > 0) {
    metaBits.push(
      `${broadcastCount} channel-wide mention${broadcastCount === 1 ? "" : "s"}`,
    );
  }
  metaBits.push(`${unreadCount} unread`);
  return {
    id: channel,
    type,
    teamId,
    viewerId,
    ref: { conversationId: channel, threadTs: null, ts: eventTs },
    label,
    direct,
    level: isChannel ? level : undefined,
    mode: isChannel ? slackLegacyModeForLevel(level) : undefined,
    name: isChannel ? conversationName || existingConversation?.name || "" : undefined,
    unreadCount,
    mentionCount,
    broadcastCount,
    actor: metaBits.join(" · "),
    title: slackSocketConversationTitle(
      type,
      event,
      existingConversation,
      conversationName,
      dmPeerName,
    ),
    summary: slackSocketSummary(event, ctx),
    url: slackConversationUrl(teamId, teamUrl, channel),
    appUrl: slackAppUrl(teamId, channel),
    latestTs: eventTs,
    createdAt: slackTimestampToIso(eventTs),
    socketProvisional: true,
  };
}

function buildSlackSocketThreadCard(event, ctx) {
  const {
    channel,
    conversationName,
    dmPeerName,
    eventTs,
    existingById,
    existingConversation,
    level,
    personalMention,
    teamId,
    teamUrl,
    threadTs,
    type,
    viewerId,
  } = ctx;
  const id = `${channel}:${threadTs}`;
  const existingThread = existingById.get(id) || null;
  if (slackSocketCardIsCurrent(existingThread, eventTs)) return null;
  const followed = ctx.threadFollowed === true;
  const subscribed =
    existingThread?.subscribed === true || ctx.threadSubscribed === true;
  const mentionCount =
    Math.max(0, Number(existingThread?.mentionCount) || 0) +
    (personalMention ? 1 : 0);
  if (
    !(followed || subscribed || personalMention) ||
    !slackThreadCardPassesSubscription({ subscribed, mentionCount, followed }) ||
    !slackThreadCardPassesLevel(level, { mentionCount, followed })
  ) {
    return null;
  }
  const replyCount = slackSocketThreadReplyCount(existingThread) + 1;
  const where = slackSocketConversationTitle(
    type,
    event,
    existingConversation,
    conversationName,
    dmPeerName,
  );
  return {
    id,
    type: "thread",
    teamId,
    viewerId,
    mentionCount,
    latestMentionTs: personalMention
      ? eventTs
      : existingThread?.latestMentionTs || null,
    subscribed,
    followed,
    replyCount,
    ref: {
      conversationId: channel,
      threadTs,
      ts: isSlackTimestamp(existingThread?.ref?.ts)
        ? existingThread.ref.ts
        : eventTs,
    },
    label: mentionCount > 0 ? "Mention in thread" : "Thread replies",
    direct: mentionCount > 0,
    actor: [
      ...(mentionCount > 0
        ? [`${mentionCount} mention${mentionCount === 1 ? "" : "s"}`]
        : []),
      `${replyCount} new repl${replyCount === 1 ? "y" : "ies"}`,
    ].join(" · "),
    title: type !== "im" && conversationName
      ? `${where} · thread`
      : existingThread?.title || `${where} · thread`,
    summary: slackSocketSummary(event, ctx),
    url: slackThreadUrl(teamUrl, channel, threadTs, eventTs),
    appUrl: `slack://channel?team=${teamId}&id=${channel}&message=${eventTs}&thread_ts=${threadTs}`,
    latestTs: eventTs,
    createdAt: slackTimestampToIso(eventTs),
    socketProvisional: true,
  };
}

/** Build cards a viewer-authorized Socket message can decide without REST. */
export function buildSlackSocketEventCards(event, ctx = {}) {
  const viewerId = typeof ctx.viewerId === "string" ? ctx.viewerId : "";
  const teamId = typeof ctx.teamId === "string" ? ctx.teamId : "";
  const channel = typeof event?.channel === "string" ? event.channel : "";
  const eventTs = typeof event?.ts === "string" ? event.ts : "";
  if (
    event?.type !== "message" ||
    !viewerId ||
    !teamId ||
    !isSlackIdShape(channel) ||
    !isSlackTimestamp(eventTs) ||
    event.user === viewerId ||
    !slackMessageIsNotificationActivity(event)
  ) {
    return [];
  }

  const existingById = ctx.existingById instanceof Map ? ctx.existingById : new Map();
  const existingConversation = existingById.get(channel) || null;
  const type = slackSocketConversationType(event, existingConversation);
  if (!type) return [];
  const threadTs =
    isSlackTimestamp(event.thread_ts) && event.thread_ts !== eventTs
      ? event.thread_ts
      : null;
  const socketContext = {
    ...ctx,
    channel,
    eventTs,
    existingById,
    existingConversation,
    type,
    viewerId,
    teamId,
    teamUrl: typeof ctx.teamUrl === "string" ? ctx.teamUrl : null,
    conversationName:
      (typeof ctx.conversationName === "string" ? ctx.conversationName : "") ||
      (typeof event.channel_name === "string" ? event.channel_name : "") ||
      existingConversation?.name || "",
    personalMention: ctx.referencedUserIds?.includes(viewerId) === true,
    broadcast: ctx.referencesBroadcast === true,
    isChannel: type === "channel" || type === "group",
    level:
      type === "channel" || type === "group"
        ? ctx.channelLevel || SLACK_NOTIFY_DEFAULT_LEVEL
        : SLACK_NOTIFY_DEFAULT_LEVEL,
    threadTs,
  };
  if (threadTs) {
    const threadCard = buildSlackSocketThreadCard(event, socketContext);
    if (threadCard) return [threadCard];
    // A broadcast reply also exists in the channel timeline. Prefer the thread
    // owner when eligible so one Socket frame cannot birth two alerts. At the
    // default `all` level an unknown Slack subscription is ambiguous: REST may
    // discover that the thread owns this activity, so keep that case gated
    // instead of first alerting a provisional parent and then a new thread id.
    if (event.subtype !== "thread_broadcast") return [];
    if (socketContext.level === SLACK_NOTIFY_DEFAULT_LEVEL) return [];
  }
  const conversationCard = buildSlackSocketConversationCard(event, socketContext);
  return conversationCard ? [conversationCard] : [];
}

function slackNotificationTargetKey(conversationId, threadTs = null) {
  return `${conversationId}:${threadTs || "conversation"}`;
}

function normalizeSlackNotificationTargets(targets) {
  if (!Array.isArray(targets)) return null;
  const normalized = new Map();
  for (const target of targets.slice(0, 32)) {
    const conversationId = typeof target?.conversationId === "string"
      ? target.conversationId
      : "";
    const threadTs = isSlackTimestamp(target?.threadTs) ? target.threadTs : null;
    if (!isSlackIdShape(conversationId)) continue;
    const key = slackNotificationTargetKey(conversationId, threadTs);
    const previous = normalized.get(key);
    normalized.set(key, {
      conversationId,
      threadTs,
      includeConversation:
        Boolean(target?.includeConversation) || Boolean(previous?.includeConversation),
      activityTs: latestSlackMessageTs(previous?.activityTs, target?.activityTs),
      conversationActivityTs: latestSlackMessageTs(
        previous?.conversationActivityTs,
        isSlackTimestamp(target?.conversationActivityTs)
          ? target.conversationActivityTs
          : target?.includeConversation
            ? target?.activityTs
            : null,
      ),
      mentionActivityTs: latestSlackMessageTs(
        previous?.mentionActivityTs,
        target?.mentionActivityTs,
      ),
    });
  }
  return [...normalized.values()];
}

// ---------------------------------------------------------------------------

// Fair, bounded thread-candidate selection + scan ordering

// ---------------------------------------------------------------------------

function selectSlackThreadCandidates(limit, excludeKeys = new Set(), deps) {
  const {
    slackNotif,
    // The rotation state this caller advances. Notification sweeps use
    // slackNotif.offsets; the Messages recent-threads index passes its OWN
    // object, so loading that page never resets or jumps a sweep's rotation.
    offsets = slackNotif.offsets,
    isSlackThreadFollowed,
    compareSlackTrackedThreads,
    slackTrackedThreadPriority,
    SLACK_THREAD_PROBE_CAP,
  } = deps;
  const keyOf = (thread) => `${thread.channel}:${thread.threadTs}`;
  const groupsByChannel = new Map();
  for (const thread of Object.values(slackNotif.durable.threads)) {
    if (!thread?.channel || !thread?.threadTs) continue;
    if (excludeKeys.has(keyOf(thread))) continue;
    const group = groupsByChannel.get(thread.channel) || [];
    group.push(thread);
    groupsByChannel.set(thread.channel, group);
  }
  const groups = [...groupsByChannel.entries()].map(([channel, entries]) => {
    entries.sort(compareSlackTrackedThreads);
    const followed = entries.filter((entry) =>
      isSlackThreadFollowed(entry.channel, entry.threadTs)
    );
    const unfollowed = entries.filter(
      (entry) => !isSlackThreadFollowed(entry.channel, entry.threadTs),
    );
    return {
      channel,
      best: entries[0],
      followed,
      preferred: unfollowed.filter((entry) => slackTrackedThreadPriority(entry) <= 2),
      weak: unfollowed.filter((entry) => slackTrackedThreadPriority(entry) > 2),
    };
  });
  groups.sort((left, right) => {
    const byBest = compareSlackTrackedThreads(left.best, right.best);
    return byBest || left.channel.localeCompare(right.channel);
  });

  // Both consumers share one fair, bounded selection. Notification refreshes
  // may turn their selection into replies calls; the Messages index returns the
  // selected persisted metadata directly and makes no Slack call. Three tiers,
  // none of which ever grows the bound:
  //   1. followed threads (the app's own follow) claim first. While any
  //      subscribed/participant (priority <= 2) unfollowed root waits they take
  //      max(ceil(strong/2), strong - waiting) slots, where strong = cap minus
  //      the weak reserve; with none waiting they take every strong slot;
  //   2. those subscribed/participant roots, one per channel per round;
  //   3. weak roots (priority 3/4), one per channel per round. They keep
  //      floor(cap/8) slots (3 of the broad read's 30, none of a 4-slot read)
  //      even when tiers 1-2 would fill the bound: the head probe is the only
  //      way a stale `subscribed: false` hint learns that Slack auto-subscribed
  //      the viewer on a mention, and those roots feed the full sweep's
  //      SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP mention recovery.
  // Each tier is one channel-fair list rotating across sweeps when it overflows
  // its share, so the 4-slot limited reads reach every followed AND every
  // subscribed root in turn (the 2026-10-22 missed-channel-thread incident: 11
  // follows starved a subscribed reply out of every 4-slot read), and a
  // channel's turn always takes its next unselected root.
  const cap = Math.max(0, Math.min(Number(limit) || 0, SLACK_THREAD_PROBE_CAP));
  if (!cap) return [];
  const selected = [];
  const takeRotating = (candidates, budget, offsetName) => {
    if (!candidates.length || budget <= 0) return;
    const offset = (Number(offsets[offsetName]) || 0) % candidates.length;
    const count = Math.min(budget, candidates.length);
    for (let index = 0; index < count; index += 1) {
      selected.push(candidates[(offset + index) % candidates.length]);
    }
    // Advance only when some candidate had to wait this sweep; a selection that
    // fits keeps the canonical order (the Messages index renders it as given).
    offsets[offsetName] =
      candidates.length > count ? (offset + count) % candidates.length : 0;
  };
  const roundRobin = (lists) => {
    const out = [];
    for (let round = 0; ; round += 1) {
      let any = false;
      for (const list of lists) {
        if (round >= list.length) continue;
        any = true;
        out.push(list[round]);
      }
      if (!any) return out;
    }
  };

  const followedCandidates = groups.flatMap((group) => group.followed);
  const preferredCandidates = roundRobin(groups.map((group) => group.preferred));
  const weakCandidates = roundRobin(groups.map((group) => group.weak));
  const strong = cap - Math.min(weakCandidates.length, Math.floor(cap / 8));
  const followedBudget = preferredCandidates.length
    ? Math.max(Math.ceil(strong / 2), strong - preferredCandidates.length)
    : strong;
  takeRotating(followedCandidates, followedBudget, "followedProbe");
  takeRotating(preferredCandidates, strong - selected.length, "threadPreferredProbe");
  takeRotating(weakCandidates, cap - selected.length, "threadWeakProbe");
  return selected;
}



// Channel thread discovery from the unread history slices (2026-10-22).
// conversations.info carries no `latest` for a channel, so REST's only view of
// channel thread activity is the slice: each root newer than the channel cursor
// arrives with latest_reply, reply_users, subscribed and (when subscribed) the
// thread's own last_read. Socket Mode registers every reply as it lands; when
// the socket is connected but silent (2026-10-17..22, Slack had disabled the
// app's event delivery) these slices are the only backstop.
//
// Every root that has replies is registered with its honest hints, exactly as
// a healthy socket would have. A root whose newest reply the registry had NOT
// seen joins `slackNotif.pendingChannelThreads` (volatile, identity-scoped,
// always a subset of the registry) and stays there until a probe reads it
// without a failure (slackThreadNotifications settles it), so a root that
// overflowed one sweep's budget, or whose read failed, is offered again on the
// next one instead of losing its novelty to its own registration. A root leaves
// pending once it can no longer produce a card: read on its own `last_read` or
// dismissed here (both also make it `caughtUpKeys`, which this sweep's registry
// selection skips), not followed/subscribed/participant (priority > 1), in a
// muted channel and not followed, aged out of the registry, or tried
// SLACK_CHANNEL_THREAD_PENDING_ATTEMPTS times. buildSlackThreadCard still makes
// the card decision. Known limit: a root older than the channel cursor is
// outside the slice, so a thread the registry never learned stays
// undiscoverable by REST.
const SLACK_CHANNEL_THREAD_PENDING_ATTEMPTS = 3;

function slackChannelThreadCaughtUp(root, dismissedThrough) {
  if (
    isSlackTimestamp(root.lastReadHint) &&
    compareSlackTimestamps(root.lastReadHint, root.latestReplyTs) >= 0
  ) {
    return true;
  }
  return Number.isFinite(dismissedThrough) && parseFloat(root.latestReplyTs) <= dismissedThrough;
}

function discoverSlackChannelThreadsFromSlices(items, unreadSlices, deps) {
  const {
    slackNotif,
    identityIsCurrent,
    registerSlackThread,
    isSlackThreadFollowed,
    slackTrackedThreadPriority,
    slackChannelNotifyLevel,
  } = deps;
  const caughtUpKeys = new Set();
  // A Connect can land while the slices are in flight: never write the old
  // workspace's roots (and its viewer's hints) into the new identity's registry.
  if (!identityIsCurrent()) return { candidates: [], caughtUpKeys };
  const pending = slackNotif.pendingChannelThreads;
  const { dismissed } = slackNotif.durable;
  for (const item of items) {
    const isDirect =
      item.info.is_im === true || item.base?.is_im === true ||
      item.info.is_mpim === true || item.base?.is_mpim === true;
    if (isDirect) continue;
    const channel = item.info.id;
    const slice = unreadSlices.get(channel);
    if (!slice || slice.readFailure) continue;
    for (const root of slice.threadRoots || []) {
      if (!isSlackTimestamp(root?.threadTs) || !isSlackTimestamp(root?.latestReplyTs)) continue;
      if (compareSlackTimestamps(root.latestReplyTs, root.threadTs) <= 0) continue;
      const key = `${channel}:${root.threadTs}`;
      // Read the live map: registerSlackThread's prune replaces the object.
      const trackedBefore = slackNotif.durable.threads[key]?.lastActivityTs;
      const registryBehind =
        !isSlackTimestamp(trackedBefore) ||
        compareSlackTimestamps(root.latestReplyTs, trackedBefore) > 0;
      registerSlackThread(channel, root.threadTs, root.latestReplyTs, {
        participantHint: root.participantHint === true,
        ...(typeof root.subscribedHint === "boolean"
          ? { subscribedHint: root.subscribedHint }
          : {}),
      });
      if (slackChannelThreadCaughtUp(root, dismissed[key])) {
        caughtUpKeys.add(key);
        pending.delete(key);
        continue;
      }
      if (!registryBehind) continue;
      const previous = pending.get(key);
      pending.set(key, {
        lastActivityTs: latestSlackMessageTs(previous?.lastActivityTs, root.latestReplyTs),
        attempts: previous?.attempts || 0,
      });
    }
  }
  const candidates = [];
  for (const [key, state] of pending) {
    const entry = slackNotif.durable.threads[key];
    const followed = Boolean(entry && isSlackThreadFollowed(entry.channel, entry.threadTs));
    const dismissedThrough = dismissed[key];
    if (
      !entry ||
      state.attempts >= SLACK_CHANNEL_THREAD_PENDING_ATTEMPTS ||
      slackTrackedThreadPriority(entry) > 1 ||
      (!followed && slackChannelNotifyLevel(entry.channel) === "muted") ||
      (Number.isFinite(dismissedThrough) && parseFloat(state.lastActivityTs) <= dismissedThrough)
    ) {
      pending.delete(key);
      continue;
    }
    candidates.push(entry);
  }
  candidates.sort(
    (left, right) =>
      slackTrackedThreadPriority(left) - slackTrackedThreadPriority(right) ||
      compareSlackTimestamps(right.lastActivityTs, left.lastActivityTs) ||
      `${left.channel}:${left.threadTs}`.localeCompare(`${right.channel}:${right.threadTs}`),
  );
  return { candidates, caughtUpKeys };
}

// One sweep's bounded thread-probe plan. Never more than `probeLimit` (itself
// at most SLACK_THREAD_PROBE_CAP) threads, in tier order:
//   1. DM/group-DM roots REST discovered (`priorityTracked`), rotating on
//      overflow;
//   2. pending channel roots (`channelPriorityTracked`, strongest signal then
//      newest reply first), at most ceil(cap/2) and only what tier 1 left, so
//      they never starve DM discovery and the registry always keeps a share;
//   3. the registry rotation (selectSlackThreadCandidates), skipping tiers 1-2
//      and the roots this sweep's slices proved caught up (`caughtUpKeys`).
// Exact targets (a Socket target read) bypass all three. Also picks the
// rotating SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP mention-recovery keys.
function planSlackThreadProbes(
  {
    probeLimit,
    trackedOverride = null,
    priorityTracked = [],
    channelPriorityTracked = [],
    caughtUpKeys = new Set(),
  },
  deps,
) {
  const {
    slackNotif,
    isSlackThreadFollowed,
    SLACK_THREAD_PROBE_CAP,
    SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
  } = deps;
  const keyOf = (thread) => `${thread.channel}:${thread.threadTs}`;
  const exactTargets = Array.isArray(trackedOverride);
  const cap = Math.max(0, Math.min(Number(probeLimit) || 0, SLACK_THREAD_PROBE_CAP));
  const priorityByKey = new Map(
    (Array.isArray(priorityTracked) ? priorityTracked : [])
      .filter((thread) => thread?.channel && thread?.threadTs)
      .map((thread) => [keyOf(thread), thread]),
  );
  const priorityEntries = [...priorityByKey.entries()].sort((left, right) => {
    const activity = compareSlackTimestamps(right[1]?.lastActivityTs, left[1]?.lastActivityTs);
    return activity || left[0].localeCompare(right[0]);
  });
  const priorityStart = !exactTargets && priorityEntries.length
    ? slackNotif.offsets.threadPriorityProbe % priorityEntries.length
    : 0;
  const selectedPriority = Array.from(
    { length: exactTargets ? 0 : Math.min(cap, priorityEntries.length) },
    (_, index) => priorityEntries[(priorityStart + index) % priorityEntries.length][1],
  );
  if (!exactTargets) {
    slackNotif.offsets.threadPriorityProbe =
      priorityEntries.length > cap
        ? (priorityStart + selectedPriority.length) % priorityEntries.length
        : 0;
  }
  const channelBudget = Math.min(Math.max(0, cap - selectedPriority.length), Math.ceil(cap / 2));
  const selectedChannel = exactTargets
    ? []
    : (Array.isArray(channelPriorityTracked) ? channelPriorityTracked : [])
        .filter((thread) => thread?.channel && thread?.threadTs && !priorityByKey.has(keyOf(thread)))
        .slice(0, channelBudget);
  // Each plan counts one try per pending channel root; past
  // SLACK_CHANNEL_THREAD_PENDING_ATTEMPTS discovery drops it and the registry
  // rotation alone keeps reaching it.
  for (const thread of selectedChannel) {
    const pending = slackNotif.pendingChannelThreads?.get(keyOf(thread));
    if (pending) pending.attempts += 1;
  }
  const prioritySelected = [...selectedPriority, ...selectedChannel];
  const excludeKeys = new Set([...prioritySelected.map(keyOf), ...caughtUpKeys]);
  const tracked = exactTargets
    ? trackedOverride
    : [
        ...prioritySelected,
        ...(cap > prioritySelected.length
          ? selectSlackThreadCandidates(cap - prioritySelected.length, excludeKeys, deps)
          : []),
      ];
  const unsubscribedCandidates = exactTargets
    ? []
    : tracked.filter(
        (thread) =>
          !isSlackThreadFollowed(thread.channel, thread.threadTs) &&
          thread.subscribedHint !== true,
      );
  const unsubscribedStart = unsubscribedCandidates.length
    ? slackNotif.offsets.threadUnsubscribedProbe % unsubscribedCandidates.length
    : 0;
  const unsubscribedProbeKeys = new Set(
    Array.from(
      { length: Math.min(SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP, unsubscribedCandidates.length) },
      (_, index) =>
        keyOf(unsubscribedCandidates[(unsubscribedStart + index) % unsubscribedCandidates.length]),
    ),
  );
  if (unsubscribedCandidates.length) {
    slackNotif.offsets.threadUnsubscribedProbe =
      (unsubscribedStart + unsubscribedProbeKeys.size) % unsubscribedCandidates.length;
  }
  return {
    exactTargets,
    tracked,
    priorityByKey,
    unsubscribedProbeKeys,
    channelPriorityKeys: new Set(selectedChannel.map(keyOf)),
  };
}

// The scan-ordering the reader applies before the probe cap (was the inline
// rank/scanRecency pair). `knownActivity(id)` is the Socket/prior-read activity
// index; c.updated (settings time) is only a last-resort fallback.
function rankScanCandidates(conversations, knownActivity) {
  const rank = (c) => (c.is_im ? 0 : c.is_mpim ? 1 : c.is_private ? 2 : 3);
  const scanRecency = (c) => {
    const known = knownActivity(c.id, null);
    return known ? parseFloat(known) : (Number(c.updated) || 0) / 1000;
  };
  conversations.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      scanRecency(b) - scanRecency(a) ||
      String(a.id || "").localeCompare(String(b.id || "")),
  );
  return conversations;
}

// ---------------------------------------------------------------------------

// Card builders

// ---------------------------------------------------------------------------

// Build the conversation-level card for one scanned conversation (was the inline
// mapLimit(capped, …) closure in readSlackNotificationsForIdentity; since 4.22b
// the emit phase's). Pure
// over (item, ctx): ctx carries the reader's state object, the unread-slice maps,
// the target maps + proof collections, and the identity-scoped callbacks. The
// three phases below — the target-visibility proof, the thread-ownership
// suppression, and the card assembly — keep this orchestration readable.
export async function buildSlackConversationCard(item, ctx) {
  const { unreadSlices, unreadSliceSocketEventSeqs, observeConversationActivity } =
    ctx;
  const { info, latestTs, display, base: c } = item;
  const isIm = info.is_im === true || c.is_im === true;
  const isMpim = info.is_mpim === true || c.is_mpim === true;

  // The unread slice gives us an accurate message count, the @-mention count,
  // and the newest line for the preview. Its Socket-only fence was sampled
  // immediately before its REST read, never here after other awaits.
  const socketEventSeqAtSliceLaunch = unreadSliceSocketEventSeqs.get(info.id) || 0;
  const slice = unreadSlices.get(info.id) || {
    unreadCount: 0,
    mentionCount: 0,
    broadcastCount: 0,
    observedNewestTs: null,
    newestText: "",
    newestBlocks: null,
    newestTs: null,
    newestMentionText: "",
    newestMentionBlocks: null,
    newestMentionTs: null,
    threadReplies: [],
    threadRoots: [],
    truncated: true,
  };
  observeConversationActivity(
    info.id,
    latestSlackMessageTs(slice.observedNewestTs, latestTs),
  );
  proveConversationTarget(info, latestTs, slice, ctx);
  if (
    suppressConversationForThreadOwnership(
      { info, isIm, isMpim, display, latestTs },
      slice,
      socketEventSeqAtSliceLaunch,
      ctx,
    )
  ) {
    return null;
  }
  return assembleConversationCard(
    { info, c, isIm, isMpim, display, latestTs },
    slice,
    ctx,
  );
}

// Phase 1 — record the target-visibility proof when this scanned conversation is
// a refresh target whose observed activity has reached the expected event
// watermark (and the completion proof once the raw history slice confirms it).
// Mutates ctx.provedTargetKeys / ctx.completedTargetKeys.
function proveConversationTarget(info, latestTs, slice, ctx) {
  const { targeted, targetByConversation, provedTargetKeys, completedTargetKeys } =
    ctx;
  const targetedConversation = targetByConversation.get(info.id);
  const expectedConversationActivity = targetedConversation?.conversationActivityTs;
  const observedConversationActivity = latestSlackMessageTs(
    slice.observedNewestTs,
    latestTs,
  );
  const conversationTargetVisible =
    targeted &&
    targetedConversation?.includeConversation &&
    isSlackTimestamp(expectedConversationActivity) &&
    isSlackTimestamp(observedConversationActivity) &&
    compareSlackTimestamps(
      observedConversationActivity,
      expectedConversationActivity,
    ) >= 0;
  if (conversationTargetVisible) {
    const targetKey = slackNotificationTargetKey(info.id);
    provedTargetKeys.add(targetKey);
    // conversations.info can advance before conversations.history. Visibility
    // is enough to consume deferred viewer state, but the notification decision
    // is complete only when history reaches the event OR Slack's authoritative
    // read cursor has already passed it.
    const readThroughTarget =
      isSlackTimestamp(info.last_read) &&
      compareSlackTimestamps(info.last_read, expectedConversationActivity) >= 0;
    if (
      !slice.readFailure &&
      (readThroughTarget ||
        (isSlackTimestamp(slice.observedNewestTs) &&
          compareSlackTimestamps(
            slice.observedNewestTs,
            expectedConversationActivity,
          ) >= 0))
    ) {
      completedTargetKeys.add(targetKey);
    }
  }
}

// Phase 2 — Slack's unread_count can be driven entirely by a THREAD reply, which
// conversations.history never returns, so a conversation card would duplicate the
// owning thread's card and (for a thread-only-unread DM) be undismissable — the
// 2026-08-05 stuck-DM bug. When a complete slice proves the residual unread lives
// in a thread we already own or Slack shows read elsewhere, record the
// thread-ownership proof (and, when the reply was read here, the durable
// dismiss watermark) and suppress the card.
// Returns true when no conversation card should be built. Mutates
// ctx.threadOwnershipProofs and may call ctx.dismissSlackNotifThrough.
function suppressConversationForThreadOwnership(
  { info, isIm, isMpim, display, latestTs },
  slice,
  socketEventSeqAtSliceLaunch,
  ctx,
) {
  const {
    observedThreadCardIds,
    threadOwnershipProofs,
    directThreadReadThrough,
    slackConversationLatestReadInThread,
    dismissSlackNotifThrough,
  } = ctx;
  const complete = !slice.readFailure && !slice.truncated;
  const ownedThreadReplies = slice.threadReplies.filter((message) =>
    observedThreadCardIds.has(`${info.id}:${message.thread_ts}`)
  );
  if (
    complete &&
    slice.unreadCount === slice.threadReplies.length &&
    slice.threadReplies.length > 0 &&
    ownedThreadReplies.length === slice.threadReplies.length
  ) {
    const ownedThreadRoots = [
      ...new Set(slice.threadReplies.map((message) => message.thread_ts).filter(Boolean)),
    ];
    threadOwnershipProofs.push({
      id: info.id,
      throughTs: slice.threadReplies[0]?.ts || null,
      threadTs: ownedThreadRoots.length === 1 ? ownedThreadRoots[0] : null,
      socketEventSeq: socketEventSeqAtSliceLaunch,
    });
    return true;
  }
  // A COMPLETE slice with zero conversation-visible unread is positive proof
  // there is no top-level unread here, and the residual unread lives in a
  // thread. If that thread reply — the conversation's latest activity — has
  // already been READ here, the conversation card would only be an undismissable
  // duplicate of the resolved thread card (its thread-reply `latestTs` is
  // unreachable by any main-timeline read — the 2026-08-05 stuck-DM bug). Record
  // the DURABLE conversation read watermark so the dismiss-watermark filter drops
  // it and the readSlack retraction pass (silencedByRead) dismisses an
  // already-live one, then skip building it. We only suppress on a positive
  // local READ proof, never a mere absence, so genuinely-unread thread activity
  // keeps its own card.
  if (complete && slice.unreadCount === 0 && isSlackTimestamp(latestTs)) {
    // When Slack still shows the conversation unread (display > 0) that residual
    // is a thread reply driving the CHANNEL cursor, which subscriptions.thread
    // .mark never moves. Record a thread-ownership proof for the OWNING thread
    // (`info.latest.thread_ts`, or for a DM the matching history root's
    // `latest_reply`) so that when the user genuinely READS that reply the
    // handler can also advance the channel cursor and clear the conversation
    // badge a thread-only read leaves lit. Only recorded when the latest is a
    // thread reply; a top-level latest with zero unread is already fully read.
    // Push the proof ONLY when the owning thread has an observed thread card, so
    // the ownership-transfer forget loop can't silently drop a genuinely-unread
    // reply that has no representing card (untracked thread beyond the probe cap).
    const directHistoryOwner = (isIm || isMpim)
      ? slice.threadRoots.find((root) => root.latestReplyTs === latestTs)
      : null;
    const latestThreadTs =
      isSlackTimestamp(info.latest?.thread_ts) && info.latest.thread_ts !== latestTs
        ? info.latest.thread_ts
        : directHistoryOwner?.threadTs || null;
    if (
      display > 0 &&
      isSlackTimestamp(latestThreadTs) &&
      latestThreadTs !== latestTs &&
      observedThreadCardIds.has(`${info.id}:${latestThreadTs}`)
    ) {
      threadOwnershipProofs.push({
        id: info.id,
        throughTs: latestTs,
        threadTs: latestThreadTs,
        socketEventSeq: socketEventSeqAtSliceLaunch,
      });
      // The thread card is the live owner of this unread reply. Do not also
      // return a conversation card to the legacy top-bar widget: the unified
      // store's ownership-transfer pass forgets that duplicate, but the widget
      // consumes this source response directly and would otherwise keep the
      // unreachable parent card visible after the thread itself was read.
      return true;
    }
    // Slack's own cursor for that owning thread already reaches this exact
    // latest reply: it was read on another device (evaluateThreadReadState).
    // A card here would repeat a read reply and could never be read from the
    // DM's main timeline, so skip it. The ownership proof retires a live one
    // (the forget loop and the merge drop only activity it reaches) and lets
    // reading that thread here also advance the DM cursor. Unlike a read here
    // (below), no durable watermark: every read re-decides from what Slack
    // reports, so a later "mark unread" or a lagging slice is never hidden.
    if (
      isSlackTimestamp(latestThreadTs) &&
      latestThreadTs !== latestTs &&
      directThreadReadThrough?.(`${info.id}:${latestThreadTs}`) === latestTs
    ) {
      threadOwnershipProofs.push({
        id: info.id,
        throughTs: latestTs,
        threadTs: latestThreadTs,
        socketEventSeq: socketEventSeqAtSliceLaunch,
      });
      return true;
    }
    // If that latest reply was already READ here, record the durable conversation
    // read watermark so the dismiss-watermark filter drops it and the readSlack
    // retraction pass dismisses an already-live one, then skip building it. A
    // sibling thread's watermark can never reach `latestTs` (bounded by its own
    // older newest reply), so this only fires for the thread owning the latest
    // activity. Suppress ONLY on a positive local READ proof, never an absence.
    if (slackConversationLatestReadInThread(info.id, latestTs)) {
      dismissSlackNotifThrough(info.id, latestTs);
      return true;
    }
  }
  return false;
}

// Phase 3 — turn a surviving conversation slice into its notification card, or
// null when the per-channel notify level (or an empty group DM) silences it. The
// card shape is verbatim; see the level policy in slack-notify-levels.js.
async function assembleConversationCard(
  { info, c, isIm, isMpim, display, latestTs },
  slice,
  ctx,
) {
  const {
    identity,
    myId,
    teamId,
    teamUrl,
    priority,
    signal,
    slackChannelNotifyLevel,
    slackResolveUserName,
    slackDecodeText,
  } = ctx;
  const unreadCount = display || slice.unreadCount;
  const mention = slice.mentionCount;
  const broadcast = slice.broadcastCount;
  const isChannel = !isIm && !isMpim;
  const level = isChannel ? slackChannelNotifyLevel(info.id) : SLACK_NOTIFY_DEFAULT_LEVEL;

  // Channels notify on every unread message unless the user demoted them (
  // per-channel Slack prefs are unreadable for granular apps — see the section
  // comment). One shared predicate decides it, so the retraction pass can pull
  // an already-live card with exactly the same reasoning. Group DMs just need a
  // real unread.
  if (
    isChannel &&
    !slackChannelCardPassesLevel(level, {
      unreadCount,
      mentionCount: mention,
      broadcastCount: broadcast,
    })
  ) {
    return null;
  }
  // An exact Socket target can race the viewer reading a DM in Slack. Its
  // info.latest still proves visibility, but a cursor at/after that activity is
  // positive no-card evidence; do not rebuild the provisional Socket card.
  if (
    isIm &&
    unreadCount === 0 &&
    isSlackTimestamp(info.last_read) &&
    isSlackTimestamp(latestTs) &&
    compareSlackTimestamps(info.last_read, latestTs) >= 0
  ) {
    return null;
  }
  if (isMpim && unreadCount === 0 && mention === 0) return null;

  let title;
  if (isIm) {
    const name = await slackResolveUserName(
      identity,
      info.user || c.user,
      { priority, signal },
    );
    title = name ? `@${name}` : "Direct message";
  } else if (isMpim) {
    title = slackMpimTitle(info.name || c.name);
  } else {
    const name = info.name || c.name;
    title = name ? `#${name}` : info.id;
  }

  // Channel-wide pings gate the card but aren't *direct* mentions, so they
  // don't inflate the "@ <n>" half of the badge.
  const direct = isIm || isMpim || mention > 0;
  const type = isIm ? "im" : isMpim ? "mpim" : info.is_private ? "group" : "channel";
  const label = isIm
    ? "Direct message"
    : isMpim
      ? "Group message"
      : mention > 0
        ? mention === 1
          ? "Mention"
          : "Mentions"
        : broadcast > 0
          ? "Channel-wide mention"
          : unreadCount === 1
            ? "Channel message"
            : "Channel messages";
  const metaBits = [];
  if (mention > 0) metaBits.push(`${mention} mention${mention === 1 ? "" : "s"}`);
  else if (broadcast > 0)
    metaBits.push(`${broadcast} channel-wide mention${broadcast === 1 ? "" : "s"}`);
  if (unreadCount > 0) metaBits.push(`${unreadCount} unread`);
  // Channels with a mention preview the message that pinged you; everything
  // else previews the newest message.
  const previewText =
    (isChannel && slice.newestMentionText) || slice.newestText || info.latest?.text || "";
  const previewBlocks =
    (isChannel && slice.newestMentionBlocks) ||
    slice.newestBlocks ||
    (Array.isArray(info.latest?.blocks) ? info.latest.blocks : null);
  const previewTs = (isChannel && slice.newestMentionTs) || slice.newestTs || latestTs || null;
  return {
    id: info.id,
    type,
    teamId,
    viewerId: myId,
    ref: {
      conversationId: info.id,
      threadTs: null,
      ts: previewTs,
    },
    label,
    direct,
    // Channels carry their notification level + bare name so the client can
    // render the level control and report changes back to the mode endpoint.
    // `mode` is the legacy 2-value alias, kept so a tab still running older
    // frontend code keeps rendering its "@" toggle instead of nothing.
    level: isChannel ? level : undefined,
    mode: isChannel ? slackLegacyModeForLevel(level) : undefined,
    name: isChannel ? info.name || c.name || "" : undefined,
    // The counts the level gate decided on, carried so the retraction pass can
    // re-apply that decision to an already-live card without re-reading Slack.
    unreadCount,
    mentionCount: mention,
    broadcastCount: broadcast,
    // Reuse the Linear card's `actor` slot to carry the unread/mention count,
    // so the client-side meta line ("<actor> · <time ago>") works unchanged.
    actor: metaBits.join(" · "),
    title,
    summary: summarizeLinearText(
      await slackDecodeText(
        identity,
        previewText,
        myId,
        previewBlocks,
        { priority, signal },
      ),
    ),
    url: slackConversationUrl(teamId, teamUrl, info.id),
    appUrl: slackAppUrl(teamId, info.id),
    // Newest unread activity in the conversation (raw Slack ts) — dismissal
    // watermarks compare against this so newer messages resurface the card.
    latestTs: slice.newestTs || latestTs || previewTs || null,
    createdAt: slackTimestampToIso(previewTs),
  };
}

// Build the thread card for one tracked thread (was the inline
// mapLimit(tracked, …) closure in slackThreadNotifications). Pure over
// (t, ctx): ctx carries the reader's state, the per-sweep selection sets, the
// target callbacks, and the identity-scoped read/registration callbacks. The
// eventually-consistent Slack read is a sequential pipeline — probe the head,
// evaluate the read state, fetch the unread tail, merge event-centered windows,
// decide the qualifying replies, then assemble — so each phase lives in its own
// helper below and this orchestration reads top to bottom. Every phase returns
// `{ done: true }` where the original returned null (a no-card decision, its
// side effects already applied); `tracker` carries the target-proof state so a
// phase can mark visibility/completion exactly where the inline code did.
export async function buildSlackThreadCard(t, ctx) {
  const {
    infoById,
    identity,
    priority,
    signal,
    slackNotificationIsTerminallyAbsent,
    retireSlackTrackedThreadIfUnfollowed,
    onReadFailure,
    slackResolveUserName,
    updateSlackThreadMentionScan,
  } = ctx;
  // `endpoint` attributes a thrown terminal-absence to the call in flight — it
  // stays "replies" until conversations.info runs, so it lives in this scope
  // (the info resolution below is the only writer) and the catch reads it.
  let endpoint = "replies";
  const tracker = makeThreadTargetTracker(t, ctx);
  try {
    const head = await probeThreadHead(t, ctx, tracker);
    if (head.done) return null;
    const { parent, followed } = head;

    const readState = evaluateThreadReadState(t, parent, ctx, tracker);
    if (readState.done) return null;
    const { lastRead } = readState;

    const tail = await fetchThreadUnreadTail(t, parent, lastRead, followed, ctx, tracker);
    if (tail.done) return null;
    let { tailMessages, observedTailActivityTs, tailReachedTarget } = tail;
    const { mentionPaginationScan, nextMentionScanCursor } = tail;

    const merged = await mergeThreadTargetWindows(t, ctx, tracker, {
      tailMessages,
      observedTailActivityTs,
      tailReachedTarget,
    });
    if (merged.done) return null;
    ({ tailMessages, observedTailActivityTs, tailReachedTarget } = merged);

    const tailReachedMention =
      !isSlackTimestamp(t.mentionActivityTs) ||
      tailMessages.some((message) => message?.ts === t.mentionActivityTs);
    if (tailReachedTarget) tracker.markVisible();
    // The head can advance before the paged tail replica (or a >50-reply page)
    // reaches the event. Keep retrying instead of completing against stale
    // content and silently dropping the newest reply.
    if (!tailReachedTarget || !tailReachedMention) return null;

    const decision = decideThreadReplies(
      t,
      parent,
      followed,
      tailMessages,
      lastRead,
      { mentionPaginationScan, nextMentionScanCursor },
      ctx,
      tracker,
    );
    if (decision.done) return null;
    const { cardReplies, mentionReplies, mention, newest } = decision;

    let info = infoById.get(t.channel);
    // conversations.info sets `endpoint` to "info" BEFORE its fetch so a thrown
    // terminal absence is attributed to that call, not the earlier "replies".
    if (!info) endpoint = "info";
    const resolvedInfo = await resolveThreadConversationInfo(t, info, ctx, tracker);
    if (resolvedInfo.done) return null;
    info = resolvedInfo.info;
    endpoint = "other";
    let where;
    if (info?.is_im) {
      const name = await slackResolveUserName(
        identity,
        info.user,
        { priority, signal },
      );
      where = name ? `@${name}` : "Direct message";
    } else if (info?.is_mpim) {
      where = slackMpimTitle(info.name);
    } else {
      where = info?.name ? `#${info.name}` : t.channel;
    }

    if (
      threadCardSilencedByLevel(
        t,
        info,
        mention,
        followed,
        { mentionPaginationScan, nextMentionScanCursor },
        ctx,
        tracker,
      )
    ) {
      return null;
    }

    const card = await assembleThreadReplyCard(
      { t, where, cardReplies, mentionReplies, mention, newest, parent, followed },
      ctx,
    );
    if (mentionPaginationScan) {
      updateSlackThreadMentionScan(t.channel, t.threadTs, null, null);
    }
    tracker.markComplete();
    return card;
  } catch (error) {
    if (slackNotificationIsTerminallyAbsent(error, endpoint)) {
      retireSlackTrackedThreadIfUnfollowed(t.channel, t.threadTs);
      tracker.markComplete();
      return null;
    }
    onReadFailure(slackReadFailure("thread-probe", error));
    return null;
  }
}

// The per-build target-proof state (was the targetVisible/targetComplete lets +
// their mark closures + targetActivityReached). `markVisible`/`markComplete` fire
// their callback exactly once; `activityReached` is the ts-vs-lastActivity gate.
function makeThreadTargetTracker(t, ctx) {
  const { onTargetProof, onTargetCompletion } = ctx;
  let targetVisible = false;
  let targetComplete = false;
  return {
    get visible() {
      return targetVisible;
    },
    markVisible() {
      if (targetVisible) return;
      targetVisible = true;
      onTargetProof(t);
    },
    markComplete() {
      if (targetComplete) return;
      targetComplete = true;
      onTargetCompletion(t);
    },
    activityReached(activityTs) {
      return (
        !isSlackTimestamp(t.lastActivityTs) ||
        (isSlackTimestamp(activityTs) &&
          compareSlackTimestamps(activityTs, t.lastActivityTs) >= 0)
      );
    },
  };
}

// Phase 1 — read the thread head, register it, and gate on subscription/follow +
// reply_count. Returns `{ parent, followed }` or `{ done: true }`.
async function probeThreadHead(t, ctx, tracker) {
  const {
    identity,
    myId,
    token,
    priority,
    signal,
    exactTargets,
    priorityByKey,
    unsubscribedProbeKeys,
    slackApiGet,
    slackNotificationIdentityIsCurrent,
    slackNotificationIsTerminallyAbsent,
    retireSlackTrackedThreadIfUnfollowed,
    registerSlackThread,
    slackReferencedUserIds,
    isSlackThreadFollowed,
    onReadFailure,
  } = ctx;
  const head = await slackApiGet(
    "conversations.replies",
    token,
    {
      channel: t.channel,
      ts: t.threadTs,
      limit: 1,
    },
    { priority, signal },
  );
  if (!slackNotificationIdentityIsCurrent(identity)) return { done: true };
  if (!head.ok) {
    if (slackNotificationIsTerminallyAbsent(head, "replies")) {
      retireSlackTrackedThreadIfUnfollowed(t.channel, t.threadTs);
      tracker.markComplete();
    } else {
      onReadFailure(slackReadFailure("conversations.replies.head", head));
    }
    return { done: true };
  }
  const parent = head.messages?.[0];
  if (!parent?.ts) {
    onReadFailure(
      slackReadFailure("conversations.replies.head", "invalid_response"),
    );
    return { done: true };
  }
  if (parent?.ts) {
    registerSlackThread(
      t.channel,
      t.threadTs,
      parent.latest_reply || t.lastActivityTs,
      {
        participantHint: Boolean(
          myId &&
            (parent.user === myId ||
              (Array.isArray(parent.reply_users) && parent.reply_users.includes(myId)) ||
              slackReferencedUserIds(parent).includes(myId)),
        ),
        ...(typeof parent.subscribed === "boolean"
          ? { subscribedHint: parent.subscribed }
          : {}),
      },
    );
    const observedActivityTs = latestSlackMessageTs(
      parent.latest_reply,
      parent.ts,
    );
    if (tracker.activityReached(observedActivityTs)) tracker.markVisible();
  }
  // An explicit app-owned follow surfaces the thread on every reply even when
  // Slack never auto-subscribed the user to it.
  const followed = isSlackThreadFollowed(t.channel, t.threadTs);
  // Exact Socket targets always pay for the tail needed to catch a direct
  // mention while Slack's subscription bit is stale. Full correctness sweeps
  // retain a small rotating budget for the same recovery, rather than doubling
  // all 30 thread probes and starving realtime calls for ~20s.
  if (
    !parent.subscribed &&
    !followed &&
    !exactTargets &&
    !priorityByKey.has(`${t.channel}:${t.threadTs}`)
  ) {
    if (!unsubscribedProbeKeys.has(`${t.channel}:${t.threadTs}`)) return { done: true };
  }
  // A target whose event watermark is newer than the head is still waiting for
  // Slack's read replica. Do not turn that temporary absence into a terminal
  // no-card decision.
  if (!parent.reply_count) {
    return { done: true };
  }
  return { parent, followed };
}

// Phase 2 — compute the effective read floor (Slack's cursor vs the local dismiss
// watermark). Returns the read state or `{ done: true }` when nothing is newer
// than the floor.
function evaluateThreadReadState(t, parent, ctx, tracker) {
  const { slackNotif, infoById, directThreadsReadUpstream } = ctx;
  const slackLastRead = parseFloat(parent.last_read || "0");
  // A thread has no Slack-writable read cursor, so "read" in report-viewer is
  // the local dismiss watermark. Floor the unread cut at whichever is higher.
  // This dedupes replies the user already dismissed here — vital for a
  // followed-but-not-Slack-subscribed thread, where Slack's last_read stays 0 —
  // and can only raise the cut, so it never surfaces a card the connector's
  // dismiss-watermark filter wouldn't also drop.
  const readWatermark = slackNotif.durable.dismissed[`${t.channel}:${t.threadTs}`];
  const lastRead = Number.isFinite(readWatermark)
    ? Math.max(slackLastRead, readWatermark)
    : slackLastRead;
  // Reading a DM thread reply on another device (Slack's phone app, 2026-10-30)
  // moves the thread's own cursor but leaves the DM's channel cursor behind, so
  // conversations.info keeps reporting the DM unread with that reply as its
  // latest. Record Slack's own proof that the reply was read (null: probed and
  // still unread); the conversation pass (suppressConversationForThreadOwnership)
  // uses it, for the thread that owns the DM's latest activity only, instead of
  // building a DM card nothing here could ever read.
  const info = infoById.get(t.channel);
  if (
    directThreadsReadUpstream &&
    (info?.is_im === true || info?.is_mpim === true) &&
    isSlackTimestamp(parent.latest_reply)
  ) {
    directThreadsReadUpstream.set(
      `${t.channel}:${t.threadTs}`,
      isSlackTimestamp(parent.last_read) &&
        compareSlackTimestamps(parent.last_read, parent.latest_reply) >= 0
        ? parent.latest_reply
        : null,
    );
  }
  if (!(parseFloat(parent.latest_reply || "0") > lastRead)) {
    if (tracker.visible) tracker.markComplete();
    return { done: true };
  }
  return { lastRead };
}

// Phase 3 — fetch the unread tail from the read floor (with the per-thread
// mention-pagination cursor for a >50-reply unsubscribed thread). Returns the
// tail window + pagination state or `{ done: true }`.
async function fetchThreadUnreadTail(t, parent, lastRead, followed, ctx, tracker) {
  const {
    slackNotif,
    token,
    priority,
    signal,
    myId,
    slackApiGet,
    slackNotificationIsTerminallyAbsent,
    retireSlackTrackedThreadIfUnfollowed,
    onReadFailure,
    slackReferencedUserIds,
    updateSlackThreadMentionScan,
  } = ctx;
  const slackLastRead = parseFloat(parent.last_read || "0");
  // Fetch from the higher read floor so the bounded oldest-first page starts at
  // activity not already read/dismissed; an event-centered window below supplies
  // the newest target when more than 50 replies remain.
  const oldestTs = lastRead > slackLastRead ? lastRead.toFixed(6) : parent.last_read || t.threadTs;
  // An unseen direct mention may sit beyond the first (oldest) 50 unread replies.
  // Keep a per-thread cursor so targeted retries and the rotating full-sweep
  // budget advance through every page instead of rereading page one forever.
  const mentionPaginationScan =
    !followed && !isSlackTimestamp(t.mentionActivityTs);
  const trackedState = slackNotif.durable.threads[`${t.channel}:${t.threadTs}`];
  const mentionScanCursor =
    mentionPaginationScan && trackedState?.mentionScanOldest === oldestTs
      ? trackedState.mentionScanCursor
      : null;
  if (!mentionPaginationScan && trackedState?.mentionScanCursor) {
    updateSlackThreadMentionScan(t.channel, t.threadTs, null, null);
  }
  const tail = await slackApiGet(
    "conversations.replies",
    token,
    {
      channel: t.channel,
      ts: t.threadTs,
      oldest: oldestTs,
      limit: 50,
      cursor: mentionScanCursor || undefined,
    },
    { priority, signal },
  );
  if (!tail.ok || !Array.isArray(tail.messages)) {
    if (mentionScanCursor && tail?.error === "invalid_cursor") {
      // Slack cursors are short-lived. A persisted continuation that expired
      // must restart at page one on the next proof instead of poisoning this
      // thread's recovery forever.
      updateSlackThreadMentionScan(t.channel, t.threadTs, null, null);
    }
    if (!tail.ok && slackNotificationIsTerminallyAbsent(tail, "replies")) {
      retireSlackTrackedThreadIfUnfollowed(t.channel, t.threadTs);
      tracker.markComplete();
      return { done: true };
    }
    onReadFailure(
      slackReadFailure(
        "conversations.replies.tail",
        tail.error ? tail : "invalid_response",
      ),
    );
    return { done: true };
  }
  const nextMentionScanCursor = String(
    tail.response_metadata?.next_cursor || "",
  ).trim();
  const pageHasQualifyingMention = Boolean(
    mentionPaginationScan &&
    myId &&
    tail.messages.some(
      (message) =>
        message?.ts !== t.threadTs &&
        parseFloat(message?.ts || "0") > lastRead &&
        message?.user !== myId &&
        slackMessageIsNotificationActivity(message) &&
        slackReferencedUserIds(message).includes(myId),
    ),
  );
  if (mentionPaginationScan && !pageHasQualifyingMention) {
    // A page with no qualifying mention can be consumed immediately. If it DOES
    // contain one, keep the cursor on this page until info/policy/card
    // construction succeeds; otherwise a later transient failure would resume
    // after the only evidence and silently lose the notification.
    updateSlackThreadMentionScan(
      t.channel,
      t.threadTs,
      oldestTs,
      nextMentionScanCursor,
    );
  }
  const tailMessages = tail.messages;
  const observedTailActivityTs = latestSlackMessageTs(
    tailMessages.map((message) => message?.ts),
  );
  const tailReachedTarget = tracker.activityReached(observedTailActivityTs);
  return {
    tailMessages,
    observedTailActivityTs,
    tailReachedTarget,
    mentionPaginationScan,
    nextMentionScanCursor,
  };
}

// Phase 4 — merge bounded event-centered windows into the oldest-first tail so a
// busy thread (>50 unread replies) still reaches fresh/coalesced Socket
// watermarks and an earlier direct mention. Returns the widened tail or
// `{ done: true }`.
async function mergeThreadTargetWindows(t, ctx, tracker, state) {
  const {
    token,
    priority,
    signal,
    slackApiGet,
    slackNotificationIsTerminallyAbsent,
    retireSlackTrackedThreadIfUnfollowed,
    onReadFailure,
  } = ctx;
  let { tailMessages, observedTailActivityTs, tailReachedTarget } = state;
  const targetWindowStarts = [
    ...new Set(
      [t.mentionActivityTs, t.lastActivityTs].filter(isSlackTimestamp),
    ),
  ];
  for (const windowStart of targetWindowStarts) {
    const windowIsMention = windowStart === t.mentionActivityTs;
    const alreadyCovered = windowIsMention
      ? tailMessages.some((message) => message?.ts === windowStart)
      : tracker.activityReached(observedTailActivityTs);
    if (alreadyCovered) continue;
    // conversations.replies is oldest-first. A busy thread with >50 unread
    // replies therefore cannot reach fresh/coalesced Socket watermarks by
    // retrying the same first page. Read bounded event-centered windows and merge
    // them with the aggregate's first page; counts may be conservative, but
    // neither the newest activity nor an earlier direct mention is lost.
    const targetWindow = await slackApiGet(
      "conversations.replies",
      token,
      {
        channel: t.channel,
        ts: t.threadTs,
        oldest: windowStart,
        inclusive: true,
        limit: 50,
      },
      { priority, signal },
    );
    if (!targetWindow.ok || !Array.isArray(targetWindow.messages)) {
      if (
        !targetWindow.ok &&
        slackNotificationIsTerminallyAbsent(targetWindow, "replies")
      ) {
        retireSlackTrackedThreadIfUnfollowed(t.channel, t.threadTs);
        tracker.markComplete();
        return { done: true };
      }
      onReadFailure(
        slackReadFailure(
          "conversations.replies.target",
          targetWindow.error ? targetWindow : "invalid_response",
        ),
      );
      return { done: true };
    }
    const byTimestamp = new Map();
    for (const message of [...tailMessages, ...targetWindow.messages]) {
      if (isSlackTimestamp(message?.ts)) byTimestamp.set(message.ts, message);
    }
    tailMessages = [...byTimestamp.values()].sort((left, right) =>
      compareSlackTimestamps(left.ts, right.ts)
    );
    observedTailActivityTs = latestSlackMessageTs(
      tailMessages.map((message) => message?.ts),
    );
    tailReachedTarget = tracker.activityReached(observedTailActivityTs);
  }
  return { tailMessages, observedTailActivityTs, tailReachedTarget };
}

// Phase 5 — filter the tail to the qualifying unread replies and apply the
// subscription/follow/mention decision. Returns `{ cardReplies, mentionReplies,
// mention, newest }` or `{ done: true }`.
function decideThreadReplies(t, parent, followed, tailMessages, lastRead, scan, ctx, tracker) {
  const { myId, slackReferencedUserIds } = ctx;
  const { mentionPaginationScan, nextMentionScanCursor } = scan;
  const replies = tailMessages.filter(
    (m) =>
      m.ts !== t.threadTs &&
      parseFloat(m.ts) > lastRead &&
      (!myId || m.user !== myId) &&
      slackMessageIsNotificationActivity(m),
  );
  if (!replies.length) {
    if (mentionPaginationScan && nextMentionScanCursor) return { done: true };
    tracker.markComplete();
    return { done: true };
  }
  const mentionReplies = myId
    ? replies.filter(
        (message) => slackReferencedUserIds(message).includes(myId),
      )
    : [];
  const mention = mentionReplies.length;

  // Slack normally auto-subscribes a viewer who participates or is @-mentioned,
  // but that parent flag can lag the event. Inspect the exact unread tail before
  // deciding so a direct mention never depends on that eventually-consistent
  // subscription bit.
  if (parent.subscribed === false && !followed && mention === 0) {
    // This page is decisive only after the oldest-first cursor is exhausted.
    // Until then, the next page may contain the unread direct mention that made
    // the otherwise-unsubscribed thread notification-worthy.
    if (mentionPaginationScan && nextMentionScanCursor) return { done: true };
    tracker.markComplete();
    return { done: true };
  }
  if (parent.subscribed !== true && !followed && mention === 0) {
    if (mentionPaginationScan && nextMentionScanCursor) return { done: true };
    return { done: true };
  }
  // The false-subscription exception is for direct mentions only. If a later
  // ordinary reply lands while an older mention remains unread, keep the
  // card/activity anchored to the newest qualifying mention rather than
  // re-alerting on unrelated thread chatter.
  const cardReplies = parent.subscribed || followed ? replies : mentionReplies;
  const newest = cardReplies[cardReplies.length - 1]; // replies are oldest-first
  return { cardReplies, mentionReplies, mention, newest };
}

// Resolve the thread's conversation info, fetching conversations.info only when
// it isn't already cached. Returns `{ info }` or `{ done: true }`. The caller
// sets ctx-scoped `endpoint` to "info" before this call so a thrown terminal
// absence is attributed correctly; without the type/level a card could bypass a
// muted/mentions-only channel, so an unverifiable read is a no-birth decision.
async function resolveThreadConversationInfo(t, info, ctx, tracker) {
  const {
    token,
    priority,
    signal,
    slackApiGet,
    slackNotificationIsTerminallyAbsent,
    retireSlackTrackedThreadIfUnfollowed,
    onReadFailure,
  } = ctx;
  if (info) return { info };
  const resp = await slackApiGet(
    "conversations.info",
    token,
    { channel: t.channel },
    { priority, signal },
  );
  const resolved = resp.ok ? resp.channel : null;
  if (!resolved) {
    if (!resp.ok && slackNotificationIsTerminallyAbsent(resp, "info")) {
      retireSlackTrackedThreadIfUnfollowed(t.channel, t.threadTs);
      tracker.markComplete();
      return { done: true };
    }
    onReadFailure(
      slackReadFailure(
        "conversations.info.thread",
        resp.error ? resp : "invalid_response",
      ),
    );
    return { done: true };
  }
  return { info: resolved };
}

// The per-channel notify-level gate for a thread reply. Runs AFTER
// registerSlackThread (in probeThreadHead) so a demoted channel keeps being
// discovered; a followed thread overrides the level entirely (even muted).
// Returns true when the card is silenced (no card built).
function threadCardSilencedByLevel(t, info, mention, followed, scan, ctx, tracker) {
  const { slackChannelNotifyLevel, updateSlackThreadMentionScan } = ctx;
  const { mentionPaginationScan, nextMentionScanCursor } = scan;
  const isChannelThread = Boolean(info) && info.is_im !== true && info.is_mpim !== true;
  const channelLevel = isChannelThread
    ? slackChannelNotifyLevel(t.channel)
    : SLACK_NOTIFY_DEFAULT_LEVEL;
  if (
    isChannelThread &&
    !slackThreadCardPassesLevel(channelLevel, {
      mentionCount: mention,
      followed,
    })
  ) {
    if (
      channelLevel !== "muted" &&
      mention === 0 &&
      mentionPaginationScan &&
      nextMentionScanCursor
    ) {
      return true;
    }
    if (mentionPaginationScan) {
      updateSlackThreadMentionScan(t.channel, t.threadTs, null, null);
    }
    tracker.markComplete();
    return true;
  }
  return false;
}

// Phase 6 — assemble the thread-reply card (verbatim card shape). Lands the deep
// link on the FIRST unread reply, not the thread root.
async function assembleThreadReplyCard(
  { t, where, cardReplies, mentionReplies, mention, newest, parent, followed },
  ctx,
) {
  const { identity, myId, teamId, teamUrl, priority, signal, slackDecodeText } = ctx;
  const metaBits = [];
  if (mention > 0) metaBits.push(`${mention} mention${mention === 1 ? "" : "s"}`);
  metaBits.push(
    `${cardReplies.length} new repl${cardReplies.length === 1 ? "y" : "ies"}`,
  );
  return {
    id: `${t.channel}:${t.threadTs}`,
    type: "thread",
    teamId,
    viewerId: myId,
    // Carried for the retraction pass, like the channel cards above.
    mentionCount: mention,
    latestMentionTs: mentionReplies[mentionReplies.length - 1]?.ts || null,
    // Carried so retraction can tell WHY the card exists: a thread survives only
    // while (Slack-subscribed OR followed). Without this, unfollowing a
    // followed-but-not-subscribed thread in an `all`-level channel would leave
    // the card unretractable (level still passes) yet unbuildable next sweep —
    // stranded unread forever.
    subscribed: Boolean(parent.subscribed),
    // Display-only hint for the tray/UI; retraction re-checks the live map.
    followed,
    ref: {
      conversationId: t.channel,
      threadTs: t.threadTs,
      ts: cardReplies[0].ts,
    },
    label: mention > 0 ? "Mention in thread" : "Thread replies",
    direct: mention > 0,
    actor: metaBits.join(" · "),
    title: `${where} · thread`,
    summary: summarizeLinearText(
      await slackDecodeText(
        identity,
        newest.text || "",
        myId,
        newest.blocks,
        { priority, signal },
      ),
    ),
    // Land on the FIRST unread reply, not the thread root — the desktop app's
    // deep-link router (verified via its own logs) maps `message` to the
    // highlighted reply inside the opened Thread view.
    url: slackThreadUrl(teamUrl, t.channel, t.threadTs, cardReplies[0].ts),
    appUrl: teamId
      ? `slack://channel?team=${teamId}&id=${t.channel}&message=${cardReplies[0].ts}&thread_ts=${t.threadTs}`
      : null,
    latestTs: newest.ts || parent.latest_reply || null,
    createdAt: slackTimestampToIso(newest.ts || parent.latest_reply),
  };
}


// Slack's "read elsewhere" proofs for DM threads (evaluateThreadReadState):
// "<conversation>:<threadTs>" -> the latest reply Slack's own thread cursor
// reaches, or null when a read probed the thread and found it unread.
// `slackNotif.directThreadReads` keeps them between reads (volatile,
// identity-scoped): a routine read probes only 4 threads, and a DM Slack keeps
// showing unread would otherwise get its card back whenever its thread missed
// a turn. A proof matches only its exact latest reply, so newer activity ends
// it; a probe that finds the thread unread again deletes it.
const SLACK_DIRECT_THREAD_READS_CAP = 500;

function rememberSlackDirectThreadReads(memory, readThisPass) {
  for (const [key, through] of readThisPass) {
    memory.delete(key);
    if (through) memory.set(key, through);
  }
  while (memory.size > SLACK_DIRECT_THREAD_READS_CAP) {
    memory.delete(memory.keys().next().value);
  }
}

function slackDirectThreadReadThrough(memory, readThisPass, key) {
  if (readThisPass.has(key)) return readThisPass.get(key);
  return memory?.get(key) || null;
}

// ---------------------------------------------------------------------------
// One notification read, in four phases (phase 4 increment 4.22b). The
// reader's readSlackNotificationsForIdentity runs them in order over one
// `read` record, each with the reader's `ctx` (its collaborators and caps,
// under the names the reader gives them):
//   discover  - auth.test, the conversation list, one conversations.info per
//               scanned conversation, and the bounded enrich set (`capped`);
//   enrich    - each capped conversation's unread slice, plus one recent-root
//               page for a DM whose thread root that slice can omit;
//   reconcile - the thread roots REST discovered, the channel slices' roots and
//               the thread cards (ownership comes before conversation cards);
//   emit      - the conversation cards and the tagged result.
// discover and reconcile answer {result} to end a read early (no token, an
// auth or list failure, a Connect mid-read); otherwise a phase fills `read`.
// ---------------------------------------------------------------------------

// The read's exact targets by conversation: whether the conversation itself
// is one (with its newest targeted activity) and its thread targets.
function slackReadTargetsByConversation(normalizedTargets) {
  const targetByConversation = new Map();
  for (const target of normalizedTargets || []) {
    const existing = targetByConversation.get(target.conversationId) || {
      includeConversation: false,
      conversationActivityTs: null,
      threads: [],
    };
    existing.includeConversation ||= target.includeConversation;
    if (target.includeConversation) {
      existing.conversationActivityTs = latestSlackMessageTs(
        existing.conversationActivityTs,
        target.conversationActivityTs,
      );
    }
    if (target.threadTs) existing.threads.push(target);
    targetByConversation.set(target.conversationId, existing);
  }
  return targetByConversation;
}

// Activity this read found in a conversation: registered in the activity
// index, and noted as missed realtime activity when the socket claimed to be
// ready for it but never delivered it.
function observeSlackReadActivity(read, ctx, conversationId, activityTs) {
  const { slackSocketObservationCoversActivity, registerSlackConversationActivity } = ctx;
  const { socketObservation } = read;
  if (!isSlackTimestamp(activityTs)) return;
  const activityMs = parseFloat(activityTs) * 1000;
  if (
    socketObservation.ready &&
    // A relay replaying its backlog is not accountable yet (server.js
    // currentSlackSocketObservation): the drain's catch-up read judges.
    !socketObservation.replaying &&
    Number.isFinite(activityMs) &&
    activityMs >= socketObservation.readyAt - 2_000 &&
    !slackSocketObservationCoversActivity(
      socketObservation,
      conversationId,
      activityTs,
    )
  ) {
    // A correctness-floor read found activity that arrived while this exact
    // socket claimed to be ready, but that socket has no event at or beyond
    // the discovered timestamp. The durable REST/Messages activity index is
    // intentionally irrelevant here: it can recover the card, but cannot
    // prove that Socket Mode delivered the event. Publish first, then recycle
    // the silently-bad socket so future activity is pushed again.
    read.missedRealtimeActivity = true;
    read.missedRealtimeActivities.push({ conversationId, activityTs });
  }
  registerSlackConversationActivity(conversationId, activityTs);
}

// The meta of a read that ended on `failure` (auth.test, users.conversations).
function slackReadFailureMeta(read, failure, extra = {}) {
  return {
    partialFailures: read.partialFailures,
    recoverable: failure.recoverable,
    paced: failure.paced,
    retryAfterMs: failure.retryAfterMs,
    method: failure.method,
    cooldownKey: failure.cooldownKey,
    ...extra,
  };
}

// auth.test: the workspace and viewer this read is for (teamId, myId, teamUrl,
// base). {result} ends the read: Slack unreachable or refusing, or a Connect
// that replaced the token meanwhile.
async function authSlackNotificationRead(read, ctx) {
  const {
    slackApiGet, slackErrorMessage, slackTagNotificationReadMeta, slackNotificationIdentityIsCurrent,
    reconcileSlackNotificationOwner, setSlackConversationActivityIdentity, adoptSlackUserNameIdentity,
  } = ctx;
  const { identity, token, priority, signal, partialFailures } = read;
  let auth;
  try {
    auth = await slackApiGet("auth.test", token, {}, { priority, signal });
  } catch (error) {
    const failure = slackReadFailure("auth.test", error);
    return {
      result: slackTagNotificationReadMeta(
        { configured: true, notifications: [], error: error.message || "Unable to reach Slack." },
        slackReadFailureMeta(read, failure),
      ),
    };
  }
  if (!auth.ok) {
    const failure = slackReadFailure("auth.test", auth);
    return {
      result: slackTagNotificationReadMeta(
        { configured: true, notifications: [], error: slackErrorMessage(auth.error) },
        slackReadFailureMeta(read, failure),
      ),
    };
  }
  // Connect may have replaced the token while auth.test was in flight. Never
  // let that old workspace clear or establish identity-scoped name caches.
  if (!slackNotificationIdentityIsCurrent(identity)) {
    return {
      result: slackTagNotificationReadMeta(
        { configured: true, notifications: [] },
        { partialFailures, recoverable: true },
      ),
    };
  }
  const teamUrl = typeof auth.url === "string" ? auth.url : null;
  const teamId = auth.team_id || null;
  const myId = auth.user_id || null;
  reconcileSlackNotificationOwner(teamId, myId);
  setSlackConversationActivityIdentity(teamId, myId);
  // Names are identity-scoped: a DIFFERENT team/viewer hard-wipes the shared
  // directory (and re-binds its durable tier); the same one keeps every name it
  // learned, including those restored at boot.
  adoptSlackUserNameIdentity(teamId && myId ? `${teamId}:${myId}` : null);
  const workspaceUrl = teamUrl || "https://app.slack.com";
  Object.assign(read, {
    teamUrl,
    teamId,
    myId,
    base: { configured: true, workspaceUrl, appUrl: slackAppUrl(teamId) },
  });
  return {};
}

// The conversations this read scans: the targets' for a targeted read, else
// the viewer's list, whose complete read also records membership.
// {result} ends the read on a list failure.
async function listSlackNotificationConversations(read, ctx) {
  const { slackListConversations, slackErrorMessage, slackTagNotificationReadMeta, slackNotif, slackActivityIdentityKey } = ctx;
  const { token, priority, signal, targeted, targetByConversation, teamId, myId, base } = read;
  let conversations;
  try {
    conversations = targeted
      ? [...targetByConversation.keys()].map((id) => ({ id }))
      : await slackListConversations(token, { priority, signal });
  } catch (error) {
    const failure = slackReadFailure("users.conversations", error);
    return {
      result: slackTagNotificationReadMeta(
        {
          ...base,
          notifications: [],
          error: error.slackError
            ? slackErrorMessage(error.slackError)
            : error.message || "Unable to reach Slack.",
        },
        slackReadFailureMeta(read, failure, { teamId, viewerId: myId }),
      ),
    };
  }

  // A complete broad read IS the authoritative membership list. Record it (scoped
  // to this identity) so the Socket fast lane can suppress cards for channels the
  // viewer never joined. Only a full, non-targeted, un-aborted scan qualifies — a
  // targeted read is a hand-picked subset and a truncated one omits real members.
  if (!targeted && conversations.complete) {
    slackNotif.members = {
      identityKey: slackActivityIdentityKey(teamId, myId),
      ids: new Set(
        conversations
          .map((conversation) => conversation.id)
          .filter((id) => isSlackIdShape(id)),
      ),
    };
  }
  return { conversations };
}

// One conversations.info read: the channel, else null with the failure noted.
async function fetchSlackNotificationConversationInfo(c, read, ctx) {
  const { slackApiGet } = ctx;
  const { token, priority, signal, noteFailure } = read;
  let info;
  try {
    const resp = await slackApiGet(
      "conversations.info",
      token,
      { channel: c.id },
      { priority, signal },
    );
    info = resp.ok ? resp.channel : null;
    if (!info) {
      noteFailure(
        slackReadFailure(
          "conversations.info",
          resp.error ? resp : "invalid_response",
        ),
      );
    }
  } catch (error) {
    noteFailure(slackReadFailure("conversations.info", error));
    info = null;
  }
  return info;
}

// Does conversations.info leave unread activity to read?
function slackConversationInfoShowsUnread(info, c, { lastRead, latestTs, display }) {
  const isIm = info.is_im === true || c.is_im === true;
  const isMpim = info.is_mpim === true || c.is_mpim === true;
  // DMs and group DMs reliably expose `unread_count_display` + `latest`, so we
  // can gate them cheaply right here. Public/private *channels* do NOT — Slack's
  // conversations.info returns only `last_read` for them (no `latest`, no
  // unread count), so the old `latest > last_read` test was always false and
  // every channel — including ones where you were @-mentioned — got dropped
  // before the history pass ran. That's why channel mentions never showed up.
  // For channels we can't know without reading history, so let any channel with
  // a `last_read` through and let the history pass below decide (it filters out
  // already-read, own, and noise messages, so read channels resolve to nothing).
  if (isIm || isMpim) {
    return (
      display > 0 ||
      (lastRead && latestTs ? parseFloat(latestTs) > parseFloat(lastRead) : false)
    );
  }
  return !!lastRead;
}

// An exact target can be read in Slack before this request reaches info.
// For a direct conversation, a cursor at/after the event is positive
// visibility AND a decisive no-card result; record both obligations even
// though there is no history enrichment candidate to build below.
function proveSlackTargetReadAtInfo(read, info, lastRead) {
  const target = read.targeted ? read.targetByConversation.get(info.id) : null;
  const expected = target?.conversationActivityTs;
  if (
    target?.includeConversation &&
    isSlackTimestamp(lastRead) &&
    isSlackTimestamp(expected) &&
    compareSlackTimestamps(lastRead, expected) >= 0
  ) {
    const targetKey = slackNotificationTargetKey(info.id);
    read.provedTargetKeys.add(targetKey);
    read.completedTargetKeys.add(targetKey);
  }
}

// One scanned conversation's conversations.info: an unread candidate
// ({info, lastRead, latestTs, display, recency, base}), else null. A direct
// target Slack already shows read is proved (and completed) here.
async function probeSlackNotificationConversation(c, read, ctx) {
  const { knownSlackConversationActivity } = ctx;
  const info = await fetchSlackNotificationConversationInfo(c, read, ctx);
  if (!info?.id) return null;
  const lastRead = info.last_read || null;
  const latestTs = info.latest?.ts || null;
  const display = Number(info.unread_count_display ?? info.unread_count ?? 0) || 0;
  if (!slackConversationInfoShowsUnread(info, c, { lastRead, latestTs, display })) {
    proveSlackTargetReadAtInfo(read, info, lastRead);
    return null;
  }
  // Rank the enrich cap by the freshest activity we KNOW. Channels expose no
  // `latest` ts here, so their only message-time signal is the activity index
  // (Socket Mode events + prior reads); `c.updated` tracks SETTINGS changes,
  // not messages, so on its own it buries a channel that just got an @here
  // below the enrich cap (mention never detected) and shuffles the enriched set
  // between reads (card flicker). Take the max so a fresher signal always wins.
  const knownActivity = knownSlackConversationActivity(c.id, null);
  const recency = Math.max(
    latestTs ? parseFloat(latestTs) : 0,
    knownActivity ? parseFloat(knownActivity) : 0,
    (Number(c.updated) || 0) / 1000,
  );
  return { info, lastRead, latestTs, display, recency, base: c };
}

// The unread candidates to enrich, newest activity first: a targeted read keeps
// its conversation targets (and a DM whose unread latest is a targeted thread
// reply), a broad one the enrich cap. Sorts `unread` in place.
function selectSlackNotificationEnrich(read, unread, ctx) {
  const { slackChannelNotifyLevel, selectSlackConversationEnrichCandidates } = ctx;
  const { targeted, targetByConversation, enrichCap } = read;
  // Newest activity first, then bound how many we enrich with a history call.
  // A muted channel can never produce a card, so it must not take an enrich slot
  // ahead of one that can — but it still takes a FREE slot, because this pass is
  // also what feeds the Messages activity index (registerSlackConversationActivity
  // below), and that index must not go dark just because a channel is quiet.
  const mutedLast = (item) => {
    const isChannel =
      item.info.is_im !== true && item.base.is_im !== true &&
      item.info.is_mpim !== true && item.base.is_mpim !== true;
    return isChannel && slackChannelNotifyLevel(item.info.id) === "muted" ? 1 : 0;
  };
  unread.sort((a, b) => mutedLast(a) - mutedLast(b) || (b.recency || 0) - (a.recency || 0));
  return targeted
    ? unread.filter((item) => {
        const target = targetByConversation.get(item.info.id);
        if (target?.includeConversation) return true;
        // An ordinary thread Socket event normally does not need a main-timeline
        // read. A DM whose unread latest is this exact thread reply is the
        // narrow exception: that bounded slice is the proof that lets the
        // thread card (or, once read elsewhere, Slack's thread cursor) safely
        // replace the bare DM card.
        const isDirect =
          item.info.is_im === true || item.base.is_im === true ||
          item.info.is_mpim === true || item.base.is_mpim === true;
        const latest = item.info.latest;
        return Boolean(
          isDirect &&
            item.display > 0 &&
            isSlackTimestamp(latest?.ts) &&
            isSlackTimestamp(latest?.thread_ts) &&
            latest.thread_ts !== latest.ts &&
            target?.threads.some(
              (thread) =>
                thread.threadTs === latest.thread_ts &&
                thread.activityTs === latest.ts,
            ),
        );
      })
    : selectSlackConversationEnrichCandidates(unread, enrichCap);
}

// Phase 1: who and what this read covers. {read} for the next phases, or
// {result} to end it here.
async function discoverSlackNotificationRead(identity, options, ctx) {
  const {
    slackTagNotificationReadMeta, currentSlackSocketObservation, knownSlackConversationActivity,
    selectSlackConversationProbeCandidates, SLACK_NOTIF_CONCURRENCY,
  } = ctx;
  const {
    targets = null,
    priority = "background",
    signal,
    scanCap = ctx.SLACK_NOTIF_SCAN_CAP,
    enrichCap = ctx.SLACK_NOTIF_ENRICH_CAP,
    threadProbeCap = ctx.SLACK_THREAD_PROBE_CAP,
    limited = false,
  } = options;
  const token = identity.token;
  const normalizedTargets = normalizeSlackNotificationTargets(targets);
  const targeted = normalizedTargets !== null;
  const targetByConversation = slackReadTargetsByConversation(normalizedTargets);
  if (!token) {
    return {
      result: slackTagNotificationReadMeta(
        { configured: false, notifications: [] },
        { partialFailures: [], recoverable: false },
      ),
    };
  }

  const partialFailures = [];
  const read = {
    identity, token, priority, signal, enrichCap, threadProbeCap, limited,
    targeted, targetByConversation, provedTargetKeys: new Set(), completedTargetKeys: new Set(),
    partialFailures,
    noteFailure: (failure) => {
      if (failure) partialFailures.push(failure);
    },
    socketObservation: currentSlackSocketObservation(),
    missedRealtimeActivity: false,
    missedRealtimeActivities: [],
    observeConversationActivity: (conversationId, activityTs) =>
      observeSlackReadActivity(read, ctx, conversationId, activityTs),
  };
  const authed = await authSlackNotificationRead(read, ctx);
  if (authed.result) return authed;
  const listed = await listSlackNotificationConversations(read, ctx);
  if (listed.result) return listed;
  const { conversations } = listed;

  // Probe DMs and group DMs first, then private channels, then public ones, and
  // bound the per-conversation fan-out so a heavily-subscribed account stays fast.
  // Within a rank, order by the freshest activity we KNOW (the Socket Mode /
  // prior-read activity index — real message timestamps), then by id as a stable
  // tiebreak. `conversations.list` order is not stable across calls and channels
  // expose no message time here, so without this the scan cap admits a different
  // set each read: a channel's card flickers in and out, and a channel that just
  // got an @here can fall outside the cap and never be checked at all (the
  // 2026-07-28 missed-@here / flicker bug). `c.updated` is only a last-resort
  // fallback — it tracks SETTINGS changes, not messages.
  rankScanCandidates(conversations, knownSlackConversationActivity);
  const scanned = targeted
    ? conversations
    : selectSlackConversationProbeCandidates(conversations, scanCap);

  // One conversations.info per conversation tells us `last_read` and the `latest`
  // message ts; anything newer than last_read is unread.
  read.probed = await mapLimit(
    scanned,
    SLACK_NOTIF_CONCURRENCY,
    (c) => probeSlackNotificationConversation(c, read, ctx),
    { signal },
  );
  read.capped = selectSlackNotificationEnrich(read, read.probed.filter(Boolean), ctx);
  return { read };
}

// Phase 2: one unread slice per capped conversation (read.unreadSlices, and the
// socket generation at its launch in read.unreadSliceSocketEventSeqs), with a
// DM's recent thread roots merged in where the slice's bound can omit them.
async function enrichSlackNotificationRead(read, ctx) {
  const {
    slackApiGet, slackNotificationSocketActivityGeneration, slackUnreadSlice, slackHistoryThreadRoots,
    rotateSlackCandidates, SLACK_NOTIF_CONCURRENCY, SLACK_NOTIF_ENRICH_CAP, SLACK_DIRECT_ROOT_RECOVERY_CAP,
  } = ctx;
  const { token, priority, signal, myId, capped, noteFailure } = read;
  // Read each bounded timeline before deciding which thread roots to probe. A
  // direct-message `conversations.info.latest` normally carries `thread_ts`,
  // but Slack sometimes omits that parent even while history still includes its
  // root with `latest_reply`. Reusing these slices below avoids a second history
  // fan-out and lets the same sweep build the owning thread card rather than a
  // bare DM fallback that cannot route `u` to the reply.
  const unreadSliceReads = await mapLimit(
    capped,
    SLACK_NOTIF_CONCURRENCY,
    async (item) => {
      // This fence must precede the REST read it authorizes. A Socket event
      // arriving while history is in flight means the completed slice is not a
      // safe basis for ownership transfer or a later channel-cursor advance.
      const socketEventSeqAtSliceLaunch = slackNotificationSocketActivityGeneration({
        id: item.info.id,
      });
      const slice = await slackUnreadSlice(
        token,
        item.info.id,
        item.lastRead,
        myId,
        { priority, signal },
      );
      if (slice.readFailure) noteFailure(slice.readFailure);
      return { conversationId: item.info.id, slice, socketEventSeqAtSliceLaunch };
    },
    { signal },
  );
  const unreadSlices = new Map();
  const unreadSliceSocketEventSeqs = new Map();
  for (const sliceRead of unreadSliceReads.filter(Boolean)) {
    unreadSlices.set(sliceRead.conversationId, sliceRead.slice);
    unreadSliceSocketEventSeqs.set(
      sliceRead.conversationId,
      sliceRead.socketEventSeqAtSliceLaunch,
    );
  }
  Object.assign(read, { unreadSlices, unreadSliceSocketEventSeqs });

  // When a direct-message thread root predates the DM's channel cursor, the
  // unread slice's `oldest` bound can legitimately omit it. The suspicious
  // shape is precise: Slack says the DM has unread activity, its bounded
  // top-level slice is complete and empty, and `latest` omitted a parent ts.
  // Read one recent root page only for that shape, then still require the
  // root's `latest_reply` to equal the exact latest activity below.
  const directRootRecoveryCandidates = capped.filter((item) => {
    const isDirect =
      item.info.is_im === true || item.base.is_im === true ||
      item.info.is_mpim === true || item.base.is_mpim === true;
    const slice = unreadSlices.get(item.info.id);
    return Boolean(
      isDirect &&
        item.display > 0 &&
        isSlackTimestamp(item.latestTs) &&
        !isSlackTimestamp(item.info.latest?.thread_ts) &&
        slice &&
        !slice.readFailure &&
        !slice.truncated &&
        slice.unreadCount === 0 &&
        !slice.threadRoots.some((root) => root.latestReplyTs === item.latestTs),
    );
  });
  // Exact Socket target batches can legitimately contain more than the normal
  // 25 enrichment rows. Never let recovery push either path above the 30-call
  // history burst; a zero budget there simply defers this optional discovery
  // to the next bounded broad pass.
  const directRootRecoveryCapacity = Math.min(
    SLACK_DIRECT_ROOT_RECOVERY_CAP,
    Math.max(
      0,
      SLACK_NOTIF_ENRICH_CAP + SLACK_DIRECT_ROOT_RECOVERY_CAP - capped.length,
    ),
  );
  const directRootsMissingFromUnreadSlice = rotateSlackCandidates(
    directRootRecoveryCandidates,
    directRootRecoveryCapacity,
    "direct-root",
  );
  const recentDirectRoots = await mapLimit(
    directRootsMissingFromUnreadSlice,
    SLACK_NOTIF_CONCURRENCY,
    async (item) => {
      try {
        const history = await slackApiGet(
          "conversations.history",
          token,
          { channel: item.info.id, limit: 50 },
          { priority, signal },
        );
        if (!history.ok || !Array.isArray(history.messages)) {
          noteFailure(
            slackReadFailure(
              "conversations.history.direct-root",
              history.error ? history : "invalid_response",
            ),
          );
          return null;
        }
        return [item.info.id, slackHistoryThreadRoots(history.messages, myId)];
      } catch (error) {
        noteFailure(slackReadFailure("conversations.history.direct-root", error));
        return null;
      }
    },
    { signal },
  );
  for (const [conversationId, roots] of recentDirectRoots.filter(Boolean)) {
    const slice = unreadSlices.get(conversationId);
    if (!slice) continue;
    const rootsByThread = new Map(
      [...slice.threadRoots, ...roots].map((root) => [root.threadTs, root]),
    );
    unreadSlices.set(conversationId, {
      ...slice,
      threadRoots: [...rootsByThread.values()],
    });
  }
}

// The DM thread roots this read's REST answers name, registered in the thread
// registry (with the viewer's hints) for this pass's priority set.
function registerSlackRestDiscoveredThreads(read, ctx) {
  const { registerSlackThread, slackSocketThreadParticipantHint } = ctx;
  const { myId, probed, capped, unreadSlices } = read;
  // conversations.history can omit an ordinary reply as a top-level timeline
  // item, but conversations.info on a DM/group-DM still exposes that reply as
  // `latest` with its root in `thread_ts`. Socket Mode normally registers the
  // root immediately; this REST hint is the correctness floor when that event
  // was missed. Force the newly discovered root into THIS bounded thread pass,
  // otherwise an older followed thread in the same DM can win the fair per-
  // conversation slot and delay (or strand) the unread reply.
  const restDiscoveredThreads = [];
  for (const item of probed.filter(Boolean)) {
    const isDirect =
      item.info.is_im === true || item.base.is_im === true ||
      item.info.is_mpim === true || item.base.is_mpim === true;
    const latest = item.info.latest;
    if (
      !isDirect ||
      !isSlackTimestamp(latest?.ts) ||
      !isSlackTimestamp(latest?.thread_ts) ||
      latest.thread_ts === latest.ts
    ) {
      continue;
    }
    const thread = {
      channel: item.info.id,
      threadTs: latest.thread_ts,
      lastActivityTs: latest.ts,
    };
    registerSlackThread(thread.channel, thread.threadTs, thread.lastActivityTs, {
      participantHint: slackSocketThreadParticipantHint(latest, myId),
    });
    restDiscoveredThreads.push(thread);
  }

  // Some direct-message info responses omit `latest.thread_ts`. Its history
  // root is equally authoritative only when its `latest_reply` exactly matches
  // the conversation's newest activity; otherwise a newer top-level DM must
  // remain a conversation card. The pre-read above also puts this root into the
  // priority set so an older followed thread cannot postpone it.
  for (const item of capped) {
    const isDirect =
      item.info.is_im === true || item.base.is_im === true ||
      item.info.is_mpim === true || item.base.is_mpim === true;
    if (!isDirect || !isSlackTimestamp(item.latestTs)) continue;
    const root = unreadSlices
      .get(item.info.id)
      ?.threadRoots.find((candidate) => candidate.latestReplyTs === item.latestTs);
    if (!root) continue;
    const thread = {
      channel: item.info.id,
      threadTs: root.threadTs,
      lastActivityTs: root.latestReplyTs,
    };
    registerSlackThread(thread.channel, thread.threadTs, thread.lastActivityTs, {
      participantHint: root.participantHint,
      ...(typeof root.subscribedHint === "boolean"
        ? { subscribedHint: root.subscribedHint }
        : {}),
    });
    restDiscoveredThreads.push(thread);
  }
  return restDiscoveredThreads;
}

// Phase 3: the thread side. The roots REST and the channel slices found join
// the thread registry, and the thread cards are built (read.threadCards,
// read.observedThreadCardIds, read.directThreadsReadUpstream). {result} ends
// the read when a Connect replaced the token during the slices.
async function reconcileSlackNotificationRead(read, ctx) {
  const {
    slackNotif, slackNotificationIdentityIsCurrent, slackTagNotificationReadMeta, registerSlackThread,
    isSlackThreadFollowed, slackTrackedThreadPriority, slackChannelNotifyLevel, slackThreadNotifications,
  } = ctx;
  const {
    identity, myId, teamId, teamUrl, priority, signal, threadProbeCap, targeted, targetByConversation,
    provedTargetKeys, completedTargetKeys, partialFailures, noteFailure, probed, capped, unreadSlices,
  } = read;
  // Connect may have replaced the token while these slices were in flight.
  // Everything below up to the thread probes writes the durable thread
  // registry, so never let the old workspace's roots (and its viewer's hints)
  // land in the new identity's; readSlackNotifications retries this read.
  if (!slackNotificationIdentityIsCurrent(identity)) {
    return {
      result: slackTagNotificationReadMeta(
        { configured: true, notifications: [] },
        { partialFailures, recoverable: true },
      ),
    };
  }
  const restDiscoveredThreads = registerSlackRestDiscoveredThreads(read, ctx);

  // Every read registers its channel slices' roots, a Socket target read too (a
  // delivered top-level event's slice can show a reply the socket missed); only
  // a non-targeted read spends probe slots on them. A discovered root stays
  // pending until a probe reads it, so neither mode can use up its novelty.
  const channelThreadDiscovery = discoverSlackChannelThreadsFromSlices(capped, unreadSlices, {
    slackNotif,
    identityIsCurrent: () => slackNotificationIdentityIsCurrent(identity),
    registerSlackThread,
    isSlackThreadFollowed,
    slackTrackedThreadPriority,
    slackChannelNotifyLevel,
  });

  // Build thread ownership first. A complete conversation slice may suppress
  // an ordinary reply only when this same sweep positively built the matching
  // thread card. If Socket Mode missed the reply or the bounded thread registry
  // cannot reach it, the conversation card remains as the fail-open fallback.
  const infoById = new Map(probed.filter(Boolean).map((p) => [p.info.id, p.info]));
  const directThreadsReadUpstream = new Map();
  const threadCards = await slackThreadNotifications(
    identity,
    myId,
    teamId,
    teamUrl,
    infoById,
    noteFailure,
    {
      priority,
      signal,
      directThreadsReadUpstream,
      trackedOverride: targeted
        ? [...targetByConversation.values()].flatMap((target) =>
          target.threads.map((thread) => ({
            channel: thread.conversationId,
            threadTs: thread.threadTs,
            lastActivityTs: thread.activityTs,
            mentionActivityTs: thread.mentionActivityTs,
          })))
        : null,
      ...(!targeted ? { probeLimit: threadProbeCap } : {}),
      ...(!targeted ? { priorityTracked: restDiscoveredThreads } : {}),
      ...(!targeted
        ? {
            channelPriorityTracked: channelThreadDiscovery.candidates,
            caughtUpKeys: channelThreadDiscovery.caughtUpKeys,
          }
        : {}),
      onTargetProof: targeted
        ? (thread) => {
            provedTargetKeys.add(
              slackNotificationTargetKey(thread.channel, thread.threadTs),
            );
          }
        : undefined,
      onTargetCompletion: targeted
        ? (thread) => {
            completedTargetKeys.add(
              slackNotificationTargetKey(thread.channel, thread.threadTs),
            );
          }
        : undefined,
    },
  );
  Object.assign(read, {
    threadCards,
    observedThreadCardIds: new Set(threadCards.map((card) => card.id)),
    threadOwnershipProofs: [],
    directThreadsReadUpstream,
  });
  if (slackNotificationIdentityIsCurrent(identity)) {
    rememberSlackDirectThreadReads(slackNotif.directThreadReads, directThreadsReadUpstream);
  }
  return {};
}

// Phase 4: the conversation cards (each capped conversation's slice, minus
// what a thread card owns) and the tagged result, both card kinds in it.
async function emitSlackNotificationRead(read, ctx) {
  const {
    slackNotif, slackConversationLatestReadInThread, dismissSlackNotifThrough, slackChannelNotifyLevel,
    slackResolveUserName, slackDecodeText, slackTagNotificationReadMeta, SLACK_NOTIF_CONCURRENCY,
  } = ctx;
  const {
    identity, myId, teamId, teamUrl, priority, signal, limited, targeted, targetByConversation,
    provedTargetKeys, completedTargetKeys, partialFailures, noteFailure, socketObservation, base,
    capped, unreadSlices, unreadSliceSocketEventSeqs, threadCards, observedThreadCardIds,
    threadOwnershipProofs, directThreadsReadUpstream,
  } = read;
  const convCtx = {
    unreadSlices,
    unreadSliceSocketEventSeqs,
    targeted,
    targetByConversation,
    observedThreadCardIds,
    threadOwnershipProofs,
    directThreadReadThrough: (key) =>
      slackDirectThreadReadThrough(slackNotif.directThreadReads, directThreadsReadUpstream, key),
    provedTargetKeys,
    completedTargetKeys,
    identity,
    myId,
    teamId,
    teamUrl,
    priority,
    signal,
    observeConversationActivity: read.observeConversationActivity,
    slackConversationLatestReadInThread,
    dismissSlackNotifThrough,
    slackChannelNotifyLevel,
    slackResolveUserName,
    slackDecodeText,
  };
  const built = await mapLimit(
    capped,
    SLACK_NOTIF_CONCURRENCY,
    (item) => buildSlackConversationCard(item, convCtx),
    { signal },
  );
  if (signal?.aborted) {
    noteFailure(
      slackReadFailure(
        "notification-deadline",
        signal.reason || "slack_notification_deadline",
      ),
    );
  }
  // The missed-activity fields are read only now: building the cards above
  // observes each conversation's activity.
  return slackTagNotificationReadMeta(
    { ...base, notifications: [...built.filter(Boolean), ...threadCards] },
    {
      partialFailures,
      recoverable: partialFailures.some((failure) => failure.recoverable),
      missedRealtimeActivity: read.missedRealtimeActivity,
      missedRealtimeActivities: read.missedRealtimeActivities,
      socketGeneration: socketObservation.generation,
      teamId,
      viewerId: myId,
      threadOwnershipProofs,
      targeted,
      limited,
      provedTargets: [...provedTargetKeys],
      completedTargets: [...completedTargetKeys],
    },
  );
}

export {
  SLACK_NOISE_SUBTYPES,
  SLACK_REALTIME_IGNORED_SUBTYPES,
  latestSlackMessageTs,
  slackConversationUrl,
  slackAppUrl,
  slackThreadUrl,
  slackReadFailure,
  slackMessageIsNotificationActivity,
  slackMessageIsConversationVisible,
  slackNotificationTargetKey,
  normalizeSlackNotificationTargets,
  selectSlackThreadCandidates,
  discoverSlackChannelThreadsFromSlices,
  planSlackThreadProbes,
  rankScanCandidates,
  rememberSlackDirectThreadReads,
  slackDirectThreadReadThrough,
  discoverSlackNotificationRead,
  enrichSlackNotificationRead,
  reconcileSlackNotificationRead,
  emitSlackNotificationRead,
};


// ---------------------------------------------------------------------------
// Slack notification reader — the read / refresh / recovery / revalidate /
// target-refresh / socket-catch-up orchestration. Moved from server.js in the
// 2026-09 refactor (refactor-history.md); every index.js primitive it uses
// arrives in one of the service objects (4.22a: transport, identity, names,
// notifState, cards, readState) or notifications/limits, destructured below
// under the same names; timers, isShuttingDown and logger (as `log`) arrive as
// their own arguments. The card builders + selection helpers above are in
// this same module and are called directly. index.js keeps the low-level
// primitives, the SSE broadcast and the socket supervisor, groups them, and
// calls the returned API.
// ---------------------------------------------------------------------------
export function createSlackNotificationReader({
  transport, identity, names, notifState, cards, readState, notifications, logger, limits, timers, isShuttingDown,
}) {
  // The service objects index.js builds (slackServices, phase 4 increment
  // 4.22a), taken apart under the names the body has always used.
  const {
    slackApiGet, withSlackTelemetry, slackCooldowns, slackErrorMessage, mapSlack,
    withSlackNotificationReadDeadline, slackNotificationIsTerminallyAbsent, slackSocketSupervisor,
    slackEventDelivery, slackRealtimeConfigured, slackRealtimeLabel, currentSlackSocketObservation,
    slackSocketObservationCoversActivity, slackNotificationSocketActivityGeneration,
    applySlackProvedSocketPayload, slackSocketThreadParticipantHint,
  } = transport;
  const {
    slackUserToken, slackNotificationCredentialFingerprint, slackNotificationIdentitySnapshot,
    slackNotificationIdentityIsCurrent, slackTagNotificationResult, slackNotificationResultIdentity,
    slackNotificationResultIsCurrent, slackActivityIdentityKey, currentSlackActivityIdentity,
    reconcileSlackNotificationOwner, setSlackConversationActivityIdentity,
  } = identity;
  const {
    slackConversationName, slackCachedUserProfile, slackResolveUserName, slackDecodeText,
    slackReferencedUserIds, adoptSlackUserNameIdentity,
  } = names;
  const {
    slackNotif, scheduleSlackNotifStateSave, cacheSlackNotificationResult, registerSlackThread,
    isSlackThreadFollowed, updateSlackThreadMentionScan, dismissSlackNotifThrough,
    registerSlackConversationActivity, knownSlackConversationActivity, compareSlackTrackedThreads,
    slackTrackedThreadPriority, slackNotifActivityTs, slackChannelNotifyLevel,
  } = notifState;
  const {
    slackThreadCardPassesSubscription, slackNotificationSurvivesCurrentLevel,
    slackNotificationSurvivesDismissWatermark,
  } = cards;
  const {
    slackListConversations, slackUnreadSlice, slackHistoryThreadRoots,
    slackConversationLatestReadInThread, selectSlackConversationProbeCandidates,
    selectSlackConversationEnrichCandidates, rotateSlackCandidates, slackTagNotificationReadMeta,
    slackNotificationReadMeta,
  } = readState;
  const { notificationStore, broadcastSlackChange, broadcastSlackChangeForConversations } = notifications;
  const {
    SLACK_NOTIF_CONCURRENCY, SLACK_NOTIF_SCAN_CAP, SLACK_NOTIF_ENRICH_CAP,
    SLACK_NOTIF_REVALIDATE_CAP, SLACK_NOTIF_LAST_GOOD_CAP, SLACK_THREAD_PROBE_CAP,
    SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP, SLACK_DIRECT_ROOT_RECOVERY_CAP,
    SLACK_NOTIF_ROUTINE_SCAN_CAP, SLACK_NOTIF_ROUTINE_ENRICH_CAP, SLACK_NOTIF_ROUTINE_THREAD_CAP,
    SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP, SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
    SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP, SLACK_NOTIF_FULL_REFRESH_MS, SLACK_NOTIF_SERVER_REFRESH_MS,
    SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS, SLACK_NOTIF_RECOVERY_TICK_MS, SLACK_NOTIF_RECOVERY_ENABLED,
    SLACK_NOTIF_RETRY_BASE_MS, SLACK_REVALIDATE_FLOOR_MS, SLACK_NOTIF_REVALIDATE_MS,
    SLACK_EVENT_TARGET_QUEUE_CAP, SLACK_EVENT_TARGET_BATCH_CAP, SLACK_EVENT_TARGET_DEBOUNCE_MS,
    SLACK_EVENT_TARGET_RETRY_BASE_MS, SLACK_EVENT_TARGET_PROOF_ATTEMPTS,
    SLACK_EVENT_TARGET_DEFERRED_EVENT_CAP,
  } = limits;
  // The reader's diagnostics; a line with its own tag ("[slack-revalidate] …") keeps it.
  const log = logger ?? createLogger("slack-notifications");
  // The recovery retry and tick and the target debounce: the notifications
  // feature's ctx.timers facade from server/index.js (3.20b), else the globals.
  const setTimeout = timers?.setTimeout ?? globalThis.setTimeout;
  const clearTimeout = timers?.clearTimeout ?? globalThis.clearTimeout;
  const setInterval = timers?.setInterval ?? globalThis.setInterval;
  const clearInterval = timers?.clearInterval ?? globalThis.clearInterval;
  // The tick's named interval (5.26): the facade's every ("slack.notif-recovery"
  // in /api/diagnostics), else an unref'd setInterval. Either returns its cancel.
  const every = timers?.every ?? ((_name, ms, fn, { unref = true } = {}) => {
    const handle = setInterval(fn, ms);
    if (unref) handle?.unref?.();
    return () => clearInterval(handle);
  });

  // The event target-refresh lane state (was module-scope in server.js).
  let slackTargetRefreshTimer = null;
  let slackTargetRefreshTimerAt = 0;
  let slackTargetRefreshPromise = null;
  const slackPendingEventTargets = new Map();
  // The recovery tick's own read-state check (revalidateSlackCacheOnTick).
  let slackRevalidateTickPromise = null;
  // Throttles for the [slack-revalidate] lines that report no removal, and for
  // the full-read lines (logSlackProofSkipped); separate so neither hides the other.
  let slackRevalidateQuietLoggedAt = 0;
  let slackRevalidateQuietSuppressed = 0;
  let slackProofSkipLoggedAt = 0;
  let slackProofSkipSuppressed = 0;

function retireSlackTrackedThreadIfUnfollowed(channel, threadTs) {
  // A durable app-owned follow is a standing request to resume notifications if
  // the viewer later regains channel access. Keep that root probeable, but a
  // merely discovered inaccessible thread can be retired permanently.
  if (isSlackThreadFollowed(channel, threadTs)) return;
  delete slackNotif.durable.threads[`${channel}:${threadTs}`];
  scheduleSlackNotifStateSave();
}

async function slackThreadNotifications(
  identity,
  myId,
  teamId,
  teamUrl,
  infoById = new Map(),
  onReadFailure = () => {},
  {
    trackedOverride = null,
    priority = "background",
    signal,
    probeLimit = SLACK_THREAD_PROBE_CAP,
    priorityTracked = [],
    channelPriorityTracked = [],
    caughtUpKeys = new Set(),
    directThreadsReadUpstream = null,
    onTargetProof = () => {},
    onTargetCompletion = () => {},
  } = {},
) {
  const token = identity.token;
  const { exactTargets, tracked, priorityByKey, unsubscribedProbeKeys } =
    planSlackThreadProbes(
      { probeLimit, trackedOverride, priorityTracked, channelPriorityTracked, caughtUpKeys },
      {
        slackNotif,
        isSlackThreadFollowed,
        compareSlackTrackedThreads,
        slackTrackedThreadPriority,
        SLACK_THREAD_PROBE_CAP,
        SLACK_THREAD_UNSUBSCRIBED_PROBE_CAP,
      },
    );
  if (!tracked.length) return [];

  const threadCtx = {
    slackNotif,
    identity,
    myId,
    teamId,
    teamUrl,
    priority,
    signal,
    token,
    exactTargets,
    priorityByKey,
    unsubscribedProbeKeys,
    infoById,
    directThreadsReadUpstream,
    onReadFailure,
    onTargetProof,
    onTargetCompletion,
    slackApiGet,
    slackNotificationIdentityIsCurrent,
    slackNotificationIsTerminallyAbsent,
    retireSlackTrackedThreadIfUnfollowed,
    registerSlackThread,
    slackReferencedUserIds,
    isSlackThreadFollowed,
    slackResolveUserName,
    slackDecodeText,
    slackChannelNotifyLevel,
    updateSlackThreadMentionScan,
  };
  const cards = await mapLimit(
    tracked,
    SLACK_NOTIF_CONCURRENCY,
    async (t) => {
      let failed = false;
      const card = await buildSlackThreadCard(t, {
        ...threadCtx,
        onReadFailure: (failure) => {
          failed = true;
          onReadFailure(failure);
        },
      });
      // A probe that read Slack without a failure settles a discovered channel
      // root (whichever tier probed it); a failed, aborted or rate-limited one
      // leaves it pending for the next sweep.
      if (!failed && slackNotificationIdentityIsCurrent(identity)) {
        slackNotif.pendingChannelThreads.delete(`${t.channel}:${t.threadTs}`);
      }
      return card;
    },
    { signal },
  );
  return cards.filter(Boolean);
}

  // The read phases' collaborators (4.22b), under the names above.
  const readCtx = {
    slackApiGet, slackErrorMessage, currentSlackSocketObservation, slackSocketObservationCoversActivity,
    slackNotificationSocketActivityGeneration, slackSocketThreadParticipantHint,
    slackNotificationIdentityIsCurrent, slackActivityIdentityKey, reconcileSlackNotificationOwner,
    setSlackConversationActivityIdentity, adoptSlackUserNameIdentity, slackResolveUserName, slackDecodeText,
    slackNotif, registerSlackThread, isSlackThreadFollowed, dismissSlackNotifThrough,
    registerSlackConversationActivity, knownSlackConversationActivity, slackTrackedThreadPriority,
    slackChannelNotifyLevel, slackListConversations, slackUnreadSlice, slackHistoryThreadRoots,
    slackConversationLatestReadInThread, selectSlackConversationProbeCandidates,
    selectSlackConversationEnrichCandidates, rotateSlackCandidates, slackTagNotificationReadMeta,
    slackThreadNotifications, SLACK_NOTIF_CONCURRENCY, SLACK_NOTIF_SCAN_CAP, SLACK_NOTIF_ENRICH_CAP,
    SLACK_THREAD_PROBE_CAP, SLACK_DIRECT_ROOT_RECOVERY_CAP,
  };

// One read for `identity` (a slackNotificationIdentitySnapshot), options
// {targets, priority, signal, scanCap, enrichCap, threadProbeCap, limited}: the
// discover, enrich, reconcile and emit phases above, which may end it early.
async function readSlackNotificationsForIdentity(identity, options = {}) {
  const discovered = await discoverSlackNotificationRead(identity, options, readCtx);
  if (discovered.result) return discovered.result;
  const { read } = discovered;
  await enrichSlackNotificationRead(read, readCtx);
  const reconciled = await reconcileSlackNotificationRead(read, readCtx);
  if (reconciled.result) return reconciled.result;
  return emitSlackNotificationRead(read, readCtx);
}

async function readSlackNotifications(options = {}) {
  // A Connect can land at any await boundary in the workspace-wide sweep.
  // Discard the whole result and retry under one fresh identity instead of
  // mixing names/data across workspaces or letting stale data refill the cache.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const identity = slackNotificationIdentitySnapshot();
    const result = await readSlackNotificationsForIdentity(identity, options);
    if (slackNotificationIdentityIsCurrent(identity)) {
      return slackTagNotificationReadMeta(
        slackTagNotificationResult(result, identity),
        slackNotificationReadMeta(result),
      );
    }
    if (options.signal?.aborted) return result;
  }
  const identity = slackNotificationIdentitySnapshot();
  return slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        configured: !!identity.token,
        notifications: [],
        error: "Slack connection changed while notifications were loading. Refresh again.",
      },
      identity,
    ),
    { partialFailures: [], recoverable: true },
  );
}

async function revalidateSlackCache({
  force = false,
  ids = null,
  socketEventGenerationAtLaunch = null,
  signal = null,
  // Who asked, for the [slack-revalidate] log: "proof" (a full read's retained
  // cards), "request" (a returning tab's GET) or "tick" (the recovery tick).
  trigger = "request",
  // A failed check arms the broad 2/4/8/16s recovery read. The tick passes
  // false: it checks again on its own next interval, and a card whose check
  // keeps failing must not turn every interval into a workspace-wide read.
  scheduleRecoveryOnFailure = true,
  // Receives this pass's failures. The proof pass judges itself by them alone:
  // a concurrent tick's failure must not mark a clean full read proof-failed.
  failures = [],
} = {}) {
  const cachedData = slackNotif.cache.data;
  const identity = slackNotificationResultIdentity(cachedData);
  const token = identity?.token || "";
  const cached = cachedData?.notifications;
  if (!token || !cached?.length || !slackNotificationIdentityIsCurrent(identity)) return false;
  if (!force && Date.now() - slackNotif.timing.revalidatedAt < SLACK_REVALIDATE_FLOOR_MS) return false;
  slackNotif.timing.revalidatedAt = Date.now();
  const requested = ids ? new Set(ids) : null;
  const eligible = cached.filter((notification) => !requested || requested.has(notification.id));
  const targetCount = Math.min(SLACK_NOTIF_REVALIDATE_CAP, eligible.length);
  const targetStart = eligible.length ? slackNotif.offsets.revalidation % eligible.length : 0;
  const targets = new Set();
  for (let index = 0; index < targetCount; index += 1) {
    targets.add(eligible[(targetStart + index) % eligible.length].id);
  }
  if (eligible.length) slackNotif.offsets.revalidation = (targetStart + targetCount) % eligible.length;
  const offsetAfter = slackNotif.offsets.revalidation;
  const socketEventFloor = Number.isSafeInteger(socketEventGenerationAtLaunch)
    ? socketEventGenerationAtLaunch
    : slackNotif.activity.eventSeq;
  const confirmedUnreadIds = new Set();
  const myId = currentSlackActivityIdentity()?.viewerId || null;
  // Locals the per-card revalidators need, threaded through one context object so
  // each phase (thread / mention-scan / conversation) stays module
  // scope and byte-identical to the inline callback it was lifted from.
  // `failures` collects this pass's failures (noteSlackRevalidationFailure).
  const rctx = { token, identity, myId, signal, confirmedUnreadIds, failures };
  const report = { trigger, checked: targets.size, removedIds: [], raceKept: 0, outcome: null };
  try {
    return await revalidateSlackTargets({
      cachedData, identity, cached, targets, socketEventFloor, rctx, report,
    });
  } finally {
    if (rctx.failures.length && scheduleRecoveryOnFailure) {
      slackNotif.recovery.attempts = Math.max(slackNotif.recovery.attempts, 1);
      scheduleSlackNotificationRecovery();
    }
    // A tick pass a newer read superseded proved nothing: give its rotation
    // window back so the next interval checks the same cards, unless another
    // pass has moved the offset since.
    if (
      trigger === "tick" &&
      report.outcome === "superseded" &&
      slackNotif.offsets.revalidation === offsetAfter
    ) {
      slackNotif.offsets.revalidation = targetStart;
    }
    logSlackRevalidation(report, rctx);
  }
}

// The checking half of revalidateSlackCache: run the per-card checks, then drop
// the cards Slack proved read (or gone) from the cache and resolve them in the
// store as "read-upstream". `report` gathers what happened for the log line.
async function revalidateSlackTargets({
  cachedData, identity, cached, targets, socketEventFloor, rctx, report,
}) {
  const { signal, confirmedUnreadIds } = rctx;
  const stillUnread = await mapLimit(cached, SLACK_NOTIF_CONCURRENCY, async (n) => {
    if (targets && !targets.has(n.id)) return n;
    return revalidateSlackNotificationCard(n, rctx);
  }, { signal });
  if (signal?.aborted) {
    noteSlackRevalidationFailure(
      signal.reason || "slack_notification_deadline",
      rctx,
    );
    report.outcome = "aborted";
    return false;
  }
  if (
    slackNotif.cache.data !== cachedData ||
    !slackNotificationIdentityIsCurrent(identity)
  ) {
    report.outcome = "superseded";
    return false;
  }
  const guardedStillUnread = stillUnread.map((notification, index) => {
    if (notification) return notification;
    const original = cached[index];
    if (
      slackNotif.refresh.pending ||
      slackNotificationSocketActivityGeneration(original) > socketEventFloor
    ) {
      // A Socket event/policy update raced the full refresh or its proof pass.
      // Preserve the card until the guaranteed follow-up reconstructs it. The
      // ordinary activity index is deliberately NOT used here: REST reads also
      // advance it, and mistaking those observations for a race preserved cards
      // the user had genuinely read forever.
      report.raceKept += 1;
      return original;
    }
    return null;
  });
  const notifications = guardedStillUnread.filter(Boolean);
  const remainingIds = new Set(notifications.map((notification) => notification.id));
  const removedIds = cached
    .filter((notification) => targets.has(notification.id) && !remainingIds.has(notification.id))
    .map((notification) => notification.id);
  report.removedIds = removedIds;
  for (const id of confirmedUnreadIds) slackNotif.quarantinedIds.delete(id);
  for (const id of removedIds) slackNotif.quarantinedIds.delete(id);
  const changed =
    notifications.length !== cached.length ||
    notifications.some((notification, index) => notification !== cached[index]);
  if (!changed) return false;
  slackNotif.cache.data = slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        ...cachedData,
        notifications,
      },
      identity,
    ),
    slackNotificationReadMeta(cachedData),
  );
  updateSlackLastGoodNotifications(
    slackNotif.cache.data,
    slackNotificationReadMeta(slackNotif.cache.data),
  );
  for (const id of removedIds) {
    notificationStore?.resolve(`slack:${id}`, "read-upstream");
  }
  return true;
}

// One [slack-revalidate] line per check that removed a card, so the log shows
// when a read on another device cleared which card. A check that removed
// nothing but failed, was aborted by its deadline, lost a race or was
// superseded by a newer read logs at most once per 10 minutes (with a count of
// the ones folded into it): it explains a card that is still showing without
// repeating every tick through a Slack outage. Ids and codes only, never text.
const SLACK_REVALIDATE_QUIET_LOG_MS = 10 * 60_000;

function logSlackRevalidation(report, rctx) {
  const failures = rctx.failures;
  const removed = report.removedIds.length;
  if (!removed && !failures.length && !report.raceKept && !report.outcome) return;
  let suppressed = "";
  if (!removed) {
    const now = Date.now();
    if (now - slackRevalidateQuietLoggedAt < SLACK_REVALIDATE_QUIET_LOG_MS) {
      slackRevalidateQuietSuppressed += 1;
      return;
    }
    slackRevalidateQuietLoggedAt = now;
    if (slackRevalidateQuietSuppressed) {
      suppressed = ` (${slackRevalidateQuietSuppressed} similar since the last line)`;
      slackRevalidateQuietSuppressed = 0;
    }
  }
  const parts = [
    `checked ${report.checked}`,
    `read upstream ${removed}${removed ? ` [${report.removedIds.join(" ")}]` : ""}`,
    `still unread ${rctx.confirmedUnreadIds.size}`,
  ];
  if (report.raceKept) parts.push(`kept by a racing event ${report.raceKept}`);
  if (failures.length) parts.push(`failed ${failures.length} (${slackFailureCodeSummary(failures)})`);
  if (report.outcome) parts.push(report.outcome);
  log.warn(`[slack-revalidate] ${report.trigger}: ${parts.join(", ")}${suppressed}`);
}

// "stage:code×n" groups, e.g. "revalidate:ratelimited×2, history:internal_error×1".
function slackFailureCodeSummary(failures) {
  const counts = new Map();
  for (const failure of failures) {
    const key = failure.stage ? `${failure.stage}:${failure.code}` : String(failure.code);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts].map(([key, count]) => `${key}×${count}`).join(", ");
}

// Revalidate one cached notification card against Slack, returning the card to
// keep it (fail-open) or null to retire it. Thread vs conversation dispatch +
// the shared terminal-absence/failure catch.
async function revalidateSlackNotificationCard(n, rctx) {
  try {
    if (n.type === "thread") return await revalidateSlackThreadCard(n, rctx);
    return await revalidateSlackConversationCard(n, rctx);
  } catch (error) {
    const endpoint = n.type === "thread" ? "replies" : "info";
    if (slackNotificationIsTerminallyAbsent(error, endpoint)) return null;
    noteSlackRevalidationFailure(error, rctx);
    return n;
  }
}

// A thread card checks the THREAD-level read state on the parent (id is
// "<channel>:<thread_ts>"), not the channel cursor.
async function revalidateSlackThreadCard(n, rctx) {
  const { token, identity, signal, confirmedUnreadIds } = rctx;
  const sep = n.id.indexOf(":");
  const channel = n.id.slice(0, sep);
  const threadTs = n.id.slice(sep + 1);
  const resp = await slackApiGet(
    "conversations.replies",
    token,
    {
      channel,
      ts: threadTs,
      limit: 1,
    },
    { signal },
  );
  const parent = resp.ok ? resp.messages?.[0] : null;
  if (!parent) {
    if (!resp.ok && slackNotificationIsTerminallyAbsent(resp, "replies")) return null;
    if (!resp.ok) noteSlackRevalidationFailure(resp, rctx);
    return n; // fail open — keep the card
  }
  // A followed thread stays even when Slack never auto-subscribed the user
  // — the same override the full sweep applies (slackThreadNotifications).
  const followed = isSlackThreadFollowed(channel, threadTs);
  const level = slackChannelNotifyLevel(channel);
  if (
    !slackThreadCardPassesSubscription({
      subscribed: parent.subscribed,
      mentionCount: n.mentionCount,
      followed,
    })
  ) {
    return null;
  }
  // Same local-read floor the sweep uses: a thread has no Slack read cursor,
  // so the dismiss watermark is the authoritative "read here" signal.
  const readWatermark = slackNotif.durable.dismissed[n.id];
  const slackLastRead = parseFloat(parent.last_read || "0");
  const lastRead = Number.isFinite(readWatermark)
    ? Math.max(slackLastRead, readWatermark)
    : slackLastRead;
  // When subscription OR the channel's notification level makes a direct
  // mention the card's qualifying activity, a newer ordinary reply must
  // not keep an already-read mention alive merely because the aggregate
  // parent remains unread. Derive the policy from the shared predicate so
  // future mention-only levels cannot silently miss this lifecycle gate.
  const levelRequiresMention =
    !followed &&
    slackThreadCardPassesLevel(level, {
      mentionCount: 1,
      followed: false,
    }) &&
    !slackThreadCardPassesLevel(level, {
      mentionCount: 0,
      followed: false,
    });
  const revalidationScanKey = `${identity.epoch}:${channel}:${threadTs}`;
  const hasLatestMentionTs = isSlackTimestamp(n.latestMentionTs);
  const qualifyingMentionMayBeRead =
    !hasLatestMentionTs || parseFloat(n.latestMentionTs) <= lastRead;
  // When subscription OR the channel level makes a direct mention the qualifying
  // activity and that mention may already be read, classify the unread tail
  // before deciding (a newer ordinary reply must not keep a read mention alive).
  if (
    !followed &&
    Number(n.mentionCount) > 0 &&
    (parent.subscribed === false || levelRequiresMention) &&
    qualifyingMentionMayBeRead
  ) {
    return revalidateSlackThreadMentionScan(
      n,
      { channel, threadTs, parent, lastRead, revalidationScanKey },
      rctx,
    );
  }
  slackNotif.threadRevalidationScans.delete(revalidationScanKey);
  if (Number(parent.reply_count) === 0) return null;
  if (!isSlackTimestamp(parent.latest_reply)) return n;
  const upstreamNewest = parseFloat(parent.latest_reply);
  // Never remove an aggregate merely because its OLD cached reply was
  // read: a newer reply may have arrived before the bounded full sweep got
  // around to rebuilding the card.
  if (Number.isFinite(upstreamNewest) && upstreamNewest > lastRead) {
    confirmedUnreadIds.add(n.id);
    return n;
  }
  return null;
}

// The cached mention was read but newer thread activity appeared; scan one
// bounded oldest-first page (carrying its cursor between revalidation rounds) to
// decide whether the newer activity is another direct mention (keep) or ordinary
// chatter (retire).
async function revalidateSlackThreadMentionScan(n, { channel, threadTs, parent, lastRead, revalidationScanKey }, rctx) {
  const { token, myId, signal, confirmedUnreadIds } = rctx;
  const hasLatestMentionTs = isSlackTimestamp(n.latestMentionTs);
  const cachedNewest = parseFloat(n.latestTs || "0");
  const parentNewest = parseFloat(parent.latest_reply || "0");
  if (
    !myId ||
    !Number.isFinite(parentNewest) ||
    !isSlackTimestamp(parent.latest_reply) ||
    (hasLatestMentionTs && !Number.isFinite(cachedNewest))
  ) {
    return n;
  }
  if (parentNewest > lastRead && (!hasLatestMentionTs || parentNewest > cachedNewest)) {
    // The cached mention was read, but newer thread activity appeared
    // after the card's snapshot. A head response cannot distinguish
    // ordinary chatter (which should retire the card) from another
    // direct mention (which must keep it alive), so classify the unread
    // tail. Slack returns replies oldest-first; carry its cursor between
    // bounded revalidation rounds so >50 ordinary replies can eventually
    // become a decisive no-mention proof instead of failing open forever.
    const scanOldest = lastRead.toFixed(6);
    const scanCachedNewest = Number.isFinite(cachedNewest)
      ? cachedNewest
      : null;
    const priorScan = slackNotif.threadRevalidationScans.get(
      revalidationScanKey,
    );
    const scan =
      priorScan?.oldest === scanOldest &&
        priorScan?.cachedNewest === scanCachedNewest
        ? priorScan
        : {
            oldest: scanOldest,
            cachedNewest: scanCachedNewest,
            throughTs: parent.latest_reply,
            cursor: null,
          };
    const unread = await slackApiGet(
      "conversations.replies",
      token,
      {
        channel,
        ts: threadTs,
        oldest: scan.oldest,
        latest: scan.throughTs,
        // Include both boundaries, then apply the strict read-floor
        // predicate below. Excluding `latest` would hide the most common
        // case: the new direct mention is exactly parent.latest_reply.
        inclusive: true,
        limit: 50,
        cursor: scan.cursor || undefined,
      },
      { signal },
    );
    if (!unread.ok || !Array.isArray(unread.messages)) {
      if (scan.cursor && unread?.error === "invalid_cursor") {
        slackNotif.threadRevalidationScans.delete(revalidationScanKey);
      }
      if (
        !unread.ok &&
        slackNotificationIsTerminallyAbsent(unread, "replies")
      ) {
        slackNotif.threadRevalidationScans.delete(revalidationScanKey);
        return null;
      }
      noteSlackRevalidationFailure(
        unread.error ? unread : "invalid_response",
        rctx,
      );
      return n;
    }
    const newerMention = unread.messages.some(
      (message) =>
        message?.ts !== threadTs &&
        parseFloat(message?.ts || "0") > lastRead &&
        message?.user !== myId &&
        slackMessageIsNotificationActivity(message) &&
        slackReferencedUserIds(message).includes(myId),
    );
    if (newerMention) {
      slackNotif.threadRevalidationScans.delete(revalidationScanKey);
      confirmedUnreadIds.add(n.id);
      return n;
    }
    const nextCursor = String(
      unread.response_metadata?.next_cursor || "",
    ).trim();
    if (nextCursor) {
      slackNotif.threadRevalidationScans.set(revalidationScanKey, {
        ...scan,
        cursor: nextCursor.slice(0, 1024),
      });
      return n;
    }
    slackNotif.threadRevalidationScans.delete(revalidationScanKey);
    // Activity can advance while a cursor snapshot is being consumed.
    // Fail open once and start a fresh bounded scan next round rather
    // than treating an older exhausted snapshot as proof about it.
    if (
      compareSlackTimestamps(parent.latest_reply, scan.throughTs) > 0
    ) {
      return n;
    }
    if (unread.has_more === true) return n;
  }
  slackNotif.threadRevalidationScans.delete(revalidationScanKey);
  return null;
}

// A conversation card: conversations.info, then the DM/MPIM reliable-metadata
// path or the channel authoritative-history-slice path.
async function revalidateSlackConversationCard(n, rctx) {
  const { token, myId, signal, confirmedUnreadIds } = rctx;
  const resp = await slackApiGet(
    "conversations.info",
    token,
    { channel: n.id },
    { signal },
  );
  const info = resp.ok ? resp.channel : null;
  if (!info) {
    if (!resp.ok && slackNotificationIsTerminallyAbsent(resp, "info")) return null;
    if (!resp.ok) noteSlackRevalidationFailure(resp, rctx);
    return n; // fail open — keep the card
  }
  const isIm = info.is_im === true || n.type === "im";
  const isMpim = info.is_mpim === true || n.type === "mpim";
  if (isIm || isMpim) {
    const lastRead = parseFloat(info.last_read || "");
    const cachedNewest = parseFloat(n.latestTs || "");
    if (!Number.isFinite(lastRead) || !Number.isFinite(cachedNewest)) return n;
    // DMs expose reliable latest/unread metadata, so a cursor behind the
    // cached activity is sufficient proof that their card is still live.
    // Channel cursors are different: deleting the cached message leaves
    // last_read behind its now-nonexistent timestamp forever. Channels must
    // therefore reach the authoritative history slice below even when the
    // cursor appears to lag, or that deleted card can never retire.
    if (lastRead < cachedNewest) {
      confirmedUnreadIds.add(n.id);
      return n;
    }
    const upstreamNewest = parseFloat(info.latest?.ts || "");
    const hasDisplayCount =
      info.unread_count_display != null || info.unread_count != null;
    const display = Number(info.unread_count_display ?? info.unread_count ?? 0) || 0;
    if (!Number.isFinite(upstreamNewest) && !hasDisplayCount) return n;
    if ((Number.isFinite(upstreamNewest) && upstreamNewest > lastRead) || display > 0) {
      confirmedUnreadIds.add(n.id);
      return n;
    }
    return null;
  }

  // Public/private channel info has no trustworthy latest/unread count. A
  // successful history slice is the only proof that nothing newer still
  // passes this channel's notification level.
  const slice = await slackUnreadSlice(
    token,
    n.id,
    info.last_read || null,
    myId,
    { signal },
  );
  if (slice.readFailure) {
    if (slackNotificationIsTerminallyAbsent(slice.readFailure, "history")) return null;
    noteSlackRevalidationFailure(slice.readFailure, rctx);
    return n;
  }
  const passes = slackChannelCardPassesLevel(slackChannelNotifyLevel(n.id), {
    unreadCount: slice.unreadCount,
    mentionCount: slice.mentionCount,
    broadcastCount: slice.broadcastCount,
  });
  // A first page with no match cannot prove absence when Slack says more
  // unread history exists (notably a mention beyond the newest 50).
  if (passes) {
    confirmedUnreadIds.add(n.id);
    return n;
  }
  return slice.truncated ? n : null;
}


function updateSlackLastGoodNotifications(data, meta = {}) {
  if (!data || !meta.teamId || !meta.viewerId) return false;
  const notifications = (data.notifications || [])
    .filter(
      (notification) =>
        notification?.id &&
        notification.socketProvisional !== true &&
        slackNotificationSurvivesDismissWatermark(notification) &&
        slackNotificationSurvivesCurrentLevel(notification),
    )
    .sort((left, right) =>
      String(right.createdAt || "").localeCompare(String(left.createdAt || "")),
    )
    .slice(0, SLACK_NOTIF_LAST_GOOD_CAP);
  const next = {
    identityKey: `${meta.teamId}:${meta.viewerId}`,
    credentialFingerprint: slackNotificationCredentialFingerprint(
      slackNotificationResultIdentity(data)?.token || slackUserToken(),
    ),
    data: {
      configured: true,
      workspaceUrl: data.workspaceUrl || "https://app.slack.com",
      appUrl: data.appUrl || "slack://open",
      notifications,
    },
  };
  if (JSON.stringify(next) === JSON.stringify(slackNotif.durable.lastGood)) return false;
  slackNotif.durable.lastGood = next;
  scheduleSlackNotifStateSave();
  return true;
}

function noteSlackNotificationCooldown(failure) {
  if (failure?.paced === true) return;
  const retryAfterMs = Number(failure?.retryAfterMs);
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) return;
  const cooldownKey =
    failure?.cooldownKey ||
    slackCooldowns.methodKey(
      failure?.method,
      slackUserToken(),
    );
  const until = slackCooldowns.register(
    cooldownKey,
    retryAfterMs,
  );
  slackNotif.recovery.notBefore = Math.max(
    slackNotif.recovery.notBefore,
    until || Date.now() + retryAfterMs,
  );
}

// Record a failed check on its pass and honor its Retry-After. Whether it also arms the broad recovery read is the pass's call
// (revalidateSlackCache's scheduleRecoveryOnFailure), made once at its end.
function noteSlackRevalidationFailure(error, rctx) {
  const failure = slackReadFailure("revalidate", error);
  if (failure.retryAfterMs) noteSlackNotificationCooldown(failure);
  rctx.failures.push(failure);
}

function applySlackThreadOwnershipTransfers(proofs) {
  // Ownership transfer is neither an upstream read nor a permanent dismissal:
  // forget the obsolete unread parent while the positively-built thread card
  // represents the same activity. A later proof may legitimately restore the
  // parent if thread ownership no longer applies.
  for (const proof of proofs || []) {
    if (!proof?.id || !isSlackTimestamp(proof.throughTs)) continue;
    if (
      slackNotificationSocketActivityGeneration({ id: proof.id }) >
      (Number(proof.socketEventSeq) || 0)
    ) {
      continue;
    }
    const entity = notificationStore
      ?.list({ source: "slack" })
      .find((candidate) => candidate.id === `slack:${proof.id}`);
    // Preserve explicit user/read lifecycle state. Only the still-unread
    // duplicate needs ownership transfer.
    if (!entity || entity.state !== "unread") continue;
    const entityActivity = slackNotifActivityTs(entity.raw);
    const through = Number.parseFloat(proof.throughTs);
    if (!Number.isFinite(entityActivity) || entityActivity > through) continue;
    notificationStore.forget(entity.id, "thread-owned");
  }
}

function mergeSlackNotificationResult(result) {
  const identity = slackNotificationResultIdentity(result);
  if (slackNotificationIdentityIsCurrent(identity)) {
    applySlackConversationNames(result.notifications);
  }
  const resultMeta = slackNotificationReadMeta(result);
  const threadOwnershipProofs = new Map(
    (resultMeta.threadOwnershipProofs || [])
      .filter(
        (proof) =>
          proof?.id &&
          isSlackTimestamp(proof.throughTs) &&
          slackNotificationSocketActivityGeneration({ id: proof.id }) <=
            (Number(proof.socketEventSeq) || 0),
      )
      .map((proof) => [proof.id, Number.parseFloat(proof.throughTs)]),
  );
  let previous = slackNotif.cache.data;
  // The source cache has its own identity-scoped last-good snapshot. Seed from
  // that after a restart so the first bounded sweep is an observation merged
  // into the prior union, never a replacement with whichever 25 came first.
  const { teamId, viewerId } = slackNotificationReadMeta(result);
  const seedIdentity = teamId && viewerId ? `${teamId}:${viewerId}` : null;
  const seedCredential = slackNotificationCredentialFingerprint(identity?.token);
  const previousIsUnseededFailure =
    previous?.error && !(previous.notifications || []).length;
  if (
    (!previous || previousIsUnseededFailure) &&
    slackNotif.durable.lastGood &&
    (
      (seedIdentity && slackNotif.durable.lastGood.identityKey === seedIdentity) ||
      (seedCredential &&
        slackNotif.durable.lastGood.credentialFingerprint === seedCredential)
    )
  ) {
    const seeded = slackNotif.durable.lastGood.data;
    if (seeded?.notifications?.length) {
      previous = slackTagNotificationResult(
        {
          configured: true,
          ...seeded,
          notifications: seeded.notifications,
        },
        identity,
      );
    }
  }
  const previousIdentity = slackNotificationResultIdentity(previous);
  const sameIdentity =
    previous &&
    previousIdentity?.epoch === identity?.epoch &&
    previousIdentity?.token === identity?.token;
  if (!sameIdentity || result.configured === false) return result;

  const discovered = new Map(
    (result.notifications || [])
      .filter(
        (notification) =>
          notification?.id &&
          slackNotificationSurvivesDismissWatermark(notification) &&
          slackNotificationSurvivesCurrentLevel(notification),
      )
      .map((notification) => [notification.id, notification]),
  );
  const retainedIds = [];
  for (const notification of previous.notifications || []) {
    if (!notification?.id) continue;
    const observed = discovered.get(notification.id);
    if (observed) {
      // A targeted Socket read and a workspace-wide sweep intentionally run in
      // parallel. Never let the older snapshot finish last and roll the cache
      // back over a newer event card. Equal activity may still refresh counts,
      // titles, and previews from the latest completed read.
      const previousActivity = slackNotifActivityTs(notification);
      const observedActivity = slackNotifActivityTs(observed);
      if (
        Number.isFinite(previousActivity) &&
        (!Number.isFinite(observedActivity) || previousActivity > observedActivity)
      ) {
        discovered.set(notification.id, notification);
      }
      continue;
    }
    if (!slackNotificationSurvivesDismissWatermark(notification)) continue;
    if (!slackNotificationSurvivesCurrentLevel(notification)) continue;
    const ownershipThrough = threadOwnershipProofs.get(notification.id);
    const previousActivity = slackNotifActivityTs(notification);
    if (
      Number.isFinite(ownershipThrough) &&
      Number.isFinite(previousActivity) &&
      previousActivity <= ownershipThrough
    ) {
      continue;
    }
    discovered.set(notification.id, notification);
    retainedIds.push(notification.id);
  }
  return slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        ...previous,
        ...result,
        // Successful reads omit `error`; do not let a prior transient error
        // survive the object spread and hold recovery in degraded/retry mode.
        error: resultMeta.targeted
          ? previous.error || result.error || null
          : result.error || null,
        notifications: [...discovered.values()],
      },
      identity,
    ),
    { ...resultMeta, retainedIds },
  );
}

function scheduleSlackNotificationRecovery() {
  if (
    !SLACK_NOTIF_RECOVERY_ENABLED ||
    slackNotif.recovery.timer ||
    isShuttingDown() ||
    !slackUserToken()
  ) {
    return;
  }
  const exponent = Math.min(Math.max(slackNotif.recovery.attempts - 1, 0), 4);
  const fastDelay = Math.min(30_000, SLACK_NOTIF_RETRY_BASE_MS * 2 ** exponent);
  // A permanently inaccessible stale channel must not create a high-rate retry
  // loop forever. The first four retries are fast; the correctness floor owns
  // subsequent attempts until one clean read resets the streak.
  const backoffDelay =
    slackNotif.recovery.attempts <= 4 ? fastDelay : SLACK_NOTIF_SERVER_REFRESH_MS;
  // Slack's Retry-After is authoritative for the scheduled retry. Direct event
  // refreshes are still admitted: slackApiGet skips only the affected method.
  const delay = Math.max(backoffDelay, slackNotif.recovery.notBefore - Date.now());
  if (slackNotif.recovery.pausedForTest) {
    // Probe-only hold: record the production delay decision without allowing a
    // background retry to race the deadline assertions that inspect it.
    slackNotif.recovery.testSchedule = {
      attempts: slackNotif.recovery.attempts,
      delayMs: Math.max(0, delay),
    };
    return;
  }
  slackNotif.recovery.timer = setTimeout(() => {
    slackNotif.recovery.timer = null;
    void ensureSlackNotificationsFresh({
      force: true,
      reason: "recovery-retry",
      broadcast: true,
    }).catch((error) => {
      log.warn("Slack notification recovery retry failed:", error.message);
    }).finally(() => {
      // queueIfBusy deliberately stays false: a recovery timer that lands during
      // a limited rotation must not overlap it or turn every small floor into an
      // unconditional broad follow-up. But joining that flight consumes this
      // timer, and limited success does not satisfy an earlier broad recovery
      // obligation. Re-arm only while that obligation still exists. A joined
      // successful FULL sweep resets attempts to zero, so it needs no duplicate.
      if (slackNotif.recovery.attempts > 0 && !slackNotif.recovery.timer) {
        scheduleSlackNotificationRecovery();
      }
    });
  }, delay);
  slackNotif.recovery.timer.unref?.();
}

function noteSlackNotificationRefreshIncomplete(readOptions, recoverable = true) {
  // A limited 10s/60s observation heals on its next rotating window. Promoting
  // one omitted/expired slice into an immediate broad retry would recreate the
  // amplification these caps prevent. A broad reconstruction, however, owns
  // the normal bounded 2/4/8/16s recovery cadence even when its overall abort
  // fires before it reaches the shared incomplete-result branch below.
  if (readOptions?.limited) return;
  slackNotif.recovery.attempts += 1;
  if (recoverable !== false) scheduleSlackNotificationRecovery();
}

async function performSlackNotificationRefreshWithinDeadline({
  reason,
  broadcast,
  readOptions = {},
}, signal) {
  readOptions = { ...readOptions, signal };
  const fallbackIdentity = slackNotificationIdentitySnapshot();
  const fallback = slackNotif.cache.data || slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        configured: Boolean(fallbackIdentity.token),
        notifications: [],
      },
      fallbackIdentity,
    ),
    { partialFailures: [], recoverable: true },
  );
  slackNotif.timing.lastAttemptAt = Date.now();
  slackNotif.recovery.notBefore = 0;
  // Captured before any REST request: a Socket event that lands anywhere during
  // the full read or its subsequent bounded proof must veto that card's removal.
  const socketEventGenerationAtLaunch = slackNotif.activity.eventSeq;
  let result = await readSlackNotifications(readOptions);
  if (!signal.aborted && !slackNotificationResultIsCurrent(result)) {
    result = await readSlackNotifications(readOptions);
  }
  if (signal.aborted) {
    return buildSlackRefreshTimeoutResult({ readOptions, fallback, fallbackIdentity, signal });
  }
  if (!slackNotificationResultIsCurrent(result)) return slackNotif.cache.data || result;

  result = mergeSlackNotificationResult(result);
  const meta = slackNotificationReadMeta(result);
  const retained = new Set(meta.retainedIds || []);
  // The legacy cache may show fail-open retained observations, but the unified
  // connector must not BIRTH one while its positive proof is still pending.
  // Freshly observed cards bypass this quarantine via direct ingest below.
  slackNotif.quarantinedIds = retained;
  const partialFailures = meta.partialFailures || [];
  // Two distinct notions of "not clean" ride this read, and conflating them was
  // what let a large workspace's broad reconstruction degenerate into a ~60s
  // full-retry loop:
  //  - cardIncomplete gates whether RETAINED/omitted cards may be republished.
  //    ANY partial keeps them quarantined (a discover-only connector must never
  //    proof-remove an omission on incomplete evidence). This is card fail-open
  //    safety and is deliberately conservative.
  //  - reconstructionFailed gates the fast recovery-retry timer AND the
  //    five-minute full-refresh floor. A broad read that COMPLETED — scan ok,
  //    proof ok — but carried only transient, recoverable per-item partials (a
  //    429 or an 8s-deadline-blocked sub-call) still reconstructed the
  //    workspace. Recording it as a full success lets the correctness floor hold
  //    its 5m-full/60s-rotating cadence instead of collapsing into a ~60s broad
  //    retry for a workspace that rarely reads 100% clean. Only an aborted,
  //    errored, non-recoverable, or proof-failed read must retry soon and must
  //    withhold the floor. Retained cards it could not prove stay put either
  //    way — the proof pass only runs on a fully clean read — so deferring to
  //    the next scheduled floor loses no card-removal capability, just the
  //    pointless storm.
  let cardIncomplete =
    signal.aborted || Boolean(result.error) || partialFailures.length > 0;
  let reconstructionFailed =
    signal.aborted ||
    Boolean(result.error) ||
    partialFailures.some((failure) => failure.recoverable === false);
  noteSlackNotificationCooldown(meta);
  for (const failure of partialFailures) noteSlackNotificationCooldown(failure);
  if (!cacheSlackNotificationResult(result, Date.now(), { bump: false })) {
    return slackNotif.cache.data || result;
  }

  // Deliver genuinely new/advanced observations immediately. Retained cards
  // are deliberately excluded until their bounded proof pass finishes, so a
  // stale omission can never be born/toasted and then instantly resolved.
  const observedPartials = (result.notifications || [])
    .filter((notification) => !retained.has(notification.id))
    .map(mapSlack)
    .filter((partial) => partial.localId);
  if (observedPartials.length) {
    notificationStore?.ingest("slack", observedPartials, { fromReconcile: true });
  }
  applySlackThreadOwnershipTransfers(meta.threadOwnershipProofs);
  if (broadcast) broadcastSlackChange();

  // Only retained/omitted cards need proof-based removal. Newly observed cards
  // were just built from a fresh unread slice and must be published immediately.
  let revalidated = false;
  const proofFailures = [];
  if (
    !readOptions.limited &&
    !result.error &&
    !partialFailures.length &&
    meta.retainedIds?.length
  ) {
    revalidated = await revalidateSlackCache({
      force: true,
      ids: meta.retainedIds,
      socketEventGenerationAtLaunch,
      signal,
      trigger: "proof",
      failures: proofFailures,
    });
  } else if (!readOptions.limited && meta.retainedIds?.length) {
    logSlackProofSkipped(reason, meta.retainedIds.length, result, partialFailures);
  }
  if (proofFailures.length) {
    // A proof pass that could not complete leaves the retained cards unproven
    // (keep them quarantined) AND means the reconstruction did not finish
    // (retry soon, withhold the floor).
    cardIncomplete = true;
    reconstructionFailed = true;
  }
  if (!result.error) {
    updateSlackLastGoodNotifications(slackNotif.cache.data, meta);
  }
  // Publish the full merged cache only after a complete read/proof pass. During
  // a partial failure, the direct ingest above delivers fresh observations but
  // retained omissions remain quarantined from a discover-only connector.
  if (!cardIncomplete || !retained.size) notificationStore?.bump("slack");

  if (reconstructionFailed) {
    // Aborted/errored/non-recoverable/proof-failed: own the bounded 2/4/8/16s
    // recovery cadence and do not advance the floor. Limited floors are
    // intentionally self-healing on their next 10s/60s rotation, so
    // noteSlackNotificationRefreshIncomplete skips them.
    noteSlackNotificationRefreshIncomplete(
      readOptions,
      meta.recoverable !== false,
    );
  } else {
    slackNotif.timing.lastSuccessAt = Date.now();
    if (!readOptions.limited) {
      slackNotif.recovery.attempts = 0;
      slackNotif.timing.lastFullSuccessAt = slackNotif.timing.lastSuccessAt;
      scheduleSlackNotifStateSave();
      slackNotif.recovery.notBefore = 0;
      if (slackNotif.recovery.timer) {
        clearTimeout(slackNotif.recovery.timer);
        slackNotif.recovery.timer = null;
      }
    }
  }

  recycleSlackSocketIfRealtimeMissed(meta, reason);

  if (broadcast && revalidated) broadcastSlackChange();
  return slackNotif.cache.data || result;
}

// A full read that was not perfectly clean skips the read-state check of the
// cards it did not see again (the gate above). Say so, with the failures that
// caused it, so a card still showing can be traced to "never checked" rather
// than "still unread in Slack". A failing read retries every few seconds to a
// minute, so this logs at most once per 10 minutes, with a count of the rest.
function logSlackProofSkipped(reason, retainedCount, result, partialFailures) {
  const now = Date.now();
  if (now - slackProofSkipLoggedAt < SLACK_REVALIDATE_QUIET_LOG_MS) {
    slackProofSkipSuppressed += 1;
    return;
  }
  slackProofSkipLoggedAt = now;
  const suppressed = slackProofSkipSuppressed
    ? ` (${slackProofSkipSuppressed} similar since the last line)`
    : "";
  slackProofSkipSuppressed = 0;
  const why = result.error
    ? `read error (${String(result.error).slice(0, 160)})`
    : `${partialFailures.length} partial failure${partialFailures.length === 1 ? "" : "s"} (${slackFailureCodeSummary(partialFailures)})`;
  log.warn(
    `[slack-revalidate] full read (${reason || "unknown"}) did not check ${retainedCount} card${retainedCount === 1 ? "" : "s"} it no longer saw: ${why}${suppressed}`,
  );
}

// Build the "refresh timed out" result from the last-good cache when the deadline
// signal aborts mid-read. Schedules a normal broad retry (local bound, not an
// upstream Retry-After) rather than registering a method cooldown.
function buildSlackRefreshTimeoutResult({ readOptions, fallback, fallbackIdentity, signal }) {
  const lastGood = slackNotif.cache.data || fallback;
  const failure = slackReadFailure(
    "notification-deadline",
    signal.reason || "slack_notification_deadline",
  );
  noteSlackNotificationRefreshIncomplete(readOptions, true);
  return slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        ...lastGood,
        error: "Slack notification refresh timed out; showing the last known result.",
      },
      slackNotificationResultIdentity(lastGood) || fallbackIdentity,
    ),
    {
      ...slackNotificationReadMeta(lastGood),
      recoverable: true,
      partialFailures: [failure],
    },
  );
}

// When a full read found realtime activity Socket Mode did not deliver, and that
// activity is still unobserved on the current ready generation, recycle the
// socket to repair future push delivery. The recovered card is published first
// (upstream); the reconnect never delays it. Every such miss is also evidence
// for the silent-delivery detector (slack-event-delivery.js): once Slack has
// sent no events at all across its window, a fresh connection cannot help, so
// these recycles back off to one per backoff period (the heartbeat's
// half-open repair never comes through here). A relay replaying a backlog when
// the read ends is not judged either: what it missed may be queued behind the
// backlog, and the drain's catch-up read judges instead.
// "Socket Mode" or "the Slack events relay", for the recycle log lines.
function realtimeName() {
  const label = slackRealtimeLabel?.() || "Slack Socket Mode";
  return label === "Slack Socket Mode" ? "Socket Mode" : `the ${label}`;
}

function recycleSlackSocketIfRealtimeMissed(meta, reason) {
  const missedRealtimeStillUnobserved =
    meta.missedRealtimeActivity &&
    (!(meta.missedRealtimeActivities?.length) ||
      meta.missedRealtimeActivities.some(
        ({ conversationId, activityTs }) =>
          !slackSocketObservationCoversActivity(
            { generation: meta.socketGeneration },
            conversationId,
            activityTs,
          ),
      ));
  const observation = currentSlackSocketObservation();
  const missedOnCurrentReadySocket =
    missedRealtimeStillUnobserved &&
    meta.socketGeneration === observation.generation &&
    observation.ready &&
    !observation.replaying;
  if (missedOnCurrentReadySocket) slackEventDelivery?.noteMissedRealtime(meta.socketGeneration);
  slackEventDelivery?.evaluate();
  if (
    missedOnCurrentReadySocket &&
    meta.socketGeneration !== slackNotif.recovery.lastSocketRecycleGeneration
  ) {
    const decision = slackEventDelivery?.recycleDecision(meta.socketGeneration) || {
      allowed: true,
    };
    if (!decision.allowed) {
      if (decision.logSuppressed) {
        log.warn(
          `Slack notification recovery found activity missed by ${realtimeName()} (${reason}); not reconnecting: Slack is not sending events, so a fresh connection cannot help (next reconnect allowed in ${Math.ceil(decision.nextAllowedInMs / 60_000)}m). ${slackEventDelivery.summary()}`,
        );
      }
      return;
    }
    slackNotif.recovery.lastSocketRecycleGeneration = meta.socketGeneration;
    log.warn(
      `Slack notification recovery found activity missed by ${realtimeName()} (${reason}); reconnecting.${slackEventDelivery ? ` ${slackEventDelivery.summary()}` : ""}`,
    );
    slackEventDelivery?.noteRecycle();
    slackSocketSupervisor.restart();
  }
}

async function performSlackNotificationRefreshUninstrumented(options) {
  return withSlackNotificationReadDeadline(
    (signal) => performSlackNotificationRefreshWithinDeadline(options, signal),
    options?.deadlineMs,
  );
}

function performSlackNotificationRefresh(options) {
  const lane = options?.readOptions?.limited ? "limited" : "full";
  return withSlackTelemetry(
    `notification.${lane}.${options?.reason || "unknown"}`,
    () => performSlackNotificationRefreshUninstrumented(options),
  );
}

async function ensureSlackNotificationsFresh({
  force = false,
  reason = "read",
  broadcast = false,
  queueIfBusy = false,
  readOptions = {},
  deadlineMs = null,
} = {}) {
  if (slackNotif.refresh.promise) {
    if (force && queueIfBusy) {
      slackNotif.refresh.pending = true;
      slackNotif.refresh.pendingBroadcast ||= broadcast;
      slackNotif.refresh.pendingReason ||= reason;
      // A queued limited catch-up must stay limited. Promoting it to the default
      // full reconstruction is exactly the hidden fan-out this queue is meant
      // to prevent during Socket reconnect churn. If a genuine full request is
      // also queued, it wins and subsumes the smaller observation window.
      if (readOptions.limited) {
        slackNotif.refresh.pendingReadOptions ||= { ...readOptions };
      } else {
        slackNotif.refresh.pendingReadOptions = {};
      }
    }
    return slackNotif.refresh.promise;
  }

  if (
    !force &&
    slackNotif.cache.data &&
    slackNotificationResultIsCurrent(slackNotif.cache.data) &&
    Date.now() - slackNotif.cache.at < slackNotif.cache.ttl
  ) {
    // A cache hit can still perform two sequential Slack reads per proof
    // (info -> history or replies head -> unread tail). Keep that cheap proof
    // pass inside the same operation deadline as a reconstruction, otherwise a
    // healthy cached response can outlive the widget's 10s request contract.
    // Revalidation is fail-open: on expiry it preserves the cached cards and
    // its normal recovery path retries the inconclusive proof later.
    await withSlackNotificationReadDeadline(
      (signal) => revalidateSlackCache({ signal, trigger: "request" }),
      deadlineMs,
    );
    return slackNotif.cache.data;
  }

  const pending = performSlackNotificationRefresh({
    reason,
    broadcast,
    readOptions,
    deadlineMs,
  });
  slackNotif.refresh.promise = pending;
  try {
    return await pending;
  } finally {
    if (slackNotif.refresh.promise === pending) slackNotif.refresh.promise = null;
    if (slackNotif.refresh.pending && !isShuttingDown()) {
      const followupBroadcast = slackNotif.refresh.pendingBroadcast;
      const followupReason = slackNotif.refresh.pendingReason || "coalesced-followup";
      const followupReadOptions = slackNotif.refresh.pendingReadOptions || {};
      slackNotif.refresh.pending = false;
      slackNotif.refresh.pendingBroadcast = false;
      slackNotif.refresh.pendingReason = null;
      slackNotif.refresh.pendingReadOptions = null;
      queueMicrotask(() => {
        void ensureSlackNotificationsFresh({
          force: true,
          reason: followupReason,
          broadcast: followupBroadcast,
          readOptions: followupReadOptions,
        }).catch((error) => {
          log.warn("Slack notification follow-up refresh failed:", error.message);
        });
      });
    }
  }
}

function slackNotificationHasCurrentSnapshot() {
  return Boolean(
    slackNotif.cache.data && slackNotificationResultIsCurrent(slackNotif.cache.data),
  );
}

function slackNotificationFullRefreshDue({ socketDown = false } = {}) {
  if (socketDown && slackNotificationHasCurrentSnapshot()) return false;
  if (!slackNotificationHasCurrentSnapshot()) return true;
  // Socket Mode is the live recovery path. A persisted lastFullSuccessAt is
  // enough to skip the boot 80-scan once we have lastGood. Without Socket
  // Mode, this process still needs one authenticated reconstruction so a
  // cold auth.test failure can schedule its 2/4/8/16s recovery-retry
  // (limited incompletes do not arm that timer).
  if (!slackRealtimeConfigured() && !slackNotif.timing.lastSuccessAt) return true;
  return Date.now() - slackNotif.timing.lastFullSuccessAt >= SLACK_NOTIF_FULL_REFRESH_MS;
}

function startSlackNotificationRecovery() {
  if (!SLACK_NOTIF_RECOVERY_ENABLED || slackNotif.recovery.interval) return;
  const tick = () => {
    if (isShuttingDown() || !slackUserToken()) return;
    const socketExpected = slackRealtimeConfigured();
    const socketDown = socketExpected && !currentSlackSocketObservation().ready;
    // Only a successful broad reconstruction satisfies the five-minute floor.
    // Failed/partial attempts own their retry cadence, but cannot postpone the
    // authoritative snapshot by making an attempt timestamp look fresh.
    const fullDue = slackNotificationFullRefreshDue({ socketDown });
    const floor = socketDown
      ? SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS
      : SLACK_NOTIF_SERVER_REFRESH_MS;
    // An incomplete attempt still refreshed the fail-open cache and scheduled
    // its own fast retry. Count that publication here so this coarse interval
    // cannot create a second retry loop alongside the explicit backoff.
    const freshness = Math.max(slackNotif.timing.lastSuccessAt, slackNotif.cache.at || 0);
    if (
      Date.now() - freshness >= floor &&
      Date.now() - slackNotif.timing.lastAttemptAt >= Math.min(floor, SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS)
    ) {
      void ensureSlackNotificationsFresh({
        force: true,
        reason: socketDown
          ? fullDue
            ? "socket-down-full-floor"
            : "socket-down-rotating-floor"
          : fullDue
            ? "correctness-full-floor"
            : "correctness-rotating-floor",
        broadcast: true,
        readOptions: fullDue
          ? {}
          : socketDown
            ? {
                scanCap: SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP,
                enrichCap: SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
                threadProbeCap: SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP,
                limited: true,
              }
            : {
                scanCap: SLACK_NOTIF_ROUTINE_SCAN_CAP,
                enrichCap: SLACK_NOTIF_ROUTINE_ENRICH_CAP,
                threadProbeCap: SLACK_NOTIF_ROUTINE_THREAD_CAP,
                limited: true,
              },
      }).catch((error) => {
        log.warn("Slack notification correctness refresh failed:", error.message);
      });
    }
    revalidateSlackCacheOnTick();
  };
  tick();
  // The cancel: every stop path calls it, or the next start's name is taken.
  slackNotif.recovery.interval = every("notif-recovery", SLACK_NOTIF_RECOVERY_TICK_MS, tick);
}

// Reading a message on another device moves only Slack's read cursor, and Slack
// pushes no event for that (channel_marked & co. are legacy-RTM-only). So the
// server asks Slack again about the cards it is showing, on its own clock: once
// SLACK_NOTIF_REVALIDATE_MS has passed since the last check of any kind (a
// returning tab's GET, a full read's proof pass, or this). Before this, only a
// returning tab or a perfectly clean full read checked, so a phone read stayed
// on screen while this window kept focus. Skipped while a read is in flight (it
// would supersede this pass). After a sleep the first free tick runs it.
function revalidateSlackCacheOnTick() {
  if (slackRevalidateTickPromise || slackNotif.refresh.promise) return;
  if (!slackNotif.cache.data?.notifications?.length) return;
  if (Date.now() - slackNotif.timing.revalidatedAt < SLACK_NOTIF_REVALIDATE_MS) return;
  const pass = withSlackTelemetry("notification.revalidate.tick", () =>
    withSlackNotificationReadDeadline((signal) =>
      revalidateSlackCache({
        // This interval, not the tab-burst floor, paces the tick.
        force: true,
        signal,
        trigger: "tick",
        scheduleRecoveryOnFailure: false,
      }),
    ),
  );
  slackRevalidateTickPromise = pass;
  pass
    .then((changed) => {
      // The store already resolved the removed cards; this tells the Slack
      // chip's dropdown (it reads the cache) in every open tab.
      if (changed) broadcastSlackChange();
    })
    .catch((error) => {
      log.warn("Slack notification revalidation tick failed:", error.message);
    })
    .finally(() => {
      if (slackRevalidateTickPromise === pass) slackRevalidateTickPromise = null;
    });
}

function requestSlackSocketCatchup(reason) {
  // Reconnect churn must never turn into back-to-back workspace-wide sweeps.
  // The five-minute floor remains the authoritative full reconstruction;
  // transition catch-ups rotate a deliberately small discovery window while
  // reconnect proceeds. If an older read is in flight, ensureFresh preserves
  // these limited options on the queued follow-up instead of promoting it.
  void ensureSlackNotificationsFresh({
    force: true,
    reason,
    broadcast: true,
    queueIfBusy: true,
    readOptions: {
      scanCap: SLACK_NOTIF_SOCKET_DOWN_SCAN_CAP,
      enrichCap: SLACK_NOTIF_SOCKET_DOWN_ENRICH_CAP,
      threadProbeCap: SLACK_NOTIF_SOCKET_DOWN_THREAD_CAP,
      limited: true,
    },
  }).catch((error) => {
    log.warn(`Slack ${reason} catch-up failed:`, error.message);
  });
}

function requestSlackSocketDownCatchup() {
  // A second bounded pass after hello covers activity that was still converging
  // in Slack during the immediate down-edge read.
  slackNotif.recovery.needsReadyCatchup = true;
  requestSlackSocketCatchup("socket-down");
}

function requestSlackSocketReadyCatchup() {
  if (!slackNotif.recovery.needsReadyCatchup) return;
  slackNotif.recovery.needsReadyCatchup = false;
  requestSlackSocketCatchup("socket-restored");
}

function slackSocketExistingCards(activityIdentity, ids) {
  const cards = new Map();
  const add = (card) => {
    if (!card?.id || !ids.has(card.id) || cards.has(card.id)) return;
    if (card.teamId && card.teamId !== activityIdentity.teamId) return;
    if (card.viewerId && card.viewerId !== activityIdentity.viewerId) return;
    if (!slackNotificationSurvivesDismissWatermark(card)) return;
    if (!slackNotificationSurvivesCurrentLevel(card)) return;
    cards.set(card.id, card);
  };
  if (slackNotificationResultIsCurrent(slackNotif.cache.data)) {
    for (const card of slackNotif.cache.data.notifications || []) add(card);
  }
  for (const id of ids) add(notificationStore?.get(`slack:${id}`)?.raw);
  return cards;
}

function slackSocketWorkspaceUrl(activityIdentity) {
  if (slackNotificationResultIsCurrent(slackNotif.cache.data)) {
    const cached = slackNotif.cache.data?.workspaceUrl;
    if (typeof cached === "string" && cached) return cached;
  }
  if (
    slackNotif.durable.lastGood?.identityKey ===
    `${activityIdentity.teamId}:${activityIdentity.viewerId}`
  ) {
    const durable = slackNotif.durable.lastGood?.data?.workspaceUrl;
    if (typeof durable === "string" && durable) return durable;
  }
  return "https://app.slack.com";
}

// Display-only enrichment preserves object identity: target publication uses
// card references to determine which observations survived a concurrent sweep,
// and revalidation fences on the snapshot object. Names change neither proof
// nor activity, so they must not invalidate either operation.
function applySlackConversationNames(cards = []) {
  const changed = [];
  for (const card of cards) {
    if (!["channel", "group", "thread"].includes(card?.type)) continue;
    const channel = card.ref?.conversationId || card.id?.split(":")[0];
    const name = slackConversationName(channel);
    if (!name) continue;
    const title = `#${name}${card.type === "thread" ? " · thread" : ""}`;
    if (card.title === title && card.name === name) continue;
    card.name = name;
    card.title = title;
    changed.push(card);
  }
  return changed;
}

function refreshSlackConversationNames() {
  const data = slackNotif.cache.data;
  if (!slackNotificationResultIsCurrent(data)) return;
  const changed = applySlackConversationNames(data.notifications);
  if (!changed.length) return;
  // Patch existing store titles only. In particular, learning a name does not
  // make a provisional Socket message REST-authoritative, advance activity,
  // resurrect a dismissed card, or send a second alert.
  const partials = changed
    .filter((card) => notificationStore?.get(`slack:${card.id}`))
    .map((card) => ({ localId: card.id, title: card.title }));
  if (partials.length) notificationStore.ingest("slack", partials, { fromReconcile: true });
  updateSlackLastGoodNotifications(data, slackNotificationReadMeta(data));
  // lastGood can share these card objects, so its equality check may already
  // see the corrected names. Still persist that display-only change.
  scheduleSlackNotifStateSave();
  broadcastSlackChangeForConversations(
    changed.map((card) => card.ref?.conversationId || card.id.split(":")[0]),
  );
}

async function enrichSlackSocketSummary(event, cards, identity, activityIdentity) {
  const text = await withSlackNotificationReadDeadline((signal) =>
    slackDecodeText(identity, event.text || "", activityIdentity.viewerId, event.blocks, {
      priority: "realtime",
      signal,
    }),
  );
  const summary = summarizeLinearText(text);
  const currentIdentity = currentSlackActivityIdentity();
  if (
    !summary ||
    !slackNotificationIdentityIsCurrent(identity) ||
    currentIdentity?.teamId !== activityIdentity.teamId ||
    currentIdentity?.viewerId !== activityIdentity.viewerId ||
    !slackNotificationResultIsCurrent(slackNotif.cache.data)
  ) return;
  const currentCards = new Set(slackNotif.cache.data.notifications || []);
  const changed = cards.filter((card) =>
    currentCards.has(card) && card.socketProvisional === true && card.summary !== summary
  );
  if (!changed.length) return;
  const partials = [];
  for (const card of changed) {
    card.summary = summary;
    const entity = notificationStore?.get(`slack:${card.id}`);
    if (entity?.raw?.latestTs === card.latestTs && entity.rawAuthoritative === false) {
      partials.push({ localId: card.id, body: summary });
    }
  }
  // This is only display enrichment. Preserve the Socket event's counts,
  // timestamp, read state and provisional authority, and never alert again.
  if (partials.length) notificationStore.ingest("slack", partials, { fromReconcile: true });
  broadcastSlackChangeForConversations([event.channel]);
}

// True when the viewer is provably NOT a member of `channel` (a public/private
// channel). Slack delivers `message.channels` events for channels the app/user
// token can SEE, which is broader than the channels the viewer has actually
// joined; the member set (learned from every complete `users.conversations` read)
// is the join list. DMs/group DMs and an unestablished/stale-identity set fail
// open (return false) so a fresh boot or a huge account never silences real
// activity — absence means "member" only for a complete list of THIS identity.
function slackChannelIsNonMember(event, channel) {
  const channelType = typeof event?.channel_type === "string" ? event.channel_type : "";
  if (channelType !== "channel" && channelType !== "group") return false;
  const identity = currentSlackActivityIdentity();
  const identityKey = slackActivityIdentityKey(identity?.teamId, identity?.viewerId);
  const members = slackNotif.members;
  if (!identityKey || !members || members.identityKey !== identityKey) return false;
  return !members.ids.has(channel);
}

// A Socket message in a channel the viewer never joined is suppressed from the
// fast lane UNLESS it is a high-value ping: it @-mentions the viewer, is an
// @channel/@here broadcast, or lands in a thread the viewer explicitly
// follows/subscribes to. (A non-member thread without one of those already fails
// the thread-card gate; this additionally silences the plain channel card and its
// REST enrichment — the partner-acme class of "notified for a channel I'm not in".)
function slackSocketChannelSuppressed(event, channel, threadTs) {
  if (!slackChannelIsNonMember(event, channel)) return false;
  const viewerId = currentSlackActivityIdentity()?.viewerId || "";
  if (viewerId && slackReferencedUserIds(event).includes(viewerId)) return false;
  if (slackReferencesBroadcast(event)) return false;
  if (threadTs && isSlackThreadFollowed(channel, threadTs)) return false;
  if (
    threadTs &&
    slackNotif.durable.threads[`${channel}:${threadTs}`]?.subscribedHint === true
  ) {
    return false;
  }
  return true;
}

// Explicit viewer authorization lets the Socket event take a synchronous,
// policy-bounded path to the source cache + unified store. The exact target REST
// read is still queued immediately afterward for enrichment and correction.
function publishSlackSocketEvent(event) {
  const activityIdentity = currentSlackActivityIdentity();
  const notificationIdentity = slackNotificationIdentitySnapshot();
  const channel = typeof event?.channel === "string" ? event.channel : "";
  const threadTs = isSlackTimestamp(event?.thread_ts) ? event.thread_ts : null;
  if (
    !activityIdentity?.teamId ||
    !activityIdentity?.viewerId ||
    !notificationIdentity.token ||
    !isSlackIdShape(channel) ||
    !isSlackTimestamp(event?.ts)
  ) {
    return false;
  }

  const ids = new Set([channel]);
  if (threadTs && threadTs !== event.ts) ids.add(`${channel}:${threadTs}`);
  const existingById = slackSocketExistingCards(activityIdentity, ids);
  const conversationName =
    slackConversationName(channel) ||
    slackNotif.durable.channels[channel]?.name ||
    existingById.get(channel)?.name ||
    "";
  const referencedUserIds = slackReferencedUserIds(event);
  const userNames = new Map(
    referencedUserIds.slice(0, 12)
      .map((id) => [id, slackCachedUserProfile(id)])
      .filter(([, profile]) => profile),
  );
  // For an incoming DM the sender IS the peer, so its known profile (fresh,
  // stale or restored from disk — this lane never waits on users.info) names the
  // conversation immediately in the canonical label order, matching the REST
  // path, instead of the "Direct message" placeholder. Skip a self-sent DM (peer
  // unknown from the event) and a never-learned peer — both fall back cleanly.
  const dmPeerProfile =
    event.channel_type === "im" &&
    typeof event.user === "string" &&
    event.user !== activityIdentity.viewerId
      ? slackCachedUserProfile(event.user)
      : null;
  const dmPeerName = slackProfileLabel(dmPeerProfile);
  const cards = buildSlackSocketEventCards(event, {
    viewerId: activityIdentity.viewerId,
    teamId: activityIdentity.teamId,
    teamUrl: slackSocketWorkspaceUrl(activityIdentity),
    conversationName,
    dmPeerName,
    userNames,
    channelLevel: slackChannelNotifyLevel(channel),
    nonMemberChannel: slackChannelIsNonMember(event, channel),
    referencedUserIds,
    referencesBroadcast: slackReferencesBroadcast(event),
    threadFollowed: threadTs ? isSlackThreadFollowed(channel, threadTs) : false,
    threadSubscribed:
      threadTs &&
      slackNotif.durable.threads[`${channel}:${threadTs}`]?.subscribedHint === true,
    existingById,
  }).filter(
    (card) =>
      slackNotificationSurvivesDismissWatermark(card) &&
      slackNotificationSurvivesCurrentLevel(card),
  );
  if (!cards.length) return false;

  const workspaceUrl = slackSocketWorkspaceUrl(activityIdentity);
  const observed = slackTagNotificationReadMeta(
    slackTagNotificationResult(
      {
        configured: true,
        error: null,
        workspaceUrl,
        appUrl: slackAppUrl(activityIdentity.teamId),
        notifications: cards,
      },
      notificationIdentity,
    ),
    {
      targeted: true,
      partialFailures: [],
      recoverable: true,
      teamId: activityIdentity.teamId,
      viewerId: activityIdentity.viewerId,
    },
  );
  const merged = mergeSlackNotificationResult(observed);
  if (!cacheSlackNotificationResult(merged, slackNotif.cache.at, { bump: false })) {
    return false;
  }
  const mergedCards = new Map(
    (merged.notifications || []).map((card) => [card.id, card]),
  );
  const committed = cards.filter((card) => mergedCards.get(card.id) === card);
  if (!committed.length) return false;
  for (const card of committed) slackNotif.quarantinedIds.delete(card.id);
  const partials = committed
    .map(mapSlack)
    .filter((partial) => partial.localId)
    .map((partial) => ({ ...partial, rawAuthoritative: false }));
  if (partials.length) {
    notificationStore?.ingest("slack", partials, { fromReconcile: true });
  }
  broadcastSlackChangeForConversations([channel]);
  if (referencedUserIds.slice(0, 12).some((id) => !userNames.has(id))) {
    void enrichSlackSocketSummary(event, committed, notificationIdentity, activityIdentity)
      .catch((error) => log.warn("Slack notification name enrichment failed:", error.message));
  }
  return true;
}

function slackEventTargetIsCurrent(target) {
  const identity = currentSlackActivityIdentity();
  return Boolean(
    !isShuttingDown() &&
    target &&
    target.epoch === slackNotif.identityEpoch &&
    target.token === slackUserToken() &&
    target.ownerKey &&
    target.ownerKey === slackActivityIdentityKey(identity?.teamId, identity?.viewerId),
  );
}

function slackEventTargetQueueKey(target) {
  return [
    target.epoch,
    target.ownerKey,
    target.conversationId,
    target.threadTs || "conversation",
  ].join(":");
}

function enqueueSlackEventTarget(
  event,
  payload,
  { deferViewerState = false } = {},
) {
  const activityIdentity = currentSlackActivityIdentity();
  const notificationIdentity = slackNotificationIdentitySnapshot();
  const ownerKey = slackActivityIdentityKey(
    activityIdentity?.teamId,
    activityIdentity?.viewerId,
  );
  const conversationId = typeof event?.channel === "string" ? event.channel : "";
  const threadTs = isSlackTimestamp(event?.thread_ts) ? event.thread_ts : null;
  if (
    !ownerKey ||
    !notificationIdentity.token ||
    !isSlackIdShape(conversationId) ||
    !isSlackTimestamp(event?.ts)
  ) {
    return;
  }
  // Never let the REST enrichment lane re-birth a card the immediate path just
  // suppressed for a non-member channel — the target read would build one from
  // conversations.info/history all the same.
  if (slackSocketChannelSuppressed(event, conversationId, threadTs)) return;
  const includeConversation = !threadTs || event.subtype === "thread_broadcast";
  const key = slackEventTargetQueueKey({
    epoch: notificationIdentity.epoch,
    ownerKey,
    conversationId,
    threadTs,
  });
  const previous = slackPendingEventTargets.get(key);
  if (!previous && slackPendingEventTargets.size >= SLACK_EVENT_TARGET_QUEUE_CAP) return;
  slackPendingEventTargets.set(key, {
    epoch: notificationIdentity.epoch,
    token: notificationIdentity.token,
    ownerKey,
    conversationId,
    threadTs,
    includeConversation: includeConversation || Boolean(previous?.includeConversation),
    activityTs: latestSlackMessageTs(previous?.activityTs, event.ts),
    // thread_broadcast is visible in both the thread and the channel timeline;
    // an ordinary reply coalesced after it may advance only the THREAD
    // obligation. Keep the two watermarks independent so history is never asked
    // to prove a timestamp it cannot contain.
    conversationActivityTs: latestSlackMessageTs(
      previous?.conversationActivityTs,
      includeConversation ? event.ts : null,
    ),
    mentionActivityTs: latestSlackMessageTs(
      previous?.mentionActivityTs,
      event.thread_ts &&
        slackReferencedUserIds(event).includes(activityIdentity.viewerId)
        ? event.ts
        : null,
    ),
    attempts: 0,
    notBeforeAt: 0,
    deferredPayloads: [
      ...(previous?.deferredPayloads || []),
      ...(deferViewerState ? [payload] : []),
    ].slice(-SLACK_EVENT_TARGET_DEFERRED_EVENT_CAP),
  });
  scheduleSlackTargetRefresh();
}

function requeueUnprovedSlackEventTarget(target, { retryAfterMs = 0 } = {}) {
  const attempts = (Number(target?.attempts) || 0) + 1;
  if (!slackEventTargetIsCurrent(target)) return;
  if (attempts >= SLACK_EVENT_TARGET_PROOF_ATTEMPTS) {
    // A newer event queued for the same target keeps its own attempts.
    if (slackPendingEventTargets.has(slackEventTargetQueueKey(target))) return;
    // The exact-target lane stops here; only the correctness floor can still
    // publish this event's card. Say so (kind only: no ids or content).
    const kind = String(target?.conversationId || "").startsWith("D")
      ? "DM"
      : String(target?.conversationId || "").startsWith("G")
        ? "group"
        : "channel";
    slackEventDelivery?.noteTargetGaveUp(currentSlackSocketObservation().generation);
    log.warn(
      `Slack Socket event target gave up after ${attempts} proof attempts (${kind}${target?.threadTs ? " thread" : ""}); the correctness floor still covers it.${slackEventDelivery ? ` ${slackEventDelivery.summary()}` : ""}`,
    );
    return;
  }
  const key = slackEventTargetQueueKey(target);
  const pending = slackPendingEventTargets.get(key);
  const retryDelay = Math.max(
    Number(retryAfterMs) || 0,
    SLACK_EVENT_TARGET_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
  );
  slackPendingEventTargets.set(key, {
    ...target,
    ...pending,
    includeConversation:
      Boolean(target.includeConversation) || Boolean(pending?.includeConversation),
    activityTs: latestSlackMessageTs(target.activityTs, pending?.activityTs),
    conversationActivityTs: latestSlackMessageTs(
      target.conversationActivityTs,
      pending?.conversationActivityTs,
    ),
    mentionActivityTs: latestSlackMessageTs(
      target.mentionActivityTs,
      pending?.mentionActivityTs,
    ),
    attempts: pending ? Math.min(Number(pending.attempts) || 0, attempts) : attempts,
    // A newer event queued while this proof was in flight owns an immediate
    // attempt. Otherwise honor Slack's Retry-After (or a short exponential
    // eventual-consistency delay) instead of exhausting every proof retry while
    // the exact method is still blocked.
    notBeforeAt: pending
      ? Number(pending.notBeforeAt) || 0
      : Date.now() + retryDelay,
    deferredPayloads: [
      ...(target.deferredPayloads || []),
      ...(pending?.deferredPayloads || []),
    ].slice(-SLACK_EVENT_TARGET_DEFERRED_EVENT_CAP),
  });
}

function scheduleSlackTargetRefresh() {
  if (slackTargetRefreshPromise || isShuttingDown() || !slackPendingEventTargets.size) return;
  const now = Date.now();
  const earliestTargetAt = Math.min(
    ...[...slackPendingEventTargets.values()].map(
      (target) => Number(target.notBeforeAt) || now,
    ),
  );
  const runAt = Math.max(now + SLACK_EVENT_TARGET_DEBOUNCE_MS, earliestTargetAt);
  if (slackTargetRefreshTimer) {
    if (slackTargetRefreshTimerAt <= runAt) return;
    clearTimeout(slackTargetRefreshTimer);
  }
  slackTargetRefreshTimerAt = runAt;
  slackTargetRefreshTimer = setTimeout(() => {
    slackTargetRefreshTimer = null;
    slackTargetRefreshTimerAt = 0;
    void runSlackTargetRefresh();
  }, Math.max(0, runAt - now));
  slackTargetRefreshTimer.unref?.();
}

function retractCompletedSlackSocketCards(targets, completedTargets, observedCards) {
  if (!slackNotificationResultIsCurrent(slackNotif.cache.data)) return 0;
  const observedIds = new Set((observedCards || []).map((card) => card?.id).filter(Boolean));
  const decisions = new Map();
  for (const target of targets || []) {
    if (target.threadTs) {
      if (
        completedTargets.has(
          slackNotificationTargetKey(target.conversationId, target.threadTs),
        )
      ) {
        decisions.set(
          `${target.conversationId}:${target.threadTs}`,
          target.activityTs,
        );
      }
      if (
        target.includeConversation &&
        completedTargets.has(slackNotificationTargetKey(target.conversationId))
      ) {
        decisions.set(target.conversationId, target.conversationActivityTs);
      }
    } else if (
      completedTargets.has(slackNotificationTargetKey(target.conversationId))
    ) {
      decisions.set(target.conversationId, target.conversationActivityTs || target.activityTs);
    }
  }
  if (!decisions.size) return 0;

  const removed = [];
  const notifications = [];
  for (const card of slackNotif.cache.data.notifications || []) {
    const throughTs = decisions.get(card?.id);
    const retract =
      card?.socketProvisional === true &&
      !observedIds.has(card.id) &&
      isSlackTimestamp(throughTs) &&
      isSlackTimestamp(card.latestTs) &&
      compareSlackTimestamps(card.latestTs, throughTs) <= 0;
    if (retract) removed.push(card);
    else notifications.push(card);
  }
  if (!removed.length) return 0;

  const previous = slackNotif.cache.data;
  const next = slackTagNotificationReadMeta(
    slackTagNotificationResult(
      { ...previous, notifications },
      slackNotificationResultIdentity(previous),
    ),
    slackNotificationReadMeta(previous),
  );
  cacheSlackNotificationResult(next, slackNotif.cache.at, { bump: false });
  for (const card of removed) {
    const entity = notificationStore?.get(`slack:${card.id}`);
    const throughTs = decisions.get(card.id);
    if (
      entity?.rawAuthoritative === false &&
      entity.raw?.socketProvisional === true &&
      isSlackTimestamp(entity.raw.latestTs) &&
      compareSlackTimestamps(entity.raw.latestTs, throughTs) <= 0
    ) {
      // Keep the resolved entity as a short-lived activity tombstone. Slack's
      // Events API is at-least-once; forgetting it here would let a retry of
      // this exact Socket timestamp recreate the provisional card and alert a
      // second time after REST had already proved it read/ineligible.
      notificationStore.resolve(entity.id, "slack-target-reconciled");
    }
  }
  return removed.length;
}

async function performSlackTargetRefreshWithinDeadline(targets, signal) {
  const currentTargets = targets.filter(slackEventTargetIsCurrent);
  if (!currentTargets.length) return;
  const expected = currentTargets[0];
  const sameIdentityTargets = currentTargets.filter(
    (target) =>
      target.epoch === expected.epoch &&
      target.token === expected.token &&
      target.ownerKey === expected.ownerKey,
  );
  const identity = { epoch: expected.epoch, token: expected.token };
  let result = await readSlackNotificationsForIdentity(identity, {
    targets: sameIdentityTargets,
    priority: "realtime",
    signal,
  });
  const readMeta = slackNotificationReadMeta(result);
  result = slackTagNotificationReadMeta(
    slackTagNotificationResult(result, identity),
    { ...readMeta, targeted: true },
  );

  const targetsStillCurrent = sameIdentityTargets.every(slackEventTargetIsCurrent);
  if (targetsStillCurrent) {
    noteSlackNotificationCooldown(readMeta);
    for (const failure of readMeta.partialFailures || []) {
      noteSlackNotificationCooldown(failure);
    }
  }
  const targetRetryAfterMs = Math.max(
    Number(readMeta.retryAfterMs) || 0,
    ...(readMeta.partialFailures || []).map(
      (failure) => Number(failure?.retryAfterMs) || 0,
    ),
  );

  const returnedOwnerKey = readMeta.teamId && readMeta.viewerId
    ? `${readMeta.teamId}:${readMeta.viewerId}`
    : null;
  if (
    !targetsStillCurrent ||
    returnedOwnerKey !== expected.ownerKey
  ) {
    if (readMeta.recoverable !== false) {
      for (const target of sameIdentityTargets) {
        requeueUnprovedSlackEventTarget(target, {
          retryAfterMs: targetRetryAfterMs,
        });
      }
    }
    return;
  }
  const provedTargets = new Set(readMeta.provedTargets || []);
  const completedTargets = new Set(readMeta.completedTargets || []);
  for (const target of sameIdentityTargets) {
    const obligationKeys = [
      slackNotificationTargetKey(target.conversationId, target.threadTs),
      ...(target.threadTs && target.includeConversation
        ? [slackNotificationTargetKey(target.conversationId)]
        : []),
    ];
    // A thread_broadcast is one Socket event with two notification surfaces:
    // the thread and the channel timeline. Either exact REST observation proves
    // the viewer can see the event (and may consume deferred Wake/activity), but
    // the queue is complete only after BOTH card decisions are decisive. Using
    // only the thread key can drop a channel-visible broadcast while history is
    // one replica behind.
    const proved = obligationKeys.some((key) => provedTargets.has(key));
    const completed = obligationKeys.every((key) => completedTargets.has(key));
    if (proved) {
      for (const payload of target.deferredPayloads || []) {
        applySlackProvedSocketPayload(payload);
      }
    }
    if (!completed) {
      requeueUnprovedSlackEventTarget({
        ...target,
        // Once a user-token read proves visibility, viewer-owned Wake/activity
        // state has been consumed. Card evaluation can still retry, but it must
        // not replay the same payload on every transient tail/info failure.
        ...(proved ? { deferredPayloads: [] } : {}),
      }, {
        retryAfterMs: targetRetryAfterMs,
      });
    }
  }

  // Target reads are additive observations. An absent card can mean read,
  // muted, unsubscribed, eventual-consistency lag, or a partial failure. The
  // sole removal exception is a positive thread-ownership proof built from the
  // same complete conversation slice and matching thread card.
  const observedCards = (result.notifications || []).filter(
    (notification) =>
      notification?.id &&
      slackNotificationSurvivesDismissWatermark(notification) &&
      slackNotificationSurvivesCurrentLevel(notification),
  );
  if (observedCards.length) {
    const additive = slackTagNotificationReadMeta(
      slackTagNotificationResult(
        { ...result, error: null, notifications: observedCards },
        identity,
      ),
      { ...readMeta, targeted: true },
    );
    const merged = mergeSlackNotificationResult(additive);
    if (!sameIdentityTargets.every(slackEventTargetIsCurrent)) return;
    // A partial target observation updates data, not the full-read freshness or
    // health evidence timestamp. Otherwise one event could postpone the
    // correctness sweep (or make a latched upstream error look newly observed).
    const fullReadAt = slackNotif.cache.at || Date.now();
    if (cacheSlackNotificationResult(merged, fullReadAt, { bump: false })) {
      const mergedCards = new Map(
        (merged.notifications || []).map((notification) => [notification.id, notification]),
      );
      const committedCards = observedCards.filter(
        (notification) =>
          mergedCards.get(notification.id) === notification &&
          slackNotificationSurvivesDismissWatermark(notification) &&
          slackNotificationSurvivesCurrentLevel(notification),
      );
      for (const notification of committedCards) {
        slackNotif.quarantinedIds.delete(notification.id);
      }
      const partials = committedCards.map(mapSlack).filter((partial) => partial.localId);
      if (partials.length) {
        notificationStore?.ingest("slack", partials, { fromReconcile: true });
      }
      applySlackThreadOwnershipTransfers(readMeta.threadOwnershipProofs);
      updateSlackLastGoodNotifications(merged, readMeta);
    }
  }
  const retractedSocketCards = retractCompletedSlackSocketCards(
    sameIdentityTargets,
    completedTargets,
    observedCards,
  );
  if (retractedSocketCards > 0) {
    updateSlackLastGoodNotifications(slackNotif.cache.data, readMeta);
  }
  // Do not drain the global hint set: a newer event may have landed while this
  // REST read was awaiting Slack. The throttled full backstop drains it later.
  broadcastSlackChangeForConversations(
    sameIdentityTargets.map((target) => target.conversationId),
  );
}

async function performSlackTargetRefreshUninstrumented(targets) {
  return withSlackNotificationReadDeadline((signal) =>
    performSlackTargetRefreshWithinDeadline(targets, signal),
  );
}

function performSlackTargetRefresh(targets) {
  return withSlackTelemetry("notification.target", () =>
    performSlackTargetRefreshUninstrumented(targets),
  );
}

async function runSlackTargetRefresh() {
  if (slackTargetRefreshPromise || isShuttingDown()) return;
  const now = Date.now();
  const targets = [...slackPendingEventTargets.entries()]
    .filter(([, target]) => (Number(target.notBeforeAt) || 0) <= now)
    .slice(0, SLACK_EVENT_TARGET_BATCH_CAP);
  for (const [key] of targets) slackPendingEventTargets.delete(key);
  if (!targets.length) {
    scheduleSlackTargetRefresh();
    return;
  }
  const pending = performSlackTargetRefresh(targets.map(([, target]) => target));
  slackTargetRefreshPromise = pending;
  try {
    await pending;
  } catch (error) {
    log.warn("Slack targeted event refresh failed:", error.message);
  } finally {
    if (slackTargetRefreshPromise === pending) slackTargetRefreshPromise = null;
    if (slackPendingEventTargets.size && !isShuttingDown()) scheduleSlackTargetRefresh();
  }
}

  function stopSlackNotificationReader() {
    if (slackNotif.recovery.timer) {
      clearTimeout(slackNotif.recovery.timer);
      slackNotif.recovery.timer = null;
    }
    if (slackNotif.recovery.interval) {
      slackNotif.recovery.interval();
      slackNotif.recovery.interval = null;
    }
    clearTimeout(slackTargetRefreshTimer);
    slackTargetRefreshTimer = null;
    slackTargetRefreshTimerAt = 0;
    slackPendingEventTargets.clear();
  }

  return {
    read: readSlackNotifications,
    ensureFresh: ensureSlackNotificationsFresh,
    fullRefreshDue: slackNotificationFullRefreshDue,
    noteCooldown: noteSlackNotificationCooldown,
    performTargetRefresh: performSlackTargetRefresh,
    publishSocketEvent: publishSlackSocketEvent,
    refreshConversationNames: refreshSlackConversationNames,
    enqueueEventTarget: enqueueSlackEventTarget,
    requestSocketDownCatchup: requestSlackSocketDownCatchup,
    requestSocketReadyCatchup: requestSlackSocketReadyCatchup,
    retireTrackedThreadIfUnfollowed: retireSlackTrackedThreadIfUnfollowed,
    startRecovery: startSlackNotificationRecovery,
    stop: stopSlackNotificationReader,
  };
}
