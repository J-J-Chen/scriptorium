#!/usr/bin/env node
// probe-release-tree.mjs — the published tree without the private
// cswap-accounts plugin (phase 3 increment 3.18; the procedure Phase 1's 1.16
// and Phase 5's 5.11 follow). It archives HEAD (or, on a dirty checkout, the
// working tree through a temp index: what a commit would hold; --head forces
// HEAD) into an rv- temp dir, checks that git archive already dropped what
// .gitattributes export-ignores, removes plugins/cswap-accounts/ and its two
// root entries whatever the attributes say, regenerates plugins/index.js there,
// links node_modules and makes the tree a one-commit repo under a fictional
// identity (the publish shape; the git-needing unit probes read `git ls-files`).
// Then, in the tree: `node server.js --import-check`, `node
// restart-preflight.js <tree>` (the runner and hook rows are optional and
// skip) and scripts/probe-unit.sh (owned entries of the absent plugin leave
// the run: probe-run.mjs `absent`). Integration tier, so the inner unit run
// never recurses. Reaped on exit; the tree's own probes reap theirs.
//
// Run: scripts/probe-plugins-all.sh release-tree, or directly:
//   node scripts/probe-release-tree.mjs [--head] [--keep] [--skip-unit]
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, mergeEnv, requireNeeds, tmpDir } from "./probe-lib.mjs";
import { exportIgnoreRules, isExportIgnored } from "./probe-publish-hygiene.mjs";
import { PRIVATE_PATHS } from "./release-paths.mjs";

requireNeeds(["git"]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FLAGS = new Set(process.argv.slice(2));
for (const flag of FLAGS) {
  if (!["--head", "--keep", "--skip-unit"].includes(flag)) {
    console.error("usage: node scripts/probe-release-tree.mjs [--head] [--keep] [--skip-unit]");
    process.exit(2);
  }
}

// Left out of every published tree (scripts/release-paths.mjs owns the list;
// re-exported here for the callers that import it from this probe).
export { PRIVATE_PATHS };
// Moved into the plugin by 3.18: a copy at an old path is an incomplete move.
const MOVED_AWAY = [
  "claude-account-credentials.js", "claude-accounts.js", "claude-inference-gateway.js", "claude-login-profile.js",
  "claude-session-service.js",
];
// A hook's or a caller's repo location never redirects these git calls
// (probe-publish-hygiene's list).
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_ENV.includes(key)));
// This probe's own git calls: no global or system config, no prompt.
const gitEnv = { ...baseEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, args, env = gitEnv) => execFileSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 64 << 20 }).trim();
// The tree's own runs: no env-file list pointing back into the checkout.
const treeEnv = mergeEnv(baseEnv, { SCRIPTORIUM_ENV_FILES: undefined });

function run(cmd, args, { cwd, env = treeEnv, timeoutMs = 120_000, inherit = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout?.on("data", (chunk) => { out += chunk; });
    child.stderr?.on("data", (chunk) => { err += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("close", (status, signal) => { clearTimeout(timer); resolve({ status, signal, out, err }); });
    child.on("error", (error) => { clearTimeout(timer); resolve({ status: 127, signal: null, out, err: String(error) }); });
  });
}
const tail = (r) => `exit ${r.status}${r.signal ? ` (${r.signal})` : ""}: ${(r.err || r.out).slice(-1500)}`;

const base = fs.realpathSync(tmpDir("release-tree", { reap: true, keep: FLAGS.has("--keep") }));
if (FLAGS.has("--keep")) console.log(`keeping ${base}`);
const tree = path.join(base, "tree");
fs.mkdirSync(tree);

// --- 1. the snapshot ---------------------------------------------------------
const dirty = git(ROOT, ["status", "--porcelain"], baseEnv) !== "";
let source = "HEAD";
if (dirty && !FLAGS.has("--head")) {
  // Tracked and untracked-not-ignored files through a temp index: loose
  // objects only, no ref, index or worktree change.
  const env = { ...gitEnv, GIT_INDEX_FILE: path.join(base, "index") };
  git(ROOT, ["read-tree", "HEAD"], env);
  git(ROOT, ["add", "-A"], env);
  source = git(ROOT, ["write-tree"], env);
  console.log(`note: uncommitted changes; archiving the working tree (tree ${source.slice(0, 12)}), not HEAD`);
} else {
  console.log(`archiving HEAD ${git(ROOT, ["rev-parse", "--short", "HEAD"])}${dirty ? " (--head: uncommitted changes left out)" : ""}`);
}
// The tar sits beside the tree, never in it.
// A tree without the plugin (a published one) has nothing private to strip.
try {
  git(ROOT, ["cat-file", "-e", `${source}:plugins/cswap-accounts/manifest.js`]);
} catch {
  console.log("SKIP: no plugins/cswap-accounts in this tree (a published one): nothing private to strip");
  process.exit(77);
}
const tar = path.join(base, "tree.tar");
git(ROOT, ["archive", "--format=tar", "-o", tar, source]);
execFileSync("tar", ["-xf", tar, "-C", tree]);
fs.rmSync(tar);

// --- 2. the private paths ----------------------------------------------------
{
  const attributes = path.join(ROOT, ".gitattributes");
  const rules = exportIgnoreRules(fs.existsSync(attributes) ? git(ROOT, ["show", `${source}:.gitattributes`]) : "");
  const listed = PRIVATE_PATHS.filter((rel) => isExportIgnored(rules, rel));
  const leaked = listed.filter((rel) => fs.existsSync(path.join(tree, rel)));
  check("every private path is export-ignored, and git archive dropped each one",
    listed.length === PRIVATE_PATHS.length && leaked.length === 0,
    `not listed: ${PRIVATE_PATHS.filter((rel) => !listed.includes(rel)).join(" ") || "-"}; leaked: ${leaked.join(" ") || "-"}`);
  for (const rel of PRIVATE_PATHS) fs.rmSync(path.join(tree, rel), { recursive: true, force: true });
  const leftover = MOVED_AWAY.filter((rel) => fs.existsSync(path.join(tree, rel)));
  check("the cswap modules and helpers are not at their old paths (they live in the plugin)", leftover.length === 0, leftover.join(" "));
  const strays = fs.readdirSync(path.join(tree, "scripts")).filter((file) => /^probe-claude-/.test(file));
  check("no probe-claude-* is left in scripts/ (they moved with the plugin)", strays.length === 0, strays.join(" "));
}

// --- 3. the index, node_modules, the one-commit repo -------------------------
{
  const stale = await run(process.execPath, ["scripts/plugins-index.mjs", "--check"], { cwd: tree });
  const write = await run(process.execPath, ["scripts/plugins-index.mjs", "--write"], { cwd: tree });
  const index = fs.readFileSync(path.join(tree, "plugins", "index.js"), "utf8");
  const recheck = await run(process.execPath, ["scripts/plugins-index.mjs", "--check"], { cwd: tree });
  check("plugins-index --write regenerates plugins/index.js without cswap-accounts (the archived one named it)",
    stale.status !== 0 && write.status === 0 && !index.includes("cswap-accounts") && recheck.status === 0,
    `stale ${stale.status}; ${tail(write)}`);
}
fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(tree, "node_modules"));
git(tree, ["init", "-q", "--template=", "-b", "main"]);
git(tree, ["add", "-A"]);
git(tree, [
  "-c", "user.name=Release Probe", "-c", "user.email=release-probe@example.invalid", "-c", "commit.gpgsign=false",
  "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "release tree",
]);
check("the tree is one clean commit (node_modules ignored)",
  git(tree, ["status", "--porcelain"]) === "" && git(tree, ["rev-list", "--count", "HEAD"]) === "1");

// --- 4. the boot checks --------------------------------------------------------
{
  const imports = await run(process.execPath, ["server.js", "--import-check"], { cwd: tree });
  check("node server.js --import-check passes in the tree", imports.status === 0, tail(imports));
  const preflight = await run(process.execPath, ["restart-preflight.js", tree], { cwd: tree, timeoutMs: 180_000 });
  check("restart-preflight.js passes in the tree (the runner and hook rows optional, absent)",
    preflight.status === 0 && preflight.out.includes(`Preflight passed for ${tree}`), tail(preflight));
}

// --- 5. the unit tier ------------------------------------------------------------
if (FLAGS.has("--skip-unit")) console.log("note: --skip-unit: scripts/probe-unit.sh not run");
else {
  console.log(`\n>>> scripts/probe-unit.sh in ${tree}`);
  const unit = await run("/bin/bash", [path.join(tree, "scripts", "probe-unit.sh")], { cwd: tree, timeoutMs: 840_000, inherit: true });
  check("scripts/probe-unit.sh passes in the tree", unit.status === 0, `exit ${unit.status}${unit.signal ? ` (${unit.signal})` : ""}`);
}
finish("probe-release-tree");
