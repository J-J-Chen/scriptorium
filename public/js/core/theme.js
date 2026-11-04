// @ts-check
// core/theme.js — the colour theme (phase 4 increment 4.36): "dark" (the
// default), "light" or "system", kept per browser under THEME_STORAGE_KEY
// (absent, unreadable or unknown: dark). The choice resolves to <html
// data-theme="dark|light">; css/tokens.css's `:root[data-theme="light"]` block
// overrides the palette tokens, and everything else (the xterm palette too,
// constants.js) derives from them. "system" follows prefers-color-scheme live,
// and another tab's choice (the storage event) is followed too. index.html's
// inline script applies the same resolution before first paint: keep the two
// in sync. Import-free; it touches the DOM only when called.

export const THEME_STORAGE_KEY = "report-viewer-theme-v1";
export const THEME_CHOICES = Object.freeze(["dark", "light", "system"]);
const DEFAULT_CHOICE = "dark";
const LIGHT_QUERY = "(prefers-color-scheme: light)";

const listeners = new Set();
let choice = null; // this tab's choice once known (survives a failed write)
let applied = null; // the theme last written to <html>

export function normalizeThemeChoice(value) {
  return THEME_CHOICES.includes(value) ? value : DEFAULT_CHOICE;
}

// The theme a choice shows, given whether the OS prefers light.
export function resolveTheme(value, prefersLight) {
  const normalized = normalizeThemeChoice(value);
  if (normalized !== "system") return normalized;
  return prefersLight ? "light" : "dark";
}

function storedChoice() {
  try {
    return normalizeThemeChoice(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return DEFAULT_CHOICE;
  }
}

export function readThemeChoice() {
  if (choice === null) choice = storedChoice();
  return choice;
}

function prefersLight() {
  try {
    return Boolean(window.matchMedia?.(LIGHT_QUERY).matches);
  } catch {
    return false;
  }
}

function applyTheme() {
  const theme = resolveTheme(readThemeChoice(), prefersLight());
  document.documentElement.dataset.theme = theme;
  const changed = applied !== null && applied !== theme;
  applied = theme;
  if (changed) {
    for (const listener of listeners) {
      try {
        listener(theme);
      } catch {
        // one listener's failure must not stop the others
      }
    }
  }
  return theme;
}

// Settings' choice: stored (a failed write still applies for this tab) and
// shown at once. Answers the theme it resolved to.
export function setThemeChoice(value) {
  choice = normalizeThemeChoice(value);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // private mode, quota: this tab keeps the choice anyway
  }
  return applyTheme();
}

// fn(theme) after the shown theme changes (not at boot); returns the
// unsubscribe. app.js re-themes the open terminals from it.
export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function initTheme() {
  applyTheme();
  try {
    window.matchMedia?.(LIGHT_QUERY).addEventListener?.("change", () => {
      if (readThemeChoice() === "system") applyTheme();
    });
  } catch {
    // no matchMedia: "system" stays whatever it resolved to at boot
  }
  window.addEventListener("storage", (event) => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
    choice = storedChoice();
    applyTheme();
  });
  return applied;
}
