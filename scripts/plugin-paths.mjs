// scripts/plugin-paths.mjs — the URL paths a plugin may own against the core's
// (phase 3 increment 3.3's registry rule (c); shared since 3.25). Both
// probe-plugin-registry (rule (c), on this checkout and its fixture trees) and
// plugin-new.mjs (an id whose /api/<id> another owner already holds is
// refused) read the core's routes through it, so the scaffold never offers a
// prefix the registry would fail. Node built-ins only, and nothing runs at
// import.
import fs from "node:fs";
import path from "node:path";

// The manifest fields that name paths a plugin owns (plugin-host.js's list).
export const PATH_FIELDS = Object.freeze(["routePrefixes", "legacyPaths", "upgradePaths", "streams"]);
// Mounts the core owns outright (the 3.4 plugin asset mounts, the vendored
// packages, the isomorphic models).
export const RESERVED_MOUNTS = Object.freeze(["/plugins", "/vendor", "/shared"]);

const rel = (root, file) => path.relative(root, file).split(path.sep).join("/");
const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// Every file under `dir` with one of `exts` (node_modules and dot dirs skipped).
export function walk(dir, exts, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, exts, out);
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out.sort();
}

export const segments = (p) => String(p).split("/").filter(Boolean);
export const isParam = (segment) => /^[:*{]/.test(segment);
// Does `owner` cover `p` (itself, or anything below it)? A route parameter
// matches any one segment.
export function segCovers(owner, p) {
  const o = segments(owner);
  const s = segments(p);
  return o.length <= s.length && o.every((seg, i) => seg === s[i] || isParam(seg) || isParam(s[i]));
}

export const ROUTE_RE = /\b(?:app|router)\.(get|post|put|patch|delete|all|use)\(\s*(["'`])(\/[^"'`]*)\2/g;

// The core's literal routes and mounts (server.js, the root modules, src/),
// the reserved mounts and public/'s top level, each {kind: route|mount, path,
// where}; a namespace is a route's /api/<x> (or /<x> off /api).
export function coreRoutes(root) {
  const files = [
    ...fs.readdirSync(root).filter((name) => name.endsWith(".js")).map((name) => path.join(root, name)).filter(isFile),
    ...walk(path.join(root, "src"), [".js"]),
  ];
  const out = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(ROUTE_RE)) {
      if (match[3].includes("${")) continue;
      out.push({ kind: match[1] === "use" ? "mount" : "route", path: match[3], where: rel(root, file) });
    }
  }
  for (const mount of RESERVED_MOUNTS) out.push({ kind: "mount", path: mount, where: "reserved" });
  let publicNames = [];
  try {
    publicNames = fs.readdirSync(path.join(root, "public"));
  } catch {
    publicNames = [];
  }
  for (const name of publicNames) if (!name.startsWith(".")) out.push({ kind: "mount", path: `/${name}`, where: "public/" });
  return out;
}

export function namespaceOf(route) {
  if (route.kind === "mount") return route.path;
  const s = segments(route.path);
  return s[0] === "api" && s.length > 1 ? `/api/${s[1]}` : `/${s[0] ?? ""}`;
}

// The core's namespaces, each with the first route that claims it. "/" and
// "/api" are never one (a site-wide or /api-wide middleware owns no prefix).
export function coreNamespaces(core) {
  const out = new Map();
  for (const route of core) {
    const ns = namespaceOf(route);
    if (segments(ns).length && ns !== "/api" && !out.has(ns)) out.set(ns, route);
  }
  return [...out.entries()];
}

// A manifest's owned paths, [{field, path}] in PATH_FIELDS order.
export function ownedPaths(manifest) {
  return PATH_FIELDS.flatMap((field) => (Array.isArray(manifest?.[field]) ? manifest[field] : []).map((p) => ({ field, path: p })));
}
