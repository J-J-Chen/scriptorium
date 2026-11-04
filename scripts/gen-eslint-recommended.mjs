#!/usr/bin/env node
// gen-eslint-recommended.mjs (phase 4 increment 4.2, docs/agents/foundation.md
// "Lint"): writes eslint.config.js's RECOMMENDED block, ESLint's own
// recommended set (every builtin rule whose meta.docs.recommended is true) at
// "error", so the config needs no @eslint/js and nothing new is installed
// before lint runs. The block names the ESLint version it came from; rerun
// this after an ESLint bump (gate-coverage.test.mjs fails until you do):
//   node scripts/gen-eslint-recommended.mjs --write   rewrite the block
//   node scripts/gen-eslint-recommended.mjs --check   exit 1 when it is stale
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinRules } from "eslint/use-at-your-own-risk";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = path.join(ROOT, "eslint.config.js");
const BEGIN = "// BEGIN RECOMMENDED";
const END = "// END RECOMMENDED";
const WIDTH = 120;

export const eslintVersion = () => createRequire(import.meta.url)("eslint/package.json").version;

export function recommendedRules() {
  return [...builtinRules].filter(([, rule]) => rule.meta?.docs?.recommended === true).map(([name]) => name).sort();
}

// The block, its entries packed into lines of at most WIDTH characters.
export function renderBlock(version, names) {
  const lines = [];
  let line = "";
  for (const entry of names.map((name) => `"${name}": "error",`)) {
    if (line && `  ${line} ${entry}`.length > WIDTH) {
      lines.push(`  ${line}`);
      line = entry;
    } else line = line ? `${line} ${entry}` : entry;
  }
  if (line) lines.push(`  ${line}`);
  return [
    `${BEGIN}: ESLint ${version}'s recommended set (${names.length} rules), written by`,
    "// `node scripts/gen-eslint-recommended.mjs --write`; never edit it by hand.",
    "const RECOMMENDED = {",
    ...lines,
    "};",
    END,
  ].join("\n");
}

// The config text with its block replaced (throws when the markers are missing).
export function replaceBlock(text, block) {
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END, start);
  if (start < 0 || end < 0) throw new Error(`eslint.config.js has no ${BEGIN} … ${END} block`);
  return `${text.slice(0, start)}${block}${text.slice(end + END.length)}`;
}

// True when eslint.config.js's block is what this ESLint would write.
export function isCurrent(text = fs.readFileSync(CONFIG_FILE, "utf8")) {
  return replaceBlock(text, renderBlock(eslintVersion(), recommendedRules())) === text;
}

function main(argv) {
  const [mode] = argv;
  if (argv.length !== 1 || !["--write", "--check"].includes(mode)) {
    process.stderr.write("usage: node scripts/gen-eslint-recommended.mjs --write|--check\n");
    return 2;
  }
  const text = fs.readFileSync(CONFIG_FILE, "utf8");
  const next = replaceBlock(text, renderBlock(eslintVersion(), recommendedRules()));
  if (mode === "--check") {
    if (next === text) return 0;
    process.stderr.write(`eslint.config.js's RECOMMENDED block is not ESLint ${eslintVersion()}'s: node scripts/gen-eslint-recommended.mjs --write\n`);
    return 1;
  }
  if (next !== text) fs.writeFileSync(CONFIG_FILE, next);
  process.stdout.write(`${next === text ? "unchanged" : "wrote"}: ESLint ${eslintVersion()}, ${recommendedRules().length} rules\n`);
  return 0;
}

// Run only as the entry (an import runs nothing), compared by realpath.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) process.exitCode = main(process.argv.slice(2));
