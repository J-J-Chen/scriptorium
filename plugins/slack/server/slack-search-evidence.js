// Slack MCP returns human-readable Markdown. Its parsed records are candidates,
// not authority for browser citations. Hydrate cited additions through exact
// Web API reads before publishing; never enter Messages caches/read receipts.
import { isSlackConversationId, isSlackTimestamp } from "./slack-common.js";
import { normalizeSlackSearchMatches, slackSearchAccess, SlackSearchError, validateSlackSearchAnswer } from "./slack-search-model.js";

function invalidCitation(reason) {
  const error = new SlackSearchError("invalid_answer", "A cited Slack message could not be verified. Try answering again.", 502);
  error.verificationReason = reason;
  return error;
}

function comparableText(value) {
  // MCP adds display labels to Slack mentions while the Web API often returns
  // only the same IDs. Compare identities, never the provider's display labels.
  return String(value || "").replace(/\r\n/g, "\n")
    .replace(/<([@#][A-Z0-9]+)\|[^>\r\n]*>/g, "<$1>")
    .replace(/\nAttachment: \[no preview available\]\s*$/, "").trim();
}

function matchesExcerpt(text, excerpt) {
  if (!excerpt) return false;
  if (comparableText(text).startsWith(excerpt)) return true;
  // Detailed MCP reads display Slack's three escaped characters. Decode only
  // the authoritative body, once; search excerpts may retain the raw escapes.
  const displayed = text.replace(/&(amp|lt|gt);/g, (entity) => entity === "&amp;" ? "&" : entity === "&lt;" ? "<" : ">");
  return comparableText(displayed).startsWith(excerpt);
}

function canonicalPermalink(link, source) {
  let url;
  try { url = new URL(link.permalink); } catch { throw invalidCitation("invalid_permalink"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      !(url.hostname.endsWith(".slack.com") || url.hostname.endsWith(".slack-gov.com")) ||
      url.pathname !== `/archives/${source.channelId}/p${source.ts.replace(".", "")}` ||
      (url.searchParams.has("cid") && url.searchParams.get("cid") !== source.channelId)) throw invalidCitation("invalid_permalink");
  const threadTs = url.searchParams.get("thread_ts");
  if (url.searchParams.has("thread_ts") && !isSlackTimestamp(threadTs)) throw invalidCitation("invalid_permalink");
  return { permalink: url.href, threadTs };
}

export async function verifySlackResearchCitations({ answer, seeds, candidates, identity, call, resolveConversation, resolveDisplay = async () => ({}) }) {
  if (!Array.isArray(candidates) || candidates.length > 100) throw invalidCitation("candidate_limit");
  const available = new Map(candidates.map((source) => [source.id, source]));
  for (const seed of seeds) available.set(seed.id, seed);
  validateSlackSearchAnswer(answer, [...available.values()]);
  const ids = [...new Set(answer.paragraphs.flatMap((paragraph) => paragraph.sourceIds))];
  const verified = new Map(seeds.map((source) => [source.id, source]));
  const additions = ids.filter((id) => !verified.has(id));
  const rejected = [];
  for (const [index, id] of additions.entries()) {
    if (index >= 12) { rejected.push({ id, reason: "citation_limit" }); continue; }
    try {
      const source = await hydrateCitation(available.get(id), { seeds, identity, call, resolveConversation, resolveDisplay });
      verified.set(id, source);
    } catch (error) {
      // Only failed source proofs are recoverable. Access failures, cancellation,
      // timeouts and upstream rate limits must still stop the operation.
      if (!(error instanceof SlackSearchError) || !error.verificationReason) throw error;
      rejected.push({ id, reason: error.verificationReason });
    }
  }
  return { sources: [...verified.values()], rejected, limited: additions.length > 12 };
}

async function hydrateCitation(source, { seeds, identity, call, resolveConversation, resolveDisplay }) {
  if (!isSlackConversationId(source?.channelId) || !isSlackTimestamp(source?.ts) ||
      (source.threadTs && !isSlackTimestamp(source.threadTs))) throw invalidCitation("invalid_source");
  const conversation = await resolveConversation(source.channelId);
  // Search/read presentation can omit or misidentify the thread parent. The
  // canonical Slack permalink supplies it before selecting the exact read.
  const link = canonicalPermalink(await call("chat.getPermalink", { channel: source.channelId, message_ts: source.ts }), source);
  const isReply = link.threadTs && link.threadTs !== source.ts;
  const payload = await call(isReply ? "conversations.replies" : "conversations.history", {
    channel: source.channelId, ...(isReply ? { ts: link.threadTs } : {}),
    oldest: source.ts, latest: source.ts, inclusive: true, limit: 2,
  });
  const message = payload.messages?.find((row) => row.ts === source.ts && !row.subtype?.includes("deleted"));
  if (!message || typeof message.text !== "string") throw invalidCitation("missing_message");
  if (source.userId && source.userId !== message.user) throw invalidCitation("author_mismatch");
  // A Slack message can itself contain text that resembles MCP metadata.
  // Matching the observed excerpt to the actual body prevents that text from
  // minting a citation to an unrelated real message. Truncation is a prefix.
  const excerpt = comparableText(source.text);
  if (!matchesExcerpt(message.text, excerpt)) throw invalidCitation("text_mismatch");
  const display = await resolveDisplay({ channelId: source.channelId, userId: message.user, peerUserId: conversation.peerUserId });
  const channelName = conversation.name || display.channelName || source.channelId;
  // A seed's userName falls back to the bare id (or "Unknown author") when the
  // search result carried no author name; a name the directory knows beats it.
  const seedName = seeds.find((seed) => seed.userId === message.user)?.userName || "";
  const namedSeed = seedName && seedName !== message.user && seedName !== "Unknown author" ? seedName : "";
  const userName = namedSeed || display.userName || seedName || message.user;
  const [normalized] = normalizeSlackSearchMatches({ results: { messages: [{
    team_id: identity.teamId, channel_id: source.channelId, channel_name: channelName,
    channel_type: conversation.type, author_user_id: message.user,
    author_name: userName, message_ts: message.ts, thread_ts: message.thread_ts,
    content: message.text, permalink: link.permalink,
  }] } }, identity.teamId, slackSearchAccess(identity.searchCapabilities).channelTypes);
  if (!normalized || normalized.id !== source.id) throw invalidCitation("invalid_source");
  return normalized;
}
