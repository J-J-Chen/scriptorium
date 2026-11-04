// slack-read-sync.js — the read-receipt machine: page-readability, visible-ts
// tracking, the flush/retry/ack pipeline, and the conversation/thread activity
// ledger. slackReadSyncWarnings + the SLACK_READ_* timings live here.

import { announce, api, errorNeedsIdentityReset } from "./slack-messages-runtime.js";
import { compareSlackTimestamps, slackRefsEqual } from "./slack-messages-model.js";
import { conversationForId } from "./slack-messages-refs.js";
import { latestSlackTimestamp, slackMessagesState, slackTimelineRef } from "./slack-messages-state.js";
import { imageLightboxEl, peersEl, searchOverlayEl, viewEl, wakeDialogEl } from "./slack-messages-dom.js";
import { messagesCtl } from "./slack-messages-controller.js";

const slackReadSyncWarnings = new Set();

export const SLACK_READ_VISIBILITY_DELAY_MS = 160;

export const SLACK_READ_SYNC_INTERVAL_MS = 5_000;

export const SLACK_READ_MAX_RETRY_DELAY_MS = 60_000;

const SLACK_READ_DETACHED_RETRY_LIMIT = 3;

function slackMessagesPageIsReadable() {
  if (!slackMessagesState.open || viewEl.hidden || viewEl.inert) return false;
  if (document.visibilityState === "hidden") return false;
  // A covering page must independently block reads, even if another async
  // Messages owner changes inert while finishing its metadata verification.
  if (document.querySelector("#slackSearchView")?.hidden === false) return false;
  if (!searchOverlayEl.hidden || !wakeDialogEl.hidden || !imageLightboxEl.hidden) return false;
  return typeof document.hasFocus !== "function" || document.hasFocus();
}

function visibleSlackMessageTs(view) {
  if (
    !slackMessagesPageIsReadable() ||
    !view?.readAckAuthoritative ||
    view.pendingResume ||
    view.pendingTargetTs ||
    !view.element?.isConnected ||
    !view.timelineEl
  ) {
    return null;
  }
  const clippingRects = [
    view.element.getBoundingClientRect(),
    view.timelineEl.getBoundingClientRect(),
    view.element.closest(".slack-messages-window-layout")?.getBoundingClientRect(),
    peersEl.contains(view.element) ? peersEl.getBoundingClientRect() : null,
  ].filter(Boolean);
  const top = Math.max(0, ...clippingRects.map((rect) => rect.top));
  const bottom = Math.min(window.innerHeight, ...clippingRects.map((rect) => rect.bottom));
  const left = Math.max(0, ...clippingRects.map((rect) => rect.left));
  const right = Math.min(window.innerWidth, ...clippingRects.map((rect) => rect.right));
  if (bottom <= top || right <= left) return null;

  let latest = null;
  for (const row of view.timelineEl.querySelectorAll(".slack-message-row[data-message-ts]")) {
    const rect = row.getBoundingClientRect();
    const visibleHeight = Math.min(bottom, rect.bottom) - Math.max(top, rect.top);
    const visibleWidth = Math.min(right, rect.right) - Math.max(left, rect.left);
    const enoughHeight = Math.min(24, Math.max(1, rect.height / 2));
    const enoughWidth = Math.min(24, Math.max(1, rect.width / 2));
    if (visibleHeight < enoughHeight || visibleWidth < enoughWidth) continue;
    const ts = row.dataset.messageTs;
    if (compareSlackTimestamps(ts, ts) === null) continue;
    if (!latest || compareSlackTimestamps(ts, latest) > 0) latest = ts;
  }
  return latest;
}

function slackReadNotificationId(ref) {
  const canonical = slackTimelineRef(ref);
  if (!canonical) return null;
  return canonical.threadTs
    ? `${canonical.conversationId}:${canonical.threadTs}`
    : canonical.conversationId;
}

function slackReadSyncFailureDetails(failure) {
  const upstream = failure?.slack && typeof failure.slack === "object"
    ? failure.slack
    : failure;
  const code = upstream?.code || "slack_unavailable";
  if (upstream?.supported === false || code === "thread_read_unsupported") {
    return {
      code: "thread_read_unsupported",
      kind: "unknown",
      message:
        "Notification cleared here. Slack does not expose a thread-specific read cursor, so this thread is unchanged in Slack.",
    };
  }
  if (code === "missing_scope") {
    return {
      code,
      kind: "failed",
      message:
        "Notification cleared here, but Slack could not mark it read. Reinstall the Slack app with the required conversation write scopes, then update the connection.",
    };
  }
  if (Number(failure?.status) === 404) {
    return {
      code: "read_route_unavailable",
      kind: "failed",
      message:
        "Notification cleared here, but Slack read sync is unavailable until the Scriptorium server is restarted.",
    };
  }
  return {
    code,
    kind: "unknown",
    message: `Notification cleared here, but Slack could not mark it read (${code}).`,
  };
}

function advertisedSlackReadSyncFailure(view) {
  // Thread reads sync via subscriptions.thread.mark, whose reachability is
  // independent of the conversations.mark write scopes the capabilities probe
  // reports. Never pre-flag a thread as failing — let the server response drive
  // any warning (normally success, so no warning at all).
  if (view?.ref?.threadTs) return null;
  const capabilities = slackMessagesState.status?.capabilities?.readSync;
  if (capabilities?.known !== true) return null;
  const conversationType = conversationForId(view?.ref?.conversationId)?.type;
  const capabilityKey = {
    channel: "channel",
    public_channel: "channel",
    private_channel: "privateChannel",
    group: "privateChannel",
    im: "im",
    mpim: "mpim",
  }[conversationType];
  if (!capabilityKey || capabilities[capabilityKey] !== false) return null;
  return {
    slack: {
      ok: false,
      supported: true,
      code: "missing_scope",
    },
  };
}

function setSlackReadSyncWarning(view, failure, identity) {
  if (!view) return;
  const warning = slackReadSyncFailureDetails(failure);
  const changed =
    view.readSyncWarning?.code !== warning.code ||
    view.readSyncWarning?.message !== warning.message;
  view.readSyncWarning = warning;
  if (changed) messagesCtl.renderMutation(view);
  const key = `${identity}:${warning.code}`;
  if (slackReadSyncWarnings.has(key)) return;
  slackReadSyncWarnings.add(key);
  announce(warning.message);
}

function clearSlackReadSyncWarning(view) {
  if (!view?.readSyncWarning) return;
  view.readSyncWarning = null;
  messagesCtl.renderMutation(view);
}

async function flushSlackRead(view) {
  if (view.readAckInFlight || !view.pendingReadTs) return;
  const throughTs = view.pendingReadTs;
  const identity = view.pendingReadIdentityKey;
  if (!identity || slackMessagesState.identityKey !== identity) {
    view.pendingReadTs = null;
    view.pendingReadIdentityKey = null;
    return;
  }
  view.pendingReadTs = null;
  view.pendingReadIdentityKey = null;
  view.readAckInFlightTs = throughTs;
  view.lastReadSyncAt = Date.now();
  const request = api.markRead(slackTimelineRef(view.ref), {
    throughTs,
    identityKey: identity,
  });
  view.readAckInFlight = request;
  try {
    const result = await request;
    if (slackMessagesState.identityKey === identity) {
      if (result?.slack?.ok === true) {
        view.lastReadAckTs = latestSlackTimestamp(view.lastReadAckTs, throughTs);
        view.readRetryCount = 0;
        view.readRetryAt = 0;
        clearSlackReadSyncWarning(view);
      } else if (result?.slack?.supported === false) {
        // Slack has no documented thread-specific cursor. Treat the local
        // receipt as terminal for delivery while explaining the limitation.
        view.lastReadAckTs = latestSlackTimestamp(view.lastReadAckTs, throughTs);
        view.readRetryCount = 0;
        view.readRetryAt = 0;
        setSlackReadSyncWarning(view, result, identity);
      } else if (result?.slack?.retryable === true) {
        retrySlackRead(view, throughTs, identity, result.slack.retryAfterMs);
      } else {
        // The local notification is already dismissed, but this exact cursor
        // has not reached Slack. Retain it without immediately hammering a
        // terminal failure; reopening or reconnecting offers it again.
        rememberDeferredSlackRead(view, throughTs, identity);
        view.readRetryCount = 0;
        view.readRetryAt = 0;
        setSlackReadSyncWarning(view, result, identity);
      }
    }
  } catch (error) {
    if (slackMessagesState.identityKey === identity) {
      if (errorNeedsIdentityReset(error)) {
        messagesCtl.recoverSlackIdentity(error);
      } else if (
        error?.code === "network_error" ||
        error?.status === 429 ||
        error?.status >= 500
      ) {
        retrySlackRead(view, throughTs, identity, error.retryAfterMs);
      } else {
        rememberDeferredSlackRead(view, throughTs, identity);
        view.readRetryCount = 0;
        view.readRetryAt = 0;
        setSlackReadSyncWarning(view, error, identity);
      }
    }
  } finally {
    if (view.readAckInFlight === request) {
      view.readAckInFlight = null;
      view.readAckInFlightTs = null;
    }
    if (view.pendingReadTs) scheduleSlackReadFlush(view);
  }
}

export function rememberPendingSlackRead(view, throughTs, identity) {
  if (!throughTs || !identity) return false;
  if (
    view.pendingReadIdentityKey === identity &&
    view.pendingReadTs &&
    compareSlackTimestamps(view.pendingReadTs, throughTs) >= 0
  ) {
    return false;
  }
  view.pendingReadTs = throughTs;
  view.pendingReadIdentityKey = identity;
  return true;
}

function rememberDeferredSlackRead(view, throughTs, identity) {
  if (!throughTs || !identity) return false;
  if (
    view.deferredReadIdentityKey === identity &&
    view.deferredReadTs &&
    compareSlackTimestamps(view.deferredReadTs, throughTs) >= 0
  ) {
    return false;
  }
  view.deferredReadTs = throughTs;
  view.deferredReadIdentityKey = identity;
  return true;
}

function retrySlackRead(view, throughTs, identity, retryAfterMs = 0) {
  view.readRetryCount = (view.readRetryCount || 0) + 1;
  if (view.readAckDetached && view.readRetryCount > SLACK_READ_DETACHED_RETRY_LIMIT) {
    rememberDeferredSlackRead(view, throughTs, identity);
    view.pendingReadTs = null;
    view.pendingReadIdentityKey = null;
    view.readRetryAt = 0;
    return false;
  }
  const exponential = Math.min(
    SLACK_READ_MAX_RETRY_DELAY_MS,
    SLACK_READ_SYNC_INTERVAL_MS * (2 ** Math.max(0, view.readRetryCount - 1)),
  );
  const requested = Math.max(0, Number(retryAfterMs) || 0);
  view.readRetryAt = Date.now() + Math.min(
    SLACK_READ_MAX_RETRY_DELAY_MS,
    Math.max(exponential, requested),
  );
  return rememberPendingSlackRead(view, throughTs, identity);
}

export function scheduleSlackReadFlush(view) {
  if (!view?.pendingReadTs || view.readAckInFlight) return;
  window.clearTimeout(view.readAckTimer);
  const delay = Math.max(
    0,
    SLACK_READ_SYNC_INTERVAL_MS - (Date.now() - (view.lastReadSyncAt || 0)),
    (view.readRetryAt || 0) - Date.now(),
  );
  view.readAckTimer = window.setTimeout(() => {
    view.readAckTimer = null;
    flushSlackRead(view);
  }, delay);
}

export function attachNotificationAck(view, ack) {
  if (!view || !ack) return;
  const throughTs =
    typeof ack.throughTs === "string" && compareSlackTimestamps(ack.throughTs, ack.throughTs) !== null
      ? ack.throughTs
      : null;
  const notificationId =
    typeof ack.notificationId === "string" && ack.notificationId.trim()
      ? ack.notificationId.trim()
      : slackReadNotificationId(view.ref);
  if (!notificationId && !throughTs) return;
  view.pendingNotificationAck = { notificationId, throughTs };
}

export function acknowledgeSlackNotificationCover(view, throughTs, { syncUpstream = true } = {}) {
  if (!view || compareSlackTimestamps(throughTs, throughTs) === null) return false;
  const notificationId =
    view.pendingNotificationAck?.notificationId || slackReadNotificationId(view.ref);
  if (!notificationId) return false;
  view.lastReadProjectedTs = latestSlackTimestamp(view.lastReadProjectedTs, throughTs);
  window.dispatchEvent(
    new CustomEvent("slack:message-read", {
      detail: { notificationId, throughTs },
    }),
  );
  if (syncUpstream && slackMessagesState.identityKey && !view.absenceMessage) {
    rememberPendingSlackRead(view, throughTs, slackMessagesState.identityKey);
    scheduleSlackReadFlush(view);
  }
  return true;
}

export function queueVisibleSlackRead(view, { forceProjection = false } = {}) {
  const throughTs = visibleSlackMessageTs(view);
  if (!throughTs) return;
  const advertisedFailure = advertisedSlackReadSyncFailure(view);
  if (advertisedFailure) {
    setSlackReadSyncWarning(view, advertisedFailure, slackMessagesState.identityKey);
  }
  if (
    forceProjection ||
    !view.lastReadProjectedTs ||
    compareSlackTimestamps(throughTs, view.lastReadProjectedTs) > 0
  ) {
    view.lastReadProjectedTs = throughTs;
    window.dispatchEvent(
      new CustomEvent("slack:message-read", {
        detail: {
          notificationId: slackReadNotificationId(view.ref),
          throughTs,
        },
      }),
    );
  }

  const alreadyCovered = latestSlackTimestamp(
    view.lastReadAckTs,
    view.readAckInFlightTs,
    view.pendingReadTs,
    view.deferredReadTs,
  );
  if (!alreadyCovered || compareSlackTimestamps(throughTs, alreadyCovered) > 0) {
    rememberPendingSlackRead(view, throughTs, slackMessagesState.identityKey);
  }
  // A pending high-water still needs a timer even when it already covers this
  // exact visible row (for example, after a slow in-flight request completes).
  if (view.pendingReadTs) scheduleSlackReadFlush(view);
}

export function scheduleVisibleSlackRead(
  view,
  delay = SLACK_READ_VISIBILITY_DELAY_MS,
  options = {},
) {
  if (!view) return;
  window.clearTimeout(view.readVisibilityTimer);
  view.readVisibilityTimer = window.setTimeout(() => {
    view.readVisibilityTimer = null;
    if (slackMessagesState.viewsById[view.id] === view) {
      queueVisibleSlackRead(view, options);
    }
  }, delay);
}

export function scheduleAllVisibleSlackReads(options = {}) {
  for (const view of Object.values(slackMessagesState.viewsById)) {
    scheduleVisibleSlackRead(view, SLACK_READ_VISIBILITY_DELAY_MS, options);
  }
}

function viewActivityTs(view) {
  return latestSlackTimestamp(
    view?.root?.latestReplyTs,
    view?.root?.ts,
    (view?.messages || []).map((message) => message?.latestReplyTs || message?.ts),
  );
}

export function learnConversationActivity(conversationId, ...values) {
  if (!conversationId) return null;
  const latest = latestSlackTimestamp(
    slackMessagesState.conversationActivityById.get(conversationId),
    ...values,
  );
  if (latest) slackMessagesState.conversationActivityById.set(conversationId, latest);
  return latest;
}

export function knownConversationActivityTs(conversation) {
  return latestSlackTimestamp(
    conversation?.latestTs,
    conversation?.knownActivityTs,
    slackMessagesState.conversationActivityById.get(conversation?.id),
  );
}

export function knownThreadActivityTs(thread) {
  const ref = slackTimelineRef(thread?.ref);
  return latestSlackTimestamp(
    thread?.latestActivityTs,
    thread?.root?.latestReplyTs,
    thread?.root?.ts,
    Object.values(slackMessagesState.viewsById)
      .filter((view) => slackRefsEqual(slackTimelineRef(view.ref), ref))
      .map(viewActivityTs),
  );
}

export function resetSlackReadSync() {
  slackReadSyncWarnings.clear();
}
