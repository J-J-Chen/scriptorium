// notifications/toasts.js — on-page toast stack + browser system
// notifications (the legacy per-source surface; the unified watchdog handles
// system-condition toasts separately).

import { TOAST_MS, NOTIFICATION_STACK_MAX } from "../core/constants.js";
import { toastStackEl } from "../core/dom.js";

export function dismissToast(notification) {
  if (!notification || notification.classList.contains("dismissing")) return;
  notification.classList.add("dismissing");
  window.setTimeout(() => notification.remove(), 180);
}

function armToastDismissal(notification) {
  window.setTimeout(() => dismissToast(notification), TOAST_MS);
}

// A product notification can outlive the navigation gesture that makes its
// destination visible. Keep the canonical server id on the toast so the
// composition root can retire exactly that popup when a message/terminal is
// actually viewed — manual navigation must behave like clicking the toast.
function compareDecimalTimestamps(left, right) {
  const parse = (value) => {
    const match = String(value || "").match(/^(\d+)(?:\.(\d+))?$/);
    if (!match) return null;
    const whole = match[1].replace(/^0+(?=\d)/, "");
    const fraction = (match[2] || "").replace(/0+$/, "");
    return { whole, fraction };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  if (a.whole.length !== b.whole.length) return a.whole.length < b.whole.length ? -1 : 1;
  if (a.whole !== b.whole) return a.whole < b.whole ? -1 : 1;
  const width = Math.max(a.fraction.length, b.fraction.length);
  const aFraction = a.fraction.padEnd(width, "0");
  const bFraction = b.fraction.padEnd(width, "0");
  return aFraction === bFraction ? 0 : aFraction < bFraction ? -1 : 1;
}

export function dismissNotificationsForId(notificationId, { throughTs = null } = {}) {
  if (!notificationId) return 0;
  let dismissed = 0;
  for (const notification of toastStackEl.children) {
    if (notification.dataset.notificationId !== notificationId) continue;
    const activityTs = notification.dataset.notificationTs;
    if (activityTs) {
      const comparison = compareDecimalTimestamps(activityTs, throughTs);
      // A message toast is read only when the authoritative visible watermark
      // reaches its exact activity. Missing/invalid evidence fails closed.
      if (comparison == null || comparison > 0) continue;
    }
    dismissToast(notification);
    dismissed += 1;
  }
  return dismissed;
}

// Late Slack name/profile metadata belongs to the same alert. Update its text
// in place without resetting the countdown or creating another toast. An older
// enrichment must never replace the preview of newer activity for this id.
export function updateNotificationContentForId(notificationId, { title, body, activityTs }) {
  if (!notificationId || !activityTs) return;
  for (const notification of toastStackEl.children) {
    if (
      notification.dataset.notificationId !== notificationId ||
      notification.classList.contains("dismissing") ||
      compareDecimalTimestamps(notification.dataset.notificationTs, activityTs) !== 0
    ) continue;
    const titleEl = notification.querySelector(".toast-title");
    const bodyEl = notification.querySelector(".toast-body");
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.textContent = body;
  }
}

// DND is alert suppression, not acknowledgement: retire already-painted DOM
// toasts for the source without mutating any notification entity or unread
// count. Native delivery is gated independently by the server policy.
export function dismissNotificationsForSource(source, { throughPolicy = null } = {}) {
  if (typeof source !== "string" || !source) return 0;
  const selective = throughPolicy != null;
  const policyEpoch = typeof throughPolicy?.epoch === "string" && throughPolicy.epoch
    ? throughPolicy.epoch
    : null;
  const policyRevision = Number.isSafeInteger(throughPolicy?.revision) &&
    throughPolicy.revision >= 0
    ? throughPolicy.revision
    : null;
  if (selective && (!policyEpoch || policyRevision == null)) return 0;
  const prefix = `${source}:`;
  let dismissed = 0;
  for (const notification of toastStackEl.children) {
    if (!notification.dataset.notificationId?.startsWith(prefix)) continue;
    if (selective) {
      const notificationRevision = Number(notification.dataset.notificationPolicyRevision);
      if (
        notification.dataset.notificationPolicyEpoch !== policyEpoch ||
        !Number.isSafeInteger(notificationRevision) ||
        notificationRevision > policyRevision
      ) {
        continue;
      }
    }
    dismissToast(notification);
    dismissed += 1;
  }
  return dismissed;
}

function oldestStackVictim() {
  const active = [...toastStackEl.children]
    .filter((el) => !el.classList.contains("dismissing"));
  if (active.length <= NOTIFICATION_STACK_MAX) return null;
  // A WAKE alarm toast is never a burst victim either: when the page is focused
  // the server skips its OS push, so a sweep that wakes more sleepers than the
  // stack holds would otherwise leave an evicted alarm with no surface at all.
  const eligible = active.filter(
    (el) =>
      el.dataset.stackKeep !== "1" &&
      (el.dataset.sticky !== "1" || el.dataset.stackEvictable === "1"),
  );
  if (!eligible.length) return null;

  // DOM order reflects delivery order, but Slack catch-up deliberately emits
  // newest-first. Choose by the source activity time so a batch retains its
  // genuinely newest previews. Start with the oldest DOM node as the stable
  // tie/fallback for ordinary toasts created in the same millisecond.
  let oldest = eligible.at(-1);
  for (const candidate of eligible) {
    const comparison = compareDecimalTimestamps(
      candidate.dataset.stackSortTs,
      oldest.dataset.stackSortTs,
    );
    if (comparison != null && comparison < 0) oldest = candidate;
  }
  return oldest;
}

// One toast in the top-right stack. `kind` (report | work | ship) tints the
// accent so the three event sources read apart at a glance. When `onActivate`
// is given, the toast becomes clickable and runs it (then dismisses itself) —
// used to jump straight to the report / workspace / request that fired it.
// `sticky` skips the auto-dismiss so a toast raised while the user is away is
// still there when they come back. `stackEvictable` keeps that retention while
// still allowing the global cap to discard the oldest product alert; fail-loud
// system toasts leave it false and remain unbounded by design. `actions`
// ([{label, primary?, onClick}]) adds a row of buttons; each runs its onClick
// and then dismisses the toast (Reviews' [Open] / [Later]).
export function showNotification({
  title,
  body = "",
  kind = "report",
  onActivate = null,
  sticky = false,
  stackEvictable = false,
  notificationId = "",
  notificationTs = "",
  notificationPolicyEpoch = "",
  notificationPolicyRevision = null,
  actions = [],
}) {
  if (!title) return;

  const notification = document.createElement("section");
  notification.className = `toast toast-${kind}`;
  notification.setAttribute("role", onActivate ? "button" : "status");
  if (notificationId) notification.dataset.notificationId = notificationId;
  if (notificationTs) notification.dataset.notificationTs = notificationTs;
  if (
    typeof notificationPolicyEpoch === "string" &&
    notificationPolicyEpoch &&
    Number.isSafeInteger(notificationPolicyRevision) &&
    notificationPolicyRevision >= 0
  ) {
    notification.dataset.notificationPolicyEpoch = notificationPolicyEpoch;
    notification.dataset.notificationPolicyRevision = String(notificationPolicyRevision);
  }
  notification.dataset.stackSortTs =
    notificationTs || (Date.now() / 1000).toFixed(3);

  const content = document.createElement("div");
  content.className = "toast-content";

  const titleEl = document.createElement("div");
  titleEl.className = "toast-title";
  titleEl.textContent = title;

  const bodyEl = document.createElement("div");
  bodyEl.className = "toast-body";
  bodyEl.textContent = body;

  const timer = document.createElement("div");
  timer.className = "toast-timer";

  content.append(titleEl, bodyEl);
  const buttons = Array.isArray(actions) ? actions.filter((action) => action?.label) : [];
  if (buttons.length) {
    const row = document.createElement("div");
    row.className = "toast-actions";
    for (const action of buttons) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `toast-action${action.primary ? " is-primary" : ""}`;
      button.textContent = action.label;
      button.addEventListener("click", (event) => {
        // The button, not the toast's own activation, answers this click.
        event.stopPropagation();
        try {
          action.onClick?.();
        } catch {}
        dismissToast(notification);
      });
      // Keep native button activation local: the toast's Enter/Space handler
      // and the shell's normal-mode Enter must not also act on it.
      button.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      });
      // An action that opens nothing (`keepFocus`) leaves focus where it was,
      // e.g. a terminal in edit mode: the toast goes with the click, and focus
      // falling to <body> would cost the next keystroke.
      if (action.keepFocus) button.addEventListener("mousedown", (event) => event.preventDefault());
      row.append(button);
    }
    content.append(row);
    notification.classList.add("has-actions");
  }
  notification.append(content, timer);

  if (onActivate) {
    notification.classList.add("is-clickable");
    notification.tabIndex = 0;
    const activate = () => {
      try {
        onActivate();
      } catch {}
      dismissToast(notification);
    };
    notification.addEventListener("click", activate);
    notification.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
  }

  // A pointer press on a review toast ([Open], or the toast itself, which opens
  // the same session) leaves focus where it was, e.g. a workspace terminal in
  // edit mode: the toast is removed with the click, and the Reviews page returns
  // focus to what held it when the page opened.
  if (kind === "review") notification.addEventListener("mousedown", (event) => event.preventDefault());

  if (sticky) notification.dataset.sticky = "1";
  if (sticky && stackEvictable) notification.dataset.stackEvictable = "1";
  if (kind === "wake") notification.dataset.stackKeep = "1";
  toastStackEl.prepend(notification);

  // A burst shouldn't pile up — drop the oldest ordinary/retained product toast
  // past the cap. NEVER evict a fail-loud sticky: those are raised precisely
  // because something must not be missed, so product activity cannot silence
  // them.
  while (true) {
    const victim = oldestStackVictim();
    if (!victim) break;
    victim.remove();
  }

  if (!sticky) armToastDismissal(notification);
  return notification;
}

// App errors and notices: core/persistence.js reportError/reportNotice announce
// them as `app:error` / `app:notice` window events (core may not import this
// module). One toast per distinct message per APP_MESSAGE_REPEAT_MS, and none
// while that message's toast is still up: a retried failure does not stack
// copies. An error stays until its Dismiss (a fail-loud sticky, never evicted);
// a notice counts down like any toast.
const APP_MESSAGE_REPEAT_MS = 10_000;
const appMessageToasts = new Map(); // `${kind}\n${message}` -> { at, toast }

function appMessageToastUp(toast) {
  return Boolean(toast?.isConnected && !toast.classList.contains("dismissing"));
}

function showAppMessage(kind, detail) {
  const message = String(detail?.message || "").trim();
  if (!message) return;
  const now = Date.now();
  for (const [key, entry] of appMessageToasts) {
    if (now - entry.at >= APP_MESSAGE_REPEAT_MS && !appMessageToastUp(entry.toast)) {
      appMessageToasts.delete(key);
    }
  }
  const key = `${kind}\n${message}`;
  if (appMessageToasts.has(key)) return;
  const error = kind === "error";
  const toast = showNotification({
    title: String(detail?.title || "") || (error ? "Something went wrong" : "Notice"),
    body: message,
    kind,
    sticky: error,
    // keepFocus: dismissing must not cost a terminal in edit mode its focus.
    actions: error ? [{ label: "Dismiss", keepFocus: true }] : [],
  });
  if (!toast) return;
  if (error) toast.setAttribute("role", "alert");
  appMessageToasts.set(key, { at: now, toast });
}

export function initAppMessageToasts() {
  window.addEventListener("app:error", (event) => showAppMessage("error", event.detail));
  window.addEventListener("app:notice", (event) => showAppMessage("notice", event.detail));
}

export function isPageActive() {
  return document.visibilityState === "visible" && document.hasFocus();
}

// FYI product alerts delivered while the page is away are retained so they
// cannot expire unseen. Once the page is active, give each retained toast the
// same full countdown as a foreground delivery. Hard sticky/system warnings do
// not opt into stack eviction, so they deliberately remain untouched.
export function startRetainedNotificationCountdowns() {
  if (!isPageActive()) return 0;
  const retained = toastStackEl.querySelectorAll(
    '[data-sticky="1"][data-stack-evictable="1"]',
  );
  for (const notification of retained) {
    delete notification.dataset.sticky;
    delete notification.dataset.stackEvictable;
    armToastDismissal(notification);
  }
  return retained.length;
}

const WORKSPACE_COVERING_SURFACES = [
  "#slackSearchView",
  "#slackMessagesView",
  "#linearPlanView",
  "#linearInboxView",
  "#reviewsView",
  "#wakeView",
  "#requestsView",
  "#filePicker",
  "#toolFrameOverlay",
];

// The master+stack window pool is genuinely viewable only when the page is
// foregrounded and none of its top-level replacement/overlay surfaces covers
// it. Notification acknowledgement uses this shared truth in both the terminal
// focus path and the unified agent-alert path.
export function isWorkspaceWindowPoolVisible() {
  if (!isPageActive()) return false;
  return WORKSPACE_COVERING_SURFACES.every(
    (selector) => document.querySelector(selector)?.hidden !== false,
  );
}

// Closing a top-level surface does not change the remembered active terminal,
// so the window state machine has no focus-change event to emit. Observe only
// the surfaces' structural `hidden` attributes and announce the covered -> visible
// edge; browser focus/visibility edges are handled separately by app.js.
// One subtree observer on the body, filtered to the surfaces, never one
// observe() per surface found at boot: app.js runs this before the plugins
// load, and a plugin's page (Plan, the Linear Inbox, Reviews, Messages: each
// rendered at its index.html slot by its client since 4.28b) joins the page
// only then, so a boot-time lookup would never watch it.
const WORKSPACE_COVERING_SELECTOR = WORKSPACE_COVERING_SURFACES.join(",");
export function observeWorkspaceWindowPoolReveal(onReveal) {
  let wasVisible = isWorkspaceWindowPoolVisible();
  const observer = new MutationObserver((records) => {
    if (!records.some((record) => record.target.matches?.(WORKSPACE_COVERING_SELECTOR))) return;
    const visible = isWorkspaceWindowPoolVisible();
    if (!wasVisible && visible) onReveal();
    wasVisible = visible;
  });
  observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
  return () => observer.disconnect();
}

function systemNotificationsAllowed() {
  return (
    typeof Notification !== "undefined" && Notification.permission === "granted"
  );
}

// The browser's notification permission: "default" (never asked), "granted",
// "denied", or "unsupported" (no Notification API).
export function systemNotificationPermission() {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

// Asked ONLY from an explicit control (Settings' "Enable desktop
// notifications", the blocked toast's button), never on load or on a first
// keypress, and only while the browser has no decision: a granted or denied
// one is left untouched. Call it from the click itself (the browser needs the
// gesture); answers the permission after the prompt.
export async function requestSystemNotificationPermission() {
  if (systemNotificationPermission() !== "default") return systemNotificationPermission();
  try {
    const answer = Notification.requestPermission();
    if (answer && typeof answer.then === "function") await answer;
  } catch {
    // a browser that refuses the call: the permission below says so
  }
  return systemNotificationPermission();
}

// A blocked OS notification must not fail into silence — its whole job is
// alerting someone who's away, and a silent no-op makes "I never got notified"
// undiagnosable. Leave a sticky toast (seen on return) explaining what to do;
// once per session so a busy away-stretch doesn't stack them.
let systemNotificationBlockedExplained = false;

function explainBlockedSystemNotification() {
  if (systemNotificationBlockedExplained) return;
  if (typeof Notification === "undefined") return;
  systemNotificationBlockedExplained = true;

  const denied = Notification.permission === "denied";
  // showSystemNotification's sole caller is the google plugin's gcal.js (the calendar
  // reminder loop) — this browser-Notification path is the documented exception
  // to "system cards never OS-fire" (docs/agents/notifications.md, the DND paragraph).
  // So the copy is calendar-specific, not the old agent wording.
  showNotification({
    title: "System notifications are off",
    body: denied
      ? "A calendar reminder fired while you were away. Allow notifications for this site in the browser to get OS alerts."
      : "A calendar reminder fired while you were away. Enable desktop notifications to get OS alerts.",
    kind: "work",
    sticky: true,
    onActivate: denied ? () => {} : null,
    actions: denied
      ? []
      : [{ label: "Enable desktop notifications", primary: true, onClick: () => void requestSystemNotificationPermission() }],
  });
}

// Raise an OS notification. `tag` collapses repeats for the same terminal so a
// backgrounded agent that flips waiting→finished replaces its own notification
// instead of stacking; `renotify` still re-alerts on each new state. Clicking
// focuses the window and jumps to the workspace.
export function showSystemNotification({ title, body = "", tag = "", onActivate = null }) {
  if (!title) return;
  if (!systemNotificationsAllowed()) {
    explainBlockedSystemNotification();
    return;
  }
  try {
    const notification = new Notification(title, {
      body,
      tag: tag || undefined,
      renotify: Boolean(tag),
    });
    notification.onclick = () => {
      try {
        window.focus();
        onActivate?.();
      } catch {}
      notification.close();
    };
  } catch {}
}
