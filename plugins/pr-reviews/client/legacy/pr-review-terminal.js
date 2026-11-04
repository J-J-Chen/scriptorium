// pr-review-terminal.js — one review session's xterm viewer on the Reviews page.
// Disposing a view only detaches its socket; the server owns the agent and its
// transcript independently of navigation. This is a self-contained port of the
// workspace terminal invariants (terminals.js) that review windows need, so the
// Reviews page never imports the workspace window manager (probe-fe-layering h):
//   - render stalls neutralized; covered views pause painting but keep parsing
//     and acknowledging output (the pause setter neutralizeXtermRenderStalls
//     returns), and reveal repaints at once;
//   - `?outputAck=1` credits: each frame is acknowledged once, after xterm parsed it;
//   - forced repaints only for replay frames or the DOM renderer (WebGL paints
//     itself), never a per-frame refresh;
//   - server-authoritative geometry: control moves only via the explicit
//     "take control" chip, server sole-viewer promotion, or the restoration
//     claim after a reconnect — never on a pointerdown; followers letterbox;
//   - only the live controller answers terminal status/colour queries;
//   - hover-only mouse motion is coalesced per animation frame (ephemeral);
//   - plain Escape leaves Insert and is NEVER sent to the agent (a stray \x1b
//     aborts a Codex turn); Shift+Escape sends it; Shift+Enter sends the key message;
//   - a host-blocked session (5.12: its daemon speaks another protocol) shows
//     the same banner as a workspace window and sends nothing (reviewHostBlocked).
// The terminal protocol (inbound types, replay, output-ack credits, reconnect)
// is core/terminal-socket.js, shared with terminals.js (4.35). One view is a
// shared record `rt` and three parts over it: the view (painting, geometry),
// the composer (input, query replies) and the socket (attach proof, restart
// quiet, the per-socket handlers); attachReviewTerminal assembles them.
import { workspaceSlice } from "/js/core/state.js";
import { buildTerminalTheme, buildTerminalOscColors } from "/js/core/constants.js";
import { onThemeChange } from "/js/core/theme.js";
import { neutralizeXtermRenderStalls, xtermLinkHandler } from "/js/core/util.js";
import { terminalFontSize } from "/js/uiscale.js";
import {
  restartAnnounced,
  restartQuietDeadline,
  restorationClaimAllowed,
  RESTART_PRIORITY,
} from "/js/core/server-restart.js";
import { createTerminalSocket } from "/js/core/terminal-socket.js";
import { geometryClaimsHeld } from "/js/core/restart-reload.js";
import { apiFetch } from "/js/core/api.js";
import { html, render } from "/js/core/html.js";

const RESTORATION_GRACE_MS = 1500;
// The socket opens and replays before the server attempts the pty attach, so
// only live output, or a replay followed by this long without a transient exit,
// proves the attach worked and resets the reconnect backoff.
const ATTACH_PROOF_MS = 10000;
const HOST_DOWN_TEXT = "Terminal is not running — will retry";
const CONNECTION_LOST_TEXT = "Connection lost · reconnecting…";
let reviewRestartKeySeq = 0;

function pageActive() {
  return document.visibilityState === "visible" && document.hasFocus();
}

// Hover-only motion (no button held) under any-motion tracking. Only a complete
// report qualifies, so a batched durable suffix is never dropped with it.
function isMouseMotionReport(data) {
  const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data);
  if (sgr) {
    const code = Number(sgr[1]);
    return (code & 32) !== 0 && (code & 3) === 3;
  }
  if (data.startsWith("\x1b[M") && data.length === 6) {
    const code = data.charCodeAt(3) - 32;
    return (code & 32) !== 0 && (code & 3) === 3;
  }
  return false;
}

export function attachReviewTerminal(container, terminalId, { onStatus, onEscape, getMode, onFocusChange } = {}) {
  const terminal = new Terminal({
    // Bare \n stays a cursor-down: converting it corrupts partial TUI redraws.
    convertEol: false,
    customGlyphs: false,
    cursorBlink: true,
    cursorInactiveStyle: "bar",
    cursorStyle: "bar",
    cursorWidth: 1,
    fontFamily: '"SF Mono", Menlo, Monaco, "Cascadia Mono", Consolas, "Liberation Mono", monospace',
    fontSize: terminalFontSize(),
    // As terminals.js: /api/config terminalScrollback (5.20a; 50000 from a
    // server without the field).
    scrollback: workspaceSlice.get().config?.terminalScrollback ?? 50000,
    theme: buildTerminalTheme(),
    linkHandler: xtermLinkHandler,
  });
  const fitAddon = new FitAddon.FitAddon();
  terminal.loadAddon(fitAddon);
  terminal.open(container);
  const setRenderPaused = neutralizeXtermRenderStalls(terminal); // open() creates _renderService
  if (container.getClientRects().length) fitAddon.fit();

  const rt = createReviewRecord({ container, terminalId, terminal, fitAddon, onStatus });
  const view = createReviewView(rt);
  const composer = installReviewComposer(rt, { onEscape, getMode, onFocusChange });
  rt.conn = createReviewSocket(rt, view);

  function setCovered(next) {
    const paused = Boolean(next);
    if (rt.disposed || rt.covered === paused) return;
    rt.covered = paused;
    setRenderPaused(paused);
    view.cancelRepaint();
    if (!paused) {
      view.fit();
      view.repaintNow(); // an idle session must not wait for output to reappear
      if (rt.retryOnReveal) {
        rt.retryOnReveal = false;
        rt.conn.connect();
      }
    }
  }

  const onScale = () => {
    terminal.options.fontSize = terminalFontSize();
    view.scheduleFit();
  };
  const onWake = () => {
    if (document.visibilityState !== "visible") return;
    view.scheduleFit();
    view.cancelRepaint();
    view.repaintNow();
  };
  const observer = new ResizeObserver(view.scheduleFit);
  observer.observe(container);
  // Settings → Display: the session re-themes at once, as workspace terminals
  // do (app.js), and its colour-query replies follow (installReviewComposer).
  const stopTheme = onThemeChange(() => {
    terminal.options.theme = buildTerminalTheme();
  });
  window.addEventListener("ui-scale:changed", onScale);
  window.addEventListener("focus", onWake);
  document.addEventListener("visibilitychange", onWake);

  view.enableWebgl();
  rt.conn.connect();

  return {
    focus() {
      if (!rt.disposed) terminal.focus();
    },
    blur() {
      if (!rt.disposed) terminal.blur();
    },
    setCovered,
    repaint() {
      view.cancelRepaint();
      view.repaintNow();
    },
    fit: view.fit,
    claimControl: view.claimControl,
    dispose() {
      if (rt.disposed) return;
      rt.disposed = true;
      clearTimeout(rt.attachProofTimer);
      clearTimeout(rt.controlGrantTimer);
      clearTimeout(rt.restartQuietTimer);
      if (rt.fitFrame) cancelAnimationFrame(rt.fitFrame);
      view.cancelRepaint();
      composer.dispose(); // its pending hover sample and focus listeners
      observer.disconnect();
      stopTheme();
      window.removeEventListener("ui-scale:changed", onScale);
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
      // Stops the backoff timer, drops the restart registration, closes the socket.
      rt.conn.dispose();
      rt.chipEl?.remove();
      rt.hostBlockedEl?.remove();
      terminal.dispose();
      container.replaceChildren();
      container.classList.remove("letterboxed");
    },
  };
}

// --- the shared record ---------------------------------------------------------
function createReviewRecord({ container, terminalId, terminal, fitAddon, onStatus }) {
  return {
    container,
    terminalId,
    terminal,
    fitAddon,
    onStatus,
    conn: null, // the core/terminal-socket.js client (createReviewSocket)
    disposed: false,
    hostDown: false, // the last attach failed transiently (fork, EMFILE, respawn)
    attachProofTimer: null,
    retryOnReveal: false,
    replaying: true, // the connect replay is parsing: never forward its query replies
    transientExit: false, // this socket's attach failed (reset per socket)
    exited: false,
    control: null, // our belief (null until `ready`)
    serverControl: null, // the wire's flag: only the live controller answers queries
    wasController: null,
    controlGrantTimer: null,
    viewers: 1,
    authCols: null,
    authRows: null,
    lastSentCols: null,
    lastSentRows: null,
    letterboxed: false,
    covered: false,
    webglAddon: null,
    refreshFrame: null,
    fitFrame: null,
    chipEl: null,
    statusText: "",
    notice: "", // a server notice (read-only: a newer version's terminal)
    hostBlocked: null, // {daemonVersion} while its daemon speaks another protocol (5.12): nothing is sent
    hostBlockedDismissed: false, // Keep read-only hid the banner (input stays refused)
    hostBlockedEl: null,
    // An announced server restart keeps the status line unchanged until this
    // fires (core/server-restart.js); `ready` clears it.
    restartQuietTimer: null,
    restartInputLost: false, // a keystroke was lost in this restart: no quiet status
    droppedAt: 0, // when an open socket last dropped (bounds the restoration claim)
  };
}

function report(rt, text) {
  rt.statusText = text;
  rt.onStatus?.(text);
}

function showStatus(rt) {
  if (rt.exited) report(rt, "Session ended · scrollback kept");
  else if (rt.hostBlocked) report(rt, "Read-only · started by a different version");
  else if (rt.notice) report(rt, rt.notice);
  else if (rt.hostDown) report(rt, HOST_DOWN_TEXT);
  else if (rt.control === true) report(rt, "");
  else if (rt.control === false) report(rt, `Following another window at ${rt.authCols}×${rt.authRows}`);
}

// One frame on the current socket; false when it is not open (or disposed).
function send(rt, message) {
  return !rt.disposed && Boolean(rt.conn?.send(message));
}

// --- a host-blocked session (phase 5 increment 5.12) -----------------------------
// As terminals.js: `ready`'s hostBlocked (its absence clears it), the
// host-blocked frame, or the summary's hostProtocol mark the session; the
// banner says so with [Keep read-only] (hides it; input stays refused) and
// [End session] (DELETE /api/terminals/:id; the exit frame follows). Its
// buttons never take focus.
function summaryHostBlocked(terminal) {
  return terminal && Object.hasOwn(terminal, "hostProtocol") ? { daemonVersion: terminal.hostProtocol } : null;
}

function setReviewHostBlocked(rt, info) {
  if (rt.disposed) return;
  if (info && typeof info === "object") {
    rt.hostBlocked = { daemonVersion: Number.isInteger(info.daemonVersion) ? info.daemonVersion : null };
  } else {
    rt.hostBlocked = null;
    rt.hostBlockedDismissed = false;
  }
  syncReviewHostBlocked(rt);
  showStatus(rt);
}

function reviewHostBlockedTemplate(rt) {
  const version = rt.hostBlocked.daemonVersion;
  const protocol = version === null ? "an unknown protocol" : `protocol v${version}`;
  const target = version === null ? "the version that started it" : `a version supporting v${version}`;
  return html`<span class="terminal-host-blocked-text">Started by a different version (${protocol}); still running and capturing. Update or roll back to ${target} to type here.</span>
    <button type="button" class="terminal-host-blocked-keep" data-host-blocked="keep" title="Hide this; the session stays read-only here">Keep read-only</button>
    <button type="button" class="terminal-host-blocked-end" data-host-blocked="end" title="End its shell and agent">End session</button>`;
}

async function endReviewSession(rt) {
  try {
    await apiFetch(`/api/terminals/${encodeURIComponent(rt.terminalId)}`, { method: "DELETE" });
  } catch (error) {
    if (error?.status !== 404) report(rt, `Couldn't end the session: ${error?.message || "the server did not answer"}`);
  }
}

function syncReviewHostBlocked(rt) {
  if (!rt.hostBlocked || rt.hostBlockedDismissed || rt.exited) {
    if (rt.hostBlockedEl && !rt.hostBlockedEl.hidden) rt.hostBlockedEl.hidden = true;
    return;
  }
  if (!rt.hostBlockedEl) {
    const banner = document.createElement("div");
    banner.className = "terminal-host-blocked terminal-host-blocked-review";
    banner.setAttribute("role", "status");
    banner.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) event.preventDefault();
    });
    banner.addEventListener("mousedown", (event) => {
      if (event.target.closest("button")) event.preventDefault();
    });
    banner.addEventListener("click", (event) => {
      const action = event.target.closest("button")?.dataset.hostBlocked;
      if (!action) return;
      event.stopPropagation();
      if (action === "keep") {
        rt.hostBlockedDismissed = true;
        syncReviewHostBlocked(rt);
      } else if (action === "end") void endReviewSession(rt);
    });
    // Outside the letterboxed body (it scrolls), next to it, like the chip.
    rt.container.after(banner);
    rt.hostBlockedEl = banner;
  }
  if (rt.hostBlockedEl.hidden) rt.hostBlockedEl.hidden = false;
  render(reviewHostBlockedTemplate(rt), rt.hostBlockedEl);
}

// --- the view: painting -------------------------------------------------------
function createReviewPainter(rt) {
  const { terminal, terminalId } = rt;

  // Repaint the visible viewport NOW: refresh() only marks rows dirty, so flush
  // xterm's render debouncer synchronously (cancelling its queued frame so it
  // cannot fire after dispose).
  function repaintNow() {
    if (rt.disposed || rt.covered || !terminal.rows) return;
    if (!rt.webglAddon) terminal.clearTextureAtlas?.();
    terminal.refresh(0, Math.max(0, terminal.rows - 1));
    try {
      const debouncer = terminal._core?._renderService?._renderDebouncer;
      if (debouncer?._animationFrame) {
        cancelAnimationFrame(debouncer._animationFrame);
        debouncer._animationFrame = undefined;
      }
      debouncer?._innerRefresh?.();
    } catch {
      // Private-shape change: xterm's own frame paints instead.
    }
  }

  function scheduleRepaint() {
    if (rt.disposed || rt.covered || rt.refreshFrame) return;
    rt.refreshFrame = requestAnimationFrame(() => {
      rt.refreshFrame = null;
      repaintNow();
    });
  }

  function cancelRepaint() {
    if (rt.refreshFrame) cancelAnimationFrame(rt.refreshFrame);
    rt.refreshFrame = null;
  }

  // WebGL is opt-in (/api/config.webglTerminals) and has no automatic
  // fallback: on context loss the addon is disposed and this view reverts to
  // the DOM renderer. Any failure leaves the DOM renderer in place.
  function enableWebgl() {
    if (!workspaceSlice.get().config?.webglTerminals || typeof WebglAddon === "undefined") return;
    try {
      const addon = new WebglAddon.WebglAddon({ customGlyphs: false });
      addon.onContextLoss(() => {
        try {
          addon.dispose();
        } catch {
          // already disposed
        }
        rt.webglAddon = null;
        console.warn("review terminal WebGL context lost — reverted to DOM renderer", terminalId);
        scheduleRepaint();
      });
      terminal.loadAddon(addon);
      rt.webglAddon = addon;
    } catch (error) {
      rt.webglAddon = null;
      console.warn("review terminal WebGL renderer unavailable — using DOM renderer", error);
    }
  }

  return { repaintNow, scheduleRepaint, cancelRepaint, enableWebgl };
}

// --- the view: geometry -------------------------------------------------------
function createReviewView(rt) {
  const { terminal, fitAddon, container } = rt;
  const painter = createReviewPainter(rt);
  const { scheduleRepaint } = painter;
  const socketOpen = () => rt.conn?.socket?.readyState === WebSocket.OPEN;
  // Not from a page update-banner.js auto-reloaded while hidden, until it is
  // first visible (5.9); onWake's fit then pushes.
  const canPushGeometry = () => rt.control === true && !rt.exited && !geometryClaimsHeld() && (rt.viewers <= 1 || pageActive());

  function resizeToAuthoritative() {
    if (rt.authCols == null || rt.authRows == null) return;
    if (terminal.cols !== rt.authCols || terminal.rows !== rt.authRows) terminal.resize(rt.authCols, rt.authRows);
  }

  function updateChip() {
    if (!rt.letterboxed || rt.exited) {
      rt.chipEl?.classList.remove("visible");
      return;
    }
    if (!rt.chipEl) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "reviews-term-chip";
      chip.tabIndex = -1;
      chip.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      chip.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        claimControl();
      });
      // Outside the letterboxed body (it scrolls), next to it in the window.
      container.after(chip);
      rt.chipEl = chip;
    }
    rt.chipEl.textContent = rt.control === true
      ? `${rt.authCols}×${rt.authRows} — refits on focus`
      : `following ${rt.authCols}×${rt.authRows} — take control`;
    rt.chipEl.classList.add("visible");
  }

  function clearLetterbox() {
    if (!rt.letterboxed) return;
    rt.letterboxed = false;
    container.classList.remove("letterboxed");
    updateChip();
  }

  function follow() {
    if (rt.exited) {
      clearLetterbox();
      return;
    }
    if (rt.authCols == null) return; // pre-ready: role unknown
    resizeToAuthoritative();
    rt.letterboxed = true;
    container.classList.add("letterboxed");
    updateChip();
    scheduleRepaint();
  }

  function fit() {
    if (rt.disposed || rt.covered || !socketOpen()) return;
    if (!container.getClientRects().length) return;
    if (rt.exited) {
      const { cols, rows } = terminal;
      fitAddon.fit();
      if (!rt.webglAddon || cols !== terminal.cols || rows !== terminal.rows) scheduleRepaint();
      return;
    }
    if (!canPushGeometry()) {
      follow(); // pin + letterbox; never fits, never sends
      return;
    }
    const beforeCols = terminal.cols;
    const beforeRows = terminal.rows;
    const wasLetterboxed = rt.letterboxed;
    fitAddon.fit();
    clearLetterbox();
    if (!rt.webglAddon || wasLetterboxed || beforeCols !== terminal.cols || beforeRows !== terminal.rows) scheduleRepaint();
    const { cols, rows } = terminal;
    if (rt.lastSentCols === cols && rt.lastSentRows === rows) return;
    rt.lastSentCols = cols;
    rt.lastSentRows = rows;
    send(rt, { type: "resize", cols, rows, fit: 1 });
  }

  function scheduleFit() {
    if (rt.disposed || rt.fitFrame) return;
    rt.fitFrame = requestAnimationFrame(() => {
      rt.fitFrame = null;
      fit();
    });
  }

  function applyGeometry(cols, rows, nextControl, nextViewers) {
    rt.viewers = nextViewers ?? rt.viewers;
    if (rt.exited) {
      clearLetterbox();
      return;
    }
    if (nextControl === false && rt.controlGrantTimer) {
      clearTimeout(rt.controlGrantTimer);
      rt.controlGrantTimer = null;
    }
    rt.authCols = cols ?? rt.authCols;
    rt.authRows = rows ?? rt.authRows;
    // Dedupe against authoritative truth: a promoted controller must not
    // re-push identical dims, and a later claim starts from the truth.
    rt.lastSentCols = rt.authCols;
    rt.lastSentRows = rt.authRows;
    rt.control = nextControl;
    if (rt.covered) {
      // A covered view defers its own fit, but snapshots and output still
      // parse at the server's grid. Never sends, never changes the role.
      resizeToAuthoritative();
      updateChip();
      showStatus(rt);
      return;
    }
    if (rt.control === true) fit();
    else follow();
    updateChip();
    showStatus(rt);
  }

  function sendClaim(cols, rows) {
    if (rt.exited || !socketOpen() || geometryClaimsHeld()) return;
    const dims = cols != null && rows != null
      ? { cols, rows }
      : (fitAddon.proposeDimensions() ?? { cols: terminal.cols, rows: terminal.rows });
    rt.lastSentCols = dims.cols;
    rt.lastSentRows = dims.rows;
    // Applied on the echo, not locally: geometry stays server-authoritative.
    send(rt, { type: "resize", cols: dims.cols, rows: dims.rows, claim: 1 });
  }

  function claimControl() {
    sendClaim(null, null);
  }

  return { ...painter, clearLetterbox, follow, fit, scheduleFit, applyGeometry, sendClaim, claimControl };
}

// --- the composer: input and query replies -----------------------------------
function installReviewComposer(rt, { onEscape, getMode, onFocusChange }) {
  const { terminal, container } = rt;
  let motionData = null;
  let motionFrame = null;

  function sendInput(data, { ephemeral = false } = {}) {
    const socket = rt.conn?.socket;
    if (rt.replaying || rt.exited || rt.disposed || rt.hostBlocked || socket?.readyState !== WebSocket.OPEN) return false;
    // A hover sample is a point-in-time position; a backed-up socket gets a
    // newer one instead of queueing stale positions.
    if (ephemeral && socket.bufferedAmount > 0) return false;
    return rt.conn.send({ type: "input", data, ...(ephemeral ? { ephemeral: 1 } : {}) });
  }

  function cancelMotion() {
    if (motionFrame) cancelAnimationFrame(motionFrame);
    motionFrame = null;
    motionData = null;
  }

  function queueMotion(data) {
    motionData = data;
    if (motionFrame) return;
    motionFrame = requestAnimationFrame(() => {
      motionFrame = null;
      const latest = motionData;
      motionData = null;
      if (latest && !rt.disposed) sendInput(latest, { ephemeral: true });
    });
  }

  // Protocol queries: only the live controller answers.
  const answersQueries = () => !rt.disposed && !rt.exited && !rt.replaying && rt.serverControl === true;
  for (const prefix of ["", "?"]) {
    terminal.parser.registerCsiHandler({ prefix, final: "n" }, (params) => {
      const cursorQuery = params[0] === 6;
      if (!cursorQuery && (prefix || params[0] !== 5)) return false;
      // Followers would duplicate the reply and replayed queries are history;
      // a covered controller still answers (Codex waits on its cursor reply).
      if (answersQueries()) {
        const buffer = terminal.buffer.active;
        sendInput(cursorQuery ? `\x1b[${prefix}${buffer.cursorY + 1};${buffer.cursorX + 1}R` : "\x1b[0n");
      }
      return true; // consume suppressed queries too, so xterm never replies itself
    });
  }
  for (const identifier of Object.keys(buildTerminalOscColors())) {
    terminal.parser.registerOscHandler(Number(identifier), (data) => {
      if (data.trim() !== "?") return false;
      // The colour the terminal paints now (a theme change re-sets it).
      if (answersQueries()) sendInput(`\x1b]${identifier};${buildTerminalOscColors(terminal.options.theme)[identifier]}\x1b\\`);
      return true;
    });
  }

  terminal.onData((data) => {
    const isMouseReport = data.startsWith("\x1b[<") || data.startsWith("\x1b[M");
    const focusReport = data === "\x1b[I" || data === "\x1b[O";
    if (rt.replaying) {
      // A reconnecting socket (CONNECTING, or open before its replay ends)
      // drops keys: a restart's quiet status ends at once.
      if (!isMouseReport && !focusReport) noteRestartInput(rt, false);
      return;
    }
    if (isMouseReport) {
      if (isMouseMotionReport(data)) queueMotion(data);
      else {
        cancelMotion(); // a durable event makes a pending hover sample stale
        sendInput(data);
      }
      return;
    }
    // Keys reach the agent only from the xterm that holds DOM focus in Insert
    // mode. Focus reports ride the same focus gate.
    if (!container.contains(document.activeElement)) return;
    if (!focusReport && getMode?.() === "normal") return;
    cancelMotion();
    const sent = sendInput(data);
    if (!focusReport) noteRestartInput(rt, sent);
  });

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const bare = !event.metaKey && !event.ctrlKey && !event.altKey;
    if (event.key === "Escape" && bare) {
      event.preventDefault();
      if (event.shiftKey) {
        cancelMotion();
        noteRestartInput(rt, sendInput("\x1b"));
      } else {
        onEscape?.();
      }
      return false;
    }
    if ((event.key === "Enter" || event.code === "NumpadEnter") && event.shiftKey && bare) {
      event.preventDefault();
      noteRestartInput(rt, !rt.replaying && !rt.exited && !rt.hostBlocked && send(rt, { type: "key", key: "shift-enter" }));
      return false;
    }
    if (event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "c" && terminal.hasSelection()) {
      event.preventDefault();
      void navigator.clipboard.writeText(terminal.getSelection()).catch(() => report(rt, "Unable to copy the selection"));
      return false;
    }
    return true;
  });

  const onFocusIn = () => onFocusChange?.(true);
  const onFocusOut = (event) => {
    if (!container.contains(event.relatedTarget)) onFocusChange?.(false);
  };
  container.addEventListener("focusin", onFocusIn);
  container.addEventListener("focusout", onFocusOut);

  return {
    dispose() {
      cancelMotion();
      container.removeEventListener("focusin", onFocusIn);
      container.removeEventListener("focusout", onFocusOut);
    },
  };
}

// --- the socket ---------------------------------------------------------------
// Every connect re-runs the server's attach (a ptyhost attach or respawn), so
// a host that keeps failing is retried on an exponential backoff (1s → 30s),
// and not at all while the view is covered (reveal retries at once).
// `attempts` resets only on attach proof (resetOnOpen: false below).
function createReviewSocket(rt, view) {
  return createTerminalSocket({
    terminalId: rt.terminalId,
    write: (data, done) => rt.terminal.write(data, done),
    backoff: (attempts) => (rt.hostDown
      ? Math.min(30000, 1000 * 2 ** Math.min(attempts - 1, 5))
      : Math.min(5000, 500 * attempts)),
    restart: {
      key: `review:${rt.terminalId}:${++reviewRestartKeySeq}`,
      priority: () => (rt.container.contains(document.activeElement) ? RESTART_PRIORITY.focusedTerminal : RESTART_PRIORITY.terminal),
      // Registration needs !transientExit && !hostDown. The single server-back
      // connect skips the /api/terminals pre-check: the server just answered,
      // and a missing terminal still fails the upgrade into the normal path
      // below; it is skipped once exited, and hostDown stays on its own backoff
      // (a transient exit set hostDown, so !transientExit adds nothing there).
      allowed: () => !rt.exited && !rt.hostDown && !rt.transientExit,
    },
    resetOnOpen: false,
    onSocket: () => handleSocket(rt),
    onOpen: () => handleOpen(rt),
    // Live output proves the attach at once.
    onOutput: ({ isReplay }) => {
      if (!isReplay) attachProven(rt);
    },
    onReplayParsed: (socket) => {
      rt.replaying = false;
      showStatus(rt);
      view.scheduleFit();
      armAttachProof(rt, socket);
    },
    onParsed: ({ isReplay }) => {
      if (isReplay || !rt.webglAddon) view.scheduleRepaint();
    },
    onReady: (message) => handleReady(rt, view, message),
    onGeometry: (message) => {
      rt.serverControl = message.control;
      view.applyGeometry(message.cols, message.rows, message.control, message.viewers);
    },
    onNotice: (message) => {
      rt.notice = String(message.message || "");
      showStatus(rt);
    },
    onExit: (message, socket) => handleExit(rt, view, message, socket),
    onHostBlocked: (message) => setReviewHostBlocked(rt, message),
    onInputRefused: (message) => {
      if (message.reason === "host-blocked" && !rt.hostBlocked) setReviewHostBlocked(rt, {});
    },
    onClose: (event, { announced, opened }) => handleClose(rt, event, announced, opened),
    beforeReconnect: (socket) => beforeReconnect(rt, view, socket),
  });
}

function attachProven(rt) {
  clearTimeout(rt.attachProofTimer);
  rt.attachProofTimer = null;
  rt.conn.resetBackoff();
  if (!rt.hostDown) return;
  rt.hostDown = false;
  showStatus(rt);
}

function armAttachProof(rt, current) {
  clearTimeout(rt.attachProofTimer);
  rt.attachProofTimer = setTimeout(() => {
    rt.attachProofTimer = null;
    if (!rt.disposed && rt.conn.socket === current && current.readyState === WebSocket.OPEN) attachProven(rt);
  }, ATTACH_PROOF_MS);
}

// A backoff timer fired outside a restart hold (ws-reconnect re-arms it
// inside one): `current` is the socket whose close scheduled it.
async function beforeReconnect(rt, view, current) {
  if (rt.hostDown && rt.covered) {
    rt.retryOnReveal = true;
    return false;
  }
  // A deleted terminal fails the WebSocket upgrade; tell that apart from
  // a restarting server instead of retrying forever.
  try {
    const response = await fetch("/api/terminals", { signal: AbortSignal.timeout(10000) });
    const inventory = response.ok ? await response.json() : null;
    if (rt.disposed || rt.conn.socket !== current) return false;
    if (inventory && Array.isArray(inventory.terminals) && !inventory.terminals.some((row) => row.id === rt.terminalId)) {
      rt.exited = true;
      view.clearLetterbox();
      report(rt, "This session is gone · restart it from the Verdict menu");
      return false;
    }
  } catch {
    // The server may be restarting; reconnect below.
  }
  return !rt.disposed && rt.conn.socket === current;
}

function startRestartQuiet(rt) {
  if (rt.restartQuietTimer) return;
  const deadline = restartQuietDeadline();
  if (!deadline) return;
  rt.restartQuietTimer = setTimeout(() => revealConnectionLost(rt), Math.max(0, deadline - Date.now()));
}

function revealConnectionLost(rt) {
  if (!rt.restartQuietTimer) return;
  clearTimeout(rt.restartQuietTimer);
  rt.restartQuietTimer = null;
  if (!rt.disposed && !rt.exited) report(rt, CONNECTION_LOST_TEXT);
}

// A keystroke (`sent` = it went out on an OPEN socket) during an announced
// restart is lost: a socket that isn't open drops it, and the dying server
// drops input once it is shutting down (the shutdown frame that opened the
// window follows that). The status shows at once instead of staying quiet,
// so dropped input is never silent; this socket's close then skips the quiet.
function noteRestartInput(rt, sent) {
  const lost = sent ? restartAnnounced() : Boolean(rt.restartQuietTimer) || restartAnnounced();
  if (!lost) return;
  clearTimeout(rt.restartQuietTimer);
  rt.restartQuietTimer = null;
  rt.restartInputLost = true;
  if (!rt.disposed && !rt.exited) report(rt, CONNECTION_LOST_TEXT);
}

// Per-socket state, reset for each new socket. ws-reconnect delivers only the
// current socket's events, so a superseded one never sees it, and its connect
// closes a superseded socket first: a ghost still connecting could take
// control and leave this view a follower that never answers cursor queries.
function handleSocket(rt) {
  clearTimeout(rt.controlGrantTimer);
  rt.controlGrantTimer = null;
  rt.serverControl = null;
  rt.replaying = true;
  rt.transientExit = false;
  if (!rt.statusText && !rt.restartQuietTimer) report(rt, "Connecting…");
}

function handleOpen(rt) {
  // The role arrives with `ready`; until then the push gate fails closed.
  // Only a prompt reconnect may restore control; a late one demotes.
  rt.wasController = rt.control === true && !restorationClaimAllowed(rt.droppedAt) ? null : rt.control;
  rt.control = null;
  rt.lastSentCols = null;
  rt.lastSentRows = null;
}

function handleReady(rt, view, message) {
  clearTimeout(rt.restartQuietTimer);
  rt.restartQuietTimer = null;
  rt.restartInputLost = false;
  if (message.terminal && message.terminal.alive === false) rt.exited = true;
  setReviewHostBlocked(rt, message.hostBlocked || summaryHostBlocked(message.terminal));
  const nextServerControl = message.control ?? true;
  rt.serverControl = nextServerControl;
  const priorRole = rt.wasController;
  rt.wasController = null;
  if (nextServerControl && priorRole === false) {
    // A prior follower won a reconnect race: defer the grant so the prior
    // controller's restoration claim lands first; a control:false cancels it.
    rt.viewers = message.viewers ?? 1;
    rt.authCols = message.terminal?.cols ?? rt.authCols;
    rt.authRows = message.terminal?.rows ?? rt.authRows;
    clearTimeout(rt.controlGrantTimer);
    rt.controlGrantTimer = setTimeout(() => {
      rt.controlGrantTimer = null;
      view.applyGeometry(rt.authCols, rt.authRows, true, rt.viewers);
    }, RESTORATION_GRACE_MS);
    view.follow();
  } else if (!nextServerControl && priorRole === true && !rt.covered && pageActive() && !geometryClaimsHeld()) {
    // Restoration claim: we held control before the drop and the user is
    // looking at this window. A background ex-controller demotes instead.
    rt.viewers = message.viewers ?? 1;
    rt.control = true;
    view.sendClaim(rt.lastSentCols, rt.lastSentRows);
  } else {
    view.applyGeometry(message.terminal?.cols, message.terminal?.rows, nextServerControl, message.viewers ?? 1);
  }
  showStatus(rt);
}

function handleExit(rt, view, message, socket) {
  if (message.transient) {
    // The attach failed, not the session: retry on the backoff above.
    rt.transientExit = true;
    rt.hostDown = true;
    clearTimeout(rt.attachProofTimer);
    rt.attachProofTimer = null;
    report(rt, HOST_DOWN_TEXT);
    socket.close();
    return;
  }
  rt.exited = true;
  syncReviewHostBlocked(rt);
  view.clearLetterbox();
  view.fit();
  rt.terminal.writeln("");
  rt.terminal.writeln(`[process exited: ${message.exitCode ?? "unknown"}]`, view.scheduleRepaint);
  showStatus(rt);
}

// ws-reconnect noted the close FIRST (`announced`: an announced restart keeps
// the status quiet and reconnects on server back, core/server-restart.js).
// After this returns it registers that server-back connect (restart.allowed)
// and arms the backoff; `false` (the session exited) does neither.
function handleClose(rt, event, announced, opened) {
  rt.serverControl = null;
  if (opened) rt.droppedAt = Date.now();
  clearTimeout(rt.attachProofTimer);
  rt.attachProofTimer = null;
  // An unannounced close (the new generation dying or refusing the
  // server-back connect) ends a running restart quiet: the status shows at once.
  if (!announced) {
    clearTimeout(rt.restartQuietTimer);
    rt.restartQuietTimer = null;
    rt.restartInputLost = false;
  }
  if (rt.exited) return false;
  if (announced && opened && !rt.transientExit && !rt.restartInputLost && event.code !== 1013 && event.code !== 4001) {
    startRestartQuiet(rt);
  }
  // 1013 = this viewer stalled past its live backlog: reconnect for a snapshot.
  if (!rt.transientExit && !rt.restartQuietTimer) report(rt, event.code === 1013 ? "Catching up…" : CONNECTION_LOST_TEXT);
}
