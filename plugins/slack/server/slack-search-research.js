// Per-answer, read-only MCP boundary. Slack credentials never enter the child CLI.
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isSlackConversationId, isSlackTimestamp, compareSlackTimestamps } from "./slack-common.js";
import { normalizeSlackSearchMatches, slackSearchAccess, SlackSearchError } from "./slack-search-model.js";

const SEARCH = "slack_search_public_and_private";
const CHANNEL = "slack_read_channel";
const THREAD = "slack_read_thread";
const TOOL_NAMES = Object.freeze([SEARCH, CHANNEL, THREAD]);
const MAX_REQUEST_BYTES = 24_000;
const MAX_UPSTREAM_BYTES = 350_000;
const MAX_RESULT_CHARS = 80_000;
const MAX_TOTAL_CHARS = 350_000;
const MAX_SOURCES = 100;
const SOURCE_CHARS = 6_000;
const PROTOCOL_VERSION = "2025-06-18";
const stringProperty = { type: "string" };
const TOOL_DEFINITIONS = [
  { name: SEARCH, description: "Search authorized Slack conversations, including permitted DMs. Try concise keywords and a natural-language question; refine searches when results are weak. Selected app filters are always enforced. Results contain citation source IDs. Read a promising conversation or thread before concluding.",
    inputSchema: { type: "object", properties: {
      keywords: { type: "array", items: stringProperty, maxItems: 12 }, filters: stringProperty, natural_language_query: stringProperty,
      cursor: stringProperty, limit: { type: "integer", minimum: 1, maximum: 10 },
      sort: { type: "string", enum: ["score", "timestamp"] }, sort_dir: { type: "string", enum: ["asc", "desc"] },
    }, additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } },
  { name: CHANNEL, description: "Read messages around a search result, including DMs. Use the channel ID and a narrow oldest/latest timestamp window from a search result. Only previously discovered conversations are available. Results include citation source IDs.",
    inputSchema: { type: "object", properties: { channel_id: stringProperty, oldest: stringProperty, latest: stringProperty,
      cursor: stringProperty, limit: { type: "integer", minimum: 1, maximum: 40 } }, required: ["channel_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } },
  { name: THREAD, description: "Read a discovered Slack thread to establish its question, follow-up discussion, and resolution. Use threadTs from a search result, or its ts for a parent. Results include citation source IDs.",
    inputSchema: { type: "object", properties: { channel_id: stringProperty, message_ts: stringProperty, oldest: stringProperty,
      latest: stringProperty, cursor: stringProperty, limit: { type: "integer", minimum: 1, maximum: 40 } },
    required: ["channel_id", "message_ts"], additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true } },
];

function failure(code, message, status = 502, retryAfterMs) { return new SlackSearchError(code, message, status, retryAfterMs); }
function aborted() { return failure("cancelled", "Slack research was cancelled.", 499); }
function plainObject(value) { return value && typeof value === "object" && !Array.isArray(value); }
function boundedString(value, max = 4_000) {
  if (value === undefined) return "";
  if (typeof value !== "string" || value.length > max || /\0/.test(value)) throw failure("invalid_research_call", "Provide bounded Slack research arguments.", 400);
  return value.trim();
}
function limit(value, max, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw failure("invalid_research_call", "Use a positive message limit.", 400);
  return Math.min(value, max);
}
function dateTs(value) { return value ? `${Date.parse(`${value}T00:00:00Z`) / 1_000}.000000` : ""; }
function boundedTimestamp(value) {
  let ts = boundedString(value, 32);
  // History windows commonly use whole Unix seconds; Slack accepts those too.
  if (/^\d{1,16}$/.test(ts)) ts += ".000000";
  if (ts && !isSlackTimestamp(ts)) throw failure("invalid_research_call", "Use a valid Slack message timestamp.", 400);
  return ts;
}
function safeMessage(error) {
  // Only our authored messages may cross this boundary; neither fetch errors nor
  // an upstream error body can disclose a token, endpoint headers, or raw evidence.
  return error instanceof SlackSearchError ? error.message : "Slack research could not complete this read. Try a narrower search.";
}
function toolError(error) { return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: error?.code || "research_failed", message: safeMessage(error) }) }] }; }

async function readLimitedBody(body, maximum, signal) {
  if (!body) return "";
  let bytes = 0;
  const chunks = [];
  for await (const chunk of body) {
    if (signal?.aborted) throw aborted();
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maximum) throw failure("research_response_too_large", "Slack returned too much context. Retry with a smaller limit.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function decodeRpc(text, id) {
  try { const result = JSON.parse(text); if (result.id === id) return result; } catch { /* May be streamable HTTP SSE. */ }
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    try { const result = JSON.parse(data); if (result.id === id) return result; } catch { /* Ignore unrelated SSE events. */ }
  }
  throw failure("invalid_mcp_response", "Slack returned an unreadable research response.");
}
function retryAfter(headers) {
  const seconds = Number(headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1_000, 60_000) : 60_000;
}

function createUpstream({ identity, fetchImpl, endpoint, signal, timeoutMs }) {
  let nextId = 0;
  const headers = { Authorization: `Bearer ${identity.token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  return async function rpc(method, params, notification = false) {
    if (signal.aborted) throw aborted();
    const id = notification ? undefined : ++nextId;
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let response;
    try {
      response = await fetchImpl(endpoint, { method: "POST", headers: { ...headers }, redirect: "error", signal: requestSignal,
        body: JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) }) });
      if (response.status === 429) throw failure("rate_limited", "Slack is limiting research requests. Try again shortly.", 429, retryAfter(response.headers));
      if (!response.ok) throw failure("slack_mcp_unavailable", "Slack MCP is unavailable. Check the Slack app's MCP setting and permissions.", 502);
      const session = response.headers.get("mcp-session-id");
      if (session && session.length <= 1_024 && !/[\r\n]/.test(session)) headers["Mcp-Session-Id"] = session;
      const text = await readLimitedBody(response.body, MAX_UPSTREAM_BYTES, requestSignal);
      if (notification) return null;
      const payload = decodeRpc(text, id);
      if (payload.error) throw failure("slack_mcp_error", "Slack could not complete this research request. Try a narrower query.");
      if (!plainObject(payload.result)) throw failure("invalid_mcp_response", "Slack returned an unreadable research response.");
      if (method === "initialize") headers["MCP-Protocol-Version"] = boundedString(payload.result.protocolVersion, 64) || PROTOCOL_VERSION;
      return payload.result;
    } catch (error) {
      if (signal.aborted) throw aborted();
      if (error instanceof SlackSearchError) throw error;
      if (requestSignal.aborted) throw failure("research_timeout", "The Slack read timed out. Try a narrower query.", 504);
      throw failure("slack_mcp_unavailable", "Slack MCP could not be reached. Try again shortly.", 502);
    } finally { if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
  };
}

function checkEndpoint(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { throw failure("invalid_mcp_endpoint", "Use the official Slack MCP endpoint or a loopback test fixture.", 400); }
  const official = url.href === "https://mcp.slack.com/mcp";
  const fixture = url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((!official && !fixture) || url.username || url.password || url.hash) {
    throw failure("invalid_mcp_endpoint", "Use the official Slack MCP endpoint or a loopback test fixture.", 400);
  }
}

function cleanName(value) { return value.replace(/\s+[^\s@]+@[^\s]+/g, "").replace(/^#/, "").trim().slice(0, 256); }
function author(line, search = false) {
  const match = line.match(search ? /^From: (.*?)\s*\(ID: ([UW][A-Z0-9]+)\)\s*$/ : /^From: (.*?)\s*\(([UW][A-Z0-9]+)\)\s*$/);
  return match ? { author_name: cleanName(match[1]), author_user_id: match[2] } : null;
}
function parsePermalink(raw, channelId, ts) {
  try {
    const value = raw.match(/^\[[^\]\r\n]{1,80}\]\((https:\/\/[^\s)]+)\)$/)?.[1] || raw;
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !(url.hostname.endsWith(".slack.com") || url.hostname.endsWith(".slack-gov.com")) ||
        url.pathname !== `/archives/${channelId}/p${ts.replace(".", "")}` ||
        (url.searchParams.has("cid") && url.searchParams.get("cid") !== channelId)) return null;
    const threadTs = url.searchParams.get("thread_ts");
    if (threadTs && !isSlackTimestamp(threadTs)) return null;
    return { permalink: url.href, ...(threadTs ? { thread_ts: threadTs } : {}) };
  } catch { return null; }
}
function parseSearch(markdown) {
  const rows = [];
  for (const section of markdown.split(/^### Result \d+ of \d+\s*$/m).slice(1)) {
    const lines = section.trimStart().split("\n");
    const channel = lines[0]?.match(/^Channel: (.*?)\s*\(ID: ([CDG][A-Z0-9]+)\)\s*$/);
    // Slack inserts the participant list for direct and group conversations.
    // It is presentation metadata, not another message or a source of authority.
    let index = 1;
    if (/^Participants: [^\r\n]{1,4000}$/.test(lines[index] || "")) index++;
    const who = author(lines[index++] || "", true);
    if (!channel || !who || !/^Time: /.test(lines[index++] || "")) continue;
    const ts = lines[index++]?.match(/^Message_ts: (\d+\.\d{6})\s*$/)?.[1];
    if (!ts || !isSlackTimestamp(ts)) continue;
    if (/^Reply count: \d+\s*$/.test(lines[index] || "")) index++;
    const link = lines[index++]?.match(/^Permalink: (.+)$/)?.[1];
    const permalink = link && parsePermalink(link, channel[2], ts);
    if (!permalink || !/^Text:/.test(lines[index] || "")) continue;
    const content = [lines[index].replace(/^Text: ?/, ""), ...lines.slice(index + 1)].join("\n").replace(/\n---\s*$/, "").trim();
    if (!content) continue;
    rows.push({ channel_id: channel[2], channel_name: cleanName(channel[1]), message_ts: ts, ...who, ...permalink, content });
  }
  return rows;
}
function readContent(lines, start) {
  // Detailed reads append presentation-only reaction/file/thread summaries.
  // Authoritative hydration verifies every newly cited excerpt before publishing.
  return lines.slice(start).join("\n").replace(/\n(?:Thread: \d+ replies?[^\n]*|Reactions: [^\n]*|Files: [\s\S]*)[\s\S]*$/, "").trim();
}
function readSections(markdown, name) {
  if (name !== THREAD) return markdown.split(/^=== Message from /m).slice(1);
  const parts = markdown.split(/^(=== THREAD PARENT MESSAGE ===|--- Reply \d+ of \d+ ---)[ \t]*\r?$/m);
  const sections = [];
  for (let index = 1; index < parts.length; index += 2) {
    let section = parts[index + 1];
    const replyTotal = parts[index + 2]?.match(/^--- Reply 1 of (\d+) ---$/)?.[1];
    // Slack's detailed thread format puts this heading after the parent body.
    // Recognize only the parent → first-reply boundary with the same count:
    // similarly worded lines in a message remain evidence, not framing.
    if (parts[index] === "=== THREAD PARENT MESSAGE ===" && replyTotal) {
      section = section.replace(new RegExp(`\\n=== THREAD REPLIES \\(${replyTotal} total\\) ===[ \\t\\r\\n]*$`), "");
    }
    sections.push(section);
  }
  return sections;
}
function parseRead(markdown, name, args, known) {
  const rows = [];
  for (const section of readSections(markdown, name)) {
    const lines = section.trimStart().split("\n");
    const header = name === THREAD ? author(lines[0] || "") : lines[0]?.match(/^(.*?)\s*\(([UW][A-Z0-9]+)\) at .+ ===\s*$/);
    if (!header || (name === THREAD && !/^Time: /.test(lines[1] || ""))) continue;
    const index = name === THREAD ? 2 : 1;
    const ts = lines[index]?.match(/^Message TS: (\d+\.\d{6})\s*$/)?.[1];
    if (!ts || !isSlackTimestamp(ts)) continue;
    const content = readContent(lines, index + 1);
    if (!content) continue;
    const who = name === THREAD ? header : { author_name: cleanName(header[1]), author_user_id: header[2] };
    const url = new URL(known.permalink);
    url.pathname = `/archives/${args.channel_id}/p${ts.replace(".", "")}`;
    url.search = "";
    if (name === THREAD) { url.searchParams.set("thread_ts", args.message_ts); url.searchParams.set("cid", args.channel_id); }
    rows.push({ channel_id: args.channel_id, channel_name: known.channelName, channel_type: known.conversationType,
      message_ts: ts, ...who, permalink: url.href, ...(name === THREAD ? { thread_ts: args.message_ts } : {}), content });
  }
  return rows;
}
function unpackContent(result) {
  if (result.isError) throw failure("slack_research_read_failed", "Slack could not perform that read. Check the query or try another result.");
  if (!Array.isArray(result.content)) throw failure("invalid_mcp_response", "Slack returned an unreadable research result.");
  const blocks = result.content.filter((block) => block.type === "text" && typeof block.text === "string");
  if (blocks.length !== 1) throw failure("invalid_mcp_response", "Slack returned an unreadable research result.");
  let value;
  try { value = JSON.parse(blocks[0].text); } catch { throw failure("invalid_mcp_response", "Slack returned an unreadable research result."); }
  const markdown = value?.results ?? value?.messages;
  if (typeof markdown !== "string") throw failure("invalid_mcp_response", "Slack returned an unreadable research result.");
  if (markdown.length > MAX_RESULT_CHARS) throw failure("research_response_too_large", "Slack returned too much context. Retry with a smaller limit.");
  const pagination = typeof value.pagination_info === "string" ? value.pagination_info : "";
  const cursor = pagination.match(/(?:cursor\s+`([^`]+)`|cursor:\s*(\S+))/i);
  return { markdown, nextCursor: (cursor?.[1] || cursor?.[2] || "").slice(0, 4_000) };
}

function constrainArguments(name, raw, filters, channelTypes, registry) {
  if (!plainObject(raw)) throw failure("invalid_research_call", "Provide Slack research arguments.", 400);
  const cursor = boundedString(raw.cursor, 4_000);
  if (name === SEARCH) {
    const keywords = raw.keywords === undefined ? [] : raw.keywords;
    if (!Array.isArray(keywords) || keywords.length > 12) throw failure("invalid_research_call", "Use up to twelve search keywords.", 400);
    const terms = keywords.map((word) => boundedString(word, 200)).filter(Boolean);
    const clauses = [boundedString(raw.filters, 2_000)];
    if (filters.channel) clauses.push(`in:<#${filters.channel}>`);
    if (filters.from) clauses.push(`from:<@${filters.from}>`);
    if (filters.after) clauses.push(`after:${filters.after}`);
    if (filters.before) clauses.push(`before:${filters.before}`);
    const natural = boundedString(raw.natural_language_query);
    if (!terms.length && !clauses.some(Boolean) && !natural && !cursor) throw failure("invalid_research_call", "Provide search keywords or a question.", 400);
    return { keywords: terms, filters: clauses.filter(Boolean).join(" "), natural_language_query: natural,
      channel_types: channelTypes.join(","), content_types: "messages", include_context: false, include_bots: true,
      response_format: "detailed", limit: limit(raw.limit, 10, 8), sort: raw.sort === "timestamp" ? "timestamp" : "score",
      sort_dir: raw.sort_dir === "asc" ? "asc" : "desc", ...(cursor ? { cursor } : {}) };
  }
  const channel = boundedString(raw.channel_id, 64);
  if (!isSlackConversationId(channel) || (filters.channel && filters.channel !== channel) ||
      ![...registry.values()].some((source) => source.channelId === channel)) {
    throw failure("unknown_research_conversation", "Read a conversation returned by search first.", 400);
  }
  let oldest = boundedTimestamp(raw.oldest), latest = boundedTimestamp(raw.latest);
  const floor = dateTs(filters.after), ceiling = dateTs(filters.before);
  if (floor && (!oldest || compareSlackTimestamps(oldest, floor) < 0)) oldest = floor;
  if (ceiling && (!latest || compareSlackTimestamps(latest, ceiling) > 0)) latest = ceiling;
  if (oldest && latest && compareSlackTimestamps(oldest, latest) >= 0) throw failure("invalid_research_call", "The read window is outside the selected dates.", 400);
  const args = { channel_id: channel, limit: limit(raw.limit, 40, 30), response_format: "detailed",
    ...(cursor ? { cursor } : {}), ...(oldest ? { oldest } : {}), ...(latest ? { latest } : {}) };
  if (name === THREAD) {
    const ts = boundedTimestamp(raw.message_ts);
    // A discovered reply is named by its own ts (the prompt carries no
    // threadTs) or its parent's; either way Slack is asked for the parent.
    const known = ts && [...registry.values()].find((source) => source.channelId === channel &&
      (source.ts === ts || source.threadTs === ts));
    if (!known) throw failure("unknown_research_thread", "Read a thread discovered in search results first.", 400);
    args.message_ts = known.threadTs || ts;
  }
  return args;
}
function withinFilters(row, filters, name) {
  if (filters.channel && row.channel_id !== filters.channel) return false;
  // An author filter finds the relevant discussions; their replies from other
  // people are essential context and stay eligible during expansion reads.
  if (name === SEARCH && filters.from && row.author_user_id !== filters.from) return false;
  const after = dateTs(filters.after), before = dateTs(filters.before);
  return (!after || compareSlackTimestamps(row.message_ts, after) >= 0) && (!before || compareSlackTimestamps(row.message_ts, before) < 0);
}
function authenticated(request, token) {
  const expected = Buffer.from(`Bearer ${token}`), actual = Buffer.from(request.headers.authorization || "");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
function sendJson(response, status, body) {
  if (response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(body === undefined ? undefined : JSON.stringify(body));
}

export async function createSlackSearchResearch({ identity, filters = {}, seedSources = [], signal, beforeCall = async () => {},
  afterCall = async () => {}, fetchImpl = fetch, endpoint = "https://mcp.slack.com/mcp", timeoutMs = 15_000, maxCalls = 12, maxSearches = 6 } = {}) {
  if (!identity?.token || !identity.teamId) throw failure("slack_not_configured", "Connect Slack before researching an answer.", 503);
  checkEndpoint(endpoint);
  identity = structuredClone(identity);
  filters = structuredClone(filters);
  const controller = new AbortController();
  const relay = () => controller.abort();
  signal?.addEventListener("abort", relay, { once: true });
  if (signal?.aborted) controller.abort();
  const rpc = createUpstream({ identity, fetchImpl, endpoint, signal: controller.signal, timeoutMs });
  const channelTypes = slackSearchAccess(identity.searchCapabilities).channelTypes;
  if (!channelTypes.length) {
    signal?.removeEventListener("abort", relay);
    throw failure("slack_search_scope_missing", "Slack search permissions are unavailable.", 403);
  }
  const registry = new Map();
  let sourceChars = 0;
  for (const source of seedSources.slice(0, MAX_SOURCES)) {
    const chars = JSON.stringify(source).length;
    if (sourceChars + chars > MAX_TOTAL_CHARS) break;
    registry.set(source.id, structuredClone(source));
    sourceChars += chars;
  }
  const stats = { calls: 0, searches: 0, outputChars: 0, limited: false };
  let server, closed = false;
  const sockets = new Set();
  async function close() {
    if (closed) return;
    closed = true;
    controller.abort();
    signal?.removeEventListener("abort", relay);
    for (const socket of sockets) socket.destroy();
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
  }
  async function callTool(params) {
    const name = params?.name;
    if (!TOOL_NAMES.includes(name)) throw failure("research_tool_denied", "Only Slack search and conversation reads are available.", 403);
    if (closed || controller.signal.aborted) throw aborted();
    const args = constrainArguments(name, params.arguments ?? {}, filters, channelTypes, registry);
    if (stats.calls >= Math.min(12, maxCalls) || (name === SEARCH && stats.searches >= Math.min(6, maxSearches))) {
      stats.limited = true;
      throw failure("research_budget_exhausted", "The research read budget is exhausted. Answer from the evidence already gathered.", 429);
    }
    // Reserve before awaiting a callback: concurrent model calls cannot race the cap.
    stats.calls++;
    if (name === SEARCH) stats.searches++;
    await beforeCall(name, structuredClone(args));
    let result, error;
    try { result = await rpc("tools/call", { name, arguments: args }); } catch (caught) { error = caught; }
    await afterCall(name, error);
    if (closed || controller.signal.aborted) throw aborted();
    if (error) throw error;
    let unpacked;
    try { unpacked = unpackContent(result); }
    catch (error) { if (error.code === "research_response_too_large") stats.limited = true; throw error; }
    const { markdown, nextCursor } = unpacked;
    if (stats.outputChars + markdown.length > MAX_TOTAL_CHARS) {
      stats.limited = true;
      throw failure("research_budget_exhausted", "The research context budget is exhausted. Answer from the evidence already gathered.", 429);
    }
    stats.outputChars += markdown.length;
    const known = [...registry.values()].find((source) => source.channelId === args.channel_id);
    const rawRows = (name === SEARCH ? parseSearch(markdown) : parseRead(markdown, name, args, known)).filter((row) => withinFilters(row, filters, name));
    const sources = [];
    // normalizeSlackSearchMatches intentionally caps each call to twenty. Reads
    // may return forty, so normalize bounded batches without raising its contract.
    for (let offset = 0; offset < Math.min(rawRows.length, 40); offset += 20) {
      for (const source of normalizeSlackSearchMatches({ results: { messages: rawRows.slice(offset, offset + 20) } }, identity.teamId, channelTypes)) {
        const chars = JSON.stringify(source).length;
        if (!registry.has(source.id) && registry.size < MAX_SOURCES && sourceChars + chars <= MAX_TOTAL_CHARS) {
          registry.set(source.id, { ...source, text: source.text.slice(0, SOURCE_CHARS), researchCandidate: true });
          sourceChars += chars;
        }
        const existing = registry.get(source.id);
        if (existing && !existing.threadTs && source.threadTs) existing.threadTs = source.threadTs;
        if (!existing) stats.limited = true;
        if (registry.has(source.id)) sources.push(registry.get(source.id));
      }
    }
    return { content: [{ type: "text", text: JSON.stringify({ sources, nextCursor: nextCursor || null,
      remainingCalls: Math.max(0, Math.min(12, maxCalls) - stats.calls), remainingSearches: Math.max(0, Math.min(6, maxSearches) - stats.searches),
      ...(sources.length ? {} : { note: "No citable messages matched. Try different terms or another conversation; do not infer an answer from this result." }) }) }] };
  }
  const token = randomBytes(32).toString("hex");
  async function handle(request, response) {
    if (!authenticated(request, token)) return sendJson(response, 401, { error: "Unauthorized" });
    if (request.headers.origin || request.url !== "/mcp") return sendJson(response, 403, { error: "Forbidden" });
    if (request.method !== "POST") return sendJson(response, 405, { error: "Method not allowed" });
    let body;
    try { body = JSON.parse(await readLimitedBody(request, MAX_REQUEST_BYTES, controller.signal)); }
    catch { return sendJson(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid request" } }); }
    if (!plainObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") return sendJson(response, 400, { error: "Invalid request" });
    const id = body.id;
    if (id === undefined && body.method.startsWith("notifications/")) return sendJson(response, 202);
    if (id === undefined || (typeof id !== "string" && typeof id !== "number")) return sendJson(response, 400, { error: "Invalid request id" });
    let result;
    if (body.method === "initialize") result = { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "scriptorium-slack-research", version: "1.0.0" } };
    else if (body.method === "ping") result = {};
    else if (body.method === "tools/list") result = { tools: TOOL_DEFINITIONS };
    else if (body.method === "tools/call") { try { result = await callTool(body.params); } catch (error) { result = toolError(error); } }
    else return sendJson(response, 200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
    sendJson(response, 200, { jsonrpc: "2.0", id, result });
  }
  try {
    await rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "scriptorium-slack-research", version: "1.0.0" } });
    await rpc("notifications/initialized", null, true);
    const catalog = await rpc("tools/list", {});
    const available = new Set((Array.isArray(catalog.tools) ? catalog.tools : []).map((tool) => tool.name));
    if (!TOOL_NAMES.every((name) => available.has(name))) throw failure("slack_mcp_tools_unavailable", "Slack MCP is missing the required search or conversation-read tools.", 503);
    if (controller.signal.aborted) throw aborted();
    server = http.createServer((request, response) => { handle(request, response).catch(() => sendJson(response, 500, { error: "Research request failed" })); });
    server.requestTimeout = 20_000;
    server.headersTimeout = 5_000;
    server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    if (controller.signal.aborted) throw aborted();
    return { url: `http://127.0.0.1:${server.address().port}/mcp`, token, toolNames: [...TOOL_NAMES],
      getSources: () => [...registry.values()].map((source) => structuredClone(source)), stats: () => ({ ...stats, reads: stats.calls - stats.searches, sources: registry.size }), close };
  } catch (error) { await close(); throw error; }
}
