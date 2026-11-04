// Gate coverage (phase 4 increment 4.1): every source file is in one of
// scripts/source-globs.mjs's lists, ESLint lints each of them, and the scanners
// walk those lists instead of the repo root, so a moved module cannot silently
// drop out of lint, the env/doc checks or the mirror tripwire.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ESLint } from "eslint";
import { CJS_GLOBS, EXEMPT, FE_GLOBS, ROOT, SCRIPT_GLOBS, SERVER_GLOBS, listFiles } from "../../scripts/source-globs.mjs";
import * as envExample from "../../scripts/probe-env-example.mjs";
import * as agentDocs from "../../scripts/probe-agent-docs.mjs";
import * as tripwire from "../../scripts/mirror-tripwire.mjs";
import * as recommended from "../../scripts/gen-eslint-recommended.mjs";

const LISTS = { SERVER_GLOBS, CJS_GLOBS, FE_GLOBS, SCRIPT_GLOBS };
const WORKER = SERVER_GLOBS.filter((glob) => glob.startsWith("cloudflare/"));
const covered = new Map(Object.entries(LISTS).map(([name, globs]) => [name, listFiles(globs)]));
const allCovered = new Set([...covered.values()].flat());
const outside = (globs) => listFiles(globs).filter((file) => !/(^|\/)(node_modules|vendor)\//.test(file) && !file.startsWith("scripts/fixtures/"));

test("(a) every source file matches a glob list or is exempt", () => {
  const all = outside(["**/*.js", "**/*.mjs", "**/*.cjs"]);
  assert.ok(all.includes("server.js") && all.includes("scripts/shims/claude-stop-fence.cjs"), "the scan sees the repo");
  const stray = all.filter((file) => !allCovered.has(file) && !EXEMPT.includes(file));
  assert.deepEqual(stray, [], "add the file's directory to scripts/source-globs.mjs");
  for (const file of EXEMPT) assert.ok(all.includes(file), `${file} is exempt but does not exist`);
});

// The size ratchets (4.2) hold in every block; no-console only in the Node
// server block (the relay Worker has no console global instead).
test("(b) ESLint lints every listed file with this repo's rules and the right globals", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const files = [...allCovered].filter((file) => !EXEMPT.includes(file)).sort();
  const node = new Set(covered.get("SERVER_GLOBS").filter((file) => !listFiles(WORKER).includes(file)));
  const isError = (rule) => [rule].flat()[0] === 2 || [rule].flat()[0] === "error";
  const problems = [];
  await Promise.all(files.map(async (file) => {
    if (await eslint.isPathIgnored(file)) return problems.push(`${file}: ignored`);
    const rules = (await eslint.calculateConfigForFile(file))?.rules ?? {};
    for (const rule of ["no-undef", "complexity", "max-lines-per-function"]) if (!isError(rules[rule])) problems.push(`${file}: ${rule} is not an error`);
    if (isError(rules["no-console"]) !== node.has(file)) problems.push(`${file}: no-console ${node.has(file) ? "is not an error" : "is on"}`);
  }));
  assert.deepEqual(problems, []);
  const globals = async (file) => (await eslint.calculateConfigForFile(file)).languageOptions;
  const firstOf = (name, pick = () => true) => covered.get(name).find(pick);
  const fe = await globals(firstOf("FE_GLOBS"));
  assert.ok(fe.globals.window && !fe.globals.process, "FE: browser globals only");
  const server = await globals(firstOf("SERVER_GLOBS", (file) => !file.startsWith("cloudflare/")));
  assert.ok(server.globals.process && !server.globals.window, "server: Node globals only");
  const worker = await globals(listFiles(WORKER)[0]);
  assert.ok(worker.globals.fetch && !worker.globals.console && !worker.globals.process, "Worker: no console, no process");
  const cjs = await globals(firstOf("CJS_GLOBS"));
  assert.ok(cjs.sourceType === "commonjs" && cjs.globals.process, "CJS: CommonJS with Node globals");
  const script = await globals(firstOf("SCRIPT_GLOBS"));
  assert.ok(script.globals.process && script.globals.document, "scripts: Node + browser globals");
});

// The FE fetch ban (4.5a) covers every FE file but core/api.js, which is the
// one place a raw fetch belongs.
test("(b) the fetch ban is an error in every FE file but core/api.js", async () => {
  const eslint = new ESLint({ cwd: ROOT });
  const isError = (rule) => [rule].flat()[0] === 2 || [rule].flat()[0] === "error";
  const wrong = [];
  await Promise.all(covered.get("FE_GLOBS").map(async (file) => {
    const rules = (await eslint.calculateConfigForFile(file))?.rules ?? {};
    const banned = isError(rules["no-restricted-globals"]) && isError(rules["no-restricted-properties"]);
    if (banned === (file === "public/js/core/api.js")) wrong.push(file);
  }));
  assert.deepEqual(wrong.sort(), []);
  assert.ok(covered.get("FE_GLOBS").includes("public/js/core/api.js"));
});

// The FE HTML sink ban (4.31c) covers every FE file; the server blocks carry
// no-restricted-syntax too (the process.env ban), so its selectors are checked
// by membership.
test("(b) the HTML sink ban is an error in every FE file, and its forms fail", async () => {
  const { HTML_SINK_BAN } = await import("../../eslint.config.js");
  const eslint = new ESLint({ cwd: ROOT });
  const wrong = [];
  await Promise.all(covered.get("FE_GLOBS").map(async (file) => {
    const [level, ...options] = [(await eslint.calculateConfigForFile(file))?.rules?.["no-restricted-syntax"]].flat();
    const have = new Set(options.map((option) => option?.selector));
    if (!(level === 2 || level === "error") || !HTML_SINK_BAN.every(({ selector }) => have.has(selector))) wrong.push(file);
  }));
  assert.deepEqual(wrong.sort(), []);
  const hits = async (src) => (await eslint.lintText(src, { filePath: path.join(ROOT, "public/js/acme-sink.js") }))[0]
    .messages.filter((m) => m.ruleId === "no-restricted-syntax").length;
  for (const src of ["el.innerHTML = s;", "el.innerHTML += s;", "el.outerHTML = s;", 'el["innerHTML"] = s;', "el[`outerHTML`] = s;",
    "el.insertAdjacentHTML('beforeend', s);", "el?.insertAdjacentHTML('beforeend', s);"]) assert.equal(await hits(src), 1, src);
  for (const src of ["const x = el.innerHTML;", "if (a.innerHTML !== b.innerHTML) f();", "el.replaceChildren();", "el.textContent = s;",
    "const o = { innerHTML: s };"]) assert.equal(await hits(src), 0, src);
});

test("(b) package.json's lint scripts list exactly the glob lists", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const args = (cmd) => [...cmd.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.match(scripts.lint, /^eslint --no-error-on-unmatched-pattern /);
  assert.match(scripts["lint:server"], /^eslint --no-error-on-unmatched-pattern /);
  assert.deepEqual(args(scripts.lint), [...FE_GLOBS]);
  assert.deepEqual(args(scripts["lint:server"]), [...SERVER_GLOBS, ...CJS_GLOBS, ...SCRIPT_GLOBS]);
});

test("(c) the scanners walk their glob lists, not the repo root", () => {
  assert.deepEqual([...envExample.SCANNED_GLOBS], SERVER_GLOBS.filter((glob) => !WORKER.includes(glob)));
  assert.deepEqual([...agentDocs.SCANNED_GLOBS], ["*.js", "src/**/*.js"]);
  assert.deepEqual([...tripwire.SCANNED_GLOBS], [...SERVER_GLOBS]);
  for (const probe of [envExample, agentDocs]) assert.deepEqual(probe.scannedFiles(), listFiles(probe.SCANNED_GLOBS));
  assert.ok(envExample.scannedFiles().includes("config/paths.js"), "env names: config/ is scanned");
  assert.ok(agentDocs.scannedFiles().includes("server.js"), "agent docs: root modules are scanned");
});

// A fixture checkout with one module where Phase 4 puts new ones: each scanner
// that can be imported finds it there, by behaviour rather than by its export.
test("(c) a module under src/server/<area>/ is scanned for env names, mirror reads and routing", () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-gate-coverage-")));
  after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: fixture });
  fs.mkdirSync(path.join(fixture, "src", "server", "zz"), { recursive: true });
  fs.writeFileSync(path.join(fixture, "server.js"), "");
  fs.writeFileSync(path.join(fixture, "src", "server", "zz", "x.js"),
    "export const knob = process.env.ZZ_FIXTURE_KNOB;\nexport const grid = (s) => s.screen.snapshot();\n");
  assert.ok(envExample.envNamesFromSources(fixture).has("ZZ_FIXTURE_KNOB"), "probe-env-example");
  assert.deepEqual(tripwire.directReads({ cwd: fixture }), ['src/server/zz/x.js: ".screen.snapshot("'], "A14");
  assert.deepEqual(agentDocs.scannedFiles({ cwd: fixture }), ["server.js", "src/server/zz/x.js"], "probe-agent-docs");
});

// The scanners that cannot be imported (they run at load) are held by source:
// none walks the checkout root with readdirSync, which would miss every module
// outside it. makeTree copies the root's own files into a fixture tree; this
// file holds the pattern's samples.
test("(f) no source scan walks the repo root with readdirSync", () => {
  const ROOT_WALK = /readdirSync\(\s*(?:ROOT|ROOT_DIR|REPO_ROOT|rootDir|repoRoot|appDir|"\."|'\.'|process\.cwd\(\))\s*[,)]/;
  const ALLOWED = ["scripts/probe-restart-preflight.mjs", "test/unit/gate-coverage.test.mjs"];
  const walkers = [...allCovered].filter((file) => ROOT_WALK.test(fs.readFileSync(path.join(ROOT, file), "utf8")));
  assert.deepEqual(walkers.filter((file) => !ALLOWED.includes(file)), [], "scan through scripts/source-globs.mjs listFiles");
  assert.ok(ROOT_WALK.test("fs.readdirSync(ROOT_DIR, { withFileTypes: true })") && ROOT_WALK.test("readdirSync(\".\")"));
});

test("(g) eslint.config.js's RECOMMENDED block is this ESLint's recommended set", () => {
  assert.equal(recommended.recommendedRules().length > 50, true, "builtinRules lists the recommended set");
  assert.ok(recommended.isCurrent(), `not ESLint ${recommended.eslintVersion()}'s: node scripts/gen-eslint-recommended.mjs --write`);
});

test("(d) the test:unit glob matches at least one file", () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(scripts["test:unit"], 'node --test "test/unit/**/*.test.mjs"');
  assert.ok(listFiles(["test/unit/**/*.test.mjs"]).includes("test/unit/gate-coverage.test.mjs"));
});

test("(e) A14 scans SERVER_GLOBS minus the mirror owners, and its table names real files", () => {
  const { owners, allowedReads } = tripwire.MIRROR_OWNERS;
  const server = covered.get("SERVER_GLOBS");
  assert.deepEqual(tripwire.scannedFiles(), server.filter((file) => !owners.includes(file)));
  const stale = [...owners, ...Object.keys(allowedReads)].filter((file) => !server.includes(file));
  assert.deepEqual(stale, [], "scripts/fixtures/mirror-owners.json names a file that moved");
});
