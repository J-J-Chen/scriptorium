// Probe: the server-owned type-rule lifecycle (§4) — supersede + expiry — and
// the probe-await race (a 'read' verdict must NOT resolve an entity whose
// activity advanced DURING the probe round-trip, or it hides brand-new unread).
import {
  bootNotifServer,
  connectNotif,
  emit,
  registerRule,
  configureConnector,
  forceSweep,
  check,
  finish,
} from "./notif-probe-lib.mjs";

const SUBS = [{ widgetId: "w", criteria: { source: "test" } }];

const harness = await bootNotifServer();
try {
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SUBS });

  // --- supersede: work-complete on a groupKey resolves when 'running' lands ---
  await registerRule(harness.port, { type: "work-complete", rule: { sticky: true, supersededByTypes: ["running"] } });
  await emit(harness.port, [{ localId: "wc", type: "work-complete", groupKey: "term-1", ts: 1000, title: "done" }]);
  await a.settle(150, 1500);
  check("work-complete is unread", a.entities.get("test:wc")?.state === "unread");

  await emit(harness.port, [{ localId: "run", type: "running", groupKey: "term-1", ts: 2000 }]);
  await a.settle(150, 1500);
  check("'running' superseded the stale work-complete", a.entities.get("test:wc")?.state === "resolved-upstream");
  check("resolvedReason is 'superseded'", a.entities.get("test:wc")?.resolvedReason === "superseded");

  // negative: a sibling in a DIFFERENT groupKey is not superseded
  await emit(harness.port, [{ localId: "wc2", type: "work-complete", groupKey: "term-2", ts: 1000 }]);
  await emit(harness.port, [{ localId: "run2", type: "running", groupKey: "term-1", ts: 3000 }]);
  await a.settle(150, 1500);
  check("different-groupKey sibling NOT superseded", a.entities.get("test:wc2")?.state === "unread");

  // --- expiry: a type-rule with expiry resolves past entity.expiry, un-acked ---
  await registerRule(harness.port, { type: "reminder", rule: { sticky: true, expiry: true } });
  await emit(harness.port, [{ localId: "rem", type: "reminder", ts: 1000, expiry: Date.now() - 1000, title: "past" }]);
  await a.settle(150, 1500);
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("expired reminder auto-resolves un-acked", a.entities.get("test:rem")?.state === "resolved-upstream");
  check("resolvedReason is 'expired'", a.entities.get("test:rem")?.resolvedReason === "expired");

  // --- probe-await race: new activity DURING the probe must survive ---
  await emit(harness.port, [{ localId: "race", type: "x", ts: 1000, title: "v1" }]);
  await a.settle(150, 1500);
  // when the connector's probe is invoked it first ingests newer activity for
  // test:race, THEN returns 'read' — the stale verdict must be discarded.
  await configureConnector(harness.port, {
    probe: { "test:race": "read" },
    probeAdvance: [{ localId: "race", type: "x", ts: 5000, title: "v2-new-activity" }],
  });
  await forceSweep(harness.port);
  await a.settle(200, 2000);
  check("stale 'read' verdict did NOT resolve new activity", a.entities.get("test:race")?.state === "unread");
  check("the new activity ts is reflected", a.entities.get("test:race")?.ts === 5000);

  await a.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-lifecycle");
