import { APP_VERSION, buildTerminalTheme } from "./js/core/constants.js";
import { layoutSlice, workspaceSlice, overlaysSlice, terminalViews } from "./js/core/state.js";
import { keyboardSinkEl, pickerButtonEl, workspaceListToggleButtonEl, workspaceConfigButtonEl, layoutSplitterEl, leftBarSplitterEl, addTerminalButtonEl, instanceBadgeEl } from "./js/core/dom.js";
import { setStatus, reportError, loadPersistedState } from "./js/core/persistence.js";
import { noteServerBootId } from "./js/core/server-restart.js";
import { pinPageConfig } from "./js/core/restart-reload.js";
import { instanceBadgeModel, renderInstanceBadge } from "./js/core/instance-badge.js";
import { initTheme, onThemeChange } from "./js/core/theme.js";
import {
  dismissNotificationsForId,
  initAppMessageToasts,
  isPageActive,
  isWorkspaceWindowPoolVisible,
  observeWorkspaceWindowPoolReveal,
} from "./js/notifications/toasts.js";
import { initAgentStops } from "./js/widgets/agent-stops.js";
import { initNotificationCenter, markNotificationRead } from "./js/notifications/transport.js";
import { checkDisplayChange, initUiScale } from "./js/uiscale.js";
import { startTerminalActivityPolling, fitAllTerminals, refreshAllTerminalViewports, createTerminalForActiveWorkspace, setTerminalNormalModeKeyHandler } from "./js/terminals.js";
import { handleDragMove, endDrag, startLayoutResize, startLeftBarResize, applyLeftBarWidth } from "./js/layout.js";
import { focusWorkspace, focusList } from "./js/window.js";
import { togglePicker, setupPicker } from "./js/picker.js";
import { toggleWorkspaceConfig, setupWorkspaceConfig, showWorkspaceConfig } from "./js/workspaceconfig.js";
import { openFileWindow, syncServerWorkspaces, applyWorkspaceListVisibility, toggleWorkspaceList } from "./js/workspace.js";
import { connectWorkspaceSocket, serverWorkspaceList, serverWorkspaceOrder, workspaceProjectionReady, wsCreate, wsAddItem, wsRenameItem, wsDelete } from "./js/channel.js";
import { focusNextHotEvent, focusPrevHotEvent, handleWakeContextKey, initWake } from "./js/wake.js";
import { initImageViewer } from "./js/imageviewer.js";
import { initServiceNavigation } from "./js/service-navigation.js";
import { closeSettingsPage, handleSettingsKeydown, initSettingsPage, isSettingsPageOpen, openSettingsPage } from "./js/settings-page.js";
import { pluginHost } from "./js/core/plugin-host.js";
import { loadPlugins, plugins } from "./js/plugin-loader.js";
import { handleGlobalKeydown, handleNormalModeKey } from "./js/keyboard.js";
import { addRouteView, initRouter } from "./js/core/router.js";
import { openKeymapHelp } from "./js/keymap-help.js";
import { initUpdateBanner } from "./js/update-banner.js";

marked.setOptions({
  breaks: false,
  gfm: true,
});

// reportError/reportNotice (core/persistence.js) become toasts from here on;
// before boot, so a failure anywhere after it is seen.
initAppMessageToasts();

// A theme change (Settings → Display, core/theme.js) re-themes the open
// workspace terminals at once (their colour-query replies follow, window.js);
// a review session re-themes itself (pr-review-terminal.js), a request peek
// takes it when it next opens.
onThemeChange(() => {
  const theme = buildTerminalTheme();
  for (const view of terminalViews.values()) {
    try {
      view.terminal.options.theme = theme;
    } catch {
      // a view being disposed
    }
  }
});

// === Unified notification channel + central notifier (watchdog) ============
// One WS per tab to the server-authoritative store (design §7): the FE renders
// only from server-pushed state and emits intents over idempotent HTTP. The
// CENTRAL NOTIFIER (watchdog) is the alerting surface of last resort whose whole
// job is that nothing ever fails silently, even if the FE itself breaks.

// Viewing a destination is the same acknowledgement gesture as clicking its
// notification. Terminal focus is announced by the shared window state machine;
// Slack emits only after an authoritative message row is actually visible. Keep
// the DOM toast response immediate, then let the idempotent server command own
// durable read state and native Notification Center recall.
function acknowledgeVisibleTerminalNotification(windowRef = layoutSlice.get().activeWindow) {
  if (
    !isWorkspaceWindowPoolVisible() ||
    windowRef?.type !== "terminal" ||
    !windowRef.terminalId
  ) {
    return;
  }
  const notificationId = `agent:${windowRef.terminalId}`;
  dismissNotificationsForId(notificationId);
  void markNotificationRead(notificationId, "terminal-window");
}

window.addEventListener("window:active-changed", (event) => {
  acknowledgeVisibleTerminalNotification(event.detail?.window);
});
// A click that brings the browser forward emits `focus` before the pointerdown
// selects its terminal. Defer the ambient visibility acknowledgement one frame
// so it cannot clear the previously-active terminal on the way to the clicked
// one; window:active-changed above still handles the actual switch immediately.
let terminalVisibilityAckFrame = null;
function scheduleVisibleTerminalAcknowledgement() {
  if (terminalVisibilityAckFrame != null) cancelAnimationFrame(terminalVisibilityAckFrame);
  terminalVisibilityAckFrame = requestAnimationFrame(() => {
    terminalVisibilityAckFrame = null;
    acknowledgeVisibleTerminalNotification();
  });
}
window.addEventListener("focus", scheduleVisibleTerminalAcknowledgement);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) scheduleVisibleTerminalAcknowledgement();
});
observeWorkspaceWindowPoolReveal(scheduleVisibleTerminalAcknowledgement);
window.addEventListener("slack:message-read", (event) => {
  const localId = event.detail?.notificationId;
  if (typeof localId === "string" && localId) {
    dismissNotificationsForId(`slack:${localId}`, {
      throughTs: event.detail?.throughTs,
    });
  }
});

workspaceListToggleButtonEl.addEventListener("click", () => {
  toggleWorkspaceList();
});

// The 📁 button toggles the file picker. The picker installs its own keyboard
// handler here too.
pickerButtonEl.addEventListener("click", () => {
  togglePicker();
});
setupPicker();

// The ⚙️ button (next to the file picker) toggles the workspace settings popup.
workspaceConfigButtonEl.addEventListener("click", () => {
  toggleWorkspaceConfig();
});
setupWorkspaceConfig();
initImageViewer();
// A brand-new workspace ("+" tab) pops the config popup so it can be named +
// have tickets added right away (workspace.js dispatches this to avoid a cycle).
window.addEventListener("workspace:created", () => showWorkspaceConfig());

addTerminalButtonEl.addEventListener("click", () => {
  createTerminalForActiveWorkspace().catch((error) =>
    reportError(error, { title: "Couldn't create a terminal" }),
  );
});

let windowResizeTimer = null;
window.addEventListener("resize", () => {
  // Coalesce the stream of resize events fired while dragging the window edge
  // into a single trailing fit, so each pty reshapes once at rest.
  window.clearTimeout(windowResizeTimer);
  windowResizeTimer = window.setTimeout(() => {
    checkDisplayChange();
    fitAllTerminals();
  }, 80);
});
window.addEventListener("focus", () => {
  // Focus catch-up for the geometry gate: a multi-viewer controller swallows
  // fits while unfocused; on focus it refits — lastSent dedup makes this free
  // when nothing changed.
  fitAllTerminals();
});
layoutSplitterEl.addEventListener("pointerdown", startLayoutResize);
leftBarSplitterEl.addEventListener("pointerdown", startLeftBarResize);
// The pop-out backdrop only dims/blurs the background — it is intentionally
// INERT. A popped window is a persistent maximize, dismissed SOLELY by ,Return
// (toggle) or the window's X. Do NOT re-add a click-to-dismiss handler here.
window.addEventListener("pointermove", handleDragMove);
window.addEventListener("pointerup", endDrag);
window.addEventListener("pointercancel", endDrag);

// File windows live in #masterRegion or the stack; a delegated click opens their
// relative markdown links as new file windows.
document.addEventListener("click", (event) => {
  const fileLink = event.target.closest("[data-file-link]");
  if (fileLink) {
    event.preventDefault();
    openFileWindow(decodeURIComponent(fileLink.dataset.fileLink)).catch((error) =>
      reportError(error, { title: "Couldn't open the file" }),
    );
  }
});

// The sink is a focus target for the workspace list; clear whatever a bare key
// left in it (list keys are handled by handleGlobalKeydown below, which is now
// the sole document keydown router — the old target-level + capture-phase list
// dispatchers were folded into its overlay ladder).
keyboardSinkEl.addEventListener("input", () => {
  keyboardSinkEl.value = "";
});

// === Legacy registrations (phase 3 increment 3.4) ===========================
// What is not a plugin yet registers on the FE plugin host
// (core/plugin-host.js) as owner "legacy", exactly as it was wired by hand:
// Settings' key-ladder rung (keyboard.js) and the WAKE bridges the slack
// plugin's Messages page uses (the core.wake service). Each move (3.6-3.21)
// took its entries into its plugin's client (Reviews: the pr-reviews plugin's,
// 3.16). Registered at module evaluation, before boot() and the keydown
// router, so every consumer finds them.
const legacy = pluginHost.forOwner("legacy");

// Key-ladder pages, by order between keyboard.js's core rungs.
// The Settings page (the top bar's gear; settings-page.js) owns the keyboard
// while open, like a modal: Escape closes it (ends a
// first-run checklist), Tab stays inside, everything else stays with its
// controls. It binds no key of its own.
legacy.pages.register({
  id: "settings",
  order: 450,
  title: "Settings",
  isOpen: isSettingsPageOpen,
  open: () => openSettingsPage(),
  close: () => closeSettingsPage(),
  handleKey(event) {
    handleSettingsKeydown(event);
    return true;
  },
});

// The WAKE bridges the slack plugin's Messages page injects into its own key
// table (source-context d/s/q, the y/Y hot-lane walks): core's, shared
// through the host since 3.21 (its client reads them per key).
legacy.services.provide("core.wake", Object.freeze({ handleWakeContextKey, focusNextHotEvent, focusPrevHotEvent }));

document.addEventListener("keydown", handleGlobalKeydown);

// DI seam: terminals.js calls keyboard.js's normal-mode handler by injection, so
// keyboard.js stays the top of the graph with no importer below it.
setTerminalNormalModeKeyHandler(handleNormalModeKey);

// Refresh the widgets the moment the tab is back: a notification read in the
// Gmail/Slack/Linear app while this tab was hidden would still be sitting here
// when the user looks back, and the widget polls rest while hidden (5.27,
// core/visible-interval.js), so for most this is their one refresh on return.
// Every refresh-on-return entry on the plugin host runs (each plugin's), each
// behind its own floor (the host's default is 3000ms, which absorbs alt-tab
// bursts and folds a return's paired focus and visibilitychange). Turning
// visible refreshes even unfocused (uncovered, another Space or display); a
// focus alone refreshes only an active page.
function refreshNotifWidgetsOnReturn() {
  if (!isPageActive()) return;
  pluginHost.refresh.run(Date.now());
}
window.addEventListener("focus", refreshNotifWidgetsOnReturn);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") pluginHost.refresh.run(Date.now());
});

// Returning to the foreground forces a full terminal repaint: a backgrounded tab
// can drop the animation frame that would have painted output that arrived while
// it was hidden, stranding it in the buffer until a scroll. Repaint on return so
// the screen is always current the moment the user looks back.
window.addEventListener("focus", refreshAllTerminalViewports);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAllTerminalViewports();
});

// Verification/debug surface (used by the dev smoke test).
window.__workspaces = {
  ready: () => workspaceProjectionReady,
  list: serverWorkspaceList,
  order: () => serverWorkspaceOrder,
  create: wsCreate,
  addItem: wsAddItem,
  renameItem: wsRenameItem,
  remove: wsDelete,
};

// Verification/debug surface for the FE plugin host: plugins.ready and the
// registries' status (loaded, failed, notices, key conflicts).
window.__plugins = {
  ready: () => plugins.ready,
  status: () => pluginHost.status(),
};

// Debug: read-only snapshot of every live terminal's CLIENT-side state — why a
// terminal is "frozen" (no input). A frozen one shows ws!=="OPEN" (dead socket),
// suppress=true (stuck mid-replay), or active/focused=false while you're trying
// to type into it (input is routed elsewhere). Run window.__terminals() in the
// console; copy(JSON.stringify(window.__terminals(),null,2)) to grab it.
window.__terminals = () => {
  const WS = { 0: "CONNECTING", 1: "OPEN", 2: "CLOSING", 3: "CLOSED" };
  const aw = layoutSlice.get().activeWindow || {};
  const ae = document.activeElement;
  return {
    vimMode: layoutSlice.get().vimMode,
    activeWindow: aw.type === "terminal" ? "terminal:" + String(aw.terminalId || "").slice(0, 8) : aw.type,
    activeElement: (ae?.tagName || "") + "." + String(ae?.className || "").split(" ")[0],
    terminals: [...terminalViews.values()].map((v) => ({
      id: String(v.sessionId || "").slice(0, 8),
      cwd: workspaceSlice.get().config?.homeDir
        ? String(v.session?.cwd || "").replace(`${workspaceSlice.get().config.homeDir}/`, "")
        : String(v.session?.cwd || ""),
      ws: v.socket ? (WS[v.socket.readyState] || v.socket.readyState) : "no-socket",
      suppress: Boolean(v.suppressDataForwarding),
      control: v.control,
      localOnly: Boolean(v.localOnly),
      viewers: v.viewers,
      active: aw.type === "terminal" && aw.terminalId === v.sessionId,
      focused: Boolean(v.body && v.body.contains(ae)),
      // Painting pauses only while another expanded window covers this view;
      // browser intersection callbacks cannot pause a visible terminal.
      paused: Boolean(v.terminal?._core?._renderService?._isPaused),
      // Which renderer this view is on (webgl addon active vs DOM fallback).
      webgl: Boolean(v.webglAddon),
    })),
  };
};

// Test/debug: the live view map (raw refs, deeper than the __terminals()
// snapshot). Used by the FE smoke probe to assert the render-pause neutralization
// holds (see probe-fe-smoke.mjs).
window.__terminalViews = terminalViews;

// /api/config is the one read nothing can run without; a failure throws with
// the server's own `error` when it sent one.
async function fetchBootConfig() {
  let response;
  try {
    response = await fetch("/api/config");
  } catch (error) {
    throw new Error(`Couldn't reach the server (${error.message || "network error"}).`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body || typeof body !== "object") {
    const detail = typeof body?.error === "string" && body.error ? `: ${body.error}` : "";
    throw new Error(`/api/config answered HTTP ${response.status}${detail}`);
  }
  return body;
}

// The full-page boot error: without /api/config no part of the app can run,
// so say what failed and where to look instead of an empty shell.
function showBootError(error) {
  const page = document.createElement("div");
  page.id = "bootError";
  page.className = "boot-error";
  page.setAttribute("role", "alert");
  const panel = document.createElement("div");
  panel.className = "boot-error-panel";
  const title = document.createElement("h1");
  title.className = "boot-error-title";
  title.textContent = "The app couldn't start";
  const message = document.createElement("p");
  message.className = "boot-error-message";
  message.textContent = error?.message || String(error || "Unknown error");
  const hint = document.createElement("p");
  hint.className = "boot-error-hint";
  const code = (text) => {
    const el = document.createElement("code");
    el.textContent = text;
    return el;
  };
  hint.append(
    "Is the server running? ",
    code("npm start"),
    " in the checkout; logs in ",
    code(".logs/"),
  );
  const reload = document.createElement("button");
  reload.type = "button";
  reload.className = "boot-error-reload";
  reload.textContent = "Reload";
  reload.addEventListener("click", () => window.location.reload());
  panel.append(title, message, hint, reload);
  page.append(panel);
  document.getElementById("bootError")?.remove();
  document.body.append(page);
}

async function boot() {
  try {
    loadPersistedState();
    applyWorkspaceListVisibility();
    initTheme(); // index.html already painted a stored light theme
    initUiScale(); // before first paint, so the scale never flashes in
    applyLeftBarWidth();
    try {
      workspaceSlice.set({ config: await fetchBootConfig() });
    } catch (error) {
      showBootError(error);
      return;
    }
    // The restart detector's first baseline; every socket's `ready` refreshes it.
    noteServerBootId(workspaceSlice.get().config.bootId);
    // The Restart button's reload baseline: what this page loaded with, never
    // refreshed (core/restart-reload.js).
    pinPageConfig(workspaceSlice.get().config);
    // The stale-FE banner (5.9): a later boot change whose config differs from
    // that pin offers a reload (or, hidden and draft-free, reloads). Before the
    // sockets connect: it also reads the auto-reloaded page's geometry hold.
    initUpdateBanner();
    // The dev-instance pill (core/instance-badge.js): hidden on the primary, a
    // probe, or a server older than /api/config `instance`. The page's port is
    // the server's (it serves this page).
    renderInstanceBadge(instanceBadgeEl, instanceBadgeModel(workspaceSlice.get().config, { port: window.location.port }));
    // Server-authoritative workspaces: register the projection listener BEFORE
    // connecting so the first snapshot isn't missed, then let syncServerWorkspaces
    // drive the switcher + active workspace.
    window.addEventListener("workspaces:changed", () => syncServerWorkspaces());
    connectWorkspaceSocket();
    syncServerWorkspaces();

    initNotificationCenter();
    initServiceNavigation();
    // "#view=<name>" (core/router.js), after the notification center so its
    // #open= handling stays first; a #view= at load waits for plugins:ready.
    addRouteView("help", openKeymapHelp);
    initRouter({ onUnknown: (name) => setStatus(`No view named ${name}`) });
    // WAKE task system: connect the tasks WS + wire the popup/strip (no-op when
    // the /api/config `tasks` flag is off — no socket, both surfaces stay hidden).
    initWake();
    // The stopped-Claude-sessions chip reads the terminal inventory: listen
    // before the poll's first (silent baseline) answer can land.
    initAgentStops();
    startTerminalActivityPolling();
    // The credential-backed chips start hidden (index.html) and each starter
    // runs only when /api/config integrations has it on (2.9c,
    // core/integrations.js; a server without the field: on). It unhides its
    // chip synchronously, so an enabled chip shows the moment the config does.
    // Each one's starter is its plugin's client (google, linear, slack).

    if (layoutSlice.get().focus === "list") {
      focusList();
    } else {
      focusWorkspace();
    }
    setStatus(`${layoutSlice.get().focus === "list" ? "Workspace list" : "Workspace"} - ${APP_VERSION}`);
    // From here a page that opens (a deep link resolving, a key) wins over a
    // restore a plugin's activate does later (core/state.js viewOpenedSinceBoot).
    window.addEventListener("top-level-view:open", () => {
      overlaysSlice.set({ viewOpenedSinceBoot: true });
    }, { once: true });
    // The plugins' clients (plugin-loader.js), after the core boot and not
    // awaited: plugins.ready / plugins:ready settle once every activate did
    // (at once on a server older than /api/config `plugins`).
    void loadPlugins(workspaceSlice.get().config);
    // Settings' gear (hidden on a server without /api/settings), and on a
    // first run (/api/config firstRun) the checklist, once per boot.
    initSettingsPage();
    if (workspaceSlice.get().config.firstRun === true) openSettingsPage({ firstRun: true });
  } catch (error) {
    reportError(error, { title: "Startup error" });
  }
}

boot();
