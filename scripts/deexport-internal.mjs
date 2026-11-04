#!/usr/bin/env node
// deexport-internal.mjs — tighten each FE module's public surface to its real
// cross-module contract. The extract-module codemod gave every moved top-level
// declaration an `export`; most are only used inside their own module. This
// strips `export` from any top-level declaration in public/js/** + public/app.js
// whose every bound name is never imported by another file — leaving `export`
// to mean "this is the module's public interface" and letting eslint
// no-unused-vars flag internals that become dead.
//
//   node scripts/deexport-internal.mjs            # report only (default)
//   node scripts/deexport-internal.mjs --check    # exit 1 if anything would be stripped (gate mode)
//   node scripts/deexport-internal.mjs --write    # apply edits
//
// CONSUMERS vs TARGETS (2026-09-16): public/ files AND shared/ (the isomorphic
// models) are edit TARGETS, but the import graph is built from every ESM consumer
// in the repo — public/, shared/, the server modules (server.js and
// plugins/slack/server/slack-notifications.js import shared/linear-{plan,inbox}-model.js), and the
// probes and tests (they import FE + shared modules directly). Before this, the
// tool only saw public/ and would have stripped 8 exports server.js links
// against, failing boot at module-link time. Both sets come from
// source-globs.mjs (phase 4 increment 4.1): targets are FE_GLOBS, consumers add
// SERVER_GLOBS and SCRIPT_GLOBS (CommonJS cannot import an ES module's names).
// `import * as ns from "./x.js"` keeps every export of the resolved module, and so
// does any dynamic `import("…")` whose result is not destructured; a destructured
// `const { a, b } = await import("/js/x.js")` (the FE smoke does this inside a
// page.evaluate closure — a browser-side URL, mapped to public/) counts a and b
// as imported. String-embedded code the parser cannot see is covered by a raw
// text scan for import("…") that keeps the whole module.
//
// Plugin clients (phase 3 3.4): the FE host loads each manifest's
// client.entry by the URL /api/config.plugins lists (a computed import() no
// scan sees), so every export of an entry is kept; read from the manifest's
// literal default export, else by importing it (manifests stay light).
//
// Safe by construction: removes only the `export ` keyword (bodies untouched →
// faithful-proof unaffected); recomputes the internal-only set from the actual
// import graph each run; skips specifier-form exports and mixed declarations;
// re-parses every edited file. A wrong de-export surfaces at module-load in the
// FE smoke ("does not provide export X") or at server boot. Run `npm run gate:fe`
// (and `npm run lint:server`) after --write.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, relative } from "node:path";
import { pathToFileURL } from "node:url";
import * as acorn from "acorn";
import { EXEMPT, FE_GLOBS, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const WRITE = process.argv.includes("--write");
const CHECK = process.argv.includes("--check");
const ROOT = "public";

// Intended public API that no module consumes YET — keep exported so the tool
// is idempotent and doesn't strip forward interfaces ahead of their consumers.
// channel.js's workspace-mutation commands land with the pane-host (WORKSPACES
// tasks 6/7). Remove a name here once it's genuinely wired (then it's no longer
// "internal-only" and this entry is just redundant).
const KEEP = new Set([
  "wsUpdate",
  "wsRemoveItem",
  "wsReorderItems",
  "wsReorderWorkspaces",
  "wsDuplicate",
]);

// Edit targets: the FE module tree + the isomorphic models under shared/.
const targets = listFiles(FE_GLOBS, { cwd: "." });

// Consumers: targets + every other ESM file that can import from them.
const consumers = new Set(targets);
for (const f of listFiles([...SERVER_GLOBS, ...SCRIPT_GLOBS], { cwd: "." })) {
  if (!EXEMPT.includes(f)) consumers.add(f);
}

const parse = (src) =>
  acorn.parse(src, { ecmaVersion: "latest", sourceType: "module" });

// Map an import specifier to a repo-relative target path (or null when it is a
// bare package / URL we do not own). "/shared/x.js" and "/plugins/<id>/x.js" are
// their repo-root dirs (the server's mounts); any other "/x" is public/x
// ("/js/x.js" is the browser URL of public/js/x.js).
function resolveSpecifier(fromFile, spec) {
  if (typeof spec !== "string") return null;
  if (/^\/(?:shared|plugins)\//.test(spec)) return relative(".", resolve("." + spec));
  if (spec.startsWith("/")) return relative(".", resolve(ROOT, "." + spec));
  if (spec.startsWith(".")) return relative(".", resolve(dirname(fromFile), spec));
  return null;
}

// Minimal generic walker (acorn-walk is not a dependency): visit every node.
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

const unwrapAwait = (node) => (node && node.type === "AwaitExpression" ? node.argument : node);

// Names of declarators bound by a VariableDeclaration / function / class.
function boundNames(decl) {
  if (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") {
    return decl.id ? [decl.id.name] : [];
  }
  if (decl.type === "VariableDeclaration") {
    const names = [];
    for (const d of decl.declarations) {
      if (d.id.type === "Identifier") names.push(d.id.name);
      // Destructuring exports are rare here; bail safe (treat as "keep").
      else return null;
    }
    return names;
  }
  return null;
}

// 1) Every name imported by SOME consumer = the cross-module contract. A
//    namespace import (`import * as ns`) marks the whole target module keep-all.
const imported = new Set();
const keepAllModules = new Set();
const parsed = new Map();
for (const f of consumers) {
  const src = readFileSync(f, "utf8");
  let ast;
  try {
    ast = parse(src);
  } catch (error) {
    console.error(`deexport-internal: cannot parse ${f}: ${error.message}`);
    process.exit(2);
  }
  if (targets.includes(f)) parsed.set(f, { src, ast });
  for (const node of ast.body) {
    const isImport = node.type === "ImportDeclaration";
    const isReexport =
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source;
    if (!isImport && !isReexport) continue;
    const spec = node.source.value;
    const resolved = resolveSpecifier(f, spec);
    if (node.type === "ExportAllDeclaration") {
      if (resolved) keepAllModules.add(resolved);
      continue;
    }
    for (const s of node.specifiers) {
      if (s.type === "ImportSpecifier") imported.add(s.imported.name);
      else if (s.type === "ExportSpecifier") imported.add(s.local.name);
      else if (s.type === "ImportNamespaceSpecifier" && resolved) keepAllModules.add(resolved);
    }
  }

  // Dynamic imports anywhere in the file (probes call them inside page.evaluate
  // closures). Destructured results name the consumed exports; anything else
  // keeps the whole target module.
  const handledImportExprs = new Set();
  walkAst(ast, (node) => {
    if (node.type !== "VariableDeclarator") return;
    const init = unwrapAwait(node.init);
    if (!init || init.type !== "ImportExpression" || init.source.type !== "Literal") return;
    handledImportExprs.add(init);
    const target = resolveSpecifier(f, init.source.value);
    if (node.id.type === "ObjectPattern") {
      for (const prop of node.id.properties) {
        if (prop.type === "Property" && prop.key.type === "Identifier") imported.add(prop.key.name);
        else if (target) keepAllModules.add(target); // rest element / computed key: be conservative
      }
    } else if (target) {
      keepAllModules.add(target);
    }
  });
  walkAst(ast, (node) => {
    if (node.type !== "ImportExpression" || handledImportExprs.has(node)) return;
    if (node.source.type !== "Literal") return;
    const target = resolveSpecifier(f, node.source.value);
    if (target) keepAllModules.add(target);
  });
  // Text backstop for import("…") inside template strings the parser sees as text.
  for (const m of src.matchAll(/import\((["'`])([^"'`)]+)\1\)/g)) {
    const target = resolveSpecifier(f, m[2]);
    if (target && !keepAllModules.has(target)) {
      // Only add when the AST did not already account for this specifier.
      let seen = false;
      walkAst(ast, (node) => {
        if (node.type === "ImportExpression" && node.source.type === "Literal" && node.source.value === m[2]) seen = true;
      });
      if (!seen) keepAllModules.add(target);
    }
  }
}

// 1b) Each plugin manifest's client.entry keeps every export (the FE host
//     imports it by URL and calls activate(host)).
const literalString = (node) => (node?.type === "Literal" && typeof node.value === "string" ? node.value : null);
const propValue = (object, name) => object?.type === "ObjectExpression"
  ? object.properties.find((p) => p.type === "Property" && !p.computed && (p.key.name ?? p.key.value) === name)?.value
  : undefined;
for (const f of [...consumers].filter((file) => /^plugins\/[^/]+\/manifest\.js$/.test(file))) {
  const dir = dirname(f);
  let entry = null;
  try {
    const decl = parse(readFileSync(f, "utf8")).body.find((node) => node.type === "ExportDefaultDeclaration")?.declaration;
    const literal = decl?.type === "ObjectExpression" && !decl.properties.some((p) => p.type === "SpreadElement");
    const client = literal ? propValue(decl, "client") : null;
    entry = literal && client === undefined ? null : literalString(propValue(client, "entry"));
    if (entry === null && !(literal && client === undefined)) {
      entry = (await import(pathToFileURL(resolve(f)).href)).default?.client?.entry ?? null;
    }
  } catch (error) {
    console.error(`deexport-internal: cannot read ${f}'s client.entry: ${error.message}`);
    process.exit(2);
  }
  if (typeof entry === "string" && entry) keepAllModules.add(relative(".", resolve(dir, entry)));
}

// 2) Per target, de-export top-level declarations that are entirely internal-only.
let totalStripped = 0;
let totalKept = 0;
const skippedSpecifierForm = [];
for (const f of targets) {
  const { src, ast } = parsed.get(f);
  if (keepAllModules.has(f)) continue;
  const removals = []; // [start, end) byte ranges of the `export ` keyword
  const stripped = [];
  for (const node of ast.body) {
    if (node.type !== "ExportNamedDeclaration") continue;
    if (!node.declaration) {
      // `export { a, b }` form — leave untouched, report for visibility.
      if (!node.source) skippedSpecifierForm.push(f);
      continue;
    }
    const names = boundNames(node.declaration);
    if (!names || names.length === 0) {
      totalKept += 1;
      continue;
    }
    const allInternal = names.every((n) => !imported.has(n) && !KEEP.has(n));
    if (allInternal) {
      removals.push([node.start, node.declaration.start]);
      stripped.push(...names);
    } else {
      totalKept += names.length;
    }
  }
  if (!stripped.length) continue;
  totalStripped += stripped.length;

  // Apply removals end-first so offsets stay valid.
  let out = src;
  for (const [start, end] of removals.sort((a, b) => b[0] - a[0])) {
    out = out.slice(0, start) + out.slice(end);
  }
  parse(out); // validate — throws if we produced a syntax error
  console.log(
    `${f}: -${stripped.length} export${stripped.length === 1 ? "" : "s"} (${stripped.join(", ")})`,
  );
  if (WRITE) writeFileSync(f, out);
}

console.log(
  `\n${WRITE ? "stripped" : "would strip"} ${totalStripped} internal-only export(s); kept ${totalKept} cross-module export(s); ${consumers.size} consumer files scanned.`,
);
if (skippedSpecifierForm.length) {
  console.log(
    `note: left ${skippedSpecifierForm.length} specifier-form \`export { ... }\` statement(s) untouched.`,
  );
}
if (CHECK && totalStripped > 0) {
  console.error(
    "\ndeexport-internal --check: exports above are internal-only. Run `node scripts/deexport-internal.mjs --write` (then npm run gate:fe), or add a genuine forward API to KEEP.",
  );
  process.exit(1);
}
if (!WRITE && !CHECK) console.log("(dry run — pass --write to apply, --check to gate)");
