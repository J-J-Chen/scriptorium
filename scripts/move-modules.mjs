#!/usr/bin/env node
// scripts/move-modules.mjs — the move codemod (phase 4 increment 4.15): moves
// files and directories with `git mv` and rewrites what names them, so a module
// that moves (4.16's src/server/** tree) stays imported, scanned, linted,
// suppressed and documented.
//
// Run: node scripts/move-modules.mjs <manifest.json> [--write] [--root <dir>]
// A dry run by default: it prints every planned change, grouped by kind, and
// exits 0 (1 on an invalid manifest). --write applies them and writes the
// expanded, file-level manifest to scripts/moves/<increment>.json (appended to
// one already there, replaced when it is the input itself), which
// probe-lint-ratchet reads for renames. --root (the repo root by default) aims
// it at another checkout, such as the unit test's fixture tree.
//
// The manifest: {"increment": "4.16a1", "moves": [{"from": "a.js", "to":
// "src/server/core/a.js"}]}, repo-relative posix paths. A `from` may be a
// directory, moved as one unit (its tracked files; an untracked file in it
// refuses the move). Each `from` exists and is tracked, no `to` exists, no `to`
// lands in a directory another move vacates, and no two moves collide.
//
// The kinds:
//   - git mv: each file (parent dirs created; a moved directory's emptied
//     source dirs removed).
//   - import specifier: the relative specifiers of static import/export-from,
//     import("…") and require("…") in every JS/MJS/CJS file of SERVER_GLOBS,
//     CJS_GLOBS, FE_GLOBS, SCRIPT_GLOBS, test/** and EXEMPT, plus the moved
//     files: both a moved file's own specifiers and every specifier naming a
//     moved file. An extensionless specifier keeps its form. Bare and "/x" (the
//     FE's URL) specifiers are never repo paths, so they are left alone. acorn
//     finds the literal; only the text between its quotes changes.
//   - string path: path.join/resolve(<root>, "<x>", …) anywhere
//     (readFileSync(path.join(…)) included; several literal parts become one),
//     new URL("<rel>", import.meta.url) resolved from its own file (both
//     directions, as for a specifier), and scripts/source-globs.mjs's
//     MODULE_PATHS values. <root> is ROOT, ROOT_DIR or REPO_ROOT, or `repo`
//     where the file binds it to the checkout: every binding of it computes it
//     from import.meta, process.cwd() or a root name, with no literal part but
//     "." and ".." (never path.join(tmp, "repo"), a fixture repo). A string
//     path naming a ROOT_SHIMS path is never re-aimed at the moved module: it
//     keeps naming the shim, which keeps answering there (a moved file's own
//     new URL is re-aimed to keep naming it), and is listed under review by
//     hand.
//   - doc path: inline code (never a fenced block) in CLAUDE.md,
//     CLAUDE.local.md, docs/agents/*.md, public/js/CLAUDE.md and
//     docs/designs/*-DESIGN.md / *-HANDOFF.md: each whitespace-separated token that is a
//     moved path, a moved path with `:<line>`, or a path under a moved
//     directory (`config/**`; a bare top-level directory name such as `config`
//     is a word, left alone); and a markdown link whose target resolves to a
//     moved path from its doc (its label too when that is the path).
//   - eslint glob: the string literals of eslint.config.js's files/ignores
//     arrays (and of the top-level const arrays they name), of
//     scripts/source-globs.mjs's glob lists and the same quoted globs in
//     package.json's lint scripts, when one is a moved file, a moved directory
//     or under one (config/**/*.js -> src/server/core/config/**/*.js). A
//     source-globs entry whose new value another entry of its list already
//     covers (src/**/*.js) is dropped instead, here and in package.json, so
//     the lists stay minimal (gate-coverage pins them).
//   - re-key: eslint-suppressions.json's keys (re-sorted and written as ESLint
//     writes it), scripts/fixtures/lint-ratchet-allow.json's `file`,
//     scripts/fixtures/mirror-owners.json's owners and allowedReads keys,
//     scripts/plugin-layering-allowlist.mjs's INDEX_IMPORTERS and
//     TRANSITIONAL_CORE_IMPORTS `from`, and probe-plugin-layering.mjs's
//     SDK_FILE. The JSON is spliced, so its layout stays byte-identical. A
//     target missing from the tree is skipped.
//   - contract (printed, never rewritten): CONTRACTS below (restart-preflight.js's
//     PREFLIGHT_CHECKS, config.js's PTYHOST_BIN / CLAUDE_SESSION_RUNNER /
//     CLAUDE_SESSION_HOOK, which the string-path rewrite skips too,
//     leak-monitor.js's patterns, scripts/preflight.sh). A contract file that
//     has a MODULE_PATHS row is found through it. A move of a ROOT_SHIMS path
//     prints a WARNING line: it must leave a shim behind, and the string paths
//     naming it are kept (import specifiers, doc paths and re-keys follow the
//     move: they import, describe or locate the module's code).
//   - review by hand (printed): a string path naming a ROOT_SHIMS path (kept:
//     a spawn, argv or import-check needs the shim; re-aim it by hand only
//     where the site reads the module's source), a moved file that computes a
//     path from its own place (import.meta.url/dirname/filename, __dirname,
//     __filename) other than a re-aimed new URL, a fenced block or a
//     brace/glob pattern (`agent-{a,b}.js`) in a doc that names a moved path,
//     and a file that did not parse.
//
// After --write, every JS file of SCRIPT_GLOBS (scripts, probes, test/) is
// parsed again. A string literal whose whole value still names a moved path
// FAILS the run (exit 1, file:line listed; the rewritten files stay written for
// the operator to finish by hand): equal to it (a directory counts when the
// literal holds a "/"), a relative path that resolves to it from that file, or
// path.join(<root>, …) parts that join to it. An old path that exists again is
// left out (its shim keeps the reference valid). Listed under "review by hand
// after the move", never failing: such a literal naming a ROOT_SHIMS path (the
// shim answers there), and a moved path inside a larger string or template
// literal (too noisy to fail on), as a token delimited by whitespace, quotes or
// brackets: a "./x" or "../x" that resolves to it from that file, a "./x" that
// names it from the checkout root (a source written into a copied tree), or
// the repo path itself. A token naming a ROOT_SHIMS path is left out there (a
// command line or message naming the shim stays true), and import specifiers
// are the specifier pass's.
//
// The rewriters are exported for test/unit/move-modules.test.mjs; an import
// runs nothing (isEntry). main, planMoves, computeChanges and findUnrewritten
// take `shims` (ROOT_SHIMS by default), so the test can name a fixture shim.
// Never run --write against a checkout with work in progress: it stages the
// renames and rewrites files in place.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";
import { globRe } from "./plugin-layering-allowlist.mjs";
import { CJS_GLOBS, EXEMPT, FE_GLOBS, ROOT, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const posix = path.posix;

// probe-lint-ratchet.mjs's MOVES_DIR: it reads every manifest there for renames.
export const MOVES_DIR = "scripts/moves";
// The kinds, in print order.
export const KIND = Object.freeze({
  mv: "git mv",
  specifier: "import specifier",
  string: "string path",
  doc: "doc path",
  glob: "eslint glob",
  rekey: "re-key",
  contract: "contract (printed, never rewritten)",
  review: "review by hand",
});
// The JS files whose relative specifiers and string paths are rewritten.
export const CODE_GLOBS = Object.freeze([
  ...SERVER_GLOBS, ...CJS_GLOBS, ...FE_GLOBS, ...SCRIPT_GLOBS, "test/**/*.js", "test/**/*.cjs", ...EXEMPT,
]);
export const DOC_GLOBS = Object.freeze([
  "CLAUDE.md", "CLAUDE.local.md", "docs/agents/*.md", "public/js/CLAUDE.md", "docs/designs/*-DESIGN.md", "docs/designs/*-HANDOFF.md",
]);
// Permanent root paths: the plist, every live daemon's argv and the restart
// preflight run them by name, so a move leaves a shim at each.
export const ROOT_SHIMS = Object.freeze([
  "server.js", "ptyhost.js", "restart-preflight.js", "claude-session-runner.js", "claude-session-hook.js", "eslint.config.js",
]);
// The references printed, never rewritten. `module`: the MODULE_PATHS row that
// locates the file (a contract without one names its file); `names`: the
// declarations that hold it (none: the whole file); `match`: "path" (a string
// literal equal to a moved path), "basename" (a string or regex literal holding
// a moved file's name) or "text" (a non-JS file's lines).
const CONTRACTS = Object.freeze([
  { file: "restart-preflight.js", what: "PREFLIGHT_CHECKS", match: "path" },
  { module: "config", what: "PTYHOST_BIN / CLAUDE_SESSION_RUNNER / CLAUDE_SESSION_HOOK", match: "path",
    names: ["PTYHOST_BIN", "CLAUDE_SESSION_RUNNER", "CLAUDE_SESSION_HOOK"] },
  { file: "leak-monitor.js", what: "leak-monitor pattern", match: "basename" },
  { file: "scripts/preflight.sh", what: "scripts/preflight.sh", match: "text" },
]);
const ESLINT_CONFIG = "eslint.config.js";
const SOURCE_GLOBS = "scripts/source-globs.mjs";
const PACKAGE_JSON = "package.json";
const SUPPRESSIONS = "eslint-suppressions.json";
// The names a path.join/resolve's first argument gives the checkout root;
// a CHECKOUT_NAMES one only where its file binds it to the checkout
// (rootNamesOf).
const ROOT_NAMES = Object.freeze(["ROOT", "ROOT_DIR", "REPO_ROOT"]);
const CHECKOUT_NAMES = Object.freeze(["repo"]);
const IMPORT_SUFFIXES = Object.freeze(["", ".js", ".mjs", ".cjs", "/index.js"]);
const INCREMENT_ID = /^\d+\.\d+[a-z0-9]*$/;
const SEGMENT = /^[A-Za-z0-9_@+.-]+$/;
const DOTTED = /^\.\.?(?:\/|$)/;
const URLISH = /^(?:[a-z][a-z0-9+.-]*:|[/?#])/i;
// A hook's or a caller's repo location never redirects these git calls.
const GIT_LOCATION_ENV = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

// ---- small helpers ----

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isCode = (file) => /\.[cm]?js$/.test(file);
const stem = (file) => posix.basename(file).replace(/\.[cm]?js$/, "");
// A repo-relative posix path: plain segments, no "." or "..", no leading "/".
export const isRepoPath = (value) =>
  typeof value === "string" && value.length > 0 && value.split("/").every((seg) => SEGMENT.test(seg) && seg !== "." && seg !== "..");

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
// A git list command's paths (`-z` goes right after the subcommand, before any "--").
const gitList = (root, [command, ...rest]) => git(root, [command, "-z", ...rest]).split("\0").filter(Boolean);

function lineAt(source, offset) {
  let line = 1;
  for (let at = source.indexOf("\n"); at !== -1 && at < offset; at = source.indexOf("\n", at + 1)) line += 1;
  return line;
}

export function parseJs(source, file = "") {
  const options = { ecmaVersion: "latest", locations: true, allowHashBang: true };
  const kinds = file.endsWith(".cjs") ? ["script", "module"] : ["module", "script"];
  let first = null;
  for (const sourceType of kinds) {
    try {
      return acorn.parse(source, { ...options, sourceType, allowReturnOutsideFunction: sourceType === "script" });
    } catch (error) {
      first ??= error;
    }
  }
  throw first;
}

const parseJson = (source) => acorn.parseExpressionAt(source, 0, { ecmaVersion: "latest", locations: true });

// Visit every node with its ancestors (acorn-walk is not a dependency).
function walk(node, visit, ancestors = []) {
  if (!node || typeof node.type !== "string") return;
  visit(node, ancestors);
  ancestors.push(node);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "loc" || key === "start" || key === "end") continue;
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) walk(child, visit, ancestors);
    else if (value && typeof value.type === "string") walk(value, visit, ancestors);
  }
  ancestors.pop();
}

function staticString(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

const keyName = (node) => (node?.type === "Identifier" ? node.name : staticString(node));

// The literal `node` re-written to `value`, in its own quotes.
function literalText(node, source, value) {
  const quote = source[node.start];
  if (quote === "'") return `'${value.replace(/[\\']/g, "\\$&")}'`;
  if (quote === "`") return `\`${value.replace(/[\\`$]/g, "\\$&")}\``;
  return JSON.stringify(value);
}

// Splice `edits` ({start, end, text}) into `source`; an edit that overlaps one
// already applied (a later one) is dropped.
export function applyEdits(source, edits) {
  let out = source;
  let floor = Infinity;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    if (edit.end > floor) continue;
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    floor = edit.start;
  }
  return out;
}

const unfreeze = (node) =>
  node?.type === "CallExpression" && node.callee.type === "MemberExpression"
    && node.callee.object.name === "Object" && node.callee.property.name === "freeze"
    ? node.arguments[0]
    : node;

function topLevelDeclarators(ast) {
  const out = [];
  for (const stmt of ast.body) {
    const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
    if (decl?.type !== "VariableDeclaration") continue;
    out.push(...decl.declarations.filter((d) => d.id.type === "Identifier" && d.init));
  }
  return out;
}

// The string literals of the top-level declarations `names`: themselves, array
// elements, and the values of object properties `props` accepts.
function declaredStrings(ast, names, props = () => false) {
  const out = [];
  const visit = (raw) => {
    const node = unfreeze(raw);
    if (staticString(node) !== null) out.push(node);
    else if (node?.type === "ArrayExpression") node.elements.forEach(visit);
    else if (node?.type === "ObjectExpression") {
      for (const prop of node.properties) if (prop.type === "Property" && props(keyName(prop.key))) visit(prop.value);
    }
  };
  for (const decl of topLevelDeclarators(ast)) if (names.includes(decl.id.name)) visit(decl.init);
  return out;
}

// ---- the plan ----

// Old path -> new path: file(p) for a moved file only, path(p) for a moved
// file, a moved directory, or anything under one.
export function makeRenamer({ moves, dirs = [] }) {
  const files = new Map(moves.map(({ from, to }) => [from, to]));
  const byLength = [...dirs].sort((a, b) => b.from.length - a.from.length);
  const pathOf = (value) => {
    if (files.has(value)) return files.get(value);
    for (const dir of byLength) {
      if (value === dir.from) return dir.to;
      if (value.startsWith(`${dir.from}/`)) return dir.to + value.slice(dir.from.length);
    }
    return null;
  };
  return { file: (value) => files.get(value) ?? null, path: pathOf, moves, dirs };
}

function statOrNull(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

// The ancestors of `to` that already exist as something other than a directory.
function blockedParents(root, to) {
  const out = [];
  for (let dir = posix.dirname(to); dir !== "."; dir = posix.dirname(dir)) {
    const stat = statOrNull(path.join(root, dir));
    if (stat && !stat.isDirectory()) out.push(dir);
  }
  return out;
}

function expandDir(plan, { from, to, where }, { root, tracked }) {
  const loose = gitList(root, ["ls-files", "--others", "--exclude-standard", "--", from]);
  if (loose.length) {
    plan.problems.push(`${where}: ${from} holds untracked files (${loose.slice(0, 3).join(", ")}): add or remove them first`);
    return;
  }
  const files = [...tracked].filter((file) => file.startsWith(`${from}/`)).sort();
  const missing = files.filter((file) => !fs.existsSync(path.join(root, file)));
  if (!files.length || missing.length) {
    plan.problems.push(`${where}: ${from} ${files.length ? `has tracked files deleted from the tree (${missing.join(", ")})` : "holds no tracked file"}`);
    return;
  }
  plan.dirs.push({ from, to });
  for (const file of files) plan.moves.push({ from: file, to: to + file.slice(from.length) });
}

// The problem with one move's shape, or null.
function moveShapeProblem(from, to, root) {
  const bad = [from, to].filter((value) => !isRepoPath(value));
  if (bad.length) return `${bad.map((value) => JSON.stringify(value)).join(" and ")} is not a repo-relative posix path`;
  if (from === to || to.startsWith(`${from}/`)) return `${to} is ${from} or inside it`;
  if (!statOrNull(path.join(root, from))) return `${from} does not exist`;
  if (fs.existsSync(path.join(root, to))) return `${to} already exists`;
  const blocked = blockedParents(root, to);
  if (blocked.length) return `${blocked[0]} is a file, so ${to} cannot be created`;
  return null;
}

function expandMove(plan, move, index, context) {
  const where = `move ${index}`;
  if (!isPlainObject(move) || typeof move.from !== "string" || typeof move.to !== "string") {
    plan.problems.push(`${where} is not {from, to}`);
    return;
  }
  const from = move.from.replace(/\/$/, "");
  const to = move.to.replace(/\/$/, "");
  const problem = moveShapeProblem(from, to, context.root);
  if (problem) plan.problems.push(`${where}: ${problem}`);
  else if (statOrNull(path.join(context.root, from)).isDirectory()) expandDir(plan, { from, to, where }, context);
  else if (!context.tracked.has(from)) plan.problems.push(`${where}: ${from} is not tracked by git (git mv needs it)`);
  else plan.moves.push({ from, to });
}

function collisions(plan) {
  const problems = [];
  const froms = new Set();
  const tos = new Map();
  for (const { from, to } of plan.moves) {
    if (froms.has(from)) problems.push(`${from} is moved twice`);
    if (tos.has(to)) problems.push(`${tos.get(to)} and ${from} both move to ${to}`);
    froms.add(from);
    tos.set(to, from);
  }
  for (const to of tos.keys()) {
    for (let dir = posix.dirname(to); dir !== "."; dir = posix.dirname(dir)) {
      if (tos.has(dir)) problems.push(`${dir} is both a destination file and the directory of ${to}`);
    }
    const vacated = plan.dirs.find((dir) => to.startsWith(`${dir.from}/`));
    if (vacated) problems.push(`${to} lands in ${vacated.from}, which another move vacates`);
  }
  return problems;
}

// The manifest checked and expanded to files: { increment, moves, dirs,
// problems, warnings }.
export function planMoves(manifest, { root = ROOT, shims = ROOT_SHIMS } = {}) {
  const plan = { increment: manifest?.increment, moves: [], dirs: [], problems: [], warnings: [] };
  if (typeof plan.increment !== "string" || !INCREMENT_ID.test(plan.increment)) {
    plan.problems.push(`increment ${JSON.stringify(plan.increment)} is not an increment id such as 4.16a1`);
  }
  const list = manifest?.moves;
  if (!Array.isArray(list) || list.length === 0) {
    plan.problems.push("moves is not a non-empty array of {from, to}");
    return plan;
  }
  const tracked = new Set(gitList(root, ["ls-files"]));
  list.forEach((move, index) => expandMove(plan, move, index, { root, tracked }));
  plan.problems.push(...collisions(plan));
  for (const { from, to } of plan.moves) {
    if (!shims.includes(from)) continue;
    plan.warnings.push(`WARNING: ${from} is a permanent root path (the plist, a live daemon's argv or the restart preflight runs it by name): `
      + `moving it to ${to} needs a shim left at ${from}. The string paths naming ${from} are kept, since the shim keeps answering there, `
      + `and listed under "${KIND.review}": re-aim one by hand only where it reads the module's source. `
      + "Import specifiers, doc paths and re-keys follow the move; the contracts are printed.");
  }
  return plan;
}

// ---- code: import specifiers and string paths ----

// The repo path relative reference `rel` names from `file` (no trailing "/").
const resolveFrom = (file, rel) => posix.normalize(posix.join(posix.dirname(file), rel)).replace(/(.)\/$/, "$1");

// A relative reference `spec` in `file` (old paths) re-aimed for the move, or
// null when neither end moved. `suffixes` are tried on the target in turn (an
// extensionless import); the one that hit is dropped again.
export function reaimRelative(spec, file, renamer, suffixes = [""]) {
  const [, bare, tail] = /^([^?#]*)(.*)$/s.exec(spec);
  const slash = bare.length > 1 && bare.endsWith("/") ? "/" : "";
  const target = resolveFrom(file, bare);
  let newTarget = target;
  for (const suffix of suffixes) {
    const hit = renamer.path(target + suffix);
    if (hit === null) continue;
    newTarget = suffix && hit.endsWith(suffix) ? hit.slice(0, -suffix.length) : hit;
    break;
  }
  const newFile = renamer.file(file) ?? file;
  if (newTarget === target && newFile === file) return null;
  let rel = posix.relative(posix.dirname(newFile), newTarget) || ".";
  if (DOTTED.test(spec) && !DOTTED.test(rel)) rel = `./${rel}`;
  const out = rel + slash + tail;
  return out === spec ? null : out;
}

const isRequire = (node) =>
  node.type === "CallExpression" && node.arguments.length > 0 && (
    (node.callee.type === "Identifier" && node.callee.name === "require")
    || (node.callee.type === "MemberExpression" && node.callee.object.name === "require" && node.callee.property.name === "resolve"));

function specifierNodes(ast) {
  const out = [];
  walk(ast, (node) => {
    if (node.source && /^(?:Import|ExportNamed|ExportAll)Declaration$/.test(node.type)) out.push(node.source);
    else if (node.type === "ImportExpression") out.push(node.source);
    else if (isRequire(node)) out.push(node.arguments[0]);
  });
  return out.filter((node) => staticString(node) !== null);
}

export function rewriteSpecifiers(source, file, renamer, ast = parseJs(source, file)) {
  const edits = [];
  const changes = [];
  for (const node of specifierNodes(ast)) {
    const spec = staticString(node);
    if (!DOTTED.test(spec)) continue;
    const next = reaimRelative(spec, file, renamer, IMPORT_SUFFIXES);
    if (next === null) continue;
    edits.push({ start: node.start, end: node.end, text: literalText(node, source, next) });
    changes.push({ kind: KIND.specifier, file, line: node.loc.start.line, text: `"${spec}" -> "${next}"` });
  }
  return { source: applyEdits(source, edits), changes };
}

// The names a binding pattern binds (a default value's names aside).
function patternNames(node, out = []) {
  if (node?.type === "Identifier") out.push(node.name);
  else if (node?.type === "ObjectPattern") node.properties.forEach((prop) => patternNames(prop.type === "RestElement" ? prop.argument : prop.value, out));
  else if (node?.type === "ArrayPattern") node.elements.forEach((el) => patternNames(el, out));
  else if (node?.type === "AssignmentPattern") patternNames(node.left, out);
  else if (node?.type === "RestElement") patternNames(node.argument, out);
  return out;
}

// Name -> what each of the file's bindings of it is set to: a plain
// declarator's init, or null (a parameter, an import, a destructuring, a
// declarator without one).
function bindingInits(ast) {
  const inits = new Map();
  const bind = (pattern, init = null) => {
    for (const name of patternNames(pattern)) inits.set(name, [...(inits.get(name) ?? []), pattern.type === "Identifier" ? init : null]);
  };
  walk(ast, (node) => {
    if (node.type === "VariableDeclarator") bind(node.id, node.init);
    else if (/Function/.test(node.type)) node.params.forEach((param) => bind(param));
    else if (node.type === "CatchClause" && node.param) bind(node.param);
    else if (/^Import(?:Default|Namespace)?Specifier$/.test(node.type)) bind(node.local);
  });
  return inits;
}

// Whether identifier `node` under `parent` reads a binding (not a property
// name or a key).
const isReference = (node, parent) =>
  !(parent?.type === "MemberExpression" && parent.property === node && !parent.computed)
  && !(parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand)
  && parent?.type !== "MetaProperty";

const isProcessCwd = (node) =>
  node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed
  && node.callee.object.name === "process" && node.callee.property.name === "cwd";

const climbsOnly = (value) => value.split("/").every((seg) => seg === "" || seg === "." || seg === "..");

// Whether `init` computes the checkout root: it reaches import.meta,
// process.cwd() or a root name (directly or through a name the file binds once,
// as `self = fileURLToPath(import.meta.url)`), and no literal part names
// anything but "." and "..".
function anchorsCheckout(init, inits, depth = 0) {
  let anchored = false;
  let named = false;
  walk(init, (node, ancestors) => {
    const value = node.type === "TemplateElement" ? node.value.cooked : staticString(node);
    if (value !== null) named ||= !climbsOnly(value);
    else if (node.type === "MetaProperty" || isProcessCwd(node)) anchored = true;
    else if (node.type === "Identifier" && isReference(node, ancestors.at(-1))) {
      const bound = inits.get(node.name);
      anchored ||= ROOT_NAMES.includes(node.name)
        || (depth < 3 && bound?.length === 1 && bound[0] !== null && anchorsCheckout(bound[0], inits, depth + 1));
    }
  });
  return anchored && !named;
}

// The names that stand for the checkout root in this file: ROOT_NAMES, and a
// CHECKOUT_NAMES name when every binding of it computes the root.
export function rootNamesOf(ast) {
  const inits = bindingInits(ast);
  const names = new Set(ROOT_NAMES);
  for (const name of CHECKOUT_NAMES) {
    const bound = inits.get(name) ?? [];
    if (bound.length && bound.every((init) => init !== null && anchorsCheckout(init, inits))) names.add(name);
  }
  return names;
}

const isMetaUrl = (node) =>
  node?.type === "MemberExpression" && node.object.type === "MetaProperty" && node.object.meta.name === "import"
  && !node.computed && node.property.name === "url";
const isRootJoin = (node, rootNames) =>
  node.type === "CallExpression" && node.callee.type === "MemberExpression" && !node.callee.computed
  && node.callee.object.type === "Identifier" && node.callee.object.name === "path"
  && ["join", "resolve"].includes(node.callee.property.name)
  && node.arguments[0]?.type === "Identifier" && rootNames.has(node.arguments[0].name);
const isMetaUrlNew = (node) =>
  node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "URL"
  && node.arguments.length === 2 && staticString(node.arguments[0]) !== null && isMetaUrl(node.arguments[1]);

// path.join(ROOT, "a", "b.js")'s literal parts joined into one repo path, or
// null when a part is not a literal.
function rootJoined(node) {
  const parts = node.arguments.slice(1);
  const values = parts.map(staticString);
  if (!parts.length || values.some((value) => value === null)) return null;
  const joined = posix.normalize(posix.join(...values)).replace(/^\.\//, "").replace(/(.)\/$/, "$1");
  return { parts, joined };
}

// The review note for a reference kept on root shim `from` (moving to `to`).
const shimNote = ({ from, to }, verb = "moving") =>
  `names root shim ${from} (${verb} to ${to}): kept — it keeps answering through the shim; re-aim by hand only if the site reads the module's SOURCE`;

// The renamer with the `shims` pinned: a reference to one keeps naming it,
// though the referencing file still moves.
const pinShims = (renamer, shims) => ({ ...renamer, path: (value) => (shims.includes(value) ? null : renamer.path(value)) });

// { edit, shim }: the literal's edit (or null), and the root shim it names
// ({from, to}, or null; such a reference is kept). Null when nothing moved.
function rootJoinEdit(node, source, renamer, shims) {
  const found = rootJoined(node);
  const next = found && renamer.path(found.joined);
  if (!next) return null;
  if (shims.includes(found.joined)) return { edit: null, shim: { from: found.joined, to: next } };
  const [first] = found.parts;
  return { edit: { start: first.start, end: found.parts.at(-1).end, text: literalText(first, source, next), before: found.joined, after: next }, shim: null };
}

function metaUrlEdit(node, source, file, renamer, shims) {
  const arg = node.arguments[0];
  const spec = staticString(arg);
  if (URLISH.test(spec)) return null;
  const target = resolveFrom(file, spec.replace(/[?#].*$/s, ""));
  const to = shims.includes(target) ? renamer.path(target) : null;
  const next = reaimRelative(spec, file, to ? pinShims(renamer, shims) : renamer);
  const edit = next === null ? null : { start: arg.start, end: arg.end, text: literalText(arg, source, next), before: spec, after: next };
  return edit || to ? { edit, shim: to && { from: target, to } } : null;
}

const insideNames = (ancestors, names) =>
  names.size > 0 && ancestors.some((node) => node.type === "VariableDeclarator" && names.has(node.id?.name));

// path.join/resolve(<root>, …) and new URL(…, import.meta.url); a call inside
// a declaration `skipNames` names (a contract) is left alone, and one naming a
// `shims` path is kept and listed for review.
export function rewriteStringPaths(source, file, renamer, { skipNames = [], ast = parseJs(source, file), shims = ROOT_SHIMS } = {}) {
  const skip = new Set(skipNames);
  const rootNames = rootNamesOf(ast);
  const edits = [];
  const changes = [];
  walk(ast, (node, ancestors) => {
    let found = null;
    if (isRootJoin(node, rootNames)) found = rootJoinEdit(node, source, renamer, shims);
    else if (isMetaUrlNew(node)) found = metaUrlEdit(node, source, file, renamer, shims);
    if (!found || insideNames(ancestors, skip)) return;
    const line = node.loc.start.line;
    if (found.edit) {
      edits.push(found.edit);
      changes.push({ kind: KIND.string, file, line, text: `"${found.edit.before}" -> "${found.edit.after}"` });
    }
    if (found.shim) changes.push({ kind: KIND.review, file, line, text: shimNote(found.shim) });
  });
  return { source: applyEdits(source, edits), changes };
}

const isSelfLocation = (node) =>
  (node.type === "MemberExpression" && node.object.type === "MetaProperty" && node.object.meta.name === "import"
    && ["url", "dirname", "filename"].includes(node.property.name))
  || (node.type === "Identifier" && (node.name === "__dirname" || node.name === "__filename"));

// The lines of a moved file that compute a path from its own place, other than
// the new URL(…, import.meta.url) the string-path rewrite re-aims.
export function selfLocations(file, ast) {
  const lines = new Set();
  walk(ast, (node, ancestors) => {
    if (!isSelfLocation(node)) return;
    const parent = ancestors.at(-1);
    if (parent && isMetaUrlNew(parent) && parent.arguments[1] === node) return;
    lines.add(node.loc.start.line);
  });
  return [...lines].map((line) => ({
    kind: KIND.review, file, line, text: "computes a path from its own place (import.meta / __dirname): check it after the move",
  }));
}

// ---- docs ----

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// The [start, end) offsets of the fenced code blocks.
function fencedRanges(source) {
  const ranges = [];
  let open = null;
  let offset = 0;
  for (const line of source.split(/(?<=\n)/)) {
    const m = FENCE.exec(line);
    if (open === null && m) open = { start: offset, run: m[1] };
    else if (open !== null && m && m[1][0] === open.run[0] && m[1].length >= open.run.length && line.trim() === m[1]) {
      ranges.push([open.start, offset + line.length]);
      open = null;
    }
    offset += line.length;
  }
  if (open !== null) ranges.push([open.start, source.length]);
  return ranges;
}

// The paragraphs outside the fences, as [start, end) offsets: a code span
// never crosses a blank line.
function proseSegments(source, fences) {
  const out = [];
  let at = 0;
  for (const [start, end] of [...fences, [source.length, source.length]]) {
    const text = source.slice(at, start);
    let from = 0;
    for (const m of text.matchAll(/\n[ \t]*\n/g)) {
      out.push([at + from, at + m.index + 1]);
      from = m.index + m[0].length - 1;
    }
    out.push([at + from, start]);
    at = end;
  }
  return out;
}

// The inline code spans of source[start, end) as content [start, end) offsets:
// a run of n backticks closes at the next run of exactly n.
function codeSpans(source, start, end) {
  const runs = [...source.slice(start, end).matchAll(/`+/g)];
  const spans = [];
  for (let i = 0; i < runs.length; i += 1) {
    let j = i + 1;
    while (j < runs.length && runs[j][0].length !== runs[i][0].length) j += 1;
    if (j === runs.length) continue;
    spans.push([start + runs[i].index + runs[i][0].length, start + runs[j].index]);
    i = j;
  }
  return spans;
}

// The new path of `value` when it reads as a path naming a moved one: a moved
// file, a moved directory spelled with a "/" (nested, or a trailing one), or a
// file or glob under one. A bare top-level directory name (`config`) is a
// word, and "config/read" (a method name) no file.
export function movedPathOf(value, renamer) {
  if (!value || /\s/.test(value)) return null;
  const slash = value.length > 1 && value.endsWith("/") ? "/" : "";
  const bare = slash ? value.slice(0, -1) : value;
  const next = renamer.path(bare);
  if (next === null) return null;
  const isDir = renamer.dirs.some((dir) => dir.from === bare);
  const reads = renamer.file(bare) !== null || slash || (isDir ? bare.includes("/") : /\.[A-Za-z0-9]+$|\*/.test(bare));
  return reads ? next + slash : null;
}

// A doc token re-written for the move, or null.
export function rewriteDocToken(token, renamer) {
  const [, raw, line = ""] = /^(.*?)(:\d+(?:-\d+)?)?$/s.exec(token);
  const next = movedPathOf(raw, renamer);
  return next === null ? null : next + line;
}

function expandBraces(pattern) {
  const m = /\{([^{}]*)\}/.exec(pattern);
  if (!m) return [pattern];
  const [head, tail] = [pattern.slice(0, m.index), pattern.slice(m.index + m[0].length)];
  return m[1].split(",").flatMap((alt) => expandBraces(head + alt + tail));
}

// A brace or glob pattern that names a moved path (a pattern that starts with
// "*" is too broad to flag).
function patternNamesMove(token, renamer) {
  if (!/[*{]/.test(token)) return false;
  return expandBraces(token.replace(/:\d+(?:-\d+)?$/, "")).some((one) => {
    const star = one.indexOf("*");
    if (star === 0) return false;
    if (star < 0) return renamer.path(one.replace(/(.)\/$/, "$1")) !== null;
    const re = globRe(one);
    return renamer.moves.some(({ from }) => re.test(from));
  });
}

function docSpan(ctx, [start, end]) {
  for (const m of ctx.source.slice(start, end).matchAll(/\S+/g)) {
    const at = start + m.index;
    const next = rewriteDocToken(m[0], ctx.renamer);
    if (next !== null) {
      ctx.edits.push({ start: at, end: at + m[0].length, text: next });
      ctx.changes.push({ kind: KIND.doc, file: ctx.doc, line: lineAt(ctx.source, at), text: `\`${m[0]}\` -> \`${next}\`` });
    } else if (patternNamesMove(m[0], ctx.renamer)) {
      ctx.changes.push({ kind: KIND.review, file: ctx.doc, line: lineAt(ctx.source, at), text: `\`${m[0]}\` is a pattern that names a moved path (not rewritten)` });
    }
  }
}

function docLink(ctx, at, label, target) {
  const [, file] = /^([^#]*)/.exec(target);
  if (!file || URLISH.test(file)) return;
  const slash = file.length > 1 && file.endsWith("/") ? "/" : "";
  const resolved = posix.normalize(posix.join(posix.dirname(ctx.doc), file)).replace(/(.)\/$/, "$1");
  const next = ctx.renamer.path(resolved);
  if (next === null) return;
  let rel = posix.relative(posix.dirname(ctx.doc), next) + slash;
  if (file.startsWith("./") && !DOTTED.test(rel)) rel = `./${rel}`;
  const targetAt = at + label.length + 3;
  ctx.edits.push({ start: targetAt, end: targetAt + file.length, text: rel });
  if (label === resolved || label === file) ctx.edits.push({ start: at + 1, end: at + 1 + label.length, text: label === file ? rel : next });
  ctx.changes.push({ kind: KIND.doc, file: ctx.doc, line: lineAt(ctx.source, at), text: `(${file}) -> (${rel})` });
}

// A token regex for the moved paths: a file not glued to a longer name, a
// directory followed by "/". `before`: the characters that may not precede it.
function movedPathRe(renamer, before = "\\w./-") {
  const files = renamer.moves.map(({ from }) => from).sort((a, b) => b.length - a.length).map(escapeRe);
  const dirs = renamer.dirs.map(({ from }) => from).sort((a, b) => b.length - a.length).map(escapeRe);
  const alts = [`(?:${files.join("|")})(?![\\w-])`, ...(dirs.length ? [`(?:${dirs.join("|")})(?=/)`] : [])];
  return new RegExp(`(?<![${before}])(?:${alts.join("|")})`, "g");
}

function fenceNotes(ctx, fences) {
  const re = movedPathRe(ctx.renamer);
  for (const [start, end] of fences) {
    for (const m of ctx.source.slice(start, end).matchAll(re)) {
      ctx.changes.push({ kind: KIND.review, file: ctx.doc, line: lineAt(ctx.source, start + m.index), text: `a fenced block names ${m[0]} (not rewritten)` });
    }
  }
}

export function rewriteDocs(source, doc, renamer) {
  const ctx = { source, doc, renamer, edits: [], changes: [] };
  const fences = fencedRanges(source);
  for (const [start, end] of proseSegments(source, fences)) {
    const spans = codeSpans(source, start, end);
    spans.forEach((span) => docSpan(ctx, span));
    for (const m of source.slice(start, end).matchAll(/\[([^\]\n]*)\]\(([^)\s]+)\)/g)) {
      const at = start + m.index;
      if (!spans.some(([s, e]) => at >= s && at < e)) docLink(ctx, at, m[1], m[2]);
    }
  }
  fenceNotes(ctx, fences);
  return { source: applyEdits(source, ctx.edits), changes: ctx.changes.sort((a, b) => a.line - b.line) };
}

// ---- globs and re-keys: string literals picked by structure ----

// Re-write the literals `nodes` through `map`; `describe(value, next)` words
// the change (`"value" -> "next"` without it).
export function rewriteLiteralNodes(source, file, nodes, { kind, map, describe = null }) {
  const edits = [];
  const changes = [];
  const seen = new Set();
  for (const node of nodes) {
    const value = staticString(node);
    const next = value === null || seen.has(node.start) ? null : map(value);
    if (next === null || next === value) continue;
    seen.add(node.start);
    edits.push({ start: node.start, end: node.end, text: literalText(node, source, next) });
    const text = describe ? describe(value, next) : `"${value}" -> "${next}"`;
    changes.push({ kind, file, line: node.loc.start.line, text, before: value, after: next });
  }
  return { source: applyEdits(source, edits), changes };
}

// Every string a files/ignores value holds, following spreads and the
// top-level const arrays it names.
function collectStrings(node, arrays, out, depth = 0) {
  if (!node || depth > 8) return;
  if (staticString(node) !== null) out.push(node);
  else if (node.type === "ArrayExpression") node.elements.forEach((el) => collectStrings(el, arrays, out, depth + 1));
  else if (node.type === "SpreadElement") collectStrings(node.argument, arrays, out, depth + 1);
  else if (node.type === "Identifier" && arrays.has(node.name)) collectStrings(arrays.get(node.name), arrays, out, depth + 1);
}

export function eslintGlobNodes(ast) {
  const arrays = new Map(topLevelDeclarators(ast).map((d) => [d.id.name, unfreeze(d.init)]));
  const out = [];
  walk(ast, (node) => {
    if (node.type === "Property" && !node.computed && ["files", "ignores"].includes(keyName(node.key))) collectStrings(node.value, arrays, out);
  });
  return out;
}

const SOURCE_GLOB_LISTS = ["SERVER_GLOBS", "CJS_GLOBS", "FE_GLOBS", "SCRIPT_GLOBS", "EXEMPT"];

function packageLintNodes(ast) {
  const scripts = ast.properties?.find((prop) => keyName(prop.key) === "scripts")?.value;
  return (scripts?.properties ?? []).filter((prop) => /^lint\b/.test(keyName(prop.key) ?? "")).map((prop) => prop.value);
}

// Whether glob `outer` matches every path `inner` does, in the one shape the
// lists use: "<dir>/**/*.<ext>" covers anything under <dir> ending in .<ext>.
export function globCovers(outer, inner) {
  if (outer === inner) return true;
  const m = /^(.+)\/\*\*\/\*(\.[A-Za-z0-9]+)$/.exec(outer);
  return Boolean(m) && inner.startsWith(`${m[1]}/`) && inner.endsWith(m[2]);
}

// Removing elements[i] with its separator.
function removalEdit(elements, i) {
  if (i + 1 < elements.length) return { start: elements[i].start, end: elements[i + 1].start, text: "" };
  if (i > 0) return { start: elements[i - 1].end, end: elements[i].end, text: "" };
  return { start: elements[i].start, end: elements[i].end, text: "" };
}

// One glob list: an element that names a moved path is re-written, or dropped
// when another element of the list already covers its new value
// (config/**/*.js moved under src/, which src/**/*.js covers).
function globListEdits(source, file, elements, renamer, out) {
  const values = elements.map(staticString);
  const nexts = values.map((value) => (value === null ? null : renamer.path(value)));
  const finals = values.map((value, i) => nexts[i] ?? value);
  const dropped = new Set();
  elements.forEach((el, i) => {
    if (nexts[i] === null || nexts[i] === values[i]) return;
    const cover = finals.find((other, j) => j !== i && other !== null && !dropped.has(j) && globCovers(other, nexts[i]));
    const base = { kind: KIND.glob, file, line: el.loc.start.line, before: values[i], after: nexts[i] };
    if (cover !== undefined) {
      dropped.add(i);
      out.edits.push(removalEdit(elements, i));
      out.changes.push({ ...base, dropped: true, text: `"${values[i]}" dropped: "${cover}" covers "${nexts[i]}"` });
    } else {
      out.edits.push({ start: el.start, end: el.end, text: literalText(el, source, nexts[i]) });
      out.changes.push({ ...base, text: `"${values[i]}" -> "${nexts[i]}"` });
    }
  });
}

// scripts/source-globs.mjs's glob lists (SOURCE_GLOB_LISTS).
export function rewriteGlobLists(source, file, renamer) {
  const out = { edits: [], changes: [] };
  for (const decl of topLevelDeclarators(parseJs(source, file))) {
    const list = unfreeze(decl.init);
    if (SOURCE_GLOB_LISTS.includes(decl.id.name) && list?.type === "ArrayExpression") globListEdits(source, file, list.elements, renamer, out);
  }
  return { source: applyEdits(source, out.edits), changes: out.changes };
}

// The quoted globs of package.json's lint scripts follow source-globs's
// (`pairs`: its glob changes, a dropped one removed with its leading space).
function lintScriptRewrite(pairs) {
  const swap = (out, { before, after, dropped }) => (dropped
    ? out.split(` "${before}"`).join("")
    : out.split(`"${before}"`).join(`"${after}"`));
  return {
    map: (value) => pairs.reduce(swap, value),
    describe: (value) => pairs.filter(({ before }) => value.includes(`"${before}"`))
      .map(({ before, after, dropped }) => (dropped ? `"${before}" dropped` : `"${before}" -> "${after}"`)).join(", "),
  };
}

export function rekeySuppressions(source, renamer, file = SUPPRESSIONS) {
  const ast = parseJson(source);
  const changes = [];
  for (const prop of ast.properties ?? []) {
    const key = keyName(prop.key);
    const next = key === null ? null : renamer.path(key);
    if (next !== null) changes.push({ kind: KIND.rekey, file, line: prop.loc.start.line, text: `"${key}" -> "${next}"` });
  }
  if (!changes.length) return { source, changes };
  const sortKeys = (value) => (isPlainObject(value)
    ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
    : value);
  const data = JSON.parse(source);
  const renamed = Object.fromEntries(Object.entries(data).map(([key, value]) => [renamer.path(key) ?? key, value]));
  // ESLint writes it with json-stable-stringify (keys sorted, two spaces).
  return { source: JSON.stringify(sortKeys(renamed), null, 2) + (source.endsWith("\n") ? "\n" : ""), changes };
}

// The re-key targets besides eslint-suppressions.json.
const REKEYS = Object.freeze([
  { file: "scripts/fixtures/lint-ratchet-allow.json",
    select: (source) => (parseJson(source).elements ?? []).flatMap((el) => (el?.properties ?? []).filter((p) => keyName(p.key) === "file").map((p) => p.value)) },
  { file: "scripts/fixtures/mirror-owners.json", select: (source) => mirrorOwnerNodes(parseJson(source)) },
  { file: "scripts/plugin-layering-allowlist.mjs",
    select: (source, file) => declaredStrings(parseJs(source, file), ["INDEX_IMPORTERS", "TRANSITIONAL_CORE_IMPORTS"], (key) => key === "from") },
  { file: "scripts/probe-plugin-layering.mjs", select: (source, file) => declaredStrings(parseJs(source, file), ["SDK_FILE"]) },
]);

function mirrorOwnerNodes(ast) {
  const prop = (name) => ast.properties?.find((p) => keyName(p.key) === name)?.value;
  return [...(prop("owners")?.elements ?? []), ...(prop("allowedReads")?.properties ?? []).map((p) => p.key)];
}

// ---- contracts ----

// MODULE_PATHS as the checkout's scripts/source-globs.mjs spells it ({} when
// unreadable), read without importing it (the checkout may be a fixture).
export function readModulePaths(root) {
  try {
    const ast = parseJs(fs.readFileSync(path.join(root, SOURCE_GLOBS), "utf8"), SOURCE_GLOBS);
    const decl = topLevelDeclarators(ast).find((d) => d.id.name === "MODULE_PATHS");
    const object = unfreeze(decl?.init);
    return Object.fromEntries((object?.properties ?? []).map((p) => [keyName(p.key), staticString(p.value)]).filter(([, v]) => v !== null));
  } catch {
    return {};
  }
}

const contractFile = (contract, modulePaths) => (contract.module ? modulePaths[contract.module] ?? null : contract.file);

function contractStrings(contract, ast) {
  if (contract.names) {
    const out = [];
    for (const decl of topLevelDeclarators(ast)) {
      if (contract.names.includes(decl.id.name)) walk(decl.init, (node) => staticString(node) !== null && out.push(node));
    }
    return out;
  }
  // The whole file, its import specifiers aside (the specifier pass has them).
  const specifiers = new Set(specifierNodes(ast));
  const out = [];
  walk(ast, (node) => (staticString(node) !== null || node.regex) && !specifiers.has(node) && out.push(node));
  return out;
}

function contractHit(contract, node, renamer) {
  const value = staticString(node);
  if (contract.match === "path") {
    const to = value === null ? null : renamer.file(value);
    return to === null ? null : `"${value}" (moving to ${to})`;
  }
  const text = value ?? node.regex?.pattern ?? "";
  const move = renamer.moves.find(({ from }) => {
    const name = posix.basename(from);
    return text.includes(name) || (node.regex && text.includes(escapeRe(name)));
  });
  return move ? `${node.raw ?? JSON.stringify(text)} matches ${posix.basename(move.from)} (moving to ${move.to})` : null;
}

function contractHits(contract, file, source, renamer) {
  if (contract.match === "text") {
    const re = movedPathRe(renamer, "\\w.-");
    return source.split("\n").flatMap((line, index) => [...line.matchAll(re)].map((m) => ({
      kind: KIND.contract, file, line: index + 1, text: `${contract.what}: ${m[0]} (moving to ${renamer.path(m[0])})`,
    })));
  }
  const out = [];
  for (const node of contractStrings(contract, parseJs(source, file))) {
    const hit = contractHit(contract, node, renamer);
    if (hit) out.push({ kind: KIND.contract, file, line: node.loc.start.line, text: `${contract.what}: ${hit}` });
  }
  return out;
}

// ---- the passes ----

function readText(ctx, file) {
  if (ctx.texts.has(file)) return ctx.texts.get(file);
  try {
    return fs.readFileSync(path.join(ctx.root, file), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function store(ctx, file, before, result) {
  ctx.changes.push(...result.changes);
  if (result.source !== before) ctx.texts.set(file, result.source);
}

const unparsed = (file, error) => ({ kind: KIND.review, file, line: error.loc?.line ?? 0, text: `did not parse (${error.message}): check it by hand` });

function rewriteCodeFile(ctx, file, source, skipNames) {
  let ast;
  try {
    ast = parseJs(source, file);
  } catch (error) {
    ctx.changes.push(unparsed(file, error));
    return;
  }
  const specifiers = rewriteSpecifiers(source, file, ctx.renamer, ast);
  const reparsed = specifiers.source === source ? ast : undefined;
  const strings = rewriteStringPaths(specifiers.source, file, ctx.renamer, { skipNames, ast: reparsed, shims: ctx.shims });
  store(ctx, file, source, { source: strings.source, changes: [...specifiers.changes, ...strings.changes] });
  if (ctx.renamer.file(file) !== null) ctx.changes.push(...selfLocations(file, ast));
}

function codePass(ctx) {
  const moved = ctx.renamer.moves.map(({ from }) => from);
  const files = [...new Set([...listFiles(CODE_GLOBS, { cwd: ctx.root }), ...moved.filter(isCode)])].sort();
  const needles = [...new Set([...moved.map(stem), ...ctx.renamer.dirs.map(({ from }) => posix.basename(from))])];
  const skips = new Map();
  for (const contract of CONTRACTS) {
    const file = contractFile(contract, ctx.modulePaths);
    if (file && contract.names) skips.set(file, contract.names);
  }
  for (const file of files) {
    const source = readText(ctx, file);
    if (source === null || (!moved.includes(file) && !needles.some((needle) => source.includes(needle)))) continue;
    rewriteCodeFile(ctx, file, source, skips.get(file) ?? []);
  }
}

function docPass(ctx) {
  for (const doc of listFiles(DOC_GLOBS, { cwd: ctx.root })) {
    const source = readText(ctx, doc);
    if (source !== null) store(ctx, doc, source, rewriteDocs(source, doc, ctx.renamer));
  }
}

// One file's literals picked by `select(source, file)`, re-written through `map`.
function literalPass(ctx, file, select, { kind, map = ctx.renamer.path, describe = null }) {
  const source = readText(ctx, file);
  if (source === null) return [];
  let nodes;
  try {
    nodes = select(source, file);
  } catch (error) {
    ctx.changes.push(unparsed(file, error));
    return [];
  }
  const result = rewriteLiteralNodes(source, file, nodes, { kind, map, describe });
  store(ctx, file, source, result);
  return result.changes;
}

function globListPass(ctx) {
  const source = readText(ctx, SOURCE_GLOBS);
  if (source === null) return [];
  try {
    const result = rewriteGlobLists(source, SOURCE_GLOBS, ctx.renamer);
    store(ctx, SOURCE_GLOBS, source, result);
    return result.changes;
  } catch (error) {
    ctx.changes.push(unparsed(SOURCE_GLOBS, error));
    return [];
  }
}

function globPass(ctx) {
  literalPass(ctx, ESLINT_CONFIG, (source, file) => eslintGlobNodes(parseJs(source, file)), { kind: KIND.glob });
  const globs = globListPass(ctx);
  literalPass(ctx, SOURCE_GLOBS, (source, file) => declaredStrings(parseJs(source, file), ["MODULE_PATHS"], () => true), { kind: KIND.string });
  if (globs.length) literalPass(ctx, PACKAGE_JSON, (source) => packageLintNodes(parseJson(source)), { kind: KIND.glob, ...lintScriptRewrite(globs) });
}

function rekeyPass(ctx) {
  const source = readText(ctx, SUPPRESSIONS);
  if (source !== null) store(ctx, SUPPRESSIONS, source, rekeySuppressions(source, ctx.renamer));
  for (const { file, select } of REKEYS) literalPass(ctx, file, select, { kind: KIND.rekey });
}

function contractPass(ctx) {
  for (const contract of CONTRACTS) {
    const file = contractFile(contract, ctx.modulePaths);
    const source = file === null ? null : readText(ctx, file);
    if (source === null) continue;
    try {
      ctx.changes.push(...contractHits(contract, file, source, ctx.renamer));
    } catch (error) {
      ctx.changes.push(unparsed(file, error));
    }
  }
}

// Every change the plan makes, computed from the tree before the move: {
// root, shims, renamer, texts (old path -> new content), changes }.
export function computeChanges(plan, { root = ROOT, shims = ROOT_SHIMS } = {}) {
  const ctx = { root, shims, renamer: makeRenamer(plan), texts: new Map(), changes: [], modulePaths: readModulePaths(root) };
  ctx.changes.push(...plan.moves.map(({ from, to }) => ({ kind: KIND.mv, file: from, line: 0, text: `-> ${to}` })));
  codePass(ctx);
  docPass(ctx);
  globPass(ctx);
  rekeyPass(ctx);
  contractPass(ctx);
  return ctx;
}

// ---- apply, then look for what is left ----

export const manifestPathFor = (increment) => `${MOVES_DIR}/${increment}.json`;

function writeManifest(plan, root, input) {
  const rel = manifestPathFor(plan.increment);
  const abs = path.join(root, rel);
  let moves = plan.moves;
  const sameFile = input && fs.existsSync(abs) && fs.realpathSync(abs) === fs.realpathSync(input);
  if (fs.existsSync(abs) && !sameFile) {
    const prior = JSON.parse(fs.readFileSync(abs, "utf8"));
    const kept = (Array.isArray(prior) ? prior : prior.moves ?? []);
    moves = [...kept, ...plan.moves.filter((m) => !kept.some((k) => k.from === m.from && k.to === m.to))];
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify({ increment: plan.increment, moves }, null, 2)}\n`);
  return rel;
}

// The source directories a directory move emptied, deepest first.
function removeEmptied(root, plan) {
  const dirs = new Set();
  for (const { from } of plan.moves) {
    for (let dir = posix.dirname(from); dir !== "."; dir = posix.dirname(dir)) dirs.add(dir);
  }
  for (const dir of [...dirs].sort((a, b) => b.split("/").length - a.split("/").length)) {
    try {
      fs.rmdirSync(path.join(root, dir));
    } catch {
      /* not empty (or gone): kept */
    }
  }
}

// git mv each file, write every rewritten file at its new path, write the
// manifest. Returns the manifest's repo path.
export function applyPlan(plan, ctx, { input = null } = {}) {
  const { root, renamer } = ctx;
  for (const { from, to } of plan.moves) {
    fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
    git(root, ["mv", "--", from, to]);
  }
  removeEmptied(root, plan);
  for (const [file, text] of ctx.texts) fs.writeFileSync(path.join(root, renamer.file(file) ?? file), text);
  return writeManifest(plan, root, input);
}

// The first of `target` + an import suffix that names a moved path, or null.
const movedCandidate = (target, renamer) =>
  IMPORT_SUFFIXES.map((suffix) => target + suffix).find((candidate) => renamer.path(candidate) !== null) ?? null;

// A literal value that still names a moved path from `file`, or null.
function staleTarget(value, file, renamer) {
  if (movedPathOf(value, renamer) !== null) return value.replace(/(.)\/$/, "$1");
  if (!DOTTED.test(value) || /\s/.test(value)) return null;
  return movedCandidate(resolveFrom(file, value.replace(/[?#].*$/s, "")), renamer);
}

// The moved path a token of a larger string names, or null: a "./x" or "../x"
// that resolves to it from `file`, a "./x" that names it from the checkout
// root (a source written into a copied tree), or the repo path itself.
function embeddedTarget(token, file, renamer) {
  const bare = token.replace(/[?#].*$/s, "");
  if (!DOTTED.test(bare)) return movedPathOf(bare, renamer) === null ? null : bare.replace(/(.)\/$/, "$1");
  return movedCandidate(resolveFrom(file, bare), renamer)
    ?? (bare.startsWith("./") ? movedCandidate(posix.normalize(bare).replace(/(.)\/$/, "$1"), renamer) : null);
}

// The tokens of a larger string with their offsets: split at whitespace,
// quotes, brackets and separators (and a template's escapes), a trailing "."
// or ":" or :<line> cut.
function tokensOf(text) {
  return [...text.replace(/\\[\s\S]/g, "  ").matchAll(/[^\s"'`()[\]{},;=<>|]+/g)]
    .map((m) => ({ at: m.index, token: m[0].replace(/(?::\d+(?:-\d+)?|[.:])+$/, "") }))
    .filter(({ token }) => token);
}

// A literal whose whole value still names a moved path: a hit, or a review
// note when it names a root shim (an old path that exists again is live).
function exactLeftover(node, file, scan, found) {
  const { renamer, shims, isLive } = scan;
  const joined = isRootJoin(node, scan.rootNames) && node.arguments.length > 2 ? rootJoined(node)?.joined ?? null : null;
  const value = joined ?? staticString(node);
  const old = joined ?? (value === null ? null : staleTarget(value, file, renamer));
  const to = old === null ? null : renamer.path(old);
  if (to === null) return;
  found.exact.add(node);
  const line = node.loc.start.line;
  const key = `${line}\0${value}`;
  if (shims.includes(old)) found.review.set(key, { file, line, text: `"${value}" ${shimNote({ from: old, to }, "moved")}` });
  else if (!isLive(old)) found.hits.set(key, { file, line, old: value, to });
}

// The moved paths inside a larger string or template literal, as review notes
// (a root shim's aside: a command line or message naming it stays true).
function embeddedLeftovers(node, file, scan, found) {
  const isTemplate = node.type === "TemplateElement";
  const text = isTemplate ? node.value.raw : (node.type === "Literal" && typeof node.value === "string" ? node.value : null);
  if (text === null) return;
  for (const { at, token } of tokensOf(text)) {
    const old = embeddedTarget(token, file, scan.renamer);
    const to = old === null ? null : scan.renamer.path(old);
    if (to === null || scan.shims.includes(old) || scan.isLive(old)) continue;
    const line = node.loc.start.line + (isTemplate ? (text.slice(0, at).match(/\n/g)?.length ?? 0) : 0);
    found.review.set(`${line}\0${token}`, { file, line, text: `"${token}" names ${old} (moved to ${to}) inside a larger string: check it by hand` });
  }
}

// One file's leftovers: hits (a literal whose whole value still names a moved
// path) and review notes (one naming a root shim, or a moved path inside a
// larger string; import specifiers are the specifier pass's).
function scanFile(ast, file, scan) {
  const found = { hits: new Map(), review: new Map(), exact: new Set() };
  const fileScan = { ...scan, rootNames: rootNamesOf(ast) };
  walk(ast, (node) => exactLeftover(node, file, fileScan, found));
  const specifiers = new Set(specifierNodes(ast));
  walk(ast, (node, ancestors) => {
    if (!specifiers.has(node) && !found.exact.has(node) && !found.exact.has(ancestors.at(-1))) embeddedLeftovers(node, file, fileScan, found);
  });
  return { hits: [...found.hits.values()], review: [...found.review.values()].sort((a, b) => a.line - b.line) };
}

// What SCRIPT_GLOBS still says about a moved path after the write: { hits
// (they fail the run), review (listed for review by hand) }; see the header.
export function findUnrewritten(plan, { root = ROOT, shims = ROOT_SHIMS } = {}) {
  const scan = { renamer: makeRenamer(plan), shims, isLive: (old) => fs.existsSync(path.join(root, old)) };
  const needles = [...new Set([...plan.moves.map(({ from }) => stem(from)), ...plan.dirs.map(({ from }) => posix.basename(from))])];
  const out = { hits: [], review: [] };
  for (const file of listFiles(SCRIPT_GLOBS, { cwd: root })) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    if (!needles.some((needle) => source.includes(needle))) continue;
    let ast;
    try {
      ast = parseJs(source, file);
    } catch (error) {
      out.hits.push({ file, line: error.loc?.line ?? 0, old: "(did not parse; check it by hand)", to: "?" });
      continue;
    }
    const found = scanFile(ast, file, scan);
    out.hits.push(...found.hits);
    out.review.push(...found.review);
  }
  return out;
}

// ---- the CLI ----

export function formatPlan(plan, ctx, { write = false } = {}) {
  const mode = write ? "--write" : "dry run; --write applies it";
  const dirs = plan.dirs.length ? `, ${plan.dirs.length} of them under moved director${plan.dirs.length === 1 ? "y" : "ies"}` : "";
  const lines = [`move-modules ${plan.increment}: ${plan.moves.length} file(s)${dirs} (${mode})`, ...plan.warnings];
  for (const kind of Object.values(KIND)) {
    const group = ctx.changes.filter((change) => change.kind === kind);
    lines.push(`${kind} (${group.length})`);
    for (const change of group) lines.push(`  ${change.file}${change.line ? `:${change.line}` : ""}  ${change.text}`);
  }
  lines.push(`manifest: ${manifestPathFor(plan.increment)} (${plan.moves.length} file move(s))`);
  return lines.join("\n");
}

export function parseArgs(argv) {
  const args = { manifest: null, write: false, root: ROOT, problems: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--write") args.write = true;
    else if (arg === "--root" && argv[i + 1]) args.root = path.resolve(argv[(i += 1)]);
    else if (arg.startsWith("--root=")) args.root = path.resolve(arg.slice("--root=".length));
    else if (arg.startsWith("-")) args.problems.push(`unknown option ${arg}`);
    else if (args.manifest === null) args.manifest = arg;
    else args.problems.push(`unexpected argument ${arg}`);
  }
  if (args.manifest === null) args.problems.push("no manifest given");
  return args;
}

const USAGE = "usage: node scripts/move-modules.mjs <manifest.json> [--write] [--root <dir>]";

function readManifest(file) {
  try {
    return { manifest: JSON.parse(fs.readFileSync(path.resolve(file), "utf8")) };
  } catch (error) {
    return { problem: `${file}: ${error.message}` };
  }
}

// Prints what the post-write scan found; returns the exit code.
function reportLeftovers({ hits, review }, { out, err }) {
  if (review.length) {
    out(`review by hand after the move (${review.length}; never fails the run): root-shim references kept, moved paths inside larger strings`);
    for (const note of review) out(`  ${note.file}:${note.line}  ${note.text}`);
  }
  if (!hits.length) {
    out("unrewritten references in scripts, probes and test/: none");
    return 0;
  }
  err(`FAIL: ${hits.length} unrewritten reference(s) to a moved path in scripts, probes or test/ (the rewrites above stay written; fix these by hand):`);
  for (const hit of hits) err(`  ${hit.file}:${hit.line}  "${hit.old}" (moved to ${hit.to})`);
  return 1;
}

// Returns the exit code. `shims`: the permanent root paths (ROOT_SHIMS; the
// unit test adds a fixture's).
export function main(argv = process.argv.slice(2), { out = console.log, err = console.error, shims = ROOT_SHIMS } = {}) {
  for (const key of GIT_LOCATION_ENV) delete process.env[key];
  const args = parseArgs(argv);
  const { manifest, problem } = args.problems.length ? {} : readManifest(args.manifest);
  const problems = [...args.problems, ...(problem ? [problem] : [])];
  const plan = problems.length ? null : planMoves(manifest, { root: args.root, shims });
  problems.push(...(plan?.problems ?? []));
  if (problems.length) {
    err(`move-modules: nothing moved:\n  ${problems.join("\n  ")}\n${USAGE}`);
    return 1;
  }
  const ctx = computeChanges(plan, { root: args.root, shims });
  out(formatPlan(plan, ctx, { write: args.write }));
  if (!args.write) return 0;
  const written = applyPlan(plan, ctx, { input: path.resolve(args.manifest) });
  out(`wrote: ${plan.moves.length} git mv, ${ctx.texts.size} file(s) rewritten, ${written}`);
  if (ctx.texts.has("CLAUDE.md") || ctx.texts.has("CLAUDE.local.md")) out("then: node scripts/agent-docs-overlay.mjs --write (a root guide changed)");
  return reportLeftovers(findUnrewritten(plan, { root: args.root, shims }), { out, err });
}

// Run only as the entry (an import runs nothing). Compared by realpath: node
// names the main module by its realpath, argv[1] as typed.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false; // no argv[1] on disk: an import
  }
}

if (isEntry()) process.exitCode = main();
