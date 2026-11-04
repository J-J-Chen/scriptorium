// The route table (phase 4 increment 4.5a): every HTTP route and middleware,
// recorded when it is registered. Express keeps no mount path on a use-mounted
// router's layer, and the plugin routers are not in app.router.stack at all
// (the host's dispatcher calls them), so the table never reads router
// internals.
//
// - createRouteTable() -> {recordApp, recordRouter, records, seal}:
//   - recordApp(app) wraps the app's own verb methods (every http.METHODS
//     verb, plus `all`) and `use`. Each call is recorded, then handed to
//     Express's own method, unchanged, with its result returned. That means
//     exactly one layer per call (the plugin host reads router.stack.at(-1)
//     after one). `app.get(name)` with one argument is a settings read on every
//     request, so it is passed straight through.
//   - recordRouter(router, prefix, {plugin, classify}) wraps one router
//     instance's methods the same way. Never the prototype: other routers share
//     it. The plugin host calls it for each ctx.router, with prefix "" (plugin
//     routes use full paths). `classify(handler)` names the features a
//     feature-stub handler stands for.
//   - records() lists the rows in registration order:
//     - a route: {kind: "route", method ("GET", or "ALL" for all()), path,
//       stack: [handler names], plugin?, jsonOnly?, featureStub?}. `jsonOnly`
//       means a JSON_GATE handler (route.js's jsonOnly, the host's postJson
//       gate) runs before the last handler;
//     - a use: {kind: "use" | "error" (arity 4), path, name, plugin?}, one row
//       per function, in order.
//   - seal() puts the original methods back once registration is over (after
//     the host's registerAll), so no wrapper runs per request.
// - registerRouteTableSeam(app, table, {plugins}): GET /api/_test/routes, for
//   probe mode only, and server.js decides the mode (rule S3 keeps config.js
//   out of here). It answers, at request time:
//   - `routes`, sorted by path, method, plugin, each plugin row carrying
//     `served` from the host;
//   - `middleware` in registration order (order matters there);
//   - `plugins`: the host's owned paths, so an off plugin's stub prefix
//     shows;
//   - `upgrades`: the upgrade router's core paths and the plugins' owned
//     upgradePaths ({path, plugin?}; 5.5), so a route test can walk every
//     socket too;
//   - `order`: Express's dispatch order, every row in registration order as
//     a key ("METHOD path" for a route, "kind path name" for a use or error
//     row): {core: [...], plugins: {<id>: [...]}}. Core is the rows with no
//     plugin; each plugin's router is listed on its own, because it dispatches
//     at pluginHost.middleware's place in core. The sorted `routes` and the
//     separate `middleware` cannot show a route moved past a use or error
//     layer, or a param route moved ahead of a literal one; this does.
//
// Imports node:http and route.js (rule S3); nothing runs at load.
import http from "node:http";
import { JSON_GATE, route } from "./route.js";

const VERBS = Object.freeze([...http.METHODS.map((method) => method.toLowerCase()), "all"]);
export const ROUTE_TABLE_SEAM_PATH = "/api/_test/routes";

function nameOf(fn) {
  return typeof fn === "function" ? fn.name || "<anonymous>" : String(fn);
}

function pathText(value) {
  return typeof value === "string" ? value : String(value);
}

function joinPath(prefix, routePath) {
  if (!prefix) return routePath;
  if (routePath === "/") return prefix;
  return `${prefix.replace(/\/$/, "")}${routePath}`;
}

// Express's own reading of use(...) arguments: a leading function (or an array
// whose first leaf is one) means no path, which is "/".
function splitUse(args) {
  let first = args[0];
  while (Array.isArray(first) && first.length) [first] = first;
  if (typeof first === "function") return { path: "/", handlers: args.flat(Infinity) };
  return { path: pathText(args[0]), handlers: args.slice(1).flat(Infinity) };
}

export function createRouteTable() {
  const rows = [];
  const restores = [];

  function routeRow(method, routePath, handlers, { plugin, classify }) {
    const row = { kind: "route", method: method === "all" ? "ALL" : method.toUpperCase(), path: routePath, stack: handlers.map(nameOf) };
    if (plugin) row.plugin = plugin;
    const gate = handlers.findIndex((fn) => typeof fn === "function" && fn[JSON_GATE] === true);
    if (gate !== -1 && gate < handlers.length - 1) row.jsonOnly = true;
    const stubOf = classify && handlers.length === 1 ? classify(handlers[0]) : null;
    if (stubOf) row.featureStub = [...stubOf];
    return row;
  }

  function useRows(routePath, handlers, plugin) {
    for (const fn of handlers) {
      const row = { kind: typeof fn === "function" && fn.length === 4 ? "error" : "use", path: routePath, name: nameOf(fn) };
      if (plugin) row.plugin = plugin;
      rows.push(row);
    }
  }

  function wrap(target, method, recordCall) {
    const original = target[method];
    if (typeof original !== "function") return;
    const own = Object.hasOwn(target, method);
    target[method] = function recorded(...args) {
      recordCall(this, args);
      return original.apply(this, args);
    };
    restores.push(() => {
      if (own) target[method] = original;
      else delete target[method];
    });
  }

  function record(target, prefix, options) {
    for (const verb of VERBS) {
      wrap(target, verb, (self, args) => {
        // app.get("env") and friends: a settings read, not a route.
        if (verb === "get" && args.length === 1) return;
        rows.push(routeRow(verb, joinPath(prefix, pathText(args[0])), args.slice(1).flat(Infinity), options));
      });
    }
    wrap(target, "use", (self, args) => {
      const { path: usePath, handlers } = splitUse(args);
      useRows(joinPath(prefix, usePath), handlers, options.plugin);
    });
  }

  return {
    recordApp(app) {
      record(app, "", {});
    },
    recordRouter(router, prefix = "", { plugin, classify } = {}) {
      record(router, prefix, { plugin, classify });
    },
    records() {
      return structuredClone(rows);
    },
    seal() {
      while (restores.length) restores.pop()();
    },
  };
}

function compareRoutes(a, b) {
  for (const key of ["path", "method", "plugin"]) {
    const left = a[key] ?? "";
    const right = b[key] ?? "";
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

function orderKey(row) {
  return row.kind === "route" ? `${row.method} ${row.path}` : `${row.kind} ${row.path} ${row.name}`;
}

// rows (registration order) -> {core: [key], plugins: {id: [key]}}.
function orderOf(rows) {
  const core = [];
  const plugins = new Map();
  for (const row of rows) {
    if (!row.plugin) core.push(orderKey(row));
    else if (plugins.has(row.plugin)) plugins.get(row.plugin).push(orderKey(row));
    else plugins.set(row.plugin, [orderKey(row)]);
  }
  return { core, plugins: Object.fromEntries(plugins) };
}

export function registerRouteTableSeam(app, table, { plugins = () => [], upgrades = () => [] } = {}) {
  app.get(ROUTE_TABLE_SEAM_PATH, route(() => {
    const owned = plugins() ?? [];
    const serving = new Map(owned.map((entry) => [entry.plugin, entry.serving === true]));
    const rows = table.records();
    const routes = rows
      .filter((row) => row.kind === "route")
      .map((row) => (row.plugin ? { ...row, served: serving.get(row.plugin) ?? false } : row))
      .sort(compareRoutes);
    const middleware = rows.filter((row) => row.kind !== "route");
    const pluginUpgrades = owned.filter((entry) => entry.field === "upgradePaths").map((entry) => ({ path: entry.path, plugin: entry.plugin }));
    return { ok: true, routes, middleware, plugins: owned, upgrades: [...(upgrades() ?? []), ...pluginUpgrades], order: orderOf(rows) };
  }));
}
