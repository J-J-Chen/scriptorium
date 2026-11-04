// slack-message-text.js — credential-free Slack display and composer helpers.
// This module is intentionally DOM-free so mention binding/edit behavior and
// custom emoji safety can be regression-tested without a browser.

import { escapeHtml } from "./core/util.js";

const BUILTIN_MENTIONS = Object.freeze([
  {
    key: "builtin:channel",
    kind: "builtin",
    label: "@channel",
    markup: "<!channel>",
    title: "Notify everyone in this channel",
    searchText: "channel everyone room",
  },
  {
    key: "builtin:here",
    kind: "builtin",
    label: "@here",
    markup: "<!here>",
    title: "Notify active people in this channel",
    searchText: "here active online",
  },
  {
    key: "builtin:everyone",
    kind: "builtin",
    label: "@everyone",
    markup: "<!everyone>",
    title: "Notify everyone",
    searchText: "everyone all workspace",
  },
]);
const MAX_SLACK_DISPLAY_LINKS = 500;
const MAX_SLACK_DISPLAY_LINK_CANDIDATES = 2_000;
const MAX_SLACK_DISPLAY_MENTIONS = 500;
const MAX_SLACK_DISPLAY_MENTION_CANDIDATES = 2_000;
const MAX_SLACK_DISPLAY_STYLES = 1_000;
const MAX_SLACK_DISPLAY_STYLE_CANDIDATES = 4_000;
const MAX_SLACK_DISPLAY_SEGMENTS = 500;
const MAX_SLACK_DISPLAY_SEGMENT_CANDIDATES = 2_000;
const SLACK_INLINE_STYLE_FLAGS = Object.freeze(["bold", "italic", "strike", "code"]);
const SLACK_BLOCK_SEGMENT_TYPES = Object.freeze(new Set(["quote", "pre"]));

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function safeHttpUrl(value, baseUrl = "http://localhost/") {
  const raw = cleanString(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw, baseUrl);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function safeSlackLinkUrl(value) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 4096 ||
    /[\0\r\n]/.test(value)
  ) {
    return null;
  }
  try {
    const parsed = new URL(value);
    const href = parsed.href;
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) &&
      href.length <= 4096
      ? href
      : null;
  } catch {
    return null;
  }
}

function isSlackTextBoundary(text, index) {
  if (index <= 0 || index >= text.length) return true;
  const previous = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return !(
    previous >= 0xd800 &&
    previous <= 0xdbff &&
    next >= 0xdc00 &&
    next <= 0xdfff
  );
}

export function normalizeSlackDirectory(payload = {}) {
  const users = [];
  const userIds = new Set();
  for (const raw of Array.isArray(payload.users) ? payload.users : []) {
    const id = cleanString(raw?.id);
    if (!/^[UW][A-Z0-9]{1,63}$/.test(id) || userIds.has(id)) continue;
    userIds.add(id);
    users.push({
      id,
      name: cleanString(raw?.name),
      displayName: cleanString(raw?.displayName),
      realName: cleanString(raw?.realName),
      avatarUrl: safeHttpUrl(raw?.avatarUrl),
      isBot: raw?.isBot === true,
      appId: /^A[A-Z0-9]{2,63}$/.test(cleanString(raw?.appId)) ? cleanString(raw.appId) : null,
    });
  }

  const userGroups = [];
  const groupIds = new Set();
  for (const raw of Array.isArray(payload.userGroups) ? payload.userGroups : []) {
    const id = cleanString(raw?.id);
    if (!/^S[A-Z0-9]{1,63}$/.test(id) || groupIds.has(id)) continue;
    groupIds.add(id);
    userGroups.push({
      id,
      handle: cleanString(raw?.handle).replace(/^@/, ""),
      name: cleanString(raw?.name),
    });
  }

  const customEmojis = [];
  const emojiNames = new Set();
  for (const raw of Array.isArray(payload.customEmojis) ? payload.customEmojis : []) {
    const name = cleanString(raw?.name).replace(/^:+|:+$/g, "").toLowerCase();
    if (!name || !/^[a-z0-9_+-]+$/i.test(name) || emojiNames.has(name)) continue;
    const url = safeHttpUrl(raw?.url);
    const aliasFor = cleanString(raw?.aliasFor)
      .replace(/^:+|:+$/g, "")
      .toLowerCase();
    if (!url && !aliasFor) continue;
    emojiNames.add(name);
    customEmojis.push({ name, url, aliasFor: aliasFor || null });
  }

  return Object.freeze({
    users: Object.freeze(users),
    userGroups: Object.freeze(userGroups),
    customEmojis: Object.freeze(customEmojis),
    truncated: payload.truncated === true,
  });
}

export function createCustomEmojiIndex(directory) {
  const raw = new Map();
  for (const emoji of directory?.customEmojis || []) raw.set(emoji.name, emoji);
  const resolved = new Map();

  function resolve(name, trail = new Set()) {
    if (resolved.has(name)) return resolved.get(name);
    if (trail.has(name)) return null;
    const item = raw.get(name);
    if (!item) return null;
    if (item.url) {
      const value = Object.freeze({ name, url: item.url, aliasFor: item.aliasFor || null });
      resolved.set(name, value);
      return value;
    }
    if (!item.aliasFor) return null;
    const target = resolve(item.aliasFor, new Set([...trail, name]));
    if (!target) return null;
    const value = Object.freeze({ name, url: target.url, aliasFor: item.aliasFor });
    resolved.set(name, value);
    return value;
  }

  for (const name of raw.keys()) resolve(name);
  return resolved;
}

// One id index per directory object. A normalized directory is frozen and is
// replaced (never mutated) when a newer one is adopted, so its identity is a safe
// cache key: every author, mention and reaction lookup across a render pass
// shares one Map instead of rescanning users.list per row.
const slackDirectoryIndexes = new WeakMap();

function createSlackMentionIndexes(directory) {
  if (!directory || typeof directory !== "object") {
    return { users: new Map(), groups: new Map(), apps: new Map() };
  }
  let indexes = slackDirectoryIndexes.get(directory);
  if (!indexes) {
    indexes = {
      users: new Map((directory.users || []).map((user) => [user.id, user])),
      groups: new Map((directory.userGroups || []).map((group) => [group.id, group])),
      // Each app's bot user, by app id (an app keeps one; the first listed wins).
      apps: new Map(),
    };
    for (const user of directory.users || []) {
      if (user.appId && !indexes.apps.has(user.appId)) indexes.apps.set(user.appId, user);
    }
    slackDirectoryIndexes.set(directory, indexes);
  }
  return indexes;
}

export function slackDirectoryUserById(directory, id) {
  if (typeof id !== "string" || !id) return null;
  return createSlackMentionIndexes(directory).users.get(id) || null;
}

// The bot user Slack keeps for an app: how an app id becomes its name.
export function slackDirectoryAppById(directory, appId) {
  if (typeof appId !== "string" || !appId) return null;
  return createSlackMentionIndexes(directory).apps.get(appId) || null;
}

// The canonical Slack label order (the server uses the same one):
// display name, then real name, then handle, then the id itself.
export function slackUserLabel(user) {
  return user.displayName || user.realName || user.name || user.id;
}

// A label the server attached for a person this browser's directory may not
// hold (a Slack Connect guest, someone past the users.list cap): a mention's
// `label` or a reaction's `userLabels`. Display text only — bounded, one line.
export function slackServerUserLabel(value) {
  if (typeof value !== "string") return "";
  const label = value.trim();
  return label && label.length <= 256 && !/[\x00-\x1f\x7f]/u.test(label) ? label : "";
}

// The server flattens a user mention it could not name to "@member" (or the
// bare id). When the shared directory — or, failing that, the server's own
// later-learned `label` — knows that id, the whole range renders as "@<label>"
// instead. Only those placeholders are relabeled: a real name the server chose
// stays as sent, and displayText offsets are never rewritten.
function slackMentionRelabel(text, mention, directory) {
  if (mention.kind !== "user") return null;
  const shown = text.slice(mention.start, mention.end);
  if (shown !== "@member" && shown !== `@${mention.id}` && shown !== mention.id) return null;
  const user = slackDirectoryUserById(directory, mention.id);
  const name = user?.displayName || user?.realName || user?.name || mention.label;
  return name ? `@${String(name).replace(/^@/, "")}` : null;
}

function resolveSlackMentionTextWithIndexes(value, indexes) {
  const text = String(value ?? "");
  if (!text.includes("<")) return text;
  return text
    .replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/gi, (_match, id, fallback) => {
      const user = indexes.users.get(id);
      const name = user?.displayName || user?.realName || user?.name || cleanString(fallback) || id;
      return `@${String(name).replace(/^@/, "")}`;
    })
    .replace(/<!subteam\^([A-Z0-9]+)(?:\|@?([^>]+))?>/gi, (_match, id, fallback) => {
      const group = indexes.groups.get(id);
      const name = group?.handle || group?.name || cleanString(fallback) || id;
      return `@${String(name).replace(/^@/, "")}`;
    })
    .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/gi, (_match, name) => `@${name.toLowerCase()}`);
}

export function resolveSlackMentionText(value, directory) {
  const text = String(value ?? "");
  return text.includes("<")
    ? resolveSlackMentionTextWithIndexes(text, createSlackMentionIndexes(directory))
    : text;
}

/** Split display text into inert text and allow-listed custom emoji images. */
function slackTextPartsWithEmojiIndex(text, emojiIndex) {
  if (!emojiIndex.size) return text ? [{ type: "text", text }] : [];
  const parts = [];
  const expression = /:([a-z0-9_+-]+):/gi;
  let cursor = 0;
  for (const match of text.matchAll(expression)) {
    if (match.index > cursor) parts.push({ type: "text", text: text.slice(cursor, match.index) });
    const emoji = emojiIndex.get(match[1].toLowerCase());
    if (emoji) {
      parts.push({
        type: "emoji",
        name: match[1].toLowerCase(),
        url: emoji.url,
        text: match[0],
      });
    } else {
      parts.push({ type: "text", text: match[0] });
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) parts.push({ type: "text", text: text.slice(cursor) });
  return parts;
}

export function slackTextParts(value, directory) {
  const source = String(value ?? "");
  const text = resolveSlackMentionText(source, directory);
  const emojiIndex = text.includes(":") ? createCustomEmojiIndex(directory) : new Map();
  return slackTextPartsWithEmojiIndex(text, emojiIndex);
}

function normalizeSlackDisplayLinks(text, displayLinks) {
  const candidates = [];
  for (
    const link of (Array.isArray(displayLinks) ? displayLinks : [])
      .slice(0, MAX_SLACK_DISPLAY_LINK_CANDIDATES)
  ) {
    const normalized = {
      start: link?.start,
      end: link?.end,
      url: safeSlackLinkUrl(link?.url),
    };
    if (
      Number.isInteger(normalized.start) &&
      Number.isInteger(normalized.end) &&
      normalized.start >= 0 &&
      normalized.end > normalized.start &&
      normalized.end <= text.length &&
      normalized.url &&
      isSlackTextBoundary(text, normalized.start) &&
      isSlackTextBoundary(text, normalized.end)
    ) {
      candidates.push(normalized);
    }
  }
  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const links = [];
  let cursor = 0;
  for (const link of candidates) {
    if (link.start < cursor) continue;
    links.push(link);
    cursor = link.end;
    if (links.length >= MAX_SLACK_DISPLAY_LINKS) break;
  }
  return links;
}

function normalizeSlackDisplayMentions(text, displayMentions) {
  const candidates = [];
  for (
    const mention of (Array.isArray(displayMentions) ? displayMentions : [])
      .slice(0, MAX_SLACK_DISPLAY_MENTION_CANDIDATES)
  ) {
    const normalized = {
      start: mention?.start,
      end: mention?.end,
      kind: mention?.kind,
      id: mention?.id,
      label: mention?.kind === "user" ? slackServerUserLabel(mention?.label) : "",
    };
    const validIdentity =
      (normalized.kind === "user" &&
        typeof normalized.id === "string" &&
        /^[UW][A-Z0-9]{1,63}$/.test(normalized.id)) ||
      (normalized.kind === "usergroup" &&
        typeof normalized.id === "string" &&
        /^S[A-Z0-9]{1,63}$/.test(normalized.id)) ||
      (normalized.kind === "broadcast" &&
        ["channel", "here", "everyone"].includes(normalized.id));
    if (
      Number.isInteger(normalized.start) &&
      Number.isInteger(normalized.end) &&
      normalized.start >= 0 &&
      normalized.end > normalized.start &&
      normalized.end <= text.length &&
      validIdentity &&
      isSlackTextBoundary(text, normalized.start) &&
      isSlackTextBoundary(text, normalized.end)
    ) {
      candidates.push(normalized);
    }
  }
  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const mentions = [];
  let cursor = 0;
  for (const mention of candidates) {
    if (mention.start < cursor) continue;
    mentions.push({
      ...mention,
      descriptor: { kind: mention.kind, id: mention.id },
    });
    cursor = mention.end;
    if (mentions.length >= MAX_SLACK_DISPLAY_MENTIONS) break;
  }
  return mentions;
}

function normalizeSlackDisplayStyles(text, displayStyles) {
  const styles = [];
  for (
    const style of (Array.isArray(displayStyles) ? displayStyles : [])
      .slice(0, MAX_SLACK_DISPLAY_STYLE_CANDIDATES)
  ) {
    const start = style?.start;
    const end = style?.end;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > text.length ||
      !isSlackTextBoundary(text, start) ||
      !isSlackTextBoundary(text, end)
    ) {
      continue;
    }
    const normalized = { start, end };
    let hasFlag = false;
    for (const flag of SLACK_INLINE_STYLE_FLAGS) {
      if (style[flag] === true) {
        normalized[flag] = true;
        hasFlag = true;
      }
    }
    // Overlapping inline styles are legal (bold+italic), so — unlike links —
    // they are kept as-is rather than clipped to a single non-overlapping cover.
    if (hasFlag) styles.push(normalized);
    if (styles.length >= MAX_SLACK_DISPLAY_STYLES) break;
  }
  styles.sort((left, right) => left.start - right.start || left.end - right.end);
  return styles;
}

function normalizeSlackDisplaySegments(text, displaySegments) {
  const candidates = [];
  for (
    const segment of (Array.isArray(displaySegments) ? displaySegments : [])
      .slice(0, MAX_SLACK_DISPLAY_SEGMENT_CANDIDATES)
  ) {
    const start = segment?.start;
    const end = segment?.end;
    const type = segment?.type;
    if (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      end > start &&
      end <= text.length &&
      SLACK_BLOCK_SEGMENT_TYPES.has(type) &&
      isSlackTextBoundary(text, start) &&
      isSlackTextBoundary(text, end)
    ) {
      candidates.push({ start, end, type });
    }
  }
  candidates.sort((left, right) => left.start - right.start || left.end - right.end);
  const segments = [];
  let cursor = 0;
  for (const segment of candidates) {
    // Block segments never nest or overlap; keep the first of any collision.
    if (segment.start < cursor) continue;
    segments.push(segment);
    cursor = segment.end;
    if (segments.length >= MAX_SLACK_DISPLAY_SEGMENTS) break;
  }
  return segments;
}

// Union the inline-style flags of every style range that fully covers [start,end).
// Styles are sorted by start, so the covering ones are a prefix.
function combineSlackStyles(styles, start, end) {
  let flags = null;
  for (const style of styles) {
    if (style.start > start) break;
    if (style.end >= end) {
      for (const flag of SLACK_INLINE_STYLE_FLAGS) {
        if (style[flag]) {
          flags = flags || {};
          flags[flag] = true;
        }
      }
    }
  }
  return flags;
}

function findSlackSegment(segments, start, end) {
  for (const segment of segments) {
    if (segment.start > start) break;
    if (segment.end >= end) return { type: segment.type, start: segment.start };
  }
  return null;
}

export function slackLinkedTextParts(
  value,
  directory,
  displayLinks = [],
  displayMentions = [],
  displayStyles = [],
  displaySegments = [],
) {
  const text = String(value ?? "");
  if (!text) return [];
  const mentionIndexes = text.includes("<") ? createSlackMentionIndexes(directory) : null;
  const emojiIndex = text.includes(":") ? createCustomEmojiIndex(directory) : new Map();
  const links = normalizeSlackDisplayLinks(text, displayLinks);
  const mentions = normalizeSlackDisplayMentions(text, displayMentions);
  const styles = normalizeSlackDisplayStyles(text, displayStyles);
  const segments = normalizeSlackDisplaySegments(text, displaySegments);
  for (const mention of mentions) mention.relabel = slackMentionRelabel(text, mention, directory);
  const boundaries = new Set([0, text.length]);
  for (const range of [...links, ...mentions, ...styles, ...segments]) {
    boundaries.add(range.start);
    boundaries.add(range.end);
  }
  const orderedBoundaries = [...boundaries].sort((left, right) => left - right);
  const parts = [];
  let linkIndex = 0;
  let mentionIndex = 0;
  for (let index = 0; index < orderedBoundaries.length - 1; index += 1) {
    const start = orderedBoundaries[index];
    const end = orderedBoundaries[index + 1];
    while (links[linkIndex]?.end <= start) linkIndex += 1;
    while (mentions[mentionIndex]?.end <= start) mentionIndex += 1;
    const link = links[linkIndex];
    const mention = mentions[mentionIndex];
    const linkUrl = link?.start <= start && link.end >= end ? link.url : null;
    // The descriptor object is shared across every interval of one mention range,
    // so two adjacent mentions of the same person carry distinct object identities
    // and stay two chips (the DOM builder keys mention containers by identity).
    const activeMention = mention?.start <= start && mention.end >= end
      ? mention.descriptor
      : null;
    const activeStyle = combineSlackStyles(styles, start, end);
    const activeSegment = findSlackSegment(segments, start, end);
    if (activeMention && mention.relabel) {
      // Links or styles can split one mention range into several intervals:
      // emit the label once, on the range's first interval, and drop the rest.
      if (start === mention.start) {
        parts.push({
          type: "text",
          text: mention.relabel,
          linkUrl,
          mention: activeMention,
          style: activeStyle,
          segment: activeSegment,
        });
      }
      continue;
    }
    const sourcePart = text.slice(start, end);
    const displayPart = mentionIndexes
      ? resolveSlackMentionTextWithIndexes(sourcePart, mentionIndexes)
      : sourcePart;
    for (const part of slackTextPartsWithEmojiIndex(displayPart, emojiIndex)) {
      parts.push({
        ...part,
        linkUrl,
        mention: activeMention,
        style: activeStyle,
        segment: activeSegment,
      });
    }
  }
  return parts;
}

/** Safe string renderer for the legacy widget, whose cards use innerHTML. */
export function slackTextHtml(value, directory, className = "slack-inline-emoji") {
  return slackTextParts(value, directory)
    .map((part) => {
      if (part.type === "text") return escapeHtml(part.text);
      return `<img class="${escapeHtml(className)}" src="${escapeHtml(part.url)}" alt="${escapeHtml(
        part.text,
      )}" title="${escapeHtml(part.text)}" loading="lazy">`;
    })
    .join("");
}

function slackMentionCandidates(directory) {
  const candidates = [...BUILTIN_MENTIONS];
  for (const user of directory?.users || []) {
    const name = slackUserLabel(user);
    candidates.push({
      key: `user:${user.id}`,
      kind: "user",
      label: `@${String(name).replace(/^@/, "")}`,
      markup: `<@${user.id}>`,
      title: user.isBot ? "App" : user.realName || user.name || "Person",
      avatarUrl: user.avatarUrl || null,
      searchText: [name, user.displayName, user.realName, user.name, user.id].filter(Boolean).join(" "),
    });
  }
  for (const group of directory?.userGroups || []) {
    const name = group.handle || group.name || group.id;
    candidates.push({
      key: `group:${group.id}`,
      kind: "group",
      label: `@${String(name).replace(/^@/, "")}`,
      markup: `<!subteam^${group.id}>`,
      title: group.name || "User group",
      searchText: [group.handle, group.name, group.id].filter(Boolean).join(" "),
    });
  }
  return candidates;
}

export function slackMentionQueryAt(value, cursor) {
  const text = String(value ?? "");
  const end = Math.max(0, Math.min(text.length, Number.isInteger(cursor) ? cursor : text.length));
  const prefix = text.slice(0, end);
  const match = prefix.match(/(^|[\s([{,:;])@([\p{L}\p{N}\p{M}._+-]*)$/iu);
  if (!match) return null;
  const start = end - match[2].length - 1;
  return { start, end, query: match[2].toLowerCase() };
}

function fuzzyScore(value, query) {
  if (!query) return 1;
  const fold = (input) => String(input || "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
  const haystack = fold(value);
  const needle = fold(query);
  const prefix = haystack.startsWith(needle) ? 200 : 0;
  const wordPrefix = haystack
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .some((word) => word.startsWith(needle))
    ? 120
    : 0;
  const exact = haystack.indexOf(needle);
  if (exact >= 0) return prefix + wordPrefix + 100 - Math.min(exact, 40);
  let cursor = 0;
  let score = 0;
  for (const character of needle) {
    const found = haystack.indexOf(character, cursor);
    if (found < 0) return null;
    score += found === cursor ? 5 : 1;
    cursor = found + 1;
  }
  return score;
}

export function filterSlackMentionCandidates(directory, query, limit = 8) {
  const needle = cleanString(query).toLowerCase();
  return slackMentionCandidates(directory)
    .map((candidate, index) => {
      const score = fuzzyScore(`${candidate.label.slice(1)} ${candidate.searchText}`, needle);
      return { candidate, index, score };
    })
    .filter((entry) => entry.score !== null)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.max(1, limit))
    .map((entry) => entry.candidate);
}

export function insertSlackMention(value, range, candidate) {
  const text = String(value ?? "");
  if (!range || !candidate?.label || !candidate?.markup) return null;
  const start = Math.max(0, Math.min(text.length, range.start));
  const end = Math.max(start, Math.min(text.length, range.end));
  const suffix = text.slice(end);
  const trailingSpace = suffix && /^\s/.test(suffix) ? "" : " ";
  const nextText = `${text.slice(0, start)}${candidate.label}${trailingSpace}${suffix}`;
  return {
    text: nextText,
    cursor: start + candidate.label.length + trailingSpace.length,
    binding: {
      key: candidate.key,
      start,
      end: start + candidate.label.length,
      label: candidate.label,
      markup: candidate.markup,
    },
  };
}

const SLACK_BULLET_MARKERS = Object.freeze(["•", "◦", "▪"]);
const SLACK_BULLET_INDENT = "  ";
const SLACK_BULLET_MAX_DEPTH = 8;

function slackBulletPrefix(depth) {
  const level = Math.max(0, Math.min(SLACK_BULLET_MAX_DEPTH, depth));
  return `${SLACK_BULLET_INDENT.repeat(level)}${
    SLACK_BULLET_MARKERS[level % SLACK_BULLET_MARKERS.length]
  } `;
}

function slackLineBounds(text, position) {
  const cursor = Math.max(0, Math.min(text.length, position));
  const start = text.lastIndexOf("\n", cursor - 1) + 1;
  const newline = text.indexOf("\n", cursor);
  return { start, end: newline < 0 ? text.length : newline };
}

function slackBulletLine(text, lineStart) {
  const bounds = slackLineBounds(text, lineStart);
  const line = text.slice(bounds.start, bounds.end);
  const match = line.match(/^( *)([•◦▪])(?: |$)/u);
  if (!match || match[1].length % SLACK_BULLET_INDENT.length !== 0) return null;
  const depth = match[1].length / SLACK_BULLET_INDENT.length;
  if (depth > SLACK_BULLET_MAX_DEPTH) return null;
  const contentStart = bounds.start + match[0].length;
  return {
    ...bounds,
    depth,
    contentStart,
    content: text.slice(contentStart, bounds.end),
  };
}

function slackSelectedLineStarts(text, selectionStart, selectionEnd) {
  const first = slackLineBounds(text, selectionStart).start;
  const effectiveEnd =
    selectionEnd > selectionStart && text[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const last = slackLineBounds(text, effectiveEnd).start;
  const starts = [];
  let cursor = first;
  while (cursor <= last) {
    starts.push(cursor);
    const newline = text.indexOf("\n", cursor);
    if (newline < 0 || newline >= last) break;
    cursor = newline + 1;
  }
  return starts;
}

function applySlackBulletEdits(text, edits) {
  let result = text;
  for (const edit of edits) {
    result = `${result.slice(0, edit.start)}${edit.replacement}${result.slice(edit.end)}`;
  }
  return result;
}

function mapSlackBulletPosition(position, edits, affinity) {
  let delta = 0;
  for (const edit of [...edits].sort((left, right) => left.start - right.start)) {
    const replacementLength = edit.replacement.length;
    if (position < edit.start || (position === edit.start && affinity === "before")) break;
    if (position >= edit.end) {
      delta += replacementLength - (edit.end - edit.start);
      continue;
    }
    return edit.start + delta + (affinity === "before" ? 0 : replacementLength);
  }
  return position + delta;
}

function slackBulletEditResult(
  text,
  edits,
  selectionStart,
  selectionEnd,
  maxLength,
  selectionDirection,
) {
  const ordered = [...edits].sort((left, right) => right.start - left.start);
  const result = applySlackBulletEdits(text, ordered);
  if (Number.isInteger(maxLength) && maxLength >= 0 && result.length > maxLength) return null;
  return {
    text: result,
    selectionStart,
    selectionEnd,
    selectionDirection,
    // Descending source offsets let the caller apply and reconcile each
    // non-overlapping edit without rebasing later ranges.
    edits: ordered,
  };
}

function isSlackBulletShortcut(options) {
  return (
    (options.metaKey || options.ctrlKey) &&
    options.shiftKey &&
    !options.altKey &&
    (options.code === "Digit8" || options.key === "*" || options.key === "8")
  );
}

/**
 * Return the text/caret rewrite for one Slack-style bulleted-list keystroke.
 * The composer stays a plain textarea, so list depth is represented with the
 * same bullet glyphs and two-space indentation used by Slack's rich-text
 * display fallback. A null result means native/global keyboard behavior owns
 * the key (notably Tab on ordinary prose).
 */
export function editSlackBulletList(value, options = {}) {
  const text = String(value ?? "");
  const rawStart = Number.isInteger(options.selectionStart)
    ? options.selectionStart
    : text.length;
  const rawEnd = Number.isInteger(options.selectionEnd)
    ? options.selectionEnd
    : rawStart;
  const selectionStart = Math.max(0, Math.min(text.length, Math.min(rawStart, rawEnd)));
  const selectionEnd = Math.max(selectionStart, Math.min(text.length, Math.max(rawStart, rawEnd)));
  const selectionDirection = ["forward", "backward"].includes(options.selectionDirection)
    ? options.selectionDirection
    : "none";
  const collapsed = selectionStart === selectionEnd;
  if (options.isComposing) return null;

  if (isSlackBulletShortcut(options)) {
    const lineStarts = slackSelectedLineStarts(text, selectionStart, selectionEnd);
    const lines = lineStarts.map((start) => ({
      start,
      bullet: slackBulletLine(text, start),
    }));
    const removing = lines.every((line) => line.bullet);
    const edits = lines.flatMap((line) => {
      if (removing) {
        return [{
          start: line.start,
          end: line.bullet.contentStart,
          replacement: "",
          inputType: "deleteContentBackward",
        }];
      }
      if (line.bullet) return [];
      return [{
        start: line.start,
        end: line.start,
        replacement: slackBulletPrefix(0),
        inputType: "insertText",
      }];
    });
    if (!edits.length) return null;
    const nextStart = mapSlackBulletPosition(
      selectionStart,
      edits,
      collapsed ? "after" : "before",
    );
    const nextEnd = collapsed
      ? nextStart
      : mapSlackBulletPosition(selectionEnd, edits, "after");
    return slackBulletEditResult(
      text,
      edits,
      nextStart,
      nextEnd,
      options.maxLength,
      selectionDirection,
    );
  }

  if (options.metaKey || options.ctrlKey || options.altKey) return null;

  if ((options.key === " " || options.key === "Spacebar") && collapsed) {
    const bounds = slackLineBounds(text, selectionStart);
    const typedPrefix = text.slice(bounds.start, selectionStart);
    const match = typedPrefix.match(/^( {0,16})[*-]$/);
    if (!match || match[1].length % SLACK_BULLET_INDENT.length !== 0) return null;
    const depth = match[1].length / SLACK_BULLET_INDENT.length;
    const replacement = slackBulletPrefix(depth);
    const edit = {
      start: bounds.start,
      end: selectionStart,
      replacement,
      inputType: "insertReplacementText",
    };
    const caret = bounds.start + replacement.length;
    return slackBulletEditResult(
      text,
      [edit],
      caret,
      caret,
      options.maxLength,
      selectionDirection,
    );
  }

  // Plain Enter sends the draft, so the newline key inside a list is the same
  // Shift+Enter that opens a line in prose: it continues the list, and an empty
  // item unwinds one level before leaving the list entirely.
  if (options.key === "Enter" && options.shiftKey) {
    const line = slackBulletLine(text, selectionStart);
    if (!line || selectionStart < line.contentStart || selectionEnd > line.end) return null;
    if (!line.content.trim()) {
      const replacement = line.depth > 0 ? slackBulletPrefix(line.depth - 1) : "";
      const edit = {
        start: line.start,
        end: line.end,
        replacement,
        inputType: replacement ? "insertReplacementText" : "deleteContentBackward",
      };
      const caret = line.start + replacement.length;
      return slackBulletEditResult(
        text,
        [edit],
        caret,
        caret,
        options.maxLength,
        selectionDirection,
      );
    }
    const replacement = `\n${slackBulletPrefix(line.depth)}`;
    const edit = {
      start: selectionStart,
      end: selectionEnd,
      replacement,
      inputType: "insertLineBreak",
    };
    const caret = selectionStart + replacement.length;
    return slackBulletEditResult(
      text,
      [edit],
      caret,
      caret,
      options.maxLength,
      selectionDirection,
    );
  }

  if (options.key === "Tab") {
    const lineStarts = slackSelectedLineStarts(text, selectionStart, selectionEnd);
    const lines = lineStarts.map((start) => slackBulletLine(text, start));
    if (lines.some((line) => !line)) return null;
    const direction = options.shiftKey ? -1 : 1;
    const edits = lines.flatMap((line) => {
      const depth = line.depth + direction;
      if (depth < 0 || depth > SLACK_BULLET_MAX_DEPTH) return [];
      return [{
        start: line.start,
        end: line.contentStart,
        replacement: slackBulletPrefix(depth),
        inputType: "insertReplacementText",
      }];
    });
    if (!edits.length) {
      // At Slack's deepest supported level, Tab remains a list-editing key
      // even though the depth is capped; do not leak it into focus traversal.
      return direction > 0
        ? { text, selectionStart, selectionEnd, selectionDirection, edits: [] }
        : null;
    }
    const nextStart = mapSlackBulletPosition(
      selectionStart,
      edits,
      collapsed ? "after" : "before",
    );
    const nextEnd = collapsed
      ? nextStart
      : mapSlackBulletPosition(selectionEnd, edits, "after");
    const result = slackBulletEditResult(
      text,
      edits,
      nextStart,
      nextEnd,
      options.maxLength,
      selectionDirection,
    );
    // A recognized list Tab stays local even when maxlength prevents adding
    // the indentation that would otherwise apply.
    return result || { text, selectionStart, selectionEnd, selectionDirection, edits: [] };
  }

  if (options.key === "Backspace" && collapsed) {
    const line = slackBulletLine(text, selectionStart);
    if (!line || selectionStart !== line.contentStart) return null;
    const replacement = line.depth > 0 ? slackBulletPrefix(line.depth - 1) : "";
    const edit = {
      start: line.start,
      end: line.contentStart,
      replacement,
      inputType: "deleteContentBackward",
    };
    const caret = line.start + replacement.length;
    return slackBulletEditResult(
      text,
      [edit],
      caret,
      caret,
      options.maxLength,
      selectionDirection,
    );
  }

  return null;
}

function explicitSlackEditRange(oldText, newText, edit) {
  if (!edit || !Number.isInteger(edit.start) || !Number.isInteger(edit.end)) return null;
  const selectionStart = Math.max(0, Math.min(oldText.length, edit.start));
  const selectionEnd = Math.max(selectionStart, Math.min(oldText.length, edit.end));
  const inputType = cleanString(edit.inputType);
  let start = selectionStart;
  let end = selectionEnd;

  if (start === end && inputType.startsWith("delete")) {
    const removedLength = oldText.length - newText.length;
    if (removedLength <= 0) return null;
    if (/Backward$/.test(inputType)) start = Math.max(0, start - removedLength);
    else if (/Forward$/.test(inputType)) end = Math.min(oldText.length, end + removedLength);
    else return null;
  }

  const insertedLength = newText.length - (oldText.length - (end - start));
  if (insertedLength < 0) return null;
  const newSuffixStart = start + insertedLength;
  if (
    newText.slice(0, start) !== oldText.slice(0, start) ||
    newText.slice(newSuffixStart) !== oldText.slice(end)
  ) {
    return null;
  }
  return { start, end, insertedLength, delta: insertedLength - (end - start) };
}

function occurrenceCount(text, value) {
  if (!value) return 0;
  let count = 0;
  let cursor = 0;
  while (cursor <= text.length - value.length) {
    const found = text.indexOf(value, cursor);
    if (found < 0) break;
    count += 1;
    cursor = found + Math.max(1, value.length);
  }
  return count;
}

function reconcileWithEditRange(newText, bindings, editRange) {
  const result = bindings.flatMap((raw) => {
    const binding = { ...raw };
    if (binding.end <= editRange.start) {
      // unchanged before the edit
    } else if (binding.start >= editRange.end) {
      binding.start += editRange.delta;
      binding.end += editRange.delta;
    } else {
      return [];
    }
    if (newText.slice(binding.start, binding.end) !== binding.label) return [];
    return [binding];
  });
  result.sort((left, right) => left.start - right.start);
  for (let index = 1; index < result.length; index += 1) {
    if (result[index].start < result[index - 1].end) return [];
  }
  return result;
}

export function cloneSlackMentionBindings(bindings) {
  return bindings.map((binding) => ({ ...binding }));
}

export function reconcileSlackMentionBindings(oldValue, newValue, bindings = [], edit = null) {
  const oldText = String(oldValue ?? "");
  const newText = String(newValue ?? "");
  if (edit) {
    const editRange = explicitSlackEditRange(oldText, newText, edit);
    // A beforeinput record is authoritative. If browser behavior does not fit
    // that one contiguous edit (IME/history/autocorrect can do this), dropping
    // bindings is safer than silently retargeting a visible duplicate label.
    return editRange ? reconcileWithEditRange(newText, bindings, editRange) : [];
  }
  if (oldText === newText) return bindings.map((binding) => ({ ...binding }));
  let prefix = 0;
  while (prefix < oldText.length && prefix < newText.length && oldText[prefix] === newText[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldText.length - prefix &&
    suffix < newText.length - prefix &&
    oldText[oldText.length - suffix - 1] === newText[newText.length - suffix - 1]
  ) {
    suffix += 1;
  }
  const oldEnd = oldText.length - suffix;
  const delta = newText.length - oldText.length;
  return bindings.flatMap((raw) => {
    const binding = { ...raw };
    // Without an authoritative edit range, repeated visible labels make a
    // longest-prefix/suffix mapping ambiguous. Never guess which Slack ID the
    // surviving text represents.
    if (
      occurrenceCount(oldText, binding.label) > 1 ||
      occurrenceCount(newText, binding.label) > 1
    ) {
      return [];
    }
    if (binding.end <= prefix) {
      // unchanged before the edit
    } else if (binding.start >= oldEnd) {
      binding.start += delta;
      binding.end += delta;
    } else {
      return [];
    }
    if (newText.slice(binding.start, binding.end) !== binding.label) return [];
    return [binding];
  });
}

function intactMentionBoundary(text, binding) {
  const before = binding.start > 0 ? [...text.slice(0, binding.start)].at(-1) || "" : "";
  const after = binding.end < text.length ? [...text.slice(binding.end)][0] || "" : "";
  return (
    (!before || !/[\p{L}\p{N}\p{M}_@.-]/u.test(before)) &&
    (!after || !/[\p{L}\p{N}\p{M}_@.-]/u.test(after))
  );
}

export function serializeSlackMentionBindings(value, bindings = []) {
  const text = String(value ?? "");
  const valid = bindings
    .filter(
      (binding) =>
        Number.isInteger(binding?.start) &&
        Number.isInteger(binding?.end) &&
        binding.start >= 0 &&
        binding.end > binding.start &&
        binding.end <= text.length &&
        text.slice(binding.start, binding.end) === binding.label &&
        cleanString(binding.markup) &&
        intactMentionBoundary(text, binding),
    )
    .sort((left, right) => left.start - right.start);
  let result = "";
  let cursor = 0;
  for (const binding of valid) {
    if (binding.start < cursor) continue;
    result += text.slice(cursor, binding.start) + binding.markup;
    cursor = binding.end;
  }
  return result + text.slice(cursor);
}

// Up to two initials for an avatar without a picture ("?" when none).
export function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  return parts.slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
}
