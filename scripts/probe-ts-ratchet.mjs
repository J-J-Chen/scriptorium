#!/usr/bin/env node
// probe-ts-ratchet.mjs — the type-check ratchet (phase 4 increment 4.4b; its
// gate row is in docs/agents/foundation.md). `npm run typecheck` is `tsc -p
// jsconfig.json` with checkJs off, so it checks exactly the files that carry
// the pragma; this probe keeps that set from shrinking. Pure (git, no server,
// browser, network or tsc): the unit tier.
//
// The pragma: the file's first line is `// @ts-check` (the second after a
// `#!` shebang; a BOM, trailing blanks and a CR are tolerated). TypeScript
// also honours one further down the leading comments; this probe does not,
// so the set has one spelling. And tsc's verdict must still be "checked":
// it reads every ts-check/ts-nocheck directive in the leading comments and
// the LAST wins, so `// @ts-check` then `// @ts-nocheck` is not checked
// (checkJsDirective mirrors tsc's reading). Only files jsconfig.json includes count
// (TS_GLOBS: SERVER_GLOBS + FE_GLOBS, which test/unit/jsconfig.test.mjs pins
// to its `include`); a pragma elsewhere (a scripts/*.mjs) is not type-checked
// and not ratcheted.
//
// The base is probe-lint-ratchet's resolveBase (4.2's rule, imported, not
// copied): `git merge-base HEAD main`; when that is HEAD (on main, or in CI,
// where no local main resolves) or no main resolves, HEAD^1, unless the
// working tree has uncommitted changes on main's commit: then HEAD. The head
// side is the working tree (tracked plus untracked, not ignored). Against it:
//   (a) every file carrying the pragma at the base still carries it. A
//       renamed file is followed to its new path (probe-lint-ratchet's
//       collectRenames: `git diff --find-renames <base>` against the working
//       tree, plus the scripts/moves/*.json manifests, chains resolved) and
//       must carry it there, inside TS_GLOBS. A file gone from the working
//       tree (deleted in the diff, 1.8's doordash-poller.js) is skipped: it is
//       neither a shrink nor a missing base. A rename git does not detect (a
//       rewrite) reads as a delete plus an add.
//   (b) every file ADDED under src/server/core/ or src/server/http/ since the
//       base (in TS_GLOBS, absent from the base tree and no rename's target)
//       carries the pragma. A file moved there keeps its base status, so a
//       faithful move (4.16) needs no type fixes; (a) still holds it if it was
//       checked.
// No base (a shallow clone at depth 1, a root commit, the one-commit published
// tree probe-release-tree builds): probe-lint-ratchet's choice, "establishing"
// — one line says this tree establishes the baseline, (a) and (b) are skipped,
// and the probe passes. A malformed move manifest always fails.
//
// compareTsRatchet and hasPragma are pure and exported, as are the git
// readers; an import runs nothing (isEntry). The probe runs hasPragma and
// compareTsRatchet over in-memory cases, the whole ratchet over fixture git
// repos (rv- temp dirs, reaped on exit; fictional acme-* files), then over
// this checkout, printing the base and the pragma counts.
//
// Run: scripts/probe-unit.sh ts-ratchet, or `node scripts/probe-ts-ratchet.mjs`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check as probeCheck, finish, requireNeeds, tmpDir } from "./probe-lib.mjs";
import { collectRenames, gitEnv, readBlobs, resolveBase, resolveRename } from "./probe-lint-ratchet.mjs";
import { FE_GLOBS, ROOT, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

export const TS_GLOBS = Object.freeze([...SERVER_GLOBS, ...FE_GLOBS]);
export const NEW_FILE_DIRS = Object.freeze(["src/server/core/", "src/server/http/"]);
export const PRAGMA = "// @ts-check";
const PRAGMA_LINE = /^\/\/ @ts-check[ \t]*\r?$/;

// ---- pure ----

// TypeScript's reading of the directive (typescript.js: processCommentPragmas
// over getLeadingCommentRanges(text, 0), extractPragmas, then "the last of
// ts-check or ts-nocheck wins"): the comments before the first token, past a
// shebang; only a `//` comment can hold either directive (a block comment
// never does; nor does a `/// <tag ... />` one), matched by its
// singleLinePragmaRegEx, name case-insensitive. Returns "ts-check",
// "ts-nocheck" or null.
const TS_SINGLE_LINE_PRAGMA = /^\/\/\/?\s*@([^\s:]+)((?:[^\S\r\n]|:).*)?$/m;
const TS_TRIPLE_SLASH_XML = /^\/\/\/\s*<(\S+)\s.*?\/>/m;
const TS_LINE_BREAK = /[\n\r\u2028\u2029]/;
const TS_BLANK = /[\t\v\f \u00A0\u0085\u1680\u2000-\u200B\u202F\u205F\u3000\uFEFF\n\r\u2028\u2029]/;
export function checkJsDirective(source) {
  const text = String(source).replace(/^\uFEFF/, "");
  let pos = text.match(/^#!.*/)?.[0].length ?? 0;
  let last = null;
  while (pos < text.length) {
    if (TS_BLANK.test(text[pos])) {
      pos++;
      continue;
    }
    if (text[pos] !== "/" || (text[pos + 1] !== "/" && text[pos + 1] !== "*")) break; // the first token
    const start = pos;
    if (text[pos + 1] === "*") {
      const end = text.indexOf("*/", pos + 2);
      pos = end === -1 ? text.length : end + 2;
      continue;
    }
    pos += 2;
    while (pos < text.length && !TS_LINE_BREAK.test(text[pos])) pos++;
    const comment = text.slice(start, pos);
    if (TS_TRIPLE_SLASH_XML.test(comment)) continue;
    const name = TS_SINGLE_LINE_PRAGMA.exec(comment)?.[1].toLowerCase();
    if (name === "ts-check" || name === "ts-nocheck") last = name;
  }
  return last;
}

// Does `source` open with the pragma (line 1, or line 2 after a shebang), and
// does tsc still check it (no later @ts-nocheck in its leading comments)?
export function hasPragma(source) {
  const lines = String(source).replace(/^\uFEFF/, "").split("\n", 2);
  const first = lines[0].startsWith("#!") ? (lines[1] ?? "") : lines[0];
  return PRAGMA_LINE.test(first) && checkJsDirective(source) === "ts-check";
}

export const underNewFileDirs = (file) => NEW_FILE_DIRS.some((dir) => file.startsWith(dir));

const asMap = (renames) => (renames instanceof Map ? renames : new Map(Object.entries(renames ?? {})));

// The ratchet over plain lists. `baseChecked`: the base's pragma files;
// `baseFiles`: every base path under NEW_FILE_DIRS; `headFiles`: the working
// tree's TS_GLOBS files; `headChecked`: those carrying the pragma; `renames`:
// base path -> working-tree path (a Map or an object); `exists(file)`: is the
// path in the working tree at all (default: in headFiles). Returns
// { violations, kept, renamed, deleted, added }.
export function compareTsRatchet({ baseChecked = [], baseFiles = [], headFiles = [], headChecked = [], renames = {}, exists } = {}) {
  const moves = asMap(renames);
  const inGlobs = new Set(headFiles);
  const checked = new Set(headChecked);
  const present = exists ?? ((file) => inGlobs.has(file));
  const violations = [];
  const kept = [];
  const renamed = [];
  const deleted = [];
  for (const file of [...new Set(baseChecked)].sort()) {
    const to = resolveRename(file, moves);
    const label = to === file ? file : `${file} (now ${to})`;
    if (checked.has(to)) {
      (to === file ? kept : renamed).push(to);
    } else if (!present(to)) {
      deleted.push(file);
    } else if (!inGlobs.has(to)) {
      violations.push(`${label} carried ${PRAGMA} at the base and is now outside the typecheck's globs (jsconfig.json include)`);
    } else {
      violations.push(`${label} carried ${PRAGMA} at the base and is no longer type-checked: it must open with it, with no later @ts-nocheck in its leading comments`);
    }
  }
  const atBase = new Set(baseFiles);
  const moveTargets = new Set([...moves.keys()].map((from) => resolveRename(from, moves)));
  const added = headFiles.filter((file) => underNewFileDirs(file) && !atBase.has(file) && !moveTargets.has(file)).sort();
  for (const file of added) {
    if (!checked.has(file)) violations.push(`${file} is new under ${NEW_FILE_DIRS.join(" or ")} and must open with ${PRAGMA}`);
  }
  return { violations, kept, renamed, deleted, added };
}

// ---- git readers ----

function git(args, { cwd = ROOT } = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv(), maxBuffer: 256 << 20, stdio: ["pipe", "pipe", "pipe"] });
}

const pathspecs = (globs) => globs.map((glob) => `:(glob)${glob}`);

// The base's TS_GLOBS files that open with the pragma (git grep narrows to the
// files naming it at all, then their blobs in one `git cat-file --batch`).
export function readBaseChecked(sha, { cwd = ROOT } = {}) {
  let listed;
  try {
    listed = git(["grep", "-l", "-z", "-F", "@ts-check", sha, "--", ...pathspecs(TS_GLOBS)], { cwd });
  } catch (error) {
    if (error.status !== 1) throw error;
    listed = ""; // git grep exits 1 when nothing matches
  }
  const files = listed.split("\0").filter(Boolean).map((name) => name.slice(sha.length + 1));
  if (!files.length) return [];
  const blobs = readBlobs(files.map((file) => `${sha}:${file}`), { cwd });
  return files.filter((file, index) => blobs[index] !== null && hasPragma(blobs[index])).sort();
}

// Every path the base tree holds under NEW_FILE_DIRS.
export function readBaseFiles(sha, { cwd = ROOT } = {}) {
  const dirs = NEW_FILE_DIRS.map((dir) => dir.replace(/\/$/, ""));
  return git(["ls-tree", "-r", "-z", "--name-only", sha, "--", ...dirs], { cwd }).split("\0").filter(Boolean);
}

// The working tree's TS_GLOBS files, and those that open with the pragma.
export function readHead({ cwd = ROOT } = {}) {
  const headFiles = listFiles(TS_GLOBS, { cwd });
  const headChecked = headFiles.filter((file) => hasPragma(fs.readFileSync(path.join(cwd, file), "utf8")));
  return { headFiles, headChecked };
}

// The whole ratchet over a checkout: { base, establishing, headFiles,
// headChecked, baseChecked, violations, kept, renamed, deleted, added }.
export function runRatchet({ cwd = ROOT } = {}) {
  const base = resolveBase({ cwd });
  const head = readHead({ cwd });
  const { renames, problems } = collectRenames(base?.sha, { cwd });
  if (!base) {
    return { base, establishing: true, ...head, baseChecked: null, violations: problems, kept: [], renamed: [], deleted: [], added: [] };
  }
  const baseChecked = readBaseChecked(base.sha, { cwd });
  const result = compareTsRatchet({
    baseChecked,
    baseFiles: readBaseFiles(base.sha, { cwd }),
    ...head,
    renames,
    exists: (file) => fs.existsSync(path.join(cwd, file)),
  });
  return { base, establishing: false, ...head, baseChecked, ...result, violations: [...problems, ...result.violations] };
}

// ---- the probe ----

// The detail prints only with a failure.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);

function pragmaCases() {
  const cases = [
    ["the pragma on line 1", "// @ts-check\nexport const a = 1;\n", true],
    ["after a shebang", "#!/usr/bin/env node\n// @ts-check\nimport fs from \"node:fs\";\n", true],
    ["before a header comment", "// @ts-check\n// acme-a.js — the acme leaf.\nexport {};\n", true],
    ["a BOM, a CR and trailing blanks", "\uFEFF// @ts-check  \r\nexport {};\r\n", true],
    ["a one-line file without a newline", "// @ts-check", true],
    ["after code", "export const a = 1;\n// @ts-check\n", false],
    ["after a header comment (tsc would honour it; one spelling here)", "// acme-a.js\n// @ts-check\n", false],
    ["after a blank line", "\n// @ts-check\n", false],
    ["indented", "  // @ts-check\n", false],
    ["a block comment", "/* @ts-check */\n", false],
    ["@ts-nocheck", "// @ts-nocheck\n", false],
    ["a longer word", "// @ts-checked\n", false],
    ["two lines down after a shebang", "#!/usr/bin/env node\n\n// @ts-check\n", false],
    ["an empty file", "", false],
    // tsc lets the last ts-check/ts-nocheck in the leading comments win.
    ["a later @ts-nocheck un-checks it", "// @ts-check\n// @ts-nocheck\nexport {};\n", false],
    ["a @ts-nocheck after a header comment and a blank line, any case", "// @ts-check\n// acme-a.js\n\n//@TS-NOCHECK\nexport {};\n", false],
    ["a /// @ts-nocheck with a reason", "// @ts-check\n/* acme */\n/// @ts-nocheck: acme WIP\nexport {};\n", false],
    ["a @ts-nocheck after a shebang's pragma", "#!/usr/bin/env node\n// @ts-check\n// @ts-nocheck\nexport {};\n", false],
    ["a later @ts-check wins back", "// @ts-check\n// @ts-nocheck\n// @ts-check\nexport {};\n", true],
    ["a @ts-nocheck below code does not count", "// @ts-check\nexport {};\n// @ts-nocheck\n", true],
    ["a @ts-nocheck inside a block comment does not count", "// @ts-check\n/*\n// @ts-nocheck\n*/\nexport {};\n", true],
    ["a block-comment @ts-nocheck does not count", "// @ts-check\n/* @ts-nocheck */\nexport {};\n", true],
    ["a @ts-nocheck after other text does not count", "// @ts-check\n// acme: @ts-nocheck\nexport {};\n", true],
    ["a longer @ts-nocheck word does not count", "// @ts-check\n// @ts-nocheck-later\nexport {};\n", true],
  ];
  for (const [name, source, want] of cases) check(`hasPragma: ${name} -> ${want}`, hasPragma(source) === want, JSON.stringify(source));
}

// One in-memory case: a fail must name every part of `mentions` in one violation.
function expectCase(name, input, { fail, mentions = [] }) {
  const { violations } = compareTsRatchet(input);
  const named = !fail || violations.some((violation) => mentions.every((part) => violation.includes(part)));
  const detail = `${violations.length ? violations.join(" | ") : "no violations"}${fail ? ` (wanted one naming ${mentions.join(" and ")})` : ""}`;
  check(`pure: ${name}`, violations.length > 0 === fail && named, detail);
}

function compareCases() {
  const a = "acme-a.js";
  expectCase("an unchanged checked file passes", { baseChecked: [a], headFiles: [a], headChecked: [a] }, { fail: false });
  expectCase("a lost pragma fails", { baseChecked: [a], headFiles: [a], headChecked: [] }, { fail: true, mentions: [a, "no longer"] });
  const to = "src/acme/acme-b.js";
  expectCase("a rename chain (a -> b -> c) is followed", {
    baseChecked: [a], headFiles: [to], headChecked: [to], renames: new Map([[a, "acme-mid.js"], ["acme-mid.js", to]]),
  }, { fail: false });
  expectCase("a gone file (deleted) is skipped", { baseChecked: [a], headFiles: [], headChecked: [] }, { fail: false });
  expectCase("a file moved outside the typecheck's globs fails", {
    baseChecked: [a], headFiles: [], headChecked: [], renames: { [a]: "scripts/acme-a.mjs" }, exists: () => true,
  }, { fail: true, mentions: [a, "scripts/acme-a.mjs", "outside"] });
  const core = "src/server/core/acme-new.js";
  expectCase("a new core file without the pragma fails", { headFiles: [core] }, { fail: true, mentions: [core] });
  expectCase("a core file at the base is not new", { baseFiles: [core], headFiles: [core] }, { fail: false });
  expectCase("a rename's target is not new", { headFiles: [core], renames: { "acme-old.js": core } }, { fail: false });
}

// ---- fixture repos (rv- temp dirs, reaped) ----

// The fixture's own commits: no global or system config (a signing or hook
// setting), a fictional identity.
const fixtureEnv = () => ({ ...gitEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" });
function fixtureGit(cwd, args) {
  const identity = ["-c", "user.name=Acme Dev", "-c", "user.email=dev@acme.test", "-c", "commit.gpgsign=false"];
  return execFileSync("git", [...identity, ...args], { cwd, env: fixtureEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function writeTree(cwd, files) {
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), text);
  }
}
const gitMv = (cwd, from, to) => {
  fs.mkdirSync(path.dirname(path.join(cwd, to)), { recursive: true });
  fixtureGit(cwd, ["mv", from, to]);
};
const commitAll = (cwd, message) => {
  fixtureGit(cwd, ["add", "-A"]);
  fixtureGit(cwd, ["commit", "-q", "--allow-empty", "-m", message]);
};

// A body long enough that git still pairs a rename after the pragma line goes.
const body = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = ${i};`).join("\n") + "\n";
const checkedFile = (name) => `${PRAGMA}\n${body(name)}`;

// main: commit 1 (an unchecked src/server/core file that predates the
// ratchet), then commit 2 with the checked set (so HEAD^1 resolves).
function makeFixtureRepo() {
  const cwd = tmpDir("ts-ratchet", { reap: true });
  fixtureGit(cwd, ["init", "-q", "-b", "main"]);
  writeTree(cwd, { "README.md": "acme\n", "src/server/core/acme-old.js": body("old") });
  commitAll(cwd, "acme: first");
  writeTree(cwd, {
    "acme-a.js": checkedFile("a"),
    "acme-b.js": checkedFile("b"),
    "acme-c.js": checkedFile("c"),
    "acme-cli.js": `#!/usr/bin/env node\n${checkedFile("cli")}`,
    "acme-plain.js": body("plain"),
    "public/js/acme-ui.js": checkedFile("ui"),
    "scripts/acme-tool.mjs": checkedFile("tool"),
  });
  commitAll(cwd, "acme: checked files");
  return cwd;
}

// A fresh branch off main, `edit(cwd)` applied (committed unless `commit` is
// false), then the whole ratchet.
function onBranch(cwd, name, edit, { commit = true } = {}) {
  fixtureGit(cwd, ["switch", "-q", "-f", "-C", `wt/${name}`, "main"]);
  fixtureGit(cwd, ["clean", "-fdq"]);
  edit(cwd);
  if (commit) commitAll(cwd, `acme: ${name}`);
  return runRatchet({ cwd });
}

function expectRepoCase(cwd, name, edit, { fail, mentions = [], commit = true, also }) {
  const result = onBranch(cwd, name.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), edit, { commit });
  const { violations } = result;
  const named = !fail || violations.some((violation) => mentions.every((part) => violation.includes(part)));
  const extra = also ? also(result) : true;
  const detail = `${violations.length ? violations.join(" | ") : "no violations"}${fail ? ` (wanted one naming ${mentions.join(" and ")})` : ""}`
    + ` base=${result.base?.how ?? "none"} renamed=${result.renamed.join(",")} deleted=${result.deleted.join(",")} added=${result.added.join(",")}`;
  check(`fixture: ${name}`, violations.length > 0 === fail && named && extra, detail);
}

const stripPragma = (cwd, file) => {
  const text = fs.readFileSync(path.join(cwd, file), "utf8");
  fs.writeFileSync(path.join(cwd, file), text.replace(`${PRAGMA}\n`, ""));
};

function fixtureCases() {
  const cwd = makeFixtureRepo();
  const second = fixtureGit(cwd, ["rev-parse", "HEAD"]).trim();
  const onMain = runRatchet({ cwd });
  const wantChecked = ["acme-a.js", "acme-b.js", "acme-c.js", "acme-cli.js", "public/js/acme-ui.js"];
  check("fixture: on main the base is HEAD^1 (before the checked set): nothing to keep, passes",
    onMain.base?.how.startsWith("HEAD^1") && !onMain.violations.length && JSON.stringify(onMain.headChecked) === JSON.stringify(wantChecked),
    JSON.stringify({ base: onMain.base, headChecked: onMain.headChecked, violations: onMain.violations }));
  expectRepoCase(cwd, "an unchanged branch passes against the merge-base", () => {}, {
    fail: false,
    also: (r) => r.base?.sha === second && r.base.how === "merge-base HEAD main" && JSON.stringify(r.baseChecked) === JSON.stringify(wantChecked),
  });
  expectRepoCase(cwd, "a removed pragma fails", (dir) => stripPragma(dir, "acme-a.js"), { fail: true, mentions: ["acme-a.js", "no longer"] });
  expectRepoCase(cwd, "an uncommitted removal fails too (the working tree is the head)", (dir) => stripPragma(dir, "acme-cli.js"), {
    fail: true, mentions: ["acme-cli.js"], commit: false,
  });
  expectRepoCase(cwd, "a later @ts-nocheck un-checks a pragma'd file: fails", (dir) => {
    const file = path.join(dir, "acme-a.js");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(`${PRAGMA}\n`, `${PRAGMA}\n// @ts-nocheck\n`));
  }, { fail: true, mentions: ["acme-a.js", "no longer"], also: (r) => !r.headChecked.includes("acme-a.js") });
  expectRepoCase(cwd, "a pragma moved below code does not count", (dir) => {
    fs.writeFileSync(path.join(dir, "acme-a.js"), `${body("a")}${PRAGMA}\n`);
  }, { fail: true, mentions: ["acme-a.js"] });
  expectRepoCase(cwd, "a renamed checked file that keeps the pragma passes", (dir) => {
    gitMv(dir, "acme-b.js", "src/acme/acme-b.js");
  }, { fail: false, also: (r) => r.renamed.includes("src/acme/acme-b.js") });
  expectRepoCase(cwd, "a renamed checked file without the pragma fails", (dir) => {
    gitMv(dir, "acme-b.js", "src/acme/acme-b.js");
    stripPragma(dir, "src/acme/acme-b.js");
  }, { fail: true, mentions: ["acme-b.js", "now src/acme/acme-b.js"] });
  expectRepoCase(cwd, "a checked file renamed out of the typecheck's globs fails", (dir) => {
    gitMv(dir, "acme-b.js", "scripts/acme-b.mjs");
  }, { fail: true, mentions: ["acme-b.js", "outside"] });
  expectRepoCase(cwd, "a move manifest's rename (a rewrite git cannot pair) must keep the pragma", (dir) => {
    fixtureGit(dir, ["rm", "-q", "acme-c.js"]);
    writeTree(dir, {
      "src/acme/acme-c2.js": "export const rewritten = true;\n",
      "scripts/moves/acme.json": `${JSON.stringify({ moves: [{ from: "acme-c.js", to: "src/acme/acme-c2.js" }] })}\n`,
    });
  }, { fail: true, mentions: ["acme-c.js", "now src/acme/acme-c2.js"] });
  expectRepoCase(cwd, "a deleted checked file passes (neither a shrink nor a missing base)", (dir) => {
    fixtureGit(dir, ["rm", "-q", "acme-c.js"]);
  }, { fail: false, also: (r) => JSON.stringify(r.deleted) === JSON.stringify(["acme-c.js"]) });
  expectRepoCase(cwd, "a new src/server/core file without the pragma fails", (dir) => {
    writeTree(dir, { "src/server/core/acme-new.js": body("fresh") });
  }, { fail: true, mentions: ["src/server/core/acme-new.js", "must open with"] });
  expectRepoCase(cwd, "a new src/server/http file without the pragma fails, untracked too", (dir) => {
    writeTree(dir, { "src/server/http/acme-route.js": body("route") });
  }, { fail: true, mentions: ["src/server/http/acme-route.js"], commit: false });
  expectRepoCase(cwd, "a new src/server/core file with the pragma passes", (dir) => {
    writeTree(dir, { "src/server/core/acme-new.js": checkedFile("fresh") });
  }, { fail: false, also: (r) => r.added.includes("src/server/core/acme-new.js") });
  expectRepoCase(cwd, "a new file elsewhere without the pragma passes", (dir) => {
    writeTree(dir, { "src/acme/acme-other.js": body("other"), "public/js/acme-x.js": body("x"), "src/server/acme-y.js": body("y") });
  }, { fail: false });
  expectRepoCase(cwd, "an unchecked file moved into src/server/core is not new", (dir) => {
    gitMv(dir, "acme-plain.js", "src/server/core/acme-plain.js");
  }, { fail: false });
  expectRepoCase(cwd, "an existing src/server/core file stays exempt", (dir) => {
    fs.appendFileSync(path.join(dir, "src/server/core/acme-old.js"), "export const more = 1;\n");
  }, { fail: false });
  expectRepoCase(cwd, "a pragma outside the typecheck's globs is not ratcheted", (dir) => stripPragma(dir, "scripts/acme-tool.mjs"), {
    fail: false,
  });
  expectRepoCase(cwd, "a malformed move manifest fails", (dir) => {
    writeTree(dir, { "scripts/moves/acme-bad.json": "{\"moves\": 1}\n" });
  }, { fail: true, mentions: ["scripts/moves/acme-bad.json"] });
  // No base: a one-commit repo (the published tree's shape) establishes.
  const lone = tmpDir("ts-ratchet-lone", { reap: true });
  fixtureGit(lone, ["init", "-q", "-b", "main"]);
  writeTree(lone, { "src/server/core/acme-bare.js": body("bare"), "acme-a.js": body("a") });
  commitAll(lone, "acme: the only commit");
  const bare = runRatchet({ cwd: lone });
  check("fixture: no base (one commit) establishes: (a) and (b) skipped, passes",
    bare.base === null && bare.establishing && !bare.violations.length, JSON.stringify({ base: bare.base, violations: bare.violations }));
}

function byArea(files) {
  const area = (file) => {
    if (/^plugins\/[^/]+\/client\//.test(file) || file.startsWith("public/")) return "fe";
    if (file.startsWith("shared/")) return "shared";
    return "server";
  };
  const counts = {};
  for (const file of files) counts[area(file)] = (counts[area(file)] ?? 0) + 1;
  return ["server", "fe", "shared"].map((key) => `${key} ${counts[key] ?? 0}`).join(", ");
}

// The base, the counts, then the ratchet over this checkout.
function liveCheck(cwd = ROOT) {
  const result = runRatchet({ cwd });
  const short = result.base ? result.base.sha.slice(0, 12) : "no base";
  console.log(result.base ? `  base: ${short} (${result.base.how})` : "  base: none resolves (a shallow clone or a root commit)");
  console.log(`  ${PRAGMA}: ${result.headChecked.length} of ${result.headFiles.length} files in the working tree (${byArea(result.headChecked)})`);
  if (result.establishing) {
    console.log("  establishing: no base commit, so this tree establishes the baseline; (a) and (b) are skipped");
  } else {
    console.log(`  at ${short}: ${result.baseChecked.length}; kept ${result.kept.length}, renamed ${result.renamed.length}, deleted ${result.deleted.length}`);
    console.log(`  new under ${NEW_FILE_DIRS.join(", ")}: ${result.added.join(", ") || "none"}`);
  }
  const against = result.base ? `against ${short}` : "(no base: establishing)";
  check(`live: the ratchet holds ${against}`, result.violations.length === 0, `\n      ${result.violations.join("\n      ")}`);
}

function main() {
  requireNeeds(["git"]);
  // listFiles's git call inherits process.env: no caller's repo location either.
  const kept = gitEnv();
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(kept, key)) delete process.env[key];
  pragmaCases();
  compareCases();
  try {
    fixtureCases();
  } catch (error) {
    check("fixture: the fixture repos build and read", false, error?.stack || String(error));
  }
  try {
    liveCheck();
  } catch (error) {
    check("live: the ratchet's inputs read", false, error?.stack || String(error));
  }
  finish("probe-ts-ratchet");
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
