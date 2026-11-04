// @ts-check
// The platform adapter (phase 3 increment 3.2; docs/agents/platform.md "The
// platform adapter"): the one place the core reaches an OS tool. Every spawn
// resolves its command through the boot's capabilities (caps.static, so the
// launchd server's minimal PATH still finds a Homebrew tool) and is counted by
// command (spawnCounts, for phase 5's diagnostics). `ps` and `lsof` run with
// their time and number formats pinned to C and, unless the caller set one, a
// UTF-8 ctype (withLocale). Every method keeps its caller's timeout and
// maxBuffer, and a sync method stays sync (a string, never a promise): the
// /signal route's atomicity depends on its one sync ps.
//
// createPlatform picks platform-darwin.js or platform-linux.js; any other
// platform gets the linux half as best-effort. server.js, not config.js, builds
// the boot's PLATFORM from CAPS and installs it as defaultPlatform():
// config.js's imports evaluate before its body loads the env files, and both
// halves import notification-os.js, which reads its env at import. A module the
// server never configured (a unit probe importing a lib directly) gets a
// caps-less instance whose commands resolve on PATH, as before the adapter.
import { execFile as nodeExecFile, execFileSync as nodeExecFileSync, spawn as nodeSpawn } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";
import { rawEnv } from "./config/env.js";
import { createDarwinPlatform } from "./platform-darwin.js";
import { createLinuxPlatform } from "./platform-linux.js";

// The tools whose output the core parses by column, date or number.
const LOCALE_TOOLS = new Set(["ps", "lsof"]);
// A locale name whose codeset is UTF-8 (en_US.UTF-8, C.UTF-8, de_DE.utf8).
const UTF8_LOCALE = /utf-?8/i;

// ps prints "??" (macOS), "?" (Linux) or "-" for a process with no controlling
// terminal.
const NO_TTY = new Set(["??", "?", "-"]);
export function isNoTty(tty) {
  return NO_TTY.has(String(tty ?? "").trim());
}

export { parseLsofNames } from "./platform-darwin.js";

// sqlite3's default (list) mode prints each row's columns joined by "|", one
// row per line; `-json` prints a JSON array, or nothing for no rows. The
// node:sqlite backend prints the same for plain values, so callers parse one
// shape. It is not byte-identical: columns come in the row object's key order
// (an integer-like name first, a repeated name once), numbers print as JS
// prints them (100.0 is "100"), a blob prints its byte values, and an integer
// past 2^53 throws.
function formatSqliteRows(rows, json) {
  if (!rows.length) return "";
  if (json) return `${JSON.stringify(rows)}\n`;
  return `${rows.map((row) => Object.values(row).map((value) => (value == null ? "" : String(value))).join("|")).join("\n")}\n`;
}

function loadNodeSqlite() {
  try {
    return process.getBuiltinModule?.("node:sqlite") ?? null;
  } catch {
    return null;
  }
}

export function createPlatform({
  caps = null,
  platform = caps?.static?.platform ?? process.platform,
  execFile = nodeExecFile,
  execFileSync = nodeExecFileSync,
  spawn = nodeSpawn,
  fs = fsSync,
  procRoot = "/proc",
  env = rawEnv(),
  selfPid = process.pid,
  // Linux: the pids an orphan can be reparented to besides 1 (default: found
  // from /proc, the user's systemd manager above this process).
  subreapers = null,
  // node:sqlite (`DatabaseSync`), the backend when caps has no sqlite3 CLI.
  nodeSqlite = loadNodeSqlite,
  // Darwin's notifier and tab steerer (probe seams; default: notification-os.js
  // and browser-steer.js, verbatim).
  notifier = null,
  steer = undefined,
} = {}) {
  const counts = new Map();

  function resolveCommand(cmd) {
    if (typeof cmd !== "string" || cmd.includes("/")) return cmd;
    return caps?.static?.tools?.[cmd]?.path || cmd;
  }
  function count(cmd) {
    const name = path.basename(String(cmd));
    counts.set(name, (counts.get(name) || 0) + 1);
  }
  // ps and lsof's env: the caller's (else the platform's), copied. Only two
  // parsed fields depend on the locale, ps's lstart (LC_TIME: a German one does
  // not Date.parse) and pcpu (LC_NUMERIC: "99,1"), so those two are C. The
  // ctype wants UTF-8: under a C ctype macOS ps and lsof escape every
  // non-ASCII byte of a path ("M-CM-<", "\xc3\xbc"), and a socket path or cwd
  // under a non-ASCII home or STATE_DIR would never match. So LC_ALL, which
  // overrides every category, is dropped; a set LC_CTYPE is kept; else a UTF-8
  // LC_ALL carries into LC_CTYPE; else a UTF-8 LANG supplies it; else (LANG
  // unset, as under launchd, or not UTF-8) LC_CTYPE is fallbackLocale().
  function withLocale(cmd, opts) {
    if (!LOCALE_TOOLS.has(path.basename(String(cmd)))) return opts;
    const localeEnv = { ...(opts?.env ?? env) };
    const all = localeEnv.LC_ALL;
    delete localeEnv.LC_ALL;
    localeEnv.LC_TIME = "C";
    localeEnv.LC_NUMERIC = "C";
    if (!localeEnv.LC_CTYPE) {
      if (UTF8_LOCALE.test(all || "")) localeEnv.LC_CTYPE = all;
      else if (!UTF8_LOCALE.test(localeEnv.LANG || "")) localeEnv.LC_CTYPE = os.fallbackLocale();
    }
    return { ...opts, env: localeEnv };
  }

  // child_process.execFile's own signature (callback optional), so a callback
  // site switches without changing its timing or its error's shape.
  function exec(cmd, args = [], opts = {}, callback) {
    if (typeof opts === "function") {
      callback = opts;
      opts = {};
    }
    count(cmd);
    return execFile(resolveCommand(cmd), args, withLocale(cmd, opts || {}), callback);
  }
  // promisify(execFile)'s shape: {stdout, stderr}, or the error (with stdout,
  // stderr, code, killed) as the rejection.
  function execAsync(cmd, args = [], opts = {}) {
    return new Promise((resolve, reject) => {
      exec(cmd, args, opts, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stdout, stderr }));
        else resolve({ stdout, stderr });
      });
    });
  }
  function execSync(cmd, args = [], opts = {}) {
    count(cmd);
    return execFileSync(resolveCommand(cmd), args, withLocale(cmd, opts || {}));
  }
  function spawnTool(cmd, args = [], opts = {}) {
    count(cmd);
    return spawn(resolveCommand(cmd), args, opts);
  }

  const has = (key) => (caps ? caps.has(key) : null);
  const core = { exec, execAsync, execSync, spawn: spawnTool, resolveCommand, has, caps, env, fs, procRoot, selfPid };
  const os = platform === "darwin"
    ? createDarwinPlatform(core, { notifier, steer })
    : createLinuxPlatform(core, { subreapers });

  const PS_DEFAULTS = { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 };
  const processes = {
    // ps with the caller's args, under withLocale: a string (sync) or a
    // promise of one. A ps that fails throws/rejects with execFile's error.
    psSync(args, opts = {}) {
      return String(execSync("ps", args, { ...PS_DEFAULTS, ...opts }));
    },
    ps(args, opts = {}) {
      return execAsync("ps", args, { ...PS_DEFAULTS, ...opts }).then(({ stdout }) => String(stdout));
    },
    // Every process: `ps -axo <fields>`.
    listSync(fields, opts = {}) {
      return processes.psSync(["-axo", fields], opts);
    },
    list(fields, opts = {}) {
      return processes.ps(["-axo", fields], opts);
    },
    // The paths a pid holds open (lsof on darwin, /proc/<pid>/fd on linux).
    // Throws (rejects) when the pid cannot be read, as lsof's exit does. The
    // async one takes execFile's {timeout, signal} (4.12).
    openFilesSync: os.openFilesSync,
    openFiles: os.openFiles,
    // A pid's working directory, or null when it cannot be read.
    cwdSync: os.cwdSync,
    cwd: os.cwd,
    isNoTty,
    // ppid 1, or a subreaper an orphan of ours is reparented to (Linux).
    isOrphan(ppid) {
      const value = Number(ppid);
      return value === 1 || os.subreapers().has(value);
    },
  };

  // Which sqlite runs a query: the sqlite3 CLI when caps has it (or when there
  // are no caps: PATH decides, as before the adapter), else node:sqlite.
  let sqliteModule;
  function sqliteBackend() {
    if (!caps || has("sqlite3")) return "cli";
    if (sqliteModule === undefined) sqliteModule = (typeof nodeSqlite === "function" ? nodeSqlite() : nodeSqlite) ?? null;
    return sqliteModule?.DatabaseSync ? "node" : "cli";
  }
  function cliArgs(db, sql, { readonly = true, json = false, args = [] }) {
    return [...(readonly ? ["-readonly"] : []), ...(json ? ["-json"] : []), ...args, db, sql];
  }
  // node:sqlite stands in for the CLI: one statement, the same output shape
  // (formatSqliteRows), and `args` ignored (they are CLI flags). A failure
  // carries `stderr` (the message) and `status`: SQLite's primary result code
  // (errcode & 0xff), not an exit status (the sqlite3 CLI exits 1 for every
  // error). Only agent-recovery's cold-WAL retry reads it (14 CANTOPEN, 8
  // READONLY).
  function nodeQuery(db, sql, { readonly = true, json = false, timeout = 2000 }) {
    let database;
    try {
      database = new sqliteModule.DatabaseSync(db, { readOnly: readonly, timeout });
      if (readonly) database.exec("PRAGMA query_only=ON;");
      return formatSqliteRows(database.prepare(sql).all(), json);
    } catch (error) {
      if (Number.isInteger(error?.errcode)) error.status ??= error.errcode & 0xff;
      error.stderr ??= error.message;
      throw error;
    } finally {
      try {
        database?.close();
      } catch {
        /* closing a failed open */
      }
    }
  }
  function sqliteQuerySync(db, sql, opts = {}) {
    if (sqliteBackend() === "node") return nodeQuery(db, sql, opts);
    const { timeout = 2000, maxBuffer = 1024 * 1024, stdio = ["ignore", "pipe", "pipe"] } = opts;
    return String(execSync("sqlite3", cliArgs(db, sql, opts), { encoding: "utf8", timeout, maxBuffer, stdio }));
  }
  // `signal` (an AbortSignal) ends the CLI child like its timeout does; the
  // node:sqlite backend runs on the loop, so only an already-aborted one counts.
  async function sqliteQuery(db, sql, opts = {}) {
    const { timeout = 2000, maxBuffer = 1024 * 1024, signal } = opts;
    signal?.throwIfAborted();
    if (sqliteBackend() === "node") return nodeQuery(db, sql, opts);
    const { stdout } = await execAsync("sqlite3", cliArgs(db, sql, opts), { encoding: "utf8", timeout, maxBuffer, ...(signal ? { signal } : {}) });
    return String(stdout);
  }

  return Object.freeze({
    name: platform === "darwin" ? "darwin" : "linux",
    exec,
    execAsync,
    execSync,
    spawn: spawnTool,
    resolveCommand,
    spawnCounts: () => Object.fromEntries(counts),
    openUrl: os.openUrl,
    openApp: os.openApp,
    notify: os.notify,
    removeNotification: os.removeNotification,
    inhibitSleep: os.inhibitSleep,
    steerBrowserTab: os.steerBrowserTab,
    processes: Object.freeze(processes),
    sqliteBackend,
    sqliteQuerySync,
    sqliteQuery,
    fallbackLocale: os.fallbackLocale,
  });
}

let configured = null;
let fallback = null;

// server.js installs the boot's PLATFORM (built from CAPS) here, after its
// imports have evaluated (see the header: not config.js).
export function useDefaultPlatform(instance) {
  configured = instance;
}

// The boot's platform, or a caps-less one where server.js never installed it.
export function defaultPlatform() {
  return configured ?? (fallback ??= createPlatform());
}
