// @ts-check
// Slack display normalization shared by the message browser and the legacy
// notification cards. Slack's `text` field is mrkdwn source, not display text:
// mentions arrive as <@U...> and emoji as :shortcode:. Rich-text blocks retain
// enough structure to render those safely without interpreting arbitrary HTML.

import { MAX_DISPLAY_MENTIONS, slackProfileLabel } from "./slack-common.js";
import { slackEmojiForName, slackUnicodeToEmoji } from "../../../plugin-sdk.js";

// The standard catalog lives in core since 3.20a (src/server/core/emoji-names.js:
// Linear's reactions read it too); re-exported for this module's importers.
export { slackEmojiForName, slackUnicodeToEmoji };

const MAX_DISPLAY_LINKS = 500;
const MAX_DISPLAY_LINK_URL_CHARS = 40_000;
// Inline style runs (bold/italic/strike/code) and block segments (quote/pre)
// ride alongside links/mentions as bounded end-exclusive ranges into the display
// string. Cap them like the other range families so one pathological message
// cannot balloon the browser payload.
const MAX_DISPLAY_STYLES = 1_000;
const MAX_DISPLAY_SEGMENTS = 500;
const INLINE_STYLE_FLAGS = Object.freeze(["bold", "italic", "strike", "code"]);

// A mention label: a bare name string, or a compact profile in the one
// canonical label order every Slack surface shares (slackProfileLabel).
function profileName(profile) {
  if (typeof profile === "string") return profile;
  return slackProfileLabel(profile);
}

function mapValue(map, key) {
  if (map instanceof Map) return map.get(key);
  return map && typeof map === "object" ? map[key] : null;
}

// A display name for a group DM, derived from its slug ("mpdm-a--b--c-1") so we
// don't have to resolve every member. Falls back to a generic label. Shared by
// the notification cards and the Messages nav so both show the cleaned form.
export function slackMpimTitle(name) {
  if (!name) return "Group message";
  const cleaned = name.replace(/^mpdm-/, "").replace(/-\d+$/, "");
  const parts = cleaned.split("--").filter(Boolean);
  return parts.length ? parts.join(", ") : "Group message";
}

function walkSlackObjects(root, visitor) {
  const stack = Array.isArray(root) ? [...root] : [root];
  let visited = 0;
  while (stack.length && visited < 20_000) {
    const current = stack.pop();
    visited += 1;
    if (!current || typeof current !== "object") continue;
    visitor(current);
    for (const value of Object.values(current)) {
      if (value && typeof value === "object") stack.push(value);
    }
  }
}

function slackBlockMrkdwnTexts(blocks) {
  const out = [];
  let remainingChars = 50_000;
  const stack = Array.isArray(blocks) ? [...blocks].reverse() : [blocks];
  let visited = 0;
  while (stack.length && visited < 20_000 && remainingChars > 0) {
    const item = stack.pop();
    visited += 1;
    if (
      !item ||
      typeof item !== "object"
    ) {
      continue;
    }
    if (
      item.type !== "mrkdwn" ||
      typeof item.text !== "string" ||
      !item.text
    ) {
      const values = Object.values(item);
      for (let index = values.length - 1; index >= 0; index -= 1) {
        if (values[index] && typeof values[index] === "object") {
          stack.push(values[index]);
        }
      }
      continue;
    }
    const text = item.text.slice(0, remainingChars);
    remainingChars -= text.length;
    if (text) out.push(text);
  }
  return out;
}

export function slackReferencedUserIds(raw) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string" || !/^[UW][A-Z0-9]{1,63}$/.test(value) || seen.has(value)) {
      return;
    }
    seen.add(value);
    out.push(value);
  };
  const addFromText = (value) => {
    if (typeof value !== "string") return;
    for (const match of value.matchAll(/<@([UW][A-Z0-9]{1,63})(?:\|[^>]*)?>/g)) {
      add(match[1]);
    }
  };
  walkSlackObjects(raw?.blocks, (item) => {
    if (item.type === "user") add(item.user_id);
    // Block Kit section/context text uses a mrkdwn object instead of rich_text's
    // explicit `{type:"user"}` node. The top-level message text may be empty for
    // app/bot posts, so inspect these bounded nested markup fields too. Plain-text
    // blocks intentionally stay literal: `<@U…>` there is not mention syntax.
    if (item.type === "mrkdwn") {
      addFromText(item.text);
    }
  });
  addFromText(raw?.text);
  return out;
}

const SLACK_BROADCAST_MRKDWN_RE =
  /<!(?:channel|here|everyone)(?:\|[^>]*)?>/;

export function slackReferencesBroadcast(raw) {
  if (SLACK_BROADCAST_MRKDWN_RE.test(String(raw?.text || ""))) return true;
  let broadcast = false;
  walkSlackObjects(raw?.blocks, (item) => {
    // Rich-text messages encode @channel/@here/@everyone as a structural leaf,
    // often with an empty top-level `text`. The renderer already understands
    // this shape; notification filtering must inspect the same source or a
    // mentions+broadcasts channel silently drops a genuine broadcast.
    if (item.type === "broadcast") {
      broadcast = true;
      return;
    }
    // Block Kit section/context text retains mrkdwn broadcast tokens instead.
    // Plain-text nodes stay literal and deliberately do not count.
    if (
      item.type === "mrkdwn" &&
      SLACK_BROADCAST_MRKDWN_RE.test(String(item.text || ""))
    ) {
      broadcast = true;
    }
  });
  return broadcast;
}

export function slackReferencedUserGroupIds(raw) {
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (typeof value !== "string" || !/^S[A-Z0-9]{1,63}$/.test(value) || seen.has(value)) {
      return;
    }
    seen.add(value);
    out.push(value);
  };
  const addFromText = (value) => {
    for (const match of String(value || "").matchAll(
      /<!subteam\^(S[A-Z0-9]{1,63})(?:\|[^>]*)?>/g,
    )) {
      add(match[1]);
    }
  };
  walkSlackObjects(raw?.blocks, (item) => {
    if (item.type === "usergroup") add(item.usergroup_id);
    if (item.type === "mrkdwn") addFromText(item.text);
  });
  addFromText(raw?.text);
  return out;
}

function labelMaps(text) {
  const users = new Map();
  const groups = new Map();
  const channels = new Map();
  for (const match of String(text || "").matchAll(/<@([A-Z0-9]+)\|([^>]+)>/g)) {
    users.set(match[1], match[2].replace(/^@/, ""));
  }
  for (const match of String(text || "").matchAll(/<!subteam\^([A-Z0-9]+)(?:\|@?([^>]+))?>/g)) {
    if (match[2]) groups.set(match[1], match[2]);
  }
  for (const match of String(text || "").matchAll(/<#([A-Z0-9]+)(?:\|([^>]+))?>/g)) {
    if (match[2]) channels.set(match[1], match[2].replace(/^#/, ""));
  }
  return { users, groups, channels };
}

function emojiMapFromBlocks(blocks) {
  const result = new Map();
  walkSlackObjects(blocks, (item) => {
    if (item.type !== "emoji" || typeof item.name !== "string") return;
    const emoji = slackUnicodeToEmoji(item.unicode);
    if (emoji) result.set(item.name, emoji);
  });
  return result;
}

function displayUser(userId, userNames, labels) {
  const name = profileName(mapValue(userNames, userId)) || labels.users.get(userId);
  return `@${name || "member"}`;
}

function displayUserGroup(userGroupId, userGroupNames, labels) {
  const resolved = mapValue(userGroupNames, userGroupId);
  const name =
    (typeof resolved === "string" ? resolved : resolved?.handle || resolved?.name) ||
    labels.groups.get(userGroupId);
  return `@${String(name || "group").replace(/^@/, "")}`;
}

function takeRichText(context, value) {
  const text = typeof value === "string" ? value : "";
  if (!text || context.remainingChars <= 0) return "";
  if (text.length <= context.remainingChars) {
    context.remainingChars -= text.length;
    return text;
  }
  const truncated = text.slice(0, context.remainingChars);
  context.remainingChars = 0;
  context.invalid = true;
  return truncated;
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
    const parsed = new URL(decodeEntities(value));
    const href = parsed.href;
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) &&
      href.length <= 4096
      ? href
      : null;
  } catch {
    return null;
  }
}

// A normalized inline-style object carries only the true flags, so equality is a
// stable string compare and coalescing never has to reconcile `{bold:false}`
// against `null`.
function normalizeInlineStyle(raw) {
  if (!raw || typeof raw !== "object") return null;
  let style = null;
  for (const flag of INLINE_STYLE_FLAGS) {
    if (raw[flag] === true) {
      style = style || {};
      style[flag] = true;
    }
  }
  return style;
}

function styleKey(style) {
  if (!style) return "";
  return INLINE_STYLE_FLAGS.filter((flag) => style[flag]).join(",");
}

function sameInlineStyle(a, b) {
  return styleKey(a) === styleKey(b);
}

function richContent(text = "", url = null, mention = null, style = null, block = null) {
  return {
    parts: text ? [{ text, url, mention, style: style || null, block: block || null }] : [],
    length: text.length,
  };
}

function appendRichPart(content, text, url = null, mention = null, style = null, block = null) {
  if (!text) return;
  const normalizedBlock = block || null;
  const normalizedStyle = style || null;
  const previous = content.parts.at(-1);
  // Semantic mention leaves need their own exact range even when two mentions
  // of the same person are adjacent. Plain/link text can still be coalesced, but
  // only when its inline style and block context match — otherwise the emitted
  // style/segment ranges would smear across a formatting boundary.
  if (
    previous &&
    !previous.mention &&
    !mention &&
    previous.url === url &&
    previous.block === normalizedBlock &&
    sameInlineStyle(previous.style, normalizedStyle)
  ) {
    previous.text += text;
  } else {
    content.parts.push({ text, url, mention, style: normalizedStyle, block: normalizedBlock });
  }
  content.length += text.length;
}

function joinRichContent(contents, separator = "") {
  const result = richContent();
  let added = false;
  for (const content of contents) {
    if (!content?.length) continue;
    if (added && separator) appendRichPart(result, separator);
    for (const part of content.parts) {
      appendRichPart(result, part.text, part.url, part.mention, part.style, part.block);
    }
    added = true;
  }
  return result;
}

// Mark every run of an already-rendered block (a quote or preformatted section)
// with its block type without disturbing inline styles/links/mentions, so the
// browser can wrap the range in a <blockquote>/<pre> instead of showing "> "
// prefixes as literal text.
function tagRichContentBlock(content, block, { dropStyle = false } = {}) {
  const result = richContent();
  for (const part of content.parts) {
    appendRichPart(
      result,
      part.text,
      part.url,
      part.mention,
      dropStyle ? null : part.style,
      block,
    );
  }
  return result;
}

function prefixRichContentLines(content, firstPrefix, continuationPrefix = firstPrefix) {
  const result = richContent();
  appendRichPart(result, firstPrefix);
  for (const part of content.parts) {
    let cursor = 0;
    while (cursor < part.text.length) {
      const newline = part.text.indexOf("\n", cursor);
      if (newline < 0) {
        appendRichPart(result, part.text.slice(cursor), part.url, part.mention, part.style, part.block);
        break;
      }
      appendRichPart(
        result,
        part.text.slice(cursor, newline + 1),
        part.url,
        part.mention,
        part.style,
        part.block,
      );
      appendRichPart(result, continuationPrefix);
      cursor = newline + 1;
    }
  }
  return result;
}

function finalizeRichContent(content) {
  let text = "";
  const links = [];
  const mentions = [];
  const styles = [];
  const segments = [];
  let linkUrlChars = 0;
  for (const part of content.parts) {
    const start = text.length;
    text += part.text;
    if (part.url && part.text) {
      const previous = links.at(-1);
      if (previous && previous.url === part.url && previous.end === start) {
        previous.end = text.length;
      } else if (
        links.length < MAX_DISPLAY_LINKS &&
        linkUrlChars + part.url.length <= MAX_DISPLAY_LINK_URL_CHARS
      ) {
        links.push({ start, end: text.length, url: part.url });
        linkUrlChars += part.url.length;
      }
    }
    if (part.mention && part.text && mentions.length < MAX_DISPLAY_MENTIONS) {
      mentions.push({
        start,
        end: text.length,
        kind: part.mention.kind,
        id: part.mention.id,
      });
    }
    if (part.style && part.text) {
      const previous = styles.at(-1);
      if (previous && previous.end === start && styleKey(previous) === styleKey(part.style)) {
        previous.end = text.length;
      } else if (styles.length < MAX_DISPLAY_STYLES) {
        styles.push({ start, end: text.length, ...part.style });
      }
    }
    if (part.block && part.text) {
      const previous = segments.at(-1);
      if (previous && previous.end === start && previous.type === part.block) {
        previous.end = text.length;
      } else if (segments.length < MAX_DISPLAY_SEGMENTS) {
        segments.push({ start, end: text.length, type: part.block });
      }
    }
  }
  return { text, links, mentions, styles, segments };
}

function renderRichLeaf(item, context) {
  if (!item || typeof item !== "object") return richContent();
  let result = "";
  let mention = null;
  if (item.type === "text") result = typeof item.text === "string" ? item.text : "";
  if (item.type === "link") {
    result = typeof item.text === "string" && item.text
      ? item.text
      : typeof item.url === "string"
        ? item.url
        : "";
  }
  if (item.type === "emoji") {
    result = (
      slackUnicodeToEmoji(item.unicode) ||
      slackEmojiForName(item.name) ||
      (typeof item.name === "string" ? `:${item.name}:` : "")
    );
  }
  if (item.type === "user") {
    result = displayUser(item.user_id, context.userNames, context.labels);
    if (
      typeof item.user_id === "string" &&
      /^[UW][A-Z0-9]{1,63}$/.test(item.user_id)
    ) {
      mention = { kind: "user", id: item.user_id };
    }
  }
  if (item.type === "usergroup") {
    result = displayUserGroup(item.usergroup_id, context.userGroupNames, context.labels);
    if (
      typeof item.usergroup_id === "string" &&
      /^S[A-Z0-9]{1,63}$/.test(item.usergroup_id)
    ) {
      mention = { kind: "usergroup", id: item.usergroup_id };
    }
  }
  if (item.type === "channel") {
    result = `#${context.labels.channels.get(item.channel_id) || item.channel_id || "channel"}`;
  }
  if (item.type === "broadcast") {
    const range = typeof item.range === "string" ? item.range.toLowerCase() : "channel";
    result = `@${range}`;
    if (["channel", "here", "everyone"].includes(range)) {
      mention = { kind: "broadcast", id: range };
    }
  }
  if (item.type === "date") {
    result = typeof item.fallback === "string" ? item.fallback : "";
  }
  if (!result && typeof item.text === "string") result = item.text;
  // Slack's `unsafe` flag has no stable public semantics and appears on
  // otherwise-normal external links. The explicit unlink style is authoritative;
  // URL parsing plus the protocol allow-list is this renderer's safety boundary.
  const url =
    (item.type === "link" || item.type === "date") &&
    item.style?.unlink !== true
      ? safeSlackLinkUrl(item.url)
      : null;
  // bold/italic/strike/code ride on the leaf's own style object (Slack applies
  // them to text and link leaves); `unlink` above is handled separately.
  const style = normalizeInlineStyle(item.style);
  return richContent(takeRichText(context, result), url, mention, style);
}

const RICH_TEXT_BULLET_MARKERS = Object.freeze(["•", "◦", "▪"]);
const RICH_TEXT_LIST_INDENT = "  ";

function richTextListIndent(value) {
  if (!Number.isInteger(value)) return 0;
  // Slack documents list indentation levels from 0 through 8. Clamping the
  // untrusted payload also prevents an invalid level from creating a huge
  // display string.
  return Math.max(0, Math.min(8, value));
}

function richTextListOffset(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function renderRichNode(node, context, depth = 0) {
  if (!node || typeof node !== "object") return richContent();
  if (depth > 64 || context.visited >= 10_000 || context.remainingChars <= 0) {
    context.invalid = true;
    return richContent();
  }
  context.visited += 1;
  const children = Array.isArray(node.elements) ? node.elements : [];
  if (node.type === "rich_text_section") {
    return joinRichContent(
      children.map((item) => renderRichNode(item, context, depth + 1)),
    );
  }
  if (node.type === "rich_text_list") {
    const indent = richTextListIndent(node.indent);
    const indentation = RICH_TEXT_LIST_INDENT.repeat(indent);
    const offset = richTextListOffset(node.offset);
    return joinRichContent(
      children
        .map((item, index) => {
          const marker = node.style === "ordered"
            ? `${offset + index + 1}.`
            : RICH_TEXT_BULLET_MARKERS[indent % RICH_TEXT_BULLET_MARKERS.length];
          const prefix = `${indentation}${marker} `;
          const continuationIndent = " ".repeat(prefix.length);
          return prefixRichContentLines(
            renderRichNode(item, context, depth + 1),
            prefix,
            continuationIndent,
          );
        }),
      "\n",
    );
  }
  if (node.type === "rich_text_quote") {
    // A quote is a block, not a "> "-prefixed run: tag the range so the browser
    // renders a real <blockquote>. The plain-text form (notification previews)
    // simply drops the marker, which reads more cleanly than a literal "> ".
    return tagRichContentBlock(
      joinRichContent(children.map((item) => renderRichNode(item, context, depth + 1))),
      "quote",
    );
  }
  if (node.type === "rich_text_preformatted") {
    // Preformatted text is a literal code block; drop inline styles inside it.
    return tagRichContentBlock(
      joinRichContent(children.map((item) => renderRichNode(item, context, depth + 1))),
      "pre",
      { dropStyle: true },
    );
  }
  if (node.type === "rich_text") {
    return joinRichContent(
      children.map((item) => renderRichNode(item, context, depth + 1)),
      "\n",
    );
  }
  return renderRichLeaf(node, context);
}

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function decodeSlackMrkdwn(text, options = {}) {
  if (typeof text !== "string" || !text) return "";
  const labels = options.labels || labelMaps(text);
  const emojiByName = options.emojiByName || new Map();
  const userNames = options.userNames || new Map();
  const userGroupNames = options.userGroupNames || new Map();
  return decodeEntities(
    text
      .replace(/<!subteam\^([A-Z0-9]+)(?:\|@?([^>]+))?>/g, (_token, id, label) =>
        displayUserGroup(
          id,
          userGroupNames,
          label
            ? { ...labels, groups: new Map(labels.groups).set(id, label.replace(/^@/, "")) }
            : labels,
        ),
      )
      .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/g, "@$1")
      .replace(/<!date\^[^>]*\|([^>]*)>/g, "$1")
      .replace(/<@([A-Z0-9]+)(?:\|([^>]+))?>/g, (_token, id, label) =>
        displayUser(id, userNames, {
          ...labels,
          users: label ? new Map(labels.users).set(id, label.replace(/^@/, "")) : labels.users,
        }),
      )
      .replace(/<#([A-Z0-9]+)(?:\|([^>]+))?>/g, (_token, id, label) =>
        `#${(label || labels.channels.get(id) || id || "channel").replace(/^#/, "")}`,
      )
      .replace(/<(?:https?|mailto):[^>|]*\|([^>]*)>/g, "$1")
      .replace(/<((?:https?|mailto):[^>]*)>/g, "$1")
      .replace(/:([a-z0-9_+-]+)(?:::(skin-tone-[2-6]))?:/gi, (token, name, tone) => {
        const combined = tone ? `${name}::${tone}` : name;
        return mapValue(emojiByName, combined) ||
          mapValue(emojiByName, name) ||
          slackEmojiForName(combined) ||
          token;
      }),
  );
}

function decodeSlackMrkdwnContent(text, options = {}) {
  if (typeof text !== "string" || !text) return richContent();
  const result = richContent();
  const expression =
    /<((?:https?|mailto):[^>|]*)(?:\|([^>]*))?>|<!date\^([^>|]*)\|([^>]*)>|<!subteam\^([A-Z0-9]+)(?:\|@?([^>]+))?>|<!(channel|here|everyone)(?:\|[^>]*)?>|<@([A-Z0-9]+)(?:\|([^>]+))?>/g;
  let cursor = 0;
  for (const match of text.matchAll(expression)) {
    appendRichPart(result, decodeSlackMrkdwn(text.slice(cursor, match.index), options));
    if (match[1] || match[3] != null) {
      const dateFields = match[3]?.split("^") || null;
      const rawUrl = dateFields ? dateFields.slice(2).join("^") : match[1];
      const rawLabel = dateFields ? match[4] : match[2] ?? match[1];
      const url = safeSlackLinkUrl(rawUrl);
      const label = decodeSlackMrkdwn(rawLabel, options);
      appendRichPart(
        result,
        label || decodeSlackMrkdwn(match[0], options),
        url,
      );
    } else if (match[5]) {
      const labels = match[6]
        ? {
            ...options.labels,
            groups: new Map(options.labels?.groups || []).set(
              match[5],
              match[6].replace(/^@/, ""),
            ),
          }
        : options.labels;
      appendRichPart(
        result,
        decodeSlackMrkdwn(
          displayUserGroup(match[5], options.userGroupNames, labels),
          options,
        ),
        null,
        /^S[A-Z0-9]{1,63}$/.test(match[5])
          ? { kind: "usergroup", id: match[5] }
          : null,
      );
    } else if (match[7]) {
      const id = match[7].toLowerCase();
      appendRichPart(result, `@${id}`, null, { kind: "broadcast", id });
    } else if (match[8]) {
      const labels = match[9]
        ? {
            ...options.labels,
            users: new Map(options.labels?.users || []).set(
              match[8],
              match[9].replace(/^@/, ""),
            ),
          }
        : options.labels;
      appendRichPart(
        result,
        decodeSlackMrkdwn(displayUser(match[8], options.userNames, labels), options),
        null,
        /^[UW][A-Z0-9]{1,63}$/.test(match[8])
          ? { kind: "user", id: match[8] }
          : null,
      );
    }
    cursor = match.index + match[0].length;
  }
  appendRichPart(result, decodeSlackMrkdwn(text.slice(cursor), options));
  return result;
}

export function slackDisplayContent(raw, options = {}) {
  const source = typeof raw?.text === "string" ? raw.text : "";
  const blockMrkdwn = slackBlockMrkdwnTexts(raw?.blocks);
  const labels = labelMaps([source, ...blockMrkdwn].join("\n"));
  const context = {
    userNames: options.userNames || new Map(),
    userGroupNames: options.userGroupNames || new Map(),
    labels,
    visited: 0,
    remainingChars: 50_000,
    invalid: false,
  };
  const rich = (Array.isArray(raw?.blocks) ? raw.blocks : [])
    .filter((block) => block?.type === "rich_text")
    .map((block) => renderRichNode(block, context))
    .filter((content) => content.length);
  if (rich.length && !context.invalid) {
    return finalizeRichContent(joinRichContent(rich, "\n"));
  }
  const blockKit = blockMrkdwn
    .map((text) => decodeSlackMrkdwnContent(text, {
      userNames: context.userNames,
      userGroupNames: context.userGroupNames,
      labels,
      emojiByName: emojiMapFromBlocks(raw?.blocks),
    }))
    .filter((content) => content.length);
  if (blockKit.length) {
    return finalizeRichContent(joinRichContent(blockKit, "\n"));
  }
  return finalizeRichContent(decodeSlackMrkdwnContent(source, {
    userNames: context.userNames,
    userGroupNames: context.userGroupNames,
    labels,
    emojiByName: emojiMapFromBlocks(raw?.blocks),
  }));
}

export function slackDisplayText(raw, options = {}) {
  return slackDisplayContent(raw, options).text;
}
