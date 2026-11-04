// keyboard.js — the global key dispatch: normal-mode (vim-style) keys, the
// top-level keydown router (modal gating + leader), and the workspace-list keys.
// Routes intents to window/search/terminals/workspace/requests. Top of the
// graph: imported ONLY by app.js; terminals.js receives handleNormalModeKey by
// injection (setTerminalNormalModeKeyHandler), so nothing under public/js imports
// keyboard.js (pinned by probe-fe-layering).
//
// The keys themselves are rows of core/keymap.js's table (4.33): each step of
// the router asks the table for one context ("global", "list", "normal",
// "fallback", a core rung's "rung:<id>") and runs the first matching row's
// guard and action from GUARDS and ACTIONS below; the command letters and the
// leader's second key are search.js's. The order of the steps (the ladder, the
// typing guard, then the table's contexts) is the precedence.

import { layoutSlice, overlaysSlice } from "./core/state.js";
import { normalizedKey } from "./core/util.js";
import { setStatus } from "./core/persistence.js";
import { keyboardSinkEl, toolFrameOverlayEl, filePickerEl, workspaceConfigEl } from "./core/dom.js";
import { keymap } from "./core/keymap.js";
import { focusWorkspace, setActiveWindow, moveList, jumpList, switchActiveWindow, setVimMode, scrollActiveWindow, scrollActiveWindowTo, pageActiveWindow, isListFocused, terminalViewForActiveWindow, sendEscapeToActiveTerminal, copyTerminalSelection, selectedWorkspace, toggleWindowPopOut } from "./window.js";
import { noteTerminalRestartInput } from "./terminals.js";
import { clearLeader, handleLeaderKey, handleCommandKey, startLeader, showWorkspaceSearch, workspaceSearchOverlayEl } from "./search.js";
import { closeWorkspaceConfig } from "./workspaceconfig.js";
import { isWakeOpen, handleWakeContextKey, handleWakeKeydown } from "./wake.js";
import { openWorkspace } from "./workspace.js";
import { closeImageLightbox, isImageLightboxOpen } from "./imageviewer.js";
import { isEscapeConsumedByDropdown } from "./widgets/frame.js";
import { pluginHost } from "./core/plugin-host.js";
import { closeKeymapHelp, isKeymapHelpOpen, scrollKeymapHelp } from "./keymap-help.js";

// `gg` (top) / `G` (bottom) on the active window. Lives in one helper because it
// has TWO callers: the global switch below AND handleNormalModeKey — a terminal
// in normal mode keeps DOM focus inside xterm, whose custom key handler consumes
// the keydown, so jump keys that only existed in the global switch never reached
// a terminal at all (they scrolled file windows and nothing else).
function handleJumpKey(key) {
  if (key === "G") {
    setPendingG(false);
    scrollActiveWindowTo("bottom");
    return true;
  }
  if (key !== "g") return false;
  if (overlaysSlice.get().pendingG) {
    setPendingG(false);
    scrollActiveWindowTo("top");
  } else {
    setPendingG(true);
  }
  return true;
}

// A lone `g` waits 900ms for its partner, on ONE timer: a timer left over from
// an earlier chord used to clear the next chord's pending g between its two
// presses (gg, G, then gg within the second jumped nowhere; it also flaked the
// smoke's xterm-focused gg/G check under load).
let pendingGTimer = null;
function setPendingG(pending) {
  window.clearTimeout(pendingGTimer);
  pendingGTimer = null;
  overlaysSlice.set({ pendingG: pending });
  if (pending) {
    pendingGTimer = window.setTimeout(() => {
      pendingGTimer = null;
      overlaysSlice.set({ pendingG: false });
    }, 900);
  }
}

function searchShortcutHasDialog() {
  return [...document.querySelectorAll('[role="dialog"], #toolFrameOverlay, #wakeView')]
    .some((node) => !node.hidden && !node.closest('[inert]') && node.getClientRects().length > 0);
}

// The state a row's `when` reads (core/keymap.js KEYMAP_DIMS), read once per
// context asked.
function keyState() {
  return {
    mode: layoutSlice.get().vimMode,
    window: layoutSlice.get().activeWindow.type === "terminal" ? "terminal" : "other",
    focus: isListFocused() ? "list" : "window",
    leader: Boolean(overlaysSlice.get().leader),
  };
}

const typingInto = (element) => !!element && ["INPUT", "TEXTAREA"].includes(element.tagName);
const askBinding = (event) => pluginHost.keys.match("?", { shiftKey: event.shiftKey });

// The rows' named guards: false passes the key on to the next row.
const GUARDS = {
  // The WAKE popup's leader and comma work inside it too (so ,q toggles it
  // closed and ,r etc still route) — EXCEPT while either inline editor has
  // focus (there a comma is just a comma).
  wakeNotEditing(event, { activeElement }) {
    const durInput = document.getElementById("wakeDurInput");
    const newTaskForm = document.getElementById("wakeNewTask");
    const newTaskControl = newTaskForm && !newTaskForm.hidden && newTaskForm.contains(activeElement);
    return activeElement !== durInput && !newTaskControl;
  },
  // The picker's own listener (on the picker element, so it runs first)
  // consumed this key — e.g. `o`/`O`, which it swallows in every mode so they
  // never fall through to the Reviews command below the picker.
  defaultPrevented: (event) => event.defaultPrevented,
  // ANY picker text input (the fuzzy filter AND the open-by-path field), not
  // just the fuzzy filter: a bare command letter typed into either would
  // otherwise fire the command (e.g. the `t`/`e` in a typed path opening a
  // browser/terminal) instead of the character. The tree list is a non-input,
  // so command keys still work there.
  notInPickerInput: (event, { activeElement }) => !typingInto(activeElement),
  // `?` opens Ask Slack (the slack plugin's binding on the plugin host) unless
  // the user is typing, a dialog is up, or a workspace terminal is in edit mode
  // with neither Messages nor the Reviews page covering it (and, by its row's
  // `when`, not while a `,` is pending: that `?` is the key help's).
  askShortcutOpen(event, { typing, activeElement }) {
    if (typing || activeElement?.matches('select,[contenteditable="true"]') || searchShortcutHasDialog()) return false;
    if (layoutSlice.get().vimMode === "edit" && layoutSlice.get().activeWindow.type === "terminal" &&
        !pluginHost.pages.isOpen("slack-messages") && !pluginHost.pages.isOpen("reviews-page")) return false;
    return Boolean(askBinding(event));
  },
  // `?` in NORMAL mode: Ask Slack, the slack plugin's binding (3.21; only with
  // its askSlack feature on).
  askBound: (event) => !searchShortcutHasDialog() && Boolean(askBinding(event)),
  terminalView: () => Boolean(terminalViewForActiveWindow()?.terminal),
  terminalSelection: () => Boolean(terminalViewForActiveWindow()?.terminal?.hasSelection?.()),
};

// The rows' actions, (event, ctx, row). A row that may decline returns false.
const ACTIONS = {
  stop: () => true,
  // A top-bar dropdown (Reviews, Linear, Slack, …) already closed on this
  // Escape (frame.js's closer runs first): one Escape closes one layer, so the
  // page or overlay underneath stays open. Otherwise the Escape goes on.
  dropdownEscape: (event) => isEscapeConsumedByDropdown(event),
  leaderKey: (event, { key }) => handleLeaderKey(key),
  startLeader: () => startLeader(),
  closeHelp: () => closeKeymapHelp(),
  scrollHelp: (event, ctx, row) => scrollKeymapHelp(row.arg),
  closeLightbox: () => closeImageLightbox(),
  // The workspace config popup owns the keyboard while open (its inputs handle
  // typing; its own listener drives Escape when focus is inside the panel). Its
  // rung also closes it on Escape when focus has drifted OUTSIDE the panel (e.g.
  // right after it auto-opens), since that keydown never reaches the panel's
  // own listener. The global router otherwise stays out.
  closeWorkspaceConfig: () => closeWorkspaceConfig(),
  // The WAKE popup owns the keyboard while open: its own handler drives the vim
  // verbs (j/k/pick/done/sleep/…), the pane toggle, and Escape.
  wakeKeydown: (event) => handleWakeKeydown(event),
  // Bare command keys (the old `,x` chords), from NORMAL mode, the list's
  // fallthrough and the open picker (the picker's own tree keys — h/j/k/l/-/ /
  // — don't overlap the command letters; its `o`/`O` do, so the picker
  // consumes them and its defaultPrevented row stops them). The NORMAL-mode
  // row runs after the wake-context d/s/q row, so a focused terminal's hot
  // loop still wins `q`; only with no such loop does bare `q` toggle WAKE.
  commandKey: (event, { key }) => handleCommandKey(key, { shiftKey: event.shiftKey }),
  askSlack: (event) => askBinding(event).run({ shiftKey: event.shiftKey }),
  // Self-heal the edit-mode-but-blurred dead state: if we're "editing" a
  // terminal but its xterm lost DOM focus (a pop-out, alt-tab away/back, a
  // toast stealing focus...), keystrokes fall through to the global nav keys —
  // arrows scroll the page and `i` is a no-op, so the terminal looks frozen
  // with no keyboard escape. Re-focus the xterm so input resumes reaching the
  // agent. Reached only with the xterm UNfocused (a focused xterm textarea makes
  // `typing` true and returns before the table), so this never fires during
  // normal editing. Modifier combos fall through to their rows.
  refocusTerminal: () => terminalViewForActiveWindow().terminal.focus(),
  copySelection: () => copyTerminalSelection(terminalViewForActiveWindow()).catch((error) => setStatus(error.message)),
  sendEscape() {
    const sent = sendEscapeToActiveTerminal();
    // An announced restart drops it (sent or not): the terminal shows its cue
    // at once, and the status line never claims it was sent.
    const lost = noteTerminalRestartInput(terminalViewForActiveWindow(), sent);
    if (sent && !lost) setStatus("Sent Escape - Terminal");
    return sent;
  },
  pageWindow: (event, ctx, row) => pageActiveWindow(row.arg),
  moveList: (event, ctx, row) => moveList(row.arg),
  listTop() {
    if (overlaysSlice.get().pendingG) {
      setPendingG(false);
      jumpList("top");
    } else {
      setPendingG(true);
    }
  },
  listBottom() {
    setPendingG(false);
    jumpList("bottom");
  },
  openSelectedWorkspace() {
    const workspace = selectedWorkspace();
    if (workspace) openWorkspace(workspace.key).then(focusWorkspace);
  },
  // Mirror the non-list Escape: clear any pending g / leader, then leave the list.
  leaveList() {
    overlaysSlice.set({ pendingG: false });
    clearLeader();
    focusWorkspace();
  },
  wakeContextKey(event, { key, terminalId }) {
    const wakeTerminalId =
      terminalId ||
      (layoutSlice.get().activeWindow.type === "terminal" ? layoutSlice.get().activeWindow.terminalId : null);
    return Boolean(wakeTerminalId) && handleWakeContextKey(key, `hot:${wakeTerminalId}`, {
      deferIfPending: true,
      terminalId: wakeTerminalId,
    });
  },
  enterEdit() {
    if (layoutSlice.get().activeWindow.type !== "terminal") {
      setStatus("Select a terminal window first");
      return;
    }
    setVimMode("edit");
  },
  scrollWindow: (event, ctx, row) => scrollActiveWindow(row.arg),
  switchWindow: (event, ctx, row) => switchActiveWindow(row.arg),
  jumpKey: (event, { key }) => handleJumpKey(key),
  // Bare Enter pops the active window out / back (formerly `,Enter`). Reached
  // only with a window active in normal mode — the NORMAL-mode rows are skipped
  // when the workspace LIST is focused (there Enter opens the workspace), so
  // the two never collide.
  popOut: () => toggleWindowPopOut(),
  normalMode() {
    overlaysSlice.set({ pendingG: false });
    setVimMode("normal");
  },
  workspaceSearch: () => showWorkspaceSearch(),
  clearPending() {
    overlaysSlice.set({ pendingG: false });
    clearLeader();
  },
};

function named(map, name, kind) {
  const fn = map[name];
  if (typeof fn !== "function") throw new Error(`keyboard.js: the key table names an unknown ${kind} ${JSON.stringify(name)}`);
  return fn;
}

function consume(event, how) {
  if (how === "pd" || how === "pd+sp") event.preventDefault();
  if (how === "pd+sp") event.stopPropagation();
}

// Run the first row of `context` (core/keymap.js) that matches this press and
// state: its guard first (false: the next row), then its consume and action, or
// for a row that may decline the action first (false: the next row). True when
// a row took the key.
function dispatchKeys(context, event, ctx) {
  const press = { key: ctx.key, shift: event.shiftKey, ctrl: event.ctrlKey, meta: event.metaKey, alt: event.altKey };
  for (const row of keymap.lookup(context, press, keyState())) {
    if (row.guard && !named(GUARDS, row.guard, "guard")(event, ctx, row)) continue;
    const action = named(ACTIONS, row.action, "action");
    if (row.fallthrough) {
      if (action(event, ctx, row) === false) continue;
      consume(event, row.consume);
    } else {
      consume(event, row.consume);
      action(event, ctx, row);
    }
    return true;
  }
  return false;
}

// NORMAL mode's rows (context "normal"): from the router when the list is not
// focused, and from a focused xterm's key handler (terminals.js) with its
// terminal id.
export function handleNormalModeKey(event, terminalId = null) {
  if (terminalId) {
    setActiveWindow({ type: "terminal", terminalId }, { focus: false });
  }
  return dispatchKeys("normal", event, { key: normalizedKey(event), terminalId });
}

const rungKeys = (id) => (event, ctx) => dispatchKeys(`rung:${id}`, event, ctx);

// The ladder's core rungs, merged with the pages registered on the plugin host
// (core/plugin-host.js; app.js registers Settings as owner "legacy") by
// `order` into ONE walk: a rung runs only while its isOpen() holds (always
// without one), and a truthy handleKey stops the walk. Each core rung's keys
// are its "rung:<id>" rows in core/keymap.js. Gaps of 100 leave room for a
// plugin's page between two rungs. The pages sit at: Settings 450 (legacy);
// the pr-reviews plugin's at Reviews settings 500, Reviews dropdown 1000 (the
// only page that can answer false and fall through) and Reviews page 1500;
// the slack plugin's at Ask Slack 100 and Messages 1200; the linear plugin's
// at Plan 1300 and Inbox 1400; the requests plugin's at requests search 800
// and Requests 1600.
const CORE_RUNGS = [
  // A dropdown's Escape: one Escape closes one layer.
  { id: "dropdown-escape", order: 0, handleKey: rungKeys("dropdown-escape") },
  // The key help (`,` then `?`, keymap-help.js) owns the keyboard while open.
  { id: "keymap-help", order: 50, isOpen: isKeymapHelpOpen, handleKey: rungKeys("keymap-help") },
  { id: "tool-frame", order: 200, isOpen: () => !toolFrameOverlayEl.hidden, handleKey: rungKeys("tool-frame") },
  { id: "image-lightbox", order: 300, isOpen: isImageLightboxOpen, handleKey: rungKeys("image-lightbox") },
  // The workspace config popup owns the keyboard while open (Escape closes it
  // when focus has drifted outside the panel).
  { id: "workspace-config", order: 400, isOpen: () => !workspaceConfigEl.hidden, handleKey: rungKeys("workspace-config") },
  // The WAKE popup owns the keyboard while open (leader chords still work).
  { id: "wake", order: 600, isOpen: isWakeOpen, handleKey: rungKeys("wake") },
  // The file picker owns the keyboard while open (its own handler, attached in
  // picker.setupPicker, drives navigation + fuzzy). The ,c leader chord and
  // the bare command keys still work over it — unless you're typing in its
  // inputs, where a comma is just a comma. `c` toggles the picker closed; the
  // rest act on the surface underneath, as the leader bridge used to.
  { id: "file-picker", order: 700, isOpen: () => !filePickerEl.hidden, handleKey: rungKeys("file-picker") },
  // The workspace search overlay owns the keyboard while open (its handler
  // lives in search.js).
  { id: "workspace-search", order: 900, isOpen: () => !workspaceSearchOverlayEl.hidden, handleKey: rungKeys("workspace-search") },
  // `?` opens Ask Slack (see GUARDS.askShortcutOpen).
  { id: "ask-shortcut", order: 1100, handleKey: rungKeys("ask-shortcut") },
];

export function handleGlobalKeydown(event) {
  const key = normalizedKey(event);
  const activeElement = document.activeElement;
  const typing = activeElement && activeElement !== keyboardSinkEl && typingInto(activeElement);

  // The overlay ladder: core rungs and registered pages, by order. A page's
  // handleKey gets this ctx so it routes leader and command keys through this
  // one router (it never adds a keydown listener of its own).
  const ctx = { key, typing, activeElement, handleCommandKey, handleLeaderKey, startLeader };
  for (const rung of pluginHost.ladder(CORE_RUNGS)) {
    if (rung.isOpen && !rung.isOpen()) continue;
    if (rung.handleKey(event, ctx)) return;
  }

  if (typing) {
    return;
  }

  // The main page's rows (context "global"): the edit-mode self-heal,
  // Cmd/Ctrl+C, Shift+Escape, Ctrl+d/u, the modifier gates (any other
  // modified key ends here), then the leader and `,`.
  if (dispatchKeys("global", event, ctx)) return;

  // The single list-key path: when the workspace list is focused, its rows
  // (context "list") run; otherwise NORMAL mode's. This preserves the
  // leader-to-bare-keys rule that the NORMAL-mode rows are skipped while the
  // list is focused. What either passes on reaches the "fallback" rows (j/k,
  // J/K, /, g/G, Escape, then the command letters). core/keymap.js MAIN_STEPS
  // mirrors this walk for findCollisions: change both together.
  if (isListFocused()) {
    if (dispatchKeys("list", event, ctx)) return;
  } else if (layoutSlice.get().vimMode === "normal" && handleNormalModeKey(event)) {
    return;
  }

  dispatchKeys("fallback", event, ctx);
}
