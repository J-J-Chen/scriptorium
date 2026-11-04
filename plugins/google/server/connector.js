// @ts-check
// plugins/google/server/connector.js — the Gmail and Calendar notification
// connectors (phase 3 increment 3.10, M3; notification-sources.js held them until
// then): the pure mappers from a Gmail unread message and a Calendar event to the
// store's canonical partial, and the connectors registerExternalConnectors built
// for `readGmail` and `readGcal`. Alerting intent (v1, gated by the store's
// source DND policy):
//   gmail unread -> fyi (badge/inbox, no buzz — email is noisy by default)
//   gcal reminder -> fyi for now (the client reminder loop still owns the buzz
//     and obeys the same confirmed gcal DND policy; a full server-side OS move
//     is a follow-up that retires the client loop)
// The event-reminder type rule (sticky, expiry) stays core's (server.js
// registerNotificationConnectors): stored reminders keep it with the plugin off.
import { healthFromResult } from "../../../plugin-sdk.js";

const ms = (n) => Number(n) || 0;

export function mapGmail(n) {
  return {
    localId: n.id,
    type: "email",
    priority: "fyi",
    title: n.subject || "(no subject)",
    body: n.actor || "",
    groupKey: n.actor || n.id, // group by sender
    // gmail born-once id; createdAt is internalDate (ms). A watermark is still
    // safe (new mail = new id) — we just don't over-model.
    ts: ms(n.createdAt) || undefined,
    deepLink: n.url || "",
    raw: n,
  };
}

// GCal: turn an upcoming timed event into a reminder partial when its lead
// window has opened and it hasn't ended. Returns null otherwise. expiry = end
// so the store auto-resolves it even if never acked (the type-rule sweep).
export function mapGcalReminder(ev, nowMs, leadMs) {
  if (!ev || ev.allDay) return null;
  const start = Date.parse(ev.start);
  if (!Number.isFinite(start)) return null;
  const end = Date.parse(ev.end);
  const fireAt = start - leadMs;
  if (nowMs < fireAt) return null; // lead window not open yet
  if (Number.isFinite(end) && nowMs >= end) return null; // already over
  return {
    localId: ev.id,
    type: "event-reminder",
    priority: "fyi",
    title: ev.title || "Event",
    body: ev.calendar || "",
    groupKey: ev.calendar || ev.id,
    ts: start,
    expiry: Number.isFinite(end) ? end : start + 60 * 60 * 1000,
    deepLink: ev.url || "",
    raw: ev,
  };
}

// Register the two connectors. `deps` provides the plugin's read functions; an
// absent one simply skips its connector.
export function registerGoogleConnectors(store, deps = {}) {
  const last = {}; // source -> last read result, for health()

  if (deps.readGmail) {
    store.registerConnector({
      source: "gmail",
      reconcileIntervalMs: deps.gmailIntervalMs || 15000,
      reconcile: async () => {
        const r = (last.gmail = await deps.readGmail());
        return (r.notifications || []).map(mapGmail).filter((p) => p.localId);
      },
      markReadUpstream: deps.markGmailRead,
      health: () => healthFromResult(last.gmail),
    });
  }

  if (deps.readGcal) {
    const leadMs = deps.gcalReminderLeadMs || 5 * 60 * 1000;
    store.registerConnector({
      source: "gcal",
      reconcileIntervalMs: deps.gcalIntervalMs || 60000,
      reconcile: async () => {
        const r = (last.gcal = await deps.readGcal());
        const now = deps.now ? deps.now() : Date.now();
        return (r.events || [])
          .map((ev) => mapGcalReminder(ev, now, leadMs))
          .filter(Boolean);
      },
      health: () => healthFromResult(last.gcal),
    });
  }
}
