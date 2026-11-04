// Probe: the central notifier / watchdog (§9) behaviors that the first review
// found broken — persistent-condition re-alert suppression, dismissable system
// cards, the os-fire-failure no-self-re-fire guard, FE-error dedupe, connector
// health escalation+recovery, and multi-tab stall aggregation.
import fsSync from "node:fs";
import { createNotificationStore } from "../notification-store.js";
import {
  bootNotifServer,
  connectNotif,
  emit,
  ack,
  configureConnector,
  forceSweep,
  reportError,
  listNotifs,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";

const SYS = [{ widgetId: "sys", criteria: { source: "system" } }];
const sysCards = async (port) => (await listNotifs(port, "source=system")).notifications;

const harness = await bootNotifServer();
try {
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SYS, focused: false });

  // --- persistent degraded health surfaces ONCE and re-alerts ONCE ---
  await configureConnector(harness.port, { health: "auth-expired" });
  await forceSweep(harness.port);
  await forceSweep(harness.port);
  await forceSweep(harness.port);
  await a.settle(200, 2500);
  check("degraded health surfaced as a system card", a.entities.get("system:health:test")?.state === "unread");
  check("system card fired NO native OS alert (in-app/toast only — never piles up in Notification Center)", harness.osFires().length === 0, `fires=${harness.osFires().length}`);

  // --- a dismissed system card STAYS dismissed across sweeps (not resurrected) ---
  await ack(harness.port, { id: "system:health:test", command: "dismiss", widgetId: "sys" });
  await a.settle(150, 1500);
  check("system card dismissed", a.entities.get("system:health:test")?.state === "dismissed");
  await forceSweep(harness.port);
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("dismissed system card stays dismissed across sweeps", a.entities.get("system:health:test")?.state === "dismissed");
  check("still no OS buzz after dismiss", harness.osFires().length === 0, `fires=${harness.osFires().length}`);

  // --- recovery resolves the card ---
  await configureConnector(harness.port, { health: "connected" });
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("health recovery resolves the card", a.entities.get("system:health:test")?.state === "resolved-upstream");

  // --- a FLAP (resolve -> re-degrade, the sleep/wake bug) resurfaces in-app but
  // NEVER mints a fresh native OS entry; every flap would otherwise strand an
  // un-recallable "notifications are down" alert in Notification Center. ---
  await configureConnector(harness.port, { health: "auth-expired" });
  await forceSweep(harness.port);
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("re-degraded system card resurfaces in-app", a.entities.get("system:health:test")?.state === "unread");
  check("a flapping system condition fires ZERO OS across the whole run", harness.osFires().length === 0, `fires=${harness.osFires().length}`);

  // --- FE-error intake dedupes identical messages into ONE loud card ---
  await reportError(harness.port, { message: "boom" });
  await reportError(harness.port, { message: "boom" });
  await reportError(harness.port, { message: "boom" });
  await sleep(200);
  const errCards = (await sysCards(harness.port)).filter((n) => n.type === "fe-error" && n.state !== "resolved-upstream");
  check("identical FE errors dedupe to one card", errCards.length === 1, `cards=${errCards.length}`);

  // --- multi-tab stall aggregation: one fresh tab keeps the widget alive ---
  const t1 = await connectNotif(harness.port);
  const t2 = await connectNotif(harness.port);
  await t1.hello({ subscriptions: [{ widgetId: "shared", criteria: { source: "test" } }] });
  await t2.hello({ subscriptions: [{ widgetId: "shared", criteria: { source: "test" } }] });
  t1.send({ type: "widget-ping", widgetId: "shared", lastUpdateTs: Date.now() - 120000 }); // stale tab
  t2.send({ type: "widget-ping", widgetId: "shared", lastUpdateTs: Date.now() }); // fresh tab
  await sleep(150);
  await forceSweep(harness.port);
  await sleep(150);
  const stalled = (await sysCards(harness.port)).find((n) => n.id === "system:widget-stalled:shared" && n.state !== "resolved-upstream");
  check("a fresh tab prevents a false multi-tab stall", !stalled);
  await t1.close();
  await t2.close();
  await a.close();
} finally {
  await harness.shutdown();
}

// --- os-fire failure must NOT self-re-fire (the os-fire-failed loop) ---
const h2 = await bootNotifServer({ REPORT_VIEWER_NOTIF_OS_FORCE: "fail" });
try {
  const c = await connectNotif(h2.port);
  await c.hello({ subscriptions: SYS, focused: false });
  await emit(h2.port, [{ localId: "1", type: "x", ts: 1000, title: "act", priority: "action" }]);
  await c.settle(300, 2500);
  await sleep(600); // give any runaway loop time to spin up
  check("os-fire-failed surfaced as a system card", c.entities.get("system:os-fire-failed")?.state === "unread");
  check("os failure did NOT self-re-fire (bounded fires)", h2.osFires().length <= 2, `fires=${h2.osFires().length}`);
  check(
    "os-fire-failed body stays stable (not the per-alert command)",
    c.entities.get("system:os-fire-failed")?.body === "native notification could not be delivered",
  );
  await c.close();
} finally {
  await h2.shutdown();
}

// A failed native fire is a persistent condition: later distinct errors must
// not resurrect a dismissed card, and the next successful delivery clears it.
const osFailDir = tmpDir("os-fire-failed");
let osOutcome = { ok: false, error: "fail-A" };
const osFailStore = createNotificationStore({
  stateDir: osFailDir,
  now: (() => {
    let t = 10_000;
    return () => {
      t += 1;
      return t;
    };
  })(),
  osNotify: async () => osOutcome,
  osRemove: async () => ({ ok: true }),
  logger: { warn() {} },
});
try {
  osFailStore.ingest("test", [{ localId: "1", type: "x", ts: 1000, title: "act", priority: "action" }]);
  await sleep(20);
  const failed = osFailStore.get("system:os-fire-failed");
  check("store: first native miss cards os-fire-failed", failed?.state === "unread");
  check(
    "store: card body is stable",
    failed?.body === "native notification could not be delivered",
  );
  const ts1 = failed?.ts;
  osOutcome = { ok: false, error: "fail-B-different-command" };
  osFailStore.ingest("test", [{ localId: "2", type: "x", ts: 2000, title: "act2", priority: "action" }]);
  await sleep(20);
  check(
    "store: a later distinct miss does not advance ts",
    osFailStore.get("system:os-fire-failed")?.ts === ts1,
  );

  await osFailStore.applyCommand({ id: "system:os-fire-failed", command: "dismiss", widgetId: "w" });
  osOutcome = { ok: false, error: "fail-C" };
  osFailStore.ingest("test", [{ localId: "3", type: "x", ts: 3000, title: "act3", priority: "action" }]);
  await sleep(20);
  check(
    "store: dismissed card stays dismissed across a later distinct miss",
    osFailStore.get("system:os-fire-failed")?.state === "dismissed",
  );

  osOutcome = { ok: true, method: "terminal-notifier", degraded: false };
  osFailStore.ingest("test", [{ localId: "4", type: "x", ts: 4000, title: "act4", priority: "action" }]);
  await sleep(20);
  check(
    "store: a later successful fire resolves os-fire-failed",
    osFailStore.get("system:os-fire-failed")?.state === "resolved-upstream",
  );
} finally {
  osFailStore.shutdown();
  fsSync.rmSync(osFailDir, { recursive: true, force: true });
}
finish("probe-notif-watchdog");
