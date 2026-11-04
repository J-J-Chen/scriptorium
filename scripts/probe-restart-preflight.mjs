// Probe for the restart preflight (restart-speed Tier 1, item 7b): the check
// every restart entry point runs before it kills the old server. In
// probe-unit.sh: no server boot, no browser, no network (it spawns `node` over
// temp copies of the checkout).
//   - `node server.js --import-check` on a real copy of the tree exits 0 and
//     stops before the body: no [boot] mark, no .viewer-bin shim rewrite, no
//     state dir.
//   - It fails a missing named export (which `node --check` passes), a syntax
//     error in server.js itself, a missing module, and a throw at module load.
//   - A tree with a plugins/ dir (phase 3 increment 3.3: the real one copied,
//     plus a fixture plugin's manifest.js and server/index.js) passes it; once
//     the checkout has a plugins/index.js, the fixture is imported from it and a
//     missing named export in the plugin fails it (plugins sit in server.js's
//     static graph).
//   - runRestartPreflight (the import checks only, on these copies: their
//     node_modules is the shared install): ok on the good tree; names the failing check for a
//     broken spawned entry (ptyhost.js / claude-session-runner.js imports),
//     including a link error only ptyhost.js sees and a syntax error or a bad
//     named import in claude-session-runner.js itself; a syntax or link error
//     in the cswap-accounts plugin's claude-inference-gateway.js is refused
//     through server.js's graph (plugins/index.js imports the plugin, 3.18);
//     the error is summarized without stack frames; a hung check times out.
//     The runner and hook rows are optional (the plugin's root entries): a
//     tree without them and the plugin passes with both listed as skipped, a
//     tree with the plugin but no runner is refused, a missing ptyhost.js is
//     still refused, and in a checkout without the plugin (a published tree)
//     the runner, gateway and runner-missing cases are skipped.
//   - An entry without the --import-check exit (a server.js or ptyhost.js that
//     predates the preflight; the exit only in a comment) is refused as
//     "preflight support" and NEVER run: its stand-in, which would write a
//     marker, leaves none. Through runRestartPreflight, the route, the CLI and
//     scripts/preflight.sh.
//   - The exit's position: parsed with acorn, every real --import-check entry
//     has only imports above it and it is exactly IMPORT_CHECK_EXIT. An entry
//     with code above the exit (the exit moved down, code on an import's line,
//     a dynamic import, the line only inside a block comment) is refused as
//     "preflight support" and never run; a header of comments, a shebang and
//     single-, side-effect and multi-line imports is accepted.
//   - scripts/preflight.sh runs the TARGET checkout's restart-preflight.js, and
//     this checkout's copy only when the target has none.
//   - A missing node binary or app directory is refused under its own name, not
//     as broken code.
//   - The CLI (`node restart-preflight.js <dir>`, what scripts/server.sh runs)
//     exits 0 / 1, also when reached through a symlinked directory.
//   - The install checks, on stub trees whose node_modules is a real directory
//     (never written through the shared install's symlink): installed
//     dependencies (a version or integrity mismatch, an entry never installed,
//     no node_modules: refused, remedy `npm ci`; dev, optional, devOptional,
//     link, inBundle and other-os/cpu entries skipped; no hidden lockfile or no
//     package-lock.json only warns); node version (engines above this node:
//     remedy "install Node ≥ …"); native terminal module (a copy of the real
//     binding loads; a garbage one, or on darwin a spawn-helper without +x, is
//     refused with `npm rebuild <pkg>`, a package not installed with `npm ci`).
//     An installed entry is compared whatever reaches it; a missing one is a
//     fault only when package.json reaches it through dependencies and
//     optionalDependencies (nested, walked up to the root; never through peer
//     edges, so an optional peer or an entry package.json dropped is never
//     demanded; one the lock lacks warns). A target
//     with no restart-preflight.js of its own gets the import checks only, so
//     a stale install never hides its "preflight support" refusal.
//     The default list reports them ahead of the import checks; a remedy is the
//     CLI's last line and its own field in the route's answer (a target CLI
//     from before it answers an empty one); a pass's warnings go to the CLI's
//     stderr, runTargetPreflight's result and the route's log.
//   - readLaunchAgentNodeBin: the plist's ProgramArguments[0], else
//     process.execPath.
//   - createRestartRoute: an instance that is not primary (isPrimary false or
//     absent) is skipped (code not_primary), its reason naming its mode and
//     why, without a preflight or kickstart;
//     a refusal answers { ok:false, code:"preflight_failed" } and never
//     kickstarts; success answers the
//     serving bootId and kickstarts once even for concurrent clicks; a failed
//     kickstart, or this process outliving its kickstart, lets the next click
//     start over; the default preflight runs the TARGET's CLI under the plist's
//     node binary, so it follows the target's own check list (an entry renamed
//     there passes, one added there that fails is refused by its name); a
//     target CLI that crashes or hangs is a refusal; a running terminal whose
//     ptyhost protocol the target's range leaves out (5.12, its
//     `hostProtocols` list) is one logged warning and still restarts, an
//     in-range or throwing list adds none, and the default preflight tells the
//     target CLI to skip its own HTTP read (the CLI's read: probe-ptyhost-version).
//   - The plist's env (phase 1 increment 1.5): readLaunchAgentEnv (strings
//     only; {} without a plist, a dict or a readable file); overlayLaunchAgentEnv
//     (the plist on top, but a caller's PORT and either spelling of an isolation
//     key it set stay, and a knob the plist leaves out stays the caller's; a
//     plist's own differing pair of an isolation key reaches the child); its key
//     list equals config.js's; and on trees whose server.js records the env its
//     import-check child got: the CLI's --plist (either side of the app dir; no
//     path is a refusal), runTargetPreflight's plistEnv, the route's default
//     preflight and scripts/preflight.sh (which passes --plist) pass with the
//     caller's port and state dir, and refuse a plist whose STATE_DIR spellings
//     differ as "server.js imports" before any kickstart; no state dir is
//     created.
//   - Darwin only (READS_PLISTS: PlistBuddy and plutil are macOS tools): the
//     checks of what a plist holds (preflight.sh's target checkout,
//     ProgramArguments[0], readLaunchAgentEnv's read, and the CLI's, route's and
//     preflight.sh's overlays). Elsewhere runTargetPreflight's plistEnv takes
//     the dicts the plists were written from, and the CLI's --plist argv order
//     and the fallbacks still run.
//   - Supervision (1.5): isServiceSupervised over a stub launchctl (only a
//     top-level `pid = <this pid>` counts; not running, unknown, a throw, off
//     darwin, no label, or XPC_SERVICE_NAME alone: false) and the real one on a
//     fictional label; a primary that is not its label's running job answers
//     { ok:false, code:"not_supervised", error, skipped:true, unsupported:true,
//     reason } (seam false, throwing, non-boolean, or the default seam) without
//     a preflight or kickstart; a non-primary is skipped without asking; the
//     boot line's shape; no server,
//     shim or FE module spells out a launchd label.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as acorn from "acorn";
import {
  IMPORT_CHECKS,
  IMPORT_CHECK_EXIT,
  ISOLATION_ENV_KEYS,
  PREFLIGHT_CHECKS,
  createRestartRoute,
  isServiceSupervised,
  overlayLaunchAgentEnv,
  readLaunchAgentEnv,
  readLaunchAgentNodeBin,
  restartSkippedReason,
  restartUnsupportedReason,
  runRestartPreflight,
  runTargetPreflight,
  serviceBootLine,
  summarizeCheckError,
} from "../restart-preflight.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";
import { CJS_GLOBS, FE_GLOBS, SERVER_GLOBS, listFiles } from "./source-globs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Reaped: the preflight children (node over a tree copy) run in it.
const TMP = tmpDir("preflight", { reap: true });
// The cswap-accounts plugin and its root entries (3.18): export-ignored, so a
// published tree has neither and its runner and gateway cases are skipped.
const OPTIONAL_ENTRIES = ["claude-session-runner.js", "claude-session-hook.js"];
const GATEWAY = "plugins/cswap-accounts/server/claude-inference-gateway.js";
const HAS_CSWAP = fs.existsSync(path.join(ROOT, "claude-session-runner.js")) && fs.existsSync(path.join(ROOT, GATEWAY));

// A copy of what `node server.js` loads: every root module, whichever module
// trees exist (src/, config/, plugins/, shared/), the package.json that makes
// them ESM and marks the checkout root, and node_modules (symlinked). Not
// package-lock.json: without it the installed-dependencies check only warns, so
// the CLI and route cases below (the default check list, in a child) cannot be
// reddened by a shared install that has drifted from this checkout's lockfile.
function makeTree(name, mutate = () => {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir);
  for (const entry of fs.readdirSync(ROOT)) {
    if (entry === "package-lock.json") continue;
    if (/\.(js|json)$/.test(entry) && fs.statSync(path.join(ROOT, entry)).isFile()) {
      fs.copyFileSync(path.join(ROOT, entry), path.join(dir, entry));
    }
  }
  // Phase 4 increment 4.1: without src/ and plugins/, their first module would
  // break the "good" tree.
  for (const sub of ["src", "config", "plugins", "shared"]) {
    if (fs.existsSync(path.join(ROOT, sub))) fs.cpSync(path.join(ROOT, sub), path.join(dir, sub), { recursive: true });
  }
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"));
  mutate(dir);
  return dir;
}

function edit(dir, file, fn) {
  const p = path.join(dir, file);
  fs.writeFileSync(p, fn(fs.readFileSync(p, "utf8")));
}

function mustReplace(source, from, to) {
  if (!source.includes(from)) throw new Error(`probe fixture: ${JSON.stringify(from)} not found`);
  return source.replace(from, to);
}

// Phase 3 increment 3.3: a fixture plugin in a tree's plugins/ (made if the
// checkout has none). When the tree has a plugins/index.js, the generated one
// plugin-host.js imports, the fixture is side-effect imported from it, which
// puts it in server.js's static graph whatever the index exports.
const FIXTURE_PLUGIN = "zz-preflight-fixture";
const REAL_PLUGIN_INDEX = fs.existsSync(path.join(ROOT, "plugins", "index.js"));
function addFixturePlugin(dir, serverIndex = "export function register() {}\n") {
  const pluginDir = path.join(dir, "plugins", FIXTURE_PLUGIN);
  fs.mkdirSync(path.join(pluginDir, "server"), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, "manifest.js"),
    `export default { id: "${FIXTURE_PLUGIN}", title: "Preflight fixture", platforms: ["darwin", "linux"], order: 999, defaultEnabled: false };\n`);
  fs.writeFileSync(path.join(pluginDir, "server", "index.js"), serverIndex);
  const index = path.join(dir, "plugins", "index.js");
  if (fs.existsSync(index)) {
    fs.appendFileSync(index, `\nimport "./${FIXTURE_PLUGIN}/manifest.js";\nimport "./${FIXTURE_PLUGIN}/server/index.js";\n`);
  }
}

// A one-file tree for the exit's position: entry.mjs, checked on its own.
const ENTRY_CHECKS = [{ label: "entry.mjs imports", args: ["entry.mjs", "--import-check"] }];
const MARK_RAN = 'fs.writeFileSync(new URL("./RAN-entry.mjs", import.meta.url), "1");';
function entryTree(name, source) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "entry.mjs"), source);
  return dir;
}

// A stand-in for an entry from before the preflight: no --import-check exit, and
// running it at all leaves a RAN-<file> marker (a real one would boot).
function predatesPreflight(dir, file, { exitInComment = false } = {}) {
  fs.writeFileSync(
    path.join(dir, file),
    `// ${file} from before the restart preflight.\n` +
      (exitInComment ? `// ${IMPORT_CHECK_EXIT}\n` : "") +
      'import fs from "node:fs";\n' +
      `fs.writeFileSync(new URL("./RAN-${file}", import.meta.url), String(process.pid));\n`,
  );
}

const ran = (dir, file) => fs.existsSync(path.join(dir, `RAN-${file}`));

// The plist readers are macOS tools (PlistBuddy for readLaunchAgentNodeBin and
// scripts/preflight.sh, plutil for readLaunchAgentEnv) and the service is
// launchd's: off darwin a plist reads as nothing (process.execPath, {}, this
// checkout), so the checks that need a plist read run on darwin only.
const READS_PLISTS = process.platform === "darwin";

// The child gets a minimal env: no live-shell REPORT_VIEWER_* value can reach
// it, and its state dir points into the probe's temp tree.
function isolatedEnv(dir) {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    PORT: "1",
    REPORT_VIEWER_STATE_DIR: path.join(dir, "state"),
    REPORT_VIEWER_WORKTREES_ROOT: path.join(dir, "worktrees"),
  };
}

function run(dir, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: dir, env: isolatedEnv(dir), timeout: 60000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// A LaunchAgent plist whose ProgramArguments are [nodeBin, entry], with an
// EnvironmentVariables dict when `envVars` is given (a number value is written
// as <integer>, which launchd never passes on).
function writePlist(file, nodeBin, entry = "server.js", envVars = null) {
  const envDict = envVars
    ? `<key>EnvironmentVariables</key><dict>\n${Object.entries(envVars)
      .map(([name, value]) =>
        `<key>${xml(name)}</key>${typeof value === "number" ? `<integer>${value}</integer>` : `<string>${xml(value)}</string>`}`)
      .join("\n")}\n</dict>\n`
    : "";
  fs.writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>probe.label</string>
<key>ProgramArguments</key><array><string>${nodeBin}</string><string>${entry}</string></array>
${envDict}</dict></plist>
`,
  );
  return file;
}

// scripts/preflight.sh as server.sh/start.sh use it: sourced from THIS checkout,
// run_restart_preflight with a plist that points at another checkout.
function runPreflightSh(plist, dir) {
  return new Promise((resolve) => {
    execFile(
      "bash",
      ["-c", 'ROOT_DIR="$1"; source "$1/scripts/preflight.sh"; run_restart_preflight "$2"', "preflight-sh", ROOT, plist],
      { env: isolatedEnv(dir), timeout: 60000 },
      (error, stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
      },
    );
  });
}

// `supervised`: the isSupervised seam's answer (a function is the seam itself;
// "default" leaves the route's own, a real `launchctl print` of probe.label).
function routeHarness({
  preflightResult,
  preflightDelayMs = 30,
  instanceOptions = { isPrimary: true, instance: { mode: "primary", reason: "SCRIPTORIUM_MODE=primary" } },
  kickstartError = null,
  retryAfterMs,
  supervised = true,
  rootDir = "/some/checkout",
  hostProtocols,
}) {
  const calls = { preflight: 0, kickstart: 0, supervised: [], warns: [], errors: [] };
  const isSupervised = typeof supervised === "function" ? supervised : async () => supervised;
  const handler = createRestartRoute({
    ...instanceOptions,
    rootDir,
    ...(hostProtocols ? { hostProtocols } : {}),
    bootId: "boot-serving",
    launchdLabel: "probe.label",
    restartDelayMs: 20,
    ...(retryAfterMs ? { retryAfterMs } : {}),
    ...(supervised === "default"
      ? {}
      : {
        isSupervised: (label) => {
          calls.supervised.push(label);
          return isSupervised(label);
        },
      }),
    preflight: async (dir) => {
      calls.preflight += 1;
      calls.dir = dir;
      await sleep(preflightDelayMs);
      if (preflightResult instanceof Error) throw preflightResult;
      return preflightResult;
    },
    kickstart: (label, done) => {
      calls.kickstart += 1;
      calls.label = label;
      if (kickstartError) setTimeout(() => done(kickstartError), 5);
    },
    log: { warn: (line) => calls.warns.push(line), error: (line) => calls.errors.push(line) },
  });
  const post = () =>
    new Promise((resolve) => {
      handler({}, { json: resolve });
    });
  return { calls, post };
}

// The route with its DEFAULT preflight (the target's CLI under the plist's node
// and env), a supervised seam and a counting kickstart: one click, answered.
async function postDefaultRoute(rootDir, plistPath, env) {
  let kickstarts = 0;
  const handler = createRestartRoute({
    isPrimary: true,
    rootDir,
    bootId: "boot-serving",
    launchdLabel: "probe.label",
    plistPath,
    env,
    isSupervised: async () => true,
    restartDelayMs: 10,
    kickstart: () => {
      kickstarts += 1;
    },
    log: { warn: () => {}, error: () => {} },
  });
  const answer = await new Promise((resolve) => handler({}, { json: resolve }));
  await sleep(60);
  return { answer, kickstarts };
}

// Details print only on a failure (the passing ones are whole stderr dumps).
const expect = (name, ok, detail = "") => check(name, ok, ok ? "" : detail);

// --- install-check fixtures ----------------------------------------------------
// Trees whose node_modules is a REAL directory of stubs, never written through
// the symlink to the shared install: npm's hidden lockfile and a stub of the pty
// package the real ptyhost.js imports (its native binding a copy of the real
// one, or garbage).
const PTY_SPEC = /^import \* as pty from "([^"]+)";$/m.exec(fs.readFileSync(path.join(ROOT, "ptyhost.js"), "utf8"))?.[1];
const PTY_PACKAGE = PTY_SPEC?.split("/").slice(0, PTY_SPEC.startsWith("@") ? 2 : 1).join("/");
const OTHER_OS = process.platform === "linux" ? "darwin" : "linux";
const OTHER_CPU = process.arch === "x64" ? "arm64" : "x64";

// The binding the real package loads (read, never written): its build's
// pty.node, else the prebuild it picked (node.abi<N>.node on linux), as
// loadPtyPackage finds it.
function realPtyBinding() {
  const rootRequire = createRequire(path.join(ROOT, "package.json"));
  rootRequire(PTY_SPEC);
  const natives = Object.keys(rootRequire.cache)
    .filter((file) => file.endsWith(".node") && file.includes(`/node_modules/${PTY_SPEC}/`));
  return natives.find((file) => path.basename(file) === "pty.node") || natives[0];
}

// package-lock.json: five entries a production install must hold (alpha's
// nested dependency, and gamma, which beta reaches by node's walk up to the
// root), and one of every kind the check skips, each reachable from
// package.json so the skip itself is what keeps it out.
const STUB_LOCK = {
  name: "stub",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": {
      name: "stub",
      dependencies: {
        alpha: "^1.0.0",
        "@scope/beta": "^2.0.0",
        [PTY_SPEC]: "^0.12.0",
        "other-os": "^1.0.0",
        "not-this-os": "^1.0.0",
        "other-cpu": "^1.0.0",
        linked: "file:../linked",
      },
      optionalDependencies: { opt: "^1.0.0" },
    },
    "node_modules/alpha": {
      version: "1.0.0",
      integrity: "sha512-alpha",
      dependencies: { nested: "^3.0.0", bundled: "^1.0.0" },
    },
    "node_modules/@scope/beta": {
      version: "2.0.0",
      dependencies: { gamma: "^4.0.0", devonly: "^1.0.0", devopt: "^1.0.0" },
      peerDependencies: { peerling: "^1.0.0" },
      peerDependenciesMeta: { peerling: { optional: true } },
    },
    "node_modules/gamma": { version: "4.0.0", integrity: "sha512-gamma" },
    "node_modules/alpha/node_modules/nested": { version: "3.0.0", integrity: "sha512-nested" },
    [`node_modules/${PTY_SPEC}`]: { version: "0.12.0", integrity: "sha512-pty" },
    "node_modules/devonly": { version: "1.0.0", dev: true },
    "node_modules/opt": { version: "1.0.0", optional: true },
    "node_modules/devopt": { version: "1.0.0", devOptional: true },
    "node_modules/other-os": { version: "1.0.0", os: [OTHER_OS] },
    "node_modules/not-this-os": { version: "1.0.0", os: [`!${process.platform}`] },
    "node_modules/other-cpu": { version: "1.0.0", cpu: [OTHER_CPU] },
    "node_modules/linked": { resolved: "../linked", link: true },
    "node_modules/alpha/node_modules/bundled": { version: "1.0.0", inBundle: true },
    // Nothing reaches these (peer edges are not followed): npm ci may prune them.
    "node_modules/orphan": { version: "1.0.0" },
    "node_modules/peerling": { version: "1.0.0" },
  },
};
const lockRootWithout = (name) =>
  Object.fromEntries(Object.entries(STUB_LOCK.packages[""].dependencies).filter(([dep]) => dep !== name));

// What npm recorded installing: the required five (beta with an integrity the
// lockfile lacks, which is not compared), a skipped dev entry at another
// version, and nothing for the other skipped kinds or the unreached orphan.
const stubInstalled = (overrides = {}) => {
  const packages = {
    "node_modules/alpha": { version: "1.0.0", integrity: "sha512-alpha" },
    "node_modules/@scope/beta": { version: "2.0.0", integrity: "sha512-beta" },
    "node_modules/gamma": { version: "4.0.0", integrity: "sha512-gamma" },
    "node_modules/alpha/node_modules/nested": { version: "3.0.0", integrity: "sha512-nested" },
    [`node_modules/${PTY_SPEC}`]: { version: "0.12.0", integrity: "sha512-pty" },
    "node_modules/devonly": { version: "9.9.9", dev: true },
    ...overrides,
  };
  for (const [key, value] of Object.entries(packages)) if (value === null) delete packages[key];
  return { name: "stub", lockfileVersion: 3, requires: true, packages };
};

function stubTree(name, { pkg = {}, lock = STUB_LOCK, installed = stubInstalled(), nodeModules = true, pty = null, ptyhost = true, nvmrc = false, preflight = false } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir);
  // package.json names the lock root's dependencies unless pkg says otherwise.
  const { dependencies, optionalDependencies } = lock?.packages?.[""] || {};
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "stub", type: "module", dependencies, optionalDependencies, ...pkg }),
  );
  if (lock) fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(lock));
  if (nvmrc) fs.writeFileSync(path.join(dir, ".nvmrc"), "24\n");
  if (ptyhost === true) fs.copyFileSync(path.join(ROOT, "ptyhost.js"), path.join(dir, "ptyhost.js"));
  else if (typeof ptyhost === "string") fs.writeFileSync(path.join(dir, "ptyhost.js"), ptyhost);
  if (preflight) fs.copyFileSync(path.join(ROOT, "restart-preflight.js"), path.join(dir, "restart-preflight.js"));
  if (!nodeModules) return dir;
  fs.mkdirSync(path.join(dir, "node_modules"));
  if (installed) fs.writeFileSync(path.join(dir, "node_modules", ".package-lock.json"), JSON.stringify(installed));
  if (pty) {
    const release = path.join(dir, "node_modules", ...PTY_SPEC.split("/"), "build", "Release");
    fs.mkdirSync(release, { recursive: true });
    const pkgDir = path.dirname(path.dirname(release));
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: PTY_SPEC, version: "0.12.0", main: "index.js" }));
    fs.writeFileSync(path.join(pkgDir, "index.js"), 'module.exports = require("./build/Release/pty.node");\n');
    if (pty.binding === "real") fs.copyFileSync(realPtyBinding(), path.join(release, "pty.node"));
    else fs.writeFileSync(path.join(release, "pty.node"), "not a native module\n");
    if (pty.helper !== "none") {
      fs.writeFileSync(path.join(release, "spawn-helper"), "#!/bin/sh\n");
      fs.chmodSync(path.join(release, "spawn-helper"), pty.helper === "noexec" ? 0o644 : 0o755);
    }
  }
  return dir;
}

const onlyCheck = (label) => PREFLIGHT_CHECKS.filter((c) => c.label === label);

async function installChecks({ env, preflightJs, execPlist, good }) {
  const nodeVersion = onlyCheck("node version");
  const deps = onlyCheck("installed dependencies");
  const native = onlyCheck("native terminal module");
  const realPty = { binding: "real", helper: "exec" };
  const trees = {
    depsOk: stubTree("deps-ok"),
    depsVersion: stubTree("deps-version", { installed: stubInstalled({ "node_modules/alpha": { version: "1.0.1", integrity: "sha512-alpha" } }) }),
    depsIntegrity: stubTree("deps-integrity", {
      installed: stubInstalled({ "node_modules/alpha/node_modules/nested": { version: "3.0.0", integrity: "sha512-other" } }),
    }),
    depsMissing: stubTree("deps-missing", { installed: stubInstalled({ [`node_modules/${PTY_SPEC}`]: null }) }),
    depsNoHidden: stubTree("deps-no-hidden", { installed: null }),
    depsNoModules: stubTree("deps-no-node-modules", { nodeModules: false }),
    depsNoLock: stubTree("deps-no-lock", { lock: null }),
    // package.json dropped @scope/beta, the lock still lists it: npm ci prunes
    // beta and gamma (only beta reaches it), so neither is missed; the rest is
    // still compared (the second tree's alpha is stale).
    depsLockStale: stubTree("deps-lock-stale", {
      pkg: { dependencies: lockRootWithout("@scope/beta") },
      installed: stubInstalled({ "node_modules/@scope/beta": null, "node_modules/gamma": null }),
    }),
    depsLockStaleBumped: stubTree("deps-lock-stale-bumped", {
      pkg: { dependencies: lockRootWithout("@scope/beta") },
      installed: stubInstalled({
        "node_modules/@scope/beta": null,
        "node_modules/gamma": null,
        "node_modules/alpha": { version: "0.9.0", integrity: "sha512-alpha" },
      }),
    }),
    // npm writes a name that is in both dependencies and optionalDependencies
    // only under the optional ones in the lock's root entry (optionalDedupe).
    depsOptionalDedupe: stubTree("deps-optional-dedupe", {
      pkg: { dependencies: STUB_LOCK.packages[""].dependencies, optionalDependencies: { opt: "^1.0.0", alpha: "^1.0.0" } },
      installed: stubInstalled({ "node_modules/alpha": { version: "0.9.0", integrity: "sha512-alpha" } }),
    }),
    depsRootUnlocked: stubTree("deps-root-unlocked", {
      pkg: { dependencies: { ...STUB_LOCK.packages[""].dependencies, "not-locked": "^1.0.0" } },
    }),
    depsTransitive: stubTree("deps-transitive", { installed: stubInstalled({ "node_modules/gamma": null }) }),
    depsOrphanStale: stubTree("deps-orphan-stale", {
      installed: stubInstalled({ "node_modules/orphan": { version: "0.9.0" } }),
    }),
    enginesHigh: stubTree("engines-high", { pkg: { engines: { node: ">=999.0.0" } }, nvmrc: true }),
    enginesHighBare: stubTree("engines-high-bare", { pkg: { engines: { node: ">= 999" } } }),
    enginesExact: stubTree("engines-exact", { pkg: { engines: { node: `>=${process.versions.node}` } } }),
    enginesRange: stubTree("engines-range", { pkg: { engines: { node: "^999.0.0" } } }),
    nativeOk: stubTree("native-ok", { pty: realPty }),
    nativeGarbage: stubTree("native-garbage", { pty: { binding: "garbage", helper: "exec" } }),
    nativeNoExec: stubTree("native-helper-noexec", { pty: { binding: "real", helper: "noexec" } }),
    nativeNoHelper: stubTree("native-helper-missing", { pty: { binding: "real", helper: "none" } }),
    nativeAbsent: stubTree("native-absent"),
    nativeNoPtyhost: stubTree("native-no-ptyhost", { ptyhost: false }),
    nativeNoImport: stubTree("native-no-import", { ptyhost: 'import net from "node:net";\n' }),
    routeDeps: stubTree("route-deps", {
      installed: stubInstalled({ "node_modules/alpha": { version: "1.0.1", integrity: "sha512-alpha" } }),
      preflight: true,
    }),
  };
  const many = stubTree("deps-many", {
    lock: {
      ...STUB_LOCK,
      packages: Object.fromEntries([
        ["", { dependencies: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`p${i}`, "^1.0.0"])) }],
        ...Array.from({ length: 8 }, (_, i) => [`node_modules/p${i}`, { version: "1.0.0" }]),
      ]),
    },
  });
  const r = Object.fromEntries(
    await Promise.all(
      Object.entries({
        depsOk: [trees.depsOk, deps],
        depsVersion: [trees.depsVersion, deps],
        depsIntegrity: [trees.depsIntegrity, deps],
        depsMissing: [trees.depsMissing, deps],
        depsNoHidden: [trees.depsNoHidden, deps],
        depsNoModules: [trees.depsNoModules, deps],
        depsNoLock: [trees.depsNoLock, deps],
        depsLockStale: [trees.depsLockStale, deps],
        depsLockStaleBumped: [trees.depsLockStaleBumped, deps],
        depsOptionalDedupe: [trees.depsOptionalDedupe, deps],
        depsRootUnlocked: [trees.depsRootUnlocked, deps],
        depsTransitive: [trees.depsTransitive, deps],
        depsOrphanStale: [trees.depsOrphanStale, deps],
        depsMany: [many, deps],
        depsVersionDefault: [trees.depsVersion, undefined],
        enginesHigh: [trees.enginesHigh, nodeVersion],
        enginesHighBare: [trees.enginesHighBare, nodeVersion],
        enginesExact: [trees.enginesExact, nodeVersion],
        enginesRange: [trees.enginesRange, nodeVersion],
        nativeOk: [trees.nativeOk, native],
        nativeGarbage: [trees.nativeGarbage, native],
        nativeNoExec: [trees.nativeNoExec, native],
        nativeNoHelper: [trees.nativeNoHelper, native],
        nativeAbsent: [trees.nativeAbsent, native],
        nativeNoPtyhost: [trees.nativeNoPtyhost, native],
        nativeNoImport: [trees.nativeNoImport, native],
      }).map(async ([key, [rootDir, checks]]) => [key, await runRestartPreflight({ rootDir, env, ...(checks ? { checks } : {}) })]),
    ),
  );
  const show = (...keys) => JSON.stringify(Object.fromEntries(keys.map((key) => [key, r[key]])));

  // installed dependencies
  expect(
    "installed dependencies: a matching install passes, skipping dev, optional, devOptional, link, inBundle and other-os/cpu entries",
    r.depsOk.ok === true && !r.depsOk.warnings,
    show("depsOk"),
  );
  expect(
    "installed dependencies: a version mismatch is refused, naming both versions, remedy npm ci",
    r.depsVersion.ok === false && r.depsVersion.check === "installed dependencies" &&
      r.depsVersion.error === "node_modules does not match package-lock.json:\nalpha: package-lock.json has 1.0.0, node_modules has 1.0.1" &&
      r.depsVersion.remedy === "npm ci",
    show("depsVersion"),
  );
  expect(
    "installed dependencies: the same version with another integrity is refused (a nested entry)",
    r.depsIntegrity.ok === false &&
      /alpha\/node_modules\/nested@3\.0\.0: the installed copy's integrity differs/.test(r.depsIntegrity.error) &&
      r.depsIntegrity.remedy === "npm ci",
    show("depsIntegrity"),
  );
  expect(
    "installed dependencies: a lockfile entry npm never installed is refused",
    r.depsMissing.ok === false && r.depsMissing.error.endsWith(`\n${PTY_SPEC}@0.12.0 is not installed`),
    show("depsMissing"),
  );
  expect(
    "installed dependencies: no hidden lockfile (another package manager) only warns",
    r.depsNoHidden.ok === true && r.depsNoHidden.warnings?.length === 1 &&
      /^installed dependencies: node_modules has no \.package-lock\.json/.test(r.depsNoHidden.warnings[0]),
    show("depsNoHidden"),
  );
  expect(
    "installed dependencies: no node_modules at all is refused, remedy npm ci",
    r.depsNoModules.ok === false && /has no node_modules/.test(r.depsNoModules.error) && r.depsNoModules.remedy === "npm ci",
    show("depsNoModules"),
  );
  expect(
    "installed dependencies: no package-lock.json only warns",
    r.depsNoLock.ok === true && /there is no package-lock\.json/.test(r.depsNoLock.warnings?.[0] || ""),
    show("depsNoLock"),
  );
  expect(
    "installed dependencies: a dependency package.json dropped but the lock still lists (npm ci prunes it and what only it reaches) is not missed",
    r.depsLockStale.ok === true && !r.depsLockStale.warnings,
    show("depsLockStale"),
  );
  expect(
    "installed dependencies: with such a lock, a stale entry package.json still reaches is refused",
    r.depsLockStaleBumped.ok === false &&
      r.depsLockStaleBumped.error.endsWith("\nalpha: package-lock.json has 1.0.0, node_modules has 0.9.0"),
    show("depsLockStaleBumped"),
  );
  expect(
    "installed dependencies: a name in both dependencies and optionalDependencies (npm's optionalDedupe) is still compared",
    r.depsOptionalDedupe.ok === false && /alpha: package-lock\.json has 1\.0\.0, node_modules has 0\.9\.0/.test(r.depsOptionalDedupe.error),
    show("depsOptionalDedupe"),
  );
  expect(
    "installed dependencies: a package.json dependency the lock lacks warns (the rest still compared and matching)",
    r.depsRootUnlocked.ok === true &&
      r.depsRootUnlocked.warnings?.[0] === "installed dependencies: package.json names not-locked, which package-lock.json lacks (update it with npm install).",
    show("depsRootUnlocked"),
  );
  expect(
    "installed dependencies: a missing transitive entry, found by node's walk up to the root, is refused",
    r.depsTransitive.ok === false && r.depsTransitive.error.endsWith("\ngamma@4.0.0 is not installed"),
    show("depsTransitive"),
  );
  expect(
    "installed dependencies: an installed entry nothing reaches is still compared (npm ci rebuilds node_modules whole)",
    r.depsOrphanStale.ok === false && r.depsOrphanStale.error.endsWith("\norphan: package-lock.json has 1.0.0, node_modules has 0.9.0"),
    show("depsOrphanStale"),
  );
  expect(
    "installed dependencies: past five differences the rest are counted",
    r.depsMany.ok === false && r.depsMany.error.split("\n").length === 7 && r.depsMany.error.endsWith("\n…and 3 more"),
    show("depsMany"),
  );
  expect(
    "the default list reports a stale install as itself, with its remedy, ahead of the import failures in the same tree",
    r.depsVersionDefault.ok === false && r.depsVersionDefault.check === "installed dependencies" &&
      r.depsVersionDefault.remedy === "npm ci",
    show("depsVersionDefault"),
  );

  // node version
  expect(
    "node version: engines above this node is refused, naming both, remedy 'install Node ≥ … (see .nvmrc)'",
    r.enginesHigh.ok === false && r.enginesHigh.check === "node version" &&
      r.enginesHigh.error.includes(`is Node ${process.versions.node}; package.json engines.node wants >=999.0.0.`) &&
      r.enginesHigh.remedy === "install Node ≥ 999.0.0 (see .nvmrc)",
    show("enginesHigh"),
  );
  expect(
    "node version: `>= 999` (no .nvmrc) words its remedy as written",
    r.enginesHighBare.ok === false && r.enginesHighBare.remedy === "install Node ≥ 999",
    show("enginesHighBare"),
  );
  expect(
    "node version: exactly this node passes; a range other than >= is not checked",
    r.enginesExact.ok === true && r.enginesRange.ok === true,
    show("enginesExact", "enginesRange"),
  );

  // native terminal module
  expect(
    "native terminal module: the pty package ptyhost.js imports loads (a copy of the real binding) and its spawn-helper is executable",
    r.nativeOk.ok === true && !r.nativeOk.warnings,
    show("nativeOk"),
  );
  expect(
    `native terminal module: an unloadable binding is refused, remedy npm rebuild ${PTY_PACKAGE}`,
    r.nativeGarbage.ok === false && r.nativeGarbage.check === "native terminal module" &&
      r.nativeGarbage.error.startsWith(`could not load ${PTY_SPEC}: `) && /pty\.node/.test(r.nativeGarbage.error) &&
      r.nativeGarbage.remedy === `npm rebuild ${PTY_PACKAGE}`,
    show("nativeGarbage"),
  );
  if (process.platform === "darwin") {
    expect(
      "native terminal module (darwin): a spawn-helper without +x, or none beside the binding, is refused",
      [r.nativeNoExec, r.nativeNoHelper].every(
        (result) =>
          result.ok === false && /spawn-helper is missing or not executable/.test(result.error) &&
          result.remedy === `npm rebuild ${PTY_PACKAGE}`,
      ),
      show("nativeNoExec", "nativeNoHelper"),
    );
  }
  expect(
    "native terminal module: a package not installed at all is refused, remedy npm ci",
    r.nativeAbsent.ok === false && r.nativeAbsent.error.startsWith(`${PTY_SPEC} is not installed in `) &&
      r.nativeAbsent.remedy === "npm ci",
    show("nativeAbsent"),
  );
  expect(
    "native terminal module: no ptyhost.js is left to its import check; one naming no pty package warns",
    r.nativeNoPtyhost.ok === true && !r.nativeNoPtyhost.warnings && r.nativeNoImport.ok === true &&
      /^native terminal module: ptyhost\.js imports no pty package/.test(r.nativeNoImport.warnings?.[0] || ""),
    show("nativeNoPtyhost", "nativeNoImport"),
  );

  // The remedy through the CLI, runTargetPreflight and the route.
  const oldFormat = stubTree("old-format-cli", { nodeModules: false, lock: null });
  fs.writeFileSync(
    path.join(oldFormat, "restart-preflight.js"),
    'process.stderr.write(`Preflight failed for ${process.argv[2]}: server.js imports. Not restarting.\\nSyntaxError: probe\\n`);\n' +
      "process.exitCode = 1;\n",
  );
  // No restart-preflight.js of its own, an old server.js and a stale install:
  // checked by another copy, so by the import checks only.
  const staleOld = stubTree("stale-old", {
    installed: stubInstalled({ "node_modules/alpha": { version: "1.0.1", integrity: "sha512-alpha" } }),
  });
  predatesPreflight(staleOld, "server.js");
  const [cliDeps, targetGood, routeDeps, routeOld, cliStaleOld, routeStaleOld] = await Promise.all([
    run(trees.routeDeps, [preflightJs, trees.routeDeps]),
    runTargetPreflight({ rootDir: good, env }),
    postDefaultRoute(trees.routeDeps, execPlist, env),
    postDefaultRoute(oldFormat, execPlist, env),
    run(staleOld, [preflightJs, staleOld]),
    postDefaultRoute(staleOld, execPlist, env),
  ]);
  expect(
    "a target with no restart-preflight.js and a stale install is still refused as 'preflight support' (CLI fallback and route in process), never run",
    cliStaleOld.code === 1 && /: preflight support\. Not restarting\./.test(cliStaleOld.stderr) &&
      routeStaleOld.answer.check === "preflight support" && routeStaleOld.answer.remedy === "" &&
      routeStaleOld.kickstarts === 0 && !ran(staleOld, "server.js"),
    JSON.stringify({ cli: cliStaleOld.stderr.slice(0, 300), route: routeStaleOld.answer }),
  );
  expect(
    "CLI: a refusal with a remedy keeps the first line's shape and ends with 'Remedy: npm ci'",
    cliDeps.code === 1 &&
      cliDeps.stderr.startsWith(`Preflight failed for ${trees.routeDeps}: installed dependencies. Not restarting.\n`) &&
      cliDeps.stderr.endsWith("\nalpha: package-lock.json has 1.0.0, node_modules has 1.0.1\nRemedy: npm ci\n"),
    JSON.stringify(cliDeps),
  );
  expect(
    "runTargetPreflight: a pass carries the CLI's warnings",
    targetGood.ok === true && targetGood.warnings?.length === 1 && /^installed dependencies: there is no package-lock\.json/.test(targetGood.warnings[0]),
    JSON.stringify(targetGood),
  );
  expect(
    "route: the target CLI's remedy is answered on its own, not left in the detail; never kickstarted",
    routeDeps.answer.ok === false && routeDeps.answer.check === "installed dependencies" && routeDeps.answer.remedy === "npm ci" &&
      routeDeps.answer.detail === "node_modules does not match package-lock.json:\nalpha: package-lock.json has 1.0.0, node_modules has 1.0.1" &&
      routeDeps.kickstarts === 0,
    JSON.stringify(routeDeps),
  );
  expect(
    "route: a target CLI from before the remedy line answers its detail and an empty remedy",
    routeOld.answer.ok === false && routeOld.answer.check === "server.js imports" && routeOld.answer.detail === "SyntaxError: probe" &&
      routeOld.answer.remedy === "" && routeOld.kickstarts === 0,
    JSON.stringify(routeOld),
  );
}

// The plist's EnvironmentVariables (phase 1 increment 1.5): readLaunchAgentEnv,
// overlayLaunchAgentEnv's rules, its key list against config.js's, and the
// overlay end to end through the CLI's --plist, runTargetPreflight and the
// route's default preflight, on trees whose server.js first imports a stand-in
// that records the env its --import-check child got.
async function plistEnvChecks({ env, goodPlist }) {
  const sameEnv = (a, b) => JSON.stringify(Object.entries(a || {}).sort()) === JSON.stringify(Object.entries(b || {}).sort());
  if (!READS_PLISTS) {
    console.log("  (not macOS: no plutil, so readLaunchAgentEnv's read and the CLI, route and preflight.sh overlays are skipped)");
  }
  {
    const envPlist = writePlist(path.join(TMP, "env.plist"), process.execPath, "server.js",
      { PORT: "3777", REPORT_VIEWER_FX_PLIST: "a <b> & 'c'", FX_COUNT: 7 });
    const malformed = path.join(TMP, "malformed.plist");
    fs.writeFileSync(malformed, "<plist><dict><key>EnvironmentVariables</key>");
    const [read, none, noEnv, broken] = await Promise.all([
      readLaunchAgentEnv(envPlist),
      readLaunchAgentEnv(path.join(TMP, "no.plist")),
      readLaunchAgentEnv(goodPlist),
      readLaunchAgentEnv(malformed),
    ]);
    if (READS_PLISTS) expect(
      "readLaunchAgentEnv: the plist's EnvironmentVariables, string values only",
      sameEnv(read, { PORT: "3777", REPORT_VIEWER_FX_PLIST: "a <b> & 'c'" }),
      JSON.stringify(read),
    );
    expect(
      "readLaunchAgentEnv: no plist, a plist without EnvironmentVariables, or an unreadable one is {}",
      sameEnv(none, {}) && sameEnv(noEnv, {}) && sameEnv(broken, {}),
      JSON.stringify({ none, noEnv, broken }),
    );
  }
  {
    const caller = {
      PATH: "/usr/bin", PORT: "1", REPORT_VIEWER_STATE_DIR: "/fx/probe-state", SCRIPTORIUM_MODE: "probe",
      REPORT_VIEWER_LEAK_SWEEP: "", REPORT_VIEWER_FX: "caller",
    };
    const callerBefore = JSON.stringify(caller);
    const top = overlayLaunchAgentEnv(caller, {
      PORT: "3777", REPORTS_DIR: "/fx/reports", REPORT_VIEWER_FX: "plist", SCRIPTORIUM_FX_NEW: "new",
    });
    expect(
      "overlay: the plist's keys land on top (a non-isolation key replaces the caller's); its PORT never replaces " +
        "the caller's, and a knob it leaves out (STATE_DIR, MODE) keeps the caller's value",
      top.PORT === "1" && top.REPORTS_DIR === "/fx/reports" && top.REPORT_VIEWER_FX === "plist" &&
        top.SCRIPTORIUM_FX_NEW === "new" && top.REPORT_VIEWER_STATE_DIR === "/fx/probe-state" &&
        top.SCRIPTORIUM_MODE === "probe" && top.PATH === "/usr/bin",
      JSON.stringify(top),
    );
    expect(
      "overlay: a caller with no PORT takes the plist's",
      overlayLaunchAgentEnv({ PATH: "/usr/bin" }, { PORT: "3777" }).PORT === "3777",
    );
    const pinned = overlayLaunchAgentEnv(caller, {
      SCRIPTORIUM_STATE_DIR: "/fx/live-state", REPORT_VIEWER_MODE: "primary", SCRIPTORIUM_LEAK_SWEEP: "1",
      REPORT_VIEWER_WORKTREES_ROOT: "/fx/worktrees",
    });
    expect(
      "overlay: one spelling of an isolation key the caller set (either spelling, \"\" included) never reaches the child; " +
        "one the caller left unset does",
      pinned.REPORT_VIEWER_STATE_DIR === "/fx/probe-state" && !("SCRIPTORIUM_STATE_DIR" in pinned) &&
        pinned.SCRIPTORIUM_MODE === "probe" && !("REPORT_VIEWER_MODE" in pinned) &&
        pinned.REPORT_VIEWER_LEAK_SWEEP === "" && !("SCRIPTORIUM_LEAK_SWEEP" in pinned) &&
        pinned.REPORT_VIEWER_WORKTREES_ROOT === "/fx/worktrees",
      JSON.stringify(pinned),
    );
    const conflict = overlayLaunchAgentEnv(caller, { REPORT_VIEWER_STATE_DIR: "/fx/a", SCRIPTORIUM_STATE_DIR: "/fx/b" });
    const equalPair = overlayLaunchAgentEnv(caller, { REPORT_VIEWER_STATE_DIR: "/fx/a", SCRIPTORIUM_STATE_DIR: "/fx/a" });
    const unpinned = overlayLaunchAgentEnv({ PATH: "/usr/bin" }, { SCRIPTORIUM_MODE: "dev", REPORT_VIEWER_MODE: "primary" });
    expect(
      "overlay: a plist that sets two different spellings of an isolation key hands the child both, over the caller's pin " +
        "(config.js's fold then refuses them); an equal pair stays out of a pinned knob",
      conflict.REPORT_VIEWER_STATE_DIR === "/fx/a" && conflict.SCRIPTORIUM_STATE_DIR === "/fx/b" &&
        unpinned.SCRIPTORIUM_MODE === "dev" && unpinned.REPORT_VIEWER_MODE === "primary" &&
        equalPair.REPORT_VIEWER_STATE_DIR === "/fx/probe-state" && !("SCRIPTORIUM_STATE_DIR" in equalPair),
      JSON.stringify({ conflict, equalPair, unpinned }),
    );
    const odd = overlayLaunchAgentEnv(caller, { FX_COUNT: 7, FX_NULL: null, FX_FLAG: true });
    const nullPlist = overlayLaunchAgentEnv(caller, null);
    expect(
      "overlay: a non-string plist value is skipped; it returns a new object and changes neither input",
      !("FX_COUNT" in odd) && !("FX_NULL" in odd) && !("FX_FLAG" in odd) && JSON.stringify(caller) === callerBefore &&
        nullPlist !== caller && JSON.stringify(nullPlist) === callerBefore,
      JSON.stringify(odd),
    );
    const emptyEnvFile = path.join(TMP, "empty-plist-checks.env");
    fs.writeFileSync(emptyEnvFile, "");
    const keysRun = spawnSync(process.execPath, ["--input-type=module"], {
      input: `const c = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, "config.js")).href)});\n` +
        "process.stdout.write(JSON.stringify(c.ENV_ALIAS_ISOLATION_KEYS));\n",
      encoding: "utf8",
      env: { ...isolatedEnv(TMP), REPORT_VIEWER_ENV_FILES: emptyEnvFile },
      timeout: 30000,
    });
    expect(
      "ISOLATION_ENV_KEYS (this file's import-free copy) equals config.js's ENV_ALIAS_ISOLATION_KEYS",
      keysRun.status === 0 && keysRun.stdout === JSON.stringify(ISOLATION_ENV_KEYS),
      `${keysRun.stdout} ${String(keysRun.stderr).slice(0, 300)}`,
    );
  }

  // End to end: each scenario its own tree, so they run side by side.
  const RECORD = "ENV-RECORD.json";
  const recordTree = (name) => makeTree(name, (dir) => {
    fs.writeFileSync(
      path.join(dir, "record-env.js"),
      'import fs from "node:fs";\n' +
        'const names = ["PORT", "REPORT_VIEWER_STATE_DIR", "SCRIPTORIUM_STATE_DIR", "REPORT_VIEWER_FX_PLIST"];\n' +
        `fs.writeFileSync(new URL("./${RECORD}", import.meta.url), ` +
        "JSON.stringify(Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))));\n",
    );
    edit(dir, "server.js", (source) => `import "./record-env.js";\n${source}`);
  });
  const recorded = (dir) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, RECORD), "utf8"));
    } catch {
      return null;
    }
  };
  const liveState = path.join(TMP, "plist-live-state");
  const conflictA = path.join(TMP, "plist-state-a");
  const conflictB = path.join(TMP, "plist-state-b");
  const passVars = { PORT: "3777", SCRIPTORIUM_STATE_DIR: liveState, REPORT_VIEWER_FX_PLIST: "from-plist" };
  const conflictVars = { REPORT_VIEWER_STATE_DIR: conflictA, SCRIPTORIUM_STATE_DIR: conflictB };
  const passPlist = writePlist(path.join(TMP, "pass-env.plist"), process.execPath, "server.js", passVars);
  const conflictPlist = writePlist(path.join(TMP, "conflict-env.plist"), process.execPath, "server.js", conflictVars);
  const trees = Object.fromEntries(
    [
      "cliPass", "cliBare", "cliConflict", "cliFlagFirst", "cliNoValue", "targetPass", "targetConflict", "routePass",
      "routeConflict", "shPass", "shConflict",
    ].map((name) => [name, recordTree(`plist-env-${name}`)]),
  );
  // scripts/preflight.sh finds the checkout through ProgramArguments[1]: each
  // tree its own plist, with the pass or the conflict env.
  const shPlist = (name, envVars) =>
    writePlist(path.join(TMP, `sh-${name}-env.plist`), process.execPath, path.join(trees[name], "server.js"), envVars);
  const cli = (dir, ...args) => run(dir, [path.join(dir, "restart-preflight.js"), ...args]);
  // The caller's isolation, as the CLI child gets it: run() and isolatedEnv(dir).
  const callerSaw = (dir) => ({ PORT: "1", REPORT_VIEWER_STATE_DIR: path.join(dir, "state"), SCRIPTORIUM_STATE_DIR: null });
  const sawPlistPass = (dir) => sameEnv(recorded(dir), { ...callerSaw(dir), REPORT_VIEWER_FX_PLIST: "from-plist" });
  const sawConflict = (dir) => sameEnv(recorded(dir), {
    PORT: "1", REPORT_VIEWER_STATE_DIR: conflictA, SCRIPTORIUM_STATE_DIR: conflictB, REPORT_VIEWER_FX_PLIST: null,
  });
  const CONFLICT = "SCRIPTORIUM_STATE_DIR vs REPORT_VIEWER_STATE_DIR";
  // runTargetPreflight takes the env already read: plutil's read of the plists
  // on darwin, elsewhere the dicts they were written from, so its overlay is
  // checked on every platform.
  const [passPlistEnv, conflictPlistEnv] = READS_PLISTS
    ? await Promise.all([readLaunchAgentEnv(passPlist), readLaunchAgentEnv(conflictPlist)])
    : [passVars, conflictVars];
  const [cliPass, cliBare, cliConflict, cliFlagFirst, cliNoValue, targetPass, targetConflict, routePass, routeConflict,
    shPass, shConflict] =
    await Promise.all([
      cli(trees.cliPass, trees.cliPass, "--plist", passPlist),
      cli(trees.cliBare, trees.cliBare),
      cli(trees.cliConflict, trees.cliConflict, "--plist", conflictPlist),
      cli(trees.cliFlagFirst, "--plist", passPlist, trees.cliFlagFirst),
      cli(trees.cliNoValue, trees.cliNoValue, "--plist"),
      runTargetPreflight({ rootDir: trees.targetPass, env: isolatedEnv(trees.targetPass), plistEnv: passPlistEnv }),
      runTargetPreflight({ rootDir: trees.targetConflict, env: isolatedEnv(trees.targetConflict), plistEnv: conflictPlistEnv }),
      postDefaultRoute(trees.routePass, passPlist, isolatedEnv(trees.routePass)),
      postDefaultRoute(trees.routeConflict, conflictPlist, isolatedEnv(trees.routeConflict)),
      // Off darwin it reads no plist, so it would check this checkout instead.
      READS_PLISTS && runPreflightSh(shPlist("shPass", passPlistEnv), trees.shPass),
      READS_PLISTS && runPreflightSh(shPlist("shConflict", conflictPlistEnv), trees.shConflict),
    ]);
  const untouched = [liveState, conflictA, conflictB, ...Object.values(trees).map((dir) => path.join(dir, "state"))]
    .every((dir) => !fs.existsSync(dir));
  if (READS_PLISTS) expect(
    "CLI --plist: the import-check child gets the plist's keys, but the caller's PORT and state dir (the plist's " +
      "PORT and its one STATE_DIR spelling never reach it); it passes",
    cliPass.code === 0 && cliPass.stdout.includes(`Preflight passed for ${trees.cliPass} (`) && sawPlistPass(trees.cliPass),
    JSON.stringify({ cliPass, saw: recorded(trees.cliPass) }).slice(0, 800),
  );
  expect(
    "CLI without --plist: no overlay (the caller's env only)",
    cliBare.code === 0 && sameEnv(recorded(trees.cliBare), { ...callerSaw(trees.cliBare), REPORT_VIEWER_FX_PLIST: null }),
    JSON.stringify(recorded(trees.cliBare)),
  );
  if (READS_PLISTS) expect(
    "CLI --plist: a plist that sets two different STATE_DIR spellings is refused as server.js imports (config.js's " +
      "fold), the child having got both",
    cliConflict.code === 1 &&
      cliConflict.stderr.includes(`Preflight failed for ${trees.cliConflict}: server.js imports. Not restarting.`) &&
      cliConflict.stderr.includes(CONFLICT) && sawConflict(trees.cliConflict),
    JSON.stringify({ cliConflict, saw: recorded(trees.cliConflict) }).slice(0, 800),
  );
  expect(
    "CLI: --plist may come before the app dir",
    cliFlagFirst.code === 0 && cliFlagFirst.stdout.includes(`Preflight passed for ${trees.cliFlagFirst} (`) &&
      (!READS_PLISTS || sawPlistPass(trees.cliFlagFirst)),
    JSON.stringify({ cliFlagFirst, saw: recorded(trees.cliFlagFirst) }).slice(0, 800),
  );
  expect(
    "CLI: --plist without a path is refused, nothing run",
    cliNoValue.code === 1 && cliNoValue.stderr.includes("--plist needs the LaunchAgent plist's path.") &&
      recorded(trees.cliNoValue) === null,
    JSON.stringify(cliNoValue),
  );
  expect(
    "runTargetPreflight plistEnv: the target CLI's checks run under the overlay (pass: the caller's port and state dir)",
    targetPass.ok === true && sawPlistPass(trees.targetPass),
    JSON.stringify({ targetPass, saw: recorded(trees.targetPass) }).slice(0, 800),
  );
  expect(
    "runTargetPreflight plistEnv: a plist's fold conflict is a refusal as server.js imports",
    targetConflict.ok === false && targetConflict.check === "server.js imports" && targetConflict.error.includes(CONFLICT) &&
      sawConflict(trees.targetConflict),
    JSON.stringify(targetConflict).slice(0, 800),
  );
  if (READS_PLISTS) expect(
    "route: the default preflight reads the plist's env; a fold conflict it introduces is refused before any kickstart",
    routeConflict.answer.ok === false && routeConflict.answer.check === "server.js imports" &&
      routeConflict.answer.detail.includes(CONFLICT) && routeConflict.kickstarts === 0 && sawConflict(trees.routeConflict),
    JSON.stringify(routeConflict).slice(0, 800),
  );
  if (READS_PLISTS) expect(
    "route: a plist without a conflict passes under the overlay and kickstarts once (ok path unchanged)",
    routePass.answer.ok === true && routePass.answer.bootId === "boot-serving" && routePass.kickstarts === 1 &&
      sawPlistPass(trees.routePass),
    JSON.stringify({ routePass, saw: recorded(trees.routePass) }).slice(0, 800),
  );
  if (READS_PLISTS) expect(
    "preflight.sh run_restart_preflight <plist>: the target's CLI checks under the plist's env (--plist): a plist " +
      "without a conflict passes with the caller's port and state dir, one whose STATE_DIR spellings differ is refused",
    shPass.code === 0 && shPass.stdout.includes(`Preflight passed for ${trees.shPass} (`) && sawPlistPass(trees.shPass) &&
      shConflict.code !== 0 &&
      shConflict.stderr.includes(`Preflight failed for ${trees.shConflict}: server.js imports. Not restarting.`) &&
      shConflict.stderr.includes(CONFLICT) && sawConflict(trees.shConflict),
    JSON.stringify({ shPass, shConflict, saw: [recorded(trees.shPass), recorded(trees.shConflict)] }).slice(0, 900),
  );
  expect("plist env: no state dir was created (the plist's, the conflict's or the callers')", untouched);
}

// Supervision (phase 1 increment 1.5): isServiceSupervised over a stub
// `launchctl print` (as darwin through its platform seam, so its parsing is
// checked on every platform; and once the real one, read-only, on a fictional
// label), the unsupported answer, and the boot line. Nothing here can
// kickstart: the route's kickstart is always the harness's counter.
async function supervisionChecks() {
  const uid = process.getuid();
  const execCalls = [];
  const stubExec = (stdout, error = null) => (file, args, _options, done) => {
    execCalls.push([file, ...args]);
    setTimeout(() => done(error, stdout, ""), 1);
  };
  const notFound = Object.assign(new Error("Could not find service \"probe.label\" in domain"), { code: 113 });
  const printed = (pidLine) =>
    `gui/${uid}/probe.label = {\n\tactive count = 1\n\tstate = running\n\tenvironment = {\n` +
    "\t\tXPC_SERVICE_NAME => probe.label\n\t}\n\n" + `${pidLine}\tforks = 0\n}\n`;
  const [own, other, nestedOnly, notRunning, missing, throwing, givenPid] = await Promise.all([
    isServiceSupervised("probe.label", { platform: "darwin", exec: stubExec(printed(`\tpid = ${process.pid}\n`)) }),
    isServiceSupervised("probe.label", { platform: "darwin", exec: stubExec(printed(`\tpid = ${process.pid + 1}\n`)) }),
    isServiceSupervised("probe.label", { platform: "darwin", exec: stubExec(printed(`\t\tpid = ${process.pid}\n`)) }),
    isServiceSupervised("probe.label", { platform: "darwin", exec: stubExec(printed("")) }),
    isServiceSupervised("probe.label", { platform: "darwin", exec: stubExec("", notFound) }),
    isServiceSupervised("probe.label", {
      platform: "darwin",
      exec: () => {
        throw new Error("spawn EAGAIN");
      },
    }),
    isServiceSupervised("probe.label", { platform: "darwin", pid: 4242, exec: stubExec(printed("\tpid = 4242\n")) }),
  ]);
  expect(
    "isServiceSupervised: only a top-level `pid = <this pid>` line of `launchctl print gui/<uid>/<label>` is supervised",
    own === true && givenPid === true && other === false && nestedOnly === false && notRunning === false &&
      missing === false && throwing === false &&
      JSON.stringify(execCalls[0]) === JSON.stringify(["launchctl", "print", `gui/${uid}/probe.label`]),
    JSON.stringify({ own, other, nestedOnly, notRunning, missing, throwing, givenPid, first: execCalls[0] }),
  );
  const asked = execCalls.length;
  const offDarwin = await isServiceSupervised("probe.label", { platform: "linux", exec: stubExec(printed(`\tpid = ${process.pid}\n`)) });
  const noLabel = await isServiceSupervised("", { platform: "darwin", exec: stubExec(printed(`\tpid = ${process.pid}\n`)) });
  expect(
    "isServiceSupervised: off darwin, or with no label, false without running launchctl",
    offDarwin === false && noLabel === false && execCalls.length === asked,
  );
  const savedXpc = process.env.XPC_SERVICE_NAME;
  process.env.XPC_SERVICE_NAME = "probe.label";
  const xpcOnly = await isServiceSupervised("probe.label", { platform: "darwin", exec: stubExec("", notFound) });
  if (savedXpc === undefined) delete process.env.XPC_SERVICE_NAME;
  else process.env.XPC_SERVICE_NAME = savedXpc;
  // The real launchctl, read-only, on a label nothing loads.
  const real = await isServiceSupervised(`local.scriptorium-probe.none-${process.pid}`);
  expect(
    "isServiceSupervised: XPC_SERVICE_NAME naming the label is not supervision; a label launchd doesn't know is false",
    xpcOnly === false && real === false,
    JSON.stringify({ xpcOnly, real }),
  );
  expect(
    "serviceBootLine: `[boot] service label=<L> supervised=<yes|no>` (yes only for true)",
    serviceBootLine("local.scriptorium-probe.a", true) === "[boot] service label=local.scriptorium-probe.a supervised=yes" &&
      serviceBootLine("local.scriptorium-probe.a", false) === "[boot] service label=local.scriptorium-probe.a supervised=no" &&
      serviceBootLine("local.scriptorium-probe.a", "yes") === "[boot] service label=local.scriptorium-probe.a supervised=no",
  );

  const UNSUPPORTED =
    "Not running under the service probe.label; restart with scripts/server.sh restart, or install it with scripts/service.sh install.";
  expect("restartUnsupportedReason names the label, the restart script and the installer", restartUnsupportedReason("probe.label") === UNSUPPORTED);
  for (const [label, supervised] of [
    ["a primary launchd does not run under its label", false],
    ["a seam that throws", async () => {
      throw new Error("launchctl exploded");
    }],
    ["a truthy non-boolean answer (\"yes\")", "yes"],
    ["the default seam (the real launchctl print, read-only) for a label this process is not", "default"],
  ]) {
    const { calls, post } = routeHarness({ preflightResult: { ok: true }, supervised });
    const answer = await post();
    await sleep(60);
    expect(
      `route: ${label} answers unsupported (a skip an old tab toasts; code not_supervised, error = reason), never preflighted or kickstarted`,
      answer.ok === false && answer.skipped === true && answer.unsupported === true && answer.reason === UNSUPPORTED &&
        answer.code === "not_supervised" && answer.error === UNSUPPORTED &&
        !("bootId" in answer) && calls.preflight === 0 && calls.kickstart === 0 &&
        (supervised === "default" || JSON.stringify(calls.supervised) === JSON.stringify(["probe.label"])),
      JSON.stringify({ answer, calls }),
    );
  }
}

async function main() {
  const good = makeTree("good");
  const missingExport = makeTree("missing-export", (dir) =>
    edit(dir, "boot-timing.js", (s) => s.replace("export function watchBootSettle", "export function watchBootSettleRenamed")),
  );
  const syntax = makeTree("syntax", (dir) => edit(dir, "server.js", (s) => `${s}\n}}} not javascript\n`));
  const missingModule = makeTree("missing-module", (dir) => fs.rmSync(path.join(dir, "http-resilient.js")));
  const loadThrow = makeTree("load-throw", (dir) =>
    edit(dir, "atomic-json.js", (s) => `${s}\nthrow new Error("preflight-probe-load-boom");\n`),
  );
  const withPlugins = makeTree("plugins-dir", (dir) => addFixturePlugin(dir));
  const pluginLink = REAL_PLUGIN_INDEX
    ? makeTree("plugin-link", (dir) =>
      addFixturePlugin(dir, 'import { notAnFsExport } from "node:fs";\nexport function register() {\n  return notAnFsExport;\n}\n'))
    : null;
  const badPtyhost = makeTree("bad-ptyhost", (dir) => edit(dir, "ptyhost.js", (s) => `${s}\nconst = ;\n`));
  const cswapTree = (name, mutate) => (HAS_CSWAP ? makeTree(name, mutate) : null);
  const badRunner = cswapTree("bad-runner", (dir) => edit(dir, "claude-session-runner.js", (s) => `${s}\nfunction (\n`));
  // encodeJsonFrame: imported by ptyhost.js, not by anything in server.js's graph.
  const ptyhostLink = makeTree("ptyhost-link", (dir) =>
    edit(dir, "ptyhost-protocol.js", (s) => s.replace("export function encodeJsonFrame", "export function encodeJsonFrameRenamed")),
  );
  // A bad named import in the runner itself: nothing in server.js's graph sees it.
  const runnerLink = cswapTree("runner-link", (dir) =>
    edit(dir, "claude-session-runner.js", (s) =>
      s.replace('import { spawn } from "node:child_process";',
        'import { spawn } from "node:child_process";\nimport { notAnAtomicJsonExport } from "./atomic-json.js";'),
    ),
  );
  // server.js's graph imports the gateway too (plugins/index.js imports the
  // cswap-accounts plugin, whose server/index.js provides the
  // claude.inferenceGateway service, 3.18), so its faults are refused as
  // "server.js imports", before the runner's check.
  const gatewaySyntax = cswapTree("gateway-syntax", (dir) => edit(dir, GATEWAY, (s) => `${s}\nfunction ( {\n`));
  const gatewayLink = cswapTree("gateway-link", (dir) =>
    edit(dir, GATEWAY, (s) =>
      s.replace("export function createClaudeInferenceGateway", "export function createClaudeInferenceGatewayRenamed"),
    ),
  );
  // Trees whose entries predate the preflight. None has restart-preflight.js,
  // like a checkout from before it landed.
  const oldServer = makeTree("old-server", (dir) => {
    predatesPreflight(dir, "server.js");
    fs.rmSync(path.join(dir, "restart-preflight.js"));
  });
  const commentOnly = makeTree("exit-in-comment", (dir) => predatesPreflight(dir, "server.js", { exitInComment: true }));
  const oldPtyhost = makeTree("old-ptyhost", (dir) => predatesPreflight(dir, "ptyhost.js"));
  const noPtyhost = makeTree("no-ptyhost", (dir) => fs.rmSync(path.join(dir, "ptyhost.js")));
  // Without the plugin and its two root entries, as a published tree (its
  // plugins/index.js lines dropped, as plugins-index --write would).
  const noEntries = makeTree("no-optional-entries", (dir) => {
    for (const file of OPTIONAL_ENTRIES) fs.rmSync(path.join(dir, file), { force: true });
    fs.rmSync(path.join(dir, "plugins", "cswap-accounts"), { recursive: true, force: true });
    edit(dir, "plugins/index.js", (s) => s.split("\n").filter((line) => !line.includes("cswap_accounts")).join("\n"));
  });
  // The plugin present, its runner entry gone: an incomplete tree, never skipped.
  const pluginNoRunner = cswapTree("plugin-no-runner", (dir) => fs.rmSync(path.join(dir, "claude-session-runner.js")));
  // No directory from config/ up holds both package.json and server.js.
  const rootless = makeTree("rootless", (dir) => fs.rmSync(path.join(dir, "server.js")));

  const [goodRun, goodCheck, exportRun, exportCheck, syntaxRun, moduleRun, throwRun] = await Promise.all([
    run(good, ["server.js", "--import-check"]),
    run(good, ["--check", "server.js"]),
    run(missingExport, ["server.js", "--import-check"]),
    run(missingExport, ["--check", "server.js"]),
    run(syntax, ["server.js", "--import-check"]),
    run(missingModule, ["server.js", "--import-check"]),
    run(loadThrow, ["server.js", "--import-check"]),
  ]);

  expect("good tree: --import-check exits 0", goodRun.code === 0 && goodCheck.code === 0, goodRun.stderr.slice(0, 400));
  expect(
    "it stops right after the imports: no [boot] mark",
    !goodRun.stdout.includes("[boot]"),
    goodRun.stdout.slice(0, 200),
  );
  expect(
    "it stops before the shim rewrite and the store restores: no .viewer-bin, no state dir",
    !fs.existsSync(path.join(good, ".viewer-bin")) && !fs.existsSync(path.join(good, "state")),
  );
  expect(
    "a missing named export: node --check passes it, --import-check fails it",
    exportCheck.code === 0 && exportRun.code !== 0 && /does not provide an export named 'watchBootSettle'/.test(exportRun.stderr),
    exportRun.stderr.slice(0, 300),
  );
  expect("a syntax error in server.js itself fails it", syntaxRun.code !== 0 && /SyntaxError/.test(syntaxRun.stderr), syntaxRun.stderr.slice(0, 300));
  expect("a missing module fails it", moduleRun.code !== 0 && /ERR_MODULE_NOT_FOUND|Cannot find module/.test(moduleRun.stderr), moduleRun.stderr.slice(0, 300));
  expect("a throw at module load fails it", throwRun.code !== 0 && /preflight-probe-load-boom/.test(throwRun.stderr), throwRun.stderr.slice(0, 300));

  const [pluginsRun, pluginLinkRun] = await Promise.all([
    run(withPlugins, ["server.js", "--import-check"]),
    pluginLink ? run(pluginLink, ["server.js", "--import-check"]) : null,
  ]);
  const realPlugins = path.join(ROOT, "plugins");
  const uncopied = fs.existsSync(realPlugins)
    ? fs.readdirSync(realPlugins, { recursive: true }).filter((rel) => !fs.existsSync(path.join(withPlugins, "plugins", rel)))
    : [];
  expect(
    `a tree with a plugins/ dir (${fs.existsSync(realPlugins) ? "the checkout's, copied," : "none in the checkout;"} plus a fixture plugin): --import-check exits 0`,
    pluginsRun.code === 0 && uncopied.length === 0 && fs.existsSync(path.join(withPlugins, "plugins", FIXTURE_PLUGIN, "server", "index.js")),
    `${pluginsRun.stderr.slice(0, 400)} uncopied: ${uncopied.join(", ")}`,
  );
  if (pluginLink) {
    expect(
      "a plugin is in server.js's static graph (imported from plugins/index.js): a missing named export in it fails --import-check",
      pluginLinkRun.code !== 0 && /does not provide an export named 'notAnFsExport'/.test(pluginLinkRun.stderr),
      pluginLinkRun.stderr.slice(0, 300),
    );
  }

  const env = isolatedEnv(TMP);
  // In process, the trees above (node_modules symlinked to the shared install)
  // get the import checks only, so a drifted install cannot redden this probe;
  // the install checks have their own stub trees below.
  const importOnly = { env, checks: IMPORT_CHECKS };
  const [
    okResult,
    exportResult,
    ptyhostResult,
    runnerResult,
    ptyhostLinkResult,
    gatewaySyntaxResult,
    gatewayLinkResult,
    gatewayLinkSyntaxOnly,
    runnerLinkResult,
    oldServerResult,
    commentOnlyResult,
    oldPtyhostResult,
    noPtyhostResult,
    noEntriesResult,
    pluginNoRunnerResult,
    rootlessResult,
    hung,
  ] = await Promise.all([
    runRestartPreflight({ rootDir: good, ...importOnly }),
    runRestartPreflight({ rootDir: missingExport, ...importOnly }),
    runRestartPreflight({ rootDir: badPtyhost, ...importOnly }),
    HAS_CSWAP ? runRestartPreflight({ rootDir: badRunner, ...importOnly }) : null,
    runRestartPreflight({ rootDir: ptyhostLink, ...importOnly }),
    HAS_CSWAP ? runRestartPreflight({ rootDir: gatewaySyntax, ...importOnly }) : null,
    HAS_CSWAP ? runRestartPreflight({ rootDir: gatewayLink, ...importOnly }) : null,
    HAS_CSWAP ? run(gatewayLink, ["--check", "claude-session-runner.js"]) : null,
    HAS_CSWAP ? runRestartPreflight({ rootDir: runnerLink, ...importOnly }) : null,
    runRestartPreflight({ rootDir: oldServer, ...importOnly }),
    runRestartPreflight({ rootDir: commentOnly, ...importOnly }),
    runRestartPreflight({ rootDir: oldPtyhost, ...importOnly }),
    runRestartPreflight({ rootDir: noPtyhost, ...importOnly }),
    runRestartPreflight({ rootDir: noEntries, ...importOnly }),
    HAS_CSWAP ? runRestartPreflight({ rootDir: pluginNoRunner, ...importOnly }) : null,
    runRestartPreflight({ rootDir: rootless, env, checks: [{ label: "config.js imports", args: ["config.js"] }] }),
    runRestartPreflight({
      rootDir: good,
      env,
      timeoutMs: 300,
      checks: [{ label: "hung check", args: ["-e", "setInterval(() => {}, 1000)"] }],
    }),
  ]);
  expect(
    "runRestartPreflight: ok on the good tree, every check run",
    okResult.ok === true && okResult.checks?.length === IMPORT_CHECKS.length &&
      JSON.stringify(okResult.skipped ?? []) ===
        JSON.stringify(OPTIONAL_ENTRIES.filter((file) => !fs.existsSync(path.join(ROOT, file))).map((file) => IMPORT_CHECKS.find((c) => c.file === file)?.label)),
    JSON.stringify(okResult),
  );
  expect(
    "it import-checks server.js and the spawned entries, and each real entry present carries the exit line",
    ["server.js", "ptyhost.js", "claude-session-runner.js"].every(
      (file) =>
        IMPORT_CHECKS.some((c) => c.args.join(" ") === `${file} --import-check`) &&
        (!fs.existsSync(path.join(ROOT, file)) && OPTIONAL_ENTRIES.includes(file) ||
          fs.readFileSync(path.join(ROOT, file), "utf8").split("\n").includes(IMPORT_CHECK_EXIT)),
    ) && IMPORT_CHECKS.some((c) => c.args.includes("claude-session-hook.js")),
  );
  expect(
    "exactly the plugin's two root entries are optional rows, each naming its own file and the plugin; server.js and ptyhost.js never are",
    JSON.stringify(IMPORT_CHECKS.filter((c) => c.optional === true).map((c) => c.file)) === JSON.stringify(OPTIONAL_ENTRIES) &&
      IMPORT_CHECKS.filter((c) => c.optional === true).every((c) => c.args.includes(c.file) && c.plugin === "cswap-accounts") &&
      IMPORT_CHECKS.filter((c) => /^(server|ptyhost)\.js /.test(c.label)).every((c) => c.optional !== true),
    JSON.stringify(IMPORT_CHECKS),
  );
  expect(
    "a tree without the plugin and its two root entries (a published tree) passes, both rows listed as skipped and every other check run",
    noEntriesResult.ok === true && noEntriesResult.checks?.length === IMPORT_CHECKS.length &&
      JSON.stringify(noEntriesResult.skipped) === JSON.stringify(OPTIONAL_ENTRIES.map((file) => IMPORT_CHECKS.find((c) => c.file === file).label)),
    JSON.stringify(noEntriesResult),
  );
  if (HAS_CSWAP) expect(
    "with the plugin present, a missing claude-session-runner.js is run and refused, never skipped",
    pluginNoRunnerResult.ok === false && pluginNoRunnerResult.check === "claude-session-runner.js imports",
    JSON.stringify(pluginNoRunnerResult),
  );
  expect(
    "the default list runs the three install checks first, then the import checks",
    JSON.stringify(PREFLIGHT_CHECKS.map((c) => c.label)) ===
      JSON.stringify(["node version", "installed dependencies", "native terminal module", ...IMPORT_CHECKS.map((c) => c.label)]),
    JSON.stringify(PREFLIGHT_CHECKS.map((c) => c.label)),
  );
  // The exit's position, parsed: the first top-level statement that is not an
  // import is exactly IMPORT_CHECK_EXIT (verifyImportCheckExit's line scan is
  // the cheap, import-free version of this; okResult above shows it accepts
  // these headers).
  for (const check of IMPORT_CHECKS.filter((c) => c.args.includes("--import-check"))) {
    const file = check.args[0];
    if (check.optional === true && !fs.existsSync(path.join(ROOT, file))) continue;
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    const { body } = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
    const at = body.findIndex((node) => node.type !== "ImportDeclaration");
    const exit = body[at];
    expect(
      `${file}: only imports above the exit, and the exit is exactly IMPORT_CHECK_EXIT`,
      at > 0 && exit.type === "IfStatement" && source.slice(exit.start, exit.end) === IMPORT_CHECK_EXIT,
      JSON.stringify({ at, type: exit?.type, text: exit && source.slice(exit.start, exit.end) }),
    );
  }
  expect(
    "a missing export: refused as 'server.js imports', the message kept, no stack frames",
    exportResult.ok === false &&
      exportResult.check === "server.js imports" &&
      /does not provide an export named/.test(exportResult.error) &&
      !/\n\s+at /.test(exportResult.error) &&
      !/Node\.js v\d/.test(exportResult.error),
    JSON.stringify(exportResult),
  );
  expect(
    "a broken ptyhost.js (outside server.js's graph) is refused by name",
    ptyhostResult.ok === false && ptyhostResult.check === "ptyhost.js imports" && /SyntaxError/.test(ptyhostResult.error),
    JSON.stringify(ptyhostResult),
  );
  if (HAS_CSWAP) expect(
    "a broken claude-session-runner.js is refused by name",
    runnerResult.ok === false && runnerResult.check === "claude-session-runner.js imports",
    JSON.stringify(runnerResult),
  );
  expect(
    "a link error only ptyhost.js sees (a renamed ptyhost-protocol export) is refused as 'ptyhost.js imports'",
    ptyhostLinkResult.ok === false && ptyhostLinkResult.check === "ptyhost.js imports" &&
      /does not provide an export named 'encodeJsonFrame'/.test(ptyhostLinkResult.error),
    JSON.stringify(ptyhostLinkResult),
  );
  if (HAS_CSWAP) expect(
    "a syntax error in claude-inference-gateway.js is refused through server.js's graph",
    gatewaySyntaxResult.ok === false && gatewaySyntaxResult.check === "server.js imports" &&
      /SyntaxError/.test(gatewaySyntaxResult.error),
    JSON.stringify(gatewaySyntaxResult),
  );
  if (HAS_CSWAP) expect(
    "a renamed gateway export: --check on the runner passes it, the import check refuses it through server.js's graph",
    gatewayLinkSyntaxOnly.code === 0 && gatewayLinkResult.ok === false &&
      gatewayLinkResult.check === "server.js imports" &&
      /does not provide an export named 'createClaudeInferenceGateway'/.test(gatewayLinkResult.error),
    JSON.stringify({ syntaxOnly: gatewayLinkSyntaxOnly.code, gatewayLinkResult }),
  );
  if (HAS_CSWAP) expect(
    "a bad named import in claude-session-runner.js itself is refused as 'claude-session-runner.js imports'",
    runnerLinkResult.ok === false && runnerLinkResult.check === "claude-session-runner.js imports" &&
      /does not provide an export named 'notAnAtomicJsonExport'/.test(runnerLinkResult.error),
    JSON.stringify(runnerLinkResult),
  );
  expect(
    "a server.js without the --import-check exit is refused as 'preflight support' and never run",
    oldServerResult.ok === false && oldServerResult.check === "preflight support" &&
      /server\.js in .* has no --import-check exit/.test(oldServerResult.error) && !ran(oldServer, "server.js"),
    JSON.stringify({ oldServerResult, ran: ran(oldServer, "server.js") }),
  );
  expect(
    "the exit only inside a comment does not count: refused, never run",
    commentOnlyResult.ok === false && commentOnlyResult.check === "preflight support" && !ran(commentOnly, "server.js"),
    JSON.stringify(commentOnlyResult),
  );
  expect(
    "a ptyhost.js without the exit is refused as 'preflight support' and never run (it would start a daemon)",
    oldPtyhostResult.ok === false && oldPtyhostResult.check === "preflight support" &&
      /ptyhost\.js in .* has no --import-check exit/.test(oldPtyhostResult.error) && !ran(oldPtyhost, "ptyhost.js"),
    JSON.stringify(oldPtyhostResult),
  );
  expect(
    "a missing ptyhost.js is refused as 'ptyhost.js imports' (broken tree, not 'preflight support')",
    noPtyhostResult.ok === false && noPtyhostResult.check === "ptyhost.js imports" && /ptyhost\.js is missing/.test(noPtyhostResult.error),
    JSON.stringify(noPtyhostResult),
  );
  expect("a hung check times out and is refused", hung.ok === false && /timed out/.test(hung.error), JSON.stringify(hung));
  expect(
    "a module whose checkout root cannot be found is refused, naming where the walk-up started",
    rootlessResult.ok === false &&
      rootlessResult.error.includes(`cannot locate the checkout root from ${path.join(fs.realpathSync(rootless), "config")}`),
    JSON.stringify(rootlessResult),
  );

  // --- the exit's position ----------------------------------------------------
  // Code above the exit would run under --import-check before the exit stops it:
  // each stand-in's would leave a marker, so "never run" is checked too.
  const lateExits = {
    "below a statement": `import fs from "node:fs";\n${MARK_RAN}\n${IMPORT_CHECK_EXIT}\n`,
    "on an import's line": `import fs from "node:fs"; ${MARK_RAN}\n${IMPORT_CHECK_EXIT}\n`,
    "below a dynamic import": `await import("node:fs").then((fs) => { ${MARK_RAN} });\n${IMPORT_CHECK_EXIT}\n`,
    "only inside a block comment": `/*\n${IMPORT_CHECK_EXIT}\n*/\nimport fs from "node:fs";\n${MARK_RAN}\n`,
  };
  const lateResults = await Promise.all(
    Object.entries(lateExits).map(async ([name, source], i) => {
      const dir = entryTree(`late-exit-${i}`, source);
      const result = await runRestartPreflight({ rootDir: dir, env, checks: ENTRY_CHECKS });
      return { name, result, ran: ran(dir, "entry.mjs") };
    }),
  );
  for (const { name, result, ran: didRun } of lateResults) {
    expect(
      `an exit ${name} is refused as 'preflight support' and never run`,
      result.ok === false && result.check === "preflight support" &&
        /has code above its --import-check exit \(line \d+\)/.test(result.error) && !didRun,
      JSON.stringify({ result, didRun }),
    );
  }
  // The real runner with its exit moved below its first statement.
  const lateRunner = cswapTree("late-exit-runner", (dir) =>
    edit(dir, "claude-session-runner.js", (s) => {
      const lines = s.split("\n").filter((line) => line !== IMPORT_CHECK_EXIT);
      lines.splice(lines.findIndex((line) => line.startsWith("const UUID")) + 1, 0, IMPORT_CHECK_EXIT);
      return lines.join("\n");
    }),
  );
  const lateRunnerResult = lateRunner && await runRestartPreflight({ rootDir: lateRunner, ...importOnly });
  if (HAS_CSWAP) expect(
    "claude-session-runner.js with its exit moved below `const UUID = …` is refused as 'preflight support'",
    lateRunnerResult.ok === false && lateRunnerResult.check === "preflight support" &&
      /claude-session-runner\.js in .* has code above its --import-check exit \(line \d+\)/.test(lateRunnerResult.error),
    JSON.stringify(lateRunnerResult),
  );
  // Every shape the scan accepts above the exit; the code after the exit (which
  // would leave the marker) never runs.
  const header = entryTree(
    "header-shapes",
    "#!/usr/bin/env node\n" +
      "/* A block comment\n   over lines. */\n" +
      "// A line comment.\n\n" +
      'import "node:path";\n' +
      'import fs, {\n  existsSync, // a trailing comment\n  readFileSync as read,\n} from "node:fs";\n' +
      'import * as os from "node:os"; // trailing\n' +
      `${IMPORT_CHECK_EXIT}\n` +
      `if (existsSync && read && os) ${MARK_RAN}\n`,
  );
  const headerResult = await runRestartPreflight({ rootDir: header, env, checks: ENTRY_CHECKS });
  expect(
    "comments, a shebang, side-effect, one-line and multi-line imports above the exit are accepted; the body never runs",
    headerResult.ok === true && !ran(header, "entry.mjs"),
    JSON.stringify(headerResult),
  );
  const nodeMissing = await runRestartPreflight({ rootDir: good, ...importOnly, nodeBin: path.join(TMP, "no-such-node") });
  expect(
    "a missing node binary is refused as 'node binary' (not as broken code), never a throw",
    nodeMissing.ok === false && nodeMissing.check === "node binary" && nodeMissing.error.includes("no-such-node"),
    JSON.stringify(nodeMissing),
  );
  const dirMissing = await runRestartPreflight({ rootDir: path.join(TMP, "no-such-dir"), ...importOnly });
  expect(
    "a missing app directory is refused as 'app directory'",
    dirMissing.ok === false && dirMissing.check === "app directory",
    JSON.stringify(dirMissing),
  );
  expect(
    "summarizeCheckError drops stack frames and the Node trailer, and caps the length",
    summarizeCheckError("file:///x.js:1\nboom\n\nSyntaxError: bad\n    at a (b:1)\n    at c (d:2)\n\nNode.js v26.0.0\n") ===
      "file:///x.js:1\nboom\n\nSyntaxError: bad" && summarizeCheckError("x".repeat(5000), 100).length === 101,
  );

  const preflightJs = path.join(ROOT, "restart-preflight.js");
  // scripts/preflight.sh runs "$ROOT_DIR/restart-preflight.js" with a logical
  // pwd, so a checkout reached through a symlinked directory must still check.
  const linkedRoot = path.join(TMP, "linked-checkout");
  fs.symlinkSync(ROOT, linkedRoot);
  const [cliGood, cliBad, cliLinked, cliOld] = await Promise.all([
    run(good, [preflightJs, good]),
    run(missingExport, [preflightJs, missingExport]),
    run(missingExport, [path.join(linkedRoot, "restart-preflight.js"), missingExport]),
    run(oldServer, [preflightJs, oldServer]),
  ]);
  expect("CLI: exit 0 and says it passed", cliGood.code === 0 && /Preflight passed/.test(cliGood.stdout), cliGood.stderr.slice(0, 300));
  expect(
    "CLI: a pass prints its warnings on stderr (no package-lock.json here), and the real ptyhost.js names its pty package",
    cliGood.stderr.trim() ===
      "Preflight warning: installed dependencies: there is no package-lock.json, so node_modules was not compared with it.",
    cliGood.stderr.slice(0, 400),
  );
  expect(
    "CLI: exit 1 naming the failing check",
    cliBad.code === 1 && /Preflight failed .*server\.js imports\. Not restarting\./.test(cliBad.stderr),
    cliBad.stderr.slice(0, 300),
  );
  expect(
    "CLI through a symlinked directory still runs the checks (never a silent exit 0)",
    cliLinked.code === 1 && /Preflight failed .*server\.js imports/.test(cliLinked.stderr),
    JSON.stringify({ code: cliLinked.code, stdout: cliLinked.stdout.slice(0, 200), stderr: cliLinked.stderr.slice(0, 200) }),
  );
  expect(
    "CLI (this checkout's copy) against a checkout that predates the preflight: exit 1 'preflight support', never run",
    cliOld.code === 1 && /Preflight failed .*: preflight support\. Not restarting\./.test(cliOld.stderr) &&
      !ran(oldServer, "server.js"),
    JSON.stringify({ code: cliOld.code, stderr: cliOld.stderr.slice(0, 300) }),
  );

  // --- scripts/preflight.sh: whose checks run --------------------------------
  // A target with its own restart-preflight.js: that copy runs (it is a stub
  // here that only says so, then passes), not this checkout's.
  const ownChecks = makeTree("own-checks", (dir) =>
    fs.writeFileSync(
      path.join(dir, "restart-preflight.js"),
      'process.stdout.write(`TARGET-CHECKS ${process.argv[2]}\\nPreflight passed for ${process.argv[2]} (0ms).\\n`);\n',
    ),
  );
  // A copy that exits 0 without running anything (truncated, its CLI moved out).
  const silentChecks = makeTree("silent-checks", (dir) =>
    fs.writeFileSync(path.join(dir, "restart-preflight.js"), "process.exitCode = 0;\n"),
  );
  // Off darwin preflight.sh reads no plist, so it would check this checkout,
  // never the plist's.
  if (READS_PLISTS) {
    const [shGood, shOwn, shOld, shSilent] = await Promise.all([
      runPreflightSh(writePlist(path.join(TMP, "sh-good.plist"), process.execPath, path.join(good, "server.js")), good),
      runPreflightSh(writePlist(path.join(TMP, "sh-own.plist"), process.execPath, path.join(ownChecks, "server.js")), ownChecks),
      runPreflightSh(writePlist(path.join(TMP, "sh-old.plist"), process.execPath, path.join(oldServer, "server.js")), oldServer),
      runPreflightSh(writePlist(path.join(TMP, "sh-silent.plist"), process.execPath, path.join(silentChecks, "server.js")), silentChecks),
    ]);
    expect(
      "preflight.sh: the plist's checkout passes",
      shGood.code === 0 && shGood.stdout.includes(`Preflight passed for ${good}`),
      JSON.stringify(shGood),
    );
    expect(
      "preflight.sh: runs the target checkout's own restart-preflight.js, pointed at it",
      shOwn.code === 0 && shOwn.stdout.startsWith(`TARGET-CHECKS ${ownChecks}\n`),
      JSON.stringify(shOwn),
    );
    expect(
      "preflight.sh: a target copy that exits 0 without its pass line is refused",
      shSilent.code !== 0 && /exited without reporting a result; not restarting\./.test(shSilent.stderr),
      JSON.stringify(shSilent),
    );
    expect(
      "preflight.sh: a target with no restart-preflight.js gets this checkout's copy, which refuses it unrun",
      shOld.code !== 0 && /preflight support\. Not restarting\./.test(shOld.stderr) && !ran(oldServer, "server.js"),
      JSON.stringify(shOld),
    );
  } else {
    console.log("  (not macOS: no PlistBuddy, so preflight.sh's checks of the plist's checkout are skipped)");
  }

  // --- the node binary the route checks under --------------------------------
  const plistNode = path.join(TMP, "plist-node");
  const plistNodeLog = path.join(TMP, "plist-node.log");
  // A stand-in for the plist's /opt/homebrew/bin/node: logs each run, then
  // execs this node, so the log proves which binary the checks ran under.
  fs.writeFileSync(plistNode, `#!/bin/sh\necho "$*" >> '${plistNodeLog}'\nexec '${process.execPath}' "$@"\n`);
  fs.chmodSync(plistNode, 0o755);
  const goodPlist = writePlist(path.join(TMP, "good.plist"), plistNode);
  const stalePlist = writePlist(path.join(TMP, "stale.plist"), path.join(TMP, "removed-keg", "bin", "node"));
  if (!READS_PLISTS) {
    console.log("  (not macOS: no PlistBuddy, so readLaunchAgentNodeBin's read and the route's plist node are skipped)");
  }
  if (READS_PLISTS) expect(
    "readLaunchAgentNodeBin: the plist's ProgramArguments[0]",
    (await readLaunchAgentNodeBin(goodPlist)) === plistNode,
  );
  expect(
    "readLaunchAgentNodeBin: no plist falls back to process.execPath",
    (await readLaunchAgentNodeBin(path.join(TMP, "no.plist"))) === process.execPath,
  );
  fs.writeFileSync(path.join(TMP, "empty.plist"), '<?xml version="1.0"?><plist version="1.0"><dict/></plist>');
  expect(
    "readLaunchAgentNodeBin: a plist without ProgramArguments falls back to process.execPath",
    (await readLaunchAgentNodeBin(path.join(TMP, "empty.plist"))) === process.execPath,
  );
  if (READS_PLISTS) {
    const { answer, kickstarts } = await postDefaultRoute(good, goodPlist, env);
    const ran = fs.existsSync(plistNodeLog) ? fs.readFileSync(plistNodeLog, "utf8") : "";
    expect(
      "route: the default preflight runs the target's own CLI under the plist's node, not process.execPath " +
        "(with --no-running-terminals: the route passes its own running-terminal list, 5.12)",
      answer.ok === true && kickstarts === 1 &&
        ran.trim() === `${path.join(good, "restart-preflight.js")} ${good} --no-running-terminals`,
      JSON.stringify({ answer, ran }),
    );
  }
  if (READS_PLISTS) {
    const { answer, kickstarts } = await postDefaultRoute(good, stalePlist, env);
    expect(
      "route: a plist node that is gone (removed keg) is refused as 'node binary', never kickstarted",
      answer.ok === false && answer.check === "node binary" && /removed-keg/.test(answer.detail) &&
        answer.error === "The node binary check failed; the server was not restarted." && kickstarts === 0,
      JSON.stringify(answer),
    );
  }
  {
    // A tree with no restart-preflight.js predates the preflight (main rolled
    // back past it): the route's in-memory checks refuse it, never boot it.
    const { answer, kickstarts } = await postDefaultRoute(oldServer, goodPlist, env);
    expect(
      "route: a tree that predates the preflight is refused as 'preflight support', never run or kickstarted",
      answer.ok === false && answer.check === "preflight support" && /no --import-check exit/.test(answer.detail) &&
        kickstarts === 0 && !ran(oldServer, "server.js"),
      JSON.stringify(answer),
    );
  }

  // --- the plist's env (phase 1 increment 1.5) --------------------------------
  // launchd hands the new server the plist's EnvironmentVariables, so the checks
  // run under them, overlaid on the caller's env: a fold conflict the plist
  // introduces is refused before any kickstart, while the caller's isolation
  // (its port, its temp state dir) holds.
  await plistEnvChecks({ env, goodPlist });

  // --- the route follows the TARGET's own check list -------------------------
  // Trees whose restart-preflight.js lists other checks than this copy's
  // (the running server's in-memory PREFLIGHT_CHECKS).
  const ptyhostCheck = '{ label: "ptyhost.js imports", args: ["ptyhost.js", IMPORT_CHECK_FLAG] },';
  const renamedEntry = makeTree("renamed-entry", (dir) => {
    fs.renameSync(path.join(dir, "ptyhost.js"), path.join(dir, "pty-daemon.js"));
    edit(dir, "restart-preflight.js", (s) =>
      mustReplace(s, ptyhostCheck, '{ label: "pty-daemon.js imports", args: ["pty-daemon.js", IMPORT_CHECK_FLAG] },'),
    );
  });
  const addedEntry = makeTree("added-entry", (dir) => {
    fs.writeFileSync(
      path.join(dir, "new-daemon.js"),
      'import { encodeJsonFrameMissing } from "./ptyhost-protocol.js";\n\n' +
        `${IMPORT_CHECK_EXIT}\nencodeJsonFrameMissing();\n`,
    );
    edit(dir, "restart-preflight.js", (s) =>
      mustReplace(
        s,
        ptyhostCheck,
        `${ptyhostCheck}\n  { label: "new-daemon.js imports", args: ["new-daemon.js", IMPORT_CHECK_FLAG] },`,
      ),
    );
  });
  const crashingCli = makeTree("crashing-cli", (dir) =>
    edit(dir, "restart-preflight.js", (s) => `${s}\nthrow new Error("preflight-probe-cli-boom");\n`),
  );
  const hungCli = path.join(TMP, "hung-cli");
  fs.mkdirSync(hungCli);
  fs.writeFileSync(path.join(hungCli, "restart-preflight.js"), "setInterval(() => {}, 1000);\n");
  const execPlist = writePlist(path.join(TMP, "exec.plist"), process.execPath);
  // Its own trees, so it runs beside this section (awaited below, where a throw
  // reaches main's catch; the no-op catch only keeps it from being unhandled).
  const installRun = installChecks({ env, preflightJs, execPlist, good });
  installRun.catch(() => {});
  const [renamedHere, addedHere, renamedRoute, addedRoute, crashingRoute, hungResult, silentRoute] = await Promise.all([
    runRestartPreflight({ rootDir: renamedEntry, ...importOnly }),
    runRestartPreflight({ rootDir: addedEntry, ...importOnly }),
    postDefaultRoute(renamedEntry, execPlist, env),
    postDefaultRoute(addedEntry, execPlist, env),
    postDefaultRoute(crashingCli, execPlist, env),
    runTargetPreflight({ rootDir: hungCli, env, timeoutMs: 300 }),
    postDefaultRoute(silentChecks, execPlist, env),
  ]);
  expect(
    "route: an entry the target's own checks rename passes (this copy's checks would refuse a missing ptyhost.js)",
    renamedHere.ok === false && renamedHere.check === "ptyhost.js imports" &&
      renamedRoute.answer.ok === true && renamedRoute.kickstarts === 1,
    JSON.stringify({ renamedHere, renamedRoute }),
  );
  expect(
    "route: a failing entry the target's own checks add is refused by its name (this copy's checks pass the tree)",
    addedHere.ok === true && addedRoute.answer.ok === false && addedRoute.answer.check === "new-daemon.js imports" &&
      /does not provide an export named 'encodeJsonFrameMissing'/.test(addedRoute.answer.detail) &&
      !/\n\s+at /.test(addedRoute.answer.detail) && addedRoute.kickstarts === 0,
    JSON.stringify({ addedHere, addedRoute }),
  );
  expect(
    "route: a target copy that crashes is refused as 'preflight' with its error, never kickstarted",
    crashingRoute.answer.ok === false && crashingRoute.answer.check === "preflight" &&
      /preflight-probe-cli-boom/.test(crashingRoute.answer.detail) && crashingRoute.kickstarts === 0,
    JSON.stringify(crashingRoute),
  );
  expect(
    "route: a target copy that exits 0 without its pass line is refused as 'preflight', never kickstarted",
    silentRoute.answer.ok === false && silentRoute.answer.check === "preflight" &&
      /exited 0 without reporting a result/.test(silentRoute.answer.detail) && silentRoute.kickstarts === 0,
    JSON.stringify(silentRoute),
  );
  expect(
    "runTargetPreflight: a hung target CLI times out as a refusal",
    hungResult.ok === false && hungResult.check === "preflight" && /timed out after 300ms/.test(hungResult.error),
    JSON.stringify(hungResult),
  );

  await installRun;

  // --- the POST /api/server/restart handler ----------------------------------
  // Only the primary restarts (config.js IS_PRIMARY_INSTANCE, phase 1
  // increment 1.3); the skip names the mode and its reason for the toast.
  {
    const notPrimary = [
      [
        "an explicit dev instance",
        { isPrimary: false, instance: { mode: "dev", reason: "SCRIPTORIUM_MODE=dev" } },
        "Restart only applies to the primary instance (this one is dev: SCRIPTORIUM_MODE=dev).",
      ],
      [
        "an inferred dev instance (a worktree boot, MODE unset: 2.11)",
        { isPrimary: false, instance: { mode: "dev", reason: "SCRIPTORIUM_MODE unset, a linked git worktree" } },
        "Restart only applies to the primary instance (this one is dev: SCRIPTORIUM_MODE unset, a linked git worktree).",
      ],
      [
        "a probe instance",
        { isPrimary: false, instance: { mode: "probe", reason: "SCRIPTORIUM_MODE=probe" } },
        "Restart only applies to the primary instance (this one is probe: SCRIPTORIUM_MODE=probe).",
      ],
      ["an unwired caller (no isPrimary: fails closed)", {}, "Restart only applies to the primary instance."],
      ["a truthy non-boolean isPrimary", { isPrimary: "true" }, "Restart only applies to the primary instance."],
    ];
    for (const [label, instanceOptions, reason] of notPrimary) {
      const { calls, post } = routeHarness({ preflightResult: { ok: true }, instanceOptions });
      const answer = await post();
      await sleep(40);
      expect(
        `route: ${label} is skipped with its reason (code not_primary, error = reason), never asked about supervision, preflighted or kickstarted`,
        answer.skipped === true && answer.ok === false && answer.reason === reason && !("unsupported" in answer) &&
          answer.code === "not_primary" && answer.error === reason &&
          calls.supervised.length === 0 && calls.preflight === 0 && calls.kickstart === 0,
        JSON.stringify({ answer, calls }),
      );
    }
    expect(
      "restartSkippedReason: a mode without a reason, and a non-string mode",
      restartSkippedReason({ mode: "dev" }) === "Restart only applies to the primary instance (this one is dev)." &&
        restartSkippedReason({ mode: 7, reason: "x" }) === "Restart only applies to the primary instance.",
    );
  }
  await supervisionChecks();
  {
    const { calls, post } = routeHarness({ preflightResult: { ok: false, check: "server.js imports", error: "SyntaxError: x" } });
    const answer = await post();
    await sleep(80);
    expect(
      "route: a refusal answers ok:false, code preflight_failed, with the check and detail (and an empty remedy), and never kickstarts",
      answer.ok === false && answer.code === "preflight_failed" && answer.check === "server.js imports" && answer.detail === "SyntaxError: x" &&
        answer.remedy === "" &&
        answer.error === "The server.js imports check failed; the server was not restarted." &&
        !answer.skipped && calls.kickstart === 0,
      JSON.stringify(answer),
    );
    await post();
    expect("route: after a refusal the next click runs the preflight again", calls.preflight === 2 && calls.kickstart === 0);
  }
  {
    const { calls, post } = routeHarness({
      preflightResult: { ok: false, check: "installed dependencies", error: "alpha: …", remedy: "npm ci" },
    });
    const answer = await post();
    expect(
      "route: a refusal's remedy is answered beside its detail",
      answer.ok === false && answer.check === "installed dependencies" && answer.remedy === "npm ci" && calls.kickstart === 0,
      JSON.stringify(answer),
    );
  }
  {
    const { calls, post } = routeHarness({ preflightResult: { ok: true, warnings: ["installed dependencies: probe warning"] } });
    const answer = await post();
    await sleep(80);
    expect(
      "route: a pass's warnings are logged, and it still restarts",
      answer.ok === true && calls.kickstart === 1 &&
        calls.warns.includes("[restart] preflight warning: installed dependencies: probe warning"),
      JSON.stringify({ answer, calls }),
    );
  }
  {
    // 5.12: the route's own list of running terminals against the target
    // tree's ptyhost protocol range (read from its ptyhost-protocol.js).
    const { calls, post } = routeHarness({
      preflightResult: { ok: true },
      rootDir: ROOT,
      hostProtocols: () => [{ id: "cccccccc-1111", hostProtocol: 99 }, { id: "dddddddd-2222", hostProtocol: 1 }],
    });
    const answer = await post();
    await sleep(80);
    const warned = calls.warns.filter((line) => line.startsWith("[restart] preflight warning: running terminals: "));
    expect(
      "route: a running terminal outside the target's protocol range is one logged warning naming it, and it still restarts",
      answer.ok === true && calls.kickstart === 1 && warned.length === 1 && warned[0].includes("cccccccc (v99)") &&
        !warned[0].includes("dddddddd"),
      JSON.stringify({ answer, calls }),
    );
    const quiet = routeHarness({ preflightResult: { ok: true }, rootDir: ROOT, hostProtocols: () => [{ id: "dddddddd-2222", hostProtocol: 1 }] });
    const quietAnswer = await quiet.post();
    const broken = routeHarness({ preflightResult: { ok: true }, rootDir: ROOT, hostProtocols: () => { throw new Error("probe"); } });
    const brokenAnswer = await broken.post();
    await sleep(80);
    expect(
      "route: in-range terminals, or a list that throws, add no warning and never refuse",
      quietAnswer.ok === true && brokenAnswer.ok === true && quiet.calls.kickstart === 1 && broken.calls.kickstart === 1 &&
        !quiet.calls.warns.length && !broken.calls.warns.length,
      JSON.stringify({ quiet: quiet.calls, broken: broken.calls }),
    );
    const routeSource = fs.readFileSync(path.join(ROOT, "restart-preflight.js"), "utf8");
    expect(
      "route: its default preflight tells the target CLI to skip the HTTP read of the same list",
      /runTargetPreflight\(\{ rootDir: dir, nodeBin, env, plistEnv, skipRunningTerminals: true \}\)/.test(routeSource),
    );
  }
  {
    const { calls, post } = routeHarness({ preflightResult: { ok: true } });
    const [a, b] = await Promise.all([post(), post()]);
    expect("route: the kickstart waits until after the answer", calls.kickstart === 0);
    await sleep(80);
    const late = await post();
    await sleep(80);
    expect(
      "route: success answers the serving bootId; concurrent clicks share one preflight and one kickstart",
      a.ok === true && a.restarting === true && a.bootId === "boot-serving" && b.bootId === "boot-serving" &&
        late.ok === true && calls.preflight === 1 && calls.kickstart === 1 && calls.label === "probe.label" &&
        calls.dir === "/some/checkout",
      JSON.stringify({ a, b, late, calls }),
    );
    expect(
      "route: every click asks whether this process is the label's running job",
      JSON.stringify(calls.supervised) === JSON.stringify(["probe.label", "probe.label", "probe.label"]),
      JSON.stringify(calls.supervised),
    );
  }
  {
    const { calls, post } = routeHarness({ preflightResult: { ok: true }, kickstartError: new Error("launchctl: no such service") });
    const first = await post();
    await sleep(80);
    const retry = await post();
    await sleep(80);
    expect(
      "route: a failed kickstart lets the next click run the preflight and kickstart again",
      first.ok === true && retry.ok === true && calls.preflight === 2 && calls.kickstart === 2 &&
        calls.errors.some((line) => /kickstart failed: launchctl: no such service/.test(line)),
      JSON.stringify({ first, retry, calls }),
    );
  }
  {
    const { calls, post } = routeHarness({ preflightResult: { ok: true }, retryAfterMs: 60 });
    await post();
    await sleep(30);
    await post();
    const sharedCalls = { ...calls };
    await sleep(150);
    await post();
    await sleep(60);
    expect(
      "route: still alive retryAfterMs after its kickstart, the next click starts over",
      sharedCalls.preflight === 1 && calls.preflight === 2 && calls.kickstart === 2,
      JSON.stringify({ sharedCalls, calls }),
    );
  }
  {
    const { calls, post } = routeHarness({ preflightResult: new Error("preflight exploded") });
    const answer = await post();
    expect(
      "route: a throwing preflight is a refusal (never a 500, never a kickstart)",
      answer.ok === false && /preflight exploded/.test(answer.detail) && calls.kickstart === 0,
      JSON.stringify(answer),
    );
  }

  // --- the hard-coded label is gone (phase 1 increment 1.5) --------------------
  // config.js SERVICE_LABEL names it (SCRIPTORIUM_SERVICE_LABEL); no production
  // module (server, shims, FE) spells out a per-person label (com.<login>.report-viewer,
  // the shape hard-coded before 1.5).
  {
    const personLabel = /\b(?:com|org|net|io|dev|me)\.[A-Za-z0-9_-]+\.report-viewer\b/;
    const holders = listFiles([...SERVER_GLOBS, ...CJS_GLOBS, ...FE_GLOBS], { cwd: ROOT })
      .filter((file) => personLabel.test(fs.readFileSync(path.join(ROOT, file), "utf8")));
    const serverSource = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
    // The Restart route is core's since phase 3 increment 3.17: server.js mounts
    // it whatever the requests plugin's state, and the plugin names no label.
    const requestsSources = listFiles(["plugins/requests/server/**/*.js"], { cwd: ROOT })
      .map((file) => fs.readFileSync(path.join(ROOT, file), "utf8"));
    expect(
      "no server, shim or FE module spells out a launchd label: server.js mounts createRestartRoute with config.js " +
        "SERVICE_LABEL (the requests plugin names neither), and logs the boot line through the route's own seam",
      holders.length === 0 && /\blaunchdLabel:\s*SERVICE_LABEL,/.test(serverSource) &&
        /app\.post\("\/api\/server\/restart",\s*createRestartRoute\(\{/.test(serverSource) &&
        requestsSources.length > 0 &&
        requestsSources.every((text) => !/\b(?:createRestartRoute|launchdLabel|SERVICE_LABEL)\b/.test(text)) &&
        /isServiceSupervised\(SERVICE_LABEL\)\s*\.then\(\(supervised\) => serverLog\.raw\(serviceBootLine\(SERVICE_LABEL, supervised\)\)\)/
          .test(serverSource),
      holders.join(", "),
    );
  }
}

try {
  await main();
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
finish("probe-restart-preflight");
