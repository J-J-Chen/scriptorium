// slack-messages-refs.js — leaf over state: state-reading ref/message queries,
// the web-URL helpers (+ their desktop-app targets) and the shared-directory
// author/user lookups. Imports
// state + model + the pure text helpers; no state<->refs cycle.

import { slackMessagesState, validPersistedRef, slackTimelineRef } from "./slack-messages-state.js";
import { canonicalSlackRef, slackRefKey, slackRefsEqual } from "./slack-messages-model.js";
import { slackDirectoryAppById, slackDirectoryUserById, slackUserLabel } from "/js/slack-message-text.js";

// The viewer's verified workspace origin (https, *.slack.com), or null.
export function slackWorkspaceOrigin() {
  const rawWorkspaceUrl = slackMessagesState.status?.workspace?.url;
  if (typeof rawWorkspaceUrl !== "string") return null;
  try {
    const workspace = new URL(rawWorkspaceUrl);
    const hostname = workspace.hostname.toLowerCase();
    if (
      workspace.protocol !== "https:" ||
      workspace.username ||
      workspace.password ||
      workspace.port ||
      (hostname !== "slack.com" && !hostname.endsWith(".slack.com"))
    ) {
      return null;
    }
    return workspace.origin;
  } catch {
    return null;
  }
}

export function slackThreadWebUrl(ref) {
  const canonical = validPersistedRef(ref);
  const workspaceOrigin = slackWorkspaceOrigin();
  if (!canonical?.threadTs || !workspaceOrigin) return null;
  try {
    const focusTs = canonical.threadTs.replace(".", "");
    const url = new URL(
      `/archives/${canonical.conversationId}/p${focusTs}`,
      workspaceOrigin,
    );
    url.searchParams.set("thread_ts", canonical.threadTs);
    url.searchParams.set("cid", canonical.conversationId);
    return url.href;
  } catch {
    return null;
  }
}

// A window's own channel/DM or thread, as the POST /api/slack/open target and
// its web URL (null without a verified workspace): the way out of a window the
// reader cannot show.
export function slackTimelineSlackLink(ref) {
  const canonical = validPersistedRef(slackTimelineRef(ref));
  if (!canonical) return null;
  const { conversationId, threadTs } = canonical;
  if (threadTs) {
    return {
      target: { conversationId, ts: threadTs, threadTs },
      webUrl: slackThreadWebUrl(canonical),
    };
  }
  const workspaceOrigin = slackWorkspaceOrigin();
  return {
    target: { conversationId },
    webUrl: workspaceOrigin ? new URL(`/archives/${conversationId}`, workspaceOrigin).href : null,
  };
}

// The thread a message's links name: its own threadTs, else the window's
// thread, else itself when it is a root. ONE precedence for the permalink and
// the desktop-app target.
function slackMessageThreadTs(view, message, messageTs) {
  return [
    message.threadTs,
    view?.ref?.threadTs,
    message.isThreadRoot ? messageTs : null,
  ].find((value) => typeof value === "string" && /^\d{1,13}\.\d{1,9}$/.test(value)) || null;
}

export function slackMessageWebUrl(view, message) {
  const canonical = validPersistedRef({ conversationId: view?.ref?.conversationId });
  const messageTs = typeof message?.ts === "string" ? message.ts : "";
  const workspaceOrigin = slackWorkspaceOrigin();
  if (!canonical || !/^\d{1,13}\.\d{1,9}$/.test(messageTs) || !workspaceOrigin) {
    return null;
  }
  try {
    const url = new URL(
      `/archives/${canonical.conversationId}/p${messageTs.replace(".", "")}`,
      workspaceOrigin,
    );
    const threadTs = slackMessageThreadTs(view, message, messageTs);
    if (threadTs) {
      url.searchParams.set("thread_ts", threadTs);
      url.searchParams.set("cid", canonical.conversationId);
    }
    return url.href;
  } catch {
    return null;
  }
}

// The desktop-app twin of slackMessageWebUrl: the same message and thread, as
// the { conversationId, ts, threadTs? } POST /api/slack/open takes.
export function slackMessageAppTarget(view, message) {
  const canonical = validPersistedRef({ conversationId: view?.ref?.conversationId });
  const messageTs = typeof message?.ts === "string" ? message.ts : "";
  if (!canonical || !/^\d{1,13}\.\d{1,9}$/.test(messageTs)) return null;
  const target = { conversationId: canonical.conversationId, ts: messageTs };
  const threadTs = slackMessageThreadTs(view, message, messageTs);
  if (threadTs) target.threadTs = threadTs;
  return target;
}

// The shared directory's profile for a user id (memoized per directory object).
export function slackDirectoryUser(id) {
  return slackDirectoryUserById(slackMessagesState.directory, id);
}

// A message author as it should read on screen. The server sends the raw user id
// as the name (or "Unknown user") when it has not learned that profile yet, and
// a page cached server-side keeps that placeholder. The shared directory usually
// knows the person already, so prefer: a real server name, then the directory
// label, then whatever the server sent. Resolved at render time — never written
// back into view.messages, whose payload equality gates timeline re-renders.
export function slackAuthorDisplay(author) {
  const id = typeof author?.id === "string" ? author.id : "";
  const serverName = typeof author?.name === "string" ? author.name : "";
  const named = Boolean(serverName) && serverName !== id && serverName !== "Unknown user";
  const user = !named || !author?.avatarUrl ? slackDirectoryUser(id) : null;
  return {
    name: (named ? serverName : user && slackUserLabel(user)) || serverName || id,
    avatarUrl: author?.avatarUrl || user?.avatarUrl || null,
  };
}

// A message's app marks as they should read on screen, resolved at render time
// like slackAuthorDisplay. `isApp`: the author IS an app (Slack's APP badge) —
// the server's flag, or a directory bot user. `via`: the app a person sent it
// through (Slack's "Sent using <app>": an agent posting with their token), named
// from Slack's bot_profile by the server, else from the directory's bot user for
// that app id, else from the name Slack's stored "Sent using" line stated
// (`statedName`; anyone can write that line, so it comes last); `name` stays ""
// when none knows the app.
export function slackMessageAppDisplay(message) {
  const author = message?.author;
  const directoryAuthor = slackDirectoryUser(typeof author?.id === "string" ? author.id : "");
  const isApp = author?.isApp === true || Boolean(directoryAuthor?.appId);
  const appId = typeof message?.sentVia?.appId === "string" ? message.sentVia.appId : "";
  if (isApp || !appId) return { isApp, via: null };
  const serverName = typeof message.sentVia.name === "string" ? message.sentVia.name : "";
  const appUser = serverName ? null : slackDirectoryAppById(slackMessagesState.directory, appId);
  const statedName = typeof message.sentVia.statedName === "string" ? message.sentVia.statedName : "";
  return {
    isApp,
    via: { appId, name: serverName || (appUser ? slackUserLabel(appUser) : "") || statedName },
  };
}

export function conversationForId(conversationId) {
  const listed = slackMessagesState.conversations.find((item) => item.id === conversationId);
  const metadata = slackMessagesState.conversationMetadataById.get(conversationId);
  return listed || metadata ? withSlackDmDisplay({ ...listed, ...metadata }, listed) : null;
}

function hasSlackDmName(conversation) {
  const title = conversation?.title?.trim();
  return Boolean(title && ![
    conversation.id, `@${conversation.peerUserId}`, conversation.peerUserId,
    "Direct message", "Conversation",
  ].includes(title));
}

// Missing profile enrichment is not a rename. Prefer a known peer label to an
// ID placeholder, and let the shared directory repair cold metadata locally.
export function withSlackDmDisplay(conversation, previous = null) {
  if (!conversation || !(conversation.isIm || conversation.type === "im")) return conversation;
  const samePeer = previous?.id === conversation.id &&
    previous?.peerUserId === conversation.peerUserId;
  const profile = slackDirectoryUser(conversation.peerUserId);
  const name = profile?.displayName || profile?.realName || profile?.name;
  const title = hasSlackDmName(conversation) ? conversation.title
    : samePeer && hasSlackDmName(previous) ? previous.title
      : name ? `@${name}` : conversation.title;
  return {
    ...conversation,
    title,
    avatarUrl: conversation.avatarUrl || (samePeer && previous?.avatarUrl) || profile?.avatarUrl || null,
  };
}

export function discoveredThread(ref) {
  return slackMessagesState.discoveredThreads.get(slackRefKey(slackTimelineRef(ref))) || null;
}

export function messageForRef(ref) {
  const canonical = canonicalSlackRef(ref);
  if (!canonical?.ts) return null;
  for (const view of Object.values(slackMessagesState.viewsById)) {
    if (view.ref?.conversationId !== canonical.conversationId) continue;
    const message = (view.messages || []).find((item) => item.ts === canonical.ts);
    if (message) return message;
  }
  return null;
}

export function messageSlackRef(view, message) {
  if (!view?.ref?.conversationId || !message?.ts) return null;
  const containingThreadTs = view.ref.threadTs || message.threadTs || null;
  return canonicalSlackRef({
    conversationId: view.ref.conversationId,
    // Preserve the parent for an exact reply, including a thread_broadcast
    // selected from channel history. A root is the same exact message whether
    // selected in history or inside its thread, so never encode threadTs===ts.
    // The thread header remains the distinct whole-thread action surface.
    threadTs:
      containingThreadTs && containingThreadTs !== message.ts
        ? containingThreadTs
        : null,
    ts: message.ts,
  });
}

export function wakeForRef(ref) {
  return slackMessagesState.wakes.find((wake) => slackRefsEqual(wake.ref, ref)) || null;
}

export function isWake(ref) {
  return Boolean(wakeForRef(ref));
}

// An avatar URL only when it is http(s), resolved against the page.
export function safeAvatarUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value, window.location.href);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}
