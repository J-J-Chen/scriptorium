// Transient RTS contexts, scoped saved results, and explicit answer operations.
// The injected api.get is a read abstraction; the server sends RTS over POST.
import { randomUUID } from "node:crypto";
import { createSlackSearchHistory } from "./slack-search-history.js";
import { verifySlackResearchCitations } from "./slack-search-evidence.js";
import {
  SlackSearchError, normalizeSlackSearchInput, normalizeSlackSearchMatches,
  slackSearchFingerprint, slackSearchQuery, validateSlackSearchAnswer,
  normalizeSlackSearchCapabilities, slackSearchAccess,
  normalizeSlackQuickSearchInput, slackQuickSearchHits, slackQuickSearchUserIds,
} from "./slack-search-model.js";

const AUTH_ERRORS = new Set(["invalid_auth", "token_revoked", "token_expired", "account_inactive", "not_authed", "org_login_required"]);
const ACCESS_ERRORS = new Set(["missing_scope", "not_allowed_token_type", "access_denied", "enterprise_is_restricted", "not_allowed", "no_permission", "team_access_not_granted", "accesslimited"]);
const ANSWER_ERRORS = {
  codex_unavailable: [503, "Codex is not installed or could not start."],
  codex_auth_required: [503, "Sign in to Codex (ChatGPT or an OpenAI API key) to answer Slack questions."],
  codex_quota: [429, "Your Codex allowance or API quota is unavailable. Try again after it resets, or check your OpenAI billing."],
  codex_model_unavailable: [503, "The Codex model is unavailable for this Codex login."],
  codex_timeout: [504, "Codex took too long to answer. Retry with the current sources."],
  codex_cancelled: [499, "Answer cancelled."],
  codex_busy: [429, "Codex is already answering other questions. Try again shortly."],
  codex_stopped: [503, "The answering service is stopping."],
  codex_output_limit: [502, "Codex exceeded the answer size limit."],
  codex_invalid_answer: [502, "Codex returned an invalid answer. Retry with the current sources."],
  codex_tools_disallowed: [502, "Codex attempted an unsupported action; the answer was cancelled."],
  codex_configuration: [503, "This Codex version cannot run the restricted answer configuration."],
  codex_failed: [502, "Codex could not answer. Your retrieved messages are still available."],
  invalid_answer_input: [400, "The question or retrieved evidence is too large."],
  slack_mcp_unavailable: [503, "Slack's research tools are unavailable. Check that Slack MCP is enabled for this app, then retry."],
};

function safeFailure(error) {
  if (error instanceof SlackSearchError) return error;
  if (["slack_credentials_changed", "slack_identity_changed"].includes(error?.code)) {
    return new SlackSearchError("slack_identity_changed", "The Slack connection changed. Run the question again.", 409);
  }
  if (Object.hasOwn(ANSWER_ERRORS, error?.code)) {
    const [status, message] = ANSWER_ERRORS[error.code];
    return new SlackSearchError(error.code, message, status);
  }
  if (AUTH_ERRORS.has(error?.code)) return new SlackSearchError("slack_auth_required", "Reconnect Slack to search messages.", 401);
  if (ACCESS_ERRORS.has(error?.code)) return new SlackSearchError("slack_search_access", "Slack denied access to this search scope. Check the app's search permissions and your private-data consent in Slack.", 403);
  if (error?.code === "not_configured") return new SlackSearchError("not_configured", "Connect Slack to search messages.", 503);
  if (["ratelimited", "rate_limited"].includes(error?.code) || error?.status === 429) {
    return new SlackSearchError("rate_limited", "Slack search is rate limited. Try again after the countdown.", 429,
      Number.isFinite(error.retryAfterMs) ? Math.max(1, error.retryAfterMs) : 60_000);
  }
  if (error?.name === "AbortError") return new SlackSearchError("request_cancelled", "The request was cancelled.", 499);
  if (error?.code === "invalid_cursor") return new SlackSearchError("search_expired", "This search page expired. Run the question again.", 410);
  return new SlackSearchError("slack_search_unavailable", "Slack search is unavailable. Try again.", 502);
}

function cancelled(signal) {
  if (signal.aborted) throw signal.reason instanceof SlackSearchError
    ? signal.reason : new SlackSearchError("request_cancelled", "The request was cancelled.", 499);
}

function linkSignal(signal, controller) {
  if (!signal) return () => {};
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  return () => signal.removeEventListener("abort", abort);
}

function isIdentity(value) {
  return value && typeof value.token === "string" && !!value.token &&
    /^[A-Z0-9]{1,64}:[A-Z0-9]{1,64}$/.test(value.identityKey || "") &&
    typeof value.teamId === "string" && typeof value.userId === "string" &&
    value.identityKey === `${value.teamId}:${value.userId}`;
}

function sameIdentity(a, b) {
  return a?.identityKey === b?.identityKey && a?.token === b?.token &&
    JSON.stringify(normalizeSlackSearchCapabilities(a?.searchCapabilities)) ===
      JSON.stringify(normalizeSlackSearchCapabilities(b?.searchCapabilities));
}

function captureIdentity(identity) {
  return { ...identity, searchCapabilities: normalizeSlackSearchCapabilities(identity.searchCapabilities) };
}

function assertSearchAccess(access, filters) {
  if (!access.searchable) {
    throw new SlackSearchError("slack_search_access", "Slack search needs the search:read.public user permission. Update the Slack connection.", 403);
  }
  if (filters.channel.startsWith("D") && !access.channelTypes.includes("im")) {
    throw new SlackSearchError("search_scope_unavailable", "DM search needs search:read.im and private-data consent in Slack. Update the Slack connection.", 400);
  }
  if (filters.channel.startsWith("G") && !access.channelTypes.some((type) => ["private_channel", "mpim"].includes(type))) {
    throw new SlackSearchError("search_scope_unavailable", "This connection cannot search private channels or group DMs. Update its Slack search permissions and consent.", 400);
  }
}

function answerSources(context, matches = context.matches) {
  const sources = [];
  for (const source of matches.slice(0, 20)) {
    const candidate = { ...source, text: source.text.slice(0, 5_000) };
    const prompt = { question: context.input.query, priorQuestions: context.input.priorQuestions, evidence: [...sources, candidate] };
    // Includes fields the runner omits, leaving margin below its 96KiB cap.
    if (Buffer.byteLength(JSON.stringify(prompt)) > 90_000) break;
    sources.push(candidate);
  }
  return structuredClone(sources);
}

export function createSlackSearchService({
  api, getIdentity, runner, historyPath, history: suppliedHistory, now = Date.now,
  contextTtlMs = 15 * 60_000, maxContexts = 8, maxSources = 100,
  maxContextChars = 350_000, searchLimitPerMinute = 10, capabilityTtlMs = 60_000,
  quickLimitPerMinute = 6, quickCacheTtlMs = 60_000, quickCursorTtlMs = 10 * 60_000,
  // Synchronous, lookup-free names for "/" overlay hits: ({ userIds,
  // channelIds }, { identity }) => { userNames: Map, conversationNames: Map }.
  resolveQuickSearchNames = () => ({ userNames: new Map(), conversationNames: new Map() }),
  historyOptions = {},
  createResearch = null,
  resolveEvidenceDisplay = async () => ({}),
  answerTimeoutMs = 180_000,
  // The expiry prune's named interval (5.26): the plugin's ctx.timers, whose
  // every lists it as "slack.search-expiry" in /api/diagnostics; without one
  // (a probe's services), an unref'd global setInterval.
  timers = null,
}) {
  const history = suppliedHistory || createSlackSearchHistory({ path: historyPath, now, ...historyOptions });
  const operations = new Set();
  const contexts = new Map();
  const cursors = new Map();
  const budgets = new Map();
  // Overlay results and page cursors are transient: memory only, never history.
  const quickCache = new Map();
  const quickCursors = new Map();
  let currentIdentity = null;
  let capability = null;
  let generation = 0;
  let stopped = false;

  function releaseContext(context, reason = new SlackSearchError("search_expired", "This search expired. Run the question again.", 410)) {
    if (!context) return;
    context.controller.abort(reason);
    contexts.delete(context.id);
    if (context.cursor) cursors.delete(context.cursor);
    context.matches = [];
    context.answer = null;
  }

  function invalidate(keep = null) {
    generation++;
    const reason = new SlackSearchError("slack_identity_changed", "The Slack connection changed. Run the question again.", 409);
    for (const op of operations) if (op !== keep) op.controller.abort(reason);
    for (const context of contexts.values()) releaseContext(context, reason);
    quickCache.clear();
    quickCursors.clear();
    currentIdentity = null;
    capability = null;
  }

  function prune() {
    for (const context of contexts.values()) if (context.expiresAt <= now()) releaseContext(context);
    for (const map of [quickCache, quickCursors]) {
      for (const [key, entry] of map) if (entry.expiresAt <= now()) map.delete(key);
    }
    for (const [key, budget] of budgets) {
      if (budget.cooldownUntil <= now() && budget.starts.every((time) => time <= now() - 60_000)) budgets.delete(key);
    }
  }

  const every = timers?.every ?? ((_name, ms, fn, { unref = true } = {}) => {
    const handle = setInterval(fn, ms);
    if (unref) handle?.unref?.();
    return () => clearInterval(handle);
  });
  // Its cancel: stop() calls it.
  const cancelExpiry = every("search-expiry", Math.min(30_000, Math.max(50, contextTtlMs)), prune);

  function check(op) {
    cancelled(op.controller.signal);
    if (op.generation !== generation || !sameIdentity(currentIdentity, op.identity)) {
      throw new SlackSearchError("slack_identity_changed", "The Slack connection changed. Run the question again.", 409);
    }
  }

  async function fence(op) {
    check(op);
    const identity = await getIdentity({ signal: op.controller.signal });
    check(op);
    if (!isIdentity(identity) || !sameIdentity(identity, op.identity)) {
      invalidate();
      throw new SlackSearchError("slack_identity_changed", "The Slack connection changed. Run the question again.", 409);
    }
  }

  async function withIdentity(signal, action, { optional = false } = {}) {
    const op = { controller: new AbortController(), generation, identity: null, cleanups: [], publish: null };
    op.cleanups.push(linkSignal(signal, op.controller));
    operations.add(op);
    try {
      if (stopped) throw new SlackSearchError("request_cancelled", "The server is stopping.", 503);
      cancelled(op.controller.signal);
      let identity;
      try { identity = await getIdentity({ signal: op.controller.signal }); }
      catch (error) {
        if (!optional || error?.code !== "not_configured") throw error;
      }
      cancelled(op.controller.signal);
      if (!isIdentity(identity)) {
        if (currentIdentity) invalidate(op);
        if (optional) return await action(null);
        throw new SlackSearchError("not_configured", "Connect Slack to search messages.", 503);
      }
      if (currentIdentity && !sameIdentity(currentIdentity, identity)) invalidate(op);
      currentIdentity = captureIdentity(identity);
      op.identity = captureIdentity(identity);
      op.generation = generation;
      prune();
      const result = await action(op);
      // Async cleanup (notably closing a research bridge) must not open a late
      // publish window after an identity change or caller cancellation.
      await fence(op);
      // Saving is synchronous and follows the final asynchronous fence, so an
      // answer canceled during research cleanup cannot become durable history.
      op.publish?.(result);
      return result;
    } catch (error) {
      const failure = safeFailure(op.controller.signal.aborted ? op.controller.signal.reason || error : error);
      if (["slack_auth_required", "slack_search_access", "not_configured"].includes(failure.code)) invalidate(op);
      if (op.identity && failure.code !== "slack_identity_changed") failure.identityKey = op.identity.identityKey;
      throw failure;
    } finally {
      for (const cleanup of op.cleanups) cleanup();
      operations.delete(op);
    }
  }

  function budgetFor(identityKey) {
    let budget = budgets.get(identityKey);
    if (!budget) {
      if (budgets.size >= 64) throw new SlackSearchError("rate_limited", "Search is busy. Try again shortly.", 429, 60_000);
      budget = { starts: [], quickStarts: [], cooldownUntil: 0 };
      budgets.set(identityKey, budget);
    }
    budget.starts = budget.starts.filter((time) => time > now() - 60_000);
    budget.quickStarts = budget.quickStarts.filter((time) => time > now() - 60_000);
    return budget;
  }

  // One per-user window covers every RTS call (Slack allows about 10/minute).
  // Overlay searches may take at most quickLimitPerMinute (6) of it, so "/"
  // typing always leaves Ask Slack 4 a minute: an answer's retrieval search and
  // 3 research searches. Right after heavy "/" use, an answer's further
  // research searches (it may use 6) return rate_limited to Codex.
  function reserveSearch(op, { quick = false } = {}) {
    check(op);
    const budget = budgetFor(op.identity.identityKey);
    const total = Math.min(10, searchLimitPerMinute);
    const readyAt = Math.max(budget.cooldownUntil,
      budget.starts.length >= total ? budget.starts[0] + 60_000 : 0,
      quick && budget.quickStarts.length >= Math.min(total, quickLimitPerMinute) ? budget.quickStarts[0] + 60_000 : 0);
    if (readyAt > now()) throw new SlackSearchError("rate_limited", "Slack search is rate limited. Try again after the countdown.", 429, readyAt - now());
    budget.starts.push(now());
    if (quick) budget.quickStarts.push(now());
  }

  async function callSlack(op, method, params) {
    check(op);
    try {
      const payload = await api.get(method, op.identity.token, params, { signal: op.controller.signal, priority: "interactive" });
      if (!payload?.ok) throw { code: payload?.error, retryAfterMs: payload?.retryAfterMs };
      await fence(op);
      return payload;
    } catch (error) {
      const failure = safeFailure(error);
      if (method === "assistant.search.context" && failure.code === "rate_limited") {
        const budget = budgetFor(op.identity.identityKey);
        budget.cooldownUntil = Math.max(budget.cooldownUntil, now() + failure.retryAfterMs);
      }
      throw failure;
    }
  }

  function contextFor(op, requestId) {
    if (typeof requestId !== "string" || requestId.length > 80) throw new SlackSearchError("search_expired", "This search expired. Run the question again.", 410);
    const context = contexts.get(requestId);
    if (!context || context.expiresAt <= now() || !sameIdentity(context.identity, op.identity)) {
      throw new SlackSearchError("search_expired", "This search expired. Run the question again.", 410);
    }
    op.cleanups.push(linkSignal(context.controller.signal, op.controller));
    check(op);
    return context;
  }

  function createContext(op, input) {
    while (contexts.size >= Math.max(1, maxContexts)) releaseContext(contexts.values().next().value);
    const context = {
      id: randomUUID(), identity: { ...op.identity }, input,
      fingerprint: slackSearchFingerprint(input), controller: new AbortController(),
      expiresAt: now() + contextTtlMs, matches: [], chars: 0, cursor: null,
      pagePending: false, answerPending: false, answer: null, sourceIdsUsed: [],
    };
    contexts.set(context.id, context);
    return context;
  }

  function accessKey(identity) {
    return JSON.stringify(normalizeSlackSearchCapabilities(identity.searchCapabilities));
  }

  function persistResult(op, context) {
    op.publish = (response) => {
      if (!context.historyId || !context.historyRunId) {
        if (context.historyWarning) response.historyWarning = context.historyWarning;
        return;
      }
      const access = slackSearchAccess(op.identity.searchCapabilities);
      let warning = "";
      try {
        const saved = history.saveResult(op.identity.identityKey, context.historyId, context.historyRunId, {
          accessKey: accessKey(op.identity), coverage: access.coverage,
          channelTypes: access.channelTypes, missingScopes: access.missingScopes,
          matches: context.matches, answer: context.answer,
          sourceIdsUsed: context.sourceIdsUsed, research: context.research || null,
        });
        if (!saved && history.get(op.identity.identityKey, context.historyId)?.runId === context.historyRunId) {
          warning = "Results could not be saved to history. They are still available here.";
        }
      } catch {
        warning = "Results could not be saved to history. They are still available here.";
      }
      context.historyWarning = warning;
      if (warning) response.historyWarning = warning;
      else delete response.historyWarning;
    };
  }

  function appendPage(context, matches, payload) {
    const seen = new Set(context.matches.map((match) => match.id));
    const added = [];
    let limitReached = false;
    for (const match of matches) {
      if (seen.has(match.id)) continue;
      const chars = JSON.stringify(match).length;
      if (context.matches.length >= maxSources || context.chars + chars > maxContextChars) { limitReached = true; break; }
      context.chars += chars;
      context.matches.push(match);
      added.push(match);
      seen.add(match.id);
    }
    if (context.cursor) cursors.delete(context.cursor);
    context.cursor = null;
    const rawCursor = payload.response_metadata?.next_cursor;
    if (typeof rawCursor === "string" && rawCursor && rawCursor.length <= 8_192 && !limitReached) {
      context.cursor = randomUUID();
      cursors.set(context.cursor, { requestId: context.id, rawCursor });
    }
    return { matches: structuredClone(added), nextCursor: context.cursor, limitReached };
  }

  async function search(input, { signal } = {}) {
    const normalized = normalizeSlackSearchInput(input);
    return withIdentity(signal, async (op) => {
      const access = slackSearchAccess(op.identity.searchCapabilities);
      let context = null;
      let rawCursor;
      let historyWarning;
      let historyEntry;
      if (input.cursor != null && input.cursor !== "") {
        if (typeof input.cursor !== "string" || input.cursor.length > 80 || !cursors.has(input.cursor)) {
          throw new SlackSearchError("search_expired", "This search page expired. Run the question again.", 410);
        }
        const page = cursors.get(input.cursor);
        context = contextFor(op, page.requestId);
        if (context.fingerprint !== slackSearchFingerprint(normalized)) throw new SlackSearchError("invalid_cursor", "Run the changed question as a new search.", 400);
        if (context.pagePending) throw new SlackSearchError("search_busy", "This page is already loading.", 409);
        rawCursor = page.rawCursor;
        context.pagePending = true;
      } else {
        try { historyEntry = history.record(op.identity.identityKey, normalized); }
        catch { historyWarning = "Question history could not be saved. This search is still available."; }
      }
      try {
        assertSearchAccess(access, normalized.filters);
        reserveSearch(op);
        const payload = await callSlack(op, "assistant.search.context", {
          query: slackSearchQuery(normalized), channel_types: access.channelTypes.join(","), content_types: "messages",
          include_context_messages: true, include_bots: true, sort: "score", sort_dir: "desc", limit: 20,
          ...(rawCursor ? { cursor: rawCursor } : {}),
        });
        const matches = normalizeSlackSearchMatches(payload, op.identity.teamId, access.channelTypes);
        check(op);
        context ||= createContext(op, normalized);
        if (historyEntry) {
          context.historyId = historyEntry.id;
          context.historyRunId = historyEntry.runId;
        }
        if (historyWarning) context.historyWarning = historyWarning;
        const page = appendPage(context, matches, payload);
        persistResult(op, context);
        return {
          ok: true, identityKey: op.identity.identityKey, requestId: context.id,
          ...normalized, ...page, ...access, ...(historyWarning ? { historyWarning } : {}),
        };
      } finally { if (context) context.pagePending = false; }
    });
  }

  function remember(map, key, entry, max) {
    map.delete(key);
    map.set(key, entry);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  // The Messages "/" overlay: one keyword RTS page per call. No history,
  // Ask contexts or Codex; results are cached briefly so retyping or paging
  // back through the same text does not spend the user's search budget.
  async function quickSearch(input, { signal } = {}) {
    const normalized = normalizeSlackQuickSearchInput(input);
    return withIdentity(signal, async (op) => {
      const access = slackSearchAccess(op.identity.searchCapabilities);
      assertSearchAccess(access, { channel: "" });
      const scope = `${op.identity.identityKey}\n${accessKey(op.identity)}`;
      let rawCursor = "";
      if (normalized.cursor) {
        const page = quickCursors.get(normalized.cursor);
        if (!page || page.expiresAt <= now() || page.scope !== scope || page.query !== normalized.query.toLowerCase()) {
          throw new SlackSearchError("search_expired", "These results expired. Search again.", 410);
        }
        rawCursor = page.rawCursor;
      }
      const cacheKey = `${scope}\n${normalized.query.toLowerCase()}\n${rawCursor}`;
      const cached = quickCache.get(cacheKey);
      if (cached && cached.expiresAt > now() && (!cached.value.nextCursor || quickCursors.has(cached.value.nextCursor))) {
        return { ...structuredClone(cached.value), cached: true };
      }
      reserveSearch(op, { quick: true });
      const payload = await callSlack(op, "assistant.search.context", {
        query: normalized.query, channel_types: access.channelTypes.join(","), content_types: "messages",
        include_context_messages: false, include_bots: true, disable_semantic_search: true,
        sort: "score", sort_dir: "desc", limit: 20,
        ...(rawCursor ? { cursor: rawCursor } : {}),
      });
      const matches = normalizeSlackSearchMatches(payload, op.identity.teamId, access.channelTypes);
      const names = resolveQuickSearchNames({
        userIds: slackQuickSearchUserIds(matches),
        channelIds: [...new Set(matches.map((match) => match.channelId))],
      }, { identity: op.identity });
      check(op);
      const rawNext = payload.response_metadata?.next_cursor;
      let nextCursor = null;
      if (typeof rawNext === "string" && rawNext && rawNext.length <= 8_192) {
        nextCursor = randomUUID();
        remember(quickCursors, nextCursor, {
          scope, query: normalized.query.toLowerCase(), rawCursor: rawNext, expiresAt: now() + quickCursorTtlMs,
        }, 64);
      }
      const value = {
        ok: true, identityKey: op.identity.identityKey, query: normalized.query,
        matches: slackQuickSearchHits(matches, {
          query: normalized.query,
          userNames: names?.userNames instanceof Map ? names.userNames : new Map(),
          conversationNames: names?.conversationNames instanceof Map ? names.conversationNames : new Map(),
        }),
        nextCursor, coverage: access.coverage, missingScopes: access.missingScopes,
        channelTypes: access.channelTypes,
      };
      remember(quickCache, cacheKey, { value: structuredClone(value), expiresAt: now() + quickCacheTtlMs }, 32);
      return { ...value, cached: false };
    });
  }

  async function ask(input = {}, { signal } = {}) {
    const requestId = input?.requestId;
    return withIdentity(signal, async (op) => {
      const context = contextFor(op, requestId);
      if (context.answerPending) throw new SlackSearchError("answer_busy", "An answer is already being written.", 409);
      const result = () => ({
        ok: true, identityKey: op.identity.identityKey, answer: structuredClone(context.answer),
        sourceIdsUsed: [...context.sourceIdsUsed], matches: structuredClone(context.matches),
        ...(context.research ? { research: { ...context.research } } : {}),
        ...(context.historyWarning ? { historyWarning: context.historyWarning } : {}),
      });
      if (context.answer) return result();
      context.answerPending = true;
      let research, researchStats;
      const closeResearch = async () => {
        const active = research;
        research = undefined;
        await active?.close();
      };
      const deadline = setTimeout(() => op.controller.abort(new SlackSearchError("codex_timeout", "The Slack investigation took too long. Try a narrower question.", 504)), answerTimeoutMs);
      deadline.unref?.();
      const conversations = new Map();
      const resolveConversation = async (channelId) => {
        await fence(op);
        if (!conversations.has(channelId)) {
          const { channel } = await callSlack(op, "conversations.info", { channel: channelId });
          const type = channel?.is_im ? "im" : channel?.is_mpim ? "mpim" : channel?.is_private ? "private_channel" : channel?.is_channel ? "public_channel" : null;
          if (channel?.id !== channelId || !slackSearchAccess(op.identity.searchCapabilities).channelTypes.includes(type)) {
            throw new SlackSearchError("search_scope_unavailable", "That conversation is outside the permitted search scope.", 403);
          }
          conversations.set(channelId, { type, name: channel.name || "", peerUserId: type === "im" ? channel.user : null });
        }
        return conversations.get(channelId);
      };
      try {
        const sources = answerSources(context);
        if (createResearch) {
          research = await createResearch({
            identity: op.identity, filters: context.input.filters, seedSources: sources,
            signal: op.controller.signal,
            beforeCall: async (name, args) => {
              await fence(op);
              if (name === "slack_search_public_and_private") reserveSearch(op);
              else await resolveConversation(args.channel_id);
            },
            afterCall: async (name, error) => {
              await fence(op);
              if (name === "slack_search_public_and_private" && error && safeFailure(error).code === "rate_limited") {
                const budget = budgetFor(op.identity.identityKey);
                budget.cooldownUntil = Math.max(budget.cooldownUntil, now() + (error.retryAfterMs || 60_000));
              }
            },
          });
          await fence(op);
        }
        let raw = sources.length || research ? await runner.answer({
          question: context.input.query, sources, priorQuestions: context.input.priorQuestions,
          viewerUserId: op.identity.userId, signal: op.controller.signal,
          ...(research ? { research: { ...research, userId: op.identity.userId } } : {}),
        }) : { paragraphs: [], insufficientEvidence: true };
        await fence(op);
        const verification = research ? await verifySlackResearchCitations({
          answer: raw, seeds: sources, candidates: research.getSources(),
          identity: op.identity, call: (method, params) => callSlack(op, method, params),
          resolveConversation,
          resolveDisplay: async (source) => {
            await fence(op);
            const display = await resolveEvidenceDisplay(source, { identity: op.identity, signal: op.controller.signal });
            await fence(op);
            return display;
          },
        }) : { sources, rejected: [], limited: false };
        await fence(op);
        const verified = verification.sources;
        let answerEvidence = verified;
        if (research) researchStats = { ...research.stats() };
        if (verification.rejected.length) {
          researchStats = { ...researchStats, verificationRejected: verification.rejected.length,
            limited: researchStats?.limited === true || verification.limited };
          // An unverified citation invalidates its prose too. End research and
          // write a fresh answer using only authoritative evidence, once, under
          // the original deadline. The rejected draft never enters this prompt.
          await closeResearch();
          await fence(op);
          const byId = new Map(verified.map((source) => [source.id, source]));
          const cited = [...new Set(raw.paragraphs.flatMap((paragraph) => paragraph.sourceIds))]
            .map((id) => byId.get(id)).filter(Boolean);
          const citedIds = new Set(cited.map((source) => source.id));
          answerEvidence = answerSources(context, [...cited, ...verified.filter((source) => !citedIds.has(source.id))]);
          raw = answerEvidence.length ? await runner.answer({
            question: context.input.query, sources: answerEvidence, priorQuestions: context.input.priorQuestions,
            viewerUserId: op.identity.userId, signal: op.controller.signal,
          }) : { paragraphs: [{ text: "I could not verify enough Slack messages to answer this question.", sourceIds: [] }], insufficientEvidence: true };
          await fence(op);
        }
        const answer = validateSlackSearchAnswer(raw, answerEvidence);
        // Publish answer and newly verified citations atomically. Do not alter
        // the user's original search cursor or persist rewritten searches.
        const merged = new Map(context.matches.map((source) => [source.id, source]));
        for (const source of verified) merged.set(source.id, source);
        const matches = [...merged.values()];
        if (matches.length > maxSources || JSON.stringify(matches).length > maxContextChars) {
          throw new SlackSearchError("research_limit", "This answer exceeded its source limit. Narrow the question and retry.", 502);
        }
        await closeResearch();
        await fence(op);
        context.matches = matches;
        context.chars = matches.reduce((sum, source) => sum + JSON.stringify(source).length, 0);
        context.answer = answer;
        context.sourceIdsUsed = answerEvidence.map((source) => source.id);
        if (researchStats) context.research = researchStats;
        persistResult(op, context);
        return result();
      } finally {
        try { await closeResearch(); }
        finally { clearTimeout(deadline); context.answerPending = false; }
      }
    });
  }

  async function status({ signal } = {}) {
    return withIdentity(signal, async (op) => {
      const codex = await runner.status({ signal: op?.controller.signal || signal });
      if (!op) return {
        ok: true, configured: false, identityKey: null, teamName: "", ...slackSearchAccess(null),
        searchable: false, channelTypes: [], coverage: "Not connected", semanticEnabled: false, codex,
      };
      const access = slackSearchAccess(op.identity.searchCapabilities);
      if (access.searchable && (!capability || capability.expiresAt <= now())) {
        const result = await callSlack(op, "assistant.search.info", {});
        capability = { semanticEnabled: result.is_ai_search_enabled === true, expiresAt: now() + capabilityTtlMs };
      }
      await fence(op);
      return { ok: true, configured: true, identityKey: op.identity.identityKey, teamName: op.identity.teamName || op.identity.teamId,
        ...access, semanticEnabled: access.searchable && capability?.semanticEnabled === true, codex };
    }, { optional: true });
  }

  async function release(input = {}, { signal } = {}) {
    const requestId = input?.requestId;
    return withIdentity(signal, async (op) => {
      const context = contexts.get(requestId);
      if (context && sameIdentity(context.identity, op.identity)) releaseContext(context);
      return { ok: true, identityKey: op.identity.identityKey };
    });
  }

  function visibleHistory(op, entries) {
    return entries.map((entry) => {
      if (!entry.hasResult) return entry;
      const saved = history.get(op.identity.identityKey, entry.id);
      if (saved?.result?.accessKey === accessKey(op.identity)) return entry;
      const hidden = { ...entry, hasResult: false, resultUnavailable: true };
      delete hidden.resultSavedAt;
      delete hidden.resultKind;
      delete hidden.messageCount;
      return hidden;
    });
  }

  function historyAction(action, input, { signal } = {}) {
    return withIdentity(signal, async (op) => {
      const entries = action === "remove" ? history.remove(op.identity.identityKey, input?.id)
        : action === "clear" ? history.clear(op.identity.identityKey) : history.list(op.identity.identityKey);
      return { ok: true, identityKey: op.identity.identityKey, entries: visibleHistory(op, entries) };
    });
  }

  function openHistory(input, { signal } = {}) {
    return withIdentity(signal, async (op) => {
      const saved = history.get(op.identity.identityKey, input?.id);
      if (!saved) throw new SlackSearchError("history_not_found", "This saved search is no longer in history.", 404);
      const entry = visibleHistory(op, history.list(op.identity.identityKey).filter((item) => item.id === saved.id))[0];
      const response = { ok: true, identityKey: op.identity.identityKey, entry, result: null, nextCursor: null };
      if (!saved.result) return response;
      if (saved.result.accessKey !== accessKey(op.identity)) return { ...response, resultUnavailable: true };
      const context = createContext(op, normalizeSlackSearchInput(saved));
      context.historyId = saved.id;
      context.historyRunId = saved.resultRunId;
      context.matches = structuredClone(saved.result.matches);
      context.chars = context.matches.reduce((sum, source) => sum + JSON.stringify(source).length, 0);
      context.answer = structuredClone(saved.result.answer);
      context.sourceIdsUsed = [...saved.result.sourceIdsUsed];
      context.research = saved.result.research ? { ...saved.result.research } : null;
      const result = structuredClone(saved.result);
      delete result.accessKey;
      return { ...response, result, requestId: context.id };
    });
  }

  function stop() {
    stopped = true;
    cancelExpiry();
    invalidate();
    budgets.clear();
  }

  return {
    search, quickSearch, ask, status, release, invalidate, stop, openHistory,
    history: (options) => historyAction("list", null, options),
    removeHistory: (input, options) => historyAction("remove", input, options),
    clearHistory: (options) => historyAction("clear", null, options),
    // Disconnect (2.7): abort every operation, then drop all saved history.
    // False when its file stays.
    purgeHistory: () => {
      invalidate();
      return history.clearAll();
    },
  };
}
