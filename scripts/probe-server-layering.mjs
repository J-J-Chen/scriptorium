#!/usr/bin/env node
// probe-server-layering.mjs — PURE unit for the server import layering (phase 4
// increment 4.3, docs/agents/process-hygiene.md). acorn over SERVER_GLOBS (and
// shared/ for S9): no server boots and no module runs (only a checkout
// manifest whose `entries` is not a literal is imported for them, as in
// probe-plugin-layering). probe-fe-layering guards public/ and
// probe-plugin-layering owns plugin isolation; this guards the rest. An edge is
// a static import, an export-from, a literal import() or require(); S1 counts
// only the static ones, every other rule counts them all. Built-ins and npm
// packages are never layering edges, except in shared/ (S9).
//
//   S1  no cycle (strongly connected component) in the static import graph:
//       a cycle the server needs is wired at runtime (setActivity, setHooks),
//       never by import, so a move cannot add one unnoticed.
//   S2  src/server/core/** imports only core/, platform/ and shared/;
//       src/server/platform/** only platform/, core/ and shared/.
//   S3  src/server/http/** imports only http/, core/ and shared/.
//   S4  no core file imports plugins/**, except INDEX_IMPORTERS importing
//       plugins/index.js, a root file a manifest lists in `entries` importing
//       its own plugin, and TRANSITIONAL_CORE_IMPORTS (the tables
//       probe-plugin-layering uses, from scripts/plugin-layering-allowlist.mjs).
//   S5  every path that allowlist names still exists (INDEX_IMPORTERS, each
//       transitional `from`, a file each `to` glob matches, each manifest's
//       `entries`), which catches a move that forgot to update it.
//   S6  no server file imports scripts/ or test/.
//   S7  only the composition root imports a `*/routes.js` (plugins/ aside: the
//       plugin host mounts plugin routers): src/server/app.js once it exists
//       (4.21), else src/server/main.js (4.16a2), else server.js.
//   S8  the /signal handler never waits: no `await`, async function or
//       `.then(` in it. Until src/server/agents/signal/ exists, the handler is
//       the last argument of app.post("/api/terminals/:id/signal", …): an
//       inline function, a function this file defines by that name, or a
//       wrapper call's (syncRoute(fn)) function arguments and same-file
//       callee; anything else fails closed. From 4.19a, once a file under that
//       dir registers the route, every file there is read whole instead.
//       An await mid-handler breaks its atomicity against the pty activity
//       machine (docs/agents/agents.md); with neither present the rule fails
//       rather than pass vacuously.
//   S9  shared/**/*.js imports nothing, and no server file imports public/.
//   S10 the import-check targets (IMPORT_CHECK_TARGETS, once they exist) hold
//       at top level only imports and exports, function and class
//       declarations, and const/let whose initializers and binding patterns
//       neither call, construct nor assign (function bodies aside):
//       `--import-check` runs nothing. The
//       root shims keep IMPORT_CHECK_EXIT (restart-preflight.js), so they are
//       not targets. importCheckProblems() is exported for the preflight probe.
//   S11 once src/server/app.js exists (4.21): no `let` directly in the body of
//       main() (src/server/main.js) or createApp() (src/server/app.js).
//   S12 the SYNC_PATH functions (below, with why) are never async, never await,
//       never call `.then(` or a name ending in "Async" (4.12's variants),
//       wherever a name is bound to a function (a
//       wrapper call's function arguments and both arms of `?:`, `||`, `??`
//       included). A name bound to another name (`x: impl.xAsync`,
//       `export { xAsync as x }`, `(id) => impl.xAsync(id)`) fails, and each
//       name must keep one real definition (a default parameter, a fallback
//       arm or a one-line forwarder is not one).
//   S13 only src/server/http/upgrade-router.js listens for "upgrade" (.on,
//       .once, addListener, prependListener, prependOnceListener, a computed
//       member, their .call/.apply, node:events' on/once(emitter, "upgrade")),
//       and it does once; every `ws` WebSocketServer (a static, dynamic or
//       required import, renamed or destructured where it is imported) is
//       {noServer: true} with no `server` or `port`, which would attach its
//       own listener. The event name is read as a literal only. A socket past
//       the router would skip the trust wall and the token (phase 4 increment
//       4.6).
//
// This checkout first (a rule whose files do not exist yet says so), then the
// fixture tree scripts/fixtures/server-layering/pass (every rule live, all
// pass) and each case in CASES: that tree plus one overlay dir (files added or
// replaced; `remove` drops some), which must fail its rule and only that rule,
// or pass every rule when it names none.
// Run: node scripts/probe-server-layering.mjs
import fs from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as acorn from "acorn";
import { check as probeCheck, finish } from "./probe-lib.mjs";
import { INDEX_IMPORTERS, TRANSITIONAL_CORE_IMPORTS, globRe, manifestEntries, transitionalMatch } from "./plugin-layering-allowlist.mjs";
import { EXEMPT, FE_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = path.join(ROOT, "scripts", "fixtures", "server-layering");
// The detail prints only with a failure.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);

export const RULES = Object.freeze(["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "S11", "S12", "S13"]);
const SHARED_GLOBS = FE_GLOBS.filter((glob) => glob.startsWith("shared/"));
// S2/S3: the repo dirs each layer may import (built-ins and npm aside).
const LAYERS = Object.freeze([
  { rule: "S2", dir: "src/server/core/", allowed: ["src/server/core/", "src/server/platform/", "shared/"] },
  { rule: "S2", dir: "src/server/platform/", allowed: ["src/server/platform/", "src/server/core/", "shared/"] },
  { rule: "S3", dir: "src/server/http/", allowed: ["src/server/http/", "src/server/core/", "shared/"] },
]);
// S7: the first that exists is the composition root.
const COMPOSITION_ROOTS = Object.freeze(["src/server/app.js", "src/server/main.js", "server.js"]);
const ROUTES_RE = /^(?!plugins\/).+\/routes\.js$/;
const SIGNAL_ROUTE = "/api/terminals/:id/signal";
const SIGNAL_DIR = "src/server/agents/signal/";
const IMPORT_CHECK_TARGETS = Object.freeze(["src/server/main.js", "src/server/terminals/ptyhost/daemon.js"]);
// S11: live once APP_FILE exists.
const APP_FILE = "src/server/app.js";
const NO_LET_BODIES = Object.freeze([["src/server/main.js", "main"], [APP_FILE, "createApp"]]);
// S12 (phase 4 increment 4.12's Won't-fix list). These readers decide
// something before the caller's next statement, so an async version would hand
// that caller a Promise (always truthy) and lose the ordering it relies on:
//   - readCodexThreadState: read on /signal (agent-activity.js
//     recordAgentResumeHook, which the handler calls), at the claim boundary in
//     agent-recovery.js armAgentRecoveryForFreshHost (the re-read followed by
//     claimAgentResume with no await between) and by the Reviews resume
//     (server.js resumeAgentInTerminal, between its synchronous re-check and
//     writeTerminalInput).
//   - agent-recovery.js seedLiveAgentResumeClaims -> bootstrapExistingAgentResume
//     -> discoverExistingAgentResume -> discoverCodexResume,
//     discoverCursorResume, discoverClaudeResume / readTrustedClaudePidMap:
//     they seed resume ownership from live host trees synchronously, from
//     armAgentRecoveryForFreshHost's wait loop and waitForLiveAgentResumeClaims,
//     so a dormant duplicate cannot race a restart and resume a UUID still
//     running elsewhere (an async `bootstrapped` would be a truthy Promise: the
//     session resumed twice).
//   - the parsers those readers return through, shared with the *Async
//     variants (codexResumeFromOpenFiles, cursorResumeFromOpenFiles,
//     claudePidMapRecord, trustedClaudePidMapRecord, claudeResumeFromRecord,
//     parseCodexThreadState).
//   - recordAgentResumeHook: called inside the /signal handler (S8).
//   - processTreeSnapshot: the memoized ps those readers share (the uncached
//     sync ps froze typing; the memo makes a miss one bounded call). An async
//     version was reverted: its await let a setTerminalActivity macrotask
//     clobber the /signal pending done.
// Only timer-driven retries may await, through the *Async variants 4.12 added
// (discoverCodexResumeAsync, discoverCursorResumeAsync,
// readTrustedClaudePidMapAsync, bootstrapExistingAgentResumeAsync from
// scheduleAgentResumeBootstrap's retry; readCodexThreadStateAsync from
// armAgentRecoveryForFreshHost's pre-claim read), so no SYNC_PATH function may
// call a name ending in "Async" either: its Promise would be the answer.
export const SYNC_PATH = Object.freeze([
  "processTreeSnapshot",
  "readCodexThreadState",
  "parseCodexThreadState",
  "discoverCodexResume",
  "codexResumeFromOpenFiles",
  "discoverCursorResume",
  "cursorResumeFromOpenFiles",
  "discoverClaudeResume",
  "claudeResumeFromRecord",
  "readTrustedClaudePidMap",
  "claudePidMapRecord",
  "trustedClaudePidMapRecord",
  "discoverExistingAgentResume",
  "bootstrapExistingAgentResume",
  "seedLiveAgentResumeClaims",
  "recordAgentResumeHook",
]);
// S13: the one "upgrade" listener, and the calls that add one.
const UPGRADE_ROUTER = "src/server/http/upgrade-router.js";
const LISTEN_METHODS = new Set(["on", "once", "addListener", "prependListener", "prependOnceListener"]);
// The checkout's allowlist (probe-plugin-layering's tables); a fixture passes its own.
const CHECKOUT_ALLOW = Object.freeze({ indexImporters: INDEX_IMPORTERS, transitional: TRANSITIONAL_CORE_IMPORTS });

const BUILTINS = new Set(builtinModules);
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const SKIP_KEYS = new Set(["type", "start", "end", "loc"]);
const nameOf = (node) => (node?.type === "Identifier" ? node.name : typeof node?.value === "string" ? node.value : null);
const literalOf = (node) => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};
const lineOf = (node) => node?.loc?.start.line ?? "?";

function walkAst(node, visit) {
  if (!node || typeof node.type !== "string") return;
  if (visit(node) === false) return;
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) walkAst(item, visit);
    else if (child && typeof child.type === "string") walkAst(child, visit);
  }
}

// --- trees -------------------------------------------------------------------

// A source tree: {files: the SERVER_GLOBS + shared files (EXEMPT's tooling
// config aside), repo-relative and sorted; has(rel) among them; all(): every
// repo file (S5's allowlist names FE and script files too); read(rel) -> text
// | null; root: the dir, null for an in-memory fixture}.
export function checkoutTree(root = ROOT) {
  const files = listFiles([...SERVER_GLOBS, ...SHARED_GLOBS], { cwd: root }).filter((rel) => !EXEMPT.includes(rel));
  const listed = new Set(files);
  let every = null;
  return {
    files,
    has: (rel) => listed.has(rel),
    all: () => (every ??= listFiles(["**"], { cwd: root })),
    read: (rel) => {
      try {
        return fs.readFileSync(path.join(root, rel), "utf8");
      } catch {
        return null;
      }
    },
    root,
  };
}

function readDir(dir, prefix = "", out = new Map()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) readDir(path.join(dir, entry.name), rel, out);
    else out.set(rel, fs.readFileSync(path.join(dir, entry.name), "utf8"));
  }
  return out;
}

// The pass tree with `overlay` (a dir beside it) laid over it and `remove` dropped.
export function fixtureTree({ overlay = null, remove = [] } = {}) {
  const texts = readDir(path.join(FIXTURES, "pass"));
  if (overlay) for (const [rel, text] of readDir(path.join(FIXTURES, overlay))) texts.set(rel, text);
  for (const rel of remove) texts.delete(rel);
  const res = [...SERVER_GLOBS, ...SHARED_GLOBS].map(globRe);
  const files = [...texts.keys()].filter((rel) => res.some((re) => re.test(rel))).sort();
  const listed = new Set(files);
  return { files, has: (rel) => listed.has(rel), all: () => [...texts.keys()], read: (rel) => texts.get(rel) ?? null, root: null };
}

// --- edges -------------------------------------------------------------------

function parseModule(text) {
  return acorn.parse(text, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true });
}

// What a specifier names: {kind: builtin | npm | repo | outside | url, target?}.
function resolveSpec(fromRel, spec) {
  if (spec.startsWith("node:") || BUILTINS.has(spec)) return { kind: "builtin" };
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
    return target.startsWith("../") ? { kind: "outside" } : { kind: "repo", target };
  }
  if (spec.startsWith("/")) return { kind: "outside" };
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)) return { kind: "url" };
  return { kind: "npm" };
}

// Every module edge in a file: {spec (null when computed), kind, line, kind of
// target, target}.
function edgesOf(ast, rel) {
  const out = [];
  const add = (spec, kind, node) => {
    const r = spec === null ? { kind: "computed" } : resolveSpec(rel, spec);
    out.push({ spec, kind, line: lineOf(node), to: r.kind, target: r.target ?? null });
  };
  walkAst(ast, (node) => {
    if (node.type === "ImportDeclaration") add(node.source.value, "static", node);
    else if ((node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source) {
      add(node.source.value, "static", node);
    } else if (node.type === "ImportExpression") add(literalOf(node.source), "dynamic", node);
    else if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require"
      && node.arguments.length === 1) add(literalOf(node.arguments[0]), "require", node);
  });
  return out;
}

// --- rules -------------------------------------------------------------------

// Tarjan, iteratively: the strongly connected components of `nodes`.
function components(nodes, next) {
  let counter = 0;
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const out = [];
  const visit = (v) => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
  };
  for (const start of nodes) {
    if (index.has(start)) continue;
    visit(start);
    const work = [{ v: start, i: 0 }];
    while (work.length) {
      const frame = work[work.length - 1];
      const succ = next(frame.v);
      if (frame.i < succ.length) {
        const w = succ[frame.i];
        frame.i += 1;
        if (!index.has(w)) {
          visit(w);
          work.push({ v: w, i: 0 });
        } else if (onStack.has(w)) low.set(frame.v, Math.min(low.get(frame.v), index.get(w)));
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].v;
        low.set(parent, Math.min(low.get(parent), low.get(frame.v)));
      }
      if (low.get(frame.v) === index.get(frame.v)) {
        const component = [];
        let w;
        do {
          w = stack.pop();
          onStack.delete(w);
          component.push(w);
        } while (w !== frame.v);
        out.push(component);
      }
    }
  }
  return out;
}

// One cycle through `from` inside `members`, as a path (BFS, shortest).
function cyclePath(from, members, next) {
  const prev = new Map();
  const queue = [from];
  while (queue.length) {
    const v = queue.shift();
    for (const w of next(v)) {
      if (!members.has(w)) continue;
      if (w === from) {
        const out = [from];
        for (let at = v; at !== from; at = prev.get(at)) out.unshift(at);
        out.unshift(from);
        return out;
      }
      if (!prev.has(w)) {
        prev.set(w, v);
        queue.push(w);
      }
    }
  }
  return [from, from];
}

function s1Cycles(model) {
  const next = (rel) => model.staticNext.get(rel) ?? [];
  const problems = [];
  for (const component of components(model.server, next)) {
    const members = new Set(component);
    if (component.length === 1 && !next(component[0]).includes(component[0])) continue;
    const first = [...members].sort()[0];
    problems.push(`a cycle among ${[...members].sort().join(", ")} (${cyclePath(first, members, next).join(" -> ")})`);
  }
  const edges = [...model.staticNext.values()].reduce((sum, list) => sum + list.length, 0);
  return { problems, checked: edges };
}

function layerProblems(model, rule) {
  const problems = [];
  let checked = 0;
  for (const layer of LAYERS.filter((l) => l.rule === rule)) {
    for (const rel of model.server.filter((file) => file.startsWith(layer.dir))) {
      checked += 1;
      for (const e of model.edges.get(rel) ?? []) {
        const at = `${rel}:${e.line}`;
        if (e.to === "builtin" || e.to === "npm") continue;
        if (e.to === "computed") problems.push(`${at} a computed import() (name the module literally, so the layer is checked)`);
        else if (e.to !== "repo") problems.push(`${at} imports ${JSON.stringify(e.spec)}: outside the repo`);
        else if (!layer.allowed.some((dir) => e.target.startsWith(dir))) {
          problems.push(`${at} imports ${e.target}: ${layer.dir}** imports only ${layer.allowed.map((dir) => `${dir}**`).join(", ")}`);
        }
      }
    }
  }
  return { problems, checked };
}

function s4CoreImportsPlugin(model) {
  const problems = [];
  let checked = 0;
  for (const rel of model.server.filter((file) => !file.startsWith("plugins/"))) {
    for (const e of model.edges.get(rel) ?? []) {
      if (e.to !== "repo" || !e.target.startsWith("plugins/")) continue;
      checked += 1;
      if (e.target === "plugins/index.js" && model.allow.indexImporters.includes(rel)) continue;
      if (model.entries.has(rel) && e.target.startsWith(`plugins/${model.entries.get(rel)}/`)) continue;
      if (model.allow.transitional.some((entry) => transitionalMatch(entry, rel, e.target))) continue;
      problems.push(e.target === "plugins/index.js"
        ? `${rel}:${e.line} imports plugins/index.js: only ${model.allow.indexImporters.join(" and ")} do (the plugin host)`
        : `${rel}:${e.line} imports ${e.target}: the core never imports a plugin (the host loads it through plugins/index.js)`);
    }
  }
  return { problems, checked };
}

function s5AllowlistExists(model) {
  const problems = [];
  let checked = 0;
  const every = new Set(model.tree.all());
  const exists = (rel) => every.has(rel);
  for (const rel of model.allow.indexImporters) {
    checked += 1;
    if (!exists(rel)) problems.push(`INDEX_IMPORTERS names ${rel}, which does not exist: update scripts/plugin-layering-allowlist.mjs`);
  }
  for (const entry of model.allow.transitional) {
    checked += 1;
    if (!exists(entry.from)) problems.push(`TRANSITIONAL_CORE_IMPORTS from ${entry.from}, which does not exist`);
    const re = globRe(String(entry.to));
    if (![...every].some((rel) => re.test(rel))) problems.push(`TRANSITIONAL_CORE_IMPORTS to ${entry.to}, which matches no file`);
  }
  for (const [rel, id] of model.entries) {
    checked += 1;
    if (!exists(rel)) problems.push(`plugins/${id}/manifest.js lists ${rel} in entries, which does not exist`);
  }
  return { problems, checked };
}

function s6NoScripts(model) {
  const problems = [];
  for (const rel of model.server) {
    for (const e of model.edges.get(rel) ?? []) {
      if (e.to === "repo" && /^(?:scripts|test)\//.test(e.target)) {
        problems.push(`${rel}:${e.line} imports ${e.target}: production code never imports scripts/ or test/`);
      }
    }
  }
  return { problems, checked: model.server.length };
}

function s7Routes(model) {
  const root = COMPOSITION_ROOTS.find((rel) => model.tree.has(rel)) ?? null;
  const routes = new Set(model.server.filter((rel) => ROUTES_RE.test(rel)));
  const problems = [];
  for (const rel of model.server) {
    if (rel === root) continue;
    for (const e of model.edges.get(rel) ?? []) {
      if (e.to === "repo" && routes.has(e.target)) {
        problems.push(`${rel}:${e.line} imports ${e.target}: only the composition root (${root ?? "none found"}) imports a */routes.js`);
      }
    }
  }
  return { problems, checked: routes.size, root };
}

// The waits in `node` (a function or a whole module): await, for await, an
// async function, a `.then(` call.
function waitsIn(node) {
  const out = [];
  walkAst(node, (n) => {
    if (n.type === "AwaitExpression") out.push(`${lineOf(n)}: await`);
    else if (n.type === "ForOfStatement" && n.await) out.push(`${lineOf(n)}: for await`);
    else if (FUNCTION_TYPES.has(n.type) && n.async) out.push(`${lineOf(n)}: an async function`);
    else if (n.type === "CallExpression" && n.callee.type === "MemberExpression"
      && (n.callee.computed ? literalOf(n.callee.property) : n.callee.property.name) === "then") out.push(`${lineOf(n)}: .then(`);
  });
  return out;
}

// The same-file functions named `name` (declared, or a const/let initialized to one).
function localFunctions(ast, name) {
  const out = [];
  walkAst(ast, (n) => {
    if (n.type === "FunctionDeclaration" && n.id?.name === name) out.push(n);
    else if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.id.name === name && FUNCTION_TYPES.has(n.init?.type)) out.push(n.init);
  });
  return out;
}

// The function `name` resolves to in this file: the top-level one, else the
// only one; null when there is none or more than one.
function resolveFunction(ast, name) {
  if (bindingCount(ast, name) !== 1) return null;
  return topLevelFunction(ast, name) ?? localFunctions(ast, name)[0] ?? null;
}

// The names a binding pattern (a parameter, a declarator id) binds.
function patternNames(node, out = []) {
  if (!node) return out;
  if (node.type === "Identifier") out.push(node.name);
  else if (node.type === "AssignmentPattern") patternNames(node.left, out);
  else if (node.type === "RestElement") patternNames(node.argument, out);
  else if (node.type === "ArrayPattern") for (const el of node.elements) patternNames(el, out);
  else if (node.type === "ObjectPattern") for (const prop of node.properties) patternNames(prop.type === "RestElement" ? prop : prop.value, out);
  return out;
}

// How many times a file binds `name` (declarations, declarators, parameters,
// imports, catch params), so a shadowed name is never resolved to the wrong one.
function bindingCount(ast, name) {
  let count = 0;
  walkAst(ast, (n) => {
    if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id?.name === name) count += 1;
    else if (n.type === "VariableDeclarator") count += patternNames(n.id).filter((x) => x === name).length;
    else if (n.type === "ImportSpecifier" || n.type === "ImportDefaultSpecifier" || n.type === "ImportNamespaceSpecifier") {
      if (n.local.name === name) count += 1;
    } else if (n.type === "CatchClause") count += patternNames(n.param).filter((x) => x === name).length;
    if (FUNCTION_TYPES.has(n.type)) for (const param of n.params) count += patternNames(param).filter((x) => x === name).length;
  });
  return count;
}

// The functions a value names: an inline function, a same-file function by
// name, or a wrapper call's (syncRoute(fn), memo(fn)) function arguments.
// {fns, unread}: unread lists what cannot be read (an import, an ambiguous
// name, a call with no function argument, any other expression).
function functionsOf(ast, node, out = { fns: [], unread: [] }) {
  if (FUNCTION_TYPES.has(node.type)) out.fns.push(node);
  else if (node.type === "Identifier") {
    const fn = resolveFunction(ast, node.name);
    if (fn) out.fns.push(fn);
    else out.unread.push(`${node.name} (not one function this file defines)`);
  } else if (node.type === "CallExpression" || node.type === "NewExpression") {
    // The wrapper itself, when this file defines it: what it returns runs.
    const callee = node.callee;
    if (FUNCTION_TYPES.has(callee.type)) out.fns.push(callee);
    else if (callee.type === "Identifier" && resolveFunction(ast, callee.name)) out.fns.push(resolveFunction(ast, callee.name));
    const args = node.arguments.filter((arg) => FUNCTION_TYPES.has(arg.type) || ["Identifier", "CallExpression"].includes(arg.type));
    if (!args.length) out.unread.push("a call with no function argument");
    for (const arg of args) functionsOf(ast, arg, out);
  } else out.unread.push(`a ${node.type}`);
  return out;
}

function s8Signal(model) {
  const problems = [];
  let handlers = 0;
  let routes = 0;
  const signalFiles = model.server.filter((rel) => rel.startsWith(SIGNAL_DIR));
  // From 4.19a (a file under the dir registers the route) the dir is read
  // whole; the locator keeps checking what it can still find elsewhere but no
  // longer fails closed.
  const strict = !signalFiles.some((rel) => (model.tree.read(rel) ?? "").includes(SIGNAL_ROUTE));
  for (const rel of model.server.filter((file) => !file.startsWith(SIGNAL_DIR))) {
    const ast = model.asts.get(rel);
    if (!ast || !(model.tree.read(rel) ?? "").includes(SIGNAL_ROUTE)) continue;
    walkAst(ast, (n) => {
      if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression" || n.callee.computed
        || n.callee.property.name !== "post" || literalOf(n.arguments[0]) !== SIGNAL_ROUTE || n.arguments.length < 2) return;
      routes += 1;
      const { fns, unread } = functionsOf(ast, n.arguments[n.arguments.length - 1]);
      if (strict) for (const what of unread) problems.push(`${rel}:${lineOf(n)} the /signal handler is ${what}: S8 cannot read it`);
      handlers += fns.length;
      for (const fn of fns) for (const wait of waitsIn(fn)) problems.push(`${rel}:${wait} in the /signal handler (it stays synchronous)`);
    });
  }
  for (const rel of signalFiles) {
    const ast = model.asts.get(rel);
    if (ast) for (const wait of waitsIn(ast)) problems.push(`${rel}:${wait} under ${SIGNAL_DIR} (the /signal path stays synchronous)`);
  }
  if (strict && !routes) {
    problems.push(`no app.post(${JSON.stringify(SIGNAL_ROUTE)}, …) handler and no ${SIGNAL_DIR}: update S8's locator`);
  }
  return { problems, checked: (strict ? handlers : 0) + signalFiles.length };
}

function s9SharedAndPublic(model) {
  const problems = [];
  for (const rel of model.shared) {
    for (const e of model.edges.get(rel) ?? []) {
      problems.push(`${rel}:${e.line} imports ${JSON.stringify(e.spec ?? "(computed)")}: shared/ stays import-free (it loads in Node and the browser)`);
    }
  }
  for (const rel of model.server) {
    for (const e of model.edges.get(rel) ?? []) {
      if (e.to === "repo" && e.target.startsWith("public/")) {
        problems.push(`${rel}:${e.line} imports ${e.target}: the server imports shared/, never public/`);
      }
    }
  }
  return { problems, checked: model.shared.length };
}

// What runs at load in an expression: a call, a new, a tagged template, an
// import(), an await or an assignment. Function bodies run later; a class's
// heritage, computed keys, static blocks and static fields run now.
function loadTimeRuns(node, out = []) {
  if (!node || typeof node.type !== "string" || FUNCTION_TYPES.has(node.type)) return out;
  if (node.type === "ClassDeclaration" || node.type === "ClassExpression") return classLoadRuns(node, out);
  const runs = {
    CallExpression: "a call", NewExpression: "a new", TaggedTemplateExpression: "a tagged template",
    ImportExpression: "an import()", AwaitExpression: "an await", AssignmentExpression: "an assignment",
    UpdateExpression: "an assignment",
  }[node.type] ?? (node.type === "UnaryExpression" && node.operator === "delete" ? "a delete" : null);
  if (runs) out.push(`${lineOf(node)}: ${runs}`);
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) continue;
    const child = node[key];
    if (Array.isArray(child)) for (const item of child) loadTimeRuns(item, out);
    else if (child && typeof child.type === "string") loadTimeRuns(child, out);
  }
  return out;
}

function classLoadRuns(cls, out) {
  loadTimeRuns(cls.superClass, out);
  for (const element of cls.body.body) {
    if (element.computed) loadTimeRuns(element.key, out);
    if (element.type === "StaticBlock") out.push(`${lineOf(element)}: a static block`);
    else if (element.type === "PropertyDefinition" && element.static) loadTimeRuns(element.value, out);
  }
  return out;
}

// S10 for one module: what its top level runs. [] means importing it runs nothing.
export function importCheckProblems(ast) {
  const out = [];
  const declaration = (decl) => {
    if (decl.type === "FunctionDeclaration") return;
    if (decl.type === "ClassDeclaration") {
      classLoadRuns(decl, out);
      return;
    }
    if (decl.type === "VariableDeclaration") {
      if (decl.kind !== "const" && decl.kind !== "let") out.push(`${lineOf(decl)}: ${decl.kind} (const or let)`);
      for (const d of decl.declarations) {
        loadTimeRuns(d.id, out);
        loadTimeRuns(d.init, out);
      }
      return;
    }
    out.push(`${lineOf(decl)}: a top-level ${decl.type}`);
  };
  for (const stmt of ast.body) {
    if (stmt.type === "ImportDeclaration" || stmt.type === "ExportAllDeclaration" || stmt.type === "EmptyStatement") continue;
    if (stmt.type === "ExpressionStatement" && stmt.directive) continue;
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.declaration) declaration(stmt.declaration);
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") declaration(decl);
      else loadTimeRuns(decl, out);
    } else declaration(stmt);
  }
  return out;
}

function s10ImportCheck(model) {
  const problems = [];
  let checked = 0;
  for (const rel of IMPORT_CHECK_TARGETS.filter((file) => model.tree.has(file))) {
    checked += 1;
    const ast = model.asts.get(rel);
    if (ast) for (const run of importCheckProblems(ast)) problems.push(`${rel}:${run} at the top level (--import-check must run nothing)`);
  }
  return { problems, checked };
}

// A top-level function named `name`: declared (exported or not) or a const/let.
function topLevelFunction(ast, name) {
  for (const stmt of ast.body) {
    const decl = stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration" ? stmt.declaration : stmt;
    if (decl?.type === "FunctionDeclaration" && decl.id?.name === name) return decl;
    if (decl?.type === "VariableDeclaration") {
      const d = decl.declarations.find((x) => x.id.type === "Identifier" && x.id.name === name && FUNCTION_TYPES.has(x.init?.type));
      if (d) return d.init;
    }
  }
  return null;
}

function s11NoLet(model) {
  const problems = [];
  let checked = 0;
  if (!model.tree.has(APP_FILE)) return { problems, checked, dormant: true };
  for (const [rel, name] of NO_LET_BODIES) {
    if (!model.tree.has(rel)) continue;
    const ast = model.asts.get(rel);
    if (!ast) continue;
    const fn = topLevelFunction(ast, name);
    if (!fn) {
      problems.push(`${rel}: no top-level ${name}() (S11 reads its body)`);
      continue;
    }
    checked += 1;
    if (fn.body.type !== "BlockStatement") continue;
    for (const stmt of fn.body.body) {
      if (stmt.type === "VariableDeclaration" && stmt.kind === "let") {
        problems.push(`${rel}:${lineOf(stmt)} a let directly in ${name}() (hold state in an owned object)`);
      }
    }
  }
  return { problems, checked };
}

// A one-line forwarder `(...a) => x.name(...a)`: checked, but not a definition.
// The callee of a one-line `(…) => x.name(…)` (optional chains unwrapped), or null.
function forwardCallee(fn) {
  let body = fn.body.type === "BlockStatement"
    ? (fn.body.body.length === 1 && fn.body.body[0].type === "ReturnStatement" ? fn.body.body[0].argument : null)
    : fn.body;
  if (body?.type === "ChainExpression") body = body.expression;
  return body?.type === "CallExpression" ? body.callee : null;
}

// What a reference names: an identifier, or a member's property (a computed
// one only when it is a literal); null otherwise.
function referenceName(node) {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression") return node.computed ? literalOf(node.property) : node.property.name;
  return null;
}

// Every binding of a SYNC_PATH name in a module: {defs: [{name, fn, real}],
// problems}. A default parameter or a forwarder is checked but not `real`; a
// name bound to another name, or to what S12 cannot read, is a problem.
function syncPathBindings(ast, rel) {
  const names = new Set(SYNC_PATH);
  const defs = [];
  const problems = [];
  const patternKeys = new Set();
  const bind = (name, value, node, { real = true } = {}) => {
    if (!names.has(name) || !value) return;
    const at = `${rel}:${lineOf(node)}`;
    if (value.type === "ChainExpression") return bind(name, value.expression, node, { real });
    if (value.type === "ConditionalExpression" || value.type === "LogicalExpression") {
      // A fallback arm is checked, but no arm alone is the definition.
      for (const arm of value.type === "LogicalExpression" ? [value.left, value.right] : [value.consequent, value.alternate]) {
        bind(name, arm, node, { real: false });
      }
      return;
    }
    if (FUNCTION_TYPES.has(value.type)) {
      const target = referenceName(forwardCallee(value));
      // `(id) => impl.nameAsync(id)`: a forwarder to a renamed variant.
      const variant = target !== null && target !== name && target.startsWith(name);
      defs.push({ name, fn: value, real: real && target !== name && !variant });
      if (variant) {
        const fn = forwardCallee(value).type === "Identifier" ? resolveFunction(ast, target) : null;
        if (fn) defs.push({ name, fn, real });
        else problems.push(`${at} ${name} forwards to ${target}: S12 cannot read it (call the sync reader, or define it here)`);
      }
      return;
    }
    if (value.type === "CallExpression" || value.type === "NewExpression") {
      const { fns, unread } = functionsOf(ast, value);
      for (const fn of fns) defs.push({ name, fn, real });
      for (const what of unread) problems.push(`${at} ${name} is bound to a call over ${what}: S12 cannot read it`);
      return;
    }
    if (value.type === "Literal" || (value.type === "Identifier" && value.name === "undefined")) return;
    const ref = referenceName(value);
    if (ref === name) return;
    const fn = value.type === "Identifier" ? resolveFunction(ast, ref) : null;
    if (fn) defs.push({ name, fn, real });
    else problems.push(`${at} ${name} is bound to ${ref ?? `a ${value.type}`}: S12 cannot read it (bind the same name, or define it here)`);
  };
  const alias = (name, other, node) => {
    if (names.has(name) && other !== name) problems.push(`${rel}:${lineOf(node)} ${name} is bound to ${other}: S12 cannot read it (bind the same name, or define it here)`);
  };
  walkAst(ast, (n) => {
    if (n.type === "ObjectPattern") for (const prop of n.properties) patternKeys.add(prop);
    if (n.type === "ExportNamedDeclaration") {
      for (const spec of n.specifiers) {
        const exported = nameOf(spec.exported);
        const local = nameOf(spec.local);
        if (exported === local) continue;
        if (n.source) alias(exported, local, spec);
        else bind(exported, spec.local, spec);
      }
    } else if (n.type === "ImportSpecifier") alias(n.local.name, nameOf(n.imported), n);
    else if (n.type === "ImportDefaultSpecifier") alias(n.local.name, "a default export", n);
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") {
      if (n.id) bind(n.id.name, n, n);
    } else if (n.type === "VariableDeclarator" && n.id.type === "Identifier") bind(n.id.name, n.init, n);
    else if (n.type === "AssignmentPattern" && n.left.type === "Identifier") bind(n.left.name, n.right, n, { real: false });
    else if ((n.type === "Property" || n.type === "MethodDefinition" || n.type === "PropertyDefinition") && !n.computed) {
      // A destructuring `{ name: local }` binds `local`, not `name`.
      if (!patternKeys.has(n)) bind(nameOf(n.key), n.value, n);
    } else if (n.type === "AssignmentExpression") {
      const left = n.left;
      bind(left.type === "Identifier" ? left.name : left.type === "MemberExpression" && !left.computed ? left.property.name : null, n.right, n);
    }
  });
  // A named function expression in a declarator is one definition, not two.
  const unique = defs.filter((d, i) => defs.findIndex((x) => x.fn === d.fn) === i)
    .map((d) => ({ ...d, real: defs.some((x) => x.fn === d.fn && x.real) }));
  return { defs: unique, problems };
}

// The calls in `node` (nested functions included) to a name ending in
// "Async" (an identifier, or a member's property): "<line>: <callee>".
function asyncVariantCallsIn(node) {
  const out = [];
  walkAst(node, (n) => {
    if (n.type !== "CallExpression") return;
    const callee = referenceName(n.callee.type === "ChainExpression" ? n.callee.expression : n.callee);
    if (callee && /.Async$/.test(callee)) out.push(`${lineOf(n)}: ${callee}`);
  });
  return out;
}

function s12SyncPath(model) {
  const problems = [];
  const real = new Map(SYNC_PATH.map((name) => [name, 0]));
  let checked = 0;
  for (const rel of model.server) {
    const ast = model.asts.get(rel);
    if (!ast) continue;
    const found = syncPathBindings(ast, rel);
    problems.push(...found.problems);
    for (const { name, fn, real: isReal } of found.defs) {
      checked += 1;
      if (isReal) real.set(name, real.get(name) + 1);
      for (const wait of waitsIn(fn)) problems.push(`${rel}:${wait} in ${name} (a sync-path reader: see SYNC_PATH's why)`);
      for (const call of asyncVariantCallsIn(fn)) {
        problems.push(`${rel}:${call} called in ${name} (an *Async variant's Promise where a sync-path reader needs the answer: see SYNC_PATH's why)`);
      }
    }
  }
  for (const [name, count] of real) {
    if (!count) problems.push(`no definition of ${name} in the server: a rename updates SYNC_PATH (and keeps it synchronous)`);
  }
  return { problems, checked };
}

// S13: a member call's name ("on", or the literal in obj["on"]).
const memberName = (node) => (node?.type !== "MemberExpression" ? null : node.computed ? literalOf(node.property) : node.property.name);

const WS_CLASSES = new Set(["WebSocketServer", "Server"]);
// `ws` itself: require("ws"), import("ws"), either awaited.
function isWsSource(node) {
  const n = node?.type === "AwaitExpression" ? node.argument : node;
  if (n?.type === "ImportExpression") return literalOf(n.source) === "ws";
  return n?.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "require" && literalOf(n.arguments[0]) === "ws";
}

// The names a file gives the `ws` WebSocketServer class: {ctors, namespaces}.
// Two passes, so `const { Server } = ws` sees a namespace bound anywhere.
function wsNamesOf(ast) {
  const ctors = new Set(["WebSocketServer"]);
  const namespaces = new Set(["WebSocket"]);
  const isWs = (node) => isWsSource(node) || (node?.type === "Identifier" && namespaces.has(node.name));
  for (let pass = 0; pass < 2; pass += 1) {
    walkAst(ast, (node) => {
      if (node.type === "ImportDeclaration" && node.source.value === "ws") {
        for (const spec of node.specifiers) {
          if (spec.type === "ImportSpecifier" && WS_CLASSES.has(nameOf(spec.imported))) ctors.add(spec.local.name);
          else if (spec.type !== "ImportSpecifier") namespaces.add(spec.local.name);
        }
      } else if (node.type === "VariableDeclarator" && isWs(node.init)) {
        if (node.id.type === "Identifier") namespaces.add(node.id.name);
        else if (node.id.type === "ObjectPattern") {
          for (const prop of node.id.properties) {
            const local = prop.value?.type === "AssignmentPattern" ? prop.value.left : prop.value;
            if (prop.type === "Property" && !prop.computed && WS_CLASSES.has(nameOf(prop.key)) && local?.type === "Identifier") ctors.add(local.name);
          }
        }
      }
    });
  }
  return { ctors, isWs };
}

// A call that adds an "upgrade" listener: emitter.on("upgrade", …) and its
// kin (computed member too), emitter.on.call/apply(emitter, "upgrade", …),
// and node:events' on/once(emitter, "upgrade").
function listensForUpgrade(node) {
  if (node.type !== "CallExpression") return false;
  const args = node.arguments;
  const method = memberName(node.callee);
  if (LISTEN_METHODS.has(method) && literalOf(args[0]) === "upgrade") return true;
  if ((method === "call" || method === "apply") && LISTEN_METHODS.has(memberName(node.callee.object))) {
    const event = method === "apply" && args[1]?.type === "ArrayExpression" ? args[1].elements[0] : args[1];
    return literalOf(event) === "upgrade";
  }
  const helper = method ?? (node.callee.type === "Identifier" ? node.callee.name : null);
  return (helper === "on" || helper === "once") && literalOf(args[1]) === "upgrade";
}

function s13UpgradeListener(model) {
  const problems = [];
  let routerListens = 0;
  for (const rel of model.server) {
    const ast = model.asts.get(rel);
    if (!ast) continue;
    const ws = wsNamesOf(ast);
    walkAst(ast, (node) => {
      if (listensForUpgrade(node)) {
        if (rel === UPGRADE_ROUTER) routerListens += 1;
        else problems.push(`${rel}:${lineOf(node)} listens for "upgrade": only ${UPGRADE_ROUTER} does (add a route there, or ctx.upgrades.register)`);
      }
      if (node.type !== "NewExpression") return;
      const callee = node.callee;
      const isWss = (callee.type === "Identifier" && ws.ctors.has(callee.name))
        || (callee.type === "MemberExpression" && ws.isWs(callee.object) && WS_CLASSES.has(memberName(callee)));
      if (!isWss) return;
      const props = node.arguments[0]?.type === "ObjectExpression" ? node.arguments[0].properties : null;
      const keyOf = (p) => (p.type !== "Property" ? null : p.computed ? literalOf(p.key) : nameOf(p.key));
      const noServer = props?.some((p) => keyOf(p) === "noServer" && p.value.type === "Literal" && p.value.value === true);
      const listens = !props || props.some((p) => p.type !== "Property" || keyOf(p) === null || keyOf(p) === "server" || keyOf(p) === "port");
      if (!noServer || listens) {
        problems.push(`${rel}:${lineOf(node)} a WebSocketServer that is not {noServer: true} listens for "upgrade" itself (route it through ${UPGRADE_ROUTER})`);
      }
    });
  }
  if (!model.server.includes(UPGRADE_ROUTER)) problems.push(`no ${UPGRADE_ROUTER}: update S13's UPGRADE_ROUTER`);
  else if (routerListens !== 1) problems.push(`${UPGRADE_ROUTER} listens for "upgrade" ${routerListens} times (it holds the one listener)`);
  return { problems, checked: model.server.length };
}

// --- analyze -----------------------------------------------------------------

// Every rule over `tree`: {S1: {problems, checked, …}, …, parse: [problems]}.
export async function analyze(tree, { allow = CHECKOUT_ALLOW } = {}) {
  const server = tree.files.filter((rel) => !SHARED_GLOBS.some((glob) => globRe(glob).test(rel)));
  const shared = tree.files.filter((rel) => !server.includes(rel));
  const asts = new Map();
  const parse = [];
  for (const rel of tree.files) {
    const text = tree.read(rel);
    if (text === null) continue;
    try {
      asts.set(rel, parseModule(text));
    } catch (error) {
      parse.push(`${rel}: does not parse (${error.message})`);
    }
  }
  const edges = new Map([...asts].map(([rel, ast]) => [rel, edgesOf(ast, rel)]));
  const staticNext = new Map([...edges].map(([rel, list]) => [
    rel, [...new Set(list.filter((e) => e.kind === "static" && e.to === "repo").map((e) => e.target))],
  ]));
  const manifests = server.filter((rel) => /^plugins\/[^/]+\/manifest\.js$/.test(rel));
  const { entries, problems: manifestProblems } = await manifestEntries(tree.root, manifests, (rel) => asts.get(rel) ?? null);
  parse.push(...manifestProblems);
  const model = { tree, server, shared, asts, edges, staticNext, entries, allow };
  return {
    S1: s1Cycles(model),
    S2: layerProblems(model, "S2"),
    S3: layerProblems(model, "S3"),
    S4: s4CoreImportsPlugin(model),
    S5: s5AllowlistExists(model),
    S6: s6NoScripts(model),
    S7: s7Routes(model),
    S8: s8Signal(model),
    S9: s9SharedAndPublic(model),
    S10: s10ImportCheck(model),
    S11: s11NoLet(model),
    S12: s12SyncPath(model),
    S13: s13UpgradeListener(model),
    parse,
  };
}

// --- run ---------------------------------------------------------------------

// Each fail case is the pass tree plus scripts/fixtures/server-layering/<overlay>
// (files added or replaced), less `remove`; `rule: null` must pass everything.
const FIXTURE_ALLOW = Object.freeze({
  indexImporters: ["server.js", "plugin-host.js"],
  transitional: [{ from: "server.js", to: "plugins/acme/server/**", since: "2026-01-01", until: "9.99", why: "a fixture entry" }],
});
const CASES = Object.freeze([
  { rule: "S1", overlay: "s1-cycle", match: /a cycle among src\/server\/core\/bus\.js, src\/server\/core\/clock\.js, src\/server\/platform\/host-info\.js \(src\/server\/core\/bus\.js -> src\/server\/core\/clock\.js -> src\/server\/core\/bus\.js\)/ },
  { rule: "S2", overlay: "s2-core-imports-agents", match: /src\/server\/core\/clock\.js:\d+ imports src\/server\/agents\/recovery\.js/ },
  { rule: "S2", overlay: "s2-platform-imports-http", match: /src\/server\/platform\/host-info\.js:\d+ imports src\/server\/http\/reply\.js/ },
  { rule: "S3", overlay: "s3-http-imports-platform", match: /src\/server\/http\/reply\.js:\d+ imports src\/server\/platform\/host-info\.js/ },
  { rule: "S4", overlay: "s4-core-imports-plugin", match: /src\/server\/stray-feed\.js:\d+ imports plugins\/acme\/server\/feed\.js/ },
  { rule: "S4", overlay: "s4-index-importer", match: /src\/server\/stray-index\.js:\d+ imports plugins\/index\.js/ },
  {
    rule: "S5", overlay: null, match: /INDEX_IMPORTERS names gone-host\.js/,
    allow: { ...FIXTURE_ALLOW, indexImporters: [...FIXTURE_ALLOW.indexImporters, "gone-host.js"] },
  },
  { rule: "S5", overlay: "s5-entries-missing", match: /lists acme-gone\.js in entries/ },
  { rule: "S6", overlay: "s6-imports-scripts", match: /src\/server\/stray-tool\.js:\d+ imports scripts\/tool\.mjs/ },
  { rule: "S7", overlay: "s7-routes-elsewhere", match: /src\/server\/stray-mount\.js:\d+ imports src\/server\/agents\/routes\.js/ },
  { rule: "S7", overlay: "s7-main-after-app", match: /src\/server\/main\.js:\d+ imports src\/server\/agents\/routes\.js: only the composition root \(src\/server\/app\.js\)/ },
  { rule: "S8", overlay: "s8-handler-awaits", match: /routes\.js:\d+: await in the \/signal handler/ },
  { rule: "S8", overlay: "s8-handler-then", match: /routes\.js:\d+: \.then\( in the \/signal handler/ },
  { rule: "S8", overlay: "s8-wrapped-handler-awaits", match: /routes\.js:\d+: await in the \/signal handler/ },
  { rule: "S8", overlay: "s8-imported-handler", match: /routes\.js:\d+ the \/signal handler is handleSignal \(not one function this file defines\)/ },
  { rule: "S8", overlay: "s8-dir-without-route", match: /routes\.js:\d+ the \/signal handler is handleSignal \(not one function this file defines\)/ },
  { rule: "S8", overlay: "s8-wrapper-returns-async", match: /routes\.js:\d+: an async function in the \/signal handler/ },
  { rule: "S8", overlay: "s8-shadowed-handler", match: /routes\.js:\d+ the \/signal handler is handleSignal \(not one function this file defines\)/ },
  { rule: "S8", overlay: "s8-signal-dir-async", match: /src\/server\/agents\/signal\/spool\.js:\d+: an async function under/ },
  { rule: "S8", overlay: "s8-no-handler", match: /no app\.post\("\/api\/terminals\/:id\/signal", …\) handler/ },
  { rule: "S9", overlay: "s9-shared-imports", match: /shared\/widget-model\.js:\d+ imports "node:path"/ },
  { rule: "S9", overlay: "s9-imports-public", match: /src\/server\/stray-view\.js:\d+ imports public\/js\/panel\.js/ },
  { rule: "S10", overlay: "s10-call-in-initializer", match: /daemon\.js:\d+: a call at the top level/ },
  { rule: "S10", overlay: "s10-top-level-statement", match: /main\.js:\d+: a top-level ExpressionStatement/ },
  { rule: "S11", overlay: "s11-let-in-create-app", match: /app\.js:\d+ a let directly in createApp\(\)/ },
  { rule: "S12", overlay: "s12-async-reader", match: /recovery\.js:\d+: an async function in readCodexThreadState/ },
  { rule: "S12", overlay: "s12-renamed-reader", match: /no definition of discoverCursorResume/ },
  { rule: "S12", overlay: "s12-wrapped-async", match: /wiring\.js:\d+: an async function in readCodexThreadState/ },
  { rule: "S12", overlay: "s12-export-alias", match: /wiring\.js:\d+: an async function in readCodexThreadState/ },
  { rule: "S12", overlay: "s12-import-alias", match: /wiring\.js:\d+ readCodexThreadState is bound to scheduleRetry/ },
  { rule: "S12", overlay: "s12-fallback-async", match: /wiring\.js:\d+: an async function in readCodexThreadState/ },
  { rule: "S12", overlay: "s12-variant-forwarder", match: /wiring\.js:\d+ readCodexThreadState forwards to readCodexThreadStateAsync/ },
  { rule: "S12", overlay: "s12-alias-async", match: /wiring\.js:\d+ readCodexThreadState is bound to readCodexThreadStateAsync/ },
  { rule: "S12", overlay: "s12-calls-async-variant", match: /recovery\.js:\d+: bootstrapExistingAgentResumeAsync called in seedLiveAgentResumeClaims/ },
  { rule: "S13", overlay: "s13-second-listener", match: /stray-socket\.js:\d+ listens for "upgrade"/ },
  { rule: "S13", overlay: "s13-computed-listener", match: /stray-prepend\.js:\d+ listens for "upgrade"/ },
  { rule: "S13", overlay: "s13-own-server-wss", match: /stray-wss\.js:\d+ a WebSocketServer that is not \{noServer: true\}/ },
  { rule: "S13", overlay: "s13-router-without-listener", match: /upgrade-router\.js listens for "upgrade" 0 times/ },
  { rule: "S13", overlay: "s13-lazy-wss", match: /stray-lazy\.js:\d+ a WebSocketServer that is not \{noServer: true\}/ },
  { rule: "S13", overlay: "s13-events-helper", match: /stray-events\.js:\d+ listens for "upgrade"/ },
  // Before 4.21 (no app.js): S11 sleeps and main.js is the composition root.
  { rule: null, overlay: "pass-before-app", remove: ["src/server/app.js"] },
  // From 4.19a: the handler leaves app.post for src/server/agents/signal/**.
  { rule: null, overlay: "pass-signal-dir" },
]);

async function main() {
  // This checkout.
  const found = await analyze(checkoutTree());
  check("this checkout: every server and shared file parses", found.parse.length === 0, found.parse.join("; "));
  const dormant = {
    S3: found.S3.checked === 0 && "no src/server/http/ file yet",
    S7: found.S7.checked === 0 && "no */routes.js yet",
    S10: found.S10.checked === 0 && "no import-check target yet",
    S11: found.S11.dormant && "no src/server/app.js yet (4.21)",
  };
  for (const rule of RULES) {
    const r = found[rule];
    const state = `${dormant[rule] ? `dormant: ${dormant[rule]}` : `${r.checked} checked`}${rule === "S7" ? `; root ${r.root}` : ""}`;
    check(`this checkout: ${rule} holds (${state})`, r.problems.length === 0, r.problems.join("; "));
  }
  // The rules live today must see something, or they pass vacuously.
  for (const rule of ["S1", "S2", "S3", "S4", "S5", "S6", "S8", "S9", "S12", "S13"]) {
    check(`this checkout: ${rule} is live (it inspected something)`, found[rule].checked > 0, JSON.stringify(found[rule]));
  }

  // The fixture tree: every rule live and passing.
  const pass = await analyze(fixtureTree(), { allow: FIXTURE_ALLOW });
  check("fixture pass: every file parses", pass.parse.length === 0, pass.parse.join("; "));
  for (const rule of RULES) {
    check(`fixture pass: ${rule} holds and is live (${pass[rule].checked} checked)`,
      pass[rule].problems.length === 0 && pass[rule].checked > 0 && !pass[rule].dormant, JSON.stringify(pass[rule]));
  }
  check("fixture pass: the composition root is src/server/app.js", pass.S7.root === "src/server/app.js", pass.S7.root);

  for (const c of CASES) {
    const got = await analyze(fixtureTree({ overlay: c.overlay, remove: c.remove ?? [] }), { allow: c.allow ?? FIXTURE_ALLOW });
    const label = c.overlay ?? `${c.rule} (allowlist only)`;
    const others = RULES.filter((rule) => rule !== c.rule && got[rule].problems.length);
    check(`fixture ${label}: no other rule fails`, got.parse.length === 0 && others.length === 0,
      [...got.parse, ...others.map((rule) => `${rule}: ${got[rule].problems.join("; ")}`)].join(" | "));
    if (c.rule) {
      check(`fixture ${label}: ${c.rule} fails`, got[c.rule].problems.some((p) => c.match.test(p)), got[c.rule].problems.join("; ") || "no problem");
    }
  }
  const beforeApp = await analyze(fixtureTree({ overlay: "pass-before-app", remove: ["src/server/app.js"] }), { allow: FIXTURE_ALLOW });
  check("fixture pass-before-app: S11 sleeps and src/server/main.js is the composition root",
    beforeApp.S11.dormant === true && beforeApp.S7.root === "src/server/main.js", JSON.stringify({ S11: beforeApp.S11, root: beforeApp.S7.root }));
  const signalDir = await analyze(fixtureTree({ overlay: "pass-signal-dir" }), { allow: FIXTURE_ALLOW });
  check("fixture pass-signal-dir: S8 reads src/server/agents/signal/ whole (a syncRoute-wrapped router.post there)",
    signalDir.S8.checked === 1, JSON.stringify(signalDir.S8));
  const literal = fixtureTree();
  const tree = { ...literal, read: (rel) => (rel === "plugins/acme/manifest.js"
    ? 'const entries = ["acme-entry.js"];\nexport default { id: "acme", entries };\n' : literal.read(rel)) };
  const computed = await analyze(tree, { allow: FIXTURE_ALLOW });
  check("fixture: a manifest whose entries are not a literal is a problem, never imported from the checkout",
    computed.parse.some((p) => p.includes("list entries literally")), JSON.stringify(computed.parse));

  // S10's export, as the preflight probe will call it.
  check("importCheckProblems: a module of imports, declarations and call-free consts runs nothing",
    importCheckProblems(parseModule('import x from "./x.js";\nexport const A = { b: [1, "c"] };\nexport function main() { return x(); }\nclass K { static n = 1; }\nexport default K;\n')).length === 0);
  check("importCheckProblems: an IMPORT_CHECK_EXIT line runs something (shims are not targets)",
    importCheckProblems(parseModule('if (process.argv[2] === "--import-check") process.exit(0);\n')).length === 1);
  check("importCheckProblems: a static block, a computed key call and an assignment each run",
    importCheckProblems(parseModule("class A { static { go(); } }\nclass B { [key()] = 1; }\nexport const c = (globalThis.d = 1);\n")).length === 3);
  check("importCheckProblems: a destructuring default, a computed pattern key and a delete each run",
    importCheckProblems(parseModule("const { a = go() } = {};\nconst { [key()]: b } = {};\nconst c = delete globalThis.d;\n")).length === 3);

  finish("probe-server-layering");
}

const invokedAs = (() => {
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return null;
  }
})();
if (import.meta.url === invokedAs) await main();
