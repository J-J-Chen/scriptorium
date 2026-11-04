#!/usr/bin/env node
// Extraction codemod — the workhorse of the app.js modularization.
//
// Moves named top-level declarations (functions, const/let) out of a source
// file into ES module files, BYTE-FAITHFULLY (exact AST source slices, leading
// doc-comments carried along), prefixes them with `export`, and wires the
// imports declared in the manifest. The faithful-move verifier proves the
// bodies are unchanged; eslint proves the imports are complete; smoke proves it
// runs. This tool just does the mechanical move so those checks have something
// trustworthy to verify.
//
// Usage: node scripts/extract-module.mjs <manifest.json>
//
// Manifest shape:
// {
//   "source": "public/app.js",
//   "modules": [
//     { "path": "public/js/core/util.js",
//       "banner": "// optional file header comment",
//       "imports": [ { "from": "./state.js", "names": ["state"] } ],
//       "symbols": ["basename", "dirname", ...],
//       "append": "optional raw code appended after the moved symbols" }
//   ],
//   "sourceImports": [ { "from": "./js/core/util.js", "names": ["basename", ...] } ]
// }

import fs from "node:fs";
import path from "node:path";
import { parse } from "acorn";

const manifestPath = process.argv[2];
if (!manifestPath) {
  console.error("usage: extract-module.mjs <manifest.json>");
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const ROOT = process.cwd();
const sourcePath = path.resolve(ROOT, manifest.source);
let src = fs.readFileSync(sourcePath, "utf8");

// --- parse, collecting comments ---
const comments = [];
const ast = parse(src, { ecmaVersion: "latest", sourceType: "module", onComment: comments, locations: true });
comments.sort((a, b) => a.start - b.start);

// Index top-level declarations by the symbol name(s) they declare.
const byName = new Map(); // name -> node (the declaration node)
const declLine = new Map(); // name -> source line of the declaration
const noteLine = (name, node) => declLine.set(name, node.loc.start.line);
const lastImportEnd = (() => {
  let end = 0;
  for (const n of ast.body) if (n.type === "ImportDeclaration") end = n.end;
  return end;
})();
const topStatements = []; // non-declaration top-level statements (the wiring)
for (const node of ast.body) {
  if (node.type === "FunctionDeclaration" && node.id) { byName.set(node.id.name, node); noteLine(node.id.name, node); }
  else if (node.type === "VariableDeclaration") {
    if (node.declarations.length === 1 && node.declarations[0].id.type === "Identifier") {
      byName.set(node.declarations[0].id.name, node); noteLine(node.declarations[0].id.name, node);
    } else {
      for (const d of node.declarations) {
        if (d.id.type === "Identifier") { byName.set(d.id.name, { ...node, _multi: true }); noteLine(d.id.name, node); }
      }
    }
  } else if (node.type === "ExportNamedDeclaration" && node.declaration) {
    // `export function foo(){}` / `export const foo = …`: index by the inner
    // declaration's name but store the OUTER export node so the slice keeps the
    // `export ` keyword (sliceFor must then NOT prepend a second one). Lets an
    // already-exported top-level declaration be moved like any other.
    const d = node.declaration;
    if (d.type === "FunctionDeclaration" && d.id) { byName.set(d.id.name, node); noteLine(d.id.name, node); }
    else if (d.type === "VariableDeclaration") {
      if (d.declarations.length === 1 && d.declarations[0].id.type === "Identifier") {
        byName.set(d.declarations[0].id.name, node); noteLine(d.declarations[0].id.name, node);
      } else {
        for (const decl of d.declarations) {
          if (decl.id.type === "Identifier") { byName.set(decl.id.name, { ...node, _multi: true }); noteLine(decl.id.name, node); }
        }
      }
    }
  } else if (node.type === "ImportDeclaration" || node.type.startsWith("Export")) {
    /* leave import/export plumbing in place */
  } else {
    topStatements.push({ node, line: node.loc.start.line }); // ExpressionStatement, etc.
  }
}

// Resolve a module's symbol list: explicit `symbols` plus every top-level decl
// whose declaration line falls inside any of its `ranges` [startLine,endLine].
function resolveSymbols(mod) {
  const names = new Set(mod.symbols || []);
  for (const [lo, hi] of mod.ranges || []) {
    for (const [name, line] of declLine) if (line >= lo && line <= hi) names.add(name);
  }
  return [...names];
}

// Find the leading doc-comment block directly above a node (no blank line gap).
function leadingStart(node) {
  let start = node.start;
  // walk comments that end before `start`, attaching those separated by only
  // whitespace containing at most one newline (a doc comment directly above).
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (c.end > start) continue;
    const gap = src.slice(c.end, start);
    if (!/^\s*$/.test(gap) || (gap.match(/\n/g) || []).length > 1) break;
    start = c.start;
  }
  return start;
}

const moved = new Set();
const removalRanges = [];

// Move the parse-time wiring (addEventListener registrations etc.) that lives
// outside any named declaration. Selected by AST NODE within a line range, so
// an interleaved function declaration in the same range is never swallowed.
function resolveWiring(mod) {
  const slices = [];
  for (const [lo, hi] of mod.wireRanges || []) {
    for (const { node, line } of topStatements) {
      if (line < lo || line > hi) continue;
      const ls = leadingStart(node);
      removalRanges.push([ls, node.end]);
      slices.push({ line, text: src.slice(ls, node.end) });
    }
  }
  slices.sort((a, b) => a.line - b.line);
  return slices.map((s) => s.text).join("\n\n");
}

function sliceFor(name, { exportPrefix = true } = {}) {
  const node = byName.get(name);
  if (!node) throw new Error(`symbol not found as a top-level declaration: ${name}`);
  if (node._multi) throw new Error(`symbol ${name} shares a multi-declarator statement; split it first`);
  if (moved.has(name)) throw new Error(`symbol ${name} requested by two modules`);
  moved.add(name);
  const ls = leadingStart(node);
  const commentPart = src.slice(ls, node.start);
  const declPart = src.slice(node.start, node.end);
  removalRanges.push([ls, node.end]);
  // An outer ExportNamedDeclaration slice already carries its `export ` keyword.
  const alreadyExported = node.type === "ExportNamedDeclaration";
  // In factory mode the bodies are nested INSIDE `export function create*(){}`,
  // so they must NOT carry their own `export` — they are byte-faithful otherwise.
  return commentPart + (exportPrefix && !alreadyExported ? "export " : "") + declPart;
}

function importLines(imports) {
  if (!imports || !imports.length) return "";
  return imports
    .map((imp) => {
      if (imp.namespace) return `import * as ${imp.namespace} from "${imp.from}";`;
      return `import { ${imp.names.join(", ")} } from "${imp.from}";`;
    })
    .join("\n");
}

// Insert import lines into existing module source, right after its last
// top-level import statement (keeps imports grouped at the top).
function injectImports(code, lines) {
  if (!lines) return code;
  const srcLines = code.split("\n");
  let lastImport = -1;
  for (let i = 0; i < srcLines.length; i++) {
    if (/^import\s/.test(srcLines[i])) lastImport = i;
    else if (lastImport >= 0 && srcLines[i].trim() !== "" && !/^import\s/.test(srcLines[i])) break;
  }
  if (lastImport < 0) return lines + "\n" + code;
  srcLines.splice(lastImport + 1, 0, lines);
  return srcLines.join("\n");
}

// --- build module files (gather slices BEFORE mutating src) ---
const fileWrites = [];
for (const mod of manifest.modules) {
  const target = path.resolve(ROOT, mod.path);
  const factory = mod.factory || null;
  const bodies = resolveSymbols(mod).map((name) => ({
    name,
    node: byName.get(name),
    text: sliceFor(name, { exportPrefix: !factory }),
  }));
  // preserve source order within the module
  bodies.sort((a, b) => a.node.start - b.node.start);
  let exportBlock = bodies.map((b) => b.text).join("\n\n");
  if (factory) {
    // Wrap the moved (un-exported) bodies inside a single DI factory. The prelude
    // destructures opts into the names the bodies already use, so the bodies stay
    // byte-faithful; the return object re-exposes the ones server.js needs.
    const params = factory.params || "opts = {}";
    const returnObj = `return { ${(factory.returns || []).join(", ")} };`;
    const factoryInner = [factory.prelude || "", exportBlock, returnObj]
      .filter(Boolean)
      .join("\n\n");
    exportBlock = `export function ${factory.name}(${params}) {\n${factoryInner}\n}`;
  }
  const stmtBlock = resolveWiring(mod);
  const tail = [exportBlock, stmtBlock, mod.append ? mod.append.trimEnd() : ""].filter(Boolean).join("\n\n");
  let content;
  if (fs.existsSync(target)) {
    // Append to an existing module (merge any new imports after its imports).
    const existing = injectImports(fs.readFileSync(target, "utf8"), importLines(mod.imports)).trimEnd();
    content = existing + "\n\n" + tail + "\n";
  } else {
    const parts = [];
    if (mod.banner) parts.push(mod.banner.trimEnd());
    const imps = importLines(mod.imports);
    if (imps) parts.push(imps);
    parts.push(tail);
    content = parts.join("\n\n") + "\n";
  }
  fileWrites.push({ path: target, content, names: bodies.map((b) => b.name) });
}

// --- safety net: removal ranges must not overlap (a double-move corrupts) ---
const asc = [...removalRanges].sort((a, b) => a[0] - b[0]);
for (let i = 1; i < asc.length; i++) {
  if (asc[i][0] < asc[i - 1][1]) {
    throw new Error(`overlapping removal ranges [${asc[i - 1]}] and [${asc[i]}] — a symbol/statement is being moved twice (check ranges vs wireRanges).`);
  }
}

// --- remove moved ranges from source (descending) ---
removalRanges.sort((a, b) => b[0] - a[0]);
for (const [s, e] of removalRanges) src = src.slice(0, s) + src.slice(e);

// --- inject sourceImports right after the last existing top-level import ---
const newImports = importLines(manifest.sourceImports);
if (newImports) {
  // recompute insertion offset against the MUTATED src by re-locating it:
  // lastImportEnd was computed on the original; shift it by removed bytes before it.
  let removedBefore = 0;
  for (const [s, e] of removalRanges) if (e <= lastImportEnd) removedBefore += e - s;
  const insertAt = lastImportEnd - removedBefore;
  const prefix = insertAt > 0 ? src.slice(0, insertAt) + "\n" : "";
  const rest = src.slice(insertAt);
  src = prefix + newImports + "\n" + (insertAt > 0 ? "" : "\n") + rest;
}

// Tidy the blank-line gaps the removals leave behind (3+ newlines -> 2). The
// faithful-move check (which collapses whitespace) proves this never alters a
// function body.
src = src.replace(/\n{3,}/g, "\n\n");

// --- write everything ---
for (const fw of fileWrites) {
  fs.mkdirSync(path.dirname(fw.path), { recursive: true });
  fs.writeFileSync(fw.path, fw.content);
  console.log(`  wrote ${path.relative(ROOT, fw.path)}  (${fw.content.split("\n").length} lines, ${fw.names.length} symbols)`);
  console.log(`        ${fw.names.join(", ")}`);
}
fs.writeFileSync(sourcePath, src);
console.log(`  updated ${manifest.source}  (moved ${moved.size} symbols)`);
