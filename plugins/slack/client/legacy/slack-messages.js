// slack-messages.js — the custom Slack message workspace. This is deliberately
// separate from the legacy notification widget and from the terminal/file
// window manager: it shares their visual grammar, but owns its own lazy data,
// focus groups, window stack, and Normal/Insert keyboard router.

import { normalizeSlackDirectory } from "/js/slack-message-text.js";
import { findSlackViewIdByRef, invalidateSlackViewRequests, leaveSlackInsertMode } from "./slack-messages-model.js";
import { closeSlackLevelMenu, slackLevelMenuContains } from "./slack-level-menu.js";
import { viewEl, navigationEl, peersEl, toggleEl, pageTitleEl, tabsEl, conversationsRefreshEl, wakeDialogEl, imageLightboxEl } from "./slack-messages-dom.js";
import { slackMessagesOpenGeneration, slackMessagesOpeningMetadataReady, validPersistedRef, slackMessagesState, flushSlackMessagesPreferences, slackTimelineRef, bumpSlackMessagesOpenGeneration, setSlackMessagesOpeningMetadataReady } from "./slack-messages-state.js";
import { errorNeedsIdentityReset, slackReactionPicker } from "./slack-messages-runtime.js";
import { hideSlackReactionTooltip } from "./slack-reaction-tooltip.js";
import { queueVisibleSlackRead, rememberPendingSlackRead, resetSlackReadSync, scheduleAllVisibleSlackReads, scheduleSlackReadFlush } from "./slack-read-sync.js";
import { adoptChannelLevelRoster, loadChannelLevels, resetChannelLevels, subscribeChannelLevels } from "./slack-channel-levels.js";
import { closeWakeDialog, initSlackWakeDialog, loadWakes, resetSlackWakeRuntime } from "./slack-messages-wake.js";
import { initSlackThreadFollow, loadThreadSubscriptions } from "./slack-thread-follow.js";
import { loadDirectory, resetSlackDirectory } from "./slack-directory.js";
import { clearPendingFile, closeSlackImagePreview, initSlackAttachments, resetSlackAttachments } from "./slack-message-attachments.js";
import { closeMentionCompletion } from "./slack-composer.js";
import { collectionRefs, normalizeNavigationSelections, renderNavigation, selectedRefForBox } from "./slack-messages-nav.js";
import { closeSearch, initSlackMessagesSearch, resetSlackMessagesSearch } from "./slack-messages-search.js";
import { openDestinationAsMaster, openDestinationAsPeer, renderWindowLayout } from "./slack-messages-window.js";
import { SLACK_OPEN_REFRESH_STALE_MS, initSlackMessagesActivity, resetSlackActivityRefresh, slackMetadataNeedsRefresh } from "./slack-messages-activity.js";
import { captureFilesCapabilityFocus, loadConversations, loadRecentThreads, loadStatus, recoverSlackIdentity, resetSlackMetadataLoadTimes, resetSlackMetadataLoaders, setSlackMessagesVerifying } from "./slack-messages-metadata.js";
import { clearSlackViewStaleRetry, prepareRetainedViewsForOpen, refreshRetainedViewsForOpen, resetSlackTimelineRuntime, retainedViewsForOpen } from "./slack-messages-timeline.js";
import { clearLocalMotionPrefix, restoreWindowMessageCursor } from "./slack-messages-keys.js";
// Only the controller calls into the renderer (slack-messages-controller.js),
// so the entry loads it: it registers its calls at the end of its module.
import "./slack-message-render.js";
import { provideSlackMessagesCalls } from "./slack-messages-controller.js";

// The keyboard router lives in slack-messages-keys.js; re-export its entry point
// so keyboard.js keeps importing it from this facade.
export { handleSlackMessagesKeydown } from "./slack-messages-keys.js";

let slackMessageOpenGeneration = 0;
let pendingSlackMessageOpen = null;

// Tear down all per-identity runtime state before a viewer/identity change. Now
// that the surface is split across modules, every module that owns a
// module-level `let` (an in-flight promise, a timer, an accumulator) MUST expose
// a `reset*()` and register it in the reset*() list at the end of this function
// — otherwise stale state leaks across an identity switch.
function clearSlackIdentityRuntime() {
  hideSlackReactionTooltip();
  slackReactionPicker.close();
  closeSlackImagePreview({ restoreFocus: false });
  closeWakeDialog({ restoreFocus: false });
  clearLocalMotionPrefix();
  slackMessagesState.identityGeneration += 1;
  slackMessagesState.wakeRequestGeneration += 1;
  setSlackMessagesOpeningMetadataReady(Promise.resolve());
  resetSlackDirectory(slackMessagesState.identityKey);
  resetSlackAttachments();
  resetSlackTimelineRuntime();
  slackMessagesState.conversationRequestGeneration += 1;
  slackMessagesState.conversationsLoading = false;
  invalidateSlackViewRequests(slackMessagesState);
  for (const view of Object.values(slackMessagesState.viewsById)) {
    window.clearTimeout(view.mutationTimer);
    window.clearTimeout(view.resumeSaveTimer);
    window.clearTimeout(view.readVisibilityTimer);
    window.clearTimeout(view.readAckTimer);
    window.clearTimeout(view.staleRetryTimer);
    view.pendingReadTs = null;
    view.pendingReadIdentityKey = null;
    view.deferredReadTs = null;
    view.deferredReadIdentityKey = null;
    view.readAckDetached = true;
    view.mentionBindings = [];
    clearPendingFile(view, { render: false });
    closeMentionCompletion(view);
    view.element?.remove();
  }
  slackMessagesState.viewsById = {};
  slackMessagesState.windows.masterId = null;
  slackMessagesState.windows.orderedPeerIds = [];
  slackMessagesState.windows.activeId = null;
  slackMessagesState.windows.lastFocusedId = null;
  slackMessagesState.mode = "normal";
  slackMessagesState.focusGroup = "navigation";
  slackMessagesState.conversations = [];
  slackMessagesState.conversationMetadataById.clear();
  slackMessagesState.wakes = [];
  slackMessagesState.wakesEnabled = null;
  slackMessagesState.wakesLoading = false;
  slackMessagesState.wakesError = null;
  slackMessagesState.pendingWakeRefs.clear();
  slackMessagesState.conversationActivityById.clear();
  slackMessagesState.conversationsError = null;
  slackMessagesState.recentThreadsLoading = false;
  slackMessagesState.recentThreadsError = null;
  slackMessagesState.directory = normalizeSlackDirectory();
  slackMessagesState.directoryLoading = false;
  slackMessagesState.directoryError = null;
  slackMessagesState.nextConversationCursor = null;
  slackMessagesState.discoveredThreads.clear();
  slackMessagesState.pendingConversationWrites.clear();
  resetSlackReadSync();
  slackMessagesState.searchResults = [];
  slackMessagesState.status = null;
  resetSlackActivityRefresh();
  resetSlackMetadataLoaders();
  resetSlackWakeRuntime();
  resetSlackMetadataLoadTimes();
  resetSlackMessagesSearch();
  resetChannelLevels();
}

async function initializeSlackMessages() {
  if (slackMessagesState.initializing) return slackMessagesState.initializing;
  slackMessagesState.initializing = (async () => {
    try {
      const reuseCachedRuntime =
        slackMessagesState.initialized && Boolean(slackMessagesState.identityKey);
      const status = await loadStatus();
      let initial = null;
      if (status.configured && !reuseCachedRuntime) {
        // Directory and thread metadata enrich the surrounding navigation but
        // do not need to delay a remembered/pinned timeline. A first-time user
        // with no destination reference waits only for the conversation list
        // needed to choose one.
        const conversationsReady = loadConversations({ reset: true });
        setSlackMessagesOpeningMetadataReady(Promise.all([
          conversationsReady,
          loadDirectory(),
          loadRecentThreads(),
          loadWakes(),
          loadChannelLevels(),
          loadThreadSubscriptions(),
        ]));
        initial = openInitialDestination();
        if (!initial) {
          await conversationsReady;
          initial = openInitialDestination();
        }
      }
      slackMessagesState.initialized = true;
      normalizeNavigationSelections();
      renderNavigation();
      initial ||= openInitialDestination();
      renderWindowLayout();
      // A cache-only read stays behind the identity gate but no network refresh
      // does. On a miss, its chained fresh read continues behind the normal
      // loading state after this promise resolves.
      if (initial?.cacheReady) await initial.cacheReady;
    } catch (error) {
      if (errorNeedsIdentityReset(error)) {
        await recoverSlackIdentity(error);
        slackMessagesState.initialized = true;
        return;
      }
      // Opening is an identity boundary. If status cannot verify the current
      // connection, discard memory-only timelines/drafts instead of revealing
      // cached content from an identity that may no longer be connected.
      clearSlackIdentityRuntime();
      slackMessagesState.identityKey = null;
      slackMessagesState.statusError = error;
      slackMessagesState.initialized = true;
      renderNavigation();
      renderWindowLayout();
    }
  })().finally(() => {
    slackMessagesState.initializing = null;
  });
  return slackMessagesState.initializing;
}

async function refreshSlackMessagesAfterOpen(openGeneration) {
  if (
    !slackMessagesState.open ||
    openGeneration !== slackMessagesOpenGeneration ||
    slackMessagesState.status?.configured !== true ||
    slackMessagesState.identityChanging
  ) {
    return;
  }
  const identityGeneration = slackMessagesState.identityGeneration;
  // Cold metadata reads are allowed to finish behind the already-visible
  // cached timeline. Serialize the authoritative refresh after them so a slow
  // first read cannot overwrite its fresh replacement.
  await slackMessagesOpeningMetadataReady;
  if (
    !slackMessagesState.open ||
    openGeneration !== slackMessagesOpenGeneration ||
    identityGeneration !== slackMessagesState.identityGeneration
  ) {
    return;
  }
  const refreshes = [];
  if (slackMetadataNeedsRefresh(
    "directory",
    SLACK_OPEN_REFRESH_STALE_MS.directory,
    slackMessagesState.directoryError,
  )) {
    refreshes.push(loadDirectory({ fresh: true }));
  }
  if (slackMetadataNeedsRefresh(
    "recentThreads",
    SLACK_OPEN_REFRESH_STALE_MS.recentThreads,
    slackMessagesState.recentThreadsError,
  )) {
    refreshes.push(loadRecentThreads());
  }
  if (slackMetadataNeedsRefresh(
    "wakes",
    SLACK_OPEN_REFRESH_STALE_MS.wakes,
    slackMessagesState.wakesError,
  )) {
    refreshes.push(loadWakes());
  }
  // Write reconciliation already refreshes the conversation list and every
  // affected timeline. Keep unrelated metadata moving without racing that
  // serialized list refresh.
  if (
    slackMessagesState.pendingConversationWrites.size === 0 &&
    slackMetadataNeedsRefresh(
      "conversations",
      SLACK_OPEN_REFRESH_STALE_MS.conversations,
      slackMessagesState.conversationsError,
    )
  ) {
    refreshes.push(loadConversations({ fresh: true, reset: true }));
  }
  if (!refreshes.length) return;
  await Promise.all(refreshes);
  if (
    slackMessagesState.open &&
    identityGeneration === slackMessagesState.identityGeneration
  ) {
    openInitialDestination();
  }
}

function openInitialDestination() {
  if (slackMessagesState.windows.masterId || !slackMessagesState.status?.configured) return null;
  const requested = validPersistedRef(pendingSlackMessageOpen?.ref);
  // Closing the final window is a deliberate empty layout. Warm reopen and
  // background metadata refreshes must retain it instead of promoting the
  // remembered navigation row back into a master window. An explicit deep link
  // still wins, and opening any destination clears this marker in the model.
  if (!requested && slackMessagesState.windows.retainEmpty) return null;
  const initial =
    requested ||
    validPersistedRef(slackMessagesState.preferredInitialRef) ||
    selectedRefForBox(slackMessagesState.navigation.activeBox) ||
    slackMessagesState.pinnedRefs[0] ||
    collectionRefs("all")[0];
  if (!initial) return null;
  slackMessagesState.preferredInitialRef = null;
  return openDestinationAsMaster(initial, { claimFocus: false });
}

export function isSlackMessagesOpen() {
  return slackMessagesState.open;
}

// True when DOM focus is inside the Messages page or one of the portals it owns
// on <body> (reaction picker, level menu). Used to keep the post-open focus
// placement from stealing focus the user has since taken.
function slackMessagesOwnsFocus() {
  const active = document.activeElement;
  if (!active || active === document.body) return false;
  return (
    viewEl.contains(active) ||
    // The entry icon hands focus to the retained conversation on open. Other
    // header controls keep focus if the user reaches them during verification.
    (document.querySelector(".top-bar")?.contains(active) && active.id !== "slackServiceToggle") ||
    wakeDialogEl?.contains(active) === true ||
    imageLightboxEl?.contains(active) === true ||
    slackReactionPicker.contains(active) ||
    slackLevelMenuContains(active)
  );
}

function openSlackMessages() {
  if (slackMessagesState.open) return;
  const openGeneration = bumpSlackMessagesOpenGeneration();
  window.dispatchEvent(
    new CustomEvent("top-level-view:open", { detail: { view: "slack-messages" } }),
  );
  const retainedViews = retainedViewsForOpen();
  for (const view of Object.values(slackMessagesState.viewsById)) {
    view.readAckDetached = false;
    if (
      view.deferredReadTs &&
      view.deferredReadIdentityKey === slackMessagesState.identityKey
    ) {
      rememberPendingSlackRead(
        view,
        view.deferredReadTs,
        view.deferredReadIdentityKey,
      );
      view.deferredReadTs = null;
      view.deferredReadIdentityKey = null;
      view.readRetryAt = 0;
      view.readRetryCount = 0;
    }
    if (view.pendingReadTs) scheduleSlackReadFlush(view);
  }
  slackMessagesState.open = true;
  setSlackMessagesVerifying(true);
  viewEl.hidden = false;
  pageTitleEl.hidden = false;
  tabsEl.hidden = true;
  toggleEl.classList.add("active");
  toggleEl.setAttribute("aria-pressed", "true");
  toggleEl.setAttribute("aria-label", "Slack messages");
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  renderNavigation();
  renderWindowLayout();
  initializeSlackMessages().then(async () => {
    if (
      !slackMessagesState.open ||
      openGeneration !== slackMessagesOpenGeneration ||
      slackMessagesState.status?.configured !== true ||
      !slackMessagesState.identityKey
    ) {
      return;
    }
    // Browser memory can outlive the server's bounded stale window. Verify the
    // identity first, immediately discard any retained rows that were loaded
    // under a different browser-media partition, then refresh retained windows
    // in a bounded background queue so the page becomes usable promptly.
    prepareRetainedViewsForOpen(retainedViews);
    for (const { view } of retainedViews) {
      restoreWindowMessageCursor(view, null, { followBottom: true });
    }
    void refreshRetainedViewsForOpen(retainedViews, openGeneration);
  }).finally(() => {
    if (
      !slackMessagesState.open ||
      openGeneration !== slackMessagesOpenGeneration
    ) return;
    setSlackMessagesVerifying(false);
    scheduleAllVisibleSlackReads({ forceProjection: true });
    // Initial focus placement — unless the user (or code reacting to the user)
    // already put focus somewhere this page owns while the identity check was
    // in flight. That check hits /status, so the window is tens of ms to
    // seconds; yanking focus back to the window or the navigation after it is
    // the "I clicked + / into the composer right after opening and my keys went
    // to the window" bug the browser probe caught as an intermittent
    // `searchFocused:false` on the reaction picker (2026-09-17).
    if (!slackMessagesOwnsFocus()) {
      if (slackMessagesState.focusGroup === "windows") {
        slackMessagesState.viewsById[slackMessagesState.windows.activeId]?.element?.focus({
          preventScroll: true,
        });
      } else {
        navigationEl.focus({ preventScroll: true });
      }
    }
    window.requestAnimationFrame(() => {
      if (
        slackMessagesState.open &&
        openGeneration === slackMessagesOpenGeneration
      ) {
        refreshSlackMessagesAfterOpen(openGeneration);
      }
    });
  });
}

// Production navigation bridge for Slack notifications and other deep links.
// A timeline's identity excludes `ts`, so an already-open channel/thread is
// focused in place while the exact message becomes its pending target.
async function openSlackMessagesAt(ref, {
  notificationId = null,
  coverThroughTs = null,
} = {}) {
  const canonical = validPersistedRef(ref);
  if (!canonical) return null;

  const generation = ++slackMessageOpenGeneration;
  pendingSlackMessageOpen = { generation, ref: canonical };
  if (!slackMessagesState.open) openSlackMessages();

  const initialization = slackMessagesState.initializing ||
    (slackMessagesState.initialized && slackMessagesState.identityKey
      ? Promise.resolve()
      : initializeSlackMessages());
  await initialization;
  if (
    generation !== slackMessageOpenGeneration ||
    pendingSlackMessageOpen?.generation !== generation ||
    !slackMessagesState.open ||
    slackMessagesState.status?.configured !== true
  ) {
    if (pendingSlackMessageOpen?.generation === generation) {
      pendingSlackMessageOpen = null;
    }
    return null;
  }

  const timelineRef = slackTimelineRef(canonical);
  const existingId = findSlackViewIdByRef(slackMessagesState, timelineRef);
  const notificationAck = notificationId || coverThroughTs
    ? { notificationId, throughTs: coverThroughTs || canonical.ts || null }
    : null;
  const result = existingId
    ? openDestinationAsPeer(canonical, { notificationAck })
    : openDestinationAsMaster(canonical, { claimFocus: true, notificationAck });
  if (pendingSlackMessageOpen?.generation === generation) {
    pendingSlackMessageOpen = null;
  }
  return result;
}

export function closeSlackMessages({ restoreFocus = true } = {}) {
  if (!slackMessagesState.open) return;
  hideSlackReactionTooltip();
  slackReactionPicker.close();
  // A portal on <body> outlives this page's own DOM, so it has to be torn down
  // here too — otherwise it stays painted over the workspace shell and swallows
  // clicks meant for whatever is underneath.
  closeSlackLevelMenu({ restoreFocus: false });
  slackMessageOpenGeneration += 1;
  pendingSlackMessageOpen = null;
  flushSlackMessagesPreferences();
  for (const view of Object.values(slackMessagesState.viewsById)) {
    // Capture the current viewport before the page and its rows become hidden.
    queueVisibleSlackRead(view);
    window.clearTimeout(view.readVisibilityTimer);
    view.readAckDetached = true;
    if (view.pendingReadTs) scheduleSlackReadFlush(view);
    view.readAckAuthoritative = false;
    // Views are RETAINED across close/reopen, so drop the stale-retry timer and
    // reset its backoff here too — otherwise a reopen resumes the exponential
    // delay from the pre-close count instead of a fresh 5s.
    clearSlackViewStaleRetry(view);
  }
  bumpSlackMessagesOpenGeneration();
  // Drop any pending live-refresh: a timer armed before close would fire and
  // no-op at the !open guard WITHOUT draining, so clear it and the accumulated
  // hints here rather than letting stale targeting survive into the next open.
  resetSlackActivityRefresh();
  closeSlackImagePreview({ restoreFocus: false });
  closeWakeDialog({ restoreFocus: false });
  closeSearch({ restoreFocus: false });
  clearLocalMotionPrefix();
  leaveSlackInsertMode(slackMessagesState);
  slackMessagesState.open = false;
  setSlackMessagesVerifying(false);
  viewEl.hidden = true;
  pageTitleEl.hidden = true;
  tabsEl.hidden = false;
  toggleEl.classList.remove("active");
  toggleEl.setAttribute("aria-pressed", "false");
  toggleEl.setAttribute("aria-label", "Open Slack messages");
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  if (restoreFocus) document.querySelector("#keyboardSink")?.focus();
}

export function toggleSlackMessages() {
  if (slackMessagesState.open) closeSlackMessages();
  else openSlackMessages();
}

// Installed at module evaluation time so a cold-load #open= Slack route can be
// accepted before the slack plugin's client calls initSlackMessages(). preventDefault is the
// routing acknowledgement used by the notification widget/transport.
window.addEventListener("slack:notification-open", (event) => {
  const ref = validPersistedRef(event.detail?.ref);
  if (!ref) return;
  event.preventDefault();
  const notificationId = typeof event.detail?.notificationId === "string"
    ? event.detail.notificationId.trim()
    : null;
  const coverThroughTs = typeof event.detail?.coverThroughTs === "string"
    ? event.detail.coverThroughTs.trim()
    : null;
  void openSlackMessagesAt(ref, { notificationId, coverThroughTs });
});

export function initSlackMessages() {
  toggleEl.addEventListener("click", openSlackMessages);
  window.addEventListener("focus", () => {
    scheduleAllVisibleSlackReads({ forceProjection: true });
  });
  window.addEventListener("resize", () => scheduleAllVisibleSlackReads());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") {
      scheduleAllVisibleSlackReads({ forceProjection: true });
    }
  });
  peersEl.addEventListener("scroll", () => scheduleAllVisibleSlackReads(), { passive: true });
  conversationsRefreshEl.addEventListener("click", async () => {
    if (slackMessagesState.pendingConversationWrites.size > 0) return;
    // `inert` intentionally evacuates DOM focus while verification is visible.
    // Capture the active timeline control first so a capability-driven rerender can
    // restore it after the gate clears.
    const filesCapabilityFocus = captureFilesCapabilityFocus();
    setSlackMessagesVerifying(true);
    try {
      await loadStatus({ filesCapabilityFocus });
      await Promise.all([
        loadConversations({ fresh: true, reset: true }),
        loadDirectory({ fresh: true }),
        loadRecentThreads({ fresh: true }),
        loadWakes(),
      ]);
      openInitialDestination();
    } catch (error) {
      if (errorNeedsIdentityReset(error)) await recoverSlackIdentity(error);
      else {
        slackMessagesState.statusError = error;
        renderNavigation();
      }
    } finally {
      if (slackMessagesState.open) setSlackMessagesVerifying(false);
    }
  });
  initSlackMessagesSearch();
  initSlackWakeDialog();
  initSlackAttachments();
  window.addEventListener("top-level-view:open", (event) => {
    if (event.detail?.view !== "slack-messages") {
      closeSlackMessages({ restoreFocus: false });
    }
  });
  window.addEventListener("slack:identity-changed", async () => {
    if (!slackMessagesState.open) {
      clearSlackIdentityRuntime();
      slackMessagesState.identityKey = null;
      return;
    }
    setSlackMessagesVerifying(true);
    try {
      await recoverSlackIdentity({ message: "Slack connection changed. Reloading messages." });
    } finally {
      if (slackMessagesState.open) setSlackMessagesVerifying(false);
    }
  });
  initSlackMessagesActivity();
  // The per-channel level projection is shared with the top-bar widget (no event
  // bus). Repaint the nav whenever it changes — except on "committed", which only
  // triggers the widget's discovery refresh (the nav already repainted on "local").
  subscribeChannelLevels(({ source }) => {
    if (source === "committed" || !slackMessagesState.open) return;
    normalizeNavigationSelections();
    renderNavigation();
  });
  initSlackThreadFollow();
  window.addEventListener("pagehide", flushSlackMessagesPreferences);

  // Read-only debug/test surface. It exposes references and state transitions,
  // never OAuth credentials (which the browser does not receive).
  window.__slackMessages = {
    state: slackMessagesState,
    open: openSlackMessages,
    openAt: openSlackMessagesAt,
    close: closeSlackMessages,
    openMaster: (ref) => openDestinationAsMaster(ref, { claimFocus: true }),
    insertPeer: openDestinationAsPeer,
    refresh: () => loadConversations({ fresh: true, reset: true }),
    refreshDirectory: () => loadDirectory({ fresh: true }),
    refreshRecentThreads: () => loadRecentThreads({ fresh: true }),
    channelLevels: { reload: loadChannelLevels, adoptRoster: adoptChannelLevelRoster },
    rerender: () => {
      renderNavigation();
      renderWindowLayout();
    },
  };
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ clearSlackIdentityRuntime, closeSlackMessages, openInitialDestination });
