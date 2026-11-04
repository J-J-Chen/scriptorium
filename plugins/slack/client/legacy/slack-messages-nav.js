// slack-messages-nav.js — the conversation navigation sidebar: destination
// metadata, mute/pin projection, the per-row level-menu controls, destination
// glyph/row painting, the navigation-box renderer, and keyboard box/row/boundary
// movement.

import { requestTimeAgo } from "/js/core/util.js";
import { channelNotifyLevel, conversationTakesNotifyLevel, setChannelLevel } from "./slack-channel-levels.js";
import { closeSlackLevelMenu, openSlackLevelMenu, reanchorSlackLevelMenu, slackLevelMenuKey } from "./slack-level-menu.js";
import { button, conversationsRefreshEl, navigationEl } from "./slack-messages-dom.js";
import { SLACK_NAVIGATION_BOXES, canonicalSlackRef, compareSlackLatestActivity, slackRefKey, slackRefsEqual } from "./slack-messages-model.js";
import { conversationForId, discoveredThread, isWake, messageForRef, safeAvatarUrl, slackAuthorDisplay, slackDirectoryUser, wakeForRef } from "./slack-messages-refs.js";
import { announce, publicErrorMessage } from "./slack-messages-runtime.js";
import { savePreferences, slackMessagesState, slackTimestampIso, validPersistedRef } from "./slack-messages-state.js";
import { removeWake, showWakeDialog } from "./slack-messages-wake.js";
import { slackNotifyLevelGlyph, slackNotifyLevelState, slackNotifyLevelTitle } from "./slack-notify-levels.js";
import { knownConversationActivityTs, knownThreadActivityTs } from "./slack-read-sync.js";
import { isFollowed, makeFollowControl } from "./slack-thread-follow.js";
import { loadConversations } from "./slack-messages-metadata.js";
import { messagesCtl, provideSlackMessagesCalls } from "./slack-messages-controller.js";

export function destinationMeta(ref, { titleOverride = null } = {}) {
  const canonical = canonicalSlackRef(ref);
  const conversation = conversationForId(canonical?.conversationId);
  if (!canonical) {
    return { title: "Unknown destination", context: "", meta: "", activityTs: null };
  }
  if (canonical.ts) {
    const message = messageForRef(canonical);
    const preview =
      message?.displayText || message?.text || `Message ${canonical.ts}`;
    const activityTs = message?.ts || canonical.ts;
    const activityAt = slackTimestampIso(activityTs);
    return {
      title: titleOverride || conversation?.title || canonical.conversationId,
      context: preview,
      meta: activityAt ? requestTimeAgo(activityAt) : canonical.ts,
      unreadCount: 0,
      kind: canonical.threadTs ? "thread-message" : "message",
      author: slackAuthorDisplay(message?.author).name,
      activityTs,
    };
  }
  if (!canonical.threadTs) {
    const activityTs = knownConversationActivityTs(conversation);
    const activityAt = slackTimestampIso(activityTs);
    return {
      title: titleOverride || conversation?.title || canonical.conversationId,
      context: conversation?.topic || conversation?.type?.replaceAll("_", " ") || "Channel",
      meta: activityAt ? requestTimeAgo(activityAt) : "",
      unreadCount: conversation?.unreadCount || 0,
      kind: conversation?.isIm ? "direct" : "channel",
      activityTs,
    };
  }
  const thread = discoveredThread(canonical);
  const root = thread?.root || null;
  const preview =
    root?.displayText || root?.text || thread?.preview || "Thread details load when opened";
  const activityTs = knownThreadActivityTs(thread);
  const activityAt = slackTimestampIso(activityTs);
  return {
    title: titleOverride || conversation?.title || canonical.conversationId,
    context: preview,
    meta: activityAt ? requestTimeAgo(activityAt) : `Thread ${canonical.threadTs}`,
    unreadCount: 0,
    kind: "thread",
    author: slackAuthorDisplay(root?.author).name,
    activityTs,
  };
}

/**
 * A muted channel is hidden from All, along with its threads — muting is meant to
 * get a channel out of the way, not just to silence it. An explicit attachment
 * wins over the mute: a pinned or watched destination stays visible.
 */
function hiddenByMute(ref) {
  if (slackMessagesState.showMutedDestinations) return false;
  const canonical = canonicalSlackRef(ref);
  if (!canonical?.conversationId) return false;
  if (channelNotifyLevel(canonical.conversationId) !== "muted") return false;
  // The row the cursor is ON also survives, dimmed. Otherwise a mouse mute would
  // immediately move selection and make its own row-level undo control vanish.
  // It disappears as soon as the cursor moves on.
  if (slackRefsEqual(canonical, slackMessagesState.navigation.selectedRefByBox.all)) {
    return false;
  }
  return !isPinned(ref) && !isWake(ref);
}

export function collectionRefs(box, { includeMuted = false } = {}) {
  if (box === "pinned") return slackMessagesState.pinnedRefs;
  if (box === "wake") {
    const seen = new Set();
    return slackMessagesState.wakes
      .map((wake) => validPersistedRef(wake.ref))
      .filter((ref) => {
        const key = slackRefKey(ref);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }
  // A Slack conversation listing cannot enumerate threads. Known threads are
  // discovered lazily from timelines the user actually opens. Slack only puts
  // subscribed threads in its Threads surface, so keep all discovery metadata
  // but include subscribed roots only in All. Directly opened and pinned thread
  // references remain available through their window or the Pinned collection.
  //
  // All is ONE FLAT list ordered purely by latest activity, newest first —
  // threads interleave with channels instead of hanging under their parent. A
  // thread is a destination in its own right, so a reply moves exactly one row
  // rather than hoisting a whole channel group. Channel rows therefore carry
  // only CHANNEL-level activity: folding a thread's activity back into its
  // parent would drag the channel up next to the thread row and rebuild the
  // grouped order by other means.
  const conversations = new Set([
    ...slackMessagesState.conversations.map((conversation) => conversation.id),
    ...slackMessagesState.conversationMetadataById.keys(),
  ]);
  const entries = [...conversations].map((id, stableIndex) => {
    const conversation = conversationForId(id);
    const ref = { conversationId: conversation.id, threadTs: null };
    return {
      ref,
      activityTs: knownConversationActivityTs(conversation),
      stableIndex,
      key: slackRefKey(ref),
    };
  });
  // One monotonic index space across both kinds, and slackRefKey for every
  // entry: compareSlackLatestActivity falls through to stableIndex and then to
  // `key` for entries with no known activity, so a thread numbered from 0
  // alongside a conversation numbered from 0 would tie and then compare a raw
  // channel id against a JSON ref string. Continuing the conversation space
  // also preserves the old behaviour that unknown-activity threads sink below
  // unknown-activity conversations (paginated conversation order still means
  // something; a thread with no known activity means nothing).
  let stableIndex = entries.length;
  for (const thread of slackMessagesState.discoveredThreads.values()) {
    const ref = canonicalSlackRef(thread.ref);
    if (
      !ref?.threadTs ||
      (
        thread.root?.threadSubscribed !== true &&
        thread.subscribedHint !== true &&
        thread.followed !== true &&
        !isFollowed(ref)
      )
    ) {
      continue;
    }
    entries.push({
      ref,
      activityTs: knownThreadActivityTs(thread),
      stableIndex,
      key: slackRefKey(ref),
    });
    stableIndex += 1;
  }
  entries.sort(compareSlackLatestActivity);
  const seen = new Set();
  return entries
    .map((entry) => entry.ref)
    .filter((ref) => {
      const key = slackRefKey(ref);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return includeMuted ? true : !hiddenByMute(ref);
    });
}

/** How many destinations All is currently hiding because their channel is muted. */
function mutedDestinationCount() {
  if (slackMessagesState.showMutedDestinations) return 0;
  return (
    collectionRefs("all", { includeMuted: true }).length - collectionRefs("all").length
  );
}

export function selectedRefForBox(box) {
  const refs = collectionRefs(box);
  const selected = slackMessagesState.navigation.selectedRefByBox[box];
  return refs.find((ref) => slackRefsEqual(ref, selected)) || refs[0] || null;
}

export function normalizeNavigationSelections() {
  for (const box of SLACK_NAVIGATION_BOXES) {
    slackMessagesState.navigation.selectedRefByBox[box] = selectedRefForBox(box);
  }
}

export function isPinned(ref) {
  return slackMessagesState.pinnedRefs.some((item) => slackRefsEqual(item, ref));
}

export function setPinned(ref, pinned) {
  const canonical = canonicalSlackRef(ref);
  if (!canonical) return false;
  const index = slackMessagesState.pinnedRefs.findIndex((item) =>
    slackRefsEqual(item, canonical),
  );
  if (!pinned && index >= 0) {
    slackMessagesState.pinnedRefs.splice(index, 1);
    announce(canonical.ts ? "Message unpinned" : "Destination unpinned");
  } else if (pinned && index < 0) {
    slackMessagesState.pinnedRefs.push(canonical);
    slackMessagesState.navigation.selectedRefByBox.pinned = canonical;
    announce(canonical.ts ? "Message pinned" : "Destination pinned");
  } else {
    return false;
  }
  normalizeNavigationSelections();
  savePreferences();
  renderNavigation();
  for (const view of Object.values(slackMessagesState.viewsById)) {
    messagesCtl.renderWindow(view, { restoreTop: view.timelineEl?.scrollTop ?? null });
  }
  return true;
}

export function togglePinned(ref) {
  return setPinned(ref, !isPinned(ref));
}

function navigationEmptyState(box) {
  const empty = document.createElement("div");
  empty.className = "slack-messages-nav-empty";
  if (box === "pinned") {
    empty.textContent = "Pin a message or destination to keep its reference here.";
  } else if (box === "wake") {
    if (slackMessagesState.wakesEnabled === false) {
      empty.textContent = "Wake tasks are disabled. Enable REPORT_VIEWER_TASKS to watch Slack updates.";
    } else if (slackMessagesState.wakesLoading) {
      empty.textContent = "Loading Slack Wakes…";
    } else if (slackMessagesState.wakesError) {
      empty.textContent = publicErrorMessage(
        slackMessagesState.wakesError,
        "Slack Wakes could not be loaded.",
      );
    } else {
      empty.textContent = "Wake a message or thread to watch it for updates.";
    }
  } else if (slackMessagesState.statusError) {
    empty.textContent = publicErrorMessage(slackMessagesState.statusError);
  } else if (slackMessagesState.status?.configured === false) {
    empty.textContent = "Connect Slack from the existing top-bar Slack control to browse messages.";
  } else if (slackMessagesState.conversationsError) {
    empty.textContent = publicErrorMessage(slackMessagesState.conversationsError);
  } else if (slackMessagesState.conversationsLoading) {
    empty.textContent = "Loading conversations…";
  } else {
    empty.textContent = "No accessible conversations were returned by Slack.";
  }
  return empty;
}

/** Find a row's level control, scoped to the box the menu was opened from. */
function slackLevelControlFor(conversationId, box = null) {
  const selector = `.slack-messages-row-level[data-conversation-id="${CSS.escape(
    conversationId,
  )}"]`;
  // Box-scoped first: the same channel can have a row in Pinned AND in All, and
  // a document-order lookup would always bind to Pinned (it comes first in the
  // markup) — moving an open menu to a row the user never touched.
  return (
    (box && navigationEl.querySelector(`[data-message-list="${box}"] ${selector}`)) ||
    navigationEl.querySelector(selector) ||
    null
  );
}

function openChannelLevelMenu(anchor, box, conversationId, name) {
  openSlackLevelMenu(anchor, {
    key: `${box}:${conversationId}`,
    id: conversationId,
    name,
    level: channelNotifyLevel(conversationId),
    onPick: (level) => void setChannelLevel({ id: conversationId, name, level }),
    reanchor: (session) => slackLevelControlFor(session.id, box),
  });
}

/**
 * A DM's icon is the peer's Slack profile picture. The backend rides the peer's
 * avatar along on the conversation (resolved during the listing); the directory
 * (loaded for mentions/reactions) is a fallback for peers the listing hadn't
 * resolved yet. Channels and group DMs have no single pfp — null keeps the
 * symbolic glyph.
 */
function conversationAvatarUrl(conversation) {
  if (!conversation?.isIm) return null;
  const direct = safeAvatarUrl(conversation.avatarUrl);
  if (direct) return direct;
  return safeAvatarUrl(slackDirectoryUser(conversation.peerUserId)?.avatarUrl);
}

/**
 * Paint a destination glyph — the person's avatar for a DM's own row/header,
 * the symbolic glyph (↳ thread · message @ direct # channel) otherwise. Shared
 * by the nav rows and the window header so both surfaces read identically.
 */
export function paintDestinationGlyph(glyphEl, ref, meta) {
  const textGlyph = ref?.threadTs ? "↳" : ref?.ts ? "·" : meta.kind === "direct" ? "@" : "#";
  // Only a DM's OWN row (not a thread/message within it) takes the pfp.
  const avatarUrl =
    ref && !ref.threadTs && !ref.ts && meta.kind === "direct"
      ? conversationAvatarUrl(conversationForId(canonicalSlackRef(ref)?.conversationId))
      : null;
  // Idempotent by target: the window header reuses ONE persistent glyph element
  // across every repaint (poll tick, timeline update, wake pass), unlike nav
  // rows which are rebuilt fresh each render. Repaint only on an actual change,
  // so a valid avatar isn't torn down and re-decoded each poll and a dead URL
  // (kept in dataset even after it fell back) doesn't re-insert+re-fail into a
  // box↔@ shimmer. Fresh nav spans have no dataset, so they always paint.
  const desired = avatarUrl ? `img:${avatarUrl}` : `text:${textGlyph}`;
  if (glyphEl.dataset.glyph === desired) return;
  glyphEl.dataset.glyph = desired;
  if (avatarUrl) {
    const image = document.createElement("img");
    image.src = avatarUrl;
    image.alt = "";
    image.loading = "lazy";
    // A dead/expired pfp URL falls back to the glyph, not a broken image. Guard
    // against a LATE error from an img a newer paint already replaced: removing
    // an img from the DOM doesn't abort its in-flight load, so its error would
    // otherwise wipe the freshly-painted valid avatar on this shared element.
    image.addEventListener(
      "error",
      () => {
        if (image.parentNode !== glyphEl) return;
        glyphEl.classList.remove("has-avatar");
        glyphEl.textContent = textGlyph;
      },
      { once: true },
    );
    glyphEl.classList.add("has-avatar");
    glyphEl.replaceChildren(image);
  } else {
    glyphEl.classList.remove("has-avatar");
    glyphEl.textContent = textGlyph;
  }
}

function renderDestinationRow(box, ref) {
  const pinned = isPinned(ref);
  const wake = isWake(ref);
  const wakeEntry = box === "wake" ? wakeForRef(ref) : null;
  const meta = destinationMeta(ref, { titleOverride: wakeEntry?.title || null });
  const selected = slackRefsEqual(
    ref,
    slackMessagesState.navigation.selectedRefByBox[box],
  );
  const row = document.createElement("div");
  row.className = "slack-messages-nav-row";
  row.dataset.refKey = slackRefKey(ref);
  // The raw activity ts All sorted on. Published so the ordering invariant is
  // observable (probes assert it directly) instead of inferred from "N days ago".
  if (meta.activityTs) row.dataset.activityTs = meta.activityTs;
  if (wakeEntry?.id) row.dataset.wakeId = wakeEntry.id;
  row.setAttribute("role", "option");
  row.setAttribute("aria-selected", String(selected));
  row.classList.toggle("is-selected", selected);
  row.classList.toggle("is-pinned", pinned);
  row.classList.toggle("is-wake", wake);
  // All is flat and time-ordered, so a thread row can sit anywhere relative to
  // its channel. It needs to read as a thread on its own.
  row.classList.toggle("is-thread", Boolean(ref.threadTs));
  // Muted rows are normally hidden; when revealed (or pinned/watched through the
  // mute) they must still read as muted.
  row.classList.toggle(
    "is-muted",
    channelNotifyLevel(canonicalSlackRef(ref)?.conversationId) === "muted",
  );

  const openButton = button("", "slack-messages-destination", `Open ${meta.title}`);
  const glyph = document.createElement("span");
  glyph.className = "slack-messages-destination-glyph";
  paintDestinationGlyph(glyph, ref, meta);

  const copy = document.createElement("span");
  copy.className = "slack-messages-destination-copy";
  const title = document.createElement("span");
  title.className = "slack-messages-destination-title";
  title.textContent = meta.title;
  const context = document.createElement("span");
  context.className = "slack-messages-destination-context";
  context.textContent = [meta.author, meta.context].filter(Boolean).join(" · ");
  copy.append(title, context);

  const trailing = document.createElement("span");
  trailing.className = "slack-messages-destination-trailing";
  if (meta.unreadCount) {
    const unread = document.createElement("span");
    unread.className = "slack-messages-destination-unread";
    unread.textContent = String(meta.unreadCount);
    unread.title = `${meta.unreadCount} unread`;
    trailing.append(unread);
  }
  if (meta.meta) {
    const time = document.createElement("span");
    time.textContent = meta.meta;
    trailing.append(time);
  }
  openButton.append(glyph, copy, trailing);
  openButton.addEventListener("click", () => {
    messagesCtl.focusNavigation(box, ref);
    messagesCtl.openDestinationAsMaster(ref, { claimFocus: false });
  });

  // Notification level: channels only, and only on the channel's own row (a
  // thread row would be claiming to control a property it does not own). Every
  // other row still gets the slot, so the pin column stays aligned down the list.
  const levelTarget =
    !ref.threadTs && !ref.ts && conversationTakesNotifyLevel(ref.conversationId)
      ? ref.conversationId
      : null;
  let levelSlot;
  if (levelTarget) {
    const level = channelNotifyLevel(levelTarget);
    levelSlot = button(
      slackNotifyLevelGlyph(level),
      `slack-messages-row-level is-${slackNotifyLevelState(level)}`,
      `${slackNotifyLevelTitle(level)} — click to change`,
    );
    levelSlot.dataset.conversationId = levelTarget;
    levelSlot.setAttribute("aria-haspopup", "menu");
    levelSlot.setAttribute("aria-expanded", "false");
    levelSlot.dataset.messageBox = box;
    const channelName = conversationForId(levelTarget)?.name || "";
    levelSlot.addEventListener("click", () => {
      // The key is per-CONTROL, not per-channel: the same channel can have a row
      // in Pinned and in All, and only the one clicked should open.
      if (slackLevelMenuKey() === `${box}:${levelTarget}`) closeSlackLevelMenu();
      else openChannelLevelMenu(levelSlot, box, levelTarget, channelName);
    });
  } else {
    // A thread row can't take a channel level; it gets the Follow toggle in the
    // same column instead, so the wake/pin columns stay aligned down the list.
    // Everything else (DMs, group DMs) gets an inert slot.
    const follow = ref.threadTs && !ref.ts ? makeFollowControl(ref, { glyph: true }) : null;
    if (follow) {
      levelSlot = follow;
    } else {
      levelSlot = document.createElement("span");
      levelSlot.className = "slack-messages-row-level-slot";
      levelSlot.setAttribute("aria-hidden", "true");
    }
  }

  // Wake toggle, the row-level peer of pin. Present on EVERY row so the columns
  // stay aligned: a channel/DM ref wakes on new top-level messages, a thread ref
  // on thread updates, a message ref (Wake box) on that message.
  const wakesDisabled = slackMessagesState.wakesEnabled === false;
  const wakeButton = button(wake ? "◉" : "○", "slack-messages-row-wake");
  wakeButton.title = wake
    ? "Remove from Wake"
    : wakesDisabled
      ? "Wake tasks are disabled"
      : ref.threadTs
        ? "Wake on updates to this thread"
        : ref.ts
          ? "Wake on updates to this message"
          : "Wake on new messages here";
  wakeButton.setAttribute("aria-label", wakeButton.title);
  wakeButton.setAttribute("aria-pressed", String(wake));
  wakeButton.classList.toggle("is-wake", wake);
  wakeButton.disabled = wakesDisabled || slackMessagesState.pendingWakeRefs.has(slackRefKey(ref));
  wakeButton.addEventListener("click", () => {
    if (wake) removeWake(ref);
    else showWakeDialog(ref, { message: messageForRef(ref) });
  });

  const pin = button(pinned ? "◆" : "◇", "slack-messages-row-pin");
  pin.title = pinned ? "Unpin destination" : "Pin destination";
  pin.setAttribute("aria-label", pin.title);
  pin.classList.toggle("is-pinned", pinned);
  pin.addEventListener("click", () => togglePinned(ref));
  row.append(openButton, levelSlot, wakeButton, pin);
  return row;
}

function captureNavigationScrollAnchor(listEl) {
  if (listEl.scrollTop <= 0) return null;
  const listRect = listEl.getBoundingClientRect();
  const row = [...listEl.querySelectorAll(".slack-messages-nav-row")]
    .find((candidate) => candidate.getBoundingClientRect().bottom > listRect.top);
  if (!row?.dataset.refKey) return null;
  return {
    refKey: row.dataset.refKey,
    relativeTop: row.getBoundingClientRect().top - listRect.top,
  };
}

function restoreNavigationScroll(listEl, previousScrollTop, anchor) {
  listEl.scrollTop = previousScrollTop;
  if (!anchor) return;
  const row = [...listEl.querySelectorAll(".slack-messages-nav-row")]
    .find((candidate) => candidate.dataset.refKey === anchor.refKey);
  if (!row) return;
  const relativeTop = row.getBoundingClientRect().top - listEl.getBoundingClientRect().top;
  listEl.scrollTop += relativeTop - anchor.relativeTop;
}

function renderNavigationBox(box) {
  const boxEl = navigationEl.querySelector(`[data-message-box="${box}"]`);
  const listEl = navigationEl.querySelector(`[data-message-list="${box}"]`);
  const countEl = navigationEl.querySelector(`[data-message-count="${box}"]`);
  const previousScrollTop = listEl.scrollTop;
  const scrollAnchor = captureNavigationScrollAnchor(listEl);
  const refs = collectionRefs(box);
  countEl.textContent = refs.length ? String(refs.length) : "";
  listEl.replaceChildren();
  if (box === "all" && slackMessagesState.identityChanging) {
    const identity = document.createElement("div");
    identity.className = "slack-messages-identity-state";
    identity.textContent = "Slack identity changed. Reloading safely under the new connection…";
    listEl.append(identity);
  }
  if (!refs.length) {
    listEl.append(navigationEmptyState(box));
  } else {
    const fragment = document.createDocumentFragment();
    refs.forEach((ref) => fragment.append(renderDestinationRow(box, ref)));
    listEl.append(fragment);
  }

  if (box === "all") {
    // Muting hides a channel and its threads. The count stays visible so a muted
    // channel is never unreachable — this is how you get back to it to unmute.
    const mutedCount = mutedDestinationCount();
    if (mutedCount > 0 || slackMessagesState.showMutedDestinations) {
      const toggle = button(
        slackMessagesState.showMutedDestinations
          ? "Hide muted channels"
          : `${mutedCount} muted`,
        "slack-messages-muted-toggle",
        slackMessagesState.showMutedDestinations
          ? "Hide muted channels again"
          : "Show muted channels so their level can be changed",
      );
      toggle.setAttribute("aria-pressed", String(slackMessagesState.showMutedDestinations));
      toggle.addEventListener("click", () => {
        slackMessagesState.showMutedDestinations = !slackMessagesState.showMutedDestinations;
        normalizeNavigationSelections();
        renderNavigation();
      });
      listEl.append(toggle);
    }
    if (slackMessagesState.conversationsError && refs.length) {
      const error = document.createElement("div");
      error.className = "slack-messages-nav-inline-error";
      error.textContent = publicErrorMessage(slackMessagesState.conversationsError);
      listEl.append(error);
    }
    if (slackMessagesState.nextConversationCursor) {
      const more = button(
        slackMessagesState.conversationsLoading ? "Loading…" : "Load more conversations",
        "slack-messages-load-more",
      );
      more.disabled =
        slackMessagesState.conversationsLoading ||
        slackMessagesState.pendingConversationWrites.size > 0;
      more.addEventListener("click", () => loadConversations());
      listEl.append(more);
    }
  }
  boxEl.classList.toggle("is-current-box", box === slackMessagesState.navigation.activeBox);
  boxEl.classList.toggle(
    "is-active-focus",
    slackMessagesState.focusGroup === "navigation" &&
      box === slackMessagesState.navigation.activeBox,
  );
  boxEl.classList.toggle(
    "is-remembered-focus",
    slackMessagesState.focusGroup !== "navigation" &&
      box === slackMessagesState.navigation.activeBox,
  );
  restoreNavigationScroll(listEl, previousScrollTop, scrollAnchor);
}

export function renderNavigation() {
  const writesPending = slackMessagesState.pendingConversationWrites.size > 0;
  conversationsRefreshEl.disabled =
    writesPending || slackMessagesState.conversationsLoading || slackMessagesState.identityChanging;
  normalizeNavigationSelections();
  for (const box of SLACK_NAVIGATION_BOXES) renderNavigationBox(box);
  // Rows are replaced wholesale, so an open level menu has just lost its anchor.
  reanchorSlackLevelMenu();
}

export function moveNavigationBox(delta) {
  const current = SLACK_NAVIGATION_BOXES.indexOf(slackMessagesState.navigation.activeBox);
  const next = (current + delta + SLACK_NAVIGATION_BOXES.length) % SLACK_NAVIGATION_BOXES.length;
  messagesCtl.focusNavigation(SLACK_NAVIGATION_BOXES[next]);
}

export function moveNavigationRow(delta) {
  const box = slackMessagesState.navigation.activeBox;
  const refs = collectionRefs(box);
  if (!refs.length) return;
  const selected = selectedRefForBox(box);
  const current = Math.max(0, refs.findIndex((ref) => slackRefsEqual(ref, selected)));
  const next = Math.max(0, Math.min(refs.length - 1, current + delta));
  messagesCtl.focusNavigation(box, refs[next]);
  navigationEl
    .querySelector(`[data-message-list="${box}"] .slack-messages-nav-row.is-selected`)
    ?.scrollIntoView({ block: "nearest" });
}

export function moveNavigationToBoundary(boundary) {
  const box = slackMessagesState.navigation.activeBox;
  const refs = collectionRefs(box);
  if (!refs.length) return;
  const targetIndex = boundary === "last" ? refs.length - 1 : 0;
  messagesCtl.focusNavigation(box, refs[targetIndex]);
  navigationEl
    .querySelector(`[data-message-list="${box}"] .slack-messages-nav-row.is-selected`)
    ?.scrollIntoView({ block: "nearest" });
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ destinationMeta, normalizeNavigationSelections, renderNavigation });
