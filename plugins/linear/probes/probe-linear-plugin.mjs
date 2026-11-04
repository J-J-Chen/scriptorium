// Unit probe for the linear plugin's shell (phase 3 increment 3.11): the
// manifest's enable surface (its Phase 2 row, liveSetting, no plugin guard),
// the desktopOpen feature and its guard (config.js's old
// linearDesktopOpenEnabled truth table: the primary, macOS; its row's
// spellings are probe-config-env's linear rows), the files the manifest names,
// and register(ctx) over a fake ctx: synchronous, the /api/linear routes (the
// open route JSON-only), the source with its DND bell, the connector, the WAKE
// reader only with a task store, the ticket provider and the linear.core
// service; the open route's feature and _LOG seam (honored off the primary
// only). Pure: no server, no network, no Linear (the manifest's probes.unit).
import fs from "node:fs";
import path from "node:path";

import { check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { register } from "../server/index.js";
import manifest from "../manifest.js";

process.env.PROBE_QUIET ??= "1";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const REPO = path.resolve(PLUGIN_DIR, "../..");
const fixtureRoot = tmpDir("linear-plugin", { reap: true });

// --- manifest.js: the enable surface -------------------------------------------

check("manifest: id linear, macOS and Linux, order 90, default off, its Phase 2 row, liveSetting, no plugin guard",
  manifest.id === "linear" && JSON.stringify(manifest.platforms) === JSON.stringify(["darwin", "linux"]) &&
    manifest.order === 90 && manifest.defaultEnabled === false &&
    manifest.settingsKey === "integrations.linear.enabled" && manifest.liveSetting === true &&
    manifest.guard === undefined && manifest.enableAliases === undefined,
  JSON.stringify({ ...manifest, features: undefined }));
check("manifest: owns /api/linear, keeps linear-notifications.json in place, the linear source rings the DND bell",
  JSON.stringify(manifest.routePrefixes) === JSON.stringify(["/api/linear"]) &&
    JSON.stringify(manifest.stateFiles) === JSON.stringify(["linear-notifications.json"]) &&
    JSON.stringify(manifest.notifications) === JSON.stringify({ sources: [{ id: "linear", dndBell: true }] }),
  JSON.stringify({ routePrefixes: manifest.routePrefixes, stateFiles: manifest.stateFiles, notifications: manifest.notifications }));
{
  // 4.28b: the legacy FE moved into client/legacy/ and the markup into
  // client/markup.js, and the manifest's client.legacyModules is gone.
  const moved = ["linear-client", "linear-inbox", "linear-issue-compose", "linear-issue-reactions", "linear-issue-view",
    "linear-plan", "widgets/linear", "workspace-config-fields"];
  const absent = moved.filter((name) => !fs.existsSync(path.join(PLUGIN_DIR, "client/legacy", `${name}.js`)));
  const leftBehind = moved.filter((name) => fs.existsSync(path.join(REPO, "public/js", `${name}.js`)));
  check("manifest: the client is {entry: client/index.js}; client/index.js and client/markup.js exist, the legacy FE sits in client/legacy/ and not in public/js",
    JSON.stringify(manifest.client) === JSON.stringify({ entry: "client/index.js" }) && fs.existsSync(path.join(PLUGIN_DIR, "client/index.js")) &&
      fs.existsSync(path.join(PLUGIN_DIR, "client/markup.js")) && absent.length === 0 && leftBehind.length === 0,
    JSON.stringify({ client: manifest.client, absent, leftBehind }));
}
{
  // The entry imports no public/js module outside core/ (the legacy tree's are
  // its fe-legacy-imports.json budget, which probe-fe-layering (j) pins).
  const client = fs.readFileSync(path.join(PLUGIN_DIR, "client/index.js"), "utf8");
  const imported = [...client.matchAll(/from\s+"(\/js\/[^"]+)"/g)].map((m) => m[1]).filter((url) => !url.startsWith("/js/core/"));
  check("client: index.js imports no public/js module outside core/",
    imported.length === 0, JSON.stringify(imported));
}
{
  const unit = manifest.probes?.unit ?? [];
  const missing = unit.filter((name) => !fs.existsSync(path.join(PLUGIN_DIR, "probes", `probe-${name}.mjs`)));
  check("manifest: probes.unit names its four probes, each a file in probes/; probe.env is its own row",
    JSON.stringify(unit) === JSON.stringify(["linear-api", "linear-plan", "linear-reactions", "linear-plugin"]) &&
      missing.length === 0 && JSON.stringify(manifest.probe) === JSON.stringify({ env: { SCRIPTORIUM_LINEAR: "1" } }),
    JSON.stringify({ probes: manifest.probes, probe: manifest.probe, missing }));
}

// --- the desktopOpen feature and its guard --------------------------------------

const feature = manifest.features?.desktopOpen;
check("desktopOpen: default off, its Phase 2 row, the legacy =1 alias; the only feature",
  JSON.stringify(Object.keys(manifest.features ?? {})) === JSON.stringify(["desktopOpen"]) &&
    feature?.default === false && feature.settingsKey === "integrations.linearDesktopOpen.enabled" &&
    JSON.stringify(feature.enableAliases) === JSON.stringify([{ env: "REPORT_VIEWER_LINEAR_DESKTOP_OPEN", when: "1" }]) &&
    typeof feature.guard === "function",
  JSON.stringify(feature));
// The guard's ctx is the host's {config, settings, caps, platform, mode,
// isPrimary}; it reads isPrimary and platform only.
const guardOk = (answer) => (typeof answer === "boolean" ? answer : answer?.ok === true);
for (const [label, isPrimary, platform, ok] of [
  ["the primary on macOS: on", true, "darwin", true],
  ["the primary off macOS: refused", true, "linux", false],
  ["an isolated instance on macOS: refused (no isolated arm)", false, "darwin", false],
  ["an isolated instance off macOS: refused", false, "linux", false],
]) {
  const reads = [];
  const ctx = {
    isPrimary,
    mode: isPrimary ? "primary" : "probe",
    platform,
    config: { value: (key) => (reads.push(key), undefined) },
    settings: { value: (key) => (reads.push(key), undefined) },
    caps: {},
  };
  let answer;
  let threw = null;
  try {
    answer = feature.guard(ctx);
  } catch (error) {
    threw = error;
  }
  check(`desktopOpen guard: ${label}`,
    !threw && !(answer instanceof Promise) && guardOk(answer) === ok &&
      (ok || (typeof answer?.reason === "string" && answer.reason.length > 0)) && reads.length === 0,
    JSON.stringify({ answer, reads, threw: threw && String(threw) }));
}

// --- server/index.js: register(ctx) over a fake ctx ------------------------------

// The router records each route; the notifications facade, tasks, workspaces
// and services record what the plugin registers. core.linear hands it inert
// stores (the routes are never called but the open route).
function fakeCtx({ isPrimary = true, desktopOpen = "off", log = "", taskStore = null, openAnswer = { ok: true } } = {}) {
  const routes = [];
  const sources = [];
  const connectors = [];
  const activity = [];
  const tickets = [];
  const provided = new Map();
  const opens = [];
  const route = (method) => (routePath, ...handlers) => routes.push({ method, routePath, handlers });
  const ledger = { has: () => false, reset() {}, dismiss() {}, clear() {}, ids: () => [] };
  const coreDeps = () => ({
    notificationStore: null,
    taskStore,
    workspaceStore: { list: () => [] },
    LINEAR_WORKSPACE: "",
    integrationEnabled: () => true,
    integrationDisabledMessage: () => "Linear is off.",
    refuseDisabledIntegration: () => false,
    integrationForcedOff: () => false,
    settingOverriddenBody: () => ({}),
    undoConnectEnable: () => {},
    enableIntegrationsForConnect: () => ({}),
    refuseOverriddenConnect: () => false,
    storeConnectValues: () => ({}),
    makeDismissLedger: () => ledger,
    registerWidgetDismissRoutes: (base, _dismiss, _read, router) => {
      router.post(`${base}/dismiss`, () => {});
      router.post(`${base}/clear`, () => {});
    },
  });
  const services = new Map([["core.stateDir", path.join(fixtureRoot, "state")], ["core.linear", coreDeps]]);
  const ctx = {
    isPrimary,
    features: { desktopOpen },
    config: { value: (key) => (key === "integrations.linearDesktopOpen.log" ? log : undefined) },
    secrets: { view: () => Object.freeze({}) },
    platform: {
      openApp: async (url, opts) => {
        opens.push({ url, opts });
        return openAnswer;
      },
    },
    timers: { setTimeout, clearTimeout, setInterval, clearInterval },
    router: { get: route("get"), post: route("post"), postJson: route("postJson"), delete: route("delete") },
    services: {
      get: (name) => services.get(name),
      provide: (name, value) => provided.set(name, value),
    },
    notifications: {
      registerSource: (source) => sources.push(source),
      registerConnector: (connector) => connectors.push(connector),
      dndState: () => ({}),
    },
    tasks: { registerActivitySource: (id, reader) => activity.push({ id, reader }) },
    workspaces: { registerTicketProvider: (provider) => tickets.push(provider) },
    terminals: { get: () => null },
  };
  return { ctx, routes, sources, connectors, activity, tickets, provided, opens };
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
const openRoute = (fake) => fake.routes.find((entry) => entry.routePath === "/api/linear/open");

{
  const fake = fakeCtx();
  const returned = register(fake.ctx);
  const outside = fake.routes.filter((entry) => !entry.routePath.startsWith("/api/linear/"));
  const open = fake.routes.filter((entry) => entry.routePath === "/api/linear/open");
  check("register: synchronous; every route under /api/linear (its routePrefixes), the open route postJson only",
    !(returned instanceof Promise) && fake.routes.length > 10 && outside.length === 0 &&
      open.length === 1 && open[0].method === "postJson" &&
      fake.routes.filter((entry) => entry.method === "postJson").length === 1,
    JSON.stringify(fake.routes.map((entry) => `${entry.method} ${entry.routePath}`)));
  const expected = [
    "get /api/linear/notifications", "post /api/linear/notifications/read", "post /api/linear/notifications/connect",
    "post /api/linear/notifications/dismiss", "post /api/linear/notifications/clear",
    "get /api/linear/inbox", "post /api/linear/issue", "get /api/linear/plan",
    "get /api/linear/plan/issue/:identifier", "post /api/linear/plan/issue/:identifier/comment",
    "post /api/linear/plan/issue/:identifier/reaction", "get /api/linear/emojis", "get /api/linear/emoji/:name",
  ];
  const have = new Set(fake.routes.map((entry) => `${entry.method} ${entry.routePath}`));
  check("register: the chip's, Inbox's, Plan's, the issue view's and the tickets' routes, and the shared dismiss pair",
    expected.every((name) => have.has(name)), expected.filter((name) => !have.has(name)).join(", "));
  check("register: the linear source with its DND bell, and one connector for it",
    JSON.stringify(fake.sources) === JSON.stringify([{ id: "linear", dndBell: true }]) &&
      fake.connectors.length === 1 && fake.connectors[0].source === "linear",
    JSON.stringify({ sources: fake.sources, connectors: fake.connectors.map((entry) => entry.source) }));
  check("register: no task store, no WAKE reader",
    fake.activity.length === 0, JSON.stringify(fake.activity.map((entry) => entry.id)));
  check("register: the linear ticket provider",
    fake.tickets.length === 1 && fake.tickets[0].id === "linear" && typeof fake.tickets[0].lookup === "function");
  const core = fake.provided.get("linear.core");
  check("register: provides linear.core (frozen): runtime {start, stop}, purge and seedNotificationCache",
    [...fake.provided.keys()].join() === "linear.core" && Object.isFrozen(core) &&
      Object.keys(core).sort().join() === "purge,runtime,seedNotificationCache" &&
      typeof core.runtime.start === "function" && typeof core.runtime.stop === "function" &&
      typeof core.purge === "function" && typeof core.seedNotificationCache === "function",
    JSON.stringify(Object.keys(core ?? {})));
  {
    const purged = [];
    const steps = [];
    core.purge({ fileStep: (rel, fn) => (steps.push(rel), fn()), rel: (abs) => path.relative(fixtureRoot, abs), purged });
    check("purge: drops the caches and removes the dismiss ledger's file (one file step)",
      purged.join() === "linear caches" && steps.length === 1 && steps[0] === path.join("state", "linear-notifications.json"),
      JSON.stringify({ purged, steps }));
  }
  const refused = await call(openRoute(fake), { url: "https://example.invalid/issue/ENG-1" });
  check("open route: 400 for a URL that is not linear.app, in the envelope (invalid_url, the old sentence)",
    refused.status === 400 && JSON.stringify(refused.body) ===
      JSON.stringify({ ok: false, code: "invalid_url", error: "Provide a linear.app URL." }),
    JSON.stringify(refused));
  const off = await call(openRoute(fake), { url: "https://linear.app/acme/issue/ENG-1" });
  check("open route with desktopOpen off: {ok:false, code:\"open_disabled\", reason:\"off\"}, openApp never runs (the page opens the web app)",
    off.status === 200 && off.body?.ok === false && off.body?.code === "open_disabled" && off.body?.reason === "off" &&
      off.body?.error === "Linear desktop open is off on this instance." && fake.opens.length === 0,
    JSON.stringify(off));
}
{
  const taskStore = { fx: true };
  const fake = fakeCtx({ taskStore });
  register(fake.ctx);
  const reader = fake.activity[0];
  const read = reader?.reader?.read?.();
  check("register with a task store: the linear WAKE reader over the warm cache (not configured while cold)",
    fake.activity.length === 1 && reader.id === "linear" && typeof reader.reader.extract === "function" &&
      read?.configured === false && Array.isArray(read.notifications),
    JSON.stringify({ ids: fake.activity.map((entry) => entry.id), read }));
}
{
  const fake = fakeCtx({ isPrimary: true, desktopOpen: "on" });
  register(fake.ctx);
  const opened = await call(openRoute(fake), { url: "https://linear.app/acme/issue/ENG-1" });
  check("open route on the primary with desktopOpen on: openApp(linear://…, {app: \"Linear\", timeoutMs: 0}) -> {ok:true}",
    JSON.stringify(opened.body) === JSON.stringify({ ok: true }) && fake.opens.length === 1 &&
      fake.opens[0].url === "linear://acme/issue/ENG-1" &&
      JSON.stringify(fake.opens[0].opts) === JSON.stringify({ app: "Linear", timeoutMs: 0 }),
    JSON.stringify({ opened, opens: fake.opens }));
  const missing = fakeCtx({ isPrimary: true, desktopOpen: "on", openAnswer: { ok: false, reason: "app-missing" } });
  register(missing.ctx);
  const noApp = await call(openRoute(missing), { url: "https://linear.app/acme/issue/ENG-1" });
  check("open route: the app missing is {ok:false, code:\"app_missing\", reason:\"app-missing\"} (the page falls back to the web app)",
    noApp.status === 200 && noApp.body?.ok === false && noApp.body?.code === "app_missing" && noApp.body?.reason === "app-missing",
    JSON.stringify(noApp));
  for (const [answer, code, reason] of [[{ ok: false, reason: "unavailable" }, "unavailable", "unavailable"], [{ ok: false }, "open_failed", undefined]]) {
    const failing = fakeCtx({ isPrimary: true, desktopOpen: "on", openAnswer: answer });
    register(failing.ctx);
    const failed = await call(openRoute(failing), { url: "https://linear.app/acme/issue/ENG-1" });
    check(`open route: a failed open (${JSON.stringify(answer)}) is a soft 200 {ok:false, code:"${code}"}, its reason kept`,
      failed.status === 200 && failed.body?.ok === false && failed.body?.code === code && failed.body?.reason === reason &&
        failed.body?.error === "Couldn't open the Linear app.",
      JSON.stringify(failed));
  }
}
{
  const strayLog = path.join(fixtureRoot, "stray-open.log");
  const primary = fakeCtx({ isPrimary: true, desktopOpen: "on", log: strayLog });
  register(primary.ctx);
  await call(openRoute(primary), { url: "https://linear.app/acme/issue/ENG-2" });
  check("open route on the primary ignores a stray _LOG seam (it opens, records nothing)",
    primary.opens.length === 1 && !fs.existsSync(strayLog), JSON.stringify(primary.opens));
  const logPath = path.join(fixtureRoot, "open.log");
  const isolated = fakeCtx({ isPrimary: false, log: logPath });
  register(isolated.ctx);
  const recorded = await call(openRoute(isolated), { url: "https://linear.app/acme/issue/ENG-3" });
  check("open route off the primary: the _LOG seam records the deep link; openApp never runs",
    JSON.stringify(recorded.body) === JSON.stringify({ ok: true, recorded: true }) &&
      fs.readFileSync(logPath, "utf8") === `${JSON.stringify(["linear://acme/issue/ENG-3"])}\n` && isolated.opens.length === 0,
    JSON.stringify({ recorded, opens: isolated.opens }));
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
  check("register without core.linear or core.stateDir throws (the host marks the plugin failed)",
    /core\.linear and core\.stateDir are not provided/.test(String(threw?.message)), String(threw));
}

fs.rmSync(fixtureRoot, { recursive: true, force: true });
finish("probe-linear-plugin");
