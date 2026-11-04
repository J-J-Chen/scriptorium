// Pure Reviews queue derivation: no I/O, no imports. The service feeds it the
// tracked PRs, its read-only GitHub reads, the review run records and each run
// terminal's cheap cached evidence; it returns the snapshot's cards, stacks,
// counts and preview plus every RunView. The FE renders these verbatim and never
// re-derives (build_spec A2/A4/A9/A17/A19/A23; frozen shapes in
// scripts/fixtures/pr-reviews-contract.mjs).
//
// Inputs accept a Map or a plain object wherever a keyed collection is taken,
// and an epoch-ms number, ISO string or Date wherever a time is taken. Clock
// copy ('finished 19:44') is server-local time.

export const CONCURRENCY_LIMIT = 4; // launching/reviewing review agents at once
export const SECTION_ORDER = ["failed", "needYou", "running", "waitingOnAuthor", "approved", "doneToday", "closedUpstream"];
// The settled sections a card can be skipped from (hidden until new activity).
export const SKIPPABLE_SECTIONS = new Set(["waitingOnAuthor", "approved"]);
// A NEW or RE-REQUESTED card with no live session can be ignored instead
// (tracked.ignoredAt): the PR is hidden until you are requested again or act on it.
export const VERDICT_EXPECTED = { approve: "APPROVED", approveWithFindings: "APPROVED", postFindings: "COMMENTED" };
export const SEND_LABELS = { approve: "Approve", approveWithFindings: "Approve with findings", postFindings: "Post findings", reReview: "Re-review latest" };
export const QUEUE_TIMINGS = Object.freeze({
  launchConfirmMs: 15_000, // DIDN'T START when a launch shows no evidence by then (A3)
  codexExitStableMs: 10_000, // ps classification must stay "no Codex" this long (A4)
  postingLateMs: 5 * 60_000, // POSTING → POSTING · 5m+ (A18)
  readbackSkewMs: 30_000, // a review submitted this long before sentAt still counts
  // A review answers a detail listing you whose read began up to this long
  // after it (GitHub stamps a review to the second, a replica can trail it, and
  // this Mac's clock can run ahead of GitHub's), and a search sighting up to
  // searchLagMs after it: the index trails a review, so until then only a
  // detail confirms a re-request (the poll reads one each poll till then).
  requestAnswerSlackMs: 10_000,
  searchLagMs: 5 * 60_000,
  closedRetentionMs: 24 * 3_600_000, // merged/closed PRs leave 24 h after closedAt (or after a later hibernation)
});

const TAG_LABELS = {
  new: "NEW", ready: "READY", "re-requested": "RE-REQUESTED", asking: "ASKING", reviewing: "REVIEWING",
  rereviewing: "RE-REVIEWING", posting: "POSTING", "posting-late": "POSTING · 5m+", commented: "COMMENTED",
  approved: "APPROVED", "changes-requested": "CHANGES REQUESTED", dismissed: "DISMISSED",
  "updated-since-review": "UPDATED SINCE REVIEW", "codex-exited": "CODEX EXITED", "didnt-start": "DIDN'T START",
  "github-disagrees": "GITHUB DISAGREES", draft: "DRAFT", merged: "MERGED", closed: "CLOSED",
};
const TAG_TONES = {
  new: "sapphire", ready: "sapphire", "re-requested": "sapphire", asking: "sapphire",
  reviewing: "green", rereviewing: "green", posting: "green",
  "posting-late": "yellow", "updated-since-review": "yellow", "codex-exited": "yellow",
  commented: "quiet", approved: "quiet",
  "changes-requested": "muted", dismissed: "muted", draft: "muted", closed: "muted",
  "didnt-start": "red", "github-disagrees": "red", merged: "mauve",
};
// needYou order and the chip preview's priority (after FAILED).
const NEED_YOU_ORDER = ["asking", "ready", "codex-exited", "posting-late", "updated-since-review", "re-requested", "new"];
const PREVIEW_WORDS = {
  "didnt-start": "didn't start", "github-disagrees": "GitHub disagrees", asking: "asking", ready: "ready",
  "codex-exited": "Codex exited", "posting-late": "posting 5m+", "updated-since-review": "updated",
  "re-requested": "re-requested", new: "new",
};
const REVIEW_TAG = { APPROVED: "approved", COMMENTED: "commented", CHANGES_REQUESTED: "changes-requested", DISMISSED: "dismissed" };
const SUBSTANTIVE = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
// Other reviewers' approvals kept per PR (a card names the newest few).
const MAX_APPROVALS = 20;
// Run states that stay settled when the session's Codex later exits.
const SETTLED_RUN_STATES = new Set(["posted", "matched", "acked"]);
const DISAGREEING = new Set(["APPROVED", "CHANGES_REQUESTED"]);
const VERDICT_VERBS = { approve: "approved", approveWithFindings: "approved with findings", postFindings: "posted findings" };
// Stack parents never sit on a trunk-like branch (A19): a PR into main is a root.
const TRUNK_REF = /^(?:main|master|develop|trunk|release\/.*)$/;
const STACK_CAP = 6;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPOSITORY = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/;
const LINEAR_IN_REF = /(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9}-\d{1,7})(?![A-Za-z0-9])/;
const LINEAR_IN_TITLE = /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?![A-Za-z0-9])/;

// --- small helpers ----------------------------------------------------------

function ms(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : null;
  }
  return null;
}
function iso(value) {
  const time = ms(value);
  return time == null ? null : new Date(time).toISOString();
}
function clock(value) {
  const time = ms(value);
  if (time == null) return null;
  const date = new Date(time);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
function object(value) { return value != null && typeof value === "object" && !Array.isArray(value); }
function get(collection, key) {
  if (!collection || key == null) return undefined;
  if (collection instanceof Map) return collection.get(key);
  return Object.hasOwn(collection, key) ? collection[key] : undefined;
}
function keysOf(collection) {
  if (!collection) return [];
  return collection instanceof Map ? [...collection.keys()] : Object.keys(collection);
}
function member(set, key) {
  if (!set) return false;
  if (set instanceof Set || set instanceof Map) return set.has(key);
  return Array.isArray(set) ? set.includes(key) : false;
}
function shaOrNull(value) {
  const text = typeof value === "string" ? value.toLowerCase() : "";
  return SHA.test(text) ? text : null;
}
function text(value, limit) { return typeof value === "string" ? value.slice(0, limit) : ""; }
function clip(value, limit) { return value.length > limit ? `${value.slice(0, limit - 1)}…` : value; }
function intOrNull(value) { return Number.isSafeInteger(value) && value >= 0 ? value : null; }
function plural(count, word) { return `${count} ${word}${count === 1 ? "" : "s"}`; }

/** First 7 characters of a SHA ('' when absent). */
export function sha7(value) { return typeof value === "string" ? value.slice(0, 7) : ""; }

function parseKey(key) {
  const match = /^(.+)#([1-9]\d*)$/.exec(String(key || ""));
  return match ? { repository: match[1].toLowerCase(), number: Number(match[2]) } : null;
}

// --- reviews ------------------------------------------------------------------

/**
 * A review that says something: a verdict, a dismissal, or a COMMENTED review
 * with a body or with inline comments that open a thread (Codex posts findings
 * that way). An empty COMMENTED review that only answers threads is a reply.
 */
export function isSubstantiveReview(review) {
  if (!object(review)) return false;
  if (SUBSTANTIVE.has(review.state)) return true;
  if (review.state !== "COMMENTED") return false;
  const length = review.bodyLength ?? review.body_length;
  return (Number.isFinite(length) && length > 0) || (Number.isSafeInteger(review.inlineComments) && review.inlineComments > 0);
}

function reviewTime(review) { return ms(review.submittedAt ?? review.submitted_at); }
function reviewUserId(review) { return review.user?.id == null ? null : String(review.user.id); }
function latestReview(reviews, accept) {
  let best = null;
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (!object(review) || review.state === "PENDING" || !isSubstantiveReview(review) || !accept(review)) continue;
    const time = reviewTime(review);
    if (time == null) continue;
    if (!best || time > best.time || (time === best.time && Number(review.id) > Number(best.review.id))) best = { review, time };
  }
  return best?.review ?? null;
}
// The contract's review view: {id:int, state, submittedAt:ISO, commitId:sha|null}.
function reviewView(review) {
  if (!object(review)) return null;
  const id = Number(review.id);
  const submittedAt = iso(review.submittedAt ?? review.submitted_at);
  if (!Number.isSafeInteger(id) || id <= 0 || !REVIEW_TAG[review.state] || !submittedAt) return null;
  return { id, state: review.state, submittedAt, commitId: shaOrNull(review.commitId ?? review.commit_id) };
}

/**
 * The review evidence a tracked entry keeps across restarts (the reviews list
 * itself is memory-only): the viewer's latest substantive review as the
 * contract review view (null when none) and the other reviewers' standing
 * approvals (otherApprovals).
 */
export function reviewEvidence(reviews, meId) {
  const me = meId == null ? null : String(meId);
  return {
    myReview: me ? reviewView(latestReview(reviews, (review) => reviewUserId(review) === me)) : null,
    approvals: otherApprovals(reviews, me),
  };
}

/**
 * Who else approved, newest first, as [{login, commitId}]: every reviewer but
 * the viewer whose latest APPROVED / CHANGES_REQUESTED / DISMISSED review is an
 * approval. A later COMMENTED review never takes one back (as on GitHub); a
 * dismissal or a change request does. Bots count like anyone else.
 */
export function otherApprovals(reviews, meId) {
  const me = meId == null ? null : String(meId);
  const latest = new Map(); // reviewer id -> {review, time}
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (!object(review) || !SUBSTANTIVE.has(review.state)) continue;
    const user = reviewUserId(review);
    const time = reviewTime(review);
    if (user == null || user === me || time == null) continue;
    const best = latest.get(user);
    if (!best || time > best.time || (time === best.time && Number(review.id) > Number(best.review.id))) latest.set(user, { review, time });
  }
  return [...latest.values()]
    .filter(({ review }) => review.state === "APPROVED")
    .sort((a, b) => b.time - a.time || Number(b.review.id) - Number(a.review.id))
    .slice(0, MAX_APPROVALS)
    .map(({ review }) => ({ login: text(review.user?.login, 100) || "ghost", commitId: shaOrNull(review.commitId ?? review.commit_id) }));
}

function approvalsOf(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((approval) => object(approval) && text(approval.login, 100))
    .slice(0, MAX_APPROVALS).map((approval) => ({ login: text(approval.login, 100), commitId: shaOrNull(approval.commitId) }));
}

// The card's view of those approvals on an open PR: who (newest first) and
// whether every one of them is on an older commit than the head.
function approvalOf(approvals, pull) {
  if (pull.state !== "open" || !approvals.length) return null;
  const head = shaOrNull(pull.headSha);
  const stale = head != null && approvals.every((approval) => approval.commitId != null && approval.commitId !== head);
  return { by: approvals.map((approval) => approval.login), stale };
}

/**
 * The viewer's review evidence for one PR, the same way the queue reads it:
 * reviews read in this process win (reviewEvidence over them); otherwise the
 * tracked entry's persisted evidence, so a restart still knows the review.
 */
export function viewerReviewEvidence(reviews, entry, meId) {
  if (Array.isArray(reviews)) return reviewEvidence(reviews, meId);
  return { myReview: reviewView(entry?.myReview), approvals: approvalsOf(entry?.approvals) };
}

/**
 * GitHub readback for a sent verdict (read-only). matched/acked are final;
 * disagrees is sticky until a later review matches. Returns {status, review}
 * where review is the contract review view (null while posting).
 */
export function evaluateReadback(verdict, reviews, meId, now) {
  const current = verdict?.readback?.status;
  const currentReview = reviewView(verdict?.readback?.review);
  if ((current === "matched" || current === "acked") && currentReview) return { status: current, review: currentReview };
  const expected = verdict?.expected ?? VERDICT_EXPECTED[verdict?.kind];
  const sentAt = ms(verdict?.sentAt);
  const nowMs = ms(now) ?? Date.now();
  if (meId != null && sentAt != null && expected) {
    const me = String(meId);
    const latest = latestReview(reviews, (review) => reviewUserId(review) === me && reviewTime(review) >= sentAt - QUEUE_TIMINGS.readbackSkewMs);
    const view = reviewView(latest);
    if (view && latest.state === expected) return { status: "matched", review: view };
    if (view && DISAGREEING.has(latest.state)) return { status: "disagrees", review: view };
  }
  if (current === "disagrees" && currentReview) return { status: "disagrees", review: currentReview };
  const late = sentAt != null && nowMs - sentAt >= QUEUE_TIMINGS.postingLateMs;
  return { status: late ? "posting-late" : "posting", review: null };
}

/** The re-review phrase suffix naming what changed since the last review. */
export function reReviewSuffix(reviewedSha, headSha, newCommits) {
  const reviewed = shaOrNull(reviewedSha);
  if (!reviewed) return "";
  const head = shaOrNull(headSha);
  if (!head) return ` (you last reviewed ${sha7(reviewed)})`;
  if (head !== reviewed && newCommits !== 0) return ` (you last reviewed ${sha7(reviewed)}; the head is now ${sha7(head)})`;
  return ` (no new commits since you reviewed ${sha7(reviewed)}; the author re-requested — check their replies on your review)`;
}

/** The Linear issue id a PR names: its branch first (any case), then its title (uppercase only). */
export function linearIdFor(pull) {
  const fromRef = LINEAR_IN_REF.exec(text(pull?.headRef, 1024));
  if (fromRef) return fromRef[1].toUpperCase();
  const fromTitle = LINEAR_IN_TITLE.exec(text(pull?.title, 1024));
  return fromTitle ? fromTitle[1] : null;
}

// --- runs ---------------------------------------------------------------------

function runTurns(run) {
  if (Array.isArray(run?.turns) && run.turns.some(object)) return run.turns.filter(object);
  // An unmigrated legacy record: synthesize its one launch turn from the legacy state.
  const legacy = run?.state ?? run?.status;
  const startedAt = run?.startedAt ?? run?.createdAt ?? null;
  const confirmed = startedAt != null && !["preparing", "failed"].includes(legacy);
  const endedAt = run?.finishedAt ?? (legacy === "finished" ? run?.updatedAt ?? null : null);
  return [{ seq: 1, kind: "review", startedAt, confirmedAt: confirmed ? startedAt : null, endedAt, endState: null }];
}
function currentTurn(run) {
  const turns = runTurns(run);
  const turn = turns[turns.length - 1];
  return { ...turn, kind: ["review", "reReview", "verdict"].includes(turn.kind) ? turn.kind : "review" };
}

/**
 * Confirmation/completion of the run's current turn from non-input evidence
 * (A3/A4): the recorded turn fields first, else the terminal's cached evidence
 * timestamps newer than the turn start. term.idleEvidenceAt must be completion
 * evidence (a Codex notify/stop signal or a finished edge), never a mere idle
 * screen. Returns {turn, confirmedAt, endedAt, completed} with epoch ms.
 */
export function currentTurnEvidence(run, term) {
  const turn = currentTurn(run);
  const startedAt = ms(turn.startedAt);
  const since = (value) => {
    const time = ms(value);
    return time != null && (startedAt == null || time >= startedAt) ? time : null;
  };
  let confirmedAt = ms(turn.confirmedAt);
  let endedAt = ms(turn.endedAt);
  if (confirmedAt == null && term) {
    const evidence = [since(term.busyEvidenceAt), since(term.waitingAt), since(term.idleEvidenceAt)].filter((time) => time != null);
    if (evidence.length) confirmedAt = Math.min(...evidence);
  }
  if (endedAt == null && confirmedAt != null && term && !["running", "waiting"].includes(term.activityState)) {
    const busy = ms(term.busyEvidenceAt);
    const idle = since(term.idleEvidenceAt);
    const settled = ["matched", "acked", "disagrees"].includes(run?.verdict?.readback?.status);
    if (idle != null && idle >= confirmedAt && (busy == null || idle >= busy)) endedAt = idle;
    else if (term.activityState === "finished" || (turn.kind === "verdict" && settled && term.activityState === "idle")) {
      endedAt = Math.max(confirmedAt, busy ?? 0);
    }
  }
  if (endedAt != null && confirmedAt == null) confirmedAt = endedAt;
  return { turn, confirmedAt, endedAt, completed: endedAt != null };
}

// The head this session last reviewed (A13): a re-review's head counts once
// Codex picked it up (a later turn proves it did); before that, and after a
// relaunch's fresh review, the run's own reviewed head stands.
function reviewedShaOf(run, evidence) {
  const turns = runTurns(run);
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.kind === "review") break;
    if (turn.kind !== "reReview") continue;
    const pickedUp = turn.confirmedAt != null || index < turns.length - 1 || evidence.confirmedAt != null;
    if (pickedUp && shaOrNull(turn.headSha)) return shaOrNull(turn.headSha);
  }
  return shaOrNull(run.reviewedSha) ?? shaOrNull(run.headSha);
}

function verdictView(verdict, nowMs) {
  if (!object(verdict) || !VERDICT_EXPECTED[verdict.kind]) return null;
  const sentAt = iso(verdict.sentAt);
  if (!sentAt) return null;
  let status = ["posting", "posting-late", "matched", "disagrees", "acked"].includes(verdict.readback?.status) ? verdict.readback.status : "posting";
  let review = reviewView(verdict.readback?.review);
  if (["matched", "disagrees", "acked"].includes(status) && !review) status = "posting";
  if (status === "posting" && nowMs - ms(sentAt) >= QUEUE_TIMINGS.postingLateMs) status = "posting-late";
  if (status === "posting" || status === "posting-late") review = null;
  return {
    kind: verdict.kind, label: SEND_LABELS[verdict.kind], expected: VERDICT_EXPECTED[verdict.kind], sentAt,
    headSha: shaOrNull(verdict.headSha), readback: { status, review },
  };
}

// A review the viewer posted outside the verdict buttons (typed to Codex, or on
// GitHub) settles the current turn like a matched verdict: only with no
// app-sent verdict, and only when it was submitted during the current turn.
// The run's first launch turn (and a legacy turn, whose start falls back to
// the run's) allows the readback skew. A later turn the app started (a
// re-review or a restart) allows only GitHub's whole-second rounding, and
// never the review the viewer had when it started (turn.priorReviewId), so a
// review posted just before a re-review never settles that re-review. Neither
// does one an earlier verdict's readback already claimed, nor a DISMISSED
// review (GitHub dismissed it; it no longer counts).
const POSTED_ROUNDING_MS = 1_000;
function postedReview(run, turn, verdict, myReview) {
  if (verdict || object(run?.verdict)) return null;
  const review = reviewView(myReview);
  if (!review || review.state === "DISMISSED") return null;
  if (turn.priorReviewId != null && Number(turn.priorReviewId) === review.id) return null;
  const startedMs = ms(turn.startedAt) ?? ms(run.startedAt ?? run.createdAt);
  const firstTurn = !(Number(turn.seq) > 1);
  const allowance = firstTurn ? QUEUE_TIMINGS.readbackSkewMs : POSTED_ROUNDING_MS;
  if (startedMs == null || ms(review.submittedAt) < startedMs - allowance) return null;
  const claimed = (Array.isArray(run.verdictHistory) ? run.verdictHistory : []).some((past) => Number(past?.readback?.review?.id) === review.id);
  return claimed ? null : review;
}

function historyView(run, verdict) {
  const entries = [];
  for (const past of Array.isArray(run.verdictHistory) ? run.verdictHistory : []) {
    if (!object(past) || !VERDICT_EXPECTED[past.kind] || !iso(past.sentAt)) continue;
    const status = past.readback?.status;
    entries.push({
      kind: past.kind, label: SEND_LABELS[past.kind], sentAt: iso(past.sentAt), headSha: shaOrNull(past.headSha),
      result: ["posting", "posting-late", "matched", "disagrees", "acked"].includes(status) ? status : null,
    });
  }
  if (verdict) {
    entries.push({ kind: verdict.kind, label: verdict.label, sentAt: verdict.sentAt, headSha: verdict.headSha, result: verdict.readback.status });
  }
  for (const turn of runTurns(run)) {
    if (turn.kind !== "reReview" || !iso(turn.startedAt)) continue;
    entries.push({ kind: "reReview", label: SEND_LABELS.reReview, sentAt: iso(turn.startedAt), headSha: shaOrNull(turn.headSha), result: null });
  }
  const seen = new Set();
  return entries
    .filter((entry) => { const id = `${entry.kind}|${entry.sentAt}`; if (seen.has(id)) return false; seen.add(id); return true; })
    .sort((a, b) => ms(a.sentAt) - ms(b.sentAt))
    .slice(-20);
}

function blockedReason(state, term, live, evidence, codexAbsent) {
  if (state === "closed" || !term) return "no-session";
  if (!live) return "exited";
  if (term.sendInFlight) return "send-in-progress";
  if (state === "didnt-start" || state === "launching") return "not-started";
  if (state === "codex-exited") return "exited";
  if (state === "asking") return "asking";
  if (state === "posting") return "posting";
  if (state === "reviewing" || term.activityState === "running" || term.activityState === "waiting") return "mid-turn";
  // A not-yet-stable absence still blocks (never type into a bare shell); a
  // running turn above names the truer reason (a ps sample can predate Codex).
  if (codexAbsent) return "exited";
  if (evidence.confirmedAt == null) return "not-started";
  if (evidence.endedAt == null) return "mid-turn";
  return null;
}

// A23: 'merged HH:MM' / 'closed HH:MM · session still open'.
function closedPrHeader(pull, live) {
  const when = clock(pull.closedAt ?? pull.mergedAt);
  if (pull.state === "merged") return when ? `merged ${when}` : "merged";
  return `${when ? `closed ${when}` : "closed"}${live ? " · session still open" : ""}`;
}

function headerFor(state, ctx) {
  const { run, turn, verdict, posted, reviewedSha, headSha, headMoved, prOpen, pull, live, number, evidence, reason, sinceStart } = ctx;
  const last3 = String(number ?? "").slice(-3) || "?";
  switch (state) {
    case "closed": return "session closed";
    case "disagrees": {
      const review = verdict.readback.review;
      const at = review.commitId ? ` at ${sha7(review.commitId)}` : "";
      return `GitHub shows ${review.state}${at} · you chose ${verdict.label}${verdict.kind === "postFindings" ? ", no verdict" : ""}`;
    }
    case "gone": return `session ${last3} ${reason === "exited" ? "exited" : "ended"} · restart to review again`;
    case "codex-exited": return `shell still open in session ${last3} · findings kept in scrollback`;
    case "didnt-start": return turn.kind === "reReview" ? "Codex didn't pick up the re-review — check the session" : "Codex never picked up the prompt (15s)";
    case "launching":
      if (turn.kind !== "reReview") return "starting Codex…";
      return sinceStart < QUEUE_TIMINGS.launchConfirmMs ? "sending the re-review to Codex…" : "Codex didn't pick up the re-review — check the session";
    case "asking": return "Codex is asking · answer in the session";
    case "posting": return `you chose ${verdict.label} · Codex is submitting it…`;
    case "posting-late": return "GitHub has no review yet — check the session";
    case "reviewing": {
      if (!reviewedSha) return turn.kind === "reReview" ? "re-reviewing" : "reviewing";
      if (turn.kind !== "reReview") return `reviewing ${sha7(reviewedSha)}`;
      const previous = shaOrNull(turn.previousReviewedSha);
      return previous && previous !== reviewedSha ? `re-reviewing ${sha7(reviewedSha)} · you last reviewed ${sha7(previous)}` : `re-reviewing ${sha7(reviewedSha)}`;
    }
    case "matched": {
      if (pull && !prOpen) return closedPrHeader(pull, live);
      if (headMoved && headSha) {
        const when = clock(verdict.readback.review.submittedAt);
        const on = verdict.headSha ? ` on ${sha7(verdict.headSha)}` : "";
        return `you ${VERDICT_VERBS[verdict.kind]}${when ? ` ${when}` : ""}${on} · head is now ${sha7(headSha)}`;
      }
      return "matches what you chose · close when done";
    }
    case "posted": {
      // What GitHub shows, like a matched verdict (headMoved compares the
      // review's own commit when GitHub names it, see deriveRunState).
      if (pull && !prOpen) return closedPrHeader(pull, live);
      const when = clock(posted.submittedAt);
      const on = posted.commitId ?? reviewedSha;
      const base = `you posted ${posted.state}${when ? ` ${when}` : ""}${on ? ` on ${sha7(on)}` : ""}`;
      return headMoved && headSha ? `${base} · head is now ${sha7(headSha)}` : `${base} · close when done`;
    }
    case "acked":
      if (pull && !prOpen) return closedPrHeader(pull, live);
      return `you acknowledged GitHub's ${verdict.readback.review.state} · close when done`;
    default: {
      if (pull && !prOpen) return closedPrHeader(pull, live);
      if (headMoved && reviewedSha && headSha) return `reviewed ${sha7(reviewedSha)} · head ${sha7(headSha)}`;
      const finished = clock(evidence.endedAt);
      return finished ? `finished ${finished}` : (run.finishedAt && clock(run.finishedAt) ? `finished ${clock(run.finishedAt)}` : "finished");
    }
  }
}

/**
 * The RunView for one review run record (contract RUN_KEYS, usable as a {run}
 * route body). `term` is the service's terminalReviewState(session) — undefined
 * when the registry has no session — optionally with codexAbsentSince (when ps
 * first stopped seeing Codex; without it a reported absence counts as stable).
 * `pull` is the freshest known pull (null → the head comparison is skipped).
 * options.liveTerminalIds (Set) marks which olderSessions are still live.
 * options.myReview is the viewer's latest substantive review (the contract
 * review view, see viewerReviewEvidence): one submitted during the current
 * turn with no app-sent verdict settles the run as 'posted'.
 */
export function deriveRunState(run, term, pull, now, { liveTerminalIds = null, myReview = null } = {}) {
  const nowMs = ms(now) ?? Date.now();
  const evidence = currentTurnEvidence(run, term);
  const turn = evidence.turn;
  const keyParts = parseKey(run.prKey);
  const number = Number.isSafeInteger(run.number) ? run.number : keyParts?.number ?? null;
  const terminalId = typeof run.terminalId === "string" && UUID.test(run.terminalId) ? run.terminalId : null;
  const live = !!term && !!terminalId && term.alive !== false && !term.exited && run.phase !== "closed";
  const verdict = verdictView(run.verdict, nowMs);
  const reviewedSha = reviewedShaOf(run, evidence);
  const headSha = shaOrNull(pull?.headSha);
  let headMoved = !!(reviewedSha && headSha && reviewedSha !== headSha);
  const prOpen = !pull || pull.state == null || pull.state === "open";
  const activity = term?.activityState ?? null;
  const codexAbsent = term?.codexForeground === false;
  const absentSince = ms(term?.codexAbsentSince);
  const absentStable = codexAbsent && (absentSince == null || nowMs - absentSince >= QUEUE_TIMINGS.codexExitStableMs);
  const startedMs = ms(turn.startedAt);
  const sinceStart = startedMs == null ? Infinity : nowMs - startedMs;
  const agentActive = activity === "running" || activity === "waiting";
  const unconfirmed = evidence.confirmedAt == null;

  const settledVerdict = verdict && (verdict.readback.status === "matched" || verdict.readback.status === "acked");
  const posted = postedReview(run, turn, verdict, myReview);

  let state;
  if (run.phase === "closed") state = "closed";
  else if (verdict?.readback.status === "disagrees") state = "disagrees";
  // A verdict GitHub already confirmed stays done when its session later dies
  // (a reboot must not turn finished reviews into CODEX EXITED cards).
  else if (settledVerdict && (!live || absentStable)) state = verdict.readback.status;
  else if (posted && (!live || absentStable)) state = "posted";
  else if (!live) state = "gone";
  else if (absentStable && term.agentSessionId) state = "codex-exited";
  else if (unconfirmed && turn.kind !== "verdict" && !agentActive) {
    // A launch or re-review Codex never picked up stops counting as running (A3).
    const late = sinceStart >= QUEUE_TIMINGS.launchConfirmMs && !term.sendInFlight;
    state = late ? "didnt-start" : "launching";
  } else if (absentStable && !unconfirmed) state = "codex-exited";
  else if (activity === "waiting") state = "asking";
  else if (verdict && (verdict.readback.status === "posting" || verdict.readback.status === "posting-late")) state = verdict.readback.status;
  else if (turn.kind !== "verdict" && (activity === "running" || evidence.endedAt == null)) state = "reviewing";
  else if (settledVerdict) state = verdict.readback.status;
  else if (posted) state = "posted";
  else state = "ready";

  // A posted run's head comparison is against the commit its review is on when
  // GitHub names it (Codex's gh review lands on the latest head), so the
  // header, the approve gate and the Re-review offer agree.
  if (state === "posted" && posted.commitId && headSha) headMoved = posted.commitId !== headSha;
  const reason = blockedReason(state, term, live, evidence, codexAbsent);
  const approveBlockedReason = !prOpen ? "nothing-to-approve" : headMoved ? "head-moved" : null;
  const previous = Array.isArray(run.previousTerminalIds) ? run.previousTerminalIds : [];
  const olderIds = [...new Set(previous.filter((id) => typeof id === "string" && UUID.test(id) && id !== run.terminalId))].slice(-20);
  const headerText = clip(headerFor(state, { run, turn, verdict, posted, reviewedSha, headSha, headMoved, prOpen, pull, live, number, evidence, reason, sinceStart }), 300);
  const turnEndedAt = iso(evidence.endedAt) ?? (state === "asking" ? iso(term?.waitingAt) : null);
  return {
    id: run.id,
    prKey: run.prKey,
    terminalId,
    live,
    state,
    startedAt: iso(run.startedAt ?? run.createdAt),
    turnStartedAt: iso(turn.startedAt),
    turnEndedAt,
    reviewedSha,
    headMoved,
    findings: null, // v1: findings are not parsed (A23)
    headerText,
    canSend: reason === null,
    sendBlockedReason: reason,
    approveBlockedReason,
    verdict,
    // A settled run (posted, or a verdict GitHub confirmed) whose shell
    // outlived Codex keeps the resume path (an approval may still follow),
    // like CODEX EXITED; a re-review there starts a fresh session.
    exited: state === "codex-exited" || (SETTLED_RUN_STATES.has(state) && live && absentStable)
      ? { canResume: !!term?.agentSessionId && term.canResume === true }
      : state === "gone" ? { canResume: false } : null,
    sendWarning: unconfirmed && typeof run.sendWarning === "string" && run.sendWarning ? clip(run.sendWarning, 300) : null,
    olderSessions: olderIds.map((id) => ({ terminalId: id, live: member(liveTerminalIds, id) })),
    rereviewing: turn.kind === "reReview" && ["launching", "reviewing", "asking"].includes(state),
    sendPending: !!term?.sendInFlight,
    askingHint: state === "asking" ? "Answer in the session" : null,
    history: historyView(run, verdict),
  };
}

// --- cards --------------------------------------------------------------------

function tagOf(kind, label = TAG_LABELS[kind], detail = null) {
  return { kind, label: clip(label, 60), tone: TAG_TONES[kind], detail: detail ? clip(detail, 300) : null };
}
// A settled review waits on the author unless it approved: an approved PR has
// nothing left for the author to answer, so it sits in APPROVED until it merges.
function settledSection(state) {
  return state === "APPROVED" ? "approved" : "waitingOnAuthor";
}
function reviewTag(state, submittedAt, confirmed) {
  const kind = REVIEW_TAG[state];
  if (kind === "approved") return tagOf(kind, confirmed ? "APPROVED ✓" : "APPROVED");
  if (kind === "commented") {
    const when = clock(submittedAt);
    return tagOf(kind, confirmed ? `COMMENTED ✓${when ? ` ${when}` : ""}` : "COMMENTED");
  }
  return tagOf(kind);
}
function avatar(value) {
  return typeof value === "string" && value.length <= 2048 && value.startsWith("https://avatars.githubusercontent.com/") ? value : "";
}

// The commit delta between what was reviewed and the current head.
function commitDelta(key, base, head, compareByKey) {
  if (!base || !head) return { newCommits: null, forcePushed: false, moved: false };
  if (base === head) return { newCommits: 0, forcePushed: false, moved: false };
  const compare = get(compareByKey, key);
  if (object(compare) && shaOrNull(compare.base) === base && shaOrNull(compare.head) === head) {
    if (compare.status === "diverged" || compare.status === "behind") return { newCommits: null, forcePushed: true, moved: true };
    if (Number.isSafeInteger(compare.aheadBy) && compare.aheadBy >= 0) return { newCommits: compare.aheadBy, forcePushed: false, moved: true };
  }
  return { newCommits: null, forcePushed: false, moved: true };
}
function deltaNote(delta) {
  if (delta.forcePushed) return "force-pushed";
  if (delta.newCommits === 0) return "no new commits";
  return delta.newCommits == null ? "new commits" : plural(delta.newCommits, "new commit");
}

// Merge the freshest pull (detail/search) over the tracked lite copy; a run's
// own metadata fills in a PR that was never fetched.
function pullFor(key, pulls, tracked, run) {
  const parts = parseKey(key);
  const base = object(tracked?.pull) ? tracked.pull : {};
  const fresh = object(get(pulls, key)) ? get(pulls, key) : {};
  const merged = { ...base, ...fresh };
  const repository = String(merged.repository || run?.repository || parts?.repository || "").toLowerCase();
  const number = Number.isSafeInteger(merged.number) ? merged.number : Number.isSafeInteger(run?.number) ? run.number : parts?.number;
  if (!REPOSITORY.test(repository) || !Number.isSafeInteger(number) || number <= 0 || `${repository}#${number}` !== key) return null;
  if (!merged.title && run?.title) merged.title = run.title;
  if (!merged.headSha && run?.headSha) merged.headSha = run.headSha;
  return { ...merged, repository, number, state: ["open", "closed", "merged"].includes(merged.state) ? merged.state : "open" };
}

// What a pulls/{n} detail says: does it list the viewer (null: no detail read).
function detailListsViewer(pull, me) {
  const ids = Array.isArray(pull.requestedReviewerIds) ? pull.requestedReviewerIds.map(String) : null;
  if (!me || !ids) return null;
  const logins = Array.isArray(pull.requestedReviewers) ? pull.requestedReviewers.map((login) => String(login).toLowerCase()) : null;
  return ids.includes(String(me.id)) || !!(logins && me.login && logins.includes(String(me.login).toLowerCase()));
}

// Is the viewer requested right now? The search (requestedKeys, or the tracked
// entry's poll bookkeeping) is the default; a pulls/{n} detail fetched after the
// last time the PR was seen in the search overrides it (the search index lags).
// GitHub drops a reviewer who submits a review, so a review the viewer
// submitted after a sighting or a detail answered the request it showed (a
// re-request shows on the poll's detail read, or on a search sighting begun
// past searchLagMs). Both are stamped when their read began: one in flight as
// the review lands can still list you. A detail begun past the slack that
// lists you stands while the search does, though a newer sighting is still
// too soon after the review to count alone. A sighting inside searchLagMs
// never counts alone, even once that much time has passed: the index lagging
// while a read fails is likelier than a re-request that soon.
function requestEvidence(key, tracked, pull, me, requestedKeys, reviewedAtMs) {
  const entry = object(tracked) ? tracked : {};
  const searchAt = ms(entry.lastRequestedAt);
  const answered = (at, windowMs = QUEUE_TIMINGS.requestAnswerSlackMs) => reviewedAtMs != null && at != null && reviewedAtMs + windowMs > at;
  const listed = requestedKeys ? member(requestedKeys, key) : !!entry.lastRequestedAt && !(entry.absentPolls > 0);
  const inSearch = listed && !answered(searchAt, QUEUE_TIMINGS.searchLagMs);
  const detailAt = ms(pull.detailAt ?? entry.lastCheckedAt);
  let detailSays = detailListsViewer(pull, me);
  if (detailSays === true && answered(detailAt)) detailSays = null;
  const detailFresh = detailSays !== null && detailAt != null && (searchAt == null || detailAt >= searchAt);
  return {
    requested: detailFresh ? detailSays : inSearch || (listed && detailSays === true),
    detailSaysNotRequested: detailFresh && detailSays === false,
    absentPolls: Number(entry.absentPolls) || 0, detailAt,
  };
}

// Rules A–I: the run (or the PR's closed state) decides the card. `restorable`:
// the run's session hibernated (the Reviews sweep) and can be restored.
function runCard(rs, view, pull, myReview, nowMs, restorable = false) {
  const live = view?.live === true;
  if (rs === "disagrees") {
    return { section: "failed", tag: tagOf("github-disagrees", undefined, view.headerText), primary: live ? "open" : "link", actions: ["openOnGithub", "ack", ...(live ? ["open"] : [])] };
  }
  if (rs === "didnt-start") {
    return { section: "failed", tag: tagOf("didnt-start", undefined, view.headerText), primary: "retry", actions: ["retry", "open"] };
  }
  if (pull.state === "merged" || pull.state === "closed") {
    const when = clock(pull.closedAt);
    const settled = rs === "matched" || rs === "acked";
    const note = `${pull.state === "merged" ? `merged ${when}` : `closed ${when}${live ? " · session still open" : ""}`}${!live && restorable ? " · session closed" : ""}`;
    if (!live && restorable) {
      return {
        section: myReview || settled ? "doneToday" : "closedUpstream", tag: tagOf(pull.state, undefined, when), note,
        primary: "restore", actions: ["restore", "openOnGithub"],
      };
    }
    return {
      section: myReview || settled ? "doneToday" : "closedUpstream", tag: tagOf(pull.state, undefined, when), note,
      primary: live ? "open" : "link", actions: live ? ["open", "openOnGithub"] : ["openOnGithub"],
    };
  }
  if (rs === "launching" || rs === "reviewing") {
    const started = ms(view.turnStartedAt) ?? nowMs;
    const minutes = Math.max(0, Math.floor((nowMs - started) / 60_000));
    const kind = view.rereviewing ? "rereviewing" : "reviewing";
    return {
      section: "running", tag: tagOf(kind, `${TAG_LABELS[kind]} ⟳${minutes}m`, `${minutes}m`), primary: "open",
      actions: view.rereviewing ? ["open", "openOnGithub"] : ["open", "restart", "openOnGithub"],
    };
  }
  if (rs === "posting") return { section: "running", tag: tagOf("posting"), primary: "open", actions: ["open", "openOnGithub"] };
  if (rs === "asking") return { section: "needYou", tag: tagOf("asking"), primary: "open", actions: ["open", "restart", "openOnGithub"] };
  if (rs === "codex-exited") {
    const resume = view.exited?.canResume === true;
    return { section: "needYou", tag: tagOf("codex-exited", undefined, "shell open"), primary: resume ? "resume" : "restart", actions: [...(resume ? ["resume"] : []), "restart", "open"] };
  }
  if (rs === "gone") return { section: "needYou", tag: tagOf("codex-exited", undefined, "session ended"), primary: "restart", actions: ["restart", "openOnGithub"] };
  if (rs === "posting-late") return { section: "needYou", tag: tagOf("posting-late"), primary: "open", actions: ["open", "openOnGithub"] };
  return null;
}

function buildCard(key, input) {
  const { tracked, pulls, reviewsByKey, compareByKey, runsByKey, termByRunId, me, nowMs, requestedKeys, liveTerminalIds } = input;
  const entry = get(tracked, key);
  const runRecord = object(get(runsByKey, key)) ? get(runsByKey, key) : null;
  const fetched = pullFor(key, pulls, entry, runRecord);
  if (!fetched) return null;
  const closedAt = fetched.state === "open" ? null : iso(fetched.closedAt ?? fetched.mergedAt ?? fetched.updatedAt) ?? new Date(nowMs).toISOString();
  const pull = { ...fetched, closedAt };
  const reviews = get(reviewsByKey, key);
  const meId = me && me.id != null ? String(me.id) : null;
  const headSha = shaOrNull(pull.headSha);
  // Reviews read in this process win; otherwise the tracked entry's persisted
  // evidence (a restart must not turn a reviewed PR back into NEW or drop it),
  // then a closed run's GitHub readback (that review is the viewer's own).
  const loaded = Array.isArray(reviews);
  const evidence = viewerReviewEvidence(reviews, entry, meId);
  const viewerReview = meId ? evidence.myReview : null;
  const view = runRecord ? deriveRunState(runRecord, get(termByRunId, runRecord.id), pull, nowMs, { liveTerminalIds, myReview: viewerReview }) : null;
  const myReview = viewerReview ?? (!loaded && view?.state === "closed" ? view.verdict?.readback.review ?? null : null);
  const approval = approvalOf(evidence.approvals, pull);
  // A closed run only lends its reviewedSha/history; it never tags the card.
  const rs = view && view.state !== "closed" ? view.state : null;
  const live = view?.live === true;
  const reviewedAtMs = Math.max(ms(myReview?.submittedAt) ?? -Infinity, ms(view?.verdict?.readback.review?.submittedAt) ?? -Infinity);
  const request = requestEvidence(key, entry, pull, me, requestedKeys, Number.isFinite(reviewedAtMs) ? reviewedAtMs : null);
  const requested = pull.state === "open" && request.requested;
  const settled = rs === "matched" || rs === "acked";
  const card = (shown, delta = { newCommits: null, forcePushed: false }) => ({
    view, card: makeCard(key, { pull, entry, view, myReview, approval, requested, shown, delta, linear: linearIdFor(pull) }),
  });
  // An ignored PR stays hidden (whether its card is the request, a settled one
  // after the request was withdrawn, or merged/closed) while nothing of yours
  // on it (a review, a review session's turn) is as new as the ignore; the poll
  // clears ignoredAt when you are requested again.
  const ignoredAt = ms(entry?.ignoredAt);
  const lastTurn = Array.isArray(runRecord?.turns) ? runRecord.turns[runRecord.turns.length - 1] : null;
  const yoursAt = Math.max(reviewedAtMs, ms(runRecord?.startedAt) ?? -Infinity, ms(lastTurn?.startedAt) ?? -Infinity);
  const requestCard = (shown, delta) => (ignoredAt != null && yoursAt < ignoredAt
    ? { view, ignored: { key, ...parseKey(key), title: text(pull.title, 1024), ignoredAt: iso(ignoredAt) } }
    : card(shown, delta));

  // A hibernated session (closed run, its terminal kept for Restore) holds the
  // card a day past its hibernation.
  const runTerm = runRecord ? get(termByRunId, runRecord.id) : undefined;
  const restorable = !!runRecord && runRecord.phase === "closed" && object(runRecord.hibernated) &&
    runRecord.hibernated.terminalId === runRecord.terminalId && runTerm?.hibernated === true;
  const retainedFrom = Math.max(ms(closedAt), restorable ? ms(runRecord.hibernated.at) ?? -Infinity : -Infinity);
  if (pull.state !== "open" && !live && !["disagrees", "didnt-start"].includes(rs) && nowMs - retainedFrom > QUEUE_TIMINGS.closedRetentionMs) {
    return { view, drop: "closed-24h" };
  }
  const fromRun = runCard(rs, view, pull, myReview, nowMs, restorable);
  // An ignored PR that merged or closed stays ignored until it ages out.
  if (fromRun && !live && (fromRun.section === "closedUpstream" || fromRun.section === "doneToday")) return requestCard(fromRun);
  if (fromRun) return card(fromRun);
  if (rs === "ready") { // J/K
    if (!view.headMoved) return card({ section: "needYou", tag: tagOf("ready"), primary: "open", actions: ["open", "restart", "openOnGithub"] });
    const delta = commitDelta(key, view.reviewedSha, headSha, compareByKey);
    const note = deltaNote(delta);
    return card({ section: "needYou", tag: tagOf("updated-since-review", undefined, note), note, primary: "reReview", actions: ["reReview", "open", "openOnGithub"] }, delta);
  }
  if (requested && (myReview || settled)) { // L
    const reviewed = view?.verdict?.headSha ?? myReview?.commitId ?? view?.reviewedSha ?? null;
    const delta = commitDelta(key, reviewed, headSha, compareByKey);
    const note = reviewed && headSha ? deltaNote(delta) : null;
    // A live session keeps its card (never hidden away from its terminal).
    if (live) return card({ section: "needYou", tag: tagOf("re-requested"), note, primary: "reReview", actions: ["reReview", "open", "openOnGithub"] }, delta);
    return requestCard({ section: "needYou", tag: tagOf("re-requested"), note, primary: "review", actions: ["review", "ignore", "openOnGithub"] }, delta);
  }
  if (requested && pull.isDraft === true) return requestCard({ section: "waitingOnAuthor", tag: tagOf("draft"), primary: "review", actions: ["review", "skip", "openOnGithub"] }); // M
  if (requested) return requestCard({ section: "needYou", tag: tagOf("new"), primary: "review", actions: ["review", "ignore", "openOnGithub"] }); // N
  if (settled || rs === "posted") { // O (a review posted outside the buttons settles like a matched verdict)
    // The readback is frozen once it settles; the viewer's own review governs
    // when it is that same review (GitHub may since have dismissed it) or a
    // newer one (approved on GitHub after Post findings, say).
    const readback = settled ? view.verdict.readback.review : null;
    const newer = readback && myReview && (String(myReview.id) === String(readback.id) || ms(myReview.submittedAt) >= ms(readback.submittedAt));
    const review = readback && !newer ? readback : myReview ?? readback;
    const confirmed = rs !== "acked" || String(review.id) !== String(readback?.id);
    // A live session keeps its card; otherwise an ignored PR whose request was
    // withdrawn stays hidden here as it does once merged.
    return (live ? card : requestCard)({
      section: settledSection(review.state), tag: reviewTag(review.state, review.submittedAt, confirmed), primary: live ? "open" : "link",
      actions: ["skip", ...(view.exited?.canResume === true ? ["resume"] : []), ...(live ? ["open"] : []), "openOnGithub"],
    });
  }
  if (myReview) { // P
    return requestCard({ section: settledSection(myReview.state), tag: reviewTag(myReview.state, myReview.submittedAt, true), primary: "link", actions: ["skip", "openOnGithub"] });
  }
  // Q: un-requested, no review, no active run. Drop only on positive evidence
  // (A9): two consecutive COMPLETE polls without it AND a pulls/{n} detail newer
  // than its last search hit that no longer lists the viewer AND a reviews read
  // (this process, or persisted no older than that detail) proving the viewer
  // has no review. Until then it stays visible (requested:false) rather than
  // vanishing on a bad read or a restart.
  const reviewsAt = ms(entry?.reviewsCheckedAt);
  const reviewsKnown = loaded || (reviewsAt != null && (request.detailAt == null || reviewsAt >= request.detailAt));
  const runHolds = !!runRecord && runRecord.phase !== "closed";
  if (!request.requested && request.absentPolls >= 2 && request.detailSaysNotRequested && reviewsKnown && !runHolds) return { view, drop: "unrequested" };
  if (pull.isDraft === true) return requestCard({ section: "waitingOnAuthor", tag: tagOf("draft"), primary: "review", actions: ["review", "skip", "openOnGithub"] });
  return requestCard({ section: "needYou", tag: tagOf("new"), primary: "review", actions: ["review", "ignore", "openOnGithub"] });
}

function makeCard(key, { pull, entry, view, myReview, approval, requested, shown, delta, linear }) {
  const login = text(pull.author?.login, 100) || "ghost";
  const note = shown.note ?? null;
  return {
    key,
    repository: pull.repository,
    number: pull.number,
    url: `https://github.com/${pull.repository}/pull/${pull.number}`,
    title: text(pull.title, 1024),
    author: { login, avatarUrl: avatar(pull.author?.avatarUrl) },
    requestedBy: text(entry?.requestedBy, 100) || login,
    requestedAt: iso(entry?.requestedAt ?? entry?.firstRequestedAt),
    isDraft: pull.isDraft === true,
    state: pull.state,
    closedAt: pull.closedAt,
    headSha: shaOrNull(pull.headSha),
    headRef: typeof pull.headRef === "string" && pull.headRef ? text(pull.headRef, 1024) : null,
    baseRef: typeof pull.baseRef === "string" && pull.baseRef ? text(pull.baseRef, 1024) : null,
    headRepository: typeof pull.headRepository === "string" && REPOSITORY.test(pull.headRepository.toLowerCase()) ? pull.headRepository.toLowerCase() : null,
    additions: intOrNull(pull.additions),
    deletions: intOrNull(pull.deletions),
    changedFiles: intOrNull(pull.changedFiles),
    updatedAt: iso(pull.updatedAt),
    requested,
    linear,
    stackId: null,
    stackIndex: null,
    stackSize: null,
    section: shown.section,
    tag: shown.tag,
    note: note ? clip(note, 200) : null,
    approval,
    primary: shown.primary,
    actions: shown.actions,
    newCommits: delta.newCommits,
    forcePushed: delta.forcePushed,
    myReview,
    run: view,
  };
}

// --- stacks -------------------------------------------------------------------

/**
 * Stacked-PR chains over open cards (A19): parent → child when the child's base
 * is the parent's head in the same repository, neither head is a fork, both
 * share an author and the parent's head is not trunk-like. Only chains render
 * (a parent with two children loses both edges), capped at 6, base first. Pure:
 * returns the stacks and never mutates the cards.
 */
export function groupStacks(cards) {
  const list = (Array.isArray(cards) ? cards : []).filter((card) => object(card) && card.state === "open" &&
    card.headRef && card.repository && card.headRepository === card.repository);
  const byHead = new Map();
  for (const card of list) {
    const id = `${card.repository}\n${card.headRef}`;
    byHead.set(id, byHead.has(id) ? null : card); // two PRs on one head: ambiguous, no edges
  }
  const parentOf = new Map();
  const children = new Map();
  for (const child of list) {
    if (!child.baseRef) continue;
    const parent = byHead.get(`${child.repository}\n${child.baseRef}`);
    if (!parent || parent === child || TRUNK_REF.test(parent.headRef)) continue;
    if (String(parent.author?.login || "").toLowerCase() !== String(child.author?.login || "").toLowerCase() || !parent.author?.login) continue;
    parentOf.set(child.key, parent);
    if (!children.has(parent.key)) children.set(parent.key, []);
    children.get(parent.key).push(child);
  }
  for (const [parentKey, kids] of children) {
    if (kids.length > 1) { for (const kid of kids) parentOf.delete(kid.key); children.delete(parentKey); }
  }
  // Break cycles at the lowest-numbered member: it becomes a root.
  for (const card of list) {
    const seen = [];
    let cursor = card;
    while (cursor && parentOf.has(cursor.key) && !seen.includes(cursor)) { seen.push(cursor); cursor = parentOf.get(cursor.key); }
    if (cursor && seen.includes(cursor)) {
      const cycle = seen.slice(seen.indexOf(cursor));
      const lowest = cycle.reduce((a, b) => (b.number < a.number ? b : a));
      parentOf.delete(lowest.key);
    }
  }
  const childOf = new Map();
  for (const [childKey, parent] of parentOf) childOf.set(parent.key, list.find((card) => card.key === childKey));
  const stacks = [];
  for (const root of list) {
    if (parentOf.has(root.key)) continue;
    const chain = [root];
    while (childOf.has(chain[chain.length - 1].key) && chain.length < 100) chain.push(childOf.get(chain[chain.length - 1].key));
    for (let start = 0; start < chain.length; start += STACK_CAP) {
      const members = chain.slice(start, start + STACK_CAP);
      if (members.length < 2) continue;
      const linear = members.map((card) => card.linear).find(Boolean) ?? null;
      const label = `${String(members[0].author.login).toUpperCase()} · STACK OF ${members.length}${linear ? ` · ${linear}` : ""}`;
      const reviewAllKeys = members.filter((card) => card.tag?.kind === "new").map((card) => card.key);
      stacks.push({
        id: `stack:${members[0].repository}:${members[0].headRef}`,
        repository: members[0].repository,
        label,
        linear,
        section: SECTION_ORDER.find((section) => members.some((card) => card.section === section)) ?? members[0].section,
        keys: members.map((card) => card.key),
        reviewAllKeys,
        reviewAllEligible: reviewAllKeys.length >= 2,
      });
    }
  }
  return stacks;
}

// --- the queue ------------------------------------------------------------------

function sortSection(section, cards) {
  const time = (value) => ms(value);
  const byTime = (pick, direction) => (a, b) => {
    const x = time(pick(a)), y = time(pick(b));
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    return direction === "asc" ? x - y : y - x;
  };
  const tieKey = (a, b) => a.key.localeCompare(b.key);
  const order = {
    failed: byTime((card) => card.run?.turnEndedAt ?? card.run?.turnStartedAt ?? card.run?.startedAt, "desc"),
    needYou: (a, b) => NEED_YOU_ORDER.indexOf(a.tag.kind) - NEED_YOU_ORDER.indexOf(b.tag.kind) ||
      (b.run?.live === true) - (a.run?.live === true) || byTime((card) => card.requestedAt, "asc")(a, b),
    running: byTime((card) => card.run?.turnStartedAt, "asc"),
    waitingOnAuthor: byTime((card) => card.updatedAt, "desc"),
    approved: byTime((card) => card.updatedAt, "desc"),
    doneToday: byTime((card) => card.closedAt, "desc"),
    closedUpstream: byTime((card) => card.closedAt, "desc"),
  }[section];
  return cards.sort((a, b) => order(a, b) || tieKey(a, b));
}

function previewFor(cards, stacks) {
  const first = cards.find((card) => card.section === "failed") ?? cards.find((card) => card.section === "needYou");
  if (!first) return null;
  const tone = first.section === "failed" ? "red" : first.tag.tone === "yellow" ? "yellow" : "sapphire";
  const stack = first.tag.kind === "new" && first.stackId ? stacks.find((item) => item.id === first.stackId && item.reviewAllEligible) : null;
  const value = stack
    ? `${first.author.login} · stack of ${stack.keys.length}${stack.linear ? ` · ${stack.linear}` : ""}`
    : `#${first.number} ${PREVIEW_WORDS[first.tag.kind] ?? first.tag.label.toLowerCase()} · ${first.title || first.key}`;
  return { key: first.key, number: first.number, text: clip(value, 300), tone };
}

/**
 * The whole queue. Returns {cards, stacks, counts, preview, ignored, drops, concurrency}:
 * cards grouped in SECTION_ORDER and sorted per section, the stacks over them,
 * per-section counts of the visible cards, the chip preview (the FE hides it
 * under DND, so `dnd` does not change the derivation), the keys to untrack
 * ([{key, reason:'closed-24h'|'unrequested'}]) and {limit, active} over every
 * current run. A skipped settled card (`skipped`) and an ignored request
 * (tracked.ignoredAt) are left out of cards, stacks, counts and preview, never
 * out of drops or concurrency; the ignored ones are listed in `ignored`
 * ([{key, repository, number, title, ignoredAt}], newest ignore first) so the FE
 * can offer them back. Optional extras: requestedKeys (the last search's keys; without
 * it tracked.absentPolls/lastRequestedAt decide), liveTerminalIds (Set, for
 * olderSessions).
 */
export function deriveQueue({
  tracked, pulls, reviewsByKey, compareByKey, runsByKey, termByRunId, me, now, skipped, dnd = false,
  requestedKeys = null, liveTerminalIds = null,
} = {}) {
  void dnd;
  const nowMs = ms(now) ?? Date.now();
  const keys = new Set([...keysOf(tracked), ...keysOf(pulls), ...keysOf(runsByKey)].filter((key) => parseKey(key)));
  const input = { tracked, pulls, reviewsByKey, compareByKey, runsByKey, termByRunId, me, nowMs, requestedKeys, liveTerminalIds };
  const visible = [];
  const ignored = [];
  const drops = [];
  const views = new Map();
  for (const key of keys) {
    const built = buildCard(key, input);
    if (!built) continue;
    if (built.view) views.set(key, built.view);
    if (built.drop) { drops.push({ key, reason: built.drop }); continue; }
    if (built.ignored) { ignored.push(built.ignored); continue; }
    const card = built.card;
    const skippedAt = ms(get(skipped, key));
    if (SKIPPABLE_SECTIONS.has(card.section) && skippedAt != null && skippedAt >= (ms(card.updatedAt) ?? 0)) continue;
    visible.push(card);
  }
  let active = 0;
  for (const key of keysOf(runsByKey)) {
    const run = get(runsByKey, key);
    if (!object(run)) continue;
    const view = views.get(key) ?? deriveRunState(run, get(termByRunId, run.id), null, nowMs, { liveTerminalIds });
    if (view.state === "launching" || view.state === "reviewing") active++;
  }
  const stacks = groupStacks(visible);
  const cards = [];
  for (const section of SECTION_ORDER) cards.push(...sortSection(section, visible.filter((card) => card.section === section)));
  for (const stack of stacks) {
    stack.keys.forEach((key, index) => {
      const card = cards.find((item) => item.key === key);
      Object.assign(card, { stackId: stack.id, stackIndex: index, stackSize: stack.keys.length });
    });
  }
  const position = new Map(cards.map((card, index) => [card.key, index]));
  stacks.sort((a, b) => Math.min(...a.keys.map((key) => position.get(key))) - Math.min(...b.keys.map((key) => position.get(key))));
  const counts = Object.fromEntries(SECTION_ORDER.map((section) => [section, cards.filter((card) => card.section === section).length]));
  ignored.sort((a, b) => Date.parse(b.ignoredAt) - Date.parse(a.ignoredAt) || a.key.localeCompare(b.key));
  return { cards, stacks, counts, preview: previewFor(cards, stacks), ignored, drops, concurrency: { limit: CONCURRENCY_LIMIT, active } };
}
