#!/usr/bin/env node
// Native pty module evaluation (phase 5 increment 5.25a). Installs one candidate
// pty package and checks it on this machine's Node, platform and arch:
//
//   node scripts/eval-node-pty.mjs <pkg@version> [--json] [--skip-probe] [--ci]
//   e.g. node-pty@1.1.0, @homebridge/node-pty-prebuilt-multiarch@0.14.1
//
// The candidate goes into its own temp prefix (npm install, scripts run as the
// package defines them), never into this checkout's lockfile. npm, the
// candidate's install scripts and the probe run on the Node running this script.
// Checks:
//   install     npm install of the candidate succeeded
//   prebuilt    no compile: neither node-gyp's output (build/Makefile,
//               build/config.gypi) nor build/Release/obj.target is present (a
//               post-install may delete obj.target after a compile, so it alone
//               is not proof)
//   fd          typeof pty.spawn(...).fd === "number" (ptyhost.js writes to it)
//   spawn-helper  every spawn-helper the package ships is executable (macOS uses
//               it to spawn; elsewhere there is none to check)
//   spawn, echo, resize, kill  a /bin/sh round trip in a child process
//   probe       `scripts/probe-all.sh ptyhost-input` with the candidate swapped
//               in under the name the app imports (--skip-probe skips it)
// It prints one line per check and exits 0 when all pass, 1 when any fails and 2
// on a usage error or a refusal.
//
// The probe swap renames node_modules/@homebridge/node-pty-prebuilt-multiarch
// aside, links the candidate there for the probe's run and restores it (on exit,
// SIGINT, SIGTERM and SIGHUP; a SIGKILL leaves it, and the next run refuses
// until it is put back). So it refuses unless node_modules is this checkout's own
// real directory (How to run step 3: a worktree's symlink to the root install is
// replaced by its own `npm ci` first), and refuses the main checkout (the live
// install) except in a GitHub Actions run given --ci
// (.github/workflows/node-pty-eval.yml). The main checkout is told by its .git
// directory (a linked worktree has a .git file), never by git, whose GIT_DIR a
// hook or alias run from a worktree would inherit.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// The specifier the app imports (ptyhost.js, terminal-host.js, the session runner).
export const APP_PTY_PACKAGE = "@homebridge/node-pty-prebuilt-multiarch";

// "<name>@<version>" -> {name, version}; a scoped name keeps its leading "@". The
// version is a registry version, range or dist-tag: never a path, URL or
// link:/file: spec, which npm would install (and run scripts in) outside the prefix.
export function parseSpec(spec) {
  const at = typeof spec === "string" ? spec.lastIndexOf("@") : -1;
  if (at <= 0 || at === spec.length - 1) return null;
  const name = spec.slice(0, at);
  const version = spec.slice(at + 1);
  if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)) return null;
  if (!/^[0-9A-Za-z.^~<>=|* -]+$/.test(version) || version.trim() !== version) return null;
  return { name, version };
}

// Why this checkout's node_modules must not be touched, or null when it may be.
export function refusal({ exists, isSymlink, real, expected, isMainCheckout, ci, githubActions }) {
  if (!exists) return "node_modules is missing: give this worktree its own install first (How to run step 3)";
  if (isSymlink) {
    return "node_modules is a symlink (to the root install): `rm node_modules` (no -r) and `npm ci` in this worktree first";
  }
  if (real !== expected) return `node_modules resolves to ${real}, not this checkout's own directory`;
  if (isMainCheckout && !(ci && githubActions)) {
    return "this is the main checkout (its node_modules is the live install): run in a worktree with its own install";
  }
  return null;
}

// Why the swap target is not in its original state (an earlier run was killed
// mid-swap, or another run holds it), or null. `entries` are the names in the
// target's parent directory; `targetIsLink` is lstat(target).isSymbolicLink().
export function swapRefusal({ base, entries, targetIsLink }) {
  const leftovers = entries.filter((name) => name.startsWith(`${base}.eval-`));
  if (targetIsLink || leftovers.length) {
    return `an eval swap is in progress or was left behind (${[targetIsLink ? `${base} is a symlink` : "", ...leftovers]
      .filter(Boolean).join(", ")}): if no eval is running, remove the ${base} link and rename ` +
      `${base}.eval-orig-<pid> back to ${base}, then delete ${base}.eval-lock`;
  }
  return null;
}

function checkoutState(ci) {
  const nodeModules = path.join(ROOT, "node_modules");
  const lstat = (file) => {
    try {
      return fs.lstatSync(file);
    } catch {
      return null;
    }
  };
  const stat = lstat(nodeModules);
  return {
    exists: stat !== null,
    isSymlink: stat?.isSymbolicLink() ?? false,
    real: stat ? fs.realpathSync(nodeModules) : null,
    expected: path.join(fs.realpathSync(ROOT), "node_modules"),
    // Only a linked worktree's .git is a file; a directory, or none, is not one.
    isMainCheckout: !lstat(path.join(ROOT, ".git"))?.isFile(),
    ci,
    githubActions: process.env.GITHUB_ACTIONS === "true",
  };
}

function findFiles(dir, name, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules") findFiles(full, name, out);
    else if (entry.name === name) out.push(full);
  }
  return out;
}

const executable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// npm (a `#!/usr/bin/env node` script) and probe-all.sh's `node` resolve through
// PATH: put this Node first, so the install scripts' ABI and the probe's daemons
// are the ones the result is labelled with.
const childEnv = (extra = {}) => ({
  ...process.env, ...extra, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`,
});

// The spawn/echo/resize/kill round trip, in a child so a native crash is a failed
// check, not a dead script. The script goes over stdin (never argv) and the
// package dir in the env; the child prints one JSON line.
const ROUND_TRIP = `
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const out = {};
const done = () => { process.stdout.write(JSON.stringify(out)); process.exit(0); };
setTimeout(() => { out.timeout = true; done(); }, 15000).unref();
try {
  const pty = require(process.env.EVAL_PTY_DIR);
  const term = pty.spawn("/bin/sh", [], {
    name: "xterm-256color", cols: 80, rows: 24, cwd: process.env.HOME || "/",
    env: { PATH: process.env.PATH || "/usr/bin:/bin", HOME: process.env.HOME || "/", TERM: "xterm-256color", PS1: "$ " },
  });
  out.spawn = typeof term.pid === "number" && term.pid > 0;
  out.fdType = typeof term.fd;
  let buf = "";
  const waitFor = (re, ms) => new Promise((resolve) => {
    const started = Date.now();
    const tick = () => (re.test(buf) ? resolve(true) : Date.now() - started > ms ? resolve(false) : setTimeout(tick, 25));
    tick();
  });
  term.onData((data) => { buf += data; });
  const exited = new Promise((resolve) => term.onExit((e) => resolve(e)));
  term.write("echo eval-$((6*7))\\r");
  out.echo = await waitFor(/eval-42/, 5000);
  term.resize(100, 30);
  term.write("stty size\\r");
  out.resize = await waitFor(/30 100/, 5000);
  term.kill();
  out.kill = Boolean(await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 5000))]));
} catch (error) {
  out.error = String(error && error.message || error).slice(0, 300);
}
done();
`;

function roundTrip(pkgDir) {
  const run = spawnSync(process.execPath, ["--input-type=module"], {
    input: ROUND_TRIP, encoding: "utf8", timeout: 30000, env: childEnv({ EVAL_PTY_DIR: pkgDir }),
  });
  try {
    return JSON.parse(run.stdout);
  } catch {
    return { error: `child exited ${run.status ?? run.signal}: ${(run.stderr || "").trim().slice(0, 300)}` };
  }
}

// What a signal or the exit must undo, newest first: the probe child, the swap,
// the temp prefix.
const cleanups = [];
function runCleanups() {
  while (cleanups.length) {
    try {
      cleanups.pop()();
    } catch {
      /* best effort: the next run's swapRefusal names anything left */
    }
  }
}

// Swap the candidate in under the app's import name for one probe-all run.
async function probeWithCandidate(pkgDir) {
  const target = path.join(ROOT, "node_modules", ...APP_PTY_PACKAGE.split("/"));
  const parent = path.dirname(target);
  const base = path.basename(target);
  fs.mkdirSync(parent, { recursive: true });
  let targetIsLink = false;
  try {
    targetIsLink = fs.lstatSync(target).isSymbolicLink();
  } catch {
    /* absent */
  }
  const why = swapRefusal({ base, entries: fs.readdirSync(parent), targetIsLink });
  if (why) return { ok: false, detail: `not run: ${why}` };
  // Exclusive for this run: a second run fails here instead of swapping under it.
  const lock = `${target}.eval-lock`;
  try {
    fs.closeSync(fs.openSync(lock, "wx"));
  } catch {
    return { ok: false, detail: `not run: ${lock} exists (another eval holds the swap)` };
  }
  const aside = `${target}.eval-orig-${process.pid}`;
  const restore = () => {
    try {
      if (fs.lstatSync(target).isSymbolicLink() && fs.readlinkSync(target) === pkgDir) fs.unlinkSync(target);
    } catch {
      /* not linked */
    }
    if (fs.existsSync(aside) && !fs.existsSync(target)) fs.renameSync(aside, target);
    if (!fs.existsSync(aside)) fs.rmSync(lock, { force: true });
  };
  cleanups.push(restore);
  try {
    if (fs.existsSync(target)) fs.renameSync(target, aside);
    fs.symlinkSync(pkgDir, target, "dir");
    const run = await new Promise((resolve) => {
      const child = spawn("bash", [path.join(ROOT, "scripts", "probe-all.sh"), "ptyhost-input"], {
        cwd: ROOT, env: childEnv({ MODES: "ptyhost" }), stdio: ["ignore", "pipe", "pipe"],
      });
      const stop = () => child.kill("SIGTERM");
      cleanups.push(stop);
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      child.on("exit", (code, signal) => {
        cleanups.splice(cleanups.indexOf(stop), 1);
        resolve({ code, signal, log });
      });
    });
    const lines = run.log.split("\n");
    const firstFailure = lines.find((line) => line.includes("❌") || /^\s*(\w*Error|Error):/.test(line));
    const summary = [firstFailure, ...lines.filter((line) => /checks passed|FAILED/.test(line)).slice(-1)]
      .filter(Boolean).map((line) => line.trim().slice(0, 200)).join(" / ");
    const tail = lines.filter((line) => line.trim()).slice(-2).map((line) => line.trim().slice(0, 200)).join(" / ");
    return { ok: run.code === 0, detail: summary || `exit ${run.code ?? run.signal}: ${tail}` };
  } finally {
    cleanups.splice(cleanups.indexOf(restore), 1);
    restore();
  }
}

async function main(argv) {
  const opts = { spec: null, json: false, skipProbe: false, ci: false };
  for (const arg of argv) {
    if (arg === "--json") opts.json = true;
    else if (arg === "--skip-probe") opts.skipProbe = true;
    else if (arg === "--ci") opts.ci = true;
    else if (!arg.startsWith("--") && !opts.spec) opts.spec = arg;
    else return usage(`unknown argument ${JSON.stringify(arg)}`);
  }
  const spec = parseSpec(opts.spec);
  if (!spec) return usage("give one <pkg@version> (a registry version, range or tag), e.g. node-pty@1.1.0");
  const why = refusal(checkoutState(opts.ci));
  if (why) return usage(`refused: ${why}`);

  // From here a signal undoes what is set up: the swap, the probe, the prefix.
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.on(signal, () => {
      runCleanups();
      process.exit(code);
    });
  }
  const platform = `${process.platform}-${process.arch}`;
  const results = [];
  // One line per detail, whatever an error message carried.
  const record = (check, ok, detail = "") => results.push({
    check, ok: ok === null ? null : Boolean(ok), detail: String(detail).replace(/\s*\n\s*/g, " / ").trim(),
  });
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "rv-eval-node-pty-"));
  cleanups.push(() => fs.rmSync(prefix, { recursive: true, force: true }));
  try {
    fs.writeFileSync(path.join(prefix, "package.json"), JSON.stringify({ name: "rv-eval-node-pty", private: true }));
    // Async, so a signal is handled (and the prefix removed) mid-install.
    const install = await new Promise((resolve) => {
      const child = spawn("npm", ["install", "--no-audit", "--no-fund", "--no-package-lock", "--foreground-scripts", opts.spec], {
        cwd: prefix, env: childEnv(), stdio: ["ignore", "pipe", "pipe"],
      });
      const stop = () => child.kill("SIGTERM");
      cleanups.push(stop);
      const timer = setTimeout(stop, 15 * 60 * 1000);
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      child.on("exit", (status, signal) => {
        clearTimeout(timer);
        cleanups.splice(cleanups.indexOf(stop), 1);
        resolve({ status, signal, log });
      });
    });
    const pkgDir = path.join(prefix, "node_modules", ...spec.name.split("/"));
    const installed = install.status === 0 && fs.existsSync(path.join(pkgDir, "package.json"));
    record("install", installed, installed
      ? `${spec.name}@${JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version}`
      : `npm exited ${install.status ?? install.signal}: ${install.log.trim().split("\n").slice(-3).join(" / ").slice(0, 300)}`);
    if (installed) {
      const signals = ["build/Makefile", "build/config.gypi", "build/Release/obj.target"].filter((rel) => fs.existsSync(path.join(pkgDir, rel)));
      const binaries = findFiles(pkgDir, "pty.node").map((file) => path.relative(pkgDir, file));
      const forPlatform = binaries.filter((rel) => rel.startsWith("build/") || rel.includes(platform));
      record("prebuilt", signals.length === 0, signals.length ? `compiled (${signals.join(", ")})` : `prebuilt (${forPlatform.join(", ") || "a bundled per-ABI binary"})`);
      const trip = roundTrip(pkgDir);
      record("fd", trip.fdType === "number", `typeof fd = ${trip.fdType ?? "-"}`);
      const helpers = findFiles(pkgDir, "spawn-helper");
      if (process.platform === "darwin") {
        const bad = helpers.filter((file) => !executable(file)).map((file) => path.relative(pkgDir, file));
        record("spawn-helper", helpers.length > 0 && bad.length === 0,
          helpers.length ? (bad.length ? `not executable: ${bad.join(", ")}` : `${helpers.length} executable`) : "none shipped");
      } else {
        record("spawn-helper", null, "not used on this platform");
      }
      record("spawn", trip.spawn === true, trip.error ?? (trip.timeout ? "timed out" : ""));
      record("echo", trip.echo === true);
      record("resize", trip.resize === true, "stty size after resize(100, 30)");
      record("kill", trip.kill === true, "onExit within 5s");
      if (opts.skipProbe) record("probe", null, "skipped (--skip-probe)");
      else {
        const probe = await probeWithCandidate(pkgDir);
        record("probe", probe.ok, `probe-all.sh ptyhost-input: ${probe.detail}`);
      }
    }
  } finally {
    runCleanups();
  }

  const failed = results.filter((r) => r.ok === false);
  const summary = {
    candidate: opts.spec, node: process.version, abi: process.versions.modules, platform,
    passed: failed.length === 0, results,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(summary)}\n`);
  else {
    for (const r of results) process.stdout.write(`${r.check.padEnd(13)} ${r.ok === null ? "n/a " : r.ok ? "ok  " : "FAIL"} ${r.detail}\n`);
    process.stdout.write(`# ${opts.spec} on node ${process.version} (abi ${process.versions.modules}) ${platform}: `
      + `${failed.length ? `FAILED ${failed.map((r) => r.check).join(", ")}` : "all checks passed"}\n`);
  }
  return failed.length ? 1 : 0;
}

function usage(message) {
  process.stderr.write(`eval-node-pty: ${message}\n`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
