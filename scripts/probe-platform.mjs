// Unit probe for the platform adapter (platform.js, platform-darwin.js,
// platform-linux.js; phase 3 increment 3.2): every ps and lsof spawn runs with
// LC_TIME=C and LC_NUMERIC=C, no LC_ALL, and a UTF-8 LC_CTYPE (kept, carried
// from LC_ALL, LANG's, or fallbackLocale()) while another tool's env is
// untouched, and a real ps/lsof (/proc on linux) reads a non-ASCII argv, cwd and
// open file back raw with lstart and pcpu parsing; commands resolve through
// caps.static (a name with a slash never does); a sync method reaches the
// injected execFileSync and answers a string, never a promise; the caller's
// timeout and maxBuffer pass through; the tty set and the orphan rule; the lsof
// parser and the /proc readers; the sqlite backend choice, the CLI argv and a
// real node:sqlite query in sqlite3's shapes; notify on both halves, the env
// seams (NOTIF_OS=0, _OS_LOG, _OS_FORCE) on linux's notify-send, and the
// store's failure-card exemption and darwin-only os-degraded card; openApp's
// request-time app re-stat, openUrl's `killed` (its timeout or a signal), inhibitSleep, the tab steer, spawnCounts,
// defaultPlatform and fallbackLocale; probe-lib's requireNeeds.
// Pure but for a few real spawns: fake execFile/execFileSync/spawn, fake caps
// and a temp /proc fixture (removed at the end); no server. Real: one node child
// with a non-ASCII argv/cwd for the ps/lsof round trip (killed in finally), the
// ps/lsof reads of it, node children importing notification-os.js under the
// seam env (it reads its env at import), and one for requireNeeds' exit.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createNotificationStore } from "../notification-store.js";
import { createPlatform, defaultPlatform, isNoTty, parseLsofNames, useDefaultPlatform } from "../platform.js";
import { check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const same = (actual, expected) => {
  try {
    assert.deepStrictEqual(actual, expected);
    return true;
  } catch {
    return false;
  }
};
const thenable = (value) => value != null && typeof value.then === "function";
const isSyncString = (value) => typeof value === "string" && !thenable(value);
const show = (value) => JSON.stringify(value);

// --- defaultPlatform: first, before anything installs one ---------------------
const fallback = defaultPlatform();
check("defaultPlatform() before an install is a caps-less fallback (bare names, the sqlite3 CLI)",
  fallback.resolveCommand("ps") === "ps" && fallback.sqliteBackend() === "cli"
    && fallback.name === (process.platform === "darwin" ? "darwin" : "linux"),
  show({ ps: fallback.resolveCommand("ps"), sqlite: fallback.sqliteBackend(), name: fallback.name }));
check("the fallback is built once", defaultPlatform() === fallback);

// A fake caps: each named tool at /fx/bin/<name>, `apps` installed, the
// notifier facility available unless `notifier: false`.
const FX_BIN = "/fx/bin";
function fakeCaps({ platform = "darwin", tools = [], apps = [], notifier = true } = {}) {
  const table = Object.fromEntries(tools.map((name) => [name, { path: `${FX_BIN}/${name}`, source: "known", reason: "" }]));
  const appTable = Object.fromEntries(apps.map((name) => [name, { path: `/Applications/${name}.app` }]));
  return {
    static: Object.freeze({
      platform, tools: table, apps: appTable, missing: [],
      facilities: { notifier: { available: notifier, via: notifier ? "fixture" : "none" } },
    }),
    has: (key) => Boolean(key.startsWith("app:") ? appTable[key.slice(4)] : table[key]?.path),
  };
}

// A fake child_process: records every call; `reply(cmd, args)` answers
// {stdout, stderr, error} (the sync form returns stdout or throws error, the
// callback form calls back on a later turn, as execFile does).
function fakeExec(reply = () => ({})) {
  const calls = [];
  const child = { fixture: "child" };
  return {
    calls,
    child,
    execFile(cmd, args, opts, callback) {
      calls.push({ kind: "execFile", cmd, args, opts });
      const { stdout = "", stderr = "", error = null } = reply(cmd, args) || {};
      if (callback) setImmediate(() => callback(error, stdout, stderr));
      return child;
    },
    execFileSync(cmd, args, opts) {
      calls.push({ kind: "execFileSync", cmd, args, opts });
      const { stdout = "", error = null } = reply(cmd, args) || {};
      if (error) throw error;
      return stdout;
    },
    spawn(cmd, args, opts) {
      calls.push({ kind: "spawn", cmd, args, opts });
      return child;
    },
  };
}
const make = (fake, opts = {}) =>
  createPlatform({ execFile: fake.execFile, execFileSync: fake.execFileSync, spawn: fake.spawn, ...opts });
const CLOCALE_TOOLS = ["ps", "lsof"];
const LSOF_CWD = "p4242\nfcwd\nn/fx/project\n";
const MB = 1024 * 1024;

const tmpRoot = tmpDir("platform", { reap: true });
try {
  // --- the locale and caps resolution -----------------------------------------
  // ps and lsof's env: LC_ALL dropped, LC_TIME=C and LC_NUMERIC=C (lstart and
  // pcpu), and a UTF-8 LC_CTYPE so a non-ASCII path is printed raw.
  const pinned = (callEnv) => callEnv && !("LC_ALL" in callEnv) && callEnv.LC_TIME === "C" && callEnv.LC_NUMERIC === "C";
  {
    const fake = fakeExec((cmd) => ({ stdout: path.basename(cmd) === "lsof" ? LSOF_CWD : "  PID\n 4242\n" }));
    const env = { PATH: "/fx/path", LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8" };
    const darwin = make(fake, { caps: fakeCaps({ tools: ["ps", "lsof", "git", "sqlite3"] }), platform: "darwin", env });
    const linux = make(fake, { caps: fakeCaps({ platform: "linux", tools: ["ps"] }), platform: "linux", env });
    darwin.execSync("ps", ["-axo", "pid"]);
    darwin.exec("ps", ["-axo", "pid"], {}, () => {});
    await darwin.execAsync("lsof", ["-Fn", "-p", "4242"]);
    darwin.exec("/usr/local/bin/ps", ["-p", "1"], () => {});
    darwin.processes.psSync(["-p", "1"]);
    await darwin.processes.ps(["-p", "1"]);
    darwin.processes.listSync("pid,ppid");
    await darwin.processes.list("pid,ppid");
    darwin.processes.openFilesSync(4242);
    await darwin.processes.openFiles(4242);
    darwin.processes.cwdSync(4242);
    await darwin.processes.cwd(4242);
    linux.processes.listSync("pid,ppid");
    await linux.processes.list("pid,ppid");
    const located = fake.calls.filter((call) => CLOCALE_TOOLS.includes(path.basename(call.cmd)));
    check("every ps and lsof call (exec, execSync, execAsync, processes.*, both halves): no LC_ALL, LC_TIME=C, LC_NUMERIC=C",
      located.length === 14 && located.every((call) => pinned(call.opts?.env)),
      show(located.map((call) => [call.cmd, call.opts?.env?.LC_ALL, call.opts?.env?.LC_TIME, call.opts?.env?.LC_NUMERIC])));
    check("... a UTF-8 LC_ALL carries into LC_CTYPE; LANG and PATH kept; the platform's env unmutated",
      located.every((call) => call.opts.env.LC_CTYPE === "de_DE.UTF-8" && call.opts.env.LANG === "de_DE.UTF-8"
        && call.opts.env.PATH === "/fx/path")
        && same(env, { PATH: "/fx/path", LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8" }),
      show(located[0]?.opts?.env));
    check("ps and lsof resolve through caps.static.tools; a path with a slash is never resolved",
      located.filter((call) => call.cmd === "/usr/local/bin/ps").length === 1
        && located.filter((call) => call.cmd.startsWith(`${FX_BIN}/`)).length === 13,
      show(located.map((call) => call.cmd)));

    fake.calls.length = 0;
    const callerEnv = { ONLY: "1", LC_ALL: "de_DE.UTF-8" };
    darwin.execSync("ps", ["-p", "1"], { env: callerEnv });
    check("a caller's env is ps's base (not the platform's), the locale rule over it, the caller's object unmutated",
      same(fake.calls[0].opts.env, { ONLY: "1", LC_TIME: "C", LC_NUMERIC: "C", LC_CTYPE: "de_DE.UTF-8" })
        && same(callerEnv, { ONLY: "1", LC_ALL: "de_DE.UTF-8" }),
      show(fake.calls[0].opts.env));

    // LC_CTYPE: kept when set; else a UTF-8 LC_ALL's; else none (a UTF-8 LANG
    // supplies it); else fallbackLocale() (LANG unset, as under launchd, or
    // not UTF-8, or only a non-UTF-8 LC_ALL).
    const ctypeOf = (half, callEnv) => {
      fake.calls.length = 0;
      half.execSync("ps", ["-p", "1"], { env: callEnv });
      const { opts } = fake.calls[0];
      return pinned(opts.env) ? (opts.env.LC_CTYPE ?? null) : "NOT-PINNED";
    };
    const ctypes = {
      kept: ctypeOf(darwin, { LC_CTYPE: "ja_JP.UTF-8", LC_ALL: "de_DE.UTF-8", LANG: "de_DE.UTF-8" }),
      keptAsSet: ctypeOf(darwin, { LC_CTYPE: "C" }),
      fromLcAll: ctypeOf(linux, { LC_ALL: "en_GB.utf8", LANG: "C" }),
      fromLang: ctypeOf(darwin, { LANG: "de_DE.UTF-8" }),
      darwinUnset: ctypeOf(darwin, {}),
      linuxUnset: ctypeOf(linux, {}),
      darwinLatin1: ctypeOf(darwin, { LANG: "de_DE.ISO8859-1" }),
      linuxCOnly: ctypeOf(linux, { LC_ALL: "C" }),
    };
    check("LC_CTYPE: kept when set, carried from a UTF-8 LC_ALL, left to a UTF-8 LANG, else fallbackLocale()",
      same(ctypes, {
        kept: "ja_JP.UTF-8", keptAsSet: "C", fromLcAll: "en_GB.utf8", fromLang: null,
        darwinUnset: "en_US.UTF-8", linuxUnset: "C.UTF-8", darwinLatin1: "en_US.UTF-8", linuxCOnly: "C.UTF-8",
      }),
      show(ctypes));

    fake.calls.length = 0;
    const gitEnv = { GIT_DIR: "/fx/.git", LC_ALL: "de_DE.UTF-8" };
    darwin.execSync("git", ["status"]);
    darwin.execSync("git", ["status"], { env: gitEnv, timeout: 10 });
    darwin.exec("sqlite3", ["-version"], {}, () => {});
    darwin.spawn("git", ["fetch"], { env: gitEnv });
    darwin.execSync("pkill", ["-0", "fixture"]);
    darwin.execSync("bin/ps", ["-p", "1"]);
    const [gitBare, gitOwn, sqlite, gitSpawn, pkill, relative] = fake.calls;
    check("another tool's env is untouched (none added; a caller's env passed as the same object, LC_ALL and all)",
      gitBare.opts.env === undefined && gitOwn.opts.env === gitEnv && sqlite.opts.env === undefined
        && gitSpawn.opts.env === gitEnv && same(gitEnv, { GIT_DIR: "/fx/.git", LC_ALL: "de_DE.UTF-8" }),
      show([gitBare.opts, gitOwn.opts, sqlite.opts]));
    check("other tools resolve through caps too (exec, execSync, spawn)",
      gitBare.cmd === "/fx/bin/git" && sqlite.cmd === "/fx/bin/sqlite3" && gitSpawn.cmd === "/fx/bin/git");
    check("a tool caps does not know, or a relative path, stays as given (PATH decides); bin/ps still gets the locale",
      pkill.cmd === "pkill" && relative.cmd === "bin/ps" && pinned(relative.opts.env),
      show([pkill.cmd, relative.cmd]));

    const bare = fakeExec();
    make(bare, { platform: "darwin" }).execSync("ps", ["-p", "1"]);
    check("no caps: a bare name, the locale rule over process.env",
      bare.calls[0].cmd === "ps" && pinned(bare.calls[0].opts.env)
        && bare.calls[0].opts.env.PATH === process.env.PATH);
  }

  // --- a real non-ASCII round trip ---------------------------------------------
  // A node child whose argv holds "ü", whose cwd is a dir named with "é", and
  // which holds a file there open: the real ps reads its argv back raw (not
  // M-CM-< or ?) with lstart and pcpu parsing, and the real lsof (or /proc)
  // its cwd and open file. With LANG unset (launchd's env); on darwin also
  // under a German UTF-8 LANG and a Latin-1 LC_ALL (a linux CI box may lack
  // those locales, and glibc then falls back to C for every category).
  {
    const marker = "rv-ü-platform-probe";
    const accentDir = path.join(tmpRoot, "dir é");
    fs.mkdirSync(accentDir);
    const heldFile = path.join(accentDir, "notes-é.txt");
    fs.writeFileSync(heldFile, "fixture\n");
    const realDir = fs.realpathSync(accentDir);
    const realFile = fs.realpathSync(heldFile);
    const holder = spawn(process.execPath, [
      "-e", `require("node:fs").openSync(${JSON.stringify(heldFile)}, "r"); setTimeout(() => {}, 30000);`, marker,
    ], { cwd: accentDir, stdio: "ignore" });
    try {
      const { LANG: _lang, LC_ALL: _all, LC_CTYPE: _ctype, LC_TIME: _time, LC_NUMERIC: _numeric, ...unset } = process.env;
      const envs = { "LANG unset": unset };
      if (process.platform === "darwin") {
        envs["LANG=de_DE.UTF-8"] = { ...unset, LANG: "de_DE.UTF-8" };
        envs["LC_ALL=de_DE.ISO8859-1"] = { ...unset, LC_ALL: "de_DE.ISO8859-1" };
      }
      const probe = createPlatform({ platform: process.platform, env: unset });
      for (const deadline = Date.now() + 5000; Date.now() < deadline;) {
        let files = [];
        try {
          files = probe.processes.openFilesSync(holder.pid);
        } catch {
          // not started yet
        }
        if (files.includes(realFile)) break;
        await sleep(50);
      }
      for (const [label, env] of Object.entries(envs)) {
        const real = createPlatform({ platform: process.platform, env });
        const row = real.processes.psSync(["-p", String(holder.pid), "-o", "lstart=,pcpu=,command="]).trim();
        const fields = row.match(/^(\S+ \S+ +\d+ [\d:]+ \d{4})\s+(\S+)\s+(.*)$/);
        const listed = (await real.processes.list("pid=,command=")).split("\n")
          .find((line) => Number(line.trim().split(/\s+/)[0]) === holder.pid) || "";
        const cwd = real.processes.cwdSync(holder.pid);
        const files = real.processes.openFilesSync(holder.pid);
        const psOk = Boolean(fields) && fields[3].includes(marker) && listed.includes(marker)
          && Number.isFinite(Date.parse(fields[1])) && Number.isFinite(Number(fields[2]));
        check(`real ps (${label}): the argv's "ü" raw (sync and async), lstart Date.parses, pcpu is a number`,
          psOk, show(psOk ? { lstart: fields[1], pcpu: fields[2] } : { row, listed }));
        const filesOk = cwd === realDir && files.includes(realFile);
        check(`real ${process.platform === "darwin" ? "lsof" : "/proc"} (${label}): the "é" cwd and open file raw`,
          filesOk, show(filesOk ? { cwd: path.basename(cwd) } : { cwd, files: files.filter((file) => file.includes("dir ")) }));
      }
    } finally {
      holder.kill("SIGKILL");
    }
  }

  // --- a sync method stays sync ------------------------------------------------
  {
    const PS_BUFFER = Buffer.from("  PID\n 4242\n");
    const fake = fakeExec((cmd) => {
      const tool = path.basename(cmd);
      if (tool === "ps") return { stdout: PS_BUFFER };
      if (tool === "lsof") return { stdout: LSOF_CWD };
      return { stdout: "1\n" };
    });
    const darwin = make(fake, { caps: fakeCaps({ tools: ["ps", "lsof", "sqlite3"] }), platform: "darwin" });
    const strings = {
      "processes.psSync": darwin.processes.psSync(["-p", "1"]),
      "processes.listSync": darwin.processes.listSync("pid"),
      "processes.cwdSync": darwin.processes.cwdSync(4242),
      sqliteQuerySync: darwin.sqliteQuerySync("/fx/db.sqlite", "select 1"),
    };
    const files = darwin.processes.openFilesSync(4242);
    const raw = darwin.execSync("ps", ["-p", "1"]);
    check("sync methods return a string, never a promise (a Buffer from execFileSync too)",
      Object.values(strings).every(isSyncString) && strings["processes.psSync"] === PS_BUFFER.toString(),
      show(Object.fromEntries(Object.entries(strings).map(([key, value]) => [key, typeof value]))));
    check("openFilesSync returns an array, not a promise", Array.isArray(files) && !thenable(files));
    check("execSync returns execFileSync's own value", raw === PS_BUFFER);
    check("sync methods reach the injected execFileSync and never execFile",
      fake.calls.length === 6 && fake.calls.every((call) => call.kind === "execFileSync"),
      show(fake.calls.map((call) => call.kind)));

    fake.calls.length = 0;
    const pending = [
      darwin.processes.ps(["-p", "1"]), darwin.processes.list("pid"), darwin.processes.openFiles(4242),
      darwin.processes.cwd(4242), darwin.sqliteQuery("/fx/db.sqlite", "select 1"), darwin.execAsync("ps", ["-p", "1"]),
    ];
    check("the async twins return promises", pending.every(thenable));
    const settled = await Promise.all(pending);
    check("async ps answers a string; execAsync {stdout, stderr}",
      isSyncString(settled[0]) && same(Object.keys(settled[5]), ["stdout", "stderr"]));
    check("async methods reach execFile, never execFileSync",
      fake.calls.length === 6 && fake.calls.every((call) => call.kind === "execFile"));
    check("exec returns execFile's own return value (the child)", darwin.exec("ps", [], {}, () => {}) === fake.child);
  }

  // --- the caller's timeout and maxBuffer pass through ---------------------------
  {
    const fake = fakeExec();
    const darwin = make(fake, { caps: fakeCaps({ tools: ["ps", "lsof", "sqlite3"] }), platform: "darwin" });
    darwin.processes.listSync("pid", { timeout: 1234, maxBuffer: 4096 });
    await darwin.processes.list("pid", { timeout: 777 });
    darwin.execSync("lsof", ["-p", "1"], { timeout: 50, maxBuffer: 10 });
    await darwin.execAsync("ps", ["-p", "1"], { timeout: 60, maxBuffer: 20 });
    darwin.exec("ps", ["-p", "1"], { timeout: 70, maxBuffer: 30 }, () => {});
    darwin.sqliteQuerySync("/fx/db.sqlite", "select 1", { timeout: 3000, maxBuffer: 2048 });
    await darwin.sqliteQuery("/fx/db.sqlite", "select 1", { timeout: 3100, maxBuffer: 2049 });
    darwin.sqliteQuerySync("/fx/db.sqlite", "select 1");
    await darwin.sqliteQuery("/fx/db.sqlite", "select 1");
    // The env is left out: it is the process env here, and a detail line prints.
    const o = fake.calls.map(({ opts: { env, ...rest } }) => rest);
    check("processes.listSync: the caller's timeout and maxBuffer, utf8",
      o[0].timeout === 1234 && o[0].maxBuffer === 4096 && o[0].encoding === "utf8", show(o[0]));
    check("processes.list: the caller's timeout, the 8 MB maxBuffer default",
      o[1].timeout === 777 && o[1].maxBuffer === 8 * MB, show(o[1]));
    check("execSync, execAsync and exec pass timeout and maxBuffer as given",
      o[2].timeout === 50 && o[2].maxBuffer === 10 && o[3].timeout === 60 && o[3].maxBuffer === 20
        && o[4].timeout === 70 && o[4].maxBuffer === 30);
    check("sqliteQuerySync/sqliteQuery: the caller's timeout and maxBuffer",
      o[5].timeout === 3000 && o[5].maxBuffer === 2048 && o[6].timeout === 3100 && o[6].maxBuffer === 2049);
    check("sqliteQuerySync/sqliteQuery default to 2 s and 1 MB",
      o[7].timeout === 2000 && o[7].maxBuffer === MB && o[8].timeout === 2000 && o[8].maxBuffer === MB);
  }

  // --- error semantics: what threw still throws ----------------------------------
  {
    const failure = Object.assign(new Error("Command failed: ps -Z"), { code: 1, killed: false, status: 1 });
    const fake = fakeExec(() => ({ error: failure, stdout: "partial", stderr: "ps: illegal option" }));
    const darwin = make(fake, { caps: fakeCaps({ tools: ["ps", "lsof"] }), platform: "darwin" });
    let thrown = null;
    try {
      darwin.processes.psSync(["-Z"]);
    } catch (error) {
      thrown = error;
    }
    check("a failing sync ps throws execFileSync's own error", thrown === failure);
    let rejected = null;
    await darwin.processes.ps(["-Z"]).catch((error) => {
      rejected = error;
    });
    check("a failing async ps rejects with execFile's error, stdout/stderr/code/killed on it",
      rejected === failure && rejected.stdout === "partial" && rejected.stderr === "ps: illegal option"
        && rejected.code === 1 && rejected.killed === false);
    const callbackArgs = await new Promise((resolve) => darwin.exec("ps", ["-Z"], {}, (...args) => resolve(args)));
    check("exec hands its callback execFile's (error, stdout, stderr) unchanged",
      callbackArgs[0] === failure && callbackArgs[1] === "partial" && callbackArgs[2] === "ps: illegal option");
    let lsofThrown = null;
    try {
      darwin.processes.openFilesSync(4242);
    } catch (error) {
      lsofThrown = error;
    }
    const lsofRejected = await darwin.processes.openFiles(4242).then(() => null, (error) => error);
    check("darwin openFiles: lsof's failure throws (sync) / rejects (async)", lsofThrown === failure && lsofRejected === failure);
    check("darwin cwd: an unreadable pid is null (sync and async)",
      darwin.processes.cwdSync(4242) === null && (await darwin.processes.cwd(4242)) === null);
  }

  // --- the tty set and the orphan rule ---------------------------------------------
  // A fake /proc: self 500 (a comm holding ") ") <- 400 bash <- 300 systemd
  // (the user's manager, a subreaper) <- 1. Real dirs and symlinks.
  const procRoot = path.join(tmpRoot, "proc");
  function procEntry(pid, { stat, comm, cwd, fds = {} }) {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(path.join(dir, "fd"), { recursive: true });
    fs.writeFileSync(path.join(dir, "stat"), `${stat}\n`);
    fs.writeFileSync(path.join(dir, "comm"), `${comm}\n`);
    if (cwd) fs.symlinkSync(cwd, path.join(dir, "cwd"));
    for (const [fd, target] of Object.entries(fds)) fs.symlinkSync(target, path.join(dir, "fd", fd));
  }
  procEntry(500, {
    stat: "500 (node (x) y) S 400 500 400 34819 500 4194560", comm: "node (x) y", cwd: "/fx/project",
    fds: { 0: "/dev/pts/3", 1: "/dev/pts/3", 7: "/fx/project/notes.txt" },
  });
  procEntry(400, { stat: "400 (bash) S 300 400 400 34819 500 4194560", comm: "bash" });
  procEntry(300, { stat: "300 (systemd) S 1 300 300 0 -1 4194560", comm: "systemd" });
  // Not a link: an fd closed between the list and the read is skipped.
  fs.writeFileSync(path.join(procRoot, "500", "fd", "9"), "");
  {
    check("isNoTty: ??, ? and - are no tty (whitespace trimmed)", ["??", "?", "-", " ?? "].every(isNoTty));
    check("isNoTty: ttys001 and pts/3 are a tty", !["ttys001", "pts/3", "console"].some(isNoTty));
    const fake = fakeExec();
    const darwin = make(fake, { platform: "darwin", procRoot, selfPid: 500 });
    const linux = make(fake, { platform: "linux", procRoot, selfPid: 500 });
    check("processes.isNoTty is the exported rule", darwin.processes.isNoTty === isNoTty && linux.processes.isNoTty === isNoTty);
    check("darwin: only 1 is an orphan's parent (a systemd in /proc means nothing there)",
      darwin.processes.isOrphan(1) && darwin.processes.isOrphan("1") && !darwin.processes.isOrphan(300)
        && !darwin.processes.isOrphan(400));
    check("linux: 1, or a systemd above this process (a subreaper), is an orphan's parent",
      linux.processes.isOrphan(1) && linux.processes.isOrphan(300) && !linux.processes.isOrphan(400)
        && !linux.processes.isOrphan(500));
    const injected = make(fake, { platform: "linux", procRoot, selfPid: 500, subreapers: [777] });
    check("linux: injected subreapers replace the /proc walk",
      injected.processes.isOrphan(777) && !injected.processes.isOrphan(300) && injected.processes.isOrphan(1));
    check("the orphan rule spawns nothing", fake.calls.length === 0);
  }

  // --- the lsof parser and the /proc readers -------------------------------------
  {
    const LSOF_FILES = "p4242\nfcwd\nn/fx/project\nftxt\nn/bin/zsh\nf0\nn/dev/ttys004\nf3\nn\n";
    check("parseLsofNames: the n lines in order, an empty name skipped",
      same(parseLsofNames(LSOF_FILES), ["/fx/project", "/bin/zsh", "/dev/ttys004"]),
      show(parseLsofNames(LSOF_FILES)));
    check("parseLsofNames: nothing for empty or missing output", same(parseLsofNames(""), []) && same(parseLsofNames(null), []));

    const fake = fakeExec((cmd, args) => ({ stdout: args.includes("cwd") ? LSOF_CWD : LSOF_FILES }));
    const darwin = make(fake, { caps: fakeCaps({ tools: ["lsof"] }), platform: "darwin" });
    check("darwin openFilesSync: lsof -Fn -p <pid>, parsed",
      same(darwin.processes.openFilesSync(4242), ["/fx/project", "/bin/zsh", "/dev/ttys004"])
        && same(fake.calls[0].args, ["-Fn", "-p", "4242"]) && fake.calls[0].cmd === "/fx/bin/lsof");
    check("darwin openFiles: the same through execFile", same(await darwin.processes.openFiles(4242), ["/fx/project", "/bin/zsh", "/dev/ttys004"]));
    check("darwin cwdSync: lsof -a -p <pid> -d cwd -Fn, its first name",
      darwin.processes.cwdSync(4242) === "/fx/project" && same(fake.calls[2].args, ["-a", "-p", "4242", "-d", "cwd", "-Fn"]));
    check("darwin cwd: the same through execFile", (await darwin.processes.cwd(4242)) === "/fx/project");

    const linuxFake = fakeExec();
    const linux = make(linuxFake, { caps: fakeCaps({ platform: "linux", tools: ["lsof"] }), platform: "linux", procRoot, selfPid: 500 });
    const linkTargets = ["/dev/pts/3", "/dev/pts/3", "/fx/project/notes.txt"];
    check("linux openFilesSync: /proc/<pid>/fd link targets, a non-link skipped",
      same(linux.processes.openFilesSync(500).sort(), linkTargets), show(linux.processes.openFilesSync(500)));
    check("linux openFiles: the same, as a promise", same((await linux.processes.openFiles(500)).sort(), linkTargets));
    check("linux cwdSync/cwd: /proc/<pid>/cwd's target",
      linux.processes.cwdSync(500) === "/fx/project" && (await linux.processes.cwd(500)) === "/fx/project");
    check("linux cwd: an unreadable pid is null (sync and async)",
      linux.processes.cwdSync(999) === null && (await linux.processes.cwd(999)) === null);
    let thrown = null;
    try {
      linux.processes.openFilesSync(999);
    } catch (error) {
      thrown = error;
    }
    const rejected = await linux.processes.openFiles(999).then(() => null, (error) => error);
    check("linux openFiles: an unreadable pid throws (sync) / rejects (async), as lsof's exit does",
      thrown?.code === "ENOENT" && rejected?.code === "ENOENT");
    check("linux never runs lsof", linuxFake.calls.length === 0);
  }

  // --- sqlite: the backend choice, the CLI argv, node:sqlite in sqlite3's shapes --
  {
    const hasNodeSqlite = Boolean(process.getBuiltinModule?.("node:sqlite")?.DatabaseSync);
    check("node:sqlite exists on this node (engines >= 22.13)", hasNodeSqlite);
    const fake = fakeExec(() => ({ stdout: "1\n" }));
    const withCli = make(fake, { caps: fakeCaps({ tools: ["sqlite3"] }), platform: "darwin" });
    const without = make(fake, { caps: fakeCaps({ platform: "linux" }), platform: "linux" });
    const noModule = make(fake, { caps: fakeCaps({ platform: "linux" }), platform: "linux", nodeSqlite: () => null });
    const noCaps = make(fake, { platform: "linux" });
    check("backend: caps with sqlite3 -> cli", withCli.sqliteBackend() === "cli");
    check("backend: caps without sqlite3 -> node (node:sqlite)", without.sqliteBackend() === "node");
    check("backend: caps without sqlite3 and no node:sqlite -> cli", noModule.sqliteBackend() === "cli");
    check("backend: no caps -> cli (PATH decides, as before the adapter)", noCaps.sqliteBackend() === "cli");

    const out = withCli.sqliteQuerySync("/fx/db.sqlite", "select 1", { json: true, args: ["-bail"] });
    withCli.sqliteQuerySync("/fx/db.sqlite", "select 2", { readonly: false });
    await withCli.sqliteQuery("/fx/db.sqlite", "select 3", { json: true });
    const [first, writable, asyncCall] = fake.calls;
    check("CLI argv: [-readonly] [-json] ...args db sql, sqlite3 through caps",
      first.cmd === "/fx/bin/sqlite3" && same(first.args, ["-readonly", "-json", "-bail", "/fx/db.sqlite", "select 1"]),
      show(first));
    check("CLI argv: readonly:false drops -readonly", same(writable.args, ["/fx/db.sqlite", "select 2"]));
    check("CLI sync: execFileSync, utf8, stdin ignored, its stdout returned",
      first.kind === "execFileSync" && first.opts.encoding === "utf8" && same(first.opts.stdio, ["ignore", "pipe", "pipe"])
        && out === "1\n");
    check("CLI async: execFile with the same argv shape",
      asyncCall.kind === "execFile" && same(asyncCall.args, ["-readonly", "-json", "/fx/db.sqlite", "select 3"]));

    const cliError = Object.assign(new Error("Command failed: sqlite3"), { status: 1, stderr: "Parse error: no such table: nope\n" });
    const failing = make(fakeExec(() => ({ error: cliError, stderr: cliError.stderr })), {
      caps: fakeCaps({ tools: ["sqlite3"] }), platform: "darwin",
    });
    let thrown = null;
    try {
      failing.sqliteQuerySync("/fx/db.sqlite", "select * from nope");
    } catch (error) {
      thrown = error;
    }
    const rejected = await failing.sqliteQuery("/fx/db.sqlite", "select * from nope").then(() => null, (error) => error);
    check("a CLI failure throws/rejects with execFile's own error, status and stderr reachable",
      thrown === cliError && rejected === cliError && thrown.status === 1 && /no such table/.test(thrown.stderr));

    // A real database through node:sqlite: sqlite3's list and -json shapes.
    const dbPath = path.join(tmpRoot, "fixture.sqlite");
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const seed = new DatabaseSync(dbPath);
    seed.exec("create table t(a integer, b text, c real, d blob); insert into t values (1, 'x', 1.5, null), (2, 'y|z', 2.5, null);");
    seed.close();
    const nodeFake = fakeExec();
    const node = make(nodeFake, { caps: fakeCaps({ platform: "linux" }), platform: "linux" });
    const SELECT = "select a, b, c, d from t order by a";
    const list = node.sqliteQuerySync(dbPath, SELECT);
    check("node:sqlite list shape = sqlite3's (columns joined by |, NULL empty, a line per row)",
      list === "1|x|1.5|\n2|y|z|2.5|\n", show(list));
    const json = node.sqliteQuerySync(dbPath, SELECT, { json: true });
    check("node:sqlite json shape = sqlite3 -json's rows, newline-terminated",
      same(JSON.parse(json), [{ a: 1, b: "x", c: 1.5, d: null }, { a: 2, b: "y|z", c: 2.5, d: null }]) && json.endsWith("\n"),
      show(json));
    check("node:sqlite: an empty result is \"\" in both shapes (sync and async)",
      node.sqliteQuerySync(dbPath, "select a from t where a > 9") === ""
        && (await node.sqliteQuery(dbPath, "select a from t where a > 9", { json: true })) === "");
    check("node:sqlite: sqliteQuerySync is a string, sqliteQuery a promise of the same",
      isSyncString(list) && (await node.sqliteQuery(dbPath, SELECT)) === list);
    let missing = null;
    try {
      node.sqliteQuerySync(dbPath, "select * from nope");
    } catch (error) {
      missing = error;
    }
    const missingAsync = await node.sqliteQuery(dbPath, "select * from nope").then(() => null, (error) => error);
    check("node:sqlite: a missing table throws/rejects with status 1 (SQLITE_ERROR, SQLite's result code) and the message as stderr",
      missing?.status === 1 && /no such table/.test(missing?.stderr) && missingAsync?.status === 1,
      show({ status: missing?.status, stderr: missing?.stderr }));
    let write = null;
    try {
      node.sqliteQuerySync(dbPath, "insert into t values (3, 'w', 0, null)");
    } catch (error) {
      write = error;
    }
    check("node:sqlite: readonly by default (a write throws, the table unchanged)",
      write !== null && node.sqliteQuerySync(dbPath, "select count(*) from t") === "2\n");
    check("node:sqlite spawns nothing", nodeFake.calls.length === 0 && !("sqlite3" in node.spawnCounts()));
  }

  // --- notify, and the store's failure-card exemption ------------------------------
  const NOTE = Object.freeze({ title: "Build done", body: "fixture-repo", deepLink: "http://localhost:3999/#t=t-abc", id: "agent:t-abc" });
  {
    const fired = [];
    const removed = [];
    const answer = { ok: true, method: "terminal-notifier", degraded: false };
    const notifier = {
      fire: (notification) => {
        fired.push(notification);
        return Promise.resolve(answer);
      },
      remove: (target) => {
        removed.push(target);
        return Promise.resolve({ ok: true, method: "terminal-notifier", removed: true });
      },
    };
    const fake = fakeExec();
    const darwin = make(fake, { caps: fakeCaps({ tools: ["terminal-notifier"] }), platform: "darwin", notifier });
    const result = await darwin.notify(NOTE);
    check("darwin notify hands {title, body, deepLink, id} to the notifier verbatim",
      fired.length === 1 && fired[0] === NOTE && same({ ...fired[0] }, { ...NOTE }));
    check("darwin notify returns the notifier's result", result === answer);
    const recalled = await darwin.removeNotification({ id: NOTE.id });
    check("darwin removeNotification passes the id through", removed[0]?.id === NOTE.id && recalled.removed === true);
    const none = await make(fake, { caps: fakeCaps({ notifier: false }), platform: "darwin", notifier }).notify(NOTE);
    check("darwin with no notifier facility: {ok:false, method:none, reason:unavailable}, the notifier untouched",
      none.ok === false && none.method === "none" && none.reason === "unavailable" && fired.length === 1, show(none));
    check("darwin notify spawns nothing itself", fake.calls.length === 0);
  }
  const linuxQuiet = fakeExec();
  const linuxNoNotifier = make(linuxQuiet, { caps: fakeCaps({ platform: "linux" }), platform: "linux" });
  {
    const result = await linuxNoNotifier.notify(NOTE);
    check("linux notify without notify-send: {ok:false, method:none, reason:unavailable}",
      result.ok === false && result.method === "none" && result.reason === "unavailable", show(result));
    check("... and spawns nothing", linuxQuiet.calls.length === 0 && same(linuxNoNotifier.spawnCounts(), {}));
    const removed = await linuxNoNotifier.removeNotification({ id: NOTE.id });
    check("linux removeNotification: nothing to withdraw", removed.ok === true && removed.removed === false && removed.method === "none");

    const fake = fakeExec();
    const linux = make(fake, { caps: fakeCaps({ platform: "linux", tools: ["notify-send"] }), platform: "linux" });
    const sent = await linux.notify(NOTE);
    check("linux notify-send: title and body after --, no click-through so degraded",
      fake.calls[0]?.cmd === "/fx/bin/notify-send"
        && same(fake.calls[0].args, ["--app-name=scriptorium", "--", NOTE.title, NOTE.body])
        && sent.ok === true && sent.method === "notify-send" && sent.degraded === true,
      show({ call: fake.calls[0], sent }));
    const vanished = make(fakeExec(() => ({ error: Object.assign(new Error("spawn notify-send ENOENT"), { code: "ENOENT" }) })), {
      caps: fakeCaps({ platform: "linux", tools: ["notify-send"] }), platform: "linux",
    });
    check("linux: a notify-send gone since boot (ENOENT) is unavailable too", (await vanished.notify(NOTE)).reason === "unavailable");
  }
  {
    // The env seams (notification-os.js osFireSeam/osRemoveSeam) run before
    // linux's notify-send, and before darwin's "unavailable" when caps found no
    // notifier. notification-os.js reads its env at import, so each case is a
    // node child importing platform.js under that env, with a recording fake
    // execFile and caps that have notify-send.
    const seamScript = path.join(tmpRoot, "probe-notify-seam.mjs");
    fs.writeFileSync(seamScript, [
      `import { createPlatform } from ${JSON.stringify(new URL("../platform.js", import.meta.url).href)};`,
      "const spawned = [];",
      "const execFile = (cmd, args, opts, callback) => {",
      "  spawned.push([cmd, ...args]);",
      "  setImmediate(() => callback?.(null, \"\", \"\"));",
      "  return {};",
      "};",
      "const caps = (platform, notifier) => ({",
      "  static: { platform, tools: notifier ? { [notifier]: { path: `/fx/bin/${notifier}` } } : {}, apps: {}, missing: [],",
      "    facilities: { notifier: { available: Boolean(notifier), via: notifier || null } } },",
      "  has: (key) => key === notifier,",
      "});",
      "const linux = createPlatform({ caps: caps(\"linux\", \"notify-send\"), platform: \"linux\", execFile });",
      "const darwinNone = createPlatform({ caps: caps(\"darwin\", null), platform: \"darwin\", execFile });",
      "const note = JSON.parse(process.env.PROBE_FX_NOTE);",
      "const fired = await linux.notify(note);",
      "const removed = await linux.removeNotification({ id: note.id });",
      "const darwinFired = await darwinNone.notify(note);",
      "console.log(JSON.stringify({ fired, removed, darwinFired, spawned, counts: linux.spawnCounts() }));",
      "",
    ].join("\n"));
    const osLog = path.join(tmpRoot, "os-fires.log");
    const seamRun = (seamEnv) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:REPORT_VIEWER|SCRIPTORIUM)_NOTIF_OS/.test(key)));
      fs.rmSync(osLog, { force: true });
      const run = spawnSync(process.execPath, [seamScript], {
        encoding: "utf8", timeout: 20000, env: { ...env, ...seamEnv, PROBE_FX_NOTE: JSON.stringify(NOTE) },
      });
      const lines = fs.existsSync(osLog) ? fs.readFileSync(osLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
      try {
        return { ...JSON.parse(run.stdout), lines };
      } catch {
        return { status: run.status, stdout: run.stdout, stderr: String(run.stderr).slice(-300), lines };
      }
    };
    const disabled = seamRun({ REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_NOTIF_OS_LOG: osLog });
    check("linux NOTIF_OS=0: disabled-logged, no notify-send spawned or counted",
      same(disabled.fired, { ok: true, method: "disabled-logged", degraded: false }) && same(disabled.spawned, [])
        && same(disabled.counts, {}), show(disabled));
    check("... removeNotification answers the seam's disabled", same(disabled.removed, { ok: true, method: "disabled", removed: false }),
      show(disabled.removed));
    check("... darwin with no notifier facility answers the seam too (disabled-logged), not unavailable",
      same(disabled.darwinFired, { ok: true, method: "disabled-logged", degraded: false }), show(disabled.darwinFired));
    check("... each fire is one _OS_LOG line carrying title, body, deepLink and id",
      disabled.lines.length === 2
        && disabled.lines.every((line) => same({ title: line.title, body: line.body, deepLink: line.deepLink, id: line.id }, { ...NOTE })),
      show(disabled.lines));
    const failed = seamRun({ REPORT_VIEWER_NOTIF_OS_FORCE: "fail" });
    check("linux _OS_FORCE=fail: the forced failure, nothing spawned",
      same(failed.fired, { ok: false, method: "forced", degraded: false, error: "forced failure" }) && same(failed.spawned, []),
      show(failed));
    const forcedDegraded = seamRun({ REPORT_VIEWER_NOTIF_OS_FORCE: "degraded" });
    check("linux _OS_FORCE=degraded: the forced degraded shape, nothing spawned",
      same(forcedDegraded.fired, { ok: true, method: "forced", degraded: true }) && same(forcedDegraded.spawned, []),
      show(forcedDegraded));
    const unseamed = seamRun({});
    check("(control) no seam env: notify-send runs and is counted; darwin without a notifier is unavailable; no log",
      unseamed.fired?.method === "notify-send" && unseamed.spawned?.length === 1 && unseamed.counts?.["notify-send"] === 1
        && unseamed.darwinFired?.reason === "unavailable" && unseamed.lines.length === 0,
      show(unseamed));
  }
  {
    // The store (notification-store.js fireAlert) posts its os-fire-failed card
    // only for {ok:false} WITHOUT a reason, and its "install terminal-notifier"
    // os-degraded card only for darwin's degraded fallback (osascript, or the
    // forced seam), never for linux's notify-send.
    async function failureCard(osNotify) {
      const stateDir = fs.mkdtempSync(path.join(tmpRoot, "store-"));
      let t = 10_000;
      const calls = [];
      const store = createNotificationStore({
        stateDir,
        now: () => (t += 1),
        osNotify: (payload) => {
          calls.push(payload);
          return osNotify(payload);
        },
        osRemove: async () => ({ ok: true }),
        logger: { warn() {} },
      });
      try {
        store.ingest("test", [{ localId: "1", type: "x", ts: 1000, title: "act", priority: "action" }]);
        await sleep(30);
        return {
          called: calls.length,
          card: Boolean(store.get("system:os-fire-failed")),
          degraded: Boolean(store.get("system:os-degraded")),
        };
      } finally {
        store.shutdown();
      }
    }
    const exempt = await failureCard(linuxNoNotifier.notify);
    check("the store calls linux notify and posts no os-fire-failed card for reason:unavailable",
      exempt.called === 1 && exempt.card === false, show(exempt));
    const control = await failureCard(async () => ({ ok: false, error: "fixture" }));
    check("(control) it does post one for a reasonless {ok:false}", control.called === 1 && control.card === true, show(control));
    const notifySend = make(fakeExec(), { caps: fakeCaps({ platform: "linux", tools: ["notify-send"] }), platform: "linux" });
    const linuxSent = await failureCard(notifySend.notify);
    check("the store posts no os-degraded card for linux's notify-send (degraded:true, no click-through)",
      linuxSent.called === 1 && linuxSent.degraded === false && linuxSent.card === false, show(linuxSent));
    const osascript = await failureCard(async () => ({ ok: true, method: "osascript", degraded: true }));
    const forced = await failureCard(async () => ({ ok: true, method: "forced", degraded: true }));
    check("... and still posts it for darwin's osascript fallback and the forced degraded seam",
      osascript.degraded === true && forced.degraded === true, show({ osascript, forced }));
  }

  // --- openUrl / openApp ----------------------------------------------------------
  {
    const URL_LINEAR = "linear://fixture/issue/FX-1";
    // A fake fs for openApp's re-stat: `present` paths are dirs, `files` plain
    // files, anything else ENOENT. HOME is /fx/home.
    const appFs = (present = [], files = []) => {
      const stats = [];
      return {
        stats,
        statSync(file) {
          stats.push(file);
          if (present.includes(file) || files.includes(file)) return { isDirectory: () => present.includes(file) };
          throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
        },
      };
    };
    const darwinApp = (fake, fsFake, apps = []) =>
      make(fake, { caps: fakeCaps({ tools: ["open"], apps }), platform: "darwin", fs: fsFake, env: { HOME: "/fx/home" } });
    const fake = fakeExec();
    const absent = appFs([], ["/Applications/Linear.app"]);
    const missing = await darwinApp(fake, absent).openApp(URL_LINEAR, { app: "Linear" });
    check("darwin openApp: caps without app:Linear and no Linear.app dir now: app-missing, no spawn",
      same(missing, { ok: false, reason: "app-missing" }) && fake.calls.length === 0, show(missing));
    check("... the re-stat looked in /Applications, ~/Applications and /System/Applications (a file is not an app)",
      same(absent.stats, ["/Applications/Linear.app", "/fx/home/Applications/Linear.app", "/System/Applications/Linear.app"]),
      show(absent.stats));
    for (const dir of ["/Applications", "/fx/home/Applications", "/System/Applications"]) {
      fake.calls.length = 0;
      const sinceBoot = await darwinApp(fake, appFs([`${dir}/Linear.app`])).openApp(URL_LINEAR, { app: "Linear" });
      check(`darwin openApp: caps missing but ${dir}/Linear.app installed since boot: it opens`,
        sinceBoot.ok === true && fake.calls.length === 1 && same(fake.calls[0].args, [URL_LINEAR]), show({ sinceBoot, calls: fake.calls }));
    }
    fake.calls.length = 0;
    const known = appFs();
    await darwinApp(fake, known, ["Linear"]).openApp(URL_LINEAR, { app: "Linear" });
    check("darwin openApp: caps with app:Linear opens without a re-stat", known.stats.length === 0 && fake.calls.length === 1);
    fake.calls.length = 0;
    const opened = await make(fake, { caps: fakeCaps({ tools: ["open"], apps: ["Linear"] }), platform: "darwin" }).openApp(URL_LINEAR, { app: "Linear" });
    check("darwin openApp with the app installed: open <url> through caps, 5 s timeout",
      opened.ok === true && fake.calls[0]?.cmd === "/fx/bin/open" && same(fake.calls[0].args, [URL_LINEAR])
        && fake.calls[0].opts.timeout === 5000, show(fake.calls[0]));
    fake.calls.length = 0;
    await make(fake, { caps: fakeCaps({ tools: ["open"], apps: ["Linear"] }), platform: "darwin" }).openApp(URL_LINEAR, { app: "Linear", timeoutMs: 0 });
    check("darwin openApp passes the caller's timeout through (0: none, /api/linear/open's)",
      fake.calls[0]?.opts.timeout === 0, show(fake.calls[0]?.opts));
    fake.calls.length = 0;
    await make(fake, { caps: fakeCaps({ platform: "linux", tools: ["xdg-open"] }), platform: "linux" }).openUrl("https://example.test/", { timeoutMs: 8000 });
    check("linux openUrl passes the caller's timeout through", fake.calls[0]?.opts.timeout === 8000, show(fake.calls[0]?.opts));
    fake.calls.length = 0;
    const noOpener = await make(fake, { caps: fakeCaps(), platform: "darwin" }).openUrl("https://example.test/");
    check("darwin openUrl with no open: unavailable, no spawn", same(noOpener, { ok: false, reason: "unavailable" }) && fake.calls.length === 0);
    const failed = await make(fakeExec(() => ({ error: new Error("open failed") })), { platform: "darwin" }).openUrl("https://example.test/");
    check("openUrl: a failed open is {ok:false, error}", failed.ok === false && failed.error === "open failed" && !failed.reason
      && !("killed" in failed));
    // Its timeout's kill (execFile sets killed and signal) or any signal: killed,
    // the handoff may still land (the notion plugin's pending answer).
    for (const [label, error, platform, tools] of [
      ["darwin: the timeout's kill", Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), "darwin", ["open"]],
      ["darwin: another signal", Object.assign(new Error("terminated"), { killed: false, signal: "SIGKILL" }), "darwin", ["open"]],
      ["linux: the timeout's kill", Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), "linux", ["xdg-open"]],
    ]) {
      const ended = await make(fakeExec(() => ({ error })), { caps: fakeCaps({ platform, tools }), platform }).openUrl("https://example.test/");
      check(`openUrl, ${label}: {ok:false, error, killed:true}`,
        ended.ok === false && ended.killed === true && typeof ended.error === "string" && !ended.reason, show(ended));
    }

    const linuxApp = await make(fake, { caps: fakeCaps({ platform: "linux", tools: ["xdg-open"] }), platform: "linux" }).openApp(URL_LINEAR, { app: "Linear" });
    check("linux openApp: app-missing at once, no spawn", same(linuxApp, { ok: false, reason: "app-missing" }) && fake.calls.length === 0);
    const linuxUrl = await make(fake, { caps: fakeCaps({ platform: "linux", tools: ["xdg-open"] }), platform: "linux" }).openUrl("https://example.test/");
    check("linux openUrl: xdg-open <url> through caps", linuxUrl.ok === true && fake.calls[0]?.cmd === "/fx/bin/xdg-open");
  }

  // --- inhibitSleep -----------------------------------------------------------------
  {
    const fake = fakeExec();
    const darwin = make(fake, { caps: fakeCaps({ tools: ["caffeinate"] }), platform: "darwin" });
    const linux = make(fake, { caps: fakeCaps({ platform: "linux", tools: ["systemd-inhibit"] }), platform: "linux" });
    const held = darwin.inhibitSleep({ mode: "display", pid: 4242 });
    darwin.inhibitSleep({ mode: "ac", pid: 4242 });
    linux.inhibitSleep({ mode: "display", pid: 4242 });
    linux.inhibitSleep({ mode: "ac", pid: 4242 });
    const [display, ac, linuxDisplay, linuxAc] = fake.calls;
    check("inhibitSleep returns the spawned child", held === fake.child);
    check("darwin display: caffeinate -d -i -w <pid>, stdio ignored",
      display.kind === "spawn" && display.cmd === "/fx/bin/caffeinate" && same(display.args, ["-d", "-i", "-w", "4242"])
        && display.opts.stdio === "ignore");
    check("darwin ac: caffeinate -i -w <pid>", same(ac.args, ["-i", "-w", "4242"]));
    const inhibit = (what) => [`--what=${what}`, "--who=scriptorium", "--why=AI agents are working", "--mode=block", "tail", "--pid=4242", "-f", "/dev/null"];
    check("linux display: systemd-inhibit --what=idle:sleep ... tail --pid=<pid> -f /dev/null",
      linuxDisplay.cmd === "/fx/bin/systemd-inhibit" && same(linuxDisplay.args, inhibit("idle:sleep")), show(linuxDisplay.args));
    check("linux ac: systemd-inhibit --what=sleep ... tail --pid=<pid> -f /dev/null", same(linuxAc.args, inhibit("sleep")));
  }

  // --- the tab steer ------------------------------------------------------------------
  {
    let seen = null;
    const steer = (options, callback) => {
      seen = { options, callback };
    };
    const darwin = make(fakeExec(), { platform: "darwin", steer });
    const callback = () => {};
    darwin.steerBrowserTab({ url: "https://mail.example.test/#inbox" }, callback);
    check("darwin steerBrowserTab: browser-steer's (options, callback), execFile defaulted to platform.exec",
      seen?.options.execFile === darwin.exec && seen.options.url === "https://mail.example.test/#inbox" && seen.callback === callback);
    const own = () => {};
    darwin.steerBrowserTab({ url: "https://mail.example.test/", execFile: own }, callback);
    check("darwin steerBrowserTab: a caller's own execFile still wins", seen.options.execFile === own);
    check("linux has no tab steer (null)", make(fakeExec(), { platform: "linux" }).steerBrowserTab === null);
  }

  // --- spawnCounts ----------------------------------------------------------------------
  {
    const fake = fakeExec();
    const darwin = make(fake, { caps: fakeCaps({ tools: ["ps", "lsof", "caffeinate"] }), platform: "darwin" });
    check("spawnCounts starts empty", same(darwin.spawnCounts(), {}));
    darwin.exec("ps", [], {}, () => {});
    darwin.execSync("ps", []);
    await darwin.execAsync("/bin/ps", []);
    darwin.processes.listSync("pid");
    darwin.execSync("lsof", []);
    darwin.inhibitSleep({ pid: 4242 });
    check("spawnCounts counts each spawn by command (a path as its basename)",
      same(darwin.spawnCounts(), { ps: 4, lsof: 1, caffeinate: 1 }), show(darwin.spawnCounts()));
    const before = darwin.spawnCounts();
    darwin.execSync("ps", []);
    check("spawnCounts increments per call (a snapshot each read)", before.ps === 4 && darwin.spawnCounts().ps === 5);
  }

  // --- the platform halves, fallbackLocale, useDefaultPlatform ------------------------------
  {
    const fake = fakeExec();
    const darwin = make(fake, { platform: "darwin" });
    const linux = make(fake, { platform: "linux" });
    const other = make(fake, { platform: "freebsd" });
    const fromCaps = make(fake, { caps: fakeCaps({ platform: "linux" }) });
    check("fallbackLocale: en_US.UTF-8 on darwin, C.UTF-8 on linux",
      darwin.fallbackLocale() === "en_US.UTF-8" && linux.fallbackLocale() === "C.UTF-8");
    check("another platform gets the linux half as best-effort",
      other.name === "linux" && other.fallbackLocale() === "C.UTF-8" && other.steerBrowserTab === null);
    check("caps.static.platform picks the half when none is passed", fromCaps.name === "linux");
    check("the adapter and its processes are frozen", Object.isFrozen(darwin) && Object.isFrozen(darwin.processes));

    useDefaultPlatform(darwin);
    check("defaultPlatform() returns the installed instance after useDefaultPlatform", defaultPlatform() === darwin);
    useDefaultPlatform(null);
    check("uninstalled, defaultPlatform() is the same caps-less fallback again", defaultPlatform() === fallback);
  }

  // --- probe-lib's requireNeeds --------------------------------------------------------
  {
    const script = path.join(tmpRoot, "probe-needscheck.mjs");
    fs.writeFileSync(script, [
      `import { requireNeeds } from ${JSON.stringify(new URL("./probe-lib.mjs", import.meta.url).href)};`,
      "requireNeeds(JSON.parse(process.env.PROBE_FX_NEEDS));",
      'console.log("RAN");',
      "",
    ].join("\n"));
    const run = (needs, env = {}) => spawnSync(process.execPath, [script], {
      encoding: "utf8", timeout: 20000, env: { ...process.env, PROBE_FX_NEEDS: JSON.stringify(needs), ...env },
    });
    const unmet = run(["chrome"], { CHROME_PATH: path.join(tmpRoot, "no-chrome") });
    check("requireNeeds with an unmet need: one `SKIP: needs <name> (<hint>)` line, exit 77, nothing after",
      unmet.status === 77 && unmet.stdout === `SKIP: needs chrome (CHROME_PATH=${path.join(tmpRoot, "no-chrome")} is not an executable)\n`,
      show({ status: unmet.status, stdout: unmet.stdout, stderr: unmet.stderr.slice(-300) }));
    const unknown = run(["plan9"]);
    check("requireNeeds with a name outside the vocabulary skips (exit 77), never passes silently",
      unknown.status === 77 && /^SKIP: needs plan9 \(unknown need/.test(unknown.stdout), show({ status: unknown.status, stdout: unknown.stdout }));
    const none = run([]);
    check("requireNeeds with every need met returns and the probe runs",
      none.status === 0 && none.stdout === "RAN\n", show({ status: none.status, stdout: none.stdout }));
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
finish("probe-platform");
