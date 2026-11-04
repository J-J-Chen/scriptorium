// @ts-check
// The unified notification store's shared connector helpers (design §5/§11
// Steps 2-5): slackTs (the slack plugin's card timestamp), mapTaskWake (a slept
// WAKE task that returned, pushed by server.js) and healthFromResult (a source
// read -> connector health). The external connectors are their plugins':
// Slack's, Linear's and Gmail's/Calendar's (plugins/slack, plugins/linear,
// plugins/google/server/connector.js, 3.10). Each is a THIN protocol adapter
// over the source's read/write functions; the store owns dedupe, watermark
// dismiss, state, persistence, routing, and alerting.
//
// Alerting intent (v1, gated by the source-scoped DND policy in the store):
//   wake (a slept WAKE task returned; mapTaskWake, pushed by server.js) ->
//     action: a self-set alarm, so not under any source DND bell

// --- pure mappers (source notification object -> canonical partial) ----------

export function slackTs(n) {
  if (n.latestTs) {
    const f = parseFloat(n.latestTs);
    if (Number.isFinite(f)) return Math.round(f * 1000);
  }
  if (n.createdAt) {
    const d = Date.parse(n.createdAt);
    if (Number.isFinite(d)) return d;
  }
  return 0;
}

// WAKE's clock text in the server's default locale ("4:05 PM" under en-US, the
// default when LANG is unset, as under launchd), used only by fmtWakeWhen below.
function fmtClock(ms) {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  } catch {
    return "";
  }
}

// WAKE: a dormant task came back (docs/designs/TASKS-DESIGN.md, 2026-10-08 — the user uses
// sleep as their notification system). Not an external source: server.js pushes
// these from the task store's onWake hook and floors them with its own `wake`
// connector, but the mapping lives here beside the other pure mappers.
//
// One entity per TASK (`wake:<taskId>`), ts = lastWake.at: fixed for a wake
// episode, so the floor's re-offer is an idempotent no-op and every episode
// alerts exactly once; a later re-sleep + re-wake advances ts and re-alerts.
// Title/body are a pure function of the task, byte-stable for an episode (a
// changed body would be a mutation). deepLink is ALWAYS the in-app `#open=`
// hash, never the task's own http(s) link: the OS click path opens an http link
// externally instead of steering the dashboard (notification-os.js clickUrl).
function fmtWakeWhen(ms, refMs) {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  const time = fmtClock(ms);
  const ref = new Date(refMs);
  const sameDay =
    Number.isFinite(ref.getTime()) &&
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate();
  if (sameDay) return time;
  try {
    // The same default locale as fmtClock, so the day and the time agree.
    const day = d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    return `${day} ${time}`;
  } catch {
    return time;
  }
}

// The Slack message/thread/conversation a watch task follows. A Slack Wake
// watch keys its sourceRef with the slack-wake-manager tuple (a JSON string):
// ["slack-message-watch", ver, team, viewer, conversationId, threadTs, ts].
// A structured `{conversationId, threadTs?, ts?}` key is accepted as well.
function wakeSlackRef(sourceRef) {
  if (sourceRef?.source !== "slack") return null;
  let key = sourceRef.key;
  if (typeof key === "string") {
    try {
      const tuple = JSON.parse(key);
      if (!Array.isArray(tuple) || tuple.length !== 7 || tuple[0] !== "slack-message-watch") return null;
      key = { conversationId: tuple[4], threadTs: tuple[5], ts: tuple[6] };
    } catch {
      return null;
    }
  }
  const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const conversationId = clean(key?.conversationId);
  return conversationId ? { conversationId, threadTs: clean(key.threadTs), ts: clean(key.ts) } : null;
}

function wakeBody(task, reason, at) {
  const due = Number.isFinite(Number(task.trigger?.date)) && task.trigger?.date != null
    ? Number(task.trigger.date)
    : at;
  const when = fmtWakeWhen(due, at);
  switch (reason) {
    case "date":
      return when ? `Your sleep is up · ${when}` : "Your sleep is up";
    case "parole":
      return when ? `Parked until ${when} · it's back` : "Back from parked";
    case "backstop": {
      const who = typeof task.trigger?.who === "string" && task.trigger.who ? task.trigger.who : "";
      const head = who ? `No word from ${who}` : "Still waiting";
      return when ? `${head} · backstop ${when}` : head;
    }
    case "watermark":
    case "resurface":
      return "New activity";
    case "signal":
      return task.sourceRef?.source === "agent" ? "Agent update" : "New activity while you waited";
    default:
      return "Back from sleep";
  }
}

export function mapTaskWake(task) {
  const at = Number(task?.lastWake?.at);
  if (!task || typeof task.id !== "string" || !task.id || task.lastWake?.at == null || !Number.isFinite(at)) {
    return null;
  }
  const reason = typeof task.lastWake.reason === "string" ? task.lastWake.reason : "";
  const lane = task.lane === "hot" ? "hot" : "cool";
  const terminalId =
    lane === "hot" && task.sourceRef?.source === "agent" && typeof task.sourceRef.key === "string"
      ? task.sourceRef.key
      : null;
  return {
    localId: task.id,
    type: "task-woke",
    priority: "action",
    title: task.title || "WAKE task",
    body: wakeBody(task, reason, at),
    ts: at,
    deepLink: `#open=${encodeURIComponent(`wake:${task.id}`)}`,
    raw: {
      taskId: task.id,
      source: typeof task.source === "string" ? task.source : null,
      lane,
      reason,
      wokeFrom: typeof task.lastWake.from === "string" ? task.lastWake.from : null,
      terminalId,
      slackRef: wakeSlackRef(task.sourceRef),
      url: typeof task.deepLink === "string" && task.deepLink ? task.deepLink : null,
    },
  };
}

export function healthFromResult(result) {
  if (!result || result.configured === false) return { state: "connected", detail: "not configured" };
  const err = result.error || "";
  if (!err) return { state: "connected" };
  // checkedAt = when the underlying fetch actually ran (the cache readers stamp
  // it from the cache's `at`). The store uses it to tell a FRESH failed attempt
  // from the same error re-served out of the cache — a distinction the error
  // string alone can't make (see notification-store.js noteDegraded).
  const checkedAt = Number.isFinite(result.checkedAt) ? result.checkedAt : undefined;
  if (/auth|token|grant|scope|reauth/i.test(err)) return { state: "auth-expired", detail: err, checkedAt };
  return { state: "degraded", detail: err, checkedAt };
}
