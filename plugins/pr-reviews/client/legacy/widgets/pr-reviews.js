// widgets/pr-reviews.js — the Reviews top-bar chip and its quick dropdown queue.
// Same shape as the sibling .chip chips: the glyph button opens/leaves
// the Reviews page, the count/preview button opens this dropdown, the bell is
// the Reviews DND toggle. Quiet (nothing active), the counts are hidden and the
// glyph opens the dropdown instead (mockup 02); `o` and the queue's footer link
// still open the page. Sessions themselves live on the Reviews page
// (reviews-page.js); this file only renders the queue and starts/opens them.
//
// Keys: handleGlobalKeydown (keyboard.js) is the only router. While the dropdown
// is open it calls handleReviewsDropdownKeydown first; Escape is handled by
// frame.js's closer (which runs before the router and consumes the event).

import { workspaceSlice } from "/js/core/state.js";
import { copyText, digitKey, escapeHtml, normalizedKey } from "/js/core/util.js";
import { createDndToggle, registerDropdownCloser } from "/js/widgets/frame.js";
import {
  NOTIFICATION_DND_CHANGED_EVENT,
  NOTIFICATION_DND_EPOCH_EVENT,
  notificationSourceDndState,
  setNotificationSourceDnd,
} from "/js/notifications/dnd.js";
import {
  ackRun,
  getReviewsSnapshot,
  onReviewsSnapshot,
  refreshReviews,
  restartRun,
  restoreRun,
  resumeRun,
  ReviewsApiError,
  sendVerdict,
  setReviewIgnored,
  setReviewsPollActive,
  skipCard,
  startReview,
} from "../reviews-api.js";
import { approvalTitle, approvalWho, formatAgo, formatClock, githubTrouble, renderTag, repoLabel, sha7 } from "../reviews-format.js";
import { openReviewsSettings } from "../reviews-settings.js";
import { isReviewsPageOpen, openReviewsPage, toggleReviewsPage } from "../reviews-page.js";

const widgetEl = document.querySelector("#prReviewsWidget");
const pageToggleEl = document.querySelector("#reviewsServiceToggle");
const toggleEl = document.querySelector("#prReviewsToggle");
const countEl = document.querySelector("#prReviewsCount");
const runningEl = document.querySelector("#prReviewsRunning");
const runningCountEl = document.querySelector("#prReviewsRunningCount");
const failedEl = document.querySelector("#prReviewsFailed");
const previewEl = document.querySelector("#prReviewsPreview");
const dndEl = document.querySelector("#prReviewsDnd");
const dropdownEl = document.querySelector("#prReviewsDropdown");

const SECTION_LABELS = {
  failed: "FAILED",
  needYou: "NEED YOU",
  running: "RUNNING",
  waitingOnAuthor: "WAITING ON AUTHOR",
  approved: "APPROVED",
  doneToday: "DONE · LAST 24H",
  closedUpstream: "CLOSED UPSTREAM",
};
const SECTION_TONES = { failed: "is-failed", needYou: "is-you", running: "is-running", approved: "is-approved" };
const COMPACT_SECTIONS = new Set(["doneToday", "closedUpstream"]);
// Your review has settled (the author's move, or approved and waiting to merge).
const SETTLED_SECTIONS = new Set(["waitingOnAuthor", "approved"]);
// Approved PRs need nothing more from you: they show only on the Reviews page,
// never in this queue (not even inside a stack).
const QUEUE_HIDDEN_SECTIONS = new Set(["approved"]);
const DEFAULT_SECTION_ORDER = Object.keys(SECTION_LABELS);
const VERDICT_VERBS = {
  approve: "you approved",
  approveWithFindings: "you approved with findings",
  postFindings: "you posted findings",
};
// The review each verdict posts, so a different, newer review of the viewer's
// is told apart from the verdict's own readback.
const VERDICT_STATES = { approve: "APPROVED", approveWithFindings: "APPROVED", postFindings: "COMMENTED" };
const MY_REVIEW_COPY = {
  APPROVED: "you approved",
  CHANGES_REQUESTED: "GitHub shows changes requested",
  COMMENTED: "you commented",
  DISMISSED: "your review was dismissed",
};

const ICON = {
  rev: '<svg class="reviews-glyph" viewBox="0 0 20 20" aria-hidden="true"><circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="16" r="2"/><path d="M5 6v8m10 0V8a4 4 0 0 0-4-4H9m2-2L9 4l2 2"/></svg>',
  refresh: '<svg class="reviews-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3"/></svg>',
  gear: '<svg class="reviews-icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/></svg>',
  ext: '<svg class="reviews-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3H3.5v9.5H13V9M9.5 3H13v3.5M13 3 7.5 8.5"/></svg>',
  copy: '<svg class="reviews-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/></svg>',
  x: '<svg class="reviews-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  caret: '<svg class="reviews-icon is-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>',
};

const ui = {
  open: false,
  selectedKey: null,
  addOnsKey: null, // the card whose add-on chooser is open
  addOnPicks: new Set(),
  lastPickId: null, // the chip the last pick toggled: a double click's second press on it is dropped
  pending: new Map(), // card key → short pending label
  errors: new Map(), // card key → message
  notice: "", // dropdown-level message (refresh failures, Review all)
  undo: null, // {key, number}: the last ignored request, offered back as [Undo] / `u`
  undoing: null, // the key [Undo] / `u` is restoring (its `u` repeats stay here)
  showIgnored: false, // the "N ignored" list is expanded
  hiding: false, // an ignore/skip is in flight (a held `x` or a double click never takes the next card too)
  refreshing: false,
  copiedKey: null,
  focusBeforeOpen: null,
  // Where focus was before a pointer press on a chip button moved it there
  // (a workspace terminal in edit mode), captured on pointerdown.
  pointerEntryFocus: null,
};
let dnd = false;
let dndPending = false;
let dndRefreshAfterPending = false;
let dndFenceAt = 0;
let copiedTimer = null;
let initialized = false;
// A pointer is down inside the queue; a snapshot that lands meanwhile renders
// after the release (see releasePress).
let pressing = false;
let renderAfterPress = false;

const n = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
const esc = (value) => escapeHtml(value ?? "");
// A GitHub login without the org's managed-user suffix (/api/config
// githubLoginSuffix, SCRIPTORIUM_GITHUB_LOGIN_SUFFIX; none by default).
function stripLoginSuffix(login) {
  const suffix = workspaceSlice.get().config?.githubLoginSuffix || "";
  return suffix && login.endsWith(suffix) && login.length > suffix.length ? login.slice(0, -suffix.length) : login;
}

function snapshotCards(snap = getReviewsSnapshot()) {
  return Array.isArray(snap?.cards) ? snap.cards : [];
}

function cardByKey(key, snap = getReviewsSnapshot()) {
  return snapshotCards(snap).find((card) => card.key === key) || null;
}

// --- chip ----------------------------------------------------------------------

function chipState(snap) {
  const counts = snap?.counts || {};
  const needYou = n(counts.needYou);
  const running = n(counts.running);
  const failed = n(counts.failed);
  const authError = snap?.error?.code === "github_auth_required";
  const stale = !authError && Boolean(snap?.stale || snap?.error);
  const trouble = stale ? githubTrouble(snap?.error).short : "";
  return { needYou, running, failed, authError, stale, trouble, active: needYou + running + failed };
}

function chipSummary({ needYou, running, failed, authError, stale, trouble }) {
  const parts = [];
  if (needYou) parts.push(`${needYou} need${needYou === 1 ? "s" : ""} you`);
  if (running) parts.push(`${running} running`);
  if (failed) parts.push(`${failed} failed`);
  if (authError) parts.push("gh is signed out");
  else if (stale) parts.push(trouble);
  return parts.length ? parts.join(" · ") : "nothing needs you";
}

function renderChip() {
  const snap = getReviewsSnapshot();
  widgetEl.hidden = !snap || snap.enabled === false;
  if (widgetEl.hidden) {
    if (ui.open) closeReviewsDropdown();
    return;
  }
  const state = chipState(snap);
  widgetEl.classList.toggle("has-notifs", state.active > 0);
  widgetEl.classList.toggle("is-disconnected", state.authError || state.stale);
  widgetEl.classList.toggle("is-empty", state.active === 0 && !state.authError && !state.stale);
  widgetEl.classList.toggle("is-loading", Boolean(snap.loading));
  widgetEl.classList.toggle("is-dnd", dnd);
  countEl.hidden = !state.needYou;
  countEl.textContent = String(state.needYou);
  runningEl.hidden = !state.running;
  runningCountEl.textContent = String(state.running);
  failedEl.hidden = !state.failed;
  failedEl.textContent = `!${state.failed}`;
  let preview = snap.preview?.text || "";
  let tone = snap.preview?.tone || "";
  if (state.authError) {
    preview = "gh signed out";
    tone = "red";
  } else if (state.stale && !preview) {
    preview = state.trouble;
    tone = "yellow";
  }
  previewEl.textContent = preview;
  previewEl.hidden = !preview;
  previewEl.dataset.tone = tone;
  const summary = chipSummary(state);
  toggleEl.title = `Review queue · ${summary}${dnd ? " · Do Not Disturb" : ""}`;
  toggleEl.setAttribute("aria-label", `Open the review queue: ${summary}`);
  const dndAction = `${dnd ? "Turn off" : "Turn on"} Do Not Disturb for Reviews`;
  dndEl.setAttribute("aria-pressed", String(dnd));
  dndEl.setAttribute("aria-label", dndAction);
  dndEl.setAttribute("aria-disabled", String(dndPending));
  dndEl.title = dndAction;
  syncGlyphLabel();
}

// Quiet, the counts button is hidden and the glyph is the chip's only target,
// so a click opens the queue (and from there Settings and the page).
function glyphOpensQueue() {
  return !widgetEl.hidden && widgetEl.classList.contains("is-empty") && !isReviewsPageOpen();
}

// service-navigation.js owns the glyph's page label ("Open/Close Reviews (o)");
// the quiet queue label replaces it, and the page label comes back with work.
function syncGlyphLabel() {
  if (glyphOpensQueue()) {
    pageToggleEl.title = "Review queue · nothing needs you · o opens the Reviews page";
    pageToggleEl.setAttribute("aria-label", "Open the review queue: nothing needs you");
    pageToggleEl.setAttribute("aria-haspopup", "dialog");
    pageToggleEl.setAttribute("aria-expanded", String(ui.open));
    return;
  }
  if (!pageToggleEl.hasAttribute("aria-haspopup")) return;
  pageToggleEl.removeAttribute("aria-haspopup");
  pageToggleEl.removeAttribute("aria-expanded");
  const label = `${isReviewsPageOpen() ? "Close" : "Open"} Reviews`;
  pageToggleEl.setAttribute("aria-label", label);
  pageToggleEl.title = `${label} (o)`;
}

// --- dropdown markup ------------------------------------------------------------

function tagHtml(tag, options) {
  return renderTag(tag || {}, options).outerHTML;
}

function iconButton(act, icon, title, extra = "") {
  return `<button type="button" class="reviews-ib" data-act="${act}" title="${esc(title)}" aria-label="${esc(title)}"${extra}>${icon}</button>`;
}

function actionButton(act, label, { primary = false, key = "", danger = false, disabled = false } = {}) {
  const classes = ["reviews-btn", "is-sm"];
  if (primary) classes.push("is-primary");
  if (danger) classes.push("is-danger");
  return `<button type="button" class="${classes.join(" ")}" data-act="${act}"${key ? ` data-key="${esc(key)}"` : ""}${disabled ? " disabled" : ""}>${label}</button>`;
}

function splitButton(card, label) {
  const pending = ui.pending.get(card.key);
  const disabled = pending ? " disabled" : "";
  const key = esc(card.key);
  const open = ui.addOnsKey === card.key;
  return `<span class="reviews-split"><button type="button" class="reviews-btn is-sm is-primary" data-act="primary" data-key="${key}"${disabled}>${esc(pending || label)}</button><button type="button" class="reviews-btn is-sm is-primary" data-act="addons" data-key="${key}" title="${esc(label)} with add-ons (⇧⏎)" aria-label="${esc(label)} with add-ons" aria-expanded="${open}"${disabled}>${ICON.caret}</button></span>`;
}

function primaryControl(card) {
  const pending = ui.pending.get(card.key);
  if (card.primary === "review") return splitButton(card, "Review");
  if (card.primary === "reReview") return splitButton(card, "Re-review");
  if (card.primary === "open" && !SETTLED_SECTIONS.has(card.section)) {
    return actionButton("primary", esc(pending || "Open"), {
      key: card.key,
      primary: card.section === "needYou",
      disabled: Boolean(pending),
    });
  }
  return "";
}

// A merged/closed PR's hibernated session: the compact row's own button.
function restoreControl(card) {
  if (card.primary !== "restore") return "";
  const pending = ui.pending.get(card.key);
  return actionButton("primary", esc(pending || "Restore"), { key: card.key, disabled: Boolean(pending) });
}

function lastVerdict(run) {
  const history = Array.isArray(run?.history) ? run.history : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (VERDICT_VERBS[history[i]?.kind]) return history[i];
  }
  return null;
}

function requestedCopy(card) {
  if (!card.requestedAt) return "";
  const at = Date.parse(card.requestedAt);
  if (!Number.isFinite(at)) return "";
  const recent = Date.now() - at < 20 * 3600_000;
  return `requested ${recent ? formatClock(card.requestedAt) : formatAgo(card.requestedAt)}`;
}

function noteHtml(card) {
  return card.note ? `<span>${esc(card.note)}</span>` : "";
}

// "APPROVED BY ana +2 · older commit": someone else already approved this open
// PR (on a request: it may not need your review).
function approvalHtml(card) {
  const who = approvalWho(card.approval);
  if (!who) return "";
  const stale = card.approval.stale ? "<span>· older commit</span>" : "";
  return `<span class="reviews-note" title="${esc(approvalTitle(card.approval))}"><span class="t-green">${esc(`APPROVED BY ${who}`)}</span>${stale}</span>`;
}

// A PR outside the first mapping names its repository (mockup 03's "#41
// analytics"): dim, right after the number and ahead of the title, so it
// shortens the title rather than line 2's status. First-mapping PRs stay
// bare; the tooltip names any ambiguous one. The 360px queue drops an owner
// every mapped repository shares (none mapped: owner/name in full); the
// tooltip keeps owner/name.
function repoHtml(card, snap = getReviewsSnapshot()) {
  const repo = repoLabel(card, snap);
  const mapped = snap?.settings?.repositories || [];
  if (!repo || repo === mapped[0]?.repository) return "";
  const owner = repo.includes("/") ? repo.slice(0, repo.indexOf("/")) : "";
  const shared = owner && mapped.length > 0 && mapped.every((row) => String(row.repository || "").startsWith(`${owner}/`));
  return `<span class="reviews-repo">${esc(shared ? repo.slice(owner.length + 1) : repo)}</span>`;
}

function titleHtml(card) {
  const repo = repoLabel(card, getReviewsSnapshot());
  return `<span class="reviews-title" title="${esc(repo ? `${repo} · ${card.title}` : card.title)}">${repoHtml(card)}${esc(card.title)}</span>`;
}

// Line 2: what is going on with this PR right now.
function metaHtml(card) {
  const run = card.run;
  const parts = [];
  const login = card.author?.login || "";
  // Someone else's approval leads the line whole, in place of who/when
  // (mockup 03), and never clips.
  const approved = approvalHtml(card);
  if (approved) parts.push(approved);
  if (card.section === "running") {
    if (run?.headerText) parts.push(`<span>${esc(run.headerText)}</span>`);
  } else if (SETTLED_SECTIONS.has(card.section)) {
    if (login && !approved) parts.push(`<span>${esc(login)}</span>`);
    // A run a review posted outside the buttons settled names that review,
    // not an older turn's verdict still in its history; so does a later,
    // different review (approved on GitHub after Post findings, say).
    let verdict = run?.state === "posted" ? null : lastVerdict(run);
    if (verdict && card.myReview && card.myReview.state !== VERDICT_STATES[verdict.kind]
      && Date.parse(card.myReview.submittedAt) > Date.parse(verdict.sentAt)) verdict = null;
    if (verdict) {
      parts.push(`<span>${esc(`${VERDICT_VERBS[verdict.kind]} ${formatClock(verdict.sentAt)} on ${sha7(verdict.headSha)}`)}</span>`);
    } else if (card.myReview && MY_REVIEW_COPY[card.myReview.state]) {
      parts.push(`<span>${esc(MY_REVIEW_COPY[card.myReview.state])}</span>`);
    } else {
      const requested = requestedCopy(card);
      if (requested) parts.push(`<span>${esc(requested)}</span>`);
    }
    if (card.isDraft && !run) parts.push("<span>draft, review early?</span>");
    const note = noteHtml(card);
    if (note) parts.push(note);
  } else {
    if (!run && !approved) {
      if (login) parts.push(`<span>${esc(login)}</span>`);
      const requested = requestedCopy(card);
      if (requested) parts.push(`<span>${esc(requested)}</span>`);
      if (card.requestedBy && card.requestedBy !== login) parts.push(`<span>${esc(`via ${card.requestedBy}`)}</span>`);
    }
    const note = noteHtml(card);
    if (note) parts.push(note);
    if (run?.headerText) parts.push(`<span>${esc(run.headerText)}</span>`);
  }
  if (run?.sendWarning) parts.push(`<span class="t-yellow">${esc(run.sendWarning)}</span>`);
  return parts.join("<span>·</span>");
}

// Line 3: size, base and the PR links.
function statsHtml(card) {
  const bits = [];
  if (Number.isFinite(card.additions)) bits.push(`<span class="reviews-add">+${card.additions}</span>`);
  if (Number.isFinite(card.deletions)) bits.push(`<span class="reviews-del">−${card.deletions}</span>`);
  const words = [];
  if (Number.isFinite(card.changedFiles)) words.push(`${card.changedFiles} file${card.changedFiles === 1 ? "" : "s"}`);
  if (card.baseRef) words.push(`base ${card.baseRef}`);
  if (words.length) bits.push(`<span>${esc(words.join(" · "))}</span>`);
  if (SETTLED_SECTIONS.has(card.section) && card.run?.live) {
    const author = card.author?.login ? stripLoginSuffix(card.author.login) : "the author";
    bits.length = 0;
    bits.push(
      `<button type="button" class="reviews-link" data-act="open" data-key="${esc(card.key)}">session ${esc(String(card.number).slice(-3))}</button>`,
      `<span>kept · comes back here when ${esc(author)} re-requests</span>`,
    );
  }
  const copied = ui.copiedKey === card.key;
  const links = `<span class="reviews-card-links">${iconButton("github", ICON.ext, "Open on GitHub", ` data-key="${esc(card.key)}"`)}${iconButton("copy", ICON.copy, copied ? "Copied" : "Copy link", ` data-key="${esc(card.key)}"${copied ? ' data-copied="true"' : ""}`)}</span>`;
  return `${bits.join("")}${links}`;
}

// "GitHub shows CHANGES_REQUESTED at b09f5e5 · you chose Post findings, no verdict"
function disagreeHtml(text) {
  const match = /^GitHub shows (\S+) at (\S+) · you chose (.+)$/u.exec(text || "");
  if (!match) return esc(text || "");
  return `GitHub shows <b class="t-red">${esc(match[1])}</b> at ${esc(match[2])} · you chose <b>${esc(match[3])}</b>`;
}

function failureActions(card) {
  const key = card.key;
  const pending = ui.pending.get(key);
  const has = (action) => Array.isArray(card.actions) && card.actions.includes(action);
  const out = [];
  const kind = card.tag?.kind;
  if (kind === "github-disagrees") {
    if (has("openOnGithub")) out.push(actionButton("github", `Dismiss it on GitHub ${ICON.ext}`, { key, danger: true }));
    if (has("ack")) out.push(actionButton("ack", esc(pending || "Got it"), { key, disabled: Boolean(pending) }));
  } else {
    for (const action of ["retry", "resume", "restart"]) {
      if (!has(action)) continue;
      const label = { retry: "Retry", resume: "Resume", restart: "Restart" }[action];
      out.push(actionButton(action, esc(pending && card.primary === action ? pending : label), {
        key,
        primary: card.primary === action,
        disabled: Boolean(pending),
      }));
    }
    if (has("open") && kind === "didnt-start") out.push(actionButton("open", "Open session", { key }));
  }
  return out.join("");
}

function addOnsHtml(card) {
  const addOns = Array.isArray(getReviewsSnapshot()?.preferences?.addOns)
    ? getReviewsSnapshot().preferences.addOns
    : [];
  const verb = card.primary === "reReview" ? "Re-review" : "Review";
  const chips = addOns.length
    ? addOns.map((addOn, index) => {
      const on = ui.addOnPicks.has(addOn.id);
      return `<button type="button" class="reviews-addon-chip" data-act="addon" data-id="${esc(addOn.id)}" aria-pressed="${on}" title="${esc(addOn.text || addOn.label)}">${index < 9 ? `<kbd>${index + 1}</kbd>` : ""}${esc(addOn.label)}</button>`;
    }).join("")
    : '<span class="reviews-addons-empty">No add-ons yet — add them in Reviews settings.</span>';
  const count = ui.addOnPicks.size;
  return `<div class="reviews-addons" role="group" aria-label="Launch add-ons">
    <div class="reviews-addons-chips">${chips}</div>
    <div class="reviews-addons-actions">${actionButton("launch", esc(`${verb}${count ? ` with ${count} add-on${count === 1 ? "" : "s"}` : ""}`), { key: card.key, primary: true })}${actionButton("addons-cancel", "Cancel", { key: card.key })}<span class="reviews-addons-hint">${addOns.length ? `1–${Math.min(addOns.length, 9)} toggle · ⏎ ${verb.toLowerCase()} · esc` : "esc"}</span></div>
  </div>`;
}

function cardHtml(card) {
  const key = esc(card.key);
  const selected = ui.selectedKey === card.key ? " is-selected" : "";
  const error = ui.errors.get(card.key);
  const errorLine = error ? `<div class="reviews-card-error" role="status">${esc(error)}</div>` : "";
  const num = `<span class="reviews-num">#${esc(card.number)}</span>`;
  if (COMPACT_SECTIONS.has(card.section)) {
    const check = ["APPROVED", "COMMENTED"].includes(card.myReview?.state) ? '<span class="reviews-check">✓</span>' : "";
    return `<div class="reviews-card is-compact${selected}" data-key="${key}" data-act="primary" role="button" tabindex="-1">
      <div class="reviews-l1">${check}${tagHtml(card.tag)}${num}${titleHtml(card)}${card.note ? `<span class="reviews-card-time">${esc(card.note)}</span>` : ""}${restoreControl(card)}</div>${errorLine}
    </div>`;
  }
  const kind = card.tag?.kind;
  const failure = card.section === "failed";
  const exited = kind === "codex-exited";
  const tone = failure ? " is-bad" : exited ? " is-amber" : "";
  const hide = hideAction(card);
  const hideButton = hide === "ignore"
    ? iconButton("ignore", ICON.x, "Ignore — hide this request until you're requested again (x)", ` data-key="${key}"`)
    : hide === "skip" ? iconButton("skip", ICON.x, "Skip — hide until there's new activity (x)", ` data-key="${key}"`) : "";
  const l1 = `<div class="reviews-l1">${tagHtml(card.tag, { compact: card.section !== "failed" })}${num}${titleHtml(card)}${failure || exited ? "" : primaryControl(card)}${hideButton}</div>`;
  if (failure || exited) {
    const detail = kind === "github-disagrees"
      ? disagreeHtml(card.tag?.detail || card.run?.headerText)
      : esc(card.run?.headerText || card.tag?.detail || "");
    return `<div class="reviews-card${tone}${selected}" data-key="${key}">
      ${l1}<div class="reviews-l2 is-wrap">${detail}</div>${errorLine}<div class="reviews-acts">${failureActions(card)}</div>
    </div>`;
  }
  const meta = metaHtml(card);
  return `<div class="reviews-card${selected}" data-key="${key}">
    ${l1}${meta ? `<div class="reviews-l2">${meta}</div>` : ""}<div class="reviews-l3">${statsHtml(card)}</div>${errorLine}${ui.addOnsKey === card.key ? addOnsHtml(card) : ""}
  </div>`;
}

function stackHtml(stack, keys, cards, snap) {
  const members = keys.map((key) => cards.get(key)).filter(Boolean);
  if (!members.length) return "";
  let button = "";
  if (stack.reviewAllEligible && Array.isArray(stack.reviewAllKeys) && stack.reviewAllKeys.length >= 2) {
    const total = stack.reviewAllKeys.length;
    const limit = n(snap?.concurrency?.limit) || 4;
    const free = Math.max(0, limit - n(snap?.concurrency?.active));
    const pending = stack.reviewAllKeys.some((key) => ui.pending.has(key));
    const title = free <= 0
      ? `${limit} reviews are already running`
      : free < total
        ? `Starts ${free} now (${limit} at once); the rest stay NEW`
        : `Start all ${total} reviews`;
    button = `<button type="button" class="reviews-btn is-sm is-primary" data-act="review-all" data-stack="${esc(stack.id)}" title="${esc(title)}"${free <= 0 || pending ? " disabled" : ""}>Review all ${total}</button>`;
  }
  return `<div class="reviews-stack" data-stack="${esc(stack.id)}">
    <div class="reviews-stack-head"><span>${esc(stack.label)}</span>${button}</div>
    ${members.map(cardHtml).join("")}
  </div>`;
}

// A settled member keeps its own settled section: an approved PR never rides
// its stack under WAITING ON AUTHOR, nor a commented one under APPROVED.
function leavesStack(card, stack) {
  return card.section !== stack.section && SETTLED_SECTIONS.has(card.section) && SETTLED_SECTIONS.has(stack.section);
}

// The cards of one section in display order, with stack members gathered into
// their stack's group (rendered once, in the stack's own section). A stack item
// carries the member keys it renders.
function sectionItems(section, snap) {
  const cards = snapshotCards(snap).filter((card) => !QUEUE_HIDDEN_SECTIONS.has(card.section));
  const byKey = new Map(cards.map((card) => [card.key, card]));
  const stacks = Array.isArray(snap?.stacks) ? snap.stacks : [];
  const stackOf = new Map();
  for (const stack of stacks) for (const key of stack.keys || []) if (byKey.has(key)) stackOf.set(key, stack);
  const memberKeys = (stack) => (stack.keys || []).filter((key) => byKey.has(key) && !leavesStack(byKey.get(key), stack));
  const items = [];
  const placed = new Set();
  for (const card of cards) {
    if (card.section !== section) continue;
    const stack = stackOf.get(card.key);
    if (!stack || leavesStack(card, stack)) {
      items.push({ card });
      continue;
    }
    if (stack.section !== section || placed.has(stack.id)) continue;
    placed.add(stack.id);
    items.push({ stack, keys: memberKeys(stack) });
  }
  // A stack whose own section holds none of its members still renders there.
  for (const stack of stacks) {
    if (stack.section !== section || placed.has(stack.id)) continue;
    const keys = memberKeys(stack);
    if (keys.length) {
      placed.add(stack.id);
      items.push({ stack, keys });
    }
  }
  return { items, byKey };
}

// Every selectable card key in on-screen order.
function selectableKeys(snap = getReviewsSnapshot()) {
  const keys = [];
  for (const section of snap?.sectionOrder || DEFAULT_SECTION_ORDER) {
    if (QUEUE_HIDDEN_SECTIONS.has(section)) continue;
    const { items } = sectionItems(section, snap);
    for (const item of items) {
      if (item.card) keys.push(item.card.key);
      else keys.push(...item.keys);
    }
  }
  return keys;
}

function statusLine(snap) {
  const counts = snap?.counts || {};
  const failed = n(counts.failed);
  const needYou = n(counts.needYou);
  const running = n(counts.running);
  const parts = [];
  if (failed) parts.push(`${failed} failed`);
  if (needYou) parts.push(`${needYou} need${needYou === 1 ? "s" : ""} you`);
  else if (!failed) parts.push("Nothing needs you");
  if (running) parts.push(`${running} running`);
  const quiet = failed + needYou + running === 0;
  if (quiet) {
    const waiting = n(counts.waitingOnAuthor);
    if (waiting) parts.push(`${waiting} waiting on author`);
    const updated = formatAgo(snap?.updatedAt);
    if (updated) parts.push(`Updated ${updated}`);
  } else if (!failed && n(counts.doneToday)) {
    parts.push(`${n(counts.doneToday)} done today`);
  }
  return parts.join(" · ");
}

function bannerHtml(snap) {
  if (snap?.error?.code === "github_auth_required") {
    return '<div class="reviews-banner is-bad" role="status"><span>!</span><span>gh is signed out — run <span class="reviews-mono">gh auth login</span></span></div>';
  }
  if (snap?.stale || snap?.error) {
    const clock = formatClock(snap.updatedAt);
    const trouble = githubTrouble(snap.error);
    const retry = trouble.retry ? actionButton("refresh", ui.refreshing ? "Retrying…" : "Retry", { disabled: ui.refreshing }) : "";
    return `<div class="reviews-banner is-warn" role="status"><span>!</span><span>${esc(trouble.text)}${clock ? ` · showing ${esc(clock)} data` : ""}</span>${retry}</div>`;
  }
  return "";
}

function agentLine(agent) {
  if (!agent) return "";
  const provider = agent.provider ? agent.provider[0].toUpperCase() + agent.provider.slice(1) : "";
  const parts = [provider, agent.effort, agent.access ? `${agent.access} access` : "", agent.folderLabel];
  return parts.filter(Boolean).join(" · ");
}

function headerHtml({ actions = true } = {}) {
  const spinning = ui.refreshing || getReviewsSnapshot()?.refreshing ? " is-spinning" : "";
  return `<div class="reviews-dd-head">${ICON.rev}<span>Reviews</span>${actions
    ? `<span class="reviews-dd-spacer"></span><span class="reviews-dd-refresh${spinning}">${iconButton("refresh", ICON.refresh, "Refresh (Shift+R)")}</span>${iconButton("settings", ICON.gear, "Settings")}`
    : ""}</div>`;
}

function dropdownHtml(snap) {
  if (!snap || (snap.loading && !snapshotCards(snap).length)) {
    return `${headerHtml({ actions: false })}<div class="reviews-skeleton" aria-label="Loading reviews"><span style="width:40%"></span><span style="width:92%"></span><span style="width:70%"></span><span style="width:86%"></span></div>`;
  }
  const sections = [];
  for (const section of snap.sectionOrder || DEFAULT_SECTION_ORDER) {
    if (QUEUE_HIDDEN_SECTIONS.has(section)) continue;
    const { items, byKey } = sectionItems(section, snap);
    if (!items.length) continue;
    const count = Number.isFinite(snap.counts?.[section])
      ? snap.counts[section]
      : snapshotCards(snap).filter((card) => card.section === section).length;
    let tone = SECTION_TONES[section] || "";
    if (section === "needYou") {
      const own = snapshotCards(snap).filter((card) => card.section === section);
      if (own.length && own.every((card) => card.tag?.tone === "yellow")) tone = "is-warn";
    }
    const body = items.map((item) => (item.card ? cardHtml(item.card) : stackHtml(item.stack, item.keys, byKey, snap))).join("");
    sections.push(`<div class="reviews-sec ${tone}" data-section="${section}"><span>${SECTION_LABELS[section] || esc(section)}</span><span class="reviews-sec-n">${esc(count)}</span></div>${body}`);
  }
  const updated = formatAgo(snap.updatedAt);
  const agent = agentLine(snap.agent);
  // The page link is the quiet chip's pointer path to the page (its glyph opens this queue).
  const footer = `<div class="reviews-dd-foot">${agent ? `<span><b>${esc(agent)}</b></span>` : ""}<span>Sessions run on the <button type="button" class="reviews-link" data-act="page">Reviews page</button> · <kbd>o</kbd>${updated ? ` · Updated ${esc(updated)}` : ""}</span></div>`;
  const undo = ui.undo
    ? `<div class="reviews-dd-notice" role="status">Ignored #${esc(ui.undo.number)} · <button type="button" class="reviews-link" data-act="unignore" data-key="${esc(ui.undo.key)}" data-id="undo">Undo</button> <kbd>u</kbd></div>`
    : "";
  const notice = `${undo}${ui.notice ? `<div class="reviews-dd-notice" role="status">${esc(ui.notice)}</div>` : ""}`;
  return `${headerHtml()}${bannerHtml(snap)}<div class="reviews-dd-status">${esc(statusLine(snap))}</div>${notice}<div class="reviews-dd-list">${sections.join("")}</div>${ignoredHtml(snap)}${footer}`;
}

// The way back for every ignored request (the inline [Undo] covers only the
// last one, and only while the queue stays open).
function ignoredHtml(snap) {
  const ignored = Array.isArray(snap?.ignored) ? snap.ignored : [];
  if (!ignored.length) return "";
  const rows = ui.showIgnored
    ? ignored.map((item) => `<div class="reviews-ignored-row"><span class="reviews-num">#${esc(item.number)}</span><span class="reviews-title" title="${esc(`${item.repository} · ${item.title}`)}">${esc(item.title || item.key)}</span>${actionButton("unignore", esc(ui.pending.get(item.key) || "Unignore"), { key: item.key, disabled: ui.pending.has(item.key) })}</div>`).join("")
    : "";
  return `<div class="reviews-ignored"><button type="button" class="reviews-link" data-act="ignored-toggle" aria-expanded="${ui.showIgnored}">${ignored.length} ignored</button>${rows}</div>`;
}

// Re-render without moving focus: a control that held focus before the render
// gets it back afterwards (the focus-routing invariant).
function renderDropdown() {
  if (!ui.open) return;
  const snap = getReviewsSnapshot();
  const keys = selectableKeys(snap);
  if (!keys.includes(ui.selectedKey)) ui.selectedKey = keys[0] || null;
  // The chooser never outlives its card's Review/Re-review (a card that now
  // offers Open, Resume or Restart runs that, not a launch with picks).
  if (ui.addOnsKey && !canChooseAddOns(cardByKey(ui.addOnsKey, snap))) closeAddOns({ render: false });
  const active = document.activeElement;
  let restore = null;
  if (active && active !== dropdownEl && dropdownEl.contains(active)) {
    restore = { act: active.dataset?.act || "", key: active.dataset?.key || "", id: active.dataset?.id || "" };
  }
  const scrollTop = dropdownEl.scrollTop;
  dropdownEl.innerHTML = dropdownHtml(snap);
  dropdownEl.scrollTop = scrollTop;
  if (restore) {
    const match = [...dropdownEl.querySelectorAll("[data-act]")].find((el) =>
      (el.dataset.act || "") === restore.act &&
      (el.dataset.key || "") === restore.key &&
      (el.dataset.id || "") === restore.id);
    (match && !match.disabled ? match : dropdownEl).focus({ preventScroll: true });
  }
}

function render() {
  renderChip();
  renderDropdown();
}

// A poll (every 5s while open) re-renders the whole queue. One landing between
// a press and its release would detach the pressed button, and Chrome fires no
// click for it: an add-on pick or a launch would silently not happen. So a
// snapshot that arrives mid-press renders once the press is over, after the
// click it produces (same task as this pointerup, hence the timeout).
function releasePress() {
  if (!pressing) return;
  pressing = false;
  if (!renderAfterPress) return;
  renderAfterPress = false;
  window.setTimeout(() => {
    // A next press may already be down (a quick second pick).
    if (pressing) renderAfterPress = true;
    else renderDropdown();
  }, 0);
}

function scrollSelectedIntoView() {
  const el = ui.selectedKey
    ? dropdownEl.querySelector(`.reviews-card[data-key="${CSS.escape(ui.selectedKey)}"]`)
    : null;
  el?.scrollIntoView({ block: "nearest" });
}

// --- open / close -----------------------------------------------------------------

function openDropdown({ entryFocus = null } = {}) {
  if (ui.open || widgetEl.hidden) return;
  ui.open = true;
  ui.notice = "";
  ui.undo = null;
  ui.showIgnored = false;
  ui.focusBeforeOpen = entryFocus?.isConnected ? entryFocus : document.activeElement;
  widgetEl.classList.add("open");
  // Lift the top bar above in-page overlays, like the sibling dropdowns.
  document.body.classList.add("chip-popover-open");
  toggleEl.setAttribute("aria-expanded", "true");
  dropdownEl.hidden = false;
  setReviewsPollActive("dropdown", true);
  renderDropdown();
  syncGlyphLabel();
  // Keys go to the queue (the router reads j/k/⏎ while it is open), and Enter on
  // the queue must not land on the toggle button that opened it.
  dropdownEl.focus({ preventScroll: true });
}

// restoreFocus:false when the Reviews page opens next: it takes the entry focus
// (closeIntoPage) instead, so a workspace terminal is not focused and blurred.
function closeReviewsDropdown({ restoreFocus = true } = {}) {
  if (!ui.open) return;
  ui.open = false;
  closeAddOns({ render: false });
  widgetEl.classList.remove("open");
  document.body.classList.remove("chip-popover-open");
  toggleEl.setAttribute("aria-expanded", "false");
  // Focus in the queue, or on the chip button whose click closed it, goes back.
  const hadFocus = widgetEl.contains(document.activeElement);
  dropdownEl.hidden = true;
  setReviewsPollActive("dropdown", false);
  syncGlyphLabel();
  if (hadFocus && restoreFocus) {
    const previous = ui.focusBeforeOpen;
    if (previous && previous !== document.body && previous.isConnected && !dropdownEl.contains(previous)) {
      previous.focus({ preventScroll: true });
    } else {
      document.activeElement?.blur?.();
    }
  }
  ui.focusBeforeOpen = null;
}

export function isReviewsDropdownOpen() {
  return ui.open;
}

function toggleDropdown(options) {
  if (ui.open) closeReviewsDropdown();
  else openDropdown(options);
}

// Close the queue for the Reviews page and hand it the queue's entry focus, so
// leaving the page returns to the workspace terminal the user was typing in.
function closeIntoPage() {
  const entryFocus = ui.focusBeforeOpen;
  closeReviewsDropdown({ restoreFocus: isReviewsPageOpen() });
  return entryFocus;
}

// A pointer press's captured focus, for this click only (a keyboard activation
// has not moved focus, so it uses document.activeElement).
function takePointerEntryFocus(event) {
  const entryFocus = ui.pointerEntryFocus;
  ui.pointerEntryFocus = null;
  return event.detail !== 0 ? entryFocus : null;
}

// --- actions ------------------------------------------------------------------------

function errorMessage(error) {
  if (!(error instanceof ReviewsApiError)) return "Something went wrong. Try again.";
  switch (error.code) {
    case "concurrency-limit": return `${error.limit || 4} reviews are already running — wait for one to finish`;
    case "repository-unmapped": return "Map this repository to a folder in Reviews settings";
    case "not-connected": return "gh is signed out — run gh auth login";
    case "identity-changed": return "Your GitHub account changed — refresh the queue";
    case "not-tracked": return "This PR is no longer in your queue";
    case "shell-not-ready": return "Shell is busy";
    case "not-resumable": return "This session can't be resumed — restart it";
    case "mid-turn": return "Codex is still working";
    case "asking": return "Answer in the session";
    case "posting": return "Codex is still posting";
    case "send-in-progress": return "Already sending — wait a moment";
    case "unsent-text": return "Session has unsent text";
    case "composer-unknown": return "Couldn't recognize Codex's input box — check the session, then send from Reviews";
    case "disabled": return "Reviews is turned off";
    default: return error.message || "Something went wrong. Try again.";
  }
}

async function withPending(card, label, fn) {
  if (!card || ui.pending.has(card.key)) return null;
  ui.pending.set(card.key, label);
  ui.errors.delete(card.key);
  render();
  try {
    return await fn();
  } catch (error) {
    ui.errors.set(card.key, errorMessage(error));
    return null;
  } finally {
    ui.pending.delete(card.key);
    render();
  }
}

// The card's ✕ (and `x`): ignore a request, or skip a settled card.
function hideAction(card) {
  if (card?.actions?.includes("ignore")) return "ignore";
  return SETTLED_SECTIONS.has(card?.section) && card.actions?.includes("skip") ? "skip" : null;
}

async function hideCard(card) {
  const action = hideAction(card);
  if (!action || ui.hiding) return;
  ui.hiding = true;
  try {
    // The selection moves to the neighbour, not back to the top of the queue.
    const keys = selectableKeys();
    const index = keys.indexOf(card.key);
    const neighbour = ui.selectedKey === card.key ? keys[index + 1] ?? keys[index - 1] ?? null : null;
    const done = action === "ignore"
      ? await withPending(card, "Ignoring…", () => setReviewIgnored(card.key, true))
      : await withPending(card, "Skipping…", () => skipCard(card.key));
    if (!done) return;
    if (action === "ignore") ui.undo = { key: card.key, number: card.number };
    if (neighbour && selectableKeys().includes(neighbour)) ui.selectedKey = neighbour;
  } finally {
    ui.hiding = false;
  }
  renderDropdown();
  scrollSelectedIntoView();
}

// [Undo] / `u` (the last ignore) and each "N ignored" row's [Unignore].
async function unignore(key) {
  if (!key || ui.pending.has(key)) return;
  const undo = ui.undo?.key === key ? ui.undo : null;
  if (undo) {
    ui.undo = null;
    ui.undoing = key;
  }
  ui.pending.set(key, "…");
  renderDropdown();
  try {
    await setReviewIgnored(key, false);
    if (selectableKeys().includes(key)) ui.selectedKey = key;
  } catch (error) {
    if (undo && !ui.undo) ui.undo = undo; // still offered: the request failed
    ui.notice = errorMessage(error);
  } finally {
    ui.pending.delete(key);
    if (ui.undoing === key) ui.undoing = null;
  }
  renderDropdown();
  scrollSelectedIntoView();
}

function openOnGithub(card) {
  if (card?.url) window.open(card.url, "_blank", "noopener");
}

function openSession(card) {
  if (!card) return;
  const entryFocus = closeIntoPage();
  if (card.run?.id) openReviewsPage({ runId: card.run.id, focusSession: true, entryFocus });
  else openReviewsPage({ key: card.key, entryFocus });
}

async function launchReview(card, addOnIds = []) {
  const result = await withPending(card, "Starting…", () =>
    startReview({ repository: card.repository, number: card.number }, addOnIds));
  if (result?.run?.id && ui.open) {
    const entryFocus = closeIntoPage();
    openReviewsPage({ runId: result.run.id, focusSession: true, entryFocus });
  }
  return result;
}

// A session whose Codex has exited can't take the re-review: start afresh.
async function launchReReview(card, addOnIds = []) {
  if (!card.run?.id || !card.run.live || card.run.exited) return launchReview(card, addOnIds);
  return withPending(card, "Sending…", () => sendVerdict(card.run.id, "reReview", { addOnIds }));
}

async function runPrimary(card, addOnIds = []) {
  if (!card) return;
  switch (card.primary) {
    case "review": await launchReview(card, addOnIds); return;
    case "reReview": await launchReReview(card, addOnIds); return;
    case "retry":
    case "restart":
      if (card.run?.id) await withPending(card, card.primary === "retry" ? "Retrying…" : "Restarting…", () => restartRun(card.run.id));
      return;
    case "resume":
      if (card.run?.id) await withPending(card, "Resuming…", () => resumeRun(card.run.id));
      return;
    case "restore": {
      if (!card.run?.id) return;
      const run = await withPending(card, "Restoring…", () => restoreRun(card.run.id));
      if (run?.id && ui.open) openReviewsPage({ runId: run.id, focusSession: true, entryFocus: closeIntoPage() });
      return;
    }
    case "link": openOnGithub(card); return;
    case "open":
    default:
      if (card.run?.id || card.primary === "open") openSession(card);
      else openOnGithub(card);
  }
}

// [Review all N]: launch the stack's NEW members base-first, at most the free
// concurrency slots; the rest stay NEW.
async function reviewAll(stackId) {
  const snap = getReviewsSnapshot();
  const stack = (snap?.stacks || []).find((candidate) => candidate.id === stackId);
  if (!stack?.reviewAllEligible) return;
  const limit = n(snap?.concurrency?.limit) || 4;
  const free = Math.max(0, limit - n(snap?.concurrency?.active));
  const keys = (stack.reviewAllKeys || []).slice(0, free);
  let started = 0;
  for (const key of keys) {
    const card = cardByKey(key);
    if (!card) continue;
    const result = await withPending(card, "Starting…", () =>
      startReview({ repository: card.repository, number: card.number }));
    if (!result) break;
    started += 1;
  }
  const left = (stack.reviewAllKeys || []).length - started;
  ui.notice = started
    ? `Started ${started} review${started === 1 ? "" : "s"}${left > 0 ? ` · ${left} stay${left === 1 ? "s" : ""} NEW (${limit} at once)` : ""}`
    : "";
  render();
}

async function refreshNow() {
  if (ui.refreshing) return;
  ui.refreshing = true;
  ui.notice = "";
  render();
  try {
    await refreshReviews({ force: true });
  } catch (error) {
    ui.notice = errorMessage(error);
  } finally {
    ui.refreshing = false;
    render();
  }
}

async function copyLink(card) {
  if (!card?.url) return;
  await copyText(card.url);
  ui.copiedKey = card.key;
  if (copiedTimer) window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    ui.copiedKey = null;
    copiedTimer = null;
    renderDropdown();
  }, 1500);
  renderDropdown();
}

function canChooseAddOns(card) {
  return card && (card.primary === "review" || card.primary === "reReview") && !ui.pending.has(card.key);
}

function openAddOns(card) {
  if (!canChooseAddOns(card)) return;
  ui.selectedKey = card.key;
  ui.addOnsKey = card.key;
  ui.addOnPicks = new Set();
  ui.lastPickId = null;
  renderDropdown();
  scrollSelectedIntoView();
}

function closeAddOns({ render: rerender = true } = {}) {
  if (!ui.addOnsKey) return;
  ui.addOnsKey = null;
  ui.addOnPicks = new Set();
  ui.lastPickId = null;
  if (rerender) renderDropdown();
}

function toggleAddOn(id) {
  if (!id) return;
  if (ui.addOnPicks.has(id)) ui.addOnPicks.delete(id);
  else ui.addOnPicks.add(id);
  ui.lastPickId = id;
  renderDropdown();
}

async function launchWithAddOns() {
  const card = cardByKey(ui.addOnsKey);
  if (!card) return closeAddOns();
  const picks = [...ui.addOnPicks];
  closeAddOns({ render: false });
  await runPrimary(card, picks);
}

function select(key) {
  if (!key || key === ui.selectedKey) return;
  ui.selectedKey = key;
  if (ui.addOnsKey && ui.addOnsKey !== key) closeAddOns({ render: false });
  renderDropdown();
  scrollSelectedIntoView();
}

function moveSelection(delta) {
  const keys = selectableKeys();
  if (!keys.length) return;
  const index = keys.indexOf(ui.selectedKey);
  const next = index < 0 ? 0 : Math.max(0, Math.min(keys.length - 1, index + delta));
  select(keys[next]);
}

function handleDropdownClick(event) {
  const actEl = event.target.closest("[data-act]");
  const cardEl = event.target.closest(".reviews-card");
  // A handled click re-renders the queue synchronously, so the shared document
  // closer (frame.js) would see a detached target and take it for an outside
  // click. Keep it here, as the sibling dropdowns do.
  if (actEl || cardEl) event.stopPropagation();
  if (!actEl || !dropdownEl.contains(actEl)) {
    if (cardEl?.dataset.key) select(cardEl.dataset.key);
    return;
  }
  // A double click's second press lands on whatever the first one's re-render
  // put under the pointer (the next card's ✕, a Review button, another row's
  // [Unignore]); every control here takes a single click. The one exception:
  // a quick press on ANOTHER add-on chip can count as the second click of a
  // double, and a pick moves nothing (a second press on the same chip is
  // still dropped, so a double click never unticks it).
  const nextPick = actEl.dataset.act === "addon" && actEl.dataset.id !== ui.lastPickId;
  if (actEl.disabled || (event.detail > 1 && !nextPick)) return;
  const key = actEl.dataset.key || cardEl?.dataset.key || "";
  const card = key ? cardByKey(key) : null;
  if (card) ui.selectedKey = card.key;
  switch (actEl.dataset.act) {
    case "refresh": void refreshNow(); break;
    case "settings": {
      const entryFocus = ui.focusBeforeOpen;
      closeReviewsDropdown({ restoreFocus: false });
      openReviewsSettings({ entryFocus });
      break;
    }
    case "page": openReviewsPage({ entryFocus: closeIntoPage() }); break;
    case "primary":
      // With this card's chooser open, its [Review] half launches with the picks.
      if (ui.addOnsKey === key) void launchWithAddOns();
      else void runPrimary(card);
      break;
    case "addons":
      if (ui.addOnsKey === key) closeAddOns();
      else openAddOns(card);
      break;
    case "addon": toggleAddOn(actEl.dataset.id); break;
    case "launch": void launchWithAddOns(); break;
    case "addons-cancel": closeAddOns(); break;
    case "skip":
    case "ignore": void hideCard(card); break;
    case "unignore": void unignore(key); break;
    case "ignored-toggle":
      ui.showIgnored = !ui.showIgnored;
      renderDropdown();
      break;
    case "ack": if (card?.run?.id) void withPending(card, "…", () => ackRun(card.run.id)); break;
    case "retry":
    case "restart":
      if (card?.run?.id) void withPending(card, actEl.dataset.act === "retry" ? "Retrying…" : "Restarting…", () => restartRun(card.run.id));
      break;
    case "resume": if (card?.run?.id) void withPending(card, "Resuming…", () => resumeRun(card.run.id)); break;
    case "open": openSession(card); break;
    case "github": openOnGithub(card); break;
    case "copy": void copyLink(card); break;
    case "review-all": void reviewAll(actEl.dataset.stack); break;
    default: break;
  }
}

// --- keyboard (called by handleGlobalKeydown while the dropdown is open) ----------

// true = the queue owns this key (handled, or a native button activation/Tab
// inside it the router must leave alone); false = not ours, the router goes on.
export function handleReviewsDropdownKeydown(event) {
  if (!ui.open) return false;
  // frame.js's closer already ran Escape (add-on chooser first, then the queue).
  if (event.key === "Escape") return true;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const target = event.target instanceof Element ? event.target : null;
  const inside = Boolean(target && dropdownEl.contains(target));
  // Typing somewhere else (a terminal, an input) keeps its keys.
  if (!inside && target?.closest('input, textarea, select, [contenteditable="true"]')) return false;
  if (event.key === "Tab") return inside;
  // The chooser's hint says ⏎ starts the review. A click on its caret, a chip
  // or the card's [Review] leaves focus there, and a native ⏎ would click that
  // button again: close the chooser (dropping the picks) or untick the chip.
  const chooserButton = ui.addOnsKey && inside ? target.closest('[data-act="addon"], [data-act="addons"], [data-act="primary"]') : null;
  if (event.key === "Enter" && chooserButton?.closest(".reviews-card")?.dataset.key === ui.addOnsKey) {
    event.preventDefault();
    if (!event.repeat) void launchWithAddOns();
    return true;
  }
  // A held Enter repeats a button's click: the ✕ it pressed is gone by then.
  if ((event.key === "Enter" || event.key === " ") && inside && target.closest("button, a")) {
    if (event.repeat) event.preventDefault();
    return true;
  }
  const key = normalizedKey(event);
  // `o`, the page key in the footer: the queue's entry focus goes with it, so a
  // queue opened by pointer over an edit-mode terminal still returns there (the
  // shell's edit-mode self-heal would otherwise take the key). Over the page it
  // leaves the page and closes the queue too.
  if (key === "o" && !event.shiftKey) {
    event.preventDefault();
    if (isReviewsPageOpen()) {
      closeReviewsDropdown({ restoreFocus: false });
      toggleReviewsPage();
    } else openReviewsPage({ entryFocus: closeIntoPage() });
    return true;
  }
  if (key === "j" || key === "ArrowDown") {
    event.preventDefault();
    moveSelection(1);
    return true;
  }
  if (key === "k" || key === "ArrowUp") {
    event.preventDefault();
    moveSelection(-1);
    return true;
  }
  if (key === "Enter") {
    event.preventDefault();
    if (event.repeat) return true; // a held Enter must not start the next card's review
    const card = cardByKey(ui.selectedKey);
    if (ui.addOnsKey) void launchWithAddOns();
    else if (event.shiftKey) openAddOns(card);
    else void runPrimary(card);
    return true;
  }
  if (key === "r" && event.shiftKey) {
    event.preventDefault();
    void refreshNow();
    return true;
  }
  // The selected card's ✕ (ignore a request / skip a settled card); never a
  // repeat (a held key would take the next card too), nor in the add-on
  // chooser. Taken even with no ✕: passed on, an edit-mode `x` would move focus
  // into the terminal behind the open queue.
  if (key === "x" && !event.shiftKey) {
    event.preventDefault();
    if (!ui.addOnsKey && !event.repeat) void hideCard(cardByKey(ui.selectedKey));
    return true;
  }
  // `u` is the queue's while [Undo] shows or its undo is in flight, and a held
  // `u`'s repeats with it; otherwise the global `u` goes on.
  if (key === "u" && !event.shiftKey && (ui.undo || ui.undoing || event.repeat)) {
    event.preventDefault();
    if (ui.undo && !event.repeat) void unignore(ui.undo.key);
    return true;
  }
  // Shifted digits too: the chooser opens on ⇧⏎, and a pick typed before
  // Shift is let go must still land (⇧1 reads "!").
  const digit = ui.addOnsKey ? digitKey(event) : 0;
  if (digit) {
    event.preventDefault();
    const addOns = getReviewsSnapshot()?.preferences?.addOns || [];
    if (!event.repeat) toggleAddOn(addOns[digit - 1]?.id);
    return true;
  }
  return false;
}

// --- DND (the Linear widget's fence/listener wiring, source 'reviews') ------------

const toggleDnd = createDndToggle({
  source: "reviews",
  isPending: () => dndPending,
  setPending: (value) => {
    dndPending = value;
  },
  getUi: () => dnd,
  setUi: (value) => {
    dnd = value;
  },
  bumpRevision: () => {
    // Snapshots whose request started before this edge carry a stale bell.
    dndFenceAt = performance.now();
  },
  render: renderChip,
  takeRefreshAfterPending: () => {
    const fresh = dndRefreshAfterPending;
    dndRefreshAfterPending = false;
    return fresh;
  },
  onSettle: (fresh) => {
    if (fresh) void refreshReviews().catch(() => {});
  },
});

function applySnapshotDnd(snap, meta) {
  if (dndPending || typeof snap?.dnd !== "boolean") return;
  if (!(Number(meta?.startedAt) > dndFenceAt)) return;
  setNotificationSourceDnd("reviews", snap.dnd, snap.dndEpoch, snap.dndRevision, snap.dndSuppressedThrough);
  dnd = notificationSourceDndState("reviews").enabled;
}

// --- wiring ---------------------------------------------------------------------

// Native Enter/Space activation stays on these chip buttons: without this the
// shell's normal-mode Enter would also pop the active workspace window out (the
// sibling chips' bell does the same).
function keepActivationLocal(event) {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

export function initPrReviews() {
  if (initialized || !widgetEl) return;
  initialized = true;

  // Capture focus before the press moves it to the button (slack-search.js
  // does the same): the queue and the page give it back when they close.
  pageToggleEl.addEventListener("pointerdown", () => {
    if (!isReviewsPageOpen()) ui.pointerEntryFocus = ui.open ? ui.focusBeforeOpen : document.activeElement;
  });
  toggleEl.addEventListener("pointerdown", () => {
    if (!ui.open) ui.pointerEntryFocus = document.activeElement;
  });
  pageToggleEl.addEventListener("click", (event) => {
    event.stopPropagation();
    const entryFocus = takePointerEntryFocus(event);
    if (glyphOpensQueue()) {
      toggleDropdown({ entryFocus });
      return;
    }
    if (event.detail !== 0) pageToggleEl.blur();
    closeReviewsDropdown({ restoreFocus: false });
    toggleReviewsPage({ entryFocus });
  });
  toggleEl.addEventListener("click", (event) => {
    event.stopPropagation();
    const entryFocus = takePointerEntryFocus(event);
    // Closing returns focus to where it was before the queue opened.
    if (ui.open) {
      closeReviewsDropdown();
      return;
    }
    // Pointer clicks drop focus (no lingering focus ring); keyboard activation
    // keeps it so the queue stays navigable.
    if (event.detail !== 0) toggleEl.blur();
    openDropdown({ entryFocus });
  });
  dndEl.addEventListener("click", (event) => {
    event.stopPropagation();
    void toggleDnd();
  });
  for (const el of [pageToggleEl, toggleEl, dndEl]) el.addEventListener("keydown", keepActivationLocal);
  dropdownEl.addEventListener("click", handleDropdownClick);
  // Only a press that can click: a right or Ctrl-click opens the context menu,
  // whose release the page may never see.
  dropdownEl.addEventListener("pointerdown", (event) => {
    if (event.button === 0 && !event.ctrlKey) pressing = true;
  });
  window.addEventListener("pointerup", releasePress, true);
  window.addEventListener("pointercancel", releasePress, true);
  // A release the page never sees (the window lost focus mid-press) must not
  // leave the queue deaf to snapshots. Not a capture listener: every element's
  // blur (the press itself moves focus) would pass through it.
  window.addEventListener("blur", releasePress);

  window.addEventListener(NOTIFICATION_DND_CHANGED_EVENT, (event) => {
    if (event.detail?.source !== "reviews") return;
    if (event.detail.epoch && event.detail.revision == null) return;
    dnd = event.detail.enabled === true;
    renderChip();
  });
  window.addEventListener(NOTIFICATION_DND_EPOCH_EVENT, () => {
    if (dndPending) {
      dndRefreshAfterPending = true;
      return;
    }
    void refreshReviews().catch(() => {});
  });
  // Another top-level surface (or the Reviews page itself) took over.
  window.addEventListener("top-level-view:open", () => closeReviewsDropdown());
  window.addEventListener("service-navigation:changed", (event) => {
    if (event.detail?.service) closeReviewsDropdown();
    syncGlyphLabel(); // after service-navigation.js relabelled the glyph
  });

  registerDropdownCloser({
    isOpen: () => ui.open,
    contains: (target) => widgetEl.contains(target),
    close: closeReviewsDropdown,
    // One Escape closes one layer: the add-on chooser, then the queue.
    onEscape: () => {
      if (ui.addOnsKey) closeAddOns();
      else closeReviewsDropdown();
    },
  });

  onReviewsSnapshot((snap, meta) => {
    applySnapshotDnd(snap, meta);
    for (const key of [...ui.errors.keys()]) if (!cardByKey(key, snap)) ui.errors.delete(key);
    // The [Undo] goes once that request is no longer ignored (back on its own, or another tab).
    if (ui.undo && Array.isArray(snap?.ignored) && !snap.ignored.some((item) => item.key === ui.undo.key)) ui.undo = null;
    renderChip();
    if (pressing) renderAfterPress = true;
    else renderDropdown();
  });
  render();
}
