// Unit probe for the google plugin's shell (phase 3 increment 3.10): the
// manifest's enable surface (its env-only row, liveSetting, no plugin guard),
// the gmail and gcal features (a boot snapshot of their Phase 2 rows; the row
// spellings are probe-config-env's google rows), the files the manifest names,
// and register(ctx) over a fake ctx: synchronous, the /api/gmail and /api/gcal
// routes (plain get/post, as server.js had them), the two sources with their
// DND bells, the two connectors (no type rule: event-reminder's is core's), the
// gmail WAKE reader only with a task store and the google.core service; the
// open route's steer (ctx.platform.steerBrowserTab, null off macOS) and the
// connector's pure mappers. Pure: no server, no network, no Google (the
// manifest's probes.unit).
import fs from "node:fs";
import path from "node:path";

import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { register } from "../server/index.js";
import { mapGcalReminder, mapGmail } from "../server/connector.js";
import manifest from "../manifest.js";

process.env.PROBE_QUIET ??= "1";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const fixtureRoot = tmpDir("google-plugin", { reap: true });

// --- manifest.js: the enable surface -------------------------------------------

check("manifest: id google, macOS and Linux, order 85, default off, its env-only row, liveSetting, no plugin guard",
  manifest.id === "google" && JSON.stringify(manifest.platforms) === JSON.stringify(["darwin", "linux"]) &&
    manifest.order === 85 && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.google.enabled" && manifest.liveSetting === true &&
    manifest.guard === undefined && manifest.enableAliases === undefined && manifest.enableByFeature === undefined,
  JSON.stringify({ ...manifest, features: undefined }));
check("manifest: features gmail and gcal over their Phase 2 rows, for the record only (default off, no guard, no aliases)",
  JSON.stringify(manifest.features) === JSON.stringify({
    gmail: { default: false, settingsKey: "integrations.gmail.enabled" },
    gcal: { default: false, settingsKey: "integrations.gcal.enabled" },
  }),
  JSON.stringify(manifest.features));
check("manifest: owns /api/gmail and /api/gcal; keeps the dismiss ledger and the DND occurrence ledger in place (gmail-oauth.json is core's)",
  JSON.stringify(manifest.routePrefixes) === JSON.stringify(["/api/gmail", "/api/gcal"]) &&
    JSON.stringify(manifest.stateFiles) === JSON.stringify(["gmail-notifications.json", "notifications-gcal-dnd-occurrences.json"]),
  JSON.stringify({ routePrefixes: manifest.routePrefixes, stateFiles: manifest.stateFiles }));
check("manifest: sources gmail then gcal, both ringing the DND bell (order 85 keeps them first in the bell list)",
  JSON.stringify(manifest.notifications) === JSON.stringify({ sources: [{ id: "gmail", dndBell: true }, { id: "gcal", dndBell: true }] }),
  JSON.stringify(manifest.notifications));
check("manifest: the client is exactly {entry: client/index.js}, which exists (4.28b deleted client.legacyModules)",
  JSON.stringify(manifest.client) === JSON.stringify({ entry: "client/index.js" }) && fs.existsSync(path.join(PLUGIN_DIR, "client/index.js")),
  JSON.stringify(manifest.client));
{
  // The two widgets moved into the plugin (4.28b): the client imports them by
  // relative path, and no /js/ module (their own shell imports are
  // scripts/fixtures/fe-legacy-imports.json's "google" budget, rule (j)).
  const client = fs.readFileSync(path.join(PLUGIN_DIR, "client/index.js"), "utf8");
  const imported = [...client.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]).sort();
  check("client: imports exactly its two widgets from client/legacy/widgets/",
    JSON.stringify(imported) === JSON.stringify(["./legacy/widgets/gcal.js", "./legacy/widgets/gmail.js"])
      && ["gcal", "gmail"].every((name) => fs.existsSync(path.join(PLUGIN_DIR, "client/legacy/widgets", `${name}.js`))),
    JSON.stringify(imported));
}
{
  const unit = manifest.probes?.unit ?? [];
  const integration = manifest.probes?.integration ?? [];
  const missing = [...unit, ...integration].filter((name) => !fs.existsSync(path.join(PLUGIN_DIR, "probes", `probe-${name}.mjs`)));
  check("manifest: probes.unit names google-plugin and probes.integration google-routes, each a file in probes/; probe.env is its own row",
    JSON.stringify(unit) === JSON.stringify(["google-plugin"]) && JSON.stringify(integration) === JSON.stringify(["google-routes"]) &&
      missing.length === 0 && JSON.stringify(manifest.probe) === JSON.stringify({ env: { SCRIPTORIUM_PLUGIN_GOOGLE: "1" } }),
    JSON.stringify({ probes: manifest.probes, probe: manifest.probe, missing }));
}

// --- server/index.js: register(ctx) over a fake ctx ------------------------------

// The router records each route; the notifications facade, tasks and services
// record what the plugin registers. core.google hands it inert stores (the
// routes are never called but the open route).
function fakeCtx({ taskStore = null, openNative = false, steer = null } = {}) {
  const routes = [];
  const sources = [];
  const connectors = [];
  const typeRules = [];
  const activity = [];
  const provided = new Map();
  const steers = [];
  const route = (method) => (routePath, ...handlers) => routes.push({ method, routePath, handlers });
  const ledger = { has: () => false, reset() {}, dismiss() {}, clear() {}, ids: () => [] };
  const coreDeps = () => ({
    notificationStore: null,
    taskStore,
    stateProblems: { onProblem: () => {} },
    STATE_BACKUP_DIR: path.join(fixtureRoot, "state", "backups"),
    integrationEnabled: () => true,
    refuseDisabledIntegration: () => false,
    integrationForcedOff: () => false,
    settingOverriddenBody: () => ({}),
    enableIntegrations: () => {},
    undoConnectEnable: () => {},
    refuseOverriddenConnect: () => false,
    storeConnectValues: () => true,
    makeDismissLedger: () => ledger,
    registerWidgetDismissRoutes: (base, _dismiss, _read, router) => {
      router.post(`${base}/dismiss`, () => {});
      router.post(`${base}/clear`, () => {});
    },
    GMAIL_SCOPE: "https://www.googleapis.com/auth/gmail.modify",
    GCAL_SCOPE: "https://www.googleapis.com/auth/calendar.readonly",
    NOTIF_DND_INTERVAL_RETENTION_MS: 36 * 60 * 60 * 1000,
  });
  const services = new Map([
    ["core.stateDir", path.join(fixtureRoot, "state")],
    ["core.port", 3999],
    ["core.google", coreDeps],
  ]);
  const ctx = {
    config: { value: (key) => (key === "google.gmail.openNative" ? openNative : undefined) },
    secrets: { get: () => undefined, meta: () => null, set() {}, unset() {} },
    platform: {
      steerBrowserTab: steer && ((options, callback) => {
        steers.push(options);
        steer(options, callback);
      }),
    },
    router: { get: route("get"), post: route("post"), postJson: route("postJson"), delete: route("delete") },
    services: {
      get: (name) => services.get(name),
      provide: (name, value) => provided.set(name, value),
    },
    notifications: {
      registerSource: (source) => sources.push(source),
      registerConnector: (connector) => connectors.push(connector),
      registerTypeRule: (type, rule) => typeRules.push({ type, rule }),
      dndState: () => ({}),
    },
    tasks: { registerActivitySource: (id, reader) => activity.push({ id, reader }) },
  };
  return { ctx, routes, sources, connectors, typeRules, activity, provided, steers };
}
async function call(entry, body) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(value) {
      this.body = value;
      return this;
    },
  };
  await entry.handlers.at(-1)({ body }, res);
  return { status: res.statusCode, body: res.body };
}
const openRoute = (fake) => fake.routes.find((entry) => entry.routePath === "/api/gmail/open");
const GMAIL_URL = "https://mail.google.com/mail/u/0/#inbox";

{
  const fake = fakeCtx();
  const returned = register(fake.ctx);
  const outside = fake.routes.filter((entry) => !/^\/api\/(?:gmail|gcal)\//.test(entry.routePath));
  check("register: synchronous; every route under /api/gmail or /api/gcal (its routePrefixes), plain get/post (no postJson, as before)",
    !(returned instanceof Promise) && outside.length === 0 && fake.routes.every((entry) => entry.method === "get" || entry.method === "post"),
    JSON.stringify(fake.routes.map((entry) => `${entry.method} ${entry.routePath}`)));
  const expected = [
    "get /api/gmail/notifications", "post /api/gmail/notifications/dismiss", "post /api/gmail/notifications/clear",
    "post /api/gmail/notifications/read", "post /api/gmail/notifications/trash", "post /api/gmail/open",
    "post /api/gmail/connect", "get /api/gmail/auth/start", "get /api/gmail/oauth/callback", "get /api/gcal/events",
  ];
  const have = fake.routes.map((entry) => `${entry.method} ${entry.routePath}`);
  check("register: the chips', the dismiss pair's, the Gmail actions', the open steer's and the shared OAuth client's routes, the callback path unchanged",
    JSON.stringify([...have].sort()) === JSON.stringify([...expected].sort()), have.join(", "));
  check("register: the gmail and gcal sources with their DND bells, one connector each (gmail 15s, gcal 60s), no type rule (event-reminder's is core's)",
    JSON.stringify(fake.sources) === JSON.stringify([{ id: "gmail", dndBell: true }, { id: "gcal", dndBell: true }]) &&
      fake.connectors.map((entry) => `${entry.source}@${entry.reconcileIntervalMs}`).join() === "gmail@15000,gcal@60000" &&
      fake.typeRules.length === 0,
    JSON.stringify({ sources: fake.sources, connectors: fake.connectors.map((entry) => entry.source), typeRules: fake.typeRules }));
  check("register: no task store, no WAKE reader",
    fake.activity.length === 0, JSON.stringify(fake.activity.map((entry) => entry.id)));
  const core = fake.provided.get("google.core");
  check("register: provides google.core (frozen): runtime {gmail, gcal: {start, stop}}, purge and seedNotificationCache",
    [...fake.provided.keys()].join() === "google.core" && Object.isFrozen(core) &&
      Object.keys(core).sort().join() === "purge,runtime,seedNotificationCache" &&
      ["gmail", "gcal"].every((id) => typeof core.runtime[id]?.start === "function" && typeof core.runtime[id]?.stop === "function") &&
      typeof core.purge === "function" && typeof core.seedNotificationCache === "function",
    JSON.stringify(Object.keys(core ?? {})));
  {
    const purged = [];
    const steps = [];
    const removed = [];
    core.purge({
      fileStep: (rel, fn) => (steps.push(rel), fn()),
      rel: (abs) => path.relative(fixtureRoot, abs),
      removeFile: (abs) => removed.push(path.relative(fixtureRoot, abs)),
      purged,
    });
    check("purge: rewrites the dismiss ledger (one file step), removes the DND occurrence ledger, records no purged line (core's)",
      steps.join() === path.join("state", "gmail-notifications.json") &&
        removed.join() === path.join("state", "notifications-gcal-dnd-occurrences.json") && purged.length === 0,
      JSON.stringify({ purged, steps, removed }));
  }
  const gmailRead = await fake.connectors[0].reconcile();
  const gcalRead = await fake.connectors[1].reconcile();
  check("connectors: cold caches read nothing (Gmail not configured: no credentials; Calendar's day cache empty)",
    Array.isArray(gmailRead) && gmailRead.length === 0 && Array.isArray(gcalRead) && gcalRead.length === 0,
    JSON.stringify({ gmailRead, gcalRead }));
  const refused = await call(openRoute(fake), { url: "https://example.invalid/mail" });
  check("open route: 400 for a URL that is not mail.google.com", refused.status === 400 && refused.body?.ok === false, JSON.stringify(refused));
  const off = await call(openRoute(fake), { url: GMAIL_URL });
  check("open route with the native open off: {ok:false} (the client window.open()s; never a new-tab fallback)",
    off.status === 200 && off.body?.ok === false && fake.steers.length === 0, JSON.stringify(off));
}
{
  // The platform adapter has no steer off macOS (platform-linux.js): the route
  // answers {ok:false} with the native open on.
  const fake = fakeCtx({ openNative: true, steer: null });
  register(fake.ctx);
  const noSteer = await call(openRoute(fake), { url: GMAIL_URL });
  check("open route with no ctx.platform.steerBrowserTab: {ok:false}, whatever the row says",
    noSteer.body?.ok === false, JSON.stringify(noSteer));
}
if (process.platform === "darwin") {
  const fake = fakeCtx({ openNative: true, steer: (_options, callback) => callback({ ok: true }) });
  register(fake.ctx);
  const steered = await call(openRoute(fake), { url: GMAIL_URL });
  check("open route on macOS with the native open on: steers the existing Gmail tab (prefix match, no navigation, the DRYRUN seam named)",
    JSON.stringify(steered.body) === JSON.stringify({ ok: true }) && fake.steers.length === 1 &&
      fake.steers[0].url === GMAIL_URL && fake.steers[0].navigate === false &&
      JSON.stringify(fake.steers[0].match) === JSON.stringify([{ kind: "prefix", value: "https://mail.google.com" }]) &&
      fake.steers[0].dryRunEnv === "REPORT_VIEWER_GMAIL_OPEN_DRYRUN",
    JSON.stringify({ steered, steers: fake.steers }));
}
{
  const taskStore = { fx: true };
  const fake = fakeCtx({ taskStore });
  register(fake.ctx);
  const reader = fake.activity[0];
  const read = reader?.reader?.read?.();
  check("register with a task store: the gmail WAKE reader over the warm cache (not configured while cold)",
    fake.activity.length === 1 && reader.id === "gmail" && typeof reader.reader.extract === "function" &&
      read?.configured === false && Array.isArray(read.notifications),
    JSON.stringify({ ids: fake.activity.map((entry) => entry.id), read }));
}
{
  let threw = null;
  try {
    const fake = fakeCtx();
    fake.ctx.services.get = () => undefined;
    register(fake.ctx);
  } catch (error) {
    threw = error;
  }
  check("register without core.google or core.stateDir throws (the host marks the plugin failed)",
    /core\.google and core\.stateDir are not provided/.test(String(threw?.message)), String(threw));
}

// --- server/connector.js: the pure mappers (notification-sources.js's until 3.10) ---

{
  const card = mapGmail({ id: "fx-msg-1", subject: "Quarterly notes", actor: "Ada Fixture", createdAt: 1700000000000, url: "https://mail.google.com/mail/u/0/#all/fx-msg-1" });
  check("mapGmail: born-once id, an fyi email grouped by sender",
    card.localId === "fx-msg-1" && card.type === "email" && card.priority === "fyi" && card.groupKey === "Ada Fixture" &&
      card.ts === 1700000000000 && card.deepLink.endsWith("#all/fx-msg-1"),
    JSON.stringify(card));
  const start = Date.parse("2026-03-01T10:00:00Z");
  const event = { id: "fx-ev-1", title: "Planning", calendar: "Fixture team", start: "2026-03-01T10:00:00Z", end: "2026-03-01T11:00:00Z" };
  const early = mapGcalReminder(event, start - 10 * 60_000, 5 * 60_000);
  const due = mapGcalReminder(event, start - 4 * 60_000, 5 * 60_000);
  const over = mapGcalReminder(event, Date.parse(event.end), 5 * 60_000);
  check("mapGcalReminder: nothing before the lead window or after the end; inside it an event-reminder that expires at the end",
    early === null && over === null && due?.type === "event-reminder" && due.ts === start && due.expiry === Date.parse(event.end),
    JSON.stringify({ early, due, over }));
}

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-google-plugin");
