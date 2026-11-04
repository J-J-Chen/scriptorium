// Unit probe for phase 1 increment 1.4: where a boot keeps its state
// (config.js resolveDefaultStateDir, parseLockWaitMs, stateDirLogLine) and the
// instance lock (instance-lock.js). No server boot: the resolution matrix runs
// on seams, and the lock runs on a temp dir against real holder processes (a
// `sleep`, and node children whose argv names a server.js), so the real `ps`
// reads (on Linux, /proc for a lock that records start ticks) are what decide
// live or stale. In probe-unit.sh, so `npm test` runs it.
// The e2e half (a real server.js holding, refusing and releasing it) is
// probe-harness-lifecycle's survivor case.
import { execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_LOCK_WAIT_MS, parseLockWaitMs, resolveDefaultStateDir, stateDirLogLine } from "../config.js";
import {
  INSTANCE_LOCK_REFUSED,
  acquireInstanceLock,
  holderState,
  markInstanceLockReleasing,
  procStart,
  releaseInstanceLock,
  removeStaleLock,
} from "../instance-lock.js";
import { check, finish, probeDeathCause, sleep, tmpDir } from "./probe-lib.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCK_MODULE = path.join(ROOT_DIR, "instance-lock.js");
const CHILD_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || "/tmp" };

// --- resolution: a seam-built filesystem ----------------------------------
// `tree` maps a dir to its entry names; `files` is the set of regular files.
function resolveIn({ rootDir = "/w/app", platform = "darwin", home = "/Users/fiona", env = {}, tree = {}, files = [] } = {}) {
  return resolveDefaultStateDir({
    rootDir,
    platform,
    home,
    env,
    readdir: (dir) => {
      if (!(dir in tree)) throw Object.assign(new Error(`ENOENT ${dir}`), { code: "ENOENT" });
      return tree[dir];
    },
    isFile: (file) => files.includes(file),
  });
}

function resolutionMatrix() {
  const darwinDefault = "/Users/fiona/Library/Application Support/scriptorium";
  const fresh = resolveIn();
  check("fresh clone on macOS: ~/Library/Application Support/scriptorium (default)",
    fresh.dir === darwinDefault && fresh.reason === "default", JSON.stringify(fresh));
  for (const marker of ["workspaces.json", "terminals.json", "ptyhost", "transcripts", "server.lock"]) {
    const got = resolveIn({ tree: { "/w/app/.logs": ["launchd.out.log", marker] } });
    check(`legacy marker ${marker} alone keeps <root>/.logs (legacy-state)`,
      got.dir === "/w/app/.logs" && got.reason === "legacy-state", JSON.stringify(got));
  }
  for (const quarantined of ["workspaces.json.corrupt-1761600000000", "terminals.json.bad-1"]) {
    const got = resolveIn({ tree: { "/w/app/.logs": [quarantined] } });
    check(`a quarantined copy alone (${quarantined}) counts`, got.reason === "legacy-state", JSON.stringify(got));
  }
  const logsOnly = resolveIn({ tree: { "/w/app/.logs": ["launchd.out.log", "report-viewer.pid", "claude-logins"] } });
  check("a .logs holding only logs and pid files is not state: the new default",
    logsOnly.dir === darwinDefault && logsOnly.reason === "default", JSON.stringify(logsOnly));
  const lookalike = resolveIn({ tree: { "/w/app/.logs": ["old-workspaces.json", "ptyhost.log", "transcripts.txt"] } });
  check("look-alike names (old-workspaces.json, ptyhost.log, transcripts.txt) are not markers",
    lookalike.reason === "default", JSON.stringify(lookalike));
  const worktree = resolveIn({ files: ["/w/app/.git"] });
  check("a linked worktree (.git is a file) keeps <root>/.logs (worktree)",
    worktree.dir === "/w/app/.logs" && worktree.reason === "worktree", JSON.stringify(worktree));
  const gitDir = resolveIn({ tree: { "/w/app/.git": ["HEAD"] } });
  check("a main checkout (.git is a dir) with no state: the new default", gitDir.reason === "default");
  const both = resolveIn({ tree: { "/w/app/.logs": ["workspaces.json"] }, files: ["/w/app/.git"] });
  check("legacy state wins over the worktree arm (same dir, reason legacy-state)",
    both.dir === "/w/app/.logs" && both.reason === "legacy-state");
  const spaced = resolveIn({ rootDir: "/Users/fiona/My Repo", tree: { "/Users/fiona/My Repo/.logs": ["transcripts"] } });
  check("a root with a space keeps its spaced .logs", spaced.dir === "/Users/fiona/My Repo/.logs", spaced.dir);
  const linux = resolveIn({ platform: "linux", home: "/home/fiona" });
  check("Linux, no XDG_STATE_HOME: ~/.local/state/scriptorium",
    linux.dir === "/home/fiona/.local/state/scriptorium" && linux.reason === "default", linux.dir);
  const xdg = resolveIn({ platform: "linux", home: "/home/fiona", env: { XDG_STATE_HOME: "/data/fiona state" } });
  check("Linux, XDG_STATE_HOME set (spaced): $XDG_STATE_HOME/scriptorium", xdg.dir === "/data/fiona state/scriptorium", xdg.dir);
  const relXdg = resolveIn({ platform: "linux", home: "/home/fiona", env: { XDG_STATE_HOME: "rel/state" } });
  check("Linux, a relative XDG_STATE_HOME is ignored (XDG spec)", relXdg.dir === "/home/fiona/.local/state/scriptorium", relXdg.dir);
  const darwinXdg = resolveIn({ env: { XDG_STATE_HOME: "/data/x" } });
  check("macOS ignores XDG_STATE_HOME", darwinXdg.dir === darwinDefault, darwinXdg.dir);

  // The real seams config.js passes, on a temp tree.
  const tmp = tmpDir("state-res");
  try {
    const real = (rootDir) =>
      resolveDefaultStateDir({
        rootDir,
        platform: "linux",
        home: tmp,
        env: {},
        readdir: (dir) => fsSync.readdirSync(dir),
        isFile: (file) => fsSync.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
      });
    const clone = path.join(tmp, "clone");
    fsSync.mkdirSync(path.join(clone, ".git"), { recursive: true });
    check("real fs: a clone with no .logs gets the default", real(clone).reason === "default");
    fsSync.mkdirSync(path.join(clone, ".logs", "ptyhost"), { recursive: true });
    check("real fs: a .logs/ptyhost dir makes it legacy-state", real(clone).reason === "legacy-state");
    const wt = path.join(tmp, "wt");
    fsSync.mkdirSync(wt);
    fsSync.writeFileSync(path.join(wt, ".git"), "gitdir: /elsewhere\n");
    check("real fs: a .git file makes it a worktree", real(wt).reason === "worktree" && real(wt).dir === path.join(wt, ".logs"));
  } finally {
    fsSync.rmSync(tmp, { recursive: true, force: true });
  }

  check("parseLockWaitMs: unset or blank keeps the default",
    parseLockWaitMs(undefined) === DEFAULT_LOCK_WAIT_MS && parseLockWaitMs("") === DEFAULT_LOCK_WAIT_MS &&
      DEFAULT_LOCK_WAIT_MS === 15000);
  check("parseLockWaitMs: whole ms (0 and padded) are taken",
    parseLockWaitMs("0") === 0 && parseLockWaitMs(" 250 ") === 250);
  check("parseLockWaitMs: negative, fractional or junk keeps the default",
    ["-1", "1.5", "abc", "1e3"].every((v) => parseLockWaitMs(v) === DEFAULT_LOCK_WAIT_MS));
  check("stateDirLogLine names the dir, the reason and the env files present",
    stateDirLogLine({ dir: "/s/App Support/x", reason: "env", envFiles: ["/r/.env.local", "/r/.env"], exists: (f) => f === "/r/.env.local" }) ===
      "[boot] state dir=/s/App Support/x (env) env files=/r/.env.local");
  check("stateDirLogLine: no env file present reads none",
    stateDirLogLine({ dir: "/s", reason: "default", envFiles: ["/r/.env.local"], exists: () => false }) ===
      "[boot] state dir=/s (default) env files=none");
}

// --- the lock: real processes ----------------------------------------------
function lstartIso(pid) {
  const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" },
  }).trim();
  return new Date(Date.parse(`${out} UTC`)).toISOString();
}

const readLock = (dir) => JSON.parse(fsSync.readFileSync(path.join(dir, "server.lock"), "utf8"));
const writeLock = (dir, holder) => fsSync.writeFileSync(path.join(dir, "server.lock"), `${JSON.stringify(holder)}\n`);

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once("exit", resolve));
}

// A node child whose argv names `<base>/server.js` (what the stale check looks
// for), running `code` as an ES module.
function nodeHolder(base, code) {
  return spawn(process.execPath, ["--input-type=module", "-e", code, path.join(base, "server.js")], {
    env: CHILD_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitForFile(file, timeoutMs = 5000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (fsSync.existsSync(file)) return true;
    await sleep(25);
  }
  return false;
}

async function lockCases(base) {
  const info = { port: 4100, root: "/r/app", mode: "dev", bootId: "boot-a" };

  // Fresh: creates a missing (spaced) dir 0700, writes the lock 0600.
  const fresh = path.join(base, "fresh dir", "state");
  const handle = acquireInstanceLock({ dir: fresh, info, waitMs: 0 });
  const lock = readLock(fresh);
  check("fresh: a missing state dir (with a space) is created 0700",
    (fsSync.statSync(fresh).mode & 0o777) === 0o700, (fsSync.statSync(fresh).mode & 0o777).toString(8));
  check("fresh: server.lock is 0600", (fsSync.statSync(path.join(fresh, "server.lock")).mode & 0o777) === 0o600);
  // Where /proc exists (Linux) it also records this pid's start ticks and the
  // kernel's boot id (procCases proves the parse on a fake /proc).
  const hasProc = fsSync.existsSync(`/proc/${process.pid}/stat`);
  const lockKeys = ["bootId", "mode", "pid", "port", "root", "startedAt", ...(hasProc ? ["kernelBootId", "startTicks"] : [])];
  check("fresh: the lock holds {pid, port, root, mode, bootId, startedAt}, plus {startTicks, kernelBootId} where /proc exists",
    lock.pid === process.pid && lock.port === 4100 && lock.root === "/r/app" && lock.mode === "dev" &&
      lock.bootId === "boot-a" && Object.keys(lock).sort().join() === lockKeys.sort().join() &&
      (!hasProc ||
        (/^\d+$/.test(lock.startTicks) && lock.startTicks === procStart(process.pid)?.ticks &&
          lock.kernelBootId === fsSync.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim())),
    JSON.stringify(lock));
  check("fresh: startedAt is this process's ps start time", lock.startedAt === lstartIso(process.pid),
    `${lock.startedAt} vs ${lstartIso(process.pid)}`);
  check("holderState: a lock naming our own pid (not one we hold: a recycled pid's) is stale",
    holderState(lock) === "stale");
  check("release: removes our own lock", releaseInstanceLock(handle) === true && !fsSync.existsSync(path.join(fresh, "server.lock")));
  check("release: a second release is a no-op", releaseInstanceLock(handle) === false);

  // Release only of our own lock.
  const own = path.join(base, "own");
  const mine = acquireInstanceLock({ dir: own, info, waitMs: 0 });
  writeLock(own, { ...readLock(own), pid: 1 });
  check("release: a lock now naming another pid is left alone",
    releaseInstanceLock(mine) === false && fsSync.existsSync(path.join(own, "server.lock")));
  fsSync.rmSync(path.join(own, "server.lock"));
  const mine2 = acquireInstanceLock({ dir: own, info, waitMs: 0 });
  writeLock(own, { ...readLock(own), startedAt: "2020-01-01T00:00:00.000Z" });
  check("release: our pid with another startedAt (a recycled pid's lock) is left alone",
    releaseInstanceLock(mine2) === false && fsSync.existsSync(path.join(own, "server.lock")));
  fsSync.rmSync(path.join(own, "server.lock"));

  // Stale: a dead pid.
  const dead = spawn(process.execPath, ["-e", ""], { env: CHILD_ENV, stdio: "ignore" });
  await exited(dead);
  const deadDir = path.join(base, "dead");
  fsSync.mkdirSync(deadDir);
  writeLock(deadDir, { pid: dead.pid, port: 1, root: "/old", mode: "primary", bootId: "old", startedAt: new Date().toISOString() });
  const took = acquireInstanceLock({ dir: deadDir, info, waitMs: 0 });
  check("stale: a dead pid's lock is replaced", readLock(deadDir).pid === process.pid && readLock(deadDir).bootId === "boot-a");
  releaseInstanceLock(took);

  // Stale: a recycled pid now running something that is not server.js.
  const sleeper = spawn("sleep", ["30"], { env: CHILD_ENV, stdio: "ignore" });
  await sleep(150);
  const recycledDir = path.join(base, "recycled");
  fsSync.mkdirSync(recycledDir);
  writeLock(recycledDir, { pid: sleeper.pid, port: 1, root: "/old", mode: "primary", bootId: "old", startedAt: lstartIso(sleeper.pid) });
  check("stale: holderState reads a live pid whose argv lacks server.js as stale", holderState(readLock(recycledDir)) === "stale");
  const took2 = acquireInstanceLock({ dir: recycledDir, info, waitMs: 0 });
  check("stale: that lock is replaced at once (waitMs 0)", readLock(recycledDir).pid === process.pid);
  releaseInstanceLock(took2);
  sleeper.kill("SIGKILL");

  // A live server.js-argv pid: live with its own start time, stale with another.
  const holder = nodeHolder(base, "setInterval(() => {}, 1e6);");
  await sleep(300);
  const liveDir = path.join(base, "live");
  fsSync.mkdirSync(liveDir);
  const holderLock = { pid: holder.pid, port: 4200, root: "/r/other", mode: "primary", bootId: "boot-h", startedAt: lstartIso(holder.pid) };
  writeLock(liveDir, { ...holderLock, startedAt: new Date(Date.parse(holderLock.startedAt) - 60_000).toISOString() });
  check("stale: a live server.js pid whose start differs from startedAt by 60s (recycled) is stale",
    holderState(readLock(liveDir)) === "stale");
  const took3 = acquireInstanceLock({ dir: liveDir, info, waitMs: 0 });
  check("stale: that lock is replaced", readLock(liveDir).pid === process.pid);
  releaseInstanceLock(took3);
  writeLock(liveDir, { ...holderLock, startedAt: new Date(Date.parse(holderLock.startedAt) + 3000).toISOString() });
  check("live: a start within 5s of startedAt still counts as the holder", holderState(readLock(liveDir)) === "live");
  writeLock(liveDir, holderLock);
  let refusal = null;
  const t0 = Date.now();
  try {
    acquireInstanceLock({ dir: liveDir, info, waitMs: 0 });
  } catch (error) {
    refusal = error;
  }
  const expected =
    `[instance-lock] refused: state dir ${liveDir} is held by pid ${holder.pid} (port 4200, root /r/other, mode primary); ` +
    "stop it or set SCRIPTORIUM_STATE_DIR";
  check("refused: a live holder with waitMs 0 throws INSTANCE_LOCK_REFUSED at once",
    refusal?.code === INSTANCE_LOCK_REFUSED && Date.now() - t0 < 2000, `${refusal?.code} ${Date.now() - t0}ms`);
  check("refused: the message is the one refusal line", refusal?.message === expected, refusal?.message);
  check("refused: probe-lib's probeDeathCause reads the holder's pid from it",
    probeDeathCause(`[boot] x\n${refusal?.message}\n`) === ` — the state dir's instance lock is held by pid ${holder.pid}`);
  check("refused: the holder's lock is untouched", JSON.stringify(readLock(liveDir)) === JSON.stringify(holderLock));
  const markPath = path.join(liveDir, "server.lock.releasing");
  const holderInfo = { port: 4200, root: "/r/other", mode: "primary", bootId: "boot-next" };
  fsSync.writeFileSync(markPath, `${JSON.stringify({ pid: holder.pid, startedAt: "2020-01-01T00:00:00.000Z" })}\n`);
  let unmarked = null;
  const t0m = Date.now();
  try {
    acquireInstanceLock({ dir: liveDir, info: holderInfo, waitMs: 8000 });
  } catch (error) {
    unmarked = error;
  }
  check("releasing: a mark naming another start of that pid (a predecessor's, left behind) is not honored: refused at once",
    unmarked?.code === INSTANCE_LOCK_REFUSED && Date.now() - t0m < 2000, `${unmarked?.code} ${Date.now() - t0m}ms`);
  fsSync.writeFileSync(markPath, `${JSON.stringify({ pid: holder.pid, startedAt: holderLock.startedAt })}\n`);
  const drainLog = [];
  let stuck = null;
  const t0n = Date.now();
  try {
    acquireInstanceLock({ dir: liveDir, info: holderInfo, waitMs: 600, log: { log: (line) => drainLog.push(line) } });
  } catch (error) {
    stuck = error;
  }
  const stuckMs = Date.now() - t0n;
  check("releasing: a draining holder still there past waitMs refuses the restart at the deadline, after one waiting line",
    stuck?.code === INSTANCE_LOCK_REFUSED && stuck.message === expected && stuckMs >= 600 && stuckMs < 3000 &&
      drainLog.length === 1, `${stuck?.message} ${stuckMs}ms ${drainLog.join(" | ")}`);
  holder.kill("SIGKILL");
  await exited(holder);
  const took4 = acquireInstanceLock({ dir: liveDir, info, waitMs: 0 });
  check("after the holder exits: the next acquire takes it", readLock(liveDir).pid === process.pid);
  check("  and clears the dead holder's leftover releasing mark", !fsSync.existsSync(markPath));
  check("markInstanceLockReleasing: marks our own lock with our pid and startedAt",
    markInstanceLockReleasing(took4) === true &&
      JSON.stringify(JSON.parse(fsSync.readFileSync(markPath, "utf8"))) === JSON.stringify({ pid: process.pid, startedAt: readLock(liveDir).startedAt }));
  check("  and a second mark replaces it rather than failing", markInstanceLockReleasing(took4) === true);
  releaseInstanceLock(took4);
  check("release: removes the lock and its releasing mark", !fsSync.existsSync(markPath) && !fsSync.existsSync(path.join(liveDir, "server.lock")));
  check("markInstanceLockReleasing: no handle is a no-op", markInstanceLockReleasing(null) === false);

  // A real holder (instance-lock.js in a server.js-argv child): refused while it
  // runs, waited for once its shutdown marks the lock releasing.
  const waitDir = path.join(base, "wait");
  const ready = path.join(base, "wait-ready");
  const drain = path.join(base, "wait-drain");
  const realHolder = nodeHolder(
    base,
    `import fs from "node:fs";
     const { acquireInstanceLock, markInstanceLockReleasing, releaseInstanceLock } = await import(${JSON.stringify(LOCK_MODULE)});
     const h = acquireInstanceLock({ dir: ${JSON.stringify(waitDir)}, info: { port: 4300, root: "/r/holder", mode: "dev", bootId: "boot-w" }, waitMs: 0 });
     process.on("exit", () => releaseInstanceLock(h));
     fs.writeFileSync(${JSON.stringify(ready)}, "");
     const poll = setInterval(() => {
       if (!fs.existsSync(${JSON.stringify(drain)})) return;
       clearInterval(poll);
       markInstanceLockReleasing(h);
       setTimeout(() => process.exit(0), 1200);
     }, 20);`,
  );
  check("a real holder child takes the lock", await waitForFile(ready));
  let early = null;
  try {
    acquireInstanceLock({ dir: waitDir, info, waitMs: 0 });
  } catch (error) {
    early = error;
  }
  check("its own recorded startedAt reads as live from another process (refused)",
    early?.code === INSTANCE_LOCK_REFUSED && early.message.includes(`pid ${realHolder.pid} (port 4300`), early?.message);
  const sameInfo = { port: 4300, root: "/r/holder", mode: "dev", bootId: "boot-next" };
  let running = null;
  const quiet = [];
  const t0a = Date.now();
  try {
    acquireInstanceLock({ dir: waitDir, info: sameInfo, waitMs: 8000, log: { log: (line) => quiet.push(line) } });
  } catch (error) {
    running = error;
  }
  check("the same instance (root and port) still running is refused at once, whatever waitMs (a second node server.js in the live root)",
    running?.code === INSTANCE_LOCK_REFUSED && Date.now() - t0a < 2000 && quiet.length === 0, `${running?.code} ${Date.now() - t0a}ms`);
  fsSync.writeFileSync(drain, "");
  check("its shutdown marks the lock releasing", await waitForFile(path.join(waitDir, "server.lock.releasing")));
  let other = null;
  const t0b = Date.now();
  try {
    acquireInstanceLock({ dir: waitDir, info, waitMs: 8000 });
  } catch (error) {
    other = error;
  }
  check("another instance (other root and port) is refused at once, even while the holder drains",
    other?.code === INSTANCE_LOCK_REFUSED && Date.now() - t0b < 2000, `${other?.code} ${Date.now() - t0b}ms`);
  const logged = [];
  const t1 = Date.now();
  const took5 = acquireInstanceLock({ dir: waitDir, info: sameInfo, waitMs: 8000, log: { log: (line) => logged.push(line) } });
  const waited = Date.now() - t1;
  check("the same instance booting during the drain (a restart) waits, and gets the lock once the holder exits",
    readLock(waitDir).pid === process.pid && waited > 200 && waited < 8000, `${waited}ms`);
  check("  and says once what it waited for",
    logged.length === 1 && logged[0].startsWith(`[instance-lock] waiting up to 8000ms for pid ${realHolder.pid} (port 4300`), logged.join(" | "));
  check("  and the holder's release took its releasing mark with it", !fsSync.existsSync(path.join(waitDir, "server.lock.releasing")));
  releaseInstanceLock(took5);
  await exited(realHolder);

  // An unparseable lock: an old one is a dead writer's, a young one a writer
  // still filling it (waited for, then replaced).
  const tornDir = path.join(base, "torn");
  fsSync.mkdirSync(tornDir);
  fsSync.writeFileSync(path.join(tornDir, "server.lock"), "");
  const past = new Date(Date.now() - 60_000);
  fsSync.utimesSync(path.join(tornDir, "server.lock"), past, past);
  const t2 = Date.now();
  const took6 = acquireInstanceLock({ dir: tornDir, info, waitMs: 0 });
  check("an old empty lock (a writer that died) is replaced at once", readLock(tornDir).pid === process.pid && Date.now() - t2 < 1000);
  releaseInstanceLock(took6);
  fsSync.writeFileSync(path.join(tornDir, "server.lock"), "{\"pi");
  const t3 = Date.now();
  const took7 = acquireInstanceLock({ dir: tornDir, info, waitMs: 0 });
  const tornWait = Date.now() - t3;
  check("a young torn lock is given the write grace, then replaced",
    readLock(tornDir).pid === process.pid && tornWait >= 1500 && tornWait < 5000, `${tornWait}ms`);
  releaseInstanceLock(took7);

  // A dangling symlink: an error at once, never a busy loop on EEXIST + ENOENT.
  const linkDir = path.join(base, "link");
  fsSync.mkdirSync(linkDir);
  fsSync.symlinkSync(path.join(linkDir, "gone"), path.join(linkDir, "server.lock"));
  let dangling = null;
  const t4 = Date.now();
  try {
    acquireInstanceLock({ dir: linkDir, info, waitMs: 0 });
  } catch (error) {
    dangling = error;
  }
  check("a dangling server.lock symlink throws at once (not a refusal, not a spin), and is left",
    dangling && dangling.code !== INSTANCE_LOCK_REFUSED && Date.now() - t4 < 1000 &&
      fsSync.lstatSync(path.join(linkDir, "server.lock")).isSymbolicLink(), `${dangling?.message} ${Date.now() - t4}ms`);

  // Not a file: a real error, never a refusal or a takeover.
  const oddDir = path.join(base, "odd");
  fsSync.mkdirSync(path.join(oddDir, "server.lock"), { recursive: true });
  let odd = null;
  try {
    acquireInstanceLock({ dir: oddDir, info, waitMs: 0 });
  } catch (error) {
    odd = error;
  }
  check("a server.lock that is a directory throws (not a refusal), and is left",
    odd && odd.code !== INSTANCE_LOCK_REFUSED && fsSync.statSync(path.join(oddDir, "server.lock")).isDirectory(), odd?.message);
}

// A ps that rejects its options (BusyBox's exits 1) cannot say a live pid is
// gone: the holder is kept. A dead pid is still stale.
async function psRefusalCases(base) {
  const fakeBin = path.join(base, "fakebin");
  fsSync.mkdirSync(fakeBin, { recursive: true });
  fsSync.writeFileSync(path.join(fakeBin, "ps"), "#!/bin/sh\necho \"ps: invalid option -- 'p'\" >&2\nexit 1\n", { mode: 0o755 });
  const holder = nodeHolder(base, "setInterval(() => {}, 1e6);");
  await sleep(300);
  const lock = { pid: holder.pid, port: 1, root: "/r/x", mode: "dev", bootId: "b", startedAt: lstartIso(holder.pid) };
  const savedPath = process.env.PATH;
  let refusing;
  let dead;
  try {
    process.env.PATH = `${fakeBin}:${savedPath}`;
    refusing = holderState(lock);
    holder.kill("SIGKILL");
    await exited(holder);
    dead = holderState(lock);
  } finally {
    process.env.PATH = savedPath;
  }
  check("a ps that rejects -p keeps a live holder (cannot tell: never two servers)", refusing === "live", refusing);
  check("  and still reads a dead pid as stale", dead === "stale", dead);
}

// Linux: the kernel's start ticks and boot id, read from a fake /proc for a
// live server.js-argv pid. A wall-clock step moves ps lstart, never these.
async function procCases(base) {
  const procRoot = path.join(base, "proc");
  const holder = nodeHolder(base, "setInterval(() => {}, 1e6);");
  await sleep(300);
  const writeProc = (pid, { ticks, cmdline }) => {
    fsSync.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
    // comm with a space and a paren: field 22 is read after the last ")".
    const rest = ["S", ...Array.from({ length: 18 }, (_, i) => String(i + 1)), String(ticks), "999"].join(" ");
    fsSync.writeFileSync(path.join(procRoot, String(pid), "stat"), `${pid} (node (x) y) ${rest}\n`);
    fsSync.writeFileSync(path.join(procRoot, String(pid), "cmdline"), cmdline.join("\0") + "\0");
  };
  fsSync.mkdirSync(path.join(procRoot, "sys", "kernel", "random"), { recursive: true });
  fsSync.writeFileSync(path.join(procRoot, "sys", "kernel", "random", "boot_id"), "boot-1111\n");
  writeProc(holder.pid, { ticks: 4242, cmdline: ["node", "-e", "x", "/r/app/server.js"] });
  check("procStart reads field 22 after the last ')' and the boot id",
    JSON.stringify(procStart(holder.pid, { procRoot })) === JSON.stringify({ ticks: "4242", kernelBootId: "boot-1111" }),
    JSON.stringify(procStart(holder.pid, { procRoot })));
  const stepped = { pid: holder.pid, port: 1, root: "/r/x", mode: "dev", bootId: "b",
    startedAt: new Date(Date.parse(lstartIso(holder.pid)) - 60_000).toISOString(), startTicks: "4242", kernelBootId: "boot-1111" };
  check("Linux: same start ticks and boot id stay live though lstart moved 60s (a clock step)",
    holderState(stepped, { procRoot }) === "live");
  check("Linux: other start ticks (a recycled pid) are stale", holderState({ ...stepped, startTicks: "4243" }, { procRoot }) === "stale");
  check("Linux: another kernel boot id (the machine rebooted) is stale",
    holderState({ ...stepped, kernelBootId: "boot-0000" }, { procRoot }) === "stale");
  writeProc(holder.pid, { ticks: 4242, cmdline: ["sleep", "30"] });
  check("Linux: a cmdline without server.js is stale", holderState(stepped, { procRoot }) === "stale");
  writeProc(process.pid, { ticks: 777, cmdline: ["node", "probe"] });
  const dir = path.join(base, "procdir");
  const handle = acquireInstanceLock({ dir, info: { port: 1, root: "/r/p" }, waitMs: 0, procRoot });
  const lock = readLock(dir);
  check("Linux: the lock records startTicks and kernelBootId", lock.startTicks === "777" && lock.kernelBootId === "boot-1111",
    JSON.stringify(lock));
  releaseInstanceLock(handle);
  // A missing procRoot is macOS's no /proc, on any host (Linux has a real one).
  const plain = acquireInstanceLock({ dir, info: { port: 1, root: "/r/p" }, waitMs: 0, procRoot: path.join(base, "no-proc") });
  check("macOS (no /proc): the lock has only the six keys", !("startTicks" in readLock(dir)) && Object.keys(readLock(dir)).length === 6);
  releaseInstanceLock(plain);
  holder.kill("SIGKILL");
  await exited(holder);
}

// Boots racing for one state dir: exactly one wins, whether the dir holds no
// lock or a stale one (each racer is another instance, so the rest refuse).
async function raceCases(base) {
  for (const start of ["none", "stale"]) {
    const dir = path.join(base, `race-${start}`);
    fsSync.mkdirSync(dir, { recursive: true });
    if (start === "stale") {
      const dead = spawn(process.execPath, ["-e", ""], { env: CHILD_ENV, stdio: "ignore" });
      await exited(dead);
      writeLock(dir, { pid: dead.pid, port: 1, root: "/old", mode: "primary", bootId: "old", startedAt: new Date().toISOString() });
    }
    const go = path.join(dir, "go");
    const racers = Array.from({ length: 6 }, (_, i) =>
      nodeHolder(
        base,
        `import fs from "node:fs";
         const { acquireInstanceLock } = await import(${JSON.stringify(LOCK_MODULE)});
         while (!fs.existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 2));
         let out = "got";
         try { acquireInstanceLock({ dir: ${JSON.stringify(dir)}, info: { port: ${5000 + i}, root: "/r/race-${i}" }, waitMs: 0 }); }
         catch (error) { out = error.code === ${JSON.stringify(INSTANCE_LOCK_REFUSED)} ? "refused" : "error " + error.message; }
         process.stdout.write(out + "\\n");
         setTimeout(() => process.exit(0), 1500);`,
      ));
    const outputs = racers.map((child) => {
      let text = "";
      child.stdout.on("data", (chunk) => (text += chunk));
      return () => text.trim();
    });
    await sleep(800);
    fsSync.writeFileSync(go, "");
    await Promise.all(racers.map(exited));
    const results = outputs.map((read) => read());
    check(`race (${start} lock): exactly one of six simultaneous boots gets it, the rest are refused`,
      results.filter((r) => r === "got").length === 1 && results.filter((r) => r === "refused").length === 5,
      results.join(","));
    check(`race (${start} lock): no takeover guard or temp file is left behind`,
      fsSync.readdirSync(dir).filter((name) => name.startsWith("server.lock.")).length === 0, fsSync.readdirSync(dir).join(","));
  }
}

// The stale removal re-checks identity under its guard: a lock replaced (new
// inode) or rewritten in place (same inode, new text) since it was judged stale
// is another boot's fresh lock and stays. The guard holds its boot's record and
// is cleared only when that boot is dead (or, unreadable, old by either clock
// direction), never for age alone: a stalled live holder keeps it, and a boot
// that meets it treats that holder as the lock's.
async function staleRemoval(base) {
  const dir = path.join(base, "removal");
  fsSync.mkdirSync(dir);
  const lockPath = path.join(dir, "server.lock");
  const guard = path.join(dir, "server.lock.takeover");
  const pidNow = () => {
    try {
      return readLock(dir).pid;
    } catch {
      return null; // removed
    }
  };
  const judge = () => {
    const stat = fsSync.lstatSync(lockPath);
    return { raw: fsSync.readFileSync(lockPath, "utf8"), dev: stat.dev, ino: stat.ino };
  };
  const setAge = (file, ms) => {
    const at = new Date(Date.now() - ms);
    fsSync.utimesSync(file, at, at);
  };
  writeLock(dir, { pid: 11, startedAt: "a" });
  check("removeStaleLock: the lock judged stale, unchanged, is removed",
    removeStaleLock(lockPath, judge()) === null && !fsSync.existsSync(lockPath));
  check("removeStaleLock: and its own guard is gone after", !fsSync.existsSync(guard));
  writeLock(dir, { pid: 12, startedAt: "b" });
  const seen = judge();
  fsSync.rmSync(lockPath);
  writeLock(dir, { pid: 13, startedAt: "c" });
  removeStaleLock(lockPath, seen);
  check("removeStaleLock: a lock replaced since (another boot's fresh one) stays", pidNow() === 13);
  const seen2 = judge();
  fsSync.writeFileSync(lockPath, `${JSON.stringify({ pid: 14, startedAt: "d" })}\n`);
  removeStaleLock(lockPath, seen2);
  check("removeStaleLock: one rewritten in place (same inode, new text) stays", pidNow() === 14);

  // A guard a live boot holds: busy, whatever its age.
  const holder = nodeHolder(base, "setInterval(() => {}, 1e6);");
  await sleep(300);
  const guardHolder = { pid: holder.pid, port: 4600, root: "/r/guard", mode: "dev", bootId: "boot-g", startedAt: lstartIso(holder.pid) };
  fsSync.writeFileSync(guard, `${JSON.stringify(guardHolder)}\n`);
  const busy = removeStaleLock(lockPath, judge());
  check("removeStaleLock: a guard a live boot holds is busy, naming that boot", busy?.holder?.pid === holder.pid, JSON.stringify(busy));
  check("  and nothing is removed", pidNow() === 14 && fsSync.existsSync(guard));
  setAge(guard, 60_000);
  check("removeStaleLock: that live holder's guard stays busy however old (a stall is not a death)",
    removeStaleLock(lockPath, judge())?.holder?.pid === holder.pid && fsSync.existsSync(guard) && pidNow() === 14);

  // acquire meeting a live guard over a stale lock: that boot is the holder.
  const dead = spawn(process.execPath, ["-e", ""], { env: CHILD_ENV, stdio: "ignore" });
  await exited(dead);
  writeLock(dir, { pid: dead.pid, port: 1, root: "/old", mode: "primary", bootId: "old", startedAt: new Date().toISOString() });
  let refused = null;
  const t0 = Date.now();
  try {
    acquireInstanceLock({ dir, info: { port: 4100, root: "/r/app" }, waitMs: 8000 });
  } catch (error) {
    refused = error;
  }
  check("acquire: a stale lock under another instance's live guard is refused at once, naming the guard's boot",
    refused?.code === INSTANCE_LOCK_REFUSED && refused.message.includes(`pid ${holder.pid} (port 4600, root /r/guard`) &&
      Date.now() - t0 < 2000, `${refused?.message} ${Date.now() - t0}ms`);
  const logged = [];
  let late = null;
  const t1 = Date.now();
  try {
    acquireInstanceLock({ dir, info: { port: 4600, root: "/r/guard" }, waitMs: 8000, log: { log: (line) => logged.push(line) } });
  } catch (error) {
    late = error;
  }
  const waited = Date.now() - t1;
  check("acquire: the same instance's live guard (a boot, not a drain) is refused at once too, naming it",
    late?.code === INSTANCE_LOCK_REFUSED && waited < 2000 && logged.length === 0 &&
      late.message.includes(`pid ${holder.pid}`), `${late?.message} ${waited}ms ${logged.join(" | ")}`);
  check("  and the guard and the stale lock are untouched", fsSync.existsSync(guard) && pidNow() === dead.pid);
  holder.kill("SIGKILL");
  await exited(holder);

  // Dead and unreadable guards.
  writeLock(dir, { pid: 14, startedAt: "d" });
  fsSync.writeFileSync(guard, `${JSON.stringify({ ...guardHolder, pid: dead.pid })}\n`);
  check("removeStaleLock: a guard whose boot is dead is cleared (however young) for the next pass",
    removeStaleLock(lockPath, judge()) === null && !fsSync.existsSync(guard) && pidNow() === 14);
  fsSync.writeFileSync(guard, "");
  check("removeStaleLock: a young unreadable guard (still being written) is busy with no holder",
    removeStaleLock(lockPath, judge())?.holder === null && fsSync.existsSync(guard) && pidNow() === 14);
  setAge(guard, 60_000);
  check("removeStaleLock: an old unreadable guard is cleared",
    removeStaleLock(lockPath, judge()) === null && !fsSync.existsSync(guard) && pidNow() === 14);
  fsSync.writeFileSync(guard, "");
  setAge(guard, -3_600_000);
  check("removeStaleLock: an unreadable guard dated an hour ahead (a clock set back) is cleared, not waited on",
    removeStaleLock(lockPath, judge()) === null && !fsSync.existsSync(guard) && pidNow() === 14);

  // The whole acquire past a future-dated orphan guard and a stale lock.
  writeLock(dir, { pid: dead.pid, port: 1, root: "/old", mode: "primary", bootId: "old", startedAt: new Date().toISOString() });
  fsSync.writeFileSync(guard, "");
  setAge(guard, -3_600_000);
  const t2 = Date.now();
  const took = acquireInstanceLock({ dir, info: { port: 4100, root: "/r/app" }, waitMs: 0 });
  check("acquire: a future-dated orphan guard over a stale lock is cleared and the lock taken at once",
    pidNow() === process.pid && !fsSync.existsSync(guard) && Date.now() - t2 < 1000, `${Date.now() - t2}ms`);
  releaseInstanceLock(took);
  fsSync.writeFileSync(lockPath, "");
  setAge(lockPath, -3_600_000);
  const t3 = Date.now();
  const took2 = acquireInstanceLock({ dir, info: { port: 4100, root: "/r/app" }, waitMs: 0 });
  check("acquire: an unreadable lock dated an hour ahead is replaced at once",
    pidNow() === process.pid && Date.now() - t3 < 1000, `${Date.now() - t3}ms`);
  releaseInstanceLock(took2);
}

// server.js takes the lock before any store loads and exits 1 on a refusal;
// the drained shutdown releases it after the final flush.
function serverWiring() {
  const source = fsSync.readFileSync(path.join(ROOT_DIR, "server.js"), "utf8");
  const importCheck = source.indexOf('if (process.argv[2] === "--import-check") process.exit(0);');
  const acquire = source.indexOf("acquireInstanceLock({");
  const firstStore = source.search(/\bcreate\w*Store\(/);
  const catchBlock = source.slice(acquire, source.indexOf("process.on(\"exit\"", acquire));
  check("server.js: the lock is taken after the import check and before the first store loads",
    importCheck > 0 && acquire > importCheck && firstStore > acquire, `${importCheck} < ${acquire} < ${firstStore}`);
  check("server.js: a refusal writes its line and exits 1 before anything else runs",
    /INSTANCE_LOCK_REFUSED/.test(catchBlock) && /process\.exit\(1\)/.test(catchBlock));
  const shutdownFn = source.slice(source.indexOf("function shutdown(signal"), source.indexOf("function flushStoresForExit()"));
  check("server.js: shutdown() marks the lock releasing once, before any drain (and before the test hold)",
    shutdownFn.indexOf("if (shuttingDown) return;") >= 0 &&
      shutdownFn.indexOf("markInstanceLockReleasing(instanceLock)") > shutdownFn.indexOf("if (shuttingDown) return;") &&
      shutdownFn.indexOf("markInstanceLockReleasing(instanceLock)") < shutdownFn.indexOf("SHUTDOWN_TEST_HOLD_MS"));
  const exitStart = source.indexOf("const exit = (via) =>");
  const exitEnd = source.indexOf("process.exit(", exitStart);
  const exitFn = exitStart >= 0 && exitEnd > exitStart ? source.slice(exitStart, exitEnd) : "";
  check("server.js: shutdown's exit releases the lock after flushStoresForExit, before process.exit",
    exitFn.indexOf("flushStoresForExit()") >= 0 && exitFn.indexOf("releaseInstanceLock(instanceLock)") > exitFn.indexOf("flushStoresForExit()"));
}

async function main() {
  resolutionMatrix();
  const base = tmpDir("state-dir", { reap: true });
  try {
    await lockCases(base);
    await psRefusalCases(base);
    await procCases(base);
    await raceCases(base);
    await staleRemoval(base);
    serverWiring();
  } finally {
    fsSync.rmSync(base, { recursive: true, force: true });
  }
  finish("state-dir");
}

await main();
