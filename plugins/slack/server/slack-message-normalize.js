// @ts-check
// Slack message + directory shape normalizers + the shared shape constants.
// Pure: Slack's loose response shapes -> the small stable contract the message
// browser + notification directory consume. No token, cache, or transport.
// slack-message-service.js imports these back (and re-exports the ones its
// probe / server.js consume).
// Moved from slack-message-service.js in the 2026-09 refactor (refactor-history.md).

import {
  slackDisplayContent,
  slackEmojiForName,
  slackMpimTitle,
  slackReferencedUserIds,
} from "./slack-display.js";
import { normalizeSlackMessageFiles } from "./slack-message-files.js";
import {
  compareSlackTimestamps,
  isSlackAppId,
  isSlackTimestamp,
  MAX_DISPLAY_MENTIONS,
  safeHttpUrl,
  slackProfileLabel,
  slackTimestampToIso,
} from "./slack-common.js";

// A message's file inputs come in as either `files: [...]` or a single `file`.
function slackMessageFileInputs(raw) {
  if (Array.isArray(raw?.files) && raw.files.length > 0) return raw.files;
  if (raw?.file && typeof raw.file === "object" && !Array.isArray(raw.file)) {
    return [raw.file];
  }
  return [];
}

// --- shared shape/config constants ---
export const DEFAULTS = Object.freeze({
  directoryTtlMs: 15 * 60_000,
  conversationTtlMs: 30_000,
  historyTtlMs: 20_000,
  threadTtlMs: 20_000,
  // An opening timeline may paint its last identity-safe page before asking
  // Slack for an authoritative replacement. Keep that stale window bounded;
  // normal reads still honor the much shorter TTLs above.
  timelineStaleGraceMs: 5 * 60_000,
  activityTtlMs: 2 * 60_000,
  maxConversationPages: 12,
  maxHistoryPages: 32,
  maxThreadPages: 32,
  maxConversationIndex: 500,
  maxThreadRoots: 200,
  maxActivityEntries: 500,
  // Keep the profile cache large enough to retain a complete default
  // directory sweep. Otherwise loading a 2,000-person directory immediately
  // evicts three quarters of the identities normal timeline reads could reuse.
  // Expired names stay displayable (stale) and count too, so leave headroom.
  maxUserProfiles: 5_000,
  maxUserGroups: 500,
  fileInfoTtlMs: 5 * 60_000,
  maxFileInfoEntries: 200,
  maxDirectoryUsers: 2_000,
  maxDirectoryUserPages: 10,
  maxDirectoryUserPageSize: 200,
  maxDirectoryUserGroups: 500,
  maxDirectoryCustomEmojis: 2_000,
  maxDirectoryEmojiAliasDepth: 32,
  maxCacheBytes: 8 * 1024 * 1024,
  // completeUploadExternal returns before Slack finishes the async share
  // (virus scan + channel/thread message). Poll files.info until `shares`
  // names this destination, then let the FE refresh see the file-share.
  fileSharePollDelaysMs: [200, 400, 800, 1_600],
  defaultConversationLimit: 100,
  defaultMessageLimit: 50,
  maxConversationLimit: 200,
  // Keep this aligned with the initial Express route cap. It is deliberately
  // still far below Slack's internal-app maximum, so one open timeline cannot
  // monopolize the local cache or rate budget.
  maxMessageLimit: 200,
  maxCursorLength: 2048,
  maxMessageTextChars: 40_000,
  userProfileTtlMs: 15 * 60_000,
  // Profile names are display enrichment, never a prerequisite for returning
  // the Slack page itself. Let immediately available/cacheable lookups join the
  // response, then leave slower ones warming the shared profile cache.
  userEnrichmentBudgetMs: 150,
  // A fail-open read may leave up to `userLookupConcurrency` profile requests
  // warming the shared cache. Bound those requests too: they must not occupy a
  // pacer slot or HTTP socket indefinitely after the primary page has returned.
  userProfileLookupTimeoutMs: 1_000,
  userProfileFailureTtlMs: 30_000,
  userGroupTtlMs: 15 * 60_000,
  userGroupEnrichmentBudgetMs: 150,
  userGroupLookupTimeoutMs: 1_000,
  userGroupFailureTtlMs: 60_000,
  // users.info is Slack Tier 4 and profiles are cached for fifteen minutes.
  // Resolve a small visible slice on a cold page; the identity-scoped directory
  // and later pages fill in the rest without a fifty-call enrichment burst.
  maxUserLookupsPerRead: 12,
  userLookupConcurrency: 4,
  commandTtlMs: 2 * 60_000,
  maxCommands: 1000,
});

export const CONVERSATION_ID_RE = /^[A-Z][A-Z0-9]{1,63}$/;
// files.completeUploadExternal does not accept a Slack user id as its
// channel_id. Keep the broader conversation-id validator for read paths, but
// reject an unshareable destination before allocating a one-use file ticket.
export const FILE_SHARE_DESTINATION_ID_RE = /^[CGDZ][A-Z0-9]{1,63}$/;
export const USER_ID_RE = /^[UW][A-Z0-9]{1,63}$/;
export const USER_GROUP_ID_RE = /^S[A-Z0-9]{1,63}$/;
export const REACTION_NAME_RE = /^[a-z0-9_+-]+(?:::[a-z0-9-]+)?$/i;
export const MAX_REACTION_USER_IDS = 50;
export const MAX_SHARED_MESSAGES = 10;
export const MAX_SHARED_MESSAGE_BLOCKS = 100;
export const MAX_SHARED_MESSAGE_ATTACHMENT_CANDIDATES = 100;


// --- normalizers ---
export function isSlackConversationId(value) {
  return typeof value === "string" && CONVERSATION_ID_RE.test(value);
}

export function isSlackUserId(value) {
  return typeof value === "string" && USER_ID_RE.test(value);
}

export function nonEmptyString(value) {
  return typeof value === "string" && value ? value : null;
}

export function boundedDirectoryString(value, maxChars = 256) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || /[\0\r\n]/.test(text)) return null;
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

export function clampPositiveInteger(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? Math.min(number, max) : fallback;
}

export function compareDirectoryEntries(a, b, fields) {
  for (const field of fields) {
    const left = String(a?.[field] || "").toLocaleLowerCase("en-US");
    const right = String(b?.[field] || "").toLocaleLowerCase("en-US");
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

export function normalizeDirectoryUser(raw) {
  const id = nonEmptyString(raw?.id);
  if (!isSlackUserId(id) || raw?.deleted === true) return null;
  const profile = raw?.profile && typeof raw.profile === "object" ? raw.profile : {};
  const rawName = boundedDirectoryString(raw?.name, 128);
  const rawDisplayName = boundedDirectoryString(profile.display_name, 256);
  const rawRealName =
    boundedDirectoryString(profile.real_name, 256) || boundedDirectoryString(raw?.real_name, 256);
  const fallback = rawDisplayName || rawRealName || rawName || id;
  const avatarUrl =
    safeHttpUrl(profile.image_72) ||
    safeHttpUrl(profile.image_48) ||
    safeHttpUrl(profile.image_32) ||
    safeHttpUrl(profile.image_24) ||
    null;
  return {
    id,
    name: rawName || fallback,
    displayName: rawDisplayName || fallback,
    realName: rawRealName || fallback,
    avatarUrl,
    isBot: raw?.is_bot === true || raw?.is_app_user === true,
    // A bot user's app (profile.api_app_id): how the browser names the app on a
    // message a person sent through it, which carries only that app id.
    appId: isSlackAppId(profile.api_app_id) ? profile.api_app_id : null,
  };
}

export function normalizeDirectoryUserGroup(raw) {
  const id = nonEmptyString(raw?.id);
  // `include_disabled:false` is also sent to Slack, but retain this local
  // guard so a loose fixture or an upstream behavior change cannot put a
  // disabled group into mention completion.
  if (
    !USER_GROUP_ID_RE.test(id || "") ||
    raw?.is_disabled === true ||
    Number(raw?.date_delete) > 0
  ) {
    return null;
  }
  const handle = boundedDirectoryString(raw?.handle, 128);
  const name = boundedDirectoryString(raw?.name, 256);
  if (!handle && !name) return null;
  return { id, handle: handle || name, name: name || handle };
}

export function directoryEmojiName(value) {
  const name = boundedDirectoryString(value, 128);
  if (!name || !/^[a-z0-9_+-]+$/i.test(name)) return null;
  return name.toLowerCase();
}

export function normalizeDirectoryCustomEmojis(rawEmoji, maxEntries, maxAliasDepth) {
  if (!rawEmoji || typeof rawEmoji !== "object" || Array.isArray(rawEmoji)) {
    return { customEmojis: [], truncated: false };
  }
  const source = new Map();
  for (const [rawName, rawValue] of Object.entries(rawEmoji)) {
    const name = directoryEmojiName(rawName);
    if (name && typeof rawValue === "string") source.set(name, rawValue);
  }
  const names = [...source.keys()].sort((a, b) =>
    compareDirectoryEntries({ name: a }, { name: b }, ["name"]),
  );
  const customEmojis = [];
  const limit = clampPositiveInteger(maxEntries, DEFAULTS.maxDirectoryCustomEmojis);
  const depthLimit = clampPositiveInteger(maxAliasDepth, DEFAULTS.maxDirectoryEmojiAliasDepth, 128);
  for (const name of names) {
    if (customEmojis.length >= limit) break;
    let target = name;
    let value = source.get(target);
    const visited = new Set([name]);
    let depth = 0;
    while (typeof value === "string" && value.startsWith("alias:")) {
      const next = directoryEmojiName(value.slice("alias:".length));
      depth += 1;
      if (!next || depth > depthLimit || visited.has(next) || !source.has(next)) {
        value = null;
        break;
      }
      visited.add(next);
      target = next;
      value = source.get(target);
    }
    const url = safeHttpUrl(value);
    if (!url) continue;
    customEmojis.push({
      name,
      url,
      ...(target !== name ? { aliasFor: target } : {}),
    });
  }
  return { customEmojis, truncated: customEmojis.length >= limit && names.length > limit };
}

export function asNonNegativeInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export function truncateDisplayText(value, maxChars) {
  const text = typeof value === "string" ? value : "";
  if (text.length <= maxChars) return { text, textTruncated: false };
  let end = maxChars;
  const lastCodeUnit = text.charCodeAt(end - 1);
  const nextCodeUnit = text.charCodeAt(end);
  if (
    lastCodeUnit >= 0xd800 &&
    lastCodeUnit <= 0xdbff &&
    nextCodeUnit >= 0xdc00 &&
    nextCodeUnit <= 0xdfff
  ) {
    end -= 1;
  }
  return { text: text.slice(0, end), textTruncated: true };
}

const INLINE_STYLE_FLAGS = Object.freeze(["bold", "italic", "strike", "code"]);
const MAX_DISPLAY_STYLES = 1_000;
const MAX_DISPLAY_SEGMENTS = 500;
const BLOCK_SEGMENT_TYPES = Object.freeze(new Set(["quote", "pre"]));

// Inline style runs into `displayText` — end-exclusive UTF-16 ranges carrying the
// bold/italic/strike/code flags the browser overlays as <strong>/<em>/<s>/<code>.
// Clamped to the (possibly truncated) display length exactly like displayLinks.
export function boundedDisplayStyles(value, textLength) {
  const styles = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const start = raw?.start;
    if (!Number.isInteger(start) || start < 0 || start >= textLength) continue;
    const rawEnd = raw?.end;
    if (!Number.isInteger(rawEnd) || rawEnd <= start) continue;
    const end = Math.min(rawEnd, textLength);
    if (end <= start) continue;
    const style = { start, end };
    let hasFlag = false;
    for (const flag of INLINE_STYLE_FLAGS) {
      if (raw?.[flag] === true) {
        style[flag] = true;
        hasFlag = true;
      }
    }
    if (!hasFlag) continue;
    styles.push(style);
    if (styles.length >= MAX_DISPLAY_STYLES) break;
  }
  return styles;
}

// Block segments (quote / preformatted code) into `displayText`, clamped like the
// style/link ranges. The browser wraps each range in a <blockquote>/<pre>.
export function boundedDisplaySegments(value, textLength) {
  const segments = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const start = raw?.start;
    const type = raw?.type;
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      start >= textLength ||
      !BLOCK_SEGMENT_TYPES.has(type)
    ) {
      continue;
    }
    const rawEnd = raw?.end;
    if (!Number.isInteger(rawEnd) || rawEnd <= start) continue;
    const end = Math.min(rawEnd, textLength);
    if (end <= start) continue;
    segments.push({ start, end, type });
    if (segments.length >= MAX_DISPLAY_SEGMENTS) break;
  }
  return segments;
}

export function boundedDisplayMentions(value, textLength) {
  const mentions = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const start = raw?.start;
    const end = raw?.end;
    const kind = raw?.kind;
    const id = raw?.id;
    const validIdentity =
      (kind === "user" && typeof id === "string" && USER_ID_RE.test(id)) ||
      (kind === "usergroup" && typeof id === "string" && USER_GROUP_ID_RE.test(id)) ||
      (kind === "broadcast" && ["channel", "here", "everyone"].includes(id));
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > textLength ||
      !validIdentity
    ) {
      continue;
    }
    mentions.push({ start, end, kind, id });
    if (mentions.length >= MAX_DISPLAY_MENTIONS) break;
  }
  return mentions;
}

export function conversationUpdatedAt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // users.conversations currently supplies `updated` in milliseconds; tolerate
  // a seconds-shaped fixture too, because callers should not need to special-case
  // it when testing this standalone module.
  const ms = n >= 1e11 ? n : n * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function titleForConversation(raw, type, name, peerUserId) {
  if (type === "im") {
    const profile = raw?.user_profile || raw?.profile || {};
    const peerName =
      slackProfileLabel(profile) ||
      nonEmptyString(raw?.user_name) ||
      nonEmptyString(raw?.username);
    return peerName ? `@${peerName}` : peerUserId ? `@${peerUserId}` : "Direct message";
  }
  if (type === "mpim") return slackMpimTitle(name);
  return name ? `#${name}` : "Conversation";
}

// A DM's icon is the peer's Slack profile picture. The conversation listing
// resolves the peer's profile (users.info) into `raw.user_profile`, so the
// avatar rides along without an extra fetch. Channels/group DMs have no single
// pfp — they keep the symbolic glyph, so this returns null for them.
export function avatarForConversation(raw, type) {
  if (type !== "im") return null;
  const profile = raw?.user_profile || raw?.profile || {};
  return (
    safeHttpUrl(profile.image_72) ||
    safeHttpUrl(profile.image_48) ||
    safeHttpUrl(profile.image_32) ||
    safeHttpUrl(profile.image_24) ||
    null
  );
}

export function normalizeSlackConversation(raw) {
  if (!raw || !isSlackConversationId(raw.id)) return null;
  const isIm = raw.is_im === true;
  const isMpim = raw.is_mpim === true;
  const isPrivate = raw.is_private === true || raw.is_group === true;
  const type = isIm ? "im" : isMpim ? "mpim" : isPrivate ? "private_channel" : "channel";
  const name = nonEmptyString(raw.name);
  const peerUserId = nonEmptyString(raw.user);
  const latestTs = isSlackTimestamp(raw.latest?.ts)
    ? raw.latest.ts
    : isSlackTimestamp(raw.latest_ts)
      ? raw.latest_ts
      : null;
  const lastRead = isSlackTimestamp(raw.last_read) ? raw.last_read : null;
  const topic =
    typeof raw.topic?.value === "string"
      ? raw.topic.value
      : typeof raw.topic === "string"
        ? raw.topic
        : "";
  return {
    id: raw.id,
    type,
    name,
    title: titleForConversation(raw, type, name, peerUserId),
    isPrivate,
    isIm,
    isMpim,
    isArchived: raw.is_archived === true,
    isMember: raw.is_member === true,
    peerUserId,
    avatarUrl: avatarForConversation(raw, type),
    topic,
    unreadCount: asNonNegativeInt(raw.unread_count_display ?? raw.unread_count),
    lastRead,
    latestTs,
    updatedAt: conversationUpdatedAt(raw.updated),
  };
}

// Whether an app itself posted this message: a legacy bot_message, a bot with
// no user at all, or the app's own bot user (its bot_profile names that very
// user). A person who posted THROUGH an app (an agent with their user token) is
// not one: Slack stamps app_id — and bot_id/bot_profile for some apps — on those
// too, yet shows the person with "Sent using <app>" (see normalizeSentVia).
function slackMessagePostedByApp(raw) {
  if (raw?.subtype === "bot_message") return true;
  const userId = nonEmptyString(raw?.user);
  if (!userId) return Boolean(nonEmptyString(raw?.bot_id));
  return nonEmptyString(raw?.bot_profile?.user_id) === userId;
}

export function normalizeAuthor(raw) {
  const postedByApp = slackMessagePostedByApp(raw);
  // bot_profile describes the app, so it names the author only when the app
  // posted as itself; a person's app-posted message resolves THEIR profile.
  const botProfile = postedByApp && raw?.bot_profile && typeof raw.bot_profile === "object"
    ? raw.bot_profile
    : null;
  const profile = raw?.user_profile || raw?.profile || botProfile || {};
  const id = nonEmptyString(raw?.user) || nonEmptyString(raw?.bot_id);
  // The canonical label order (slackProfileLabel), then Slack's per-message
  // username. A truly unknown user keeps its id so the browser can still
  // resolve it from the directory it already holds.
  const name =
    slackProfileLabel(profile) ||
    nonEmptyString(raw?.username) ||
    nonEmptyString(raw?.user) ||
    "Unknown user";
  const avatarUrl =
    nonEmptyString(profile.image_72) ||
    nonEmptyString(profile.image_48) ||
    nonEmptyString(profile.image_32) ||
    nonEmptyString(botProfile?.icons?.image_72) ||
    nonEmptyString(botProfile?.icons?.image_48) ||
    null;
  return {
    id,
    name,
    avatarUrl,
    // Legacy: any bot_id, which Slack also attaches to a person's app-posted
    // message. `isApp` is the precise "an app posted as itself" flag.
    isBot: Boolean(raw?.bot_id || raw?.subtype === "bot_message"),
    isApp: postedByApp,
  };
}

// The app a PERSON posted this message through — Slack's "Sent using <app>"
// (an agent such as Claude or Cursor posting with someone's user token). Slack
// marks those only with app_id: no bot_id or bot_profile for most connectors,
// so the name rides along only when Slack embedded the app's bot_profile; the
// browser names the rest from the directory's bot users (their api_app_id).
// Null when no app was involved, when the app posted as itself (that author is
// the app: normalizeAuthor's isApp), or for the viewer's own sends through this
// server's own app (`ownAppId`) — every message sent from here would say so.
export function normalizeSentVia(raw, opts = {}) {
  const profileAppId = isSlackAppId(raw?.bot_profile?.app_id) ? raw.bot_profile.app_id : null;
  const appId = isSlackAppId(raw?.app_id) ? raw.app_id : profileAppId;
  if (!appId || slackMessagePostedByApp(raw)) return null;
  const userId = nonEmptyString(raw?.user);
  if (appId === opts.ownAppId && userId && userId === opts.viewerId) return null;
  const name = !profileAppId || profileAppId === appId
    ? boundedDirectoryString(raw?.bot_profile?.name, 128)
    : null;
  return { appId, name };
}

// Slack's own MCP server stores its "Sent using <app>" line IN the message it
// posts for a person (2026-10-16 live shapes): a trailing context block holding
// only `*Sent using* <@BOT_USER>`, and the same words on the end of `text` —
// all of `text` for a file it uploaded. The browser draws that line as the
// footer of a message with a `sentVia`, so such a message sheds the stored copy:
// an agent's file upload no longer reads "Sent using @Claude" as its content,
// and an edit starts from the words alone. Returns { userId, content } — the
// bot user the line names and `raw` without it — or null when its last block
// is not that line; `text` loses the suffix only alongside the block.
const SENT_USING_LINE_RE = /^\*Sent using\* <@([UW][A-Z0-9]{1,63})(?:\|[^>]*)?>\s*$/;

export function slackSentUsingLine(raw) {
  const blocks = Array.isArray(raw?.blocks) ? raw.blocks : [];
  const last = blocks[blocks.length - 1];
  const element = last?.type === "context" && Array.isArray(last.elements) && last.elements.length === 1
    ? last.elements[0]
    : null;
  const match = element?.type === "mrkdwn" && typeof element.text === "string"
    ? SENT_USING_LINE_RE.exec(element.text.trim())
    : null;
  if (!match) return null;
  let text = raw.text;
  // lastIndexOf + an anchored test, not a `\s*…$` scan: linear on any input.
  const at = typeof text === "string" ? text.lastIndexOf("*Sent using* <@") : -1;
  if (at >= 0 && SENT_USING_LINE_RE.test(text.slice(at))) text = text.slice(0, at).trimEnd();
  return { userId: match[1], content: { ...raw, blocks: blocks.slice(0, -1), text } };
}

// A sentVia that shed its stored line keeps the name that line stated (its
// mention's profile) as `statedName`, the browser's LAST resort after Slack's
// bot_profile name and the directory's bot user for that app id: anyone can
// write the line, so it never outranks the app id's own name.
function sentViaWithStatedName(sentVia, sentUsing, opts) {
  if (!sentUsing) return sentVia;
  const statedName = slackProfileLabel(opts.userProfiles?.get(sentUsing.userId) || {});
  return { ...sentVia, statedName: boundedDirectoryString(statedName, 128) };
}

export function compactUserProfile(rawUser, fallbackId) {
  const profile = rawUser?.profile && typeof rawUser.profile === "object" ? rawUser.profile : {};
  const id = nonEmptyString(rawUser?.id) || fallbackId;
  if (!isSlackUserId(id)) return null;
  // Keep the three label fields separate (the handle used to masquerade as
  // display_name, so users.info said "jdoe" where users.list said "Jane Doe").
  // slackProfileLabel derives the one display string from them.
  return {
    display_name: nonEmptyString(profile.display_name) || "",
    real_name: nonEmptyString(profile.real_name) || nonEmptyString(rawUser?.real_name) || "",
    name: nonEmptyString(rawUser?.name) || "",
    image_72:
      nonEmptyString(profile.image_72) ||
      nonEmptyString(profile.image_48) ||
      nonEmptyString(profile.image_32) ||
      null,
  };
}

export function withResolvedUserProfile(raw, profiles) {
  const userId = nonEmptyString(raw?.user);
  const resolved = userId ? profiles?.get(userId) : null;
  if (!resolved) return raw;
  const existing = raw?.user_profile || raw?.profile;
  return {
    ...raw,
    // Slack occasionally embeds a profile already. Prefer any fields supplied
    // on the message/conversation itself, while completing it from users.info.
    user_profile: { ...resolved, ...(existing && typeof existing === "object" ? existing : {}) },
  };
}

export function normalizeReactions(rawReactions, viewerId) {
  if (!Array.isArray(rawReactions)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawReactions) {
    const name = typeof raw?.name === "string" ? raw.name : "";
    if (!REACTION_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const users = Array.isArray(raw.users) ? raw.users : [];
    const count = asNonNegativeInt(raw.count);
    const userIdLimit = Math.min(MAX_REACTION_USER_IDS, count);
    const userIds = [];
    const seenUserIds = new Set();
    for (const id of users) {
      if (userIds.length >= userIdLimit) break;
      if (!isSlackUserId(id) || seenUserIds.has(id)) continue;
      seenUserIds.add(id);
      userIds.push(id);
    }
    const mine = Boolean(count > 0 && viewerId && users.includes(viewerId));
    // Slack guarantees that the authenticated user is present when they
    // reacted, but keep that identity visible even if a loose or future
    // payload places it beyond our bounded public list.
    if (mine && isSlackUserId(viewerId) && !userIds.includes(viewerId)) {
      if (userIds.length < userIdLimit) userIds.push(viewerId);
      else userIds[userIds.length - 1] = viewerId;
    }
    out.push({
      name,
      display: slackEmojiForName(name),
      count,
      mine,
      // Slack may omit some reactor IDs even when count is authoritative.
      // Consumers must represent count - userIds.length as unnamed reactors.
      userIds,
    });
  }
  return out;
}

export function threadBroadcastRoot(raw) {
  const threadTs = isSlackTimestamp(raw?.thread_ts) ? raw.thread_ts : null;
  if (
    nonEmptyString(raw?.subtype) !== "thread_broadcast" ||
    !threadTs ||
    !raw.root ||
    typeof raw.root !== "object" ||
    raw.root.ts !== threadTs ||
    (raw.root.thread_ts != null && raw.root.thread_ts !== threadTs)
  ) {
    return null;
  }
  return raw.root;
}

export function slackSharedMessageAttachments(raw) {
  const shared = [];
  for (const attachment of (Array.isArray(raw?.attachments) ? raw.attachments : [])
    .slice(0, MAX_SHARED_MESSAGE_ATTACHMENT_CANDIDATES)) {
    if (
      !attachment ||
      typeof attachment !== "object" ||
      attachment.is_msg_unfurl !== true ||
      attachment.is_app_unfurl === true ||
      // Slack includes `is_share:true` on some message-share responses and
      // omits it on others. An explicit false is authoritative; absence is not.
      attachment.is_share === false
    ) {
      continue;
    }
    shared.push(attachment);
    // One look-ahead entry is enough to retain the public truncation signal.
    if (shared.length > MAX_SHARED_MESSAGES) break;
  }
  return shared;
}

// Slack-owned message shares are delivered as a narrow legacy-attachment
// shape, separate from ordinary link/app unfurls. Current responses put rich
// text directly in attachment.blocks; older responses wrap those blocks under
// message_blocks[].message. Normalize both without making arbitrary legacy
// attachments part of the browser contract.
export function slackSharedMessageSource(raw) {
  const blocks = [];
  let nestedText = "";
  let nestedUserId = null;
  let nestedTs = null;
  const appendBlocks = (items) => {
    for (const block of Array.isArray(items) ? items : []) {
      if (blocks.length >= MAX_SHARED_MESSAGE_BLOCKS) break;
      if (block && typeof block === "object") blocks.push(block);
    }
  };

  appendBlocks(raw?.blocks);
  const hasDirectBlocks = blocks.length > 0;
  for (const envelope of (Array.isArray(raw?.message_blocks) ? raw.message_blocks : [])
    .slice(0, MAX_SHARED_MESSAGES)) {
    const message = envelope?.message;
    if (!message || typeof message !== "object") continue;
    if (!nestedText && typeof message.text === "string") nestedText = message.text;
    if (!nestedUserId && isSlackUserId(message.user)) nestedUserId = message.user;
    if (!nestedTs && isSlackTimestamp(message.ts)) nestedTs = message.ts;
    if (!hasDirectBlocks) appendBlocks(message.blocks);
  }

  const directText = typeof raw?.text === "string" ? raw.text : "";
  const fallback = typeof raw?.fallback === "string" ? raw.fallback : "";
  return {
    text: directText || nestedText || fallback,
    blocks,
    userId: isSlackUserId(raw?.author_id) ? raw.author_id : nestedUserId,
    ts: isSlackTimestamp(raw?.ts) ? raw.ts : nestedTs,
  };
}

export function normalizeSlackSharedAuthor(raw, source, userProfiles) {
  const profile = source.userId ? userProfiles?.get?.(source.userId) : null;
  const name =
    boundedDirectoryString(raw?.author_name, 256) ||
    boundedDirectoryString(raw?.author_subname, 256) ||
    boundedDirectoryString(slackProfileLabel(profile), 256) ||
    source.userId ||
    "Unknown user";
  const avatarUrl =
    safeHttpUrl(raw?.author_icon) ||
    safeHttpUrl(profile?.image_72) ||
    safeHttpUrl(profile?.image_48) ||
    safeHttpUrl(profile?.image_32) ||
    null;
  return {
    id: source.userId,
    name,
    avatarUrl,
    isBot: false,
  };
}

export function normalizeSlackSharedMessage(raw, opts, maxMessageTextChars) {
  const source = slackSharedMessageSource(raw);
  const displayContent = slackDisplayContent(
    { text: source.text, blocks: source.blocks },
    {
      userNames: opts.userProfiles,
      userGroupNames: opts.userGroupNames,
    },
  );
  const normalizedSource = truncateDisplayText(source.text, maxMessageTextChars);
  const normalizedDisplay = truncateDisplayText(displayContent.text, maxMessageTextChars);
  const displayLinks = displayContent.links
    .filter((link) => link.start < normalizedDisplay.text.length)
    .slice(0, 500)
    .map((link) => ({
      start: link.start,
      end: Math.min(link.end, normalizedDisplay.text.length),
      url: link.url,
    }));
  const displayMentions = boundedDisplayMentions(
    displayContent.mentions,
    normalizedDisplay.text.length,
  );
  const displayStyles = boundedDisplayStyles(
    displayContent.styles,
    normalizedDisplay.text.length,
  );
  const displaySegments = boundedDisplaySegments(
    displayContent.segments,
    normalizedDisplay.text.length,
  );
  const footer = boundedDirectoryString(raw?.footer, 512);
  const channelName = boundedDirectoryString(raw?.channel_name, 256);
  const channelId = isSlackConversationId(raw?.channel_id) ? raw.channel_id : null;
  const isDirect = Boolean(
    channelId?.startsWith("D") ||
      /^(?:direct message|group (?:direct )?message)$/i.test(channelName || ""),
  );
  const isPrivate = Boolean(
    raw?.private_channel_prompt === true ||
      channelId?.startsWith("D") ||
      channelId?.startsWith("G") ||
      isDirect,
  );
  return {
    author: normalizeSlackSharedAuthor(raw, source, opts.userProfiles),
    channelId,
    ts: source.ts,
    createdAt: slackTimestampToIso(source.ts),
    text: normalizedSource.text,
    displayText: normalizedDisplay.text,
    displayLinks,
    displayMentions,
    displayStyles,
    displaySegments,
    textTruncated: normalizedSource.textTruncated || normalizedDisplay.textTruncated,
    sourceLabel:
      footer ||
      (isDirect && channelName ? channelName : null) ||
      (isPrivate && !channelName ? "Private conversation" : null) ||
      (channelName ? `Posted in ${channelName.startsWith("#") ? "" : "#"}${channelName}` : null) ||
      "Slack conversation",
    isPrivate,
  };
}

export function normalizeSlackSharedMessages(raw, opts, maxMessageTextChars) {
  const attachments = slackSharedMessageAttachments(raw);
  return {
    sharedMessages: attachments
      .slice(0, MAX_SHARED_MESSAGES)
      .map((attachment) => normalizeSlackSharedMessage(attachment, opts, maxMessageTextChars)),
    sharedMessagesTruncated: attachments.length > MAX_SHARED_MESSAGES,
  };
}

export function slackSharedMessageContexts(raw) {
  return slackSharedMessageAttachments(raw).slice(0, MAX_SHARED_MESSAGES).map((attachment) => {
    const source = slackSharedMessageSource(attachment);
    return {
      user: source.userId,
      text: source.text,
      blocks: source.blocks,
    };
  });
}

export function normalizeSlackMessage(raw, opts = {}) {
  const conversationId = opts.conversationId;
  if (!raw || !isSlackTimestamp(raw.ts)) return null;
  if (conversationId != null && !isSlackConversationId(conversationId)) return null;
  const threadTs = isSlackTimestamp(raw.thread_ts) ? raw.thread_ts : null;
  const subtype = nonEmptyString(raw.subtype);
  const replyCount = asNonNegativeInt(raw.reply_count);
  const replyUserIds = Array.isArray(raw.reply_users)
    ? raw.reply_users.filter((id) => isSlackUserId(id))
    : [];
  const threadSubscriptionKnown = typeof raw.subscribed === "boolean";
  const threadParticipantHint = Boolean(
    opts.viewerId &&
      (raw.user === opts.viewerId ||
        replyUserIds.includes(opts.viewerId) ||
        slackReferencedUserIds(raw).includes(opts.viewerId)),
  );
  const maxMessageTextChars = opts.maxMessageTextChars ?? DEFAULTS.maxMessageTextChars;
  const sentVia = normalizeSentVia(raw, opts);
  // Its stored "Sent using" line is sentVia's footer, not body text.
  const sentUsing = sentVia ? slackSentUsingLine(raw) : null;
  const content = sentUsing ? sentUsing.content : raw;
  const normalizedSource = truncateDisplayText(content.text, maxMessageTextChars);
  const displayContent = slackDisplayContent(content, {
    userNames: opts.userProfiles,
    userGroupNames: opts.userGroupNames,
  });
  const normalizedDisplay = truncateDisplayText(
    displayContent.text,
    maxMessageTextChars,
  );
  const displayLinks = displayContent.links
    .filter((link) => link.start < normalizedDisplay.text.length)
    .slice(0, 500)
    .map((link) => ({
      start: link.start,
      end: Math.min(link.end, normalizedDisplay.text.length),
      url: link.url,
    }));
  const displayMentions = boundedDisplayMentions(
    displayContent.mentions,
    normalizedDisplay.text.length,
  );
  const displayStyles = boundedDisplayStyles(
    displayContent.styles,
    normalizedDisplay.text.length,
  );
  const displaySegments = boundedDisplaySegments(
    displayContent.segments,
    normalizedDisplay.text.length,
  );
  const normalizedFiles = normalizeSlackMessageFiles(slackMessageFileInputs(raw));
  const normalizedSharedMessages = normalizeSlackSharedMessages(
    raw,
    opts,
    maxMessageTextChars,
  );
  const rawThreadRoot = threadBroadcastRoot(raw);
  const normalizedThreadRoot =
    rawThreadRoot
      ? normalizeSlackMessage(
          {
            ...withResolvedUserProfile(rawThreadRoot, opts.userProfiles),
            // A thread-broadcast root is one bounded level of context, never
            // another container for recursively embedded messages.
            root: null,
          },
          opts,
        )
      : null;
  const threadRoot = normalizedThreadRoot
    ? {
        ...normalizedThreadRoot,
        threadTs,
        isThreadRoot: true,
      }
    : null;
  return {
    id: conversationId ? `${conversationId}:${raw.ts}` : raw.ts,
    channelId: conversationId || null,
    ts: raw.ts,
    threadTs,
    // Thread roots do not always carry thread_ts in history responses; a
    // positive reply_count is the other reliable signal.
    isThreadRoot: threadTs === raw.ts || replyCount > 0,
    // Slack's root-level `subscribed` flag is the authoritative signal that
    // the current viewer follows this thread. Keep the default explicit so
    // callers never have to infer participation from reply metadata.
    threadSubscribed: raw.subscribed === true,
    // Keep whether Slack actually supplied `subscribed` separate from the
    // browser-facing false default. The backend's bounded thread registry uses
    // this tri-state plus the viewer's root/reply participation to decide which
    // roots deserve an authoritative conversations.replies probe first.
    threadSubscriptionKnown,
    threadParticipantHint,
    author: normalizeAuthor(raw),
    sentVia: sentViaWithStatedName(sentVia, sentUsing, opts),
    // Keep the Slack mrkdwn source for future mutations/debugging, but give
    // every UI a safe plain-display form with mentions and standard emoji
    // resolved. `displayLinks` and `displayMentions` contain bounded,
    // end-exclusive UTF-16 ranges into that exact display string; the browser
    // still treats every label as inert text and adds only safe anchors/spans.
    text: normalizedSource.text,
    displayText: normalizedDisplay.text,
    displayLinks,
    displayMentions,
    displayStyles,
    displaySegments,
    textTruncated: normalizedSource.textTruncated || normalizedDisplay.textTruncated,
    subtype,
    // Slack embeds the parent on thread_broadcast messages so clients can
    // identify the thread even when its root falls outside the history page.
    threadRoot,
    createdAt: slackTimestampToIso(raw.ts),
    editedAt: slackTimestampToIso(raw.edited?.ts),
    replyCount,
    replyUsersCount: Array.isArray(raw.reply_users)
      ? raw.reply_users.length
      : asNonNegativeInt(raw.reply_users_count),
    latestReplyTs: isSlackTimestamp(raw.latest_reply) ? raw.latest_reply : null,
    reactions: normalizeReactions(raw.reactions, opts.viewerId),
    files: normalizedFiles.files,
    filesTruncated: normalizedFiles.filesTruncated,
    sharedMessages: normalizedSharedMessages.sharedMessages,
    sharedMessagesTruncated: normalizedSharedMessages.sharedMessagesTruncated,
  };
}

export function stableMessages(rawMessages, opts) {
  const byTs = new Map();
  for (const raw of Array.isArray(rawMessages) ? rawMessages : []) {
    const message = normalizeSlackMessage(withResolvedUserProfile(raw, opts.userProfiles), opts);
    if (message) byTs.set(message.ts, message);
  }
  return [...byTs.values()].sort((a, b) => compareSlackTimestamps(a.ts, b.ts));
}

export function messageContexts(rawItems) {
  const contexts = [];
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    contexts.push(raw);
    contexts.push(...slackSharedMessageContexts(raw));
    const root = threadBroadcastRoot(raw);
    if (root) {
      contexts.push(root);
      contexts.push(...slackSharedMessageContexts(root));
    }
  }
  return contexts;
}
