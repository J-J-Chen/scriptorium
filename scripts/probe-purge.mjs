// Probe for scripts/purge.sh (phase 5 increment 5.16), terminal tier, macOS: a
// real probe install (an isolated server on a spaced, nested state dir whose
// ptyhost sockets bind through the /tmp alias dir; one terminal, so a live
// daemon outlives the server's stop) is purged, and nothing else is touched.
//
// Isolation: every purge run starts from an empty env (nothing inherited from
// the shell or .env.local can aim it at a real dir): PATH (the shim dir, node's
// dir, /usr/bin:/bin), a fake HOME (its LaunchAgents and .cursor/hooks.json are
// the probe's), TMPDIR, SCRIPTORIUM_MODE=probe and
// SCRIPTORIUM_ENV_FILES=/dev/null, so no service-label name is set (the dry run
// and the real purge set SCRIPTORIUM_SERVICE_LABEL to a foreign plist's label,
// which must not matter). The recording `launchctl` shim first on PATH answers
// `print` and `bootout` for the probe's own labels only
// (local.scriptorium-probe-<id>, plists it writes under the fake HOME; a
// bootout kills the pid the shim says the label runs, as launchd would) and
// exits 97 for anything else. No purge run ever names a dir outside this
// probe's temp dirs, except os.tmpdir() itself in a --dry-run refusal case;
// before every real purge a dry run's process list must name only pids under
// those dirs (or run under a probe daemon naming them: its terminal's shell),
// or the probe stops. The real ~/.cursor/hooks.json and every real
// ~/Library/LaunchAgents plist must be byte-identical at the end.
//
// Checks:
//   - --dry-run changes nothing (dirs, daemon, plist, hooks, shim log);
//   - a live lock holder that no proven LaunchAgent runs is refused, and so is
//     a loaded proven LaunchAgent whose pid does not hold the lock;
//   - the real purge (the state dir named by another spelling than the one the
//     server hashed its socket alias from): no process names the state dir or
//     the alias dir, both
//     dirs are gone, only the proven plist is booted out and removed (its lock
//     holder ends with the bootout), the foreign-program and foreign-state
//     plists stay, and the Cursor hooks stay too (the foreign-state plist runs
//     this checkout); once that plist is gone, a later purge removes only this
//     checkout's hook entries;
//   - every shim log line is a print of the proven label or its bootout;
//   - a plist with no state dir env is proven exactly when config's default
//     for this checkout is the target;
//   - siblings: rv-abcd (sharing a prefix) and "rv-x 2" (a space, as
//     "Application Support/scriptorium 2" would) keep their dirs and processes
//     while rv-abc's SIGTERM-ignoring process is SIGKILLed and rv-x purged;
//   - ownership: a stand-in daemon is rv-x's by its --transcript, never its
//     --cwd: rv-x's own (cwd in "rv-x 2"), one named through a symlink to rv-x,
//     and a process in rv-x's terminal that names nothing and ignores SIGTERM
//     (re-parented once its host ends, still SIGKILLed) end, while "rv-x 2"'s
//     daemon with its cwd in rv-x, the process in that daemon's terminal naming
//     rv-x (listed as left running) and a process with `--add-dir <elsewhere>
//     <rv-x>/...` run on;
//   - a non-ASCII state dir's process is found and ended;
//   - refusals, each leaving its dir: $HOME, an allowed root itself
//     (Application Support, os.tmpdir()), no state marker (a settings.json or a
//     transcripts/ dir alone), a `.git` 4 levels down, another state dir inside
//     it (a server.lock, or a stopped server's ptyhost/ and transcripts/), a
//     LaunchAgent keeping its state inside it, a symlink, --yes without a
//     TTY outside probe mode, purge run from one of its terminal hosts (a
//     wrapper naming the dir is not one); and through
//     the exported guard, the legacy `.logs` without --include-legacy (admitted
//     with it, outside every allowed root) and an ancestor of the checkout;
//   - around every purge run the pids of every LaunchAgent whose program is a
//     server.js (the real `launchctl list`, read-only) are unchanged.
//
// Teardown: the probe's root (rv-purge-*) is a reaped tmpDir, the
// server's through bootProbeServer, and the fixture processes all name a dir
// under one of them.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDefaultStateDir } from "../config/paths.js";
import { bootProbeServer, check, finish, probeSockBudget, requireNeeds, tmpDir, waitFor } from "./probe-lib.mjs";
import { dirForms, mentionsDir } from "./probe-sweep.mjs";
import { stateDirRefusal } from "./purge.mjs";

requireNeeds(["macos", "zsh"]);

const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const PURGE = path.join(ROOT, "scripts", "purge.sh");
const TMP = fs.realpathSync(tmpDir("purge", { reap: true }));
const HOME = path.join(TMP, "home");
const AGENTS = path.join(HOME, "Library", "LaunchAgents");
const HOOKS = path.join(HOME, ".cursor", "hooks.json");
const SHIM_DIR = path.join(TMP, "shim");
const SHIM_LOG = path.join(SHIM_DIR, "launchctl.log");
const SHIM_STATE = path.join(SHIM_DIR, "state");
fs.mkdirSync(AGENTS, { recursive: true });
fs.mkdirSync(path.dirname(HOOKS), { recursive: true });
fs.mkdirSync(SHIM_STATE, { recursive: true });

const RUN_ID = randomBytes(5).toString("hex");
const LABEL = `local.scriptorium-probe-${RUN_ID}`;
const FOREIGN_PROGRAM_LABEL = `local.scriptorium-probe-${RUN_ID}fp`;
const FOREIGN_STATE_LABEL = `local.scriptorium-probe-${RUN_ID}fs`;
const NO_ENV_LABEL = `local.scriptorium-probe-${RUN_ID}ne`;
const NESTED_LABEL = `local.scriptorium-probe-${RUN_ID}nd`;
// Stand-in ptyhost daemons (only their argv matters to purge): one that, given
// --child <path>, runs a process naming <path> in its "terminal" (with
// --stubborn-child, one that ignores SIGTERM and SIGHUP), and one that runs
// purge as a shell in the target's terminal would.
const FAKE_PTYHOST = path.join(TMP, "bin", "ptyhost.js");
const HOST_PTYHOST = path.join(TMP, "hostbin", "ptyhost.js");
fs.mkdirSync(path.dirname(FAKE_PTYHOST), { recursive: true });
fs.mkdirSync(path.dirname(HOST_PTYHOST), { recursive: true });
fs.writeFileSync(
  FAKE_PTYHOST,
  `const stubborn = process.argv.includes("--stubborn-child");
const code = \`\${stubborn ? 'process.on("SIGTERM", () => {}); process.on("SIGHUP", () => {});' : ""}setInterval(() => {}, 1000);\`;
const at = process.argv.indexOf("--child");
if (at > 0) require("child_process").spawn(process.execPath, ["-e", code, process.argv[at + 1]], { stdio: "ignore" });
setInterval(() => {}, 1000);
`,
);
fs.writeFileSync(
  HOST_PTYHOST,
  `const r = require("child_process").spawnSync("bash", [process.env.PURGE_SH, "--dry-run", "--state-dir", process.env.PURGE_TARGET], { encoding: "utf8", input: "" });
process.stdout.write(\`\${r.stdout || ""}\${r.stderr || ""}\`);
process.exit(r.status ?? 1);
`,
);

fs.writeFileSync(
  path.join(SHIM_DIR, "launchctl"),
  `#!/bin/sh
# Recording launchctl shim (scripts/probe-purge.mjs): logs each call, answers
# print/bootout for local.scriptorium-probe-* labels the probe marked loaded
# under $SHIM_STATE, and refuses everything else (exit 97).
printf '%s\\n' "$*" >> "${SHIM_LOG}"
state="${SHIM_STATE}"
case "$1" in
  print)
    label="\${2##*/}"
    case "$label" in local.scriptorium-probe-?*) ;; *) exit 97 ;; esac
    [ -f "$state/$label.loaded" ] || { echo "Could not find service \\"$label\\"" >&2; exit 113; }
    printf '%s = {\\n\\tpath = %s\\n' "$2" "$(cat "$state/$label.loaded")"
    [ -f "$state/$label.pid" ] && printf '\\tpid = %s\\n' "$(cat "$state/$label.pid")"
    printf '}\\n'
    exit 0 ;;
  bootout)
    label="$(basename "$3" .plist)"
    case "$label" in local.scriptorium-probe-?*) ;; *) exit 97 ;; esac
    [ -f "$state/$label.loaded" ] || exit 5
    [ -f "$state/$label.pid" ] && kill "$(cat "$state/$label.pid")" 2>/dev/null
    rm -f "$state/$label.loaded" "$state/$label.pid"
    exit 0 ;;
esac
exit 97
`,
  { mode: 0o755 },
);

// The env of every purge run, built from nothing (see the header).
function purgeEnv(extra = {}) {
  const env = {
    PATH: `${SHIM_DIR}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME,
    TMPDIR: os.tmpdir(),
    SCRIPTORIUM_MODE: "probe",
    SCRIPTORIUM_ENV_FILES: "/dev/null",
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

// The real files purge could reach if its isolation failed: sha256 of the real
// ~/.cursor/hooks.json and of every real ~/Library/LaunchAgents plist.
function realFilesDigest() {
  const home = os.userInfo().homedir;
  const agents = path.join(home, "Library", "LaunchAgents");
  const files = [path.join(home, ".cursor", "hooks.json")];
  try {
    files.push(...fs.readdirSync(agents).filter((name) => name.endsWith(".plist")).map((name) => path.join(agents, name)));
  } catch {
    /* no LaunchAgents dir */
  }
  return JSON.stringify(files.sort().map((file) => [file, fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : null]));
}

let serverDirs = [];
// Only the probe's own dirs (and os.tmpdir() itself, refused) ever reach purge.
function assertProbeTarget(dir) {
  const ok = dir === os.tmpdir() || [TMP, ...serverDirs].some((base) => dir === base || dir.startsWith(`${base}${path.sep}`));
  if (!ok) throw new Error(`probe-purge: ${dir} is not one of this probe's dirs; refusing to run purge on it`);
}

// pid -> command of every process, from a UTF-8 `ps` (the C locale escapes a
// non-ASCII path).
function psTable() {
  const res = spawnSync("ps", ["-axww", "-o", "pid=,command="], {
    encoding: "utf8",
    env: { PATH: "/bin:/usr/bin", LC_ALL: "en_US.UTF-8" },
    maxBuffer: 64 * 1024 * 1024,
  });
  const table = new Map();
  for (const line of (res.stdout || "").split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match) table.set(Number(match[1]), match[2]);
  }
  return table;
}

// Pids whose argv names one of `dirs` (the broad rule: a leftover counts even
// past a space); `only` narrows them to a command fragment.
function processesNaming(dirs, only = "") {
  const forms = dirs.flatMap(dirForms);
  return [...psTable()].filter(([pid, text]) => pid !== process.pid && mentionsDir(text, forms) && text.includes(only)).map(([pid]) => pid);
}

// label -> pid of every LaunchAgent the real launchd runs whose command is a
// server.js (a plist may name it relative to its WorkingDirectory). Read-only:
// `launchctl list` and one `ps`.
function serverAgentPids() {
  const res = spawnSync("/bin/launchctl", ["list"], { encoding: "utf8" });
  const table = psTable();
  const out = {};
  for (const line of (res.stdout || "").split("\n")) {
    const match = /^(\d+)\s+\S+\s+(\S+)$/.exec(line.trim());
    if (match && /(^|[\s/])server\.js(\s|$)/.test((table.get(Number(match[1])) || "").trim())) out[match[2]] = Number(match[1]);
  }
  return JSON.stringify(Object.entries(out).sort());
}

// Every purge run is bracketed by the real LaunchAgents' pids (the spec's
// "before and after"; per run, so the owner's own restart between runs is not
// blamed on purge).
const agentChanges = [];
function runPurge(args, env, stateDir) {
  const before = serverAgentPids();
  const res = spawnSync("bash", [PURGE, ...args, "--state-dir", stateDir], { env, encoding: "utf8", input: "", timeout: 120_000 });
  const after = serverAgentPids();
  if (before !== after) agentChanges.push(`${args.join(" ")} ${stateDir}: ${before} -> ${after}`);
  return { code: res.status, out: `${res.stdout || ""}${res.stderr || ""}` };
}

// The pids a plan lists under "processes:".
const planPids = (out) => [...out.matchAll(/^ {4}(\d+) /gm)].map((match) => Number(match[1]));

// pid -> ppid of every process.
function psParents() {
  const res = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", env: { PATH: "/bin:/usr/bin" } });
  return new Map((res.stdout || "").split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter((pair) => pair.length === 2 && pair[0] > 0));
}

// Does a pid's argv, or that of a ptyhost daemon above it (a shell in one of
// the probe server's terminals), name one of this probe's dirs?
function underProbeDirs(pid, table, parents) {
  const forms = [TMP, ...serverDirs].flatMap(dirForms);
  for (let at = pid, hops = 0; at > 1 && hops < 64; at = parents.get(at), hops += 1) {
    const text = table.get(at) || "";
    if ((at === pid || text.includes("ptyhost.js")) && mentionsDir(text, forms)) return true;
  }
  return false;
}

function purge(args, { env = purgeEnv(), stateDir } = {}) {
  assertProbeTarget(stateDir);
  if (!args.includes("--dry-run")) {
    // Before a real purge, every pid it would signal names one of this probe's
    // dirs, or runs under a probe daemon that does.
    const plan = runPurge(["--dry-run"], env, stateDir);
    const table = psTable();
    const parents = psParents();
    const foreign = planPids(plan.out).filter((pid) => !underProbeDirs(pid, table, parents));
    if (foreign.length) throw new Error(`probe-purge: a purge of ${stateDir} would signal pids outside the probe's dirs: ${foreign.join(", ")}; stopped`);
  }
  return runPurge(args, env, stateDir);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function writePlist(label, { program, workdir, stateDir = null }) {
  const file = path.join(AGENTS, `${label}.plist`);
  fs.writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key><string>${xml(label)}</string>
\t<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(program)}</string></array>
\t<key>WorkingDirectory</key><string>${xml(workdir)}</string>
${stateDir ? `\t<key>EnvironmentVariables</key><dict><key>SCRIPTORIUM_STATE_DIR</key><string>${xml(stateDir)}</string></dict>\n` : ""}</dict>
</plist>
`,
  );
  return file;
}

function markLoaded(label, file, pid) {
  fs.writeFileSync(path.join(SHIM_STATE, `${label}.loaded`), file);
  if (pid) fs.writeFileSync(path.join(SHIM_STATE, `${label}.pid`), String(pid));
  else fs.rmSync(path.join(SHIM_STATE, `${label}.pid`), { force: true });
}

const shimLog = () => (fs.existsSync(SHIM_LOG) ? fs.readFileSync(SHIM_LOG, "utf8") : "");
// Shim log lines outside `allowed` (each line is one launchctl call's argv).
const strayShimLines = (allowed) => shimLog().split("\n").filter((line) => line && !allowed.includes(line));

// A process whose argv names `file` (under one of the probe's dirs); `stubborn`
// ignores SIGTERM. Started through a shell that exits at once, so launchd
// adopts and reaps it as it would a real daemon: as this probe's child it would
// linger a zombie (alive to kill -0) while a blocking purge run waits on it.
function fixtureProcess(file, { stubborn = false } = {}) {
  const code = `${stubborn ? 'process.on("SIGTERM", () => {});' : ""}setInterval(() => {}, 1000);`;
  return spawnFixture(["-e", code, file]);
}

// `node <args>`, adopted by launchd as above; its pid.
function spawnFixture(args) {
  const res = spawnSync("/bin/sh", ["-c", '"$@" </dev/null >/dev/null 2>&1 & echo $!', "sh", process.execPath, ...args], { encoding: "utf8" });
  const pid = Number(String(res.stdout).trim());
  if (!Number.isInteger(pid) || pid <= 1) throw new Error(`probe-purge: no fixture process for ${args.join(" ")}`);
  return pid;
}

function marker(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "terminals.json"), '{"terminals":[]}\n');
  return dir;
}

const OUR_SESSION = `"${path.join(ROOT, ".viewer-bin", "agent-session")}" cursor-session-start`;
const OUR_STOP = `"${path.join(ROOT, ".viewer-bin", "rv-cursor-stop")}"`;
const OTHER_INSTALL = '"/opt/other-checkout/.viewer-bin/rv-cursor-stop"';
const PREFIX_SIBLING = `"${ROOT}-other/.viewer-bin/rv-cursor-submit"`;
const USER_HOOK = "/usr/local/bin/my-own-hook --flag";
const HOOKS_BEFORE = {
  version: 1,
  hooks: {
    sessionStart: [{ command: OUR_SESSION, timeout: 5 }],
    stop: [{ command: OUR_STOP, timeout: 5 }, { command: OTHER_INSTALL, timeout: 5 }, { command: USER_HOOK }],
    beforeSubmitPrompt: [{ command: PREFIX_SIBLING, timeout: 5 }],
  },
};

const UID = process.getuid();
const realBefore = realFilesDigest();
const agentLabelsBefore = Object.keys(Object.fromEntries(JSON.parse(serverAgentPids())));
let harness = null;
let holderPid = null;
try {
  // ---- A probe install with a live daemon ----------------------------------
  harness = await bootProbeServer({ spacedStateDir: true });
  const stateDir = harness.stateDir;
  const budget = probeSockBudget(stateDir);
  serverDirs = [harness.baseDir, fs.realpathSync(harness.baseDir), ...(budget.aliasDir ? [budget.aliasDir] : [])];
  const dirs = [stateDir, ...(budget.aliasDir ? [budget.aliasDir] : [])];
  await harness.createTerminal();
  // The daemons (probe-lib's orphan guard for the alias dir names it too, and
  // the purge ends it as well; as this probe's child it then lingers a zombie).
  await waitFor(() => processesNaming(dirs, "ptyhost.js").length > 0, { timeoutMs: 15_000, label: "the terminal's ptyhost daemon" });
  await harness.stop();
  const daemons = processesNaming(dirs, "ptyhost.js");
  check("setup: a ptyhost daemon outlives the server's stop", daemons.length > 0 && daemons.every(alive), JSON.stringify(daemons));
  if (budget.alias) check("setup: the state dir binds its sockets through the /tmp alias dir", fs.existsSync(budget.aliasDir), budget.aliasDir);
  else console.log("  note: TMPDIR fits the socket budget, so the alias dir half of the purge is not exercised");

  const proven = writePlist(LABEL, { program: path.join(ROOT, "server.js"), workdir: ROOT, stateDir });
  const foreignProgram = writePlist(FOREIGN_PROGRAM_LABEL, { program: "/opt/elsewhere/server.js", workdir: "/opt/elsewhere", stateDir });
  const foreignState = writePlist(FOREIGN_STATE_LABEL, { program: path.join(ROOT, "server.js"), workdir: ROOT, stateDir: path.join(TMP, "other-state") });
  fs.writeFileSync(HOOKS, `${JSON.stringify(HOOKS_BEFORE, null, 2)}\n`);
  const hooksText = fs.readFileSync(HOOKS, "utf8");

  // ---- --dry-run --------------------------------------------------------------
  const dry = purge(["--dry-run"], { stateDir, env: purgeEnv({ SCRIPTORIUM_SERVICE_LABEL: FOREIGN_PROGRAM_LABEL }) });
  check(
    "--dry-run exits 0, names the proven plist and only it, and lists the daemon",
    dry.code === 0 && dry.out.includes(`service:     ${LABEL} (`) && !dry.out.includes(`${FOREIGN_PROGRAM_LABEL} (`) &&
      !dry.out.includes(`${FOREIGN_STATE_LABEL} (`) && daemons.every((pid) => dry.out.includes(`    ${pid} `)) && dry.out.includes("2 entries of this checkout"),
    dry.out,
  );
  check("--dry-run says the hooks stay: the foreign-state plist runs this checkout", dry.out.includes(`kept: ${FOREIGN_STATE_LABEL} also runs this checkout`), dry.out);
  check(
    "--dry-run changes nothing (dirs, daemon, plists, hooks, no bootout)",
    dirs.every((dir) => fs.existsSync(dir)) && daemons.every(alive) && [proven, foreignProgram, foreignState].every((f) => fs.existsSync(f)) &&
      fs.readFileSync(HOOKS, "utf8") === hooksText && !shimLog().includes("bootout"),
  );

  // ---- A live lock holder -------------------------------------------------------
  holderPid = fixtureProcess(path.join(TMP, "holder", "server.js"));
  fs.writeFileSync(
    path.join(stateDir, "server.lock"),
    `${JSON.stringify({ pid: holderPid, port: 1, root: ROOT, mode: "probe", bootId: "probe", startedAt: new Date().toISOString() })}\n`,
  );
  const untouched = () => dirs.every((dir) => fs.existsSync(dir)) && daemons.every(alive) && alive(holderPid) && fs.existsSync(proven);
  const held = purge(["--yes"], { stateDir });
  check(
    "a live lock holder no proven LaunchAgent runs is refused, nothing touched",
    held.code === 1 && held.out.includes("holds") && held.out.includes("server.lock") && untouched(),
    held.out,
  );
  // A loaded proven service whose pid is not the lock's holder runs elsewhere.
  const lockFile = path.join(stateDir, "server.lock");
  fs.renameSync(lockFile, `${lockFile}.aside`);
  const otherPid = fixtureProcess(path.join(TMP, "other", "server.js"));
  markLoaded(LABEL, proven, otherPid);
  const stray = purge(["--yes"], { stateDir });
  check(
    "a loaded proven LaunchAgent whose pid does not hold the lock is refused, nothing touched",
    stray.code === 1 && stray.out.includes("which does not hold") && untouched() && alive(otherPid) && !shimLog().includes("bootout"),
    stray.out,
  );
  process.kill(otherPid, "SIGKILL");
  fs.renameSync(`${lockFile}.aside`, lockFile);

  // ---- The real purge -----------------------------------------------------------
  markLoaded(LABEL, proven, holderPid);
  // Named by its realpath (/private/var/...), not the /var spelling the server
  // hashed its socket alias from: the alias of each spelling is found.
  const realName = fs.realpathSync(stateDir);
  const real = purge(["--yes"], { stateDir: realName, env: purgeEnv({ SCRIPTORIUM_SERVICE_LABEL: FOREIGN_PROGRAM_LABEL }) });
  check("the purge exits 0", real.code === 0, real.out);
  if (budget.alias && realName !== stateDir) {
    check("the server's socket alias is reached through the other spelling", real.out.includes(`socket dir:  ${budget.aliasDir}\n`) && real.out.includes(" (absent)\n"), real.out);
  } else {
    console.log("  note: no alias dir, or TMPDIR is already canonical, so the other-spelling alias is not exercised");
  }
  // probe-lib's orphan guard names the alias dir bare (`--rv-probe-dir=<dir>
  // --owned`), which the strict rule leaves alone: it is this probe's, not the
  // install's, and the teardown ends it.
  const leftovers = () => [...psTable()].filter(([pid, text]) => processesNaming(dirs).includes(pid) && !text.includes("probe-orphan-guard.mjs"));
  check(
    "no process names the state dir or the alias dir, and the daemon is gone",
    leftovers().length === 0 && daemons.every((pid) => !alive(pid)),
    JSON.stringify({ naming: leftovers(), daemons: daemons.filter(alive) }),
  );
  check("the state dir and the socket alias dir are gone", dirs.every((dir) => !fs.existsSync(dir)));
  check("the proven service is booted out (its lock holder ended) and its plist removed", !fs.existsSync(proven) && !alive(holderPid) && shimLog().includes(`bootout gui/${UID} ${proven}`));
  check("a plist with a foreign program or a foreign state dir is never touched", fs.existsSync(foreignProgram) && fs.existsSync(foreignState) && !shimLog().includes(foreignProgram) && !shimLog().includes(foreignState));
  const stray1 = strayShimLines([`print gui/${UID}/${LABEL}`, `bootout gui/${UID} ${proven}`]);
  check("every launchctl call is a print of the proven label or its bootout", stray1.length === 0, JSON.stringify(stray1));
  check("the Cursor hooks are untouched while another install of this checkout runs them", fs.readFileSync(HOOKS, "utf8") === hooksText && real.out.includes(`(${FOREIGN_STATE_LABEL} also runs this checkout)`), real.out);
  check("it says what it left alone", real.out.includes("Left alone") && real.out.includes("~/.claude/projects") && real.out.includes(ROOT));
  fs.rmSync(foreignState);

  // ---- A plist with no state dir env: proven only by config's own default -----
  fs.rmSync(SHIM_LOG, { force: true });
  const appState = marker(path.join(HOME, "Library", "Application Support", "scriptorium"));
  const noEnv = writePlist(NO_ENV_LABEL, { program: path.join(ROOT, "server.js"), workdir: ROOT });
  const defaultDir = resolveDefaultStateDir({
    rootDir: ROOT,
    platform: process.platform,
    home: HOME,
    env: {},
    readdir: (dir) => fs.readdirSync(dir),
    isFile: (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
  }).dir;
  // A live server of this checkout on its default state dir keeps the hooks too
  // (the rv-abc purge below then leaves them).
  const defaultHeld = (() => {
    try {
      return alive(JSON.parse(fs.readFileSync(path.join(defaultDir, "server.lock"), "utf8")).pid);
    } catch {
      return false;
    }
  })();
  const expectProven = fs.realpathSync(appState) === (fs.existsSync(defaultDir) ? fs.realpathSync(defaultDir) : defaultDir);
  const noEnvDry = purge(["--dry-run"], { stateDir: appState });
  check(
    `a plist with no state dir env is ${expectProven ? "proven (config's default here is the per-user dir)" : "not proven (config's default here is this checkout's .logs)"}`,
    noEnvDry.code === 0 && noEnvDry.out.includes(`service:     ${NO_ENV_LABEL} (`) === expectProven && strayShimLines(expectProven ? [`print gui/${UID}/${NO_ENV_LABEL}`] : []).length === 0,
    `${defaultDir}\n${noEnvDry.out}`,
  );
  fs.rmSync(noEnv);

  // ---- A sibling sharing a prefix -------------------------------------------------
  const abc = marker(path.join(TMP, "rv-abc"));
  const abcd = marker(path.join(TMP, "rv-abcd"));
  const abcPid = fixtureProcess(path.join(abc, "ptyhost", "x.sock"), { stubborn: true });
  const abcdPid = fixtureProcess(path.join(abcd, "ptyhost", "y.sock"));
  await waitFor(() => processesNaming([abc]).includes(abcPid) && processesNaming([abcd]).includes(abcdPid), { label: "the fixture processes" });
  const sibling = purge(["--yes"], { stateDir: abc });
  check(
    "purging rv-abc SIGKILLs its SIGTERM-ignoring process and removes it",
    sibling.code === 0 && !alive(abcPid) && !fs.existsSync(abc),
    sibling.out,
  );
  check("rv-abcd (a sibling sharing the prefix) keeps its dir and its process", fs.existsSync(abcd) && alive(abcdPid));
  const hooksAfter = JSON.parse(fs.readFileSync(HOOKS, "utf8"));
  if (defaultHeld) {
    console.log(`  note: a live server holds ${defaultDir}, so the hooks stay; the narrowing check is skipped`);
  } else {
    check(
      "with no other install of this checkout, only its Cursor hook entries are removed",
      JSON.stringify(hooksAfter.hooks) === JSON.stringify({ stop: [{ command: OTHER_INSTALL, timeout: 5 }, { command: USER_HOOK }], beforeSubmitPrompt: [{ command: PREFIX_SIBLING, timeout: 5 }] }),
      JSON.stringify(hooksAfter),
    );
  }

  // ---- A sibling past a space, and a non-ASCII state dir -------------------------
  const rvx = marker(path.join(TMP, "rv-x"));
  const rvx2 = marker(path.join(TMP, "rv-x 2"));
  const rvxPid = fixtureProcess(path.join(rvx, "ptyhost", "x.sock"));
  const rvx2Pid = fixtureProcess(path.join(rvx2, "ptyhost", "x.sock"));
  // Daemons owned by their transcript: rv-x's with its cwd in "rv-x 2", and
  // "rv-x 2"'s with its cwd in rv-x and a process in its terminal naming rv-x.
  const daemonArgs = (id, owner, cwd) => [FAKE_PTYHOST, "--id", id, "--sock", path.join(owner, "ptyhost", `${id}.sock`), "--transcript", path.join(owner, "transcripts", `${id}.log`), "--cwd", cwd];
  const ownDaemon = spawnFixture([...daemonArgs("t_own", rvx, path.join(rvx2, "workspaces", "ws")), "--child", path.join(TMP, "plain-child"), "--stubborn-child"]);
  const otherDaemon = spawnFixture([...daemonArgs("t_other", rvx2, path.join(rvx, "workspaces", "ws")), "--child", path.join(rvx, "notes.txt")]);
  const addDir = spawnFixture(["-e", "setInterval(() => {}, 1000)", "--", "--add-dir", path.join(TMP, "elsewhere"), path.join(rvx, "workspaces", "ws")]);
  // A server started on a symlinked spelling names that one in its daemons.
  const rvxLink = path.join(TMP, "rv-x-link");
  fs.symlinkSync(rvx, rvxLink);
  for (const sub of ["ptyhost", "transcripts"]) fs.mkdirSync(path.join(rvx, sub));
  const linkDaemon = spawnFixture(daemonArgs("t_link", rvxLink, TMP));
  const accent = marker(path.join(TMP, "rv-\u00e9t\u00e9"));
  const accentPid = fixtureProcess(path.join(accent, "ptyhost", "z.sock"));
  const childNaming = (file) => [...psTable()].find(([, text]) => text.endsWith(file) && !text.includes(FAKE_PTYHOST))?.[0];
  await waitFor(
    () => [rvxPid, rvx2Pid, accentPid, ownDaemon, otherDaemon, addDir, linkDaemon].every((pid) => psTable().has(pid)) && childNaming(path.join(rvx, "notes.txt")) && childNaming(path.join(TMP, "plain-child")),
    { label: "the fixture processes" },
  );
  const terminalChild = childNaming(path.join(rvx, "notes.txt"));
  const plainChild = childNaming(path.join(TMP, "plain-child"));
  const spaced = purge(["--yes"], { stateDir: rvx });
  check("purging rv-x ends its process and removes it", spaced.code === 0 && !alive(rvxPid) && !fs.existsSync(rvx), spaced.out);
  check('"rv-x 2" (a sibling past a space) keeps its dir and its process', fs.existsSync(rvx2) && alive(rvx2Pid), spaced.out);
  check("rv-x's daemon (its transcript in rv-x, its cwd in \"rv-x 2\") is ended", !alive(ownDaemon), spaced.out);
  check(
    '"rv-x 2"\'s daemon with its cwd in rv-x, and the process in its terminal naming rv-x, run on',
    alive(otherDaemon) && alive(terminalChild) && spaced.out.includes("left running (in another install's terminals):") && spaced.out.includes(`    ${terminalChild} `),
    spaced.out,
  );
  check("a process with --add-dir <elsewhere> <rv-x>/... runs on", alive(addDir), spaced.out);
  check("rv-x's daemon named through a symlink to rv-x is ended", !alive(linkDaemon), spaced.out);
  check("a process in rv-x's terminal that names nothing and ignores SIGTERM and SIGHUP is SIGKILLed after its host ends", !alive(plainChild), spaced.out);
  const nonAscii = purge(["--yes"], { stateDir: accent });
  check("a non-ASCII state dir's process is found and ended, the dir removed", nonAscii.code === 0 && !alive(accentPid) && !fs.existsSync(accent), nonAscii.out);

  // ---- Refusals ------------------------------------------------------------------
  const refused = (name, stateDir, fragment, { env, args = ["--yes"] } = {}) => {
    const before = fs.existsSync(stateDir);
    const res = purge(args, { stateDir, env });
    check(`refused: ${name}`, res.code === 1 && res.out.includes("refused") && res.out.includes(fragment) && fs.existsSync(stateDir) === before && before, res.out);
  };
  const dryOnly = { args: ["--dry-run"] };
  marker(HOME);
  refused("$HOME itself", HOME, "is $HOME itself", dryOnly);
  refused("an allowed root itself (Application Support)", marker(path.join(HOME, "Library", "Application Support")), "is an allowed root itself", dryOnly);
  refused("an allowed root itself (os.tmpdir())", os.tmpdir(), "is an allowed root itself", dryOnly);
  const plain = path.join(TMP, "plain");
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, "settings.json"), "{}\n");
  refused("a dir whose only marker-like file is settings.json (any app's)", plain, "holds none of");
  const lone = path.join(TMP, "lone");
  fs.mkdirSync(path.join(lone, "transcripts"), { recursive: true });
  refused("a dir with only a transcripts/ dir (any app's)", lone, "holds none of");
  const gitty = marker(path.join(TMP, "gitty"));
  const review = path.join(gitty, "pr-reviews", "checkouts", "review_1");
  fs.mkdirSync(review, { recursive: true });
  fs.writeFileSync(path.join(review, ".git"), "gitdir: /nowhere\n");
  refused("a dir with .git four levels down (an old review checkout)", gitty, "git worktree remove");
  const outer = marker(path.join(TMP, "outer"));
  marker(path.join(outer, "inner"));
  fs.writeFileSync(path.join(outer, "inner", "server.lock"), "{}\n");
  refused("a dir holding another state dir's server.lock", outer, "holds another server's state dir");
  const outer2 = marker(path.join(TMP, "outer2"));
  for (const sub of ["ptyhost", "transcripts"]) fs.mkdirSync(path.join(outer2, "inner", sub), { recursive: true });
  refused("a dir holding a stopped server's state dir (ptyhost/ and transcripts/, no lock)", outer2, "holds another server's state dir");
  const host2 = marker(path.join(TMP, "host2"));
  const nestedPlist = writePlist(NESTED_LABEL, { program: "/opt/elsewhere/server.js", workdir: "/opt/elsewhere", stateDir: path.join(host2, "inner") });
  refused("a dir a LaunchAgent keeps its state inside", host2, "keeps its state dir inside");
  fs.rmSync(nestedPlist);
  const link = path.join(TMP, "link");
  fs.symlinkSync(abcd, link);
  refused("a symlink", link, "is a symlink");
  refused("--yes without a TTY outside probe mode", abcd, "--yes needs a terminal", { env: purgeEnv({ SCRIPTORIUM_MODE: undefined }) });
  // Run from one of rv-abcd's terminal hosts (a daemon whose socket is its), and
  // from a wrapper that merely names the dir (`time purge.sh --state-dir DIR`).
  assertProbeTarget(abcd);
  const hostEnv = { env: purgeEnv({ PURGE_SH: PURGE, PURGE_TARGET: abcd }), encoding: "utf8", input: "", timeout: 120_000 };
  const host = spawnSync(process.execPath, [HOST_PTYHOST, "--id", "t_host", "--sock", path.join(abcd, "ptyhost", "host.sock")], hostEnv);
  check("refused: purge run inside one of the install's terminals", host.status === 1 && String(host.stdout).includes("inside one of this install's terminals") && fs.existsSync(abcd), String(host.stdout));
  const wrapper = spawnSync(process.execPath, [HOST_PTYHOST, "--state-dir", abcd], hostEnv);
  check("a wrapper naming the dir is not a terminal: the dry run goes ahead", wrapper.status === 0 && String(wrapper.stdout).includes("Dry run: nothing was changed."), String(wrapper.stdout));
  check("the refusals left rv-abcd's process alone", alive(abcdPid));

  // ---- The exported guard: legacy .logs and an ancestor of the checkout --------
  // The fake checkout sits outside every allowed root, as a real one does (the
  // temp root stand-in is a dir beside it), so --include-legacy is what admits it.
  const fakeCheckout = path.join(TMP, "checkout");
  const legacy = marker(path.join(fakeCheckout, ".logs"));
  const notRoot = path.join(TMP, "not-a-root");
  fs.mkdirSync(notRoot);
  const guard = (stateDir, includeLegacy = false, checkout = fakeCheckout, tmpdir = notRoot) =>
    stateDirRefusal({ stateDir, checkout, home: HOME, tmpdir, includeLegacy });
  check("guard: the legacy dir is outside every allowed root here", String(guard(path.join(fakeCheckout, "elsewhere"))).includes("does not exist") && String(guard(marker(path.join(fakeCheckout, "other")))).includes("is not inside"));
  check("guard: the legacy .logs is refused without --include-legacy", String(guard(legacy)).includes("legacy .logs"), String(guard(legacy)));
  check("guard: --include-legacy admits the legacy .logs", guard(legacy, true) === null, String(guard(legacy, true)));
  const parent = marker(path.join(TMP, "co-parent"));
  check("guard: an ancestor of the checkout is refused", String(guard(parent, false, path.join(parent, "co"), os.tmpdir())).includes("holds this checkout"));
} finally {
  if (holderPid && alive(holderPid)) process.kill(holderPid, "SIGKILL");
  try {
    await harness?.shutdown();
  } catch {
    /* the purge removed its state dir; the exit reaper sweeps the rest */
  }
}
const agentLabelsAfter = Object.keys(Object.fromEntries(JSON.parse(serverAgentPids())));
check("the pids of every server.js LaunchAgent are unchanged around each purge run", agentChanges.length === 0, agentChanges.join("; "));
check("the real ~/.cursor/hooks.json and ~/Library/LaunchAgents plists are byte-identical", realFilesDigest() === realBefore);
check("every server.js LaunchAgent running at the start still runs", agentLabelsBefore.every((label) => agentLabelsAfter.includes(label)), `${agentLabelsBefore} -> ${agentLabelsAfter}`);
finish("probe-purge");
