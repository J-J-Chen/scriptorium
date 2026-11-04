// @ts-check
// core/constants.js — app-wide constants (tab keys, theme, timings).
// No dependencies; imported by everything.

export const TAB_KEYS = "asdfghjkl;".split("");

export const APP_VERSION = "terminal-baseline-render-restore-20260605";

export const STORAGE_KEY = "report-viewer-state-v1";

export const TERMINAL_KEY_SCROLL_LINES = 3;

export const TOAST_MS = 5000;

// Coalesce rapid finishes for the in-app toast (mirrors the server's
// REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS): hold a "Work completed" toast this
// long; a new turn (running/idle) within the window cancels it, so a multi-phase
// run toasts once it has settled, not at every phase boundary.
export const AGENT_FINISH_TOAST_DEBOUNCE_MS = 8000;

export const NOTIFICATION_STACK_MAX = 5;

// The terminal inventory poll an older server gets (no /api/config
// eventsSocket); with the events socket the inventory is pushed, and this
// slower poll runs only while that socket is down (terminals.js).
export const TERMINAL_ACTIVITY_POLL_MS = 1500;
export const TERMINAL_INVENTORY_FALLBACK_POLL_MS = 5000;

// The terminal palette is DERIVED from the central CSS custom properties in
// css/tokens.css :root (Catppuccin Mocha; the light theme's block overrides them),
// so swapping schemes is a single edit there. xterm can't read CSS vars, so we
// resolve the live computed values at terminal creation and on a theme change.
// The maps below are the only place the palette's structure (xterm key →
// palette var, OSC id → xterm key) lives — to recolor, edit :root, not here.
const TERMINAL_THEME_VARS = {
  background: "--base",
  foreground: "--text",
  cursor: "--yellow",
  cursorAccent: "--base",
  selectionBackground: "--surface-1",
  black: "--terminal-black",
  brightBlack: "--terminal-bright-black",
  red: "--red",
  brightRed: "--red",
  green: "--green",
  brightGreen: "--green",
  yellow: "--yellow",
  brightYellow: "--yellow",
  blue: "--blue",
  brightBlue: "--blue",
  magenta: "--mauve",
  brightMagenta: "--pink",
  cyan: "--teal",
  brightCyan: "--teal",
  white: "--terminal-white",
  brightWhite: "--terminal-bright-white",
};

// OSC 10/11/12 = default foreground / background / cursor: the theme keys a
// colour query answers with.
const TERMINAL_OSC_KEYS = {
  10: "foreground",
  11: "background",
  12: "cursor",
};

function readPalette(varMap) {
  const root = getComputedStyle(document.documentElement);
  const out = {};
  for (const [key, varName] of Object.entries(varMap)) {
    out[key] = root.getPropertyValue(varName).trim();
  }
  return out;
}

// "#rrggbb" → "rgb:rrrr/gggg/bbbb" (xterm's doubled-byte OSC color-reply form).
function hexToOscRgb(hex) {
  const h = hex.replace(/^#/, "");
  const rr = h.slice(0, 2);
  const gg = h.slice(2, 4);
  const bb = h.slice(4, 6);
  return `rgb:${rr}${rr}/${gg}${gg}/${bb}${bb}`;
}

export function buildTerminalTheme() {
  return readPalette(TERMINAL_THEME_VARS);
}

// The OSC 10/11/12 replies for `theme`, a terminal's own (`term.options.theme`,
// which app.js and pr-review-terminal.js re-set on a theme change): read when
// the query arrives, never cached, so a program started after Settings →
// Display picks its palette for what the terminal paints now. A key the theme
// lacks falls back to the live palette.
export function buildTerminalOscColors(theme = null) {
  let live = null;
  const out = {};
  for (const [id, key] of Object.entries(TERMINAL_OSC_KEYS)) {
    out[id] = hexToOscRgb(theme?.[key] || (live ??= buildTerminalTheme())[key]);
  }
  return out;
}
