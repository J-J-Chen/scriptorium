// core/util.js — leaf helpers (path/format/escape + persisted-shape
// normalizers, plus neutralizeXtermRenderStalls and anchorXtermScrollbar, which
// poke a PASSED xterm instance, and xtermLinkHandler, which opens OSC 8 http(s)
// links). No app state; safe for anyone to import. KEEP THIS FILE IMPORT-FREE:
// probe-terminal-render-stalls.mjs serves it standalone (its static server
// maps only /util.js), so a relative import here would 404 the probe.

export function basename(filePath) {
  return filePath.split("/").filter(Boolean).pop() || "reports";
}

// The one HTML escaper (phase 4 increment 4.8): `&<>"'`, and null/undefined
// render as "" (they rendered as "null"/"undefined" before 4.8).
export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Keep automatic stalls from hiding visible output. The returned setter lets
// the app pause rendering ONLY while another window covers this terminal;
// parsing continues, and revealing it flushes deferred sizing + a full repaint.
//
// 1. The render pause: xterm's RenderService pauses ALL painting whenever its
//    IntersectionObserver reports .xterm-screen as non-intersecting — and while
//    paused refresh() silently no-ops. The CSS `zoom` used for per-display UI
//    scaling corrupts the observer's intersection geometry, so the pause fires
//    spuriously on terminals the user is looking at. Ignore observer writes;
//    only the explicit app-owned setter can pause rendering.
// 2. Synchronized output (DEC private mode 2026, new in xterm 6): while a TUI
//    holds ?2026h asserted, refreshRows — INCLUDING the app's forced
//    refresh(0, rows-1) — is diverted into a buffer and nothing paints until
//    the closing ?2026l or a 1s timeout (unbounded in a background-throttled
//    tab, e.g. straddling a stream stall or a mid-frame disconnect). Viewers
//    want immediate paint always; pinning the mode off restores pre-6.0
//    behavior. decPrivateModes is RECREATED by reset() (every RIS-prefixed
//    reconnect replay), so the pin intercepts the property on the CoreService
//    and re-pins each replacement object.
// 3. Resize flush: the installed xterm beta's flushSync consumes its whole
//    queue, including the prefix already parsed by an earlier time slice.
//    Expanding during output can therefore replay text/cursor movement and
//    callbacks. Compact that consumed prefix before delegating to the native
//    flush, preserving its pending-output-before-resize ordering.
//
// The private member names survive the vendored minified build (verified for
// @xterm/xterm 6.0.0 AND 6.1.0-beta.285); scripts/probe-terminal-render-stalls.mjs pins the
// contract so an xterm upgrade that breaks the reach fails loudly. Any throw
// degrades to stock (occasionally-stalling) xterm behavior.
export function neutralizeXtermRenderStalls(terminal) {
  let setRenderPaused = () => {};
  try {
    const rs = terminal?._core?._renderService;
    if (rs && "_isPaused" in rs) {
      let paused = false;
      Object.defineProperty(rs, "_isPaused", {
        configurable: true,
        get: () => paused,
        set: () => {},
      });
      setRenderPaused = (next) => {
        if (paused === Boolean(next)) return;
        paused = Boolean(next);
        try {
          rs._renderer?.value?.handleViewportVisibilityChange?.(!paused);
          if (paused) {
            rs._needsFullRefresh = true;
          } else {
            // Match xterm's native resume path without trusting its observer.
            rs._pausedResizeTask?.flush?.();
            rs.refreshRows(0, terminal.rows - 1);
            rs._needsFullRefresh = false;
          }
        } catch {
          // Renderer replacement/private-shape failure must not interrupt a
          // pop/restore or strand its terminal paused. Extra drawing is safe.
          paused = false;
        }
      };
    }
  } catch {
    // Fall back to xterm's default pause behavior.
  }
  try {
    const cs = terminal?._core?.coreService;
    if (cs?.decPrivateModes) {
      const pinSyncOutputOff = (modes) => {
        try {
          Object.defineProperty(modes, "synchronizedOutput", {
            configurable: true,
            get: () => false,
            set: () => {},
          });
        } catch {
          // Leave this modes object stock.
        }
        return modes;
      };
      let modes = pinSyncOutputOff(cs.decPrivateModes);
      Object.defineProperty(cs, "decPrivateModes", {
        configurable: true,
        get: () => modes,
        set: (next) => {
          modes = pinSyncOutputOff(next);
        },
      });
    }
  } catch {
    // Fall back to xterm's default synchronized-output behavior.
  }
  guardXtermResizeFlush(terminal);
  return setRenderPaused;
}

function guardXtermResizeFlush(terminal) {
  try {
    const wb = terminal?._core?._writeBuffer;
    if (
      typeof wb?.flushSync !== "function" ||
      typeof wb._isSyncWriting !== "boolean" ||
      !Number.isInteger(wb._bufferOffset) ||
      !Array.isArray(wb._writeBuffer) ||
      !Array.isArray(wb._callbacks)
    ) return;
    const flushSync = wb.flushSync;
    wb.flushSync = function (...args) {
      const consumed = this._bufferOffset;
      // Keep the native reentrancy guard intact. A completed sync flush uses
      // a large sentinel offset; it is not a consumed prefix to splice.
      if (
        !this._isSyncWriting && Number.isInteger(consumed) && consumed > 0 &&
        Array.isArray(this._writeBuffer) && Array.isArray(this._callbacks) &&
        this._writeBuffer.length === this._callbacks.length && consumed <= this._writeBuffer.length
      ) {
        this._writeBuffer.splice(0, consumed);
        this._callbacks.splice(0, consumed);
        this._bufferOffset = 0;
      }
      return flushSync.apply(this, args);
    };
  } catch {
    // Private-shape change: keep the native resize path.
  }
}

// Pin xterm's scrollbar to the buffer row before a programmatic scroll. xterm 6
// scrolls RELATIVE to its scrollbar element (Viewport.scrollLines: the element's
// scrollTop plus n rows), and a resize moves the buffer row without moving that
// element: its deferred sync refreshes the scroll dimensions a frame later but
// leaves the position (only a view parked at the bottom gets clamped back), and
// a font-size change refreshes nothing. A gg/G or j/k then starts from the stale
// position and lands rows off (gg after the grid grew 28 rows stopped at row
// 28, not 0 — the FE smoke's gg/G flake), for as long as the buffer doesn't
// scroll. Queue and run xterm's sync now (fresh dimensions), then move the
// element to the buffer's row; the scroll event that fires finds no difference,
// so the buffer stays put. scripts/probe-terminal-render-stalls.mjs pins the
// private names; a missing one leaves xterm's own sync in charge.
export function anchorXtermScrollbar(terminal) {
  try {
    const core = terminal?._core;
    const rd = core?._renderService?._renderDebouncer;
    const viewport = core?._viewport;
    if (
      typeof rd?._innerRefresh !== "function" ||
      typeof viewport?.queueSync !== "function" ||
      typeof viewport?.scrollToLine !== "function"
    ) return;
    viewport.queueSync();
    // Cancel the queued frame before flushing (see repaintTerminalViewport):
    // _innerRefresh clears the handle without cancelAnimationFrame.
    if (rd._animationFrame !== undefined) {
      window.cancelAnimationFrame(rd._animationFrame);
      rd._animationFrame = undefined;
    }
    rd._innerRefresh();
    viewport.scrollToLine(terminal.buffer.active.viewportY, true);
  } catch {
    // Private-shape change: keep xterm's own sync.
  }
}

// "Today" / "Yesterday" / a short absolute date — used to group the workspace
// switcher rows by recency.
export function dateGroupLabel(isoDate) {
  const date = new Date(isoDate);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);

  const key = date.toDateString();
  if (key === today.toDateString()) return "Today";
  if (key === yesterday.toDateString()) return "Yesterday";

  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function normalizeTerminalLayouts(layouts) {
  if (!layouts || typeof layouts !== "object") return {};

  const normalized = {};
  for (const [workspaceKey, layout] of Object.entries(layouts)) {
    if (!workspaceKey || !layout || typeof layout !== "object") continue;

    const heights = {};
    if (layout.heights && typeof layout.heights === "object") {
      for (const [terminalId, height] of Object.entries(layout.heights)) {
        const parsedHeight = Math.round(Number(height));
        if (terminalId && Number.isFinite(parsedHeight) && parsedHeight >= 80) {
          heights[terminalId] = parsedHeight;
        }
      }
    }

    const masterWidth =
      typeof layout.masterWidth === "string" && /^\d+(?:\.\d+)?(?:px|%)$/.test(layout.masterWidth)
        ? layout.masterWidth
        : "";

    normalized[workspaceKey] = {
      masterWidth,
      manuallySized: Boolean(layout.manuallySized),
      heights,
    };
  }

  return normalized;
}

export function normalizeTerminalOrders(orders) {
  if (!orders || typeof orders !== "object") return {};

  const normalized = {};
  for (const [workspaceKey, terminalIds] of Object.entries(orders)) {
    if (!workspaceKey || !Array.isArray(terminalIds)) continue;
    normalized[workspaceKey] = terminalIds.filter((id) => typeof id === "string");
  }
  return normalized;
}

export function normalizeFileScrollTops(tops) {
  if (!tops || typeof tops !== "object") return {};

  const normalized = {};
  for (const [fileId, top] of Object.entries(tops)) {
    const parsedTop = Math.round(Number(top));
    // Zero (at-top) is the default render, so those entries carry no signal —
    // dropping them here keeps the persisted map self-pruning.
    if (fileId && Number.isFinite(parsedTop) && parsedTop > 0) normalized[fileId] = parsedTop;
  }
  return normalized;
}

// Placement (which window is master) and focus (which window is active) are both
// device-local, and both persist as ONE window ref per workspace key — same shape,
// same hydration rules, so one normalizer serves both. Keep only well-formed refs:
// server workspace item ids and terminal ids are opaque strings, but a malformed
// localStorage value must never become the active window.
export function normalizeWindowRefsByWorkspace(refs) {
  if (!refs || typeof refs !== "object") return {};

  const normalized = {};
  for (const [workspaceKey, ref] of Object.entries(refs)) {
    if (!workspaceKey || !ref || typeof ref !== "object") continue;
    if (ref.type === "file" && typeof ref.fileId === "string" && ref.fileId) {
      normalized[workspaceKey] = { type: "file", terminalId: null, fileId: ref.fileId };
    } else if (ref.type === "terminal" && typeof ref.terminalId === "string" && ref.terminalId) {
      normalized[workspaceKey] = { type: "terminal", terminalId: ref.terminalId, fileId: null };
    }
  }
  return normalized;
}

export function normalizedKey(event) {
  if (event.code === "KeyJ") return event.shiftKey ? "J" : "j";
  if (event.code === "KeyK") return event.shiftKey ? "K" : "k";
  if (event.code === "KeyG") return event.shiftKey ? "G" : "g";
  if (event.code === "KeyL") return "l";
  return event.key.length === 1 ? event.key.toLowerCase() : event.key;
}

// The digit 1–9 a key press names, Shift or not (⇧1 reads "!" in event.key,
// and some layouts shift their digits); 0 for any other key.
export function digitKey(event) {
  const match = /^(?:Digit|Numpad)([1-9])$/u.exec(event.code || "") || /^([1-9])$/u.exec(event.key || "");
  return match ? Number(match[1]) : 0;
}

// xterm's default OSC 8 activate() is window.confirm("…potentially be
// dangerous"). This app treats http(s) terminal links as ordinary new-tab
// navigations. Non-http schemes stay ignored (xterm also drops them unless
// allowNonHttpProtocols is set).
export const xtermLinkHandler = {
  activate(_event, uri) {
    let href;
    try {
      const parsed = new URL(uri);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      href = parsed.href;
    } catch {
      return;
    }
    window.open(href, "_blank", "noopener,noreferrer");
  },
};

export function asUrl(value, baseUrl = window.location.href) {
  if (typeof value !== "string" || !value.trim()) return null;

  try {
    return new URL(value.trim(), baseUrl).href;
  } catch {
    return null;
  }
}

export function randomId(prefix) {
  if (window.crypto?.randomUUID) {
    return `${prefix}-${window.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// "just now" / "5m ago" / "3h ago" / "2d ago" for an epoch-ms time; "" for
// anything not a finite number. A future time reads "just now". The one copy
// (4.8): the stops chip passes Date.parse(...); WhatsApp treats 0 as unknown.
export function timeAgo(ms) {
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// timeAgo for an ISO string; "" when it is empty or unparsable.
export function requestTimeAgo(iso) {
  if (!iso) return "";
  return timeAgo(Date.parse(iso));
}

export function requestTimestamp(iso) {
  if (!iso) return { short: "", full: "" };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { short: "", full: "" };
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const short = sameDay
    ? time
    : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
  return { short, full: d.toLocaleString() };
}

// Whether this server runs the requests console: /api/config
// features.requests, the REPORT_VIEWER_REQUESTS=1 opt-in (phase 0 increment
// 0.9). Only an explicit `false` turns it off: a config without the field (a
// server older than the flag) keeps the console as it always was.
export function requestsConsoleEnabled(config) {
  return config?.features?.requests !== false;
}

// Copy text to the clipboard, with a DOM-only fallback for when the async
// Clipboard API is unavailable/denied. Import-free (like xtermLinkHandler): a
// probe serves core/util.js standalone.
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.left = "-9999px";
    document.body.append(field);
    field.select();
    document.execCommand("copy");
    field.remove();
  }
}
