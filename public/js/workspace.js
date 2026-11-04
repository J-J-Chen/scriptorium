// workspace.js — the workspace interaction core: the sidebar workspace switcher
// + tab strip (build/render/drag/edit/select), file windows, and the
// orchestration commands (openWorkspace, server-workspace sync, create/hide)
// that wire terminals + file windows + the switcher together. (All its deps are
// leaf/extracted modules so it has no app.js hub edges.)

import { layoutSlice, workspaceSlice, terminalsSlice, overlaysSlice, terminalViews } from "./core/state.js";
import { TAB_KEYS } from "./core/constants.js";
import { dateGroupLabel } from "./core/util.js";
import { setStatus, saveStateSoon } from "./core/persistence.js";
import { workspaceTreeEl, tabsEl, workspaceListToggleButtonEl } from "./core/dom.js";
import { on } from "./core/bus.js";
import { EXPANDER_CLOSED, EXPANDER_OPEN } from "./devicons.js";
import { workspaceTitle, canRenameWorkspace, buildServerWorkspaces, findWorkspace, activeWorkspace, visibleWorkspaces, sidebarWorkspaces, unhideWorkspace, workspaceKeyForTerminalId } from "./model/workspaces.js";
import { serverWorkspaceList, wsCreate, wsUpdate, wsReorderWorkspaces, wsAddItem, wsRemoveItem, applyOptimisticWorkspace, workspaceProjectionReady } from "./channel.js";
import { clearWindowPopOut, focusWorkspace, restoreMasterWindowForGroup, revealTerminalWindow, setActiveWindow, setMasterWindow } from "./window.js";
import { loadTerminalsForActiveWorkspace, clearTerminalViews, applyReportActivityClasses, renderTerminalSpawnButtons, refreshTerminalCustomTitles } from "./terminals.js";
import { renderWindows } from "./layout.js";
import { fileCategoryForPath, fileBasename, forgetFileScroll } from "./filewindow.js";
// openWorkspace is defined in this module (the navigation core).

// Device-local pointer to the workspace currently RENDERED in the panes. The
// server projection re-renders the switcher on every delta; we only re-open
// (reload terminals + file windows) when the active workspace actually changed,
// so an unrelated delta (another workspace renamed in another tab) never
// thrashes the panes. Repaired to null to force a (re)open.
let shownWorkspaceKey = null;

// Monotonic navigation token. openWorkspace AWAITs mid-flight (the workspace's
// terminal fetch). A workspace-channel delta can fire a competing navigation in
// that window — e.g. a stale openWorkspace for the workspace you just navigated
// AWAY from resuming AFTER the new workspace's render. Every navigation claims a
// token at entry; if a newer one claims one while this call is awaiting, this
// call's post-await render is stale and must bail — the newest navigation owns
// the panes.
let navSeq = 0;

let draggedWorkspaceKey = null;

let suppressWorkspaceTabClick = false;

export function applyWorkspaceListVisibility() {
  const collapsed = Boolean(workspaceSlice.get().workspaceListCollapsed);
  workspaceTreeEl.hidden = collapsed;
  workspaceListToggleButtonEl.textContent = collapsed ? EXPANDER_CLOSED : EXPANDER_OPEN;
  workspaceListToggleButtonEl.setAttribute("aria-expanded", String(!collapsed));
  workspaceListToggleButtonEl.setAttribute(
    "aria-label",
    collapsed ? "Show workspaces" : "Hide workspaces",
  );
  workspaceListToggleButtonEl.title = collapsed ? "Show workspaces" : "Hide workspaces";

  // A persisted list focus cannot remain meaningful while its tree is hidden.
  // Use the normal focus transition so window rings and terminal mouse mode are
  // refreshed too, then restore the toggle's DOM focus for keyboard users.
  if (collapsed && layoutSlice.get().focus === "list") {
    const restoreToggleFocus = document.activeElement === workspaceListToggleButtonEl;
    focusWorkspace();
    if (restoreToggleFocus) workspaceListToggleButtonEl.focus();
  }
}

export function toggleWorkspaceList() {
  workspaceSlice.set({ workspaceListCollapsed: !workspaceSlice.get().workspaceListCollapsed });
  applyWorkspaceListVisibility();
  saveStateSoon();
  setStatus(workspaceSlice.get().workspaceListCollapsed ? "Workspace list hidden" : "Workspace list shown");
}

function renameWorkspace(workspace, title) {
  const name = String(title || "").trim() || "[NEW]";
  if (!workspace?.isServer) return false;

  // Optimistic: paint the new name now, command the server, roll back to server
  // truth if the POST is unacked. The reconciling delta is a no-op.
  workspace.title = name;
  touchWorkspaces();
  renderTabs();
  wsUpdate(workspace.key, { name }).catch((error) => {
    setStatus(error.message);
    syncServerWorkspaces();
  });
  setStatus("Workspace renamed");
  return true;
}

// Apply a workspace-config patch (name / tickets / autoOpenReports) to a server
// workspace: optimistic local apply + repaint, command the server, roll back to
// server truth if the POST is unacked. Single entry point for the config popup;
// the reconciling delta is a no-op on success. Returns the wsUpdate promise.
export function updateWorkspaceConfig(key, patch = {}) {
  const workspace = findWorkspace(key);
  if (!workspace?.isServer) return Promise.resolve();
  const body = {};
  if (typeof patch.name === "string") {
    workspace.title = patch.name.trim() || "[NEW]";
    body.name = workspace.title;
  }
  if (Array.isArray(patch.tickets)) {
    workspace.tickets = patch.tickets;
    body.tickets = patch.tickets;
  }
  if (typeof patch.autoOpenReports === "boolean") {
    workspace.autoOpenReports = patch.autoOpenReports;
    body.autoOpenReports = patch.autoOpenReports;
  }
  if (typeof patch.baseTerminalDir === "string") {
    workspace.baseTerminalDir = patch.baseTerminalDir;
    body.baseTerminalDir = patch.baseTerminalDir;
  }
  touchWorkspaces();
  renderTabs();
  renderTerminalSpawnButtons(); // tickets may have changed -> repaint per-ticket buttons
  return wsUpdate(key, body).catch((error) => {
    setStatus(error.message);
    syncServerWorkspaces();
  });
}

function startEditingWorkspaceTitle(workspace) {
  if (!canRenameWorkspace(workspace)) return;
  workspaceSlice.set({ editingWorkspaceKey: workspace.key });
  renderTabs();
  requestAnimationFrame(() => {
    const selector = `[data-workspace-title-input="${CSS.escape(workspace.key)}"]`;
    const input = document.querySelector(selector);
    input?.focus();
    input?.select?.();
  });
}

function finishEditingWorkspaceTitle(workspace, input, { cancel = false } = {}) {
  if (!canRenameWorkspace(workspace)) return;
  workspaceSlice.set({ editingWorkspaceKey: null });
  if (!cancel) {
    renameWorkspace(workspace, input?.value || "");
  } else {
    renderTabs();
  }
}

function createWorkspaceTitleElement(workspace, className) {
  if (workspace && workspaceSlice.get().editingWorkspaceKey === workspace.key && canRenameWorkspace(workspace)) {
    const input = document.createElement("input");
    input.className = `${className} workspace-title-input`;
    input.value = workspaceTitle(workspace);
    input.dataset.workspaceTitleInput = workspace.key;
    input.setAttribute("aria-label", "Workspace title");
    input.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    input.addEventListener("click", (event) => {
      event.stopPropagation();
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        finishEditingWorkspaceTitle(workspace, input);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finishEditingWorkspaceTitle(workspace, input, { cancel: true });
      }
    });
    input.addEventListener("keyup", (event) => {
      event.stopPropagation();
      // The editor lives inside the workspace's <button>. Chrome treats Space
      // keyup as button activation even though the nested input owns focus,
      // synthesizing a click on the button that reopens the workspace and
      // discards the edit. Cancel that activation after letting the input's
      // keydown/beforeinput insert the space normally.
      if (event.key === " ") event.preventDefault();
    });
    return input;
  }

  const title = document.createElement("span");
  title.className = className;
  title.textContent = workspaceTitle(workspace);
  if (canRenameWorkspace(workspace)) {
    title.classList.add("renamable-workspace-title");
    title.title = "Double-click to rename";
  }
  return title;
}

function moveWorkspaceInOrder(sourceKey, targetKey, { after = false } = {}) {
  if (!sourceKey || !targetKey || sourceKey === targetKey) return false;

  const validKeys = new Set(workspaceSlice.get().workspaces.map((workspace) => workspace.key));
  if (!validKeys.has(sourceKey) || !validKeys.has(targetKey)) return false;

  // Server owns the canonical switcher order. Compute it from the current
  // (server-ordered) list, paint optimistically, then command + reconcile.
  const current = workspaceSlice.get().workspaces.map((workspace) => workspace.key);
  const next = current.filter((key) => key !== sourceKey);
  const targetIndex = next.indexOf(targetKey);
  if (targetIndex < 0) return false;
  next.splice(targetIndex + (after ? 1 : 0), 0, sourceKey);
  const byKey = new Map(workspaceSlice.get().workspaces.map((workspace) => [workspace.key, workspace]));
  workspaceSlice.set({ workspaces: next.map((key) => byKey.get(key)).filter(Boolean) });
  selectWorkspaceByKey(workspaceSlice.get().activeWorkspaceKey);
  renderTabs();
  wsReorderWorkspaces(next).catch((error) => {
    setStatus(error.message);
    syncServerWorkspaces();
  });
  return true;
}

// The render clamps the selection, so it writes only on a real change: every
// set re-renders (core/store.js).
function normalizeSelectedWorkspaceIndex() {
  const workspaces = sidebarWorkspaces();
  const index = Math.max(0, Math.min(workspaces.length - 1, workspaceSlice.get().selectedWorkspaceIndex));
  if (index !== workspaceSlice.get().selectedWorkspaceIndex) workspaceSlice.set({ selectedWorkspaceIndex: index });
}

// A workspace object changed in place (its title or config): setting the same
// array re-renders the tree like any other write.
function touchWorkspaces() {
  workspaceSlice.set({ workspaces: workspaceSlice.get().workspaces });
}

// The sidebar tree re-renders whenever a field it draws is set, so a caller
// writes the slice and never calls it. The render reads the terminal activity
// too; terminals.js repaints those classes on its own rows.
const TREE_WORKSPACE_FIELDS = new Set(["workspaces", "hiddenWorkspaceKeys", "activeWorkspaceKey", "selectedWorkspaceIndex", "editingWorkspaceKey"]);
workspaceSlice.subscribe((keys) => {
  if (keys.some((key) => TREE_WORKSPACE_FIELDS.has(key))) renderWorkspaceTree();
});
layoutSlice.subscribe((keys) => {
  if (keys.includes("focus")) renderWorkspaceTree();
});

// The sidebar (#tree, a navigation landmark): each date group is a heading
// followed by a list of that day's workspaces, one button per list item; the
// open workspace's button says aria-current.
function renderWorkspaceTree() {
  const workspaces = sidebarWorkspaces();
  normalizeSelectedWorkspaceIndex();

  workspaceTreeEl.classList.toggle("focused", layoutSlice.get().focus === "list");
  workspaceTreeEl.replaceChildren();
  const fragment = document.createDocumentFragment();
  let lastDateGroup = null;
  let list = null;

  workspaces.forEach((workspace, index) => {
    const dateGroup = dateGroupLabel(workspace.createdAt);
    if (dateGroup !== lastDateGroup || !list) {
      const date = document.createElement("div");
      date.className = "date-group workspace-date-group";
      date.textContent = dateGroup;
      list = document.createElement("ul");
      list.className = "tree-list";
      list.setAttribute("role", "list"); // list-style: none drops it in WebKit
      list.setAttribute("aria-label", dateGroup);
      fragment.append(date, list);
      lastDateGroup = dateGroup;
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "tree-row workspace-row";
    button.dataset.workspaceIndex = String(index);
    button.dataset.workspaceKey = workspace.key;
    button.dataset.terminalGroupKey = workspace.key;
    button.title = workspace.key;
    applyReportActivityClasses(button, workspace.key);

    if (index === workspaceSlice.get().selectedWorkspaceIndex && layoutSlice.get().focus === "list") {
      button.classList.add("selected");
    }
    if (workspace.key === workspaceSlice.get().activeWorkspaceKey) {
      button.classList.add("open-file");
      button.setAttribute("aria-current", "true");
    }
    if (workspaceSlice.get().hiddenWorkspaceKeys.includes(workspace.key)) {
      button.classList.add("hidden-workspace");
    }

    if (workspace.color) button.style.setProperty("--workspace-color", workspace.color);
    const title = createWorkspaceTitleElement(workspace, "label");

    const badge = document.createElement("span");
    badge.className = "badge";
    // "L" marks a workspace with associated Linear tickets (config popup).
    badge.textContent = workspace.tickets?.length ? "L" : "";

    if (workspace.icon) {
      const icon = document.createElement("span");
      icon.className = "row-icon";
      icon.textContent = workspace.icon;
      button.append(icon, title, badge);
    } else {
      button.append(title, badge);
    }
    button.addEventListener("click", () => {
      workspaceSlice.set({ selectedWorkspaceIndex: Number(button.dataset.workspaceIndex) });
      openWorkspace(workspace.key).then(focusWorkspace);
    });
    button.addEventListener("dblclick", (event) => {
      if (!canRenameWorkspace(workspace)) return;
      event.preventDefault();
      event.stopPropagation();
      startEditingWorkspaceTitle(workspace);
    });
    const item = document.createElement("li");
    item.className = "tree-item";
    item.append(button);
    list.append(item);
  });

  workspaceTreeEl.append(fragment);
  scrollSelectedIntoView();
  saveStateSoon();
}

function clearWorkspaceTabDropState({ includeDragging = false } = {}) {
  tabsEl
    .querySelectorAll(".tab-dragging, .tab-drop-before, .tab-drop-after")
    .forEach((tab) => {
      tab.classList.remove("tab-drop-before", "tab-drop-after");
      if (includeDragging) {
        tab.classList.remove("tab-dragging");
      }
    });
}

function workspaceTabFromEvent(event) {
  return event.target.closest(".tab[data-workspace-key]");
}

function dragDropAfterTab(tab, event) {
  const rect = tab.getBoundingClientRect();
  return event.clientX > rect.left + rect.width / 2;
}

function handleWorkspaceTabDragStart(event, workspace) {
  if (
    event.target.closest(".tab-close") ||
    event.target.closest("[data-workspace-title-input]")
  ) {
    event.preventDefault();
    return;
  }

  draggedWorkspaceKey = workspace.key;
  suppressWorkspaceTabClick = false;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", workspace.key);
  event.currentTarget.classList.add("tab-dragging");
}

function handleWorkspaceTabDragOver(event) {
  const tab = workspaceTabFromEvent(event);
  if (!tab || !draggedWorkspaceKey || tab.dataset.workspaceKey === draggedWorkspaceKey) {
    return;
  }

  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  clearWorkspaceTabDropState();
  tab.classList.add(dragDropAfterTab(tab, event) ? "tab-drop-after" : "tab-drop-before");
}

function handleWorkspaceTabDrop(event) {
  const tab = workspaceTabFromEvent(event);
  if (!tab || !draggedWorkspaceKey) return;

  event.preventDefault();
  const targetKey = tab.dataset.workspaceKey;
  const after = dragDropAfterTab(tab, event);
  const moved = moveWorkspaceInOrder(draggedWorkspaceKey, targetKey, { after });
  draggedWorkspaceKey = null;
  clearWorkspaceTabDropState({ includeDragging: true });
  if (moved) {
    suppressWorkspaceTabClick = true;
    window.setTimeout(() => {
      suppressWorkspaceTabClick = false;
    }, 0);
  }
}

function handleWorkspaceTabDragEnd() {
  draggedWorkspaceKey = null;
  clearWorkspaceTabDropState({ includeDragging: true });
}

function renderTabs() {
  tabsEl.replaceChildren();
  const fragment = document.createDocumentFragment();
  const workspaces = visibleWorkspaces();

  workspaces.slice(0, TAB_KEYS.length).forEach((workspace, index) => {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "tab";
    tab.draggable = true;
    if (workspace.key === workspaceSlice.get().activeWorkspaceKey) {
      tab.classList.add("active");
    }
    tab.title = workspace.isServer ? workspace.dir || workspaceTitle(workspace) : workspace.key;
    tab.dataset.workspaceKey = workspace.key;
    tab.dataset.terminalGroupKey = workspace.key;
    if (workspace.color) tab.style.setProperty("--workspace-color", workspace.color);
    applyReportActivityClasses(tab, workspace.key);

    const tabKey = document.createElement("span");
    tabKey.className = "tab-index";
    tabKey.textContent = TAB_KEYS[index];

    const tabName = createWorkspaceTitleElement(workspace, "tab-name");

    if (workspace.icon) {
      const icon = document.createElement("span");
      icon.className = "tab-icon";
      icon.textContent = workspace.icon;
      tab.append(tabKey, icon, tabName);
    } else {
      tab.append(tabKey, tabName);
    }
    // × hides the tab (device-local) but NEVER deletes the space — it stays in
    // the store and the switcher.
    const close = document.createElement("span");
    close.className = "tab-close";
    close.textContent = "X";
    close.title = "Hide workspace";
    close.setAttribute("role", "button");
    close.setAttribute("aria-label", "Hide workspace");
    close.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      hideWorkspace(workspace.key).catch((error) => setStatus(error.message));
    });
    tab.append(close);
    tab.addEventListener("dragstart", (event) =>
      handleWorkspaceTabDragStart(event, workspace),
    );
    tab.addEventListener("dragover", handleWorkspaceTabDragOver);
    tab.addEventListener("dragleave", () => {
      tab.classList.remove("tab-drop-before", "tab-drop-after");
    });
    tab.addEventListener("drop", handleWorkspaceTabDrop);
    tab.addEventListener("dragend", handleWorkspaceTabDragEnd);
    tab.addEventListener("click", () => {
      if (suppressWorkspaceTabClick) return;
      openWorkspace(workspace.key).then(focusWorkspace);
    });
    tab.addEventListener("dblclick", (event) => {
      if (!canRenameWorkspace(workspace)) return;
      event.preventDefault();
      event.stopPropagation();
      startEditingWorkspaceTitle(workspace);
    });
    fragment.append(tab);
  });

  const newTab = document.createElement("button");
  newTab.type = "button";
  newTab.className = "tab workspace-new-tab";
  newTab.title = "New workspace";
  newTab.setAttribute("aria-label", "New workspace");
  newTab.textContent = "+";
  newTab.addEventListener("click", () =>
    createServerWorkspace().catch((error) => setStatus(error.message)),
  );
  fragment.append(newTab);

  tabsEl.append(fragment);
  saveStateSoon();
}

function scrollSelectedIntoView() {
  const selected = workspaceTreeEl.querySelector(".tree-row.selected");
  selected?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export function selectWorkspaceByKey(key) {
  const index = sidebarWorkspaces().findIndex((workspace) => workspace.key === key);
  if (index >= 0 && index !== workspaceSlice.get().selectedWorkspaceIndex) {
    workspaceSlice.set({ selectedWorkspaceIndex: index });
  }
}

// Hiding lives in hideWorkspace() below. We intentionally have NO
// delete-workspace path in the UI — a space is never destroyed from here.

// --- Server-authoritative workspace orchestration (design §8) ---------------
// The switcher is a projection of the server store. Every snapshot/delta fires
// `workspaces:changed` (channel.js); the app wires that to syncServerWorkspaces.
// We rebuild workspaceSlice.workspaces from the projection, repaint the switcher, and
// (re)open the active workspace ONLY when it actually changed — so an unrelated
// delta (a sibling renamed in another tab) repaints without thrashing the reader
// or reloading terminals.
export function syncServerWorkspaces() {
  workspaceSlice.set({ workspaces: buildServerWorkspaces(serverWorkspaceList()) });

  // Before the first snapshot the projection is empty. Repaint the (empty)
  // switcher but DON'T touch the restored activeWorkspaceKey — clobbering it to
  // workspaces[0] here is what made a page refresh jump to the first workspace
  // (boot calls this once synchronously, before the snapshot arrives). The
  // snapshot fires another sync that does the real work.
  if (!workspaceProjectionReady) {
    renderTabs();
    renderTerminalSpawnButtons();
    return;
  }

  // Repair the device-local active pointer if it points at a vanished workspace.
  if (!findWorkspace(workspaceSlice.get().activeWorkspaceKey)) {
    workspaceSlice.set({ activeWorkspaceKey: workspaceSlice.get().workspaces[0]?.key || null });
    shownWorkspaceKey = null;
  }

  selectWorkspaceByKey(workspaceSlice.get().activeWorkspaceKey);
  renderTabs();
  renderTerminalSpawnButtons();

  if (!workspaceSlice.get().activeWorkspaceKey) {
    // No workspaces at all — clear the panes to a clean empty shell.
    terminalsSlice.set({ terminals: [] });
    terminalsSlice.set({ activeTerminalGroupKey: null });
    clearTerminalViews();
    renderWindows();
    shownWorkspaceKey = null;
    return;
  }

  if (workspaceSlice.get().activeWorkspaceKey !== shownWorkspaceKey) {
    shownWorkspaceKey = workspaceSlice.get().activeWorkspaceKey;
    openWorkspace(workspaceSlice.get().activeWorkspaceKey).catch((error) => setStatus(error.message));
    return;
  }

  // The active workspace is already shown, but a delta may have changed its
  // composition (e.g. a `file` item added/removed here or in another tab, or a
  // report auto-opened by the server watcher) or a window's title (a rename in
  // this or another tab). Reconcile in place (renderWindows reconciles views by
  // id) without a full re-open.
  const termTitlesChanged = refreshTerminalCustomTitles();
  const beforeIds = new Set(workspaceSlice.get().fileWindows.map((fw) => fw.id));
  const fileChanged = reconcileFileWindowsForActiveWorkspace();
  const fresh = fileChanged ? workspaceSlice.get().fileWindows.filter((fw) => !beforeIds.has(fw.id)).pop() : null;
  if (fresh) {
    // A file item appeared in the workspace we're already viewing — surface the
    // newest one as master so a freshly-generated report pops to the foreground
    // (matches openFileWindow's contract for a picked file).
    setMasterWindow({ type: "file", fileId: fresh.id });
    renderWindows();
    // A delta is a BACKGROUND event (the server watcher, another tab): promote
    // the new window visually, but never yank the keyboard out of a terminal
    // the user is typing in — setActiveWindow(mode:"normal") blurs the xterm
    // and focuses the sink, so arrows at an agent menu stop landing
    // mid-keystroke (the renderWindows invariant: a re-render must never
    // change which element holds focus). Route by DOM focus, not the pointer.
    const typingInTerminal = [...terminalViews.values()].some((view) =>
      view.body.contains(document.activeElement),
    );
    // An inline title edit lives in a window HEADER (not a terminal body), so the
    // typingInTerminal check above misses it; setVimMode("normal") would blur the
    // edit input renderWindows just re-focused. Same invariant: a background
    // promotion must never yank the keyboard out of an in-progress edit.
    const editingTitle = document.activeElement?.classList?.contains("window-title-input");
    if (!typingInTerminal && !editingTitle) {
      setActiveWindow({ type: "file", fileId: fresh.id }, { mode: "normal" });
    }
    setStatus(fresh.name);
  } else if (fileChanged || termTitlesChanged) {
    // A file/terminal title changed (or a file window was removed) — repaint the
    // titles in place. No master promotion or focus change for a pure rename.
    renderWindows();
  }
}

// --- File windows (picked files as document windows) -------------------------
// Rebuild workspaceSlice.fileWindows from the active workspace's `file` items (server
// mode). The window manager reconciles views by id, so reusing the server item
// id keeps views stable across deltas. Returns true if the membership changed.
function reconcileFileWindowsForActiveWorkspace() {
  const workspace = activeWorkspace();
  const next = (workspace?.items || [])
    .filter((item) => item.type === "file" && item.ref?.path)
    .map((item) => ({
      id: item.id,
      path: item.ref.path,
      name: item.title || fileBasename(item.ref.path),
      category: fileCategoryForPath(item.ref.path),
    }));
  // Signature includes the display name so a title-only change (a rename here or
  // in another tab) reports changed and repaints, not just membership changes.
  const before = workspaceSlice.get().fileWindows.map((fw) => `${fw.id}:${fw.name}`).join("|");
  const after = next.map((fw) => `${fw.id}:${fw.name}`).join("|");
  workspaceSlice.set({ fileWindows: next });
  return before !== after;
}

// Open a picked file as a new window. Persisted as a workspace `file` item in
// server mode (survives reload; dedup by path); ephemeral otherwise. The new
// window becomes master so the file is immediately readable at full size.
export async function openFileWindow(absPath, options = {}) {
  if (!absPath) return;
  const name = options.name || fileBasename(absPath);
  const category = options.category || fileCategoryForPath(absPath);

  const existing = workspaceSlice.get().fileWindows.find((fw) => fw.path === absPath);
  if (existing) {
    setMasterWindow({ type: "file", fileId: existing.id });
    renderWindows();
    setActiveWindow({ type: "file", fileId: existing.id }, { mode: "normal" });
    setStatus(existing.name);
    return;
  }

  const workspace = activeWorkspace();
  if (!workspace) {
    setStatus("Open a workspace first to add a file");
    return;
  }
  // A failed add REJECTS: both callers (app.js file links, picker.js pickFile)
  // turn it into a "Couldn't open the file" error toast via reportError.
  const result = await wsAddItem(workspace.key, { type: "file", ref: { path: absPath }, title: name });
  const item = result?.item;
  if (!item?.id) throw new Error("Could not add file to workspace.");
  // Fold it in now (don't wait on the broadcast delta); reconcile is
  // idempotent on the server item id.
  if (!workspaceSlice.get().fileWindows.some((fw) => fw.id === item.id)) {
    workspaceSlice.set({ fileWindows: [...workspaceSlice.get().fileWindows, { id: item.id, path: absPath, name, category }] });
  }
  setMasterWindow({ type: "file", fileId: item.id });
  renderWindows();
  setActiveWindow({ type: "file", fileId: item.id }, { mode: "normal" });
  setStatus(name);
}

// Close a file window: drop it from state + detach its workspace item (the file
// on disk is never touched). The window manager re-points master if needed; the
// caller (window.closeWindowRef) re-focuses afterward.
export function closeFileWindow(id) {
  const fw = workspaceSlice.get().fileWindows.find((f) => f.id === id);
  workspaceSlice.set({ fileWindows: workspaceSlice.get().fileWindows.filter((f) => f.id !== id) });
  if (fw) {
    const workspace = activeWorkspace();
    const item = (workspace?.items || []).find((it) => it.type === "file" && it.id === id);
    if (item) wsRemoveItem(workspace.key, item.id).catch((error) => setStatus(error.message));
  }
  renderWindows();
  // After renderWindows disposed the view (dispose re-saves the position),
  // drop the persisted scroll entry — this id never comes back.
  forgetFileScroll(id);
}

async function createServerWorkspace() {
  const result = await wsCreate({ name: "Untitled" });
  const ws = result?.workspace;
  if (ws?.id) {
    // Fold it in now (don't wait on the broadcast delta), make it active, and let
    // syncServerWorkspaces open it. Terminals are added explicitly, not on create.
    applyOptimisticWorkspace(ws);
    workspaceSlice.set({ activeWorkspaceKey: ws.id });
    shownWorkspaceKey = null;
  }
  syncServerWorkspaces();
  // Pop the config popup so the user can name it + add tickets right away. Fired
  // as an event (app.js opens it) to avoid a workspace<->workspaceconfig import
  // cycle; only the "+" path (this fn) creates a brand-new workspace.
  if (ws?.id) window.dispatchEvent(new CustomEvent("workspace:created", { detail: { key: ws.id } }));
}

// Hide a workspace from the tab strip (device-local). It stays in the store and
// the switcher (rendered dimmed); we never delete a space from the UI. Opening
// it again from the switcher unhides it.
async function hideWorkspace(key) {
  if (!key) return;
  workspaceSlice.set({ hiddenWorkspaceKeys: [
    key,
    ...workspaceSlice.get().hiddenWorkspaceKeys.filter((item) => item !== key),
  ] });
  if (workspaceSlice.get().activeWorkspaceKey === key) {
    const next = visibleWorkspaces()[0];
    if (next) {
      await openWorkspace(next.key);
    } else {
      workspaceSlice.set({ activeWorkspaceKey: null });
      terminalsSlice.set({ terminals: [] });
      terminalsSlice.set({ activeTerminalGroupKey: null });
      clearTerminalViews();
      renderWindows();
    }
  }
  renderTabs();
  saveStateSoon();
  setStatus("Workspace hidden");
}

export async function hideActiveWorkspace() {
  const workspace = activeWorkspace();
  if (workspace) await hideWorkspace(workspace.key);
}

export async function openWorkspace(key) {
  const workspace = findWorkspace(key);
  if (!workspace) return;
  const myNav = ++navSeq;

  // A popped-out window belongs to the workspace it was opened from; switching
  // to a DIFFERENT workspace re-renders terminals, so restore the default layout
  // first. A re-open of the SAME workspace (clicking the already-active tab, or a
  // delta-driven sync re-open) must NOT dismiss a persistent pop-out.
  const switchingWorkspace = workspaceSlice.get().activeWorkspaceKey !== workspace.key;
  if (switchingWorkspace) {
    clearWindowPopOut({ refit: false });
    // Forget the file picker's last location so it re-defaults to the new
    // workspace's base terminal dir instead of staying on the old one.
    overlaysSlice.set({ pickerCwd: null });
  }

  workspaceSlice.set({ activeWorkspaceKey: workspace.key });
  // File-window promotion is per workspace and deliberately device-local. Set
  // it before the asynchronous terminal load so renderWindows can honor it as
  // soon as the current file/terminal views exist.
  restoreMasterWindowForGroup(workspace.key);
  // openWorkspace is THE path that shows a workspace, so keep the sync guard
  // (shownWorkspaceKey) accurate. Otherwise a direct tab-click switch leaves it
  // stale and the very next `workspaces:changed` delta re-opens this same
  // workspace via syncServerWorkspaces — thrashing the panes and dismissing a
  // pop-out the user just made (the "popped window randomly closes" bug).
  shownWorkspaceKey = workspace.key;
  unhideWorkspace(workspace.key);
  selectWorkspaceByKey(workspace.key);
  // Each workspace owns its own file windows; rebuild them from this workspace's
  // `file` items (renderWindows reconciles views by id).
  reconcileFileWindowsForActiveWorkspace();
  terminalsSlice.set({ terminals: [] });
  terminalsSlice.set({ activeTerminalGroupKey: null });
  renderTabs();
  renderTerminalSpawnButtons();
  await loadTerminalsForActiveWorkspace();
  // A newer navigation began during the terminal fetch — it owns the panes now.
  if (myNav !== navSeq) return;
  setStatus("Workspace");
  saveStateSoon();
}

// Visit ONE terminal: open the workspace that owns it AND select that terminal.
// Opening the workspace alone is not enough: loadTerminalsForActiveWorkspace
// restores the workspace's own remembered window, so a visit landed on whichever
// sibling you'd last looked at (and did nothing at all when the workspace was
// already open). Every gesture that names a terminal goes through here: WAKE hot
// rows / strip / y, and the agent notification clicks (in-app toast, OS push).
// revealTerminalWindow is focus, not placement: the master/stack layout stays.
// Resolves to the outcome so the caller can say why a visit fell short:
//   "revealed" | "no-workspace" | "superseded" (a newer navigation owns the
//   panes) | "closed" (no live view; the workspace is focused instead).
export async function openWorkspaceAtTerminal(terminalId) {
  const key = workspaceKeyForTerminalId(terminalId);
  if (!key) return "no-workspace";
  // A page (Messages, Plan, Inbox, Reviews, Requests, Ask Slack) paints over the
  // window pool, so a visit left underneath it looks like nothing happened. Hand
  // the screen back first: each page closes itself on a top-level-view:open that
  // names another view.
  window.dispatchEvent(new CustomEvent("top-level-view:open", { detail: { view: "workspace" } }));
  // Remember the target as the workspace's focused window BEFORE opening it, so
  // the restore lands on it directly. Restoring the old remembered window first
  // announces that sibling for a frame, which is enough to acknowledge (mark
  // read, recall the OS push) the sibling's own agent alert unseen.
  layoutSlice.get().activeWindowByGroup[key] = { type: "terminal", terminalId, fileId: null };
  await openWorkspace(key);
  // openWorkspace resolves even when its own navSeq token was superseded
  // mid-flight; a newer navigation owns the panes, so don't yank focus.
  if (workspaceSlice.get().activeWorkspaceKey !== key) return "superseded";
  if (revealTerminalWindow(terminalId)) return "revealed";
  focusWorkspace();
  return "closed";
}
// notifications/transport.js asks for a visit through core/bus.js (it sits below this module).
on("workspace:open-at-terminal", ({ terminalId }) => openWorkspaceAtTerminal(terminalId));
