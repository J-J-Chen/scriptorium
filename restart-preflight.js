// restart-preflight.js — refuse a restart that would boot a broken server.
// launchd's KeepAlive turns a server that dies at load into a crash loop, and
// the old process is already gone by then. So every restart entry point runs
// these checks first, while the old server keeps serving, through the TARGET
// checkout's copy of this file's CLI
// (`<plist node> <app dir>/restart-preflight.js <app dir>`), so the checks
// always match the code they check:
//   - POST /api/server/restart (createRestartRoute below, mounted by server.js,
//     via runTargetPreflight)
//   - scripts/server.sh restart and scripts/start.sh (scripts/preflight.sh)
// Both run the checks under the LaunchAgent plist's EnvironmentVariables
// (overlayLaunchAgentEnv, phase 1 increment 1.5): the env launchd hands the
// new server, so a spelling conflict the plist introduces (config.js refuses two
// different spellings of an isolation key at load) is refused here instead of
// crash-looping under KeepAlive.
//
// `node server.js --import-check` parses server.js, links and evaluates its whole
// import graph, then exits at the first statement after the imports (server.js):
// it catches syntax errors in any module, a missing export or module, and a throw
// at module load. It stops before the shim rewrite, the store restores and
// listen, and the dependencies' load-time effects are read-only (config.js's env
// load, existsSync probes). `node --check` alone is NOT enough: it passes a
// missing named export. The spawned entries ptyhost.js and
// claude-session-runner.js carry the same exit, so their own graphs (the
// inference gateway included) are linked and evaluated too; claude-session-hook.js
// imports node built-ins and the pure config/env.js (for rawEnv) and gets
// `--check`. Those two are the cswap-accounts plugin's root entries (3.18):
// `optional` rows, skipped when their file AND their plugin's manifest are
// absent (a published tree leaves both out, .gitattributes export-ignore); with
// the plugin present a missing entry still runs and is refused.
//
// An entry WITHOUT that exit would not be checked, it would run: `node server.js
// --import-check` on a server.js that predates the flag is a full boot (shim
// rewrite, store restores, listen) against whatever state the env points at. The
// checks and the target can come from different versions (a target with no copy
// of this file is checked by the caller's copy: the route's in-memory one, or
// scripts/preflight.sh's checkout's), so runCheck reads each entry first and
// refuses, without running it, unless the file has IMPORT_CHECK_EXIT as a line
// of its own with nothing but imports and comments above it.
//
// Before those, three checks of the install itself, listed first so a stale
// node_modules or an old node is reported as that, not as the
// ERR_MODULE_NOT_FOUND or NODE_MODULE_VERSION error it causes in an import. Each
// failure carries a `remedy` (the CLI prints it, the route returns it, the
// Restart button shows it):
//   - node version: package.json `engines.node` (`>=x.y.z` only) against the
//     node binary the server will run under
//   - installed dependencies: package-lock.json's production entries for this
//     platform against node_modules/.package-lock.json, npm's record of what it
//     installed (none there, another package manager: a warning, not a refusal)
//   - native terminal module: that node, in a child, loads the pty package
//     ptyhost.js imports, and on darwin needs its spawn-helper executable
//
// After a pass, one more look that only ever WARNS (phase 5 increment 5.12):
// running terminals whose ptyhost daemon speaks a protocol outside the TARGET
// tree's range would stay read-only after the restart (hostProtocolWarnings).
//
// Not caught: errors in the entries' bodies (after the imports). Import-free leaf
// (node built-ins only), so the CLI stays standalone.
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const IMPORT_CHECK_FLAG = "--import-check";
// This file's name in every checkout, as scripts/preflight.sh spells it.
const PREFLIGHT_CLI = "restart-preflight.js";
// The native terminal module check's child: `<node> restart-preflight.js
// --load-pty <app dir> <specifier>` (loadPtyPackage).
const LOAD_PTY_FLAG = "--load-pty";
// The CLI's `--plist <plist>`: run the checks under that LaunchAgent plist's
// EnvironmentVariables (scripts/preflight.sh passes it).
const PLIST_FLAG = "--plist";

// The statement every --import-check entry carries, verbatim on a line of its
// own, as its first statement after the imports. Positional (argv[2]), so a
// forwarded argument can never trip it: claude-session-runner.js passes the
// user's claude arguments through after its own --settings.
export const IMPORT_CHECK_EXIT = `if (process.argv[2] === "${IMPORT_CHECK_FLAG}") process.exit(0);`;

export const IMPORT_CHECKS = [
  { label: "server.js imports", args: ["server.js", IMPORT_CHECK_FLAG] },
  { label: "ptyhost.js imports", args: ["ptyhost.js", IMPORT_CHECK_FLAG] },
  { label: "claude-session-runner.js imports", args: ["claude-session-runner.js", IMPORT_CHECK_FLAG], file: "claude-session-runner.js", optional: true, plugin: "cswap-accounts" },
  { label: "claude-session-hook.js syntax", args: ["--check", "claude-session-hook.js"], file: "claude-session-hook.js", optional: true, plugin: "cswap-accounts" },
];

// Node's error output without the stack frames or its version trailer, capped:
// the first lines carry the file, the offending source line and the message.
export function summarizeCheckError(text, maxChars = 1500) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .filter((line) => !/^\s+at /.test(line) && !/^Node\.js v\d/.test(line));
  const summary = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary;
}

const IMPORT_FROM_END = /\bfrom\s*(["'])[^"']*\1\s*;?$/;
const IMPORT_NAMES = /^[\w$\s,{}*]*$/;

// The index of the first line above lines[exitIndex] that is not blank, a
// comment or part of an import declaration (exitIndex itself when the exit sits
// inside an unclosed import or block comment), or -1 when the exit is the
// file's first statement. A line scan, not a parse, so this file stays
// import-free: it accepts the import shapes the entries use (one line, a bare
// side-effect import, braces over several lines closing with `} from "…";`)
// and refuses anything else, which only ever fails safe (no run).
// probe-restart-preflight pins the real entries' headers with acorn.
function firstStatementAboveExit(lines, exitIndex) {
  let inImport = false;
  let inComment = false;
  for (let i = 0; i < exitIndex; i += 1) {
    let line = lines[i].trim();
    if (i === 0 && line.startsWith("#!")) continue;
    if (inComment) {
      const end = line.indexOf("*/");
      if (end < 0) continue;
      inComment = false;
      line = line.slice(end + 2).trim();
    }
    while (line.startsWith("/*")) {
      const end = line.indexOf("*/", 2);
      if (end < 0) {
        inComment = true;
        line = "";
      } else {
        line = line.slice(end + 2).trim();
      }
    }
    line = line.replace(/(^|[;,{\s])\/\/.*$/, "$1").trim();
    if (!line) continue;
    if (inImport) {
      if (IMPORT_FROM_END.test(line) && IMPORT_NAMES.test(line.replace(IMPORT_FROM_END, ""))) inImport = false;
      else if (!IMPORT_NAMES.test(line)) return i;
      continue;
    }
    if (/^import\s*(["'])[^"']*\1\s*;?$/.test(line)) continue;
    // `import` then a space, `{` or `*`: never import(…) or import.meta.
    const clause = /^import(?=[\s{*])(.*)$/.exec(line)?.[1];
    if (clause === undefined) return i;
    if (IMPORT_FROM_END.test(clause)) {
      if (!IMPORT_NAMES.test(clause.replace(IMPORT_FROM_END, ""))) return i;
    } else if (IMPORT_NAMES.test(clause)) {
      inImport = true;
    } else {
      return i;
    }
  }
  return inImport || inComment ? exitIndex : -1;
}

// Refuses ({ ok:false }) an --import-check entry that is missing, lacks
// IMPORT_CHECK_EXIT, or has anything but imports and comments above it,
// without running it; null when it is safe to run. Those fail under their own
// check name, "preflight support", so a target that predates the preflight is
// never reported as broken code.
async function verifyImportCheckExit(check, rootDir) {
  const entry = check.args[0];
  let source;
  try {
    source = await fsSync.promises.readFile(path.join(rootDir, entry), "utf8");
  } catch (error) {
    const detail = error?.code === "ENOENT" ? `${entry} is missing from ${rootDir}.` : `could not read ${entry}: ${error?.message || error}`;
    return { ok: false, label: check.label, error: detail };
  }
  const lines = source.split(/\r?\n/);
  const exitIndex = lines.indexOf(IMPORT_CHECK_EXIT);
  if (exitIndex < 0) {
    return {
      ok: false,
      label: "preflight support",
      error:
        `${entry} in ${rootDir} has no --import-check exit: that code predates the restart ` +
        "preflight, and checking it would start it. Nothing was run. To restart onto it " +
        "anyway, run launchctl kickstart -k yourself (it skips the check).",
    };
  }
  const stray = firstStatementAboveExit(lines, exitIndex);
  if (stray < 0) return null;
  return {
    ok: false,
    label: "preflight support",
    error:
      `${entry} in ${rootDir} has code above its --import-check exit (line ${stray + 1}): ` +
      "only imports may come before it, or checking the file would run that code. Nothing was run.",
  };
}

// Per check; the checks run concurrently, so this also bounds the CLI's run.
const CHECK_TIMEOUT_MS = 60000;
// The native terminal module child's own bound (under CHECK_TIMEOUT_MS).
const NATIVE_TIMEOUT_MS = 10000;
const formatTimeout = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`);

function execNode(nodeBin, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    execFile(
      nodeBin,
      args,
      { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

const readJson = async (file) => JSON.parse(await fsSync.promises.readFile(file, "utf8"));
const exists = (file) => fsSync.promises.access(file).then(() => true, () => false);

// `>=x`, `>=x.y` or `>=x.y.z`; any other engines range is not checked.
const ENGINES_MIN = /^>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;

async function checkNodeVersion({ rootDir, nodeBin, env, timeoutMs }) {
  let engines;
  try {
    engines = (await readJson(path.join(rootDir, "package.json")))?.engines?.node;
  } catch {
    return { ok: true };
  }
  const match = typeof engines === "string" ? ENGINES_MIN.exec(engines.trim()) : null;
  if (!match) return { ok: true };
  const wanted = match.slice(1, 4).map((part) => Number(part || 0));
  const { error, stdout } = await execNode(nodeBin, ["--version"], { cwd: rootDir, env, timeoutMs });
  const version = error ? null : /^v?(\d+)\.(\d+)\.(\d+)/.exec(stdout.trim())?.slice(1, 4).map(Number);
  if (!version) {
    const why = error?.killed ? `timed out after ${formatTimeout(timeoutMs)}` : error?.message || stdout.trim();
    return { ok: false, error: `could not read the version of ${nodeBin}: ${why}` };
  }
  const at = version.findIndex((part, i) => part !== wanted[i]);
  if (at < 0 || version[at] > wanted[at]) return { ok: true };
  const nvmrc = (await exists(path.join(rootDir, ".nvmrc"))) ? " (see .nvmrc)" : "";
  return {
    ok: false,
    error: `${nodeBin} is Node ${version.join(".")}; package.json engines.node wants ${engines.trim()}.`,
    remedy: `install Node ≥ ${match.slice(1).filter(Boolean).join(".")}${nvmrc}`,
  };
}

// npm's os/cpu lists: a `!name` entry excludes that name; plain entries, if
// any, are the only names allowed.
function platformMatches(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  if (list.includes(`!${value}`)) return false;
  const allowed = list.filter((name) => !String(name).startsWith("!"));
  return allowed.length === 0 || allowed.includes(value);
}

const MAX_LISTED_PACKAGES = 5;

const depNames = (entry) => Object.keys({ ...entry?.dependencies, ...entry?.optionalDependencies });

// The lock entries that must be PRESENT: whatever package.json's dependencies
// and optionalDependencies reach through each entry's own, each name found the
// way node finds it (the nearest node_modules up the tree; a link followed to
// its target). npm ci prunes an entry nothing reaches (the lock still lists a
// dependency package.json dropped), so its absence is no fault. Peer edges are
// not followed: npm leaves optional peers out, and legacy-peer-deps every peer,
// so following them could demand what npm ci never installs. `missing`:
// package.json's names the lock lacks.
function reachableLockKeys(packages, manifest) {
  const find = (from, name) => {
    for (let base = from; ; ) {
      const key = `${base ? `${base}/` : ""}node_modules/${name}`;
      if (packages[key]) return key;
      if (!base) return null;
      const at = base.lastIndexOf("/node_modules/");
      base = at < 0 ? "" : base.slice(0, at);
    }
  };
  const keys = new Set();
  const missing = [];
  const queue = [];
  const reach = (key) => {
    if (keys.has(key)) return;
    keys.add(key);
    const entry = packages[key];
    const from = entry?.link && typeof entry.resolved === "string" ? entry.resolved : key;
    if (from !== key) keys.add(from);
    queue.push([from, packages[from]]);
  };
  for (const name of depNames(manifest || packages[""])) {
    const key = find("", name);
    if (key) reach(key);
    else missing.push(name);
  }
  while (queue.length) {
    const [from, entry] = queue.shift();
    for (const name of depNames(entry)) {
      const key = find(from, name);
      if (key) reach(key);
    }
  }
  return { keys, missing };
}

// The lockfile's production entries for this platform, each equal in
// node_modules/.package-lock.json when installed: the same version, and the same
// integrity when both carry one (npm ci rebuilds node_modules whole, so an
// installed copy that differs is always stale). One not installed is a fault
// only when package.json reaches it (reachableLockKeys).
async function checkInstalledDependencies({ rootDir }) {
  let packages;
  try {
    packages = (await readJson(path.join(rootDir, "package-lock.json")))?.packages;
  } catch (error) {
    const why = error?.code === "ENOENT" ? "there is no package-lock.json" : `package-lock.json is unreadable (${error?.message || error})`;
    return { ok: true, warning: `${why}, so node_modules was not compared with it.` };
  }
  if (!packages || typeof packages !== "object") {
    return { ok: true, warning: "package-lock.json has no packages map (lockfileVersion 1), so node_modules was not compared with it." };
  }
  const manifest = await readJson(path.join(rootDir, "package.json")).catch(() => null);
  const reachable = reachableLockKeys(packages, manifest);
  const warning = reachable.missing.length
    ? `package.json names ${reachable.missing.join(", ")}, which package-lock.json lacks (update it with npm install).`
    : undefined;
  const required = Object.entries(packages).filter(
    ([key, entry]) =>
      key.startsWith("node_modules/") &&
      entry &&
      typeof entry === "object" &&
      !entry.dev &&
      !entry.optional &&
      !entry.devOptional &&
      !entry.link &&
      !entry.inBundle &&
      platformMatches(entry.os, process.platform) &&
      platformMatches(entry.cpu, process.arch),
  );
  if (!required.length) return { ok: true, warning };
  const modulesDir = path.join(rootDir, "node_modules");
  if (!(await fsSync.promises.stat(modulesDir).then((st) => st.isDirectory(), () => false))) {
    return { ok: false, error: `${rootDir} has no node_modules: its dependencies are not installed.`, remedy: "npm ci" };
  }
  let installed;
  try {
    installed = (await readJson(path.join(modulesDir, ".package-lock.json")))?.packages || {};
  } catch (error) {
    const why =
      error?.code === "ENOENT"
        ? "node_modules has no .package-lock.json (installed by another package manager?)"
        : `node_modules/.package-lock.json is unreadable (${error?.message || error})`;
    return { ok: true, warning: `${why}, so it was not compared with package-lock.json.` };
  }
  const problems = [];
  for (const [key, want] of required) {
    const name = key.slice("node_modules/".length);
    const have = installed[key];
    if (!have) {
      if (reachable.keys.has(key)) problems.push(`${name}@${want.version} is not installed`);
    } else if (have.version !== want.version) {
      problems.push(`${name}: package-lock.json has ${want.version}, node_modules has ${have.version}`);
    } else if (want.integrity && have.integrity && want.integrity !== have.integrity) {
      problems.push(`${name}@${want.version}: the installed copy's integrity differs from package-lock.json's`);
    }
  }
  if (!problems.length) return { ok: true, warning };
  const more = problems.length > MAX_LISTED_PACKAGES ? `\n…and ${problems.length - MAX_LISTED_PACKAGES} more` : "";
  return {
    ok: false,
    error: `node_modules does not match package-lock.json:\n${problems.slice(0, MAX_LISTED_PACKAGES).join("\n")}${more}`,
    remedy: "npm ci",
  };
}

// The package the pty daemon loads: ptyhost.js's `import … pty from "<specifier>"`.
const PTY_IMPORT = /^import\s+(?:\*\s+as\s+)?pty\s+from\s*(["'])([^"']+)\1/m;
// loadPtyPackage's exit when the package is not installed at all.
const NOT_INSTALLED_EXIT = 3;

const packageName = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

async function checkNativeTerminalModule({ rootDir, nodeBin, env, timeoutMs }) {
  let source;
  try {
    source = await fsSync.promises.readFile(path.join(rootDir, "ptyhost.js"), "utf8");
  } catch {
    return { ok: true };
  }
  const specifier = PTY_IMPORT.exec(source)?.[2];
  if (!specifier) return { ok: true, warning: "ptyhost.js imports no pty package by that name, so none was loaded." };
  // The child is this file's own CLI: an in-memory copy whose file is gone
  // (the running server's, after its checkout dropped or moved it) can't run it.
  const self = fileURLToPath(import.meta.url);
  if (!(await exists(self))) return { ok: true, warning: `${self} is gone, so no pty package was loaded.` };
  const childTimeoutMs = Math.min(timeoutMs, NATIVE_TIMEOUT_MS);
  const { error, stdout, stderr } = await execNode(
    nodeBin,
    [self, LOAD_PTY_FLAG, rootDir, specifier],
    { cwd: rootDir, env, timeoutMs: childTimeoutMs },
  );
  if (!error) return { ok: true };
  if (error.code === "ENOENT") return { ok: false, error: `could not run ${nodeBin}: ${error.message}` };
  const remedy = error.code === NOT_INSTALLED_EXIT ? "npm ci" : `npm rebuild ${packageName(specifier)}`;
  // The child's own verdict is on stdout; stderr is the fallback for a crash
  // (it also carries whatever the package logs while it fails to load).
  const detail = error.killed
    ? `loading ${specifier} timed out after ${formatTimeout(childTimeoutMs)}`
    : stdout.trim() || summarizeCheckError(stderr) || error.message;
  return { ok: false, error: detail, remedy };
}

// The install checks are listed first: the first failing check in list order
// is the one reported, and a stale install breaks the import checks too.
export const PREFLIGHT_CHECKS = [
  { label: "node version", run: checkNodeVersion },
  { label: "installed dependencies", run: checkInstalledDependencies },
  { label: "native terminal module", run: checkNativeTerminalModule },
  ...IMPORT_CHECKS,
];

// The checks for a target checked by ANOTHER checkout's copy (it has no
// restart-preflight.js of its own, so it predates the preflight): the import
// checks only, which refuse it unrun as "preflight support". The install
// checks would only bury that under a stale-install verdict on a tree that is
// refused either way.
const checksFor = async (appDir) =>
  (await fsSync.promises.stat(path.join(appDir, PREFLIGHT_CLI)).then((st) => st.isFile(), () => false))
    ? PREFLIGHT_CHECKS
    : IMPORT_CHECKS;

// The "node binary" refusal (see runRestartPreflight), or null when nodeBin is
// usable; a bare name is left to the spawn's PATH lookup.
async function refuseNodeBin(nodeBin) {
  if (!path.isAbsolute(nodeBin)) return null;
  try {
    await fsSync.promises.access(nodeBin, fsSync.constants.X_OK);
    return null;
  } catch {
    return {
      ok: false,
      check: "node binary",
      error: `${nodeBin} is missing or not executable, so the server could not start under it.`,
    };
  }
}

async function runCheck(check, { rootDir, nodeBin, env, timeoutMs }) {
  if (typeof check.run === "function") {
    const started = Date.now();
    try {
      const result = await check.run({ rootDir, nodeBin, env, timeoutMs });
      return { ...result, label: check.label, ms: Date.now() - started };
    } catch (error) {
      return { ok: false, label: check.label, ms: Date.now() - started, error: String(error?.message || error) };
    }
  }
  if (check.optional === true) {
    const isFile = (rel) => fsSync.promises.stat(path.join(rootDir, rel)).then((st) => st.isFile(), () => false);
    if (!(await isFile(check.file)) && !(check.plugin && (await isFile(`plugins/${check.plugin}/manifest.js`)))) {
      return { ok: true, label: check.label, ms: 0, skipped: true };
    }
  }
  if (check.args.includes(IMPORT_CHECK_FLAG)) {
    const refused = await verifyImportCheckExit(check, rootDir);
    if (refused) return { ...refused, ms: 0 };
  }
  return new Promise((resolve) => {
    const started = Date.now();
    execFile(
      nodeBin,
      check.args,
      { cwd: rootDir, env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, label: check.label, ms: Date.now() - started });
          return;
        }
        // A spawn failure (no such binary) has no stderr; say what failed to run.
        const detail = error.killed
          ? `timed out after ${formatTimeout(timeoutMs)}`
          : error.code === "ENOENT"
            ? `could not run ${nodeBin}: ${error.message}`
            : summarizeCheckError(stderr) || error.message;
        resolve({ ok: false, label: check.label, ms: Date.now() - started, error: detail });
      },
    );
  });
}

// The checks run concurrently (async children, so the live server's event loop
// never blocks); the first failing one in list order is reported, with its
// remedy when it has one, and a pass lists the checks' warnings and skipped
// optional rows. Never throws.
// A missing node binary or app directory is refused under its own name first:
// both make every spawn fail with the same ENOENT, which would otherwise read
// as broken code.
export async function runRestartPreflight({
  rootDir,
  nodeBin = process.execPath,
  env = process.env,
  timeoutMs = CHECK_TIMEOUT_MS,
  checks = PREFLIGHT_CHECKS,
} = {}) {
  const started = Date.now();
  try {
    const nodeRefusal = await refuseNodeBin(nodeBin);
    if (nodeRefusal) return { ...nodeRefusal, ms: Date.now() - started };
    const isDir = await fsSync.promises.stat(rootDir).then((st) => st.isDirectory(), () => false);
    if (!isDir) {
      return { ok: false, check: "app directory", error: `${rootDir} is not a directory.`, ms: Date.now() - started };
    }
    const results = await Promise.all(
      checks.map((check) => runCheck(check, { rootDir, nodeBin, env, timeoutMs })),
    );
    const failed = results.find((result) => !result.ok);
    if (failed) {
      const remedy = failed.remedy ? { remedy: failed.remedy } : {};
      return { ok: false, check: failed.label, error: failed.error, ...remedy, ms: Date.now() - started };
    }
    const warnings = results.filter((result) => result.warning).map((result) => `${result.label}: ${result.warning}`);
    // An optional row whose file and plugin are absent (3.18) passes unrun.
    const skipped = results.filter((result) => result.skipped).map((result) => result.label);
    return {
      ok: true,
      checks: results.map((result) => result.label),
      ...(warnings.length ? { warnings } : {}),
      ...(skipped.length ? { skipped } : {}),
      ms: Date.now() - started,
    };
  } catch (error) {
    return { ok: false, check: "preflight", error: String(error?.message || error), ms: Date.now() - started };
  }
}

// --- Version-blocked terminals (phase 5 increment 5.12) --------------------------
// A warning, never a refusal: a running terminal whose daemon speaks a ptyhost
// protocol outside the target tree's MIN..CURRENT stays blocked (running and
// capturing, input refused) after the restart. The range is read from the
// target's ptyhost-protocol.js by regex (never an import of the target tree); a
// tree from before 5.12 has no PTYHOST_MIN_COMPATIBLE and accepted only its
// version (the literal check). The sessions come from the running server, never
// from a daemon (a second client would take the server's link): the Restart
// route passes its in-process [{id, hostProtocol}] (createRestartRoute
// `hostProtocols`); the CLI reads GET /api/terminals' hostProtocol field with the
// state dir's api-token.header (readRunningHostProtocols). No token file, no
// answer, a refusal, no field or no range: no warning, and never an error.
const PROTOCOL_VERSION_LINE = /^export const PTYHOST_PROTOCOL_VERSION = (\d+);$/m;
const MIN_COMPATIBLE_LINE = /^export const PTYHOST_MIN_COMPATIBLE = (\d+);$/m;
// The route's flag to its target CLI: the caller checks the sessions itself.
const NO_RUNNING_TERMINALS_FLAG = "--no-running-terminals";

export function readTargetHostProtocols(rootDir) {
  let text;
  try {
    text = fsSync.readFileSync(path.join(rootDir, "ptyhost-protocol.js"), "utf8");
  } catch {
    return null;
  }
  const current = PROTOCOL_VERSION_LINE.exec(text);
  if (!current) return null;
  const min = MIN_COMPATIBLE_LINE.exec(text);
  return [Number(min ? min[1] : current[1]), Number(current[1])];
}

// One warning naming every session outside [min, max], or none.
export function hostProtocolWarnings(sessions, range) {
  if (!Array.isArray(range) || !Array.isArray(sessions)) return [];
  const [min, max] = range;
  const outside = sessions.filter((row) => row && typeof row.id === "string" && Object.hasOwn(row, "hostProtocol") &&
    !(Number.isInteger(row.hostProtocol) && row.hostProtocol >= min && row.hostProtocol <= max));
  if (!outside.length) return [];
  const listed = outside.map((row) => `${row.id.slice(0, 8)} (${Number.isInteger(row.hostProtocol) ? `v${row.hostProtocol}` : "no version"})`);
  const speaks = min === max ? `v${min}` : `v${min}-v${max}`;
  return [
    `${outside.length} running terminal${outside.length === 1 ? "" : "s"} ${outside.length === 1 ? "speaks" : "speak"} a ptyhost protocol ` +
      `the restarted server does not (it speaks ${speaks}): ${listed.join(", ")}. They stay read-only after the restart, still ` +
      "running and capturing; update or roll back to a version that supports them, or end them from their windows.",
  ];
}

// The token header file's one line, as api-token.js readTokenHeaderFile reads it
// (repeated here so this file stays a node-built-ins-only leaf).
function readTokenHeader(file) {
  try {
    const found = /^x-scriptorium-token:[ \t]*([0-9a-f]{64})[ \t]*\r?\n?$/i.exec(fsSync.readFileSync(file, "utf8"));
    return found ? { "x-scriptorium-token": found[1] } : null;
  } catch {
    return null;
  }
}

// The CLI's source: the state dir and port the running server uses (the env,
// else the checkout's default state dir, config/paths.js), then GET
// /api/terminals' rows with a hostProtocol field. Null on anything short of a
// readable answer.
export async function readRunningHostProtocols({ rootDir, env = process.env, timeoutMs = 3000 } = {}) {
  try {
    // Either spelling (the canonical one first), as config.js resolves it.
    let stateDir = isolationSpellings("SCRIPTORIUM_STATE_DIR").reverse().map((key) => env?.[key]).find((value) => value) || "";
    if (!stateDir) {
      const { resolveDefaultStateDir } = await import(new URL("./config/paths.js", import.meta.url).href);
      stateDir = resolveDefaultStateDir({
        rootDir,
        platform: process.platform,
        home: os.homedir(),
        env,
        readdir: (dir) => fsSync.readdirSync(dir),
        isFile: (file) => fsSync.statSync(file, { throwIfNoEntry: false })?.isFile() === true,
      }).dir;
    }
    const headers = readTokenHeader(path.join(path.resolve(stateDir), "api-token.header"));
    if (!headers) return null;
    const port = Number(env.PORT || 3777);
    const response = await fetch(`http://127.0.0.1:${port}/api/terminals`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const body = await response.json();
    if (!Array.isArray(body?.terminals)) return null;
    return body.terminals
      .filter((row) => row && typeof row.id === "string" && Object.hasOwn(row, "hostProtocol") && row.alive !== false)
      .map((row) => ({ id: row.id, hostProtocol: row.hostProtocol }));
  } catch {
    return null;
  }
}

// A pass's result with the version-blocked warning added (when there is one).
function withHostProtocolWarnings(result, sessions, rootDir) {
  const added = result?.ok && sessions ? hostProtocolWarnings(sessions, readTargetHostProtocols(rootDir)) : [];
  if (!added.length) return result;
  return { ...result, warnings: [...(result.warnings || []), ...added.map((warning) => `running terminals: ${warning}`)] };
}

// The CLI's refusal on stderr. runTargetPreflight reads it back from whatever
// version the target checkout is, so keep its first line's shape; the remedy,
// when there is one, is the last line.
const REMEDY_LEAD = "Remedy: ";
function preflightFailureText(appDir, result) {
  const remedy = result.remedy ? `${REMEDY_LEAD}${result.remedy}\n` : "";
  return `Preflight failed for ${appDir}: ${result.check}. Not restarting.\n${result.error}\n${remedy}`;
}

// A pass's warnings, one line each on stderr; runTargetPreflight reads them back.
const WARNING_LEAD = "Preflight warning: ";

// The CLI's pass line on stdout. runTargetPreflight and scripts/preflight.sh
// count an exit 0 as a pass only with this line, so a target copy that exits
// without running its checks (truncated, its CLI moved out) is a refusal.
// Every version prints it; keep its shape.
function preflightPassLead(appDir) {
  return `Preflight passed for ${appDir} (`;
}

function preflightPassText(appDir, ms) {
  return `${preflightPassLead(appDir)}${ms}ms).\n`;
}

// preflightFailureText read back into { check, error, remedy? } (a copy from
// before the remedy line has none). Output in any other shape (the target's
// copy crashed, say) is still a refusal, as "preflight".
function parsePreflightFailure(text, appDir) {
  const output = String(text || "");
  const lead = `Preflight failed for ${appDir}: `;
  const at = output.indexOf(lead);
  if (at >= 0) {
    const [first, ...rest] = output.slice(at + lead.length).split(/\r?\n/);
    const match = /^(.+)\. Not restarting\.$/.exec(first);
    if (match) {
      const lines = rest.join("\n").trim().split("\n");
      const last = lines[lines.length - 1];
      if (!last.startsWith(REMEDY_LEAD)) return { check: match[1], error: lines.join("\n") };
      return { check: match[1], error: lines.slice(0, -1).join("\n").trim(), remedy: last.slice(REMEDY_LEAD.length) };
    }
  }
  return { check: "preflight", error: summarizeCheckError(output) || `${PREFLIGHT_CLI} failed without saying why.` };
}

// The target checkout's own checks, run the way scripts/preflight.sh runs them:
// `<nodeBin> <rootDir>/restart-preflight.js <rootDir>`, so they match the code
// being checked (a merged tree that adds, renames or drops a spawned entry)
// whatever version this process loaded. An async child, so the live server's
// event loop never blocks; exit 0 with the pass line is a pass, anything else a
// refusal read from its stderr (a pass's warnings too). A target with no
// restart-preflight.js predates the preflight: this copy's import checks run in
// process instead and refuse it, unrun, as "preflight support" (preflight.sh
// falls back to its own checkout's copy, whose CLI does the same: checksFor). timeoutMs sits above the CLI's own per-check timeout, so a hung
// entry is reported by name and only a hung CLI hits it. `plistEnv` (the
// plist's EnvironmentVariables, readLaunchAgentEnv) is overlaid on `env` for
// the CLI child (overlayLaunchAgentEnv), whose checks inherit it: a target CLI
// of any version, even one from before `--plist`, checks under it. Never throws.
export async function runTargetPreflight({
  rootDir,
  nodeBin = process.execPath,
  env = process.env,
  plistEnv = null,
  timeoutMs = CHECK_TIMEOUT_MS + 30000,
  // The caller checks the running terminals itself (the Restart route, 5.12):
  // the CLI gets --no-running-terminals (a copy from before 5.12 ignores it).
  skipRunningTerminals = false,
} = {}) {
  const started = Date.now();
  try {
    const appDir = path.resolve(rootDir);
    const childEnv = plistEnv ? overlayLaunchAgentEnv(env, plistEnv) : env;
    const cli = path.join(appDir, PREFLIGHT_CLI);
    const hasOwnCopy = await fsSync.promises.stat(cli).then((st) => st.isFile(), () => false);
    if (!hasOwnCopy) return await runRestartPreflight({ rootDir: appDir, nodeBin, env: childEnv, checks: IMPORT_CHECKS });
    const nodeRefusal = await refuseNodeBin(nodeBin);
    if (nodeRefusal) return { ...nodeRefusal, ms: Date.now() - started };
    return await new Promise((resolve) => {
      execFile(
        nodeBin,
        [cli, appDir, ...(skipRunningTerminals ? [NO_RUNNING_TERMINALS_FLAG] : [])],
        { cwd: appDir, env: childEnv, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          const ms = Date.now() - started;
          if (!error) {
            const warnings = String(stderr)
              .split(/\r?\n/)
              .filter((line) => line.startsWith(WARNING_LEAD))
              .map((line) => line.slice(WARNING_LEAD.length));
            resolve(
              String(stdout).includes(preflightPassLead(appDir))
                ? { ok: true, ...(warnings.length ? { warnings } : {}), ms }
                : { ok: false, check: "preflight", error: `${cli} exited 0 without reporting a result`, ms },
            );
          } else if (error.killed) {
            resolve({ ok: false, check: "preflight", error: `${cli} timed out after ${formatTimeout(timeoutMs)}`, ms });
          } else if (error.code === "ENOENT") {
            resolve({ ok: false, check: "node binary", error: `could not run ${nodeBin}: ${error.message}`, ms });
          } else {
            resolve({ ok: false, ...parsePreflightFailure(stderr, appDir), ms });
          }
        },
      );
    });
  } catch (error) {
    return { ok: false, check: "preflight", error: String(error?.message || error), ms: Date.now() - started };
  }
}

// The node binary launchd will exec for the service: the LaunchAgent plist's
// ProgramArguments[0], read the way scripts/preflight.sh reads it. Not
// process.execPath: that is the running server's resolved, versioned binary
// (/opt/homebrew/Cellar/node/<v>/bin/node behind the plist's
// /opt/homebrew/bin/node), which a Homebrew node upgrade replaces or deletes.
// Checking under it would refuse a good restart (ENOENT) or pass a tree the new
// node cannot load (a native-module ABI change). Falls back to process.execPath
// only when there is no plist or no readable entry. Never rejects.
export function readLaunchAgentNodeBin(plistPath, { fallback = process.execPath, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!plistPath || !fsSync.existsSync(plistPath)) {
      resolve(fallback);
      return;
    }
    execFile(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print :ProgramArguments:0", plistPath],
      { timeout: timeoutMs },
      (error, stdout) => {
        const nodeBin = error ? "" : String(stdout).trim();
        resolve(nodeBin || fallback);
      },
    );
  });
}

// The LaunchAgent plist's EnvironmentVariables (`plutil -convert json`), string
// values only (launchd passes no other kind), or {} when there is no plist, it
// sets none or it can't be read (no plutil off darwin). Never rejects. This is
// the plist on disk, which launchd loads at the next bootstrap (a login, a
// reload); a kickstart reuses the loaded job, so a refusal over an edit not yet
// loaded still names the crash loop the next login would start.
export function readLaunchAgentEnv(plistPath, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!plistPath || !fsSync.existsSync(plistPath)) {
      resolve({});
      return;
    }
    try {
      execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], { timeout: timeoutMs }, (error, stdout) => {
        let vars = null;
        try {
          vars = error ? null : JSON.parse(String(stdout))?.EnvironmentVariables;
        } catch {
          vars = null;
        }
        const env = {};
        if (vars && typeof vars === "object" && !Array.isArray(vars)) {
          for (const [name, value] of Object.entries(vars)) if (typeof value === "string") env[name] = value;
        }
        resolve(env);
      });
    } catch {
      resolve({});
    }
  });
}

// The knobs that wall an isolated instance off the live one: config.js's
// ENV_ALIAS_ISOLATION_KEYS (a copy, since this file stays import-free;
// probe-restart-preflight pins the two equal), and PORT.
export const ISOLATION_ENV_KEYS = Object.freeze([
  "STATE_DIR",
  "DEV_ALLOW_UPSTREAM",
  "LEAK_SWEEP",
  "WHATSAPP",
  "MODE",
  "WORKTREES_ROOT",
  "BIN_DIR_OVERRIDE",
  "ENV_FILES",
  "TEST_ASSUME_CLONE",
]);

// Every spelling of the isolation knob `name` is one of, or null.
function isolationSpellings(name) {
  if (name === "PORT") return ["PORT"];
  for (const prefix of ["REPORT_VIEWER_", "SCRIPTORIUM_"]) {
    const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : "";
    if (ISOLATION_ENV_KEYS.includes(suffix)) return [`REPORT_VIEWER_${suffix}`, `SCRIPTORIUM_${suffix}`];
  }
  return null;
}

// The env a check runs under for a server a LaunchAgent plist starts: `env`
// (the caller's) with the plist's EnvironmentVariables on top, as launchd hands
// them to the new process. An overlay, never a replacement, and a caller's
// isolation holds: a knob the caller set (PORT, or either spelling of an
// isolation key, "" included: a probe's temp state dir, its mode) keeps the
// caller's value, so neither a plist's PORT or STATE_DIR nor a knob the plist
// leaves out aims the child at the live state. The one exception is a plist
// that sets two different spellings of an isolation key: launchd's server would
// throw in config.js's loader, so both spellings reach the child, which throws
// there too, before it reads either. Pure: returns a new object.
export function overlayLaunchAgentEnv(env = {}, plistEnv = {}) {
  const out = { ...env };
  const plist = plistEnv && typeof plistEnv === "object" ? plistEnv : {};
  for (const [name, value] of Object.entries(plist)) {
    if (typeof value !== "string") continue;
    const spellings = isolationSpellings(name);
    if (spellings && spellings.some((key) => env?.[key] != null)) {
      const plistValues = spellings.map((key) => plist[key]).filter((v) => typeof v === "string");
      if (!plistValues.some((v) => v !== plistValues[0])) continue;
    }
    out[name] = value;
  }
  return out;
}

// Is process `pid` the running job of launchd label `label` in this user's GUI
// domain: the top-level `pid = N` line (one tab in; a nested dict's lines sit
// deeper) of `launchctl print gui/<uid>/<label>`? Never XPC_SERVICE_NAME: every
// terminal the server starts inherits it, so a server started from one would
// claim the live label. Off darwin, a label launchd doesn't know, a job not
// running, or any error: false. Never rejects. `exec` is the probe's seam.
export function isServiceSupervised(
  label,
  {
    pid = process.pid,
    platform = process.platform,
    uid = typeof process.getuid === "function" ? process.getuid() : null,
    timeoutMs = 5000,
    exec = execFile,
  } = {},
) {
  return new Promise((resolve) => {
    if (platform !== "darwin" || typeof label !== "string" || !label || uid == null) {
      resolve(false);
      return;
    }
    try {
      exec("launchctl", ["print", `gui/${uid}/${label}`], { timeout: timeoutMs }, (error, stdout) => {
        const match = error ? null : /^\tpid = (\d+)[ \t]*$/m.exec(String(stdout ?? ""));
        resolve(Boolean(match) && Number(match[1]) === pid);
      });
    } catch {
      resolve(false);
    }
  });
}

// The boot line (server.js, once, after listen): `[boot] service label=<L>
// supervised=<yes|no>`.
export function serviceBootLine(label, supervised) {
  return `[boot] service label=${label} supervised=${supervised === true ? "yes" : "no"}`;
}

// The skipped answer's reason (the Restart button toasts it): which instance
// this is and why, from config.js's mode and reason (a key, never a value).
export function restartSkippedReason(instance) {
  const mode = typeof instance?.mode === "string" ? instance.mode : "";
  const reason = typeof instance?.reason === "string" ? instance.reason : "";
  if (!mode) return "Restart only applies to the primary instance.";
  return `Restart only applies to the primary instance (this one is ${mode}${reason ? `: ${reason}` : ""}).`;
}

// The unsupported answer's reason: a primary launchd does not run under its
// label (started by hand, or the label names another job).
export function restartUnsupportedReason(launchdLabel) {
  return `Not running under the service ${launchdLabel}; restart with scripts/server.sh restart, ` +
    "or install it with scripts/service.sh install.";
}

function launchAgentPlistPath(launchdLabel) {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${launchdLabel}.plist`);
}

function launchctlKickstart(launchdLabel, done) {
  try {
    execFile("launchctl", ["kickstart", "-k", `gui/${process.getuid()}/${launchdLabel}`], (error) => done(error));
  } catch (error) {
    done(error);
  }
}

// The POST /api/server/restart handler. The primary instance only (config.js
// IS_PRIMARY_INSTANCE, passed in as `isPrimary`; `instance` = {mode, reason}
// only words the skip): any other instance answers { ok:false, code:
// "not_primary", error, skipped:true, reason } and never preflights or
// kickstarts. A primary that is not the running job of `launchdLabel`
// (config.js SERVICE_LABEL; `isSupervised`, default isServiceSupervised:
// started by hand, or the label names another job) answers { ok:false, code:
// "not_supervised", error, skipped:true, unsupported:true, reason } the same
// way (a tab from before `unsupported` toasts it as a skip): a kickstart there
// would restart some other process, or nothing, while this one kept serving.
// Each skip's `error` is its `reason` (the HTTP kit's envelope, 4.5b; old tabs
// read `reason`). The preflight runs BEFORE the response, as the target
// checkout's own CLI (runTargetPreflight) under the node binary and the env
// launchd will start it with (the plist's), so a refusal reaches the button as
// { ok:false, code: "preflight_failed", error, check, detail, remedy } (no
// restart, nothing to wait for). Every answer is a 200. On success the
// answer carries this process's bootId, the baseline the button waits to see
// replaced, and the kickstart follows once the response has flushed.
// Single-flight: concurrent clicks share one preflight and at most one
// kickstart. A refusal, a failed kickstart, or this process still being alive
// retryAfterMs after its kickstart lets the next click start over (a kickstart
// that takes ends this process long before that, launchd's ~10s throttle
// included; the button re-enables at 30s). `isSupervised`/`preflight`/
// `kickstart`/`plistPath`/`env` are seams for probe-restart-preflight.
// `hostProtocols()` (5.12) is the running server's own [{id, hostProtocol}]:
// after a pass, a session outside the target's range adds a logged warning
// (withHostProtocolWarnings); it never refuses, and the target CLI is told to
// skip its own HTTP read of the same list.
export function createRestartRoute({
  isPrimary = false,
  instance = null,
  rootDir,
  bootId,
  launchdLabel,
  plistPath = launchAgentPlistPath(launchdLabel),
  env = process.env,
  isSupervised = (label) => isServiceSupervised(label),
  preflight = async (dir) => {
    const [nodeBin, plistEnv] = await Promise.all([readLaunchAgentNodeBin(plistPath), readLaunchAgentEnv(plistPath)]);
    return runTargetPreflight({ rootDir: dir, nodeBin, env, plistEnv, skipRunningTerminals: true });
  },
  hostProtocols = () => [],
  kickstart = launchctlKickstart,
  restartDelayMs = 250,
  retryAfterMs = 20000,
  log = console,
}) {
  let inFlight = null;
  const release = (attempt) => {
    if (inFlight === attempt) inFlight = null;
  };
  const runPreflight = async () => {
    let result;
    try {
      result = await preflight(rootDir);
    } catch (error) {
      return { ok: false, check: "preflight", error: String(error?.message || error) };
    }
    try {
      return withHostProtocolWarnings(result, hostProtocols(), rootDir);
    } catch {
      return result; // a warning that could not be computed is no warning
    }
  };
  return async (_req, res) => {
    if (isPrimary !== true) {
      const reason = restartSkippedReason(instance);
      res.json({ ok: false, code: "not_primary", error: reason, skipped: true, reason });
      return;
    }
    let supervised = false;
    try {
      supervised = (await isSupervised(launchdLabel)) === true;
    } catch {
      supervised = false;
    }
    if (!supervised) {
      const reason = restartUnsupportedReason(launchdLabel);
      res.json({ ok: false, code: "not_supervised", error: reason, skipped: true, unsupported: true, reason });
      return;
    }
    if (!inFlight) {
      // The .then callback always runs after this assignment, so release()
      // can never miss its own attempt.
      const attempt = runPreflight().then((result) => {
        if (result?.ok) {
          for (const warning of result.warnings || []) log.warn?.(`[restart] preflight warning: ${warning}`);
          setTimeout(() => {
            kickstart(launchdLabel, (error) => {
              if (!error) return;
              log.error?.(`[restart] launchctl kickstart failed: ${error.message}`);
              release(attempt);
            });
            setTimeout(() => release(attempt), retryAfterMs).unref?.();
          }, restartDelayMs);
        } else {
          log.warn?.(`[restart] refused: ${result?.check} failed its preflight`);
          release(attempt);
        }
        return result;
      });
      inFlight = attempt;
    }
    const result = await inFlight;
    if (!result?.ok) {
      const check = result?.check || "preflight";
      res.json({
        ok: false,
        code: "preflight_failed",
        error: `The ${check} check failed; the server was not restarted.`,
        check,
        detail: result?.error || "",
        remedy: result?.remedy || "",
      });
      return;
    }
    res.json({ ok: true, restarting: true, bootId });
  };
}

// The native terminal module check's child: loads the package the way the
// daemon's import resolves it from the app dir (which loads its native
// binding), then on darwin needs the spawn-helper beside that binding to be
// executable: node-pty execs it for every terminal, and a copy without +x fails
// each spawn with "posix_spawnp failed". Null when it loads, else the failure
// and its exit code (NOT_INSTALLED_EXIT when the package is not there at all).
function loadPtyPackage(appDir, specifier) {
  const require = createRequire(path.join(appDir, "package.json"));
  try {
    require.resolve(specifier);
  } catch (error) {
    return error?.code === "MODULE_NOT_FOUND"
      ? { code: NOT_INSTALLED_EXIT, message: `${specifier} is not installed in ${appDir}.` }
      : { code: 1, message: `could not resolve ${specifier}: ${error?.message || error}` };
  }
  try {
    require(specifier);
  } catch (error) {
    return { code: 1, message: `could not load ${specifier}: ${error?.message || error}` };
  }
  if (process.platform !== "darwin") return null;
  const natives = Object.keys(require.cache).filter((file) => file.endsWith(".node"));
  const binding = natives.find((file) => path.basename(file) === "pty.node") || natives[0];
  if (!binding) return null;
  const helper = path.join(path.dirname(binding), "spawn-helper");
  try {
    fsSync.accessSync(helper, fsSync.constants.X_OK);
    return null;
  } catch {
    return { code: 1, message: `${helper} is missing or not executable, so no terminal could start.` };
  }
}

// CLI: `node restart-preflight.js [appDir] [--plist <plist>]` — exit 0 when
// appDir (default: this file's checkout) is safe to boot, 1 with the failing
// check on stderr (preflightFailureText). Run it with the node binary that will
// run the server (scripts/preflight.sh and the route read it from the
// LaunchAgent plist); with `--plist`, every check runs under that plist's
// EnvironmentVariables overlaid on this process's env (overlayLaunchAgentEnv;
// none to read is no overlay). A copy from before `--plist` ignores it.
// Realpaths on both sides: Node resolves symlinks for import.meta.url, so a
// script reached through a symlinked directory would otherwise skip the checks
// and exit 0, which the scripts read as a pass.
function isMainModule() {
  try {
    return Boolean(process.argv[1]) && fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule() && process.argv[2] === LOAD_PTY_FLAG) {
  // The verdict goes to stdout (the package may log to stderr while it fails),
  // flushed before the exit; an explicit exit, so a handle the package left open
  // can't hold the child to its timeout.
  const failure = loadPtyPackage(path.resolve(process.argv[3]), process.argv[4]);
  if (failure) process.stdout.write(`${failure.message}\n`, () => process.exit(failure.code));
  else process.exit(0);
} else if (isMainModule()) {
  const rawArgs = process.argv.slice(2);
  // `--no-running-terminals` (5.12, the Restart route): skip the running
  // terminals' HTTP read; the route checks its own list.
  const skipRunningTerminals = rawArgs.includes(NO_RUNNING_TERMINALS_FLAG);
  const args = rawArgs.filter((arg) => arg !== NO_RUNNING_TERMINALS_FLAG);
  const at = args.indexOf(PLIST_FLAG);
  const positional = at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
  const appDir = path.resolve(positional[0] || path.dirname(fileURLToPath(import.meta.url)));
  const plistPath = at < 0 ? null : args[at + 1] || "";
  const run = async () => {
    if (plistPath === "") return { ok: false, check: "preflight", error: `${PLIST_FLAG} needs the LaunchAgent plist's path.` };
    const env = plistPath ? overlayLaunchAgentEnv(process.env, await readLaunchAgentEnv(plistPath)) : process.env;
    const result = await runRestartPreflight({ rootDir: appDir, checks: await checksFor(appDir), env });
    if (!result.ok || skipRunningTerminals) return result;
    return withHostProtocolWarnings(result, await readRunningHostProtocols({ rootDir: appDir, env }), appDir);
  };
  run().then((result) => {
    if (result.ok) {
      for (const warning of result.warnings || []) process.stderr.write(`${WARNING_LEAD}${warning}\n`);
      process.stdout.write(preflightPassText(appDir, result.ms));
      return;
    }
    process.stderr.write(preflightFailureText(appDir, result));
    process.exitCode = 1;
  });
}
