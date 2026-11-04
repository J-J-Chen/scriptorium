// @ts-check
// WAKE task source adapters (design: docs/designs/TASKS-DESIGN.md §Ingestion & subscription).
//
// The universal wake signal is an ACTIVITY CURSOR, not "a notification": every
// source can answer one scalar — the latest activity ts for a reference R —
// and that single number is the whole basis for wake-on-change (the store's
// `activityTs > watermark` test flips a task asleep -> tray). These adapters are
// PASSIVE READERS of the caches the top-bar widgets already keep warm (the
// notification-sources "passive cache reader" pattern): ZERO added API load.
//
// FAIL-OPEN EVERYWHERE (inv 14): any miss / throw / dark source yields a null
// activity ts, which means "no early wake" — the task's hard date backstop still
// fires, so nothing rots. A read is NEVER allowed to drop a task silently.
//
// The `ref` a task stores is `{ source, key }` where `key` is the ENTITY key —
// a Slack conversation id or structured `{conversationId, threadTs?, ts?}` ref,
// linear issue `identifier`, gmail `threadId`, or (agent) the terminalId. NOT a
// per-notification id: new activity is a NEW notification
// with the SAME entity key and a newer ts, so the cursor is the MAX activity ts
// over every cached notification matching that entity (a per-notification-id join
// would never advance — the linear/gmail miss). This covers the common case —
// "I was notified about this, deferred it, wake me when it moves." Watching an
// entity NOT in the warm notification set (a thread you already read, a ticket
// nobody pinged) is the design's "genuinely new capability": it needs the
// subscription registry to keep that ref warm on-demand (Slack thread-tracking) —
// a documented follow-on. The store's subscriptions() query is that seam.
//
// v1 provides getActivityTs (the star) + health. It deliberately does NOT provide
// an evidence `probe`: the passive caches prove "read/seen" (reading != doing,
// inv 7), not the user's OWN action; proving "done" cheaply needs richer
// per-source reads (issue state, reply authorship). The store's evidence pass
// stays dormant until that lands — the watermark/signal wakes + the date backstop
// are fully functional without it.
//
// SOURCE LIVENESS (a known v1 limitation, correctness-safe): the slack/linear/
// gmail caches are refreshed by their WIDGET endpoints — i.e. only while a tab is
// polling. With NO tab open they go stale, so an EARLY (watermark) wake can be
// delayed until the hard date backstop fires. This is a latency degradation, not
// data loss: fail-open means a stale/dark source never drops a task, and the date
// backstop always fires (inv 1). The AGENT source is already server-authoritative
// (it reads the live terminal registry, tab-independent), so delegated-work wakes
// are unaffected. Two follow-ons make external sources server-authoritative +
// satisfy inv 14's "quiet must be proven": (1) WAKE-driven polling (or consuming
// the notification store's own reconcile timers, which already tick server-side);
// (2) surfacing health() as a "source dark" indicator (the task store needs a
// reportSystem-style channel, like the notification store's, first). health() is
// exposed now so that surfacing is a pure wiring step later — it has no consumer
// yet by design.

import { slackTs } from "./notification-sources.js";

const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// A ts that may be epoch-ms (number) OR an ISO string (the gmail/linear caches
// stamp `new Date(...).toISOString()`, NOT ms — Number()-coercing that is NaN,
// which silently kills wake-on-activity). Parse both; anything else -> null.
function parseTs(v) {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const d = Date.parse(v);
  return Number.isFinite(d) ? d : null;
}

// The activity cursor = the MAX activity ts over EVERY cached notification whose
// entity key matches (a new message/comment is a NEW notification with the same
// entity key + a newer ts, so the max advances; a per-notification-id join never
// would). tsFn returns null to skip a notification.
function maxActivityTs(readResult, keyField, key, tsFn) {
  const list = readResult && Array.isArray(readResult.notifications) ? readResult.notifications : [];
  const wanted = String(key);
  let max = null;
  for (const n of list) {
    if (!n || String(n[keyField]) !== wanted) continue;
    const t = tsFn(n);
    if (t != null && (max == null || t > max)) max = t;
  }
  return max;
}

// --- pure per-source activity-cursor extractors (unit-testable w/ fixtures) ---
// key = conversation id (slack notifications are conversation-level, id==convo).
export function slackActivityTs(readResult, key) {
  return maxActivityTs(readResult, "id", key, (n) => {
    const t = slackTs(n); // latestTs (float sec) -> ms, else createdAt; 0 = none
    return t > 0 ? t : null;
  });
}
// key = linear issue `identifier` (ACME-412). The cache carries only per-event
// createdAt, so max-over-the-issue's-notifications IS the last-activity ts.
export function linearActivityTs(readResult, key) {
  return maxActivityTs(readResult, "identifier", key, (n) => parseTs(n.updatedAt || n.createdAt));
}
// key = gmail `threadId` (a later message in the thread is a new notification
// with the same threadId + a newer createdAt — max = last-message ts).
export function gmailActivityTs(readResult, key) {
  return maxActivityTs(readResult, "threadId", key, (n) => parseTs(n.createdAt));
}

// Agent = a delegated Claude/Codex/Cursor terminal (agents-as-counterparties): the
// cursor is the terminal's last activity ts, so a completion / new turn advances
// it past a wait()'s watermark -> signal-wake ("your delegated work moved").
export function agentActivityTs(session) {
  if (!session || !session.activity) return null;
  const t = Date.parse(session.activity.updatedAt || "");
  return Number.isFinite(t) ? t : null;
}

// Health from a cache read (mirrors notification-sources.healthFromResult).
export function healthFrom(readResult) {
  if (!readResult || readResult.configured === false) return { state: "connected", detail: "not configured" };
  const err = readResult.error || "";
  if (!err) return { state: "connected", checkedAt: num(readResult.checkedAt) ?? undefined };
  const checkedAt = num(readResult.checkedAt) ?? undefined;
  if (/auth|token|grant|scope|reauth/i.test(err)) return { state: "auth-expired", detail: err, checkedAt };
  return { state: "degraded", detail: err, checkedAt };
}

// The activity sources as server.js passed them before 3.5 (readSlack,
// readLinear, readGmail, getSlackActivityTs, isSlackActivityRef): the three
// entries plugin-core.js's registry now holds, so a caller (a probe) that
// builds the adapters the old way gets the same dispatch.
function legacySources(deps) {
  return new Map([
    ["slack", {
      read: deps.readSlack,
      extract: slackActivityTs,
      isActivityRef: typeof deps.isSlackActivityRef === "function" ? deps.isSlackActivityRef : () => false,
      getActivityTs: deps.getSlackActivityTs,
    }],
    ["linear", { read: deps.readLinear, extract: linearActivityTs }],
    ["gmail", { read: deps.readGmail, extract: gmailActivityTs }],
  ]);
}

// Build the injectable adapter surface the task store consumes. `deps.sources`
// (phase 3 increment 3.5) is a function returning the registered activity
// sources, read at each call so a failed plugin's source is gone: id ->
// {read?, extract?, isActivityRef?, getActivityTs?} (plugin-core.js
// tasks.registerActivitySource; each is its plugin's register: slack 3.20a,
// linear 3.11, gmail google's 3.10, with the extractors above). Without it the old readSlack/readLinear/
// readGmail/getSlackActivityTs/isSlackActivityRef deps build the same three.
// getTerminal(id) serves the agent source, which stays core. A source with no
// reader simply has a null cursor (date backstop only).
//
// Per source, a key goes:
//   - with isActivityRef (Slack's old rules): a structured key ({...}), or a
//     scalar it claims, to getActivityTs only (none: null). Exact refs never
//     fall back to the cache, so an unrelated message cannot wake an exact
//     message/thread watch; an isActivityRef throw fails open (null);
//   - with neither isActivityRef nor read: to getActivityTs;
//   - otherwise to extract(read(), key), the passive warm-cache read (Linear
//     and Gmail, as before: any key).
export function createTaskAdapters(deps = {}) {
  const sourcesOf = typeof deps.sources === "function" ? deps.sources : (() => {
    const fixed = legacySources(deps);
    return () => fixed;
  })();
  const getTerminal = typeof deps.getTerminal === "function" ? deps.getTerminal : () => null;
  const sourceFor = (id) => {
    const sources = sourcesOf();
    return (sources instanceof Map ? sources.get(id) : sources?.[id]) ?? null;
  };

  function getActivityTs(ref) {
    if (!ref || !ref.source || ref.key == null) return null;
    try {
      if (ref.source === "agent") return agentActivityTs(getTerminal(ref.key));
      const source = sourceFor(ref.source);
      // gcal (calendar owns time — inv 12, no activity cursor), manual (sourceless),
      // and any unknown source have no reader -> date backstop only.
      if (!source) return null;

      const exact = typeof source.getActivityTs === "function" ? source.getActivityTs : null;
      // A source with isActivityRef tells exact refs from cache keys (Slack's
      // old rule): a structured key, or a scalar it claims, goes to its exact
      // reader only, never the cache.
      if (typeof source.isActivityRef === "function") {
        const structuredKey = ref.key && typeof ref.key === "object" && !Array.isArray(ref.key);
        let managedKey = false;
        if (!structuredKey) {
          try {
            managedKey = Boolean(source.isActivityRef(ref.key));
          } catch {
            return null; // an uncertain exact/legacy dispatch must fail open
          }
        }
        if (structuredKey || managedKey) {
          if (!exact) return null;
          try {
            return num(exact(ref.key));
          } catch {
            return null; // exact-cache miss/darkness is quiet, never a false wake
          }
        }
      } else if (exact && typeof source.read !== "function") {
        return num(exact(ref.key)); // a source with only an exact reader
      }
      if (typeof source.read === "function" && typeof source.extract === "function") {
        return source.extract(source.read(), ref.key);
      }
      return null;
    } catch {
      return null; // fail-open (inv 14) — a source read never drops a task
    }
  }

  function health(source) {
    try {
      if (source === "agent") return { state: "connected" };
      const read = sourceFor(source)?.read;
      return typeof read === "function" ? healthFrom(read()) : { state: "connected", detail: "no reader" };
    } catch (error) {
      return { state: "degraded", detail: error.message };
    }
  }

  return {
    getActivityTs,
    health,
    get sources() {
      const sources = sourcesOf();
      return [...(sources instanceof Map ? sources.keys() : Object.keys(sources ?? {})), "agent"];
    },
  };
}
