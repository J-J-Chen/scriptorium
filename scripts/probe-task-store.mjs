// Probe: the WAKE task store + cool-lane surfacing engine (docs/designs/TASKS-DESIGN.md §1-14).
//
// Unit-level — the store is a pure module with injected side effects, so this
// boots NO server: a fake clock + a fake activity-cursor map drive it directly.
// Each section pins a load-bearing invariant AND the specific rot-holes the
// 2026-07-10 adversarial critique flagged (B1 nudge-NaN, B2 drip smolder-burn,
// B3 drop void, M1-M10, m1-m4).
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalTaskSourceRef,
  createTaskStore,
  evaluateReturn,
  hotFloorDecision,
  taskSourceRefKey,
} from "../task-store.js";
import { nextAgentActivityTimestampMs } from "../agent-activity-lib.js";
import { stateProblemCard } from "../state-files.js";
import { check, finish, sleep } from "./probe-lib.mjs";

const DAY = 24 * 60 * 60 * 1000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(__dirname, "..", ".probe-task-tmp");
fsSync.rmSync(TMP_ROOT, { recursive: true, force: true });

let dirSeq = 0;
// Build an isolated store with a controllable clock + activity map.
function mk(extra = {}) {
  const dir = path.join(TMP_ROOT, `s${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  let t = new Date(2026, 6, 14, 9, 0, 0).getTime(); // tue jul 14 09:00 local
  const activity = new Map(); // ref.key -> activityTs
  const waiting = new Set(); // terminal ids blocked on a prompt (isHotWaiting)
  const deltas = [];
  const store = createTaskStore({
    stateDir: dir,
    now: () => t,
    getActivityTs: (ref) => (ref && ref.key != null && activity.has(ref.key) ? activity.get(ref.key) : null),
    isHotWaiting: (terminalId) => waiting.has(terminalId),
    onDelta: (item, extra) => deltas.push({ id: item.id, state: item.state, removed: !!extra.removed }),
    config: { saveDebounceMs: 5 },
    ...extra,
  });
  return {
    store,
    dir,
    activity,
    waiting,
    deltas,
    now: () => t,
    set: (v) => (t = v),
    advance: (ms) => (t += ms),
  };
}

// ===========================================================================
// 0. The pure engine (inv 13) — evaluateReturn in isolation.
// ===========================================================================
{
  const N = 1000;
  // asleep
  check("engine: asleep no wake before date",
    evaluateReturn({ state: "asleep", trigger: { date: N + DAY } }, { now: N }).returns === false);
  check("engine: asleep wakes ON date (reason=date)",
    evaluateReturn({ state: "asleep", trigger: { date: N } }, { now: N }).reason === "date");
  check("engine: asleep wakes on watermark trip (reason=watermark)",
    evaluateReturn({ state: "asleep", trigger: { date: N + DAY, watermark: 50 } }, { now: N, activityTs: 60 }).reason === "watermark");
  check("engine: a due date beats moved activity on an asleep task (reason=date, never under source DND)",
    evaluateReturn({ state: "asleep", trigger: { date: N, watermark: 50 } }, { now: N, activityTs: 60 }).reason === "date");
  check("engine: a due parole beats moved activity on a parked task",
    evaluateReturn({ state: "parked", trigger: { date: N, watermark: 50 } }, { now: N, activityTs: 60 }).reason === "parole");
  check("engine: asleep NO early wake when activity <= watermark",
    evaluateReturn({ state: "asleep", trigger: { date: N + DAY, watermark: 50 } }, { now: N, activityTs: 50 }).returns === false);
  check("engine: a HOT asleep loop ignores its watermark (date-only, decision 5)",
    evaluateReturn({ state: "asleep", lane: "hot", trigger: { date: N + DAY, watermark: 50 } }, { now: N, activityTs: 60 }).returns === false);
  check("engine: a HOT asleep loop still wakes on its date",
    evaluateReturn({ state: "asleep", lane: "hot", trigger: { date: N, watermark: 50 } }, { now: N, activityTs: 60 }).reason === "date");
  // waiting
  check("engine: waiting backstop fires (reason=backstop)",
    evaluateReturn({ state: "waiting", trigger: { date: N } }, { now: N }).reason === "backstop");
  check("engine: waiting signal-wake on activity (reason=signal)",
    evaluateReturn({ state: "waiting", trigger: { date: N + DAY, watermark: 10 } }, { now: N, activityTs: 20 }).reason === "signal");
  // parked
  check("engine: parked parole fires (reason=parole)",
    evaluateReturn({ state: "parked", trigger: { date: N } }, { now: N }).reason === "parole");
  // dropped (B3)
  check("engine: dropped resurfaces on activity > watermark (reason=resurface)",
    evaluateReturn({ state: "dropped", trigger: { date: null, watermark: 100 } }, { now: N, activityTs: 150 }).reason === "resurface");
  check("engine: dropped does NOT resurface when activity <= watermark",
    evaluateReturn({ state: "dropped", trigger: { date: null, watermark: 100 } }, { now: N, activityTs: 100 }).returns === false);
  check("B3: dropped w/ NULL watermark resurfaces on ANY activity (no void)",
    evaluateReturn({ state: "dropped", trigger: { date: null, watermark: null } }, { now: N, activityTs: 5 }).reason === "resurface");
  check("B3: dropped w/ null watermark + null activity stays dropped",
    evaluateReturn({ state: "dropped", trigger: { date: null, watermark: null } }, { now: N, activityTs: null }).returns === false);
}

// ===========================================================================
// 0b. Atomic source watches — canonical identity, dormant creation, durability.
// ===========================================================================
{
  const ref = {
    source: " slack ",
    key: { ts: null, threadTs: "1700000000.000001", conversationId: "C123" },
  };
  const equivalentRef = {
    source: "slack",
    key: { conversationId: "C123", threadTs: "1700000000.000001" },
  };
  check(
    "source refs canonicalize nested key order, source whitespace, and optional nulls",
    taskSourceRefKey(ref) === taskSourceRefKey(equivalentRef) &&
      JSON.stringify(canonicalTaskSourceRef(ref)) === JSON.stringify(canonicalTaskSourceRef(equivalentRef)),
  );
  check(
    "subscription identity cannot collide across source/key delimiter boundaries",
    taskSourceRefKey({ source: "a", key: "b:c" }) !== taskSourceRefKey({ source: "a:b", key: "c" }),
  );
  check(
    "a single-message ref stays distinct from its future thread ref",
    taskSourceRefKey({ source: "slack", key: { conversationId: "C123", ts: "1700000000.000001" } }) !==
      taskSourceRefKey({ source: "slack", key: { conversationId: "C123", threadTs: "1700000000.000001" } }),
  );

  const dir = path.join(TMP_ROOT, `watch${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  const activity = new Map([[taskSourceRefKey(ref), 100]]);
  const deltas = [];
  const store = createTaskStore({
    stateDir: dir,
    now: () => 8_000_000,
    getActivityTs: (sourceRef) => activity.get(taskSourceRefKey(sourceRef)) ?? null,
    onDelta: (item, extra) => deltas.push({ id: item.id, state: item.state, removed: Boolean(extra.removed) }),
    config: { saveDebounceMs: 5 },
  });

  const created = store.watch({
    title: "renamed thread wake",
    body: "body",
    deepLink: "/messages?conversationId=C123",
    sourceRef: ref,
  });
  const watched = store.get(created.id);
  check("watch creates a new watch-owned task", created.ok === true && created.created === true && watched.watch === true);
  check(
    "watch atomically starts dropped with the current exact activity watermark",
    watched.state === "dropped" && watched.trigger.watermark === 100 && store.trayOrdered().length === 0,
  );
  check(
    "watch emits only its dormant creation (never a transient tray delta)",
    deltas.length === 1 && deltas[0].id === created.id && deltas[0].state === "dropped" && deltas[0].removed === false,
  );

  const duplicate = store.watch({ title: "must not replace the chosen name", sourceRef: equivalentRef });
  check(
    "watch dedupes an equivalent canonical source ref without another mutation",
    duplicate.ok === true && duplicate.created === false && duplicate.id === created.id && deltas.length === 1,
  );
  check("an idempotent watch preserves the original chosen name", store.get(created.id).title === "renamed thread wake");

  const sleepingRef = {
    source: "slack",
    key: { conversationId: "C124", ts: "1700000001.000001" },
  };
  const sleepAt = 8_100_000;
  const sleeping = store.watch({
    title: "sleeping message watch",
    sourceRef: sleepingRef,
    sleepAt,
  });
  const sleepingWatch = store.get(sleeping.id);
  check(
    "watch with sleepAt atomically creates an asleep watch with date and watermark",
    sleeping.ok === true && sleeping.created === true && sleeping.state === "asleep" &&
      sleepingWatch?.watch === true && sleepingWatch.trigger?.date === sleepAt &&
      sleepingWatch.trigger?.watermark == null && sleepingWatch.stateTimes?.sleptAt === 8_000_000 &&
      !store.trayOrdered().some((item) => item.id === sleeping.id),
  );
  check(
    "sleeping watch emits one asleep creation delta with no transient dropped state",
    deltas.filter((delta) => delta.id === sleeping.id).length === 1 &&
      deltas.find((delta) => delta.id === sleeping.id)?.state === "asleep",
  );

  const droppedRef = {
    source: "slack",
    key: { conversationId: "C125", threadTs: "1700000002.000001" },
  };
  const dropped = store.watch({ title: "later-sleep watch", sourceRef: droppedRef });
  const rearmedAt = 8_200_000;
  const rearmed = store.watch({ sourceRef: droppedRef, sleepAt: rearmedAt });
  const rearmedWatch = store.get(dropped.id);
  check(
    "sleepAt rearms an existing quiet dropped watch without changing its identity or title",
    rearmed.ok === true && rearmed.created === false && rearmed.scheduled === true &&
      rearmed.id === dropped.id && rearmedWatch?.state === "asleep" &&
      rearmedWatch.trigger?.date === rearmedAt && rearmedWatch.title === "later-sleep watch",
  );
  const rearmedSeq = rearmedWatch?.seq;
  const rearmedDeltas = deltas.filter((delta) => delta.id === dropped.id).length;
  const repeatedSleep = store.watch({ sourceRef: droppedRef, sleepAt: rearmedAt });
  check(
    "repeating a sleeping watch leaves its scheduled return untouched",
    repeatedSleep.noop === true && store.get(dropped.id)?.seq === rearmedSeq &&
      deltas.filter((delta) => delta.id === dropped.id).length === rearmedDeltas,
  );

  const smolderedRef = {
    source: "slack",
    key: { conversationId: "C125S", ts: "1700000002.000002" },
  };
  const smolderedKey = taskSourceRefKey(smolderedRef);
  activity.set(smolderedKey, 100);
  const smoldered = store.watch({ title: "pressured quiet watch", sourceRef: smolderedRef });
  // Build the real lifecycle: three surfaced/re-slept returns make the fourth
  // return smolder, then the user drops it back to its quiet watermark state.
  for (const cursor of [101, 102, 103]) {
    activity.set(smolderedKey, cursor);
    store.sweep();
    store.sleep(smoldered.id, { date: 8_300_000 + cursor });
    store.drop(smoldered.id);
  }
  activity.set(smolderedKey, 104);
  store.sweep();
  const pressuredWatch = store.get(smoldered.id);
  const pressuredWasSmoldered = pressuredWatch?.smolder === true;
  store.drop(smoldered.id);
  const smolderRearmed = store.watch({ sourceRef: smolderedRef, sleepAt: 8_400_000 });
  const smolderRearmedWatch = store.get(smoldered.id);
  check(
    "sleepAt rearms a smoldered quiet watch as a fresh explicit subscription",
    pressuredWasSmoldered && smolderRearmed.ok === true &&
      smolderRearmed.scheduled === true && smolderRearmedWatch?.state === "asleep" &&
      smolderRearmedWatch.bounceCount === 0 && smolderRearmedWatch.smolder === false &&
      smolderRearmedWatch.trigger?.date === 8_400_000,
  );

  const invalidBefore = { stats: store.stats(), deltas: deltas.length };
  const invalidSleep = store.watch({
    title: "must not exist",
    sourceRef: { source: "slack", key: { conversationId: "C126" } },
    sleepAt: 8_000_000,
  });
  check(
    "an expired watch sleep rejects before mutating state or emitting a delta",
    invalidSleep.ok === false && invalidSleep.reason === "invalid-date" &&
      store.stats().globalSeq === invalidBefore.stats.globalSeq && deltas.length === invalidBefore.deltas,
  );

  // An ordinary captured/dropped task about the same ref remains an independent
  // task. Unwatch must remove only the explicitly watch-owned entity.
  const ordinaryId = store.capture({ title: "ordinary task", sourceRef: equivalentRef }).id;
  store.drop(ordinaryId);
  const sub = store.subscriptions().find((entry) => taskSourceRefKey(entry) === taskSourceRefKey(ref));
  check(
    "subscriptions dedupe structured refs and retain the full structured key",
    sub?.count === 2 && sub.key.conversationId === "C123" && sub.key.threadTs === "1700000000.000001",
  );

  check("flush makes debounced task mutations synchronously durable", store.flush().ok === true);
  store.shutdown();
  const livePath = path.join(dir, "tasks.json");
  const historyPath = path.join(dir, "tasks-history.json");
  const persisted = JSON.parse(fsSync.readFileSync(livePath, "utf8"));
  check(
    "watch metadata, dormant state, and watermark persist normally",
    persisted.items.some(
      (item) => item.id === created.id && item.watch === true && item.state === "dropped" && item.trigger.watermark === 100,
    ),
  );
  check(
    "task live and history files persist with private permissions",
    (fsSync.statSync(livePath).mode & 0o777) === 0o600 &&
      (fsSync.statSync(historyPath).mode & 0o777) === 0o600,
  );

  // Restore upgrades state files written by older permissive versions before
  // any newly persisted Slack-derived titles are left on disk.
  fsSync.chmodSync(livePath, 0o644);
  fsSync.chmodSync(historyPath, 0o644);

  const restoredDeltas = [];
  const restored = createTaskStore({
    stateDir: dir,
    now: () => 8_000_000,
    getActivityTs: (sourceRef) => activity.get(taskSourceRefKey(sourceRef)) ?? null,
    onDelta: (item, extra) => restoredDeltas.push({ id: item.id, state: item.state, removed: Boolean(extra.removed) }),
    config: { saveDebounceMs: 5 },
  });
  check(
    "restore tightens legacy task file permissions",
    (fsSync.statSync(livePath).mode & 0o777) === 0o600 &&
      (fsSync.statSync(historyPath).mode & 0o777) === 0o600,
  );
  const restoredDuplicate = restored.watch({ sourceRef: ref });
  check(
    "watch deduplication survives restart",
    restoredDuplicate.created === false && restoredDuplicate.id === created.id && restoredDeltas.length === 0,
  );

  const removed = restored.unwatch({ sourceRef: equivalentRef, durable: true });
  check(
    "durable unwatch removes the exact watch by source ref and emits a removed delta",
    removed.ok === true && removed.removed === 1 && removed.ids[0] === created.id &&
      restored.get(created.id) == null && restoredDeltas.length === 1 && restoredDeltas[0].removed === true,
  );
  check(
    "unwatch preserves an ordinary dropped task with the same source ref",
    restored.get(ordinaryId)?.watch === false && restored.get(ordinaryId)?.state === "dropped",
  );
  const archived = restored.historyList().find((item) => item.id === created.id);
  check(
    "unwatch ARCHIVES the watch (dropped, droppedAt, trigger kept, log 'unwatch from=<state>')",
    archived?.watch === true && archived.state === "dropped" &&
      archived.stateTimes.droppedAt === 8_000_000 && archived.trigger.watermark === 100 &&
      archived.log.at(-1)?.event === "unwatch" && archived.log.at(-1)?.detail === "from=dropped",
  );
  check("repeated unwatch is an idempotent no-op", restored.unwatch({ sourceRef: ref }).noop === true);
  restored.shutdown();

  const afterRemoval = createTaskStore({ stateDir: dir, now: () => 8_000_000, config: { saveDebounceMs: 5 } });
  check(
    "unwatch removal persists while the ordinary task survives restart",
    afterRemoval.get(created.id) == null && afterRemoval.get(ordinaryId)?.state === "dropped",
  );
  check(
    "the unwatch history row survives restart",
    afterRemoval.historyList().some((item) => item.id === created.id && item.state === "dropped" && item.watch === true),
  );
  const rewatched = afterRemoval.watch({ sourceRef: ref, title: "watch again" });
  check(
    "re-watching an unwatched ref mints a fresh live watch (history never blocks it)",
    rewatched.created === true && rewatched.id !== created.id && afterRemoval.get(rewatched.id)?.state === "dropped",
  );
  afterRemoval.shutdown();
}

// Unwatch of an ASLEEP watch archives `from=asleep`; a durable flush failure
// rolls the archive back: no history row, and the prior snapshot restored
// exactly (only seq/updatedAt move — a fresh mutation on a monotonic seq).
{
  const dir = path.join(TMP_ROOT, `unwatch-rollback${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  let failSaves = 0;
  const deltas = [];
  const store = createTaskStore({
    stateDir: dir,
    now: () => 9_000_000,
    shouldFailSave: () => failSaves-- > 0,
    onDelta: (item, extra) => deltas.push({ id: item.id, state: item.state, removed: Boolean(extra.removed) }),
    config: { saveDebounceMs: 5 },
  });
  const ref = { source: "slack", key: { conversationId: "CRB", ts: "1700000003.000001" } };
  const { id } = store.watch({ title: "asleep watch", sourceRef: ref, sleepAt: 9_500_000 });
  check("flush before the failing unwatch", store.flush().ok === true);
  const strip = ({ seq: _seq, updatedAt: _updatedAt, ...rest }) => rest;
  const beforeSnapshot = JSON.stringify(strip(structuredClone(store.get(id))));
  const seqBefore = store.get(id).seq;
  failSaves = 1;
  const failed = store.unwatch({ sourceRef: ref, durable: true });
  const back = store.get(id);
  check(
    "a durable unwatch whose flush fails reports persist-failed and restores the live watch",
    failed.ok === false && failed.reason === "persist-failed" && back?.state === "asleep" &&
      back.trigger.date === 9_500_000,
  );
  check("the rollback removes the history row", !store.historyList().some((item) => item.id === id));
  check(
    "the rollback restores the prior snapshot exactly (only seq/updatedAt move)",
    JSON.stringify(strip(structuredClone(back))) === beforeSnapshot && back.seq > seqBefore,
  );
  check(
    "the rollback emits a removed delta then a restoring delta",
    deltas.at(-2)?.removed === true && deltas.at(-1)?.id === id && deltas.at(-1)?.state === "asleep" && !deltas.at(-1)?.removed,
  );
  const ok = store.unwatch({ sourceRef: ref, durable: true });
  check(
    "a retried unwatch archives the asleep watch with 'unwatch from=asleep'",
    ok.ok === true && store.get(id) == null &&
      store.historyList().find((item) => item.id === id)?.log.at(-1)?.detail === "from=asleep",
  );
  store.shutdown();
  const reloaded = createTaskStore({ stateDir: dir, now: () => 9_000_000, config: { saveDebounceMs: 5 } });
  check(
    "the archived asleep watch reloads from history only",
    reloaded.get(id) == null && reloaded.historyList().find((item) => item.id === id)?.trigger.date === 9_500_000,
  );
  reloaded.shutdown();
}

// A corrupt / wrong-shape tasks.json or tasks-history.json is QUARANTINED
// (`<file>.corrupt-<ts>`, original bytes preserved), the store boots on empty,
// onStateProblem fires once per file with its legacy card key, and no later
// save touches the copy.
{
  const cases = [
    { name: "unparseable tasks.json", file: "tasks.json", bytes: "not json{" },
    { name: "wrong-shape tasks.json ({})", file: "tasks.json", bytes: "{}" },
    { name: "unparseable tasks-history.json", file: "tasks-history.json", bytes: "{\"history\": [" },
    { name: "wrong-shape tasks-history.json ({})", file: "tasks-history.json", bytes: "{}" },
  ];
  for (const { name, file, bytes } of cases) {
    const dir = path.join(TMP_ROOT, `corrupt${++dirSeq}`);
    fsSync.mkdirSync(dir, { recursive: true });
    // the OTHER file is healthy and must survive untouched
    const other = file === "tasks.json" ? "tasks-history.json" : "tasks.json";
    const healthy =
      other === "tasks.json"
        ? { version: 1, globalSeq: 7, items: [{ id: "manual:keep", title: "kept", state: "tray", seq: 7 }] }
        : { version: 1, history: [{ id: "manual:old", title: "archived", state: "done", seq: 5 }] };
    fsSync.writeFileSync(path.join(dir, other), JSON.stringify(healthy));
    fsSync.writeFileSync(path.join(dir, file), bytes);
    const reports = [];
    let store;
    let threw = null;
    try {
      store = createTaskStore({
        stateDir: dir,
        now: () => 10_000_000,
        onStateProblem: (problem) => reports.push(problem),
        logger: { warn() {}, info() {}, error() {} },
        config: { saveDebounceMs: 5 },
      });
    } catch (error) {
      threw = error;
    }
    const quarantined = fsSync.readdirSync(dir).filter((f) => f.startsWith(`${file}.corrupt-`));
    check(`${name}: restore never throws`, threw == null);
    check(
      `${name}: quarantined aside with the original bytes`,
      quarantined.length === 1 && fsSync.readFileSync(path.join(dir, quarantined[0]), "utf8") === bytes &&
        !fsSync.existsSync(path.join(dir, file)),
    );
    check(
      `${name}: onStateProblem fired once with the legacy card key`,
      reports.length === 1 && reports[0].code === "corrupt" && path.basename(reports[0].file) === file &&
        reports[0].cardKey === `tasks-state-corrupt:${file}` && path.basename(reports[0].quarantinedTo || "") === quarantined[0],
      JSON.stringify(reports.map((r) => r.code)),
    );
    check(
      `${name}: the healthy sibling still loads`,
      other === "tasks.json" ? store.get("manual:keep")?.title === "kept" : store.historyList().some((h) => h.id === "manual:old"),
    );
    check(`${name}: the corrupt side boots empty`, file === "tasks.json" ? store.list().length === 0 : store.historyList().length === 0);
    const captured = store.capture({ title: "after quarantine" });
    check(`${name}: the seq floor still holds`, store.get(captured.id).seq > (other === "tasks-history.json" ? 5 : 7));
    check(`${name}: a later save writes a fresh file`, store.flush().ok === true && fsSync.existsSync(path.join(dir, file)));
    check(
      `${name}: the quarantined copy is never overwritten`,
      fsSync.readFileSync(path.join(dir, quarantined[0]), "utf8") === bytes,
    );
    store.shutdown();
  }
  // a missing file is a fresh install, not corruption
  const dir = path.join(TMP_ROOT, `fresh${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  const reports = [];
  const fresh = createTaskStore({ stateDir: dir, onStateProblem: (problem) => reports.push(problem), config: { saveDebounceMs: 5 } });
  check("missing task files are a fresh boot (no quarantine, no report)", reports.length === 0 && fresh.list().length === 0);
  fresh.shutdown();
}

// Both files load through loadStateFile (state-files.js, increment 2.2a). Keys a
// newer version wrote survive a load and save at the top level, per item and
// inside its nested objects, while a mint stays whitelisted; a newer file is
// served read-only (BOTH files stay unwritten); a file with no version is backed
// up before it loads; an unusable current-version file is quarantined with its
// legacy card key, a newer one never.
{
  const quiet = { warn() {}, log() {}, info() {}, error() {} };
  const fixtureDir = (label) => {
    const dir = path.join(TMP_ROOT, `${label}${++dirSeq}`);
    fsSync.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const write = (dir, file, bytes) => fsSync.writeFileSync(path.join(dir, file), bytes);
  const bytesOf = (dir, file) => fsSync.readFileSync(path.join(dir, file), "utf8");
  const copiesOf = (dir, file) => fsSync.readdirSync(dir).filter((f) => f.startsWith(`${file}.corrupt-`));
  const open = (dir, reports) =>
    createTaskStore({
      stateDir: dir,
      now: () => 11_000_000,
      onStateProblem: (problem) => reports.push(problem),
      logger: quiet,
      config: { saveDebounceMs: 5 },
    });

  // Unknown keys round-trip; the retired dripLedger and sourceRef extras do not.
  {
    const dir = fixtureDir("unknown-keys");
    write(dir, "tasks.json", JSON.stringify({
      version: 1,
      globalSeq: 4,
      futureTop: { x: 1 },
      dripLedger: { day: "2026-7-14", count: 2 },
      items: [{
        id: "manual:u1",
        source: "manual",
        state: "tray",
        seq: 4,
        title: "carries unknown keys",
        futureField: "keep",
        sourceRef: { source: "slack", key: { conversationId: "C9" }, futureRef: 1 },
        trigger: { date: null, futureX: 1 },
        stateTimes: { surfacedAt: 1, futureAt: 2 },
        lastWake: { at: 5, reason: "date", from: "asleep", notified: true, futureW: "w" },
      }],
    }));
    write(dir, "tasks-history.json", JSON.stringify({
      version: 1,
      futureHistoryTop: "h",
      history: [{ id: "manual:h1", source: "manual", state: "done", seq: 2, title: "archived", futureRow: [1, 2] }],
    }));
    const reports = [];
    const store = open(dir, reports);
    store.pick("manual:u1");
    const minted = store.get(store.capture({ title: "minted", futureField: "never" }).id);
    check("unknown keys: a current-version file loads with no problem", reports.length === 0, JSON.stringify(reports.map((r) => r.code)));
    check("unknown keys: a mutation plus flush saves", store.flush().ok === true);
    store.shutdown();
    const live = JSON.parse(bytesOf(dir, "tasks.json"));
    const hist = JSON.parse(bytesOf(dir, "tasks-history.json"));
    const kept = live.items.find((i) => i.id === "manual:u1");
    check(
      "unknown keys: a top-level key survives in its place at version 1",
      live.version === 1 && Object.keys(live).join() === "version,globalSeq,futureTop,items" && live.futureTop?.x === 1,
      Object.keys(live).join(),
    );
    check("unknown keys: a retired top-level dripLedger is not written back", !("dripLedger" in live));
    check("unknown keys: an item key survives a mutation (pick) and a save", kept?.state === "today" && kept.futureField === "keep");
    check(
      "unknown keys: nested trigger / stateTimes / lastWake keys survive beside the normalized fields",
      kept?.trigger?.futureX === 1 && kept.stateTimes?.futureAt === 2 && kept.stateTimes.surfacedAt === 11_000_000 &&
        kept.lastWake?.futureW === "w" && kept.lastWake.notified === true,
    );
    check(
      "unknown keys: sourceRef stays canonical (its identity is never widened)",
      JSON.stringify(kept?.sourceRef) === JSON.stringify({ source: "slack", key: { conversationId: "C9" } }),
    );
    check(
      "unknown keys: tasks-history.json keeps its top-level and row keys",
      hist.version === 1 && hist.futureHistoryTop === "h" &&
        hist.history.find((h) => h.id === "manual:h1")?.futureRow?.[1] === 2,
    );
    const plain = mk().store;
    const plainKeys = Object.keys(plain.get(plain.capture({ title: "plain" }).id)).sort().join();
    plain.shutdown();
    check(
      "unknown keys: a mint stays whitelisted (a capture adds no key)",
      Object.keys(minted).sort().join() === plainKeys &&
        live.items.some((i) => i.id === minted.id && !("futureField" in i)),
    );
  }

  // A newer tasks.json is served, read-only: changes apply in memory, nothing is
  // written to either file, and its card is the newer one, not the corrupt key.
  {
    const dir = fixtureDir("newer-live");
    const liveBytes = JSON.stringify({
      version: 2,
      globalSeq: 3,
      futureTop: { x: 1 },
      items: [{
        id: "manual:n1",
        source: "manual",
        state: "tray",
        seq: 3,
        title: "from newer",
        futureField: "keep",
        stateTimes: { surfacedAt: 1, futureAt: 2 },
      }],
    });
    const historyBytes = JSON.stringify({ version: 1, history: [{ id: "manual:n0", source: "manual", state: "done", seq: 1, title: "old" }] });
    write(dir, "tasks.json", liveBytes);
    write(dir, "tasks-history.json", historyBytes);
    const reports = [];
    const store = open(dir, reports);
    check(
      "newer tasks.json: its tasks are served beside the current history",
      store.get("manual:n1")?.title === "from newer" && store.historyList().some((h) => h.id === "manual:n0"),
    );
    check(
      "newer tasks.json: one newer problem, carded state-file:tasks:newer (not the corrupt key)",
      reports.length === 1 && reports[0].code === "newer" && reports[0].version === 2 &&
        stateProblemCard(reports[0]).key === "state-file:tasks:newer" && stateProblemCard(reports[0]).priority === "action",
      JSON.stringify(reports.map((r) => r.code)),
    );
    const captured = store.capture({ title: "made while read-only" });
    store.done("manual:n1");
    check(
      "newer tasks.json: changes still apply in memory",
      captured.ok === true && store.get(captured.id) != null && store.get("manual:n1") == null,
    );
    check("newer tasks.json: flush answers ok without writing", store.flush().ok === true);
    store.shutdown();
    check(
      "newer tasks.json: BOTH files are left byte-identical",
      bytesOf(dir, "tasks.json") === liveBytes && bytesOf(dir, "tasks-history.json") === historyBytes,
    );
    check(
      "newer tasks.json: nothing is quarantined or backed up",
      copiesOf(dir, "tasks.json").length === 0 && copiesOf(dir, "tasks-history.json").length === 0 &&
        !fsSync.existsSync(path.join(dir, "backups")),
    );
  }

  // A newer tasks-history.json alone freezes tasks.json too (they save together).
  {
    const dir = fixtureDir("newer-history");
    const liveBytes = JSON.stringify({ version: 1, globalSeq: 2, items: [{ id: "manual:c1", source: "manual", state: "tray", seq: 2, title: "current" }] });
    const historyBytes = JSON.stringify({ version: 3, history: [{ id: "manual:c0", source: "manual", state: "done", seq: 1, title: "newer archive" }] });
    write(dir, "tasks.json", liveBytes);
    write(dir, "tasks-history.json", historyBytes);
    const reports = [];
    const store = open(dir, reports);
    check(
      "newer tasks-history.json: both halves are served",
      store.get("manual:c1")?.title === "current" && store.historyList().some((h) => h.id === "manual:c0"),
    );
    check(
      "newer tasks-history.json: one problem, carded state-file:tasks-history:newer",
      reports.length === 1 && stateProblemCard(reports[0]).key === "state-file:tasks-history:newer",
      JSON.stringify(reports.map((r) => r.code)),
    );
    store.done("manual:c1");
    check("newer tasks-history.json: flush answers ok", store.flush().ok === true);
    store.shutdown();
    check(
      "newer tasks-history.json: tasks.json is not written either",
      bytesOf(dir, "tasks.json") === liveBytes && bytesOf(dir, "tasks-history.json") === historyBytes,
    );
  }

  // A newer file this version cannot read (no items list) or cannot apply (an
  // unreadable number) serves that half empty, but is never moved aside.
  for (const [label, items] of [
    ["no items list", undefined],
    ["an unreadable item number", [{ id: "manual:bad", source: "manual", state: "tray", seq: { toString: 1 }, title: "x" }]],
  ]) {
    const dir = fixtureDir("newer-unusable");
    const liveBytes = JSON.stringify({ version: 2, globalSeq: 9, ...(items ? { items } : { tasks: {} }) });
    write(dir, "tasks.json", liveBytes);
    const reports = [];
    let store;
    let threw = null;
    try {
      store = open(dir, reports);
    } catch (error) {
      threw = error;
    }
    check(`newer tasks.json with ${label}: restore never throws and the live half is empty`, threw == null && store?.list().length === 0);
    check(
      `newer tasks.json with ${label}: one newer problem, nothing quarantined`,
      reports.length === 1 && reports[0].code === "newer" && copiesOf(dir, "tasks.json").length === 0,
      JSON.stringify(reports.map((r) => r.code)),
    );
    store?.capture({ title: "made while read-only" });
    check(`newer tasks.json with ${label}: flush answers ok`, store?.flush().ok === true);
    store?.shutdown();
    check(
      `newer tasks.json with ${label}: the file is left byte-identical, no history written`,
      bytesOf(dir, "tasks.json") === liveBytes && !fsSync.existsSync(path.join(dir, "tasks-history.json")),
    );
  }

  // A file with no version predates versions: its bytes are backed up, it loads,
  // and the next save writes version 1.
  {
    const dir = fixtureDir("unversioned");
    const liveBytes = JSON.stringify({ globalSeq: 2, items: [{ id: "manual:v0", source: "manual", state: "tray", seq: 2, title: "before versions" }] });
    write(dir, "tasks.json", liveBytes);
    const reports = [];
    const store = open(dir, reports);
    const backupsDir = path.join(dir, "backups");
    const backups = fsSync.existsSync(backupsDir)
      ? fsSync.readdirSync(backupsDir).filter((f) => f.startsWith("tasks.json.v0."))
      : [];
    check("a tasks.json with no version loads, with no problem", store.get("manual:v0")?.title === "before versions" && reports.length === 0);
    check(
      "... after its exact bytes were backed up, private",
      backups.length === 1 && fsSync.readFileSync(path.join(backupsDir, backups[0]), "utf8") === liveBytes &&
        (fsSync.statSync(path.join(backupsDir, backups[0])).mode & 0o777) === 0o600,
      backups.join(","),
    );
    store.capture({ title: "after the migration" });
    check("... and the next save writes version 1", store.flush().ok === true && JSON.parse(bytesOf(dir, "tasks.json")).version === 1);
    store.shutdown();
  }

  // A current-version file that parses and validates but cannot be applied is
  // quarantined with its legacy card key; the sibling still loads.
  for (const file of ["tasks.json", "tasks-history.json"]) {
    const dir = fixtureDir("unusable");
    const bad = { id: "manual:bad", source: "manual", state: "done", seq: { toString: 1 }, title: "unreadable seq" };
    const badBytes =
      file === "tasks.json"
        ? JSON.stringify({ version: 1, globalSeq: 3, items: [bad] })
        : JSON.stringify({ version: 1, history: [bad] });
    const other = file === "tasks.json" ? "tasks-history.json" : "tasks.json";
    write(dir, file, badBytes);
    write(
      dir,
      other,
      other === "tasks.json"
        ? JSON.stringify({ version: 1, globalSeq: 5, items: [{ id: "manual:ok", source: "manual", state: "tray", seq: 5, title: "fine" }] })
        : JSON.stringify({ version: 1, history: [{ id: "manual:ok", source: "manual", state: "done", seq: 5, title: "fine" }] }),
    );
    const reports = [];
    let store;
    let threw = null;
    try {
      store = open(dir, reports);
    } catch (error) {
      threw = error;
    }
    const copies = copiesOf(dir, file);
    check(`unusable ${file}: restore never throws`, threw == null);
    check(
      `unusable ${file}: quarantined with its bytes and its legacy card key`,
      copies.length === 1 && bytesOf(dir, copies[0]) === badBytes && !fsSync.existsSync(path.join(dir, file)) &&
        reports.length === 1 && reports[0].code === "corrupt" &&
        stateProblemCard(reports[0]).key === `tasks-state-corrupt:${file}`,
      JSON.stringify(reports.map((r) => r.code)),
    );
    check(
      `unusable ${file}: that half boots empty and the sibling still loads`,
      file === "tasks.json"
        ? store?.list().length === 0 && store.historyList().some((h) => h.id === "manual:ok")
        : store?.historyList().length === 0 && store.get("manual:ok")?.title === "fine",
    );
    const captured = store?.capture({ title: "after quarantine" });
    check(`unusable ${file}: the seq floor holds`, store?.get(captured.id)?.seq > 5);
    store?.shutdown();
  }
}

// ===========================================================================
// 1. No wakeless deferral (inv 1) + validation (M1).
// ===========================================================================
{
  const { store, activity, deltas, now } = mk();
  const captureResult = store.capture({ title: "buy mom a gift" });
  const { id } = captureResult;
  check("capture lands in tray", store.get(id).state === "tray");
  check("ordinary capture still returns its tray state", captureResult.state === "tray");
  check("sleep w/ no date defaults to a finite FUTURE date (inv 1/M1)",
    store.sleep(id).ok === true && Number.isFinite(store.get(id).trigger.date) && store.get(id).trigger.date > now());
  const { id: id2 } = store.capture({ title: "x" });
  check("sleep w/ PAST date is rejected", store.sleep(id2, { date: now() - DAY }).ok === false);
  check("sleep w/ NaN date is rejected", store.sleep(id2, { date: NaN }).ok === false);
  const { id: id3 } = store.capture({ title: "y" });
  check("wait WITHOUT backstop is rejected (inv 3)", store.wait(id3, { who: "quinn" }).reason === "backstop-required");
  check("park WITHOUT parole is rejected (inv 10)", store.park(id3, {}).reason === "parole-required");
  check("no dormant timer state holds a null/NaN date (assertInvariants clean)", store.assertInvariants().length === 0);

  activity.set("wake-ref", 321);
  const wakeAt = now() + DAY;
  const deltaFloor = deltas.length;
  const scheduled = store.capture({
    title: "call the dentist",
    body: "ask about Tuesday",
    deepLink: "https://example.test/dentist",
    sourceRef: { source: "manual", key: "wake-ref" },
    wakeAt,
  });
  const scheduledTask = store.get(scheduled.id);
  check("capture with wakeAt returns its id + asleep state",
    scheduled.ok === true && scheduled.state === "asleep" && scheduledTask?.state === "asleep");
  check("wakeAt capture preserves normal capture fields",
    scheduledTask.title === "call the dentist" &&
      scheduledTask.body === "ask about Tuesday" &&
      scheduledTask.deepLink === "https://example.test/dentist");
  check("wakeAt capture uses the sleep-equivalent date + activity watermark",
    scheduledTask.trigger.date === wakeAt &&
      scheduledTask.trigger.watermark === 321 &&
      scheduledTask.trigger.who == null &&
      scheduledTask.trigger.anchored === false);
  check("wakeAt capture is born dormant with sleep bookkeeping and no surfaced bookkeeping",
    scheduledTask.stateTimes.sleptAt === now() &&
      scheduledTask.stateTimes.surfacedAt == null &&
      scheduledTask.surfaceReason == null);
  check("wakeAt capture emits exactly one creation delta, already asleep",
    deltas.length === deltaFloor + 1 &&
      deltas.at(-1).id === scheduled.id &&
      deltas.at(-1).state === "asleep");

  const beforeInvalid = store.stats();
  const invalidDeltaFloor = deltas.length;
  const invalidResults = [
    store.capture({ title: "past", wakeAt: now() - 1 }),
    store.capture({ title: "not finite", wakeAt: NaN }),
    store.capture({ title: "infinite", wakeAt: Infinity }),
  ];
  const afterInvalid = store.stats();
  check("invalid supplied wakeAt values are rejected as invalid-date",
    invalidResults.every((r) => r.ok === false && r.reason === "invalid-date" && r.id == null));
  check("invalid wakeAt capture mutates nothing and emits no delta",
    afterInvalid.items === beforeInvalid.items &&
      afterInvalid.globalSeq === beforeInvalid.globalSeq &&
      deltas.length === invalidDeltaFloor);
}

// ===========================================================================
// 2. "Not today" is a counted re-sleep (inv 2) — bounce accounting.
// ===========================================================================
{
  const { store, set, now } = mk();
  const { id } = store.capture({ title: "review PR" });
  store.sleep(id, { date: now() + 10 });
  check("first-arrival sleep is NOT a bounce (bounce=0)", store.get(id).bounceCount === 0);
  // wake it, then bare re-sleep -> bounce
  set(now() + 20);
  store.sweep();
  check("surfaced to tray on date", store.get(id).state === "tray" && store.get(id).pendingBounce === true);
  store.sleep(id, { date: now() + 10 });
  check("re-sleep of a WOKEN item is a bounce (bounce=1)", store.get(id).bounceCount === 1);
  set(now() + 20); store.sweep(); store.sleep(id, { date: now() + 10 });
  check("bounce increments (bounce=2)", store.get(id).bounceCount === 2);
  // a real verdict resets the bounce
  set(now() + 20); store.sweep(); store.pick(id);
  check("pick -> today resets bounce to 0", store.get(id).state === "today" && store.get(id).bounceCount === 0);
}

// ===========================================================================
// 3. Silence is scheduled + the nudge ladder (inv 3, B1).
// ===========================================================================
{
  const { store, set, now } = mk();
  const { id } = store.capture({ title: "staging creds", sourceRef: { source: "slack", key: "t1" } });
  store.wait(id, { who: "quinn", backstop: now() + DAY });
  check("wait -> waiting", store.get(id).state === "waiting");
  set(now() + DAY + 10); store.sweep();
  check("backstop fires -> tray + needsNudge (inv 3)",
    store.get(id).state === "tray" && store.get(id).surfaceReason === "backstop" && store.get(id).needsNudge === true);
  const n1 = store.nudge(id);
  check("nudge 1 -> ladder step 2d, back to waiting",
    n1.nudgeCount === 1 && n1.nextBackstop === now() + 2 * DAY && store.get(id).state === "waiting");
  set(now() + 2 * DAY + 10); store.sweep();
  const n2 = store.nudge(id);
  check("nudge 2 -> ladder step 4d", n2.nudgeCount === 2 && n2.nextBackstop === now() + 4 * DAY);
  set(now() + 4 * DAY + 10); store.sweep();
  const n3 = store.nudge(id);
  check("B1: nudge 3 writes a FINITE 8d backstop (not NaN)",
    n3.nudgeCount === 3 && Number.isFinite(n3.nextBackstop) && n3.nextBackstop === now() + 8 * DAY);
  check("B1: 3rd nudge exhausts the ladder", n3.exhausted === true);
  check("nudge 4 is rejected (escalate/absorb/release)", store.nudge(id).reason === "nudge-exhausted");
  check("B1: a waiting item NEVER holds a non-finite date after the ladder (assertInvariants clean)",
    store.assertInvariants().length === 0 && Number.isFinite(store.get(id).trigger.date));
}
// signal-wake: a reply past the watermark resolves the wait early
{
  const { store, activity, now } = mk();
  const { id } = store.capture({ title: "API thread", sourceRef: { source: "slack", key: "t2" } });
  activity.set("t2", 500);
  store.wait(id, { who: "quinn", backstop: now() + 5 * DAY });
  check("M9: wait captures the ref's current activity as watermark", store.get(id).trigger.watermark === 500);
  activity.set("t2", 600); // quinn replied
  store.sweep();
  check("signal-wake fires on new activity, before the backstop (inv 3/M9)",
    store.get(id).state === "tray" && store.get(id).surfaceReason === "signal");
}

// ===========================================================================
// 4. Asleep is invisible (inv 4).
// ===========================================================================
{
  const { store, now } = mk();
  const a = store.capture({ title: "a" }).id;
  const b = store.capture({ title: "b" }).id;
  const c = store.capture({ title: "c" }).id;
  store.sleep(a, { date: now() + DAY });
  store.wait(b, { who: "x", backstop: now() + DAY });
  store.park(c, { parole: now() + 30 * DAY });
  check("no dormant item appears in the tray (inv 4)", store.trayOrdered().length === 0);
}

// ===========================================================================
// 5. Age is position, never debt (inv 5).
// ===========================================================================
{
  const { store, advance } = mk();
  const first = store.capture({ title: "older" }).id;
  advance(1000);
  const second = store.capture({ title: "newer" }).id;
  const tray = store.trayOrdered();
  check("tray ordered oldest-surfaced first (inv 5)", tray[0].id === first && tray[1].id === second);
  check("NO overdue/daysLate/debt field on the entity (inv 5)",
    !("overdue" in store.get(first)) && !("daysLate" in store.get(first)) && !("age" in store.get(first)));
}

// ===========================================================================
// 6. Pressure fires once per staleness period (inv 6, B2 gate) + smolder guard.
// ===========================================================================
{
  const { store, set, now } = mk();
  const { id } = store.capture({ title: "renew passport", body: "errand" });
  store.sleep(id, { date: now() + 10 }); // initial triage — NOT a bounce
  for (let i = 0; i < 3; i += 1) {
    set(now() + DAY); // a full day per cycle (one wake per cycle; this tests smolder)
    store.sweep(); // wake it (pendingBounce=true)
    store.sleep(id, { date: now() + 10 }); // re-sleep of a woken item = a bounce
  }
  set(now() + DAY);
  store.sweep(); // the wake AFTER the 3rd bounce lights the bounded menu
  check("bounced 3x -> bounceCount 3", store.get(id).bounceCount === 3);
  check("smolder lights after 3 bounces (inv 6)", store.get(id).smolder === true);
  check("bare re-sleep is REMOVED while smolder is lit (inv 6)",
    store.sleep(id, { date: now() + 10 }).reason === "smolder-bare-resleep-blocked");
  const anchoredRes = store.sleep(id, { date: now() + 10, anchored: true });
  check("an anchored (calendar-block) sleep IS allowed + resets bounce (M3/m1)",
    anchoredRes.ok === true && store.get(id).bounceCount === 0 && store.get(id).smolder === false);
}
// rate-limit: smolder does NOT re-nag within the staleness period (white-box gate)
{
  const { store, set, now } = mk();
  const { id } = store.capture({ title: "ticket work" });
  store.sleep(id, { date: now() + 10 });
  const e = store.get(id);
  e.bounceCount = 3;
  e.lastSmolderAt = now(); // just smoldered
  set(now() + 20);
  store.sweep();
  check("inv 6 rate-limit: bounce>=3 but WITHIN period -> NO re-nag (smolder=false)", store.get(id).smolder === false);
  // outside the period -> re-escalates
  const e2 = store.get(id);
  e2.lastSmolderAt = now() - (7 * DAY + 1);
  // bare re-sleep allowed (not smolder), then wake again
  store.sleep(id, { date: now() + 10 });
  set(now() + 20);
  store.sweep();
  check("inv 6 rate-limit: bounce>=3 OUTSIDE period -> re-escalates (smolder=true)", store.get(id).smolder === true);
}

// ===========================================================================
// 7. Evidence proposes, never auto-archives (inv 7, M5, M6) + seq-guard (m3).
// ===========================================================================
{
  const probeMap = new Map();
  const dir = path.join(TMP_ROOT, "evidence");
  fsSync.mkdirSync(dir, { recursive: true });
  let t = 2_000_000;
  const store = createTaskStore({
    stateDir: dir,
    now: () => t,
    probe: async (ids) => new Map(ids.map((id) => [id, probeMap.get(id) || "unknown"])),
    config: { saveDebounceMs: 5, probeCap: 50 },
  });
  const id = store.capture({ title: "write-up", sourceRef: { source: "linear", key: "ACME-1" } }).id;
  probeMap.set(id, "unknown");
  await store.sweep();
  check("probe 'unknown' proposes nothing (fail open, reading != doing)", store.get(id).resolutionProposed == null);
  probeMap.set(id, "done");
  await store.sweep();
  check("inv 7: probe 'done' PROPOSES a ✓ (resolutionProposed set)", store.get(id).resolutionProposed != null);
  check("M5: an evidence proposal does NOT set pendingBounce", store.get(id).pendingBounce === false);
  // idempotent re-propose (M6): same evidence, no churn
  const seqBefore = store.get(id).seq;
  await store.sweep();
  check("M6: identical proposal is idempotent (seq unchanged, no re-present)", store.get(id).seq === seqBefore);
  // dismiss -> watermark; keeps the card
  store.dismissResolution(id);
  check("inv 7: dismiss clears the proposal but KEEPS the card", store.get(id).resolutionProposed == null && store.get(id).state === "tray");
  await store.sweep();
  check("M6: dismissal is a watermark — same-evidence 'done' does NOT re-propose", store.get(id).resolutionProposed == null);
  const hotSleepId = store.hotSignal({
    terminalId: "EVIDENCE-HOT",
    type: "completion",
  }).id;
  store.sleep(hotSleepId, { date: t + DAY });
  probeMap.set(hotSleepId, "done");
  await store.sweep();
  check("evidence proposals do not turn a sleeping hot loop into a cool tray card",
    store.get(hotSleepId).lane === "hot" &&
      store.get(hotSleepId).state === "asleep" &&
      store.get(hotSleepId).resolutionProposed == null);
  // confirm path
  probeMap.set(id, "done");
  const id2 = store.capture({ title: "close ticket", sourceRef: { source: "linear", key: "ACME-2" } }).id;
  probeMap.set(id2, "done");
  await store.sweep();
  check("inv 7: fresh item proposes", store.get(id2).resolutionProposed != null);
  store.confirmResolution(id2);
  check("inv 7: confirm -> done (in history, not live)", store.get(id2) == null && store.historyList().some((h) => h.id === id2));

  // seq-guard (m3): a 'done' verdict computed against an entity that advanced
  // DURING the probe await must be discarded (else it hides brand-new activity).
  fsSync.mkdirSync(path.join(TMP_ROOT, "evidence3"), { recursive: true });
  let raceId = null;
  const store3 = createTaskStore({
    stateDir: path.join(TMP_ROOT, "evidence3"),
    now: () => t,
    probe: async (ids) => {
      // simulate concurrent new activity mid-flight: bump the target's seq, THEN
      // return a stale 'done'. The guard must reject the verdict.
      if (raceId) store3.ingest("linear", [{ id: raceId, title: "advanced mid-probe!" }]);
      return new Map(ids.map((id) => [id, "done"]));
    },
    config: { saveDebounceMs: 5, probeCap: 50 },
  });
  raceId = store3.capture({ title: "race2", sourceRef: { source: "linear", key: "R" } }).id;
  await store3.sweep();
  check("m3/seq-guard: a 'done' verdict on an entity that advanced mid-probe is DISCARDED",
    store3.get(raceId) != null && store3.get(raceId).resolutionProposed == null);
}

// ===========================================================================
// 9. Zero decisions at capture (inv 9, m4).
// ===========================================================================
{
  const { store } = mk();
  const id = store.capture({ title: "quick note", type: "ticket" }).id; // type must be IGNORED
  check("inv 9/m4: capture ignores a 'type' arg — always generic (no capture-time taxonomy)",
    store.get(id).type === "generic");
  const id2 = store.capture({ title: "from slack", sourceRef: { source: "slack", key: "z" } }).id;
  check("capture derives source from the ref", store.get(id2).source === "slack");
}

// ===========================================================================
// 10. No voids (inv 10, B3) — drop is a watermark dismiss, never a permanent mute.
// ===========================================================================
{
  const { store, activity, set } = mk();
  const id = store.capture({ title: "vendor thread", sourceRef: { source: "slack", key: "v1" } }).id;
  activity.set("v1", 100);
  store.drop(id);
  check("inv 10: drop w/ live ref stays LIVE (dropped), not evicted", store.get(id) != null && store.get(id).state === "dropped");
  check("drop captured the current activity as the watermark", store.get(id).trigger.watermark === 100);
  activity.set("v1", 200); // genuinely new activity
  store.sweep();
  check("inv 10: genuinely new activity resurfaces the dropped item (once)", store.get(id).state === "tray" && store.get(id).surfaceReason === "resurface");
  // B3: drop while the cursor is DARK (null) must still resurface on any later activity
  const id2 = store.capture({ title: "dark thread", sourceRef: { source: "slack", key: "dark" } }).id;
  // no activity.set("dark") -> getActivityTs returns null
  store.drop(id2);
  check("B3: drop with a dark cursor -> watermark null (not a void)", store.get(id2).trigger.watermark == null && store.get(id2).state === "dropped");
  activity.set("dark", 5);
  store.sweep();
  check("B3: the source reviving resurfaces the null-watermark drop", store.get(id2).state === "tray");
  // sourceless drop -> history
  const id3 = store.capture({ title: "no source" }).id;
  store.drop(id3);
  check("inv 10: sourceless drop -> history (nothing can resurface it)", store.get(id3) == null && store.historyList().some((h) => h.id === id3));
  void set;
}

// ===========================================================================
// 11. Lapse returns + counters persist (inv 11, M2, M3) + restart survival.
// 2026-10-08: the <=3/day drip cap is GONE (the user uses sleep as their
// notification system): every due wake returns on its moment, oldest-first by
// trigger.date.
// ===========================================================================
{
  const { store, dir, set, now } = mk();
  // 5 asleep items due at staggered ORIGINAL dates, all past by the lapse morning.
  // Slept in REVERSE so seq order disagrees with date order (the sort key wins).
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push(store.capture({ title: `lapse-${i}` }).id);
  for (let i = 4; i >= 0; i -= 1) store.sleep(ids[i], { date: now() + (i + 1) * 1000 }); // i=0 oldest
  set(now() + 10 * DAY); // days away
  store.sweep();
  check("inv 11: a lapse flood returns EVERY due wake at once (no daily cap)",
    ids.every((id) => store.get(id).state === "tray"));
  check("inv 11/M2: the lapse returns oldest-first by ORIGINAL trigger.date (tray order)",
    store.trayOrdered().map((e) => e.id).join() === ids.join());
  check("M2: the oldest-first key (trigger.date) is never mutated by surfacing",
    store.get(ids[3]).trigger.date === now() - 10 * DAY + 4000);

  // a later flood the same day is NOT held back either (the old cap's 4th reminder)
  const later = [];
  for (let i = 0; i < 4; i += 1) {
    const id = store.capture({ title: `same-day-${i}` }).id;
    store.sleep(id, { date: now() + 1000 });
    later.push(id);
  }
  set(now() + 2000);
  store.sweep();
  check("inv 11: the 4th+ timer return of the same day surfaces on its moment",
    later.every((id) => store.get(id).state === "tray"));

  // anchored (M3) still surfaces amid a flood (now simply like every other)
  const anchoredId = store.capture({ title: "3pm prep" }).id;
  store.sleep(anchoredId, { date: now() + 1000, anchored: true });
  set(now() + 2000);
  store.sweep();
  check("M3: an anchored (calendar) return surfaces on its moment", store.get(anchoredId).state === "tray");

  // counters persist into history (inv 11)
  const counterId = store.capture({ title: "carried" }).id;
  const e = store.get(counterId);
  e.bounceCount = 4;
  store.done(counterId);
  check("inv 11: counters survive into history (bounceCount preserved)",
    store.historyList().find((h) => h.id === counterId)?.bounceCount === 4);

  check("stats() no longer reports a drip ledger", !("dripLedger" in store.stats()));
  const maxSeqBefore = Math.max(...store.list().map((i) => i.seq));
  store.shutdown();
  const persisted = JSON.parse(fsSync.readFileSync(path.join(dir, "tasks.json"), "utf8"));
  check("tasks.json no longer persists a dripLedger", !("dripLedger" in persisted));
  // an older file's dripLedger is tolerated (ignored) on read
  persisted.dripLedger = { day: "2026-7-14", count: 3 };
  fsSync.writeFileSync(path.join(dir, "tasks.json"), JSON.stringify(persisted));
  const store2 = createTaskStore({ stateDir: dir, now: () => now(), config: { saveDebounceMs: 5 } });
  check("restart-survival: live items reload (a legacy dripLedger is ignored)", store2.stats().items > 0);
  check("#8: history reloads across restart (searchable forever, inv 10/11)",
    store2.historyList().some((h) => h.id === counterId && h.bounceCount === 4));
  const postId = store2.capture({ title: "post-restart" }).id;
  check("#8: seq floor holds — a post-restart capture's seq exceeds the max reloaded seq (m3)",
    store2.get(postId).seq > maxSeqBefore);
}

// ===========================================================================
// 14. Quiet must be proven — fail open (inv 14).
// ===========================================================================
{
  const dir = path.join(TMP_ROOT, "failopen");
  fsSync.mkdirSync(dir, { recursive: true });
  let t = 3_000_000;
  const store = createTaskStore({
    stateDir: dir,
    now: () => t,
    getActivityTs: () => {
      throw new Error("source exploded");
    },
    probe: async () => {
      throw new Error("probe exploded");
    },
    config: { saveDebounceMs: 5 },
  });
  const id = store.capture({ title: "risky", sourceRef: { source: "slack", key: "boom" } }).id;
  store.sleep(id, { date: t + 10 });
  check("inv 14: getActivityTs throwing does NOT crash sleep (watermark falls to null)", store.get(id).trigger.watermark == null);
  t += 20;
  await store.sweep(); // getActivityTs throws inside; probe throws inside
  check("inv 14: a throwing cursor read still lets the DATE backstop fire (no silent drop)", store.get(id).state === "tray");
  check("inv 14: a throwing probe proposes nothing + never crashes the sweep", store.get(id).resolutionProposed == null);
}

// ===========================================================================
// M7/M8/M10 — ingest discover-only + watermark predicate + surface bookkeeping.
// ===========================================================================
{
  const { store, activity, now } = mk();
  store.ingest("slack", [{ localId: "A", title: "owed reply A", sourceRef: { source: "slack", key: "A" }, ts: 100 }]);
  const idA = "slack:A";
  store.sleep(idA, { date: now() + 100 * DAY, watermark: 100 });
  // M7: a later batch that OMITS A must not touch A
  store.ingest("slack", [{ localId: "B", title: "owed reply B", ts: 100 }]);
  check("M7: ingest is discover-only — an omitted id is untouched (not resolved/dropped)",
    store.get(idA) != null && store.get(idA).state === "asleep");
  // M8: resurface predicate is activityTs > watermark (not ts > last-seen)
  store.ingest("slack", [{ id: idA, ts: 90 }]); // 90 < watermark 100 -> no resurface
  check("M8: ingest ts BELOW the (forward) watermark does NOT resurface", store.get(idA).state === "asleep");
  // M10: a real activity trip surfaces WITH full bookkeeping (pendingBounce etc.)
  store.get(idA).bounceCount = 2;
  store.ingest("slack", [{ id: idA, ts: 250 }]); // 250 > watermark 100 -> resurface
  check("M8/M10: ingest ts ABOVE the watermark resurfaces to tray", store.get(idA).state === "tray" && store.get(idA).surfaceReason === "watermark");
  check("M10: ingest-resurface sets pendingBounce (so a re-sleep counts as a bounce)", store.get(idA).pendingBounce === true);
  store.sleep(idA, { date: now() + DAY });
  check("M10: re-sleep after an ingest-resurface is a counted bounce (no laundering)", store.get(idA).bounceCount === 3);
  void activity;
}

// ===========================================================================
// m1 — wake clears smolder (a fresh verdict must not leave a re-sleep lock).
// ===========================================================================
{
  const { store, set, now } = mk();
  const id = store.capture({ title: "smoldery" }).id;
  store.sleep(id, { date: now() + 10 });
  const e = store.get(id);
  e.bounceCount = 3;
  set(now() + 20);
  store.sweep();
  check("smolder is lit before wake", store.get(id).smolder === true);
  store.wake(id);
  check("m1: wake -> today clears smolder + resets bounce", store.get(id).smolder === false && store.get(id).bounceCount === 0);
}
// m1 (finding #7): wait()/park()/pick() must ALSO clear smolder — they aren't
// blocked by the smolder guard, so a lit item can be dispositioned by them; if
// they left smolder true while bounce reset to 0, a later bare re-sleep would be
// wrongly rejected.
function smolderingItem() {
  const h = mk();
  const id = h.store.capture({ title: "smoldery" }).id;
  h.store.sleep(id, { date: h.now() + 10 });
  h.store.get(id).bounceCount = 3;
  h.set(h.now() + 20);
  h.store.sweep();
  return { h, id };
}
for (const verb of ["wait", "park", "pick"]) {
  const { h, id } = smolderingItem();
  check(`#7 setup: smolder lit before ${verb}`, h.store.get(id).smolder === true);
  if (verb === "wait") h.store.wait(id, { who: "x", backstop: h.now() + DAY });
  else if (verb === "park") h.store.park(id, { parole: h.now() + 30 * DAY });
  else h.store.pick(id);
  check(`#7/m1: ${verb}() on a smoldering item clears smolder + resets bounce`,
    h.store.get(id).smolder === false && h.store.get(id).bounceCount === 0);
}

// ===========================================================================
// #2/#6 — the dormant confirm-card path (M5) + M6 dismissal watermark (both
// halves: suppress on stale/same evidence, re-propose on strictly-newer).
// watermark is set high so activity never trips a signal-wake — this isolates
// the EVIDENCE gate from the M8 activity path.
// ===========================================================================
{
  const dir = path.join(TMP_ROOT, "confirm");
  fsSync.mkdirSync(dir, { recursive: true });
  let t = 4_500_000;
  const activity = new Map();
  const probeMap = new Map();
  const store = createTaskStore({
    stateDir: dir,
    now: () => t,
    getActivityTs: (ref) => (ref && activity.has(ref.key) ? activity.get(ref.key) : null),
    probe: async (ids) => new Map(ids.map((id) => [id, probeMap.get(id) || "unknown"])),
    config: { saveDebounceMs: 5, probeCap: 50 },
  });
  const id = store.capture({ title: "early-closed ticket", sourceRef: { source: "linear", key: "K" } }).id;
  activity.set("K", 100);
  store.sleep(id, { date: t + 100 * DAY, watermark: 10000 }); // asleep; high watermark so activity never signal-wakes
  const dateBefore = store.get(id).trigger.date;
  probeMap.set(id, "done");
  await store.sweep();
  check("#2/M5: probe 'done' surfaces a DORMANT item as a ✓ confirm card",
    store.get(id).state === "tray" && store.get(id).surfaceReason === "confirm");
  check("#2/M5: confirm surface records confirmSurfacedFrom=asleep + sets NO pendingBounce",
    store.get(id).confirmSurfacedFrom === "asleep" && store.get(id).pendingBounce === false);
  store.dismissResolution(id);
  check("#2: dismiss returns the confirm-surfaced item to ASLEEP with trigger.date intact",
    store.get(id).state === "asleep" && store.get(id).trigger.date === dateBefore);
  await store.sweep();
  check("#6/M6 suppress: same-evidence 'done' after dismiss does NOT re-propose (no DOCKET wallpaper)",
    store.get(id).resolutionProposed == null);
  // a bare content re-sync bumps seq but not evidence -> still suppressed (the finding-#1 defect)
  store.ingest("linear", [{ id, title: "edited title" }]);
  await store.sweep();
  check("#1/M6: a seq bump from content churn does NOT resurrect the dismissed ✓",
    store.get(id).resolutionProposed == null);
  // strictly-newer evidence -> re-propose (not a permanent mute)
  activity.set("K", 200);
  await store.sweep();
  check("#6/M6 resurrect: strictly-NEWER evidence after dismiss DOES re-propose",
    store.get(id).resolutionProposed != null);
}

// ===========================================================================
// deterministic (inv 13) — two identical runs produce identical surfacing.
// ===========================================================================
{
  function run() {
    const dir = path.join(TMP_ROOT, `det${Math.random()}`);
    fsSync.mkdirSync(dir, { recursive: true });
    let t = 5_000_000;
    const s = createTaskStore({ stateDir: dir, now: () => t, config: { saveDebounceMs: 5 } });
    const ids = [];
    for (let i = 0; i < 6; i += 1) {
      const id = s.capture({ title: `d${i}` }).id;
      s.sleep(id, { date: t + (i + 1) * 1000 });
      ids.push(id);
    }
    t += 100 * DAY;
    s.sweep();
    return s.trayOrdered().map((e) => e.title);
  }
  const r1 = run();
  const r2 = run();
  check("inv 13: surfacing is deterministic (same tray, same order across runs)",
    JSON.stringify(r1) === JSON.stringify(r2) && r1.length === 6 && r1.join() === "d0,d1,d2,d3,d4,d5");
}

// ===========================================================================
// Codex-review regressions (2026-07-10): done-resurrect, durable auto-wake,
// sourceRef sequencing, history cap, DST-safe default.
// ===========================================================================

// done-resurrect guard: a completed task must NOT be recreated by a stale
// re-ingest; only genuinely-NEW activity brings it back (inv 7/10).
{
  const { store, set, now } = mk();
  const id = store.ingest("slack", [{ localId: "R1", title: "owed reply", sourceRef: { source: "slack", key: "C" }, ts: 100 }]) || "slack:R1";
  set(now() + 1000);
  store.done("slack:R1");
  check("done evicts to history (not live)", store.get("slack:R1") == null && store.historyList().some((h) => h.id === "slack:R1"));
  store.ingest("slack", [{ id: "slack:R1", title: "owed reply", ts: 100 }]); // stale re-delivery (ts <= doneAt)
  check("a stale re-ingest does NOT resurrect a done task (done is gone)", store.get("slack:R1") == null);
  store.ingest("slack", [{ id: "slack:R1", title: "owed reply — NEW msg", ts: now() + 5000 }]); // genuinely new
  check("genuinely-NEW activity resurrects the task (watermark semantics)", store.get("slack:R1")?.state === "tray");
  check("resurrected task left the history archive", !store.historyList().some((h) => h.id === "slack:R1"));
  void id;
}

// LINEAR PLAN REVIVE (2026-10-08): an explicit `revive:true` partial re-creates a
// task whose tombstone sits in history (the Plan's sleep/pick/wait on a ticket
// finished in WAKE). Per item, never persisted, never defaulted — a stale ingest
// without it stays gone.
{
  const { store, dir, set, now, deltas } = mk();
  const id = "linear:ENG-127";
  const ref = { source: "linear", key: "ENG-127" };
  store.ingest("linear", [{ id, title: "ENG-127 scorecard", sourceRef: ref }]);
  set(now() + 1000);
  store.done(id);
  // finished, revived, finished again: one archived incarnation (revive spliced
  // the first; restore keeps one per id, so every same-id row must go)
  store.ingest("linear", [{ id, title: "ENG-127 scorecard", sourceRef: ref, revive: true }]);
  store.done(id);
  check("the finished ticket sits in history once",
    store.get(id) == null && store.historyList().filter((h) => h.id === id).length === 1);
  store.ingest("linear", [{ id, title: "ENG-127 scorecard", sourceRef: ref }]);
  check("a stale ingest WITHOUT revive leaves the done ticket gone", store.get(id) == null);
  check("sleep on the missing id is still a noop (the FE treats it as a failure)",
    store.sleep(id, { date: now() + DAY }).noop === true);
  const before = deltas.length;
  store.ingest("linear", [{ id, title: "ENG-127 scorecard", sourceRef: ref, revive: true }]);
  const revived = store.get(id);
  check("revive:true re-creates a fresh live task in tray",
    revived?.state === "tray" && revived.surfaceReason === "new" && deltas.length === before + 1);
  check("revive splices ALL same-id history rows", !store.historyList().some((h) => h.id === id));
  check("the revived task logs 'ingest-revive'", revived.log.at(-1)?.event === "ingest-revive");
  check("revive is never persisted on the entity", !("revive" in revived));
  const slept = store.sleep(id, { date: now() + DAY });
  check("a revived ticket then sleeps for real (no noop)", slept.ok === true && !slept.noop && store.get(id).state === "asleep");
  const seqBefore = store.get(id).seq;
  store.ingest("linear", [{ id, title: "ENG-127 scorecard", sourceRef: ref, revive: true }]);
  check("revive on a LIVE id is a plain merge (state + seq unchanged)",
    store.get(id).state === "asleep" && store.get(id).seq === seqBefore);
  store.shutdown();
  const reloaded = createTaskStore({ stateDir: dir, now, config: { saveDebounceMs: 5 } });
  check("the revived task survives restart live (no history row re-buries it)",
    reloaded.get(id)?.state === "asleep" && !reloaded.historyList().some((h) => h.id === id));
  reloaded.shutdown();
}

// onWake + lastWake (2026-10-08): every dormant->awake transition stamps
// lastWake {at, reason, from} BEFORE its delta and fires onWake(item, {reason,
// from}) once, after it. Capture/ingest births, verbs that stay dormant, and
// restore never fire it. lastWake survives restore.
{
  const dir = path.join(TMP_ROOT, `onwake${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  let t = 20_000_000;
  const activity = new Map();
  const wakes = [];
  const order = [];
  const opts = {
    stateDir: dir,
    now: () => t,
    getActivityTs: (ref) => (ref && activity.has(ref.key) ? activity.get(ref.key) : null),
    onDelta: (item) => order.push(`delta:${item.id}:${item.state}:${item.lastWake?.at ?? "-"}`),
    onWake: (item, ctx) => {
      wakes.push({ id: item.id, state: item.state, ...ctx, lastWake: item.lastWake });
      order.push(`wake:${item.id}`);
    },
    config: { saveDebounceMs: 5 },
  };
  const store = createTaskStore(opts);
  const timer = store.capture({ title: "timer", wakeAt: t + 1000 }).id;
  const plain = store.capture({ title: "plain" }).id;
  store.ingest("linear", [{ id: "linear:X-1", title: "ingested" }]);
  check("capture / wakeAt capture / ingest births never fire onWake", wakes.length === 0);

  t += 1000;
  store.sweep();
  check("a timer return fires onWake ONCE with reason date / from asleep",
    wakes.length === 1 && wakes[0].id === timer && wakes[0].reason === "date" && wakes[0].from === "asleep" &&
      wakes[0].state === "tray");
  check("lastWake is stamped {at, reason, from} on the woken task",
    store.get(timer).lastWake?.at === t && store.get(timer).lastWake?.reason === "date" &&
      store.get(timer).lastWake?.from === "asleep");
  check("the delta already carries lastWake, and onWake runs after it",
    order.indexOf(`delta:${timer}:tray:${t}`) !== -1 &&
      order.indexOf(`delta:${timer}:tray:${t}`) < order.indexOf(`wake:${timer}`));
  store.sweep();
  check("a repeat sweep fires nothing more", wakes.length === 1);
  // The episode's alert is OWED (notified false) until the server marks it.
  check("a fresh wake's alert is owed (lastWake.notified false)", store.get(timer).lastWake?.notified === false);
  const deltasBeforeMark = order.length;
  check("markWakeNotified for a stale episode is a no-op",
    store.markWakeNotified(timer, t - 1).noop === true && store.get(timer).lastWake.notified === false);
  check("markWakeNotified for this episode records it delivered, with no delta",
    store.markWakeNotified(timer, t).ok === true && store.markWakeNotified(timer, t).noop === true &&
      store.get(timer).lastWake.notified === true && order.length === deltasBeforeMark);

  // activity returns: watermark (asleep), signal (waiting), resurface (dropped)
  const refA = { source: "slack", key: "A" };
  activity.set("A", 100);
  const wm = store.capture({ title: "wm", sourceRef: refA }).id;
  store.sleep(wm, { date: t + DAY });
  const refB = { source: "slack", key: "B" };
  activity.set("B", 100);
  const waiting = store.capture({ title: "waiting", sourceRef: refB }).id;
  store.wait(waiting, { who: "quinn", backstop: t + DAY });
  const refC = { source: "slack", key: "C" };
  activity.set("C", 100);
  const dropped = store.capture({ title: "dropped", sourceRef: refC }).id;
  store.drop(dropped);
  check("sleep / wait / drop never fire onWake", wakes.length === 1);
  activity.set("A", 101);
  activity.set("B", 101);
  activity.set("C", 101);
  t += 10;
  store.sweep();
  const byId = new Map(wakes.map((w) => [w.id, w]));
  check("a cool watermark return fires onWake (reason watermark, from asleep)",
    byId.get(wm)?.reason === "watermark" && byId.get(wm)?.from === "asleep");
  check("a waiting signal fires onWake (reason signal, from waiting)",
    byId.get(waiting)?.reason === "signal" && byId.get(waiting)?.from === "waiting");
  check("a dropped resurface fires onWake (reason resurface, from dropped)",
    byId.get(dropped)?.reason === "resurface" && byId.get(dropped)?.from === "dropped");
  check("each transition fired exactly once", wakes.length === 4);

  // hot: a timer reopen, a typed-signal reopen, and the user's manual wake
  const hot = store.hotSignal({ terminalId: "HW", type: "completion", episodeTs: t }).id;
  store.sleep(hot, { date: t + 100 });
  t += 100;
  store.sweep();
  check("a hot timer reopen fires onWake (reason date, state open)",
    wakes.at(-1)?.id === hot && wakes.at(-1)?.reason === "date" && wakes.at(-1)?.state === "open");
  store.sleep(hot, { date: t + DAY });
  store.hotSignal({ terminalId: "HW", type: "waiting-for-input", episodeTs: t + 1 });
  check("a hot typed-signal reopen fires onWake (reason signal)",
    wakes.at(-1)?.id === hot && wakes.at(-1)?.reason === "signal");
  store.sleep(hot, { date: t + DAY });
  store.wake(hot);
  check("the user's hot wake fires onWake with reason manual",
    wakes.at(-1)?.id === hot && wakes.at(-1)?.reason === "manual" && store.get(hot).lastWake?.reason === "manual");
  store.sleep(plain, { date: t + DAY });
  store.pick(plain);
  check("the user's pick of a dormant task fires onWake with reason manual (from asleep)",
    wakes.at(-1)?.id === plain && wakes.at(-1)?.reason === "manual" && wakes.at(-1)?.from === "asleep");
  const count = wakes.length;
  store.pick(timer); // tray -> today: not a dormant->awake transition
  check("a pick of an already-awake task fires nothing", wakes.length === count);

  // a throwing hook never breaks the sweep
  const lastWakeAt = store.get(wm).lastWake.at;
  store.shutdown();
  const restored = createTaskStore({ ...opts, onWake: () => { throw new Error("boom"); }, logger: { warn() {}, info() {} } });
  check("lastWake survives restore (persisted through normalizeItem)",
    restored.get(wm)?.lastWake?.at === lastWakeAt && restored.get(wm)?.lastWake?.reason === "watermark" &&
      restored.get(wm)?.lastWake?.from === "asleep");
  check("an owed alert stays owed across a restart, a delivered one stays delivered",
    restored.get(wm)?.lastWake?.notified === false && restored.get(timer)?.lastWake?.notified === true);
  check("restore fires no onWake", wakes.length === count);
  const late = restored.capture({ title: "late", wakeAt: t + 10 }).id;
  t += 10;
  restored.sweep();
  check("a throwing onWake never breaks the transition", restored.get(late)?.state === "tray");
  check("a fresh capture carries lastWake null", restored.get(restored.capture({ title: "fresh" }).id).lastWake === null);
  restored.shutdown();

  // A lastWake persisted before `notified` existed reads as delivered: a legacy
  // episode never alerts late.
  const legacyDir = path.join(TMP_ROOT, `onwake-legacy${++dirSeq}`);
  fsSync.mkdirSync(legacyDir, { recursive: true });
  fsSync.writeFileSync(path.join(legacyDir, "tasks.json"), JSON.stringify({
    version: 1,
    globalSeq: 1,
    items: [{ id: "manual:legacy", source: "manual", state: "tray", seq: 1, title: "legacy",
      lastWake: { at: 123, reason: "date", from: "asleep" } }],
  }));
  const legacy = createTaskStore({ stateDir: legacyDir, now: () => t, config: { saveDebounceMs: 5 } });
  check("a legacy lastWake without `notified` reads as delivered (never alerts late)",
    legacy.get("manual:legacy")?.lastWake?.notified === true);
  legacy.shutdown();
}

// durable auto-wake: a watermark surface must SCHEDULE a save (a crash before the
// next mutation must not reload the task as still-asleep). Verified via the file.
{
  const dir = path.join(TMP_ROOT, "durable");
  fsSync.mkdirSync(dir, { recursive: true });
  let t = 6_000_000;
  const activity = new Map();
  const store = createTaskStore({
    stateDir: dir,
    now: () => t,
    getActivityTs: (ref) => (ref && activity.has(ref.key) ? activity.get(ref.key) : null),
    config: { saveDebounceMs: 5 },
  });
  const id = store.capture({ title: "durable", sourceRef: { source: "slack", key: "D" } }).id;
  activity.set("D", 100);
  store.sleep(id, { date: t + 100 * DAY, watermark: 100 });
  await sleep(20); // flush the sleep's save
  activity.set("D", 200);
  store.sweep(); // watermark surface — the ONLY save-scheduler on this path is surface()
  await sleep(20); // allow the debounced save to fire
  const onDisk = JSON.parse(fsSync.readFileSync(path.join(dir, "tasks.json"), "utf8"));
  const persisted = onDisk.items.find((i) => i.id === id);
  check("an activity-wake is durably persisted (crash-reload shows awake, not asleep)", persisted && persisted.state === "tray");
}

// sourceRef change bumps seq + emits (P2)
{
  const { store, deltas } = mk();
  store.ingest("slack", [{ localId: "S1", title: "t", sourceRef: { source: "slack", key: "K1" }, ts: 100 }]);
  const seqBefore = store.get("slack:S1").seq;
  const nBefore = deltas.length;
  store.ingest("slack", [{ id: "slack:S1", sourceRef: { source: "slack", key: "K2" }, ts: 100 }]); // ref re-pointed
  const e = store.get("slack:S1");
  check("a sourceRef change re-points the ref", e.sourceRef.key === "K2");
  check("a sourceRef change bumps seq (not silent)", e.seq > seqBefore);
  check("a sourceRef change emits a delta", deltas.length > nBefore);
}

// history cap is configurable + honored (default is large — "searchable forever")
{
  const dir = path.join(TMP_ROOT, "histcap");
  fsSync.mkdirSync(dir, { recursive: true });
  let t = 7_000_000;
  const store = createTaskStore({ stateDir: dir, now: () => t, config: { saveDebounceMs: 5, historyMax: 2 } });
  for (let i = 0; i < 4; i += 1) {
    const id = store.capture({ title: `h${i}` }).id;
    store.done(id);
    t += 1;
  }
  check("history is bounded by the configured cap (no unbounded growth)", store.historyList().length === 2);
}

// DST-safe default "tomorrow": startOfTomorrow must be strictly future + land on
// the NEXT local midnight, even on a fall-back day (25h) where +24h would land
// at 23:00 the same day (and be rejected as past).
{
  // detect a local fall-back around 2026-11-01 (US Pacific etc.); if observed,
  // test the exact regression at 23:30 that day.
  const off = (y, m, d, h) => new Date(y, m, d, h).getTimezoneOffset();
  // a fall-back DAY has its UTC offset INCREASE from midnight to late evening
  // (e.g. LA: PDT 420 -> PST 480). Compare within the day, not day-to-day (noon
  // is already post-transition on both days).
  const fallsBack = off(2026, 10, 1, 0) < off(2026, 10, 1, 23);
  if (fallsBack) {
    const s = mk();
    s.set(new Date(2026, 10, 1, 23, 30, 0).getTime()); // fall-back day, after the old +24h target
    const id = s.store.capture({ title: "dst" }).id;
    const res = s.store.sleep(id, {}); // default tomorrow
    check("DST fall-back: default 'tomorrow' is accepted (not rejected as past)", res.ok === true);
    check("DST fall-back: default lands on the NEXT local midnight (> now)", s.store.get(id).trigger.date > s.now());
    const d = new Date(s.store.get(id).trigger.date);
    check("DST fall-back: default is a local midnight of the next day", d.getHours() === 0 && d.getDate() === 2);
  } else {
    check("DST fall-back test skipped (machine TZ has no fall-back on 2026-11-01)", true);
  }
  // general invariant (any TZ): default tomorrow is a strictly-future next midnight
  const { store: s2, set, now } = mk();
  set(new Date(2026, 6, 14, 22, 15, 0).getTime());
  const gid = s2.capture({ title: "g" }).id;
  s2.sleep(gid, {});
  const gd = new Date(s2.get(gid).trigger.date);
  check("default tomorrow is strictly future + local midnight", s2.get(gid).trigger.date > now() && gd.getHours() === 0);
}

// ===========================================================================
// THE HOT LANE (design §The hot lane) — typed events, dedupe-per-terminal, the
// three-tier clear model (manual / auto-on-resume / never-on-engagement),
// dim-on-touch, oldest-top STABLE ordering, lane bridges, and the load-bearing
// "never a timer / never clears on engagement / bounded by live terminals".
// ===========================================================================
{
  const { store, advance } = mk();
  const { id: id1 } = store.hotSignal({ terminalId: "T1", type: "completion", title: "claude · alpha" });
  check("hotSignal(completion) opens a hot loop (lane hot, state open, typed)",
    store.get(id1).lane === "hot" && store.get(id1).state === "open" && store.get(id1).hotType === "completion");
  check("a hot loop holds NO timer date (never expires on a clock — rejected guardrail)", store.get(id1).trigger.date == null);
  check("a hot loop carries its terminal as the sourceRef", store.get(id1).sourceRef.source === "agent" && store.get(id1).sourceRef.key === "T1");
  check("a hot loop is NOT in the cool tray/today (its own surface)", store.trayOrdered().length === 0 && store.todayOrdered().length === 0);
  check("hotOrdered surfaces it", store.hotOrdered().length === 1 && store.hotOrdered()[0].id === id1);
  check("assertInvariants clean with a hot loop", store.assertInvariants().length === 0);

  // dedupe by terminal: a re-fire updates IN PLACE (position anchor stable)
  const createdBefore = store.get(id1).createdAt;
  advance(1000);
  const r2 = store.hotSignal({ terminalId: "T1", type: "waiting-for-input", title: "claude · alpha" });
  check("re-fire dedupes by terminal (same id, refire, no stacking)", r2.id === id1 && r2.refire === true && store.hotOrdered().length === 1);
  check("re-fire updates the type in place", store.get(id1).hotType === "waiting-for-input");
  check("re-fire keeps the ORIGINAL position anchor (createdAt unchanged)", store.get(id1).createdAt === createdBefore);

  // dim-on-touch; re-fire re-brightens; both IN PLACE
  store.touchHot(id1);
  check("touchHot dims in place (hotDim, still open)", store.get(id1).hotDim === true && store.get(id1).state === "open");
  store.hotSignal({ terminalId: "T1", type: "waiting-for-input", title: "claude · alpha" });
  check("re-fire re-brightens a touched loop in place", store.get(id1).hotDim === false && store.get(id1).createdAt === createdBefore);
  store.touchHot(id1);
  const quiet = store.hotSignal({
    terminalId: "T1",
    type: "waiting-for-input",
    title: "claude · alpha",
    episodeTs: Date.now() + 50,
    quiet: true,
  });
  check("quiet re-fire keeps a touched loop dim",
    quiet.quiet === true && store.get(id1).hotDim === true);
}

// Temporary terminal `s` shortcut: atomically mint the canonical hot identity
// DIRECTLY asleep. Generic capture still cannot forge this shape (P2d below).
{
  const { store, activity, deltas, now, advance } = mk();
  const beforeBad = store.stats();
  const bad = store.hotSleep({
    terminalId: "SYNTH",
    title: "codex · sleep shortcut",
    date: now() - 1,
  });
  check("hotSleep rejects a past date before mutating anything",
    bad.ok === false &&
      bad.reason === "invalid-date" &&
      store.get("hot:SYNTH") == null &&
      store.stats().globalSeq === beforeBad.globalSeq &&
      deltas.length === 0);

  activity.set("SYNTH", 4242);
  const wakeAt = now() + DAY;
  const created = store.hotSleep({
    terminalId: "SYNTH",
    title: "codex · sleep shortcut",
    date: wakeAt,
    episodeTs: 4200,
  });
  const item = store.get(created.id);
  check("hotSleep creates the stable terminal identity directly asleep",
    created.ok === true &&
      created.id === "hot:SYNTH" &&
      created.state === "asleep" &&
      item?.source === "agent" &&
      item?.sourceRef?.source === "agent" &&
      item?.sourceRef?.key === "SYNTH" &&
      item?.lane === "hot" &&
      item?.state === "asleep" &&
      item?.hotType === "completion" &&
      item?.hotClear === "manual" &&
      item?.hotEpisodeTs === 4200 &&
      item?.hotDim === false &&
      item?.title === "codex · sleep shortcut" &&
      item?.surfaceReason === "hot");
  check("hotSleep captures one finite return + activity watermark",
    item?.trigger?.date === wakeAt &&
      item?.trigger?.watermark === 4242 &&
      item?.trigger?.who == null &&
      item?.trigger?.anchored === false &&
      Number.isFinite(item?.stateTimes?.sleptAt));
  check("hotSleep emits exactly one asleep delta (never a transient open event)",
    deltas.length === 1 &&
      deltas[0].id === "hot:SYNTH" &&
      deltas[0].state === "asleep" &&
      store.hotOrdered().length === 0);
  check("hotSleep's dormant hot shape satisfies every invariant",
    store.assertInvariants().length === 0);

  advance(DAY);
  store.sweep();
  check("a synthetic terminal sleep returns through the ordinary hot lane",
    store.get("hot:SYNTH")?.state === "open" &&
      store.get("hot:SYNTH")?.lane === "hot" &&
      store.get("hot:SYNTH")?.trigger?.date == null);

  store.done("hot:SYNTH");
  check("clearing a synthetic sleep archives its stable hot id",
    store.historyList().some((entry) => entry.id === "hot:SYNTH"));
  const reborn = store.hotSleep({
    terminalId: "SYNTH",
    title: "codex · renamed terminal",
    date: now() + DAY,
  });
  check("a new terminal sleep replaces the old history tombstone",
    reborn.id === "hot:SYNTH" &&
      store.get(reborn.id)?.state === "asleep" &&
      !store.historyList().some((entry) => entry.id === "hot:SYNTH"));

  const race = store.hotSignal({
    terminalId: "RACE",
    type: "waiting-for-input",
    title: "old label",
  }).id;
  const raceSleep = store.hotSleep({
    terminalId: "RACE",
    title: "current server label",
    date: now() + DAY,
    episodeTs: 4300,
  });
  check("hotSleep preserves a real event that wins the editor race",
    raceSleep.id === race &&
      store.get(race)?.state === "asleep" &&
      store.get(race)?.hotType === "waiting-for-input" &&
      store.get(race)?.hotClear === "auto-on-resume" &&
      store.get(race)?.hotEpisodeTs === 4300 &&
      store.get(race)?.title === "current server label");

  const cooled = store.hotSignal({
    terminalId: "COOL-OWNER",
    type: "completion",
  }).id;
  store.pick(cooled);
  const coolState = store.get(cooled).state;
  const rejected = store.hotSleep({
    terminalId: "COOL-OWNER",
    title: "must not overwrite",
    date: now() + DAY,
  });
  check("hotSleep cannot overwrite a stable id deliberately bridged to cool",
    rejected.ok === false &&
      rejected.reason === "owned-cool" &&
      store.get(cooled)?.lane === "cool" &&
      store.get(cooled)?.state === coolState);
}

// Episode tokens make floor/spool delivery monotonic. A duplicate or late event
// cannot undo a deliberate sleep/review, and a cool-bridged owner records (but
// does not surface) the newest terminal episode it absorbed.
{
  const { store, now } = mk();
  const slept = store.hotSleep({
    terminalId: "EP-SLEEP",
    title: "sleep stays put",
    date: now() + DAY,
    episodeTs: 800,
  });
  const duplicate = store.hotSignal({
    terminalId: "EP-SLEEP",
    type: "waiting-for-input",
    title: "must not replace",
    episodeTs: 800,
  });
  check(
    "same-episode hotSignal cannot wake or rewrite an explicitly slept loop",
    duplicate.noop === true &&
      duplicate.reason === "duplicate-episode" &&
      store.get(slept.id)?.state === "asleep" &&
      store.get(slept.id)?.hotType === "completion" &&
      store.get(slept.id)?.title === "sleep stays put",
  );
  const stale = store.hotSignal({
    terminalId: "EP-SLEEP",
    type: "waiting-for-input",
    episodeTs: 700,
  });
  check(
    "older hotSignal cannot regress or wake a newer slept episode",
    stale.reason === "stale-episode" &&
      store.get(slept.id)?.state === "asleep" &&
      store.get(slept.id)?.hotEpisodeTs === 800,
  );
  const newer = store.hotSignal({
    terminalId: "EP-SLEEP",
    type: "waiting-for-input",
    title: "new episode",
    episodeTs: 900,
  });
  check(
    "strictly newer hotSignal wakes the sleep and advances its episode",
    newer.woke === true &&
      store.get(slept.id)?.state === "open" &&
      store.get(slept.id)?.hotType === "waiting-for-input" &&
      store.get(slept.id)?.hotEpisodeTs === 900,
  );
  store.touchHot(slept.id);
  store.hotSignal({
    terminalId: "EP-SLEEP",
    type: "completion",
    title: "late old event",
    episodeTs: 850,
  });
  check(
    "late older event cannot re-brighten or replace an open newer loop",
    store.get(slept.id)?.hotDim === true &&
      store.get(slept.id)?.hotType === "waiting-for-input" &&
      store.get(slept.id)?.title === "new episode" &&
      store.get(slept.id)?.hotEpisodeTs === 900,
  );

  const recovered = store.hotSignal({
    terminalId: "EP-RECOVERED",
    type: "completion",
    episodeTs: 1000,
  }).id;
  const staleRecoveryMarker = store.hotSignal({
    terminalId: "EP-RECOVERED",
    type: "completion",
    recoveredPulse: true,
    episodeTs: 999,
  });
  check(
    "an older recovered replay cannot mark a newer live loop as recovered",
    staleRecoveryMarker.reason === "stale-episode" &&
      store.get(recovered)?.recoveredPulse === false,
  );
  const equalRecoveryMarker = store.hotSignal({
    terminalId: "EP-RECOVERED",
    type: "completion",
    recoveredPulse: true,
    episodeTs: 1000,
  });
  check(
    "an equal-episode replay repairs the recovered marker in place",
    equalRecoveryMarker.reason === "duplicate-episode" &&
      store.get(recovered)?.recoveredPulse === true &&
      store.get(recovered)?.hotEpisodeTs === 1000,
  );

  const cooled = store.hotSignal({
    terminalId: "EP-COOL",
    type: "completion",
    episodeTs: 100,
  }).id;
  store.pick(cooled);
  const cooledState = store.get(cooled).state;
  const absorbed = store.hotSignal({
    terminalId: "EP-COOL",
    type: "waiting-for-input",
    episodeTs: 200,
  });
  check(
    "cool-bridged owner absorbs a newer episode token without resurfacing hot",
    absorbed.reason === "owned-cool" &&
      store.get(cooled)?.lane === "cool" &&
      store.get(cooled)?.state === cooledState &&
      store.get(cooled)?.hotEpisodeTs === 200,
  );
  store.hotSignal({
    terminalId: "EP-COOL",
    type: "completion",
    episodeTs: 150,
  });
  check(
    "an older suppressed signal cannot regress a cool owner's episode token",
    store.get(cooled)?.hotEpisodeTs === 200,
  );

  const cleared = store.hotSignal({
    terminalId: "EP-HISTORY",
    type: "completion",
    episodeTs: 1000,
  }).id;
  store.done(cleared);
  const delayedReplay = store.hotSignal({
    terminalId: "EP-HISTORY",
    type: "completion",
    episodeTs: 1000,
  });
  check(
    "same/older episode replay cannot resurrect a manually cleared history tombstone",
    delayedReplay.reason === "historical-episode" &&
      store.get(cleared) == null &&
      store.historyList().some((entry) => entry.id === cleared),
  );
  const nextEpisode = store.hotSignal({
    terminalId: "EP-HISTORY",
    type: "completion",
    episodeTs: 1001,
  });
  check(
    "strictly newer episode reopens a cleared history tombstone",
    nextEpisode.id === cleared &&
      store.get(cleared)?.hotEpisodeTs === 1001 &&
      !store.historyList().some((entry) => entry.id === cleared),
  );

  const newerWait = store.hotSignal({
    terminalId: "EP-RUNNING",
    type: "waiting-for-input",
    episodeTs: 2000,
    signalKey: "wait-key",
    signalMtimeMs: 1999.25,
  }).id;
  const oldRunning = store.hotResume("EP-RUNNING", 1999);
  check(
    "an older running WAL cannot clear a newer waiting episode",
    oldRunning.reason === "stale-episode" &&
      store.get(newerWait)?.hotType === "waiting-for-input" &&
      store.get(newerWait)?.hotEpisodeTs === 2000,
  );
  check(
    "a running outcome at the waiting boundary may clear that episode",
    store.hotResume("EP-RUNNING", 2000, "running-key", 1999.75).cleared === true &&
      store.get(newerWait) == null &&
      store.historyList().find((item) => item.id === newerWait)
        ?.hotSignalKey === "running-key" &&
      store.historyList().find((item) => item.id === newerWait)
        ?.hotSignalMtimeMs === 1999.75,
  );

  const unjournaledResume = store.hotSignal({
    terminalId: "EP-UNJOURNALED-RESUME",
    type: "waiting-for-input",
    episodeTs: 2100,
    signalKey: "original-wait-key",
    signalMtimeMs: 2099.5,
  }).id;
  store.hotResume("EP-UNJOURNALED-RESUME");
  const unjournaledHistory = store
    .historyList()
    .find((item) => item.id === unjournaledResume);
  check(
    "an unjournaled resume preserves the accepted waiting identity in history",
    unjournaledHistory?.hotEpisodeTs === 2100 &&
      unjournaledHistory?.hotSignalKey === "original-wait-key" &&
      unjournaledHistory?.hotSignalMtimeMs === 2099.5,
  );

  const frozenNow = 12_345;
  const waitingUpdatedAt = new Date(
    nextAgentActivityTimestampMs(null, frozenNow),
  ).toISOString();
  const waitingEpisode = Date.parse(waitingUpdatedAt);
  const sameMs = store.hotSignal({
    terminalId: "EP-SAME-MS",
    type: "waiting-for-input",
    episodeTs: waitingEpisode,
  }).id;
  store.hotResume("EP-SAME-MS", waitingEpisode);
  const finishedEpisode = nextAgentActivityTimestampMs(
    waitingUpdatedAt,
    frozenNow,
  );
  const sameMsCompletion = store.hotSignal({
    terminalId: "EP-SAME-MS",
    type: "completion",
    episodeTs: finishedEpisode,
  });
  check(
    "same-wall-ms waiting -> clear -> finished receives a newer completion episode",
    finishedEpisode === waitingEpisode + 1 &&
      sameMsCompletion.id === sameMs &&
      store.get(sameMs)?.hotType === "completion" &&
      store.get(sameMs)?.hotEpisodeTs === finishedEpisode,
  );
}

// HISTORY-first persistence makes a split rename recoverable, not impossible.
// Resolve duplicate stable ids by seq before serving: a newer/equal archive is
// an acknowledged clear; a newer live row is a subsequent reopen.
{
  const { store, dir, now } = mk();
  const id = store.hotSignal({
    terminalId: "SPLIT-CLEAR",
    type: "completion",
    episodeTs: 3000,
  }).id;
  store.flush();
  const staleLive = fsSync.readFileSync(path.join(dir, "tasks.json"));
  store.done(id);
  store.flush();
  const newestHistorySeq = store.historyList().find((item) => item.id === id)?.seq;
  store.shutdown();
  fsSync.writeFileSync(path.join(dir, "tasks.json"), staleLive);

  const restored = createTaskStore({
    stateDir: dir,
    now,
    config: { saveDebounceMs: 5 },
  });
  check(
    "split clear: newer history wins over stale live and cannot resurrect",
    restored.get(id) == null &&
      restored.historyList().filter((item) => item.id === id).length === 1,
  );
  const afterRepair = restored.capture({ title: "seq after history-only commit" });
  check(
    "split clear: history participates in the restored global seq floor",
    restored.get(afterRepair.id)?.seq > newestHistorySeq,
  );
  restored.shutdown();
}
{
  const { store, dir, now } = mk();
  const id = store.hotSignal({
    terminalId: "SPLIT-REOPEN",
    type: "completion",
    episodeTs: 4000,
  }).id;
  store.done(id);
  store.flush();
  const staleHistory = fsSync.readFileSync(
    path.join(dir, "tasks-history.json"),
  );
  store.hotSignal({
    terminalId: "SPLIT-REOPEN",
    type: "completion",
    episodeTs: 4001,
  });
  store.flush();
  store.shutdown();
  fsSync.writeFileSync(path.join(dir, "tasks-history.json"), staleHistory);

  const restored = createTaskStore({
    stateDir: dir,
    now,
    config: { saveDebounceMs: 5 },
  });
  check(
    "split reopen: newer live wins over stale history tombstone",
    restored.get(id)?.hotEpisodeTs === 4001 &&
      !restored.historyList().some((item) => item.id === id),
  );
  restored.shutdown();
}

// three-tier clear model (manual / auto-on-resume / never-on-engagement)
{
  const { store } = mk();
  // auto-on-resume: waiting-for-input clears when the agent RESUMES RUNNING
  const w = store.hotSignal({ terminalId: "W", type: "waiting-for-input" }).id;
  const res = store.hotResume("W");
  check("hotResume auto-clears a waiting-for-input loop (the proven outcome-transition)", res.cleared === true && store.get(w) == null);
  check("the cleared loop is archived (searchable), never silently lost", store.historyList().some((h) => h.id === "hot:W"));

  // completion has NO auto-clear transition -> manual only
  const c = store.hotSignal({ terminalId: "C", type: "completion" }).id;
  check("hotResume does NOT clear a completion loop (manual-clear only)", store.hotResume("C").cleared !== true && store.get(c).state === "open");
  // engagement (touch) NEVER clears — the whole failure this lane prevents
  store.touchHot(c);
  check("engagement (touch) NEVER clears a loop (engaging != closing)", store.get(c).state === "open");
  store.done(c);
  check("done manually clears a hot loop", store.get(c) == null && store.historyList().some((h) => h.id === "hot:C"));

  // drop on a hot loop is a PLAIN clear (not a lingering cool watermark-dismiss)
  const d = store.hotSignal({ terminalId: "D", type: "completion" }).id;
  store.drop(d);
  check("drop on a hot loop CLEARS to history (not a lingering dropped item)",
    store.get(d) == null && store.historyList().some((h) => h.id === "hot:D"));
}

// ONLY THE USER ENDS A SLEEP (2026-10-08, decision 5 — reverses the 2026-07-28
// "a submitted line clears any slept loop" rule): a SLEPT hot loop is never
// cleared by typing in its terminal (hotInput) or by agent resume evidence
// (hotResume), and its agent-activity watermark (which the user's own typing moves)
// no longer wakes it. It returns on its DATE; once OPEN again, input clears it.
{
  const { store, activity, set, now } = mk();
  const c = store.hotSignal({ terminalId: "SLP", type: "completion" }).id;
  activity.set("SLP", now()); // a baseline activity cursor -> the sleep watermark
  const due = now() + DAY;
  store.sleep(c, { date: due });
  check("a slept hot loop stays hot-origin (lane hot, state asleep)",
    store.get(c).lane === "hot" && store.get(c).state === "asleep");
  const typed = store.hotInput("SLP");
  check("hotInput leaves a SLEPT completion loop asleep (only the user ends a sleep)",
    typed.noop === true && typed.cleared !== true && store.get(c)?.state === "asleep" &&
      !store.historyList().some((h) => h.id === "hot:SLP"));
  check("a fenced hotInput leaves a slept loop asleep too",
    store.hotInput("SLP", { submittedAtMs: now() + 1 }).noop === true && store.get(c)?.state === "asleep");
  // The user's own typing moves the terminal's activity cursor past the watermark
  activity.set("SLP", now() + 10 * 1000);
  set(now() + 20 * 1000);
  store.sweep();
  check("a slept HOT loop ignores its activity watermark (no false wake on the user's typing)",
    store.get(c)?.state === "asleep" && store.get(c).lastWake == null);
  set(due);
  store.sweep();
  check("the slept hot loop returns on its DATE",
    store.get(c)?.state === "open" && store.get(c).lane === "hot" && store.get(c).lastWake?.reason === "date");
  check("once OPEN again, a submitted line clears it as before",
    store.hotInput("SLP").cleared === true && store.get(c) == null &&
      store.historyList().some((h) => h.id === "hot:SLP"));
}

// A genuinely newer typed episode still reopens a slept hot loop (hotSignal,
// unchanged) — the watermark no longer does.
{
  const { store, activity, set, now } = mk();
  const c = store.hotSignal({ terminalId: "SLP2", type: "completion", episodeTs: now() }).id;
  activity.set("SLP2", now());
  store.sleep(c, { date: now() + DAY });
  activity.set("SLP2", now() + 5 * 1000);
  set(now() + 6 * 1000);
  store.sweep();
  check("activity alone does NOT reopen a slept hot loop", store.get(c).state === "asleep");
  const woke = store.hotSignal({ terminalId: "SLP2", type: "completion", episodeTs: now() });
  check("a newer typed episode reopens it hot (reason signal)",
    woke.woke === true && store.get(c).state === "open" && store.get(c).lastWake?.reason === "signal");
}

// A QUIET hot signal never ends a sleep (2026-10-08 review): a later Cursor turn
// in a conversation that already surfaced, or a dismissed dialog's quiet
// restore, alerts on neither card, so reopening would end the user's sleep with
// no alert at all. It records the episode (as an open loop's quiet re-fire does)
// and the loop stays asleep until its date, their wake, or a non-quiet signal.
{
  const { store, now, advance } = mk();
  const T0 = now();
  const id = store.hotSignal({ terminalId: "QS", type: "completion", episodeTs: T0 }).id;
  store.sleep(id, { date: now() + DAY });
  advance(1000);
  const T1 = now();
  const quiet = store.hotSignal({
    terminalId: "QS", type: "completion", episodeTs: T1, signalKey: "k1", signalMtimeMs: T1,
    title: "later turn", quiet: true,
  });
  check("a QUIET signal leaves a slept hot loop asleep (no silent reopen)",
    quiet.asleep === true && quiet.woke !== true && store.get(id).state === "asleep" &&
      store.get(id).lastWake == null, JSON.stringify(quiet));
  check("... and records its episode like an open loop's quiet re-fire",
    store.get(id).hotEpisodeTs === T1 && store.get(id).hotSignalKey === "k1" &&
      store.get(id).hotSignalMtimeMs === T1 && store.get(id).title === "later turn" &&
      store.get(id).log.some((e) => e.event === "hot-quiet-asleep"));
  const replay = store.hotSignal({ terminalId: "QS", type: "completion", episodeTs: T1 });
  check("a non-quiet replay of that recorded episode is a duplicate (still asleep)",
    replay.reason === "duplicate-episode" && store.get(id).state === "asleep");
  advance(1000);
  const fresh = store.hotSignal({ terminalId: "QS", type: "completion", episodeTs: now() });
  check("a genuinely newer NON-quiet signal still reopens it (reason signal)",
    fresh.woke === true && store.get(id).state === "open" && store.get(id).lastWake?.reason === "signal");
  const w = store.hotSignal({ terminalId: "QR", type: "waiting-for-input", episodeTs: now() }).id;
  store.sleep(w, { date: now() + DAY });
  advance(10);
  store.hotSignal({ terminalId: "QR", type: "completion", episodeTs: now(), quiet: true });
  check("a quiet restore (dialog dismissed: waiting -> finished) keeps a slept loop asleep, now a manual completion",
    store.get(w).state === "asleep" && store.get(w).hotType === "completion" && store.get(w).hotClear === "manual");
}

// A date (or wake) reopen never carries auto-on-resume across a sleep (2026-10-08
// review): the user sleeps a waiting-for-input loop, answers anyway, the agent runs
// through the sleep; at the date the loop reopens MANUAL-clear, so that run's
// next busy sample (an unfenced hotResume) cannot clear the alarm as it rings.
// A new typed waiting signal re-arms the policy.
{
  const { store, now, advance } = mk();
  const id = store.hotSignal({ terminalId: "DR", type: "waiting-for-input", episodeTs: now() }).id;
  check("an open waiting-for-input loop is auto-on-resume", store.get(id).hotClear === "auto-on-resume");
  store.sleep(id, { date: now() + 30 * 60_000 });
  check("a resume during the sleep is a no-op", store.hotResume("DR").noop === true && store.get(id).state === "asleep");
  advance(30 * 60_000);
  store.sweep();
  check("the date reopens it hot, still waiting-for-input, but MANUAL-clear",
    store.get(id).state === "open" && store.get(id).lastWake?.reason === "date" &&
      store.get(id).hotType === "waiting-for-input" && store.get(id).hotClear === "manual");
  check("the agent's next busy sample (an unfenced hotResume) does NOT clear the woken alarm",
    store.hotResume("DR").reason === "no-auto-clear" && store.get(id)?.state === "open");
  advance(1000);
  store.hotSignal({ terminalId: "DR", type: "waiting-for-input", episodeTs: now() });
  check("a NEW typed waiting signal re-arms auto-on-resume", store.get(id).hotClear === "auto-on-resume");
  advance(1000);
  check("... and a resume after it clears the loop", store.hotResume("DR", now()).cleared === true && store.get(id) == null);
}

// ... unless its terminal is STILL blocked on the prompt (2026-10-08 re-review):
// the user answering it then (Enter on an option or a number key, which never
// reach hotInput) is the resume that clears the woken loop, as for any open
// waiting loop. Manual-clear there brought back the 2026-10-05 stuck "waiting
// for you" (an idle terminal whose dialog was answered).
{
  const { store, now, advance, waiting } = mk();
  const id = store.hotSignal({ terminalId: "SW", type: "waiting-for-input", episodeTs: now() }).id;
  store.sleep(id, { date: now() + 30 * 60_000 });
  waiting.add("SW");
  advance(30 * 60_000);
  store.sweep();
  check("a date reopen of a loop whose terminal still waits keeps auto-on-resume",
    store.get(id)?.state === "open" && store.get(id).lastWake?.reason === "date" &&
      store.get(id).hotClear === "auto-on-resume");
  check("resume evidence from before that reopen still no-ops (before-reopen)",
    store.hotResume("SW", now() - 1, null, now() - 1).reason === "before-reopen" && store.get(id)?.state === "open");
  advance(1000);
  check("the user's answer after the reopen (a resume) clears it",
    store.hotResume("SW", now(), null, now()).cleared === true && store.get(id) == null);

  const m = store.hotSignal({ terminalId: "SWM", type: "waiting-for-input", episodeTs: now() }).id;
  store.sleep(m, { date: now() + DAY });
  waiting.add("SWM");
  store.wake(m);
  check("the user's wake of a still-blocked prompt reopens it auto-on-resume",
    store.get(m)?.lastWake?.reason === "manual" && store.get(m).hotClear === "auto-on-resume");
  advance(10);
  check("... and the prompt-gone resume after it clears it (no stuck waiting)",
    store.hotResume("SWM").cleared === true && store.get(m) == null);

  const c = store.hotSignal({ terminalId: "SWC", type: "completion", episodeTs: now() }).id;
  store.sleep(c, { date: now() + 60_000 });
  waiting.add("SWC");
  advance(60_000);
  store.sweep();
  check("a completion loop stays manual-clear even on a waiting terminal",
    store.get(c)?.state === "open" && store.get(c).hotClear === "manual");
}
{
  const { store, now, advance } = mk({ isHotWaiting: () => { throw new Error("boom"); } });
  const id = store.hotSignal({ terminalId: "SWT", type: "waiting-for-input", episodeTs: now() }).id;
  store.sleep(id, { date: now() + 60_000 });
  advance(60_000);
  store.sweep();
  check("a throwing isHotWaiting fails closed: the reopen is manual-clear",
    store.get(id)?.state === "open" && store.get(id).hotClear === "manual");
}

// An early ACTIVITY wake keeps the user's date owed (2026-10-08 re-review): the
// tray task rings then as a new date episode, unless they moved it first. Its
// source's DND (or their own Slack reaction, which a watch cannot tell apart)
// otherwise used the alarm up silently.
{
  const wakes = [];
  const { store, activity, now, advance, dir } = mk({ onWake: (item, ctx) => wakes.push({ id: item.id, ...ctx }) });
  activity.set("OA", 100);
  const id = store.capture({ title: "owed alarm", sourceRef: { source: "slack", key: "OA" } }).id;
  const date = now() + 6 * 3600_000;
  store.sleep(id, { date });
  advance(60_000);
  activity.set("OA", 101);
  store.sweep();
  check("an early activity wake surfaces it (watermark) and keeps the date owed",
    store.get(id).state === "tray" && store.get(id).surfaceReason === "watermark" &&
      store.get(id).alarmAt === date && wakes.length === 1 && wakes[0].reason === "watermark");
  advance(date - now() - 1);
  store.sweep();
  check("nothing rings before the owed date", wakes.length === 1);
  advance(1);
  store.sweep();
  const rung = store.get(id);
  check("the owed date rings from the tray: a new date episode, alert owed, alarm spent",
    wakes.length === 2 && wakes[1].reason === "date" && wakes[1].from === "tray" &&
      rung.state === "tray" && rung.lastWake?.reason === "date" && rung.lastWake.at === date &&
      rung.lastWake.notified === false && rung.alarmAt == null && rung.surfaceReason === "date");
  advance(DAY);
  store.sweep();
  check("it rings once", wakes.length === 2);
  check("the owed date persists", store.flush().ok === true &&
    createTaskStore({ stateDir: dir, config: { saveDebounceMs: 5 } }).get(id)?.alarmAt == null);

  activity.set("OB", 100);
  const moved = store.capture({ title: "moved first", sourceRef: { source: "slack", key: "OB" } }).id;
  const movedDate = now() + 3600_000;
  store.sleep(moved, { date: movedDate });
  activity.set("OB", 101);
  store.sweep();
  check("a second early wake owes its date too", store.get(moved).alarmAt === movedDate);
  check("... which survives a restore", store.flush().ok === true &&
    createTaskStore({ stateDir: dir, config: { saveDebounceMs: 5 } }).get(moved)?.alarmAt === movedDate);
  store.pick(moved);
  const wakesBefore = wakes.length;
  advance(3600_000);
  store.sweep();
  check("a task the user moved out of the tray never rings its owed date",
    wakes.length === wakesBefore && store.get(moved).alarmAt == null && store.get(moved).state === "today");

  activity.set("OC", 100);
  const late = store.capture({ title: "date first", sourceRef: { source: "slack", key: "OC" } }).id;
  store.sleep(late, { date: now() + 60_000 });
  advance(60_000);
  activity.set("OC", 101);
  store.sweep();
  check("a sweep that sees a due date AND activity returns it as a date wake, owing nothing",
    store.get(late).lastWake?.reason === "date" && store.get(late).alarmAt == null);
}

// Input/resume made while a loop slept never ends it after its date or the
// user's wake reopens it (2026-10-08 review): a claude-submit whose hook lands just
// after the date, or a spool replayed after boot's first sweep reopened it.
// hotInput's submittedAtMs and hotResume's evidence time are fenced at
// lastWake.at; a SIGNAL reopen stays fenced by its own episode token instead.
{
  const { store, now, advance } = mk();
  const T0 = now();
  const id = store.hotSignal({ terminalId: "FN", type: "completion", episodeTs: T0, signalMtimeMs: T0 }).id;
  store.sleep(id, { date: T0 + 60_000 });
  advance(30_000);
  const typedDuringSleep = now();
  check("a submit while asleep is a no-op", store.hotInput("FN", { submittedAtMs: typedDuringSleep }).noop === true);
  advance(30_000);
  store.sweep();
  const reopenAt = store.get(id).lastWake?.at;
  check("the date reopened it", store.get(id).state === "open" && reopenAt === now());
  advance(1500);
  const late = store.hotInput("FN", { submittedAtMs: typedDuringSleep });
  check("a late-delivered submit typed during the sleep does NOT clear the reopened loop (before-reopen)",
    late.noop === true && late.reason === "before-reopen" && store.get(id)?.state === "open", JSON.stringify(late));
  check("a submit at the reopen instant is still before it",
    store.hotInput("FN", { submittedAtMs: reopenAt }).reason === "before-reopen" && store.get(id)?.state === "open");
  check("a submit after the reopen clears it",
    store.hotInput("FN", { submittedAtMs: reopenAt + 1 }).cleared === true && store.get(id) == null);

  const sg = store.hotSignal({ terminalId: "SG", type: "completion", episodeTs: now(), signalMtimeMs: now() }).id;
  store.sleep(sg, { date: now() + DAY });
  advance(1000);
  const E1 = now();
  advance(5000); // the waiting WAL is replayed later (a boot)
  store.hotSignal({ terminalId: "SG", type: "waiting-for-input", episodeTs: E1, signalMtimeMs: E1 });
  check("a replayed waiting signal reopened the slept loop (reason signal, arrival after its episode)",
    store.get(sg).lastWake?.reason === "signal" && store.get(sg).lastWake.at > E1 + 1000);
  check("a submit between that episode and its arrival still clears it (a signal reopen is token-fenced)",
    store.hotInput("SG", { submittedAtMs: E1 + 1000 }).cleared === true && store.get(sg) == null);

  const r = store.hotSignal({ terminalId: "RF", type: "waiting-for-input", episodeTs: now() }).id;
  store.sleep(r, { date: now() + 60_000 });
  advance(60_000);
  store.sweep();
  const rAt = store.get(r).lastWake?.at;
  store.hotSignal({ terminalId: "RF", type: "waiting-for-input" }); // re-armed without an episode token
  check("a token-less re-fire re-arms auto-on-resume on the date-reopened loop", store.get(r).hotClear === "auto-on-resume");
  const early = store.hotResume("RF", rAt - 10, null, rAt - 10);
  check("resume evidence timed at/before the reopen is a no-op (before-reopen)",
    early.reason === "before-reopen" && store.get(r)?.state === "open", JSON.stringify(early));
  advance(10);
  check("resume evidence after the reopen clears it",
    store.hotResume("RF", now(), null, now()).cleared === true && store.get(r) == null);
}

// An AGENT-terminal task never wakes on activity in ANY lane (2026-10-08 review,
// decision 5 generalized): its cursor is the terminal's activity ts, which the
// user's typing moves as often as the agent does, and the agent's own card covers
// its events. Asleep/waiting/parked return by date only; a dropped one keeps its
// once-only resurface.
{
  const agentRef = { source: "agent", key: "T1" };
  const base = { lane: "cool", sourceRef: agentRef, trigger: { watermark: 100, date: 10_000 } };
  for (const [state, timer] of [["asleep", "date"], ["waiting", "backstop"], ["parked", "parole"]]) {
    check(`engine: an agent-ref ${state} task ignores activity past its watermark`,
      evaluateReturn({ ...base, state }, { now: 5000, activityTs: 200 }).returns === false);
    check(`engine: ... and still returns on its ${timer}`,
      evaluateReturn({ ...base, state }, { now: 10_000, activityTs: 200 }).reason === timer);
  }
  check("engine: a dropped agent-ref task keeps its once-only resurface",
    evaluateReturn({ ...base, state: "dropped" }, { now: 5000, activityTs: 200 }).reason === "resurface");
  check("engine: a non-agent waiting task still signal-wakes on activity",
    evaluateReturn({ ...base, sourceRef: { source: "slack", key: "C" }, state: "waiting" }, { now: 5000, activityTs: 200 })
      .reason === "signal");

  const { store, activity, now, advance } = mk();
  activity.set("PK", now());
  const p = store.hotSignal({ terminalId: "PK", type: "completion" }).id;
  store.pick(p);
  store.sleep(p, { date: now() + DAY });
  activity.set("WT", now());
  const wt = store.hotSignal({ terminalId: "WT", type: "waiting-for-input" }).id;
  store.wait(wt, { who: "agent", backstop: now() + 2 * DAY });
  advance(60_000);
  activity.set("PK", now()); // the user types in that terminal
  activity.set("WT", now()); // the agent the wait was captured on finishes
  store.sweep();
  check("a picked-then-slept agent loop (cool lane) does NOT wake on its terminal's activity",
    store.get(p).state === "asleep" && store.get(p).lane === "cool" && store.get(p).lastWake?.reason !== "watermark");
  check("a cool wait on an agent terminal does NOT signal-wake on its activity", store.get(wt).state === "waiting");
  advance(DAY);
  store.sweep();
  check("... the slept one returns on its date", store.get(p).state === "tray" && store.get(p).lastWake?.reason === "date");
  advance(DAY);
  store.sweep();
  check("... the wait returns on its backstop", store.get(wt).state === "tray" && store.get(wt).lastWake?.reason === "backstop");
}

// hotResume leaves EVERY slept loop alone (a slept waiting-for-input included)
// and still clears an OPEN waiting loop; a loop the user bridged to the COOL lane
// (wait/park/pick) is NEVER touched by a terminal event — the `lane === "hot"`
// gate is what protects it.
{
  const { store, now } = mk();
  const w = store.hotSignal({ terminalId: "SLPW", type: "waiting-for-input" }).id;
  store.sleep(w, { date: now() + DAY });
  check("hotResume leaves a SLEPT waiting-for-input loop asleep (only the user ends a sleep)",
    store.hotResume("SLPW").cleared !== true && store.get(w)?.state === "asleep");
  store.wake(w);
  check("the user's wake reopens it MANUAL-clear: a proven resume (work begun during the sleep) leaves it open",
    store.get(w).lastWake?.reason === "manual" && store.get(w).hotClear === "manual" &&
      store.hotResume("SLPW").reason === "no-auto-clear" && store.get(w)?.state === "open");
  check("... and their next submitted line clears the OPEN loop",
    store.hotInput("SLPW").cleared === true && store.get(w) == null);

  const c = store.hotSignal({ terminalId: "SLPC", type: "completion" }).id;
  store.sleep(c, { date: now() + DAY });
  check("hotResume does NOT clear a slept COMPLETION loop",
    store.hotResume("SLPC").cleared !== true && store.get(c).state === "asleep");

  const p = store.hotSignal({ terminalId: "COOLED", type: "waiting-for-input" }).id;
  store.wait(p, { who: "someone", backstop: now() + DAY });
  check("wait bridges a hot loop to the cool lane (same id, lane flipped)",
    store.get(p).lane === "cool");
  check("hotResume NEVER clears a cool-bridged loop on the same terminal",
    store.hotResume("COOLED").cleared !== true && store.get(p) != null);
  check("hotInput NEVER clears a cool-bridged loop on the same terminal",
    store.hotInput("COOLED").cleared !== true && store.get(p) != null);
  check("a FENCED hotInput never clears a cool-bridged loop either",
    store.hotInput("COOLED", { submittedAtMs: now() + DAY }).cleared !== true && store.get(p) != null);
}

// The submit fence (hotInput's optional submittedAtMs): a hook-reported submit
// that arrives late (a redelivered write-ahead record) clears only a loop born at
// or before it. The boundary is the loop's raw signal time when it has one, else
// its episode token; a loop with neither (legacy) and every unfenced caller are
// unchanged.
{
  const { store, now } = mk();
  const T = now();
  const newer = store.hotSignal({ terminalId: "FN", type: "completion", episodeTs: T + 5000 }).id;
  const fenced = store.hotInput("FN", { submittedAtMs: T });
  check("fenced hotInput keeps a completion born after the submit (newer-episode)",
    fenced.noop === true && fenced.reason === "newer-episode" && fenced.ok === true &&
      store.get(newer)?.state === "open");
  check("fenced hotInput clears that completion for a submit after it",
    store.hotInput("FN", { submittedAtMs: T + 5001 }).cleared === true && store.get(newer) == null);

  const same = store.hotSignal({ terminalId: "FE", type: "completion", episodeTs: T }).id;
  check("a submit at the loop's own boundary clears it (only a strictly newer loop survives)",
    store.hotInput("FE", { submittedAtMs: T }).cleared === true && store.get(same) == null);

  // The raw WAL mtime outranks the logical token: a token allocated above a
  // durable floor (floor + 1) can exceed the submit while the raw signal is older.
  const raw = store.hotSignal({
    terminalId: "FR", type: "completion", episodeTs: T + 9000, signalKey: "sig.raw", signalMtimeMs: T - 1000,
  }).id;
  check("the loop's raw signal mtime is the boundary when present",
    store.hotInput("FR", { submittedAtMs: T }).cleared === true && store.get(raw) == null);
  const rawNewer = store.hotSignal({
    terminalId: "FRN", type: "waiting-for-input", episodeTs: T - 9000, signalKey: "sig.rawn", signalMtimeMs: T + 1000,
  }).id;
  check("a waiting loop whose raw signal is newer than the submit stays",
    store.hotInput("FRN", { submittedAtMs: T }).reason === "newer-episode" && store.get(rawNewer)?.state === "open");

  const legacy = store.hotSignal({ terminalId: "FL", type: "completion" }).id;
  check("a loop with no episode token clears under the fence (nothing to compare)",
    store.hotInput("FL", { submittedAtMs: T - DAY }).cleared === true && store.get(legacy) == null);

  const unfenced = store.hotSignal({ terminalId: "FU", type: "completion", episodeTs: T + DAY }).id;
  check("an UNFENCED hotInput (typed submit) still clears any open loop",
    store.hotInput("FU").cleared === true && store.get(unfenced) == null);
  const unfencedEmpty = store.hotSignal({ terminalId: "FU2", type: "completion", episodeTs: T + DAY }).id;
  check("a non-finite submittedAtMs is treated as unfenced",
    store.hotInput("FU2", { submittedAtMs: Number.NaN }).cleared === true && store.get(unfencedEmpty) == null);

  const slept = store.hotSignal({ terminalId: "FS", type: "completion", episodeTs: T + 5000 }).id;
  store.sleep(slept, { date: now() + DAY });
  check("a SLEPT loop stays asleep under any fence (hotInput is open-only)",
    store.hotInput("FS", { submittedAtMs: T }).noop === true &&
      store.hotInput("FS", { submittedAtMs: T + DAY }).noop === true &&
      store.get(slept)?.state === "asleep");
  check("an older submit's fence never touches a terminal with no loop",
    store.hotInput("NONE", { submittedAtMs: T }).noop === true);
}

// Clear policy TRACKS THE CURRENT TYPE (2026-07-11 fix — replaces the old
// "sticky toward manual" rule). A loop that is CURRENTLY waiting-for-input clears
// on a proven resume even if it was a completion first (the stuck-⌨ bug: it
// displayed "waiting for you" yet refused to clear); a loop that is CURRENTLY a
// completion stays manual-clear even if it was waiting-for-input first.
{
  const { store } = mk();
  const c = store.hotSignal({ terminalId: "SB", type: "completion" }).id;
  check("a completion loop opens manual-clear (hotClear=manual)", store.get(c).hotClear === "manual");
  store.hotSignal({ terminalId: "SB", type: "waiting-for-input" }); // re-fire flips type
  check("re-fire flips the type to waiting-for-input", store.get(c).hotType === "waiting-for-input");
  check("the clear policy follows the current type (now auto-on-resume)", store.get(c).hotClear === "auto-on-resume");
  check("FIX: hotResume clears a completion-first loop once it is CURRENTLY waiting-for-input",
    store.hotResume("SB").cleared === true && store.get(c) == null);
  // the reverse: a waiting loop that GAINS a completion reverts to manual-clear
  const w = store.hotSignal({ terminalId: "SB2", type: "waiting-for-input" }).id;
  check("a pure waiting loop is auto-on-resume", store.get(w).hotClear === "auto-on-resume");
  store.hotSignal({ terminalId: "SB2", type: "completion" }); // now it has un-reviewed output
  check("a waiting loop that gains a completion reverts to manual (current type)", store.get(w).hotClear === "manual");
  check("hotResume refuses the now-completion loop (un-reviewed output stays)",
    store.hotResume("SB2").cleared !== true && store.get(w).state === "open");
}

// stale-hotClear heal: a loop reloaded from disk with a stored hotClear that no
// longer matches its type (the EXACT live shape of the 2026-07-11 stuck loop —
// hotType waiting-for-input, hotClear manual — which the post-fix API can no longer
// even produce) still clears on the first resume, because hotResume decides from the
// CURRENT type, not the stored sticky field. This is what recovers the live loop.
{
  const dir = path.join(TMP_ROOT, `stale${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify({
      version: 1,
      globalSeq: 4,
      dripLedger: {},
      items: [
        { id: "hot:STALE", source: "agent", lane: "hot", state: "open", hotType: "waiting-for-input", hotClear: "manual", createdAt: 1783920100028, seq: 4, sourceRef: { source: "agent", key: "STALE" }, surfaceReason: "hot", title: "claude · stuck" },
      ],
    }),
  );
  const store = createTaskStore({ stateDir: dir, now: () => Date.now(), getActivityTs: () => null, onDelta: () => {}, config: { saveDebounceMs: 5 } });
  check("a reloaded waiting-for-input loop with a stale hotClear=manual restores open", store.get("hot:STALE")?.state === "open");
  check("FIX: hotResume heals it — clears per the live type despite the stale stored field",
    store.hotResume("STALE").cleared === true && store.get("hot:STALE") == null);
}

// bounded by live terminals: terminal-gone clears; unknown is a safe no-op
{
  const { store } = mk();
  const g = store.hotSignal({ terminalId: "G", type: "waiting-for-input" }).id;
  check("hotTerminalGone clears a live hot loop (bounded by live terminals)", store.hotTerminalGone("G").cleared === true && store.get(g) == null);
  const g2 = store.hotSignal({ terminalId: "G2", type: "completion" }).id;
  check("hotTerminalGone clears a completion loop too", store.hotTerminalGone("G2").cleared === true && store.get(g2) == null);
  check("hotTerminalGone on an unknown terminal is a safe no-op", store.hotTerminalGone("nope").noop === true);
}

// re-open after clear: a genuinely-NEW event resurfaces a fresh loop (tombstone dropped)
{
  const { store } = mk();
  const a = store.hotSignal({ terminalId: "RO", type: "completion" }).id;
  store.done(a);
  const b = store.hotSignal({ terminalId: "RO", type: "completion" });
  check("a NEW event on the same terminal re-opens a fresh loop after a clear", b.id === a && store.get(a).state === "open");
  check("re-open removes the history tombstone", !store.historyList().some((h) => h.id === "hot:RO"));
}

// oldest-top STABLE ordering; touching never reorders; a clear slides the rest up
{
  const { store, advance } = mk();
  const a = store.hotSignal({ terminalId: "A", type: "completion" }).id; advance(1000);
  const b = store.hotSignal({ terminalId: "B", type: "completion" }).id; advance(1000);
  const c = store.hotSignal({ terminalId: "C", type: "completion" }).id;
  check("hotOrdered is oldest-open first (position = when the loop opened)", store.hotOrdered().map((e) => e.id).join() === [a, b, c].join());
  store.touchHot(a);
  check("touching a loop does NOT move it (dim in place)", store.hotOrdered().map((e) => e.id).join() === [a, b, c].join());
  store.done(b);
  check("clearing a loop keeps the rest oldest-first (slide up)", store.hotOrdered().map((e) => e.id).join() === [a, c].join());
}

// Hot sleep is temporary dormancy: timer/activity/manual/typed-event wakes return
// the same loop to hot. Pick remains the explicit bridge to cool/Today.
{
  const { store, dir, activity, now, advance } = mk();
  activity.set("S", 500);
  const s = store.hotSignal({ terminalId: "S", type: "completion" }).id;
  store.touchHot(s);
  const createdAt = store.get(s).createdAt;
  const sres = store.sleep(s, { date: now() + 2 * DAY });
  check("sleep a hot loop makes it dormant but preserves its hot origin + type",
    sres.ok === true &&
      store.get(s).lane === "hot" &&
      store.get(s).state === "asleep" &&
      store.get(s).hotType === "completion" &&
      store.get(s).hotClear === "manual" &&
      Number.isFinite(store.get(s).trigger.date));
  check("a sleeping hot loop captures activity and leaves the visible hot list",
    store.get(s).trigger.watermark === 500 && store.hotOrdered().length === 0);
  check("assertInvariants accepts the one dormant hot shape", store.assertInvariants().length === 0);

  // Cool timers due at the same moment as the hot one. Hot resumption must happen
  // at its exact moment beside them and must survive persistence on the way.
  const coolIds = [];
  for (let i = 0; i < 4; i += 1) {
    const id = store.capture({ title: `cool lapse ${i}` }).id;
    store.sleep(id, { date: now() + 2 * DAY });
    coolIds.push(id);
  }
  store.shutdown();
  const store2 = createTaskStore({
    stateDir: dir,
    now,
    getActivityTs: (ref) =>
      ref && ref.key != null && activity.has(ref.key) ? activity.get(ref.key) : null,
    onDelta: () => {},
    config: { saveDebounceMs: 5 },
  });
  check("a sleeping hot loop restores as hot/asleep with its stable anchor",
    store2.get(s)?.lane === "hot" &&
      store2.get(s)?.state === "asleep" &&
      store2.get(s)?.hotType === "completion" &&
      store2.get(s)?.createdAt === createdAt);
  advance(2 * DAY);
  store2.sweep();
  const returned = store2.get(s);
  check("a timed hot sleep wakes back into hot, never the cool tray",
    returned?.lane === "hot" &&
      returned?.state === "open" &&
      store2.hotOrdered().some((task) => task.id === s) &&
      !store2.trayOrdered().some((task) => task.id === s));
  check("the returned hot loop is re-brightened, timer-free, and not a bounce",
    returned?.hotDim === false &&
      returned?.trigger.date == null &&
      returned?.trigger.watermark == null &&
      returned?.pendingBounce === false &&
      returned?.createdAt === createdAt);
  check("the hot timer return and every co-due cool timer return land together (no cap)",
    coolIds.filter((id) => store2.get(id)?.state === "tray").length === 4 &&
      returned?.state === "open");
  check("assertInvariants stays clean after hot timer return", store2.assertInvariants().length === 0);

  const p = store2.hotSignal({ terminalId: "P", type: "waiting-for-input" }).id;
  store2.pick(p);
  check("pick a hot loop into Today (lane cool, today) + leaves the hot lane",
    store2.get(p).lane === "cool" &&
      store2.get(p).state === "today" &&
      !store2.hotOrdered().some((e) => e.id === p));
  store2.shutdown();
}

// A slept hot loop is the user's deliberate deferral (2026-10-08): neither their
// own terminal activity (input / proven resume) nor the activity watermark ends
// or wakes it; its date, a newer typed episode, or their own wake returns it.
{
  const { store, activity, now } = mk();

  activity.set("ACT", 10);
  const activityId = store.hotSignal({
    terminalId: "ACT",
    type: "waiting-for-input",
    title: "waiting before sleep",
  }).id;
  store.sleep(activityId, { date: now() + 10 * DAY });
  check("a proven resume leaves an explicitly sleeping waiting-for-input loop asleep",
    store.hotResume("ACT").cleared !== true && store.get(activityId)?.state === "asleep");

  // activity past the watermark does not reopen it either
  activity.set("REOPEN", 10);
  const reopenId = store.hotSignal({
    terminalId: "REOPEN",
    type: "waiting-for-input",
    title: "waiting before sleep",
  }).id;
  store.sleep(reopenId, { date: now() + 10 * DAY });
  activity.set("REOPEN", 11);
  store.sweep();
  check("activity does NOT wake a sleeping hot loop (date-only)",
    store.get(reopenId).state === "asleep" && store.get(reopenId).lane === "hot");
  store.wake(reopenId);
  check("the user's wake returns it to hot, same type, manual-clear (never auto-on-resume across a sleep)",
    store.get(reopenId).state === "open" &&
      store.get(reopenId).lane === "hot" &&
      store.get(reopenId).hotType === "waiting-for-input" &&
      store.get(reopenId).hotClear === "manual");

  const manualId = store.hotSignal({ terminalId: "MAN", type: "completion" }).id;
  store.sleep(manualId, { date: now() + DAY });
  const manualWake = store.wake(manualId);
  check("manual wake of a sleeping hot loop returns it to hot (not Today)",
    manualWake.state === "open" &&
      store.get(manualId).lane === "hot" &&
      !store.todayOrdered().some((task) => task.id === manualId));
  const manualSeq = store.get(manualId).seq;
  const duplicateWake = store.wake(manualId);
  check("a duplicate/stale hot wake is a no-op, never a hidden pick into Today",
    duplicateWake.noop === true &&
      store.get(manualId).state === "open" &&
      store.get(manualId).lane === "hot" &&
      store.get(manualId).seq === manualSeq);

  const signalId = store.hotSignal({
    terminalId: "SIG",
    type: "completion",
    title: "old completion",
  }).id;
  store.sleep(signalId, { date: now() + DAY });
  const signalWake = store.hotSignal({
    terminalId: "SIG",
    type: "waiting-for-input",
    title: "new prompt",
  });
  check("a new typed signal wakes immediately and adopts the newest hot event",
    signalWake.woke === true &&
      store.get(signalId).state === "open" &&
      store.get(signalId).hotType === "waiting-for-input" &&
      store.get(signalId).hotClear === "auto-on-resume" &&
      store.get(signalId).title === "new prompt");
}

// A removed terminal must never later reopen as a dead hot row. Preserve an
// explicit sleep as a cool guaranteed obligation; drop remains a hot plain clear.
{
  const { store, now, advance } = mk();
  const gone = store.hotSignal({ terminalId: "SLEEP-GONE", type: "completion" }).id;
  store.sleep(gone, { date: now() + DAY });
  const goneResult = store.hotTerminalGone("SLEEP-GONE");
  check("terminal-gone cools a sleeping hot loop without losing its timer",
    goneResult.cooled === true &&
      store.get(gone).lane === "cool" &&
      store.get(gone).state === "asleep" &&
      Number.isFinite(store.get(gone).trigger.date));
  advance(DAY);
  store.sweep();
  check("a cooled sleeper returns to tray, never a dead hot row",
    store.get(gone).state === "tray" && !store.hotOrdered().some((task) => task.id === gone));

  const dropped = store.hotSignal({ terminalId: "SLEEP-DROP", type: "completion" }).id;
  store.sleep(dropped, { date: now() + DAY });
  store.drop(dropped);
  check("drop of a sleeping hot loop is a plain clear to history",
    store.get(dropped) == null && store.historyList().some((task) => task.id === dropped));
}

// the open type registry gate: an unregistered/unsurfaced type is ignored
{
  const { store } = mk();
  const r = store.hotSignal({ terminalId: "U", type: "mystery-type" });
  check("an unregistered hot type does not surface (config-driven registry gate)", r.noop === true && store.hotOrdered().length === 0);
}

// a hot loop is inert to the sweep (no timer) + survives restart with its anchor
{
  const { store, dir, advance, now } = mk();
  const h = store.hotSignal({ terminalId: "H", type: "completion", title: "claude · beta" }).id;
  const created = store.get(h).createdAt;
  advance(365 * DAY);
  store.sweep();
  check("a hot loop is NEVER surfaced/expired by the sweep (no timer, a year later)", store.get(h).state === "open");
  store.shutdown();
  const store2 = createTaskStore({ stateDir: dir, now: () => now(), config: { saveDebounceMs: 5 } });
  check("a hot loop survives a restart (persisted, still hot/open)", store2.get(h)?.state === "open" && store2.get(h).lane === "hot");
  check("the position anchor (createdAt) survives the restart", store2.get(h).createdAt === created);
  check("assertInvariants clean after reload", store2.assertInvariants().length === 0);
}

// Archived hot provenance is searchable and survives normalization on restart.
{
  const { store, dir, now } = mk();
  const id = store.hotSignal({
    terminalId: "HOT-HISTORY",
    type: "waiting-for-input",
  }).id;
  store.done(id);
  const before = store.historyList().find((task) => task.id === id);
  check("a done hot loop archives its typed provenance",
    before?.hotType === "waiting-for-input" &&
      before?.hotClear === "auto-on-resume");
  store.shutdown();
  const store2 = createTaskStore({
    stateDir: dir,
    now,
    config: { saveDebounceMs: 5 },
  });
  const after = store2.historyList().find((task) => task.id === id);
  check("archived hot provenance survives restart normalization",
    after?.hotType === "waiting-for-input" &&
      after?.hotClear === "auto-on-resume");
  store2.shutdown();
}

// assertInvariants CATCHES a hot loop hand-corrupted to hold a timer date
{
  const { store, now } = mk();
  const h = store.hotSignal({ terminalId: "BAD", type: "completion" }).id;
  store.get(h).trigger.date = now() + DAY; // illegal: a hot loop must never hold a timer
  check("assertInvariants flags a hot loop that holds a timer date",
    store.assertInvariants().some((v) => /timer date/.test(v.problem)));
}

// Codex-review regressions (hot lane, 2026-07-12): namespace isolation (P1a),
// the invalid-shape guard (P2d), and STABLE same-ms ordering (P2e).
{
  const { store, activity, now } = mk();
  // P1a: a cool DELEGATED-agent wait and a hot loop on the SAME terminal are
  // DISTINCT entities (namespaced ids) with isolated history.
  activity.set("TX", 100);
  const cool = store.capture({ title: "delegated to agent", sourceRef: { source: "agent", key: "TX" } }).id;
  store.wait(cool, { who: "agent", backstop: now() + DAY });
  const hot = store.hotSignal({ terminalId: "TX", type: "completion" }).id;
  check("P1a: cool agent wait + hot loop on one terminal are DISTINCT ids", cool !== hot && hot === "hot:TX");
  check("P1a: both coexist (hot open + cool waiting)", store.get(hot).state === "open" && store.get(cool).state === "waiting");
  store.drop(cool);
  check("P1a: dropping the cool wait watermark-dismisses it (live, not archived)",
    store.get(cool)?.state === "dropped" && !store.historyList().some((h) => h.id === cool));
  check("P1a: the hot loop is untouched by the cool drop", store.get(hot).state === "open");
  store.done(cool);
  check("P1a: completing the cool task archives ONLY it", store.historyList().some((h) => h.id === cool));
  store.hotSignal({ terminalId: "TX", type: "completion" }); // hot re-fire — must not touch cool history
  check("P1a: a hot re-fire does not disturb the cool task's history tombstone", store.historyList().some((h) => h.id === cool));
}
// P2d: the public surface cannot mint a live hot item; a stray lane:"hot" is
// coerced to cool, and drop of a cool sourceRef task still watermark-dismisses.
{
  const { store, activity, now } = mk();
  activity.set("Z", 50);
  const c = store.capture({ title: "sneaky", lane: "hot", sourceRef: { source: "slack", key: "Z" } }).id;
  check("P2d: capture(lane:hot) is COERCED to cool (state tray, not a hot loop)",
    store.get(c).lane === "cool" && store.get(c).state === "tray");
  store.drop(c);
  check("P2d: dropping that cool task watermark-dismisses it (NOT archived)",
    store.get(c)?.state === "dropped" && store.get(c).lane === "cool");
  store.ingest("slack", [{ localId: "Q", title: "q", lane: "hot", sourceRef: { source: "slack", key: "Q" }, ts: 1 }]);
  check("P2d: ingest(lane:hot) is coerced to cool", store.get("slack:Q").lane === "cool");
  const scheduled = store.capture({
    title: "scheduled sneaky",
    source: "agent",
    lane: "hot",
    sourceRef: { source: "agent", key: "CAPTURE-FORGE" },
    wakeAt: now() + DAY,
  }).id;
  check("P2d: scheduled capture cannot fabricate the newly legal hot/asleep shape",
    store.get(scheduled).lane === "cool" &&
      store.get(scheduled).state === "asleep" &&
      store.get(scheduled).hotType == null &&
      store.get(scheduled).hotClear == null);
  const h = store.hotSignal({ terminalId: "CORRUPT", type: "completion" }).id;
  store.get(h).state = "tray"; // hand-corrupt: only open/asleep are valid hot states
  check("P2d: assertInvariants flags an invalid hot-lane state",
    store.assertInvariants().some((v) => /hot lane with invalid state/.test(v.problem)));
}

// Restore authenticity rejects inherited registry names and structured terminal
// keys even when a hand-written record otherwise resembles hot/asleep.
{
  const dir = path.join(TMP_ROOT, `forged-hot${++dirSeq}`);
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(
    path.join(dir, "tasks.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "hot:PROTO",
          source: "agent",
          sourceRef: { source: "agent", key: "PROTO" },
          lane: "hot",
          state: "asleep",
          hotType: "__proto__",
          trigger: { date: Date.now() + DAY },
        },
        {
          id: "hot:[object Object]",
          source: "agent",
          sourceRef: { source: "agent", key: { terminal: "OBJECT" } },
          lane: "hot",
          state: "asleep",
          hotType: "completion",
          trigger: { date: Date.now() + DAY },
        },
      ],
    }),
  );
  const store = createTaskStore({
    stateDir: dir,
    now: () => Date.now(),
    config: { saveDebounceMs: 5 },
  });
  check("P2d: inherited hot type names are rejected on restore",
    store.get("hot:PROTO")?.lane === "cool");
  check("P2d: non-string terminal identities are rejected on restore",
    store.get("hot:[object Object]")?.lane === "cool");
  store.shutdown();
}
// P2e: STABLE ordering — two loops opened in the SAME ms keep their order even
// after one is re-fired/touched (the tiebreak is the immutable id, not the
// mutable seq, which re-fire/touch would bump and reorder under the user).
{
  const { store } = mk(); // frozen clock -> identical createdAt
  store.hotSignal({ terminalId: "AAA", type: "completion" });
  store.hotSignal({ terminalId: "BBB", type: "completion" });
  const before = store.hotOrdered().map((e) => e.id);
  check("P2e: two same-ms loops have a deterministic order", before.length === 2 && before[0] === "hot:AAA");
  store.hotSignal({ terminalId: "AAA", type: "waiting-for-input" }); // re-fire the FIRST (bumps its seq)
  store.touchHot("hot:BBB"); // and touch the second (bumps its seq)
  check("P2e: re-fire/touch do NOT reorder same-ms loops (stable id tiebreak)",
    JSON.stringify(store.hotOrdered().map((e) => e.id)) === JSON.stringify(before));
}

// P2f: hotRetitle — bookkeeping, NOT an event. A loop keeps the title it was born
// with, so a renamed workspace/window leaves the row naming a place that no longer
// exists; since the label is what tells two agents in ONE workspace apart, a stale
// one sends the user to the wrong terminal. Retitling must therefore land in place
// WITHOUT the re-fire side effects (re-brighten, reorder, type/clear change).
{
  const { store } = mk();
  store.hotSignal({ terminalId: "AAA", type: "completion", title: "claude · old" });
  store.hotSignal({ terminalId: "BBB", type: "completion", title: "claude · other" });
  const order = store.hotOrdered().map((e) => e.id);
  store.touchHot("hot:AAA"); // visited -> dim
  check("P2f: precondition — the loop is dimmed and titled", store.get("hot:AAA").hotDim === true);
  const r = store.hotRetitle("AAA", "claude · new › 14:07");
  check("P2f: hotRetitle updates the title in place", r.retitled === true &&
    store.get("hot:AAA").title === "claude · new › 14:07");
  check("P2f: hotRetitle does NOT re-brighten a visited loop (not new output)",
    store.get("hot:AAA").hotDim === true);
  check("P2f: hotRetitle does NOT reorder the lane",
    JSON.stringify(store.hotOrdered().map((e) => e.id)) === JSON.stringify(order));
  check("P2f: hotRetitle preserves hotType/hotClear",
    store.get("hot:AAA").hotType === "completion" && store.get("hot:AAA").hotClear === "manual");
  check("P2f: hotRetitle is idempotent (same title = noop)",
    store.hotRetitle("AAA", "claude · new › 14:07").noop === true);
  check("P2f: hotRetitle ignores an empty/absent title",
    store.hotRetitle("AAA", "").noop === true && store.hotRetitle("AAA").noop === true &&
      store.get("hot:AAA").title === "claude · new › 14:07");
  check("P2f: hotRetitle is a noop for an unknown terminal",
    store.hotRetitle("NOPE", "x").noop === true);
  // A loop the user bridged into the cool lane is their obligation — leave it alone.
  store.pick("hot:BBB");
  check("P2f: precondition — BBB is bridged to the cool lane",
    store.get("hot:BBB").lane === "cool" && store.get("hot:BBB").state === "today");
  check("P2f: hotRetitle leaves a cool-bridged loop untouched",
    store.hotRetitle("BBB", "renamed").noop === true &&
      store.get("hot:BBB").title === "claude · other");
}

// P2g: hotFloorDecision — the pure reconcile-FLOOR policy (the sibling of the notif
// store's "missed event self-heals" floor). A finish the live setTerminalActivity
// transition missed must self-heal into a wake, but the floor must never resurrect a
// wake the user already cleared while the terminal still sits finished.
{
  const NOW = 1_000_000;
  const DEB = 8000; // AGENT_FINISH_NOTIFY_DEBOUNCE_MS
  // SELF-HEAL: a settled finish newer than the watermark surfaces a completion.
  check("P2g: finished past the coalesce window, ts>watermark -> completion",
    hotFloorDecision("finished", NOW - DEB - 1, 0, NOW, DEB) === "completion");
  check("P2g: finished with NO prior watermark (null) self-heals",
    hotFloorDecision("finished", NOW - DEB - 1, null, NOW, DEB) === "completion");
  check("P2g: waiting surfaces waiting-for-input (no coalesce hold on waiting)",
    hotFloorDecision("waiting", NOW, 0, NOW, DEB) === "waiting-for-input");
  // NO-RESURRECT: an episode already surfaced (ts <= watermark) never re-fires, so a
  // cleared wake stays cleared while the terminal keeps sitting finished.
  check("P2g: NO-RESURRECT — ts equal to watermark returns null",
    hotFloorDecision("finished", NOW - DEB - 1, NOW - DEB - 1, NOW, DEB) === null);
  check("P2g: NO-RESURRECT — ts older than watermark returns null",
    hotFloorDecision("finished", NOW - DEB - 100, NOW - DEB - 1, NOW, DEB) === null);
  // COALESCE: a finish inside the debounce window is held (the live path may settle it).
  check("P2g: finished INSIDE the coalesce window is held (null)",
    hotFloorDecision("finished", NOW - 1000, 0, NOW, DEB) === null);
  // STALE: an episode older than maxAge is NOT surfaced (the deploy/long-downtime guard).
  const MAXAGE = 15 * 60 * 1000;
  check("P2g: STALE — a finish older than maxAge is not surfaced",
    hotFloorDecision("finished", NOW - 20 * 60 * 1000, 0, NOW, DEB, MAXAGE) === null);
  check("P2g: a finish within maxAge (past coalesce) still surfaces",
    hotFloorDecision("finished", NOW - DEB - 1, 0, NOW, DEB, MAXAGE) === "completion");
  const BIG = 10_000_000_000; // large clock so a huge age stays a positive ts
  check("P2g: maxAge defaults to unbounded when omitted",
    hotFloorDecision("finished", BIG - 999 * 60 * 1000, 0, BIG, DEB) === "completion");
  // A NEWER episode (past the coalesce window) after the watermark advanced re-earns a wake.
  check("P2g: a NEWER finish (ts>watermark, past coalesce) after a cleared one re-fires",
    hotFloorDecision("finished", NOW - DEB - 1, NOW - DEB - 5000, NOW, DEB) === "completion");
  // Non-outcome states are never a hot signal.
  for (const st of ["running", "idle", "starting", undefined, null]) {
    check(`P2g: state ${st} never surfaces`,
      hotFloorDecision(st, NOW - DEB - 1, 0, NOW, DEB) === null);
  }
  // A missing/zero ts can't anchor an episode.
  check("P2g: ts=0 / non-finite returns null",
    hotFloorDecision("finished", 0, 0, NOW, DEB) === null &&
      hotFloorDecision("finished", NaN, 0, NOW, DEB) === null);
}

// 5.26: start()'s two intervals are named every() timers (server.js: the
// lifecycle registry's). A recording fake pins name, period and unref, that
// boot's direct first sweep runs BEFORE the interval exists, and that
// shutdown() cancels both (its `started` reset lets a later start() register
// them again); the real registry lists them and stopAll() clears them.
{
  const calls = [];
  const cancelled = [];
  const fakeEvery = (name, ms, fn, { unref = true } = {}) => {
    calls.push({ name, ms, fn, unref, state: name === "tasks.sweep" ? store.get(dueId)?.state : null });
    return () => cancelled.push(name);
  };
  const { store, advance, now } = mk({ every: fakeEvery });
  const dueId = store.capture({ title: "due while the server was down" }).id;
  store.sleep(dueId, { date: now() + 1000 });
  advance(2000);
  store.start();
  check("5.26: start() registers tasks.sweep (5000) then tasks.heartbeat (15000), both unref'd",
    JSON.stringify(calls.map(({ name, ms, unref }) => [name, ms, unref])) ===
      JSON.stringify([["tasks.sweep", 5000, true], ["tasks.heartbeat", 15000, true]]),
    JSON.stringify(calls.map(({ name, ms, unref }) => [name, ms, unref])));
  check("5.26: boot's first sweep runs before tasks.sweep is registered (the due task is already in the tray)",
    calls[0]?.state === "tray", String(calls[0]?.state));
  check("5.26: tasks.sweep's step is the sweep (it returns the evidence promise)",
    typeof calls[0]?.fn?.()?.then === "function");
  const frames = [];
  store.attachConnection({ send: (frame) => frames.push(frame) });
  const beforeBeat = frames.length;
  const beat = calls[1]?.fn?.();
  check("5.26: tasks.heartbeat's step sends each connection a heartbeat and returns undefined",
    beat === undefined && frames.length === beforeBeat + 1 && frames.at(-1)?.type === "heartbeat" &&
      frames.at(-1).seq === store.stats().globalSeq, JSON.stringify(frames.slice(beforeBeat)));
  store.start();
  check("5.26: a second start() registers nothing", calls.length === 2);
  store.shutdown();
  check("5.26: shutdown() cancels both", cancelled.join() === "tasks.sweep,tasks.heartbeat", cancelled.join());
  store.start();
  check("5.26: start() after shutdown() registers both again", calls.length === 4 && calls[2].name === "tasks.sweep");
  store.shutdown();
}
{
  const { createLifecycle } = await import("../src/server/core/lifecycle.js");
  const lifecycle = createLifecycle({ logger: { log() {}, warn() {} } });
  const { store } = mk({ every: lifecycle.every });
  store.start();
  check("5.26: under the real registry, timers() lists tasks.sweep and tasks.heartbeat at their periods",
    JSON.stringify(lifecycle.timers().map(({ name, everyMs }) => [name, everyMs])) ===
      JSON.stringify([["tasks.sweep", 5000], ["tasks.heartbeat", 15000]]),
    JSON.stringify(lifecycle.timers()));
  store.shutdown();
  check("5.26: shutdown() removes them from the registry", lifecycle.timers().length === 0);
  let restarted = true;
  try {
    store.start();
  } catch {
    restarted = false;
  }
  check("5.26: a start() after shutdown() registers again (no 'already registered')",
    restarted && lifecycle.timers().length === 2);
  lifecycle.stopAll();
  check("5.26: stopAll() clears them", lifecycle.timers().length === 0);
  let quiet = true;
  try {
    store.shutdown();
  } catch {
    quiet = false;
  }
  check("5.26: shutdown() after stopAll() is a quiet no-op for the timers", quiet);
}

fsSync.rmSync(TMP_ROOT, { recursive: true, force: true });
finish("probe-task-store");
