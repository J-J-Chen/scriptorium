// DoD probe: degraded-condition GRACE (anti-spam on sleep/wake). A degraded
// source — OR a stalled widget heartbeat — must persist for the full grace
// before it mints a watchdog card, so a transient wake blip self-heals silently.
// The grace is FLAP-AWARE: a brief recovery inside the window must NOT reset the
// streak, or a chronically flapping condition would be swallowed forever (a
// fail-loud violation). System cards never fire native OS push throughout.
import {
  bootNotifServer,
  connectNotif,
  configureConnector,
  forceSweep,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const SYS = [{ widgetId: "sys", criteria: { source: "system" } }];
const GRACE = 200;
const card = (a) => a.entities.get("system:health:test");
const live = (a) => {
  const c = card(a);
  return Boolean(c && c.state === "unread");
};

// Real grace this time (the shared harness defaults it to 0 for other probes).
const harness = await bootNotifServer({ REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS: String(GRACE) });
try {
  const a = await connectNotif(harness.port);
  await a.hello({ subscriptions: SYS, focused: false });

  // --- (1) transient blip < grace -> NO card, and a sustained recovery forgets
  //         the streak so a later single blip doesn't instantly re-card ---
  await configureConnector(harness.port, { health: "degraded" });
  await forceSweep(harness.port);
  await a.settle(120, 800);
  check("transient blip does NOT card within the grace", !live(a), card(a)?.state || "absent");

  await configureConnector(harness.port, { health: "connected" });
  await sleep(GRACE + 150); // recovery held past the grace -> streak forgotten
  await forceSweep(harness.port);
  await a.settle(120, 800);
  check("recovered blip never carded", !live(a), card(a)?.state || "absent");

  // --- (2) sustained degradation surfaces ONCE after the grace, no OS buzz ---
  await configureConnector(harness.port, { health: "degraded" });
  await forceSweep(harness.port); // arms the streak; still inside the grace
  await a.settle(120, 800);
  check("sustained degrade still silent right after onset", !live(a), card(a)?.state || "absent");

  await sleep(GRACE + 150);
  await forceSweep(harness.port); // grace elapsed -> card surfaces
  await a.settle(150, 1500);
  check("sustained degradation surfaces after the grace", live(a), card(a)?.state || "absent");
  check("degraded system card fired ZERO native OS push", harness.osFires().length === 0, `fires=${harness.osFires().length}`);

  // --- (3) recovery clears the shown card promptly (no extra grace) ---
  await configureConnector(harness.port, { health: "connected" });
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("recovery resolves the shown card promptly", card(a)?.state === "resolved-upstream", card(a)?.state || "absent");

  // --- (4) the fail-loud guard: a CHRONIC FLAP (fail / recover / fail, each
  //         hop shorter than the grace but spanning more than the grace from the
  //         first failure) must STILL surface. A naive reset-on-recovery would
  //         swallow this forever. ---
  await configureConnector(harness.port, { health: "degraded" });
  await forceSweep(harness.port); // first failure (t0)
  await sleep(GRACE * 0.75);
  await configureConnector(harness.port, { health: "connected" });
  await forceSweep(harness.port); // brief recovery inside the window — must NOT reset
  await sleep(GRACE * 0.75);
  await configureConnector(harness.port, { health: "degraded" });
  await forceSweep(harness.port); // now > grace since t0 -> must surface
  await a.settle(150, 1500);
  check("a chronic flap is NOT swallowed — it surfaces past the grace", live(a), card(a)?.state || "absent");
  check("a flapping condition still fires ZERO OS", harness.osFires().length === 0, `fires=${harness.osFires().length}`);

  // --- (5) a STALLED widget heartbeat is graced exactly like a degraded source.
  //         A dashboard tab whose ping froze on a laptop sleep/wake (or got
  //         throttled while backgrounded) goes stale then resumes seconds later;
  //         the grace keeps the watchdog from false-alarming "<widget> stopped
  //         updating" on every wake. Only a stall sustained past the grace cards. ---
  const b = await connectNotif(harness.port);
  await b.hello({ subscriptions: [{ widgetId: "w", criteria: { source: "test" } }] });
  const stall = () => a.entities.get("system:widget-stalled:w");

  // heartbeat frozen 2 min ago -> stale (> widgetStallMs) -> arms the streak
  b.send({ type: "widget-ping", widgetId: "w", lastUpdateTs: Date.now() - 120000 });
  await sleep(120);
  await forceSweep(harness.port);
  await a.settle(120, 800);
  check("a fresh widget stall is silent within the grace", stall()?.state !== "unread", stall()?.state || "absent");

  await sleep(GRACE + 150);
  await forceSweep(harness.port); // grace elapsed -> the stall surfaces
  await a.settle(150, 1500);
  check("a sustained widget stall surfaces after the grace", stall()?.state === "unread", stall()?.state || "absent");
  check("the widget-stall card fired ZERO native OS push", harness.osFires().length === 0, `fires=${harness.osFires().length}`);

  // heartbeat resumes -> the shown stall card resolves promptly (no extra grace)
  b.send({ type: "widget-ping", widgetId: "w", lastUpdateTs: Date.now() });
  await sleep(120);
  await forceSweep(harness.port);
  await a.settle(150, 1500);
  check("a resumed heartbeat resolves the stall card", stall()?.state === "resolved-upstream", stall()?.state || "absent");
  await b.close();

  await a.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-degrade-grace");
