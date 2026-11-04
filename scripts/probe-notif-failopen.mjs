// DoD probe: source-down fail-open. A reconcile error keeps prior entities,
// surfaces a `system` source-degraded card, and resolves NOTHING. resolution
// (resolved-upstream) happens ONLY via probe(), which keeps the card on
// 'unknown'/error and resolves only on an explicit 'read' verdict.
import {
  bootNotifServer,
  connectNotif,
  emit,
  configureConnector,
  forceSweep,
  check,
  finish,
} from "./notif-probe-lib.mjs";

const SUBS = [
  { widgetId: "w", criteria: { source: "test" } },
  { widgetId: "sys", criteria: { source: "system" } },
];

const harness = await bootNotifServer();
try {
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SUBS });

  await emit(harness.port, [{ localId: "1", type: "x", ts: 1000, title: "held" }]);
  await a.settle(150, 2000);
  check("entity present before failure", a.entities.get("test:1")?.state === "unread");

  // reconcile throws -> degraded surfaced, nothing resolved
  await configureConnector(harness.port, { throws: true, bump: true });
  await a.settle(200, 2500);
  const degraded = a.entities.get("system:degraded:test");
  check("source-degraded system card surfaced", degraded && degraded.state === "unread", degraded ? degraded.state : "missing");
  check("held entity NOT resolved by reconcile error", a.entities.get("test:1")?.state === "unread");

  // recovery clears the degraded card
  await configureConnector(harness.port, { throws: false, returns: [{ localId: "1", type: "x", ts: 1000 }], bump: true });
  await a.settle(200, 2500);
  check("degraded card cleared on recovery", a.entities.get("system:degraded:test")?.state === "resolved-upstream");

  // probe fail-open: 'unknown' keeps the card
  await configureConnector(harness.port, { probe: { "test:1": "unknown" } });
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("probe 'unknown' keeps the card", a.entities.get("test:1")?.state === "unread");

  // probe 'read' is the ONLY thing that resolves it
  await configureConnector(harness.port, { probe: { "test:1": "read" } });
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("probe 'read' resolves upstream", a.entities.get("test:1")?.state === "resolved-upstream");

  await a.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-failopen");
