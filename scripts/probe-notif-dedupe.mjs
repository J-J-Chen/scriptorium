// DoD probe: dedupe + watermark dismiss. Push and poll for the same item
// converge to exactly one entity; identical re-ingest is a no-op; only activity
// NEWER than the dismiss watermark resurfaces a cleared card (the Slack lesson,
// applied universally — never a permanent bare-id blacklist).
import fsSync from "node:fs";
import { createNotificationStore } from "../notification-store.js";
import {
  bootNotifServer,
  connectNotif,
  emit,
  ack,
  configureConnector,
  getStats,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";

const SUBS = [{ widgetId: "w", criteria: { source: "test" } }];

const harness = await bootNotifServer();
try {
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SUBS });

  // push path
  await emit(harness.port, [{ localId: "1", type: "x", ts: 1000, title: "first" }]);
  await a.settle(150, 2000);
  check("push created one entity", a.entities.size === 1 && a.entities.get("test:1")?.state === "unread");

  // poll path with the SAME id + SAME ts -> no-op (no dupe, no re-alert)
  const deltasBefore = a.messages.filter((m) => m.type === "delta").length;
  await configureConnector(harness.port, {
    returns: [{ localId: "1", type: "x", ts: 1000, title: "first" }],
    bump: true,
  });
  await sleep(200);
  const statsAfterPoll = await getStats(harness.port);
  check("push+poll converge to ONE entity", statsAfterPoll.entities === 1, `entities=${statsAfterPoll.entities}`);
  const deltasAfter = a.messages.filter((m) => m.type === "delta").length;
  check("identical re-ingest sent no new delta", deltasAfter === deltasBefore, `${deltasBefore}->${deltasAfter}`);

  // activity advances -> ts updates, stays unread, one delta
  await configureConnector(harness.port, {
    returns: [{ localId: "1", type: "x", ts: 2000, title: "updated" }],
    bump: true,
  });
  await a.settle(150, 2000);
  check("advanced activity updated ts", a.entities.get("test:1")?.ts === 2000);
  check("still exactly one entity", a.entities.size === 1);

  // dismiss -> watermark stamped at ts=2000
  await ack(harness.port, { id: "test:1", command: "dismiss", widgetId: "w" });
  await a.settle(150, 2000);
  check("dismissed", a.entities.get("test:1")?.state === "dismissed");
  check("watermark == activity ts", a.entities.get("test:1")?.dismissWatermarkTs === 2000);

  // stale activity (<= watermark) must NOT resurface
  await emit(harness.port, [{ localId: "1", type: "x", ts: 1500, title: "stale" }]);
  await a.settle(150, 1500);
  check("stale activity stays dismissed", a.entities.get("test:1")?.state === "dismissed");

  // newer activity (> watermark) resurfaces to unread
  await emit(harness.port, [{ localId: "1", type: "x", ts: 3000, title: "fresh" }]);
  await a.settle(150, 2000);
  check("newer activity resurfaces to unread", a.entities.get("test:1")?.state === "unread");
  check("resurfaced entity is still single", a.entities.size === 1);

  await a.close();
} finally {
  await harness.shutdown();
}

// A Socket event can surface an explicitly-authorized card before REST enriches
// it. The equal-timestamp authority promotion must update canonical raw metadata
// with one silent delta; repeated or older REST observations remain no-ops.
const rawAuthorityDir = tmpDir("notif-raw-authority");
const rawAuthorityMessages = [];
const rawAuthorityFires = [];
const rawAuthorityStore = createNotificationStore({
  stateDir: rawAuthorityDir,
  now: () => 10_000,
  osNotify: async (payload) => {
    rawAuthorityFires.push(payload);
    return { ok: true };
  },
});
try {
  const conn = rawAuthorityStore.attachConnection({
    send: (message) => rawAuthorityMessages.push(structuredClone(message)),
  });
  rawAuthorityStore.handleConnectionMessage(conn, {
    type: "hello",
    focused: false,
    subscriptions: [{ widgetId: "slack", criteria: { source: "slack" } }],
  });

  const provisionalRaw = { latestTs: "1.000000", provisional: true };
  rawAuthorityStore.ingest("slack", [{
    localId: "D1",
    type: "dm",
    priority: "action",
    ts: 1000,
    title: "Direct message",
    body: "hello",
    raw: provisionalRaw,
    rawAuthoritative: false,
  }]);
  await sleep(0);
  let deltas = rawAuthorityMessages.filter((message) => message.type === "delta");
  check(
    "provisional raw activity emits one alerting delta and native alert",
    deltas.length === 1 &&
      deltas[0]?.alert?.os === true &&
      rawAuthorityFires.length === 1 &&
      rawAuthorityStore.get("slack:D1")?.rawAuthoritative === false,
    JSON.stringify({ deltas: deltas.length, fires: rawAuthorityFires.length }),
  );

  const authoritativeRaw = {
    latestTs: "1.000000",
    provisional: false,
    unreadCount: 1,
  };
  const seqBeforePromotion = rawAuthorityStore.get("slack:D1")?.seq;
  const promoted = rawAuthorityStore.ingest("slack", [{
    localId: "D1",
    type: "dm",
    priority: "action",
    ts: 1000,
    title: "Direct message",
    body: "hello",
    raw: authoritativeRaw,
  }], { fromReconcile: true });
  await sleep(0);
  deltas = rawAuthorityMessages.filter((message) => message.type === "delta");
  const promotedEntity = rawAuthorityStore.get("slack:D1");
  check(
    "equal-ts authoritative raw replaces provisional metadata silently",
    promoted.length === 1 &&
      promotedEntity?.raw === authoritativeRaw &&
      promotedEntity.rawAuthoritative === true &&
      promotedEntity.seq === seqBeforePromotion + 1 &&
      deltas.length === 2 &&
      deltas[1]?.alert == null &&
      rawAuthorityFires.length === 1,
    JSON.stringify({
      changed: promoted.length,
      seq: promotedEntity?.seq,
      deltas: deltas.length,
      fires: rawAuthorityFires.length,
    }),
  );

  const seqAfterPromotion = promotedEntity.seq;
  const repeated = rawAuthorityStore.ingest("slack", [{
    localId: "D1",
    ts: 1000,
    raw: { ...authoritativeRaw },
  }], { fromReconcile: true });
  check(
    "repeated authoritative raw observation is a no-op",
    repeated.length === 0 &&
      rawAuthorityStore.get("slack:D1")?.seq === seqAfterPromotion &&
      rawAuthorityMessages.filter((message) => message.type === "delta").length === 2 &&
      rawAuthorityFires.length === 1,
  );

  const newerProvisionalRaw = { latestTs: "2.000000", provisional: true };
  rawAuthorityStore.ingest("slack", [{
    localId: "D1",
    ts: 2000,
    raw: newerProvisionalRaw,
    rawAuthoritative: false,
  }]);
  await sleep(0);
  const seqBeforeStale = rawAuthorityStore.get("slack:D1")?.seq;
  const deltasBeforeStale = rawAuthorityMessages.filter(
    (message) => message.type === "delta",
  ).length;
  const firesBeforeStale = rawAuthorityFires.length;
  const stale = rawAuthorityStore.ingest("slack", [{
    localId: "D1",
    ts: 1000,
    raw: { ...authoritativeRaw },
  }], { fromReconcile: true });
  const afterStale = rawAuthorityStore.get("slack:D1");
  check(
    "older authoritative raw cannot replace newer provisional activity",
    stale.length === 0 &&
      afterStale?.raw === newerProvisionalRaw &&
      afterStale.rawAuthoritative === false &&
      afterStale.seq === seqBeforeStale &&
      rawAuthorityMessages.filter((message) => message.type === "delta").length ===
        deltasBeforeStale &&
      rawAuthorityFires.length === firesBeforeStale,
  );

  const sameMsProvisionalRaw = { latestTs: "2.000400", provisional: true };
  rawAuthorityStore.ingest("slack", [{
    localId: "D2",
    type: "dm",
    priority: "action",
    ts: 2000,
    title: "Direct message",
    body: "newer in the millisecond",
    raw: sameMsProvisionalRaw,
    rawAuthoritative: false,
  }]);
  await sleep(0);
  const sameMsSeq = rawAuthorityStore.get("slack:D2")?.seq;
  const sameMsDeltas = rawAuthorityMessages.filter(
    (message) => message.notification?.id === "slack:D2",
  ).length;
  const sameMsFires = rawAuthorityFires.length;
  const sameMsOlder = rawAuthorityStore.ingest("slack", [{
    localId: "D2",
    ts: 2000,
    raw: { latestTs: "2.000100", provisional: false },
  }], { fromReconcile: true });
  const sameMsEntity = rawAuthorityStore.get("slack:D2");
  check(
    "older exact activity in the same rounded millisecond cannot promote raw authority",
    sameMsOlder.length === 0 &&
      sameMsEntity?.raw === sameMsProvisionalRaw &&
      sameMsEntity.rawAuthoritative === false &&
      sameMsEntity.seq === sameMsSeq &&
      rawAuthorityMessages.filter(
        (message) => message.notification?.id === "slack:D2",
      ).length === sameMsDeltas &&
      rawAuthorityFires.length === sameMsFires,
    JSON.stringify({
      changed: sameMsOlder.length,
      latestTs: sameMsEntity?.raw?.latestTs,
      authoritative: sameMsEntity?.rawAuthoritative,
    }),
  );
} finally {
  rawAuthorityStore.shutdown();
  fsSync.rmSync(rawAuthorityDir, { recursive: true, force: true });
}

// Read/dismiss acknowledgements and upstream resolution all recall the native
// notification group. Repeated and missing acknowledgements must still try:
// the native card can outlive the canonical in-memory entity. Removal stays
// best-effort and must not prevent later activity from resurfacing normally.
const recallDir = tmpDir("notif-recall");
const recalled = [];
const recallStore = createNotificationStore({
  stateDir: recallDir,
  now: () => 10_000,
  osNotify: async () => ({ ok: true }),
  osRemove: async ({ id }) => {
    recalled.push(id);
    if (id === "test:missing") throw new Error("expected best-effort failure");
    return { ok: true };
  },
  logger: { warn() {} },
});
try {
  recallStore.ingest("test", [
    { localId: "read", ts: 1000 },
    { localId: "dismiss", ts: 1000 },
    { localId: "resolve", ts: 1000 },
  ]);

  await recallStore.applyCommand({ id: "test:read", command: "read", widgetId: "w" });
  await recallStore.applyCommand({ id: "test:read", command: "read", widgetId: "w" });
  await recallStore.applyCommand({ id: "test:missing", command: "read", widgetId: "w" });
  await recallStore.applyCommand({ id: "test:dismiss", command: "dismiss", widgetId: "w" });
  await recallStore.applyCommand({ id: "test:dismiss", command: "dismiss", widgetId: "w" });
  recallStore.resolve("test:resolve", "cleared");
  recallStore.resolve("test:resolve", "cleared-again");
  await sleep(0);

  const recallCount = (id) => recalled.filter((candidate) => candidate === id).length;
  check("read ack recalls native group, including when idempotent", recallCount("test:read") === 2);
  check("dismiss ack recalls native group, including when idempotent", recallCount("test:dismiss") === 2);
  check("resolve recalls native group, including when idempotent", recallCount("test:resolve") === 2);
  check("missing ack still attempts best-effort native recall", recallCount("test:missing") === 1);

  recallStore.ingest("test", [
    { localId: "read", ts: 2000 },
    { localId: "dismiss", ts: 2000 },
    { localId: "resolve", ts: 2000 },
  ]);
  check(
    "newer activity still resurfaces after native recall",
    ["test:read", "test:dismiss", "test:resolve"].every(
      (id) => recallStore.get(id)?.state === "unread" && recallStore.get(id)?.ts === 2000,
    ),
  );
} finally {
  recallStore.shutdown();
  fsSync.rmSync(recallDir, { recursive: true, force: true });
}

// A read can race the native fire that prompted it, and newer activity can race
// that read's removal. Preserve invocation order per entity: fire -> recall ->
// resurfaced fire. This prevents a late first fire from surviving the read and
// a late recall from erasing the genuinely newer alert.
const orderingDir = tmpDir("notif-os-order");
let releaseFirstFire;
let releaseRecall;
const firstFireGate = new Promise((resolve) => { releaseFirstFire = resolve; });
const recallGate = new Promise((resolve) => { releaseRecall = resolve; });
const osOrder = [];
let osFireCount = 0;
const orderingStore = createNotificationStore({
  stateDir: orderingDir,
  now: () => 10_000,
  osNotify: async ({ id }) => {
    osFireCount += 1;
    const ordinal = osFireCount;
    osOrder.push(`fire-${ordinal}-start:${id}`);
    if (ordinal === 1) await firstFireGate;
    osOrder.push(`fire-${ordinal}-end:${id}`);
    return { ok: true };
  },
  osRemove: async ({ id }) => {
    osOrder.push(`remove-start:${id}`);
    await recallGate;
    osOrder.push(`remove-end:${id}`);
    return { ok: true };
  },
});
try {
  orderingStore.ingest("test", [{ localId: "ordered", priority: "action", ts: 1000 }]);
  await sleep(0);
  await orderingStore.applyCommand({
    id: "test:ordered",
    command: "read",
    widgetId: "w",
  });
  orderingStore.ingest("test", [{ localId: "ordered", priority: "action", ts: 2000 }]);
  await sleep(0);
  check(
    "native recall waits behind the alert it acknowledges",
    JSON.stringify(osOrder) === JSON.stringify(["fire-1-start:test:ordered"]),
    JSON.stringify(osOrder),
  );

  releaseFirstFire();
  await sleep(0);
  check(
    "resurfaced native alert waits behind the prior recall",
    JSON.stringify(osOrder) === JSON.stringify([
      "fire-1-start:test:ordered",
      "fire-1-end:test:ordered",
      "remove-start:test:ordered",
    ]),
    JSON.stringify(osOrder),
  );

  releaseRecall();
  await sleep(0);
  check(
    "native fire/recall order follows entity lifecycle order",
    JSON.stringify(osOrder) === JSON.stringify([
      "fire-1-start:test:ordered",
      "fire-1-end:test:ordered",
      "remove-start:test:ordered",
      "remove-end:test:ordered",
      "fire-2-start:test:ordered",
      "fire-2-end:test:ordered",
    ]),
    JSON.stringify(osOrder),
  );
} finally {
  releaseFirstFire();
  releaseRecall();
  orderingStore.shutdown();
  fsSync.rmSync(orderingDir, { recursive: true, force: true });
}

// A trusted source-specific read gesture may be ahead of the latest connector
// poll. Preserve that later watermark so a delayed intermediate poll does not
// resurrect activity the user already saw.
const readThroughDir = tmpDir("notif-read-through");
const readThroughStore = createNotificationStore({
  stateDir: readThroughDir,
  now: () => 10_000,
  osNotify: async () => ({ ok: true }),
});
try {
  readThroughStore.ingest("slack", [{ localId: "receipt", ts: 2000 }]);
  await readThroughStore.applyCommand({
    id: "slack:receipt",
    command: "dismiss",
    widgetId: "slack-messages",
    dismissWatermarkTs: 2500,
  });
  readThroughStore.ingest("slack", [{ localId: "receipt", ts: 2400 }]);
  check(
    "source read-through watermark suppresses a delayed intermediate poll",
    readThroughStore.get("slack:receipt")?.state === "dismissed" &&
      readThroughStore.get("slack:receipt")?.dismissWatermarkTs === 2500,
  );
  readThroughStore.ingest("slack", [{ localId: "receipt", ts: 2600 }]);
  check(
    "activity newer than the source read-through watermark still resurfaces",
    readThroughStore.get("slack:receipt")?.state === "unread",
  );
  const originalTs = readThroughStore.get("slack:receipt")?.ts;
  check(
    "identity teardown forgets the old canonical source id",
    readThroughStore.forget("slack:receipt", "identity-changed") === true &&
      readThroughStore.get("slack:receipt") == null,
  );
  readThroughStore.ingest("slack", [{ localId: "receipt", ts: originalTs }]);
  check(
    "a new identity can birth the same local id at the same activity timestamp",
    readThroughStore.get("slack:receipt")?.state === "unread",
  );
} finally {
  readThroughStore.shutdown();
  fsSync.rmSync(readThroughDir, { recursive: true, force: true });
}

// An identity-scoped source teardown must purge both its live namespace and its
// archive. Another source's live/history records are unrelated and must survive;
// the new Slack owner may then legitimately reuse an identical local id + ts.
const forgetSourceDir = tmpDir("notif-forget-source");
let forgetSourceNow = 20_000;
const forgetSourceStore = createNotificationStore({
  stateDir: forgetSourceDir,
  now: () => forgetSourceNow,
  osNotify: async () => ({ ok: true }),
  config: { resolvedRetentionMs: 1 },
});
try {
  forgetSourceStore.ingest("slack", [{ localId: "archived", ts: 1000 }]);
  forgetSourceStore.ingest("linear", [{ localId: "archived", ts: 1000 }]);
  forgetSourceStore.resolve("slack:archived", "old-owner-read");
  forgetSourceStore.resolve("linear:archived", "completed");
  forgetSourceNow += 10;
  forgetSourceStore._sweep();
  forgetSourceStore.ingest("slack", [{ localId: "same", ts: 2000 }]);
  forgetSourceStore.ingest("linear", [{ localId: "live", ts: 2000 }]);

  const forgotten = forgetSourceStore.forgetSource("slack", "identity-changed");
  check(
    "forgetSource purges Slack live + archived identity history only",
    forgotten.live === 1 &&
      forgotten.history === 1 &&
      forgetSourceStore.list({ source: "slack" }).length === 0 &&
      forgetSourceStore.historyList().every((entity) => entity.source !== "slack") &&
      forgetSourceStore.get("linear:live")?.state === "unread" &&
      forgetSourceStore.historyList().some((entity) => entity.id === "linear:archived"),
    JSON.stringify({
      forgotten,
      live: forgetSourceStore.list().map((entity) => entity.id),
      history: forgetSourceStore.historyList().map((entity) => entity.id),
    }),
  );

  forgetSourceStore.ingest("slack", [{ localId: "same", ts: 2000 }]);
  check(
    "a new source owner can birth the forgotten Slack id at the same timestamp",
    forgetSourceStore.get("slack:same")?.state === "unread" &&
      forgetSourceStore.get("slack:same")?.ts === 2000,
  );
} finally {
  forgetSourceStore.shutdown();
  fsSync.rmSync(forgetSourceDir, { recursive: true, force: true });
}
finish("probe-notif-dedupe");
