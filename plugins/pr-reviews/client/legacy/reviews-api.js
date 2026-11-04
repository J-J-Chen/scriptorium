// reviews-api.js — the one FE client + store for GET /api/pr-reviews and its
// commands. The chip/queue (widgets/pr-reviews.js), the settings modal and the
// Reviews page all read the same snapshot from here and subscribe to its changes
// (onReviewsSnapshot, plus the window 'reviews:changed' event). Imports only
// core/api.js (every request goes through apiFetch, 4.5a): the snapshot shape is
// scripts/fixtures/pr-reviews-contract.mjs.
//
// Ordering: every request takes a sequence number when it STARTS and a response
// is applied only if no later-started request has been applied already, so a
// slow poll can never paint over the result of a newer command.

import { ApiError, apiFetch } from "/js/core/api.js";

const API = "/api/pr-reviews";
const CHANGED_EVENT = "reviews:changed";
const POLL_ACTIVE_MS = 5_000;
const POLL_IDLE_MS = 20_000;
const POLL_DISABLED_MS = 60_000;
const HIDDEN_PAUSE_MS = 2 * 60_000;
const DELTA_REFETCH_MS = 250;

let snapshot = null;
let requestSeq = 0;
let appliedSeq = 0;
let pollTimer = null;
let pollStarted = false;
let hiddenSince = null;
let deltaTimer = null;
const listeners = new Set();
const pollReasons = new Set();

export class ReviewsApiError extends Error {
  constructor(message, { status = 0, code = "unknown", field = null, limit = null } = {}) {
    super(message);
    this.name = "ReviewsApiError";
    this.status = status;
    this.code = code;
    this.field = field;
    this.limit = limit;
  }
}

// 3.15: the pr-reviews plugin serves /api/pr-reviews; since 3.16 this module
// loads only through its client, so only while the plugin is on. A server that
// turns it off afterwards (a restart reconnects tabs, never reloads them)
// answers every route with the host's 503 stub (error.code plugin_*): the FE
// then asks nothing there, holds offSnapshot() (the "turned off" banner) and
// re-reads /api/config on the poll instead, flipping back once it is on again.
let served = true;
// An older server (no plugins list, or no pr-reviews entry) serves Reviews itself.
function reviewsServedBy(config) {
  const list = Array.isArray(config?.plugins) ? config.plugins : null;
  const entry = list ? list.find((plugin) => plugin?.id === "pr-reviews") : null;
  return !entry || entry.state === "on";
}
async function servedNow() {
  try {
    return reviewsServedBy(await apiFetch("/api/config", { cache: "no-store", expect: "object" }));
  } catch {
    return false;
  }
}
// The snapshot a server without the plugin implies: enabled:false (chip hidden,
// page banner, settings closed). dnd is not a boolean, so the widget's DND sync
// (widgets/pr-reviews.js applySnapshotDnd) is a no-op: the notification
// socket's policy frame keeps the 'reviews' bell. A fresh object each time.
function offSnapshot() {
  return {
    enabled: false, connected: false, identity: null, updatedAt: null, refreshing: false, stale: false, error: null, loading: false,
    settings: { provider: null, model: null, effort: null, prompt: "", repositories: [] },
    preferences: { verdictPhrases: {}, addOns: [] },
    agent: null, counts: {}, preview: null, sectionOrder: [], cards: [], stacks: [], ignored: [],
    concurrency: { limit: 0, active: 0 },
    dnd: null, dndEpoch: null, dndRevision: null, dndSuppressedThrough: null,
  };
}
const offError = () => new ReviewsApiError("Reviews is turned off on this server.", { status: 503, code: "disabled" });

function clientRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

// A write always sends JSON ({} without a body). An unreadable 2xx answers null.
async function request(method, path, body) {
  try {
    return await apiFetch(`${API}${path}`, { method, json: body });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 0) throw new ReviewsApiError("Couldn't reach the server. Try again.", { code: "network" });
    if (error.status >= 200 && error.status < 300) return null;
    // The plugin host's stub (error.code plugin_*, its error an object): the
    // plugin is not on.
    if (error.status === 503 && typeof error.code === "string" && error.code.startsWith("plugin_")) {
      served = false;
      throw offError();
    }
    const data = error.body;
    throw new ReviewsApiError(
      (typeof data?.error === "string" && data.error) || `Request failed (${error.status})`,
      {
        status: error.status,
        code: typeof data?.code === "string" ? data.code : "unknown",
        field: typeof data?.field === "string" ? data.field : null,
        limit: Number.isFinite(data?.limit) ? data.limit : null,
      },
    );
  }
}

function publish(next, seq, startedAt) {
  if (!next || typeof next !== "object" || seq < appliedSeq) return false;
  appliedSeq = seq;
  snapshot = next;
  const meta = { startedAt };
  for (const fn of [...listeners]) {
    try {
      fn(snapshot, meta);
    } catch (error) {
      // One broken subscriber must not starve the others; surface it loudly.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: { snapshot, startedAt } }));
  return true;
}

// Begin a request: its sequence number and start time (the DND fence compares
// the start time with its own toggle edges).
function begin() {
  return { seq: ++requestSeq, startedAt: performance.now() };
}

async function loadSnapshot() {
  const ticket = begin();
  if (!served && !(served = await servedNow())) {
    publish(offSnapshot(), ticket.seq, ticket.startedAt);
    return snapshot;
  }
  let data;
  try {
    data = await request("GET", "");
  } catch (error) {
    if (served) throw error;
    publish(offSnapshot(), ticket.seq, ticket.startedAt); // the stub just answered
    return snapshot;
  }
  publish(data, ticket.seq, ticket.startedAt);
  return snapshot;
}

// Apply a returned run in place so the UI reflects a command before the
// follow-up snapshot arrives. The run belongs to whichever card carries its id.
function mergeRun(run, ticket) {
  if (!snapshot || !run?.id || ticket.seq < appliedSeq) return;
  let changed = false;
  const cards = (snapshot.cards || []).map((card) => {
    if (card.run?.id !== run.id && !(card.key === run.prKey && !card.run)) return card;
    changed = true;
    return { ...card, run };
  });
  if (changed) publish({ ...snapshot, cards }, ticket.seq, ticket.startedAt);
}

async function command(method, path, body, { returnsSnapshot = false, run = false } = {}) {
  if (!served) throw offError();
  const ticket = begin();
  let data;
  try {
    data = await request(method, path, body);
  } catch (error) {
    if (!served) void loadSnapshot().catch(() => {}); // a stub answer publishes the off snapshot
    throw error;
  }
  if (returnsSnapshot) publish(data, ticket.seq, ticket.startedAt);
  else if (run) mergeRun(data?.run, ticket);
  if (!returnsSnapshot) void loadSnapshot().catch(() => {});
  return data;
}

function runPath(runId, verb) {
  return `/runs/${encodeURIComponent(String(runId || ""))}/${verb}`;
}

// --- polling -----------------------------------------------------------------

function pollInterval() {
  if (snapshot && snapshot.enabled === false) return POLL_DISABLED_MS;
  return pollReasons.size ? POLL_ACTIVE_MS : POLL_IDLE_MS;
}

function pausedForHidden() {
  return document.hidden && hiddenSince != null && Date.now() - hiddenSince > HIDDEN_PAUSE_MS;
}

function schedulePoll(delay = pollInterval()) {
  if (pollTimer) window.clearTimeout(pollTimer);
  pollTimer = window.setTimeout(pollTick, delay);
}

async function pollTick() {
  pollTimer = null;
  // A long-hidden tab stops polling; the visibility listener resumes it.
  if (pausedForHidden()) return;
  try {
    await loadSnapshot();
  } catch {
    /* keep the last good snapshot; its updatedAt keeps aging in the UI */
  }
  if (!pollTimer) schedulePoll();
}

function ensurePolling() {
  if (pollStarted) return;
  pollStarted = true;
  hiddenSince = document.hidden ? Date.now() : null;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hiddenSince = Date.now();
      return;
    }
    const wasPaused = hiddenSince != null && Date.now() - hiddenSince > HIDDEN_PAUSE_MS;
    hiddenSince = null;
    if (wasPaused || !pollTimer) schedulePoll(0);
  });
  // transport.js re-dispatches every 'reviews' notification delta: a review
  // turn just ended or started, so refetch promptly instead of on the next poll.
  window.addEventListener("reviews:notification-delta", () => {
    if (deltaTimer) return;
    deltaTimer = window.setTimeout(() => {
      deltaTimer = null;
      schedulePoll(0);
    }, DELTA_REFETCH_MS);
  });
  schedulePoll(0);
}

// --- public API ----------------------------------------------------------------

export function getReviewsSnapshot() {
  return snapshot;
}

// fn(snapshot, {startedAt}) runs on every applied change (not immediately on
// subscribe — read getReviewsSnapshot() for the current value). The first
// subscriber starts polling. Returns the unsubscribe function.
export function onReviewsSnapshot(fn) {
  if (typeof fn !== "function") return () => {};
  listeners.add(fn);
  ensurePolling();
  return () => listeners.delete(fn);
}

// GET the cached snapshot, or with {force:true} ask the server for a GitHub poll
// now (3 s floor, awaited up to 8 s server-side).
export async function refreshReviews({ force = false } = {}) {
  if (!force || !served) return loadSnapshot();
  const ticket = begin();
  let data;
  try {
    data = await request("POST", "/refresh", {});
  } catch (error) {
    if (!served) void loadSnapshot().catch(() => {}); // a stub answer publishes the off snapshot
    throw error;
  }
  publish(data, ticket.seq, ticket.startedAt);
  return snapshot;
}

// Poll every 5 s while any named surface (dropdown, page, settings) is open,
// 20 s otherwise. Turning the first reason on refetches immediately.
export function setReviewsPollActive(reason, active) {
  const key = String(reason || "");
  if (!key) return;
  const wasActive = pollReasons.size > 0;
  if (active) pollReasons.add(key);
  else pollReasons.delete(key);
  if (!pollStarted) {
    ensurePolling();
    return;
  }
  if (!wasActive && pollReasons.size) schedulePoll(0);
}

// Start (or reuse) the PR's review session → {run, reused}.
export async function startReview({ repository, number }, addOnIds = []) {
  const body = { repository, number, clientRequestId: clientRequestId() };
  if (Array.isArray(addOnIds) && addOnIds.length) body.addOnIds = [...addOnIds];
  const data = await command("POST", "/runs", body, { run: true });
  return { run: data?.run || null, reused: data?.reused === true };
}

// Send a verdict phrase ('approve' | 'approveWithFindings' | 'postFindings') or
// the re-review phrase ('reReview') into the session → the updated run.
// `force` is 'Approve anyway' (bypasses head-moved only); `composer` is 'Send
// anyway' (bypasses composer-unknown only); addOnIds: reReview only.
export async function sendVerdict(runId, kind, { force = false, composer = false, addOnIds = [] } = {}) {
  const body = { kind, clientRequestId: clientRequestId() };
  if (force && composer) body.force = ["head-moved", "composer"];
  else if (composer) body.force = "composer";
  else if (force) body.force = true;
  if (kind === "reReview" && Array.isArray(addOnIds) && addOnIds.length) body.addOnIds = [...addOnIds];
  const data = await command("POST", runPath(runId, "send"), body, { run: true });
  return data?.run || null;
}

export async function restartRun(runId) {
  const data = await command("POST", runPath(runId, "restart"), { clientRequestId: clientRequestId() }, { run: true });
  return data?.run || null;
}

export async function resumeRun(runId) {
  const data = await command("POST", runPath(runId, "resume"), { clientRequestId: clientRequestId() }, { run: true });
  return data?.run || null;
}

// A merged/closed PR's hibernated session: a fresh shell over its history
// resumes the same Codex conversation.
export async function restoreRun(runId) {
  const data = await command("POST", runPath(runId, "restore"), { clientRequestId: clientRequestId() }, { run: true });
  return data?.run || null;
}

export async function closeRun(runId) {
  const data = await command("POST", runPath(runId, "close"), { clientRequestId: clientRequestId() }, { run: true });
  return data?.run || null;
}

// 'Got it' on GITHUB DISAGREES: a local acknowledgement, never a GitHub write.
export async function ackRun(runId) {
  const data = await command("POST", runPath(runId, "ack"), { clientRequestId: clientRequestId() }, { run: true });
  return data?.run || null;
}

// Hide a WAITING ON AUTHOR or APPROVED card until it has new activity → snapshot.
export async function skipCard(key) {
  await command("POST", "/skip", { key, clientRequestId: clientRequestId() }, { returnsSnapshot: true });
  return snapshot;
}

// Ignore a NEW or RE-REQUESTED card (no live session) until you are requested
// again or act on the PR; ignored:false undoes it → snapshot. Local only.
export async function setReviewIgnored(key, ignored) {
  await command("POST", "/ignore", { key, ignored: ignored === true, clientRequestId: clientRequestId() }, { returnsSnapshot: true });
  return snapshot;
}

// PATCH {prompt?, repositories?, verdictPhrases?, addOns?} → snapshot. A 400
// rejects with ReviewsApiError code 'invalid-settings' and the offending field.
export async function patchReviewSettings(patch) {
  await command("PATCH", "/settings", patch || {}, { returnsSnapshot: true });
  return snapshot;
}

// The old Auto review's leftover checkouts (read-only listing).
export async function getCleanup() {
  if (!served) throw offError();
  return request("GET", "/cleanup-checkouts");
}

// Remove the candidates the listing showed (never one a live session uses).
export async function runCleanup() {
  return command("POST", "/cleanup-checkouts", { confirm: true, clientRequestId: clientRequestId() });
}
