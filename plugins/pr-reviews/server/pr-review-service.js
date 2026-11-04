// The Reviews service: the queue of pull requests the user was asked to review
// and one persistent review session (a Codex terminal in the mapped repository
// folder) per pull request. GitHub is READ-ONLY here — the service polls it on
// a background timer and never submits, dismisses or comments; a verdict is a
// phrase pasted into the session, and Codex posts it. Every derived view comes
// from the pure pr-review-queue.js; this module owns the I/O, the run records'
// explicit transitions (launch, send, restart, resume, close, readback,
// activity edges) and the one 'reviews' notification per run.
//
// Hard rules (build_spec A2–A9/A13/A18/A21): a send needs a confirmed,
// idle-finished turn plus a POST-time mirror read (bracketed paste on, no
// unsent text) and holds a per-run + per-terminal mutex across paste → 300 ms →
// Enter → the confirm window; confirmation is non-input evidence only (busy
// output / hook signals newer than the send); onTerminalActivity is synchronous
// and never writes input or reads GitHub; a GET never waits on GitHub or reads
// a terminal mirror; a pull request is never untracked on a failed/incomplete
// read.
import path from "node:path";
import { randomUUID } from "node:crypto";
import { mapLimit, validateAgentLaunchSettings } from "../../../plugin-sdk.js";
import { legacyRunState, validatePhrase } from "./pr-review-store.js";
import {
  CONCURRENCY_LIMIT, QUEUE_TIMINGS, SECTION_ORDER, SKIPPABLE_SECTIONS, VERDICT_EXPECTED, currentTurnEvidence, deriveQueue, deriveRunState,
  evaluateReadback, reReviewSuffix, reviewEvidence, viewerReviewEvidence,
} from "./pr-review-queue.js";

const MIGRATION = "reviews-redesign-1";
const SEND_KINDS = new Set(["approve", "approveWithFindings", "postFindings", "reReview"]);
const APPROVE_KINDS = new Set(["approve", "approveWithFindings"]);
const SEND_FORCES = new Set(["head-moved", "composer"]);
const PASTE_GAP_MS = 300; // bracketed paste → Enter (Codex's paste-burst window)
const CONFIRM_WINDOW_MS = 6000; // A3: evidence newer than the send, else sendWarning
const CONFIRM_POLL_MS = 250;
const READY_SETTLE_MS = 8000; // a finished turn must stay finished this long before it toasts
const READY_REVIEWS_WAIT_MS = 10_000; // the PR reviews read ahead of a Review ready toast waits at most this long
// Targeted readback checks after a verdict (ms after the send): 15 s, 30 s,
// 60 s apart, then every 60 s until 5 min; later the 60 s poll piggybacks.
const READBACK_OFFSETS_MS = [15_000, 45_000, 105_000, 165_000, 225_000, 285_000, 300_000];
const REFRESH_FLOOR_MS = 3000;
const REFRESH_WAIT_MS = 8000;
const RATE_LIMITED_POLL_MS = 5 * 60_000; // when GitHub's reset time is unknown (a secondary limit)
const RATE_LIMIT_SLACK_MS = 5_000; // the first poll after a known reset waits this much past it
const RATE_LIMIT_MIN_WAIT_MS = 30_000;
const RATE_LIMIT_MAX_WAIT_MS = 65 * 60_000;
// A transient poll failure shows only once this many polls in a row failed.
// A timed poll starting WAKE_GAP_MS late was held by a sleep, and an awake
// failing poll ends within ~95s, so one past MAX_FAILING_POLL_MS spanned a
// sleep: either restarts the count (Date.now counts sleep; on macOS so do Node's
// timers and performance.now, so a timer due during a sleep fires on wake).
const ERROR_AFTER_POLLS = 2;
const WAKE_GAP_MS = 30_000;
const MAX_FAILING_POLL_MS = 150_000;
const FIRST_DETAIL_BUDGET = 20;
const DETAIL_BUDGET = 8;
const DETAIL_CONCURRENCY = 3;
// Detail rechecks of a PR outside the search (recheckInterval): 5 min while
// open and active or under a review session, 30 min once quiet a day, hourly
// once closed (it could reopen), never once merged. A re-request shows in the
// search first.
const RECHECK_MS = 5 * 60_000;
const QUIET_RECHECK_MS = 30 * 60_000;
const QUIET_AFTER_MS = 24 * 60 * 60_000;
const CLOSED_RECHECK_MS = 60 * 60_000;
const POSTING_READ_WINDOW_MS = 15 * 60_000; // a posting verdict's PR is read every poll this long after the send
// A failed detail read waits 2 min, doubling per failure in a row up to 30.
// A done PR's session sits unused this long before it hibernates; after the
// host said no (a foreground job, a legacy dtach entry, a race) it asks again no
// sooner than this either.
const HIBERNATE_QUIET_MS = 30 * 60_000;
const HIBERNATE_SWEEP_MS = 60_000;
const HIBERNATE_PER_SWEEP = 4; // each waits for its daemon to exit (≤5 s); the rest go next sweep
const DETAIL_RETRY_MS = 2 * 60_000;
const DETAIL_RETRY_MAX_MS = 30 * 60_000;
const SETTINGS_WAIT_MS = 3000;
const MEMO_CAP = 50;
const LITE_LIST_CAP = 50;
const SEND_WARNING = "Codex didn't pick it up — check the session";
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const REPOSITORY = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i;
const PR_KEY = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}#[1-9]\d{0,9}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OBSERVED_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const SETTINGS_FIELDS = new Set(["provider", "model", "effort", "prompt", "includeTeams", "repositories"]);
const PREFERENCE_FIELDS = new Set(["verdictPhrases", "addOns"]);
const SNAPSHOT_ERROR_CODES = new Set(["github_auth_required", "github_rate_limited", "github_timeout", "github_unavailable"]);
const PULL_LITE_FIELDS = [
  "repository", "number", "url", "title", "author", "state", "isDraft", "headSha", "baseSha", "headRef", "baseRef",
  "headRepository", "updatedAt", "closedAt", "mergedAt", "additions", "deletions", "changedFiles",
  "requestedReviewers", "requestedReviewerIds", "detailAt",
];

const MESSAGES = {
  disabled: "Reviews are turned off.",
  "invalid-request": "The request was not understood.",
  "invalid-settings": "Check the review settings.",
  "not-connected": "GitHub is not connected — run gh auth login.",
  "identity-changed": "The GitHub account changed. Refresh and try again.",
  "not-tracked": "That pull request is not in your review queue.",
  "repository-unmapped": "Set the local folder for this repository in Review settings.",
  "concurrency-limit": "Four reviews are already running. Wait for one to finish.",
  "gh-error": "GitHub didn't answer. Try again.",
  "not-found": "That review was not found.",
  "mid-turn": "Codex is still working in this session.",
  asking: "Codex is asking — answer in the session.",
  posting: "Codex is still submitting the last verdict.",
  "no-session": "This review has no open session.",
  exited: "Codex is no longer running in this session.",
  "not-started": "Codex has not picked up the review yet.",
  "send-in-progress": "A message is already being sent to this session.",
  "head-moved": "New commits arrived since this review. Re-review first.",
  "nothing-to-approve": "The pull request is closed; there is nothing to approve.",
  "paste-mode-off": "The session is not accepting pasted text right now.",
  "screen-unknown": "Couldn't read the session screen. Try again.",
  "unsent-text": "Session has unsent text",
  "composer-unknown": "Couldn't recognize Codex's input box. Check the session, then Send again, or Send anyway.",
  "invalid-phrase": "The saved phrase can't be sent. Edit it in Review settings.",
  "input-rejected": "The session did not accept input.",
  "not-resumable": "This session can't be resumed. Restart the review instead.",
  "shell-not-ready": "Shell is busy",
  "not-restorable": "This session can't be restored any more.",
  "unsupported-media-type": "Send the request as JSON.",
  "not-ackable": "There is no GitHub disagreement to acknowledge.",
  "not-skippable": "Only cards waiting on the author or approved can be skipped.",
  "not-ignorable": "Only a review request without an open session can be ignored.",
  "zsh-missing": "Review sessions run in zsh, and none is installed. Install zsh, then restart the server.",
  internal: "Unexpected server error.",
};

/** A Reviews request failure the routes map to `{error, code, ...extra}`. */
export class PrReviewError extends Error {
  constructor(status, code, extra = {}) {
    const { message, ...fields } = extra && typeof extra === "object" ? extra : {};
    super(typeof message === "string" && message.trim() ? message.trim().slice(0, 1000) : MESSAGES[code] || "The review request failed.");
    this.name = "PrReviewError";
    this.status = status;
    this.code = code;
    this.extra = fields;
  }
}

const fail = (status, code, extra) => new PrReviewError(status, code, extra);
const invalidRequest = (message) => fail(400, "invalid-request", message ? { message } : {});
const isObject = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const keyFor = (account) => `${account.host || "github.com"}:${account.id}`;
const shaOrNull = (value) => (typeof value === "string" && SHA.test(value.toLowerCase()) ? value.toLowerCase() : null);

// Whether a pulls/{n} detail lists the account as a requested reviewer (null:
// the detail carries no reviewer list).
function listsViewer(pull, account) {
  if (!Array.isArray(pull?.requestedReviewerIds)) return null;
  if (pull.requestedReviewerIds.map(String).includes(String(account.id))) return true;
  const login = String(account.login || "").toLowerCase();
  return Array.isArray(pull.requestedReviewers) && Boolean(login) && pull.requestedReviewers.some((name) => String(name).toLowerCase() === login);
}

function msOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function isoOf(value) {
  const time = msOf(value);
  return time == null ? null : new Date(time).toISOString();
}

function parseKey(prKey) {
  const match = /^(.+)#([1-9]\d*)$/.exec(String(prKey || ""));
  return match ? { repository: match[1], number: Number(match[2]) } : null;
}

function effectiveSettings(preset = {}, resolved = {}) {
  const provider = preset.provider || "codex";
  const result = { provider, model: "", effort: "", modelSource: "unknown", effortSource: "unknown" };
  for (const field of ["model", "effort"]) {
    for (const [candidate, source] of [[resolved[field], resolved[`${field}Source`]], [preset[field], "preset"]]) {
      if (typeof candidate !== "string" || !candidate) continue;
      try {
        if (field === "effort" && !OBSERVED_EFFORTS.has(candidate)) continue;
        if (field === "model") validateAgentLaunchSettings({ provider, model: candidate });
        result[field] = candidate;
        result[`${field}Source`] = typeof source === "string" && source.length <= 120 ? source : "unknown";
        break;
      } catch { /* Invalid metadata cannot change the summary. */ }
    }
  }
  return result;
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// Resolve when `promise` settles or `ms` passes, whichever is first.
function waitAtMost(promise, ms) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  return Promise.race([Promise.resolve(promise).catch(() => {}), timeout]).finally(() => clearTimeout(timer));
}

function fingerprintOf(op, fields) {
  return JSON.stringify([op, fields]);
}

// The fields a pull request keeps across restarts (a tracked entry is ≤16 KiB).
function liteOf(pull) {
  const lite = {};
  for (const field of PULL_LITE_FIELDS) {
    if (!Object.hasOwn(pull || {}, field)) continue;
    let value = pull[field];
    if (Array.isArray(value)) value = value.slice(0, LITE_LIST_CAP);
    if (typeof value === "string") value = value.slice(0, 1024);
    lite[field] = value;
  }
  return lite;
}

// A legacy (pre-redesign) run record's new fields, from its legacy state.
function legacyFill(run) {
  const legacy = run.state ?? run.status;
  const startedAt = isoOf(run.startedAt ?? run.createdAt);
  const confirmed = startedAt != null && !["preparing", "failed"].includes(legacy);
  // The old server marked these settled; only an in-flight legacy turn stays open.
  const ended = ["finished", "interrupted", "failed"].includes(legacy);
  const endedAt = isoOf(run.finishedAt) ?? (ended ? isoOf(run.updatedAt) ?? startedAt : null);
  return {
    phase: "active",
    cwd: typeof run.cwd === "string" ? run.cwd : typeof run.checkoutPath === "string" ? run.checkoutPath : null,
    reviewedSha: shaOrNull(run.reviewedSha) ?? shaOrNull(run.headSha),
    previousTerminalIds: Array.isArray(run.previousTerminalIds) ? run.previousTerminalIds : [],
    turns: [{
      seq: 1, kind: "review", startedAt, confirmedAt: confirmed ? startedAt : null,
      endedAt, endState: endedAt ? "finished" : null, headSha: shaOrNull(run.headSha),
    }],
    verdict: null,
    verdictHistory: [],
    addOnIds: [],
    // No toast replay for anything that finished before the redesign.
    notifiedTurnSeq: 1,
    notifiedTs: null,
    sendWarning: null,
    closedAt: null,
    clientRequests: [],
  };
}

function turnsOf(run) {
  const turns = Array.isArray(run?.turns) ? run.turns.filter(isObject) : [];
  return turns.length ? turns.map((turn) => ({ ...turn })) : legacyFill(run || {}).turns;
}

function lastTurn(run) {
  const turns = turnsOf(run);
  return turns[turns.length - 1] || null;
}

// A re-review's head becomes the run's reviewed head only once Codex picked
// the turn up (A13); until then the previous review stands.
function reviewedFields(turn) {
  const head = turn?.kind === "reReview" && turn.confirmedAt ? shaOrNull(turn.headSha) : null;
  return head ? { reviewedSha: head, headSha: head } : {};
}

// Codex draws its composer row as "› <text>" with the cursor on it, "» <text>"
// at Ultra effort (effort_ignition.rs, since ≥0.145) and "! <text>" in shell
// mode (a "!" typed into an empty composer); older builds drew a "▌" gutter.
// The empty composer's placeholder is dim; a dim marker is a composer with
// input disabled. Read from a TerminalScreen.readFrame() frame (host-adapter.js
// readTerminalScreen): 'text' = real characters after the marker, or shell
// mode, which Codex itself never counts as empty (a pasted verdict would run
// as a shell command); 'empty' = none; 'unknown' = the cursor row is not a
// recognizable, enabled composer (sendRun refuses that as composer-unknown
// unless a click forces it).
const REVIEW_COMPOSER_MARKERS = new Set(["›", "»", "▌"]);
const REVIEW_COMPOSER_SHELL_MARKER = "!";
const REVIEW_COMPOSER_BORDERS = new Set(["│", "┃", "|"]);
export function reviewComposerState(frame) {
  const cells = frame?.rows?.[frame.cursorRow]?.cells;
  if (!Array.isArray(cells)) return "unknown";
  const markerAt = cells.findIndex(
    (cell) => !(cell.chars === "" || cell.chars === " " || REVIEW_COMPOSER_BORDERS.has(cell.chars)),
  );
  if (markerAt < 0 || markerAt > frame.cursorCol) return "unknown";
  const marker = cells[markerAt];
  if (marker.chars === REVIEW_COMPOSER_SHELL_MARKER) return "text";
  if (!REVIEW_COMPOSER_MARKERS.has(marker.chars) || marker.dim) return "unknown";
  const typed = cells
    .slice(markerAt + 1)
    .filter((cell) => !cell.dim && cell.chars.trim() !== "")
    .map((cell) => cell.chars);
  // A closing box border at the row's right edge is chrome, not input.
  if (typed.length && REVIEW_COMPOSER_BORDERS.has(typed.at(-1))) typed.pop();
  return typed.length ? "text" : "empty";
}

export function createPrReviewService({
  enabled = false, store, github, checkout, launchDirectory, checkoutRoots = [],
  createTerminalSession, closeTerminalSession, getTerminal = () => undefined,
  writeTerminalInput = () => false, readTerminalScreen = async () => null,
  terminalReviewState = () => undefined, resumeAgentInTerminal = async () => ({ ok: false, code: "not-resumable" }),
  listLiveCwds = () => new Set(), notify = {}, getDndState = () => null,
  resolveAgentSettings = async () => ({}), assertPathAllowed = (value) => value,
  codexPermission = "sandbox",
  canHibernateTerminal = async () => true, hibernateTerminal = async () => false, restoreTerminal = () => false,
  hibernateQuietMs = HIBERNATE_QUIET_MS, hibernateSweepMs = HIBERNATE_SWEEP_MS,
  // A click's launch id (the plugin: terminals.reserveId over the click's
  // req.userAction, host-adapter.js); null (the unit probe): a fresh UUID.
  reserveLaunchId = null,
  now = Date.now, log = console, refreshMs = 60_000,
} = {}) {
  const featureEnabled = enabled === true;
  // How a review's Codex runs: the server's decision (the plugin's register(ctx)
  // reads agents.reviewsCodexBypass), written into every launch descriptor
  // (agent-launch.js) and reported truthfully in the snapshot's agent summary.
  if (codexPermission !== "bypass" && codexPermission !== "sandbox") throw new Error("codexPermission must be bypass or sandbox.");
  const nowMs = () => Number(now());
  const nowIso = () => new Date(nowMs()).toISOString();
  // Memory-only use stamps (typed input, busy/idle evidence) start over at a
  // restart, so no session counts as unused for longer than this process ran.
  const bootedAt = nowMs();

  // Every terminal a run ever owned (current, previous, superseded, any
  // account): built synchronously so isolation holds from the first edge.
  const owned = new Set(store.allTerminalIds());
  let identity = null; // {id:string, login, host} — the last verified account
  let connected = false;
  let pollError = null; // {code, message}
  let failedPolls = 0; // polls in a row that failed (restarted across a sleep)
  let pollErrorTransient = false; // private: never copied into pollError
  let updatedAt = null; // ISO of the last successful poll
  let loading = featureEnabled;
  let pollPromise = null;
  let lastPollStartedAt = -Infinity;
  let pollTimer = null;
  let pollCount = 0;
  let rateLimited = false;
  let rateLimitedUntil = null; // ms: GitHub's reset for the exhausted bucket, when known
  let started = false;
  let stopped = false;
  const pulls = new Map(); // prKey → merged freshest pull (search rows never erase detail)
  const reviewsByKey = new Map(); // prKey → review items
  const compareByKey = new Map(); // prKey → {base, head, aheadBy, status}
  const detailFailures = new Map(); // prKey → {count, at}: failed detail reads in a row
  const sendLocks = { runs: new Set(), terminals: new Set() };
  const starting = new Map(); // prKey → serialized launch tail
  const readyTimers = new Map(); // runId → {timer, terminalId, seq}
  const readbackTimers = new Map(); // runId → timer
  const codexAbsent = new Map(); // terminalId → when ps first stopped seeing Codex
  const hibernateRefused = new Map(); // terminalId → when the host last refused to hibernate it
  let sweepTimer = null;
  let sweeping = null;
  const pendingSpawns = new Set(); // terminal ids being spawned (launch files stay protected)
  const memo = new Map(); // `${op}:${clientRequestId}` → {fingerprint, promise}
  let terminalIndex = null; // terminalId → runId (current runs)
  let clearedFor = null; // the account whose acceptance last cleared other accounts' cards
  let agentPreview = null;
  let previewEpoch = 0;

  store.setTerminalLiveness?.((id) => sessionAlive(id));

  // --- small helpers -------------------------------------------------------

  function log_(level, message) {
    try { (log?.[level] || log?.log)?.call(log, `[pr-reviews] ${nowIso()} ${message}`); } catch { /* logging never fails a request */ }
  }

  // Which gh read failed, from the github module's fixed tokens only (never an
  // endpoint, repo or stderr): " (search · 2 attempts · 31012ms · timeout)".
  function readTrace(error) {
    const token = (value) => typeof value === "string" && /^[a-z0-9_-]{1,32}$/.test(value);
    if (!token(error?.readKind)) return "";
    const parts = [error.readKind];
    if (Number.isSafeInteger(error.attempts)) parts.push(`${error.attempts} attempt${error.attempts === 1 ? "" : "s"}`);
    if (Number.isSafeInteger(error.elapsedMs)) parts.push(`${error.elapsedMs}ms`);
    if (token(error.failureClass)) parts.push(error.failureClass);
    return ` (${parts.join(" · ")})`;
  }

  function assertEnabled() {
    if (!featureEnabled) throw fail(503, "disabled");
  }

  function sessionAlive(id) {
    if (typeof id !== "string" || !id) return false;
    const session = getTerminal(id);
    return Boolean(session && !session.closed && !session.exitedAt);
  }

  function safeUpsert(partial) {
    try { notify.upsert?.(partial); } catch (error) { log_("warn", `notification upsert failed: ${error?.message || error}`); }
  }

  function safeResolve(runId, reason) {
    try { notify.resolve?.(runId, reason); } catch (error) { log_("warn", `notification resolve failed: ${error?.message || error}`); }
  }

  // Live notifications wait for a verified account; the reconcile floor offers
  // what they skipped once one is.
  function identityMatches(run) {
    return Boolean(identity) && run.identityKey === keyFor(identity);
  }

  function runForTerminal(terminalId) {
    if (!terminalIndex) {
      terminalIndex = new Map();
      for (const run of store.listRuns()) {
        if (run.supersededBy || typeof run.terminalId !== "string" || !run.terminalId) continue;
        if (!terminalIndex.has(run.terminalId)) terminalIndex.set(run.terminalId, run.id);
      }
    }
    const runId = terminalIndex.get(terminalId);
    const run = runId ? store.getRun(runId) : null;
    return run && !run.supersededBy && run.terminalId === terminalId ? run : null;
  }

  function saveRun(next) {
    const saved = store.saveRun(next);
    terminalIndex = null;
    return saved;
  }

  function locked(run) {
    return sendLocks.runs.has(run.id) || (Boolean(run.terminalId) && sendLocks.terminals.has(run.terminalId));
  }

  function lock(run) {
    sendLocks.runs.add(run.id);
    if (run.terminalId) sendLocks.terminals.add(run.terminalId);
    return () => {
      sendLocks.runs.delete(run.id);
      if (run.terminalId) sendLocks.terminals.delete(run.terminalId);
    };
  }

  // The term view queue derivation reads: the host's cached per-session fields
  // plus the service's own send mutex and Codex-absence clock. Undefined when
  // the registry has no session.
  function termFor(run, { ignoreLock = false } = {}) {
    const id = run?.terminalId;
    if (typeof id !== "string" || !id) return undefined;
    const session = getTerminal(id);
    // The run is saved before its terminal registers: a snapshot taken during
    // the spawn reads LAUNCHING, not a session that already ended.
    if (!session && pendingSpawns.has(id)) {
      return {
        alive: true, exited: false, activityState: null, codexForeground: null, shellAtPrompt: false, agentSessionId: null,
        busyEvidenceAt: null, idleEvidenceAt: null, waitingAt: null, canResume: false,
        sendInFlight: locked(run) && !ignoreLock, codexAbsentSince: null,
      };
    }
    if (!session) return undefined;
    let term;
    try { term = terminalReviewState(session); } catch { return undefined; }
    if (!isObject(term)) return undefined;
    if (term.alive !== false && term.codexForeground === false) {
      if (!codexAbsent.has(id)) codexAbsent.set(id, nowMs());
    } else if (term.codexForeground === true || term.alive === false) {
      codexAbsent.delete(id);
    }
    return { ...term, sendInFlight: locked(run) && !ignoreLock, codexAbsentSince: codexAbsent.get(id) ?? null };
  }

  function pullView(identityKey, prKey, tracked = null) {
    const entries = tracked ?? store.getTracked(identityKey);
    const base = isObject(entries?.[prKey]?.pull) ? entries[prKey].pull : {};
    return { ...base, ...(pulls.get(prKey) || {}) };
  }

  function liveOlderIds(run) {
    return new Set((Array.isArray(run.previousTerminalIds) ? run.previousTerminalIds : []).filter(sessionAlive));
  }

  // The viewer's latest substantive review of the run's PR, read the way the
  // queue reads it (this process's reviews for the verified account, else the
  // tracked entry's persisted evidence, so it holds across a restart and
  // before the first verification). A review posted outside the verdict
  // buttons during the current turn settles the run ('posted').
  function viewerReviewFor(run, tracked = null) {
    if (!run) return null;
    const entries = tracked ?? store.getTracked(run.identityKey);
    const current = Boolean(identity) && run.identityKey === keyFor(identity);
    const reviews = current ? reviewsByKey.get(run.prKey) : undefined;
    return viewerReviewEvidence(reviews, entries?.[run.prKey], current ? identity.id : null).myReview;
  }

  // The id of the review the viewer already had when the app starts a turn:
  // a review posted outside the buttons settles only a turn it was posted in,
  // so the review known at a re-review or restart never settles that turn.
  function priorReviewFields(run) {
    const id = viewerReviewFor(run)?.id;
    return Number.isSafeInteger(id) ? { priorReviewId: id } : {};
  }

  function runView(run, { ignoreLock = false, tracked = null } = {}) {
    return deriveRunState(run, termFor(run, { ignoreLock }), pullView(run.identityKey, run.prKey, tracked), nowMs(), {
      liveTerminalIds: liveOlderIds(run), myReview: viewerReviewFor(run, tracked),
    });
  }

  // Persist a run with its legacy `state` kept in the old enum (rollback).
  function persist(next) {
    const state = legacyRunState(runView(next, { ignoreLock: true }).state);
    return saveRun({ ...next, state });
  }

  function mergePull(key, incoming) {
    if (!isObject(incoming)) return;
    const exact = Boolean(incoming.detailAt);
    const next = { ...(pulls.get(key) || {}) };
    for (const [field, value] of Object.entries(incoming)) {
      if (value === undefined) continue;
      // A search row carries no shas/refs/reviewers; it never erases a detail's.
      if (!exact && (value === null || value === "")) continue;
      next[field] = value;
    }
    pulls.set(key, next);
  }

  function forgetPull(key) {
    pulls.delete(key);
    reviewsByKey.delete(key);
    compareByKey.delete(key);
    detailFailures.delete(key);
  }

  function clearCaches() {
    pulls.clear();
    reviewsByKey.clear();
    compareByKey.clear();
    detailFailures.clear();
  }

  function cancelReady(runId) {
    const pending = readyTimers.get(runId);
    if (pending) clearTimeout(pending.timer);
    readyTimers.delete(runId);
  }

  function clearReadback(runId) {
    const timer = readbackTimers.get(runId);
    if (timer) clearTimeout(timer);
    readbackTimers.delete(runId);
  }

  function remember(key, fingerprint, produce) {
    const known = memo.get(key);
    if (known) {
      if (known.fingerprint !== fingerprint) throw invalidRequest("That request id was already used for a different request.");
      return known.promise;
    }
    const promise = Promise.resolve().then(produce);
    memo.set(key, { fingerprint, promise });
    promise.catch(() => { if (memo.get(key)?.promise === promise) memo.delete(key); });
    while (memo.size > MEMO_CAP) memo.delete(memo.keys().next().value);
    return promise;
  }

  // --- identity and settings ---------------------------------------------

  function accountOf(value) {
    return { id: String(value.id), login: String(value.login), host: "github.com" };
  }

  function ghFailure(error) {
    if (error?.code === "github_auth_required") return fail(409, "not-connected");
    const message = typeof error?.message === "string" && error.code?.startsWith?.("github_") ? error.message : undefined;
    return fail(502, "gh-error", message ? { message } : {});
  }

  // The account a launch acts as: GitHub's current one, which must still be
  // the account the queue shows (an identity change is re-verified first).
  async function actingIdentity() {
    let account;
    try { account = accountOf(await github.identity()); } catch (error) { throw ghFailure(error); }
    if (identity && account.id !== identity.id) {
      try { account = accountOf(await github.identity({ force: true })); } catch (error) { throw ghFailure(error); }
      if (account.id !== identity.id) throw fail(409, "identity-changed");
    }
    if (!identity) {
      identity = account;
      connected = true;
    }
    return identity;
  }

  async function mappedDir(repository) {
    const mapping = store.getSettings().repositories.find((entry) => entry.repository === repository);
    try {
      return assertPathAllowed(await checkout.repositoryDir(mapping?.path, repository));
    } catch (error) {
      const friendly = typeof error?.code === "string" && error.code.startsWith("repository_") ? error.message : undefined;
      throw fail(409, "repository-unmapped", friendly ? { message: friendly } : {});
    }
  }

  async function refreshAgentPreview() {
    if (!featureEnabled || stopped) return;
    const epoch = ++previewEpoch;
    const settings = store.getSettings();
    let resolved = {};
    try {
      resolved = await resolveAgentSettings(settings, { cwd: settings.repositories[0]?.path, fresh: true });
    } catch { resolved = {}; }
    if (epoch !== previewEpoch || stopped) return;
    agentPreview = effectiveSettings(settings, isObject(resolved) ? resolved : {});
  }

  function agentSummary(settings) {
    const preview = agentPreview?.provider === settings.provider ? agentPreview : null;
    const model = preview?.model || settings.model || null;
    const effort = preview?.effort || settings.effort || null;
    const sandboxed = settings.provider === "codex" && codexPermission === "sandbox";
    return {
      provider: settings.provider,
      model: model ? model.slice(0, 128) : null,
      effort: effort ? effort.slice(0, 32) : null,
      // Only Codex's launch permission is the server's; Claude and Cursor get
      // no permission flag (agent-launch.js) and keep this label as before.
      access: sandboxed ? "workspace-write" : "full",
      approvals: sandboxed ? "on-request" : "never",
      folderLabel: path.basename(settings.repositories[0]?.path || "").slice(0, 200),
    };
  }

  function dndFields() {
    let state = null;
    try { state = getDndState?.() ?? null; } catch { state = null; }
    const epoch = typeof state?.epoch === "string" && state.epoch && state.epoch.length <= 200 ? state.epoch : "reviews";
    const revision = Number.isSafeInteger(state?.revision) && state.revision >= 0 ? state.revision : 0;
    const through = state?.suppressedThrough;
    const suppressedThrough = isObject(through) && typeof through.epoch === "string" && through.epoch && through.epoch.length <= 200 &&
      Number.isSafeInteger(through.revision) && through.revision >= 0 ? { epoch: through.epoch, revision: through.revision } : null;
    return { dnd: state?.enabled === true, dndEpoch: epoch, dndRevision: revision, dndSuppressedThrough: suppressedThrough };
  }

  // --- the queue -----------------------------------------------------------

  function queueInputs() {
    const identityKey = keyFor(identity);
    const tracked = store.getTracked(identityKey);
    const runsByKey = {};
    const termByRunId = new Map();
    const liveTerminalIds = new Set();
    for (const [prKey, run] of Object.entries(store.currentRunsByPr(identityKey))) {
      const term = termFor(run);
      const live = Boolean(term && term.alive !== false && !term.exited);
      // An untracked (dropped) PR's run never resurrects it as a card, unless
      // its session is still open.
      if (!tracked[prKey] && !(live && run.phase !== "closed")) continue;
      runsByKey[prKey] = run;
      if (term) termByRunId.set(run.id, term);
      for (const id of liveOlderIds(run)) liveTerminalIds.add(id);
    }
    const visiblePulls = new Map([...pulls].filter(([key]) => tracked[key] || runsByKey[key]));
    return {
      identityKey, tracked, runsByKey,
      input: {
        tracked, pulls: visiblePulls, reviewsByKey, compareByKey, runsByKey, termByRunId,
        me: { id: identity.id, login: identity.login }, now: nowMs(), skipped: store.getSkipped(identityKey),
        dnd: dndFields().dnd, liveTerminalIds,
      },
    };
  }

  function buildQueue() {
    return deriveQueue(queueInputs().input);
  }

  function activeCount(identityKey, excludeRunId) {
    const tracked = store.getTracked(identityKey);
    let active = 0;
    for (const run of Object.values(store.currentRunsByPr(identityKey))) {
      if (run.id === excludeRunId || run.phase === "closed") continue;
      const state = runView(run, { tracked }).state;
      if (state === "launching" || state === "reviewing") active++;
    }
    return active;
  }

  function assertConcurrency(identityKey, excludeRunId = null) {
    if (activeCount(identityKey, excludeRunId) >= CONCURRENCY_LIMIT) throw fail(409, "concurrency-limit", { limit: CONCURRENCY_LIMIT });
  }

  function snapshot() {
    const shown = shownPollError();
    const settings = store.getSettings();
    const preferences = store.getPreferences();
    const result = {
      enabled: featureEnabled,
      connected: featureEnabled && connected && Boolean(identity),
      identity: featureEnabled && identity ? { id: identity.id, login: identity.login } : null,
      updatedAt: featureEnabled ? updatedAt : null,
      refreshing: featureEnabled && Boolean(pollPromise),
      stale: featureEnabled && Boolean(shown) && updatedAt != null,
      error: featureEnabled && shown ? { ...shown } : null,
      // Never a bare "Nothing needs you" over a quiet failure before the queue was ever read (no account
      // yet, or the account read but not the search): keep the skeleton; persisted cards still render.
      loading: featureEnabled && (loading || (Boolean(pollError) && !shown && updatedAt == null)),
      settings: {
        provider: settings.provider, model: settings.model, effort: settings.effort, prompt: settings.prompt,
        repositories: settings.repositories.map(({ repository, path: dir }) => ({ repository, path: dir })),
      },
      preferences: {
        verdictPhrases: { ...preferences.verdictPhrases },
        addOns: preferences.addOns.map(({ id, label, text }) => ({ id, label, text })),
      },
      agent: agentSummary(settings),
      counts: Object.fromEntries(SECTION_ORDER.map((section) => [section, 0])),
      preview: null,
      sectionOrder: [...SECTION_ORDER],
      cards: [],
      stacks: [],
      ignored: [],
      concurrency: { limit: CONCURRENCY_LIMIT, active: 0 },
      ...dndFields(),
    };
    if (!featureEnabled || !identity) return result;
    const queue = buildQueue();
    return {
      ...result, counts: queue.counts, preview: queue.preview, cards: queue.cards, stacks: queue.stacks, ignored: queue.ignored,
      concurrency: queue.concurrency,
    };
  }

  // --- polling -------------------------------------------------------------

  // A lone transient failure (a wake before Wi-Fi is back, one dropped
  // connection) stays quiet until a second poll in a row fails; anything
  // non-transient (signed out, rate limit, SSO, 404, x509) and any forced
  // refresh shows at once. The footer's "Updated Nm ago" still ages meanwhile.
  function shownPollError() {
    return pollError && (!pollErrorTransient || failedPolls >= ERROR_AFTER_POLLS) ? pollError : null;
  }

  function snapshotError(error) {
    const raw = error?.code;
    const code = SNAPSHOT_ERROR_CODES.has(raw) ? raw : typeof raw === "string" && raw.startsWith("github_") ? "github_unavailable" : "unknown";
    const text = typeof error?.message === "string" ? error.message.trim() : "";
    const message = code !== "unknown" && text ? text.slice(0, 500) : "Reviews could not read GitHub. Try again.";
    return { code, message };
  }

  // GitHub's current account; a change is re-read before it is accepted, and
  // an accepted change forgets the previous account's caches.
  async function verifyIdentity() {
    let account;
    // A flaky re-verify (10-min cache expired mid-outage) keeps the verified account for this poll only;
    // launches still re-read it (actingIdentity); auth or any non-transient failure still throws.
    try { account = accountOf(await github.identity()); } catch (error) { if (identity && error?.transient === true) account = identity; else throw error; }
    if (identity && account.id !== identity.id) account = accountOf(await github.identity({ force: true }));
    if (identity && account.id !== identity.id) {
      clearCaches();
      for (const runId of [...readyTimers.keys()]) cancelReady(runId);
    }
    identity = account;
    const identityKey = keyFor(account);
    if (clearedFor !== identityKey) {
      clearedFor = identityKey;
      clearOtherAccounts(identityKey);
    }
    return account;
  }

  // An accepted account (the first verified one, or a change) resolves every
  // reviews card another account's run may still hold. Only runs that ever
  // carried a card: each resolve also recalls a native notification.
  function clearOtherAccounts(identityKey) {
    for (const run of store.listRuns()) {
      if (run.identityKey === identityKey || run.supersededBy || run.phase === "closed") continue;
      if (!(Number(run.notifiedTs) > 0) && !(Number(run.askingTs) > 0)) continue;
      cancelReady(run.id);
      safeResolve(run.id, "cleared");
    }
  }

  // What the reviewer last saw: the run's reviewed head (a ready session) or
  // the head the latest verdict/review applied to (a re-request).
  function compareBase(run, items, meId) {
    if (run && run.phase !== "closed" && !run.verdict) return shaOrNull(run.reviewedSha) ?? shaOrNull(run.headSha);
    return shaOrNull(run?.verdict?.headSha) ?? reviewEvidence(items, meId).myReview?.commitId ?? shaOrNull(run?.reviewedSha);
  }

  // The review evidence a tracked entry keeps across restarts (the reviews
  // cache is memory-only). Only a complete list proves the viewer has no
  // review; a partial one keeps the known review unless it shows a newer one
  // (and still records that the evidence was read, so it is not re-queued).
  function reviewPatch(reviews, meId, entry) {
    const items = Array.isArray(reviews?.items) ? reviews.items : [];
    const { myReview, approvals } = reviewEvidence(items, meId);
    if (reviews?.incomplete !== true) return { myReview, approvals, reviewsCheckedAt: nowIso() };
    const known = isObject(entry?.myReview) ? entry.myReview : null;
    const newer = myReview && (msOf(known?.submittedAt) == null || msOf(myReview.submittedAt) > msOf(known.submittedAt));
    // A partial list may miss a later change request: keep the known approvals.
    return { myReview: newer ? myReview : known, approvals: Array.isArray(entry?.approvals) ? entry.approvals : [] };
  }

  function rethrowIfFatal(error) {
    if (error?.code === "github_auth_required" || error?.code === "github_rate_limited") throw error;
  }

  async function fetchDetail(key, account, entry, run) {
    const parts = parseKey(key);
    if (!parts) return null;
    const { repository, number } = parts;
    const pull = await github.getPullRequest({ repository, number });
    if (stopped) return null;
    mergePull(key, pull);
    let reviews;
    // A failed read must not leave an older list standing in for the fresh
    // detail (it would read as proof of no review): the queue falls back to
    // the persisted evidence instead.
    try { reviews = await github.listReviews({ repository, number, viewerId: account.id }); } catch (error) { reviewsByKey.delete(key); throw error; }
    if (stopped) return null;
    reviewsByKey.set(key, Array.isArray(reviews?.items) ? reviews.items : []);
    const patch = {
      lastCheckedAt: nowIso(), detailAt: isoOf(pull.detailAt) ?? nowIso(), detailUpdatedAt: isoOf(pull.updatedAt),
      ...reviewPatch(reviews, account.id, entry),
    };
    const base = compareBase(run, reviewsByKey.get(key), account.id);
    const head = shaOrNull(pull.headSha);
    const cached = compareByKey.get(key);
    if (base && head && base !== head && !(cached && cached.base === base && cached.head === head)) {
      try { compareByKey.set(key, await github.compareCommits({ repository, base, head })); } catch (error) { rethrowIfFatal(error); }
    }
    // Kept with the entry so a restart still knows the delta (the queue only
    // uses a comparison whose base and head match).
    const compare = compareByKey.get(key);
    if (isObject(compare) && compare.head === head) {
      patch.compare = { base: compare.base, head: compare.head, aheadBy: compare.aheadBy, status: compare.status };
    }
    let requester = null;
    if (entry && !entry.requesterChecked && entry.lastRequestedAt && !(entry.absentPolls > 0)) {
      try {
        requester = await github.reviewRequester({ repository, number, meId: account.id });
        patch.requestedBy = requester?.login ?? null;
        patch.requestedAt = isoOf(requester?.requestedAt);
        patch.requesterChecked = true;
      } catch (error) { rethrowIfFatal(error); }
    }
    // An ignored request: a fresh detail that no longer lists you marks it
    // lapsed; one that lists you again after that is a new request, so the
    // ignore is over (performPoll's search sighting does the same). A remove
    // and re-add between two polls never shows a detail without you, so a
    // detail that still lists you also asks the timeline: a request for you
    // newer than the ignore is a new one.
    if (entry?.ignoredAt) {
      const listsMe = listsViewer(pull, account);
      const ignoredAtMs = msOf(entry.ignoredAt);
      const clear = { ignoredAt: null, requestLapsedAt: null };
      if (listsMe === false) patch.requestLapsedAt = nowIso();
      else if (listsMe === true && (msOf(entry.requestLapsedAt) ?? -Infinity) >= ignoredAtMs) Object.assign(patch, clear);
      else {
        try {
          requester ??= await github.reviewRequester({ repository, number, meId: account.id });
          if ((msOf(requester?.requestedAt) ?? -Infinity) > ignoredAtMs) {
            Object.assign(patch, clear, { requestedBy: requester.login, requestedAt: isoOf(requester.requestedAt), requesterChecked: true });
          }
        } catch (error) { rethrowIfFatal(error); }
      }
    }
    patch.pull = liteOf(pulls.get(key));
    return patch;
  }

  // How long a PR outside the search goes between detail reads (null: never).
  // Merged is final; the queue drops it on its own clock. A review session
  // keeps 5 min (the approve gate and a re-review's commit note read the
  // head), and so does a closed PR's last hour before the queue drops it (a
  // reopen is seen first).
  function recheckInterval(entry, run) {
    const pull = entry?.pull;
    if (pull?.state === "merged") return null;
    if (run && run.phase !== "closed") return RECHECK_MS;
    if (pull?.state === "closed") {
      // A hibernated session keeps the card (and its Restore) a day past the hibernation.
      const closedAt = msOf(pull.closedAt) == null ? null : Math.max(msOf(pull.closedAt), msOf(run?.hibernated?.at) ?? -Infinity);
      const dropsAt = closedAt == null ? null : closedAt + QUEUE_TIMINGS.closedRetentionMs;
      return dropsAt != null && nowMs() >= dropsAt - CLOSED_RECHECK_MS ? RECHECK_MS : CLOSED_RECHECK_MS;
    }
    const updatedAt = msOf(pull?.updatedAt);
    return updatedAt != null && nowMs() - updatedAt > QUIET_AFTER_MS ? QUIET_RECHECK_MS : RECHECK_MS;
  }

  // A PR whose last detail read failed waits out its backoff, unless GitHub
  // shows it changed since (`changedAtMs`: its search updatedAt).
  function detailBackingOff(key, changedAtMs = null) {
    const failed = detailFailures.get(key);
    if (!failed || (changedAtMs != null && changedAtMs > failed.at)) return false;
    return nowMs() - failed.at < Math.min(DETAIL_RETRY_MS * 2 ** (failed.count - 1), DETAIL_RETRY_MAX_MS);
  }

  // A PR you reviewed under searchLagMs ago that the search still lists, with
  // no detail since that review listing you: until then the queue needs
  // pulls/{n} to tell a re-request from the index lagging behind the review.
  function reRequestUnconfirmed(key, entry, run, account) {
    const reviewedAt = Math.max(
      msOf(viewerReviewEvidence(reviewsByKey.get(key), entry, account.id).myReview?.submittedAt) ?? -Infinity,
      msOf(run?.verdict?.readback?.review?.submittedAt) ?? -Infinity,
    );
    if (!Number.isFinite(reviewedAt) || nowMs() >= reviewedAt + QUEUE_TIMINGS.searchLagMs) return false;
    const detail = pulls.get(key) ?? entry?.pull;
    return !(listsViewer(detail, account) === true && (msOf(detail?.detailAt) ?? -Infinity) >= reviewedAt + QUEUE_TIMINGS.requestAnswerSlackMs);
  }

  // Up to the per-poll budget: posting readbacks (for POSTING_READ_WINDOW_MS
  // after the send, while the session is open), then PRs that just left the
  // search (their stale detail may still list the viewer), then entries an
  // older server left without a head (a restart's damage) or without review
  // evidence or approvals (read before they were kept), then PRs whose search updatedAt
  // moved, then never-fetched ones, then searched PRs you reviewed whose
  // request no detail since has confirmed (reRequestUnconfirmed: each poll for
  // searchLagMs after the review), then the un-requested ones due a recheck
  // (recheckInterval; oldest first). A PR whose last detail read failed is
  // retried before its backoff ends only for a posting readback, on the one
  // poll it leaves the search, or once its search updatedAt moves past the
  // failure.
  function detailCandidates(tracked, runs, searched, leftSearch, account) {
    const order = [];
    const seen = new Set();
    const add = (key, { retry = false, changedAtMs = null } = {}) => {
      if (tracked[key] && !seen.has(key) && (retry || !detailBackingOff(key, changedAtMs))) { seen.add(key); order.push(key); }
    };
    for (const run of Object.values(runs)) {
      const sentAt = msOf(run.verdict?.sentAt);
      if (run.verdict?.readback?.status === "posting" && run.phase !== "closed" && sentAt != null && nowMs() - sentAt < POSTING_READ_WINDOW_MS) {
        add(run.prKey, { retry: true });
      }
    }
    for (const key of leftSearch) add(key, { retry: true });
    for (const [key, entry] of Object.entries(tracked)) {
      if (entry.lastCheckedAt && (!shaOrNull(entry.pull?.headSha) || !Object.hasOwn(entry, "myReview") || !Object.hasOwn(entry, "approvals"))) add(key);
    }
    for (const [key, updatedAtIso] of searched) {
      const entry = tracked[key];
      if (entry?.lastCheckedAt && updatedAtIso && entry.detailUpdatedAt !== updatedAtIso) add(key, { changedAtMs: msOf(updatedAtIso) });
    }
    for (const key of Object.keys(tracked)) if (!tracked[key].lastCheckedAt) add(key);
    [...searched.keys()].filter((key) => reRequestUnconfirmed(key, tracked[key], runs[key], account)).forEach((key) => add(key));
    const stale = Object.keys(tracked)
      .filter((key) => {
        if (searched.has(key)) return false;
        const interval = recheckInterval(tracked[key], runs[key]);
        return interval != null && (msOf(tracked[key].lastCheckedAt) ?? 0) <= nowMs() - interval;
      })
      .sort((a, b) => (msOf(tracked[a].lastCheckedAt) ?? 0) - (msOf(tracked[b].lastCheckedAt) ?? 0));
    for (const key of stale) add(key);
    return order.slice(0, pollCount === 0 ? FIRST_DETAIL_BUDGET : DETAIL_BUDGET);
  }

  function applyReadback(runId, items) {
    const run = store.getRun(runId);
    const status = run?.verdict?.readback?.status;
    if (!run || !identity || !["posting", "posting-late", "disagrees"].includes(status)) return;
    const result = evaluateReadback(run.verdict, items, identity.id, nowMs());
    if (result.status !== "matched" && result.status !== "disagrees") return;
    if (status === result.status && run.verdict.readback.review?.id === result.review?.id) return;
    persist({ ...run, verdict: { ...run.verdict, readback: { status: result.status, review: result.review, checkedAt: nowIso() } } });
    if (result.status === "matched") clearReadback(runId);
  }

  async function performPoll(ctx) {
    try {
      const account = await verifyIdentity();
      // A sighting is stamped when the search began (like a detail's
      // detailAt): a review submitted while it ran may already have answered it.
      const at = nowIso();
      const listed = await github.listRequested({ identity: account });
      if (stopped) return;
      const identityKey = keyFor(account);
      let tracked = store.getTracked(identityKey);
      // The pulls and compare caches are memory-only: seed them from the
      // persisted copies so a search row (no shas, refs or reviewers) never
      // shrinks a detail's after a restart, and the commit delta survives.
      for (const [key, entry] of Object.entries(tracked)) {
        if (!pulls.has(key) && isObject(entry.pull)) pulls.set(key, { ...entry.pull });
        if (!compareByKey.has(key) && isObject(entry.compare)) compareByKey.set(key, { ...entry.compare });
      }
      const searched = new Map();
      const leftSearch = new Set();
      const updates = {};
      for (const item of Array.isArray(listed?.items) ? listed.items : []) {
        if (!isObject(item) || typeof item.key !== "string" || !PR_KEY.test(item.key)) continue;
        searched.set(item.key, isoOf(item.updatedAt));
        mergePull(item.key, item);
        updates[item.key] = { firstRequestedAt: at, lastRequestedAt: at, absentPolls: 0, pull: liteOf(pulls.get(item.key)) };
        // Back in the search after the ignored request lapsed (a detail since the
        // ignore no longer listed you, and a complete poll missed it): a new
        // request, so the ignore is over. A search miss alone proves nothing.
        const previous = tracked[item.key];
        if (previous?.ignoredAt && previous.absentPolls > 0 && (msOf(previous.requestLapsedAt) ?? -Infinity) >= msOf(previous.ignoredAt)) {
          Object.assign(updates[item.key], { ignoredAt: null, requestLapsedAt: null });
        }
      }
      // Only a COMPLETE search proves absence (A9); a failed or partial read
      // never moves a PR toward being dropped.
      if (listed && listed.incomplete === false) {
        for (const [key, entry] of Object.entries(tracked)) {
          if (searched.has(key)) continue;
          const absentPolls = Number(entry.absentPolls) || 0;
          updates[key] = { absentPolls: absentPolls + 1 };
          if (absentPolls === 0) leftSearch.add(key);
        }
      }
      if (Object.keys(updates).length) tracked = store.upsertTracked(identityKey, updates);

      const runs = store.currentRunsByPr(identityKey);
      const patches = {};
      await mapLimit(detailCandidates(tracked, runs, searched, leftSearch, account), DETAIL_CONCURRENCY, async (key) => {
        try {
          const patch = await fetchDetail(key, account, tracked[key], runs[key]);
          if (patch) { patches[key] = patch; detailFailures.delete(key); }
        } catch (error) {
          rethrowIfFatal(error);
          // A reviews read that stopped partway (`continues`) made progress: no backoff.
          if (error?.continues) detailFailures.delete(key);
          else detailFailures.set(key, { count: (detailFailures.get(key)?.count ?? 0) + 1, at: nowMs() });
          log_("warn", `could not read ${key}${readTrace(error)}: ${error?.message || error}`);
        }
      });
      if (stopped) return;
      const stillTracked = store.getTracked(identityKey);
      const kept = {};
      for (const [key, patch] of Object.entries(patches)) {
        if (!stillTracked[key]) continue;
        // An ignore or undo landed during the read: its ignore fields win.
        if (stillTracked[key].ignoredAt !== tracked[key]?.ignoredAt) { delete patch.ignoredAt; delete patch.requestLapsedAt; }
        kept[key] = patch;
      }
      if (Object.keys(kept).length) store.upsertTracked(identityKey, kept);

      for (const run of Object.values(runs)) {
        if (reviewsByKey.has(run.prKey) && patches[run.prKey]) applyReadback(run.id, reviewsByKey.get(run.prKey));
      }
      settlePostedRuns();
      const drops = buildQueue().drops || [];
      if (drops.length) {
        store.untrack(identityKey, drops.map((drop) => drop.key));
        for (const drop of drops) forgetPull(drop.key);
      }
      connected = true;
      if (failedPolls > 0) log_("warn", `poll recovered after ${failedPolls} failed poll${failedPolls === 1 ? "" : "s"}`);
      failedPolls = 0;
      pollErrorTransient = false;
      pollError = null;
      rateLimited = false;
      rateLimitedUntil = null;
      updatedAt = nowIso();
    } catch (error) {
      if (stopped) return;
      const sleptThrough = ctx.late || nowMs() - ctx.startedAt > MAX_FAILING_POLL_MS;
      const transient = error?.transient === true && !ctx.forced;
      const failed = snapshotError(error);
      if (failed.code === "github_auth_required") connected = false;
      rateLimited = failed.code === "github_rate_limited";
      rateLimitedUntil = rateLimited ? await rateLimitReset() : null;
      if (stopped) return;
      if (rateLimitedUntil != null) failed.resetAt = new Date(rateLimitedUntil).toISOString();
      failedPolls = sleptThrough ? 1 : failedPolls + 1; // failures from before a sleep never carry into a wake
      pollErrorTransient = transient;
      pollError = failed;
      const quiet = !shownPollError() ? " (not shown yet)" : "";
      log_("warn", `poll failed: ${failed.code}${readTrace(error)} · ${failedPolls} in a row${quiet}${sleptThrough ? " · after sleep" : ""}${failed.resetAt ? ` until ${failed.resetAt}` : ""}`);
    }
  }

  // When the bucket a rate-limited read hit refills: the latest reset among
  // the exhausted core and search buckets, or null when neither is empty (a
  // secondary limit) or the read fails.
  async function rateLimitReset() {
    if (typeof github.rateLimit !== "function") return null;
    try {
      const limits = await github.rateLimit();
      const resets = [limits?.core, limits?.search]
        .filter((bucket) => bucket?.remaining === 0)
        .map((bucket) => msOf(bucket.resetAt))
        .filter((ms) => ms != null);
      if (!resets.length) return null;
      return Math.min(Math.max(...resets, nowMs() + RATE_LIMIT_MIN_WAIT_MS), nowMs() + RATE_LIMIT_MAX_WAIT_MS);
    } catch (error) {
      log_("warn", `could not read the rate limit: ${error?.code || error?.message || error}`);
      return null;
    }
  }

  // While true no read reaches GitHub except the timed poll (a forced refresh,
  // a readback and the ready read all wait).
  function rateLimitActive() {
    return rateLimited && (rateLimitedUntil == null || nowMs() < rateLimitedUntil);
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (stopped || !featureEnabled || !started) return;
    let delay = refreshMs;
    if (rateLimited) delay = rateLimitedUntil == null ? RATE_LIMITED_POLL_MS : Math.max(rateLimitedUntil - nowMs(), 0) + RATE_LIMIT_SLACK_MS;
    const dueAt = nowMs() + delay;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runPoll({ dueAt });
    }, delay);
    pollTimer.unref?.();
  }

  // A running poll is shared (its flags win). `dueAt`: when a timed poll was
  // due, to spot one a sleep held; `forced`: a user's refresh, shown at once.
  function runPoll({ dueAt = null, forced = false } = {}) {
    if (pollPromise) return pollPromise;
    lastPollStartedAt = nowMs();
    const ctx = { startedAt: lastPollStartedAt, late: dueAt != null && lastPollStartedAt - dueAt > WAKE_GAP_MS, forced };
    pollPromise = performPoll(ctx).finally(() => {
      pollPromise = null;
      loading = false;
      pollCount++;
      schedulePoll();
    });
    return pollPromise;
  }

  async function refresh({ force = false } = {}) {
    assertEnabled();
    if (force && !pollPromise && !rateLimitActive() && nowMs() - lastPollStartedAt >= REFRESH_FLOOR_MS) void runPoll({ forced: true });
    if (pollPromise) await waitAtMost(pollPromise, REFRESH_WAIT_MS);
    return snapshot();
  }

  // --- readback ------------------------------------------------------------

  // One PR's reviews for the verified account (read-only), cached like a
  // poll's and kept on the tracked entry so a restart still knows them.
  // Resolves true once read; a failure is logged and resolves false.
  async function readViewerReviews(run, label = "reviews") {
    if (!identity || run.identityKey !== keyFor(identity) || rateLimitActive()) return false;
    const parts = parseKey(run.prKey);
    if (!parts) return false;
    try {
      const reviews = await github.listReviews({ ...parts, viewerId: identity.id });
      if (stopped || !identity || run.identityKey !== keyFor(identity)) return false;
      reviewsByKey.set(run.prKey, Array.isArray(reviews?.items) ? reviews.items : []);
      const entry = store.getTracked(run.identityKey)[run.prKey];
      if (entry) store.upsertTracked(run.identityKey, { [run.prKey]: reviewPatch(reviews, identity.id, entry) });
      return true;
    } catch (error) {
      log_("warn", `${label} for ${run.prKey} failed: ${error?.code || error?.message || error}${readTrace(error)}`);
      return false;
    }
  }

  async function checkReadback(runId) {
    const run = store.getRun(runId);
    if (!run || run.verdict?.readback?.status !== "posting" || !identity || run.identityKey !== keyFor(identity)) return;
    if (await readViewerReviews(run, "readback")) applyReadback(runId, reviewsByKey.get(run.prKey));
  }

  function scheduleReadback(runId, sentAtMs) {
    clearReadback(runId);
    if (stopped || !featureEnabled) return;
    const elapsed = nowMs() - sentAtMs;
    const offset = READBACK_OFFSETS_MS.find((value) => value > elapsed);
    if (offset == null) return;
    const timer = setTimeout(() => {
      readbackTimers.delete(runId);
      void checkReadback(runId).finally(() => {
        if (store.getRun(runId)?.verdict?.readback?.status === "posting") scheduleReadback(runId, sentAtMs);
      });
    }, offset - elapsed);
    timer.unref?.();
    readbackTimers.set(runId, timer);
  }

  // --- notifications -------------------------------------------------------

  function notificationPartial(run, type, ts, tracked = null) {
    const number = Number.isSafeInteger(run.number) ? run.number : parseKey(run.prKey)?.number;
    const title = pullView(run.identityKey, run.prKey, tracked).title || run.title || "";
    // A PR outside the first mapping names its repository ("analytics #41");
    // a bare number would read as the main repository's.
    const repository = parseKey(run.prKey)?.repository || "";
    const first = store.getSettings().repositories[0]?.repository;
    const repoName = repository && first && repository !== first ? `${repository.slice(repository.indexOf("/") + 1)} ` : "";
    return {
      localId: run.id,
      type,
      priority: "action",
      title: `${type === "review-ready" ? "Review ready" : "Codex is asking"} · ${repoName}#${number}`,
      body: String(title).slice(0, 1100),
      groupKey: `reviews:${run.id}`,
      ts: Math.floor(ts),
      deepLink: `#open=reviews:${run.id}`,
      raw: { runId: run.id, prKey: run.prKey, number, terminalId: UUID.test(run.terminalId || "") ? run.terminalId : null },
    };
  }

  // The reconcile floor: current asking/ready runs of the verified account,
  // with the same ts their live upsert used (stable → idempotent).
  function notificationPartials() {
    if (!featureEnabled || !identity) return [];
    const identityKey = keyFor(identity);
    const tracked = store.getTracked(identityKey);
    const partials = [];
    for (const run of Object.values(store.currentRunsByPr(identityKey))) {
      if (run.phase === "closed" || !Number.isSafeInteger(parseKey(run.prKey)?.number)) continue;
      const term = termFor(run);
      const view = deriveRunState(run, term, pullView(identityKey, run.prKey, tracked), nowMs(), { myReview: viewerReviewFor(run, tracked) });
      if (view.state === "asking" && Number.isFinite(term?.waitingAt) && term.waitingAt > 0) {
        partials.push(notificationPartial(run, "review-asking", term.waitingAt, tracked));
      } else if (view.state === "ready" && run.notifiedTurnSeq === lastTurn(run)?.seq && Number.isFinite(run.notifiedTs) && run.notifiedTs > 0) {
        partials.push(notificationPartial(run, "review-ready", run.notifiedTs, tracked));
      }
    }
    return partials;
  }

  // The ready timer's run, still due for this turn's announcement (null when
  // not: superseded, a newer turn, already announced, or Codex is busy again).
  function readyDue(runId, terminalId, seq) {
    if (stopped) return null;
    const run = store.getRun(runId);
    if (!run || run.phase === "closed" || run.supersededBy || run.terminalId !== terminalId) return null;
    const turn = lastTurn(run);
    if (!turn || turn.seq !== seq || !turn.endedAt || (Number(run.notifiedTurnSeq) || 0) >= seq) return null;
    const session = getTerminal(terminalId);
    let activity = null;
    try { activity = session ? terminalReviewState(session)?.activityState ?? null : null; } catch { activity = null; }
    if (!session || activity === "running" || activity === "waiting") return null;
    if (identity && !identityMatches(run)) return null;
    return msOf(turn.endedAt) == null ? null : run;
  }

  // Codex usually posts the viewer's review with gh just before its turn
  // ends, and the poll may not have read it yet: read the PR's reviews first
  // (bounded), so a turn that posted a review settles without a Review ready
  // toast. A timer callback, never the synchronous activity path.
  function fireReady(runId, terminalId, seq) {
    readyTimers.delete(runId);
    const run = readyDue(runId, terminalId, seq);
    if (!run) return;
    if (run.verdict || !identity || rateLimited) {
      announceReady(runId, terminalId, seq);
      return;
    }
    void waitAtMost(readViewerReviews(run), READY_REVIEWS_WAIT_MS)
      .finally(() => announceReady(runId, terminalId, seq));
  }

  function announceReady(runId, terminalId, seq) {
    const run = readyDue(runId, terminalId, seq);
    if (!run) return;
    const ts = msOf(lastTurn(run).endedAt);
    // A review the viewer already posted during this turn settled it: nothing
    // is ready for them, so the turn is marked announced without a toast.
    if (runView(run).state === "posted") {
      saveRun({ ...run, notifiedTurnSeq: seq, notifiedTs: null });
      return;
    }
    // Before the first verification the toast waits: the reconcile floor offers
    // this card (same ts) once the run's account is the verified one.
    if (identity) safeUpsert(notificationPartial(run, "review-ready", ts));
    saveRun({ ...run, notifiedTurnSeq: seq, notifiedTs: ts });
  }

  // A run settled by a review posted outside the verdict buttons behaves like
  // a matched verdict: its ready card resolves once (notifiedTs cleared, so the
  // reconcile floor never offers it again) and an unannounced finished turn is
  // marked announced, so neither a pending timer nor restoreNotifications
  // re-arms a ready toast. Idempotent; called after reviews are read and at
  // start.
  function settlePostedRuns() {
    for (const run of store.listRuns()) {
      if (run.supersededBy || run.phase === "closed" || run.verdict) continue;
      const turn = lastTurn(run);
      if (!turn) continue;
      const toasted = Number(run.notifiedTs) > 0 && run.notifiedTurnSeq === turn.seq;
      const unannounced = turn.kind !== "verdict" && (Number(run.notifiedTurnSeq) || 0) < turn.seq;
      if (!toasted && !unannounced) continue;
      let view;
      try { view = runView(run, { ignoreLock: true }); } catch { continue; }
      if (view.state !== "posted") continue;
      cancelReady(run.id);
      if (toasted) safeResolve(run.id, "superseded");
      try {
        saveRun({ ...run, ...(toasted ? { notifiedTs: null } : {}), ...(unannounced ? { notifiedTurnSeq: turn.seq } : {}) });
      } catch (error) {
        log_("warn", `could not record ${run.id}: ${error?.message || error}`);
      }
    }
  }

  function scheduleReady(run, seq) {
    cancelReady(run.id);
    if (stopped) return;
    const terminalId = run.terminalId;
    const timer = setTimeout(() => fireReady(run.id, terminalId, seq), READY_SETTLE_MS);
    timer.unref?.();
    readyTimers.set(run.id, { timer, terminalId, seq });
  }

  // Synchronous activity edge from the host (never on a GET, never awaited).
  // Records confirmation/completion of the current turn from the host's
  // non-input evidence stamps and emits the run's one notification. It never
  // writes to the terminal and never reads GitHub (or the ps memo).
  function onTerminalActivity(session, state, previousState) {
    if (!session || !ownsTerminal(session.id)) return;
    const run = runForTerminal(session.id);
    if (!run || run.phase === "closed") return;
    const turns = turnsOf(run);
    const turn = turns[turns.length - 1];
    if (!turn) return;
    const startedMs = msOf(turn.startedAt) ?? -Infinity;
    const busy = Number.isFinite(session.busyEvidenceAt) ? session.busyEvidenceAt : null;
    const waitingAt = Number.isFinite(session.waitingAt) ? session.waitingAt : null;
    const idle = Number.isFinite(session.idleEvidenceAt) ? session.idleEvidenceAt : null;
    let changed = false;
    let askingTs = Number.isFinite(run.askingTs) ? run.askingTs : null;
    const confirm = (at) => {
      if (!turn.confirmedAt && at != null && at >= startedMs) {
        turn.confirmedAt = new Date(at).toISOString();
        changed = true;
      }
    };
    // Leaving a wait retires its asking card (a ready card for this turn
    // carries a later ts, so it still reopens the entity).
    if (state !== "waiting" && (previousState === "waiting" || askingTs != null)) {
      if (state !== "running") safeResolve(run.id, "cleared");
      if (askingTs != null) { askingTs = null; changed = true; }
    }
    let legacy = null; // the legacy state to record (null keeps the run's)
    if (state === "running") {
      cancelReady(run.id);
      confirm(busy);
      // A turn that resumed working before it was announced is not done yet.
      if (turn.endedAt && turn.kind !== "verdict" && (Number(run.notifiedTurnSeq) || 0) < turn.seq) {
        turn.endedAt = null;
        turn.endState = null;
        changed = true;
      }
      safeResolve(run.id, "superseded");
      legacy = "running";
    } else if (state === "waiting") {
      cancelReady(run.id);
      confirm(waitingAt ?? busy);
      const askedAt = waitingAt ?? nowMs();
      if (askingTs !== askedAt) { askingTs = askedAt; changed = true; }
      if (identityMatches(run)) safeUpsert(notificationPartial(run, "review-asking", askedAt));
      legacy = "running";
    } else if (state === "finished" && idle != null && idle >= startedMs) {
      // Completion needs proof newer than this turn's start (A4).
      confirm(busy != null && busy >= startedMs ? Math.min(busy, idle) : idle);
      const endedMs = msOf(turn.endedAt);
      if (endedMs == null || idle > endedMs) {
        turn.endedAt = new Date(idle).toISOString();
        turn.endState = "finished";
        changed = true;
      }
      const posting = turn.kind === "verdict" && ["posting", "posting-late"].includes(run.verdict?.readback?.status);
      legacy = posting ? "running" : "finished";
      if (turn.kind !== "verdict" && (Number(run.notifiedTurnSeq) || 0) < turn.seq) scheduleReady(run, turn.seq);
    }
    if (!changed) return;
    try {
      saveRun({
        ...run, turns, ...reviewedFields(turn), askingTs, ...(legacy ? { state: legacy } : {}),
        ...(legacy === "finished" ? { finishedAt: turn.endedAt } : {}),
      });
    } catch (error) {
      log_("error", `could not record activity for ${run.id}: ${error?.message || error}`);
    }
  }

  // --- request parsing and replay -----------------------------------------

  function knownKeys(body, keys) {
    if (!isObject(body)) throw invalidRequest();
    const unknown = Object.keys(body).find((key) => !keys.includes(key));
    if (unknown) throw invalidRequest(`Unexpected field ${unknown.slice(0, 60)}.`);
  }

  function requestIdOf(body) {
    if (typeof body.clientRequestId !== "string" || !REQUEST_ID.test(body.clientRequestId)) throw invalidRequest("A clientRequestId is required.");
    return body.clientRequestId;
  }

  function addOnIdsOf(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 12 || value.some((id) => typeof id !== "string")) throw invalidRequest("addOnIds must be a list of add-on ids.");
    const known = new Set(store.getPreferences().addOns.map((addOn) => addOn.id));
    if (value.some((id) => !known.has(id))) throw invalidRequest("Unknown add-on.");
    return [...new Set(value)];
  }

  function addOnTexts(ids) {
    const addOns = store.getPreferences().addOns;
    return ids.map((id) => addOns.find((addOn) => addOn.id === id)?.text).filter(Boolean);
  }

  function requestRecord(clientRequestId, op, status, fingerprint, extra = {}) {
    return { id: clientRequestId, op, status, fingerprint, at: nowIso(), ...extra };
  }

  function withRequest(run, record) {
    const previous = Array.isArray(run.clientRequests) ? run.clientRequests.filter((item) => item?.id !== record.id) : [];
    return [...previous, record].slice(-20);
  }

  function replayResult(run, record) {
    const body = { run: runView(run) };
    if (record.op === "start") body.reused = record.reused === true;
    return { status: record.status, body };
  }

  // A repeated clientRequestId with the same body returns the original result
  // (with the run's current view); a different body is a client bug.
  function replayFor(runs, clientRequestId, fingerprint) {
    for (const run of runs) {
      const record = (Array.isArray(run?.clientRequests) ? run.clientRequests : []).find((item) => item?.id === clientRequestId);
      if (!record) continue;
      if (record.fingerprint !== fingerprint) throw invalidRequest("That request id was already used for a different request.");
      return replayResult(run, record);
    }
    return null;
  }

  function ownRun(id) {
    const run = typeof id === "string" && id.length <= 160 ? store.getRun(id) : null;
    if (!run || run.supersededBy || (identity && run.identityKey !== keyFor(identity))) throw fail(404, "not-found");
    return run;
  }

  function serialized(key, task) {
    const previous = starting.get(key) || Promise.resolve();
    const result = previous.then(task);
    const tail = result.then(() => {}, () => {});
    starting.set(key, tail);
    void tail.then(() => { if (starting.get(key) === tail) starting.delete(key); });
    return result;
  }

  // --- launch / restart -----------------------------------------------------

  function pullUrl(repository, number, pull) {
    const url = typeof pull?.url === "string" ? pull.url : "";
    return /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/i.test(url) ? url : `https://github.com/${repository}/pull/${number}`;
  }

  function launchPrompt(template, url, texts) {
    const prompt = template.replaceAll("{PR URL}", url).replaceAll("{url}", url);
    return texts.length ? `${prompt}\n\n${texts.join("\n")}` : prompt;
  }

  // The head a (re)launch reviews: a fresh pulls/{n} read, else the cached one
  // (a signed-out gh is not-connected; with nothing cached a required head is
  // a gh-error).
  async function freshHead(repository, number, prKey, { required }) {
    const cachedPull = () => (identity ? pullView(keyFor(identity), prKey) : { ...(pulls.get(prKey) || {}) });
    try {
      mergePull(prKey, await github.getPullRequest({ repository, number }));
    } catch (error) {
      if (error?.code === "github_auth_required") throw fail(409, "not-connected");
      log_("warn", `could not read ${prKey} before launch${readTrace(error)}: ${error?.code || error?.message || error}`);
      if (required && !shaOrNull(cachedPull().headSha)) throw ghFailure(error);
    }
    const pull = cachedPull();
    return { headSha: shaOrNull(pull.headSha), baseSha: shaOrNull(pull.baseSha), pull };
  }

  // A spawn that failed before registering its terminal: no zsh is the
  // host's 409 (terminal-host.js), anything else is ours.
  function spawnFailure(error) {
    return error?.code === "zsh-missing" ? fail(409, "zsh-missing") : fail(500, "internal", { message: "Could not start the review session." });
  }

  async function spawn(terminalId, cwd, settings, prompt) {
    owned.add(terminalId);
    pendingSpawns.add(terminalId);
    try {
      await createTerminalSession({
        id: terminalId, cwd, cols: 110, rows: 32, purpose: "review",
        initialAgentLaunch: { directory: launchDirectory, provider: settings.provider, model: settings.model, effort: settings.effort, codexPermission, prompt },
      });
    } finally {
      pendingSpawns.delete(terminalId);
    }
  }

  async function launchNew(input, prKey, account, clientRequestId, fingerprint, launchId) {
    const identityKey = keyFor(account);
    if (!store.getTracked(identityKey)[prKey]) throw fail(404, "not-tracked");
    const cwd = await mappedDir(input.repository);
    assertConcurrency(identityKey);
    const head = await freshHead(input.repository, input.number, prKey, { required: true });
    if (!head.headSha) throw fail(502, "gh-error");
    // Re-checked after the awaits: the account and the concurrency cap.
    if (!identity || identity.id !== account.id) throw fail(409, "identity-changed");
    assertConcurrency(identityKey);
    const settings = store.getSettings();
    const id = `review_${randomUUID()}`;
    const terminalId = launchId || randomUUID();
    const at = nowIso();
    const url = pullUrl(input.repository, input.number, head.pull);
    const prompt = launchPrompt(settings.prompt, url, addOnTexts(input.addOnIds));
    const record = {
      id, identityKey, prKey, repository: input.repository, number: input.number, url,
      title: String(head.pull?.title || "").slice(0, 1024), terminalId, workspaceId: null,
      preset: { provider: settings.provider, model: settings.model, effort: settings.effort, prompt: settings.prompt },
      prompt, createdAt: at, startedAt: at, finishedAt: null, headSha: head.headSha, baseSha: head.baseSha,
      clientRequestId, state: "running", error: null,
      phase: "active", cwd, reviewedSha: head.headSha, previousTerminalIds: [],
      turns: [{
        seq: 1, kind: "review", startedAt: at, confirmedAt: null, endedAt: null, endState: null, headSha: head.headSha,
        ...priorReviewFields({ identityKey, prKey }),
      }],
      verdict: null, verdictHistory: [], addOnIds: input.addOnIds, notifiedTurnSeq: 0, notifiedTs: null,
      sendWarning: null, closedAt: null, supersededBy: null,
      clientRequests: [requestRecord(clientRequestId, "start", 202, fingerprint, { reused: false })],
    };
    owned.add(terminalId);
    saveRun(record);
    try {
      await spawn(terminalId, cwd, settings, prompt);
    } catch (error) {
      log_("error", `could not start the review session for ${prKey}: ${error?.message || error}`);
      if (!getTerminal(terminalId)) {
        const current = store.getRun(id) || record;
        saveRun({
          ...current, state: "failed", error: String(error?.message || "Could not start the review session.").slice(0, 500),
          clientRequests: (current.clientRequests || []).filter((item) => item?.id !== clientRequestId),
        });
        throw spawnFailure(error);
      }
    }
    return { status: 202, body: { run: runView(store.getRun(id)), reused: false } };
  }

  // Restart in place: the same record gets a new terminal (spawned first, so
  // the registry is durable), a new review turn on the current head, and only
  // then is the old terminal closed.
  async function relaunch(run, { clientRequestId, fingerprint, op, addOnIds, launchId }) {
    if (locked(run)) throw fail(409, "send-in-progress");
    const parts = parseKey(run.prKey);
    const repository = typeof run.repository === "string" && REPOSITORY.test(run.repository) ? run.repository.toLowerCase() : parts?.repository;
    const number = Number.isSafeInteger(run.number) ? run.number : parts?.number;
    const cwd = await mappedDir(repository);
    const head = await freshHead(repository, number, run.prKey, { required: false });
    let current = store.getRun(run.id);
    if (!current || current.supersededBy) throw fail(404, "not-found");
    if (locked(current)) throw fail(409, "send-in-progress");
    assertConcurrency(current.identityKey, current.id);
    const settings = store.getSettings();
    const ids = addOnIds ?? (Array.isArray(current.addOnIds) ? current.addOnIds.filter((addOnId) => store.getPreferences().addOns.some((item) => item.id === addOnId)) : []);
    const oldTerminalId = typeof current.terminalId === "string" && current.terminalId ? current.terminalId : null;
    const terminalId = launchId || randomUUID();
    const at = nowIso();
    const headSha = head.headSha ?? shaOrNull(current.reviewedSha) ?? shaOrNull(current.headSha);
    const url = pullUrl(repository, number, head.pull?.url ? head.pull : current);
    const prompt = launchPrompt(settings.prompt, url, addOnTexts(ids));
    const turns = turnsOf(current);
    const seq = (turns[turns.length - 1]?.seq || turns.length) + 1;
    const previous = (Array.isArray(current.previousTerminalIds) ? current.previousTerminalIds : [])
      .filter((value) => value !== oldTerminalId && value !== terminalId);
    const history = Array.isArray(current.verdictHistory) ? current.verdictHistory : [];
    const next = {
      ...current,
      terminalId, cwd, prompt, url, addOnIds: ids, startedAt: at, finishedAt: null, error: null,
      preset: { provider: settings.provider, model: settings.model, effort: settings.effort, prompt: settings.prompt },
      previousTerminalIds: (oldTerminalId ? [...previous, oldTerminalId] : previous).slice(-20),
      turns: [...turns, { seq, kind: "review", startedAt: at, confirmedAt: null, endedAt: null, endState: null, headSha, ...priorReviewFields(current) }],
      verdict: null,
      verdictHistory: (current.verdict ? [...history, current.verdict] : history).slice(-20),
      reviewedSha: headSha, headSha: headSha ?? current.headSha ?? null,
      phase: "active", closedAt: null, hibernated: null, sendWarning: null, state: "running",
      clientRequests: withRequest(current, requestRecord(clientRequestId, op, 202, fingerprint, op === "start" ? { reused: false } : {})),
    };
    cancelReady(current.id);
    clearReadback(current.id);
    owned.add(terminalId);
    saveRun(next);
    try {
      await spawn(terminalId, cwd, settings, prompt);
    } catch (error) {
      log_("error", `could not restart the review session for ${current.prKey}: ${error?.message || error}`);
      if (!getTerminal(terminalId)) {
        saveRun(current);
        throw spawnFailure(error);
      }
    }
    if (oldTerminalId && sessionAlive(oldTerminalId)) {
      try { await closeTerminalSession(oldTerminalId); } catch (error) { log_("warn", `could not close the previous session: ${error?.message || error}`); }
    }
    if (oldTerminalId) codexAbsent.delete(oldTerminalId);
    safeResolve(current.id, "superseded");
    current = store.getRun(current.id);
    const body = { run: runView(current) };
    if (op === "start") body.reused = false;
    return { status: 202, body };
  }

  async function startRun(body, { userAction } = {}) {
    assertEnabled();
    knownKeys(body, ["repository", "number", "clientRequestId", "addOnIds"]);
    if (typeof body.repository !== "string" || !REPOSITORY.test(body.repository)) throw invalidRequest("repository must be owner/name.");
    if (!Number.isSafeInteger(body.number) || body.number < 1) throw invalidRequest("number must be a pull request number.");
    const clientRequestId = requestIdOf(body);
    const input = { repository: body.repository.toLowerCase(), number: body.number, addOnIds: addOnIdsOf(body.addOnIds) };
    const prKey = `${input.repository}#${input.number}`;
    const fingerprint = fingerprintOf("start", [prKey, input.addOnIds]);
    // Reserved at the handler's entry, while the click's token is live: the
    // spawn may come after slow gh reads and the per-PR queue.
    const launchId = reserveLaunchId ? reserveLaunchId(userAction) : null;
    return serialized(prKey, async () => {
      const account = await actingIdentity();
      const identityKey = keyFor(account);
      const replay = replayFor(store.listRunsByPr(identityKey)[prKey] || [], clientRequestId, fingerprint);
      if (replay) return replay;
      const current = store.currentRunFor(identityKey, prKey);
      if (current) {
        const view = runView(current);
        // A live shell Codex has left can't take the review: start afresh.
        if (view.live && !view.exited && current.phase !== "closed") {
          saveRun({ ...current, clientRequests: withRequest(current, requestRecord(clientRequestId, "start", 200, fingerprint, { reused: true })) });
          return { status: 200, body: { run: view, reused: true } };
        }
        return relaunch(current, { clientRequestId, fingerprint, op: "start", addOnIds: input.addOnIds, launchId });
      }
      return launchNew(input, prKey, account, clientRequestId, fingerprint, launchId);
    });
  }

  async function restartRun(id, body, { userAction } = {}) {
    assertEnabled();
    knownKeys(body, ["clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    const run = ownRun(id);
    const fingerprint = fingerprintOf("restart", []);
    const replay = replayFor([run], clientRequestId, fingerprint);
    if (replay) return replay;
    if (locked(run)) throw fail(409, "send-in-progress");
    // A restart re-reads the head; a signed-out gh (or no verified account yet)
    // cannot.
    if (!identity || pollError?.code === "github_auth_required") throw fail(409, "not-connected");
    const launchId = reserveLaunchId ? reserveLaunchId(userAction) : null;
    return serialized(run.prKey, async () => {
      const current = ownRun(id);
      const again = replayFor([current], clientRequestId, fingerprint);
      if (again) return again;
      return relaunch(current, { clientRequestId, fingerprint, op: "restart", launchId });
    });
  }

  // --- sending a phrase -----------------------------------------------------

  function gate(run, kind, force) {
    const view = runView(run, { ignoreLock: true });
    if (view.sendBlockedReason) throw fail(409, view.sendBlockedReason);
    if (APPROVE_KINDS.has(kind)) {
      if (view.approveBlockedReason === "nothing-to-approve") throw fail(409, "nothing-to-approve");
      if (view.approveBlockedReason === "head-moved" && !force) throw fail(409, "head-moved");
    }
    return view;
  }

  function phraseFor(run, kind, addOnIds, reviewedSha) {
    const preferences = store.getPreferences();
    let phrase = String(preferences.verdictPhrases?.[kind] ?? "");
    if (kind === "reReview") {
      const pull = pullView(run.identityKey, run.prKey);
      const reviewed = shaOrNull(reviewedSha) ?? shaOrNull(run.reviewedSha);
      const head = shaOrNull(pull.headSha);
      const compare = compareByKey.get(run.prKey);
      const newCommits = compare && compare.base === reviewed && compare.head === head && Number.isSafeInteger(compare.aheadBy) ? compare.aheadBy : null;
      phrase += reReviewSuffix(reviewed, head, newCommits);
      const texts = addOnTexts(addOnIds);
      if (texts.length) phrase += ` ${texts.join(" ")}`;
    }
    // Re-validated at send time: no C0/DEL can break out of the bracketed paste.
    try { return validatePhrase(phrase, { max: 8000, field: kind }); } catch { throw fail(409, "invalid-phrase"); }
  }

  // Background confirmation (A3): evidence newer than the Enter within 6 s
  // confirms the turn; otherwise the run carries sendWarning (readback still
  // runs). The send mutex is held until this settles.
  async function confirmSend(runId, terminalId, sentAtMs) {
    while (!stopped) {
      const run = store.getRun(runId);
      if (!run || run.terminalId !== terminalId) return;
      const turn = lastTurn(run);
      if (msOf(turn?.startedAt) !== sentAtMs) return;
      const evidence = currentTurnEvidence(run, termFor(run, { ignoreLock: true }));
      if (evidence.confirmedAt != null) {
        if (!turn.confirmedAt) {
          const turns = turnsOf(run);
          turns[turns.length - 1].confirmedAt = new Date(evidence.confirmedAt).toISOString();
          persist({ ...run, turns, ...reviewedFields(turns[turns.length - 1]), sendWarning: null });
        }
        return;
      }
      if (nowMs() >= sentAtMs + CONFIRM_WINDOW_MS) {
        persist({ ...run, sendWarning: SEND_WARNING });
        return;
      }
      await delay(CONFIRM_POLL_MS);
    }
  }

  // What a send's `force` overrides, each from a user's click: `true` (an old
  // client's Approve anyway) or "head-moved" passes the head-moved gate,
  // "composer" a composer-unknown screen (Send anyway); a list combines them.
  // Nothing else is ever forced: no unsent text, paste mode or unread screen.
  function forcesOf(value) {
    if (value === undefined || value === false) return new Set();
    if (value === true) return new Set(["head-moved"]);
    const list = typeof value === "string" ? [value] : Array.isArray(value) && value.length ? value : null;
    if (!list || !list.every((item) => SEND_FORCES.has(item))) {
      throw invalidRequest('force must be true, "head-moved", "composer" or a list of them.');
    }
    return new Set(list);
  }

  async function sendRun(id, body, { userAction } = {}) {
    assertEnabled();
    knownKeys(body, ["kind", "clientRequestId", "force", "addOnIds"]);
    if (!SEND_KINDS.has(body.kind)) throw invalidRequest("kind must be approve, approveWithFindings, postFindings or reReview.");
    const clientRequestId = requestIdOf(body);
    const forces = forcesOf(body.force);
    if (body.addOnIds !== undefined && body.kind !== "reReview") throw invalidRequest("Add-ons apply only to a re-review.");
    const kind = body.kind;
    const force = forces.has("head-moved");
    const forceComposer = forces.has("composer");
    const addOnIds = addOnIdsOf(body.addOnIds);
    // A send without the composer force keeps its pre-3.22 fingerprint.
    const fingerprint = fingerprintOf("send", [kind, force, addOnIds, ...(forceComposer ? ["composer"] : [])]);
    let run = ownRun(id);
    const replay = replayFor([run], clientRequestId, fingerprint);
    if (replay) return replay;
    if (locked(run)) throw fail(409, "send-in-progress");
    const release = lock(run);
    let handedOff = false;
    try {
      const first = gate(run, kind, force);
      const phrase = phraseFor(run, kind, addOnIds, first.reviewedSha);
      const session = getTerminal(run.terminalId);
      let screen = null;
      try { screen = session ? await readTerminalScreen(session) : null; } catch { screen = null; }
      if (!isObject(screen)) throw fail(409, "screen-unknown");
      log_("info", `send ${kind} on ${run.prKey}: composer ${String(screen.composer).slice(0, 16)}${forceComposer ? " (Send anyway)" : ""}`);
      if (screen.bracketedPaste !== true) throw fail(409, "paste-mode-off");
      if (screen.composer === "text") throw fail(409, "unsent-text");
      // An unrecognized input box is never typed into silently (3.22); only
      // the user's Send anyway click passes it.
      if (screen.composer !== "empty" && !forceComposer) throw fail(409, "composer-unknown");
      // The mirror read yielded: re-check the record, the session and the gate.
      run = store.getRun(run.id);
      if (!run || run.supersededBy) throw fail(404, "not-found");
      if (getTerminal(run.terminalId) !== session) throw fail(409, "no-session");
      const reviewedSha = gate(run, kind, force).reviewedSha;
      if (!writeTerminalInput(session, `\x1b[200~${phrase}\x1b[201~`, userAction)) throw fail(503, "input-rejected");
      await delay(PASTE_GAP_MS);
      if (stopped || getTerminal(run.terminalId) !== session) throw fail(503, "input-rejected");
      // Codex can exit during the paste gap: never press Enter into the shell
      // that took the line back (A7); the paste stays unsent in its editor.
      let term = null;
      try { term = terminalReviewState(session); } catch { term = null; }
      if (!isObject(term) || term.alive === false || term.exited) throw fail(409, "no-session");
      if (term.codexForeground === false) throw fail(409, "exited");
      const sentAtMs = nowMs();
      if (!writeTerminalInput(session, "\r", userAction)) throw fail(503, "input-rejected");

      run = store.getRun(run.id) || run;
      const at = new Date(sentAtMs).toISOString();
      const headSha = shaOrNull(pullView(run.identityKey, run.prKey).headSha) ?? reviewedSha;
      const turns = turnsOf(run);
      const seq = (turns[turns.length - 1]?.seq || turns.length) + 1;
      const history = Array.isArray(run.verdictHistory) ? run.verdictHistory : [];
      const verdictHistory = (run.verdict ? [...history, run.verdict] : history).slice(-20);
      const next = {
        ...run,
        turns: [...turns, {
          seq, kind: kind === "reReview" ? "reReview" : "verdict", startedAt: at, confirmedAt: null, endedAt: null,
          endState: null, headSha, ...(kind === "reReview" ? { previousReviewedSha: reviewedSha, ...priorReviewFields(run) } : {}),
        }],
        verdictHistory, sendWarning: null, finishedAt: null,
        clientRequests: withRequest(run, requestRecord(clientRequestId, "send", 202, fingerprint)),
      };
      // A re-review keeps the run's reviewed head until Codex picks it up
      // (reviewedFields promotes the turn's head then).
      if (kind === "reReview") {
        next.verdict = null;
      } else {
        next.verdict = {
          kind, phrase, expected: VERDICT_EXPECTED[kind], sentAt: at, headSha,
          readback: { status: "posting", review: null, checkedAt: null },
        };
      }
      cancelReady(run.id);
      persist(next);
      safeResolve(run.id, "superseded");
      if (kind !== "reReview") scheduleReadback(run.id, sentAtMs);
      handedOff = true;
      void confirmSend(run.id, run.terminalId, sentAtMs)
        .catch((error) => log_("warn", `send confirmation failed: ${error?.message || error}`))
        .finally(release);
      return { status: 202, body: { run: runView(store.getRun(run.id)) } };
    } finally {
      if (!handedOff) release();
    }
  }

  // --- resume / close / ack / skip ----------------------------------------

  async function resumeRun(id, body, { userAction } = {}) {
    assertEnabled();
    knownKeys(body, ["clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    const fingerprint = fingerprintOf("resume", []);
    const run = ownRun(id);
    const replay = replayFor([run], clientRequestId, fingerprint);
    if (replay) return replay;
    if (locked(run)) throw fail(409, "send-in-progress");
    const view = runView(run);
    // CODEX EXITED, or a settled session (a posted review, a confirmed verdict)
    // whose shell outlived Codex: the states that carry a resumable `exited`.
    if (view.exited?.canResume !== true) throw fail(409, "not-resumable");
    const release = lock(run);
    try {
      let result;
      try { result = await resumeAgentInTerminal(getTerminal(run.terminalId), userAction); } catch { result = { ok: false, code: "input-rejected" }; }
      if (!result?.ok) {
        if (result?.code === "input-rejected") throw fail(503, "input-rejected");
        throw fail(409, result?.code === "shell-not-ready" ? "shell-not-ready" : "not-resumable");
      }
      codexAbsent.delete(run.terminalId);
      const current = store.getRun(run.id) || run;
      persist({ ...current, clientRequests: withRequest(current, requestRecord(clientRequestId, "resume", 202, fingerprint)) });
      return { status: 202, body: { run: runView(store.getRun(run.id)) } };
    } finally {
      release();
    }
  }

  async function closeRun(id, body) {
    assertEnabled();
    knownKeys(body, ["clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    const fingerprint = fingerprintOf("close", []);
    const run = ownRun(id);
    const replay = replayFor([run], clientRequestId, fingerprint);
    if (replay) return replay;
    if (run.terminalId && sessionAlive(run.terminalId)) {
      try { await closeTerminalSession(run.terminalId); } catch (error) { log_("warn", `could not close ${run.terminalId}: ${error?.message || error}`); }
    }
    const current = store.getRun(run.id) || run;
    cancelReady(run.id);
    clearReadback(run.id);
    if (current.terminalId) codexAbsent.delete(current.terminalId);
    saveRun({
      ...current, phase: "closed", closedAt: nowIso(), state: "interrupted", hibernated: null,
      clientRequests: withRequest(current, requestRecord(clientRequestId, "close", 200, fingerprint)),
    });
    safeResolve(run.id, "cleared");
    return { status: 200, body: { run: runView(store.getRun(run.id)) } };
  }

  // --- hibernation -------------------------------------------------------------
  // A review session whose PR merged or closed ends (daemon, shell, Codex and
  // its tool servers) once it has sat unused hibernateQuietMs. The run closes
  // with `hibernated: {at, terminalId}`; the terminal keeps its record, history
  // and Codex session id, and the card offers Restore until the queue drops it
  // (closedRetentionMs past the later of the close and the hibernation). Then
  // the terminal closes for good. A manual Close session stays final.

  function lastUseMs(run, term, pull) {
    const turn = lastTurn(run);
    const stamps = [
      bootedAt, msOf(pull.closedAt), msOf(pull.mergedAt), msOf(run.startedAt), msOf(run.restoredAt), msOf(turn?.startedAt), msOf(turn?.endedAt),
      msOf(run.verdict?.sentAt), msOf(term.inputAt), msOf(term.busyEvidenceAt), msOf(term.idleEvidenceAt), msOf(term.waitingAt),
    ];
    return Math.max(...stamps.filter((value) => value != null));
  }

  function hibernationDue(run) {
    if (!run || run.supersededBy || run.phase === "closed" || typeof run.terminalId !== "string" || !run.terminalId) return false;
    if (locked(run) || pendingSpawns.has(run.terminalId)) return false;
    const refusedAt = hibernateRefused.get(run.terminalId);
    if (refusedAt != null && nowMs() - refusedAt < hibernateQuietMs) return false;
    const pull = pullView(run.identityKey, run.prKey);
    if (pull.state !== "merged" && pull.state !== "closed") return false;
    const term = termFor(run, { ignoreLock: true });
    if (!term || term.alive === false || term.exited || term.hibernated) return false;
    // A turn in progress is use; a question nobody answered for this long is not.
    if (term.activityState === "running") return false;
    return nowMs() - lastUseMs(run, term, pull) >= hibernateQuietMs;
  }

  // The host vets the session first (a foreground job the activity machine
  // can't see is use); then closed (so no activity edge, ready toast or
  // readback acts on it), then the host; a refusal puts the run back as it was.
  function hibernateRun(runId) {
    const first = store.getRun(runId);
    if (!first) return Promise.resolve(false);
    return serialized(first.prKey, async () => {
      if (!hibernationDue(store.getRun(runId))) return false;
      const terminalId = first.terminalId;
      let vetted = false;
      try { vetted = (await canHibernateTerminal(terminalId)) === true; } catch { /* a no */ }
      if (!vetted) {
        hibernateRefused.set(terminalId, nowMs());
        return false;
      }
      const current = store.getRun(runId);
      if (!hibernationDue(current) || current.terminalId !== terminalId) return false;
      const at = nowIso();
      cancelReady(current.id);
      clearReadback(current.id);
      saveRun({ ...current, phase: "closed", closedAt: at, state: "interrupted", hibernated: { at, terminalId } });
      let ok = false;
      try { ok = (await hibernateTerminal(terminalId)) === true; } catch (error) { log_("warn", `could not hibernate ${terminalId}: ${error?.message || error}`); }
      if (!ok) {
        hibernateRefused.set(terminalId, nowMs());
        const latest = store.getRun(runId);
        if (latest && latest.hibernated?.at === at) {
          saveRun({ ...latest, phase: current.phase, closedAt: current.closedAt ?? null, state: current.state, hibernated: null });
        }
        return false;
      }
      hibernateRefused.delete(terminalId);
      codexAbsent.delete(terminalId);
      safeResolve(current.id, "cleared");
      log_("info", `hibernated the session for ${current.prKey} (${terminalId})`);
      return true;
    });
  }

  // A hibernated run's terminal closes for good once its PR left the queue or
  // the restore window passed (a failed poll never untracks, so the clock
  // alone also ends it).
  async function finalizeHibernated() {
    for (const run of store.listRuns()) {
      const at = msOf(run.hibernated?.at);
      if (at == null) continue;
      const tracked = !run.supersededBy && Boolean(store.getTracked(run.identityKey)[run.prKey]);
      if (tracked && run.phase === "closed" && nowMs() - at < QUEUE_TIMINGS.closedRetentionMs) continue;
      const terminalId = typeof run.hibernated.terminalId === "string" ? run.hibernated.terminalId : null;
      await serialized(run.prKey, async () => {
        const current = store.getRun(run.id);
        if (!current || current.hibernated?.at !== run.hibernated.at) return;
        const session = terminalId ? getTerminal(terminalId) : null;
        if (session?.hibernatedAt && !session.closed) {
          try { await closeTerminalSession(terminalId); } catch (error) { log_("warn", `could not close ${terminalId}: ${error?.message || error}`); return; }
          log_("info", `closed the hibernated session for ${current.prKey} (${terminalId})`);
        }
        saveRun({ ...current, hibernated: null });
      });
    }
  }

  async function sweepSessions() {
    if (sweeping) return sweeping;
    sweeping = (async () => {
      try {
        await finalizeHibernated();
        let budget = HIBERNATE_PER_SWEEP;
        for (const run of store.listRuns()) {
          if (budget <= 0 || stopped) break;
          if (!hibernationDue(run)) continue;
          budget--;
          await hibernateRun(run.id);
        }
      } catch (error) {
        log_("warn", `session sweep failed: ${error?.message || error}`);
      }
    })().finally(() => { sweeping = null; });
    return sweeping;
  }

  function scheduleSweep() {
    clearTimeout(sweepTimer);
    sweepTimer = null;
    if (stopped || !featureEnabled || !started) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      void sweepSessions().finally(scheduleSweep);
    }, hibernateSweepMs);
    sweepTimer.unref?.();
  }

  function restorable(run) {
    if (!run || run.supersededBy || run.phase !== "closed" || !isObject(run.hibernated)) return false;
    if (run.hibernated.terminalId !== run.terminalId) return false;
    return termFor(run, { ignoreLock: true })?.hibernated === true;
  }

  // Restore: the hibernated terminal starts a fresh shell over its history
  // that resumes the recorded Codex conversation; the run is active again.
  async function restoreRun(id, body) {
    assertEnabled();
    knownKeys(body, ["clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    const fingerprint = fingerprintOf("restore", []);
    const run = ownRun(id);
    const replay = replayFor([run], clientRequestId, fingerprint);
    if (replay) return replay;
    return serialized(run.prKey, async () => {
      const current = ownRun(id);
      const again = replayFor([current], clientRequestId, fingerprint);
      if (again) return again;
      if (!restorable(current)) throw fail(409, "not-restorable");
      let ok = false;
      try { ok = restoreTerminal(current.terminalId) === true; } catch (error) { log_("warn", `could not restore ${current.terminalId}: ${error?.message || error}`); }
      if (!ok) throw fail(409, "not-restorable");
      codexAbsent.delete(current.terminalId);
      hibernateRefused.delete(current.terminalId);
      // A restore is use: the quiet clock starts over from it.
      persist({
        ...current, phase: "active", closedAt: null, hibernated: null, restoredAt: nowIso(),
        clientRequests: withRequest(current, requestRecord(clientRequestId, "restore", 202, fingerprint)),
      });
      log_("info", `restored the session for ${current.prKey} (${current.terminalId})`);
      return { status: 202, body: { run: runView(store.getRun(id)) } };
    });
  }

  async function ackRun(id, body) {
    assertEnabled();
    knownKeys(body, ["clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    const fingerprint = fingerprintOf("ack", []);
    const run = ownRun(id);
    const replay = replayFor([run], clientRequestId, fingerprint);
    if (replay) return replay;
    if (run.verdict?.readback?.status !== "disagrees" || !run.verdict.readback.review) throw fail(409, "not-ackable");
    persist({
      ...run,
      verdict: { ...run.verdict, readback: { ...run.verdict.readback, status: "acked", checkedAt: nowIso() } },
      clientRequests: withRequest(run, requestRecord(clientRequestId, "ack", 200, fingerprint)),
    });
    clearReadback(run.id);
    return { status: 200, body: { run: runView(store.getRun(run.id)) } };
  }

  async function skip(body) {
    assertEnabled();
    knownKeys(body, ["key", "clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    if (typeof body.key !== "string" || !PR_KEY.test(body.key)) throw invalidRequest("key must be owner/repository#number.");
    const key = body.key;
    await remember(`skip:${clientRequestId}`, fingerprintOf("skip", [key]), () => {
      if (!identity) throw fail(404, "not-tracked");
      const identityKey = keyFor(identity);
      const card = buildQueue().cards.find((item) => item.key === key);
      if (!card) throw store.getTracked(identityKey)[key] ? fail(409, "not-skippable") : fail(404, "not-tracked");
      if (!SKIPPABLE_SECTIONS.has(card.section)) throw fail(409, "not-skippable");
      store.setSkipped(identityKey, key, card.updatedAt || nowIso());
      return true;
    });
    return snapshot();
  }

  // Ignore (ignored:true) a NEW or RE-REQUESTED card that has no live session:
  // it stays hidden until you are requested again or act on the PR (see
  // deriveQueue). ignored:false undoes it. Local state only, never a GitHub write.
  async function ignore(body) {
    assertEnabled();
    knownKeys(body, ["key", "ignored", "clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    if (typeof body.key !== "string" || !PR_KEY.test(body.key)) throw invalidRequest("key must be owner/repository#number.");
    if (typeof body.ignored !== "boolean") throw invalidRequest("ignored must be true or false.");
    const key = body.key;
    await remember(`ignore:${clientRequestId}`, fingerprintOf("ignore", [key, body.ignored]), () => {
      if (!identity) throw fail(404, "not-tracked");
      const identityKey = keyFor(identity);
      const entry = store.getTracked(identityKey)[key];
      if (!entry) throw fail(404, "not-tracked");
      if (!body.ignored) {
        if (entry.ignoredAt || entry.requestLapsedAt) store.upsertTracked(identityKey, { [key]: { ignoredAt: null, requestLapsedAt: null } });
        return true;
      }
      const card = buildQueue().cards.find((item) => item.key === key);
      if (!card && entry.ignoredAt) return true; // already ignored (another tab)
      if (!card?.actions.includes("ignore")) throw fail(409, "not-ignorable");
      // The lingering card of a withdrawn request: its fresh detail (no older
      // than the last search hit) already proves the lapse, so the next request
      // ends the ignore.
      const pull = pulls.get(key) ?? entry.pull;
      const lapsed = listsViewer(pull, identity) === false && (msOf(pull?.detailAt) ?? -Infinity) >= (msOf(entry.lastRequestedAt) ?? -Infinity);
      const at = nowIso();
      store.upsertTracked(identityKey, { [key]: { ignoredAt: at, requestLapsedAt: lapsed ? at : null } });
      return true;
    });
    return snapshot();
  }

  // --- settings --------------------------------------------------------------

  function agentField(message) {
    if (/provider/i.test(message)) return "provider";
    if (/effort/i.test(message)) return "effort";
    return "model";
  }

  async function updateSettings(patch) {
    assertEnabled();
    if (!isObject(patch)) throw invalidRequest("Settings must be an object.");
    const unknown = Object.keys(patch).find((key) => !SETTINGS_FIELDS.has(key) && !PREFERENCE_FIELDS.has(key));
    if (unknown) throw fail(400, "invalid-settings", { field: unknown.slice(0, 200), message: "Unrecognized review setting." });
    const settingsPatch = Object.fromEntries(Object.entries(patch).filter(([key]) => SETTINGS_FIELDS.has(key)));
    const preferencesPatch = Object.fromEntries(Object.entries(patch).filter(([key]) => PREFERENCE_FIELDS.has(key)));
    if (Array.isArray(settingsPatch.repositories)) {
      settingsPatch.repositories.forEach((entry, index) => {
        if (!isObject(entry) || typeof entry.path !== "string") return; // the store names the field
        try { assertPathAllowed(entry.path); } catch {
          throw fail(400, "invalid-settings", { field: `repositories.${index}.path`, message: "That folder is outside the allowed locations." });
        }
      });
    }
    if (["provider", "model", "effort"].some((key) => Object.hasOwn(settingsPatch, key))) {
      try { validateAgentLaunchSettings({ ...store.getSettings(), ...settingsPatch }); } catch (error) {
        throw fail(400, "invalid-settings", { field: agentField(String(error?.message || "")), message: error?.message });
      }
    }
    const previousPreferences = store.getPreferences();
    let preferencesApplied = false;
    try {
      if (Object.keys(preferencesPatch).length) {
        store.updatePreferences(preferencesPatch);
        preferencesApplied = true;
      }
      if (Object.keys(settingsPatch).length) store.updateSettings(settingsPatch);
    } catch (error) {
      if (preferencesApplied) {
        try { store.updatePreferences(previousPreferences); } catch { /* the original error is what the caller sees */ }
      }
      if (error?.code === "invalid_settings") {
        throw fail(400, "invalid-settings", { field: String(error.field || "settings").slice(0, 200), message: error.message });
      }
      throw error;
    }
    if (["provider", "model", "effort", "repositories"].some((key) => Object.hasOwn(settingsPatch, key))) {
      await waitAtMost(refreshAgentPreview(), SETTINGS_WAIT_MS);
    }
    return snapshot();
  }

  function getRun(id) {
    assertEnabled();
    return { run: runView(ownRun(id)) };
  }

  // --- old checkout cleanup (A12) -----------------------------------------

  function cleanupInput() {
    return {
      runs: store.listRuns(), roots: checkoutRoots, liveCwds: () => listLiveCwds(), launchDirectory,
      protectTerminalIds: [...pendingSpawns],
    };
  }

  // The launch receipts' storage provider's input (5.15, pr-review-checkout.js
  // launchReceiptRetention): what cleanupInput's receipt half reads, now.
  function launchReceiptInput() {
    return { runs: store.listRuns(), launchDirectory, protectTerminalIds: [...pendingSpawns] };
  }

  async function listCleanup() {
    assertEnabled();
    try {
      return await checkout.listLegacyCheckouts(cleanupInput());
    } catch (error) {
      log_("error", `cleanup listing failed: ${error?.message || error}`);
      throw fail(500, "internal");
    }
  }

  async function runCleanup(body) {
    assertEnabled();
    knownKeys(body, ["confirm", "clientRequestId"]);
    const clientRequestId = requestIdOf(body);
    if (body.confirm !== true) throw invalidRequest("Confirm the cleanup.");
    return remember(`cleanup:${clientRequestId}`, fingerprintOf("cleanup", []), async () => {
      try {
        return await checkout.removeLegacyCheckouts(cleanupInput());
      } catch (error) {
        log_("error", `cleanup failed: ${error?.message || error}`);
        throw fail(500, "internal");
      }
    });
  }

  // --- lifecycle -------------------------------------------------------------

  function ownsTerminal(id) {
    return typeof id === "string" && owned.has(id);
  }

  // One-time, non-destructive record migration (idempotent; marker-guarded).
  // Per (account, PR): the run with a live terminal (else the newest
  // non-superseded) stays current; the rest are superseded by it and lend it
  // their terminal ids. Legacy fields are filled so nothing toasts at boot.
  // Never closes a session. Returns every owned terminal the registry knows.
  function migrate() {
    try {
      if (!store.hasMigration(MIGRATION)) {
        const groups = new Map();
        for (const run of store.listRuns()) {
          const key = `${run.identityKey}\n${run.prKey}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(run);
        }
        const changed = new Map();
        const seeds = new Map();
        for (const group of groups.values()) {
          const liveOf = (run) => [run.terminalId, ...(Array.isArray(run.previousTerminalIds) ? run.previousTerminalIds : [])].some(sessionAlive);
          const current = group.find(liveOf) ?? group.find((run) => !run.supersededBy) ?? group[0];
          for (const run of group) {
            let next = run;
            if (run === current) {
              if (run.supersededBy) next = { ...next, supersededBy: null };
            } else if (run.supersededBy !== current.id) {
              next = { ...next, supersededBy: current.id };
            }
            if (!run.phase) next = { ...next, ...legacyFill(run) };
            if (next !== run) changed.set(run.id, next);
          }
          const head = changed.get(current.id) ?? current;
          const inherited = group.filter((run) => run !== current)
            .flatMap((run) => [run.terminalId, ...(Array.isArray(run.previousTerminalIds) ? run.previousTerminalIds : [])]);
          const previous = [...new Set([...(head.previousTerminalIds || []), ...inherited])]
            .filter((value) => typeof value === "string" && value && value !== head.terminalId);
          if (previous.join() !== (head.previousTerminalIds || []).join()) changed.set(current.id, { ...head, previousTerminalIds: previous.slice(-20) });
          if (PR_KEY.test(current.prKey || "") && !store.getTracked(current.identityKey)[current.prKey]) {
            const parts = parseKey(current.prKey);
            if (!seeds.has(current.identityKey)) seeds.set(current.identityKey, {});
            seeds.get(current.identityKey)[current.prKey] = {
              firstRequestedAt: isoOf(current.createdAt),
              pull: liteOf({
                repository: parts.repository, number: parts.number, url: current.url, title: current.title,
                headSha: shaOrNull(current.headSha), baseSha: shaOrNull(current.baseSha), state: "open",
              }),
            };
          }
        }
        if (changed.size) {
          store.saveRuns([...changed.values()]);
          terminalIndex = null;
        }
        for (const [identityKey, updates] of seeds) {
          try { store.upsertTracked(identityKey, updates); } catch (error) { log_("warn", `could not seed tracked reviews: ${error?.message || error}`); }
        }
        store.markMigration(MIGRATION, nowIso());
      }
    } catch (error) {
      log_("error", `migration failed: ${error?.message || error}`);
    }
    for (const id of store.allTerminalIds()) owned.add(id);
    terminalIndex = null;
    return { reviewTerminalIds: [...owned].filter((id) => Boolean(getTerminal(id))) };
  }

  function start() {
    const result = migrate();
    if (featureEnabled && !started && !stopped) {
      started = true;
      loading = true;
      void runPoll();
      for (const run of store.listRuns()) {
        const sentAt = msOf(run.verdict?.sentAt);
        if (!run.supersededBy && run.verdict?.readback?.status === "posting" && sentAt != null) scheduleReadback(run.id, sentAt);
      }
      restoreNotifications();
      void refreshAgentPreview();
      scheduleSweep();
    }
    return result;
  }

  // After a restart (terminals already restored): a turn that ended before
  // its ready toast fired gets its settle timer back (fireReady re-checks the
  // session; a later finished edge replaces the timer, so it toasts once), and
  // an asking card whose session is no longer waiting is retired — a restore
  // downgrade never passes through onTerminalActivity. A turn that has not
  // ended can only hold an asking card (sends and running edges resolve the
  // rest), which also covers cards recorded before askingTs was kept.
  function restoreNotifications() {
    settlePostedRuns();
    for (const run of store.listRuns()) {
      if (run.supersededBy || run.phase === "closed") continue;
      const turn = lastTurn(run);
      if (turn && turn.kind !== "verdict" && turn.endedAt && (Number(run.notifiedTurnSeq) || 0) < turn.seq) scheduleReady(run, turn.seq);
      const asking = Number(run.askingTs) > (Number(run.notifiedTs) || 0);
      if (!asking && !(turn && !turn.endedAt)) continue;
      const session = getTerminal(run.terminalId);
      let activity = null;
      try { activity = session ? terminalReviewState(session)?.activityState ?? null : null; } catch { activity = null; }
      if (activity === "waiting") continue;
      safeResolve(run.id, "cleared");
      if (run.askingTs == null) continue;
      try { saveRun({ ...run, askingTs: null }); } catch (error) { log_("warn", `could not record ${run.id}: ${error?.message || error}`); }
    }
  }

  function stop() {
    stopped = true;
    clearTimeout(pollTimer);
    pollTimer = null;
    clearTimeout(sweepTimer);
    sweepTimer = null;
    for (const runId of [...readyTimers.keys()]) cancelReady(runId);
    for (const runId of [...readbackTimers.keys()]) clearReadback(runId);
    previewEpoch++;
  }

  return {
    snapshot, refresh, updateSettings, startRun, sendRun, restartRun, resumeRun, restoreRun, closeRun, ackRun, skip, ignore, getRun,
    listCleanup, runCleanup, launchReceiptInput, ownsTerminal, onTerminalActivity, notificationPartials, migrate, start, stop,
    sweepSessions,
  };
}
