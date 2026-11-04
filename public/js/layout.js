// layout.js — the master+stack WINDOW MANAGER: renderWindows (the one reconciler
// that places every terminal + file window as peers in the master region and the
// stack), the per-workspace layout/order model, the drag-resize + left-bar
// handlers, and makeRenamableTitle (the inline window-title editor shared by the
// terminal and file headers). Moved from terminals.js in the 2026-09 refactor
// (refactor-history.md) so terminals.js is the pty/xterm view and layout.js
// owns placement.
//
// layout ⇄ terminals is an intentional ESM cycle (like workspace ⇄ terminals ⇄
// window): every cross-call here is a function invoked at runtime, never at
// module-eval, so the direct cyclic imports are correct (smoke-proven).

import { layoutSlice, workspaceSlice, terminalsSlice, terminalViews, fileViews } from "./core/state.js";
import { reportError, saveStateSoon } from "./core/persistence.js";
import {
  windowLayoutEl,
  layoutSplitterEl,
  leftBarSplitterEl,
  terminalWindowsEl,
  workspaceEl,
  masterRegionEl,
  emptyWorkspaceEl,
} from "./core/dom.js";
import { clamp } from "./core/util.js";
import { uiScaleValue } from "./uiscale.js";
import { activeWorkspace } from "./model/workspaces.js";
import { wsRenameItem } from "./channel.js";
import {
  setActiveWindow,
  revealTerminalWindow,
  updateWindowFocusIndicators,
  masterWindowRef,
  stackWindowRefs,
  windowElementFor,
  reconcileMasterWindow,
} from "./window.js";
import { syncServerWorkspaces } from "./workspace.js";
import { createFileView, disposeFileView, fileBasename } from "./filewindow.js";
import {
  createTerminalView,
  disposeTerminalView,
  terminalTitle,
  updateAgentSessionDisplay,
  fitTerminalView,
  fitAllTerminals,
} from "./terminals.js";

let activeDrag = null;

// Make a window-header title inline-editable: double-click swaps it for an
// <input>; Enter or a real click-away commits via onCommit(value), Escape
// cancels. Empty commits clear the override (the store trims to "" -> derived
// title). Mirrors the workspace-title rename (workspace.js) but self-contained
// so the terminal + file headers share one implementation.
//
// It deliberately does NOT commit on `blur`: a stack window is re-appended by
// renderWindows on every render (the master path is move-guarded, the stack is
// not), and a reparent blurs a focused descendant. Committing there would end
// the edit on any background delta/socket message. Instead a real user
// pointerdown outside the input commits (a reflow fires no pointerdown), and
// renderWindows re-focuses an in-progress edit it blurred (see its focus-restore).
// getInitialValue supplies the raw editable name. It MUST return the undecorated
// override, not the rendered title: a terminal's rendered title carries derived
// decoration (" - exited", or transient "disconnected"/"reconnecting") that must
// never be seeded into — and then persisted as — the custom name (it would bake
// in + compound the status suffix). Terminals pass the raw map value; files omit
// it because their titleEl.textContent IS the undecorated fw.name.
export function makeRenamableTitle(titleEl, { onCommit, getInitialValue }) {
  titleEl.classList.add("renamable-window-title");
  if (!titleEl.title) titleEl.title = "Double-click to rename";
  titleEl.addEventListener("dblclick", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (titleEl.dataset.editing === "1") return;
    titleEl.dataset.editing = "1";

    const input = document.createElement("input");
    input.className = "window-title-input";
    input.value = getInitialValue ? getInitialValue() : titleEl.textContent || "";
    input.setAttribute("aria-label", "Window title");

    let done = false;
    const onOutside = (e) => {
      if (!input.contains(e.target)) finish(false);
    };
    function finish(cancel) {
      if (done) return;
      done = true;
      document.removeEventListener("pointerdown", onOutside, true);
      const value = input.value;
      // A reflow only reparents the input (still connected); a disposed window
      // (workspace switch / close mid-edit) detaches it — don't commit a stale
      // edit into whatever item happens to match by then.
      const stillMounted = input.isConnected;
      if (stillMounted) input.replaceWith(titleEl);
      titleEl.dataset.editing = "";
      if (!cancel && stillMounted) onCommit(value);
    }
    const stop = (e) => e.stopPropagation();
    input.addEventListener("pointerdown", stop);
    input.addEventListener("mousedown", stop);
    input.addEventListener("click", stop);
    input.addEventListener("keyup", stop);
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        finish(false);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish(true);
      }
    });
    titleEl.replaceWith(input);
    document.addEventListener("pointerdown", onOutside, true);
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

function renameFileWindow(fileId, rawTitle) {
  const title = String(rawTitle || "").trim();
  const workspace = activeWorkspace();
  if (!workspace?.isServer) return;
  // The reconcile uses the workspace item id as the file-window id.
  const item = (workspace.items || []).find((it) => it.id === fileId);
  if (!item) return;
  const fw = workspaceSlice.get().fileWindows.find((f) => f.id === fileId);
  if (fw) fw.name = title || fileBasename(fw.path);
  renderWindows();
  wsRenameItem(workspace.key, fileId, title).catch((error) => {
    reportError(error, { title: "Couldn't rename the window" });
    syncServerWorkspaces();
  });
}

export function activeReportGroupKey() {
  return workspaceSlice.get().activeWorkspaceKey;
}

function terminalLayoutKey() {
  return terminalsSlice.get().activeTerminalGroupKey || workspaceSlice.get().activeWorkspaceKey || "";
}

function terminalOrderForWorkspace(key = terminalLayoutKey()) {
  if (!key) return [];
  if (!Array.isArray(layoutSlice.get().terminalOrders[key])) {
    layoutSlice.get().terminalOrders[key] = [];
  }
  return layoutSlice.get().terminalOrders[key];
}

export function orderTerminalsForWorkspace(terminals, key = terminalLayoutKey()) {
  if (!key) return terminals;

  const terminalIds = new Set(terminals.map((terminal) => terminal.id));
  const orderedIds = [];
  for (const id of terminalOrderForWorkspace(key)) {
    if (terminalIds.has(id) && !orderedIds.includes(id)) {
      orderedIds.push(id);
    }
  }
  for (const terminal of terminals) {
    if (!orderedIds.includes(terminal.id)) {
      orderedIds.push(terminal.id);
    }
  }
  layoutSlice.get().terminalOrders[key] = orderedIds;

  const order = new Map(orderedIds.map((id, index) => [id, index]));
  return [...terminals].sort((left, right) => order.get(left.id) - order.get(right.id));
}

export function moveTerminalInStack(id, direction) {
  const currentIndex = terminalsSlice.get().terminals.findIndex((terminal) => terminal.id === id);
  if (currentIndex < 0) return false;

  const targetIndex = currentIndex + Math.sign(direction);
  if (targetIndex < 0 || targetIndex >= terminalsSlice.get().terminals.length) return false;

  const nextTerminals = [...terminalsSlice.get().terminals];
  [nextTerminals[currentIndex], nextTerminals[targetIndex]] = [
    nextTerminals[targetIndex],
    nextTerminals[currentIndex],
  ];
  terminalsSlice.set({ terminals: nextTerminals });
  layoutSlice.get().terminalOrders[terminalLayoutKey()] = nextTerminals.map((terminal) => terminal.id);
  renderWindows();
  setActiveWindow({ type: "terminal", terminalId: id }, { focus: false });
  fitAllTerminals();
  saveStateSoon();
  return true;
}

// Place a just-forked terminal right after its source (the Fork button,
// terminals.js) and, with `focus`, move focus to it. Idempotent: when the fork
// is already in the order (a reopen appended it at the end before the server's
// 201 arrived), it moves, never doubles. The master stays put: the fork goes
// AFTER the source, so the first window and an explicit master are untouched.
// The shown order changes only while `workspaceKey`'s terminals are the ones
// loaded on screen; otherwise (the user left mid-request, or openWorkspace is
// still fetching them and terminalsSlice.terminals is empty) only that workspace's
// stored order changes, which its next load honors, and nothing on screen
// moves. -> true = placed on screen (and focused with `focus`), false = stored.
export function placeTerminalAfter(terminal, sourceId, { workspaceKey = terminalLayoutKey(), focus = true } = {}) {
  if (!terminal?.id || !workspaceKey) return false;
  const after = (ids) => {
    const next = ids.filter((id) => id !== terminal.id);
    const at = next.indexOf(sourceId);
    next.splice(at < 0 ? next.length : at + 1, 0, terminal.id);
    return next;
  };
  if (workspaceSlice.get().activeWorkspaceKey !== workspaceKey || terminalsSlice.get().activeTerminalGroupKey !== workspaceKey) {
    layoutSlice.get().terminalOrders[workspaceKey] = after(terminalOrderForWorkspace(workspaceKey));
    saveStateSoon();
    return false;
  }
  const byId = new Map(terminalsSlice.get().terminals.map((t) => [t.id, t]));
  byId.set(terminal.id, byId.get(terminal.id) || terminal);
  const ids = after(terminalsSlice.get().terminals.map((t) => t.id));
  terminalsSlice.set({ terminals: ids.map((id) => byId.get(id)) });
  layoutSlice.get().terminalOrders[workspaceKey] = ids;
  renderWindows();
  // An explicit user action, so moving the keyboard is the point here: normal
  // mode on the fork (a popped-out window hands the pop-out to it, a stacked
  // fork scrolls into view). The caller passes focus:false when the user has
  // moved on since the click (renderWindows alone never moves focus).
  if (focus) revealTerminalWindow(terminal.id);
  fitAllTerminals();
  saveStateSoon();
  return true;
}

export function terminalLayoutForWorkspace(key = terminalLayoutKey(), { create = false } = {}) {
  if (!key) return null;
  if (!layoutSlice.get().terminalLayouts[key] && create) {
    layoutSlice.get().terminalLayouts[key] = {
      masterWidth: "",
      manuallySized: false,
      heights: {},
    };
  }
  return layoutSlice.get().terminalLayouts[key] || null;
}

function terminalLayoutHasCurrentHeights(layout) {
  if (!layout?.manuallySized || terminalsSlice.get().terminals.length < 2) return false;
  return terminalsSlice.get().terminals.every((terminal) => Number.isFinite(layout.heights?.[terminal.id]));
}

function setTerminalLayoutHeights(layout, heights) {
  if (!layout) return;
  layout.manuallySized = true;
  layout.heights = {};
  for (const [terminalId, height] of heights) {
    const rounded = Math.round(Number(height));
    if (terminalId && Number.isFinite(rounded) && rounded >= 80) {
      layout.heights[terminalId] = rounded;
    }
  }
}

export function startLayoutResize(event) {
  if (!windowLayoutEl.classList.contains("has-terminals")) return;

  event.preventDefault();
  activeDrag = {
    type: "layout",
    workspaceKey: terminalLayoutKey(),
  };
  layoutSplitterEl.classList.add("dragging");
  document.body.classList.add("resizing-layout");
  layoutSplitterEl.setPointerCapture?.(event.pointerId);
}

// The workspace-list ("left bar") width is a single global setting shared by
// every workspace (unlike the per-workspace master/terminal sizing), persisted
// via layoutSlice.leftBarWidth and applied as a CSS var on the .workspace grid.
export function applyLeftBarWidth() {
  if (Number.isFinite(layoutSlice.get().leftBarWidth)) {
    workspaceEl.style.setProperty("--left-bar-width", `${layoutSlice.get().leftBarWidth}px`);
  } else {
    workspaceEl.style.removeProperty("--left-bar-width");
  }
}

export function startLeftBarResize(event) {
  event.preventDefault();
  activeDrag = { type: "left-bar" };
  leftBarSplitterEl.classList.add("dragging");
  document.body.classList.add("resizing-layout");
  leftBarSplitterEl.setPointerCapture?.(event.pointerId);
}

export function startTerminalResize(event, terminalId) {
  const view = terminalViews.get(terminalId);
  const terminalIndex = terminalsSlice.get().terminals.findIndex((terminal) => terminal.id === terminalId);
  const nextSession = terminalsSlice.get().terminals[terminalIndex + 1];
  const nextView = nextSession ? terminalViews.get(nextSession.id) : null;
  if (!view || !nextView) return;

  event.preventDefault();
  // gBCR heights are viewport px; --terminal-window-height takes layout px.
  const measuredHeights = [...terminalViews.values()].map((terminalView) => [
    terminalView.sessionId,
    terminalView.wrapper.getBoundingClientRect().height / uiScaleValue,
  ]);
  const layout = terminalLayoutForWorkspace(terminalLayoutKey(), { create: true });
  setTerminalLayoutHeights(layout, measuredHeights);
  terminalWindowsEl.classList.add("terminal-windows-manual");
  for (const terminalView of terminalViews.values()) {
    const height = layout.heights[terminalView.sessionId];
    terminalView.wrapper.style.setProperty(
      "--terminal-window-height",
      `${height}px`,
    );
  }
  activeDrag = {
    type: "terminal",
    workspaceKey: terminalLayoutKey(),
    terminalId,
    nextTerminalId: nextSession.id,
    startY: event.clientY,
    startHeight: view.wrapper.getBoundingClientRect().height / uiScaleValue,
    startNextHeight: nextView.wrapper.getBoundingClientRect().height / uiScaleValue,
  };
  view.resizer.classList.add("dragging");
  document.body.classList.add("resizing-terminal");
  view.resizer.setPointerCapture?.(event.pointerId);
}

export function handleDragMove(event) {
  if (!activeDrag) return;

  if (activeDrag.type === "left-bar") {
    // Pointer coords and rects are viewport px; the widths we write are layout
    // px — divide by the UI scale when crossing (same below).
    const rect = workspaceEl.getBoundingClientRect();
    // Keep the list usable and leave room for the reader/terminals.
    const width = clamp(
      (event.clientX - rect.left) / uiScaleValue,
      200,
      rect.width / uiScaleValue - 460,
    );
    layoutSlice.set({ leftBarWidth: Math.round(width) });
    applyLeftBarWidth();
    fitAllTerminals();
    return;
  }

  if (activeDrag.type === "layout") {
    const rect = windowLayoutEl.getBoundingClientRect();
    const width = clamp(
      (event.clientX - rect.left) / uiScaleValue,
      420,
      rect.width / uiScaleValue - 280,
    );
    const masterWidth = `${Math.round(width)}px`;
    const layout = terminalLayoutForWorkspace(activeDrag.workspaceKey, { create: true });
    layout.masterWidth = masterWidth;
    windowLayoutEl.style.setProperty("--master-window-width", masterWidth);
    fitAllTerminals();
    return;
  }

  if (activeDrag.type === "terminal") {
    const view = terminalViews.get(activeDrag.terminalId);
    const nextView = terminalViews.get(activeDrag.nextTerminalId);
    if (!view || !nextView) return;

    const minHeight = 160;
    const rawDelta = (event.clientY - activeDrag.startY) / uiScaleValue;
    const delta = clamp(
      rawDelta,
      minHeight - activeDrag.startHeight,
      activeDrag.startNextHeight - minHeight,
    );
    const height = activeDrag.startHeight + delta;
    const nextHeight = activeDrag.startNextHeight - delta;
    const layout = terminalLayoutForWorkspace(activeDrag.workspaceKey, { create: true });
    layout.manuallySized = true;
    layout.heights[activeDrag.terminalId] = Math.round(height);
    layout.heights[activeDrag.nextTerminalId] = Math.round(nextHeight);
    view.wrapper.style.setProperty("--terminal-window-height", `${height}px`);
    nextView.wrapper.style.setProperty("--terminal-window-height", `${nextHeight}px`);
    fitTerminalView(view);
    fitTerminalView(nextView);
  }
}

export function endDrag() {
  if (!activeDrag) return;

  layoutSplitterEl.classList.remove("dragging");
  leftBarSplitterEl.classList.remove("dragging");
  for (const view of terminalViews.values()) {
    view.resizer.classList.remove("dragging");
  }
  document.body.classList.remove("resizing-layout", "resizing-terminal");
  activeDrag = null;
  fitAllTerminals();
  saveStateSoon();
}

// The unified window manager. Each picked-file window and each terminal are
// peers in one master + stack layout: the master window fills the left region
// (#masterRegion), the rest stack in the right region (#terminalWindows). Any
// window can be swapped into master or closed; an empty workspace shows the
// #emptyWorkspace placeholder. Terminal internals (geometry, sockets,
// letterbox) are untouched; only WHERE a terminal's element lives changes, and
// it refits via the existing fitTerminalView path (the same move the pop-out
// already proves safe). Kept named renderWindows; callers re-render the layout.
export function renderWindows() {
  // Step 4 re-appends stack windows, and append() of a node already in the DOM
  // MOVES it — which BLURS any focused element inside (the agent's xterm helper
  // textarea). renderWindows fires on terminal spawn/close/swap, file windows,
  // and workspace deltas, so a BACKGROUND re-render would silently drop the user
  // out of their terminal mid-keystroke: the self-heal then eats the next key,
  // so arrows at a Claude multi-choice stop landing EVEN IN EDIT MODE, with the
  // user "not doing anything". Capture the focused terminal up front and restore
  // it after the reflow — renderWindows must never change which window holds the
  // keyboard. (The master path is already move-guarded; the stack is not.)
  const refocusTerminalId = (() => {
    const active = document.activeElement;
    if (!active) return null;
    for (const [id, view] of terminalViews) {
      if (view.body.contains(active)) return id;
    }
    return null;
  })();

  // Same invariant for an in-progress inline title edit: a stack reflow (step 4)
  // reparents + blurs the <input> makeRenamableTitle swapped in. That blur does
  // NOT commit (by design), so capture the focused input + caret here and refocus
  // after the reflow — the re-render stays transparent to the edit.
  const editTitleInput =
    document.activeElement?.classList?.contains("window-title-input") ? document.activeElement : null;
  const editTitleCaret = editTitleInput ? [editTitleInput.selectionStart, editTitleInput.selectionEnd] : null;

  // Same invariant for file-window scroll: step 4 re-appends every STACK element
  // (the master is move-guarded, the stack is not), and moving a scrollable node
  // zeroes its scrollTop AND fires a scroll event that DELETES the saved position
  // (saveFileScroll drops 0). So a bare renderWindows — e.g. a terminal rename —
  // would snap every stacked doc to the top. Capture each live doc's scroll here
  // and restore it after the reflow so the re-render is transparent to scroll.
  // (Views created DURING this render aren't captured; their own restoreFileScroll
  // handles first paint.)
  const fileScrollTops = new Map();
  for (const [id, view] of fileViews) {
    if (view?.bodyEl) fileScrollTops.set(id, view.bodyEl.scrollTop);
  }

  // 1. Reconcile terminal views (create/dispose) against terminalsSlice.terminals.
  const activeTerminalIds = new Set(terminalsSlice.get().terminals.map((terminal) => terminal.id));
  for (const id of [...terminalViews.keys()]) {
    if (!activeTerminalIds.has(id)) disposeTerminalView(id, { updateFocus: false });
  }
  for (const session of terminalsSlice.get().terminals) {
    if (!terminalViews.has(session.id)) createTerminalView(session);
    else {
      const view = terminalViews.get(session.id);
      const current = terminalsSlice.get().allTerminals.find((terminal) => terminal.id === session.id) || session;
      view.titleEl.textContent = terminalTitle(current);
      updateAgentSessionDisplay(view, current);
    }
  }

  // 2. Reconcile file windows (create/dispose) against workspaceSlice.fileWindows.
  const activeFileIds = new Set(workspaceSlice.get().fileWindows.map((fw) => fw.id));
  for (const id of [...fileViews.keys()]) {
    if (!activeFileIds.has(id)) disposeFileView(id);
  }
  for (const fw of workspaceSlice.get().fileWindows) {
    if (!fileViews.has(fw.id)) {
      createFileView(fw);
      const view = fileViews.get(fw.id);
      if (view?.titleEl) {
        makeRenamableTitle(view.titleEl, { onCommit: (value) => renameFileWindow(fw.id, value) });
      }
    } else {
      // Repaint the title so a rename delta (this tab or another) lands without
      // reopening the workspace — createFileView only writes it once at create.
      fileViews.get(fw.id).titleEl.textContent = fw.name;
    }
  }

  // 3. Resolve master + stack (keeps layoutSlice.masterWindow pointing at a live one).
  reconcileMasterWindow();
  const master = masterWindowRef();
  const stack = stackWindowRefs();

  // 4. Detach every terminal resizer (re-appended only between stack terminals),
  //    then place the master element in #masterRegion and the stack in order.
  for (const view of terminalViews.values()) view.resizer.remove();
  document
    .querySelectorAll(".window-layout .master-window")
    .forEach((el) => el.classList.remove("master-window"));

  const masterEl = windowElementFor(master);
  if (masterEl) {
    if (masterEl.parentElement !== masterRegionEl) masterRegionEl.append(masterEl);
    masterEl.classList.add("master-window");
  }
  // Show the empty-workspace placeholder when there's no window to fill master.
  if (emptyWorkspaceEl) emptyWorkspaceEl.hidden = Boolean(masterEl);
  for (const ref of stack) {
    const el = windowElementFor(ref);
    if (!el) continue;
    terminalWindowsEl.append(el);
    if (ref.type === "terminal") {
      const view = terminalViews.get(ref.terminalId);
      if (view?.resizer) terminalWindowsEl.append(view.resizer);
    }
  }

  // 5. The 2-column grid + splitter show whenever the stack is non-empty
  //    (.has-terminals now means "the stack has windows").
  const hasStack = stack.length > 0;
  windowLayoutEl.classList.toggle("has-terminals", hasStack);
  const layout = terminalLayoutForWorkspace();
  if (hasStack) {
    windowLayoutEl.style.setProperty("--master-window-width", layout?.masterWidth || "58%");
  } else {
    windowLayoutEl.style.removeProperty("--master-window-width");
  }

  // 6. Manual stack heights ONLY when the stack is all terminals — preserves the
  //    fragile drag-resize behavior; a mixed/document stack uses even flex.
  const stackTerminalIds = stack.filter((r) => r.type === "terminal").map((r) => r.terminalId);
  const stackAllTerminals = hasStack && stack.length === stackTerminalIds.length;
  const hasManualHeights = stackAllTerminals && terminalLayoutHasCurrentHeights(layout);
  terminalWindowsEl.classList.toggle("terminal-windows-manual", hasManualHeights);
  for (const view of terminalViews.values()) {
    if (hasManualHeights && stackTerminalIds.includes(view.sessionId) && layout.heights[view.sessionId]) {
      view.wrapper.style.setProperty("--terminal-window-height", `${layout.heights[view.sessionId]}px`);
    } else {
      view.wrapper.style.removeProperty("--terminal-window-height");
    }
  }

  // 7. Per-window controls: terminal reorder buttons (only meaningful between
  //    stack terminals), swap-button visibility everywhere.
  terminalsSlice.get().terminals.forEach((session) => {
    const view = terminalViews.get(session.id);
    if (!view) return;
    const idx = stackTerminalIds.indexOf(session.id);
    const showMove = idx >= 0 && stackTerminalIds.length > 1;
    view.moveUpButton.hidden = !showMove;
    view.moveDownButton.hidden = !showMove;
    view.moveUpButton.disabled = idx <= 0;
    view.moveDownButton.disabled = idx === stackTerminalIds.length - 1;
  });

  // 8. Refit terminals after the layout settles (xterm reflows natively).
  requestAnimationFrame(() => {
    for (const view of terminalViews.values()) fitTerminalView(view);
  });

  // Restore terminal focus if the step-4 reflow blurred it (see top of fn) — the
  // re-render must be transparent to the keyboard.
  if (refocusTerminalId && terminalViews.has(refocusTerminalId)) {
    const view = terminalViews.get(refocusTerminalId);
    if (view && !view.body.contains(document.activeElement)) view.terminal.focus();
  }
  if (editTitleInput && editTitleInput.isConnected && document.activeElement !== editTitleInput) {
    editTitleInput.focus();
    if (editTitleCaret) {
      try {
        editTitleInput.setSelectionRange(editTitleCaret[0], editTitleCaret[1]);
      } catch {
        /* selectionRange unsupported on this input state — focus alone suffices */
      }
    }
  }
  // Restore file-window scroll the step-4 reflow zeroed (see the capture above).
  for (const [id, top] of fileScrollTops) {
    const view = fileViews.get(id);
    if (view?.bodyEl && top > 0 && view.bodyEl.scrollTop !== top) view.bodyEl.scrollTop = top;
  }

  updateWindowFocusIndicators();
}
