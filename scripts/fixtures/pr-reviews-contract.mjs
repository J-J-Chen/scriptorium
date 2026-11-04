// FROZEN Reviews contract (build step 0). The one shared description of what
// /api/pr-reviews and its notification source look like, consumed by the backend
// probes (probe-pr-review-queue/service/transport) and by the browser probes'
// `--contract` mode, which serves these examples through request interception.
// Changing a shape needs both tracks' agreement; only the lead edits this file.
//
// Import-free plain ESM on purpose: Node imports it directly and a page can load
// it as a module, so nothing here may touch node:* or the DOM.
//
// Authority: build_spec.md amendments (A2/A8/A17/A21/A23) over plan.md's
// apiContract. Field names follow the current pr-review-*.js where the spec keeps
// them: the GitHub identity id is a decimal STRING (github.normalizedIdentity
// does String(id); identityKey is `github.com:<id>`), repositories are lowercase
// owner/name, PR urls are built from that lowercase repository, SHAs are full
// lowercase hex (the FE shortens them with sha7()), and every timestamp is an ISO
// string except the notification entity's numeric `ts` (store convention).
//
// Clock copy embedded in server strings ('finished 19:44', 'COMMENTED ✓ 19:54')
// is server-local time. The examples are pinned to CONTRACT_NOW rendered in
// CONTRACT_TIME_ZONE; a browser probe that compares rendered clocks must run the
// page in that zone (puppeteer page.emulateTimezone).

// ---------------------------------------------------------------------------
// Enums and fixed copy
// ---------------------------------------------------------------------------

export const CONTRACT_NOW = "2026-10-02T02:56:00.000Z"; // 19:56 in Los Angeles
export const CONTRACT_TIME_ZONE = "America/Los_Angeles";
export const CONCURRENCY_LIMIT = 4; // launching/reviewing review agents at once

export const SECTION_ORDER = ["failed", "needYou", "running", "waitingOnAuthor", "approved", "doneToday", "closedUpstream"];
export const SECTION_LABELS = {
  failed: "FAILED",
  needYou: "NEED YOU",
  running: "RUNNING",
  waitingOnAuthor: "WAITING ON AUTHOR",
  approved: "APPROVED",
  doneToday: "DONE · LAST 24H",
  closedUpstream: "CLOSED UPSTREAM",
};

// Card tag kinds. `rereviewing` (A23) and `dismissed` (a DISMISSED myReview under
// rule P) extend plan.md's list so every reachable tag has a kind.
export const TAG_KINDS = [
  "new", "ready", "re-requested", "asking", "reviewing", "rereviewing", "posting", "posting-late",
  "commented", "approved", "changes-requested", "dismissed", "updated-since-review", "codex-exited",
  "didnt-start", "github-disagrees", "draft", "merged", "closed",
];

// Base label per kind. A card's tag.label is the FULL chip text and always
// starts with its base: 'REVIEWING ⟳9m', 'COMMENTED ✓ 19:54', 'APPROVED ✓'.
export const TAG_LABELS = {
  new: "NEW",
  ready: "READY",
  "re-requested": "RE-REQUESTED",
  asking: "ASKING",
  reviewing: "REVIEWING",
  rereviewing: "RE-REVIEWING",
  posting: "POSTING",
  "posting-late": "POSTING · 5m+",
  commented: "COMMENTED",
  approved: "APPROVED",
  "changes-requested": "CHANGES REQUESTED",
  dismissed: "DISMISSED",
  "updated-since-review": "UPDATED SINCE REVIEW",
  "codex-exited": "CODEX EXITED",
  "didnt-start": "DIDN'T START",
  "github-disagrees": "GITHUB DISAGREES",
  draft: "DRAFT",
  merged: "MERGED",
  closed: "CLOSED",
};

export const TAG_TONES = ["sapphire", "green", "yellow", "red", "muted", "quiet", "mauve"];
// One tone per kind (red only when something positively went wrong, yellow when
// merely unfinished). MERGED is mauve as in the page header/closed-upstream boards.
export const TAG_TONE_BY_KIND = {
  new: "sapphire",
  ready: "sapphire",
  "re-requested": "sapphire",
  asking: "sapphire",
  reviewing: "green",
  rereviewing: "green",
  posting: "green",
  "posting-late": "yellow",
  commented: "quiet",
  approved: "quiet",
  "changes-requested": "muted",
  dismissed: "muted",
  "updated-since-review": "yellow",
  "codex-exited": "yellow",
  "didnt-start": "red",
  "github-disagrees": "red",
  draft: "muted",
  merged: "mauve",
  closed: "muted",
};

// needYou is ordered by this kind priority (then firstRequestedAt ascending); the
// chip preview is the first failed card, else the first needYou card.
export const NEED_YOU_ORDER = ["asking", "ready", "codex-exited", "posting-late", "updated-since-review", "re-requested", "new"];
export const SECTION_TAG_KINDS = {
  failed: ["github-disagrees", "didnt-start"],
  needYou: NEED_YOU_ORDER,
  running: ["reviewing", "rereviewing", "posting"],
  waitingOnAuthor: ["draft", "commented", "changes-requested", "dismissed"],
  // Your review approved it: nothing is left for the author to answer.
  approved: ["approved"],
  doneToday: ["merged", "closed"],
  closedUpstream: ["merged", "closed"],
};

// Derived RunView.state (plan deriveRunState). The PERSISTED run field `state`
// keeps the legacy enum preparing/running/waiting/finished/failed/interrupted
// (A17); it never appears in the snapshot. 'posted' = no app-sent verdict, but
// the viewer posted a review (typed to Codex, or on GitHub) during the current
// turn: settled like 'matched', with verdict null (the review is card.myReview).
export const RUN_STATES = [
  "launching", "reviewing", "asking", "ready", "posting", "posting-late", "matched", "acked", "posted",
  "disagrees", "codex-exited", "gone", "didnt-start", "closed",
];
// Tags that are derived from the run: the card must carry a run in one of these states.
export const TAG_RUN_STATES = {
  ready: ["ready"],
  "updated-since-review": ["ready"],
  asking: ["asking"],
  reviewing: ["launching", "reviewing"],
  rereviewing: ["launching", "reviewing"],
  posting: ["posting"],
  "posting-late": ["posting-late"],
  "codex-exited": ["codex-exited", "gone"],
  "didnt-start": ["didnt-start"],
  "github-disagrees": ["disagrees"],
};

export const SEND_KINDS = ["approve", "approveWithFindings", "postFindings", "reReview"];
export const SEND_LABELS = {
  approve: "Approve",
  approveWithFindings: "Approve with findings",
  postFindings: "Post findings",
  reReview: "Re-review latest",
};
// reReview has no GitHub readback.
export const VERDICT_EXPECTED = { approve: "APPROVED", approveWithFindings: "APPROVED", postFindings: "COMMENTED" };
export const SEND_BLOCKED_REASONS = ["no-session", "exited", "mid-turn", "asking", "posting", "not-started", "send-in-progress"];
export const APPROVE_BLOCKED_REASONS = ["head-moved", "nothing-to-approve"];
export const READBACK_STATUSES = ["posting", "posting-late", "matched", "disagrees", "acked"];
export const REVIEW_STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"];
// restore: a merged/closed PR's hibernated session (the Reviews sweep ended it
// after 30 quiet minutes); POST .../restore resumes the same Codex conversation.
export const PRIMARY_ACTIONS = ["review", "reReview", "open", "retry", "resume", "restart", "restore", "link"];
export const CARD_ACTIONS = ["review", "reReview", "open", "retry", "resume", "restart", "restore", "skip", "ignore", "ack", "openOnGithub"];

// Snapshot error codes are github.js's real codes (A17); anything else the
// module raises (cli missing, forbidden, invalid response) maps to
// github_unavailable or unknown.
export const SNAPSHOT_ERROR_CODES = ["github_auth_required", "github_rate_limited", "github_timeout", "github_unavailable", "unknown"];
export const SNAPSHOT_ERROR_BANNERS = {
  github_auth_required: "gh is signed out — run gh auth login",
  // error.resetAt in the future; with it unknown, "! GitHub rate limit reached · …" (no [Retry]); once past, [Retry] returns.
  github_rate_limited: "! GitHub rate limit · resets HH:MM · showing HH:MM data",
  other: "! GitHub didn't answer · showing HH:MM data [Retry]",
};

export const CLIENT_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const DEFAULT_PREFERENCES = {
  verdictPhrases: {
    approve: "approve without comment",
    approveWithFindings: "approve the pr and put the findings in the body. only the findings, no summary.",
    postFindings: "post the findings to the pr as a review. only the findings, no summary. dont approve or ask for changes",
    reReview: "please check the latest changes and review them. just review, dont post",
  },
  addOns: [
    { id: "linear", label: "compare to the Linear ticket", text: "compare to the Linear ticket" },
    { id: "stack", label: "review the stack as a unit", text: "review the stack as a unit" },
    { id: "light", label: "light touch", text: "light touch" },
  ],
};

// Frozen non-HTTP contract pieces.
export const NON_HTTP = {
  notificationSource: "reviews",
  notificationIdPrefix: "reviews:", // + runId
  deepLinkPrefix: "#open=reviews:", // + runId
  notificationTypes: ["review-ready", "review-asking"],
  windowEvents: { notificationOpen: "reviews:notification-open", changed: "reviews:changed" }, // open: cancelable, detail {runId}
  shiftEnterMessage: { type: "key", key: "shift-enter" }, // review xterm WS
  terminalSummaryFlag: "review", // GET /api/terminals entries gain review:true
  registryPurpose: "review", // terminals.json entry `purpose`
  dndSources: ["slack", "linear", "gmail", "gcal", "reviews"],
};

// ---------------------------------------------------------------------------
// Routes and error codes
// ---------------------------------------------------------------------------
// Every error body is {error:string, code:string, ...ERROR_EXTRAS[code]}, plus
// ok:false since the HTTP kit's envelope (4.5b; an older server's body lacks
// it, and assertErrorBody takes either). The service answers 503 'disabled' on
// every route but GET (200 enabled:false) only when built off: the unit
// probes, and the FE's offError reuses the code. Over
// HTTP the pr-reviews plugin (3.15) is on whenever these routes answer; off,
// every route is the plugin host's 503 stub {ok:false, error:{code:'plugin_*',
// plugin:'pr-reviews'}}, outside this contract. POST runs, send, restart and
// resume are the host's postJson: a non-JSON body is its 415 'json-required'
// {ok:false, error, code} before the handler runs. Acting POSTs (runs, send,
// restart, resume, restore, close, ack, skip, ignore, cleanup POST) require clientRequestId
// matching CLIENT_REQUEST_ID_PATTERN; a repeated id with the same body returns
// the original result. Any route may also fail 500 'internal'.

export const ROUTES = {
  "GET /api/pr-reviews": { ok: [200], request: null, response: "Snapshot (cached; never waits on GitHub)" },
  "POST /api/pr-reviews/refresh": { ok: [200], request: null, response: "Snapshot (forced poll, 3 s floor, awaited ≤8 s)" },
  "PATCH /api/pr-reviews/settings": { ok: [200], request: "patchSettings", response: "Snapshot" },
  "POST /api/pr-reviews/runs": { ok: [202, 200], request: "startRun", response: "202 {run, reused:false} created/restarted · 200 {run, reused:true} live session reused" },
  "GET /api/pr-reviews/runs/:id": { ok: [200], request: null, response: "{run}" },
  "POST /api/pr-reviews/runs/:id/send": { ok: [202], request: "sendVerdict", response: "{run}" },
  "POST /api/pr-reviews/runs/:id/restart": { ok: [202], request: "restart", response: "{run} (same id, new terminalId)" },
  "POST /api/pr-reviews/runs/:id/resume": { ok: [202], request: "resume", response: "{run}" },
  "POST /api/pr-reviews/runs/:id/restore": { ok: [202], request: "restore", response: "{run} (hibernated session back: fresh shell over its history, Codex resumed; JSON only)" },
  "POST /api/pr-reviews/runs/:id/close": { ok: [200], request: "close", response: "{run} (pty killed, record kept)" },
  "POST /api/pr-reviews/runs/:id/ack": { ok: [200], request: "ack", response: "{run} (local Got it; no GitHub write)" },
  "POST /api/pr-reviews/skip": { ok: [200], request: "skip", response: "Snapshot" },
  "POST /api/pr-reviews/ignore": { ok: [200], request: "ignore", response: "Snapshot (ignored:false undoes; local only, no GitHub write)" },
  "GET /api/pr-reviews/cleanup-checkouts": { ok: [200], request: null, response: "CleanupList" },
  "POST /api/pr-reviews/cleanup-checkouts": { ok: [200], request: "runCleanup", response: "CleanupResult" },
};

export const COMMON_ERROR_CODES = { internal: 500 };
const SEND_CONFLICTS = {
  "mid-turn": 409, asking: 409, posting: 409, "no-session": 409, exited: 409, "not-started": 409,
  "send-in-progress": 409, "head-moved": 409, "nothing-to-approve": 409, "paste-mode-off": 409,
  "screen-unknown": 409, "unsent-text": 409, "composer-unknown": 409, "invalid-phrase": 409,
};
// route → { code: HTTP status }.
export const ERROR_CODES = {
  "GET /api/pr-reviews": {},
  "POST /api/pr-reviews/refresh": { disabled: 503 },
  "PATCH /api/pr-reviews/settings": { disabled: 503, "invalid-request": 400, "invalid-settings": 400 },
  "POST /api/pr-reviews/runs": {
    disabled: 503, "json-required": 415, "invalid-request": 400, "not-connected": 409, "identity-changed": 409, "not-tracked": 404,
    "repository-unmapped": 409, "concurrency-limit": 409, "gh-error": 502, "zsh-missing": 409,
  },
  "GET /api/pr-reviews/runs/:id": { disabled: 503, "not-found": 404 },
  "POST /api/pr-reviews/runs/:id/send": { disabled: 503, "json-required": 415, "invalid-request": 400, "not-found": 404, ...SEND_CONFLICTS, "input-rejected": 503 },
  "POST /api/pr-reviews/runs/:id/restart": {
    disabled: 503, "json-required": 415, "invalid-request": 400, "not-found": 404, "not-connected": 409, "repository-unmapped": 409,
    "concurrency-limit": 409, "send-in-progress": 409, "zsh-missing": 409,
  },
  "POST /api/pr-reviews/runs/:id/resume": {
    disabled: 503, "json-required": 415, "invalid-request": 400, "not-found": 404, "not-resumable": 409, "shell-not-ready": 409,
    "send-in-progress": 409, "input-rejected": 503,
  },
  "POST /api/pr-reviews/runs/:id/restore": {
    disabled: 503, "invalid-request": 400, "not-found": 404, "not-restorable": 409, "unsupported-media-type": 415,
  },
  "POST /api/pr-reviews/runs/:id/close": { disabled: 503, "invalid-request": 400, "not-found": 404 },
  "POST /api/pr-reviews/runs/:id/ack": { disabled: 503, "invalid-request": 400, "not-found": 404, "not-ackable": 409 },
  "POST /api/pr-reviews/skip": { disabled: 503, "invalid-request": 400, "not-tracked": 404, "not-skippable": 409 },
  "POST /api/pr-reviews/ignore": { disabled: 503, "invalid-request": 400, "not-tracked": 404, "not-ignorable": 409 },
  "GET /api/pr-reviews/cleanup-checkouts": { disabled: 503 },
  "POST /api/pr-reviews/cleanup-checkouts": { disabled: 503, "invalid-request": 400 },
};
// Required extra fields per code. invalid-settings.field names the offending
// input: 'prompt', 'repositories', 'repositories.<i>.path', 'verdictPhrases.<kind>',
// 'addOns', 'addOns.<i>.label', 'addOns.<i>.text'.
export const ERROR_EXTRAS = { "invalid-settings": ["field"], "concurrency-limit": ["limit"] };

// ---------------------------------------------------------------------------
// Example builders (deterministic, realistic data mirroring the mockups)
// ---------------------------------------------------------------------------

const NOW_MS = Date.parse(CONTRACT_NOW);
const LOCAL_NOW_MINUTES = 19 * 60 + 56; // CONTRACT_NOW in CONTRACT_TIME_ZONE (PDT)
const at = (minutesAgo) => new Date(NOW_MS - Math.round(minutesAgo * 60_000)).toISOString();
const clock = (minutesAgo) => {
  const total = (((LOCAL_NOW_MINUTES - Math.round(minutesAgo)) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};
const sha = (prefix) => `${prefix}f0e1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d`.slice(0, 40);
const uuid = (p) => `${p}-${p.slice(0, 4)}-4${p.slice(1, 4)}-8${p.slice(4, 7)}-${p}${p.slice(0, 4)}`;
const runId = (p) => `review_${uuid(p)}`;
const REPO = "acme/app";
const ANALYTICS = "acme/analytics";
const AVATARS = { "dex-acme": 1004, "saul-acme": 1005, "ari-acme": 1006, "lyn-acme": 1007, "kit-acme": 1008 };
const author = (login) => ({ login, avatarUrl: `https://avatars.githubusercontent.com/u/${AVATARS[login]}?v=4` });
const tag = (kind, label = TAG_LABELS[kind], detail = null) => ({ kind, label, tone: TAG_TONE_BY_KIND[kind], detail });
const review = (id, state, submittedAt, commit) => ({ id, state, submittedAt, commitId: sha(commit) });

function verdictOf(kind, sentAt, headSha, status, readbackReview = null) {
  return { kind, label: SEND_LABELS[kind], expected: VERDICT_EXPECTED[kind], sentAt, headSha, readback: { status, review: readbackReview } };
}
const sent = (kind, sentAt, headSha, result) => ({ kind, label: SEND_LABELS[kind], sentAt, headSha, result });

function run(fields) {
  return {
    id: fields.id,
    prKey: fields.prKey,
    terminalId: fields.terminalId,
    live: fields.live ?? true,
    state: fields.state,
    startedAt: fields.startedAt,
    turnStartedAt: fields.turnStartedAt ?? fields.startedAt,
    turnEndedAt: fields.turnEndedAt ?? null,
    reviewedSha: fields.reviewedSha,
    headMoved: fields.headMoved ?? false,
    findings: null, // v1: findings are not parsed
    headerText: fields.headerText,
    canSend: fields.sendBlockedReason == null,
    sendBlockedReason: fields.sendBlockedReason ?? null,
    approveBlockedReason: fields.approveBlockedReason ?? null,
    verdict: fields.verdict ?? null,
    exited: fields.exited ?? null,
    sendWarning: fields.sendWarning ?? null,
    olderSessions: fields.olderSessions ?? [],
    rereviewing: fields.rereviewing ?? false,
    sendPending: fields.sendPending ?? false,
    askingHint: fields.askingHint ?? null,
    history: fields.history ?? [],
  };
}

function card(fields) {
  const repository = fields.repository ?? REPO;
  const state = fields.state ?? "open";
  return {
    key: `${repository}#${fields.number}`,
    repository,
    number: fields.number,
    url: `https://github.com/${repository}/pull/${fields.number}`,
    title: fields.title,
    author: author(fields.author),
    requestedBy: fields.requestedBy === undefined ? fields.author : fields.requestedBy,
    requestedAt: fields.requestedAt ?? null,
    isDraft: fields.isDraft ?? false,
    state,
    closedAt: fields.closedAt ?? null,
    headSha: fields.headSha,
    headRef: fields.headRef,
    baseRef: fields.baseRef ?? "main",
    headRepository: fields.headRepository === undefined ? repository : fields.headRepository,
    additions: fields.additions ?? null,
    deletions: fields.deletions ?? null,
    changedFiles: fields.changedFiles ?? null,
    updatedAt: fields.updatedAt,
    requested: fields.requested ?? true,
    linear: fields.linear ?? null,
    stackId: fields.stack?.id ?? null,
    stackIndex: fields.stack ? fields.stack.index : null,
    stackSize: fields.stack?.size ?? null,
    section: fields.section,
    tag: fields.tag,
    note: fields.note ?? null,
    approval: fields.approval ?? null,
    primary: fields.primary,
    actions: fields.actions,
    newCommits: fields.newCommits ?? null,
    forcePushed: fields.forcePushed ?? false,
    myReview: fields.myReview ?? null,
    run: fields.run ?? null,
  };
}

const DEX_STACK = "stack:acme/app:dex/invoice-pdf-cache";
const ARI_STACK = "stack:acme/app:ari/ops-744-tax-schema";

// --- runs (one per derived state; shared by the cards below) ---------------

const R = {};
R.ready12794 = run({
  id: runId("ab000002"), prKey: `${REPO}#12794`, terminalId: uuid("bc000004"), state: "ready",
  startedAt: at(20), turnEndedAt: at(12), reviewedSha: sha("cd00001"), headerText: `finished ${clock(12)}`,
});
R.reviewing12795 = run({
  id: runId("ab000004"), prKey: `${REPO}#12795`, terminalId: uuid("bc000002"), state: "reviewing",
  startedAt: at(9), reviewedSha: sha("cd00002"), headerText: "reviewing cd00002", sendBlockedReason: "mid-turn",
  // The interrupted legacy duplicate (review_ab000001) was superseded at migration.
  olderSessions: [{ terminalId: uuid("bc000003"), live: false }],
});
R.reviewing12797 = run({
  id: runId("ab000003"), prKey: `${REPO}#12797`, terminalId: uuid("bc000001"), state: "reviewing",
  startedAt: at(8), reviewedSha: sha("c3a81d5"), headerText: "reviewing c3a81d5", sendBlockedReason: "mid-turn",
});
R.asking12806 = run({
  id: runId("0a71c2e4"), prKey: `${REPO}#12806`, terminalId: uuid("3b8e0f52"), state: "asking",
  startedAt: at(6), turnEndedAt: at(1), reviewedSha: sha("5d2c9e7"), headerText: "Codex is asking · answer in the session",
  sendBlockedReason: "asking", askingHint: "Answer in the session",
});
R.exited12788 = run({
  id: runId("7c19ab30"), prKey: `${REPO}#12788`, terminalId: uuid("9d4f1e88"), state: "codex-exited",
  startedAt: at(55), turnEndedAt: at(40), reviewedSha: sha("2e6b0a4"),
  headerText: "shell still open in session 788 · findings kept in scrollback", sendBlockedReason: "exited",
  exited: { canResume: true },
});
R.gone12784 = run({
  id: runId("b2e40d17"), prKey: `${REPO}#12784`, terminalId: uuid("4a0c7b63"), live: false, state: "gone",
  startedAt: at(190), turnEndedAt: at(170), reviewedSha: sha("8f3d1c2"),
  headerText: "session 784 ended · restart to review again", sendBlockedReason: "no-session",
  exited: { canResume: false },
});
R.postingLate12783 = run({
  id: runId("c58f2a90"), prKey: `${REPO}#12783`, terminalId: uuid("5e1a9c04"), state: "posting-late",
  startedAt: at(30), turnStartedAt: at(7), turnEndedAt: at(6), reviewedSha: sha("a41e7f3"),
  headerText: "GitHub has no review yet — check the session",
  verdict: verdictOf("approve", at(7), sha("a41e7f3"), "posting-late"),
  history: [sent("approve", at(7), sha("a41e7f3"), "posting-late")],
});
R.headMoved12781 = run({
  id: runId("d03b6e51"), prKey: `${REPO}#12781`, terminalId: uuid("6f2b0d15"), state: "ready",
  startedAt: at(45), turnEndedAt: at(33), reviewedSha: sha("61ce4b8"), headMoved: true,
  headerText: "reviewed 61ce4b8 · head 9a3e1f0", approveBlockedReason: "head-moved",
});
R.matched12712 = run({
  id: runId("e6a2c4f8"), prKey: `${REPO}#12712`, terminalId: uuid("7a3c1e26"), state: "matched",
  startedAt: "2026-09-30T21:55:12.000Z", turnStartedAt: "2026-10-01T01:05:40.000Z", turnEndedAt: "2026-10-01T01:07:02.000Z",
  reviewedSha: sha("7291c99"), headMoved: true, approveBlockedReason: "head-moved",
  headerText: "you posted findings 18:06 on 7291c99 · head is now abd25b2",
  verdict: verdictOf("postFindings", "2026-10-01T01:05:40.000Z", sha("7291c99"), "matched",
    review(5361190227, "COMMENTED", "2026-10-01T01:06:54Z", "7291c99")),
  history: [sent("postFindings", "2026-10-01T01:05:40.000Z", sha("7291c99"), "matched")],
});
R.disagrees12786 = run({
  id: runId("f17d3b29"), prKey: `${REPO}#12786`, terminalId: uuid("8b4d2f37"), state: "disagrees",
  startedAt: at(40), turnStartedAt: at(14), turnEndedAt: at(12), reviewedSha: sha("b09f5e5"),
  headerText: "GitHub shows CHANGES_REQUESTED at b09f5e5 · you chose Post findings, no verdict",
  verdict: verdictOf("postFindings", at(14), sha("b09f5e5"), "disagrees",
    review(5374406372, "CHANGES_REQUESTED", at(12), "b09f5e5")),
  history: [sent("postFindings", at(14), sha("b09f5e5"), "disagrees")],
});
R.didntStart41 = run({
  id: runId("1a9e5c03"), prKey: `${ANALYTICS}#41`, terminalId: uuid("9c5e3a48"), state: "didnt-start",
  startedAt: at(3), reviewedSha: sha("d7b2e19"), headerText: "Codex never picked up the prompt (15s)",
  sendBlockedReason: "not-started",
});
R.rereviewing12779 = run({
  id: runId("2b0f6d14"), prKey: `${REPO}#12779`, terminalId: uuid("0d6f4b59"), state: "reviewing",
  startedAt: at(1500), turnStartedAt: at(2), reviewedSha: sha("e5d0c41"), rereviewing: true,
  headerText: "re-reviewing e5d0c41 · you last reviewed 0b7a2f9", sendBlockedReason: "mid-turn",
  history: [
    sent("postFindings", at(1460), sha("0b7a2f9"), "matched"),
    sent("reReview", at(2), sha("e5d0c41"), null),
  ],
});
R.posting12778 = run({
  id: runId("3c1a7e25"), prKey: `${REPO}#12778`, terminalId: uuid("1e7a5c60"), state: "posting",
  startedAt: at(28), turnStartedAt: at(1), turnEndedAt: null, reviewedSha: sha("f62a8d0"),
  headerText: "you chose Approve with findings · Codex is submitting it…", sendBlockedReason: "posting",
  verdict: verdictOf("approveWithFindings", at(1), sha("f62a8d0"), "posting"),
  history: [sent("approveWithFindings", at(1), sha("f62a8d0"), "posting")],
});
R.launching12808 = run({
  id: runId("4d2b8f36"), prKey: `${REPO}#12808`, terminalId: uuid("2f8b6d71"), state: "launching",
  startedAt: at(0.1), reviewedSha: sha("0e9c3b6"), headerText: "starting Codex…", sendBlockedReason: "not-started",
});
R.matched12770 = run({
  id: runId("5e3c9a47"), prKey: `${REPO}#12770`, terminalId: uuid("3a9c7e82"), state: "matched",
  startedAt: at(26), turnStartedAt: at(3), turnEndedAt: at(2), reviewedSha: sha("19b4f6e"),
  headerText: "matches what you chose · close when done",
  verdict: verdictOf("postFindings", at(3), sha("19b4f6e"), "matched", review(5375120044, "COMMENTED", at(2), "19b4f6e")),
  history: [sent("postFindings", at(3), sha("19b4f6e"), "matched")],
});
R.closed12768 = run({
  id: runId("6f4dab58"), prKey: `${REPO}#12768`, terminalId: uuid("4b0d8f93"), live: false, state: "closed",
  startedAt: at(330), turnStartedAt: at(301), turnEndedAt: at(299), reviewedSha: sha("2ac5d7f"),
  headerText: "session closed", sendBlockedReason: "no-session",
  verdict: verdictOf("approve", at(301), sha("2ac5d7f"), "matched", review(5372230981, "APPROVED", at(300), "2ac5d7f")),
  history: [sent("approve", at(301), sha("2ac5d7f"), "matched")],
});
R.acked12765 = run({
  id: runId("70a5bc69"), prKey: `${REPO}#12765`, terminalId: uuid("5c1e9a04"), state: "acked",
  startedAt: at(210), turnStartedAt: at(182), turnEndedAt: at(180), reviewedSha: sha("3bd6e80"),
  headerText: "you acknowledged GitHub's CHANGES_REQUESTED · close when done",
  verdict: verdictOf("postFindings", at(182), sha("3bd6e80"), "acked", review(5371880617, "CHANGES_REQUESTED", at(180), "3bd6e80")),
  history: [sent("postFindings", at(182), sha("3bd6e80"), "acked")],
});
R.matched12515 = run({
  id: runId("81b6cd7a"), prKey: `${REPO}#12515`, terminalId: uuid("6d2fab15"), state: "matched",
  startedAt: at(140), turnStartedAt: at(102), turnEndedAt: at(101), reviewedSha: sha("4ce7f91"),
  headerText: `merged ${clock(76)}`, approveBlockedReason: "nothing-to-approve",
  verdict: verdictOf("approve", at(102), sha("4ce7f91"), "matched", review(5373011458, "APPROVED", at(101), "4ce7f91")),
  history: [sent("approve", at(102), sha("4ce7f91"), "matched")],
});
// Codex posted the findings with gh during its turn (no verdict button): the
// viewer's own review settles the session; RUN_EXAMPLE_REVIEWS.posted is it.
R.posted12804 = run({
  id: runId("a3e5f7b9"), prKey: `${REPO}#12804`, terminalId: uuid("8c2e4a06"), state: "posted",
  startedAt: at(35), turnEndedAt: at(12), reviewedSha: sha("7b3e9d1"),
  headerText: `you posted COMMENTED ${clock(13)} on 7b3e9d1 · close when done`,
});
R.closedPr12771 = run({
  id: runId("92c7de8b"), prKey: `${REPO}#12771`, terminalId: uuid("7e3a0c26"), state: "ready",
  startedAt: at(700), turnEndedAt: at(680), reviewedSha: sha("5df8a02"),
  headerText: `closed ${clock(661)} · session still open`, approveBlockedReason: "nothing-to-approve",
});

// --- cards -----------------------------------------------------------------

const C = {};
C.c41 = card({
  repository: ANALYTICS, number: 41, title: "add the weekly signup cohort model", author: "kit-acme",
  requestedAt: at(4), headSha: sha("d7b2e19"), headRef: "kit/weekly-cohorts", additions: 214, deletions: 9, changedFiles: 6,
  updatedAt: at(5), section: "failed", tag: tag("didnt-start", undefined, "Codex never picked up the prompt (15s)"),
  primary: "retry", actions: ["retry", "open"], run: R.didntStart41,
});
C.c12786 = card({
  number: 12786, title: "ENG-205 retry invoice writes on conflict", author: "dex-acme",
  requestedAt: at(65), requested: false, headSha: sha("b09f5e5"), headRef: "dex/eng-205-retry-writes",
  additions: 88, deletions: 31, changedFiles: 4, updatedAt: at(12), linear: "ENG-205", section: "failed",
  tag: tag("github-disagrees", undefined, "GitHub shows CHANGES_REQUESTED at b09f5e5 · you chose Post findings, no verdict"),
  primary: "open", actions: ["openOnGithub", "ack", "open"],
  myReview: review(5374406372, "CHANGES_REQUESTED", at(12), "b09f5e5"), run: R.disagrees12786,
});
C.c12806 = card({
  number: 12806, title: "ENG-214 cap job fan-out per invoice batch", author: "kit-acme", requestedAt: at(15),
  headSha: sha("5d2c9e7"), headRef: "kit/eng-214-fanout-cap", additions: 57, deletions: 12, changedFiles: 3,
  updatedAt: at(14), linear: "ENG-214", section: "needYou", tag: tag("asking"), primary: "open",
  actions: ["open", "restart", "openOnGithub"], run: R.asking12806,
});
C.c12794 = card({
  number: 12794, title: "ENG-208 make invoice PDF rendering cache-friendly", author: "dex-acme",
  requestedAt: "2026-09-30T22:40:09Z", headSha: sha("cd00001"), headRef: "dex/invoice-pdf-cache",
  additions: 146, deletions: 63, changedFiles: 8, updatedAt: at(25), linear: "ENG-208",
  stack: { id: DEX_STACK, index: 0, size: 3 }, section: "needYou", tag: tag("ready"), primary: "open",
  actions: ["open", "restart", "openOnGithub"], run: R.ready12794,
});
C.c12788 = card({
  number: 12788, title: "ENG-206 move invoice retries into the worker", author: "lyn-acme",
  requestedAt: at(80), headSha: sha("2e6b0a4"), headRef: "lyn/eng-206-worker-retries", additions: 133, deletions: 70,
  changedFiles: 9, updatedAt: at(60), linear: "ENG-206", section: "needYou",
  tag: tag("codex-exited", undefined, "shell open"), primary: "resume", actions: ["resume", "restart", "open"],
  run: R.exited12788,
});
C.c12784 = card({
  number: 12784, title: "OPS-738 page on stuck CSV exports", author: "kit-acme", requestedAt: at(200),
  headSha: sha("8f3d1c2"), headRef: "kit/ops-738-stuck-exports", additions: 41, deletions: 3, changedFiles: 2,
  updatedAt: at(180), linear: "OPS-738", section: "needYou", tag: tag("codex-exited", undefined, "session ended"),
  primary: "restart", actions: ["restart", "openOnGithub"], run: R.gone12784,
});
C.c12783 = card({
  number: 12783, title: "OPS-735 retry the CSV export on quota errors", author: "saul-acme", requestedAt: at(35),
  headSha: sha("a41e7f3"), headRef: "saul/ops-735-quota-retry", additions: 64, deletions: 18, changedFiles: 3,
  updatedAt: at(31), linear: "OPS-735", section: "needYou", tag: tag("posting-late"), primary: "open",
  actions: ["open", "openOnGithub"], run: R.postingLate12783,
});
C.c12781 = card({
  number: 12781, title: "ENG-204 stream import progress to the UI", author: "lyn-acme", requestedAt: at(50),
  headSha: sha("9a3e1f0"), headRef: "lyn/eng-204-stream-results", additions: 201, deletions: 44, changedFiles: 11,
  updatedAt: at(9), linear: "ENG-204", section: "needYou", tag: tag("updated-since-review", undefined, "1 new commit"),
  note: "1 new commit", newCommits: 1, primary: "reReview", actions: ["reReview", "open", "openOnGithub"],
  run: R.headMoved12781,
});
C.c12712 = card({
  number: 12712, title: "feat(infra): OPS-712 alert on sustained webhook failures the delivery queue does not retry",
  author: "saul-acme", requestedAt: "2026-10-01T14:22:48Z", headSha: sha("abd25b2"), headRef: "feat/ops-712-failure-alerts",
  baseRef: "feat/ops-712-reconciliation", additions: 318, deletions: 52, changedFiles: 14, updatedAt: "2026-10-01T14:22:48Z",
  linear: "OPS-712", section: "needYou", tag: tag("re-requested"), note: "2 new commits", newCommits: 2,
  primary: "reReview", actions: ["reReview", "open", "openOnGithub"],
  myReview: review(5361190227, "COMMENTED", "2026-10-01T01:06:54Z", "7291c99"), run: R.matched12712,
});
C.c12799 = card({
  number: 12799, title: "OPS-740 rotate the webhook signing key", author: "kit-acme", requestedAt: at(160),
  headSha: sha("c8e2b45"), headRef: "kit/ops-740-rotate-key", additions: 22, deletions: 8, changedFiles: 2,
  updatedAt: at(120), linear: "OPS-740", section: "needYou", tag: tag("new"),
  approval: { by: ["review-bot[bot]"], stale: false }, primary: "review", actions: ["review", "ignore", "openOnGithub"],
});
C.c12801 = card({
  number: 12801, title: "OPS-744 add the tax rate schema", author: "ari-acme", requestedAt: at(42),
  headSha: sha("e0a7c93"), headRef: "ari/ops-744-tax-schema", additions: 96, deletions: 0, changedFiles: 4,
  updatedAt: at(41), linear: "OPS-744", stack: { id: ARI_STACK, index: 0, size: 2 }, section: "needYou", tag: tag("new"),
  primary: "review", actions: ["review", "ignore", "openOnGithub"],
});
C.c12802 = card({
  number: 12802, title: "OPS-744 backfill the tax rates", author: "ari-acme", requestedAt: at(41),
  headSha: sha("f1b8da4"), headRef: "ari/ops-744-tax-backfill", baseRef: "ari/ops-744-tax-schema",
  additions: 173, deletions: 12, changedFiles: 6, updatedAt: at(40), linear: "OPS-744",
  stack: { id: ARI_STACK, index: 1, size: 2 }, section: "needYou", tag: tag("new"), primary: "review",
  actions: ["review", "ignore", "openOnGithub"],
});
C.c12795 = card({
  number: 12795, title: "ENG-209 tag invoices with customer segments", author: "dex-acme",
  requestedAt: "2026-09-30T22:40:31Z", headSha: sha("cd00002"), headRef: "dex/invoice-segments",
  baseRef: "dex/invoice-pdf-cache", additions: 392, deletions: 18, changedFiles: 12, updatedAt: at(24),
  linear: "ENG-209", stack: { id: DEX_STACK, index: 1, size: 3 }, section: "running",
  tag: tag("reviewing", "REVIEWING ⟳9m", "9m"), primary: "open", actions: ["open", "restart", "openOnGithub"],
  run: R.reviewing12795,
});
C.c12797 = card({
  number: 12797, title: "ENG-210 ENG-212 default the PDF render to the cached path", author: "dex-acme",
  requestedAt: "2026-09-30T22:41:02Z", headSha: sha("c3a81d5"), headRef: "dex/pdf-default-cached",
  baseRef: "dex/invoice-segments", additions: 472, deletions: 132, changedFiles: 32, updatedAt: at(23),
  linear: "ENG-210", stack: { id: DEX_STACK, index: 2, size: 3 }, section: "running",
  tag: tag("reviewing", "REVIEWING ⟳8m", "8m"), primary: "open", actions: ["open", "restart", "openOnGithub"],
  run: R.reviewing12797,
});
C.c12779 = card({
  number: 12779, title: "OPS-729 dedupe webhook events before export", author: "saul-acme", requestedAt: at(4),
  headSha: sha("e5d0c41"), headRef: "saul/ops-729-dedupe", additions: 77, deletions: 25, changedFiles: 5, updatedAt: at(4),
  linear: "OPS-729", section: "running", tag: tag("rereviewing", "RE-REVIEWING ⟳2m", "2m"), primary: "open",
  actions: ["open", "openOnGithub"], myReview: review(5352970113, "COMMENTED", at(1458), "0b7a2f9"), run: R.rereviewing12779,
});
C.c12778 = card({
  number: 12778, title: "OPS-733 surface tax total drift in the admin view", author: "lyn-acme", requestedAt: at(33),
  headSha: sha("f62a8d0"), headRef: "lyn/ops-733-tax-drift", additions: 129, deletions: 37, changedFiles: 7,
  updatedAt: at(29), linear: "OPS-733", section: "running", tag: tag("posting"), primary: "open",
  actions: ["open", "openOnGithub"], run: R.posting12778,
});
C.c12770 = card({
  number: 12770, title: "ENG-203 cache the tax schema lookups", author: "ari-acme", requestedAt: at(31), requested: false,
  headSha: sha("19b4f6e"), headRef: "ari/eng-203-schema-cache", additions: 58, deletions: 21, changedFiles: 3, updatedAt: at(2),
  linear: "ENG-203", section: "waitingOnAuthor", tag: tag("commented", `COMMENTED ✓ ${clock(2)}`),
  primary: "open", actions: ["skip", "open", "openOnGithub"],
  myReview: review(5375120044, "COMMENTED", at(2), "19b4f6e"), run: R.matched12770,
});
C.c12803 = card({
  number: 12803, title: "ENG-215 split invoice import into stages", author: "dex-acme", requestedAt: at(644), isDraft: true,
  headSha: sha("6a4f0b2"), headRef: "dex/eng-215-stages", additions: 260, deletions: 98, changedFiles: 15, updatedAt: at(30),
  linear: "ENG-215", section: "waitingOnAuthor", tag: tag("draft"), primary: "review", actions: ["review", "skip", "openOnGithub"],
});
C.c12765 = card({
  number: 12765, title: "ENG-201 split the report builder into stages", author: "lyn-acme", requestedAt: at(215), requested: false,
  headSha: sha("3bd6e80"), headRef: "lyn/eng-201-builder-stages", additions: 310, deletions: 140, changedFiles: 17,
  updatedAt: at(170), linear: "ENG-201", section: "waitingOnAuthor", tag: tag("changes-requested"), primary: "open",
  actions: ["skip", "open", "openOnGithub"], myReview: review(5371880617, "CHANGES_REQUESTED", at(180), "3bd6e80"),
  run: R.acked12765,
});
C.c12768 = card({
  number: 12768, title: "OPS-725 tighten the export retry window", author: "kit-acme", requestedAt: at(335), requested: false,
  headSha: sha("2ac5d7f"), headRef: "kit/ops-725-retry-window", additions: 19, deletions: 7, changedFiles: 2, updatedAt: at(240),
  linear: "OPS-725", section: "approved", tag: tag("approved", "APPROVED ✓"), primary: "link",
  actions: ["skip", "openOnGithub"], myReview: review(5372230981, "APPROVED", at(300), "2ac5d7f"), run: R.closed12768,
});
C.c12762 = card({
  number: 12762, title: "OPS-720 drop the legacy usage table", author: "saul-acme", requestedAt: at(1300), requested: false,
  headSha: sha("7e1c4a9"), headRef: "saul/ops-720-drop-legacy", additions: 4, deletions: 211, changedFiles: 6, updatedAt: at(600),
  linear: "OPS-720", section: "waitingOnAuthor", tag: tag("dismissed"), primary: "link", actions: ["skip", "openOnGithub"],
  myReview: review(5368004129, "DISMISSED", at(1200), "7e1c4a9"),
});
C.c12515 = card({
  number: 12515, title: "OPS-712 reconcile daily webhook deliveries", author: "saul-acme", requestedAt: at(150), requested: false,
  state: "merged", closedAt: at(76), headSha: sha("4ce7f91"), headRef: "feat/ops-712-reconciliation",
  baseRef: "feat/ops-712-delivery-export", additions: 540, deletions: 61, changedFiles: 19, updatedAt: at(76),
  linear: "OPS-712", section: "doneToday", tag: tag("merged", undefined, clock(76)), note: `merged ${clock(76)}`,
  primary: "open", actions: ["open", "openOnGithub"], myReview: review(5373011458, "APPROVED", at(101), "4ce7f91"),
  run: R.matched12515,
});
C.c12780 = card({
  number: 12780, title: "ENG-207 pin the PDF renderer version", author: "dex-acme", requestedAt: at(700), requested: false,
  state: "merged", closedAt: at(626), headSha: sha("8b5e2d6"), headRef: "dex/eng-207-pin-renderer", additions: 6, deletions: 2,
  changedFiles: 1, updatedAt: at(626), linear: "ENG-207", section: "closedUpstream", tag: tag("merged", undefined, clock(626)),
  note: `merged ${clock(626)}`, primary: "link", actions: ["openOnGithub"],
});
C.c12771 = card({
  number: 12771, title: "OPS-731 move delivery alerts to the webhook service", author: "kit-acme", requestedAt: at(720),
  requested: false, state: "closed", closedAt: at(661), headSha: sha("5df8a02"), headRef: "kit/ops-731-alerts-move",
  additions: 87, deletions: 49, changedFiles: 5, updatedAt: at(661), linear: "OPS-731", section: "closedUpstream",
  tag: tag("closed", undefined, clock(661)), note: `closed ${clock(661)} · session still open`, primary: "open",
  actions: ["open", "openOnGithub"], run: R.closedPr12771,
});

const BASE = {
  enabled: true,
  connected: true,
  identity: { id: "1000001", login: "wren-acme" },
  updatedAt: at(0.2), // 'Updated 12s ago'
  refreshing: false,
  stale: false,
  error: null,
  loading: false,
  settings: {
    provider: "codex",
    model: "",
    effort: "",
    prompt: "Please review this pr: {PR URL}\nJust review for now, dont post anything yet",
    repositories: [
      { repository: REPO, path: "/Users/you/src/APP" },
      { repository: ANALYTICS, path: "/Users/you/src/analytics" },
    ],
  },
  preferences: DEFAULT_PREFERENCES,
  agent: { provider: "codex", model: "gpt-6-astra", effort: "ultra", access: "full", approvals: "never", folderLabel: "APP" },
};
const DND_OFF = { dnd: false, dndEpoch: "f3b1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d", dndRevision: 3, dndSuppressedThrough: null };
const ZERO_COUNTS = { needYou: 0, running: 0, failed: 0, waitingOnAuthor: 0, approved: 0, doneToday: 0, closedUpstream: 0 };

function snapshot(fields) {
  return {
    ...BASE,
    ...fields,
    counts: fields.counts ?? ZERO_COUNTS,
    preview: fields.preview ?? null,
    sectionOrder: SECTION_ORDER,
    cards: fields.cards ?? [],
    stacks: fields.stacks ?? [],
    ignored: fields.ignored ?? [],
    concurrency: fields.concurrency ?? { limit: CONCURRENCY_LIMIT, active: 0 },
    ...DND_OFF,
    ...(fields.dndFields || {}),
    ...(fields.dndFields ? { dndFields: undefined } : {}),
  };
}
function withoutUndefined(value) { return JSON.parse(JSON.stringify(value)); }

const MAIN_CARDS = [
  C.c41, C.c12786,
  C.c12806, C.c12794, C.c12788, C.c12784, C.c12783, C.c12781, C.c12712, C.c12799, C.c12801, C.c12802,
  C.c12795, C.c12797, C.c12779, C.c12778,
  C.c12770, C.c12803, C.c12765, C.c12762,
  C.c12768,
  C.c12515,
  C.c12780, C.c12771,
];
const MAIN_STACKS = [
  {
    id: DEX_STACK, repository: REPO, label: "DEX-ACME · STACK OF 3 · ENG-208", linear: "ENG-208", section: "needYou",
    keys: [`${REPO}#12794`, `${REPO}#12795`, `${REPO}#12797`], reviewAllKeys: [], reviewAllEligible: false,
  },
  {
    id: ARI_STACK, repository: REPO, label: "ARI-ACME · STACK OF 2 · OPS-744", linear: "OPS-744", section: "needYou",
    keys: [`${REPO}#12801`, `${REPO}#12802`], reviewAllKeys: [`${REPO}#12801`, `${REPO}#12802`], reviewAllEligible: true,
  },
];
const MAIN = {
  counts: { needYou: 10, running: 4, failed: 2, waitingOnAuthor: 4, approved: 1, doneToday: 1, closedUpstream: 2 },
  preview: { key: `${ANALYTICS}#41`, number: 41, text: "#41 didn't start · add the weekly signup cohort model", tone: "red" },
  cards: MAIN_CARDS,
  stacks: MAIN_STACKS,
  // Review all 2 on the OPS-744 stack launches only 4 − 3 = 1; the other stays NEW.
  concurrency: { limit: CONCURRENCY_LIMIT, active: 3 },
};

// The default snapshot: every section non-empty, every tag kind at least once,
// a 3-PR chain stack (no [Review all]) and a 2-PR all-NEW stack ([Review all 2]).
export const SNAPSHOT_EXAMPLE = withoutUndefined(snapshot(MAIN));

// Cards for the degraded/quiet boards (03-edge).
const E = {};
E.c12712waiting = card({
  number: 12712, title: "feat(infra): OPS-712 alert on sustained webhook failures the delivery queue does not retry",
  author: "saul-acme", requestedAt: "2026-09-30T21:41:48Z", requested: false, headSha: sha("7291c99"),
  headRef: "feat/ops-712-failure-alerts", baseRef: "feat/ops-712-reconciliation", additions: 301, deletions: 47, changedFiles: 13,
  updatedAt: "2026-10-01T01:06:54Z", linear: "OPS-712", section: "waitingOnAuthor", tag: tag("commented", "COMMENTED ✓ 18:06"),
  primary: "open", actions: ["skip", "open", "openOnGithub"],
  myReview: review(5361190227, "COMMENTED", "2026-10-01T01:06:54Z", "7291c99"),
  run: { ...R.matched12712, headMoved: false, approveBlockedReason: null, headerText: "matches what you chose · close when done" },
});
E.c12513 = card({
  number: 12513, title: "OPS-712 export webhook deliveries to the archive", author: "saul-acme", requestedAt: at(400), requested: false,
  state: "merged", closedAt: at(300), headSha: sha("0c3f8e5"), headRef: "feat/ops-712-delivery-export",
  additions: 412, deletions: 30, changedFiles: 16, updatedAt: at(300), linear: "OPS-712", section: "doneToday",
  tag: tag("merged", undefined, clock(300)), note: `merged ${clock(300)}`, primary: "link", actions: ["openOnGithub"],
  myReview: review(5370140921, "APPROVED", at(320), "0c3f8e5"),
});
E.c12667 = card({
  number: 12667, title: "ENG-198 drop the unused render cache table", author: "dex-acme", requestedAt: at(1300), requested: false,
  state: "merged", closedAt: at(520), headSha: sha("9d0a6b1"), headRef: "dex/eng-198-drop-cache", additions: 3, deletions: 88,
  changedFiles: 4, updatedAt: at(520), linear: "ENG-198", section: "closedUpstream", tag: tag("merged", undefined, clock(520)),
  note: `merged ${clock(520)}`, primary: "link", actions: ["openOnGithub"],
  run: run({
    id: runId("a3d8ef9c"), prKey: `${REPO}#12667`, terminalId: uuid("8f4b1d37"), live: false, state: "closed",
    startedAt: at(1290), turnEndedAt: at(1270), reviewedSha: sha("9d0a6b1"), headerText: "session closed",
    sendBlockedReason: "no-session", approveBlockedReason: "nothing-to-approve",
  }),
});
const STALE_CARDS = [C.c12799, C.c12803, C.c12780, C.c12771];
const STALE_COUNTS = { ...ZERO_COUNTS, needYou: 1, waitingOnAuthor: 1, closedUpstream: 2 };
const STALE_PREVIEW = { key: `${REPO}#12799`, number: 12799, text: "#12799 new · OPS-740 rotate the webhook signing key", tone: "sapphire" };

export const SNAPSHOT_VARIANTS = withoutUndefined({
  // Before the first poll completes: skeleton.
  loading: snapshot({ identity: null, connected: false, updatedAt: null, loading: true, refreshing: true }),
  // 'Nothing needs you · 1 waiting on author · Updated 12s ago'.
  empty: snapshot({
    counts: { ...ZERO_COUNTS, waitingOnAuthor: 1, doneToday: 2, closedUpstream: 1 },
    cards: [E.c12712waiting, C.c12515, E.c12513, E.c12667],
    concurrency: { limit: CONCURRENCY_LIMIT, active: 0 },
  }),
  // A loaded queue with nothing in it at all.
  none: snapshot({}),
  // Two polls in a row failed, or the failure needs the user: banner "! GitHub didn't answer · showing 09:41 data [Retry]", cards kept.
  stale: snapshot({
    updatedAt: "2026-10-01T16:41:00.000Z", stale: true,
    error: { code: "github_timeout", message: "GitHub did not respond in time. Try again." },
    counts: STALE_COUNTS, preview: STALE_PREVIEW, cards: STALE_CARDS,
  }),
  // Rate limited until a known reset: banner "! GitHub rate limit · resets 20:06 · showing 19:41 data", no
  // [Retry] (the server would not poll before the reset), cards kept.
  rateLimited: snapshot({
    updatedAt: "2026-10-02T02:41:00.000Z", stale: true,
    error: { code: "github_rate_limited", message: "GitHub rate limit reached. Try again shortly.", resetAt: "2026-10-02T03:06:03.000Z" },
    counts: STALE_COUNTS, preview: STALE_PREVIEW, cards: STALE_CARDS,
  }),
  // gh signed out: connected:false; the last verified account's queue stays visible (stale).
  ghAuth: snapshot({
    connected: false, updatedAt: "2026-10-01T16:41:00.000Z", stale: true,
    error: { code: "github_auth_required", message: "Sign in to GitHub CLI with gh auth login to load review requests." },
    counts: STALE_COUNTS, preview: STALE_PREVIEW, cards: STALE_CARDS,
  }),
  // Reviews bell on: counts stay; the FE hides the preview and the server suppresses toast/OS.
  dnd: snapshot({
    ...MAIN,
    dndFields: { dnd: true, dndRevision: 4, dndSuppressedThrough: { epoch: DND_OFF.dndEpoch, revision: 4 } },
  }),
  // REPORT_VIEWER_PR_REVIEWS off: GET still answers 200, the chip hides.
  disabled: snapshot({ enabled: false, connected: false, identity: null, updatedAt: null }),
});

// One RunView per derived state (RUN_EXAMPLES[s].state === s) ...
export const RUN_EXAMPLES = withoutUndefined({
  launching: R.launching12808,
  reviewing: R.reviewing12795,
  asking: R.asking12806,
  ready: R.ready12794,
  posting: R.posting12778,
  "posting-late": R.postingLate12783,
  matched: R.matched12770,
  acked: R.acked12765,
  posted: R.posted12804,
  disagrees: R.disagrees12786,
  "codex-exited": R.exited12788,
  gone: R.gone12784,
  "didnt-start": R.didntStart41,
  closed: R.closed12768,
});
// The viewer review (card.myReview / the tracked entry's evidence) a RunView
// example derives from: deriveRunState(run, term, pull, now, {myReview}).
export const RUN_EXAMPLE_REVIEWS = withoutUndefined({
  posted: review(5376021194, "COMMENTED", at(13), "7b3e9d1"),
});
// ... plus the gating variants: every sendBlockedReason, head moved, closed PR, rereviewing.
export const RUN_VARIANTS = withoutUndefined({
  "ready-send-pending": { ...R.ready12794, canSend: false, sendBlockedReason: "send-in-progress", sendPending: true },
  "ready-head-moved": R.headMoved12781,
  "ready-pr-closed": R.closedPr12771,
  "matched-head-moved": R.matched12712,
  "merged-matched": R.matched12515,
  "reviewing-rereview": R.rereviewing12779,
  "codex-exited-no-resume": { ...R.exited12788, exited: { canResume: false } },
  "posted-codex-exited": { ...R.posted12804, canSend: false, sendBlockedReason: "exited", exited: { canResume: true } },
  // A confirmed verdict whose shell outlived Codex (re-requested since): a
  // re-review starts a fresh session.
  "matched-codex-exited": { ...R.matched12712, canSend: false, sendBlockedReason: "exited", exited: { canResume: true } },
  "acked-codex-exited": { ...R.acked12765, canSend: false, sendBlockedReason: "exited", exited: { canResume: false } },
  "gone-exited": { ...R.gone12784, sendBlockedReason: "exited", headerText: "session 784 exited · restart to review again" },
  "posting-send-warning": { ...R.posting12778, sendWarning: "Codex didn't pick it up — check the session" },
});

// The 'reviews' notification entity as the FE sees it (store-owned fields such
// as state/stateTimes/seq/groupKey are allowed alongside).
export const NOTIFICATION_ENTITY_EXAMPLE = {
  id: `reviews:${R.ready12794.id}`,
  source: "reviews",
  type: "review-ready",
  priority: "action",
  title: "Review ready · #12794",
  body: "ENG-208 make invoice PDF rendering cache-friendly",
  ts: Date.parse(R.ready12794.turnEndedAt),
  deepLink: `#open=reviews:${R.ready12794.id}`,
  raw: { runId: R.ready12794.id, prKey: R.ready12794.prKey, number: 12794, terminalId: R.ready12794.terminalId },
};
export const NOTIFICATION_ASKING_EXAMPLE = {
  id: `reviews:${R.asking12806.id}`,
  source: "reviews",
  type: "review-asking",
  priority: "action",
  title: "Codex is asking · #12806",
  body: "ENG-214 cap job fan-out per invoice batch",
  ts: Date.parse(R.asking12806.turnEndedAt),
  deepLink: `#open=reviews:${R.asking12806.id}`,
  raw: { runId: R.asking12806.id, prKey: R.asking12806.prKey, number: 12806, terminalId: R.asking12806.terminalId },
};
// What notify.upsert(partial) / notificationPartials() hand to store.ingest('reviews', …).
export const NOTIFICATION_PARTIAL_EXAMPLE = {
  localId: R.ready12794.id,
  type: "review-ready",
  priority: "action",
  title: "Review ready · #12794",
  body: "ENG-208 make invoice PDF rendering cache-friendly",
  groupKey: `reviews:${R.ready12794.id}`,
  ts: Date.parse(R.ready12794.turnEndedAt),
  deepLink: `#open=reviews:${R.ready12794.id}`,
  raw: { runId: R.ready12794.id, prKey: R.ready12794.prKey, number: 12794, terminalId: R.ready12794.terminalId },
};

const REQ = (p) => uuid(p);
export const REQUEST_EXAMPLES = {
  startRun: { repository: REPO, number: 12801, clientRequestId: REQ("c0ffee01"), addOnIds: ["linear"] },
  sendVerdict: { kind: "postFindings", clientRequestId: REQ("c0ffee02") },
  sendApproveAnyway: { kind: "approve", clientRequestId: REQ("c0ffee03"), force: true }, // only bypasses head-moved
  // only bypasses composer-unknown; ["head-moved", "composer"] carries both clicks
  sendAnyway: { kind: "postFindings", clientRequestId: REQ("c0ffee0c"), force: "composer" },
  sendReReview: { kind: "reReview", clientRequestId: REQ("c0ffee04"), addOnIds: ["stack"] }, // addOnIds: reReview only
  restart: { clientRequestId: REQ("c0ffee05") },
  resume: { clientRequestId: REQ("c0ffee06") },
  restore: { clientRequestId: REQ("c0ffee0b") },
  close: { clientRequestId: REQ("c0ffee07") },
  ack: { clientRequestId: REQ("c0ffee08") },
  skip: { key: `${REPO}#12770`, clientRequestId: REQ("c0ffee09") }, // waitingOnAuthor/approved cards only
  ignore: { key: `${REPO}#12799`, ignored: true, clientRequestId: REQ("c0ffee0a") }, // NEW/RE-REQUESTED, no live session; false undoes
  patchSettings: {
    // All optional. Phrases/add-on text: 1..500 chars, single line, no C0/DEL;
    // ≤12 add-ons, label 1..60, id minted from the label when absent. The prompt
    // accepts {url} and {PR URL}. includeTeams is still accepted but never shown.
    prompt: "Please review this pr: {url}\nJust review for now, dont post anything yet",
    repositories: [{ repository: REPO, path: "/Users/you/src/APP" }],
    verdictPhrases: { postFindings: DEFAULT_PREFERENCES.verdictPhrases.postFindings },
    addOns: [...DEFAULT_PREFERENCES.addOns, { label: "check the migrations" }],
  },
  runCleanup: { confirm: true, clientRequestId: REQ("c0ffee0a") },
};

const CHECKOUTS = "/Users/you/src/report-viewer/.logs/pr-reviews/checkouts";
const MB = 1024 * 1024;
const legacy = (p) => ({ path: `${CHECKOUTS}/${runId(p)}`, runId: runId(p), ref: `refs/report-viewer/reviews/${runId(p)}` });
// GET/POST /api/pr-reviews/cleanup-checkouts (A12). bytes come from `du -sk`
// (null when it failed). totalBytes sums every listed checkout (null counts 0).
export const CLEANUP_EXAMPLES = {
  list: {
    candidates: [{ ...legacy("ab000001"), bytes: 374 * MB }],
    inUse: [
      { ...legacy("ab000002"), terminalId: uuid("bc000004"), bytes: 379 * MB },
      { ...legacy("ab000003"), terminalId: uuid("bc000001"), bytes: 418 * MB },
      { ...legacy("ab000004"), terminalId: uuid("bc000002"), bytes: 374 * MB },
    ],
    skipped: [],
    totalBytes: (374 + 379 + 418 + 374) * MB,
    staleLaunchFiles: 4,
  },
  listEmpty: { candidates: [], inUse: [], skipped: [], totalBytes: 0, staleLaunchFiles: 0 },
  result: {
    removed: [{ ...legacy("ab000001"), bytes: 374 * MB }],
    skipped: [
      { ...legacy("ab000002"), reason: "in-use", detail: null },
      { ...legacy("ab000003"), reason: "in-use", detail: null },
      { ...legacy("ab000004"), reason: "in-use", detail: null },
    ],
    freedBytes: 374 * MB,
    removedLaunchFiles: 4,
  },
  resultPartial: {
    removed: [],
    skipped: [
      { ...legacy("ab000001"), reason: "dirty", detail: "2 modified files" },
      { ...legacy("ab000002"), reason: "git-failed", detail: "git worktree remove exited 128" },
      { ...legacy("ab000003"), reason: "not-a-worktree", detail: null },
    ],
    freedBytes: 0,
    removedLaunchFiles: 0,
  },
};

// ---------------------------------------------------------------------------
// Shape assertions — each throws Error("pr-reviews contract: <$.json.path>: …")
// ---------------------------------------------------------------------------

const REPOSITORY_PATTERN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/;
const PR_KEY_PATTERN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}#[1-9]\d*$/;
const LOGIN_PATTERN = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUN_ID_PATTERN = /^review_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LINEAR_PATTERN = /^[A-Z][A-Z0-9]+-\d+$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const ADD_ON_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const SNAPSHOT_KEYS = [
  "enabled", "connected", "identity", "updatedAt", "refreshing", "stale", "error", "loading", "settings",
  "preferences", "agent", "counts", "preview", "sectionOrder", "cards", "stacks", "ignored", "concurrency",
  "dnd", "dndEpoch", "dndRevision", "dndSuppressedThrough",
];
// The ignored requests the queue leaves out (newest ignore first): only enough
// to list them with an Unignore. A server without ignore omits it (= []).
const IGNORED_KEYS = ["key", "repository", "number", "title", "ignoredAt"];
const CARD_KEYS = [
  "key", "repository", "number", "url", "title", "author", "requestedBy", "requestedAt", "isDraft", "state", "closedAt",
  "headSha", "headRef", "baseRef", "headRepository", "additions", "deletions", "changedFiles", "updatedAt", "requested",
  "linear", "stackId", "stackIndex", "stackSize", "section", "tag", "note", "approval", "primary", "actions",
  "newCommits", "forcePushed", "myReview", "run",
];
const RUN_KEYS = [
  "id", "prKey", "terminalId", "live", "state", "startedAt", "turnStartedAt", "turnEndedAt", "reviewedSha", "headMoved",
  "findings", "headerText", "canSend", "sendBlockedReason", "approveBlockedReason", "verdict", "exited", "sendWarning",
  "olderSessions", "rereviewing", "sendPending", "askingHint", "history",
];
const STACK_KEYS = ["id", "repository", "label", "linear", "section", "keys", "reviewAllKeys", "reviewAllEligible"];
const STORE_ENTITY_KEYS = [
  "state", "stateTimes", "dismissWatermarkTs", "dedupeKey", "expiry", "seq", "groupKey", "rawAuthoritative",
];

function describe(value) {
  let text;
  try { text = JSON.stringify(value); } catch { text = String(value); }
  if (text === undefined) text = String(value);
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}
function fail(path, message) { throw new Error(`pr-reviews contract: ${path}: ${message}`); }
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function expectObject(path, value, required, optional = [], options = {}) {
  if (!isObject(value)) fail(path, `expected an object, got ${describe(value)}`);
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`${path}.${key}`, "missing");
  if (options.allowExtraKeys) return;
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) fail(`${path}.${key}`, "unexpected key");
  }
}
function nullOk(path, value, options, check) {
  if (value === null) { if (!options.nullable) fail(path, "must not be null"); return; }
  check();
}
function expectBool(path, value) { if (typeof value !== "boolean") fail(path, `expected a boolean, got ${describe(value)}`); }
function expectString(path, value, options = {}) {
  nullOk(path, value, options, () => {
    if (typeof value !== "string") fail(path, `expected a string, got ${describe(value)}`);
    const { min = 0, max = 100_000, pattern } = options;
    if (value.length < min || value.length > max) fail(path, `length ${value.length} outside ${min}..${max}`);
    if (pattern && !pattern.test(value)) fail(path, `${describe(value)} does not match ${pattern}`);
  });
}
function expectInt(path, value, options = {}) {
  nullOk(path, value, options, () => {
    const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = options;
    if (!Number.isSafeInteger(value) || value < min || value > max) fail(path, `expected an integer in ${min}..${max}, got ${describe(value)}`);
  });
}
function expectIso(path, value, options = {}) {
  nullOk(path, value, options, () => {
    if (typeof value !== "string" || !ISO_PATTERN.test(value) || !Number.isFinite(Date.parse(value))) {
      fail(path, `expected an ISO timestamp, got ${describe(value)}`);
    }
  });
}
function expectEnum(path, value, values, options = {}) {
  nullOk(path, value, options, () => {
    if (!values.includes(value)) fail(path, `expected one of ${describe(values)}, got ${describe(value)}`);
  });
}
function expectArray(path, value, options = {}) {
  if (!Array.isArray(value)) fail(path, `expected an array, got ${describe(value)}`);
  const { min = 0, max = 10_000 } = options;
  if (value.length < min || value.length > max) fail(path, `array length ${value.length} outside ${min}..${max}`);
  return value;
}
function expectPhrase(path, value, max = 500) {
  expectString(path, value, { min: 1, max });
  if (CONTROL_CHARS.test(value)) fail(path, "contains a control character (C0/DEL)");
}
function expectThat(path, condition, message) { if (!condition) fail(path, message); }

function checkReview(path, value, options) {
  expectObject(path, value, ["id", "state", "submittedAt", "commitId"], [], options);
  expectInt(`${path}.id`, value.id, { min: 1 });
  expectEnum(`${path}.state`, value.state, REVIEW_STATES);
  expectIso(`${path}.submittedAt`, value.submittedAt);
  expectString(`${path}.commitId`, value.commitId, { pattern: SHA_PATTERN, nullable: true });
}

/** Validate one RunView (snapshot card.run, {run} route bodies, RUN_EXAMPLES). */
export function assertRunShape(value, options = {}, path = "$") {
  expectObject(path, value, RUN_KEYS, [], options);
  const r = value;
  expectString(`${path}.id`, r.id, { pattern: RUN_ID_PATTERN });
  expectString(`${path}.prKey`, r.prKey, { pattern: PR_KEY_PATTERN });
  expectString(`${path}.terminalId`, r.terminalId, { pattern: UUID_PATTERN, nullable: true });
  expectBool(`${path}.live`, r.live);
  expectEnum(`${path}.state`, r.state, RUN_STATES);
  for (const key of ["startedAt", "turnStartedAt", "turnEndedAt"]) expectIso(`${path}.${key}`, r[key], { nullable: true });
  expectString(`${path}.reviewedSha`, r.reviewedSha, { pattern: SHA_PATTERN, nullable: true });
  expectBool(`${path}.headMoved`, r.headMoved);
  expectThat(`${path}.findings`, r.findings === null, "must be null in v1");
  expectString(`${path}.headerText`, r.headerText, { min: 1, max: 300 });
  expectBool(`${path}.canSend`, r.canSend);
  expectEnum(`${path}.sendBlockedReason`, r.sendBlockedReason, SEND_BLOCKED_REASONS, { nullable: true });
  expectEnum(`${path}.approveBlockedReason`, r.approveBlockedReason, APPROVE_BLOCKED_REASONS, { nullable: true });
  if (r.verdict !== null) {
    const v = r.verdict, vp = `${path}.verdict`;
    expectObject(vp, v, ["kind", "label", "expected", "sentAt", "headSha", "readback"], [], options);
    expectEnum(`${vp}.kind`, v.kind, Object.keys(VERDICT_EXPECTED));
    expectThat(`${vp}.label`, v.label === SEND_LABELS[v.kind], `expected ${describe(SEND_LABELS[v.kind])}`);
    expectThat(`${vp}.expected`, v.expected === VERDICT_EXPECTED[v.kind], `expected ${describe(VERDICT_EXPECTED[v.kind])}`);
    expectIso(`${vp}.sentAt`, v.sentAt);
    expectString(`${vp}.headSha`, v.headSha, { pattern: SHA_PATTERN, nullable: true });
    expectObject(`${vp}.readback`, v.readback, ["status", "review"], [], options);
    expectEnum(`${vp}.readback.status`, v.readback.status, READBACK_STATUSES);
    if (v.readback.review !== null) checkReview(`${vp}.readback.review`, v.readback.review, options);
    if (["matched", "disagrees", "acked"].includes(v.readback.status)) {
      expectThat(`${vp}.readback.review`, v.readback.review !== null, `required when status is ${v.readback.status}`);
    }
  }
  if (r.exited !== null) {
    expectObject(`${path}.exited`, r.exited, ["canResume"], [], options);
    expectBool(`${path}.exited.canResume`, r.exited.canResume);
  }
  expectString(`${path}.sendWarning`, r.sendWarning, { min: 1, max: 300, nullable: true });
  expectArray(`${path}.olderSessions`, r.olderSessions, { max: 20 }).forEach((s, i) => {
    expectObject(`${path}.olderSessions[${i}]`, s, ["terminalId", "live"], [], options);
    expectString(`${path}.olderSessions[${i}].terminalId`, s.terminalId, { pattern: UUID_PATTERN });
    expectBool(`${path}.olderSessions[${i}].live`, s.live);
  });
  expectBool(`${path}.rereviewing`, r.rereviewing);
  expectBool(`${path}.sendPending`, r.sendPending);
  expectString(`${path}.askingHint`, r.askingHint, { min: 1, max: 300, nullable: true });
  expectArray(`${path}.history`, r.history, { max: 20 }).forEach((h, i) => {
    const hp = `${path}.history[${i}]`;
    expectObject(hp, h, ["kind", "label", "sentAt", "headSha", "result"], [], options);
    expectEnum(`${hp}.kind`, h.kind, SEND_KINDS);
    expectThat(`${hp}.label`, h.label === SEND_LABELS[h.kind], `expected ${describe(SEND_LABELS[h.kind])}`);
    expectIso(`${hp}.sentAt`, h.sentAt);
    expectString(`${hp}.headSha`, h.headSha, { pattern: SHA_PATTERN, nullable: true });
    expectEnum(`${hp}.result`, h.result, READBACK_STATUSES, { nullable: true });
    if (h.kind === "reReview") expectThat(`${hp}.result`, h.result === null, "a reReview has no readback");
  });

  // Gating consistency (A2/A4/A5). The FE disables the Verdict menu from these.
  expectThat(`${path}.canSend`, r.canSend === (r.sendBlockedReason === null), "canSend must equal sendBlockedReason === null");
  if (r.sendPending) expectThat(`${path}.sendPending`, !r.canSend, "a pending send blocks further sends");
  if (!r.live) {
    expectThat(`${path}.sendBlockedReason`, ["no-session", "exited"].includes(r.sendBlockedReason), "a run without a live session must be blocked with no-session/exited");
  }
  if (r.terminalId === null) expectThat(`${path}.live`, !r.live, "no terminal cannot be live");
  if (["launching", "reviewing", "asking", "posting", "codex-exited", "gone", "didnt-start", "closed"].includes(r.state)) {
    expectThat(`${path}.canSend`, !r.canSend, `state ${r.state} never allows a send`);
  }
  if (r.state === "asking") expectThat(`${path}.sendBlockedReason`, r.sendBlockedReason === "asking", "ASKING blocks with 'asking'");
  expectThat(`${path}.askingHint`, (r.askingHint !== null) === (r.state === "asking"), "askingHint is set exactly while asking");
  // A settled run (posted, matched, acked) whose shell outlived Codex also
  // carries exited (its resume path; a re-review starts a fresh session).
  const settledExited = ["posted", "matched", "acked"].includes(r.state) && r.live && r.sendBlockedReason === "exited";
  expectThat(`${path}.exited`, r.exited === null || ["codex-exited", "gone"].includes(r.state) || settledExited,
    "exited is set only for codex-exited/gone or a settled run whose Codex exited");
  if (["codex-exited", "gone"].includes(r.state)) expectThat(`${path}.exited`, r.exited !== null, `state ${r.state} requires exited`);
  if (r.state === "gone") expectThat(`${path}.exited.canResume`, r.exited.canResume === false, "a gone session cannot resume");
  if (r.state === "closed") expectThat(`${path}.live`, !r.live, "a closed run has no live session");
  if (r.rereviewing) expectThat(`${path}.rereviewing`, ["launching", "reviewing", "asking"].includes(r.state), "rereviewing only while the re-review turn runs");
  if (r.headMoved) expectThat(`${path}.approveBlockedReason`, r.approveBlockedReason !== null, "a moved head blocks approve");
  const readbackState = { posting: "posting", "posting-late": "posting-late", matched: "matched", acked: "acked", disagrees: "disagrees" }[r.state];
  if (readbackState) {
    expectThat(`${path}.verdict.readback.status`, r.verdict?.readback?.status === readbackState, `state ${r.state} requires readback ${readbackState}`);
  }
  if (r.state === "posted") expectThat(`${path}.verdict`, r.verdict === null, "posted settles a turn with no app-sent verdict");
  if (r.verdict) {
    expectThat(`${path}.history`, r.history.some((h) => h.kind === r.verdict.kind && h.sentAt === r.verdict.sentAt), "the current verdict must appear in history");
  }
  return true;
}

/** Validate one queue Card. */
export function assertCardShape(value, options = {}, path = "$") {
  expectObject(path, value, CARD_KEYS, [], options);
  const c = value;
  expectString(`${path}.repository`, c.repository, { pattern: REPOSITORY_PATTERN });
  expectInt(`${path}.number`, c.number, { min: 1 });
  expectThat(`${path}.key`, c.key === `${c.repository}#${c.number}`, `expected ${describe(`${c.repository}#${c.number}`)}, got ${describe(c.key)}`);
  expectThat(`${path}.url`, c.url === `https://github.com/${c.repository}/pull/${c.number}`, `unexpected url ${describe(c.url)}`);
  expectString(`${path}.title`, c.title, { max: 1024 });
  expectObject(`${path}.author`, c.author, ["login", "avatarUrl"], [], options);
  expectString(`${path}.author.login`, c.author.login, { min: 1, max: 100 });
  expectString(`${path}.author.avatarUrl`, c.author.avatarUrl, { max: 2048 });
  if (c.author.avatarUrl) expectThat(`${path}.author.avatarUrl`, c.author.avatarUrl.startsWith("https://avatars.githubusercontent.com/"), "avatar must be a GitHub avatar URL or ''");
  expectString(`${path}.requestedBy`, c.requestedBy, { min: 1, max: 100, nullable: true });
  expectIso(`${path}.requestedAt`, c.requestedAt, { nullable: true });
  expectBool(`${path}.isDraft`, c.isDraft);
  expectEnum(`${path}.state`, c.state, ["open", "closed", "merged"]);
  expectIso(`${path}.closedAt`, c.closedAt, { nullable: true });
  expectThat(`${path}.closedAt`, (c.closedAt === null) === (c.state === "open"), "closedAt is set exactly when the PR is merged/closed");
  expectString(`${path}.headSha`, c.headSha, { pattern: SHA_PATTERN, nullable: true });
  for (const key of ["headRef", "baseRef"]) expectString(`${path}.${key}`, c[key], { max: 1024, nullable: true });
  expectString(`${path}.headRepository`, c.headRepository, { pattern: REPOSITORY_PATTERN, nullable: true });
  for (const key of ["additions", "deletions", "changedFiles"]) expectInt(`${path}.${key}`, c[key], { min: 0, nullable: true });
  expectIso(`${path}.updatedAt`, c.updatedAt, { nullable: true });
  expectBool(`${path}.requested`, c.requested);
  expectString(`${path}.linear`, c.linear, { pattern: LINEAR_PATTERN, nullable: true });
  const stackSet = [c.stackId, c.stackIndex, c.stackSize].filter((v) => v !== null).length;
  expectThat(`${path}.stackId`, stackSet === 0 || stackSet === 3, "stackId/stackIndex/stackSize are all set or all null");
  if (c.stackId !== null) {
    expectString(`${path}.stackId`, c.stackId, { pattern: /^stack:[^:]+:.+$/ });
    expectInt(`${path}.stackSize`, c.stackSize, { min: 2, max: 6 });
    expectInt(`${path}.stackIndex`, c.stackIndex, { min: 0, max: c.stackSize - 1 });
  }
  expectEnum(`${path}.section`, c.section, SECTION_ORDER);
  expectObject(`${path}.tag`, c.tag, ["kind", "label", "tone", "detail"], [], options);
  expectEnum(`${path}.tag.kind`, c.tag.kind, TAG_KINDS);
  expectString(`${path}.tag.label`, c.tag.label, { min: 1, max: 60 });
  expectThat(`${path}.tag.label`, c.tag.label.startsWith(TAG_LABELS[c.tag.kind]), `must start with ${describe(TAG_LABELS[c.tag.kind])}`);
  expectThat(`${path}.tag.tone`, c.tag.tone === TAG_TONE_BY_KIND[c.tag.kind], `expected ${describe(TAG_TONE_BY_KIND[c.tag.kind])} for ${c.tag.kind}`);
  expectString(`${path}.tag.detail`, c.tag.detail, { min: 1, max: 300, nullable: true });
  expectThat(`${path}.tag.kind`, SECTION_TAG_KINDS[c.section].includes(c.tag.kind), `${c.tag.kind} cannot appear in ${c.section}`);
  expectString(`${path}.note`, c.note, { min: 1, max: 200, nullable: true });
  // Other reviewers' standing approvals (never the viewer's: that is myReview),
  // newest approver first; stale when every one is on an older commit.
  if (c.approval !== null) {
    expectObject(`${path}.approval`, c.approval, ["by", "stale"], [], options);
    expectArray(`${path}.approval.by`, c.approval.by, { min: 1, max: 20 }).forEach((login, i) => expectString(`${path}.approval.by[${i}]`, login, { min: 1, max: 100 }));
    expectBool(`${path}.approval.stale`, c.approval.stale);
    expectThat(`${path}.approval`, c.state === "open", "only an open PR carries approvals");
  }
  expectEnum(`${path}.primary`, c.primary, PRIMARY_ACTIONS);
  expectArray(`${path}.actions`, c.actions, { max: CARD_ACTIONS.length }).forEach((a, i) => expectEnum(`${path}.actions[${i}]`, a, CARD_ACTIONS));
  expectThat(`${path}.actions`, new Set(c.actions).size === c.actions.length, "actions must be unique");
  expectThat(`${path}.primary`, c.actions.includes(c.primary === "link" ? "openOnGithub" : c.primary), `primary ${c.primary} must be an allowed action`);
  expectInt(`${path}.newCommits`, c.newCommits, { min: 0, nullable: true });
  expectBool(`${path}.forcePushed`, c.forcePushed);
  if (c.forcePushed) expectThat(`${path}.newCommits`, c.newCommits === null, "a force push has no commit count");
  if (c.myReview !== null) checkReview(`${path}.myReview`, c.myReview, options);
  if (c.run !== null) {
    assertRunShape(c.run, options, `${path}.run`);
    expectThat(`${path}.run.prKey`, c.run.prKey === c.key, "run.prKey must equal the card key");
  }
  const runStates = TAG_RUN_STATES[c.tag.kind];
  if (runStates) {
    expectThat(`${path}.run`, c.run !== null && runStates.includes(c.run.state), `tag ${c.tag.kind} needs a run in ${describe(runStates)}`);
    if (c.tag.kind === "ready") expectThat(`${path}.run.headMoved`, !c.run.headMoved, "READY means the head did not move");
    if (c.tag.kind === "updated-since-review") expectThat(`${path}.run.headMoved`, c.run.headMoved, "UPDATED SINCE REVIEW means the head moved");
    if (c.tag.kind === "rereviewing" || c.tag.kind === "reviewing") {
      expectThat(`${path}.run.rereviewing`, c.run.rereviewing === (c.tag.kind === "rereviewing"), "RE-REVIEWING ⇔ run.rereviewing");
    }
  }
  if (c.tag.kind === "draft") expectThat(`${path}.isDraft`, c.isDraft, "DRAFT needs isDraft");
  if (["merged", "closed"].includes(c.tag.kind)) expectThat(`${path}.state`, c.state === c.tag.kind, `tag ${c.tag.kind} needs state ${c.tag.kind}`);
  if (c.actions.includes("skip")) expectThat(`${path}.actions`, ["waitingOnAuthor", "approved"].includes(c.section), "skip is only for waitingOnAuthor/approved cards");
  if (c.actions.includes("ignore")) {
    expectThat(`${path}.actions`, c.section === "needYou" && ["new", "re-requested"].includes(c.tag.kind) && (c.run === null || !c.run.live),
      "ignore is only for NEW/RE-REQUESTED cards without a live session");
  }
  if (c.actions.includes("ack")) expectThat(`${path}.actions`, c.run?.state === "disagrees", "ack needs a disagreeing readback");
  if (c.actions.includes("resume")) expectThat(`${path}.actions`, c.run?.exited?.canResume === true, "resume needs exited.canResume");
  if (c.actions.includes("retry")) expectThat(`${path}.actions`, c.run?.state === "didnt-start", "retry is for DIDN'T START");
  if (c.actions.includes("reReview")) expectThat(`${path}.actions`, c.run?.live === true, "reReview types into the live session");
  if (c.actions.includes("review")) expectThat(`${path}.actions`, c.run === null || !c.run.live, "review starts (or restarts in place) a session that is not live");
  for (const action of ["open", "restart"]) {
    if (c.actions.includes(action)) expectThat(`${path}.actions`, c.run !== null, `${action} needs a run`);
  }
  return true;
}

/** Validate one Stack against its cards (cards may be omitted for a standalone check). */
export function assertStackShape(value, options = {}, path = "$", cardsByKey = null) {
  expectObject(path, value, STACK_KEYS, [], options);
  const s = value;
  expectString(`${path}.repository`, s.repository, { pattern: REPOSITORY_PATTERN });
  expectString(`${path}.id`, s.id, { min: 8, max: 1200 });
  expectThat(`${path}.id`, s.id.startsWith(`stack:${s.repository}:`), "id is stack:<repository>:<root headRef>");
  expectString(`${path}.label`, s.label, { min: 1, max: 200, pattern: / · STACK OF \d+(?: · [A-Z][A-Z0-9]+-\d+)?$/ });
  expectString(`${path}.linear`, s.linear, { pattern: LINEAR_PATTERN, nullable: true });
  expectEnum(`${path}.section`, s.section, SECTION_ORDER);
  expectArray(`${path}.keys`, s.keys, { min: 2, max: 6 }).forEach((k, i) => expectString(`${path}.keys[${i}]`, k, { pattern: PR_KEY_PATTERN }));
  expectThat(`${path}.label`, s.label.includes(`STACK OF ${s.keys.length}`), "label must count the members");
  expectArray(`${path}.reviewAllKeys`, s.reviewAllKeys, { max: 6 }).forEach((k, i) => {
    expectThat(`${path}.reviewAllKeys[${i}]`, s.keys.includes(k), "must be a member");
  });
  expectBool(`${path}.reviewAllEligible`, s.reviewAllEligible);
  expectThat(`${path}.reviewAllEligible`, s.reviewAllEligible === (s.reviewAllKeys.length >= 2), "eligible exactly when ≥2 NEW members");
  if (cardsByKey) {
    s.keys.forEach((key, index) => {
      const member = cardsByKey.get(key);
      expectThat(`${path}.keys[${index}]`, member, `no card ${describe(key)}`);
      expectThat(`${path}.keys[${index}]`, member.stackId === s.id && member.stackIndex === index && member.stackSize === s.keys.length,
        "member card stackId/stackIndex/stackSize must match the chain order");
      expectThat(`${path}.keys[${index}]`, member.repository === s.repository && member.state === "open", "members are open PRs of the stack's repository");
      if (index > 0) {
        expectThat(`${path}.keys[${index}]`, member.baseRef === cardsByKey.get(s.keys[index - 1]).headRef, "chain order: each base is the previous head");
      }
    });
    const earliest = SECTION_ORDER.find((section) => s.keys.some((key) => cardsByKey.get(key).section === section));
    expectThat(`${path}.section`, s.section === earliest, `expected the earliest member section ${describe(earliest)}`);
    s.reviewAllKeys.forEach((key, i) => {
      expectThat(`${path}.reviewAllKeys[${i}]`, cardsByKey.get(key).tag.kind === "new", "reviewAll lists NEW members only");
    });
  }
  return true;
}

function sortedBy(path, list, value, direction) {
  for (let i = 1; i < list.length; i++) {
    const a = value(list[i - 1]), b = value(list[i]);
    if (a === null || b === null) {
      expectThat(`${path}[${i}]`, b === null, "entries without a sort time go last");
      continue;
    }
    expectThat(`${path}[${i}]`, direction === "asc" ? a <= b : a >= b, `out of order (${direction})`);
  }
}

/** Validate a GET /api/pr-reviews snapshot (also refresh/settings/skip bodies). */
export function assertSnapshotShape(value, options = {}) {
  const path = "$";
  expectObject(path, value, SNAPSHOT_KEYS, [], options);
  const s = value;
  for (const key of ["enabled", "connected", "refreshing", "stale", "loading", "dnd"]) expectBool(`${path}.${key}`, s[key]);
  if (s.identity !== null) {
    expectObject(`${path}.identity`, s.identity, ["id", "login"], ["host"], options);
    expectString(`${path}.identity.id`, s.identity.id, { pattern: /^[1-9]\d*$/ });
    expectString(`${path}.identity.login`, s.identity.login, { pattern: LOGIN_PATTERN });
    if (Object.hasOwn(s.identity, "host")) expectThat(`${path}.identity.host`, s.identity.host === "github.com", "host is github.com");
  }
  expectIso(`${path}.updatedAt`, s.updatedAt, { nullable: true });
  if (s.error !== null) {
    expectObject(`${path}.error`, s.error, ["code", "message"], ["resetAt"], options);
    expectEnum(`${path}.error.code`, s.error.code, SNAPSHOT_ERROR_CODES);
    expectString(`${path}.error.message`, s.error.message, { min: 1, max: 500 });
    if (Object.hasOwn(s.error, "resetAt")) {
      expectThat(`${path}.error.resetAt`, s.error.code === "github_rate_limited", "only a rate limit carries GitHub's reset time");
      expectIso(`${path}.error.resetAt`, s.error.resetAt);
    }
  }
  const st = s.settings;
  expectObject(`${path}.settings`, st, ["provider", "model", "effort", "prompt", "repositories"], [], options);
  expectEnum(`${path}.settings.provider`, st.provider, ["codex", "claude", "cursor"]);
  expectString(`${path}.settings.model`, st.model, { max: 128 });
  expectString(`${path}.settings.effort`, st.effort, { max: 32 });
  expectString(`${path}.settings.prompt`, st.prompt, { min: 1, max: 16 * 1024 });
  expectArray(`${path}.settings.repositories`, st.repositories, { max: 100 }).forEach((r, i) => {
    expectObject(`${path}.settings.repositories[${i}]`, r, ["repository", "path"], [], options);
    expectString(`${path}.settings.repositories[${i}].repository`, r.repository, { pattern: REPOSITORY_PATTERN });
    expectString(`${path}.settings.repositories[${i}].path`, r.path, { min: 2, max: 4096, pattern: /^\// });
  });
  const pr = s.preferences;
  expectObject(`${path}.preferences`, pr, ["verdictPhrases", "addOns"], [], options);
  expectObject(`${path}.preferences.verdictPhrases`, pr.verdictPhrases, SEND_KINDS, [], options);
  for (const kind of SEND_KINDS) expectPhrase(`${path}.preferences.verdictPhrases.${kind}`, pr.verdictPhrases[kind]);
  expectArray(`${path}.preferences.addOns`, pr.addOns, { max: 12 }).forEach((a, i) => {
    expectObject(`${path}.preferences.addOns[${i}]`, a, ["id", "label", "text"], [], options);
    expectString(`${path}.preferences.addOns[${i}].id`, a.id, { pattern: ADD_ON_ID_PATTERN });
    expectPhrase(`${path}.preferences.addOns[${i}].label`, a.label, 60);
    expectPhrase(`${path}.preferences.addOns[${i}].text`, a.text);
  });
  expectThat(`${path}.preferences.addOns`, new Set(pr.addOns.map((a) => a.id)).size === pr.addOns.length, "add-on ids must be unique");
  const ag = s.agent;
  expectObject(`${path}.agent`, ag, ["provider", "model", "effort", "access", "approvals", "folderLabel"], [], options);
  expectEnum(`${path}.agent.provider`, ag.provider, ["codex", "claude", "cursor"]);
  expectString(`${path}.agent.model`, ag.model, { min: 1, max: 128, nullable: true });
  expectString(`${path}.agent.effort`, ag.effort, { min: 1, max: 32, nullable: true });
  // Codex's launch permission (phase 0 increment 0.10): bypass is full access
  // with no approvals, the sandbox is workspace-write with on-request ones.
  expectEnum(`${path}.agent.access`, ag.access, ["full", "workspace-write"]);
  expectEnum(`${path}.agent.approvals`, ag.approvals, ["never", "on-request"]);
  expectThat(`${path}.agent`, (ag.access === "full") === (ag.approvals === "never"),
    "full access pairs with approvals never, workspace-write with on-request");
  expectString(`${path}.agent.folderLabel`, ag.folderLabel, { max: 200 });
  expectObject(`${path}.counts`, s.counts, SECTION_ORDER, [], options);
  for (const section of SECTION_ORDER) expectInt(`${path}.counts.${section}`, s.counts[section], { min: 0 });
  if (s.preview !== null) {
    expectObject(`${path}.preview`, s.preview, ["key", "number", "text", "tone"], [], options);
    expectString(`${path}.preview.key`, s.preview.key, { pattern: PR_KEY_PATTERN });
    expectInt(`${path}.preview.number`, s.preview.number, { min: 1 });
    expectString(`${path}.preview.text`, s.preview.text, { min: 1, max: 300 });
    expectEnum(`${path}.preview.tone`, s.preview.tone, ["red", "sapphire", "yellow"]);
  }
  expectThat(`${path}.sectionOrder`, Array.isArray(s.sectionOrder) && s.sectionOrder.join() === SECTION_ORDER.join(), `must be ${describe(SECTION_ORDER)}`);
  expectObject(`${path}.concurrency`, s.concurrency, ["limit", "active"], [], options);
  expectInt(`${path}.concurrency.limit`, s.concurrency.limit, { min: 1 });
  expectInt(`${path}.concurrency.active`, s.concurrency.active, { min: 0 });
  expectString(`${path}.dndEpoch`, s.dndEpoch, { min: 1, max: 200 });
  expectInt(`${path}.dndRevision`, s.dndRevision, { min: 0 });
  if (s.dndSuppressedThrough !== null) {
    expectObject(`${path}.dndSuppressedThrough`, s.dndSuppressedThrough, ["epoch", "revision"], [], options);
    expectString(`${path}.dndSuppressedThrough.epoch`, s.dndSuppressedThrough.epoch, { min: 1, max: 200 });
    expectInt(`${path}.dndSuppressedThrough.revision`, s.dndSuppressedThrough.revision, { min: 0 });
  }

  const cards = expectArray(`${path}.cards`, s.cards);
  const byKey = new Map();
  let sectionIndex = 0;
  cards.forEach((c, i) => {
    assertCardShape(c, options, `${path}.cards[${i}]`);
    expectThat(`${path}.cards[${i}].key`, !byKey.has(c.key), `duplicate card ${describe(c.key)}`);
    byKey.set(c.key, c);
    const index = SECTION_ORDER.indexOf(c.section);
    expectThat(`${path}.cards[${i}].section`, index >= sectionIndex, "cards must be grouped in sectionOrder");
    sectionIndex = index;
  });
  const stackIds = new Set();
  expectArray(`${path}.stacks`, s.stacks).forEach((stack, i) => {
    assertStackShape(stack, options, `${path}.stacks[${i}]`, byKey);
    expectThat(`${path}.stacks[${i}].id`, !stackIds.has(stack.id), "duplicate stack id");
    stackIds.add(stack.id);
  });
  cards.forEach((c, i) => {
    if (c.stackId !== null) expectThat(`${path}.cards[${i}].stackId`, stackIds.has(c.stackId), "stackId must name a listed stack");
  });
  let ignoredAt = Infinity;
  expectArray(`${path}.ignored`, s.ignored, { max: 500 }).forEach((item, i) => {
    const at = `${path}.ignored[${i}]`;
    expectObject(at, item, IGNORED_KEYS, [], options);
    expectString(`${at}.key`, item.key, { pattern: PR_KEY_PATTERN });
    expectString(`${at}.repository`, item.repository, { pattern: REPOSITORY_PATTERN });
    expectInt(`${at}.number`, item.number, { min: 1 });
    expectThat(`${at}.key`, item.key === `${item.repository}#${item.number}`, "key must be repository#number");
    expectString(`${at}.title`, item.title, { max: 1024 });
    expectIso(`${at}.ignoredAt`, item.ignoredAt);
    expectThat(`${at}.key`, !byKey.has(item.key), "an ignored request is never also a card");
    expectThat(`${at}.ignoredAt`, Date.parse(item.ignoredAt) <= ignoredAt, "ignored must be newest ignore first");
    ignoredAt = Date.parse(item.ignoredAt);
  });
  for (const section of SECTION_ORDER) {
    const inSection = cards.filter((c) => c.section === section);
    expectThat(`${path}.counts.${section}`, s.counts[section] === inSection.length, `counts.${section} = ${s.counts[section]} but ${inSection.length} cards`);
  }
  const active = cards.filter((c) => c.run && ["launching", "reviewing"].includes(c.run.state)).length;
  expectThat(`${path}.concurrency.active`, s.concurrency.active >= active, `at least ${active} launching/reviewing runs are listed`);

  if (options.order !== false) {
    const section = (name) => cards.filter((c) => c.section === name);
    const ts = (v) => (v === null ? null : Date.parse(v));
    const needYou = section("needYou");
    sortedBy(`${path}.cards(needYou)`, needYou, (c) => NEED_YOU_ORDER.indexOf(c.tag.kind), "asc");
    sortedBy(`${path}.cards(running)`, section("running"), (c) => ts(c.run?.turnStartedAt ?? null), "asc");
    sortedBy(`${path}.cards(waitingOnAuthor)`, section("waitingOnAuthor"), (c) => ts(c.updatedAt), "desc");
    sortedBy(`${path}.cards(approved)`, section("approved"), (c) => ts(c.updatedAt), "desc");
    sortedBy(`${path}.cards(doneToday)`, section("doneToday"), (c) => ts(c.closedAt), "desc");
    sortedBy(`${path}.cards(closedUpstream)`, section("closedUpstream"), (c) => ts(c.closedAt), "desc");
    const first = section("failed")[0] || needYou[0] || null;
    expectThat(`${path}.preview`, (s.preview === null) === (first === null), first ? `expected a preview of ${first.key}` : "expected no preview");
    if (first) {
      expectThat(`${path}.preview.key`, s.preview.key === first.key, `expected ${describe(first.key)} (first failed, else first needYou)`);
      expectThat(`${path}.preview.number`, s.preview.number === first.number, "preview.number must match its card");
      expectThat(`${path}.preview.tone`, s.preview.tone === (first.section === "failed" ? "red" : first.tag.tone === "yellow" ? "yellow" : "sapphire"),
        "preview tone: red for failed, else the card's sapphire/yellow");
    }
  }
  if (!s.enabled) {
    expectThat(`${path}.cards`, cards.length === 0 && s.stacks.length === 0 && s.preview === null, "a disabled snapshot is empty");
  }
  if (s.stale) expectThat(`${path}.error`, s.error !== null, "stale data carries the poll error");
  if (s.error?.code === "github_auth_required") expectThat(`${path}.connected`, !s.connected, "signed-out gh is not connected");
  if (s.connected) expectThat(`${path}.identity`, s.identity !== null, "connected requires a verified identity");
  return true;
}

/** Validate a 'reviews' notification entity (as broadcast to the FE). */
export function assertNotificationEntityShape(value, options = {}) {
  const path = "$";
  expectObject(path, value, ["id", "source", "type", "priority", "title", "body", "ts", "deepLink", "raw"], STORE_ENTITY_KEYS, options);
  checkNotificationCommon(path, value, options);
  expectThat(`${path}.id`, value.id === `reviews:${value.raw.runId}`, "id is reviews:<runId>");
  expectEnum(`${path}.source`, value.source, ["reviews"]);
  return true;
}

/** Validate a partial handed to store.ingest('reviews', …). */
export function assertNotificationPartialShape(value, options = {}) {
  const path = "$";
  expectObject(path, value, ["localId", "type", "priority", "title", "body", "ts", "deepLink", "raw"], ["groupKey"], options);
  checkNotificationCommon(path, value, options);
  expectThat(`${path}.localId`, value.localId === value.raw.runId, "localId is the runId");
  if (Object.hasOwn(value, "groupKey")) expectThat(`${path}.groupKey`, value.groupKey === `reviews:${value.raw.runId}`, "groupKey is the entity id");
  return true;
}

function checkNotificationCommon(path, value, options) {
  expectEnum(`${path}.type`, value.type, NON_HTTP.notificationTypes);
  expectEnum(`${path}.priority`, value.priority, ["action"]);
  const prefix = value.type === "review-ready" ? "Review ready" : "Codex is asking";
  // A PR outside the first mapping carries its repository name: "· analytics #41".
  expectString(`${path}.title`, value.title, { pattern: /^(?:Review ready|Codex is asking) · (?:[A-Za-z0-9._-]+ )?#[1-9]\d*$/ });
  expectThat(`${path}.title`, value.title.startsWith(prefix), `a ${value.type} title starts with ${describe(prefix)}`);
  expectString(`${path}.body`, value.body, { max: 1100 });
  expectThat(`${path}.ts`, Number.isSafeInteger(value.ts) && value.ts > 0, "ts is epoch milliseconds (turn end / waiting time)");
  expectObject(`${path}.raw`, value.raw, ["runId", "prKey", "number", "terminalId"], [], options);
  expectString(`${path}.raw.runId`, value.raw.runId, { pattern: RUN_ID_PATTERN });
  expectString(`${path}.raw.prKey`, value.raw.prKey, { pattern: PR_KEY_PATTERN });
  expectInt(`${path}.raw.number`, value.raw.number, { min: 1 });
  expectThat(`${path}.raw.number`, value.raw.prKey.endsWith(`#${value.raw.number}`) && value.title.endsWith(`#${value.raw.number}`), "number matches prKey and title");
  expectString(`${path}.raw.terminalId`, value.raw.terminalId, { pattern: UUID_PATTERN, nullable: true });
  expectThat(`${path}.deepLink`, value.deepLink === `${NON_HTTP.deepLinkPrefix}${value.raw.runId}`, "deepLink is #open=reviews:<runId>");
}

/** Validate an error response body for a route ("METHOD /path" as in ERROR_CODES). */
export function assertErrorBody(route, status, value, options = {}) {
  const codes = ERROR_CODES[route];
  if (!codes) fail("$", `unknown route ${describe(route)}`);
  expectObject("$", value, ["error", "code"], [], { allowExtraKeys: true });
  expectString("$.error", value.error, { min: 1, max: 1000 });
  const expected = codes[value.code] ?? COMMON_ERROR_CODES[value.code];
  expectThat("$.code", expected !== undefined, `${describe(value.code)} is not a ${route} error code`);
  expectThat("$.code", expected === status, `${value.code} must be HTTP ${expected}, got ${status}`);
  const extras = ERROR_EXTRAS[value.code] || [];
  // The envelope's ok:false (4.5b: every route's error, as the host's 415
  // plugin-host.js requireJson always did); a body from before it has none.
  expectObject("$", value, ["error", "code", ...extras], ["ok"], options);
  if (Object.hasOwn(value, "ok")) expectThat("$.ok", value.ok === false, "an error body says ok:false");
  if (value.code === "invalid-settings") expectString("$.field", value.field, { min: 1, max: 200 });
  if (value.code === "concurrency-limit") expectInt("$.limit", value.limit, { min: 1 });
  return true;
}

function checkCleanupItem(path, item, required, options) {
  expectObject(path, item, ["path", "runId", ...required], [], options);
  expectString(`${path}.path`, item.path, { min: 2, max: 4096, pattern: /\/checkouts\/[^/]+$/ });
  expectString(`${path}.runId`, item.runId, { min: 1, max: 160 });
  if (required.includes("ref")) expectThat(`${path}.ref`, item.ref === `refs/report-viewer/reviews/${item.runId}`, "ref is refs/report-viewer/reviews/<runId>");
  if (required.includes("bytes")) expectInt(`${path}.bytes`, item.bytes, { min: 0, nullable: true });
  if (required.includes("terminalId")) expectString(`${path}.terminalId`, item.terminalId, { pattern: UUID_PATTERN });
  if (required.includes("detail")) expectString(`${path}.detail`, item.detail, { min: 1, max: 500, nullable: true });
}

/** Validate GET /api/pr-reviews/cleanup-checkouts. */
export function assertCleanupListShape(value, options = {}) {
  expectObject("$", value, ["candidates", "inUse", "skipped", "totalBytes", "staleLaunchFiles"], [], options);
  expectArray("$.candidates", value.candidates).forEach((item, i) => checkCleanupItem(`$.candidates[${i}]`, item, ["ref", "bytes"], options));
  expectArray("$.inUse", value.inUse).forEach((item, i) => checkCleanupItem(`$.inUse[${i}]`, item, ["ref", "terminalId", "bytes"], options));
  expectArray("$.skipped", value.skipped).forEach((item, i) => {
    checkCleanupItem(`$.skipped[${i}]`, item, ["ref", "reason", "bytes"], options);
    expectEnum(`$.skipped[${i}].reason`, item.reason, ["dirty", "not-a-worktree", "unmapped-repo"]);
  });
  expectInt("$.totalBytes", value.totalBytes, { min: 0 });
  const sum = [...value.candidates, ...value.inUse, ...value.skipped].reduce((total, item) => total + (item.bytes ?? 0), 0);
  expectThat("$.totalBytes", value.totalBytes === sum, `expected ${sum} (every listed checkout)`);
  expectInt("$.staleLaunchFiles", value.staleLaunchFiles, { min: 0 });
  return true;
}

/** Validate POST /api/pr-reviews/cleanup-checkouts. */
export function assertCleanupResultShape(value, options = {}) {
  expectObject("$", value, ["removed", "skipped", "freedBytes", "removedLaunchFiles"], [], options);
  expectArray("$.removed", value.removed).forEach((item, i) => checkCleanupItem(`$.removed[${i}]`, item, ["ref", "bytes"], options));
  expectArray("$.skipped", value.skipped).forEach((item, i) => {
    checkCleanupItem(`$.skipped[${i}]`, item, ["ref", "reason", "detail"], options);
    expectEnum(`$.skipped[${i}].reason`, item.reason, ["in-use", "dirty", "not-a-worktree", "git-failed", "unmapped-repo"]);
  });
  expectInt("$.freedBytes", value.freedBytes, { min: 0 });
  expectInt("$.removedLaunchFiles", value.removedLaunchFiles, { min: 0 });
  return true;
}

/** Run every assertion over every example plus the coverage rules step 0 promises. */
export function validateContractExamples() {
  assertSnapshotShape(SNAPSHOT_EXAMPLE);
  for (const [name, variant] of Object.entries(SNAPSHOT_VARIANTS)) {
    try { assertSnapshotShape(variant); } catch (error) { throw new Error(`SNAPSHOT_VARIANTS.${name}: ${error.message}`); }
  }
  for (const [state, value] of Object.entries(RUN_EXAMPLES)) {
    assertRunShape(value, {}, `RUN_EXAMPLES.${state}`);
    expectThat(`RUN_EXAMPLES.${state}.state`, value.state === state, "keyed by derived state");
  }
  expectThat("RUN_EXAMPLES", RUN_STATES.every((state) => RUN_EXAMPLES[state]), "one example per RunView.state");
  for (const [name, value] of Object.entries(RUN_VARIANTS)) assertRunShape(value, {}, `RUN_VARIANTS.${name}`);
  const runs = [...Object.values(RUN_EXAMPLES), ...Object.values(RUN_VARIANTS)];
  for (const reason of [...SEND_BLOCKED_REASONS, null]) {
    expectThat("RUN_EXAMPLES", runs.some((r) => r.sendBlockedReason === reason), `no run is blocked by ${describe(reason)}`);
  }
  const kinds = new Set(SNAPSHOT_EXAMPLE.cards.map((c) => c.tag.kind));
  expectThat("SNAPSHOT_EXAMPLE.cards", TAG_KINDS.every((kind) => kinds.has(kind)), `missing tag kinds ${describe(TAG_KINDS.filter((k) => !kinds.has(k)))}`);
  expectThat("SNAPSHOT_EXAMPLE.cards", SECTION_ORDER.every((section) => SNAPSHOT_EXAMPLE.counts[section] > 0), "every section non-empty");
  expectThat("SNAPSHOT_EXAMPLE.stacks", SNAPSHOT_EXAMPLE.stacks.some((stack) => stack.keys.length === 3), "one 3-PR stack");
  assertNotificationEntityShape(NOTIFICATION_ENTITY_EXAMPLE);
  assertNotificationEntityShape(NOTIFICATION_ASKING_EXAMPLE);
  assertNotificationPartialShape(NOTIFICATION_PARTIAL_EXAMPLE);
  assertCleanupListShape(CLEANUP_EXAMPLES.list);
  assertCleanupListShape(CLEANUP_EXAMPLES.listEmpty);
  assertCleanupResultShape(CLEANUP_EXAMPLES.result);
  assertCleanupResultShape(CLEANUP_EXAMPLES.resultPartial);
  for (const [name, body] of Object.entries(REQUEST_EXAMPLES)) {
    if (Object.hasOwn(body, "clientRequestId")) expectThat(`REQUEST_EXAMPLES.${name}.clientRequestId`, CLIENT_REQUEST_ID_PATTERN.test(body.clientRequestId), "invalid clientRequestId");
  }
  return true;
}

/** A mutable deep copy of any frozen example. */
export function cloneContract(value) { return JSON.parse(JSON.stringify(value)); }

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
// RegExp exports stay unfrozen (lastIndex); everything else is immutable so one
// probe cannot leak a mutation into another. Use cloneContract() to derive cases.
for (const value of [
  SECTION_ORDER, SECTION_LABELS, TAG_KINDS, TAG_LABELS, TAG_TONES, TAG_TONE_BY_KIND, NEED_YOU_ORDER, SECTION_TAG_KINDS,
  RUN_STATES, TAG_RUN_STATES, SEND_KINDS, SEND_LABELS, VERDICT_EXPECTED, SEND_BLOCKED_REASONS, APPROVE_BLOCKED_REASONS,
  READBACK_STATUSES, REVIEW_STATES, PRIMARY_ACTIONS, CARD_ACTIONS, SNAPSHOT_ERROR_CODES, SNAPSHOT_ERROR_BANNERS,
  DEFAULT_PREFERENCES, NON_HTTP, ROUTES, COMMON_ERROR_CODES, ERROR_CODES, ERROR_EXTRAS, SNAPSHOT_EXAMPLE, SNAPSHOT_VARIANTS,
  RUN_EXAMPLES, RUN_EXAMPLE_REVIEWS, RUN_VARIANTS, NOTIFICATION_ENTITY_EXAMPLE, NOTIFICATION_ASKING_EXAMPLE, NOTIFICATION_PARTIAL_EXAMPLE,
  REQUEST_EXAMPLES, CLEANUP_EXAMPLES,
]) deepFreeze(value);
