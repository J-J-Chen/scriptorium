// reviews-pool.js — the Reviews page's own master+stack pool of review session
// terminals, keyed by runId. It is NOT the workspace window manager: it never
// imports terminals.js / layout.js / window.js (probe-fe-layering rule h), owns
// its windows outright and only ever changes their GRID PLACEMENT — a window is
// never reparented, so an attached xterm keeps its DOM, focus and WebSocket.
//
// Up to MAX_WINDOWS views stay attached (most recently used); opening a fifth
// detaches the least recently used one (its session keeps running server-side).
// Windows that are not on screen — the page is hidden, or another window is
// maximized — are COVERED: painting and local fits pause while every byte is
// still parsed and acknowledged, so revealing them is instant.
import { attachReviewTerminal } from "./pr-review-terminal.js";

const MAX_WINDOWS = 4;

// createReviewsPool(host, hooks) → the pool API.
// hooks.renderHeader(headEl, runId, {focused, maximized}) paints a window header
// (the page owns its content); onWindowFocus(runId) fires on a pointer press
// outside the terminal body; onEscape(runId) is the xterm's plain Escape;
// getMode() → "normal" | "insert"; onTerminalFocusChange(runId, focused) mirrors
// the xterm's DOM focus; onFocusLost(runId) fires when a window holding focus is
// detached or hidden. The empty pool shows the line the page sets (setEmptyText).
export function createReviewsPool(host, {
  renderHeader = () => {},
  onWindowFocus = () => {},
  onEscape = () => {},
  getMode = () => "normal",
  onTerminalFocusChange = () => {},
  onFocusLost = () => {},
} = {}) {
  const entries = new Map(); // runId → entry
  let order = []; // grid order: [0] is the master
  let visible = false;
  let maximizedRunId = null;
  let focusedRunId = null;
  let useClock = 0;

  const emptyEl = document.createElement("div");
  emptyEl.className = "reviews-pool-empty";
  emptyEl.hidden = true;
  host.append(emptyEl);

  function holdsFocus(entry) {
    return Boolean(entry && entry.el.contains(document.activeElement));
  }

  function attachView(entry) {
    entry.view = attachReviewTerminal(entry.bodyEl, entry.terminalId, {
      onStatus: (text) => {
        entry.statusEl.textContent = text || "";
        entry.statusEl.hidden = !text;
      },
      onEscape: () => onEscape(entry.runId),
      getMode,
      onFocusChange: (focused) => onTerminalFocusChange(entry.runId, focused),
    });
  }

  function createEntry(runId, terminalId) {
    const el = document.createElement("section");
    el.className = "reviews-window";
    el.dataset.runId = runId;
    const headEl = document.createElement("header");
    headEl.className = "reviews-window-head";
    const termEl = document.createElement("div");
    termEl.className = "reviews-term";
    const bodyEl = document.createElement("div");
    bodyEl.className = "reviews-term-body";
    const statusEl = document.createElement("div");
    statusEl.className = "reviews-term-status";
    statusEl.hidden = true;
    statusEl.setAttribute("role", "status");
    termEl.append(bodyEl, statusEl);
    el.append(headEl, termEl);
    const entry = { runId, terminalId, el, headEl, termEl, bodyEl, statusEl, view: null, used: ++useClock };
    // A press on the header or frame focuses the window (Normal mode); a press
    // inside the terminal body focuses the xterm itself (Insert, via focusin).
    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (bodyEl.contains(event.target)) return;
      if (event.target.closest("button, a, [role='menuitem']")) return;
      onWindowFocus(runId);
    });
    host.append(el);
    attachView(entry);
    return entry;
  }

  function disposeEntry(entry) {
    const hadFocus = holdsFocus(entry);
    entry.view?.dispose();
    entry.view = null;
    entry.el.remove();
    entries.delete(entry.runId);
    order = order.filter((id) => id !== entry.runId);
    if (maximizedRunId === entry.runId) maximizedRunId = null;
    if (focusedRunId === entry.runId) focusedRunId = null;
    if (hadFocus) onFocusLost(entry.runId);
  }

  function isCovered(runId) {
    return !visible || Boolean(maximizedRunId && maximizedRunId !== runId);
  }

  // Place every window in the grid, then (only after placement, so a revealed
  // view measures its final size) uncover what is on screen.
  function layout() {
    const count = order.length;
    const single = count <= 1 || Boolean(maximizedRunId);
    host.classList.toggle("is-empty", count === 0);
    host.classList.toggle("is-single", single);
    host.classList.toggle("is-maximized", Boolean(maximizedRunId));
    host.style.setProperty("--reviews-stack-rows", String(Math.max(1, count - 1)));
    emptyEl.hidden = count > 0 || !emptyEl.textContent;
    const lostFocus = [];
    order.forEach((runId, index) => {
      const entry = entries.get(runId);
      if (!entry) return;
      const hidden = Boolean(maximizedRunId && maximizedRunId !== runId);
      if (hidden && holdsFocus(entry)) lostFocus.push(runId);
      entry.el.hidden = hidden;
      entry.el.classList.toggle("is-master", index === 0 && !single);
      entry.el.classList.toggle("is-maximized", maximizedRunId === runId);
      if (single) {
        entry.el.style.gridColumn = "1 / -1";
        entry.el.style.gridRow = "1 / -1";
      } else if (index === 0) {
        entry.el.style.gridColumn = "1";
        entry.el.style.gridRow = `1 / span ${count - 1}`;
      } else {
        entry.el.style.gridColumn = "2";
        entry.el.style.gridRow = String(index);
      }
    });
    for (const entry of entries.values()) entry.view?.setCovered(isCovered(entry.runId));
    renderHeaders();
    for (const runId of lostFocus) onFocusLost(runId);
  }

  function renderHeaders() {
    for (const entry of entries.values()) {
      renderHeader(entry.headEl, entry.runId, {
        focused: focusedRunId === entry.runId,
        maximized: maximizedRunId === entry.runId,
      });
    }
  }

  function evictBeyondLimit(keepRunId) {
    while (entries.size > MAX_WINDOWS) {
      let oldest = null;
      for (const entry of entries.values()) {
        if (entry.runId === keepRunId) continue;
        if (!oldest || entry.used < oldest.used) oldest = entry;
      }
      if (!oldest) return;
      disposeEntry(oldest);
    }
  }

  // Re-attach a slot to a new terminal (restart in place): same window, same
  // position and title; the old view's socket closes, the new one replays.
  function reattach(entry, terminalId) {
    const hadFocus = holdsFocus(entry);
    entry.view?.dispose();
    entry.terminalId = terminalId;
    entry.statusEl.hidden = true;
    entry.statusEl.textContent = "";
    attachView(entry);
    entry.view.setCovered(isCovered(entry.runId));
    if (hadFocus) entry.view.focus();
  }

  return {
    // Show a run's session. {master:true} moves it to the master slot; a run
    // already in the pool otherwise keeps its place. A maximized OTHER window is
    // restored so the shown one is actually on screen.
    show(runId, terminalId, { master = false } = {}) {
      if (!runId || !terminalId) return;
      let entry = entries.get(runId);
      if (!entry) {
        entry = createEntry(runId, terminalId);
        entries.set(runId, entry);
        order = master ? [runId, ...order] : [...order, runId];
      } else {
        if (entry.terminalId !== terminalId) reattach(entry, terminalId);
        if (master && order[0] !== runId) order = [runId, ...order.filter((id) => id !== runId)];
      }
      entry.used = ++useClock;
      if (maximizedRunId && maximizedRunId !== runId) maximizedRunId = null;
      evictBeyondLimit(runId);
      layout();
    },
    // Reconcile with the live runs (runId → terminalId): a run that is no longer
    // live (closed / gone) loses its window; a restarted one re-attaches in place.
    // Never ADDS a window — the pool shows only what the user opened.
    sync(liveTerminals) {
      let changed = false;
      for (const entry of [...entries.values()]) {
        const terminalId = liveTerminals.get(entry.runId);
        if (!terminalId) {
          disposeEntry(entry);
          changed = true;
        } else if (terminalId !== entry.terminalId) {
          reattach(entry, terminalId);
        }
      }
      if (changed) layout();
      else renderHeaders();
    },
    remove(runId) {
      const entry = entries.get(runId);
      if (!entry) return;
      disposeEntry(entry);
      layout();
    },
    renderHeaders,
    // The line an empty pool shows; "" shows nothing.
    setEmptyText(text) {
      emptyEl.textContent = String(text || "");
      emptyEl.hidden = order.length > 0 || !emptyEl.textContent;
    },
    setVisible(next) {
      visible = Boolean(next);
      layout();
    },
    maximize(runId) {
      if (!entries.has(runId)) return;
      maximizedRunId = runId;
      layout();
    },
    restore() {
      if (!maximizedRunId) return;
      maximizedRunId = null;
      layout();
    },
    maximizedRunId: () => maximizedRunId,
    setFocused(runId) {
      const next = entries.has(runId) ? runId : null;
      if (next === focusedRunId) return;
      focusedRunId = next;
      for (const entry of entries.values()) entry.el.classList.toggle("is-focused", entry.runId === focusedRunId);
      if (next) entries.get(next).used = ++useClock;
      renderHeaders();
    },
    focusTerminal(runId) {
      const entry = entries.get(runId);
      if (!entry || entry.el.hidden) return false;
      entry.view?.focus();
      return true;
    },
    blurTerminal(runId) {
      entries.get(runId)?.view?.blur();
    },
    fit() {
      for (const entry of entries.values()) if (!isCovered(entry.runId)) entry.view?.fit();
    },
    has: (runId) => entries.has(runId),
    runIds: () => [...order],
    masterRunId: () => order[0] || null,
    isShown: (runId) => entries.has(runId) && !isCovered(runId),
    windowEl: (runId) => entries.get(runId)?.el || null,
    headEl: (runId) => entries.get(runId)?.headEl || null,
  };
}
