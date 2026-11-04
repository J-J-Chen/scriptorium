// reviews-page.js — the Reviews service page (#reviewsView). Like Slack Messages
// and the Linear Inbox it covers the workspace while open; the workspaces and
// every review session keep running behind it. Left: stacked queue panels
// (NEED YOU with failed rows first / RUNNING / WAITING ON AUTHOR / APPROVED /
// DONE · 24H).
// Right: the page's OWN master+stack pool of review session terminals
// (reviews-pool.js) — never workspace windows.
//
// Keys arrive only through keyboard.js handleGlobalKeydown →
// handleReviewsPageKeydown; this module adds no keydown listener. Two modes:
// Normal (the page root holds focus: j/k ⏎ ⇧⏎ i f O o Esc, and 1/2/3/r inside
// the Verdict menu) and Insert (a review xterm holds focus, every key goes to the
// agent, plain Escape returns to Normal and is never sent). In Normal, Escape
// closes one layer: the menu, then a maximized session, then the page.
//
// Nothing here writes to GitHub. A verdict row only sends the chosen phrase into
// the session (POST …/send); "Dismiss it on GitHub ↗" only opens the PR page.
import {
  ackRun,
  closeRun,
  getReviewsSnapshot,
  onReviewsSnapshot,
  refreshReviews,
  restartRun,
  restoreRun,
  resumeRun,
  sendVerdict,
  setReviewsPollActive,
  startReview,
} from "./reviews-api.js";
import { approvalTitle, approvalWho, formatAgo, formatClock, githubTrouble, prShort, renderTag, repoLabel, sha7 } from "./reviews-format.js";
import { createReviewsPool } from "./reviews-pool.js";
import { openReviewsSettings } from "./reviews-settings.js";
import { markNotificationRead, registerNotificationVisibilityProbe } from "/js/notifications/transport.js";
import { isPageActive, showNotification } from "/js/notifications/toasts.js";
import { copyText, digitKey, normalizedKey } from "/js/core/util.js";

const OPEN_RUNS_KEY = "report-viewer-reviews-open-v1";
const MAX_REMEMBERED_RUNS = 4;
const HOVER_HIDE_MS = 150;
const FLASH_MS = 6000;
const FLASH_ACTION_MS = 20000; // a flash with a button stays long enough to check the session first
const TICK_MS = 10_000;
const LAUNCH_GRACE_MS = 20_000; // a just-started run may precede the snapshot that lists it
const PENDING_TARGET_SNAPSHOTS = 4;
const SVG_NS = "http://www.w3.org/2000/svg";

// The queue column: panel → the snapshot sections it lists, in order.
const PANELS = [
  { id: "needYou", label: "NEED YOU", sections: ["failed", "needYou"] },
  { id: "running", label: "RUNNING", sections: ["running"] },
  { id: "waiting", label: "WAITING ON AUTHOR", sections: ["waitingOnAuthor"] },
  { id: "approved", label: "APPROVED", sections: ["approved"] },
  { id: "done", label: "DONE · 24H", sections: ["doneToday", "closedUpstream"], compact: true },
];

const SEND_LABELS = {
  approve: "Approve",
  approveWithFindings: "Approve with findings",
  postFindings: "Post findings",
  reReview: "Re-review latest",
};
const SEND_KEYS = { approve: "1", approveWithFindings: "2", postFindings: "3", reReview: "r" };
const PRIMARY_LABELS = { review: "Review", reReview: "Re-review", retry: "Retry", resume: "Resume", restart: "Restart", restore: "Restore", link: "GitHub" };
// Header chip: these kinds carry their detail ("1 new commit", "shell open",
// "19:50") after the base label; every other kind shows the PR number.
const DETAIL_TRAIL_KINDS = new Set(["updated-since-review", "codex-exited", "merged", "closed"]);
// A row whose ⏎ opens or starts a session (besides one with a live session).
const SESSION_PRIMARIES = new Set(["review", "reReview", "retry", "restart", "resume"]);
const POOL_PROMPT = "Select a review on the left — ⏎ opens its session";
const FOOT_KEYS = [[["j", "k"], "move"], [["⏎"], "open"], [["f"], "verdict"], [["O"], "next"], [["o"], "leave"]];

const BLOCKED_COPY = {
  "mid-turn": "Codex is still working — wait for this turn to finish",
  asking: "Codex is asking — answer in the session",
  posting: "Codex is posting your last verdict",
  exited: "Codex exited — resume or restart the session",
  "no-session": "No live session — restart it first",
  "not-started": "Codex hasn't started yet",
  "send-in-progress": "Sending…",
};
const ERROR_COPY = {
  ...BLOCKED_COPY,
  "send-in-progress": "A send is already in progress",
  "head-moved": "New commits since this review — re-review first",
  "nothing-to-approve": "Nothing to approve — the PR is closed",
  "paste-mode-off": "The session isn't ready for a pasted prompt — check it",
  "screen-unknown": "Couldn't read the session screen — try again",
  "unsent-text": "Session has unsent text",
  "composer-unknown": "Couldn't recognize Codex's input box. Check the session, then Send again, or Send anyway.",
  "invalid-phrase": "That phrase isn't valid — check Reviews settings",
  "not-resumable": "Codex can't be resumed here — restart the session",
  "shell-not-ready": "Shell is busy",
  "repository-unmapped": "No folder is set for this repository — add it in Reviews settings",
  "not-connected": "GitHub isn't connected",
  "identity-changed": "The GitHub account changed — refresh",
  "not-ackable": "Nothing to acknowledge",
  "not-tracked": "That PR isn't in the queue anymore",
  "not-found": "That review is gone",
  "gh-error": "GitHub didn't answer — try again",
  "zsh-missing": "Review sessions need zsh — install it, then restart the server",
  "input-rejected": "The session didn't accept the input",
  disabled: "Reviews are turned off on this server",
};

const page = {
  initialized: false,
  open: false,
  openOnInit: false,
  mode: "normal",
  snapshot: null,
  cards: [],
  byKey: new Map(),
  byRunId: new Map(),
  rows: [],
  selectedKey: null,
  focusedRunId: null,
  previousFocus: null,
  entryFocus: null,
  pendingTarget: null,
  restored: false,
  menu: null,
  hover: null,
  flashTimer: null,
  ticker: null,
  acked: new Map(),
  sending: new Set(),
  launched: new Map(),
};

let viewEl = null;
let bannersEl = null;
let panelsEl = null;
let footEl = null;
let poolEl = null;
let flashEl = null;
let pool = null;
const panelEls = new Map();

// --- small DOM helpers ---------------------------------------------------------

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (name === "className") el.className = value;
    else if (name === "dataset") Object.assign(el.dataset, value);
    else if (name === "text") el.textContent = value;
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

const ICON_PATHS = {
  caret: "M4 6l4 4 4-4",
  ext: "M7 3H3.5v9.5H13V9M9.5 3H13v3.5M13 3 7.5 8.5",
  copy: "M3 10.5V4a1 1 0 0 1 1-1h6.5M7 5.5h4.5a1.5 1.5 0 0 1 1.5 1.5v4.5a1.5 1.5 0 0 1-1.5 1.5H7a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 7 5.5Z",
  refresh: "M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3",
  // The dropdown's gear (a 24-unit box), so both ways into settings look alike.
  gear: {
    viewBox: "0 0 24 24",
    d: "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z",
  },
};

function icon(name) {
  const spec = ICON_PATHS[name];
  const { viewBox = "0 0 16 16", d } = typeof spec === "string" ? { d: spec } : spec;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `reviews-icon is-${name}`);
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

// A header/menu control that never takes focus, so a click cannot move the
// keyboard out of Normal mode or out of the xterm the user is typing in.
function controlButton(className, props, ...children) {
  return h("button", { type: "button", className, tabindex: "-1", ...props }, ...children);
}

function openExternal(url) {
  if (url) window.open(url, "_blank", "noopener");
}

// --- snapshot model -------------------------------------------------------------

function liveRun(card) {
  const run = card?.run;
  return run?.live && run.terminalId ? run : null;
}

// The live session a re-review is pasted into: one Codex still runs in (a
// shell Codex has left gets a fresh session instead).
function reReviewRun(card) {
  const run = liveRun(card);
  return run && !run.exited ? run : null;
}

// Only a snapshot that lists the signed-in account's queue can prove a session
// is gone. Until the server has verified the GitHub identity (every boot, or gh
// signed out / offline) it answers loading with no cards; while Reviews is off
// it lists none either. Reconciling the pool against those would dispose every
// open window, and nothing would bring them back.
function listsQueue(snapshot) {
  return Boolean(snapshot && !snapshot.loading && snapshot.identity && snapshot.enabled !== false);
}

function panelCards(panel) {
  return panel.sections.flatMap((section) => page.cards.filter((card) => card.section === section));
}

// owner/name when a bare "#41" would be ambiguous, else "".
function cardRepo(card) {
  return repoLabel(card, page.snapshot);
}

// A row's meta line is too narrow to repeat the default repository on every
// row: it names only a PR outside the first mapping. The tooltip, hover card
// and window header still name any ambiguous one.
function rowRepo(card) {
  const repo = cardRepo(card);
  return repo && repo !== page.snapshot?.settings?.repositories?.[0]?.repository ? repo : "";
}

// The empty pool invites a pick only when a row can open or start a session;
// while loading, signed out or turned off it stays blank (the queue says why).
function updatePoolEmptyText() {
  const canOpen = listsQueue(page.snapshot) && page.cards.some((card) => liveRun(card) || SESSION_PRIMARIES.has(card.primary));
  pool.setEmptyText(canOpen ? POOL_PROMPT : "");
}

function cardForRun(runId) {
  return page.byRunId.get(runId) || null;
}

function liveTerminals() {
  const live = new Map();
  for (const card of page.cards) {
    const run = liveRun(card);
    if (run) live.set(run.id, run.terminalId);
  }
  // A run started a moment ago can be missing from a snapshot whose request
  // began before the launch: keep its window instead of dropping it.
  const now = Date.now();
  for (const [runId, launch] of page.launched) {
    if (page.byRunId.has(runId) || now - launch.at > LAUNCH_GRACE_MS) page.launched.delete(runId);
    else if (!live.has(runId)) live.set(runId, launch.terminalId);
  }
  return live;
}

function blockedReason(run) {
  if (!run) return "no-session";
  if (page.sending.has(run.id) || run.sendPending) return "send-in-progress";
  return run.canSend ? null : run.sendBlockedReason || "no-session";
}

function errorCopy(error) {
  if (error?.code === "concurrency-limit") {
    return `${error.limit ?? 4} reviews are already running — wait for one to finish`;
  }
  return ERROR_COPY[error?.code] || error?.message || "Something went wrong";
}

// --- persistence (per-viewer convenience only) ---------------------------------

function readOpenRuns() {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(OPEN_RUNS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string").slice(0, MAX_REMEMBERED_RUNS) : [];
  } catch {
    return [];
  }
}

function saveOpenRuns() {
  try {
    window.localStorage.setItem(OPEN_RUNS_KEY, JSON.stringify(pool.runIds().slice(0, MAX_REMEMBERED_RUNS)));
  } catch {
    // Storage unavailable (private window, blocked site data): nothing to keep.
  }
}

// --- flash ----------------------------------------------------------------------

// `action` ({label, onClick}) adds one button; only its click runs onClick.
function showFlash(text, tone = "info", action = null) {
  // An action still in flight when Escape (or o) closed the page must not
  // report its failure only inside the hidden page (the toast keeps its button).
  if (!page.open && tone === "bad" && text) {
    showNotification({ title: "Reviews", body: text, kind: "review", actions: action ? [{ ...action, keepFocus: true }] : [] });
    return;
  }
  if (!flashEl) return;
  window.clearTimeout(page.flashTimer);
  flashEl.replaceChildren(text);
  if (action && text) {
    const button = h("button", { type: "button", className: "reviews-flash-act" }, action.label);
    button.addEventListener("click", () => {
      window.clearTimeout(page.flashTimer);
      flashEl.hidden = true;
      action.onClick();
    });
    flashEl.append(" ", button);
  }
  flashEl.dataset.tone = tone;
  flashEl.hidden = !text;
  page.flashTimer = window.setTimeout(() => {
    flashEl.hidden = true;
  }, action ? FLASH_ACTION_MS : FLASH_MS);
}

async function runCommand(work) {
  try {
    return await work();
  } catch (error) {
    showFlash(errorCopy(error), "bad");
    return null;
  }
}

// --- the queue column -----------------------------------------------------------

function banner(tone, text, action = null) {
  return h("div", { className: `reviews-banner is-${tone}`, role: tone === "bad" ? "alert" : "status" }, h("span", {}, text), action);
}

function renderBanners() {
  const snapshot = page.snapshot;
  const items = [];
  if (snapshot?.enabled === false) {
    items.push(banner("muted", "Reviews are turned off on this server."));
  } else if (snapshot?.error?.code === "github_auth_required") {
    items.push(banner("bad", "gh is signed out — run gh auth login"));
  } else if (snapshot && (snapshot.stale || snapshot.error) && !snapshot.loading) {
    const clock = formatClock(snapshot.updatedAt);
    const trouble = githubTrouble(snapshot.error);
    const retry = trouble.retry ? controlButton("reviews-btn is-sm", { dataset: { sideAct: "retry" } }, "Retry") : null;
    items.push(banner("warn", `! ${trouble.text} · showing ${clock || "older"} data`, retry));
  }
  bannersEl.replaceChildren(...items);
  bannersEl.hidden = items.length === 0;
}

function rowMeta(card) {
  // Someone else's approval (rowApproval) takes the repository's and the
  // author's room; the row's tooltip keeps both and every approver.
  const approved = Boolean(approvalWho(card.approval));
  const parts = [];
  const repo = rowRepo(card);
  if (repo && !approved) parts.push(repo);
  if (card.note) parts.push(card.note);
  else if (card.section === "failed" && card.tag?.detail) parts.push(card.tag.detail);
  if (card.stackSize) parts.push(`stack ${Number(card.stackIndex) + 1}/${card.stackSize}`);
  if (card.author?.login && !approved) parts.push(card.author.login);
  return parts.join(" · ");
}

// "Approved by ana +2": someone else already approved this open PR. It sits
// right after the tag and never clips; the rest of the meta line clips first.
function rowApproval(card) {
  const who = approvalWho(card.approval);
  if (!who) return null;
  return h("span", { className: "reviews-row-approval" }, `Approved by ${who}${card.approval.stale ? " · older commit" : ""}`);
}

function rowActions(card) {
  const primary = card.primary;
  if (!primary || primary === "open") return null;
  const label = PRIMARY_LABELS[primary] || primary;
  const main = controlButton("reviews-btn is-sm is-primary", { dataset: { rowAct: "primary" }, title: label }, label, primary === "link" ? icon("ext") : null);
  if (primary !== "review" && primary !== "reReview") return h("span", { className: "reviews-row-acts" }, main);
  const caret = controlButton("reviews-btn is-sm is-primary is-caret", {
    dataset: { rowAct: "addons" },
    title: `${label} with add-ons (⇧⏎)`,
    "aria-label": `${label} with add-ons`,
  }, icon("caret"));
  return h("span", { className: "reviews-row-acts reviews-split" }, main, caret);
}

function renderRow(card, panel) {
  const current = card.key === page.selectedKey;
  const row = h("div", {
    className: "reviews-row",
    role: "option",
    "aria-selected": String(current),
    dataset: { key: card.key },
    title: [card.title, approvalTitle(card.approval), cardRepo(card)].filter(Boolean).join(" — "),
  });
  row.classList.toggle("is-current", current);
  row.classList.toggle("is-failed", card.section === "failed");
  row.classList.toggle("has-session", Boolean(liveRun(card)));
  const number = h("span", { className: "reviews-row-num" }, `#${card.number}`);
  if (panel.compact) {
    row.classList.add("is-compact");
    const merged = card.state === "merged";
    row.append(h("span", { className: "reviews-row-title" },
      h("span", { className: `reviews-done-mark ${merged ? "is-merged" : "is-closed"}` }, merged ? "✓" : "✕"),
      " ", number, " ", card.title));
    // A hibernated session (its PR is done): the one action a done row offers.
    if (card.primary === "restore") {
      row.classList.add("has-acts");
      row.title = [row.title, card.note].filter(Boolean).join(" — ");
      row.append(rowActions(card));
    }
    return row;
  }
  const tag = renderTag(card.tag, { compact: card.section === "running" });
  const meta = rowMeta(card);
  // DOM append() would print a null child as the text "null".
  row.append(...[
    h("span", { className: "reviews-row-main" },
      h("span", { className: "reviews-row-title" }, number, " ", card.title),
      h("span", { className: "reviews-row-meta" }, tag, rowApproval(card), meta ? h("span", { className: "reviews-row-meta-text" }, meta) : null)),
    rowActions(card),
  ].filter(Boolean));
  return row;
}

function skeletonRow() {
  return h("div", { className: "reviews-row is-skeleton", "aria-hidden": "true" },
    h("span", { className: "reviews-row-main" }, h("span", { className: "reviews-sk" }), h("span", { className: "reviews-sk short" })));
}

// What a row paints, so an unchanged poll leaves the rows (and a click in
// progress on one of them) alone.
function rowsSignature(cards) {
  return JSON.stringify(cards.map((card) => [
    card.key, card.title, card.section, card.state, card.tag, card.note, card.approval, card.stackIndex, card.stackSize,
    card.author?.login, card.primary, card.actions, Boolean(liveRun(card)), cardRepo(card), rowRepo(card),
  ]));
}

function renderPanels() {
  const snapshot = page.snapshot;
  const loading = !snapshot || (snapshot.loading && !page.cards.length);
  const disabled = snapshot?.enabled === false;
  page.rows = [];
  for (const panel of PANELS) {
    const { el, countEl, listEl } = panelEls.get(panel.id);
    if (disabled) {
      el.hidden = true;
      listEl.dataset.signature = "";
      continue;
    }
    if (loading) {
      el.hidden = panel.id !== "needYou";
      countEl.textContent = "";
      listEl.replaceChildren(skeletonRow(), skeletonRow(), skeletonRow());
      listEl.dataset.signature = "";
      continue;
    }
    const cards = panelCards(panel);
    page.rows.push(...cards);
    countEl.textContent = cards.length ? String(cards.length) : "";
    if (!cards.length && panel.id === "needYou") {
      const waiting = page.cards.filter((card) => card.section === "waitingOnAuthor").length;
      const approved = page.cards.filter((card) => card.section === "approved").length;
      el.hidden = false;
      listEl.replaceChildren(h("div", { className: "reviews-empty" },
        "Nothing needs you", waiting ? ` · ${waiting} waiting on author` : "", approved ? ` · ${approved} approved` : ""));
      listEl.dataset.signature = "";
      continue;
    }
    el.hidden = cards.length === 0;
    const signature = rowsSignature(cards);
    if (listEl.dataset.signature === signature) continue;
    listEl.dataset.signature = signature;
    listEl.replaceChildren(...cards.map((card) => renderRow(card, panel)));
  }
  paintSelection();
}

function renderFoot() {
  const snapshot = page.snapshot;
  const updated = snapshot?.updatedAt ? `Updated ${formatAgo(snapshot.updatedAt)}` : snapshot?.loading ? "Loading…" : "";
  const refreshing = Boolean(snapshot?.refreshing);
  const agent = snapshot?.agent;
  const agentText = agent
    ? [
      agent.provider ? agent.provider.charAt(0).toUpperCase() + agent.provider.slice(1) : "",
      agent.effort,
      agent.access ? `${agent.access} access` : "",
      agent.folderLabel,
    ].filter(Boolean).join(" · ")
    : "";
  const refresh = controlButton("reviews-icon-btn", {
    dataset: { sideAct: "refresh" },
    title: "Refresh from GitHub (⇧R)",
    "aria-label": "Refresh from GitHub",
  }, icon("refresh"));
  refresh.classList.toggle("is-spinning", refreshing);
  // Turned off on this server: no agent, no keys and no settings to offer.
  const off = snapshot?.enabled === false;
  const settings = off ? null : controlButton("reviews-icon-btn", {
    dataset: { sideAct: "settings" },
    title: "Reviews settings",
    "aria-label": "Reviews settings",
  }, icon("gear"));
  footEl.replaceChildren(...[
    h("div", { className: "reviews-foot-line" }, h("span", { className: "reviews-updated" }, updated), refresh, settings),
    agentText && !off ? h("div", { className: "reviews-foot-agent" }, agentText) : null,
    // Each key stays beside its label, even if the legend ever wraps.
    off ? null : h("div", { className: "reviews-foot-keys" }, FOOT_KEYS.map(([caps, label]) =>
      h("span", { className: "reviews-foot-key" }, caps.map((cap) => h("kbd", {}, cap)), ` ${label}`))),
  ].filter(Boolean));
}

function renderSide() {
  if (!viewEl || !page.open) return;
  renderBanners();
  renderPanels();
  renderFoot();
}

function rowEl(key) {
  return [...panelsEl.querySelectorAll(".reviews-row[data-key]")].find((row) => row.dataset.key === key) || null;
}

function paintSelection() {
  for (const row of panelsEl.querySelectorAll(".reviews-row[data-key]")) {
    const current = row.dataset.key === page.selectedKey;
    row.classList.toggle("is-current", current);
    row.setAttribute("aria-selected", String(current));
  }
}

function revealRow(key) {
  rowEl(key)?.scrollIntoView({ block: "nearest" });
}

// --- windows (pool) -------------------------------------------------------------

function setMode(mode) {
  page.mode = mode;
  if (viewEl) viewEl.dataset.mode = mode;
}

function focusRoot() {
  if (viewEl && document.activeElement !== viewEl) viewEl.focus({ preventScroll: true });
}

function acknowledgeRunNotification(runId) {
  const run = cardForRun(runId)?.run;
  const mark = `${run?.turnEndedAt || ""}|${run?.state || ""}`;
  if (page.acked.get(runId) === mark) return;
  page.acked.set(runId, mark);
  void markNotificationRead(`reviews:${runId}`);
}

function focusWindow(runId, { insert = false } = {}) {
  if (!pool.has(runId)) return;
  const maximized = pool.maximizedRunId();
  if (maximized && maximized !== runId) pool.maximize(runId);
  page.focusedRunId = runId;
  pool.setFocused(runId);
  const card = cardForRun(runId);
  if (card && page.selectedKey !== card.key) {
    page.selectedKey = card.key;
    paintSelection();
    revealRow(card.key);
  }
  acknowledgeRunNotification(runId);
  if (insert && pool.focusTerminal(runId)) {
    setMode("insert");
    return;
  }
  setMode("normal");
  focusRoot();
}

function openSession(run, { insert = false } = {}) {
  if (!run?.id || !run.terminalId) return;
  pool.show(run.id, run.terminalId, { master: true });
  saveOpenRuns();
  focusWindow(run.id, { insert });
}

function noteLaunched(run) {
  if (run?.id && run.terminalId && run.live !== false) page.launched.set(run.id, { terminalId: run.terminalId, at: Date.now() });
}

function headerChip(card) {
  const tag = card?.tag || {};
  const label = String(tag.label || "");
  const glyphAt = label.search(/[⟳✓]/u);
  const base = (glyphAt >= 0 ? label.slice(0, glyphAt) : label).trim() || "REVIEW";
  let trail = card ? `#${card.number}` : "";
  if (label.includes("✓")) trail = label.slice(label.indexOf("✓")).trim();
  else if (DETAIL_TRAIL_KINDS.has(tag.kind) && tag.detail) trail = tag.detail;
  const tone = tag.tone || "muted";
  return h("span", {
    className: `reviews-prc tone-${tone}`,
    dataset: { runId: card?.run?.id || "", kind: tag.kind || "" },
  }, h("span", { className: "s" }, base), trail);
}

// Nothing to send from the header: the PR is merged or closed, Codex is posting
// the last verdict, GitHub already shows what was chosen (and the head has
// not moved since), or a review posted outside the buttons settled a session
// that has ended. A live session settled that way keeps its Verdict menu (an
// approval may still follow). The Verdict menu stays on `f`.
function headerSettled(card, run) {
  if (card?.state === "merged" || card?.state === "closed" || run.approveBlockedReason === "nothing-to-approve") return true;
  return run.state === "posting" || run.state === "posting-late" || (run.state === "matched" && !run.headMoved) ||
    (run.state === "posted" && !run.live);
}

function headerActions(card, run) {
  if (!run) return [];
  const actions = [];
  switch (run.state) {
    case "posted":
    case "matched":
    case "acked":
      // A posted review or a confirmed verdict settled it, but Codex has
      // exited while the shell lives on: resume (or restart) to follow up.
      if (!run.exited) break;
    // falls through
    case "codex-exited":
    case "gone":
      if (run.exited?.canResume) actions.push(controlButton("reviews-btn is-sm is-primary", { dataset: { act: "resume" } }, "Resume"));
      actions.push(controlButton(`reviews-btn is-sm${run.exited?.canResume ? "" : " is-primary"}`, { dataset: { act: "restart" } }, "Restart"));
      return actions;
    case "didnt-start":
      return [
        controlButton("reviews-btn is-sm is-primary", { dataset: { act: "retry" } }, "Retry"),
        controlButton("reviews-btn is-sm", { dataset: { act: "insert" } }, "Open session"),
      ];
    case "disagrees":
      // In a narrow window the label folds to its ↗ (the plugin's styles.css) so the chip
      // and PR number stay readable.
      return [
        controlButton("reviews-btn is-sm", {
          dataset: { act: "github" },
          title: "Dismiss it on GitHub — opens the PR page, nothing is sent to GitHub",
          "aria-label": "Dismiss it on GitHub",
        }, h("span", { className: "reviews-btn-label" }, "Dismiss it on GitHub"), icon("ext")),
        controlButton("reviews-btn is-sm is-primary", { dataset: { act: "ack" } }, "Got it"),
      ];
    case "asking":
      return [controlButton("reviews-btn is-sm is-primary", { dataset: { act: "insert" } }, run.askingHint || "Answer in the session")];
    default:
      break;
  }
  if (headerSettled(card, run)) return [];
  const menuOpen = page.menu?.kind === "verdict" && page.menu.runId === run.id;
  const reason = blockedReason(run);
  if (run.headMoved && !reason) {
    const caret = controlButton(`reviews-vbtn caret${menuOpen ? " is-open" : ""}`, {
      dataset: { act: "verdict" },
      "aria-label": "Verdict",
      "aria-haspopup": "menu",
      "aria-expanded": String(menuOpen),
      title: "Verdict (f)",
    }, icon("caret"));
    return [h("span", { className: "reviews-split" },
      controlButton("reviews-vbtn", { dataset: { act: "rereview" }, title: "Re-review the latest changes in this session" }, "Re-review"), caret)];
  }
  const verdict = controlButton(`reviews-vbtn${menuOpen ? " is-open" : ""}${reason ? " is-blocked" : ""}`, {
    dataset: { act: "verdict" },
    "aria-haspopup": "menu",
    "aria-expanded": String(menuOpen),
    "aria-disabled": reason ? "true" : null,
    title: reason ? BLOCKED_COPY[reason] || reason : "Verdict (f)",
  }, page.sending.has(run.id) ? "Sending…" : "Verdict", icon("caret"));
  return [verdict];
}

function renderWindowHeader(headEl, runId, { maximized }) {
  const card = cardForRun(runId);
  const run = card?.run || null;
  const menuOpen = page.menu?.kind === "verdict" && page.menu.runId === runId;
  const repo = card ? cardRepo(card) : "";
  const signature = JSON.stringify([
    card?.number, card?.title, card?.author?.login, card?.tag, card?.state, card?.headSha, repo, run?.reviewedSha, run?.state, run?.headerText,
    run?.sendWarning, run?.canSend, run?.sendPending, run?.sendBlockedReason, run?.approveBlockedReason, run?.headMoved, run?.exited,
    run?.askingHint, page.sending.has(runId), menuOpen, maximized,
  ]);
  if (headEl.dataset.signature === signature) return;
  headEl.dataset.signature = signature;
  // 'headerText · title · author · sha7' — the reviewed sha unless the
  // header text already names it ("reviewing cd00002").
  const sha = sha7(run?.reviewedSha || card?.headSha);
  const metaParts = [run?.headerText, card?.title, card?.author?.login, sha && !String(run?.headerText || "").includes(sha) ? sha : ""]
    .filter(Boolean);
  const metaText = metaParts.join(" · ");
  const meta = h("span", { className: "reviews-hmeta", title: [run?.sendWarning, metaText, repo].filter(Boolean).join(" · ") },
    run?.sendWarning ? h("span", { className: "reviews-hmeta-warn" }, run.sendWarning) : null,
    run?.sendWarning && metaText ? " · " : null,
    metaText || (card ? "" : "This review is no longer in the queue"));
  const maximize = controlButton(`reviews-wc${maximized ? " is-active" : ""}`, {
    dataset: { act: "maximize" },
    title: maximized ? "Restore" : "Maximize",
    "aria-label": maximized ? "Restore" : "Maximize",
  }, "⤢");
  const detach = controlButton("reviews-wc", {
    dataset: { act: "detach" },
    title: "Close this window — the session keeps running",
    "aria-label": "Close window",
  }, "×");
  headEl.replaceChildren(
    h("span", { className: "reviews-wl" }, h("span", { className: "reviews-wt" }, card ? prShort(card.number) : "—"), card ? headerChip(card) : null),
    meta,
    h("span", { className: "reviews-wcs" }, ...headerActions(card, run), maximize, detach),
  );
}

function detachWindow(runId) {
  if (page.menu?.runId === runId) closeMenu();
  if (page.hover?.runId === runId) hideHover();
  pool.remove(runId);
  saveOpenRuns();
  if (page.focusedRunId === runId) {
    page.focusedRunId = null;
    const next = pool.masterRunId();
    if (next) focusWindow(next);
    else {
      setMode("normal");
      focusRoot();
    }
  }
}

async function restartSession(run) {
  const next = await runCommand(() => restartRun(run.id));
  if (next?.id && next.terminalId && page.open) {
    noteLaunched(next);
    openSession(next);
  }
}

async function resumeSession(run) {
  const next = await runCommand(() => resumeRun(run.id));
  if (next?.id && page.open) openSession(next.terminalId ? next : run);
}

// A hibernated session (its PR merged or closed): wake it and show it.
async function restoreSession(run) {
  const next = await runCommand(() => restoreRun(run.id));
  if (next?.id && next.terminalId && page.open) {
    noteLaunched(next);
    openSession(next);
  }
}

async function closeSession(run) {
  await runCommand(() => closeRun(run.id));
}

// `force`: Approve anyway (head moved); `composer`: Send anyway, offered only
// after a composer-unknown refusal and sent only by that button's click.
async function sendPhrase(run, kind, { force = false, composer = false, addOnIds = [] } = {}) {
  if (!run?.id || page.sending.has(run.id)) return;
  const card = cardForRun(run.id);
  page.sending.add(run.id);
  closeMenu();
  pool.renderHeaders();
  try {
    await sendVerdict(run.id, kind, { force, composer, addOnIds });
    showFlash(`Sent “${force ? "Approve anyway" : SEND_LABELS[kind]}” to ${card ? prShort(card.number) : "the session"}`);
  } catch (error) {
    const anyway = error?.code === "composer-unknown" && !composer
      ? { label: "Send anyway", onClick: () => void sendPhrase(run, kind, { force, composer: true, addOnIds }) }
      : null;
    showFlash(page.open ? errorCopy(error) : `Verdict not sent to ${card ? prShort(card.number) : "the session"}: ${errorCopy(error)}`, "bad", anyway);
  } finally {
    page.sending.delete(run.id);
    pool.renderHeaders();
  }
}

async function startCardReview(card, addOnIds = []) {
  const result = await runCommand(() => startReview({ repository: card.repository, number: card.number }, addOnIds));
  const run = result?.run;
  if (!run?.id || !page.open) return;
  noteLaunched(run);
  if (run.terminalId) openSession(run);
}

function onHeaderAction(runId, act) {
  const card = cardForRun(runId);
  const run = card?.run || null;
  switch (act) {
    case "maximize":
      if (pool.maximizedRunId() === runId) pool.restore();
      else pool.maximize(runId);
      focusWindow(runId);
      return;
    case "detach":
      detachWindow(runId);
      return;
    case "verdict":
      if (page.menu?.kind === "verdict" && page.menu.runId === runId) closeMenu();
      else openVerdictMenu(runId);
      return;
    case "insert":
      focusWindow(runId, { insert: true });
      return;
    default:
      break;
  }
  if (!run) return;
  if (act === "rereview") {
    focusWindow(runId);
    void sendPhrase(run, "reReview");
  } else if (act === "resume") void resumeSession(run);
  else if (act === "restart" || act === "retry") void restartSession(run);
  else if (act === "ack") void runCommand(() => ackRun(run.id));
  else if (act === "github") openExternal(card.url);
}

// --- menus (Verdict, launch add-ons) ---------------------------------------------

// Place an absolutely positioned layer inside #reviewsView under `anchor`.
// Rects are measured in zoomed viewport px; the layer's style is in layout px,
// so divide by the view's own effective scale (rect width / layout width).
function placeLayer(layer, anchor, { align = "right" } = {}) {
  const viewRect = viewEl.getBoundingClientRect();
  const scale = viewEl.offsetWidth ? viewRect.width / viewEl.offsetWidth : 1;
  const rect = anchor.getBoundingClientRect();
  const width = layer.offsetWidth;
  const height = layer.offsetHeight;
  const maxLeft = Math.max(8, viewEl.offsetWidth - width - 8);
  const anchorLeft = (rect.left - viewRect.left) / scale;
  const anchorRight = (rect.right - viewRect.left) / scale;
  let left = align === "right" ? anchorRight - width : anchorLeft;
  left = Math.min(Math.max(8, left), maxLeft);
  let top = (rect.bottom - viewRect.top) / scale + 4;
  if (top + height > viewEl.offsetHeight - 8) top = Math.max(8, (rect.top - viewRect.top) / scale - height - 4);
  layer.style.left = `${Math.round(left)}px`;
  layer.style.top = `${Math.round(top)}px`;
}

function expectLine(kind) {
  if (kind === "approve") return ["GitHub should show ", h("b", { className: "t-green" }, "APPROVED")];
  if (kind === "approveWithFindings") return ["GitHub should show ", h("b", { className: "t-green" }, "APPROVED"), " · body = findings"];
  if (kind === "postFindings") return ["GitHub should show ", h("b", { className: "t-blue" }, "COMMENTED")];
  return null;
}

function verdictModel(card, run) {
  const phrases = page.snapshot?.preferences?.verdictPhrases || {};
  const reason = blockedReason(run);
  const headMoved = !reason && (run.approveBlockedReason === "head-moved" || run.headMoved);
  const nothing = run.approveBlockedReason === "nothing-to-approve";
  const send = (kind, extra = {}) => ({ type: "send", kind, label: SEND_LABELS[kind], key: SEND_KEYS[kind], phrase: phrases[kind] || "", expect: expectLine(kind), off: Boolean(reason), ...extra });
  const items = [];
  let bannerEl = null;
  if (reason) {
    bannerEl = h("div", { className: "reviews-banner is-warn" }, BLOCKED_COPY[reason] || reason);
  } else if (headMoved) {
    const n = Number(card.newCommits) || 0;
    const what = card.forcePushed ? "Force-pushed" : n ? `${n} new commit${n === 1 ? "" : "s"}` : "New commits";
    bannerEl = h("div", { className: "reviews-banner is-warn" }, `${what} since this review (${sha7(card.headSha)})`);
  }
  if (headMoved) {
    items.push(send("reReview", { label: "Re-review first" }));
    items.push(send("approve", { off: true, offNote: "head moved — re-review first" }));
    items.push(send("approveWithFindings", { off: true, offNote: "head moved — re-review first" }));
    items.push(send("postFindings"));
    items.push({ type: "send", kind: "approve", label: "Approve anyway", force: true, pointerOnly: true, phrase: phrases.approve || "", off: false });
  } else {
    const approveOff = nothing ? { off: true, offNote: "nothing to approve" } : {};
    items.push(send("approve", reason ? {} : approveOff));
    items.push(send("approveWithFindings", reason ? {} : approveOff));
    items.push(send("postFindings"));
    items.push({ type: "sep" });
    items.push(send("reReview"));
  }
  items.push({ type: "sep" });
  items.push({ type: "session" });
  return { bannerEl, items };
}

const selectableItem = (item) => item?.type === "send" && !item.off && !item.pointerOnly;

function renderMenuItem(item, index, selected) {
  if (item.type === "sep") return h("div", { className: "reviews-mhr", role: "separator" });
  if (item.type === "session") {
    return h("div", { className: "reviews-mi is-session", role: "none" },
      h("span", { className: "t" },
        controlButton("reviews-link-btn", { dataset: { session: "restart" }, role: "menuitem" }, "Restart session"),
        " · ",
        controlButton("reviews-link-btn", { dataset: { session: "close" }, role: "menuitem" }, "Close session")),
      h("span", { className: "reviews-mi-note" }, "mouse only"));
  }
  const el = h("div", {
    className: "reviews-mi",
    role: "menuitem",
    "aria-disabled": item.off ? "true" : null,
    dataset: { index: String(index) },
  });
  el.classList.toggle("is-off", Boolean(item.off));
  el.classList.toggle("is-sel", selected);
  el.append(
    h("span", { className: "t" }, item.label),
    item.pointerOnly ? h("span", { className: "reviews-mi-note" }, "mouse only") : h("span", { className: "kbd" }, item.key),
  );
  if (item.phrase) el.append(h("span", { className: "q" }, `“${item.phrase}”`));
  if (item.off && item.offNote) el.append(h("span", { className: "e" }, item.offNote));
  else if (item.expect && !item.force) el.append(h("span", { className: "e" }, ...item.expect));
  return el;
}

// Every applied snapshot (~5s while the page is open) re-renders an open menu.
// Swapping in identical nodes would detach the item under a press in progress,
// and Chrome fires no click for it: a pick or a send would silently not happen.
function setMenuChildren(el, children) {
  const next = h("div", {}, children);
  if (next.innerHTML !== el.innerHTML) el.replaceChildren(...next.childNodes);
}

function renderVerdictMenu() {
  const menu = page.menu;
  const card = cardForRun(menu.runId);
  const run = card?.run;
  if (!run) {
    closeMenu();
    return;
  }
  const model = verdictModel(card, run);
  menu.items = model.items;
  if (!selectableItem(menu.items[menu.index])) {
    const preferred = menu.items.findIndex((item) => selectableItem(item) && item.kind === menu.preferKind);
    menu.index = preferred >= 0 ? preferred : menu.items.findIndex(selectableItem);
  }
  setMenuChildren(menu.el, [
    h("div", { className: "reviews-menu-sec" }, `VERDICT · #${card.number}`, h("span", { className: "n" }, `sends to ${prShort(card.number)}`)),
    model.bannerEl,
    ...menu.items.map((item, index) => renderMenuItem(item, index, index === menu.index)),
    h("div", { className: "reviews-mfoot" },
      "Click sends it to the session and Codex posts the review. Afterwards the header checks GitHub says what you picked, and turns red if it doesn't."),
  ]);
  menu.el.setAttribute("aria-label", `Verdict for #${card.number}`);
}

function addOnModel() {
  return page.snapshot?.preferences?.addOns || [];
}

function renderAddOnMenu() {
  const menu = page.menu;
  const card = page.byKey.get(menu.key);
  // The menu never outlives the action it was opened for: once the row offers
  // Resume, Retry or GitHub instead, its primary must do that, not a review.
  if (!card?.actions?.includes(menu.action)) {
    closeMenu();
    return;
  }
  const addOns = addOnModel();
  menu.items = addOns.map((addOn) => ({ type: "addon", id: addOn.id, label: addOn.label || addOn.text || addOn.id }));
  menu.items.push({ type: "launch" });
  menu.index = Math.min(Math.max(0, menu.index), menu.items.length - 1);
  const verb = menu.action === "reReview" ? "Re-review" : "Review";
  const chosen = menu.items.filter((item) => item.type === "addon" && menu.chosen.has(item.id)).length;
  setMenuChildren(menu.el, [
    h("div", { className: "reviews-menu-sec" }, `${verb.toUpperCase()} WITH ADD-ONS · #${card.number}`),
    ...menu.items.map((item, index) => {
      if (item.type === "launch") {
        return h("div", { className: `reviews-mi is-launch${index === menu.index ? " is-sel" : ""}`, role: "menuitem", dataset: { index: String(index) } },
          h("span", { className: "t" }, chosen ? `${verb} with ${chosen} add-on${chosen === 1 ? "" : "s"}` : `${verb} without add-ons`),
          h("span", { className: "kbd" }, "⏎"));
      }
      const on = menu.chosen.has(item.id);
      return h("div", {
        className: `reviews-mi is-addon${index === menu.index ? " is-sel" : ""}${on ? " is-on" : ""}`,
        role: "menuitemcheckbox",
        "aria-checked": String(on),
        dataset: { index: String(index) },
      }, h("span", { className: "t" }, h("span", { className: "reviews-check" }, on ? "✓" : ""), item.label),
      index < 9 ? h("span", { className: "kbd" }, String(index + 1)) : null);
    }),
    h("div", { className: "reviews-mfoot" }, "Space or a number picks add-ons; ⏎ starts. They're added to your first prompt."),
  ]);
}

function openMenuLayer(kind, anchor, fields) {
  closeMenu();
  hideHover();
  const el = h("div", { className: `reviews-menu is-${kind}`, role: "menu" });
  viewEl.append(el);
  page.menu = { kind, el, anchor, index: -1, items: [], ...fields };
  if (kind === "verdict") renderVerdictMenu();
  else renderAddOnMenu();
  if (page.menu) placeLayer(el, anchor, { align: kind === "verdict" ? "right" : "left" });
}

// An ASKING run never takes a verdict: Codex is waiting for an answer, so the
// session itself gets the keys (Insert) instead of a menu.
function isAsking(run) {
  return run?.state === "asking" || run?.sendBlockedReason === "asking";
}

function openVerdictMenu(runId) {
  if (!pool.has(runId)) return;
  if (isAsking(cardForRun(runId)?.run)) {
    closeMenu();
    focusWindow(runId, { insert: true });
    return;
  }
  focusWindow(runId);
  const headEl = pool.headEl(runId);
  pool.renderHeaders();
  const anchor = headEl?.querySelector('[data-act="verdict"]') || headEl?.querySelector(".reviews-wcs") || headEl;
  if (!anchor) return;
  openMenuLayer("verdict", anchor, { runId, preferKind: "postFindings" });
  pool.renderHeaders();
}

function openAddOnMenu(card, action) {
  const anchor = rowEl(card.key)?.querySelector("[data-row-act]") || rowEl(card.key) || panelsEl;
  openMenuLayer("addons", anchor, { key: card.key, action, chosen: new Set(), index: 0 });
}

function closeMenu() {
  const menu = page.menu;
  if (!menu) return;
  page.menu = null;
  menu.el.remove();
  if (menu.kind === "verdict" && pool) pool.renderHeaders();
}

function refreshMenu() {
  if (!page.menu) return;
  if (page.menu.kind === "verdict") {
    if (!pool.has(page.menu.runId)) closeMenu();
    else renderVerdictMenu();
    return;
  }
  renderAddOnMenu();
  if (page.menu?.kind !== "addons") return;
  // Rows redraw (and shift) on a snapshot: the menu stays under its own row,
  // so the Review half just above it is always this PR's.
  const anchor = rowEl(page.menu.key)?.querySelector("[data-row-act]");
  if (!anchor) {
    closeMenu();
    return;
  }
  page.menu.anchor = anchor;
  placeLayer(page.menu.el, anchor, { align: "left" });
}

function activateMenuItem(index, { pointer = false } = {}) {
  const menu = page.menu;
  const item = menu?.items[index];
  if (!item) return;
  if (menu.kind === "addons") {
    if (item.type === "addon") {
      if (menu.chosen.has(item.id)) menu.chosen.delete(item.id);
      else menu.chosen.add(item.id);
      menu.index = index;
      renderAddOnMenu();
      return;
    }
    launchWithAddOns();
    return;
  }
  if (item.type !== "send" || item.off) return;
  if (item.pointerOnly && !pointer) return; // 'Approve anyway' is click-only
  const run = cardForRun(menu.runId)?.run;
  if (!run) return;
  void sendPhrase(run, item.kind, { force: Boolean(item.force) });
}

function launchWithAddOns() {
  const menu = page.menu;
  const card = page.byKey.get(menu?.key);
  if (!card) return;
  const addOnIds = addOnModel().map((addOn) => addOn.id).filter((id) => menu.chosen.has(id));
  const action = menu.action;
  closeMenu();
  if (action === "reReview" && reReviewRun(card)) {
    openSession(card.run);
    void sendPhrase(card.run, "reReview", { addOnIds });
  } else void startCardReview(card, addOnIds);
}

function moveMenuSelection(delta) {
  const menu = page.menu;
  const selectable = menu.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => (menu.kind === "addons" ? true : selectableItem(item)));
  if (!selectable.length) return;
  const at = selectable.findIndex(({ index }) => index === menu.index);
  const next = selectable[(at + delta + selectable.length) % selectable.length];
  menu.index = next.index;
  if (menu.kind === "verdict") renderVerdictMenu();
  else renderAddOnMenu();
}

function handleMenuKey(event, key) {
  const menu = page.menu;
  event.preventDefault();
  if (key === "Escape") {
    closeMenu();
    return;
  }
  // ⇧R is Refresh everywhere on the page (normalizedKey hands it over as "r",
  // the menu's Re-review key).
  if (event.shiftKey && key === "r") {
    closeMenu();
    void runCommand(() => refreshReviews({ force: true }));
    return;
  }
  // No shifted key picks a Verdict row. The add-on chooser opens on ⇧⏎, so it
  // takes shifted keys: a pick typed before Shift is let go must still land.
  if (event.shiftKey && menu.kind === "verdict") return;
  if (key === "j" || key === "ArrowDown") {
    moveMenuSelection(1);
    return;
  }
  if (key === "k" || key === "ArrowUp") {
    moveMenuSelection(-1);
    return;
  }
  if (menu.kind === "verdict") {
    const kind = Object.keys(SEND_KEYS).find((name) => SEND_KEYS[name] === key);
    if (kind) {
      const index = menu.items.findIndex((item) => selectableItem(item) && item.kind === kind);
      if (index >= 0) activateMenuItem(index);
      return;
    }
    if (key === "Enter" && selectableItem(menu.items[menu.index])) activateMenuItem(menu.index);
    return;
  }
  // A held key's repeats never toggle or launch: the ⇧⏎ that opened the
  // chooser, held, would launch it with nothing picked.
  if (event.repeat) return;
  const digit = digitKey(event);
  if (digit) {
    const index = digit - 1;
    if (menu.items[index]?.type === "addon") activateMenuItem(index);
    return;
  }
  if (key === " " || key === "x") {
    if (menu.items[menu.index]?.type === "addon") activateMenuItem(menu.index);
    return;
  }
  if (key === "Enter") launchWithAddOns();
}

// --- hover card -----------------------------------------------------------------

function hoverRows(card) {
  const run = card.run;
  const rows = [];
  const repo = cardRepo(card);
  if (repo) rows.push(["Repository", repo]);
  const requester = card.requestedBy || card.author?.login;
  if (requester) rows.push(["Requested by", [requester, formatClock(card.requestedAt)].filter(Boolean).join(" · ")]);
  if (card.stackSize) {
    const previous = page.cards.find((other) => other.stackId === card.stackId && other.stackIndex === card.stackIndex - 1);
    rows.push(["Stack", `${Number(card.stackIndex) + 1} of ${card.stackSize}${previous ? ` · on #${previous.number}` : ""}`]);
  } else if (card.baseRef) rows.push(["Base", card.baseRef]);
  rows.push(["GitHub review", card.myReview
    ? [String(card.myReview.state || "").replaceAll("_", " "), formatClock(card.myReview.submittedAt)].filter(Boolean).join(" · ")
    : "none yet"]);
  if (run?.reviewedSha) rows.push(["Reviewing", sha7(run.reviewedSha), "mono"]);
  const last = run?.history?.length ? run.history[run.history.length - 1] : null;
  if (last) rows.push(["Last sent", [last.label, formatClock(last.sentAt), last.headSha ? `on ${sha7(last.headSha)}` : ""].filter(Boolean).join(" · ")]);
  if (card.linear) rows.push(["Linear", card.linear]);
  return rows;
}

function showHover(chip) {
  const runId = chip.dataset.runId;
  const card = cardForRun(runId);
  if (!card) return;
  if (page.hover?.runId === runId) {
    window.clearTimeout(page.hover.hideTimer);
    return;
  }
  hideHover();
  if (page.menu) return; // an open menu owns the space under the header
  const copy = controlButton("reviews-btn is-sm", { dataset: { hoverAct: "copy" } }, "Copy link", icon("copy"));
  const el = h("div", { className: "reviews-hover", role: "tooltip" },
    h("div", { className: "reviews-hover-head" }, headerChip(card)),
    h("div", { className: "reviews-hover-title" }, card.title),
    h("dl", { className: "reviews-kv" }, ...hoverRows(card).flatMap(([label, value, cls]) => [
      h("dt", {}, label), h("dd", { className: cls || null, title: value }, value),
    ])),
    h("div", { className: "reviews-hover-acts" },
      controlButton("reviews-btn is-sm", { dataset: { hoverAct: "github" } }, "Open on GitHub", icon("ext")), copy),
  );
  el.addEventListener("pointerenter", () => window.clearTimeout(page.hover?.hideTimer));
  el.addEventListener("pointerleave", scheduleHideHover);
  el.addEventListener("click", (event) => {
    const act = event.target.closest("[data-hover-act]")?.dataset.hoverAct;
    if (act === "github") openExternal(card.url);
    else if (act === "copy") {
      void copyText(card.url).then(() => {
        copy.firstChild.textContent = "Copied";
      }).catch(() => showFlash("Couldn't copy the link", "bad"));
    }
  });
  viewEl.append(el);
  page.hover = { el, runId, hideTimer: null };
  placeLayer(el, chip, { align: "left" });
}

function scheduleHideHover() {
  const hover = page.hover;
  if (!hover) return;
  window.clearTimeout(hover.hideTimer);
  hover.hideTimer = window.setTimeout(() => {
    if (page.hover === hover) hideHover();
  }, HOVER_HIDE_MS);
}

function hideHover() {
  const hover = page.hover;
  if (!hover) return;
  page.hover = null;
  window.clearTimeout(hover.hideTimer);
  hover.el.remove();
}

// --- selection + primary actions ------------------------------------------------

function selectCard(key, { reveal = true } = {}) {
  const card = page.byKey.get(key);
  if (!card) return null;
  page.selectedKey = key;
  paintSelection();
  if (reveal) revealRow(key);
  return card;
}

function moveSelection(delta) {
  if (!page.rows.length) return;
  const at = page.rows.findIndex((card) => card.key === page.selectedKey);
  const nextIndex = at < 0 ? (delta > 0 ? 0 : page.rows.length - 1) : Math.min(page.rows.length - 1, Math.max(0, at + delta));
  const card = selectCard(page.rows[nextIndex].key);
  const run = liveRun(card);
  // Moving onto a row whose session is already open focuses that window.
  if (run && pool.has(run.id)) focusWindow(run.id);
}

function runPrimary(card) {
  const run = card.run;
  switch (card.primary) {
    case "review":
      void startCardReview(card);
      return;
    case "reReview":
      if (reReviewRun(card)) {
        openSession(run);
        void sendPhrase(run, "reReview");
      } else void startCardReview(card);
      return;
    case "retry":
    case "restart":
      if (run) void restartSession(run);
      return;
    case "resume":
      if (run) void resumeSession(run);
      return;
    case "restore":
      if (run) void restoreSession(run);
      return;
    case "link":
      openExternal(card.url);
      return;
    default:
      if (liveRun(card)) openSession(run);
  }
}

function launchWithAddOnsFor(card) {
  if (card.actions?.includes("review")) openAddOnMenu(card, "review");
  else if (card.actions?.includes("reReview")) openAddOnMenu(card, "reReview");
  else showFlash("Add-ons apply when you start or re-review a session");
}

function selectedCard() {
  return page.byKey.get(page.selectedKey) || null;
}

// The run `f`/`i` act on: the selected row's live session, else the focused window.
function targetRunId() {
  const run = liveRun(selectedCard());
  if (run) {
    if (!pool.has(run.id)) {
      pool.show(run.id, run.terminalId);
      saveOpenRuns();
    }
    return run.id;
  }
  return page.focusedRunId && pool.has(page.focusedRunId) ? page.focusedRunId : null;
}

// --- open / close ---------------------------------------------------------------

function restoreWindows() {
  if (page.restored || !listsQueue(page.snapshot)) return;
  page.restored = true;
  for (const runId of readOpenRuns()) {
    const run = liveRun(cardForRun(runId));
    if (run) pool.show(run.id, run.terminalId);
  }
  if (!pool.runIds().length) {
    const first = page.cards.find((card) => (card.section === "failed" || card.section === "needYou") && liveRun(card));
    if (first) pool.show(first.run.id, first.run.terminalId, { master: true });
  }
  const master = pool.masterRunId();
  if (master && !page.focusedRunId) {
    page.focusedRunId = master;
    pool.setFocused(master);
    const card = cardForRun(master);
    if (card) selectCard(card.key);
  }
}

function applyPendingTarget() {
  const target = page.pendingTarget;
  if (!target || !page.open || !page.snapshot || page.snapshot.loading) return;
  if (target.next) {
    page.pendingTarget = null;
    focusNextReviewNeedingYou();
    return;
  }
  // A snapshot without the queue (identity unverified, signed out) proves nothing missing.
  if (!listsQueue(page.snapshot)) return;
  const card = (target.runId && cardForRun(target.runId)) || (target.key && page.byKey.get(target.key)) || null;
  if (!card) {
    target.misses = (target.misses || 0) + 1;
    if (target.misses > PENDING_TARGET_SNAPSHOTS) page.pendingTarget = null;
    return;
  }
  page.pendingTarget = null;
  selectCard(card.key);
  const run = liveRun(card);
  if (run) openSession(run, { insert: Boolean(target.focusSession) });
}

// entryFocus: where focus was before a pointer press on the opener moved it
// (the chip glyph, a dropdown row, a toast's Open), so leaving the page goes
// back there — a workspace terminal in edit mode keeps taking the keys.
function openPage({ entryFocus = null } = {}) {
  if (!viewEl) return false;
  if (page.open) return true;
  const active = entryFocus?.isConnected ? entryFocus : document.activeElement;
  page.previousFocus = active && active !== document.body ? active : null;
  window.dispatchEvent(new CustomEvent("top-level-view:open", { detail: { view: "reviews" } }));
  page.open = true;
  setMode("normal");
  viewEl.hidden = false;
  setReviewsPollActive("page", true);
  renderSide();
  restoreWindows();
  pool.setVisible(true);
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  focusRoot();
  window.clearInterval(page.ticker);
  page.ticker = window.setInterval(renderFoot, TICK_MS);
  return true;
}

// Back to the workspace element that had focus (the sink, or a workspace
// terminal's xterm, which keeps its edit mode); anything else lands on the sink.
function restoreFocusAfterClose() {
  const prior = page.previousFocus;
  page.previousFocus = null;
  const sink = document.getElementById("keyboardSink");
  const workspace = document.querySelector("main.workspace");
  if (prior?.isConnected && !viewEl.contains(prior) && (prior === sink || workspace?.contains(prior))) {
    prior.focus({ preventScroll: true });
  } else sink?.focus({ preventScroll: true });
}

export function isReviewsPageOpen() {
  return page.open;
}

export function openReviewsPage({ runId = null, key = null, focusSession = false, entryFocus = null } = {}) {
  const target = runId || key ? { runId, key, focusSession, misses: 0 } : null;
  if (!page.initialized) {
    if (target) page.pendingTarget = target;
    page.openOnInit = true;
    page.entryFocus = entryFocus;
    return;
  }
  if (!openPage({ entryFocus })) return;
  if (target) {
    page.pendingTarget = target;
    applyPendingTarget();
  }
}

export function closeReviewsPage({ restoreFocus = true } = {}) {
  if (!page.open) return;
  closeMenu();
  hideHover();
  page.open = false;
  page.pendingTarget = null;
  window.clearInterval(page.ticker);
  page.ticker = null;
  pool.setVisible(false); // covered: paint pauses, output keeps parsing
  viewEl.hidden = true;
  setReviewsPollActive("page", false);
  setMode("normal");
  window.dispatchEvent(new CustomEvent("service-view:changed"));
  if (restoreFocus) restoreFocusAfterClose();
  else page.previousFocus = null;
}

export function toggleReviewsPage({ entryFocus = null } = {}) {
  if (page.open) closeReviewsPage();
  else openReviewsPage({ entryFocus });
}

// Shift+O: open the page and step through the cards that need you (failed
// first, in queue order), focusing the session window when one is live.
export function focusNextReviewNeedingYou() {
  const wasOpen = page.open;
  if (!page.initialized) {
    page.pendingTarget = { next: true };
    page.openOnInit = true;
    return;
  }
  if (!openPage()) return;
  if (!listsQueue(page.snapshot)) {
    page.pendingTarget = { next: true };
    return;
  }
  const candidates = page.cards.filter((card) => card.section === "failed" || card.section === "needYou");
  if (!candidates.length) {
    showFlash("Nothing needs you");
    return;
  }
  const at = wasOpen ? candidates.findIndex((card) => card.key === page.selectedKey) : -1;
  const card = candidates[(at + 1) % candidates.length];
  selectCard(card.key);
  const run = liveRun(card);
  if (run) openSession(run);
}

// --- keys (called only from keyboard.js handleGlobalKeydown) ----------------------

// → true when the page consumed (or deliberately ignored) the key; false hands
// it to the bare-command table (only the service switch `m`).
export function handleReviewsPageKeydown(event) {
  if (!page.open) return false;
  const target = event.target instanceof Element ? event.target : null;
  // Insert mode: the review xterm already received the key.
  if (target?.closest(".reviews-term-body")) return true;
  if (event.defaultPrevented) return true;
  const key = normalizedKey(event);
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  if (page.menu) {
    handleMenuKey(event, key);
    return true;
  }
  if (key === "m") return false;
  const card = selectedCard();
  switch (key) {
    case "j":
    case "ArrowDown":
      event.preventDefault();
      moveSelection(1);
      return true;
    case "k":
    case "ArrowUp":
      event.preventDefault();
      moveSelection(-1);
      return true;
    case "Enter": {
      event.preventDefault();
      if (!card) return true;
      if (event.shiftKey) {
        launchWithAddOnsFor(card);
        return true;
      }
      const run = liveRun(card);
      if (run) openSession(run, { insert: true });
      else runPrimary(card);
      return true;
    }
    case "i": {
      event.preventDefault();
      const runId = targetRunId();
      if (runId) focusWindow(runId, { insert: true });
      return true;
    }
    case "f": {
      event.preventDefault();
      const runId = targetRunId();
      if (runId) openVerdictMenu(runId);
      else showFlash("No open session to give a verdict for");
      return true;
    }
    case "o":
      event.preventDefault();
      if (event.shiftKey) focusNextReviewNeedingYou();
      else closeReviewsPage();
      return true;
    case "r":
      event.preventDefault();
      if (event.shiftKey) void runCommand(() => refreshReviews({ force: true }));
      return true;
    case "Escape":
      // Esc backs out toward closing, one layer per press like Messages and
      // Plan: a maximized session restores first, otherwise the page closes.
      // The hover card is a pointer peek, not a layer. A held Escape's
      // repeats never peel a further layer (it may just have left Insert mode
      // or closed a menu), and Shift+Esc, which interrupts Codex in Insert,
      // does nothing here rather than close the page.
      event.preventDefault();
      if (event.repeat || event.shiftKey) return true;
      hideHover();
      if (pool.maximizedRunId()) pool.restore();
      else closeReviewsPage();
      return true;
    default:
      // Every other bare key is swallowed: workspace commands must not act
      // on the hidden workspace under the page.
      event.preventDefault();
      return true;
  }
}

// --- wiring -----------------------------------------------------------------------

function onPanelsClick(event) {
  const rowNode = event.target.closest(".reviews-row[data-key]");
  if (!rowNode) return;
  const card = page.byKey.get(rowNode.dataset.key);
  if (!card) return;
  const act = event.target.closest("[data-row-act]")?.dataset.rowAct;
  selectCard(card.key, { reveal: false });
  // With this row's add-on menu open, its Review half (just above the menu)
  // launches with the picks, and its caret closes the menu.
  const choosing = page.menu?.kind === "addons" && page.menu.key === card.key;
  if (act === "primary" && choosing) launchWithAddOns();
  else if (act === "addons" && choosing) closeMenu();
  else if (act === "primary") runPrimary(card);
  else if (act === "addons") launchWithAddOnsFor(card);
  else {
    const run = liveRun(card);
    if (run) openSession(run);
    else focusRoot();
  }
}

function onPoolClick(event) {
  const button = event.target.closest(".reviews-window-head [data-act]");
  if (!button) return;
  const runId = button.closest(".reviews-window")?.dataset.runId;
  if (runId) onHeaderAction(runId, button.dataset.act);
}

function onViewPointerDown(event) {
  const menu = page.menu;
  if (!menu || menu.el.contains(event.target)) return;
  // The Verdict button toggles its own menu on click.
  if (menu.kind === "verdict" && event.target.closest?.('[data-act="verdict"]')?.closest(".reviews-window")?.dataset.runId === menu.runId) return;
  // So do the add-on menu's own row buttons (onPanelsClick): its Review half
  // must still find the picks when the click lands.
  if (menu.kind === "addons" && event.target.closest?.("[data-row-act]")?.closest(".reviews-row[data-key]")?.dataset.key === menu.key) return;
  closeMenu();
}

function onMenuClick(event) {
  const menu = page.menu;
  if (!menu || !menu.el.contains(event.target)) return;
  const session = event.target.closest("[data-session]")?.dataset.session;
  if (session && menu.kind === "verdict") {
    const run = cardForRun(menu.runId)?.run;
    closeMenu();
    if (!run) return;
    if (session === "restart") void restartSession(run);
    else void closeSession(run);
    return;
  }
  const item = event.target.closest(".reviews-mi[data-index]");
  if (item) activateMenuItem(Number(item.dataset.index), { pointer: true });
}

function buildPage() {
  bannersEl = h("div", { className: "reviews-banners" });
  panelsEl = h("div", { className: "reviews-panels" });
  for (const panel of PANELS) {
    const countEl = h("span", { className: "n" });
    const listEl = h("div", { className: "reviews-panel-list", role: "listbox", "aria-label": panel.label });
    const el = h("section", { className: `reviews-panel is-${panel.id}`, dataset: { panel: panel.id } },
      h("div", { className: "reviews-panel-head" }, h("span", {}, panel.label), countEl), listEl);
    panelEls.set(panel.id, { el, countEl, listEl });
    panelsEl.append(el);
  }
  footEl = h("footer", { className: "reviews-side-foot" });
  poolEl = h("div", { className: "reviews-pool", "aria-label": "Review sessions" });
  flashEl = h("div", { className: "reviews-flash", role: "status", "aria-live": "polite" });
  flashEl.hidden = true;
  const side = h("aside", { className: "reviews-side", "aria-label": "Review queue" }, bannersEl, panelsEl, footEl);
  viewEl.replaceChildren(h("div", { className: "reviews-page" }, side, poolEl), flashEl);
  viewEl.dataset.mode = "normal";
}

function applySnapshot(snapshot) {
  page.snapshot = snapshot || null;
  page.cards = Array.isArray(snapshot?.cards) ? snapshot.cards : [];
  page.byKey = new Map(page.cards.map((card) => [card.key, card]));
  const authoritative = listsQueue(snapshot);
  // Open windows keep the cards they were opened with until a snapshot that
  // lists the queue again, so their headers never read "no longer in the queue".
  if (authoritative || !pool?.runIds().length) {
    page.byRunId = new Map(page.cards.filter((card) => card.run?.id).map((card) => [card.run.id, card]));
  }
  if (!pool) return;
  updatePoolEmptyText();
  if (authoritative) {
    pool.sync(liveTerminals());
    if (page.focusedRunId && !pool.has(page.focusedRunId)) page.focusedRunId = null;
    if (page.selectedKey && !page.byKey.has(page.selectedKey)) page.selectedKey = null;
  } else pool.renderHeaders();
  if (!page.open) return;
  renderSide();
  if (!page.selectedKey && page.rows.length) {
    page.selectedKey = page.rows[0].key;
    paintSelection();
  }
  restoreWindows();
  refreshMenu();
  if (page.hover && !cardForRun(page.hover.runId)) hideHover();
  applyPendingTarget();
}

function isRunVisible(runId) {
  if (!page.open || !viewEl || !runId) return false;
  if (viewEl.inert || viewEl.closest("[inert]") || getComputedStyle(viewEl).visibility === "hidden") return false;
  return isPageActive() && pool.isShown(runId);
}

export function initReviewsPage() {
  if (page.initialized) return;
  viewEl = document.getElementById("reviewsView");
  if (!viewEl) return;
  page.initialized = true;
  buildPage();
  pool = createReviewsPool(poolEl, {
    renderHeader: renderWindowHeader,
    onWindowFocus: (runId) => focusWindow(runId),
    onEscape: () => {
      setMode("normal");
      focusRoot();
    },
    getMode: () => page.mode,
    onTerminalFocusChange: (runId, focused) => {
      if (!focused) {
        setMode("normal");
        return;
      }
      setMode("insert");
      if (page.focusedRunId !== runId) focusWindow(runId, { insert: true });
    },
    onFocusLost: () => {
      if (!page.open) return;
      setMode("normal");
      focusRoot();
    },
  });
  updatePoolEmptyText();
  panelsEl.addEventListener("click", onPanelsClick);
  viewEl.addEventListener("click", (event) => {
    const sideAct = event.target.closest("[data-side-act]")?.dataset.sideAct;
    if (sideAct === "settings") {
      // Settings closes back to the page root, never to a footer button the
      // next footer render replaces.
      focusRoot();
      openReviewsSettings();
    } else if (sideAct) void runCommand(() => refreshReviews({ force: true }));
    onMenuClick(event);
  });
  poolEl.addEventListener("click", onPoolClick);
  viewEl.addEventListener("pointerdown", onViewPointerDown, true);
  poolEl.addEventListener("pointerover", (event) => {
    const chip = event.target.closest(".reviews-window-head .reviews-prc[data-run-id]");
    if (chip) showHover(chip);
  });
  poolEl.addEventListener("pointerout", (event) => {
    const chip = event.target.closest(".reviews-window-head .reviews-prc[data-run-id]");
    if (chip && !chip.contains(event.relatedTarget)) scheduleHideHover();
  });
  window.addEventListener("top-level-view:open", (event) => {
    if (event.detail?.view !== "reviews") closeReviewsPage({ restoreFocus: false });
  });
  window.addEventListener("resize", () => {
    hideHover();
    closeMenu();
  });
  registerNotificationVisibilityProbe("reviews", (entity) => {
    const runId = entity?.raw?.runId || String(entity?.id || "").replace(/^reviews:/u, "");
    return isRunVisible(runId);
  });
  onReviewsSnapshot(applySnapshot);
  const current = getReviewsSnapshot();
  if (current) applySnapshot(current);
  if (page.openOnInit) {
    page.openOnInit = false;
    openPage({ entryFocus: page.entryFocus });
    page.entryFocus = null;
    applyPendingTarget();
  }
}

// A Reviews toast/notification click (transport.js) asks to open its session.
// Installed at module evaluation so a deep link resolved during boot is never
// missed; it is accepted only when the page exists in this document.
window.addEventListener("reviews:notification-open", (event) => {
  const runId = typeof event.detail?.runId === "string" ? event.detail.runId.trim() : "";
  if (!runId || !document.getElementById("reviewsView")) return;
  event.preventDefault();
  openReviewsPage({ runId, focusSession: true });
});
