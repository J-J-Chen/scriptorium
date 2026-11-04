// wake/model.js — the WAKE projection (the facade is ../wake.js; design:
// docs/designs/TASKS-DESIGN.md). A server-authoritative PROJECTION (mirrors channel.js): one
// WS per tab to the task store (hello -> snapshot -> seq deltas), the derived
// lists every surface reads, and the time labels. It renders nothing: the
// facade registers what a snapshot or a delta repaints (setProjectionHooks),
// so this module imports no surface and no cycle forms (probe-fe-layering
// rule (o)). Gated by /api/config `tasks`; when off there is no socket.

import { layoutSlice, workspaceSlice } from "../core/state.js";
import { noteServerBootId, noteServerRestart, RESTART_PRIORITY } from "../core/server-restart.js";
import { createReconnectingSocket } from "../core/ws-reconnect.js";
import { reportFeErrorOnce } from "../core/errors.js";

export const DAY = 24 * 3600e3;

// --- projection (the rendered truth) ---------------------------------------
export const tasks = new Map(); // id -> task entity (server-pushed)
const TASKS_RESTART_KEY = "tasks";
// A live binding: importers read the current value.
export let taskSnapshotReady = false;

// What a snapshot and a delta repaint, registered by the facade. A delta's
// hook gets the frame and whether its task was an open hot loop before it.
const projectionHooks = { snapshot: () => {}, delta: () => {} };

export function setProjectionHooks(hooks) {
  Object.assign(projectionHooks, hooks);
}

export function tasksEnabled() {
  return Boolean(workspaceSlice.get().config?.tasks);
}

// ---------------------------------------------------------------------------
// The WS channel (mirrors channel.js: hello -> snapshot -> seq deltas, reconnect)
// ---------------------------------------------------------------------------
function socketUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/tasks/socket`;
}

// One task socket per tab (core/ws-reconnect.js): backoff 500ms x attempts,
// capped at 8s, reset on open; an announced restart reconnects once the server
// is back (core/server-restart.js).
const taskChannel = createReconnectingSocket({
  url: socketUrl,
  backoff: (attempts) => Math.min(8000, 500 * attempts),
  restart: { key: TASKS_RESTART_KEY, priority: RESTART_PRIORITY.tasks },
  onOpen: () => send({ type: "hello" }),
  onMessage: (msg) => handleMessage(msg),
});

export function connect() {
  return taskChannel.connect();
}

function send(msg) {
  taskChannel.send(msg);
}

function handleMessage(msg) {
  // A malformed payload must never tear out of the socket loop (fail-loud guard).
  try {
    handleMessageInner(msg);
  } catch (error) {
    reportFeErrorOnce(`wake: ${error?.message || error}`);
  }
}

// The task snapshot for the surfaces that project WAKE tasks (the slack
// plugin's Messages: slack-messages-wake.js).
export function dispatchTaskSnapshot() {
  window.dispatchEvent(
    new CustomEvent("wake:task-snapshot", {
      detail: { tasks: [...tasks.values()] },
    }),
  );
}

function handleMessageInner(msg) {
  switch (msg.type) {
    case "snapshot":
      // Full truth for this tab: reset then apply (boot is silent server-side).
      tasks.clear();
      for (const t of msg.tasks || []) tasks.set(t.id, t);
      taskSnapshotReady = true;
      projectionHooks.snapshot();
      break;
    case "delta": {
      // A hot loop just became active (a brand-new one, or a slept loop reopening)
      // iff it is now open but was not before — the trigger for the toggle pulse.
      const wasOpen = tasks.get(msg.task?.id)?.state === "open";
      if (msg.removed) tasks.delete(msg.task.id);
      else if (msg.task) tasks.set(msg.task.id, msg.task);
      projectionHooks.delta(msg, wasOpen);
      break;
    }
    case "stale-close":
      // Server dropped us as stale (it can only forget us); close locally to drive
      // the reconnect path and re-hello.
      try {
        taskChannel.socket?.close();
      } catch {
        /* ignore */
      }
      break;
    case "ready":
      noteServerBootId(msg.bootId);
      break;
    case "shutdown":
      noteServerRestart(msg.bootId);
      break;
    case "heartbeat":
    case "pong":
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Derived views (pure — read the projection)
// ---------------------------------------------------------------------------
const bySurfaced = (a, b) => (a.stateTimes?.surfacedAt || 0) - (b.stateTimes?.surfacedAt || 0) || a.seq - b.seq;
const byDate = (a, b) => (a.trigger?.date || 0) - (b.trigger?.date || 0) || a.seq - b.seq;
const all = () => [...tasks.values()];
export const trayList = () => all().filter((t) => t.state === "tray").sort(bySurfaced);
export const todayList = () => all().filter((t) => t.state === "today").sort(bySurfaced);
// The awake normal-task lane at the bottom of the left strip (Tray then Today).
// Dormant tasks never join it: they show in the strip's own Sleeping group
// (sleepingList) and in the ledger.
export const wakeTaskList = () => [...trayList(), ...todayList()];
// The strip's Sleeping group (2026-10-08: WAKE sleep is the user's notification
// system, so what is asleep must stay in view). The same membership as
// ledgerGroups, so a clicked row always resolves to a ledger selection; quiet
// `dropped` watches are never listed. Soonest wake first.
export const DORMANT_STATES = ["asleep", "waiting", "parked"];
export const sleepingList = () => all().filter((t) => DORMANT_STATES.includes(t.state)).sort(byDate);
// Hot loops: oldest-open TOP, immutable-id tiebreak (matches the store's hotOrdered).
export const hotList = () =>
  all()
    .filter((t) => t.state === "open")
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

// The day surface list the cursor walks: HOT, then tray, then today (in render order).
export const dayList = () => [...hotList(), ...trayList(), ...todayList()];

// The hot loop you are CURRENTLY on: the one whose terminal is the active window.
// Both surfaces ring it (strip + modal), so the y walk's position is visible
// instead of implicit. Derived from the ACTIVE WINDOW, never from lastHotVisitId:
// that cursor is a resume point which deliberately survives navigating away, so
// painting it would keep claiming "you're here" after you left. At most one loop
// can match (a terminal hosts one hot task), so the ring is singular by
// construction.
export function currentHotTaskId() {
  if (layoutSlice.get().activeWindow?.type !== "terminal" || !layoutSlice.get().activeWindow.terminalId) return null;
  const terminalId = layoutSlice.get().activeWindow.terminalId;
  return hotList().find((it) => it.sourceRef?.key === terminalId)?.id || null;
}

// The ledger's sections, each with a stable `key` (its rows keep their nodes
// across a repaint whose counts changed).
export function ledgerGroups() {
  const waiting = all().filter((t) => t.state === "waiting").sort(byDate);
  const asleep = all().filter((t) => t.state === "asleep").sort(byDate);
  const parked = all().filter((t) => t.state === "parked").sort(byDate);
  const groups = [];
  if (waiting.length) groups.push({ key: "waiting", sec: `waiting · ${waiting.length}`, rows: waiting });
  const buckets = { today: [], tomorrow: [], "this week": [], later: [] };
  for (const t of asleep) buckets[bucket(t.trigger?.date)].push(t);
  for (const b of ["today", "tomorrow", "this week", "later"]) {
    if (buckets[b].length) groups.push({ key: `asleep ${b}`, sec: `asleep — ${b} · ${buckets[b].length}`, rows: buckets[b] });
  }
  if (parked.length) groups.push({ key: "parked", sec: `parked · ${parked.length}`, rows: parked });
  return groups;
}
export const ledgerFlat = () => ledgerGroups().flatMap((g) => g.rows);

export function dormantCounts() {
  return {
    asleep: all().filter((t) => t.state === "asleep").length,
    waiting: all().filter((t) => t.state === "waiting").length,
    parked: all().filter((t) => t.state === "parked").length,
  };
}

// ---------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------
export const WDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
export const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// (durations + dates: wake-when.js parseWhen — "45m" · "1.5h" · "1months3d1h5m" ·
// "8/14" · "2027-08-14" — resolved there to an absolute future timestamp. A bare
// "d" is the day-start boundary (/api/config.dayStartHour via whenOptions(); the
// parser's own default is 4) — "1d" = tomorrow at that hour — where "1day" is an
// exact 24 hours.)

export function wakeLabel(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return `today ${hm}`;
  const tmrw = new Date(now.getTime() + DAY);
  if (d.toDateString() === tmrw.toDateString()) return `tmrw ${hm}`;
  if (ts - now.getTime() < 6 * DAY) return WDAYS[d.getDay()];
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

function bucket(ts) {
  if (!ts) return "later";
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return "today";
  if (d.toDateString() === new Date(now.getTime() + DAY).toDateString()) return "tomorrow";
  if (ts - now.getTime() < 6 * DAY) return "this week";
  return "later";
}
