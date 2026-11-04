// WAKE wake notifications (docs/designs/TASKS-DESIGN.md 2026-10-08): the user uses sleep as
// their personal notification system, so every dormant->awake return of a WAKE
// task is a `wake:<taskId>` card in the notification store (in-app toast + list
// card + server-native OS push when away), one alert per wake episode
// (ts = lastWake.at). Pins, end to end over a real isolated server:
//   a date wake births exactly one alerted card + one OS fire; a repeat sweep
//   and the `wake` connector floor never re-alert it; reading/dismissing the
//   card never touches the task; the user's disposition (pick/sleep/done)
//   resolves it; a re-sleep + re-wake re-alerts even after a dismiss; the
//   user's own wake (cool or hot) is not an alarm; a typed hot reopen and any
//   agent-ref activity return stay the agent card's job, while a hot DATE
//   reopen gets a card (raw.terminalId) that the hot clear resolves; DND never
//   silences a date wake, while an ACTIVITY wake answers to its source's DND
//   bell; a wake due during downtime alerts once, after the boot quiet window,
//   even after a second restart inside that window or a long gap (the owed
//   lastWake.notified), and never again on a later restart; and every corrupt
//   tasks.json quarantine raises a fresh tasks-state-corrupt card.
// Boots through bootNotifServer -> bootProbeServer (pkill of its tmp dir on
// teardown); REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS is a TASKS_TEST-only seam.
import fsSync from "node:fs";
import path from "node:path";
import {
  bootNotifServer,
  connectNotif,
  ack,
  listNotifs,
  setConfig,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const SUBS = [{ widgetId: "wake", criteria: { source: "wake" } }];
const DND_ALL = { slack: true, linear: true, gmail: true, gcal: true, reviews: true };

const harness = await bootNotifServer({
  REPORT_VIEWER_TASKS: "1",
  REPORT_VIEWER_TASKS_TEST: "1",
  REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "600",
});
const port = harness.port;
const clients = [];

async function post(route, body = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}
const tasks = async () =>
  (await (await fetch(`http://127.0.0.1:${port}/api/tasks`)).json()).tasks || [];
const task = async (id) => (await tasks()).find((t) => t.id === id) || null;
const card = async (id) =>
  ((await listNotifs(port)).notifications || []).find((n) => n.id === id) || null;
const sweep = () => post("/api/tasks/_test/sweep");
const floor = () => post("/api/notifications/_test/reconcile", { source: "wake" });
const osFor = (id) => harness.osFires().filter((f) => f.id === id);
const alertsFor = (client, id) => client.alerts.filter((a) => a.id === id);
async function until(read, timeoutMs = 4000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}
async function tab() {
  const client = await connectNotif(port);
  clients.push(client);
  await client.hello({ subscriptions: SUBS, focused: false });
  return client;
}
// Capture a cool task that is asleep until `ms` from now, then let it come due.
async function captureDue(title, ms = 200) {
  const res = await post("/api/tasks/capture", { title, wakeAt: Date.now() + ms });
  if (!res.json?.ok) throw new Error(`capture failed: ${JSON.stringify(res.json)}`);
  return res.json.id;
}
async function wakeAll(ms = 200) {
  await sleep(ms + 120);
  await sweep();
}

try {
  await sleep(900); // past the 600 ms boot quiet window of the first boot
  const a = await tab();

  // --- 1) a date wake: exactly one alerted card + one OS fire ----------------
  const A = await captureDue("Call the bank back");
  const cardA = `wake:${A}`;
  check("an asleep capture has no card yet", !(await card(cardA)));
  await wakeAll();
  const woke = await task(A);
  check("the date wake surfaced the task to the tray", woke?.state === "tray" && woke?.surfaceReason === "date");
  check("the woken task carries lastWake {at, reason:date, from:asleep}",
    Number.isFinite(woke?.lastWake?.at) && woke.lastWake.reason === "date" && woke.lastWake.from === "asleep",
    JSON.stringify(woke?.lastWake));
  await a.waitFor((m) => m.type === "delta" && m.notification?.id === cardA, 3000).catch(() => null);
  await a.settle(150, 1500);
  const eA = a.entities.get(cardA);
  check("one wake:<id> card reached the subscriber",
    eA?.source === "wake" && eA.type === "task-woke" && eA.priority === "action" && eA.state === "unread",
    JSON.stringify(eA));
  check("the card is the task's title + a reason body, ts = lastWake.at",
    eA?.title === "Call the bank back" && /^Your sleep is up · /.test(eA?.body || "") && eA?.ts === woke?.lastWake?.at,
    `${eA?.title} | ${eA?.body} | ${eA?.ts} vs ${woke?.lastWake?.at}`);
  check("the card deep-links into WAKE (#open=wake:<id>)",
    eA?.deepLink === `#open=${encodeURIComponent(`wake:${A}`)}`, eA?.deepLink);
  check("raw carries the routing contract",
    eA?.raw?.taskId === A && eA.raw.lane === "cool" && eA.raw.reason === "date" &&
      eA.raw.wokeFrom === "asleep" && eA.raw.terminalId === null && eA.raw.slackRef === null &&
      eA.raw.source === "manual" && eA.raw.url === null,
    JSON.stringify(eA?.raw));
  const alertA = alertsFor(a, cardA);
  check("the wake delta carried one alert {toast, os}",
    alertA.length === 1 && alertA[0].alert.toast === true && alertA[0].alert.os === true, JSON.stringify(alertA));
  check("exactly one server-native OS fire for the wake",
    Boolean(await until(() => osFor(cardA).length === 1)) && osFor(cardA).length === 1 &&
      osFor(cardA)[0].title === "Call the bank back" && osFor(cardA)[0].deepLink === eA?.deepLink,
    JSON.stringify(osFor(cardA)));

  // --- 2) a repeat sweep and the connector floor never re-alert -------------
  await sweep();
  await floor();
  await floor();
  await a.settle(150, 1200);
  await sleep(200);
  check("a repeat sweep + the wake floor add no alert", alertsFor(a, cardA).length === 1);
  check("... and no second OS fire", osFor(cardA).length === 1);
  check("... and the card stays live on the same episode",
    (await card(cardA))?.state === "unread" && (await card(cardA))?.ts === woke.lastWake.at);

  // --- 3) the card is one-way: read/dismiss never touches the task ----------
  const read = await ack(port, { id: cardA, command: "read", widgetId: "wake" });
  check("reading the card is accepted", read.ok, JSON.stringify(read.json));
  check("reading the card leaves the task in the tray", (await task(A))?.state === "tray");
  const dismiss = await ack(port, { id: cardA, command: "dismiss", widgetId: "wake" });
  check("dismissing the card is accepted", dismiss.ok, JSON.stringify(dismiss.json));
  check("dismissing the card leaves the task in the tray, same episode",
    (await task(A))?.state === "tray" && (await task(A))?.lastWake?.at === woke.lastWake.at);
  check("the card is dismissed", (await card(cardA))?.state === "dismissed");
  await floor();
  await sleep(150);
  check("the floor does not resurrect a dismissed card", (await card(cardA))?.state === "dismissed");

  // --- 4) re-sleep then re-wake re-alerts, even after a dismiss -------------
  await post("/api/tasks/sleep", { id: A, date: Date.now() + 200 });
  await sleep(100);
  check("sleeping the task resolves its card", (await card(cardA))?.state === "resolved-upstream");
  await wakeAll(100);
  const woke2 = await task(A);
  check("the second wake is a new episode", woke2?.state === "tray" && woke2.lastWake.at > woke.lastWake.at);
  await a.settle(150, 1500);
  check("the re-wake revives the card unread on the new episode",
    a.entities.get(cardA)?.state === "unread" && a.entities.get(cardA)?.ts === woke2.lastWake.at);
  check("the re-wake alerts again (2 alerts)", alertsFor(a, cardA).length === 2);
  check("the re-wake fires the OS again (2 fires)", Boolean(await until(() => osFor(cardA).length === 2)));

  // --- 5) the user's disposition resolves the card ---------------------------
  const B = await captureDue("Pick me");
  const C = await captureDue("Sleep me again");
  const D = await captureDue("Finish me");
  await wakeAll();
  await a.settle(150, 1500);
  check("three due wakes => three live cards",
    [B, C, D].every((id) => a.entities.get(`wake:${id}`)?.state === "unread"));
  await post("/api/tasks/pick", { id: B });
  await post("/api/tasks/sleep", { id: C, date: Date.now() + 60 * 60_000 });
  await post("/api/tasks/done", { id: D });
  await a.settle(150, 1500);
  check("pick resolves the card", (await card(`wake:${B}`))?.state === "resolved-upstream");
  check("sleep resolves the card", (await card(`wake:${C}`))?.state === "resolved-upstream");
  check("done resolves the card", (await card(`wake:${D}`))?.state === "resolved-upstream");
  check("the resolutions reached the subscriber",
    [B, C, D].every((id) => a.entities.get(`wake:${id}`)?.state === "resolved-upstream"));
  await floor();
  await sleep(150);
  check("the floor never revives a disposed card (picked task in Today)",
    (await card(`wake:${B}`))?.state === "resolved-upstream" && alertsFor(a, `wake:${B}`).length === 1);

  // --- 6) the user's own wake is not an alarm --------------------------------
  const M = (await post("/api/tasks/capture", { title: "Wake me by hand", wakeAt: Date.now() + 60 * 60_000 })).json.id;
  const manual = await post("/api/tasks/wake", { id: M });
  check("a manual wake brings the task back", manual.json?.ok !== false && ["tray", "today"].includes((await task(M))?.state),
    JSON.stringify(manual.json));
  check("a manual wake stamps lastWake reason manual", (await task(M))?.lastWake?.reason === "manual");
  await floor();
  await a.settle(150, 800);
  check("a manual wake gets no card", !(await card(`wake:${M}`)) && !a.entities.has(`wake:${M}`));
  // The same for a slept HOT loop (a Sleeping-row p/w, the ledger's Enter): it
  // reopens `open`, a live card state, so only the `manual` rule keeps it quiet.
  const hm = await post("/api/tasks/_test/hot-signal", { terminalId: "TERM-WAKE-MANUAL", type: "completion", title: "claude · manual" });
  const hotManual = hm.json?.result?.id;
  await post("/api/tasks/sleep", { id: hotManual, date: Date.now() + 60 * 60_000 });
  check("the hot loop is asleep before the user wakes it", (await task(hotManual))?.state === "asleep");
  await post("/api/tasks/wake", { id: hotManual });
  const hmTask = await task(hotManual);
  check("the user's wake reopens the slept hot loop open (lastWake.reason manual)",
    hmTask?.state === "open" && hmTask?.lane === "hot" && hmTask?.lastWake?.reason === "manual",
    JSON.stringify({ state: hmTask?.state, lastWake: hmTask?.lastWake }));
  await floor();
  await a.settle(150, 800);
  await sleep(150);
  check("a hot manual wake gets no wake:hot:<T> card",
    !(await card(`wake:${hotManual}`)) && !a.entities.has(`wake:${hotManual}`));
  check("... and no OS fire", osFor(`wake:${hotManual}`).length === 0);

  // --- 7) the hot lane -------------------------------------------------------
  // A typed reopen of a slept hot loop: the agent:<terminal> card already
  // alerts for that exact event, so no wake card.
  const sig = await post("/api/tasks/_test/hot-signal", { terminalId: "TERM-WAKE-SIG", type: "completion", title: "claude · sig" });
  const hotSig = sig.json?.result?.id;
  await post("/api/tasks/sleep", { id: hotSig, date: Date.now() + 60 * 60_000 });
  const reopened = await post("/api/tasks/_test/hot-signal", { terminalId: "TERM-WAKE-SIG", type: "completion" });
  check("a typed signal reopens the slept hot loop", reopened.json?.result?.woke === true && (await task(hotSig))?.state === "open");
  await floor();
  await a.settle(150, 800);
  check("a typed hot reopen gets no wake card", !(await card(`wake:${hotSig}`)));

  // Any ACTIVITY return of an agent-terminal task: the store returns asleep/
  // waiting/parked ones by date only, and the dropped resurface it still allows
  // gets no card either (the agent card owns agent events; the user's own
  // typing moves the same cursor).
  const ag = await post("/api/tasks/capture", { title: "delegated run", sourceRef: { source: "agent", key: "TERM-WAKE-AGENT" } });
  const agId = ag.json?.id;
  await post("/api/tasks/drop", { id: agId });
  check("a dropped agent-ref task stays live as dropped", (await task(agId))?.state === "dropped");
  await post("/api/tasks/ingest", { source: "agent", items: [{ id: agId, ts: Date.now() }] });
  check("new agent activity resurfaces the dropped task (store behavior kept)",
    (await task(agId))?.state === "tray" && (await task(agId))?.lastWake?.reason === "resurface");
  await floor();
  await a.settle(150, 800);
  await sleep(150);
  check("an agent-ref activity return gets no wake card", !(await card(`wake:${agId}`)) && !a.entities.has(`wake:${agId}`));
  check("... and no OS fire", osFor(`wake:${agId}`).length === 0);

  // A hot sleep that comes due by DATE is the user's alarm: it gets a card.
  const dsig = await post("/api/tasks/_test/hot-signal", { terminalId: "TERM-WAKE-DATE", type: "completion", title: "claude · date" });
  const hotDate = dsig.json?.result?.id;
  await post("/api/tasks/sleep", { id: hotDate, date: Date.now() + 200 });
  await wakeAll();
  const hotWoke = await task(hotDate);
  check("a hot date wake reopens the loop", hotWoke?.state === "open" && hotWoke?.lastWake?.reason === "date");
  await a.settle(150, 1500);
  const eHot = a.entities.get(`wake:${hotDate}`);
  check("a hot date wake gets a card with raw.terminalId",
    eHot?.state === "unread" && eHot.raw?.lane === "hot" && eHot.raw?.terminalId === "TERM-WAKE-DATE",
    JSON.stringify(eHot?.raw));
  check("... and it alerts once", alertsFor(a, `wake:${hotDate}`).length === 1);
  const cleared = await post("/api/tasks/_test/hot-input", { terminalId: "TERM-WAKE-DATE" });
  check("input clears the reopened (open) hot loop", cleared.json?.result?.cleared === true, JSON.stringify(cleared.json));
  await a.settle(150, 1000);
  check("the hot clear resolves the card", (await card(`wake:${hotDate}`))?.state === "resolved-upstream");

  // --- 8) DND never silences a self-set alarm --------------------------------
  const dnd = await setConfig(port, { dnd: { sources: { ...DND_ALL, wake: true } } });
  check("DND on for every DND source", dnd.ok, JSON.stringify(dnd.json));
  const N = await captureDue("Alarm under DND");
  await wakeAll();
  await a.settle(150, 1500);
  check("a wake under DND still alerts toast + os",
    alertsFor(a, `wake:${N}`).length === 1 && alertsFor(a, `wake:${N}`)[0].alert.os === true);
  check("... and still fires the OS", Boolean(await until(() => osFor(`wake:${N}`).length === 1)));
  const DND_OFF = { slack: false, linear: false, gmail: false, gcal: false, reviews: false };
  await setConfig(port, { dnd: { sources: DND_OFF } });

  // An ACTIVITY wake is the source's own event: it answers to that source's DND
  // bell (the source card for the same comment is silenced too), while a date
  // wake of the same task stays a self-set alarm.
  const L = "linear:ENG-1";
  await post("/api/tasks/ingest", { source: "linear", items: [{ id: L, title: "ENG-1 review", ts: 1000, sourceRef: { source: "linear", key: "ENG-1" } }] });
  await post("/api/tasks/sleep", { id: L, date: Date.now() + 60 * 60_000, watermark: 1000 });
  await setConfig(port, { dnd: { sources: { ...DND_OFF, linear: true } } });
  await post("/api/tasks/ingest", { source: "linear", items: [{ id: L, ts: 2000 }] });
  const lWoke = await task(L);
  check("a teammate's comment watermark-wakes the slept Linear task",
    lWoke?.state === "tray" && lWoke?.lastWake?.reason === "watermark", JSON.stringify(lWoke?.lastWake));
  await a.settle(150, 1500);
  check("under Linear DND the activity wake card is created (unread) ...",
    a.entities.get(`wake:${L}`)?.state === "unread" && a.entities.get(`wake:${L}`)?.raw?.source === "linear");
  await sleep(200);
  check("... but neither toasts nor fires the OS (the source's DND applies)",
    alertsFor(a, `wake:${L}`).length === 0 && osFor(`wake:${L}`).length === 0,
    JSON.stringify({ alerts: alertsFor(a, `wake:${L}`), os: osFor(`wake:${L}`) }));
  await post("/api/tasks/sleep", { id: L, date: Date.now() + 200 });
  await wakeAll();
  await a.settle(150, 1500);
  check("a DATE wake of the same Linear task under Linear DND still alerts",
    (await task(L))?.lastWake?.reason === "date" && alertsFor(a, `wake:${L}`).length === 1 &&
      Boolean(await until(() => osFor(`wake:${L}`).length === 1)));
  await setConfig(port, { dnd: { sources: DND_OFF } });
  await post("/api/tasks/sleep", { id: L, date: Date.now() + 60 * 60_000, watermark: 2000 });
  await post("/api/tasks/ingest", { source: "linear", items: [{ id: L, ts: 3000 }] });
  await a.settle(150, 1500);
  check("with Linear DND off an activity wake alerts (toast + OS)",
    (await task(L))?.lastWake?.reason === "watermark" && alertsFor(a, `wake:${L}`).length === 2 &&
      Boolean(await until(() => osFor(`wake:${L}`).length === 2)));

  // --- 9) boot catch-up: born after the quiet window, exactly once -----------
  const K = (await post("/api/tasks/capture", { title: "Due while down", wakeAt: Date.now() + 400 })).json.id;
  const cardK = `wake:${K}`;
  for (const client of clients.splice(0)) await client.close();
  await harness.stop();
  const osBefore = harness.osFires().length;
  await sleep(600); // K comes due while the server is down
  await harness.start({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "2500" });
  const b = await tab();
  const caught = await task(K);
  check("the boot sweep surfaced the overdue task", caught?.state === "tray" && caught?.lastWake?.reason === "date");
  await floor(); // a floor run inside the quiet window births nothing
  await sleep(400);
  check("no card during the boot quiet window", !(await card(cardK)) && !b.entities.has(cardK));
  check("no OS fire during the boot quiet window", harness.osFires().length === osBefore);
  await b.waitFor((m) => m.type === "delta" && m.notification?.id === cardK, 6000).catch(() => null);
  await b.settle(150, 1500);
  const eK = b.entities.get(cardK);
  check("after the window the floor births the card as a live alert",
    eK?.state === "unread" && eK.ts === caught.lastWake.at && alertsFor(b, cardK).length === 1,
    JSON.stringify({ state: eK?.state, alerts: alertsFor(b, cardK) }));
  check("... with exactly one OS fire", Boolean(await until(() => osFor(cardK).length === 1)) &&
    harness.osFires().length === osBefore + 1, `fires=${harness.osFires().length - osBefore}`);

  // --- 9b) an owed alert survives a second restart INSIDE the quiet window ----
  // Boot #1 surfaces the overdue task but holds its alert (quiet window); the
  // server restarts before the window ends. Boot #2's notification store is
  // newer than the episode, yet the owed alert (lastWake.notified false) is
  // still delivered once, as a push, after boot #2's window.
  const K2 = (await post("/api/tasks/capture", { title: "Due before a double restart", wakeAt: Date.now() + 400 })).json.id;
  const cardK2 = `wake:${K2}`;
  for (const client of clients.splice(0)) await client.close();
  await harness.stop();
  await sleep(600); // K2 comes due while the server is down
  const osBeforeDouble = harness.osFires().length;
  await harness.start({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "8000" });
  const caught2 = await task(K2);
  check("boot #1 surfaced the overdue task, alert still owed",
    caught2?.state === "tray" && caught2?.lastWake?.reason === "date" && caught2?.lastWake?.notified === false,
    JSON.stringify(caught2?.lastWake));
  check("boot #1 held it (no card inside its window)", !(await card(cardK2)));
  await harness.restart({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "600" }); // well inside boot #1's window
  const d = await tab();
  check("boot #2 kept the same episode, still owed",
    (await task(K2))?.lastWake?.at === caught2.lastWake.at && (await task(K2))?.lastWake?.notified === false);
  await d.waitFor((m) => m.type === "delta" && m.notification?.id === cardK2, 6000).catch(() => null);
  await d.settle(150, 1500);
  check("after boot #2's window the owed alert is delivered exactly once (toast)",
    d.entities.get(cardK2)?.state === "unread" && d.entities.get(cardK2)?.ts === caught2.lastWake.at &&
      alertsFor(d, cardK2).length === 1, JSON.stringify({ e: d.entities.get(cardK2), alerts: alertsFor(d, cardK2) }));
  check("... with exactly one OS fire",
    Boolean(await until(() => osFor(cardK2).length === 1)) && harness.osFires().length === osBeforeDouble + 1,
    `fires=${harness.osFires().length - osBeforeDouble}`);
  check("... and the episode is now recorded delivered", (await task(K2))?.lastWake?.notified === true);

  // --- 9c) a long gap: an owed alert of any age is delivered; a legacy one never --
  // (the old floor re-offered only the last 10 minutes, so an episode held by a
  // quiet window and then a suspend, or two hours of downtime, was lost.)
  for (const client of clients.splice(0)) await client.close();
  await harness.stop();
  const tasksPath = path.join(harness.stateDir, "tasks.json");
  const saved = JSON.parse(fsSync.readFileSync(tasksPath, "utf8"));
  const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
  const seq0 = Number(saved.globalSeq) || 0;
  saved.items.push(
    { id: "manual:owed-old", source: "manual", state: "tray", surfaceReason: "date", seq: seq0 + 1,
      title: "Owed since before the lid closed", createdAt: twoHoursAgo - 1000, updatedAt: twoHoursAgo,
      stateTimes: { surfacedAt: twoHoursAgo }, lastWake: { at: twoHoursAgo, reason: "date", from: "asleep", notified: false } },
    { id: "manual:legacy-woke", source: "manual", state: "tray", surfaceReason: "date", seq: seq0 + 2,
      title: "Woke before notified existed", createdAt: twoHoursAgo - 1000, updatedAt: twoHoursAgo,
      stateTimes: { surfacedAt: twoHoursAgo }, lastWake: { at: twoHoursAgo, reason: "date", from: "asleep" } },
  );
  saved.globalSeq = seq0 + 2;
  fsSync.writeFileSync(tasksPath, JSON.stringify(saved));
  const osBeforeGap = harness.osFires().length;
  await harness.start({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "300" });
  const g = await tab();
  await g.waitFor((m) => m.type === "delta" && m.notification?.id === "wake:manual:owed-old", 6000).catch(() => null);
  await g.settle(150, 1500);
  check("a 2h-old owed episode is delivered after the window (toast)",
    g.entities.get("wake:manual:owed-old")?.state === "unread" && alertsFor(g, "wake:manual:owed-old").length === 1,
    JSON.stringify(alertsFor(g, "wake:manual:owed-old")));
  check("... and fires the OS once", Boolean(await until(() => osFor("wake:manual:owed-old").length === 1)));
  check("a legacy lastWake (no `notified`) never alerts late",
    !(await card("wake:manual:legacy-woke")) && osFor("wake:manual:legacy-woke").length === 0);
  check("... gap fires = exactly that one", harness.osFires().length === osBeforeGap + 1,
    `fires=${harness.osFires().length - osBeforeGap}`);

  // A later restart: nothing re-alerts (every episode is delivered).
  for (const client of clients.splice(0)) await client.close();
  const osBeforeSecond = harness.osFires().length;
  await harness.restart({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "300" });
  const c = await tab();
  await sleep(700);
  await floor();
  await c.settle(200, 1500);
  check("a later restart re-alerts nothing", c.alerts.length === 0, JSON.stringify(c.alerts));
  check("... fires no OS", harness.osFires().length === osBeforeSecond,
    `fires=${harness.osFires().length - osBeforeSecond}`);
  check("... and the catch-up card is still the same live episode",
    (await card(cardK))?.state === "unread" && (await card(cardK))?.ts === caught.lastWake.at);
  const inv = await (await fetch(`http://127.0.0.1:${port}/api/tasks/_test/invariants`)).json();
  check("task invariants hold", (inv.violations || []).length === 0, JSON.stringify(inv.violations));

  // --- 10) every corrupt tasks.json quarantine raises a FRESH card -------------
  // Even after the user dismissed the card for an earlier corruption, and naming
  // the real quarantined copy.
  const CORRUPT = "system:tasks-state-corrupt:tasks.json";
  const quarantinedCopies = () =>
    fsSync.readdirSync(harness.stateDir).filter((n) => /^tasks\.json\.corrupt-\d+$/.test(n)).sort();
  for (const client of clients.splice(0)) await client.close();
  await harness.stop();
  fsSync.writeFileSync(tasksPath, "{ torn");
  await harness.start({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "300" });
  const first = await card(CORRUPT);
  const copies1 = quarantinedCopies();
  check("a corrupt tasks.json is quarantined aside", copies1.length === 1, copies1.join(","));
  check("... and raises a live tasks-state-corrupt card naming the quarantined copy",
    first?.state === "unread" && first.priority === "action" && first.body.includes(copies1[0]),
    JSON.stringify(first));
  const dismissCorrupt = await ack(port, { id: CORRUPT, command: "dismiss", widgetId: "sys" });
  check("the user dismisses that card", dismissCorrupt.ok && (await card(CORRUPT))?.state === "dismissed",
    JSON.stringify(dismissCorrupt.json));
  await harness.stop();
  await sleep(5); // a distinct <ts> for the second copy
  fsSync.writeFileSync(tasksPath, "{ torn again");
  await harness.start({ REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "300" });
  const copies2 = quarantinedCopies();
  const second = await card(CORRUPT);
  const newCopy = copies2.find((n) => !copies1.includes(n));
  check("the second corruption is quarantined to a new copy", copies2.length === 2 && Boolean(newCopy), copies2.join(","));
  check("... and raises a FRESH live card despite the dismissed one",
    second?.state === "unread" && second.ts > first.ts, JSON.stringify(second));
  check("... naming the new copy", Boolean(newCopy) && second?.body?.includes(newCopy), second?.body);
} finally {
  for (const client of clients) await client.close().catch(() => {});
  await harness.shutdown();
}

finish("probe-notif-task-wake");
