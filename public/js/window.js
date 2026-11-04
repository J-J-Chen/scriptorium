// window.js — the active-window state machine: which pane (reader vs a
// terminal) holds focus, vim mode, focus list/reader/workspace, window pop-out,
// per-group focus restore, terminal input helpers, and reader/active-window
// scrolling + pin/close.

import { layoutSlice, workspaceSlice, terminalsSlice, terminalViews, fileViews } from "./core/state.js";
import { buildTerminalOscColors } from "./core/constants.js";
import { setStatus, reportError, saveStateSoon } from "./core/persistence.js";
import { keyboardSinkEl, workspaceTreeEl, windowPopBackdropEl } from "./core/dom.js";
import { sidebarWorkspaces } from "./model/workspaces.js";
import { fitTerminalView, applyTerminalMouseMode, fitAllTerminals, syncTerminalRenderVisibility, scrollTerminalView, scrollTerminalViewTo, closeTerminal } from "./terminals.js";
import { activeReportGroupKey, renderWindows } from "./layout.js";
import { selectWorkspaceByKey, closeFileWindow } from "./workspace.js";
import { on } from "./core/bus.js";

// A file window's controls (filewindow.js, below this module) reach the window
// manager through core/bus.js.
on("window:activate", ({ ref, options }) => setActiveWindow(ref, options));
on("window:promote-or-swap", ({ ref }) => promoteOrSwapWindow(ref));
on("window:close", ({ ref }) => closeWindowRef(ref));
on("window:pop-in", () => {
  clearWindowPopOut();
  focusWorkspace();
});

export function moveList(delta) {
  const workspaces = sidebarWorkspaces();
  if (!workspaces.length) return;

  workspaceSlice.set({ selectedWorkspaceIndex: Math.max(
    0,
    Math.min(workspaces.length - 1, workspaceSlice.get().selectedWorkspaceIndex + delta),
  ) });
  saveStateSoon();
}

// gg/G on the workspace list: jump the selection to the first/last workspace,
// the list peer of moveList (kept consistent with the g/G jumps everywhere else).
export function jumpList(where) {
  const workspaces = sidebarWorkspaces();
  if (!workspaces.length) return;
  workspaceSlice.set({ selectedWorkspaceIndex: where === "top" ? 0 : workspaces.length - 1 });
  saveStateSoon();
}

export function selectedWorkspace() {
  return sidebarWorkspaces()[workspaceSlice.get().selectedWorkspaceIndex] || null;
}

export function focusList() {
  layoutSlice.set({ focus: "list" });
  layoutSlice.set({ vimMode: "normal" });
  if (workspaceSlice.get().activeWorkspaceKey) {
    selectWorkspaceByKey(workspaceSlice.get().activeWorkspaceKey);
  }
  updateWindowFocusIndicators();
  keyboardSinkEl.focus();
  setStatus("Workspace list");
  saveStateSoon();
}

export function focusWorkspace() {
  layoutSlice.set({ focus: "reader" });
  updateWindowFocusIndicators();

  const terminalView = terminalViewForActiveWindow();
  if (layoutSlice.get().vimMode === "edit" && terminalView) {
    terminalView.terminal.focus();
  } else {
    keyboardSinkEl.focus();
  }

  setModeStatus();
  saveStateSoon();
}

function vimModeLabel() {
  return layoutSlice.get().vimMode === "edit" ? "EDIT" : "NORMAL";
}

function activeWindowLabel() {
  if (layoutSlice.get().activeWindow.type === "terminal") return "Terminal";
  if (layoutSlice.get().activeWindow.type === "file") return "File";
  return "Workspace";
}

function setModeStatus() {
  setStatus(`${vimModeLabel()} - ${activeWindowLabel()}`);
}

export function terminalViewForActiveWindow() {
  if (layoutSlice.get().activeWindow.type !== "terminal") return null;
  return terminalViews.get(layoutSlice.get().activeWindow.terminalId) || null;
}

export function sendTerminalInput(view, data, { ephemeral = false } = {}) {
  if (view?.socket?.readyState !== WebSocket.OPEN) return false;
  // A hibernated terminal (5.22) has no shell: nothing is typed into it, and
  // only its Restore or the Enter terminals.js consumes wakes it. A
  // host-blocked one (5.12) refuses input on the server: nothing is sent.
  if (view.hibernated || view.hostBlocked) return false;
  // Mouse-motion reports are point-in-time samples, not an ordered input
  // stream. If the browser socket is already backed up, a newer sample will
  // supersede this one; queueing it only makes the TUI process stale hover
  // positions after a reconnect. Keystrokes, buttons, wheel and paste never
  // take this path and remain ordered.
  if (ephemeral && view.socket.bufferedAmount > 0) return false;
  view.socket.send(JSON.stringify({ type: "input", data, ...(ephemeral ? { ephemeral: 1 } : {}) }));
  return true;
}

export function sendTerminalKey(view, key) {
  if (view?.socket?.readyState !== WebSocket.OPEN) return false;
  if (view.hibernated || view.hostBlocked) return false;
  view.socket.send(JSON.stringify({ type: "key", key }));
  return true;
}

export async function copyTerminalSelection(view) {
  const selection = view?.terminal?.getSelection?.() || "";
  if (!selection) return false;

  await navigator.clipboard.writeText(selection);
  setStatus("Copied terminal selection");
  return true;
}

export function sendEscapeToActiveTerminal() {
  const view = terminalViewForActiveWindow();
  if (!view) return false;
  return sendTerminalInput(view, "\x1b");
}

export function installTerminalColorQueryHandlers(view) {
  if (!view?.terminal?.parser) return;

  for (const identifier of Object.keys(buildTerminalOscColors())) {
    view.terminal.parser.registerOscHandler(Number(identifier), (data) => {
      if (data.trim() !== "?") return false;
      // Replayed color queries are historical, just like DA1. Consume them
      // without replying to the live process (or falling through to xterm).
      if (view.disposed || view.suppressDataForwarding) return true;
      // The colour the terminal paints NOW (a theme change re-sets it).
      const color = buildTerminalOscColors(view.terminal.options.theme)[identifier];
      return sendTerminalInput(view, `\x1b]${identifier};${color}\x1b\\`);
    });
  }
}

// --- Generic window pool (master + stack) -----------------------------------
// Every window — each picked-file window, each terminal — is a peer in one
// ordered pool. The FIRST is the master (large, left); the rest are the stack
// (right). Any window can be promoted/swapped into master and closed.
// Refs are { type:"file"|"terminal", terminalId, fileId }.

// All windows in a stable base order (file windows, then terminals) —
// `masterWindowRef`/`stackWindowRefs` derive the actual layout from this +
// layoutSlice.masterWindow.
function allWindowRefs() {
  const refs = [];
  for (const fw of workspaceSlice.get().fileWindows) {
    if (fileViews.has(fw.id)) refs.push({ type: "file", terminalId: null, fileId: fw.id });
  }
  for (const terminal of terminalsSlice.get().terminals) {
    if (terminalViews.has(terminal.id)) {
      refs.push({ type: "terminal", terminalId: terminal.id, fileId: null });
    }
  }
  return refs;
}

function windowExists(ref) {
  if (!ref) return false;
  if (ref.type === "file") return fileViews.has(ref.fileId);
  if (ref.type === "terminal") return terminalViews.has(ref.terminalId);
  return false;
}

export function masterWindowRef() {
  const all = allWindowRefs();
  if (!all.length) return null;
  const wanted = all.find((ref) => sameWindow(ref, layoutSlice.get().masterWindow));
  return wanted || all[0];
}

export function stackWindowRefs() {
  const master = masterWindowRef();
  return allWindowRefs().filter((ref) => !sameWindow(ref, master));
}

export function windowElementFor(ref) {
  if (!ref) return null;
  if (ref.type === "file") return fileViews.get(ref.fileId)?.wrapper || null;
  if (ref.type === "terminal") return terminalViews.get(ref.terminalId)?.wrapper || null;
  return null;
}

function isMasterWindow(ref) {
  return sameWindow(ref, masterWindowRef());
}

// Keep layoutSlice.masterWindow pointing at a live window (a closed/disposed master
// falls back to the first remaining window, else an empty ref).
export function reconcileMasterWindow() {
  if (windowExists(layoutSlice.get().masterWindow) && sameWindow(masterWindowRef(), layoutSlice.get().masterWindow)) {
    return;
  }
  const all = allWindowRefs();
  setMasterWindow(all[0] || { type: null, terminalId: null, fileId: null });
}

function activeWindowEntries() {
  const master = masterWindowRef();
  const stack = stackWindowRefs();
  return master ? [master, ...stack] : stack;
}

function sameWindow(left, right) {
  return (
    left?.type === right?.type &&
    (left?.terminalId ?? null) === (right?.terminalId ?? null) &&
    (left?.fileId ?? null) === (right?.fileId ?? null)
  );
}

function normalizedMasterWindow(ref) {
  if (ref?.type === "file" && ref.fileId) {
    return { type: "file", terminalId: null, fileId: ref.fileId };
  }
  if (ref?.type === "terminal" && ref.terminalId) {
    return { type: "terminal", terminalId: ref.terminalId, fileId: null };
  }
  return { type: null, terminalId: null, fileId: null };
}

// Workspace composition is server-authoritative, but pane placement is a
// device-local preference. Item order alone cannot represent a promoted file:
// on reload it would put the first item back into the left/master pane.
export function setMasterWindow(ref) {
  const next = normalizedMasterWindow(ref);
  layoutSlice.set({ masterWindow: next });

  const workspaceKey = activeReportGroupKey();
  if (workspaceKey) {
    if (next.type) layoutSlice.get().masterWindowByWorkspace[workspaceKey] = { ...next };
    else delete layoutSlice.get().masterWindowByWorkspace[workspaceKey];
    saveStateSoon();
  }
  return next;
}

// Restore before renderWindows creates views for this workspace. The ref can be
// temporarily non-live here (terminal views are loaded asynchronously), so do
// not reconcile it until the normal render pass has built the current pool.
export function restoreMasterWindowForGroup(groupKey = activeReportGroupKey()) {
  const saved = groupKey ? layoutSlice.get().masterWindowByWorkspace[groupKey] : null;
  layoutSlice.set({ masterWindow: normalizedMasterWindow(saved) });
}

// Promote a stack window to master (the old master drops to the stack top); or,
// if `ref` is already the master, swap it with the top of the stack. The single
// handler behind every window's ⇄ button.
export function promoteOrSwapWindow(ref) {
  const stack = stackWindowRefs();
  if (isMasterWindow(ref)) {
    if (!stack.length) {
      setStatus("No other window to swap with");
      return;
    }
    setMasterWindow(stack[0]);
  } else {
    setMasterWindow(ref);
  }
  renderWindows();
  setActiveWindow(layoutSlice.get().masterWindow, { mode: "normal" });
  setStatus("Swapped window position");
}

// Reveal ONE specific terminal — the "take me to that agent" primitive.
//
// Callers like the WAKE hot lane hold a terminal id, not a placement. Opening the
// owning workspace is NOT enough: openWorkspace ends in restoreActiveWindowForGroup,
// which deliberately restores that workspace's OWN remembered window (last-active
// -> current -> first terminal). So a hot row for the 2nd terminal of a workspace
// used to land on whichever sibling you happened to leave selected — right only by
// coincidence, which is what made the hot->terminal mapping look intermittent.
//
// Targeting is focus, NOT placement: the workspace's master + stack order is the
// user's layout and a notification/navigation gesture must not rewrite it. Scroll
// a stacked target into view; if the user is already in pop-out mode, move that
// overlay to the target just like J/K does while popped, preserving the underlying
// layout and the viewing mode. Returns false when the terminal has no live view,
// so the caller can say so instead of failing mute.
export function revealTerminalWindow(terminalId) {
  const view = terminalId ? terminalViews.get(terminalId) : null;
  if (!view) return false;
  const ref = { type: "terminal", terminalId };
  const keepPopped = Boolean(layoutSlice.get().poppedWindow);
  setActiveWindow(ref, { mode: "normal" });
  if (keepPopped) setWindowPopOut(ref);
  else if (!isMasterWindow(ref)) {
    view.wrapper.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return true;
}

// Close any window. detach != delete: closing a file window removes only the
// view + its workspace item; closing a terminal routes through closeTerminal
// (which DELETEs the pty + detaches the item).
export function closeWindowRef(ref) {
  if (!ref) return;
  clearWindowPopOut({ refit: false });
  // closeTerminal owns its own teardown + focus handoff (DELETE pty + detach
  // item + dispose view + re-focus); don't double-handle it.
  if (ref.type === "terminal") {
    // A refused close (a read-only terminal's 409) surfaces as a toast.
    closeTerminal(ref.terminalId).catch((error) => reportError(error, { title: "Couldn't close the terminal" }));
    return;
  }
  if (ref.type === "file") {
    closeFileWindow(ref.fileId); // removes view + workspace item, then renderWindows
  }
  const next = masterWindowRef();
  if (next) setActiveWindow(next, { mode: "normal" });
  else {
    layoutSlice.set({ activeWindow: { type: null, terminalId: null, fileId: null } });
    updateWindowFocusIndicators();
  }
  setStatus("Closed file");
  saveStateSoon();
}

// Like the master ref, the focused window is a per-workspace device-local
// preference — and it PERSISTS (core/persistence.js). A page refresh that dropped
// it fell through to "first terminal" below, yanking focus to the master pane out
// from under whichever window you were actually working in.
function rememberActiveWindowForGroup(groupKey = activeReportGroupKey()) {
  if (groupKey == null) return;

  if (layoutSlice.get().activeWindow.type) {
    layoutSlice.get().activeWindowByGroup[groupKey] = {
      type: layoutSlice.get().activeWindow.type,
      terminalId: layoutSlice.get().activeWindow.terminalId,
      fileId: layoutSlice.get().activeWindow.fileId,
    };
  } else {
    // An empty ref carries no signal (restore below skips it either way); dropping
    // it keeps the in-memory map identical to the persisted one.
    delete layoutSlice.get().activeWindowByGroup[groupKey];
  }
  saveStateSoon();
}

export function restoreActiveWindowForGroup(groupKey = activeReportGroupKey()) {
  if (groupKey == null) return;

  // Both window types restore: a focused file window used to fall through here to
  // the first terminal, the same way a refresh did.
  const savedWindow = layoutSlice.get().activeWindowByGroup[groupKey];
  if (windowExists(savedWindow)) {
    setActiveWindow(savedWindow, {
      mode: layoutSlice.get().vimMode === "edit" ? "edit" : "normal",
    });
    return;
  }

  if (
    layoutSlice.get().activeWindow.type === "terminal" &&
    terminalViews.has(layoutSlice.get().activeWindow.terminalId)
  ) {
    setActiveWindow(layoutSlice.get().activeWindow, { focus: false });
    return;
  }

  const firstTerminal = terminalsSlice.get().terminals.find((terminal) =>
    terminalViews.has(terminal.id),
  );
  if (firstTerminal) {
    setActiveWindow(
      { type: "terminal", terminalId: firstTerminal.id },
      { mode: "normal", focus: false },
    );
    return;
  }

  setActiveWindow(masterWindowRef() || { type: null, terminalId: null, fileId: null }, {
    mode: "normal",
    focus: false,
  });
}

export function setVimMode(mode) {
  layoutSlice.set({ vimMode: mode === "edit" ? "edit" : "normal" });

  const terminalView = terminalViewForActiveWindow();
  if (layoutSlice.get().vimMode === "edit" && terminalView) {
    terminalView.terminal.focus();
  } else {
    terminalView?.terminal.blur?.();
    keyboardSinkEl.focus();
  }

  updateWindowFocusIndicators();
  setModeStatus();
}

export function setActiveWindow(windowRef, options = {}) {
  // Leaving the list re-renders the tree (its subscription) without the
  // focused ring and selection; activating a window never re-renders it.
  if (layoutSlice.get().focus !== "reader") layoutSlice.set({ focus: "reader" });
  let nextWindow;
  if (windowRef?.type === "terminal" && terminalViews.has(windowRef.terminalId)) {
    nextWindow = { type: "terminal", terminalId: windowRef.terminalId, fileId: null };
  } else if (windowRef?.type === "file" && fileViews.has(windowRef.fileId)) {
    nextWindow = { type: "file", terminalId: null, fileId: windowRef.fileId };
  } else {
    nextWindow = { type: null, terminalId: null, fileId: null };
  }
  layoutSlice.set({ activeWindow: nextWindow });
  rememberActiveWindowForGroup();

  if (options.mode) {
    setVimMode(options.mode);
  } else {
    updateWindowFocusIndicators();
    if (options.focus !== false) {
      if (layoutSlice.get().vimMode === "edit" && layoutSlice.get().activeWindow.type === "terminal") {
        terminalViewForActiveWindow()?.terminal.focus();
      } else {
        keyboardSinkEl.focus();
      }
    }
    setModeStatus();
  }
}

export function updateWindowFocusIndicators() {
  const workspaceFocused = layoutSlice.get().focus !== "list";
  document.body.classList.toggle("vim-edit-mode", layoutSlice.get().vimMode === "edit");
  document.body.classList.toggle("vim-normal-mode", layoutSlice.get().vimMode !== "edit");
  document.body.classList.toggle("workspace-window-focused", workspaceFocused);

  for (const view of terminalViews.values()) {
    const focused =
      workspaceFocused &&
      layoutSlice.get().activeWindow.type === "terminal" &&
      layoutSlice.get().activeWindow.terminalId === view.sessionId;
    view.wrapper.classList.toggle("window-focused", focused);
    view.wrapper.classList.toggle(
      "window-editing",
      focused && layoutSlice.get().vimMode === "edit",
    );
    // Hand the mouse to the agent only in the focused terminal while editing;
    // otherwise force NONE so the wheel scrolls and drag selects natively.
    applyTerminalMouseMode(view);
  }

  for (const view of fileViews.values()) {
    view.wrapper.classList.toggle(
      "window-focused",
      workspaceFocused && layoutSlice.get().activeWindow.type === "file" && layoutSlice.get().activeWindow.fileId === view.fileId,
    );
  }

  announceActiveWindow();
}

// Surfaces OUTSIDE the window pool follow the active window too — the WAKE hot
// strip rings the loop whose terminal you're currently on, and it lives in the
// left pane, not in a window. A DOM event rather than a call: window.js sits
// below those modules in the graph, and a one-way notification shouldn't buy
// another ESM cycle. Deduped by ref, because updateWindowFocusIndicators also
// runs on every re-render and only a real move is news.
let announcedWindowKey = null;
function announceActiveWindow() {
  const { type, terminalId, fileId } = layoutSlice.get().activeWindow;
  const key = type ? `${type}:${terminalId || fileId || ""}` : "";
  if (key === announcedWindowKey) return;
  announcedWindowKey = key;
  window.dispatchEvent(
    new CustomEvent("window:active-changed", {
      detail: { window: { type, terminalId, fileId } },
    }),
  );
}

export function switchActiveWindow(delta) {
  const entries = activeWindowEntries();
  if (!entries.length) return;

  const currentIndex = entries.findIndex((entry) => sameWindow(entry, layoutSlice.get().activeWindow));
  const baseIndex = currentIndex >= 0 ? currentIndex : 0;
  const nextIndex = (baseIndex + delta + entries.length) % entries.length;
  setActiveWindow(entries[nextIndex], { mode: "normal" });
  // While a window is popped out, J/K moves the pop-out to follow the newly
  // active window so the popped (centered, overlaid) window is always the
  // active one — otherwise the active window would be hidden behind the
  // backdrop and unreachable.
  if (layoutSlice.get().poppedWindow) {
    setWindowPopOut(entries[nextIndex]);
  }
}

// The "pop-out" view lifts the focused window (the reader pane or a terminal)
// into a centered, overlaid modal — like the core-flow iframe — by promoting
// its existing element to position: fixed (see .window-popped in css/overlays.css).
// The element stays in the DOM where it lives, so xterm state, scroll, and
// sockets are untouched; only its layout changes.
function popOutElementFor(windowRef) {
  if (!windowRef) return null;
  if (windowRef.type === "terminal") {
    return terminalViews.get(windowRef.terminalId)?.wrapper || null;
  }
  if (windowRef.type === "file") {
    return fileViews.get(windowRef.fileId)?.wrapper || null;
  }
  return null;
}

function fileBodyForActiveWindow() {
  if (layoutSlice.get().activeWindow.type !== "file") return null;
  return fileViews.get(layoutSlice.get().activeWindow.fileId)?.bodyEl || null;
}

function setWindowPopOut(windowRef) {
  const element = popOutElementFor(windowRef);
  if (!element) return false;

  const previousPopped = layoutSlice.get().poppedWindow;

  // Demote any previously popped element (covers switching the pop between
  // windows without an intervening restore).
  document.querySelectorAll(".window-popped").forEach((node) => {
    if (node !== element) node.classList.remove("window-popped");
  });

  // If the pop moved off a different terminal (e.g. J/K while maximized), that
  // terminal just shrank back to its stacked size — refit it too.
  if (
    previousPopped?.type === "terminal" &&
    previousPopped.terminalId !== windowRef.terminalId
  ) {
    const previousView = terminalViews.get(previousPopped.terminalId);
    if (previousView) refitTerminalAfterResize(previousView);
  }

  element.classList.add("window-popped");
  windowPopBackdropEl.hidden = false;
  document.body.classList.add("has-popped-window");
  // Reset every close button first so only the popped terminal (set below) is
  // in restore mode — covers moving the pop between windows with J/K.
  for (const view of terminalViews.values()) {
    setTerminalCloseButtonMode(view, "close");
  }
  layoutSlice.set({ poppedWindow: {
    type: windowRef.type === "terminal" ? "terminal" : "file",
    terminalId: windowRef.type === "terminal" ? windowRef.terminalId : null,
    fileId: windowRef.type === "file" ? windowRef.fileId : null,
  } });
  syncTerminalRenderVisibility();

  // The terminal grew to the overlay's size — refit so the pty matches and
  // xterm reflows its full buffer to the new geometry.
  if (layoutSlice.get().poppedWindow.type === "terminal") {
    const view = terminalViews.get(layoutSlice.get().poppedWindow.terminalId);
    if (view) {
      // While maximized the X restores rather than closes; reflect that in the
      // button so its tooltip doesn't read "Close terminal".
      setTerminalCloseButtonMode(view, "restore");
      refitTerminalAfterResize(view);
    }
  }
  return true;
}

// Refit the terminal to its new size after the layout settles (one frame).
// xterm reflows its complete buffer natively on resize, so — unlike the old
// tmux backend, which had to reconnect for a fresh capture-pane snapshot — no
// reconnect/resync is needed.
function refitTerminalAfterResize(view) {
  if (!view) return;
  window.requestAnimationFrame(() => {
    if (view.disposed) return;
    fitTerminalView(view);
  });
}

function setTerminalCloseButtonMode(view, mode) {
  if (!view?.closeButton) return;
  const restore = mode === "restore";
  const label = restore ? "Restore window" : "Close terminal";
  view.closeButton.title = label;
  view.closeButton.setAttribute("aria-label", label);
  view.closeButton.classList.toggle("terminal-close-restore", restore);
}

export function clearWindowPopOut({ refit = true } = {}) {
  const wasPopped = Boolean(layoutSlice.get().poppedWindow);
  const poppedTerminalId =
    layoutSlice.get().poppedWindow?.type === "terminal" ? layoutSlice.get().poppedWindow.terminalId : null;
  document
    .querySelectorAll(".window-popped")
    .forEach((node) => node.classList.remove("window-popped"));
  // Restore the close button back to its normal "close" behavior/tooltip.
  for (const view of terminalViews.values()) {
    setTerminalCloseButtonMode(view, "close");
  }
  windowPopBackdropEl.hidden = true;
  document.body.classList.remove("has-popped-window");
  layoutSlice.set({ poppedWindow: null });
  syncTerminalRenderVisibility({ refit });
  // Terminals reflow back to their stacked sizes; refit so the ptys follow.
  // refit:false is used by teardown paths (workspace switch, dispose) that
  // re-render terminals anyway, so skip the resync there.
  if (wasPopped && refit) {
    window.requestAnimationFrame(() => fitAllTerminals());
    if (poppedTerminalId != null) {
      // Refit the un-maximized terminal so xterm reflows back to the stacked
      // width.
      const view = terminalViews.get(poppedTerminalId);
      if (view) refitTerminalAfterResize(view);
    }
  }
}

export function toggleWindowPopOut() {
  if (layoutSlice.get().focus === "list") return false;
  if (layoutSlice.get().poppedWindow) {
    clearWindowPopOut();
    setStatus("Window restored");
    return true;
  }
  if (!popOutElementFor(layoutSlice.get().activeWindow)) {
    setStatus("No window to pop out");
    return false;
  }
  setWindowPopOut(layoutSlice.get().activeWindow);
  // Stay in NORMAL mode on pop-out (per request) — popping a terminal must not
  // silently drop you into the agent's input. setVimMode("normal") focuses the
  // keyboard sink, so normal-mode keys reach the popped window immediately and
  // any stale edit-mode-but-blurred state is un-stuck (the "agent multi-choice
  // unresponsive after pop-out" bug); press `i` to type into the terminal.
  if (layoutSlice.get().activeWindow.type === "terminal" && terminalViewForActiveWindow()) {
    setVimMode("normal");
  }
  setStatus("Window popped out");
  return true;
}

export function isListFocused() {
  return (
    layoutSlice.get().focus === "list" || workspaceTreeEl.contains(document.activeElement)
  );
}

export function scrollActiveWindow(direction) {
  if (layoutSlice.get().activeWindow.type === "terminal") {
    const view = terminalViewForActiveWindow();
    if (scrollTerminalView(view, direction)) return;
  }

  const fileBody = fileBodyForActiveWindow();
  if (fileBody) {
    const amount = Math.max(80, Math.floor(fileBody.clientHeight * 0.18));
    fileBody.scrollBy({ top: amount * direction, behavior: "smooth" });
  }
}

export function pageActiveWindow(direction) {
  if (layoutSlice.get().activeWindow.type === "terminal") {
    const view = terminalViewForActiveWindow();
    if (view) {
      const lines = Math.max(1, Math.floor(view.terminal.rows * 0.55));
      scrollTerminalView(view, direction, lines);
      return;
    }
  }

  const fileBody = fileBodyForActiveWindow();
  if (fileBody) {
    const amount = Math.max(240, Math.floor(fileBody.clientHeight * 0.55));
    fileBody.scrollBy({ top: amount * direction, behavior: "smooth" });
  }
}

export function scrollActiveWindowTo(position) {
  if (layoutSlice.get().activeWindow.type === "terminal") {
    const view = terminalViewForActiveWindow();
    if (scrollTerminalViewTo(view, position)) return;
  }

  const fileBody = fileBodyForActiveWindow();
  if (fileBody) {
    fileBody.scrollTo({
      top: position === "bottom" ? fileBody.scrollHeight : 0,
      behavior: "smooth",
    });
  }
}
