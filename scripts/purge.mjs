// The body of `scripts/purge.sh [--dry-run] [--state-dir DIR]
// [--include-legacy] [--yes]` (phase 5 increment 5.16): removes everything this
// install wrote, and says what it leaves behind. The shell script only finds
// node; the path checks live here, where a space in "Application Support" is
// one string and never a word split.
//
// Every path comes from `node scripts/doctor.mjs --paths --json` (run directly:
// `npm run` would prefix its banner to stdout), with SCRIPTORIUM_STATE_DIR set to
// --state-dir when given, else as this shell resolves the state dir. It prints
// the plan, refuses (exit 1, nothing touched) when a guard below fails, stops
// there with --dry-run, asks for the state dir's full path to be typed (from
// /dev/tty, never stdin) unless --yes, then:
//   1. This install's service, proven, never named by env: a
//      ~/Library/LaunchAgents/*.plist is this install's only when its program
//      is <this checkout>/server.js AND its state dir (EnvironmentVariables'
//      state dir, resolved as config does: resolveConfig, else its default for
//      this checkout, resolveDefaultStateDir) is the target. Only
//      such a plist is booted out (`launchctl bootout gui/<uid> <plist>`),
//      waited for, and in step 3 removed; a loaded one with a pid must be the
//      target's lock holder. SCRIPTORIUM_SERVICE_LABEL/
//      REPORT_VIEWER_SERVICE_LABEL are never read: every worktree reads the
//      owner's label from .env.local.
//   2. The target's processes, listed by a UTF-8 `ps` (the C locale escapes a
//      non-ASCII path): a ptyhost daemon whose --transcript lies in
//      `<state>/transcripts`, else its --sock in `<state>/ptyhost` or
//      `<socket dir>/ptyhost` (service-env.mjs daemonsOf's rule, the dir
//      compared as named and by realpath: its --cwd may lie in the target while
//      it hosts another install's terminal); everything running in one of the
//      target's terminals; and any other process with an argument naming
//      `<state dir>/` or `<socket dir>/` (or ending in it) as a whole path
//      segment (probe-sweep's mentionsDir, strict: never a pkill -f regex, so
//      `/tmp/rv-abc` never matches `/tmp/rv-abcd` nor `…/scriptorium`
//      `…/scriptorium 2`), place-flag values (--cwd, --add-dir, --cd, -C, up to
//      the next flag) aside. Never this process or its ancestors (one of the
//      target's terminal hosts among them, i.e. purge run inside this install's
//      terminal, is refused), nor a process in another install's terminal
//      (listed as left running): SIGTERM, up to 3 s, then SIGKILL what still
//      matches or is left of the first list (same pid and command).
//   3. The plist proven in step 1, if any.
//   4. Cursor hooks (cursor-hooks.js's uninstall), only the entries whose
//      command path lies inside this checkout or its viewer-bin dir; another
//      install's and the user's own stay. Skipped while another install of this
//      checkout still uses them: a LaunchAgent running this checkout on another
//      state dir, or a live server on this checkout's default state dir.
//   5. The state dir (secrets.json included) and the socket alias dir of each
//      spelling of it (config.js hashes the path as the server was started
//      with it). The workspaces root goes only when it lies inside the state
//      dir.
//   6. What it left alone: agent session stores, workspace dirs outside the
//      state dir, ticket worktrees, Notification Center, Keychain items, the
//      checkout and its viewer-bin dir.
//
// Guards on the target (stateDirRefusal, exported for probe-purge):
//   - it exists, is a directory and not a symlink;
//   - a STRICT descendant of an allowed root: ~/Library/Application Support,
//     $XDG_STATE_HOME (else ~/.local/state), os.tmpdir(); never $HOME or an
//     allowed root itself. The checkout's legacy `.logs` (a worktree's state
//     dir too) is refused unless --include-legacy, which admits that one dir;
//   - holds what only a state dir holds: a terminals.json or workspaces.json
//     file (or a quarantined copy), ptyhost/ and transcripts/ dirs together, or
//     a server.lock naming a pid and a checkout (a settings.json, a lone
//     transcripts/ or server.lock could be any app's);
//   - no `.git` within 4 levels (an older build's review checkout sits at
//     pr-reviews/checkouts/<id>), no other state dir below it (a server.lock,
//     or ptyhost/ with transcripts/) nor a LaunchAgent keeping its state there,
//     and not an ancestor of the checkout;
//   - no live server.lock holder other than a step-1 service's running pid,
//     checked again (with the path guards) after the confirmation and before
//     anything is removed;
//   - --yes is refused when stdin is not a TTY unless the shell's MODE is
//     `probe`.
// An agent never runs it against the owner's state dir (an OWNER-data rule).
// Exit 0 done (or a dry run), 1 refused or failed, 2 usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cursorUserHooksPath, removeViewerCursorHooks, uninstallCursorUserHooks } from "../cursor-hooks.js";
import { envView, resolveConfig } from "../config/load.js";
import { resolveDefaultStateDir } from "../config/paths.js";
import { SCHEMA } from "../config/schema.js";
import { holderState, INSTANCE_LOCK_FILE } from "../instance-lock.js";
import { dirForms, mentionsDir } from "./probe-sweep.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHECKOUT = realpathOr(path.dirname(SCRIPT_DIR));
const USAGE = "usage: scripts/purge.sh [--dry-run] [--state-dir DIR] [--include-legacy] [--yes]";
const MARKER_NAMES = "terminals.json, workspaces.json, ptyhost/ with transcripts/, a server.lock";
const NESTED_DEPTH = 4;
const TERM_WAIT_MS = 3000;
const KILL_WAIT_MS = 2000;
const BOOTOUT_WAIT_MS = 30_000;
const POLL_MS = 100;
// A launchd label as it may reach launchctl's argv; anything else is reported,
// never passed on.
const LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SOCK_ALIAS_NAME = /^ptysock-(\d+)-[0-9a-f]{12}$/;

function realpathOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// resolveDefaultStateDir's two reads.
const DIR_READS = {
  readdir: (dir) => fs.readdirSync(dir),
  isFile: (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
};

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Both resolved: `child` lies below `parent`, never equal to it.
function isInside(child, parent) {
  const base = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
  return child.length > base.length && child.startsWith(base);
}

// isInside for either spelling of each (as given, realpath): a path that does
// not exist yet keeps its /var spelling while an existing dir's is /private/var.
function within(child, parent) {
  const parents = [path.resolve(parent), realpathOr(parent)];
  return [path.resolve(child), realpathOr(child)].some((c) => parents.some((p) => isInside(c, p)));
}

export function parseArgs(argv) {
  const opts = { dryRun: false, stateDir: "", includeLegacy: false, yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--include-legacy") opts.includeLegacy = true;
    else if (arg === "--yes") opts.yes = true;
    else if (arg === "--state-dir" && argv[i + 1]) opts.stateDir = argv[++i];
    else return null;
  }
  return opts;
}

// The roots a state dir may live in, one level down or more.
export function allowedRoots({ home, tmpdir, xdgStateHome }) {
  const xdg = typeof xdgStateHome === "string" && path.isAbsolute(xdgStateHome) ? xdgStateHome : "";
  return [path.join(home, "Library", "Application Support"), xdg || path.join(home, ".local", "state"), tmpdir];
}

// A server's state, by a dir's entries: ptyhost/ and transcripts/ together (a
// stopped server's daemons keep running), or a server.lock.
const holdsServerState = (entries) =>
  entries.some((entry) => entry.name === INSTANCE_LOCK_FILE) ||
  ["ptyhost", "transcripts"].every((name) => entries.some((entry) => entry.name === name && entry.isDirectory()));

// Within `depth` levels of `dir`, the first `.git` entry (file or dir) or, below
// the top, another state dir (holdsServerState): { kind, at }, or null.
// Symlinks are never followed.
function findNested(dir, depth, top = true) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const git = entries.find((entry) => entry.name === ".git");
  if (git) return { kind: "git", at: path.join(dir, git.name) };
  if (!top && holdsServerState(entries)) return { kind: "state", at: dir };
  if (depth <= 1) return null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findNested(path.join(dir, entry.name), depth - 1, false);
    if (found) return found;
  }
  return null;
}

// Does `dir` hold what only a Scriptorium state dir holds? A terminals.json or
// workspaces.json file (or a quarantined or backed-up copy beside it), ptyhost/
// and transcripts/ dirs together, or a server.lock naming a pid and a checkout.
function isStateDir(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.some((entry) => entry.isFile() && /^(?:terminals|workspaces)\.json/.test(entry.name))) return true;
  if (["ptyhost", "transcripts"].every((name) => entries.some((entry) => entry.name === name && entry.isDirectory()))) return true;
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(dir, INSTANCE_LOCK_FILE), "utf8"));
    return Number.isInteger(lock?.pid) && typeof lock.root === "string";
  } catch {
    return false;
  }
}

// Why `stateDir` must not be purged, or null. The path guards first, then what
// the dir holds; the lock is checked apart (it needs step 1's proof).
export function stateDirRefusal({ stateDir, checkout, home, tmpdir, xdgStateHome, includeLegacy = false }) {
  const given = path.resolve(stateDir);
  const stat = fs.lstatSync(given, { throwIfNoEntry: false });
  if (!stat) return `${given} does not exist`;
  if (stat.isSymbolicLink()) return `${given} is a symlink; name the directory itself`;
  if (!stat.isDirectory()) return `${given} is not a directory`;
  const target = realpathOr(given);
  if (target === realpathOr(home)) return `${given} is $HOME itself`;
  const roots = allowedRoots({ home, tmpdir, xdgStateHome });
  const exact = roots.find((root) => realpathOr(root) === target);
  if (exact) return `${given} is an allowed root itself (${exact}); a state dir lives inside one`;
  const checkoutDir = realpathOr(checkout);
  if (target === realpathOr(path.join(checkoutDir, ".logs"))) {
    if (!includeLegacy) return `${given} is this checkout's legacy .logs; --include-legacy purges it`;
  } else if (!roots.some((root) => isInside(target, realpathOr(root)))) {
    return `${given} is not inside ${roots.join(", ")}`;
  }
  if (checkoutDir === target || isInside(checkoutDir, target)) return `${given} holds this checkout`;
  if (!isStateDir(target)) return `${given} holds none of ${MARKER_NAMES}: not a Scriptorium state dir`;
  const nested = findNested(target, NESTED_DEPTH);
  if (nested?.kind === "git") return `${given} contains ${nested.at} (a git checkout; remove it first, e.g. with \`git worktree remove\`)`;
  if (nested) return `${given} holds another server's state dir (${nested.at})`;
  return null;
}

// doctor's paths for the target: { state, socketDir, workspaces, worktrees,
// viewerBin, ... }, or throws.
function resolvePaths(stateDir) {
  const env = { ...process.env };
  if (stateDir) {
    env.SCRIPTORIUM_STATE_DIR = path.resolve(stateDir);
    delete env.REPORT_VIEWER_STATE_DIR;
  }
  const res = spawnSync(process.execPath, [path.join(CHECKOUT, "scripts", "doctor.mjs"), "--paths", "--json"], {
    env,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`doctor --paths failed: ${(res.stderr || res.error?.message || "").trim()}`);
  const paths = JSON.parse(res.stdout);
  if (!paths || typeof paths.state !== "string" || !path.isAbsolute(paths.state)) throw new Error("doctor --paths named no state dir");
  return paths;
}

// ---- Step 1's proof --------------------------------------------------------

function readPlist(file) {
  const res = spawnSync("plutil", ["-convert", "json", "-o", "-", "--", file], { encoding: "utf8", timeout: 5000 });
  if (res.status !== 0) return null;
  try {
    const plist = JSON.parse(res.stdout);
    return plist && typeof plist === "object" && !Array.isArray(plist) ? plist : null;
  } catch {
    return null;
  }
}

// The state dir a plist's server (this checkout's server.js) would use, as
// service-env.mjs resolves it: the launched env through resolveConfig (trimmed,
// either spelling), else config's default for this checkout (the legacy or
// worktree .logs, else the per-user dir). null when two spellings disagree:
// that server dies at load.
export function plistStateDir(plist, workdir, home) {
  const vars = plist.EnvironmentVariables && typeof plist.EnvironmentVariables === "object" ? plist.EnvironmentVariables : {};
  const launched = Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, String(value)]));
  let view;
  try {
    view = envView(SCHEMA, resolveConfig({ processEnv: launched, fileEnv: {}, settings: {}, schema: SCHEMA }));
  } catch {
    return null;
  }
  if (view.REPORT_VIEWER_STATE_DIR) return path.resolve(workdir, view.REPORT_VIEWER_STATE_DIR);
  return resolveDefaultStateDir({ rootDir: CHECKOUT, platform: process.platform, home, env: view, ...DIR_READS }).dir;
}

// Every LaunchAgent plist: { proven: [{file, label}], others, unproven: [why],
// nested: [file] (its state dir lies inside the target), sameCheckout: [label]
// (this checkout on another state dir) }. A plist is proven only by what it
// runs and where it keeps state.
function scanPlists({ home, target }) {
  const out = { proven: [], others: 0, unproven: [], nested: [], sameCheckout: [] };
  if (process.platform !== "darwin") return out;
  const dir = path.join(home, "Library", "LaunchAgents");
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".plist")).sort();
  } catch {
    return out;
  }
  const serverJs = realpathOr(path.join(CHECKOUT, "server.js"));
  for (const name of names) {
    const file = path.join(dir, name);
    const plist = readPlist(file);
    const args = Array.isArray(plist?.ProgramArguments) ? plist.ProgramArguments.filter((arg) => typeof arg === "string") : [];
    const workdir = typeof plist?.WorkingDirectory === "string" && path.isAbsolute(plist.WorkingDirectory) ? plist.WorkingDirectory : "/";
    const program = args.find((arg) => /(?:^|\/)server\.js$/.test(arg));
    const runsThis = Boolean(program) && realpathOr(path.resolve(workdir, program)) === serverJs;
    const stateDir = plist ? plistStateDir(plist, workdir, home) : null;
    const where = stateDir === null ? "" : realpathOr(stateDir);
    if (where && within(stateDir, target)) out.nested.push(file);
    if (!runsThis || where !== target) {
      if (runsThis && where) out.sameCheckout.push(typeof plist.Label === "string" ? plist.Label : file);
      out.others += 1;
      continue;
    }
    if (typeof plist.Label !== "string" || !LABEL_SHAPE.test(plist.Label)) {
      out.unproven.push(`${file}: its Label ${JSON.stringify(plist.Label ?? null)} is not one launchctl can be handed`);
      continue;
    }
    out.proven.push({ file, label: plist.Label, spelling: path.resolve(stateDir) });
  }
  return out;
}

function launchctl(args) {
  return spawnSync("launchctl", args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"] });
}

// { loaded, pid, path } of a label in this user's gui domain.
function labelStatus(label) {
  const res = launchctl(["print", `gui/${process.getuid()}/${label}`]);
  if (res.status !== 0) return { loaded: false, pid: null, path: "" };
  const pid = /^\tpid = (\d+)\s*$/m.exec(res.stdout || "");
  const from = /^\tpath = (.+)$/m.exec(res.stdout || "");
  return { loaded: true, pid: pid ? Number(pid[1]) : null, path: from ? from[1].trim() : "" };
}

function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(POLL_MS);
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// The lock's holder when it is a live server.js, else null.
function liveLockHolder(target) {
  let holder;
  try {
    holder = JSON.parse(fs.readFileSync(path.join(target, INSTANCE_LOCK_FILE), "utf8"));
  } catch {
    return null;
  }
  return holder && typeof holder === "object" && holderState(holder) === "live" ? holder : null;
}

// ---- Step 2 ------------------------------------------------------------------

// UTF-8, so `ps` prints a non-ASCII path as it is (the C locale escapes it).
const PS_ENV = { PATH: "/bin:/usr/bin", LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" };

// A ptyhost daemon (its script and a --sock), and a terminal host: a daemon or
// a legacy dtach master.
const isDaemon = (text) => /(?:^|\s)\S*ptyhost\.js(?:\s|$)/.test(text) && text.includes(" --sock ");
const isHost = (text) => isDaemon(text) || /^(?:\S*\/)?dtach(?:\s|$)/.test(text);
// Flags whose value is where a process works, not whose it is: another
// install's terminal (--cwd) or agent (--add-dir, --cd, -C) may work under the
// target.
const PLACE_FLAGS = ["--cwd", "--add-dir", "--cd", "-C"];

// The FIRST `flag`'s value in a daemon argv, up to the next flag: ptyhost-client.js
// passes each value as one argument, --sock and --transcript before --cwd, so a
// terminal's cwd never stands in for them (a spaced dir stays whole).
function flagValue(text, flag) {
  const at = text.indexOf(` ${flag} `);
  if (at < 0) return "";
  const start = at + flag.length + 2;
  const end = text.indexOf(" --", start);
  return text.slice(start, end < 0 ? text.length : end);
}

// Is a daemon one of the target's? Its transcript in `<home>/transcripts`, else
// its socket in `<home>/ptyhost`, for a home in `forms` (the state dir's and the
// socket alias dir's spellings; service-env.mjs daemonsOf's rule). The value's
// dir is compared as named and by realpath: a server started on a symlinked
// spelling names that one, and the alias's ptyhost links into the state dir.
function daemonOwned(text, forms) {
  const [flag, sub] = text.includes(" --transcript ") ? ["--transcript", "transcripts"] : ["--sock", "ptyhost"];
  const value = flagValue(text, flag);
  if (!path.isAbsolute(value)) return false;
  const dirs = [path.dirname(value), realpathOr(path.dirname(value))];
  return forms.some((form) => dirs.includes(path.join(form, sub)));
}

// Does an argument name a dir in `forms` (mentionsDir, strict)? A place flag's
// values aside, up to the next flag (--add-dir takes several).
function namesDir(text, forms) {
  let rest = text;
  for (const flag of PLACE_FLAGS) {
    for (let at = rest.indexOf(` ${flag}`); at >= 0; at = rest.indexOf(` ${flag}`, at + 1)) {
      const start = at + flag.length + 1;
      if (rest[start] !== " " && rest[start] !== "=") continue;
      const next = rest.indexOf(" -", start + 1);
      const end = next < 0 ? rest.length : next;
      const values = forms.reduce((segment, form) => segment.split(form).join(""), rest.slice(start, end));
      rest = `${rest.slice(0, start)}${values}${rest.slice(end)}`;
    }
  }
  return mentionsDir(rest, forms, { strict: true });
}

// Is a process the target's by its own argv? A daemon by daemonOwned, any other
// process by namesDir.
const ownedBy = (text, forms) => (isDaemon(text) ? daemonOwned(text, forms) : namesDir(text, forms));

// The target's processes, split into { procs, spared, hosts, rows: pid ->
// command of every process }: its daemons,
// everything running in its terminals (under its nearest terminal host), and
// whatever else names its dirs. This process and its ancestors are never
// signalled; one of them that is a target's terminal host means purge runs
// inside this install (`hosts`). A process naming the dirs from another
// install's terminal is `spared`, only listed.
function listMatching(forms) {
  const res = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", env: PS_ENV, maxBuffer: 256 * 1024 * 1024 });
  if (res.status !== 0 || !res.stdout) throw new Error("ps failed; not signalling anything");
  const all = [];
  for (const line of res.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line);
    if (match) all.push({ pid: Number(match[1]), ppid: Number(match[2]), text: match[3] });
  }
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const lineage = (p) => {
    const up = [];
    for (let q = byPid.get(p.ppid); q && q.pid > 1 && !up.includes(q); q = byPid.get(q.ppid)) up.push(q);
    return up;
  };
  const mine = new Set([process.pid, ...lineage({ ppid: process.ppid }).map((q) => q.pid)]);
  const out = { procs: [], spared: [], hosts: [], rows: new Map(all.map((p) => [p.pid, p.text])) };
  for (const p of all) {
    if (p.pid <= 1 || p.pid === process.pid) continue;
    const own = ownedBy(p.text, forms);
    if (mine.has(p.pid)) {
      if (own && isHost(p.text)) out.hosts.push(p);
      continue;
    }
    if (isDaemon(p.text)) {
      if (own) out.procs.push(p);
      continue;
    }
    const host = lineage(p).find((q) => isHost(q.text));
    const inOwnTerminal = Boolean(host) && ownedBy(host.text, forms);
    if (inOwnTerminal || (own && !host)) out.procs.push(p);
    else if (own) out.spared.push(p);
  }
  return out;
}

const matchingProcesses = (forms) => listMatching(forms).procs;

// A non-ASCII dir is matched only once `ps` is seen to print such a path as it
// is: a short-lived /bin/sh named by one must be found. Throws otherwise.
function checkPsShowsPaths(forms) {
  if (!forms.some((form) => /[^\x20-\x7e]/.test(form))) return;
  const probe = path.join(os.tmpdir(), `purge-ps-check-\u00e9-${process.pid}`);
  // `sleep 5; :` keeps the inner shell from exec'ing sleep (and dropping $0).
  const res = spawnSync("/bin/sh", ["-c", '/bin/sh -c "sleep 5; :" "$0" </dev/null >/dev/null 2>&1 & echo $!', probe], { encoding: "utf8" });
  const pid = Number(String(res.stdout).trim());
  try {
    const seen = waitUntil(() => listMatching(dirForms(probe)).procs.some((p) => p.pid === pid), 2000);
    if (!seen) throw new Error("ps does not show a non-ASCII path as it is, so this state dir's processes cannot be found; not signalling anything");
  } finally {
    if (Number.isInteger(pid) && pid > 1) signal([pid], "SIGKILL");
  }
}

function signal(pids, sig) {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      /* already gone */
    }
  }
}

// SIGTERM, up to 3 s, then SIGKILL what still matches plus what is left of the
// first list: a process from one of the target's terminals loses the host that
// made it the target's once that host ends. Carried only with the same pid AND
// command, so a recycled pid is never hit. Returns what still runs after that.
function endProcesses(forms, first) {
  const remaining = () => {
    const { procs, rows } = listMatching(forms);
    return [...procs, ...first.filter((p) => rows.get(p.pid) === p.text && !procs.some((q) => q.pid === p.pid))];
  };
  signal(first.map((p) => p.pid), "SIGTERM");
  waitUntil(() => first.every((p) => !pidAlive(p.pid)), TERM_WAIT_MS);
  const left = remaining();
  if (!left.length) return [];
  signal(left.map((p) => p.pid), "SIGKILL");
  waitUntil(() => left.every((p) => !pidAlive(p.pid)), KILL_WAIT_MS);
  return remaining();
}

// ---- Step 4 ------------------------------------------------------------------

// The executable a hook command runs: its first token, unquoted.
function commandPath(command) {
  const text = String(command || "").trim();
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    return end > 1 ? text.slice(1, end) : "";
  }
  return text.split(/\s+/)[0] || "";
}

// Is a hook command this install's (its path inside one of `dirs`)?
export function ownsHookCommand(command, dirs) {
  const file = commandPath(command);
  return path.isAbsolute(file) && dirs.some((dir) => within(file, dir));
}

// The hooks file the server merges into (cursor-hooks-uninstall.mjs's fold).
function cursorHooksFile() {
  const env = { ...process.env };
  for (const name of ["CURSOR_HOOKS", "CURSOR_HOOKS_PATH"]) {
    if (env[`SCRIPTORIUM_${name}`] != null) env[`REPORT_VIEWER_${name}`] = env[`SCRIPTORIUM_${name}`];
  }
  return cursorUserHooksPath(env);
}

// How many entries step 4 would remove: a number, or the reason it cannot.
function countOwnHooks(file, owns) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? 0 : `unreadable (${error.code})`;
  }
  try {
    const stripped = removeViewerCursorHooks(JSON.parse(raw), { owns });
    return stripped.ok ? stripped.removed : `${stripped.reason}, left untouched`;
  } catch {
    return "malformed, left untouched";
  }
}

// Another install of this checkout that still runs its hooks (they call this
// checkout's viewer-bin, whatever the state dir): a LaunchAgent running this
// checkout on another state dir, or a live server of this checkout on its
// default state dir. Its description, or "".
function hooksKeptBy(plists, target, home) {
  if (plists.sameCheckout.length) return `${plists.sameCheckout[0]} also runs this checkout`;
  const env = { XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  const dir = realpathOr(resolveDefaultStateDir({ rootDir: CHECKOUT, platform: process.platform, home, env, ...DIR_READS }).dir);
  const holder = dir === target ? null : liveLockHolder(dir);
  if (!holder || (typeof holder.root === "string" && realpathOr(holder.root) !== CHECKOUT)) return "";
  return `a server (pid ${holder.pid}) runs this checkout on ${dir}`;
}

// ---- Step 5 ------------------------------------------------------------------

// The socket alias dir: "none" (the sockets bind in the state dir), "absent",
// "own" (removed), or "foreign": removed only in its exact shape, for this uid,
// as a real directory this uid owns (a planted symlink in /tmp would aim the
// removal at its target).
function sockAliasState(dir) {
  if (!dir) return "none";
  const match = SOCK_ALIAS_NAME.exec(path.basename(dir));
  if (!match || Number(match[1]) !== process.getuid()) return "foreign";
  if (path.dirname(dir) !== "/tmp" && path.dirname(dir) !== "/private/tmp") return "foreign";
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return "absent";
  return stat.isDirectory() && stat.uid === process.getuid() ? "own" : "foreign";
}

// The socket alias dir of each spelling of the state dir (config.js hashes the
// path the server was started with): [{ dir, state }], none when the sockets
// bind in the state dir.
function socketDirs(paths, spellings) {
  const dirs = [paths.socketDir];
  for (const form of spellings) if (form !== paths.state) dirs.push(resolvePaths(form).socketDir);
  return [...new Set(dirs.filter((dir) => typeof dir === "string" && dir))].map((dir) => ({ dir, state: sockAliasState(dir) }));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---- The confirmation --------------------------------------------------------

// One line typed at the terminal (/dev/tty, never stdin), or null without one.
function askTty(prompt) {
  let fd;
  try {
    fd = fs.openSync("/dev/tty", "r+");
  } catch {
    return null;
  }
  try {
    fs.writeSync(fd, prompt);
    const buf = Buffer.alloc(4096);
    let text = "";
    while (!text.includes("\n")) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      text += buf.toString("utf8", 0, n);
    }
    return text.split("\n")[0].replace(/\r$/, "");
  } finally {
    fs.closeSync(fd);
  }
}

// ---- main --------------------------------------------------------------------

const out = (line = "") => process.stdout.write(`${line}\n`);
const fail = (line) => process.stderr.write(`purge: ${line}\n`);

function refuse(message) {
  fail(`refused: ${message}. Nothing was changed.`);
  return 1;
}

// Why the lock forbids the purge, or null. A live holder is allowed only while
// it is a loaded proven service (`allowServices`, before step 1), and a loaded
// proven service with a pid must be that holder (else it runs elsewhere).
function checkLock(stateDir, proven, { allowServices }) {
  const lock = path.join(stateDir, INSTANCE_LOCK_FILE);
  const holder = liveLockHolder(realpathOr(stateDir));
  const services = allowServices ? proven.filter((service) => service.loaded && service.pid) : [];
  const stray = services.find((service) => service.pid !== holder?.pid);
  if (stray) return `launchd runs ${stray.label} as pid ${stray.pid}, which does not hold ${lock}`;
  if (holder && !services.some((service) => service.pid === holder.pid)) {
    const where = holder.root ? `, ${holder.root}` : "";
    return `a server (pid ${holder.pid}${where}) holds ${lock} and no LaunchAgent of this install runs it; stop it first`;
  }
  return null;
}

// The guards again, right before acting: the path, then the lock.
function recheck(plan, opts) {
  return stateDirRefusal(plan.guard) || checkLock(plan.stateDir, plan.plists.proven, opts);
}

// Everything the purge will do, or { refusal }. Reads only.
function buildPlan(opts) {
  const paths = resolvePaths(opts.stateDir);
  const stateDir = paths.state;
  const home = os.homedir();
  const guard = { stateDir, checkout: CHECKOUT, home, tmpdir: os.tmpdir(), xdgStateHome: process.env.XDG_STATE_HOME, includeLegacy: opts.includeLegacy };
  const refusal = stateDirRefusal(guard);
  if (refusal) return { refusal };
  const target = realpathOr(stateDir);
  const plists = scanPlists({ home, target });
  if (plists.unproven.length) return { refusal: plists.unproven.join("; ") };
  if (plists.nested.length) return { refusal: `${plists.nested[0]} keeps its state dir inside ${stateDir}` };
  for (const service of plists.proven) {
    Object.assign(service, labelStatus(service.label));
    if (service.loaded && service.path && realpathOr(service.path) !== realpathOr(service.file)) {
      return { refusal: `launchd label ${service.label} is loaded from ${service.path}, not ${service.file}` };
    }
  }
  const lockRefusal = checkLock(stateDir, plists.proven, { allowServices: true });
  if (lockRefusal) return { refusal: lockRefusal };
  // Every spelling the install's server may have been started with: the given
  // dir's, and each proven plist's (it may name a symlink to the target).
  const spellings = [...new Set([...dirForms(stateDir), ...plists.proven.flatMap((service) => dirForms(service.spelling))])];
  const sockets = socketDirs(paths, spellings);
  const forms = [...spellings, ...sockets.filter((s) => s.state === "own").flatMap((s) => dirForms(s.dir))];
  checkPsShowsPaths(forms);
  const { procs, spared, hosts } = listMatching(forms);
  if (hosts.length) {
    const host = hosts[0].text.length > 120 ? `${hosts[0].text.slice(0, 117)}...` : hosts[0].text;
    return { refusal: `purge is running inside one of this install's terminals (pid ${hosts[0].pid}: ${host}); run it from a terminal outside Scriptorium` };
  }
  const hookDirs = [CHECKOUT, paths.viewerBin].filter((dir) => typeof dir === "string" && dir);
  const owns = (command) => ownsHookCommand(command, hookDirs);
  const hooksFile = cursorHooksFile();
  return {
    paths,
    guard,
    stateDir,
    sockets,
    forms,
    plists,
    procs,
    spared,
    owns,
    hooksFile,
    hooks: countOwnHooks(hooksFile, owns),
    hooksKeptBy: hooksKeptBy(plists, target, home),
    workspacesInside: typeof paths.workspaces === "string" && within(paths.workspaces, stateDir),
  };
}

function printPlan(plan) {
  const { plists, procs, hooks } = plan;
  out(`Purge plan for this install (checkout ${CHECKOUT}):`);
  out(`  state dir:   ${plan.stateDir}${plan.workspacesInside ? " (with the workspaces root inside it)" : ""}`);
  const sockNote = { absent: " (absent)", own: "", foreign: " (not this user's alias dir; left alone)" };
  if (!plan.sockets.length) out("  socket dir:  none (the sockets live in the state dir)");
  for (const socket of plan.sockets) out(`  socket dir:  ${socket.dir}${sockNote[socket.state]}`);
  if (!plists.proven.length) out("  service:     no LaunchAgent runs this checkout on this state dir");
  for (const service of plists.proven) {
    const pid = service.pid ? `, pid ${service.pid}` : "";
    out(`  service:     ${service.label} (${service.file}), ${service.loaded ? `loaded${pid}: boot out, then remove` : "not loaded: remove"}`);
  }
  if (plists.others) out(`               ${plists.others} other LaunchAgent plist(s) left alone`);
  const line = (p) => `    ${p.pid} ${p.text.length > 160 ? `${p.text.slice(0, 157)}...` : p.text}`;
  out(`  processes:   ${procs.length ? "" : "none"}`);
  for (const p of procs) out(line(p));
  if (plan.spared.length) out("  left running (in another install's terminals):");
  for (const p of plan.spared) out(line(p));
  const count = typeof hooks === "number" ? `${hooks} entr${hooks === 1 ? "y" : "ies"} of this checkout` : hooks;
  out(`  Cursor hooks: ${count} in ${plan.hooksFile}${plan.hooksKeptBy ? `, kept: ${plan.hooksKeptBy}` : ""}`);
}

// Step 1: boot out each loaded proven service and wait until launchd and its
// pid let go. False when one did not.
function bootOut(plists) {
  for (const service of plists.proven.filter((s) => s.loaded)) {
    launchctl(["bootout", `gui/${process.getuid()}`, service.file]);
    if (!waitUntil(() => !labelStatus(service.label).loaded, BOOTOUT_WAIT_MS)) {
      fail(`launchd still has ${service.label} after ${BOOTOUT_WAIT_MS / 1000} s; stopped here (its plist and the state dir are kept, so purge can run again)`);
      return false;
    }
    out(`Booted out ${service.label}.`);
    if (service.pid && !waitUntil(() => !pidAlive(service.pid), BOOTOUT_WAIT_MS)) {
      fail(`pid ${service.pid} still runs after the bootout; stopped here`);
      return false;
    }
  }
  return true;
}

function applyPlan(plan) {
  const before = recheck(plan, { allowServices: true });
  if (before) return refuse(before);
  if (!bootOut(plan.plists)) return 1;
  // 2. Processes naming the dirs, listed again (the bootout ended some).
  const running = matchingProcesses(plan.forms);
  const survivors = running.length ? endProcesses(plan.forms, running) : [];
  if (survivors.length) {
    fail(`still running after SIGKILL: ${survivors.map((p) => p.pid).join(", ")}; stopped here`);
    return 1;
  }
  if (running.length) out(`Ended ${running.length} process(es).`);
  // Nothing is removed while a server holds the dir again.
  const again = recheck(plan, { allowServices: false });
  if (again) {
    fail(`${again}; stopped here, nothing removed`);
    return 1;
  }
  // 3. The proven plist.
  for (const service of plan.plists.proven) {
    fs.rmSync(service.file, { force: true });
    out(`Removed ${service.file}.`);
  }
  // 4. This checkout's Cursor hooks, unless another install of it still runs
  // them. A file it could not read or write stops the purge here, so a re-run
  // can finish it; a malformed one is left as is.
  const hooks = plan.hooksKeptBy
    ? { ok: true }
    : uninstallCursorUserHooks(plan.hooksFile, { owns: plan.owns, logger: { log: out, warn: (line) => process.stderr.write(`${line}\n`) } });
  if (!hooks.ok && (hooks.reason === "read-error" || hooks.reason === "write-error")) {
    fail(`could not update ${plan.hooksFile} (${hooks.reason}); stopped here (the state dir is kept, so purge can run again)`);
    return 1;
  }
  // 5. The state dir and each socket alias dir still this user's.
  const own = plan.sockets.filter((socket) => sockAliasState(socket.dir) === "own").map((socket) => socket.dir);
  for (const dir of [plan.stateDir, ...own]) {
    removeDir(dir);
    out(`Removed ${dir}.`);
  }
  // 6. What stays.
  const { paths } = plan;
  out("Left alone (remove by hand if you want them gone):");
  out("  agent session stores: ~/.claude/projects, ~/.codex/sessions, ~/.cursor");
  if (typeof paths.workspaces === "string" && !plan.workspacesInside) out(`  workspace dirs:       ${paths.workspaces}`);
  if (typeof paths.worktrees === "string") out(`  ticket worktrees:     ${paths.worktrees}`);
  out("  macOS Notification Center entries, and any Keychain items you added");
  out(`  the checkout:         ${CHECKOUT}`);
  if (typeof paths.viewerBin === "string") out(`  viewer-bin:           ${paths.viewerBin}`);
  if (plan.hooksKeptBy) out(`  Cursor hooks:         ${plan.hooksFile} (${plan.hooksKeptBy})`);
  if (!hooks.ok) out(`  Cursor hooks:         ${plan.hooksFile} (${hooks.reason}): remove this checkout's entries by hand`);
  return hooks.ok ? 0 : 1;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const mode = process.env.SCRIPTORIUM_MODE ?? process.env.REPORT_VIEWER_MODE ?? "";
  if (opts.yes && !opts.dryRun && !process.stdin.isTTY && mode !== "probe") {
    return refuse("--yes needs a terminal on stdin (a script cannot purge unseen)");
  }
  const plan = buildPlan(opts);
  if (plan.refusal) return refuse(plan.refusal);
  printPlan(plan);
  if (opts.dryRun) {
    out("Dry run: nothing was changed.");
    return 0;
  }
  if (!opts.yes) {
    const typed = askTty(`Type the state dir's full path to purge it (${plan.stateDir}): `);
    if (typed === null) return refuse("no terminal to confirm on (/dev/tty); --yes from a terminal skips the question");
    if (typed !== plan.stateDir) return refuse("the typed path did not match");
  }
  return applyPlan(plan);
}

// Run only as the entry (probe-purge imports the guards). Compared by realpath:
// node names the main module by its realpath, argv[1] as typed.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`purge: ${error?.message || error}\n`);
    process.exitCode = 1;
  }
}
