// Pure probe for pr-review-queue.js: no server, no git, no GitHub. Rebuilds the
// frozen contract's snapshots from raw inputs (tracked PRs, pulls, reviews,
// compares, run records, terminal evidence) and requires the derivation to
// reproduce every card, stack, count and preview exactly; then walks each queue
// rule (A–Q), the A2/A4 gates, the A9 drop rules, A19 stacks and the readback
// filters table-first. Clock copy is checked in the contract's time zone.
process.env.TZ = "America/Los_Angeles";

import { isDeepStrictEqual } from "node:util";
import { check, finish } from "../../../scripts/probe-lib.mjs";
import {
  CONTRACT_NOW, CONTRACT_TIME_ZONE, RUN_EXAMPLE_REVIEWS, RUN_EXAMPLES, RUN_VARIANTS, SNAPSHOT_EXAMPLE, SNAPSHOT_VARIANTS,
  assertRunShape, assertSnapshotShape, cloneContract,
} from "../../../scripts/fixtures/pr-reviews-contract.mjs";
import {
  CONCURRENCY_LIMIT, QUEUE_TIMINGS, SECTION_ORDER, SEND_LABELS, VERDICT_EXPECTED, currentTurnEvidence,
  deriveQueue, deriveRunState, evaluateReadback, groupStacks, isSubstantiveReview, linearIdFor, otherApprovals, reReviewSuffix, reviewEvidence, sha7,
} from "../server/pr-review-queue.js";

const NOW = Date.parse(CONTRACT_NOW);
const ME = { id: SNAPSHOT_EXAMPLE.identity.id, login: SNAPSHOT_EXAMPLE.identity.login };
const IDENTITY_KEY = `github.com:${ME.id}`;
const REPO = "acme/app";
const at = (minutes) => new Date(NOW - Math.round(minutes * 60_000)).toISOString();
const atMs = (ms) => new Date(NOW - ms).toISOString();
const hex = (seed) => `${seed}${"0123456789abcdef".repeat(4)}`.slice(0, 40);
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const runId = (n) => `review_${uuid(n)}`;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SESSION = "019a7c3e-5b1d-7e22-9f00-123456789abc";

check("probe runs in the contract time zone", CONTRACT_TIME_ZONE === process.env.TZ && new Date(NOW).getHours() === 19);

// ISO strings compare by instant ('...54Z' === '...54.000Z').
function normalized(value) {
  if (typeof value === "string" && ISO.test(value) && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalized(v)]));
  return value;
}
function firstDifference(a, b, path = "$") {
  if (isDeepStrictEqual(a, b)) return null;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const found = firstDifference(a[key], b[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return `${path}: got ${JSON.stringify(a)?.slice(0, 160)} want ${JSON.stringify(b)?.slice(0, 160)}`;
}
function same(name, actual, expected) {
  const diff = firstDifference(normalized(actual), normalized(expected));
  check(name, diff === null, diff || "");
}
function shapeOk(name, fn) {
  try { fn(); check(name, true); } catch (error) { check(name, false, error.message); }
}
function snapshotOf(queue, base = SNAPSHOT_EXAMPLE) {
  const { cards, stacks, counts, preview, ignored, concurrency } = queue;
  return { ...cloneContract(base), cards, stacks, counts, preview, ignored, concurrency };
}

// --- turning a contract RunView back into the raw run record + terminal evidence ---

const LEGACY = {
  launching: "running", reviewing: "running", asking: "waiting", posting: "running", ready: "finished",
  "posting-late": "finished", matched: "finished", acked: "finished", posted: "finished", disagrees: "finished",
  "codex-exited": "interrupted", gone: "interrupted", "didnt-start": "failed", closed: "interrupted",
};
function termBase(view, fields) {
  return {
    alive: true, exited: false, activityState: "idle", codexForeground: true, shellAtPrompt: false, agentSessionId: SESSION,
    busyEvidenceAt: null, idleEvidenceAt: null, waitingAt: null, canResume: false, sendInFlight: view.sendPending, ...fields,
  };
}
function runFixture(view, card) {
  const state = view.state;
  const verdictTurn = !!view.verdict && view.turnStartedAt === view.verdict.sentAt;
  const reReviewTurn = view.history.some((entry) => entry.kind === "reReview" && entry.sentAt === view.turnStartedAt);
  const unconfirmed = ["launching", "didnt-start"].includes(state) || !!view.sendWarning;
  const turns = [];
  if (verdictTurn || reReviewTurn) turns.push({ seq: 1, kind: "review", startedAt: view.startedAt, confirmedAt: view.startedAt, endedAt: view.startedAt, endState: "finished" });
  const previousReviewed = [...view.history].reverse().find((entry) => entry.kind !== "reReview")?.headSha ?? null;
  turns.push({
    seq: turns.length + 1, kind: verdictTurn ? "verdict" : reReviewTurn ? "reReview" : "review", startedAt: view.turnStartedAt,
    confirmedAt: unconfirmed ? null : view.turnStartedAt, endedAt: state === "asking" ? null : view.turnEndedAt, endState: view.turnEndedAt ? "finished" : null,
    headSha: view.reviewedSha, ...(reReviewTurn ? { previousReviewedSha: previousReviewed } : {}),
  });
  const verdictHistory = view.history
    .filter((entry) => entry.kind !== "reReview" && !(view.verdict && entry.kind === view.verdict.kind && entry.sentAt === view.verdict.sentAt))
    .map((entry) => ({ kind: entry.kind, phrase: "p", expected: VERDICT_EXPECTED[entry.kind], sentAt: entry.sentAt, headSha: entry.headSha, readback: { status: entry.result, review: null, checkedAt: entry.sentAt } }));
  const [repository, number] = view.prKey.split("#");
  const record = {
    id: view.id, identityKey: IDENTITY_KEY, prKey: view.prKey, repository, number: Number(number), url: card?.url ?? `https://github.com/${view.prKey.replace("#", "/pull/")}`,
    title: card?.title ?? "t", terminalId: view.terminalId, createdAt: view.startedAt, startedAt: view.startedAt,
    headSha: view.reviewedSha, reviewedSha: view.reviewedSha, phase: state === "closed" ? "closed" : "active", state: LEGACY[state],
    turns, verdictHistory, previousTerminalIds: view.olderSessions.map((session) => session.terminalId), sendWarning: view.sendWarning,
    verdict: view.verdict ? {
      kind: view.verdict.kind, phrase: "p", expected: view.verdict.expected, sentAt: view.verdict.sentAt, headSha: view.verdict.headSha,
      readback: { status: view.verdict.readback.status === "posting-late" ? "posting" : view.verdict.readback.status, review: view.verdict.readback.review, checkedAt: CONTRACT_NOW },
    } : null,
  };
  let term;
  switch (state) {
    case "closed": term = undefined; break;
    case "gone": term = view.sendBlockedReason === "exited" ? termBase(view, { alive: false, exited: true, codexForeground: null }) : undefined; break;
    case "launching": term = termBase(view, { codexForeground: null, agentSessionId: null }); break;
    case "didnt-start": term = termBase(view, { codexForeground: false, agentSessionId: null, shellAtPrompt: true }); break;
    case "reviewing": term = termBase(view, { activityState: "running", busyEvidenceAt: view.turnStartedAt }); break;
    case "asking": term = termBase(view, { activityState: "waiting", busyEvidenceAt: view.turnStartedAt, waitingAt: view.turnEndedAt }); break;
    case "posting": term = termBase(view, unconfirmed ? { activityState: "finished", busyEvidenceAt: at(30) } : { activityState: "running", busyEvidenceAt: view.turnStartedAt }); break;
    case "codex-exited": term = termBase(view, { codexForeground: false, canResume: view.exited.canResume, codexAbsentSince: atMs(60_000), shellAtPrompt: true }); break;
    default: term = termBase(view, {
      activityState: "finished", busyEvidenceAt: view.turnStartedAt, idleEvidenceAt: view.turnEndedAt,
      // a settled run whose Codex exited (shell open) keeps its resume path
      ...(["posted", "matched", "acked"].includes(state) && view.exited ? { codexForeground: false, canResume: view.exited.canResume, codexAbsentSince: atMs(60_000), shellAtPrompt: true } : {}),
    });
  }
  return { record, term };
}

function inputsFor(cards) {
  const tracked = {}, pulls = {}, reviewsByKey = {}, compareByKey = {}, runsByKey = {}, termByRunId = {};
  const requestedKeys = new Set();
  for (const card of cards) {
    const pull = {
      repository: card.repository, number: card.number, title: card.title, author: card.author, state: card.state, isDraft: card.isDraft,
      headSha: card.headSha, headRef: card.headRef, baseRef: card.baseRef, headRepository: card.headRepository, additions: card.additions,
      deletions: card.deletions, changedFiles: card.changedFiles, updatedAt: card.updatedAt, closedAt: card.closedAt,
      mergedAt: card.state === "merged" ? card.closedAt : null,
    };
    pulls[card.key] = pull;
    tracked[card.key] = { firstRequestedAt: card.requestedAt, lastRequestedAt: CONTRACT_NOW, absentPolls: card.requested ? 0 : 1, requestedBy: card.requestedBy, pull };
    if (card.requested) requestedKeys.add(card.key);
    const reviews = [];
    if (card.myReview) {
      reviews.push({ id: card.myReview.id, user: { id: ME.id, login: ME.login, type: "User" }, state: card.myReview.state, submittedAt: card.myReview.submittedAt, commitId: card.myReview.commitId, bodyLength: 240 });
      // Noise the filters must ignore: a later thread reply and a pending draft.
      reviews.push({ id: card.myReview.id + 1, user: { id: ME.id, login: ME.login, type: "User" }, state: "COMMENTED", submittedAt: CONTRACT_NOW, commitId: card.headSha, bodyLength: 0 });
      reviews.push({ id: card.myReview.id + 2, user: { id: ME.id, login: ME.login, type: "User" }, state: "PENDING", submittedAt: CONTRACT_NOW, commitId: card.headSha, bodyLength: 50 });
    }
    // card.approval.by is newest first: the first approver approved last.
    (card.approval?.by ?? []).forEach((login, i) => reviews.push({
      id: 950 + i, user: { id: String(41_000_001 + i), login, type: login.endsWith("[bot]") ? "Bot" : "User" }, state: "APPROVED",
      submittedAt: at(60 + i), commitId: card.approval.stale ? "0".repeat(40) : card.headSha, bodyLength: 0,
    }));
    // Noise: another reviewer's change request is neither the viewer's review nor an approval.
    reviews.push({ id: 901, user: { id: "4242", login: "someone-else", type: "User" }, state: "CHANGES_REQUESTED", submittedAt: at(5), commitId: card.headSha, bodyLength: 0 });
    reviewsByKey[card.key] = reviews;
    if (card.newCommits > 0) {
      const base = card.tag.kind === "re-requested" ? card.run?.verdict?.headSha ?? card.myReview?.commitId : card.run?.reviewedSha;
      compareByKey[card.key] = { base, head: card.headSha, aheadBy: card.newCommits, status: "ahead" };
    }
    if (card.run) {
      const { record, term } = runFixture(card.run, card);
      runsByKey[card.key] = record;
      if (term) termByRunId[record.id] = term;
    }
  }
  return { tracked, pulls, reviewsByKey, compareByKey, runsByKey, termByRunId, requestedKeys, me: ME, now: CONTRACT_NOW, skipped: {}, liveTerminalIds: new Set() };
}

// --- 1. the contract's own snapshots, rebuilt from raw inputs -------------------

{
  const queue = deriveQueue(inputsFor(SNAPSHOT_EXAMPLE.cards));
  same("SNAPSHOT_EXAMPLE cards reproduce exactly (every tag kind, section and order)", queue.cards, SNAPSHOT_EXAMPLE.cards);
  same("SNAPSHOT_EXAMPLE stacks reproduce (DEX chain of 3, ARI [Review all 2])", queue.stacks, SNAPSHOT_EXAMPLE.stacks);
  same("SNAPSHOT_EXAMPLE counts", queue.counts, SNAPSHOT_EXAMPLE.counts);
  same("SNAPSHOT_EXAMPLE preview = first failed card", queue.preview, SNAPSHOT_EXAMPLE.preview);
  same("SNAPSHOT_EXAMPLE concurrency", queue.concurrency, SNAPSHOT_EXAMPLE.concurrency);
  check("no drops on the main board", queue.drops.length === 0, JSON.stringify(queue.drops));
  shapeOk("derived main snapshot satisfies assertSnapshotShape", () => assertSnapshotShape(snapshotOf(queue)));
}
for (const name of ["empty", "stale"]) {
  const variant = SNAPSHOT_VARIANTS[name];
  const queue = deriveQueue(inputsFor(variant.cards));
  same(`SNAPSHOT_VARIANTS.${name} cards/counts/preview reproduce`, { cards: queue.cards, counts: queue.counts, preview: queue.preview, stacks: queue.stacks },
    { cards: variant.cards, counts: variant.counts, preview: variant.preview, stacks: variant.stacks });
  shapeOk(`derived ${name} snapshot satisfies assertSnapshotShape`, () => assertSnapshotShape(snapshotOf(queue, variant)));
}
{
  const queue = deriveQueue({ tracked: {}, pulls: {}, runsByKey: {}, me: ME, now: CONTRACT_NOW });
  same("an empty queue derives the 'none' variant", { cards: queue.cards, stacks: queue.stacks, counts: queue.counts, preview: queue.preview },
    { cards: [], stacks: [], counts: SNAPSHOT_VARIANTS.none.counts, preview: null });
}

// Every RunView example/variant, derived from its raw record + evidence.
const PULL_FOR_RUN = {
  [RUN_EXAMPLES.launching.prKey]: { state: "open", headSha: RUN_EXAMPLES.launching.reviewedSha },
  [RUN_VARIANTS["merged-matched"].prKey]: SNAPSHOT_EXAMPLE.cards.find((card) => card.key === RUN_VARIANTS["merged-matched"].prKey),
};
for (const [name, expected] of [...Object.entries(RUN_EXAMPLES), ...Object.entries(RUN_VARIANTS).map(([n, v]) => [`variant ${n}`, v])]) {
  const card = SNAPSHOT_EXAMPLE.cards.find((item) => item.key === expected.prKey);
  const pull = PULL_FOR_RUN[expected.prKey] ?? card ?? { state: "open", headSha: expected.reviewedSha };
  const { record, term } = runFixture(expected, card);
  const view = deriveRunState(record, term, pull, CONTRACT_NOW, { liveTerminalIds: new Set(), myReview: RUN_EXAMPLE_REVIEWS[expected.state] ?? null });
  same(`RunView ${name} derives exactly`, view, expected);
  shapeOk(`RunView ${name} satisfies assertRunShape`, () => assertRunShape(view));
}

// --- 2. table-driven rules --------------------------------------------------------

const H = { a: hex("a1"), b: hex("b2"), c: hex("c3"), d: hex("d4") };
let serial = 0;
function pr(fields = {}) {
  const number = fields.number ?? 12_000 + (++serial);
  return {
    repository: REPO, number, title: `PR ${number}`, author: { login: "dex-acme", avatarUrl: "" }, state: "open", isDraft: false,
    headSha: H.a, headRef: `dex/branch-${number}`, baseRef: "main", headRepository: REPO, additions: 1, deletions: 1, changedFiles: 1,
    updatedAt: at(30), closedAt: null, mergedAt: null, ...fields,
  };
}
const keyOf = (pull) => `${pull.repository}#${pull.number}`;
// A PR whose detail, read a minute ago, lists you: how the poll confirms a
// re-request the search shows soon after your review.
const relisted = (fields = {}) => pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: at(1), ...fields });
const term = (fields = {}) => ({
  alive: true, exited: false, activityState: "finished", codexForeground: true, shellAtPrompt: false, agentSessionId: SESSION,
  busyEvidenceAt: at(9), idleEvidenceAt: at(5), waitingAt: null, canResume: true, sendInFlight: false, ...fields,
});
function runOf(pull, fields = {}) {
  const id = fields.id ?? runId(++serial);
  return {
    id, identityKey: IDENTITY_KEY, prKey: keyOf(pull), repository: pull.repository, number: pull.number, url: `https://github.com/${keyOf(pull).replace("#", "/pull/")}`,
    title: pull.title, terminalId: fields.terminalId ?? uuid(++serial), createdAt: at(10), startedAt: at(10), headSha: H.a, reviewedSha: H.a,
    phase: "active", state: "finished", turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9), endedAt: at(5), endState: "finished" }],
    verdict: null, verdictHistory: [], previousTerminalIds: [], ...fields,
  };
}
function mine(state, minutesAgo, fields = {}) {
  return { id: 5_000_000 + (++serial), user: { id: ME.id, login: ME.login, type: "User" }, state, submittedAt: at(minutesAgo), commitId: H.a, bodyLength: 80, ...fields };
}
function queueOf(entries, extra = {}) {
  const input = { tracked: {}, pulls: {}, reviewsByKey: {}, compareByKey: {}, runsByKey: {}, termByRunId: {}, requestedKeys: new Set(), me: ME, now: CONTRACT_NOW, skipped: {}, ...extra };
  for (const entry of entries) {
    const key = keyOf(entry.pull);
    input.pulls[key] = entry.pull;
    input.tracked[key] = { firstRequestedAt: at(100), lastRequestedAt: at(1), absentPolls: entry.requested === false ? 1 : 0, requestedBy: entry.requestedBy ?? null, pull: entry.pull, ...entry.tracked };
    if (entry.requested !== false) input.requestedKeys.add(key);
    if (entry.reviews) input.reviewsByKey[key] = entry.reviews;
    if (entry.compare) input.compareByKey[key] = entry.compare;
    if (entry.run) { input.runsByKey[key] = entry.run; if (entry.term !== undefined) input.termByRunId[entry.run.id] = entry.term; }
  }
  const queue = deriveQueue(input);
  shapeOk(`  (shape) ${entries.map((entry) => entry.pull.number).join(",")}`, () => assertSnapshotShape(snapshotOf(queue)));
  return queue;
}
const cardOf = (queue, pull) => queue.cards.find((card) => card.key === keyOf(pull)) ?? null;
function tagCase(name, entry, want, extra) {
  const queue = queueOf([entry], extra);
  const card = cardOf(queue, entry.pull);
  const got = card && Object.fromEntries(Object.keys(want).map((key) => [key, key === "tag" ? card.tag.label : key === "runState" ? card.run?.state : card[key]]));
  same(name, got, want);
  return card;
}

{
  const p = pr();
  tagCase("N  requested, no review/run → NEW in needYou [review]", { pull: p }, { section: "needYou", tag: "NEW", primary: "review", requested: true });
  const q = pr({ isDraft: true });
  tagCase("M  requested draft → DRAFT in waitingOnAuthor [review, skip]", { pull: q }, { section: "waitingOnAuthor", tag: "DRAFT", actions: ["review", "skip", "openOnGithub"] });
  const r = pr({ headSha: H.a });
  tagCase("L  requested + my review on the same head → RE-REQUESTED · no new commits", { pull: r, reviews: [mine("COMMENTED", 60)] },
    { section: "needYou", tag: "RE-REQUESTED", note: "no new commits", newCommits: 0, primary: "review" });
  const s = pr({ headSha: H.b });
  tagCase("L  … head moved with a compare → '3 new commits'", { pull: s, reviews: [mine("APPROVED", 60)], compare: { base: H.a, head: H.b, aheadBy: 3, status: "ahead" } },
    { tag: "RE-REQUESTED", note: "3 new commits", newCommits: 3, forcePushed: false });
  const t = pr({ headSha: H.b });
  tagCase("L  … diverged compare → force-pushed (no count)", { pull: t, reviews: [mine("COMMENTED", 60)], compare: { base: H.a, head: H.b, aheadBy: 0, status: "diverged" } },
    { note: "force-pushed", newCommits: null, forcePushed: true });
  const u = pr({ headSha: H.b });
  tagCase("L  … moved head without a compare yet → 'new commits'", { pull: u, reviews: [mine("COMMENTED", 60)] }, { note: "new commits", newCommits: null });
  const v = relisted();
  const vRun = runOf(v);
  tagCase("L  requested + matched live run → RE-REQUESTED [reReview]", {
    pull: v, reviews: [mine("COMMENTED", 4)], term: term(),
    run: { ...vRun, verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(5), headSha: H.a, readback: { status: "matched", review: { id: 7, state: "COMMENTED", submittedAt: at(4), commitId: H.a } } },
      turns: [...vRun.turns, { seq: 2, kind: "verdict", startedAt: at(5), confirmedAt: at(5), endedAt: at(4) }] },
  }, { tag: "RE-REQUESTED", primary: "reReview", actions: ["reReview", "open", "openOnGithub"], runState: "matched" });
  // The session's Codex then exited (a shell that outlived it): the verdict
  // stays settled and marks the run exited, so a re-review starts a fresh
  // session instead of pasting into the bare shell.
  const w = relisted({ headSha: H.b });
  const wRun = runOf(w);
  const matchedRun = {
    ...wRun, verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(5), headSha: H.a, readback: { status: "matched", review: { id: 8, state: "COMMENTED", submittedAt: at(4), commitId: H.a } } },
    turns: [...wRun.turns, { seq: 2, kind: "verdict", startedAt: at(5), confirmedAt: at(5), endedAt: at(4) }],
  };
  const gone = { codexForeground: false, codexAbsentSince: atMs(60_000), shellAtPrompt: true };
  const wCard = tagCase("L  requested + matched live run whose Codex exited → RE-REQUESTED [reReview], still matched", {
    pull: w, reviews: [mine("COMMENTED", 4)], term: term(gone), run: matchedRun,
  }, { tag: "RE-REQUESTED", primary: "reReview", runState: "matched" });
  check("L  … the run is live but exited {canResume:true} and blocks sends with 'exited'",
    wCard?.run.live === true && wCard.run.exited?.canResume === true && wCard.run.sendBlockedReason === "exited", JSON.stringify(wCard?.run.exited));
  shapeOk("L  … the exited matched RunView satisfies assertRunShape", () => assertRunShape(wCard.run));
  const flapping = cardOf(queueOf([{ pull: w, reviews: [mine("COMMENTED", 4)], term: term({ ...gone, codexAbsentSince: atMs(QUEUE_TIMINGS.codexExitStableMs - 1) }), run: matchedRun }]), w);
  check("L  … a not-yet-stable absence blocks sends but is not exited yet",
    flapping?.run.exited === null && flapping.run.sendBlockedReason === "exited", JSON.stringify(flapping?.run.exited));
  const x = pr();
  const xRun = runOf(x);
  const xCard = tagCase("O  matched verdict, Codex exited (shell open), not requested → settled [skip, resume, open]", {
    pull: x, requested: false, reviews: [mine("COMMENTED", 4)], term: term(gone),
    run: { ...xRun, verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(5), headSha: H.a, readback: { status: "matched", review: { id: 9, state: "COMMENTED", submittedAt: at(4), commitId: H.a } } },
      turns: [...xRun.turns, { seq: 2, kind: "verdict", startedAt: at(5), confirmedAt: at(5), endedAt: at(4) }] },
  }, { section: "waitingOnAuthor", primary: "open", actions: ["skip", "resume", "open", "openOnGithub"], runState: "matched" });
  check("O  … not a CODEX EXITED card", xCard?.tag.kind !== "codex-exited", xCard?.tag.kind);
}
{
  const p = pr();
  const card = tagCase("K  confirmed finished turn → READY [open, restart]", { pull: p, run: runOf(p), term: term() },
    { section: "needYou", tag: "READY", primary: "open", runState: "ready" });
  check("K  READY run can send and shows 'finished HH:MM'", card.run.canSend && card.run.headerText === `finished ${new Date(Date.parse(at(5))).toTimeString().slice(0, 5)}`, card.run.headerText);
  const q = pr({ headSha: H.b });
  tagCase("J  READY with a moved head → UPDATED SINCE REVIEW · 2 new commits [reReview]", { pull: q, run: runOf(q), term: term(), compare: { base: H.a, head: H.b, aheadBy: 2, status: "ahead" } },
    { section: "needYou", tag: "UPDATED SINCE REVIEW", note: "2 new commits", newCommits: 2, primary: "reReview" });
  const r = pr({ headSha: H.b });
  tagCase("J  … force-pushed", { pull: r, run: runOf(r), term: term(), compare: { base: H.a, head: H.b, aheadBy: 0, status: "diverged" } },
    { tag: "UPDATED SINCE REVIEW", note: "force-pushed", forcePushed: true, newCommits: null });
  const s = pr();
  tagCase("G  waiting activity → ASKING [open]", { pull: s, run: runOf(s, { turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9) }] }), term: term({ activityState: "waiting", waitingAt: at(2) }) },
    { section: "needYou", tag: "ASKING", primary: "open", runState: "asking" });
  const t = pr();
  tagCase("E  running turn → REVIEWING ⟳7m", { pull: t, run: runOf(t, { turns: [{ seq: 1, kind: "review", startedAt: at(7.5), confirmedAt: at(7) }] }), term: term({ activityState: "running", busyEvidenceAt: at(1) }) },
    { section: "running", tag: "REVIEWING ⟳7m", runState: "reviewing" });
  const u = pr();
  const uRun = runOf(u, { turns: [{ seq: 1, kind: "review", startedAt: atMs(3_000) }] });
  tagCase("D  launch <15 s without evidence → REVIEWING ⟳0m (launching)", { pull: u, run: uRun, term: term({ activityState: "idle", busyEvidenceAt: null, idleEvidenceAt: null }) },
    { section: "running", tag: "REVIEWING ⟳0m", runState: "launching" });
  const w = pr();
  const reReviewRun = runOf(w, { reviewedSha: H.b, turns: [{ seq: 1, kind: "review", startedAt: at(40), confirmedAt: at(40), endedAt: at(30) }, { seq: 2, kind: "reReview", startedAt: at(3), confirmedAt: at(3), headSha: H.b, previousReviewedSha: H.a }] });
  const rereview = tagCase("E  re-review turn → RE-REVIEWING ⟳3m [open]", { pull: { ...w, headSha: H.b }, run: reReviewRun, term: term({ activityState: "running", busyEvidenceAt: at(1) }) },
    { section: "running", tag: "RE-REVIEWING ⟳3m", actions: ["open", "openOnGithub"] });
  check("E  re-review header names both shas", rereview.run.headerText === `re-reviewing ${sha7(H.b)} · you last reviewed ${sha7(H.a)}` && rereview.run.rereviewing, rereview.run.headerText);
}
function verdictRun(pull, status, sentAt, extra = {}) {
  const base = runOf(pull);
  return {
    ...base, ...extra,
    verdict: { kind: extra.kind ?? "postFindings", expected: VERDICT_EXPECTED[extra.kind ?? "postFindings"], sentAt, headSha: pull.headSha, readback: { status, review: extra.review ?? null, checkedAt: CONTRACT_NOW } },
    turns: [...base.turns, { seq: 2, kind: "verdict", startedAt: sentAt, confirmedAt: sentAt, endedAt: extra.endedAt ?? null }],
  };
}
{
  const p = pr();
  tagCase("F  verdict sent, GitHub not yet → POSTING (running)", { pull: p, run: verdictRun(p, "posting", at(1)), term: term({ activityState: "running", busyEvidenceAt: at(0.5) }) },
    { section: "running", tag: "POSTING", runState: "posting" });
  const q = pr();
  const late = tagCase("I  POSTING · 5m+ at exactly 5 minutes", { pull: q, run: verdictRun(q, "posting", atMs(QUEUE_TIMINGS.postingLateMs), { endedAt: at(4) }), term: term({ idleEvidenceAt: at(4) }) },
    { section: "needYou", tag: "POSTING · 5m+", runState: "posting-late" });
  check("I  posting-late can send again and says GitHub has no review", late.run.canSend && late.run.headerText === "GitHub has no review yet — check the session");
  const r = pr();
  tagCase("F  … 1 ms before 5 minutes is still POSTING", { pull: r, run: verdictRun(r, "posting", atMs(QUEUE_TIMINGS.postingLateMs - 1)), term: term({ activityState: "running", busyEvidenceAt: at(0.5) }) },
    { tag: "POSTING" });
  const s = pr();
  const review = { id: 11, state: "COMMENTED", submittedAt: at(3), commitId: H.a };
  tagCase("O  matched postFindings, no longer requested → COMMENTED ✓ HH:MM", { pull: s, requested: false, reviews: [mine("COMMENTED", 3)], run: verdictRun(s, "matched", at(4), { review, endedAt: at(3) }), term: term() },
    { section: "waitingOnAuthor", tag: `COMMENTED ✓ ${new Date(Date.parse(at(3))).toTimeString().slice(0, 5)}`, primary: "open", actions: ["skip", "open", "openOnGithub"] });
  const t = pr();
  tagCase("O  matched approve → APPROVED ✓ in approved (not waiting on author)", { pull: t, requested: false, run: verdictRun(t, "matched", at(4), { kind: "approve", review: { ...review, state: "APPROVED" }, endedAt: at(3) }), term: term() },
    { section: "approved", tag: "APPROVED ✓", primary: "open", actions: ["skip", "open", "openOnGithub"] });
  const t2 = pr();
  tagCase("O  acked disagreement GitHub shows as APPROVED → approved", { pull: t2, requested: false, run: verdictRun(t2, "acked", at(4), { review: { ...review, state: "APPROVED" }, endedAt: at(3) }), term: term() },
    { section: "approved", tag: "APPROVED", runState: "acked" });
  const u = pr();
  const disagree = tagCase("A  CHANGES_REQUESTED after Post findings → FAILED · GITHUB DISAGREES [open, ack]", {
    pull: u, requested: false, run: verdictRun(u, "disagrees", at(4), { review: { ...review, state: "CHANGES_REQUESTED" }, endedAt: at(3) }), term: term(),
  }, { section: "failed", tag: "GITHUB DISAGREES", primary: "open", actions: ["openOnGithub", "ack", "open"] });
  check("A  disagree copy names GitHub's state, sha and the choice", disagree.tag.detail === `GitHub shows CHANGES_REQUESTED at ${sha7(H.a)} · you chose Post findings, no verdict`, disagree.tag.detail);
  const w = pr();
  tagCase("O  acked disagreement → CHANGES REQUESTED in waitingOnAuthor", { pull: w, requested: false, run: verdictRun(w, "acked", at(4), { review: { ...review, state: "CHANGES_REQUESTED" }, endedAt: at(3) }), term: term() },
    { section: "waitingOnAuthor", tag: "CHANGES REQUESTED", runState: "acked" });
  const x = pr();
  tagCase("O  matched verdict survives a dead session (no CODEX EXITED after reboot)", { pull: x, requested: false, run: verdictRun(x, "matched", at(4), { review, endedAt: at(3) }), term: undefined },
    { section: "waitingOnAuthor", primary: "link", runState: "matched" });
  // The readback is frozen once it settles: the viewer's own newer review, or
  // the same review in a new state, decides the section and tag.
  const view = (r) => ({ id: r.id, state: r.state, submittedAt: r.submittedAt, commitId: r.commitId });
  const o1 = pr();
  const findings = mine("COMMENTED", 3);
  tagCase("O  matched Post findings, then approved on GitHub without a re-request → approved", {
    pull: o1, requested: false, reviews: [findings, mine("APPROVED", 1)], run: verdictRun(o1, "matched", at(4), { review: view(findings), endedAt: at(3) }), term: term(),
  }, { section: "approved", tag: "APPROVED ✓", runState: "matched" });
  const o2 = pr();
  const approval = mine("APPROVED", 3);
  tagCase("O  matched Approve that GitHub since dismissed (same review) → waitingOnAuthor", {
    pull: o2, requested: false, reviews: [{ ...approval, state: "DISMISSED" }], run: verdictRun(o2, "matched", at(4), { kind: "approve", review: view(approval), endedAt: at(3) }), term: term(),
  }, { section: "waitingOnAuthor", tag: "DISMISSED" });
  const o3 = pr();
  const approval3 = mine("APPROVED", 3);
  tagCase("O  matched Approve, then changes requested on GitHub → waitingOnAuthor", {
    pull: o3, requested: false, reviews: [approval3, mine("CHANGES_REQUESTED", 1)], run: verdictRun(o3, "matched", at(4), { kind: "approve", review: view(approval3), endedAt: at(3) }), term: term(),
  }, { section: "waitingOnAuthor", tag: "CHANGES REQUESTED" });
  const o4 = pr();
  const disagreed = mine("COMMENTED", 3);
  tagCase("O  acked disagreement, then approved on GitHub → APPROVED ✓ in approved", {
    pull: o4, requested: false, reviews: [disagreed, mine("APPROVED", 1)], run: verdictRun(o4, "acked", at(4), { kind: "approve", review: view(disagreed), endedAt: at(3) }), term: term(),
  }, { section: "approved", tag: "APPROVED ✓", runState: "acked" });
  const o5 = pr();
  const ackedApproval = mine("APPROVED", 3);
  tagCase("O  acked readback that is still the latest review keeps its unconfirmed tag", {
    pull: o5, requested: false, reviews: [ackedApproval], run: verdictRun(o5, "acked", at(4), { review: view(ackedApproval), endedAt: at(3) }), term: term(),
  }, { section: "approved", tag: "APPROVED", runState: "acked" });
  const o6 = pr();
  const settledFindings = mine("COMMENTED", 3, { bodyLength: 0 }); // not substantive, so myReview is the older approval
  tagCase("O  an older review never overrides the readback", {
    pull: o6, requested: false, reviews: [mine("APPROVED", 9), settledFindings], run: verdictRun(o6, "matched", at(4), { review: view(settledFindings), endedAt: at(3) }), term: term(),
  }, { section: "waitingOnAuthor", runState: "matched" });
}
{
  const p = pr();
  tagCase("H  Codex gone with a session id → CODEX EXITED · shell open [resume, restart]", { pull: p, run: runOf(p), term: term({ codexForeground: false, canResume: true }) },
    { section: "needYou", tag: "CODEX EXITED", primary: "resume", actions: ["resume", "restart", "open"] });
  const q = pr();
  tagCase("H  … not resumable → [restart, open]", { pull: q, run: runOf(q), term: term({ codexForeground: false, canResume: false }) },
    { tag: "CODEX EXITED", primary: "restart", actions: ["restart", "open"] });
  const r = pr();
  const flap = tagCase("A4 Codex absent for <10 s stays READY but blocks the send", { pull: r, run: runOf(r), term: term({ codexForeground: false, codexAbsentSince: atMs(QUEUE_TIMINGS.codexExitStableMs - 1) }) },
    { tag: "READY" });
  check("A4 … with sendBlockedReason 'exited'", flap.run.sendBlockedReason === "exited" && !flap.run.canSend);
  const s = pr();
  tagCase("H  no registry session → CODEX EXITED · session ended [restart]", { pull: s, run: runOf(s), term: undefined },
    { tag: "CODEX EXITED", primary: "restart", actions: ["restart", "openOnGithub"], runState: "gone" });
  const t = pr();
  const launch = (startedMs, fields = {}) => runOf(t, { turns: [{ seq: 1, kind: "review", startedAt: atMs(startedMs) }], ...fields });
  const shell = term({ activityState: "idle", codexForeground: false, agentSessionId: null, busyEvidenceAt: null, idleEvidenceAt: null, shellAtPrompt: true });
  same("B  launch at 14.999 s without evidence is still launching", deriveRunState(launch(QUEUE_TIMINGS.launchConfirmMs - 1), shell, t, CONTRACT_NOW).state, "launching");
  tagCase("B  launch at 15 s without evidence → FAILED · DIDN'T START [retry, open]", { pull: t, run: launch(QUEUE_TIMINGS.launchConfirmMs), term: shell },
    { section: "failed", tag: "DIDN'T START", primary: "retry", actions: ["retry", "open"] });
  same("B  a late busy signal clears DIDN'T START → reviewing", deriveRunState(launch(60_000), { ...shell, codexForeground: true, activityState: "running", busyEvidenceAt: atMs(10_000) }, t, CONTRACT_NOW).state, "reviewing");
  const u = pr();
  const confirmedNoSession = runOf(u, { turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9) }] });
  same("A4 confirmed turn, no Codex and no session id → codex-exited (no resume)", (() => {
    const view = deriveRunState(confirmedNoSession, term({ codexForeground: false, agentSessionId: null, activityState: "idle" }), u, CONTRACT_NOW);
    return [view.state, view.exited];
  })(), ["codex-exited", { canResume: false }]);
}
{
  const merged = pr({ state: "merged", closedAt: at(60), mergedAt: at(60) });
  tagCase("C  merged with my review → DONE · LAST 24H · merged HH:MM", { pull: merged, requested: false, reviews: [mine("APPROVED", 90)] },
    { section: "doneToday", tag: "MERGED", note: `merged ${new Date(Date.parse(at(60))).toTimeString().slice(0, 5)}`, primary: "link" });
  const closed = pr({ state: "closed", closedAt: at(60) });
  tagCase("C  closed without a review → CLOSED UPSTREAM", { pull: closed, requested: false }, { section: "closedUpstream", tag: "CLOSED" });
  const closedLive = pr({ state: "closed", closedAt: at(60) });
  tagCase("C  closed with a live session → '· session still open' [open]", { pull: closedLive, requested: false, run: runOf(closedLive), term: term() },
    { note: `closed ${new Date(Date.parse(at(60))).toTimeString().slice(0, 5)} · session still open`, primary: "open", actions: ["open", "openOnGithub"] });
  const old = pr({ state: "merged", closedAt: at(24 * 60 + 1), mergedAt: at(24 * 60 + 1) });
  const oldQueue = queueOf([{ pull: old, requested: false, reviews: [mine("APPROVED", 2000)] }]);
  check("C  merged >24 h ago without a live session → dropped (closed-24h)", !cardOf(oldQueue, old) && oldQueue.drops.some((d) => d.key === keyOf(old) && d.reason === "closed-24h"));
  const oldLive = pr({ state: "merged", closedAt: at(24 * 60 + 1), mergedAt: at(24 * 60 + 1) });
  check("C  … but kept while its session is live", !!cardOf(queueOf([{ pull: oldLive, requested: false, run: runOf(oldLive), term: term() }]), oldLive));
}
{
  // A hibernated session (the Reviews sweep): the run closed with
  // hibernated {at, terminalId}, its terminal kept and reporting hibernated.
  const sleeping = (pull, hibernatedAt, fields = {}) => {
    const run = runOf(pull, { phase: "closed", closedAt: hibernatedAt, state: "interrupted", ...fields });
    return { run: { ...run, hibernated: { at: hibernatedAt, terminalId: run.terminalId } }, term: term({ alive: false, hibernated: true, codexForeground: false }) };
  };
  const clockOf = (iso) => new Date(Date.parse(iso)).toTimeString().slice(0, 5);
  const merged = pr({ state: "merged", closedAt: at(90), mergedAt: at(90) });
  tagCase("C  merged with a hibernated session → [restore] '· session closed'", { pull: merged, requested: false, reviews: [mine("APPROVED", 100)], ...sleeping(merged, at(55)) },
    { section: "doneToday", tag: "MERGED", note: `merged ${clockOf(at(90))} · session closed`, primary: "restore", actions: ["restore", "openOnGithub"], runState: "closed" });
  const closed = pr({ state: "closed", closedAt: at(90) });
  tagCase("C  closed with a hibernated session → [restore]", { pull: closed, requested: false, ...sleeping(closed, at(55)) },
    { section: "closedUpstream", tag: "CLOSED", note: `closed ${clockOf(at(90))} · session closed`, primary: "restore", actions: ["restore", "openOnGithub"] });
  const gone = pr({ state: "merged", closedAt: at(90), mergedAt: at(90) });
  const goneRun = sleeping(gone, at(55));
  tagCase("C  … whose terminal is gone → [link], no Restore", { pull: gone, requested: false, run: goneRun.run, term: undefined },
    { primary: "link", actions: ["openOnGithub"] });
  const awake = pr({ state: "merged", closedAt: at(90), mergedAt: at(90) });
  tagCase("C  … whose terminal is not hibernated (woken elsewhere) → no Restore", { pull: awake, requested: false, run: sleeping(awake, at(55)).run, term: term({ alive: false, exited: true }) },
    { primary: "link", actions: ["openOnGithub"] });
  const manual = pr({ state: "merged", closedAt: at(90), mergedAt: at(90) });
  tagCase("C  a closed run without the mark (Close session) → no Restore", { pull: manual, requested: false, run: runOf(manual, { phase: "closed", closedAt: at(50) }), term: term({ alive: false, hibernated: true }) },
    { primary: "link", actions: ["openOnGithub"] });
  // Retention: a day past the later of the close and the hibernation.
  const late = pr({ state: "merged", closedAt: at(24 * 60 + 30), mergedAt: at(24 * 60 + 30) });
  const lateQueue = queueOf([{ pull: late, requested: false, ...sleeping(late, at(24 * 60 - 10)) }]);
  check("C  merged >24 h ago but hibernated <24 h ago → kept with [restore]", cardOf(lateQueue, late)?.primary === "restore" && !lateQueue.drops.some((d) => d.key === keyOf(late)));
  const expired = pr({ state: "merged", closedAt: at(24 * 60 + 30), mergedAt: at(24 * 60 + 30) });
  const expiredQueue = queueOf([{ pull: expired, requested: false, ...sleeping(expired, at(24 * 60 + 1)) }]);
  check("C  … and dropped a day past the hibernation (closed-24h)", !cardOf(expiredQueue, expired) && expiredQueue.drops.some((d) => d.key === keyOf(expired) && d.reason === "closed-24h"));
  const unmarked = pr({ state: "merged", closedAt: at(24 * 60 + 30), mergedAt: at(24 * 60 + 30) });
  const unmarkedQueue = queueOf([{ pull: unmarked, requested: false, ...sleeping(unmarked, at(24 * 60 - 10)), term: undefined }]);
  check("C  a hibernation whose terminal is gone never extends the drop", unmarkedQueue.drops.some((d) => d.key === keyOf(unmarked) && d.reason === "closed-24h"));
  const reopened = pr({ state: "open" });
  const reopenedCard = cardOf(queueOf([{ pull: reopened, requested: true, ...sleeping(reopened, at(55)) }]), reopened);
  check("C  a reopened PR's hibernated run never offers Restore (Review starts afresh)", reopenedCard && reopenedCard.primary === "review" && !reopenedCard.actions.includes("restore"),
    JSON.stringify(reopenedCard && { primary: reopenedCard.primary, actions: reopenedCard.actions }));
}
{
  // P: my review, not requested, no run.
  for (const [state, label, section] of [["APPROVED", "APPROVED ✓", "approved"], ["CHANGES_REQUESTED", "CHANGES REQUESTED", "waitingOnAuthor"], ["DISMISSED", "DISMISSED", "waitingOnAuthor"]]) {
    const p = pr();
    tagCase(`P  my ${state} review, un-requested → ${label} (${section})`, { pull: p, requested: false, reviews: [mine(state, 30)] },
      { section, tag: label, primary: "link", actions: ["skip", "openOnGithub"] });
  }
  const moved = pr({ headSha: H.b });
  tagCase("P  my APPROVED review on an older head (author pushed since) stays in approved", { pull: moved, requested: false, reviews: [mine("APPROVED", 30)] },
    { section: "approved", tag: "APPROVED ✓" });
  const draft = pr({ isDraft: true });
  tagCase("P  my APPROVED review on an un-requested draft → approved", { pull: draft, requested: false, reviews: [mine("APPROVED", 30)] },
    { section: "approved", tag: "APPROVED ✓" });
  const later = pr();
  tagCase("P  a newer COMMENTED review after my approval → waiting on author", { pull: later, requested: false, reviews: [mine("APPROVED", 30), mine("COMMENTED", 10)] },
    { section: "waitingOnAuthor" });
  const again = pr();
  tagCase("L  re-requested after my approval → RE-REQUESTED in needYou (not approved)", { pull: again, reviews: [mine("APPROVED", 30)] },
    { section: "needYou", tag: "RE-REQUESTED" });
  const p = pr();
  tagCase("P  my COMMENTED review with a body → COMMENTED ✓ HH:MM", { pull: p, requested: false, reviews: [mine("COMMENTED", 30)] },
    { tag: `COMMENTED ✓ ${new Date(Date.parse(at(30))).toTimeString().slice(0, 5)}` });
}
{
  // Q / A9: never drop on bad data.
  const fresh = at(0.5);
  // reviewsCheckedAt: the detail's reviews read proved the viewer has none.
  const base = (fields) => ({ requested: false, tracked: { absentPolls: 2, lastRequestedAt: at(5), lastCheckedAt: fresh, reviewsCheckedAt: fresh, myReview: null }, ...fields });
  const p = pr({ requestedReviewerIds: ["4242"] });
  const dropped = queueOf([base({ pull: p })]);
  check("Q  2 complete absent polls + fresh detail without me + no review/run → dropped (unrequested)", !cardOf(dropped, p) && dropped.drops.some((d) => d.key === keyOf(p) && d.reason === "unrequested"));
  const q = pr({ requestedReviewerIds: ["4242"] });
  tagCase("Q  only 1 absent poll → kept as NEW (requested:false)", base({ pull: q, tracked: { absentPolls: 1, lastRequestedAt: at(5), lastCheckedAt: fresh } }),
    { section: "needYou", tag: "NEW", requested: false });
  const r = pr({ requestedReviewerIds: ["4242"] });
  tagCase("Q  detail older than the last search hit → kept", base({ pull: r, tracked: { absentPolls: 3, lastRequestedAt: at(1), lastCheckedAt: at(10) } }), { tag: "NEW" });
  const s = pr();
  tagCase("Q  no pulls/{n} detail yet (no reviewer list) → kept", base({ pull: s }), { tag: "NEW" });
  const t = pr({ requestedReviewerIds: [ME.id] });
  tagCase("A9 search index lag: a fresh detail still listing me keeps it requested", base({ pull: t }), { tag: "NEW", requested: true });
  const u = pr({ requestedReviewerIds: ["4242"] });
  tagCase("A9 my review keeps an un-requested PR (waiting on author)", base({ pull: u, reviews: [mine("COMMENTED", 9)] }), { section: "waitingOnAuthor" });
  const w = pr({ requestedReviewerIds: ["4242"] });
  const wQueue = queueOf([base({ pull: w, run: runOf(w), term: term() })]);
  check("A9 an active run keeps an un-requested PR", cardOf(wQueue, w)?.tag.kind === "ready" && wQueue.drops.length === 0);
  const x = pr({ requestedReviewerIds: ["4242"] });
  const xQueue = queueOf([base({ pull: x, run: { ...runOf(x), phase: "closed" } })]);
  check("A9 a closed session does not hold an un-requested PR", !cardOf(xQueue, x) && xQueue.drops.length === 1);
  const y = pr({ requestedReviewerIds: ["4242"], isDraft: true });
  tagCase("Q  un-requested draft not yet droppable → DRAFT", base({ pull: y, tracked: { absentPolls: 1 } }), { section: "waitingOnAuthor", tag: "DRAFT" });
  const z = pr({ requestedReviewerIds: ["4242"] });
  const reRequested = queueOf([{ pull: z, requested: true, reviews: [mine("COMMENTED", 30)], tracked: { lastRequestedAt: at(1), lastCheckedAt: at(0.2) } }]);
  check("A9 a fresh detail without me overrides a stale search hit (just reviewed → waiting, not RE-REQUESTED)", cardOf(reRequested, z)?.section === "waitingOnAuthor" && cardOf(reRequested, z).requested === false);

  // After a restart the reviews cache is empty: only persisted evidence counts.
  const restart = (fields) => ({ requested: false, tracked: { absentPolls: 2, lastRequestedAt: at(5), lastCheckedAt: fresh }, ...fields });
  const r1 = pr({ requestedReviewerIds: ["4242"] });
  const r1Queue = queueOf([restart({ pull: r1 })]);
  check("Q  restart: no reviews read and none persisted → kept as NEW (no positive proof of no review)", cardOf(r1Queue, r1)?.tag.kind === "new" && r1Queue.drops.length === 0, JSON.stringify(r1Queue.drops));
  const r2 = pr({ requestedReviewerIds: ["4242"] });
  const r2Queue = queueOf([restart({ pull: r2, tracked: { absentPolls: 2, lastRequestedAt: at(5), lastCheckedAt: fresh, reviewsCheckedAt: at(30), myReview: null } })]);
  check("Q  restart: a persisted reviews read older than the detail is no proof → kept", !!cardOf(r2Queue, r2) && r2Queue.drops.length === 0);
  const r3 = pr({ requestedReviewerIds: ["4242"] });
  const persisted = { id: 5_123_456, state: "COMMENTED", submittedAt: at(20), commitId: H.a };
  const r3Card = tagCase("P  restart: the persisted myReview keeps it in WAITING ON AUTHOR (not NEW, not dropped)",
    restart({ pull: r3, tracked: { absentPolls: 2, lastRequestedAt: at(5), lastCheckedAt: fresh, reviewsCheckedAt: fresh, myReview: persisted } }),
    { section: "waitingOnAuthor", tag: `COMMENTED ✓ ${new Date(Date.parse(at(20))).toTimeString().slice(0, 5)}`, requested: false });
  same("P  restart: the card's myReview is the persisted review view", r3Card?.myReview, persisted);
  const r4 = pr();
  tagCase("L  restart: requested again + persisted myReview → RE-REQUESTED, not NEW", { pull: r4, tracked: { myReview: persisted, reviewsCheckedAt: fresh } },
    { section: "needYou", tag: "RE-REQUESTED", note: "no new commits" });
  const r5 = pr();
  tagCase("approval: persisted approvals survive a restart", { pull: r5, tracked: { approvals: [{ login: "kit-acme", commitId: H.a }], reviewsCheckedAt: fresh } },
    { approval: { by: ["kit-acme"], stale: false }, note: null });
  const r5b = pr();
  tagCase("approval: … an old persisted botApproved flag means nothing", { pull: r5b, tracked: { botApproved: true, reviewsCheckedAt: fresh } }, { approval: null, note: null });
  const r6 = pr({ requestedReviewerIds: ["4242"] });
  const r6Matched = { id: 5_222_333, state: "COMMENTED", submittedAt: at(15), commitId: H.a };
  const r6Run = { ...runOf(r6), phase: "closed", verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(16), headSha: H.a, readback: { status: "matched", review: r6Matched } } };
  tagCase("P  restart: a closed run's matched readback is the viewer's review → WAITING ON AUTHOR (not dropped)", restart({ pull: r6, run: r6Run }),
    { section: "waitingOnAuthor", tag: `COMMENTED ✓ ${new Date(Date.parse(at(15))).toTimeString().slice(0, 5)}` });
  // A detail fetched while still requested, then the viewer reviewed it: that
  // review answered the request the detail listed (the PR left the search).
  const r7 = pr({ requestedReviewerIds: [ME.id] });
  const r7Run = { ...runOf(r7), verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(3), headSha: H.a, readback: { status: "matched", review: { id: 5_333_444, state: "COMMENTED", submittedAt: at(2.5), commitId: H.a } } },
    turns: [...runOf(r7).turns, { seq: 2, kind: "verdict", startedAt: at(3), confirmedAt: at(3), endedAt: at(2) }] };
  tagCase("A9 a stale detail listing me is answered by my later review → WAITING ON AUTHOR, not RE-REQUESTED",
    { pull: r7, requested: false, run: r7Run, term: term(), tracked: { absentPolls: 1, lastRequestedAt: at(4), lastCheckedAt: at(4) } },
    { section: "waitingOnAuthor", requested: false, runState: "matched" });
  const r8 = pr({ requestedReviewerIds: [ME.id] });
  tagCase("A9 a detail newer than my review that still lists me → RE-REQUESTED (a real re-request)",
    { pull: r8, requested: false, reviews: [mine("COMMENTED", 30)], tracked: { absentPolls: 1, lastRequestedAt: at(4), lastCheckedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", requested: true });
  // The readback matched before the next poll: the last search sighting (from
  // before the post) still lists the PR, but the review answered it.
  const r9 = pr();
  const r9Run = { ...runOf(r9), verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(3), headSha: H.a, readback: { status: "matched", review: { id: 5_444_555, state: "COMMENTED", submittedAt: at(2.5), commitId: H.a } } },
    turns: [...runOf(r9).turns, { seq: 2, kind: "verdict", startedAt: at(3), confirmedAt: at(3), endedAt: at(2) }] };
  tagCase("A9 a search sighting older than my matched verdict is answered by it → WAITING ON AUTHOR, not RE-REQUESTED",
    { pull: r9, run: r9Run, term: term(), tracked: { lastRequestedAt: at(4) } },
    { section: "waitingOnAuthor", requested: false, runState: "matched" });
  const r10 = pr();
  tagCase("A9 a search sighting past searchLagMs after my review stays RE-REQUESTED (the author re-requested)",
    { pull: r10, reviews: [mine("COMMENTED", QUEUE_TIMINGS.searchLagMs / 60_000 + 2)], tracked: { lastRequestedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", requested: true });
  const r10b = pr();
  tagCase("A9 … a sighting 2 min after my review with no detail since is not yet a re-request (index lag) → WAITING ON AUTHOR",
    { pull: r10b, reviews: [mine("COMMENTED", 3)], tracked: { lastRequestedAt: at(1) } },
    { section: "waitingOnAuthor", requested: false });
  // The search failed since (a rate limit, an outage) and no detail read
  // since: that sighting stays unproven once searchLagMs has passed too (the
  // index lagging while a read fails is likelier than a re-request that soon).
  const lagMin = QUEUE_TIMINGS.searchLagMs / 60_000;
  const r10c = pr();
  tagCase("A9 … that sighting with no search or detail since stays unproven past searchLagMs → WAITING ON AUTHOR",
    { pull: r10c, reviews: [mine("COMMENTED", lagMin + 3)], tracked: { lastRequestedAt: at(lagMin + 1) } },
    { section: "waitingOnAuthor", requested: false });
  const r11 = pr();
  tagCase("A9 a persisted review newer than the last sighting answers it after a restart too",
    { pull: r11, tracked: { lastRequestedAt: at(4), myReview: { id: 5_555_666, state: "APPROVED", submittedAt: at(2), commitId: H.a }, reviewsCheckedAt: at(1) } },
    { section: "approved", tag: "APPROVED ✓", requested: false });
  // A detail read in flight as the approval landed (the 2026-11-02 shape):
  // GitHub answered from before the review, so it still lists me, and the read
  // began 300 ms past the review's whole-second submittedAt.
  const r12 = pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: atMs(120_000 - 300) });
  tagCase("A9 a detail begun just past my approval's second that still lists me is answered → APPROVED, not RE-REQUESTED · no new commits",
    { pull: r12, reviews: [mine("APPROVED", 2)], tracked: { lastRequestedAt: atMs(120_000 + 350) } },
    { section: "approved", tag: "APPROVED ✓", requested: false });
  const r12Run = { ...runOf(r12), verdict: { kind: "approve", expected: "APPROVED", sentAt: atMs(132_000), headSha: H.a, readback: { status: "matched", review: { id: 5_666_777, state: "APPROVED", submittedAt: at(2), commitId: H.a } } },
    turns: [...runOf(r12).turns, { seq: 2, kind: "verdict", startedAt: atMs(132_000), confirmedAt: atMs(132_000), endedAt: atMs(110_000) }] };
  tagCase("A9 … the same with the matched approve verdict's live session → APPROVED ✓, not RE-REQUESTED [reReview]",
    { pull: r12, run: r12Run, term: term(), tracked: { lastRequestedAt: atMs(120_000 + 350), myReview: { id: 5_666_700, state: "COMMENTED", submittedAt: at(130), commitId: H.a }, reviewsCheckedAt: at(1) } },
    { section: "approved", tag: "APPROVED ✓", requested: false, runState: "matched", note: null, primary: "open" });
  const r13 = pr();
  tagCase("A9 a search sighting 9 s after my review (inside searchLagMs, no detail since) is answered → WAITING ON AUTHOR",
    { pull: r13, reviews: [mine("COMMENTED", 2)], tracked: { lastRequestedAt: atMs(120_000 - 9_000) } },
    { section: "waitingOnAuthor", requested: false });
  // The search index lags behind the review: a sighting a minute later still
  // lists me, but a detail begun since the review no longer does.
  const r14 = pr({ requestedReviewerIds: [], requestedReviewers: [], detailAt: atMs(120_000 - 5_000) });
  tagCase("A9 a later search sighting than a post-review detail without me is index lag → APPROVED, not RE-REQUESTED",
    { pull: r14, reviews: [mine("APPROVED", 2)], tracked: { lastRequestedAt: at(1) } },
    { section: "approved", tag: "APPROVED ✓", requested: false });
  // Past searchLagMs the search alone counts again: a request the author makes
  // later beats that older detail, even if the poll's own detail read fails.
  const reviewMin = QUEUE_TIMINGS.searchLagMs / 60_000 + 25;
  const r14b = pr({ requestedReviewerIds: [], requestedReviewers: [], detailAt: at(reviewMin - 0.5) });
  tagCase("A9 … a sighting past searchLagMs beats that older detail → RE-REQUESTED (a later re-request with no detail read yet)",
    { pull: r14b, reviews: [mine("APPROVED", reviewMin)], tracked: { lastRequestedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", requested: true });
  const r15 = pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: at(0.5) });
  tagCase("A9 … a detail past the slack that lists me again is a re-request → RE-REQUESTED",
    { pull: r15, reviews: [mine("APPROVED", 2)], tracked: { lastRequestedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", note: "no new commits", requested: true });
  const r15b = pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: at(2) });
  tagCase("A9 … that detail stands while the search lists it, though a newer sighting is inside searchLagMs → RE-REQUESTED",
    { pull: r15b, reviews: [mine("APPROVED", 3)], tracked: { lastRequestedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", requested: true });
  const r15e = pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: at(2) });
  tagCase("A9 … but not once a complete search misses it (the request withdrawn since) → APPROVED",
    { pull: r15e, requested: false, reviews: [mine("APPROVED", 3)], tracked: { lastRequestedAt: at(1), absentPolls: 1 } },
    { section: "approved", requested: false });
  const r15c = pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: atMs(120_000 - QUEUE_TIMINGS.requestAnswerSlackMs) });
  tagCase("A9 … a detail begun exactly requestAnswerSlackMs after my review that lists me is a re-request",
    { pull: r15c, reviews: [mine("APPROVED", 2)], tracked: { lastRequestedAt: at(2.5) } },
    { section: "needYou", tag: "RE-REQUESTED", requested: true });
  const r15d = pr({ requestedReviewerIds: [ME.id], requestedReviewers: [ME.login], detailAt: atMs(120_000 - QUEUE_TIMINGS.requestAnswerSlackMs + 1) });
  tagCase("A9 … 1 ms inside the slack it is still answered → APPROVED",
    { pull: r15d, reviews: [mine("APPROVED", 2)], tracked: { lastRequestedAt: at(2.5) } },
    { section: "approved", requested: false });
  const r16 = pr({ requestedReviewerIds: [], requestedReviewers: [], detailAt: at(11) });
  tagCase("A9 … a detail from before my review without me never outranks a later sighting → RE-REQUESTED",
    { pull: r16, reviews: [mine("COMMENTED", 10)], tracked: { lastRequestedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", requested: true });
}
{
  const p = pr({ updatedAt: at(30) });
  const entry = { pull: p, requested: false, reviews: [mine("APPROVED", 40)] };
  check("skip: the approved card sits in approved before the skip", cardOf(queueOf([entry]), p)?.section === "approved");
  const hidden = queueOf([entry], { skipped: { [keyOf(p)]: at(20) } });
  check("skip watermark ≥ updatedAt hides the approved card and its count", !cardOf(hidden, p) && hidden.counts.approved === 0);
  const w = pr({ updatedAt: at(30) });
  const waitingEntry = { pull: w, requested: false, reviews: [mine("COMMENTED", 40)] };
  const hiddenWaiting = queueOf([waitingEntry], { skipped: { [keyOf(w)]: at(20) } });
  check("skip watermark ≥ updatedAt hides a waiting-on-author card and its count", cardOf(queueOf([waitingEntry]), w)?.section === "waitingOnAuthor"
    && !cardOf(hiddenWaiting, w) && hiddenWaiting.counts.waitingOnAuthor === 0);
  const shown = queueOf([{ ...entry, pull: { ...p, updatedAt: at(10) } }], { skipped: { [keyOf(p)]: at(20) } });
  check("… new activity after the skip shows it again", !!cardOf(shown, p));
  const needYou = queueOf([{ pull: pr({ updatedAt: at(30) }) }], { skipped: {} });
  check("skip never hides a needYou card", needYou.cards.length === 1);
}
{
  // Ignore: a NEW / RE-REQUESTED request with no live session, hidden until you
  // are requested again (the service clears tracked.ignoredAt) or act on the PR.
  const p = pr();
  const other = pr();
  tagCase("N  NEW offers [review, ignore]", { pull: p }, { actions: ["review", "ignore", "openOnGithub"] });
  const both = [{ pull: p, tracked: { ignoredAt: at(5) } }, { pull: other }];
  const hidden = queueOf(both);
  check("ignore: an ignored NEW card leaves cards, its count and the preview", !cardOf(hidden, p) && hidden.counts.needYou === 1 &&
    hidden.preview?.key === keyOf(other) && hidden.drops.length === 0);
  const r = relisted();
  tagCase("L  RE-REQUESTED without a session offers [review, ignore]", { pull: r, reviews: [mine("COMMENTED", 60)] },
    { tag: "RE-REQUESTED", actions: ["review", "ignore", "openOnGithub"] });
  check("ignore: an ignored RE-REQUESTED card is hidden", !cardOf(queueOf([{ pull: r, reviews: [mine("COMMENTED", 60)], tracked: { ignoredAt: at(5) } }]), r));
  check("ignore: your review newer than the ignore shows it again",
    cardOf(queueOf([{ pull: r, reviews: [mine("COMMENTED", 60), mine("COMMENTED", 3)], tracked: { ignoredAt: at(5) } }]), r)?.tag.kind === "re-requested");
  const l = pr();
  const lRun = { ...runOf(l), verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(9), headSha: H.a, readback: { status: "matched", review: { id: 5_666_777, state: "COMMENTED", submittedAt: at(8), commitId: H.a } } },
    turns: [...runOf(l).turns, { seq: 2, kind: "verdict", startedAt: at(9), confirmedAt: at(9), endedAt: at(8) }] };
  const live = tagCase("L  RE-REQUESTED with a live session keeps [reReview] and no ignore", { pull: l, run: lRun, term: term(), tracked: { lastRequestedAt: at(1) } },
    { tag: "RE-REQUESTED", actions: ["reReview", "open", "openOnGithub"] });
  check("ignore: a stale ignoredAt never hides a card with a live session",
    live && Boolean(cardOf(queueOf([{ pull: l, run: lRun, term: term(), tracked: { lastRequestedAt: at(1), ignoredAt: at(0.5) } }]), l)));
  const q = pr();
  const closedRun = (startedAt) => ({ ...runOf(q, { startedAt, turns: [{ seq: 1, kind: "review", startedAt, confirmedAt: startedAt, endedAt: startedAt, endState: "finished" }] }), phase: "closed", closedAt: at(1) });
  check("ignore: a review session closed before the ignore keeps the NEW card hidden",
    !cardOf(queueOf([{ pull: q, run: closedRun(at(20)), term: null, tracked: { ignoredAt: at(5) } }]), q));
  check("ignore: a review session started after the ignore shows it again",
    cardOf(queueOf([{ pull: q, run: closedRun(at(3)), term: null, tracked: { ignoredAt: at(5) } }]), q)?.tag.kind === "new");
  const running = pr();
  check("ignore: never hides a running card", cardOf(queueOf([{ pull: running, run: runOf(running, { startedAt: at(10) }), term: term({ activityState: "running" }), tracked: { ignoredAt: at(5) } }]), running)?.section === "running");
  const d = pr({ isDraft: true });
  check("ignore: an ignored request that turns draft stays hidden (drafts keep skip, not ignore)",
    !cardOf(queueOf([{ pull: d, tracked: { ignoredAt: at(5) } }]), d) && !cardOf(queueOf([{ pull: d }]), d).actions.includes("ignore"));
  const w = pr();
  check("ignore: a withdrawn request lingering as NEW is hidden too",
    !cardOf(queueOf([{ pull: w, requested: false, tracked: { ignoredAt: at(5), absentPolls: 1 } }]), w));
  const gone = pr({ requestedReviewerIds: [], requestedReviewers: [], detailAt: at(1) });
  const dropped = queueOf([{ pull: gone, requested: false, reviews: [], tracked: { ignoredAt: at(5), absentPolls: 2, lastRequestedAt: at(10), lastCheckedAt: at(1) } }]);
  check("ignore: an ignored request still drops once it is provably unrequested", dropped.drops.some((drop) => drop.key === keyOf(gone) && drop.reason === "unrequested"));
  same("ignore: the queue lists what it left out, newest ignore first", queueOf([
    { pull: p, tracked: { ignoredAt: at(5) } }, { pull: r, reviews: [mine("COMMENTED", 60)], tracked: { ignoredAt: at(2) } }, { pull: other },
  ]).ignored, [
    { key: keyOf(r), repository: REPO, number: r.number, title: r.title, ignoredAt: at(2) },
    { key: keyOf(p), repository: REPO, number: p.number, title: p.title, ignoredAt: at(5) },
  ]);
  check("ignore: nothing ignored → an empty list", Array.isArray(queueOf([{ pull: other }]).ignored) && queueOf([{ pull: other }]).ignored.length === 0);
  const merged = pr({ state: "merged", closedAt: at(30), mergedAt: at(30) });
  const mergedQueue = queueOf([{ pull: merged, requested: false, tracked: { ignoredAt: at(60) } }]);
  check("ignore: an ignored request that merges stays out of CLOSED UPSTREAM (and is still listed)",
    cardOf(queueOf([{ pull: merged, requested: false }]), merged)?.section === "closedUpstream" && !cardOf(mergedQueue, merged) &&
    mergedQueue.counts.closedUpstream === 0 && mergedQueue.ignored.some((item) => item.key === keyOf(merged)));
  const mergedReviewed = pr({ state: "merged", closedAt: at(30), mergedAt: at(30) });
  check("ignore: an ignored RE-REQUESTED PR that merges stays out of DONE",
    cardOf(queueOf([{ pull: mergedReviewed, requested: false, reviews: [mine("COMMENTED", 90)] }]), mergedReviewed)?.section === "doneToday" &&
    !cardOf(queueOf([{ pull: mergedReviewed, requested: false, reviews: [mine("COMMENTED", 90)], tracked: { ignoredAt: at(60) } }]), mergedReviewed));
  // The request withdrawn after the ignore: the settled card it falls back to
  // stays hidden too, so the open and merged states agree.
  const s8 = pr();
  const s8Queue = queueOf([{ pull: s8, requested: false, reviews: [mine("COMMENTED", 90)], tracked: { ignoredAt: at(60) } }]);
  check("ignore: an ignored RE-REQUESTED PR whose request is withdrawn stays out of WAITING ON AUTHOR (and is still listed)",
    cardOf(queueOf([{ pull: s8, requested: false, reviews: [mine("COMMENTED", 90)] }]), s8)?.section === "waitingOnAuthor" && !cardOf(s8Queue, s8) &&
    s8Queue.counts.waitingOnAuthor === 0 && s8Queue.ignored.some((item) => item.key === keyOf(s8)));
  check("ignore: …a review of yours after the ignore shows its settled card again",
    cardOf(queueOf([{ pull: s8, requested: false, reviews: [mine("COMMENTED", 90), mine("APPROVED", 30)], tracked: { ignoredAt: at(60) } }]), s8)?.section === "approved");
  const o = pr();
  const oRun = { ...runOf(o, { startedAt: at(120) }), verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(100), headSha: H.a, readback: { status: "matched", review: { id: 5_888_999, state: "COMMENTED", submittedAt: at(99), commitId: H.a } } },
    turns: [...runOf(o, { startedAt: at(120) }).turns, { seq: 2, kind: "verdict", startedAt: at(100), confirmedAt: at(100), endedAt: at(99) }] };
  const oOpen = cardOf(queueOf([{ pull: o, run: oRun, term: term({ alive: false, exited: true, codexForeground: null }), requested: false, reviews: [] }]), o);
  check("ignore: the settled card of a session whose re-request was withdrawn stays hidden while ignored",
    oOpen?.section === "waitingOnAuthor" && !cardOf(queueOf([{ pull: o, run: oRun, term: term({ alive: false, exited: true, codexForeground: null }), requested: false, reviews: [], tracked: { ignoredAt: at(60) } }]), o),
    JSON.stringify(oOpen && [oOpen.section, oOpen.run?.state, oOpen.run?.live]));
  check("ignore: …but never while that session is live",
    cardOf(queueOf([{ pull: o, run: oRun, term: term(), requested: false, reviews: [], tracked: { ignoredAt: at(60) } }]), o)?.section === "waitingOnAuthor");
  const closedOld = pr({ state: "closed", closedAt: at(24 * 60 + 1) });
  check("ignore: an ignored closed PR still drops after 24 h (closed-24h)",
    queueOf([{ pull: closedOld, requested: false, tracked: { ignoredAt: at(25 * 60) } }]).drops.some((drop) => drop.key === keyOf(closedOld) && drop.reason === "closed-24h"));
}
{
  // Other reviewers' approvals: anyone but the viewer, bots included, by id.
  const other = (login, id, state, minutesAgo, fields = {}) => ({
    id: 800 + (++serial), user: { id, login, type: login.endsWith("[bot]") ? "Bot" : "User" }, state, submittedAt: at(minutesAgo), commitId: H.a, bodyLength: 0, ...fields,
  });
  const p = pr();
  tagCase("approval: another reviewer's approval on the head, while I'm requested → NEW with approval {by, stale:false}", { pull: p, reviews: [other("kit-acme", "3001", "APPROVED", 10)] },
    { section: "needYou", tag: "NEW", approval: { by: ["kit-acme"], stale: false }, note: null });
  const p2 = pr();
  tagCase("approval: a bot's counts like anyone's (login outside the user pattern)", { pull: p2, reviews: [other("review-bot[bot]", "41000001", "APPROVED", 10)] },
    { approval: { by: ["review-bot[bot]"], stale: false } });
  const q = pr();
  tagCase("approval: that reviewer's later CHANGES_REQUESTED takes it back", { pull: q, reviews: [other("kit-acme", "3001", "APPROVED", 10), other("kit-acme", "3001", "CHANGES_REQUESTED", 5)] },
    { approval: null });
  const q2 = pr();
  tagCase("approval: a dismissed approval is gone", { pull: q2, reviews: [other("kit-acme", "3001", "DISMISSED", 10)] }, { approval: null });
  const q3 = pr();
  tagCase("approval: a later COMMENTED review keeps it (as on GitHub)", { pull: q3, reviews: [other("kit-acme", "3001", "APPROVED", 10), other("kit-acme", "3001", "COMMENTED", 5, { bodyLength: 40 })] },
    { approval: { by: ["kit-acme"], stale: false } });
  const q4 = pr();
  tagCase("approval: the viewer's own approval is myReview (APPROVED section), never an approval", { pull: q4, requested: false, reviews: [mine("APPROVED", 10)] },
    { section: "approved", approval: null });
  const q5 = pr();
  tagCase("approval: identity is the id: a renamed approver who later requested changes no longer approves",
    { pull: q5, reviews: [other("kit-acme", "3001", "APPROVED", 10), other("kit-renamed", "3001", "CHANGES_REQUESTED", 5)] }, { approval: null });
  const r = pr();
  tagCase("approval: newest approver first, every login kept",
    { pull: r, reviews: [other("kit-acme", "3001", "APPROVED", 30), other("lyn-acme", "3002", "APPROVED", 10), other("ari-acme", "3003", "APPROVED", 20)] },
    { approval: { by: ["lyn-acme", "ari-acme", "kit-acme"], stale: false } });
  const s = pr({ headSha: H.b });
  tagCase("approval: stale when every approval is on an older commit", { pull: s, reviews: [other("kit-acme", "3001", "APPROVED", 10)] }, { approval: { by: ["kit-acme"], stale: true } });
  const s2 = pr({ headSha: H.b });
  tagCase("approval: … not stale while one is on the head",
    { pull: s2, reviews: [other("kit-acme", "3001", "APPROVED", 10), other("lyn-acme", "3002", "APPROVED", 20, { commitId: H.b })] },
    { approval: { by: ["kit-acme", "lyn-acme"], stale: false } });
  const s3 = pr({ headSha: H.b });
  tagCase("approval: shown beside the card's own note (re-requested commit note), not instead of it",
    { pull: s3, reviews: [other("kit-acme", "3001", "APPROVED", 10), mine("COMMENTED", 60)], compare: { base: H.a, head: H.b, aheadBy: 1, status: "ahead" } },
    { tag: "RE-REQUESTED", note: "1 new commit", approval: { by: ["kit-acme"], stale: true } });
  const t = pr({ state: "merged", closedAt: at(30), mergedAt: at(30) });
  tagCase("approval: never on a merged PR", { pull: t, requested: false, reviews: [other("kit-acme", "3001", "APPROVED", 40)] }, { approval: null });
  same("otherApprovals: [{login, commitId}] newest first; PENDING and the viewer never count",
    otherApprovals([
      other("kit-acme", "3001", "APPROVED", 10),
      other("lyn-acme", "3002", "PENDING", 5, { submittedAt: null }),
      mine("APPROVED", 3),
    ], ME.id),
    [{ login: "kit-acme", commitId: H.a }]);
}

// --- 2b. a review posted outside the verdict buttons settles the session -----
// (typed to Codex, which posts with gh, or posted on GitHub directly; the
// the #12794/#12795/#12797 bug: READY forever although the user had
// reviewed.)
{
  const hh = (minutes) => new Date(Date.parse(at(minutes))).toTimeString().slice(0, 5);
  const posted = (fields = {}) => ({ section: "waitingOnAuthor", runState: "posted", ...fields });
  const settledActions = ["skip", "open", "openOnGithub"];
  const view = (entry) => cardOf(queueOf([entry]), entry.pull);

  // (a) the live shape: ready turn, no app verdict, COMMENTED inside the turn, not requested.
  const a = pr();
  const aCard = tagCase("posted (a) READY + my COMMENTED review inside the turn, not requested → WAITING ON AUTHOR · COMMENTED ✓",
    { pull: a, requested: false, run: runOf(a), term: term(), reviews: [mine("COMMENTED", 6)] },
    posted({ tag: `COMMENTED ✓ ${hh(6)}`, primary: "open", actions: settledActions, requested: false }));
  check("posted (a) the session header says what GitHub shows", aCard?.run.headerText === `you posted COMMENTED ${hh(6)} on ${sha7(H.a)} · close when done`, aCard?.run.headerText);
  check("posted (a) the verdict buttons stay usable (canSend) and nothing is synthesized",
    aCard?.run.canSend === true && aCard.run.sendBlockedReason === null && aCard.run.verdict === null && aCard.run.history.length === 0 && aCard.run.exited === null);
  shapeOk("posted (a) RunView satisfies assertRunShape", () => assertRunShape(aCard.run));
  {
    // A legacyFill-migrated record (#12794) and its review.
    const head = "cd00001000000000000000000000000000000001";
    const live = pr({ number: 12794, headSha: head });
    const record = {
      ...runOf(live), id: "review_ab000002-0000-4000-8000-000000000001", terminalId: "bc000004-0000-4000-8000-000000000001",
      createdAt: "2026-10-01T02:35:00.000Z", startedAt: "2026-10-01T02:36:00.000Z", updatedAt: "2026-10-01T02:55:00.000Z",
      headSha: head, reviewedSha: head, state: "finished", notifiedTurnSeq: 1, notifiedTs: null,
      turns: [{ seq: 1, kind: "review", startedAt: "2026-10-01T02:36:00.000Z", confirmedAt: "2026-10-01T02:36:00.000Z", endedAt: "2026-10-01T02:55:00.000Z", endState: "finished", headSha: head }],
    };
    const review = { id: 5374406372, user: { id: ME.id, login: ME.login, type: "User" }, state: "COMMENTED", submittedAt: "2026-10-01T02:54:00Z", commitId: head, bodyLength: 1200 };
    const card = view({ pull: live, requested: false, run: record, term: term({ busyEvidenceAt: null, idleEvidenceAt: null }), reviews: [review] });
    same("posted (a) the #12794 record + review → WAITING ON AUTHOR · COMMENTED ✓ 19:54, open, 'you posted COMMENTED 19:54 on cd00001 · close when done'",
      card && { section: card.section, tag: card.tag.label, primary: card.primary, state: card.run.state, header: card.run.headerText, headMoved: card.run.headMoved },
      { section: "waitingOnAuthor", tag: "COMMENTED ✓ 19:54", primary: "open", state: "posted", header: "you posted COMMENTED 19:54 on cd00001 · close when done", headMoved: false });
  }

  // (b) a review submitted before the current turn started does not settle it.
  const b = pr();
  tagCase("posted (b) my review before the turn started → stays NEED YOU · READY", { pull: b, requested: false, run: runOf(b), term: term(), reviews: [mine("COMMENTED", 11)] },
    { section: "needYou", tag: "READY", runState: "ready" });
  const b2 = pr();
  tagCase("posted (b) … inside the readback skew (20 s before the start) it still counts",
    { pull: b2, requested: false, run: runOf(b2), term: term(), reviews: [mine("COMMENTED", 10 + 20 / 60)] }, posted({ tag: `COMMENTED ✓ ${hh(10 + 20 / 60)}` }));

  // (c) a re-review turn started after the review: the older review never settles it.
  const c = pr();
  const reTurns = (fields = {}) => [
    { seq: 1, kind: "review", startedAt: at(40), confirmedAt: at(40), endedAt: at(30), endState: "finished", headSha: H.a },
    { seq: 2, kind: "reReview", startedAt: at(10), confirmedAt: at(9), endedAt: at(5), endState: "finished", headSha: H.a, previousReviewedSha: H.a, ...fields },
  ];
  tagCase("posted (c) a re-review that started after my review → READY (not settled)", { pull: c, requested: false, run: runOf(c, { turns: reTurns() }), term: term(), reviews: [mine("COMMENTED", 20)] },
    { section: "needYou", tag: "READY", runState: "ready" });
  const c2 = pr();
  tagCase("posted (c) … a review posted during the re-review settles it (APPROVED → approved)", { pull: c2, requested: false, run: runOf(c2, { turns: reTurns() }), term: term(), reviews: [mine("APPROVED", 7)] },
    posted({ section: "approved", tag: "APPROVED ✓", primary: "open" }));

  const c3 = pr();
  const claimed = mine("APPROVED", 10.2);
  const c3Run = runOf(c3, {
    turns: reTurns(),
    verdictHistory: [{ kind: "approve", phrase: "p", expected: "APPROVED", sentAt: at(10.5), headSha: H.a,
      readback: { status: "matched", review: { id: claimed.id, state: "APPROVED", submittedAt: claimed.submittedAt, commitId: H.a }, checkedAt: at(10.1) } }],
  });
  tagCase("posted (c) … a review an earlier verdict's readback claimed never settles a re-review sent within the skew",
    { pull: c3, requested: false, run: c3Run, term: term(), reviews: [claimed] }, { section: "needYou", tag: "READY", runState: "ready" });

  // A re-review started right after a review posted outside the buttons (inside
  // the readback skew) is a new turn: that review never settles it.
  const c4 = pr({ headSha: H.b });
  const justBefore = mine("COMMENTED", 10 + 20 / 60);
  tagCase("posted (c) … a review posted 20 s before an app re-review (not yet read when it started) never settles it",
    { pull: c4, requested: false, run: runOf(c4, { turns: reTurns({ headSha: H.b }) }), term: term(), reviews: [justBefore] },
    { section: "needYou", runState: "ready" });
  const c5 = pr({ headSha: H.b });
  const known = mine("COMMENTED", 9.99);
  tagCase("posted (c) … the review known when the re-review started (turn.priorReviewId) never settles it, even with a clock skew",
    { pull: c5, requested: false, run: runOf(c5, { turns: reTurns({ headSha: H.b, priorReviewId: known.id }) }), term: term(), reviews: [known] },
    { section: "needYou", runState: "ready" });
  const c6 = pr();
  tagCase("posted (c) … a first launch turn's prior review never settles it either",
    { pull: c6, requested: false, run: runOf(c6, { turns: [{ ...runOf(c6).turns[0], priorReviewId: 777 }] }), term: term(), reviews: [mine("COMMENTED", 10 + 10 / 60, { id: 777 })] },
    { section: "needYou", tag: "READY", runState: "ready" });

  // A DISMISSED review (stale approval dismissed on a push) no longer counts.
  const c7 = pr({ headSha: H.b });
  tagCase("posted: a review GitHub DISMISSED never settles the session",
    { pull: c7, requested: false, run: runOf(c7), term: term(), reviews: [mine("DISMISSED", 6)] },
    { section: "needYou", runState: "ready" });

  // (d) the session then exited or died: settled, never a restart demand.
  const d = pr();
  const dCard = tagCase("posted (d) review then Codex exited (shell open) → WAITING ON AUTHOR [skip, resume, open], not CODEX EXITED",
    { pull: d, requested: false, run: runOf(d), term: term({ codexForeground: false, codexAbsentSince: atMs(60_000), shellAtPrompt: true }), reviews: [mine("COMMENTED", 6)] },
    posted({ tag: `COMMENTED ✓ ${hh(6)}`, primary: "open", actions: ["skip", "resume", "open", "openOnGithub"] }));
  check("posted (d) … the exited shell blocks sends but keeps the resume path (an approval may still follow)",
    dCard?.run.sendBlockedReason === "exited" && dCard.run.exited?.canResume === true && !dCard.actions.includes("restart"), JSON.stringify(dCard?.run.exited));
  shapeOk("posted (d) … the exited posted RunView satisfies assertRunShape", () => assertRunShape(dCard.run));
  const d1 = pr();
  const d1Card = tagCase("posted (d) … Codex exited without a resumable session → still settled, no resume action",
    { pull: d1, requested: false, run: runOf(d1), term: term({ codexForeground: false, codexAbsentSince: atMs(60_000), shellAtPrompt: true, canResume: false }), reviews: [mine("COMMENTED", 6)] },
    posted({ primary: "open", actions: settledActions }));
  check("posted (d) … exited {canResume:false}", d1Card?.run.exited?.canResume === false && d1Card.run.sendBlockedReason === "exited");
  const d2 = pr();
  const d2Card = tagCase("posted (d) review then the session is gone → WAITING ON AUTHOR [skip, link], not restart",
    { pull: d2, requested: false, run: runOf(d2), reviews: [mine("COMMENTED", 6)] },
    posted({ primary: "link", actions: ["skip", "openOnGithub"] }));
  check("posted (d) … gone: not live, blocked no-session, header still says what GitHub shows",
    d2Card?.run.live === false && d2Card.run.sendBlockedReason === "no-session" && d2Card.run.headerText.startsWith("you posted COMMENTED"), d2Card?.run.headerText);
  const d3 = pr();
  tagCase("posted (d) … an exited terminal mid-turn (no turn end) with my review in it → settled",
    { pull: d3, requested: false, run: runOf(d3, { turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9), endedAt: null }] }), term: term({ alive: false, exited: true, codexForeground: null }), reviews: [mine("COMMENTED", 6)] },
    posted({ primary: "link" }));

  // (e) asking still needs an answer; (f) reviewing settles only once the turn ends.
  const e = pr();
  tagCase("posted (e) asking + my review → stays ASKING", {
    pull: e, requested: false, run: runOf(e, { turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9), endedAt: null }] }),
    term: term({ activityState: "waiting", waitingAt: at(1), idleEvidenceAt: null }), reviews: [mine("COMMENTED", 6)],
  }, { section: "needYou", tag: "ASKING", runState: "asking" });
  const f = pr();
  tagCase("posted (f) reviewing + my review → stays REVIEWING until the turn ends", {
    pull: f, requested: false, run: runOf(f, { turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9), endedAt: null }] }),
    term: term({ activityState: "running", busyEvidenceAt: at(1), idleEvidenceAt: null }), reviews: [mine("COMMENTED", 6)],
  }, { section: "running", runState: "reviewing" });

  // (g) an app-sent verdict keeps its readback flow; an external review never masks it.
  const g1 = pr();
  tagCase("posted (g) app verdict posting + an older external review → still POSTING", { pull: g1, requested: false, run: verdictRun(g1, "posting", at(1)), term: term({ activityState: "running", busyEvidenceAt: at(0.5) }), reviews: [mine("COMMENTED", 6)] },
    { section: "running", tag: "POSTING", runState: "posting" });
  const g2 = pr();
  tagCase("posted (g) app verdict posting-late + external review → still POSTING · 5m+", {
    pull: g2, requested: false, run: verdictRun(g2, "posting", atMs(QUEUE_TIMINGS.postingLateMs), { endedAt: at(4) }), term: term({ idleEvidenceAt: at(4) }), reviews: [mine("COMMENTED", 7)],
  }, { section: "needYou", tag: "POSTING · 5m+", runState: "posting-late" });
  const g3 = pr();
  const disagree = { id: 6_100_200, state: "CHANGES_REQUESTED", submittedAt: at(2), commitId: H.a };
  tagCase("posted (g) app verdict disagrees + external review → still GITHUB DISAGREES", {
    pull: g3, requested: false, run: verdictRun(g3, "disagrees", at(3), { endedAt: at(2), review: disagree }), term: term(), reviews: [mine("COMMENTED", 6)],
  }, { section: "failed", tag: "GITHUB DISAGREES", runState: "disagrees" });
  const g4 = pr();
  const matchedReview = { id: 6_100_300, state: "COMMENTED", submittedAt: at(2), commitId: H.a };
  const g4Card = tagCase("posted (g) app verdict matched → still matched ('matches what you chose')", {
    pull: g4, requested: false, run: verdictRun(g4, "matched", at(3), { endedAt: at(2), review: matchedReview }), term: term(), reviews: [mine("COMMENTED", 2)],
  }, { section: "waitingOnAuthor", runState: "matched" });
  check("posted (g) … the matched header and verdict are unchanged", g4Card?.run.headerText === "matches what you chose · close when done" && g4Card.run.verdict?.readback.status === "matched");

  // (h) restart: no reviews read yet, the tracked entry's persisted review holds it.
  const hPull = pr();
  const persisted = { id: 6_200_100, state: "COMMENTED", submittedAt: at(6), commitId: H.a };
  tagCase("posted (h) restart: no reviews read, persisted entry.myReview inside the turn → still WAITING ON AUTHOR",
    { pull: hPull, requested: false, run: runOf(hPull), term: term(), tracked: { myReview: persisted, reviewsCheckedAt: at(1) } },
    posted({ tag: `COMMENTED ✓ ${hh(6)}`, primary: "open" }));

  // (i) the head moved after the review: still waiting on the author, header names the new head.
  const i = pr({ headSha: H.b });
  const iCard = tagCase("posted (i) head moved after my review → stays WAITING ON AUTHOR",
    { pull: i, requested: false, run: runOf(i), term: term(), reviews: [mine("COMMENTED", 6)] }, posted({ tag: `COMMENTED ✓ ${hh(6)}` }));
  check("posted (i) … header 'you posted … on <reviewed> · head is now <head>', approve blocked",
    iCard?.run.headerText === `you posted COMMENTED ${hh(6)} on ${sha7(H.a)} · head is now ${sha7(H.b)}` && iCard.run.headMoved && iCard.run.approveBlockedReason === "head-moved", iCard?.run.headerText);
  const i2 = pr({ headSha: H.b });
  const i2Card = tagCase("posted (i) … a review posted on the new head itself → 'close when done'",
    { pull: i2, requested: false, run: runOf(i2), term: term(), reviews: [mine("APPROVED", 6, { commitId: H.b })] }, posted({ section: "approved", tag: "APPROVED ✓" }));
  check("posted (i) … names the review's own commit", i2Card?.run.headerText === `you posted APPROVED ${hh(6)} on ${sha7(H.b)} · close when done`, i2Card?.run.headerText);
  check("posted (i) … and the head comparison agrees with it: not moved, approve not blocked (no Re-review offer)",
    i2Card?.run.headMoved === false && i2Card.run.approveBlockedReason === null && i2Card.run.canSend === true,
    JSON.stringify(i2Card && [i2Card.run.headMoved, i2Card.run.approveBlockedReason]));

  // (j) re-requested afterward → rule L still wins.
  const j = relisted();
  tagCase("posted (j) re-requested after my review → NEED YOU · RE-REQUESTED [reReview]",
    { pull: j, run: runOf(j), term: term(), reviews: [mine("COMMENTED", 6)], tracked: { lastRequestedAt: at(1) } },
    { section: "needYou", tag: "RE-REQUESTED", primary: "reReview", runState: "posted" });
  const j2 = pr({ state: "merged", closedAt: at(2), mergedAt: at(2) });
  tagCase("posted merged after my review → DONE TODAY (unchanged)", { pull: j2, requested: false, run: runOf(j2), term: term(), reviews: [mine("COMMENTED", 6)] },
    { section: "doneToday", tag: "MERGED", runState: "posted" });

  // (k) legacy (pre-redesign) records without a turns array: the turn derives from startedAt.
  const k = pr();
  const legacy = (pull, fields = {}) => {
    const { turns: _turns, ...base } = runOf(pull);
    return { ...base, phase: undefined, state: "finished", startedAt: at(10), createdAt: at(10.1), finishedAt: at(5), ...fields };
  };
  tagCase("posted (k) legacy run without turns + my review after its start → settled",
    { pull: k, requested: false, run: legacy(k), term: term(), reviews: [mine("COMMENTED", 6)] }, posted({ primary: "open" }));
  const k2 = pr();
  tagCase("posted (k) … my review before the legacy run started → READY",
    { pull: k2, requested: false, run: legacy(k2), term: term(), reviews: [mine("COMMENTED", 30)] }, { section: "needYou", tag: "READY", runState: "ready" });
  const k3 = pr();
  tagCase("posted (k) … no startedAt: the run's createdAt is the conservative start",
    { pull: k3, requested: false, run: legacy(k3, { startedAt: undefined, createdAt: at(10) }), term: term(), reviews: [mine("COMMENTED", 6)] }, posted());

  // Not settling: another reviewer's review (a bot's too), a non-substantive comment.
  const n1 = pr();
  tagCase("posted: someone else's review never settles → READY", {
    pull: n1, requested: false, run: runOf(n1), term: term(),
    reviews: [mine("APPROVED", 6, { user: { id: "4242", login: "someone-else", type: "User" } }), mine("APPROVED", 6, { user: { id: "41000001", login: "review-bot[bot]", type: "Bot" } })],
  }, { section: "needYou", tag: "READY", runState: "ready" });
  const n2 = pr();
  tagCase("posted: a bodiless COMMENTED (a thread reply) never settles → READY",
    { pull: n2, requested: false, run: runOf(n2), term: term(), reviews: [mine("COMMENTED", 6, { bodyLength: 0 })] }, { section: "needYou", tag: "READY", runState: "ready" });
  const n3 = pr();
  const n3View = deriveRunState(runOf(n3), term(), n3, CONTRACT_NOW, {});
  check("posted: deriveRunState without options.myReview is unchanged (ready)", n3View.state === "ready");
  check("posted: isSubstantiveReview keeps its semantics", !isSubstantiveReview({ state: "COMMENTED", bodyLength: 0 }) && isSubstantiveReview({ state: "COMMENTED", bodyLength: 3 }));
}

// --- 3. readback --------------------------------------------------------------

{
  const sentAt = at(3);
  const verdict = (kind, status = "posting") => ({ kind, expected: VERDICT_EXPECTED[kind], sentAt, headSha: H.a, readback: { status, review: null } });
  const review = (state, offsetMs, fields = {}) => ({ id: 6_000 + (++serial), user: { id: ME.id, login: ME.login, type: "User" }, state, submittedAt: new Date(Date.parse(sentAt) + offsetMs).toISOString(), commitId: H.a, bodyLength: 50, ...fields });
  const cases = [
    ["matching COMMENTED after Post findings → matched", verdict("postFindings"), [review("COMMENTED", 60_000)], "matched"],
    ["CHANGES_REQUESTED after Post findings → disagrees", verdict("postFindings"), [review("CHANGES_REQUESTED", 60_000)], "disagrees"],
    ["APPROVED after Post findings → disagrees", verdict("postFindings"), [review("APPROVED", 60_000)], "disagrees"],
    ["COMMENTED while expecting APPROVED → still posting", verdict("approve"), [review("COMMENTED", 60_000)], "posting"],
    ["APPROVED after Approve with findings → matched", verdict("approveWithFindings"), [review("APPROVED", 60_000)], "matched"],
    ["empty-body COMMENTED (thread reply) is ignored", verdict("postFindings"), [review("COMMENTED", 60_000, { bodyLength: 0 })], "posting"],
    ["empty-body COMMENTED opening inline threads (Codex findings) → matched", verdict("postFindings"), [review("COMMENTED", 60_000, { bodyLength: 0, inlineComments: 2 })], "matched"],
    ["empty-body COMMENTED that only answers threads is ignored", verdict("postFindings"), [review("COMMENTED", 60_000, { bodyLength: 0, inlineComments: 0 })], "posting"],
    ["a later thread reply never hides the inline findings", verdict("postFindings"), [review("COMMENTED", 30_000, { bodyLength: 0, inlineComments: 2 }), review("COMMENTED", 90_000, { bodyLength: 0, inlineComments: 0 })], "matched"],
    ["PENDING is ignored", verdict("approve"), [review("PENDING", 60_000)], "posting"],
    ["a review 31 s before sentAt is ignored", verdict("approve"), [review("APPROVED", -31_000)], "posting"],
    ["a review 29 s before sentAt counts (clock skew)", verdict("approve"), [review("APPROVED", -29_000)], "matched"],
    ["another account's review is ignored", verdict("approve"), [review("APPROVED", 60_000, { user: { id: "77", login: "x", type: "User" } })], "posting"],
    ["the latest review wins (APPROVED then COMMENTED body, expecting COMMENTED)", verdict("postFindings"), [review("APPROVED", 30_000), review("COMMENTED", 90_000)], "matched"],
    ["disagrees is sticky against a later non-matching review", { ...verdict("postFindings", "disagrees"), readback: { status: "disagrees", review: { id: 1, state: "CHANGES_REQUESTED", submittedAt: sentAt, commitId: H.a } } }, [review("DISMISSED", 90_000)], "disagrees"],
  ];
  for (const [name, v, reviews, want] of cases) {
    const result = evaluateReadback(v, reviews, ME.id, CONTRACT_NOW);
    check(`readback: ${name}`, result.status === want && (want.startsWith("posting") ? result.review === null : Number.isSafeInteger(result.review?.id)), JSON.stringify(result));
  }
  const frozen = { ...verdict("approve"), readback: { status: "matched", review: { id: 3, state: "APPROVED", submittedAt: sentAt, commitId: H.a } } };
  check("readback: matched is frozen (later reviews ignored)", evaluateReadback(frozen, [review("CHANGES_REQUESTED", 120_000)], ME.id, CONTRACT_NOW).status === "matched");
  const lateVerdict = { ...verdict("approve"), sentAt: atMs(QUEUE_TIMINGS.postingLateMs) };
  check("readback: no review after 5 min → posting-late", evaluateReadback(lateVerdict, [], ME.id, CONTRACT_NOW).status === "posting-late");
  {
    // The #13158 shape: Post findings, Codex posts them inline under an empty
    // COMMENTED review, and the readback is already late when it learns that.
    const late = { ...verdict("postFindings"), sentAt: atMs(QUEUE_TIMINGS.postingLateMs + 60_000) };
    const findings = { ...review("COMMENTED", 0, { bodyLength: 0, inlineComments: 2 }), submittedAt: new Date(Date.parse(late.sentAt) + 28_000).toISOString() };
    check("readback: a late inline-findings review still matches", evaluateReadback(late, [findings], ME.id, CONTRACT_NOW).status === "matched" &&
      evaluateReadback(late, [{ ...findings, inlineComments: undefined }], ME.id, CONTRACT_NOW).status === "posting-late");
  }
  check("readback: numeric meId matches a string user id", evaluateReadback(verdict("approve"), [review("APPROVED", 1000, { user: { id: Number(ME.id) } })], Number(ME.id), CONTRACT_NOW).status === "matched");
}
check("isSubstantiveReview: verdicts, dismissals, bodied comments only",
  [["APPROVED", 0], ["CHANGES_REQUESTED", 0], ["DISMISSED", 0], ["COMMENTED", 12]].every(([state, bodyLength]) => isSubstantiveReview({ state, bodyLength })) &&
  !isSubstantiveReview({ state: "COMMENTED", bodyLength: 0 }) && !isSubstantiveReview({ state: "PENDING", bodyLength: 9 }) && isSubstantiveReview({ state: "COMMENTED", body_length: 3 }));
check("isSubstantiveReview: an empty COMMENTED review counts only when it opens inline threads",
  isSubstantiveReview({ state: "COMMENTED", bodyLength: 0, inlineComments: 1 }) && !isSubstantiveReview({ state: "COMMENTED", bodyLength: 0, inlineComments: 0 }) &&
  !isSubstantiveReview({ state: "COMMENTED", bodyLength: 0, inlineComments: "2" }) && !isSubstantiveReview({ state: "COMMENTED", bodyLength: 0, inlineComments: 1.5 }) &&
  !isSubstantiveReview({ state: "PENDING", bodyLength: 0, inlineComments: 4 }));
check("reviewEvidence: inline findings are the viewer's latest review; a later thread reply is not",
  reviewEvidence([
    { id: 801, user: { id: ME.id }, state: "COMMENTED", submittedAt: at(5), commitId: H.a, bodyLength: 0, inlineComments: 2 },
    { id: 802, user: { id: ME.id }, state: "COMMENTED", submittedAt: at(1), commitId: H.b, bodyLength: 0, inlineComments: 0 },
  ], ME.id).myReview?.id === 801);

// --- 4. stacks (A19) ------------------------------------------------------------

function stackCards(specs) {
  return specs.map((spec, index) => ({
    key: `${spec.repository ?? REPO}#${spec.number ?? 100 + index}`, repository: spec.repository ?? REPO, number: spec.number ?? 100 + index,
    state: spec.state ?? "open", headRef: spec.head, baseRef: spec.base, headRepository: spec.headRepository ?? spec.repository ?? REPO,
    author: { login: spec.author ?? "dex-acme" }, linear: spec.linear ?? null, section: spec.section ?? "needYou", tag: { kind: spec.kind ?? "new" },
  }));
}
{
  const chain = groupStacks(stackCards([{ head: "a", base: "main", linear: "ENG-1" }, { head: "b", base: "a" }, { head: "c", base: "b" }]));
  same("stacks: same-repo chain of 3, base first, labelled by author + root Linear id", chain.map((s) => [s.id, s.label, s.keys, s.reviewAllEligible]),
    [[`stack:${REPO}:a`, "DEX-ACME · STACK OF 3 · ENG-1", [`${REPO}#100`, `${REPO}#101`, `${REPO}#102`], true]]);
  check("stacks: a fork head never links", groupStacks(stackCards([{ head: "a", base: "main" }, { head: "b", base: "a", headRepository: "someone/app" }])).length === 0);
  check("stacks: cross-repository bases never link", groupStacks(stackCards([{ head: "a", base: "main" }, { head: "b", base: "a", repository: "acme/other" }])).length === 0);
  check("stacks: a different author never links", groupStacks(stackCards([{ head: "a", base: "main" }, { head: "b", base: "a", author: "kit-acme" }])).length === 0);
  check("stacks: a trunk-like parent head never links", ["main", "develop", "release/2026-10", "trunk", "master"].every((head) =>
    groupStacks(stackCards([{ head, base: "x" }, { head: "b", base: head }])).length === 0));
  check("stacks: merged members are excluded", groupStacks(stackCards([{ head: "a", base: "main", state: "merged" }, { head: "b", base: "a" }])).length === 0);
  const tree = groupStacks(stackCards([{ head: "a", base: "main" }, { head: "b", base: "a" }, { head: "c", base: "a" }, { head: "d", base: "c" }]));
  same("stacks: a tree splits (the branching parent loses both edges)", tree.map((s) => s.keys), [[`${REPO}#102`, `${REPO}#103`]]);
  const seven = groupStacks(stackCards(["a", "b", "c", "d", "e", "f", "g"].map((head, i, all) => ({ head, base: i ? all[i - 1] : "main" }))));
  same("stacks: capped at 6 (a 7th member stands alone)", seven.map((s) => s.keys.length), [6]);
  const cycle = groupStacks(stackCards([{ head: "a", base: "b", number: 9 }, { head: "b", base: "a", number: 4 }]));
  same("stacks: a base/head cycle breaks at the lowest number", cycle.map((s) => s.keys), [[`${REPO}#4`, `${REPO}#9`]]);
  const ambiguous = groupStacks(stackCards([{ head: "a", base: "main" }, { head: "a", base: "main" }, { head: "b", base: "a" }]));
  check("stacks: two open PRs on one head are ambiguous (no edge)", ambiguous.length === 0);
  const mixed = groupStacks(stackCards([{ head: "a", base: "main", kind: "ready" }, { head: "b", base: "a", kind: "new" }, { head: "c", base: "b", kind: "reviewing", section: "running" }]));
  same("stacks: Review all needs ≥2 NEW members; section = earliest member", mixed.map((s) => [s.reviewAllKeys.length, s.reviewAllEligible, s.section]), [[1, false, "needYou"]]);
  const input = stackCards([{ head: "a", base: "main" }, { head: "b", base: "a" }]);
  const before = JSON.stringify(input);
  groupStacks(input);
  check("groupStacks is pure (input cards unchanged)", JSON.stringify(input) === before);
}
{
  // Stack preview: the most urgent card is a NEW member of a Review-all stack.
  const a = pr({ headRef: "dex/eng-208-a", baseRef: "main", title: "ENG-208 a" });
  const b = pr({ headRef: "dex/eng-208-b", baseRef: "dex/eng-208-a", title: "ENG-208 b" });
  const c = pr({ headRef: "dex/eng-208-c", baseRef: "dex/eng-208-b", title: "ENG-208 c" });
  const queue = queueOf([{ pull: a }, { pull: b }, { pull: c }]);
  same("preview: '<author> · stack of 3 · ENG-208' for a NEW stack", queue.preview?.text, "dex-acme · stack of 3 · ENG-208");
  check("stack fields assigned base-first on the cards", [a, b, c].every((pull, index) => cardOf(queue, pull).stackIndex === index && cardOf(queue, pull).stackSize === 3));
  const ready = pr({ title: "ENG-208 make invoice PDF rendering cache-friendly" });
  const readyQueue = queueOf([{ pull: ready, run: runOf(ready), term: term() }, { pull: pr({ title: "x" }) }]);
  same("preview: '#n ready · <title>' leads over NEW", readyQueue.preview, { key: keyOf(ready), number: ready.number, text: `#${ready.number} ready · ${ready.title}`, tone: "sapphire" });
  const longTitle = pr({ title: "x".repeat(1000) });
  check("preview text is capped at 300 chars", queueOf([{ pull: longTitle }]).preview.text.length === 300);
  const yellow = pr();
  check("preview tone follows a yellow card", queueOf([{ pull: yellow, run: runOf(yellow), term: term({ codexForeground: false }) }]).preview.tone === "yellow");
}

// --- 5. gates (A2/A4) and helpers ---------------------------------------------------

{
  const p = pr();
  const gate = (fields, run = runOf(p), pull = p) => deriveRunState(run, fields === undefined ? undefined : term(fields), pull, CONTRACT_NOW);
  const cases = [
    ["idle confirmed finish → sendable", {}, null],
    ["send in flight → send-in-progress (sendPending)", { sendInFlight: true }, "send-in-progress"],
    ["agent running → mid-turn", { activityState: "running", busyEvidenceAt: at(0.1) }, "mid-turn"],
    ["agent waiting → asking", { activityState: "waiting", waitingAt: at(0.1) }, "asking"],
    ["Codex not foreground → exited", { codexForeground: false }, "exited"],
    ["pty exited → exited", { alive: false, exited: true }, "exited"],
    ["no registry session → no-session", undefined, "no-session"],
  ];
  for (const [name, fields, reason] of cases) {
    const view = gate(fields);
    check(`gate: ${name}`, view.sendBlockedReason === reason && view.canSend === (reason === null) && (fields?.sendInFlight ? view.sendPending : true), `${view.state}/${view.sendBlockedReason}`);
  }
  const unended = runOf(p, { turns: [{ seq: 1, kind: "review", startedAt: at(10), confirmedAt: at(9) }] });
  check("gate: confirmed but unfinished turn on an idle screen → mid-turn", gate({ activityState: "idle", idleEvidenceAt: null, busyEvidenceAt: at(9) }, unended).sendBlockedReason === "mid-turn");
  const unconfirmedReReview = runOf(p, { turns: [{ seq: 1, kind: "review", startedAt: at(20), confirmedAt: at(20), endedAt: at(15) }, { seq: 2, kind: "reReview", startedAt: at(2), headSha: H.b, previousReviewedSha: H.a }] });
  const stale = gate({ activityState: "finished", busyEvidenceAt: at(19), idleEvidenceAt: at(15) }, unconfirmedReReview);
  check("A4 a stale 'finished' from the previous turn never makes a re-review READY (2 min unconfirmed → DIDN'T START)",
    stale.state === "didnt-start" && stale.sendBlockedReason === "not-started" && !stale.canSend && !stale.rereviewing, `${stale.state}/${stale.sendBlockedReason}`);
  check("A3 a re-review Codex never picked up says so", stale.headerText === "Codex didn't pick up the re-review — check the session", stale.headerText);
  check("A13 an unconfirmed re-review keeps the previous reviewed head", stale.reviewedSha === H.a, stale.reviewedSha);
  const freshReReview = runOf(p, { turns: [unconfirmedReReview.turns[0], { seq: 2, kind: "reReview", startedAt: atMs(5_000), headSha: H.b, previousReviewedSha: H.a }] });
  const sending = gate({ activityState: "finished", busyEvidenceAt: at(19), idleEvidenceAt: at(15) }, freshReReview, { ...p, headSha: H.b });
  check("A4 … under 15 s it is still launching (RE-REVIEWING, not ready)", sending.state === "launching" && sending.rereviewing && sending.sendBlockedReason === "not-started", `${sending.state}`);
  check("A13 … and the reviewed head stays the previous one while unconfirmed", sending.reviewedSha === H.a && sending.headMoved && sending.approveBlockedReason === "head-moved");
  const picked = gate({ activityState: "running", busyEvidenceAt: atMs(2_000) }, freshReReview, { ...p, headSha: H.b });
  check("A13 busy evidence newer than the re-review confirms it: the reviewed head becomes the re-review's", picked.state === "reviewing" && picked.reviewedSha === H.b && !picked.headMoved, `${picked.state}/${picked.reviewedSha}`);
  const later = gate({}, runOf(p, { reviewedSha: H.a, turns: [...freshReReview.turns, { seq: 3, kind: "verdict", startedAt: at(0.05), confirmedAt: at(0.05), endedAt: at(0.04) }] }), { ...p, headSha: H.b });
  check("A13 a turn after the re-review proves it was picked up", later.reviewedSha === H.b && later.approveBlockedReason === null, `${later.reviewedSha}`);
  check("approve gate: moved head → head-moved", gate({}, runOf(p), { ...p, headSha: H.b }).approveBlockedReason === "head-moved");
  const hhmm = (iso) => new Date(Date.parse(iso)).toTimeString().slice(0, 5);
  check("approve gate: closed PR → nothing-to-approve; A23 header 'closed HH:MM · session still open'", (() => {
    const view = gate({}, runOf(p), { ...p, state: "closed", closedAt: at(5) });
    return view.approveBlockedReason === "nothing-to-approve" && view.headerText === `closed ${hhmm(at(5))} · session still open`;
  })(), gate({}, runOf(p), { ...p, state: "closed", closedAt: at(5) }).headerText);
  check("A23 merged PR header is 'merged HH:MM'", (() => {
    const view = gate({}, runOf(p), { ...p, state: "merged", closedAt: at(6), mergedAt: at(6) });
    return view.approveBlockedReason === "nothing-to-approve" && view.headerText === `merged ${hhmm(at(6))}`;
  })());
  check("A23 a closed PR whose matched session ended drops '· session still open'", (() => {
    const settledRun = { ...runOf(p), verdict: { kind: "postFindings", expected: "COMMENTED", sentAt: at(9), headSha: H.a, readback: { status: "matched", review: { id: 77, state: "COMMENTED", submittedAt: at(8), commitId: H.a } } } };
    const view = deriveRunState(settledRun, undefined, { ...p, state: "closed", closedAt: at(5) }, CONTRACT_NOW);
    return view.state === "matched" && view.headerText === `closed ${hhmm(at(5))}`;
  })());
  check("approve gate: same head, open PR → none", gate({}).approveBlockedReason === null);
  const closedRun = deriveRunState({ ...runOf(p), phase: "closed" }, term(), p, CONTRACT_NOW);
  check("closed run → closed, not live, no-session even with a live pty", closedRun.state === "closed" && !closedRun.live && closedRun.sendBlockedReason === "no-session");
  const legacy = { ...runOf(p), turns: undefined, phase: undefined, reviewedSha: undefined, state: "finished", finishedAt: at(5) };
  check("legacy unmigrated finished record + finished terminal → ready", gate({}, legacy).state === "ready");
  const legacyPreparing = { ...runOf(p), turns: undefined, state: "preparing", startedAt: null, createdAt: at(2) };
  check("legacy preparing record without evidence → didnt-start after 15 s", gate({ activityState: "idle", busyEvidenceAt: null, idleEvidenceAt: null, codexForeground: false, agentSessionId: null }, legacyPreparing).state === "didnt-start");
  const older = deriveRunState({ ...runOf(p), previousTerminalIds: [uuid(1), uuid(2), "not-a-uuid"] }, term(), p, CONTRACT_NOW, { liveTerminalIds: new Set([uuid(2)]) });
  same("olderSessions: UUIDs only, live from liveTerminalIds", older.olderSessions, [{ terminalId: uuid(1), live: false }, { terminalId: uuid(2), live: true }]);
  const evidence = currentTurnEvidence(runOf(p, { turns: [{ seq: 1, kind: "review", startedAt: at(10) }] }), term({ busyEvidenceAt: at(9), idleEvidenceAt: at(4) }));
  check("currentTurnEvidence confirms on busy evidence and ends on later completion evidence", evidence.confirmedAt === Date.parse(at(9)) && evidence.endedAt === Date.parse(at(4)) && evidence.completed);
  const preStart = currentTurnEvidence(runOf(p, { turns: [{ seq: 1, kind: "review", startedAt: at(1) }] }), term({ busyEvidenceAt: at(9), idleEvidenceAt: at(4) }));
  check("currentTurnEvidence ignores evidence older than the turn", preStart.confirmedAt === null && !preStart.completed);
  const keys = new Set(Object.keys(gate({})));
  check("deriveRunState returns exactly the contract RunView keys", keys.size === 23 && ["askingHint", "history", "olderSessions", "findings"].every((key) => keys.has(key)));
}
{
  const queue = queueOf([1, 2, 3, 4, 5].map(() => {
    const p = pr();
    return { pull: p, run: runOf(p, { turns: [{ seq: 1, kind: "review", startedAt: at(3), confirmedAt: at(3) }] }), term: term({ activityState: "running", busyEvidenceAt: at(1) }) };
  }));
  check("concurrency: limit 4, active counts launching/reviewing runs", queue.concurrency.limit === CONCURRENCY_LIMIT && queue.concurrency.active === 5);
  check("sections follow SECTION_ORDER", SECTION_ORDER.join() === "failed,needYou,running,waitingOnAuthor,approved,doneToday,closedUpstream");
}
{
  // A re-review Codex never picked up: a FAILED card with Retry, not a stuck
  // RE-REVIEWING that holds a concurrency slot (A3).
  const p = pr({ headSha: H.b });
  const run = runOf(p, { turns: [{ seq: 1, kind: "review", startedAt: at(20), confirmedAt: at(20), endedAt: at(15) }, { seq: 2, kind: "reReview", startedAt: at(1), headSha: H.b, previousReviewedSha: H.a }] });
  const queue = queueOf([{ pull: p, run, term: term({ activityState: "finished", busyEvidenceAt: at(19), idleEvidenceAt: at(15) }) }]);
  const card = cardOf(queue, p);
  same("A3 unconfirmed re-review after 15 s → FAILED · DIDN'T START [retry, open]",
    card && { section: card.section, tag: card.tag.label, detail: card.tag.detail, primary: card.primary, actions: card.actions, state: card.run.state },
    { section: "failed", tag: "DIDN'T START", detail: "Codex didn't pick up the re-review — check the session", primary: "retry", actions: ["retry", "open"], state: "didnt-start" });
  check("A3 … it no longer counts toward concurrency", queue.concurrency.active === 0, String(queue.concurrency.active));
  check("A13 … the reviewed head is still the previous review's (approve stays blocked on the new head)", card?.run.reviewedSha === H.a && card.run.approveBlockedReason === "head-moved" && !card.run.canSend);
}
same("reReviewSuffix: moved head", reReviewSuffix(H.a, H.b, 2), ` (you last reviewed ${sha7(H.a)}; the head is now ${sha7(H.b)})`);
same("reReviewSuffix: no new commits (author re-requested)", reReviewSuffix(H.a, H.a, 0), ` (no new commits since you reviewed ${sha7(H.a)}; the author re-requested — check their replies on your review)`);
same("reReviewSuffix: unknown reviewed sha → ''", reReviewSuffix(null, H.a, null), "");
same("reReviewSuffix: unknown head → reviewed only", reReviewSuffix(H.a, null, null), ` (you last reviewed ${sha7(H.a)})`);
same("linearIdFor: branch first (any case), uppercased", linearIdFor({ headRef: "dex/eng-208-cache", title: "OPS-1 other" }), "ENG-208");
same("linearIdFor: title fallback", linearIdFor({ headRef: "kit/weekly-cohorts", title: "OPS-740 rotate the key" }), "OPS-740");
same("linearIdFor: lowercase prose in a title is not an id", linearIdFor({ headRef: "fix-decoding", title: "fix utf-8 decoding" }), null);
same("SEND_LABELS / VERDICT_EXPECTED", [SEND_LABELS.postFindings, VERDICT_EXPECTED.approveWithFindings, VERDICT_EXPECTED.reReview], ["Post findings", "APPROVED", undefined]);

finish("probe-pr-review-queue");
