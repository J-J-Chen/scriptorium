// slack-messages-keys.js — the Messages keyboard router + its motion/selection
// helpers: handleSlackMessagesKeydown (the normal-mode key dispatcher),
// switchMessageWindow, message selection (selectWindowMessage/
// applyPendingMessageTarget/selectedMessageInView), thread-open + wake
// targeting, scroll/focus boundary movement, and the local motion-prefix (g…)
// timer. The facade re-exports handleSlackMessagesKeydown for keyboard.js and
// imports clearLocalMotionPrefix for its close/identity-reset paths.

import { normalizedKey } from "/js/core/util.js";
import { canonicalSlackRef, leaveSlackInsertMode, slackWindowIds } from "./slack-messages-model.js";
import { slackLevelMenuContains } from "./slack-level-menu.js";
import { imageLightboxEl, lightboxCloseEl, searchOverlayEl, wakeDialogEl } from "./slack-messages-dom.js";
import { RESUME_BOTTOM_THRESHOLD_PX, slackMessagesState, slackTimelineRef } from "./slack-messages-state.js";
import { isWake, messageForRef, messageSlackRef, wakeForRef } from "./slack-messages-refs.js";
import { announce, slackReactionPicker } from "./slack-messages-runtime.js";
import { scheduleVisibleSlackRead } from "./slack-read-sync.js";
import { closeWakeDialog, removeWake, showWakeDialog } from "./slack-messages-wake.js";
import { followableThreadRef, isFollowed, setFollowed } from "./slack-thread-follow.js";
import { closeSlackImagePreview } from "./slack-message-attachments.js";
import { moveNavigationBox, moveNavigationRow, moveNavigationToBoundary, selectedRefForBox, setPinned } from "./slack-messages-nav.js";
import { showSearch } from "./slack-messages-search.js";
import { cancelPendingLiveEdgeScroll, cancelPendingMessageTarget, cancelPendingViewResume, closeMessageWindow, focusAdjacentSlackComposerControl, focusAdjacentSlackTimelineControl, focusFirstSlackFileControl, focusFirstSlackTimelineControl, focusSelectedSlackReaction, focusWindow, isSlackWindowContainerTarget, openDestinationAsMaster, openDestinationAsPeer, renderWindowFocus, restoreScrollTop, restoreSlackMessageMotionFocus, switchFocusGroup } from "./slack-messages-window.js";
import { rememberThread, submitPost } from "./slack-messages-timeline.js";
import { messagesCtl, provideSlackMessagesCalls } from "./slack-messages-controller.js";

function switchMessageWindow(delta) {
  const ids = slackWindowIds(slackMessagesState);
  if (!ids.length) return;
  const current = Math.max(0, ids.indexOf(slackMessagesState.windows.activeId));
  const next = (current + delta + ids.length) % ids.length;
  focusWindow(ids[next]);
}

function markWindowMessageSelected(view, target) {
  for (const selected of view.timelineEl.querySelectorAll(".slack-message-row.is-selected")) {
    selected.classList.remove("is-selected");
    selected.removeAttribute("aria-current");
  }
  view.selectedMessageId = target.dataset.messageId;
  target.classList.add("is-selected");
  target.setAttribute("aria-current", "true");
}

export function restoreWindowMessageCursor(view, timestamp = null, { followBottom = false } = {}) {
  if (!view?.timelineEl || view.pendingTargetTs || view.pendingResume) {
    return false;
  }
  const timeline = view.timelineEl;
  if (timeline.clientHeight <= 0) return false;
  const atBottom = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <=
    RESUME_BOTTOM_THRESHOLD_PX;
  if (view.selectedMessageId && !(followBottom && atBottom)) return false;
  const timelineRect = view.timelineEl.getBoundingClientRect();
  const visibleRows = [...view.timelineEl.querySelectorAll(".slack-message-row")]
    .filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > timelineRect.top && rect.top < timelineRect.bottom;
    });
  // A restored viewport is already positioned. Seed its cursor at the saved
  // message, or the newest visible message, without centering a different row.
  const target = visibleRows.find((row) => row.dataset.messageTs === timestamp) || visibleRows.at(-1);
  if (!target) return false;
  markWindowMessageSelected(view, target);
  return true;
}

export function selectWindowMessage(view, rows, targetIndex) {
  const target = rows[Math.max(0, Math.min(rows.length - 1, targetIndex))];
  if (!target) return false;
  cancelPendingLiveEdgeScroll(view);
  cancelPendingMessageTarget(view);
  view.pendingLoadedDepthAnchor = null;
  markWindowMessageSelected(view, target);
  cancelPendingViewResume(view);
  const timelineRect = view.timelineEl.getBoundingClientRect();
  const viewportCenter = timelineRect.top + timelineRect.height / 2;
  const targetRect = target.getBoundingClientRect();
  const centeredTop =
    view.timelineEl.scrollTop +
    targetRect.top + targetRect.height / 2 -
    viewportCenter;
  restoreScrollTop(view.timelineEl, Math.max(0, centeredTop));
  scheduleVisibleSlackRead(view);
  return true;
}

function applyPendingMessageTarget(view) {
  const targetTs = view?.pendingTargetTs;
  if (!targetTs || !view.timelineEl) return false;
  const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
  const index = rows.findIndex((row) => row.dataset.messageTs === targetTs);
  if (index < 0) return false;
  view.pendingTargetTs = null;
  view.pendingNotificationAck = null;
  return selectWindowMessage(view, rows, index);
}

function selectedMessageInView(view) {
  if (!view?.selectedMessageId) return null;
  return (view.messages || []).find(
    (message) => (message.id || `${message.channelId}:${message.ts}`) === view.selectedMessageId,
  ) || null;
}

function existingThreadRefForMessage(view, message) {
  if (!view?.ref?.conversationId || !message) return null;
  const threadTs =
    view.ref.threadTs ||
    message.threadTs ||
    (Number(message.replyCount) > 0 ? message.ts : null);
  if (!/^\d{1,13}\.\d{1,9}$/.test(threadTs || "")) return null;
  return {
    conversationId: view.ref.conversationId,
    threadTs,
  };
}

function openSelectedMessageThread(view, { asPeer = false } = {}) {
  const message = selectedMessageInView(view);
  const ref = existingThreadRefForMessage(view, message);
  if (!ref) return false;
  const root = view.messages.find((candidate) => candidate.ts === ref.threadTs);
  if (root) rememberThread(view.ref.conversationId, root);
  if (asPeer) openDestinationAsPeer(ref);
  else openDestinationAsMaster(ref, { claimFocus: true });
  return true;
}

function normalModeSlackActionTarget() {
  if (slackMessagesState.focusGroup === "navigation") {
    const ref = selectedRefForBox(slackMessagesState.navigation.activeBox);
    return ref ? { ref, message: messageForRef(ref) } : null;
  }
  const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
  if (!view) return null;
  const message = selectedMessageInView(view);
  if (message) return { ref: messageSlackRef(view, message), message };
  const ref = slackTimelineRef(view.ref);
  return ref?.threadTs ? { ref, message: view.root } : null;
}

function normalModeSlackWakeTargets() {
  const wakes = [];
  const target = normalModeSlackActionTarget();
  const exact = target?.ref ? wakeForRef(target.ref) : null;
  if (exact) wakes.push(exact);
  if (slackMessagesState.focusGroup !== "windows") return wakes;

  // An exact watched reply/message wins. Otherwise, being on any message inside
  // a watched thread still means being on that thread's Wake event. Return both
  // in precedence order: the exact watch may be a quiet/stale dropped task, in
  // which case the WAKE dispatcher rejects it and the active thread must still
  // get a chance to handle the key.
  const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
  if (!view) return wakes;
  const message = target?.message || selectedMessageInView(view);
  const threadRef = view.ref.threadTs
    ? slackTimelineRef(view.ref)
    : existingThreadRefForMessage(view, message);
  const thread = threadRef ? wakeForRef(threadRef) : null;
  if (thread && !wakes.some((wake) => wake.id === thread.id)) wakes.push(thread);
  return wakes;
}

function scrollWindowByMessage(view, delta) {
  const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
  if (!rows.length) return;
  cancelPendingViewResume(view);
  cancelPendingMessageTarget(view);
  const selected = rows.find((row) => row.dataset.messageId === view.selectedMessageId);
  const selectedRect = selected?.getBoundingClientRect();
  const timelineRect = view.timelineEl.getBoundingClientRect();
  // Wheel scrolling can leave the old cursor outside the viewport. Resume
  // keyboard movement where the reader is now, rather than jumping back to it.
  if (!selectedRect || selectedRect.bottom <= timelineRect.top || selectedRect.top >= timelineRect.bottom) {
    view.selectedMessageId = null;
  }
  restoreWindowMessageCursor(view);
  const currentIndex = rows.findIndex(
    (row) => row.dataset.messageId === view.selectedMessageId,
  );
  if (currentIndex < 0) return;
  selectWindowMessage(view, rows, currentIndex + delta);
}

function scrollWindowToBoundary(view, boundary) {
  const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
  if (!rows.length) return;
  selectWindowMessage(view, rows, boundary === "last" ? rows.length - 1 : 0);
}

function moveSlackFocusToBoundary(boundary, eventTarget = null) {
  if (slackMessagesState.focusGroup === "navigation") {
    moveNavigationToBoundary(boundary);
    return;
  }
  const activeView = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
  if (activeView) {
    restoreSlackMessageMotionFocus(activeView, eventTarget);
    scrollWindowToBoundary(activeView, boundary);
  }
}

export function clearLocalMotionPrefix() {
  slackMessagesState.motionPrefix = null;
  window.clearTimeout(slackMessagesState.motionPrefixTimer);
  slackMessagesState.motionPrefixTimer = null;
}

function startLocalMotionPrefix() {
  clearLocalMotionPrefix();
  slackMessagesState.motionPrefix = "g";
  slackMessagesState.motionPrefixTimer = window.setTimeout(clearLocalMotionPrefix, 1000);
}

export function handleSlackMessagesKeydown(
  event,
  handleWakeContextKey = null,
  focusNextHotEvent = null,
  focusPrevHotEvent = null,
  openOldestSlackNotification = null,
) {
  if (!slackMessagesState.open) return false;
  const key = normalizedKey(event);
  if (!wakeDialogEl.hidden) {
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeWakeDialog();
    }
    return true;
  }
  if (!imageLightboxEl.hidden) {
    if (key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSlackImagePreview();
    } else if (key === "Tab") {
      event.preventDefault();
      lightboxCloseEl.focus({ preventScroll: true });
    }
    return true;
  }
  if (!searchOverlayEl.hidden) return true;
  // The reaction picker is a transient portal, not a third focus group. Its
  // search, category, grid, and Escape handlers own the keyboard while focused.
  if (slackReactionPicker.contains(event.target)) return true;
  // Same for the notification-level menu.
  if (slackLevelMenuContains(event.target)) return true;
  if (slackMessagesState.mode === "insert") {
    clearLocalMotionPrefix();
    if (key === "Escape") {
      event.preventDefault();
      leaveSlackInsertMode(slackMessagesState);
      const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
      renderWindowFocus();
      view?.element?.focus({ preventScroll: true });
    } else if (key === "Tab") {
      event.preventDefault();
      const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
      if (
        focusAdjacentSlackComposerControl(
          view,
          event.target,
          event.shiftKey ? -1 : 1,
        )
      ) {
        return true;
      }
      switchFocusGroup();
    } else if (key === "Enter" && !event.altKey && !event.isComposing) {
      // Slack's own contract: Enter sends, Shift+Enter opens a line. The mention
      // popup and list-editing gestures are text-local and stop this event at the
      // textarea, so they still own Enter when one of them applies.
      const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
      // Command/Control + Enter stays a send — it is also the only send chord
      // while an attachment control holds focus, where bare Enter is that
      // button's native activation.
      const sends =
        event.metaKey || event.ctrlKey
          ? true
          : !event.shiftKey && event.target === view?.composerEl;
      if (sends) {
        event.preventDefault();
        if (view) submitPost(view);
      }
    }
    return true;
  }

  if (!event.metaKey && !event.ctrlKey && !event.altKey) {
    // Shift+Y is `y` walking the hot lane backwards (the previous loop); the same
    // hand-back-before-jump and keep-the-page-on-a-miss contract as `y` below.
    if (key === "y" && event.shiftKey) {
      event.preventDefault();
      clearLocalMotionPrefix();
      const jumped =
        typeof focusPrevHotEvent === "function" &&
        focusPrevHotEvent({ beforeJump: () => messagesCtl.closeSlackMessages() });
      if (!jumped) announce("No hot event to visit");
      return true;
    }
    // `u` opens the oldest unread Slack notification (formerly `,u`). The walk
    // retires that card immediately so a deleted/unroutable target cannot pin
    // the next press. This page IS the destination, so it stays open and the
    // route just moves it to that conversation — in place when the timeline is
    // already on screen.
    if (key === "u") {
      event.preventDefault();
      clearLocalMotionPrefix();
      const opened =
        typeof openOldestSlackNotification === "function" && openOldestSlackNotification();
      if (!opened) announce("No Slack notifications");
      return true;
    }
    // `y` jumps to the next hot event (formerly `,y`). This page is full-bleed, so
    // hand the screen back BEFORE the jump — a navigation behind the overlay looks
    // like nothing happened — but only once there is a loop to visit, so a miss
    // doesn't cost you your place here.
    if (key === "y") {
      event.preventDefault();
      clearLocalMotionPrefix();
      const jumped =
        typeof focusNextHotEvent === "function" &&
        focusNextHotEvent({ beforeJump: () => messagesCtl.closeSlackMessages() });
      if (!jumped) announce("No hot event to visit");
      return true;
    }
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && key === "Enter") {
    clearLocalMotionPrefix();
    const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
    if (
      slackMessagesState.focusGroup === "windows" &&
      isSlackWindowContainerTarget(view, event.target) &&
      focusFirstSlackTimelineControl(view)
    ) {
      event.preventDefault();
    }
    return true;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) {
    clearLocalMotionPrefix();
    return true;
  }

  if (slackMessagesState.motionPrefix) {
    clearLocalMotionPrefix();
    if (key === "g") {
      event.preventDefault();
      moveSlackFocusToBoundary("first", event.target);
      return true;
    }
  }
  if (key === "g") {
    event.preventDefault();
    startLocalMotionPrefix();
    return true;
  }
  if (key === "G") {
    event.preventDefault();
    moveSlackFocusToBoundary("last", event.target);
    return true;
  }

  if (key === "Tab") {
    event.preventDefault();
    if (slackMessagesState.focusGroup === "windows") {
      const view = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
      if (focusAdjacentSlackTimelineControl(view, event.target, event.shiftKey ? -1 : 1)) {
        return true;
      }
    }
    switchFocusGroup();
    return true;
  }
  if (key === "/") {
    event.preventDefault();
    showSearch();
    return true;
  }
  if (["d", "q"].includes(key) && typeof handleWakeContextKey === "function") {
    const wakeTaskIds = normalModeSlackWakeTargets().map((wake) => wake.id);
    if (
      wakeTaskIds.length > 0 &&
      handleWakeContextKey(key, wakeTaskIds, { deferIfPending: true })
    ) {
      event.preventDefault();
      return true;
    }
  }
  if (key === "s") {
    const target = normalModeSlackActionTarget();
    if (!target?.ref || (!target.ref.threadTs && !target.ref.ts)) {
      event.preventDefault();
      announce("Select a Slack message or thread first");
      return true;
    }
    // `s` creates/rearms the exact source the user selected. A containing
    // thread may still own d/q, but it must not steal an exact message sleep.
    // A surfaced exact task retains the established Wake-editor behavior.
    const exactWake = wakeForRef(target.ref);
    if (
      exactWake &&
      exactWake.state !== "dropped" &&
      typeof handleWakeContextKey === "function" &&
      handleWakeContextKey("s", [exactWake.id], { deferIfPending: true })
    ) {
      event.preventDefault();
      return true;
    }
    event.preventDefault();
    showWakeDialog(target.ref, { message: target.message, sleep: true });
    return true;
  }
  if (key === "p" || key === "w") {
    event.preventDefault();
    const target = normalModeSlackActionTarget();
    if (!target?.ref) {
      announce("Select a Slack message or thread first");
      return true;
    }
    if (key === "p") {
      const changed = setPinned(target.ref, !event.shiftKey);
      if (!changed) announce(event.shiftKey ? "Not pinned" : "Already pinned");
    } else if (event.shiftKey) {
      if (!isWake(target.ref)) announce("Not subscribed to Wake");
      else removeWake(target.ref);
    } else {
      showWakeDialog(target.ref, { message: target.message });
    }
    return true;
  }
  // `f` follows the focused thread (get notified on every reply); `F` unfollows.
  // (shift is read from the event, like p/w/m above.)
  if (key === "f") {
    event.preventDefault();
    const target = normalModeSlackActionTarget();
    let threadRef = target?.ref ? followableThreadRef(target.ref) : null;
    // A root message with replies (channel history) carries no threadTs on its
    // ref; its thread is keyed by its own ts.
    if (!threadRef && target?.message && Number(target.message.replyCount) > 0) {
      const msgRef = canonicalSlackRef(target.ref);
      if (msgRef?.ts && !msgRef.threadTs) {
        threadRef = canonicalSlackRef({
          conversationId: msgRef.conversationId,
          threadTs: msgRef.ts,
        });
      }
    }
    if (!threadRef) {
      announce("Select a thread first — follow applies to threads");
      return true;
    }
    if (event.shiftKey) {
      if (!isFollowed(threadRef)) announce("Not following this thread");
      else setFollowed(threadRef, false);
    } else {
      setFollowed(threadRef, true);
    }
    return true;
  }
  // `m` is the app-wide Messages toggle. Keep the same meaning after the page
  // opens: notification levels are changed only through their row controls.
  // This also makes a held/repeated open key harmless to channel policy.
  if (key === "m") {
    event.preventDefault();
    messagesCtl.closeSlackMessages();
    return true;
  }
  if (slackMessagesState.focusGroup === "navigation") {
    if (key === "J") {
      event.preventDefault();
      moveNavigationBox(1);
    } else if (key === "K") {
      event.preventDefault();
      moveNavigationBox(-1);
    } else if (key === "j" || key === "ArrowDown") {
      event.preventDefault();
      moveNavigationRow(1);
    } else if (key === "k" || key === "ArrowUp") {
      event.preventDefault();
      moveNavigationRow(-1);
    } else if (key === "Enter") {
      const ref = selectedRefForBox(slackMessagesState.navigation.activeBox);
      if (!ref) return true;
      event.preventDefault();
      if (event.shiftKey) openDestinationAsPeer(ref);
      else openDestinationAsMaster(ref, { claimFocus: true });
    } else if (key === "Escape") {
      event.preventDefault();
      // Esc backs out toward closing: from the nav list it hands focus to the
      // message windows if any are open, otherwise it closes the page.
      if (slackMessagesState.windows.lastFocusedId) switchFocusGroup();
      else messagesCtl.closeSlackMessages();
    }
    return true;
  }

  const activeView = slackMessagesState.viewsById[slackMessagesState.windows.activeId];
  if (key === "J") {
    event.preventDefault();
    switchMessageWindow(1);
  } else if (key === "K") {
    event.preventDefault();
    switchMessageWindow(-1);
  } else if ((key === "j" || key === "ArrowDown") && activeView) {
    event.preventDefault();
    restoreSlackMessageMotionFocus(activeView, event.target);
    scrollWindowByMessage(activeView, 1);
  } else if ((key === "k" || key === "ArrowUp") && activeView) {
    event.preventDefault();
    restoreSlackMessageMotionFocus(activeView, event.target);
    scrollWindowByMessage(activeView, -1);
  } else if (
    key === "Enter" &&
    activeView &&
    isSlackWindowContainerTarget(activeView, event.target) &&
    openSelectedMessageThread(activeView, { asPeer: event.shiftKey })
  ) {
    event.preventDefault();
  } else if (
    key === "Enter" &&
    !event.shiftKey &&
    activeView &&
    isSlackWindowContainerTarget(activeView, event.target) &&
    focusFirstSlackFileControl(activeView)
  ) {
    // Tab remains the focus-group switch. Enter is the explicit bridge into
    // file controls; once one owns focus, its native Enter action takes over.
    event.preventDefault();
  } else if (key === "r" && activeView) {
    event.preventDefault();
    if (!focusSelectedSlackReaction(activeView)) {
      announce("The selected message has no reactions");
    }
  } else if (key === "d" && activeView) {
    event.preventDefault();
    closeMessageWindow(activeView.id);
  } else if (key === "i" && activeView) {
    event.preventDefault();
    focusWindow(activeView.id, { insert: true });
  } else if (key === "Escape") {
    // From the message windows, Esc closes the page (its terminal backout step).
    event.preventDefault();
    messagesCtl.closeSlackMessages();
  }
  return true;
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ applyPendingMessageTarget, clearLocalMotionPrefix, restoreWindowMessageCursor, selectedMessageInView });
