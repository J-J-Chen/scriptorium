// scripts/move-modules.mjs (phase 4 increment 4.15): the move codemod, run as
// its CLI on a fixture tree of fictional acme-* modules (a git repo in an rv-
// temp dir, reaped on exit): specifier rewrites both ways, string paths, docs,
// eslint and source globs, the suppression, allow-file and table re-keys, the
// written scripts/moves manifest, a dry run that writes nothing, the
// fail-on-unrewritten check, a root shim's string paths kept and listed (a
// fixture shim named through main's `shims`), a fixture repo's join left alone,
// and a path embedded in a larger string listed for review without failing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ROOT_SHIMS, main, makeRenamer, parseJs, planMoves, rewriteDocToken, rewriteSpecifiers, rootNamesOf,
} from "../../scripts/move-modules.mjs";
import { parseMoves } from "../../scripts/probe-lint-ratchet.mjs";
import { reapOnExit } from "../../scripts/probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = path.join(ROOT, "scripts", "move-modules.mjs");
// A caller's repo location never redirects the fixture's git calls.
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"]) delete process.env[key];

const lines = (...rows) => `${rows.join("\n")}\n`;
// ESLint's own format: keys sorted, two spaces, no trailing newline.
const suppressions = (data) => JSON.stringify(data, null, 2);

const FIXTURE = {
  "server.js": "export {};\n",
  "acme-shared.js": "export const shared = 1;\n",
  "acme-core.js": lines(
    'import { shared } from "./acme-shared.js";',
    'import { helper } from "./acme-util.js";',
    'import { env } from "./acme-config/env.js";',
    "export const core = () => helper(env) + shared;",
  ),
  "acme-util.js": lines(
    'import { fileURLToPath } from "node:url";',
    "export const helper = (value) => value;",
    'export const here = new URL(".", import.meta.url);',
    "export const self = fileURLToPath(import.meta.url);",
  ),
  "acme-config/env.js": "export const env = 1;\n",
  "acme-config/schema.js": lines(
    'import { env } from "./env.js";',
    'import { shared } from "../acme-shared.js";',
    "export const schema = env + shared;",
  ),
  "acme-app.js": lines(
    'import { core } from "./acme-core.js";',
    'export const schema = await import("./acme-config/schema.js");',
    "export const run = () => core();",
  ),
  "scripts/shims/acme-hook.cjs": lines('const { helper } = require("../../acme-util.js");', "module.exports = helper;"),
  "scripts/probe-acme.mjs": lines(
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { core } from "../acme-core.js";',
    'const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
    'export const utilSource = () => fs.readFileSync(path.join(ROOT, "acme-util.js"), "utf8");',
    'export const envUrl = new URL("../acme-config/env.js", import.meta.url);',
    'export const schemaPath = path.join(ROOT, "acme-config", "schema.js");',
    "export const run = core;",
  ),
  "test/unit/acme.test.mjs": lines('import { core } from "../../acme-core.js";', "export const run = core;"),
  "docs/agents/acme.md": lines(
    "# acme",
    "",
    "`acme-core.js` holds the core and `acme-util.js:2` the helper; `acme-config/**` holds the config.",
    "Run `node acme-core.js --check` to check it, and see [acme-util.js](../../acme-util.js).",
    "",
    "```sh",
    "node acme-core.js",
    "```",
    "",
    "`acme-{core,util}.js` is a pattern, and `acme-shared.js` stays.",
  ),
  "CLAUDE.md": lines("# acme", "", "| `acme-core.js` | the core |"),
  "eslint.config.js": lines(
    'const EXEMPT_LIST = ["acme-util.js"];',
    "export default [",
    '  { files: ["*.js", "acme-config/**/*.js"], rules: {} },',
    '  { files: ["acme-core.js"], ignores: EXEMPT_LIST, rules: {} },',
    "];",
  ),
  "eslint-suppressions.json": suppressions({
    "acme-app.js": { complexity: { count: 1 } },
    "acme-core.js": { "max-lines-per-function": { count: 2 } },
    "public/acme-view.js": { "prefer-const": { count: 1 } },
  }),
  "scripts/fixtures/lint-ratchet-allow.json": '[\n  {"file": "acme-util.js", "rules": ["complexity"], "until": "9.99"}\n]\n',
  "scripts/fixtures/mirror-owners.json": lines(
    "{",
    '  "owners": ["acme-core.js", "acme-app.js"],',
    '  "allowedReads": {',
    '    "acme-util.js": ["= acme.screen;"]',
    "  }",
    "}",
  ),
  "scripts/plugin-layering-allowlist.mjs": 'export const INDEX_IMPORTERS = Object.freeze(["acme-app.js", "acme-core.js"]);\n',
  "scripts/probe-plugin-layering.mjs": 'export const SDK_FILE = "acme-core.js";\n',
  "scripts/source-globs.mjs": lines(
    'export const SERVER_GLOBS = Object.freeze(["*.js", "acme-config/**/*.js"]);',
    'export const SCRIPT_GLOBS = Object.freeze(["src/**/*.mjs", "acme-config/**/*.mjs"]);',
    'export const MODULE_PATHS = Object.freeze({ core: "acme-core.js" });',
  ),
  "package.json": lines(
    "{",
    '  "name": "acme",',
    '  "scripts": {',
    '    "lint:server": "eslint \\"*.js\\" \\"acme-config/**/*.js\\"",',
    '    "lint:scripts": "eslint \\"src/**/*.mjs\\" \\"acme-config/**/*.mjs\\""',
    "  }",
    "}",
  ),
  "scripts/preflight.sh": lines("#!/usr/bin/env bash", 'node "$ROOT_DIR/acme-core.js" --check'),
};
const STALE = { "scripts/probe-acme-stale.mjs": 'export const NAMES = ["acme-util.js"];\n' };
const MANIFEST = {
  increment: "9.99a1",
  moves: [
    { from: "acme-core.js", to: "src/acme/acme-core.js" },
    { from: "acme-util.js", to: "src/acme/acme-util.js" },
    { from: "acme-config", to: "src/acme/config" },
  ],
};

// acme-shim.js plays a permanent root shim (main's `shims`): its string paths
// are kept. probe-acme-shim spawns and reads it, joins under a fixture repo
// (not the checkout) and embeds moved paths in larger strings;
// probe-acme-repo's `repo` is the checkout.
const SHIM_EXTRA = {
  "acme-shim.js": "export const main = () => 0;\n",
  "acme-util.js": `${FIXTURE["acme-util.js"]}export const shimUrl = new URL("./acme-shim.js", import.meta.url);\n`,
  "scripts/probe-acme-shim.mjs": lines(
    'import { spawnSync } from "node:child_process";',
    'import fs from "node:fs";',
    'import os from "node:os";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
    'const repo = path.join(os.tmpdir(), "repo");',
    "export const run = () => spawnSync(process.execPath, [",
    '  path.join(ROOT, "acme-shim.js"), "--check"]);',
    'export const shimSource = () => fs.readFileSync(new URL("../acme-shim.js", import.meta.url), "utf8");',
    'export const fixtureEnv = path.join(repo, "acme-config", "env.js");',
    "export const stub = `// a source written into a copied tree",
    'import { helper } from "./acme-util.js";',
    "export default helper;`;",
    "export const hint = `see ../acme-util.js:2 for ${ROOT}`;",
    'export const usage = "run: node acme-util.js --check";',
  ),
  "scripts/probe-acme-repo.mjs": lines(
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const self = fileURLToPath(import.meta.url);",
    'const repo = path.resolve(path.dirname(self), "..");',
    'export const env = path.join(repo, "acme-config", "env.js");',
  ),
};
const SHIM_MANIFEST = { ...MANIFEST, moves: [...MANIFEST.moves, { from: "acme-shim.js", to: "src/acme/acme-shim-main.js" }] };
const SHIMS = [...ROOT_SHIMS, "acme-shim.js"];

const git = (dir, args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });

// A committed fixture tree in a fresh rv- temp dir, with the manifest under .git
// (outside the work tree).
function makeFixture(extra = {}, moves = MANIFEST) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-move-modules-")));
  reapOnExit(dir);
  after(() => {
    spawnSync("pkill", ["-f", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const [rel, text] of Object.entries({ ...FIXTURE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=probe@example.invalid", "-c", "user.name=probe", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"]);
  const manifest = path.join(dir, ".git", "acme-moves.json");
  fs.writeFileSync(manifest, JSON.stringify(moves));
  return { dir, manifest };
}

// The CLI run in-process (main), so the test can name a fixture shim.
function runMain(dir, args, shims) {
  const out = [];
  const err = [];
  const status = main([...args, "--root", dir], { out: (text) => out.push(text), err: (text) => err.push(text), shims });
  return { status, out: `${out.join("\n")}\n`, err: err.join("\n") };
}

function run(dir, args) {
  const result = spawnSync(process.execPath, [CLI, ...args, "--root", dir], { cwd: dir, encoding: "utf8" });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");

test("a dry run prints every kind and writes nothing", () => {
  const { dir, manifest } = makeFixture();
  const before = Object.fromEntries(Object.keys(FIXTURE).map((rel) => [rel, read(dir, rel)]));
  const { status, out, err } = run(dir, [manifest]);
  assert.equal(status, 0, err);
  for (const header of ["git mv (4)", "import specifier (8)", "string path (5)", "doc path (6)", "eslint glob (7)", "re-key (6)",
    "contract (printed, never rewritten) (1)", "review by hand (3)"]) {
    assert.ok(out.includes(`\n${header}\n`), `${header} in:\n${out}`);
  }
  assert.match(out, /^ {2}acme-config\/env\.js {2}-> src\/acme\/config\/env\.js$/m);
  assert.match(out, /^ {2}scripts\/source-globs\.mjs:2 {2}"acme-config\/\*\*\/\*\.mjs" dropped: "src\/\*\*\/\*\.mjs" covers/m);
  assert.match(out, /^ {2}scripts\/preflight\.sh:2 {2}scripts\/preflight\.sh: acme-core\.js \(moving to src\/acme\/acme-core\.js\)$/m);
  assert.match(out, /^ {2}acme-util\.js:4 {2}computes a path from its own place/m);
  assert.match(out, /^ {2}docs\/agents\/acme\.md:7 {2}a fenced block names acme-core\.js \(not rewritten\)$/m);
  assert.match(out, /^ {2}docs\/agents\/acme\.md:10 {2}`acme-\{core,util\}\.js` is a pattern/m);
  assert.equal(git(dir, ["status", "--porcelain"]), "");
  for (const [rel, text] of Object.entries(before)) assert.equal(read(dir, rel), text, rel);
  assert.equal(fs.existsSync(path.join(dir, "scripts/moves")), false);
});

test("--write moves the files and rewrites every reference", () => {
  const { dir, manifest } = makeFixture();
  const { status, out, err } = run(dir, [manifest, "--write"]);
  assert.equal(status, 0, `${out}\n${err}`);
  assert.match(out, /unrewritten references in scripts, probes and test\/: none/);
  for (const gone of ["acme-core.js", "acme-util.js", "acme-config"]) assert.equal(fs.existsSync(path.join(dir, gone)), false, gone);
  const staged = git(dir, ["diff", "--cached", "--name-status", "-M"]);
  for (const to of ["src/acme/acme-core.js", "src/acme/acme-util.js", "src/acme/config/env.js", "src/acme/config/schema.js"]) {
    assert.match(staged, new RegExp(`^R\\d*\\t\\S+\\t${to.replace(/[.]/g, "\\.")}$`, "m"), to);
  }

  // A moved file's own specifiers, and the specifiers that name a moved file.
  assert.equal(read(dir, "src/acme/acme-core.js"), lines(
    'import { shared } from "../../acme-shared.js";',
    'import { helper } from "./acme-util.js";',
    'import { env } from "./config/env.js";',
    "export const core = () => helper(env) + shared;",
  ));
  assert.equal(read(dir, "src/acme/config/schema.js"), FIXTURE["acme-config/schema.js"].replace('"../acme-shared.js"', '"../../../acme-shared.js"'));
  assert.equal(read(dir, "src/acme/config/env.js"), FIXTURE["acme-config/env.js"]);
  assert.equal(read(dir, "acme-app.js"), lines(
    'import { core } from "./src/acme/acme-core.js";',
    'export const schema = await import("./src/acme/config/schema.js");',
    "export const run = () => core();",
  ));
  assert.equal(read(dir, "scripts/shims/acme-hook.cjs"), FIXTURE["scripts/shims/acme-hook.cjs"].replace("../../acme-util.js", "../../src/acme/acme-util.js"));
  assert.equal(read(dir, "test/unit/acme.test.mjs"), FIXTURE["test/unit/acme.test.mjs"].replace("../../acme-core.js", "../../src/acme/acme-core.js"));

  // String paths: ROOT joins (parts joined into one), new URL both ways.
  assert.equal(read(dir, "scripts/probe-acme.mjs"), lines(
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { core } from "../src/acme/acme-core.js";',
    'const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");',
    'export const utilSource = () => fs.readFileSync(path.join(ROOT, "src/acme/acme-util.js"), "utf8");',
    'export const envUrl = new URL("../src/acme/config/env.js", import.meta.url);',
    'export const schemaPath = path.join(ROOT, "src/acme/config/schema.js");',
    "export const run = core;",
  ));
  assert.equal(read(dir, "src/acme/acme-util.js"), FIXTURE["acme-util.js"].replace('new URL(".", ', 'new URL("../..", '));

  // Docs: inline code and links, never a fenced block or a pattern.
  assert.equal(read(dir, "docs/agents/acme.md"), lines(
    "# acme",
    "",
    "`src/acme/acme-core.js` holds the core and `src/acme/acme-util.js:2` the helper; `src/acme/config/**` holds the config.",
    "Run `node src/acme/acme-core.js --check` to check it, and see [src/acme/acme-util.js](../../src/acme/acme-util.js).",
    "",
    "```sh",
    "node acme-core.js",
    "```",
    "",
    "`acme-{core,util}.js` is a pattern, and `acme-shared.js` stays.",
  ));
  assert.equal(read(dir, "CLAUDE.md"), FIXTURE["CLAUDE.md"].replace("`acme-core.js`", "`src/acme/acme-core.js`"));

  // eslint, source-globs and package.json globs.
  assert.equal(read(dir, "eslint.config.js"), lines(
    'const EXEMPT_LIST = ["src/acme/acme-util.js"];',
    "export default [",
    '  { files: ["*.js", "src/acme/config/**/*.js"], rules: {} },',
    '  { files: ["src/acme/acme-core.js"], ignores: EXEMPT_LIST, rules: {} },',
    "];",
  ));
  // A glob another entry of its list now covers is dropped, not re-written.
  assert.equal(read(dir, "scripts/source-globs.mjs"), lines(
    'export const SERVER_GLOBS = Object.freeze(["*.js", "src/acme/config/**/*.js"]);',
    'export const SCRIPT_GLOBS = Object.freeze(["src/**/*.mjs"]);',
    'export const MODULE_PATHS = Object.freeze({ core: "src/acme/acme-core.js" });',
  ));
  const { scripts } = JSON.parse(read(dir, "package.json"));
  assert.deepEqual(scripts, { "lint:server": 'eslint "*.js" "src/acme/config/**/*.js"', "lint:scripts": 'eslint "src/**/*.mjs"' });
  assert.equal(read(dir, "package.json"), FIXTURE["package.json"].replace("acme-config/**/*.js", "src/acme/config/**/*.js")
    .replace(' \\"acme-config/**/*.mjs\\"', ""));

  // Re-keys: the suppressions re-sorted in ESLint's format, the rest spliced.
  assert.equal(read(dir, "eslint-suppressions.json"), suppressions({
    "acme-app.js": { complexity: { count: 1 } },
    "public/acme-view.js": { "prefer-const": { count: 1 } },
    "src/acme/acme-core.js": { "max-lines-per-function": { count: 2 } },
  }));
  assert.equal(read(dir, "scripts/fixtures/lint-ratchet-allow.json"),
    FIXTURE["scripts/fixtures/lint-ratchet-allow.json"].replace('"acme-util.js"', '"src/acme/acme-util.js"'));
  assert.equal(read(dir, "scripts/fixtures/mirror-owners.json"), FIXTURE["scripts/fixtures/mirror-owners.json"]
    .replace('"acme-core.js"', '"src/acme/acme-core.js"').replace('"acme-util.js"', '"src/acme/acme-util.js"'));
  assert.equal(read(dir, "scripts/plugin-layering-allowlist.mjs"),
    'export const INDEX_IMPORTERS = Object.freeze(["acme-app.js", "src/acme/acme-core.js"]);\n');
  assert.equal(read(dir, "scripts/probe-plugin-layering.mjs"), 'export const SDK_FILE = "src/acme/acme-core.js";\n');

  // Contracts are printed, never rewritten.
  assert.equal(read(dir, "scripts/preflight.sh"), FIXTURE["scripts/preflight.sh"]);

  // The expanded, file-level manifest, in the shape probe-lint-ratchet reads.
  const written = JSON.parse(read(dir, "scripts/moves/9.99a1.json"));
  const { moves, problems } = parseMoves(written);
  assert.deepEqual(problems, []);
  assert.equal(written.increment, "9.99a1");
  assert.deepEqual(moves, [
    { from: "acme-core.js", to: "src/acme/acme-core.js" },
    { from: "acme-util.js", to: "src/acme/acme-util.js" },
    { from: "acme-config/env.js", to: "src/acme/config/env.js" },
    { from: "acme-config/schema.js", to: "src/acme/config/schema.js" },
  ]);
});

test("--write fails on a reference no rule rewrites, naming file:line, and keeps its rewrites", () => {
  const { dir, manifest } = makeFixture(STALE);
  const { status, out, err } = run(dir, [manifest, "--write"]);
  assert.equal(status, 1, out);
  assert.match(err, /FAIL: 1 unrewritten reference/);
  assert.match(err, /^ {2}scripts\/probe-acme-stale\.mjs:1 {2}"acme-util\.js" \(moved to src\/acme\/acme-util\.js\)$/m);
  assert.ok(fs.existsSync(path.join(dir, "src/acme/acme-util.js")));
  assert.match(read(dir, "scripts/probe-acme.mjs"), /"\.\.\/src\/acme\/acme-core\.js"/);
  assert.ok(fs.existsSync(path.join(dir, "scripts/moves/9.99a1.json")));
});

const SHIM_NOTE = "kept — it keeps answering through the shim; re-aim by hand only if the site reads the module's SOURCE";

// The indented rows under the printed line that starts with `header`.
function rowsUnder(out, header) {
  const rows = [];
  let inside = false;
  for (const row of out.split("\n")) {
    if (inside && !row.startsWith("  ")) break;
    if (inside) rows.push(row);
    else inside = row.startsWith(header);
  }
  return rows;
}

test("a root shim's string paths are kept and listed for review; a fixture repo's join is not a root join", () => {
  const { dir, manifest } = makeFixture(SHIM_EXTRA, SHIM_MANIFEST);
  const dry = runMain(dir, [manifest], SHIMS);
  assert.equal(dry.status, 0, dry.err);
  assert.match(dry.out, /^WARNING: acme-shim\.js is a permanent root path .*The string paths naming acme-shim\.js are kept/m);
  // Re-aimed: the checkout-bound `repo` join, and a moved file's own new URL
  // (from its new place, still at the shim). Never: probe-acme-shim's spawn,
  // source read or fixture-repo join.
  assert.deepEqual(rowsUnder(dry.out, "string path ("), [
    '  acme-util.js:3  "." -> "../.."',
    '  acme-util.js:5  "./acme-shim.js" -> "../../acme-shim.js"',
    '  scripts/probe-acme-repo.mjs:5  "acme-config/env.js" -> "src/acme/config/env.js"',
    '  scripts/probe-acme.mjs:6  "acme-util.js" -> "src/acme/acme-util.js"',
    '  scripts/probe-acme.mjs:7  "../acme-config/env.js" -> "../src/acme/config/env.js"',
    '  scripts/probe-acme.mjs:8  "acme-config/schema.js" -> "src/acme/config/schema.js"',
    '  scripts/source-globs.mjs:3  "acme-core.js" -> "src/acme/acme-core.js"',
  ]);
  const shimRows = rowsUnder(dry.out, "review by hand (").filter((row) => row.includes("names root shim"));
  assert.deepEqual(shimRows, ["acme-util.js:5", "scripts/probe-acme-shim.mjs:9", "scripts/probe-acme-shim.mjs:10"]
    .map((at) => `  ${at}  names root shim acme-shim.js (moving to src/acme/acme-shim-main.js): ${SHIM_NOTE}`));

  const { status, out, err } = runMain(dir, [manifest, "--write"], SHIMS);
  assert.equal(status, 0, `${out}\n${err}`);
  assert.equal(err, "");
  assert.equal(read(dir, "scripts/probe-acme-shim.mjs"), SHIM_EXTRA["scripts/probe-acme-shim.mjs"]);
  assert.match(read(dir, "src/acme/acme-util.js"), /new URL\("\.\.\/\.\.\/acme-shim\.js", import\.meta\.url\)/);
  assert.equal(read(dir, "scripts/probe-acme-repo.mjs"), SHIM_EXTRA["scripts/probe-acme-repo.mjs"]
    .replace('"acme-config", "env.js"', '"src/acme/config/env.js"'));
  assert.match(out, /unrewritten references in scripts, probes and test\/: none/);
  // The root-shim literals left in place, and the moved paths embedded in
  // larger strings and templates, listed without failing the run.
  const embedded = (at, token, old) => `  ${at}  "${token}" names ${old} (moved to src/acme/${old}) inside a larger string: check it by hand`;
  assert.deepEqual(rowsUnder(out, "review by hand after the move (5; never fails the run)"), [
    `  scripts/probe-acme-shim.mjs:9  "acme-shim.js" names root shim acme-shim.js (moved to src/acme/acme-shim-main.js): ${SHIM_NOTE}`,
    `  scripts/probe-acme-shim.mjs:10  "../acme-shim.js" names root shim acme-shim.js (moved to src/acme/acme-shim-main.js): ${SHIM_NOTE}`,
    embedded("scripts/probe-acme-shim.mjs:13", "./acme-util.js", "acme-util.js"),
    embedded("scripts/probe-acme-shim.mjs:15", "../acme-util.js", "acme-util.js"),
    embedded("scripts/probe-acme-shim.mjs:16", "acme-util.js", "acme-util.js"),
  ]);
});

test("an invalid manifest moves nothing and names each problem", () => {
  const { dir } = makeFixture();
  const problems = (moves, increment = "9.99a1") => planMoves({ increment, moves }, { root: dir }).problems;
  assert.match(problems([{ from: "acme-gone.js", to: "src/acme-gone.js" }])[0], /acme-gone\.js does not exist/);
  assert.match(problems([{ from: "acme-core.js", to: "acme-app.js" }])[0], /acme-app\.js already exists/);
  assert.match(problems([{ from: "/acme-core.js", to: "src/acme-core.js" }])[0], /not a repo-relative posix path/);
  assert.match(problems([{ from: "acme-core.js", to: "src/../acme-core2.js" }])[0], /not a repo-relative posix path/);
  assert.match(problems([{ from: "acme-core.js", to: "acme-core.js/x.js" }])[0], /acme-core\.js or inside it|is a file/);
  assert.match(problems([{ from: "acme-core.js", to: "src/x.js" }, { from: "acme-util.js", to: "src/x.js" }]).join("\n"), /both move to src\/x\.js/);
  assert.match(problems([{ from: "acme-config", to: "src/c" }, { from: "acme-util.js", to: "acme-config/util.js" }]).join("\n"),
    /lands in acme-config, which another move vacates/);
  assert.match(problems([{ from: "acme-core.js", to: "src/a.js" }], "next")[0], /not an increment id/);
  assert.match(problems([])[0], /non-empty array/);
  fs.writeFileSync(path.join(dir, "acme-loose.js"), "export {};\n");
  assert.match(problems([{ from: "acme-loose.js", to: "src/acme-loose.js" }])[0], /not tracked by git/);
  fs.writeFileSync(path.join(dir, "acme-config", "loose.js"), "export {};\n");
  assert.match(problems([{ from: "acme-config", to: "src/c" }])[0], /holds untracked files \(acme-config\/loose\.js\)/);

  const shim = planMoves({ increment: "9.99a1", moves: [{ from: "server.js", to: "src/server.js" }] }, { root: dir });
  assert.deepEqual(shim.problems, []);
  assert.match(shim.warnings[0], /^WARNING: server\.js is a permanent root path/);

  const bad = spawnSync(process.execPath, [CLI, path.join(dir, "no-such-manifest.json"), "--root", dir], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /nothing moved/);
});

test("the rewriters keep an extensionless specifier's form and leave URL and bare specifiers alone", () => {
  const renamer = makeRenamer({ moves: [{ from: "acme-util.js", to: "src/acme/acme-util.js" }] });
  const source = lines(
    'const util = require("./acme-util");',
    "import page from '/js/acme-util.js';",
    'import acme from "acme-util";',
    "export { util, page, acme };",
  );
  const { source: out, changes } = rewriteSpecifiers(source, "acme-tool.cjs", renamer);
  assert.equal(out, source.replace('"./acme-util"', '"./src/acme/acme-util"'));
  assert.equal(changes.length, 1);
  assert.equal(rewriteDocToken("acme-util.js:12-14", renamer), "src/acme/acme-util.js:12-14");
  assert.equal(rewriteDocToken("acme-util", renamer), null);
});

test("`repo` names the checkout only where every binding of it computes the checkout root", () => {
  const isRoot = (...rows) => rootNamesOf(parseJs(lines(...rows), "scripts/probe-acme.mjs")).has("repo");
  assert.equal(isRoot('const repo = path.join(tmp, "repo");'), false);
  assert.equal(isRoot('const repo = path.join(ROOT_DIR, ".dev-state");'), false);
  assert.equal(isRoot("const self = fileURLToPath(import.meta.url);", 'const repo = path.resolve(path.dirname(self), "..");'), true);
  assert.equal(isRoot('const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");'), true);
  assert.equal(isRoot("const repo = process.cwd();"), true);
  assert.equal(isRoot("const repo = ROOT;", "export const f = (repo) => repo;"), false);
  assert.equal(isRoot("const { repo } = card;"), false);
  assert.equal(isRoot("export {};"), false);
  assert.ok(rootNamesOf(parseJs("export {};\n")).has("ROOT_DIR"));
});
