#!/usr/bin/env node
// `npm run plugin:new -- <id>` (`node scripts/plugin-new.mjs <id> [--title
// <text>] [--order <int>] [--root <dir>]`, phase 3 increment 3.25,
// docs/agents/plugins.md "Writing a plugin"): scaffolds a new plugin that every
// registry, layering, lint and runner rule already accepts, off by default.
//
// It writes plugins/<id>/ and nothing else but plugins/index.js's lines for it:
//   manifest.js                    defaultEnabled false, its own enable row
//                                  (pluginSettingsKey/pluginEnvName), /api/<id>,
//                                  the client, styles.css and its unit probe
//   server/index.js                register(ctx): GET /api/<id>/status
//   client/index.js                activate(host): one top-bar chip
//                                  (host.topbar.addChip + createChip) that
//                                  shows the status count
//   styles.css                     the chip's accent (.<id>-widget, .<id>-toggle)
//   probes/probe-<id>-plugin.mjs   unit: the manifest, register, activate
//
// The id is refused (exit 2, nothing written) unless, in this order: it is a
// plugin id (lowercase words joined by dashes, at most 40 characters); no
// plugins/<id> exists; it is no reserved word (RESERVED_IDS); none of it,
// plugins-<id> and <id>-plugin is a probe name or owner the runners know
// (test/probes.json, the manifests' probes, a probe file: under --group plugins
// an id is read before a probe name); its enable key integrations.<camelId>.*
// and env name SCRIPTORIUM_PLUGIN_<ID> (either prefix) are no config row's,
// core's or a manifest's (two ids can share a camelId: acme-x1, acme-x-1);
// /api/<id> overlaps no core namespace and no other plugin's paths
// (plugin-paths.mjs, probe-plugin-registry's rule (c)); it is no manifest's
// terminal target or notification source; and the chip's element ids
// (<id>Widget, …) and classes (.<id>-widget, …) appear nowhere in public/ or
// another plugin's client.
//
// Then: a stale plugins/index.js is refused (exit 1: run `npm run
// plugins:index` first, so this run adds only its own lines); the files are
// written exclusively (wx); the new manifest must pass validateManifest with
// defaultEnabled false and its server and client entries must load; and
// `scripts/plugins-index.mjs --write --root <root>` adds the plugin to the
// index. Any failure after the first write removes plugins/<id> and restores
// the index (exit 1). The config schema, validator and index writer are this
// checkout's, whatever --root names. probe-plugin-scaffold runs it in a copy
// of the checkout and every validator there.
//
// Imports plugin-host.js (and so express), as plugin-state-dryrun.mjs does;
// nothing runs at import. Exit 0 created; 1 a write, index or self-check
// failure (rolled back) or a stale index; 2 usage or a refused id.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prefixTwin, rowSpellings, spellingIndex } from "../config/load.js";
import { SCHEMA } from "../config/schema.js";
import { CORE_NOTIFICATION_SOURCES, CORE_TERMINAL_TARGETS } from "../plugin-core.js";
import { pluginEnvName, pluginSettingsKey, validateManifest } from "../plugin-host.js";
import { coreNamespaces, coreRoutes, ownedPaths, segCovers, walk } from "./plugin-paths.mjs";
import { INDEX_FILE, PLUGIN_ID_RE, indexState, loadPlugins } from "./plugins-index.mjs";

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const USAGE = [
  "usage: node scripts/plugin-new.mjs <id> [--title <text>] [--order <int>] [--root <dir>]",
  "       npm run plugin:new -- <id> [--title <text>] [--order <int>]",
].join("\n");
const HELP = `${USAGE}

Scaffolds plugins/<id>/ (manifest, server and client entries, styles.css and a
unit probe), off by default, and adds it to plugins/index.js. --title defaults
to the id in words, --order to the highest manifest order + 10. See the header
of scripts/plugin-new.mjs and docs/agents/plugins.md "Writing a plugin".
`;
export const MAX_ID_LENGTH = 40;
const MAX_TITLE_LENGTH = 80;
// Ids a plugin may never take: core (plugin-core.js's own owner name, which
// claims every id), legacy (the FE host's owner of core's registrations),
// index (plugins/index.js), the terminal targets POST /api/terminals resolves
// itself and the notification sources only core owns.
export const RESERVED_IDS = Object.freeze([...new Set([
  "core", "legacy", "index", ...CORE_TERMINAL_TARGETS, ...CORE_NOTIFICATION_SOURCES,
])]);
// The element ids and classes widgets/chip.js's createChip gives a chip, and the
// classes a chip's stylesheet conventionally adds (whatsapp's -status).
const CHIP_ID_SUFFIXES = ["Widget", "Toggle", "Count", "Latest", "Dropdown", "Dnd"];
const CHIP_CLASS_SUFFIXES = ["widget", "toggle", "dropdown", "glyph", "count", "latest", "status"];

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value : []);
const rel = (root, file) => path.relative(root, file).split(path.sep).join("/");
const exists = (file) => {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
};
const isDirectory = (dir) => {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

// --- arguments ------------------------------------------------------------------

export function titleProblem(title) {
  if (typeof title !== "string" || !title.trim()) return "--title needs non-empty text";
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(title)) return "--title may not hold control characters or line breaks";
  if (title.length > MAX_TITLE_LENGTH) return `--title is longer than ${MAX_TITLE_LENGTH} characters`;
  return null;
}

// {id, title, order, root} (title and order null when not given), {help: true},
// or {error}.
export function parseArgs(argv) {
  const opts = { id: null, title: null, order: null, root: CHECKOUT };
  const ids = [];
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--title" || arg === "--order" || arg === "--root") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { error: `${arg} needs a value` };
      if (seen.has(arg)) return { error: `${arg} given twice` };
      seen.add(arg);
      i += 1;
      if (arg === "--title") {
        const problem = titleProblem(value);
        if (problem) return { error: problem };
        opts.title = value.trim();
      } else if (arg === "--order") {
        if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return { error: "--order needs an integer" };
        opts.order = Number(value);
      } else {
        opts.root = path.resolve(value);
      }
    } else if (arg.startsWith("-")) {
      return { error: `unknown option ${arg}` };
    } else {
      ids.push(arg);
    }
  }
  if (!ids.length) return { error: "name the plugin's id" };
  // npm eats an option it does not know (`npm run plugin:new acme --title X`
  // hands on acme X), so two words are most likely that.
  if (ids.length > 1) {
    return { error: `one id, not ${ids.length} (${ids.join(" ")}); through npm, options go after --: npm run plugin:new -- <id> --title <text>` };
  }
  opts.id = ids[0];
  return opts;
}

// --- the id ---------------------------------------------------------------------

// test/probes.json's entries ({} when the tree has none).
function coreProbeEntries(root) {
  try {
    const probes = JSON.parse(fs.readFileSync(path.join(root, "test", "probes.json"), "utf8")).probes;
    return isPlainObject(probes) ? probes : {};
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw new Error(`test/probes.json does not parse: ${error.message}`);
  }
}

// Every probe file named probe-<stem> in scripts/ or a plugins/*/probes/ dir.
function probeFiles(root, stem) {
  const out = [path.join(root, "scripts", `${stem}.mjs`)];
  let dirs = [];
  try {
    dirs = fs.readdirSync(path.join(root, "plugins"));
  } catch {
    dirs = [];
  }
  for (const dir of dirs) for (const ext of ["mjs", "py"]) out.push(path.join(root, "plugins", dir, "probes", `${stem}.${ext}`));
  return out.filter((file) => exists(file)).map((file) => rel(root, file));
}

function probeNameProblem(id, root, plugins) {
  const entries = coreProbeEntries(root);
  const owners = new Set(Object.values(entries).map((entry) => entry?.owner).filter((owner) => typeof owner === "string"));
  const pluginProbes = new Map();
  for (const plugin of plugins) {
    for (const tier of ["unit", "integration"]) for (const name of listOf(plugin.manifest.probes?.[tier])) pluginProbes.set(name, plugin.id);
  }
  // A plugin id names its probes to the runners (`probe-plugins-all.sh <id>`)
  // ahead of a probe of that name or of `plugins-<id>`.
  if (Object.hasOwn(entries, id)) return `${id} is a test/probes.json probe (scripts/probe-plugins-all.sh ${id} would run the plugin's instead)`;
  if (owners.has(id)) return `test/probes.json gives probes to a plugin ${id} (one not in this tree, or one being added)`;
  if (pluginProbes.has(id)) return `${id} is plugins/${pluginProbes.get(id)}'s probe`;
  if (Object.hasOwn(entries, `plugins-${id}`)) return `plugins-${id} is a test/probes.json probe (scripts/probe-plugins-all.sh ${id} names it)`;
  const probe = `${id}-plugin`;
  if (Object.hasOwn(entries, probe)) return `its probe name ${probe} is a test/probes.json probe`;
  if (pluginProbes.has(probe)) return `its probe name ${probe} is plugins/${pluginProbes.get(probe)}'s probe`;
  const files = probeFiles(root, `probe-${probe}`);
  if (files.length) return `its probe name ${probe} is taken: ${files.join(", ")}`;
  return null;
}

function configProblem(id, plugins) {
  const key = pluginSettingsKey(id);
  const space = key.slice(0, -".enabled".length);
  const keys = SCHEMA.map((row) => ({ key: row.key, where: "config/schema.js" }));
  const spellings = new Map([...spellingIndex(SCHEMA)].map(([name, row]) => [name, `config/schema.js ${row.key}`]));
  for (const plugin of plugins) {
    const m = plugin.manifest;
    const at = `plugins/${plugin.id}`;
    if (typeof m.settingsKey === "string") keys.push({ key: m.settingsKey, where: `${at} settingsKey` });
    for (const alias of listOf(m.enableAliases)) if (typeof alias?.env === "string") spellings.set(alias.env, `${at} enableAliases`);
    for (const [name, feature] of Object.entries(isPlainObject(m.features) ? m.features : {})) {
      if (typeof feature?.settingsKey === "string") keys.push({ key: feature.settingsKey, where: `${at} feature ${name}` });
      for (const alias of listOf(feature?.enableAliases)) if (typeof alias?.env === "string") spellings.set(alias.env, `${at} feature ${name}`);
    }
    for (const row of listOf(m.config)) {
      if (typeof row?.key !== "string" || typeof row.env !== "string") continue;
      keys.push({ key: row.key, where: `${at} config` });
      for (const name of rowSpellings(row)) spellings.set(name, `${at} config ${row.key}`);
    }
  }
  const taken = keys.find((entry) => entry.key === space || entry.key.startsWith(`${space}.`));
  if (taken) return `its enable key ${key} is in ${space}.*, which ${taken.where} already uses (${taken.key})`;
  const env = pluginEnvName(id);
  for (const name of [env, prefixTwin(env)]) {
    if (spellings.has(name)) return `its env name ${env} is taken: ${name} is ${spellings.get(name)}'s`;
  }
  return null;
}

function routeProblem(id, root, plugins) {
  const prefix = `/api/${id}`;
  const hit = coreNamespaces(coreRoutes(root)).find(([ns]) => segCovers(ns, prefix) || segCovers(prefix, ns));
  if (hit) return `${prefix} is in the core's ${hit[0]} (${hit[1].where})`;
  for (const plugin of plugins) {
    const owned = ownedPaths(plugin.manifest).find((entry) => segCovers(entry.path, prefix) || segCovers(prefix, entry.path));
    if (owned) return `${prefix} overlaps plugins/${plugin.id}'s ${owned.field} ${owned.path}`;
  }
  return null;
}

function ownerNameProblem(id, plugins) {
  for (const plugin of plugins) {
    if (listOf(plugin.manifest.terminalTargets).includes(id)) return `${id} is plugins/${plugin.id}'s terminal target type`;
    if (listOf(plugin.manifest.notifications?.sources).some((source) => source?.id === id)) {
      return `${id} is plugins/${plugin.id}'s notification source`;
    }
  }
  return null;
}

function feNameProblem(id, root) {
  const idRe = new RegExp(`(?<![\\w-])${id}(?:${CHIP_ID_SUFFIXES.join("|")})(?![\\w-])`);
  const classRe = new RegExp(`(?<![\\w-])${id}-(?:${CHIP_CLASS_SUFFIXES.join("|")})(?![\\w-])`);
  const files = walk(path.join(root, "public"), [".js", ".mjs", ".html", ".css"]).filter((file) => !rel(root, file).startsWith("public/vendor/"));
  let dirs = [];
  try {
    dirs = fs.readdirSync(path.join(root, "plugins")).sort();
  } catch {
    dirs = [];
  }
  for (const dir of dirs) {
    files.push(...walk(path.join(root, "plugins", dir, "client"), [".js", ".mjs"]));
    if (exists(path.join(root, "plugins", dir, "styles.css"))) files.push(path.join(root, "plugins", dir, "styles.css"));
  }
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    const match = idRe.exec(text) ?? classRe.exec(text);
    if (match) return `its chip's names are taken: ${rel(root, file)} has ${match[0]}`;
  }
  return null;
}

// Why `id` cannot be a new plugin in `root` (the checks in the header's order),
// or null. Throws when the tree's manifests cannot be loaded.
export async function idProblem(id, root = CHECKOUT) {
  if (typeof id !== "string" || !PLUGIN_ID_RE.test(id)) {
    return `${JSON.stringify(id)} is not a plugin id: lowercase words of letters and digits, the first starting with a letter, joined by single dashes (acme-chip)`;
  }
  if (id.length > MAX_ID_LENGTH) return `${id} is longer than ${MAX_ID_LENGTH} characters`;
  if (exists(path.join(root, "plugins", id))) return `plugins/${id} already exists`;
  if (RESERVED_IDS.includes(id)) return `${id} is reserved (${RESERVED_IDS.join(", ")})`;
  const plugins = await loadPlugins(root);
  return probeNameProblem(id, root, plugins)
    ?? configProblem(id, plugins)
    ?? routeProblem(id, root, plugins)
    ?? ownerNameProblem(id, plugins)
    ?? feNameProblem(id, root);
}

// --- the files --------------------------------------------------------------------

// `text` as comment lines `prefix`…, no wider than `width` (a longer word, or a
// `code span` with what follows it, stays whole); "\n" starts a paragraph, an
// empty one a blank comment line.
function wrap(prefix, text, width = 80) {
  const out = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.match(/`[^`]*`\S*|[^\s`]+(?:`[^`]*`\S*)?/g) ?? []) {
      if (line && prefix.length + line.length + 1 + word.length > width) {
        out.push(prefix + line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    out.push((prefix + line).trimEnd());
  }
  return out.join("\n");
}
const jsComment = (text) => wrap("// ", text);
function cssComment(text) {
  const lines = wrap("   ", text, 77).split("\n");
  lines[0] = `/* ${lines[0].slice(3)}`;
  lines[lines.length - 1] += " */";
  return lines.join("\n");
}

export function defaultTitle(id) {
  const words = id.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// The files of a new plugin, {path under plugins/<id>/: text}.
export function renderPlugin({ id, title = defaultTitle(id), order }) {
  const q = (value) => JSON.stringify(value);
  const key = pluginSettingsKey(id);
  const env = pluginEnvName(id);
  const probe = `${id}-plugin`;
  const route = `/api/${id}/status`;
  const by = `(generated by \`npm run plugin:new -- ${id}\``;
  const manifest = `${jsComment([
    `plugins/${id}/manifest.js — the ${id} plugin ${by}; docs/agents/plugins.md "The manifest"). Light: imports nothing (doctor, the dry run and plugins-index import it).`,
    "",
    "Off by default. Its enable row is its own `config` row below, which the server does not read yet: a manifest's rows are not merged into the resolver (plugins.md \"Open items\"). To turn it on today, move that row into config/schema.js (as google's and usage's enable rows are core's) and delete it here, run `node scripts/env-reference.mjs --write`, then add "
      + `\`probe: { env: { ${env}: "1" } }\` below for plugins-off's on-leg (probe-plugin-registry rule (i) reads a probe.env through config/schema.js rows only). ${env}=1 then turns it on.`,
  ].join("\n"))}
export default {
  id: ${q(id)},
  title: ${q(title)},
  platforms: ["darwin", "linux"],
  order: ${order},
  defaultEnabled: false,
  settingsKey: ${q(key)},
  config: [
    {
      key: ${q(key)},
      env: ${q(env)},
      type: "bool",
      default: false,
      scope: "integration",
      sources: ["process", "file", "settings"],
      restartRequired: true,
      doc: ${q(`Turns on the ${id} plugin (its top-bar chip). Unset: off.`)},
    },
  ],
  routePrefixes: [${q(`/api/${id}`)}],
  client: { entry: "client/index.js" },
  styles: "styles.css",
  probes: { unit: [${q(probe)}] },
};
`;
  const server = `${jsComment(`plugins/${id}/server/index.js — the ${id} plugin's server entry ${by}; docs/agents/plugins.md "\`ctx\`"). The host calls register(ctx) once per boot while the plugin is on; off, every path under the manifest's routePrefixes answers the host's 503 stub. Nothing runs at import (probe-plugin-layering rule (f)): timers go through ctx.timers, new state under ctx.statePath(name), core names through plugin-sdk.js.`)}
export function register(ctx) {
  ctx.router.get(${q(route)}, (_req, res) => {
    res.json({ ok: true, count: 0 });
  });
}
`;
  const client = `${jsComment(`plugins/${id}/client/index.js — the ${id} plugin's client entry ${by}; docs/agents/plugins.md "The FE plugin host"). activate(host) adds the top-bar chip, built with the createChip the loader hands build() (widgets/chip.js), and reads GET ${route} through host.api (core/api.js's apiFetch) once it is built and whenever the page returns. The loader runs this only while the server runs the plugin, so nothing reads the route otherwise. No imports and no DOM access at load: its probe imports it in Node.`)}
const ID = ${q(id)};
const TITLE = ${q(title)};
const GLYPH = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">'
  + '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2" /></svg>';

let chip = null;
let api = null;

function render(status) {
  const count = Number.isFinite(status?.count) ? status.count : 0;
  chip.setCount(count);
  chip.root.classList.toggle("has-notifs", count > 0);
  chip.root.hidden = false;
}

async function refresh() {
  if (!chip || !api) return;
  try {
    render(await api(${q(route)}, { expect: "object" }));
  } catch {
    // The host's 503 stub (the plugin went off), offline or restarting: keep
    // what is shown; the next return to the page reads again.
  }
}

export function activate(host) {
  api = host.api;
  const added = host.topbar.addChip({
    id: ID,
    order: 9500,
    build: ({ createChip }) => {
      chip = createChip({ id: ID, title: TITLE, glyph: GLYPH });
      void refresh();
      return chip.root;
    },
  });
  if (added) host.refreshOnReturn(() => refresh(), { id: ID });
}
`;
  const styles = `${cssComment(`plugins/${id}/styles.css — the ${id} chip's colours ${by}). The loader links it only while the plugin is on. The chip frame (.chip, .chip-toggle, the count pill) is core's, mauve by default; this retints it sky.`)}
.${id}-widget {
  border-color: color-mix(in srgb, var(--sky) 50%, var(--surface-1));
}

.${id}-toggle {
  color: var(--sky);
}

.${id}-toggle:hover,
.${id}-widget.open .${id}-toggle {
  background: color-mix(in srgb, var(--sky) 18%, transparent);
}

.${id}-widget .chip-count {
  background: var(--sky);
}
`;
  const probeFile = `${jsComment(`plugins/${id}/probes/probe-${probe}.mjs — unit probe for the ${id} plugin ${by}): the manifest's enable surface and the files it names, register(ctx) over a fake ctx (GET ${route}) and activate(host) over a fake host (one chip, one refresh on return). Pure: no server, no browser, no network (the manifest's probes.unit, so npm test runs it).`)}
import fs from "node:fs";
import path from "node:path";
import { check, finish } from "../../../scripts/probe-lib.mjs";
import { activate } from "../client/index.js";
import manifest from "../manifest.js";
import { register } from "../server/index.js";

process.env.PROBE_QUIET ??= "1";
const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const ID = ${q(id)};
const KEY = ${q(key)};
const PREFIX = ${q(`/api/${id}`)};
const STATUS = ${q(route)};

// --- manifest.js ---------------------------------------------------------------
const ownRow = (manifest.config ?? []).find((row) => row.key === KEY);
check(\`manifest: id \${ID}, off by default, enabled by its own config row (restartRequired)\`,
  manifest.id === ID && manifest.defaultEnabled === false && manifest.settingsKey === KEY
    && ownRow?.env === ${q(env)} && ownRow?.restartRequired === true,
  JSON.stringify({ id: manifest.id, defaultEnabled: manifest.defaultEnabled, settingsKey: manifest.settingsKey, ownRow }));
check(\`manifest: owns \${PREFIX}; its client entry, styles and probes exist in its dir\`,
  JSON.stringify(manifest.routePrefixes) === JSON.stringify([PREFIX])
    && [manifest.client?.entry, manifest.styles, ...(manifest.probes?.unit ?? []).map((name) => \`probes/probe-\${name}.mjs\`)]
      .every((rel) => typeof rel === "string" && fs.existsSync(path.join(PLUGIN_DIR, rel))),
  JSON.stringify({ routePrefixes: manifest.routePrefixes, client: manifest.client, styles: manifest.styles, probes: manifest.probes }));

// --- server/index.js: register(ctx) over a fake ctx ------------------------------
const routes = [];
const route = (method) => (routePath, ...handlers) => routes.push({ method, routePath, handlers });
register({ router: { get: route("get"), post: route("post"), postJson: route("postJson") } });
const status = routes.find((r) => r.method === "get" && r.routePath === STATUS);
let body = null;
status?.handlers.at(-1)({ query: {} }, { json: (value) => { body = value; } });
check(\`server: register(ctx) serves GET \${STATUS} ({ok, count}), every route under the prefix\`,
  Boolean(status) && body?.ok === true && body?.count === 0
    && routes.every((r) => r.routePath === PREFIX || r.routePath.startsWith(\`\${PREFIX}/\`)),
  JSON.stringify({ routes: routes.map((r) => \`\${r.method} \${r.routePath}\`), body }));

// --- client/index.js: activate(host) over a fake host ----------------------------
const chips = [];
const refreshers = [];
const fetched = [];
activate({
  id: ID,
  topbar: { addChip: (spec) => chips.push(spec) > 0 },
  refreshOnReturn: (fn, options) => refreshers.push({ fn, options }) > 0,
  api: async (url, options) => {
    fetched.push({ url, expect: options?.expect });
    return { ok: true, count: 2 };
  },
});
check(\`client: activate(host) adds the \${ID} chip (a build()) and one refresh on return\`,
  chips.length === 1 && chips[0].id === ID && typeof chips[0].build === "function"
    && refreshers.length === 1 && refreshers[0].options?.id === ID,
  JSON.stringify({ chips: chips.map((c) => c.id), refreshers: refreshers.length }));

// build({createChip}) and the status read through host.api, with a fake chip.
{
  const shown = { count: null, notifs: null };
  const root = { hidden: true, classList: { toggle: (name, on) => { if (name === "has-notifs") shown.notifs = on; } } };
  let made = null;
  const built = chips[0]?.build({
    createChip: (spec) => {
      made = spec;
      return { root, setCount: (count) => { shown.count = count; } };
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  check(\`client: build() makes the \${ID} chip and shows the status count (GET \${STATUS})\`,
    built === root && made?.id === ID && fetched[0]?.url === STATUS && fetched[0]?.expect === "object"
      && shown.count === 2 && shown.notifs === true && root.hidden === false,
    JSON.stringify({ made: made?.id, fetched, shown, hidden: root.hidden }));
}

finish(${q(`probe-${probe}`)});
`;
  return {
    "manifest.js": manifest,
    "server/index.js": server,
    "client/index.js": client,
    "styles.css": styles,
    [`probes/probe-${probe}.mjs`]: probeFile,
  };
}

// --- creating it ------------------------------------------------------------------

// The highest manifest order + 10 (10 with none): a new plugin registers last.
function nextOrder(plugins) {
  const orders = plugins.map((plugin) => plugin.manifest.order).filter(Number.isFinite);
  return orders.length ? Math.floor(Math.max(...orders)) + 10 : 10;
}

// The written plugin as its tools load it: the manifest valid and off, the
// server entry's register and the client entry's activate. Each import is
// fresh (a query per run), so a retry in one process never reads the module a
// rolled-back run left in the import cache.
let selfChecks = 0;
async function selfCheck(dir, id) {
  selfChecks += 1;
  const load = (file) => import(`${pathToFileURL(path.join(dir, file)).href}?self-check=${selfChecks}`);
  const manifest = (await load("manifest.js")).default;
  const problems = validateManifest(manifest);
  if (manifest?.id !== id) problems.push(`its id is ${JSON.stringify(manifest?.id)}, not ${id}`);
  if (manifest?.defaultEnabled !== false) problems.push("defaultEnabled is not false");
  if (typeof (await load("server/index.js")).register !== "function") problems.push("server/index.js exports no register");
  if (typeof (await load("client/index.js")).activate !== "function") problems.push("client/index.js exports no activate");
  if (problems.length) throw new Error(`the generated plugin does not check out: ${problems.join("; ")}`);
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

const stdio = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

// Scaffolds plugins/<id> in `root` and indexes it; the exit code (header).
export async function createPlugin({ id, title = null, order = null, root = CHECKOUT } = {}, io = stdio) {
  const fail = (code, text) => {
    io.err(`plugin-new: ${text}\n`);
    return code;
  };
  if (!isDirectory(root)) return fail(2, `--root ${root} is not a directory`);
  if (title !== null && titleProblem(title)) return fail(2, titleProblem(title));
  let state;
  try {
    const problem = await idProblem(id, root);
    if (problem) return fail(2, `refused: ${problem}. Nothing was written.`);
    state = await indexState(root);
  } catch (error) {
    return fail(1, `cannot read the plugins in ${root}: ${error?.message || error}`);
  }
  if (!state.fresh) {
    return fail(1, `${INDEX_FILE} is ${state.actual === null ? "missing" : "stale"} before anything is written: run`
      + " `npm run plugins:index` (and commit it) first, so this run adds only the new plugin's lines. Nothing was written.");
  }
  const files = renderPlugin({ id, title: title ?? defaultTitle(id), order: order ?? nextOrder(state.plugins) });
  const pluginsDir = path.join(root, "plugins");
  const dir = path.join(pluginsDir, id);
  const indexFile = path.join(root, INDEX_FILE);
  const madePluginsDir = !exists(pluginsDir);
  let madeDir = false;
  try {
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.mkdirSync(dir);
    madeDir = true;
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { flag: "wx", mode: 0o644 });
    }
    await selfCheck(dir, id);
    const index = spawnSync(process.execPath, [path.join(CHECKOUT, "scripts", "plugins-index.mjs"), "--write", "--root", root], {
      encoding: "utf8", timeout: 60_000,
    });
    if (index.stdout) io.out(index.stdout);
    if (index.stderr) io.err(index.stderr);
    if (index.status !== 0) throw new Error(`plugins-index --write exited ${index.status ?? index.signal ?? index.error}`);
    if (!fs.readFileSync(indexFile, "utf8").includes(`"./${id}/manifest.js"`)) throw new Error(`${INDEX_FILE} does not import plugins/${id}`);
  } catch (error) {
    const undone = [];
    try {
      if (madeDir) {
        fs.rmSync(dir, { recursive: true, force: true });
        undone.push(`removed plugins/${id}`);
      }
      if (madePluginsDir) fs.rmdirSync(pluginsDir);
      if (fs.existsSync(indexFile) && fs.readFileSync(indexFile, "utf8") !== state.actual) {
        writeAtomic(indexFile, state.actual);
        undone.push(`restored ${INDEX_FILE}`);
      }
    } catch (undo) {
      undone.push(`and the rollback failed: ${undo?.message || undo}`);
    }
    return fail(1, `${error?.message || error}${undone.length ? ` (${undone.join(", ")})` : ""}`);
  }
  io.out([
    `created plugins/${id}/ (off by default)${root === CHECKOUT ? "" : ` in ${root}`}:`,
    ...Object.keys(files).map((name) => `  plugins/${id}/${name}`),
    `  and its two imports and entry in ${INDEX_FILE}`,
    "next:",
    `  - fill in the stubs: server/index.js (routes under /api/${id}), client/index.js (the chip), styles.css and the probe`,
    "  - turn it on: its manifest's header says how (a config/schema.js row, env-reference, then its probe.env;",
    "    docs/agents/plugins.md \"Open items\")",
    `  - run its probe: scripts/probe-plugins-all.sh ${id}`,
    "  - gates: docs/agents/plugins.md \"Verification gates\", the plugins/** row (commit plugins/index.js with it)",
    "",
  ].join("\n"));
  return 0;
}

// npm takes an option it does not know before `--` as its own config
// (`npm run plugin:new acme --title=Acme` reaches here as just acme, the title
// left in npm_config_title), so under npm such an option is refused rather
// than scaffolded with its default: --root would land in this checkout.
function npmAteOptions(env = process.env) {
  if (env.npm_lifecycle_event !== "plugin:new") return [];
  return ["title", "order", "root"].filter((key) => env[`npm_config_${key}`] !== undefined);
}

async function main(argv) {
  const eaten = npmAteOptions();
  if (eaten.length) {
    const names = eaten.map((key) => `--${key}`).join(", ");
    process.stderr.write(`plugin-new: npm took ${names} as its own config, so it never got here; options go after --: npm run plugin:new -- <id> --title <text>\n${USAGE}\n`);
    return 2;
  }
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.error) {
    process.stderr.write(`plugin-new: ${opts.error}\n${USAGE}\n`);
    return 2;
  }
  return createPlugin(opts);
}

// Run only as the entry (an import runs nothing). Compared by realpath: node
// names the main module by its realpath, argv[1] as typed.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`plugin-new: ${error?.stack || error}\n`);
    process.exitCode = 1;
  }
}
