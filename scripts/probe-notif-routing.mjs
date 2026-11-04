// Probe: subscription routing (the §6 promise — a tab holds ONLY what it
// subscribed to), resubscribe, bulk commands (scoped + explicit), the §7
// optimistic-rollback-on-unacked invariant, and idempotent command failures
// (a refusal is the 4.5b envelope {ok:false, code, error}).
import { isEnvelope } from "./fixtures/http-envelope-contract.mjs";
import {
  bootNotifServer,
  connectNotif,
  emit,
  bulk,
  ack,
  listNotifs,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const harness = await bootNotifServer();
try {
  // --- routing: two connections, disjoint criteria ---
  const a = await connectNotif(harness.port);
  const b = await connectNotif(harness.port);
  await a.hello({ subscriptions: [{ widgetId: "a", criteria: { type: "alpha" } }] });
  await b.hello({ subscriptions: [{ widgetId: "b", criteria: { type: "beta" } }] });

  await emit(harness.port, [{ localId: "1", type: "alpha", ts: 1000, title: "A1" }]);
  await emit(harness.port, [{ localId: "2", type: "beta", ts: 1000, title: "B1" }]);
  await a.settle(200, 2000);
  await b.settle(200, 2000);
  check("A got its type, NOT the other", a.entities.has("test:1") && !a.entities.has("test:2"));
  check("B got its type, NOT the other", b.entities.has("test:2") && !b.entities.has("test:1"));

  // --- snapshot routing: a late joiner's snapshot excludes non-matching ---
  const c = await connectNotif(harness.port);
  const snapC = await c.hello({ subscriptions: [{ widgetId: "c", criteria: { type: "alpha" } }] });
  check("snapshot excludes non-matching entities", snapC.notifications.length === 1 && snapC.notifications[0].id === "test:1");

  // --- resubscribe widens criteria; fresh snapshot reflects it ---
  c.send({ type: "resubscribe", subscriptions: [{ widgetId: "c", criteria: {} }] });
  await sleep(300);
  check("resubscribe to {} now routes both", c.entities.has("test:1") && c.entities.has("test:2"));

  // --- bulk (no ids): scoped to the widget's criteria only ---
  await emit(harness.port, [
    { localId: "10", type: "alpha", ts: 1000 },
    { localId: "11", type: "alpha", ts: 1000 },
    { localId: "12", type: "beta", ts: 1000 },
  ]);
  await sleep(200);
  await bulk(harness.port, { action: "read", widgetId: "a" }); // a subscribes {type:alpha}
  await sleep(200);
  const all = await listNotifs(harness.port);
  const byId = Object.fromEntries(all.notifications.map((n) => [n.id, n]));
  check("bulk read flipped the widget's alpha entities", byId["test:10"].state === "read" && byId["test:11"].state === "read");
  check("bulk did NOT touch entities outside the widget's criteria", byId["test:12"].state === "unread");

  // --- bulk (explicit ids) ---
  await bulk(harness.port, { action: "dismiss", ids: ["test:12"], widgetId: "b" });
  await sleep(150);
  const all2 = await listNotifs(harness.port);
  check("bulk explicit ids dismissed only the listed id", all2.notifications.find((n) => n.id === "test:12").state === "dismissed");

  // --- §7 optimistic rollback: an unacked command makes the card reappear ---
  await emit(harness.port, [{ localId: "20", type: "alpha", ts: 1000, title: "rollback" }]);
  await a.settle(150, 1500);
  check("entity unread before optimistic dismiss", a.entities.get("test:20").state === "unread");
  const res = await a.optimisticCommand("test:20", "dismiss", { ackPath: "/api/notifications/nope" });
  check("optimistic command reported failure", res.ok === false);
  check("rolled back to unread (card reappears)", a.entities.get("test:20").state === "unread");
  const e20 = (await listNotifs(harness.port, "type=alpha")).notifications.find((n) => n.id === "test:20");
  check("server state untouched by the unacked command", e20.state === "unread");

  // --- idempotent command failures ---
  const bad = await ack(harness.port, { id: "test:1", command: "bogus" });
  check(
    "invalid command rejected (400, envelope invalid_request, its text kept)",
    bad.status === 400 && isEnvelope(bad.json) && bad.json.code === "invalid_request"
      && bad.json.error === "id and command (read|dismiss) required",
    JSON.stringify(bad.json),
  );
  const badBulk = await bulk(harness.port, { action: "bogus", widgetId: "a" });
  check(
    "invalid bulk action rejected (400, envelope invalid_request, its text kept)",
    badBulk.status === 400 && isEnvelope(badBulk.json) && badBulk.json.code === "invalid_request"
      && badBulk.json.error === "action (read|dismiss) required",
    JSON.stringify(badBulk.json),
  );
  const unknown = await ack(harness.port, { id: "test:nope", command: "read" });
  check("unknown id is a noop, not an error", unknown.json?.ok === true && unknown.json?.noop === true);

  await a.close();
  await b.close();
  await c.close();
} finally {
  await harness.shutdown();
}
finish("probe-notif-routing");
