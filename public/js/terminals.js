// terminals.js — the terminal subsystem FE: per-terminal WS client + xterm
// view lifecycle, server-authoritative geometry (controller/follower +
// letterbox), activity tracking + completion notify, and the agent mouse/wheel
// protocol. The master+stack window manager (renderWindows), the per-workspace
// layout/order model, and the drag-resize handlers moved to layout.js. The
// heaviest module.

import { layoutSlice, workspaceSlice, terminalsSlice, terminalViews } from "./core/state.js";
import { buildTerminalTheme, TERMINAL_KEY_SCROLL_LINES, TERMINAL_ACTIVITY_POLL_MS, TERMINAL_INVENTORY_FALLBACK_POLL_MS, AGENT_FINISH_TOAST_DEBOUNCE_MS } from "./core/constants.js";
import { normalizedKey, basename, neutralizeXtermRenderStalls, anchorXtermScrollbar, xtermLinkHandler } from "./core/util.js";
import { setStatus, reportError, reportNotice, saveStateSoon } from "./core/persistence.js";
import {
  restartAnnounced,
  restartQuietDeadline,
  restorationClaimAllowed,
  RESTART_PRIORITY,
} from "./core/server-restart.js";
import { createTerminalSocket } from "./core/terminal-socket.js";
import { geometryClaimsHeld, onGeometryClaimsReleased } from "./core/restart-reload.js";
import { apiFetch } from "./core/api.js";
import { html, render } from "./core/html.js";
import { windowLayoutEl, terminalWindowsEl, addTerminalButtonEl, terminalSpawnBarEl } from "./core/dom.js";
import { workspaceTitle, findWorkspace, activeWorkspace, workspaceKeyForTerminal } from "./model/workspaces.js";
import { wsAddItem, wsRemoveItem, wsRenameItem } from "./channel.js";
import { uiScaleValue, terminalFontSize } from "./uiscale.js";
import { isPageActive, showNotification } from "./notifications/toasts.js";
import { tryResolveOpenTarget, visitAgentTerminal } from "./notifications/transport.js";
import { setActiveWindow, updateWindowFocusIndicators, restoreActiveWindowForGroup, clearWindowPopOut, focusWorkspace, sendTerminalInput, sendTerminalKey, setVimMode, copyTerminalSelection, installTerminalColorQueryHandlers, promoteOrSwapWindow, masterWindowRef } from "./window.js";
import { syncServerWorkspaces } from "./workspace.js";
import { renderWindows, activeReportGroupKey, makeRenamableTitle, startTerminalResize, moveTerminalInStack, placeTerminalAfter, orderTerminalsForWorkspace, terminalLayoutForWorkspace } from "./layout.js";
import { pluginHost, PLUGINS_READY_EVENT } from "./core/plugin-host.js";
import { subscribeEventsTopic } from "./events.js";
import { isAgentStopShape } from "../../shared/agent-stop-model.js";

// keyboard.js is the top of the graph (imported ONLY by app.js). The in-terminal
// normal-mode key handler is injected by app.js at module top, so this module
// has no up-edge into keyboard.js (pinned by probe-fe-layering).
let normalModeKeyHandler = null;
let warnedNoKeyHandler = false;
export function setTerminalNormalModeKeyHandler(fn) {
  normalModeKeyHandler = fn;
}

// --- Terminal mouse gating (client-side replacement for tmux `mouse on/off`) ---
// xterm has no public API to suppress an application's mouse reporting, so we
// drive the internal CoreMouseService. Guarded so an xterm internal-shape change
// degrades to "no gating" instead of throwing.
function terminalCoreMouseService(view) {
  try {
    const core = view?.terminal?._core;
    // 6.1.0-beta renamed coreMouseService -> mouseStateService (public name, NO
    // underscore — same trap as coreMouseService before it). Keep every known
    // name in the chain so a version hop degrades, not breaks. The state
    // surface (activeProtocol/activeEncoding/areMouseEventsActive/
    // onProtocolChange) is unchanged across the rename; event SYNTHESIS moved
    // off this service in the beta — see triggerTerminalMouseEvent.
    return core?.coreMouseService || core?.mouseStateService || core?._coreMouseService || null;
  } catch {
    return null;
  }
}

// Synthesize a mouse event through xterm so it's encoded with whatever
// protocol/encoding the agent negotiated and surfaces via onData like real
// tracking input. 6.0 exposed this as coreMouseService.triggerMouseEvent;
// 6.1.0-beta moved it to _mouseService._triggerMouseEvent (same event shape,
// verified to emit the same SGR bytes). Returns false when no synthesis path
// exists — the wheel degrades to not-forwarding, never throws.
function triggerTerminalMouseEvent(view, event) {
  try {
    const cm = terminalCoreMouseService(view);
    if (typeof cm?.triggerMouseEvent === "function") {
      cm.triggerMouseEvent(event);
      return true;
    }
    const mouseService = view?.terminal?._core?._mouseService;
    if (typeof mouseService?._triggerMouseEvent === "function") {
      mouseService._triggerMouseEvent(event);
      return true;
    }
  } catch {
    // fall through
  }
  return false;
}

// Xterm emits application mouse reports through onData beside real keyboard
// input. Motion reports (SGR/X10 button-code bit 32) are ephemeral position
// samples: replaying hundreds of old hover locations after a daemon reconnect
// is both semantically wrong and can fill a TUI's PTY input queue. Button,
// release, drag-end and wheel reports are deliberately NOT ephemeral.
function isMouseMotionReport(data) {
  const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data);
  if (sgr) {
    const code = Number(sgr[1]);
    return (code & 32) !== 0 && (code & 3) === 3;
  }
  // A complete legacy X10 report is exactly ESC [ M Cb Cx Cy. Requiring the
  // complete boundary prevents a batched durable suffix from being discarded
  // together with a leading hover report.
  if (data.startsWith("\x1b[M") && data.length === 6) {
    const code = data.charCodeAt(3) - 32;
    return (code & 32) !== 0 && (code & 3) === 3;
  }
  return false;
}

function queueMouseMotionInput(view, data) {
  // One latest-position sample per paint is enough for a pointer. This bounds
  // any-motion mode (?1003) even when Chrome produces many pointer events in a
  // single frame; the server/daemon have the same ephemeral drop semantics as
  // a second line of defence.
  view.pendingMouseMotionData = data;
  if (view.mouseMotionFrame) return;
  view.mouseMotionFrame = window.requestAnimationFrame(() => {
    view.mouseMotionFrame = null;
    if (view.disposed) return;
    const latest = view.pendingMouseMotionData;
    view.pendingMouseMotionData = null;
    if (latest) sendTerminalInput(view, latest, { ephemeral: true });
  });
}

function cancelPendingMouseMotionInput(view) {
  if (view.mouseMotionFrame) {
    window.cancelAnimationFrame(view.mouseMotionFrame);
    view.mouseMotionFrame = null;
  }
  view.pendingMouseMotionData = null;
}

// In read (normal) mode the agent must not capture the mouse, so drag selects
// text and clicks position the OS cursor; in edit mode the focused terminal gets
// back the mouse protocol its agent requested (tracked via onProtocolChange).
export function applyTerminalMouseMode(view) {
  const cm = terminalCoreMouseService(view);
  if (!cm) return;
  const isActive =
    layoutSlice.get().activeWindow.type === "terminal" &&
    layoutSlice.get().activeWindow.terminalId === view.sessionId;
  const onAlt = view.terminal?.buffer?.active?.type === "alternate";
  // On the ALTERNATE screen the agent owns the whole display (it's a full-screen
  // TUI), so it must keep the mouse protocol it requested — then the wheel
  // reaches it as real mouse-wheel events and the TUI scrolls its OWN content.
  // On the MAIN screen, gate by vim mode: read mode forces NONE so drag selects
  // text and the wheel scrolls the viewer's scrollback.
  const giveAgentTheMouse = onAlt || (layoutSlice.get().vimMode === "edit" && isActive);
  const desired = giveAgentTheMouse ? view.appMouseProtocol || "NONE" : "NONE";
  if (cm.activeProtocol === desired) return;
  view.suppressMouseProtocolTracking = true;
  try {
    cm.activeProtocol = desired;
  } catch {
    /* xterm internal shape changed */
  }
  view.suppressMouseProtocolTracking = false;
}

// Remember the protocol the agent asks for so edit mode can restore it after
// read mode forced it to NONE. Ignores our own gating writes.
function watchTerminalMouseProtocol(view) {
  const cm = terminalCoreMouseService(view);
  if (cm?.onProtocolChange) {
    cm.onProtocolChange(() => {
      if (view.suppressMouseProtocolTracking) return;
      view.appMouseProtocol = cm.activeProtocol;
      applyTerminalMouseMode(view);
    });
  }
  // Re-gate when the agent enters/leaves the alternate screen (main<->alt), so
  // the alt-screen TUI keeps its mouse and the wheel forwards to it.
  view.terminal?.buffer?.onBufferChange?.(() => applyTerminalMouseMode(view));
}

// --- Wheel + scrollback ---
// How aggressively the wheel scrolls (lines per OS-delta unit). Tunable while we
// dial in the feel; the old `ceil(deltaY/32)` crawled at ~1 line/notch.
const WHEEL_PIXEL_GAIN = 1.5;

const WHEEL_LINE_GAIN = 3;

// On the ALTERNATE screen there is no xterm scrollback — the agent owns the
// whole display, so the wheel must reach it as real mouse-wheel reports and let
// the TUI scroll its own content. We translate the wheel delta to a line count
// the same way the main screen does (wheelEventToLines: deltaMode-aware, with
// trackpad deltas accumulating) and forward that many wheel "notches", so the
// alt screen feels as fast as native scrollback instead of xterm's stock
// 1-notch-per-tick crawl. triggerMouseEvent encodes with whatever protocol the
// agent negotiated (SGR/X10). CoreMouseButton.WHEEL = 4; Action UP = 0, DOWN = 1.
const CORE_MOUSE_WHEEL_BUTTON = 4;

const CORE_MOUSE_ACTION_UP = 0;

const CORE_MOUSE_ACTION_DOWN = 1;

const ALT_WHEEL_MAX_NOTCHES = 12;

// `gg`/`G` on the ALTERNATE screen can't seek — the agent owns the buffer and we
// only speak wheel notches to it — so a jump is a long burst in that direction.
// Big enough to cross a TUI's scrollback in one press, small enough that the
// reports stay a sane write to the pty.
const ALT_JUMP_NOTCHES = 64;

// Map the wheel event to a terminal cell so the forwarded mouse report carries a
// plausible position (TUIs scroll the focused view regardless, but send valid
// coords). Falls back to 1,1.
function wheelEventCellCoords(view, event) {
  const t = view.terminal;
  const screen = view.wrapper?.querySelector(".xterm-screen");
  if (!screen || !t.cols || !t.rows) return { col: 1, row: 1, x: 1, y: 1 };
  const r = screen.getBoundingClientRect();
  const col = Math.min(t.cols, Math.max(1, Math.ceil(((event.clientX - r.left) / Math.max(1, r.width)) * t.cols)));
  const row = Math.min(t.rows, Math.max(1, Math.ceil(((event.clientY - r.top) / Math.max(1, r.height)) * t.rows)));
  return { col, row, x: 1, y: 1 };
}

// Forward `lines` worth of mouse-wheel notches to a mouse-tracking alt-screen
// agent so its own view scrolls. Returns false (caller falls back to xterm's
// native handling) if the agent isn't currently tracking the mouse. The onData
// handler passes these reports through in BOTH vim modes, so the wheel scrolls
// even in read/normal mode.
function sendAgentWheelNotches(view, coords, action, count, maxNotches = ALT_WHEEL_MAX_NOTCHES) {
  const cm = terminalCoreMouseService(view);
  if (!cm?.areMouseEventsActive || count < 1) return false;
  const notches = Math.min(maxNotches, count);
  for (let i = 0; i < notches; i += 1) {
    const sent = triggerTerminalMouseEvent(view, {
      ...coords,
      button: CORE_MOUSE_WHEEL_BUTTON,
      action,
      ctrl: false,
      alt: false,
      shift: false,
    });
    if (!sent) return false;
  }
  return true;
}

function forwardWheelToAgent(view, event, lines) {
  if (!lines) return false;
  const action = lines < 0 ? CORE_MOUSE_ACTION_UP : CORE_MOUSE_ACTION_DOWN;
  return sendAgentWheelNotches(view, wheelEventCellCoords(view, event), action, Math.abs(lines));
}

// Keyboard scroll (j/k, arrows, Ctrl-d/u) on the alternate screen: there's no
// wheel event, so aim at the terminal centre and forward `lines` wheel notches
// in the given direction (direction: +1 = down, -1 = up — matches j/k). Lets the
// vim-nav keys scroll a full-screen TUI agent just like the mouse wheel does.
function forwardAgentScroll(view, direction, lines, maxNotches = ALT_WHEEL_MAX_NOTCHES) {
  const t = view.terminal;
  const coords = {
    col: Math.max(1, Math.ceil((t.cols || 1) / 2)),
    row: Math.max(1, Math.ceil((t.rows || 1) / 2)),
    x: 1,
    y: 1,
  };
  const action = direction < 0 ? CORE_MOUSE_ACTION_UP : CORE_MOUSE_ACTION_DOWN;
  return sendAgentWheelNotches(view, coords, action, Math.abs(lines) || 1, maxNotches);
}

// Convert a wheel event to a signed line count, honoring deltaMode. Fractional
// pixel deltas (trackpads) accumulate so small flicks still register.
function wheelEventToLines(view, event) {
  const t = view.terminal;
  let raw;
  if (event.deltaMode === 1) {
    raw = event.deltaY * WHEEL_LINE_GAIN; // OS reports lines
  } else if (event.deltaMode === 2) {
    raw = event.deltaY * (t.rows || 1); // pages
  } else {
    const screen = view.wrapper?.querySelector(".xterm-screen");
    const cellHeight = screen && t.rows ? screen.clientHeight / t.rows : 18;
    raw = (event.deltaY / (cellHeight || 18)) * WHEEL_PIXEL_GAIN;
  }
  view.wheelLineRemainder = (view.wheelLineRemainder || 0) + raw;
  const lines = Math.trunc(view.wheelLineRemainder);
  view.wheelLineRemainder -= lines;
  return lines;
}

export function scrollTerminalView(view, direction, lines = TERMINAL_KEY_SCROLL_LINES) {
  if (!view?.terminal) return false;

  // Alternate screen (full-screen TUI agent): no native scrollback to move, so
  // forward the scroll to the agent as mouse-wheel notches — the same path the
  // mouse wheel uses. This is what makes j/k/arrows/Ctrl-d-u scroll the agent in
  // read/normal mode (returning true here keeps scrollActiveWindow from falling
  // through to the reader pane).
  if (view.terminal.buffer?.active?.type === "alternate") {
    return forwardAgentScroll(view, direction, lines);
  }

  const before = view.terminal.buffer?.active?.viewportY;
  const amount = Math.max(1, Math.round(lines)) * direction;
  if (!view.renderPaused) anchorXtermScrollbar(view.terminal);
  view.terminal.scrollLines(amount);
  const after = view.terminal.buffer?.active?.viewportY;
  if (after !== before) {
    // The DOM renderer can leave the leftmost cells un-repainted after a
    // viewport scroll, leaving stale glyphs from the pre-scroll frame in
    // column 0-1. Force a full repaint of the visible rows to clear them.
    scheduleTerminalViewportRefresh(view);
    return true;
  }

  // Already at the top/bottom of the full native scrollback — nothing above to
  // fetch (the complete transcript is in xterm's buffer).
  return false;
}

// `gg` / `G` on a terminal: jump to the very top of the native scrollback, or
// back down to the live bottom. Returns true when the terminal owned the key, so
// the caller doesn't fall through to another window's scroller. Reports true even
// when already parked at that end — the intent was handled, there just was
// nowhere to go.
export function scrollTerminalViewTo(view, position) {
  if (!view?.terminal) return false;

  // Alternate screen (full-screen TUI agent): xterm holds no scrollback for it,
  // so the jump goes to the agent as a long wheel burst — the same path j/k and
  // the wheel take, just far more notches.
  if (view.terminal.buffer?.active?.type === "alternate") {
    return forwardAgentScroll(view, position === "bottom" ? 1 : -1, ALT_JUMP_NOTCHES, ALT_JUMP_NOTCHES);
  }

  if (!view.renderPaused) anchorXtermScrollbar(view.terminal);
  if (position === "bottom") {
    view.terminal.scrollToBottom();
  } else {
    view.terminal.scrollToTop();
  }
  scheduleTerminalViewportRefresh(view);
  return true;
}

// --- Titles + renames ---
// Manual per-terminal window names (persisted as the workspace `terminal`
// item's `title`). Keyed by terminal id — NOT annotated on the session object —
// because the title is recomputed from DIFFERENT session objects across the
// render loop, the `ready`/`terminal` socket messages, etc.; a module-level map
// survives them all and can't be clobbered by a live cwd-derived title.
const terminalCustomTitles = new Map();

// Rebuild the map from the active workspace's terminal items. Returns whether it
// changed, so the delta path can skip a needless repaint. Called on (re)open and
// on every same-workspace delta (a rename may arrive from another tab).
export function refreshTerminalCustomTitles() {
  const sig = () => JSON.stringify([...terminalCustomTitles.entries()].sort());
  const before = sig();
  terminalCustomTitles.clear();
  for (const item of activeWorkspace()?.items || []) {
    if (item.type === "terminal" && item.ref?.terminalId && item.title) {
      terminalCustomTitles.set(item.ref.terminalId, item.title);
    }
  }
  return sig() !== before;
}

export function terminalTitle(session) {
  const custom = session?.id ? terminalCustomTitles.get(session.id) : "";
  // A read-only (foreign) terminal keeps saying so in its window title; its
  // notice toasts once per view. So does a host-blocked one (5.12: its summary
  // carries hostProtocol) and a hibernated one (5.22; its banner carries Restore).
  const suffix = session?.readOnly || hostBlockedFromSummary(session) ? " - read-only" : session?.hibernated ? " - hibernated" : "";
  if (custom) return session?.alive ? `${custom}${suffix}` : `${custom} - exited`;
  const cwdName = session?.cwd ? basename(session.cwd) : "";
  if (!session?.alive) return cwdName ? `${cwdName} - exited` : "exited";
  return `${cwdName || "shell"}${suffix}`;
}

export function updateAgentSessionDisplay(view, session) {
  if (!view) return;
  if (session) view.session = session;

  const rawId = session?.agentRecovery?.sessionId;
  const sessionId = typeof rawId === "string" ? rawId.trim() : "";
  const provider =
    session?.agentRecovery?.provider === "claude"
      ? "Claude"
      : session?.agentRecovery?.provider === "codex"
        ? "Codex"
        : session?.agentRecovery?.provider === "cursor"
          ? "Cursor"
          : "Agent";

  view.agentSessionId = sessionId || null;
  view.agentSessionProvider = provider;
  view.agentSessionEl.hidden = !sessionId;
  view.agentSessionIdEl.textContent = sessionId;
  view.agentSessionIdEl.title = sessionId ? `${provider} session ID: ${sessionId}` : "";
  view.agentSessionCopyButton.title = `Copy ${provider} session ID`;
  view.agentSessionCopyButton.setAttribute("aria-label", `Copy ${provider} session ID`);
  syncAgentForkButton(view);
  syncAgentSupportBadge(view, session);
  syncShellIntegrationBadge(view, session);
  syncHibernatedBanner(view);
  syncHostBlockedBanner(view);
  windowDescriber()?.refresh(view);
}

// --- Agent support badge (agent-adapters.js, phase 3 increment 3.23) ---
// The server rates each agent CLI's version and stores ok / untested /
// degraded and puts its kind's rating on the summary as agentSupport
// {version, level, reason}. Only "degraded" (a known-broken version, a needed
// capability missing, a store recovery cannot read) shows the badge, its
// reason as the title. "untested" (a CLI past the tested range, as after every
// auto-update), "ok" and a summary without the field (an older server) show
// nothing.
function syncAgentSupportBadge(view, session) {
  const badge = view?.agentSupportEl;
  if (!badge) return;
  const support = session?.agentSupport;
  const degraded = support?.level === "degraded";
  const reason = typeof support?.reason === "string" ? support.reason.trim() : "";
  badge.hidden = !degraded;
  badge.title = degraded ? reason || "This agent CLI is degraded" : "";
}

// --- Shell integration badge (phase 3 increment 3.24) ---
// The summary's shellIntegration {shell, state}: agent status, cwd and hooks
// come from the generated zsh rc, so a terminal running another shell
// ("unsupported") says so in its header, Phase 0's notice sentence as the
// title. "active", "pending" and a summary without the field (an older
// server) show nothing; the one-time notice (noticeNonZshShell) stays.
function syncShellIntegrationBadge(view, session) {
  const badge = view?.shellIntegrationEl;
  if (!badge) return;
  const integration = session?.shellIntegration;
  const unsupported = integration?.state === "unsupported";
  const name = typeof integration?.shell === "string" && integration.shell ? integration.shell : "this shell";
  badge.hidden = !unsupported;
  badge.title = unsupported ? `Shell integration (agent status, cwd, hooks) needs zsh; this ${name} terminal works without it.` : "";
}

// --- Hibernated terminals (POST /api/terminals/:id/wake, phase 5 increment 5.22) ---
// A summary's `hibernated` {at, idleSince, by} (never on a review terminal):
// the server ended its daemon, shell and agent and kept the history. Its window
// shows "Hibernated (idle 3h) — Enter or [Restore]" over the history while it
// is edited ("— i then Enter, or" otherwise: CSS on the wrapper's
// .window-editing, so a mode change needs no re-render) and types nothing
// (window.js sendTerminalInput/sendTerminalKey refuse while
// view.hibernated). Only the user wakes it: Restore, or Enter in edit mode,
// which is consumed (never forwarded, so the resumed agent never gets an empty
// submit). Never a workspace switch, a reconnect or a timer. The answer's
// summary clears the banner and the fresh shell streams on the same socket; a
// refusal shows the server's sentence in the banner.
// Ids with a wake out, and the last refusal per id: module-level, like
// forksInFlight, so a view rebuilt meanwhile still shows them.
const wakesInFlight = new Set();
const wakeErrors = new Map();
let hibernatedTick = null;

function idleFor(ms) {
  const minutes = Math.floor(ms / 60000);
  if (!(minutes >= 1)) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function hibernatedLead(hibernated) {
  const since = Date.parse(hibernated?.idleSince || "");
  return hibernated?.by === "idle" && Number.isFinite(since) ? `Hibernated (idle ${idleFor(Date.now() - since)})` : "Hibernated";
}

function syncHibernatedBanner(view) {
  if (!view || view.disposed) return;
  const hibernated = view.session?.hibernated;
  const shown = hibernated && typeof hibernated === "object" && !view.session?.review ? hibernated : null;
  if (!shown) {
    if (view.hibernated) wakeErrors.delete(view.sessionId);
    view.hibernated = null;
    if (view.hibernatedEl && !view.hibernatedEl.hidden) view.hibernatedEl.hidden = true;
    return;
  }
  view.hibernated = shown;
  if (!view.hibernatedEl) {
    const banner = document.createElement("div");
    banner.className = "terminal-hibernated";
    banner.setAttribute("role", "status");
    const text = document.createElement("span");
    text.className = "terminal-hibernated-text";
    const lead = document.createElement("span");
    lead.className = "terminal-hibernated-lead";
    // Which key wakes it depends on the mode: only an edit-mode Enter does.
    const keys = document.createElement("span");
    keys.className = "terminal-hibernated-keys";
    const editKeys = document.createElement("span");
    editKeys.className = "terminal-hibernated-key-edit";
    editKeys.textContent = " Enter or";
    const normalKeys = document.createElement("span");
    normalKeys.className = "terminal-hibernated-key-normal";
    normalKeys.textContent = " i then Enter, or";
    keys.append(editKeys, normalKeys);
    text.append(lead, keys);
    const restore = document.createElement("button");
    restore.type = "button";
    restore.className = "terminal-hibernated-restore";
    restore.textContent = "Restore";
    restore.title = "Start a fresh shell over this history and resume its agent";
    // Never takes the keyboard on a click: the wrapper's click activates the
    // window (and its xterm in edit mode) as any click in it does.
    restore.addEventListener("mousedown", (event) => event.preventDefault());
    restore.addEventListener("click", () => {
      if (restore.getAttribute("aria-disabled") !== "true") void wakeHibernatedTerminal(view);
    });
    const error = document.createElement("span");
    error.className = "terminal-hibernated-error";
    banner.append(text, restore, error);
    // In the wrapper, not the body: out of the grid's rows (no refit) and
    // fixed while a letterboxed body scrolls.
    view.wrapper.append(banner);
    view.hibernatedEl = banner;
  }
  const banner = view.hibernatedEl;
  const waking = wakesInFlight.has(view.sessionId);
  const error = wakeErrors.get(view.sessionId) || "";
  // Every inventory frame lands here: write only what changed.
  const put = (el, key, value) => {
    if (el[key] !== value) el[key] = value;
  };
  put(banner, "hidden", false);
  put(banner, "title", `Hibernated ${shown.at ? new Date(shown.at).toLocaleString() : ""}: its shell and agent ended and the history stays. Restore, or Enter in edit mode, starts a fresh shell and resumes the agent.`);
  put(banner.querySelector(".terminal-hibernated-lead"), "textContent", waking ? "Waking…" : `${hibernatedLead(shown)} —`);
  put(banner.querySelector(".terminal-hibernated-keys"), "hidden", waking);
  const restore = banner.querySelector(".terminal-hibernated-restore");
  // aria-disabled, not disabled: a disabled button drops focus to <body>.
  put(restore, "hidden", waking);
  if (restore.getAttribute("aria-disabled") !== String(waking)) restore.setAttribute("aria-disabled", String(waking));
  const errorEl = banner.querySelector(".terminal-hibernated-error");
  put(errorEl, "hidden", !error);
  put(errorEl, "textContent", error ? `Couldn't wake it. ${error}` : "");
  // The idle age moves: a minute tick while any banner shows, which ends itself.
  if (!hibernatedTick) {
    hibernatedTick = window.setInterval(() => {
      const views = [...terminalViews.values()].filter((v) => v.hibernated && !v.disposed);
      if (!views.length) {
        window.clearInterval(hibernatedTick);
        hibernatedTick = null;
      }
      for (const v of views) syncHibernatedBanner(v);
    }, 60000);
  }
}

function wakeFailureMessage(status, payload) {
  if (typeof payload?.error === "string" && payload.error.trim()) return payload.error.trim();
  if (status === 404) return "This server cannot wake terminals; restart it to update.";
  return status ? `The server answered ${status}.` : "The server could not be reached.";
}

async function wakeHibernatedTerminal(view) {
  const id = view?.sessionId;
  if (!id || view.disposed || !view.hibernated || wakesInFlight.has(id)) return;
  wakesInFlight.add(id);
  wakeErrors.delete(id);
  syncHibernatedBanner(view);
  let summary = null;
  let error = "";
  try {
    const payload = await apiFetch(`/api/terminals/${encodeURIComponent(id)}/wake`, { method: "POST", json: {} });
    if (payload?.ok === true && payload.terminal?.id === id) summary = payload.terminal;
    else error = wakeFailureMessage(200, payload);
  } catch (failure) {
    if (failure?.status === 409 && failure.code === "not-hibernated") {
      // Woken already (another tab, or this banner came from a stale frame).
      const { hibernated: _gone, ...awake } = terminalViews.get(id)?.session || view.session || { id };
      summary = awake;
    } else error = wakeFailureMessage(failure?.status || 0, failure?.body);
  } finally {
    wakesInFlight.delete(id);
  }
  if (error) wakeErrors.set(id, error);
  if (summary) mergeTerminalInventory([summary]);
  // The view may have been rebuilt (a workspace round trip) while it was out.
  syncHibernatedBanner(terminalViews.get(id));
}

// --- Host-blocked terminals (a daemon of another protocol, phase 5 increment 5.12) ---
// A ptyhost daemon outside this server's protocol range (started by a newer
// version before a rollback, or one past a minimum raise) keeps running and
// capturing; the server serves its history from disk, never links to it and
// answers each input or key with input-refused. Three sources say so: `ready`'s
// hostBlocked {daemonVersion, supported} on each connect (its absence clears
// the state: a server that speaks that version), the host-blocked frame when
// it blocks while viewed, and the summary's hostProtocol (blocked sessions
// only; an inventory never clears it). The window shows "Started by a
// different version (protocol vN); still running and capturing. …
// [Keep read-only] [End session]" and sends nothing (window.js
// sendTerminalInput/sendTerminalKey refuse while view.hostBlocked). Keep
// read-only hides the banner for this view; input stays refused and the title
// says read-only. End session is the window's close (closeTerminal, the DELETE
// that ends the daemon). Its buttons never take focus; absent fields (an older
// server) show nothing.
function hostBlockedFromSummary(session) {
  return session && Object.hasOwn(session, "hostProtocol") ? { daemonVersion: session.hostProtocol } : null;
}

function setHostBlocked(view, info) {
  if (!view || view.disposed) return;
  if (info && typeof info === "object") {
    view.hostBlocked = { daemonVersion: Number.isInteger(info.daemonVersion) ? info.daemonVersion : null };
    // A block after `ready` (the frame): the title says read-only at once, as
    // the next summary (its hostProtocol) would.
    if (view.session && !hostBlockedFromSummary(view.session)) {
      view.session = { ...view.session, hostProtocol: view.hostBlocked.daemonVersion };
      view.titleEl.textContent = terminalTitle(view.session);
    }
  } else {
    view.hostBlocked = null;
    view.hostBlockedDismissed = false;
  }
  syncHostBlockedBanner(view);
}

function hostBlockedTemplate(view) {
  const version = view.hostBlocked.daemonVersion;
  const protocol = version === null ? "an unknown protocol" : `protocol v${version}`;
  const target = version === null ? "the version that started it" : `a version supporting v${version}`;
  return html`<span class="terminal-host-blocked-text">Started by a different version (${protocol}); still running and capturing. Update or roll back to ${target} to type here.</span>
    <button type="button" class="terminal-host-blocked-keep" data-host-blocked="keep" title="Hide this; the terminal stays read-only here">Keep read-only</button>
    <button type="button" class="terminal-host-blocked-end" data-host-blocked="end" title="End its shell and agent (the window closes)">End session</button>`;
}

function syncHostBlockedBanner(view) {
  if (!view || view.disposed) return;
  if (!view.hostBlocked) {
    const fromSummary = hostBlockedFromSummary(view.session);
    if (fromSummary) view.hostBlocked = { daemonVersion: Number.isInteger(fromSummary.daemonVersion) ? fromSummary.daemonVersion : null };
  }
  if (!view.hostBlocked || view.hostBlockedDismissed) {
    if (view.hostBlockedEl && !view.hostBlockedEl.hidden) view.hostBlockedEl.hidden = true;
    return;
  }
  if (!view.hostBlockedEl) {
    const banner = document.createElement("div");
    banner.className = "terminal-host-blocked";
    banner.setAttribute("role", "status");
    // Never takes the keyboard on a click: the wrapper's click activates the
    // window as any click in it does.
    banner.addEventListener("mousedown", (event) => {
      if (event.target.closest("button")) event.preventDefault();
    });
    banner.addEventListener("click", (event) => {
      const action = event.target.closest("button")?.dataset.hostBlocked;
      if (action === "keep") {
        view.hostBlockedDismissed = true;
        syncHostBlockedBanner(view);
      } else if (action === "end") {
        closeTerminal(view.sessionId).catch((error) => reportError(error, { title: "Couldn't end the session" }));
      }
    });
    // In the wrapper, not the body: out of the grid's rows (no refit).
    view.wrapper.append(banner);
    view.hostBlockedEl = banner;
  }
  if (view.hostBlockedEl.hidden) view.hostBlockedEl.hidden = false;
  render(hostBlockedTemplate(view), view.hostBlockedEl);
}

// --- Fork (POST /api/terminals/:id/fork) ---
// The chip's Fork button opens a NEW window whose agent continues this
// conversation under a new session id (the CLI's native fork), in the same
// folder, placed right after this window, and moves focus there. The server
// owns every refusal (agent-fork.js); the FE only decides visibility.
const AGENT_FORK_ICON =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="5" r="2.2"/><circle cx="18" cy="5" r="2.2"/><circle cx="12" cy="19" r="2.2"/><path d="M6 7.2v1.3a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.2"/><path d="M12 11.5v5.3"/></svg>';
const AGENT_FORK_TITLE = "Fork: a new window continues this conversation from its last saved step (same folder)";
const AGENT_FORK_EXITED_TITLE = "Fork last session";
const AGENT_FORK_ASSUMED_NOTE = " · full access assumed (source's permission mode wasn't recorded)";
// Source terminal ids with a fork request out. Module-level, not on the view: a
// workspace switch disposes the view mid-request, and the view rebuilt on the
// way back must still show the button disabled.
const forksInFlight = new Set();

// The providers this server forks: /api/config features.agentFork is a comma
// list ("claude,codex"), "off" when disabled, absent on a server without Fork.
function agentForkProviders() {
  return new Set(
    String(workspaceSlice.get().config?.features?.agentFork || "")
      .split(",")
      .map((provider) => provider.trim())
      .filter(Boolean),
  );
}

function syncAgentForkButton(view) {
  const button = view?.agentSessionForkButton;
  if (!button) return;
  const session = view.session;
  const recovery = session?.agentRecovery;
  // A live pty (the server answers `gone` otherwise) with a session id; a
  // running or prompt-open agent still shows it, undimmed.
  const visible =
    Boolean(view.agentSessionId) &&
    session?.alive !== false &&
    !view.localOnly &&
    !session?.review &&
    agentForkProviders().has(recovery?.provider);
  button.hidden = !visible;
  button.disabled = forksInFlight.has(view.sessionId);
  // The agent quit (zsh is back): the fork resumes its last conversation.
  const label = recovery?.foregroundActive === false ? AGENT_FORK_EXITED_TITLE : AGENT_FORK_TITLE;
  button.title = label;
  button.setAttribute("aria-label", label);
}

// Where the keyboard was when Fork was clicked. The answer can take seconds;
// it moves focus to the fork only if the user has not moved on since (made
// another window active, or put the caret in a terminal, a window title or any
// text field): a late answer must never pull keystrokes meant elsewhere into
// normal mode or into the fork (the renderWindows focus invariant).
const windowRefKey = (ref) => `${ref?.type || ""}:${ref?.terminalId || ref?.fileId || ""}`;

function forkFocusMark() {
  return { element: document.activeElement, window: windowRefKey(layoutSlice.get().activeWindow) };
}

function movedOnSinceForkClick(mark) {
  if (windowRefKey(layoutSlice.get().activeWindow) !== mark.window) return true;
  const element = document.activeElement;
  // The disabled button drops focus to <body>: still where the click left it.
  if (!element || element === mark.element || element === document.body) return false;
  if (element.classList?.contains("window-title-input")) return true;
  if ([...terminalViews.values()].some((view) => view.body?.contains(element))) return true;
  return element.isContentEditable === true || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName);
}

// What the status line says for a refused or failed fork. The server's 409
// sentence names the window; a 404 without JSON is a server that predates the
// route (this page is newer than the running server).
function agentForkFailureMessage(status, payload, sourceTitle) {
  if (status === 503) return "Server is restarting. Try again in a moment.";
  if (status === 404 && !payload) return "Restart the server to enable Fork";
  if (typeof payload?.error === "string" && payload.error.trim()) return payload.error.trim();
  return `Couldn't fork ${sourceTitle} (HTTP ${status}).`;
}

// One click, one request: a plain fetch, never fetchResilient and never
// retried (a replayed fork is a second window and a second agent).
async function forkTerminalWindow(view) {
  const sourceId = view?.sessionId;
  if (!sourceId || view.disposed || forksInFlight.has(sourceId)) return;
  const workspace = activeWorkspace();
  if (!workspace?.key) {
    setStatus("Open a workspace first");
    return;
  }
  const workspaceKey = workspace.key;
  const source = terminalsSlice.get().allTerminals.find((terminal) => terminal?.id === sourceId) || view.session;
  const sourceTitle = terminalCustomTitles.get(sourceId) || basename(source?.cwd || "") || "this window";
  const body = { workspaceId: workspaceKey };
  const cols = Math.round(Number(view.terminal?.cols));
  const rows = Math.round(Number(view.terminal?.rows));
  if (Number.isFinite(cols) && cols > 0) body.cols = cols;
  if (Number.isFinite(rows) && rows > 0) body.rows = rows;

  const focusMark = forkFocusMark();
  forksInFlight.add(sourceId);
  syncAgentForkButton(terminalViews.get(sourceId));
  setStatus(`Forking ${sourceTitle}…`);
  let response;
  let payload = null;
  try {
    response = await fetch(`/api/terminals/${encodeURIComponent(sourceId)}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    payload = await response.json().catch(() => null);
  } catch {
    setStatus(`Couldn't reach the server to fork ${sourceTitle}.`);
    return;
  } finally {
    forksInFlight.delete(sourceId);
    // The view may have been rebuilt (a workspace round trip) while it was out.
    syncAgentForkButton(terminalViews.get(sourceId));
  }

  const fork = payload?.terminal;
  if (!response.ok || payload?.ok !== true || !fork?.id) {
    setStatus(agentForkFailureMessage(response.status, payload, sourceTitle));
    return;
  }

  const forkTitle = (typeof payload.title === "string" && payload.title.trim()) || terminalTitle(fork);
  const shown = workspaceSlice.get().activeWorkspaceKey === workspaceKey;
  // The server attached the item with this title before answering; its delta
  // may not be here yet, so name the window now rather than flash its folder.
  if (shown && payload.title) terminalCustomTitles.set(fork.id, forkTitle);
  mergeTerminalInventory([fork]);
  if (!placeTerminalAfter(fork, sourceId, { workspaceKey, focus: !movedOnSinceForkClick(focusMark) })) {
    // The source's workspace is not the one loaded on screen (the user left
    // it, or its terminals are still loading): the fork is placed there and
    // becomes its focused window for when it shows, but nothing here moves.
    layoutSlice.get().activeWindowByGroup[workspaceKey] = { type: "terminal", terminalId: fork.id, fileId: null };
    saveStateSoon();
  }
  setStatus(`Forked ${sourceTitle} → ${forkTitle}${payload.assumedPermission ? AGENT_FORK_ASSUMED_NOTE : ""}`);
}

// Optimistic window rename: paint the new name now, command the server, and roll
// back to server truth (syncServerWorkspaces) if the POST is unacked. The
// reconciling delta is idempotent by item id. Both no-op outside server mode.
function renameTerminalWindow(terminalId, rawTitle) {
  const title = String(rawTitle || "").trim();
  const workspace = activeWorkspace();
  if (!workspace?.isServer) return;
  const item = (workspace.items || []).find(
    (it) => it.type === "terminal" && it.ref?.terminalId === terminalId,
  );
  if (!item) return;
  if (title) terminalCustomTitles.set(terminalId, title);
  else terminalCustomTitles.delete(terminalId);
  renderWindows();
  wsRenameItem(workspace.key, item.id, title).catch((error) => {
    reportError(error, { title: "Couldn't rename the window" });
    syncServerWorkspaces();
  });
}

// --- Activity + completion notify ---
// Among UNVIEWED attention states, waiting (needs input) outranks finished.
function attentionRank(activity = {}) {
  return activity.state === "waiting" ? 2 : 1;
}

// A terminal's CURRENT activity has been "seen" — the user opened its workspace
// while it showed this exact state. Tracked PER TERMINAL (not per workspace) so
// one terminal finishing among several is acknowledged independently.
function terminalIsAcknowledged(terminal) {
  if (!terminal?.id || !terminal.activity) return false;
  return (
    terminalsSlice.get().acknowledgedTerminalActivities[terminal.id] ===
    terminalActivitySignature(terminal.activity)
  );
}

function terminalActivitySignature(activity = {}) {
  // state + transition time uniquely identify an activity instance. pulseUntil
  // is deliberately NOT included: it's derived (updatedAt + 5s) and a server
  // restart restores it as null, so including it invalidated every
  // acknowledgment on deploy — already-viewed completions re-lit blue.
  return [activity.state || "idle", activity.updatedAt || ""].join("|");
}

// Mark every terminal in a workspace as seen at its CURRENT activity (per
// terminal). Opening a workspace settles its completions/prompts so they stop
// sticking on the tab; a later, FRESH finish (new signature) resurfaces.
function acknowledgeTerminalActivity(groupKey) {
  if (groupKey == null) return;
  for (const terminal of terminalsSlice.get().allTerminals) {
    if (!terminal?.id || workspaceKeyForTerminal(terminal) !== groupKey) continue;
    const activity = terminal.activity;
    if (activity && activity.state !== "idle") {
      terminalsSlice.get().acknowledgedTerminalActivities[terminal.id] =
        terminalActivitySignature(activity);
    }
  }
}

function acknowledgeActiveTerminalActivity() {
  acknowledgeTerminalActivity(activeReportGroupKey());
}

function acknowledgeAllTerminalActivities() {
  for (const terminal of terminalsSlice.get().allTerminals) {
    const activity = terminal?.activity;
    if (terminal?.id && activity && activity.state !== "idle") {
      terminalsSlice.get().acknowledgedTerminalActivities[terminal.id] =
        terminalActivitySignature(activity);
    }
  }
}

// The per-workspace tab color is the EFFECTIVE display state across its
// terminals. Keyed by the OWNING workspace (the opaque ws id whose items
// reference the terminal). Priority:
//   1. the highest-priority UNVIEWED attention (waiting > finished) — it STICKS
//      until you open the workspace, even over a still-running sibling, so one
//      of several terminals finishing still turns the tab "completed";
//   2. else "running" (green) — pure ongoing state, shown whenever nothing
//      unviewed outranks it; never dismissed by a glance;
//   3. else idle (no color).
function aggregateTerminalActivities(terminals = []) {
  const byWorkspace = {};
  for (const terminal of terminals) {
    // A dead session can't be working: never let a terminal that died mid-turn
    // (registry can say running/waiting until the server settles it) pin its
    // workspace green. Belt-and-braces with the server-side exit settle — this
    // also covers stale pre-fix registry states.
    if (terminal?.alive === false) continue;
    // Review sessions live on the Reviews page, off the hot path: their
    // activity never colors a workspace tab or sidebar row.
    if (terminal?.review) continue;
    const groupKey = workspaceKeyForTerminal(terminal);
    if (!groupKey) continue;
    (byWorkspace[groupKey] ||= []).push(terminal);
  }

  const activities = {};
  for (const groupKey of Object.keys(byWorkspace)) {
    let attention = null;
    let running = null;
    for (const terminal of byWorkspace[groupKey]) {
      const activity = terminal.activity || {};
      if (activity.state === "running") {
        running = running || activity;
      } else if (
        (activity.state === "waiting" || activity.state === "finished") &&
        !terminalIsAcknowledged(terminal)
      ) {
        const better =
          !attention ||
          attentionRank(activity) > attentionRank(attention) ||
          (attentionRank(activity) === attentionRank(attention) &&
            (Date.parse(activity.pulseUntil || "") || 0) >
              (Date.parse(attention.pulseUntil || "") || 0));
        if (better) attention = activity;
      }
    }
    activities[groupKey] = attention || running || { state: "idle" };
  }
  return activities;
}

// Shell integration (agent status, cwd, hooks) lives in the generated zsh rc, so
// a terminal running another shell works without it. Say so once per browser,
// the first time any summary names a non-zsh shell (phase 0 increment 0.7d).
// Every terminal (created, restored at boot or with a workspace) reaches the
// page through updateTerminalInventory below; old servers send `shell` too, and
// a summary without one says nothing. Storage blocked: once per page.
const NON_ZSH_NOTICE_KEY = "report-viewer-non-zsh-notice-v1";
let nonZshNoticeShown = false;

export function noticeNonZshShell(terminals = []) {
  if (nonZshNoticeShown) return false;
  const other = terminals.find((terminal) => {
    const shell = typeof terminal?.shell === "string" ? terminal.shell.split("/").filter(Boolean).pop() : "";
    return Boolean(shell) && shell !== "zsh";
  });
  if (!other) return false;
  nonZshNoticeShown = true;
  try {
    if (localStorage.getItem(NON_ZSH_NOTICE_KEY)) return false;
    localStorage.setItem(NON_ZSH_NOTICE_KEY, "1");
  } catch {
    // Storage unavailable: the page flag above still makes it once per page.
  }
  const name = other.shell.split("/").filter(Boolean).pop();
  reportNotice(`Shell integration (agent status, cwd, hooks) needs zsh; this ${name} terminal works without it.`);
  return true;
}

// The probe-mode seam (/api/config instance.mode "probe" only): a probe sets
// window.__terminalInventoryTransform(terminals) -> terminals to inject
// summaries. Every inventory updateTerminalInventory takes goes through it (the
// pushed frames, both polls, and the per-terminal merges, which between two
// silent pushes would otherwise keep a raw summary), so it must be idempotent.
// window.__reapplyTerminalInventory() (startTerminalActivityPolling) re-runs
// the last server inventory through it.
function probeInventoryTransform(terminals) {
  if (workspaceSlice.get().config?.instance?.mode !== "probe") return terminals;
  const transform = window.__terminalInventoryTransform;
  if (typeof transform !== "function") return terminals;
  try {
    const out = transform(terminals);
    return Array.isArray(out) ? out : terminals;
  } catch (error) {
    console.error("[terminals] __terminalInventoryTransform:", error);
    return terminals;
  }
}

// options.acknowledgeAll: the page's first inventory (every current state is
// seen; nothing toasts). options.quiet: a full resync after the tab was hidden
// or the events socket reconnected. Its states apply and unseen attention keeps
// coloring the tabs, but no "Work completed" toast arms and the stops chip
// takes it as a baseline (`detail.baseline`), as a hidden tab's poll absorbed
// such transitions before.
export function updateTerminalInventory(terminals = [], options = {}) {
  terminals = probeInventoryTransform(terminals);
  // Read before the acknowledgement below completes it: everything seen up to
  // and including the first full inventory is the page's silent baseline, and
  // so is a quiet resync.
  const baseline = !terminalsSlice.get().terminalActivityBaselineComplete || options.quiet === true;
  terminalsSlice.set({ allTerminals: terminals });
  noticeNonZshShell(terminals);
  windowDescriber()?.prune(terminals.map((terminal) => terminal?.id));
  for (const terminal of terminals) {
    const view = terminalViews.get(terminal?.id);
    if (view) updateAgentSessionDisplay(view, terminal);
  }

  // Per-terminal transition detection: each terminal's finish notifies
  // individually (the per-workspace tab shows ONE state, so it can't represent
  // every terminal). Track each terminal's last-seen state by id.
  const previousStates = terminalsSlice.get().terminalStatesById;
  const nextStates = {};
  const transitions = [];
  for (const terminal of terminals) {
    if (!terminal?.id) continue;
    const nextState = terminal.activity?.state || "idle";
    nextStates[terminal.id] = nextState;
    const prevState = previousStates[terminal.id];
    // A terminal first seen this session sets its baseline silently — its
    // current state isn't news.
    if (prevState === undefined || prevState === nextState) continue;
    transitions.push({ terminal, prevState, nextState });
  }
  terminalsSlice.set({ terminalStatesById: nextStates });

  if (options.acknowledgeAll) {
    acknowledgeAllTerminalActivities();
    terminalsSlice.set({ terminalActivityBaselineComplete: true });
  } else if (options.quiet) {
    for (const { terminal } of transitions) clearPendingFinishToast(terminal.id);
    acknowledgeActiveTerminalActivity();
  } else {
    notifyTerminalWorkCompleted(transitions);
    acknowledgeActiveTerminalActivity();
  }
  // Aggregate AFTER acknowledgment so a just-viewed completion immediately drops
  // to the running/idle state (the tab reverts from "completed" to green).
  terminalsSlice.set({ terminalActivities: aggregateTerminalActivities(terminalsSlice.get().allTerminals) });
  refreshReportActivityIndicators();
  scheduleTerminalPulseRefresh();
  // An OS-notification deep link may be waiting on terminals to load.
  tryResolveOpenTarget();
  // The stopped-sessions chip (widgets/agent-stops.js) derives its rows from
  // terminalsSlice.allTerminals; an event instead of an import keeps it off this module.
  window.dispatchEvent(new CustomEvent("terminals:inventory", { detail: { baseline } }));
}

// Fire once per TERMINAL transition INTO "finished" — keyed by terminal id, not
// the workspace aggregate, so one agent finishing notifies even while a sibling
// in the same workspace is still running. COALESCED: the toast is held for a
// debounce window and cancelled if the agent goes running/idle within it, so a
// multi-phase run toasts once it has actually settled (mirrors the server's
// OS-push coalescing). It shows ONLY when you're in the app but NOT looking at
// this terminal — you don't need a toast for an agent you're watching, and when
// the page is unfocused the server OS push (gated on focus) covers the away case.
// terminal id -> the held toast's timer.
const pendingFinishToasts = {};

function notifyTerminalWorkCompleted(transitions = []) {
  if (!terminalsSlice.get().terminalActivityBaselineComplete) return;

  for (const { terminal, nextState } of transitions) {
    // A new turn / idle before the window elapses cancels the pending toast.
    if (nextState !== "finished") {
      clearPendingFinishToast(terminal.id);
      continue;
    }
    // Hold the toast; re-check "are you looking at it" at FIRE time (you may have
    // switched workspaces or tabbed away during the window).
    clearPendingFinishToast(terminal.id);
    const terminalId = terminal.id;
    pendingFinishToasts[terminalId] = window.setTimeout(() => {
      delete pendingFinishToasts[terminalId];
      maybeToastFinish(terminalId);
    }, AGENT_FINISH_TOAST_DEBOUNCE_MS);
  }
}

function clearPendingFinishToast(terminalId) {
  const timer = pendingFinishToasts[terminalId];
  if (timer) {
    window.clearTimeout(timer);
    delete pendingFinishToasts[terminalId];
  }
}

function maybeToastFinish(terminalId) {
  const terminal = terminalsSlice.get().allTerminals.find((t) => t?.id === terminalId);
  // Settled? If it moved on (running/idle) or the terminal vanished, no toast.
  if (!terminal || terminal.activity?.state !== "finished") return;
  // Review sessions surface only on the Reviews chip/page (their own toast).
  if (terminal.review) return;
  // A turn an API error ended (503, sleep, dropped connection) is not completed
  // work: the stopped-sessions chip raises its own coalesced toast for it.
  if (isAgentStopShape(terminal.activity?.stop)) return;
  // Don't toast what you're looking at (page focused AND this terminal is in the
  // open workspace, terminalsSlice.terminals), and don't toast when unfocused — the OS
  // push handles being away.
  if (!isPageActive() || terminalsSlice.get().terminals.some((t) => t?.id === terminalId)) return;
  // Key by the OWNING workspace (== the tab's key) so findWorkspace resolves
  // under server workspaces (opaque ws id) too — else the body shows the raw
  // report-id. The click visits the terminal itself (visitAgentTerminal).
  const groupKey = workspaceKeyForTerminal(terminal);
  if (!groupKey) return;
  const workspace = findWorkspace(groupKey);
  const label = workspace ? workspaceTitle(workspace) : groupKey;
  // With several terminals in the workspace, say which agent this was.
  const siblings = terminalsSlice.get().allTerminals.filter((t) => workspaceKeyForTerminal(t) === groupKey);
  const kind = terminal.activity?.kind;
  const body = siblings.length > 1 && kind ? `${label} · ${kind}` : label;
  showNotification({
    title: "Work completed",
    body,
    kind: "work",
    onActivate: () => visitAgentTerminal(terminalId),
    notificationId: `agent:${terminalId}`,
  });
}

function mergeTerminalInventory(terminals = [], options = {}) {
  const byId = new Map(terminalsSlice.get().allTerminals.map((terminal) => [terminal.id, terminal]));
  for (const terminal of terminals) {
    if (terminal?.id) {
      byId.set(terminal.id, terminal);
    }
  }
  updateTerminalInventory([...byId.values()], options);
}

function removeTerminalFromInventory(id) {
  updateTerminalInventory(terminalsSlice.get().allTerminals.filter((terminal) => terminal.id !== id));
}

function updateTerminalActivity(id, activity = {}) {
  const terminal = terminalsSlice.get().allTerminals.find((item) => item.id === id);
  if (!terminal) return;

  terminal.activity = activity;
  updateTerminalInventory(terminalsSlice.get().allTerminals);
}

function reportActivity(groupKey) {
  return terminalsSlice.get().terminalActivities[groupKey] || null;
}

function hasTerminalPulse(activity = {}) {
  const pulseUntilMs = Date.parse(activity.pulseUntil || "");
  return (
    (activity.state === "finished" || activity.state === "waiting") &&
    pulseUntilMs > Date.now()
  );
}

export function applyReportActivityClasses(element, groupKey) {
  const activity = reportActivity(groupKey) || {};
  element.classList.remove(
    "report-ai-running",
    "report-ai-waiting",
    "report-ai-finished",
    "report-ai-pulse",
  );

  // Nothing on the workspace you're currently viewing — you can see it directly.
  if (activeReportGroupKey() === groupKey) return;

  // The aggregate already resolved the effective display state (an UNVIEWED
  // completion/prompt sticks; else running; else idle), so just paint it.
  if (activity.state === "running") {
    element.classList.add("report-ai-running");
  } else if (activity.state === "waiting") {
    element.classList.add("report-ai-waiting");
  } else if (activity.state === "finished") {
    element.classList.add("report-ai-finished");
  } else {
    return;
  }

  if (hasTerminalPulse(activity)) {
    element.classList.add("report-ai-pulse");
  }
}

function refreshReportActivityIndicators() {
  for (const element of document.querySelectorAll("[data-terminal-group-key]")) {
    applyReportActivityClasses(element, element.dataset.terminalGroupKey);
  }
}

let terminalPulseTimer = null;

function scheduleTerminalPulseRefresh() {
  window.clearTimeout(terminalPulseTimer);

  const pulseEndTimes = Object.values(terminalsSlice.get().terminalActivities)
    .map((activity) => Date.parse(activity?.pulseUntil || ""))
    .filter((time) => Number.isFinite(time) && time > Date.now());
  if (!pulseEndTimes.length) return;

  const nextPulseEnd = Math.min(...pulseEndTimes);
  terminalPulseTimer = window.setTimeout(() => {
    refreshReportActivityIndicators();
    scheduleTerminalPulseRefresh();
  }, Math.max(0, nextPulseEnd - Date.now()));
}

function applyTerminalActivity(view, activity = {}) {
  if (!view) return;
  updateTerminalActivity(view.sessionId, activity);
}

// --- The terminal inventory: pushed (the events socket) or polled ---
// With /api/config eventsSocket the server pushes GET /api/terminals' list on
// events.js's `terminals` topic (a full frame, then deltas, only while this tab
// is visible); `pushedInventory` merges them in the server's order: a changed
// id keeps its place, a new one is appended, as the server's Map adds it. A 5s
// poll stands in while that socket is down (and until its first `ready`). An
// older server keeps the 1.5s poll. Every answer reaches updateTerminalInventory
// through applyServerInventory.
const pushedInventory = new Map();
// The last list the server gave (pushed or polled), before the probe transform.
let lastServerInventory = null;
let inventoryLinkUp = false;
let terminalActivityPollTimer = null;
let fallbackPollTimer = null;
let fallbackPollGeneration = 0;
// Frames applied so far: a GET that a frame overtook is dropped.
let pushedFrameCount = 0;
let hiddenBaselineTimer = null;
let hiddenBaselineReading = false;

// The page's first inventory is its silent baseline (acknowledgeAll), judged
// when it lands: loadTerminalsForActiveWorkspace's GET may have taken it
// already, and the first pushed frame must not then acknowledge what finished
// since (a tab hidden before that frame shows it only on its return).
function applyServerInventory(terminals, options = {}) {
  lastServerInventory = terminals;
  updateTerminalInventory(terminals, terminalsSlice.get().terminalActivityBaselineComplete ? options : { acknowledgeAll: true });
}

// A tab hidden before its first inventory gets no frame until it shows, so it
// reads that baseline over GET (as the first poll did): at start, on a turn
// hidden, and again 1.5s after a failed read, until one lands or it shows.
// Dropped if a frame or another baseline overtook it.
function readHiddenBaseline() {
  window.clearTimeout(hiddenBaselineTimer);
  hiddenBaselineTimer = null;
  if (hiddenBaselineReading || terminalsSlice.get().terminalActivityBaselineComplete || document.visibilityState !== "hidden") return;
  hiddenBaselineReading = true;
  const frames = pushedFrameCount;
  fetchTerminalInventory()
    .then((terminals) => {
      if (pushedFrameCount === frames && !terminalsSlice.get().terminalActivityBaselineComplete) applyServerInventory(terminals);
    })
    .catch(() => {
      hiddenBaselineTimer = window.setTimeout(readHiddenBaseline, TERMINAL_ACTIVITY_POLL_MS);
    })
    .finally(() => {
      hiddenBaselineReading = false;
    });
}

async function fetchTerminalInventory() {
  const response = await fetch("/api/terminals");
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "Unable to load terminal activity.");
  }
  return payload.terminals || [];
}

async function refreshTerminalActivityInventory() {
  applyServerInventory(await fetchTerminalInventory());
}

// A full frame that a turn visible or a (re)connect brought is quiet: what
// changed while the tab was hidden or disconnected is not news. A gap's resync
// and every delta apply as the poll's answers did.
function applyTerminalsFrame(frame, reason) {
  pushedFrameCount += 1;
  if (frame.full === true) {
    pushedInventory.clear();
    for (const terminal of Array.isArray(frame.terminals) ? frame.terminals : []) {
      if (terminal?.id) pushedInventory.set(terminal.id, terminal);
    }
  } else {
    for (const terminal of Array.isArray(frame.changed) ? frame.changed : []) {
      if (terminal?.id) pushedInventory.set(terminal.id, terminal);
    }
    for (const id of Array.isArray(frame.removed) ? frame.removed : []) pushedInventory.delete(id);
  }
  const quiet = frame.full === true && reason !== "resync";
  applyServerInventory([...pushedInventory.values()], quiet ? { quiet: true } : {});
}

function setInventoryLink(up) {
  inventoryLinkUp = up;
  if (up) stopFallbackPoll();
  else startFallbackPoll();
}

function startFallbackPoll() {
  if (fallbackPollTimer) return;
  fallbackPollTimer = window.setInterval(() => {
    const generation = fallbackPollGeneration;
    fetchTerminalInventory()
      .then((terminals) => {
        // The socket came back meanwhile: its full frame is newer than this.
        if (generation === fallbackPollGeneration && !inventoryLinkUp) applyServerInventory(terminals);
      })
      .catch(() => {});
  }, TERMINAL_INVENTORY_FALLBACK_POLL_MS);
}

function stopFallbackPoll() {
  window.clearInterval(fallbackPollTimer);
  fallbackPollTimer = null;
  fallbackPollGeneration += 1;
}

export function startTerminalActivityPolling() {
  window.clearInterval(terminalActivityPollTimer);
  terminalActivityPollTimer = null;
  if (workspaceSlice.get().config?.instance?.mode === "probe") {
    window.__reapplyTerminalInventory = () => applyServerInventory(lastServerInventory || []);
  }
  if (workspaceSlice.get().config?.eventsSocket === true) {
    // Down until the socket's `ready`: a socket that never opens is polled.
    setInventoryLink(false);
    subscribeEventsTopic("terminals", { onFrame: applyTerminalsFrame, onLink: setInventoryLink });
    // So that what finishes while hidden stays unseen (colored) on the return.
    document.addEventListener("visibilitychange", readHiddenBaseline);
    readHiddenBaseline();
    return;
  }
  terminalActivityPollTimer = window.setInterval(() => {
    refreshTerminalActivityInventory().catch(() => {});
  }, TERMINAL_ACTIVITY_POLL_MS);
  refreshTerminalActivityInventory().catch(() => {});
}

// --- Server-authoritative geometry ---
// The focus rule: a sole viewer pushes unconditionally (exactly the pre-P3
// behavior); a multi-viewer controller pushes only while the page is active,
// so a display reconfig hitting an unfocused window can't reshape the pty
// under the window the user is actually watching. A page update-banner.js
// auto-reloaded while hidden pushes nothing (it follows, letterboxed) until it
// is first visible (geometryClaimsHeld, 5.9), then every view refits once.
function canPushGeometry(view) {
  return view.control === true && !view.localOnly && !geometryClaimsHeld() && (view.viewers <= 1 || isPageActive());
}

onGeometryClaimsReleased(() => fitAllTerminals());

// `heal` (healTerminalGeometry only) rides on the resize frame so the server
// can log the repair; old servers ignore the extra field.
export function fitTerminalView(view, { heal = null } = {}) {
  if (!view?.fitAddon || view.renderPaused || !view?.socket || view.socket.readyState !== WebSocket.OPEN) {
    return;
  }
  if (view.localOnly) {
    // Exited terminal: reflow the local xterm only — nothing to control.
    const { cols, rows } = view.terminal;
    view.fitAddon.fit();
    if (!view.webglAddon || cols !== view.terminal.cols || rows !== view.terminal.rows) {
      scheduleTerminalViewportRefresh(view);
    }
    return;
  }
  if (!canPushGeometry(view)) {
    followAuthoritativeGeometry(view); // pin + letterbox; NEVER fits, NEVER sends
    return;
  }

  const beforeCols = view.terminal.cols, beforeRows = view.terminal.rows;
  const wasLetterboxed = view.letterboxed;
  view.fitAddon.fit();
  clearTerminalLetterbox(view);
  if (!view.webglAddon || wasLetterboxed || beforeCols !== view.terminal.cols || beforeRows !== view.terminal.rows) {
    scheduleTerminalViewportRefresh(view);
  }

  const { cols, rows } = view.terminal;
  // A resize reshapes the pty (and any TUI agent redraws to the new geometry),
  // so suppress the redundant resizes that fitAllTerminals() emits on each
  // layout tweak when the grid didn't actually change.
  if (view.lastSentCols === cols && view.lastSentRows === rows) {
    return;
  }
  view.lastSentCols = cols;
  view.lastSentRows = rows;
  view.socket.send(JSON.stringify({ type: "resize", cols, rows, fit: 1, ...(heal ? { heal } : {}) }));
}

// Geometry self-heal. A controller's fit gets no acknowledgement: the dedup
// above trusts that a sent size was applied, so a controller whose grid differs
// from the pty with no resize in flight stays wrong until the next layout
// change, and a TUI drawing for the pty's wider grid lands every column jump
// past the edge on the last column (2026-10-29: a window restored from expanded
// kept its pty at the expanded 255x66 while showing 136x41; the trigger was
// never reproduced). Every sweep compares each live view with the
// authoritative size; a mismatch seen on two consecutive sweeps (a normal echo
// lands well inside one) is repaired through the one push path: a controller
// forgets its dedup and refits, a follower re-pins and letterboxes.
const GEOMETRY_HEAL_INTERVAL_MS = 2000;

function terminalGeometryOutOfStep(view) {
  if (view.disposed || view.renderPaused || view.localOnly || view.authCols == null) return false;
  if (view.socket?.readyState !== WebSocket.OPEN) return false;
  const offGrid = view.terminal.cols !== view.authCols || view.terminal.rows !== view.authRows;
  if (view.control === true) return offGrid;
  if (view.control === false) return offGrid || !view.letterboxed;
  return false; // role not told yet (pre-ready or a grant grace): nothing to compare
}

function healTerminalGeometry() {
  for (const view of terminalViews.values()) {
    if (!terminalGeometryOutOfStep(view)) {
      view.geometryMismatchSeen = false;
      continue;
    }
    if (!view.geometryMismatchSeen) {
      view.geometryMismatchSeen = true;
      continue;
    }
    view.geometryMismatchSeen = false;
    if (view.control === true) {
      const heal = {
        sent: view.lastSentCols == null ? null : [view.lastSentCols, view.lastSentRows],
        auth: [view.authCols, view.authRows],
        grid: [view.terminal.cols, view.terminal.rows],
      };
      view.lastSentCols = null;
      view.lastSentRows = null;
      fitTerminalView(view, { heal });
    } else {
      followAuthoritativeGeometry(view);
    }
  }
}

window.setInterval(healTerminalGeometry, GEOMETRY_HEAL_INTERVAL_MS);

// Adopt a geometry/role update from the wire (ready or geometry message).
function applyGeometryUpdate(view, cols, rows, control, viewers) {
  view.viewers = viewers ?? view.viewers;
  if (view.localOnly) {
    clearTerminalLetterbox(view);
    return;
  }
  if (control === false && view.controlGrantTimer) {
    // Restoration race resolved against us: the other window reclaimed.
    window.clearTimeout(view.controlGrantTimer);
    view.controlGrantTimer = null;
  }
  view.authCols = cols ?? view.authCols;
  view.authRows = rows ?? view.authRows;
  // Sync dedup to authoritative truth: a just-promoted controller must not
  // re-push identical dims; a follower that later claims starts from truth.
  view.lastSentCols = view.authCols;
  view.lastSentRows = view.authRows;
  const gained = view.control !== true && control === true;
  view.control = control;
  if (view.renderPaused) {
    // A covered controller defers its own container fit, but ready/reconnect
    // snapshots and subsequent output must still parse at the server's grid.
    // This local adoption never sends a resize or changes the controller role.
    resizeTerminalToAuthoritativeGeometry(view);
    return;
  }
  if (gained) {
    fitTerminalView(view); // promotion auto-refits (sole-survivor case)
  } else if (control === true) {
    // Our own echo, or a viewer-count change. A controller NEVER adopts dims
    // from the wire — its own fit is the only dims source — but it must
    // re-run the gate: a letterboxed (focus-gated) controller whose last
    // co-viewer just left should refit now, not on the next window focus.
    fitTerminalView(view);
  } else {
    followAuthoritativeGeometry(view);
  }
}

function followAuthoritativeGeometry(view) {
  if (view.localOnly) {
    // Exited: never pin a dead terminal to a foreign grid.
    clearTerminalLetterbox(view);
    return;
  }
  if (view.authCols == null) return; // pre-ready: role unknown, do nothing
  resizeTerminalToAuthoritativeGeometry(view);
  view.letterboxed = true;
  view.body.classList.add("letterboxed");
  updateGeometryChip(view);
  scheduleTerminalViewportRefresh(view);
}

function resizeTerminalToAuthoritativeGeometry(view) {
  if (view.authCols == null || view.authRows == null) return;
  if (view.terminal.cols !== view.authCols || view.terminal.rows !== view.authRows) {
    // Cannot echo back: the onResize sender no longer exists (see
    // createTerminalView) — a follower physically cannot emit a resize.
    view.terminal.resize(view.authCols, view.authRows);
  }
}

function clearTerminalLetterbox(view) {
  if (!view.letterboxed) return;
  view.letterboxed = false;
  view.body.classList.remove("letterboxed");
  view.geomChipEl?.classList.remove("visible");
}

function sendGeometryClaim(view, cols, rows) {
  if (view.localOnly || view.socket?.readyState !== WebSocket.OPEN || geometryClaimsHeld()) return;
  const dims =
    cols != null && rows != null
      ? { cols, rows }
      : (view.fitAddon.proposeDimensions() ?? {
          cols: view.terminal.cols,
          rows: view.terminal.rows,
        });
  view.lastSentCols = dims.cols;
  view.lastSentRows = dims.rows;
  // Applied on the echo, not locally: server-authoritative even for self.
  view.socket.send(JSON.stringify({ type: "resize", cols: dims.cols, rows: dims.rows, claim: 1 }));
}

function claimTerminalControl(view) {
  sendGeometryClaim(view, null, null);
}

function updateGeometryChip(view) {
  if (!view.letterboxed) {
    view.geomChipEl?.classList.remove("visible");
    return;
  }
  if (!view.geomChipEl) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "terminal-geom-chip";
    chip.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    chip.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      claimTerminalControl(view);
    });
    // Lives in the HEADER (at the end of the title row), not overlaid on the
    // body: the letterboxed body scrolls (overflow:auto), and an absolutely
    // positioned chip would pan out of view with the content. The row, not
    // titleEl.after(): a rename swaps titleEl out of the DOM.
    view.titleRowEl.append(chip);
    view.geomChipEl = chip;
  }
  view.geomChipEl.textContent =
    view.control === true
      ? `${view.authCols}×${view.authRows} — refits on focus`
      : `following ${view.authCols}×${view.authRows} — click to take control`;
  view.geomChipEl.classList.add("visible");
}

export function fitAllTerminals() {
  for (const view of terminalViews.values()) {
    fitTerminalView(view);
  }
}

// Repaint the full visible viewport NOW (no rAF coalescing). xterm's refresh()
// only actually paints when its render service isn't stalled — see
// neutralizeXtermRenderStalls (core/util.js), which is what guarantees this
// repaints instead of silently no-opping. Even then, refresh() only MARKS rows
// dirty and queues xterm's own animation frame — so flush that debouncer
// synchronously: the recovery paths (window focus / visibilitychange after the
// browser dropped queued frames) must not depend on one more rAF actually
// firing to get pixels on screen.
function repaintTerminalViewport(view) {
  if (!view?.terminal || view.disposed || view.renderPaused || !view.terminal.rows) return;
  // clearTextureAtlas exists to defeat DOM damage-tracking staleness; under
  // the WebGL renderer it instead re-rasterizes the whole glyph atlas per
  // repaint (and trips the shared-atlas clear bug, xterm.js#6018) — gate it.
  if (!view.webglAddon) view.terminal.clearTextureAtlas?.();
  view.terminal.refresh(0, Math.max(0, view.terminal.rows - 1));
  try {
    const rd = view.terminal._core?._renderService?._renderDebouncer;
    // Cancel the frame refresh() just queued before flushing: _innerRefresh
    // clears the handle WITHOUT cancelAnimationFrame, and the orphaned frame
    // would outlive dispose() — firing Viewport callbacks on a disposed
    // terminal (a spurious watchdog toast on a clean close). The flush also
    // runs xterm's queued refresh callbacks (Viewport sync) a frame early;
    // they're idempotent/guarded in this build.
    if (rd?._animationFrame) {
      window.cancelAnimationFrame(rd._animationFrame);
      rd._animationFrame = undefined;
    }
    rd?._innerRefresh?.();
  } catch {
    // Private-shape change: fall back to xterm's own frame.
  }
}

function scheduleTerminalViewportRefresh(view) {
  if (!view?.terminal || view.disposed || view.renderPaused || view.refreshFrame) return;

  view.refreshFrame = window.requestAnimationFrame(() => {
    view.refreshFrame = null;
    repaintTerminalViewport(view);
  });
}

// Force an immediate repaint of every open terminal, bypassing the per-view
// rAF-coalescing guard. Called when the tab returns to the foreground: a
// backgrounded tab can drop the queued animation frame AND leave
// view.refreshFrame latched truthy, so on return we cancel-and-repaint
// unconditionally rather than waiting for the next write to schedule a frame the
// stale guard would swallow.
export function refreshAllTerminalViewports() {
  for (const view of terminalViews.values()) {
    if (view.refreshFrame) {
      window.cancelAnimationFrame(view.refreshFrame);
      view.refreshFrame = null;
    }
    repaintTerminalViewport(view);
  }
}

// An expanded terminal/file covers its siblings. Keep consuming their output
// and acknowledging it, but defer drawing and local fitting until they return.
// Wire geometry still updates followers so their parser always uses the pty's
// authoritative grid. Ignore the browser's unreliable zoomed intersection test.
export function syncTerminalRenderVisibility({ refit = true } = {}) {
  const popped = layoutSlice.get().poppedWindow;
  for (const view of terminalViews.values()) {
    const paused = Boolean(popped) &&
      (popped.type !== "terminal" || popped.terminalId !== view.sessionId);
    if (view.disposed || view.renderPaused === paused) continue;
    view.renderPaused = paused;
    view.setRenderPaused(paused);
    if (view.refreshFrame) {
      window.cancelAnimationFrame(view.refreshFrame);
      view.refreshFrame = null;
    }
    if (!paused) {
      if (refit) fitTerminalView(view);
      // Revealing a sibling must not wait for new output (it may be idle).
      repaintTerminalViewport(view);
    }
  }
}

// WebGL renderer (opt-in: REPORT_VIEWER_WEBGL=1 -> /api/config.webglTerminals).
// Draws to its own canvas, which bypasses the DOM-renderer damage-tracking
// staleness under the UI-scale zoom pair (the 2026-07-02 stale-top incident
// class) and cuts main-thread repaint cost ~3x. The addon has NO automatic
// fallback: on context loss (GPU reset, sleep/wake, >~16 contexts) we dispose
// it and xterm reverts to the DOM renderer for that terminal — correct, just
// slower; the will-change layerization still covers the DOM path. Never
// throws: any failure leaves the terminal on the DOM renderer.
function enableWebglRenderer(view) {
  if (!workspaceSlice.get().config?.webglTerminals || typeof WebglAddon === "undefined") return;
  try {
    // customGlyphs:false — the beta addon defaults to rasterizing box-drawing/
    // block/powerline chars as custom vector glyphs, but this app has always
    // rendered them from the font (the DOM renderer never had the option), and
    // a context-loss fallback must not visibly change how TUI borders render.
    const addon = new WebglAddon.WebglAddon({ customGlyphs: false });
    addon.onContextLoss(() => {
      try {
        addon.dispose();
      } catch {
        // already disposed
      }
      view.webglAddon = null;
      console.warn("terminal WebGL context lost — reverted to DOM renderer", view.sessionId);
      setStatus("terminal renderer fell back to DOM (WebGL context lost)");
      scheduleTerminalViewportRefresh(view);
    });
    view.terminal.loadAddon(addon);
    view.webglAddon = addon;
  } catch (error) {
    view.webglAddon = null; // context creation failed: stay on the DOM renderer
    console.warn("terminal WebGL renderer unavailable — using DOM renderer", error);
  }
}

// --- Socket + view lifecycle ---
let terminalRestartKeySeq = 0;

// The view's socket client (core/terminal-socket.js owns the protocol: the
// inbound types, the replay and the output-ack credits). Built once per view,
// connected by createTerminalView, disposed by disposeTerminalView; each
// reconnect is a new socket on the same client.
function createTerminalViewSocket(session, view) {
  return createTerminalSocket({
    terminalId: session.id,
    write: (data, done) => view.terminal.write(data, done),
    backoff: (attempts) => Math.min(5000, 500 * attempts),
    restart: {
      key: `terminal:${view.sessionId}:${++terminalRestartKeySeq}`,
      priority: () => terminalRestartPriority(view),
    },
    onSocket: (socket) => {
      view.socket = socket;
      // The restoration grace timer is socket-scoped: firing across a socket
      // generation would fabricate a control grant the new server never made.
      window.clearTimeout(view.controlGrantTimer);
      view.controlGrantTimer = null;
      view.serverControl = null;
      // While the REPLAY parses, suppress onData forwarding: historical query
      // sequences in the transcript (DA1 etc. from agents) make xterm fire
      // auto-responses, and those stale answers must not be typed into the
      // live pty on every (re)connect. Only THIS socket's final replay parse
      // lifts it, even if an old socket's last write is still parsing.
      view.suppressDataForwarding = true;
    },
    onOpen: () => handleTerminalSocketOpen(view),
    onReplayParsed: () => {
      view.suppressDataForwarding = false;
    },
    // Live output under WebGL: let xterm's own render service paint the dirty
    // rows on its own animation frame. The forced full-viewport refresh +
    // SYNCHRONOUS _innerRefresh flush (repaintTerminalViewport) exists to
    // defeat the DOM renderer's CSS-zoom raster-staleness class; the WebGL
    // canvas bypasses that class entirely, and the render stalls are already
    // neutralized (core/util.js), so the native path paints correctly. Forcing
    // it per frame instead serialized a full repaint of every streaming
    // terminal inline in the WS message handler — the main cost when several
    // agents stream at once. Still force it for the DOM renderer (needs the
    // workaround) and for every REPLAY frame (RIS + snapshot correctness on
    // (re)connect), where it is infrequent.
    onParsed: ({ isReplay }) => {
      if (isReplay || !view.webglAddon) scheduleTerminalViewportRefresh(view);
    },
    onReady: (message) => handleTerminalReady(view, message),
    onGeometry: (message) => {
      view.serverControl = message.control;
      view.geometrySeq = message.seq ?? view.geometrySeq;
      applyGeometryUpdate(view, message.cols, message.rows, message.control, message.viewers);
    },
    onTerminal: (message) => {
      view.titleEl.textContent = terminalTitle(message.terminal);
      updateAgentSessionDisplay(view, message.terminal);
      if (message.terminal) {
        mergeTerminalInventory([message.terminal]);
      }
    },
    onState: (message) => applyTerminalActivity(view, message.activity),
    onNotice: (message) => handleTerminalNotice(view, message),
    onExit: (message) => handleTerminalExit(session, view, message),
    onHostBlocked: (message) => setHostBlocked(view, message),
    // Input the server refused (5.12): the senders gate on view.hostBlocked,
    // so only a frame sent before the block lands here; it marks the view.
    onInputRefused: (message) => {
      if (message.reason === "host-blocked" && !view.hostBlocked) setHostBlocked(view, hostBlockedFromSummary(view.session) || {});
    },
    onClose: (event, { announced, opened }) => handleTerminalSocketClose(view, event, announced, opened),
    // A backoff reconnect (not the server-back one) says so in the title.
    beforeReconnect: () => {
      if (!view.restartQuietTimer) view.titleEl.textContent = "reconnecting";
      return true;
    },
  });
}

function handleTerminalSocketOpen(view) {
  // No fit here: geometry role arrives with `ready`. Stash the pre-drop role
  // for the restoration logic, then null it so the push gate fails CLOSED —
  // an RO fit firing between open and ready can never ride a stale
  // control=true onto the wire. This is what makes "second viewer connects
  // must not stomp" true client-side (the server enforces it regardless).
  // Only a prompt reconnect may restore: one landing long after the drop
  // (a throttled tab the user just returned to) demotes instead.
  view.wasController = view.control === true && !restorationClaimAllowed(view.droppedAt) ? null : view.control;
  view.control = null;
  view.lastSentCols = null;
  view.lastSentRows = null;
}

function handleTerminalReady(view, message) {
  window.clearTimeout(view.restartQuietTimer);
  view.restartQuietTimer = null;
  view.restartInputLost = false;
  view.titleEl.textContent = terminalTitle(message.terminal);
  updateAgentSessionDisplay(view, message.terminal);
  setHostBlocked(view, message.hostBlocked);
  // A read-only (foreign) terminal fits locally and never claims geometry
  // or answers status queries, like an exited one; absent on an old server.
  view.localOnly = message.terminal ? !message.terminal.alive || Boolean(message.terminal.readOnly) : view.localOnly;
  syncAgentForkButton(view);
  const serverControl = message.control ?? true; // absent ⇒ old server ⇒ behave like before
  view.serverControl = serverControl;
  view.geometrySeq = message.geometrySeq ?? 0;
  const wasController = view.wasController;
  view.wasController = null;
  if (serverControl && wasController === false) {
    // Prior follower won a deploy-reconnect race: grace-defer the grant so
    // the prior controller's restoration claim (below) can land
    // repaint-free; a geometry{control:false} cancels the timer.
    view.viewers = message.viewers ?? 1;
    view.authCols = message.terminal?.cols ?? view.authCols;
    view.authRows = message.terminal?.rows ?? view.authRows;
    window.clearTimeout(view.controlGrantTimer);
    view.controlGrantTimer = window.setTimeout(() => {
      view.controlGrantTimer = null;
      applyGeometryUpdate(view, view.authCols, view.authRows, true, view.viewers);
      // 1500ms: must outlast the other window's reconnect (its server-back
      // queue after an announced restart, else 500ms × attempts) or the
      // grace never actually defers to the prior controller's restoration
      // claim after a real deploy.
    }, 1500);
    followAuthoritativeGeometry(view);
  } else if (!serverControl && wasController === true && !view.renderPaused && isPageActive() && !geometryClaimsHeld()) {
    // Restoration claim: we held control when the socket dropped AND the
    // user is looking at this window; reclaim at the persisted dims (zero
    // repaint). The echo confirms; a rival claim demotes us. A BACKGROUND
    // ex-controller must NOT claim: its throttled reconnect can land
    // minutes after a deploy and would steal geometry from the window the
    // user is actively using — it demotes to follower (chip to reclaim).
    view.viewers = message.viewers ?? 1;
    view.control = true; // restore pre-drop belief; the echo confirms
    sendGeometryClaim(view, view.lastSentCols, view.lastSentRows);
  } else {
    applyGeometryUpdate(
      view,
      message.terminal?.cols,
      message.terminal?.rows,
      serverControl,
      message.viewers ?? 1,
    );
  }
  if (message.terminal) {
    mergeTerminalInventory([message.terminal]);
  }
  applyTerminalMouseMode(view);
  applyTerminalActivity(view, message.terminal?.activity);
}

// A server notice about this terminal (today only "read-only": a terminal a
// newer version created takes no input here). The server sends it on every
// connect, so it toasts once per view (not after each restart's reconnect);
// the title keeps saying read-only.
function handleTerminalNotice(view, message) {
  const key = String(message.code || message.message || "");
  if (!view.noticesShown) view.noticesShown = new Set();
  if (!view.noticesShown.has(key)) {
    view.noticesShown.add(key);
    reportNotice(message.message, { title: terminalTitle(view.session) || "Terminal" });
  }
}

function handleTerminalExit(session, view, message) {
  if (message.transient) {
    // Attach failure, not a real exit: the server left exitedAt unset and
    // retries on the next connect. Don't latch the exited-terminal
    // handling (localOnly) onto a session that may recover.
    view.titleEl.textContent = "not running";
    view.terminal.writeln("");
    // The message must repaint like any output would (writeln has no
    // dirty-row guarantee once parsing completes after the next frame).
    view.terminal.writeln("[terminal is not running — will retry]", () =>
      scheduleTerminalViewportRefresh(view),
    );
    return;
  }
  {
    const custom = terminalCustomTitles.get(session.id);
    view.titleEl.textContent = custom ? `${custom} - exited` : "exited";
  }
  view.localOnly = true;
  // alive:false reaches view.session only with the next poll.
  windowDescriber()?.refresh(view);
  syncAgentForkButton(view);
  clearTerminalLetterbox(view);
  // A follower's grid is still pinned at the authoritative size; reflow
  // it to this container (fitTerminalView's localOnly path fits locally).
  fitTerminalView(view);
  view.terminal.writeln("");
  view.terminal.writeln(`[process exited: ${message.exitCode ?? "unknown"}]`, () =>
    scheduleTerminalViewportRefresh(view),
  );
}

// ws-reconnect noted the close FIRST (`announced`: an announced restart keeps
// the title quiet and reconnects on server back, core/server-restart.js); it
// then registers that server-back connect and arms the backoff, and ignores the
// close of a socket already replaced (a superseded socket never reconnects).
function handleTerminalSocketClose(view, event, announced, opened) {
  view.serverControl = null;
  if (opened) view.droppedAt = Date.now();
  if (event.code === 1013) {
    setStatus("Terminal input was not sent while its host reconnects — retry after reconnect");
  }
  // An unannounced close (the new generation dying or refusing the
  // server-back connect) ends a running restart quiet: its cue shows at once.
  if (!announced) {
    window.clearTimeout(view.restartQuietTimer);
    view.restartQuietTimer = null;
    view.restartInputLost = false;
  }
  // 1013/4001 keep their own meaning (input not sent / output backlog), and
  // a view whose input was already lost in this restart shows its cue.
  if (announced && opened && event.code !== 1013 && event.code !== 4001 && !view.restartInputLost) {
    startTerminalRestartQuiet(view);
  }
  if (!view.restartQuietTimer) view.titleEl.textContent = "disconnected";
}

function terminalRestartPriority(view) {
  const focused =
    view.body.contains(document.activeElement) ||
    (layoutSlice.get().activeWindow.type === "terminal" && layoutSlice.get().activeWindow.terminalId === view.sessionId);
  return focused ? RESTART_PRIORITY.focusedTerminal : RESTART_PRIORITY.terminal;
}

// Inside an announced restart the title keeps reading normally until this
// view's quiet deadline (5s from its own drop, capped from the first signal);
// `ready` clears it, and a dropped keystroke reveals the cue at once.
function startTerminalRestartQuiet(view) {
  if (view.restartQuietTimer) return;
  const deadline = restartQuietDeadline();
  if (!deadline) return;
  view.restartQuietTimer = window.setTimeout(
    () => revealTerminalDisconnect(view),
    Math.max(0, deadline - Date.now()),
  );
}

function revealTerminalDisconnect(view) {
  if (!view.restartQuietTimer) return;
  window.clearTimeout(view.restartQuietTimer);
  view.restartQuietTimer = null;
  if (view.disposed) return;
  view.titleEl.textContent =
    view.socket?.readyState === WebSocket.CONNECTING ? "reconnecting" : "disconnected";
}

// A keystroke (`sent` = it went out on an OPEN socket) during an announced
// restart is lost: a closed socket sends nothing, and the dying server drops
// input once it is shutting down (the shutdown frame that opened the window
// follows that). Show this view's cue at once instead of a quiet title; a key
// that left on a still-open socket also gets the status line, since nothing
// else would show it was dropped. Its close then skips the quiet title.
// Returns whether the input was lost (keyboard.js's normal-mode Shift+Escape
// then never reports it as sent).
export function noteTerminalRestartInput(view, sent) {
  if (!view || view.disposed) return false;
  const lost = sent ? restartAnnounced() : Boolean(view.restartQuietTimer) || restartAnnounced();
  if (!lost) return false;
  window.clearTimeout(view.restartQuietTimer);
  view.restartQuietTimer = null;
  if (sent && !view.restartInputLost) {
    setStatus("Terminal input was not sent while the server restarts — retry after reconnect");
  }
  view.restartInputLost = true;
  view.titleEl.textContent =
    view.socket?.readyState === WebSocket.CONNECTING ? "reconnecting" : "disconnected";
  return true;
}

// createTerminalView is split into named phase helpers; each helper is a
// contiguous slice of the old body, called in the same order.

// The window chrome (wrapper/header/title/controls/agent-session/move/swap/close
// buttons/body/resizer). Appends the wrapper + resizer to #terminalWindows.
function buildTerminalWindowDom(session) {
  const wrapper = document.createElement("section");
  wrapper.className = "terminal-window";
  wrapper.dataset.terminalId = session.id;

  const header = document.createElement("div");
  header.className = "terminal-window-header";

  const title = document.createElement("div");
  title.className = "terminal-title";
  title.textContent = terminalTitle(session);
  makeRenamableTitle(title, {
    getInitialValue: () => terminalCustomTitles.get(session.id) || "",
    onCommit: (value) => renameTerminalWindow(session.id, value),
  });
  // The header hover card is this title's tooltip; a native one would stack
  // over it. The hover underline still says "rename".
  title.removeAttribute("title");
  // The title, then its headline (the window-descriptions plugin's client
  // fills it; with the plugin off it stays hidden). A sibling, never
  // inside the title: every state write replaces the title's text, and a
  // rename reads only the custom name, so the headline can't leak into it.
  const titleDesc = document.createElement("span");
  titleDesc.className = "terminal-title-desc";
  titleDesc.hidden = true;
  // The degraded-agent badge (syncAgentSupportBadge) ends the row, so the
  // headline stays the title's next sibling. Out of the header hover card
  // (HEADER_HOVER_EXCLUDE): its native title carries the reason. The shell
  // integration badge (syncShellIntegrationBadge) sits just before it.
  const shellIntegration = document.createElement("span");
  shellIntegration.className = "terminal-shell-integration";
  shellIntegration.hidden = true;
  shellIntegration.textContent = "shell integration: zsh only — activity and hooks limited";
  const agentSupport = document.createElement("span");
  agentSupport.className = "terminal-agent-support";
  agentSupport.hidden = true;
  agentSupport.textContent = "degraded";
  const titleRow = document.createElement("div");
  titleRow.className = "terminal-title-row";
  titleRow.append(title, titleDesc, shellIntegration, agentSupport);
  // The headline stays inside the rename target (the whole title column, as
  // before it existed): a double-click on it renames the title.
  titleDesc.addEventListener("dblclick", (event) => {
    event.preventDefault();
    event.stopPropagation();
    title.dispatchEvent(new MouseEvent("dblclick", { cancelable: true }));
  });

  const controls = document.createElement("div");
  controls.className = "terminal-controls";

  const agentSession = document.createElement("div");
  agentSession.className = "terminal-agent-session";
  agentSession.hidden = true;

  const agentSessionId = document.createElement("span");
  agentSessionId.className = "terminal-agent-session-id";

  const agentSessionCopyButton = document.createElement("button");
  agentSessionCopyButton.type = "button";
  agentSessionCopyButton.className = "terminal-control terminal-agent-session-copy";

  // Fork: shown by syncAgentForkButton (provider in features.agentFork, live
  // pty, not a review). Never dimmed while the agent works: a mid-turn fork is
  // allowed and starts from the last step the CLI saved.
  const agentSessionForkButton = document.createElement("button");
  agentSessionForkButton.type = "button";
  agentSessionForkButton.className = "terminal-control terminal-agent-session-fork";
  agentSessionForkButton.hidden = true;
  agentSessionForkButton.innerHTML = AGENT_FORK_ICON;
  agentSession.append(agentSessionId, agentSessionCopyButton, agentSessionForkButton);

  // The window-descriptions plugin's button, or none while it is off (a window
  // built before it activated gets one from attachWindowDescriptions).
  const describeButton = windowDescriber()?.createDescribeButton() ?? null;

  const moveUpButton = document.createElement("button");
  moveUpButton.type = "button";
  moveUpButton.className = "terminal-control terminal-move-up";
  moveUpButton.title = "Move terminal up";
  moveUpButton.setAttribute("aria-label", "Move terminal up");
  moveUpButton.textContent = "↑";

  const moveDownButton = document.createElement("button");
  moveDownButton.type = "button";
  moveDownButton.className = "terminal-control terminal-move-down";
  moveDownButton.title = "Move terminal down";
  moveDownButton.setAttribute("aria-label", "Move terminal down");
  moveDownButton.textContent = "↓";

  const swapButton = document.createElement("button");
  swapButton.type = "button";
  swapButton.className = "terminal-control window-swap";
  swapButton.title = "Swap window position";
  swapButton.setAttribute("aria-label", "Swap window position");
  swapButton.textContent = "⇄";

  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.className = "terminal-control terminal-close";
  closeButton.title = "Close terminal";
  closeButton.setAttribute("aria-label", "Close terminal");
  closeButton.textContent = "X";
  controls.append(...[agentSession, describeButton, moveUpButton, moveDownButton, swapButton, closeButton].filter(Boolean));

  const body = document.createElement("div");
  body.className = "terminal-body";

  header.append(titleRow, controls);
  wrapper.append(header, body);
  terminalWindowsEl.append(wrapper);

  const resizer = document.createElement("div");
  resizer.className = "terminal-resizer";
  resizer.setAttribute("role", "separator");
  resizer.setAttribute("aria-orientation", "horizontal");
  resizer.setAttribute("aria-label", "Resize terminal");
  terminalWindowsEl.append(resizer);
  return {
    wrapper,
    header,
    title,
    titleRow,
    titleDesc,
    shellIntegration,
    agentSupport,
    controls,
    agentSession,
    agentSessionId,
    agentSessionCopyButton,
    agentSessionForkButton,
    describeButton,
    moveUpButton,
    moveDownButton,
    swapButton,
    closeButton,
    body,
    resizer,
  };
}

// The xterm instance + fit addon, opened on the body. neutralizeXtermRenderStalls
// MUST run right after open() (before fit) — _renderService is created in open().
function makeXterm(body) {
  const terminal = new Terminal({
    // Keep bare \n as-is: the agent emits \n as cud1 (cursor down, SAME column)
    // during partial redraws, so converting it to \r\n would drag the cursor to
    // column 1 and corrupt the left edge of lines (the "sticky columns"
    // artifact). Real newlines already arrive as \r\n.
    convertEol: false,
    customGlyphs: false,
    cursorBlink: true,
    cursorInactiveStyle: "bar",
    cursorStyle: "bar",
    cursorWidth: 1,
    fontFamily:
      '"SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "Liberation Mono", monospace',
    fontSize: terminalFontSize(),
    // Native scrollback depth: /api/config terminalScrollback
    // (SCRIPTORIUM_BROWSER_SCROLLBACK; 50000 from a server without the field).
    // A connect replays the server mirror's snapshot, at most its
    // SCRIPTORIUM_SCREEN_SCROLLBACK rows (20000 by default), so rows past that
    // come only from output this view received live.
    scrollback: workspaceSlice.get().config?.terminalScrollback ?? 50000,
    theme: buildTerminalTheme(),
    linkHandler: xtermLinkHandler,
  });
  const fitAddon = new FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(body);
  const setRenderPaused = neutralizeXtermRenderStalls(terminal); // open() creates _renderService
  fitAddon.fit();
  return { terminal, fitAddon, setRenderPaused };
}

// The custom keydown handler: copy-on-⌘C with a selection, edit-mode shift-enter /
// shift-escape / escape, then the injected normal-mode handler (keyboard.js).
function installTerminalKeyHandler(terminal, session) {
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;

    if (
      layoutSlice.get().vimMode !== "edit" &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      normalizedKey(event) === "c"
    ) {
      const activeView = terminalViews.get(session.id);
      if (activeView?.terminal?.hasSelection?.()) {
        event.preventDefault();
        event.stopPropagation();
        setActiveWindow({ type: "terminal", terminalId: session.id }, { focus: false });
        copyTerminalSelection(activeView).catch((error) => setStatus(error.message));
        return false;
      }
      return true;
    }

    if (layoutSlice.get().vimMode === "edit") {
      const isEnter = event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter";
      const hibernatedView = terminalViews.get(session.id);
      if (isEnter && hibernatedView?.hibernated && !event.metaKey && !event.ctrlKey && !event.altKey) {
        // The Enter that wakes a hibernated terminal (5.22) is consumed: no
        // keypress, no onData, so the resumed agent never gets an empty submit.
        event.preventDefault();
        if (!event.repeat) void wakeHibernatedTerminal(hibernatedView);
        return false;
      }
      if (
        isEnter &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        const activeView = terminalViews.get(session.id);
        if (sendTerminalKey(activeView, "shift-enter")) {
          noteTerminalRestartInput(activeView, true);
          event.preventDefault();
          return false;
        }
        return true;
      }
      if (
        event.key === "Escape" &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        const activeView = terminalViews.get(session.id);
        if (sendTerminalInput(activeView, "\x1b")) {
          noteTerminalRestartInput(activeView, true);
          event.preventDefault();
          return false;
        }
        return true;
      }
      if (
        event.key === "Escape" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault();
        // A held Escape that closed a page (Reviews hands focus back to this
        // terminal still in EDIT) must not drop it to NORMAL on its repeats; a
        // terminal that kept focus already left EDIT on the first press.
        if (!event.repeat) setVimMode("normal");
        return false;
      }
      return true;
    }

    if (event.metaKey) return true;
    if (!normalModeKeyHandler) {
      if (!warnedNoKeyHandler) {
        warnedNoKeyHandler = true;
        console.error(
          "terminals: normal-mode key handler not injected (setTerminalNormalModeKeyHandler)",
        );
      }
      return true;
    }
    normalModeKeyHandler(event, session.id);
    return false;
  });
}

// The custom wheel handler: forward to the agent on the alt screen, else scroll
// the viewer's own native scrollback.
function installTerminalWheelHandler(terminal, session) {
  terminal.attachCustomWheelEventHandler((event) => {
    const view = terminalViews.get(session.id);
    if (!view) return true;
    const onAlt = terminal.buffer.active.type === "alternate";
    // Alternate screen with the agent NOT tracking the mouse: let xterm do its
    // native alt-screen arrow-key conversion (rare for these agents, which keep
    // mouse tracking on). Otherwise we own the wheel for both screens.
    if (onAlt && !terminalCoreMouseService(view)?.areMouseEventsActive) {
      return true;
    }
    event.preventDefault();
    event.stopPropagation();
    const lines = wheelEventToLines(view, event);
    if (!lines) return false;
    if (onAlt) {
      // Full-screen TUI (claude/codex): forward the wheel as mouse-wheel reports
      // so it scrolls its OWN view, in normal AND edit mode (the onData handler
      // passes mouse reports through regardless of vim mode).
      forwardWheelToAgent(view, event, lines);
    } else {
      // Main screen: scroll the viewer's own native scrollback.
      scrollTerminalView(view, lines > 0 ? 1 : -1, Math.abs(lines));
    }
    return false;
  });
}

// The mutable per-view record every other function reads/writes.
function makeTerminalViewRecord(dom, terminal, fitAddon, setRenderPaused, session) {
  const {
    wrapper,
    header,
    title,
    titleRow,
    titleDesc,
    shellIntegration,
    agentSupport,
    body,
    agentSession,
    agentSessionId,
    agentSessionCopyButton,
    agentSessionForkButton,
    describeButton,
    moveUpButton,
    moveDownButton,
    swapButton,
    closeButton,
    resizer,
  } = dom;
  const view = {
    agentSessionCopyButton,
    agentSessionForkButton,
    agentSessionEl: agentSession,
    agentSessionId: null,
    agentSessionIdEl: agentSessionId,
    agentSessionProvider: "Agent",
    agentSupportEl: agentSupport,
    shellIntegrationEl: shellIntegration,
    body,
    closeButton,
    describeButton,
    disposed: false,
    fitAddon,
    resizer,
    session,
    sessionId: session.id,
    conn: null, // the core/terminal-socket.js client (createTerminalViewSocket)
    socket: null, // its current socket
    resyncTimer: null,
    moveDownButton,
    moveUpButton,
    swapButton,
    terminal,
    header,
    titleEl: title,
    titleRowEl: titleRow,
    titleDescEl: titleDesc,
    pulseTimer: null,
    refreshFrame: null,
    renderPaused: false,
    setRenderPaused,
    webglAddon: null, // non-null = this view renders via the WebGL addon
    fitFrame: null,
    resizeObserver: null,
    wrapper,
    appMouseProtocol: "NONE",
    wheelLineRemainder: 0,
    control: null, // null = role never told; true/false from ready/geometry
    // Query replies use the wire role even during delayed geometry grants or
    // optimistic restoration claims; exactly one viewer should respond.
    serverControl: null,
    wasController: null, // pre-drop role, stashed at socket open for restoration
    droppedAt: 0, // when an open socket last dropped (bounds the restoration claim)
    restartQuietTimer: null, // announced restart: title stays until this fires
    restartInputLost: false, // a keystroke was lost in this restart: no quiet title
    viewers: 1,
    authCols: null,
    authRows: null,
    geometrySeq: 0,
    controlGrantTimer: null,
    letterboxed: false,
    geometryMismatchSeen: false, // healTerminalGeometry: out of step on the last sweep
    localOnly: false, // exited: fit locally, never letterbox, never send
    hibernated: null, // the summary's `hibernated` while it is (5.22): nothing is sent
    hibernatedEl: null, // lazily created "Hibernated … [Restore]" banner
    hostBlocked: null, // {daemonVersion} while its daemon speaks another protocol (5.12): nothing is sent
    hostBlockedDismissed: false, // Keep read-only hid the banner (input stays refused)
    hostBlockedEl: null, // lazily created "Started by a different version …" banner
    geomChipEl: null, // lazily created "following …" chip
    pendingMouseMotionData: null,
    mouseMotionFrame: null,
  };
  return view;
}

// Status queries are terminal protocol, independent of keyboard focus or vim
// mode. Codex asks for its cursor position on resize and waits two seconds if
// the normal-mode onData gate drops the answer. Handle these through the public
// parser API so a keyboard sequence that resembles a reply (e.g. Shift-F3)
// cannot bypass that gate. Match xterm's active-buffer coordinates exactly.
function installTerminalStatusQueryHandlers(view) {
  for (const prefix of ["", "?"]) {
    view.terminal.parser.registerCsiHandler({ prefix, final: "n" }, (params) => {
      const cursorQuery = params[0] === 6;
      if (!cursorQuery && (prefix || params[0] !== 5)) return false;
      // Only the live geometry controller answers: followers would duplicate
      // the response, and replayed queries belong to historical output. Covered
      // controllers still parse current output and must answer immediately.
      if (!view.disposed && !view.localOnly && !view.suppressDataForwarding && view.serverControl === true) {
        const buffer = view.terminal.buffer.active;
        sendTerminalInput(view, cursorQuery
          ? `\x1b[${prefix}${buffer.cursorY + 1};${buffer.cursorX + 1}R`
          : "\x1b[0n");
      }
      // Consume suppressed queries too; falling through would let xterm emit
      // another reply via onData whenever this view happens to be in edit mode.
      return true;
    });
  }
}

// Forward user input (and the mouse reports we synthesize from the wheel) to the
// pty, gated to the focused terminal in edit mode; mouse reports pass in any mode.
function installTerminalInputForwarding(view, session) {
  const terminal = view.terminal;
  installTerminalStatusQueryHandlers(view);
  terminal.onData((data) => {
    const isMouseReport = data.startsWith("\x1b[<") || data.startsWith("\x1b[M");
    const isFocusReport = data === "\x1b[I" || data === "\x1b[O";
    if (view.socket?.readyState !== WebSocket.OPEN) {
      // A keystroke that can't be sent ends a restart's quiet title at once.
      if (!isMouseReport && !isFocusReport) noteTerminalRestartInput(view, false);
      return;
    }
    // While the connect replay parses, every onData is an auto-response to a
    // HISTORICAL query (DA1 etc.) replayed from the transcript — don't type
    // stale answers into the live pty. (User input during this <~100ms window
    // is dropped; the replay isn't interactive anyway.)
    if (view.suppressDataForwarding) return;
    // xterm emits onData for user keystrokes AND for the mouse reports we
    // synthesize from the wheel (forwardWheelToAgent → triggerMouseEvent). Mouse
    // reports must reach the agent in BOTH vim modes so the wheel scrolls a
    // full-screen TUI even in read/normal mode (where the terminal is blurred and
    // no keystrokes are generated anyway). Keystrokes stay gated to the focused
    // terminal in edit mode; focus reports (\e[I/\e[O) are not mouse reports, so
    // they stay gated too and don't dim the agent on a read-mode glance.
    // Forward keystrokes when we're editing THIS terminal. "This terminal" is
    // whichever xterm actually holds DOM focus — NOT just the activeWindow
    // pointer. With many terminals/workspaces the pointer can lag the terminal
    // the user has focused (a notification toast / workspace re-render / focus
    // bounce desyncs them), and the strict id-only match then silently DROPPED
    // every keystroke — arrow keys for a Claude multi-choice included — even
    // though the user is in edit mode with the agent's xterm focused. onData
    // only fires for the focused xterm, so DOM focus is the true "type here"
    // signal; the pointer match stays as the fallback for the rare case the
    // textarea isn't the active element yet (programmatic focus in flight).
    const editing = layoutSlice.get().vimMode === "edit";
    const focusedHere = editing && view.body.contains(document.activeElement);
    const pointerHere =
      editing &&
      layoutSlice.get().activeWindow.type === "terminal" &&
      layoutSlice.get().activeWindow.terminalId === session.id;
    if (isMouseReport || focusedHere || pointerHere) {
      if (isMouseMotionReport(data)) queueMouseMotionInput(view, data);
      else {
        // A durable event makes any not-yet-sent hover sample stale. Cancel it
        // so the animation-frame callback cannot reorder old motion after a
        // click, drag, wheel action, or key.
        cancelPendingMouseMotionInput(view);
        const sent = sendTerminalInput(view, data);
        if (!isMouseReport && !isFocusReport) noteTerminalRestartInput(view, sent);
      }
    }
  });
  // Deliberately NO terminal.onResize sender: fitTerminalView is the single
  // geometry push path. This is what makes a follower's pinned
  // terminal.resize(authCols, authRows) physically unable to echo a resize
  // back at the server (the old echo-loop bomb).
}

// Button/pointer/click wiring: control-button pointerdown guards, copy/swap/move/
// close clicks, wrapper keydown guard, and body/wrapper focus + resizer drag.
function wireTerminalControls(view, session, terminal) {
  const {
    agentSessionCopyButton,
    agentSessionForkButton,
    moveUpButton,
    moveDownButton,
    swapButton,
    closeButton,
    wrapper,
    body,
    resizer,
  } = view;
  for (const button of [
    agentSessionCopyButton,
    agentSessionForkButton,
    moveUpButton,
    moveDownButton,
    swapButton,
    closeButton,
  ]) {
    button.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
  }
  agentSessionCopyButton.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    const id = view.agentSessionId;
    if (!id) return;
    try {
      await navigator.clipboard.writeText(id);
      setStatus(`Copied ${view.agentSessionProvider} session ID`);
    } catch (error) {
      setStatus(error?.message || "Copy failed");
    }
  });
  agentSessionForkButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    forkTerminalWindow(view).catch((error) => setStatus(error?.message || "Fork failed"));
  });
  swapButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    promoteOrSwapWindow({ type: "terminal", terminalId: session.id, fileId: null });
  });
  moveUpButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    moveTerminalInStack(session.id, -1);
  });
  moveDownButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    moveTerminalInStack(session.id, 1);
  });
  closeButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    // While maximized (popped out), the X restores the window rather than
    // closing the terminal.
    if (
      layoutSlice.get().poppedWindow?.type === "terminal" &&
      layoutSlice.get().poppedWindow.terminalId === session.id
    ) {
      clearWindowPopOut();
      focusWorkspace();
      return;
    }
    closeTerminal(session.id).catch((error) =>
      reportError(error, { title: "Couldn't close the terminal" }),
    );
  });
  wrapper.addEventListener("keydown", (event) => {
    event.stopPropagation();
  });
  body.addEventListener("pointerdown", () => {
    setActiveWindow({ type: "terminal", terminalId: session.id }, { focus: false });
    if (layoutSlice.get().vimMode === "edit") {
      terminal.focus();
    }
  });
  wrapper.addEventListener("click", () => {
    setActiveWindow({ type: "terminal", terminalId: session.id }, { focus: false });
    if (layoutSlice.get().vimMode === "edit") {
      terminal.focus();
    }
  });
  resizer.addEventListener("pointerdown", (event) => {
    startTerminalResize(event, session.id);
  });
  if (view.describeButton) windowDescriber()?.wire(view);
}

export function createTerminalView(session, { focus = false } = {}) {
  const dom = buildTerminalWindowDom(session);
  const { terminal, fitAddon, setRenderPaused } = makeXterm(dom.body);
  installTerminalKeyHandler(terminal, session);
  installTerminalWheelHandler(terminal, session);

  const view = makeTerminalViewRecord(dom, terminal, fitAddon, setRenderPaused, session);
  updateAgentSessionDisplay(view, session);
  installTerminalColorQueryHandlers(view);
  enableWebglRenderer(view);

  // A freshly created (or reattached) view fits synchronously above, BEFORE
  // renderWindows applies the final wrapper height, and its post-layout
  // rAF fit lands while the socket is still connecting (so it no-ops). On a
  // workspace switch that leaves the pty resized too short — the agent repaints
  // fewer rows than the viewport actually has, blanking the bottom until a
  // pop-out forces a real resize. Observe the body so any later layout settle
  // refits the pty to the true viewport. fitTerminalView already no-ops on
  // unchanged dims / a not-yet-open socket, and fitting never grows the body
  // (CSS owns its size), so this can't loop.
  if (typeof ResizeObserver === "function") {
    view.resizeObserver = new ResizeObserver(() => {
      if (view.disposed || view.fitFrame) return;
      view.fitFrame = window.requestAnimationFrame(() => {
        view.fitFrame = null;
        if (view.disposed) return;
        fitTerminalView(view);
      });
    });
    view.resizeObserver.observe(dom.body);
  }

  installTerminalInputForwarding(view, session);
  wireTerminalControls(view, session, terminal);

  terminalViews.set(session.id, view);
  syncTerminalRenderVisibility();
  watchTerminalMouseProtocol(view);
  applyTerminalMouseMode(view);
  view.conn = createTerminalViewSocket(session, view);
  view.conn.connect();
  if (focus) {
    terminal.focus();
  }
  return view;
}

export function disposeTerminalView(id, { updateFocus = true } = {}) {
  const view = terminalViews.get(id);
  if (!view) return;

  // If the window being torn down is the popped-out one, restore the layout —
  // its wrapper is about to be removed from the DOM.
  if (layoutSlice.get().poppedWindow?.type === "terminal" && layoutSlice.get().poppedWindow.terminalId === id) {
    clearWindowPopOut({ refit: false });
  }

  windowDescriber()?.forget(id);
  view.disposed = true;
  // Tear down defensively: if any step throws (e.g. an xterm addon's
  // dispose()), we must STILL remove the view from terminalViews, otherwise a
  // half-destroyed view (closed socket, disposed terminal) lingers in the map
  // and gets reused on the next render — showing a permanently blank pane
  // until a full page reload. The delete() runs in finally for that reason.
  try {
    if (view.refreshFrame) {
      window.cancelAnimationFrame(view.refreshFrame);
      view.refreshFrame = null;
    }
    if (view.fitFrame) {
      window.cancelAnimationFrame(view.fitFrame);
      view.fitFrame = null;
    }
    cancelPendingMouseMotionInput(view);
    view.resizeObserver?.disconnect();
    window.clearTimeout(view.pulseTimer);
    window.clearTimeout(view.resyncTimer);
    window.clearTimeout(view.controlGrantTimer);
    window.clearTimeout(view.restartQuietTimer);
    // Stops the backoff timer, drops the restart registration, closes the socket.
    view.conn?.dispose();
    view.terminal.dispose();
    view.wrapper.remove();
    view.resizer.remove();
  } catch (error) {
    console.warn("Terminal teardown error (continuing):", error);
  } finally {
    terminalViews.delete(id);
  }

  if (
    updateFocus &&
    layoutSlice.get().activeWindow.type === "terminal" &&
    layoutSlice.get().activeWindow.terminalId === id
  ) {
    setActiveWindow(masterWindowRef() || { type: null, terminalId: null, fileId: null }, {
      mode: "normal",
    });
  } else if (updateFocus) {
    updateWindowFocusIndicators();
  }
}

export function clearTerminalViews() {
  for (const id of [...terminalViews.keys()]) {
    disposeTerminalView(id);
  }
}

// --- Spawn / close ---
export async function loadTerminalsForActiveWorkspace() {
  if (!workspaceSlice.get().activeWorkspaceKey) {
    terminalsSlice.set({ terminals: [] });
    terminalsSlice.set({ activeTerminalGroupKey: null });
    clearTerminalViews();
    renderWindows();
    return;
  }

  const workspaceKey = workspaceSlice.get().activeWorkspaceKey;
  if (terminalsSlice.get().activeTerminalGroupKey === workspaceKey) {
    renderWindows();
    restoreActiveWindowForGroup(workspaceKey);
    return;
  }

  const response = await fetch("/api/terminals");
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(payload.error || "Unable to load terminals.");
  }
  if (workspaceSlice.get().activeWorkspaceKey !== workspaceKey) return;

  terminalsSlice.set({ activeTerminalGroupKey: workspaceKey });
  mergeTerminalInventory(payload.terminals || [], {
    acknowledgeAll: !terminalsSlice.get().terminalActivityBaselineComplete,
  });
  // Membership is explicit `terminal` items (ref.terminalId).
  const workspace = activeWorkspace();
  const wantedIds = new Set(
    (workspace?.items || [])
      .filter((item) => item.type === "terminal")
      .map((item) => item.ref?.terminalId)
      .filter(Boolean),
  );
  const belongs = (payload.terminals || []).filter((terminal) => wantedIds.has(terminal.id));
  terminalsSlice.set({ terminals: orderTerminalsForWorkspace(belongs, workspaceKey) });
  refreshTerminalCustomTitles();
  renderWindows();
  restoreActiveWindowForGroup(workspaceKey);
}

// Spawn a terminal for the active workspace. `target` picks the cwd (resolved
// server-side): { type: "base" } (default) -> the workspace's base terminal dir
// (the server's default project dir by default); { type: "ticket", identifier }
// -> that ticket's git worktree (the ticket-worktrees plugin's target; falls
// back to the base dir server-side when none exists); { type: "home" } -> the
// workspace's OWN dedicated folder
// (<workspaces root>/<id>, unique per workspace, mkdir'd on demand).
export async function createTerminalForActiveWorkspace(target = { type: "base" }) {
  const workspace = activeWorkspace();
  if (!workspace) {
    setStatus("Open a workspace first");
    return;
  }

  // The SERVER resolves the cwd from (workspace, target); the new terminal is
  // attached as an explicit `terminal` item.
  const response = await fetch("/api/terminals", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: workspace.key, cols: 100, rows: 24, terminalTarget: target }),
  });
  // A failure's body may not be JSON (a proxy, a dying server): the status
  // still names it, and the server's own `error` wins when it sent one.
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.terminal) {
    throw new Error(payload?.error || `Unable to create terminal (HTTP ${response.status}).`);
  }

  terminalsSlice.set({ terminals: orderTerminalsForWorkspace([...terminalsSlice.get().terminals, payload.terminal]) });
  mergeTerminalInventory([payload.terminal]);
  renderWindows();
  setActiveWindow(
    { type: "terminal", terminalId: payload.terminal.id },
    { mode: "normal" },
  );
  wsAddItem(workspace.key, {
    type: "terminal",
    ref: { terminalId: payload.terminal.id },
  }).catch((error) => setStatus(error.message));
  setStatus(
    target?.type === "ticket"
      ? `Terminal · ${target.identifier}`
      : target?.type === "home"
        ? "Terminal · workspace folder"
        : "Terminal created",
  );
}

// Publish the spawn bar's current width as --spawn-bar-reserve on the window
// layout. A full-width master window (no stack) reads it to right-pad its
// header so the window's own swap/close controls clear the floating "+" and any
// per-ticket buttons instead of sitting under them (css/terminals.css). getBoundingClientRect
// is visual px; ÷ uiScaleValue → CSS px, since the padding is CSS px (uiscale.js).
// +16px covers the bar's 8px right offset plus a gap.
function publishSpawnBarReserve() {
  if (!terminalSpawnBarEl || !windowLayoutEl) return;
  const barWidth = terminalSpawnBarEl.getBoundingClientRect().width / (uiScaleValue || 1);
  if (barWidth > 0) {
    windowLayoutEl.style.setProperty("--spawn-bar-reserve", `${Math.round(barWidth + 16)}px`);
  }
}

// Keep the reserve in sync with the bar's width — ticket buttons added/removed,
// font load, per-display zoom. Fires once on observe(), so the reserve is
// published at boot even before the first renderTerminalSpawnButtons() call.
if (typeof ResizeObserver === "function" && terminalSpawnBarEl) {
  new ResizeObserver(() => publishSpawnBarReserve()).observe(terminalSpawnBarEl);
}

// The window-descriptions plugin's terminal.describe service (its client:
// the describe button, the hover card and the title's headline), or null while
// the plugin is off: then a window has no button, no card and no headline.
function windowDescriber() {
  return pluginHost.services.get("terminal.describe") ?? null;
}

// Plugins activate after the restored workspace's windows are built (app.js
// loads them last, unawaited): once they settle, give each window built
// without the service its describe button, ahead of the move buttons where
// buildTerminalWindowDom puts it.
function attachWindowDescriptions() {
  const describer = windowDescriber();
  if (!describer) return;
  for (const view of terminalViews.values()) {
    const controls = view.moveUpButton?.parentElement;
    if (view.disposed || view.describeButton || !controls) continue;
    view.describeButton = describer.createDescribeButton();
    controls.insertBefore(view.describeButton, view.moveUpButton);
    describer.wire(view);
    describer.refresh(view);
  }
}
window.addEventListener(PLUGINS_READY_EVENT, attachWindowDescriptions);

// uiscale.js emits `ui-scale:changed` instead of reaching down into this module
// (breaks the uiscale → terminals up-edge; pinned by probe-fe-layering). Reshape
// every terminal's xterm fontSize, then refit on the next frame — zoom reflows
// synchronously, but layout must settle before reshaping the ptys.
window.addEventListener("ui-scale:changed", (event) => {
  const { fontSize } = event.detail;
  for (const view of terminalViews.values()) {
    if (view.terminal && view.terminal.options.fontSize !== fontSize) {
      view.terminal.options.fontSize = fontSize;
    }
  }
  window.requestAnimationFrame(fitAllTerminals);
});

// The "ticket" target is the ticket-worktrees plugin's (3.12): /api/config
// terminalTargets lists it only while the plugin is on. A server without the
// field is older than the plugin, where core resolved it: show the buttons.
function ticketTargetOffered() {
  const targets = workspaceSlice.get().config?.terminalTargets;
  return !Array.isArray(targets) || targets.includes("ticket");
}

// Render the per-ticket terminal-spawn buttons next to the "+" button: one
// accent-colored button per associated ticket, opening a terminal in that
// ticket's worktree. Rebuilt whenever the active workspace or its tickets change.
export function renderTerminalSpawnButtons() {
  if (!terminalSpawnBarEl) return;
  terminalSpawnBarEl
    .querySelectorAll(".terminal-ticket-button")
    .forEach((button) => button.remove());
  const tickets = ticketTargetOffered() ? activeWorkspace()?.tickets || [] : [];
  for (const ticket of tickets) {
    if (!ticket?.identifier) continue;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "icon-button terminal-ticket-button";
    button.title = `New terminal in the ${ticket.identifier} worktree`;
    button.setAttribute("aria-label", `New terminal in ${ticket.identifier}`);
    const label = document.createElement("span");
    label.className = "terminal-ticket-label";
    label.textContent = ticket.identifier;
    button.append(label);
    button.addEventListener("click", () => {
      createTerminalForActiveWorkspace({ type: "ticket", identifier: ticket.identifier }).catch(
        (error) => reportError(error, { title: "Couldn't create a terminal" }),
      );
    });
    // Insert before the "+" so it stays rightmost.
    terminalSpawnBarEl.insertBefore(button, addTerminalButtonEl);
  }
  // Ticket buttons just changed the bar's width — republish the reserve so a
  // full-width master's header clears the now-wider bar.
  publishSpawnBarReserve();
}

export async function closeTerminal(id) {
  const response = await fetch(`/api/terminals/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  if (!response.ok && response.status !== 404) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || "Unable to close terminal.");
  }

  // Settings › Resources closes terminals of other workspaces too: only one
  // shown here frees space in this layout.
  const shownHere = terminalsSlice.get().terminals.some((terminal) => terminal.id === id);
  terminalsSlice.set({ terminals: terminalsSlice.get().terminals.filter((terminal) => terminal.id !== id) });
  for (const key of Object.keys(layoutSlice.get().terminalOrders)) {
    layoutSlice.get().terminalOrders[key] = layoutSlice.get().terminalOrders[key].filter((terminalId) => terminalId !== id);
  }
  removeTerminalFromInventory(id);
  const layout = shownHere ? terminalLayoutForWorkspace() : null;
  if (layout) {
    // Closing a window invalidates the manual stack sizing: keeping the
    // remaining windows' fixed heights would leave the freed space as an
    // empty gap below them. Reset to even flex distribution instead.
    layout.manuallySized = false;
    layout.heights = {};
  }
  // Detach the terminal item from the workspace (the pty is already gone). The
  // close button lives in the active workspace, so that's where the item is.
  const workspace = activeWorkspace();
  const item = (workspace?.items || []).find(
    (it) => it.type === "terminal" && it.ref?.terminalId === id,
  );
  if (item) wsRemoveItem(workspace.key, item.id).catch((error) => setStatus(error.message));
  disposeTerminalView(id);
  renderWindows();
  saveStateSoon();
  setStatus("Terminal closed");
}
