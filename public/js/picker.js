// picker.js — the file picker: a centered floating panel (mirrors the user's
// neo-tree float + toggleterm) toggled by ,c / the 📁 button. A lazy directory
// tree (↑↓ move, → open/expand, ← collapse/up, ⏎ open); "/" enters fuzzy mode
// (a bounded recursive index of the current dir, filtered as you type). Picking
// a file opens it as a new window (workspace.openFileWindow).

import { workspaceSlice, overlaysSlice } from "./core/state.js";
import { filePickerEl, filePickerPathEl, filePickerFilterEl, filePickerListEl, pickerButtonEl, filePickerChooseDirEl, filePickerHintTextEl, filePickerOpenPathRowEl, filePickerOpenPathEl } from "./core/dom.js";
import { setStatus, reportError } from "./core/persistence.js";
import { activeWorkspace } from "./model/workspaces.js";
import { openFileWindow } from "./workspace.js";
import { focusWorkspace } from "./window.js";
import { iconFor, EXPANDER_CLOSED, EXPANDER_OPEN, UPDIR_GLYPH, FOLDER_GLYPH } from "./devicons.js";

// The visible tree: a flat list of { path, name, type, depth, expanded }, with
// expanded dirs immediately followed by their children. Module-local (rebuilt on
// show); the cwd persists across toggles in overlaysSlice.pickerCwd.
let nodes = [];
let selected = 0;
let parentAllowed = false;
// Directory-pick mode: opened from the workspace-config "Browse" button to pick a
// folder (not a file). Only dirs are listed; ⏎/click selects, → descends; the
// "Use this folder" footer button picks the current dir. onPickDir/onCancelDir
// are one-shot callbacks reset on close.
let pickMode = "file";
let onPickDir = null;
let onCancelDir = null;

const FILE_HINT = "↑↓ move · → open/expand · ← collapse/up · ⏎ open · / fuzzy · o path · esc close";
const DIR_HINT = "↑↓ move · ⏎/click select folder · → open · ← up · esc cancel";

function isDirMode() {
  return pickMode === "dir";
}

// In dir-pick mode the tree shows ONLY directories (you can't pick a file), so
// node indices stay consistent with what's rendered.
function visibleEntries(entries) {
  return isDirMode() ? (entries || []).filter((e) => e.type === "dir") : entries || [];
}

function resetDirMode() {
  pickMode = "file";
  onPickDir = null;
  onCancelDir = null;
}

function updateHint() {
  if (filePickerHintTextEl) filePickerHintTextEl.textContent = isDirMode() ? DIR_HINT : FILE_HINT;
  if (filePickerChooseDirEl) filePickerChooseDirEl.hidden = !isDirMode();
  // Open-by-path opens a file; it makes no sense when picking a directory.
  if (filePickerOpenPathRowEl) filePickerOpenPathRowEl.hidden = isDirMode();
}
// Fuzzy mode: a cached recursive file index for the current dir + the filter.
let fuzzy = false;
let fuzzyIndex = [];
let fuzzyMatches = [];

function startDir() {
  if (overlaysSlice.get().pickerCwd) return overlaysSlice.get().pickerCwd;
  const ws = activeWorkspace();
  // Default to the workspace's base terminal dir (the configured working dir),
  // then the server's default dir — so the picker doesn't open at an empty
  // auto-created workspace scratch dir. ws.dir is only a fallback when neither
  // is set.
  return (
    ws?.baseTerminalDir || workspaceSlice.get().config?.defaultDir || ws?.dir || workspaceSlice.get().config?.homeDir || ""
  );
}

async function listDir(absPath) {
  const url = `/api/files/list${absPath ? `?path=${encodeURIComponent(absPath)}` : ""}`;
  const res = await fetch(url);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Unable to list directory (${res.status}).`);
  }
  return res.json();
}

function entryToNode(entry, depth) {
  return {
    path: entry.path,
    name: entry.name,
    type: entry.type,
    category: entry.category,
    depth,
    expanded: false,
  };
}

async function loadRoot(absPath) {
  const data = await listDir(absPath);
  overlaysSlice.set({ pickerCwd: data.path });
  parentAllowed = Boolean(data.parentAllowed);
  nodes = visibleEntries(data.entries).map((entry) => entryToNode(entry, 0));
  // A ".." row to go up a directory (only when the parent is inside the wall).
  if (parentAllowed) {
    nodes.unshift({ type: "updir", name: "..", path: data.parent, depth: 0, expanded: false });
  }
  selected = 0;
}

async function expandNode(index) {
  const node = nodes[index];
  if (!node || node.type !== "dir" || node.expanded) return;
  const data = await listDir(node.path);
  const children = visibleEntries(data.entries).map((entry) => entryToNode(entry, node.depth + 1));
  node.expanded = true;
  nodes.splice(index + 1, 0, ...children);
}

function collapseNode(index) {
  const node = nodes[index];
  if (!node || node.type !== "dir" || !node.expanded) return;
  let end = index + 1;
  while (end < nodes.length && nodes[end].depth > node.depth) end += 1;
  nodes.splice(index + 1, end - index - 1);
  node.expanded = false;
}

async function goUp() {
  if (!parentAllowed) {
    setStatus("Top of allowed roots");
    return;
  }
  const parent = overlaysSlice.get().pickerCwd.split("/").slice(0, -1).join("/") || "/";
  await loadRoot(parent);
  renderList();
}

// --- fuzzy mode --------------------------------------------------------------
async function enterFuzzy() {
  fuzzy = true;
  filePickerFilterEl.hidden = false;
  filePickerFilterEl.value = "";
  fuzzyIndex = [];
  filePickerListEl.classList.add("file-picker-list-fuzzy");
  // Focus + show the (empty) state BEFORE the await so keystrokes typed while
  // the index loads land in the filter.
  filePickerFilterEl.focus();
  applyFuzzyFilter("");
  setStatus("Loading…");
  try {
    const res = await fetch(`/api/files/list?path=${encodeURIComponent(overlaysSlice.get().pickerCwd)}&fuzzy=1`);
    const data = await res.json();
    fuzzyIndex = data.entries || [];
    if (data.truncated) setStatus(`Indexed first ${fuzzyIndex.length} files`);
    else setStatus(`${fuzzyIndex.length} files`);
  } catch (error) {
    fuzzyIndex = [];
    reportError(error, { title: "Couldn't index the files" });
  }
  // Re-apply whatever was typed during the load (NOT a blank reset) so an early
  // query isn't silently discarded when the index arrives.
  if (fuzzy) applyFuzzyFilter(filePickerFilterEl.value);
}

function exitFuzzy() {
  fuzzy = false;
  filePickerFilterEl.hidden = true;
  filePickerFilterEl.value = "";
  filePickerListEl.classList.remove("file-picker-list-fuzzy");
  selected = 0;
  renderList();
  filePickerListEl.focus();
}

// Subsequence fuzzy match on the rel path, scored by compactness + earliness.
function fuzzyScore(text, query) {
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (!q) return 0;
  let ti = 0;
  let score = 0;
  let lastHit = -1;
  for (let qi = 0; qi < q.length; qi += 1) {
    const found = t.indexOf(q[qi], ti);
    if (found === -1) return -1;
    score -= found - ti; // prefer contiguous
    if (lastHit >= 0 && found === lastHit + 1) score += 3; // adjacency bonus
    lastHit = found;
    ti = found + 1;
  }
  score -= t.length * 0.01; // prefer shorter paths
  return score;
}

function applyFuzzyFilter(query) {
  if (!query) {
    fuzzyMatches = fuzzyIndex.slice(0, 500);
  } else {
    fuzzyMatches = fuzzyIndex
      .map((entry) => ({ entry, score: fuzzyScore(entry.rel, query) }))
      .filter((m) => m.score > -Infinity && m.score !== -1)
      .sort((a, b) => b.score - a.score)
      .slice(0, 500)
      .map((m) => m.entry);
  }
  selected = 0;
  renderList();
}

// --- open-by-path ------------------------------------------------------------
// Resolve what was typed into an absolute path: absolute paths pass through, ~
// expands to the configured home dir, anything else is relative to the
// directory the tree is showing. `.`/`..` segments and trailing slashes are
// collapsed the same way the server's path.resolve does, so openTypedPath can
// compare the listing's path byte-for-byte to tell a directory from a file.
function resolveTypedPath(raw) {
  let typed = String(raw || "").trim();
  if (!typed) return "";
  if (typed === "~") typed = "~/";
  if (typed.startsWith("~/")) {
    const home = workspaceSlice.get().config?.homeDir || "";
    typed = home ? home + typed.slice(1) : typed.slice(1);
  }
  if (!typed.startsWith("/")) typed = `${overlaysSlice.get().pickerCwd || ""}/${typed}`;
  const parts = [];
  for (const seg of typed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join("/")}`;
}

// ⏎ in the open-path field. One /api/files/list probe answers exists + allowed
// AND file-vs-dir (the endpoint 404s on a missing path and resolves a file to
// its parent dir): a file opens as a window, a directory navigates the tree
// there. Errors keep the typed value so it can be corrected in place.
async function openTypedPath() {
  const absPath = resolveTypedPath(filePickerOpenPathEl.value);
  if (!absPath) return;
  let data;
  try {
    data = await listDir(absPath);
  } catch (error) {
    reportError(error, { title: "Couldn't open that path" });
    return;
  }
  filePickerOpenPathEl.value = "";
  if (data.path === absPath) {
    await loadRoot(absPath);
    renderList();
    filePickerListEl.focus();
    return;
  }
  pickFile(absPath);
}

// --- rendering ---------------------------------------------------------------
function renderList() {
  filePickerPathEl.textContent = overlaysSlice.get().pickerCwd || "~";
  filePickerListEl.innerHTML = "";
  const rows = fuzzy ? fuzzyMatches : nodes;
  if (!rows.length) {
    const empty = document.createElement("div");
    empty.className = "file-picker-empty";
    empty.textContent = fuzzy ? "No matches" : "Empty directory";
    filePickerListEl.append(empty);
    return;
  }
  selected = Math.max(0, Math.min(selected, rows.length - 1));
  const fragment = document.createDocumentFragment();
  rows.forEach((row, index) => {
    const el = document.createElement("div");
    el.className = "file-picker-row";
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", index === selected ? "true" : "false");
    if (index === selected) el.classList.add("selected");

    const twisty = document.createElement("span");
    twisty.className = "file-picker-twisty nf";
    const icon = document.createElement("span");
    icon.className = "file-picker-icon nf";
    const nameEl = document.createElement("span");
    nameEl.className = "file-picker-name";

    if (fuzzy) {
      const ic = iconFor(row.name, false, false);
      icon.textContent = ic.glyph;
      icon.style.color = ic.color;
      nameEl.textContent = row.rel;
      el.append(icon, nameEl);
    } else if (row.type === "updir") {
      el.classList.add("file-picker-updir");
      el.style.paddingLeft = "10px";
      icon.textContent = UPDIR_GLYPH;
      icon.style.color = "var(--subtext-0)";
      nameEl.textContent = "..";
      el.append(twisty, icon, nameEl);
    } else {
      el.style.paddingLeft = `${10 + row.depth * 16}px`;
      const isDir = row.type === "dir";
      twisty.textContent = isDir ? (row.expanded ? EXPANDER_OPEN : EXPANDER_CLOSED) : "";
      const ic = iconFor(row.name, isDir, row.expanded);
      icon.textContent = ic.glyph;
      icon.style.color = ic.color;
      nameEl.textContent = row.name;
      el.append(twisty, icon, nameEl);
      // In dir-pick mode, clicking the ▸ twisty descends (so a row click can
      // mean "select this folder" while the mouse can still navigate).
      if (isDirMode() && isDir) {
        twisty.addEventListener("click", (event) => {
          event.stopPropagation();
          selected = index;
          activateRow({ select: false }).catch((error) =>
            reportError(error, { title: "File picker error" }),
          );
        });
      }
    }
    el.addEventListener("click", () => {
      selected = index;
      activateRow({ select: true }).catch((error) =>
        reportError(error, { title: "File picker error" }),
      );
    });
    fragment.append(el);
  });
  filePickerListEl.append(fragment);
  const selectedEl = filePickerListEl.children[selected];
  selectedEl?.scrollIntoView({ block: "nearest" });
}

function move(delta) {
  const rows = fuzzy ? fuzzyMatches : nodes;
  if (!rows.length) return;
  selected = (selected + delta + rows.length) % rows.length;
  renderList();
}

// gg/G boundary jump, the tree/fuzzy-list peer of move: select the first/last
// row — same "j/k moves, gg/G to the ends" contract as everywhere else.
function jump(where) {
  const rows = fuzzy ? fuzzyMatches : nodes;
  if (!rows.length) return;
  selected = where === "top" ? 0 : rows.length - 1;
  renderList();
}

function pickFile(path, category, name) {
  closePicker();
  openFileWindow(path, { category, name }).catch((error) =>
    reportError(error, { title: "Couldn't open the file" }),
  );
}

// Resolve the dir-pick: hand `path` to the caller and close. resetDirMode runs
// BEFORE closePicker so the close path doesn't also fire the cancel callback.
function selectDirectory(path) {
  const onPick = onPickDir;
  resetDirMode();
  closePicker();
  if (onPick) onPick(path);
}

// `select` distinguishes ⏎/click (select a dir in dir-mode) from → (descend).
// In file mode the two are identical (a dir expands, a file opens) as before.
async function activateRow({ select = false } = {}) {
  if (fuzzy) {
    const entry = fuzzyMatches[selected];
    if (entry) pickFile(entry.path, entry.category, entry.name);
    return;
  }
  const node = nodes[selected];
  if (!node) return;
  if (node.type === "updir") {
    await goUp();
    return;
  }
  if (node.type === "dir") {
    if (isDirMode() && select) {
      selectDirectory(node.path);
      return;
    }
    if (node.expanded) collapseNode(selected);
    else await expandNode(selected);
    renderList();
  } else {
    pickFile(node.path, node.category, node.name);
  }
}

async function collapseOrUp() {
  if (fuzzy) return;
  const node = nodes[selected];
  if (node?.type === "dir" && node.expanded) {
    collapseNode(selected);
    renderList();
    return;
  }
  // Jump to the parent node in the tree if nested; else climb a directory.
  if (node && node.depth > 0) {
    for (let i = selected - 1; i >= 0; i -= 1) {
      if (nodes[i].depth < node.depth) {
        selected = i;
        renderList();
        return;
      }
    }
  }
  await goUp();
}

async function handlePickerKeydown(event) {
  // Let the filter input own plain text entry; only intercept control keys.
  const inFilter = event.target === filePickerFilterEl;
  const key = event.key;

  // The open-path field owns its keys entirely (arrows must edit the text, not
  // move the tree selection): ⏎ opens the typed path, esc returns to the list.
  if (event.target === filePickerOpenPathEl) {
    if (key === "Enter") {
      event.preventDefault();
      // Consume it: opening the typed path closes the picker, so this Enter must
      // not also bubble to the global router (bare Enter pops the active window).
      event.stopPropagation();
      await openTypedPath();
    } else if (key === "Escape") {
      event.preventDefault();
      filePickerOpenPathEl.value = "";
      filePickerListEl.focus();
    }
    return;
  }

  if (key === "Escape") {
    event.preventDefault();
    if (fuzzy) exitFuzzy();
    else closePicker();
    return;
  }
  if (key === "ArrowDown" || (!inFilter && key === "j")) {
    event.preventDefault();
    move(1);
    return;
  }
  if (key === "ArrowUp" || (!inFilter && key === "k")) {
    event.preventDefault();
    move(-1);
    return;
  }
  if (!inFilter && (key === "g" || key === "G")) {
    event.preventDefault();
    if (key === "G") {
      overlaysSlice.set({ pendingG: false });
      jump("bottom");
    } else if (overlaysSlice.get().pendingG) {
      overlaysSlice.set({ pendingG: false });
      jump("top");
    } else {
      overlaysSlice.set({ pendingG: true });
      window.setTimeout(() => {
        overlaysSlice.set({ pendingG: false });
      }, 900);
    }
    return;
  }
  if (key === "Enter") {
    event.preventDefault();
    // Consume it: picking a file closes the picker, so this Enter must not also
    // bubble to the global router (bare Enter pops the active window out/back).
    event.stopPropagation();
    await activateRow({ select: true });
    return;
  }
  if (key === "ArrowRight" || (!inFilter && key === "l")) {
    event.preventDefault();
    await activateRow({ select: false });
    return;
  }
  if (key === "ArrowLeft" || (!inFilter && key === "h")) {
    event.preventDefault();
    await collapseOrUp();
    return;
  }
  // Fuzzy mode indexes files; it makes no sense when picking a directory.
  if (!fuzzy && !isDirMode() && key === "/") {
    event.preventDefault();
    await enterFuzzy();
    return;
  }
  // `o`/`O` are the global Reviews keys (handleCommandKey). Inside the picker
  // they mean only "open by path" (or nothing, in fuzzy/dir mode), so consume
  // them in every mode: the router's picker branch would otherwise forward an
  // unhandled one to handleCommandKey and open Reviews under the picker. This
  // runs before the first await, so the router sees defaultPrevented.
  if (!inFilter && (key === "o" || key === "O")) {
    event.preventDefault();
    if (!fuzzy && !isDirMode() && key === "o") filePickerOpenPathEl?.focus();
    return;
  }
  if (!fuzzy && key === "-") {
    event.preventDefault();
    await goUp();
    return;
  }
}

async function showPicker({ startDir: startOverride = "" } = {}) {
  if (!filePickerEl.hidden) return;
  filePickerEl.hidden = false;
  fuzzy = false;
  filePickerFilterEl.hidden = true;
  if (filePickerOpenPathEl) filePickerOpenPathEl.value = "";
  filePickerListEl.classList.remove("file-picker-list-fuzzy");
  filePickerPathEl.textContent = "Loading…";
  filePickerListEl.innerHTML = "";
  updateHint();
  try {
    await loadRoot(startOverride || startDir());
  } catch (error) {
    reportError(error, { title: "Couldn't load the folder" });
  }
  renderList();
  filePickerListEl.focus();
}

export function closePicker() {
  if (filePickerEl.hidden) return;
  filePickerEl.hidden = true;
  fuzzy = false;
  filePickerFilterEl.hidden = true;
  // A cancel (Escape / click-outside / re-toggle) in dir-pick mode notifies the
  // caller so it can restore its own UI (e.g. reopen the config popup).
  const onCancel = isDirMode() ? onCancelDir : null;
  resetDirMode();
  updateHint();
  focusWorkspace();
  if (onCancel) onCancel();
}

export function togglePicker() {
  if (filePickerEl.hidden) showPicker();
  else closePicker();
}

// Open the picker in directory-pick mode. onPick(absDir) fires on selection;
// onCancel() fires if it's dismissed without picking. Used by the workspace-
// config "Browse" button to choose the base terminal dir.
export async function openDirectoryPicker({ startDir = "", onPick = null, onCancel = null } = {}) {
  if (!filePickerEl.hidden) return;
  pickMode = "dir";
  onPickDir = onPick;
  onCancelDir = onCancel;
  await showPicker({ startDir });
}

export function setupPicker() {
  // Match the trigger button to the tree's folder glyph (was the 📁 emoji).
  pickerButtonEl.textContent = FOLDER_GLYPH;
  pickerButtonEl.classList.add("nf");
  // The picker owns the keyboard while open (the global handler bails on
  // !filePickerEl.hidden). Both the list and the fuzzy input route here.
  filePickerEl.addEventListener("keydown", (event) => {
    handlePickerKeydown(event).catch((error) =>
      reportError(error, { title: "File picker error" }),
    );
  });
  filePickerFilterEl.addEventListener("input", () => {
    if (fuzzy) applyFuzzyFilter(filePickerFilterEl.value);
  });
  // Click on the dimmed backdrop (outside the panel) closes.
  filePickerEl.addEventListener("mousedown", (event) => {
    if (event.target === filePickerEl) closePicker();
  });
  // "Use this folder" (dir-pick mode only) picks the currently-open directory.
  filePickerChooseDirEl?.addEventListener("click", () => {
    if (isDirMode() && overlaysSlice.get().pickerCwd) selectDirectory(overlaysSlice.get().pickerCwd);
  });
}
