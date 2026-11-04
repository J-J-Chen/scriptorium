// Integration probe for the source warmer + dismiss→store bridge.
// Proves tab-closed discovery: with LINEAR_INBOX_TEST=1 and NO widget GET ever
// issued, the store's reconcile (driven here by _test/reconcile) warms the
// Linear cache through createCachedRead and discovers the card. Then the widget
// dismiss/read bridge converges the store, the birth filter blocks re-birth, and
// the Gmail seam path bridges a dismiss too.
import {
  bootNotifServer,
  connectNotif,
  sourceCache,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";

const post = async (port, route, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
};
const setInbox = (port, notifications) =>
  post(port, "/api/linear/inbox/_test/set", { notifications });
const reconcile = (port, source) => post(port, "/api/notifications/_test/reconcile", { source });
const linearNode = (id) => ({
  id,
  type: "issueMention",
  title: `Warmer card ${id}`,
  actor: "Ada",
  summary: "you were mentioned",
  body: "you were mentioned",
  url: `https://linear.app/acme/issue/${id}`,
  createdAt: new Date().toISOString(),
  readAt: null,
});

const harness = await bootNotifServer({ REPORT_VIEWER_LINEAR_INBOX_TEST: "1" });
const { port } = harness;
try {
  const client = await connectNotif(port);
  await client.hello({
    subscriptions: [{ widgetId: "probe", criteria: { source: ["linear", "gmail"] } }],
    focused: false,
  });

  // --- tab-closed discovery: reconcile warms the cache, no widget GET --------
  await setInbox(port, [linearNode("WARM-1")]);
  await reconcile(port, "linear");
  await client.settle(300, 4000);
  const warm1 = client.entities.get("linear:WARM-1");
  check(
    "reconcile warms the Linear cache and discovers the card (no widget GET)",
    Boolean(warm1) && warm1.state === "unread",
    warm1 ? `state=${warm1.state}` : "missing",
  );

  // No linear degrade card — LINEAR_INBOX_TEST reads configured:true.
  const linearDegrade = [...client.entities.values()].some(
    (e) => e.source === "system" && /linear/i.test(e.id),
  );
  check("no linear source-degraded card after the warm read", !linearDegrade);

  // --- widget dismiss bridges into the store --------------------------------
  await post(port, "/api/linear/notifications/dismiss", { id: "WARM-1" });
  await client.settle(300, 4000);
  check(
    "widget × bridges a dismiss into the store entity",
    client.entities.get("linear:WARM-1")?.state === "dismissed",
    client.entities.get("linear:WARM-1")?.state,
  );

  // --- birth filter: a dismissed card is not re-born on the next reconcile ---
  await reconcile(port, "linear");
  await client.settle(300, 3000);
  check(
    "a dismissed card is not re-born by the next reconcile (birth filter)",
    client.entities.get("linear:WARM-1")?.state === "dismissed",
  );

  // --- a genuinely new card is still discovered -----------------------------
  await setInbox(port, [linearNode("WARM-1"), linearNode("WARM-2")]);
  await reconcile(port, "linear");
  await client.settle(300, 4000);
  check(
    "a genuinely new card is discovered unread",
    client.entities.get("linear:WARM-2")?.state === "unread" &&
      client.entities.get("linear:WARM-1")?.state === "dismissed",
  );

  // --- Inbox /read converges the store (via the shared dismiss bridge) ------
  await setInbox(port, [linearNode("WARM-2"), linearNode("WARM-3")]);
  await reconcile(port, "linear");
  await client.settle(300, 4000);
  check("third card discovered unread before read", client.entities.get("linear:WARM-3")?.state === "unread");
  await post(port, "/api/linear/notifications/read", { id: "WARM-3" });
  await client.settle(300, 4000);
  check(
    "Inbox /read converges the store entity to non-unread",
    client.entities.get("linear:WARM-3")?.state === "dismissed",
    client.entities.get("linear:WARM-3")?.state,
  );
  // Re-seed the same id unread; the birth filter must keep it silenced.
  await setInbox(port, [linearNode("WARM-3")]);
  await reconcile(port, "linear");
  await client.settle(300, 3000);
  check(
    "a read/dismissed card stays silenced across a same-id re-report",
    client.entities.get("linear:WARM-3")?.state === "dismissed",
  );

  // --- Gmail: the seam seeds the cache (long TTL) and reconcile ingests -----
  await sourceCache(port, "gmail", {
    configured: true,
    notifications: [{ id: "GWARM-1", subject: "Warmer email", actor: "Bo", createdAt: Date.now() }],
  });
  await client.settle(300, 4000);
  check(
    "Gmail seam seeds the cache and the warmer ingests it",
    client.entities.get("gmail:GWARM-1")?.state === "unread",
    client.entities.get("gmail:GWARM-1")?.state,
  );
  await post(port, "/api/gmail/notifications/dismiss", { id: "GWARM-1" });
  await client.settle(300, 4000);
  check(
    "Gmail widget × bridges a dismiss into the store entity",
    client.entities.get("gmail:GWARM-1")?.state === "dismissed",
    client.entities.get("gmail:GWARM-1")?.state,
  );

  // The seeded Gmail read did NOT overwrite itself with a live (unconfigured)
  // read: a reconcile still serves the long-TTL seed, so the card survived to be
  // dismissed above rather than vanishing. (Implicit in the assertion above.)
  await sleep(10);
} finally {
  await harness.shutdown();
}

finish("notif-warmer");
