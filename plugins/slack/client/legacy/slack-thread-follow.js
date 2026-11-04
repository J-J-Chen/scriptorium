// @ts-check
// slack-thread-follow.js — per-thread follow (subscribe/unsubscribe) state and
// the follow control, plus the cross-tab follow-changed listener.

import { announce, api, publicErrorMessage } from "./slack-messages-runtime.js";
import { button } from "./slack-messages-dom.js";
import { canonicalSlackRef, slackRefKey } from "./slack-messages-model.js";
import { slackMessagesState } from "./slack-messages-state.js";
import { messagesCtl } from "./slack-messages-controller.js";

/** The canonical thread ref ({conversationId, threadTs}) to follow, or null. */
export function followableThreadRef(ref) {
  const canonical = canonicalSlackRef(ref);
  if (!canonical?.threadTs) return null;
  return canonicalSlackRef({
    conversationId: canonical.conversationId,
    threadTs: canonical.threadTs,
  });
}

export function isFollowed(ref) {
  const threadRef = followableThreadRef(ref);
  return Boolean(threadRef && slackMessagesState.threadSubscriptions.has(slackRefKey(threadRef)));
}

/** Repaint every surface that shows follow state: nav rows and open windows. */
function repaintFollowSurfaces() {
  messagesCtl.renderNavigation();
  for (const view of Object.values(slackMessagesState.viewsById)) {
    messagesCtl.renderWindow(view, { restoreTop: view.timelineEl?.scrollTop ?? null });
  }
}

/**
 * Optimistic like setChannelLevel: patch the projection, repaint, persist.
 * A rejected write rolls back so the toggle can't lie about what is followed.
 */
export async function setFollowed(ref, followed) {
  const threadRef = followableThreadRef(ref);
  if (!threadRef?.threadTs) {
    announce("Follow applies to threads only — open or select a thread first");
    return false;
  }
  const key = slackRefKey(threadRef);
  // Ignore a toggle while a write for the same thread is already in flight — the
  // keyboard path (f/F) bypasses the button's disabled state, so without this a
  // fast f-then-F could launch two overlapping writes whose out-of-order
  // resolution leaves the projection disagreeing with the server (like the wake
  // setters' pendingWakeRefs guard).
  if (slackMessagesState.pendingThreadFollowRefs.has(key)) return false;
  const was = slackMessagesState.threadSubscriptions.has(key);
  if (was === followed) return false;
  slackMessagesState.pendingThreadFollowRefs.add(key);
  if (followed) slackMessagesState.threadSubscriptions.add(key);
  else slackMessagesState.threadSubscriptions.delete(key);
  announce(followed ? "Following thread — every reply will notify you" : "Unfollowed thread");
  repaintFollowSurfaces();
  try {
    const result = await api.setThreadSubscription({
      conversationId: threadRef.conversationId,
      threadTs: threadRef.threadTs,
      name: messagesCtl.destinationMeta(threadRef)?.title || "",
      followed,
    });
    // A follow stands even when its Slack side failed; say what didn't happen.
    // (An unfollow Slack couldn't confirm fails as a whole: the catch below.)
    if (followed && result?.slack?.ok === false) {
      const code = typeof result.slack.code === "string" ? result.slack.code : "unknown";
      announce(
        result.slack.outcome === "unconfirmed"
          ? `Following here; Slack's subscription is unconfirmed (${code})`
          : `Following here, but Slack didn't subscribe the thread (${code}): reads elsewhere won't clear it`,
      );
    }
  } catch (error) {
    if (was) slackMessagesState.threadSubscriptions.add(key);
    else slackMessagesState.threadSubscriptions.delete(key);
    announce(publicErrorMessage(error, "Thread follow could not be saved."));
    return false;
  } finally {
    // Clear the pending flag THEN repaint, so the control re-enables after a
    // successful toggle (the pending flag disables it during the await, and the
    // self-originated cross-tab event below is ignored by our own listener).
    slackMessagesState.pendingThreadFollowRefs.delete(key);
    repaintFollowSurfaces();
  }
  window.dispatchEvent(
    new CustomEvent("slack:thread-follow-changed", {
      detail: { key, followed, origin: "messages" },
    }),
  );
  return true;
}

export function toggleFollowed(ref) {
  return setFollowed(ref, !isFollowed(ref));
}

export async function loadThreadSubscriptions() {
  try {
    const payload = await api.threadSubscriptions();
    const set = new Set();
    for (const thread of Array.isArray(payload?.threads) ? payload.threads : []) {
      const ref = canonicalSlackRef({
        conversationId: thread?.conversationId,
        threadTs: thread?.threadTs,
      });
      const key = ref?.threadTs ? slackRefKey(ref) : null;
      if (key) set.add(key);
    }
    slackMessagesState.threadSubscriptions = set;
  } catch {
    // Fail open: no follow state rather than a broken page.
  }
}

/** Adopt a follow toggled in ANOTHER tab of this app. */
function applyExternalThreadFollow(event) {
  if (event?.detail?.origin === "messages") return; // our own write already applied
  const key = typeof event?.detail?.key === "string" ? event.detail.key : "";
  if (!key) return;
  if (event.detail.followed) slackMessagesState.threadSubscriptions.add(key);
  else slackMessagesState.threadSubscriptions.delete(key);
  if (!slackMessagesState.open) return;
  repaintFollowSurfaces();
}

/**
 * A Follow toggle for a thread ref. `glyph` renders the compact ★/☆ used in the
 * narrow nav column; otherwise a "Follow"/"Following" text button for the window
 * header and thread-summary row. Returns null for a non-thread ref.
 */
export function makeFollowControl(ref, { glyph = false, className = "" } = {}) {
  const threadRef = followableThreadRef(ref);
  if (!threadRef) return null;
  const followed = isFollowed(threadRef);
  const pending = slackMessagesState.pendingThreadFollowRefs.has(slackRefKey(threadRef));
  const label = glyph ? (followed ? "★" : "☆") : followed ? "Following" : "Follow";
  const control = button(label, className || (glyph ? "slack-messages-row-follow" : "slack-message-follow"));
  control.title = followed
    ? "Following this thread — every reply notifies you (click to stop)"
    : "Follow this thread — get notified on every reply, here and in Slack";
  control.setAttribute("aria-label", control.title);
  control.setAttribute("aria-pressed", String(followed));
  control.classList.toggle("is-followed", followed);
  control.disabled = pending;
  control.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleFollowed(threadRef);
  });
  return control;
}

export function initSlackThreadFollow() {
  window.addEventListener("slack:thread-follow-changed", applyExternalThreadFollow);
}
