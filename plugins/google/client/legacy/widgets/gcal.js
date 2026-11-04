// widgets/gcal.js — Google Calendar widget: day-view grid + reminder loop.

import { escapeHtml } from "/js/core/util.js";
import { showNotification, showSystemNotification, isPageActive } from "/js/notifications/toasts.js";
import { INTEGRATIONS_CHANGED_EVENT, integrationChipOn, refreshIntegrations } from "/js/core/integrations.js";
import { everyWhileVisible } from "/js/core/visible-interval.js";
import { createDndToggle, disconnectItemHtml, registerDropdownCloser, resetDisconnectItem, wireDisconnectItem } from "/js/widgets/frame.js";
import {
  NOTIFICATION_CHANNEL_CHANGED_EVENT,
  NOTIFICATION_DND_CHANGED_EVENT,
  NOTIFICATION_DND_EPOCH_EVENT,
  notificationSourceDndState,
  setNotificationSourceDnd,
} from "/js/notifications/dnd.js";

// --- Google Calendar widget ------------------------------------------------------
// Face: the next two not-yet-ended timed events today (any RSVP state except
// declined). Click: an in-app day view — hour grid with overlap columns and a
// now line — navigable a day at a time via ‹ ›, horizontal scroll, or arrow
// keys. Event blocks open the event in Google Calendar web. Shares the Gmail
// widget's OAuth client; pre-Calendar tokens lack the scope and show the
// one-click re-consent stage.
const gcalWidgetEl = document.querySelector("#gcalWidget");

const gcalToggleEl = document.querySelector("#gcalToggle");

const gcalNextEl = document.querySelector("#gcalNext");

const gcalCountEl = document.querySelector("#gcalCount");

const gcalDndEl = document.querySelector("#gcalDnd");

const gcalDropdownEl = document.querySelector("#gcalDropdown");

const GCAL_HOUR_PX = 44;

let gcalTodayEvents = [];

let gcalConfigured = true;

let gcalDnd = false;

let gcalDndPending = false;

let gcalDndRefreshAfterPending = false;

let gcalDndRevision = 0;

// assume connected until the first poll says otherwise
let gcalSetup = null;

// "client" (no OAuth client yet) or "authorize" (re-consent)
let gcalError = null;

let gcalToday = null;

// the server's idea of "today", refreshed each poll
let gcalViewDate = null;

// the day currently shown in the open day view
let gcalViewData = null;

// that day's payload — the back target from a detail card
let gcalDetailOpen = false;

// an event detail card is covering the day view
let gcalDropdownOpen = false;

let gcalViewSeq = 0;

function gcalLocalToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

function gcalShiftDate(dateStr, days) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

function gcalTimeLabel(iso) {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function gcalUpcoming(n) {
  const now = Date.now();
  return gcalTodayEvents
    .filter(
      (ev) =>
        !ev.allDay && ev.myStatus !== "declined" && ev.end && new Date(ev.end).getTime() > now,
    )
    .slice(0, n);
}

// --- Calendar reminders (the glowing-widget alert) -------------------------
// An event "reminds" from (start − its earliest popup reminder) until it ends.
// When one first comes due we raise a top-right toast + (if you're away) an OS
// notification, and the widget grows a rotating blue glow that intensifies the
// longer it sits unacknowledged. Opening the widget acknowledges everything
// currently due; the dismissal is persisted so it never re-fires for that
// occurrence. Timing stays client-side: the server hands us each event's
// reminder lead minutes, while its confirmed source DND policy gates delivery.
// The local clock still needs finer grain than the 60s poll.
const GCAL_REMINDER_DISMISS_KEY = "report-viewer-gcal-reminders-v1";

const GCAL_REMINDER_DND_KEY_PREFIX = "report-viewer-gcal-reminder-dnd-v1:";

const GCAL_REMINDER_TICK_MS = 15000;

const GCAL_REMINDER_WAKE_GAP_MS = GCAL_REMINDER_TICK_MS * 3;

// While a reminder is active, periodically re-confirm the server's interval
// evidence even if the socket still looks open. This closes the short half-open
// window before transport.js's broader 45s channel-silence watchdog fires. The
// endpoint is local and its Google event data remains server-cache-backed.
const GCAL_REMINDER_EVIDENCE_MAX_AGE_MS = 10000;

const GCAL_GLOW_RAMP_MS = 15 * 60000;

// unacknowledged → full glow over 15 min
const GCAL_REMINDER_MAX_AGE_MS = 36 * 3600 * 1000;

let gcalReminderDismissed = loadGcalReminderRecords(GCAL_REMINDER_DISMISS_KEY);

// Fired-once guard (this session).
const gcalReminderNotified = new Set();

let gcalReminderSuppressed = loadGcalDndReminderRecords();

// DND suppression is deliberately separate from acknowledgement: the event
// stays visible and unacknowledged, but a reload/new tab cannot replay an alert
// that became due while DND was confirmed.
let gcalReminderTimer = null;

// Direct Calendar reminders need more than the pushed on/off bit: after a tab
// misses a complete DND interval, only a fresh Calendar response can say which
// occurrences that interval covered. Keep side effects parked whenever that
// evidence can be stale (channel/visibility gaps, a newer policy revision, or a
// delayed timer after sleep) until the endpoint and current policy agree.
let gcalReminderEvidence = null;

let gcalReminderEvidenceAt = 0;

let gcalReminderEvidenceGeneration = 0;

let gcalReminderLastCheckAt = Date.now();

let gcalReminderEvidenceRefreshQueued = false;

let gcalReminderEvidenceRefreshQueuedFresh = false;

let gcalReminderEvidenceRefreshInFlight = false;

let gcalReminderEvidenceRefreshInFlightGeneration = null;

let gcalReminderEvidenceRefreshAgain = false;

let gcalReminderEvidenceRefreshAgainFresh = false;

let gcalApplyingSnapshotPolicy = false;

function loadGcalReminderRecords(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "{}");
    if (!parsed || typeof parsed !== "object") return {};
    const cutoff = Date.now() - GCAL_REMINDER_MAX_AGE_MS;
    const kept = {};
    for (const [id, ts] of Object.entries(parsed)) {
      if (Number(ts) >= cutoff) kept[id] = Number(ts);
    }
    return kept;
  } catch {
    return {};
  }
}

function saveGcalReminderRecords(key, records) {
  const cutoff = Date.now() - GCAL_REMINDER_MAX_AGE_MS;
  for (const [id, ts] of Object.entries(records)) {
    if (Number(ts) < cutoff) delete records[id];
  }
  try {
    localStorage.setItem(key, JSON.stringify(records));
  } catch {
    /* storage full/blocked — reminders just re-fire after a reload */
  }
}

function loadGcalDndReminderRecords() {
  const cutoff = Date.now() - GCAL_REMINDER_MAX_AGE_MS;
  const kept = {};
  const staleKeys = [];
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const storageKey = localStorage.key(index);
      if (!storageKey?.startsWith(GCAL_REMINDER_DND_KEY_PREFIX)) continue;
      const occurrenceKey = storageKey.slice(GCAL_REMINDER_DND_KEY_PREFIX.length);
      const ts = Number(localStorage.getItem(storageKey));
      if (ts >= cutoff) kept[occurrenceKey] = ts;
      else staleKeys.push(storageKey);
    }
    for (const storageKey of staleKeys) localStorage.removeItem(storageKey);
  } catch {
    /* storage blocked — retain whatever was readable in memory */
  }
  return kept;
}

function hasGcalReminderRecord(records, key) {
  return Object.prototype.hasOwnProperty.call(records, key);
}

function gcalReminderOccurrenceKey(ev) {
  return JSON.stringify([ev.id, ev.start, gcalEventFireAt(ev)]);
}

function gcalPolicyEvidence(enabled, epoch, revision) {
  return {
    enabled: enabled === true,
    epoch: typeof epoch === "string" && epoch ? epoch : null,
    revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : null,
  };
}

function gcalPolicyEvidenceMatchesState(evidence, state) {
  // A named epoch without its first revision is a handoff hold, not evidence
  // that DND is off. Wait for the full policy/snapshot before side effects.
  return Boolean(
    evidence &&
      !(state.epoch && state.revision == null) &&
      evidence.enabled === state.enabled &&
      evidence.epoch === state.epoch &&
      evidence.revision === state.revision,
  );
}

function gcalReminderEvidenceMatches(state = notificationSourceDndState("gcal")) {
  return gcalPolicyEvidenceMatchesState(gcalReminderEvidence, state);
}

function clearGcalReminderIndicator() {
  gcalWidgetEl.classList.remove("has-reminder");
  gcalWidgetEl.style.removeProperty("--gcal-glow");
}

function invalidateGcalReminderEvidence() {
  gcalReminderEvidenceGeneration += 1;
  gcalReminderEvidence = null;
  gcalReminderEvidenceAt = 0;
  clearGcalReminderIndicator();
  renderGcalWidget();
}

function queueGcalReminderEvidenceRefresh(options = {}) {
  const fresh = options.fresh === true;
  if (gcalDndPending) {
    gcalDndRefreshAfterPending ||= fresh;
    return;
  }
  if (gcalReminderEvidenceRefreshInFlight) {
    if (
      fresh ||
      gcalReminderEvidenceRefreshInFlightGeneration !== gcalReminderEvidenceGeneration
    ) {
      gcalReminderEvidenceRefreshAgain = true;
      gcalReminderEvidenceRefreshAgainFresh ||= fresh;
    }
    return;
  }
  gcalReminderEvidenceRefreshQueuedFresh ||= fresh;
  if (gcalReminderEvidenceRefreshQueued) return;
  gcalReminderEvidenceRefreshQueued = true;
  queueMicrotask(async () => {
    gcalReminderEvidenceRefreshQueued = false;
    const refreshFresh = gcalReminderEvidenceRefreshQueuedFresh;
    gcalReminderEvidenceRefreshQueuedFresh = false;
    gcalReminderEvidenceRefreshInFlight = true;
    gcalReminderEvidenceRefreshInFlightGeneration = gcalReminderEvidenceGeneration;
    try {
      // `freshUpstream` deliberately leaves the already-invalidated generation
      // intact while bypassing the server's Google-event cache on lifecycle
      // recovery. Ordinary timer evidence checks stay cache-backed.
      await refreshGcalNotifications({ freshUpstream: refreshFresh });
    } finally {
      gcalReminderEvidenceRefreshInFlight = false;
      gcalReminderEvidenceRefreshInFlightGeneration = null;
      if (gcalReminderEvidenceRefreshAgain) {
        const againFresh = gcalReminderEvidenceRefreshAgainFresh;
        gcalReminderEvidenceRefreshAgain = false;
        gcalReminderEvidenceRefreshAgainFresh = false;
        queueGcalReminderEvidenceRefresh({ fresh: againFresh });
      }
    }
  });
}

function migrateGcalReminderDismissals(events) {
  let changed = false;
  for (const ev of events) {
    if (!hasGcalReminderRecord(gcalReminderDismissed, ev.id)) continue;
    const dismissedAt = Number(gcalReminderDismissed[ev.id]);
    const occurrenceKey = gcalReminderOccurrenceKey(ev);
    const fireAt = gcalEventFireAt(ev);
    const endAt = Date.parse(ev.end);
    if (
      Number.isFinite(dismissedAt) &&
      fireAt != null &&
      dismissedAt >= fireAt &&
      dismissedAt < endAt
    ) {
      gcalReminderDismissed[occurrenceKey] = dismissedAt;
    }
    delete gcalReminderDismissed[ev.id];
    changed = true;
  }
  if (changed) saveGcalReminderRecords(GCAL_REMINDER_DISMISS_KEY, gcalReminderDismissed);
}

function suppressGcalReminders(events) {
  const now = Date.now();
  const cutoff = now - GCAL_REMINDER_MAX_AGE_MS;
  for (const [occurrenceKey, ts] of Object.entries(gcalReminderSuppressed)) {
    if (ts >= cutoff) continue;
    delete gcalReminderSuppressed[occurrenceKey];
    try {
      localStorage.removeItem(`${GCAL_REMINDER_DND_KEY_PREFIX}${occurrenceKey}`);
    } catch {
      /* storage blocked */
    }
  }
  for (const ev of events) {
    const occurrenceKey = gcalReminderOccurrenceKey(ev);
    if (hasGcalReminderRecord(gcalReminderSuppressed, occurrenceKey)) continue;
    gcalReminderSuppressed[occurrenceKey] = now;
    try {
      localStorage.setItem(`${GCAL_REMINDER_DND_KEY_PREFIX}${occurrenceKey}`, String(now));
    } catch {
      /* storage full/blocked — the current tab still suppresses this occurrence */
    }
  }
}

// The moment an event should first alert: its start minus the EARLIEST popup
// reminder (largest minutes). null if it can't/shouldn't alert.
function gcalEventFireAt(ev) {
  if (!ev || ev.allDay || ev.myStatus === "declined") return null;
  if (!ev.start || !ev.end) return null;
  const leads = Array.isArray(ev.reminders) ? ev.reminders : [];
  if (!leads.length) return null;
  return new Date(ev.start).getTime() - Math.max(...leads) * 60000;
}

// Today's events whose reminder is due now (fired, event not yet over) and not
// acknowledged — oldest fire time first so the glow tracks the most overdue.
function gcalActiveReminders() {
  const now = Date.now();
  return gcalTodayEvents
    .map((ev) => ({ ev, fireAt: gcalEventFireAt(ev) }))
    .filter(
      ({ ev, fireAt }) =>
        fireAt != null &&
        now >= fireAt &&
        now < new Date(ev.end).getTime() &&
        !hasGcalReminderRecord(gcalReminderDismissed, gcalReminderOccurrenceKey(ev)),
    )
    .sort((a, b) => a.fireAt - b.fireAt);
}

function gcalReminderRelTime(ev) {
  const diffMin = Math.round((new Date(ev.start).getTime() - Date.now()) / 60000);
  if (diffMin > 1) return `in ${diffMin} min`;
  if (diffMin === 1) return "in 1 min";
  if (diffMin === 0) return "now";
  if (diffMin === -1) return "started 1 min ago";
  return `started ${-diffMin} min ago`;
}

function gcalFireReminder(ev) {
  const occurrenceKey = gcalReminderOccurrenceKey(ev);
  if (hasGcalReminderRecord(gcalReminderSuppressed, occurrenceKey)) return;
  if (gcalReminderNotified.has(occurrenceKey)) return;
  gcalReminderNotified.add(occurrenceKey);
  if (notificationSourceDndState("gcal").enabled) {
    suppressGcalReminders([ev]);
    return;
  }
  const when = gcalReminderRelTime(ev);
  const bodyBits = [when];
  if (ev.location) bodyBits.push(ev.location);
  else if (ev.meetUrl) bodyBits.push("Google Meet");
  const body = bodyBits.join(" · ");
  // Toast (always — it's the top-right textual alert) + OS notification only
  // when the tab's in the background, mirroring the agent-completion rule.
  showNotification({
    title: ev.title,
    body,
    kind: "calendar",
    notificationId: `gcal:${ev.id}`,
    onActivate: () => openGcalDropdown(),
  });
  if (!isPageActive()) {
    showSystemNotification({
      title: `📅 ${ev.title}`,
      body,
      tag: `gcal:${ev.id}`,
      onActivate: () => openGcalDropdown(),
    });
  }
}

// Recompute due reminders: fire any new ones, then drive the widget glow. The
// glow strength ramps with how long the oldest reminder has gone unacknowledged.
function updateGcalReminders(options = {}) {
  const now = Date.now();
  const delayedAfterSleep = now - gcalReminderLastCheckAt > GCAL_REMINDER_WAKE_GAP_MS;
  gcalReminderLastCheckAt = now;
  if (delayedAfterSleep && !options.freshEvidence) {
    invalidateGcalReminderEvidence();
    queueGcalReminderEvidenceRefresh({ fresh: true });
    return;
  }
  const active = gcalActiveReminders();
  if (!active.length) {
    gcalWidgetEl.classList.remove("has-reminder");
    gcalWidgetEl.style.removeProperty("--gcal-glow");
    return;
  }
  const dndState = notificationSourceDndState("gcal");
  if (!gcalReminderEvidenceMatches(dndState)) {
    queueGcalReminderEvidenceRefresh();
    return;
  }
  const hasUnsuppressedReminder = active.some(({ ev }) =>
    !hasGcalReminderRecord(gcalReminderSuppressed, gcalReminderOccurrenceKey(ev)));
  if (!hasUnsuppressedReminder) {
    gcalWidgetEl.classList.remove("has-reminder");
    gcalWidgetEl.style.removeProperty("--gcal-glow");
    return;
  }
  const needsFirstDeliveryEvidence = active.some(({ ev }) => {
    const occurrenceKey = gcalReminderOccurrenceKey(ev);
    return (
      !gcalReminderNotified.has(occurrenceKey) &&
      !hasGcalReminderRecord(gcalReminderSuppressed, occurrenceKey)
    );
  });
  if (
    !options.freshEvidence &&
    (needsFirstDeliveryEvidence || now - gcalReminderEvidenceAt >= GCAL_REMINDER_EVIDENCE_MAX_AGE_MS)
  ) {
    invalidateGcalReminderEvidence();
    queueGcalReminderEvidenceRefresh();
    return;
  }
  const dndEnabled = dndState.enabled;
  if (dndEnabled) {
    suppressGcalReminders(active.map(({ ev }) => ev));
  }
  for (const { ev } of active) gcalFireReminder(ev);
  const visible = active.filter(
    ({ ev }) =>
      !hasGcalReminderRecord(gcalReminderSuppressed, gcalReminderOccurrenceKey(ev)),
  );

  if (dndEnabled || !visible.length) {
    gcalWidgetEl.classList.remove("has-reminder");
    gcalWidgetEl.style.removeProperty("--gcal-glow");
    return;
  }
  const elapsed = Date.now() - visible[0].fireAt;
  // Floor 0.3 so even a just-fired reminder is clearly visible; ramps to full.
  const strength = Math.max(0.3, Math.min(1, elapsed / GCAL_GLOW_RAMP_MS));
  gcalWidgetEl.style.setProperty("--gcal-glow", strength.toFixed(3));
  gcalWidgetEl.classList.add("has-reminder");
  setGcalToggleLabel(`${visible[0].ev.title} — ${gcalReminderRelTime(visible[0].ev)}`);
}

// Acknowledge every currently-due reminder (opening the widget = "I saw it").
function acknowledgeGcalReminders() {
  const active = gcalActiveReminders();
  if (!active.length) return;
  const now = Date.now();
  for (const { ev } of active) {
    gcalReminderDismissed[gcalReminderOccurrenceKey(ev)] = now;
  }
  saveGcalReminderRecords(GCAL_REMINDER_DISMISS_KEY, gcalReminderDismissed);
  renderGcalWidget();
  updateGcalReminders();
}

function startGcalReminderLoop() {
  if (gcalReminderTimer) return;
  updateGcalReminders();
  gcalReminderTimer = window.setInterval(updateGcalReminders, GCAL_REMINDER_TICK_MS);
}

function setGcalToggleLabel(label) {
  gcalToggleEl.title = label;
  gcalToggleEl.setAttribute("aria-label", label);
}

// Calendar off in /api/config integrations (2.9c): no chip, no poll.
function renderGcalWidget() {
  if (!integrationChipOn("gcal")) {
    gcalWidgetEl.hidden = true;
    if (gcalDropdownOpen) closeGcalDropdown();
    return;
  }
  gcalWidgetEl.hidden = false;
  gcalWidgetEl.classList.remove("is-disconnected", "is-empty", "has-events");
  gcalWidgetEl.classList.toggle("is-dnd", gcalDnd);
  gcalNextEl.innerHTML = "";
  gcalCountEl.textContent = "0";
  const dndAction = `${gcalDnd ? "Turn off" : "Turn on"} Do Not Disturb for Calendar`;
  gcalDndEl.setAttribute("aria-pressed", String(gcalDnd));
  gcalDndEl.setAttribute("aria-label", dndAction);
  gcalDndEl.setAttribute("aria-disabled", String(gcalDndPending));
  gcalDndEl.title = dndAction;
  if (!gcalConfigured) {
    gcalWidgetEl.classList.add("is-disconnected");
    setGcalToggleLabel(gcalError || "Connect Google Calendar");
    return;
  }
  const upcoming = gcalUpcoming(Number.POSITIVE_INFINITY);
  if (!upcoming.length) {
    gcalWidgetEl.classList.add("is-empty");
    setGcalToggleLabel(
      gcalError || `Calendar — nothing more today${gcalDnd ? " · Do Not Disturb" : ""}`,
    );
    return;
  }
  gcalWidgetEl.classList.add("has-events");
  gcalCountEl.textContent = String(upcoming.length);
  gcalNextEl.innerHTML = upcoming
    .slice(0, 2)
    .map(
      (ev) =>
        `<span class="gcal-next-item${
          new Date(ev.start).getTime() <= Date.now() ? " is-now" : ""
        }">${
          ev.color ? `<i class="gcal-dot" style="background:${escapeHtml(ev.color)}"></i>` : ""
        }<b>${escapeHtml(gcalTimeLabel(ev.start))}</b>${escapeHtml(ev.title)}</span>`,
    )
    .join("");
  setGcalToggleLabel(
    `${upcoming.length} remaining calendar event${upcoming.length === 1 ? "" : "s"} today${
      gcalDnd ? " · Do Not Disturb" : ""
    }`,
  );
}

function gcalConnectHtml() {
  if (gcalSetup === "client") {
    // The client form lives on the Gmail chip, which Gmail off hides (2.9c).
    const where = integrationChipOn("gmail")
      ? "set that up first (the <b>Connect</b> chip on the Gmail widget), then authorize here."
      : "Gmail is off: enable it in Settings to add the client there, then authorize here.";
    return `<div class="chip-dropdown-header"><span>Connect Google Calendar</span></div>
      <div class="chip-connect">
        <p class="chip-connect-help">Calendar shares the Gmail widget's Google OAuth client — ${where}</p>
      </div>`;
  }
  return `<div class="chip-dropdown-header"><span>Connect Google Calendar</span></div>
    <div class="chip-connect">
      <p class="chip-connect-help">One more Google consent adds <b>read-only</b> calendar access to the existing connection (Gmail keeps working as-is).</p>
      ${gcalError ? `<div class="chip-connect-error" style="margin: 0 0 8px;">${escapeHtml(gcalError)}</div>` : ""}
      <a class="chip-connect-submit gmail-authorize" href="/api/gmail/auth/start" target="_blank" rel="noopener">Authorize Google Calendar</a>
    </div>`;
}

async function fetchGcalDay(dateStr, fresh) {
  const params = new URLSearchParams();
  if (dateStr) params.set("date", dateStr);
  if (fresh) params.set("fresh", "1");
  const qs = params.toString();
  const response = await fetch(`/api/gcal/events${qs ? `?${qs}` : ""}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// Greedy column assignment for overlapping events: within each cluster of
// transitively-overlapping blocks, every event takes the first column whose
// previous occupant has ended, and the whole cluster shares the column count.
function gcalLayoutTimed(timed) {
  const placed = [];
  let cluster = [];
  let clusterEnd = -1;
  const flush = () => {
    const cols = [];
    for (const ev of cluster) {
      let col = cols.findIndex((end) => end <= ev.startMin);
      if (col === -1) {
        col = cols.length;
        cols.push(0);
      }
      cols[col] = ev.endMin;
      ev.col = col;
    }
    for (const ev of cluster) {
      ev.cols = cols.length;
      placed.push(ev);
    }
    cluster = [];
  };
  for (const ev of timed) {
    if (cluster.length && ev.startMin >= clusterEnd) flush();
    cluster.push(ev);
    clusterEnd = Math.max(clusterEnd, ev.endMin);
  }
  if (cluster.length) flush();
  return placed;
}

function gcalDayLabel(dateStr) {
  return new Date(`${dateStr}T12:00:00`).toLocaleDateString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

const GCAL_HOUR_LABELS = Array.from({ length: 24 }, (_, h) =>
  new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: "numeric" }),
);

function renderGcalDayView(data) {
  gcalViewData = data;
  gcalDetailOpen = false;
  const dateStr = data.date;
  const isToday = dateStr === (gcalToday || gcalLocalToday());
  const events = Array.isArray(data.events) ? data.events : [];
  const allDay = events.filter((ev) => ev.allDay);
  const dayStartMs = new Date(`${dateStr}T00:00:00`).getTime();
  const timed = events
    .filter((ev) => !ev.allDay && ev.start && ev.end)
    .map((ev) => {
      // Clamp blocks spilling over midnight into [0, 24h] of this day.
      const startMin = Math.max(
        0,
        Math.min(1439, Math.round((new Date(ev.start).getTime() - dayStartMs) / 60000)),
      );
      const endMin = Math.max(
        startMin + 1,
        Math.min(1440, Math.round((new Date(ev.end).getTime() - dayStartMs) / 60000)),
      );
      return { ...ev, startMin, endMin };
    })
    .sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);
  const blocks = gcalLayoutTimed(timed)
    .map((ev) => {
      const top = (ev.startMin / 60) * GCAL_HOUR_PX;
      const height = Math.max(19, ((ev.endMin - ev.startMin) / 60) * GCAL_HOUR_PX - 2);
      // Short blocks (≲45min — the common half-hour meeting) can't fit the
      // stacked title/time lines: collapse to one row, name first, start time
      // pinned right (the full range lives in the tooltip + detail card).
      const compact = height < 34;
      const left = (ev.col / ev.cols) * 100;
      const width = 100 / ev.cols;
      const classes = `gcal-event${compact ? " is-compact" : ""}${
        ev.myStatus === "declined" ? " is-declined" : ""
      }${ev.myStatus === "needsAction" || ev.myStatus === "tentative" ? " is-maybe" : ""}`;
      const timeText = `${gcalTimeLabel(ev.start)} – ${gcalTimeLabel(ev.end)}`;
      const tip = `${timeText}  ${ev.title}${ev.calendar ? ` · ${ev.calendar}` : ""}`;
      const color = ev.color ? `;--gcal-ev:${escapeHtml(ev.color)}` : "";
      return `<div class="${classes}" style="top:${top}px;height:${height}px;left:calc(${left}% + 2px);width:calc(${width}% - 4px)${color}" data-ev="${escapeHtml(
        ev.id,
      )}" title="${escapeHtml(tip)}" role="button" tabindex="0">
          <span class="gcal-event-title">${escapeHtml(ev.title)}</span>
          <span class="gcal-event-time">${escapeHtml(compact ? gcalTimeLabel(ev.start) : timeText)}</span>
        </div>`;
    })
    .join("");
  const hours = GCAL_HOUR_LABELS.map(
    (label, h) =>
      `<div class="gcal-hour" style="top:${h * GCAL_HOUR_PX}px"><span>${escapeHtml(label)}</span></div>`,
  ).join("");
  const nowMin = (Date.now() - dayStartMs) / 60000;
  const nowLine =
    isToday && nowMin >= 0 && nowMin <= 1440
      ? `<div class="gcal-now" style="top:${(nowMin / 60) * GCAL_HOUR_PX}px"></div>`
      : "";
  const allDayHtml = allDay.length
    ? `<div class="gcal-allday">${allDay
        .map(
          (ev) =>
            `<span class="gcal-allday-chip${ev.myStatus === "declined" ? " is-declined" : ""}"${
              ev.color ? ` style="--gcal-ev:${escapeHtml(ev.color)}"` : ""
            } data-ev="${escapeHtml(ev.id)}" role="button" tabindex="0" title="${escapeHtml(
              ev.calendar || "",
            )}">${escapeHtml(ev.title)}</span>`,
        )
        .join("")}</div>`
    : "";
  gcalDropdownEl.innerHTML = `<div class="gcal-day-header">
      <button class="gcal-nav" type="button" data-gcal-nav="-1" title="Previous day" aria-label="Previous day">‹</button>
      <span class="gcal-day-title">${escapeHtml(gcalDayLabel(dateStr))}${
        isToday ? `<span class="gcal-today-chip">Today</span>` : ""
      }</span>
      ${isToday ? "" : `<button class="gcal-jump-today" type="button" data-gcal-today>Today</button>`}
      <a class="gcal-open-web" href="${escapeHtml(
        data.calendarUrl || "https://calendar.google.com",
      )}" target="_blank" rel="noopener" title="Open in Google Calendar">↗</a>
      <button class="gcal-nav" type="button" data-gcal-nav="1" title="Next day" aria-label="Next day">›</button>
    </div>
    ${data.error ? `<div class="gcal-error-note">${escapeHtml(data.error)}</div>` : ""}
    ${allDayHtml}
    <div class="gcal-scroll">
      <div class="gcal-grid" style="height:${24 * GCAL_HOUR_PX}px">
        ${hours}
        <div class="gcal-events">${blocks}</div>
        ${nowLine}
      </div>
    </div>
    ${timed.length || allDay.length ? "" : `<div class="gcal-empty-note">No events this day</div>`}
    ${disconnectItemHtml("google", { forgetClient: true })}`;
  const scroll = gcalDropdownEl.querySelector(".gcal-scroll");
  if (scroll) {
    let target = 8 * GCAL_HOUR_PX; // a quiet day opens on the morning
    if (isToday) target = (Math.max(0, nowMin - 90) / 60) * GCAL_HOUR_PX;
    else if (timed.length) target = Math.max(0, (timed[0].startMin / 60) * GCAL_HOUR_PX - 24);
    scroll.scrollTop = target;
  }
}

// The in-app event detail card, replacing the day view inside the dropdown
// (back returns to the cached day). Mirrors Google Calendar's own popover:
// time, RSVP state, Meet link, location, guests with their responses, and the
// sanitized description — plus an explicit "open in Google Calendar" button.
function gcalGuestIcon(status) {
  if (status === "accepted") return "✓";
  if (status === "declined") return "✕";
  if (status === "tentative") return "~";
  return "·";
}

function showGcalEventDetail(ev) {
  gcalDetailOpen = true;
  const dayLabel = gcalDayLabel(gcalViewDate || gcalLocalToday());
  const timeLine = ev.allDay
    ? `${dayLabel} · All day`
    : `${dayLabel} · ${gcalTimeLabel(ev.start)} – ${gcalTimeLabel(ev.end)}`;
  const statusNote = { declined: "You declined", tentative: "You said maybe", needsAction: "Awaiting your RSVP" }[
    ev.myStatus
  ];
  const rawDesc = ev.description || "";
  // Google descriptions are sometimes HTML, sometimes plain text with
  // newlines. HTML goes through DOMPurify; plain text just gets line breaks.
  const descHtml = !rawDesc
    ? ""
    : /<[a-z][\s\S]*>/i.test(rawDesc)
      ? DOMPurify.sanitize(rawDesc, {
          ALLOWED_TAGS: ["a", "b", "strong", "i", "em", "u", "br", "p", "ul", "ol", "li", "span", "div"],
          ALLOWED_ATTR: ["href"],
        })
      : escapeHtml(rawDesc).replace(/\n/g, "<br>");
  const guests = ev.attendees?.length
    ? `<div class="gcal-detail-guests">
        <div class="gcal-detail-label">${ev.attendeesTotal || ev.attendees.length} guest${
          (ev.attendeesTotal || ev.attendees.length) === 1 ? "" : "s"
        }</div>
        ${ev.attendees
          .map(
            (a) =>
              `<span class="gcal-guest is-${escapeHtml(a.status)}"><i>${gcalGuestIcon(a.status)}</i>${escapeHtml(
                a.name,
              )}${a.organizer ? `<em>organizer</em>` : ""}${a.self ? `<em>you</em>` : ""}</span>`,
          )
          .join("")}
        ${
          (ev.attendeesTotal || 0) > ev.attendees.length
            ? `<span class="gcal-guest"><i>·</i>+${ev.attendeesTotal - ev.attendees.length} more</span>`
            : ""
        }
      </div>`
    : "";
  gcalDropdownEl.innerHTML = `<div class="gcal-detail"${
    ev.color ? ` style="--gcal-ev:${escapeHtml(ev.color)}"` : ""
  }>
      <div class="gcal-detail-bar">
        <button class="gcal-nav" type="button" data-gcal-back title="Back to day view" aria-label="Back to day view">‹</button>
        ${
          ev.url
            ? `<a class="gcal-detail-open" href="${escapeHtml(ev.url)}" target="_blank" rel="noopener">Open in Google Calendar ↗</a>`
            : ""
        }
      </div>
      <div class="gcal-detail-title"><i class="gcal-detail-swatch"></i>${escapeHtml(ev.title)}</div>
      <div class="gcal-detail-line gcal-detail-time">${escapeHtml(timeLine)}</div>
      ${statusNote ? `<div class="gcal-detail-line gcal-detail-rsvp is-${escapeHtml(ev.myStatus)}">${statusNote}</div>` : ""}
      ${
        ev.meetUrl
          ? `<a class="gcal-detail-meet" href="${escapeHtml(ev.meetUrl)}" target="_blank" rel="noopener">Join Google Meet</a>`
          : ""
      }
      ${ev.location ? `<div class="gcal-detail-line">${escapeHtml(ev.location)}</div>` : ""}
      ${
        ev.calendar
          ? `<div class="gcal-detail-line gcal-detail-cal"><i class="gcal-detail-swatch"></i>${escapeHtml(ev.calendar)}${
              ev.organizer ? ` · ${escapeHtml(ev.organizer)}` : ""
            }</div>`
          : ""
      }
      ${guests}
      ${descHtml ? `<div class="gcal-detail-desc">${descHtml}</div>` : ""}
    </div>`;
  // Sanitized description links keep only href — make them open in new tabs.
  gcalDropdownEl.querySelectorAll(".gcal-detail-desc a").forEach((a) => {
    a.target = "_blank";
    a.rel = "noopener";
  });
}

function gcalBackToDay() {
  gcalDetailOpen = false;
  if (gcalViewData) renderGcalDayView(gcalViewData);
  else showGcalDay(gcalViewDate || gcalToday || gcalLocalToday());
}

async function showGcalDay(dateStr, options = {}) {
  const seq = ++gcalViewSeq;
  gcalViewDate = dateStr;
  try {
    const data = await fetchGcalDay(dateStr, options.fresh);
    if (seq !== gcalViewSeq || !gcalDropdownOpen) return;
    if (data.configured === false) {
      gcalConfigured = false;
      gcalSetup = data.setup || null;
      gcalError = data.error || null;
      renderGcalWidget();
      gcalDropdownEl.innerHTML = gcalConnectHtml();
      return;
    }
    gcalToday = data.today || gcalToday;
    renderGcalDayView(data);
  } catch {
    if (seq === gcalViewSeq && gcalDropdownOpen) {
      gcalDropdownEl.innerHTML = `<div class="gcal-empty-note">Couldn't load that day — try again.</div>`;
    }
  }
}

function openGcalDropdown() {
  if (gcalDropdownOpen) return;
  gcalDropdownOpen = true;
  gcalWidgetEl.classList.add("open");
  document.body.classList.add("chip-popover-open");
  gcalToggleEl.setAttribute("aria-expanded", "true");
  gcalDropdownEl.hidden = false;
  acknowledgeGcalReminders(); // opening the widget clears the glow ("I saw it")
  if (!gcalConfigured) {
    gcalDropdownEl.innerHTML = gcalConnectHtml();
    return;
  }
  gcalDropdownEl.innerHTML = `<div class="gcal-empty-note">Loading…</div>`;
  showGcalDay(gcalToday || gcalLocalToday(), { fresh: true });
}

function closeGcalDropdown() {
  if (!gcalDropdownOpen) return;
  resetDisconnectItem("google");
  gcalDropdownOpen = false;
  gcalDetailOpen = false;
  gcalViewDate = null;
  gcalViewData = null;
  gcalWidgetEl.classList.remove("open");
  document.body.classList.remove("chip-popover-open");
  gcalToggleEl.setAttribute("aria-expanded", "false");
  gcalDropdownEl.hidden = true;
}

export async function refreshGcalNotifications(options = {}) {
  if (!integrationChipOn("gcal")) return;
  const requestFresh = options.fresh === true || options.freshUpstream === true;
  // The last confirmed policy remains in shared state during an optimistic
  // toggle. It must not authorize a reminder after the user has pressed DND;
  // toggleGcalDnd always queues a post-write reconciliation in `finally`.
  if (gcalDndPending) {
    gcalDndRefreshAfterPending ||= requestFresh;
    return;
  }
  if (options.fresh) invalidateGcalReminderEvidence();
  const reminderEvidenceGeneration = gcalReminderEvidenceGeneration;
  const dndRevision = gcalDndRevision;
  try {
    const data = await fetchGcalDay(null, requestFresh);
    if (
      gcalDndPending ||
      dndRevision !== gcalDndRevision ||
      reminderEvidenceGeneration !== gcalReminderEvidenceGeneration
    ) {
      if (gcalDndPending) gcalDndRefreshAfterPending ||= requestFresh;
      return;
    }
    const wasConfigured = gcalConfigured;
    gcalConfigured = data.configured !== false;
    // Google's Connect finishes in the consent tab (it turns Calendar and
    // Gmail on server-side): re-read the gate once it lands, like gmail.js.
    if (!wasConfigured && gcalConfigured) void refreshIntegrations();
    gcalSetup = data.setup || null;
    gcalError = data.error || null;
    gcalApplyingSnapshotPolicy = true;
    try {
      if (
        !gcalDndPending &&
        dndRevision === gcalDndRevision &&
        typeof data.dnd === "boolean"
      ) {
        const applied = setNotificationSourceDnd(
          "gcal",
          data.dnd,
          data.dndEpoch,
          data.dndRevision,
          data.dndSuppressedThrough,
        );
        if (applied) gcalDnd = notificationSourceDndState("gcal").enabled;
      }
      gcalToday = data.today || data.date;
      gcalTodayEvents = Array.isArray(data.events) ? data.events : [];
      migrateGcalReminderDismissals(gcalTodayEvents);
      suppressGcalReminders(gcalTodayEvents.filter((event) => event.dndSuppressed === true));
      const responseEvidence = gcalPolicyEvidence(
        data.dnd,
        data.dndEpoch,
        data.dndRevision,
      );
      const currentState = notificationSourceDndState("gcal");
      gcalReminderEvidence = gcalPolicyEvidenceMatchesState(responseEvidence, currentState)
        ? responseEvidence
        : null;
      gcalReminderEvidenceAt = gcalReminderEvidence ? Date.now() : 0;
      if (!gcalReminderEvidence) clearGcalReminderIndicator();
      gcalReminderLastCheckAt = Date.now();
      renderGcalWidget();
    } finally {
      gcalApplyingSnapshotPolicy = false;
    }
    updateGcalReminders({ freshEvidence: true }); // fresh events may make a reminder due (or moot)
    // Keep an open day view of today live (now line, new events); other days
    // — and an open detail card — are left alone while the user reads them.
    if (gcalDropdownOpen && gcalConfigured && gcalViewDate === gcalToday && !gcalDetailOpen) {
      renderGcalDayView(data);
    }
  } catch {
    /* best-effort; keep the last good values */
  }
}

const toggleGcalDnd = createDndToggle({
  source: "gcal",
  isPending: () => gcalDndPending,
  setPending: (v) => {
    gcalDndPending = v;
  },
  getUi: () => gcalDnd,
  setUi: (v) => {
    gcalDnd = v;
  },
  bumpRevision: () => {
    gcalDndRevision += 1;
  },
  render: renderGcalWidget,
  takeRefreshAfterPending: () => {
    const fresh = gcalDndRefreshAfterPending;
    gcalDndRefreshAfterPending = false;
    return fresh;
  },
  beforeToggle: invalidateGcalReminderEvidence,
  // gcal always re-queues its reminder evidence (fresh iff a policy frame landed
  // mid-write), rather than a plain notification refresh.
  onSettle: (fresh) => queueGcalReminderEvidenceRefresh({ fresh }),
});

// Horizontal trackpad scroll anywhere in the day view walks days; vertical
// scroll stays with the hour grid. A small cooldown keeps one swipe from
// flying across a week.
let gcalWheelAccum = 0;

let gcalWheelAt = 0;

let gcalPollingStarted = false;

// From boot, once /api/config is known: enabled, the chip shows at once and the
// poll and reminder loop start; disabled, none of them, until a refreshed
// config turns Calendar on.
export function startGcalPolling() {
  if (gcalPollingStarted) return;
  // Off: re-render, which hides the chip (undoing any stray earlier render).
  if (!integrationChipOn("gcal")) {
    renderGcalWidget();
    return;
  }
  gcalPollingStarted = true;
  gcalWidgetEl.hidden = false;
  refreshGcalNotifications();
  // A calendar drifts slowly; 60s keeps the "next two" face honest (events
  // ending/starting) without hammering the API. It rests while the tab is
  // hidden; the host's refresh-on-return entry (client/index.js, 250ms floor) is
  // the one refresh on return.
  everyWhileVisible(refreshGcalNotifications, 60000, { runOnReturn: false });
  // Reminders need finer timing than the 60s poll (a 10-min lead must fire
  // close to the minute) and the glow strength must keep ramping between polls.
  startGcalReminderLoop();
}

gcalToggleEl.addEventListener("click", (event) => {
  event.stopPropagation();
  if (event.detail !== 0) gcalToggleEl.blur();
  if (gcalDropdownOpen) closeGcalDropdown();
  else openGcalDropdown();
});

gcalDndEl.addEventListener("click", (event) => {
  event.stopPropagation();
  void toggleGcalDnd();
});

gcalDndEl.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
});

window.addEventListener(NOTIFICATION_DND_CHANGED_EVENT, (event) => {
  if (event.detail?.source !== "gcal") return;
  if (event.detail.epoch && event.detail.revision == null) return;
  gcalDnd = event.detail.enabled === true;
  renderGcalWidget();
  if (gcalApplyingSnapshotPolicy) return;
  if (!gcalReminderEvidenceMatches()) {
    invalidateGcalReminderEvidence();
    queueGcalReminderEvidenceRefresh();
    return;
  }
  updateGcalReminders();
});

window.addEventListener(NOTIFICATION_DND_EPOCH_EVENT, () => {
  invalidateGcalReminderEvidence();
  if (gcalDndPending) {
    gcalDndRefreshAfterPending = true;
    return;
  }
  queueGcalReminderEvidenceRefresh({ fresh: true });
});

window.addEventListener(NOTIFICATION_CHANNEL_CHANGED_EVENT, (event) => {
  const connected = event.detail?.connected === true;
  invalidateGcalReminderEvidence();
  // HTTP is an independent authoritative path: keep Calendar data and policy
  // evidence live through a socket outage, then bypass the event cache once the
  // notification channel reconnects.
  queueGcalReminderEvidenceRefresh({ fresh: connected });
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  invalidateGcalReminderEvidence();
});

window.addEventListener("storage", (event) => {
  let changed = false;
  if (event.key == null || event.key === GCAL_REMINDER_DISMISS_KEY) {
    gcalReminderDismissed = loadGcalReminderRecords(GCAL_REMINDER_DISMISS_KEY);
    renderGcalWidget();
    changed = true;
  }
  if (event.key == null || event.key.startsWith(GCAL_REMINDER_DND_KEY_PREFIX)) {
    gcalReminderSuppressed = loadGcalDndReminderRecords();
    changed = true;
  }
  if (!changed) return;
  updateGcalReminders();
});

gcalDropdownEl.addEventListener("click", (event) => {
  const nav = event.target.closest("[data-gcal-nav]");
  if (nav) {
    event.stopPropagation();
    showGcalDay(gcalShiftDate(gcalViewDate || gcalLocalToday(), Number(nav.dataset.gcalNav)));
    return;
  }
  if (event.target.closest("[data-gcal-today]")) {
    event.stopPropagation();
    showGcalDay(gcalToday || gcalLocalToday());
    return;
  }
  if (event.target.closest("[data-gcal-back]")) {
    event.stopPropagation();
    gcalBackToDay();
    return;
  }
  const block = event.target.closest("[data-ev]");
  if (block) {
    event.stopPropagation();
    const ev = (gcalViewData?.events || []).find((e) => e.id === block.dataset.ev);
    if (ev) showGcalEventDetail(ev);
  }
});

window.addEventListener(INTEGRATIONS_CHANGED_EVENT, () => {
  renderGcalWidget();
  startGcalPolling();
});

// Calendar shares Gmail's Google connection: its Disconnect is Google's, and a
// Disconnect from any other host (the Gmail chip, the Settings page) re-reads
// this one too.
wireDisconnectItem(gcalDropdownEl, {
  id: "google",
  forgetClient: true,
  onDisconnected: closeGcalDropdown,
});
window.addEventListener("integration:disconnected", (event) => {
  if (event.detail?.id === "google") void refreshGcalNotifications({ fresh: true });
});

gcalDropdownEl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const block = event.target.closest("[data-ev]");
  if (!block) return;
  event.preventDefault();
  const ev = (gcalViewData?.events || []).find((e) => e.id === block.dataset.ev);
  if (ev) showGcalEventDetail(ev);
});

gcalDropdownEl.addEventListener(
  "wheel",
  (event) => {
    if (!gcalConfigured || !gcalDropdownOpen || !gcalViewDate || gcalDetailOpen) return;
    if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
    event.preventDefault();
    gcalWheelAccum += event.deltaX;
    if (Math.abs(gcalWheelAccum) >= 80 && Date.now() - gcalWheelAt > 250) {
      gcalWheelAt = Date.now();
      showGcalDay(gcalShiftDate(gcalViewDate, gcalWheelAccum > 0 ? 1 : -1));
      gcalWheelAccum = 0;
    }
  },
  { passive: false },
);

registerDropdownCloser({
  isOpen: () => gcalDropdownOpen,
  contains: (target) => gcalWidgetEl.contains(target),
  close: closeGcalDropdown,
  // From a detail card, Escape steps back to the day first.
  onEscape: () => (gcalDetailOpen ? gcalBackToDay() : closeGcalDropdown()),
  // ArrowLeft/ArrowRight walk days (day view only, not a detail card or a field).
  onKeydown: (event) => {
    if (!gcalConfigured || !gcalViewDate || gcalDetailOpen) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.target.closest("input, textarea")) return;
    event.preventDefault();
    showGcalDay(gcalShiftDate(gcalViewDate, event.key === "ArrowRight" ? 1 : -1));
  },
});
