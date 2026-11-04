// window-description.js — the hover card on a terminal window's header: what
// this window's agent session is about, written by the server after each turn
// (terminalSummary.windowDescription), and the short headline after the
// window's title ("CUSTOM | headline"). The state model and every string live
// in shared/window-description-model.js; this module owns the describe button,
// the title headline, the hover intent, the one card element and where it sits.
//
// Hover and clicks here never move focus or the active window: the button and
// the card swallow mousedown, so the xterm that had focus keeps it.

import { terminalViews } from "/js/core/state.js";
import {
  windowDescriptionAvailable,
  windowDescriptionCardModel,
  windowDescriptionTitleHeadline,
  windowDescriptionWanted,
} from "../../../shared/window-description-model.js";

const CARD_ID = "window-description-card";
const HEADER_INTENT_MS = 450;
const BUTTON_INTENT_MS = 120;
const HIDE_GRACE_MS = 160;
// Moving straight from one header to the next opens the next card at once.
const WARM_HANDOFF_MS = 500;
// The card's elapsed text ("Working · 4m") reads the clock, and the pushed
// inventory says nothing while no summary changes: an open card re-renders on
// this coarse tick.
const CLOCK_TICK_MS = 15_000;
// Header parts with a job of their own: hovering them never starts a card (and
// never closes an open one), nor lights the describe button (its :hover rule in
// this plugin's styles.css mirrors this list; keep the two in step).
const HEADER_HOVER_EXCLUDE =
  ".terminal-control:not(.window-describe), .terminal-agent-session, .terminal-agent-support, .terminal-shell-integration, .terminal-geom-chip, .window-title-input";

const DESCRIBE_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>';

// terminal id -> { state, sinceMs }: when activity.state last CHANGED. The
// server re-stamps activity.updatedAt on same-state calls, so "Working · 4m"
// read from updatedAt would restart mid-turn.
const stateSince = new Map();
// terminal id -> the "agent session:state:since" it last asked to describe on
// demand: once per activity state (the server answers from a stat when nothing
// changed, and ignores a window that is pending).
const requested = new Map();

let cardEl = null;
let openId = null;
let openAnchor = "header";
let openPointerX = null;
let pinned = false;
let renderedSignature = "";
let pendingOpen = null;
let hideTimer = null;
let positionFrame = null;
let lastHiddenAt = 0;
let clockTimer = null;

export function createDescribeButton() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "terminal-control window-describe";
  button.hidden = true;
  // No title: the card is this button's tooltip.
  button.setAttribute("aria-label", "Describe this window");
  button.setAttribute("aria-expanded", "false");
  button.innerHTML = DESCRIBE_ICON;
  return button;
}

function resizingLayout() {
  const classes = document.body.classList;
  return classes.contains("resizing-layout") || classes.contains("resizing-terminal");
}

function viewSession(view) {
  // The exit frame flips localOnly before the next poll brings alive:false.
  const session = view.session;
  return view.localOnly && session && session.alive !== false ? { ...session, alive: false } : session;
}

function trackStateSince(view) {
  const activity = view.session?.activity;
  const state = activity?.state || "idle";
  const previous = stateSince.get(view.sessionId);
  if (previous?.state === state) return;
  const now = Date.now();
  const stamped = Date.parse(activity?.updatedAt || "");
  stateSince.set(view.sessionId, {
    state,
    sinceMs: Number.isFinite(stamped) ? Math.min(stamped, now) : now,
  });
}

function element(tag, className, text = null) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// Earlier work in the session, oldest first, under the description (inside
// the body, so it dims with it).
function earlierList(items) {
  const block = element("div", "wdc-earlier");
  const list = element("ul", "wdc-earlier-list");
  for (const item of items) list.append(element("li", "wdc-earlier-item", item));
  block.append(element("div", "wdc-earlier-label", "Earlier"), list);
  return block;
}

// Model text goes in through textContent only.
function cardContent(model) {
  const status = element("div", "wdc-status");
  const dot = element("span", "wdc-dot");
  dot.dataset.tone = model.status.tone;
  const label = element("span", "wdc-label", model.status.label);
  label.dataset.tone = model.status.tone;
  status.append(dot, label);
  if (model.status.provider) status.append(element("span", "wdc-provider", model.status.provider));
  const parts = [status];
  if (model.headline || model.text) {
    const body = element("div", model.dimmed ? "wdc-body is-dim" : "wdc-body");
    if (model.headline) {
      body.append(element("div", model.headlineMuted ? "wdc-headline is-muted" : "wdc-headline", model.headline));
    }
    if (model.text) body.append(element("p", "wdc-text", model.text));
    if (model.history.length) body.append(earlierList(model.history));
    parts.push(body);
  }
  if (model.note) {
    const note = element("div", "wdc-note");
    note.dataset.tone = model.note.tone;
    if (model.note.spinner) {
      const spin = element("span", "wdc-spin");
      spin.setAttribute("aria-hidden", "true");
      note.append(spin);
    }
    note.append(document.createTextNode(model.note.text));
    parts.push(note);
  }
  if (model.foot) parts.push(element("div", model.foot.mono ? "wdc-foot is-mono" : "wdc-foot", model.foot.text));
  return parts;
}

function clearHideTimer() {
  window.clearTimeout(hideTimer);
  hideTimer = null;
}

function cancelOpen(id = null) {
  if (!pendingOpen || (id != null && pendingOpen.id !== id)) return;
  window.clearTimeout(pendingOpen.timer);
  pendingOpen = null;
}

function openButton() {
  return openId == null ? null : terminalViews.get(openId)?.describeButton || null;
}

// `warm: false` for an explicit dismissal (click, Escape, outside press,
// blur, rename): only a hover-driven hide arms the instant reopen.
function hideCard({ warm = true } = {}) {
  cancelOpen();
  clearHideTimer();
  if (positionFrame != null) {
    window.cancelAnimationFrame(positionFrame);
    positionFrame = null;
  }
  const button = openButton();
  if (button) {
    if (button.getAttribute("aria-describedby") === CARD_ID) button.removeAttribute("aria-describedby");
    button.setAttribute("aria-expanded", "false");
  }
  if (openId != null) lastHiddenAt = warm ? Date.now() : 0;
  openId = null;
  pinned = false;
  renderedSignature = "";
  window.clearInterval(clockTimer);
  clockTimer = null;
  if (cardEl) cardEl.hidden = true;
}

function clockTick() {
  const view = openId == null ? null : terminalViews.get(openId);
  if (!view || view.disposed || !cardEl || cardEl.hidden) {
    hideCard();
    return;
  }
  const before = renderedSignature;
  renderCard(view);
  if (renderedSignature !== before) queuePosition();
}

function scheduleHide() {
  if (openId == null || pinned) return;
  clearHideTimer();
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    if (openId == null || pinned) return;
    const view = terminalViews.get(openId);
    if (
      view &&
      (view.header.matches(":hover") ||
        cardEl?.matches(":hover") ||
        document.activeElement === view.describeButton)
    ) {
      return;
    }
    hideCard();
  }, HIDE_GRACE_MS);
}

function queuePosition() {
  if (openId == null || !cardEl || cardEl.hidden) return;
  if (positionFrame != null) window.cancelAnimationFrame(positionFrame);
  positionFrame = window.requestAnimationFrame(positionCard);
}

function ensureCard() {
  if (cardEl) return cardEl;
  const card = document.createElement("div");
  card.id = CARD_ID;
  card.className = "window-description-card";
  card.setAttribute("role", "tooltip");
  card.hidden = true;
  // A press inside the card must not blur the terminal (the focus invariant);
  // the cost is that its text can't be selected.
  card.addEventListener("mousedown", (event) => event.preventDefault());
  card.addEventListener("pointerenter", clearHideTimer);
  card.addEventListener("pointerleave", scheduleHide);
  document.body.append(card);
  cardEl = card;
  document.addEventListener("scroll", queuePosition, { capture: true, passive: true });
  window.addEventListener("resize", queuePosition, { passive: true });
  window.addEventListener("blur", () => hideCard({ warm: false }));
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!pinned || card.contains(event.target) || openButton()?.contains(event.target)) return;
      hideCard({ warm: false });
    },
    true,
  );
  // The UI scale is CSS zoom on <html>: re-place the card when it changes.
  new MutationObserver(queuePosition).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });
  return card;
}

function renderCard(view) {
  const model = windowDescriptionCardModel(viewSession(view), {
    nowMs: Date.now(),
    stateSinceMs: stateSince.get(view.sessionId)?.sinceMs ?? null,
  });
  if (!model) {
    hideCard();
    return;
  }
  const signature = JSON.stringify(model);
  if (signature === renderedSignature) return;
  renderedSignature = signature;
  cardEl.dataset.state = model.state;
  cardEl.replaceChildren(...cardContent(model));
}

function showCard(view, { anchor = "header", x = null, pin = false } = {}) {
  if (view.disposed || !windowDescriptionAvailable(view.session)) return;
  cancelOpen();
  clearHideTimer();
  const card = ensureCard();
  if (openId !== view.sessionId) {
    hideCard();
    openId = view.sessionId;
    openAnchor = anchor;
    openPointerX = x;
  }
  if (pin) pinned = true;
  view.describeButton.setAttribute("aria-describedby", CARD_ID);
  view.describeButton.setAttribute("aria-expanded", String(pinned));
  card.hidden = false;
  clockTimer ??= window.setInterval(clockTick, CLOCK_TICK_MS);
  trackStateSince(view);
  renderCard(view);
  requestDescription(view);
  // Place it now, not on the next frame: a card shown at its previous spot
  // for even one frame jumps.
  if (positionFrame != null) window.cancelAnimationFrame(positionFrame);
  positionCard();
}

// Opening the card asks the server to describe the window now when nothing is
// described yet or the transcript changed since; the next summary shows
// "Describing…" when it does.
function requestDescription(view) {
  const session = viewSession(view);
  if (!windowDescriptionWanted(session)) return;
  const since = stateSince.get(view.sessionId);
  const key = `${session.agentRecovery.sessionId}:${since?.state}:${since?.sinceMs}`;
  if (requested.get(view.sessionId) === key) return;
  requested.set(view.sessionId, key);
  fetch(`/api/terminals/${encodeURIComponent(view.sessionId)}/describe`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).catch(() => {
    if (requested.get(view.sessionId) === key) requested.delete(view.sessionId);
  });
}

function openSoon(view, anchor, delay, x) {
  const id = view.sessionId;
  if (view.disposed || !windowDescriptionAvailable(view.session)) return;
  if (openId === id) {
    clearHideTimer();
    return;
  }
  // A pinned card stays until it is dismissed; hover never replaces it.
  if (pinned) return;
  if (pendingOpen?.id === id && pendingOpen.anchor === anchor) {
    if (x != null) pendingOpen.x = x;
    return;
  }
  cancelOpen();
  const warm = openId != null || Date.now() - lastHiddenAt < WARM_HANDOFF_MS;
  const pending = { id, anchor, x, timer: null };
  pending.timer = window.setTimeout(() => {
    if (pendingOpen !== pending) return;
    pendingOpen = null;
    const current = terminalViews.get(id);
    const target = anchor === "button" ? current?.describeButton : current?.header;
    if (!current || !target?.matches(":hover")) return;
    showCard(current, { anchor, x: pending.x });
  }, warm ? 0 : delay);
  pendingOpen = pending;
}

// The anchor's visible part after every clipping ancestor (#terminalWindows
// scrolls), in viewport px; null when it is scrolled out of sight.
function visibleRect(anchor) {
  const rect = anchor.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let top = Math.max(0, rect.top);
  let right = Math.min(window.innerWidth, rect.right);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  for (let ancestor = anchor.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    if (!clipsX && !clipsY) continue;
    const clip = ancestor.getBoundingClientRect();
    if (clipsX) {
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    if (clipsY) {
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
  }
  return right > left && bottom > top ? rect : null;
}

// Below the header (near the pointer) or right-aligned under the button;
// above when it doesn't fit below.
function positionCard() {
  positionFrame = null;
  if (openId == null || !cardEl || cardEl.hidden) return;
  const view = terminalViews.get(openId);
  const anchor = openAnchor === "button" ? view?.describeButton : view?.header;
  if (!view || view.disposed || !anchor?.isConnected || anchor.hidden) {
    hideCard();
    return;
  }
  const rect = visibleRect(anchor);
  if (!rect) {
    hideCard();
    return;
  }
  const card = cardEl.getBoundingClientRect();
  // DOMRects and clientX are post-zoom viewport px; fixed offsets inside the
  // zoomed root are pre-zoom (same correction as slack-reaction-tooltip.js).
  const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  const margin = 8 * zoom;
  const gap = 6 * zoom;
  let left = openAnchor === "button"
    ? rect.right - card.width
    : (openPointerX ?? rect.left + 64 * zoom) - 52 * zoom;
  left = Math.max(margin, Math.min(left, window.innerWidth - card.width - margin));
  let top = rect.bottom + gap;
  let above = false;
  if (top + card.height > window.innerHeight - margin && rect.top - gap - card.height >= margin) {
    above = true;
    top = rect.top - gap - card.height;
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - card.height - margin));
  cardEl.classList.toggle("is-above", above);
  cardEl.style.left = `${left / zoom}px`;
  cardEl.style.top = `${top / zoom}px`;
}

export function wireWindowDescription(view) {
  const { header, describeButton: button, titleEl } = view;
  button.addEventListener("pointerdown", (event) => event.stopPropagation());
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (openId === view.sessionId && pinned) hideCard({ warm: false });
    else showCard(view, { anchor: "button", pin: true });
  });
  button.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "touch") openSoon(view, "button", BUTTON_INTENT_MS, null);
  });
  // mousedown never focuses this button, so focus here is keyboard focus.
  button.addEventListener("focus", () => showCard(view, { anchor: "button" }));
  button.addEventListener("blur", scheduleHide);
  button.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || openId !== view.sessionId) return;
    event.preventDefault();
    event.stopPropagation();
    hideCard({ warm: false });
  });
  header.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = event.target;
    if (target.closest?.(".window-describe")) return; // its own pointerenter
    if (target.closest?.(HEADER_HOVER_EXCLUDE) || titleEl.dataset.editing === "1" || resizingLayout()) {
      cancelOpen(view.sessionId);
      return;
    }
    openSoon(view, "header", HEADER_INTENT_MS, event.clientX);
  });
  header.addEventListener("pointerleave", () => {
    cancelOpen(view.sessionId);
    scheduleHide();
  });
  // A rename is starting: the card would cover the input's neighbourhood.
  titleEl.addEventListener("dblclick", () => {
    if (openId === view.sessionId) hideCard({ warm: false });
  });
}

// The headline after the title. Written only when it changes: every summary
// passes through here, and the title row must not churn.
function refreshTitleHeadline(view) {
  const el = view.titleDescEl;
  if (!el) return;
  const session = viewSession(view);
  const headline = windowDescriptionTitleHeadline(session) || "";
  if (el.textContent !== headline) el.textContent = headline;
  if (el.hidden !== !headline) el.hidden = !headline;
  const exited = session?.alive === false;
  if ((el.dataset.exited === "1") !== exited) el.dataset.exited = exited ? "1" : "";
}

// Runs on every summary the view receives (poll, ready/terminal/state frames)
// and on exit: the button follows the server's switch, the title headline
// follows the description, and an open card keeps its content current without
// moving focus.
export function refreshWindowDescription(view) {
  if (!view?.describeButton) return;
  trackStateSince(view);
  refreshTitleHeadline(view);
  const available = windowDescriptionAvailable(view.session);
  view.describeButton.hidden = !available;
  if (openId !== view.sessionId) {
    if (!available) cancelOpen(view.sessionId);
    return;
  }
  if (!available) {
    hideCard();
    return;
  }
  renderCard(view);
  queuePosition();
}

// A disposed view (closed, or just another workspace now). Its "since" stamp
// stays: the server re-stamps updatedAt on same-state calls, so reseeding on
// the way back would restart "Needs you · 40m" at 0.
export function forgetWindowDescription(id) {
  cancelOpen(id);
  if (openId === id) hideCard({ warm: false });
}

// The terminal inventory changed: drop stamps for terminals that are gone.
export function pruneWindowDescriptionState(liveIds) {
  if (!stateSince.size && !requested.size) return;
  const live = new Set(liveIds);
  for (const id of stateSince.keys()) if (!live.has(id)) stateSince.delete(id);
  for (const id of requested.keys()) if (!live.has(id)) requested.delete(id);
}
