#!/usr/bin/env node
// Real server wiring, with loopback Slack and a fake Codex executable. No live
// credentials, inference, notifications, or existing workspace state are used.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { bootProbeServer, check, finish, tmpDir } from "./probe-lib.mjs";

const tmp = tmpDir("search-transport", { reap: true });
const fakeCodex = path.join(tmp, "codex");
const callsFile = path.join(tmp, "codex-calls.jsonl");
const TOKEN = "xoxp-search-fixture-only";
const CONTENT = "RTS_FIXTURE_CONTENT_DO_NOT_STORE_98417";
const ANSWER = "CODEX_FIXTURE_OUTPUT_DO_NOT_STORE_71984";
const QUESTION = "Where was the permission decision made?";
// The Messages "/" overlay's quick search: any query naming "quickfixture" gets
// a thread reply (its permalink names the root, like real RTS, with no
// thread_ts field) and that root (its permalink names itself), then a page 2.
const QUICK_QUERY = "quickfixture rollout";
const QUICK_TEXT = "QUICK_FIXTURE_HIT_TEXT_DO_NOT_LOG_52801";
const QUICK_ROOT_TS = "1712345680.000100";
const QUICK_REPLY_TS = "1712345681.000200";
const QUICK_PAGE2_TS = "1712345682.000300";
const QUICK_RAW_CURSOR = "c2xhY2stcmF3LWN1cnNvci1maXh0dXJl";
const READ_RECEIPT_OR_WRITE = /^(conversations\.(mark|join|leave|open|close|archive|unarchive|create|invite|kick|rename|set)|chat\.|reactions\.(add|remove)|subscriptions\.|files\.(upload|delete|getUploadURLExternal|completeUploadExternal)|pins\.|stars\.|reminders\.|dnd\.|users\.(setPresence|profile\.set))/;
const calls = [];
let identity = "U0123VIEWER";
let searchScopes = "search:read.public";
let conversationResults = false;
let harness;

// This fake process uses the same authenticated MCP boundary as the real CLI.
// Only the separate runner probe uses a loopback model provider.
async function fakeCli(fixtureConstants) {
  const fs = await import("node:fs");
  const args = process.argv.slice(2);
  if (args.includes("login")) { console.error("Logged in using ChatGPT"); return; }
  if (!args.includes("exec")) return;
  fs.appendFileSync(fixtureConstants.callsFile, JSON.stringify({ kind: "exec" }) + "\n");
  for await (const _chunk of process.stdin) { /* consume question without logging */ }
  const setting = args.find((value) => value.startsWith("mcp_servers.rv_slack="));
  const url = JSON.parse(setting.match(/url=("[^"]+")/)[1]);
  let id = 0;
  async function rpc(method, params) {
    const response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${process.env.RV_SLACK_RESEARCH_TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const body = await response.json();
    if (body.error || body.result?.isError) throw new Error("Fixture MCP operation failed");
    return body.result;
  }
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" } });
  const catalog = await rpc("tools/list", {});
  if (catalog.tools.length !== 3) throw new Error("Unexpected tool catalog");
  let result;
  for (const keywords of [["permission"], ["approval"]]) {
    result = await rpc("tools/call", { name: "slack_search_public_and_private", arguments: { keywords, natural_language_query: "Where was the decision made?" } });
    if (!JSON.parse(result.content[0].text).sources.length) throw new Error("Search did not expose its sources");
  }
  result = await rpc("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C0123PUBLIC", message_ts: "1712345678.000100" } });
  const data = JSON.parse(result.content.find((item) => item.type === "text").text);
  const source = data.sources.find((item) => item.ts === "1712345679.000100");
  if (!source) throw new Error("Missing final evidence");
  const answer = { paragraphs: [{ text: fixtureConstants.ANSWER, sourceIds: [source.id] }], insufficientEvidence: false };
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 10 } }));
}
fs.writeFileSync(fakeCodex, `#!/usr/bin/env node\n(${fakeCli.toString()})(${JSON.stringify({ callsFile, ANSWER })}).catch(() => process.exit(1));\n`, { mode: 0o700 });

const MCP_TOOLS = ["slack_search_public_and_private", "slack_read_channel", "slack_read_thread"];
const mcpCalls = [];
function mockMcp(body, res) {
  if (!body.id) { res.writeHead(202); res.end(); return; }
  let result;
  if (body.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  if (body.method === "tools/list") result = { tools: [...MCP_TOOLS, "slack_send_message"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {}, additionalProperties: true } })) };
  if (body.method === "tools/call") {
    mcpCalls.push(body.params);
    const isThread = body.params.name === "slack_read_thread";
    const text = isThread
      ? `=== THREAD PARENT MESSAGE ===\nFrom: Fixture Person (U0123SOURCE)\nTime: 2024-04-05\nMessage TS: 1712345678.000100\n${CONTENT}\n\n--- Reply 1 of 1 ---\nFrom: Fixture Person (U0123SOURCE)\nTime: 2024-04-05\nMessage TS: 1712345679.000100\nSupporting fixture conclusion.`
      : `# Search Results\n\n### Result 1 of 1\nChannel: #product (ID: C0123PUBLIC)\nFrom: Fixture Person (ID: U0123SOURCE)\nTime: 2024-04-05\nMessage_ts: 1712345678.000100\nPermalink: [link](https://fixture.slack.com/archives/C0123PUBLIC/p1712345678000100)\nText: ${CONTENT}\n\n---`;
    result = { content: [{ type: "text", text: JSON.stringify({ [isThread ? "messages" : "results"]: text, pagination_info: "No more messages." }) }] };
  }
  res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
}

const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let body = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { /* unrelated fixture read */ }
  const url = new URL(req.url, "http://localhost");
  const method = url.pathname.replace(/^\/api\//, "");
  calls.push({ method, verb: req.method, query: url.search, body, contentType: req.headers["content-type"] || "", authorization: req.headers.authorization || "" });
  res.setHeader("Content-Type", "application/json");
  if (searchScopes !== null) res.setHeader("x-oauth-scopes", searchScopes);
  if (url.pathname === "/mcp") { mockMcp(body, res); return; }
  let payload;
  if (method === "auth.test") {
    payload = { ok: true, team_id: "T0123SEARCH", team: "Search Fixture", user_id: identity, user: "fixture", url: "https://fixture.slack.com/" };
  } else if (method === "assistant.search.info") {
    payload = { ok: true, is_ai_search_enabled: true };
  } else if (method === "assistant.search.context" && /quickfixture/i.test(String(body.query || ""))) {
    const hit = (ts, text, query = "") => ({
      author_name: "Fixture Person", author_user_id: "U0123SOURCE",
      team_id: "T0123SEARCH", channel_id: "C0123PUBLIC", channel_name: "product",
      message_ts: ts, content: `${QUICK_TEXT} ${text}`,
      permalink: `https://fixture.slack.com/archives/C0123PUBLIC/p${ts.replace(".", "")}${query}`,
    });
    payload = body.cursor === QUICK_RAW_CURSOR
      ? { ok: true, results: { messages: [hit(QUICK_PAGE2_TS, "rollout page two")] }, response_metadata: { next_cursor: "" } }
      : {
        ok: true,
        results: { messages: [
          hit(QUICK_REPLY_TS, "rollout reply", `?thread_ts=${QUICK_ROOT_TS}&cid=C0123PUBLIC`),
          hit(QUICK_ROOT_TS, "rollout root", `?thread_ts=${QUICK_ROOT_TS}&cid=C0123PUBLIC`),
        ] },
        response_metadata: { next_cursor: QUICK_RAW_CURSOR },
      };
  } else if (method === "assistant.search.context") {
    payload = {
      ok: true,
      results: { messages: [{
        author_name: "Fixture Person", author_user_id: "U0123SOURCE",
        team_id: "T0123SEARCH", channel_id: "C0123PUBLIC", channel_name: "product",
        message_ts: "1712345678.000100", content: CONTENT,
        permalink: "https://fixture.slack.com/archives/C0123PUBLIC/p1712345678000100",
        context_messages: { after: [{ text: "Supporting fixture context.", user_id: "U0123SOURCE", author_name: "Fixture Person", ts: "1712345679.000100" }] },
      }] }, response_metadata: { next_cursor: "" },
    };
    if (conversationResults) {
      const base = payload.results.messages[0];
      payload.results.messages.push(...[
        { channel_id: "D0123DIRECT", channel_name: "", channel_type: "im" },
        { channel_id: "G0123GROUP", channel_name: "Project discussion", channel_type: "mpim" },
        { channel_id: "C0123PRIVATE", channel_name: "Private project", channel_type: "private_channel" },
      ].map((conversation) => ({
        ...base, ...conversation,
        permalink: `https://fixture.slack.com/archives/${conversation.channel_id}/p1712345678000100`,
      })));
    }
  } else if (method === "conversations.info") {
    payload = req.method === "GET" && url.searchParams.get("channel") === "C0123PUBLIC"
      ? { ok: true, channel: { id: "C0123PUBLIC", name: "product", is_channel: true } }
      : { ok: false, error: "invalid_arguments" };
  } else if (method === "conversations.replies") {
    payload = req.method === "GET" && url.searchParams.get("ts") === "1712345678.000100"
      ? { ok: true, messages: [{ ts: "1712345679.000100", thread_ts: "1712345678.000100", user: "U0123SOURCE", text: "Supporting fixture conclusion." }] }
      : { ok: false, error: "invalid_arguments" };
  } else if (method === "chat.getPermalink") {
    payload = req.method === "GET" && url.searchParams.get("channel") === "C0123PUBLIC" && url.searchParams.get("message_ts") === "1712345679.000100"
      ? { ok: true, permalink: "https://fixture.slack.com/archives/C0123PUBLIC/p1712345679000100?thread_ts=1712345678.000100&cid=C0123PUBLIC" }
      : { ok: false, error: "invalid_arguments" };
  } else {
    payload = { ok: true, channels: [], users: [], messages: [], response_metadata: { next_cursor: "" } };
  }
  res.end(JSON.stringify(payload));
});

function storedTexts(dir) {
  const texts = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) texts.push(...storedTexts(file));
    else if (entry.isFile()) texts.push(fs.readFileSync(file).toString());
  }
  return texts.join("\n");
}

try {
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  harness = await bootProbeServer({ env: {
    REPORT_VIEWER_SLACK_API_BASE: `http://127.0.0.1:${upstream.address().port}`,
    REPORT_VIEWER_REAL_CODEX: fakeCodex,
    REPORT_VIEWER_SLACK_MCP_URL: `http://127.0.0.1:${upstream.address().port}/mcp`,
    REPORT_VIEWER_NOTIF: "0",
    REPORT_VIEWER_REPORTS_WATCH: "0",
    REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
    REPORT_VIEWER_CURSOR_USAGE: "0",
  } });
  const origin = `http://127.0.0.1:${harness.port}`;
  async function request(route, body) {
    const response = await fetch(`${origin}${route}`, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  // The overlay's route, read as text so a leak anywhere in the body shows.
  async function quickSearch(body, { raw = null, contentType = "application/json" } = {}) {
    const response = await fetch(`${origin}/api/slack/messages/search`, {
      method: "POST", headers: { "content-type": contentType }, body: raw ?? JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* asserted by the caller */ }
    return { status: response.status, headers: response.headers, text, body: json };
  }
  const rtsCalls = () => calls.filter((x) => x.method === "assistant.search.context");
  const historyFile = path.join(harness.stateDir, "slack-search-history.json");

  let result = await request("/api/slack/search/status");
  check("search status is unconfigured with isolated credentials", result.body.configured === false);
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  result = await request("/api/slack/search/status");
  check("search status uses the verified Slack and Codex identity", result.status === 200 && result.body.configured && result.body.identityKey && result.body.codex?.authenticated === true);
  check("status responses are never cacheable", result.headers.get("cache-control") === "no-store");
  check("status never invokes an answering model", !fs.existsSync(callsFile));
  check("status reports known public-only coverage and missing DM scopes", result.body.capabilitiesKnown === true && result.body.channelTypes?.join(",") === "public_channel" && result.body.missingScopes?.includes("search:read.im") && result.body.missingScopes?.includes("search:read.mpim"));

  // Messages "/" overlay quick search through the real route and transport.
  const historyBeforeQuick = fs.existsSync(historyFile);
  let quickStart = calls.length;
  let quick = await quickSearch({ query: `  ${QUICK_QUERY}  ` });
  const quickRts = calls.slice(quickStart).filter((x) => x.method === "assistant.search.context");
  check("quick search answers 200 no-store JSON", quick.status === 200 && quick.headers.get("cache-control") === "no-store" && /^application\/json/.test(quick.headers.get("content-type") || "") && quick.body?.ok === true && quick.body.cached === false && quick.body.query === QUICK_QUERY);
  const quickReply = quick.body?.matches?.find((x) => x.ts === QUICK_REPLY_TS);
  const quickRoot = quick.body?.matches?.find((x) => x.ts === QUICK_ROOT_TS);
  check("quick hits carry conversationId, ts and threadTs: a reply's parent comes from its permalink", quick.body?.matches?.length === 2 && quickReply?.conversationId === "C0123PUBLIC" && quickReply.threadTs === QUICK_ROOT_TS && quickReply.text.includes(QUICK_TEXT) && quickReply.conversationType === "public_channel");
  check("a quick root whose permalink names itself stays parentless", quickRoot?.conversationId === "C0123PUBLIC" && quickRoot.ts === QUICK_ROOT_TS && quickRoot.threadTs === null);
  const quickCall = quickRts[0];
  check("quick RTS is one JSON POST with keyword-only params and nothing in its URL", quickRts.length === 1 && quickCall.verb === "POST" && quickCall.query === "" && /^application\/json/.test(quickCall.contentType) && quickCall.authorization === `Bearer ${TOKEN}` && quickCall.body.query === QUICK_QUERY && quickCall.body.channel_types === "public_channel" && quickCall.body.content_types === "messages" && quickCall.body.disable_semantic_search === true && quickCall.body.include_context_messages === false && quickCall.body.limit === 20 && quickCall.body.sort === "score" && !("cursor" in quickCall.body));
  check("the token and raw Slack cursor never reach the quick search response", !quick.text.includes(TOKEN) && ![...quick.headers.values()].some((value) => value.includes(TOKEN)) && !quick.text.includes(QUICK_RAW_CURSOR) && /^[0-9a-f-]{36}$/.test(quick.body?.nextCursor || ""));
  const quickNext = quick.body?.nextCursor;
  quickStart = calls.length;
  quick = await quickSearch({ query: QUICK_QUERY });
  const repeatSame = quick.status === 200 && quick.body?.cached === true && quick.body.matches?.map((x) => x.id).join() === [quickReply?.id, quickRoot?.id].join();
  quick = await quickSearch({ query: QUICK_QUERY.toUpperCase().replace(" ", "   ") });
  check("an identical quick query within a minute is served without a new upstream call", repeatSame && quick.status === 200 && quick.body?.cached === true && calls.slice(quickStart).filter((x) => x.method === "assistant.search.context").length === 0);
  quickStart = calls.length;
  quick = await quickSearch({ query: QUICK_QUERY, cursor: quickNext });
  const pageCall = calls.slice(quickStart).filter((x) => x.method === "assistant.search.context");
  check("an opaque page cursor sends Slack's raw cursor upstream only in the JSON body", quick.status === 200 && quick.body?.matches?.length === 1 && quick.body.matches[0].ts === QUICK_PAGE2_TS && quick.body.matches[0].threadTs === null && quick.body.nextCursor === null && pageCall.length === 1 && pageCall[0].verb === "POST" && pageCall[0].query === "" && pageCall[0].body.cursor === QUICK_RAW_CURSOR && pageCall[0].body.query === QUICK_QUERY);
  quickStart = calls.length;
  quick = await quickSearch({ query: QUICK_QUERY, cursor: "0123abcd-0000-4000-8000-00000000beef" });
  check("an unknown quick cursor is refused 410 before any Slack call", quick.status === 410 && quick.body?.code === "search_expired" && calls.length === quickStart);
  quickStart = calls.length;
  quick = await quickSearch(null, { raw: `query=${QUICK_TEXT}`, contentType: "text/plain" });
  const plainBody = quick;
  quick = await quickSearch(null, { raw: `{"query":"${QUICK_TEXT}`, contentType: "application/json" });
  check("non-JSON and malformed quick bodies get a 4xx JSON error without echo or Slack calls", plainBody.status >= 400 && plainBody.status < 500 && typeof plainBody.body?.code === "string" && !plainBody.text.includes(QUICK_TEXT) && quick.status >= 400 && quick.status < 500 && quick.body?.code === "invalid_request" && !quick.text.includes(QUICK_TEXT) && calls.slice(quickStart).filter((x) => x.method !== "auth.test").length === 0);
  check("quick searches create no search history", historyBeforeQuick === false && !fs.readdirSync(harness.stateDir).some((name) => name.startsWith("slack-search-history")));
  const quickWindow = calls.slice(calls.indexOf(quickCall));
  check("quick searches call no read-receipt, write or per-hit name lookup methods", quickWindow.length > 0 && !quickWindow.some((x) => READ_RECEIPT_OR_WRITE.test(x.method) || ["users.info", "conversations.info", "conversations.history", "conversations.replies"].includes(x.method)));
  check("quick search text and hits stay out of server logs", !harness.logs().includes(QUICK_TEXT) && !harness.logs().includes(QUICK_QUERY));
  const callStart = calls.length;
  result = await request("/api/slack/search", { query: QUESTION, mode: "answer", filters: {} });
  check("server returns normalized real-transport search evidence", result.status === 200 && result.body.matches?.[0]?.text === CONTENT && result.body.requestId);
  const requestId = result.body.requestId;
  const searchCalls = calls.slice(callStart).filter((x) => x.method === "assistant.search.context");
  check("RTS uses POST with public-only messages and no question URL", searchCalls.length === 1 && searchCalls[0].verb === "POST" && !searchCalls[0].query && searchCalls[0].body.channel_types === "public_channel" && searchCalls[0].body.content_types === "messages");
  check("search does not invoke Codex", !fs.existsSync(callsFile));

  result = await request("/api/slack/ask", { requestId });
  check("answer runs the configured CLI against retained evidence", result.status === 200 && result.body.answer?.paragraphs?.[0]?.text === ANSWER);
  check("answer refines its search twice and expands a thread through MCP", mcpCalls.map((x) => x.name).join(",") === [...MCP_TOOLS.slice(0, 1), ...MCP_TOOLS.slice(0, 1), "slack_read_thread"].join(","));
  check("new answer citation is hydrated from Slack and returned to the browser", result.body.matches?.some((source) => source.ts === "1712345679.000100" && source.text === "Supporting fixture conclusion.") && result.body.research?.calls === 3);
  check("MCP search is constrained to granted scope", mcpCalls.filter((x) => x.name === "slack_search_public_and_private").every((x) => x.arguments.channel_types === "public_channel"));
  result = await request("/api/slack/search/history");
  check("history contains the original question", result.status === 200 && result.body.entries?.some((x) => x.query === QUESTION));
  const history = path.join(harness.stateDir, "slack-search-history.json");
  check("durable question history is private", fs.existsSync(history) && (fs.statSync(history).mode & 0o777) === 0o600);
  check("saved results contain evidence and answers, while metadata and logs omit them", fs.readFileSync(history, "utf8").includes(CONTENT) && fs.readFileSync(history, "utf8").includes(ANSWER) && !JSON.stringify(result.body).includes(CONTENT) && !JSON.stringify(result.body).includes(ANSWER) && !harness.logs().includes(CONTENT) && !harness.logs().includes(ANSWER));
  check("searching and answering perform no writes or read receipts", !calls.slice(callStart).some((x) => /^(conversations\.mark|chat\.(?!getPermalink)|subscriptions\.thread\.mark)/.test(x.method)));

  await request("/api/slack/search/release", { requestId });
  result = await request("/api/slack/ask", { requestId });
  check("released evidence cannot be answered again", result.status >= 400);
  const badResponse = await fetch(`${origin}/api/slack/ask`, { method: "POST", headers: { "content-type": "application/json" }, body: `{${CONTENT}` });
  const badBody = await badResponse.text();
  check("malformed JSON has a fixed error without echoed body", badResponse.status === 400 && !badBody.includes(CONTENT) && badBody.includes("invalid_request"));
  const historyBytes = fs.readFileSync(historyFile);
  const historyMtime = fs.statSync(historyFile).mtimeMs;
  const historyList = JSON.stringify((await request("/api/slack/search/history")).body.entries);
  quickStart = rtsCalls().length;
  quick = await quickSearch({ query: "quickfixture history guard" });
  check("a quick search leaves existing search history untouched", quick.status === 200 && rtsCalls().length === quickStart + 1 && fs.readFileSync(historyFile).equals(historyBytes) && fs.statSync(historyFile).mtimeMs === historyMtime && JSON.stringify((await request("/api/slack/search/history")).body.entries) === historyList);

  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  result = await request("/api/slack/search/history");
  check("question history survives a server restart", result.body.entries?.some((x) => x.query === QUESTION));
  const savedId = result.body.entries?.find((x) => x.query === QUESTION)?.id;
  const savedCalls = calls.filter((x) => x.method !== "auth.test").length;
  const modelCalls = fs.readFileSync(callsFile, "utf8");
  result = await request("/api/slack/search/history/open", { id: savedId });
  check("saved answer and cited sources reopen after restart", result.status === 200 && result.body.result?.answer?.paragraphs?.[0]?.text === ANSWER && result.body.result.matches.some((source) => source.text === "Supporting fixture conclusion.") && result.body.nextCursor === null && result.body.requestId !== requestId);
  check("history restoration returns no credentials or private run identifiers", !JSON.stringify(result.body).includes(TOKEN) && !JSON.stringify(result.body).includes("accessKey") && !JSON.stringify(result.body).includes("runId"));
  result = await request("/api/slack/ask", { requestId: result.body.requestId });
  check("a restored answer avoids new searches, reads and model calls", result.body.answer?.paragraphs?.[0]?.text === ANSWER && calls.filter((x) => x.method !== "auth.test").length === savedCalls && fs.readFileSync(callsFile, "utf8") === modelCalls);
  await request("/api/slack/search/history/remove", { id: savedId });
  result = await request("/api/slack/search/history");
  check("history removal is durable", result.body.entries?.length === 0);
  await request("/api/slack/search", { query: QUESTION, mode: "messages", filters: {} });
  identity = "U0123OTHER";
  await harness.restart({ SLACK_API_TOKEN: "xoxp-search-second-fixture" });
  result = await request("/api/slack/search/history");
  check("a different Slack identity sees no prior questions", result.body.entries?.length === 0);

  searchScopes = "search:read.public,search:read.private,search:read.im,search:read.mpim";
  conversationResults = true;
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  result = await request("/api/slack/search/status");
  const allTypes = ["im", "mpim", "private_channel", "public_channel"];
  check("OAuth grants reach search status as all supported conversation types", result.body.searchable === true && JSON.stringify([...result.body.channelTypes].sort()) === JSON.stringify(allTypes) && result.body.missingScopes?.length === 0);
  result = await request("/api/slack/search", { query: QUESTION, mode: "messages", filters: {} });
  const broadCall = calls.filter((x) => x.method === "assistant.search.context").at(-1);
  check("RTS includes granted DM, group DM, and private-channel types", result.status === 200 && JSON.stringify(broadCall.body.channel_types.split(",").sort()) === JSON.stringify(allTypes));
  check("DM and private conversation evidence survives server normalization", result.body.matches?.length === 4 && result.body.matches.some((x) => x.channelId === "D0123DIRECT" && x.conversationType === "im") && result.body.matches.some((x) => x.channelId === "G0123GROUP" && x.conversationType === "mpim") && result.body.matches.some((x) => x.channelId === "C0123PRIVATE" && x.conversationType === "private_channel"));
  check("private search results persist in private history without entering logs", storedTexts(harness.stateDir).includes(CONTENT) && (fs.statSync(history).mode & 0o777) === 0o600 && !harness.logs().includes(CONTENT));
  const privateHistory = await request("/api/slack/search/history");
  const privateSavedId = privateHistory.body.entries.find((entry) => entry.query === QUESTION).id;

  searchScopes = "search:read.im";
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  result = await request("/api/slack/search/status");
  check("missing base public grant disables search with actionable coverage", result.body.configured === true && result.body.searchable === false && result.body.missingScopes?.includes("search:read.public"));
  result = await request("/api/slack/search/history/open", { id: privateSavedId });
  check("changed grants keep the question but hide saved private content", result.status === 200 && result.body.entry?.query === QUESTION && result.body.result === null && result.body.resultUnavailable === true && !JSON.stringify(result.body).includes(CONTENT));
  const searchesBefore = calls.filter((x) => x.method === "assistant.search.context").length;
  result = await request("/api/slack/search", { query: QUESTION, mode: "messages", filters: {} });
  check("missing base grant stops before Slack retrieval", result.status === 403 && calls.filter((x) => x.method === "assistant.search.context").length === searchesBefore);
  quick = await quickSearch({ query: QUICK_QUERY });
  check("quick search without search:read.public is 403 slack_search_access with no RTS call", quick.status === 403 && quick.body?.code === "slack_search_access" && quick.headers.get("cache-control") === "no-store" && !quick.text.includes(TOKEN) && rtsCalls().length === searchesBefore);

  searchScopes = null;
  conversationResults = false;
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  result = await request("/api/slack/search/status");
  check("unknown grant header retains honest public-only fallback", result.body.capabilitiesKnown === false && result.body.channelTypes?.join(",") === "public_channel" && result.body.missingScopes?.length === 0);
  result = await request("/api/slack/search", { query: QUESTION, mode: "messages", filters: {} });
  check("unknown grants never request DM or private search", result.status === 200 && calls.filter((x) => x.method === "assistant.search.context").at(-1).body.channel_types === "public_channel");
  quick = await quickSearch({ query: QUICK_QUERY });
  check("unknown grants keep quick search public-only", quick.status === 200 && quick.body?.matches?.length === 2 && rtsCalls().at(-1).body.query === QUICK_QUERY && rtsCalls().at(-1).body.channel_types === "public_channel");
} finally {
  await harness?.shutdown();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish("probe-slack-search-transport");
