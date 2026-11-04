// search.js — the leader-key dispatcher + the workspace search overlay (the
// `/` switcher). (The report search overlay, reader text-highlighting, and the
// image lightbox were removed with the report viewer; `/` now searches the
// workspaces themselves.)

import { overlaysSlice } from "./core/state.js";
import { TAB_KEYS } from "./core/constants.js";
import { normalizedKey } from "./core/util.js";
import { setStatus, reportError } from "./core/persistence.js";
import { pluginHost } from "./core/plugin-host.js";
import { keymap } from "./core/keymap.js";
import { visibleWorkspaces, sidebarWorkspaces, workspaceTitle } from "./model/workspaces.js";
import { focusWorkspace } from "./window.js";
import { createTerminalForActiveWorkspace } from "./terminals.js";
import { openToolFrame } from "./toolframe.js";
import { openWorkspace, hideActiveWorkspace } from "./workspace.js";
import { closePicker, togglePicker } from "./picker.js";
import { closeWorkspaceConfig, toggleWorkspaceConfig } from "./workspaceconfig.js";
import { focusNextHotEvent, focusPrevHotEvent, isWakeOpen, toggleWakeView } from "./wake.js";
import { toggleKeymapHelp } from "./keymap-help.js";

let leaderTimer = null;

export function clearLeader() {
  overlaysSlice.set({ leader: false });
  window.clearTimeout(leaderTimer);
  leaderTimer = null;
}

export function startLeader() {
  clearLeader();
  overlaysSlice.set({ leader: true });
  setStatus(",");
  leaderTimer = window.setTimeout(clearLeader, 1000);
}

// A press of a key with no event (the leader's second key, a command letter
// a caller already gated on no Ctrl/Cmd/Alt): the table's lookup shape.
const pressOf = (key, shiftKey = false) => ({ key, shift: shiftKey, ctrl: false, meta: false, alt: false });

// The leader's second keys (core/keymap.js context "leader").
const LEADER_ACTIONS = {
  // Home-row leader chords are reserved for workspace switching.
  workspaceSlot(key) {
    const workspace = visibleWorkspaces()[TAB_KEYS.indexOf(key)];
    if (workspace) {
      openWorkspace(workspace.key).then(focusWorkspace);
    }
  },
  // `,` then `?`: the key help (4.33).
  toggleHelp: () => toggleKeymapHelp(),
};

// The `,` leader owns ONLY the home-row workspace switches — the one thing
// that can't be a bare key, since those letters double as bare commands below
// — and the key help (`?`). Every other command is a bare normal-mode key: the
// feature chords via handleCommandKey, and `Enter` pop-out directly in the
// NORMAL-mode rows (bare Enter is a no-op while a window is active — it only
// opens a workspace when the LIST is focused, a mutually-exclusive context).
// See keyboard.js. The callers consume the key; false: no row took it.
export function handleLeaderKey(key) {
  clearLeader();
  key = key.length === 1 ? key.toLowerCase() : key;
  const [row] = keymap.lookup("leader", pressOf(key));
  if (!row) return false;
  LEADER_ACTIONS[row.action](key);
  return true;
}

// The core command letters' actions (core/keymap.js context "command").
const COMMAND_ACTIONS = {
  // Toggle the file picker. Works on the main page and in the requests view.
  togglePicker: () => togglePicker(),
  // Toggle the workspace settings popup (preferences).
  toggleWorkspaceConfig: () => toggleWorkspaceConfig(),
  // b and v: a no-op everywhere but an open page that gives them a verb (the
  // requests view's mark-complete and follow-up composer, through
  // pages.commandKey); still consumed.
  none: () => {},
  hideWorkspace: () => hideActiveWorkspace().catch((error) =>
    reportError(error, { title: "Couldn't hide the workspace" }),
  ),
  openToolFrame: () => openToolFrame(),
  newTerminal: () => createTerminalForActiveWorkspace().catch((error) =>
    reportError(error, { title: "Couldn't create a terminal" }),
  ),
  // `q` reads as "task queue" — toggle the WAKE view. When a focused terminal
  // owns a hot loop, the wake-context d/s/q row of NORMAL mode has already
  // consumed `q` (acting on that loop) before the command letters run, so
  // bare `q` opens focused-on-the-loop there and toggles WAKE everywhere else.
  toggleWake: () => toggleWakeView(),
  // `y` walks the WAKE hot lane — the next in-flight agent loop, in strip order
  // (top down); on the requests page lowercase `y` files a new feature instead
  // (commandKey above). Shift+Y walks the same lane bottom up, the requests
  // page included. A visit already hands back the pages (top-level-view:open)
  // and WAKE, but the file picker floats above them and listens to neither, so a
  // visit left under it looks like nothing happened and strands the keyboard.
  // Close it — and the workspace config a directory-pick cancel reopens — only
  // once a loop is known to exist (the `u` contract).
  hotLane({ shiftKey }) {
    const beforeJump = () => {
      closePicker();
      closeWorkspaceConfig();
    };
    if (shiftKey) focusPrevHotEvent({ beforeJump });
    else focusNextHotEvent({ beforeJump });
  },
  // `u` is the read side of `m` (on the requests page it files a new bug,
  // through commandKey above): open the OLDEST unread Slack notification in the
  // Messages page, so the key walks the backlog in arrival order (reading a
  // card retires it).
  oldestSlack() {
    // The WAKE popup and the file picker float ABOVE the Messages page, so a
    // route left underneath them looks like nothing happened. Hand the screen
    // back first — but only once there is a card to visit, so a miss doesn't
    // cost you the surface you were on (the `y` contract).
    // Slack's notification walk is the slack plugin's service (3.21): none
    // while the plugin is off or its client still loading.
    const opened = pluginHost.services.get("slack.notifications")?.openOldest?.({
      beforeOpen: () => {
        if (isWakeOpen()) toggleWakeView(false);
        closePicker();
      },
    }) ?? false;
    if (!opened) setStatus("No Slack notifications");
  },
};

// The bare-key command table (formerly the `,x` feature chords; core/keymap.js
// context "command"). Dispatched in normal mode from the main page, an open
// page's rung (the requests view), and the file picker (see keyboard.js) —
// NOT inside the Messages/WAKE overlays, whose bare letters are their own
// local verbs. Returns true when `key` is a command (always consuming it, even
// when the action is a context-gated no-op) so a stray letter can't leak
// through to a fallthrough path.
export function handleCommandKey(key, { shiftKey = false } = {}) {
  key = key.length === 1 ? key.toLowerCase() : key;

  // An open page's own verbs for these letters (the requests plugin's b, y, u
  // and v, core/plugin-host.js pages.commandKey) come first, whichever path
  // the key came by: its page rung, the file picker's, or a normal-mode terminal's.
  if (pluginHost.pages.commandKey(key, { shiftKey })) return true;

  // The table's command rows: core's letters, and the integrations' page keys
  // (o/O: the pr-reviews plugin's; m: the slack plugin's; z, a: the linear
  // plugin's; r: the requests plugin's; each gated on /api/config integrations
  // as before, 2.9c) and any a plugin bound: a matched key is always
  // consumed. A plugin key never shadows a core letter (core/plugin-host.js
  // CORE_KEYS, and the table refuses a collision); `?` is not a command row (the
  // "ask" context, keyboard.js), and a plugin row answers a one-character key
  // only, with its `when` gate.
  for (const row of keymap.lookup("command", pressOf(key, shiftKey))) {
    if (row.source !== "plugin") {
      COMMAND_ACTIONS[row.action]({ shiftKey });
      return true;
    }
    if (key.length !== 1 || (row.gate && !row.gate({ shiftKey }))) continue;
    row.run({ shiftKey });
    return true;
  }
  return false;
}

// --- Workspace search overlay ("/" on the main page) -----------------------
// A single-input variant of the requests search: fuzzy-filters the workspace
// list, ↑↓ move, ⏎ opens the selected workspace, Esc/backdrop-click dismisses.

export const workspaceSearchOverlayEl = document.querySelector("#workspaceSearchOverlay");
const workspaceSearchInputEl = document.querySelector("#workspaceSearchInput");
const workspaceSearchResultsEl = document.querySelector("#workspaceSearchResults");

const workspaceSearchState = { results: [], selectedIndex: 0 };

export function showWorkspaceSearch() {
  workspaceSearchOverlayEl.hidden = false;
  workspaceSearchState.selectedIndex = 0;
  workspaceSearchInputEl.value = "";
  runWorkspaceSearch();
  workspaceSearchInputEl.focus();
}

function closeWorkspaceSearch() {
  if (workspaceSearchOverlayEl.hidden) return;
  workspaceSearchOverlayEl.hidden = true;
  workspaceSearchState.results = [];
  workspaceSearchState.selectedIndex = 0;
  // Hand the keyboard back to the page (focusWorkspace re-focuses the sink,
  // or the terminal when we were in edit mode).
  focusWorkspace();
}

// Rank workspaces against the query. Fuzzy like the requests search: every
// query word must appear in the workspace's name or dir; name hits rank first,
// ties keep the sidebar's recency order (sort is stable). An empty query lists
// every workspace, so "/" doubles as a keyboard switcher.
function searchWorkspaceItems(rawQuery) {
  const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const workspaces = sidebarWorkspaces();
  if (!tokens.length) return workspaces.map((workspace) => ({ workspace, score: 0 }));
  const hits = [];
  for (const workspace of workspaces) {
    const title = workspaceTitle(workspace).toLowerCase();
    const dir = (workspace.dir || "").toLowerCase();
    let score = 0;
    let missed = false;
    for (const token of tokens) {
      if (title.includes(token)) {
        score += 4;
      } else if (dir.includes(token)) {
        score += 1;
      } else {
        missed = true;
        break;
      }
    }
    if (missed) continue;
    hits.push({ workspace, score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits;
}

function workspaceSearchMeta(workspace) {
  const counts = { terminal: 0, file: 0, iframe: 0 };
  for (const item of workspace.items || []) {
    if (item.type in counts) counts[item.type] += 1;
  }
  const parts = [];
  if (counts.terminal) parts.push(`${counts.terminal} terminal${counts.terminal === 1 ? "" : "s"}`);
  if (counts.file) parts.push(`${counts.file} file${counts.file === 1 ? "" : "s"}`);
  if (counts.iframe) parts.push(`${counts.iframe} browser${counts.iframe === 1 ? "" : "s"}`);
  return [workspace.dir, parts.join(" · ")].filter(Boolean).join(" · ");
}

function runWorkspaceSearch() {
  workspaceSearchState.results = searchWorkspaceItems(workspaceSearchInputEl.value);
  workspaceSearchState.selectedIndex = Math.min(
    workspaceSearchState.selectedIndex,
    Math.max(0, workspaceSearchState.results.length - 1),
  );
  renderWorkspaceSearchResults();
}

function renderWorkspaceSearchResults() {
  workspaceSearchResultsEl.innerHTML = "";
  const fragment = document.createDocumentFragment();

  workspaceSearchState.results.forEach((hit, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "search-result workspace-result";
    button.tabIndex = 0;
    if (index === workspaceSearchState.selectedIndex) button.classList.add("selected");

    const title = document.createElement("span");
    title.className = "search-result-title";
    title.textContent = workspaceTitle(hit.workspace);

    const meta = document.createElement("span");
    meta.className = "search-result-path";
    meta.textContent = workspaceSearchMeta(hit.workspace);

    button.append(title, meta);

    button.addEventListener("click", () => {
      workspaceSearchState.selectedIndex = index;
      openWorkspaceSearchResult();
    });
    button.addEventListener("focus", () => {
      workspaceSearchState.selectedIndex = index;
      updateWorkspaceSearchSelection();
    });
    fragment.append(button);
  });

  if (!workspaceSearchState.results.length) {
    const empty = document.createElement("div");
    empty.className = "search-empty";
    empty.textContent = "No matching workspaces";
    fragment.append(empty);
  }

  workspaceSearchResultsEl.append(fragment);
  workspaceSearchResultsEl.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
}

function updateWorkspaceSearchSelection() {
  workspaceSearchResultsEl.querySelectorAll(".search-result").forEach((result, index) => {
    result.classList.toggle("selected", index === workspaceSearchState.selectedIndex);
  });
  workspaceSearchResultsEl.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
}

function moveWorkspaceSearchSelection(delta) {
  if (!workspaceSearchState.results.length) return;
  workspaceSearchState.selectedIndex = Math.max(
    0,
    Math.min(workspaceSearchState.results.length - 1, workspaceSearchState.selectedIndex + delta),
  );
  updateWorkspaceSearchSelection();
}

function openWorkspaceSearchResult() {
  const hit = workspaceSearchState.results[workspaceSearchState.selectedIndex];
  if (!hit) return;
  closeWorkspaceSearch();
  openWorkspace(hit.workspace.key).then(focusWorkspace);
}

function handleWorkspaceSearchKeydown(event) {
  const key = normalizedKey(event);
  if (key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeWorkspaceSearch();
    return;
  }
  if (key === "ArrowDown") {
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceSearchSelection(1);
    return;
  }
  if (key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    moveWorkspaceSearchSelection(-1);
    return;
  }
  if (key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    openWorkspaceSearchResult();
  }
}

workspaceSearchInputEl.addEventListener("input", runWorkspaceSearch);

workspaceSearchOverlayEl.addEventListener("keydown", handleWorkspaceSearchKeydown);

workspaceSearchOverlayEl.addEventListener("click", (event) => {
  // Click the dimmed backdrop (not the panel) to dismiss the search.
  if (event.target === workspaceSearchOverlayEl) closeWorkspaceSearch();
});
