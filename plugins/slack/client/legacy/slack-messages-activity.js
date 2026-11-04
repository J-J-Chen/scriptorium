// slack-messages-activity.js — the background activity-refresh machinery: the
// live-edge refresh + metadata-refresh timers/accumulators, the drain scheduler,
// slackViewAtLiveEdge/slackViewEligibleForLiveRefresh/refreshLiveEdgeViews, and
// the slack:activity-changed handler. initSlackMessagesActivity() wires the
// listener; resetSlackActivityRefresh() drops the pending refresh + accumulators
// (from closeSlackMessages and clearSlackIdentityRuntime).

import { loadConversations, loadRecentThreads, slackMetadataLoadedAt, slackMetadataLoadedRecently, slackMetadataLoading } from "./slack-messages-metadata.js";
import { RESUME_BOTTOM_THRESHOLD_PX, slackMessagesOpenGeneration, slackMessagesState } from "./slack-messages-state.js";
import { loadWakes } from "./slack-messages-wake.js";
import { messagesCtl } from "./slack-messages-controller.js";

let slackActivityRefreshTimer = null;

let slackActivityMetadataRefreshTimer = null;

let slackActivityMetadataRefreshDueAt = 0;

let slackActivityMetadataRefreshOpenGeneration = 0;

let slackActivityMetadataRefreshIdentityGeneration = 0;

let slackActivityMetadataRefreshKinds = [];

// Targeting hints for the pending (debounced) activity refresh, accumulated
// across every slack:activity-changed event that coalesces into one refresh:
// the union of changed conversation ids, and whether any event was a full
// (reconnect-recovery) resync. Drained when the debounced refresh fires.
export let slackActivityRefreshChangedConversations = new Set();

export let slackActivityRefreshFull = false;

let slackActivityRefreshRunning = null;

export const SLACK_OPEN_REFRESH_STALE_MS = {
  conversations: 30_000,
  recentThreads: 20_000,
  wakes: 15_000,
  directory: 5 * 60_000,
};

const SLACK_ACTIVITY_METADATA_REFRESH_STALE_MS = {
  conversations: 5_000,
  recentThreads: 5_000,
  wakes: 5_000,
};

const SLACK_ACTIVITY_METADATA_KINDS = ["conversations", "recentThreads", "wakes"];

const SLACK_LIVE_EDGE_REFRESH_CONCURRENCY = 2;

function clearSlackActivityMetadataRefreshTimer() {
  window.clearTimeout(slackActivityMetadataRefreshTimer);
  slackActivityMetadataRefreshTimer = null;
  slackActivityMetadataRefreshDueAt = 0;
  slackActivityMetadataRefreshOpenGeneration = 0;
  slackActivityMetadataRefreshIdentityGeneration = 0;
  slackActivityMetadataRefreshKinds = [];
}

function scheduleSlackDelayedActivityMetadataRefresh(
  delayMs,
  { openGeneration, identityGeneration, kinds = SLACK_ACTIVITY_METADATA_KINDS } = {},
) {
  if (!slackMessagesState.open || slackMessagesState.identityChanging) return;
  const requestedOpenGeneration = openGeneration ?? slackMessagesOpenGeneration;
  const requestedIdentityGeneration =
    identityGeneration ?? slackMessagesState.identityGeneration;
  let requestedKinds = [...new Set(kinds)];
  const dueAt = Date.now() + Math.max(0, delayMs);
  if (slackActivityMetadataRefreshTimer !== null) {
    const sameGeneration =
      slackActivityMetadataRefreshOpenGeneration === requestedOpenGeneration &&
      slackActivityMetadataRefreshIdentityGeneration === requestedIdentityGeneration;
    if (sameGeneration) {
      requestedKinds = [
        ...new Set([...slackActivityMetadataRefreshKinds, ...requestedKinds]),
      ];
      if (
        slackActivityMetadataRefreshDueAt > 0 &&
        slackActivityMetadataRefreshDueAt <= dueAt
      ) {
        // Keep the earlier wake-up, but never let its narrower obligation hide
        // metadata kinds named by a later Socket event.
        slackActivityMetadataRefreshKinds = requestedKinds;
        return;
      }
    }
  }
  clearSlackActivityMetadataRefreshTimer();
  slackActivityMetadataRefreshDueAt = dueAt;
  slackActivityMetadataRefreshOpenGeneration = requestedOpenGeneration;
  slackActivityMetadataRefreshIdentityGeneration = requestedIdentityGeneration;
  slackActivityMetadataRefreshKinds = requestedKinds;
  slackActivityMetadataRefreshTimer = window.setTimeout(() => {
    const pendingOpenGeneration = slackActivityMetadataRefreshOpenGeneration;
    const pendingIdentityGeneration = slackActivityMetadataRefreshIdentityGeneration;
    const pendingKinds = [...slackActivityMetadataRefreshKinds];
    clearSlackActivityMetadataRefreshTimer();
    if (!slackMessagesState.open || slackMessagesState.identityChanging) return;
    if (
      pendingOpenGeneration !== slackMessagesOpenGeneration ||
      pendingIdentityGeneration !== slackMessagesState.identityGeneration
    ) {
      return;
    }
    if (slackMessagesState.pendingConversationWrites.size > 0) {
      scheduleSlackDelayedActivityMetadataRefresh(250, {
        openGeneration: pendingOpenGeneration,
        identityGeneration: pendingIdentityGeneration,
        kinds: pendingKinds,
      });
      return;
    }
    scheduleSlackActivityMetadataRefresh({
      openGeneration: pendingOpenGeneration,
      identityGeneration: pendingIdentityGeneration,
      kinds: pendingKinds,
    });
  }, Math.max(0, dueAt - Date.now()));
}

export function slackMetadataNeedsRefresh(kind, staleMs, error = null) {
  return Boolean(error) ||
    (!slackMetadataLoading(kind) && !slackMetadataLoadedRecently(kind, staleMs));
}

function scheduleSlackActivityRefreshDrain(delayMs = 250) {
  if (!slackMessagesState.open || slackMessagesState.identityChanging) return;
  if (slackMessagesState.pendingConversationWrites.size > 0) return;
  if (slackActivityRefreshTimer !== null) return;
  slackActivityRefreshTimer = window.setTimeout(async () => {
    slackActivityRefreshTimer = null;
    if (slackActivityRefreshRunning) return;
    if (!slackMessagesState.open || slackMessagesState.pendingConversationWrites.size > 0) return;
    const full = slackActivityRefreshFull;
    const changed = slackActivityRefreshChangedConversations;
    slackActivityRefreshFull = false;
    slackActivityRefreshChangedConversations = new Set();
    if (!full && changed.size === 0) return;
    const openGeneration = slackMessagesOpenGeneration;
    const identityGeneration = slackMessagesState.identityGeneration;
    const refreshRun = {};
    slackActivityRefreshRunning = refreshRun;
    try {
      await refreshLiveEdgeViews({ full, changed, openGeneration, identityGeneration });
      if (
        !slackMessagesState.open ||
        openGeneration !== slackMessagesOpenGeneration ||
        identityGeneration !== slackMessagesState.identityGeneration
      ) {
        return;
      }
      if (slackMessagesState.pendingConversationWrites.size > 0) {
        if (full) slackActivityRefreshFull = true;
        for (const id of changed) slackActivityRefreshChangedConversations.add(id);
        return;
      }
      scheduleSlackActivityMetadataRefresh({ openGeneration, identityGeneration });
    } finally {
      if (slackActivityRefreshRunning === refreshRun) {
        slackActivityRefreshRunning = null;
      }
      if (
        slackMessagesState.open &&
        !slackMessagesState.identityChanging &&
        slackMessagesState.pendingConversationWrites.size === 0 &&
        (slackActivityRefreshFull || slackActivityRefreshChangedConversations.size > 0)
      ) {
        scheduleSlackActivityRefreshDrain(0);
      }
    }
  }, Math.max(0, delayMs));
}

// A view is "at the live edge" when it is scroll-pinned within
// RESUME_BOTTOM_THRESHOLD_PX of the bottom — i.e. the user is following the
// conversation live rather than reading back through history. Only these views
// are auto-refreshed on incoming activity: loadView's own "< threshold → scroll
// to the new bottom" branch then follows the newly-arrived message (no yank),
// and the visibility-gated read path marks only what actually lands on screen.
// A scrolled-up reader is deliberately left undisturbed.
export function slackViewAtLiveEdge(view) {
  const timeline = view?.timelineEl;
  if (!timeline) return false;
  const distanceFromBottom = Math.max(
    0,
    timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
  );
  return distanceFromBottom <= RESUME_BOTTOM_THRESHOLD_PX;
}

// Every guard a background timeline reload must respect so it can never clobber
// an in-flight user action (send/upload/react), an opening cache-first read, a
// pending scroll-restore/deep-link, or a superseded/closed view — mirrors the
// loadOlderMessages / refresh-button guard set.
export function slackViewEligibleForLiveRefresh(view) {
  return (
    slackMessagesState.viewsById[view.id] === view &&
    view.hasLoaded &&
    !view.loading &&
    !view.loadingOlder &&
    !view.openingRefreshPending &&
    !view.pendingResume &&
    !view.pendingTargetTs &&
    !slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  );
}

// Live-refresh the open timelines that are following the changed conversation(s)
// at the bottom. `full` (a reconnect recovery, when we can't know what changed
// while offline) targets every open live-edge view; otherwise only views whose
// conversation the push named.
//
// The refresh is a SINGLE page-one read that follows to the new bottom only if
// the view is STILL live when Slack answers. It deliberately does NOT replay depth:
//   - liveEdgeRefresh leaves the current DOM alone while the request is pending,
//     discards the opportunistic result if the reader (or late media/layout)
//     moved before the response, and keeps identical retry snapshots as no-ops.
//   - minimumPageCount:1 skips refreshLoadedView's older-page replay, so a busy
//     channel scrolled deep then back to the edge costs one conversations.history
//     call per push, not one-per-loaded-page (Tier-3 headroom). The append lives
//     on page one; the collapsed scrollback re-pages on the next scroll-up.
// A single loadView also cannot bump the request generation twice, so it can't
// supersede a concurrent send's reconciliation read.
async function refreshLiveEdgeViews({ full, changed, openGeneration, identityGeneration }) {
  const targets = Object.values(slackMessagesState.viewsById).filter(
    (view) =>
      slackViewEligibleForLiveRefresh(view) &&
      (full || changed.has(view.ref.conversationId)) &&
      slackViewAtLiveEdge(view),
  );
  const queue = [...targets];
  const workerCount = Math.min(SLACK_LIVE_EDGE_REFRESH_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (queue.length) {
      const view = queue.shift();
      if (!view) return;
      if (
        !slackMessagesState.open ||
        openGeneration !== slackMessagesOpenGeneration ||
        identityGeneration !== slackMessagesState.identityGeneration ||
        !slackViewEligibleForLiveRefresh(view) ||
        !slackViewAtLiveEdge(view)
      ) {
        continue;
      }
      await messagesCtl.refreshLoadedView(view, {
        scrollToBottom: true,
        liveEdgeRefresh: true,
        minimumPageCount: 1,
      });
    }
  }));
}

function scheduleSlackActivityMetadataRefresh(
  {
    openGeneration,
    identityGeneration,
    kinds = SLACK_ACTIVITY_METADATA_KINDS,
  },
) {
  const refreshes = [];
  const pendingKinds = [];
  let nextDelayedRefreshMs = Infinity;
  const now = Date.now();
  const considerTrailingRefresh = (kind, staleMs, error) => {
    if (error) return;
    pendingKinds.push(kind);
    const loadedAt = slackMetadataLoadedAt[kind] || 0;
    const dueAt = slackMetadataLoading(kind)
      ? now + staleMs
      : loadedAt > 0
      ? loadedAt + staleMs
      : now;
    nextDelayedRefreshMs = Math.min(nextDelayedRefreshMs, Math.max(0, dueAt - now));
  };
  for (const kind of kinds) {
    const staleMs = SLACK_ACTIVITY_METADATA_REFRESH_STALE_MS[kind];
    const error = slackMessagesState[`${kind}Error`];
    if (!staleMs) continue;
    if (slackMetadataNeedsRefresh(kind, staleMs, error)) {
      if (kind === "conversations") {
        refreshes.push(loadConversations({ fresh: true, reset: true }));
      } else if (kind === "recentThreads") {
        refreshes.push(loadRecentThreads());
      } else if (kind === "wakes") {
        refreshes.push(loadWakes());
      }
    } else {
      considerTrailingRefresh(kind, staleMs, error);
    }
  }
  if (!refreshes.length) {
    if (pendingKinds.length && Number.isFinite(nextDelayedRefreshMs)) {
      scheduleSlackDelayedActivityMetadataRefresh(nextDelayedRefreshMs, {
        openGeneration,
        identityGeneration,
        kinds: pendingKinds,
      });
    }
    return;
  }
  clearSlackActivityMetadataRefreshTimer();
  void Promise.all(refreshes).then(() => {
    if (
      !slackMessagesState.open ||
      openGeneration !== slackMessagesOpenGeneration ||
      identityGeneration !== slackMessagesState.identityGeneration
    ) {
      return;
    }
    if (pendingKinds.length) {
      scheduleSlackActivityMetadataRefresh({
        openGeneration,
        identityGeneration,
        kinds: pendingKinds,
      });
    }
    messagesCtl.openInitialDestination();
  });
}

export function scheduleSlackMessagesActivityRefresh(event) {
  if (!slackMessagesState.open || slackMessagesState.identityChanging) return;
  const detail = event?.detail || {};
  if (detail.full) slackActivityRefreshFull = true;
  if (Array.isArray(detail.conversations)) {
    for (const id of detail.conversations) {
      if (typeof id === "string" && id) slackActivityRefreshChangedConversations.add(id);
    }
  }
  // A write owns the conversation-list refresh and per-view reconciliation while
  // its lock is held. DEFER rather than drop: the hints stay accumulated (this
  // activity may be for a DIFFERENT open conversation, not the one being
  // written), and setConversationWritePending replays them when the lock clears.
  if (slackMessagesState.pendingConversationWrites.size > 0) return;
  window.clearTimeout(slackActivityRefreshTimer);
  slackActivityRefreshTimer = null;
  scheduleSlackActivityRefreshDrain(250);
}

export function initSlackMessagesActivity() {
  window.addEventListener("slack:activity-changed", scheduleSlackMessagesActivityRefresh);
}

export function resetSlackActivityRefresh() {
  window.clearTimeout(slackActivityRefreshTimer);
  slackActivityRefreshTimer = null;
  slackActivityRefreshRunning = null;
  clearSlackActivityMetadataRefreshTimer();
  slackActivityRefreshFull = false;
  slackActivityRefreshChangedConversations = new Set();
}
