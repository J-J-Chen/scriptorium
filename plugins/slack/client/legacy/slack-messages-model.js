// slack-messages-model.js — DOM-free state transitions for the Slack message
// surface. The renderer owns markup and network I/O; this module owns canonical
// destination identity, window ordering/focus, and stale-read protection.

export const SLACK_NAVIGATION_BOXES = Object.freeze(["pinned", "wake", "all"]);

let windowFactorySequence = 0;
const windowIdFactories = new WeakMap();
const usedWindowIds = new WeakMap();

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function validNavigationBox(box) {
  return SLACK_NAVIGATION_BOXES.includes(box);
}

function requireSlackRef(ref) {
  const canonical = canonicalSlackRef(ref);
  if (!canonical) throw new TypeError("A Slack destination requires a conversationId");
  return canonical;
}

function requireSlackView(state, viewId) {
  const view = state?.viewsById?.[viewId];
  if (!view) throw new TypeError(`Unknown Slack message window: ${viewId}`);
  return view;
}

/** Return the persistence-safe identity for a channel, thread, or exact message. */
export function canonicalSlackRef(ref) {
  const conversationId = cleanString(typeof ref === "string" ? ref : ref?.conversationId);
  if (!conversationId) return null;
  return {
    conversationId,
    threadTs: cleanString(typeof ref === "object" && ref ? ref.threadTs : null),
    ts: cleanString(typeof ref === "object" && ref ? ref.ts : null),
  };
}

/** A collision-safe key; unlike delimiter joining, arbitrary input cannot alias. */
export function slackRefKey(ref) {
  const canonical = canonicalSlackRef(ref);
  if (!canonical) return null;
  const parts = [canonical.conversationId, canonical.threadTs];
  // Preserve the established channel/thread keys (and therefore persisted
  // preferences) while extending the tuple only for a specifically selected
  // message or reply.
  if (canonical.ts) parts.push(canonical.ts);
  return JSON.stringify(parts);
}

export function slackRefsEqual(left, right) {
  const leftKey = slackRefKey(left);
  return leftKey !== null && leftKey === slackRefKey(right);
}

/**
 * Make an allocator whose IDs are unique across factories in this module and
 * monotonic within one surface. Supplying a prefix is useful in deterministic
 * probes and does not weaken uniqueness.
 */
export function createSlackWindowIdFactory(prefix = "slack-window") {
  const namespace = (++windowFactorySequence).toString(36);
  let sequence = 0;
  return () => `${prefix}-${namespace}-${(++sequence).toString(36)}`;
}

export function createSlackMessagesState({
  activeBox = "all",
  focusGroup = "navigation",
  createWindowId,
} = {}) {
  const initialBox = validNavigationBox(activeBox) ? activeBox : "all";
  const state = {
    mode: "normal",
    focusGroup: focusGroup === "windows" ? "windows" : "navigation",
    navigation: {
      activeBox: initialBox,
      selectedRefByBox: { pinned: null, wake: null, all: null },
    },
    windows: {
      masterId: null,
      orderedPeerIds: [],
      activeId: null,
      lastFocusedId: null,
      retainEmpty: false,
    },
    viewsById: {},
  };
  windowIdFactories.set(
    state,
    typeof createWindowId === "function" ? createWindowId : createSlackWindowIdFactory(),
  );
  usedWindowIds.set(state, new Set());
  return state;
}

export function slackWindowIds(state) {
  const { masterId, orderedPeerIds } = state.windows;
  return masterId ? [masterId, ...orderedPeerIds] : [];
}

export function findSlackViewIdByRef(state, ref) {
  const key = slackRefKey(ref);
  if (!key) return null;
  return slackWindowIds(state).find((id) => state.viewsById[id]?.refKey === key) || null;
}

function allocateWindowId(state) {
  let factory = windowIdFactories.get(state);
  if (!factory) {
    factory = createSlackWindowIdFactory();
    windowIdFactories.set(state, factory);
  }
  let used = usedWindowIds.get(state);
  if (!used) {
    used = new Set(Object.keys(state.viewsById));
    usedWindowIds.set(state, used);
  }

  // A custom allocator can accidentally repeat. Never let it overwrite a
  // live view; retry a bounded number of times and fail loudly if it is broken.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = cleanString(factory());
    if (id && !used.has(id)) {
      used.add(id);
      return id;
    }
  }
  throw new Error("Slack window ID allocator did not produce a unique ID");
}

function createSlackView(state, ref) {
  const canonical = requireSlackRef(ref);
  const id = allocateWindowId(state);
  const view = {
    id,
    ref: canonical,
    refKey: slackRefKey(canonical),
    messages: [],
    nextCursor: null,
    loading: false,
    error: null,
    draft: "",
    requestGeneration: 0,
  };
  state.viewsById[id] = view;
  return view;
}

export function focusSlackWindow(state, viewId, { claimFocus = true } = {}) {
  const view = state.viewsById[viewId];
  if (!view || !slackWindowIds(state).includes(viewId)) return null;
  state.windows.activeId = viewId;
  state.windows.lastFocusedId = viewId;
  if (claimFocus) state.focusGroup = "windows";
  return view;
}

export function focusSlackNavigation(
  state,
  box = state.navigation.activeBox,
  ref = undefined,
  { claimFocus = true } = {},
) {
  if (!validNavigationBox(box)) throw new TypeError(`Unknown Slack navigation box: ${box}`);
  state.navigation.activeBox = box;
  if (ref !== undefined) {
    state.navigation.selectedRefByBox[box] = ref === null ? null : requireSlackRef(ref);
  }
  if (claimFocus) state.focusGroup = "navigation";
  return {
    group: "navigation",
    box,
    ref: state.navigation.selectedRefByBox[box],
  };
}

export function currentSlackFocusTarget(state) {
  if (state.focusGroup === "windows") {
    const id = state.windows.activeId || state.windows.lastFocusedId || state.windows.masterId;
    if (id && state.viewsById[id]) return { group: "windows", id };
  }
  const box = state.navigation.activeBox;
  return { group: "navigation", box, ref: state.navigation.selectedRefByBox[box] };
}

/** Toggle the two logical groups and restore the destination group's memory. */
export function switchSlackFocusGroup(state) {
  if (state.focusGroup === "navigation") {
    const remembered = state.windows.lastFocusedId;
    const target = state.viewsById[remembered] ? remembered : state.windows.masterId;
    if (target) {
      focusSlackWindow(state, target);
      return { group: "windows", id: target };
    }
    return currentSlackFocusTarget(state);
  }
  return focusSlackNavigation(state, state.navigation.activeBox);
}

function openResult(view, { created, moved }) {
  return {
    id: view.id,
    view,
    created,
    duplicate: !created,
    moved,
  };
}

/**
 * Open a destination as master. Promoting a peer (or a new view) moves the
 * former master to the top of the peer stack, matching the app's window
 * manager grammar. Reopening the current master only focuses it.
 */
export function openSlackRefAsMaster(state, ref) {
  const canonical = requireSlackRef(ref);
  const existingId = findSlackViewIdByRef(state, canonical);
  const view = existingId ? state.viewsById[existingId] : createSlackView(state, canonical);
  const oldMasterId = state.windows.masterId;

  if (!oldMasterId) {
    state.windows.masterId = view.id;
    state.windows.orderedPeerIds = [];
  } else if (view.id !== oldMasterId) {
    state.windows.masterId = view.id;
    state.windows.orderedPeerIds = [
      oldMasterId,
      ...state.windows.orderedPeerIds.filter((id) => id !== view.id && id !== oldMasterId),
    ];
  }

  state.mode = "normal";
  state.windows.retainEmpty = false;
  focusSlackWindow(state, view.id);
  return openResult(view, {
    created: !existingId,
    moved: oldMasterId !== view.id,
  });
}

/**
 * Shift+Enter behavior. The remembered window remains meaningful while the
 * navigation group owns focus. Existing refs are focused in place (no dup and
 * no surprise reorder); new refs are inserted immediately after that target.
 */
export function insertSlackRefAfterRemembered(state, ref) {
  const canonical = requireSlackRef(ref);
  const existingId = findSlackViewIdByRef(state, canonical);
  if (existingId) {
    const view = focusSlackWindow(state, existingId);
    state.mode = "normal";
    return openResult(view, { created: false, moved: false });
  }

  const view = createSlackView(state, canonical);
  if (!state.windows.masterId) {
    state.windows.masterId = view.id;
  } else {
    const rememberedId = state.viewsById[state.windows.lastFocusedId]
      ? state.windows.lastFocusedId
      : state.windows.masterId;
    const rememberedPeerIndex = state.windows.orderedPeerIds.indexOf(rememberedId);
    const insertionIndex = rememberedId === state.windows.masterId
      ? 0
      : rememberedPeerIndex >= 0
        ? rememberedPeerIndex + 1
        : 0;
    state.windows.orderedPeerIds.splice(insertionIndex, 0, view.id);
  }

  state.mode = "normal";
  state.windows.retainEmpty = false;
  focusSlackWindow(state, view.id);
  return openResult(view, { created: true, moved: true });
}

/** Close a window and focus its visual successor, or predecessor at the end. */
export function closeSlackWindow(state, viewId = state.windows.activeId) {
  const before = slackWindowIds(state);
  const closedIndex = before.indexOf(viewId);
  if (closedIndex < 0) return { closed: false, closedId: null, nextId: null, promotedId: null };

  const wasMaster = viewId === state.windows.masterId;
  const wasActive = viewId === state.windows.activeId;
  const wasRemembered = viewId === state.windows.lastFocusedId;
  let promotedId = null;

  if (wasMaster) {
    promotedId = state.windows.orderedPeerIds.shift() || null;
    state.windows.masterId = promotedId;
  } else {
    state.windows.orderedPeerIds = state.windows.orderedPeerIds.filter((id) => id !== viewId);
  }
  delete state.viewsById[viewId];

  const after = slackWindowIds(state);
  const nearestId = after[Math.min(closedIndex, after.length - 1)] || null;
  if (!after.length) {
    state.windows.activeId = null;
    state.windows.lastFocusedId = null;
    state.windows.retainEmpty = true;
    state.focusGroup = "navigation";
    state.mode = "normal";
  } else if (wasActive || wasRemembered) {
    focusSlackWindow(state, nearestId, { claimFocus: state.focusGroup === "windows" });
    state.mode = "normal";
  }

  return { closed: true, closedId: viewId, nextId: nearestId, promotedId };
}

export function enterSlackInsertMode(state) {
  if (state.focusGroup !== "windows" || !state.viewsById[state.windows.activeId]) return false;
  state.mode = "insert";
  return true;
}

export function leaveSlackInsertMode(state) {
  const changed = state.mode !== "normal";
  state.mode = "normal";
  return changed;
}

function slackMessageId(message) {
  const explicit = cleanString(message?.id);
  if (explicit) return explicit;
  const channelId = cleanString(message?.channelId);
  const ts = cleanString(message?.ts);
  return channelId && ts ? `${channelId}:${ts}` : null;
}

export function compareSlackTimestamps(left, right) {
  const parse = (value) => {
    const match = cleanString(value)?.match(/^(\d+)(?:\.(\d+))?$/);
    if (!match) return null;
    return [match[1].replace(/^0+(?=\d)/, ""), match[2] || ""];
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  if (a[0].length !== b[0].length) return a[0].length - b[0].length;
  const seconds = a[0].localeCompare(b[0]);
  if (seconds) return seconds;
  const precision = Math.max(a[1].length, b[1].length);
  return a[1].padEnd(precision, "0").localeCompare(b[1].padEnd(precision, "0"));
}

/**
 * Sort destination families by known Slack activity, newest first. Items with
 * no authoritative activity retain their paginated API order.
 */
export function compareSlackLatestActivity(left, right) {
  const leftTs = cleanString(left?.activityTs);
  const rightTs = cleanString(right?.activityTs);
  const leftKnown = compareSlackTimestamps(leftTs, leftTs) !== null;
  const rightKnown = compareSlackTimestamps(rightTs, rightTs) !== null;
  if (leftKnown && rightKnown) {
    const byActivity = compareSlackTimestamps(leftTs, rightTs);
    if (byActivity) return -byActivity;
  } else if (leftKnown !== rightKnown) {
    return leftKnown ? -1 : 1;
  }
  const byStableIndex = Number(left?.stableIndex) - Number(right?.stableIndex);
  if (Number.isFinite(byStableIndex) && byStableIndex) return byStableIndex;
  return String(left?.key || "").localeCompare(String(right?.key || ""));
}

function compareSlackMessagesChronologically(left, right) {
  const bySlackTs = compareSlackTimestamps(left?.ts, right?.ts);
  if (bySlackTs !== null && bySlackTs !== 0) return bySlackTs;
  const leftDate = Date.parse(left?.createdAt || "");
  const rightDate = Date.parse(right?.createdAt || "");
  if (Number.isFinite(leftDate) && Number.isFinite(rightDate) && leftDate !== rightDate) {
    return leftDate - rightDate;
  }
  return (slackMessageId(left) || "").localeCompare(slackMessageId(right) || "");
}

/**
 * Merge an older chronological page ahead of a timeline. IDs are unique and
 * the already-rendered copy wins an overlap so a stale older page cannot undo
 * fresher message/reaction data.
 */
export function prependOlderSlackMessages(currentMessages, olderMessages) {
  const kept = [];
  const seen = new Set();

  for (const message of currentMessages || []) {
    const id = slackMessageId(message);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    kept.push(message);
  }
  for (const message of olderMessages || []) {
    const id = slackMessageId(message);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    kept.push(message);
  }
  return kept.sort(compareSlackMessagesChronologically);
}

/** Begin a per-window request and return the only token allowed to commit it. */
export function beginSlackViewRequest(state, viewId) {
  const view = requireSlackView(state, viewId);
  view.requestGeneration += 1;
  view.loading = true;
  view.error = null;
  return Object.freeze({
    viewId,
    generation: view.requestGeneration,
    refKey: view.refKey,
  });
}

export function isSlackViewRequestCurrent(state, request) {
  const view = state?.viewsById?.[request?.viewId];
  return Boolean(
    view &&
    view.requestGeneration === request.generation &&
    view.refKey === request.refKey,
  );
}

/** Apply request results only if no refresh/identity change/close superseded them. */
export function finishSlackViewRequest(state, request, changes = {}) {
  if (!isSlackViewRequestCurrent(state, request)) return false;
  const view = state.viewsById[request.viewId];
  Object.assign(view, changes, { loading: false });
  return true;
}

export function invalidateSlackViewRequests(state, viewId = null) {
  const ids = viewId === null ? slackWindowIds(state) : [viewId];
  for (const id of ids) {
    const view = state.viewsById[id];
    if (!view) continue;
    view.requestGeneration += 1;
    view.loading = false;
  }
}
