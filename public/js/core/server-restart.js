// @ts-check
// core/server-restart.js — import-free leaf (restart-speed item 6a). ONE restart
// detector, ONE HTTP readiness prober and ONE bounded WebSocket connect queue
// for every socket the page holds (notifications, events, workspaces, tasks,
// workspace terminals, the Reviews terminal).
//
// A restart announces itself: the stores send {type:"shutdown", bootId}, then
// every socket closes with 1012 "server restart <bootId>". Per-socket fast
// retries were measured WORSE than plain backoff — Chrome throttles WebSocket
// attempts per renderer, so dialing a refused port buys multi-second penalties.
// Instead the first signal opens a bounded window; a single prober polls
// /api/config (one request in flight, AbortController timeout) and declares the
// server back when a NEW boot id answers. The dying process can still answer a
// keep-alive request (now a 503), and its id is the baseline, so neither counts.
// Sockets that closed inside the window register with reconnectAfterRestart;
// on server back their start() runs through the queue, at most MAX_CONNECTING
// at once, lowest RESTART_PRIORITY first (focused terminal, then notifications).
//
// The baseline boot id is the DYING generation's: the shutdown frame, the 1012
// reason, or the newest ready frame / page-load /api/config — never only the
// page-load copy, which is stale after the second restart. The window stays
// open until every registration has settled or RESTART_WINDOW_MS passes
// (checked lazily too, so a throttled background timer can't stretch it).
// Callers keep their fallback timers and re-arm them while
// restartHoldsReconnect(key), so nothing dials a refused port in the window.
// A registration made once the server is back connects synchronously, inside
// the caller's close handler: the handler then sees its socket replaced and
// must not arm a fallback timer (it would tear the new socket down).
//
// A 401 from the prober (API token enforce mode, api-token.js: this tab's
// cookie is not in the server's token ring) never heals by waiting: the window
// closes and a banner says "Session expired: run `npm run open`".
//
// onServerBootChange(listener) hears every boot change, announced or not (a
// SIGKILL's reconnect too): a known boot id replaced by a newer one, never the
// page's first; the replaced id is retired, so its late frame is no change.
// restartQueueIdle() resolves once no restart window is open and the connect
// queue is empty: every registered socket reconnected or gave up (5.9's
// update-banner.js waits on it before reading /api/config).

// A live restart re-parses every terminal's transcript before the event loop
// frees up (~17s with ~150 sessions), so the window and one probe's timeout
// cover a saturated boot, not just a refused port.
const RESTART_WINDOW_MS = 60000;
const PROBE_INTERVAL_MS = 100;
const PROBE_TIMEOUT_MS = 4000;
const MAX_CONNECTING = 4;
// A queued connect holds its slot until open/close/error, or this long.
const CONNECT_SLOT_MS = 3000;
// Restart-quiet surfaces (the watchdog pill, terminal titles, the Reviews
// status) wait this long from their own drop, never past QUIET_CAP_MS from the
// first restart signal.
const QUIET_MS = 5000;
const QUIET_CAP_MS = 8000;
const RETIRED_MAX = 8;
const AUTH_EXPIRED_ID = "authExpiredBanner";

export const RESTART_PRIORITY = Object.freeze({
  focusedTerminal: 0,
  notifications: 1,
  events: 2,
  workspaces: 3,
  tasks: 4,
  terminal: 5,
});

let knownBootId = null;
// Boot ids known to be dead (a later generation answered). A late signal from
// one opens an already-back window instead of probing again.
const retiredBootIds = [];
// { dyingBootId, openedAt, backAt, registrations: Map(key -> {priority,
//   start, queued}), attempted: Set, probeTimer, probeController, capTimer }
let restartWindow = null;
const connectQueue = []; // { key, priority, order, start, done }
let connecting = 0;
let queueOrder = 0;
const bootChangeListeners = new Set();
const idleWaiters = [];

function isBootId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function currentWindow() {
  if (restartWindow && Date.now() - restartWindow.openedAt > RESTART_WINDOW_MS) closeWindow();
  return restartWindow;
}

function retire(bootId) {
  if (!isBootId(bootId) || retiredBootIds.includes(bootId)) return;
  retiredBootIds.push(bootId);
  if (retiredBootIds.length > RETIRED_MAX) retiredBootIds.shift();
}

// A newer boot id was seen: the frames' `ready`, the page-load /api/config, or
// the prober. Inside a window it is the "server back" edge.
export function noteServerBootId(bootId) {
  if (!isBootId(bootId) || retiredBootIds.includes(bootId)) return;
  const win = currentWindow();
  if (win && bootId === win.dyingBootId) return; // the dying generation's late frame
  const previous = knownBootId;
  knownBootId = bootId;
  if (win && !win.backAt) markBack(win);
  if (!previous || previous === bootId) return;
  // A generation replaced: retired, so a late frame from it changes nothing.
  retire(previous);
  for (const listener of [...bootChangeListeners]) {
    try {
      listener(bootId, previous);
    } catch (error) {
      // Fail loud (the watchdog's window.onerror) without losing the others.
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

// Calls listener(newBootId, previousBootId) on each boot change; returns the
// unsubscribe.
export function onServerBootChange(listener) {
  if (typeof listener !== "function") return () => {};
  bootChangeListeners.add(listener);
  return () => bootChangeListeners.delete(listener);
}

// Resolves at once when nothing restart-related is in flight, else once the
// window has closed (each registration connected, failed, timed out its slot,
// was cancelled, or the 60s cap passed) and the queue drained.
export function restartQueueIdle() {
  if (queueIdle()) return Promise.resolve();
  return new Promise((resolve) => idleWaiters.push(resolve));
}

function queueIdle() {
  return !currentWindow() && connecting === 0 && connectQueue.length === 0;
}

function settleIdleWaiters() {
  if (!idleWaiters.length || !queueIdle()) return;
  for (const resolve of idleWaiters.splice(0)) resolve();
}

// A store's shutdown frame (or a 1012 close): the generation `bootId` (or the
// last one seen) is going away.
export function noteServerRestart(bootId) {
  const dying = isBootId(bootId) ? bootId : knownBootId;
  const win = currentWindow();
  if (win) {
    if (!dying || dying === win.dyingBootId) return;
    if (!win.backAt) {
      if (!win.dyingBootId) win.dyingBootId = dying;
      return;
    }
    // The generation that came back is restarting too: a fresh window.
    closeWindow();
  }
  openWindow(dying, retiredBootIds.includes(dying));
}

// Every participating close handler calls this FIRST. Returns whether the
// close belongs to an announced restart (callers stay quiet and register): a
// 1012, or any close before the server is back. Once it is back the window
// only lingers for the queued connects, so any other close then (the NEW
// generation crashing, a failed connect) is unannounced: its cues show at once.
export function noteSocketClosed(event) {
  if (event?.code === 1012) {
    const match = /^server restart(?: (\S+))?$/.exec(String(event.reason || ""));
    noteServerRestart(match?.[1] || null);
    return Boolean(currentWindow());
  }
  return restartAnnounced();
}

// True from the first restart signal until the server is back. Input sent now
// is lost: the dying server drops input frames once it is shutting down (the
// shutdown frame that opened the window follows that), and a closed socket
// sends nothing.
export function restartAnnounced() {
  const win = currentWindow();
  return Boolean(win && !win.backAt);
}

// When a restart-quiet surface whose drop was announced (noteSocketClosed) may
// show its offline cue: 0 outside a restart window (show at once), else
// min(now + 5s, first signal + 8s).
export function restartQuietDeadline() {
  const win = currentWindow();
  if (!win) return 0;
  return Math.min(Date.now() + QUIET_MS, win.openedAt + QUIET_CAP_MS);
}

// The geometry restoration claim is only for the reconnect that follows a drop
// promptly. A view that drops and reconnects minutes later (a throttled
// background tab the user just returned to) must not resize the shared pty.
export function restorationClaimAllowed(droppedAt) {
  return droppedAt > 0 && Date.now() - droppedAt <= RESTART_WINDOW_MS;
}

// Register how socket `key` reconnects after this restart. start() runs from
// the queue once the server is back (at once if it already is); it must
// re-check its own state, clear its fallback timer and return the new
// WebSocket, or null when no connect is needed. One attempt per key per
// window: a key that fails after server back returns false here and falls
// back to the caller's normal backoff. Once the server is back start() runs
// before this returns, so the caller's close handler must skip its fallback
// schedule when its socket is no longer the current one.
export function reconnectAfterRestart(key, priority, start) {
  const win = currentWindow();
  if (!win || typeof start !== "function") return false;
  if (win.backAt && win.attempted.has(key)) return false;
  const registration = { priority, start, queued: false };
  win.registrations.set(key, registration);
  if (win.backAt) {
    enqueue(win, key, registration);
    pumpConnectQueue();
  }
  return true;
}

// True while `key`'s reconnect belongs to the restart window (waiting for
// server back, or queued behind other connects): its fallback timer re-arms.
export function restartHoldsReconnect(key) {
  const win = currentWindow();
  const registration = win?.registrations.get(key);
  if (!registration) return false;
  if (!registration.queued) return true;
  return connectQueue.some((item) => item.key === key);
}

// A disposed view drops its registration and any queued connect.
export function cancelRestartReconnect(key) {
  const index = connectQueue.findIndex((item) => item.key === key);
  if (index >= 0) connectQueue.splice(index, 1);
  const win = restartWindow;
  if (win?.registrations.delete(key)) maybeCloseWindow(win);
  settleIdleWaiters();
}

function openWindow(dyingBootId, alreadyBack) {
  const now = Date.now();
  const win = {
    dyingBootId,
    openedAt: now,
    backAt: alreadyBack ? now : 0,
    registrations: new Map(),
    attempted: new Set(),
    probeTimer: null,
    probeController: null,
    capTimer: null,
  };
  restartWindow = win;
  win.capTimer = setTimeout(() => {
    if (restartWindow === win) closeWindow();
  }, RESTART_WINDOW_MS);
  if (alreadyBack) {
    // A late close from a generation already replaced: its handler registers
    // synchronously; with nothing registered the window has no work left.
    setTimeout(() => maybeCloseWindow(win), 0);
    return;
  }
  window.addEventListener("focus", probeNow);
  document.addEventListener("visibilitychange", probeNow);
  scheduleProbe(win, PROBE_INTERVAL_MS);
}

function closeWindow() {
  const win = restartWindow;
  if (!win) return;
  restartWindow = null;
  clearTimeout(win.capTimer);
  stopProbe(win);
  settleIdleWaiters();
}

function maybeCloseWindow(win) {
  if (restartWindow === win && win.backAt && win.registrations.size === 0) closeWindow();
}

function markBack(win) {
  win.backAt = Date.now();
  retire(win.dyingBootId);
  stopProbe(win);
  // Queue everything before starting any, so priority (not close order) picks
  // the first slots. Chrome also serializes handshakes to one host, so the
  // order is the order sockets actually open in.
  for (const [key, registration] of win.registrations) enqueue(win, key, registration);
  pumpConnectQueue();
  maybeCloseWindow(win);
}

// --- the prober ---------------------------------------------------------------
function stopProbe(win) {
  clearTimeout(win.probeTimer);
  win.probeTimer = null;
  win.probeController?.abort();
  win.probeController = null;
  window.removeEventListener("focus", probeNow);
  document.removeEventListener("visibilitychange", probeNow);
}

function scheduleProbe(win, delay) {
  if (restartWindow !== win || win.backAt || win.probeTimer || win.probeController) return;
  win.probeTimer = setTimeout(() => {
    win.probeTimer = null;
    void runProbe(win).catch(() => {});
  }, delay);
}

// A tab returning to the foreground probes at once: hidden-tab timers are
// throttled far below PROBE_INTERVAL_MS.
function probeNow() {
  const win = currentWindow();
  if (!win || win.backAt || win.probeController || document.visibilityState === "hidden") return;
  clearTimeout(win.probeTimer);
  win.probeTimer = null;
  void runProbe(win).catch(() => {});
}

async function runProbe(win) {
  if (restartWindow !== win || win.backAt || win.probeController) return;
  const controller = new AbortController();
  win.probeController = controller;
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let bootId = null;
  let unauthorized = false;
  try {
    const response = await fetch("/api/config", { cache: "no-store", signal: controller.signal });
    unauthorized = response.status === 401;
    if (response.ok) {
      const body = await response.json();
      if (isBootId(body?.bootId)) bootId = body.bootId;
    }
  } catch {
    // Refused, aborted or not JSON: still restarting.
  } finally {
    clearTimeout(timeout);
    if (win.probeController === controller) win.probeController = null;
  }
  if (restartWindow !== win || win.backAt) return;
  if (unauthorized) {
    showAuthExpired();
    closeWindow();
    return;
  }
  if (bootId && bootId !== win.dyingBootId) noteServerBootId(bootId);
  if (restartWindow === win && !win.backAt) scheduleProbe(win, PROBE_INTERVAL_MS);
}

// Once per page: the tab needs `npm run open` (a new launch) to work again.
function showAuthExpired() {
  if (document.getElementById(AUTH_EXPIRED_ID)) return;
  const banner = document.createElement("div");
  banner.id = AUTH_EXPIRED_ID;
  banner.className = "auth-expired-banner";
  banner.setAttribute("role", "alert");
  const command = document.createElement("code");
  command.textContent = "npm run open";
  banner.append("Session expired: run ", command, " in the checkout.");
  document.body.append(banner);
}

// --- the connect queue ----------------------------------------------------------
function enqueue(win, key, registration) {
  if (registration.queued) return;
  registration.queued = true;
  win.attempted.add(key);
  const done = () => {
    if (win.registrations.get(key) === registration) win.registrations.delete(key);
    maybeCloseWindow(win);
  };
  const existing = connectQueue.findIndex((item) => item.key === key);
  if (existing >= 0) connectQueue.splice(existing, 1);
  connectQueue.push({ key, priority: registration.priority, order: queueOrder++, start: registration.start, done });
}

function pumpConnectQueue() {
  while (connecting < MAX_CONNECTING && connectQueue.length) {
    connectQueue.sort((a, b) => a.priority - b.priority || a.order - b.order);
    startQueued(connectQueue.shift());
  }
  settleIdleWaiters();
}

function startQueued(item) {
  let socket = null;
  try {
    socket = item.start();
  } catch (error) {
    // Fail loud (the watchdog's window.onerror), but keep draining the queue.
    queueMicrotask(() => {
      throw error;
    });
  }
  if (!socket || typeof socket.addEventListener !== "function" || socket.readyState !== WebSocket.CONNECTING) {
    item.done();
    return;
  }
  connecting += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    connecting -= 1;
    clearTimeout(slotTimer);
    socket.removeEventListener("open", release);
    socket.removeEventListener("close", release);
    socket.removeEventListener("error", release);
    item.done();
    pumpConnectQueue();
  };
  const slotTimer = setTimeout(release, CONNECT_SLOT_MS);
  socket.addEventListener("open", release);
  socket.addEventListener("close", release);
  socket.addEventListener("error", release);
}
