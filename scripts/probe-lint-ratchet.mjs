#!/usr/bin/env node
// probe-lint-ratchet.mjs — the ESLint ratchet (phase 4 increment 4.2,
// docs/agents/foundation.md): the lint debt this tree carries may shrink, never
// grow. 4.2 turned on ESLint's recommended rules plus `complexity` and
// `max-lines-per-function` and bulk-suppressed the offenders that predate them
// into the committed eslint-suppressions.json at the repo root, which ESLint's
// CLI reads from its cwd: `{ "<posix path from the root>": { "<ruleId>":
// { "count": n } } }`. ESLint fails a file only when its violations outnumber
// its suppressed count, so nothing in ESLint stops a change from re-running
// `--suppress-all` or writing an inline disable comment. This probe does. Pure
// (git, no server, browser or network): the unit tier.
//
// The ratcheted rules are RATCHETED_RULES below (complexity,
// max-lines-per-function, no-console, no-empty, no-restricted-globals (4.5a: the
// FE's raw fetch ban), no-restricted-syntax (4.31c: the FE's innerHTML,
// outerHTML and insertAdjacentHTML ban; the server's process.env and fs naming
// selectors share the id, so their inline disables count too),
// no-useless-assignment, prefer-const, preserve-caught-error), plus "*": an
// inline disable that names no rule (a blanket one) counts as "*", ratcheted
// too.
//
// The base is `git merge-base HEAD main`; when that is HEAD (on main, or in CI)
// or no main resolves, it is HEAD^1, unless the working tree has uncommitted
// changes (a fresh worktree still on main's commit): then HEAD. Against it:
//   (a) totals: per ratcheted rule, neither the suppressed count summed over
//       eslint-suppressions.json nor the number of inline disable comments
//       naming it may grow. The comments counted are the `eslint-disable`,
//       `eslint-disable-line` and `eslint-disable-next-line` directives, and
//       the inline rule configs (`/* eslint complexity: "off" */`, which can
//       only switch a rule off or loosen it, so each one counts for every
//       rule it names), as // or block comments, in the files the lint globs
//       cover (scripts/source-globs.mjs: SERVER_GLOBS, CJS_GLOBS, FE_GLOBS,
//       SCRIPT_GLOBS, fixture .mjs files included; never EXEMPT), parsed with acorn as
//       ESLint parses them (a directive inside a string is no comment), at the
//       working tree and at the base commit (`git grep <base>` over the same
//       `:(glob)` pathspecs listFiles uses, the blobs read through `git cat-file
//       --batch`). A `// eslint-disable` line comment, which ESLint ignores,
//       still counts.
//   (b) per file: no file's count for a ratcheted rule may rise above the
//       base's, suppressions and inline disables each, so debt cannot move
//       from a fixed file into another. A moved file keeps its base counts: the
//       renames of `git diff --find-renames --name-status <base>` (base vs the
//       working tree, so a rename to a file not yet `git add`ed reads as a
//       delete until it is added) and of the move manifests
//       scripts/moves/*.json (4.15 writes them), chains resolved. A manifest
//       is `{"moves":[{"from":"a.js","to":"src/x/a.js"}]}` or a bare array of
//       `{from, to}`, repo-relative posix paths; a move whose `from` still
//       exists in the working tree is ignored (the file came back, or the move
//       predates the base). A malformed manifest fails.
//   (c) a suppression of a rule outside RATCHETED_RULES fails: a newly enabled
//       rule is fixed, never bulk-suppressed.
//   (d) a suppression entry whose file no longer exists fails: ESLint reports
//       unused suppressions only for the files it lints, so a moved file's
//       entry would linger while the file runs unsuppressed. Re-key it. A
//       path .gitattributes export-ignores (the private cswap-accounts plugin
//       and its root entries) is absent from a published archive by design,
//       so its entry stands there (probe-release-tree runs this tier).
// Time-boxed exceptions live in scripts/fixtures/lint-ratchet-allow.json:
// `[{"file": "<posix path>", "rules": ["complexity"], "until": "4.10"}]`
// (an optional "why" string too), exempting those rules in that file from (a)
// and (b). `file` is a non-empty string, `rules` a non-empty list of ratcheted
// rules ("*" included), `until` an increment id (4.10, 4.16a1); any other
// shape fails. The increment `until` names deletes its entry: nothing here
// knows the current increment, so that is on the increment.
//
// A deviation from the plan, which reads "if there is no base file, the
// baseline is empty": when the base commit has no eslint-suppressions.json
// (4.2 itself introduces it) or no base commit resolves (a shallow clone), an
// empty baseline would fail every suppression, so the suppression comparison
// (a and b) is "establishing": one line says this tree establishes the
// baseline, and it passes. The inline-disable comparison still runs whenever a
// base commit resolves, and (c) and (d) always run. compareRatchet takes
// `base.suppressions: null` for "no base file" (establishing) and `{}` for an
// empty one (an empty baseline).
//
// Per rule the same (4.5a): a rule this tree ratchets that the base's own
// RATCHETED_RULES did not list (read from the base's copy of this file, parsed
// with acorn; `base.rules`) skips (a) and (b) for that rule alone, said on one
// "establishing" line, so a new ban lands with its bulk suppression and is
// ratcheted from the next commit on. With no copy at the base, or no such
// export there (`base.rules: null`), every rule is compared.
//
// compareRatchet is pure and exported, as are the git readers; an import runs
// nothing (isEntry). The probe runs the directive parser and compareRatchet
// over in-memory fixtures (fictional acme-* files), the git readers over a
// two-branch fixture repo (an rv- temp dir, reaped on exit: the HEAD^1 and
// merge-base bases, the scanned set, git's and a manifest's renames, end to
// end), then the ratchet over this checkout, printing the base and the totals
// per rule.
//
// Run: scripts/probe-unit.sh lint-ratchet, or `node scripts/probe-lint-ratchet.mjs`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";
import { check as probeCheck, finish, requireNeeds, tmpDir } from "./probe-lib.mjs";
import { CJS_GLOBS, EXEMPT, FE_GLOBS, ROOT, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

export const RATCHETED_RULES = Object.freeze([
  "complexity",
  "max-lines-per-function",
  "no-console",
  "no-empty",
  "no-restricted-globals",
  "no-restricted-syntax",
  "no-useless-assignment",
  "prefer-const",
  "preserve-caught-error",
]);
export const BLANKET = "*";
export const RATCHETED_KEYS = Object.freeze([...RATCHETED_RULES, BLANKET]);
export const LINT_GLOBS = Object.freeze([...SERVER_GLOBS, ...CJS_GLOBS, ...FE_GLOBS, ...SCRIPT_GLOBS]);
export const SUPPRESSIONS_FILE = "eslint-suppressions.json";
export const PROBE_FILE = "scripts/probe-lint-ratchet.mjs";
export const ALLOW_FILE = "scripts/fixtures/lint-ratchet-allow.json";
export const MOVES_DIR = "scripts/moves";
const UNTIL_ID = /^\d+\.\d+[a-z0-9]*$/;
const ALLOW_KEYS = new Set(["file", "rules", "until", "why"]);

// A hook's or a caller's repo location never redirects these git calls
// (probe-plugin-scaffold's list).
const GIT_LOCATION_ENV = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);

// ---- pure: counts are { file: { rule: n } } ----

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const own = (object, key) => isPlainObject(object) && Object.hasOwn(object, key);
const countOf = (counts, file, rule) => (own(counts, file) && own(counts[file], rule) ? counts[file][rule] : 0);
const pairKey = (file, rule) => `${file}\0${rule}`;

function bump(counts, file, rule, n) {
  if (!own(counts, file)) counts[file] = {};
  counts[file][rule] = countOf(counts, file, rule) + n;
}

// eslint-suppressions.json's shape to counts. A malformed entry is a problem
// (pushed onto `problems`) and counts nothing.
export function suppressionCounts(suppressions, problems = []) {
  const counts = {};
  if (!isPlainObject(suppressions)) {
    problems.push(`${SUPPRESSIONS_FILE} is not an object of files`);
    return counts;
  }
  for (const [file, rules] of Object.entries(suppressions)) {
    if (!isPlainObject(rules)) {
      problems.push(`${SUPPRESSIONS_FILE}: ${file} is not an object of rules`);
      continue;
    }
    for (const [rule, entry] of Object.entries(rules)) {
      const n = isPlainObject(entry) ? entry.count : undefined;
      if (Number.isInteger(n) && n > 0) bump(counts, file, rule, n);
      else problems.push(`${SUPPRESSIONS_FILE}: ${file} ${rule} has no positive integer count`);
    }
  }
  return counts;
}

// { rule: total } over counts.
export function ruleTotals(counts) {
  const totals = {};
  for (const rules of Object.values(counts)) {
    for (const [rule, n] of Object.entries(rules)) totals[rule] = (totals[rule] ?? 0) + n;
  }
  return Object.fromEntries(Object.entries(totals).sort(([a], [b]) => a.localeCompare(b)));
}

// The rules one comment's text disables or reconfigures, or null when it is
// neither: @eslint/plugin-kit's parseDirective (the justification after ` -- `
// cut, a lowercase label first) and parseListConfig (comma-separated,
// optionally quoted names). No name is a blanket disable: [BLANKET]. An
// `eslint` rule config names each rule before a `:` (an option object's keys
// may come along; no ratcheted rule is an option name).
const DIRECTIVE_LABEL = /^([a-z]+(?:-[a-z]+)*)(?:\s|$)/u;
const DISABLE_LABELS = new Set(["eslint-disable", "eslint-disable-line", "eslint-disable-next-line"]);
const CONFIG_RULE_NAME = /(?:^|[,{])\s*["']?([@\w/-]+)["']?\s*:/gu;
export function disableDirectiveRules(commentText) {
  const cut = /\s-{2,}\s/u.exec(commentText);
  const directive = (cut ? commentText.slice(0, cut.index) : commentText).trim();
  const label = DIRECTIVE_LABEL.exec(directive)?.[1];
  if (label === "eslint") return [...new Set([...directive.slice(label.length).matchAll(CONFIG_RULE_NAME)].map((match) => match[1]))];
  if (!DISABLE_LABELS.has(label)) return null;
  const names = directive
    .slice(label.length)
    .split(",")
    .map((name) => name.trim().replace(/^(['"]?)(.*)\1$/su, "$2"))
    .filter(Boolean);
  return names.length ? [...new Set(names)] : [BLANKET];
}

// Every comment's text in `source` (acorn, as ESLint's espree reads it). A
// source acorn cannot parse (ESLint fails it anyway) falls back to a
// string-blind scan, the same at both ends of the comparison.
function commentTexts(source, file) {
  const texts = [];
  try {
    acorn.parse(source, {
      ecmaVersion: "latest",
      sourceType: file.endsWith(".cjs") ? "script" : "module",
      allowHashBang: true,
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      allowImportExportEverywhere: true,
      onComment: (_block, text) => texts.push(text),
    });
    return texts;
  } catch {
    return [...source.matchAll(/\/\*([\s\S]*?)\*\/|\/\/([^\n]*)/g)].map((match) => match[1] ?? match[2]);
  }
}

// { rule: n } of the ratcheted rules (and BLANKET) the disable directives in
// one file's source name; a comment naming two rules counts once for each.
export function countDisables(source, file = "acme.mjs") {
  const counts = {};
  for (const text of commentTexts(source, file)) {
    for (const rule of disableDirectiveRules(text) ?? []) {
      if (RATCHETED_KEYS.includes(rule)) counts[rule] = (counts[rule] ?? 0) + 1;
    }
  }
  return counts;
}

// The allowlist's exempt (file, rule) pairs, and a problem per malformed entry.
export function validateAllow(allow) {
  const exempt = new Set();
  if (!Array.isArray(allow)) return { exempt, problems: [`${ALLOW_FILE} is not an array of {file, rules, until} entries`] };
  const problems = [];
  allow.forEach((entry, index) => {
    const entryProblems = allowEntryProblems(entry);
    if (entryProblems.length) {
      const named = typeof entry?.file === "string" && entry.file ? ` (${entry.file})` : "";
      problems.push(...entryProblems.map((problem) => `${ALLOW_FILE} entry ${index}${named}: ${problem}`));
      return;
    }
    for (const rule of entry.rules) exempt.add(pairKey(entry.file, rule));
  });
  return { exempt, problems };
}

function allowEntryProblems(entry) {
  if (!isPlainObject(entry)) return ["is not an object"];
  const problems = [];
  const unknown = Object.keys(entry).filter((key) => !ALLOW_KEYS.has(key));
  if (unknown.length) problems.push(`unknown key ${unknown.join(", ")} (only file, rules, until, why)`);
  if (typeof entry.file !== "string" || !entry.file) problems.push("file is not a non-empty string");
  if (!Array.isArray(entry.rules) || !entry.rules.length) {
    problems.push("rules is not a non-empty array");
  } else {
    const bad = entry.rules.filter((rule) => !RATCHETED_KEYS.includes(rule));
    if (bad.length) problems.push(`rules names ${bad.map(String).join(", ")}, not a ratcheted rule (${RATCHETED_KEYS.join(", ")})`);
  }
  if (typeof entry.until !== "string" || !UNTIL_ID.test(entry.until)) {
    problems.push(`until ${JSON.stringify(entry.until)} is not an increment id such as 4.10 or 4.16a1`);
  }
  if (entry.why !== undefined && typeof entry.why !== "string") problems.push("why is not a string");
  return problems;
}

// A move manifest's moves (either shape), and a problem per malformed part.
export function parseMoves(manifest, where = MOVES_DIR) {
  const list = Array.isArray(manifest) ? manifest : manifest?.moves;
  if (!Array.isArray(list)) return { moves: [], problems: [`${where} is neither {"moves":[{from,to}]} nor an array of {from,to}`] };
  const moves = [];
  const problems = [];
  list.forEach((move, index) => {
    const ok = isPlainObject(move) && typeof move.from === "string" && move.from && typeof move.to === "string" && move.to;
    if (ok) moves.push({ from: move.from, to: move.to });
    else problems.push(`${where} move ${index} is not {from, to} with two non-empty paths`);
  });
  return { moves, problems };
}

// Follow a rename chain (a → b → c) to its end; a cycle stops where it closes.
export function resolveRename(file, renames) {
  let current = file;
  const seen = new Set([current]);
  while (renames.has(current) && !seen.has(renames.get(current))) {
    current = renames.get(current);
    seen.add(current);
  }
  return current;
}

function remap(counts, renames) {
  const out = {};
  for (const [file, rules] of Object.entries(counts)) {
    const to = resolveRename(file, renames);
    for (const [rule, n] of Object.entries(rules)) bump(out, to, rule, n);
  }
  return out;
}

// The ratcheted rules the base did not ratchet yet (baseRules: its
// RATCHETED_RULES; null when unknown, which establishes none).
export function establishingRules(baseRules) {
  return Array.isArray(baseRules) ? RATCHETED_RULES.filter((rule) => !baseRules.includes(rule)) : [];
}

// (a) and (b) for one kind of debt, the base already keyed by head paths.
function compareCounts(kind, base, head, exempt, establishing) {
  const counted = (file, rule) => RATCHETED_KEYS.includes(rule) && !exempt.has(pairKey(file, rule)) && !establishing.has(rule);
  const totals = { base: {}, head: {} };
  for (const [side, counts] of [["base", base], ["head", head]]) {
    for (const [file, rules] of Object.entries(counts)) {
      for (const [rule, n] of Object.entries(rules)) if (counted(file, rule)) totals[side][rule] = (totals[side][rule] ?? 0) + n;
    }
  }
  const grown = {};
  const perFile = [];
  for (const [file, rules] of Object.entries(head)) {
    for (const [rule, n] of Object.entries(rules)) {
      const was = countOf(base, file, rule);
      if (!counted(file, rule) || n <= was) continue;
      (grown[rule] ??= []).push(`${file} +${n - was}`);
      perFile.push(`${file}: ${kind} for ${rule} rose ${was} → ${n} (fix the code, or add a time-boxed entry to `
        + `${ALLOW_FILE})`);
    }
  }
  const perRule = Object.keys(totals.head)
    .sort()
    .filter((rule) => totals.head[rule] > (totals.base[rule] ?? 0))
    .map((rule) => `${kind} total for ${rule} grew ${totals.base[rule] ?? 0} → ${totals.head[rule]} `
      + `(${(grown[rule] ?? []).join(", ")})`);
  return [...perRule, ...perFile];
}

// (c) and (d): the working tree's suppressions on their own.
function headOnlyViolations(headCounts, existing) {
  const out = [];
  for (const [file, rules] of Object.entries(headCounts)) {
    if (!existing.has(file)) {
      out.push(`${SUPPRESSIONS_FILE}: ${file} (${Object.keys(rules).join(", ")}) no longer exists, and ESLint never `
        + "reports its entry unused: re-key a moved file's entry, or delete it");
    }
    for (const rule of Object.keys(rules)) {
      if (!RATCHETED_RULES.includes(rule)) {
        out.push(`${SUPPRESSIONS_FILE}: ${file} suppresses ${rule}, which is not ratcheted (${RATCHETED_RULES.join(", ")}): `
          + "fix the code, a new rule is never bulk-suppressed");
      }
    }
  }
  return out;
}

// The ratchet. base.suppressions: ESLint's suppressions object at the base, or
// null (or omitted) when the base has no file, which skips the suppression
// comparison (establishing). base.disables: counts at the base, or null when no
// base commit resolved, which skips the inline one. base.rules: the base's
// RATCHETED_RULES, or null; a rule missing there is compared by neither. head.suppressions: the
// working tree's object ({} without a file); head.disables: its counts.
// renames: base path → head path (a Map or an object). allow: the parsed
// allowlist. existing: the head paths that exist (a Set or an array).
// Returns the violations, one string each; none is a pass.
export function compareRatchet({ base = {}, head = {}, renames = {}, allow = [], existing = [] } = {}) {
  const violations = [];
  const { exempt, problems } = validateAllow(allow);
  violations.push(...problems);
  const headSuppressions = suppressionCounts(head.suppressions ?? {}, violations);
  violations.push(...headOnlyViolations(headSuppressions, new Set(existing)));
  const moves = renames instanceof Map ? renames : new Map(Object.entries(renames ?? {}));
  const establishing = new Set(establishingRules(base.rules ?? null));
  if (base.suppressions != null) {
    const baseSuppressions = remap(suppressionCounts(base.suppressions), moves);
    violations.push(...compareCounts("suppressions", baseSuppressions, headSuppressions, exempt, establishing));
  }
  if (base.disables != null) {
    violations.push(...compareCounts("inline disables", remap(base.disables, moves), head.disables ?? {}, exempt, establishing));
  }
  return violations;
}

// ---- git readers ----

export function gitEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !GIT_LOCATION_ENV.includes(key)));
}

function git(args, { cwd = ROOT, input, encoding = "utf8" } = {}) {
  return execFileSync("git", args, { cwd, input, encoding, env: gitEnv(), maxBuffer: 256 << 20, stdio: ["pipe", "pipe", "pipe"] });
}

// The files a git archive leaves out: export-ignore set on the file or on a
// directory above it (an attribute pattern never recurses into a directory,
// but git archive skips a marked directory whole).
export function exportIgnoredPaths(files, { cwd = ROOT } = {}) {
  if (!files.length) return [];
  const ancestry = (file) => file.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
  const asked = [...new Set(files.flatMap(ancestry))];
  const out = git(["check-attr", "-z", "--stdin", "export-ignore"], { cwd, input: `${asked.join("\0")}\0` }).split("\0");
  const marked = new Set();
  for (let i = 0; i + 2 < out.length; i += 3) if (out[i + 2] === "set") marked.add(out[i]);
  return files.filter((file) => ancestry(file).some((one) => marked.has(one)));
}

function gitOrNull(args, options) {
  try {
    return git(args, options);
  } catch {
    return null; // the ref or path does not resolve
  }
}

// { sha, how } of the base commit, or null when none resolves (a shallow clone
// or a root commit).
export function resolveBase({ cwd = ROOT } = {}) {
  const head = gitOrNull(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd })?.trim();
  if (!head) return null;
  const mergeBase = gitOrNull(["merge-base", "HEAD", "main"], { cwd })?.trim();
  if (mergeBase && mergeBase !== head) return { sha: mergeBase, how: "merge-base HEAD main" };
  // On main's own commit, uncommitted work is measured against HEAD itself.
  if (git(["status", "--porcelain", "--untracked-files=all"], { cwd }).trim()) {
    return { sha: head, how: "HEAD: uncommitted changes on main's commit" };
  }
  const parent = gitOrNull(["rev-parse", "--verify", "--quiet", "HEAD^1^{commit}"], { cwd })?.trim();
  if (!parent) return null;
  return { sha: parent, how: mergeBase ? "HEAD^1: the merge-base with main is HEAD" : "HEAD^1: no merge-base with main" };
}

// The base's eslint-suppressions.json, parsed, or null when it has none.
export function readBaseSuppressions(sha, { cwd = ROOT } = {}) {
  if (gitOrNull(["cat-file", "-e", `${sha}:${SUPPRESSIONS_FILE}`], { cwd }) === null) return null;
  return JSON.parse(git(["show", `${sha}:${SUPPRESSIONS_FILE}`], { cwd }));
}

// The string list a source's `export const RATCHETED_RULES = Object.freeze([...])`
// (or a bare array) holds, or null when it has none or anything but string
// literals.
export function ratchetedRulesIn(source) {
  let program;
  try {
    program = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" });
  } catch {
    return null;
  }
  for (const node of program.body) {
    if (node.type !== "ExportNamedDeclaration" || node.declaration?.type !== "VariableDeclaration") continue;
    const found = node.declaration.declarations.find((declaration) => declaration.id?.name === "RATCHETED_RULES");
    if (!found) continue;
    const list = found.init?.type === "CallExpression" ? found.init.arguments[0] : found.init;
    if (list?.type !== "ArrayExpression") return null;
    const rules = list.elements.map((element) => (element?.type === "Literal" && typeof element.value === "string" ? element.value : null));
    return rules.includes(null) ? null : rules;
  }
  return null;
}

// The base's RATCHETED_RULES (its copy of this file), or null.
export function readBaseRatchetedRules(sha, { cwd = ROOT } = {}) {
  const source = gitOrNull(["show", `${sha}:${PROBE_FILE}`], { cwd });
  return source === null ? null : ratchetedRulesIn(source);
}

// The working tree's eslint-suppressions.json, parsed, or null when it has none.
export function readHeadSuppressions({ cwd = ROOT } = {}) {
  let text;
  try {
    text = fs.readFileSync(path.join(cwd, SUPPRESSIONS_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse(text);
}

// A file whose inline disables count: covered by the lint globs (a fixture
// .mjs is linted too), never EXEMPT.
export const scannedForDisables = (file) => !EXEMPT.includes(file);

function addDisables(counts, file, source) {
  for (const [rule, n] of Object.entries(countDisables(source, file))) bump(counts, file, rule, n);
}

// Inline-disable counts in the working tree (listFiles over the lint globs).
export function countHeadDisables({ cwd = ROOT } = {}) {
  const counts = {};
  for (const file of listFiles(LINT_GLOBS, { cwd }).filter(scannedForDisables)) {
    const source = fs.readFileSync(path.join(cwd, file), "utf8");
    if (source.includes("eslint")) addDisables(counts, file, source);
  }
  return counts;
}

// The base's lint-glob files that mention eslint at all (git grep
// takes the same `:(glob)` pathspecs listFiles does), then their blobs in one
// `git cat-file --batch`.
export function countBaseDisables(sha, { cwd = ROOT } = {}) {
  const pathspecs = LINT_GLOBS.map((glob) => `:(glob)${glob}`);
  let listed;
  try {
    listed = git(["grep", "-l", "-z", "-F", "eslint", sha, "--", ...pathspecs], { cwd });
  } catch (error) {
    if (error.status !== 1) throw error;
    listed = ""; // git grep exits 1 when nothing matches
  }
  const files = listed
    .split("\0")
    .filter(Boolean)
    .map((name) => name.slice(sha.length + 1))
    .filter(scannedForDisables);
  const counts = {};
  if (!files.length) return counts;
  const blobs = readBlobs(files.map((file) => `${sha}:${file}`), { cwd });
  files.forEach((file, index) => {
    if (blobs[index] !== null) addDisables(counts, file, blobs[index]);
  });
  return counts;
}

// `git cat-file --batch` over `objects` (one per line on stdin): each blob's
// text in order, null for a missing one.
export function readBlobs(objects, { cwd = ROOT } = {}) {
  // A Buffer in: with encoding "buffer", a string input would be decoded as that.
  const out = git(["cat-file", "--batch"], { cwd, input: Buffer.from(`${objects.join("\n")}\n`), encoding: "buffer" });
  const blobs = [];
  let at = 0;
  while (at < out.length && blobs.length < objects.length) {
    const eol = out.indexOf(10, at);
    if (eol < 0) break;
    const header = out.subarray(at, eol).toString("utf8");
    at = eol + 1;
    if (header.endsWith(" missing")) {
      blobs.push(null);
      continue;
    }
    const size = Number(header.split(" ")[2]);
    blobs.push(out.subarray(at, at + size).toString("utf8"));
    at += size + 1;
  }
  return blobs;
}

// The renames git sees between the base and the working tree.
export function gitRenames(sha, { cwd = ROOT } = {}) {
  const tokens = git(["diff", "--find-renames", "--name-status", "-z", sha], { cwd }).split("\0");
  const renames = new Map();
  let at = 0;
  while (at < tokens.length && tokens[at]) {
    const status = tokens[at];
    if (status.startsWith("R")) renames.set(tokens[at + 1], tokens[at + 2]);
    at += /^[RC]/.test(status) ? 3 : 2;
  }
  return renames;
}

// Every scripts/moves/*.json manifest's moves, in name order.
export function readMoveManifests({ cwd = ROOT } = {}) {
  let names;
  try {
    names = fs.readdirSync(path.join(cwd, MOVES_DIR)).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if (error.code === "ENOENT") return { moves: [], problems: [] };
    throw error;
  }
  const moves = [];
  const problems = [];
  for (const name of names) {
    const where = `${MOVES_DIR}/${name}`;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(cwd, where), "utf8"));
    } catch (error) {
      problems.push(`${where} is not JSON: ${error.message}`);
      continue;
    }
    const parsed = parseMoves(manifest, where);
    moves.push(...parsed.moves);
    problems.push(...parsed.problems);
  }
  return { moves, problems };
}

// git's renames, then the manifests' moves whose source is gone from the tree.
export function collectRenames(sha, { cwd = ROOT } = {}) {
  const renames = sha ? gitRenames(sha, { cwd }) : new Map();
  const { moves, problems } = readMoveManifests({ cwd });
  for (const { from, to } of moves) {
    if (!fs.existsSync(path.join(cwd, from))) renames.set(from, to);
  }
  return { renames, problems };
}

// The parsed allowlist ([] without the file), or a problem.
export function readAllow({ cwd = ROOT } = {}) {
  let text;
  try {
    text = fs.readFileSync(path.join(cwd, ALLOW_FILE), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { allow: [], problems: [] };
    throw error;
  }
  try {
    return { allow: JSON.parse(text), problems: [] };
  } catch (error) {
    return { allow: [], problems: [`${ALLOW_FILE} is not JSON: ${error.message}`] };
  }
}

// ---- the probe ----

// The detail prints only with a failure.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);

// One fixture through compareRatchet: a fail must name every part of
// `mentions` (the file and the rule) in one violation.
function expectCase(name, input, { fail, mentions = [] }) {
  const violations = compareRatchet(input);
  const named = !fail || violations.some((violation) => mentions.every((part) => violation.includes(part)));
  const detail = `${violations.length ? violations.join(" | ") : "no violations"}${fail ? ` (wanted one naming ${mentions.join(" and ")})` : ""}`;
  check(`fixture: ${name}`, violations.length > 0 === fail && named, detail);
}

const sup = (file, rule, count) => ({ [file]: { [rule]: { count } } });

function suppressionCases() {
  const grow = "acme-grow.js";
  const grown = (was, now) => ({
    base: { suppressions: sup(grow, "complexity", was) },
    head: { suppressions: sup(grow, "complexity", now) },
    existing: [grow],
  });
  expectCase("a grown suppression fails", grown(1, 2), { fail: true, mentions: [grow, "complexity"] });
  expectCase("a shrunk suppression passes", grown(3, 1), { fail: false });
  const [from, to] = ["acme-old.js", "src/acme/acme-new.js"];
  const moved = {
    base: { suppressions: sup(from, "max-lines-per-function", 2), disables: { [from]: { "no-console": 1 } } },
    head: { suppressions: sup(to, "max-lines-per-function", 2), disables: { [to]: { "no-console": 1 } } },
    existing: [to],
  };
  expectCase("a rename carries suppressions and disables over", { ...moved, renames: { [from]: to } }, { fail: false });
  expectCase("the same move without the renames map fails", moved, { fail: true, mentions: [to, "max-lines-per-function"] });
  const chain = new Map([[from, "acme-mid.js"], ["acme-mid.js", to]]);
  expectCase("a move chain (a → b → c) resolves", { ...moved, renames: chain }, { fail: false });
  const fresh = { head: { suppressions: sup("acme-fresh.js", "no-console", 1) }, existing: ["acme-fresh.js"] };
  const freshFail = { fail: true, mentions: ["acme-fresh.js", "no-console"] };
  expectCase("an empty base file ({}) is an empty baseline", { ...fresh, base: { suppressions: {} } }, freshFail);
  expectCase("no base file (null) establishes the baseline", { ...fresh, base: { suppressions: null } }, { fail: false });
  const newRule = { head: { suppressions: sup("acme-new-rule.js", "no-unused-vars", 1) }, existing: ["acme-new-rule.js"] };
  expectCase("a non-ratcheted rule suppressed fails, even while establishing", { ...newRule, base: { suppressions: null } }, {
    fail: true, mentions: ["acme-new-rule.js", "no-unused-vars"],
  });
  const banned = { head: { suppressions: sup("acme-ban.js", "no-restricted-globals", 3) }, existing: ["acme-ban.js"] };
  const bannedFail = { fail: true, mentions: ["acme-ban.js", "no-restricted-globals"] };
  const before = RATCHETED_RULES.filter((rule) => rule !== "no-restricted-globals");
  expectCase("a rule the base did not ratchet establishes its own baseline", {
    ...banned, base: { suppressions: {}, disables: {}, rules: before },
  }, { fail: false });
  expectCase("... while a rule the base did ratchet still may not grow", {
    head: { suppressions: { ...banned.head.suppressions, ...sup("acme-grow.js", "complexity", 1) } },
    existing: ["acme-ban.js", "acme-grow.js"], base: { suppressions: {}, rules: before },
  }, { fail: true, mentions: ["acme-grow.js", "complexity"] });
  expectCase("the same rule ratcheted at the base fails when it grows", {
    ...banned, base: { suppressions: {}, rules: [...RATCHETED_RULES] },
  }, bannedFail);
  expectCase("an unknown base list (null) compares every rule", { ...banned, base: { suppressions: {}, rules: null } }, bannedFail);
  // The HTML sink ban (4.31c): ratcheted per file like the others.
  const SINK = "no-restricted-syntax";
  const sinkCase = (was, now) => ({ base: { suppressions: sup("acme-sink.js", SINK, was), rules: [...RATCHETED_RULES] },
    head: { suppressions: sup("acme-sink.js", SINK, now) }, existing: ["acme-sink.js"] });
  expectCase("an HTML sink suppression that grows fails (4.31c)", sinkCase(2, 3), { fail: true, mentions: ["acme-sink.js", SINK] });
  expectCase("an HTML sink moved to a template shrinks its suppression", sinkCase(3, 1), { fail: false });
  expectCase("the HTML sink ban establishes where its base did not ratchet it", {
    head: { suppressions: sup("acme-sink.js", SINK, 3) }, existing: ["acme-sink.js"],
    base: { suppressions: {}, disables: {}, rules: RATCHETED_RULES.filter((rule) => rule !== SINK) },
  }, { fail: false });
  expectCase("a sink split out of a file into a new one fails per file", {
    base: { suppressions: sup("acme-wake.js", SINK, 2), rules: [...RATCHETED_RULES] },
    head: { suppressions: { ...sup("acme-wake.js", SINK, 1), ...sup("acme-wake/acme-list.js", SINK, 1) } },
    existing: ["acme-wake.js", "acme-wake/acme-list.js"],
  }, { fail: true, mentions: ["acme-wake/acme-list.js", SINK] });
  const gone = sup("acme-gone.js", "prefer-const", 1);
  expectCase("a stale file's entry fails", { base: { suppressions: gone }, head: { suppressions: gone }, existing: [] }, {
    fail: true, mentions: ["acme-gone.js", "prefer-const"],
  });
  const badCount = { "acme-bad.js": { "no-empty": { count: "two" } } };
  expectCase("a malformed head count fails", { head: { suppressions: badCount }, existing: ["acme-bad.js"] }, {
    fail: true, mentions: ["acme-bad.js", "no-empty"],
  });
}

function disableCases() {
  expectCase("a new inline disable fails, even while suppressions establish", {
    base: { suppressions: null, disables: {} },
    head: { disables: { "acme-quiet.js": { "no-console": 1 } } },
  }, { fail: true, mentions: ["acme-quiet.js", "no-console"] });
  expectCase("a blanket disable fails as \"*\"", {
    base: { disables: {} },
    head: { disables: { "acme-blanket.js": countDisables("/* eslint-disable */\nexport const x = 1;\n") } },
  }, { fail: true, mentions: ["acme-blanket.js", "for * rose"] });
  expectCase("an inline disable moved between files fails per file", {
    base: { disables: { "acme-a.js": { "prefer-const": 1 } } },
    head: { disables: { "acme-b.js": { "prefer-const": 1 } } },
  }, { fail: true, mentions: ["acme-b.js", "prefer-const"] });
  expectCase("a new inline rule config of a ratcheted rule fails", {
    base: { disables: {} },
    head: { disables: { "acme-loose.js": countDisables("/* eslint complexity: [\"error\", 99] */\nexport const z = 1;\n") } },
  }, { fail: true, mentions: ["acme-loose.js", "complexity"] });
  expectCase("an inline disable of a rule outside the ratchet passes", {
    base: { disables: {} },
    head: { disables: { "acme-other.js": countDisables("// eslint-disable-next-line no-unused-vars\nconst y = 1;\n") } },
  }, { fail: false });
  expectCase("a new inline disable of the HTML sink ban fails (4.31c)", {
    base: { disables: {}, rules: [...RATCHETED_RULES] },
    head: { disables: { "acme-sink.js": countDisables("// eslint-disable-next-line no-restricted-syntax -- a fixture\nel.innerHTML = s;\n") } },
  }, { fail: true, mentions: ["acme-sink.js", "no-restricted-syntax"] });
  expectCase("no base commit skips the inline comparison", {
    base: { suppressions: null, disables: null },
    head: { disables: { "acme-quiet.js": { "no-console": 1 } } },
  }, { fail: false });
}

function allowCases() {
  const file = "acme-allowed.js";
  const grown = { base: { suppressions: sup(file, "complexity", 1) }, head: { suppressions: sup(file, "complexity", 3) }, existing: [file] };
  expectCase("an allowlisted entry passes", { ...grown, allow: [{ file, rules: ["complexity"], until: "4.10" }] }, { fail: false });
  expectCase("an allowlist entry covers only its rules", {
    ...grown,
    head: { suppressions: { [file]: { complexity: { count: 3 }, "no-empty": { count: 1 } } } },
    allow: [{ file, rules: ["complexity"], until: "4.10", why: "a fixture" }],
  }, { fail: true, mentions: [file, "no-empty"] });
  expectCase("an allowlisted blanket disable passes", {
    base: { disables: {} },
    head: { disables: { [file]: { "*": 1 } } },
    allow: [{ file, rules: ["*"], until: "4.16a1" }],
  }, { fail: false });
  const malformed = [
    ["not an array", { file, rules: ["complexity"], until: "4.10" }, "is not an array"],
    ["an empty file", [{ file: "", rules: ["complexity"], until: "4.10" }], "file is not a non-empty string"],
    ["no rules", [{ file, rules: [], until: "4.10" }], "rules is not a non-empty array"],
    ["a rule outside the ratchet", [{ file, rules: ["no-unused-vars"], until: "4.10" }], "no-unused-vars"],
    ["an until that is no increment", [{ file, rules: ["complexity"], until: "soon" }], "until \"soon\""],
    ["an unknown key", [{ file, rules: ["complexity"], until: "4.10", expires: "4.11" }], "expires"],
    ["an entry that is no object", ["acme-allowed.js"], "is not an object"],
  ];
  for (const [label, allow, part] of malformed) {
    expectCase(`a malformed allowlist (${label}) fails`, { ...grown, allow }, { fail: true, mentions: [ALLOW_FILE, part] });
  }
}

function parserCases() {
  const cjs = "#!/usr/bin/env node\n// eslint-disable-next-line no-empty\nreturn;\n";
  const rows = [
    ["a next-line disable with a justification", "// eslint-disable-next-line no-console -- a fixture\nconsole.log(1);", { "no-console": 1 }],
    ["a same-line disable naming two rules", "let a = 1; // eslint-disable-line prefer-const, no-empty\n", { "prefer-const": 1, "no-empty": 1 }],
    ["a block disable", "/* eslint-disable complexity */\n", { complexity: 1 }],
    ["a block next-line disable naming no rule", "/* eslint-disable-next-line */\nf();", { "*": 1 }],
    ["a line disable naming no rule", "f(); // eslint-disable-line\n", { "*": 1 }],
    ["a // eslint-disable (inert in ESLint, counted)", "// eslint-disable no-console\n", { "no-console": 1 }],
    ["a quoted rule name", "// eslint-disable-next-line \"no-console\"\nf();", { "no-console": 1 }],
    ["a CommonJS file with a hashbang and a top-level return", cjs, { "no-empty": 1 }, "acme.cjs"],
    ["an unparseable source (the string-blind fallback)", "let = = ;\n// eslint-disable-next-line no-empty\n", { "no-empty": 1 }],
    ["a rule outside the ratchet", "// eslint-disable-next-line no-unused-vars\nconst b = 1;", {}],
    ["an enable directive", "/* eslint-enable no-console */\n", {}],
    ["a JSDoc block", "/** eslint-disable */\nf();", {}],
    ["a directive inside a string", "const s = \"// eslint-disable-next-line no-console\";\n", {}],
    ["a directive inside a regex literal", "const r = /\\/\\/ eslint-disable-line no-console/;\n", {}],
    ["a comment that only mentions it", "// see eslint-disable-next-line no-console in the docs\n", {}],
    ["an inline rule config switching a rule off", "/* eslint complexity: \"off\", no-undef: 0 */\n", { complexity: 1 }],
    ["an inline rule config raising a threshold", "/* eslint max-lines-per-function: [\"error\", { max: 999 }] */\n", { "max-lines-per-function": 1 }],
    ["an inline rule config of a rule outside the ratchet", "/* eslint no-undef: \"off\" */\n", {}],
    ["a next-line disable of the HTML sink ban", "// eslint-disable-next-line no-restricted-syntax -- why\nel.innerHTML = s;\n", { "no-restricted-syntax": 1 }],
    ["an inline rule config switching the HTML sink ban off", "/* eslint no-restricted-syntax: \"off\" */\n", { "no-restricted-syntax": 1 }],
  ];
  for (const [label, source, want, file = "acme.mjs"] of rows) {
    const got = countDisables(source, file);
    check(`parser: ${label}`, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
  const lists = [
    ["a frozen list", "export const RATCHETED_RULES = Object.freeze([\"complexity\", \"no-empty\"]);\n", ["complexity", "no-empty"]],
    ["a bare list", "export const OTHER = 1, RATCHETED_RULES = [\"no-console\"];\n", ["no-console"]],
    ["no such export", "const RATCHETED_RULES = [\"complexity\"];\n", null],
    ["an element that is not a string literal", "export const RATCHETED_RULES = [\"complexity\", RULE];\n", null],
    ["a source that does not parse", "export const RATCHETED_RULES = [\n", null],
  ];
  for (const [label, source, want] of lists) {
    const got = ratchetedRulesIn(source);
    check(`base rules: ${label}`, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);
  }
  check("base rules: this file's own list reads back", JSON.stringify(ratchetedRulesIn(fs.readFileSync(fileURLToPath(import.meta.url), "utf8")))
    === JSON.stringify(RATCHETED_RULES));
}

function moveCases() {
  const move = { from: "acme-a.js", to: "src/acme/acme-a.js" };
  const both = [parseMoves({ moves: [move] }), parseMoves([move])];
  const parsed = both.every((one) => !one.problems.length && one.moves[0]?.to === move.to);
  check("moves: {\"moves\":[…]} and a bare array both parse", parsed, JSON.stringify(both));
  const bad = [parseMoves({ moves: "acme-a.js" }), parseMoves([{ from: "acme-a.js" }]), parseMoves("acme")];
  check("moves: a malformed manifest is a problem", bad.every((one) => one.problems.length === 1), JSON.stringify(bad));
  const cycle = new Map([["acme-a.js", "acme-b.js"], ["acme-b.js", "acme-a.js"]]);
  check("moves: a rename cycle stops", resolveRename("acme-a.js", cycle) === "acme-b.js");
}

// ---- the git readers over a fixture repo (an rv- temp dir, reaped) ----

// The fixture's own commits: no global or system config (a signing or hook
// setting), a fictional identity.
const fixtureEnv = () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });
function fixtureGit(cwd, args) {
  const identity = ["-c", "user.name=Acme Dev", "-c", "user.email=dev@acme.test", "-c", "commit.gpgsign=false"];
  const options = { cwd, env: fixtureEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  return execFileSync("git", [...identity, ...args], options);
}
function writeTree(cwd, files) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  }
}

// main: a first commit, then one with eslint-suppressions.json and a counted
// disable beside three that never count (a fixture, EXEMPT, outside the globs).
function makeFixtureRepo() {
  const cwd = tmpDir("lint-ratchet", { reap: true });
  fixtureGit(cwd, ["init", "-q", "-b", "main"]);
  writeTree(cwd, { "src/acme/acme-keep.js": "export const keep = 1;\n" });
  fixtureGit(cwd, ["add", "-A"]);
  fixtureGit(cwd, ["commit", "-q", "-m", "acme: first"]);
  writeTree(cwd, {
    "acme-old.js": "export function f() {\n  // eslint-disable-next-line no-console\n  console.log(1);\n}\n",
    "scripts/fixtures/acme-fixture.js": "/* eslint-disable */\n",
    "eslint.config.js": "/* eslint-disable */\nexport default [];\n",
    "acme-notes.txt": "// eslint-disable-next-line no-console\n",
    [SUPPRESSIONS_FILE]: `${JSON.stringify({ "acme-old.js": { complexity: { count: 1 } } })}\n`,
  });
  fixtureGit(cwd, ["add", "-A"]);
  fixtureGit(cwd, ["commit", "-q", "-m", "acme: suppressions"]);
  return cwd;
}

function gitFixtureCases() {
  const cwd = makeFixtureRepo();
  const first = fixtureGit(cwd, ["rev-parse", "HEAD^1"]).trim();
  const onMain = resolveBase({ cwd });
  check("git: on main the base is HEAD^1", onMain?.sha === first && onMain.how.startsWith("HEAD^1"), JSON.stringify(onMain));
  check("git: a base without the file reads null (establishing)", readBaseSuppressions(first, { cwd }) === null);
  const second = fixtureGit(cwd, ["rev-parse", "HEAD"]).trim();
  // Still on main's commit with uncommitted work (a fresh worktree): HEAD.
  writeTree(cwd, { "acme-wip.js": "export const wip = 1;\n" });
  const dirty = resolveBase({ cwd });
  fs.rmSync(path.join(cwd, "acme-wip.js"));
  check("git: uncommitted work on main's commit is measured against HEAD", dirty?.sha === second && dirty.how.startsWith("HEAD:"),
    JSON.stringify(dirty));
  // A branch: the file moves (its key re-keyed), a blanket disable arrives.
  fixtureGit(cwd, ["switch", "-q", "-c", "wt/acme"]);
  fixtureGit(cwd, ["mv", "acme-old.js", "src/acme/acme-new.js"]);
  writeTree(cwd, {
    [SUPPRESSIONS_FILE]: `${JSON.stringify({ "src/acme/acme-new.js": { complexity: { count: 1 } } })}\n`,
    "public/acme-ui.js": "/* eslint-disable */\nexport const ui = 1;\n",
  });
  fixtureGit(cwd, ["add", "-A"]);
  fixtureGit(cwd, ["commit", "-q", "-m", "acme: move"]);
  const base = resolveBase({ cwd });
  const merged = base?.sha === second && base.how === "merge-base HEAD main";
  check("git: on a branch the base is the merge-base with main", merged, JSON.stringify(base));
  const baseDisables = countBaseDisables(second, { cwd });
  const headDisables = countHeadDisables({ cwd });
  const wantBase = { "acme-old.js": { "no-console": 1 } };
  const wantHead = { "public/acme-ui.js": { "*": 1 }, "src/acme/acme-new.js": { "no-console": 1 } };
  const same = (got, want) => JSON.stringify(got) === JSON.stringify(want);
  check("git: base disables skip EXEMPT and files outside the globs (a fixture .js)", same(baseDisables, wantBase), JSON.stringify(baseDisables));
  check("git: head disables likewise", same(headDisables, wantHead), JSON.stringify(headDisables));
  // Moves: a manifest's move applies only while its source is gone.
  const manifest = [{ from: "acme-gone.js", to: "src/acme/acme-here.js" }, { from: "src/acme/acme-keep.js", to: "src/acme/acme-elsewhere.js" }];
  writeTree(cwd, { [`${MOVES_DIR}/acme.json`]: `${JSON.stringify(manifest)}\n` });
  const { renames, problems } = collectRenames(second, { cwd });
  const wantRenames = [["acme-old.js", "src/acme/acme-new.js"], ["acme-gone.js", "src/acme/acme-here.js"]];
  const renamed = same([...renames], wantRenames) && !problems.length;
  check("git: renames come from git and the manifests", renamed, JSON.stringify({ renames: [...renames], problems }));
  writeTree(cwd, { [`${MOVES_DIR}/acme-bad.json`]: "{\"moves\": 1}\n" });
  check("git: a malformed manifest is a problem", collectRenames(second, { cwd }).problems.length === 1);
  const violations = compareRatchet({
    base: { suppressions: readBaseSuppressions(second, { cwd }), disables: baseDisables },
    head: { suppressions: readHeadSuppressions({ cwd }), disables: headDisables },
    renames,
    existing: ["src/acme/acme-new.js"],
  });
  // The total and the file, each naming both.
  const blanket = (violation) => violation.includes("public/acme-ui.js") && violation.includes("for * ");
  const onlyBlanket = violations.length === 2 && violations.every(blanket);
  check("git: end to end, the move carries over and only the blanket disable fails", onlyBlanket, violations.join(" | "));
  writeTree(cwd, { ".gitattributes": "acme-private export-ignore\n" });
  const ignored = exportIgnoredPaths(["acme-private/acme-x.js", "acme-gone.js", "src/acme/acme-new.js"], { cwd });
  check("git: an export-ignored path stands in for an existing one (a published archive)", same(ignored, ["acme-private/acme-x.js"]),
    JSON.stringify(ignored));
}

const formatTotals = (totals) => Object.entries(totals).map(([rule, n]) => `${rule} ${n}`).join(", ") || "none";

// The base SHA and the totals per rule, then the ratchet over this checkout.
function liveCheck(cwd = ROOT) {
  const base = resolveBase({ cwd });
  const short = base ? base.sha.slice(0, 12) : "no base";
  console.log(base ? `  base: ${short} (${base.how})` : "  base: none resolves (a shallow clone or a root commit)");
  const headSuppressions = readHeadSuppressions({ cwd });
  const baseSuppressions = base ? readBaseSuppressions(base.sha, { cwd }) : null;
  const headDisables = countHeadDisables({ cwd });
  const baseDisables = base ? countBaseDisables(base.sha, { cwd }) : null;
  const baseRules = base ? readBaseRatchetedRules(base.sha, { cwd }) : null;
  const { renames, problems: moveProblems } = collectRenames(base?.sha, { cwd });
  const { allow, problems: allowProblems } = readAllow({ cwd });
  const keyed = Object.keys(headSuppressions ?? {});
  const existing = [...keyed.filter((file) => fs.existsSync(path.join(cwd, file))), ...exportIgnoredPaths(keyed, { cwd })];
  const headCounts = suppressionCounts(headSuppressions ?? {});
  const headLine = `${formatTotals(ruleTotals(headCounts))} (${Object.keys(headCounts).length} files)`;
  console.log(`  suppressions at HEAD: ${headSuppressions ? headLine : `no ${SUPPRESSIONS_FILE}`}`);
  if (baseSuppressions === null) {
    const why = base ? `${short} has no ${SUPPRESSIONS_FILE}` : "no base commit";
    console.log(`  suppressions: this tree establishes the baseline (${why}); the suppression comparison is skipped`);
  } else {
    console.log(`  suppressions at ${short}: ${formatTotals(ruleTotals(suppressionCounts(baseSuppressions)))}`);
  }
  const baseLine = baseDisables ? `${short} ${formatTotals(ruleTotals(baseDisables))}` : "no base, comparison skipped";
  console.log(`  inline disables: ${baseLine}; HEAD ${formatTotals(ruleTotals(headDisables))}`);
  if (renames.size) console.log(`  renames carried over: ${renames.size}`);
  const fresh = establishingRules(baseRules);
  if (fresh.length) console.log(`  establishing: ${fresh.join(", ")} (not ratcheted at ${short}); compared from the next commit on`);
  const violations = [
    ...moveProblems,
    ...allowProblems,
    ...compareRatchet({
      base: { suppressions: baseSuppressions, disables: baseDisables, rules: baseRules },
      head: { suppressions: headSuppressions ?? {}, disables: headDisables },
      renames,
      allow,
      existing,
    }),
  ];
  check(`live: the ratchet holds against ${short}`, violations.length === 0, `\n      ${violations.join("\n      ")}`);
}

function main() {
  requireNeeds(["git"]);
  // listFiles's git call inherits process.env: no caller's repo location either.
  for (const key of GIT_LOCATION_ENV) delete process.env[key];
  parserCases();
  suppressionCases();
  disableCases();
  allowCases();
  moveCases();
  gitFixtureCases();
  try {
    liveCheck();
  } catch (error) {
    check("live: the ratchet's inputs read", false, error?.stack || String(error));
  }
  finish("probe-lint-ratchet");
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

if (isEntry()) main();
