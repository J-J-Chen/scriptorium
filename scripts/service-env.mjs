// `node scripts/service-env.mjs`: which service and which instance the service
// scripts (server.sh, start.sh, stop.sh) manage, from one place (phase 1
// increment 1.5). Before it, the launchd label was a literal in five places and
// each script guessed the state dir and pid on its own.
//
//   --env
//     NAME='value' lines, single-quoted ('\'' inside), for the scripts to eval:
//     LABEL STATE_DIR PORT ROOT_DIR LOG_DIR PLIST PLIST_WORKDIR MODE, and
//     nothing else on stdout. LABEL is config.js's SERVICE_LABEL
//     (SCRIPTORIUM_SERVICE_LABEL from the shell or an env file, else
//     local.scriptorium). PLIST is $HOME/Library/LaunchAgents/<LABEL>.plist.
//     When it exists, its EnvironmentVariables (plutil -convert json) supply
//     PORT, STATE_DIR (either spelling) and MODE unless the shell set them
//     explicitly (app terminals never carry them: config/child-env.js childEnv),
//     and PLIST_WORKDIR is its WorkingDirectory ('' without a plist). A plist
//     that names no state dir gets the default state dir of the checkout IT
//     runs (its ProgramArguments' server.js, else its WorkingDirectory), not
//     this checkout's: a worktree's scripts then name the service's real
//     state dir. MODE is the mode that service resolves (config.js
//     resolveInstanceMode). LOG_DIR is STATE_DIR/logs (direct-mode server.log).
//     Any failure: exit 1 with the reason on stderr and nothing on stdout, so a
//     script's `out="$(… --env)" || exit 1` never evals half an answer.
//
//   --daemons [STATE_DIR]
//     "<pid> <rssKB>" per ptyhost daemon of this user whose own state dir is
//     STATE_DIR: its --transcript is STATE_DIR/transcripts/…, else its --sock
//     is STATE_DIR/ptyhost/… (leak-monitor.js's rule; a long state dir's
//     daemons name a /tmp socket alias, but their --transcript still names the
//     dir). Never mere containment: stop --all kills what this lists, and
//     another instance's daemon may name STATE_DIR in its --cwd. Default:
//     --env's STATE_DIR.
//
//   --lock STATE_DIR [ROOT_DIR]
//     The instance lock (instance-lock.js) as LOCK_* lines for the scripts to
//     eval: LOCK_SOURCE lock|legacy-pidfile|none, LOCK_STATE
//     live|stale|unreadable|none (live: holderState's test, so a recycled pid
//     is stale), LOCK_PID, LOCK_PORT, LOCK_ROOT, LOCK_MODE, LOCK_BOOT_ID,
//     LOCK_STARTED_AT and LOCK_HERE (1 when the holder's root is ROOT_DIR,
//     compared by realpath). With no lock file, ROOT_DIR's legacy
//     .logs/report-viewer.pid (written by start.sh before 1.5; read for one
//     release): live when that pid runs a server.js, its root the pid's cwd
//     (the old start.sh cd'd into the checkout first).
//
//   --install (scripts/service.sh install, phase 1 increment 1.5b)
//     Its request on stdin, NUL-terminated name=value records (nothing in
//     argv: an --env value can be long, and a long node argv element is
//     killed on some machines): label, port, state-dir, node, keepalive (1|0),
//     lang (the installer's LANG: one ending in UTF-8 becomes the plist's
//     SCRIPTORIUM_TERMINAL_LOCALE unless an --env names that knob; phase 1
//     increment 1.7), env (K=V, repeatable, in order) and out. Prints LABEL
//     PLIST ROOT_DIR STATE_DIR LOG_DIR PORT ERR_LOG NODE lines for the script
//     to eval (NODE: the node the plist runs, a stable link for a versioned
//     one, with a note or a warning on stderr: chooseNodeBinary); with `out`
//     (service.sh's temp file beside the plist) it also writes the plist
//     there, 0600. A request it refuses (checkInstallRequest: a credential key
//     or a secret-shaped value, a key the installer owns, two spellings of one
//     knob, a bad label or port) is exit 1 with every reason on stderr,
//     nothing on stdout and nothing written.
//
// renderLaunchAgentPlist, checkInstallRequest, installerLocale and
// chooseNodeBinary are exports a probe calls directly (the last reads the
// filesystem through seams);
// resolveServiceEnv (--env's record) and launchedInstance (a job's checkout and
// state dir) are scripts/update-env.mjs's (5.10c): importing
// this file runs nothing (the CLI runs only as the main module). In the CLI,
// console.log/info/debug go to stderr before config.js evaluates, so a module's
// log line can never reach the eval. --env, --daemons and --lock are read-only:
// they read the plist, the lock and ps, and never write, signal or start
// anything; --install writes only its `out` file.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../src/server/core/shell.js";

const USAGE = [
  "usage: node scripts/service-env.mjs --env",
  "       node scripts/service-env.mjs --daemons [STATE_DIR]",
  "       node scripts/service-env.mjs --lock STATE_DIR [ROOT_DIR]",
  "       node scripts/service-env.mjs --install < NUL-terminated name=value records",
].join("\n");
const ENV_NAMES = Object.freeze(["LABEL", "STATE_DIR", "PORT", "ROOT_DIR", "LOG_DIR", "PLIST", "PLIST_WORKDIR", "MODE"]);

// Which instance keys the shell set explicitly (non-empty, either spelling),
// recorded before config.js drops MODE from process.env.
const setInShell = (...names) => names.some((name) => (process.env[name] ?? "") !== "");
const SHELL_SET = Object.freeze({
  PORT: setInShell("PORT"),
  STATE_DIR: setInShell("SCRIPTORIUM_STATE_DIR", "REPORT_VIEWER_STATE_DIR"),
  MODE: setInShell("SCRIPTORIUM_MODE", "REPORT_VIEWER_MODE"),
});

class ServiceEnvError extends Error {}
const fail = (message) => {
  throw new ServiceEnvError(message);
};

// One shell word per value: shellQuote (src/server/core/shell.js) single-quotes
// it, each ' as '\''.

function assignments(record, names = Object.keys(record)) {
  return names.map((name) => `${name}=${shellQuote(record[name] ?? "")}\n`).join("");
}

// The plist as JSON (plutil reads XML and binary plists alike), or null when
// there is none. Only on macOS: elsewhere there is no launchd to run it.
function readPlist(file) {
  if (process.platform !== "darwin" || !fs.existsSync(file)) return null;
  let text;
  try {
    text = execFileSync("plutil", ["-convert", "json", "-o", "-", "--", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    });
  } catch (error) {
    fail(`cannot read ${file} with plutil: ${String(error?.stderr || error?.message || error).trim()}`);
  }
  let plist;
  try {
    plist = JSON.parse(text);
  } catch {
    fail(`${file} did not convert to JSON`);
  }
  if (!plist || typeof plist !== "object" || Array.isArray(plist)) fail(`${file} is not a plist dictionary`);
  return plist;
}

// The checkout a plist runs: its server.js argument's checkout (relative to
// WorkingDirectory, launchd's cwd for the job), else WorkingDirectory.
function plistCheckout(plist, workdir, findRepoRoot) {
  const args = Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments : [];
  const entry = args.slice(1).find((arg) => typeof arg === "string" && /(?:^|\/)server\.js$/.test(arg));
  const start = entry ? path.dirname(path.resolve(workdir, entry)) : workdir;
  try {
    return findRepoRoot(start);
  } catch {
    return start;
  }
}

// A launchd job's instance, as that job's config.js resolves it: the checkout it
// runs (plistCheckout), its env as launched (`launched`, strings), the env view,
// its default state dir and its state dir. `plist` is the plist's dictionary,
// or anything in its shape (ProgramArguments, WorkingDirectory,
// EnvironmentVariables): scripts/update-env.mjs reads a loaded job's
// `launchctl print` into it (phase 5 increment 5.10c). Two different spellings
// of an isolation key would crash the job at load, so they throw here too
// (resolveConfig, naming both); elsewhere the canonical spelling wins, and
// `overridden` names the overridden spellings.
export async function launchedInstance(plist) {
  const config = await import("../config.js");
  const { findRepoRoot } = await import("../config/paths.js");
  const { envView, resolveConfig } = await import("../config/load.js");
  const { SCHEMA } = await import("../config/schema.js");
  const vars = plist.EnvironmentVariables && typeof plist.EnvironmentVariables === "object" ? plist.EnvironmentVariables : {};
  const launched = Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, String(value)]));
  const resolved = resolveConfig({ processEnv: launched, fileEnv: {}, settings: {}, schema: SCHEMA });
  const overridden = resolved.diagnostics.filter((d) => d.code === "conflict").map((d) => d.env);
  const view = envView(SCHEMA, resolved);
  const cwd = (typeof plist.WorkingDirectory === "string" && plist.WorkingDirectory) || "/";
  const checkout = plistCheckout(plist, cwd, findRepoRoot);
  const defaultStateDir = config.resolveDefaultStateDir({
    rootDir: checkout,
    platform: process.platform,
    home: os.homedir(),
    env: view,
    readdir: (dir) => fs.readdirSync(dir),
    isFile: (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
  }).dir;
  const stateDir = path.resolve(cwd, view.REPORT_VIEWER_STATE_DIR || defaultStateDir);
  return { checkout, launched, overridden, view, defaultStateDir, stateDir };
}

// --env's record, plus PLIST_CHECKOUT (the checkout the plist runs, '' without
// one), which --env does not print. Exported for scripts/update-env.mjs.
export async function resolveServiceEnv() {
  const config = await import("../config.js");

  const LABEL = config.SERVICE_LABEL;
  const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
  const plist = readPlist(PLIST);
  if (plist && plist.Label !== LABEL) {
    fail(`${PLIST} carries Label ${JSON.stringify(plist.Label ?? null)}, not ${LABEL}; make them match`);
  }
  const PLIST_WORKDIR = plist && typeof plist.WorkingDirectory === "string" ? plist.WorkingDirectory : "";

  let stateDir = config.STATE_DIR;
  let port = config.PORT;
  let modeRaw = config.INSTANCE_ENV.MODE;
  let plistCheckoutDir = "";
  if (plist) {
    // The service's env as launched, resolved as its config.js resolves it.
    const job = await launchedInstance(plist);
    if (job.overridden.length) console.error(`[config] the canonical spelling wins over a different legacy value: ${job.overridden.join(", ")}`);
    plistCheckoutDir = job.checkout;
    if (!SHELL_SET.STATE_DIR) stateDir = job.stateDir;
    if (!SHELL_SET.PORT) port = Number(job.view.PORT || 3777);
    if (!SHELL_SET.MODE) modeRaw = config.launchedText(job.launched, "MODE");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`PORT ${JSON.stringify(String(port))} is not a port number`);
  // 2.11: the mode follows the checkout the service runs (a linked worktree's
  // .git is a file), not its port or state dir.
  const { mode } = config.resolveInstanceMode({
    modeEnv: modeRaw,
    rootDir: plistCheckoutDir || config.ROOT_DIR,
    gitIsFile: (file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
  });
  return {
    LABEL,
    STATE_DIR: stateDir,
    PORT: String(port),
    ROOT_DIR: config.ROOT_DIR,
    LOG_DIR: path.join(stateDir, "logs"),
    PLIST,
    PLIST_WORKDIR,
    MODE: mode,
    PLIST_CHECKOUT: plistCheckoutDir,
  };
}

// ps of this user's processes, every command whole (-ww), C locale.
function psLines(fields) {
  return execFileSync("ps", ["-xww", "-o", fields], {
    encoding: "utf8",
    env: { PATH: process.env.PATH || "/bin:/usr/bin", LC_ALL: "C" },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10000,
  }).split("\n");
}

// Does `flag`'s value in a daemon argv start with `prefix`? The flag's FIRST
// occurrence: ptyhost-client.js puts --sock and --transcript before --cwd, so a
// terminal cwd can never stand in for them. Compared by prefix, not by an \S+
// capture, so a state dir with a space still matches.
function flagValueStartsWith(command, flag, prefix) {
  const at = command.indexOf(` ${flag} `);
  return at >= 0 && command.startsWith(prefix, at + flag.length + 2);
}

// A daemon belongs to the dir that holds its transcript (`--transcript
// <dir>/transcripts/<id>.log`), else its socket (`--sock <dir>/ptyhost/<id>.sock`),
// as leak-monitor.js classifyForeignTerminalHosts decides it. Not "names the
// dir anywhere": another instance's daemon carries `--cwd <terminal cwd>`,
// which may lie inside this dir (a workspace under $STATE_DIR/workspaces), and
// a dir nested in this one names it as a prefix. Leak-monitor may test plain
// containment because there a match means "live, never kill"; here a match
// means stop --all kills it.
function daemonsOf(stateDir, lines) {
  const inside = path.resolve(stateDir) + path.sep;
  const out = [];
  for (const line of lines) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid) continue;
    const command = m[3];
    if (!/(?:^|\s)\S*ptyhost\.js(?:\s|$)/.test(command) || !/\s--sock\s/.test(command)) continue;
    const ours = command.includes(" --transcript ")
      ? flagValueStartsWith(command, "--transcript", `${inside}transcripts/`)
      : flagValueStartsWith(command, "--sock", `${inside}ptyhost/`);
    if (!ours) continue;
    out.push({ pid: Number(m[1]), rssKb: Number(m[2]) });
  }
  return out;
}

const realpathOr = (dir) => {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
};

// A pid's cwd: /proc on Linux, else lsof ("" when neither answers).
function pidCwd(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    /* no /proc: ask lsof */
  }
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    const line = out.split("\n").find((l) => l.startsWith("n"));
    return line ? line.slice(1) : "";
  } catch {
    return "";
  }
}

function psCommand(pid) {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      env: { PATH: process.env.PATH || "/bin:/usr/bin", LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return "";
  }
}

async function readLockRecord(stateDir, rootDir) {
  const { INSTANCE_LOCK_FILE, holderState } = await import("../instance-lock.js");
  const record = {
    LOCK_SOURCE: "none", LOCK_STATE: "none", LOCK_PID: "", LOCK_PORT: "", LOCK_ROOT: "", LOCK_MODE: "",
    LOCK_BOOT_ID: "", LOCK_STARTED_AT: "", LOCK_HERE: "0",
  };
  const here = (root) => (rootDir && root && realpathOr(root) === realpathOr(rootDir) ? "1" : "0");
  const lockPath = path.join(path.resolve(stateDir), INSTANCE_LOCK_FILE);
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (stat) {
    record.LOCK_SOURCE = "lock";
    let holder = null;
    try {
      holder = stat.isFile() ? JSON.parse(fs.readFileSync(lockPath, "utf8")) : null;
    } catch {
      holder = null;
    }
    if (!holder || typeof holder !== "object" || !Number.isInteger(holder.pid) || holder.pid <= 0) {
      record.LOCK_STATE = "unreadable";
      return record;
    }
    const text = (value) => (value === undefined || value === null ? "" : String(value));
    Object.assign(record, {
      LOCK_STATE: holderState(holder) === "live" ? "live" : "stale",
      LOCK_PID: String(holder.pid),
      LOCK_PORT: text(holder.port),
      LOCK_ROOT: text(holder.root),
      LOCK_MODE: text(holder.mode),
      LOCK_BOOT_ID: text(holder.bootId),
      LOCK_STARTED_AT: text(holder.startedAt),
      LOCK_HERE: here(holder.root),
    });
    return record;
  }
  if (!rootDir) return record;
  let pidText;
  try {
    pidText = fs.readFileSync(path.join(rootDir, ".logs", "report-viewer.pid"), "utf8").trim();
  } catch {
    return record;
  }
  record.LOCK_SOURCE = "legacy-pidfile";
  if (!/^[1-9]\d*$/.test(pidText)) {
    record.LOCK_STATE = "unreadable";
    return record;
  }
  const live = psCommand(pidText).includes("server.js");
  const cwd = live ? pidCwd(pidText) : "";
  Object.assign(record, { LOCK_STATE: live ? "live" : "stale", LOCK_PID: pidText, LOCK_ROOT: cwd, LOCK_HERE: here(cwd) });
  return record;
}

// ---- The LaunchAgent plist (phase 1 increment 1.5b) -------------------------
// service.sh install writes it; server.sh status names a plist without the
// marker KEY "hand-made", and service.sh install/uninstall refuse to replace or
// remove one. A key, not only a comment: PlistBuddy and plutil rewrite a plist
// whole and keep its keys, never its comments.
export const GENERATOR_MARKER_KEY = "ScriptoriumGenerator";
export const GENERATOR_MARKER = "scripts/service.sh install";
const GENERATOR_COMMENT =
  `Generated by scriptorium's ${GENERATOR_MARKER}. Edit it, then run scripts/service.sh reload; ` +
  `keep the ${GENERATOR_MARKER_KEY} key (install and uninstall look for it).`;

// One string as XML text: & < > " ' as entities, CR as a character reference
// (an XML parser turns a raw CR into LF). XML 1.0 has no form at all for the
// other C0 controls, U+FFFE/U+FFFF or a lone surrogate, so those throw.
function xmlText(value, what) {
  const text = String(value);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0xfffe || code === 0xffff) {
      throw new TypeError(`${what} holds a character a plist cannot carry (U+${code.toString(16).toUpperCase().padStart(4, "0")})`);
    }
  }
  if (typeof text.isWellFormed === "function" && !text.isWellFormed()) throw new TypeError(`${what} holds a lone surrogate`);
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;").replace(/\r/g, "&#13;");
}

// The LaunchAgent plist (XML) for a server: Label, the generator marker key
// (and a comment saying how to edit it), ProgramArguments, WorkingDirectory,
// EnvironmentVariables (`env`: an object or [key, value] pairs, in order),
// RunAtLoad, KeepAlive (left out with keepAlive:false: a probe's job must not
// be restarted behind its teardown) and the two log paths. Pure; every string
// is escaped, and one XML cannot carry throws a TypeError.
export function renderLaunchAgentPlist({
  label, program, workingDirectory, env = {}, keepAlive = true, stdoutPath, stderrPath, generator = GENERATOR_MARKER,
} = {}) {
  const need = (value, what) => {
    if (typeof value !== "string" || !value) throw new TypeError(`renderLaunchAgentPlist: ${what} must be a non-empty string`);
    return value;
  };
  if (!Array.isArray(program) || !program.length) throw new TypeError("renderLaunchAgentPlist: program must be a non-empty array");
  const key = (name) => `\t<key>${xmlText(name, "a key")}</key>`;
  const string = (value, what, indent = "\t") => `${indent}<string>${xmlText(need(value, what), what)}</string>`;
  const pairs = Array.isArray(env) ? env : Object.entries(env);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    `<!-- ${GENERATOR_COMMENT} -->`,
    '<plist version="1.0">',
    "<dict>",
    key("Label"), string(label, "label"),
    key(GENERATOR_MARKER_KEY), string(generator, "generator"),
    key("ProgramArguments"), "\t<array>",
    ...program.map((arg, i) => string(arg, `program[${i}]`, "\t\t")),
    "\t</array>",
    key("WorkingDirectory"), string(workingDirectory, "workingDirectory"),
    key("EnvironmentVariables"), "\t<dict>",
    ...pairs.flatMap(([name, value]) => [
      `\t\t<key>${xmlText(need(name, "an env name"), "an env name")}</key>`,
      `\t\t<string>${xmlText(String(value ?? ""), `env ${name}`)}</string>`,
    ]),
    "\t</dict>",
    key("RunAtLoad"), "\t<true/>",
    ...(keepAlive ? [key("KeepAlive"), "\t<true/>"] : []),
    key("StandardOutPath"), string(stdoutPath, "stdoutPath"),
    key("StandardErrorPath"), string(stderrPath, "stderrPath"),
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

// Value shapes install refuses in --env (Slack, GitHub, Anthropic and AWS key
// prefixes, each starting a token): a plist is a plain file, and a credential
// belongs in .env.local (the primary reads it there) or the app's Connect.
const SECRET_SHAPES = Object.freeze([
  ["a Slack token (xox?-)", /(?:^|[^A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]/],
  ["a GitHub token (ghp_ / github_pat_)", /(?:^|[^A-Za-z0-9])(?:ghp|github_pat)_[A-Za-z0-9_]/],
  ["an Anthropic key (sk-ant-)", /(?:^|[^A-Za-z0-9])sk-ant-[A-Za-z0-9_-]/],
  ["an AWS access key (AKIA)", /(?:^|[^A-Za-z0-9])AKIA[0-9A-Z]{12}/],
]);
export function secretShape(value) {
  return SECRET_SHAPES.find(([, shape]) => shape.test(String(value)))?.[0] ?? null;
}

// Dirs whose node is one version's: a plist pins its ProgramArguments[0] for
// good, so upgrading (Homebrew's Cellar/<formula>/<version>), switching or
// removing that version stops the service.
const VERSIONED_NODE_DIRS = Object.freeze([
  ["Homebrew's versioned Cellar dir", /\/Cellar\/[^/]+\/[^/]+\//],
  [
    "a version manager's dir",
    /\/(?:\.nvm|\.volta|\.asdf|\.fnm|\.nodenv|\.n)\/|\/fnm\/node-versions\/|\/(?:mise|rtx)\/installs\/|\/n\/versions\//,
  ],
]);
const versionedKind = (file) => VERSIONED_NODE_DIRS.find(([, shape]) => shape.test(file))?.[0] ?? null;

// The node binary a plist should run, given `found` (`command -v node`): found
// itself unless it lies in a versioned dir. Then the first stable link to the
// SAME binary (by realpath): a PATH dir's node that is not versioned itself,
// else the Homebrew prefix's bin/node or opt/<formula>/bin/node, else
// /opt/homebrew/bin/node or /usr/local/bin/node. None: `found`, with a warning.
// `realpath` and `isExecutable` are seams (fs by default); never throws.
// Returns { node, note, warning } (note/warning "" when there is nothing to say).
export function chooseNodeBinary(found, {
  pathDirs = [],
  realpath = (file) => fs.realpathSync(file),
  isExecutable = (file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  },
} = {}) {
  const kind = versionedKind(found);
  if (!kind) return { node: found, note: "", warning: "" };
  const real = (file) => {
    try {
      return realpath(file);
    } catch {
      return null;
    }
  };
  const target = real(found);
  const cellar = /^(.*)\/Cellar\/([^/]+)\/[^/]+\//.exec(found);
  const candidates = [
    ...pathDirs.filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, "node")),
    ...(cellar ? [path.join(cellar[1], "bin", "node"), path.join(cellar[1], "opt", cellar[2], "bin", "node")] : []),
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
  ];
  const stable = target && candidates.find((file) => !versionedKind(file) && isExecutable(file) && real(file) === target);
  if (stable) {
    return { node: stable, note: `Using ${stable}, a stable link to ${found} (${kind}): the plist keeps working across upgrades.`, warning: "" };
  }
  return {
    node: found,
    note: "",
    warning: `Warning: ${found} is in ${kind}, and no stable link to it is on PATH. The plist runs exactly this path, so ` +
      "upgrading, switching or removing that version stops the service; a stable node (e.g. Homebrew's /opt/homebrew/bin/node) is steadier.",
  };
}

const LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const ENV_NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KNOB_PREFIXES = ["SCRIPTORIUM_", "REPORT_VIEWER_"];
// Knobs install writes itself (either spelling), and the flag that sets each:
// an --env copy would be a second, possibly different, value.
const INSTALLER_KNOBS = Object.freeze({ MODE: "always primary", SERVICE_LABEL: "--label", STATE_DIR: "--state-dir" });
const knobSuffix = (name) => {
  const prefix = KNOB_PREFIXES.find((p) => name.startsWith(p) && name.length > p.length);
  return prefix ? name.slice(prefix.length) : null;
};
// The installer's LANG as the shells' locale (1.7): launchd sets no LANG, so
// the plist carries it as SCRIPTORIUM_TERMINAL_LOCALE when it ends in UTF-8
// (UTF-8 or utf8, any case: config.js resolveTerminalLocale's rule), else
// nothing (the server's own rule then gives en_US.UTF-8).
const UTF8_LOCALE_TAIL = /utf-?8$/i;
export function installerLocale(lang) {
  const text = typeof lang === "string" ? lang.trim() : "";
  return UTF8_LOCALE_TAIL.test(text) ? text : "";
}
// The plist's locale pair, or none: none when an --env sets that knob in either
// spelling (`seen`: checkInstallRequest's knob ids; two spellings would be two
// values) or the LANG is not UTF-8.
function localePairs(lang, seen) {
  const locale = seen.has("knob TERMINAL_LOCALE") ? "" : installerLocale(lang);
  return locale ? [["SCRIPTORIUM_TERMINAL_LOCALE", locale]] : [];
}

// One install request, checked. `records`: [name, value] pairs (service.sh's
// flags). Facts come in: `secretKeys` (every spelling of the schema's secret
// rows: config/secrets.js credentialSpellings), the defaults, `rootDir`, `home`,
// `cwd`. Returns { problems, plan, xml }: every reason it refuses (values never
// quoted), else the plan (LABEL PLIST ROOT_DIR STATE_DIR LOG_DIR PORT ERR_LOG
// NODE) and the plist. Pure.
export function checkInstallRequest(records, { secretKeys, defaultLabel, defaultStateDir, defaultPort, rootDir, home, cwd }) {
  const problems = [];
  const one = {};
  const env = [];
  for (const [name, value] of records) {
    if (name === "env") {
      env.push(value);
    } else if (["label", "port", "state-dir", "node", "keepalive", "lang", "out"].includes(name) && !(name in one)) {
      one[name] = value;
    } else {
      problems.push(`unexpected request field ${JSON.stringify(name)}`);
    }
  }
  const label = one.label ?? defaultLabel;
  if (!LABEL_SHAPE.test(label)) problems.push(`label ${JSON.stringify(label.slice(0, 80))} is not a launchd label (letters, digits, "." and "-")`);
  const portText = one.port ?? String(defaultPort);
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
  if (!(port >= 1 && port <= 65535)) problems.push(`port ${JSON.stringify(portText.slice(0, 20))} is not a port number (1-65535)`);
  if (one["state-dir"] === "") problems.push("--state-dir is empty");
  const stateDir = one["state-dir"] ? path.resolve(cwd, one["state-dir"]) : defaultStateDir;
  const node = one.node ?? "";
  if (!path.isAbsolute(node)) problems.push("no absolute node binary to run the server with");
  if (one.keepalive !== undefined && one.keepalive !== "0" && one.keepalive !== "1") problems.push("keepalive must be 0 or 1");

  const extra = [];
  const seen = new Map(); // a knob's suffix (or a plain name) -> the spelling given first
  const envLocal = path.join(rootDir, ".env.local");
  env.forEach((pair, i) => {
    // A malformed pair is never echoed: it may be a pasted secret.
    const at = pair.indexOf("=");
    const name = at > 0 ? pair.slice(0, at) : "";
    const value = pair.slice(at + 1);
    if (!ENV_NAME_SHAPE.test(name)) {
      problems.push(`--env #${i + 1} is not NAME=value (a name of letters, digits and _)`);
      return;
    }
    const suffix = knobSuffix(name);
    const id = suffix ? `knob ${suffix}` : name;
    const owner = suffix ? INSTALLER_KNOBS[suffix] : name === "PORT" ? "--port" : null;
    if (secretKeys.includes(name)) {
      problems.push(`--env ${name} is a credential: keep it in ${envLocal} (the primary reads it there) or Connect it in the app, never in a plist`);
    } else if (owner) {
      problems.push(`--env ${name}: the installer writes it (${owner})`);
    } else if (seen.has(id)) {
      problems.push(seen.get(id) === name ? `--env ${name} is given twice` : `--env ${name} and ${seen.get(id)} are one knob; pass one spelling`);
    }
    if (!seen.has(id)) seen.set(id, name);
    const shape = secretShape(value);
    if (shape) problems.push(`--env ${name}'s value looks like ${shape}: keep secrets in ${envLocal}, never in a plist`);
    extra.push([name, value]);
  });

  const logDir = path.join(stateDir, "logs");
  const plan = {
    LABEL: label,
    PLIST: path.join(home, "Library", "LaunchAgents", `${label}.plist`),
    ROOT_DIR: rootDir,
    STATE_DIR: stateDir,
    LOG_DIR: logDir,
    PORT: String(port),
    ERR_LOG: path.join(logDir, "service.err.log"),
    NODE: node,
  };
  // The installer's UTF-8 LANG as the terminals' locale (localePairs), then
  // PATH: the node binary's dir first (the server's children run `node`),
  // then the system dirs; an --env PATH replaces it.
  const base = [
    ["PORT", String(port)],
    ["SCRIPTORIUM_MODE", "primary"],
    ["SCRIPTORIUM_SERVICE_LABEL", label],
    ...(one["state-dir"] ? [["SCRIPTORIUM_STATE_DIR", stateDir]] : []),
    ...localePairs(one.lang, seen),
    ["PATH", `${path.dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`],
  ];
  const vars = new Map(base);
  for (const [name, value] of extra) vars.set(name, value);
  let xml = "";
  if (!problems.length) {
    try {
      xml = renderLaunchAgentPlist({
        label,
        program: [node, path.join(rootDir, "server.js")],
        workingDirectory: rootDir,
        env: [...vars],
        keepAlive: one.keepalive !== "0",
        stdoutPath: path.join(logDir, "service.out.log"),
        stderrPath: plan.ERR_LOG,
      });
    } catch (error) {
      problems.push(String(error?.message || error));
    }
  }
  return { problems, plan, xml, out: one.out ?? "" };
}

// --install: the request from stdin, the facts from config.js. The node record
// is `command -v node`; chooseNodeBinary swaps a versioned one for a stable
// link (NODE in the plan), and only the plan call (no `out`) says so on stderr.
async function installRequest() {
  const config = await import("../config.js");
  const { SCHEMA } = await import("../config/schema.js");
  const { credentialSpellings } = await import("../config/secrets.js");
  const records = fs.readFileSync(0, "utf8").split("\0").filter((record, i, all) => record !== "" || i < all.length - 1)
    .map((record) => {
      const at = record.indexOf("=");
      return at < 0 ? [record, ""] : [record.slice(0, at), record.slice(at + 1)];
    });
  const nodeRecord = records.find(([name]) => name === "node");
  if (nodeRecord && path.isAbsolute(nodeRecord[1])) {
    const { node, note, warning } = chooseNodeBinary(nodeRecord[1], { pathDirs: String(process.env.PATH || "").split(path.delimiter) });
    nodeRecord[1] = node;
    if (!records.some(([name]) => name === "out")) {
      if (note) console.error(note);
      if (warning) console.error(warning);
    }
  }
  const { problems, plan, xml, out } = checkInstallRequest(records, {
    secretKeys: credentialSpellings(SCHEMA),
    defaultLabel: config.SERVICE_LABEL,
    defaultStateDir: config.DEFAULT_STATE_DIR,
    defaultPort: SCHEMA.find((row) => row.key === "server.port")?.default ?? 3777,
    rootDir: config.ROOT_DIR,
    home: os.homedir(),
    cwd: process.cwd(),
  });
  if (problems.length) fail(`refusing to install:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  if (out) {
    fs.writeFileSync(out, xml, { mode: 0o600 });
    fs.chmodSync(out, 0o600);
  }
  return plan;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "--env" && rest.length === 0) {
    process.stdout.write(assignments(await resolveServiceEnv(), ENV_NAMES));
    return;
  }
  if (command === "--install" && rest.length === 0) {
    process.stdout.write(assignments(await installRequest()));
    return;
  }
  if (command === "--daemons" && rest.length <= 1) {
    const stateDir = rest[0] || (await resolveServiceEnv()).STATE_DIR;
    const daemons = daemonsOf(stateDir, psLines("pid=,rss=,command="));
    process.stdout.write(daemons.map((d) => `${d.pid} ${d.rssKb}\n`).join(""));
    return;
  }
  if (command === "--lock" && rest.length >= 1 && rest.length <= 2 && rest[0]) {
    process.stdout.write(assignments(await readLockRecord(rest[0], rest[1] || "")));
    return;
  }
  console.error(USAGE);
  process.exitCode = 2;
}

// Realpaths on both sides (as restart-preflight.js): a symlinked path still runs
// the CLI, and an import from a probe never does.
function isMainModule() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  for (const name of ["log", "info", "debug"]) console[name] = (...args) => console.error(...args);
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const reason = error instanceof ServiceEnvError ? error.message : String(error?.message || error);
    console.error(`service-env: ${reason}`);
    process.exitCode = 1;
  }
}
