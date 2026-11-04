#!/usr/bin/env node
// Deterministic, credentials-free Ask Slack lifecycle and persistence checks.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { createSlackSearchService } from "../server/slack-search-service.js";
import { createSlackSearchHistory } from "../server/slack-search-history.js";
import { registerSlackSearchRoutes } from "../server/slack-search-routes.js";
import { normalizeSlackSearchInput, normalizeSlackSearchMatches } from "../server/slack-search-model.js";

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "probe-slack-search-"));
const services = [];
let checks = 0;
let fixtureNumber = 0;
const firstIdentity = { identityKey: "TONE:UONE", teamId: "TONE", teamName: "Fixture", userId: "UONE", token: "fixture-token-one" };
const secondIdentity = { identityKey: "TTWO:UTWO", teamId: "TTWO", teamName: "Other fixture", userId: "UTWO", token: "fixture-token-two" };
const allCapabilities = { known: true, publicChannel: true, privateChannel: true, im: true, mpim: true };
const question = { query: "Where was the launch decided?", mode: "messages", filters: {} };
const payload = (messages, next = "") => ({ ok: true, results: { messages }, response_metadata: { next_cursor: next } });
const rawMessage = (n = 1, extras = {}) => ({
  team_id: "TONE", channel_id: "CONE", channel_name: "launch", author_user_id: "UAUTHOR", author_name: "Author",
  message_ts: `1700000000.${String(n).padStart(6, "0")}`, content: `SECRET_RESULT_${n}`,
  permalink: `https://fixture.slack.com/archives/CONE/p1700000000${String(n).padStart(6, "0")}`,
  context_messages: {
    before: [{ user_id: "UB", author_name: "Before", ts: "1699999999.000001", text: "SECRET_CONTEXT" }],
    after: [{ user_id: "UA", author_name: "After", ts: "1700000001.000001", text: "SECRET_AFTER" }],
  }, ...extras,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const errorCode = (code) => (error) => { assert.equal(error.code, code); return true; };
const failure = (code, status, retryAfterMs) => (error) => {
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  if (retryAfterMs !== undefined) assert.equal(error.retryAfterMs, retryAfterMs);
  return true;
};
// Messages "/" overlay quick search fixtures.
const quickQuery = { query: "launch notes" };
const threadLink = (n, threadTs) =>
  `https://fixture.slack.com/archives/CONE/p1700000000${String(n).padStart(6, "0")}?thread_ts=${threadTs}&cid=CONE`;
const searchCalls = (state) => state.calls.filter((call) => call.method === "assistant.search.context");

function setup(options = {}) {
  const state = { identity: { ...firstIdentity }, time: 100_000, calls: [], answers: [],
    reply: async () => payload([rawMessage()]),
    read: async () => { throw new Error("Unexpected message verification read"); },
    answer: async ({ sources }) => ({ paragraphs: [{ text: "SECRET_ANSWER", sourceIds: [sources[0].id] }], insufficientEvidence: false }),
  };
  const historyPath = path.join(temporary, `history-${++fixtureNumber}.json`);
  const dependencies = {
    getIdentity: async () => state.identity ? { ...state.identity } : null,
    api: { get: async (method, token, params, callOptions) => {
      state.calls.push({ method, token, params: structuredClone(params), signal: callOptions.signal, priority: callOptions.priority });
      if (method === "assistant.search.info") return { ok: true, is_ai_search_enabled: true };
      if (method !== "assistant.search.context") return state.read(method, params, callOptions);
      return state.reply(params, callOptions);
    } },
    runner: { status: async () => ({ configured: true, authenticated: true, model: "fixture-model" }),
      answer: async (input) => { state.answers.push(input); return state.answer(input); } },
    historyPath, now: () => state.time, ...options,
  };
  const service = createSlackSearchService(dependencies);
  services.push(service);
  return { state, service, historyPath, dependencies };
}

async function check(label, action) {
  await action();
  checks++;
  console.log(`ok ${checks} - ${label}`);
}

try {
  await check("history input recording stays bounded, deduplicated, scoped and private", async () => {
    const file = path.join(temporary, "durable.json");
    let time = 1_000;
    const store = createSlackSearchHistory({ path: file, now: () => ++time });
    for (let n = 0; n < 55; n++) store.record("TONE:UONE", { ...question, query: `Question ${n}`, text: "SECRET_RESULT", answer: "SECRET_ANSWER" });
    assert.equal(store.list("TONE:UONE").length, 50);
    const previous = store.list("TONE:UONE").find((item) => item.query === "Question 7");
    store.record("TONE:UONE", { ...question, query: "Question 7" });
    assert.equal(store.list("TONE:UONE")[0].id, previous.id);
    assert.equal(store.list("TONE:UONE")[0].createdAt, previous.createdAt);
    store.record("TTWO:UTWO", { ...question, query: "Other person's input" });
    const restored = createSlackSearchHistory({ path: file });
    assert.equal(restored.list("TONE:UONE").length, 50);
    assert.equal(restored.list("TTWO:UTWO").length, 1);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /SECRET_RESULT|SECRET_ANSWER/);
    restored.remove("TONE:UONE", previous.id);
    assert.equal(restored.list("TONE:UONE").length, 49);
    restored.clear("TONE:UONE");
    assert.equal(restored.list("TTWO:UTWO").length, 1);
    assert.deepEqual(createSlackSearchHistory({ path: file }).list("TONE:UONE"), []);
  });

  await check("corrupt history is quarantined and failed writes do not change memory", async () => {
    const file = path.join(temporary, "corrupt.json");
    fs.writeFileSync(file, "{broken", { mode: 0o600 });
    const store = createSlackSearchHistory({ path: file, log: { warn() {} } });
    assert.deepEqual(store.list("TONE:UONE"), []);
    assert.ok(fs.readdirSync(temporary).some((name) => name.startsWith("corrupt.json.corrupt-")));
    const broken = createSlackSearchHistory({ path: path.join(temporary, "unwritable.json"), write() { throw new Error("disk full"); } });
    assert.throws(() => broken.record("TONE:UONE", question), errorCode("history_unavailable"));
    assert.deepEqual(broken.list("TONE:UONE"), []);
  });

  await check("inputs and public evidence are bounded; unsafe links and foreign hits are discarded", async () => {
    for (const input of [null, { query: "" }, { ...question, filters: { channel: "XINVALID" } },
      { ...question, filters: { after: "2026-02-30" } }, { ...question, priorQuestions: Array(5).fill("old") }]) {
      assert.throws(() => normalizeSlackSearchInput(input), errorCode("invalid_search"));
    }
    const rows = normalizeSlackSearchMatches(payload([
      rawMessage(1), rawMessage(1), rawMessage(2, { permalink: "javascript:alert(1)" }),
      rawMessage(3, { permalink: "https://evil.example/" }), rawMessage(4, { team_id: "TTWO" }),
      rawMessage(5, { channel_id: "DPRIVATE" }), rawMessage(6, { content: "<img onerror=alert(1)>" + "x".repeat(9_000) }),
    ]), "TONE");
    assert.equal(rows.length, 2);
    assert.equal(rows[1].text.length, 6_000);
    assert.match(rows[1].text, /^<img/); // text data, escaped by the frontend, never parsed here
    assert.deepEqual(rows[0].context.map((item) => item.userName), ["Before", "After"]);
    assert.equal(rows[0].id, normalizeSlackSearchMatches(payload([rawMessage(1)]), "TONE")[0].id);
  });

  await check("explicit retrieval enforces public-only relevance and persists authorized results separately from metadata", async () => {
    const { state, service, historyPath } = setup();
    const input = { ...question, query: "launch is:dm", filters: { channel: "CONE", from: "UAUTHOR", after: "2026-01-01", before: "2026-09-01" }, priorQuestions: ["Original question"] };
    const result = await service.search(input);
    assert.equal(result.coverage, "Public channels");
    assert.equal(state.answers.length, 0);
    assert.deepEqual(state.calls[0].params, { query: "Original question\nlaunch is:dm\nin:<#CONE>\nfrom:<@UAUTHOR>\nafter:2026-01-01\nbefore:2026-09-01",
      channel_types: "public_channel", content_types: "messages", include_context_messages: true, include_bots: true, sort: "score", sort_dir: "desc", limit: 20 });
    assert.equal(state.calls[0].priority, "interactive");
    assert.equal(state.calls[0].token, "fixture-token-one");
    assert.match(fs.readFileSync(historyPath, "utf8"), /SECRET_RESULT_1/);
    assert.doesNotMatch(fs.readFileSync(historyPath, "utf8"), /fixture-token|requestId/);
    assert.doesNotMatch(JSON.stringify((await service.history()).entries), /SECRET_|permalink/);
    assert.equal((await service.history()).entries[0].query, input.query);
  });

  await check("only narrowly confirmed search scopes expand coverage; unknown metadata remains public-only", async () => {
    for (const searchCapabilities of [undefined, { known: false, privateChannel: true, im: true, mpim: true },
      { known: true, publicChannel: true, privateChannel: 1, im: "true", mpim: [] }]) {
      const { state, service } = setup();
      state.identity.searchCapabilities = searchCapabilities;
      const status = await service.status();
      const result = await service.search({ ...question, channelTypes: ["im", "private_channel"], searchCapabilities: allCapabilities });
      assert.deepEqual(status.channelTypes, ["public_channel"]);
      assert.deepEqual(result.channelTypes, ["public_channel"]);
      assert.equal(result.coverage, "Public channels");
      assert.equal(result.searchable, true);
      assert.equal(result.consentStatus, "managed_by_slack");
      assert.equal(Object.hasOwn(result, "consentRequired"), false);
      assert.equal(Object.hasOwn(result, "consentVerified"), false);
      assert.equal(state.calls.at(-1).params.channel_types, "public_channel");
      assert.equal(status.capabilitiesKnown, searchCapabilities?.known === true);
      assert.deepEqual(status.missingScopes, searchCapabilities?.known === true
        ? ["search:read.private", "search:read.im", "search:read.mpim"] : []);
    }
  });

  await check("public/private/DM/group-DM scopes determine exact request coverage on every search", async () => {
    for (let bits = 0; bits < 8; bits++) {
      const { state, service } = setup();
      const privateChannel = Boolean(bits & 1), im = Boolean(bits & 2), mpim = Boolean(bits & 4);
      state.identity.searchCapabilities = { known: true, publicChannel: true, privateChannel, im, mpim };
      const expected = ["public_channel", ...(privateChannel ? ["private_channel"] : []), ...(im ? ["im"] : []), ...(mpim ? ["mpim"] : [])];
      const result = await service.search(question);
      assert.deepEqual(result.channelTypes, expected);
      assert.equal(state.calls[0].params.channel_types, expected.join(","));
      assert.equal(result.missingScopes.length, 3 - [privateChannel, im, mpim].filter(Boolean).length);
      assert.ok(result.missingScopes.every((scope) => /^search:read\.(public|private|im|mpim)$/.test(scope)));
      assert.equal((await service.status()).coverage, result.coverage);
    }
  });

  await check("a known missing public base scope disables search without disconnecting Slack or calling RTS", async () => {
    const { state, service } = setup();
    state.identity.searchCapabilities = { ...allCapabilities, publicChannel: false };
    const status = await service.status();
    assert.equal(status.configured, true);
    assert.equal(status.searchable, false);
    assert.equal(status.semanticEnabled, false);
    assert.deepEqual(status.missingScopes, ["search:read.public"]);
    assert.equal(state.calls.length, 0, "capability lookup itself also requires the public scope");
    await assert.rejects(service.search(question), errorCode("slack_search_access"));
    assert.equal(state.calls.length, 0);
  });

  await check("private C/G channels and DMs normalize safely without inventing group-DM channel labels", async () => {
    const { state, service, historyPath } = setup();
    state.identity.searchCapabilities = { ...allCapabilities };
    const conversation = (n, channelId, extras = {}) => rawMessage(n, {
      channel_id: channelId, channel_name: channelId.startsWith("D") ? "Zeb" : "Planning",
      permalink: `https://fixture.slack.com/archives/${channelId}/p170000000000000${n}`, ...extras,
    });
    const rows = [
      rawMessage(1), conversation(2, "CPRIVATE", { is_private: true }),
      conversation(3, "GPRIVATE", { channel_type: "private_channel" }), conversation(4, "DDIRECT", { is_private: true }),
      conversation(5, "GGROUP", { is_mpim: true, is_private: true }), conversation(6, "GUNKNOWN", { is_private: true }),
    ];
    state.reply = async () => payload(rows);
    const result = await service.search(question);
    assert.equal(result.matches.length, 6);
    assert.equal(result.matches[1].conversationType, "private_channel");
    assert.equal(result.matches[2].conversationType, "private_channel");
    assert.equal(result.matches[3].conversationType, "im");
    assert.equal(result.matches[3].conversationLabel, "DM · Zeb");
    assert.equal(result.matches[4].conversationType, "mpim");
    assert.equal(result.matches[5].conversationType, "conversation");
    for (const match of result.matches.slice(3)) assert.doesNotMatch(match.conversationLabel, /#/);
    const answer = await service.ask({ requestId: result.requestId });
    assert.equal(answer.sourceIdsUsed.length, 6);
    assert.ok(state.answers[0].sources.some((source) => source.channelId === "DDIRECT"));
    assert.match(fs.readFileSync(historyPath, "utf8"), /SECRET_ANSWER/);
    assert.doesNotMatch(JSON.stringify((await service.history()).entries), /SECRET_|Zeb|Planning|permalink/);
    assert.equal(normalizeSlackSearchMatches(payload(rows), "TONE").length, 1, "a public-only request drops evidence explicitly outside its scope");
    const groupOnly = normalizeSlackSearchMatches(payload([conversation(7, "GMIXED")]), "TONE", ["public_channel", "mpim"]);
    assert.equal(groupOnly[0].conversationType, "mpim");
  });

  await check("DM/private conversation filters require their scope, and access errors retain consent guidance", async () => {
    const { state, service } = setup();
    state.identity.searchCapabilities = { known: true, publicChannel: true };
    for (const channel of ["DDIRECT", "GPRIVATE"]) {
      await assert.rejects(service.search({ ...question, filters: { channel } }), errorCode("search_scope_unavailable"));
    }
    assert.equal(state.calls.length, 0);
    await service.search(question);
    state.identity.searchCapabilities = { ...allCapabilities };
    await service.search({ ...question, filters: { channel: "DDIRECT" } });
    assert.match(state.calls.at(-1).params.query, /in:<#DDIRECT>/);
    await service.search({ ...question, filters: { channel: "GPRIVATE" } });
    assert.match(state.calls.at(-1).params.query, /in:<#GPRIVATE>/);
    for (const code of ["missing_scope", "access_denied"]) {
      state.reply = async () => { throw Object.assign(new Error("SECRET_SLACK_DIAGNOSTIC"), { code }); };
      await assert.rejects(service.search(question), (error) => {
        assert.equal(error.code, "slack_search_access");
        assert.match(error.message, /permissions.*consent/);
        assert.doesNotMatch(error.message, /SECRET/);
        return true;
      });
    }
  });

  await check("scope changes fence in-flight retrieval/answers, retained answers and pagination on the same token", async () => {
    for (const phase of ["retrieval", "answer", "cached-answer", "cursor"]) {
      const { state, service } = setup();
      state.identity.searchCapabilities = { ...allCapabilities };
      const began = deferred(), completion = deferred();
      state.reply = async () => payload([rawMessage()], "NEXT");
      let search, pending;
      if (phase === "retrieval") {
        state.reply = async () => { began.resolve(); return completion.promise; };
        pending = service.search(question);
        await began.promise;
      } else {
        search = await service.search(question);
        if (phase === "cached-answer") await service.ask({ requestId: search.requestId });
        if (phase === "answer") {
          state.answer = async ({ sources }) => { began.resolve(); await completion.promise; return { paragraphs: [{ text: "late", sourceIds: [sources[0].id] }], insufficientEvidence: false }; };
          pending = service.ask({ requestId: search.requestId });
          await began.promise;
        }
      }
      // Deliberately mutate the existing capability object: capture must own a
      // normalized copy rather than sharing a mutable header-derived object.
      state.identity.searchCapabilities.im = false;
      if (pending) {
        completion.resolve(payload([rawMessage()]));
        await assert.rejects(pending, errorCode("slack_identity_changed"));
      } else if (phase === "cursor") {
        await assert.rejects(service.search({ ...question, cursor: search.nextCursor }), errorCode("search_expired"));
      } else {
        await assert.rejects(service.ask({ requestId: search.requestId }), errorCode("search_expired"));
      }
      assert.equal(state.calls.length, 1, "no obsolete continuation or retry goes to Slack");
    }
  });

  await check("opaque pagination binds query/identity, deduplicates in Slack order and survives a failed page", async () => {
    const { state, service } = setup();
    state.reply = async () => payload([rawMessage(1)], "RAW_SLACK_CURSOR");
    const first = await service.search(question);
    assert.notEqual(first.nextCursor, "RAW_SLACK_CURSOR");
    await assert.rejects(service.search({ ...question, query: "changed", cursor: first.nextCursor }), errorCode("invalid_cursor"));
    state.reply = async () => { throw new Error("provider text must not leak"); };
    await assert.rejects(service.search({ ...question, cursor: first.nextCursor }), errorCode("slack_search_unavailable"));
    state.reply = async (params) => { assert.equal(params.cursor, "RAW_SLACK_CURSOR"); return payload([rawMessage(1), rawMessage(2)]); };
    const page = await service.search({ ...question, cursor: first.nextCursor });
    assert.equal(page.requestId, first.requestId);
    assert.equal(page.matches.length, 1);
    assert.equal(page.matches[0].text, "SECRET_RESULT_2");
    assert.equal((await service.history()).entries.length, 1);
    await assert.rejects(service.search({ ...question, cursor: first.nextCursor }), errorCode("search_expired"));
    const answer = await service.ask({ requestId: page.requestId });
    assert.equal(answer.sourceIdsUsed.length, 2);
    assert.equal(state.answers.length, 1);
    await service.ask({ requestId: page.requestId });
    assert.equal(state.answers.length, 1, "completed answers are not billed twice");
  });

  await check("answer failures preserve evidence, expose safe errors and validate supplied citation IDs", async () => {
    const { state, service } = setup();
    const search = await service.search(question);
    state.answer = async () => { throw Object.assign(new Error("SECRET_PROVIDER_DIAGNOSTIC"), { code: "codex_quota", status: 429 }); };
    await assert.rejects(service.ask({ requestId: search.requestId }), (error) => {
      assert.equal(error.code, "codex_quota"); assert.doesNotMatch(error.message, /SECRET/); return true;
    });
    state.answer = async () => ({ paragraphs: [{ text: "bad", sourceIds: ["invented-id"] }], insufficientEvidence: false });
    await assert.rejects(service.ask({ requestId: search.requestId }), errorCode("invalid_answer"));
    state.answer = async ({ sources }) => ({ paragraphs: [{ text: "valid", sourceIds: [sources[0].id] }], insufficientEvidence: false });
    await service.ask({ requestId: search.requestId });
    assert.equal(state.calls.length, 1, "retrying an answer never repeats Slack retrieval");
    state.reply = async () => payload([]);
    const empty = await service.search({ query: "No matching evidence" });
    assert.equal((await service.ask({ requestId: empty.requestId })).answer.insufficientEvidence, true);
    assert.equal(state.answers.length, 3, "empty evidence skips the model");
  });

  await check("empty initial retrieval can research twice, read a thread and publish verified new citations", async () => {
    let session, closed = 0;
    const candidate = { ...normalizeSlackSearchMatches(payload([rawMessage(2, { thread_ts: "1700000000.000001", content: "Authoritative thread conclusion" })]), "TONE")[0], researchCandidate: true };
    const { state, service, historyPath } = setup({ createResearch: async (options) => {
      session = options;
      return { getSources: () => [candidate], stats: () => ({ calls: 3, searches: 2, reads: 1, limited: false }), close: async () => { closed++; } };
    } });
    state.reply = async () => payload([]);
    state.read = async (method, params) => {
      if (method === "conversations.info") return { ok: true, channel: { id: "CONE", name: "Verified channel", is_channel: true } };
      if (method === "chat.getPermalink") return { ok: true, permalink: `${candidate.permalink}?thread_ts=1700000000.000001&cid=CONE` };
      assert.equal(method, "conversations.replies");
      assert.deepEqual(params, { channel: "CONE", ts: "1700000000.000001", oldest: candidate.ts, latest: candidate.ts, inclusive: true, limit: 2 });
      return { ok: true, messages: [{ ts: candidate.ts, thread_ts: "1700000000.000001", user: "UAUTHOR", text: "Authoritative thread conclusion" }] };
    };
    state.answer = async ({ sources, research }) => {
      assert.deepEqual(sources, []);
      assert.equal(research.userId, firstIdentity.userId);
      for (const name of ["slack_search_public_and_private", "slack_search_public_and_private", "slack_read_thread"]) {
        await session.beforeCall(name, { channel_id: "CONE" });
        await session.afterCall(name);
      }
      return { paragraphs: [{ text: "The thread concluded the launch was approved.", sourceIds: [candidate.id] }], insufficientEvidence: false };
    };
    const initial = await service.search({ ...question, filters: { channel: "CONE", after: "2023-01-01" } });
    const result = await service.ask({ requestId: initial.requestId });
    assert.equal(result.answer.insufficientEvidence, false);
    assert.equal(result.matches[0].text, "Authoritative thread conclusion");
    assert.equal(result.matches[0].userName, "UAUTHOR", "parsed display labels are not authoritative");
    assert.equal(result.matches[0].channelName, "Verified channel");
    assert.equal(Object.hasOwn(result.matches[0], "researchCandidate"), false);
    assert.deepEqual(result.sourceIdsUsed, [candidate.id]);
    assert.equal(result.research.searches, 2);
    assert.equal(session.filters.channel, "CONE");
    assert.equal(closed, 1);
    const cached = await service.ask({ requestId: initial.requestId });
    assert.deepEqual(cached, result);
    assert.equal(state.answers.length, 1);
    assert.match(fs.readFileSync(historyPath, "utf8"), /Authoritative thread conclusion/);
    assert.doesNotMatch(fs.readFileSync(historyPath, "utf8"), /researchCandidate/);
  });

  await check("research shares initial-search budget, including retried answers", async () => {
    let session, closed = 0;
    const { state, service } = setup({ searchLimitPerMinute: 2, createResearch: async (options) => {
      session = options;
      return { getSources: () => options.seedSources, stats: () => ({}), close: async () => { closed++; } };
    } });
    state.answer = async () => {
      await session.beforeCall("slack_search_public_and_private");
      await session.beforeCall("slack_search_public_and_private");
      assert.fail("third search must not dispatch");
    };
    const initial = await service.search(question);
    await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("rate_limited"));
    await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("rate_limited"));
    assert.equal(closed, 2);
  });

  await check("research fences identity and cancellation between tool turns, always closing bridge", async () => {
    for (const change of ["token", "scope", "release"]) {
      let session, closed = false;
      const { state, service } = setup({ createResearch: async (options) => {
        session = options;
        return { getSources: () => options.seedSources, stats: () => ({}), close: async () => { closed = true; } };
      } });
      state.identity.searchCapabilities = { ...allCapabilities };
      const initial = await service.search(question);
      state.answer = async () => {
        await session.beforeCall("slack_search_public_and_private");
        if (change === "token") state.identity.token = "changed";
        if (change === "scope") state.identity.searchCapabilities.im = false;
        if (change === "release") await service.release({ requestId: initial.requestId });
        await session.afterCall("slack_search_public_and_private");
        assert.fail("late evidence must be fenced");
      };
      await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode(change === "release" ? "search_expired" : "slack_identity_changed"));
      assert.equal(closed, true);
    }
  });

  await check("new citations must resolve to real messages and authoritative matching permalinks", async () => {
    for (const failure of ["absent", "author", "body", "link", "invented-id"]) {
      const candidate = normalizeSlackSearchMatches(payload([rawMessage(2)]), "TONE")[0];
      let closed = false;
      const { state, service } = setup({ createResearch: async () => ({
        getSources: () => [candidate], stats: () => ({}), close: async () => { closed = true; },
      }) });
      state.read = async (method) => method === "conversations.info" ? { ok: true, channel: { id: "CONE", is_channel: true } } : method === "chat.getPermalink"
        ? { ok: true, permalink: failure === "link" ? "https://fixture.slack.com/archives/COTHER/p1700000000000002" : candidate.permalink }
        : { ok: true, messages: failure === "absent" ? [] : [{ ts: candidate.ts, user: failure === "author" ? "UWRONG" : "UAUTHOR", text: failure === "body" ? "Spoofed body" : candidate.text }] };
      state.answer = async () => ({ paragraphs: [{ text: "Unverified claim", sourceIds: [failure === "invented-id" ? "unseen" : candidate.id] }], insufficientEvidence: false });
      const initial = await service.search(question);
      await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("invalid_answer"));
      assert.equal(closed, true);
      if (failure === "invented-id") assert.equal(state.calls.length, 1);
      else if (failure !== "link") assert.ok(state.calls.some((call) => call.method === "conversations.history"), "body and author failures must reach the exact message read");
    }
  });

  await check("a rejected citation regenerates once from verified sources without the rejected draft or candidate", async () => {
    const candidates = normalizeSlackSearchMatches(payload([rawMessage(2), rawMessage(3)]), "TONE");
    let closed = 0, statsReads = 0;
    const { state, service, historyPath } = setup({ createResearch: async () => ({
      getSources: () => candidates,
      stats: () => { statsReads++; return { calls: 2, searches: 1, reads: 1, limited: false }; },
      close: async () => { closed++; },
    }) });
    state.read = async (method, params) => {
      if (method === "conversations.info") return { ok: true, channel: { id: "CONE", is_channel: true } };
      const source = candidates.find((candidate) => candidate.ts === (params.message_ts || params.oldest));
      if (method === "chat.getPermalink") return { ok: true, permalink: source.permalink };
      return { ok: true, messages: [{ ts: source.ts, user: source.userId, text: source === candidates[0] ? "Different actual message" : source.text }] };
    };
    state.answer = async (input) => {
      assert.equal(input.viewerUserId, firstIdentity.userId, "research and evidence-only recovery retain the verified viewer identity");
      if (input.research) return { paragraphs: [{ text: "REJECTED_DRAFT_CLAIM", sourceIds: candidates.map((source) => source.id) }], insufficientEvidence: false };
      assert.equal(closed, 1, "research closes before the fresh answer starts");
      assert.deepEqual(Object.keys(input).sort(), ["priorQuestions", "question", "signal", "sources", "viewerUserId"]);
      assert.equal(input.question, question.query);
      assert.deepEqual(input.priorQuestions, ["Earlier original question"]);
      assert.equal(input.signal, state.answers[0].signal, "recovery shares the original deadline and cancellation signal");
      assert.equal(input.sources[0].id, candidates[1].id, "cited verified evidence precedes unrelated initial hits");
      assert.doesNotMatch(JSON.stringify(input), new RegExp(`REJECTED_DRAFT_CLAIM|SECRET_RESULT_2|${candidates[0].id}`));
      return { paragraphs: [{ text: "FRESH_VERIFIED_ANSWER", sourceIds: [candidates[1].id] }], insufficientEvidence: false };
    };
    const initial = await service.search({ ...question, priorQuestions: ["Earlier original question"] });
    const result = await service.ask({ requestId: initial.requestId });
    assert.equal(result.answer.paragraphs[0].text, "FRESH_VERIFIED_ANSWER");
    assert.deepEqual(result.matches.map((source) => source.id), [initial.matches[0].id, candidates[1].id]);
    assert.deepEqual(result.sourceIdsUsed, [candidates[1].id, initial.matches[0].id]);
    assert.equal(result.research.verificationRejected, 1);
    assert.equal(result.research.limited, false);
    assert.equal(closed, 1);
    assert.equal(statsReads, 1);
    assert.equal(state.answers.length, 2);
    assert.equal(state.calls.filter((call) => call.method === "assistant.search.context").length, 1);
    assert.deepEqual(await service.ask({ requestId: initial.requestId }), result);
    assert.equal(state.answers.length, 2, "the recovered answer is cached");
    assert.match(fs.readFileSync(historyPath, "utf8"), /FRESH_VERIFIED_ANSWER/);
    assert.doesNotMatch(fs.readFileSync(historyPath, "utf8"), /REJECTED_DRAFT|SECRET_RESULT_2/);
  });

  await check("entirely rejected research returns insufficient evidence without an empty model call", async () => {
    const [candidate] = normalizeSlackSearchMatches(payload([rawMessage(2)]), "TONE");
    let closed = 0;
    const { state, service } = setup({ createResearch: async () => ({
      getSources: () => [candidate], stats: () => ({ limited: false }), close: async () => { closed++; },
    }) });
    state.reply = async () => payload([]);
    state.read = async (method) => method === "conversations.info" ? { ok: true, channel: { id: "CONE", is_channel: true } }
      : method === "chat.getPermalink" ? { ok: true, permalink: candidate.permalink } : { ok: true, messages: [] };
    state.answer = async () => ({ paragraphs: [{ text: "REJECTED_CLAIM", sourceIds: [candidate.id] }], insufficientEvidence: false });
    const initial = await service.search(question);
    const result = await service.ask({ requestId: initial.requestId });
    assert.equal(result.answer.insufficientEvidence, true);
    assert.equal(result.answer.paragraphs[0].sourceIds.length, 0);
    assert.doesNotMatch(JSON.stringify(result), /REJECTED_CLAIM|SECRET_RESULT/);
    assert.deepEqual(result.matches, []);
    assert.deepEqual(result.sourceIdsUsed, []);
    assert.equal(result.research.verificationRejected, 1);
    assert.equal(state.answers.length, 1);
    assert.equal(closed, 1);
  });

  await check("thirteen new citations recover within twelve verification reads and twenty prompt sources", async () => {
    const candidates = normalizeSlackSearchMatches(payload(Array.from({ length: 13 }, (_, index) => rawMessage(index + 21))), "TONE");
    let closed = 0;
    const { state, service } = setup({ createResearch: async () => ({
      getSources: () => candidates, stats: () => ({ limited: false }), close: async () => { closed++; },
    }) });
    state.reply = async () => payload(Array.from({ length: 20 }, (_, index) => rawMessage(index + 1)));
    state.read = async (method, params) => {
      if (method === "conversations.info") return { ok: true, channel: { id: "CONE", is_channel: true } };
      const source = candidates.find((candidate) => candidate.ts === (params.message_ts || params.oldest));
      if (method === "chat.getPermalink") return { ok: true, permalink: source.permalink };
      return { ok: true, messages: [{ ts: source.ts, user: source.userId, text: source.text }] };
    };
    state.answer = async ({ sources, research }) => {
      if (research) return { paragraphs: [{ text: "DRAFT_WITH_THIRTEEN_SOURCES", sourceIds: candidates.map((source) => source.id) }], insufficientEvidence: false };
      assert.equal(closed, 1);
      assert.equal(sources.length, 20);
      assert.deepEqual(sources.slice(0, 12).map((source) => source.id), candidates.slice(0, 12).map((source) => source.id));
      assert.ok(!sources.some((source) => source.id === candidates[12].id));
      return { paragraphs: [{ text: "A fresh bounded summary", sourceIds: sources.slice(0, 12).map((source) => source.id) }], insufficientEvidence: false };
    };
    const initial = await service.search(question);
    const result = await service.ask({ requestId: initial.requestId });
    assert.equal(state.calls.filter((call) => call.method === "conversations.history").length, 12);
    assert.equal(state.calls.filter((call) => call.method === "chat.getPermalink").length, 12);
    assert.equal(result.matches.length, 32);
    assert.equal(result.sourceIdsUsed.length, 20);
    assert.equal(result.research.verificationRejected, 1);
    assert.equal(result.research.limited, true);
    assert.equal(state.answers.length, 2);
    assert.equal(closed, 1);
  });

  await check("a recovery answer that cites rejected evidence fails without another recovery", async () => {
    const [candidate] = normalizeSlackSearchMatches(payload([rawMessage(2)]), "TONE");
    let closed = 0;
    const { state, service } = setup({ createResearch: async () => ({
      getSources: () => [candidate], stats: () => ({}), close: async () => { closed++; },
    }) });
    state.read = async (method) => method === "conversations.info" ? { ok: true, channel: { id: "CONE", is_channel: true } }
      : method === "chat.getPermalink" ? { ok: true, permalink: candidate.permalink } : { ok: true, messages: [] };
    state.answer = async () => ({ paragraphs: [{ text: "Still unsupported", sourceIds: [candidate.id] }], insufficientEvidence: false });
    const initial = await service.search(question);
    await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("invalid_answer"));
    assert.equal(state.answers.length, 2);
    assert.equal(closed, 1);
    state.answer = async ({ sources }) => ({ paragraphs: [{ text: "Original evidence remains available", sourceIds: [sources[0].id] }], insufficientEvidence: false });
    assert.equal((await service.ask({ requestId: initial.requestId })).matches.length, 1, "failed recovery never publishes candidates");
  });

  await check("recovery fences connection changes, cancellation and the original deadline before publication", async () => {
    for (const change of ["cleanup-identity", "identity", "scope", "cancel", "deadline"]) {
      const [candidate] = normalizeSlackSearchMatches(payload([rawMessage(2)]), "TONE");
      const controller = new AbortController();
      let closed = 0;
      const { state, service } = setup({ answerTimeoutMs: change === "deadline" ? 20 : 1_000, createResearch: async () => ({
        getSources: () => [candidate], stats: () => ({}), close: async () => {
          closed++;
          if (change === "cleanup-identity") state.identity.token = "replacement-token";
        },
      }) });
      state.identity.searchCapabilities = { ...allCapabilities };
      state.read = async (method) => method === "conversations.info" ? { ok: true, channel: { id: "CONE", is_channel: true } }
        : method === "chat.getPermalink" ? { ok: true, permalink: candidate.permalink } : { ok: true, messages: [] };
      state.answer = async ({ sources, research, signal }) => {
        if (research) return { paragraphs: [{ text: "Rejected draft", sourceIds: [candidate.id] }], insufficientEvidence: false };
        if (change === "identity") state.identity.token = "replacement-token";
        if (change === "scope") state.identity.searchCapabilities.im = false;
        if (change === "cancel") controller.abort();
        if (change === "deadline") await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        return { paragraphs: [{ text: "LATE_RECOVERY_MUST_NOT_PUBLISH", sourceIds: [sources[0].id] }], insufficientEvidence: false };
      };
      const initial = await service.search(question);
      const keepAlive = setTimeout(() => {}, 1_000);
      try {
        await assert.rejects(service.ask({ requestId: initial.requestId }, { signal: controller.signal }),
          errorCode(change === "deadline" ? "codex_timeout" : change === "cancel" ? "request_cancelled" : "slack_identity_changed"));
      } finally { clearTimeout(keepAlive); }
      assert.equal(state.answers.length, change === "cleanup-identity" ? 1 : 2);
      assert.equal(closed, 1);
    }
  });

  await check("canonical permalinks recover missing and stale thread parents before the exact message read", async () => {
    for (const kind of ["missing", "stale", "unthreaded"]) {
      const parentTs = "1699999999.000001";
      const candidate = normalizeSlackSearchMatches(payload([rawMessage(2, kind === "missing" ? {} : { thread_ts: "1699999998.000001" })]), "TONE")[0];
      const permalink = `${candidate.permalink}${kind === "unthreaded" ? "" : `?thread_ts=${parentTs}&cid=CONE`}`;
      const { state, service } = setup({ createResearch: async () => ({
        getSources: () => [candidate], stats: () => ({}), close: async () => {},
      }) });
      state.reply = async () => payload([]);
      state.read = async (method, params) => {
        if (method === "conversations.info") return { ok: true, channel: { id: "CONE", is_channel: true } };
        if (method === "chat.getPermalink") {
          assert.deepEqual(params, { channel: "CONE", message_ts: candidate.ts });
          return { ok: true, permalink };
        }
        assert.equal(method, kind === "unthreaded" ? "conversations.history" : "conversations.replies");
        assert.deepEqual(params, { channel: "CONE", ...(kind === "unthreaded" ? {} : { ts: parentTs }),
          oldest: candidate.ts, latest: candidate.ts, inclusive: true, limit: 2 });
        assert.equal(state.calls.at(-2).method, "chat.getPermalink", "canonical parent must be resolved before reading");
        return { ok: true, messages: [{ ts: candidate.ts, user: candidate.userId, text: candidate.text,
          ...(kind === "unthreaded" ? {} : { thread_ts: parentTs }) }] };
      };
      state.answer = async () => ({ paragraphs: [{ text: "Verified conclusion", sourceIds: [candidate.id] }], insufficientEvidence: false });
      const initial = await service.search(question);
      const result = await service.ask({ requestId: initial.requestId });
      assert.equal(result.matches[0].permalink, permalink);
      assert.equal(result.matches[0].threadTs, kind === "unthreaded" ? undefined : parentTs);
      assert.deepEqual(result.answer.paragraphs[0].sourceIds, [candidate.id]);
    }
  });

  await check("invalid canonical links cannot select a conversation or message body read", async () => {
    const candidate = normalizeSlackSearchMatches(payload([rawMessage(2)]), "TONE")[0];
    const invalidLinks = ["not a URL", candidate.permalink.replace("https:", "http:"),
      candidate.permalink.replace("fixture.slack.com", "evil.example"),
      candidate.permalink.replace("fixture.slack.com", "fixture.slack.com.evil.example"),
      candidate.permalink.replace("https://", "https://user:secret@"),
      candidate.permalink.replace("fixture.slack.com", "fixture.slack.com:444"),
      candidate.permalink.replace("CONE", "COTHER"), candidate.permalink.replace(/2$/, "3"),
      `${candidate.permalink}?cid=COTHER`, `${candidate.permalink}?thread_ts=invalid`,
      `${candidate.permalink}?thread_ts=`, `${candidate.permalink}#message`];
    for (const permalink of invalidLinks) {
      const { state, service } = setup({ createResearch: async () => ({
        getSources: () => [candidate], stats: () => ({}), close: async () => {},
      }) });
      state.read = async (method) => {
        if (method === "conversations.info") return { ok: true, channel: { id: "CONE", is_channel: true } };
        assert.equal(method, "chat.getPermalink", "reject the canonical link before reading any message");
        return { ok: true, permalink };
      };
      state.answer = async () => ({ paragraphs: [{ text: "Unverified claim", sourceIds: [candidate.id] }], insufficientEvidence: false });
      const initial = await service.search(question);
      await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("invalid_answer"));
      assert.deepEqual(state.calls.map((call) => call.method), ["assistant.search.context", "conversations.info", "chat.getPermalink"]);
    }
  });

  await check("parsed private-channel candidates cannot use broader history grants to bypass search scope", async () => {
    let session;
    const candidate = normalizeSlackSearchMatches(payload([rawMessage(2)]), "TONE")[0];
    for (const phase of ["tool", "citation"]) {
      const { state, service } = setup({ createResearch: async (options) => {
        session = options;
        return { getSources: () => [candidate], stats: () => ({}), close: async () => {} };
      } });
      state.read = async (method) => {
        assert.equal(method, "conversations.info", "no private message body may be read");
        return { ok: true, channel: { id: "CONE", is_channel: true, is_private: true } };
      };
      state.answer = async () => {
        if (phase === "tool") await session.beforeCall("slack_read_channel", { channel_id: "CONE" });
        return { paragraphs: [{ text: "claim", sourceIds: [candidate.id] }], insufficientEvidence: false };
      };
      const initial = await service.search(question);
      await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("search_scope_unavailable"));
    }
  });

  await check("MCP mention labels and attachment placeholders compare against canonical Slack text", async () => {
    for (const mention of ["UAUTHOR", "UWRONG"]) {
      const candidate = normalizeSlackSearchMatches(payload([rawMessage(2, { content: `Ask <@${mention}|Person> about <#CONE|channel>.\nAttachment: [no preview available]` })]), "TONE")[0];
      const { state, service } = setup({ createResearch: async () => ({
        getSources: () => [candidate], stats: () => ({}), close: async () => {},
      }) });
      state.read = async (method) => method === "conversations.info" ? { ok: true, channel: { id: "CONE", is_channel: true } }
        : method === "chat.getPermalink" ? { ok: true, permalink: candidate.permalink }
          : { ok: true, messages: [{ ts: candidate.ts, user: "UAUTHOR", text: "Ask <@UAUTHOR> about <#CONE|original-name>." }] };
      state.answer = async () => ({ paragraphs: [{ text: "claim", sourceIds: [candidate.id] }], insufficientEvidence: false });
      const initial = await service.search(question);
      if (mention === "UWRONG") await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("invalid_answer"));
      else assert.equal((await service.ask({ requestId: initial.requestId })).matches.at(-1).text, "Ask <@UAUTHOR> about <#CONE|original-name>.");
    }
  });

  await check("MCP displayed blockquotes and Slack entities match exactly one presentation pass", async () => {
    const parentTs = "1699999999.000001";
    const fixtures = [
      { text: "Following up on the discussion:\n&gt; Will the tenant stay paused?\nWe agreed to resume it after the review.",
        excerpt: "Following up on the discussion:\n> Will the tenant stay paused?\nWe agreed to resume it after the review." },
      { text: "Ask <@UAUTHOR> in <#CONE|old-name>: capacity &lt; 10 &amp; latency &gt; 2.",
        excerpt: "Ask <@UAUTHOR|Person> in <#CONE|channel>: capacity < 10 & latency > 2.\nAttachment: [no preview available]" },
      { text: "Search keeps &lt;tag&gt; &amp; escaped text.", excerpt: "Search keeps &lt;tag&gt; &amp; escaped text." },
      { text: "A literal nested entity &amp;gt; stays escaped once.", excerpt: "A literal nested entity &gt; stays escaped once." },
      { text: "A literal nested entity &amp;gt; stays escaped once.", excerpt: "A literal nested entity > stays escaped once.", invalid: true },
      { text: "A literal nested entity &amp;lt; stays escaped once.", excerpt: "A literal nested entity < stays escaped once.", invalid: true },
      { text: "A literal nested entity &amp;amp; stays escaped once.", excerpt: "A literal nested entity & stays escaped once.", invalid: true },
      { text: "&gt; We agreed to resume it.", excerpt: "> We agreed to delete it.", invalid: true },
      { text: "Ask <@UAUTHOR>: capacity &lt; 10.", excerpt: "Ask <@UWRONG|Person>: capacity < 10.", invalid: true },
      { text: "A literal > sign.", excerpt: "A literal &gt; sign.", invalid: true },
      { text: "A literal &quot;quote&quot;.", excerpt: 'A literal "quote".', invalid: true },
      { text: "A literal &#62; sign.", excerpt: "A literal > sign.", invalid: true },
    ];
    for (const { text, excerpt, invalid } of fixtures) {
      const candidate = normalizeSlackSearchMatches(payload([rawMessage(2, { content: excerpt, thread_ts: parentTs })]), "TONE")[0];
      const { state, service } = setup({ createResearch: async () => ({
        getSources: () => [candidate], stats: () => ({}), close: async () => {},
      }) });
      state.read = async (method) => {
        if (method === "conversations.info") return { ok: true, channel: { id: "CONE", is_channel: true } };
        if (method === "chat.getPermalink") return { ok: true, permalink: `${candidate.permalink}?thread_ts=${parentTs}&cid=CONE` };
        assert.equal(method, "conversations.replies");
        return { ok: true, messages: [{ ts: candidate.ts, thread_ts: parentTs, user: "UAUTHOR", text }] };
      };
      state.answer = async () => ({ paragraphs: [{ text: "Verified conclusion", sourceIds: [candidate.id] }], insufficientEvidence: false });
      const initial = await service.search(question);
      if (invalid) await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("invalid_answer"));
      else assert.equal((await service.ask({ requestId: initial.requestId })).matches.at(-1).text, text, "publish the unchanged authoritative Slack body");
    }
  });

  await check("an overall answer deadline aborts research startup", async () => {
    const { service } = setup({ answerTimeoutMs: 20, createResearch: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }) });
    const initial = await service.search(question);
    const keepAlive = setTimeout(() => {}, 1_000);
    try { await assert.rejects(service.ask({ requestId: initial.requestId }), errorCode("codex_timeout")); }
    finally { clearTimeout(keepAlive); }
  });

  await check("identity invalidation during bridge cleanup cannot publish a prepared answer", async () => {
    const closing = deferred(), completion = deferred();
    const { service } = setup({ createResearch: async (options) => ({
      getSources: () => options.seedSources, stats: () => ({}),
      close: async () => { closing.resolve(); await completion.promise; },
    }) });
    const initial = await service.search(question);
    const pending = service.ask({ requestId: initial.requestId });
    await closing.promise;
    service.invalidate();
    completion.resolve();
    await assert.rejects(pending, errorCode("slack_identity_changed"));
  });

  await check("search and pages share the ten/minute allowance across credential refresh", async () => {
    const { state, service } = setup();
    state.reply = async () => payload([rawMessage()], "NEXT");
    let result = await service.search(question);
    for (let n = 0; n < 9; n++) result = await service.search({ ...question, cursor: result.nextCursor });
    await assert.rejects(service.search(question), (error) => { assert.equal(error.code, "rate_limited"); assert.equal(error.retryAfterMs, 60_000); return true; });
    state.identity.token = "refreshed-same-person";
    service.invalidate();
    await assert.rejects(service.search(question), errorCode("rate_limited"));
    assert.equal(state.calls.length, 10);
    state.time += 60_001;
    await service.search(question);
    assert.equal(state.calls.length, 11);
  });

  await check("upstream Retry-After is honored without retry loops", async () => {
    const { state, service } = setup();
    state.reply = async () => { throw Object.assign(new Error("noisy"), { code: "ratelimited", retryAfterMs: 125_000 }); };
    await assert.rejects(service.search(question), errorCode("rate_limited"));
    state.time += 60_001;
    await assert.rejects(service.search(question), (error) => { assert.equal(error.retryAfterMs, 64_999); return true; });
    assert.equal(state.calls.length, 1);
    state.time += 65_000;
    state.reply = async () => payload([]);
    await service.search(question);
    assert.equal(state.calls.length, 2);
  });

  await check("late retrieval is fenced on token changes, explicit invalidation and request cancellation", async () => {
    for (const change of ["token", "invalidate", "abort"]) {
      const { state, service } = setup();
      const began = deferred(), completion = deferred(), controller = new AbortController();
      state.reply = async () => { began.resolve(); return completion.promise; };
      const work = service.search(question, { signal: controller.signal });
      await began.promise;
      if (change === "token") state.identity.token = "replaced-token";
      if (change === "invalidate") service.invalidate();
      if (change === "abort") controller.abort();
      completion.resolve(payload([rawMessage()]));
      await assert.rejects(work, errorCode(change === "abort" ? "request_cancelled" : "slack_identity_changed"));
      if (change !== "token") assert.equal(state.calls[0].signal.aborted, true);
    }
  });

  await check("release aborts pending answers, expiration evicts evidence, and a new identity cannot continue a cursor", async () => {
    const { state, service } = setup({ contextTtlMs: 1_000 });
    state.reply = async () => payload([rawMessage()], "NEXT");
    const search = await service.search(question);
    const began = deferred(), completion = deferred();
    state.answer = async ({ sources }) => { began.resolve(); await completion.promise; return { paragraphs: [{ text: "late", sourceIds: [sources[0].id] }], insufficientEvidence: false }; };
    const answer = service.ask({ requestId: search.requestId });
    await began.promise;
    await service.release({ requestId: search.requestId });
    assert.equal(state.answers[0].signal.aborted, true);
    completion.resolve();
    await assert.rejects(answer, errorCode("search_expired"));
    const expiring = await service.search(question);
    state.time += 1_001;
    await assert.rejects(service.ask({ requestId: expiring.requestId }), errorCode("search_expired"));
    const old = await service.search(question);
    state.identity = { ...secondIdentity };
    await assert.rejects(service.search({ ...question, cursor: old.nextCursor }), errorCode("search_expired"));
    assert.deepEqual((await service.history()).entries, []);
  });

  await check("the expiry prune is one timers.every(\"search-expiry\") at min(30s, max(50ms, TTL)), default unref, its step the prune, cancelled by stop()", async () => {
    // A recording fake of the plugin timers' every(name, ms, fn, options) -> cancel (5.26).
    const recorded = [];
    const timers = { every: (name, ms, fn, options) => {
      const call = { name, ms, fn, options, cancels: 0 };
      recorded.push(call);
      return () => { call.cancels += 1; };
    } };
    const standard = setup({ timers }).service;
    const short = setup({ timers, contextTtlMs: 1_000 });
    const tiny = setup({ timers, contextTtlMs: 10 }).service;
    assert.deepEqual(recorded.map(({ name, ms, options }) => ({ name, ms, options })), [
      { name: "search-expiry", ms: 30_000, options: undefined },
      { name: "search-expiry", ms: 1_000, options: undefined },
      { name: "search-expiry", ms: 50, options: undefined },
    ]);
    // One run of the step past the TTL releases the context, aborting its pending answer.
    const search = await short.service.search(question);
    const began = deferred(), completion = deferred();
    short.state.answer = async ({ sources }) => { began.resolve(); await completion.promise; return { paragraphs: [{ text: "late", sourceIds: [sources[0].id] }], insufficientEvidence: false }; };
    const answer = short.service.ask({ requestId: search.requestId });
    await began.promise;
    short.state.time += 1_001;
    assert.equal(recorded[1].fn(), undefined);
    assert.equal(short.state.answers[0].signal.aborted, true);
    completion.resolve();
    await assert.rejects(answer, errorCode("search_expired"));
    for (const service of [standard, short.service, tiny]) service.stop();
    assert.deepEqual(recorded.map((call) => call.cancels), [1, 1, 1]);
  });

  await check("evidence caps stop pagination and bounded answer input uses the first ranked sources", async () => {
    const { state, service } = setup({ maxSources: 25, maxContexts: 2 });
    state.reply = async (params) => payload(Array.from({ length: 20 }, (_, i) => rawMessage(i + (params.cursor ? 21 : 1))), "NEXT");
    const first = await service.search(question);
    const page = await service.search({ ...question, cursor: first.nextCursor });
    assert.equal(page.matches.length, 5);
    assert.equal(page.limitReached, true);
    assert.equal(page.nextCursor, null);
    const answer = await service.ask({ requestId: first.requestId });
    assert.equal(answer.sourceIdsUsed.length, 20);
    assert.equal(state.answers[0].sources.length, 20);
    await service.search({ query: "Second context" });
    await service.search({ query: "Third context" });
    await assert.rejects(service.ask({ requestId: first.requestId }), errorCode("search_expired"));
  });

  await check("status caches only capabilities; connection/access failures clear active protected content", async () => {
    const { state, service } = setup();
    const first = await service.search(question);
    assert.equal((await service.status()).semanticEnabled, true);
    assert.equal((await service.status()).configured, true);
    assert.equal(state.calls.filter((call) => call.method === "assistant.search.info").length, 1);
    state.reply = async () => ({ ok: false, error: "missing_scope" });
    await assert.rejects(service.search(question), errorCode("slack_search_access"));
    await assert.rejects(service.ask({ requestId: first.requestId }), errorCode("search_expired"));
    state.identity = null;
    assert.equal((await service.status()).configured, false);
    await assert.rejects(service.history(), errorCode("not_configured"));
  });

  await check("history write failure does not block retrieval or expose filesystem details", async () => {
    const { service } = setup({ historyOptions: { write() { throw new Error("SECRET_PATH"); } } });
    const result = await service.search(question);
    assert.equal(result.matches.length, 1);
    assert.match(result.historyWarning, /could not be saved/);
    assert.doesNotMatch(result.historyWarning, /SECRET_PATH/);
    const answer = await service.ask({ requestId: result.requestId });
    assert.equal(answer.answer.paragraphs[0].text, "SECRET_ANSWER");
    assert.match(answer.historyWarning, /could not be saved/, "automatic answer must not hide a failed question save");
    assert.equal((await service.ask({ requestId: result.requestId })).historyWarning, answer.historyWarning);
  });

  await check("saved search pages and answers restore after restart without retrieval or another model turn", async () => {
    const { state, service, dependencies, historyPath } = setup();
    state.reply = async (params) => payload([rawMessage(params.cursor ? 2 : 1)], params.cursor ? "" : "NEXT");
    const initial = await service.search(question);
    await service.search({ ...question, cursor: initial.nextCursor });
    const answered = await service.ask({ requestId: initial.requestId });
    const metadata = (await service.history()).entries[0];
    assert.equal(metadata.hasResult, true);
    assert.equal(metadata.resultKind, "answer");
    assert.equal(metadata.messageCount, 2);
    assert.doesNotMatch(JSON.stringify(metadata), /SECRET_|accessKey|runId|permalink/);
    service.stop();
    const restarted = createSlackSearchService(dependencies);
    services.push(restarted);
    const calls = state.calls.length, answers = state.answers.length;
    const restored = await restarted.openHistory({ id: metadata.id });
    assert.deepEqual(restored.result.answer, answered.answer);
    assert.deepEqual(restored.result.matches, answered.matches);
    assert.deepEqual(restored.result.sourceIdsUsed, answered.sourceIdsUsed);
    assert.equal(restored.nextCursor, null);
    assert.notEqual(restored.requestId, initial.requestId);
    assert.doesNotMatch(JSON.stringify(restored), /accessKey|runId|fixture-token/);
    assert.deepEqual((await restarted.ask({ requestId: restored.requestId })).answer, answered.answer);
    assert.equal(state.calls.length, calls);
    assert.equal(state.answers.length, answers);
    assert.equal(fs.statSync(historyPath).mode & 0o777, 0o600);
  });

  await check("history restoration fences exact grants and identity without reading saved private bodies", async () => {
    const { state, service } = setup();
    state.identity.searchCapabilities = { ...allCapabilities };
    state.reply = async () => payload([rawMessage(1, { channel_id: "DDIRECT", channel_name: "Private person",
      permalink: "https://fixture.slack.com/archives/DDIRECT/p1700000000000001" })]);
    await service.search(question);
    const { id } = (await service.history()).entries[0];
    const calls = state.calls.length;
    state.identity.searchCapabilities = { ...allCapabilities, im: false };
    const changed = await service.openHistory({ id });
    assert.equal(changed.result, null);
    assert.equal(changed.resultUnavailable, true);
    assert.equal(changed.entry.hasResult, false);
    assert.doesNotMatch(JSON.stringify(changed), /SECRET_|Private person|permalink|messageCount/);
    assert.equal((await service.history()).entries[0].hasResult, false);
    state.identity = { ...secondIdentity };
    await assert.rejects(service.openHistory({ id }), errorCode("history_not_found"));
    assert.equal(state.calls.length, calls);
    state.identity = { ...firstIdentity, searchCapabilities: { ...allCapabilities } };
    assert.equal((await service.openHistory({ id })).result.matches[0].channelId, "DDIRECT");
  });

  await check("legacy questions restore only input, and removed saved searches cannot return", async () => {
    const store = createSlackSearchHistory({ path: path.join(temporary, "legacy-open.json") });
    const entry = store.record(firstIdentity.identityKey, question);
    const { state, service } = setup({ history: store });
    const restored = await service.openHistory({ id: entry.id });
    assert.equal(restored.entry.query, question.query);
    assert.equal(restored.result, null);
    assert.equal(restored.requestId, undefined);
    assert.equal(state.calls.length + state.answers.length, 0);
    await service.removeHistory({ id: entry.id });
    await assert.rejects(service.openHistory({ id: entry.id }), errorCode("history_not_found"));
  });

  await check("result save failures preserve visible evidence and answers with a safe warning", async () => {
    const backing = createSlackSearchHistory({ path: path.join(temporary, "result-failure.json") });
    const history = { ...backing, saveResult() { throw new Error("SECRET_PATH"); } };
    const { service } = setup({ history });
    const initial = await service.search(question);
    assert.equal(initial.matches.length, 1);
    assert.match(initial.historyWarning, /Results could not be saved/);
    const answer = await service.ask({ requestId: initial.requestId });
    assert.equal(answer.answer.paragraphs[0].text, "SECRET_ANSWER");
    assert.match(answer.historyWarning, /Results could not be saved/);
    assert.doesNotMatch(answer.historyWarning, /SECRET_PATH/);
    assert.equal((await service.history()).entries[0].hasResult, false);
    assert.equal((await service.ask({ requestId: initial.requestId })).historyWarning, answer.historyWarning);
  });

  await check("deleted, cleared and superseded history rejects late answer saves", async () => {
    for (const action of ["remove", "clear", "supersede"]) {
      const { state, service } = setup();
      const first = await service.search(question);
      const { id } = (await service.history()).entries[0];
      const began = deferred(), completion = deferred();
      state.answer = async ({ sources }) => {
        began.resolve(); await completion.promise;
        return { paragraphs: [{ text: "LATE_OLD_ANSWER", sourceIds: [sources[0].id] }], insufficientEvidence: false };
      };
      const pending = service.ask({ requestId: first.requestId });
      await began.promise;
      if (action === "remove") await service.removeHistory({ id });
      else if (action === "clear") await service.clearHistory();
      else {
        state.reply = async () => payload([rawMessage(2)]);
        await service.search(question);
      }
      completion.resolve();
      assert.equal((await pending).answer.paragraphs[0].text, "LATE_OLD_ANSWER");
      if (action === "supersede") {
        const restored = await service.openHistory({ id });
        assert.equal(restored.result.matches[0].text, "SECRET_RESULT_2");
        assert.equal(restored.result.answer, null);
      } else assert.equal((await service.history()).entries.length, 0);
    }
  });

  await check("failed and canceled answers never persist, including cancellation during research cleanup", async () => {
    for (const action of ["fail", "abort", "identity"]) {
      const closing = deferred(), completion = deferred();
      const { state, service, historyPath } = setup({ createResearch: async () => ({
        getSources: () => [], stats: () => ({}),
        close: async () => { closing.resolve(); await completion.promise; },
      }) });
      const initial = await service.search(question);
      if (action === "fail") state.answer = async () => { throw Object.assign(new Error("FAILED_DRAFT"), { code: "codex_failed" }); };
      const controller = new AbortController();
      const pending = service.ask({ requestId: initial.requestId }, { signal: controller.signal });
      await closing.promise;
      if (action === "abort") controller.abort();
      if (action === "identity") state.identity = { ...secondIdentity };
      completion.resolve();
      await assert.rejects(pending, errorCode(action === "fail" ? "codex_failed" : action === "abort" ? "request_cancelled" : "slack_identity_changed"));
      assert.doesNotMatch(fs.readFileSync(historyPath, "utf8"), /SECRET_ANSWER|FAILED_DRAFT/);
    }
  });

  await check("a failed rerun keeps saved results and answering that older snapshot cannot overwrite its replacement", async () => {
    const { state, service } = setup();
    await service.search(question);
    const { id } = (await service.history()).entries[0];
    state.reply = async () => { throw new Error("RETRIEVAL_FAILED"); };
    await assert.rejects(service.search(question), errorCode("slack_search_unavailable"));
    const old = await service.openHistory({ id });
    assert.equal(old.result.matches[0].text, "SECRET_RESULT_1");
    state.reply = async () => payload([rawMessage(2)]);
    await service.search(question);
    const answer = await service.ask({ requestId: old.requestId });
    assert.equal(answer.answer.paragraphs[0].text, "SECRET_ANSWER");
    const latest = await service.openHistory({ id });
    assert.equal(latest.result.matches[0].text, "SECRET_RESULT_2");
    assert.equal(latest.result.answer, null);
  });

  await check("HTTP disconnect aborts retrieval; safe JSON errors and no-store are enforced", async () => {
    const { state, dependencies } = setup();
    const app = express();
    app.use(express.json({ limit: "32kb" }));
    const service = registerSlackSearchRoutes(app, dependencies);
    services.push(service);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const invalid = await fetch(`${base}/api/slack/search`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "" }) });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.headers.get("cache-control"), "no-store");
      assert.equal((await invalid.json()).code, "invalid_search");
      const began = deferred(), aborted = deferred();
      state.reply = async (_params, { signal }) => { began.resolve(); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => { aborted.resolve(); reject(signal.reason); }, { once: true })); };
      const request = http.request(`${base}/api/slack/search`, { method: "POST", headers: { "Content-Type": "application/json" } });
      request.on("error", () => {});
      request.end(JSON.stringify(question));
      await began.promise;
      request.destroy();
      await Promise.race([aborted.promise, new Promise((_resolve, reject) => { const timer = setTimeout(() => reject(new Error("abort not forwarded")), 2_000); timer.unref(); })]);
      assert.equal(state.calls.at(-1).signal.aborted, true);
    } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });

  // 4.5b: the routes are the HTTP kit's route(); a refusal is its envelope
  // {ok:false, code, error} with the SlackSearchError's status, code and text
  // and the failed operation's identityKey kept; anything else is the old 500
  // search_unavailable, whose message never carries the thrown error's.
  await check("route errors answer the HTTP kit's envelope, status, code, text and identityKey kept", async () => {
    const { dependencies } = setup();
    const app = express();
    app.use(express.json({ limit: "32kb" }));
    const service = registerSlackSearchRoutes(app, dependencies);
    services.push(service);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const send = async (pathname, body) => {
      const response = await fetch(`${base}${pathname}`, body === undefined ? {}
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, headers: response.headers, body: await response.json() };
    };
    let expected = "";
    try { normalizeSlackSearchInput({ ...question, query: "" }); } catch (error) { expected = error.message; }
    assert.ok(expected, "the model refuses an empty question");
    try {
      const invalid = await send("/api/slack/search", { ...question, query: "" });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.headers.get("cache-control"), "no-store");
      assert.deepEqual(invalid.body, { ok: false, code: "invalid_search", error: expected });
      const missing = await send("/api/slack/search/history/open", { id: "missing-entry" });
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.body, {
        ok: false, code: "history_not_found", error: "This saved search is no longer in history.", identityKey: firstIdentity.identityKey,
      });
      const status = service.status;
      service.status = async () => { throw Object.assign(new Error("SECRET upstream detail"), { status: 401, code: "not_configured" }); };
      try {
        const unknown = await send("/api/slack/search/status");
        assert.equal(unknown.status, 500);
        assert.equal(unknown.headers.get("cache-control"), "no-store");
        assert.deepEqual(unknown.body, { ok: false, code: "search_unavailable", error: "Search is unavailable. Try again." });
      } finally { service.status = status; }
    } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });

  // ---- Messages "/" overlay message search (quickSearch) ----

  await check("quick search sends one keyword-only RTS page within granted coverage; unknown grants stay public-only", async () => {
    const { state, service } = setup();
    state.identity.searchCapabilities = { ...allCapabilities };
    const result = await service.quickSearch({ query: "  Launch \n  notes  " });
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].method, "assistant.search.context");
    assert.deepEqual(state.calls[0].params, { query: "Launch notes", channel_types: "public_channel,private_channel,im,mpim",
      content_types: "messages", include_context_messages: false, include_bots: true, disable_semantic_search: true,
      sort: "score", sort_dir: "desc", limit: 20 });
    assert.equal(state.calls[0].priority, "interactive");
    assert.equal(state.calls[0].token, firstIdentity.token);
    assert.equal(result.ok, true);
    assert.equal(result.cached, false);
    assert.equal(result.query, "Launch notes");
    assert.equal(result.identityKey, firstIdentity.identityKey);
    assert.equal(result.nextCursor, null);
    assert.deepEqual(Object.keys(result.matches[0]).sort(), ["conversationId", "conversationName", "conversationType",
      "id", "permalink", "text", "threadTs", "ts", "userId", "userName"]);
    assert.deepEqual({ ...result.matches[0], id: "", permalink: "" }, { id: "", conversationId: "CONE", conversationType: "channel",
      conversationName: "launch", ts: "1700000000.000001", threadTs: null, userId: "UAUTHOR", userName: "Author",
      text: "SECRET_RESULT_1", permalink: "" });
    assert.doesNotMatch(JSON.stringify(result), /SECRET_CONTEXT|SECRET_AFTER|fixture-token/, "hits carry no context messages or credentials");
    assert.equal(state.answers.length, 0);
    for (const searchCapabilities of [undefined, { known: false, privateChannel: true, im: true, mpim: true },
      { known: true, publicChannel: true, privateChannel: 1, im: "true", mpim: [] }]) {
      const other = setup();
      other.state.identity.searchCapabilities = searchCapabilities;
      const page = await other.service.quickSearch(quickQuery);
      assert.equal(other.state.calls[0].params.channel_types, "public_channel");
      assert.equal(page.coverage, "Public channels");
    }
  });

  await check("quick search writes no history and never evicts, expires or spends a live Ask Slack context", async () => {
    const { state, service, historyPath } = setup({ maxContexts: 1 });
    await service.quickSearch(quickQuery);
    assert.equal(fs.existsSync(historyPath), false, "a quick search alone creates no history file");
    state.reply = async (params) => payload([rawMessage(params.cursor ? 2 : 1)], params.cursor ? "" : "NEXT");
    const asked = await service.search(question);
    const saved = fs.readFileSync(historyPath, "utf8");
    const entries = (await service.history()).entries;
    for (let minute = 0; minute < 3; minute++) {
      state.time += 60_001;
      for (let n = 0; n < 6; n++) assert.equal((await service.quickSearch({ query: `overlay ${minute} ${n}` })).cached, false);
    }
    assert.equal(searchCalls(state).length, 20);
    assert.equal(fs.readFileSync(historyPath, "utf8"), saved, "eighteen quick searches leave the history file byte-identical");
    assert.deepEqual((await service.history()).entries, entries);
    const page = await service.search({ ...question, cursor: asked.nextCursor });
    assert.equal(page.requestId, asked.requestId, "the Ask context and its cursor survive overlay traffic (maxContexts: 1)");
    assert.equal(page.matches[0].text, "SECRET_RESULT_2");
    const answer = await service.ask({ requestId: asked.requestId });
    assert.equal(answer.sourceIdsUsed.length, 2);
    assert.doesNotMatch(fs.readFileSync(historyPath, "utf8"), /overlay \d|launch notes/);
    assert.deepEqual((await service.history()).entries.map((entry) => entry.query), [question.query]);
  });

  await check("quick searches take at most six of the ten per-minute RTS calls; Ask keeps the rest; a Slack 429 cools both", async () => {
    const { state, service } = setup();
    for (let n = 0; n < 6; n++) {
      await service.quickSearch({ query: `budget ${n}` });
      state.time += 1_000;
    }
    await assert.rejects(service.quickSearch({ query: "budget seventh" }), failure("rate_limited", 429, 54_000));
    assert.equal((await service.quickSearch({ query: "BUDGET  0" })).cached, true, "a cached query still answers while the overlay share is spent");
    for (let n = 0; n < 4; n++) await service.search({ ...question, query: `Ask question ${n}` });
    await assert.rejects(service.search(question), failure("rate_limited", 429, 54_000));
    assert.equal(searchCalls(state).length, 10);
    state.time = 160_001; // the first quick start (100_000) leaves the one-minute window
    await service.quickSearch({ query: "budget refreshed" });
    assert.equal(searchCalls(state).length, 11);

    const shared = setup();
    for (let n = 0; n < 8; n++) await shared.service.search({ ...question, query: `Ask question ${n}` });
    await shared.service.quickSearch({ query: "overlay one" });
    await shared.service.quickSearch({ query: "overlay two" });
    await assert.rejects(shared.service.quickSearch({ query: "overlay three" }), failure("rate_limited", 429, 60_000));
    assert.equal(searchCalls(shared.state).length, 10, "the overlay share never exceeds the shared ten/minute window");

    const limited = setup();
    limited.state.reply = async () => { throw Object.assign(new Error("noisy"), { code: "ratelimited", retryAfterMs: 30_000 }); };
    await assert.rejects(limited.service.quickSearch(quickQuery), failure("rate_limited", 429, 30_000));
    limited.state.reply = async () => payload([rawMessage()]);
    await assert.rejects(limited.service.search(question), failure("rate_limited", 429, 30_000));
    await assert.rejects(limited.service.quickSearch({ query: "another overlay" }), failure("rate_limited", 429, 30_000));
    assert.equal(limited.state.calls.length, 1, "the shared cooldown holds every later RTS call locally");
    limited.state.time += 30_001;
    await limited.service.search(question);
    assert.equal((await limited.service.quickSearch(quickQuery)).cached, false, "a rate-limited quick search cached nothing");
    assert.equal(limited.state.calls.length, 3);
  });

  await check("quick results cache for a minute per identity and grants, as copies, bounded, and never outlive invalidate() or stop()", async () => {
    const { state, service } = setup();
    const first = await service.quickSearch({ query: "Launch Notes" });
    const again = await service.quickSearch({ query: "  launch\tNOTES " });
    assert.equal(first.cached, false);
    assert.equal(again.cached, true);
    assert.deepEqual(again.matches, first.matches);
    assert.equal(searchCalls(state).length, 1);
    again.matches[0].text = "MUTATED";
    assert.equal((await service.quickSearch(quickQuery)).matches[0].text, "SECRET_RESULT_1", "callers get copies, never the cached object");
    state.time += 59_999;
    assert.equal((await service.quickSearch(quickQuery)).cached, true);
    state.time += 2;
    assert.equal((await service.quickSearch(quickQuery)).cached, false, "a minute-old result is fetched again");
    assert.equal(searchCalls(state).length, 2);

    state.identity.searchCapabilities = { ...allCapabilities };
    assert.equal((await service.quickSearch(quickQuery)).cached, false, "broader grants never reuse public-only hits");
    assert.equal(searchCalls(state).at(-1).params.channel_types, "public_channel,private_channel,im,mpim");
    state.identity.searchCapabilities = undefined;
    assert.equal((await service.quickSearch(quickQuery)).cached, false, "narrowed grants never reuse broader hits");
    assert.equal(searchCalls(state).at(-1).params.channel_types, "public_channel");
    state.identity = { ...secondIdentity };
    assert.equal((await service.quickSearch(quickQuery)).cached, false, "another Slack identity never sees the first one's hits");
    assert.equal(searchCalls(state).at(-1).token, secondIdentity.token);
    state.identity = { ...firstIdentity };
    assert.equal((await service.quickSearch(quickQuery)).cached, false);
    assert.equal((await service.quickSearch(quickQuery)).cached, true);
    service.invalidate();
    assert.equal((await service.quickSearch(quickQuery)).cached, false, "invalidate() drops cached hits");
    assert.equal((await service.quickSearch(quickQuery)).cached, true);
    const calls = state.calls.length;
    service.stop();
    await assert.rejects(service.quickSearch(quickQuery), failure("request_cancelled", 503));
    assert.equal(state.calls.length, calls, "stop() never serves or refetches cached hits");

    const bounded = setup({ quickCacheTtlMs: 60 * 60_000 });
    for (let n = 0; n <= 32; n++) {
      if (n % 6 === 0) bounded.state.time += 60_001;
      await bounded.service.quickSearch({ query: `bounded ${n}` });
    }
    assert.equal((await bounded.service.quickSearch({ query: "bounded 32" })).cached, true);
    assert.equal((await bounded.service.quickSearch({ query: "bounded 0" })).cached, false, "the result cache keeps at most 32 queries");
  });

  await check("quick page cursors are opaque and bound to identity, grants, query and a ten-minute life", async () => {
    const { state, service } = setup();
    state.reply = async (params) => {
      if (params.cursor) assert.equal(params.cursor, "RAW_SLACK_CURSOR");
      return payload([rawMessage(params.cursor ? 2 : 1)], params.cursor ? "RAW_SLACK_CURSOR_NEXT" : "RAW_SLACK_CURSOR");
    };
    const first = await service.quickSearch(quickQuery);
    assert.match(first.nextCursor, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const page = await service.quickSearch({ query: "LAUNCH  notes", cursor: first.nextCursor });
    assert.equal(searchCalls(state).at(-1).params.cursor, "RAW_SLACK_CURSOR");
    assert.equal(searchCalls(state).at(-1).params.query, "LAUNCH notes");
    assert.equal(page.matches[0].text, "SECRET_RESULT_2");
    assert.ok(page.nextCursor && page.nextCursor !== first.nextCursor);
    const back = await service.quickSearch({ ...quickQuery, cursor: first.nextCursor });
    assert.equal(back.cached, true, "re-reading a page reuses its cached result");
    assert.equal(searchCalls(state).length, 2);
    for (const result of [first, page, back]) assert.doesNotMatch(JSON.stringify(result), /RAW_SLACK_CURSOR/);

    const expired = async (cursor, query = quickQuery.query) => {
      const calls = state.calls.length;
      await assert.rejects(service.quickSearch({ query, cursor }), failure("search_expired", 410));
      assert.equal(state.calls.length, calls, "a refused cursor never reaches Slack");
    };
    await expired(first.nextCursor, "other words");
    for (const cursor of ["RAW_SLACK_CURSOR", "RAW_SLACK_CURSOR_NEXT", "../etc", 42, {}, "a".repeat(81), randomUUID()]) await expired(cursor);

    state.reply = async () => payload([rawMessage(1)], "RAW_ASK_CURSOR");
    const asked = await service.search(question);
    await expired(asked.nextCursor);
    await assert.rejects(service.search({ ...question, cursor: page.nextCursor }), errorCode("search_expired"));

    state.reply = async (params) => payload([rawMessage(params.cursor ? 2 : 1)], "RAW_SLACK_CURSOR");
    const fresh = await service.quickSearch({ query: "ten minute cursor" });
    state.time += 10 * 60_000 - 1;
    assert.equal((await service.quickSearch({ query: "ten minute cursor", cursor: fresh.nextCursor })).matches[0].text, "SECRET_RESULT_2");
    state.time += 2;
    await expired(fresh.nextCursor, "ten minute cursor");

    for (const change of ["identity", "token", "grants", "invalidate"]) {
      state.identity = { ...firstIdentity };
      const live = await service.quickSearch({ query: `cursor ${change}` });
      if (change === "identity") state.identity = { ...secondIdentity };
      if (change === "token") state.identity.token = "refreshed-token";
      if (change === "grants") state.identity.searchCapabilities = { ...allCapabilities };
      if (change === "invalidate") service.invalidate();
      await expired(live.nextCursor, `cursor ${change}`);
    }
  });

  await check("reply hits name their thread root from the permalink; roots and unthreaded hits stay parentless (Ask too)", async () => {
    const root = "1699999999.000001";
    const rows = [
      rawMessage(1, { permalink: threadLink(1, root) }),
      rawMessage(2, { permalink: threadLink(2, "1700000000.000002") }),
      rawMessage(3),
      rawMessage(4, { permalink: threadLink(4, "not-a-ts") }),
      rawMessage(5, { thread_ts: "1699999998.000001", permalink: threadLink(5, root) }),
    ];
    const { state, service } = setup();
    state.reply = async () => payload(rows);
    const result = await service.quickSearch({ query: "zz" });
    assert.deepEqual(result.matches.map((hit) => [hit.ts, hit.threadTs]), [
      ["1700000000.000001", root], ["1700000000.000002", null], ["1700000000.000003", null],
      ["1700000000.000004", null], ["1700000000.000005", "1699999998.000001"],
    ]);
    assert.deepEqual(normalizeSlackSearchMatches(payload(rows), "TONE").map((match) => match.threadTs),
      [root, undefined, undefined, undefined, "1699999998.000001"]);
    const asked = await service.search(question);
    assert.equal(asked.matches[0].threadTs, root, "Ask Slack evidence learns a reply's parent from its permalink");
    assert.equal(Object.hasOwn(asked.matches[1], "threadTs"), false, "a root that names itself is not its own reply");
  });

  await check("quick hits label authors, mentions and conversations from caller-known names, never Slack lookups", async () => {
    const seen = [];
    const { state, service } = setup({ resolveQuickSearchNames: (ids, context) => {
      seen.push({ userIds: [...ids.userIds].sort(), channelIds: [...ids.channelIds].sort(), identityKey: context.identity.identityKey });
      return {
        userNames: new Map([["UAUTHOR", "Resolved Author"], ["UMENTION", "Mentioned Person"]]),
        conversationNames: new Map([["CONE", "resolved-launch"]]),
      };
    } });
    state.identity.searchCapabilities = { ...allCapabilities };
    state.reply = async () => payload([
      rawMessage(1, { content: "Ask <@UMENTION> and <@ULABEL|labelled> about :tada: in <#CTWO|design> &amp; ship" }),
      rawMessage(2, { channel_id: "CTWO", channel_name: "design", author_user_id: "UOTHER", author_name: "Slack Name",
        permalink: "https://fixture.slack.com/archives/CTWO/p1700000000000002" }),
      rawMessage(3, { channel_id: "CTHREE", channel_name: "", author_user_id: "", author_name: "",
        permalink: "https://fixture.slack.com/archives/CTHREE/p1700000000000003" }),
      rawMessage(4, { author_user_id: "B0BOT", author_name: "Fixture bot", content: "From <@W0MENTION>" }),
    ]);
    const result = await service.quickSearch({ query: "zz" });
    assert.deepEqual(seen, [{ userIds: ["UAUTHOR", "ULABEL", "UMENTION", "UOTHER", "W0MENTION"],
      channelIds: ["CONE", "CTHREE", "CTWO"], identityKey: firstIdentity.identityKey }]);
    const [mentioned, other, unnamed, bot] = result.matches;
    assert.equal(mentioned.userName, "Resolved Author", "a known label wins over Slack's author_name");
    assert.equal(mentioned.conversationName, "resolved-launch", "a known conversation name wins over Slack's channel_name");
    assert.equal(mentioned.text, "Ask @Mentioned Person and @labelled about 🎉 in #design & ship");
    assert.equal(other.userName, "Slack Name");
    assert.equal(other.conversationName, "design");
    assert.equal(unnamed.userId, "");
    assert.equal(unnamed.userName, "", "\"Unknown author\" never reaches a row");
    assert.equal(unnamed.conversationName, "", "a bare channel id is not a conversation name");
    assert.equal(bot.userName, "Fixture bot");
    assert.equal(bot.text, "From @member");
    assert.equal(state.calls.length, 1, "naming never reads users or conversations from Slack");

    const loose = setup({ resolveQuickSearchNames: () => ({ userNames: { UAUTHOR: "Plain object" }, conversationNames: null }) });
    const fallback = await loose.service.quickSearch({ query: "zz" });
    assert.equal(fallback.matches[0].userName, "Author", "a malformed resolver result falls back to Slack labels");
    assert.equal(fallback.matches[0].conversationName, "launch");
  });

  await check("a page lists hits containing every typed word first, keeping Slack order among equals", async () => {
    const texts = ["launch only", "Freezing the launch plan", "plan for launch", "Launch FREEZE plan!", "nothing relevant"];
    const { state, service } = setup();
    state.reply = async () => payload(texts.map((content, index) => rawMessage(index + 1, { content })));
    const ranked = await service.quickSearch({ query: "launch freeze plan" });
    assert.deepEqual(ranked.matches.map((hit) => hit.text),
      ["Freezing the launch plan", "Launch FREEZE plan!", "plan for launch", "launch only", "nothing relevant"]);
    state.reply = async () => payload([rawMessage(1, { content: "general chatter from bots" }), rawMessage(2, { content: "the launch" })]);
    const modified = await service.quickSearch({ query: "launch in:#general -bots from:@me" });
    assert.deepEqual(modified.matches.map((hit) => hit.text), ["the launch", "general chatter from bots"],
      "Slack modifiers and exclusions never count as typed words");
    state.reply = async () => payload([rawMessage(1, { content: "nothing" }), rawMessage(2, { content: "ask <@UMENTION>" })]);
    const named = setup({ resolveQuickSearchNames: () => ({ userNames: new Map([["UMENTION", "Priya"]]), conversationNames: new Map() }) });
    named.state.reply = state.reply;
    assert.deepEqual((await named.service.quickSearch({ query: "priya" })).matches.map((hit) => hit.text), ["ask @Priya", "nothing"],
      "ranking reads the decoded text a row shows");
  });

  await check("invalid quick input and a known missing public grant stop before any Slack call", async () => {
    const { state, service } = setup();
    for (const input of [null, [], "launch", {}, { query: "" }, { query: "a" }, { query: "  a \n " }, { query: "x".repeat(501) },
      { query: 42 }, { query: ["launch"] }, { query: "launch\0notes" }]) {
      await assert.rejects(service.quickSearch(input), failure("invalid_search", 400));
    }
    assert.equal(state.calls.length, 0);
    await service.quickSearch({ query: "ab" });
    await service.quickSearch({ query: "x".repeat(500) });
    assert.deepEqual(searchCalls(state).map((call) => call.params.query.length), [2, 500]);
    const denied = setup();
    denied.state.identity.searchCapabilities = { ...allCapabilities, publicChannel: false };
    await assert.rejects(denied.service.quickSearch(quickQuery), failure("slack_search_access", 403));
    assert.equal(denied.state.calls.length, 0);
  });

  await check("a connection change or cancel during the RTS call fails the quick search and caches nothing", async () => {
    for (const change of ["token", "identity", "grants", "invalidate", "abort"]) {
      const { state, service } = setup();
      const began = deferred(), completion = deferred(), controller = new AbortController();
      state.reply = async () => { began.resolve(); return completion.promise; };
      const pending = service.quickSearch(quickQuery, { signal: controller.signal });
      await began.promise;
      if (change === "token") state.identity.token = "replaced-token";
      if (change === "identity") state.identity = { ...secondIdentity };
      if (change === "grants") state.identity.searchCapabilities = { ...allCapabilities };
      if (change === "invalidate") service.invalidate();
      if (change === "abort") controller.abort();
      completion.resolve(payload([rawMessage()], "RAW_SLACK_CURSOR"));
      await assert.rejects(pending, change === "abort" ? failure("request_cancelled", 499) : failure("slack_identity_changed", 409));
      state.identity = { ...firstIdentity };
      state.reply = async () => payload([rawMessage()]);
      assert.equal((await service.quickSearch(quickQuery)).cached, false, `${change}: nothing was cached for the old connection`);
      assert.equal(searchCalls(state).length, 2);
    }
  });

  await check("the quick route answers no-store JSON, safe 400s and a Retry-After on its 429", async () => {
    const { dependencies } = setup({ quickLimitPerMinute: 1 });
    const app = express();
    app.use(express.json({ limit: "32kb" }));
    const service = registerSlackSearchRoutes(app, dependencies);
    services.push(service);
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const post = async (body) => {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/slack/messages/search`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, headers: response.headers, body: await response.json() };
    };
    try {
      const ok = await post(quickQuery);
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get("cache-control"), "no-store");
      assert.equal(ok.body.matches[0].conversationId, "CONE");
      assert.doesNotMatch(JSON.stringify(ok.body), /fixture-token/);
      const invalid = await post({ query: "x" });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.headers.get("cache-control"), "no-store");
      assert.equal(invalid.body.code, "invalid_search");
      assert.equal(invalid.body.ok, false);
      assert.equal(invalid.body.error, "Search with 2 to 500 characters.");
      const limited = await post({ query: "other words" });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("cache-control"), "no-store");
      assert.equal(limited.headers.get("retry-after"), "60");
      assert.equal(limited.body.code, "rate_limited");
      assert.equal(limited.body.retryAfterMs, 60_000);
      assert.equal(limited.body.ok, false);
      assert.equal(typeof limited.body.error, "string");
      assert.equal(limited.body.identityKey, firstIdentity.identityKey);
    } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  });
  console.log(`PASS slack-search: ${checks} checks`);
} finally {
  for (const service of services) service.stop();
  fs.rmSync(temporary, { recursive: true, force: true });
}
