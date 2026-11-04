// Unit probe for notification-store persistence parity: HISTORY-first save
// order, evictToHistory schedules a save, the debounced saver retries a failed
// write, flush() is a synchronous boundary, and
// both files are 0o600. Also the Disconnect pair (phase 2 increment 2.7):
// purgeSource drops one source's live and archived records with no tombstone,
// persists at once and sends every connection one snapshot, other sources
// untouched, and answers persisted:false when the records stayed on disk (a
// failed write, a newer version's read-only file); setBacklogFloor silences a reconcile's discoveries older than
// the floor, for that source only, while a push and a newer item still alert.
// And the store's intervals (5.26): the every() timers' names, periods, unref
// and order, and the cancels of a re-register, unregister and shutdown.
// Pure — constructs the store directly with an injected clock (like
// probe-notif-dnd.mjs), no server boot.
import fsSync from "node:fs";
import path from "node:path";
import { createNotificationStore } from "../notification-store.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const readJson = (f) => {
  try {
    return JSON.parse(fsSync.readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

async function main() {
  // --- restore() tightens pre-existing 0o644 files to 0o600 ------------------
  const seededDir = tmpDir("notif-seed");
  const seededLive = path.join(seededDir, "notifications.json");
  const seededHist = path.join(seededDir, "notifications-history.json");
  fsSync.writeFileSync(seededLive, '{"version":1,"globalSeq":0,"entities":[]}\n', { mode: 0o644 });
  fsSync.writeFileSync(seededHist, '{"version":1,"history":[]}\n', { mode: 0o644 });
  fsSync.chmodSync(seededLive, 0o644); // defeat umask so the precondition is real
  fsSync.chmodSync(seededHist, 0o644);
  const seededStore = createNotificationStore({ stateDir: seededDir, now: () => 1 });
  check("restore tightened a pre-existing notifications.json to 0o600", (fsSync.statSync(seededLive).mode & 0o777) === 0o600);
  check("restore tightened a pre-existing notifications-history.json to 0o600", (fsSync.statSync(seededHist).mode & 0o777) === 0o600);
  seededStore.shutdown();
  fsSync.rmSync(seededDir, { recursive: true, force: true });

  const dir = tmpDir("notif-persist");
  let clock = 1000;
  const store = createNotificationStore({
    stateDir: dir,
    now: () => clock,
    config: { resolvedRetentionMs: 1, saveDebounceMs: 5 },
  });
  const LIVE = path.join(dir, "notifications.json");
  const HIST = path.join(dir, "notifications-history.json");

  try {
    // --- evict-to-history schedules a save; history persists, live loses it ----
    store.ingest("test", [{ localId: "e1", priority: "action", ts: clock }]);
    store.resolve("test:e1", "done"); // -> resolved-upstream, resolvedAt = clock
    clock += 1000; // age past resolvedRetentionMs (1ms)
    store._sweep(); // evicts resolved-upstream -> evictToHistory -> saveSoon
    await sleep(40); // > saveDebounceMs

    const live1 = readJson(LIVE);
    const hist1 = readJson(HIST);
    check(
      "evicted entity landed in notifications-history.json (evictToHistory saved)",
      (hist1?.history || []).some((e) => e.id === "test:e1"),
      JSON.stringify((hist1?.history || []).map((e) => e.id)),
    );
    check(
      "evicted entity is NOT in notifications.json",
      !(live1?.entities || []).some((e) => e.id === "test:e1"),
    );
    check("notifications.json is 0o600", (fsSync.statSync(LIVE).mode & 0o777) === 0o600);
    check("notifications-history.json is 0o600", (fsSync.statSync(HIST).mode & 0o777) === 0o600);

    // --- HISTORY written before LIVE (mtime order after a fresh save) ----------
    // Force a save with the state dir writable and both files freshly rewritten,
    // then assert HISTORY's mtime is <= LIVE's (history is written first).
    fsSync.rmSync(LIVE, { force: true });
    fsSync.rmSync(HIST, { force: true });
    store.flush();
    check(
      "save writes HISTORY before LIVE",
      fsSync.statSync(HIST).mtimeMs <= fsSync.statSync(LIVE).mtimeMs,
    );

    // --- a failed save re-arms; it lands once the dir is writable again --------
    const liveBefore = fsSync.readFileSync(LIVE, "utf8");
    fsSync.chmodSync(dir, 0o500); // no create -> the tmp write fails
    store.ingest("test", [{ localId: "e2", priority: "action", ts: clock }]); // schedules saveSoon
    await sleep(40); // debounce fires, save fails, re-arms
    check(
      "save could not land while the state dir was read-only",
      fsSync.readFileSync(LIVE, "utf8") === liveBefore,
    );
    check("the saver re-armed after a failed save", store._saverPending() === true);
    const failFlush = store.flush();
    check("flush() reports { ok:false } while the write cannot land", failFlush.ok === false);

    fsSync.chmodSync(dir, 0o700);
    await sleep(40); // the re-armed timer now succeeds
    check(
      "the save lands once the state dir is writable again",
      (readJson(LIVE)?.entities || []).some((e) => e.id === "test:e2"),
    );
    check("flush() reports { ok:true } when the write succeeds", store.flush().ok === true);
    check("no save pending after a successful flush", store._saverPending() === false);

    // --- purgeSource: one source's records go whole, one snapshot, persisted ----
    const messages = [];
    const conn = store.attachConnection({ send: (message) => messages.push(structuredClone(message)) });
    store.handleConnectionMessage(conn, { type: "hello", focused: false, subscriptions: [{ widgetId: "all", criteria: {} }] });
    store.ingest("fixture-a", [
      { localId: "a1", priority: "action", ts: clock },
      { localId: "a2", priority: "fyi", ts: clock },
    ]);
    store.ingest("fixture-b", [{ localId: "b1", priority: "action", ts: clock }]);
    store.resolve("fixture-a:a2", "done");
    clock += 1000;
    store._sweep(); // a2 -> history
    store.flush();
    check("fixture: an archived fixture-a record is in history",
      store.historyList().some((e) => e.id === "fixture-a:a2"));
    const before = messages.length;
    const purged = store.purgeSource("fixture-a");
    const after = messages.slice(before);
    const snapshots = after.filter((m) => m.type === "snapshot");
    check("purgeSource reports the live and archived records it dropped",
      purged.live === 1 && purged.history === 1 && purged.persisted === true, JSON.stringify(purged));
    check("purgeSource sends the connection exactly one snapshot and no per-card delta",
      snapshots.length === 1 && !after.some((m) => m.type === "delta" && m.notification?.source === "fixture-a"),
      JSON.stringify(after.map((m) => m.type)));
    check("the snapshot holds no purged card and keeps the other source's",
      !snapshots[0]?.notifications.some((n) => n.source === "fixture-a") &&
        snapshots[0]?.notifications.some((n) => n.id === "fixture-b:b1"));
    check("no live or archived fixture-a record remains (no tombstone)",
      !store.list({ source: "fixture-a" }).length && !store.historyList().some((e) => e.source === "fixture-a"));
    check("purgeSource persisted at once: neither file holds a fixture-a record",
      !(readJson(LIVE)?.entities || []).some((e) => e.source === "fixture-a") &&
        !(readJson(HIST)?.history || []).some((e) => e.source === "fixture-a") &&
        (readJson(LIVE)?.entities || []).some((e) => e.id === "fixture-b:b1"));
    check("the other source is untouched", store.get("fixture-b:b1")?.state === "unread");
    store.ingest("fixture-a", [{ localId: "a1", priority: "action", ts: clock }]);
    check("the purged source can birth the same local id again (no tombstone)",
      store.get("fixture-a:a1")?.state === "unread");

    // --- setBacklogFloor: a reconcile older than the floor is silent ---------
    // A reconcile (connector) discovers; ts > bootTs throughout (the store was
    // built at clock 1000), so only the floor can silence a discovery.
    const alerts = () => messages.filter((m) => m.type === "delta" && m.alert).map((m) => m.notification.id);
    let reconcileItems = [];
    store.registerConnector({ source: "fixture-c", reconcile: async () => reconcileItems });
    store.registerConnector({ source: "fixture-d", reconcile: async () => reconcileItems.map((item) => ({ ...item })) });
    clock += 1000;
    const floorAt = clock;
    check("setBacklogFloor takes a source and a finite ts", store.setBacklogFloor("fixture-c", floorAt) === true &&
      store.setBacklogFloor("fixture-c", Number.NaN) === false && store.setBacklogFloor("", floorAt) === false);
    reconcileItems = [
      { localId: "old", priority: "action", ts: floorAt - 500 },
      { localId: "new", priority: "action", ts: floorAt + 500 },
    ];
    store.bump("fixture-c");
    store.bump("fixture-d");
    await sleep(30);
    const fired = alerts();
    check("a reconcile's discovery older than the floor raises no alert", store.get("fixture-c:old") && !fired.includes("fixture-c:old"),
      JSON.stringify(fired));
    check("a discovery newer than the floor alerts", fired.includes("fixture-c:new"), JSON.stringify(fired));
    check("the floor is per source: another source's same-ts discovery alerts", fired.includes("fixture-d:old"), JSON.stringify(fired));
    store.ingest("fixture-c", [{ localId: "pushed", priority: "action", ts: floorAt - 500 }]);
    check("a push (not a reconcile) older than the floor still alerts", alerts().includes("fixture-c:pushed"));
    const listMark = messages.length;
    const both = store.purgeSource(["fixture-c", "fixture-d"]);
    check("purgeSource of a source list drops both with ONE snapshot",
      both.live === 5 && !store.list({ source: ["fixture-c", "fixture-d"] }).length &&
        messages.slice(listMark).filter((m) => m.type === "snapshot").length === 1 &&
        store.get("fixture-b:b1")?.state === "unread",
      JSON.stringify(both));

    // --- purgeSource says when its records stayed on disk ----------------------
    // A write that cannot land: persisted:false (the route lists the source as
    // kept), and the saver's retry writes the purge once the dir is writable.
    store.ingest("fixture-e", [{ localId: "e1", priority: "fyi", ts: clock }]);
    store.flush();
    fsSync.chmodSync(dir, 0o500);
    const blocked = store.purgeSource("fixture-e");
    check("purgeSource reports persisted:false while its write cannot land",
      blocked.live === 1 && blocked.persisted === false && blocked.readOnlyNewer === false &&
        (readJson(LIVE)?.entities || []).some((e) => e.source === "fixture-e"),
      JSON.stringify(blocked));
    fsSync.chmodSync(dir, 0o700);
    await sleep(40);
    check("the retried save then drops it from disk",
      !(readJson(LIVE)?.entities || []).some((e) => e.source === "fixture-e"));
    store.detachConnection(conn);
  } finally {
    try {
      fsSync.chmodSync(dir, 0o700);
    } catch {
      /* ignore */
    }
    store.shutdown();
    fsSync.rmSync(dir, { recursive: true, force: true });
  }

  // --- purgeSource over a newer version's files: memory only, never written ---
  // The store serves a newer notifications.json read-only, so the purge cannot
  // reach the disk: persisted:false with readOnlyNewer, the file byte-identical,
  // and a store loaded after it still has the card (the route says "kept").
  const newerDir = tmpDir("notif-newer");
  try {
    const quiet = { log() {}, info() {}, warn() {}, error() {} };
    const card = (id, source) => ({
      id, source, type: "generic", priority: "fyi", groupKey: id, title: id, body: "", deepLink: "", ts: 5,
      state: "unread", stateTimes: { createdAt: 5 }, dedupeKey: id, seq: 1,
    });
    const newerLive = path.join(newerDir, "notifications.json");
    fsSync.writeFileSync(newerLive, `${JSON.stringify({
      version: 99, globalSeq: 3, entities: [card("fixture-a:n1", "fixture-a"), card("fixture-b:n2", "fixture-b")],
    })}\n`);
    const before = fsSync.readFileSync(newerLive, "utf8");
    const newer = createNotificationStore({ stateDir: newerDir, now: () => 2000, logger: quiet });
    const result = newer.purgeSource("fixture-a");
    check("purgeSource over a newer version's file drops the card from memory and reports persisted:false, readOnlyNewer",
      result.live === 1 && result.persisted === false && result.readOnlyNewer === true &&
        !newer.list({ source: "fixture-a" }).length && newer.get("fixture-b:n2"),
      JSON.stringify(result));
    check("the newer version's file is byte-identical", fsSync.readFileSync(newerLive, "utf8") === before);
    newer.shutdown();
    const again = createNotificationStore({ stateDir: newerDir, now: () => 2000, logger: quiet });
    check("a store loaded after it still has the card (it stayed on disk)", Boolean(again.get("fixture-a:n1")));
    again.shutdown();
  } finally {
    fsSync.rmSync(newerDir, { recursive: true, force: true });
  }

  // --- the store's intervals (5.26): named every() timers, cancelled --------
  // A recording every() that refuses a live duplicate name, as the lifecycle
  // registry does: start() registers each connector's reconcile, then the
  // sweep, then the heartbeat, at today's periods and unref'd (no options);
  // a connector added after start gets its own, a same-source re-register
  // replaces it, unregister and shutdown cancel.
  const timerDir = tmpDir("notif-timers");
  try {
    const live = new Map();
    const registered = [];
    const every = (name, ms, fn, options) => {
      if (live.has(name)) throw new Error(`timer ${name} is already registered`);
      const entry = { ms, fn };
      live.set(name, entry);
      registered.push([name, ms, options?.unref !== false]);
      return () => {
        if (live.get(name) === entry) live.delete(name);
      };
    };
    let reconciles = 0;
    const timed = createNotificationStore({ stateDir: timerDir, now: () => 3000, every });
    timed.registerConnector({ source: "fixture-a", reconcileIntervalMs: 30000, reconcile: async () => { reconciles += 1; return []; } });
    timed.registerConnector({ source: "fixture-b", reconcile: async () => [] }); // no interval: no timer
    check("nothing is registered before start()", registered.length === 0, JSON.stringify(registered));
    timed.start();
    check("start(): reconcile.<source>, then sweep, then heartbeat, at their periods, unref'd",
      JSON.stringify(registered) === JSON.stringify([
        ["notifications.reconcile.fixture-a", 30000, true],
        ["notifications.sweep", 5000, true],
        ["notifications.heartbeat", 15000, true],
      ]), JSON.stringify(registered));
    const frames = [];
    timed.attachConnection({ send: (msg) => frames.push(msg) });
    const before = reconciles;
    const tick = live.get("notifications.reconcile.fixture-a").fn();
    await sleep(5);
    check("a reconcile tick runs the connector and hands every() nothing (its promise stays dropped)",
      tick === undefined && reconciles === before + 1, JSON.stringify({ tick, before, reconciles }));
    live.get("notifications.heartbeat").fn();
    check("a heartbeat tick sends each connection a heartbeat", frames.some((msg) => msg.type === "heartbeat"),
      JSON.stringify(frames.map((msg) => msg.type)));
    timed.registerConnector({ source: "fixture-c", reconcileIntervalMs: 15000, reconcile: async () => [] });
    check("a connector registered after start() gets its own timer at its period",
      live.get("notifications.reconcile.fixture-c")?.ms === 15000, JSON.stringify([...live.keys()]));
    let replaced = true;
    try {
      timed.registerConnector({ source: "fixture-c", reconcileIntervalMs: 60000, reconcile: async () => [] });
    } catch {
      replaced = false;
    }
    check("a same-source re-register replaces its timer (never a duplicate name)",
      replaced && live.get("notifications.reconcile.fixture-c")?.ms === 60000, JSON.stringify([...live.keys()]));
    timed.unregisterConnector("fixture-c");
    check("unregisterConnector cancels its timer", !live.has("notifications.reconcile.fixture-c"), JSON.stringify([...live.keys()]));
    timed.shutdown();
    check("shutdown() cancels the sweep, the heartbeat and every reconcile", live.size === 0, JSON.stringify([...live.keys()]));
    // Without every (a probe's store): intervalEvery's unref'd setInterval, which
    // shutdown clears (a ref'd one would hold this probe open).
    const bare = createNotificationStore({ stateDir: timerDir, now: () => 3000 });
    bare.registerConnector({ source: "fixture-a", reconcileIntervalMs: 30000, reconcile: async () => [] });
    bare.start();
    bare.shutdown();
    check("a store built without every() starts and shuts down on bare intervals without throwing", true);
  } finally {
    fsSync.rmSync(timerDir, { recursive: true, force: true });
  }
  finish("notif-store-persist");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
