// notifications/transport.js — unified notification channel: the WS client
// (snapshot + seq deltas), per-connection subscriptions, idempotent HTTP
// commands, the central notifier / watchdog (#notifWatchdog), and #open= deep
// links. Renders only from server-pushed state; fail-loud, never swallows.

import { workspaceSlice, terminalsSlice } from "../core/state.js";
import { html, nothing, render, renderKeyed } from "../core/html.js";
import { setStatus } from "../core/persistence.js";
import {
  dismissNotificationsForId,
  dismissToast,
  isPageActive,
  isWorkspaceWindowPoolVisible,
  showNotification,
  startRetainedNotificationCountdowns,
  updateNotificationContentForId,
} from "./toasts.js";
import {
  applyNotificationDndPolicy,
  NOTIFICATION_CHANNEL_CHANGED_EVENT,
  setNotificationDndPolicyEpoch,
  shouldSuppressNotificationAlert,
} from "./dnd.js";
import { workspaceKeyForTerminal } from "../model/workspaces.js";
import {
  noteServerBootId,
  noteServerRestart,
  restartQuietDeadline,
  RESTART_PRIORITY,
} from "../core/server-restart.js";
import { createReconnectingSocket } from "../core/ws-reconnect.js";
import { emit, on } from "../core/bus.js";
import { reportFeErrorOnce } from "../core/errors.js";
import { pluginHost } from "../core/plugin-host.js";

const NOTIF_WIDGET_HEARTBEAT_MS = 20000;

// per-widget liveness ping
const NOTIF_PING_MS = 15000;

// channel keepalive ping from the FE
const NOTIF_SERVER_SILENCE_MS = 45000;

// no server msg this long => half-open
// The pill flips to is-offline immediately on an unannounced disconnect (an
// announced restart hides it up to 5s, never past 8s from the first restart
// signal — restartQuietDeadline); only the loud toast waits out this grace, so
// a normal sleep/wake reconnect shows the quiet pill and never the toast.
const NOTIF_CHANNEL_DOWN_GRACE_MS = 15000;

const NOTIF_RESTART_KEY = "notifications";

const notifWatchdogEl = document.querySelector("#notifWatchdog");

const notifWatchdogToggleEl = document.querySelector("#notifWatchdogToggle");

const notifWatchdogCountEl = document.querySelector("#notifWatchdogCount");

const notifWatchdogDropdownEl = document.querySelector("#notifWatchdogDropdown");

const notifEntities = new Map();

// id -> entity (the rendered truth)
const notifSubscriptions = [];

// FE subscriptions (gesture/render live here)
const notifSystemToasts = new Map();

// system entity id -> sticky toast element
const notifSuppressedToastIds = new Set();

// system ids whose TOAST the user dismissed locally — the entity stays active so
// the pill keeps warning; cleared (re-arming a future toast) when it resolves.
const COALESCED_DEGRADED_ID = "__degraded__";

// synthetic toast id: ONE coalesced toast stands in for the whole source-degraded
// family, so a wake-time multi-source blip can't pile up N toasts.
let notifCursor = null;

// `null` distinguishes "not observed yet" from a confirmed-down channel so
// the first failed connection emits the same lifecycle signal as a later drop.
let notifChannelUp = null;

let notifLastServerMsgAt = 0;

let notifChannelDownToast = null;

let notifChannelDownTimer = null;

// Latched at the up->down edge: until this time the pill keeps showing the
// channel as up (an announced restart). 0 = show the offline state at once.
let notifOfflineCueAt = 0;

let notifOfflineCueTimer = null;

let notifWatchdogOpen = false;

function notifSocketUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/notifications/socket`;
}

// Public registration API for product widgets. `criteria` routes server-side;
// `gestureMap`/`render` stay FE-only (the server never sees them).
function subscribeNotifications(sub) {
  const entry = {
    widgetId: sub.widgetId,
    criteria: sub.criteria || {},
    ackUpstreamPolicy: sub.ackUpstreamPolicy || { read: false, dismiss: false, bulk: false },
    toast: sub.toast !== false,
    gestureMap: sub.gestureMap || {},
    render: typeof sub.render === "function" ? sub.render : null,
    lastUpdateTs: Date.now(),
  };
  notifSubscriptions.push(entry);
  if (notifChannel.socket && notifChannel.socket.readyState === 1) {
    sendNotif({ type: "resubscribe", subscriptions: serverSubscriptions() });
  }
  return entry;
}

function serverSubscriptions() {
  return notifSubscriptions.map((s) => ({
    widgetId: s.widgetId,
    criteria: s.criteria,
    ackUpstreamPolicy: s.ackUpstreamPolicy,
    toast: s.toast,
  }));
}

function sendNotif(msg) {
  notifChannel.send(msg);
}

// Idempotent command to the store. Optimistic FE overlay: the entity is updated
// locally, but the server's broadcast is the source of truth — if the command
// is NOT acked (server down/error), we roll the local state back so a dismissed
// card reappears rather than vanishing into phantom local state (design §7).
async function notifCommand(id, command, widgetId) {
  const entity = notifEntities.get(id);
  const before = entity ? { state: entity.state } : null;
  if (entity) {
    entity.state = command === "dismiss" ? "dismissed" : "read";
    renderWatchdog();
    redispatch(entity);
  }
  try {
    const res = await fetch("/api/notifications/ack", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, command, widgetId }),
    });
    if (!res.ok) throw new Error(`ack ${res.status}`);
  } catch {
    // Roll back the optimistic overlay so the card reappears (§7) — but ONLY if
    // no newer server delta replaced the entity object meanwhile; if it did, the
    // server truth already supersedes our overlay and must win.
    const cur = notifEntities.get(id);
    if (cur === entity && before) {
      cur.state = before.state;
      renderWatchdog();
      redispatch(cur);
    }
  }
}

function pidFromRunawayId(id) {
  const m = /^system:runaway-(\d+)$/.exec(id || "");
  return m ? Number(m[1]) : 0;
}

// Kill a runaway process the leak-monitor flagged (the watchdog Kill button).
// Optimistic like notifCommand: resolve the card locally at once so the row and
// toast disappear immediately, POST the kill, and roll the card back (it
// reappears) if the server didn't confirm. The server's own delta — clearing
// the card on a successful kill — is the source of truth and converges with this.
async function killRunawayProcess(id, pid) {
  const entity = notifEntities.get(id);
  const before = entity ? { state: entity.state } : null;
  if (entity) {
    entity.state = "resolved-upstream";
    renderWatchdog();
  }
  try {
    const res = await fetch("/api/notifications/kill-process", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pid }),
    });
    if (!res.ok) throw new Error(`kill ${res.status}`);
  } catch {
    const cur = notifEntities.get(id);
    if (cur === entity && before) {
      cur.state = before.state;
      renderWatchdog();
    }
  }
}

// Clean up the leaked terminal daemons the leak-monitor carded (the watchdog
// Clean up button). The server decides what dies (only daemons whose server is
// provably gone) and the call can take ~20s (a second orphaned sighting, then
// SIGTERM's grace). Like killRunawayProcess the card hides at once; it comes
// back unless the server reports the condition cleared.
async function cleanLeakedDaemons(id) {
  const entity = notifEntities.get(id);
  const before = entity ? { state: entity.state } : null;
  if (entity) {
    entity.state = "resolved-upstream";
    renderWatchdog();
  }
  let cleared = false;
  try {
    const res = await fetch("/api/notifications/clean-leaked-daemons", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    cleared = res.ok && (await res.json()).cleared === true;
  } catch {
    cleared = false;
  }
  const cur = notifEntities.get(id);
  if (!cleared && cur === entity && before && cur.state === "resolved-upstream") {
    cur.state = before.state;
    renderWatchdog();
  }
}

// The sticky toast is a generic component (toasts.js); leak-monitor cards want
// an inline action (Kill / Clean up), so we graft it on here where that context
// lives. stopPropagation keeps the click off the toast's own onActivate
// (local-suppress).
function attachToastAction(toastEl, label, action) {
  const content = toastEl.querySelector(".toast-content");
  if (!content || content.querySelector(".notif-toast-kill")) return;
  const btn = document.createElement("button");
  btn.className = "notif-toast-kill";
  btn.type = "button";
  btn.textContent = label;
  btn.addEventListener("click", (event) => {
    event.stopPropagation();
    action();
  });
  btn.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  });
  content.append(btn);
}

// One notification socket per tab (core/ws-reconnect.js): backoff 500ms x
// attempts, capped at 8s, reset on open. Connect closes a superseded socket
// first: an orphan that says focused:true would suppress native OS alerts for
// up to 45s. A close notes the restart FIRST, so the pill's edge knows whether
// it was announced; an announced one reconnects once the server is back.
const notifChannel = createReconnectingSocket({
  url: notifSocketUrl,
  backoff: (attempts) => Math.min(8000, 500 * attempts),
  restart: { key: NOTIF_RESTART_KEY, priority: RESTART_PRIORITY.notifications },
  onConnectError: () => setNotifChannel(false),
  onOpen: () => {
    notifLastServerMsgAt = Date.now();
    setNotifChannel(true);
    sendNotif({
      type: "hello",
      subscriptions: serverSubscriptions(),
      cursor: notifCursor,
      focused: isPageActive(),
    });
  },
  onFrame: () => {
    notifLastServerMsgAt = Date.now();
  },
  onMessage: (msg) => handleNotifMessage(msg),
  onClose: (_event, announced) => {
    setNotifChannel(false, { announced });
  },
});

function connectNotificationSocket() {
  return notifChannel.connect();
}

function handleNotifMessage(msg) {
  // The notifier must not be able to crash itself on a malformed payload (§9):
  // a throw in applyAlert/renderWatchdog becomes a loud fail-loud card, not an
  // exception that tears out of the socket message loop.
  try {
    handleNotifMessageInner(msg);
  } catch (error) {
    reportFeErrorOnce(`notifier: ${error?.message || error}`);
  }
}

function handleNotifMessageInner(msg) {
  switch (msg.type) {
    case "ready":
      noteServerBootId(msg.bootId);
      setNotificationDndPolicyEpoch(msg.policyEpoch);
      break;
    case "policy":
      applyNotificationDndPolicy(msg.policy);
      break;
    case "snapshot": {
      notifCursor = msg.baseSeq;
      // snapshot = full truth for THIS tab's subscriptions: reset then apply.
      // Reconcile already-painted sticky FYI toasts too: the entity may have
      // been read, muted, dismissed, resolved, or removed while this socket was
      // disconnected. A snapshot is silent, but it must still clear stale UI.
      const previousEntities = new Map(notifEntities);
      notifEntities.clear();
      for (const entity of msg.notifications || []) notifEntities.set(entity.id, entity);
      for (const previous of previousEntities.values()) {
        const current = notifEntities.get(previous.id);
        if (!current || current.state !== "unread") {
          dismissEntityToasts(current || previous);
        }
      }
      for (const entity of notifEntities.values()) {
        refreshEntityToastContent(entity);
        dispatchToSubscribers(entity);
        pluginHost.notifications.emit(entity, { snapshot: true });
      }
      renderWatchdog();
      break;
    }
    case "delta":
      if (typeof msg.seq === "number") notifCursor = Math.max(notifCursor || 0, msg.seq);
      if (msg.removed) {
        notifEntities.delete(msg.notification.id);
      } else {
        notifEntities.set(msg.notification.id, msg.notification);
      }
      // Sticky FYI toasts must not outlive the server entity when Slack is read
      // elsewhere (or a local command acknowledges it). The exact Slack
      // activity timestamp keeps a delayed older lifecycle delta from removing
      // a genuinely newer popup.
      if (msg.removed || msg.notification.state !== "unread") {
        dismissEntityToasts(msg.notification);
      }
      applyAlert(msg.notification, msg.alert, msg.removed);
      if (!msg.removed && !msg.alert?.toast) refreshEntityToastContent(msg.notification);
      dispatchToSubscribers(msg.notification);
      pluginHost.notifications.emit(msg.notification, { removed: Boolean(msg.removed) });
      // A review turn just ended/started (or its card was read): the Reviews
      // client refetches its snapshot now instead of on its next poll.
      if (msg.notification?.source === "reviews") {
        window.dispatchEvent(new CustomEvent("reviews:notification-delta", {
          detail: { notification: msg.notification, removed: Boolean(msg.removed) },
        }));
      }
      renderWatchdog();
      break;
    case "heartbeat":
    case "pong":
      break;
    case "stale-close":
      // The server dropped us as stale (it can't close our socket, only forget
      // us), so close locally to drive the reconnect path and re-register.
      try {
        notifChannel.socket?.close();
      } catch {
        /* ignore */
      }
      break;
    case "shutdown":
      // server is going away — its socket close will drive our reconnect,
      // through the restart detector's server-back queue.
      noteServerRestart(msg.bootId);
      break;
    default:
      break;
  }
}

// Toast on a fresh/advanced alert, suppressed for the context the user is
// actively looking at (generalizes today's active-workspace suppression).
function agentTerminalContext(entity) {
  if (entity?.source !== "agent") return null;
  const terminalId = entity.raw?.terminalId || entity.id?.slice("agent:".length);
  const terminal = terminalsSlice.get().allTerminals.find((candidate) => candidate?.id === terminalId) || null;
  const inCurrentWorkspace = terminalsSlice.get().terminals.some((candidate) => candidate?.id === terminalId);
  return {
    terminalId,
    terminal,
    inCurrentWorkspace,
    visible: inCurrentWorkspace && isWorkspaceWindowPoolVisible(),
    localCompletionCanToast:
      entity.type === "work-complete" &&
      Boolean(terminal && workspaceKeyForTerminal(terminal)) &&
      !inCurrentWorkspace,
  };
}

// Product surfaces that can show an entity's target in place register a probe
// here: an alert whose target is already on screen is acknowledged instead of
// toasted (the Reviews page answers for the session it is showing).
const visibilityProbes = new Map();

export function registerNotificationVisibilityProbe(source, probe) {
  if (!source || typeof probe !== "function") return () => {};
  visibilityProbes.set(source, probe);
  return () => {
    if (visibilityProbes.get(source) === probe) visibilityProbes.delete(source);
  };
}

function targetVisible(entity) {
  const probe = visibilityProbes.get(entity?.source);
  if (!probe) return false;
  try {
    return probe(entity) === true;
  } catch {
    return false;
  }
}

function dismissEntityToasts(entity) {
  return dismissNotificationsForId(entity?.id, {
    throughTs: entity?.source === "slack" ? entity.raw?.latestTs || null : null,
  });
}

function applyAlert(entity, alert, removed) {
  if (removed || !alert || !alert.toast) return;
  // system entities are handled by the watchdog's sticky toasts; skip here.
  if (entity.source === "system") return;
  // The server is authoritative, but a delta can already be in flight when a
  // source is muted. The widget publishes only server-confirmed DND here, so a
  // failed optimistic toggle cannot swallow the alert.
  if (
    shouldSuppressNotificationAlert(
      entity.source,
      alert.policyEpoch,
      alert.policyRevision,
    )
  ) return;
  const sub = notifSubscriptions.find(
    (s) => s.toast && matchesFeCriteria(entity, s.criteria),
  );
  if (!sub) return;
  if (targetVisible(entity)) {
    // Already looking at it: the delta is the acknowledgement edge, as for a
    // visible agent terminal below.
    void notifCommand(entity.id, "read", sub.widgetId);
    return;
  }
  const agentContext = agentTerminalContext(entity);
  if (agentContext?.visible) {
    // The alert arrived while its terminal was already visible, so the delta is
    // itself the missing acknowledgement edge (there is no focus change to
    // emit). Keep the server/native lifecycle consistent without painting a
    // redundant toast over work the user is watching.
    void notifCommand(entity.id, "read", sub.widgetId);
    return;
  }
  if (agentContext?.localCompletionCanToast) {
    // Keep the existing terminal-inventory completion toast as the focused-app
    // and REPORT_VIEWER_NOTIF=0 fallback. The unified path fills only the gaps
    // that surface cannot cover: waiting alerts, covered current terminals, and
    // unattached terminals.
    return;
  }
  if (entity.source === "agent" && entity.type === "agent-stopped") {
    // A turn an API error ended: the stopped-sessions chip (widgets/
    // agent-stops.js) raises ONE coalesced toast for every new stop, so a
    // sleep that stops eight sessions is one alert, not eight. The card keeps
    // its OS push and #open=agent: deep link.
    return;
  }
  const sticky = entity.priority === "fyi" && !isPageActive();
  // Replace prior activity for this canonical id whether the page stayed away
  // or returned between updates. Exact Slack timestamps preserve a genuinely
  // newer popup if an older lifecycle message is ever delayed.
  dismissEntityToasts(entity);
  const review = entity.source === "reviews";
  showNotification({
    title: entity.title || entity.source,
    body: entity.body || "",
    kind: review ? "review" : entity.source === "wake" ? "wake" : "work",
    // A review toast names its PR and offers [Open] (the session on the
    // Reviews page) and [Later] (just closes the toast; the card stays unread).
    actions: review
      ? [
        { label: "Open", primary: true, onClick: () => resolveDeepLink(entity) },
        { label: "Later", onClick: () => {} },
      ]
      : [],
    // FYI cards deliberately have no native-OS delivery. A transient DOM toast
    // raised in a background tab expires unseen, turning a successfully
    // delivered Slack channel alert into an apparent miss. Keep that toast
    // until the user returns/clicks/views its target; action cards already have
    // the native fallback and remain transient to avoid duplicate sticky UI.
    sticky,
    // Retain a background FYI, but keep a burst across many conversations
    // inside the shared stack limit. Fail-loud system stickies are deliberately
    // non-evictable and use showNotification's default.
    stackEvictable: sticky,
    onActivate: entity.deepLink || entity.source === "agent" || review || entity.source === "wake"
      ? () => resolveDeepLink(entity)
      : null,
    notificationId: entity.id,
    notificationTs: entity.source === "slack" ? entity.raw?.latestTs || "" : "",
    notificationPolicyEpoch: alert.policyEpoch,
    notificationPolicyRevision: alert.policyRevision,
  });
}

function refreshEntityToastContent(entity) {
  if (entity?.source !== "slack" || entity.state !== "unread") return;
  updateNotificationContentForId(entity.id, {
    title: entity.title || entity.source,
    body: entity.body || "",
    activityTs: entity.raw?.latestTs,
  });
}

// An agent alert names one terminal: a click (unified toast, OS push, or the
// terminal inventory's own "Work completed" toast) visits THAT terminal, the
// same targeting a WAKE hot row uses, never just its workspace, which reopens
// on whichever window was last focused there.
export function visitAgentTerminal(terminalId) {
  // workspace.js opens it (core/bus.js: this module sits below the window manager).
  const [opened] = emit("workspace:open-at-terminal", { terminalId });
  Promise.resolve(opened)
    .then((outcome) => {
      if (outcome === "closed") setStatus("that terminal is no longer open");
      else if (outcome === "no-workspace") setStatus("that terminal isn't in a workspace anymore");
    })
    .catch((error) => setStatus(error?.message || "open failed"));
}

function resolveDeepLink(entity) {
  if (entity?.source === "agent") {
    // Land on the agent's own terminal, not just its workspace.
    visitAgentTerminal(entity.raw?.terminalId || entity.id?.slice("agent:".length));
    void notifCommand(entity.id, "read", "global-center");
    return;
  }
  if (entity?.source === "wake") {
    // WAKE (wake.js) opens the woken task's source and marks the card read. Until
    // its task snapshot lands it declines; keep the target pending like an
    // OS-click hash so its snapshot handler routes it then.
    const taskId = wakeTaskIdFromEntity(entity);
    if (taskId && !dispatchWakeNotificationOpen(taskId, entity)) {
      pendingOpenTarget = `wake:${taskId}`;
    }
    return;
  }
  // Every other source goes to its opener (core/plugin-host.js; each its
  // plugin's client: reviews, linear, slack):
  // openEntity handles the click, and one that does not (none, or it answers
  // false) is marked read here. Reviews always answers false (its page marks the session read
  // when it shows it; reading it here too keeps the server state right if the
  // page declined). Linear has no openEntity: it has no toast:true subscriber
  // in the global center, and its OS-click path is tryResolveOpenTarget's.
  const opener = pluginHost.openers.get(entity?.source);
  if (opener?.openEntity && opener.openEntity(entity)) return;
  notifCommand(entity.id, "read", "global-center");
}

function dispatchToSubscribers(entity) {
  for (const sub of notifSubscriptions) {
    if (!matchesFeCriteria(entity, sub.criteria) || !sub.render) continue;
    guard(sub.widgetId, () => sub.render(entity, notifEntities));
  }
}

function redispatch(entity) {
  dispatchToSubscribers(entity);
}

function matchesFeCriteria(entity, criteria) {
  if (!criteria) return true;
  const f = (c, v) => c == null || (Array.isArray(c) ? c.includes(v) : c === v);
  return (
    f(criteria.source, entity.source) &&
    f(criteria.type, entity.type) &&
    f(criteria.priority, entity.priority) &&
    f(criteria.groupKey, entity.groupKey)
  );
}

// --- transport health (observed LOCALLY — doesn't wait for the server) -------
function setNotifChannel(up, { announced = false } = {}) {
  const changed = notifChannelUp !== up;
  notifChannelUp = up;
  // Display only: the pill's offline cue waits out an announced restart (the
  // close handler says so; every other drop shows at once, and also ends a
  // grace still running, e.g. the server-back connect refused while the
  // channel is already down). Everything else (the event below, the toast
  // timer) sees the real state.
  window.clearTimeout(notifOfflineCueTimer);
  notifOfflineCueTimer = null;
  if (up || !announced) notifOfflineCueAt = 0;
  else if (changed) notifOfflineCueAt = restartQuietDeadline();
  if (!up && notifOfflineCueAt > Date.now()) {
    notifOfflineCueTimer = window.setTimeout(() => {
      notifOfflineCueTimer = null;
      renderWatchdog();
    }, notifOfflineCueAt - Date.now());
  }
  // Immediate, never graced: Calendar's DND safety (gcal.js, dnd.js) keys off it.
  if (changed) {
    window.dispatchEvent(new CustomEvent(NOTIFICATION_CHANNEL_CHANGED_EVENT, {
      detail: { connected: up },
    }));
  }
  if (up) {
    if (notifChannelDownTimer) {
      window.clearTimeout(notifChannelDownTimer);
      notifChannelDownTimer = null;
    }
    if (notifChannelDownToast) {
      dismissToast(notifChannelDownToast);
      notifChannelDownToast = null;
    }
  } else if (!notifChannelDownTimer && !notifChannelDownToast) {
    // delay the loud toast past a quick blip; the pill flips immediately.
    notifChannelDownTimer = window.setTimeout(() => {
      notifChannelDownTimer = null;
      if (notifChannelUp) return;
      notifChannelDownToast = showNotification({
        title: "Notifications offline",
        body: "Reconnecting to the notification channel…",
        kind: "work",
        sticky: true,
      });
    }, NOTIF_CHANNEL_DOWN_GRACE_MS);
  }
  renderWatchdog();
}

// The ONE display flag for the pill's offline state (visibility, is-offline,
// title, dropdown row): down, and past any announced-restart grace.
function notifOfflineShown() {
  return notifChannelUp !== true && Date.now() >= notifOfflineCueAt;
}

// --- the central notifier UI (fail-loud) ------------------------------------
function activeSystemNotifications() {
  return [...notifEntities.values()].filter(
    (e) => e.source === "system" && (e.state === "unread" || e.state === "read"),
  );
}

// Auto-resolving conditions (the server clears them when the problem is fixed)
// must NOT be user-dismissible into oblivion: the warning has to outlive a toast
// dismiss while the condition is live. Discrete conditions (a frontend error, an
// OS-fire failure) have no recovery signal — a real dismiss is the only way to
// clear them, so those keep the server-dismiss affordance.
function systemCardAutoResolving(type) {
  // leak-monitor cards clear themselves when the process dies or is killed —
  // clicking their toast must NOT destructively dismiss the entity while the condition is live
  // (2026-07-06: clicking the runaway toast vanished the card while the
  // process kept burning). Local-suppress hides the toast, keeps the pill lit.
  return (
    type === "source-degraded" ||
    type === "widget-stalled" ||
    type === "runaway-process" ||
    type === "leaked-daemons" ||
    // Cleared by the server on the first Slack event after it (the fix is
    // in Slack's app settings, behind the card's link).
    type === "slack-events-silent"
  );
}

// A system card's fix-it link (e.g. the Slack app's Event Subscriptions page):
// https only, labelled by the server (raw.linkLabel) or "Open".
function systemCardLink(entity) {
  let href;
  try {
    const parsed = new URL(String(entity?.deepLink || ""));
    if (parsed.protocol !== "https:") return null;
    href = parsed.href;
  } catch {
    return null;
  }
  const label = typeof entity.raw?.linkLabel === "string" && entity.raw.linkLabel.trim()
    ? entity.raw.linkLabel.trim().slice(0, 40)
    : "Open";
  return { href, label };
}

function degradedSourceName(entity) {
  const m = /^system:(?:degraded|health):(.+)$/.exec(entity.id || "");
  const raw = m ? m[1] : entity.title || "source";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function degradedSummary(cards) {
  return [...new Set(cards.map(degradedSourceName))].sort().join(", ");
}

function setToastBody(el, body) {
  const b = el.querySelector(".toast-body");
  if (b) b.textContent = body;
}

function renderWatchdog() {
  if (!notifWatchdogEl) return;
  const sys = activeSystemNotifications();
  const degraded = sys.filter((e) => e.type === "source-degraded");
  const others = sys.filter((e) => e.type !== "source-degraded");

  // (1) ONE coalesced toast for the whole source-degraded family. Clicking it is
  // a LOCAL ack: hide the toast, keep the entities active (pill stays lit). The
  // suppression re-arms once every source recovers (the family empties).
  if (!degraded.length) notifSuppressedToastIds.delete(COALESCED_DEGRADED_ID);
  const coalescedEl = notifSystemToasts.get(COALESCED_DEGRADED_ID);
  if (degraded.length && !notifSuppressedToastIds.has(COALESCED_DEGRADED_ID)) {
    const body = degradedSummary(degraded);
    if (coalescedEl) {
      setToastBody(coalescedEl, body);
    } else {
      const el = showNotification({
        title: "Notifications degraded",
        body,
        kind: "work",
        sticky: true,
        onActivate: () => {
          notifSuppressedToastIds.add(COALESCED_DEGRADED_ID);
          notifSystemToasts.delete(COALESCED_DEGRADED_ID);
        },
      });
      if (el) notifSystemToasts.set(COALESCED_DEGRADED_ID, el);
    }
  } else if (coalescedEl) {
    dismissToast(coalescedEl);
    notifSystemToasts.delete(COALESCED_DEGRADED_ID);
  }

  // (2) Individual sticky toasts for the non-degraded system cards; cleared when
  // the entity resolves. Auto-resolving cards (e.g. widget-stalled) get the same
  // local-ack-keeps-the-pill treatment; discrete cards keep the real dismiss.
  const otherIds = new Set(others.map((e) => e.id));
  for (const [id, el] of notifSystemToasts) {
    if (id === COALESCED_DEGRADED_ID) continue;
    if (!otherIds.has(id)) {
      dismissToast(el);
      notifSystemToasts.delete(id);
    }
  }
  for (const id of [...notifSuppressedToastIds]) {
    if (id !== COALESCED_DEGRADED_ID && !otherIds.has(id)) notifSuppressedToastIds.delete(id);
  }
  for (const entity of others) {
    // A re-reported leaked-daemons card (new count, dirs or cleanable residue)
    // replaces its toast, so the text and the Clean up button match it.
    const shownEl = notifSystemToasts.get(entity.id);
    if (shownEl && entity.type === "leaked-daemons" && shownEl.dataset.notifTs !== String(entity.ts)) {
      dismissToast(shownEl);
      notifSystemToasts.delete(entity.id);
    }
    if (notifSystemToasts.has(entity.id) || notifSuppressedToastIds.has(entity.id)) continue;
    const autoResolving = systemCardAutoResolving(entity.type);
    const el = showNotification({
      title: entity.title || "System notification",
      body: entity.body || "",
      kind: "work",
      sticky: true,
      onActivate: autoResolving
        ? () => {
            notifSuppressedToastIds.add(entity.id);
            notifSystemToasts.delete(entity.id);
          }
        : () => notifCommand(entity.id, "dismiss", "global-center"),
    });
    if (el) {
      el.dataset.notifTs = String(entity.ts);
      notifSystemToasts.set(entity.id, el);
    }
    if (el && entity.type === "runaway-process") {
      const pid = pidFromRunawayId(entity.id);
      if (pid) attachToastAction(el, `Kill process ${pid}`, () => killRunawayProcess(entity.id, pid));
    }
    // Only when some of them are probe residue (older cards carry no count).
    if (el && entity.type === "leaked-daemons" && entity.raw?.cleanable !== 0) {
      attachToastAction(el, "Clean up leaked daemons", () => cleanLeakedDaemons(entity.id));
    }
    const link = el ? systemCardLink(entity) : null;
    if (link) {
      attachToastAction(el, link.label, () => window.open(link.href, "_blank", "noopener,noreferrer"));
    }
  }

  // top-bar pill: visible only when something is wrong. Its count reflects the
  // LIVE conditions (NOT the toasts) — a dismissed toast leaves the pill lit.
  const offline = notifOfflineShown();
  const show = offline || sys.length > 0;
  notifWatchdogEl.hidden = !show;
  notifWatchdogEl.classList.toggle("is-offline", offline);
  if (notifWatchdogCountEl) {
    notifWatchdogCountEl.textContent = sys.length ? String(sys.length) : "";
  }
  if (notifWatchdogToggleEl) {
    notifWatchdogToggleEl.title = offline
      ? "Notification channel offline"
      : `${sys.length} system notification${sys.length === 1 ? "" : "s"}`;
  }
  if (notifWatchdogOpen) renderWatchdogDropdown();
}

// One system card's row content: its title and body, then Kill for a runaway
// process, Clean up for leaked daemons that include probe residue (older
// cards carry no count), its https fix-it link and a ×.
function watchdogRowContent(e) {
  const killPid = e.type === "runaway-process" ? pidFromRunawayId(e.id) : 0;
  let kill = nothing;
  if (killPid) {
    kill = html`<button class="notif-watchdog-kill" data-kill-id=${e.id} data-kill-pid=${killPid}>Kill process ${killPid}</button>`;
  } else if (e.type === "leaked-daemons" && e.raw?.cleanable !== 0) {
    kill = html`<button class="notif-watchdog-kill" data-clean-leaked=${e.id}>Clean up leaked daemons</button>`;
  }
  const link = systemCardLink(e);
  // Auto-resolving conditions clear themselves on recovery — no destructive ×
  // (it would mark the entity dismissed and drop the warning while the problem
  // is still live). Only discrete cards (fe-error / os-*) offer a real dismiss.
  const dismiss = systemCardAutoResolving(e.type)
    ? nothing
    : html`<button class="notif-watchdog-dismiss" data-dismiss=${e.id} aria-label="Dismiss">×</button>`;
  return html`<div class="notif-watchdog-row-title">${e.title || "System"}</div><div class="notif-watchdog-row-body">${e.body || ""}</div>${kill}${
    link
      ? html`<a class="notif-watchdog-kill notif-watchdog-link" href=${link.href} target="_blank" rel="noopener noreferrer">${link.label}</a>`
      : nothing}${dismiss}`;
}

function watchdogEntries() {
  const entries = [];
  if (notifOfflineShown()) {
    entries.push({ key: "transport", className: "notif-watchdog-row is-transport", text: "Notification channel offline — reconnecting…" });
  }
  for (const e of activeSystemNotifications()) entries.push({ key: `id:${e.id}`, className: "notif-watchdog-row", entity: e });
  if (!entries.length) entries.push({ key: "empty", className: "notif-watchdog-row is-empty", text: "All clear." });
  return entries;
}

function paintWatchdogRow(element, entry) {
  element.className = entry.className;
  if (entry.entity) {
    element.dataset.id = entry.entity.id;
    render(watchdogRowContent(entry.entity), element);
  } else {
    render(html`${entry.text}`, element);
  }
}

// The open dropdown repaints on every renderWatchdog; each row keeps its node
// by entity id (renderKeyed), so a focused × or Kill stays put while another
// card comes or goes.
function renderWatchdogDropdown() {
  if (!notifWatchdogDropdownEl) return;
  renderKeyed(notifWatchdogDropdownEl, watchdogEntries(), { key: (entry) => entry.key, update: paintWatchdogRow });
}

function openWatchdogDropdown() {
  if (!notifWatchdogEl) return;
  notifWatchdogOpen = true;
  notifWatchdogEl.classList.add("open");
  notifWatchdogToggleEl?.setAttribute("aria-expanded", "true");
  if (notifWatchdogDropdownEl) notifWatchdogDropdownEl.hidden = false;
  renderWatchdogDropdown();
}

function closeWatchdogDropdown() {
  notifWatchdogOpen = false;
  notifWatchdogEl?.classList.remove("open");
  notifWatchdogToggleEl?.setAttribute("aria-expanded", "false");
  if (notifWatchdogDropdownEl) notifWatchdogDropdownEl.hidden = true;
}

// --- fail-loud error capture (design §9, all three modes) -------------------
// core/errors.js reportFeErrorOnce dedupes and posts to the store; the local
// sticky toast is raised here, so even a dead channel can't silence it.
on("fe-error:reported", ({ message }) => {
  showNotification({ title: "Frontend error", body: message, kind: "work", sticky: true });
});

// Wrap a widget's render/update so a throw becomes a loud card + last-good
// render is kept, instead of a frozen rectangle (design §9).
function guard(widgetId, fn) {
  const sub = notifSubscriptions.find((s) => s.widgetId === widgetId);
  try {
    const result = fn();
    if (sub) {
      sub.lastUpdateTs = Date.now();
      sub.failed = false;
    }
    return result;
  } catch (error) {
    if (sub) sub.failed = true; // stops the heartbeat proof-of-life => server flags it
    reportFeErrorOnce(`${widgetId}: ${error?.message || error}`);
    return undefined;
  }
}

function noteWidgetActivity(widgetId) {
  const sub = notifSubscriptions.find((s) => s.widgetId === widgetId);
  if (sub) sub.lastUpdateTs = Date.now();
}

function startNotifHeartbeats() {
  // per-widget liveness (catches a silent stall the channel can't see). The
  // heartbeat loop running is itself proof of life for an idle-but-alive widget,
  // so refresh lastUpdateTs for any widget NOT in a failed state — otherwise an
  // idle widget (no matching notifications to render) would look "stalled" and
  // false-alarm. A widget whose render threw stays failed => goes stale => the
  // server's silent-stall detector flags genuine breakage; total page death
  // stops this loop entirely (pings cease, server sees it stale).
  window.setInterval(() => {
    for (const sub of notifSubscriptions) {
      if (!sub.failed) sub.lastUpdateTs = Date.now();
      sendNotif({ type: "widget-ping", widgetId: sub.widgetId, lastUpdateTs: sub.lastUpdateTs });
    }
  }, NOTIF_WIDGET_HEARTBEAT_MS);
  // channel keepalive + local half-open detection
  window.setInterval(() => {
    sendNotif({ type: "ping" });
    if (
      notifChannelUp &&
      notifLastServerMsgAt &&
      Date.now() - notifLastServerMsgAt > NOTIF_SERVER_SILENCE_MS
    ) {
      // socket says open but the server's gone quiet — treat as half-open.
      try {
        notifChannel.socket?.close();
      } catch {
        /* the close handler reconnects */
      }
    }
  }, NOTIF_PING_MS);
}

// OS-notification deep links: a terminal-notifier click POSTs to
// /api/notifications/open, which steers the existing tab to
// "#open=<source>:<localId>" (agent:<terminalId> for agent cards). Visit the
// agent's terminal once terminals are known — the click may land on a fresh
// page load, so retry as the inventory fills in.
function parseOpenHash() {
  const m = (location.hash || "").match(/^#open=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

let pendingOpenTarget = parseOpenHash();

function clearOpenHash() {
  if ((location.hash || "").startsWith("#open=")) {
    history.replaceState(null, "", location.pathname + location.search);
  }
}

function wakeTaskIdFromEntity(entity) {
  const raw = typeof entity?.raw?.taskId === "string" ? entity.raw.taskId : "";
  return raw || String(entity?.id || "").slice("wake:".length);
}

// WAKE accepts by preventDefault once its task snapshot is ready (cancelable,
// like Slack/Reviews). `raw` lets it route a task finished since the alert.
function dispatchWakeNotificationOpen(taskId, entity = null) {
  if (!taskId) return false;
  const entityId = `wake:${taskId}`;
  const routeEvent = new CustomEvent("wake:notification-open", {
    cancelable: true,
    detail: { taskId, entityId, raw: (entity || notifEntities.get(entityId))?.raw || null },
  });
  return !window.dispatchEvent(routeEvent);
}

export function tryResolveOpenTarget() {
  if (!pendingOpenTarget) return;
  const target = pendingOpenTarget;
  if (target.startsWith("agent:")) {
    const terminal = terminalsSlice.get().allTerminals.find((t) => t.id === target.slice("agent:".length));
    if (!terminal) return; // terminals not loaded yet — retry on the next inventory update
    const groupKey = workspaceKeyForTerminal(terminal);
    // On a cold load the terminals fetch can win the race against the
    // workspaces snapshot — groupKey is then null only because the projection
    // is empty. Keep the target pending and retry; consuming it here made an
    // OS-notification click into a fresh tab navigate nowhere. A terminal
    // genuinely in no workspace (projection loaded) is consumed unrouted.
    if (!groupKey && !workspaceSlice.get().workspaces.length) return;
    pendingOpenTarget = null;
    clearOpenHash();
    // Focus the agent's workspace AND its terminal.
    if (groupKey) visitAgentTerminal(terminal.id);
    try {
      window.focus();
    } catch {
      /* ignore */
    }
  } else if (target.startsWith("wake:")) {
    // parseOpenHash already decoded the one encodeURIComponent layer; the task
    // id itself may contain ':' (hot:<terminalId>, linear:<ID>).
    const taskId = target.slice("wake:".length).trim();
    // Keep the hash pending until WAKE has its task snapshot and accepts it.
    if (taskId && !dispatchWakeNotificationOpen(taskId)) return;
    pendingOpenTarget = null;
    clearOpenHash();
    try {
      window.focus();
    } catch {
      /* ignore */
    }
  } else {
    const route = pluginHost.openers.forTarget(target);
    if (route?.opener) {
      // An integration's opener (its plugin's client: Reviews, Linear, Slack):
      // a target it cannot parse is consumed; one it declines stays pending
      // (its page has not loaded what it names yet) and is retried as before.
      const ref = route.opener.parse(target);
      if (ref && !route.opener.open(ref)) return;
      pendingOpenTarget = null;
      clearOpenHash();
      try {
        window.focus();
      } catch {
        /* ignore */
      }
      return;
    }
    // No opener for its source yet: a plugin's client may still be loading.
    // Wait for plugins:ready, at most PENDING_OPEN_BOUND_MS (10s), then fall
    // through: consume it and mark that notification read (the OS default
    // fragment is #open=<notification id>). Sources with external links are
    // opened directly by terminal-notifier and never steer here.
    if (route && pluginHost.pendingOpen.shouldWait(target)) return;
    pendingOpenTarget = null;
    clearOpenHash();
    if (route) void notifCommand(target, "read", "global-center");
  }
}

export function initNotificationCenter() {
  if (!notifWatchdogEl) return;
  // One liveness identity owns the watchdog plus product-alert toasts. Slack
  // keeps rendering its legacy badge/cards elsewhere; matching it here only
  // gives fresh deltas the transient toast promised by the unified alert policy.
  // Agent alerts render through terminal/tab attention plus a unified toast for
  // waiting and coverage gaps (the legacy completion toast remains the kill-
  // switch fallback). They MUST be advertised as toast-capable: otherwise
  // focused terminal work also fires a redundant native macOS notification
  // (the 2026-07-30 regression). Reviews alerts ("Review ready · #12794") toast
  // here with [Open]/[Later] for the same reason, and so do WAKE returns (a
  // slept task coming due): no visibility probe ever swallows those, since a
  // reminder for the terminal on screen must still be seen.
  // Reusing this subscriber avoids a second synthetic widget heartbeat/stall
  // card. applyAlert handles system cards separately, so `toast:true` does not
  // duplicate their sticky watchdog toasts.
  subscribeNotifications({
    widgetId: "global-center",
    criteria: { source: ["system", "slack", "agent", "reviews", "wake"] },
    toast: true,
    render: () => noteWidgetActivity("global-center"),
  });

  notifWatchdogToggleEl?.addEventListener("click", () => {
    if (notifWatchdogOpen) closeWatchdogDropdown();
    else openWatchdogDropdown();
  });
  notifWatchdogDropdownEl?.addEventListener("click", (event) => {
    const killEl = event.target.closest("[data-kill-pid]");
    if (killEl) {
      killRunawayProcess(
        killEl.getAttribute("data-kill-id"),
        Number(killEl.getAttribute("data-kill-pid")),
      );
      return;
    }
    const cleanEl = event.target.closest("[data-clean-leaked]");
    if (cleanEl) {
      cleanLeakedDaemons(cleanEl.getAttribute("data-clean-leaked"));
      return;
    }
    const id = event.target.closest("[data-dismiss]")?.getAttribute("data-dismiss");
    if (id) notifCommand(id, "dismiss", "global-center");
  });
  document.addEventListener("click", (event) => {
    if (notifWatchdogOpen && notifWatchdogEl && !notifWatchdogEl.contains(event.target)) {
      closeWatchdogDropdown();
    }
  });

  // FE failure mode: uncaught errors / rejections become deduped system cards.
  window.addEventListener("error", (event) => {
    reportFeErrorOnce(`${event.message || "error"} @ ${event.filename || ""}:${event.lineno || 0}`);
  });
  window.addEventListener("unhandledrejection", (event) => {
    reportFeErrorOnce(`unhandledrejection: ${event.reason?.message || event.reason || "unknown"}`);
  });

  // keep the server's focus state current (drives server-native OS suppression)
  const pushFocus = () => {
    const focused = isPageActive();
    sendNotif({ type: "focus", focused });
    if (focused) startRetainedNotificationCountdowns();
  };
  document.addEventListener("visibilitychange", pushFocus);
  window.addEventListener("focus", pushFocus);
  window.addEventListener("blur", pushFocus);

  // OS-click deep links (#open=...) — route to the target when it lands.
  window.addEventListener("hashchange", () => {
    pendingOpenTarget = parseOpenHash();
    tryResolveOpenTarget();
  });
  // A target whose source had no opener yet retries once the plugins loaded
  // (markReady, the plugins:ready moment) or at its 10s bound, whichever comes
  // first: both are the host's onRetry (core/plugin-host.js pendingOpen).
  pluginHost.pendingOpen.onRetry(() => tryResolveOpenTarget());
  // A cold-load agent or hot WAKE target that waits for the workspaces
  // projection retries when it lands (after app.js's syncServerWorkspaces):
  // the terminal inventory, its other retry, is pushed only on change (5.18).
  window.addEventListener("workspaces:changed", () => tryResolveOpenTarget());
  tryResolveOpenTarget();

  connectNotificationSocket();
  startNotifHeartbeats();
}

// Product surfaces map their own "viewed" gesture to this shared read command.
// It intentionally works even when this tab is not subscribed to the entity:
// the server command is idempotent and the target may have been delivered while
// the page was away (before the focused subscription snapshot was established).
export function markNotificationRead(notificationId, widgetId = "global-center") {
  if (!notificationId) return Promise.resolve();
  return notifCommand(notificationId, "read", widgetId);
}
