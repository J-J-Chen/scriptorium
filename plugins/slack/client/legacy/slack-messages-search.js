// slack-messages-search.js — the search overlay: destination indexing, the fuzzy
// scorer, full-text message search, the results renderer, and the overlay
// open/close/select/keydown flow. initSlackMessagesSearch wires the overlay
// listeners; resetSlackMessagesSearch hides the overlay and drops any message
// search (from clearSlackIdentityRuntime).

import { normalizedKey, requestTimestamp } from "/js/core/util.js";
import { button, searchInputEl, searchOverlayEl, searchResultsEl } from "./slack-messages-dom.js";
import { canonicalSlackRef, slackRefKey } from "./slack-messages-model.js";
import { collectionRefs, destinationMeta } from "./slack-messages-nav.js";
import { conversationForId, slackAuthorDisplay } from "./slack-messages-refs.js";
import { api, isRetryableSlackReadError, publicErrorMessage } from "./slack-messages-runtime.js";
import { TARGET_MAX_PAGES, slackMessagesState, slackTimestampIso, validPersistedRef } from "./slack-messages-state.js";
import {
  focusNavigation,
  focusWindow,
  openDestinationAsMaster,
  openDestinationAsPeer,
} from "./slack-messages-window.js";
import { scheduleAllVisibleSlackReads } from "./slack-read-sync.js";
import { loadConversations, slackMetadataLoading } from "./slack-messages-metadata.js";

// Message search spends Slack's per-user search budget (about 10 calls a
// minute, shared with Ask Slack), and Slack matches whole words only, so it
// runs once typing pauses, never per keystroke. Enter runs it at once.
const MESSAGE_SEARCH_MIN_CHARS = 3;
const MESSAGE_SEARCH_DEBOUNCE_MS = 700;
// Once message hits are listed, destinations keep only their best rows;
// typing more narrows them.
const DESTINATIONS_BESIDE_MESSAGES = 6;

let searchConversationsLoad = null;
let searchPagesRemaining = 20;
let searchSeenCursors = new Set();
let searchSelectedKey = null;
// The selection last scrolled into view: data-only re-renders (conversation
// pages, a retry) must not yank a list the reader scrolled by hand.
let searchRevealedKey = null;
let messageSearchTimer = null;
let messageStatusTick = null;
let messageSearchController = null;
// A server without the route (a reload ahead of its restart) answers 404, and
// a connection without search permission answers 403: stop asking for the
// rest of this open.
let messageSearchUnsupported = false;
let messageSearchDenied = null;
const messageSearchCache = new Map();

function idleMessageSearch() {
  return {
    query: "",
    status: "idle",
    matches: [],
    nextCursor: null,
    error: null,
    loadingMore: false,
    // A failed "More messages": Retry asks for that page again.
    moreFailed: false,
    retryAt: 0,
    // Set only when the connection searches fewer conversation types than a
    // full grant ("Public channels"), so no hits never reads as no messages.
    coverage: "",
  };
}

function messageSearch() {
  slackMessagesState.searchMessages ||= idleMessageSearch();
  return slackMessagesState.searchMessages;
}

// Search is a destination index, so load remaining list pages once per open,
// independently of keystrokes. Stop on close, identity change, error or a
// repeated cursor; large workspaces can explicitly continue after this bound.
function loadSearchConversations() {
  if (searchConversationsLoad) return searchConversationsLoad;
  const identity = slackMessagesState.identityKey;
  const load = (async () => {
    while (searchPagesRemaining > 0) {
      if (slackMetadataLoading("conversations")) await loadConversations();
      const cursor = slackMessagesState.nextConversationCursor;
      if (searchOverlayEl.hidden || identity !== slackMessagesState.identityKey ||
          !cursor || searchSeenCursors.has(cursor)) break;
      searchSeenCursors.add(cursor);
      searchPagesRemaining -= 1;
      if (!(await loadConversations())) {
        searchSeenCursors.delete(cursor);
        break;
      }
    }
  })().finally(() => {
    if (searchConversationsLoad === load) {
      searchConversationsLoad = null;
      if (!searchOverlayEl.hidden && identity === slackMessagesState.identityKey) runSearch();
    }
  });
  searchConversationsLoad = load;
  runSearch();
  return load;
}

function searchableDestinations() {
  const refs = [
    ...slackMessagesState.pinnedRefs,
    ...slackMessagesState.wakes.map((wake) => wake.ref),
    // Search spans muted destinations too. It is a jump index, not a rendered
    // list: hiding a channel from the list is the point of muting, but making it
    // unfindable by name — when the user is typing its name precisely BECAUSE it
    // is not in the list — is not.
    ...collectionRefs("all", { includeMuted: true }),
    ...Object.values(slackMessagesState.viewsById).map((view) => view.ref),
  ];
  const byKey = new Map();
  for (const ref of refs) byKey.set(slackRefKey(ref), canonicalSlackRef(ref));
  return [...byKey.values()];
}

function fuzzyTokenScore(value, token) {
  const exactIndex = value.indexOf(token);
  if (exactIndex >= 0) return 100 - Math.min(50, exactIndex);
  let cursor = 0;
  let previous = -2;
  let score = 0;
  for (const character of token) {
    const found = value.indexOf(character, cursor);
    if (found < 0) return null;
    score += found === previous + 1 ? 5 : 1;
    score -= Math.min(4, found - cursor) * 0.25;
    previous = found;
    cursor = found + 1;
  }
  return score;
}

function runSearch() {
  const tokens = searchInputEl.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  slackMessagesState.searchResults = searchableDestinations()
    .map((ref) => {
      const meta = destinationMeta(ref);
      const haystack = [meta.title, meta.context, meta.author, ref.conversationId, ref.threadTs]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const tokenScores = tokens.map((token) => fuzzyTokenScore(haystack, token));
      const matches = tokenScores.every((score) => score !== null);
      const title = meta.title.toLowerCase();
      const titleScore = tokens.reduce((score, token) => {
        const tokenScore = fuzzyTokenScore(title, token);
        return score + (tokenScore === null ? 0 : tokenScore + 25);
      }, 0);
      return {
        ref,
        meta,
        matches,
        score: titleScore + tokenScores.reduce((sum, score) => sum + (score || 0), 0),
      };
    })
    .filter((item) => item.matches)
    .sort((left, right) => {
      const byScore = right.score - left.score;
      if (byScore) return byScore;
      // A thread reuses its channel's title, so the two score identically —
      // and All is now time-ordered, so either can come first. Searching a
      // channel name should land on the channel, not on whichever of its
      // threads happened to move most recently.
      const depth = (item) => (item.ref.ts ? 2 : item.ref.threadTs ? 1 : 0);
      return depth(left) - depth(right);
    });
  renderSearchResults();
}

function messageQuery() {
  return searchInputEl.value.replace(/\s+/g, " ").trim();
}

function messageSectionShown() {
  return messageSearch().status !== "idle";
}

// The overlay's one selectable list: destinations first (so their indexes
// match state.searchResults), then message hits, then "More messages".
function searchRows() {
  const destinations = slackMessagesState.searchResults;
  const search = messageSearch();
  // Arriving hits never pull the selection off a destination the reader
  // already moved to.
  const selected = destinations.findIndex((result) => `d:${slackRefKey(result.ref)}` === searchSelectedKey);
  const shown = messageSectionShown() && search.matches.length
    ? destinations.slice(0, Math.max(DESTINATIONS_BESIDE_MESSAGES, selected + 1))
    : destinations;
  const rows = shown.map((result) => ({
    kind: "destination",
    key: `d:${slackRefKey(result.ref)}`,
    result,
  }));
  if (messageSectionShown()) {
    for (const hit of search.matches) rows.push({ kind: "message", key: `m:${hit.id}`, hit });
    if (search.nextCursor) rows.push({ kind: "more", key: "more" });
  }
  return { rows, hiddenDestinations: destinations.length - shown.length };
}

function abortMessageSearch() {
  window.clearTimeout(messageSearchTimer);
  messageSearchTimer = null;
  const controller = messageSearchController;
  messageSearchController = null;
  controller?.abort();
}

function scheduleMessageSearch({ immediate = false } = {}) {
  const query = messageQuery();
  const current = messageSearch();
  const minimum = immediate ? 2 : MESSAGE_SEARCH_MIN_CHARS;
  if (messageSearchUnsupported || query.length < minimum) {
    abortMessageSearch();
    slackMessagesState.searchMessages = idleMessageSearch();
    return;
  }
  const sameQuery = current.query.toLowerCase() === query.toLowerCase();
  // A trailing space or a case change is the same Slack search.
  if (sameQuery && !immediate && current.status !== "error") return;
  if (sameQuery && immediate && ["loading", "ready"].includes(current.status)) return;
  abortMessageSearch();
  if (messageSearchDenied) {
    slackMessagesState.searchMessages = {
      ...idleMessageSearch(),
      query,
      status: "unavailable",
      error: messageSearchDenied,
    };
    return;
  }
  const cached = messageSearchCache.get(query.toLowerCase());
  if (cached) {
    slackMessagesState.searchMessages = {
      ...idleMessageSearch(),
      query,
      status: "ready",
      matches: cached.matches,
      nextCursor: cached.nextCursor,
      coverage: cached.coverage,
    };
    return;
  }
  // Hits for other text never stay listed: Enter must not open a stale one.
  slackMessagesState.searchMessages = {
    ...idleMessageSearch(),
    query,
    status: "pending",
    matches: sameQuery ? current.matches : [],
    retryAt: current.retryAt,
  };
  const waitMs = Math.max(
    immediate ? 0 : MESSAGE_SEARCH_DEBOUNCE_MS,
    current.retryAt - Date.now(),
  );
  messageSearchTimer = window.setTimeout(() => {
    messageSearchTimer = null;
    void runMessageSearch();
  }, waitMs);
}

function validHit(hit) {
  if (!hit || typeof hit !== "object" || typeof hit.id !== "string" || !hit.id) return null;
  const ref = validPersistedRef({
    conversationId: hit.conversationId,
    // A thread root is its own message (refs never carry threadTs === ts).
    threadTs: hit.threadTs && hit.threadTs !== hit.ts ? hit.threadTs : null,
    ts: hit.ts,
  });
  if (!ref?.ts) return null;
  const text = (value) => (typeof value === "string" ? value : "");
  return {
    id: hit.id,
    ref,
    conversationName: text(hit.conversationName),
    conversationType: text(hit.conversationType),
    userId: text(hit.userId),
    userName: text(hit.userName),
    text: text(hit.text),
    permalink: /^https:\/\//.test(hit.permalink || "") ? hit.permalink : null,
  };
}

function partialCoverage(response) {
  if (typeof response?.coverage !== "string" || !response.coverage) return "";
  const missing = Array.isArray(response.missingScopes) && response.missingScopes.length > 0;
  const narrowed = Array.isArray(response.channelTypes) && response.channelTypes.length < 4;
  return missing || narrowed ? response.coverage : "";
}

async function runMessageSearch({ more = false } = {}) {
  const current = messageSearch();
  const query = current.query;
  const cursor = more ? current.nextCursor : null;
  if (searchOverlayEl.hidden || !query || (more && (!cursor || current.loadingMore))) return;
  abortMessageSearch();
  const controller = new AbortController();
  messageSearchController = controller;
  const identityKey = slackMessagesState.identityKey;
  const identityGeneration = slackMessagesState.identityGeneration;
  slackMessagesState.searchMessages = more
    ? { ...current, status: "ready", loadingMore: true, error: null }
    : { ...current, status: "loading", error: null };
  renderSearchResults();
  const live = () =>
    messageSearchController === controller &&
    !searchOverlayEl.hidden &&
    slackMessagesState.identityGeneration === identityGeneration &&
    messageSearch().query === query;
  try {
    const response = await api.searchMessages({ query, cursor }, { signal: controller.signal });
    if (!live()) return;
    if (identityKey && response?.identityKey && response.identityKey !== identityKey) {
      slackMessagesState.searchMessages = idleMessageSearch();
      return;
    }
    const seen = new Set(more ? current.matches.map((hit) => hit.id) : []);
    const page = (Array.isArray(response?.matches) ? response.matches : [])
      .map(validHit)
      .filter((hit) => hit && !seen.has(hit.id) && seen.add(hit.id));
    const matches = more ? [...current.matches, ...page] : page;
    const nextCursor = typeof response?.nextCursor === "string" && response.nextCursor
      ? response.nextCursor
      : null;
    const coverage = partialCoverage(response);
    slackMessagesState.searchMessages = {
      ...idleMessageSearch(),
      query,
      status: "ready",
      matches,
      nextCursor,
      coverage,
    };
    messageSearchCache.set(query.toLowerCase(), { matches, nextCursor, coverage });
  } catch (error) {
    if (!live() || error?.code === "aborted") return;
    const failed = { ...messageSearch(), loadingMore: false };
    if (error?.status === 404) {
      messageSearchUnsupported = true;
      slackMessagesState.searchMessages = idleMessageSearch();
    } else if (isRetryableSlackReadError(error)) {
      // Wait out the budget, then search the text still typed, once.
      const retryAt = Date.now() + Math.max(1_000, Number(error.retryAfterMs) || 10_000);
      slackMessagesState.searchMessages = { ...failed, status: "rate_limited", retryAt };
      messageSearchTimer = window.setTimeout(() => {
        messageSearchTimer = null;
        if (searchOverlayEl.hidden || messageSearch().query !== query) return;
        if (more) void runMessageSearch({ more: true });
        else void runMessageSearch();
      }, retryAt - Date.now());
    } else if (more && error?.code === "search_expired") {
      // The server forgot this cursor (its 10-minute life, a restart, an
      // identity reset). Forget it here too, and let Retry run page one again.
      messageSearchCache.delete(query.toLowerCase());
      slackMessagesState.searchMessages = {
        ...failed,
        nextCursor: null,
        status: "error",
        error: "These results expired. Search again.",
      };
    } else if (error?.code === "slack_identity_changed") {
      // The server dropped this search (a restart or a token swap) and every
      // cursor it issued; the text is fine. Retry runs page one again. A real
      // identity change also bumps identityGeneration, and live() already
      // discarded that case.
      messageSearchCache.clear();
      slackMessagesState.searchMessages = {
        ...failed,
        nextCursor: null,
        status: "error",
        error: "Search was interrupted.",
      };
    } else if (error?.status === 403 || error?.code === "slack_search_access") {
      messageSearchDenied = "Message search needs Slack's search permission for this connection.";
      slackMessagesState.searchMessages = {
        ...failed,
        status: "unavailable",
        error: messageSearchDenied,
      };
    } else {
      slackMessagesState.searchMessages = {
        ...failed,
        status: "error",
        moreFailed: more,
        error: publicErrorMessage(error, "Message search failed."),
      };
    }
  } finally {
    if (messageSearchController === controller) {
      messageSearchController = null;
      if (!searchOverlayEl.hidden) renderSearchResults();
    }
  }
}

// Rows never take DOM focus: the input keeps it for the whole open, and
// selection is visual only (a re-render must not drop focus onto <body>).
function keepInputFocus(element) {
  element.tabIndex = -1;
  element.addEventListener("mousedown", (event) => event.preventDefault());
}

function sectionHeader(label, status = "", { retry = false } = {}) {
  const header = document.createElement("div");
  header.className = "slack-messages-search-section";
  header.setAttribute("role", "presentation");
  const title = document.createElement("span");
  title.textContent = label;
  header.append(title);
  if (status) {
    const note = document.createElement("span");
    note.className = "slack-messages-search-status";
    note.textContent = status;
    header.append(note);
  }
  if (retry) {
    const again = button("Retry", "slack-messages-search-retry", "Retry message search");
    keepInputFocus(again);
    again.addEventListener("click", () => {
      const search = messageSearch();
      if (search.moreFailed && search.nextCursor) {
        void runMessageSearch({ more: true });
        return;
      }
      scheduleMessageSearch({ immediate: true });
      renderSearchResults();
    });
    header.append(again);
  }
  return header;
}

// A search waiting out Slack's budget, whether it is the one that was
// limited or new text typed during the wait.
function rateLimitWaitMs(search) {
  return ["pending", "rate_limited"].includes(search.status) ? search.retryAt - Date.now() : 0;
}

function messageStatusText(search) {
  const waitMs = rateLimitWaitMs(search);
  if (waitMs > 0) {
    return `Slack search is rate-limited — searching again in ${Math.ceil(waitMs / 1000)}s`;
  }
  if (["pending", "loading", "rate_limited"].includes(search.status)) return "Searching…";
  if (search.status === "unavailable" || search.status === "error") return search.error || "";
  // "Public channels, DMs" reads "public channels, DMs" mid-sentence.
  const coverage = search.coverage;
  const scope = coverage ? ` · ${coverage[0].toLowerCase()}${coverage.slice(1)} only` : "";
  if (!search.matches.length) return `No messages match${scope}`;
  return `${search.matches.length}${search.nextCursor ? "+" : ""} found${scope}`;
}

// Tick the countdown in place (rows are not rebuilt) while a wait is ahead.
function syncMessageStatusTick() {
  window.clearTimeout(messageStatusTick);
  messageStatusTick = null;
  if (searchOverlayEl.hidden || rateLimitWaitMs(messageSearch()) <= 0) return;
  messageStatusTick = window.setTimeout(() => {
    messageStatusTick = null;
    const status = searchResultsEl.querySelector(".slack-messages-search-status");
    if (status) status.textContent = messageStatusText(messageSearch());
    syncMessageStatusTick();
  }, 1_000);
}

// Rough word stems (as the server ranks), so "freeze" marks "freezing".
function queryStems(query) {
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

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A two-line excerpt that starts near the first matching word, with every word
// beginning with a typed stem marked. Built from text nodes only.
function messageExcerpt(text, stems) {
  const excerpt = document.createElement("span");
  excerpt.className = "search-result-excerpt slack-messages-search-excerpt";
  const lower = text.toLowerCase();
  const first = Math.min(...stems.map((stem) => lower.indexOf(stem)).filter((index) => index >= 0));
  const start = Number.isFinite(first) && first > 60 ? text.lastIndexOf(" ", first - 40) + 1 : 0;
  const visible = `${start > 0 ? "…" : ""}${text.slice(start, start + 320)}`;
  const pattern = stems.length
    ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${stems.map(escapeRegExp).join("|")})[\\p{L}\\p{N}]*`, "giu")
    : null;
  let cursor = 0;
  for (const match of pattern ? visible.matchAll(pattern) : []) {
    if (match.index > cursor) excerpt.append(visible.slice(cursor, match.index));
    const mark = document.createElement("mark");
    mark.textContent = match[0];
    excerpt.append(mark);
    cursor = match.index + match[0].length;
  }
  if (cursor < visible.length) excerpt.append(visible.slice(cursor));
  return excerpt;
}

// Search reaches old messages, so a date outside this year carries its year.
function messageTime(ts) {
  const iso = slackTimestampIso(ts);
  const time = requestTimestamp(iso);
  const date = iso ? new Date(iso) : null;
  if (!date || date.getFullYear() === new Date().getFullYear()) return time;
  return {
    short: date.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }),
    full: time.full,
  };
}

function messageConversationTitle(hit) {
  const listed = conversationForId(hit.ref.conversationId)?.title;
  if (listed) return listed;
  if (hit.conversationName) return hit.conversationName;
  return hit.conversationType === "im" ? "Direct message" : hit.ref.conversationId;
}

function messageRow(hit, stems) {
  const where = messageConversationTitle(hit);
  const author = slackAuthorDisplay({ id: hit.userId, name: hit.userName }).name || "Unknown user";
  const row = button(
    "",
    "search-result slack-messages-search-result slack-messages-search-message",
    `Open message from ${author} in ${where}`,
  );
  const title = document.createElement("span");
  title.className = "search-result-title";
  title.textContent = `${hit.ref.threadTs ? "↳" : "#"} ${where}`;
  const path = document.createElement("span");
  path.className = "search-result-path";
  const when = messageTime(hit.ref.ts);
  path.textContent = when.short ? `${author} · ${when.short}` : author;
  if (when.full) path.title = when.full;
  row.append(title, path, messageExcerpt(hit.text, stems));
  return row;
}

function destinationRow(result) {
  const row = button("", "search-result slack-messages-search-result", `Open ${result.meta.title}`);
  const title = document.createElement("span");
  title.className = "search-result-title";
  title.textContent = `${result.ref.threadTs ? "↳" : "#"} ${result.meta.title}`;
  const path = document.createElement("span");
  path.className = "search-result-path";
  path.textContent = result.meta.context || result.ref.conversationId;
  row.append(title, path);
  return row;
}

function syncSelection(rows) {
  const keyed = searchSelectedKey ? rows.findIndex((row) => row.key === searchSelectedKey) : -1;
  slackMessagesState.searchSelectedIndex = keyed >= 0
    ? keyed
    : rows.length
      ? Math.min(Math.max(0, slackMessagesState.searchSelectedIndex), rows.length - 1)
      : 0;
  searchSelectedKey = rows[slackMessagesState.searchSelectedIndex]?.key || null;
}

function renderSearchResults() {
  const { rows, hiddenDestinations } = searchRows();
  syncSelection(rows);
  const search = messageSearch();
  const sectioned = messageSectionShown();
  const stems = sectioned ? queryStems(search.query) : [];
  const fragment = document.createDocumentFragment();
  const appendRow = (row, index) => {
    const element = row.kind === "message"
      ? messageRow(row.hit, stems)
      : row.kind === "more"
        ? button(
          search.loadingMore ? "Loading more messages…" : "More messages",
          "search-result slack-messages-search-result slack-messages-search-more-messages",
        )
        : destinationRow(row.result);
    element.setAttribute("role", "option");
    element.setAttribute("aria-selected", String(index === slackMessagesState.searchSelectedIndex));
    element.classList.toggle("selected", index === slackMessagesState.searchSelectedIndex);
    keepInputFocus(element);
    element.addEventListener("click", () => {
      slackMessagesState.searchSelectedIndex = index;
      searchSelectedKey = row.key;
      openSearchResult();
    });
    fragment.append(element);
  };
  const destinationRows = rows.filter((row) => row.kind === "destination");
  if (sectioned && destinationRows.length) fragment.append(sectionHeader("Channels & threads"));
  destinationRows.forEach((row) => appendRow(row, rows.indexOf(row)));
  if (hiddenDestinations > 0) {
    const note = document.createElement("div");
    note.className = "slack-messages-search-hidden";
    note.textContent = `${hiddenDestinations} more — keep typing to narrow`;
    fragment.append(note);
  }
  if (!slackMessagesState.searchResults.length && !sectioned) {
    const empty = document.createElement("div");
    empty.className = "search-empty";
    empty.textContent = searchConversationsLoad ? "Searching more conversations…" : "No matching destinations";
    fragment.append(empty);
  }
  if (slackMessagesState.nextConversationCursor) {
    const more = button(
      searchConversationsLoad ? "Searching more conversations…" : "Search more conversations",
      "slack-messages-search-more",
    );
    more.disabled = Boolean(searchConversationsLoad);
    keepInputFocus(more);
    more.addEventListener("click", () => {
      searchPagesRemaining = 20;
      void loadSearchConversations();
    });
    fragment.append(more);
  }
  if (sectioned) {
    fragment.append(sectionHeader("Messages", messageStatusText(search), {
      retry: search.status === "error",
    }));
    rows.forEach((row, index) => {
      if (row.kind !== "destination") appendRow(row, index);
    });
  }
  searchResultsEl.replaceChildren(fragment);
  if (searchSelectedKey !== searchRevealedKey) {
    searchRevealedKey = searchSelectedKey;
    searchResultsEl.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
  }
  syncMessageStatusTick();
}

export function showSearch() {
  if (slackMessagesState.mode === "insert") return;
  slackMessagesState.searchReturnGroup = slackMessagesState.focusGroup;
  slackMessagesState.searchSelectedIndex = 0;
  searchSelectedKey = null;
  searchRevealedKey = null;
  searchPagesRemaining = 20;
  searchSeenCursors = new Set();
  clearMessageSearch();
  searchInputEl.value = "";
  searchOverlayEl.hidden = false;
  runSearch();
  void loadSearchConversations();
  searchInputEl.focus();
}

function clearMessageSearch() {
  abortMessageSearch();
  window.clearTimeout(messageStatusTick);
  messageStatusTick = null;
  messageSearchUnsupported = false;
  messageSearchDenied = null;
  messageSearchCache.clear();
  slackMessagesState.searchMessages = idleMessageSearch();
}

export function closeSearch({ restoreFocus = true } = {}) {
  if (searchOverlayEl.hidden) return;
  searchOverlayEl.hidden = true;
  slackMessagesState.searchResults = [];
  clearMessageSearch();
  if (!restoreFocus) return;
  if (slackMessagesState.searchReturnGroup === "windows" && slackMessagesState.windows.lastFocusedId) {
    focusWindow(slackMessagesState.windows.lastFocusedId);
  } else {
    focusNavigation();
  }
  scheduleAllVisibleSlackReads({ forceProjection: true });
}

function openSearchResult({ peer = false } = {}) {
  const row = searchRows().rows[slackMessagesState.searchSelectedIndex];
  if (!row) {
    // Nothing listed yet: search messages now instead of waiting for the pause.
    scheduleMessageSearch({ immediate: true });
    renderSearchResults();
    return;
  }
  if (row.kind === "more") {
    void runMessageSearch({ more: true });
    return;
  }
  // Capture the ref before closeSearch clears the results it came from.
  const ref = row.kind === "message" ? row.hit.ref : row.result.ref;
  const target = row.kind === "message"
    ? { targetPageLimit: TARGET_MAX_PAGES, targetPermalink: row.hit.permalink }
    : {};
  closeSearch({ restoreFocus: false });
  if (peer) openDestinationAsPeer(ref, target);
  else openDestinationAsMaster(ref, { claimFocus: true, ...target });
}

function moveSearchSelection(delta) {
  const { rows } = searchRows();
  slackMessagesState.searchSelectedIndex = rows.length
    ? Math.min(rows.length - 1, Math.max(0, slackMessagesState.searchSelectedIndex + delta))
    : 0;
  searchSelectedKey = rows[slackMessagesState.searchSelectedIndex]?.key || null;
  // An explicit move always brings the selection back, even after a scroll.
  searchRevealedKey = null;
  renderSearchResults();
}

function handleSearchKeydown(event) {
  const key = normalizedKey(event);
  if (key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
    return;
  }
  if (key === "ArrowDown" || key === "ArrowUp" || key === "Tab") {
    event.preventDefault();
    event.stopPropagation();
    moveSearchSelection(key === "ArrowUp" || (key === "Tab" && event.shiftKey) ? -1 : 1);
    return;
  }
  if (key === "Enter") {
    if (event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    openSearchResult({ peer: event.shiftKey });
  }
}

export function initSlackMessagesSearch() {
  window.addEventListener("slack:conversations-changed", () => {
    if (!searchOverlayEl.hidden) {
      runSearch();
      if (!searchConversationsLoad && searchPagesRemaining > 0 &&
          slackMessagesState.nextConversationCursor &&
          !searchSeenCursors.has(slackMessagesState.nextConversationCursor)) {
        void loadSearchConversations();
      }
    }
  });
  searchInputEl.addEventListener("input", () => {
    slackMessagesState.searchSelectedIndex = 0;
    searchSelectedKey = null;
    searchRevealedKey = null;
    scheduleMessageSearch();
    runSearch();
  });
  searchOverlayEl.addEventListener("keydown", handleSearchKeydown);
  // Headers, notes and gaps are not focusable: a press on one would blur the
  // input onto <body>, where the overlay's keys no longer arrive. The list
  // itself stays pressable so its scrollbar still drags.
  searchResultsEl.addEventListener("mousedown", (event) => {
    if (event.target !== searchResultsEl) event.preventDefault();
  });
  searchOverlayEl.addEventListener("click", (event) => {
    if (event.target === searchOverlayEl) closeSearch();
    else if (!searchOverlayEl.hidden && document.activeElement !== searchInputEl) {
      searchInputEl.focus({ preventScroll: true });
    }
  });
}

export function resetSlackMessagesSearch() {
  searchConversationsLoad = null;
  searchSelectedKey = null;
  searchRevealedKey = null;
  clearMessageSearch();
  searchOverlayEl.hidden = true;
}
