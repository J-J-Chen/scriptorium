// wake.js — the WAKE task system FE (design: docs/designs/TASKS-DESIGN.md), the facade the
// shell imports. A server-authoritative projection rendered into a centered
// MODAL popup opened by q / the ☼ button, plus a compact WAKE STRIP at the top
// of the left pane: hot loops first, then sleeping (dormant) tasks soonest wake
// first, then awake cool tasks. Gated by /api/config `tasks`; when off there is
// no socket and both surfaces stay hidden. Its modules, each importing only
// the ones before it (probe-fe-layering rule (o)):
//   wake/model.js   the projection: the task socket, derived lists, time labels
//   wake/detail.js  the modal: its render, verbs, keys, the New Task form,
//                   open/close and the hot-lane walk
//   wake/sleep.js   the strip's Sleeping rows and the key front every row shares
//   wake/list.js    the strip and the ☼ toggle's badge
// This file wires them: what a snapshot or a delta repaints, the source-context
// key bridge, and the wake-notification route. Both surfaces render through
// core/html.js, rows keyed by task id, so a re-render never changes which
// element holds focus.

import { workspaceSlice } from "./core/state.js";
import { setStatus } from "./core/persistence.js";
import { markNotificationRead, tryResolveOpenTarget } from "./notifications/transport.js";
import { pluginHost, PLUGINS_READY_EVENT } from "./core/plugin-host.js";
import { workspaceKeyForTerminalId } from "./model/workspaces.js";
import {
  DORMANT_STATES, tasks, taskSnapshotReady, tasksEnabled, connect, currentHotTaskId,
  dispatchTaskSnapshot, setProjectionHooks,
} from "./wake/model.js";
import {
  adoptPendingSelection, complain, doneWithStatus, focusNextHotEvent, focusPrevHotEvent, focusTerminal,
  handleWakeKeydown, initWakeView, isWakeOpen, openTerminalSleepForm, openWakeAt, renderModal, toggle,
  toggleWakeView,
} from "./wake/detail.js";
import {
  initWakeStrip, pulseRecoveredHotLoops, pulseWakeToggle, rememberRecoveredHotLoop, renderStrip,
  updateWakeToggleBadge,
} from "./wake/list.js";

export { tasksEnabled, focusNextHotEvent, focusPrevHotEvent, handleWakeKeydown, isWakeOpen, toggleWakeView };

let pendingContextAction = null;
let paintedCurrentHotId = null; // the hot loop the last paint ringed (see currentHotTaskId)

// A plugin surface that projects WAKE tasks loads after the boot snapshot (the
// slack plugin's Messages, 3.21): hand it the snapshot it missed once every
// plugin's client ran. Its listeners apply a snapshot idempotently.
window.addEventListener(PLUGINS_READY_EVENT, () => {
  if (taskSnapshotReady) dispatchTaskSnapshot();
});

function render() {
  const currentHotId = currentHotTaskId();
  paintedCurrentHotId = currentHotId;
  renderStrip(currentHotId); // always live, independent of the modal
  updateWakeToggleBadge(); // topbar badge is live too — it survives the Messages/requests overlays
  renderModal(currentHotId);
}

setProjectionHooks({
  snapshot() {
    adoptPendingSelection();
    pulseRecoveredHotLoops();
    dispatchTaskSnapshot();
    render();
    replayPendingWakeContextAction();
    // A wake notification clicked before this tab had its tasks (a cold load
    // from the OS push, or a toast that beat the snapshot) is still pending in
    // the transport: route it now that the task can be resolved.
    tryResolveOpenTarget();
  },
  delta(msg, wasOpen) {
    if (!msg.removed && msg.task?.lane === "hot" && msg.task?.state === "open") {
      // Strict boot recovery can await process reconciliation long enough for
      // this browser to receive its initial snapshot first. Record the same
      // recovered id@birth ledger on every resulting delta (including an
      // equal-episode marker repair for an already-open loop); a reconnect
      // must not pulse that identical recovery a second time.
      rememberRecoveredHotLoop(msg.task);
      if (!wasOpen) pulseWakeToggle();
    }
    adoptPendingSelection(msg.task?.id);
    // Source surfaces (currently Slack Messages) keep their own lightweight
    // Wake projection. Let them converge from the authoritative task delta
    // without importing this feature module and creating another ESM cycle.
    if (msg.task?.id) {
      window.dispatchEvent(
        new CustomEvent("wake:task-delta", {
          detail: { task: msg.task, removed: Boolean(msg.removed) },
        }),
      );
    }
    render();
  },
});

function performWakeContextKey(key, taskIds) {
  for (const taskId of taskIds) {
    const task = tasks.get(taskId);
    if (!task) continue;
    const onDay = ["open", "tray", "today"].includes(task.state);
    const onLedger = DORMANT_STATES.includes(task.state);
    if (!onDay && !onLedger) continue;

    if (key === "d") {
      // `d` finishes only an awake event (hot/Tray/Today). A dormant task is a
      // promise to come back, so a SOURCE `d` must never cancel it unseen; only
      // its own focused Sleeping row in the strip ends it explicitly (2026-10-08:
      // a Slack DM slept until the next morning was completed by a `d` meant to
      // close its window). It still owns its context, so no fallthrough to a
      // containing thread: the caller's own `d` runs instead (Slack Messages
      // closes the window).
      if (!onDay) {
        setStatus(`Wake: still ${task.state}, not done (q opens it)`);
        return false;
      }
      doneWithStatus(task.id);
      return true;
    }
    if (key === "q") {
      toggle(true, { taskId: task.id });
      return true;
    }
    if (key === "s") {
      // An already-dormant task still owns its exact source context: open it
      // selected in the ledger instead of falling through to another candidate
      // (for example an active containing-thread task behind an asleep exact
      // message watch). Awake tasks additionally enter the sleep editor.
      toggle(true, { taskId: task.id, verb: onDay ? "sleep" : null });
      return true;
    }
  }
  return false;
}

function performWakeContextAction(key, taskIds, terminalId = null) {
  if (performWakeContextKey(key, taskIds)) return true;
  // A focused terminal with no current task is the one intentional creation
  // path: `s` opens a Wake-only composer, then the server creates the canonical
  // hot:<terminalId> entity directly asleep. Slack/other source misses remain
  // misses — only an explicit terminalId can take this fallback.
  return key === "s" && terminalId
    ? openTerminalSleepForm(terminalId)
    : false;
}

function replayPendingWakeContextAction() {
  const pending = pendingContextAction;
  pendingContextAction = null;
  if (!pending) return;
  if (
    !performWakeContextAction(pending.key, pending.taskIds, pending.terminalId) &&
    // A dormant owner refused `d` and already said why ("still asleep").
    !(pending.key === "d" && pending.taskIds.some((taskId) =>
      DORMANT_STATES.includes(tasks.get(taskId)?.state)))
  ) {
    setStatus("Wake: event is no longer active");
  }
}

// Contextual normal-mode bridge for source surfaces. `taskIds` is ordered,
// exact provenance supplied by that source (Slack tries the selected message
// before its containing thread; terminal hot loops are `hot:<terminalId>`).
// Quiet dropped watches are intentionally excluded: they have no row in the
// ledger or the strip's Sleeping group, so claiming to open them "selected"
// would point at nothing.
export function handleWakeContextKey(
  key,
  taskIds,
  { deferIfPending = false, terminalId = null } = {},
) {
  if (!tasksEnabled() || !["d", "s", "q"].includes(key)) return false;
  const ids = (Array.isArray(taskIds) ? taskIds : [taskIds]).filter(
    (taskId, index, all) =>
      typeof taskId === "string" &&
      taskId &&
      all.indexOf(taskId) === index,
  );
  if (!ids.length) return false;
  if (!taskSnapshotReady) {
    if (!deferIfPending) return false;
    pendingContextAction = { key, taskIds: ids, terminalId };
    setStatus("Wake: syncing selected event…");
    return true;
  }
  return performWakeContextAction(key, ids, terminalId);
}

// ---------------------------------------------------------------------------
// Wake notifications: every dormant -> awake return is a server notification
// (source "wake", id wake:<taskId>, deepLink #open=wake:<taskId>). Its toast or
// OS-push click reaches here as a cancelable `wake:notification-open` window
// event from notifications/transport.js (which must not import this module).
// Accepting it (preventDefault) needs the task snapshot (and, for a hot loop,
// the workspaces projection), so a cold-load click stays pending in the
// transport until a retry finds both.
// ---------------------------------------------------------------------------
function slackRefFromWatchKey(key) {
  // ["slack-message-watch", version, team, viewer, conversation, threadTs, ts]
  try {
    const tuple = JSON.parse(key);
    if (!Array.isArray(tuple) || tuple.length !== 7 || tuple[0] !== "slack-message-watch") return null;
    return { conversationId: tuple[4], threadTs: tuple[5] || null, ts: tuple[6] || null };
  } catch {
    return null;
  }
}

// A woken Slack watch's message: the card's raw.slackRef, else the live task's
// source key.
function wokenSlackRef(task, raw) {
  const ref = task?.sourceRef || null;
  return raw?.slackRef || (ref?.source === "slack" && typeof ref.key === "string" ? slackRefFromWatchKey(ref.key) : null);
}

// A woken hot loop's terminal: the live task's, else the card's (finished since).
function wokenTaskTerminalId(task, raw) {
  const lane = task ? task.lane : raw?.lane;
  return lane === "hot" ? (task ? task.sourceRef?.key : raw?.terminalId) || null : null;
}

// Open the woken task's SOURCE: a hot loop's terminal, a Slack watch's message,
// a Linear ticket; anything else (a manual reminder, a source that is gone)
// opens WAKE with the task selected. The live task wins; the card's raw fields
// (taskId, lane, terminalId, slackRef, url) cover a task finished since.
function routeWokenTask(taskId, raw) {
  const task = tasks.get(taskId) || null;
  const ref = task?.sourceRef || null;
  const terminalId = wokenTaskTerminalId(task, raw);
  if (terminalId && workspaceKeyForTerminalId(terminalId)) {
    focusTerminal(terminalId);
    return;
  }
  // A Slack watch's message opens through the slack plugin's opener (its
  // client, 3.21: Messages on that message); without it, WAKE.
  const slackRef = wokenSlackRef(task, raw);
  const slackOpener = slackRef ? pluginHost.openers.get("slack") : null;
  if (typeof slackOpener?.open === "function") {
    if (isWakeOpen()) toggle(false); // the modal would cover Messages
    if (slackOpener.open(slackRef)) return;
  }
  const source = ref?.source || task?.source || raw?.source || null;
  const url = task?.deepLink || raw?.url || null;
  // The source's URL opener on the FE plugin host (core/plugin-host.js
  // openers; Linear's is the app's one Linear opener, the desktop app deep
  // link, as Plan/Inbox `o`). With the desktop open off it opens the web app
  // from a toast click, and rejects from an OS-push click (no user activation
  // to open a tab with): WAKE opens instead.
  const opener = url ? pluginHost.openers.get(source) : null;
  if (typeof opener?.openUrl === "function") {
    new Promise((resolve) => resolve(opener.openUrl(url))).catch((error) => {
      openWakeAt(taskId);
      complain(error?.message || `couldn't open ${opener.label || source}`);
    });
    return;
  }
  openWakeAt(taskId);
}

// Whether a woken task's click must stay pending rather than settle for the
// WAKE modal and consume it. A hot loop routes to its terminal, which needs the
// workspaces projection: on a cold load the task snapshot can beat channel.js's,
// so decline until it lands (the transport keeps the target pending and retries
// it on every terminal inventory poll, the same retry an agent: click relies on
// for this race). A task its source's plugin opens (a Linear URL, the linear
// plugin's client since 3.11; a Slack watch's message, the slack plugin's since
// 3.21): until plugins:ready (at most the host's 10s bound) that opener may
// still be loading, so decline; the host's onRetry routes it at plugins:ready,
// or to WAKE at the bound.
function wokenOpenMustWait(taskId, task, raw) {
  if (wokenTaskTerminalId(task, raw)) return !workspaceSlice.get().workspaces.length;
  const slackRef = wokenSlackRef(task, raw);
  const source = slackRef ? "slack" : task?.sourceRef?.source || task?.source || raw?.source || null;
  return Boolean(
    (task?.deepLink || raw?.url || slackRef) && source &&
    !pluginHost.openers.get(source) && pluginHost.pendingOpen.shouldWait(`wake:${taskId}`),
  );
}

// Installed at module evaluation so a cold-load #open=wake: target finds it.
window.addEventListener("wake:notification-open", (event) => {
  const taskId = typeof event.detail?.taskId === "string" ? event.detail.taskId.trim() : "";
  if (!taskId || !taskSnapshotReady) return;
  const raw = event.detail?.raw || null;
  if (wokenOpenMustWait(taskId, tasks.get(taskId) || null, raw)) return;
  event.preventDefault();
  const entityId =
    typeof event.detail?.entityId === "string" && event.detail.entityId
      ? event.detail.entityId
      : `wake:${taskId}`;
  try {
    routeWokenTask(taskId, raw);
  } finally {
    void markNotificationRead(entityId);
  }
});

// ---------------------------------------------------------------------------
// Init (wired from app.js boot)
// ---------------------------------------------------------------------------
export function initWake() {
  if (!document.getElementById("wakeView")) return;
  const enabled = tasksEnabled();
  initWakeView(enabled);
  initWakeStrip(enabled);
  // Feature off: no socket, both surfaces stay hidden (config gate).
  if (!enabled) return;

  // The ring follows the active window, which moves for reasons the task channel
  // never hears about (a y jump, a click, l, closing a terminal) — so repaint on
  // window.js's announcement too, not only on a task delta. Guarded by the last
  // painted id: that event also fires for ordinary window moves that leave the
  // hot lane's ring exactly where it was.
  window.addEventListener("window:active-changed", () => {
    if (currentHotTaskId() !== paintedCurrentHotId) render();
  });

  connect();
}
