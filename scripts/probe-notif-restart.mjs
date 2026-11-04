// DoD probe: restart-survival. Kill the server with unread/read/dismissed items
// and the state comes back intact on boot — with NO stale re-fire (boot is
// silent; only deltas alert, snapshots don't).
import {
  bootNotifServer,
  connectNotif,
  emit,
  ack,
  systemEmit,
  listNotifs,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const SUBS = [{ widgetId: "w", criteria: { source: "test" } }];

const harness = await bootNotifServer();
try {
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SUBS });

  await emit(harness.port, [{ localId: "1", type: "x", ts: 1000, title: "action", priority: "action" }]);
  await emit(harness.port, [{ localId: "2", type: "x", ts: 1000, title: "fyi", priority: "fyi" }]);
  await emit(harness.port, [{ localId: "3", type: "x", ts: 1000, title: "third" }]);
  await a.settle(200, 3000);

  await ack(harness.port, { id: "test:1", command: "read", widgetId: "w" });
  await ack(harness.port, { id: "test:2", command: "dismiss", widgetId: "w" });
  await a.settle(200, 2000);
  check("pre-restart: 3 entities, states set", a.entities.size === 3 && a.entities.get("test:1").state === "read" && a.entities.get("test:2").state === "dismissed");

  // Older versions recorded a successful manual runaway kill as a persistent
  // system card. Seed one so restart proves the retirement migration clears it
  // even with the leak sweep off (the default for this temp state dir).
  await systemEmit(harness.port, {
    type: "runaway-killed",
    key: "runaway-killed-legacy",
    title: "Killed runaway process (pid 5150)",
    body: "Killed on request.",
    priority: "fyi",
  });

  await a.close();
  const firesBefore = harness.osFires().length;

  // graceful restart (SIGTERM -> fresh boot, same state dir)
  await harness.restart({
    REPORT_VIEWER_NOTIF: "1",
    REPORT_VIEWER_NOTIF_TEST: "1",
    REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_NOTIF_OS_LOG: harness.osLog,
  });
  await sleep(300);

  const b = await connectNotif(harness.port);
  const snap = await b.hello({ subscriptions: SUBS });
  check("restart preserved all 3 entities", (snap.notifications || []).length === 3, `got ${(snap.notifications || []).length}`);
  check("read state durable across restart", b.entities.get("test:1")?.state === "read");
  check("dismissed + watermark durable across restart", b.entities.get("test:2")?.state === "dismissed" && b.entities.get("test:2")?.dismissWatermarkTs === 1000);
  check("unread state durable across restart", b.entities.get("test:3")?.state === "unread");
  check("restart snapshot fired NO alerts", b.alerts.length === 0);
  const legacy = (await listNotifs(harness.port, "source=system")).notifications.find(
    (notification) => notification.id === "system:runaway-killed-legacy",
  );
  check(
    "restart retires a legacy killed-success card",
    !legacy || legacy.state === "resolved-upstream",
    legacy?.state || "absent",
  );

  await sleep(300); // give any errant boot reconcile a chance to (wrongly) fire
  const firesAfter = harness.osFires().length;
  check("no stale OS re-fire on boot", firesAfter === firesBefore, `${firesBefore}->${firesAfter}`);

  await b.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-restart");
