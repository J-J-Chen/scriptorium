// slack-messages-state.js — leaf: the persisted-preferences store, the
// slackMessagesState object, draft persistence, the pure ref/timestamp helpers,
// and the open-lifecycle generation lets (exported as live bindings + setters).

import { SLACK_NAVIGATION_BOXES, canonicalSlackRef, compareSlackTimestamps, createSlackMessagesState, slackRefKey } from "./slack-messages-model.js";
import { cloneSlackMentionBindings, normalizeSlackDirectory } from "/js/slack-message-text.js";

export let slackMessagesOpenGeneration = 0;

export let slackMessagesOpeningMetadataReady = Promise.resolve();

let slackMessagesPreferenceTimer = null;

const PREFERENCES_KEY = "report-viewer-slack-messages-v1";

const MAX_PERSISTED_RESUME_POSITIONS = 50;

export const MAX_PERSISTED_RESUME_PAGES = 100;

// A jump to one exact message (a search hit, a link in a message) can name a
// message of any age: it walks back at most this many history pages (50
// messages each) before offering that message in Slack instead.
export const TARGET_MAX_PAGES = 20;

const MAX_RETAINED_DRAFTS = 50;

const MAX_RETAINED_DRAFT_CHARS = 40000;

const MAX_RETAINED_DRAFT_BINDINGS = 100;

export const RESUME_PAGE_SEARCH_MARGIN = 3;

export const RESUME_SAVE_DELAY_MS = 160;

export const RESUME_BOTTOM_THRESHOLD_PX = 24;

export function validPersistedRef(ref) {
  const canonical = canonicalSlackRef(ref);
  if (!canonical || !/^[A-Z0-9]{1,128}$/.test(canonical.conversationId)) return null;
  if (canonical.threadTs && !/^\d{1,13}\.\d{1,9}$/.test(canonical.threadTs)) return null;
  if (canonical.ts && !/^\d{1,13}\.\d{1,9}$/.test(canonical.ts)) return null;
  return canonical;
}

export function validPersistedResumePosition(raw) {
  const ref = validPersistedRef(raw?.ref);
  const anchorTs = typeof raw?.anchorTs === "string" ? raw.anchorTs.trim() : "";
  const tailTs = typeof raw?.tailTs === "string" ? raw.tailTs.trim() : "";
  const cursorTs = typeof raw?.cursorTs === "string" ? raw.cursorTs.trim() : "";
  const anchorOffset = typeof raw?.anchorOffset === "number" ? raw.anchorOffset : NaN;
  const pageCount = typeof raw?.pageCount === "number" ? Math.floor(raw.pageCount) : NaN;
  const savedAt = typeof raw?.savedAt === "number" ? raw.savedAt : NaN;
  if (
    !ref ||
    compareSlackTimestamps(anchorTs, anchorTs) === null ||
    !Number.isFinite(anchorOffset) ||
    Math.abs(anchorOffset) > 1_000_000
  ) {
    return null;
  }
  return {
    ref,
    anchorTs,
    tailTs: compareSlackTimestamps(tailTs, tailTs) === null ? null : tailTs,
    cursorTs: compareSlackTimestamps(cursorTs, cursorTs) === null ? null : cursorTs,
    anchorOffset,
    atBottom: raw?.atBottom === true,
    pageCount: Math.max(
      1,
      Math.min(
        MAX_PERSISTED_RESUME_PAGES,
        Number.isFinite(pageCount) ? pageCount : 1,
      ),
    ),
    savedAt: Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0,
  };
}

function validPersistedMentionBinding(raw, text) {
  if (!raw || typeof raw !== "object" || typeof text !== "string") return null;
  const start = Number.isInteger(raw.start) ? raw.start : NaN;
  const end = Number.isInteger(raw.end) ? raw.end : NaN;
  const label = typeof raw.label === "string" ? raw.label : "";
  const markup = typeof raw.markup === "string" ? raw.markup : "";
  const key = typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : "";
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > text.length ||
    !label ||
    label.length > 128 ||
    /[\0\r\n]/.test(label) ||
    !/^<[@!][^<>\0\r\n]{1,128}>$/.test(markup) ||
    text.slice(start, end) !== label
  ) {
    return null;
  }
  return key
    ? { key, start, end, label, markup }
    : { start, end, label, markup };
}

function validRetainedDraft(raw) {
  const ref = slackTimelineRef(validPersistedRef(raw?.ref));
  const text = typeof raw?.text === "string" ? raw.text : "";
  const savedAt = typeof raw?.savedAt === "number" ? raw.savedAt : NaN;
  if (!ref || !text || text.length > MAX_RETAINED_DRAFT_CHARS) return null;
  const mentionBindings = [];
  const rawBindings = Array.isArray(raw.mentionBindings) ? raw.mentionBindings : [];
  for (const item of rawBindings.slice(0, MAX_RETAINED_DRAFT_BINDINGS)) {
    const binding = validPersistedMentionBinding(item, text);
    if (binding) mentionBindings.push(binding);
  }
  return {
    ref,
    text,
    mentionBindings,
    savedAt: Number.isFinite(savedAt) && savedAt > 0 ? savedAt : 0,
  };
}

function slackDraftKey(ref) {
  return slackRefKey(slackTimelineRef(ref));
}

function evictOldestRetainedDrafts() {
  while (slackMessagesState.draftsByRef.size > MAX_RETAINED_DRAFTS) {
    const oldest = [...slackMessagesState.draftsByRef.entries()]
      .sort((left, right) => left[1].savedAt - right[1].savedAt)[0];
    if (!oldest) break;
    slackMessagesState.draftsByRef.delete(oldest[0]);
  }
}

export function rememberViewDraft(view) {
  const ref = slackTimelineRef(validPersistedRef(view?.ref));
  const key = slackRefKey(ref);
  if (!key) return false;
  const text = typeof view.draft === "string" ? view.draft : "";
  if (!text) {
    if (!slackMessagesState.draftsByRef.has(key)) return false;
    slackMessagesState.draftsByRef.delete(key);
    return true;
  }
  const draft = validRetainedDraft({
    ref,
    text,
    mentionBindings: Array.isArray(view.mentionBindings) ? view.mentionBindings : [],
    savedAt: Date.now(),
  });
  if (!draft) return false;
  slackMessagesState.draftsByRef.delete(key);
  slackMessagesState.draftsByRef.set(key, draft);
  evictOldestRetainedDrafts();
  return true;
}

export function applyStoredDraft(view) {
  const key = slackDraftKey(view?.ref);
  const draft = key ? slackMessagesState.draftsByRef.get(key) : null;
  if (!draft || view.draft) return false;
  view.draft = draft.text;
  view.mentionBindings = cloneSlackMentionBindings(draft.mentionBindings);
  return true;
}

export function forgetStoredDraft(ref) {
  const key = slackDraftKey(ref);
  if (!key || !slackMessagesState.draftsByRef.has(key)) return false;
  slackMessagesState.draftsByRef.delete(key);
  return true;
}

function loadPreferences() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || "{}");
    const pinnedRefs = [];
    const seen = new Set();
    for (const raw of Array.isArray(parsed.pinnedRefs) ? parsed.pinnedRefs : []) {
      const ref = validPersistedRef(raw);
      const key = slackRefKey(ref);
      if (!ref || seen.has(key)) continue;
      seen.add(key);
      pinnedRefs.push(ref);
    }
    const activeBox = SLACK_NAVIGATION_BOXES.includes(parsed.activeBox)
      ? parsed.activeBox
      : pinnedRefs.length
        ? "pinned"
        : "all";
    const selectedRefByBox = {};
    for (const box of SLACK_NAVIGATION_BOXES) {
      selectedRefByBox[box] = validPersistedRef(parsed.selectedRefByBox?.[box]);
    }
    const resumePositions = [];
    const resumeKeys = new Set();
    for (const raw of Array.isArray(parsed.resumePositions)
      ? parsed.resumePositions.slice(0, MAX_PERSISTED_RESUME_POSITIONS)
      : []) {
      const position = validPersistedResumePosition(raw);
      const key = slackRefKey(position?.ref);
      if (!position || !key || resumeKeys.has(key)) continue;
      resumeKeys.add(key);
      resumePositions.push(position);
    }
    return {
      pinnedRefs,
      activeBox,
      selectedRefByBox,
      lastViewedRef: validPersistedRef(parsed.lastViewedRef),
      resumePositions,
      identityKey: typeof parsed.identityKey === "string" ? parsed.identityKey : null,
    };
  } catch {
    return {
      pinnedRefs: [],
      activeBox: "all",
      selectedRefByBox: {},
      lastViewedRef: null,
      resumePositions: [],
      identityKey: null,
    };
  }
}

const persisted = loadPreferences();

export const slackMessagesState = Object.assign(
  createSlackMessagesState({ activeBox: persisted.activeBox }),
  {
    open: false,
    initialized: false,
    initializing: null,
    status: null,
    statusError: null,
    pinnedRefs: persisted.pinnedRefs,
    wakes: [],
    wakesEnabled: null,
    wakesLoading: false,
    wakesError: null,
    wakeRequestGeneration: 0,
    pendingWakeRefs: new Set(),
    conversations: [],
    conversationMetadataById: new Map(),
    conversationsLoading: false,
    conversationsError: null,
    recentThreadsLoading: false,
    recentThreadsError: null,
    directory: normalizeSlackDirectory(),
    directoryLoading: false,
    directoryError: null,
    nextConversationCursor: null,
    conversationRequestGeneration: 0,
    conversationActivityById: new Map(),
    // `channelLevels` (a projection of the SERVER's per-channel notification
    // levels; conversationId -> { name, level }, absent = every-message default)
    // is defined as a getter by slack-channel-levels.js, which owns the Map and is
    // shared with the top-bar widget.
    // Set<slackRefKey(threadRef)>: a projection of the SERVER's followed threads
    // ("subscribe to updates"). A followed thread notifies on every reply.
    threadSubscriptions: new Set(),
    pendingThreadFollowRefs: new Set(),
    showMutedDestinations: false,
    discoveredThreads: new Map(),
    resumePositionsByRef: new Map(
      persisted.resumePositions.map((position) => [slackRefKey(position.ref), position]),
    ),
    coldResumePositionsByRef: new Map(
      persisted.resumePositions.map((position) => [slackRefKey(position.ref), position]),
    ),
    // Typed composer drafts, keyed by destination. Closing a window must not
    // discard them; they stay memory-only and are identity-scoped.
    draftsByRef: new Map(),
    lastViewedRef: persisted.lastViewedRef,
    identityGeneration: 0,
    identityKey: null,
    preferenceIdentityKey: persisted.identityKey,
    preferredInitialRef:
      persisted.lastViewedRef ||
      persisted.selectedRefByBox[persisted.activeBox] ||
      persisted.pinnedRefs[0] ||
      null,
    identityChanging: false,
    identityRecovery: null,
    searchResults: [],
    // The overlay's server message search (slack-messages-search.js owns it):
    // { query, status, matches, nextCursor, error, loadingMore, retryAt }.
    searchMessages: null,
    searchSelectedIndex: 0,
    searchReturnGroup: "navigation",
    pendingConversationWrites: new Set(),
    motionPrefix: null,
    motionPrefixTimer: null,
  },
);

// Typed text or a picked file a reload would lose: a closed (or evicted)
// window's retained draft lives only in draftsByRef, outside the DOM.
function slackHoldsUnsentWork() {
  for (const draft of slackMessagesState.draftsByRef.values()) {
    if (draft?.text?.trim()) return true;
  }
  return Object.values(slackMessagesState.viewsById || {}).some(
    (view) => Boolean(view?.pendingFile) || (typeof view?.draft === "string" && view.draft.trim() !== ""),
  );
}

// A hidden tab's auto-reload after a restart (update-banner.js) asks first.
window.addEventListener("app:auto-reload", (event) => {
  if (!slackHoldsUnsentWork()) return;
  if (typeof event.detail?.holdDraft === "function") event.detail.holdDraft("slack-messages");
  else event.preventDefault();
});

export function savePreferences() {
  try {
    const selectedRefByBox = {};
    for (const box of SLACK_NAVIGATION_BOXES) {
      selectedRefByBox[box] = canonicalSlackRef(
        slackMessagesState.navigation.selectedRefByBox[box],
      );
    }
    const resumePositions = [...slackMessagesState.resumePositionsByRef.values()]
      .map(validPersistedResumePosition)
      .filter(Boolean)
      .sort((left, right) => right.savedAt - left.savedAt)
      .slice(0, MAX_PERSISTED_RESUME_POSITIONS);
    slackMessagesState.resumePositionsByRef = new Map(
      resumePositions.map((position) => [slackRefKey(position.ref), position]),
    );
    // Persist canonical references and bounded viewport anchors only. Slack
    // names, message bodies, previews, drafts, cursors, and mutation state stay
    // in memory.
    localStorage.setItem(
      PREFERENCES_KEY,
      JSON.stringify({
        version: 2,
        pinnedRefs: slackMessagesState.pinnedRefs.map(canonicalSlackRef),
        activeBox: slackMessagesState.navigation.activeBox,
        selectedRefByBox,
        lastViewedRef: canonicalSlackRef(slackMessagesState.lastViewedRef),
        resumePositions,
        identityKey:
          slackMessagesState.identityKey || slackMessagesState.preferenceIdentityKey || null,
      }),
    );
  } catch {}
}

export function savePreferencesSoon() {
  window.clearTimeout(slackMessagesPreferenceTimer);
  slackMessagesPreferenceTimer = window.setTimeout(() => {
    slackMessagesPreferenceTimer = null;
    savePreferences();
  }, RESUME_SAVE_DELAY_MS);
}

export function rememberLastViewedRef(ref, { save = true } = {}) {
  const canonical = validPersistedRef(ref);
  if (!canonical) return;
  slackMessagesState.lastViewedRef = canonical;
  if (save) savePreferencesSoon();
}

function captureViewResumePosition(view) {
  const timeline = view?.timelineEl;
  if (
    !timeline ||
    !view.hasLoaded ||
    view.pendingResume ||
    timeline.clientHeight <= 0
  ) {
    return null;
  }
  const timelineRect = timeline.getBoundingClientRect();
  const visibleRows = [...timeline.querySelectorAll(".slack-message-row")]
    .filter((row) => {
      const rect = row.getBoundingClientRect();
      return rect.bottom > timelineRect.top && rect.top < timelineRect.bottom;
    });
  const anchor = visibleRows[0];
  const anchorTs = anchor?.dataset.messageTs || "";
  if (compareSlackTimestamps(anchorTs, anchorTs) === null) return null;
  const maxScrollTop = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
  const atBottom = maxScrollTop - timeline.scrollTop <= RESUME_BOTTOM_THRESHOLD_PX;
  const cursor = (!atBottom && visibleRows.find((row) => row.dataset.messageId === view.selectedMessageId)) ||
    visibleRows.at(-1);
  return {
    ref: canonicalSlackRef(view.ref),
    anchorTs,
    tailTs: latestSlackTimestamp(view.messages.map((message) => message.ts)),
    cursorTs: cursor?.dataset.messageTs || null,
    anchorOffset: anchor.getBoundingClientRect().top - timelineRect.top,
    atBottom,
    pageCount: Math.max(
      1,
      Math.min(MAX_PERSISTED_RESUME_PAGES, view.loadedPageCount || 1),
    ),
    savedAt: Date.now(),
  };
}

export function rememberViewResumePosition(view, { save = true } = {}) {
  const position = captureViewResumePosition(view);
  const key = slackRefKey(position?.ref);
  if (!position || !key) return false;
  slackMessagesState.resumePositionsByRef.delete(key);
  slackMessagesState.resumePositionsByRef.set(key, position);
  while (slackMessagesState.resumePositionsByRef.size > MAX_PERSISTED_RESUME_POSITIONS) {
    const oldest = [...slackMessagesState.resumePositionsByRef.entries()]
      .sort((left, right) => left[1].savedAt - right[1].savedAt)[0];
    if (!oldest) break;
    slackMessagesState.resumePositionsByRef.delete(oldest[0]);
  }
  if (save) savePreferencesSoon();
  return true;
}

function captureAllViewResumePositions() {
  for (const view of Object.values(slackMessagesState.viewsById)) {
    rememberViewResumePosition(view, { save: false });
  }
}

export function flushSlackMessagesPreferences() {
  window.clearTimeout(slackMessagesPreferenceTimer);
  slackMessagesPreferenceTimer = null;
  captureAllViewResumePositions();
  savePreferences();
}

export function slackTimelineRef(ref) {
  const canonical = canonicalSlackRef(ref);
  return canonical
    ? canonicalSlackRef({
        conversationId: canonical.conversationId,
        threadTs: canonical.threadTs,
      })
    : null;
}

export function latestSlackTimestamp(...values) {
  let latest = null;
  for (const value of values.flat()) {
    if (compareSlackTimestamps(value, value) === null) continue;
    if (!latest || compareSlackTimestamps(value, latest) > 0) latest = value;
  }
  return latest;
}

export function slackTimestampIso(value) {
  const match = String(value || "").match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const milliseconds = Number(match[1]) * 1000 +
    Number((match[2] || "").slice(0, 3).padEnd(3, "0"));
  if (!Number.isFinite(milliseconds)) return null;
  const date = new Date(milliseconds);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

for (const box of SLACK_NAVIGATION_BOXES) {
  if (persisted.selectedRefByBox[box]) {
    slackMessagesState.navigation.selectedRefByBox[box] = persisted.selectedRefByBox[box];
  }
}

// Setters for the open-lifecycle lets: readers import the live bindings
// unchanged; the facade's writers call these (an ESM import binding is read-only).
export function bumpSlackMessagesOpenGeneration() {
  return ++slackMessagesOpenGeneration;
}
export function setSlackMessagesOpeningMetadataReady(promise) {
  slackMessagesOpeningMetadataReady = promise;
}
