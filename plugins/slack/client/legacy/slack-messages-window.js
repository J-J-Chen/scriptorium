// slack-messages-window.js — the master+stack window pool: window element
// creation, layout/focus rendering, the view-resume + pending-message-target
// restoration machine, focus routing (timeline/file/composer/reaction groups),
// and open/close/swap of destination windows. ensureViewRuntime lives here.

import { closeMentionCompletion, handleMentionCompletionKeydown, handleSlackBulletListKeydown, refreshMentionCompletion, renderComposer, restoreSlackComposerEditHistory, setSlackComposerSelection, showComposerEmojiPicker } from "./slack-composer.js";
import { clearPendingFile, handleSlackImagePaste, openSlackFilePicker, selectPendingFile } from "./slack-message-attachments.js";
import { cloneSlackMentionBindings, reconcileSlackMentionBindings } from "/js/slack-message-text.js";
import { SLACK_FILE_FOCUS_SELECTOR, SLACK_TIMELINE_FOCUS_SELECTOR, button, masterEl, navigationEl, peersEl, viewEl } from "./slack-messages-dom.js";
import { closeSlackWindow, compareSlackTimestamps, enterSlackInsertMode, focusSlackNavigation, focusSlackWindow, insertSlackRefAfterRemembered, leaveSlackInsertMode, openSlackRefAsMaster, slackRefKey, slackWindowIds, switchSlackFocusGroup } from "./slack-messages-model.js";
import { destinationMeta, isPinned, paintDestinationGlyph, renderNavigation, togglePinned } from "./slack-messages-nav.js";
import { isWake, slackThreadWebUrl } from "./slack-messages-refs.js";
import { announce, slackReactionPicker } from "./slack-messages-runtime.js";
import { MAX_PERSISTED_RESUME_PAGES, RESUME_PAGE_SEARCH_MARGIN, RESUME_SAVE_DELAY_MS, applyStoredDraft, latestSlackTimestamp, rememberLastViewedRef, rememberViewDraft, rememberViewResumePosition, savePreferences, savePreferencesSoon, slackMessagesState, slackTimelineRef, validPersistedRef, validPersistedResumePosition } from "./slack-messages-state.js";
import { removeWake, showWakeDialog } from "./slack-messages-wake.js";
import { hideSlackReactionTooltip, showSlackReactionTooltip } from "./slack-reaction-tooltip.js";
import { openInSlackApp, slackAppLinkClick } from "./slack-app-open.js";
import { SLACK_READ_VISIBILITY_DELAY_MS, acknowledgeSlackNotificationCover, attachNotificationAck, queueVisibleSlackRead, scheduleSlackReadFlush, scheduleVisibleSlackRead } from "./slack-read-sync.js";
import { isFollowed, toggleFollowed } from "./slack-thread-follow.js";
import { loadConversationMetadata } from "./slack-messages-metadata.js";
import { messagesCtl, provideSlackMessagesCalls } from "./slack-messages-controller.js";

export function ensureViewRuntime(view) {
  if (view.runtimeReady) return view;
  // Closing a window records a newer position than the page's startup snapshot.
  const persistedResume = validPersistedResumePosition(
    slackMessagesState.resumePositionsByRef.get(view.refKey),
  );
  const targetTs = validPersistedRef(view.ref)?.ts || null;
  slackMessagesState.coldResumePositionsByRef.delete(view.refKey);
  Object.assign(view, {
    runtimeReady: true,
    element: null,
    timelineEl: null,
    composerEl: null,
    composerFormEl: null,
    fileInputEl: null,
    attachButtonEl: null,
    emojiButtonEl: null,
    attachmentEl: null,
    attachmentRemoveEl: null,
    mentionPopupEl: null,
    sendButtonEl: null,
    openInSlackEl: null,
    mutationEl: null,
    root: null,
    absenceMessage: null,
    pendingResume: targetTs ? null : persistedResume,
    pendingTargetTs: targetTs,
    pendingTargetSource: null,
    targetNotice: null,
    pendingNotificationAck: null,
    resumeSaveTimer: null,
    readAckAuthoritative: false,
    readVisibilityTimer: null,
    readAckTimer: null,
    readAckInFlight: null,
    readAckInFlightTs: null,
    pendingReadTs: null,
    pendingReadIdentityKey: null,
    deferredReadTs: null,
    deferredReadIdentityKey: null,
    lastReadAckTs: null,
    lastReadProjectedTs: null,
    readSyncWarning: null,
    lastReadSyncAt: 0,
    readRetryAt: 0,
    readRetryCount: 0,
    staleRetryTimer: null,
    staleRetryCount: 0,
    readAckDetached: false,
    selectedMessageId: null,
    browserCacheIdentityKey: null,
    hasLoaded: false,
    loadedPageCount: 0,
    loadingOlder: false,
    refreshingLoadedDepth: 0,
    openingRefreshPending: false,
    openingRefreshGeneration: 0,
    posting: false,
    pendingFile: null,
    pendingFilePreviewUrl: null,
    renderedPendingFile: null,
    pendingRefreshViewportBottom: null,
    pendingLiveEdgeScrollGeneration: null,
    pendingLoadedDepthAnchor: null,
    mentionBindings: [],
    mentionCompletion: null,
    pendingComposerEdit: null,
    composerEditUndo: [],
    composerEditRedo: [],
    composerSizedFor: null,
    mutation: null,
    messageEdit: null,
    pendingReactions: new Set(),
    mutationTimer: null,
  });
  applyStoredDraft(view);
  createWindowElement(view);
  return view;
}

function renderWindowHeader(view) {
  if (!view.element) return;
  const destinationRef = slackTimelineRef(view.ref);
  const meta = destinationMeta(destinationRef);
  view.headerTitleEl.textContent = meta.title;
  view.headerContextEl.textContent = view.ref.threadTs ? "Thread" : meta.context || "Timeline";
  paintDestinationGlyph(view.headerGlyphEl, destinationRef, meta);
  view.pinButtonEl.textContent = isPinned(destinationRef) ? "◆" : "◇";
  view.pinButtonEl.title = isPinned(destinationRef) ? "Unpin destination" : "Pin destination";
  view.pinButtonEl.setAttribute("aria-label", view.pinButtonEl.title);
  view.pinButtonEl.classList.toggle("is-pinned", isPinned(destinationRef));
  const openInSlackUrl = slackThreadWebUrl(destinationRef);
  view.openInSlackEl.hidden = !openInSlackUrl;
  if (openInSlackUrl) view.openInSlackEl.href = openInSlackUrl;
  else view.openInSlackEl.removeAttribute("href");
  // Wake is the peer of pin here too: a thread window wakes its thread, a
  // channel/DM window wakes the whole conversation (new top-level messages).
  const watching = Boolean(destinationRef && isWake(destinationRef));
  view.wakeButtonEl.hidden = !destinationRef?.conversationId;
  view.wakeButtonEl.classList.toggle("is-wake", watching);
  view.wakeButtonEl.setAttribute("aria-pressed", String(watching));
  view.wakeButtonEl.title = watching
    ? destinationRef?.threadTs
      ? "Remove this thread from Wake"
      : "Remove this channel from Wake"
    : slackMessagesState.wakesEnabled === false
      ? "Wake tasks are disabled"
      : destinationRef?.threadTs
        ? "Wake on updates to this thread"
        : "Wake on new messages here";
  view.wakeButtonEl.setAttribute("aria-label", view.wakeButtonEl.title);
  // Follow: threads only (a channel/DM window has no thread to follow).
  if (view.followButtonEl) {
    const followable = Boolean(destinationRef?.threadTs);
    view.followButtonEl.hidden = !followable;
    if (followable) {
      const following = isFollowed(destinationRef);
      view.followButtonEl.textContent = following ? "Following" : "Follow";
      view.followButtonEl.classList.toggle("is-followed", following);
      view.followButtonEl.setAttribute("aria-pressed", String(following));
      view.followButtonEl.title = following
        ? "Following this thread — every reply notifies you (click to stop)"
        : "Follow this thread — get notified on every reply, here and in Slack";
      view.followButtonEl.setAttribute("aria-label", view.followButtonEl.title);
      view.followButtonEl.disabled = slackMessagesState.pendingThreadFollowRefs.has(
        slackRefKey(destinationRef),
      );
    }
  }
  view.closeButtonEl.disabled = slackMessagesState.pendingConversationWrites.has(
    view.ref.conversationId,
  );
  view.refreshButtonEl.disabled = slackMessagesState.pendingConversationWrites.has(
    view.ref.conversationId,
  ) || view.loading || view.openingRefreshPending;
}

export function renderWindow(view, options = {}) {
  hideSlackReactionTooltip();
  ensureViewRuntime(view);
  renderWindowHeader(view);
  messagesCtl.renderTimeline(view, options);
  messagesCtl.renderMutation(view);
  renderComposer(view);
  // renderTimeline replaces every message row, so keep an open reaction picker
  // attached to the matching replacement button instead of closing it.
  slackReactionPicker.reanchor();
}

export function refreshWindowLoadControls(view) {
  renderWindowHeader(view);
  const writePending = slackMessagesState.pendingConversationWrites.has(
    view.ref.conversationId,
  );
  const busy = writePending || view.loading || view.openingRefreshPending;
  const older = view.timelineEl.querySelector(".slack-message-load-older");
  if (older) {
    older.disabled = busy || view.loadingOlder;
    older.textContent = view.loadingOlder ? "Loading older messages…" : "Load older messages";
  }
  for (const retry of view.timelineEl.querySelectorAll(
    ".slack-message-state-button",
  )) {
    retry.disabled = busy;
  }
}

function createWindowElement(view) {
  const wrapper = document.createElement("article");
  wrapper.className = "slack-message-window";
  wrapper.dataset.viewId = view.id;
  wrapper.tabIndex = -1;

  const header = document.createElement("header");
  header.className = "slack-message-window-header window-header";
  const identity = document.createElement("div");
  identity.className = "slack-message-window-identity";
  const glyph = document.createElement("span");
  glyph.className = "slack-message-window-glyph";
  const title = document.createElement("span");
  title.className = "slack-message-window-title";
  const separator = document.createElement("span");
  separator.className = "slack-message-window-separator";
  separator.textContent = "·";
  const context = document.createElement("span");
  context.className = "slack-message-window-context";
  identity.append(glyph, title, separator, context);

  const controls = document.createElement("div");
  controls.className = "window-controls";
  const openInSlack = document.createElement("a");
  openInSlack.className = "window-control slack-message-window-open-slack";
  openInSlack.textContent = "Slack ↗";
  openInSlack.title = "Open thread in Slack";
  openInSlack.setAttribute("aria-label", openInSlack.title);
  openInSlack.target = "_blank";
  openInSlack.rel = "noopener noreferrer";
  // The header re-renders, so read the window's CURRENT thread at click time.
  openInSlack.addEventListener("click", (event) => {
    const destinationRef = validPersistedRef(slackTimelineRef(view.ref));
    if (!destinationRef?.threadTs || !openInSlack.hasAttribute("href")) return;
    slackAppLinkClick(
      event,
      {
        conversationId: destinationRef.conversationId,
        ts: destinationRef.threadTs,
        threadTs: destinationRef.threadTs,
      },
      openInSlack.href,
    );
  });
  const follow = button(
    "Follow",
    "window-control slack-message-window-follow",
    "Follow this thread — get notified on every reply, here and in Slack",
  );
  const wake = button("Wake", "window-control slack-message-window-wake", "Wake on updates to this thread");
  const pin = button("◇", "window-control slack-message-window-pin", "Pin destination");
  const refresh = button("↻", "window-control", "Refresh this timeline");
  const swap = button("⇄", "window-control", "Swap with the master window");
  const close = button("×", "window-control window-close", "Close message window");
  controls.append(openInSlack, pin, follow, wake, refresh, swap, close);
  header.append(identity, controls);

  const mutation = document.createElement("div");
  mutation.className = "slack-message-mutation";
  mutation.hidden = true;
  const timeline = document.createElement("div");
  timeline.className = "slack-message-timeline";
  timeline.tabIndex = -1;
  const composer = document.createElement("form");
  composer.className = "slack-message-composer";
  composer.setAttribute("aria-busy", "false");
  const mentionPopup = document.createElement("div");
  mentionPopup.className = "slack-mention-popup";
  mentionPopup.id = `${view.id}-mentions`;
  mentionPopup.setAttribute("role", "listbox");
  mentionPopup.setAttribute("aria-label", "Mention suggestions");
  mentionPopup.hidden = true;
  const attachment = document.createElement("div");
  attachment.className = "slack-message-composer-attachment";
  attachment.hidden = true;
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.className = "visually-hidden slack-message-file-input";
  fileInput.tabIndex = -1;
  fileInput.setAttribute("aria-hidden", "true");
  const attach = button("＋", "slack-message-attach", "Attach a file");
  const composerInput = document.createElement("div");
  composerInput.className = "slack-message-composer-input";
  const textarea = document.createElement("textarea");
  textarea.rows = 1;
  textarea.maxLength = 40000;
  textarea.readOnly = true;
  textarea.spellcheck = true;
  textarea.autocomplete = "off";
  textarea.title =
    "Enter sends; Shift+Enter adds a line. " +
    "Paste an image to attach it. " +
    "Bulleted list: type * then Space; use Tab and Shift+Tab to change the level";
  textarea.setAttribute("aria-autocomplete", "list");
  textarea.setAttribute("aria-controls", mentionPopup.id);
  textarea.setAttribute("aria-expanded", "false");
  textarea.setAttribute(
    "aria-keyshortcuts",
    "Enter Shift+Enter Meta+Shift+8 Control+Shift+8",
  );
  const emoji = button("☺", "slack-message-emoji", "Add emoji");
  emoji.setAttribute("aria-haspopup", "dialog");
  emoji.setAttribute("aria-expanded", "false");
  composerInput.append(textarea, emoji);
  const send = button(
    "Send",
    "slack-message-send",
    "Send message (Enter; Shift+Enter for a new line)",
  );
  send.type = "submit";
  composer.append(mentionPopup, attachment, fileInput, attach, composerInput, send);
  // Mutation feedback belongs beside the action that caused it. In a tall
  // timeline, placing this directly under the header left upload failures and
  // confirmed-send reconciliation status hundreds of pixels from Send.
  wrapper.append(header, timeline, mutation, composer);

  Object.assign(view, {
    element: wrapper,
    headerGlyphEl: glyph,
    headerTitleEl: title,
    headerContextEl: context,
    openInSlackEl: openInSlack,
    wakeButtonEl: wake,
    followButtonEl: follow,
    pinButtonEl: pin,
    refreshButtonEl: refresh,
    closeButtonEl: close,
    timelineEl: timeline,
    mutationEl: mutation,
    composerFormEl: composer,
    composerEl: textarea,
    fileInputEl: fileInput,
    attachButtonEl: attach,
    emojiButtonEl: emoji,
    attachmentEl: attachment,
    mentionPopupEl: mentionPopup,
    sendButtonEl: send,
  });

  wrapper.addEventListener("pointerdown", (event) => {
    if (event.target.closest("a, button, input, textarea")) return;
    focusWindow(view.id);
  });
  timeline.addEventListener("scroll", () => {
    scheduleVisibleSlackRead(view);
    if (view.openingRefreshPending && view.hasLoaded) {
      const distanceFromBottom = Math.max(
        0,
        timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop,
      );
      view.pendingRefreshViewportBottom = Number.isFinite(view.pendingRefreshViewportBottom)
        ? Math.max(view.pendingRefreshViewportBottom, distanceFromBottom)
        : distanceFromBottom;
    }
    if (view.pendingResume || !view.hasLoaded) return;
    window.clearTimeout(view.resumeSaveTimer);
    view.resumeSaveTimer = window.setTimeout(() => {
      view.resumeSaveTimer = null;
      if (slackMessagesState.viewsById[view.id] === view) {
        rememberViewResumePosition(view);
      }
    }, RESUME_SAVE_DELAY_MS);
  }, { passive: true });
  const cancelBackgroundScroll = () => {
    // A changed live payload has one animation-frame scroll write pending.
    // Any reader input in that tiny window wins over the background follow.
    cancelPendingLiveEdgeScroll(view);
    cancelPendingViewResume(view);
    cancelPendingMessageTarget(view);
    view.pendingLoadedDepthAnchor = null;
  };
  for (const eventName of ["wheel", "touchstart", "pointerdown"]) {
    timeline.addEventListener(eventName, cancelBackgroundScroll, { passive: true });
  }
  wrapper.addEventListener("keydown", cancelBackgroundScroll, { passive: true });
  wake.addEventListener("click", () => {
    const ref = slackTimelineRef(view.ref);
    if (!ref?.conversationId) return;
    if (isWake(ref)) removeWake(ref);
    else showWakeDialog(ref, { message: view.root });
  });
  follow.addEventListener("click", () => {
    const ref = slackTimelineRef(view.ref);
    if (ref?.threadTs) toggleFollowed(ref);
  });
  pin.addEventListener("click", () => togglePinned(slackTimelineRef(view.ref)));
  refresh.addEventListener("click", () => {
    if (
      view.loading ||
      view.openingRefreshPending ||
      slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
    ) return;
    focusWindow(view.id);
    cancelPendingViewResume(view);
    cancelPendingMessageTarget(view);
    messagesCtl.loadView(view, { fresh: true });
  });
  swap.addEventListener("click", () => swapWindow(view.id));
  close.addEventListener("click", () => closeMessageWindow(view.id));
  attach.addEventListener("click", () => openSlackFilePicker(view));
  emoji.addEventListener("click", () => showComposerEmojiPicker(view, emoji));
  fileInput.addEventListener("change", () => {
    if (slackMessagesState.viewsById[view.id] !== view) {
      fileInput.value = "";
      return;
    }
    const file = fileInput.files?.[0] || null;
    if (!file) return;
    if (selectPendingFile(view, file)) {
      view.composerEl.focus({ preventScroll: true });
    }
  });
  textarea.addEventListener("pointerdown", () => {
    focusWindow(view.id, { insert: true });
  });
  textarea.addEventListener("paste", (event) => handleSlackImagePaste(view, event));
  textarea.addEventListener("beforeinput", (event) => {
    if (view.pendingComposerEdit?.composerResult) return;
    const pendingEdit = {
      oldValue: textarea.value,
      start: textarea.selectionStart,
      end: textarea.selectionEnd,
      inputType: event.inputType || "",
    };
    view.pendingComposerEdit = pendingEdit;
    // A canceled/blocked beforeinput has no matching input event. Do not let
    // that stale range get applied to a later synthetic or unrelated edit.
    window.setTimeout(() => {
      if (view.pendingComposerEdit === pendingEdit) view.pendingComposerEdit = null;
    }, 0);
  });
  textarea.addEventListener("input", (event) => {
    const oldDraft = view.draft;
    const pendingEdit = view.pendingComposerEdit;
    const newDraft = textarea.value;
    view.pendingComposerEdit = null;
    const composerEditApplied =
      pendingEdit?.oldValue === oldDraft &&
      pendingEdit?.composerResult?.text === newDraft &&
      Array.isArray(pendingEdit.composerBindings);
    const history = composerEditApplied
      ? null
      : restoreSlackComposerEditHistory(view, event.inputType, oldDraft, newDraft);
    if (composerEditApplied) {
      view.mentionBindings = cloneSlackMentionBindings(pendingEdit.composerBindings);
    } else if (history) {
      view.mentionBindings = history.bindings;
    } else {
      view.mentionBindings = reconcileSlackMentionBindings(
        oldDraft,
        newDraft,
        view.mentionBindings,
        pendingEdit?.oldValue === oldDraft ? pendingEdit : null,
      );
    }
    if (!composerEditApplied && !["historyUndo", "historyRedo"].includes(event.inputType)) {
      view.composerEditRedo = [];
    }
    view.draft = newDraft;
    rememberViewDraft(view);
    renderComposer(view);
    if (history) setSlackComposerSelection(textarea, history);
    if (composerEditApplied && pendingEdit.composerResult.refreshMentionCompletion === false) {
      closeMentionCompletion(view);
    } else {
      refreshMentionCompletion(view);
    }
  });
  textarea.addEventListener("keydown", (event) => {
    if (textarea.readOnly) {
      closeMentionCompletion(view);
      return;
    }
    if (handleMentionCompletionKeydown(view, event)) return;
    handleSlackBulletListKeydown(view, event);
  });
  textarea.addEventListener("click", () => refreshMentionCompletion(view));
  textarea.addEventListener("keyup", (event) => {
    if (["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(event.key)) return;
    refreshMentionCompletion(view);
  });
  textarea.addEventListener("blur", () => {
    // Pointer selection prevents the blur. A real focus departure closes the
    // list after the current event, avoiding a stale aria-expanded state.
    window.setTimeout(() => {
      if (document.activeElement !== textarea) closeMentionCompletion(view);
    }, 0);
  });
  composer.addEventListener("submit", (event) => {
    event.preventDefault();
    messagesCtl.submitPost(view);
  });
  renderWindow(view);
}

export function renderWindowFocus() {
  viewEl.dataset.focusGroup = slackMessagesState.focusGroup;
  viewEl.dataset.mode = slackMessagesState.mode;
  for (const id of slackWindowIds(slackMessagesState)) {
    const view = slackMessagesState.viewsById[id];
    if (!view?.element) continue;
    const active = id === slackMessagesState.windows.activeId;
    const remembered = id === slackMessagesState.windows.lastFocusedId;
    view.element.classList.toggle(
      "is-active-focus",
      slackMessagesState.focusGroup === "windows" && active,
    );
    view.element.classList.toggle(
      "is-remembered-focus",
      slackMessagesState.focusGroup !== "windows" && remembered,
    );
    view.element.classList.toggle(
      "is-insert",
      slackMessagesState.focusGroup === "windows" &&
        active &&
        slackMessagesState.mode === "insert",
    );
    renderComposer(view);
  }
  renderNavigation();
}

function renderEmptyWindows() {
  const empty = document.createElement("div");
  empty.className = "slack-message-window-empty";
  if (slackMessagesState.status?.configured === false) {
    empty.textContent = "Connect Slack to open a message timeline.";
  } else {
    empty.textContent = "Select a channel or discovered thread and press Enter.";
  }
  masterEl.replaceChildren(empty);
  peersEl.replaceChildren();
}

function reconcileWindowChildren(container, children) {
  if (
    container.childNodes.length === children.length &&
    children.every((child, index) => container.childNodes[index] === child)
  ) {
    return;
  }
  container.replaceChildren(...children);
}

export function restoreScrollTop(element, scrollTop) {
  if (!element || element.scrollTop === scrollTop) return;
  const previousScrollBehavior = element.style.scrollBehavior;
  element.style.scrollBehavior = "auto";
  element.scrollTop = scrollTop;
  element.style.scrollBehavior = previousScrollBehavior;
}

function resumeRowForTimestamp(view, timestamp, { nearest = false } = {}) {
  const rows = [...(view?.timelineEl?.querySelectorAll(".slack-message-row") || [])];
  const exact = rows.find((row) => row.dataset.messageTs === timestamp);
  if (exact || !nearest || !rows.length) return exact || null;
  return rows.find((row) => {
    const comparison = compareSlackTimestamps(row.dataset.messageTs, timestamp);
    return comparison !== null && comparison >= 0;
  }) || rows.at(-1);
}

function resumeCanFollowCurrentBottom(view, resume) {
  const currentTailTs = latestSlackTimestamp(view.messages.map((message) => message.ts));
  return Boolean(
    resume.atBottom &&
    resume.tailTs &&
    currentTailTs &&
    compareSlackTimestamps(currentTailTs, resume.tailTs) <= 0,
  );
}

export function cancelPendingViewResume(view) {
  if (!view?.pendingResume) return false;
  view.pendingResume = null;
  view.hasRenderedOnce = true;
  return true;
}

export function cancelPendingMessageTarget(view) {
  const targetTs = view?.pendingTargetTs;
  if (!targetTs) return false;
  view.pendingTargetTs = null;
  // Scrolling away is not proof that the requested message was read. Let the
  // normal visibility checks acknowledge only the rows the reader actually sees.
  view.pendingNotificationAck = null;
  view.hasRenderedOnce = true;
  forgetLastViewedTarget(view, targetTs);
  return true;
}

// The next cold open must not walk history again for a target this window
// gave up on (or the reader scrolled away from).
function forgetLastViewedTarget(view, targetTs) {
  const lastViewed = slackMessagesState.lastViewedRef;
  if (
    lastViewed?.ts === targetTs &&
    slackRefKey(slackTimelineRef(lastViewed)) === view.refKey
  ) {
    rememberLastViewedRef(slackTimelineRef(view.ref));
  }
}

export function cancelPendingLiveEdgeScroll(view) {
  if (!Number.isInteger(view?.pendingLiveEdgeScrollGeneration)) return false;
  view.pendingLiveEdgeScrollGeneration = null;
  view.pendingRefreshViewportBottom = null;
  return true;
}

export function applyPendingViewResume(view, { final = false, nearest = false } = {}) {
  const resume = view?.pendingResume;
  const timeline = view?.timelineEl;
  if (!resume || !timeline || slackMessagesState.viewsById[view.id] !== view) return false;
  let nextScrollTop = null;
  if (resumeCanFollowCurrentBottom(view, resume)) {
    nextScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
  } else {
    const row = resumeRowForTimestamp(view, resume.anchorTs, { nearest });
    if (!row) return false;
    const timelineTop = timeline.getBoundingClientRect().top;
    const rowTop = row.getBoundingClientRect().top;
    nextScrollTop = timeline.scrollTop + (rowTop - timelineTop) - resume.anchorOffset;
  }
  if (final) view.pendingResume = null;
  restoreScrollTop(timeline, Math.max(0, nextScrollTop));
  view.hasRenderedOnce = true;
  if (final) {
    messagesCtl.restoreWindowMessageCursor(view, resume.cursorTs || (resume.atBottom ? resume.tailTs : null));
    window.requestAnimationFrame(() => {
      if (slackMessagesState.viewsById[view.id] === view) {
        rememberViewResumePosition(view);
        scheduleVisibleSlackRead(view, 0);
      }
    });
  }
  return true;
}

export async function restorePersistedViewResume(view, openingGeneration) {
  const resume = view?.pendingResume;
  if (!resume) return false;
  const maxPages = Math.min(
    MAX_PERSISTED_RESUME_PAGES,
    Math.max(1, resume.pageCount) + RESUME_PAGE_SEARCH_MARGIN,
  );
  while (
    slackMessagesState.open &&
    view.pendingResume === resume &&
    !resumeCanFollowCurrentBottom(view, resume) &&
    view.nextCursor &&
    view.loadedPageCount < maxPages &&
    !view.messages.some((message) => message.ts === resume.anchorTs)
  ) {
    const cursor = view.nextCursor;
    if (!(await messagesCtl.loadView(view, { cursor, fresh: true, older: true }))) return false;
    if (
      !slackMessagesState.open ||
      slackMessagesState.viewsById[view.id] !== view ||
      view.openingRefreshGeneration !== openingGeneration ||
      view.pendingResume !== resume
    ) {
      return false;
    }
  }
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  if (
    !slackMessagesState.open ||
    slackMessagesState.viewsById[view.id] !== view ||
    view.openingRefreshGeneration !== openingGeneration ||
    view.pendingResume !== resume
  ) {
    return false;
  }
  if (applyPendingViewResume(view, { final: true, nearest: true })) return true;
  view.pendingResume = null;
  view.hasRenderedOnce = true;
  return false;
}

// A target opened from message search can be any age, so its walk back
// through history stops sooner than a notification's, and a miss offers the
// message in Slack. The source is keyed by ts, so a later target ignores it.
function pendingTargetSource(view, targetTs) {
  return view.pendingTargetSource?.ts === targetTs ? view.pendingTargetSource : null;
}

function pendingTargetPageLimit(view, targetTs) {
  const pageLimit = pendingTargetSource(view, targetTs)?.pageLimit;
  return Number.isInteger(pageLimit) && pageLimit > 0
    ? Math.min(pageLimit, MAX_PERSISTED_RESUME_PAGES)
    : MAX_PERSISTED_RESUME_PAGES;
}

function setPendingTargetSource(view, targetTs, { targetPageLimit = null, targetPermalink = null } = {}) {
  view.pendingTargetSource = targetTs && (targetPageLimit || targetPermalink)
    ? { ts: targetTs, pageLimit: targetPageLimit, permalink: targetPermalink }
    : null;
  // A new open replaces the last target's "older than loaded" notice, whose
  // Open in Slack would otherwise point at that earlier message.
  if (view.targetNotice && view.mutation === view.targetNotice) {
    view.mutation = null;
    if (view.mutationEl) messagesCtl.renderMutation(view);
  }
  view.targetNotice = null;
}

export async function restorePendingMessageTarget(view, openingGeneration) {
  const targetTs = view?.pendingTargetTs;
  if (!targetTs) return false;
  const pageLimit = pendingTargetPageLimit(view, targetTs);
  while (
    slackMessagesState.open &&
    view.pendingTargetTs === targetTs &&
    view.nextCursor &&
    view.loadedPageCount < pageLimit &&
    !view.messages.some((message) => message.ts === targetTs)
  ) {
    const cursor = view.nextCursor;
    if (!(await messagesCtl.loadView(view, { cursor, fresh: true, older: true }))) {
      if (view.pendingTargetTs === targetTs) view.pendingTargetTs = null;
      return false;
    }
    if (
      !slackMessagesState.open ||
      slackMessagesState.viewsById[view.id] !== view ||
      view.openingRefreshGeneration !== openingGeneration
    ) {
      return false;
    }
  }
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  if (
    !slackMessagesState.open ||
    slackMessagesState.viewsById[view.id] !== view ||
    view.openingRefreshGeneration !== openingGeneration ||
    view.pendingTargetTs !== targetTs
  ) {
    return false;
  }
  if (messagesCtl.applyPendingMessageTarget(view)) return true;
  if (
    view.pendingTargetTs === targetTs &&
    (!view.nextCursor || view.loadedPageCount >= pageLimit)
  ) {
    abandonPendingMessageTarget(view, targetTs);
  }
  return false;
}

// A search hit's permalink names its thread in ?thread_ts= (a root names
// itself and carries none).
function permalinkThreadTs(permalink) {
  try {
    return new URL(permalink).searchParams.get("thread_ts") || null;
  } catch {
    return null;
  }
}

function abandonPendingMessageTarget(view, targetTs) {
  const source = pendingTargetSource(view, targetTs);
  view.pendingTargetSource = null;
  if (view.pendingTargetTs === targetTs) view.pendingTargetTs = null;
  forgetLastViewedTarget(view, targetTs);
  const ack = view.pendingNotificationAck;
  if (ack) {
    acknowledgeSlackNotificationCover(view, ack.throughTs || targetTs, {
      syncUpstream: !view.absenceMessage,
    });
    view.pendingNotificationAck = null;
  }
  if (view.timelineEl && (view.messages || []).length) {
    restoreScrollTop(view.timelineEl, view.timelineEl.scrollHeight);
  }
  scheduleVisibleSlackRead(view, 0, { forceProjection: true });
  // A search hit exists; it is only older than the pages walked. Say so where
  // the reader looks, and offer it in Slack.
  if (source && view.nextCursor) {
    const message = "That message is older than the history loaded here.";
    // Never cover a notice the reader must act on: a write's Retry refresh is
    // the only way to unlock this conversation.
    const current = view.mutation;
    if (current && current !== view.targetNotice && (current.kind === "pending" || current.dismissible === false)) {
      announce(message);
      return;
    }
    const permalink = source.permalink;
    messagesCtl.setMutation(view, "unknown", message, {
      actionLabel: permalink ? "Open in Slack ↗" : null,
      onAction: permalink
        ? () => void openInSlackApp(
          {
            conversationId: view.ref.conversationId,
            ts: source.ts,
            threadTs: view.ref.threadTs || permalinkThreadTs(permalink),
          },
          permalink,
        )
        : null,
    });
    view.targetNotice = view.mutation;
    return;
  }
  announce("That Slack message is no longer available in the loaded history");
}

async function restoreExistingMessageTarget(view) {
  const targetTs = view?.pendingTargetTs;
  if (!targetTs) return false;
  // Reusing an already-open destination can race its cache/fresh refresh. Let
  // that authoritative read finish before paging older messages, rather than
  // canceling it with a second request generation.
  while (
    slackMessagesState.open &&
    slackMessagesState.viewsById[view.id] === view &&
    view.pendingTargetTs === targetTs &&
    (view.loading || view.openingRefreshPending)
  ) {
    await new Promise((resolve) => window.setTimeout(resolve, 25));
  }
  if (
    !slackMessagesState.open ||
    slackMessagesState.viewsById[view.id] !== view
  ) {
    return false;
  }
  if (view.pendingTargetTs !== targetTs) {
    return messagesCtl.selectedMessageInView(view)?.ts === targetTs;
  }
  await new Promise((resolve) => window.requestAnimationFrame(resolve));
  if (messagesCtl.applyPendingMessageTarget(view)) return true;

  // A notification can point at activity newer than an already-open timeline.
  // Refresh page one before walking older cursors; otherwise a retained window
  // can incorrectly report a brand-new message as unavailable.
  const newestLoadedTs = latestSlackTimestamp(
    (view.messages || []).map((message) => message.ts),
  );
  if (
    view.pendingTargetTs === targetTs &&
    (!newestLoadedTs || compareSlackTimestamps(targetTs, newestLoadedTs) > 0)
  ) {
    if (!(await messagesCtl.loadView(view, { fresh: true }))) return false;
    if (
      !slackMessagesState.open ||
      slackMessagesState.viewsById[view.id] !== view
    ) {
      return false;
    }
    await new Promise((resolve) => window.requestAnimationFrame(resolve));
    if (view.pendingTargetTs !== targetTs) {
      return messagesCtl.selectedMessageInView(view)?.ts === targetTs;
    }
    if (messagesCtl.applyPendingMessageTarget(view)) return true;
  }
  return restorePendingMessageTarget(view, view.openingRefreshGeneration);
}

export function renderWindowLayout() {
  // Moving an existing window through replaceChildren() resets every nested
  // timeline scroller in Chromium. Reopening Messages renders this retained
  // layout before its cache refresh, so preserve the live positions across any
  // real master/peer reconciliation and avoid reparenting an unchanged layout.
  const timelinePositions = new Map();
  for (const [id, view] of Object.entries(slackMessagesState.viewsById)) {
    const timeline = view?.timelineEl;
    if (!timeline) continue;
    const top = timeline.getBoundingClientRect().top;
    const anchor = [...timeline.querySelectorAll(".slack-message-row")]
      .find((row) => row.getBoundingClientRect().bottom > top);
    timelinePositions.set(id, {
      scrollTop: timeline.scrollTop,
      atBottom: view.hasLoaded && timeline.clientHeight > 0 &&
        timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 1,
      anchor,
      anchorOffset: anchor ? anchor.offsetTop - timeline.scrollTop : 0,
    });
  }
  const peersScrollTop = peersEl.scrollTop;

  const masterId = slackMessagesState.windows.masterId;
  if (!masterId || !slackMessagesState.viewsById[masterId]) {
    renderEmptyWindows();
    renderWindowFocus();
    return;
  }
  const masterView = ensureViewRuntime(slackMessagesState.viewsById[masterId]);
  masterView.element.classList.add("is-master");
  reconcileWindowChildren(masterEl, [masterView.element]);
  const peerElements = [];
  for (const id of slackMessagesState.windows.orderedPeerIds) {
    const view = ensureViewRuntime(slackMessagesState.viewsById[id]);
    view.element.classList.remove("is-master");
    peerElements.push(view.element);
  }
  reconcileWindowChildren(peersEl, peerElements);
  renderWindowFocus();

  restoreScrollTop(peersEl, peersScrollTop);
  for (const [id, position] of timelinePositions) {
    const timeline = slackMessagesState.viewsById[id]?.timelineEl;
    if (!timeline) continue;
    // Master and peer windows have different widths, row sizes and heights.
    // A raw pixel position can land halfway up the same conversation after a
    // swap. Keep the bottom pinned, or retain the visible message's offset.
    const scrollTop = position.atBottom
      ? timeline.scrollHeight
      : timeline.contains(position.anchor)
        ? position.anchor.offsetTop - position.anchorOffset
        : position.scrollTop;
    restoreScrollTop(timeline, scrollTop);
  }
}

export function focusNavigation(box = slackMessagesState.navigation.activeBox, ref = undefined) {
  messagesCtl.clearLocalMotionPrefix();
  leaveSlackInsertMode(slackMessagesState);
  focusSlackNavigation(slackMessagesState, box, ref);
  savePreferences();
  renderWindowFocus();
  navigationEl.focus({ preventScroll: true });
}

export function focusWindow(viewId, { insert = false } = {}) {
  messagesCtl.clearLocalMotionPrefix();
  const view = focusSlackWindow(slackMessagesState, viewId);
  if (!view) return;
  rememberLastViewedRef(view.ref);
  if (insert) enterSlackInsertMode(slackMessagesState);
  else leaveSlackInsertMode(slackMessagesState);
  renderWindowFocus();
  if (insert) view.composerEl.focus({ preventScroll: true });
  else view.element.focus({ preventScroll: true });
  // Explicit focus is itself a read gesture even if this viewport's high-water
  // was projected earlier. A notification can arrive after that projection;
  // suppressing the equal watermark made manual focus leave the new card/toast
  // behind while clicking the notification happened to clear it.
  scheduleVisibleSlackRead(view, SLACK_READ_VISIBILITY_DELAY_MS, {
    forceProjection: true,
  });
}

export function focusFirstSlackTimelineControl(view) {
  const selectedRow = view?.selectedMessageId
    ? view.timelineEl?.querySelector(
        `.slack-message-row[data-message-id="${CSS.escape(view.selectedMessageId)}"]`,
      )
    : null;
  const control =
    selectedRow?.querySelector(SLACK_TIMELINE_FOCUS_SELECTOR) ||
    slackTimelineControls(view)[0];
  if (!control) return false;
  control.focus();
  return document.activeElement === control;
}

export function focusFirstSlackFileControl(view) {
  const control = slackFileControls(view)[0];
  if (!control) return false;
  control.focus();
  return document.activeElement === control;
}

export function focusSelectedSlackReaction(view) {
  const row = view?.selectedMessageId
    ? view.timelineEl?.querySelector(
        `.slack-message-row[data-message-id="${CSS.escape(view.selectedMessageId)}"]`,
      )
    : null;
  const reaction = row?.querySelector(".slack-message-reaction:not(:disabled)");
  if (!reaction) return false;
  const wasFocused = document.activeElement === reaction;
  reaction.focus({ preventScroll: true });
  if (wasFocused) showSlackReactionTooltip(reaction, reaction.dataset.reactionDetails);
  return document.activeElement === reaction;
}

export function isSlackWindowContainerTarget(view, target) {
  return target === view?.element || target === view?.timelineEl;
}

export function restoreSlackMessageMotionFocus(view, target) {
  if (
    isSlackWindowContainerTarget(view, target) ||
    !view?.timelineEl?.contains(target)
  ) {
    return;
  }
  view.element?.focus({ preventScroll: true });
}

function slackTimelineControls(view) {
  return [...(view?.timelineEl?.querySelectorAll(SLACK_TIMELINE_FOCUS_SELECTOR) || [])]
    .filter((control) => !control.hidden && control.getClientRects().length > 0);
}

function slackFileControls(view) {
  return [...(view?.timelineEl?.querySelectorAll(SLACK_FILE_FOCUS_SELECTOR) || [])]
    .filter((control) => !control.hidden && control.getClientRects().length > 0);
}

export function focusAdjacentSlackTimelineControl(view, target, direction) {
  const current = target?.closest?.(SLACK_TIMELINE_FOCUS_SELECTOR);
  if (!current || !view?.timelineEl?.contains(current)) return false;
  const controls = slackTimelineControls(view);
  const index = controls.indexOf(current);
  if (index < 0) return false;
  const next = controls[index + direction];
  if (!next) return false;
  next.focus();
  return document.activeElement === next;
}

export function focusAdjacentSlackComposerControl(view, target, direction) {
  if (!view?.composerFormEl?.contains(target)) return false;
  const controls = [
    view.attachmentRemoveEl,
    view.attachButtonEl,
    view.composerEl,
    view.emojiButtonEl,
  ].filter((element) => element && !element.disabled && element.tabIndex >= 0);
  const index = controls.indexOf(target);
  if (index < 0) return false;
  const next = controls[index + direction];
  if (!next) return false;
  next.focus({ preventScroll: true });
  return document.activeElement === next;
}

export function switchFocusGroup() {
  messagesCtl.clearLocalMotionPrefix();
  leaveSlackInsertMode(slackMessagesState);
  const target = switchSlackFocusGroup(slackMessagesState);
  renderWindowFocus();
  if (target.group === "windows") {
    const view = slackMessagesState.viewsById[target.id];
    view?.element?.focus({ preventScroll: true });
    scheduleVisibleSlackRead(view, SLACK_READ_VISIBILITY_DELAY_MS, {
      forceProjection: true,
    });
  } else {
    navigationEl.focus({ preventScroll: true });
  }
}

export function openDestinationAsMaster(
  ref,
  { claimFocus = false, notificationAck = null, targetPageLimit = null, targetPermalink = null } = {},
) {
  const returnBox = slackMessagesState.navigation.activeBox;
  const returnRef = slackMessagesState.navigation.selectedRefByBox[returnBox];
  const canonical = validPersistedRef(ref);
  const result = openSlackRefAsMaster(slackMessagesState, slackTimelineRef(canonical));
  ensureViewRuntime(result.view);
  void loadConversationMetadata(result.view.ref.conversationId);
  const targetTs = canonical?.ts || null;
  if (!targetTs) cancelPendingMessageTarget(result.view);
  attachNotificationAck(result.view, notificationAck);
  setPendingTargetSource(result.view, targetTs, { targetPageLimit, targetPermalink });
  if (targetTs) {
    result.view.pendingTargetTs = targetTs;
    result.view.pendingResume = null;
  }
  rememberLastViewedRef(canonical || result.view.ref, { save: false });
  if (!claimFocus) focusSlackNavigation(slackMessagesState, returnBox, returnRef);
  renderWindowLayout();
  if (!targetTs) messagesCtl.restoreWindowMessageCursor(result.view, null, { followBottom: true });
  if (result.created) {
    Object.assign(
      result,
      messagesCtl.loadViewCacheFirst(result.view, {
        scrollToBottom: !result.view.pendingResume && !result.view.pendingTargetTs,
      }),
    );
  } else if (targetTs) {
    restoreExistingMessageTarget(result.view);
  }
  if (claimFocus) focusWindow(result.id);
  if (targetTs) rememberLastViewedRef(canonical, { save: false });
  savePreferences();
  return result;
}

export function openDestinationAsPeer(
  ref,
  { insert = false, notificationAck = null, targetPageLimit = null, targetPermalink = null } = {},
) {
  const canonical = validPersistedRef(ref);
  const result = insertSlackRefAfterRemembered(slackMessagesState, slackTimelineRef(canonical));
  ensureViewRuntime(result.view);
  void loadConversationMetadata(result.view.ref.conversationId);
  const targetTs = canonical?.ts || null;
  if (!targetTs) cancelPendingMessageTarget(result.view);
  attachNotificationAck(result.view, notificationAck);
  setPendingTargetSource(result.view, targetTs, { targetPageLimit, targetPermalink });
  if (targetTs) {
    result.view.pendingTargetTs = targetTs;
    result.view.pendingResume = null;
  }
  renderWindowLayout();
  if (!targetTs) messagesCtl.restoreWindowMessageCursor(result.view, null, { followBottom: true });
  if (result.created) {
    Object.assign(
      result,
      messagesCtl.loadViewCacheFirst(result.view, {
        scrollToBottom: !result.view.pendingResume && !result.view.pendingTargetTs,
      }),
    );
  } else if (targetTs) {
    restoreExistingMessageTarget(result.view);
  }
  focusWindow(result.id, { insert });
  if (targetTs) rememberLastViewedRef(canonical);
  return result;
}

export function closeMessageWindow(viewId) {
  const view = slackMessagesState.viewsById[viewId];
  if (!view) return;
  if (slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)) {
    messagesCtl.setMutation(
      view,
      "pending",
      "This window will remain open until Slack verifies the pending write.",
    );
    return;
  }
  hideSlackReactionTooltip();
  slackReactionPicker.closeIfTargetWithin(view.element);
  rememberViewDraft(view);
  rememberViewResumePosition(view, { save: false });
  // Capture a last scroll/paint synchronously before removing the DOM. The
  // debounced visibility callback may not have run yet.
  queueVisibleSlackRead(view);
  window.clearTimeout(view.readVisibilityTimer);
  view.readAckDetached = true;
  if (view.pendingReadTs) scheduleSlackReadFlush(view);
  window.clearTimeout(view.resumeSaveTimer);
  window.clearTimeout(view.mutationTimer);
  window.clearTimeout(view.staleRetryTimer);
  clearPendingFile(view, { render: false });
  const result = closeSlackWindow(slackMessagesState, viewId);
  view.element?.remove();
  renderWindowLayout();
  if (result.nextId && slackMessagesState.focusGroup === "windows") {
    focusWindow(result.nextId);
  } else if (!result.nextId) {
    focusNavigation();
  }
  savePreferencesSoon();
  announce("Message window closed");
}

function swapWindow(viewId) {
  const view = slackMessagesState.viewsById[viewId];
  if (!view) return;
  const target =
    viewId === slackMessagesState.windows.masterId
      ? slackMessagesState.viewsById[slackMessagesState.windows.orderedPeerIds[0]]
      : view;
  if (!target) {
    announce("No peer window to swap with");
    return;
  }
  const result = openSlackRefAsMaster(slackMessagesState, target.ref);
  renderWindowLayout();
  focusWindow(result.id);
  announce("Message window swapped");
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ focusNavigation, focusWindow, openDestinationAsMaster, renderWindow, renderWindowHeader, renderWindowLayout });
