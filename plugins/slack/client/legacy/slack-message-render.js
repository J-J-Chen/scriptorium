// slack-message-render.js — the timeline render layer: shared-message rendering,
// thread-reply context, the per-message renderer, the timeline renderer, and the
// mutation/write-pending painters (renderMutation/setMutation). The NON_REPLYABLE
// subtypes + thread-reply grapheme constants live here.

import { announce, publicErrorMessage } from "./slack-messages-runtime.js";
import { attachSlackReactionTooltip, hideSlackReactionTooltip } from "./slack-reaction-tooltip.js";
import { button } from "./slack-messages-dom.js";
import {
  discoveredThread,
  isWake,
  messageSlackRef,
  slackAuthorDisplay,
  slackMessageAppDisplay,
  slackMessageAppTarget,
  slackMessageWebUrl,
  slackTimelineSlackLink,
  slackWorkspaceOrigin,
  safeAvatarUrl,
} from "./slack-messages-refs.js";
import { openInSlackApp, slackAppLinkClick, slackPermalinkTarget } from "./slack-app-open.js";
import { focusSlackWindow, slackRefKey } from "./slack-messages-model.js";
import { makeFollowControl } from "./slack-thread-follow.js";
import { removeWake, showWakeDialog } from "./slack-messages-wake.js";
import { renderMessageFiles } from "./slack-message-attachments.js";
import { pluginHost } from "/js/core/plugin-host.js";
import { requestTimestamp } from "/js/core/util.js";
import { showReactionPicker } from "./slack-composer.js";
import { initials, slackLinkedTextParts } from "/js/slack-message-text.js";
import { TARGET_MAX_PAGES, slackMessagesState, validPersistedRef } from "./slack-messages-state.js";
import { selectWindowMessage } from "./slack-messages-keys.js";
import { isPinned, renderNavigation, togglePinned } from "./slack-messages-nav.js";
import { cancelPendingViewResume, focusWindow, openDestinationAsPeer, renderWindow } from "./slack-messages-window.js";
import { scheduleSlackMessagesActivityRefresh, slackActivityRefreshChangedConversations, slackActivityRefreshFull } from "./slack-messages-activity.js";
import { changeReaction, loadOlderMessages, loadView, rememberThread } from "./slack-messages-timeline.js";
import { beginMessageEdit, canEditSlackMessage, renderMessageEdit } from "./slack-message-edit.js";
import { provideSlackMessagesCalls } from "./slack-messages-controller.js";

const NON_REPLYABLE_MESSAGE_SUBTYPES = new Set(["channel_join", "channel_leave"]);

const MAX_THREAD_REPLY_CONTEXT_GRAPHEMES = 160;

const THREAD_REPLY_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, {
  granularity: "grapheme",
});

function avatarClass(name) {
  let hash = 0;
  for (const char of String(name || "")) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `is-tone-${hash % 6}`;
}

// Inline-style flags map to the same semantic tags Slack uses. The order is
// fixed (outermost → innermost) so adjacent runs that share an outer style reuse
// its element via the common-prefix logic below.
const SLACK_STYLE_ELEMENTS = Object.freeze([
  ["bold", "strong", ""],
  ["italic", "em", ""],
  ["strike", "s", ""],
  ["code", "code", "slack-message-code"],
]);

// The container chain (outer → inner) a run must live inside: its block segment,
// then link, then mention, then inline-style wrappers. Each entry carries a
// stable `key` (so an adjacent run reuses the identical open container) and a
// `make` that builds `{ el, contentEl }` — contentEl is where children go, which
// differs from el only for <pre><code>.
function slackRunContainerChain(part, mentionKey) {
  const chain = [];
  if (part.segment) {
    const segment = part.segment;
    chain.push({
      key: `seg:${segment.start}:${segment.type}`,
      make: () => {
        if (segment.type === "pre") {
          const pre = document.createElement("pre");
          pre.className = "slack-message-pre";
          const code = document.createElement("code");
          pre.append(code);
          return { el: pre, contentEl: code };
        }
        const quote = document.createElement("blockquote");
        quote.className = "slack-message-quote";
        return { el: quote, contentEl: quote };
      },
    });
  }
  if (part.linkUrl) {
    chain.push({
      key: `link:${part.linkUrl}`,
      make: () => {
        const link = document.createElement("a");
        link.className = "slack-message-link";
        link.href = part.linkUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        // A permalink into this workspace opens in the reader (the row's
        // openSlackLinkInReader), a link a plugin takes its plugin's way
        // (openLinkThroughPlugin: the notion plugin's Notion app); any other
        // link stays a plain new-tab link.
        return { el: link, contentEl: link };
      },
    });
  }
  if (part.mention) {
    const mention = part.mention;
    chain.push({
      key: mentionKey,
      make: () => {
        const span = document.createElement("span");
        span.className = "slack-message-mention";
        span.classList.toggle(
          "is-mine",
          mention.kind === "user" && mention.id === slackMessagesState.status?.viewer?.id,
        );
        span.dataset.mentionKind = mention.kind;
        span.dataset.mentionId = mention.id;
        return { el: span, contentEl: span };
      },
    });
  }
  if (part.style) {
    for (const [flag, tag, className] of SLACK_STYLE_ELEMENTS) {
      if (!part.style[flag]) continue;
      chain.push({
        key: `style:${flag}`,
        make: () => {
          const el = document.createElement(tag);
          if (className) el.className = className;
          return { el, contentEl: el };
        },
      });
    }
  }
  return chain;
}

function slackRunLeaf(part) {
  if (part.type === "text") return document.createTextNode(part.text);
  const image = document.createElement("img");
  image.className = "slack-inline-emoji";
  image.src = part.url;
  image.alt = part.text;
  image.title = part.text;
  image.loading = "lazy";
  return image;
}

function appendSlackText(
  element,
  value,
  displayLinks = [],
  displayMentions = [],
  displayStyles = [],
  displaySegments = [],
) {
  const fragment = document.createDocumentFragment();
  // A stack of open containers, root first. Each run computes its desired chain,
  // reuses the longest matching prefix of open containers, closes the rest, opens
  // what remains, then drops its leaf into the innermost container.
  const stack = [{ key: "root", contentEl: fragment }];
  // Each distinct mention-range descriptor object gets its own container key, so
  // two adjacent mentions of the same person render as two separate chips.
  const mentionKeys = new Map();
  for (const part of slackLinkedTextParts(
    value,
    slackMessagesState.directory,
    displayLinks,
    displayMentions,
    displayStyles,
    displaySegments,
  )) {
    let mentionKey = null;
    if (part.mention) {
      if (!mentionKeys.has(part.mention)) {
        mentionKeys.set(part.mention, `mention:${mentionKeys.size}`);
      }
      mentionKey = mentionKeys.get(part.mention);
    }
    const chain = slackRunContainerChain(part, mentionKey);
    let keep = 1;
    while (
      keep < stack.length &&
      keep - 1 < chain.length &&
      stack[keep].key === chain[keep - 1].key
    ) {
      keep += 1;
    }
    stack.length = keep;
    for (let index = keep - 1; index < chain.length; index += 1) {
      const { el, contentEl } = chain[index].make();
      stack[stack.length - 1].contentEl.append(el);
      stack.push({ key: chain[index].key, contentEl });
    }
    stack[stack.length - 1].contentEl.append(slackRunLeaf(part));
  }
  element.replaceChildren(fragment);
}

function renderSharedMessage(sharedMessage) {
  const card = document.createElement("blockquote");
  card.className = `slack-message-shared${sharedMessage?.isPrivate === true ? " is-private" : ""}`;

  const header = document.createElement("div");
  header.className = "slack-message-shared-header";
  const sharedAuthor = slackAuthorDisplay(sharedMessage?.author);
  const avatar = document.createElement("span");
  avatar.className = `slack-message-shared-avatar ${avatarClass(sharedAuthor.name)}`;
  const avatarUrl = safeAvatarUrl(sharedAuthor.avatarUrl);
  if (avatarUrl) {
    const image = document.createElement("img");
    image.src = avatarUrl;
    image.alt = "";
    image.loading = "lazy";
    avatar.append(image);
  } else {
    avatar.textContent = initials(sharedAuthor.name);
  }

  const meta = document.createElement("div");
  meta.className = "slack-message-shared-meta";
  const identity = document.createElement("div");
  identity.className = "slack-message-shared-identity";
  const author = document.createElement("span");
  author.className = "slack-message-shared-author";
  author.textContent = sharedAuthor.name || "Unknown user";
  identity.append(author);
  const formatted = requestTimestamp(sharedMessage?.createdAt);
  if (formatted.short || sharedMessage?.createdAt) {
    const timestamp = document.createElement("time");
    timestamp.className = "slack-message-shared-time";
    timestamp.textContent = formatted.short || "";
    timestamp.dateTime = sharedMessage.createdAt || "";
    timestamp.title = formatted.full || sharedMessage.createdAt || "";
    identity.append(timestamp);
  }
  meta.append(identity);

  const sourceLabel =
    typeof sharedMessage?.sourceLabel === "string" && sharedMessage.sourceLabel.trim()
      ? sharedMessage.sourceLabel.trim()
      : sharedMessage?.isPrivate === true
        ? "Private conversation"
        : "Slack conversation";
  const sourceUrl = slackMessageWebUrl(
    { ref: { conversationId: sharedMessage?.channelId } },
    sharedMessage,
  );
  const source = document.createElement(sourceUrl ? "a" : "span");
  source.className = "slack-message-shared-source";
  const privatePrefix =
    sharedMessage?.isPrivate === true && !/\bprivate\b/i.test(sourceLabel)
      ? "Private · "
      : "";
  source.textContent = `${privatePrefix}${sourceLabel}`;
  if (sourceUrl) {
    source.href = sourceUrl;
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    // The row's openSlackLinkInReader opens it here; its href is the new tab.
    source.title = "Open the shared message";
  }
  meta.append(source);
  header.append(avatar, meta);

  const text = document.createElement("div");
  text.className = "slack-message-shared-text";
  appendSlackText(
    text,
    sharedMessage?.displayText || sharedMessage?.text || "Shared message",
    sharedMessage?.displayLinks,
    sharedMessage?.displayMentions,
    sharedMessage?.displayStyles,
    sharedMessage?.displaySegments,
  );
  card.append(header, text);
  if (sharedMessage?.textTruncated === true) {
    const truncated = document.createElement("div");
    truncated.className = "slack-message-shared-truncated";
    truncated.textContent = "Shared message was truncated by the local text limit.";
    card.append(truncated);
  }
  return card;
}

function renderSharedMessages(message) {
  const sharedMessages = Array.isArray(message?.sharedMessages)
    ? message.sharedMessages.filter((sharedMessage) =>
        sharedMessage && typeof sharedMessage === "object")
    : [];
  if (!sharedMessages.length && message?.sharedMessagesTruncated !== true) return null;
  const host = document.createElement("div");
  host.className = "slack-message-shared-list";
  host.setAttribute(
    "aria-label",
    `${sharedMessages.length} shared ${sharedMessages.length === 1 ? "message" : "messages"}`,
  );
  for (const sharedMessage of sharedMessages) host.append(renderSharedMessage(sharedMessage));
  if (message?.sharedMessagesTruncated === true) {
    const truncated = document.createElement("div");
    truncated.className = "slack-message-shared-list-truncated";
    truncated.textContent = "Some shared messages were omitted by the local preview limit.";
    host.append(truncated);
  }
  return host;
}

function channelThreadReplyRef(view, message) {
  const threadTs = message?.threadTs;
  if (
    view?.ref?.threadTs ||
    !/^\d{1,13}\.\d{1,9}$/.test(threadTs || "") ||
    threadTs === message?.ts
  ) {
    return null;
  }
  return { conversationId: view.ref.conversationId, threadTs };
}

function compactThreadReplyContext(value) {
  const compact = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  const graphemes = [...THREAD_REPLY_GRAPHEME_SEGMENTER.segment(compact)]
    .map((entry) => entry.segment);
  if (graphemes.length <= MAX_THREAD_REPLY_CONTEXT_GRAPHEMES) return compact;
  return `${graphemes
    .slice(0, MAX_THREAD_REPLY_CONTEXT_GRAPHEMES - 1)
    .join("")
    .trimEnd()}…`;
}

function describeParentThread(view, message, ref) {
  const remembered = discoveredThread(ref);
  const embeddedRoot = message?.threadRoot?.ts === ref.threadTs
    ? message.threadRoot
    : null;
  const root =
    view.messages.find((candidate) => candidate.ts === ref.threadTs) ||
    remembered?.root ||
    embeddedRoot ||
    null;
  const author = slackAuthorDisplay(root?.author).name;
  const preview = root?.displayText || root?.text || remembered?.preview || "";
  return {
    root,
    description: compactThreadReplyContext(
      [author, preview].filter(Boolean).join(" — "),
    ),
  };
}

function paintThreadReplyContext(threadContext, parentThread) {
  const visibleLabel = parentThread.description
    ? `Replied to a thread: ${parentThread.description}`
    : "Replied to a thread";
  threadContext.title = parentThread.description
    ? `View thread: ${parentThread.description}`
    : "View the thread this message replies to";
  threadContext.setAttribute("aria-label", visibleLabel);
  let copy = threadContext.querySelector(":scope > .slack-message-thread-reply-copy");
  if (!copy) {
    copy = document.createElement("span");
    copy.className = "slack-message-thread-reply-copy";
    threadContext.append(copy);
  }
  copy.textContent = visibleLabel;
}

function refreshThreadReplyContexts(conversationId, threadTs) {
  for (const view of Object.values(slackMessagesState.viewsById)) {
    if (
      view.ref?.conversationId !== conversationId ||
      view.ref.threadTs ||
      !view.timelineEl
    ) {
      continue;
    }
    for (const threadContext of view.timelineEl.querySelectorAll(
      ".slack-message-thread-reply-context",
    )) {
      const messageTs = threadContext.closest(".slack-message-row")?.dataset.messageTs;
      const message = (view.messages || []).find((candidate) => candidate.ts === messageTs);
      const ref = channelThreadReplyRef(view, message);
      if (ref?.threadTs !== threadTs) continue;
      paintThreadReplyContext(
        threadContext,
        describeParentThread(view, message, ref),
      );
    }
  }
}

function replyThreadRef(view, message) {
  const threadTs = view.ref.threadTs || message.threadTs || message.ts;
  if (!/^\d{1,13}\.\d{1,9}$/.test(threadTs || "")) return null;
  if (
    !view.ref.threadTs &&
    !message.threadTs &&
    NON_REPLYABLE_MESSAGE_SUBTYPES.has(message.subtype)
  ) {
    return null;
  }
  return { conversationId: view.ref.conversationId, threadTs };
}

function replyToMessage(view, message) {
  const ref = replyThreadRef(view, message);
  if (!ref) return;
  const root = view.messages.find((candidate) => candidate.ts === ref.threadTs);
  if (root) rememberThread(view.ref.conversationId, root);
  focusSlackWindow(slackMessagesState, view.id, { claimFocus: false });
  openDestinationAsPeer(ref, { insert: true });
}

// Slack's two app marks (slackMessageAppDisplay). APP sits beside an app's own
// name in the meta row.
function renderMessageAppBadge({ isApp }) {
  if (!isApp) return null;
  const badge = document.createElement("span");
  badge.className = "slack-message-app-badge";
  badge.textContent = "APP";
  badge.title = "Posted by an app";
  return badge;
}

// "Sent using <app>" under a person's message an agent posted for them, as
// Slack draws it: small muted text at the foot of the message, in the UI font
// rather than the body's, so it reads as a label about the message and never
// as part of what was said. The server already dropped Slack's stored copy of
// this line from the body (withoutSlackSentUsingLine).
function renderMessageSentVia({ via }) {
  if (!via) return null;
  const footer = document.createElement("div");
  footer.className = "slack-message-sent-via";
  const app = document.createElement("span");
  app.className = "slack-message-sent-via-app";
  app.textContent = via.name || "an app";
  footer.append("Sent using ", app);
  if (!via.name) footer.title = `Sent using an app (${via.appId})`;
  return footer;
}

// A permalink into this workspace, in a message's text or as a shared
// message's source, opens here like a search hit: a window beside the one it
// was clicked in, scrolled to that exact message, whose "older than loaded"
// notice offers it in Slack. A modified or non-primary click keeps the
// browser's default, a new tab of the href; any other link is left to the
// row's next listener (openLinkThroughPlugin) and then that same default.
function openSlackLinkInReader(event, view) {
  const link = event.target?.closest?.("a.slack-message-link, a.slack-message-shared-source");
  if (
    !link ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  const ref = validPersistedRef(slackPermalinkTarget(link.href, slackWorkspaceOrigin()));
  if (!ref) return;
  event.preventDefault();
  focusSlackWindow(slackMessagesState, view.id, { claimFocus: false });
  openDestinationAsPeer(
    ref,
    ref.ts ? { targetPageLimit: TARGET_MAX_PAGES, targetPermalink: link.href } : {},
  );
}

// A link in message text that a plugin opens (the FE host's links registry:
// the notion plugin takes a Notion page to the Notion desktop app). It runs
// after openSlackLinkInReader; a modified or non-primary click, and a link no
// plugin takes (none on, or not loaded yet), keep the browser's new tab of the
// href.
function openLinkThroughPlugin(event) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return;
  }
  const link = event.target?.closest?.("a.slack-message-link");
  if (link && pluginHost.links.open(link.href, { event })) event.preventDefault();
}

function renderMessage(view, message) {
  const row = document.createElement("article");
  const messageRef = messageSlackRef(view, message);
  const pinned = Boolean(messageRef && isPinned(messageRef));
  const wake = Boolean(messageRef && isWake(messageRef));
  row.className = "slack-message-row";
  row.dataset.messageId = message.id || `${message.channelId}:${message.ts}`;
  row.dataset.messageTs = message.ts;
  row.classList.toggle("is-pinned", pinned);
  row.classList.toggle("is-wake", wake);
  if (row.dataset.messageId === view.selectedMessageId) {
    row.classList.add("is-selected");
    row.setAttribute("aria-current", "true");
  }

  // Names resolve at render time (see slackAuthorDisplay), so a directory that
  // arrives later heals this row on the next repaint without another read.
  const messageAuthor = slackAuthorDisplay(message.author);
  const avatar = document.createElement("span");
  avatar.className = `slack-message-avatar ${avatarClass(messageAuthor.name)}`;
  const avatarUrl = safeAvatarUrl(messageAuthor.avatarUrl);
  if (avatarUrl) {
    const image = document.createElement("img");
    image.src = avatarUrl;
    image.alt = "";
    image.loading = "lazy";
    avatar.append(image);
  } else {
    avatar.textContent = initials(messageAuthor.name);
  }

  const body = document.createElement("div");
  body.className = "slack-message-body";
  const head = document.createElement("div");
  head.className = "slack-message-meta";
  const author = document.createElement("span");
  author.className = "slack-message-author";
  author.textContent = messageAuthor.name || "Unknown";
  const timestamp = document.createElement("time");
  const formatted = requestTimestamp(message.createdAt);
  timestamp.textContent = formatted.short || "";
  timestamp.dateTime = message.createdAt || "";
  timestamp.title = formatted.full || message.createdAt || "";
  const appMarks = slackMessageAppDisplay(message);
  const appBadge = renderMessageAppBadge(appMarks);
  head.append(author, ...(appBadge ? [appBadge] : []), timestamp);
  if (message.editedAt) {
    const edited = document.createElement("span");
    edited.className = "slack-message-edited";
    edited.textContent = "edited";
    head.append(edited);
  }

  const text = document.createElement("div");
  text.className = "slack-message-text";
  appendSlackText(
    text,
    message.displayText || message.text || "",
    message.displayLinks,
    message.displayMentions,
    message.displayStyles,
    message.displaySegments,
  );
  body.append(head);
  const parentThreadRef = channelThreadReplyRef(view, message);
  if (parentThreadRef) {
    const threadContext = button(
      "",
      "slack-message-thread-reply-context",
      "",
    );
    paintThreadReplyContext(
      threadContext,
      describeParentThread(view, message, parentThreadRef),
    );
    threadContext.addEventListener("click", () => {
      const parentThread = describeParentThread(view, message, parentThreadRef);
      if (parentThread.root) {
        rememberThread(view.ref.conversationId, parentThread.root);
      }
      focusSlackWindow(slackMessagesState, view.id, { claimFocus: false });
      openDestinationAsPeer(parentThreadRef);
    });
    body.append(threadContext);
  }
  body.append(renderMessageEdit(view, message) || text);
  if (message.textTruncated) {
    const truncated = document.createElement("div");
    truncated.className = "slack-message-truncated";
    truncated.textContent = "Message was truncated by the local text limit.";
    body.append(truncated);
  }

  const sharedMessages = renderSharedMessages(message);
  if (sharedMessages) body.append(sharedMessages);

  const files = renderMessageFiles(message);
  if (files) body.append(files);

  const sentVia = renderMessageSentVia(appMarks);
  if (sentVia) body.append(sentVia);

  if (
    !view.ref.threadTs &&
    (!message.threadTs || message.threadTs === message.ts) &&
    Number(message.replyCount) > 0
  ) {
    const threadSummary = document.createElement("div");
    threadSummary.className = "slack-message-thread-summary";
    const replies = button(
      `${message.replyCount} ${message.replyCount === 1 ? "reply" : "replies"}`,
      "slack-message-thread-open",
      "View replies below the remembered message window",
    );
    replies.addEventListener("click", () => {
      rememberThread(view.ref.conversationId, message);
      focusSlackWindow(slackMessagesState, view.id, { claimFocus: false });
      openDestinationAsPeer({
        conversationId: view.ref.conversationId,
        threadTs: message.ts,
      });
    });
    threadSummary.append(replies);
    // Follow the thread straight from the channel history, like Slack's hover
    // "Follow" — no need to open it first.
    const follow = makeFollowControl(
      { conversationId: view.ref.conversationId, threadTs: message.ts },
      { className: "slack-message-thread-follow" },
    );
    if (follow) threadSummary.append(follow);
    body.append(threadSummary);
  }

  const actions = document.createElement("div");
  actions.className = "slack-message-actions";
  for (const reaction of Array.isArray(message.reactions) ? message.reactions : []) {
    const key = `${message.ts}:${reaction.name}`;
    const conversationPending = slackMessagesState.pendingConversationWrites.has(
      view.ref.conversationId,
    );
    const reactionText = reaction.display || `:${reaction.name}:`;
    const chip = button(
      "",
      `slack-message-reaction${reaction.mine ? " is-mine" : ""}`,
      `${reaction.mine ? "Remove" : "Add"} :${reaction.name}: reaction`,
    );
    appendSlackText(chip, reactionText);
    chip.append(document.createTextNode(` ${reaction.count}`));
    attachSlackReactionTooltip(chip, reaction);
    chip.disabled = conversationPending || view.pendingReactions.has(key);
    chip.classList.toggle("is-pending", view.pendingReactions.has(key));
    chip.addEventListener("click", () => {
      hideSlackReactionTooltip(chip);
      changeReaction(view, message, reaction.name, reaction.mine ? "remove" : "add");
    });
    actions.append(chip);
  }
  const addReaction = button("+", "slack-message-reaction-add", "Add reaction");
  addReaction.disabled = slackMessagesState.pendingConversationWrites.has(
    view.ref.conversationId,
  );
  addReaction.setAttribute("aria-haspopup", "dialog");
  addReaction.setAttribute("aria-expanded", "false");
  addReaction.addEventListener("click", () => showReactionPicker(view, message, addReaction));
  actions.append(addReaction);

  const primaryActions = document.createElement("span");
  primaryActions.className = "slack-message-primary-actions";
  if (canEditSlackMessage(message)) {
    const edit = button("Edit", "slack-message-edit", "Edit message");
    edit.disabled = Boolean(view.messageEdit) || slackMessagesState.pendingConversationWrites.has(view.ref.conversationId);
    edit.addEventListener("click", () => beginMessageEdit(view, message));
    primaryActions.append(edit);
  }
  const replyRef = replyThreadRef(view, message);
  if (replyRef) {
    const startsThread =
      !view.ref.threadTs &&
      !message.threadTs &&
      Number(message.replyCount) === 0;
    const reply = button(
      "Reply",
      "slack-message-reply",
      startsThread ? "Reply in a new thread" : "Reply in thread",
    );
    reply.disabled = slackMessagesState.pendingConversationWrites.has(
      view.ref.conversationId,
    );
    reply.addEventListener("click", () => replyToMessage(view, message));
    primaryActions.append(reply);
  }

  const openInSlackUrl = slackMessageWebUrl(view, message);
  if (openInSlackUrl) {
    const openInSlack = document.createElement("a");
    openInSlack.className = "slack-message-open-slack";
    openInSlack.href = openInSlackUrl;
    openInSlack.target = "_blank";
    openInSlack.rel = "noopener noreferrer";
    openInSlack.textContent = "Open in Slack ↗";
    openInSlack.title = "Open this message in Slack";
    openInSlack.setAttribute("aria-label", openInSlack.title);
    openInSlack.addEventListener("click", (event) => {
      slackAppLinkClick(event, slackMessageAppTarget(view, message), openInSlack.href);
    });
    primaryActions.append(openInSlack);
  }
  if (messageRef) {
    const pin = button(
      "Pin",
      `slack-message-pin${pinned ? " is-pinned" : ""}`,
      pinned ? "Unpin this message" : "Pin this message",
    );
    pin.setAttribute("aria-pressed", String(pinned));
    pin.addEventListener("click", () => togglePinned(messageRef));
    primaryActions.append(pin);

    const wakeTitle = wake
      ? "Remove this message from Wake"
      : slackMessagesState.wakesEnabled === false
        ? "Wake tasks are disabled"
        : "Wake on updates to this message";
    const wakeButton = button(
      "Wake",
      `slack-message-wake${wake ? " is-wake" : ""}`,
      wakeTitle,
    );
    wakeButton.setAttribute("aria-pressed", String(wake));
    wakeButton.disabled =
      slackMessagesState.wakesEnabled === false ||
      slackMessagesState.pendingWakeRefs.has(slackRefKey(messageRef));
    wakeButton.addEventListener("click", () => {
      if (wake) removeWake(messageRef);
      else showWakeDialog(messageRef, { message });
    });
    primaryActions.append(wakeButton);
  }
  if (primaryActions.childElementCount) actions.append(primaryActions);

  body.append(actions);
  row.append(avatar, body);
  row.addEventListener("pointerdown", (event) => {
    if (event.target.closest("a, button, input, textarea")) return;
    focusWindow(view.id);
    const rows = [...view.timelineEl.querySelectorAll(".slack-message-row")];
    selectWindowMessage(view, rows, rows.indexOf(row));
  });
  row.addEventListener("click", (event) => openSlackLinkInReader(event, view));
  row.addEventListener("click", openLinkThroughPlugin);
  return row;
}

function timelineState(message, kind = "empty") {
  const state = document.createElement("div");
  state.className = `slack-message-timeline-state is-${kind}`;
  state.textContent = message;
  return state;
}

function renderTimeline(view, { restoreTop = null, restoreBottom = null } = {}) {
  const timeline = view.timelineEl;
  const editFocus = view.messageEdit?.form.contains(document.activeElement)
    ? document.activeElement : null;
  const fragment = document.createDocumentFragment();
  if (view.loading && !view.hasLoaded) {
    fragment.append(timelineState("Loading messages…", "loading"));
  } else if (view.error && !view.messages.length) {
    const state = timelineState(
      publicErrorMessage(view.error, undefined, { selfHealing: true }),
      "error",
    );
    const retry = button("Retry", "slack-message-state-button", "Retry loading this view");
    retry.disabled = slackMessagesState.pendingConversationWrites.has(
      view.ref.conversationId,
    ) || view.loading || view.openingRefreshPending;
    retry.addEventListener("click", () => {
      if (
        view.loading ||
        view.openingRefreshPending ||
        slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
      ) return;
      cancelPendingViewResume(view);
      loadView(view, { fresh: true });
    });
    state.append(retry);
    fragment.append(state);
  } else {
    if (view.nextCursor) {
      const writePending = slackMessagesState.pendingConversationWrites.has(
        view.ref.conversationId,
      );
      const older = button(
        view.loadingOlder ? "Loading older messages…" : "Load older messages",
        "slack-message-load-older",
      );
      older.disabled =
        view.loading || view.loadingOlder || view.openingRefreshPending || writePending;
      older.addEventListener("click", () => loadOlderMessages(view));
      fragment.append(older);
    }
    if (!view.messages.length) {
      const empty = timelineState(view.absenceMessage || "No messages in this view yet.");
      // Gone for the connected user here (a link into a conversation they
      // cannot read lands here too): Slack itself is the way out.
      const slackLink = view.absenceMessage ? slackTimelineSlackLink(view.ref) : null;
      if (slackLink) {
        const openInSlack = button(
          "Open in Slack ↗",
          "slack-message-state-button slack-message-state-open-slack",
          "Open this conversation in Slack",
        );
        openInSlack.addEventListener("click", () => {
          void openInSlackApp(slackLink.target, slackLink.webUrl);
        });
        empty.append(openInSlack);
      }
      fragment.append(empty);
    } else {
      for (const message of view.messages) fragment.append(renderMessage(view, message));
    }
    if (view.error) {
      const inlineError = timelineState(
        publicErrorMessage(view.error, undefined, { stale: true }),
        "error-inline",
      );
      const retry = button("Retry", "slack-message-state-button", "Retry loading this view");
      retry.disabled = slackMessagesState.pendingConversationWrites.has(
        view.ref.conversationId,
      ) || view.loading || view.openingRefreshPending;
      retry.addEventListener("click", () => {
        if (
          view.loading ||
          view.openingRefreshPending ||
          slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
        ) return;
        cancelPendingViewResume(view);
        loadView(view, { fresh: true });
      });
      inlineError.append(retry);
      fragment.append(inlineError);
    }
  }
  // A fresh page or upstream deletion may omit the message being edited.
  // Keep its draft and Cancel reachable until the user finishes with it.
  if (view.messageEdit && !view.messages.some((message) => message.ts === view.messageEdit.message.ts)) {
    const detachedEdit = timelineState("Editing a message outside the loaded page", "editing");
    detachedEdit.append(renderMessageEdit(view, view.messageEdit.message));
    fragment.prepend(detachedEdit);
  }
  timeline.replaceChildren(fragment);
  if (editFocus?.isConnected) editFocus.focus({ preventScroll: true });
  if (
    view.selectedMessageId &&
    ![...timeline.querySelectorAll(".slack-message-row")].some(
      (row) => row.dataset.messageId === view.selectedMessageId,
    )
  ) {
    view.selectedMessageId = null;
  }
  if (restoreTop !== null || restoreBottom !== null) {
    window.requestAnimationFrame(() => {
      if (!slackMessagesState.viewsById[view.id]) return;
      if (restoreTop !== null) timeline.scrollTop = restoreTop;
      else timeline.scrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight - restoreBottom);
    });
  }
}

function renderMutation(view) {
  const mutation = view.mutation || view.readSyncWarning;
  view.mutationEl.replaceChildren();
  view.mutationEl.hidden = !mutation;
  if (!mutation) return;
  view.mutationEl.className = `slack-message-mutation is-${mutation.kind}`;
  const text = document.createElement("span");
  text.textContent = mutation.message;
  view.mutationEl.append(text);
  if (mutation.kind !== "pending") {
    if (mutation.actionLabel && typeof mutation.onAction === "function") {
      const action = button(
        mutation.actionLabel,
        "slack-message-mutation-action",
        mutation.actionLabel,
      );
      action.addEventListener("click", mutation.onAction);
      view.mutationEl.append(action);
    }
  }
  if (mutation.kind !== "pending" && mutation.dismissible !== false) {
    const dismiss = button("×", "slack-message-mutation-dismiss", "Dismiss message");
    dismiss.addEventListener("click", () => {
      if (view.mutation === mutation) view.mutation = null;
      if (view.readSyncWarning === mutation) view.readSyncWarning = null;
      renderMutation(view);
    });
    view.mutationEl.append(dismiss);
  }
}

function setMutation(
  view,
  kind,
  message,
  { clearAfter = 0, actionLabel = null, onAction = null, dismissible = true } = {},
) {
  window.clearTimeout(view.mutationTimer);
  const changed = view.mutation?.kind !== kind || view.mutation?.message !== message;
  view.mutation = { kind, message, actionLabel, onAction, dismissible };
  renderMutation(view);
  if (changed) announce(message);
  if (clearAfter) {
    view.mutationTimer = window.setTimeout(() => {
      if (!slackMessagesState.viewsById[view.id]) return;
      view.mutation = null;
      renderMutation(view);
    }, clearAfter);
  }
}

function setConversationWritePending(conversationId, pending) {
  if (pending) slackMessagesState.pendingConversationWrites.add(conversationId);
  else slackMessagesState.pendingConversationWrites.delete(conversationId);
  for (const view of Object.values(slackMessagesState.viewsById)) {
    if (view.ref.conversationId !== conversationId || !view.element) continue;
    renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
  }
  renderNavigation();
  // When the last write clears, replay any live-refresh hints that arrived while
  // a write held the lock (scheduleSlackMessagesActivityRefresh defers instead of
  // dropping), so an open live-edge timeline for another conversation isn't left
  // stale until its next push.
  if (
    !pending &&
    slackMessagesState.pendingConversationWrites.size === 0 &&
    (slackActivityRefreshFull || slackActivityRefreshChangedConversations.size > 0)
  ) {
    scheduleSlackMessagesActivityRefresh();
  }
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ refreshThreadReplyContexts, renderMutation, renderTimeline, setConversationWritePending, setMutation });
