#!/usr/bin/env node
// Credentials-free read-only MCP boundary checks; only ephemeral loopback HTTP.
import assert from "node:assert/strict";
import { createSlackSearchResearch } from "../server/slack-search-research.js";
import { normalizeSlackSearchMatches, SlackSearchError } from "../server/slack-search-model.js";

const SEARCH = "slack_search_public_and_private", CHANNEL = "slack_read_channel", THREAD = "slack_read_thread";
const tools = [SEARCH, CHANNEL, THREAD];
const identity = { token: "SLACK_TOKEN_MUST_STAY_SERVER_SIDE", teamId: "TONE", userId: "UONE", searchCapabilities: {
  known: true, publicChannel: true, privateChannel: true, im: true, mpim: true,
} };
const ts = "1790000000.000001";
const secondTs = "1790000001.000002";
const link = (channel = "CONE", time = ts) => `https://fixture.slack.com/archives/${channel}/p${time.replace(".", "")}`;
const raw = (extras = {}) => ({ channel_id: "CONE", channel_name: "product", message_ts: ts, author_user_id: "UAUTHOR", author_name: "Author",
  content: "An original decision.", permalink: link(), ...extras });
const seed = normalizeSlackSearchMatches({ results: { messages: [raw()] } }, identity.teamId)[0];
const searchMarkdown = ({ channel = "CONE", time = ts, user = "UAUTHOR", text = "An original decision.", permalink = link(channel, time) } = {}) =>
  `# Search Results for: \n\n## Messages (1 results)\n### Result 1 of 1\nChannel: #product (ID: ${channel})\nFrom: Author (ID: ${user}) \nTime: 2026-09-21 08:33:20 PDT\nMessage_ts: ${time}\nReply count: 1\nPermalink: [link](${permalink})\nText: ${text}\n\n---\n`;
const threadMarkdown = `=== THREAD PARENT MESSAGE ===\nFrom: Author author@example.test (UAUTHOR)\nTime: 2026-09-21 08:33:20 PDT\nMessage TS: ${ts}\nAn original decision.\n\n--- Reply 1 of 1 ---\nFrom: Reply Author reply@example.test (UREPLY)\nTime: 2026-09-21 08:33:21 PDT\nMessage TS: ${secondTs}\nWe agreed after checking.\nReactions: eyes (1)\n`;
const channelMarkdown = `Channel: #product (CONE)\n\n=== Message from Reply Author reply@example.test (UREPLY) at 2026-09-21 08:33:21 PDT === \nMessage TS: ${secondTs}\nWe agreed after checking.\nThread: 2 replies (latest: 2026-09-21 08:34:00 PDT)\nFiles: attached.png\n`;
const content = (markdown, key = "results", pagination = "No more results.") => ({ content: [{ type: "text", text: JSON.stringify({ [key]: markdown, pagination_info: pagination }) }] });
const deferred = () => { let resolve; const promise = new Promise((yes) => { resolve = yes; }); return { promise, resolve }; };
const instances = [];
let checks = 0;
async function check(label, action) { await action(); console.log(`ok ${++checks} - ${label}`); }
async function fixture(options = {}) {
  const state = { calls: [], dispatched: [], before: [], after: [], signals: [], catalog: [...tools, "slack_send_message"],
    result: (name) => name === SEARCH ? content(searchMarkdown()) : content(name === THREAD ? threadMarkdown : channelMarkdown, "messages") };
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://mcp.slack.com/mcp");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, `Bearer ${identity.token}`);
    const request = JSON.parse(init.body);
    state.calls.push(request);
    state.signals.push(init.signal);
    let result;
    if (request.method === "initialize") result = { protocolVersion: "2025-06-18", serverInfo: { name: "fixture" }, capabilities: { tools: {} } };
    else if (request.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    else if (request.method === "tools/list") result = { tools: state.catalog.map((name) => ({ name, inputSchema: { type: "object" } })) };
    else if (request.method === "tools/call") {
      state.dispatched.push(request.params);
      result = await state.result(request.params.name, request.params.arguments, init.signal);
      if (result instanceof Response) return result;
    } else assert.fail(`unexpected upstream method ${request.method}`);
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n\n`,
      { headers: { "Content-Type": "text/event-stream", "Mcp-Session-Id": "fixture-session" } });
  };
  const bridge = await createSlackSearchResearch({ identity, fetchImpl, beforeCall: async (name) => state.before.push(name),
    afterCall: async (name, error) => state.after.push({ name, code: error?.code }), ...options });
  instances.push(bridge);
  let id = 0;
  const rpc = async (method, params) => {
    const response = await fetch(bridge.url, { method: "POST", headers: { Authorization: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) }) });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  };
  const call = async (name, args = {}) => {
    const result = await rpc("tools/call", { name, arguments: args });
    return { ...JSON.parse(result.content[0].text), isError: result.isError === true };
  };
  return { bridge, state, rpc, call };
}

try {
  await check("initializes upstream once; local auth, method and origin guard the exact read catalog", async () => {
    const { bridge, state, rpc } = await fixture();
    assert.deepEqual(state.calls.map((call) => call.method), ["initialize", "notifications/initialized", "tools/list"]);
    assert.equal((await fetch(bridge.url, { method: "POST", body: "{}" })).status, 401);
    const auth = { Authorization: `Bearer ${bridge.token}` };
    assert.equal((await fetch(bridge.url, { headers: auth })).status, 405);
    assert.equal((await fetch(bridge.url, { method: "POST", headers: { ...auth, Origin: "https://evil.example" }, body: "{}" })).status, 403);
    assert.equal((await fetch(bridge.url, { method: "POST", headers: auth, body: "x".repeat(25_000) })).status, 400);
    assert.equal((await rpc("initialize", {})).serverInfo.name, "scriptorium-slack-research");
    assert.deepEqual((await rpc("tools/list")).tools.map((tool) => tool.name), tools);
    assert.deepEqual(bridge.toolNames, tools);
    assert.doesNotMatch(JSON.stringify(await rpc("tools/list")), /SLACK_TOKEN/);
    assert.equal(state.calls.length, 3);
  });

  await check("denies writes and undiscovered reads before dispatch; clamps searches to verified scopes", async () => {
    const { state, call, bridge } = await fixture({ identity: { ...identity, searchCapabilities: undefined } });
    assert.equal((await call("slack_send_message", { channel_id: "CONE", text: "write" })).error, "research_tool_denied");
    assert.equal((await call(CHANNEL, { channel_id: "CUNKNOWN" })).error, "unknown_research_conversation");
    assert.equal(state.dispatched.length, 0);
    const result = await call(SEARCH, { keywords: ["decision"], limit: 100, channel_types: "im", content_types: "files", include_context: true, response_format: "concise" });
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0].id, seed.id);
    assert.equal(result.sources[0].researchCandidate, true);
    assert.equal(state.dispatched[0].arguments.channel_types, "public_channel");
    assert.equal(state.dispatched[0].arguments.content_types, "messages");
    assert.equal(state.dispatched[0].arguments.limit, 10);
    assert.equal(state.dispatched[0].arguments.include_context, false);
    assert.equal(state.dispatched[0].arguments.response_format, "detailed");
    assert.deepEqual(state.before, [SEARCH]);
    assert.deepEqual(state.after, [{ name: SEARCH, code: undefined }]);
    const copy = bridge.getSources(); copy[0].text = "MUTATED";
    assert.notEqual(bridge.getSources()[0].text, "MUTATED");
  });

  await check("DM results, full threads, channel reads and pagination yield stable citation candidates", async () => {
    const { state, call, bridge } = await fixture({ seedSources: [seed] });
    const thread = await call(THREAD, { channel_id: "CONE", message_ts: ts, limit: 200 });
    assert.equal(thread.sources.length, 2);
    assert.equal(thread.sources[0].id, seed.id);
    assert.equal(thread.sources[0].researchCandidate, undefined, "seed identity stays authoritative");
    assert.equal(thread.sources[1].threadTs, ts);
    assert.equal(thread.sources[1].userName, "Reply Author");
    assert.equal(thread.sources[1].text, "We agreed after checking.");
    assert.equal(state.dispatched[0].arguments.limit, 40);
    const channel = await call(CHANNEL, { channel_id: "CONE", oldest: "1789990000", latest: "1790010000" });
    assert.equal(state.dispatched[1].arguments.oldest, "1789990000.000000");
    assert.equal(state.dispatched[1].arguments.latest, "1790010000.000000");
    assert.equal(channel.sources[0].id, thread.sources[1].id);
    assert.equal(bridge.getSources().length, 2);
    state.result = () => content(searchMarkdown({ channel: "DONE" }), "results", "For next page use cursor `NEXT_PAGE`.");
    const dm = await call(SEARCH, { keywords: ["decision"] });
    assert.equal(dm.sources[0].conversationType, "im");
    assert.equal(dm.nextCursor, "NEXT_PAGE");
    assert.equal((await call(THREAD, { channel_id: "CONE", message_ts: "1790009999.000001" })).error, "unknown_research_thread");
  });

  await check("a later search discovers a seed reply's parent without replacing its trusted text", async () => {
    const { state, call, bridge } = await fixture({ seedSources: [seed] });
    const parentTs = "1789990000.000001";
    state.result = () => content(searchMarkdown({ text: "UNTRUSTED_REPLACEMENT", permalink: `${link()}?thread_ts=${parentTs}&cid=CONE` }));
    const found = await call(SEARCH, { keywords: ["decision"] });
    assert.equal(found.sources[0].text, seed.text);
    assert.equal(found.sources[0].threadTs, parentTs);
    assert.equal(found.sources[0].researchCandidate, undefined);
    state.result = () => content(threadMarkdown.replaceAll(ts, parentTs), "messages");
    assert.equal((await call(THREAD, { channel_id: "CONE", message_ts: parentTs })).isError, false);
    assert.equal(bridge.getSources().find((source) => source.id === seed.id).text, seed.text);
  });

  await check("an RTS reply known only by its permalink reads its thread by its own ts or the parent's; Slack gets the parent", async () => {
    // Real RTS rows omit thread_ts; the reply's permalink still names its parent.
    const rts = raw({ message_ts: secondTs, content: "We agreed after checking.", permalink: `${link("CONE", secondTs)}?thread_ts=${ts}&cid=CONE` });
    assert.equal("thread_ts" in rts, false);
    const replySeed = normalizeSlackSearchMatches({ results: { messages: [rts] } }, identity.teamId)[0];
    assert.equal(replySeed.ts, secondTs);
    assert.equal(replySeed.threadTs, ts, "the parent comes from the permalink's thread_ts");
    const otherTs = "1790000005.000005";
    const otherSeed = normalizeSlackSearchMatches({ results: { messages: [raw({ channel_id: "CTWO", message_ts: otherTs,
      permalink: link("CTWO", otherTs) })] } }, identity.teamId)[0];
    assert.equal(otherSeed.channelId, "CTWO");
    const { state, call, bridge } = await fixture({ seedSources: [replySeed, otherSeed] });
    const byRoot = await call(THREAD, { channel_id: "CONE", message_ts: ts });
    assert.equal(byRoot.isError, false, "the parent's ts is accepted through the reply's threadTs alone");
    assert.equal(state.dispatched.at(-1).name, THREAD);
    assert.equal(state.dispatched.at(-1).arguments.message_ts, ts);
    const byReply = await call(THREAD, { channel_id: "CONE", message_ts: secondTs });
    assert.equal(byReply.isError, false, "the reply's own ts is accepted");
    assert.equal(state.dispatched.at(-1).arguments.channel_id, "CONE");
    assert.equal(state.dispatched.at(-1).arguments.message_ts, ts, "Slack is asked for the parent, never the reply");
    const reply = byReply.sources.find((source) => source.ts === secondTs);
    assert.equal(reply.id, replySeed.id);
    assert.equal(reply.researchCandidate, undefined, "seed identity stays authoritative");
    const parent = byReply.sources.find((source) => source.ts === ts);
    assert.equal(parent.researchCandidate, true);
    assert.equal(parent.threadTs, ts);
    assert.equal(new URL(parent.permalink).searchParams.get("thread_ts"), ts, "read citations name the parent thread");
    assert.deepEqual(byReply.sources.map((source) => source.id), byRoot.sources.map((source) => source.id));
    const dispatched = state.dispatched.length;
    for (const [channel_id, message_ts] of [["CONE", "1790009999.000001"], ["CTWO", secondTs], ["CTWO", ts]]) {
      assert.equal((await call(THREAD, { channel_id, message_ts })).error, "unknown_research_thread", `${channel_id} ${message_ts}`);
    }
    assert.equal(state.dispatched.length, dispatched, "rejected thread reads never reach Slack");
    assert.equal(bridge.stats().calls, 2, "rejected thread reads spend no budget");
  });

  await check("a reply whose parent is learned later, or found by the bridge's own search, is read by its own ts as the parent thread", async () => {
    const parentTs = "1789990000.000001";
    const { state, call } = await fixture({ seedSources: [seed] });
    assert.equal(seed.threadTs, undefined);
    assert.equal((await call(THREAD, { channel_id: "CONE", message_ts: parentTs })).error, "unknown_research_thread");
    state.result = (name) => name === SEARCH ? content(searchMarkdown({ permalink: `${link()}?thread_ts=${parentTs}&cid=CONE` }))
      : content(threadMarkdown.replaceAll(ts, parentTs).replaceAll(secondTs, ts), "messages");
    await call(SEARCH, { keywords: ["decision"] });
    const read = await call(THREAD, { channel_id: "CONE", message_ts: ts });
    assert.equal(read.isError, false);
    assert.equal(state.dispatched.at(-1).arguments.message_ts, parentTs, "a learned parent redirects the reply's own ts");
    assert.equal(read.sources.find((source) => source.ts === ts).id, seed.id);
    const fresh = await fixture();
    fresh.state.result = (name) => name === SEARCH
      ? content(searchMarkdown({ time: secondTs, text: "We agreed after checking.", permalink: `${link("CONE", secondTs)}?thread_ts=${ts}&cid=CONE` }))
      : content(threadMarkdown, "messages");
    const found = await fresh.call(SEARCH, { keywords: ["agreed"] });
    assert.equal(found.sources[0].threadTs, ts);
    assert.equal((await fresh.call(THREAD, { channel_id: "CONE", message_ts: secondTs })).isError, false);
    assert.equal(fresh.state.dispatched.at(-1).arguments.message_ts, ts);
  });

  await check("detailed thread framing stays out of a newly discovered parent's citation text", async () => {
    const replySeed = normalizeSlackSearchMatches({ results: { messages: [raw({ message_ts: secondTs, thread_ts: ts,
      permalink: `${link("CONE", secondTs)}?thread_ts=${ts}&cid=CONE`, content: "We agreed after checking." })] } }, identity.teamId)[0];
    const { state, call, bridge } = await fixture({ seedSources: [replySeed] });
    state.result = () => content(threadMarkdown.replace("--- Reply 1 of 1 ---", "=== THREAD REPLIES (1 total) ===\n\n--- Reply 1 of 1 ---"), "messages");
    const result = await call(THREAD, { channel_id: "CONE", message_ts: ts });
    const parent = result.sources.find((source) => source.ts === ts);
    assert.equal(parent.text, "An original decision.");
    assert.equal(parent.researchCandidate, true, "the newly discovered parent must pass authoritative verification");
    assert.equal(parent.threadTs, ts);
    assert.equal(bridge.getSources().find((source) => source.id === parent.id).text, "An original decision.");
    assert.equal(result.sources.find((source) => source.ts === secondTs).text, replySeed.text);
  });

  await check("thread-heading lookalikes and genuine body lines survive narrowly recognized framing", async () => {
    const parentText = "A quoted heading follows.\n=== THREAD REPLIES (1 total) ===\nIt belongs to the message.\n=== THREAD REPLIES (1 total) ===";
    const replyText = "The reply quotes the same heading.\n=== THREAD REPLIES (1 total) ===";
    const unrelatedTs = "1789999999.000001";
    const unrelatedSeed = normalizeSlackSearchMatches({ results: { messages: [raw({ message_ts: unrelatedTs, thread_ts: ts,
      permalink: `${link("CONE", unrelatedTs)}?thread_ts=${ts}&cid=CONE` })] } }, identity.teamId)[0];
    const { state, call } = await fixture({ seedSources: [unrelatedSeed] });
    state.result = () => content(threadMarkdown.replace("An original decision.", parentText)
      .replace("--- Reply 1 of 1 ---", "=== THREAD REPLIES (1 total) ===\n\n--- Reply 1 of 1 ---")
      .replace("We agreed after checking.", replyText), "messages");
    const result = await call(THREAD, { channel_id: "CONE", message_ts: ts });
    assert.equal(result.sources.find((source) => source.ts === ts).text, parentText);
    assert.equal(result.sources.find((source) => source.ts === secondTs).text, replyText);
    const other = await fixture({ seedSources: [unrelatedSeed] });
    other.state.result = () => content(threadMarkdown.replace("--- Reply 1 of 1 ---", "=== THREAD REPLIES (2 total) ===\n\n--- Reply 1 of 1 ---"), "messages");
    const inconsistent = await other.call(THREAD, { channel_id: "CONE", message_ts: ts });
    assert.equal(inconsistent.sources.find((source) => source.ts === ts).text, "An original decision.\n\n=== THREAD REPLIES (2 total) ===",
      "an inconsistent count must not silently remove a possible message body line");
  });

  await check("realistic DM and group-DM participant headers preserve the author and message body", async () => {
    const { state, call } = await fixture();
    const participants = "Participants: First Person (ID: UFIRST), Second Person (ID: USECOND)\n";
    for (const [channel, channelName] of [["DONE", "DM"], ["GGROUP", "Group DM"]]) {
      const realistic = searchMarkdown({ channel, text: "\nThe conversation resolved the question." })
        .replace(`#product (ID: ${channel})\n`, `${channelName} (ID: ${channel})\n${participants}`)
        .replace("From: Author (ID: UAUTHOR)", "From: Author <author@example.test> (ID: UAUTHOR)")
        .replace("Reply count: 1\n", "");
      state.result = () => content(realistic);
      const result = await call(SEARCH, { keywords: ["question"] });
      assert.equal(result.sources.length, 1);
      assert.equal(result.sources[0].channelId, channel);
      assert.equal(result.sources[0].userId, "UAUTHOR");
      assert.equal(result.sources[0].userName, "Author");
      assert.equal(result.sources[0].text, "The conversation resolved the question.");
      assert.equal(result.sources[0].permalink, link(channel));
      if (channel.startsWith("D")) assert.equal(result.sources[0].conversationType, "im");
      state.result = () => content(realistic.replace(participants, `${participants}${participants}`));
      assert.deepEqual((await call(SEARCH, { keywords: ["question"] })).sources, [], "duplicate metadata does not relax the ordered format");
    }
  });

  await check("selected channel, author and dates constrain calls and discard out-of-filter rows", async () => {
    const filters = { channel: "CONE", from: "UAUTHOR", after: "2026-09-01", before: "2026-10-01" };
    const { state, call } = await fixture({ seedSources: [seed], filters });
    state.result = () => content(searchMarkdown() + searchMarkdown({ channel: "COTHER" }) + searchMarkdown({ user: "UOTHER" }) + searchMarkdown({ time: "1700000000.000001" }));
    const result = await call(SEARCH, { keywords: ["decision"], filters: "in:elsewhere", after: "1990-01-01" });
    assert.equal(result.sources.length, 1);
    assert.match(state.dispatched[0].arguments.filters, /in:<#CONE> from:<@UAUTHOR> after:2026-09-01 before:2026-10-01$/);
    state.result = () => content(channelMarkdown, "messages");
    const read = await call(CHANNEL, { channel_id: "CONE", oldest: "1700000000.000001", latest: "1890000000.000001" });
    assert.equal(read.sources[0].userId, "UREPLY", "expansion keeps replies by others to the selected author's messages");
    assert.equal(state.dispatched[1].arguments.oldest, `${Date.parse("2026-09-01T00:00:00Z") / 1_000}.000000`);
    assert.equal(state.dispatched[1].arguments.latest, `${Date.parse("2026-10-01T00:00:00Z") / 1_000}.000000`);
    assert.equal((await call(CHANNEL, { channel_id: "COTHER" })).error, "unknown_research_conversation");
  });

  await check("malformed or inconsistent metadata never becomes a citation source", async () => {
    const { state, call, bridge } = await fixture();
    const bad = [searchMarkdown({ permalink: link("COTHER") }), searchMarkdown({ permalink: "https://evil.example/archives/CONE/p1790000000000001" }),
      searchMarkdown({ permalink: `${link()}?cid=COTHER` }), searchMarkdown().replace("Message_ts:", "Message TS:"),
      searchMarkdown().replace("From: Author (ID: UAUTHOR)", "From: unknown"), searchMarkdown().replace("### Result 1 of 1", "## Message 1")];
    state.result = () => content(bad.join("\n"));
    assert.deepEqual((await call(SEARCH, { keywords: ["decision"] })).sources, []);
    assert.equal(bridge.getSources().length, 0);
    state.result = () => ({ content: [{ type: "text", text: "plain unexpected text" }] });
    assert.equal((await call(SEARCH, { keywords: ["decision"] })).error, "invalid_mcp_response");
  });

  await check("call and search budgets reserve before async fences, blocking concurrent excess upstream reads", async () => {
    const gate = deferred(), entered = deferred();
    const { state, call, bridge } = await fixture({ maxCalls: 1, beforeCall: async () => { entered.resolve(); await gate.promise; } });
    const first = call(SEARCH, { keywords: ["decision"] });
    await entered.promise;
    assert.equal((await call(SEARCH, { keywords: ["again"] })).error, "research_budget_exhausted");
    assert.equal(state.dispatched.length, 0);
    gate.resolve();
    assert.equal((await first).sources.length, 1);
    assert.equal(state.dispatched.length, 1);
    assert.equal(bridge.stats().calls, 1);
    assert.equal(bridge.stats().limited, true);
    const other = await fixture({ maxSearches: 1, seedSources: [seed] });
    await other.call(SEARCH, { keywords: ["decision"] });
    assert.equal((await other.call(SEARCH, { keywords: ["again"] })).error, "research_budget_exhausted");
    assert.equal((await other.call(CHANNEL, { channel_id: "CONE" })).isError, false);
  });

  await check("identity callback rejection stops dispatch or drops a late successful response", async () => {
    const stale = () => { throw new SlackSearchError("identity_changed", "Slack identity changed.", 409); };
    const before = await fixture({ beforeCall: stale });
    assert.equal((await before.call(SEARCH, { keywords: ["decision"] })).error, "identity_changed");
    assert.equal(before.state.dispatched.length, 0);
    const after = await fixture({ afterCall: stale });
    assert.equal((await after.call(SEARCH, { keywords: ["decision"] })).error, "identity_changed");
    assert.equal(after.state.dispatched.length, 1);
    assert.equal(after.bridge.getSources().length, 0);
    let checkedArgs;
    const deniedRead = await fixture({ seedSources: [seed], beforeCall: (name, args) => {
      assert.equal(name, CHANNEL);
      checkedArgs = args;
      throw new SlackSearchError("search_scope_required", "The conversation is outside allowed search scopes.", 403);
    } });
    assert.equal((await deniedRead.call(CHANNEL, { channel_id: "CONE", limit: 999 })).error, "search_scope_required");
    assert.equal(checkedArgs.channel_id, "CONE");
    assert.equal(checkedArgs.limit, 40);
    assert.equal(deniedRead.state.dispatched.length, 0);
  });

  await check("upstream failures are sanitized and 429 reaches the after-call cooldown hook", async () => {
    const { state, call } = await fixture();
    state.result = () => new Response(`SECRET_BODY ${identity.token}`, { status: 429, headers: { "Retry-After": "15" } });
    const limited = await call(SEARCH, { keywords: ["decision"] });
    assert.equal(limited.error, "rate_limited");
    assert.equal(state.after.at(-1).code, "rate_limited");
    assert.doesNotMatch(JSON.stringify(limited), /SECRET_BODY|SLACK_TOKEN/);
    state.result = () => { throw new Error(`network ${identity.token}`); };
    const failed = await call(SEARCH, { keywords: ["decision"] });
    assert.equal(failed.error, "slack_mcp_unavailable");
    assert.doesNotMatch(JSON.stringify(failed), /SLACK_TOKEN/);
  });

  await check("per-result and total context limits stop oversized evidence before publication", async () => {
    const { state, call, bridge } = await fixture();
    state.result = () => content("x".repeat(80_001));
    assert.equal((await call(SEARCH, { keywords: ["decision"] })).error, "research_response_too_large");
    state.result = () => new Response("x".repeat(350_001));
    assert.equal((await call(SEARCH, { keywords: ["decision"] })).error, "research_response_too_large");
    assert.equal(bridge.getSources().length, 0);
    const bounded = await fixture();
    bounded.state.result = () => content(searchMarkdown() + " ".repeat(77_000));
    for (let n = 0; n < 4; n++) assert.equal((await bounded.call(SEARCH, { keywords: ["decision"] })).isError, false);
    assert.equal((await bounded.call(SEARCH, { keywords: ["decision"] })).error, "research_budget_exhausted");
    assert.ok(bounded.bridge.stats().outputChars <= 350_000);
  });

  await check("cancellation fences ignored abort replies; close destroys sockets and in-flight fetches", async () => {
    const controller = new AbortController();
    const { state, call, bridge } = await fixture({ signal: controller.signal });
    const entered = deferred(), release = deferred();
    state.result = async () => { entered.resolve(); await release.promise; return content(searchMarkdown()); };
    const pending = call(SEARCH, { keywords: ["decision"] });
    await entered.promise;
    controller.abort();
    assert.equal(state.signals.at(-1).aborted, true);
    release.resolve();
    assert.equal((await pending).error, "cancelled");
    assert.equal(bridge.getSources().length, 0);
    await bridge.close();
    await assert.rejects(fetch(bridge.url));
    const second = await fixture();
    const secondEntered = deferred(), secondRelease = deferred();
    second.state.result = async () => { secondEntered.resolve(); await secondRelease.promise; return content(searchMarkdown()); };
    const disconnected = second.call(SEARCH, { keywords: ["decision"] });
    const rejected = assert.rejects(disconnected);
    await secondEntered.promise;
    await second.bridge.close();
    assert.equal(second.state.signals.at(-1).aborted, true);
    secondRelease.resolve();
    await rejected;
    assert.equal(second.bridge.getSources().length, 0);
  });

  await check("untrusted endpoint overrides cannot receive the Slack token", async () => {
    for (const endpoint of ["https://evil.example/mcp", "https://mcp.slack.com/mcp?leak=1", "http://mcp.slack.com/mcp", "http://user:pass@127.0.0.1/mcp"]) {
      let fetched = false;
      await assert.rejects(createSlackSearchResearch({ identity, endpoint, fetchImpl: async () => { fetched = true; } }), (error) => error.code === "invalid_mcp_endpoint");
      assert.equal(fetched, false);
    }
  });

  await check("timeout cancellation reaches the upstream read and reports a bounded error", async () => {
    const { state, call } = await fixture({ timeoutMs: 20 });
    state.result = (_name, _args, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const result = await call(SEARCH, { keywords: ["decision"] });
    assert.equal(result.error, "research_timeout");
    assert.equal(state.signals.at(-1).aborted, true);
    assert.equal(state.after.at(-1).code, "research_timeout");
  });

  await check("missing upstream tools and absent grants fail before any usable local bridge", async () => {
    let calls = 0;
    const fetchImpl = async (_url, init) => {
      calls++;
      const request = JSON.parse(init.body);
      if (request.method.startsWith("notifications/")) return new Response(null, { status: 202 });
      const result = request.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [{ name: SEARCH }] };
      return Response.json({ jsonrpc: "2.0", id: request.id, result });
    };
    await assert.rejects(createSlackSearchResearch({ identity, fetchImpl }), (error) => error.code === "slack_mcp_tools_unavailable");
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(createSlackSearchResearch({ identity: { ...identity, searchCapabilities: { known: true } }, fetchImpl }),
      (error) => error.code === "slack_search_scope_missing");
    assert.equal(calls, 0);
  });
  console.log(`\n${checks} Slack research boundary checks passed.`);
} finally {
  await Promise.all(instances.map((instance) => instance.close()));
}
