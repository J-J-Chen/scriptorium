// scripts/probe-update.mjs — `npm run update` (scripts/update.sh, phase 5
// increment 5.10c) and `scripts/wt.sh own-deps` (5.10a) end to end, on temp
// installs only. Integration tier: no server boots, but every case runs the
// real script, git, restart-preflight.js and scripts/state.mjs over a temp tree.
//
// Each case is independent: its own bare upstream (`upstream.git`), a seed
// clone that commits and pushes the upstream's changes, and the install
// (`acme`): a clone of a tiny fake app whose tree is the real update.sh,
// update-env.mjs, restart-preflight.js, scripts/state.mjs and their module
// graphs (copied, never linked), a stand-in server.js and ptyhost.js that carry
// the --import-check exit (and write BOOTED if anything ever ran past it), a
// package.json + package-lock.json, a CHANGELOG.md, and its OWN node_modules,
// a real directory of stubs (npm's hidden lockfile and one package with a
// MARKER), never a link to any real install. Every run gets a built env (no
// inherited one): HOME, TMPDIR and the state dir under the case dir, no env
// file, SCRIPTORIUM_MODE=probe, a fictional label, the two seams set to
// recording fakes (SCRIPTORIUM_UPDATE_NPM: fake-npm, which can install, fail,
// install a stale tree, hang or interrupt; SCRIPTORIUM_UPDATE_RESTART:
// fake-restart), and a bin dir FIRST on PATH with a recording `launchctl` (it
// answers only `print`, from the case's job.txt, after the case's on-print
// hook), an `npm` trap (the real npm must never run) and `node` (a link to
// this node). The script runs under /bin/bash (3.2 on macOS), detached, so it
// has no terminal, or on a pty through pty-run.py.
//
// Cases (--case <name> runs one; PROBE_UPDATE_JOBS, default 4, run at once;
// PROBE_UPDATE_SHOW=1 prints every run's output; a case marked darwin, or
// needing python3 for a pty, prints SKIP elsewhere):
//   refusals, each leaving HEAD, the tree and node_modules as they were:
//     refuses-dirty-tracked, refuses-dirty-untracked, refuses-big-dirty-listing
//     (more than a pipe holds: 10 lines, then why), refuses-diverged,
//     refuses-no-upstream, refuses-detached-head, refuses-symlinked-node-modules
//     (the link's target untouched), refuses-probe-mode-without-restart-override
//     (either spelling of MODE; before any fetch or launchctl call),
//     refuses-rewritten-upstream, no-tty-without-yes-refuses (a piped "y"
//     never confirms), tty-confirm-y-updates (python3: n refuses, y updates)
//   --check: check-prints-notes-changes-nothing (the [0.2.0] section and the
//     new [Unreleased] entry, not the old section or an entry the checkout
//     has; the plan; nothing written, run or restarted; after a `--`, and as
//     npm's swallowed npm_config_check)
//   success: ff-only-no-lock-change (no npm, the ABI stamp written, a tag off
//     every branch fetched), lock-change-runs-npm-ci (snapshot first, replacing
//     an older one), no-node-modules-runs-npm-ci, abi-change-runs-npm-rebuild,
//     abi-change-up-to-date, up-to-date-nothing-to-do, merges-the-planned-target
//     (a fetch between plan and merge is not merged), two-checkouts-share-a-state-dir
//     (two clones both named acme: each keeps its own copy)
//   rollback (exit 3, HEAD back, node_modules byte-identical):
//     npm-ci-failure-restores-snapshot, no-node-modules-failed-ci-removes-it,
//     preflight-failure-resets-head (no npm, so no snapshot),
//     preflight-failure-restores-node-modules (its Remedy printed),
//     preflight-without-pass-line-refuses, migrate-refusal-stops-and-resets (the
//     state file untouched), migrate-dry-run-exit-status-refuses,
//     restart-failure-rolls-back; exit 4: rollback-keeps-a-change-made-mid-run
//     (reset --keep refuses to drop it; what is left is named),
//     rollback-cannot-remove-new-node-modules (no node_modules before, the new
//     one's rm fails: the rm to run is named), rollback-cannot-restore-node-modules
//     (the copy's rm && mv fails: it is named, and the copy is kept)
//   interrupts and dead output (rollback finishes): interrupted-npm-ci-rolls-back
//     (SIGTERM to the run's group mid-install), second-signal-during-rollback
//     (TERM, INT and HUP again while it removes node_modules),
//     closed-stdout-mid-update-rolls-back (a child's write fails: EPIPE),
//     closed-stdout-during-snapshot-rolls-back (bash's own write: no SIGPIPE),
//     closed-stdout-after-merge-rolls-back (the "Merged" line, before step 4),
//     closed-stdout-at-restart-line-rolls-back (step 7's line, before the
//     restart: fx.holdBefore, a BASH_ENV DEBUG trap, holds both),
//     dead-output-and-signal-rolls-back (stdout and stderr gone, then SIGINT),
//     terminal-hangup-mid-npm-rolls-back (python3: the pty closes, SIGHUP, EIO)
//   the script's own file: update-sh-rewritten-by-the-merge (git replaces it;
//     the old run finishes as the old script), update-sh-appended-in-place (a
//     write into the same inode is never read: the last line exits)
//   usage-and-seam-conflicts: --help, an unknown argument, the two spellings
//     of a seam
//   restart only for an owned service: restart-owned-service (a decoy state
//     dir in `inherited environment` ignored), restart-owned-default-state-dir
//     (an absolute server.js, no working directory, no state dir anywhere),
//     no-restart-foreign-program, no-restart-server-js-elsewhere,
//     no-restart-foreign-state-dir ("restart your server", exit 0);
//     ownership-verdicts (update-env --job: prefix-sharing paths and state
//     dirs, no server.js named, an environment that does not resolve)
//   the label's plist (darwin): plist-runs-this-checkout (its state dir, mode
//     probe refusal, its node first on npm's PATH and running the preflight
//     with --plist and the dry run), plist-runs-another-checkout (neither its
//     state dir nor its mode; PLIST_HERE=0, and an owned update's preflight
//     runs without --plist)
//   pure: parseLaunchctlPrint, changelogNotes and compareVersions
//   wt.sh own-deps (5.10a): the install is the temp "root"; its own copy of
//     scripts/wt.sh new makes <case>/acme-worktrees/<name>, whose node_modules
//     links to the install's, and every own-deps run puts OWN_NPM_DIR (a
//     recording npm that, as npm ci does, works in the nearest dir up from its
//     cwd holding a package.json or node_modules and empties node_modules,
//     through a link if it is one) first on PATH, before the trap: own-deps-unlinks-and-installs
//     (the worktree's own copy: only the link removed, npm ci once in the
//     worktree, a real node_modules), own-deps-real-node-modules-reinstalls,
//     own-deps-refuses-when-npm-leaves-none, own-deps-refuses-a-relinked-node-modules,
//     own-deps-npm-failure (no silent relink; the relink command printed),
//     own-deps-refusals (usage, names with a slash, ".." or a leading "-", a
//     missing dir, a file, a plain, foreign-repo or sub dir, the main checkout
//     through a link, the install's git dir or a worktree's through a link
//     (also run from inside it), a worktree with no package.json, no npm on
//     PATH: npm never runs, the link stays) and
//     own-deps-refuses-a-root-linked-to-the-worktree (before npm, and once npm
//     made the dir the root's link names); each leaves the install's
//     node_modules byte-identical
// Every fixture case also checks: the npm trap never fired (the fixtures'
// node is BIN/node, so npm's PATH starts at BIN, where npm is the trap),
// launchctl got only `print gui/<uid>/<label>`, nothing booted server.js, and
// no temp dir of the script or of the dry run is left. At the end no process
// names the probe dir.
//
// Adding a case: push {name, run(fx, expect)} onto CASES (optional
// `platform`, `needs: "python3"`, `stamp`).
// makeFixture(name) builds the upstream/seed/install trio and its env; fx.git,
// fx.commitUpstream, fx.runScript(<script under the install>, args, {env,
// input, onSpawn, cwd}), fx.hook, fx.whenFile, fx.holdBefore, installTree and
// treeDigest are the shared helpers; a case that needs a worktree pair makes
// it from fx.clone with fx.git.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IMPORT_CHECK_EXIT } from "../restart-preflight.js";
import { changelogNotes, compareVersions, parseLaunchctlPrint, snapshotDir } from "./update-env.mjs";
import { check, finish, killGroupOnExit, requireNeeds, scaledMs, tmpDir } from "./probe-lib.mjs";
import { onPath } from "./probe-needs.mjs";

requireNeeds(["git"]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fsSync.realpathSync(tmpDir("update", { reap: true }));
const BIN = path.join(TMP, "bin");
// own-deps' recording npm (5.10a), alone in its dir: first on PATH for those runs only.
const OWN_NPM_DIR = path.join(TMP, "own-npm");
const TEMPLATE = path.join(TMP, "template");
const UID = process.getuid();
const LABEL = "local.scriptorium-update-probe";
const ABI = process.versions.modules;
const NODE_DIR = path.dirname(process.execPath);
// The fixtures' node: a link in BIN, so `dirname` of the node update.sh picks
// (the job's program, else PATH's) is BIN, where npm is the trap; the real
// node's own dir holds the real npm, which run_npm would otherwise find first.
const NODE_SHIM = path.join(BIN, "node");
// The pty cases need python3 (its pty module); without it they are skipped.
const PYTHON = onPath("python3")
  ? spawnSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim() || null
  : null;
const GIT_DIR = path.dirname(spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/git");
const JOBS = Math.max(1, Number(process.env.PROBE_UPDATE_JOBS) || 4);
const ONLY = (() => {
  const at = process.argv.indexOf("--case");
  return at > 0 ? process.argv[at + 1] : null;
})();

// --- Shared fixture helpers ---------------------------------------------------------
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Ada Example",
  GIT_AUTHOR_EMAIL: "ada@example.com",
  GIT_COMMITTER_NAME: "Ada Example",
  GIT_COMMITTER_EMAIL: "ada@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function git(cwd, args, { env = {}, allowFail = false } = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: `${GIT_DIR}:/usr/bin:/bin`, HOME: path.join(TMP, "git-home"), LANG: "C", ...GIT_ENV, ...env },
  });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(" ")} in ${cwd}: ${r.stderr || r.error}`);
  return r.status === 0 ? r.stdout.trim() : null;
}

// The relative modules a file imports (static, side-effect and dynamic), that exist.
function localImports(file) {
  const src = fsSync.readFileSync(file, "utf8");
  return [...src.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm)]
    .map((m) => m[1] || m[2] || m[3])
    .filter((spec) => spec.startsWith("."))
    .map((spec) => path.resolve(path.dirname(file), spec))
    .filter((dep) => fsSync.existsSync(dep));
}

function copyWithGraph(entries, into) {
  const seen = new Set();
  const stack = entries.map((rel) => path.join(ROOT, rel));
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const target = path.join(into, path.relative(ROOT, file));
    fsSync.mkdirSync(path.dirname(target), { recursive: true });
    fsSync.copyFileSync(file, target);
    if (/\.(m?js)$/.test(file)) stack.push(...localImports(file));
  }
  return seen.size;
}

const CHANGELOG_010 = `# Changelog

All notable changes to acme-app are recorded here (Keep a Changelog 1.1).

## [Unreleased]

### Fixed

- An unreleased fix this checkout already has.

## [0.1.0] - 2026-01-15

### Added

- The first acme release.

[0.1.0]: https://example.com/acme/releases/0.1.0
`;

const lockFor = (version) => ({
  name: "acme-app",
  version: "0.1.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": { name: "acme-app", version: "0.1.0", dependencies: { "acme-widget": `^${version}` } },
    "node_modules/acme-widget": {
      version,
      resolved: `https://registry.example.com/acme-widget/-/acme-widget-${version}.tgz`,
      integrity: `sha512-acmewidget${version.replaceAll(".", "")}`,
    },
  },
});
const pkgFor = (appVersion, widget) =>
  `${JSON.stringify({ name: "acme-app", version: appVersion, private: true, type: "module", dependencies: { "acme-widget": `^${widget}` } }, null, 2)}\n`;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

// A stand-in entry: the preflight's import check exits at IMPORT_CHECK_EXIT;
// anything that ran it past that line leaves BOOTED behind.
const STANDIN = (name, imports = "") =>
  `// acme fixture ${name} (probe-update): only the restart preflight's import check runs it.\n` +
  `import fsSync from "node:fs";\n${imports}${IMPORT_CHECK_EXIT}\n` +
  'fsSync.writeFileSync(new URL("./BOOTED", import.meta.url), "1");\nprocess.exit(1);\n';

function buildTemplate() {
  fsSync.mkdirSync(TEMPLATE, { recursive: true });
  const files = copyWithGraph(["scripts/update-env.mjs", "scripts/state.mjs", "restart-preflight.js"], TEMPLATE);
  fsSync.copyFileSync(path.join(ROOT, "scripts", "update.sh"), path.join(TEMPLATE, "scripts", "update.sh"));
  fsSync.copyFileSync(path.join(ROOT, "scripts", "wt.sh"), path.join(TEMPLATE, "scripts", "wt.sh"));
  fsSync.writeFileSync(path.join(TEMPLATE, "server.js"), STANDIN("server.js"));
  fsSync.writeFileSync(path.join(TEMPLATE, "ptyhost.js"), STANDIN("ptyhost.js"));
  fsSync.writeFileSync(path.join(TEMPLATE, "package.json"), pkgFor("0.1.0", "1.0.0"));
  fsSync.writeFileSync(path.join(TEMPLATE, "package-lock.json"), json(lockFor("1.0.0")));
  fsSync.writeFileSync(path.join(TEMPLATE, "CHANGELOG.md"), CHANGELOG_010);
  fsSync.writeFileSync(path.join(TEMPLATE, ".gitignore"), "node_modules/\n.logs/\n");
  return files;
}

// node_modules as npm leaves it: its hidden lockfile (the lock's entries, or
// each at `staleVersion`) and each package's package.json, index.js and MARKER.
const INSTALL_TREE = `import fsSync from "node:fs";
import path from "node:path";
export function installTree(appDir, { marker, staleVersion = null }) {
  const lock = JSON.parse(fsSync.readFileSync(path.join(appDir, "package-lock.json"), "utf8"));
  const nm = path.join(appDir, "node_modules");
  fsSync.mkdirSync(nm, { recursive: true });
  const packages = {};
  for (const [key, entry] of Object.entries(lock.packages || {})) {
    if (!key.startsWith("node_modules/")) continue;
    const installed = staleVersion ? { version: staleVersion } : entry;
    packages[key] = installed;
    const dir = path.join(appDir, key);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: key.slice(13), version: installed.version }) + "\\n");
    fsSync.writeFileSync(path.join(dir, "index.js"), "module.exports = {};\\n");
    fsSync.writeFileSync(path.join(dir, "MARKER"), marker + "\\n");
  }
  fsSync.writeFileSync(path.join(nm, ".package-lock.json"),
    JSON.stringify({ name: lock.name, version: lock.version, lockfileVersion: 3, requires: true, packages }, null, 2) + "\\n");
}
`;

// fake npm (SCRIPTORIUM_UPDATE_NPM): one line per call in npm.log (args, cwd,
// PATH's first dir), and rec/npm-started once it runs; rec/npm-mode: ok
// (default), fail (half an install, exit 1), stale (installs, but the hidden
// lockfile says 1.0.0), interrupt (half an install, then SIGTERM to the run's
// process group, as a Ctrl-C would), hang (half an install, then it waits for
// the case to signal it), slow-ok (waits for rec/go, then installs) or
// edit-fail (edits docs/acme.md, a tracked file, then fails).
const FAKE_NPM = `import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { installTree } from "./install-tree.mjs";
const rec = process.env.PROBE_UPDATE_REC;
const args = process.argv.slice(2);
const cwd = process.cwd();
fsSync.appendFileSync(path.join(rec, "npm.log"), args.join(" ") + "\\tcwd=" + cwd + "\\tpath0=" + (process.env.PATH || "").split(":")[0] + "\\n");
let mode = "ok";
try { mode = fsSync.readFileSync(path.join(rec, "npm-mode"), "utf8").trim(); } catch {}
const nm = path.join(cwd, "node_modules");
const halfInstall = () => {
  fsSync.mkdirSync(nm, { recursive: true });
  fsSync.rmSync(path.join(nm, "acme-widget"), { recursive: true, force: true });
  fsSync.writeFileSync(path.join(nm, "HALF-INSTALLED"), "1\\n");
};
const started = () => fsSync.writeFileSync(path.join(rec, "npm-started"), String(process.pid) + "\\n");
const install = () => {
  fsSync.rmSync(nm, { recursive: true, force: true });
  installTree(cwd, { marker: "installed by fake npm ci", staleVersion: mode === "stale" ? "1.0.0" : null });
  process.exit(0);
};
if (args[0] === "ci" && mode === "interrupt") {
  // A Ctrl-C mid-install: half a tree, then SIGTERM to the whole process group.
  halfInstall();
  started();
  const pgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
  process.kill(-pgid, "SIGTERM");
  setTimeout(() => process.exit(1), 10000);
} else if (args[0] === "ci" && mode === "hang") {
  halfInstall();
  started();
  setTimeout(() => process.exit(1), 30000);
} else if (args[0] === "ci" && mode === "slow-ok") {
  started();
  const go = path.join(rec, "go");
  const at = Date.now();
  const wait = () => (fsSync.existsSync(go) ? install() : Date.now() - at > 30000 ? process.exit(1) : setTimeout(wait, 50));
  wait();
} else if (args[0] === "ci" && mode === "edit-fail") {
  started();
  halfInstall();
  fsSync.appendFileSync(path.join(cwd, "docs", "acme.md"), "An edit made while the update ran.\\n");
  process.exit(1);
} else if (args[0] === "ci") {
  started();
  if (mode === "fail") {
    halfInstall();
    console.error("npm error fixture: the network went away");
    process.exit(1);
  }
  install();
} else if (args[0] === "rebuild") {
  if (mode === "fail") process.exit(1);
  fsSync.writeFileSync(path.join(nm, "acme-widget", "REBUILT"), "1\\n");
  process.exit(0);
} else {
  process.exit(64);
}
`;

// own-deps' npm (5.10a), first on PATH for `wt.sh own-deps` runs only. As
// npm does, it works in its local prefix: the nearest dir up from its cwd
// (short of /) holding a package.json or a node_modules dir, else the cwd.
// One line per call in rec/own-npm.log (args, cwd, prefix, whether the
// prefix's node_modules was a link), then by rec/own-npm-mode: ok (default;
// as npm ci does, it empties
// node_modules, through a link if it is one, then installs a tree whose
// MARKER is OWN_NPM_MARKER), noop (exit 0, nothing written), relink
// (node_modules made a link to the path in rec/own-npm-link-to) or fail (half
// an install, exit 1). It exits 98 before writing outside the probe dir.
const OWN_NPM_MARKER = "installed by own-deps npm ci\n";
const OWN_NPM = String.raw`#!/bin/sh
d="$PROBE_UPDATE_REC"
[ -n "$d" ] || exit 97
here="$(pwd -P)"
prefix=""
p="$here"
while [ "$p" != / ]; do
  if [ -f "$p/package.json" ] || [ -d "$p/node_modules" ]; then prefix="$p"; break; fi
  p="$(dirname "$p")"
done
[ -n "$prefix" ] || prefix="$here"
cd "$prefix" || exit 96
link=0
[ -L node_modules ] && link=1
printf '%s\tcwd=%s\tprefix=%s\tlink=%s\n' "$*" "$here" "$prefix" "$link" >> "$d/own-npm.log"
inside() {
  case "$1" in '@TMP@'/*) return 0 ;; esac
  echo "own-deps npm: $1 is outside the probe dir" >&2
  exit 98
}
inside "$prefix"
[ "$1" = ci ] || exit 64
mode=ok
[ -f "$d/own-npm-mode" ] && mode="$(cat "$d/own-npm-mode")"
case "$mode" in
  noop) exit 0 ;;
  relink) ln -s "$(cat "$d/own-npm-link-to")" node_modules; exit 0 ;;
esac
if [ -d node_modules ]; then
  target="$(cd node_modules && pwd -P)"
  inside "$target"
  find "$target" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
fi
mkdir -p node_modules/acme-widget
if [ "$mode" = fail ]; then
  : > node_modules/HALF-INSTALLED
  echo "npm error fixture: the network went away" >&2
  exit 1
fi
printf 'installed by own-deps npm ci\n' > node_modules/acme-widget/MARKER
exit 0
`.replaceAll("@TMP@", TMP);

// pty-run.py MODE PARAM ARGV... runs ARGV as the session leader of a new pty
// (so it has a /dev/tty) with this env, and prints one JSON line {code,
// signal, sent, closed, out}. answer: types PARAM and a newline once "[y/N]"
// shows. hangup: once the file PARAM exists, closes the pty (a terminal
// window closed) and sends SIGHUP to the run's group, as a login shell does.
// Either way the run is killed after 60 s.
const PTY_RUN = `import json, os, pty, select, signal, sys, time
mode, param, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(argv[0], argv, os.environ)
buf, sent, closed = b"", False, False
deadline = time.time() + 60
while time.time() < deadline:
    if mode == "hangup" and os.path.exists(param):
        time.sleep(0.2)
        os.close(fd)
        closed = True
        try:
            os.killpg(pid, signal.SIGHUP)
        except ProcessLookupError:
            pass
        break
    ready, _, _ = select.select([fd], [], [], 0.05)
    if fd in ready:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        buf += data
        if mode == "answer" and not sent and b"[y/N]" in buf:
            os.write(fd, (param + "\\n").encode())
            sent = True
status = None
while time.time() < deadline + 5:
    done, st = os.waitpid(pid, os.WNOHANG)
    if done:
        status = st
        break
    time.sleep(0.05)
if status is None:
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    _, status = os.waitpid(pid, 0)
if not closed:
    os.close(fd)
print(json.dumps({"code": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
                  "signal": os.WTERMSIG(status) if os.WIFSIGNALED(status) else None,
                  "sent": sent, "closed": closed, "out": buf.decode("utf8", "replace")}))
`;

function buildBin() {
  fsSync.mkdirSync(BIN, { recursive: true });
  const write = (name, text) => fsSync.writeFileSync(path.join(BIN, name), text, { mode: 0o755 });
  write("install-tree.mjs", INSTALL_TREE);
  write("fake-npm.mjs", FAKE_NPM);
  write("fake-npm", `#!/bin/sh\nexec "${process.execPath}" "${path.join(BIN, "fake-npm.mjs")}" "$@"\n`);
  fsSync.symlinkSync(process.execPath, NODE_SHIM);
  write("pty-run.py", PTY_RUN);
  // fake restart (SCRIPTORIUM_UPDATE_RESTART): one line per call; rec/restart-fails fails it.
  write(
    "fake-restart",
    `#!/bin/sh
d="\${PROBE_UPDATE_REC:?}"
printf '%s\\tcwd=%s\\n' "$*" "$(pwd -P)" >> "$d/restart.log"
if [ -f "$d/restart-fails" ]; then echo "fixture: kickstart failed" >&2; exit 1; fi
exit 0
`,
  );
  // Stand-in launchctl: never the real one. `print` answers the case's job.txt.
  write(
    "launchctl",
    `#!/bin/sh
d="\${PROBE_UPDATE_REC:?}"
printf '%s\\n' "$*" >> "$d/launchctl.log"
case "$1" in
  print)
    # A case's hook: what happens while update.sh is between step 2 and step 3.
    if [ -x "$d/on-print" ]; then "$d/on-print" >/dev/null 2>&1 </dev/null; fi
    if [ -f "$d/job.txt" ]; then cat "$d/job.txt"; exit 0; fi
    echo "Could not find service \\"\${2##*/}\\" in domain for user gui: $(id -u)" >&2
    exit 113 ;;
esac
exit 64
`,
  );
  fsSync.mkdirSync(OWN_NPM_DIR, { recursive: true });
  fsSync.writeFileSync(path.join(OWN_NPM_DIR, "npm"), OWN_NPM, { mode: 0o755 });
  // The real npm must never run under the probe.
  write("npm", `#!/bin/sh\nprintf '%s\\n' "$*" >> "\${PROBE_UPDATE_REC:-/nonexistent}/REAL-NPM-CALLED" 2>/dev/null\nexit 99\n`);
}

const filesBuilt = buildTemplate();
buildBin();
const { installTree } = await import(pathToFileURL(path.join(BIN, "install-tree.mjs")).href);

// Every file under dir (no link followed) as `rel type sha256`, sorted, hashed.
function treeDigest(dir, { skip = () => false } = {}) {
  if (!fsSync.existsSync(dir)) return "absent";
  const rows = [];
  const walk = (abs, rel) => {
    for (const name of fsSync.readdirSync(abs).sort()) {
      const childRel = rel ? `${rel}/${name}` : name;
      if (skip(childRel)) continue;
      const child = path.join(abs, name);
      const st = fsSync.lstatSync(child);
      if (st.isDirectory()) {
        rows.push(`${childRel} d`);
        walk(child, childRel);
      } else if (st.isSymbolicLink()) {
        rows.push(`${childRel} l ${fsSync.readlinkSync(child)}`);
      } else {
        rows.push(`${childRel} f ${createHash("sha256").update(fsSync.readFileSync(child)).digest("hex")}`);
      }
    }
  };
  walk(dir, "");
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}
const noStamp = (rel) => rel === ".scriptorium-abi";

const readLines = (file) => {
  try {
    return fsSync.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};
const readText = (file) => {
  try {
    return fsSync.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

// launchctl print as launchd writes it (one tab per level), with the blocks a
// parser must skip: inherited and default environments, endpoints.
function jobText({ program = NODE_SHIM, args = [NODE_SHIM, "server.js"], workdir = "", env = {}, inherited = {} }) {
  const lines = [
    `gui/${UID}/${LABEL} = {`,
    "\tactive count = 1",
    `\tpath = /var/empty/LaunchAgents/${LABEL}.plist`,
    "\ttype = LaunchAgent",
    "\tstate = running",
    "",
    `\tprogram = ${program}`,
    "\targuments = {",
    ...args.map((arg) => `\t\t${arg}`),
    "\t}",
    "",
  ];
  if (workdir) lines.push(`\tworking directory = ${workdir}`, "");
  lines.push(
    "\tinherited environment = {",
    "\t\tSSH_AUTH_SOCK => /private/tmp/fixture-agent.sock",
    ...Object.entries(inherited).map(([k, v]) => `\t\t${k} => ${v}`),
    "\t}",
    "",
    "\tdefault environment = {",
    "\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin",
    "\t}",
    "",
    "\tenvironment = {",
    ...Object.entries(env).map(([k, v]) => `\t\t${k} => ${v}`),
    `\t\tXPC_SERVICE_NAME => ${LABEL}`,
    "\t}",
    "",
    `\tdomain = gui/${UID} [100049]`,
    "\tpid = 4242",
    "\tendpoints = {",
    '\t\t"com.example.acme" = {',
    "\t\t\tport = 0x1",
    "\t\t}",
    "\t}",
    "}",
  );
  return `${lines.join("\n")}\n`;
}

// A LaunchAgent plist (XML) for LABEL: ProgramArguments, WorkingDirectory and
// EnvironmentVariables.
function plistXml({ args, workdir, env = {} }) {
  const esc = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const strings = (values) => values.map((value) => `<string>${esc(value)}</string>`).join("");
  const pairs = Object.entries(env).map(([key, value]) => `<key>${esc(key)}</key><string>${esc(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${esc(LABEL)}</string>
  <key>ProgramArguments</key><array>${strings(args)}</array>
  <key>WorkingDirectory</key><string>${esc(workdir)}</string>
  <key>EnvironmentVariables</key><dict>${pairs}</dict>
</dict>
</plist>
`;
}

// One case's upstream, seed and install, with its env and helpers.
function makeFixture(name, { stamp = null } = {}) {
  const dir = path.join(TMP, "cases", name);
  const fx = {
    name,
    dir,
    upstream: path.join(dir, "upstream.git"),
    seed: path.join(dir, "seed"),
    clone: path.join(dir, "acme"),
    state: path.join(dir, "state"),
    home: path.join(dir, "home"),
    tmp: path.join(dir, "tmp"),
    rec: path.join(dir, "rec"),
  };
  for (const d of [fx.state, fx.home, fx.tmp, fx.rec, fx.seed]) fsSync.mkdirSync(d, { recursive: true });
  fx.env = {
    PATH: `${BIN}:${NODE_DIR}:${GIT_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: fx.home,
    TMPDIR: fx.tmp,
    LANG: "C",
    LC_ALL: "C",
    USER: os.userInfo().username,
    LOGNAME: os.userInfo().username,
    ...GIT_ENV,
    SCRIPTORIUM_MODE: "probe",
    SCRIPTORIUM_STATE_DIR: fx.state,
    SCRIPTORIUM_SERVICE_LABEL: LABEL,
    SCRIPTORIUM_UPDATE_NPM: path.join(BIN, "fake-npm"),
    SCRIPTORIUM_UPDATE_RESTART: path.join(BIN, "fake-restart"),
    PROBE_UPDATE_REC: fx.rec,
  };
  fx.git = (cwd, args, opts) => git(cwd, args, opts);
  git(dir, ["init", "--quiet", "--bare", "-b", "main", fx.upstream]);
  fsSync.cpSync(TEMPLATE, fx.seed, { recursive: true });
  git(fx.seed, ["init", "--quiet", "-b", "main"]);
  git(fx.seed, ["add", "-A"]);
  git(fx.seed, ["commit", "--quiet", "-m", "acme 0.1.0"]);
  git(fx.seed, ["remote", "add", "origin", fx.upstream]);
  git(fx.seed, ["push", "--quiet", "-u", "origin", "main"]);
  git(dir, ["clone", "--quiet", fx.upstream, fx.clone]);
  fx.marker = `original-${randomUUID()}`;
  installTree(fx.clone, { marker: fx.marker });
  if (stamp !== null) fsSync.writeFileSync(path.join(fx.clone, "node_modules", ".scriptorium-abi"), `${stamp}\n`);
  fx.nm = path.join(fx.clone, "node_modules");
  fx.snapshot = path.join(snapshotDir(fx.state, fx.clone), "node_modules");
  fx.oldHead = git(fx.clone, ["rev-parse", "HEAD"]);
  fx.originalDigest = treeDigest(fx.nm);
  // edits: {path: content | null (delete) | fn(old) => new}; commit and push.
  fx.commitUpstream = (message, edits, { force = false, amend = false } = {}) => {
    for (const [rel, edit] of Object.entries(edits)) {
      const file = path.join(fx.seed, rel);
      if (edit === null) {
        fsSync.rmSync(file, { force: true });
        continue;
      }
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      fsSync.writeFileSync(file, typeof edit === "function" ? edit(readText(file)) : edit);
    }
    git(fx.seed, ["add", "-A"]);
    git(fx.seed, ["commit", "--quiet", ...(amend ? ["--amend"] : []), "-m", message]);
    git(fx.seed, ["push", "--quiet", ...(force ? ["--force"] : []), "origin", "main"]);
    return git(fx.seed, ["rev-parse", "HEAD"]);
  };
  fx.head = () => git(fx.clone, ["rev-parse", "HEAD"]);
  fx.originMain = () => git(fx.clone, ["rev-parse", "origin/main"]);
  fx.status = () => git(fx.clone, ["status", "--porcelain"]);
  fx.npmCalls = () => readLines(path.join(fx.rec, "npm.log")).map((line) => line.split("\t"));
  fx.restartCalls = () => readLines(path.join(fx.rec, "restart.log"));
  fx.launchctlCalls = () => readLines(path.join(fx.rec, "launchctl.log"));
  fx.marked = () => readText(path.join(fx.nm, "acme-widget", "MARKER"));
  fx.stamp = () => readText(path.join(fx.nm, ".scriptorium-abi"));
  fx.job = (opts) => fsSync.writeFileSync(path.join(fx.rec, "job.txt"), jobText(opts));
  fx.ownJob = (opts = {}) => fx.job({ workdir: fx.clone, env: { SCRIPTORIUM_STATE_DIR: fx.state, SCRIPTORIUM_MODE: "primary" }, ...opts });
  fx.runScript = (rel, args, opts) => runScript(fx, path.join(fx.clone, rel), args, opts);
  fx.update = (args = ["--yes"], opts) => fx.runScript("scripts/update.sh", args, opts);
  // A service node in its own dir (not on PATH): a wrapper that logs its
  // arguments to rec/svc-node.log and runs this node, beside an npm trap.
  fx.serviceNode = () => {
    const own = path.join(fx.dir, "svc-node");
    fsSync.mkdirSync(own, { recursive: true });
    fsSync.writeFileSync(path.join(own, "node"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${fx.rec}/svc-node.log"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    fsSync.copyFileSync(path.join(BIN, "npm"), path.join(own, "npm"));
    fsSync.chmodSync(path.join(own, "npm"), 0o755);
    return path.join(own, "node");
  };
  // The label's LaunchAgent plist in the case's HOME (service-env reads it).
  fx.plist = (opts) => {
    const file = path.join(fx.home, "Library", "LaunchAgents", `${LABEL}.plist`);
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, plistXml(opts));
    return file;
  };
  // A shell hook in rec/: on-print runs inside launchctl print (between step 2's
  // plan and step 3's merge).
  fx.hook = (name, body) => fsSync.writeFileSync(path.join(fx.rec, name), `#!/bin/sh\nset -e\n${body}\n`, { mode: 0o755 });
  fx.whenFile = (name, timeoutMs = 60000) => waitForFile(path.join(fx.rec, name), timeoutMs);
  // A hold between two of update.sh's own commands, where no child runs that a
  // shim could hold: the env for a BASH_ENV file whose DEBUG trap (functrace
  // on, so main's commands reach it), before a command whose text starts with
  // `prefix`, writes rec/<name> and waits for rec/go (at most 30 s). The
  // script itself is unchanged; /bin/sh shims (bash in POSIX mode) never read
  // BASH_ENV.
  fx.holdBefore = (prefix, name) => {
    if (prefix.includes("'")) throw new Error("holdBefore: a prefix without single quotes");
    const file = path.join(fx.rec, `hold-${name}.bash`);
    const held = path.join(fx.rec, name);
    const go = path.join(fx.rec, "go");
    fsSync.writeFileSync(
      file,
      `set -T\n__probe_hold() {\n  local __probe_i=0\n  case "$BASH_COMMAND" in\n    '${prefix}'*)\n` +
        `      [ -f "${held}" ] || : > "${held}"\n` +
        `      while [ ! -f "${go}" ] && [ "$__probe_i" -lt 600 ]; do sleep 0.05; __probe_i=$((__probe_i + 1)); done ;;\n` +
        "  esac\n  return 0\n}\ntrap __probe_hold DEBUG\n",
    );
    return { BASH_ENV: file };
  };
  // update.sh on a pty through pty-run.py (python3): {code, signal, sent, closed, out}.
  fx.updateOnPty = (mode, param, args, { env = {} } = {}) => runPty(fx, mode, param, [path.join(fx.clone, "scripts", "update.sh"), ...args], env);
  return fx;
}

const waitForFile = async (file, timeoutMs) => {
  const until = Date.now() + scaledMs(timeoutMs);
  while (!fsSync.existsSync(file)) {
    if (Date.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
};

// The case's env with `env` laid over it (a value of undefined unsets that name).
function caseEnv(fx, env = {}) {
  const out = { ...fx.env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

function runPty(fx, mode, param, argv, env) {
  return new Promise((resolve) => {
    const child = spawn(PYTHON, [path.join(BIN, "pty-run.py"), mode, param, "/bin/bash", ...argv], {
      cwd: fx.clone,
      env: caseEnv(fx, env),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    killGroupOnExit(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      let result;
      try {
        result = JSON.parse(stdout.trim().split("\n").pop());
      } catch {
        result = { code: null, signal: null, sent: false, closed: false, out: `pty-run.py exited ${code}: ${stdout}${stderr}` };
      }
      if (process.env.PROBE_UPDATE_SHOW === "1") console.log(`--- ${fx.name}: pty ${mode} (exit ${result.code})\n${result.out}`);
      resolve(result);
    });
  });
}

// A script of the install under /bin/bash, detached (no terminal), in the
// install's dir (or `cwd`), with the case's env (an `env` value of undefined unsets it).
function runScript(fx, script, args, { env = {}, input = "", onSpawn = null, cwd = fx.clone } = {}) {
  return new Promise((resolve) => {
    const child = spawn("/bin/bash", [script, ...args], { cwd, env: caseEnv(fx, env), detached: true, stdio: ["pipe", "pipe", "pipe"] });
    killGroupOnExit(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // gone
      }
    }, scaledMs(90000));
    // A case that closes the run's stdout or stderr reads what came before.
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (process.env.PROBE_UPDATE_SHOW === "1") console.log(`--- ${fx.name}: ${path.basename(script)} ${args.join(" ")} (exit ${code})\n${stdout}${stderr}`);
      resolve({ code: code ?? 128, signal, stdout, stderr, out: `${stdout}\n${stderr}` });
    });
    child.stdin.end(input);
    if (onSpawn) onSpawn(child);
  });
}

const show = (r) => `exit ${r.code}${r.signal ? ` (${r.signal})` : ""}; stdout: ${r.stdout.slice(-1500)} | stderr: ${r.stderr.slice(-1500)}`;

// What every fixture case leaves true, whatever it ran.
function invariants(fx, expect) {
  const prints = fx.launchctlCalls();
  const leftovers = fsSync.readdirSync(fx.tmp).filter((name) => /^(scriptorium-update\.|rv-state-migrate-)/.test(name));
  expect(
    "the real npm never ran, launchctl got only `print` of the label, nothing booted server.js, no temp dir left",
    !fsSync.existsSync(path.join(fx.rec, "REAL-NPM-CALLED")) &&
      prints.every((line) => line === `print gui/${UID}/${LABEL}`) &&
      !fsSync.existsSync(path.join(fx.clone, "BOOTED")) &&
      leftovers.length === 0,
    JSON.stringify({ npm: readLines(path.join(fx.rec, "REAL-NPM-CALLED")), prints, leftovers }),
  );
}

// A refusal: exit 1, the given words, and nothing changed.
function expectUnchanged(fx, expect, r, { words, head = fx.oldHead, fetched = null }) {
  expect("refused (exit 1), saying why", r.code === 1 && words.every((w) => r.stderr.includes(w)) && r.stderr.includes("Nothing changed."), show(r));
  expect(
    "HEAD, node_modules and the state dir as they were; no npm, no restart, no snapshot",
    fx.head() === head && treeDigest(fx.nm) === fx.originalDigest && fx.npmCalls().length === 0 && fx.restartCalls().length === 0 &&
      !fsSync.existsSync(path.join(fx.state, "backups")),
    `${fx.head()} vs ${head}`,
  );
  if (fetched !== null) {
    expect(fetched ? "it had fetched (the refusal came after step 2's fetch)" : "it refused before any fetch (origin/main unchanged)",
      (fx.originMain() !== fx.oldHead) === fetched, fx.originMain());
  }
}

const UPSTREAM_DOC = { "docs/acme.md": "# Acme\n\nA note from upstream.\n" };
const LOCK_BUMP = {
  "package.json": pkgFor("0.1.0", "1.1.0"),
  "package-lock.json": json(lockFor("1.1.0")),
};

// Success: exit 0 at the upstream's head with a clean tree.
function expectUpdated(fx, expect, r, target) {
  expect("updated (exit 0) to the upstream's head, tree clean", r.code === 0 && fx.head() === target && fx.status() === "", show(r));
}

// Rolled back: exit 3, HEAD back, node_modules byte-identical, tree clean.
function expectRolledBack(fx, expect, r, words) {
  expect("failed and rolled back (exit 3), saying why", r.code === 3 && r.stderr.includes("Rolled back to") && words.every((w) => r.out.includes(w)), show(r));
  expect(
    "HEAD back at the old commit, tree clean, node_modules byte-identical, no restart",
    fx.head() === fx.oldHead && fx.status() === "" && treeDigest(fx.nm) === fx.originalDigest && fx.restartCalls().length === 0,
    `${fx.head()} ${fx.status()} ${fx.marked()}`,
  );
}

// A PATH dir whose rm fails for this install's node_modules (logging the try)
// and runs /bin/rm for anything else: the rollback's rm, and only it, fails.
function failingRm(fx) {
  const shim = path.join(fx.dir, "failing-rm");
  fsSync.mkdirSync(shim, { recursive: true });
  fsSync.writeFileSync(
    path.join(shim, "rm"),
    `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "${fx.nm}" ]; then\n    echo "$*" >> "${fx.rec}/rm-node-modules.log"\n` +
      '    echo "rm: fixture: cannot remove" >&2\n    exit 1\n  fi\ndone\nexec /bin/rm "$@"\n',
    { mode: 0o755 },
  );
  return shim;
}

// --- The cases ----------------------------------------------------------------------
const CASES = [
  {
    name: "refuses-dirty-tracked",
    async run(fx, expect) {
      fx.commitUpstream("docs", UPSTREAM_DOC);
      fsSync.appendFileSync(path.join(fx.clone, "CHANGELOG.md"), "\nA local edit.\n");
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["local changes", "CHANGELOG.md"], fetched: false });
      expect("the local edit is still there", readText(path.join(fx.clone, "CHANGELOG.md")).endsWith("A local edit.\n"));
    },
  },
  {
    name: "refuses-dirty-untracked",
    async run(fx, expect) {
      fx.commitUpstream("docs", UPSTREAM_DOC);
      fsSync.writeFileSync(path.join(fx.clone, "notes.txt"), "ada's notes\n");
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["local changes", "notes.txt"], fetched: false });
    },
  },
  {
    name: "refuses-diverged",
    async run(fx, expect) {
      fx.commitUpstream("docs", UPSTREAM_DOC);
      fsSync.writeFileSync(path.join(fx.clone, "local.md"), "local\n");
      fx.git(fx.clone, ["add", "local.md"]);
      fx.git(fx.clone, ["commit", "--quiet", "-m", "a local commit"]);
      const local = fx.head();
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["1 commit(s) that origin/main does not"], head: local, fetched: false });
    },
  },
  {
    name: "refuses-no-upstream",
    async run(fx, expect) {
      fx.git(fx.clone, ["branch", "--unset-upstream"]);
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["has no upstream"] });
    },
  },
  {
    name: "refuses-symlinked-node-modules",
    async run(fx, expect) {
      const shared = path.join(fx.dir, "shared-install");
      fsSync.renameSync(fx.nm, shared);
      fsSync.symlinkSync(shared, fx.nm);
      fx.commitUpstream("lock", LOCK_BUMP);
      const r = await fx.update();
      expect("refused (exit 1): node_modules is a symlink", r.code === 1 && r.stderr.includes("is a symlink") && r.stderr.includes("Nothing changed."), show(r));
      expect(
        "HEAD unchanged, no fetch, the link and its target untouched, no npm, no launchctl call",
        fx.head() === fx.oldHead && fx.originMain() === fx.oldHead && fsSync.lstatSync(fx.nm).isSymbolicLink() &&
          treeDigest(shared) === fx.originalDigest && fx.npmCalls().length === 0 && fx.launchctlCalls().length === 0,
      );
    },
  },
  {
    name: "refuses-probe-mode-without-restart-override",
    async run(fx, expect) {
      fx.commitUpstream("docs", UPSTREAM_DOC);
      fx.ownJob();
      const canonical = await fx.update(["--yes"], { env: { SCRIPTORIUM_UPDATE_RESTART: undefined } });
      const legacy = await fx.update(["--yes"], { env: { SCRIPTORIUM_UPDATE_RESTART: undefined, SCRIPTORIUM_MODE: undefined, REPORT_VIEWER_MODE: "probe" } });
      // The raw env is read before anything resolves: a probe spelling refuses
      // even beside a canonical one that says otherwise (which config.js
      // would reject as a conflict, not as probe mode).
      const mixed = await fx.update(["--check"], { env: { SCRIPTORIUM_UPDATE_RESTART: undefined, SCRIPTORIUM_MODE: "primary", REPORT_VIEWER_MODE: "probe" } });
      for (const [label, r] of [["SCRIPTORIUM_MODE=probe", canonical], ["REPORT_VIEWER_MODE=probe", legacy], ["REPORT_VIEWER_MODE=probe beside SCRIPTORIUM_MODE=primary", mixed]]) {
        expect(`${label} without SCRIPTORIUM_UPDATE_RESTART: refused (exit 1)`,
          r.code === 1 && r.stderr.includes("SCRIPTORIUM_UPDATE_RESTART is not set") && r.stderr.includes("Nothing changed."), show(r));
      }
      expect("before any fetch, launchctl call, npm or restart", fx.head() === fx.oldHead && fx.originMain() === fx.oldHead &&
        fx.launchctlCalls().length === 0 && fx.npmCalls().length === 0 && fx.restartCalls().length === 0);
    },
  },
  {
    name: "refuses-rewritten-upstream",
    async run(fx, expect) {
      fx.commitUpstream("rewritten history", UPSTREAM_DOC, { amend: true, force: true });
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["no longer contains"], fetched: true });
    },
  },
  {
    name: "no-tty-without-yes-refuses",
    async run(fx, expect) {
      fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update([], { input: "y\n" });
      expectUnchanged(fx, expect, r, { words: ["no terminal to confirm on"], fetched: true });
    },
  },
  {
    name: "check-prints-notes-changes-nothing",
    async run(fx, expect) {
      const changelog = CHANGELOG_010
        .replace("- An unreleased fix this checkout already has.\n", "- An unreleased fix this checkout already has.\n- A fresh unreleased fix for acme widgets.\n")
        .replace("## [0.1.0]", "## [0.2.0] - 2026-02-01\n\n### Added\n\n- Acme widgets dance on request.\n\n### Upgrade notes\n\n- Nothing to do.\n\n## [0.1.0]");
      fx.commitUpstream("acme 0.2.0", { ...LOCK_BUMP, "package.json": pkgFor("0.2.0", "1.1.0"), "CHANGELOG.md": changelog });
      const r = await fx.update(["--", "--check"]);
      expect("--check (after a `--`) exits 0 and says nothing changed", r.code === 0 && r.stdout.includes("--check: nothing changed."), show(r));
      const swallowed = await fx.update([], { env: { npm_config_check: "true" } });
      expect("`npm run update --check` (npm keeps it: npm_config_check=true, no argument) is a --check too",
        swallowed.code === 0 && swallowed.stdout.includes("--check: nothing changed."), show(swallowed));
      expect(
        "it prints the version change, the [0.2.0] section (with its upgrade notes) and the new [Unreleased] entry",
        r.stdout.includes("Version 0.1.0 -> 0.2.0") && r.stdout.includes("## [0.2.0] - 2026-02-01") && r.stdout.includes("- Acme widgets dance on request.") &&
          r.stdout.includes("### Upgrade notes") && r.stdout.includes("- A fresh unreleased fix for acme widgets."),
        r.stdout,
      );
      expect(
        "not the [0.1.0] section, an entry the checkout already has, or the link line",
        !r.stdout.includes("## [0.1.0]") && !r.stdout.includes("The first acme release") && !r.stdout.includes("already has") && !r.stdout.includes("example.com/acme"),
        r.stdout,
      );
      expect("it prints the plan: npm ci for the lock change, no restart (no job)",
        r.stdout.includes("Dependencies: npm ci (package-lock.json changes)") && r.stdout.includes("Restart: none (launchd has no job"), r.stdout);
      expect(
        "nothing changed: HEAD, tree, node_modules (no stamp), no npm, no restart, no snapshot",
        fx.head() === fx.oldHead && fx.status() === "" && treeDigest(fx.nm) === fx.originalDigest && fx.npmCalls().length === 0 &&
          fx.restartCalls().length === 0 && !fsSync.existsSync(path.join(fx.state, "backups")),
      );
    },
  },
  {
    name: "ff-only-no-lock-change",
    async run(fx, expect) {
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      // A tag on a commit no branch reaches: only `git fetch --tags` brings it.
      const tree = fx.git(fx.seed, ["rev-parse", "HEAD^{tree}"]);
      const loose = fx.git(fx.seed, ["commit-tree", tree, "-m", "a tagged commit off every branch"]);
      fx.git(fx.seed, ["tag", "acme-loose-tag", loose]);
      fx.git(fx.seed, ["push", "--quiet", "origin", "refs/tags/acme-loose-tag"]);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("step 2 fetched with --tags (a tag off every branch arrived)",
        fx.git(fx.clone, ["rev-parse", "--verify", "--quiet", "refs/tags/acme-loose-tag"], { allowFail: true }) === loose);
      expect("no npm, no snapshot, node_modules unchanged but for the ABI stamp",
        fx.npmCalls().length === 0 && !fsSync.existsSync(fx.snapshot) && treeDigest(fx.nm, { skip: noStamp }) === fx.originalDigest);
      expect("the ABI stamp now names this node's ABI", fx.stamp() === `${ABI}\n`, String(fx.stamp()));
      expect("no owned service: no restart, and it says restart your server",
        fx.restartCalls().length === 0 && r.stdout.includes("restart your server") && r.stdout.includes("launchd has no job"), r.stdout);
    },
  },
  {
    name: "lock-change-runs-npm-ci",
    async run(fx, expect) {
      fsSync.mkdirSync(fx.snapshot, { recursive: true });
      fsSync.writeFileSync(path.join(fx.snapshot, "STALE"), "an older snapshot\n");
      const target = fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      const calls = fx.npmCalls();
      expect("npm ci ran once, in the install, with the service's node (PATH's, BIN/node) first on PATH",
        calls.length === 1 && calls[0][0] === "ci" && calls[0][1] === `cwd=${fx.clone}` && calls[0][2] === `path0=${BIN}`, JSON.stringify(calls));
      expect("the snapshot is the old node_modules, byte for byte, and replaced the older one",
        treeDigest(fx.snapshot) === fx.originalDigest && !fsSync.existsSync(path.join(fx.snapshot, "STALE")) &&
          !fsSync.existsSync(path.join(path.dirname(fx.snapshot), "partial")));
      const installed = JSON.parse(readText(path.join(fx.nm, ".package-lock.json")));
      expect("node_modules is the new install, with the ABI stamp",
        installed.packages["node_modules/acme-widget"].version === "1.1.0" && fx.marked() === "installed by fake npm ci\n" && fx.stamp() === `${ABI}\n`);
    },
  },
  {
    name: "abi-change-runs-npm-rebuild",
    stamp: "1",
    async run(fx, expect) {
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      const calls = fx.npmCalls();
      expect("npm rebuild ran once (only the ABI changed), and it said why",
        calls.length === 1 && calls[0][0] === "rebuild" && r.stdout.includes(`module ABI changed from 1 to ${ABI}`), JSON.stringify(calls));
      expect("the snapshot holds the old node_modules; the rebuilt tree has the new stamp",
        treeDigest(fx.snapshot) === fx.originalDigest && fsSync.existsSync(path.join(fx.nm, "acme-widget", "REBUILT")) && fx.stamp() === `${ABI}\n`);
    },
  },
  {
    name: "abi-change-up-to-date",
    stamp: "1",
    async run(fx, expect) {
      const r = await fx.update();
      expect("up to date but the ABI changed: exit 0, HEAD unchanged", r.code === 0 && fx.head() === fx.oldHead && r.stdout.includes("is up to date with"), show(r));
      expect("npm rebuild ran, the stamp is updated", fx.npmCalls().map((c) => c[0]).join() === "rebuild" && fx.stamp() === `${ABI}\n`);
    },
  },
  {
    name: "up-to-date-nothing-to-do",
    async run(fx, expect) {
      fx.ownJob();
      const r = await fx.update();
      expect("already up to date: exit 0, nothing to do", r.code === 0 && r.stdout.includes("Already up to date"), show(r));
      expect("no npm, no restart, no snapshot, node_modules untouched (no stamp)",
        fx.npmCalls().length === 0 && fx.restartCalls().length === 0 && !fsSync.existsSync(path.join(fx.state, "backups")) && treeDigest(fx.nm) === fx.originalDigest);
    },
  },
  {
    name: "npm-ci-failure-restores-snapshot",
    async run(fx, expect) {
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "fail\n");
      fx.ownJob();
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update();
      expectRolledBack(fx, expect, r, ["npm ci failed", "node_modules is back as it was", "Remedy: "]);
      expect("the half install is gone and the snapshot was moved back (not copied)",
        !fsSync.existsSync(path.join(fx.nm, "HALF-INSTALLED")) && fx.marked() === `${fx.marker}\n` && !fsSync.existsSync(fx.snapshot));
    },
  },
  {
    name: "preflight-failure-resets-head",
    async run(fx, expect) {
      fx.ownJob();
      const original = readText(path.join(fx.clone, "server.js"));
      fx.commitUpstream("a broken server.js", { "server.js": STANDIN("server.js", 'import "./missing-module.js";\n') });
      const r = await fx.update();
      expectRolledBack(fx, expect, r, ["Preflight failed for", "server.js imports", "missing-module.js"]);
      expect("no npm, so no snapshot; server.js is the old one",
        fx.npmCalls().length === 0 && !fsSync.existsSync(path.join(fx.state, "backups")) && readText(path.join(fx.clone, "server.js")) === original);
    },
  },
  {
    name: "preflight-failure-restores-node-modules",
    async run(fx, expect) {
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "stale\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update();
      expectRolledBack(fx, expect, r, ["installed dependencies", "Remedy: npm ci, then run npm run update again", "node_modules is back as it was"]);
      expect("npm ci ran, then its tree was replaced by the snapshot", fx.npmCalls().map((c) => c[0]).join() === "ci" && !fsSync.existsSync(fx.snapshot));
    },
  },
  {
    name: "migrate-refusal-stops-and-resets",
    async run(fx, expect) {
      const corrupt = path.join(fx.state, "workspaces.json");
      fsSync.writeFileSync(corrupt, "{ not json\n");
      fx.ownJob();
      fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectRolledBack(fx, expect, r, ["workspaces (workspaces.json): quarantined", "the state migration dry run refuses"]);
      expect("the state file is untouched and nothing was quarantined in the state dir",
        readText(corrupt) === "{ not json\n" && fsSync.readdirSync(fx.state).join() === "workspaces.json", fsSync.readdirSync(fx.state).join());
    },
  },
  {
    name: "interrupted-npm-ci-rolls-back",
    async run(fx, expect) {
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "interrupt\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update();
      // The trap usually runs first ("interrupted"); when bash sees npm's exit
      // before the signal, the npm failure rolls back and the late signal is
      // ignored. Either way the rollback finishes.
      expectRolledBack(fx, expect, r, ["node_modules is back as it was"]);
      expect("it rolled back for the interrupt or for npm's exit it caused",
        r.stderr.includes("update: interrupted") || r.stderr.includes("update: npm ci failed"), show(r));
      expect("the half install is gone", !fsSync.existsSync(path.join(fx.nm, "HALF-INSTALLED")) && fx.marked() === `${fx.marker}\n`);
    },
  },
  {
    name: "update-sh-rewritten-by-the-merge",
    async run(fx, expect) {
      // The merge replaces the running script with one whose every line moved:
      // bash has read all of it before step 3 (main runs from the last line).
      const filler = Array.from({ length: 400 }, (_, i) => `# filler line ${i} so that every byte offset of the old script lands elsewhere`).join("\n");
      const target = fx.commitUpstream("update.sh moves", {
        "scripts/update.sh": (old) => old.replace("set -euo pipefail\n", `set -euo pipefail\n${filler}\necho "NEW SCRIPT RAN" >&2\n`),
      });
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("the old run finished as the old script (the new one never ran mid-way)",
        !r.out.includes("NEW SCRIPT RAN") && r.stdout.includes("restart your server"), show(r));
    },
  },
  {
    name: "usage-and-seam-conflicts",
    async run(fx, expect) {
      const help = await fx.update(["--help"]);
      const bogus = await fx.update(["--bogus"]);
      const conflict = await fx.update(["--yes"], { env: { REPORT_VIEWER_UPDATE_NPM: "/var/empty/other-npm" } });
      const printsAfterConflict = fx.launchctlCalls().length;
      const legacyOnly = await fx.update(["--check"], {
        env: { SCRIPTORIUM_UPDATE_RESTART: undefined, REPORT_VIEWER_UPDATE_RESTART: path.join(BIN, "fake-restart") },
      });
      expect("--help exits 0 with the usage; an unknown argument exits 2",
        help.code === 0 && help.stdout.includes("Usage: npm run update [-- [--check] [--yes]]") && bogus.code === 2 && bogus.stderr.includes("unknown argument --bogus"), `${show(help)} || ${show(bogus)}`);
      expect("the two spellings of a seam with different values: exit 2, before anything",
        conflict.code === 2 && conflict.stderr.includes("SCRIPTORIUM_UPDATE_NPM and REPORT_VIEWER_UPDATE_NPM differ") && printsAfterConflict === 0, show(conflict));
      expect("REPORT_VIEWER_UPDATE_RESTART alone counts as the restart override (probe mode passes step 0)",
        legacyOnly.code === 0 && legacyOnly.stdout.includes("Already up to date"), show(legacyOnly));
      expect("nothing changed", fx.head() === fx.oldHead && treeDigest(fx.nm) === fx.originalDigest && fx.npmCalls().length === 0);
    },
  },
  {
    name: "restart-failure-rolls-back",
    async run(fx, expect) {
      fsSync.writeFileSync(path.join(fx.rec, "restart-fails"), "1\n");
      fx.ownJob();
      fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expect("the restart failed: exit 3, rolled back", r.code === 3 && r.stderr.includes("the restart failed") && fx.head() === fx.oldHead && fx.status() === "", show(r));
      expect("the restart was tried once", fx.restartCalls().length === 1, fx.restartCalls().join(" | "));
      expect("node_modules is byte-identical (no ABI stamp: it is written only once the update is done)", treeDigest(fx.nm) === fx.originalDigest);
    },
  },
  {
    name: "restart-owned-service",
    async run(fx, expect) {
      fx.ownJob({ inherited: { SCRIPTORIUM_STATE_DIR: "/var/empty/decoy-state" } });
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("the owned service is restarted once through the seam: restart --label <label>, in the install",
        fx.restartCalls().join(" | ") === `restart --label ${LABEL}\tcwd=${fx.clone}` && r.stdout.includes(`restarted launchd job ${LABEL}`),
        `${fx.restartCalls().join(" | ")} ${r.stdout}`);
      expect("launchctl was asked `print` once", fx.launchctlCalls().join(" | ") === `print gui/${UID}/${LABEL}`, fx.launchctlCalls().join(" | "));
    },
  },
  {
    name: "restart-owned-default-state-dir",
    async run(fx, expect) {
      const defaultDir = process.platform === "darwin"
        ? path.join(fx.home, "Library", "Application Support", "scriptorium")
        : path.join(fx.home, ".local", "state", "scriptorium");
      fx.job({ args: [NODE_SHIM, path.join(fx.clone, "server.js")] });
      const target = fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], { env: { SCRIPTORIUM_STATE_DIR: undefined } });
      expectUpdated(fx, expect, r, target);
      expect("an absolute server.js, no working directory, no state dir on either side: owned, restarted",
        fx.restartCalls().length === 1 && r.stdout.includes(`on the state dir ${defaultDir}`), `${fx.restartCalls().join(" | ")} ${r.stdout}`);
      expect("the snapshot went to the default state dir's backups (a path with a space)",
        treeDigest(path.join(snapshotDir(defaultDir, fx.clone), "node_modules")) === fx.originalDigest);
    },
  },
  {
    name: "no-restart-foreign-program",
    async run(fx, expect) {
      const other = path.join(fx.dir, "other-acme");
      fx.job({ workdir: other, env: { SCRIPTORIUM_STATE_DIR: fx.state } });
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("a job running another checkout is not restarted: it says restart your server, exit 0",
        fx.restartCalls().length === 0 && r.stdout.includes(`it runs ${path.join(other, "server.js")}, not this checkout's server.js`) &&
          r.stdout.includes("restart your server"), r.stdout);
    },
  },
  {
    name: "no-restart-server-js-elsewhere",
    async run(fx, expect) {
      const other = path.join(fx.dir, "other-acme", "server.js");
      fx.job({ args: [process.execPath, other], workdir: fx.clone, env: { SCRIPTORIUM_STATE_DIR: fx.state } });
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("its working directory is this checkout but its server.js is another's: not restarted",
        fx.restartCalls().length === 0 && r.stdout.includes(`it runs ${other}`) && r.stdout.includes("restart your server"), r.stdout);
    },
  },
  {
    name: "no-restart-foreign-state-dir",
    async run(fx, expect) {
      const otherState = path.join(fx.dir, "other-state");
      fx.ownJob({ env: { SCRIPTORIUM_STATE_DIR: otherState } });
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("a job of this checkout on another state dir is not restarted: restart your server, exit 0",
        fx.restartCalls().length === 0 && r.stdout.includes(`on the state dir ${otherState}, not ${fx.state}`) && r.stdout.includes("restart your server"), r.stdout);
    },
  },
  {
    name: "refuses-detached-head",
    async run(fx, expect) {
      fx.commitUpstream("docs", UPSTREAM_DOC);
      fx.git(fx.clone, ["checkout", "--quiet", "--detach"]);
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["HEAD is detached"], fetched: false });
    },
  },
  {
    name: "refuses-big-dirty-listing",
    async run(fx, expect) {
      // More porcelain than a pipe holds: the listing stops at 10 lines, and
      // the refusal still says why (no `printf | head` under pipefail).
      fx.commitUpstream("docs", UPSTREAM_DOC);
      const pad = "x".repeat(60);
      for (let i = 0; i < 3000; i += 1) fsSync.writeFileSync(path.join(fx.clone, `untracked-${i}-${pad}.txt`), "");
      const r = await fx.update();
      expectUnchanged(fx, expect, r, { words: ["local changes", "... and 2990 more"], fetched: false });
      expect("it listed only the first 10", r.stderr.split("\n").filter((line) => line.startsWith("?? ")).length === 10, show(r));
    },
  },
  {
    name: "merges-the-planned-target",
    async run(fx, expect) {
      // One more upstream commit is pushed and fetched while update.sh is
      // between its plan and its merge (an IDE's autofetch): it is not merged.
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      fsSync.writeFileSync(path.join(fx.seed, "docs", "later.md"), "A later upstream change.\n");
      fx.git(fx.seed, ["add", "-A"]);
      fx.git(fx.seed, ["commit", "--quiet", "-m", "a later commit nobody was shown"]);
      const later = fx.git(fx.seed, ["rev-parse", "HEAD"]);
      fx.hook("on-print", `git -C '${fx.seed}' push --quiet origin main\ngit -C '${fx.clone}' fetch --quiet origin`);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("the shown and confirmed target was merged, not the @{u} a fetch moved meanwhile",
        fx.originMain() === later && r.stdout.includes("1 commit(s)") && !r.stdout.includes("nobody was shown"), show(r));
    },
  },
  {
    name: "no-node-modules-runs-npm-ci",
    async run(fx, expect) {
      fsSync.rmSync(fx.nm, { recursive: true, force: true });
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expectUpdated(fx, expect, r, target);
      expect("no node_modules: npm ci ran and said why, with nothing to copy first",
        fx.npmCalls().map((c) => c[0]).join() === "ci" && r.stdout.includes("there is no node_modules") && !fsSync.existsSync(fx.snapshot), show(r));
      expect("node_modules is the new install", fx.marked() === "installed by fake npm ci\n");
    },
  },
  {
    name: "no-node-modules-failed-ci-removes-it",
    async run(fx, expect) {
      fsSync.rmSync(fx.nm, { recursive: true, force: true });
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "fail\n");
      fx.commitUpstream("docs", UPSTREAM_DOC);
      const r = await fx.update();
      expect("npm ci failed: exit 3, rolled back, saying node_modules is removed again",
        r.code === 3 && r.stderr.includes("Rolled back to") && r.stderr.includes("node_modules is removed again"), show(r));
      expect("HEAD back, tree clean, and no node_modules (there was none before)",
        fx.head() === fx.oldHead && fx.status() === "" && !fsSync.existsSync(fx.nm));
    },
  },
  {
    name: "rollback-keeps-a-change-made-mid-run",
    async run(fx, expect) {
      // npm edits a file the merge added, then fails: reset --keep refuses to
      // drop that edit (--hard would), so the rollback stops at exit 4 and
      // says what is done and what is left.
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "edit-fail\n");
      const target = fx.commitUpstream("docs and acme-widget 1.1.0", { ...UPSTREAM_DOC, ...LOCK_BUMP });
      const r = await fx.update();
      expect("exit 4: the rollback did not finish, naming the reset left to run and what it did",
        r.code === 4 && r.stderr.includes("The rollback did not finish") && r.stderr.includes(`reset --keep ${fx.oldHead}`) &&
          r.stderr.includes("done: node_modules is back as it was") && r.stderr.includes("Remedy: "), show(r));
      expect("the edit is still there, HEAD is still the target, node_modules is byte-identical",
        readText(path.join(fx.clone, "docs", "acme.md")).includes("An edit made while the update ran.") && fx.head() === target &&
          treeDigest(fx.nm) === fx.originalDigest);
    },
  },
  {
    name: "preflight-without-pass-line-refuses",
    async run(fx, expect) {
      // A preflight that exits 0 without its pass line (truncated, its CLI
      // moved) is a refusal, as for preflight.sh.
      const lead = "return `Preflight passed for $" + "{appDir} (`;";
      const original = readText(path.join(fx.clone, "restart-preflight.js"));
      expect("the fixture's preflight prints its pass line from one place", original.split(lead).length === 2);
      fx.commitUpstream("a preflight without its pass line", { "restart-preflight.js": original.replace(lead, "return `Preflight fine for $" + "{appDir} (`;") });
      const r = await fx.update();
      expectRolledBack(fx, expect, r, ["the restart preflight refused the updated checkout"]);
    },
  },
  {
    name: "migrate-dry-run-exit-status-refuses",
    async run(fx, expect) {
      // Clean results but a non-zero exit: the exit status alone refuses.
      fx.commitUpstream("a state.mjs whose dry run exits 3", {
        "scripts/state.mjs": 'console.log(JSON.stringify({ results: [] }));\nprocess.exit(3);\n',
      });
      const r = await fx.update();
      expectRolledBack(fx, expect, r, ["scripts/state.mjs migrate --dry-run failed (exit 3)"]);
    },
  },
  {
    name: "second-signal-during-rollback",
    async run(fx, expect) {
      // npm interrupts the run (SIGTERM to its group); then, while the
      // rollback removes node_modules, an rm shim sends TERM, INT and HUP to
      // the whole group again (an impatient second Ctrl-C, a closed terminal).
      const shim = path.join(fx.dir, "shim");
      fsSync.mkdirSync(shim);
      fsSync.writeFileSync(
        path.join(shim, "rm"),
        `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "${fx.nm}" ]; then\n    echo "$*" >> "${fx.rec}/rm-node-modules.log"\n` +
          "    kill -TERM 0; kill -INT 0; kill -HUP 0\n    break\n  fi\ndone\nexec /bin/rm \"$@\"\n",
        { mode: 0o755 },
      );
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "interrupt\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], { env: { PATH: `${shim}:${fx.env.PATH}` } });
      expectRolledBack(fx, expect, r, ["node_modules is back as it was"]);
      expect("the shim signalled the group while the rollback ran", readLines(path.join(fx.rec, "rm-node-modules.log")).length >= 1);
    },
  },
  {
    name: "closed-stdout-mid-update-rolls-back",
    async run(fx, expect) {
      // `npm run update -- --yes | head`: stdout's reader goes away during npm
      // ci, which then succeeds; the next write fails, and that rolls back.
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "slow-ok\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], {
        onSpawn: async (child) => {
          if (await fx.whenFile("npm-started")) child.stdout.destroy();
          fsSync.writeFileSync(path.join(fx.rec, "go"), "1\n");
        },
      });
      expectRolledBack(fx, expect, r, ["stopped by an unexpected error", "node_modules is back as it was"]);
      expect("npm ci had finished (its tree was replaced by the copy)", fx.npmCalls().map((c) => c[0]).join() === "ci" && !fsSync.existsSync(fx.snapshot));
    },
  },
  {
    name: "closed-stdout-during-snapshot-rolls-back",
    async run(fx, expect) {
      // stdout's reader goes away while step 4 copies node_modules, so the
      // next write is bash's own (say), not a child's: with SIGPIPE ignored
      // from step 3 it fails (EPIPE) instead of killing bash, and a later
      // checked write rolls back. A cp shim holds the copy until stdout is shut.
      const shim = path.join(fx.dir, "shim");
      fsSync.mkdirSync(shim);
      fsSync.writeFileSync(
        path.join(shim, "cp"),
        `#!/bin/sh\nfor a in "$@"; do last="$a"; done\ncase "$last" in\n  */partial/node_modules)\n    : > "${fx.rec}/cp-started"\n` +
          `    i=0; while [ ! -f "${fx.rec}/go" ] && [ "$i" -lt 600 ]; do sleep 0.05; i=$((i + 1)); done ;;\nesac\nexec /bin/cp "$@"\n`,
        { mode: 0o755 },
      );
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], {
        env: { PATH: `${shim}:${fx.env.PATH}` },
        onSpawn: async (child) => {
          if (await fx.whenFile("cp-started")) child.stdout.destroy();
          fsSync.writeFileSync(path.join(fx.rec, "go"), "1\n");
        },
      });
      expect("bash was not killed by SIGPIPE", !r.signal && r.code !== 141, show(r));
      expectRolledBack(fx, expect, r, ["stopped by an unexpected error", "node_modules is back as it was"]);
    },
  },
  {
    name: "closed-stdout-after-merge-rolls-back",
    async run(fx, expect) {
      // stdout's reader goes away right after the merge, before step 4: the
      // "Merged: ..." line is the failed write, so the rollback must already
      // cover step 3 (STARTED is set before the merge, not later).
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], {
        env: fx.holdBefore('say "Merged: ', "merged"),
        onSpawn: async (child) => {
          if (await fx.whenFile("merged")) child.stdout.destroy();
          fsSync.writeFileSync(path.join(fx.rec, "go"), "1\n");
        },
      });
      expect("the hold was reached after the merge", fsSync.existsSync(path.join(fx.rec, "merged")), show(r));
      expectRolledBack(fx, expect, r, ["stopped by an unexpected error"]);
      expect("it stopped before step 4: no npm, no copy", fx.npmCalls().length === 0 && !fsSync.existsSync(fx.snapshot), show(r));
    },
  },
  {
    name: "closed-stdout-at-restart-line-rolls-back",
    async run(fx, expect) {
      // stdout's reader goes away as step 7 says "Restarting the service...",
      // before the restart ran: that failed write rolls back (DONE is set only
      // once the restart succeeded), and nothing was restarted.
      fx.ownJob();
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], {
        env: fx.holdBefore('say "Restarting the service', "restart-line"),
        onSpawn: async (child) => {
          if (await fx.whenFile("restart-line")) child.stdout.destroy();
          fsSync.writeFileSync(path.join(fx.rec, "go"), "1\n");
        },
      });
      expect("the hold was reached at step 7", fsSync.existsSync(path.join(fx.rec, "restart-line")), show(r));
      expectRolledBack(fx, expect, r, ["stopped by an unexpected error", "node_modules is back as it was"]);
      expect("npm ci had run, and the restart never did", fx.npmCalls().map((c) => c[0]).join() === "ci" && fx.restartCalls().length === 0, show(r));
    },
  },
  {
    name: "rollback-cannot-remove-new-node-modules",
    async run(fx, expect) {
      // No node_modules before, npm ci fails, and the rollback's `rm -rf
      // node_modules` fails too (an rm shim): exit 4, with HEAD back and the
      // rm left to run named.
      fsSync.rmSync(fx.nm, { recursive: true, force: true });
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "fail\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], { env: { PATH: `${failingRm(fx)}:${fx.env.PATH}` } });
      expect("exit 4: the rollback did not finish; HEAD is back, and the rm left to run is named",
        r.code === 4 && r.stderr.includes("The rollback did not finish") && r.stderr.includes("done: HEAD is back at") &&
          r.stderr.includes(`left: there was no node_modules before, and the half-made one is still there; run: rm -rf "${fx.nm}"`) &&
          r.stderr.includes("Remedy: "), show(r));
      expect("HEAD at the old commit, tree clean, the half-made node_modules still there, the rm tried",
        fx.head() === fx.oldHead && fx.status() === "" && fsSync.existsSync(path.join(fx.nm, "HALF-INSTALLED")) &&
          readLines(path.join(fx.rec, "rm-node-modules.log")).length >= 1, `${fx.head()} ${fx.status()}`);
    },
  },
  {
    name: "rollback-cannot-restore-node-modules",
    async run(fx, expect) {
      // node_modules existed, so step 4 copied it; npm ci fails, and the
      // rollback's `rm -rf node_modules && mv <copy> node_modules` fails at
      // the rm: exit 4, the command left to run named, and the copy kept.
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "fail\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], { env: { PATH: `${failingRm(fx)}:${fx.env.PATH}` } });
      expect("exit 4: HEAD is back, and the rm && mv left to run is named",
        r.code === 4 && r.stderr.includes("The rollback did not finish") && r.stderr.includes("done: HEAD is back at") &&
          r.stderr.includes(`left: node_modules is not back; run: rm -rf "${fx.nm}" && mv "${fx.snapshot}" "${fx.nm}"`) &&
          !r.stderr.includes("Rolled back to"), show(r));
      expect("HEAD at the old commit, tree clean, the copy still there to move back",
        fx.head() === fx.oldHead && fx.status() === "" && treeDigest(fx.snapshot) === fx.originalDigest,
        `${fx.head()} ${fx.status()}`);
    },
  },
  {
    name: "dead-output-and-signal-rolls-back",
    async run(fx, expect) {
      // Both outputs gone (Ctrl-C under `| tee` kills tee too), then SIGINT to
      // the group mid npm ci: nothing can be printed, and the rollback finishes.
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "hang\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--yes"], {
        onSpawn: async (child) => {
          if (!(await fx.whenFile("npm-started"))) return;
          child.stdout.destroy();
          child.stderr.destroy();
          process.kill(-child.pid, "SIGINT");
        },
      });
      expect("exit 3, not killed, although nothing could be printed", r.code === 3 && !r.signal, show(r));
      expect("HEAD back, tree clean, node_modules byte-identical, no restart",
        fx.head() === fx.oldHead && fx.status() === "" && treeDigest(fx.nm) === fx.originalDigest && fx.restartCalls().length === 0);
    },
  },
  {
    name: "terminal-hangup-mid-npm-rolls-back",
    needs: "python3",
    async run(fx, expect) {
      // On a terminal that closes mid npm ci: SIGHUP, and every later write
      // to the terminal fails (EIO).
      fsSync.writeFileSync(path.join(fx.rec, "npm-mode"), "hang\n");
      fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.updateOnPty("hangup", path.join(fx.rec, "npm-started"), ["--yes"]);
      expect("the terminal closed mid npm ci: exit 3 (rolled back), not 1", r.closed && r.code === 3, JSON.stringify(r).slice(-1500));
      expect("HEAD back, tree clean, node_modules byte-identical, no copy left behind",
        fx.head() === fx.oldHead && fx.status() === "" && treeDigest(fx.nm) === fx.originalDigest && !fsSync.existsSync(fx.snapshot));
    },
  },
  {
    name: "tty-confirm-y-updates",
    needs: "python3",
    async run(fx, expect) {
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const no = await fx.updateOnPty("answer", "n", []);
      expect("asked on the terminal, a typed n refuses (exit 1, HEAD unchanged)",
        no.sent && no.code === 1 && no.out.includes("not confirmed") && fx.head() === fx.oldHead, JSON.stringify(no).slice(-1500));
      const yes = await fx.updateOnPty("answer", "y", []);
      expect("a typed y confirms: exit 0 at the upstream's head",
        yes.sent && yes.code === 0 && yes.out.includes("Update now? [y/N]") && fx.head() === target, JSON.stringify(yes).slice(-1500));
    },
  },
  {
    name: "update-sh-appended-in-place",
    async run(fx, expect) {
      // A write into the running script's own inode (git's checkout replaces
      // the file instead): bash must never read past the last line.
      const script = path.join(fx.clone, "scripts", "update.sh");
      fx.hook("on-print", `printf '\\necho "APPENDED LINES RAN" >&2\\nexit 7\\n' >> '${script}'`);
      const target = fx.commitUpstream("docs", UPSTREAM_DOC);
      const inode = fsSync.statSync(script).ino;
      const r = await fx.update();
      expect("updated (exit 0), and the lines appended mid-run never ran", r.code === 0 && fx.head() === target && !r.out.includes("APPENDED LINES RAN"), show(r));
      expect("the lines went into the file the run was reading (same inode, now modified)",
        fsSync.statSync(script).ino === inode && readText(script).includes("APPENDED LINES RAN") && fx.status() === "M scripts/update.sh", fx.status());
    },
  },
  {
    name: "ownership-verdicts",
    async run(fx, expect) {
      // update-env.mjs --job, the verdict update.sh evals, over jobs a prefix
      // match or a missing working-directory check would own.
      const verdict = (opts) => {
        const r = spawnSync(NODE_SHIM, [path.join(fx.clone, "scripts", "update-env.mjs"), "--job", fx.state], {
          cwd: fx.clone,
          env: fx.env,
          input: jobText(opts),
          encoding: "utf8",
        });
        return { owned: /^OWNED='1'$/m.test(r.stdout), reason: (/^OWN_REASON='(.*)'$/m.exec(r.stdout) || [])[1] || `exit ${r.status}: ${r.stderr}` };
      };
      const env = { SCRIPTORIUM_STATE_DIR: fx.state };
      const sibling = `${fx.clone}-old`;
      const rows = [
        ["a sibling checkout whose path has this one's as a prefix", { args: [NODE_SHIM, path.join(sibling, "server.js")], workdir: fx.clone, env }, false, `it runs ${path.join(sibling, "server.js")}`],
        ["a server.js inside this checkout that is not its own", { args: [NODE_SHIM, path.join(fx.clone, "vendor", "server.js")], workdir: fx.clone, env }, false, "vendor/server.js, not this checkout"],
        ["this checkout on a state dir whose path has this one's as a prefix", { workdir: fx.clone, env: { SCRIPTORIUM_STATE_DIR: `${fx.state}-old` } }, false, `on the state dir ${fx.state}-old, not`],
        ["no server.js named, working directory elsewhere", { args: [NODE_SHIM, "index.mjs"], workdir: path.join(fx.dir, "other-acme"), env }, false, "names no server.js"],
        ["no server.js named, working directory a prefix-sharing sibling", { args: [NODE_SHIM, "index.mjs"], workdir: sibling, env }, false, `working directory is ${sibling},`],
        ["no server.js named, working directory this checkout", { args: [NODE_SHIM, "index.mjs"], workdir: fx.clone, env }, true, `on the state dir ${fx.state}`],
        ["an environment whose two state dir spellings differ", { workdir: fx.clone, env: { ...env, REPORT_VIEWER_STATE_DIR: `${fx.state}-x` } }, false, "its environment does not resolve"],
      ];
      for (const [label, opts, owned, words] of rows) {
        const v = verdict(opts);
        expect(`--job, ${label}: ${owned ? "owned" : "not owned"}`, v.owned === owned && v.reason.includes(words), JSON.stringify(v));
      }
    },
  },
  {
    name: "plist-runs-this-checkout",
    platform: "darwin",
    async run(fx, expect) {
      // The label's plist runs this checkout (PLIST_HERE=1) with a service
      // node in its own dir: its state dir, mode, node and env are the
      // update's; the shell sets no state dir or mode.
      const node = fx.serviceNode();
      const plistState = path.join(fx.dir, "plist-state");
      fsSync.mkdirSync(plistState);
      const args = [node, path.join(fx.clone, "server.js")];
      const shellNone = { SCRIPTORIUM_STATE_DIR: undefined, SCRIPTORIUM_MODE: undefined };
      fx.plist({ args, workdir: fx.clone, env: { SCRIPTORIUM_STATE_DIR: plistState, SCRIPTORIUM_MODE: "probe" } });
      const target = fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const refused = await fx.update(["--check"], { env: { ...shellNone, SCRIPTORIUM_UPDATE_RESTART: undefined } });
      expect("the plist's mode is probe (the shell's is unset): refused without SCRIPTORIUM_UPDATE_RESTART, before any fetch",
        refused.code === 1 && refused.stderr.includes("SCRIPTORIUM_UPDATE_RESTART is not set") && fx.originMain() === fx.oldHead &&
          fx.launchctlCalls().length === 0, show(refused));
      const plist = fx.plist({ args, workdir: fx.clone, env: { SCRIPTORIUM_STATE_DIR: plistState, SCRIPTORIUM_MODE: "primary" } });
      fx.ownJob({ program: node, args, env: { SCRIPTORIUM_STATE_DIR: plistState, SCRIPTORIUM_MODE: "primary" } });
      const r = await fx.update(["--yes"], { env: shellNone });
      expectUpdated(fx, expect, r, target);
      const calls = fx.npmCalls();
      expect("owned on the plist's state dir and restarted once", fx.restartCalls().length === 1 && r.stdout.includes(`on the state dir ${plistState}`), show(r));
      expect("npm ci ran with the job's node's dir first on PATH",
        calls.length === 1 && calls[0][0] === "ci" && calls[0][2] === `path0=${path.dirname(node)}`, JSON.stringify(calls));
      expect("the node_modules copy is in the plist's state dir",
        treeDigest(path.join(snapshotDir(plistState, fx.clone), "node_modules")) === fx.originalDigest);
      const ran = readLines(path.join(fx.rec, "svc-node.log"));
      expect("the job's node ran the preflight with --plist <the plist>, and the dry run on the plist's state dir",
        ran.includes(`${fx.clone}/restart-preflight.js ${fx.clone} --plist ${plist}`) &&
          ran.includes(`${fx.clone}/scripts/state.mjs migrate --dry-run --state-dir ${plistState} --json`), ran.join(" | "));
    },
  },
  {
    name: "plist-runs-another-checkout",
    platform: "darwin",
    async run(fx, expect) {
      // The label's plist runs another checkout: its state dir and its mode
      // (probe) are not this checkout's, which uses its own (the default).
      const other = path.join(fx.dir, "other-acme");
      fsSync.mkdirSync(other, { recursive: true });
      const defaultDir = path.join(fx.home, "Library", "Application Support", "scriptorium");
      const plist = fx.plist({ args: [NODE_SHIM, path.join(other, "server.js")], workdir: other, env: { SCRIPTORIUM_STATE_DIR: path.join(fx.dir, "other-state"), SCRIPTORIUM_MODE: "probe" } });
      const target = fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const r = await fx.update(["--check"], { env: { SCRIPTORIUM_STATE_DIR: undefined, SCRIPTORIUM_MODE: undefined, SCRIPTORIUM_UPDATE_RESTART: undefined } });
      expect("--check exits 0 (no probe refusal) and plans its copy in this checkout's own default state dir",
        r.code === 0 && r.stdout.includes(`after copying node_modules to ${path.join(snapshotDir(defaultDir, fx.clone), "node_modules")}`) &&
          !r.out.includes("other-state"), show(r));
      // An update the loaded job owns (it was loaded from this checkout; the
      // plist file was edited since to run another one, not yet reloaded):
      // the preflight never takes that plist's env (PLIST_HERE=0: no --plist).
      const env = spawnSync(NODE_SHIM, [path.join(fx.clone, "scripts", "update-env.mjs"), "--env"], { cwd: fx.clone, env: fx.env, encoding: "utf8" });
      expect("update-env --env: PLIST_HERE='0' for a plist that runs another checkout",
        env.status === 0 && /^PLIST_HERE='0'$/m.test(env.stdout) && env.stdout.includes(`PLIST='${plist}'`), `${env.stdout}${env.stderr}`);
      const node = fx.serviceNode();
      fx.ownJob({ program: node, args: [node, path.join(fx.clone, "server.js")] });
      const u = await fx.update();
      expectUpdated(fx, expect, u, target);
      const ran = readLines(path.join(fx.rec, "svc-node.log"));
      expect("owned and restarted once; the job's node ran the preflight without --plist, and the dry run on this checkout's state dir",
        fx.restartCalls().length === 1 && ran.includes(`${fx.clone}/restart-preflight.js ${fx.clone}`) && !ran.some((line) => line.includes("--plist")) &&
          ran.includes(`${fx.clone}/scripts/state.mjs migrate --dry-run --state-dir ${fx.state} --json`) && !u.out.includes("other-state"),
        `${ran.join(" | ")} || ${show(u)}`);
    },
  },
  {
    name: "two-checkouts-share-a-state-dir",
    async run(fx, expect) {
      // Two clones on one state dir (as two clones on the per-user default),
      // both named acme in different parents: each keeps its own
      // node_modules copy (the copy's dir is keyed by path, not by name).
      const other = path.join(fx.dir, "b", "acme");
      fsSync.mkdirSync(path.dirname(other), { recursive: true });
      fx.git(fx.dir, ["clone", "--quiet", fx.upstream, other]);
      installTree(other, { marker: "clone b's install" });
      const otherDigest = treeDigest(path.join(other, "node_modules"));
      const target = fx.commitUpstream("acme-widget 1.1.0", LOCK_BUMP);
      const a = await fx.update();
      const b = await runScript(fx, path.join(other, "scripts", "update.sh"), ["--yes"]);
      const snapA = path.join(snapshotDir(fx.state, fx.clone), "node_modules");
      const snapB = path.join(snapshotDir(fx.state, other), "node_modules");
      const prev = path.join(fx.state, "backups", "node_modules.prev");
      const dirs = fsSync.existsSync(prev) ? fsSync.readdirSync(prev) : [];
      expect("the two clones share a name", path.basename(other) === path.basename(fx.clone));
      expect("both updated", a.code === 0 && b.code === 0 && fx.head() === target, `${show(a)} || ${show(b)}`);
      expect("each clone's copy is its own: two copy dirs, and the second update left the first one's alone",
        dirs.length === 2 && snapA !== snapB && treeDigest(snapA) === fx.originalDigest && treeDigest(snapB) === otherDigest, `${dirs.join(",")} ${snapA} ${snapB}`);
    },
  },
];

// --- 5.10a: scripts/wt.sh own-deps ---------------------------------------------------
// The install (fx.clone) is the temp "root". `absent`, `dir`, `file` or `link:<target>`.
function nodeKind(p) {
  let st;
  try {
    st = fsSync.lstatSync(p);
  } catch {
    return "absent";
  }
  if (st.isSymbolicLink()) return `link:${fsSync.readlinkSync(p)}`;
  return st.isDirectory() ? "dir" : "file";
}

// The install's own scripts/wt.sh new: <case>/acme-worktrees/<name> on
// wt/<name>, its node_modules a link to the install's.
async function worktreePair(fx, name = "feat") {
  const r = await fx.runScript("scripts/wt.sh", ["new", name]);
  const wt = path.join(fx.dir, "acme-worktrees", name);
  const nm = path.join(wt, "node_modules");
  if (r.code !== 0 || nodeKind(nm) !== `link:${fx.nm}`) throw new Error(`wt.sh new ${name}: ${nodeKind(nm)}; ${show(r)}`);
  return { wt, nm };
}

// wt.sh own-deps ARGS (the install's copy unless `script`, in the install's
// dir unless `cwd`), OWN_NPM_DIR first on PATH.
const ownDeps = (fx, args, { script = path.join(fx.clone, "scripts", "wt.sh"), env = { PATH: `${OWN_NPM_DIR}:${fx.env.PATH}` }, cwd } = {}) =>
  runScript(fx, script, ["own-deps", ...args], { env, cwd });
const ownNpmCalls = (fx) => readLines(path.join(fx.rec, "own-npm.log")).map((line) => line.split("\t"));
const ownNpmMode = (fx, mode) => fsSync.writeFileSync(path.join(fx.rec, "own-npm-mode"), `${mode}\n`);
// One npm call: `ci`, in the worktree (its cwd and prefix), with node_modules no link by then.
const ranCiOnceIn = (fx, wt) => {
  const calls = ownNpmCalls(fx);
  return calls.length === 1 && calls[0].join("|") === `ci|cwd=${wt}|prefix=${wt}|link=0`;
};
const expectRootKept = (fx, expect) =>
  expect("the temp root's node_modules is untouched (a real dir, byte-identical)",
    nodeKind(fx.nm) === "dir" && treeDigest(fx.nm) === fx.originalDigest, nodeKind(fx.nm));

CASES.push(
  {
    name: "own-deps-unlinks-and-installs",
    async run(fx, expect) {
      const { wt, nm } = await worktreePair(fx);
      // As an agent runs it: the worktree's own copy.
      const r = await ownDeps(fx, ["feat"], { script: path.join(wt, "scripts", "wt.sh") });
      expect("exit 0, saying it removed the link and what it installed",
        r.code === 0 && r.stdout.includes(`removing the link ${nm} -> ${fx.nm} (the link only)`) &&
          r.stdout.includes(`npm ci in ${wt}`) && r.stdout.includes(`now has its own node_modules (${nm})`), show(r));
      expect("npm ran once: `ci`, in the worktree, once node_modules was no link", ranCiOnceIn(fx, wt), JSON.stringify(ownNpmCalls(fx)));
      expect("the worktree's node_modules is a real dir, the one npm made",
        nodeKind(nm) === "dir" && readText(path.join(nm, "acme-widget", "MARKER")) === OWN_NPM_MARKER, nodeKind(nm));
      expectRootKept(fx, expect);
    },
  },
  {
    name: "own-deps-real-node-modules-reinstalls",
    async run(fx, expect) {
      const { wt, nm } = await worktreePair(fx);
      fsSync.unlinkSync(nm); // the link only
      fsSync.mkdirSync(path.join(nm, "stale-pkg"), { recursive: true });
      fsSync.writeFileSync(path.join(nm, "stale-pkg", "STALE"), "1\n");
      const r = await ownDeps(fx, ["feat"]);
      expect("exit 0, with no link to remove", r.code === 0 && !r.stdout.includes("removing the link"), show(r));
      expect("npm ci ran once in the worktree and replaced its old tree",
        ranCiOnceIn(fx, wt) && nodeKind(path.join(nm, "stale-pkg")) === "absent" &&
          readText(path.join(nm, "acme-widget", "MARKER")) === OWN_NPM_MARKER, JSON.stringify(ownNpmCalls(fx)));
      expectRootKept(fx, expect);
    },
  },
  {
    name: "own-deps-refuses-when-npm-leaves-none",
    async run(fx, expect) {
      const { wt, nm } = await worktreePair(fx);
      ownNpmMode(fx, "noop");
      const r = await ownDeps(fx, ["feat"]);
      expect("refused (exit 1): no node_modules after npm ci, with the relink command",
        r.code === 1 && r.stderr.includes(`after npm ci, ${nm} is missing`) && r.stderr.includes(`ln -sfn '${fx.nm}' '${nm}'`), show(r));
      expect("npm ran once; the link is gone and nothing took its place", ranCiOnceIn(fx, wt) && nodeKind(nm) === "absent", nodeKind(nm));
      expectRootKept(fx, expect);
    },
  },
  {
    name: "own-deps-refuses-a-relinked-node-modules",
    async run(fx, expect) {
      const { wt, nm } = await worktreePair(fx);
      ownNpmMode(fx, "relink");
      fsSync.writeFileSync(path.join(fx.rec, "own-npm-link-to"), `${fx.nm}\n`);
      const r = await ownDeps(fx, ["feat"]);
      expect("refused (exit 1): after npm ci node_modules is a symlink to the root's",
        r.code === 1 && r.stderr.includes(`after npm ci, ${nm} is a symlink (to ${fx.nm})`), show(r));
      expect("npm ran once, in the worktree, after the link was removed", ranCiOnceIn(fx, wt), JSON.stringify(ownNpmCalls(fx)));
      expectRootKept(fx, expect);
    },
  },
  {
    name: "own-deps-npm-failure",
    async run(fx, expect) {
      const { wt, nm } = await worktreePair(fx);
      ownNpmMode(fx, "fail");
      const r = await ownDeps(fx, ["feat"]);
      expect("non-zero, saying npm failed, that the worktree has no shared node_modules, and how to relink",
        r.code === 1 && r.stderr.includes(`npm ci failed (exit 1) in ${wt}`) && r.stderr.includes("no shared node_modules") &&
          r.stderr.includes(`rm -rf '${nm}' && ln -s '${fx.nm}' '${nm}'`), show(r));
      expect("no silent relink: node_modules is what npm left, a real dir, half installed",
        ranCiOnceIn(fx, wt) && nodeKind(nm) === "dir" && fsSync.existsSync(path.join(nm, "HALF-INSTALLED")), nodeKind(nm));
      expectRootKept(fx, expect);
    },
  },
  {
    name: "own-deps-refusals",
    async run(fx, expect) {
      const { wt, nm } = await worktreePair(fx);
      const wtRoot = path.dirname(wt);
      fsSync.mkdirSync(path.join(wtRoot, "plain"));
      fsSync.writeFileSync(path.join(wtRoot, "a-file"), "not a worktree\n");
      fx.git(wtRoot, ["init", "--quiet", "-b", "main", path.join(wtRoot, "other-repo")]);
      fsSync.symlinkSync(path.join(wt, "scripts"), path.join(wtRoot, "sub"));
      fsSync.symlinkSync(fx.clone, path.join(wtRoot, "main"));
      // Git dirs: git there names this repo's common dir but no top level, and
      // npm ci there would walk up to the install's package.json.
      fsSync.symlinkSync(path.join(fx.clone, ".git"), path.join(wtRoot, "git-dir"));
      fsSync.symlinkSync(fx.git(wt, ["rev-parse", "--absolute-git-dir"]), path.join(wtRoot, "wt-git-dir"));
      // A real worktree with no package.json: npm ci there would walk up to a parent's.
      const nopkg = await worktreePair(fx, "nopkg");
      fsSync.unlinkSync(path.join(nopkg.wt, "package.json"));
      const usage = ["usage: wt.sh own-deps <name>"];
      const badName = (name) => [`"${name}" is not a worktree name`, "Nothing changed."];
      const notWorktree = ["is not a worktree of", "Nothing changed."];
      const tries = [
        [[], usage],
        [[""], usage],
        [["feat", "extra"], usage],
        // ../acme names the install itself: refused on the name, before any path.
        [["../acme"], badName("../acme")],
        [["feat/scripts"], badName("feat/scripts")],
        [[".."], badName("..")],
        [["."], badName(".")],
        [["-x"], badName("-x")],
        [["missing"], [`${wtRoot}/missing does not exist`, "Nothing changed."]],
        [["a-file"], [`${wtRoot}/a-file does not exist or is not a directory`, "Nothing changed."]],
        [["plain"], notWorktree],
        [["other-repo"], notWorktree],
        [["sub"], notWorktree],
        [["main"], [`${wtRoot}/main is the main checkout (${fx.clone})`, "Nothing changed."]],
        // No top level is "", never the caller's cwd (from inside the git dir, that cwd is the dir itself).
        [["git-dir"], [...notWorktree, 'top level ""']],
        [["git-dir"], [...notWorktree, 'top level ""'], path.join(wtRoot, "git-dir")],
        [["wt-git-dir"], [...notWorktree, 'top level ""'], path.join(wtRoot, "wt-git-dir")],
        [["nopkg"], [`${nopkg.wt} has no package.json`, "Nothing changed."], nopkg.wt],
      ];
      for (const [args, words, cwd] of tries) {
        const r = await ownDeps(fx, args, { cwd });
        expect(`own-deps ${JSON.stringify(args)}${cwd ? ` from ${path.basename(cwd)}` : ""}: refused (exit 1), saying why`,
          r.code === 1 && r.stdout === "" && words.every((w) => r.stderr.includes(w)), show(r));
      }
      // No npm on PATH (git alone, then the system dirs): refused before the link is touched.
      if (["/usr/bin/npm", "/bin/npm"].some((p) => fsSync.existsSync(p))) {
        console.log("SKIP case own-deps-refusals: no-npm try (/usr/bin or /bin holds an npm)");
      } else {
        const gitOnly = path.join(fx.dir, "git-only-bin");
        fsSync.mkdirSync(gitOnly);
        fsSync.symlinkSync(path.join(GIT_DIR, "git"), path.join(gitOnly, "git"));
        const r = await ownDeps(fx, ["feat"], { env: { PATH: `${gitOnly}:/usr/bin:/bin` } });
        expect("no npm on PATH: refused (exit 1) before the link is touched",
          r.code === 1 && r.stdout === "" && r.stderr.includes("no npm on PATH. Nothing changed."), show(r));
      }
      expect("npm never ran; the worktrees' links and the decoy dirs are as they were",
        ownNpmCalls(fx).length === 0 && nodeKind(nm) === `link:${fx.nm}` && nodeKind(nopkg.nm) === `link:${fx.nm}` &&
          ["plain", "other-repo", "sub", "git-dir", "wt-git-dir"].every((d) => nodeKind(path.join(wtRoot, d, "node_modules")) === "absent"),
        `${JSON.stringify(ownNpmCalls(fx))} ${nodeKind(nm)} ${nodeKind(nopkg.nm)}`);
      expectRootKept(fx, expect);
    },
  },
  {
    name: "own-deps-refuses-a-root-linked-to-the-worktree",
    async run(fx, expect) {
      // The root's node_modules a link INTO a worktree, so npm ci there would
      // rewrite what the root resolves to. The real install waits aside.
      const pre = await worktreePair(fx, "pre");
      const post = await worktreePair(fx, "post");
      const aside = `${fx.nm}.aside`;
      fsSync.renameSync(fx.nm, aside);
      try {
        // Before npm: the worktree's own real node_modules is the root's target.
        fsSync.unlinkSync(pre.nm);
        fsSync.mkdirSync(pre.nm);
        fsSync.writeFileSync(path.join(pre.nm, "KEEP"), "1\n");
        fsSync.symlinkSync(pre.nm, fx.nm);
        const a = await ownDeps(fx, ["pre"]);
        expect("before npm: refused (exit 1), npm never ran, the worktree's tree kept",
          a.code === 1 && a.stderr.includes(`${pre.nm} resolves to the main checkout's node_modules`) && a.stderr.includes("npm ci not run") &&
            ownNpmCalls(fx).length === 0 && fsSync.existsSync(path.join(pre.nm, "KEEP")), show(a));
        // After npm: the root's link dangles at the worktree's node_modules until npm makes it.
        fsSync.unlinkSync(fx.nm);
        fsSync.symlinkSync(post.nm, fx.nm);
        fsSync.unlinkSync(post.nm);
        const b = await ownDeps(fx, ["post"]);
        expect("after npm: refused (exit 1) by the post-install check: it resolves to the root's",
          b.code === 1 && b.stderr.includes(`after npm ci, ${post.nm} resolves to the main checkout's node_modules`) && ranCiOnceIn(fx, post.wt), show(b));
        expect("the real install, set aside, is untouched", treeDigest(aside) === fx.originalDigest);
      } finally {
        if (nodeKind(fx.nm).startsWith("link:")) fsSync.unlinkSync(fx.nm);
        if (nodeKind(fx.nm) === "absent") fsSync.renameSync(aside, fx.nm);
      }
      expectRootKept(fx, expect);
    },
  },
);

// --- Pure checks of update-env.mjs's exports ------------------------------------------
function pureChecks(expect) {
  const text = jobText({
    workdir: "/var/empty/acme",
    env: { SCRIPTORIUM_STATE_DIR: "/var/empty/acme state", ODD: "a => b" },
    inherited: { SCRIPTORIUM_STATE_DIR: "/var/empty/decoy" },
  });
  const job = parseLaunchctlPrint(text);
  expect(
    "parseLaunchctlPrint: program, arguments, working directory, and only the top-level environment (a value with ' => ' whole)",
    job.program === NODE_SHIM && job.arguments.join("|") === `${NODE_SHIM}|server.js` && job.workingDirectory === "/var/empty/acme" &&
      job.environment.SCRIPTORIUM_STATE_DIR === "/var/empty/acme state" && job.environment.ODD === "a => b" && !("PATH" in job.environment) &&
      !("SSH_AUTH_SOCK" in job.environment),
    JSON.stringify(job),
  );
  const log = `## [Unreleased]\n\n### Added\n\n- New thing\n  continued.\n- Old thing\n\n## [0.3.0] - 2026-03-01\n\n- three\n\n## [0.2.0] - 2026-02-01\n\n- two\n\n## [0.1.0] - 2026-01-01\n\n- one\n\n[0.3.0]: https://example.com/x\n`;
  const notes = changelogNotes({ fromVersion: "0.1.0", toVersion: "0.2.0", fromLog: "## [Unreleased]\n\n- Old thing\n", toLog: log });
  expect(
    "changelogNotes: sections in (from, to] only, then the [Unreleased] entries the old log lacks (a continuation kept)",
    notes.includes("## [0.2.0]") && notes.includes("- two") && !notes.includes("[0.3.0]") && !notes.includes("- one") &&
      notes.includes("- New thing\n  continued.") && !notes.includes("Old thing") && notes.includes("### Added"),
    notes,
  );
  expect(
    "changelogNotes: no CHANGELOG at the target, or nothing new, says so",
    changelogNotes({ fromVersion: "0.1.0", toVersion: "0.1.0", fromLog: null, toLog: null }).includes("no CHANGELOG.md") &&
      changelogNotes({ fromVersion: "0.2.0", toVersion: "0.2.0", fromLog: log, toLog: log }).includes("no entries for this update"),
  );
  const order = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"];
  const sorted = [...order].reverse().sort((a, b) => compareVersions(a, b));
  expect("compareVersions: SemVer 2.0.0's own precedence example (numeric identifiers numerically, a shorter list first)",
    sorted.join() === order.join(), sorted.join(" < "));
  expect("compareVersions: build metadata parses and has no say in the order",
    compareVersions("0.2.0+build.5", "0.2.0") === 0 && compareVersions("0.2.0+build.5", "0.1.9") > 0 && compareVersions("0.2", "0.2.0") === null);
  const rcLog = "## [0.2.0-rc.10] - 2026-03-02\n\n- ten\n\n## [0.2.0-rc.9] - 2026-03-01\n\n- nine\n";
  const rc = changelogNotes({ fromVersion: "0.2.0-rc.9", toVersion: "0.2.0-rc.10", fromLog: rcLog, toLog: rcLog });
  expect("changelogNotes: 0.2.0-rc.9 -> 0.2.0-rc.10 gives the rc.10 section only", rc.includes("## [0.2.0-rc.10]") && rc.includes("- ten") && !rc.includes("- nine"), rc);
}

// --- Run --------------------------------------------------------------------------
async function runCase(spec) {
  if (spec.platform && spec.platform !== process.platform) return [{ skip: `${spec.name}: ${spec.platform} only` }];
  if (spec.needs === "python3" && !PYTHON) return [{ skip: `${spec.name}: needs python3 (its pty module)` }];
  const results = [];
  const expect = (name, ok, detail = "") => results.push({ name: `${spec.name}: ${name}`, ok: Boolean(ok), detail: ok ? "" : detail });
  try {
    const fx = makeFixture(spec.name, { stamp: spec.stamp ?? null });
    await spec.run(fx, expect);
    invariants(fx, expect);
  } catch (error) {
    expect("ran to the end", false, error?.stack || String(error));
  }
  return results;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  }));
  return out;
}

const bashes = [...new Set(["/bin/bash", spawnSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim()].filter(Boolean))];
for (const bash of bashes) {
  for (const script of ["update.sh", "wt.sh"]) {
    const r = spawnSync(bash, ["-n", path.join(ROOT, "scripts", script)], { encoding: "utf8" });
    check(`bash -n (${bash}) passes on scripts/${script}`, r.status === 0, r.stderr);
  }
}
check(`the fixture tree holds the scripts' whole module graph (${filesBuilt} files copied, none linked)`, filesBuilt >= 10 &&
  !fsSync.readdirSync(TEMPLATE, { recursive: true }).some((rel) => fsSync.lstatSync(path.join(TEMPLATE, rel)).isSymbolicLink()));
const selected = ONLY ? CASES.filter((c) => c.name === ONLY) : CASES;
if (ONLY && !selected.length && ONLY !== "pure") check(`--case ${ONLY} names a case`, false, CASES.map((c) => c.name).join(", "));
if (!ONLY || ONLY === "pure") {
  const pure = [];
  pureChecks((name, ok, detail = "") => pure.push({ name: `pure: ${name}`, ok: Boolean(ok), detail: ok ? "" : detail }));
  for (const r of pure) check(r.name, r.ok, r.detail);
}
for (const results of await pool(selected, JOBS, runCase)) {
  for (const r of results) {
    if (r.skip) console.log(`SKIP case ${r.skip}`);
    else check(r.name, r.ok, r.detail);
  }
}
// Every process whose argv names the probe dir, but its orphan guard (probe-lib's).
const leaked = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).stdout
  .split("\n").filter((line) => line.includes(TMP) && !line.includes("probe-orphan-guard"));
check("no process names the probe dir once every case is done", leaked.length === 0, leaked.join(" | "));
fsSync.rmSync(TMP, { recursive: true, force: true });
check("the probe dir is removed", !fsSync.existsSync(TMP));
finish("probe-update");
