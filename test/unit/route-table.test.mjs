// The route table (phase 4 increment 4.5a, src/server/http/route-table.js):
// app verbs and use rows as they register, a router mounted at a prefix, a
// plugin ctx.router (the host's recordRouter call, its postJson gate and
// feature stubs), seal() putting Express's methods back, and the seam, which
// server.js mounts on a probe instance only. Real express; nothing listens.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import express from "express";
import { createPluginHost, featureStubOf } from "../../plugin-host.js";
import { jsonOnly } from "../../src/server/http/route.js";
import { ROUTE_TABLE_SEAM_PATH, createRouteTable, registerRouteTableSeam } from "../../src/server/http/route-table.js";
import { diffOrder } from "../../scripts/probe-route-table.mjs";

const routes = (table) => table.records().filter((row) => row.kind === "route");

test("app verbs record one row each and still add exactly one layer", () => {
  const table = createRouteTable();
  const app = express();
  table.recordApp(app);
  app.set("probe value", 7);
  // A settings read: passed through, never a row.
  assert.equal(app.get("probe value"), 7);
  const before = app.router.stack.length;
  const named = function handleThing(_req, res) {
    res.end();
  };
  assert.equal(app.get("/api/thing", named), app);
  app.post("/api/thing/:id", jsonOnly(), (_req, res) => res.end());
  app.delete("/api/thing/:id", [(_req, _res, next) => next(), [(_req, res) => res.end()]]);
  app.all("/api/any", (_req, res) => res.end());
  app.patch("/api/thing", (_req, res) => res.end(), jsonOnly());
  assert.equal(app.router.stack.length, before + 5);
  assert.deepEqual(routes(table), [
    { kind: "route", method: "GET", path: "/api/thing", stack: ["handleThing"] },
    { kind: "route", method: "POST", path: "/api/thing/:id", stack: ["jsonOnly", "<anonymous>"], jsonOnly: true },
    { kind: "route", method: "DELETE", path: "/api/thing/:id", stack: ["<anonymous>", "<anonymous>"] },
    { kind: "route", method: "ALL", path: "/api/any", stack: ["<anonymous>"] },
    // A gate after the handler is not a gate.
    { kind: "route", method: "PATCH", path: "/api/thing", stack: ["<anonymous>", "jsonOnly"] },
  ]);
});

test("use rows keep their path, name and kind in registration order; a mounted router's routes join its prefix", () => {
  const table = createRouteTable();
  const app = express();
  table.recordApp(app);
  const jsonParser = express.json();
  app.use(jsonParser);
  app.use([function first(_req, _res, next) {
    next();
  }], function second(_req, _res, next) {
    next();
  });
  const sub = express.Router();
  table.recordRouter(sub, "/api/sub");
  sub.get("/", (_req, res) => res.end());
  sub.post("/item", (_req, res) => res.end());
  app.use("/api/sub", sub);
  app.use("/api/settings", (error, _req, _res, next) => next(error));
  app.use((error, _req, _res, next) => next(error));
  assert.deepEqual(table.records(), [
    { kind: "use", path: "/", name: "jsonParser" },
    { kind: "use", path: "/", name: "first" },
    { kind: "use", path: "/", name: "second" },
    { kind: "route", method: "GET", path: "/api/sub", stack: ["<anonymous>"] },
    { kind: "route", method: "POST", path: "/api/sub/item", stack: ["<anonymous>"] },
    { kind: "use", path: "/api/sub", name: "router" },
    { kind: "error", path: "/api/settings", name: "<anonymous>" },
    { kind: "error", path: "/", name: "<anonymous>" },
  ]);
  // A copy: a caller cannot edit the table.
  table.records()[0].name = "changed";
  assert.equal(table.records()[0].name, "jsonParser");
});

test("seal() puts Express's own methods back and records nothing after", () => {
  const table = createRouteTable();
  const app = express();
  const originalGet = app.get;
  const router = express.Router();
  table.recordApp(app);
  table.recordRouter(router, "", { plugin: "demo" });
  assert.notEqual(app.get, originalGet);
  assert.ok(Object.hasOwn(router, "post"));
  table.seal();
  assert.equal(app.get, originalGet);
  assert.ok(!Object.hasOwn(router, "post") && !Object.hasOwn(router, "use"));
  app.get("/api/late", (_req, res) => res.end());
  router.post("/api/demo/late", (_req, res) => res.end());
  assert.deepEqual(table.records(), []);
});

// A plugin host with one plugin, its router recorded through core.routeTable:
// postJson's gate, a feature stub and the owned paths.
function demoHost(table, { featureOn }) {
  const manifest = {
    id: "acme", title: "Acme", settingsKey: "integrations.acme.enabled", platforms: ["darwin", "linux"], order: 10,
    defaultEnabled: true, routePrefixes: ["/api/acme"], features: { extra: { default: featureOn } },
  };
  const register = (ctx) => {
    ctx.router.get("/api/acme/items", (_req, res) => res.end());
    ctx.router.postJson("/api/acme/open", (_req, res) => res.end());
    ctx.router.feature("extra").get("/api/acme/extra", (_req, res) => res.end());
  };
  const quiet = () => {};
  return createPluginHost({
    manifests: [{ manifest, server: { register } }],
    caps: { static: { platform: "darwin", tools: {}, apps: {}, facilities: {}, missing: [] }, summary: () => ({ refined: {} }) },
    config: { value: () => undefined, source: () => "default" },
    settings: { value: () => undefined },
    platform: {},
    mode: "probe",
    core: { routeTable: table, logger: { warn: quiet, error: quiet, info: quiet, log: quiet, debug: quiet } },
  });
}

test("a plugin's ctx.router is recorded with its plugin, postJson's gate and feature stubs", () => {
  for (const featureOn of [false, true]) {
    const table = createRouteTable();
    const host = demoHost(table, { featureOn });
    host.registerAll();
    const extra = featureOn
      ? { kind: "route", method: "GET", path: "/api/acme/extra", stack: ["<anonymous>"], plugin: "acme" }
      : { kind: "route", method: "GET", path: "/api/acme/extra", stack: ["handler"], plugin: "acme", featureStub: ["extra"] };
    assert.deepEqual(routes(table), [
      { kind: "route", method: "GET", path: "/api/acme/items", stack: ["<anonymous>"], plugin: "acme" },
      { kind: "route", method: "POST", path: "/api/acme/open", stack: ["requireJson", "mintUserAction", "<anonymous>"], plugin: "acme", jsonOnly: true },
      extra,
    ], `feature ${featureOn ? "on" : "off"}`);
    assert.deepEqual(host.ownedPaths(), [{ path: "/api/acme", field: "routePrefixes", plugin: "acme", state: "on", serving: true }]);
  }
  assert.equal(typeof featureStubOf, "function");
});

test("the seam answers sorted routes, ordered middleware, the owned paths and the dispatch order, no-store", async () => {
  const table = createRouteTable();
  const app = express();
  table.recordApp(app);
  app.use(function fence(_req, _res, next) {
    next();
  });
  app.post("/api/b", (_req, res) => res.end());
  app.get("/api/b", (_req, res) => res.end());
  registerRouteTableSeam(app, table, {
    plugins: () => [
      { path: "/api/demo", field: "routePrefixes", plugin: "demo", state: "failed", serving: false },
      { path: "/api/demo/stream", field: "upgradePaths", plugin: "demo", state: "failed", serving: false },
    ],
    upgrades: () => [{ path: "/api/core/socket" }],
  });
  const router = express.Router();
  table.recordRouter(router, "", { plugin: "demo" });
  router.use(function demoFence(_req, _res, next) {
    next();
  });
  router.get("/api/demo/x", (_req, res) => res.end());
  app.use((error, _req, _res, next) => next(error));
  // Registered after the error layer: the sorted routes cannot say so.
  app.get("/api/late", (_req, res) => res.end());
  const layer = app.router.stack.find((entry) => entry.route?.path === ROUTE_TABLE_SEAM_PATH);
  assert.ok(layer, "the seam is a GET route");
  const res = {
    headers: {},
    on() {},
    once() {},
    removeListener() {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
    },
  };
  const req = { method: "GET", path: ROUTE_TABLE_SEAM_PATH, once() {}, removeListener() {} };
  await layer.route.stack[0].handle(req, res);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.deepEqual(res.body, {
    ok: true,
    routes: [
      { kind: "route", method: "GET", path: ROUTE_TABLE_SEAM_PATH, stack: ["route"] },
      { kind: "route", method: "GET", path: "/api/b", stack: ["<anonymous>"] },
      { kind: "route", method: "POST", path: "/api/b", stack: ["<anonymous>"] },
      { kind: "route", method: "GET", path: "/api/demo/x", stack: ["<anonymous>"], plugin: "demo", served: false },
      { kind: "route", method: "GET", path: "/api/late", stack: ["<anonymous>"] },
    ],
    middleware: [
      { kind: "use", path: "/", name: "fence" },
      { kind: "use", path: "/", name: "demoFence", plugin: "demo" },
      { kind: "error", path: "/", name: "<anonymous>" },
    ],
    plugins: [
      { path: "/api/demo", field: "routePrefixes", plugin: "demo", state: "failed", serving: false },
      { path: "/api/demo/stream", field: "upgradePaths", plugin: "demo", state: "failed", serving: false },
    ],
    // 5.5: the core upgrade paths, then each plugin's owned upgradePaths.
    upgrades: [{ path: "/api/core/socket" }, { path: "/api/demo/stream", plugin: "demo" }],
    // Registration order, interleaved: core, and the plugin's router on its own.
    order: {
      core: ["use / fence", "POST /api/b", "GET /api/b", `GET ${ROUTE_TABLE_SEAM_PATH}`, "error / <anonymous>", "GET /api/late"],
      plugins: { demo: ["use / demoFence", "GET /api/demo/x"] },
    },
  });
  // The order is registration order, not the sorted routes': POST /api/b came
  // first, and /api/late sits after the error layer.
  const { core } = res.body.order;
  assert.ok(core.indexOf("POST /api/b") < core.indexOf("GET /api/b"));
  assert.ok(core.indexOf("GET /api/late") > core.indexOf("error / <anonymous>"));
});

// probe-route-table's diff of the seam's `order` (a fixture against a boot).
test("probe-route-table's order diff names where core's or a plugin's dispatch order parts", () => {
  const fixture = {
    core: ["use / fence", "use /api/files nosniff", "GET /api/files/list", "GET /api/b", "error / <anonymous>"],
    plugins: { acme: ["use / acmeAuth", "GET /api/acme/events", "GET /api/acme/:id"], beta: ["GET /api/beta"] },
  };
  assert.deepEqual(diffOrder(fixture, structuredClone(fixture)), []);
  // A literal route moved behind the param route that now shadows it, and a
  // route moved past the nosniff layer and one past the error layer.
  const boot = structuredClone(fixture);
  boot.plugins.acme = ["use / acmeAuth", "GET /api/acme/:id", "GET /api/acme/events"];
  boot.core = ["use / fence", "GET /api/files/list", "use /api/files nosniff", "error / <anonymous>", "GET /api/b"];
  assert.deepEqual(diffOrder(fixture, boot), [
    "~ order core parts at #1 of the 5 entries both have: the fixture has use /api/files nosniff | GET /api/files/list | GET /api/b; "
      + "this boot GET /api/files/list | use /api/files nosniff | error / <anonymous>",
    "~ order plugin acme parts at #1 of the 3 entries both have: the fixture has GET /api/acme/events | GET /api/acme/:id; "
      + "this boot GET /api/acme/:id | GET /api/acme/events",
  ]);
  // A row only one side has is the route diff's, not a reorder; a repeated key
  // is told apart by its occurrence.
  const added = structuredClone(fixture);
  added.core.splice(2, 0, "GET /api/new");
  added.plugins.gamma = ["GET /api/gamma"];
  delete added.plugins.beta;
  assert.deepEqual(diffOrder(fixture, added), []);
  const twice = { core: ["GET /api/x", "use /api/x <anonymous>", "GET /api/x"], plugins: {} };
  assert.deepEqual(diffOrder(twice, { core: ["use /api/x <anonymous>", "GET /api/x", "GET /api/x"], plugins: {} }), [
    "~ order core parts at #0 of the 3 entries both have: the fixture has GET /api/x | use /api/x <anonymous> | GET /api/x #2; "
      + "this boot use /api/x <anonymous> | GET /api/x | GET /api/x #2",
  ]);
  // An older fixture with no order says so.
  assert.deepEqual(diffOrder(undefined, fixture), ["~ order: the fixture has none (an older fixture: run --write)"]);
});

test("server.js records the app, hands the table to the host, seals after registerAll and mounts the seam on a probe instance only", () => {
  const source = fs.readFileSync(new URL("../../server.js", import.meta.url), "utf8");
  assert.match(source, /^const app = express\(\);\nrouteTable\.recordApp\(app\);$/m);
  assert.match(source, /^pluginHost\.registerAll\(\);\n(?:\/\/.*\n)*routeTable\.seal\(\);$/m);
  assert.match(source, /^ {4}routeTable,$/m);
  const seams = source.match(/registerRouteTableSeam\(/g) ?? [];
  assert.equal(seams.length, 1);
  assert.match(source, /^if \(INSTANCE_MODE === "probe"\) \{\n {2}registerRouteTableSeam\(app, routeTable, /m);
  // app.route() would register a route behind the table's back.
  assert.doesNotMatch(source, /\bapp\.route\(/);
});
