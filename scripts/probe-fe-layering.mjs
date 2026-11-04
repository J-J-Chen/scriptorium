#!/usr/bin/env node
// probe-fe-layering.mjs — pin the FE module-graph rules the June split installed
// and the 2026-09 refactor restored (docs/agents/refactor-history.md). Pure
// (acorn over the source, no server/browser), runs in well under a second, so it
// lives in scripts/probe-unit.sh's PROBES.
//
// It builds the import graph of public/js/**/*.js + public/app.js from static
// imports, re-export-from sources, and dynamic import("…") literals, then asserts:
//   (a) nothing under public/js/ imports keyboard.js — it is the top of the graph,
//       reached only by app.js; terminals.js gets handleNormalModeKey by injection.
//   (b) nothing under public/js/ imports ../app.js — deps flow downward, never up
//       into the composition root.
//   (c) core/** imports only within core/ — the leaf layer. One exemption:
//       core/html.js (the rendering primitive, 4.31b) imports its /vendor/
//       package; no other core file may import a /vendor/ URL.
//   (d) model/** imports only from ../core/* — pure queries over core.
//   (e) uiscale.js imports only within core/ — a leaf beside core; it emits a
//       ui-scale:changed event rather than importing terminals/requests.
//   (f) shared/** is import-free — the isomorphic models (linear-plan-model,
//       linear-inbox-model, wake-when) load standalone in a probe (Node) and in
//       the browser via the /shared/ mount, so no FE-only or Node-only edge may
//       sneak in.
//   (g) public/app.js registers exactly ONE document keydown listener — the
//       single overlay-ladder router (handleGlobalKeydown). A second one would
//       reintroduce the list-key split that router collapsed. Source-level
//       across the whole FE too: the only other document keydown listeners are
//       widgets/frame.js's shared dropdown closer and slack-reaction-tooltip.js's
//       capture-phase Escape for a visible tooltip (the allowed exceptions).
//   (h) the Reviews page modules (reviews-*.js) and the review xterm
//       (pr-review-terminal.js), under plugins/pr-reviews/client/legacy/
//       since 4.28b, own their pool and terminal: they never import the
//       workspace window manager chain (terminals.js, layout.js, window.js)
//       or keyboard.js/app.js — review sessions stay off the workspace hot
//       path, and the page's keys ride the one router by name (so (g) reads
//       the pr-reviews client too: no document keydown listener).
//   (i) nothing in public/** imports plugins/**, by /plugins/ URL or by a
//       relative path (phase 3 3.4): plugin-loader.js reaches a client only
//       through the computed import() of its /api/config URL, which no graph
//       sees.
//   (j) a plugin's client (plugins/<id>/client/**) imports only its own
//       client/** (the /plugins mount serves nothing else of its dir: never
//       its manifest.js or server/**), /js/core/** and /js/widgets/{frame,chip}.js by
//       their absolute URLs, shared/**, and exactly the /js/… modules
//       scripts/fixtures/fe-legacy-imports.json lists for <id> (never
//       keyboard.js, app.js or plugin-loader.js): the coupling the legacy
//       trees 4.28b moved into client/legacy/ kept, which replaced the
//       manifests' client.legacyModules. Each budget entry is imported by that
//       client, is not already allowed (core, frame, chip) and names a module
//       in public/, and no list grows against the merge-base (a budget that
//       only shrinks). Absolute /js/… URLs are the same module instances the
//       shell loaded; a relative path into public/ is not (the browser serves
//       public/ at /), and a bare, URL or computed specifier is refused.
//   (k) an integration's opener module reaches the shell only through the FE
//       plugin host (3.5): the linear plugin's legacy/linear-client.js
//       (openInLinearApp; public/js until 4.28b) is imported by that plugin's
//       client only (plugins/linear/client/**: the linear opener's openUrl
//       and Linear's own legacy modules), never by a shell module such as
//       wake.js or app.js, which ask pluginHost.openers, or another plugin.
//       Also run on synthetic edges.
//   (l) the Slack FE (plugins/slack/client/**: its legacy tree, moved out of
//       public/js in 4.28b) is imported by that client only, never by a shell
//       module (app.js, search.js, settings-page.js, wake.js reach it through
//       the plugin host's pages, openers and the slack.notifications service)
//       or another plugin, so a server with the plugin off fetches none of it.
//       The Slack leaves left in public/js are exactly the emoji picker, its
//       model and slack-message-text.js (Linear's reactions reuse the picker):
//       imported by the slack client, each other and the shared-leaf importer
//       (Linear's reactions -> the picker) only, so no Slack module moves back
//       into the shell. Also run on synthetic edges.
//   (m) core/html.js is the only module that imports /vendor/lit-html/**
//       (4.31b): everything else renders through core/html.js's re-exports.
//   (n) retired (4.28b): the Google FE (widgets/gmail.js, widgets/gcal.js)
//       moved to plugins/google/client/legacy/widgets/, where rules (i) and
//       (j) keep every shell module and every other plugin from importing it.
//   (o) the import cycles (4.28a): every strongly connected component of two
//       or more modules equals an entry of scripts/fixtures/fe-scc-budget.json
//       by its exact module set (today the window-manager four; 4.29 broke
//       Slack's Messages sixteen). A new or grown cycle fails; one that shrank
//       or broke fails until its entry is cut (the budget only shrinks). A
//       module that must reach up the graph emits a core/bus.js event instead,
//       or, in the Slack Messages family, calls slack-messages-controller.js's
//       messagesCtl (rule (r)). Also run on synthetic graphs.
//   (p) core/bus.js names: every on()/emit() of the bus names a literal event
//       in BUS_EVENTS, and each listed event has a handler and an emitter.
//       Also run on synthetic sources.
//   (q) the Reviews FE (reviews-*.js, pr-review-terminal.js,
//       widgets/pr-reviews.js, plugins/pr-reviews/client/legacy/ since 4.28b,
//       none left in public/js) is loaded by the pr-reviews plugin's client
//       only (3.16): imported by plugins/pr-reviews/client/** and the family
//       itself, never by a shell module or another plugin, so a server with
//       the plugin off fetches none of it. Also run on synthetic edges.
//   (r) the Slack Messages controller's names (4.29): every messagesCtl.<name>
//       names an entry of SLACK_MESSAGES_CALLS (never a computed one), and
//       each entry is registered exactly once by a literal
//       provideSlackMessagesCalls({...}) in a module slack-messages.js loads,
//       and called at least once; messagesCtl is never destructured, passed
//       on or re-exported. Also run on synthetic sources.
//   (s) the state slices' writes (4.30): per file and slice, the set() calls
//       and in-place writes (an assignment, update or delete under
//       <slice>.get().<field>, a mutating array method, Object.assign) from
//       any file but the slice's owner equal
//       scripts/fixtures/fe-slice-writes.json exactly, so they never grow
//       and a removed one lowers the budget. A slice is read only as
//       <slice>.get().<field>. Also run on synthetic sources.
//   (t) the key table (4.33, public/js/core/keymap.js): core's rows plus
//       every plugin's host.keys.bind key read from its client's source
//       (scripts/keymap-plugin-keys.mjs) have no collision (findCollisions:
//       no two rows of one context whose keys and `when` overlap, unless the
//       earlier can hand the key on or the later is a `*` default it does
//       not cover; no command or leader key shadowed in a context that
//       delegates to it; no main-page key an always-on ladder rung takes
//       first; no main-page row or delegated letter an earlier step of the
//       router (global, list or normal, fallback) takes first), every plugin
//       key is readable (any keys.bind the static reader cannot read fails)
//       and accepted, "," then "?" is the help key and "?" alone stays the
//       slack plugin's. Also run on synthetic rows and fixture trees.
// The graph covers public/js/** + public/app.js + plugins/*/client/**; (a)
// and (b) hold for the clients too. (i) and (j) also run on fixture trees
// (temp dirs, fictional acme ids) so neither passes vacuously while plugins/
// holds no client.
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve, relative, sep } from "node:path";
import * as acorn from "acorn";
import { check, finish, tmpDir } from "./probe-lib.mjs";
import { LEGACY_IMPORTS_FILE, legacyImportAllowed, parseLegacyImports, readLegacyImports } from "./fe-legacy-imports.mjs";
import { resolveBase } from "./probe-lint-ratchet.mjs";
import { BUS_EVENTS } from "../public/js/core/bus.js";
import { CORE_BINDINGS, findCollisions, pluginBinding } from "../public/js/core/keymap.js";
import { pluginKeyTable, readPluginKeys } from "./keymap-plugin-keys.mjs";

const ROOT = "public";
const toPosix = (p) => p.split(sep).join("/");

function walk(dir, out) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "vendor" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".js")) out.push(p);
  }
  return out;
}

// Map an import specifier to a root-relative posix path, or null for a bare
// package / URL we do not own. A browser URL: "/shared/x.js" and
// "/plugins/<id>/x.js" are their repo-root dirs (the server's mounts), any
// other "/x" is public/x ("/js/x.js" is public/js/x.js).
function resolveSpecifier(fromFile, spec, root = ".") {
  if (typeof spec !== "string") return null;
  if (spec.startsWith("/")) {
    const target = /^\/(?:shared|plugins)\//.test(spec) ? "." + spec : join(ROOT, "." + spec);
    return toPosix(relative(root, resolve(root, target)));
  }
  if (spec.startsWith(".")) return toPosix(relative(root, resolve(root, dirname(fromFile), spec)));
  return null; // bare specifier (a vendor package) — not part of our graph
}

function walkAst(node, visit) {
  if (!node || typeof node.type !== "string") return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walkAst(child, visit));
    else if (value && typeof value.type === "string") walkAst(value, visit);
  }
}

// Every raw specifier in a file (static, re-export, literal import()); with
// {computed: true} a computed import() adds null.
function importsOf(file, { computed = false } = {}) {
  const src = readFileSync(file, "utf8");
  let ast;
  try {
    ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    check(`cannot parse ${file}`, false, error.message);
    return [];
  }
  const specs = [];
  for (const node of ast.body) {
    if (node.type === "ImportDeclaration" && node.source) specs.push(node.source.value);
    else if (
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
      node.source
    ) {
      specs.push(node.source.value);
    }
  }
  walkAst(ast, (n) => {
    if (n.type === "ImportExpression" && n.source && n.source.type === "Literal") {
      specs.push(n.source.value);
    } else if (computed && n.type === "ImportExpression") {
      const literal = n.source?.type === "TemplateLiteral" && n.source.expressions.length === 0;
      specs.push(literal ? n.source.quasis[0].value.cooked : null);
    }
  });
  return specs;
}

const jsFiles = walk(join(ROOT, "js"), []).map(toPosix);
const APP = toPosix(join(ROOT, "app.js"));
const KEYBOARD = "public/js/keyboard.js";
// plugins/<id>/client/**/*.js under root (posix, root-relative).
function clientFiles(root) {
  const dir = join(root, "plugins");
  if (!existsSync(dir)) return [];
  const out = [];
  for (const id of readdirSync(dir).sort()) {
    const client = join(dir, id, "client");
    if (id.startsWith(".") || !existsSync(client) || !statSync(client).isDirectory()) continue;
    for (const file of walk(client, [])) out.push(toPosix(relative(root, file)));
  }
  return out;
}
const pluginClientFiles = clientFiles(".");

const graph = new Map(); // posixFile -> resolved (repo-relative) import targets
for (const file of [...jsFiles, APP, ...pluginClientFiles]) {
  graph.set(
    file,
    importsOf(file).map((spec) => ({ spec, to: resolveSpecifier(file, spec) })),
  );
}

const under = (file, dir) => file === dir || file.startsWith(`${dir}/`);
const HTML_PRIMITIVE = "public/js/core/html.js";

for (const file of [...jsFiles, ...pluginClientFiles]) {
  const edges = graph.get(file);

  // (a) keyboard.js has no importer below it.
  for (const e of edges) {
    check(
      `(a) ${file} does not import keyboard.js`,
      e.to !== KEYBOARD,
      `imports "${e.spec}"`,
    );
  }

  // (b) no up-edge into the composition root.
  for (const e of edges) {
    check(`(b) ${file} does not import app.js`, e.to !== APP, `imports "${e.spec}"`);
  }

  // (c) core/** is the leaf: imports resolve within core/ only, except that
  //     core/html.js imports its /vendor/ package.
  if (under(file, "public/js/core")) {
    for (const e of edges) {
      check(
        `(c) core file ${file} imports only within core/`,
        (e.to !== null && under(e.to, "public/js/core"))
          || (file === HTML_PRIMITIVE && typeof e.spec === "string" && e.spec.startsWith("/vendor/")
            && e.to !== null && under(e.to, "public/vendor")),
        `imports "${e.spec}"${e.to ? ` -> ${e.to}` : " (bare/unowned)"}`,
      );
    }
  }

  // (d) model/** imports core only.
  if (under(file, "public/js/model")) {
    for (const e of edges) {
      check(
        `(d) model file ${file} imports only from core/`,
        e.to !== null && under(e.to, "public/js/core"),
        `imports "${e.spec}"${e.to ? ` -> ${e.to}` : " (bare/unowned)"}`,
      );
    }
  }

  // (e) uiscale.js is a leaf beside core: imports only within core/.
  if (file === "public/js/uiscale.js") {
    for (const e of edges) {
      check(
        `(e) uiscale.js imports only within core/`,
        e.to !== null && under(e.to, "public/js/core"),
        `imports "${e.spec}"${e.to ? ` -> ${e.to}` : " (bare/unowned)"}`,
      );
    }
  }
}

// (m) lit-html has one importer, core/html.js (4.31b). By resolved path, so a
//     relative path into public/vendor/ counts too.
const litImporters = [...graph.entries()]
  .filter(([, edges]) => edges.some((e) => e.to !== null && under(e.to, "public/vendor/lit-html")))
  .map(([file]) => file)
  .sort();
check(
  "(m) core/html.js is the only module that imports /vendor/lit-html/**",
  litImporters.length === 1 && litImporters[0] === HTML_PRIMITIVE,
  `importers: ${litImporters.join(", ") || "(none)"}`,
);

// (f) shared/** is import-free: the isomorphic models must carry no import edge
//     (not even a bare specifier) so a probe can load them standalone and the
//     browser can serve them from the /shared/ mount.
const SHARED = "shared";
const sharedFiles = existsSync(SHARED) ? walk(SHARED, []).map(toPosix) : [];
for (const file of sharedFiles) {
  const specs = importsOf(file);
  check(
    `(f) shared file ${file} is import-free`,
    specs.length === 0,
    specs.length ? `imports ${specs.map((s) => `"${s}"`).join(", ")}` : undefined,
  );
}

// (g) app.js registers exactly ONE document keydown listener (the single
//     overlay-ladder router). A text scan — the AST would also match a listener
//     on any object, and this rule is specifically about `document`.
const appSrc = readFileSync(APP, "utf8");
const keydownListeners = (
  appSrc.match(/document\.addEventListener\(\s*["'`]keydown["'`]/g) || []
).length;
check(
  "(g) app.js has exactly one document keydown listener",
  keydownListeners === 1,
  `found ${keydownListeners}`,
);

// (g, source level) No FE module beyond app.js's router adds a document
//     keydown listener. The allowed exceptions predate the Reviews page and run
//     before the router: widgets/frame.js's dropdown closer (it marks what it
//     consumed) and slack-reaction-tooltip.js's capture-phase Escape, which only
//     dismisses a visible tooltip. A text scan per file, like (g), plugin
//     clients included (the tooltip moved into the slack plugin's legacy tree
//     in 4.28b): any other object's listener is fine, `document` is not.
const ROUTER_EXCEPTIONS = new Map([
  [APP, 1],
  ["public/js/widgets/frame.js", 1],
  ["plugins/slack/client/legacy/slack-reaction-tooltip.js", 1],
]);
for (const file of [...jsFiles, APP, ...pluginClientFiles]) {
  const count = (readFileSync(file, "utf8").match(/document\.addEventListener\(\s*["'`]keydown["'`]/g) || []).length;
  const allowed = ROUTER_EXCEPTIONS.get(file) ?? 0;
  check(
    `(g) ${file} adds no extra document keydown listener`,
    count <= allowed,
    `found ${count}, allowed ${allowed}`,
  );
}

// (h) Reviews modules never import the workspace window-manager chain.
const REVIEWS_FORBIDDEN = new Map([
  ["public/js/terminals.js", "terminals.js"],
  ["public/js/layout.js", "layout.js"],
  ["public/js/window.js", "window.js"],
  [KEYBOARD, "keyboard.js"],
  [APP, "app.js"],
]);
const REVIEWS_LEGACY = "plugins/pr-reviews/client/legacy";
const reviewsFiles = pluginClientFiles.filter((file) =>
  new RegExp(`^${REVIEWS_LEGACY}/reviews-[^/]+\\.js$`).test(file) || file === `${REVIEWS_LEGACY}/pr-review-terminal.js`);
for (const file of reviewsFiles) {
  for (const e of graph.get(file)) {
    check(
      `(h) ${file} does not import ${REVIEWS_FORBIDDEN.get(e.to) ?? e.to}`,
      !REVIEWS_FORBIDDEN.has(e.to),
      `imports "${e.spec}"`,
    );
  }
}
// (g) for the pr-reviews client, the Reviews FE included since 4.28b moved it
//     out of public/js (the source-level scan above reads public/ only): the
//     page's keys ride the one router, so no document keydown listener.
for (const file of pluginClientFiles.filter((f) => f.startsWith("plugins/pr-reviews/client/"))) {
  const count = (readFileSync(file, "utf8").match(/document\.addEventListener\(\s*["'`]keydown["'`]/g) || []).length;
  check(`(g) ${file} adds no document keydown listener`, count === 0, `found ${count}`);
}

// (k) Integration opener modules: imported only by their plugin's client and their own family.
const LINEAR_OPENER = "plugins/linear/client/legacy/linear-client.js";
const INTEGRATION_OPENERS = [
  {
    module: LINEAR_OPENER,
    owns: (file) => file.startsWith("plugins/linear/client/"),
  },
];
function ruleKProblems(edgesByFile) {
  const out = [];
  for (const [file, edges] of edgesByFile) {
    for (const e of edges) {
      const opener = INTEGRATION_OPENERS.find((entry) => entry.module === e.to);
      if (opener && !opener.owns(file)) {
        out.push(`(k) ${file} imports "${e.spec}": an integration opener; ask the FE plugin host (core/plugin-host.js)`);
      }
    }
  }
  return out;
}
{
  const problems = ruleKProblems(graph);
  check("(k) no shell module imports an integration opener module", problems.length === 0, problems.join("; "));
  check("(k) the opener modules it polices exist", INTEGRATION_OPENERS.every((entry) => graph.has(entry.module)));
  const mutated = new Map([
    ["public/js/wake.js", [{ spec: "/plugins/linear/client/legacy/linear-client.js", to: LINEAR_OPENER }]],
    ["plugins/linear/client/legacy/linear-inbox.js", [{ spec: "./linear-client.js", to: LINEAR_OPENER }]],
    ["plugins/linear/client/index.js", [{ spec: "./legacy/linear-client.js", to: LINEAR_OPENER }]],
    [APP, [{ spec: "../plugins/linear/client/legacy/linear-client.js", to: LINEAR_OPENER }]],
    ["plugins/acme-notes/client/index.js", [{ spec: "/plugins/linear/client/legacy/linear-client.js", to: LINEAR_OPENER }]],
  ]);
  const caught = ruleKProblems(mutated);
  check("(k) synthetic wake.js, app.js and another plugin's -> linear-client.js edges fail; Linear's own module and its plugin client pass",
    caught.length === 3 && caught[0].startsWith("(k) public/js/wake.js imports") && caught[1].startsWith(`(k) ${APP} imports`)
      && caught[2].startsWith("(k) plugins/acme-notes/client/index.js imports"), caught.join("; "));
}

// (l) The Slack FE: the slack plugin's client tree (its legacy modules since
//     4.28b) is imported only by itself; the Slack leaves left in public/js
//     only by that client, each other and their shared-leaf importer.
const SLACK_CLIENT = "plugins/slack/client/";
const SLACK_PUBLIC_LEAVES = ["public/js/slack-emoji-picker-model.js", "public/js/slack-emoji-picker.js", "public/js/slack-message-text.js"];
// Shared leaves another integration may reuse: [importer, Slack module].
const SLACK_SHARED_LEAVES = [["plugins/linear/client/legacy/linear-issue-reactions.js", "public/js/slack-emoji-picker.js"]];
function ruleLProblems(edgesByFile) {
  const out = [];
  for (const [file, edges] of edgesByFile) {
    if (file.startsWith(SLACK_CLIENT)) continue;
    for (const e of edges) {
      if (e.to?.startsWith(SLACK_CLIENT)) {
        out.push(`(l) ${file} imports "${e.spec}": the Slack FE loads through the slack plugin's client; ask the FE plugin host (core/plugin-host.js)`);
      } else if (SLACK_PUBLIC_LEAVES.includes(e.to) && !SLACK_PUBLIC_LEAVES.includes(file)
        && !SLACK_SHARED_LEAVES.some(([from, to]) => from === file && to === e.to)) {
        out.push(`(l) ${file} imports "${e.spec}": a Slack leaf only the slack plugin's client and SLACK_SHARED_LEAVES import; ask the FE plugin host (core/plugin-host.js)`);
      }
    }
  }
  return out;
}
{
  const problems = ruleLProblems(graph);
  check("(l) no shell module or other plugin imports the Slack FE (only the slack plugin's client, the public Slack leaves and their shared-leaf importer)", problems.length === 0, problems.join("; "));
  const publicSlack = jsFiles.filter((file) => /^public\/js\/(?:widgets\/)?slack[^/]*\.js$/.test(file)).sort();
  check("(l) the Slack modules left in public/js are exactly the emoji picker, its model and slack-message-text.js (the rest is the slack plugin's client)",
    JSON.stringify(publicSlack) === JSON.stringify(SLACK_PUBLIC_LEAVES), publicSlack.join(", "));
  check("(l) the modules it polices exist (the legacy tree, its public leaves, the slack plugin's client)",
    graph.has(`${SLACK_CLIENT}legacy/widgets/slack.js`) && graph.has(`${SLACK_CLIENT}legacy/slack-messages.js`)
      && SLACK_PUBLIC_LEAVES.every((file) => graph.has(file)) && graph.has(`${SLACK_CLIENT}index.js`));
  const mutated = new Map([
    ["public/js/search.js", [{ spec: "/plugins/slack/client/legacy/widgets/slack.js", to: "plugins/slack/client/legacy/widgets/slack.js" }]],
    ["public/js/settings-page.js", [{ spec: "./slack-message-text.js", to: "public/js/slack-message-text.js" }]],
    [APP, [{ spec: "../plugins/slack/client/legacy/slack-search.js", to: "plugins/slack/client/legacy/slack-search.js" }]],
    ["plugins/linear/client/legacy/linear-issue-reactions.js", [{ spec: "/js/slack-emoji-picker.js", to: "public/js/slack-emoji-picker.js" }]],
    ["public/js/wake.js", [{ spec: "./slack-emoji-picker.js", to: "public/js/slack-emoji-picker.js" }]],
    ["public/js/slack-emoji-picker.js", [{ spec: "./slack-emoji-picker-model.js", to: "public/js/slack-emoji-picker-model.js" }]],
    ["plugins/slack/client/legacy/slack-messages.js", [{ spec: "./slack-messages-keys.js", to: "plugins/slack/client/legacy/slack-messages-keys.js" }]],
    ["plugins/slack/client/legacy/widgets/slack.js", [{ spec: "/js/slack-message-text.js", to: "public/js/slack-message-text.js" }]],
    ["plugins/slack/client/index.js", [{ spec: "./legacy/slack-search.js", to: "plugins/slack/client/legacy/slack-search.js" }]],
    ["plugins/acme-notes/client/index.js", [{ spec: "/plugins/slack/client/legacy/slack-messages.js", to: "plugins/slack/client/legacy/slack-messages.js" }]],
  ]);
  const caught = ruleLProblems(mutated);
  check("(l) synthetic search.js, settings-page.js, app.js, wake.js and another plugin's -> Slack FE edges fail; the emoji picker's shared leaf, the public leaves, the legacy tree and the slack client pass",
    caught.length === 5 && caught[0].startsWith("(l) public/js/search.js imports") && caught[1].startsWith("(l) public/js/settings-page.js imports \"./slack-message-text.js\": a Slack leaf")
      && caught[2].startsWith(`(l) ${APP} imports`) && caught[3].startsWith("(l) public/js/wake.js imports \"./slack-emoji-picker.js\": a Slack leaf")
      && caught[4].startsWith("(l) plugins/acme-notes/client/index.js imports"), caught.join("; "));
}

// (o) Import cycles: every strongly connected component of two or more modules
//     equals an entry of the budget, by its exact module set. A new or grown
//     cycle fails; one that shrank or broke fails until its entry is cut to
//     match (a ratchet: the budget only shrinks).
const SCC_BUDGET_FILE = "scripts/fixtures/fe-scc-budget.json";
// Tarjan over the files in the map; an edge to a file outside it is ignored.
function sccsOf(edgesByFile) {
  let next = 0;
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const out = [];
  const visit = (file) => {
    index.set(file, next);
    low.set(file, next);
    next += 1;
    stack.push(file);
    onStack.add(file);
    for (const { to } of edgesByFile.get(file)) {
      if (!edgesByFile.has(to)) continue;
      if (!index.has(to)) {
        visit(to);
        low.set(file, Math.min(low.get(file), low.get(to)));
      } else if (onStack.has(to)) {
        low.set(file, Math.min(low.get(file), index.get(to)));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    const scc = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      scc.push(member);
    } while (member !== file);
    if (scc.length > 1) out.push(scc.sort());
  };
  for (const file of edgesByFile.keys()) if (!index.has(file)) visit(file);
  return out;
}
// Named entries of two or more modules, no module in two entries (nor twice in one).
function budgetIsWellFormed(budget) {
  if (!Array.isArray(budget)) return false;
  const shapes = budget.every((entry) => typeof entry?.name === "string" && Array.isArray(entry.modules)
    && entry.modules.length > 1 && entry.modules.every((m) => typeof m === "string"));
  if (!shapes) return false;
  const all = budget.flatMap((entry) => entry.modules);
  return new Set(all).size === all.length;
}
function ruleOProblems(edgesByFile, budget) {
  const setKey = (modules) => [...modules].sort().join(" ");
  const actual = sccsOf(edgesByFile);
  const budgeted = new Set(budget.map((entry) => setKey(entry.modules)));
  const exact = new Set(actual.map(setKey));
  const out = [];
  for (const scc of actual) {
    if (budgeted.has(setKey(scc))) continue;
    const overlapping = budget.filter((entry) => entry.modules.some((m) => scc.includes(m)));
    const covered = new Set(overlapping.flatMap((entry) => entry.modules));
    const joined = scc.filter((m) => !covered.has(m));
    if (!overlapping.length) {
      out.push(`(o) a new import cycle: ${scc.join(", ")}; break it (core/bus.js, or move the shared code down) rather than budget it`);
    } else if (joined.length || overlapping.length > 1) {
      const names = overlapping.map((entry) => `"${entry.name}"`).join(" and ");
      out.push(`(o) the cycle ${names} grew${joined.length ? `: ${joined.join(", ")} joined` : " into one"}; break the new edge rather than grow the budget`);
    } else {
      const left = overlapping[0].modules.filter((m) => !scc.includes(m));
      out.push(`(o) the cycle "${overlapping[0].name}" shrank (${left.join(", ")} left it): cut its budget entry to ${scc.length} modules`);
    }
  }
  for (const entry of budget) {
    if (exact.has(setKey(entry.modules))) continue;
    if (actual.some((scc) => scc.some((m) => entry.modules.includes(m)))) continue; // reported above
    out.push(`(o) the cycle "${entry.name}" is gone: delete its budget entry`);
  }
  return out;
}
// (q) The Reviews FE: imported only by the pr-reviews plugin's client and the family itself.
const isReviewsFamily = (file) => /^plugins\/pr-reviews\/client\/legacy\/reviews-[^/]+\.js$/.test(file)
  || file === `${REVIEWS_LEGACY}/pr-review-terminal.js` || file === `${REVIEWS_LEGACY}/widgets/pr-reviews.js`;
// The family's names under public/js, where it lived until 4.28b.
const isOldReviewsPath = (file) => /^public\/js\/(?:reviews-[^/]+|pr-review-terminal|widgets\/pr-reviews)\.js$/.test(file);
function ruleQProblems(edgesByFile) {
  const out = [];
  for (const [file, edges] of edgesByFile) {
    if (file.startsWith("plugins/pr-reviews/client/") || isReviewsFamily(file)) continue;
    for (const e of edges) {
      if (!isReviewsFamily(e.to)) continue;
      out.push(`(q) ${file} imports "${e.spec}": the Reviews FE loads through the pr-reviews plugin's client; ask the FE plugin host (core/plugin-host.js)`);
    }
  }
  return out;
}
{
  const { sccs: budget } = JSON.parse(readFileSync(SCC_BUDGET_FILE, "utf8"));
  check(`(o) ${SCC_BUDGET_FILE} lists named, disjoint cycles of two or more modules`, budgetIsWellFormed(budget));
  // Two cycles never share a module, so overlapping entries only hide a stale
  // one: [ab, abc] would pass while ab is the cycle, and again once c rejoins.
  check("(o) synthetic: an overlapping or duplicated budget is refused",
    !budgetIsWellFormed([{ name: "ab", modules: ["a", "b"] }, { name: "abc", modules: ["a", "b", "c"] }])
      && !budgetIsWellFormed([{ name: "ab", modules: ["a", "b"] }, { name: "ab2", modules: ["b", "a"] }])
      && !budgetIsWellFormed([{ name: "aa", modules: ["a", "a"] }])
      && budgetIsWellFormed([{ name: "ab", modules: ["a", "b"] }, { name: "cd", modules: ["c", "d"] }]));
  const wellFormed = budgetIsWellFormed(budget);
  const problems = wellFormed ? ruleOProblems(graph, budget) : [];
  check("(o) every import cycle matches its budget entry exactly (no new, grown, shrunk or gone cycle)", problems.length === 0, problems.join("; "));
  const edges = (pairs) => {
    const map = new Map(["a", "b", "c", "d"].map((f) => [f, []]));
    for (const [from, to] of pairs) map.get(from).push({ spec: to, to });
    return map;
  };
  const ab = { name: "ab", modules: ["a", "b"] };
  const cases = [
    ["an exact cycle passes", edges([["a", "b"], ["b", "a"], ["b", "c"]]), [ab], null],
    ["a new cycle fails", edges([["a", "b"], ["b", "a"], ["c", "d"], ["d", "c"]]), [ab], /^\(o\) a new import cycle: c, d;/],
    ["a grown cycle fails", edges([["a", "b"], ["b", "c"], ["c", "a"]]), [ab], /^\(o\) the cycle "ab" grew: c joined;/],
    ["two cycles joined fail", edges([["a", "b"], ["b", "a"], ["c", "d"], ["d", "c"], ["b", "c"], ["c", "b"]]),
      [ab, { name: "cd", modules: ["c", "d"] }], /^\(o\) the cycle "ab" and "cd" grew into one;/],
    ["a shrunk cycle fails until its entry is cut", edges([["a", "b"], ["b", "a"]]),
      [{ name: "abc", modules: ["a", "b", "c"] }], /^\(o\) the cycle "abc" shrank \(c left it\): cut its budget entry to 2 modules$/],
    ["a broken cycle fails until its entry is deleted", edges([["a", "b"]]), [ab], /^\(o\) the cycle "ab" is gone: delete its budget entry$/],
  ];
  for (const [label, synthetic, synthBudget, expected] of cases) {
    const caught = ruleOProblems(synthetic, synthBudget);
    check(`(o) synthetic: ${label}`, expected ? caught.length === 1 && expected.test(caught[0]) : caught.length === 0, caught.join("; "));
  }
}

// (p) core/bus.js names: every on()/emit() of the bus names a literal event in
//     its BUS_EVENTS, and each listed event has at least one on() and one
//     emit(), so a renamed or dead event fails here, not on the first click.
const BUS = "public/js/core/bus.js";
// The bus calls in one source: [{kind: "on"|"emit", name: string|null}].
function busCallsOf(file, src) {
  const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });
  const locals = new Map(); // local identifier -> "on" | "emit"
  const namespaces = new Set();
  for (const node of ast.body) {
    if (node.type !== "ImportDeclaration" || resolveSpecifier(file, node.source.value) !== BUS) continue;
    for (const spec of node.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier") namespaces.add(spec.local.name);
      else if (spec.type === "ImportSpecifier" && ["on", "emit"].includes(spec.imported.name)) locals.set(spec.local.name, spec.imported.name);
    }
  }
  const calls = [];
  walkAst(ast, (n) => {
    if (n.type !== "CallExpression") return;
    let kind = null;
    if (n.callee.type === "Identifier") kind = locals.get(n.callee.name) || null;
    else if (n.callee.type === "MemberExpression" && n.callee.object.type === "Identifier" && namespaces.has(n.callee.object.name)
      && !n.callee.computed && ["on", "emit"].includes(n.callee.property.name)) kind = n.callee.property.name;
    if (!kind) return;
    const arg = n.arguments[0];
    calls.push({ kind, name: arg?.type === "Literal" && typeof arg.value === "string" ? arg.value : null });
  });
  return calls;
}
function rulePProblems(callsByFile, names) {
  const out = [];
  const seen = { on: new Set(), emit: new Set() };
  for (const [file, calls] of callsByFile) {
    for (const call of calls) {
      if (call.name === null) out.push(`(p) ${file}: a bus ${call.kind}() with a computed name; name the event literally`);
      else if (!names.includes(call.name)) out.push(`(p) ${file}: ${call.kind}("${call.name}") is not in core/bus.js BUS_EVENTS`);
      else seen[call.kind].add(call.name);
    }
  }
  for (const name of names) {
    if (!seen.on.has(name)) out.push(`(p) "${name}" has no on() handler`);
    if (!seen.emit.has(name)) out.push(`(p) "${name}" is never emitted`);
  }
  return out;
}
{
  const callsByFile = new Map();
  for (const file of graph.keys()) {
    if (file !== BUS) callsByFile.set(file, busCallsOf(file, readFileSync(file, "utf8")));
  }
  const problems = rulePProblems(callsByFile, BUS_EVENTS);
  check("(p) every bus on()/emit() names a BUS_EVENTS event, and every event has a handler and an emitter", problems.length === 0, problems.join("; "));
  check("(p) the bus is in use (a vacuous pass would prove nothing)", [...callsByFile.values()].some((calls) => calls.length > 0));
  const synthetic = new Map([
    ["public/js/acme-low.js", busCallsOf("public/js/acme-low.js",
      'import { emit as send } from "./core/bus.js";\nsend("acme:open");\nsend("acme:nope");\nconst n = "acme:open";\nsend(n);\n')],
    ["public/js/acme-high.js", busCallsOf("public/js/acme-high.js",
      'import * as bus from "/js/core/bus.js";\nbus.on("acme:open", () => {});\nfunction on() {}\non("acme:unrelated");\n')],
  ]);
  const caught = rulePProblems(synthetic, ["acme:open", "acme:dead"]);
  check("(p) synthetic: an unlisted name, a computed name, and a listed event never handled or emitted fail; renamed and namespace imports are read, a same-named local is not",
    caught.length === 4 && caught[0] === '(p) public/js/acme-low.js: emit("acme:nope") is not in core/bus.js BUS_EVENTS'
      && caught[1] === "(p) public/js/acme-low.js: a bus emit() with a computed name; name the event literally"
      && caught[2] === '(p) "acme:dead" has no on() handler' && caught[3] === '(p) "acme:dead" is never emitted', caught.join("; "));
}
// (r) The Slack Messages controller's names: every messagesCtl.<name> is a
//     SLACK_MESSAGES_CALLS entry, and each entry is registered exactly once
//     (a literal provideSlackMessagesCalls({...})) by a module the entry
//     slack-messages.js loads, and called somewhere, so a typo, an
//     unregistered call or a dropped provider import fails here, not on the
//     first click. Only messagesCtl.<name> reaches the controller's calls: a
//     destructure, a hand-off, a namespace import, import() or a re-export
//     would hide names from this rule, so each fails.
const SLACK_CONTROLLER = "plugins/slack/client/legacy/slack-messages-controller.js";
const SLACK_MESSAGES_ENTRY = "plugins/slack/client/legacy/slack-messages.js";
// The controller's SLACK_MESSAGES_CALLS, read from its source: since 4.28b it
// is the slack plugin's client module, which a core probe never imports
// (probe-plugin-layering (e)), and no module imports the list, so it is no
// longer exported (deexport-internal). The names when its top-level const is a
// literal Object.freeze([...]) (or plain array) of strings, else null.
function slackMessagesCallsOf(src) {
  const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });
  for (const node of ast.body) {
    const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declaration?.type !== "VariableDeclaration") continue;
    const decl = declaration.declarations.find((d) => d.id.type === "Identifier" && d.id.name === "SLACK_MESSAGES_CALLS");
    if (!decl) continue;
    const frozen = decl.init?.type === "CallExpression" && decl.init.callee.type === "MemberExpression"
      && decl.init.callee.object.name === "Object" && decl.init.callee.property.name === "freeze";
    const list = frozen ? decl.init.arguments[0] : decl.init;
    if (list?.type !== "ArrayExpression") return null;
    const names = list.elements.map((el) => (el?.type === "Literal" && typeof el.value === "string" ? el.value : null));
    return names.every((name) => name !== null) ? names : null;
  }
  return null;
}
const SLACK_MESSAGES_CALLS = slackMessagesCallsOf(readFileSync(SLACK_CONTROLLER, "utf8")) ?? [];
check(`(r) ${SLACK_CONTROLLER} declares SLACK_MESSAGES_CALLS as a literal list of names`, SLACK_MESSAGES_CALLS.length > 0);
check("(r) synthetic: a computed or spread SLACK_MESSAGES_CALLS is not read as names",
  slackMessagesCallsOf('export const SLACK_MESSAGES_CALLS = Object.freeze(["a", ...more]);') === null
    && slackMessagesCallsOf("export const SLACK_MESSAGES_CALLS = names();") === null
    && JSON.stringify(slackMessagesCallsOf('export const SLACK_MESSAGES_CALLS = ["a", "b"];')) === '["a","b"]'
    && JSON.stringify(slackMessagesCallsOf('const SLACK_MESSAGES_CALLS = Object.freeze(["a"]);')) === '["a"]');
// The controller uses in one source: {calls: [name|null], provides: [name|null],
// stray: [what]}.
function controllerUsesOf(file, src) {
  const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });
  const fromController = (node) => typeof node.source?.value === "string" && resolveSpecifier(file, node.source.value) === SLACK_CONTROLLER;
  const locals = new Map(); // local identifier -> "messagesCtl" | "provideSlackMessagesCalls"
  const uses = { calls: [], provides: [], stray: [] };
  for (const node of ast.body) {
    if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && fromController(node)) {
      uses.stray.push("a re-export of the controller");
    }
    if (node.type !== "ImportDeclaration" || !fromController(node)) continue;
    for (const spec of node.specifiers) {
      if (spec.type !== "ImportSpecifier") uses.stray.push("a default or namespace import of the controller; import { messagesCtl }");
      else if (["messagesCtl", "provideSlackMessagesCalls"].includes(spec.imported.name)) locals.set(spec.local.name, spec.imported.name);
    }
  }
  // walkAst visits a parent before its children, so these hold each
  // identifier that is a member's object or not a reference at all.
  const memberObjects = new Set();
  const notRefs = new Set();
  walkAst(ast, (n) => {
    if (n.type === "ImportExpression" && fromController(n)) uses.stray.push("an import() of the controller");
    if (n.type === "MemberExpression") {
      memberObjects.add(n.object);
      if (!n.computed) notRefs.add(n.property);
    } else if (["Property", "MethodDefinition", "PropertyDefinition"].includes(n.type) && !n.computed && !n.shorthand) {
      notRefs.add(n.key);
    } else if (n.type === "ImportSpecifier") {
      notRefs.add(n.imported).add(n.local);
    }
    if (n.type === "Identifier" && locals.get(n.name) === "messagesCtl" && !memberObjects.has(n) && !notRefs.has(n)) {
      uses.stray.push("messagesCtl used as a value (destructured, passed or stored); write messagesCtl.<name>");
    }
    if (n.type === "MemberExpression" && n.object.type === "Identifier" && locals.get(n.object.name) === "messagesCtl") {
      uses.calls.push(n.computed ? null : n.property.name);
    } else if (n.type === "CallExpression" && n.callee.type === "Identifier" && locals.get(n.callee.name) === "provideSlackMessagesCalls") {
      const arg = n.arguments[0];
      if (arg?.type !== "ObjectExpression") uses.provides.push(null);
      else for (const prop of arg.properties) uses.provides.push(prop.type === "Property" && !prop.computed ? (prop.key.name ?? prop.key.value) : null);
    }
  });
  return uses;
}
// Every module `start` loads, itself included.
function loadedFrom(edges, start) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length) {
    for (const { to } of edges.get(queue.shift()) ?? []) {
      if (to && !seen.has(to)) {
        seen.add(to);
        queue.push(to);
      }
    }
  }
  return seen;
}
function ruleRProblems(usesByFile, names, loaded) {
  const out = [];
  const called = new Set();
  const providedBy = new Map();
  for (const [file, uses] of usesByFile) {
    for (const name of uses.calls) {
      if (name === null) out.push(`(r) ${file}: a computed messagesCtl[...] call; name it`);
      else if (!names.includes(name)) out.push(`(r) ${file}: messagesCtl.${name} is not in SLACK_MESSAGES_CALLS`);
      else called.add(name);
    }
    for (const what of uses.stray) out.push(`(r) ${file}: ${what}`);
    for (const name of uses.provides) {
      if (name === null) out.push(`(r) ${file}: provideSlackMessagesCalls() without a literal {name} object`);
      else if (!names.includes(name)) out.push(`(r) ${file}: provides "${name}", not in SLACK_MESSAGES_CALLS`);
      else if (providedBy.has(name)) out.push(`(r) "${name}" is provided by ${providedBy.get(name)} and ${file}`);
      else providedBy.set(name, file);
    }
  }
  for (const name of names) {
    if (!providedBy.has(name)) out.push(`(r) "${name}" is never provided`);
    if (!called.has(name)) out.push(`(r) "${name}" is never called`);
  }
  for (const file of new Set(providedBy.values())) {
    if (!loaded.has(file)) out.push(`(r) ${file} provides calls but ${SLACK_MESSAGES_ENTRY} never loads it`);
  }
  return out;
}
{
  const usesByFile = new Map();
  for (const file of graph.keys()) {
    if (file !== SLACK_CONTROLLER) usesByFile.set(file, controllerUsesOf(file, readFileSync(file, "utf8")));
  }
  const problems = ruleRProblems(usesByFile, SLACK_MESSAGES_CALLS, loadedFrom(graph, SLACK_MESSAGES_ENTRY));
  check("(r) every messagesCtl.<name> is a SLACK_MESSAGES_CALLS entry, each provided exactly once by a module slack-messages.js loads and called; nothing else reaches the controller", problems.length === 0, problems.join("; "));
  check("(r) the controller is in use (a vacuous pass would prove nothing)",
    graph.has(SLACK_CONTROLLER) && [...usesByFile.values()].some((uses) => uses.calls.length > 0));
  const low = "plugins/slack/client/legacy/slack-acme-low.js";
  const high = "plugins/slack/client/legacy/slack-acme-high.js";
  const synthetic = new Map([
    [low, controllerUsesOf(low,
      'import { messagesCtl as up } from "./slack-messages-controller.js";\nup.acmeOpen();\nup.acmeNope();\nup[name]();\nconst { acmeOpen: grab } = up;\nhandOff(up);\nimport("./slack-messages-controller.js");\nconst messagesCtl = {};\nmessagesCtl.acmeUnrelated();\n')],
    [high, controllerUsesOf(high,
      'import { provideSlackMessagesCalls } from "/plugins/slack/client/legacy/slack-messages-controller.js";\nimport * as ctl from "./slack-messages-controller.js";\nexport { messagesCtl } from "./slack-messages-controller.js";\nfunction acmeOpen() {}\nprovideSlackMessagesCalls({ acmeOpen, acmeOpen2: acmeOpen });\nprovideSlackMessagesCalls({ acmeOpen });\n')],
  ]);
  const caught = ruleRProblems(synthetic, ["acmeOpen", "acmeDead"], new Set([low]));
  const expected = [
    `(r) ${low}: messagesCtl.acmeNope is not in SLACK_MESSAGES_CALLS`,
    `(r) ${low}: a computed messagesCtl[...] call; name it`,
    `(r) ${low}: messagesCtl used as a value (destructured, passed or stored); write messagesCtl.<name>`,
    `(r) ${low}: messagesCtl used as a value (destructured, passed or stored); write messagesCtl.<name>`,
    `(r) ${low}: an import() of the controller`,
    `(r) ${high}: a default or namespace import of the controller; import { messagesCtl }`,
    `(r) ${high}: a re-export of the controller`,
    `(r) ${high}: provides "acmeOpen2", not in SLACK_MESSAGES_CALLS`,
    `(r) "acmeOpen" is provided by ${high} and ${high}`,
    '(r) "acmeDead" is never provided',
    '(r) "acmeDead" is never called',
    `(r) ${high} provides calls but ${SLACK_MESSAGES_ENTRY} never loads it`,
  ];
  check("(r) synthetic: an unlisted, a computed, a destructured, a handed-off, a twice-provided and a dead name, import(), a namespace import, a re-export and an unloaded provider fail; a renamed import is read, a same-named local is not",
    caught.length === expected.length && caught.every((problem, i) => problem === expected[i]), caught.join("; "));
}
// (s) Writes to a state slice from outside its owner (4.30). core/state.js's
//     slices are read as <slice>.get().<field> and written with
//     <slice>.set({...}) or by changing a nested object or array in place
//     (an assignment, destructuring and for-in/of targets included, ++/--,
//     delete, a mutating array method, Object.assign), named through get()
//     or through a local holding a piece of it (bound
//     from get(), from an accessor scripts/fixtures/fe-slice-writes.json
//     lists, by for-of, or as an array callback's element). Each field has an
//     owner module there. Per file and slice, the writes to fields that file
//     does not own equal the file's budget there exactly: a new write fails,
//     and a removed one fails until its count is lowered (the budget only
//     shrinks). A read or write of a field its slice lacks, an assignment
//     through get(), holding get()'s view or the slice in a variable (or
//     exporting it), a patch that is not a literal, a re-export and an
//     import() of core/state.js
//     fail, since each would hide a write or a typo. Not seen: a piece of a
//     slice handed to another function and written there, and a copy's
//     elements (filter/slice) written later.
const STATE_MODULE = "public/js/core/state.js";
const SLICE_WRITES_FILE = "scripts/fixtures/fe-slice-writes.json";
// The slices core/state.js exports once 4.30 is done.
const SLICE_COUNT = 4;
const MUTATING_METHODS = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"]);
const ELEMENT_METHODS = new Set(["find", "findLast", "at"]);
const ITERATION_METHODS = new Set(["forEach", "find", "findLast", "filter", "some", "every", "map", "flatMap", "findIndex", "findLastIndex"]);
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// The slices a state module exports, `export const <name> = createSlice("<name>",
// { <fields> })`: Map(name -> [field]).
function slicesOf(src) {
  const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });
  const slices = new Map();
  for (const node of ast.body) {
    if (node.type !== "ExportNamedDeclaration" || node.declaration?.type !== "VariableDeclaration") continue;
    for (const decl of node.declaration.declarations) {
      if (decl.init?.type !== "CallExpression" || decl.init.callee.name !== "createSlice") continue;
      const fields = decl.init.arguments[1]?.type === "ObjectExpression"
        ? decl.init.arguments[1].properties.map((prop) => (prop.type === "Property" && !prop.computed ? prop.key.name ?? prop.key.value : null))
        : [null];
      slices.set(decl.id.name, fields);
    }
  }
  return slices;
}
// Like walkAst, with each node's parent.
function walkAstWithParent(node, visit, parent = null) {
  if (!node || typeof node.type !== "string") return;
  visit(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
    const value = node[key];
    if (Array.isArray(value)) value.forEach((child) => walkAstWithParent(child, visit, node));
    else if (value && typeof value.type === "string") walkAstWithParent(value, visit, node);
  }
}
function patternNames(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === "Identifier") out.push(pattern);
  else if (pattern.type === "ObjectPattern") pattern.properties.forEach((prop) => patternNames(prop.type === "RestElement" ? prop.argument : prop.value, out));
  else if (pattern.type === "ArrayPattern") pattern.elements.forEach((element) => patternNames(element, out));
  else if (pattern.type === "AssignmentPattern") patternNames(pattern.left, out);
  else if (pattern.type === "RestElement") patternNames(pattern.argument, out);
  return out;
}
// One source's slice writes: {writes: [{slice, field}], problems: [text]}.
// `accessors`: function name -> "<slice>.<field>" its result is a piece of.
// The helpers below share one context: the file, its slices and accessors,
// the slices' local names, each node's parent, the tainted locals and the
// writes and problems found so far.
function sliceWritesOf(file, src, slices, accessors = {}) {
  const ast = acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });
  const ctx = {
    file, slices, accessors, writes: [], problems: [], locals: new Map(), tainted: new Map(),
    fromState: (node) => typeof node.source?.value === "string" && resolveSpecifier(file, node.source.value) === STATE_MODULE,
  };
  stateImportsOf(ctx, ast);
  parentsAndNonRefs(ctx, ast);
  if (!ctx.locals.size && !Object.keys(accessors).length) return { writes: ctx.writes, problems: ctx.problems };
  ctx.bindingOf = bindingResolver(ctx.parents);
  Object.assign(ctx, pieceResolver(ctx));
  taintPieces(ctx);
  for (const [n, parent] of ctx.parents) {
    countWrite(ctx, n);
    checkSliceUse(ctx, n, parent);
  }
  return { writes: ctx.writes, problems: ctx.problems };
}
// ctx.locals: local name -> slice, from the file's imports of core/state.js.
function stateImportsOf(ctx, ast) {
  for (const node of ast.body) {
    if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && ctx.fromState(node)) {
      ctx.problems.push(`(s) ${ctx.file}: re-exports core/state.js; import the slices from it directly`);
    }
    if (node.type !== "ImportDeclaration" || !ctx.fromState(node)) continue;
    for (const spec of node.specifiers) {
      if (spec.type !== "ImportSpecifier") ctx.problems.push(`(s) ${ctx.file}: a default or namespace import of core/state.js; import the slices by name`);
      else if (ctx.slices.has(spec.imported.name)) ctx.locals.set(spec.local.name, spec.imported.name);
    }
  }
}
// ctx.parents: node -> parent; ctx.notRefs: the identifiers that are no
// reference (a member's property, a key, a specifier's names).
function parentsAndNonRefs(ctx, ast) {
  ctx.parents = new Map();
  ctx.notRefs = new Set();
  walkAstWithParent(ast, (n, parent) => {
    ctx.parents.set(n, parent);
    if (n.type === "MemberExpression" && !n.computed) ctx.notRefs.add(n.property);
    else if (["Property", "MethodDefinition", "PropertyDefinition"].includes(n.type) && !n.computed && !n.shorthand) ctx.notRefs.add(n.key);
    else if (n.type === "ImportSpecifier") ctx.notRefs.add(n.imported).add(n.local);
    else if (n.type === "ExportSpecifier") {
      // `export { x }` hands x on (acorn makes `exported` the same node then);
      // only a re-export from another module names no local.
      if (n.exported !== n.local) ctx.notRefs.add(n.exported);
      if (parent?.source) ctx.notRefs.add(n.local);
    }
    if (n.type === "ImportExpression" && ctx.fromState(n)) ctx.problems.push(`(s) ${ctx.file}: an import() of core/state.js; import the slices statically`);
  });
}
// Name resolution by function scope (block scopes are not split): an
// identifier -> "<scope start>:<name>" of its declaration, or null.
function bindingResolver(parents) {
  const scopeOf = (node) => {
    let at = parents.get(node);
    while (at && !FUNCTION_TYPES.has(at.type) && at.type !== "Program") at = parents.get(at);
    return at;
  };
  const declared = new Map(); // scope node -> Set(name)
  const declare = (scope, id) => {
    if (!declared.has(scope)) declared.set(scope, new Set());
    declared.get(scope).add(id.name);
  };
  for (const [n] of parents) {
    if (FUNCTION_TYPES.has(n.type)) n.params.forEach((param) => patternNames(param).forEach((id) => declare(n, id)));
    else if (n.type === "VariableDeclarator") patternNames(n.id).forEach((id) => declare(scopeOf(n), id));
    else if (n.type === "CatchClause") patternNames(n.param).forEach((id) => declare(scopeOf(n), id));
  }
  return (id) => {
    for (let scope = FUNCTION_TYPES.has(parents.get(id)?.type) && parents.get(id).params.includes(id) ? parents.get(id) : scopeOf(id); scope; scope = scope.type === "Program" ? null : scopeOf(scope)) {
      if (declared.get(scope)?.has(id.name)) return `${scope.start}:${id.name}`;
    }
    return null;
  };
}
// sliceCall: the slice a `<slice>.get()` call reads, or null. pieceOf: the
// slice piece ({slice, field}) an expression evaluates to, or null.
function pieceResolver(ctx) {
  const { locals, accessors, tainted, bindingOf } = ctx;
  const sliceCall = (node) => node?.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed
    && node.callee.object.type === "Identifier" && locals.has(node.callee.object.name) && node.callee.property.name === "get" ? locals.get(node.callee.object.name) : null;
  const accessorPiece = (name) => {
    const [slice, field] = String(accessors[name] || "").split(".");
    return slice ? { slice, field } : null;
  };
  const pieceOf = (node) => {
    if (!node) return null;
    if (node.type === "ChainExpression") return pieceOf(node.expression);
    if (node.type === "MemberExpression") {
      const slice = sliceCall(node.object);
      if (slice) return { slice, field: node.computed ? null : node.property.name };
      return pieceOf(node.object);
    }
    if (node.type === "CallExpression") {
      if (node.callee.type === "Identifier" && Object.hasOwn(accessors, node.callee.name)) return accessorPiece(node.callee.name);
      if (node.callee.type === "MemberExpression" && !node.callee.computed && ELEMENT_METHODS.has(node.callee.property.name)) return pieceOf(node.callee.object);
      return null;
    }
    if (node.type === "Identifier") return tainted.get(bindingOf(node)) ?? null;
    if (node.type === "LogicalExpression") return pieceOf(node.left) ?? pieceOf(node.right);
    if (node.type === "ConditionalExpression") return pieceOf(node.consequent) ?? pieceOf(node.alternate);
    return null;
  };
  return { sliceCall, pieceOf };
}
// [identifiers, the piece they are bound to] for a node that binds locals, or
// null: a declarator, a plain assignment, a for-of's left, an iteration
// callback's element.
function pieceBinding(ctx, n) {
  if (n.type === "VariableDeclarator") return [patternNames(n.id), ctx.pieceOf(n.init)];
  if (n.type === "AssignmentExpression" && n.operator === "=" && n.left.type === "Identifier") return [[n.left], ctx.pieceOf(n.right)];
  if (n.type === "ForOfStatement") {
    return [n.left.type === "VariableDeclaration" ? n.left.declarations.flatMap((decl) => patternNames(decl.id)) : patternNames(n.left), ctx.pieceOf(n.right)];
  }
  if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && !n.callee.computed && ITERATION_METHODS.has(n.callee.property.name)
    && FUNCTION_TYPES.has(n.arguments[0]?.type)) {
    return [patternNames(n.arguments[0].params[0]), ctx.pieceOf(n.callee.object)];
  }
  return null;
}
// ctx.tainted: every local bound to a slice piece, to a fixpoint (a local
// bound from a tainted one is tainted too).
function taintPieces(ctx) {
  const taint = (ids, piece) => {
    let grew = false;
    for (const id of ids) {
      const binding = ctx.bindingOf(id);
      if (binding && !ctx.tainted.has(binding)) {
        ctx.tainted.set(binding, piece);
        grew = true;
      }
    }
    return grew;
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const [n] of ctx.parents) {
      const bound = pieceBinding(ctx, n);
      if (bound?.[1]) grew = taint(bound[0], bound[1]) || grew;
    }
  }
}
// The members a pattern assigns: `[a[i], a[j]] = ...`, `({ k: o.k } = ...)`.
function patternTargets(pattern, out = []) {
  if (!pattern) return out;
  if (pattern.type === "MemberExpression") out.push(pattern);
  else if (pattern.type === "ObjectPattern") pattern.properties.forEach((prop) => patternTargets(prop.type === "RestElement" ? prop.argument : prop.value, out));
  else if (pattern.type === "ArrayPattern") pattern.elements.forEach((element) => patternTargets(element, out));
  else if (pattern.type === "AssignmentPattern") patternTargets(pattern.left, out);
  else if (pattern.type === "RestElement") patternTargets(pattern.argument, out);
  return out;
}
// The members an assignment (destructuring included), a for-in/of head,
// ++/-- or delete writes.
function writeTargets(n) {
  if (n.type === "AssignmentExpression") return patternTargets(n.left);
  if ((n.type === "ForOfStatement" || n.type === "ForInStatement") && n.left.type !== "VariableDeclaration") return patternTargets(n.left);
  if (n.type === "UpdateExpression" && n.argument.type === "MemberExpression") return [n.argument];
  if (n.type === "UnaryExpression" && n.operator === "delete" && n.argument.type === "MemberExpression") return [n.argument];
  return [];
}
// The object a mutating array method or Object.assign changes in place, or null.
function mutatedObject(n) {
  if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression") return null;
  if (!n.callee.computed && MUTATING_METHODS.has(n.callee.property.name)) return n.callee.object;
  if (n.callee.object.name === "Object" && n.callee.property.name === "assign") return n.arguments[0];
  return null;
}
// The writes the node makes to slice pieces; an assignment through get() is a problem.
function countWrite(ctx, n) {
  for (const target of writeTargets(n)) {
    const piece = ctx.pieceOf(target);
    if (!piece) continue;
    if (ctx.sliceCall(target.object) && !target.computed) {
      ctx.problems.push(`(s) ${ctx.file}: assigns ${target.object.callee.object.name}.get().${target.property.name}; write it with set()`);
    } else if (piece.field !== null) ctx.writes.push(piece);
  }
  const mutated = mutatedObject(n);
  const piece = mutated && ctx.pieceOf(mutated);
  if (piece && piece.field !== null) ctx.writes.push(piece);
}
function fieldOk(ctx, slice, field, where) {
  if (field === null) ctx.problems.push(`(s) ${ctx.file}: ${where} with a computed field; name the field`);
  else if (!ctx.slices.get(slice)?.includes(field)) ctx.problems.push(`(s) ${ctx.file}: ${where} names "${field}", which ${slice} does not have`);
  else return true;
  return false;
}
// A use of an imported slice: .get().<field>, .set({...}), .subscribe() or .name.
function checkSliceUse(ctx, n, parent) {
  if (n.type !== "Identifier" || !ctx.locals.has(n.name) || ctx.notRefs.has(n)) return;
  const slice = ctx.locals.get(n.name);
  const method = parent?.type === "MemberExpression" && parent.object === n && !parent.computed ? parent.property.name : null;
  const outer = method && ctx.parents.get(parent);
  const call = outer?.type === "CallExpression" && outer.callee === parent ? outer : null;
  if (method === "set" && call) checkSetPatch(ctx, n.name, slice, call);
  else if (method === "get" && call) checkGetRead(ctx, n.name, slice, call);
  else if (method !== "subscribe" && method !== "name") {
    ctx.problems.push(`(s) ${ctx.file}: uses ${n.name} other than as ${n.name}.get().<field>, .set({...}) or .subscribe()`);
  }
}
function checkSetPatch(ctx, name, slice, call) {
  const patch = call.arguments[0];
  if (call.arguments.length !== 1 || patch.type !== "ObjectExpression") {
    ctx.problems.push(`(s) ${ctx.file}: ${name}.set() without a literal {field: value} patch`);
    return;
  }
  for (const prop of patch.properties) {
    const field = prop.type === "Property" && !prop.computed ? prop.key.name ?? prop.key.value : null;
    if (fieldOk(ctx, slice, field, `${name}.set()`)) ctx.writes.push({ slice, field });
  }
}
function checkGetRead(ctx, name, slice, call) {
  const member = ctx.parents.get(call);
  if (member?.type !== "MemberExpression" || member.object !== call) ctx.problems.push(`(s) ${ctx.file}: holds ${name}.get()'s view; read ${name}.get().<field>`);
  else fieldOk(ctx, slice, member.computed ? null : member.property.name, `${name}.get()`);
}
// The fixture's own problems: a field without an owner, an owner or an
// accessor naming a field core/state.js does not have.
function sliceFixtureProblems(slices, budget) {
  const out = [];
  const owners = budget.owners || {};
  for (const [slice, fields] of slices) {
    for (const field of fields) {
      if (field === null) out.push(`(s) ${slice}'s initial value is not a literal of named fields`);
      else if (!owners[slice]?.[field]) out.push(`(s) ${slice}.${field} has no owner in ${SLICE_WRITES_FILE}`);
    }
  }
  for (const [slice, fieldOwners] of Object.entries(owners)) {
    for (const field of Object.keys(fieldOwners)) {
      if (!slices.get(slice)?.includes(field)) out.push(`(s) ${SLICE_WRITES_FILE} names an owner for ${slice}.${field}, which core/state.js does not have`);
    }
  }
  for (const [name, piece] of Object.entries(budget.accessors || {})) {
    const [slice, field] = piece.split(".");
    if (!slices.get(slice)?.includes(field)) out.push(`(s) ${SLICE_WRITES_FILE}: accessor ${name} names ${piece}, which core/state.js does not have`);
  }
  return out;
}
function ruleSProblems(results, slices, budget) {
  const out = sliceFixtureProblems(slices, budget);
  const owners = budget.owners || {};
  const counted = new Map(); // "file\0slice" -> n
  for (const [file, { writes, problems }] of results) {
    out.push(...problems);
    for (const { slice, field } of writes) {
      if (owners[slice]?.[field] === file) continue;
      const key = `${file}\0${slice}`;
      counted.set(key, (counted.get(key) ?? 0) + 1);
    }
  }
  const budgeted = new Map();
  for (const [file, perSlice] of Object.entries(budget.writes || {})) {
    for (const [slice, n] of Object.entries(perSlice)) budgeted.set(`${file}\0${slice}`, n);
  }
  for (const key of new Set([...counted.keys(), ...budgeted.keys()])) {
    const [file, slice] = key.split("\0");
    const n = counted.get(key) ?? 0;
    const allowed = budgeted.get(key) ?? 0;
    if (n > allowed) out.push(`(s) ${file} writes ${slice} fields it does not own ${n} time(s); the budget is ${allowed}`);
    else if (n < allowed) out.push(`(s) ${file} writes ${slice} fields it does not own ${n} time(s), under its budget of ${allowed}; lower ${SLICE_WRITES_FILE} to ${n}`);
  }
  return out;
}
{
  const slices = slicesOf(readFileSync(STATE_MODULE, "utf8"));
  const budget = JSON.parse(readFileSync(SLICE_WRITES_FILE, "utf8"));
  const results = new Map();
  for (const file of graph.keys()) results.set(file, sliceWritesOf(file, readFileSync(file, "utf8"), slices, budget.accessors));
  const problems = ruleSProblems(results, slices, budget);
  check("(s) every slice field has an owner, every read and write names a real field, and each file's writes to fields it does not own equal its fe-slice-writes.json budget", problems.length === 0, problems.join("; "));
  check("(s) core/state.js exports the slices and they are written (a vacuous pass would prove nothing)",
    slices.size === SLICE_COUNT && [...results.values()].some(({ writes }) => writes.length > 0));
  const acme = "public/js/acme-writer.js";
  const synthetic = new Map([[acme, sliceWritesOf(acme, [
    'import { acmeSlice as slice, otherSlice } from "./core/state.js";',
    'import * as everything from "./core/state.js";',
    'export { otherSlice } from "./core/state.js";',
    'import("./core/state.js");',
    "slice.set({ list: [] });",
    "slice.set(patch);",
    "slice.set({ nope: 1 });",
    "slice.get().list.push(1);",
    "slice.get().map[key] = 2;",
    "delete slice.get().map.old;",
    "Object.assign(slice.get().map, extra);",
    "slice.get().count += 1;",
    "read(slice.get().missing, slice.get()[key]);",
    "const view = slice.get();",
    "helper(slice);",
    "slice.subscribe(() => {});",
    "read(slice.get().list.length, slice.get().map[key]);",
    "otherSlice.set({ mine: 2 });",
    "const local = { slice: 1 }; local.slice;",
    "const entry = slice.get().list.find((item) => item.id === 1);",
    "entry.name = 'renamed';",
    "slice.get().list.forEach((item) => { item.seen = true; });",
    "for (const item of slice.get().list) item.count = 0;",
    "const layout = pieceFor(key) || {};",
    "layout.heights[1] = 3;",
    "function shadow(entry) { entry.name = 'not a slice'; }",
    "const copy = [...slice.get().list]; copy.push(1);",
    "[slice.get().list[0], slice.get().list[1]] = [b, a];",
    "({ k: slice.get().map.k } = src);",
    "for (slice.get().map.last of keys);",
    "export { slice };",
  ].join("\n"), new Map([["acmeSlice", ["list", "map", "count"]], ["otherSlice", ["mine"]]]), { pieceFor: "acmeSlice.map" })]]);
  const caught = ruleSProblems(synthetic, new Map([["acmeSlice", ["list", "map", "count"]], ["otherSlice", ["mine"]], ["loneSlice", ["solo"]]]), {
    owners: { acmeSlice: { list: "public/js/acme-owner.js", map: "public/js/acme-owner.js", count: acme }, otherSlice: { mine: acme, gone: acme } },
    accessors: { pieceFor: "acmeSlice.map", lostFor: "acmeSlice.lost" },
    writes: { [acme]: { acmeSlice: 12 }, "public/js/acme-old.js": { acmeSlice: 1 } },
  });
  const expected = [
    "(s) loneSlice.solo has no owner in scripts/fixtures/fe-slice-writes.json",
    "(s) scripts/fixtures/fe-slice-writes.json names an owner for otherSlice.gone, which core/state.js does not have",
    "(s) scripts/fixtures/fe-slice-writes.json: accessor lostFor names acmeSlice.lost, which core/state.js does not have",
    `(s) ${acme}: a default or namespace import of core/state.js; import the slices by name`,
    `(s) ${acme}: re-exports core/state.js; import the slices from it directly`,
    `(s) ${acme}: an import() of core/state.js; import the slices statically`,
    `(s) ${acme}: slice.set() without a literal {field: value} patch`,
    `(s) ${acme}: slice.set() names "nope", which acmeSlice does not have`,
    `(s) ${acme}: assigns slice.get().count; write it with set()`,
    `(s) ${acme}: slice.get() names "missing", which acmeSlice does not have`,
    `(s) ${acme}: slice.get() with a computed field; name the field`,
    `(s) ${acme}: holds slice.get()'s view; read slice.get().<field>`,
    `(s) ${acme}: uses slice other than as slice.get().<field>, .set({...}) or .subscribe()`,
    `(s) ${acme}: uses slice other than as slice.get().<field>, .set({...}) or .subscribe()`,
    `(s) ${acme} writes acmeSlice fields it does not own 13 time(s); the budget is 12`,
    "(s) public/js/acme-old.js writes acmeSlice fields it does not own 0 time(s), under its budget of 1; lower scripts/fixtures/fe-slice-writes.json to 0",
  ];
  check("(s) synthetic: set() and each in-place write form count (destructuring and for-of targets too), through get(), a found element, a callback or for-of element and an accessor's result, and the field's owner's do not; an unknown or computed field, an assignment through get(), a held view, a passed or exported slice, a non-literal patch, a namespace import, a re-export, import(), an unowned field, a stale owner or accessor, a budget exceeded and a stale budget fail; a shadowing parameter, a copy and a same-named key pass",
    caught.length === expected.length && caught.every((problem, i) => problem === expected[i]), caught.join("; "));
}
{
  const problems = ruleQProblems(graph);
  check("(q) no shell module imports the Reviews FE (only the pr-reviews plugin's client and the family)", problems.length === 0, problems.join("; "));
  check("(q) the modules it polices exist (the page, the chip, the terminal and the pr-reviews plugin's client)",
    graph.has(`${REVIEWS_LEGACY}/reviews-page.js`) && graph.has(`${REVIEWS_LEGACY}/widgets/pr-reviews.js`)
      && graph.has(`${REVIEWS_LEGACY}/pr-review-terminal.js`) && graph.has("plugins/pr-reviews/client/index.js"));
  const left = [...graph.keys()].filter(isOldReviewsPath);
  check("(q) no Reviews FE module is left in public/js (4.28b moved the family into the plugin's client/legacy/)", left.length === 0, left.join(", "));
  const page = `${REVIEWS_LEGACY}/reviews-page.js`;
  const mutated = new Map([
    [APP, [{ spec: `/${page}`, to: page }]],
    ["public/js/search.js", [{ spec: `/${REVIEWS_LEGACY}/widgets/pr-reviews.js`, to: `${REVIEWS_LEGACY}/widgets/pr-reviews.js` }]],
    ["public/js/settings-page.js", [{ spec: `../../${REVIEWS_LEGACY}/reviews-settings.js`, to: `${REVIEWS_LEGACY}/reviews-settings.js` }]],
    ["plugins/acme-notes/client/index.js", [{ spec: `/${REVIEWS_LEGACY}/reviews-api.js`, to: `${REVIEWS_LEGACY}/reviews-api.js` }]],
    [page, [{ spec: "./reviews-pool.js", to: `${REVIEWS_LEGACY}/reviews-pool.js` }]],
    [`${REVIEWS_LEGACY}/reviews-pool.js`, [{ spec: "./pr-review-terminal.js", to: `${REVIEWS_LEGACY}/pr-review-terminal.js` }]],
    [`${REVIEWS_LEGACY}/widgets/pr-reviews.js`, [{ spec: "../reviews-api.js", to: `${REVIEWS_LEGACY}/reviews-api.js` }]],
    ["plugins/pr-reviews/client/index.js", [{ spec: "./legacy/reviews-page.js", to: page }]],
  ]);
  const caught = ruleQProblems(mutated);
  check("(q) synthetic app.js, search.js, settings-page.js and another plugin's -> Reviews FE edges fail; the family and the pr-reviews client pass",
    caught.length === 4 && caught[0].startsWith(`(q) ${APP} imports`) && caught[1].startsWith("(q) public/js/search.js imports")
      && caught[2].startsWith("(q) public/js/settings-page.js imports")
      && caught[3].startsWith("(q) plugins/acme-notes/client/index.js imports"), caught.join("; "));
}

// --- (i) and (j): the plugin boundary (phase 3 3.4) -------------------------

// (i) Problems: a public/**/*.js edge into plugins/.
function ruleIProblems(root) {
  const out = [];
  const publicDir = join(root, ROOT);
  const files = existsSync(publicDir) ? walk(publicDir, []).map((file) => toPosix(relative(root, file))) : [];
  for (const file of files) {
    for (const spec of importsOf(join(root, file))) {
      const to = resolveSpecifier(file, spec, root);
      if (String(spec).startsWith("/plugins/") || (to && (to === "plugins" || to.startsWith("plugins/")))) {
        out.push(`(i) ${file} imports "${spec}": the core never imports a plugin (plugin-loader.js loads clients by URL)`);
      }
    }
  }
  return out;
}

// (j) Problems: a client edge outside its allow-list.
async function ruleJProblems(root) {
  const out = [];
  const legacyImports = readLegacyImports(root);
  for (const file of clientFiles(root)) {
    const id = file.split("/")[1];
    for (const spec of importsOf(join(root, file), { computed: true })) {
      const bad = (why) => out.push(`(j) ${file} imports ${spec === null ? "a computed import()" : `"${spec}"`}: ${why}`);
      if (spec === null) {
        bad("name the module literally");
        continue;
      }
      const to = resolveSpecifier(file, spec, root);
      if (to === null) {
        bad(`a bare or URL specifier (a plugin client imports its own dir, /js/core/**, /js/widgets/{frame,chip}.js, shared/** and its ${LEGACY_IMPORTS_FILE} entries)`);
        continue;
      }
      // Its own client/** only: the /plugins mount serves nothing else of its
      // dir (manifest.js, server/**, probes/** answer 404 in the browser).
      if (to.startsWith(`plugins/${id}/client/`)) continue;
      if (to === "shared" || to.startsWith("shared/")) continue;
      if (spec.startsWith("/js/core/") && to.startsWith("public/js/core/")) continue;
      if (spec === "/js/widgets/frame.js" || spec === "/js/widgets/chip.js") continue;
      if (legacyImportAllowed(legacyImports, file, spec) && to.startsWith("public/js/")) continue;
      if (to.startsWith(`plugins/${id}/`)) bad("its own dir outside client/ (the /plugins mount serves only client/** and the styles file; the rest 404s in the browser)");
      else if (to.startsWith("plugins/")) bad("another plugin's module (plugins reach each other through the host's services)");
      else if (to.startsWith("public/") && !spec.startsWith("/")) bad("a core FE module by a relative path: use its absolute /js/… URL (the shell's module instance)");
      else if (to.startsWith("public/")) bad(`${to} is core: not in /js/core/**, /js/widgets/{frame,chip}.js or this plugin's ${LEGACY_IMPORTS_FILE} entries`);
      else bad(`${to} is outside the client's allow-list`);
    }
  }
  return out;
}

// (j) The legacy-imports budget against the tree: each entry names a module
// in public/js that this plugin's client/** imports by that URL, is not
// one rule (j) allows anyway, and is listed at the base too (or the base has
// no budget yet). `base` is the base's parsed budget, or null.
function legacyBudgetProblems(root, imports, base) {
  const out = [];
  for (const [id, list] of Object.entries(imports)) {
    const files = clientFiles(root).filter((file) => file.startsWith(`plugins/${id}/client/`));
    const used = new Set(files.flatMap((file) => importsOf(join(root, file), { computed: true }).filter((spec) => typeof spec === "string")));
    list.forEach((spec, at) => {
      const where = `${LEGACY_IMPORTS_FILE} plugins.${id} "${spec}"`;
      if (list.indexOf(spec) !== at) out.push(`${where}: listed twice`);
      if (spec.startsWith("/js/core/") || spec === "/js/widgets/frame.js" || spec === "/js/widgets/chip.js") out.push(`${where}: rule (j) allows it already`);
      else if (!existsSync(join(root, "public", spec))) out.push(`${where}: no such module in public/`);
      else if (!used.has(spec)) out.push(`${where}: plugins/${id}/client/** no longer imports it (cut the entry)`);
      if (spec === "/js/keyboard.js" || spec === "/js/plugin-loader.js") out.push(`${where}: the shell's top is never a plugin's import`);
      if (base && !(base[id] ?? []).includes(spec)) out.push(`${where}: not in the base's budget (the list only shrinks)`);
    });
  }
  return out;
}
function baseLegacyImports(root) {
  const base = resolveBase({ cwd: root });
  if (!base) return { base, imports: null };
  const shown = spawnSync("git", ["show", `${base.sha}:${LEGACY_IMPORTS_FILE}`], { cwd: root, encoding: "utf8" });
  return { base, imports: shown.status === 0 ? parseLegacyImports(shown.stdout) : null };
}

{
  const iProblems = ruleIProblems(".");
  check("(i) nothing in public/** imports plugins/**", iProblems.length === 0, iProblems.join("; "));
  const jProblems = await ruleJProblems(".");
  check(`(j) every plugin client (${pluginClientFiles.length} file(s)) imports only its allow-list`, jProblems.length === 0, jProblems.join("; "));
  const { base, imports: baseImports } = baseLegacyImports(".");
  if (!baseImports) console.log(`  (j) establishing: no ${LEGACY_IMPORTS_FILE} at the base (${base ? base.sha.slice(0, 8) : "none"})`);
  const budget = legacyBudgetProblems(".", readLegacyImports("."), baseImports);
  check(`(j) ${LEGACY_IMPORTS_FILE}: every entry used, none redundant, no list grown`, budget.length === 0, budget.join("; "));
}

// Fixture trees: (i) and (j) each once on a tree broken for it, and once clean.
function makeTree(files) {
  const dir = tmpDir("fe-layering", { reap: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}
const GOOD_TREE = {
  "public/app.js": 'import { loadPlugins } from "./js/plugin-loader.js";\nloadPlugins();\n',
  "public/js/plugin-loader.js": "export async function loadPlugins(list = []) {\n  for (const url of list) await import(url);\n}\n",
  "public/js/core/plugin-host.js": "export const pluginHost = {};\n",
  "public/js/widgets/frame.js": "export function registerDropdownCloser() {}\n",
  "public/js/widgets/chip.js": "export function createChip() {}\n",
  "public/js/linear-plan.js": "export function isLinearPlanOpen() { return false; }\n",
  "public/js/slack-messages.js": "export function isSlackMessagesOpen() { return false; }\n",
  "public/js/keyboard.js": "export function handleGlobalKeydown() {}\n",
  "shared/acme-model.js": "export const MODEL = 1;\n",
  "plugins/index.js": "export const PLUGINS = [];\n",
  [LEGACY_IMPORTS_FILE]: JSON.stringify({ plugins: { "acme-chat": ["/js/slack-messages.js"], "acme-notes": ["/js/linear-plan.js"] } }),
  "plugins/acme-notes/manifest.js": 'export default { id: "acme-notes", client: { entry: "client/index.js" }, styles: "styles.css" };\n',
  "plugins/acme-notes/client/index.js": [
    'import { pluginHost } from "/js/core/plugin-host.js";',
    'import { registerDropdownCloser } from "/js/widgets/frame.js";',
    'import { createChip } from "/js/widgets/chip.js";',
    'import { MODEL } from "/shared/acme-model.js";',
    'import { MODEL as AGAIN } from "../../../shared/acme-model.js";',
    'import { isLinearPlanOpen } from "/js/linear-plan.js";',
    'import { view } from "./view.js";',
    'import { other } from "/plugins/acme-notes/client/view.js";',
    "export const parts = [pluginHost, registerDropdownCloser, createChip, MODEL, AGAIN, isLinearPlanOpen, view, other];",
    'export const lazy = () => import("./view.js");',
    "",
  ].join("\n"),
  "plugins/acme-notes/client/view.js": "export const view = 1;\nexport const other = 2;\n",
  "plugins/acme-chat/manifest.js": 'const client = { entry: "client/index.js" };\nexport default { id: "acme-chat", client };\n',
  "plugins/acme-chat/client/index.js": 'import { isSlackMessagesOpen } from "/js/slack-messages.js";\nexport const open = isSlackMessagesOpen;\n',
};
{
  const root = makeTree(GOOD_TREE);
  const i = ruleIProblems(root);
  const j = await ruleJProblems(root);
  check("fixture: a clean tree passes (i) (a computed import() in the loader is invisible to the graph)", i.length === 0, i.join("; "));
  check("fixture: a clean tree passes (j): own dir (relative and /plugins/<id>/), /js/core, frame, chip, /shared and ../shared, a budgeted /js/ module",
    j.length === 0, j.join("; "));
  check("fixture: the clean tree's clients are seen", clientFiles(root).length === 3, clientFiles(root).join());
}
async function expectRule(name, rule, change, pattern) {
  const root = makeTree({ ...GOOD_TREE, ...change });
  const problems = rule === "i" ? ruleIProblems(root) : await ruleJProblems(root);
  check(`mutation: ${name}`, problems.some((problem) => pattern.test(problem)), problems.join("; ") || "(no problem found)");
}
await expectRule("(i) a core module importing a client by /plugins/ URL fails", "i",
  { "public/js/acme-shell.js": 'import { parts } from "/plugins/acme-notes/client/index.js";\nexport { parts };\n' },
  /\(i\) public\/js\/acme-shell\.js imports "\/plugins\/acme-notes\/client\/index\.js"/);
await expectRule("(i) a core module importing a client by a relative path fails", "i",
  { "public/js/acme-shell.js": 'import { parts } from "../../plugins/acme-notes/client/index.js";\nexport { parts };\n' },
  /\(i\) public\/js\/acme-shell\.js imports "\.\.\/\.\.\/plugins\/acme-notes\/client\/index\.js"/);
await expectRule("(i) public/app.js and a literal import() are policed too", "i",
  { "public/app.js": 'export const lazy = () => import("/plugins/acme-notes/client/index.js");\n' },
  /\(i\) public\/app\.js imports "\/plugins\/acme-notes/);
await expectRule("(i) plugins/index.js is a plugin path too", "i",
  { "public/js/acme-shell.js": 'import { PLUGINS } from "../../plugins/index.js";\nexport { PLUGINS };\n' },
  /\(i\) public\/js\/acme-shell\.js imports "\.\.\/\.\.\/plugins\/index\.js"/);
await expectRule("(j) a core FE module outside the allow-list fails", "j",
  { "plugins/acme-notes/client/extra.js": 'import { isSlackMessagesOpen } from "/js/slack-messages.js";\nexport { isSlackMessagesOpen };\n' },
  /\(j\) plugins\/acme-notes\/client\/extra\.js imports "\/js\/slack-messages\.js": public\/js\/slack-messages\.js is core/);
await expectRule("(j) another plugin's budget entry does not count", "j",
  { "plugins/acme-notes/client/extra.js": 'import { isSlackMessagesOpen } from "/js/slack-messages.js";\nexport { isSlackMessagesOpen };\n' },
  /not in \/js\/core\/\*\*, \/js\/widgets\/\{frame,chip\}\.js or this plugin's scripts\/fixtures\/fe-legacy-imports\.json entries/);
await expectRule("(j) a widget other than frame/chip fails", "j",
  { "public/js/widgets/slack.js": "export const S = 1;\n", "plugins/acme-notes/client/extra.js": 'import { S } from "/js/widgets/slack.js";\nexport { S };\n' },
  /imports "\/js\/widgets\/slack\.js": public\/js\/widgets\/slack\.js is core/);
await expectRule("(j) a core module by a relative path fails (a second module instance)", "j",
  { "plugins/acme-notes/client/extra.js": 'import { pluginHost } from "../../../public/js/core/plugin-host.js";\nexport { pluginHost };\n' },
  /a core FE module by a relative path: use its absolute \/js\/… URL/);
await expectRule("(j) another plugin's module fails", "j",
  { "plugins/acme-notes/client/extra.js": 'import { open } from "/plugins/acme-chat/client/index.js";\nexport { open };\n' },
  /imports "\/plugins\/acme-chat\/client\/index\.js": another plugin's module/);
await expectRule("(j) its own server/** fails (never served to the browser)", "j",
  { "plugins/acme-notes/client/extra.js": 'import { x } from "../server/x.js";\nexport { x };\n', "plugins/acme-notes/server/x.js": "export const x = 1;\n" },
  /client\/extra\.js imports "\.\.\/server\/x\.js": its own dir outside client\//);
await expectRule("(j) its own manifest.js fails (never served to the browser)", "j",
  { "plugins/acme-notes/client/extra.js": 'import manifest from "../manifest.js";\nexport { manifest };\n' },
  /client\/extra\.js imports "\.\.\/manifest\.js": its own dir outside client\//);
await expectRule("(j) a bare specifier fails", "j",
  { "plugins/acme-notes/client/extra.js": 'import { marked } from "marked";\nexport { marked };\n' },
  /imports "marked": a bare or URL specifier/);
await expectRule("(j) a URL fails", "j",
  { "plugins/acme-notes/client/extra.js": 'import x from "https://cdn.example.test/x.js";\nexport { x };\n' },
  /imports "https:\/\/cdn\.example\.test\/x\.js": a bare or URL specifier/);
await expectRule("(j) a computed import() fails", "j",
  { "plugins/acme-notes/client/extra.js": "export const load = (name) => import(`./${name}.js`);\n" },
  /client\/extra\.js imports a computed import\(\): name the module literally/);
await expectRule("(j) app.js fails", "j",
  { "plugins/acme-notes/client/extra.js": 'import { APP } from "/app.js";\nexport { APP };\n' },
  /imports "\/app\.js": public\/app\.js is core/);

// (j) The legacy-imports budget (4.28b): a plugin's client may import the shell
// modules the fixture lists for that plugin; no other plugin gains them.
const LEGACY_BASE = { "acme-chat": ["/js/slack-messages.js"], "acme-notes": ["/js/acme-panel.js", "/js/linear-plan.js"] };
const LEGACY_EXTRA = {
  "public/js/acme-panel.js": "export const panel = 1;\n",
  "plugins/acme-notes/client/legacy/old-panel.js": 'import { panel } from "/js/acme-panel.js";\nexport { panel };\n',
  [LEGACY_IMPORTS_FILE]: JSON.stringify({ plugins: LEGACY_BASE }),
};
{
  const root = makeTree({ ...GOOD_TREE, ...LEGACY_EXTRA });
  const j = await ruleJProblems(root);
  const budget = [...legacyBudgetProblems(root, readLegacyImports(root), LEGACY_BASE), ...legacyBudgetProblems(root, readLegacyImports(root), null)];
  check("fixture: a legacy file's budgeted import passes (j), and the budget passes against the base and when establishing", j.length + budget.length === 0, [...j, ...budget].join("; "));
  const bare = makeTree(Object.fromEntries(Object.entries(GOOD_TREE).filter(([rel]) => rel !== LEGACY_IMPORTS_FILE)));
  check("fixture: no budget file reads as an empty budget", Object.keys(readLegacyImports(bare)).length === 0);
}
await expectRule("(j) a legacy file's unbudgeted shell import fails", "j",
  { ...LEGACY_EXTRA, "public/js/widgets/slack.js": "export const S = 1;\n", "plugins/acme-notes/client/legacy/extra.js": 'import { S } from "/js/widgets/slack.js";\nexport { S };\n' },
  /client\/legacy\/extra\.js imports "\/js\/widgets\/slack\.js": public\/js\/widgets\/slack\.js is core/);
await expectRule("(j) a budget entry admits only its absolute URL (a relative path is a second module instance)", "j",
  { ...LEGACY_EXTRA, "plugins/acme-notes/client/extra.js": 'import { panel } from "../../../public/js/acme-panel.js";\nexport { panel };\n' },
  /acme-notes\/client\/extra\.js imports "\.\.\/\.\.\/\.\.\/public\/js\/acme-panel\.js": a core FE module by a relative path/);
await expectRule("(j) another plugin's budget does not count", "j",
  { ...LEGACY_EXTRA, "plugins/acme-chat/client/legacy/x.js": 'import { panel } from "/js/acme-panel.js";\nexport { panel };\n' },
  /acme-chat\/client\/legacy\/x\.js imports "\/js\/acme-panel\.js"/);
await expectRule("(j) a budget never admits keyboard.js", "j",
  { ...LEGACY_EXTRA, [LEGACY_IMPORTS_FILE]: JSON.stringify({ plugins: { ...LEGACY_BASE, "acme-notes": [...LEGACY_BASE["acme-notes"], "/js/keyboard.js"] } }),
    "plugins/acme-notes/client/legacy/keys.js": 'import { handleGlobalKeydown } from "/js/keyboard.js";\nexport { handleGlobalKeydown };\n' },
  /legacy\/keys\.js imports "\/js\/keyboard\.js"/);
function expectBudget(name, change, base, pattern) {
  const root = makeTree({ ...GOOD_TREE, ...LEGACY_EXTRA, ...change });
  const problems = legacyBudgetProblems(root, readLegacyImports(root), base);
  check(`mutation: (j) budget: ${name}`, problems.some((problem) => pattern.test(problem)), problems.join("; ") || "(no problem found)");
}
const budgetOf = (list) => ({ [LEGACY_IMPORTS_FILE]: JSON.stringify({ plugins: { ...LEGACY_BASE, "acme-notes": list } }) });
expectBudget("an entry nothing imports fails", budgetOf([...LEGACY_BASE["acme-notes"], "/js/slack-messages.js"]), { ...LEGACY_BASE, "acme-notes": [...LEGACY_BASE["acme-notes"], "/js/slack-messages.js"] },
  /acme-notes "\/js\/slack-messages\.js": plugins\/acme-notes\/client\/\*\* no longer imports it/);
expectBudget("an entry rule (j) allows anyway fails", { ...budgetOf([...LEGACY_BASE["acme-notes"], "/js/core/plugin-host.js"]),
  "plugins/acme-notes/client/legacy/host.js": 'import { pluginHost } from "/js/core/plugin-host.js";\nexport { pluginHost };\n' }, null,
  /"\/js\/core\/plugin-host\.js": rule \(j\) allows it already/);
expectBudget("an entry the base lacks fails (the list only shrinks)", {}, { ...LEGACY_BASE, "acme-notes": ["/js/linear-plan.js"] }, /"\/js\/acme-panel\.js": not in the base's budget/);
expectBudget("an entry with no module fails", budgetOf([...LEGACY_BASE["acme-notes"], "/js/acme-gone.js"]), null, /"\/js\/acme-gone\.js": no such module in public\//);
expectBudget("an entry listed twice fails", budgetOf([...LEGACY_BASE["acme-notes"], "/js/acme-panel.js"]), null, /"\/js\/acme-panel\.js": listed twice/);
expectBudget("keyboard.js as an entry fails", budgetOf([...LEGACY_BASE["acme-notes"], "/js/keyboard.js"]), null, /"\/js\/keyboard\.js": the shell's top/);

// (t) The key table (4.33): core's rows and the plugins' keys, as the page
//     builds it, collide nowhere.
{
  const describe = (list) => list.map((c) => `${c.context}: ${c.a} / ${c.b}: ${c.why}`).join("; ");
  const { table, refused } = pluginKeyTable(".");
  const { keys: pluginKeys, unread } = readPluginKeys(".");
  const collisions = findCollisions(table.list());
  check("(t) the key table (core plus every plugin's keys.bind key) has no collision", collisions.length === 0, describe(collisions));
  check("(t) every plugin's key is read from its source and accepted by the table",
    unread.length === 0 && refused.length === 0 && pluginKeys.length >= 6,
    JSON.stringify({ unread, refused, keys: pluginKeys.map((k) => `${k.owner}:${k.key}`) }));
  const leaderQuestion = table.list().filter((row) => row.when.context === "leader" && row.keys.includes("?"));
  check("(t) , then ? is the help key, bound once", leaderQuestion.length === 1 && leaderQuestion[0].action === "toggleHelp", leaderQuestion.map((row) => row.id).join());
  const ask = table.list().filter((row) => row.keys.includes("?") && ["ask", "command"].includes(row.when.context));
  check("(t) ? alone stays the slack plugin's Ask Slack key (context ask), no command row", ask.length === 1 && ask[0].owner === "slack" && ask[0].when.context === "ask",
    ask.map((row) => row.id).join());
  // Mutations: each one must be caught.
  const rowOf = (id) => CORE_BINDINGS.find((row) => row.id === id);
  const caught = (name, rows, pattern) => {
    const found = findCollisions(rows);
    check(`mutation: (t) ${name}`, found.some((c) => pattern.test(`${c.a} ${c.b} ${c.why}`)), describe(found) || "(no collision found)");
  };
  caught("a second NORMAL-mode j fails", [...CORE_BINDINGS, { ...rowOf("normal.down"), id: "acme.down" }], /acme\.down can never fire where normal\.down/);
  caught("a plugin's c collides with the core command letter", [...CORE_BINDINGS, pluginBinding({ key: "c", owner: "acme-notes", run() {} })], /acme-notes:c can never fire where command\.picker/);
  caught("two plugins binding x fail", [...CORE_BINDINGS, pluginBinding({ key: "x", owner: "acme-notes", run() {} }), pluginBinding({ key: "x", owner: "acme-chat", run() {} })],
    /acme-chat:x can never fire where acme-notes:x/);
  caught("a second , then ? fails", [...CORE_BINDINGS, { ...rowOf("leader.help"), id: "acme.help" }], /acme\.help can never fire where leader\.help/);
  caught("a command letter a NORMAL-mode row takes first is shadowed", [...CORE_BINDINGS, { ...rowOf("command.picker"), id: "acme.jump", keys: ["J"] }],
    /acme\.jump \(command\) is shadowed in normal by normal\.next/);
  caught("a row after a non-passing * default fails", [...CORE_BINDINGS, { ...rowOf("help.close"), id: "acme.late", when: { context: "rung:tool-frame" } }],
    /acme\.late can never fire where toolframe\.swallow/);
  caught("a reused id fails", [...CORE_BINDINGS, { ...rowOf("command.picker"), keys: ["x"] }], /the same id twice/);
  caught("an always-on Ask Slack rung that also takes , then ? shadows the help key",
    CORE_BINDINGS.map((row) => (row.id === "ask.rung" ? { ...row, when: { context: row.when.context } } : row)), /leader\.help is shadowed by ask\.rung/);
  caught("a dropdown Escape rung that never hands the key on shadows NORMAL mode's Escape",
    CORE_BINDINGS.map((row) => (row.id === "dropdown.escape" ? { ...row, fallthrough: false } : row)), /normal\.escape is shadowed by dropdown\.escape/);
  // The router's steps: global, then list or normal, then fallback.
  const before = (id, extra) => CORE_BINDINGS.flatMap((row) => (row.id === id ? [extra, row] : [row]));
  const mainRow = (id, keys, context) => ({ id, keys, when: { context }, action: "stop", description: "", group: "", consume: "pd" });
  const pluginX = pluginBinding({ key: "x", owner: "acme-notes", run() {} });
  caught("a main-page (global) row shadows a plugin's letter that NORMAL mode and the fallback delegate",
    [...before("global.leader", mainRow("acme.gx", ["x"], "global")), pluginX], /acme-notes:x \(command\) is shadowed on the main page by acme\.gx/);
  caught("a workspace-list row shadows a plugin's letter the fallback delegates",
    [...before("list.down", mainRow("acme.lx", ["x"], "list")), pluginX], /acme-notes:x \(command\) is shadowed on the main page by acme\.lx/);
  caught("a main-page (global) j shadows NORMAL mode's j",
    before("global.leader", mainRow("acme.gj", ["j"], "global")), /normal\.down can never fire on the main page: acme\.gj/);
  caught("a main-page Ctrl+d that is not the page key shadows NORMAL mode's",
    before("global.page-down", mainRow("acme.ctrl-d", ["Ctrl+d"], "global")), /normal\.page-down can never fire on the main page: acme\.ctrl-d/);
  check("(t) a plugin key on a free letter passes",
    findCollisions([...CORE_BINDINGS, pluginBinding({ key: "x", owner: "acme-notes", run() {} })]).length === 0);
  // A fixture tree: two plugin clients bind the same key; the static reader
  // sees both and the table refuses the second.
  const root = makeTree({
    "plugins/acme-notes/client/index.js": 'export function activate(host) {\n  host.keys.bind({ key: "x", help: "Notes", run() {} });\n}\n',
    "plugins/acme-chat/client/index.js": 'export function activate(host) {\n  host.keys.bind({ key: "x", help: "Chat", run() {} });\n  host.keys.bind({ key: KEY, run() {} });\n}\n',
  });
  const fixture = pluginKeyTable(root);
  const read = readPluginKeys(root);
  check("mutation: (t) fixture tree: a second plugin's x is refused, a computed key is listed unread",
    fixture.refused.length === 1 && fixture.refused[0].owner === "acme-notes" && /acme-notes:x can never fire where acme-chat:x/.test(fixture.refused[0].why)
      && read.unread.length === 1 && read.unread[0].owner === "acme-chat" && fixture.unread.length === 1,
    JSON.stringify({ refused: fixture.refused, unread: read.unread }));
  // The reader on any name for the host and on a destructured keys; what it
  // cannot read is unread, never skipped; a keys.bind in a comment is none.
  const names = readPluginKeys(makeTree({
    "plugins/acme-board/client/index.js": [
      "// host.keys.bind({ key: \"k\", help: \"a comment\" })",
      "export function activate(api) {",
      "  api.keys.bind({ key: \"n\", help: \"Board (n: new)\", run() { const spec = { key: \"w\" }; return spec; } });",
      "  const { keys } = api;",
      "  keys.bind({ key: 'j', help: 'Board list', run() {} });",
      "  keys.bind(spec);",
      "  keys.bind({ ...spec });",
      "  const { bind } = api.keys;",
      "}",
      "",
    ].join("\n"),
  }));
  check("mutation: (t) fixture tree: api.keys.bind and a destructured keys.bind are read; a spec, a spread and a bind taken off keys are unread",
    JSON.stringify(names.keys.map((k) => `${k.key}:${k.help}`)) === JSON.stringify(["n:Board (n: new)", "j:Board list"])
      && JSON.stringify(names.unread.map((u) => u.line)) === JSON.stringify([6, 7, 8]),
    JSON.stringify(names));
}

// Sanity: the rules only mean something if the files they police exist.
check("keyboard.js exists", jsFiles.includes(KEYBOARD));
check("app.js is the composition root", graph.has(APP));
check("shared/ holds the isomorphic models", sharedFiles.length >= 1);
check("(h) the Reviews page modules exist", ["reviews-page.js", "reviews-pool.js", "pr-review-terminal.js"].every((name) => reviewsFiles.includes(`${REVIEWS_LEGACY}/${name}`)));

finish("probe-fe-layering");
