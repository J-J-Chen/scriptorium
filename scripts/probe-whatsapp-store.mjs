// probe-whatsapp-store.mjs — the whatsapp plugin's notification connector
// (plugins/whatsapp/server/connector.js) over the REAL notification store,
// registered through the plugin's notifications facade (plugin-core.js: its
// registerConnector, and the get a probe-resolved card is read back through).
// A core probe (it spans notification-store.js and plugin-core.js, which a
// plugin probe may not import): scripts/probe-whatsapp.mjs's real-store block
// until phase 3 increment 3.6. Fake reads only: no server, no sqlite3.
// Run: node scripts/probe-whatsapp-store.mjs
import fs from "node:fs";
import path from "node:path";
import { createNotificationStore } from "../notification-store.js";
import { createPluginCore } from "../plugin-core.js";
import { createWhatsappConnector } from "../plugins/whatsapp/server/connector.js";
import { loadPlugins } from "./plugins-index.mjs";
import { check, finish, tmpDir } from "./probe-lib.mjs";

// The manifest through the index scan (a core probe never imports a plugin's
// manifest.js; plugin-core reads its notifications.sources).
const manifest = (await loadPlugins()).find((plugin) => plugin.id === "whatsapp")?.manifest;
check("the whatsapp manifest is found by the index scan", manifest?.id === "whatsapp");
const tmp = tmpDir("whatsapp-store", { reap: true });

try {
  // --- connector x the REAL store: probe-resolved cards reopen --------------
  // The reopen decision reads the store's own entity, so it holds whatever ran
  // first (sweep probe vs reconcile), across a restart, and for a chat with no
  // message date; it never bumps a card that didn't leave.
  const storeDir = path.join(tmp, "store");
  fs.mkdirSync(storeDir);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  // The store, then the plugin's facade as plugin-host hands it to register(ctx)
  // (plugin-core.js forPlugin, bound to this store), then the connector over it.
  function bootStore() {
    const store = createNotificationStore({
      stateDir: storeDir,
      config: { degradedGraceMs: 0, wakeSettleMs: 0 },
      logger: { info() {}, warn() {}, error() {} },
    });
    store.restore();
    const pluginCore = createPluginCore({ manifests: [{ manifest }], logger: { warn() {} } });
    pluginCore.bind({ notificationStore: store });
    const { notifications } = pluginCore.forPlugin({ id: "whatsapp", manifest });
    const io = { next: null };
    notifications.registerConnector(createWhatsappConnector({
      read: async () => io.next,
      getEntity: (id) => notifications.get(id),
    }));
    return {
      store,
      io,
      reconcile: async (r) => { io.next = r; store.bump("whatsapp"); await settle(); },
      sweep: async (r) => { io.next = r; store._sweep(); await settle(); },
    };
  }
  const X = { jid: "15551112222@s.whatsapp.net", name: "Mom", kind: "dm", unread: 1, mentions: 0, lastTs: 5_000_000 };
  const xid = `whatsapp:${X.jid}`;
  const ok = (chats, extra = {}) => ({ state: "ok", complete: true, truncated: false, chats, ...extra });
  let h = bootStore();
  await h.reconcile(ok([X]));
  check("real store: a listed chat is an unread card at its message ts", h.store.get(xid)?.state === "unread" && h.store.get(xid).ts === 5_000_000);
  await h.sweep(ok([]));
  check("real store: read elsewhere -> the sweep probe resolves it", h.store.get(xid)?.state === "resolved-upstream");
  await h.reconcile(ok([X]));
  check(
    "probe-before-reconcile: marked unread again (no new message) -> the card reopens past its ts",
    h.store.get(xid)?.state === "unread" && h.store.get(xid).ts === 5_000_001,
    JSON.stringify({ state: h.store.get(xid)?.state, ts: h.store.get(xid)?.ts }),
  );
  h.store.shutdown();
  h = bootStore();
  await h.sweep(ok([]));
  await h.reconcile(ok([X]));
  check(
    "after a restart, a second resolve + mark-unread cycle still reopens (bump is past the PERSISTED ts)",
    h.store.get(xid)?.state === "unread" && h.store.get(xid).ts === 5_000_002,
    JSON.stringify({ state: h.store.get(xid)?.state, ts: h.store.get(xid)?.ts }),
  );
  const Y = { jid: "15553334444@s.whatsapp.net", name: "Alex", kind: "dm", unread: 1, mentions: 0, lastTs: 0 };
  const yid = `whatsapp:${Y.jid}`;
  await h.reconcile(ok([X, Y]));
  const yBorn = h.store.get(yid)?.ts;
  await h.sweep(ok([X]));
  await h.reconcile(ok([X, Y]));
  check(
    "a chat with no message date (lastTs 0) also reopens",
    h.store.get(yid)?.state === "unread" && h.store.get(yid).ts === yBorn + 1,
    JSON.stringify({ state: h.store.get(yid)?.state, ts: h.store.get(yid)?.ts, yBorn }),
  );
  const Z = { jid: "120363000000001@g.us", name: "Group", kind: "group", unread: 2, mentions: 0, lastTs: 7_000_000 };
  const zid = `whatsapp:${Z.jid}`;
  await h.reconcile(ok([Z], { complete: false, truncated: true }));
  await h.reconcile(ok([X, Y, Z]));
  check("truncated -> complete with the chat present throughout: no bump", h.store.get(zid)?.state === "unread" && h.store.get(zid).ts === 7_000_000);
  await h.store.applyCommand({ id: zid, command: "dismiss" });
  await h.reconcile(ok([X, Y, Z]));
  check("a dismissed card is not revived by an unchanged listing", h.store.get(zid)?.state === "dismissed" && h.store.get(zid).ts === 7_000_000);
  await h.reconcile(ok([X, Y, { ...Z, lastTs: 8_000_000 }]));
  check("a dismissed card reopens on a genuinely new message", h.store.get(zid)?.state === "unread" && h.store.get(zid).ts === 8_000_000);
  h.store.shutdown();
  {
    // The facade's get: a frozen copy of its own source's card; another
    // source's card is refused (a core bell, here).
    const store = createNotificationStore({
      stateDir: path.join(tmp, "facade"),
      config: { degradedGraceMs: 0, wakeSettleMs: 0 },
      logger: { info() {}, warn() {}, error() {} },
    });
    const pluginCore = createPluginCore({ manifests: [{ manifest }], logger: { warn() {} } });
    pluginCore.core.notifications.registerSource({ id: "gmail", dndBell: true });
    const { notifications } = pluginCore.forPlugin({ id: "whatsapp", manifest });
    check("facade get: null before the store is bound (store off)", notifications.get(xid) === null);
    pluginCore.bind({ notificationStore: store });
    store.ingest("whatsapp", [{ localId: X.jid, type: "whatsapp-chat", priority: "fyi", title: "Mom", ts: 9_000_000 }]);
    const copy = notifications.get(xid);
    let gmailRefused = null;
    try {
      notifications.get("gmail:fx-1");
    } catch (error) {
      gmailRefused = String(error?.message || error);
    }
    check("facade get: its own card as a frozen copy (never the store's object); another source's is refused",
      copy?.id === xid && copy.state === "unread" && Object.isFrozen(copy) && copy !== store.get(xid) &&
        notifications.get("whatsapp:15550000000@s.whatsapp.net") === null && /gmail is a core source/.test(gmailRefused ?? ""),
      JSON.stringify({ id: copy?.id, state: copy?.state, frozen: Object.isFrozen(copy), gmailRefused }));
    store.shutdown();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-whatsapp-store");
