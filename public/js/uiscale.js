// uiscale.js — per-display zoom. The app scales via CSS zoom on <html>;
// terminals counter-zoom and scale their xterm fontSize instead. Auto-detected
// per display, manually adjustable, persisted per display signature.
// (A pre-paint copy of the zoom-apply lives inline in index.html — keep in sync.)
//
// This module is a leaf (imports only ./core/*). It does NOT reach down into
// terminals.js / the requests plugin's client; instead it EMITS a `ui-scale:changed` window
// CustomEvent ({ detail: { scale, fontSize } }) that those modules subscribe to
// and reshape their own xterm views (pinned by probe-fe-layering rule (e)).

import { html, render } from "./core/html.js";
import { everyWhileVisible } from "./core/visible-interval.js";

// ---------------------------------------------------------------------------
// UI scale: per-display zoom. A 4K monitor driven at native 1x renders CSS
// pixels far smaller than the built-in Retina panel, so each display gets its
// own scale (auto-detected, manually adjustable, persisted per display). The
// app scales via CSS zoom on <html>; terminal bodies counter-zoom back to an
// effective 1.0 and scale their xterm fontSize instead — xterm's cell
// measurement and mouse mapping desync inside a non-1 effective zoom.
//
// Coordinate-space rule this introduces: event.clientX/Y and
// getBoundingClientRect() are viewport px (scaled by zoom), while style px,
// offset/client/scroll metrics are layout px. Convert with uiScaleValue when
// crossing spaces — the drag handlers do.
const UI_SCALE_KEY = "report-viewer-ui-scale-v1";

const UI_SCALE_STEPS = [1, 1.1, 1.25, 1.5, 1.75, 2];

const TERMINAL_BASE_FONT_SIZE = 12;

export let uiScaleValue = 1;

let uiScaleAuto = true;

let uiScaleSignature = "";

const uiScaleWidgetEl = document.querySelector("#uiScaleWidget");

const uiScaleToggleEl = document.querySelector("#uiScaleToggle");

const uiScaleDropdownEl = document.querySelector("#uiScaleDropdown");

// One key per display mode: screen.* is per-display and stable under page
// zoom in Chrome; the dPR bucket separates HiDPI panels from same-resolution
// 1x ones without fragmenting keys when browser zoom nudges dPR.
function displaySignature() {
  const dpr = window.devicePixelRatio || 1;
  return `${screen.width}x${screen.height}@${dpr >= 1.5 ? "hi" : "lo"}`;
}

function uiScaleAutoValue() {
  const dpr = window.devicePixelRatio || 1;
  if (dpr >= 1.5) return 1; // HiDPI / macOS-scaled mode: already sized right
  if (screen.width >= 3500) return 1.5; // 4K+ driven at native 1x
  return 1;
}

function loadUiScalePrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(UI_SCALE_KEY) || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function persistUiScalePref(scale) {
  const prefs = loadUiScalePrefs();
  if (scale == null) delete prefs[uiScaleSignature];
  else prefs[uiScaleSignature] = scale;
  try {
    localStorage.setItem(UI_SCALE_KEY, JSON.stringify(prefs));
  } catch {
    // Storage full/blocked: scale still applies for this session.
  }
}

export function terminalFontSize() {
  return Math.max(8, Math.round(TERMINAL_BASE_FONT_SIZE * uiScaleValue));
}

function applyUiScale(scale) {
  uiScaleValue = scale;
  const root = document.documentElement;
  if (scale === 1) root.style.removeProperty("zoom");
  else root.style.zoom = String(scale);
  // Inverse scale, used two ways in CSS: as the terminal counter-zoom, and to
  // correct viewport units (CSS zoom does NOT rescale vh/vw in Chrome — a bare
  // 100vh shell renders scale× the viewport and clips).
  root.style.setProperty("--ui-scale-inv", String(1 / scale));
  const fontSize = terminalFontSize();
  // uiScaleValue is assigned above and live-bound, so subscribers reading it see
  // the new scale. Terminals + the Requests peek reshape their xterm fontSize and
  // refit off this event (the refit's rAF deferral now lives in the subscriber).
  window.dispatchEvent(new CustomEvent("ui-scale:changed", { detail: { scale, fontSize } }));
  renderUiScaleWidget();
}

function scaleForCurrentDisplay() {
  const stored = Number(loadUiScalePrefs()[uiScaleSignature]);
  if (Number.isFinite(stored) && stored >= 0.5 && stored <= 3) {
    uiScaleAuto = false;
    return stored;
  }
  uiScaleAuto = true;
  return uiScaleAutoValue();
}

export function checkDisplayChange() {
  const signature = displaySignature();
  if (signature === uiScaleSignature) return;
  uiScaleSignature = signature;
  applyUiScale(scaleForCurrentDisplay());
}

function setUiScale(scale, { auto = false } = {}) {
  const clamped = Math.min(3, Math.max(0.5, scale));
  uiScaleAuto = auto;
  persistUiScalePref(auto ? null : clamped);
  applyUiScale(clamped);
}

function stepUiScale(direction) {
  const next =
    direction > 0
      ? UI_SCALE_STEPS.find((step) => step > uiScaleValue + 0.001)
      : [...UI_SCALE_STEPS].reverse().find((step) => step < uiScaleValue - 0.001);
  if (next != null && next !== uiScaleValue) setUiScale(next);
}

function renderUiScaleWidget() {
  if (!uiScaleToggleEl) return;
  // Icon-only chip by request: the percentage lives in the tooltip + dropdown.
  const pct = `${Math.round(uiScaleValue * 100)}%`;
  uiScaleToggleEl.title = `Display zoom — ${pct}${uiScaleAuto ? " (auto)" : ""}`;
  if (!uiScaleDropdownEl.hidden) renderUiScaleDropdown();
}

// A fixed template (core/html.js): a repaint updates the values in place, so
// a focused −/+/Auto button stays the focused node across a step.
function renderUiScaleDropdown() {
  const autoValue = uiScaleAutoValue();
  render(html`
    <div class="chip-dropdown-header"><span>Display zoom</span></div>
    <div class="ui-scale-row">
      <button class="ui-scale-step" type="button" data-scale-step="-1" aria-label="Zoom out">−</button>
      <span class="ui-scale-value">${Math.round(uiScaleValue * 100)}%</span>
      <button class="ui-scale-step" type="button" data-scale-step="1" aria-label="Zoom in">+</button>
      <button class="ui-scale-auto${uiScaleAuto ? " active" : ""}" type="button" data-scale-auto="1">
        Auto · ${Math.round(autoValue * 100)}%
      </button>
    </div>
    <p class="ui-scale-note">Remembered for this display (${uiScaleSignature}).</p>
  `, uiScaleDropdownEl);
}

function closeUiScaleDropdown() {
  uiScaleDropdownEl.hidden = true;
  uiScaleToggleEl.setAttribute("aria-expanded", "false");
  uiScaleWidgetEl.classList.remove("open");
}

export function initUiScale() {
  uiScaleSignature = displaySignature();
  applyUiScale(scaleForCurrentDisplay());
  // Re-armed one-shot: fires when the window lands on a display with a
  // different devicePixelRatio (also on browser-zoom changes — those keep the
  // signature stable, so checkDisplayChange no-ops).
  const armDprWatch = () => {
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    mq.addEventListener(
      "change",
      () => {
        checkDisplayChange();
        armDprWatch();
      },
      { once: true },
    );
  };
  armDprWatch();
  // Same-dPR display moves don't fire the media query — a slow poll catches
  // the screen.width/height flip. It rests while the tab is hidden and checks
  // once on return (a move made meanwhile).
  everyWhileVisible(checkDisplayChange, 2000);
}

uiScaleToggleEl.addEventListener("click", () => {
  const willOpen = uiScaleDropdownEl.hidden;
  if (!willOpen) {
    closeUiScaleDropdown();
    return;
  }
  renderUiScaleDropdown();
  uiScaleDropdownEl.hidden = false;
  uiScaleToggleEl.setAttribute("aria-expanded", "true");
  uiScaleWidgetEl.classList.add("open");
});

uiScaleDropdownEl.addEventListener("click", (event) => {
  const step = event.target.closest("[data-scale-step]");
  if (step) {
    stepUiScale(Number(step.dataset.scaleStep));
    renderUiScaleDropdown();
    return;
  }
  if (event.target.closest("[data-scale-auto]")) {
    setUiScale(uiScaleAutoValue(), { auto: true });
    renderUiScaleDropdown();
  }
});

document.addEventListener("pointerdown", (event) => {
  if (uiScaleDropdownEl.hidden) return;
  if (event.target.closest("#uiScaleWidget")) return;
  closeUiScaleDropdown();
});
