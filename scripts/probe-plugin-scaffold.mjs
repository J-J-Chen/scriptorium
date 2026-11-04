#!/usr/bin/env node
// probe-plugin-scaffold.mjs — `npm run plugin:new` end to end (phase 3
// increment 3.25, docs/agents/plugins.md "Writing a plugin"): scripts/plugin-new.mjs
// run in a copy of this checkout, and every validator a new plugin must pass
// run there over what it wrote.
//
// The copy: this checkout's tracked and untracked-not-ignored files (`git
// ls-files`, so uncommitted work and the private cswap-accounts plugin come
// along and .env.local, the state dirs and node_modules stay out; git archive
// would drop what .gitattributes export-ignores and leave the index stale) in
// an rv- temp dir, node_modules linked, made a one-commit repo under a
// fictional identity with no global or system git config (layering, deexport
// and the git-needing probes read `git ls-files`). Then, in the copy:
//   - its status is clean and its plugins/index.js fresh (else this checkout's
//     index is stale: not a scaffold bug), and package.json runs plugin:new;
//   - each refusal exits 2 and writes nothing: no id, two, an unknown option, a
//     bad --order, ids that are no plugin id (Acme_Bad, 9acme, acme-), an
//     existing plugin's dir, a probe name (plugins-off), a reserved word
//     (core), a core route (settings), a schema enable key (gmail), the
//     /:id/client asset mount (client) and cswap-accounts (its dir, or in a
//     published tree its test/probes.json owner), and under npm an option npm
//     took as its config (npm_config_root);
//   - a stale plugins/index.js refuses with exit 1 and writes nothing;
//   - a failure after the first write (the copy's createPlugin with its index
//     writer swapped for one that half-writes the index and fails) exits 1,
//     removes the plugin dir and restores the index;
//   - `node scripts/plugin-new.mjs acme-scaffold` exits 0, and the copy's
//     status is exactly plugins/index.js modified (three added lines: its
//     manifest import, its server import, its PLUGINS entry; none removed) and
//     the plugin's five new files; the index is fresh;
//   - probe-plugin-registry, probe-plugin-layering, probe-fe-layering,
//     probe-manifest, probe-css-dead-selectors (its styles.css's chip
//     classes), eslint --max-warnings=0 over the plugin and the index,
//     deexport-internal --check and `scripts/probe-plugins-all.sh
//     acme-scaffold` (its own probe, PASS) all pass there, and leave the status
//     as it was;
//   - a second run for the same id exits 2 and writes nothing.
// Never boots a server (unit tier): the generated plugin is off, and
// plugins-off's all-off leg covers an off plugin. Reaped on exit.
//
// Run: scripts/probe-plugins-all.sh plugin-scaffold, or directly:
//   node scripts/probe-plugin-scaffold.mjs [--keep]
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check as probeCheck, finish, mergeEnv, requireNeeds, scaledMs, tmpDir } from "./probe-lib.mjs";

requireNeeds(["git"]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The detail (often a whole run's output) prints only with a failure.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);
const FLAGS = new Set(process.argv.slice(2));
for (const flag of FLAGS) {
  if (flag !== "--keep") {
    console.error("usage: node scripts/probe-plugin-scaffold.mjs [--keep]");
    process.exit(2);
  }
}
const ID = "acme-scaffold";
const NAME = ID.replace(/-/g, "_");
const FILES = ["client/index.js", "manifest.js", `probes/probe-${ID}-plugin.mjs`, "server/index.js", "styles.css"];

// A hook's or a caller's repo location never redirects these git calls
// (probe-release-tree's list).
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_ENV.includes(key)));
// This probe's own git calls in the copy: no global or system config, no prompt.
const gitEnv = { ...baseEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const git = (cwd, args, env = gitEnv) => execFileSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 64 << 20 });
// The copy's own runs: no env-file list pointing back into the checkout, no
// tally file or job count of the runner that started this probe (a validator
// is not its probe), quiet passes. PROBE_LEDGER stays, so the runner can sweep
// what they leave.
const treeEnv = mergeEnv(baseEnv, { SCRIPTORIUM_ENV_FILES: undefined, PROBE_RESULT: undefined, PROBE_JOBS: undefined, PROBE_QUIET: "1" });

function run(cmd, args, { cwd, env = treeEnv, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), scaledMs(timeoutMs));
    const done = (status, signal, error = "") => {
      clearTimeout(timer);
      resolve({ status, signal, out, err: `${err}${error}`, secs: Math.round((Date.now() - started) / 100) / 10 });
    };
    child.on("close", (status, signal) => done(status, signal));
    child.on("error", (error) => done(127, null, String(error)));
  });
}
const tail = (r) => `exit ${r.status}${r.signal ? ` (${r.signal})` : ""}: ${(`${r.err}\n${r.out}`).trim().slice(-1500)}`;
const newPlugin = (tree, args) => run(process.execPath, ["scripts/plugin-new.mjs", ...args], { cwd: tree });
// `git status --porcelain` lines (untracked files one by one), sorted.
const status = (tree) => git(tree, ["status", "--porcelain", "--untracked-files=all"]).split("\n").filter(Boolean).sort();

const base = fs.realpathSync(tmpDir("plugin-scaffold", { reap: true, keep: FLAGS.has("--keep") }));
if (FLAGS.has("--keep")) console.log(`keeping ${base}`);
const tree = path.join(base, "tree");
fs.mkdirSync(tree);

// --- 1. the copy -----------------------------------------------------------------
{
  const started = Date.now();
  const listed = git(ROOT, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], baseEnv).split("\0").filter(Boolean);
  let copied = 0;
  for (const rel of new Set(listed)) {
    const from = path.join(ROOT, rel);
    let stat;
    try {
      stat = fs.lstatSync(from);
    } catch {
      continue; // deleted in the working tree
    }
    if (stat.isDirectory()) continue; // a submodule or nested repo
    const to = path.join(tree, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
    else {
      fs.copyFileSync(from, to);
      fs.chmodSync(to, stat.mode & 0o777);
    }
    copied += 1;
  }
  fs.symlinkSync(fs.realpathSync(path.join(ROOT, "node_modules")), path.join(tree, "node_modules"));
  git(tree, ["init", "-q", "--template=", "-b", "main"]);
  git(tree, ["add", "-A"]);
  git(tree, [
    "-c", "user.name=Scaffold Probe", "-c", "user.email=scaffold-probe@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "scaffold base",
  ]);
  console.log(`copied ${copied} files in ${Date.now() - started}ms`);
  check("the copy is one clean commit of this checkout's files (node_modules linked and ignored, no .env.local)",
    copied > 0 && status(tree).length === 0 && git(tree, ["rev-list", "--count", "HEAD"]).trim() === "1"
      && !fs.existsSync(path.join(tree, ".env.local")) && fs.existsSync(path.join(tree, "scripts", "plugin-new.mjs")),
    `${copied} files; status ${JSON.stringify(status(tree))}`);
}

// --- 2. preconditions ------------------------------------------------------------
{
  const index = await run(process.execPath, ["scripts/plugins-index.mjs", "--check"], { cwd: tree });
  check("the copy's plugins/index.js is fresh (else this checkout's is stale: npm run plugins:index)", index.status === 0, tail(index));
  const scripts = JSON.parse(fs.readFileSync(path.join(tree, "package.json"), "utf8")).scripts ?? {};
  check("package.json: plugin:new runs scripts/plugin-new.mjs", scripts["plugin:new"] === "node scripts/plugin-new.mjs",
    JSON.stringify(scripts["plugin:new"]));
}

// --- 3. refusals -------------------------------------------------------------------
{
  const plugins = fs.readdirSync(path.join(tree, "plugins")).filter((name) => fs.existsSync(path.join(tree, "plugins", name, "manifest.js")));
  const existing = plugins.includes("whatsapp") ? "whatsapp" : plugins[0];
  const cases = [
    ["no id", []],
    ["two ids (npm ate an option)", ["acme-one", "acme-two"]],
    ["an unknown option", [ID, "--frob"]],
    ["a bad --order", [ID, "--order", "soon"]],
    ["an id with capitals and an underscore", ["Acme_Bad"]],
    ["an id starting with a digit", ["9acme"]],
    ["an id ending in a dash", ["acme-"]],
    ...(existing ? [[`an existing plugin (${existing})`, [existing]]] : []),
    ["a test/probes.json probe (plugins-off)", ["plugins-off"]],
    ["a reserved word (core)", ["core"]],
    ["a core route's namespace (settings: /api/settings)", ["settings"]],
    ["a config/schema.js enable key (gmail: integrations.gmail.enabled)", ["gmail"]],
    ["the plugin asset mount (client: /:id/client)", ["client"]],
    ["cswap-accounts (its dir, or its test/probes.json probes)", ["cswap-accounts"]],
  ];
  const results = await Promise.all(cases.map(([, args]) => newPlugin(tree, args)));
  for (const [i, [what, args]] of cases.entries()) {
    const r = results[i];
    check(`plugin-new refuses ${what}: exit 2, a reason, nothing written`,
      r.status === 2 && /plugin-new: /.test(r.err) && status(tree).length === 0,
      `${JSON.stringify(args)}: ${tail(r)}; status ${JSON.stringify(status(tree))}`);
  }
  // Under npm, an option before `--` reaches plugin-new only as npm's config.
  const env = mergeEnv(treeEnv, { npm_lifecycle_event: "plugin:new", npm_config_root: tree });
  const r = await run(process.execPath, ["scripts/plugin-new.mjs", ID], { cwd: tree, env });
  check("plugin-new refuses an option npm took as its config (npm_config_root under plugin:new): exit 2, nothing written",
    r.status === 2 && /npm took --root/.test(r.err) && status(tree).length === 0, `${tail(r)}; status ${JSON.stringify(status(tree))}`);
}

// --- 4. a stale index ------------------------------------------------------------
{
  const indexFile = path.join(tree, "plugins", "index.js");
  const text = fs.readFileSync(indexFile, "utf8");
  fs.writeFileSync(indexFile, `${text}// stale\n`);
  const r = await newPlugin(tree, ["acme-stale"]);
  const after = status(tree);
  fs.writeFileSync(indexFile, text);
  check("plugin-new refuses over a stale plugins/index.js: exit 1, nothing written",
    r.status === 1 && /stale/.test(r.err) && JSON.stringify(after) === JSON.stringify([" M plugins/index.js"]) && status(tree).length === 0,
    `${tail(r)}; status ${JSON.stringify(after)}`);
}

// --- 5. a rollback ----------------------------------------------------------------
// The copy's createPlugin in this process, its index writer swapped for a
// script that half-writes plugins/index.js and fails: the plugin dir goes and
// the index comes back byte for byte.
{
  const failing = path.join(base, "failing-index-writer");
  fs.writeFileSync(failing, '#!/bin/sh\necho "// half-written" >> "$4/plugins/index.js"\nexit 1\n', { mode: 0o755 });
  const { createPlugin } = await import(pathToFileURL(path.join(tree, "scripts", "plugin-new.mjs")).href);
  const said = [];
  const io = { out: (text) => said.push(text), err: (text) => said.push(text) };
  const execPath = process.execPath;
  let code;
  try {
    process.execPath = failing;
    code = await createPlugin({ id: "acme-rollback", root: tree }, io);
  } finally {
    process.execPath = execPath;
  }
  const after = status(tree);
  check("a failure after the first write rolls back: exit 1, plugins/acme-rollback removed, plugins/index.js restored",
    code === 1 && /removed plugins\/acme-rollback, restored plugins\/index\.js/.test(said.join("")) && after.length === 0,
    `exit ${code}: ${said.join("").trim()}; status ${JSON.stringify(after)}`);
}

// --- 6. the plugin -----------------------------------------------------------------
const expected = [" M plugins/index.js", ...FILES.map((file) => `?? plugins/${ID}/${file}`)].sort();
{
  const r = await newPlugin(tree, [ID]);
  check(`plugin-new ${ID} exits 0 and names what it created`,
    r.status === 0 && r.out.includes(`created plugins/${ID}/`) && FILES.every((file) => r.out.includes(`plugins/${ID}/${file}`)), tail(r));
  const after = status(tree);
  check(`the copy's status is exactly plugins/index.js modified and plugins/${ID}'s five files new`,
    JSON.stringify(after) === JSON.stringify(expected), `${JSON.stringify(after)} (want ${JSON.stringify(expected)})`);
  const diff = git(tree, ["diff", "--unified=0", "--no-color", "--", "plugins/index.js"]).split("\n");
  const added = diff.filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  const removed = diff.filter((line) => line.startsWith("-") && !line.startsWith("---"));
  const want = [
    `+import manifest_${NAME} from "./${ID}/manifest.js";`,
    `+import * as server_${NAME} from "./${ID}/server/index.js";`,
    `+  Object.freeze({ manifest: manifest_${NAME}, server: server_${NAME} }),`,
  ];
  check("plugins/index.js gains exactly its manifest import, its server import and its PLUGINS entry (no line removed)",
    removed.length === 0 && JSON.stringify(added) === JSON.stringify(want), diff.join("\n"));
  const index = await run(process.execPath, ["scripts/plugins-index.mjs", "--check"], { cwd: tree });
  check("plugins-index --check: the index is fresh with the new plugin", index.status === 0 && index.out.includes(ID), tail(index));
}

// --- 7. the validators, in the copy ----------------------------------------------
{
  const validators = [
    ["probe-plugin-registry", [process.execPath, "scripts/probe-plugin-registry.mjs"]],
    ["probe-plugin-layering", [process.execPath, "scripts/probe-plugin-layering.mjs"]],
    ["probe-fe-layering", [process.execPath, "scripts/probe-fe-layering.mjs"]],
    ["probe-manifest", [process.execPath, "scripts/probe-manifest.mjs"]],
    // its styles.css selects the classes createChip builds from its id (4.32)
    ["probe-css-dead-selectors", [process.execPath, "scripts/probe-css-dead-selectors.mjs"]],
    ["eslint --max-warnings=0", [process.execPath, "node_modules/eslint/bin/eslint.js", "--max-warnings=0", `plugins/${ID}`, "plugins/index.js"]],
    ["deexport-internal --check", [process.execPath, "scripts/deexport-internal.mjs", "--check"]],
    [`probe-plugins-all.sh ${ID}`, ["/bin/bash", "scripts/probe-plugins-all.sh", ID]],
  ];
  const results = await Promise.all(validators.map(([, [cmd, ...args]]) => run(cmd, args, { cwd: tree, timeoutMs: 240_000 })));
  for (const [i, [name]] of validators.entries()) {
    const r = results[i];
    console.log(`  ${name}: exit ${r.status} in ${r.secs}s`);
    const runner = name.startsWith("probe-plugins-all.sh");
    // The runner's table row for the plugin's own probe, and that probe's tally.
    const own = !runner || (new RegExp(`^PASS {2}probe-${ID}-plugin\\b`, "m").test(r.out)
      && new RegExp(`^probe-${ID}-plugin: (\\d+)/\\1 checks passed`, "m").test(r.out));
    check(`${name} passes in the copy with ${ID}${runner ? ` (PASS probe-${ID}-plugin)` : ""}`, r.status === 0 && own, tail(r));
  }
  const after = status(tree);
  check("the validators wrote nothing in the copy (status unchanged)", JSON.stringify(after) === JSON.stringify(expected), JSON.stringify(after));
}

// --- 8. again ------------------------------------------------------------------------
{
  const r = await newPlugin(tree, [ID]);
  check(`a second plugin-new ${ID} is refused: exit 2, plugins/${ID} already exists, nothing written`,
    r.status === 2 && /already exists/.test(r.err) && JSON.stringify(status(tree)) === JSON.stringify(expected), tail(r));
}

finish("probe-plugin-scaffold");
