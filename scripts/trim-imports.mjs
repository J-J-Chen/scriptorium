#!/usr/bin/env node
// Remove unused import specifiers from a file — clears the no-unused-vars
// warnings that accumulate as a symbol's only users get extracted out of app.js.
// Uses eslint's own report (so it agrees with the lint gate) + acorn to rewrite
// the import statements precisely. Usage: node scripts/trim-imports.mjs <file>
import fs from "node:fs";
import { execSync } from "node:child_process";
import { parse } from "acorn";

const file = process.argv[2] || "public/app.js";

// Collect unused names eslint reports (no-unused-vars) for this file.
let report;
try {
  report = JSON.parse(execSync(`npx eslint -f json "${file}"`, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
} catch (e) {
  // eslint exits non-zero when there are errors; its JSON is still on stdout.
  report = JSON.parse(e.stdout);
}
const unused = new Set();
for (const r of report) {
  for (const m of r.messages) {
    if (m.ruleId === "no-unused-vars") {
      const mt = /^'([^']+)' is defined but never used/.exec(m.message) || /^'([^']+)' is assigned/.exec(m.message);
      if (mt) unused.add(`${m.line}:${mt[1]}`); // qualify by line so we only touch import lines
    }
  }
}
if (!unused.size) { console.log("no unused imports"); process.exit(0); }

let code = fs.readFileSync(file, "utf8");
const ast = parse(code, { ecmaVersion: "latest", sourceType: "module", locations: true });
const edits = []; // {start, end, text}
let removed = 0;
for (const node of ast.body) {
  if (node.type !== "ImportDeclaration" || !node.specifiers.length) continue;
  const keep = [];
  let changed = false;
  for (const s of node.specifiers) {
    if (s.type === "ImportSpecifier" && unused.has(`${s.loc.start.line}:${s.local.name}`)) { changed = true; removed++; }
    else keep.push(s);
  }
  if (!changed) continue;
  if (keep.length === 0) {
    // drop the whole import line (incl. trailing newline)
    let end = node.end;
    while (end < code.length && code[end] !== "\n") end++;
    edits.push({ start: node.start, end: end + 1, text: "" });
  } else {
    const names = keep.map((s) => (s.imported && s.imported.name !== s.local.name ? `${s.imported.name} as ${s.local.name}` : s.local.name));
    edits.push({ start: node.start, end: node.end, text: `import { ${names.join(", ")} } from ${JSON.stringify(node.source.value)};` });
  }
}
edits.sort((a, b) => b.start - a.start);
for (const e of edits) code = code.slice(0, e.start) + e.text + code.slice(e.end);
fs.writeFileSync(file, code);
console.log(`removed ${removed} unused import specifier(s) from ${file}`);
