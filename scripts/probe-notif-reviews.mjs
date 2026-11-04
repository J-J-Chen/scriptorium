// The 'reviews' notification source (build_spec A21): a review agent's READY /
// ASKING edge becomes ONE canonical `reviews:<runId>` entity (priority action,
// deep link #open=reviews:<runId>) whose toast + native push obey the Reviews DND
// bell. Re-upserting the same turn is idempotent, DND strips alert intent while
// keeping the card unread, disabling DND never replays, a focused tab suppresses
// the native push, a restart is silent, and read/resolve recall the native group
// by the entity id. The service upserts partials straight into the store, which
// the NOTIF_TEST seam `_test/reviews` mirrors.
import {
  bootNotifServer,
  connectNotif,
  ack,
  getConfig,
  listNotifs,
  setConfig,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";
import { createNotificationStore } from "../notification-store.js";
import {
  NOTIFICATION_ASKING_EXAMPLE,
  NOTIFICATION_PARTIAL_EXAMPLE,
  NON_HTTP,
  assertNotificationEntityShape,
  assertNotificationPartialShape,
  cloneContract,
} from "./fixtures/pr-reviews-contract.mjs";
import fsSync from "node:fs";

const SUBS = [{ widgetId: "reviews", criteria: { source: "reviews" }, toast: true }];
const SOURCE = NON_HTTP.notificationSource;

function partialAt(example, ts) {
  const partial = cloneContract(example);
  partial.ts = ts;
  return partial;
}

// The asking example is an entity; derive the partial the service would hand in.
function askingPartialAt(ts) {
  const partial = cloneContract(NOTIFICATION_ASKING_EXAMPLE);
  delete partial.id;
  delete partial.source;
  return { localId: partial.raw.runId, groupKey: `reviews:${partial.raw.runId}`, ...partial, ts };
}

function shapeError(assertShape, value) {
  try {
    assertShape(value);
    return null;
  } catch (error) {
    return error.message;
  }
}

async function upsert(port, partial) {
  const response = await fetch(`http://127.0.0.1:${port}/api/notifications/_test/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ upsert: partial }),
  });
  return { ok: response.ok, json: await response.json().catch(() => null) };
}

async function resolveReview(port, id, reason) {
  const response = await fetch(`http://127.0.0.1:${port}/api/notifications/_test/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resolve: id, reason }),
  });
  return response.ok;
}

async function upsertAndWait(client, port, partial) {
  const id = `${NON_HTTP.notificationIdPrefix}${partial.localId}`;
  const start = client.messages.length;
  const delta = client.waitFor(
    (message, index) =>
      index >= start &&
      message.type === "delta" &&
      message.notification?.id === id &&
      message.notification?.ts === partial.ts,
    4000,
  );
  const result = await upsert(port, partial);
  check(`reviews upsert accepted (${partial.type} @${partial.ts})`, result.ok && result.json?.changed?.includes(id), JSON.stringify(result));
  return delta;
}

check(
  "the contract's partial example is a valid reviews partial",
  shapeError(assertNotificationPartialShape, NOTIFICATION_PARTIAL_EXAMPLE) == null &&
    shapeError(assertNotificationPartialShape, askingPartialAt(Date.now())) == null,
  shapeError(assertNotificationPartialShape, askingPartialAt(Date.now())) || "",
);

const readyId = `${NON_HTTP.notificationIdPrefix}${NOTIFICATION_PARTIAL_EXAMPLE.localId}`;
const askingId = `${NON_HTTP.notificationIdPrefix}${NOTIFICATION_ASKING_EXAMPLE.raw.runId}`;

const harness = await bootNotifServer();
try {
  let client = await connectNotif(harness.port);
  await client.hello({ subscriptions: SUBS, focused: false });

  // READY edge -> one unread action entity, alert intent, exactly one OS push
  // grouped by the entity id (terminal-notifier -group = id, so read recalls it).
  const t0 = Date.now() + 1000;
  const ready = partialAt(NOTIFICATION_PARTIAL_EXAMPLE, t0);
  const readyDelta = await upsertAndWait(client, harness.port, ready);
  await sleep(200);
  const readyEntity = readyDelta.notification;
  check(
    "a READY upsert becomes reviews:<runId>, unread, priority action",
    readyEntity?.id === readyId &&
      readyEntity?.source === SOURCE &&
      readyEntity?.state === "unread" &&
      readyEntity?.priority === "action" &&
      readyEntity?.deepLink === `${NON_HTTP.deepLinkPrefix}${ready.raw.runId}`,
    JSON.stringify(readyEntity),
  );
  check(
    "the delivered entity satisfies the frozen entity contract",
    shapeError(assertNotificationEntityShape, readyEntity) == null,
    shapeError(assertNotificationEntityShape, readyEntity) || "",
  );
  check(
    "the READY delta carries toast + OS alert intent",
    readyDelta.alert?.toast === true && readyDelta.alert?.os === true,
    JSON.stringify(readyDelta.alert),
  );
  let fires = harness.osFires();
  check(
    "exactly one native push, grouped by the entity id and deep-linking the run",
    fires.length === 1 &&
      fires[0].id === readyId &&
      fires[0].title === ready.title &&
      fires[0].deepLink === ready.deepLink,
    JSON.stringify(fires),
  );

  // The service may re-upsert the same turn (reconcile, restart migration). It
  // must not look like new activity.
  const again = await upsert(harness.port, ready);
  await sleep(200);
  check(
    "re-upserting the same turn changes nothing and does not re-alert",
    again.ok && Array.isArray(again.json?.changed) && again.json.changed.length === 0 &&
      harness.osFires().length === 1 &&
      client.alerts.filter((entry) => entry.id === readyId).length === 1,
    JSON.stringify({ again: again.json, fires: harness.osFires().length, alerts: client.alerts }),
  );

  // A focused tab that can toast Reviews suppresses the native push; the toast
  // intent is still delivered.
  const focusedTab = await connectNotif(harness.port);
  await focusedTab.hello({ subscriptions: SUBS, focused: true });
  const asking = askingPartialAt(t0 + 1000);
  const askingDelta = await upsertAndWait(focusedTab, harness.port, asking);
  await sleep(200);
  check(
    "an ASKING upsert is a second, separate reviews entity",
    askingDelta.notification?.id === askingId &&
      askingDelta.notification?.type === "review-asking" &&
      askingDelta.alert?.toast === true,
    JSON.stringify(askingDelta),
  );
  check(
    "a focused tab that can toast Reviews suppresses the native push",
    harness.osFires().length === 1,
    JSON.stringify(harness.osFires()),
  );
  await focusedTab.close();
  await sleep(100);

  // Reviews DND on: newer activity stays unread (counts keep working) but
  // carries no alert intent and never reaches the OS.
  const dndOn = await setConfig(harness.port, { dnd: { sources: { reviews: true } } });
  check(
    "the Reviews DND bell is a canonical DND source",
    dndOn.ok && dndOn.json?.dnd?.sources?.reviews === true,
    JSON.stringify(dndOn.json?.dnd),
  );
  const silencedDelta = await upsertAndWait(client, harness.port, partialAt(NOTIFICATION_PARTIAL_EXAMPLE, t0 + 2000));
  await sleep(200);
  check(
    "Reviews DND keeps the newer turn unread but strips its alert intent",
    silencedDelta.notification?.state === "unread" && silencedDelta.alert == null,
    JSON.stringify(silencedDelta),
  );
  check(
    "Reviews DND keeps the native push silent",
    harness.osFires().length === 1,
    JSON.stringify(harness.osFires()),
  );

  // Disabling DND never replays what accumulated while it was on.
  const alertsBeforeOff = client.alerts.length;
  const dndOff = await setConfig(harness.port, { dnd: { sources: { reviews: false } } });
  await sleep(300);
  check(
    "disabling Reviews DND replays nothing",
    dndOff.ok && dndOff.json?.dnd?.sources?.reviews === false &&
      client.alerts.length === alertsBeforeOff &&
      harness.osFires().length === 1,
    JSON.stringify({ alerts: client.alerts.slice(alertsBeforeOff), fires: harness.osFires().length }),
  );
  const afterOff = partialAt(NOTIFICATION_PARTIAL_EXAMPLE, t0 + 3000);
  const afterOffDelta = await upsertAndWait(client, harness.port, afterOff);
  await sleep(200);
  fires = harness.osFires();
  check(
    "the next new turn after DND alerts again (one more native push)",
    afterOffDelta.alert?.toast === true && afterOffDelta.alert?.os === true &&
      fires.length === 2 && fires.at(-1)?.id === readyId,
    JSON.stringify({ alert: afterOffDelta.alert, fires }),
  );

  // Open/Later: a read is local (no upstream connector egress), and the service's
  // resolve takes a bare runId (notify.resolve prefixes it).
  const readAck = await ack(harness.port, { id: readyId, command: "read", widgetId: "reviews" });
  check("reading the Reviews card is accepted", readAck.ok && readAck.json?.state === "read", JSON.stringify(readAck));
  check(
    "notify.resolve accepts a bare runId",
    await resolveReview(harness.port, NOTIFICATION_ASKING_EXAMPLE.raw.runId, "turn-started"),
  );
  await client.settle(150, 1500);
  check(
    "the resolved ASKING card leaves the live set as resolved-upstream",
    client.entities.get(askingId)?.state === "resolved-upstream" &&
      client.entities.get(readyId)?.state === "read",
    JSON.stringify([client.entities.get(askingId)?.state, client.entities.get(readyId)?.state]),
  );
  const listed = await listNotifs(harness.port, "source=reviews");
  check(
    "the HTTP list exposes only reviews entities for source=reviews",
    (listed.notifications || []).length >= 1 &&
      (listed.notifications || []).every((entity) => entity.source === SOURCE),
    JSON.stringify(listed),
  );
  await client.close();

  // Restart: boot is silent, and the service re-upserting its current turn after
  // the restart is not new activity.
  const firesBeforeRestart = harness.osFires().length;
  await harness.restart();
  client = await connectNotif(harness.port);
  const snapshot = await client.hello({ subscriptions: SUBS, focused: false });
  check(
    "the restart snapshot keeps the Reviews card without alert flags",
    (snapshot.notifications || []).some((entity) => entity.id === readyId) &&
      client.alerts.length === 0 &&
      (await getConfig(harness.port)).dnd?.sources?.reviews === false,
    JSON.stringify({ ids: snapshot.notifications?.map((entity) => entity.id), alerts: client.alerts }),
  );
  const replay = await upsert(harness.port, afterOff);
  await sleep(250);
  check(
    "re-upserting the pre-restart turn after a restart neither re-births nor re-buzzes",
    replay.ok && replay.json?.changed?.length === 0 &&
      harness.osFires().length === firesBeforeRestart &&
      client.alerts.length === 0,
    JSON.stringify({ replay: replay.json, fires: harness.osFires().length, alerts: client.alerts }),
  );
  await client.close();
} finally {
  await harness.shutdown();
}

// Recall: the OS log seam records fires only, so prove the read/resolve recall
// in-process. The native group removed is the canonical reviews:<runId> id.
const recallDir = tmpDir("notif-reviews-recall");
const fired = [];
const recalled = [];
const recallStore = createNotificationStore({
  stateDir: recallDir,
  now: () => 10_000,
  osNotify: async ({ id }) => {
    fired.push(id);
    return { ok: true };
  },
  osRemove: async ({ id }) => {
    recalled.push(id);
    return { ok: true };
  },
  logger: { warn() {} },
});
try {
  recallStore.ingest(SOURCE, [partialAt(NOTIFICATION_PARTIAL_EXAMPLE, 1000), askingPartialAt(1000)]);
  await sleep(0);
  await recallStore.applyCommand({ id: readyId, command: "read", widgetId: "reviews" });
  recallStore.resolve(askingId, "turn-started");
  await sleep(0);
  check(
    "a Reviews push fires and is recalled by its canonical id on read and on resolve",
    fired.includes(readyId) && fired.includes(askingId) &&
      recalled.includes(readyId) && recalled.includes(askingId),
    JSON.stringify({ fired, recalled }),
  );
} finally {
  recallStore.shutdown();
  fsSync.rmSync(recallDir, { recursive: true, force: true });
}

finish("probe-notif-reviews");
