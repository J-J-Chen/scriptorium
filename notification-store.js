// Unified notification store — the server-authoritative core (design §4).
//
// One canonical entity per notification, keyed by a global id ("<source>:<id>").
// The store owns truth: the state machine (unread/read/dismissed/
// resolved-upstream), watermark dismiss, apply-by-id dedupe, a single global
// monotonic seq, the type-rule lifecycle (supersede/expiry), durable JSON
// persistence, and the per-connection delivery routing. It is transport- and
// source-agnostic: connectors feed it normalized entities; subscribers (browser
// tabs) attach a `send` fn and declare routing criteria; the OS fire is injected.
//
// Load-bearing invariants (paid for in past incidents — see docs/agents/notifications.md / design
// §10), enforced here so a connector can't reintroduce them:
//   * Dismiss is ALWAYS an activity watermark (at least entity.ts), never a
//     permanent bare-id blacklist — activity newer than what was acknowledged
//     resurfaces the card.
//   * reconcile() is discover-only: it never resolves an item it merely omitted
//     (it may have fallen out of the source's query window). resolved-upstream
//     is reached ONLY via probe(), which fails open.
//   * Boot is silent: restore() loads persisted state without firing alerts; a
//     reconcile that returns the same (non-advanced) items re-fires nothing.
//   * Snapshots are silent; only deltas carry alert flags. So a reconnect or a
//     restart never re-buzzes the user.

import path from "node:path";
import { writeAtomicJson, createDebouncedSaver, chmodPrivate } from "./atomic-json.js";
import { loadStateFile, isPlainObject, quarantineStateFile, stateFileRow, toFiniteNumber } from "./state-files.js";
import { createChannelHub } from "./src/server/http/ws-channel.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

const DEFAULTS = {
  // A source-degraded OR widget-stalled condition must persist this long before
  // it mints a system card — so a transient blip (the network down for a few
  // seconds, or a widget heartbeat frozen, after a laptop sleep/wake) self-heals
  // silently instead of spamming the watchdog. Discrete fail-loud events
  // (fe-error, os-fire-failed) are NOT graced.
  degradedGraceMs: 30000,
  // After a detected process suspension (laptop sleep / dark wake) or boot, hold
  // ALL degrade evidence this long: the first polls fire before wifi re-associates
  // and fail instantly, and dark wakes give the process 2-15s slices with the
  // radio effectively off — evidence from those windows is about the MACHINE, not
  // the source. 0 disarms the whole wake machinery (probe seam / kill switch).
  wakeSettleMs: 120000,
  sweepMs: 5000, // expiry / eviction / stall / health sweep cadence
  heartbeatMs: 15000, // server -> ws ping cadence
  connectionStaleMs: 45000, // no inbound traffic for this long -> drop the ws
  widgetStallMs: 60000, // last widget update older than this -> stall (then graced)
  liveMax: 5000, // hard cap on live entities (oldest non-dismissed evicted, logged)
  historyMax: 1000, // capped resolved/dismissed archive
  historyMaxAgeMs: 7 * 24 * 60 * 60 * 1000,
  resolvedRetentionMs: 10 * 60 * 1000, // resolved-upstream stays live this long, then -> history
  probeCap: 20, // max probe() targets per sweep (round-robin)
  saveDebounceMs: 1000,
  // Per-source live-entity caps (data-driven; source -> max newest-by-ts kept).
  // A "snapshot" source with no resolution path accumulates one live entity per
  // item ever seen: Gmail is discover-only with no probe(), so a message read in
  // Gmail keeps its card forever — thousands pile up over time and bloat every
  // snapshot serialization (a 5MB JSON.stringify re-run on the event loop on
  // each reconnect). Cap the live set per source to the newest N by ts; the rest
  // evict to history. Re-toast-safe: the connector's own read window (Gmail =
  // GMAIL_NOTIF_MAX_RESULTS newest unread; Linear = notifications(first:50)) sits
  // well inside N, so a capped card is not re-discovered, and any re-discovery of
  // a pre-boot card is silenced by the boot-backlog rule (alertFor: fromReconcile
  // && ts < bootTs -> no alert). Linear is action-priority, so the read-window <
  // cap invariant is what keeps a culled card from re-buzzing an OS push.
  sourceLiveMax: { gmail: 100, linear: 100 },
  sourceCapEvictPerSweep: 400, // bound the one-time backlog drain per sweep
};

// The degraded OS-fire methods the "install terminal-notifier" (os-degraded)
// card answers: notification-os.js's osascript fallback and its
// _OS_FORCE=degraded seam ("forced"). Not notify-send (platform-linux.js).
const DARWIN_FALLBACK_METHODS = new Set(["osascript", "forced"]);

// criteria fields are each: undefined (match-all) | value | array-of-values.
function fieldMatches(criterionValue, entityValue) {
  if (criterionValue == null) return true;
  if (Array.isArray(criterionValue)) return criterionValue.includes(entityValue);
  return criterionValue === entityValue;
}

function matchesCriteria(entity, criteria) {
  if (!criteria) return true;
  return (
    fieldMatches(criteria.source, entity.source) &&
    fieldMatches(criteria.type, entity.type) &&
    fieldMatches(criteria.priority, entity.priority) &&
    fieldMatches(criteria.groupKey, entity.groupKey)
  );
}

export function createNotificationStore(opts = {}) {
  const stateDir = opts.stateDir;
  if (!stateDir) throw new Error("notification store requires stateDir");
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  const log = opts.logger || console;
  const now = opts.now || Date.now;
  // The store's intervals (5.26): notifications.sweep, notifications.heartbeat
  // and a notifications.reconcile.<source> per connector with a
  // reconcileIntervalMs, through every(name, ms, fn) -> cancel | null: server.js
  // passes the lifecycle registry's (unref'd, cleared by stopAll, listed in
  // /api/diagnostics); without one, intervalEvery's unref'd setInterval.
  const every = typeof opts.every === "function" ? opts.every : intervalEvery;
  // Activity older than this is "backlog" — surfaced silently, never alerted on
  // a reconcile sweep (so a deploy doesn't re-buzz every already-finished agent
  // / pre-existing unread item on boot). Live (push) events always alert.
  const bootTs = (opts.now || Date.now)();
  // The server process's boot id, echoed on `ready` and `shutdown` so the
  // browser's restart detector (public/js/core/server-restart.js) knows which
  // generation is dying and which one answered.
  const bootId = typeof opts.bootId === "string" && opts.bootId ? opts.bootId : null;
  // Injected so the store stays transport/OS agnostic (and testable).
  const osNotify = opts.osNotify || (async () => ({ ok: false, reason: "no-os" }));
  const osRemove = opts.osRemove || (async () => ({ ok: false, reason: "no-os" }));
  // Native fire/recall operations for one entity must stay ordered. Otherwise a
  // fast view gesture can remove the group before its still-in-flight fire lands,
  // or a slow recall can erase newer activity that resurfaced behind it.
  const osOperationTails = new Map();
  // ackUpstreamPolicy authority is SERVER-side (injected reader over the
  // persisted config), never the FE-declared subscription — a dumb FE must be
  // physically unable to drive a destructive upstream write (§0/§6).
  const getWidgetPolicy =
    opts.getWidgetPolicy || (() => ({ read: false, dismiss: false, bulk: false }));
  // Alert policy is injected by the server so persisted DND/focus configuration
  // never becomes a client-controlled delivery decision. Fail open: a broken
  // config reader must not silently swallow alerts.
  const getAlertPolicy =
    typeof opts.getAlertPolicy === "function"
      ? opts.getAlertPolicy
      : (entity) => ({
          suppressed:
            typeof opts.isAlertSuppressed === "function" && opts.isAlertSuppressed(entity),
          revision: null,
          suppressedThrough: null,
        });
  const alertPolicyEpoch =
    typeof opts.alertPolicyEpoch === "string" && opts.alertPolicyEpoch
      ? opts.alertPolicyEpoch
      : null;
  // Injected machine-online check (server passes an os.networkInterfaces scan).
  // While the machine is offline, a failed source read proves nothing about the
  // SOURCE — the evidence is held, never counted. Fail-open: unknown = online,
  // so a broken checker can't swallow real degradations (fail-loud preserved).
  const isOnline = typeof opts.isOnline === "function" ? opts.isOnline : () => true;
  function machineIsOnline() {
    try {
      return isOnline() !== false;
    } catch {
      return true;
    }
  }

  const LIVE_PATH = path.join(stateDir, "notifications.json");
  const HISTORY_PATH = path.join(stateDir, "notifications-history.json");
  // Both files' version (a bump needs a loadStateFile migration) and the
  // top-level keys this version writes; any other key is a newer version's and
  // is written back as it was read.
  const FILE_VERSION = stateFileRow("notifications").version;
  const HISTORY_VERSION = stateFileRow("notifications-history").version;
  const LIVE_KEYS = ["version", "globalSeq", "entities"];
  const HISTORY_KEYS = ["version", "history"];
  // loadStateFile's backup dir (older files) and problem sink (corrupt or newer
  // files). server.js's reporter queues this store's own problems until the
  // store exists, then raises them on it.
  const backupDir = opts.backupDir || path.join(stateDir, "backups");
  const onStateProblem = typeof opts.onStateProblem === "function" ? opts.onStateProblem : undefined;

  // --- state --------------------------------------------------------------
  const entities = new Map(); // id -> entity
  let history = []; // capped archive of resolved/dismissed entities
  let globalSeq = 0;
  const connectors = new Map(); // source -> { connector, intervalMs, cancel, probeCursor }
  // A source identity can be replaced while one of its async reconciles is in
  // flight. `forgetSource` advances this fence so that stale work may finish,
  // but can no longer repopulate the namespace (or mutate its health tracker)
  // after the old owner's entities were purged.
  const sourceGenerations = new Map(); // source -> monotonic identity generation
  // Per-source backlog floor (in memory only): a Disconnect or Connect sets it
  // to "now", so the first reconcile after a (re)connect is a silent baseline
  // exactly like the boot backlog (alertFor). A restart re-arms from bootTs.
  const backlogFloors = new Map(); // source -> ms timestamp
  const typeRules = new Map(); // type -> { sticky, expiry, supersededByTypes }
  // Connections (one WS per tab): the shared hub; this store's frames below.
  const channel = createChannelHub({
    label: "notification",
    log,
    now,
    onMessage: {
      hello: (conn, msg) => {
        setSubscriptions(conn, msg.subscriptions);
        if (typeof msg.cursor === "number") conn.cursor = msg.cursor;
        if (typeof msg.focused === "boolean") conn.focused = msg.focused;
        sendSnapshot(conn);
      },
      resubscribe: (conn, msg) => {
        setSubscriptions(conn, msg.subscriptions);
        sendSnapshot(conn);
      },
      focus: (conn, msg) => {
        conn.focused = Boolean(msg.focused);
      },
      ping: (conn) => safeSend(conn, { type: "pong", seq: globalSeq }),
      "widget-ping": (conn, msg) => {
        if (msg.widgetId) {
          conn.widgetSeen.set(String(msg.widgetId), {
            lastPing: now(),
            lastUpdateTs: Number(msg.lastUpdateTs) || now(),
          });
        }
      },
    },
  });
  const { connections, safeSend } = channel; // connId -> conn
  let cancelSweep = null;
  let cancelHeartbeat = null;
  let started = false;
  let restoring = false;
  // Either file from a newer version: the store serves it from memory and never
  // writes (save() answers true without writing, so the debounce does not
  // retry). Both files go together: a save writes both, history first.
  let readOnlyNewer = false;
  // Each file's own top level as read, with this version's keys emptied.
  let rawLiveTop = {};
  let rawHistoryTop = {};

  // ------------------------------------------------------------------------
  // Persistence (atomic temp+rename, debounced — mirrors task-store)
  // ------------------------------------------------------------------------
  function saveNow() {
    if (readOnlyNewer) return true;
    try {
      // HISTORY first: evictToHistory has already removed the entity from the LIVE
      // set before this runs, so a fault AFTER the LIVE rename but before HISTORY
      // would drop a just-evicted entity from BOTH files on restart. HISTORY-first
      // degrades that worst case to a transient duplicate (in both files), which
      // restore tolerates. 0o600 because entities carry Slack/Gmail preview text
      // (like tasks.json / gmail-oauth.json).
      writeAtomicJson(HISTORY_PATH, { ...rawHistoryTop, version: HISTORY_VERSION, history }, { mode: 0o600 });
      writeAtomicJson(
        LIVE_PATH,
        { ...rawLiveTop, version: FILE_VERSION, globalSeq, entities: [...entities.values()] },
        { mode: 0o600 },
      );
      return true;
    } catch (error) {
      log.warn?.("notification store save failed:", error.message);
      return false;
    }
  }

  const saver = createDebouncedSaver({
    save: saveNow,
    debounceMs: cfg.saveDebounceMs,
    log,
    label: "notification store",
  });
  const saveSoon = saver.saveSoon;

  function restore() {
    restoring = true;
    // Tighten pre-existing 0o644 files (written by a version before saves carried
    // { mode: 0o600 }) so the Slack/Gmail preview text they hold is private now,
    // not only after the next save (parity with task-store.restore()).
    chmodPrivate(LIVE_PATH, { log });
    chmodPrivate(HISTORY_PATH, { log });
    // A corrupt file is quarantined (its card raised through onStateProblem)
    // and that half boots empty; it is never overwritten in place.
    const load = (file, name, listKey) =>
      loadStateFile(file, {
        name,
        version: stateFileRow(name).version,
        validate: (json) => {
          if (!isPlainObject(json)) return "is not an object";
          if (json[listKey] !== undefined && !Array.isArray(json[listKey])) return `${listKey} is not a list`;
          return true;
        },
        defaults: () => null,
        backupDir,
        onProblem: onStateProblem,
        log,
      });
    const topOf = (data, keys) => {
      if (!isPlainObject(data)) return {};
      const top = { ...data };
      for (const key of keys) if (key in top) top[key] = null;
      return top;
    };
    const liveLoad = load(LIVE_PATH, "notifications", "entities");
    const historyLoad = load(HISTORY_PATH, "notifications-history", "history");
    readOnlyNewer = liveLoad.status === "newer" || historyLoad.status === "newer";
    const live = liveLoad.data;
    const hist = historyLoad.data;
    try {
      rawLiveTop = topOf(live, LIVE_KEYS);
      if (Array.isArray(live?.entities)) {
        for (const e of live.entities) {
          if (e && typeof e.id === "string") entities.set(e.id, e);
        }
      }
      globalSeq = toFiniteNumber(live?.globalSeq);
      rawHistoryTop = topOf(hist, HISTORY_KEYS);
      if (Array.isArray(hist?.history)) history = hist.history;
      // seq floor: never go backward even if the file lied.
      for (const e of entities.values()) globalSeq = Math.max(globalSeq, toFiniteNumber(e.seq));
    } catch (error) {
      // Parsed and validated but unusable: start empty rather than crash the
      // boot; move the live file aside unless a newer version wrote it.
      entities.clear();
      history = [];
      globalSeq = 0;
      rawLiveTop = {};
      rawHistoryTop = {};
      if (!readOnlyNewer) {
        quarantineStateFile(LIVE_PATH, {
          name: "notifications",
          log,
          onProblem: onStateProblem,
          detail: `could not be loaded (${error?.name || "Error"})`,
        });
      }
    }
    restoring = false;
    // Drain any accumulated over-cap backlog (e.g. a persisted Gmail pile from a
    // pre-cap version) BEFORE serving. No connections exist yet, so the removal
    // deltas broadcast to nobody and the client's first snapshot is already the
    // capped, small set — no reconnect-time removal burst.
    applySourceCaps();
  }

  // ------------------------------------------------------------------------
  // Delivery
  // ------------------------------------------------------------------------
  function connectionMatches(conn, entity) {
    for (const sub of conn.subscriptions) {
      if (matchesCriteria(entity, sub.criteria)) return true;
    }
    return false;
  }

  function focusedTabCanToast(entity) {
    for (const conn of connections.values()) {
      if (!conn.focused || now() - conn.lastSeen >= cfg.connectionStaleMs) continue;
      if (
        conn.subscriptions.some(
          (sub) => sub.toast && matchesCriteria(entity, sub.criteria),
        )
      ) {
        return true;
      }
    }
    return false;
  }

  function broadcastDelta(entity, { alert = null, removed = false } = {}) {
    // Any delta means the delivered live set changed — this is the single choke
    // point every mutation (create/update/resolve/evict) funnels through, so it
    // is the one place the serialized-snapshot cache must be invalidated.
    invalidateSnapshotCache();
    const msg = { type: "delta", seq: entity.seq, notification: entity, removed };
    if (alert) msg.alert = alert;
    for (const conn of connections.values()) {
      if (connectionMatches(conn, entity)) safeSend(conn, msg);
    }
  }

  // Serialized-snapshot cache. hello/resubscribe serializes the full set matching
  // a connection's criteria; with frequent reconnects (a flapping network) that
  // repeats the same large JSON.stringify on the event loop. Memoize the frame
  // per criteria signature; broadcastDelta clears it on any delivered-truth
  // change. Delivered via conn.sendRaw when the transport provides it (the server
  // sends the pre-serialized string as-is); a connection without sendRaw (probe
  // harnesses) falls back to the object path, byte-for-byte unchanged.
  let snapshotCache = new Map(); // criteriaKey -> serialized snapshot string
  function invalidateSnapshotCache() {
    if (snapshotCache.size) snapshotCache.clear();
  }
  function criteriaKeyFor(conn) {
    return JSON.stringify((conn.subscriptions || []).map((s) => s.criteria || {}));
  }
  function sendSnapshot(conn) {
    if (typeof conn.sendRaw !== "function") {
      safeSend(conn, snapshotFor(conn)); // probe / legacy path — object send
      return;
    }
    const key = criteriaKeyFor(conn);
    let json = snapshotCache.get(key);
    if (json === undefined) {
      json = JSON.stringify(snapshotFor(conn));
      if (snapshotCache.size >= 64) snapshotCache.clear(); // bound distinct criteria
      snapshotCache.set(key, json);
    }
    try {
      conn.sendRaw(json);
    } catch (error) {
      log.warn?.("notification snapshot send failed:", error.message);
    }
  }

  // ------------------------------------------------------------------------
  // Alerting policy (design §8). One function — the DND/focus-mode seam.
  // Default: action -> toast + OS-when-away; fyi -> toast only. Source-scoped
  // DND short-circuits both before delivery; unread state still advances.
  // Otherwise re-alert on every new activity. EXCEPTION: system-source cards
  // (health / source-degraded /
  // auth-expired / widget-stalled / fe-error / os-*) NEVER fire native OS push.
  // They are the watchdog's LOCAL fail-loud surface — a top-bar pill + a sticky
  // in-app toast that AUTO-CLEARS when the condition resolves. Native OS push is
  // not universally recallable (the osascript fallback has no group removal),
  // so a transient infra blip (the network down for a few seconds after a laptop
  // sleep/wake, with no tab focused) could strand "notifications are down"
  // alerts in Notification Center — and a flapping condition mints a fresh one
  // every sweep. OS push stays reserved for individually-meaningful product
  // notifications.
  // ------------------------------------------------------------------------
  function decideAlert(entity, { isNew, activityAdvanced }) {
    if (!isNew && !activityAdvanced) return null;
    // The watchdog is the fail-loud surface for notifier failures and process
    // hazards. Keep its system cards unsuppressible even if a future injected
    // policy is accidentally broader than the source controls.
    let policyEpoch = null;
    let policyRevision = null;
    if (entity.source !== "system") {
      try {
        const policy = getAlertPolicy(entity) || {};
        if (policy.suppressed) return null;
        if (
          typeof policy.epoch === "string" &&
          policy.epoch &&
          Number.isSafeInteger(policy.revision) &&
          policy.revision >= 0
        ) {
          policyEpoch = policy.epoch;
          policyRevision = policy.revision;
        }
      } catch (error) {
        log.warn?.("notification alert policy failed:", error?.message || error);
      }
    }
    const os = entity.source !== "system" && entity.priority === "action";
    return {
      toast: true,
      os,
      ...(policyRevision == null ? {} : { policyEpoch, policyRevision }),
    };
  }

  // Gate decideAlert with the boot-backlog rule: a reconcile that DISCOVERS an
  // item whose activity predates this server's boot is not a live event — it's
  // backlog (an agent that finished days ago, mail that was already unread). It
  // gets created/broadcast (visible in the inbox) but never toasts/buzzes. Push
  // events (agent state-machine hook, onPush, direct emit) always alert.
  // A source's backlog floor (setBacklogFloor) extends the same rule past boot:
  // what the first read after a (re)connect discovers is the account's backlog.
  function alertFor(entity, ctx) {
    if (restoring) return null;
    if (ctx.fromReconcile && entity.ts < bootTs) return null;
    if (ctx.fromReconcile && entity.ts < (backlogFloors.get(entity.source) ?? -Infinity)) return null;
    return decideAlert(entity, ctx);
  }

  function queueOsOperation(id, operation) {
    const previous = osOperationTails.get(id) || Promise.resolve();
    const current = previous.then(operation, operation);
    osOperationTails.set(id, current);
    void current.finally(() => {
      if (osOperationTails.get(id) === current) osOperationTails.delete(id);
    }).catch(() => {});
    return current;
  }

  function fireAlert(entity, alert) {
    if (!alert || !alert.os) return;
    // Never re-enter the OS path to report that the OS path itself failed —
    // that self-re-fires forever (the os-fire-failed card is 'action', would
    // OS-fire, fail again, re-report…). These meta-cards surface in-app only.
    if (entity.source === "system" && (entity.type === "os-fire-failed" || entity.type === "os-degraded")) {
      return;
    }
    // Suppress native delivery only when a focused tab can ACTUALLY show this
    // entity's toast. A focused system-only/no-toast subscriber is not a
    // recipient; treating it as one silently drops product alerts.
    if (focusedTabCanToast(entity)) return;
    const payload = {
      title: entity.title || entity.source,
      body: entity.body || "",
      deepLink: entity.deepLink || "",
      id: entity.id,
    };
    queueOsOperation(entity.id, () => {
      // A native notifier invocation can sit behind an earlier fire/recall for
      // this id. Recheck at the last responsible moment so DND confirmed while
      // it waited prevents a late OS popup. The monotonic watermark also covers
      // an enable→disable cycle; policy failures deliberately fail open.
      try {
        const policy = getAlertPolicy(entity) || {};
        if (policy.suppressed) return { ok: true, reason: "dnd" };
        if (
          typeof alert.policyEpoch === "string" &&
          alert.policyEpoch === policy.suppressedThrough?.epoch &&
          Number.isSafeInteger(alert.policyRevision) &&
          Number.isSafeInteger(policy.suppressedThrough?.revision) &&
          alert.policyRevision <= policy.suppressedThrough.revision
        ) {
          return { ok: true, reason: "dnd" };
        }
      } catch (error) {
        log.warn?.("notification alert policy recheck failed:", error?.message || error);
      }
      return osNotify(payload);
    })
      .then((result) => {
        // Title + body MUST stay byte-stable. Putting the failing command (or
        // any per-alert detail) in the body made every Slack miss look like
        // new activity: it advanced ts, resurrected a dismissed card past the
        // watermark, and left a sticky watchdog toast up for days. Last error
        // rides `raw` for diagnosis; it does not participate in the identical-
        // content guard. A later successful delivery is the recovery signal.
        if (result && result.ok === false && !result.reason) {
          reportSystem({
            type: "os-fire-failed",
            key: "os-fire-failed",
            title: "OS notification failed",
            body: "native notification could not be delivered",
            priority: "action",
            raw: {
              error: result.error || "native notification could not be delivered",
              method: result.method || null,
              id: entity.id,
            },
          });
        } else if (result && result.ok && !result.reason) {
          clearSystem("os-fire-failed");
          // macOS's fallback only: Linux's notify-send is degraded too (no
          // click-through), but terminal-notifier would not help there.
          if (result.degraded && DARWIN_FALLBACK_METHODS.has(result.method)) {
            reportSystem({
              type: "os-degraded",
              key: "os-degraded",
              title: "Install terminal-notifier for clickable alerts",
              body: "Falling back to basic notifications (no click-to-open).",
              priority: "fyi",
            });
          } else {
            clearSystem("os-degraded");
          }
        }
      })
      .catch((error) => log.warn?.("osNotify threw:", error.message));
  }

  async function removeOsAlert(id) {
    if (!id) return;
    try {
      await queueOsOperation(id, () => osRemove({ id }));
    } catch (error) {
      log.warn?.("osRemove threw:", error.message);
    }
  }

  // ------------------------------------------------------------------------
  // Ingest — apply-by-id dedupe + state transitions (design §3, §4)
  // ------------------------------------------------------------------------
  function normalizeNew(source, p) {
    const id = p.id || `${source}:${p.localId}`;
    const t = now();
    return {
      id,
      source,
      type: p.type || "generic",
      priority: p.priority === "action" ? "action" : "fyi",
      groupKey: p.groupKey || id,
      title: p.title || "",
      body: p.body || "",
      deepLink: p.deepLink || "",
      ts: Number(p.ts) || t,
      state: "unread",
      stateTimes: { createdAt: t, readAt: null, dismissedAt: null, resolvedAt: null },
      dismissWatermarkTs: null,
      dedupeKey: p.dedupeKey || id,
      expiry: p.expiry != null ? Number(p.expiry) : null,
      seq: 0,
      raw: p.raw || null,
      // Socket-shaped cards may arrive before their authoritative source read.
      // Persist the authority bit with the raw payload so an equal-timestamp
      // correction can still promote it after a server restart.
      rawAuthoritative: p.rawAuthoritative !== false,
    };
  }

  // Returns the set of entities mutated (for callers that want to know).
  function ingest(source, partials, options = {}) {
    if (!Array.isArray(partials)) partials = partials ? [partials] : [];
    const fromReconcile = Boolean(options.fromReconcile);
    const changed = [];
    for (const p of partials) {
      if (!p || (!p.id && p.localId == null)) continue;
      const id = p.id || `${source}:${p.localId}`;
      const existing = entities.get(id);
      if (!existing) {
        const entity = normalizeNew(source, p);
        entity.seq = ++globalSeq;
        entities.set(id, entity);
        applySupersede(entity);
        const alert = alertFor(entity, { isNew: true, activityAdvanced: false, fromReconcile });
        changed.push(entity);
        if (!restoring) {
          broadcastDelta(entity, { alert });
          fireAlert(entity, alert);
        }
        continue;
      }

      // Existing: merge content; decide whether activity advanced.
      const newTs = Number(p.ts) || existing.ts;
      const activityAdvanced = newTs > existing.ts;
      const exactRawActivityTs =
        typeof p.raw?.latestTs === "string" &&
        p.raw.latestTs.length > 0 &&
        p.raw.latestTs === existing.raw?.latestTs;
      const rawAuthorityPromoted =
        p.raw != null &&
        p.ts != null &&
        Number(p.ts) === existing.ts &&
        exactRawActivityTs &&
        existing.rawAuthoritative === false &&
        p.rawAuthoritative !== false;
      let mutated = false;

      if (p.type && p.type !== existing.type) {
        // a source may repurpose one id across states (agent work-complete ->
        // waiting on the same terminal); reflect the current actionable type.
        existing.type = p.type;
        mutated = true;
      }
      if (p.priority) {
        const pr = p.priority === "action" ? "action" : "fyi";
        if (pr !== existing.priority) {
          existing.priority = pr;
          mutated = true;
        }
      }
      if (p.title != null && p.title !== existing.title) {
        existing.title = p.title;
        mutated = true;
      }
      if (p.body != null && p.body !== existing.body) {
        existing.body = p.body;
        mutated = true;
      }
      if (p.deepLink != null && p.deepLink !== existing.deepLink) {
        existing.deepLink = p.deepLink;
        mutated = true;
      }
      if (p.expiry != null && Number(p.expiry) !== existing.expiry) {
        existing.expiry = Number(p.expiry);
        mutated = true;
      }
      if (activityAdvanced) {
        existing.ts = newTs;
        // raw is a fresh object every poll — adopt it only when activity
        // actually advanced (§4), or an identical re-poll storms seq/deltas/disk.
        if (p.raw != null) {
          existing.raw = p.raw;
          existing.rawAuthoritative = p.rawAuthoritative !== false;
        }
        mutated = true;
      } else if (rawAuthorityPromoted) {
        // REST enrichment for the exact Socket activity may replace provisional
        // metadata without pretending that new activity occurred. The mutation
        // is persisted and broadcast below, but deliberately carries no alert.
        existing.raw = p.raw;
        existing.rawAuthoritative = true;
        mutated = true;
      }

      if (activityAdvanced) {
        // New activity. Watermark dismiss resurfaces ONLY if the activity is
        // newer than the watermark (the Slack lesson, applied universally).
        if (existing.state === "dismissed") {
          if (existing.dismissWatermarkTs == null || newTs > existing.dismissWatermarkTs) {
            existing.state = "unread";
          }
        } else {
          // read / resolved-upstream / unread all return to unread on new activity.
          existing.state = "unread";
        }
      }

      if (mutated) {
        existing.seq = ++globalSeq;
        // Supersede fires only when the superseding entity genuinely landed
        // (new/advanced), never on an idempotent content-only refresh — else a
        // stale re-poll could resolve a sibling that legitimately reappeared.
        if (activityAdvanced) applySupersede(existing);
        const alert = !activityAdvanced
          ? null
          : alertFor(existing, { isNew: false, activityAdvanced: true, fromReconcile });
        changed.push(existing);
        if (!restoring) {
          broadcastDelta(existing, { alert });
          fireAlert(existing, alert);
        }
      }
    }
    if (changed.length) saveSoon();
    return changed;
  }

  // Supersede: when entity E lands, resolve live entities F (same groupKey)
  // whose type rule names E.type as a superseding type. Server-owned (§4).
  function applySupersede(entity) {
    for (const other of entities.values()) {
      if (other === entity) continue;
      if (other.groupKey !== entity.groupKey) continue;
      if (other.state === "resolved-upstream" || other.state === "dismissed") continue;
      const rule = typeRules.get(other.type);
      if (rule && Array.isArray(rule.supersededByTypes) && rule.supersededByTypes.includes(entity.type)) {
        resolveEntity(other, "superseded");
      }
    }
  }

  function resolveEntity(entity, reason) {
    // Recalling is intentionally idempotent: a repeated lifecycle signal may
    // be the first one to reach a still-visible native notification.
    void removeOsAlert(entity.id);
    if (entity.state === "resolved-upstream") return;
    entity.state = "resolved-upstream";
    entity.stateTimes.resolvedAt = now();
    entity.resolvedReason = reason || "upstream";
    entity.seq = ++globalSeq;
    if (!restoring) broadcastDelta(entity);
    saveSoon();
  }

  // ------------------------------------------------------------------------
  // System source — health + FE-error intake. Deduped by `key`.
  // ------------------------------------------------------------------------
  // `deepLink` (optional) is an https URL the watchdog toast/dropdown offers as
  // a fix-it link (e.g. a settings page); it is part of the card's content.
  function reportSystem({ type, key, title, body, priority = "action", raw = null, deepLink = "" }) {
    const localId = key || type || "system";
    const id = `system:${localId}`;
    const existing = entities.get(id);
    const pr = priority === "action" ? "action" : "fyi";
    // A PERSISTENT condition (re-reported every sweep with unchanged content) must
    // not look like new activity — otherwise it re-alerts (fresh OS buzz) every
    // cycle AND resurrects a user-dismissed card past its watermark. So when an
    // active card already carries identical content, do nothing. Only genuine
    // NEW content advances ts -> re-alerts / resurfaces. A resolved-upstream card
    // is allowed to resurface (the condition recurred after being cleared).
    if (
      existing &&
      existing.state !== "resolved-upstream" &&
      existing.title === (title || "") &&
      existing.body === (body || "") &&
      existing.priority === pr &&
      (existing.deepLink || "") === (deepLink || "")
    ) {
      return;
    }
    ingest("system", [
      {
        localId,
        type: type || "system",
        priority: pr,
        title,
        body,
        deepLink: deepLink || "",
        groupKey: `system:${localId}`,
        ts: now(),
        raw,
      },
    ]);
  }

  function clearSystem(key) {
    const entity = entities.get(`system:${key}`);
    if (entity && entity.state !== "resolved-upstream") resolveEntity(entity, "cleared");
  }

  // Degraded-condition debounce (anti-spam, esp. sleep/wake). Before reportSystem
  // ever mints a card, a degraded signal (a failed reconcile, health() !=
  // connected, or a stalled widget heartbeat) must:
  //   * persist for the full cfg.degradedGraceMs, AND
  //   * be failing RIGHT NOW (`tr.failing`, cleared by a healthy verdict — an
  //     already-recovered streak must not card retroactively), AND
  //   * carry >= 2 distinct failure ATTEMPTS. Connector health() is a LATCH (the
  //     last read's error, cleared only by the next successful read, and the
  //     underlying caches refresh on their own — sometimes much slower —
  //     cadence), so one transient failed fetch used to satisfy any time-based
  //     floor by simply sitting in the cache. Evidence that carries `evidenceTs`
  //     (the cache's fetch timestamp) counts a new attempt ONLY when that ts
  //     advances — a frozen latch can never promote, no matter how long it
  //     lingers. Paths without evidenceTs (reconcile throw, widget stall, test
  //     connector) count each call: there, every call IS a fresh observation.
  //   * for network-dependent evidence (`tr.networkGated`): the machine must be
  //     online at promotion time. Widget stalls are loopback-local and exempt.
  // FLAP-AWARE: a brief recovery does NOT reset the streak, otherwise a
  // chronically flapping source would be swallowed forever — a fail-loud
  // violation. The forget threshold is max(grace, minSpanMs) — a full poll cycle
  // for connector evidence — so a one-poll recovery on a slow connector (60s
  // interval > 30s grace) can't erase the streak between alternating failures.
  // Once a card is shown, the next recovery clears it promptly. In-memory only
  // (never persisted): a restart re-arms from boot.
  //
  // SLEEP-BLINDNESS (the "notifications keep degrading" treadmill, 2026-07-10):
  // all of this used to run on wall-clock time, which keeps accruing while the
  // process is suspended — two garbage observations from 2-second dark wakes 15
  // minutes apart looked like "degraded for 15 minutes sustained", and cards
  // minted DURING dark wakes. Now: sweep() detects suspension by tick gap, resets
  // unshown streaks (pre-sleep evidence is stale), and noteDegraded quarantines
  // all evidence inside the post-wake/boot settle window (cfg.wakeSettleMs).
  // The offline->online transition gets the symmetric treatment: trackers frozen
  // across an awake offline stretch (evidence gated, latch unable to clear) are
  // wiped when connectivity returns, not promoted on stale pre-outage evidence.
  const degradedTrackers = new Map(); // key -> { firstFailedAt, lastFailedAt, fields, shown, failing, attempts, lastEvidenceTs, minSpanMs, networkGated }
  const suspendGapMs = Math.max(cfg.sweepMs * 3, 15000);
  let lastSweepAt = null;
  let lastWakeAt = bootTs; // boot counts as a wake -> boot gets the settle too
  let wasOnline = true;

  function inWakeSettle() {
    return cfg.wakeSettleMs > 0 && now() - lastWakeAt < cfg.wakeSettleMs;
  }

  function maybeShowDegraded(key, tr) {
    if (tr.shown) {
      reportSystem({ type: "source-degraded", key, ...tr.fields });
      return;
    }
    // grace 0 = "no debounce at all" (the documented probe seam) — the
    // attempt floor disarms with it.
    const minAttempts = cfg.degradedGraceMs > 0 ? 2 : 1;
    if (!tr.failing || tr.attempts < minAttempts) return;
    if (now() - tr.firstFailedAt < cfg.degradedGraceMs) return;
    if (tr.networkGated && !machineIsOnline()) return;
    tr.shown = true;
    reportSystem({ type: "source-degraded", key, ...tr.fields });
  }

  function noteDegraded(key, fields, { minSpanMs = 0, evidenceTs = null, networkGated = false } = {}) {
    // Evidence produced while the machine is settling after a wake (or boot) is
    // about the machine, not the source — drop it. Recovery is never gated.
    if (inWakeSettle()) return;
    const t = now();
    let tr = degradedTrackers.get(key);
    if (!tr) {
      tr = {
        firstFailedAt: t,
        lastFailedAt: t,
        fields,
        shown: false,
        failing: true,
        attempts: 1,
        lastEvidenceTs: evidenceTs,
        minSpanMs,
        networkGated,
      };
      degradedTrackers.set(key, tr);
    } else {
      tr.fields = fields;
      tr.failing = true;
      if (minSpanMs > tr.minSpanMs) tr.minSpanMs = minSpanMs;
      if (networkGated) tr.networkGated = true;
      // lastFailedAt = the condition was OBSERVED present (stale latch included)
      // — it feeds the recovery-forget clock, which must run from when the
      // failure was last seen, not from the fetch that produced it. attempts/
      // lastEvidenceTs count REAL fetches only — they feed promotion.
      tr.lastFailedAt = t;
      if (evidenceTs != null) {
        if (tr.lastEvidenceTs == null || evidenceTs > tr.lastEvidenceTs) {
          tr.attempts += 1;
          tr.lastEvidenceTs = evidenceTs;
        }
      } else {
        tr.attempts += 1;
      }
    }
    maybeShowDegraded(key, tr);
  }

  function noteHealthy(key) {
    const tr = degradedTrackers.get(key);
    if (!tr) return;
    if (tr.shown) {
      clearSystem(key);
      degradedTrackers.delete(key);
      return;
    }
    tr.failing = false; // recovered — an armed streak must not promote while healthy
    // Forget only after recovery has held for a full poll cycle (not just the
    // grace): a slow connector's single-poll recovery (interval >= grace) must
    // not erase the streak between alternating failures — that pattern is
    // exactly the chronic flap the fail-loud invariant exists for.
    if (now() - tr.lastFailedAt >= Math.max(cfg.degradedGraceMs, tr.minSpanMs || 0)) {
      degradedTrackers.delete(key);
    }
    // else: still inside the flap window -> keep the streak so chronic flap trips
  }

  // Promote any armed-but-unshown degraded condition whose span has elapsed.
  // Run from the sweep so a reconcile-driven tracker (whose connector interval
  // may exceed the grace) surfaces on sweep cadence, not only on its next poll.
  function sweepDegradedGrace() {
    if (inWakeSettle()) return;
    for (const [key, tr] of degradedTrackers) {
      if (!tr.shown) maybeShowDegraded(key, tr);
    }
  }

  function reportFeError(payload = {}) {
    const message = String(payload.message || "frontend error").slice(0, 300);
    reportSystem({
      type: "fe-error",
      // dedupe identical messages so a tight error loop is one loud card.
      key: `fe-error:${message}`,
      title: "Frontend error",
      body: message,
      priority: "action",
      raw: payload,
    });
  }

  // ------------------------------------------------------------------------
  // Commands (idempotent) — read / dismiss / bulk (design §6)
  // ------------------------------------------------------------------------
  function subscriptionFor(widgetId) {
    for (const conn of connections.values()) {
      for (const sub of conn.subscriptions) {
        if (sub.widgetId === widgetId) return sub;
      }
    }
    return null;
  }

  async function maybePropagateUpstream(entity, command, widgetId) {
    // Policy comes from server config, NOT the FE subscription (see getWidgetPolicy).
    const policy = getWidgetPolicy(widgetId);
    const key = command === "read" ? "read" : command === "dismiss" ? "dismiss" : "bulk";
    if (!policy[key]) return; // v1 default: local-only
    const reg = connectors.get(entity.source);
    const connector = reg?.connector;
    if (!connector?.markReadUpstream) return;
    try {
      await connector.markReadUpstream(entity.id);
    } catch (error) {
      reportSystem({
        type: "upstream-write-failed",
        key: `upstream:${entity.source}`,
        title: `${entity.source}: upstream update failed`,
        body: error.message,
        priority: "action",
      });
    }
  }

  function applyState(entity, command, { dismissWatermarkTs = null } = {}) {
    const t = now();
    if (command === "read") {
      if (entity.state === "read") return false;
      entity.state = "read";
      entity.stateTimes.readAt = t;
    } else if (command === "dismiss") {
      const requestedWatermark = Number(dismissWatermarkTs);
      const watermark = Number.isFinite(requestedWatermark)
        ? Math.max(entity.ts, requestedWatermark)
        : entity.ts;
      // Idempotent, and never reduce a caller-supplied read-through watermark.
      if (
        entity.state === "dismissed" &&
        entity.dismissWatermarkTs != null &&
        entity.dismissWatermarkTs >= watermark
      ) {
        return false;
      }
      // By default the watermark is the entity activity timestamp. A trusted
      // source-specific read gesture may supply a later exact high-water so a
      // delayed intermediate poll cannot resurrect already-seen activity.
      entity.dismissWatermarkTs = watermark;
      entity.state = "dismissed";
      entity.stateTimes.dismissedAt = t;
    } else {
      return false;
    }
    entity.seq = ++globalSeq;
    return true;
  }

  async function applyCommand({ id, command, widgetId, dismissWatermarkTs = null }) {
    // Recall first, including for an idempotent or now-missing ack. The native
    // card can outlive the in-memory entity that originally fired it.
    void removeOsAlert(id);
    const entity = entities.get(id);
    if (!entity) return { ok: true, noop: true }; // idempotent (may be in history)
    const mutated = applyState(entity, command, { dismissWatermarkTs });
    if (mutated) {
      broadcastDelta(entity);
      saveSoon();
    }
    await maybePropagateUpstream(entity, command, widgetId);
    return { ok: true, state: entity.state };
  }

  async function applyBulk({ action, ids, widgetId }) {
    const command = action === "dismiss" ? "dismiss" : "read";
    const targets = Array.isArray(ids) && ids.length
      ? ids.map((id) => entities.get(id)).filter(Boolean)
      : [...entities.values()].filter((e) => connectionWidgetMatches(widgetId, e));
    for (const entity of targets) {
      void removeOsAlert(entity.id);
      const mutated = applyState(entity, command);
      if (mutated) broadcastDelta(entity);
      // bulk upstream uses the 'bulk' policy flag (checked inside, from config)
      await maybePropagateUpstream(entity, "bulk", widgetId);
    }
    if (targets.length) saveSoon();
    return { ok: true, count: targets.length };
  }

  function connectionWidgetMatches(widgetId, entity) {
    const sub = subscriptionFor(widgetId);
    return sub ? matchesCriteria(entity, sub.criteria) : false;
  }

  // ------------------------------------------------------------------------
  // Connections (one WS per tab). server.js wires the transport; we own the
  // protocol + routing + heartbeat bookkeeping.
  // ------------------------------------------------------------------------
  function policyFrame(policy) {
    if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
    return { type: "policy", policy };
  }

  function broadcastPolicy(policy) {
    const msg = policyFrame(policy);
    if (!msg) return false;
    for (const conn of connections.values()) safeSend(conn, msg);
    return true;
  }

  function attachConnection({ send, sendRaw = null, policy = null }) {
    const conn = channel.attach({
      send,
      // Optional pre-serialized send (a raw string frame). When present, the
      // snapshot cache hands it the memoized JSON string so a reconnect storm
      // does not re-stringify the whole set. Absent -> snapshots take the object
      // path via `send` (probe harnesses).
      sendRaw: typeof sendRaw === "function" ? sendRaw : null,
      subscriptions: [],
      cursor: null,
      focused: false,
      widgetSeen: new Map(), // widgetId -> { lastPing, lastUpdateTs }
    });
    safeSend(conn, {
      type: "ready",
      seq: globalSeq,
      ...(alertPolicyEpoch ? { policyEpoch: alertPolicyEpoch } : {}),
      ...(bootId ? { bootId } : {}),
    });
    // A reconnect may have missed any number of policy transitions while its
    // socket was down. Send full current truth immediately after the epoch-
    // bearing ready frame; later transitions use the same standalone frame.
    const initialPolicy = policyFrame(policy);
    if (initialPolicy) safeSend(conn, initialPolicy);
    return conn;
  }

  function detachConnection(conn) {
    channel.detach(conn);
  }

  function snapshotFor(conn) {
    const matching = [];
    for (const entity of entities.values()) {
      if (connectionMatches(conn, entity)) matching.push(entity);
    }
    return { type: "snapshot", baseSeq: globalSeq, notifications: matching };
  }

  function setSubscriptions(conn, subs) {
    conn.subscriptions = (Array.isArray(subs) ? subs : []).map((s) => ({
      widgetId: String(s.widgetId || "widget"),
      criteria: s.criteria || {},
      ackUpstreamPolicy: s.ackUpstreamPolicy || { read: false, dismiss: false, bulk: false },
      toast: s.toast !== false,
    }));
  }

  function handleConnectionMessage(conn, raw) {
    channel.handleConnectionMessage(conn, raw);
  }

  // ------------------------------------------------------------------------
  // Connectors + scheduling (design §5)
  // ------------------------------------------------------------------------
  function registerConnector(connector) {
    if (!connector?.source) throw new Error("connector requires a source");
    // A same-source re-register replaces the old timer, never leaks it (its
    // name would collide).
    connectors.get(connector.source)?.cancel?.();
    connectors.set(connector.source, {
      connector,
      intervalMs: connector.reconcileIntervalMs || 0,
      cancel: null,
      probeCursor: 0,
    });
    if (started && connector.reconcileIntervalMs) scheduleConnector(connector.source);
  }

  // A plugin that failed (plugin-core.js withdraw): its timer stops and its
  // source has no connector from here on; its entities stay as they are.
  function unregisterConnector(source) {
    const reg = connectors.get(source);
    if (!reg) return false;
    reg.cancel?.();
    connectors.delete(source);
    return true;
  }

  function registerTypeRule(type, rule) {
    typeRules.set(type, {
      sticky: rule.sticky !== false,
      expiry: Boolean(rule.expiry),
      supersededByTypes: Array.isArray(rule.supersededByTypes) ? rule.supersededByTypes : [],
    });
  }

  async function runReconcile(source) {
    const reg = connectors.get(source);
    if (!reg?.connector?.reconcile) return;
    const sourceGeneration = sourceGenerations.get(source) || 0;
    const isCurrentSourceGeneration = () =>
      (sourceGenerations.get(source) || 0) === sourceGeneration;
    try {
      const items = await reg.connector.reconcile();
      if (!isCurrentSourceGeneration()) return;
      // reconcile is DISCOVER-ONLY: add/update, never resolve omissions.
      ingest(source, items || [], { fromReconcile: true });
      noteHealthy(`degraded:${source}`);
    } catch (error) {
      if (!isCurrentSourceGeneration()) return;
      // Fail open — keep prior entities, surface the degradation (after the
      // grace), resolve nothing. Offline machine -> the failure is about the
      // machine, not the source: hold the evidence (recovery is never gated).
      if (!machineIsOnline()) return;
      noteDegraded(
        `degraded:${source}`,
        {
          title: `${source} source degraded`,
          body: error.message || "reconcile failed",
          priority: "action",
        },
        // Each throw IS a fresh attempt (no evidenceTs needed); minSpanMs sizes
        // the recovery-forget window to the connector's poll cycle.
        { minSpanMs: reg.intervalMs ? reg.intervalMs + 15000 : 0, networkGated: true },
      );
    }
  }

  function scheduleConnector(source) {
    const reg = connectors.get(source);
    if (!reg || !reg.intervalMs) return;
    reg.cancel?.();
    // A block body: the reconcile's promise is dropped as before, so a throw
    // outside its try stays an unhandled rejection (the error policy logs it).
    reg.cancel = every(`notifications.reconcile.${source}`, reg.intervalMs, () => {
      runReconcile(source);
    });
  }

  // Trigger an early reconcile (the onPush latency-sugar nudge).
  function bump(source) {
    runReconcile(source);
  }

  // probe round-robin: confirm whether store-held items omitted by the last
  // reconcile are still unread upstream. fail-open; cap per cycle.
  async function runProbe(source) {
    const reg = connectors.get(source);
    if (!reg?.connector?.probe) return;
    const held = [...entities.values()].filter(
      (e) => e.source === source && (e.state === "unread" || e.state === "read"),
    );
    if (!held.length) return;
    const start = reg.probeCursor % held.length;
    const slice = [];
    for (let i = 0; i < Math.min(cfg.probeCap, held.length); i += 1) {
      slice.push(held[(start + i) % held.length]);
    }
    reg.probeCursor = (start + slice.length) % held.length;
    if (slice.length === cfg.probeCap && held.length > cfg.probeCap) {
      log.info?.(`notification probe(${source}) capped at ${cfg.probeCap}/${held.length}`);
    }
    // Snapshot each target's seq BEFORE the await. A 'read' verdict reflects the
    // upstream state at launch; if a concurrent ingest advances the entity during
    // the await (new message arrived, resurface…), the verdict is stale — KEEP it
    // (fail-open) rather than resolving away brand-new unread activity.
    const launchSeq = new Map(slice.map((e) => [e.id, e.seq]));
    try {
      const verdicts = await reg.connector.probe(slice.map((e) => e.id));
      if (!verdicts) return;
      for (const entity of slice) {
        const verdict = verdicts.get ? verdicts.get(entity.id) : verdicts[entity.id];
        if (verdict === "read" && entity.seq === launchSeq.get(entity.id)) {
          resolveEntity(entity, "read-upstream"); // ONLY 'read' on an unchanged entity resolves
        }
        // 'unread' / 'unknown' / undefined / advanced-during-probe -> KEEP (fail-open)
      }
    } catch {
      // probe error never resolves anything
    }
  }

  // ------------------------------------------------------------------------
  // Sweep — expiry / eviction / widget-stall / connection-stale / health
  // ------------------------------------------------------------------------
  function evictToHistory(entity) {
    entities.delete(entity.id);
    history.unshift(entity);
    if (history.length > cfg.historyMax) history.length = cfg.historyMax;
    broadcastDelta(entity, { removed: true });
    // Persist the move: the entity now lives only in HISTORY, so a restart before
    // the next unrelated save would otherwise lose it (or resurrect the pre-evict
    // LIVE copy). Covers both eviction loops in sweep() (retention + live-cap).
    saveSoon();
  }

  // Per-source live cap (cfg.sourceLiveMax): keep the newest-by-ts entities of a
  // capped source, evict the oldest overflow to history. `limit` bounds evictions
  // per call so the one-time backlog drain (thousands of accumulated Gmail cards)
  // cannot freeze the loop in a single sweep. Dismissed entities are never evicted
  // (their watermark must outlive the activity, exactly as the global live-cap
  // eviction protects them).
  function applySourceCaps({ limit = Infinity } = {}) {
    const caps = cfg.sourceLiveMax;
    if (!caps || typeof caps !== "object") return;
    let budget = limit;
    for (const [source, max] of Object.entries(caps)) {
      if (budget <= 0) break;
      if (!(Number.isFinite(max) && max >= 0)) continue;
      const live = [];
      for (const e of entities.values()) {
        if (e.source === source && e.state !== "dismissed") live.push(e);
      }
      if (live.length <= max) continue;
      live.sort((a, b) => (a.ts || 0) - (b.ts || 0)); // oldest first
      let over = live.length - max;
      for (const entity of live) {
        if (over <= 0 || budget <= 0) break;
        evictToHistory(entity);
        over -= 1;
        budget -= 1;
      }
    }
  }

  function sweep() {
    const t = now();
    // Suspension detection: this sweep runs on a cfg.sweepMs interval, so a tick
    // gap far past the cadence means the process was suspended (laptop sleep /
    // dark wake) — timers don't tick while the OS holds the process. On wake:
    // open the settle window (evidence quarantine) and drop unshown streaks —
    // wall-clock accrued across sleep is not persistence, and pre-sleep evidence
    // is stale. Shown cards stay (they clear via noteHealthy on real recovery).
    // Disarmed when cfg.wakeSettleMs is 0 (probe seam / kill switch).
    if (lastSweepAt != null && cfg.wakeSettleMs > 0 && t - lastSweepAt > suspendGapMs) {
      lastWakeAt = t;
      for (const [key, tr] of degradedTrackers) {
        if (!tr.shown) degradedTrackers.delete(key);
      }
    }
    lastSweepAt = t;
    // Offline->online is the awake analog of a wake: network trackers sat frozen
    // through the outage (evidence gated, the health latch unable to clear), so
    // their pre-outage evidence is stale — wipe them rather than letting the
    // first post-reconnect sweep promote on wall-clock accrued while offline.
    // Local (non-networkGated) trackers kept receiving evidence and stand.
    const online = machineIsOnline();
    if (online && !wasOnline) {
      for (const [key, tr] of degradedTrackers) {
        if (!tr.shown && tr.networkGated) degradedTrackers.delete(key);
      }
    }
    wasOnline = online;
    // expiry (type-rule driven): entities past expiry resolve even un-acked.
    for (const entity of entities.values()) {
      if (entity.state === "resolved-upstream" || entity.state === "dismissed") continue;
      const rule = typeRules.get(entity.type);
      if (rule?.expiry && entity.expiry != null && entity.expiry <= t) {
        resolveEntity(entity, "expired");
      }
    }
    // eviction: resolved-upstream entities past retention -> history. Dismissed
    // entities are NEVER evicted (their watermark must outlive the activity, or
    // a stale re-ingest would resurface a permanently-cleared item).
    const toEvict = [];
    for (const entity of entities.values()) {
      if (entity.state === "resolved-upstream") {
        const at = entity.stateTimes.resolvedAt || 0;
        if (t - at > cfg.resolvedRetentionMs) toEvict.push(entity);
      }
    }
    for (const entity of toEvict) evictToHistory(entity);

    // per-source cap: steady-state pruning as new items push a capped source
    // past its cap (the initial backlog was drained at restore). Bounded per
    // sweep so a large residual can never freeze one tick.
    applySourceCaps({ limit: cfg.sourceCapEvictPerSweep });

    // history age pruning
    const ageFloor = t - cfg.historyMaxAgeMs;
    if (history.length) {
      const before = history.length;
      history = history.filter((e) => (e.stateTimes?.resolvedAt || e.stateTimes?.dismissedAt || e.ts || 0) >= ageFloor);
      if (history.length !== before) saveSoon();
    }

    // live cap pressure (extreme): evict oldest non-dismissed, logged.
    if (entities.size > cfg.liveMax) {
      const sorted = [...entities.values()]
        .filter((e) => e.state !== "dismissed")
        .sort((a, b) => (a.ts || 0) - (b.ts || 0));
      let over = entities.size - cfg.liveMax;
      for (const entity of sorted) {
        if (over <= 0) break;
        log.warn?.(`notification live cap hit; evicting ${entity.id}`);
        evictToHistory(entity);
        over -= 1;
      }
    }

    // per-widget silent-stall detection (design §7/§9), AGGREGATED across all
    // tabs: a widget is stalled only if the freshest last-update across every
    // connection subscribing it is stale. Per-connection decisions would flap
    // set/clear within one sweep on the common multi-tab setup (one fresh, one
    // stale) depending on Map iteration order.
    const widgetFreshest = new Map(); // widgetId -> max lastUpdateTs across conns
    for (const conn of connections.values()) {
      for (const sub of conn.subscriptions) {
        const seen = conn.widgetSeen.get(sub.widgetId);
        if (!seen) continue;
        const prev = widgetFreshest.get(sub.widgetId);
        if (prev == null || seen.lastUpdateTs > prev) widgetFreshest.set(sub.widgetId, seen.lastUpdateTs);
      }
    }
    for (const [widgetId, freshest] of widgetFreshest) {
      const key = `widget-stalled:${widgetId}`;
      if (t - freshest > cfg.widgetStallMs) {
        // Route through the same flap-aware grace as source-degraded. A tab whose
        // heartbeat froze on a laptop sleep/wake — or a long-backgrounded tab whose
        // timers Chrome throttled below the 20s ping cadence — goes stale, then
        // resumes seconds later. Firing immediately (as before) false-alarmed
        // "<widget> stopped updating" on every wake; with the grace, only a stall
        // sustained past cfg.degradedGraceMs surfaces a card. Flap-aware so a
        // chronically wedged widget still trips; in-memory so a restart re-arms.
        noteDegraded(key, {
          type: "widget-stalled",
          title: `${widgetId} stopped updating`,
          body: "A notification widget appears stalled (channel alive, no updates).",
          priority: "action",
        });
      } else {
        noteHealthy(key);
      }
    }

    // stale connections — drop sockets that went silent (half-open).
    for (const conn of [...connections.values()]) {
      if (t - conn.lastSeen > cfg.connectionStaleMs) {
        try {
          conn.send({ type: "stale-close" });
        } catch {
          /* ignore */
        }
        connections.delete(conn.id);
      }
    }

    // connector health + probe pass
    for (const [source, reg] of connectors) {
      if (reg.connector.health) {
        try {
          const health = reg.connector.health();
          const stateName = health?.state || "connected";
          if (stateName !== "connected") {
            // health() is a LATCH (last read's error, cleared only by the next
            // successful read) — while the machine is offline no read can
            // succeed, so the verdict says nothing about the source. Hold it.
            if (machineIsOnline()) {
              noteDegraded(
                `health:${source}`,
                {
                  title: `${source}: ${stateName}`,
                  body: health?.detail || "",
                  priority: stateName === "auth-expired" ? "action" : "fyi",
                },
                {
                  minSpanMs: reg.intervalMs ? reg.intervalMs + 15000 : 0,
                  // checkedAt = when the underlying fetch actually ran (the
                  // cache's stamp): a re-served stale error is NOT a new attempt.
                  evidenceTs: Number.isFinite(health?.checkedAt) ? health.checkedAt : null,
                  networkGated: true,
                },
              );
            }
          } else {
            noteHealthy(`health:${source}`);
          }
        } catch {
          /* health check best-effort */
        }
      }
      if (reg.connector.probe) runProbe(source);
    }

    // surface any degraded condition whose grace has now elapsed
    sweepDegradedGrace();
  }

  // ------------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------------
  function start() {
    if (started) return;
    started = true;
    for (const source of connectors.keys()) scheduleConnector(source);
    cancelSweep = every("notifications.sweep", cfg.sweepMs, sweep);
    cancelHeartbeat = every("notifications.heartbeat", cfg.heartbeatMs, () => {
      for (const conn of connections.values()) {
        // ws-level keepalive is attachStoreChannel's (ws-channel.js); this is
        // the app-level nudge that also lets idle clients prove liveness.
        safeSend(conn, { type: "heartbeat", seq: globalSeq, t: now() });
      }
    });
    // an initial reconcile for any timer-driven connector
    for (const [source, reg] of connectors) {
      if (reg.intervalMs) runReconcile(source);
    }
  }

  function shutdown() {
    saver.flush();
    // No-ops once the registry's stopAll cleared them; the fallback's own clear.
    cancelSweep?.();
    cancelSweep = null;
    cancelHeartbeat?.();
    cancelHeartbeat = null;
    for (const reg of connectors.values()) {
      reg.cancel?.();
      reg.cancel = null;
    }
    for (const conn of connections.values()) {
      try {
        conn.send({ type: "shutdown", ...(bootId ? { bootId } : {}) });
      } catch {
        /* ignore */
      }
    }
    connections.clear();
  }

  // load persisted state immediately (silent — no alerts)
  restore();

  return {
    // lifecycle
    start,
    shutdown,
    restore,
    // Crash-durable persistence boundary (parity with task-store; the Slack wake
    // path will want it): cancel the debounce, save now, re-arm on failure.
    flush: saver.flush,
    // Settles once the native fire/recall operations queued right now finish
    // (server shutdown: terminal-notifier children die with launchd's
    // process-group reap). The caller bounds the wait.
    pendingOsOperations: () => Promise.allSettled([...osOperationTails.values()]),
    // ingest / sources
    ingest,
    bump,
    registerConnector,
    unregisterConnector,
    hasConnector: (source) => connectors.has(source),
    registerTypeRule,
    hasTypeRule: (type) => typeRules.has(type),
    reportSystem,
    clearSystem,
    reportFeError,
    // resolve a sticky entity on a lifecycle event the connector observes
    // (e.g. an agent's completion is stale once the agent starts a new turn).
    resolve: (id, reason) => {
      const entity = entities.get(id);
      if (entity) resolveEntity(entity, reason || "cleared");
    },
    // Remove an entity whose source identity/namespace changed. Broadcast a
    // terminal resolution to current clients first, then forget the canonical
    // record so the new owner can legitimately birth the same source-local id
    // even when its activity timestamp is identical.
    forget: (id, reason) => {
      const entity = entities.get(id);
      if (!entity) return false;
      resolveEntity(entity, reason || "forgotten");
      entities.delete(id);
      // resolveEntity broadcasts (invalidating the snapshot cache) EXCEPT when the
      // entity was already resolved-upstream and it early-returned; invalidate here
      // so a reconnect can never be served a cached snapshot still holding the now
      // deleted record.
      invalidateSnapshotCache();
      saveSoon();
      return true;
    },
    // Identity-scoped sources may reuse the same local ids for a different
    // viewer. Forget both the live namespace and its archive so neither a
    // dedupe tombstone nor `/history` can expose the previous viewer's data.
    forgetSource: (source, reason) => {
      // Invalidate work launched under the old identity even when there are no
      // live/history records to delete: its awaited reconcile may still be the
      // only thing capable of repopulating the just-forgotten namespace.
      sourceGenerations.set(source, (sourceGenerations.get(source) || 0) + 1);
      let live = 0;
      for (const entity of [...entities.values()]) {
        if (entity.source !== source) continue;
        resolveEntity(entity, reason || "source-forgotten");
        entities.delete(entity.id);
        live += 1;
      }
      const before = history.length;
      history = history.filter((entity) => entity.source !== source);
      const archived = before - history.length;
      // A forgotten source's records must not survive in a cached snapshot handed
      // to a reconnecting tab (identity-scoped sources reuse local ids across
      // viewers) — invalidate even for the resolved-upstream early-return path.
      if (live) invalidateSnapshotCache();
      if (live || archived) saveSoon();
      return { live, history: archived };
    },
    // Disconnect (POST /api/integrations/:id/disconnect): drop every live and
    // archived record of `source` (one name, or a list: Google is gmail + gcal)
    // with NO tombstone (unlike forgetSource there is no per-entity resolution
    // delta: a removed card is not "resolved", it never existed for this
    // install), persist now, and hand every tab ONE fresh snapshot (the FE
    // transport replaces its whole set on a snapshot frame). The generation
    // fence drops an in-flight reconcile of the old credential, and the
    // source's health streaks and their degraded cards go with it.
    // `persisted` is true only once both files no longer hold them: a failed
    // write (the saver retries it) or a newer version's files (read-only:
    // `readOnlyNewer`, never written) leave the records on disk.
    purgeSource: (source) => {
      const sources = new Set((Array.isArray(source) ? source : [source]).filter(Boolean));
      for (const name of sources) sourceGenerations.set(name, (sourceGenerations.get(name) || 0) + 1);
      let live = 0;
      for (const entity of [...entities.values()]) {
        if (!sources.has(entity.source)) continue;
        void removeOsAlert(entity.id);
        entities.delete(entity.id);
        live += 1;
      }
      const before = history.length;
      history = history.filter((entity) => !sources.has(entity.source));
      const archived = before - history.length;
      for (const name of sources) {
        for (const key of [`degraded:${name}`, `health:${name}`]) {
          degradedTrackers.delete(key);
          clearSystem(key);
        }
      }
      globalSeq += 1; // the snapshot's baseSeq moves past every purged record
      invalidateSnapshotCache();
      const { ok } = saver.flush();
      for (const conn of connections.values()) sendSnapshot(conn);
      return { live, history: archived, persisted: ok && !readOnlyNewer, readOnlyNewer };
    },
    setBacklogFloor: (source, ts) => {
      const floor = Number(ts);
      if (!source || !Number.isFinite(floor)) return false;
      backlogFloors.set(String(source), floor);
      return true;
    },
    // commands
    applyCommand,
    applyBulk,
    // connections
    attachConnection,
    broadcastPolicy,
    detachConnection,
    handleConnectionMessage,
    // introspection (HTTP fallback / tests)
    list: (criteria) => [...entities.values()].filter((e) => matchesCriteria(e, criteria)),
    get: (id) => entities.get(id) || null,
    historyList: () => [...history],
    // A connector's current health() verdict ({state, detail?, checkedAt?}),
    // or null (no such connector, none declared, or it threw). health() is the
    // watchdog's latch over the last read, so this never fetches upstream
    // (GET /api/settings/status, 2.9a).
    connectorHealth: (source) => {
      const reg = connectors.get(source);
      try {
        return reg?.connector.health?.() ?? null;
      } catch {
        return null;
      }
    },
    stats: () => ({
      entities: entities.size,
      history: history.length,
      connections: connections.size,
      connectors: connectors.size,
      globalSeq,
    }),
    // testing seam
    _sweep: sweep,
    _focusedTabCanToast: focusedTabCanToast,
    // saver is closure-internal; expose its pending state so a probe can pin the
    // retry-on-failure behavior without reaching into the debounce timer.
    _saverPending: () => saver.pending,
  };
}
