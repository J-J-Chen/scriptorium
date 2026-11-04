// @ts-check
// core/state.js — the shared mutable singletons.
// The page state lives in slices (core/store.js, 4.30): read a field as
// <slice>.get().<field>, write it with <slice>.set({...}). Each field's owner
// module and the writes budgeted from outside it are in
// scripts/fixtures/fe-slice-writes.json (probe-fe-layering (s)).
// terminalViews / toolFrames / fileViews are runtime Maps shared by reference.

import { createSlice } from "./store.js";

// Which window is focused and where the windows sit.
export const layoutSlice = createSlice("layoutSlice", {
  // "reader" | "list": the window pool or the workspace list has the keys.
  focus: "reader",
  vimMode: "normal",
  // The focused window in the master+stack pool. type is "terminal" | "file"
  // (or null when the active workspace has no windows yet).
  activeWindow: { type: null, terminalId: null, fileId: null },
  activeWindowByGroup: {},
  // `masterWindow` is which window owns the large master slot; everything
  // else renders in the stack.
  masterWindow: { type: null, terminalId: null, fileId: null },
  // Device-local master selection per workspace. Workspace items define the
  // stable base order, while this records which of them the user promoted into
  // the large left pane so a reload does not fall back to item order.
  masterWindowByWorkspace: {},
  poppedWindow: null,
  terminalLayouts: {},
  terminalOrders: {},
  // Persisted (device-local) scroll position per file-window id — survives both
  // workspace switches and page reloads. Written by filewindow.js.
  fileScrollTops: {},
  leftBarWidth: null,
});

// The workspaces, which one is open, and the switcher's own state.
export const workspaceSlice = createSlice("workspaceSlice", {
  workspaces: [],
  hiddenWorkspaceKeys: [],
  activeWorkspaceKey: null,
  selectedWorkspaceIndex: 0,
  // The workspace whose title is an input (a double-click rename), or null.
  editingWorkspaceKey: null,
  // File-picker windows: the document windows opened from a picked file (one per
  // workspace `file` item in server mode; ephemeral otherwise). Each:
  // { id, path, name, category }.
  fileWindows: [],
  workspaceListCollapsed: false,
  // The server's /api/config answer; app.js sets it at boot.
  config: null,
});

// The options every shared/wake-when.js parseWhen call passes: the server's day
// start (/api/config.dayStartHour); 4 until the config arrives or from an older
// server that sends none.
export function whenOptions() {
  return { dayStartHour: workspaceSlice.get().config?.dayStartHour ?? 4 };
}

// The terminals: the server's inventory, the open workspace's windows, and
// their activity.
export const terminalsSlice = createSlice("terminalsSlice", {
  // The open workspace's terminals, in window order.
  terminals: [],
  activeTerminalGroupKey: null,
  // Every terminal the server knows.
  allTerminals: [],
  terminalActivities: {},
  terminalStatesById: {},
  acknowledgedTerminalActivities: {},
  terminalActivityBaselineComplete: false,
});

// Keyboard chords, the file picker's place and the requests console.
export const overlaysSlice = createSlice("overlaysSlice", {
  // The `,` leader is armed (search.js clears it after a second).
  leader: false,
  pendingG: false,
  // The file picker keeps its own working state module-locally; only the
  // last-browsed cwd is shared here.
  pickerCwd: null,
  requestsOpen: false,
  requestsSelectedId: null,
  requestsComposing: false,
  // A page opened since boot handed off to the plugins (app.js): a restore a
  // plugin's activate would do then (the requests console's) yields to it, as
  // that page would have closed the one boot restored.
  viewOpenedSinceBoot: false,
});

export const toolFrames = new Map();

export const terminalViews = new Map();

// File-window views: id -> { wrapper, bodyEl, ... }. Same shared-Map pattern as
// terminalViews; populated by filewindow.js, read by the window manager.
export const fileViews = new Map();
