// @ts-check
// Bounded, allowlisted contracts for Ask Slack. No credentials or persistence.
import { createHash } from "node:crypto";
import { compareSlackTimestamps, isSlackTimestamp, safeHttpUrl } from "./slack-common.js";
import { decodeSlackMrkdwn } from "./slack-display.js";

export class SlackSearchError extends Error {
  constructor(code, message, status = 400, retryAfterMs = null) {
    super(message);
    this.name = "SlackSearchError";
    this.code = code;
    this.status = status;
    if (retryAfterMs != null) this.retryAfterMs = Math.max(1, Math.ceil(retryAfterMs));
  }
}

function inputString(value, max, label, { optional = false } = {}) {
  if (optional && (value == null || value === "")) return "";
  if (typeof value !== "string" || value.length > max || /\0/.test(value) || !value.trim()) {
    throw new SlackSearchError("invalid_search", `Provide a valid ${label}.`);
  }
  return value.trim();
}

function filterId(value, pattern, label) {
  const text = inputString(value, 64, label, { optional: true });
  if (text && !pattern.test(text)) throw new SlackSearchError("invalid_search", `Choose a valid ${label}.`);
  return text;
}

function filterDate(value) {
  const text = inputString(value, 10, "date", { optional: true });
  if (!text) return "";
  const date = new Date(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
    throw new SlackSearchError("invalid_search", "Choose a valid date in YYYY-MM-DD format.");
  }
  return text;
}

export function normalizeSlackSearchInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SlackSearchError("invalid_search", "Provide a search question.");
  }
  const query = inputString(input.query, 4_000, "question (up to 4,000 characters)");
  const rawFilters = input.filters ?? {};
  if (!rawFilters || typeof rawFilters !== "object" || Array.isArray(rawFilters)) {
    throw new SlackSearchError("invalid_search", "Provide valid search filters.");
  }
  const filters = {
    channel: filterId(rawFilters.channel, /^[CDG][A-Z0-9]{1,63}$/, "conversation"),
    from: filterId(rawFilters.from, /^[UW][A-Z0-9]{1,63}$/, "author"),
    after: filterDate(rawFilters.after),
    before: filterDate(rawFilters.before),
  };
  if (filters.after && filters.before && filters.after >= filters.before) {
    throw new SlackSearchError("invalid_search", "The end date must be after the start date.");
  }
  const mode = input.mode ?? "answer";
  if (mode !== "answer" && mode !== "messages") throw new SlackSearchError("invalid_search", "Choose Answer or Messages.");
  const prior = input.priorQuestions ?? [];
  if (!Array.isArray(prior) || prior.length > 4) throw new SlackSearchError("invalid_search", "Use up to four prior questions.");
  const priorQuestions = prior.map((q) => inputString(q, 4_000, "prior question"));
  if (priorQuestions.join("\n").length > 8_000) throw new SlackSearchError("invalid_search", "Prior questions are too long. Ask a standalone question.");
  return { query, filters, mode, priorQuestions };
}

// The Messages "/" overlay's message search: whitespace-collapsed literal
// text, never a question rewrite, plus an opaque server-issued page cursor.
export function normalizeSlackQuickSearchInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SlackSearchError("invalid_search", "Provide search text.");
  }
  const raw = typeof input.query === "string" && !/\0/.test(input.query) ? input.query : "";
  const query = raw.replace(/\s+/g, " ").trim();
  if (query.length < 2 || query.length > 500) {
    throw new SlackSearchError("invalid_search", "Search with 2 to 500 characters.");
  }
  const cursor = input.cursor ?? null;
  if (cursor !== null && (typeof cursor !== "string" || !/^[a-f0-9-]{1,80}$/.test(cursor))) {
    throw new SlackSearchError("search_expired", "These results expired. Search again.", 410);
  }
  return { query, cursor };
}

export function slackSearchFingerprint(input) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

const SEARCH_SCOPE_TYPES = [
  ["publicChannel", "public_channel", "search:read.public", "public channels"],
  ["privateChannel", "private_channel", "search:read.private", "private channels"],
  ["im", "im", "search:read.im", "DMs"],
  ["mpim", "mpim", "search:read.mpim", "group DMs"],
];

export function normalizeSlackSearchCapabilities(raw) {
  const known = raw?.known === true;
  return {
    known,
    // Preserve the original public-only attempt when an OAuth scope header is
    // unavailable. Unknown metadata must never enable private conversations.
    publicChannel: !known || raw.publicChannel === true,
    privateChannel: known && raw.privateChannel === true,
    im: known && raw.im === true,
    mpim: known && raw.mpim === true,
  };
}

export function slackSearchAccess(raw) {
  const capabilities = normalizeSlackSearchCapabilities(raw);
  const granted = SEARCH_SCOPE_TYPES.filter(([key]) => capabilities[key]);
  const labels = granted.map(([, , , label]) => label).join(", ");
  return {
    capabilitiesKnown: capabilities.known,
    searchable: capabilities.publicChannel,
    channelTypes: granted.map(([, type]) => type),
    coverage: labels ? labels[0].toUpperCase() + labels.slice(1) : "No search permissions",
    missingScopes: capabilities.known ? SEARCH_SCOPE_TYPES.filter(([key]) => !capabilities[key]).map(([, , scope]) => scope) : [],
    // OAuth grants describe requested coverage. Slack, not the app's token
    // metadata, determines whether the user's private-data consent is present.
    consentStatus: "managed_by_slack",
  };
}

export function slackSearchQuery({ query, filters, priorQuestions }) {
  const clauses = [];
  if (filters.channel) clauses.push(`in:<#${filters.channel}>`);
  if (filters.from) clauses.push(`from:<@${filters.from}>`);
  if (filters.after) clauses.push(`after:${filters.after}`);
  if (filters.before) clauses.push(`before:${filters.before}`);
  // Only original user text enters the retrieval query. No model rewrite or
  // prior generated answer is copied into this call or durable history.
  return [...priorQuestions, query, ...clauses].join("\n");
}

function displayText(value, max) {
  return typeof value === "string" ? value.replace(/\0/g, "").slice(0, max) : "";
}

function slackPermalink(value) {
  const safe = safeHttpUrl(value);
  if (!safe) return null;
  const url = new URL(safe);
  return url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (url.hostname.endsWith(".slack.com") || url.hostname.endsWith(".slack-gov.com") || url.hostname === "slack.com")
    ? safe : null;
}

// Real RTS responses omit the documented thread_ts; a reply's permalink still
// names its parent (`?thread_ts=<root>`). A root's permalink names itself, and
// a root is opened as its own message, so only a differing parent counts.
function permalinkReplyThreadTs(permalink, ts) {
  const threadTs = new URL(permalink).searchParams.get("thread_ts");
  return isSlackTimestamp(threadTs) && threadTs !== ts ? threadTs : null;
}

function normalizeContext(raw, ts) {
  const candidates = [
    ...(Array.isArray(raw?.before) ? raw.before.slice(-2) : []),
    ...(Array.isArray(raw?.after) ? raw.after.slice(0, 2) : []),
  ];
  const seen = new Set([ts]);
  return candidates.flatMap((item) => {
    if (!isSlackTimestamp(item?.ts) || seen.has(item.ts)) return [];
    seen.add(item.ts);
    return [{
      userId: displayText(item.user_id, 64),
      userName: displayText(item.author_name, 256) || displayText(item.user_id, 64) || "Unknown author",
      ts: item.ts,
      text: displayText(item.text, 1_000),
    }];
  }).sort((a, b) => compareSlackTimestamps(a.ts, b.ts));
}

function conversationDetails(raw, channelTypes) {
  const allowed = new Set(channelTypes);
  const id = raw.channel_id;
  const name = displayText(raw.channel_name, 256) || id;
  const named = name !== id ? ` · ${name}` : "";
  let type = ["public_channel", "private_channel", "im", "mpim"].includes(raw.channel_type)
    ? raw.channel_type : raw.is_im === true ? "im" : raw.is_mpim === true ? "mpim" : null;
  if (id.startsWith("D")) {
    if (type && type !== "im") return null;
    type = "im";
  }
  // `is_private` alone does not distinguish a G group DM from a private
  // channel, and must never make a D conversation look like a channel.
  if (!type && raw.is_private === true && (id.startsWith("C") || raw.is_mpim === false)) type = "private_channel";
  if (type && !allowed.has(type)) return null;
  if (!type) {
    // C is not proof of a public channel; private channels can also have C IDs.
    // G may be a private channel or group DM. Keep that distinction unknown
    // unless the response or the requested scope establishes it.
    const candidates = id.startsWith("G") ? ["private_channel", "mpim"] : ["public_channel", "private_channel"];
    const requested = candidates.filter((candidate) => allowed.has(candidate));
    if (!requested.length) return null;
    type = requested.length === 1 ? requested[0] : id.startsWith("G") ? "conversation" : "channel";
  }
  const label = type === "im" ? `DM${named}` : type === "mpim" ? `Group DM${named}`
    : type === "conversation" ? `Conversation${named || ` · ${id}`}`
      : type === "private_channel" ? `Private channel · ${name}` : `#${name}`;
  return { conversationType: type, conversationLabel: label };
}

export function normalizeSlackSearchMatches(payload, teamId, channelTypes = ["public_channel"]) {
  if (!payload?.results || !Array.isArray(payload.results.messages)) {
    throw new SlackSearchError("invalid_slack_response", "Slack returned an unreadable search response.", 502);
  }
  const seen = new Set();
  return payload.results.messages.slice(0, 20).flatMap((raw) => {
    if (!raw || !/^[CDG][A-Z0-9]{1,63}$/.test(raw.channel_id || "") || !isSlackTimestamp(raw.message_ts)) return [];
    // This v1 is workspace-scoped. Never mix an unexpected workspace into a
    // caller's evidence or citations, even if an org installation returns one.
    if (raw.team_id && raw.team_id !== teamId) return [];
    const permalink = slackPermalink(raw.permalink);
    if (!permalink) return [];
    const conversation = conversationDetails(raw, channelTypes);
    if (!conversation) return [];
    const id = createHash("sha256").update(`${teamId}:${raw.channel_id}:${raw.message_ts}`).digest("hex").slice(0, 24);
    if (seen.has(id)) return [];
    seen.add(id);
    const threadTs = isSlackTimestamp(raw.thread_ts) ? raw.thread_ts : permalinkReplyThreadTs(permalink, raw.message_ts);
    return [{
      id,
      channelId: raw.channel_id,
      channelName: displayText(raw.channel_name, 256) || raw.channel_id,
      ...conversation,
      userId: displayText(raw.author_user_id, 64),
      userName: displayText(raw.author_name, 256) || displayText(raw.author_user_id, 64) || "Unknown author",
      ts: raw.message_ts,
      ...(threadTs ? { threadTs } : {}),
      text: displayText(raw.content, 6_000),
      permalink,
      context: normalizeContext(raw.context_messages, raw.message_ts),
    }];
  });
}

export function validateSlackSearchAnswer(raw, sources) {
  const ids = new Set(sources.map((source) => source.id));
  if (!raw || !Array.isArray(raw.paragraphs) || raw.paragraphs.length > 12 || typeof raw.insufficientEvidence !== "boolean") {
    throw new SlackSearchError("invalid_answer", "Codex returned an unreadable answer. Try answering again.", 502);
  }
  let chars = 0;
  const paragraphs = raw.paragraphs.map((paragraph) => {
    if (!paragraph || typeof paragraph.text !== "string" || !paragraph.text.trim() || paragraph.text.length > 8_000 ||
        !Array.isArray(paragraph.sourceIds) || paragraph.sourceIds.length > 20 ||
        paragraph.sourceIds.some((id) => typeof id !== "string" || !ids.has(id)) ||
        (!raw.insufficientEvidence && !paragraph.sourceIds.length)) {
      throw new SlackSearchError("invalid_answer", "Codex returned an invalid citation. Try answering again.", 502);
    }
    chars += paragraph.text.length;
    return { text: paragraph.text, sourceIds: [...new Set(paragraph.sourceIds)] };
  });
  if (chars > 24_000 || (!raw.insufficientEvidence && (!paragraphs.length || !paragraphs.some((p) => p.sourceIds.length)))) {
    throw new SlackSearchError("invalid_answer", "Codex returned an answer without valid evidence. Try answering again.", 502);
  }
  return { paragraphs, insufficientEvidence: raw.insufficientEvidence };
}

// Words the reader typed, minus Slack modifiers (in:, from:, -exclusions), cut
// to a rough stem so "freeze" still matches "freezing" when ranking a page.
function quickSearchStems(query) {
  const stems = query.toLowerCase().split(" ")
    .filter((word) => !/^-|^[a-z]+:/.test(word))
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter((word) => word.length > 1)
    .map((word) => {
      const stem = word.replace(/(?:ments?|ations?|ions?|ing|ed|es|ers?|ly|e|s)$/u, "");
      return stem.length >= 3 ? stem : word;
    });
  return [...new Set(stems)];
}

export function slackQuickSearchUserIds(matches) {
  const ids = new Set();
  for (const match of matches) {
    if (/^[UW][A-Z0-9]{1,63}$/.test(match.userId)) ids.add(match.userId);
    for (const [, id] of match.text.matchAll(/<@([UW][A-Z0-9]{1,63})(?:\|[^>]*)?>/g)) ids.add(id);
  }
  return [...ids];
}

// The overlay's row: enough to label a hit and open it in its channel or
// thread. Names come from what the caller already knows (no lookups) before
// Slack's own labels. Keyword retrieval can rank a partial match (often bot
// traffic) above the exact message, so a page is reordered by how many typed
// words each hit contains, keeping Slack's order between equals.
export function slackQuickSearchHits(matches, { query, userNames = new Map(), conversationNames = new Map() }) {
  const stems = quickSearchStems(query);
  return matches.map((match, rank) => {
    const text = decodeSlackMrkdwn(match.text, { userNames }).replace(/\s+/g, " ").trim().slice(0, 2_000);
    const lower = text.toLowerCase();
    return {
      rank,
      covered: stems.filter((stem) => lower.includes(stem)).length,
      hit: {
        id: match.id,
        conversationId: match.channelId,
        conversationType: match.conversationType,
        conversationName: conversationNames.get(match.channelId) ||
          (match.channelName !== match.channelId ? match.channelName : ""),
        ts: match.ts,
        threadTs: match.threadTs || null,
        userId: match.userId,
        userName: userNames.get(match.userId) || (match.userName === "Unknown author" ? "" : match.userName),
        text,
        permalink: match.permalink,
      },
    };
  }).sort((left, right) => right.covered - left.covered || left.rank - right.rank)
    .map(({ hit }) => hit);
}
