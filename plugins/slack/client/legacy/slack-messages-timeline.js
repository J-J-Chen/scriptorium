// slack-messages-timeline.js — the timeline load + write-reconciliation core:
// stale-retry scheduling, thread discovery, loadView/loadViewCacheFirst, the
// retained-view refresh set, loadOlderMessages, the post-mutation conversation/
// view refresh planner, submitPost, and changeReaction. resetSlackTimelineRuntime()
// clears the mutation-refresh tails (from clearSlackIdentityRuntime).

import { randomId } from "/js/core/util.js";
import { closeMentionCompletion, renderComposer } from "./slack-composer.js";
import { clearPendingFile, pendingFileName } from "./slack-message-attachments.js";
import { serializeSlackMentionBindings } from "/js/slack-message-text.js";
import { slackViewAtLiveEdge, slackViewEligibleForLiveRefresh } from "./slack-messages-activity.js";
import { loadConversations, recoverSlackIdentity, rememberConversationMetadata } from "./slack-messages-metadata.js";
import { beginSlackViewRequest, canonicalSlackRef, finishSlackViewRequest, isSlackViewRequestCurrent, prependOlderSlackMessages, slackRefKey } from "./slack-messages-model.js";
import { renderNavigation } from "./slack-messages-nav.js";
import { discoveredThread } from "./slack-messages-refs.js";
import { AUTHORITATIVE_ABSENCE_CODES, DEFINITELY_AMBIGUOUS_CODES, api, browserCacheIdentityKey, errorNeedsIdentityReset, isRetryableSlackReadError, publicErrorMessage, slackReactionPicker } from "./slack-messages-runtime.js";
import { forgetStoredDraft, latestSlackTimestamp, slackMessagesOpenGeneration, slackMessagesState, slackTimelineRef } from "./slack-messages-state.js";
import { applyPendingViewResume, ensureViewRuntime, refreshWindowLoadControls, renderWindow, restorePendingMessageTarget, restorePersistedViewResume, restoreScrollTop } from "./slack-messages-window.js";
import { SLACK_READ_MAX_RETRY_DELAY_MS, SLACK_READ_SYNC_INTERVAL_MS, acknowledgeSlackNotificationCover, learnConversationActivity, scheduleVisibleSlackRead } from "./slack-read-sync.js";
import { messagesCtl, provideSlackMessagesCalls } from "./slack-messages-controller.js";

// completeUploadExternal can succeed before conversations.replies/history
// exposes the file-share. Retry the authoritative refresh a few times before
// asking the user to click Retry refresh. Never replay the upload itself.
const SLACK_FILE_VERIFY_RETRY_DELAYS_MS = [250, 500, 1_000];

const SLACK_RETAINED_OPEN_REFRESH_CONCURRENCY = 2;

export function clearSlackViewStaleRetry(view) {
  if (view.staleRetryTimer) {
    window.clearTimeout(view.staleRetryTimer);
    view.staleRetryTimer = null;
  }
  view.staleRetryCount = 0;
}

// A fresh read that was rate-limited (real 429) or held back by the pacer leaves
// the cached copy on screen and quietly re-reads so the view self-heals without
// a manual Retry. Normal reads render an inline stale note; live-edge reads stay
// paint-free and retry only while the reader still follows the conversation.
// Backoff honors Retry-After and a closed/reopened/changed view always no-ops.
function scheduleSlackViewStaleRetry(
  view,
  error,
  { liveEdgeRefresh = false } = {},
) {
  if (!isRetryableSlackReadError(error)) return;
  if (slackMessagesState.viewsById[view.id] !== view) return;
  view.staleRetryCount = (view.staleRetryCount || 0) + 1;
  const backoff = Math.min(
    SLACK_READ_MAX_RETRY_DELAY_MS,
    SLACK_READ_SYNC_INTERVAL_MS * 2 ** Math.max(0, view.staleRetryCount - 1),
  );
  const requested = Math.max(0, Number(error?.retryAfterMs) || 0);
  const delay = Math.min(SLACK_READ_MAX_RETRY_DELAY_MS, Math.max(backoff, requested));
  window.clearTimeout(view.staleRetryTimer);
  const openGeneration = slackMessagesOpenGeneration;
  const identityGeneration = slackMessagesState.identityGeneration;
  view.staleRetryTimer = window.setTimeout(() => {
    view.staleRetryTimer = null;
    if (
      !slackMessagesState.open ||
      openGeneration !== slackMessagesOpenGeneration ||
      identityGeneration !== slackMessagesState.identityGeneration ||
      slackMessagesState.viewsById[view.id] !== view ||
      view.loading ||
      view.openingRefreshPending ||
      slackMessagesState.pendingConversationWrites.has(view.ref.conversationId) ||
      (liveEdgeRefresh &&
        (!slackViewEligibleForLiveRefresh(view) || !slackViewAtLiveEdge(view)))
    ) {
      return;
    }
    void loadView(view, { fresh: true, liveEdgeRefresh });
  }, delay);
}

export function rememberThread(conversationId, root, latestActivityTs = null) {
  if (!conversationId || !root?.ts) return;
  const ref = { conversationId, threadTs: root.ts };
  const current = discoveredThread(ref);
  slackMessagesState.discoveredThreads.set(slackRefKey(ref), {
    ref,
    root,
    preview: root.displayText || root.text || "",
    latestActivityTs: latestSlackTimestamp(
      current?.latestActivityTs,
      latestActivityTs,
      root.latestReplyTs,
      root.ts,
    ),
  });
  messagesCtl.refreshThreadReplyContexts(conversationId, root.ts);
}

function rememberThreadSummary(item) {
  const ref = canonicalSlackRef({
    conversationId: item?.conversationId,
    threadTs: item?.threadTs,
  });
  if (!ref?.threadTs) return;
  const current = discoveredThread(ref);
  slackMessagesState.discoveredThreads.set(slackRefKey(ref), {
    ref,
    root: current?.root || null,
    preview: current?.preview || "",
    latestActivityTs: latestSlackTimestamp(
      current?.latestActivityTs,
      item?.latestActivityTs,
      ref.threadTs,
    ),
    participantHint:
      typeof item?.participantHint === "boolean"
        ? item.participantHint
        : (current?.participantHint ?? null),
    subscribedHint:
      typeof item?.subscribedHint === "boolean" ? item.subscribedHint : (current?.subscribedHint ?? null),
    followed:
      typeof item?.followed === "boolean" ? item.followed : (current?.followed ?? null),
  });
}

function discoverThreads(view, payload) {
  if (view.ref.threadTs) {
    const root = payload.root || view.root || payload.messages?.[0] || null;
    rememberThread(
      view.ref.conversationId,
      root,
      latestSlackTimestamp((payload.messages || []).map((message) => message.ts)),
    );
  } else {
    for (const message of payload.messages || []) {
      if (Number(message.replyCount) > 0 || message.isThreadRoot) {
        rememberThread(
          view.ref.conversationId,
          message,
          message.latestReplyTs || message.ts,
        );
      }
    }
  }
  renderNavigation();
}

function mutationOutcomeUnknown(error) {
  return (
    error?.status === 0 ||
    error?.status === 408 ||
    error?.status >= 500 ||
    DEFINITELY_AMBIGUOUS_CODES.has(error?.code)
  );
}

function applyAuthoritativeAbsence(view, error, { restoreTop = null } = {}) {
  if (!AUTHORITATIVE_ABSENCE_CODES.has(error?.code)) return false;
  view.messages = [];
  view.nextCursor = null;
  view.root = null;
  view.error = null;
  view.hasLoaded = true;
  view.loadedPageCount = 1;
  view.loadingOlder = false;
  view.absenceMessage =
    error.code === "channel_not_found"
      ? "This conversation is no longer available to the connected Slack user."
      : "This thread or message is no longer available in Slack.";
  if (view.ref.threadTs) {
    slackMessagesState.discoveredThreads.delete(slackRefKey(slackTimelineRef(view.ref)));
  }
  const ack = view.pendingNotificationAck;
  if (view.pendingTargetTs || ack) {
    const throughTs = ack?.throughTs || view.pendingTargetTs;
    view.pendingTargetTs = null;
    if (ack) {
      acknowledgeSlackNotificationCover(view, throughTs, { syncUpstream: false });
      view.pendingNotificationAck = null;
    }
  }
  renderNavigation();
  renderWindow(view, { restoreTop });
  return true;
}

function writeContextIsCurrent(view, identityGeneration) {
  return (
    identityGeneration === slackMessagesState.identityGeneration &&
    slackMessagesState.viewsById[view.id] === view
  );
}

function slackTimelinePayloadMatches(view, messages, nextCursor, root) {
  return (
    view.nextCursor === nextCursor &&
    JSON.stringify(view.messages) === JSON.stringify(messages) &&
    JSON.stringify(view.root) === JSON.stringify(root)
  );
}

function captureOlderMessageAnchor(timeline) {
  if (!timeline) return null;
  const top = timeline.getBoundingClientRect().top;
  const row = [...timeline.querySelectorAll(".slack-message-row")]
    .find((candidate) => candidate.getBoundingClientRect().bottom > top + 2);
  return row ? {
    ts: row.dataset.messageTs,
    // The positioned timeline is the row's offsetParent. Keep the anchor in
    // layout pixels like scrollTop, even when the app uses CSS zoom.
    offset: row.offsetTop - timeline.scrollTop,
  } : null;
}

function restoreOlderMessageAnchor(timeline, anchor, bottom) {
  const row = anchor && [...timeline.querySelectorAll(".slack-message-row")]
    .find((candidate) => candidate.dataset.messageTs === anchor.ts);
  const top = row
    ? row.offsetTop - anchor.offset
    : timeline.scrollHeight - timeline.clientHeight - bottom;
  restoreScrollTop(timeline, Math.max(0, top));
}

export async function loadView(
  view,
  {
    cursor = null,
    fresh = false,
    cached = false,
    discardBrowserSnapshot = false,
    older = false,
    scrollToBottom = false,
    preserveViewport = false,
    liveEdgeRefresh = false,
  } = {},
) {
  if (slackMessagesState.viewsById[view.id] !== view) return false;
  ensureViewRuntime(view);
  const preserveCurrentViewport = preserveViewport || liveEdgeRefresh;
  const oldTop = view.timelineEl.scrollTop;
  const priorError = view.error;
  const request = beginSlackViewRequest(slackMessagesState, view.id);
  if (liveEdgeRefresh) {
    // Supersede any not-yet-applied live response frame along with its viewport
    // intent. This request will take a new response-time snapshot if it commits.
    view.pendingLiveEdgeScrollGeneration = null;
    view.pendingRefreshViewportBottom = null;
  }
  view.loadingOlder = older;
  if (!older && !cached && !preserveCurrentViewport) {
    view.pendingRefreshViewportBottom = null;
  }
  if (view.hasLoaded && (preserveCurrentViewport || older)) {
    // The cached timeline is already usable. Rebuilding it here schedules an
    // old scrollTop restoration that can overwrite a user move made while the
    // authoritative request is in flight (and needlessly reloads previews).
    // Only loading controls change until the fresh payload arrives.
    refreshWindowLoadControls(view);
  } else {
    renderWindow(view, { restoreTop: oldTop });
  }
  try {
    const payload = await api.readView(view.ref, { cursor, fresh, cached, limit: 50 });
    if (!isSlackViewRequestCurrent(slackMessagesState, request)) return false;
    if (payload.conversation?.id === view.ref.conversationId) {
      rememberConversationMetadata(payload.conversation);
    }
    if (cached && payload.cached === false) {
      finishSlackViewRequest(slackMessagesState, request, {
        ...(discardBrowserSnapshot
          ? {
              messages: [],
              nextCursor: null,
              root: null,
              browserCacheIdentityKey: null,
            }
          : {}),
        error: null,
        hasLoaded: discardBrowserSnapshot ? false : view.hasLoaded,
      });
      if (discardBrowserSnapshot) {
        view.absenceMessage = null;
        view.loadedPageCount = 0;
      }
      view.loadingOlder = false;
      // A miss is not an empty Slack timeline. The cache-first orchestrator
      // immediately starts its authoritative read without painting a false
      // empty state in between.
      return null;
    }
    if (liveEdgeRefresh && !slackViewAtLiveEdge(view)) {
      // Live activity chose this view while it was following the conversation,
      // but the reader (or a late media/layout change) moved it before Slack
      // answered. Discard this opportunistic result instead of replacing the DOM
      // and yanking the viewport to a decision that is now stale.
      finishSlackViewRequest(slackMessagesState, request, { error: priorError });
      view.loadingOlder = false;
      refreshWindowLoadControls(view);
      return false;
    }
    const messages = older
      ? prependOlderSlackMessages(view.messages, payload.messages || [])
      : prependOlderSlackMessages([], payload.messages || []);
    const nextCursor = payload.nextCursor || null;
    const root = payload.root || (view.ref.threadTs ? messages[0] || null : null);
    if (
      liveEdgeRefresh &&
      !priorError &&
      !view.absenceMessage &&
      !view.timelineEl.querySelector(
        ".slack-message-timeline-state.is-error, " +
          ".slack-message-timeline-state.is-error-inline",
      ) &&
      slackTimelinePayloadMatches(view, messages, nextCursor, root)
    ) {
      // Target-proof retries and reconnect recovery can report the same Slack
      // snapshot several times. Keep the existing rows (and decoded media)
      // instead of manufacturing scroll work for a no-op refresh.
      finishSlackViewRequest(slackMessagesState, request);
      view.loadingOlder = false;
      view.readAckAuthoritative = true;
      clearSlackViewStaleRetry(view);
      refreshWindowLoadControls(view);
      return true;
    }
    const completionBottom = Math.max(
      0,
      view.timelineEl.scrollHeight -
        view.timelineEl.clientHeight -
        view.timelineEl.scrollTop,
    );
    const depthAnchor = view.pendingLoadedDepthAnchor;
    const olderAnchor = depthAnchor || (older ? captureOlderMessageAnchor(view.timelineEl) : null);
    if (preserveCurrentViewport && !older) {
      // scrollTop already reflects the newest compositor/user position even
      // when its scroll event is still queued. Make that synchronous snapshot
      // authoritative before replacing the cached DOM; render-induced clamp
      // events can only preserve or increase it through the existing max gate.
      view.pendingRefreshViewportBottom = completionBottom;
    }
    if (liveEdgeRefresh) {
      view.pendingLiveEdgeScrollGeneration = request.generation;
    }
    const initializeScroll = !preserveCurrentViewport &&
      (scrollToBottom || (!view.hasRenderedOnce && !view.pendingResume));
    finishSlackViewRequest(slackMessagesState, request, {
      messages,
      nextCursor,
      root,
      error: null,
      hasLoaded: true,
    });
    if (!cached) view.readAckAuthoritative = true;
    if (!cached) clearSlackViewStaleRetry(view); // fresh read landed — stop retrying
    view.absenceMessage = null;
    view.browserCacheIdentityKey = browserCacheIdentityKey();
    view.loadedPageCount = older ? Math.max(1, view.loadedPageCount) + 1 : 1;
    view.loadingOlder = false;
    if (!cached && !view.ref.threadTs) {
      // Channel history omits ordinary thread replies. Learn only the actual
      // channel-visible message timestamps here; subscribed child threads
      // contribute to their destination family separately.
      learnConversationActivity(
        view.ref.conversationId,
        messages.map((message) => message.ts),
      );
    }
    if (!cached) discoverThreads(view, payload);
    renderWindow(view);
    if (older || depthAnchor) {
      // Keep the response-time row, or the original row during a mutation's
      // history replay. Restore in the same render so a later animation frame
      // cannot overwrite the reader's next scroll gesture.
      restoreOlderMessageAnchor(view.timelineEl, olderAnchor, completionBottom);
    }
    window.requestAnimationFrame(() => {
      if (!slackMessagesState.viewsById[view.id]) return;
      const ownsLiveEdgeScroll = liveEdgeRefresh &&
        view.pendingLiveEdgeScrollGeneration === request.generation;
      const liveEdgeScrollInterrupted = liveEdgeRefresh &&
        !ownsLiveEdgeScroll;
      if (liveEdgeRefresh && !isSlackViewRequestCurrent(slackMessagesState, request)) {
        if (ownsLiveEdgeScroll) {
          view.pendingLiveEdgeScrollGeneration = null;
          view.pendingRefreshViewportBottom = null;
        }
        return;
      }
      if (ownsLiveEdgeScroll) {
        view.pendingLiveEdgeScrollGeneration = null;
      }
      // Reader input after this response's render owns the viewport, even if
      // the queued follow write has not run yet.
      if (liveEdgeScrollInterrupted) {
        if (!older) view.pendingRefreshViewportBottom = null;
        view.hasRenderedOnce = true;
        scheduleVisibleSlackRead(view, 0);
        return;
      }
      if (messagesCtl.applyPendingMessageTarget(view)) {
        view.hasRenderedOnce = true;
        scheduleVisibleSlackRead(view, 0);
        return;
      }
      if (view.pendingResume) {
        applyPendingViewResume(view);
        return;
      }
      if (older || depthAnchor) {
        view.hasRenderedOnce = true;
        scheduleVisibleSlackRead(view, 0);
        return;
      }
      const pendingRefreshViewportBottom = Number.isFinite(view.pendingRefreshViewportBottom)
        ? view.pendingRefreshViewportBottom
        : null;
      if (initializeScroll) {
        restoreScrollTop(view.timelineEl, view.timelineEl.scrollHeight);
      } else if (pendingRefreshViewportBottom !== null) {
        restoreScrollTop(view.timelineEl, Math.max(
          0,
          view.timelineEl.scrollHeight -
            view.timelineEl.clientHeight -
            pendingRefreshViewportBottom,
        ));
      } else if (completionBottom < 24) {
        restoreScrollTop(view.timelineEl, view.timelineEl.scrollHeight);
      } else {
        restoreScrollTop(view.timelineEl, Math.max(
          0,
          view.timelineEl.scrollHeight - view.timelineEl.clientHeight - completionBottom,
        ));
      }
      if (!older) view.pendingRefreshViewportBottom = null;
      view.hasRenderedOnce = true;
      messagesCtl.restoreWindowMessageCursor(view);
      scheduleVisibleSlackRead(view, 0);
    });
    return true;
  } catch (error) {
    if (!isSlackViewRequestCurrent(slackMessagesState, request)) return false;
    if (
      liveEdgeRefresh &&
      !slackViewAtLiveEdge(view) &&
      !errorNeedsIdentityReset(error) &&
      !AUTHORITATIVE_ABSENCE_CODES.has(error?.code)
    ) {
      finishSlackViewRequest(slackMessagesState, request, { error: priorError });
      view.loadingOlder = false;
      refreshWindowLoadControls(view);
      return false;
    }
    if (liveEdgeRefresh && isRetryableSlackReadError(error)) {
      // A background activity read is opportunistic. Keep the usable rows and
      // retry silently while this view is still following the live edge; an
      // inline error repaint would itself manufacture scroll restoration work.
      finishSlackViewRequest(slackMessagesState, request, { error: priorError });
      view.loadingOlder = false;
      scheduleSlackViewStaleRetry(view, error, { liveEdgeRefresh: true });
      refreshWindowLoadControls(view);
      return false;
    }
    const discardCachedView = cached && discardBrowserSnapshot;
    finishSlackViewRequest(slackMessagesState, request, {
      ...(discardCachedView
        ? {
            messages: [],
            nextCursor: null,
            root: null,
            browserCacheIdentityKey: null,
          }
        : {}),
      error: discardCachedView ? null : error,
      hasLoaded: discardCachedView ? false : view.hasLoaded,
    });
    if (discardCachedView) {
      view.absenceMessage = null;
      view.loadedPageCount = 0;
    }
    view.loadingOlder = false;
    const currentTop = view.timelineEl.scrollTop;
    if (!cached && applyAuthoritativeAbsence(view, error, { restoreTop: currentTop })) {
      return true;
    }
    if (errorNeedsIdentityReset(error)) {
      recoverSlackIdentity(error);
      return false;
    }
    if (discardCachedView) return false;
    // A rate-limited / paced fresh read keeps its cached copy visible; quietly
    // re-read until it goes fresh instead of stranding a manual Retry.
    if (!cached) scheduleSlackViewStaleRetry(view, error);
    renderWindow(view, { restoreTop: currentTop });
    return false;
  }
}

function loadViewCacheFirst(
  view,
  { scrollToBottom = false, discardBrowserSnapshot = false } = {},
) {
  const openingGeneration = ++view.openingRefreshGeneration;
  view.openingRefreshPending = true;
  const cacheReady = loadView(view, {
    cached: true,
    discardBrowserSnapshot,
    scrollToBottom,
  });
  const cacheGeneration = view.requestGeneration;
  const refreshComplete = cacheReady
    .then(async (cacheResult) => {
      if (cacheResult === true) {
        // A promise continued from inside one animation-frame callback can run
        // before that frame is painted. Crossing a second frame guarantees the
        // cached DOM was presented before the authoritative request begins.
        await new Promise((resolve) => {
          window.requestAnimationFrame(() => window.requestAnimationFrame(resolve));
        });
      }
      if (
        slackMessagesState.viewsById[view.id] !== view ||
        view.openingRefreshGeneration !== openingGeneration ||
        view.requestGeneration !== cacheGeneration ||
        slackMessagesState.identityChanging
      ) {
        return false;
      }
      const freshResult = await loadView(view, {
        fresh: true,
        scrollToBottom: cacheResult !== true && scrollToBottom,
        preserveViewport: cacheResult === true,
      });
      if (
        freshResult === true &&
        view.pendingTargetTs &&
        view.openingRefreshGeneration === openingGeneration
      ) {
        await restorePendingMessageTarget(view, openingGeneration);
      }
      if (
        freshResult === true &&
        view.pendingResume &&
        view.openingRefreshGeneration === openingGeneration
      ) {
        await restorePersistedViewResume(view, openingGeneration);
      }
      return freshResult;
    })
    .finally(() => {
      if (view.openingRefreshGeneration !== openingGeneration) return;
      view.openingRefreshPending = false;
      if (slackMessagesState.viewsById[view.id] === view) {
        if (view.pendingTargetTs && view.error) view.pendingTargetTs = null;
        // The timeline was already painted by loadView. Replacing it again here
        // races that function's animation-frame viewport restore and reloads
        // every lazy preview; only the controls depend on the opening flag.
        refreshWindowLoadControls(view);
      }
      slackReactionPicker.reanchor();
    });
  return { cacheReady, refreshComplete };
}

async function refreshRetainedViewForOpen(retained, openGeneration) {
  const view = retained?.view || retained;
  const hadLoaded = retained?.hadLoaded === true || view?.hasLoaded === true;
  // Do not supersede a write-reconciliation read: its caller needs that exact
  // request result to decide whether the write lock can be released. Once it
  // settles, refresh the retained timeline through the normal cache-first path.
  while (
    slackMessagesState.viewsById[view.id] === view &&
    view.loading &&
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) {
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    if (
      !slackMessagesState.open ||
      openGeneration !== slackMessagesOpenGeneration
    ) {
      return null;
    }
  }
  if (
    !slackMessagesState.open ||
    openGeneration !== slackMessagesOpenGeneration ||
    slackMessagesState.viewsById[view.id] !== view ||
    !hadLoaded
  ) {
    return null;
  }
  const retainedIdentity = browserCacheIdentityKey();
  const retainBrowserSnapshot = Boolean(
    retainedIdentity && view.browserCacheIdentityKey === retainedIdentity,
  );
  const load = loadViewCacheFirst(view, {
    discardBrowserSnapshot: !retainBrowserSnapshot,
  });
  await load.cacheReady;
  return load;
}

function clearRetainedViewBrowserSnapshot(view) {
  if (!view?.element) return false;
  const restoreTop = view.timelineEl?.scrollTop ?? null;
  view.messages = [];
  view.nextCursor = null;
  view.root = null;
  view.error = null;
  view.absenceMessage = null;
  view.hasLoaded = false;
  view.loadedPageCount = 0;
  view.browserCacheIdentityKey = null;
  renderWindow(view, { restoreTop });
  return true;
}

export function retainedViewsForOpen() {
  const seen = new Set();
  return [
    slackMessagesState.windows.activeId,
    slackMessagesState.windows.masterId,
    ...slackMessagesState.windows.orderedPeerIds,
  ]
    .filter((id) => id && !seen.has(id) && seen.add(id))
    .map((id) => slackMessagesState.viewsById[id])
    .filter((view) => view?.hasLoaded)
    .map((view) => ({ view, hadLoaded: true }));
}

export function prepareRetainedViewsForOpen(retainedViews) {
  const retainedIdentity = browserCacheIdentityKey();
  for (const retained of retainedViews) {
    const view = retained.view;
    if (!view?.hasLoaded) continue;
    if (!retainedIdentity || view.browserCacheIdentityKey !== retainedIdentity) {
      retained.clearedSnapshot = true;
      clearRetainedViewBrowserSnapshot(view);
    }
  }
}

export async function refreshRetainedViewsForOpen(retainedViews, openGeneration) {
  const queue = [...retainedViews];
  const workerCount = Math.min(SLACK_RETAINED_OPEN_REFRESH_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (queue.length) {
      const retained = queue.shift();
      if (!retained) return;
      const load = await refreshRetainedViewForOpen(retained, openGeneration);
      await load?.refreshComplete;
    }
  }));
}

export function loadOlderMessages(view) {
  if (
    !view.nextCursor ||
    view.loading ||
    view.loadingOlder ||
    view.openingRefreshPending ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) {
    return;
  }
  loadView(view, { cursor: view.nextCursor, older: true });
}

const mutationConversationRefreshTails = new Map();

async function refreshConversationListAfterMutation() {
  const identityGeneration = slackMessagesState.identityGeneration;
  const refresh = async () => {
    if (identityGeneration !== slackMessagesState.identityGeneration) return false;
    // A write can reorder Slack's users.conversations cursor pages. Expire any
    // in-flight page and its continuation before starting from page one.
    slackMessagesState.conversationRequestGeneration += 1;
    slackMessagesState.conversationsLoading = false;
    slackMessagesState.nextConversationCursor = null;
    const loaded = await loadConversations({ fresh: true, reset: true });
    return identityGeneration === slackMessagesState.identityGeneration && loaded;
  };
  const tail = mutationConversationRefreshTails.get(identityGeneration) || Promise.resolve();
  const result = tail.then(refresh, refresh);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  mutationConversationRefreshTails.set(identityGeneration, settled);
  settled.finally(() => {
    if (mutationConversationRefreshTails.get(identityGeneration) === settled) {
      mutationConversationRefreshTails.delete(identityGeneration);
    }
  });
  return result;
}

async function refreshLoadedView(
  view,
  {
    ensureMessageTs = null,
    ensureFileId = null,
    minimumPageCount = null,
    mustFindMessage = false,
    mustFindFile = false,
    extraTargetPages = 3,
    scrollToBottom = false,
    liveEdgeRefresh = false,
  } = {},
) {
  view.refreshingLoadedDepth = Math.max(0, view.refreshingLoadedDepth || 0) + 1;
  const priorPageCount = Math.max(1, minimumPageCount || view.loadedPageCount || 1);
  // Replaying history after a reaction briefly removes older rows. Keep the
  // original visible row as the anchor when it returns, rather than adopting
  // the temporary page-one viewport. Reader input clears this intent.
  const depthAnchor = priorPageCount > 1 && !scrollToBottom && !liveEdgeRefresh
    ? captureOlderMessageAnchor(view.timelineEl)
    : null;
  view.pendingLoadedDepthAnchor = depthAnchor;
  try {
    if (!(await loadView(view, {
      fresh: true,
      scrollToBottom,
      liveEdgeRefresh,
    }))) return false;

    // A fresh page-one read must not silently discard history the user already
    // paged into view. Replay the same depth using Slack's new cursor chain. A
    // reaction target can move one or more pages after concurrent posts, so keep
    // following a small bounded margin until that previously-visible message is
    // authoritatively present again. A newly shared file can likewise be pushed
    // beyond page one, and its id is the only authoritative target returned by
    // Slack's external-upload completion flow.
    const hasRequiredFile = () =>
      !mustFindFile ||
      view.messages.some((message) =>
        message.files?.some((file) => file.id === ensureFileId),
      );
    const maxPages =
      priorPageCount + (mustFindMessage || mustFindFile ? extraTargetPages : 0);
    while (
      view.nextCursor &&
      view.loadedPageCount < maxPages &&
      (view.loadedPageCount < priorPageCount ||
        (mustFindMessage && !view.messages.some((message) => message.ts === ensureMessageTs)) ||
        !hasRequiredFile())
    ) {
      const cursor = view.nextCursor;
      if (!(await loadView(view, { cursor, fresh: true, older: true }))) return false;
    }
    return (
      (
        !mustFindMessage ||
        view.messages.some((message) => message.ts === ensureMessageTs) ||
        !view.nextCursor
      ) &&
      hasRequiredFile()
    );
  } finally {
    if (view.pendingLoadedDepthAnchor === depthAnchor) view.pendingLoadedDepthAnchor = null;
    view.refreshingLoadedDepth = Math.max(0, (view.refreshingLoadedDepth || 1) - 1);
    slackReactionPicker.reanchor();
  }
}

async function refreshAffectedViews(
  conversationId,
  {
    scrollToBottomId = null,
    ensureMessageTs = null,
    ensureFileId = null,
    refreshPlan = null,
  } = {},
) {
  const views = Object.values(slackMessagesState.viewsById).filter(
    (view) => view.ref.conversationId === conversationId,
  );
  const [results, conversationsRefreshed] = await Promise.all([
    Promise.all(
      views.map((view) =>
        refreshLoadedView(view, {
          ensureMessageTs,
          ensureFileId,
          minimumPageCount: refreshPlan?.get(view.id)?.pageCount,
          mustFindMessage:
            refreshPlan?.get(view.id)?.mustFindMessage ||
            (!!ensureMessageTs &&
              view.messages.some((message) => message.ts === ensureMessageTs)),
          mustFindFile: refreshPlan?.get(view.id)?.mustFindFile === true,
          extraTargetPages: refreshPlan?.get(view.id)?.extraTargetPages || 3,
          scrollToBottom: view.id === scrollToBottomId,
        }),
      ),
    ),
    refreshConversationListAfterMutation(),
  ]);
  // A thread file-share is often already visible in the sending view while a
  // sibling history read or the conversation-list refresh is still catching
  // up. Do not keep the write lock (and the Retry refresh banner) in that
  // case — the user can see the file and would otherwise click refresh for
  // nothing. Text-only writes still require every affected view plus the list.
  const fileRequiredIds = views
    .filter((candidate) => refreshPlan?.get(candidate.id)?.mustFindFile === true)
    .map((candidate) => candidate.id);
  if (fileRequiredIds.length > 0) {
    return views.every((candidate, index) =>
      fileRequiredIds.includes(candidate.id) ? results[index] === true : true,
    );
  }
  return results.length > 0 && results.every(Boolean) && conversationsRefreshed;
}

function createConversationRefreshPlan(
  conversationId,
  { ensureMessageTs = null, ensureFileId = null, requiredViewId = null } = {},
) {
  return new Map(
    Object.values(slackMessagesState.viewsById)
      .filter((candidate) => candidate.ref.conversationId === conversationId)
      .map((candidate) => [
        candidate.id,
        {
          pageCount: Math.max(1, candidate.loadedPageCount || 1),
          mustFindMessage:
            Boolean(ensureMessageTs) &&
            (candidate.id === requiredViewId ||
              candidate.messages.some((message) => message.ts === ensureMessageTs)),
          mustFindFile:
            candidate.id === requiredViewId && Boolean(ensureFileId),
          extraTargetPages: 3,
        },
      ]),
  );
}

function expandRefreshPlan(plan) {
  for (const [viewId, entry] of plan) {
    if (!entry.mustFindMessage && !entry.mustFindFile) continue;
    plan.set(viewId, { ...entry, extraTargetPages: entry.extraTargetPages + 3 });
  }
}

async function finishWriteReconciliation(
  view,
  {
    verifiedKind,
    verifiedMessage,
    failedMessage,
    scrollToBottom = false,
    ensureMessageTs = null,
    ensureFileId = null,
    refreshPlan = null,
    unlock,
  },
) {
  if (!slackMessagesState.viewsById[view.id]) return false;
  const stableRefreshPlan = refreshPlan || createConversationRefreshPlan(
    view.ref.conversationId,
    {
      ensureMessageTs,
      ensureFileId,
      requiredViewId: ensureMessageTs || ensureFileId ? view.id : null,
    },
  );
  if (ensureMessageTs && !stableRefreshPlan.get(view.id)?.mustFindMessage) {
    const current = stableRefreshPlan.get(view.id) || {
      pageCount: 1,
      extraTargetPages: 3,
    };
    stableRefreshPlan.set(view.id, { ...current, mustFindMessage: true });
  }
  if (ensureFileId && !stableRefreshPlan.get(view.id)?.mustFindFile) {
    const current = stableRefreshPlan.get(view.id) || {
      pageCount: 1,
      extraTargetPages: 3,
    };
    stableRefreshPlan.set(view.id, { ...current, mustFindFile: true });
  }
  const runRefresh = () =>
    refreshAffectedViews(view.ref.conversationId, {
      scrollToBottomId: scrollToBottom ? view.id : null,
      ensureMessageTs,
      ensureFileId,
      refreshPlan: stableRefreshPlan,
    });
  let verified = await runRefresh();
  // A transient read failure right after a write (typically a 429 on the
  // post-send history read, which competes for the rate budget the send just
  // used) should self-heal rather than immediately dumping the user on the
  // manual "Retry refresh" banner. Retry the reconciliation with a short bounded
  // backoff for every write, not only file shares (whose id can also surface a
  // moment late). expandRefreshPlan is a no-op when there is nothing to find.
  if (!verified) {
    for (const delay of SLACK_FILE_VERIFY_RETRY_DELAYS_MS) {
      if (slackMessagesState.viewsById[view.id] !== view) return false;
      await new Promise((resolve) => window.setTimeout(resolve, delay));
      if (slackMessagesState.viewsById[view.id] !== view) return false;
      expandRefreshPlan(stableRefreshPlan);
      verified = await runRefresh();
      if (verified) break;
    }
  }
  if (slackMessagesState.viewsById[view.id] !== view) return false;
  if (verified) {
    unlock();
    messagesCtl.setConversationWritePending(view.ref.conversationId, false);
    messagesCtl.setMutation(view, verifiedKind, verifiedMessage, {
      clearAfter: verifiedKind === "success" ? 3200 : 0,
    });
    renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
    return true;
  }

  // A write Slack ACCEPTED (verifiedKind "success") must never keep the composer
  // locked just because the follow-up READ failed — the message/reaction is
  // already in Slack, and failedMessage says so. Release the lock and show a
  // dismissible warning (the open view may be briefly stale until the manual
  // refresh or the next poll catches up). Unknown-outcome writes stay locked (a
  // second send could duplicate), and file shares whose id is not yet visible
  // stay locked (ensureFileId) exactly as before.
  const deliveredWrite = verifiedKind === "success" && !ensureFileId;
  if (deliveredWrite) {
    unlock();
    messagesCtl.setConversationWritePending(view.ref.conversationId, false);
  }
  messagesCtl.setMutation(
    view,
    deliveredWrite ? "unknown" : verifiedKind === "unknown" ? "unknown" : "failed",
    failedMessage,
    {
      actionLabel: "Retry refresh",
      dismissible: deliveredWrite,
      onAction: () => {
        expandRefreshPlan(stableRefreshPlan);
        messagesCtl.setMutation(view, "pending", "Refreshing Slack…");
        finishWriteReconciliation(view, {
          verifiedKind,
          verifiedMessage,
          failedMessage,
          scrollToBottom,
          ensureMessageTs,
          ensureFileId,
          refreshPlan: stableRefreshPlan,
          unlock,
        });
      },
    },
  );
  renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
  return false;
}

export async function submitPost(view) {
  if (
    view.posting ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId) ||
    slackMessagesState.mode !== "insert" ||
    slackMessagesState.windows.activeId !== view.id
  ) {
    return;
  }
  const draftText = view.draft;
  const pendingFile = view.pendingFile;
  if (!draftText.trim() && !pendingFile) return;
  if (
    pendingFile &&
    slackMessagesState.status?.capabilities?.fileUploads === false
  ) {
    const message =
      "File uploads require files:write — reinstall the Slack app, then reconnect.";
    messagesCtl.setMutation(view, "failed", message);
    return;
  }
  const text = draftText.trim()
    ? serializeSlackMentionBindings(draftText, view.mentionBindings)
    : "";
  const identityGeneration = slackMessagesState.identityGeneration;
  const refreshPlan = createConversationRefreshPlan(view.ref.conversationId);
  view.posting = true;
  messagesCtl.setConversationWritePending(view.ref.conversationId, true);
  messagesCtl.setMutation(
    view,
    "pending",
    pendingFile ? `Uploading ${pendingFileName(pendingFile)}…` : "Sending message…",
  );
  renderComposer(view);
  try {
    let uploadedFileId = null;
    if (pendingFile) {
      const result = await api.uploadFile(view.ref, {
        file: pendingFile,
        text,
        commandId: randomId("upload"),
      });
      uploadedFileId = result?.files?.find((file) => file?.id)?.id || null;
    } else {
      await api.postMessage(view.ref, {
        text,
        commandId: randomId("post"),
      });
    }
    if (!writeContextIsCurrent(view, identityGeneration)) return;
    view.draft = "";
    view.mentionBindings = [];
    view.composerEditUndo = [];
    view.composerEditRedo = [];
    forgetStoredDraft(view.ref);
    if (pendingFile && view.pendingFile === pendingFile) {
      clearPendingFile(view, { render: false });
    }
    closeMentionCompletion(view);
    view.composerEl.value = "";
    renderComposer(view);
    messagesCtl.setMutation(
      view,
      "pending",
      pendingFile
        ? "File shared. Confirming it in this Slack view…"
        : "Message sent. Refreshing affected Slack views…",
    );
    await finishWriteReconciliation(view, {
      verifiedKind: "success",
      verifiedMessage: `${pendingFile ? "File shared" : "Message sent"}. Affected views were refreshed from Slack.`,
      failedMessage: pendingFile
        ? "File was shared, but this app could not finish verifying it yet. Retry refresh before sending again."
        : "Message sent. Slack could not be fully refreshed yet — this view may be briefly out of date.",
      scrollToBottom: true,
      ensureFileId: uploadedFileId,
      refreshPlan,
      unlock: () => {
        view.posting = false;
      },
    });
  } catch (error) {
    if (!writeContextIsCurrent(view, identityGeneration)) return;
    if (errorNeedsIdentityReset(error)) {
      recoverSlackIdentity(error);
      return;
    }
    if (mutationOutcomeUnknown(error)) {
      messagesCtl.setMutation(
        view,
        "pending",
        `${pendingFile ? "File send" : "Send"} outcome unknown. Refreshing affected Slack views before another write…`,
      );
      await finishWriteReconciliation(view, {
        verifiedKind: "unknown",
        verifiedMessage:
          `${pendingFile ? "File send" : "Send"} outcome unknown. Affected views were refreshed; review Slack before deliberately sending again.`,
        failedMessage:
          `${pendingFile ? "File send" : "Send"} outcome unknown and Slack could not be refreshed. Retry refresh before sending again.`,
        refreshPlan,
        unlock: () => {
          view.posting = false;
        },
      });
    } else {
      view.posting = false;
      messagesCtl.setConversationWritePending(view.ref.conversationId, false);
      messagesCtl.setMutation(
        view,
        "failed",
        publicErrorMessage(error, pendingFile ? "File could not be sent." : "Message could not be sent."),
      );
      renderComposer(view);
    }
  }
}

export async function submitMessageEdit(view) {
  const edit = view.messageEdit;
  if (
    !edit || edit.pending || !edit.text.trim() || edit.text === edit.message.text ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) return;
  const identityGeneration = slackMessagesState.identityGeneration;
  const refreshPlan = createConversationRefreshPlan(view.ref.conversationId, {
    ensureMessageTs: edit.message.ts,
    requiredViewId: view.id,
  });
  edit.pending = true;
  edit.error = null;
  messagesCtl.setConversationWritePending(view.ref.conversationId, true);
  messagesCtl.setMutation(view, "pending", "Saving message…");
  try {
    await api.updateMessage(view.ref, {
      ts: edit.message.ts,
      text: edit.text,
      commandId: randomId("edit"),
    });
    if (!writeContextIsCurrent(view, identityGeneration)) return;
    if (edit.form.contains(document.activeElement)) view.element.focus({ preventScroll: true });
    view.messageEdit = null;
    messagesCtl.setMutation(view, "pending", "Message saved. Refreshing Slack…");
    await finishWriteReconciliation(view, {
      verifiedKind: "success",
      verifiedMessage: "Message saved.",
      failedMessage: "Message saved. Slack could not be fully refreshed yet — this view may be briefly out of date.",
      ensureMessageTs: edit.message.ts,
      refreshPlan,
      unlock: () => {},
    });
  } catch (error) {
    if (!writeContextIsCurrent(view, identityGeneration)) return;
    if (errorNeedsIdentityReset(error)) {
      recoverSlackIdentity(error);
      return;
    }
    if (mutationOutcomeUnknown(error)) {
      edit.error = "Slack could not confirm the save. Your draft is kept; check the message before saving again.";
      messagesCtl.setMutation(view, "pending", "Save outcome unknown. Refreshing Slack…");
      await finishWriteReconciliation(view, {
        verifiedKind: "unknown",
        verifiedMessage: "Save outcome unknown. Cancel editing to review the refreshed message before trying again.",
        failedMessage: "Save outcome unknown and Slack could not be refreshed. Retry refresh before saving again.",
        ensureMessageTs: edit.message.ts,
        refreshPlan,
        unlock: () => { edit.pending = false; },
      });
    } else {
      edit.pending = false;
      edit.error = error?.code === "edit_window_closed"
        ? "This message can no longer be edited under your workspace’s settings."
        : error?.code === "cant_update_message"
          ? "Slack does not allow you to edit this message."
          : publicErrorMessage(error, "Message could not be saved.");
      messagesCtl.setConversationWritePending(view.ref.conversationId, false);
      messagesCtl.setMutation(view, "failed", edit.error);
    }
  }
}

export async function changeReaction(view, message, name, action) {
  const key = `${message.ts}:${name}`;
  if (
    view.pendingReactions.has(key) ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) {
    return;
  }
  const identityGeneration = slackMessagesState.identityGeneration;
  const refreshPlan = createConversationRefreshPlan(view.ref.conversationId, {
    ensureMessageTs: message.ts,
    requiredViewId: view.id,
  });
  view.pendingReactions.add(key);
  messagesCtl.setConversationWritePending(view.ref.conversationId, true);
  messagesCtl.setMutation(view, "pending", `${action === "remove" ? "Removing" : "Adding"} :${name}:…`);
  renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
  try {
    await api.changeReaction({
      conversationId: view.ref.conversationId,
      ts: message.ts,
      name,
      action,
      commandId: randomId("reaction"),
    });
    if (!writeContextIsCurrent(view, identityGeneration)) return;
    messagesCtl.setMutation(view, "pending", "Reaction updated. Refreshing affected Slack views…");
    await finishWriteReconciliation(view, {
      verifiedKind: "success",
      verifiedMessage: "Reaction updated. Affected views were refreshed from Slack.",
      failedMessage: "Reaction changed. Slack could not be fully refreshed yet — this view may be briefly out of date.",
      ensureMessageTs: message.ts,
      refreshPlan,
      unlock: () => {
        view.pendingReactions.delete(key);
      },
    });
  } catch (error) {
    if (!writeContextIsCurrent(view, identityGeneration)) return;
    if (errorNeedsIdentityReset(error)) {
      recoverSlackIdentity(error);
      return;
    }
    if (mutationOutcomeUnknown(error)) {
      messagesCtl.setMutation(
        view,
        "pending",
        "Reaction outcome unknown. Refreshing affected Slack views before another write…",
      );
      await finishWriteReconciliation(view, {
        verifiedKind: "unknown",
        verifiedMessage:
          "Reaction outcome unknown. Affected views were refreshed; review Slack before trying again.",
        failedMessage:
          "Reaction outcome unknown and Slack could not be refreshed. Retry refresh before reacting again.",
        ensureMessageTs: message.ts,
        refreshPlan,
        unlock: () => {
          view.pendingReactions.delete(key);
        },
      });
    } else {
      view.pendingReactions.delete(key);
      messagesCtl.setConversationWritePending(view.ref.conversationId, false);
      messagesCtl.setMutation(view, "failed", publicErrorMessage(error, "Reaction could not be changed."));
      renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
    }
  }
}

export function resetSlackTimelineRuntime() {
  mutationConversationRefreshTails.clear();
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ changeReaction, loadView, loadViewCacheFirst, refreshLoadedView, rememberThread, rememberThreadSummary, submitPost });
