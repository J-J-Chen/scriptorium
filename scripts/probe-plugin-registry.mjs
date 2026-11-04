#!/usr/bin/env node
// probe-plugin-registry.mjs — PURE unit for the plugin registry (phase 3
// increment 3.3, docs/agents/plugins.md): the committed plugins/index.js and
// scripts/plugins-index.mjs that writes it, the manifests under plugins/,
// scripts/plugin-paths.mjs (rule (c)'s core routes), scripts/plugin-probes.mjs
// and scripts/plugin-state-dryrun.mjs. No server boots.
//
// The rules, on this checkout and on fixture trees (temp dirs, fictional acme
// ids). Each rule also runs once on a tree broken for it, so none passes
// vacuously while plugins/ is empty:
//   (a) plugins/index.js is what `node scripts/plugins-index.mjs --check` wants;
//       --write imports every manifest and server/index.js, sorted by order
//       then id, and an empty plugins/ gives an empty list;
//   (b) every manifest validates (plugin-host.js validateManifest), its id is
//       its dir name and defaultEnabled is false;
//   (c) ids are unique; one plugin's paths (routePrefixes, legacyPaths,
//       upgradePaths, streams) never cover another's; a prefix, stream or
//       upgrade path is never in a core namespace (/api/<x> of a core route,
//       a core mount, /plugins, /vendor, /shared, public/'s top level), and a
//       legacy path never covers or matches a core route;
//   (d) every literal `new URL(…, import.meta.url)` under plugins/ resolves to
//       a file (the paths --import-check cannot see);
//   (e) a plugins/ dir without manifest.js is allowed only on TRANSITIONAL_DIRS
//       (dated; an entry whose dir is gone or has a manifest is stale and
//       fails), which this checkout keeps empty (3.25: checked every run; the
//       fixtures still exercise an entry);
//   (f) each declared probe is plugins/<id>/probes/probe-<name>.mjs (the
//       runners `node` it), no scripts/probe-<name>.mjs shadows it (probe_path
//       resolves core first) and no other plugin has that stem (probe_path
//       refuses one in two plugins); plugin-probes.mjs prints them in order;
//   (g) each enable key, alias, liveData fixture and unlessEnv name is a
//       config row (config/schema.js, or the manifest's own `config` rows): a
//       name no row claims is never read, so its switch is dead;
//   (h) client.entry and styles exist in the plugin's dir, `entries` at the
//       repo root;
//   (i) a manifest's probe.env enables its plugin as the server reads the
//       env today (config/schema.js rows only: a manifest's own `config` row
//       is not merged yet, plugins.md "Open items"), so plugins-off's on-leg
//       cannot come up off on a name the server never reads.
// Then the dry run: the plist XML reader and its filter, the env-file layer,
// dryRun over fixture manifests (precedence, a shellOnly alias from the file
// layer, settings rows, liveData on the primary, a missing tool, redaction),
// and the CLI (--help, usage errors, a fixture plist through PlistBuddy, a
// settings URL on 127.0.0.1 with its -H @file header, --settings-file), never
// printing a value.
// Run: node scripts/probe-plugin-registry.mjs
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as acorn from "acorn";
import { resolveConfig, spellingIndex } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { resolvePluginState, validateManifest } from "../plugin-host.js";
import {
  configAdapter, dryRun, fileLayerOf, keepPlistEnv, parseArgs as parseDryRunArgs, parseHeaders, parsePlistDict, settingsAdapter,
  valueRedactor,
} from "./plugin-state-dryrun.mjs";
import { coreNamespaces, coreRoutes, ownedPaths, segCovers, walk } from "./plugin-paths.mjs";
import { probeNames } from "./plugin-probes.mjs";
import { loadPlugins, renderIndex, scanPluginDirs } from "./plugins-index.mjs";
import { check as probeCheck, finish, tmpDir } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The detail (often a whole JSON answer) prints only with a failure.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);
const SCRIPTS = path.join(ROOT, "scripts");

// A plugins/ dir that may lack a manifest for one merge (3.19's slack move had
// the one entry): {dir, since: "YYYY-MM-DD", until: "<increment>", why}. 3.20a
// emptied it, and since 3.25 this probe asserts it is empty.
export const TRANSITIONAL_DIRS = Object.freeze([]);

const rel = (root, file) => path.relative(root, file).split(path.sep).join("/");
const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// The tree the rules read: the plugin dirs, the loaded plugins (or the error
// that stopped loadPlugins) and the core's routes.
async function readTree(root) {
  let plugins = [];
  let loadError = null;
  try {
    plugins = await loadPlugins(root);
  } catch (error) {
    loadError = String(error?.message || error);
  }
  return { root, dirs: scanPluginDirs(root), plugins, loadError };
}

// --- (a) the index ------------------------------------------------------------

function runNode(script, args, { env } = {}) {
  const result = spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
    encoding: "utf8", env: env ?? { PATH: process.env.PATH, HOME: os.homedir() }, timeout: 30_000,
  });
  return { code: result.status, out: result.stdout || "", err: result.stderr || "" };
}

// --- (b) manifests ------------------------------------------------------------

function manifestProblems(tree) {
  const out = tree.loadError ? [tree.loadError] : [];
  for (const plugin of tree.plugins) {
    out.push(...validateManifest(plugin.manifest).map((problem) => `plugins/${plugin.id}: ${problem}`));
    if (plugin.manifest.defaultEnabled !== false) out.push(`plugins/${plugin.id}: defaultEnabled must be false (a plugin is off until enabled)`);
    if (plugin.manifest.id !== plugin.id) out.push(`plugins/${plugin.id}: manifest id ${JSON.stringify(plugin.manifest.id)} is not its dir name`);
  }
  return out;
}

// --- (c) ids and paths --------------------------------------------------------

function uniqueIdProblems(tree) {
  const seen = new Map();
  const out = [];
  for (const plugin of tree.plugins) {
    const id = plugin.manifest.id;
    if (seen.has(id)) out.push(`plugins/${plugin.id} and plugins/${seen.get(id)} both declare id ${id}`);
    else seen.set(id, plugin.id);
  }
  return out;
}

// The core's routes, namespaces and segCovers are scripts/plugin-paths.mjs's
// (plugin-new.mjs refuses an id by the same rule).
function pathProblems(tree, core = coreRoutes(tree.root)) {
  const out = [];
  const namespaces = coreNamespaces(core);
  const pathsOf = (plugin) => ownedPaths(plugin.manifest);
  for (const plugin of tree.plugins) {
    for (const { field, path: p } of pathsOf(plugin)) {
      if (field === "legacyPaths") {
        const hit = core.find((route) => segCovers(p, route.path) || (route.kind === "mount" && segCovers(route.path, p)));
        if (hit) out.push(`plugins/${plugin.id}: legacyPaths ${p} collides with the core's ${hit.kind} ${hit.path} (${hit.where})`);
        continue;
      }
      const hit = namespaces.find(([ns]) => segCovers(ns, p) || segCovers(p, ns));
      if (hit) out.push(`plugins/${plugin.id}: ${field} ${p} is in the core's ${hit[0]} (${hit[1].where})`);
    }
  }
  for (const [i, a] of tree.plugins.entries()) {
    for (const b of tree.plugins.slice(i + 1)) {
      for (const pa of pathsOf(a)) {
        const pb = pathsOf(b).find((candidate) => segCovers(pa.path, candidate.path) || segCovers(candidate.path, pa.path));
        if (pb) out.push(`plugins/${a.id} ${pa.field} ${pa.path} and plugins/${b.id} ${pb.field} ${pb.path} overlap`);
      }
    }
  }
  return out;
}

// --- (d) new URL(…, import.meta.url) ------------------------------------------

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

const literalString = (node) => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};
const isImportMetaUrl = (node) => node?.type === "MemberExpression" && node.object?.type === "MetaProperty"
  && node.object.meta?.name === "import" && node.property?.name === "url";

function newUrlProblems(root) {
  const out = [];
  for (const file of walk(path.join(root, "plugins"), [".js", ".mjs", ".cjs"])) {
    let ast;
    try {
      ast = acorn.parse(fs.readFileSync(file, "utf8"), {
        ecmaVersion: "latest", sourceType: file.endsWith(".cjs") ? "script" : "module", locations: true,
      });
    } catch (error) {
      out.push(`${rel(root, file)}: does not parse (${error.message})`);
      continue;
    }
    walkAst(ast, (node) => {
      if (node.type !== "NewExpression" || node.callee?.name !== "URL" || !isImportMetaUrl(node.arguments[1])) return;
      const target = literalString(node.arguments[0]);
      if (target === null) return;
      const resolved = fileURLToPath(new URL(target, pathToFileURL(file)));
      if (!fs.existsSync(resolved)) out.push(`${rel(root, file)}:${node.loc.start.line} new URL(${JSON.stringify(target)}) names ${rel(root, resolved)}, which does not exist`);
    });
  }
  return out;
}

// --- (e) dirs without a manifest ----------------------------------------------

function dirProblems(tree, transitional = TRANSITIONAL_DIRS) {
  const out = [];
  const listed = new Set(transitional.map((entry) => entry.dir));
  for (const dir of tree.dirs) {
    if (!dir.hasManifest && !listed.has(dir.name)) out.push(`plugins/${dir.name} has no manifest.js (only a TRANSITIONAL_DIRS entry may)`);
  }
  for (const entry of transitional) {
    const dir = tree.dirs.find((candidate) => candidate.name === entry.dir);
    if (!dir) out.push(`TRANSITIONAL_DIRS ${entry.dir}: no such dir any more: delete the entry`);
    else if (dir.hasManifest) out.push(`TRANSITIONAL_DIRS ${entry.dir}: it has a manifest now: delete the entry`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.since || "") || !entry.until) out.push(`TRANSITIONAL_DIRS ${entry.dir}: needs since (a date) and until`);
  }
  return out;
}

// --- (f) probes ---------------------------------------------------------------

function probeProblems(tree) {
  const out = [];
  const owners = new Map();
  for (const dir of tree.dirs) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(dir.dir, "probes")).filter((name) => /^probe-.+\.mjs$/.test(name));
    } catch {
      names = [];
    }
    for (const name of names) owners.set(name, [...(owners.get(name) || []), dir.name]);
  }
  for (const [name, dirs] of owners) {
    if (dirs.length > 1) out.push(`probes/${name} is in ${dirs.map((d) => `plugins/${d}`).join(" and ")} (probe_path refuses a stem in two plugins)`);
  }
  for (const plugin of tree.plugins) {
    for (const tier of ["unit", "integration"]) {
      const names = plugin.manifest.probes?.[tier];
      for (const name of Array.isArray(names) ? names : []) {
        if (!isFile(path.join(plugin.dir, "probes", `probe-${name}.mjs`))) {
          out.push(`plugins/${plugin.id}: probes.${tier} ${name} has no probes/probe-${name}.mjs`);
        }
        const core = path.join(tree.root, "scripts", `probe-${name}.mjs`);
        if (isFile(core)) out.push(`plugins/${plugin.id}: probes.${tier} ${name} is shadowed by ${rel(tree.root, core)} (probe_path finds the core one first)`);
      }
    }
  }
  return out;
}

// --- (g) config rows ----------------------------------------------------------

function configProblems(tree, schema = SCHEMA) {
  const out = [];
  for (const plugin of tree.plugins) {
    const m = plugin.manifest;
    const own = (Array.isArray(m.config) ? m.config : []).filter((row) => row && typeof row.key === "string" && typeof row.env === "string");
    const keys = new Set([...schema.map((row) => row.key), ...own.map((row) => row.key)]);
    const names = spellingIndex([...schema, ...own]);
    const at = `plugins/${plugin.id}`;
    const key = (k, where) => {
      if (k !== undefined && !keys.has(k)) out.push(`${at}: ${where} ${k} is no config row (config/schema.js or this manifest's config)`);
    };
    const env = (name, where) => {
      if (typeof name === "string" && !names.has(name)) out.push(`${at}: ${where} ${name} is no config row's spelling, so it is never read`);
    };
    const requirementEnvs = (req, where) => {
      for (const kind of ["tools", "capabilities"]) {
        for (const entry of Array.isArray(req?.[kind]) ? req[kind] : []) {
          for (const name of Array.isArray(entry?.unlessEnv) ? entry.unlessEnv : []) env(name, `${where}.${kind} ${entry.name} unlessEnv`);
        }
      }
    };
    key(m.settingsKey, "settingsKey");
    for (const alias of Array.isArray(m.enableAliases) ? m.enableAliases : []) env(alias?.env, "enableAliases");
    for (const name of Array.isArray(m.liveData?.fixtureEnv) ? m.liveData.fixtureEnv : []) env(name, "liveData.fixtureEnv");
    requirementEnvs(m.requires, "requires");
    for (const [name, feature] of Object.entries(m.features && typeof m.features === "object" ? m.features : {})) {
      key(feature?.settingsKey, `feature ${name} settingsKey`);
      for (const alias of Array.isArray(feature?.enableAliases) ? feature.enableAliases : []) env(alias?.env, `feature ${name} enableAliases`);
      requirementEnvs(feature?.requires, `feature ${name} requires`);
    }
  }
  return out;
}

// --- (h) files a manifest names ---------------------------------------------

function fileProblems(tree) {
  const out = [];
  for (const plugin of tree.plugins) {
    const m = plugin.manifest;
    for (const [what, file] of [["client.entry", m.client?.entry], ["styles", m.styles]]) {
      if (typeof file === "string" && !isFile(path.join(plugin.dir, file))) out.push(`plugins/${plugin.id}: ${what} ${file} does not exist`);
    }
    for (const entry of Array.isArray(m.entries) ? m.entries : []) {
      if (!isFile(path.join(tree.root, entry))) out.push(`plugins/${plugin.id}: entries ${entry} is not a file at the repo root`);
    }
  }
  return out;
}

// --- (i) probe.env enables the plugin -------------------------------------------

// Steps 2 and 3 of the resolver (did the env ask for it) over probe.env as the
// process layer, resolved as server.js resolves it: config/schema.js only.
function probeEnvProblems(tree, schema = SCHEMA) {
  const out = [];
  for (const plugin of tree.plugins) {
    const env = plugin.manifest.probe?.env;
    if (!env || typeof env !== "object" || !Object.keys(env).length) continue;
    let enabled = false;
    try {
      const resolved = resolveConfig({ processEnv: env, settings: {}, schema, mode: "probe" });
      enabled = resolvePluginState({ manifest: plugin.manifest, config: configAdapter(resolved, schema), mode: "probe" }).enabled === true;
    } catch (error) {
      out.push(`plugins/${plugin.id}: probe.env does not resolve (${String(error?.message || error)})`);
      continue;
    }
    if (enabled) continue;
    const own = new Set((Array.isArray(plugin.manifest.config) ? plugin.manifest.config : [])
      .flatMap((row) => (row && typeof row.env === "string" ? [row.env, ...(Array.isArray(row.aliases) ? row.aliases : [])] : [])));
    const ownNames = Object.keys(env).filter((name) => own.has(name) && !spellingIndex(schema).has(name));
    out.push(`plugins/${plugin.id}: probe.env (${Object.keys(env).join(", ")}) does not enable it as the server reads the env`
      + (ownNames.length ? `: ${ownNames.join(", ")} is this manifest's own config row, which the server does not read from the env yet`
        + " (plugins.md \"Open items\"); enable it through its Phase 2 row or an alias on a config/schema.js row" : ""));
  }
  return out;
}

// The checkout's TRANSITIONAL_DIRS apply to the checkout only; a fixture tree
// passes its own list (none by default).
async function allProblems(root, { transitional = root === ROOT ? TRANSITIONAL_DIRS : [] } = {}) {
  const tree = await readTree(root);
  return {
    tree,
    manifests: manifestProblems(tree),
    ids: uniqueIdProblems(tree),
    paths: pathProblems(tree),
    urls: newUrlProblems(root),
    dirs: dirProblems(tree, transitional),
    probes: probeProblems(tree),
    config: configProblems(tree),
    files: fileProblems(tree),
    probeEnv: probeEnvProblems(tree),
  };
}
const RULES = ["manifests", "ids", "paths", "urls", "dirs", "probes", "config", "files", "probeEnv"];

// =============================================================================
// This checkout.
// =============================================================================
{
  const index = runNode("plugins-index.mjs", ["--check"]);
  check("this checkout: plugins/index.js is what `node scripts/plugins-index.mjs --check` wants",
    index.code === 0 && /is up to date/.test(index.out), `${index.code} ${index.out}${index.err}`);
  const found = await allProblems(ROOT);
  const ids = found.tree.plugins.map((plugin) => plugin.id);
  for (const rule of RULES) {
    check(`this checkout (${ids.length ? ids.join(", ") : "no plugins yet"}): ${rule} rule holds`, found[rule].length === 0, found[rule].join("; "));
  }
  check("this checkout: every manifest has defaultEnabled false (a fresh state dir starts every plugin off)",
    found.tree.plugins.every((plugin) => plugin.manifest.defaultEnabled === false), "");
  const probes = runNode("plugin-probes.mjs", ["unit"]);
  const expected = probeNames(found.tree.plugins, "unit");
  check("this checkout: plugin-probes.mjs unit prints the manifests' unit probes, nothing else",
    probes.code === 0 && probes.out === (expected.length ? `${expected.join("\n")}\n` : ""), `${probes.code} ${JSON.stringify(probes.out)} ${probes.err}`);
  const core = coreRoutes(ROOT);
  check("this checkout: the core route scan finds server.js's routes (so the core-prefix rule bites)",
    core.some((route) => route.path === "/api/config" && route.where === "server.js")
      && coreNamespaces(core).some(([ns]) => ns === "/api/terminals"),
    `${core.length} routes`);
  check("this checkout: TRANSITIONAL_DIRS is empty (3.25: every plugins/ dir lands with its manifest)",
    TRANSITIONAL_DIRS.length === 0, TRANSITIONAL_DIRS.map((e) => `${e.dir} (since ${e.since}, until ${e.until})`).join(", "));
}

// =============================================================================
// Fixture trees.
// =============================================================================
const TMP = fs.realpathSync(tmpDir("plugin-registry", { reap: true }));
let treeCount = 0;

const manifestSource = (manifest, extra = "") => `${extra}export default ${JSON.stringify(manifest, null, 2)};\n`;
const ALPHA = Object.freeze({
  id: "acme-alpha", title: "Acme Alpha", platforms: ["darwin", "linux"], order: 10, defaultEnabled: false,
  settingsKey: "integrations.acmeAlpha.enabled",
  enableAliases: [{ env: "REPORT_VIEWER_ACME_ALPHA", when: "1" }],
  liveData: { fixtureEnv: ["SCRIPTORIUM_ACME_ALPHA_DB"] },
  requires: { tools: [{ name: "acme-cli", unlessEnv: ["SCRIPTORIUM_ACME_ALPHA_DB"] }] },
  routePrefixes: ["/api/acme-alpha"], legacyPaths: ["/api/acme-alpha-legacy"],
  streams: ["/api/acme-alpha/stream"], upgradePaths: ["/api/acme-alpha/socket"],
  config: [
    { key: "integrations.acmeAlpha.enabled", env: "SCRIPTORIUM_PLUGIN_ACME_ALPHA", aliases: ["REPORT_VIEWER_ACME_ALPHA"], type: "bool", restartRequired: true },
    { key: "integrations.acmeAlpha.db", env: "SCRIPTORIUM_ACME_ALPHA_DB", type: "path" },
  ],
  client: { entry: "client/index.js" }, styles: "styles.css",
  probes: { unit: ["acme-alpha"], integration: ["acme-alpha-live"] },
});
// A fictional plugin bound to a real Phase 2 row, so the schema path is read.
const BETA = Object.freeze({
  id: "acme-beta", title: "Acme Beta", platforms: ["darwin"], order: 5, defaultEnabled: false,
  settingsKey: "integrations.wechat.enabled", enableAliases: [{ env: "REPORT_VIEWER_WECHAT", when: "1" }],
  routePrefixes: ["/api/acme-beta"], features: { badge: { default: true } }, entries: ["acme-beta-entry.js"],
  probes: { unit: ["acme-beta"] },
});
const GOOD = Object.freeze({
  "server.js": [
    'app.get("/api/config", (_req, res) => res.json({}));',
    'app.post("/api/terminals/:id/input", (_req, res) => res.json({}));',
    'app.get("/api/tasks", (_req, res) => res.json({}));',
    'app.use("/api/files", (_req, _res, next) => next());',
    "",
  ].join("\n"),
  "acme-beta-entry.js": "export {};\n",
  "public/index.html": "<!doctype html>\n",
  "public/js/app.js": "export {};\n",
  "scripts/probe-core-thing.mjs": "export {};\n",
  "plugins/acme-alpha/manifest.js": manifestSource(ALPHA),
  "plugins/acme-alpha/server/index.js": "export function register(ctx) {\n  return ctx;\n}\n",
  "plugins/acme-alpha/server/reader.js": 'export const DATA = new URL("./data.json", import.meta.url);\n',
  "plugins/acme-alpha/server/data.json": "{}\n",
  "plugins/acme-alpha/client/index.js": "export function activate() {}\n",
  "plugins/acme-alpha/styles.css": ".acme-alpha {}\n",
  "plugins/acme-alpha/probes/probe-acme-alpha.mjs": "export {};\n",
  "plugins/acme-alpha/probes/probe-acme-alpha-live.mjs": "export {};\n",
  "plugins/acme-beta/manifest.js": manifestSource(BETA),
  "plugins/acme-beta/probes/probe-acme-beta.mjs": "export {};\n",
});

// A fixture tree: GOOD with `change` applied (a null value deletes a file).
function makeTree(change = {}) {
  treeCount += 1;
  const root = path.join(TMP, `tree-${treeCount}`);
  const files = { ...GOOD, ...change };
  for (const [file, text] of Object.entries(files)) {
    if (text === null) continue;
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}
const withAlpha = (patch) => ({ "plugins/acme-alpha/manifest.js": manifestSource({ ...ALPHA, ...patch }) });
const withBeta = (patch) => ({ "plugins/acme-beta/manifest.js": manifestSource({ ...BETA, ...patch }) });

// The good tree: every rule holds, the index and the probe list come out in order.
{
  const root = makeTree();
  const write = runNode("plugins-index.mjs", ["--write", "--root", root]);
  const text = fs.readFileSync(path.join(root, "plugins", "index.js"), "utf8");
  const betaAt = text.indexOf('from "./acme-beta/manifest.js"');
  const alphaAt = text.indexOf('from "./acme-alpha/manifest.js"');
  check("(a) --write on a fixture: imports each manifest and server/index.js, order 5 (acme-beta) before order 10 (acme-alpha)",
    write.code === 0 && /wrote plugins\/index\.js \(plugins 2: acme-beta, acme-alpha\)/.test(write.out)
      && betaAt > 0 && alphaAt > betaAt && text.includes('import * as server_acme_alpha from "./acme-alpha/server/index.js";')
      && !text.includes("./acme-beta/server/") && text.includes("Object.freeze({ manifest: manifest_acme_beta, server: null }),"),
    `${write.code} ${write.out}${write.err}\n${text}`);
  const { PLUGINS } = await import(pathToFileURL(path.join(root, "plugins", "index.js")).href);
  check("(a) the generated index loads: PLUGINS = [{manifest, server}] in order, server null without server/index.js",
    PLUGINS.map((entry) => entry.manifest.id).join(",") === "acme-beta,acme-alpha" && PLUGINS[0].server === null
      && typeof PLUGINS[1].server.register === "function" && Object.isFrozen(PLUGINS),
    JSON.stringify(PLUGINS.map((entry) => entry.manifest.id)));
  const again = runNode("plugins-index.mjs", ["--root", root]);
  const checked = runNode("plugins-index.mjs", ["--check", "--root", root]);
  check("(a) a second write changes nothing and --check passes",
    again.code === 0 && /already up to date/.test(again.out) && checked.code === 0 && /is up to date/.test(checked.out),
    `${again.out}${again.err} | ${checked.out}${checked.err}`);
  const found = await allProblems(root);
  for (const ruleName of RULES) check(`good fixture: ${ruleName} rule holds`, found[ruleName].length === 0, found[ruleName].join("; "));
  const unit = runNode("plugin-probes.mjs", ["unit", "--root", root]);
  const integration = runNode("plugin-probes.mjs", ["integration", "--root", root]);
  const one = runNode("plugin-probes.mjs", ["unit", "acme-alpha", "--root", root]);
  const unknown = runNode("plugin-probes.mjs", ["unit", "acme-nope", "--root", root]);
  const usage = runNode("plugin-probes.mjs", ["--root", root]);
  check("(f) plugin-probes.mjs: unit names in plugin order, integration names, one plugin's, an unknown id and no tier exit 2",
    unit.code === 0 && unit.out === "acme-beta\nacme-alpha\n" && integration.out === "acme-alpha-live\n" && one.out === "acme-alpha\n"
      && unknown.code === 2 && /no plugin acme-nope/.test(unknown.err) && usage.code === 2 && /^usage:/.test(usage.err),
    JSON.stringify({ unit, integration: integration.out, one: one.out, unknown: unknown.err, usage: usage.err }));
}

// (a) An empty plugins/ (and none at all) indexes to an empty list; a stale or
// missing index fails --check until --write.
{
  const root = path.join(TMP, "empty");
  fs.mkdirSync(path.join(root, "plugins", ".hidden"), { recursive: true });
  const write = runNode("plugins-index.mjs", ["--write", "--root", root]);
  const text = fs.readFileSync(path.join(root, "plugins", "index.js"), "utf8");
  const bare = path.join(TMP, "bare");
  fs.mkdirSync(bare);
  const bareWrite = runNode("plugins-index.mjs", ["--root", bare]);
  const checkoutEmpty = (await loadPlugins(ROOT)).length === 0;
  check("(a) no plugin dir: the index exports an empty list (this checkout's, while it has none), with or without a plugins/ dir",
    write.code === 0 && /wrote plugins\/index\.js \(plugins none\)/.test(write.out)
      && /export const PLUGINS = Object\.freeze\(\[\]\);\n$/.test(text) && text === renderIndex([])
      && (!checkoutEmpty || text === fs.readFileSync(path.join(ROOT, "plugins", "index.js"), "utf8"))
      && bareWrite.code === 0 && fs.readFileSync(path.join(bare, "plugins", "index.js"), "utf8") === text,
    `${write.out}${write.err}${bareWrite.err}`);
  const stale = makeTree(withAlpha({ order: 1 }));
  fs.writeFileSync(path.join(stale, "plugins", "index.js"), renderIndex([
    { id: "acme-beta", hasServer: false }, { id: "acme-alpha", hasServer: true },
  ]));
  const before = runNode("plugins-index.mjs", ["--check", "--root", stale]);
  runNode("plugins-index.mjs", ["--write", "--root", stale]);
  const after = runNode("plugins-index.mjs", ["--check", "--root", stale]);
  const missing = makeTree();
  const none = runNode("plugins-index.mjs", ["--check", "--root", missing]);
  check("(a) mutation: a changed order makes the index stale (--check exit 1) until --write; a missing index fails --check",
    before.code === 1 && /is stale/.test(before.err) && after.code === 0 && none.code === 1 && /is missing/.test(none.err),
    `${before.code} ${before.err} | ${after.code} | ${none.code} ${none.err}`);
  const badName = makeTree({ "plugins/Acme_Bad/manifest.js": manifestSource({ ...BETA, id: "Acme_Bad" }) });
  const noDefault = makeTree({ "plugins/acme-alpha/manifest.js": "export const manifest = {};\n" });
  const r1 = runNode("plugins-index.mjs", ["--root", badName]);
  const r2 = runNode("plugins-index.mjs", ["--root", noDefault]);
  check("(a) a dir name that is not an id, or a manifest with no default export: exit 1 naming the dir, nothing written",
    r1.code === 1 && /plugins\/Acme_Bad: a plugin dir is named by its id/.test(r1.err) && !fs.existsSync(path.join(badName, "plugins", "index.js"))
      && r2.code === 1 && /plugins\/acme-alpha\/manifest\.js has no default export/.test(r2.err),
    `${r1.err} | ${r2.err}`);
}

// One mutation per rule: the rule fails, naming the problem.
async function expectRule(name, rule, change, pattern, options) {
  const found = await allProblems(makeTree(change), options);
  check(`mutation: ${name}`, found[rule].some((problem) => pattern.test(problem)), found[rule].join("; ") || "(no problem found)");
}
await expectRule("(b) an invalid manifest (platforms win32) fails validation", "manifests",
  withAlpha({ platforms: ["win32"] }), /acme-alpha: platforms must be a non-empty subset/);
await expectRule("(b) defaultEnabled true fails", "manifests", withAlpha({ defaultEnabled: true }), /defaultEnabled must be false/);
await expectRule("(b) a manifest id that is not its dir name fails", "manifests", withAlpha({ id: "acme-gamma" }), /manifest id "acme-gamma" is not its dir name/);
await expectRule("(c) two dirs declaring one id fail", "ids", withBeta({ id: "acme-alpha" }), /both declare id acme-alpha/);
await expectRule("(c) one plugin's prefix covering another's stream fails", "paths",
  withBeta({ routePrefixes: ["/api/acme-beta", "/api/acme-alpha/stream/beta"] }),
  /plugins\/acme-beta routePrefixes \/api\/acme-alpha\/stream\/beta and plugins\/acme-alpha routePrefixes \/api\/acme-alpha overlap/);
await expectRule("(c) a prefix in a core namespace (/api/terminals) fails", "paths",
  withBeta({ routePrefixes: ["/api/terminals/acme"] }), /routePrefixes \/api\/terminals\/acme is in the core's \/api\/terminals \(server\.js\)/);
await expectRule("(c) a stream on a reserved mount (/plugins) fails", "paths",
  withAlpha({ streams: ["/plugins/acme-alpha/events"] }), /streams \/plugins\/acme-alpha\/events is in the core's \/plugins \(reserved\)/);
await expectRule("(c) a legacy path a core route (with a :param) matches fails", "paths",
  withAlpha({ legacyPaths: ["/api/terminals/abc/input"] }), /legacyPaths \/api\/terminals\/abc\/input collides with the core's route \/api\/terminals\/:id\/input/);
await expectRule("(c) a legacy path under a core mount fails", "paths",
  withAlpha({ legacyPaths: ["/api/files/acme"] }), /collides with the core's mount \/api\/files/);
await expectRule("(d) a new URL(…, import.meta.url) naming a missing file fails", "urls",
  { "plugins/acme-alpha/server/reader.js": 'export const DATA = new URL("./gone.json", import.meta.url);\n' },
  /server\/reader\.js:1 new URL\("\.\/gone\.json"\) names plugins\/acme-alpha\/server\/gone\.json, which does not exist/);
await expectRule("(e) a dir with no manifest, not on TRANSITIONAL_DIRS, fails", "dirs",
  { "plugins/acme-gamma/server/index.js": "export {};\n" }, /plugins\/acme-gamma has no manifest\.js/);
{
  const entry = { dir: "acme-gamma", since: "2026-10-30", until: "3.20a", why: "probe fixture" };
  const allowed = await allProblems(makeTree({ "plugins/acme-gamma/server/index.js": "export {};\n" }), { transitional: [entry] });
  check("(e) the same dir on TRANSITIONAL_DIRS is allowed", allowed.dirs.length === 0, allowed.dirs.join("; "));
}
await expectRule("(e) a TRANSITIONAL_DIRS entry whose dir has a manifest is stale", "dirs", {},
  /TRANSITIONAL_DIRS acme-alpha: it has a manifest now/, { transitional: [{ dir: "acme-alpha", since: "2026-10-30", until: "3.20a" }] });
await expectRule("(f) a declared probe with no file fails", "probes", withAlpha({ probes: { unit: ["acme-alpha-gone"] } }),
  /probes\.unit acme-alpha-gone has no probes\/probe-acme-alpha-gone\.mjs/);
await expectRule("(f) a declared probe a core probe shadows fails", "probes", { "scripts/probe-acme-alpha.mjs": "export {};\n" },
  /probes\.unit acme-alpha is shadowed by scripts\/probe-acme-alpha\.mjs/);
await expectRule("(f) one probe stem in two plugins fails", "probes", { "plugins/acme-beta/probes/probe-acme-alpha.mjs": "export {};\n" },
  /probes\/probe-acme-alpha\.mjs is in plugins\/acme-alpha and plugins\/acme-beta/);
await expectRule("(f) a declared probe that is only a .py fails (the runners node it)", "probes",
  { "plugins/acme-beta/probes/probe-acme-beta.mjs": null, "plugins/acme-beta/probes/probe-acme-beta.py": "pass\n" },
  /acme-beta: probes\.unit acme-beta has no probes\/probe-acme-beta\.mjs/);
await expectRule("(g) an alias no config row spells fails", "config",
  withAlpha({ enableAliases: [{ env: "REPORT_VIEWER_ACME_NOWHERE", when: "1" }] }), /enableAliases REPORT_VIEWER_ACME_NOWHERE is no config row's spelling/);
await expectRule("(g) a feature settingsKey that is no row fails", "config",
  withBeta({ features: { badge: { default: true, settingsKey: "integrations.acmeNowhere.enabled" } } }),
  /feature badge settingsKey integrations\.acmeNowhere\.enabled is no config row/);
await expectRule("(g) an unlessEnv no row spells fails", "config",
  withAlpha({ requires: { tools: [{ name: "acme-cli", unlessEnv: ["SCRIPTORIUM_ACME_NOWHERE"] }] } }), /unlessEnv SCRIPTORIUM_ACME_NOWHERE is no config row's spelling/);
await expectRule("(h) a client entry that does not exist fails", "files", withAlpha({ client: { entry: "client/gone.js" } }),
  /client\.entry client\/gone\.js does not exist/);
await expectRule("(h) a root entry that does not exist fails", "files", withBeta({ entries: ["acme-gone-entry.js"] }),
  /entries acme-gone-entry\.js is not a file at the repo root/);
await expectRule("(i) a probe.env that enables only through the manifest's own config row fails (the server does not read it yet)", "probeEnv",
  withAlpha({ probe: { env: { SCRIPTORIUM_PLUGIN_ACME_ALPHA: "1" } } }),
  /plugins\/acme-alpha: probe\.env \(SCRIPTORIUM_PLUGIN_ACME_ALPHA\) does not enable it as the server reads the env: SCRIPTORIUM_PLUGIN_ACME_ALPHA is this manifest's own config row/);
await expectRule("(i) a probe.env that sets its enable row to 0 fails", "probeEnv",
  withBeta({ probe: { env: { REPORT_VIEWER_WECHAT: "0" } } }), /plugins\/acme-beta: probe\.env \(REPORT_VIEWER_WECHAT\) does not enable it/);
{
  const onSchemaRow = await allProblems(makeTree(withBeta({ probe: { env: { REPORT_VIEWER_WECHAT: "1" } } })));
  check("(i) a probe.env on a config/schema.js row (a Phase 2 key's alias) enables it: no problem", onSchemaRow.probeEnv.length === 0,
    onSchemaRow.probeEnv.join("; "));
}

// =============================================================================
// The dry run.
// =============================================================================
{
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>', "<plist version=\"1.0\">", "<dict>",
    "\t<key>EMPTY</key>", "\t<string></string>", "\t<key>BARE</key>", "\t<string/>",
    "\t<key>NUM</key>", "\t<integer>5</integer>", "\t<key>FLAG</key>", "\t<true/>",
    "\t<key>LIST</key>", "\t<array><string>x</string></array>",
    "\t<key>REPORT_VIEWER_ACME</key>", "\t<string>a &amp; b &lt;c&gt; &quot;q&quot; &#233;</string>",
    "</dict>", "</plist>",
  ].join("\n");
  const vars = parsePlistDict(xml);
  check("dry run: PlistBuddy's XML reads back as the string entries (entities decoded, empty kept, other types skipped)",
    JSON.stringify(vars) === JSON.stringify({ EMPTY: "", BARE: "", REPORT_VIEWER_ACME: 'a & b <c> "q" é' }), JSON.stringify(vars));
  const kept = keepPlistEnv({ PATH: "/usr/bin", HOME: "/h", REPORT_VIEWER_A: "1", SCRIPTORIUM_B: "1", REPORTS_DIR: "/r", REPORTS_DIRX: "1", SCRIPTORIUM_: "x" });
  check("dry run: only REPORT_VIEWER_*, SCRIPTORIUM_* and REPORTS_DIR are kept from the plist",
    JSON.stringify(Object.keys(kept).sort()) === JSON.stringify(["REPORTS_DIR", "REPORT_VIEWER_A", "SCRIPTORIUM_", "SCRIPTORIUM_B"]), JSON.stringify(kept));
  const layer = fileLayerOf([
    "SCRIPTORIUM_ACME=1\nREPORT_VIEWER_ACME=2\nPLAIN=first\nPLAIN=second\n",
    "REPORT_VIEWER_ACME=3\nSCRIPTORIUM_OTHER=4\nPLAIN=third\n",
  ]);
  check("dry run: the file layer keeps both spellings a file wrote (first line each); a later file never overrides a key",
    JSON.stringify(layer) === JSON.stringify({ SCRIPTORIUM_ACME: "1", REPORT_VIEWER_ACME: "2", PLAIN: "first", SCRIPTORIUM_OTHER: "4" }),
    JSON.stringify(layer));
}

// Fixture manifests over real config/schema.js rows (fictional ids).
const DRY_CAPS = Object.freeze({
  static: Object.freeze({ platform: "darwin", tools: { git: { path: "/fx/git" } }, apps: {}, facilities: {}, missing: [] }),
  summary: () => ({ refined: {} }),
});
const DRY = [
  { id: "acme-chat", title: "Acme Chat", platforms: ["darwin"], order: 1, defaultEnabled: false,
    settingsKey: "integrations.wechat.enabled", enableAliases: [{ env: "REPORT_VIEWER_WECHAT", when: "1" }] },
  { id: "acme-msg", title: "Acme Msg", platforms: ["darwin"], order: 2, defaultEnabled: false, liveData: true,
    settingsKey: "integrations.whatsapp.enabled", enableAliases: [{ env: "REPORT_VIEWER_WHATSAPP", when: "1", shellOnly: true }] },
  { id: "acme-reports", title: "Acme Reports", platforms: ["darwin", "linux"], order: 3, defaultEnabled: false,
    settingsKey: "integrations.reportWatch.enabled", enableAliases: [{ env: "REPORTS_DIR", when: "set" }] },
  { id: "acme-reviews", title: "Acme Reviews", platforms: ["darwin", "linux"], order: 4, defaultEnabled: false,
    settingsKey: "integrations.prReviews.enabled", requires: { tools: ["acme-gh"] },
    features: { bypass: { default: false, settingsKey: "integrations.slack.enabled" } } },
  { id: "acme-guarded", title: "Acme Guarded", platforms: ["darwin"], order: 5, defaultEnabled: false,
    settingsKey: "integrations.linear.enabled",
    guard: (ctx) => ({ ok: false, reason: `needs ${ctx.config.value("integrations.wechat.fixturePath")} to exist` }) },
];
{
  const secretPath = "/Users/fixture-person/private/acme-chat.db";
  const rows = dryRun({
    manifests: DRY, caps: DRY_CAPS,
    processEnv: { REPORT_VIEWER_WECHAT: "1", REPORTS_DIR: "/fixture/reports", SCRIPTORIUM_LINEAR: "1", SCRIPTORIUM_WECHAT_FIXTURE: secretPath },
    fileEnv: { REPORT_VIEWER_WHATSAPP: "1", SCRIPTORIUM_WECHAT: "0" },
    settings: { rows: [{ key: "integrations.prReviews.enabled", stored: true }, { key: "integrations.slack.enabled", stored: null }] },
  });
  const by = Object.fromEntries(rows.map((row) => [row.id, row]));
  check("dry run: one row per manifest in plugin order, {id, state, reason, features}",
    rows.map((row) => row.id).join(",") === "acme-chat,acme-msg,acme-reports,acme-reviews,acme-guarded"
      && rows.every((row) => JSON.stringify(Object.keys(row)) === '["id","state","reason","features"]'), JSON.stringify(rows));
  check("dry run: the plist (process) beats the env file; a shellOnly alias in the env file alone stays off; when:set; a settings row; a missing tool",
    by["acme-chat"].state === "on" && by["acme-chat"].reason === "env REPORT_VIEWER_WECHAT"
      && by["acme-msg"].state === "off" && by["acme-reports"].state === "on" && by["acme-reports"].reason === "env REPORTS_DIR"
      && by["acme-reviews"].state === "unavailable" && /missing tool acme-gh/.test(by["acme-reviews"].reason),
    JSON.stringify(rows));
  check("dry run: a guard's reason quoting a path from the layers is redacted; no layer value is ever printed",
    by["acme-guarded"].state === "off" && by["acme-guarded"].reason === "guard: needs <value> to exist"
      && ![secretPath, "/fixture/reports"].some((value) => JSON.stringify(rows).includes(value)), JSON.stringify(by["acme-guarded"]));
  const live = dryRun({ manifests: [{ ...DRY[1] }], caps: DRY_CAPS, processEnv: { REPORT_VIEWER_WHATSAPP: "1" } });
  const fromSettings = dryRun({ manifests: [{ ...DRY[3], requires: undefined }], caps: DRY_CAPS, settings: { integrations: { prReviews: { enabled: true }, slack: { enabled: true } } } });
  check("dry run: liveData on the primary is on (mode primary); a settings.json document works as well as /api/settings rows",
    live[0].state === "on" && fromSettings[0].state === "on" && fromSettings[0].reason === "settings"
      && fromSettings[0].features.bypass.state === "on", JSON.stringify({ live, fromSettings }));
  const redact = valueRedactor(["1", "short", "/ab", "a-longer-token-value", " padded-value-here "]);
  const redacted = redact("1 short /ab a-longer-token-value padded-value-here");
  check("dry run: the redactor replaces path- and token-like values only (not 1, short words)",
    redacted === "1 short <value> <value> <value>", redacted);
  const adapter = settingsAdapter({ rows: [{ key: "a.b", stored: false }, { key: "c.d", stored: null }] });
  check("dry run: /api/settings rows read by `stored` (false kept, null unset)", adapter.value("a.b") === false && adapter.value("c.d") === undefined, "");
  const headers = parseHeaders(["X-One: a", "@hdr"], () => "x-scriptorium-token: abc\n\n");
  let threw = "";
  try {
    parseHeaders(["no colon"]);
  } catch (error) {
    threw = error.message;
  }
  check("dry run: -H \"Name: value\" and -H @file headers; a malformed one refused",
    headers["x-one"] === "a" && headers["x-scriptorium-token"] === "abc" && /a header is "Name: value"/.test(threw), JSON.stringify(headers));
  const argErrors = [
    ["--settings-url", "http://example.com/api/settings"], ["--settings-url", "https://127.0.0.1/x"], ["-H", "a: b"],
    ["--settings-url", "http://127.0.0.1:1/a", "--settings-file", "x"], ["--plist"], ["--plist", ""], ["--nope"],
  ].map((argv) => parseDryRunArgs(argv).error || "");
  check("dry run: usage errors (a non-loopback or https settings URL, -H without a URL, both settings inputs, an empty --plist, unknown flags)",
    argErrors.every(Boolean) && /loopback/.test(argErrors[0]) && /is \$PL set/.test(argErrors[5]), JSON.stringify(argErrors));
}

// The CLI on a fixture checkout.
{
  const root = makeTree({
    "plugins/acme-alpha/manifest.js": manifestSource({ ...ALPHA, liveData: undefined, requires: undefined }),
    "plugins/acme-beta/manifest.js": manifestSource({ ...BETA, platforms: ["darwin", "linux"], enableAliases: [{ env: "REPORTS_DIR", when: "set" }] }),
  });
  const dryEnv = { PATH: process.env.PATH, HOME: os.homedir() };
  const envFile = path.join(TMP, "empty.env");
  fs.writeFileSync(envFile, "");
  const dry = (args) => runNode("plugin-state-dryrun.mjs", ["--root", root, ...args], { env: dryEnv });
  const help = runNode("plugin-state-dryrun.mjs", ["--help"], { env: dryEnv });
  const bad = runNode("plugin-state-dryrun.mjs", ["--bogus"], { env: dryEnv });
  check("dry run CLI: --help prints the usage (exit 0); an unknown flag is a usage error (exit 2)",
    help.code === 0 && /^usage: node scripts\/plugin-state-dryrun\.mjs/.test(help.out) && bad.code === 2 && /unknown argument "--bogus"/.test(bad.err),
    `${help.code} ${bad.code} ${bad.err}`);
  const empty = dry(["--env-file", envFile]);
  const parsed = JSON.parse(empty.out || "null");
  check("dry run CLI: an empty env file, no plist, no settings: every fixture plugin off, in plugin order, as JSON",
    empty.code === 0 && Array.isArray(parsed) && parsed.map((row) => `${row.id}:${row.state}`).join(",") === "acme-beta:off,acme-alpha:off",
    `${empty.code} ${empty.out} ${empty.err}`);
  const none = runNode("plugin-state-dryrun.mjs", ["--root", path.join(TMP, "empty"), "--env-file", envFile], { env: dryEnv });
  check("dry run CLI: no plugins prints []", none.code === 0 && none.out === "[]\n", `${none.code} ${none.out} ${none.err}`);
  const fileEnv = path.join(TMP, "acme.env");
  fs.writeFileSync(fileEnv, "SCRIPTORIUM_PLUGIN_ACME_ALPHA=1\n");
  const fromFile = JSON.parse(dry(["--env-file", fileEnv]).out || "[]");
  check("dry run CLI: the env file's lines count (a manifest's own row is read only once it is in the schema: off here)",
    fromFile.find((row) => row.id === "acme-alpha")?.state === "off", JSON.stringify(fromFile));
  if (process.platform === "darwin") {
    const plist = path.join(TMP, "fixture.plist");
    const reports = "/Users/fixture-person/acme-reports";
    fs.writeFileSync(plist, [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict><key>Label</key><string>local.fixture.dryrun</string>',
      "<key>EnvironmentVariables</key><dict>",
      `<key>REPORTS_DIR</key><string>${reports}</string><key>PATH</key><string>/fixture/bin</string>`,
      "<key>REPORT_VIEWER_ACME_ALPHA</key><string>1</string>",
      "</dict></dict></plist>",
    ].join("\n"));
    const noEnv = path.join(TMP, "noenv.plist");
    fs.writeFileSync(noEnv, '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>x</string></dict></plist>');
    const run = dry(["--plist", plist, "--env-file", envFile]);
    const rows = JSON.parse(run.out || "[]");
    check("dry run CLI: a fixture plist through PlistBuddy: REPORTS_DIR (when:set) turns acme-beta on; the value is never printed",
      run.code === 0 && rows.find((row) => row.id === "acme-beta")?.state === "on" && !run.out.includes(reports) && !run.err.includes(reports),
      `${run.code} ${run.out} ${run.err}`);
    const plain = dry(["--plist", noEnv]);
    const missing = dry(["--plist", path.join(TMP, "gone.plist")]);
    check("dry run CLI: a plist with no EnvironmentVariables is an empty layer; a missing plist exits 1 naming it",
      plain.code === 0 && JSON.parse(plain.out).every((row) => row.state === "off") && missing.code === 1 && /no plist at /.test(missing.err),
      `${plain.code} ${plain.err} | ${missing.code} ${missing.err}`);
  }
  const token = "ab".repeat(32);
  const headerFile = path.join(TMP, "api-token.header");
  fs.writeFileSync(headerFile, `x-scriptorium-token: ${token}\n`, { mode: 0o600 });
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, token: req.headers["x-scriptorium-token"] || "" });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ version: 1, rows: [{ key: "integrations.wechat.enabled", stored: true }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/settings`;
  // Async (execFile): the fixture server answers from this process's event loop.
  const viaUrl = await new Promise((resolve) => {
    execFile(process.execPath,
      [path.join(SCRIPTS, "plugin-state-dryrun.mjs"), "--root", root, "--settings-url", url, "-H", `@${headerFile}`],
      { env: dryEnv, encoding: "utf8", timeout: 30_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout, err: stderr }));
  });
  await new Promise((resolve) => server.close(resolve));
  const urlRows = JSON.parse(viaUrl.out || "[]");
  check("dry run CLI: --settings-url GETs /api/settings once with the -H @file token; its stored true turns acme-beta on; the token never printed",
    viaUrl.code === 0 && seen.length === 1 && seen[0].method === "GET" && seen[0].url === "/api/settings" && seen[0].token === token
      && urlRows.find((row) => row.id === "acme-beta")?.reason === "settings" && !viaUrl.out.includes(token) && !viaUrl.err.includes(token),
    `${viaUrl.code} ${viaUrl.out} ${viaUrl.err} ${JSON.stringify(seen.map((s) => ({ ...s, token: s.token ? "set" : "" })))}`);
  const settingsFile = path.join(TMP, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ version: 1, integrations: { acmeAlpha: { enabled: true } } }));
  const viaFile = JSON.parse(dry(["--settings-file", settingsFile]).out || "[]");
  check("dry run CLI: --settings-file reads settings.json (a manifest's own enable key included)",
    viaFile.find((row) => row.id === "acme-alpha")?.state === "on", JSON.stringify(viaFile));
}

finish("probe-plugin-registry");
