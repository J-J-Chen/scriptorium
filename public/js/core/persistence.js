// @ts-check
// core/persistence.js — localStorage hydrate/persist of the device-local
// slice of `state`, plus the status-bar setter. Debounced like the server's
// terminals.json. (Composition will move to the server under the workspaces
// re-rooting; only placement stays here.)

import { STORAGE_KEY } from "./constants.js";
import { layoutSlice, workspaceSlice, overlaysSlice } from "./state.js";
import { statusEl } from "./dom.js";
import {
  normalizeFileScrollTops,
  normalizeTerminalLayouts,
  normalizeTerminalOrders,
  normalizeWindowRefsByWorkspace,
} from "./util.js";

export function setStatus(message) {
  statusEl.textContent = message;
}

// What the user must SEE. `#status` stays hidden: it also carries neutral text
// (the `,` leader hint, picker counts, "Copied …") that must stay quiet. So an
// error or notice also goes out as a window event, and notifications/toasts.js
// turns it into a toast (core may not import notifications/: probe-fe-layering).
// `message` is a string or an Error; `title` heads the toast.
export function reportError(message, { title = "" } = {}) {
  announce("app:error", message, title);
}

export function reportNotice(message, { title = "" } = {}) {
  announce("app:notice", message, title);
}

function announce(type, message, title) {
  const raw = message instanceof Error ? message.message : message;
  const text = String(raw ?? "").trim() || (type === "app:error" ? "Something went wrong." : "");
  if (!text) return;
  setStatus(text);
  window.dispatchEvent(new CustomEvent(type, { detail: { message: text, title: String(title || "") } }));
}

export function loadPersistedState() {
  // Parse inside the try, set after it: a set re-renders its subscribers (the
  // workspace tree), and a render's throw must not read as a corrupt save.
  let restored;
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    if (!parsed || typeof parsed !== "object") return;

    restored = {
      focus: parsed.focus === "list" ? "list" : "reader",
      terminalLayouts: normalizeTerminalLayouts(parsed.terminalLayouts),
      terminalOrders: normalizeTerminalOrders(parsed.terminalOrders),
      fileScrollTops: normalizeFileScrollTops(parsed.fileScrollTops),
      masterWindowByWorkspace: normalizeWindowRefsByWorkspace(parsed.masterWindowByWorkspace),
      // Which window holds focus is placement too: without it a refresh dropped
      // back to "first terminal" (window.js restoreActiveWindowForGroup), so the
      // window you were working in lost focus to the master pane on every reload.
      activeWindowByGroup: normalizeWindowRefsByWorkspace(parsed.activeWindowByGroup),
      leftBarWidth: Number.isFinite(parsed.leftBarWidth) ? parsed.leftBarWidth : null,
      selectedWorkspaceIndex: Number.isFinite(parsed.selectedWorkspaceIndex)
        ? parsed.selectedWorkspaceIndex
        : 0,
      hiddenWorkspaceKeys: Array.isArray(parsed.hiddenWorkspaceKeys)
        ? parsed.hiddenWorkspaceKeys.filter((key) => typeof key === "string")
        : [],
      activeWorkspaceKey: typeof parsed.activeWorkspaceKey === "string" ? parsed.activeWorkspaceKey : null,
      workspaceListCollapsed: Boolean(parsed.workspaceListCollapsed),
      requestsOpen: Boolean(parsed.requestsOpen),
      requestsSelectedId: typeof parsed.requestsSelectedId === "string" ? parsed.requestsSelectedId : null,
      requestsComposing: Boolean(parsed.requestsComposing),
    };
  } catch {
    localStorage.removeItem(STORAGE_KEY);
    return;
  }
  layoutSlice.set({
    focus: restored.focus,
    terminalLayouts: restored.terminalLayouts,
    terminalOrders: restored.terminalOrders,
    fileScrollTops: restored.fileScrollTops,
    masterWindowByWorkspace: restored.masterWindowByWorkspace,
    activeWindowByGroup: restored.activeWindowByGroup,
    leftBarWidth: restored.leftBarWidth,
  });
  workspaceSlice.set({
    selectedWorkspaceIndex: restored.selectedWorkspaceIndex,
    hiddenWorkspaceKeys: restored.hiddenWorkspaceKeys,
    activeWorkspaceKey: restored.activeWorkspaceKey,
    workspaceListCollapsed: restored.workspaceListCollapsed,
  });
  overlaysSlice.set({
    requestsOpen: restored.requestsOpen,
    requestsSelectedId: restored.requestsSelectedId,
    requestsComposing: restored.requestsComposing,
  });
}

let saveTimer = null;

export function saveStateSoon() {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveStateNow, 80);
}

function saveStateNow() {
  const payload = {
    focus: layoutSlice.get().focus,
    selectedWorkspaceIndex: workspaceSlice.get().selectedWorkspaceIndex,
    terminalLayouts: layoutSlice.get().terminalLayouts,
    terminalOrders: layoutSlice.get().terminalOrders,
    fileScrollTops: layoutSlice.get().fileScrollTops,
    masterWindowByWorkspace: layoutSlice.get().masterWindowByWorkspace,
    activeWindowByGroup: layoutSlice.get().activeWindowByGroup,
    hiddenWorkspaceKeys: workspaceSlice.get().hiddenWorkspaceKeys,
    activeWorkspaceKey: workspaceSlice.get().activeWorkspaceKey,
    leftBarWidth: layoutSlice.get().leftBarWidth,
    workspaceListCollapsed: workspaceSlice.get().workspaceListCollapsed,
    requestsOpen: overlaysSlice.get().requestsOpen,
    requestsSelectedId: overlaysSlice.get().requestsSelectedId,
    requestsComposing: overlaysSlice.get().requestsComposing,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
}
