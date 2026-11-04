#!/usr/bin/env node
// probe-plugin-layering.mjs — PURE unit for the plugin import layering (phase 3
// increment 3.3, docs/agents/plugins.md). acorn over the source: no server
// boots and no plugin code runs (a manifest's `entries` are read from its
// literal default export; only a manifest whose export is not a literal is
// imported for them).
//
//   (a) where a plugin's JS lives: plugins/<id>/manifest.js, server/**,
//       client/** and probes/** (the source globs: lint and this probe see
//       nothing else), and plugins/index.js at the top;
//   (b) what a plugin imports: its own dir, shared/, plugin-sdk.js (not from
//       client/**: a browser module; a client's own dir is its client/**, plus
//       /js/core/**,
//       /js/widgets/{frame,chip}.js and the /js/… modules
//       scripts/fixtures/fe-legacy-imports.json lists for it, by absolute URL:
//       probe-fe-layering rule (j)), Node built-ins and npm packages
//       package.json lists (`dependencies`; a probe may also use
//       `devDependencies` or what node_modules holds); a probe also
//       scripts/probe-lib.mjs, scripts/fixtures/** and the root files its own
//       manifest lists in `entries` (the code it tests, 3.18). Never another plugin,
//       plugins/index.js, a core module by path (plugin-sdk.js re-exports what
//       a plugin needs), an absolute path or a URL; no computed import() in
//       server/** or manifest.js (it hides an edge from this probe and from the
//       preflight's --import-check);
//   (c) a manifest stays light: the own-dir modules it reaches never import
//       plugin-sdk.js or an npm package (doctor, the dry run and plugins-index
//       import every manifest);
//   (d) a plugin imports only names plugin-sdk.js exports (a faithful move
//       changes a path, never a name: a missing name is added to the SDK
//       first), statically; and every name plugin-sdk.js re-exports is
//       exported by the module it names (read, never imported: a core rename
//       would otherwise first fail as a link error in a plugin's load);
//   (e) the core never imports plugins/**: only server.js and plugin-host.js
//       import plugins/index.js, a root file a manifest lists in `entries`
//       imports its own plugin's dir, a core probe (scripts/probe-*.mjs, not
//       the probe-lib.mjs harness) or unit test (test/unit/**/*.test.mjs, 4.22b)
//       imports a plugin's server/** (a probe that spans core stays in
//       scripts/ and retargets its imports: the move checklist's M5, 3.19),
//       and TRANSITIONAL_CORE_IMPORTS (dated, a stale entry fails; this
//       checkout keeps it empty, checked every run since 3.25) lists the rest.
//       The tables
//       (INDEX_IMPORTERS, TRANSITIONAL_CORE_IMPORTS) and the `entries` reader
//       live in scripts/plugin-layering-allowlist.mjs, which
//       probe-server-layering's S4/S5 import too;
//   (f) nothing writes, spawns, listens or arms a timer at the top level of a
//       plugins/<id>/server/** module or a manifest: the import-check and
//       every tool load them without a side effect. Followed at load: IIFEs,
//       local and own-dir functions called at the top level, callbacks handed
//       to forEach/map/then and the like, a Promise executor, class static
//       blocks and fields, a top-level class's constructor when the top level
//       news it. Flagged: node:fs writes, child_process spawns, timers (global,
//       globalThis.* or node:timers), `.listen(`, a ws server with port or
//       server, a worker thread, and plugin-sdk.js's write and sweep helpers.
// This checkout first, then fixture trees (temp dirs, fictional acme ids), each
// rule once on a tree broken for it, so none passes vacuously while plugins/
// is empty. Last, eslint.config.js's plugin timer block (the rule beside (f)
// for code that runs later): a sample linted as a plugins/<id>/server/ file
// through this checkout's config flags a bare, globalThis./global. or
// node:timers (static or dynamic) setTimeout/setInterval, in the entry and in
// any other server module, and leaves ctx.timers, a local binding and the same
// code under client/ or probes/ alone.
// Run: node scripts/probe-plugin-layering.mjs
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";
import { ESLint } from "eslint";
import { LEGACY_IMPORTS_FILE, legacyImportAllowed, readLegacyImports } from "./fe-legacy-imports.mjs";
import { check as probeCheck, finish, tmpDir } from "./probe-lib.mjs";
import {
  INDEX_IMPORTERS, TRANSITIONAL_CORE_IMPORTS, globRe, manifestEntries, transitionalMatch,
} from "./plugin-layering-allowlist.mjs";
import { CJS_GLOBS, FE_GLOBS, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The detail prints only with a failure.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);

// (e) A core probe that spans core (M5), or a unit test (4.22b), may import a
// plugin's server/** only: never plugins/index.js, a client/ file, a manifest
// or another plugin dir. probe-lib.mjs is the harness every plugin probe
// imports, not a probe; a test/unit helper that is not a *.test.mjs is core.
const SPANNING_PROBE_RE = /^(?:scripts\/probe-(?!lib\.mjs$)[^/]+\.mjs|test\/unit\/(?:[^/]+\/)*[^/]+\.test\.mjs)$/;
const PLUGIN_SERVER_RE = /^plugins\/[^/]+\/server\//;
const SDK_FILE = "plugin-sdk.js";
const PLUGIN_AREAS = Object.freeze(["server", "client", "probes"]);
const PROBE_EXTRAS = [/^scripts\/probe-lib\.mjs$/, /^scripts\/fixtures\//];
const ALL_GLOBS = [...SERVER_GLOBS, ...CJS_GLOBS, ...FE_GLOBS, ...SCRIPT_GLOBS];
// Browser modules: a "/x" specifier is a URL path (public/ is served at /,
// shared/ at /shared, a plugin's client at /plugins/<id>/client).
const FE_FILE_RE = /^(?:public\/|shared\/|plugins\/[^/]+\/client\/)/;
const JS_RE = /\.(?:js|mjs|cjs)$/;
const BUILTINS = new Set(builtinModules);

const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const FS_WRITES = new Set([
  ...["writeFile", "appendFile", "mkdir", "mkdtemp", "rm", "rmdir", "unlink", "rename", "copyFile", "cp", "symlink",
    "link", "truncate", "chmod", "chown", "utimes"].flatMap((name) => [name, `${name}Sync`]),
  "createWriteStream",
]);
const CHILD_MODULES = new Set(["child_process", "node:child_process"]);
const SPAWN_NAMES = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
const TIMER_MODULES = new Set(["timers", "node:timers", "timers/promises", "node:timers/promises"]);
const TIMER_NAMES = new Set(["setTimeout", "setInterval", "setImmediate"]);
const WORKER_MODULES = new Set(["worker_threads", "node:worker_threads"]);
// plugin-sdk.js names that write a file (loadStateFile and quarantineStateFile
// copy or rename one) or end processes.
const SDK_SIDE_EFFECTS = new Set([
  "writeAtomicJson", "writeAtomicText", "chmodPrivate", "quarantineCorruptFile", "loadStateFile", "quarantineStateFile",
  "sweepStrayProcesses",
]);
const ITERATION_METHODS = new Set([
  "forEach", "map", "filter", "some", "every", "find", "findIndex", "findLast", "findLastIndex", "flatMap", "reduce",
  "reduceRight", "sort", "then", "catch", "finally",
]);
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

const posix = (p) => p.split(path.sep).join("/");
const nameOf = (node) => (node?.type === "Identifier" ? node.name : typeof node?.value === "string" ? node.value : null);

// --- files ---------------------------------------------------------------------

// Every file under root/dir (repo-relative, posix), node_modules and dot dirs skipped.
function walkFiles(root, dir = "", out = []) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walkFiles(root, rel, out);
    else out.push(rel);
  }
  return out.sort();
}

// The core's source files (source-globs.mjs's lists, plugins/ left out): git's
// view on this checkout, the same globs over a walk on a fixture.
function coreFiles(root) {
  const files = root === ROOT ? listFiles(ALL_GLOBS, { cwd: ROOT }) : (() => {
    const res = ALL_GLOBS.map(globRe);
    return walkFiles(root).filter((file) => res.some((re) => re.test(file)));
  })();
  return files.filter((file) => !file.startsWith("plugins/"));
}

const pluginFiles = (root) => walkFiles(root, "plugins").filter((file) => JS_RE.test(file));

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

// --- parsing -------------------------------------------------------------------

function makeContext(root) {
  const pkg = readJson(path.join(root, "package.json"));
  return {
    root,
    parsed: new Map(),
    modules: new Map(),
    deps: new Set(Object.keys(pkg.dependencies || {})),
    devDeps: new Set(Object.keys(pkg.devDependencies || {})),
  };
}

function parse(ctx, rel) {
  if (ctx.parsed.has(rel)) return ctx.parsed.get(rel);
  let out;
  try {
    const text = fs.readFileSync(path.join(ctx.root, rel), "utf8");
    const ast = acorn.parse(text, {
      ecmaVersion: "latest", sourceType: rel.endsWith(".cjs") ? "script" : "module", locations: true, allowHashBang: true,
    });
    out = { ast, text };
  } catch (error) {
    out = { ast: null, error: String(error?.message || error) };
  }
  ctx.parsed.set(rel, out);
  return out;
}

function walkAst(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) walkAst(item, visit);
    else if (child && typeof child.type === "string") walkAst(child, visit);
  }
}

const literalOf = (node) => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};

// Every module edge in a file: {spec (null when computed), kind, node}.
function importsOf(ast) {
  const out = [];
  walkAst(ast, (node) => {
    if (node.type === "ImportDeclaration") out.push({ spec: node.source.value, kind: "static", node });
    else if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source) {
      out.push({ spec: node.source.value, kind: "reexport", node });
    } else if (node.type === "ImportExpression") out.push({ spec: literalOf(node.source), kind: "dynamic", node });
    else if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require" && node.arguments.length === 1) {
      out.push({ spec: literalOf(node.arguments[0]), kind: "require", node });
    }
  });
  return out;
}

// What a specifier names: {kind: builtin | npm | repo | outside | url, target?, pkg?}.
function resolveSpec(root, fromRel, spec) {
  if (spec.startsWith("node:") || BUILTINS.has(spec)) return { kind: "builtin" };
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const target = posix(path.relative(root, path.resolve(root, path.dirname(fromRel), spec)));
    return target.startsWith("..") || path.isAbsolute(target) ? { kind: "outside" } : { kind: "repo", target };
  }
  if (spec.startsWith("/")) {
    if (!FE_FILE_RE.test(fromRel)) return { kind: "outside" };
    const target = /^\/(?:shared|plugins)\//.test(spec) ? spec.slice(1) : `public${spec}`;
    return { kind: "repo", target: posix(path.normalize(target)) };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)) return { kind: "url" };
  const parts = spec.split("/");
  return { kind: "npm", pkg: spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0] };
}

// The names plugin-sdk.js exports ({names, star}: star when it has `export *`).
function sdkExports(ctx) {
  const { ast, error } = parse(ctx, SDK_FILE);
  const names = new Set();
  let star = false;
  if (!ast) return { names, star, error };
  for (const stmt of ast.body) {
    if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exported) names.add(nameOf(stmt.exported));
      else star = true;
    } else if (stmt.type === "ExportNamedDeclaration") {
      for (const spec of stmt.specifiers) names.add(nameOf(spec.exported));
      const decl = stmt.declaration;
      if (decl?.id) names.add(decl.id.name);
      for (const d of decl?.declarations || []) walkAst(d.id, (node) => node.type === "Identifier" && names.add(node.name));
    } else if (stmt.type === "ExportDefaultDeclaration") names.add("default");
  }
  return { names, star };
}

// (d) Every `export {…} from "./x.js"` in plugin-sdk.js names what x.js exports
// (its own declarations, `export {…}` and `export {…} from`, followed through
// `export * from` to a bounded depth). Problems, as strings.
function moduleExports(ctx, rel, depth = 0) {
  const { ast, error } = parse(ctx, rel);
  const names = new Set();
  if (!ast) return { names, error };
  for (const stmt of ast.body) {
    if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exported) names.add(nameOf(stmt.exported));
      else if (depth < 4 && typeof stmt.source?.value === "string" && stmt.source.value.startsWith(".")) {
        const inner = moduleExports(ctx, path.posix.normalize(path.posix.join(path.posix.dirname(rel), stmt.source.value)), depth + 1);
        for (const name of inner.names) if (name !== "default") names.add(name);
      }
    } else if (stmt.type === "ExportNamedDeclaration") {
      for (const spec of stmt.specifiers) names.add(nameOf(spec.exported));
      const decl = stmt.declaration;
      if (decl?.id) names.add(decl.id.name);
      for (const d of decl?.declarations || []) walkAst(d.id, (node) => node.type === "Identifier" && names.add(node.name));
    } else if (stmt.type === "ExportDefaultDeclaration") names.add("default");
  }
  return { names };
}

function sdkResolveProblems(ctx) {
  const { ast } = parse(ctx, SDK_FILE);
  const out = [];
  if (!ast) return out;
  for (const stmt of ast.body) {
    if (stmt.type !== "ExportNamedDeclaration" || typeof stmt.source?.value !== "string") continue;
    const spec = stmt.source.value;
    if (!spec.startsWith("./")) continue;
    const target = path.posix.normalize(spec);
    const at = `${SDK_FILE}:${stmt.loc.start.line}`;
    if (!fs.existsSync(path.join(ctx.root, target))) {
      out.push(`${at} re-exports from ${spec}, which does not exist`);
      continue;
    }
    const { names, error } = moduleExports(ctx, target);
    if (error) {
      out.push(`${at} re-exports from ${spec}, which does not parse (${error})`);
      continue;
    }
    for (const s of stmt.specifiers) {
      const local = nameOf(s.local);
      if (!names.has(local)) out.push(`${at} re-exports ${local} from ${spec}, which does not export it (a link error in every plugin that imports the SDK)`);
    }
  }
  return out;
}

// --- (a) to (d): what plugins import ------------------------------------------

function pluginPlace(rel) {
  const m = /^plugins\/([^/]+)\/(.+)$/.exec(rel);
  if (!m) return { id: null, area: rel === "plugins/index.js" ? "index" : "other" };
  const area = m[2] === "manifest.js" ? "manifest" : PLUGIN_AREAS.includes(m[2].split("/")[0]) && m[2].includes("/") ? m[2].split("/")[0] : "other";
  return { id: m[1], area };
}

function pluginProblems(ctx) {
  const out = { location: [], pluginImports: [], manifestLight: [], sdkNames: [], parse: [] };
  const sdk = sdkExports(ctx);
  for (const rel of pluginFiles(ctx.root)) {
    const { id, area } = pluginPlace(rel);
    if (area === "index") continue;
    if (area === "other") {
      out.location.push(id
        ? `${rel}: a plugin's JS lives in manifest.js, server/, client/ or probes/ (the source globs)`
        : `${rel}: plugins/ holds plugin dirs and the generated index.js only`);
      continue;
    }
    const { ast, error } = parse(ctx, rel);
    if (!ast) {
      out.parse.push(`${rel}: does not parse (${error})`);
      continue;
    }
    const own = `plugins/${id}/`;
    for (const edge of importsOf(ast)) {
      const at = `${rel}:${edge.node.loc.start.line}`;
      if (edge.spec === null) {
        if (area === "server" || area === "manifest") out.pluginImports.push(`${at} a computed import() (name the module literally)`);
        continue;
      }
      const r = resolveSpec(ctx.root, rel, edge.spec);
      const bad = (why) => out.pluginImports.push(`${at} imports ${JSON.stringify(edge.spec)}: ${why}`);
      if (r.kind === "builtin") continue;
      if (r.kind === "url" || r.kind === "outside") {
        bad("a plugin imports its own dir, shared/, plugin-sdk.js, built-ins and npm only");
        continue;
      }
      if (r.kind === "npm") {
        if (area === "manifest") continue; // (c) reports it
        const listed = ctx.deps.has(r.pkg) || (area === "probes" && (ctx.devDeps.has(r.pkg)
          || fs.existsSync(path.join(ctx.root, "node_modules", r.pkg, "package.json"))));
        if (!listed) bad(`${r.pkg} is not in package.json's ${area === "probes" ? "dependencies or devDependencies" : "dependencies"}`);
        continue;
      }
      const t = r.target;
      if (t === SDK_FILE) {
        if (area === "client") bad("plugin-sdk.js is the server-side SDK (it loads config.js); a browser module cannot");
        else if (edge.kind === "dynamic" || edge.kind === "require") bad("import plugin-sdk.js statically, so its names are checked");
        else sdkNameProblems(edge.node, ast, sdk, at, out.sdkNames);
        continue;
      }
      // A client's "own dir" is its client/** (the /plugins mount serves only
      // that and the styles file: probe-fe-layering rule (j)).
      if (t.startsWith(area === "client" ? `${own}client/` : own) || t.startsWith("shared/")) continue;
      if (area === "client" && t.startsWith(own)) {
        bad(`${t} is its own dir outside client/: the /plugins mount never serves it to the browser (probe-fe-layering rule (j))`);
        continue;
      }
      if (area === "probes" && PROBE_EXTRAS.some((re) => re.test(t))) continue;
      if (area === "probes" && ctx.entries?.entries.get(t) === id) continue;
      if (area === "client" && clientCoreAllowed(edge.spec, t)) continue;
      if (area === "client" && t.startsWith("public/js/") && legacyImportAllowed(ctx.legacyImports, rel, edge.spec)) continue;
      if (t === "plugins/index.js") bad("plugins/index.js is the core's (server.js hands it to the host)");
      else if (t.startsWith("plugins/")) bad(`another plugin's module (${t}): plugins reach each other through the host`);
      else if (area === "client") bad(`${t} is core (a plugin's client imports its own dir, shared/, /js/core/**, /js/widgets/{frame,chip}.js and its ${LEGACY_IMPORTS_FILE} entries, by absolute URL: probe-fe-layering rule (j))`);
      else bad(`${t} is core: import it through plugin-sdk.js (add the name there first)`);
    }
  }
  out.manifestLight = manifestLightProblems(ctx);
  return out;
}

// (b) The core FE modules any client may import (probe-fe-layering rule (j)
// holds the full rule): /js/core/** and /js/widgets/{frame,chip}.js, each by
// its absolute URL (the shell's own module instance). Beyond them, a client
// imports only its fe-legacy-imports.json budget (legacyImportAllowed).
function clientCoreAllowed(spec, target) {
  if (!spec.startsWith("/")) return false;
  if (spec.startsWith("/js/core/") && target.startsWith("public/js/core/")) return true;
  return spec === "/js/widgets/frame.js" || spec === "/js/widgets/chip.js";
}

// (d) The names one plugin-sdk.js import or re-export uses.
function sdkNameProblems(node, ast, sdk, at, out) {
  if (sdk.error) {
    out.push(`${at} imports plugin-sdk.js, which does not parse (${sdk.error})`);
    return;
  }
  const missing = (name) => !sdk.star && !sdk.names.has(name);
  const need = (name) => {
    if (missing(name)) out.push(`${at} plugin-sdk.js does not export ${name}: add it there first (a move changes a path, never a name)`);
  };
  if (node.type === "ExportAllDeclaration") return;
  for (const spec of node.specifiers || []) {
    if (spec.type === "ImportSpecifier") need(nameOf(spec.imported));
    else if (spec.type === "ImportDefaultSpecifier") need("default");
    else if (spec.type === "ExportSpecifier") need(nameOf(spec.local));
    else if (spec.type === "ImportNamespaceSpecifier") {
      const ns = spec.local.name;
      walkAst(ast, (member) => {
        if (member.type !== "MemberExpression" || member.object.type !== "Identifier" || member.object.name !== ns) return;
        if (member.computed && literalOf(member.property) === null) {
          out.push(`${at} ${ns}[…]: a computed plugin-sdk.js name cannot be checked`);
        } else need(member.computed ? literalOf(member.property) : member.property.name);
      });
    }
  }
}

// (c) A manifest's own-dir import closure: no plugin-sdk.js, no npm.
function manifestLightProblems(ctx) {
  const out = [];
  for (const rel of pluginFiles(ctx.root).filter((file) => pluginPlace(file).area === "manifest")) {
    const own = rel.slice(0, -"manifest.js".length);
    const seen = new Set();
    const queue = [{ file: rel, via: [] }];
    while (queue.length) {
      const { file, via } = queue.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      const { ast } = parse(ctx, file);
      if (!ast) continue;
      for (const edge of importsOf(ast)) {
        if (edge.spec === null) continue;
        const r = resolveSpec(ctx.root, file, edge.spec);
        const chain = [...via, `${file}:${edge.node.loc.start.line}`].join(" -> ");
        if (r.kind === "npm") out.push(`${rel}: ${chain} imports the npm package ${r.pkg}: a manifest stays light (every tool imports it)`);
        else if (r.kind === "repo" && r.target === SDK_FILE) out.push(`${rel}: ${chain} imports plugin-sdk.js: a manifest stays light (it would load config.js in every tool)`);
        else if (r.kind === "repo" && r.target.startsWith(own) && JS_RE.test(r.target)) queue.push({ file: r.target, via: [...via, file] });
      }
    }
  }
  return out;
}

// --- (e) the core never imports a plugin -------------------------------------

async function coreProblems(ctx, transitional) {
  const out = { coreImports: [], transitional: [], indexImporters: [], entryImports: [], probeImports: [], parse: [] };
  const { entries, problems } = ctx.entries;
  out.parse.push(...problems);
  const used = new Set();
  for (const rel of coreFiles(ctx.root)) {
    let text;
    try {
      text = fs.readFileSync(path.join(ctx.root, rel), "utf8");
    } catch {
      continue;
    }
    if (!text.includes("plugins")) continue;
    const { ast, error } = parse(ctx, rel);
    if (!ast) {
      out.parse.push(`${rel}: does not parse (${error})`);
      continue;
    }
    for (const edge of importsOf(ast)) {
      if (edge.spec === null) continue;
      const r = resolveSpec(ctx.root, rel, edge.spec);
      if (r.kind !== "repo" || !r.target.startsWith("plugins/")) continue;
      const at = `${rel}:${edge.node.loc.start.line}`;
      if (r.target === "plugins/index.js" && INDEX_IMPORTERS.includes(rel)) {
        out.indexImporters.push(rel);
        continue;
      }
      if (entries.has(rel) && r.target.startsWith(`plugins/${entries.get(rel)}/`)) {
        out.entryImports.push(`${rel} -> ${r.target}`);
        continue;
      }
      if (SPANNING_PROBE_RE.test(rel) && PLUGIN_SERVER_RE.test(r.target)) {
        out.probeImports.push(`${rel} -> ${r.target}`);
        continue;
      }
      const allowed = transitional.findIndex((entry) => transitionalMatch(entry, rel, r.target));
      if (allowed >= 0) {
        used.add(allowed);
        continue;
      }
      out.coreImports.push(r.target === "plugins/index.js"
        ? `${at} imports plugins/index.js: only ${INDEX_IMPORTERS.join(" and ")} do`
        : `${at} imports ${r.target}: the core never imports a plugin (the host loads it through plugins/index.js)`);
    }
  }
  for (const [i, entry] of transitional.entries()) {
    const name = `TRANSITIONAL_CORE_IMPORTS ${entry.from} -> ${entry.to}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.since || "") || !entry.until || !entry.why) out.transitional.push(`${name}: needs since (a date), until and why`);
    if (!used.has(i)) out.transitional.push(`${name}: no such import any more: delete the entry`);
  }
  return out;
}

// --- (f) nothing at load ---------------------------------------------------------

function moduleInfo(ctx, rel) {
  if (ctx.modules.has(rel)) return ctx.modules.get(rel);
  const { ast } = parse(ctx, rel);
  let info = null;
  if (ast) {
    info = { rel, ast, imports: new Map(), functions: new Map(), classes: new Map(), declared: new Set(), exportsLocal: new Map(), aliases: new Map() };
    const declare = (decl, exported) => {
      if (!decl) return;
      if (decl.type === "FunctionDeclaration" && decl.id) {
        info.functions.set(decl.id.name, decl);
        info.declared.add(decl.id.name);
        if (exported) info.exportsLocal.set(decl.id.name, decl.id.name);
      } else if (decl.type === "ClassDeclaration" && decl.id) {
        info.classes.set(decl.id.name, decl);
        info.declared.add(decl.id.name);
        if (exported) info.exportsLocal.set(decl.id.name, decl.id.name);
      } else if (decl.type === "VariableDeclaration") {
        for (const d of decl.declarations) {
          walkAst(d.id, (node) => node.type === "Identifier" && info.declared.add(node.name));
          if (d.id.type !== "Identifier") continue;
          if (FUNCTION_TYPES.has(d.init?.type)) info.functions.set(d.id.name, d.init);
          if (d.init?.type === "ClassExpression") info.classes.set(d.id.name, d.init);
          if (exported) info.exportsLocal.set(d.id.name, d.id.name);
        }
      }
    };
    for (const stmt of ast.body) {
      if (stmt.type === "ImportDeclaration") {
        const r = resolveSpec(ctx.root, rel, stmt.source.value);
        for (const spec of stmt.specifiers) {
          const imported = spec.type === "ImportSpecifier" ? nameOf(spec.imported) : spec.type === "ImportDefaultSpecifier" ? "default" : "*";
          info.imports.set(spec.local.name, { source: stmt.source.value, imported, target: r.kind === "repo" ? r.target : null });
        }
      } else if (stmt.type === "ExportNamedDeclaration") {
        if (!stmt.source) for (const spec of stmt.specifiers) info.exportsLocal.set(nameOf(spec.exported), nameOf(spec.local));
        declare(stmt.declaration, true);
      } else if (stmt.type === "ExportDefaultDeclaration") {
        const decl = stmt.declaration;
        if (FUNCTION_TYPES.has(decl.type)) {
          info.functions.set(decl.id?.name || "*default*", decl);
          info.exportsLocal.set("default", decl.id?.name || "*default*");
        } else if (decl.type === "Identifier") info.exportsLocal.set("default", decl.name);
      } else declare(stmt, false);
    }
    // `const w = fs.writeFileSync`, `const { spawn: run } = cp`: the alias is the name.
    for (const stmt of ast.body) {
      const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
      if (decl?.type !== "VariableDeclaration") continue;
      for (const d of decl.declarations) {
        if (d.id.type === "Identifier" && d.init) {
          const label = d.init.type === "Identifier" ? identifierLabel(info, d.init.name) : memberLabel(info, d.init);
          if (label) info.aliases.set(d.id.name, label);
        } else if (d.id.type === "ObjectPattern" && d.init?.type === "Identifier") {
          const imp = info.imports.get(d.init.name);
          if (!imp || !isNamespaceLike(imp)) continue;
          for (const prop of d.id.properties) {
            if (prop.type !== "Property" || prop.computed || prop.value.type !== "Identifier") continue;
            const label = importedLabel(imp, nameOf(prop.key));
            if (label) info.aliases.set(prop.value.name, label);
          }
        }
      }
    }
  }
  ctx.modules.set(rel, info);
  return info;
}

const isNamespaceLike = (imp) => imp.imported === "*" || imp.imported === "default"
  || (FS_MODULES.has(imp.source) && imp.imported === "promises");

function importedLabel(imp, name) {
  if (FS_MODULES.has(imp.source) && FS_WRITES.has(name)) return `node:fs ${name}`;
  if (CHILD_MODULES.has(imp.source) && SPAWN_NAMES.has(name)) return `child_process ${name}`;
  if (TIMER_MODULES.has(imp.source) && TIMER_NAMES.has(name)) return `timers ${name}`;
  if (imp.target === SDK_FILE && SDK_SIDE_EFFECTS.has(name)) return `plugin-sdk ${name}`;
  return null;
}

function identifierLabel(info, name) {
  const imp = info.imports.get(name);
  if (imp) return isNamespaceLike(imp) ? null : importedLabel(imp, imp.imported);
  if (info.aliases.has(name)) return info.aliases.get(name);
  if (TIMER_NAMES.has(name) && !info.declared.has(name)) return `timer ${name}`;
  return null;
}

function memberLabel(info, node) {
  if (node?.type !== "MemberExpression" || node.computed) return null;
  const prop = node.property.name;
  const obj = node.object;
  if (obj.type === "Identifier") {
    if ((obj.name === "globalThis" || obj.name === "global") && TIMER_NAMES.has(prop) && !info.declared.has(obj.name)) {
      return `timer ${obj.name}.${prop}`;
    }
    const imp = info.imports.get(obj.name);
    if (imp && isNamespaceLike(imp)) return importedLabel(imp, prop);
  }
  if (obj.type === "MemberExpression" && !obj.computed && obj.property.name === "promises" && obj.object.type === "Identifier") {
    const imp = info.imports.get(obj.object.name);
    if (imp && FS_MODULES.has(imp.source) && FS_WRITES.has(prop)) return `node:fs promises.${prop}`;
  }
  return null;
}

function callLabel(info, call) {
  const callee = call.callee;
  if (callee.type === "Identifier") return identifierLabel(info, callee.name);
  if (callee.type === "MemberExpression" && !callee.computed && callee.property.name === "listen") return ".listen(";
  return memberLabel(info, callee);
}

function newLabel(info, node) {
  const c = node.callee;
  let imp = null;
  let name = null;
  if (c.type === "Identifier") {
    imp = info.imports.get(c.name);
    name = imp?.imported;
  } else if (c.type === "MemberExpression" && !c.computed && c.object.type === "Identifier") {
    imp = info.imports.get(c.object.name);
    name = c.property.name;
    if (imp && !isNamespaceLike(imp)) imp = imp.source === "ws" && imp.imported === "WebSocket" && name === "Server" ? imp : null;
  }
  if (!imp) return null;
  if (WORKER_MODULES.has(imp.source) && name === "Worker") return "worker_threads Worker";
  if (imp.source === "ws" && (name === "WebSocketServer" || name === "Server")) {
    const opts = node.arguments[0];
    const listens = opts?.type === "ObjectExpression" && opts.properties.some((p) => p.type === "Property" && ["port", "server"].includes(nameOf(p.key)));
    if (listens) return "a ws server on a port or server";
  }
  return null;
}

function record(state, info, node, label, via) {
  state.found.push(`${info.rel}:${node.loc.start.line} ${label} at load${via.length ? ` (via ${via.join(" -> ")})` : ""}`);
}

function runFunction(state, info, fn, via) {
  const key = `${info.rel}:${fn.start}`;
  if (state.visited.has(key)) return;
  state.visited.add(key);
  if (fn.body.type === "BlockStatement") for (const stmt of fn.body.body) execWalk(state, info, stmt, via);
  else execWalk(state, info, fn.body, via);
}

// A local or own-dir function a call at load runs.
function runCalled(state, info, name, via, member = null) {
  if (!member) {
    const fn = info.functions.get(name);
    if (fn) return runFunction(state, info, fn, [...via, `${name}()`]);
  }
  const imp = info.imports.get(member ?? name);
  if (!imp?.target || !imp.target.startsWith(state.ownDir) || !JS_RE.test(imp.target)) return undefined;
  const exported = member ? name : imp.imported;
  if (member ? imp.imported !== "*" : imp.imported === "*") return undefined;
  const target = moduleInfo(state.ctx, imp.target);
  const local = target?.exportsLocal.get(exported);
  const fn = local && target.functions.get(local);
  if (fn) runFunction(state, target, fn, [...via, `${exported}() in ${imp.target}`]);
  return undefined;
}

function runClassStatic(state, info, cls, via) {
  if (cls.superClass) execWalk(state, info, cls.superClass, via);
  for (const element of cls.body.body) {
    if (element.computed) execWalk(state, info, element.key, via);
    if (element.type === "StaticBlock") for (const stmt of element.body) execWalk(state, info, stmt, via);
    else if (element.type === "PropertyDefinition" && element.static && element.value) execWalk(state, info, element.value, via);
  }
}

function runClassInstance(state, info, cls, via) {
  const key = `${info.rel}:new:${cls.start}`;
  if (state.visited.has(key)) return;
  state.visited.add(key);
  for (const element of cls.body.body) {
    if (element.type === "MethodDefinition" && element.kind === "constructor") runFunction(state, info, element.value, via);
    else if (element.type === "PropertyDefinition" && !element.static && element.value) execWalk(state, info, element.value, via);
  }
}

// Walks what runs when the module loads: never into a function body nobody calls.
function execWalk(state, info, node, via) {
  if (!node || typeof node.type !== "string" || FUNCTION_TYPES.has(node.type)) return;
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
    runClassStatic(state, info, node, via);
    return;
  }
  if (node.type === "CallExpression") {
    const label = callLabel(info, node);
    if (label) record(state, info, node, label, via);
    const callee = node.callee;
    if (FUNCTION_TYPES.has(callee.type)) runFunction(state, info, callee, [...via, "an IIFE"]);
    else if (callee.type === "Identifier") runCalled(state, info, callee.name, via);
    else {
      if (callee.type === "MemberExpression" && !callee.computed && callee.object.type === "Identifier") {
        runCalled(state, info, callee.property.name, via, callee.object.name);
      }
      execWalk(state, info, callee, via);
    }
    const method = callee.type === "MemberExpression" && !callee.computed ? callee.property.name : null;
    const iterates = method !== null && ITERATION_METHODS.has(method);
    for (const arg of node.arguments) {
      if (FUNCTION_TYPES.has(arg.type)) {
        if (iterates) runFunction(state, info, arg, [...via, `a .${method}() callback`]);
      } else if (iterates && arg.type === "Identifier") runCalled(state, info, arg.name, via);
      else execWalk(state, info, arg, via);
    }
    return;
  }
  if (node.type === "NewExpression") {
    const label = newLabel(info, node);
    if (label) record(state, info, node, label, via);
    const c = node.callee;
    if (c.type === "Identifier" && info.classes.has(c.name)) runClassInstance(state, info, info.classes.get(c.name), [...via, `new ${c.name}()`]);
    if (c.type === "Identifier" && c.name === "Promise" && FUNCTION_TYPES.has(node.arguments[0]?.type)) {
      runFunction(state, info, node.arguments[0], [...via, "a Promise executor"]);
    }
    for (const arg of node.arguments) execWalk(state, info, arg, via);
    return;
  }
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) execWalk(state, info, item, via);
    else if (child && typeof child.type === "string") execWalk(state, info, child, via);
  }
}

function topLevelProblems(ctx) {
  const out = [];
  for (const rel of pluginFiles(ctx.root)) {
    const { id, area } = pluginPlace(rel);
    if (area !== "server" && area !== "manifest") continue;
    const info = moduleInfo(ctx, rel);
    if (!info) continue;
    const state = { ctx, ownDir: `plugins/${id}/`, visited: new Set(), found: out };
    for (const stmt of info.ast.body) {
      if (stmt.type === "ImportDeclaration") continue;
      if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") execWalk(state, info, stmt.declaration, []);
      else execWalk(state, info, stmt, []);
    }
  }
  return out;
}

// The checkout's TRANSITIONAL_CORE_IMPORTS apply to the checkout only; a fixture
// tree passes its own list (none by default).
async function analyze(root, { transitional = root === ROOT ? TRANSITIONAL_CORE_IMPORTS : [] } = {}) {
  const ctx = makeContext(root);
  ctx.legacyImports = readLegacyImports(ctx.root);
  // Root file -> the plugin listing it in `entries`: (b) lets that plugin's
  // probes import it, (e) lets it import that plugin.
  const manifests = pluginFiles(ctx.root).filter((file) => pluginPlace(file).area === "manifest");
  ctx.entries = await manifestEntries(ctx.root, manifests, (rel) => parse(ctx, rel).ast);
  const plugins = pluginProblems(ctx);
  const core = await coreProblems(ctx, transitional);
  return {
    ...plugins,
    ...core,
    parse: [...plugins.parse, ...core.parse],
    topLevel: topLevelProblems(ctx),
    sdkResolves: sdkResolveProblems(ctx),
    sdk: sdkExports(ctx),
  };
}
const RULES = ["location", "pluginImports", "manifestLight", "sdkNames", "sdkResolves", "coreImports", "transitional", "topLevel", "parse"];

// =============================================================================
// This checkout.
// =============================================================================
{
  const found = await analyze(ROOT);
  const ids = [...new Set(pluginFiles(ROOT).map((file) => pluginPlace(file).id).filter(Boolean))];
  for (const rule of RULES) {
    check(`this checkout (${ids.length ? ids.join(", ") : "no plugins yet"}): ${rule} rule holds`, found[rule].length === 0, found[rule].join("; "));
  }
  check("this checkout: the core scan sees server.js import plugins/index.js (so the core rule bites)",
    found.indexImporters.includes("server.js"), JSON.stringify(found.indexImporters));
  check("this checkout: plugin-sdk.js parses and its names are listed (writeAtomicJson, fetchResilient, childEnv)",
    !found.sdk.error && !found.sdk.star && ["writeAtomicJson", "fetchResilient", "childEnv"].every((name) => found.sdk.names.has(name)),
    found.sdk.error || [...found.sdk.names].join(", "));
  check("this checkout: TRANSITIONAL_CORE_IMPORTS is empty (3.25: the core imports a plugin only through plugins/index.js or its entries)",
    TRANSITIONAL_CORE_IMPORTS.length === 0,
    TRANSITIONAL_CORE_IMPORTS.map((e) => `${e.from} -> ${e.to} (since ${e.since}, until ${e.until})`).join(", "));
}

// =============================================================================
// Fixture trees.
// =============================================================================
const TMP = tmpDir("plugin-layering", { reap: true });
let treeCount = 0;

const BETA_MANIFEST = {
  id: "acme-beta", title: "Acme Beta", platforms: ["darwin", "linux"], order: 5, defaultEnabled: false,
  settingsKey: "integrations.acmeBeta.enabled", entries: ["acme-beta-entry.js"],
};
const ALPHA_SERVER = [
  'import fs from "node:fs";',
  'import path from "node:path";',
  'import express from "express";',
  'import { writeAtomicJson } from "../../../plugin-sdk.js";',
  'import * as sdk from "../../../plugin-sdk.js";',
  'import { MODEL } from "../../../shared/acme-model.js";',
  'import { STORE_NAME } from "./constants.js";',
  'import { startPolling } from "./poll.js";',
  "",
  "const router = express.Router();",
  "const handlers = new Map([[\"a\", 1]]);",
  "const doubled = [1, 2].map((n) => n * 2);",
  "let timer = null;",
  "class Store {",
  "  static NAME = STORE_NAME;",
  "  save(file) {",
  "    writeAtomicJson(file, {});",
  "  }",
  "}",
  "",
  "export function register(ctx) {",
  "  const file = path.join(ctx.stateDir, Store.NAME);",
  "  writeAtomicJson(file, { model: MODEL, doubled, size: handlers.size });",
  "  fs.writeFileSync(`${file}.log`, \"\");",
  "  timer = setInterval(() => sdk.fetchResilient, 1000);",
  "  startPolling();",
  "  new Store().save(file);",
  "  return router;",
  "}",
  "",
  "export function stop() {",
  "  clearInterval(timer);",
  "}",
  "",
].join("\n");
const GOOD = Object.freeze({
  "package.json": JSON.stringify({ name: "acme-fixture", dependencies: { express: "1", ws: "1" }, devDependencies: { "acme-devtool": "1" } }),
  "plugin-sdk.js": [
    "// The fixture SDK.",
    'export { chmodPrivate, writeAtomicJson } from "./atomic-json.js";',
    'export { fetchResilient } from "./http-resilient.js";',
    "export const SDK_VERSION = 1;",
    "",
  ].join("\n"),
  "atomic-json.js": "export function writeAtomicJson() {}\nexport function chmodPrivate() {}\n",
  "http-resilient.js": "export function fetchResilient() {}\n",
  "plugin-host.js": "export function createPluginHost(plugins) {\n  return plugins;\n}\n",
  "server.js": 'import { createPluginHost } from "./plugin-host.js";\nimport { PLUGINS } from "./plugins/index.js";\n\ncreatePluginHost(PLUGINS);\n',
  "acme-beta-entry.js": 'import { run } from "./plugins/acme-beta/server/entry-impl.js";\n\nrun();\n',
  "shared/acme-model.js": "export const MODEL = 1;\n",
  "public/js/app.js": 'import { MODEL } from "../../shared/acme-model.js";\n\nexport const APP = MODEL;\n',
  "scripts/probe-lib.mjs": "export function check() {}\n",
  "scripts/fixtures/acme/data.mjs": "export const DATA = 1;\n",
  "scripts/acme-tool.mjs": "// Reads plugins/ by path only (fs), never imports it.\nexport const TOOL = 1;\n",
  "plugins/index.js": "export const PLUGINS = Object.freeze([]);\n",
  "plugins/acme-alpha/manifest.js": [
    'import { ALPHA_ID } from "./server/constants.js";',
    "",
    "export default {",
    '  id: ALPHA_ID, title: "Acme Alpha", platforms: ["darwin", "linux"], order: 10, defaultEnabled: false,',
    '  settingsKey: "integrations.acmeAlpha.enabled",',
    "};",
    "",
  ].join("\n"),
  "plugins/acme-alpha/server/constants.js": 'export const ALPHA_ID = "acme-alpha";\nexport const STORE_NAME = "acme-alpha.json";\n',
  "plugins/acme-alpha/server/index.js": ALPHA_SERVER,
  "plugins/acme-alpha/server/poll.js": 'import { spawn } from "node:child_process";\n\nexport function startPolling() {\n  return spawn("true", []);\n}\n',
  "plugins/acme-alpha/server/sockets.cjs": 'const { WebSocketServer } = require("ws");\n\nmodule.exports = { WebSocketServer };\n',
  "plugins/acme-alpha/client/index.js": [
    'import { MODEL } from "/shared/acme-model.js";',
    'import { helper } from "./helper.js";',
    'import { other } from "/plugins/acme-alpha/client/other.js";',
    "",
    "export function activate() {",
    "  return helper(MODEL) + other;",
    "}",
    "",
  ].join("\n"),
  "plugins/acme-alpha/client/helper.js": "export function helper(value) {\n  return value;\n}\n",
  "plugins/acme-alpha/client/other.js": "export const other = 1;\n",
  "plugins/acme-alpha/probes/probe-acme-alpha.mjs": [
    'import fs from "node:fs";',
    'import devtool from "acme-devtool";',
    'import { writeAtomicJson } from "../../../plugin-sdk.js";',
    'import { check } from "../../../scripts/probe-lib.mjs";',
    'import { DATA } from "../../../scripts/fixtures/acme/data.mjs";',
    'import { MODEL } from "../../../shared/acme-model.js";',
    "",
    "check(\"fixture\", Boolean(fs && devtool && writeAtomicJson && DATA && MODEL));",
    "",
  ].join("\n"),
  "plugins/acme-beta/manifest.js": `export default ${JSON.stringify(BETA_MANIFEST, null, 2)};\n`,
  "plugins/acme-beta/server/index.js": "export function register() {}\n",
  "plugins/acme-beta/server/entry-impl.js": "export function run() {\n  return 1;\n}\n",
});

function makeTree(change = {}) {
  treeCount += 1;
  const root = path.join(TMP, `tree-${treeCount}`);
  for (const [file, text] of Object.entries({ ...GOOD, ...change })) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

{
  const found = await analyze(makeTree());
  for (const rule of RULES) check(`good fixture: ${rule} rule holds`, found[rule].length === 0, found[rule].join("; "));
  check("good fixture: server.js imports plugins/index.js and the entry imports its own plugin (both allowed, both seen)",
    found.indexImporters.join() === "server.js" && found.entryImports.join() === "acme-beta-entry.js -> plugins/acme-beta/server/entry-impl.js",
    JSON.stringify({ index: found.indexImporters, entries: found.entryImports }));
}

async function expectRule(name, rule, change, pattern, options) {
  const found = await analyze(makeTree(change), options);
  check(`mutation: ${name}`, found[rule].some((problem) => pattern.test(problem)), found[rule].join("; ") || "(no problem found)");
}
const alphaServer = (extra, { head = "", body = "" } = {}) => ({
  "plugins/acme-alpha/server/index.js": `${head}${ALPHA_SERVER.replace("let timer = null;", `let timer = null;\n${extra}`)}${body}`,
});

// (a)
await expectRule("(a) plugin JS outside manifest/server/client/probes fails", "location",
  { "plugins/acme-alpha/lib/util.js": "export const U = 1;\n" }, /plugins\/acme-alpha\/lib\/util\.js: a plugin's JS lives in/);
await expectRule("(a) a loose JS file under plugins/ fails", "location",
  { "plugins/helpers.js": "export const H = 1;\n" }, /plugins\/helpers\.js: plugins\/ holds plugin dirs/);
// (b)
await expectRule("(b) a plugin importing another plugin's module fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'export { run } from "../../acme-beta/server/entry-impl.js";\n' },
  /server\/extra\.js:1 imports "\.\.\/\.\.\/acme-beta\/server\/entry-impl\.js": another plugin's module/);
await expectRule("(b) a plugin importing a core module by path fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'import { writeAtomicJson } from "../../../atomic-json.js";\n\nexport { writeAtomicJson };\n' },
  /imports "\.\.\/\.\.\/\.\.\/atomic-json\.js": atomic-json\.js is core: import it through plugin-sdk\.js/);
await expectRule("(b) a plugin importing plugins/index.js fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'import { PLUGINS } from "../../index.js";\n\nexport { PLUGINS };\n' },
  /plugins\/index\.js is the core's/);
await expectRule("(b) a server module importing an npm package package.json does not list fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'import pad from "acme-left-pad";\n\nexport { pad };\n' },
  /acme-left-pad is not in package\.json's dependencies$/);
await expectRule("(b) a server module importing a devDependency fails (a probe may)", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'import devtool from "acme-devtool";\n\nexport { devtool };\n' },
  /server\/extra\.js:1 imports "acme-devtool": acme-devtool is not in package\.json's dependencies$/);
await expectRule("(b) a server module importing scripts/probe-lib.mjs fails (a probe may)", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'import { check } from "../../../scripts/probe-lib.mjs";\n\nexport { check };\n' },
  /scripts\/probe-lib\.mjs is core/);
await expectRule("(b) a client module importing plugin-sdk.js fails", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import { SDK_VERSION } from "../../../plugin-sdk.js";\n\nexport { SDK_VERSION };\n' },
  /client\/extra\.js:1 imports "\.\.\/\.\.\/\.\.\/plugin-sdk\.js": plugin-sdk\.js is the server-side SDK/);
await expectRule("(b) a client module importing a core FE module by URL fails", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import { APP } from "/js/app.js";\n\nexport { APP };\n' },
  /imports "\/js\/app\.js": public\/js\/app\.js is core/);
await expectRule("(b) a client module importing a core FE module outside rule (j)'s allow-list fails", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import { S } from "/js/widgets/slack.js";\n\nexport { S };\n' },
  /imports "\/js\/widgets\/slack\.js": public\/js\/widgets\/slack\.js is core/);
await expectRule("(b) a client reaching /js/core/ by a relative path fails (rule (j): absolute URLs only)", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import { pluginHost } from "../../../public/js/core/plugin-host.js";\n\nexport { pluginHost };\n' },
  /imports "\.\.\/\.\.\/\.\.\/public\/js\/core\/plugin-host\.js": public\/js\/core\/plugin-host\.js is core/);
await expectRule("(b) a client module importing its own server/** or manifest.js fails (never served)", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import manifest from "../manifest.js";\n\nexport { manifest };\n' },
  /client\/extra\.js:1 imports "\.\.\/manifest\.js": plugins\/acme-alpha\/manifest\.js is its own dir outside client\//);
await expectRule("(b) keyboard.js is never a client's import", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import { K } from "/js/keyboard.js";\n\nexport { K };\n' },
  /imports "\/js\/keyboard\.js": public\/js\/keyboard\.js is core/);
{
  const allowed = await analyze(makeTree({
    [LEGACY_IMPORTS_FILE]: JSON.stringify({ plugins: { "acme-alpha": ["/js/linear-plan.js"] } }),
    "plugins/acme-alpha/client/extra.js": [
      'import { pluginHost } from "/js/core/plugin-host.js";',
      'import { createChip } from "/js/widgets/chip.js";',
      'import { registerDropdownCloser } from "/js/widgets/frame.js";',
      'import { isLinearPlanOpen } from "/js/linear-plan.js";',
      "",
      "export { pluginHost, createChip, registerDropdownCloser, isLinearPlanOpen };",
      "",
    ].join("\n"),
  }));
  check("(b) a client importing /js/core/**, /js/widgets/{frame,chip}.js and a budgeted /js/ module by URL is allowed (rule (j))",
    allowed.pluginImports.length === 0, allowed.pluginImports.join("; "));
}
{
  const budget = { [LEGACY_IMPORTS_FILE]: JSON.stringify({ plugins: { "acme-beta": ["/js/linear-plan.js"] } }) };
  const other = await analyze(makeTree({ ...budget, "plugins/acme-alpha/client/legacy/old-plan.js": 'import { isLinearPlanOpen } from "/js/linear-plan.js";\n\nexport { isLinearPlanOpen };\n' }));
  check("mutation: (b) another plugin's fe-legacy-imports.json budget does not count",
    other.pluginImports.some((problem) => /client\/legacy\/old-plan\.js:1 imports "\/js\/linear-plan\.js": public\/js\/linear-plan\.js is core/.test(problem)),
    other.pluginImports.join("; ") || "(no problem found)");
}
{
  const entryProbe = await analyze(makeTree({
    "plugins/acme-beta/probes/probe-acme-beta.mjs": 'import "../../../acme-beta-entry.js";\n',
  }));
  check("(b) a probe importing a root file its own manifest lists in `entries` is allowed",
    entryProbe.pluginImports.length === 0, entryProbe.pluginImports.join("; "));
}
await expectRule("(b) another plugin's probe importing that entry fails", "pluginImports",
  { "plugins/acme-alpha/probes/probe-acme-entry.mjs": 'import "../../../acme-beta-entry.js";\n' },
  /imports "\.\.\/\.\.\/\.\.\/acme-beta-entry\.js": acme-beta-entry\.js is core/);
await expectRule("(b) the entry's own plugin importing it from server/** fails (probes only)", "pluginImports",
  { "plugins/acme-beta/server/extra.js": 'export * from "../../../acme-beta-entry.js";\n' },
  /imports "\.\.\/\.\.\/\.\.\/acme-beta-entry\.js": acme-beta-entry\.js is core/);
await expectRule("(b) a /js/ module no budget lists fails", "pluginImports",
  { "plugins/acme-alpha/client/extra.js": 'import { isLinearPlanOpen } from "/js/linear-plan.js";\n\nexport { isLinearPlanOpen };\n' },
  /imports "\/js\/linear-plan\.js": public\/js\/linear-plan\.js is core/);
await expectRule("(b) a computed import() in a server module fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": "export function load(name) {\n  return import(`./${name}.js`);\n}\n" },
  /server\/extra\.js:2 a computed import\(\)/);
await expectRule("(b) an absolute or URL import fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'import x from "file:///acme/x.js";\n\nexport { x };\n' },
  /imports "file:\/\/\/acme\/x\.js": a plugin imports its own dir/);
// (c)
await expectRule("(c) a manifest importing plugin-sdk.js fails", "manifestLight",
  { "plugins/acme-beta/manifest.js": `import { SDK_VERSION } from "../../plugin-sdk.js";\n\nexport default ${JSON.stringify({ ...BETA_MANIFEST, order: 5 })};\nexport { SDK_VERSION };\n` },
  /plugins\/acme-beta\/manifest\.js: plugins\/acme-beta\/manifest\.js:1 imports plugin-sdk\.js: a manifest stays light/);
await expectRule("(c) a module the manifest reaches importing an npm package fails", "manifestLight",
  { "plugins/acme-alpha/server/constants.js": 'import express from "express";\n\nexport const ALPHA_ID = "acme-alpha";\nexport const STORE_NAME = "acme-alpha.json";\nexport { express };\n' },
  /plugins\/acme-alpha\/manifest\.js: plugins\/acme-alpha\/manifest\.js -> plugins\/acme-alpha\/server\/constants\.js:1 imports the npm package express/);
// (d)
await expectRule("(d) a name plugin-sdk.js does not export fails", "sdkNames",
  { "plugins/acme-alpha/server/extra.js": 'import { writeAtomicYaml } from "../../../plugin-sdk.js";\n\nexport { writeAtomicYaml };\n' },
  /plugin-sdk\.js does not export writeAtomicYaml: add it there first/);
await expectRule("(d) a namespace member plugin-sdk.js does not export fails", "sdkNames",
  alphaServer("", { body: "export const late = () => sdk.readResilientJson;\n" }), /plugin-sdk\.js does not export readResilientJson/);
await expectRule("(d) a default import of plugin-sdk.js fails", "sdkNames",
  { "plugins/acme-alpha/server/extra.js": 'import sdk from "../../../plugin-sdk.js";\n\nexport { sdk };\n' },
  /plugin-sdk\.js does not export default/);
await expectRule("(d) a re-export of a missing name fails", "sdkNames",
  { "plugins/acme-alpha/server/extra.js": 'export { createDebouncedSaver } from "../../../plugin-sdk.js";\n' },
  /plugin-sdk\.js does not export createDebouncedSaver/);
await expectRule("(d) a dynamic import of plugin-sdk.js fails", "pluginImports",
  { "plugins/acme-alpha/server/extra.js": 'export const lazy = () => import("../../../plugin-sdk.js");\n' },
  /import plugin-sdk\.js statically/);
await expectRule("(d) plugin-sdk.js re-exporting a name its core module no longer exports fails (a renamed config export)", "sdkResolves",
  { "plugin-sdk.js": `${GOOD["plugin-sdk.js"]}export { childProcessEnv } from "./config.js";\n`, "config.js": "export function childEnv() {}\n" },
  /plugin-sdk\.js:\d+ re-exports childProcessEnv from \.\/config\.js, which does not export it/);
await expectRule("(d) plugin-sdk.js re-exporting from a core module that is gone fails", "sdkResolves",
  { "plugin-sdk.js": `${GOOD["plugin-sdk.js"]}export { childEnv } from "./config/child-env.js";\n` },
  /re-exports from \.\/config\/child-env\.js, which does not exist/);
// (e)
await expectRule("(e) a core FE module importing a plugin's client fails", "coreImports",
  { "public/js/app.js": 'import { activate } from "../../plugins/acme-alpha/client/index.js";\n\nexport { activate };\n' },
  /public\/js\/app\.js:1 imports plugins\/acme-alpha\/client\/index\.js: the core never imports a plugin/);
await expectRule("(e) a core module importing a plugin by its /plugins URL fails", "coreImports",
  { "public/js/app.js": 'import { activate } from "/plugins/acme-alpha/client/index.js";\n\nexport { activate };\n' },
  /public\/js\/app\.js:1 imports plugins\/acme-alpha\/client\/index\.js/);
await expectRule("(e) a script importing plugins/index.js fails (only server.js and plugin-host.js)", "coreImports",
  { "scripts/acme-tool.mjs": 'import { PLUGINS } from "../plugins/index.js";\n\nexport const TOOL = PLUGINS;\n' },
  /scripts\/acme-tool\.mjs:1 imports plugins\/index\.js: only server\.js and plugin-host\.js do/);
await expectRule("(e) a root entry importing another plugin's dir fails", "coreImports",
  { "acme-beta-entry.js": 'import { register } from "./plugins/acme-alpha/server/index.js";\n\nregister;\n' },
  /acme-beta-entry\.js:1 imports plugins\/acme-alpha\/server\/index\.js/);
{
  // M5: a probe that spans core stays in scripts/ and imports the plugin's server/** by path.
  const spanning = {
    "scripts/probe-acme-span.mjs": [
      'import { register } from "../plugins/acme-alpha/server/index.js";',
      'import { run } from "../plugins/acme-beta/server/entry-impl.js";',
      "",
      'export const lazy = () => import("../plugins/acme-alpha/server/poll.js");',
      "export const SPAN = [register, run];",
      "",
    ].join("\n"),
  };
  const found = await analyze(makeTree(spanning));
  check("(e) a core probe (scripts/probe-*.mjs) importing plugins/<id>/server/** is allowed, static and dynamic, and seen",
    found.coreImports.length === 0 && found.probeImports.length === 3
      && found.probeImports.every((edge) => edge.startsWith("scripts/probe-acme-span.mjs -> plugins/")),
    JSON.stringify({ core: found.coreImports, probes: found.probeImports }));
}
{
  // 4.22b: a unit test of a plugin's server module imports it by path, as a spanning probe does.
  const unitTest = {
    "test/unit/acme/poll.test.mjs": 'import { register } from "../../../plugins/acme-alpha/server/index.js";\n\nexport const TEST = register;\n',
  };
  const found = await analyze(makeTree(unitTest));
  check("(e) a unit test (test/unit/**/*.test.mjs) importing plugins/<id>/server/** is allowed, and seen",
    found.coreImports.length === 0
      && JSON.stringify(found.probeImports) === JSON.stringify(["test/unit/acme/poll.test.mjs -> plugins/acme-alpha/server/index.js"]),
    JSON.stringify({ core: found.coreImports, probes: found.probeImports }));
}
await expectRule("(e) a test/unit helper (not *.test.mjs) importing plugins/<id>/server/** still fails", "coreImports",
  { "test/unit/acme/fixture.mjs": 'import { register } from "../../../plugins/acme-alpha/server/index.js";\n\nexport const FIXTURE = register;\n' },
  /test\/unit\/acme\/fixture\.mjs:1 imports plugins\/acme-alpha\/server\/index\.js: the core never imports a plugin/);
await expectRule("(e) a unit test importing a plugin's client/ file fails", "coreImports",
  { "test/unit/acme/poll.test.mjs": 'import { activate } from "../../../plugins/acme-alpha/client/index.js";\n\nexport const TEST = activate;\n' },
  /test\/unit\/acme\/poll\.test\.mjs:1 imports plugins\/acme-alpha\/client\/index\.js: the core never imports a plugin/);
await expectRule("(e) a non-probe core file importing plugins/<id>/server/** still fails", "coreImports",
  { "scripts/acme-tool.mjs": 'import { register } from "../plugins/acme-alpha/server/index.js";\n\nexport const TOOL = register;\n' },
  /scripts\/acme-tool\.mjs:1 imports plugins\/acme-alpha\/server\/index\.js: the core never imports a plugin/);
await expectRule("(e) a root module importing plugins/<id>/server/** still fails", "coreImports",
  { "acme-core.js": 'import { register } from "./plugins/acme-alpha/server/index.js";\n\nexport const CORE = register;\n' },
  /acme-core\.js:1 imports plugins\/acme-alpha\/server\/index\.js: the core never imports a plugin/);
await expectRule("(e) a core probe importing a plugin's client/ file fails", "coreImports",
  { "scripts/probe-acme-span.mjs": 'import { activate } from "../plugins/acme-alpha/client/index.js";\n\nexport const SPAN = activate;\n' },
  /scripts\/probe-acme-span\.mjs:1 imports plugins\/acme-alpha\/client\/index\.js: the core never imports a plugin/);
await expectRule("(e) a core probe importing a plugin's manifest fails", "coreImports",
  { "scripts/probe-acme-span.mjs": 'import manifest from "../plugins/acme-beta/manifest.js";\n\nexport const SPAN = manifest;\n' },
  /scripts\/probe-acme-span\.mjs:1 imports plugins\/acme-beta\/manifest\.js: the core never imports a plugin/);
await expectRule("(e) a core probe importing plugins/index.js fails", "coreImports",
  { "scripts/probe-acme-span.mjs": 'import { PLUGINS } from "../plugins/index.js";\n\nexport const SPAN = PLUGINS;\n' },
  /scripts\/probe-acme-span\.mjs:1 imports plugins\/index\.js: only server\.js and plugin-host\.js do/);
await expectRule("(e) scripts/probe-lib.mjs (the harness, not a probe) importing plugins/<id>/server/** fails", "coreImports",
  { "scripts/probe-lib.mjs": 'import { register } from "../plugins/acme-alpha/server/index.js";\n\nexport function check() {}\nexport const LIB = register;\n' },
  /scripts\/probe-lib\.mjs:1 imports plugins\/acme-alpha\/server\/index\.js: the core never imports a plugin/);
{
  const change = { "scripts/acme-tool.mjs": 'import { register } from "../plugins/acme-alpha/server/index.js";\n\nexport const TOOL = register;\n' };
  const entry = { from: "scripts/acme-tool.mjs", to: "plugins/acme-alpha/server/**", since: "2026-10-30", until: "3.20a", why: "probe fixture" };
  const allowed = await analyze(makeTree(change), { transitional: [entry] });
  check("(e) the same import on TRANSITIONAL_CORE_IMPORTS is allowed",
    allowed.coreImports.length === 0 && allowed.transitional.length === 0, [...allowed.coreImports, ...allowed.transitional].join("; "));
}
await expectRule("(e) a TRANSITIONAL_CORE_IMPORTS entry with no such import is stale", "transitional", {},
  /scripts\/acme-tool\.mjs -> plugins\/acme-alpha\/\*\*: no such import any more/,
  { transitional: [{ from: "scripts/acme-tool.mjs", to: "plugins/acme-alpha/**", since: "2026-10-30", until: "3.20a", why: "probe fixture" }] });
await expectRule("(e) a TRANSITIONAL_CORE_IMPORTS entry without a date fails", "transitional",
  { "scripts/acme-tool.mjs": 'import { register } from "../plugins/acme-alpha/server/index.js";\n\nexport const TOOL = register;\n' },
  /needs since \(a date\), until and why/, { transitional: [{ from: "scripts/acme-tool.mjs", to: "plugins/acme-alpha/**", until: "3.20a" }] });
// (f): one tree per way something runs at load.
const TOP_LEVEL = [
  ["a node:fs write", 'fs.writeFileSync("/tmp/acme", "");', /index\.js:\d+ node:fs writeFileSync at load$/],
  ["a named node:fs import", "", /index\.js:\d+ node:fs mkdirSync at load$/,
    { head: 'import { mkdirSync } from "node:fs";\n', body: 'mkdirSync("/tmp/acme-dir");\n' }],
  ["an fs.promises write", 'await fs.promises.writeFile("/tmp/acme", "");', /node:fs promises\.writeFile at load/],
  ["a spawn", "", /child_process spawn at load$/, { head: 'import { spawn } from "node:child_process";\n', body: 'spawn("true");\n' }],
  ["a listen", "", /\.listen\( at load$/, { head: 'import http from "node:http";\n', body: "http.createServer().listen(0);\n" }],
  ["a global timer", "timer = setInterval(() => {}, 1000);", /timer setInterval at load$/],
  ["globalThis.setTimeout", "globalThis.setTimeout(() => {}, 10);", /timer globalThis\.setTimeout at load$/],
  ["a node:timers/promises timer", "", /timers setTimeout at load$/,
    { head: 'import { setTimeout as later } from "node:timers/promises";\n', body: "await later(1);\n" }],
  ["an IIFE", '(() => {\n  fs.mkdirSync("/tmp/acme");\n})();', /node:fs mkdirSync at load \(via an IIFE\)$/],
  ["a local function called at load", 'function boot() {\n  fs.rmSync("/tmp/acme");\n}\nboot();', /node:fs rmSync at load \(via boot\(\)\)$/],
  ["an own-dir function called at load", "startPolling();", /server\/poll\.js:\d+ child_process spawn at load \(via startPolling\(\) in plugins\/acme-alpha\/server\/poll\.js\)$/],
  ["a class static block", 'class Boot {\n  static {\n    fs.appendFileSync("/tmp/acme", "");\n  }\n}', /node:fs appendFileSync at load$/],
  ["a top-level class constructed at load", 'class Saver {\n  constructor() {\n    fs.renameSync("/tmp/a", "/tmp/b");\n  }\n}\nconst saver = new Saver();',
    /node:fs renameSync at load \(via new Saver\(\)\)$/],
  ["a .forEach callback", '["/tmp/a"].forEach((file) => fs.unlinkSync(file));', /node:fs unlinkSync at load \(via a \.forEach\(\) callback\)$/],
  ["a Promise executor", "const ready = new Promise((resolve) => setImmediate(resolve));", /timer setImmediate at load \(via a Promise executor\)$/],
  ["an aliased write", 'const put = fs.writeFileSync;\nput("/tmp/acme", "");', /node:fs writeFileSync at load$/],
  ["a plugin-sdk write helper", 'writeAtomicJson("/tmp/acme.json", {});', /plugin-sdk writeAtomicJson at load$/],
  ["a worker thread", "", /worker_threads Worker at load$/,
    { head: 'import { Worker } from "node:worker_threads";\n', body: 'const worker = new Worker("./w.js");\n' }],
  ["a ws server on a port", "", /a ws server on a port or server at load$/,
    { head: 'import { WebSocketServer } from "ws";\n', body: "const wss = new WebSocketServer({ port: 0 });\n" }],
];
for (const [what, extra, pattern, more] of TOP_LEVEL) {
  await expectRule(`(f) ${what} at the top level of a server module fails`, "topLevel", alphaServer(extra, more), pattern);
}
await expectRule("(f) a write at the top level of a manifest fails", "topLevel",
  { "plugins/acme-beta/manifest.js": `import fs from "node:fs";\n\nfs.mkdirSync("/tmp/acme-beta");\nexport default ${JSON.stringify(BETA_MANIFEST)};\n` },
  /plugins\/acme-beta\/manifest\.js:3 node:fs mkdirSync at load$/);
{
  // The same calls inside register(), a route handler or a never-called helper are fine.
  const found = await analyze(makeTree(alphaServer([
    'router.get("/x", () => fs.writeFileSync("/tmp/acme", ""));',
    "function later() {\n  setTimeout(() => {}, 1);\n}",
    "const lazyTimer = () => setInterval(() => {}, 1);",
  ].join("\n"))));
  check("(f) the same calls in register(), a route handler or an uncalled helper are not flagged",
    found.topLevel.length === 0, found.topLevel.join("; "));
}

// eslint.config.js's plugin timer block, through the real config (no file is
// written: lintText takes the path the config matches on).
{
  const SAMPLE = [
    'import timers from "node:timers";', // 1
    'import { setTimeout as sleepFor } from "node:timers/promises";', // 2
    "export function register(ctx) {", // 3
    "  setTimeout(() => {}, 1);", // 4
    "  const every = setInterval;", // 5
    "  globalThis.setTimeout(() => {}, 1);", // 6
    '  globalThis["setInterval"](() => {}, 1);', // 7
    "  const lazy = () => import(\"node:timers\");", // 8
    "  ctx.timers.setTimeout(() => {}, 1);", // 9
    "  const { setInterval: tick } = ctx.timers;", // 10
    "  tick(() => {}, 1);", // 11
    "  return [timers, sleepFor, every, lazy];", // 12
    "}", // 13
    "",
  ].join("\n");
  const TIMER_RULES = new Set(["no-restricted-globals", "no-restricted-properties", "no-restricted-imports", "no-restricted-syntax"]);
  const eslint = new ESLint({ cwd: ROOT });
  const hits = async (rel) => {
    const [result] = await eslint.lintText(SAMPLE, { filePath: path.join(ROOT, rel) });
    return result.messages.filter((m) => TIMER_RULES.has(m.ruleId)).map((m) => m.line).sort((a, b) => a - b);
  };
  const want = [1, 2, 4, 5, 6, 7, 8];
  const entry = await hits("plugins/zz-lint-sample/server/index.js");
  const inner = await hits("plugins/zz-lint-sample/server/lib/poll.js");
  check("eslint: the plugin timer block flags a bare, globalThis. or node:timers timer in a plugin's entry and any server module (ctx.timers and a local binding pass)",
    JSON.stringify(entry) === JSON.stringify(want) && JSON.stringify(inner) === JSON.stringify(want), JSON.stringify({ entry, inner, want }));
  const client = await hits("plugins/zz-lint-sample/client/index.js");
  const probe = await hits("plugins/zz-lint-sample/probes/probe-zz-lint-sample.mjs");
  check("eslint: the plugin timer block leaves client/ and probes/ alone", client.length === 0 && probe.length === 0, JSON.stringify({ client, probe }));
}

finish("probe-plugin-layering");
