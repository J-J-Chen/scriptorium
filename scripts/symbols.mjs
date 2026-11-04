#!/usr/bin/env node
// Dev helper: list every TOP-LEVEL declaration in a file (name, line, kind),
// so extraction manifests can be built from ground truth. Optionally filter to
// a line range. Usage: node scripts/symbols.mjs [file] [startLine] [endLine]
import fs from "node:fs";
import { parse } from "acorn";

const file = process.argv[2] || "public/app.js";
const lo = Number(process.argv[3] || 0);
const hi = Number(process.argv[4] || Infinity);
const code = fs.readFileSync(file, "utf8");
const ast = parse(code, { ecmaVersion: "latest", sourceType: "module", locations: true });

const out = [];
for (const n of ast.body) {
  const line = n.loc.start.line;
  if (line < lo || line > hi) continue;
  if (n.type === "FunctionDeclaration") out.push([line, n.async ? "async fn" : "fn", n.id.name]);
  else if (n.type === "VariableDeclaration")
    for (const d of n.declarations)
      if (d.id.type === "Identifier")
        out.push([line, n.kind + (d.init && /FunctionExpression|ArrowFunctionExpression/.test(d.init.type) ? "→fn" : ""), d.id.name]);
  else if (n.type === "ImportDeclaration") out.push([line, "import", n.source.value]);
  else if (n.type === "ExportNamedDeclaration") out.push([line, "export", "(named)"]);
}
for (const [line, kind, name] of out) console.log(`${String(line).padStart(5)}  ${kind.padEnd(8)}  ${name}`);
console.log(`\n${out.filter((o) => o[1] !== "import").length} decls (${out.filter((o) => o[1] === "import").length} imports)`);
