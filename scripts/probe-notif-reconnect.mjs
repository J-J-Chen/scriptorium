// DoD probe: reconnect/replay. Drop the WS mid-stream; a fresh connection
// catches up via cursor + snapshot with no dupes and no misses. Also covers the
// basic connect -> hello -> snapshot -> delta -> ack flow.
import {
  bootNotifServer,
  connectNotif,
  emit,
  ack,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const SUBS = [{ widgetId: "w", criteria: { source: "test" } }];

const harness = await bootNotifServer();
try {
  const a = await connectNotif(harness.port);
  const snap = await a.hello({ subscriptions: SUBS });
  check("first snapshot is empty", (snap.notifications || []).length === 0);

  for (let i = 1; i <= 5; i += 1) {
    await emit(harness.port, [{ localId: String(i), type: "x", ts: 1000 + i, title: `n${i}` }]);
  }
  await a.settle(200, 3000);
  check("live deltas delivered all 5", a.entities.size === 5, `got ${a.entities.size}`);
  check("delta carried alert for fyi (toast only)", a.alerts.length === 5);
  const cursorAfterFive = a.cursor;
  check("cursor advanced", typeof cursorAfterFive === "number" && cursorAfterFive >= 5);

  // mark one read via the HTTP command channel; expect a delta back
  const r = await ack(harness.port, { id: "test:3", command: "read", widgetId: "w" });
  check("ack read ok", r.ok && r.json?.state === "read");
  await a.settle(150, 2000);
  check("read state pushed to viewer", a.entities.get("test:3")?.state === "read");

  // drop the socket; emit 2 more while disconnected
  await a.close();
  await emit(harness.port, [{ localId: "6", type: "x", ts: 1006, title: "n6" }]);
  await emit(harness.port, [{ localId: "7", type: "x", ts: 1007, title: "n7" }]);
  await sleep(100);

  // reconnect with the stale cursor -> snapshot must reflect ALL 7, no dupes
  const b = await connectNotif(harness.port);
  const snapB = await b.hello({ subscriptions: SUBS, cursor: cursorAfterFive });
  check("reconnect snapshot has exactly 7", (snapB.notifications || []).length === 7, `got ${(snapB.notifications || []).length}`);
  const ids = new Set(snapB.notifications.map((n) => n.id));
  check("no misses (1..7 present)", [1, 2, 3, 4, 5, 6, 7].every((i) => ids.has(`test:${i}`)));
  check("no dupes (unique ids === 7)", ids.size === 7);
  check("read state survived the reconnect", b.entities.get("test:3")?.state === "read");
  check("reconnect snapshot fired no alerts", b.alerts.length === 0);

  await b.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-reconnect");
