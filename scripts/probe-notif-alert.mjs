// DoD probe: multi-tab single-alert + alerting policy + the watchdog's silent-
// stall detection. Two away tabs -> exactly one OS notification (server fires
// natively, singular by construction); only a focused MATCHING toast recipient
// suppresses OS; fyi never OS-alerts; re-alert on every new activity; a widget
// that keeps its channel alive but stops updating is surfaced loudly.
import {
  bootNotifServer,
  connectNotif,
  emit,
  forceSweep,
  listNotifs,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const SUBS = [{ widgetId: "w", criteria: { source: "test" } }];
const SYSTEM_ONLY = [
  { widgetId: "global-center", criteria: { source: "system" }, toast: false },
];
const MATCHING_NO_TOAST = [
  { widgetId: "global-center", criteria: { source: "test" }, toast: false },
];

const harness = await bootNotifServer();
try {
  // two tabs, both away (focused:false)
  const a = await connectNotif(harness.port);
  const b = await connectNotif(harness.port);
  await a.hello({ subscriptions: SUBS, focused: false });
  await b.hello({ subscriptions: SUBS, focused: false });

  // action notification, both away -> ONE OS fire, data on BOTH tabs
  await emit(harness.port, [{ localId: "1", type: "x", ts: 1000, title: "act", priority: "action" }]);
  await a.settle(150, 2000);
  await b.settle(150, 2000);
  await sleep(100);
  check("multi-tab: exactly ONE OS fire", harness.osFires().length === 1, `fires=${harness.osFires().length}`);
  check("both tabs received the data", a.entities.has("test:1") && b.entities.has("test:1"));
  check("action delta carried os:true", a.alerts.find((x) => x.id === "test:1")?.alert.os === true);

  // A focused tab that is NOT subscribed to this entity cannot show its toast,
  // so it must not suppress native delivery. This is the exact former real-FE
  // shape: the only focused subscription was system-only.
  const c = await connectNotif(harness.port);
  await c.hello({ subscriptions: SYSTEM_ONLY, focused: true });
  await emit(harness.port, [{ localId: "2", type: "x", ts: 1000, title: "act2", priority: "action" }]);
  await b.settle(150, 2000);
  await sleep(100);
  check(
    "focused unrelated tab does not suppress OS",
    harness.osFires().length === 2,
    `fires=${harness.osFires().length}`,
  );
  check(
    "unrelated focused tab receives no data while matching away tab does",
    !c.entities.has("test:2") && b.entities.has("test:2"),
  );

  // Matching criteria are not sufficient either: toast:false means the focused
  // tab still cannot provide the in-app replacement for native delivery.
  const resubscribeAt = c.messages.length;
  const resubscribed = c.waitFor(
    (message, index) => index >= resubscribeAt && message.type === "snapshot",
  );
  c.send({ type: "resubscribe", subscriptions: MATCHING_NO_TOAST });
  await resubscribed;
  await emit(harness.port, [{ localId: "3", type: "x", ts: 1000, title: "act3", priority: "action" }]);
  await c.settle(150, 2000);
  await sleep(100);
  check(
    "focused matching no-toast tab does not suppress OS",
    harness.osFires().length === 3,
    `fires=${harness.osFires().length}`,
  );
  check("matching no-toast tab still receives data", c.entities.has("test:3"));

  // A focused matching toast recipient DOES suppress the OS fire: its in-app
  // toast is the singular replacement.
  a.send({ type: "focus", focused: true });
  await sleep(100);
  await emit(harness.port, [{ localId: "4", type: "x", ts: 1000, title: "act4", priority: "action" }]);
  await sleep(150);
  check(
    "focused matching toast recipient suppresses OS",
    harness.osFires().length === 3,
    `fires=${harness.osFires().length}`,
  );
  check("data still delivered while focused", a.entities.has("test:4") && b.entities.has("test:4"));

  // fyi never OS-alerts
  a.send({ type: "focus", focused: false });
  await sleep(100);
  await emit(harness.port, [{ localId: "5", type: "x", ts: 1000, title: "info", priority: "fyi" }]);
  await sleep(150);
  check("fyi does not OS-alert", harness.osFires().length === 3, `fires=${harness.osFires().length}`);
  check("fyi delta carried os:false", a.alerts.find((x) => x.id === "test:5")?.alert.os === false);

  // re-alert on every new activity (action, away again)
  await emit(harness.port, [{ localId: "1", type: "x", ts: 5000, title: "act-again", priority: "action" }]);
  await sleep(150);
  check("re-alert on new activity", harness.osFires().length === 4, `fires=${harness.osFires().length}`);

  // silent stall: channel alive (recent widget-ping) but the widget's last
  // update is ancient -> watchdog raises a system card.
  a.send({ type: "widget-ping", widgetId: "w", lastUpdateTs: Date.now() - 120000 });
  await sleep(100);
  await forceSweep(harness.port);
  await sleep(150);
  const sys = await listNotifs(harness.port, "source=system");
  const stalled = (sys.notifications || []).find((n) => n.id === "system:widget-stalled:w");
  check("silent-stall surfaced as a system card", stalled && stalled.state === "unread", stalled ? stalled.state : "missing");

  await a.close();
  await b.close();
  await c.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-alert");
