// Unit probe for the service scripts (phase 1 increment 1.5): scripts/
// service-env.mjs and scripts/{server,start,stop,preflight}.sh, on fake
// checkouts, never the live service. Registered as `service-plist` in
// probe-unit.sh. macOS only (plists, launchctl, script(1)).
//
// Each fake checkout under a temp dir holds copies of the four scripts,
// service-env.mjs and its module graph (config.js and what it imports, walked
// from the sources, so a new import comes along), a stand-in server.js that
// takes STATE_DIR/server.lock the way instance-lock.js writes it and releases
// it on SIGTERM, and a stand-in restart-preflight.js that records its argv.
// The copied config.js also writes to console.log/info on import: --env's
// stdout must stay clean anyway. Every run gets a temp HOME (its
// Library/LaunchAgents holds the case's fictional plist), a stub `launchctl`
// first on PATH that records each call and answers from the case's files
// (never the real one; in job mode its bootstrap starts the plist's stand-in
// job, as launchd would), a `curl` that refuses and logs any URL on port 3777
// (no case may fall back to the live server's port), and a fictional
// SCRIPTORIUM_SERVICE_LABEL. Every script
// runs detached (setsid: no controlling terminal, so /dev/tty cannot open),
// except the typed confirmations, which run under script(1)'s pty. Whatever
// the scripts may kill is a stand-in this probe spawned, and every stand-in
// names the temp dir in its argv, so the reaped tmpDir's sweep ends them all.
//   - service-env --env: the default label, the label from an env file, a
//     plist's PORT/STATE_DIR/MODE beat config.js's defaults and the shell's
//     explicit values beat the plist's; a plist naming no state dir gets the
//     default state dir of the checkout IT runs; both plist spellings; a
//     conflicting pair or a Label that is not the label fails with nothing on
//     stdout; quoting survives eval; stdout is exactly the eight NAME='…' lines
//     while config.js warns and logs.
//   - --daemons: only ptyhost daemons whose --transcript (else --sock) lies in
//     STATE_DIR, a /tmp socket alias and a path with a space included; not a
//     sibling dir sharing its prefix, another process naming the dir, another
//     dir's daemon whose --cwd lies inside it, or a dir nested in it.
//   - stop.sh and server.sh restart (label not loaded): a lock holder that
//     `launchctl list` names under another label is refused with the
//     SCRIPTORIUM_SERVICE_LABEL hint and survives; restart then never runs its
//     preflight or start.sh. An unsupervised holder for this checkout stops; one
//     for another checkout is refused; a stale lock is "not running"; the legacy
//     .logs/report-viewer.pid is the fallback (its pid's cwd must be the
//     checkout).
//   - plain stop with the label loaded: refused from a checkout other than the
//     plist's WorkingDirectory, refused with no terminal (label on stdin or
//     not), refused with a terminal AND the label piped on stdin (the answer
//     comes from /dev/tty only), refused when the wrong word is typed, boots
//     the label out when it is typed.
//   - stop --all, detached: refused for a primary lock (--yes too), a stale
//     lock and no lock; a non-primary lock with --yes stops the holder and the
//     state dir's daemons (SIGKILL for one that ignores SIGTERM) and spares
//     another dir's (one whose --cwd lies inside too); non-primary without
//     --yes, or on the plist checkout's .logs, is refused.
//   - stop --all with the label loaded: refused before any prompt when the
//     label's job does not hold STATE_DIR (a shell STATE_DIR override), or,
//     none running, when STATE_DIR is not the plist's; --yes never skips the
//     typed label; under a terminal the label then the state dir's name boot
//     it out and end the dir's daemons, a wrong name stops nothing.
//   - server.sh restart under launchd: preflight with --plist <plist>, then
//     exactly `kickstart -k gui/<uid>/<label>`; a failed preflight or kickstart
//     is a non-zero exit; nothing is signalled.
//   - start.sh direct: STATE_DIR and LOG_DIR made 0700, server.log appended
//     across runs (never truncated), no pidfile, "already running" from the
//     lock; a failed boot that rotated server.log (4.11) still shows this
//     run's lines (.1 from the offset, then the live file); launchd:
//     bootstrap then kickstart, label-driven.
//   - server.sh status: label pid, plist (hand-made / its generator marker),
//     the lock, /api/config's mode and bootId (a stub HTTP server, sent the
//     state dir's API token header), daemon count; read-only (only `launchctl
//     print`, the lock byte-identical).
//   - bash -n on the five scripts; no owner label literal or LAUNCH_LABEL
//     left in them; a failing service-env makes a script refuse untouched.
//   - scripts/service.sh (1.5b) and service-env's renderLaunchAgentPlist: the
//     render (escaping round-trips through plutil, the marker key and comment,
//     KeepAlive only when asked, an unrepresentable character refused, the
//     import side-effect free), secretShape and chooseNodeBinary (a Cellar or
//     version-manager node -> the first stable link to the same binary, else
//     kept with a warning), installerLocale and checkInstallRequest's lang
//     record (1.7: a UTF-8 LANG is SCRIPTORIUM_TERMINAL_LOCALE, else none; an
//     --env of that knob wins); install against the stub (the plist 0600 and
//     lint-clean, exactly the env it should carry, a UTF-8 LANG's locale
//     included, state and logs dirs 0700,
//     the preflight on the temp plist before it replaces anything, then
//     bootstrap and the /api/config wait for the job's own bootId (its lock,
//     its pid); no --state-dir -> no state dir in the plist, logs under the
//     default one; a Cellar node on PATH -> the prefix's stable link, said
//     once; status names the generator; uninstall boots out, waits and
//     removes it) and its refusals (an unmarked plist, the label loaded from
//     another file, a credential key, secret-shaped values never echoed, a
//     held lock, a port that answers or holds without answering: a timeout, a
//     404; nothing written, no bootstrap), and a foreign server's bootId after
//     the bootstrap failing it; uninstall refusing a missing or unmarked plist
//     or a job loaded elsewhere (no bootout); reload refusing a missing plist,
//     its exact sequence (lint, preflight, print, bootout, print until gone,
//     bootstrap retried at 1 s and 2 s, a new bootId; the plist untouched), an
//     old bootId still answering waited out, a foreign bootId (old read timed
//     out) failing it, and, when every bootstrap fails (1, 2, 4 s apart) or
//     the preflight refuses, the recovery line; --label beating the shell's
//     or an env file's label for logs (StandardErrorPath's tail), status,
//     reload and uninstall; a usage error or another OS exits 2.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check as record, finish, freePort, requireNeeds, sleep, tmpDir } from "./probe-lib.mjs";

requireNeeds(["macos"]);

// A pass is one line; the detail (outputs, paths) prints only for a failure.
const check = (name, ok, detail = "") => record(name, ok, ok ? "" : detail);
// A file's non-empty lines ([] when it is not there).
const readLines = (file) => {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = ["server.sh", "start.sh", "stop.sh", "preflight.sh", "service.sh"];
const TMP = fs.realpathSync(tmpDir("service-plist", { reap: true }));
const UID = process.getuid();
// A state dir's API token header file (api-token.js) and the token the /api/config
// stubs should then receive: the scripts pass the file to curl as -H @<file>.
const TOKEN = "5c".repeat(32);
const writeTokenHeader = (state) => {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "api-token.header"), `x-scriptorium-token: ${TOKEN}\n`, { mode: 0o600 });
};
const BIN = path.join(TMP, "bin");
const FAKE = path.join(TMP, "fake");
fs.mkdirSync(BIN);
fs.mkdirSync(FAKE);

// --- Fixtures ---------------------------------------------------------------

// launchctl as the scripts call it, answered from $PROBE_LAUNCHCTL_DIR:
// loaded.<label> (its content: the job's pid, or empty) makes `print` find the
// label (path.<label>: its `path = ` line), `list` prints the file `list` under
// its header, kickstart-fails makes kickstart fail, bootout unloads (and with
// bootout-kills SIGTERMs the job's pid, as launchd would: always a stand-in this
// probe spawned and wrote there; with `linger`, `print` still finds the label
// that many more times). bootstrap fails while bootstrap-fails counts down
// (launchd's "5: Input/output error"), else loads the plist's label and counts
// in bootstrap-count; each attempt's ms time goes to bootstrap-times. With the
// `job` file (makeCase's `job`: it holds the case's name) bootstrap also starts
// the plist's job as launchd would (launchd-job.mjs: its stand-in server holds
// the state dir's lock with bootId boot-<case>-<count>, what configStub answers),
// before the count moves; its pid goes to loaded.<label> and `jobs`, and a
// bootout SIGTERMs a pid listed there and waits until it is gone. Every call
// is one line in calls.log and, as `launchctl <args>`, in events.log (the
// recording plutil and the stand-in preflight write there too).
fs.writeFileSync(
  path.join(BIN, "launchctl"),
  `#!/bin/sh
# Stand-in launchctl (probe-service-plist): never runs the real one.
d="\${PROBE_LAUNCHCTL_DIR:?}"
printf '%s\\n' "$*" >> "$d/calls.log"
printf 'launchctl %s\\n' "$*" >> "$d/events.log"
case "$1" in
  print)
    label="\${2##*/}"
    if [ ! -f "$d/loaded.$label" ]; then
      left="$(cat "$d/linger-left.$label" 2>/dev/null || echo 0)"
      if [ "$left" -gt 0 ]; then
        echo $((left - 1)) > "$d/linger-left.$label"
        printf '%s = {\\n\\tstate = exiting\\n}\\n' "$2"
        exit 0
      fi
      echo "Could not find service \\"$label\\" in domain" >&2; exit 113
    fi
    printf '%s = {\\n\\tstate = running\\n' "$2"
    if [ -f "$d/path.$label" ]; then printf '\\tpath = %s\\n' "$(cat "$d/path.$label")"; fi
    pid="$(cat "$d/loaded.$label")"
    if [ -n "$pid" ]; then printf '\\tpid = %s\\n' "$pid"; fi
    printf '}\\n'
    exit 0 ;;
  list)
    printf 'PID\\tStatus\\tLabel\\n'
    if [ -f "$d/list" ]; then cat "$d/list"; fi
    exit 0 ;;
  kickstart) if [ -f "$d/kickstart-fails" ]; then exit 5; fi; exit 0 ;;
  bootout)
    label="\${2##*/}"
    f="$d/loaded.$label"
    if [ -f "$d/bootout-kills" ] && [ -s "$f" ]; then kill -TERM "$(cat "$f")" 2>/dev/null; fi
    if [ -f "$d/job" ] && [ -s "$f" ] && grep -qxF -- "$(cat "$f")" "$d/jobs" 2>/dev/null; then
      pid="$(cat "$f")"
      kill -TERM "$pid" 2>/dev/null
      n=0
      while kill -0 "$pid" 2>/dev/null && [ "$n" -lt 100 ]; do sleep 0.05; n=$((n + 1)); done
    fi
    if [ -f "$f" ] && [ -f "$d/linger" ]; then cp "$d/linger" "$d/linger-left.$label"; fi
    rm -f "$f"
    exit 0 ;;
  bootstrap)
    perl -MTime::HiRes=time -e 'printf("%d\\n", time() * 1000)' >> "$d/bootstrap-times"
    fails="$(cat "$d/bootstrap-fails" 2>/dev/null || echo 0)"
    if [ "$fails" -gt 0 ]; then
      echo $((fails - 1)) > "$d/bootstrap-fails"
      echo "Bootstrap failed: 5: Input/output error" >&2
      exit 5
    fi
    label="$(basename "$3" .plist)"
    n="$(cat "$d/bootstrap-count" 2>/dev/null || echo 0)"
    pid=""
    if [ -f "$d/job" ]; then
      pid="$("${process.execPath}" "${path.join(BIN, "launchd-job.mjs")}" "$3" "boot-$(cat "$d/job")-$((n + 1))")" || pid=""
      if [ -n "$pid" ]; then printf '%s\\n' "$pid" >> "$d/jobs"; fi
    fi
    printf '%s' "$pid" > "$d/loaded.$label"
    printf '%s' "$3" > "$d/path.$label"
    echo $((n + 1)) > "$d/bootstrap-count"
    exit 0 ;;
esac
exit 64
`,
  { mode: 0o755 },
);
// launchd starting a job, for the stub's bootstrap in job mode: the plist's
// ProgramArguments in its WorkingDirectory with its EnvironmentVariables, plus
// HOME (launchd gives a job the user's; here the case's) and the bootId its
// stand-in server takes the lock with. Detached; prints the pid once the
// stand-in says it listens (its lock is taken by then), else exits 1.
fs.writeFileSync(
  path.join(BIN, "launchd-job.mjs"),
  `import { spawn, spawnSync } from "node:child_process";
const [plist, bootId] = process.argv.slice(2);
const job = JSON.parse(spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plist], { encoding: "utf8" }).stdout);
const [cmd, ...args] = job.ProgramArguments;
const child = spawn(cmd, args, {
  cwd: job.WorkingDirectory || "/",
  env: { ...job.EnvironmentVariables, HOME: process.env.HOME, PROBE_STUB_BOOT_ID: bootId },
  detached: true,
  stdio: ["ignore", "pipe", "ignore"],
});
const fail = () => process.exit(1);
const timer = setTimeout(() => {
  child.kill("SIGKILL");
  fail();
}, 15000);
child.on("exit", fail);
let text = "";
child.stdout.on("data", (d) => {
  text += d;
  if (!/^Scriptorium: /m.test(text)) return;
  clearTimeout(timer);
  child.off("exit", fail);
  child.stdout.destroy();
  child.unref();
  process.stdout.write(String(child.pid));
});
`,
);
// curl, first on PATH for every case: a URL on port 3777 (the default every
// script falls back to, and the owner's live server's port) never leaves the
// stub. It is logged to curl-3777.log and answered as a refused connection
// (exit 7); every other request runs the real curl.
const CURL_TRIPWIRE = path.join(TMP, "curl-3777.log");
fs.writeFileSync(
  path.join(BIN, "curl"),
  `#!/bin/sh
for a in "$@"; do
  case "$a" in
    *:3777|*:3777/*) printf '%s\\n' "$*" >> '${CURL_TRIPWIRE}'; exit 7 ;;
  esac
done
exec /usr/bin/curl "$@"
`,
  { mode: 0o755 },
);
// plutil, recording each -lint in events.log before running the real one.
fs.writeFileSync(
  path.join(BIN, "plutil"),
  `#!/bin/sh
if [ "$1" = "-lint" ] && [ -n "\${PROBE_LAUNCHCTL_DIR:-}" ]; then echo "plutil -lint" >> "$PROBE_LAUNCHCTL_DIR/events.log"; fi
exec /usr/bin/plutil "$@"
`,
  { mode: 0o755 },
);
// `uname` saying Linux, first on PATH for the other-OS case only.
const LINUX_BIN = path.join(TMP, "linux-bin");
fs.mkdirSync(LINUX_BIN);
fs.writeFileSync(path.join(LINUX_BIN, "uname"), "#!/bin/sh\necho Linux\n", { mode: 0o755 });
// `node` for the install cases, so the plist's node never depends on where this
// machine's node lives: NODE_DIR/node (a plain dir) links to this node; a
// fictional Homebrew prefix's Cellar node (a wrapper, so its realpath is its
// own) with the prefix's stable bin/node link to it; another prefix's Cellar
// node with no link at all.
const NODE_DIR = path.join(TMP, "node-bin");
fs.mkdirSync(NODE_DIR);
fs.symlinkSync(process.execPath, path.join(NODE_DIR, "node"));
const nodeWrapper = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  return path.join(dir, "node");
};
const BREW = path.join(TMP, "brew");
const CELLAR_NODE = nodeWrapper(path.join(BREW, "Cellar", "node", "9.9.9", "bin"));
fs.mkdirSync(path.join(BREW, "bin"));
fs.symlinkSync("../Cellar/node/9.9.9/bin/node", path.join(BREW, "bin", "node"));
const LONE_CELLAR_NODE = nodeWrapper(path.join(TMP, "lonebrew", "Cellar", "node", "8.8.8", "bin"));
// A case's PATH with `dir`'s node in place of this machine's.
const nodePath = (dir) => `${BIN}:${dir}:/usr/bin:/bin:/usr/sbin:/sbin`;

const STUB_SERVER = `// Stand-in server.js (probe-service-plist): takes STATE_DIR/server.lock the way
// instance-lock.js writes it, says it listens, and releases the lock on SIGTERM.
// A job the stand-in launchd started (PROBE_STUB_BOOT_ID) takes that bootId,
// and with no state dir in its env, the one config.js resolves (as the server).
// PROBE_STUB_ROTATE_DIE=1 (start.sh's rotated-log read) writes a line, rotates
// its stdout file the way log-rotate.js does (copy to .1, ftruncate), writes
// another and exits 3 before taking the lock.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
let dir = process.env.SCRIPTORIUM_STATE_DIR || process.env.REPORT_VIEWER_STATE_DIR || "";
if (!dir && process.env.PROBE_STUB_BOOT_ID && fs.existsSync(new URL("./config.js", import.meta.url))) {
  dir = (await import("./config.js")).STATE_DIR;
}
if (process.env.PROBE_STUB_ROTATE_DIE === "1") {
  const log = path.join(dir, "logs", "server.log");
  fs.writeSync(1, "rotate-die: before the rotation\\n");
  fs.copyFileSync(log, log + ".1");
  fs.ftruncateSync(1, 0);
  fs.writeSync(1, "rotate-die: after the rotation\\n");
  process.exit(3);
}
const lock = dir ? path.join(dir, "server.lock") : "";
if (lock) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = {
    pid: process.pid,
    port: Number(process.env.PORT) || null,
    root: process.env.PROBE_STUB_ROOT || path.dirname(fileURLToPath(import.meta.url)),
    mode: process.env.PROBE_STUB_MODE || "primary",
    bootId: process.env.PROBE_STUB_BOOT_ID || "boot-" + process.pid,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(lock, JSON.stringify(record) + "\\n", { flag: "wx", mode: 0o600 });
}
process.on("SIGTERM", () => {
  if (lock) fs.rmSync(lock, { force: true });
  process.exit(0);
});
console.log("Scriptorium: http://localhost:" + process.env.PORT + " pid " + process.pid);
setInterval(() => {}, 1 << 30);
`;

const STUB_PREFLIGHT = `// Stand-in restart-preflight.js (probe-service-plist): records its argv (and a
// \`preflight\` line in the case's events.log), then passes, or fails when
// PROBE_PREFLIGHT_FAIL=1.
import fs from "node:fs";
if (process.env.PROBE_PREFLIGHT_LOG) fs.appendFileSync(process.env.PROBE_PREFLIGHT_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.PROBE_LAUNCHCTL_DIR) fs.appendFileSync(process.env.PROBE_LAUNCHCTL_DIR + "/events.log", "preflight\\n");
if (process.env.PROBE_PREFLIGHT_FAIL === "1") {
  process.stderr.write("Preflight failed for " + process.argv[2] + ": server.js imports. Not restarting.\\nprobe says no\\n");
  process.exit(1);
}
process.stdout.write("Preflight passed for " + process.argv[2] + " (0ms).\\n");
`;

// A ptyhost daemon's argv shape, nothing else; PROBE_IGNORE_TERM=1 shrugs off SIGTERM.
fs.writeFileSync(
  path.join(FAKE, "ptyhost.js"),
  `if (process.env.PROBE_IGNORE_TERM === "1") process.on("SIGTERM", () => {});
process.stdout.write("ready\\n");
setInterval(() => {}, 1 << 30);
`,
);
fs.writeFileSync(path.join(FAKE, "other.js"), `process.stdout.write("ready\\n");\nsetInterval(() => {}, 1 << 30);\n`);

// The relative imports of a module: static, side-effect and dynamic.
function localImports(file) {
  const src = fs.readFileSync(file, "utf8");
  const specs = [...src.matchAll(/\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm)]
    .map((m) => m[1] || m[2] || m[3])
    .filter((spec) => spec.startsWith("."));
  return specs.map((spec) => path.resolve(path.dirname(file), spec)).filter((dep) => fs.existsSync(dep));
}

// A fake checkout: the scripts, service-env.mjs and its module graph, the
// stand-in server.js and restart-preflight.js. `full: false` is a checkout a
// plist runs and nothing else (no scripts).
function makeCheckout(name, { full = true, legacyState = false } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: `fixture-${name}`, private: true, type: "module" })}\n`);
  fs.writeFileSync(path.join(dir, "server.js"), STUB_SERVER);
  fs.writeFileSync(path.join(dir, "restart-preflight.js"), STUB_PREFLIGHT);
  if (legacyState) {
    fs.mkdirSync(path.join(dir, ".logs"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".logs", "workspaces.json"), "{}\n");
  }
  if (!full) return dir;
  for (const script of SCRIPTS) fs.copyFileSync(path.join(ROOT, "scripts", script), path.join(dir, "scripts", script));
  const seen = new Set();
  const stack = [path.join(ROOT, "scripts", "service-env.mjs")];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const target = path.join(dir, path.relative(ROOT, file));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(file, target);
    stack.push(...localImports(file));
  }
  fs.appendFileSync(
    path.join(dir, "config.js"),
    '\nconsole.log("[probe] config.js noise on console.log");\nconsole.info("[probe] config.js noise on console.info");\n',
  );
  return dir;
}

const CO = makeCheckout("co");
const CO_LEGACY = makeCheckout("co-legacy");
const SVC = makeCheckout("svc", { full: false, legacyState: true });

function plistXml({ label, workdir = null, args = [process.execPath, "server.js"], env = {}, extra = "" }) {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const envXml = Object.entries(env).map(([k, v]) => `<key>${esc(k)}</key><string>${esc(v)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${esc(label)}</string>
${workdir ? `<key>WorkingDirectory</key><string>${esc(workdir)}</string>` : ""}
<key>ProgramArguments</key><array>${args.map((a) => `<string>${esc(a)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict>${envXml}</dict>
${extra}
</dict></plist>
`;
}

// One case: its HOME (with the plist, if any), its launchctl state, its env.
// `shell` adds to (or, with undefined, removes from) the env the scripts see;
// `withState` exports the case's state dir as SCRIPTORIUM_STATE_DIR; `job`: a
// bootstrap starts the plist's job (the stub launchctl's job mode).
function makeCase(name, { plist = null, plistLabel = null, loaded, loadedFrom = null, list = "", shell = {}, withState = false, job = false } = {}) {
  const dir = path.join(TMP, "cases", name);
  const home = path.join(dir, "home");
  const lc = path.join(dir, "lc");
  const label = `local.scriptorium-probe.${name}`;
  fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
  fs.mkdirSync(lc, { recursive: true });
  fs.writeFileSync(path.join(lc, "calls.log"), "");
  const plistPath = path.join(home, "Library", "LaunchAgents", `${label}.plist`);
  if (plist) fs.writeFileSync(plistPath, plistXml({ label: plistLabel ?? label, ...plist }));
  if (loaded !== undefined) fs.writeFileSync(path.join(lc, `loaded.${label}`), loaded === null ? "" : String(loaded));
  if (loadedFrom) fs.writeFileSync(path.join(lc, `path.${label}`), loadedFrom);
  if (list) fs.writeFileSync(path.join(lc, "list"), list);
  if (job) fs.writeFileSync(path.join(lc, "job"), name);
  const env = {
    PATH: `${BIN}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    USER: os.userInfo().username,
    LOGNAME: os.userInfo().username,
    TMPDIR: os.tmpdir(),
    LANG: "C",
    SCRIPTORIUM_SERVICE_LABEL: label,
    PROBE_LAUNCHCTL_DIR: lc,
    PROBE_PREFLIGHT_LOG: path.join(dir, "preflight.log"),
    ...(withState ? { SCRIPTORIUM_STATE_DIR: path.join(dir, "state") } : {}),
  };
  for (const [key, value] of Object.entries(shell)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const c = {
    name, dir, home, lc, label, plistPath, env,
    state: path.join(dir, "state"),
    calls: () => fs.readFileSync(path.join(lc, "calls.log"), "utf8").split("\n").filter(Boolean),
    events: () => readLines(path.join(lc, "events.log")),
    bootstrapTimes: () => readLines(path.join(lc, "bootstrap-times")).map(Number),
    preflightRuns: () => {
      try {
        return fs.readFileSync(env.PROBE_PREFLIGHT_LOG, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
  };
  return c;
}

// A process run detached (setsid: no controlling terminal), stdin piped.
function run(cmd, args, { env, cwd = TMP, input = "", timeoutMs = 40000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, out: stdout + stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const script = (c, name, args = [], opts = {}) =>
  run("/bin/bash", [path.join(opts.checkout ?? CO, "scripts", name), ...args], { env: c.env, ...opts });
const serviceEnv = (c, args = ["--env"], opts = {}) =>
  run(process.execPath, [path.join(opts.checkout ?? CO, "scripts", "service-env.mjs"), ...args], { env: c.env, ...opts });

// stop.sh under script(1)'s pty: each step's `answer` is typed once its
// `prompt` shows (after the previous step's). script(1) needs a real pipe on
// stdin (node's stdio pipes are sockets, which its tcgetattr refuses), hence
// the `cat |`. stdin stays open until `done` shows: macOS script passes a
// closed stdin on as an EOF that can overtake an answer still queued for the
// pty. `piped` runs `printf '<piped>\n' | bash stop.sh` inside the pty, the
// `echo … |` an agent in an app terminal would try: stdin holds an answer
// while /dev/tty opens, so only reading /dev/tty keeps it from confirming.
// `sent` is how many answers were typed.
function typed(c, args, { steps, done, piped = null, checkout = CO, timeoutMs = 40000 }) {
  return new Promise((resolve) => {
    const stop = path.join(checkout, "scripts", "stop.sh");
    const inner = piped === null
      ? ["/bin/bash", stop, ...args]
      : ["/bin/sh", "-c", 'printf \'%s\\n\' "$PROBE_PIPED_ANSWER" | /bin/bash "$@"', "piped", stop, ...args];
    const child = spawn("/bin/sh", ["-c", 'cat | script -q /dev/null "$@"', "typed", ...inner], {
      cwd: TMP,
      env: piped === null ? c.env : { ...c.env, PROBE_PIPED_ANSWER: piped },
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let sent = 0;
    let from = 0;
    const onData = (d) => {
      out += d;
      while (sent < steps.length) {
        const at = out.indexOf(steps[sent].prompt, from);
        if (at < 0) break;
        from = at + steps[sent].prompt.length;
        child.stdin.write(`${steps[sent].answer}\n`);
        sent += 1;
      }
      if (done.test(out)) child.stdin.end();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out, sent });
    });
  });
}

function parseEnvOut(stdout) {
  const out = {};
  for (const line of stdout.split("\n").filter(Boolean)) {
    const m = /^([A-Z_]+)='(.*)'$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/'\\''/g, "'");
  }
  return out;
}

// A child that says `ready` (or its listen line) on stdout once it runs.
function spawnReady(args, { env = {}, cwd = TMP, ready = /ready|Scriptorium: /, timeoutMs = 10000 } = {}) {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready line from ${args.join(" ")}: ${text}`)), timeoutMs);
    const onData = (d) => {
      text += d;
      if (ready.test(text)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", () => {
      clearTimeout(timer);
      reject(new Error(`exited before ready: ${args.join(" ")}: ${text}`));
    });
  });
}

// A stand-in server.js holding `stateDir`'s lock (none when stateDir is null).
function standIn(stateDir, { mode = "primary", root = null, cwd = TMP, checkout = CO } = {}) {
  const env = { PORT: "4111", PROBE_STUB_MODE: mode };
  if (stateDir) env.SCRIPTORIUM_STATE_DIR = stateDir;
  if (root) env.PROBE_STUB_ROOT = root;
  return spawnReady([path.join(checkout, "server.js"), `--probe-dir=${TMP}`], { env, cwd });
}

// A stand-in ptyhost daemon of `stateDir`, argv in ptyhost-client.js's order:
// `sock` names a socket elsewhere (config.js's /tmp alias for a long dir),
// `cwd` adds the terminal's --cwd after them (it may lie in ANOTHER state dir).
function fakeDaemon(stateDir, { ignoreTerm = false, id = "t1", sock = null, cwd = null } = {}) {
  return spawnReady(
    [
      path.join(FAKE, "ptyhost.js"), "--id", id, "--sock", sock ?? path.join(stateDir, "ptyhost", `${id}.sock`),
      "--transcript", path.join(stateDir, "transcripts", `${id}.log`), ...(cwd ? ["--cwd", cwd] : []),
    ],
    { env: { PROBE_IGNORE_TERM: ignoreTerm ? "1" : "0" } },
  );
}

const alive = (child) => child.exitCode === null && child.signalCode === null;
async function exited(child, ms = 3000) {
  const deadline = Date.now() + ms;
  while (alive(child) && Date.now() < deadline) await sleep(50);
  return !alive(child);
}
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const ENV_NAMES = ["LABEL", "STATE_DIR", "PORT", "ROOT_DIR", "LOG_DIR", "PLIST", "PLIST_WORKDIR", "MODE"];
const show = (r) => JSON.stringify({ code: r.code, out: (r.out ?? "").slice(0, 600) });
const kickstarts = (c) => c.calls().filter((line) => line.startsWith("kickstart"));
const bootouts = (c) => c.calls().filter((line) => line.startsWith("bootout"));
const SUPERVISED_HINT = (pid, label) =>
  `pid ${pid} is supervised by launchd label ${label}; set SCRIPTORIUM_SERVICE_LABEL=${label} (or restart through that label)`;

// --- service-env.mjs --------------------------------------------------------
async function serviceEnvCases() {
  const defaults = makeCase("defaults", { shell: { SCRIPTORIUM_SERVICE_LABEL: undefined } });
  const fromFile = makeCase("from-file", { shell: { SCRIPTORIUM_SERVICE_LABEL: undefined } });
  const labelFile = path.join(fromFile.dir, "label.env");
  fs.writeFileSync(labelFile, "SCRIPTORIUM_SERVICE_LABEL=local.scriptorium-probe.from-file\n");
  fromFile.env.SCRIPTORIUM_ENV_FILES = labelFile;
  const plistEnv = { PORT: "4567", SCRIPTORIUM_MODE: "dev" };
  const plistWins = makeCase("plist-wins", { plist: { workdir: SVC, env: { ...plistEnv, SCRIPTORIUM_STATE_DIR: "/fixture/plist-state" } } });
  const shellWins = makeCase("shell-wins", {
    plist: { workdir: SVC, env: { ...plistEnv, SCRIPTORIUM_STATE_DIR: "/fixture/plist-state" } },
    shell: { PORT: "4999", REPORT_VIEWER_STATE_DIR: "/fixture/shell-state", SCRIPTORIUM_MODE: "probe" },
  });
  const svcDefault = makeCase("svc-default", { plist: { workdir: SVC, env: { PORT: "3777" } } });
  const legacySpelling = makeCase("legacy-spelling", { plist: { workdir: SVC, env: { REPORT_VIEWER_STATE_DIR: "/fixture/legacy-state" } } });
  const conflict = makeCase("conflict", {
    plist: { workdir: SVC, env: { SCRIPTORIUM_STATE_DIR: "/fixture/a", REPORT_VIEWER_STATE_DIR: "/fixture/b" } },
  });
  const mislabeled = makeCase("mislabeled", { plist: { workdir: SVC }, plistLabel: "local.scriptorium-probe.someone-else" });
  const quoted = makeCase("quoted", { shell: { SCRIPTORIUM_STATE_DIR: `${TMP}/it's a "dir" $HOME` } });
  const noisy = makeCase("noisy", { shell: { SCRIPTORIUM_SERVICE_LABEL: "not a label!", SCRIPTORIUM_MODE: "bogus" } });

  const [rDefaults, rFile, rPlist, rShell, rSvc, rLegacy, rConflict, rMislabeled, rQuoted, rNoisy] = await Promise.all(
    [defaults, fromFile, plistWins, shellWins, svcDefault, legacySpelling, conflict, mislabeled, quoted, noisy].map((c) => serviceEnv(c)),
  );
  const e = parseEnvOut(rDefaults.stdout);
  const defaultState = path.join(defaults.home, "Library", "Application Support", "scriptorium");
  check(
    "service-env: no plist and no shell values -> the default label, its plist path, this checkout's default state dir, 3777, primary",
    rDefaults.code === 0 && e.LABEL === "local.scriptorium" &&
      e.PLIST === path.join(defaults.home, "Library", "LaunchAgents", "local.scriptorium.plist") && e.PLIST_WORKDIR === "" &&
      e.ROOT_DIR === CO && e.STATE_DIR === defaultState && e.LOG_DIR === path.join(defaultState, "logs") && e.PORT === "3777" &&
      e.MODE === "primary",
    show(rDefaults),
  );
  check(
    "service-env: the label comes from an env file (SCRIPTORIUM_SERVICE_LABEL there)",
    rFile.code === 0 && parseEnvOut(rFile.stdout).LABEL === "local.scriptorium-probe.from-file",
    show(rFile),
  );
  const p = parseEnvOut(rPlist.stdout);
  check(
    "service-env: the plist's PORT, STATE_DIR and MODE beat config.js's defaults; PLIST_WORKDIR is its WorkingDirectory",
    rPlist.code === 0 && p.LABEL === plistWins.label && p.PLIST === plistWins.plistPath && p.PORT === "4567" &&
      p.STATE_DIR === "/fixture/plist-state" && p.LOG_DIR === "/fixture/plist-state/logs" && p.MODE === "dev" && p.PLIST_WORKDIR === SVC,
    show(rPlist),
  );
  const s = parseEnvOut(rShell.stdout);
  check(
    "service-env: the shell's explicit PORT, STATE_DIR (legacy spelling) and MODE beat the plist's",
    rShell.code === 0 && s.PORT === "4999" && s.STATE_DIR === "/fixture/shell-state" && s.MODE === "probe" && s.PLIST_WORKDIR === SVC,
    show(rShell),
  );
  const d = parseEnvOut(rSvc.stdout);
  check(
    "service-env: a plist naming no state dir -> the default state dir of the checkout it runs, not this one's (and primary there)",
    rSvc.code === 0 && d.STATE_DIR === path.join(SVC, ".logs") && d.ROOT_DIR === CO && d.MODE === "primary",
    show(rSvc),
  );
  check(
    "service-env: the plist's REPORT_VIEWER_STATE_DIR spelling counts too",
    rLegacy.code === 0 && parseEnvOut(rLegacy.stdout).STATE_DIR === "/fixture/legacy-state",
    show(rLegacy),
  );
  check(
    "service-env: two different spellings of STATE_DIR in the plist fail (exit 1, nothing on stdout, both named)",
    rConflict.code === 1 && rConflict.stdout === "" && /SCRIPTORIUM_STATE_DIR vs REPORT_VIEWER_STATE_DIR/.test(rConflict.stderr),
    show(rConflict),
  );
  check(
    "service-env: a plist whose Label is not the label fails (exit 1, nothing on stdout)",
    rMislabeled.code === 1 && rMislabeled.stdout === "" && /local\.scriptorium-probe\.someone-else/.test(rMislabeled.stderr),
    show(rMislabeled),
  );
  const evalQuoted = await run("/bin/bash", ["-c", 'eval "$(node "$1" --env)"; printf %s "$STATE_DIR"', "q", path.join(CO, "scripts", "service-env.mjs")], {
    env: quoted.env,
  });
  check(
    "service-env: a value with ', \" and $ is single-quoted ('\\'') and evals back byte-exact",
    rQuoted.code === 0 && rQuoted.stdout.includes(`STATE_DIR='${TMP}/it'\\''s a "dir" $HOME'\n`) &&
      evalQuoted.code === 0 && evalQuoted.stdout === `${TMP}/it's a "dir" $HOME`,
    `${show(rQuoted)} eval=${JSON.stringify(evalQuoted.stdout)}`,
  );
  const lines = rNoisy.stdout.split("\n");
  check(
    "service-env: stdout is exactly the eight NAME='…' lines while config.js warns (bad label, bad mode) and logs",
    rNoisy.code === 0 && lines.length === 9 && lines[8] === "" &&
      lines.slice(0, 8).every((line, i) => new RegExp(`^${ENV_NAMES[i]}='[^']*'$`).test(line)) &&
      parseEnvOut(rNoisy.stdout).LABEL === "local.scriptorium" && parseEnvOut(rNoisy.stdout).MODE === "dev" &&
      /not a launchd label/.test(rNoisy.stderr) && /SCRIPTORIUM_MODE is not primary/.test(rNoisy.stderr) &&
      /config\.js noise on console\.log/.test(rNoisy.stderr) && /config\.js noise on console\.info/.test(rNoisy.stderr),
    show(rNoisy),
  );
}

async function daemonCases() {
  const c = makeCase("daemons");
  const state = path.join(c.dir, "state");
  const spaced = path.join(c.dir, "state with space");
  const [mine, aliased, sibling, other, visitor, nested, notDaemon, spacedMine] = await Promise.all([
    fakeDaemon(state, { cwd: c.dir }),
    // A long state dir's daemon: its socket under a /tmp-style alias, only its transcript names the dir.
    fakeDaemon(state, { id: "t2", sock: path.join(c.dir, "ptysock-alias", "ptyhost", "t2.sock") }),
    fakeDaemon(`${state}-2`),
    fakeDaemon(path.join(c.dir, "elsewhere")),
    // Another instance's daemon whose terminal cwd is a workspace inside STATE_DIR.
    fakeDaemon(path.join(c.dir, "visitor-state"), { cwd: path.join(state, "workspaces", "ws-fixture", "proj") }),
    // A state dir nested inside STATE_DIR (STATE_DIR is its ancestor).
    fakeDaemon(path.join(state, "nested-state")),
    spawnReady([path.join(FAKE, "other.js"), "--sock", path.join(state, "ptyhost", "x.sock")]),
    fakeDaemon(spaced, { cwd: c.dir }),
  ]);
  const [r, rSpaced] = await Promise.all([serviceEnv(c, ["--daemons", state]), serviceEnv(c, ["--daemons", spaced])]);
  const rows = r.stdout.split("\n").filter(Boolean).map((line) => line.split(" ").map(Number));
  const pids = rows.map((row) => row[0]).sort((a, b) => a - b);
  check(
    "--daemons: exactly the ptyhost daemons whose --transcript (or, without one, --sock) lies in STATE_DIR, the /tmp-alias one too, with RSS; " +
      "not STATE_DIR-2, another dir, a non-daemon naming it, another dir's daemon whose --cwd is inside it, or a dir nested in it",
    r.code === 0 && JSON.stringify(pids) === JSON.stringify([mine.pid, aliased.pid].sort((a, b) => a - b)) && rows.every((row) => row[1] > 0),
    `${show(r)} mine=${mine.pid} aliased=${aliased.pid} sibling=${sibling.pid} other=${other.pid} visitor=${visitor.pid} ` +
      `nested=${nested.pid} notDaemon=${notDaemon.pid}`,
  );
  check(
    "--daemons: a state dir with a space in its path still finds its daemon (prefix match, not an \\S+ capture)",
    rSpaced.code === 0 && rSpaced.stdout.split("\n").filter(Boolean).map((line) => Number(line.split(" ")[0])).join() === String(spacedMine.pid),
    `${show(rSpaced)} spaced=${spacedMine.pid}`,
  );
  for (const child of [mine, aliased, sibling, other, visitor, nested, notDaemon, spacedMine]) child.kill("SIGKILL");
}

// --- stop.sh / server.sh restart, the label not loaded (direct) ----------------
async function directCases() {
  const out = [];
  await Promise.all([
    async () => {
      // A lock holder another label supervises: stop and restart both refuse.
      const c = makeCase("supervised", { withState: true });
      const holder = await standIn(c.state);
      fs.writeFileSync(path.join(c.lc, "list"), `${holder.pid}\t0\tlocal.scriptorium-probe.other\n123\t0\tlocal.unrelated\n`);
      const [stop, restart] = [await script(c, "stop.sh"), await script(c, "server.sh", ["restart"])];
      const hint = SUPERVISED_HINT(holder.pid, "local.scriptorium-probe.other");
      check(
        "stop.sh: a lock holder `launchctl list` names under another label is refused with the label hint, and survives",
        stop.code === 1 && stop.stderr.includes(hint) && alive(holder),
        show(stop),
      );
      check(
        "server.sh restart (direct): the same refusal before anything runs: holder alive, no preflight, no start.sh, no kickstart",
        restart.code === 1 && restart.stderr.includes(hint) && alive(holder) && c.preflightRuns().length === 0 &&
          !fs.existsSync(path.join(c.state, "logs", "server.log")) && kickstarts(c).length === 0 &&
          !c.calls().some((line) => line.startsWith("bootstrap")),
        show(restart),
      );
      out.push(holder);
    },
    async () => {
      // An unsupervised holder serving this checkout stops (SIGTERM, waited for).
      const c = makeCase("direct-stop", { withState: true });
      const holder = await standIn(c.state);
      const r = await script(c, "stop.sh");
      check(
        "stop.sh: an unsupervised server.js holding the lock for this checkout is stopped and waited for",
        r.code === 0 && r.stdout.includes(`Stopped server pid ${holder.pid}.`) && (await exited(holder)) &&
          !fs.existsSync(path.join(c.state, "server.lock")),
        show(r),
      );
    },
    async () => {
      // A holder serving another checkout: refused.
      const c = makeCase("other-root", { withState: true });
      const holder = await standIn(c.state, { root: SVC });
      const r = await script(c, "stop.sh");
      check(
        "stop.sh: a lock holder serving another checkout is refused and survives",
        r.code === 1 && r.stderr.includes(`pid ${holder.pid} serves ${SVC}, not`) && alive(holder),
        show(r),
      );
      out.push(holder);
    },
    async () => {
      // A stale lock (its pid is gone): nothing to stop.
      const c = makeCase("stale", { withState: true });
      const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
      fs.mkdirSync(c.state, { recursive: true });
      fs.writeFileSync(
        path.join(c.state, "server.lock"),
        `${JSON.stringify({ pid: Number(dead.stdout), port: 4111, root: CO, mode: "primary", bootId: "b", startedAt: new Date().toISOString() })}\n`,
      );
      const r = await script(c, "stop.sh");
      check("stop.sh: a stale lock (dead pid) is 'not running', exit 0", r.code === 0 && r.stdout.includes("Server is not running."), show(r));
    },
    async () => {
      // The legacy pidfile, when there is no lock: its pid's cwd must be the checkout.
      const c = makeCase("legacy-here");
      const pidFile = path.join(CO_LEGACY, ".logs", "report-viewer.pid");
      fs.mkdirSync(path.dirname(pidFile), { recursive: true });
      const elsewhere = await standIn(null, { cwd: SVC, checkout: CO_LEGACY });
      fs.writeFileSync(pidFile, `${elsewhere.pid}\n`);
      const refused = await script(c, "stop.sh", [], { checkout: CO_LEGACY });
      check(
        "stop.sh: a legacy pidfile whose pid runs server.js from another directory is refused",
        refused.code === 1 && refused.stderr.includes(`pid ${elsewhere.pid} serves ${SVC}`) && alive(elsewhere),
        show(refused),
      );
      const here = await standIn(null, { cwd: CO_LEGACY, checkout: CO_LEGACY });
      fs.writeFileSync(pidFile, `${here.pid}\n`);
      const stopped = await script(c, "stop.sh", [], { checkout: CO_LEGACY });
      check(
        "stop.sh: with no lock, the legacy .logs/report-viewer.pid names the server to stop (cwd = the checkout), then goes",
        stopped.code === 0 && stopped.stdout.includes(`Stopped server pid ${here.pid}.`) && (await exited(here)) && !fs.existsSync(pidFile) &&
          alive(elsewhere),
        show(stopped),
      );
      out.push(elsewhere);
    },
  ].map((one) => one()));
  return out;
}

// --- stop.sh with the label loaded ----------------------------------------------
async function labelStopCases() {
  await Promise.all([
    async () => {
      const c = makeCase("other-checkout", { plist: { workdir: SVC }, loaded: null });
      const r = await script(c, "stop.sh");
      check(
        "stop.sh (label loaded): from a checkout other than the plist's WorkingDirectory is refused, no bootout",
        r.code === 1 && /stop the service from its own checkout/.test(r.stderr) && bootouts(c).length === 0,
        show(r),
      );
    },
    async () => {
      // Detached, so /dev/tty cannot open: refused whether or not stdin carries
      // the label (stdin is never read; the pty case below is the one that
      // tells reading /dev/tty from reading stdin).
      const c = makeCase("no-tty", { plist: { workdir: CO }, loaded: null });
      const [detached, piped] = [await script(c, "stop.sh"), await script(c, "stop.sh", [], { input: `${c.label}\n` })];
      check(
        "stop.sh (label loaded, its own checkout): no terminal, with or without the label on stdin -> refused, no bootout",
        [detached, piped].every((r) => r.code === 1 && /No terminal to confirm on/.test(r.stderr)) && bootouts(c).length === 0,
        `${show(detached)} | ${show(piped)}`,
      );
    },
    async () => {
      const c = makeCase("piped-with-tty", { plist: { workdir: CO }, loaded: null });
      const prompt = "Type the label to confirm:";
      const r = await typed(c, [], { steps: [{ prompt, answer: "no" }], done: /Not confirmed|Stopped launchd label|failed/, piped: c.label });
      check(
        "stop.sh with a terminal AND the label piped on stdin (`echo <label> | stop.sh`): the answer is read from /dev/tty only (\"no\" typed there), no bootout",
        r.sent === 1 && r.code === 1 && /Not confirmed; nothing stopped/.test(r.out) && bootouts(c).length === 0,
        JSON.stringify(r).slice(0, 600),
      );
    },
    async () => {
      const c = makeCase("typed", { plist: { workdir: CO }, loaded: null });
      const prompt = "Type the label to confirm:";
      const done = /Not confirmed|Stopped launchd label|failed/;
      const wrong = await typed(c, [], { steps: [{ prompt, answer: "yes" }], done });
      check(
        "stop.sh under a terminal: typing anything but the label stops nothing",
        wrong.sent === 1 && wrong.code === 1 && /Not confirmed; nothing stopped/.test(wrong.out) && bootouts(c).length === 0,
        JSON.stringify(wrong).slice(0, 600),
      );
      const right = await typed(c, [], { steps: [{ prompt, answer: c.label }], done });
      check(
        "stop.sh under a terminal: typing the label boots it out (gui/<uid>/<label>)",
        right.sent === 1 && right.code === 0 && /Stopped launchd label/.test(right.out) &&
          JSON.stringify(bootouts(c)) === JSON.stringify([`bootout gui/${UID}/${c.label}`]),
        JSON.stringify(right).slice(0, 600),
      );
    },
  ].map((one) => one()));
}

// --- stop --all --------------------------------------------------------------------
async function stopAllCases() {
  const keep = [];
  await Promise.all([
    async () => {
      const c = makeCase("all-primary", { withState: true });
      const holder = await standIn(c.state, { mode: "primary" });
      const daemon = await fakeDaemon(c.state);
      const [r, ry] = [await script(c, "stop.sh", ["--all"]), await script(c, "stop.sh", ["--all", "--yes"])];
      check(
        "stop --all, detached, primary lock: refused (no terminal for the state dir's name); server and daemon untouched",
        r.code === 1 && /No terminal to confirm on/.test(r.stderr) && alive(holder) && alive(daemon),
        show(r),
      );
      check(
        "stop --all --yes, primary lock: --yes does not apply, still refused",
        ry.code === 1 && /--yes does not apply here: its lock says mode primary/.test(ry.stderr) && alive(holder) && alive(daemon),
        show(ry),
      );
      keep.push(holder, daemon);
    },
    async () => {
      // After a crash: the server is gone, its lock stale (dead pid, mode dev), its daemons live on.
      const c = makeCase("all-stale", { withState: true });
      const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
      fs.mkdirSync(c.state, { recursive: true });
      fs.writeFileSync(
        path.join(c.state, "server.lock"),
        `${JSON.stringify({ pid: Number(dead.stdout), port: 4111, root: CO, mode: "dev", bootId: "b", startedAt: new Date().toISOString() })}\n`,
      );
      const daemon = await fakeDaemon(c.state);
      const r = await script(c, "stop.sh", ["--all", "--yes"]);
      check(
        "stop --all --yes, a stale lock saying mode dev (counts as primary): refused, no typed name, daemon untouched",
        r.code === 1 && /--yes does not apply here: no live instance lock says it is not the primary's/.test(r.stderr) &&
          /No terminal/.test(r.stderr) && alive(daemon),
        show(r),
      );
      keep.push(daemon);
    },
    async () => {
      const c = makeCase("all-nolock", { withState: true });
      const daemon = await fakeDaemon(c.state);
      const r = await script(c, "stop.sh", ["--all", "--yes"]);
      check(
        "stop --all --yes, no lock (counts as primary): refused, daemon untouched",
        r.code === 1 && /no live instance lock says it is not the primary's/.test(r.stderr) && /No terminal/.test(r.stderr) && alive(daemon),
        show(r),
      );
      keep.push(daemon);
    },
    async () => {
      const workdir = path.join(TMP, "cases", "all-plist-logs", "svc");
      const c = makeCase("all-plist-logs", { plist: { workdir }, shell: { SCRIPTORIUM_STATE_DIR: path.join(workdir, ".logs") } });
      fs.mkdirSync(path.join(workdir, ".logs"), { recursive: true });
      const holder = await standIn(path.join(workdir, ".logs"), { mode: "probe" });
      const r = await script(c, "stop.sh", ["--all", "--yes"]);
      check(
        "stop --all --yes, mode probe but STATE_DIR is the plist checkout's .logs: counts as primary, refused",
        r.code === 1 && /--yes does not apply here: it is the \.logs of/.test(r.stderr) && alive(holder),
        show(r),
      );
      keep.push(holder);
    },
    async () => {
      const c = makeCase("all-ask", { withState: true });
      const holder = await standIn(c.state, { mode: "dev" });
      const r = await script(c, "stop.sh", ["--all"]);
      check(
        "stop --all (no --yes), non-primary lock, detached: the y/N question needs a terminal, refused",
        r.code === 1 && /No terminal to confirm on/.test(r.stderr) && alive(holder),
        show(r),
      );
      keep.push(holder);
    },
    async () => {
      const c = makeCase("all-yes", { withState: true });
      const holder = await standIn(c.state, { mode: "probe" });
      const [polite, stubborn, foreign, visitor] = await Promise.all([
        fakeDaemon(c.state, { id: "a" }),
        fakeDaemon(c.state, { id: "b", ignoreTerm: true }),
        fakeDaemon(path.join(c.dir, "other-state")),
        // Another instance's daemon whose terminal runs in a workspace inside this state dir.
        fakeDaemon(path.join(c.dir, "visitor-state"), { id: "v", cwd: path.join(c.state, "workspaces", "ws-fixture") }),
      ]);
      const r = await script(c, "stop.sh", ["--all", "--yes"]);
      check(
        "stop --all --yes, non-primary lock: stops the server, SIGTERMs the dir's daemons, SIGKILLs the one that stays, " +
          "spares another dir's, and another dir's whose --cwd lies inside this one",
        r.code === 0 && r.stdout.includes(`Stopped server pid ${holder.pid}.`) &&
          /Ended 2 terminal daemon\(s\) in .* \(1 after SIGKILL\)/.test(r.stdout) &&
          (await exited(holder)) && (await exited(polite)) && (await exited(stubborn)) && stubborn.signalCode === "SIGKILL" &&
          polite.signalCode === "SIGTERM" && alive(foreign) && alive(visitor),
        `${show(r)} polite=${polite.signalCode} stubborn=${stubborn.signalCode} visitor=${alive(visitor)}`,
      );
      keep.push(foreign, visitor);
    },
  ].map((one) => one()));
  return keep;
}

// --- stop --all with the label loaded ------------------------------------------------
// The label is booted out, then STATE_DIR's daemons end: STATE_DIR must be the
// label's, and both the label and the state dir's name are typed.
async function labelAllCases() {
  const keep = [];
  const done = /Not confirmed|Nothing stopped|Stopped launchd label|failed/;
  await Promise.all([
    async () => {
      // The shell's STATE_DIR (which beats the plist's) names a scratch dir while
      // the label's job runs on its own: refused before any prompt, even with a terminal.
      const svcState = path.join(TMP, "cases", "all-label-override", "svc-state");
      const c = makeCase("all-label-override", { plist: { workdir: CO, env: { SCRIPTORIUM_STATE_DIR: svcState } }, withState: true });
      const job = await standIn(svcState);
      fs.writeFileSync(path.join(c.lc, `loaded.${c.label}`), String(job.pid));
      fs.writeFileSync(path.join(c.lc, "bootout-kills"), "");
      const [jobDaemon, scratchDaemon] = await Promise.all([fakeDaemon(svcState, { id: "s" }), fakeDaemon(c.state, { id: "x" })]);
      const r = await typed(c, ["--all"], { steps: [{ prompt: "to confirm:", answer: "state" }], done });
      check(
        "stop --all (label loaded, its job on its own dir, the shell's STATE_DIR naming another): refused before any prompt " +
          "(a terminal present), no bootout, the job and both dirs' daemons untouched",
        r.sent === 0 && r.code === 1 && r.out.includes(`launchd label ${c.label}'s job (pid ${job.pid}) does not hold ${c.state}`) &&
          bootouts(c).length === 0 && alive(job) && alive(jobDaemon) && alive(scratchDaemon),
        JSON.stringify(r).slice(0, 700),
      );
      keep.push(job, jobDaemon, scratchDaemon);
    },
    async () => {
      // The label loaded but not running: the shell's STATE_DIR must be the plist's.
      const svcState = path.join(TMP, "cases", "all-label-idle-override", "svc-state");
      const c = makeCase("all-label-idle-override", {
        plist: { workdir: CO, env: { SCRIPTORIUM_STATE_DIR: svcState } }, loaded: null, withState: true,
      });
      const daemon = await fakeDaemon(c.state);
      const r = await script(c, "stop.sh", ["--all"]);
      check(
        "stop --all (label loaded, not running, the shell's STATE_DIR not the plist's): refused naming both dirs, no prompt, no bootout",
        r.code === 1 && r.stderr.includes(`launchd label ${c.label} serves ${svcState}, not ${c.state}`) && !/No terminal/.test(r.stderr) &&
          bootouts(c).length === 0 && alive(daemon),
        show(r),
      );
      keep.push(daemon);
    },
    async () => {
      // Not running, no override: the plist's dir is STATE_DIR, so it reaches
      // the label prompt (detached: no terminal for it). --yes never skips the label.
      const state = path.join(TMP, "cases", "all-label-idle", "state");
      const c = makeCase("all-label-idle", { plist: { workdir: CO, env: { SCRIPTORIUM_STATE_DIR: state } }, loaded: null });
      const [r, ry] = [await script(c, "stop.sh", ["--all"]), await script(c, "stop.sh", ["--all", "--yes"])];
      check(
        "stop --all [--yes] (label loaded, not running, STATE_DIR the plist's): passes the ownership check, then the label prompt needs a terminal",
        [r, ry].every((x) => x.code === 1 && /No terminal to confirm on/.test(x.stderr) && !/does not hold|serves .*, not /.test(x.stderr)) &&
          bootouts(c).length === 0,
        `${show(r)} | ${show(ry)}`,
      );
    },
    async () => {
      // The label's job holds STATE_DIR (mode dev): --yes would skip the y/N, never the label.
      const state = path.join(TMP, "cases", "all-label-yes", "state");
      const c = makeCase("all-label-yes", { plist: { workdir: CO, env: { SCRIPTORIUM_STATE_DIR: state } } });
      const job = await standIn(state, { mode: "dev" });
      fs.writeFileSync(path.join(c.lc, `loaded.${c.label}`), String(job.pid));
      const r = await script(c, "stop.sh", ["--all", "--yes"]);
      check(
        "stop --all --yes (label loaded, its job holds a non-primary STATE_DIR): the label must still be typed; detached -> refused, no bootout",
        r.code === 1 && /No terminal to confirm on/.test(r.stderr) && bootouts(c).length === 0 && alive(job),
        show(r),
      );
      keep.push(job);
    },
    async () => {
      // The label's job holds STATE_DIR (primary): the label, then the state dir's name.
      const state = path.join(TMP, "cases", "all-label-typed", "state");
      const c = makeCase("all-label-typed", { plist: { workdir: CO, env: { SCRIPTORIUM_STATE_DIR: state } } });
      const job = await standIn(state);
      fs.writeFileSync(path.join(c.lc, `loaded.${c.label}`), String(job.pid));
      fs.writeFileSync(path.join(c.lc, "bootout-kills"), "");
      const [daemon, visitor] = await Promise.all([
        fakeDaemon(state),
        fakeDaemon(path.join(c.dir, "visitor-state"), { id: "v", cwd: path.join(state, "workspaces", "ws-fixture") }),
      ]);
      const labelStep = { prompt: "Type the label to confirm:", answer: c.label };
      const wrong = await typed(c, ["--all"], { steps: [labelStep, { prompt: "Type its name (state) to confirm:", answer: "nope" }], done });
      check(
        "stop --all under a terminal (label loaded, its job holds STATE_DIR): the label typed but not the state dir's name -> nothing stopped",
        wrong.sent === 2 && wrong.code === 1 && /Not confirmed; nothing stopped/.test(wrong.out) && bootouts(c).length === 0 &&
          alive(job) && alive(daemon),
        JSON.stringify(wrong).slice(0, 700),
      );
      const right = await typed(c, ["--all"], { steps: [labelStep, { prompt: "Type its name (state) to confirm:", answer: "state" }], done: /Ended \d+|No terminal daemons|Not confirmed|Nothing stopped|failed/ });
      check(
        "stop --all under a terminal: the label and the state dir's name typed -> boots the label out, its job exits, " +
          "the dir's daemon ends, another dir's (its --cwd inside) survives",
        right.sent === 2 && right.code === 0 && JSON.stringify(bootouts(c)) === JSON.stringify([`bootout gui/${UID}/${c.label}`]) &&
          /Ended 1 terminal daemon\(s\)/.test(right.out) && (await exited(job)) && (await exited(daemon)) && alive(visitor),
        JSON.stringify(right).slice(0, 700),
      );
      keep.push(visitor);
    },
  ].map((one) => one()));
  return keep;
}

// --- server.sh restart under launchd ------------------------------------------------
async function launchdRestartCases() {
  const keep = [];
  await Promise.all([
    async () => {
      const c = makeCase("restart-ok", { plist: { workdir: SVC } });
      const job = await standIn(path.join(c.dir, "job-state"));
      fs.writeFileSync(path.join(c.lc, `loaded.${c.label}`), String(job.pid));
      const r = await script(c, "server.sh", ["restart"]);
      const runs = c.preflightRuns();
      check(
        "server.sh restart (label loaded): exit 0, the plist checkout's preflight ran with --plist <plist>",
        r.code === 0 && runs.length === 1 && JSON.stringify(runs[0]) === JSON.stringify([SVC, "--plist", c.plistPath]),
        `${show(r)} runs=${JSON.stringify(runs)}`,
      );
      check(
        "server.sh restart (label loaded): exactly `kickstart -k gui/<uid>/<label>` after the preflight, no other mutation, nothing killed",
        JSON.stringify(kickstarts(c)) === JSON.stringify([`kickstart -k gui/${UID}/${c.label}`]) &&
          c.calls().every((line) => /^(print|kickstart) /.test(line)) && alive(job),
        JSON.stringify(c.calls()),
      );
      keep.push(job);
    },
    async () => {
      const c = makeCase("restart-refused", { plist: { workdir: SVC }, loaded: null, shell: { PROBE_PREFLIGHT_FAIL: "1" } });
      const r = await script(c, "server.sh", ["restart"]);
      check(
        "server.sh restart (label loaded): a failed preflight exits non-zero and never kickstarts",
        r.code !== 0 && /probe says no/.test(r.stderr) && kickstarts(c).length === 0,
        show(r),
      );
    },
    async () => {
      const c = makeCase("kickstart-fails", { plist: { workdir: SVC }, loaded: null });
      fs.writeFileSync(path.join(c.lc, "kickstart-fails"), "");
      const r = await script(c, "server.sh", ["restart"]);
      check(
        "server.sh restart (label loaded): a failed kickstart exits non-zero, saying so",
        r.code !== 0 && /kickstart -k .* failed/.test(r.stderr),
        show(r),
      );
    },
  ].map((one) => one()));
  return keep;
}

// --- start.sh ----------------------------------------------------------------------
async function startCases() {
  await Promise.all([
    async () => {
      const c = makeCase("start-direct", { shell: { PORT: "4222" }, withState: true });
      const first = await script(c, "start.sh");
      const pid1 = Number(/PID: (\d+)/.exec(first.stdout)?.[1]);
      const lock1 = JSON.parse(fs.readFileSync(path.join(c.state, "server.lock"), "utf8"));
      const modeOf = (dir) => fs.statSync(dir).mode & 0o777;
      check(
        "start.sh (direct): starts server.js, reports its pid once it holds the lock; STATE_DIR and LOG_DIR are 0700; no pidfile",
        first.code === 0 && pid1 > 0 && lock1.pid === pid1 && pidAlive(pid1) && modeOf(c.state) === 0o700 &&
          modeOf(path.join(c.state, "logs")) === 0o700 && !fs.existsSync(path.join(CO, ".logs", "report-viewer.pid")),
        show(first),
      );
      const again = await script(c, "start.sh");
      check(
        "start.sh (direct): a live lock for this checkout is 'already running', no second server",
        again.code === 0 && again.stdout.includes("Already running") && again.stdout.includes(`PID: ${pid1}`) &&
          JSON.parse(fs.readFileSync(path.join(c.state, "server.lock"), "utf8")).pid === pid1,
        show(again),
      );
      const stop1 = await script(c, "stop.sh");
      const second = await script(c, "start.sh");
      const pid2 = Number(/PID: (\d+)/.exec(second.stdout)?.[1]);
      const log = fs.readFileSync(path.join(c.state, "logs", "server.log"), "utf8");
      check(
        "start.sh (direct): server.log is appended across runs, never truncated",
        stop1.code === 0 && !pidAlive(pid1) && second.code === 0 && pid2 > 0 && pid2 !== pid1 &&
          log.includes(`pid ${pid1}`) && log.includes(`pid ${pid2}`) && log.indexOf(`pid ${pid1}`) < log.indexOf(`pid ${pid2}`),
        `${show(second)} log=${JSON.stringify(log)}`,
      );
      const stop2 = await script(c, "stop.sh");
      check("stop.sh: stops the second direct server too", stop2.code === 0 && !pidAlive(pid2), show(stop2));
    },
    async () => {
      // A boot that rotates server.log (log-rotate.js) and then dies: the log
      // is shorter than start.sh's offset, so this run's lines are .1's from
      // the offset on, then the live file's.
      const c = makeCase("start-rotated", { shell: { PORT: "4223", PROBE_STUB_ROTATE_DIE: "1" }, withState: true });
      fs.mkdirSync(path.join(c.state, "logs"), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(c.state, "logs", "server.log"), "an earlier run's line\n".repeat(400));
      const r = await script(c, "start.sh");
      const lines = r.stderr.split("\n");
      check(
        "start.sh (direct): a boot that rotated server.log and died prints this run's lines from .1 and the live file, nothing earlier",
        r.code === 1 && /Server failed to start/.test(r.stderr) &&
          lines.indexOf("rotate-die: before the rotation") >= 0 &&
          lines.indexOf("rotate-die: before the rotation") < lines.indexOf("rotate-die: after the rotation") &&
          !r.stderr.includes("an earlier run's line"),
        show(r),
      );
    },
    async () => {
      const c = makeCase("start-launchd", { plist: { workdir: SVC } });
      const r = await script(c, "start.sh");
      const runs = c.preflightRuns();
      check(
        "start.sh (plist installed, label not loaded): preflight with --plist, then bootstrap and kickstart, all label-driven",
        r.code === 0 && runs.length === 1 && runs[0][1] === "--plist" &&
          JSON.stringify(c.calls()) === JSON.stringify([
            `print gui/${UID}/${c.label}`,
            `bootstrap gui/${UID} ${c.plistPath}`,
            `kickstart -k gui/${UID}/${c.label}`,
          ]),
        `${show(r)} calls=${JSON.stringify(c.calls())}`,
      );
    },
  ].map((one) => one()));
}

// --- server.sh status -------------------------------------------------------------
async function statusCases() {
  const statusTokens = [];
  const api = http.createServer((req, res) => {
    if (req.url === "/api/config") {
      statusTokens.push(req.headers["x-scriptorium-token"] ?? null);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ bootId: "boot-fixture-7", instance: { mode: "probe", source: "env" } }));
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  const port = api.address().port;
  const keep = [];
  await Promise.all([
    async () => {
      const state = path.join(TMP, "cases", "status-live", "state");
      const c = makeCase("status-live", { plist: { workdir: SVC, env: { PORT: String(port), SCRIPTORIUM_STATE_DIR: state } } });
      const job = await standIn(state, { mode: "probe" });
      const daemon = await fakeDaemon(state);
      writeTokenHeader(state);
      fs.writeFileSync(path.join(c.lc, `loaded.${c.label}`), String(job.pid));
      const lockBefore = fs.readFileSync(path.join(state, "server.lock"));
      const r = await script(c, "server.sh", ["status"]);
      check(
        "server.sh status: label pid, hand-made plist, the lock (= the label's pid), /api/config mode + bootId, 1 daemon",
        r.code === 0 && r.stdout.includes(`label:    ${c.label} loaded, pid ${job.pid}`) &&
          r.stdout.includes(`plist:    ${c.plistPath} (hand-made), runs ${SVC}`) &&
          r.stdout.includes(`lock:     live, pid ${job.pid}, port 4111, mode probe, root ${CO} = the label's pid`) &&
          r.stdout.includes(`answers: mode probe, bootId boot-fixture-7`) && /daemons: {2}1 ptyhost, \d+ MB RSS/.test(r.stdout),
        show(r),
      );
      check(
        "server.sh status sends the state dir's API token header (curl -H @<file>)",
        statusTokens.length === 1 && statusTokens[0] === TOKEN,
        JSON.stringify(statusTokens.map((t) => (t === TOKEN ? "<fixture>" : t))),
      );
      check(
        "server.sh status is read-only: only `launchctl print`, the lock byte-identical, nothing signalled",
        c.calls().every((line) => line.startsWith("print ")) && fs.readFileSync(path.join(state, "server.lock")).equals(lockBefore) &&
          alive(job) && alive(daemon),
        JSON.stringify(c.calls()),
      );
      fs.rmSync(path.join(state, "api-token.header"));
      const bare = await script(c, "server.sh", ["status"]);
      check(
        "server.sh status: no header file in the state dir -> no token header (curl -H @/dev/null), still answered",
        bare.code === 0 && bare.stdout.includes(`answers: mode probe, bootId boot-fixture-7`) &&
          statusTokens.length === 2 && statusTokens[1] === null,
        `${show(bare)} tokens=${JSON.stringify(statusTokens.map((t) => (t === TOKEN ? "<fixture>" : t)))}`,
      );
      keep.push(job, daemon);
    },
    async () => {
      const c = makeCase("status-generated", {
        plist: { workdir: SVC, env: { PORT: "1" }, extra: "<key>ScriptoriumGenerator</key><string>service.sh 1.5b-fixture</string>" },
      });
      const r = await script(c, "server.sh", ["status"]);
      check(
        "server.sh status: a plist with the generator marker names it; not loaded; no lock; no answer",
        r.code === 0 && r.stdout.includes(`label:    ${c.label} not loaded`) && r.stdout.includes("(generated by service.sh 1.5b-fixture)") &&
          r.stdout.includes("lock:     none") && r.stdout.includes("server:   no answer on 127.0.0.1:1") && r.stdout.includes("daemons:  0 ptyhost"),
        show(r),
      );
    },
  ].map((one) => one()));
  api.close();
  return keep;
}

// --- Static checks and refusals ------------------------------------------------------
async function staticCases() {
  const bashes = [...new Set(["/bin/bash", spawnSync("/usr/bin/env", ["which", "bash"], { encoding: "utf8" }).stdout.trim()].filter(Boolean))];
  for (const bash of bashes) {
    const bad = SCRIPTS.filter((name) => spawnSync(bash, ["-n", path.join(ROOT, "scripts", name)]).status !== 0);
    check(`bash -n (${bash}) passes on ${SCRIPTS.join(", ")}`, bad.length === 0, bad.join(", "));
  }
  const literal = [...SCRIPTS, "service-env.mjs"].filter((name) =>
    /\b(?:com|org|net|io|dev|me)\.[A-Za-z0-9_-]+\.report-viewer\b|LAUNCH_LABEL/.test(fs.readFileSync(path.join(ROOT, "scripts", name), "utf8")),
  );
  check("no per-person label literal (com.<login>.report-viewer) or LAUNCH_LABEL left in the service scripts", literal.length === 0, literal.join(", "));

  const c = makeCase("env-fails", { plist: { workdir: CO }, loaded: null, shell: { SCRIPTORIUM_STATE_DIR: "/fixture/a", REPORT_VIEWER_STATE_DIR: "/fixture/b" } });
  const results = await Promise.all(["stop.sh", "start.sh"].map((name) => script(c, name)).concat([script(c, "server.sh", ["restart"])]));
  check(
    "a failing service-env (conflicting STATE_DIR spellings) makes stop/start/restart refuse before any launchctl call",
    results.every((r) => r.code === 1 && r.stderr.includes("service-env failed; not touching the server")) && c.calls().length === 0,
    results.map(show).join(" | "),
  );
  const ok = makeCase("usage", { plist: { workdir: CO }, loaded: null });
  const usage = await Promise.all([
    script(ok, "server.sh", ["bogus"]),
    script(ok, "server.sh", ["restart", "now"]),
    script(ok, "stop.sh", ["--bogus"]),
    script(ok, "server.sh", ["stop", "--yes"]),
  ]);
  check(
    "usage errors exit 2 (an unknown command, an extra argument, an unknown stop option, --yes without --all through server.sh) and touch nothing",
    usage.every((r) => r.code === 2) && ok.calls().length === 0,
    usage.map(show).join(" | "),
  );
}

// --- scripts/service.sh (1.5b) -----------------------------------------------------
const plutilJson = (file) => {
  const r = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", file], { encoding: "utf8" });
  return r.status === 0 ? JSON.parse(r.stdout) : null;
};
const lintOk = (file) => spawnSync("/usr/bin/plutil", ["-lint", file], { encoding: "utf8" }).status === 0;
const modeOf = (file) => fs.statSync(file).mode & 0o777;
// Two dicts with the same entries, in any order (plutil -convert json does not
// keep a dict's key order).
const sameDict = (a, b) => {
  const sorted = (o) => JSON.stringify(Object.entries(o ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)));
  return Boolean(a) && Boolean(b) && sorted(a) === sorted(b);
};
const service = (c, args, opts = {}) => script(c, "service.sh", args, opts);
const agentsDir = (c) => path.dirname(c.plistPath);
const PRINT = (c) => `launchctl print gui/${UID}/${c.label}`;
const BOOTSTRAP = (c) => `launchctl bootstrap gui/${UID} ${c.plistPath}`;
const RECOVERY = (c) => `launchctl bootstrap gui/$(id -u) "${c.plistPath}"`;

// A stand-in /api/config for one case: bootId boot-<case>-<bootstraps so far>
// (the bootId a job-mode case's stand-in job holds the lock with). Options:
// `untilBootstrap`: nothing listens before the first bootstrap (install's
// pre-check sees the port refuse); `lagMs`: the old bootId still answers that
// long after each bootstrap; `bootId`: always that one (a foreign server);
// `holdFirstMs`: the first request is answered only that late (past curl's 2 s).
async function configStub(c, { untilBootstrap = false, lagMs = 0, bootId = null, holdFirstMs = 0 } = {}) {
  const count = () => Number(readLines(path.join(c.lc, "bootstrap-count"))[0] || 0);
  let requests = 0;
  const tokens = [];
  const server = http.createServer((req, res) => {
    requests += 1;
    if (req.url !== "/api/config") {
      res.statusCode = 404;
      res.end();
      return;
    }
    tokens.push(req.headers["x-scriptorium-token"] ?? null);
    let n = count();
    if (lagMs && n > 0 && Date.now() - (c.bootstrapTimes().at(-1) ?? 0) < lagMs) n -= 1;
    const answer = () => {
      if (res.socket?.destroyed) return; // curl gave up (a held first answer)
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ bootId: bootId ?? `boot-${c.name}-${n}`, instance: { mode: "primary", source: "env" } }));
    };
    if (requests === 1 && holdFirstMs) setTimeout(answer, holdFirstMs);
    else answer();
  });
  const port = await freePort();
  let poll = null;
  if (untilBootstrap) {
    poll = setInterval(() => {
      if (count() === 0) return;
      clearInterval(poll);
      poll = null;
      server.listen(port, "127.0.0.1");
    }, 25);
  } else {
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  }
  return {
    port,
    // The x-scriptorium-token each /api/config request carried (null: none).
    tokens: () => [...tokens],
    close: () => {
      if (poll) clearInterval(poll);
      server.close();
      server.closeAllConnections();
    },
  };
}
// Any other HTTP answer on a port of its own.
async function httpStub(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function renderCases() {
  const before = { log: console.log, info: console.info };
  const mod = await import(pathToFileURL(path.join(ROOT, "scripts", "service-env.mjs")).href);
  check(
    "service-env.mjs imports without side effects (no CLI run, console.log/info untouched)",
    console.log === before.log && console.info === before.info && typeof mod.renderLaunchAgentPlist === "function" && process.exitCode !== 1,
  );
  const tricky = `a<b>&"c'd\r]]>`;
  const opts = {
    label: "local.scriptorium-probe.render",
    program: ["/opt/fixture & co/<node>", "/srv/it's/server.js"],
    workingDirectory: "/srv/it's",
    env: [["PORT", "4321"], ["PROBE_TRICKY", tricky], ["PROBE_SPACE", "App Support/x y"]],
    stdoutPath: "/srv/s/logs/service.out.log",
    stderrPath: "/srv/s/logs/service.err.log",
  };
  const xml = mod.renderLaunchAgentPlist(opts);
  const file = path.join(TMP, "render.plist");
  fs.writeFileSync(file, xml);
  const json = plutilJson(file);
  check(
    "renderLaunchAgentPlist: & < > \" ' and CR escaped; plutil -lint passes and every value round-trips byte-exact",
    lintOk(file) && json !== null && /&amp;/.test(xml) && /&lt;/.test(xml) && /&gt;/.test(xml) && /&quot;/.test(xml) && /&apos;/.test(xml) &&
      /&#13;/.test(xml) && json.Label === opts.label && JSON.stringify(json.ProgramArguments) === JSON.stringify(opts.program) &&
      json.WorkingDirectory === opts.workingDirectory && sameDict(json.EnvironmentVariables, Object.fromEntries(opts.env)) &&
      json.StandardOutPath === opts.stdoutPath && json.StandardErrorPath === opts.stderrPath && json.RunAtLoad === true,
    xml,
  );
  const scripts = ["server.sh", "service.sh"].map((name) => fs.readFileSync(path.join(ROOT, "scripts", name), "utf8"));
  check(
    "the generator marker is a KEY (ScriptoriumGenerator, the one server.sh status and service.sh read) plus a comment; KeepAlive by default",
    mod.GENERATOR_MARKER_KEY === "ScriptoriumGenerator" && json?.ScriptoriumGenerator === mod.GENERATOR_MARKER &&
      /<!-- Generated by scriptorium's scripts\/service\.sh install\./.test(xml) && json?.KeepAlive === true &&
      scripts.every((text) => text.includes(`GENERATOR_MARKER_KEY="${mod.GENERATOR_MARKER_KEY}"`)),
    JSON.stringify(json),
  );
  const noKeep = mod.renderLaunchAgentPlist({ ...opts, keepAlive: false });
  check("renderLaunchAgentPlist: keepAlive:false leaves KeepAlive out", !/KeepAlive/.test(noKeep) && /RunAtLoad/.test(noKeep));
  const throwsOn = (patch) => {
    try {
      mod.renderLaunchAgentPlist({ ...opts, ...patch });
      return false;
    } catch (error) {
      return error instanceof TypeError;
    }
  };
  check(
    "renderLaunchAgentPlist: a control character, U+FFFF or a lone surrogate (no XML form) throws a TypeError; so does a missing label",
    throwsOn({ env: [["X", "a\u0001b"]] }) && throwsOn({ workingDirectory: "/a￿b" }) && throwsOn({ label: "x\ud800" }) && throwsOn({ label: "" }),
  );
  const shapes = ["xoxb-1", "xoxp-2-3", "token=ghp_abc", "github_pat_11A", "sk-ant-api03", "AKIAABCDEFGHIJKL"].map(mod.secretShape);
  const clean = ["/Users/ada/notes", "xoxz-1", "ghp_", "AKIA1", "mask-ant", "primary"].map(mod.secretShape);
  check(
    "secretShape: Slack, GitHub, Anthropic and AWS key shapes; not a path, an unknown xox letter, a bare prefix or a word",
    shapes.every(Boolean) && clean.every((x) => x === null),
    JSON.stringify({ shapes, clean }),
  );

  // chooseNodeBinary on real files: a PATH dir's stable link, the prefix's
  // bin/node, its opt/<formula> link, a link to another node skipped.
  const choose = mod.chooseNodeBinary;
  const stableDir = path.join(TMP, "stable-bin");
  fs.mkdirSync(stableDir);
  fs.symlinkSync(CELLAR_NODE, path.join(stableDir, "node"));
  const optCellar = nodeWrapper(path.join(TMP, "brew-opt", "Cellar", "node@24", "7.7.7", "bin"));
  fs.mkdirSync(path.join(TMP, "brew-opt", "opt"));
  fs.symlinkSync("../Cellar/node@24/7.7.7", path.join(TMP, "brew-opt", "opt", "node@24"));
  const nvmNode = nodeWrapper(path.join(TMP, "home-fixture", ".nvm", "versions", "node", "v1.2.3", "bin"));
  const picks = {
    plain: choose(path.join(NODE_DIR, "node"), { pathDirs: [NODE_DIR] }),
    pathLink: choose(CELLAR_NODE, { pathDirs: [path.dirname(CELLAR_NODE), NODE_DIR, stableDir] }),
    prefix: choose(CELLAR_NODE, { pathDirs: [path.dirname(CELLAR_NODE), NODE_DIR] }),
    opt: choose(optCellar, { pathDirs: [path.dirname(optCellar)] }),
    lone: choose(LONE_CELLAR_NODE, { pathDirs: [path.dirname(LONE_CELLAR_NODE)] }),
    nvm: choose(nvmNode, { pathDirs: [path.dirname(nvmNode)] }),
  };
  check(
    "chooseNodeBinary: a plain node stays; a Cellar node -> the first stable link to the SAME binary (a PATH dir's, else the prefix's " +
      "bin/node, else opt/<formula>), a link to another node skipped; none -> kept with a warning (Cellar or a version manager)",
    picks.plain.node === path.join(NODE_DIR, "node") && !picks.plain.note && !picks.plain.warning &&
      picks.pathLink.node === path.join(stableDir, "node") && /a stable link to .*Cellar/.test(picks.pathLink.note) &&
      picks.prefix.node === path.join(BREW, "bin", "node") && !picks.prefix.warning &&
      picks.opt.node === path.join(TMP, "brew-opt", "opt", "node@24", "bin", "node") &&
      picks.lone.node === LONE_CELLAR_NODE && /Homebrew's versioned Cellar dir, and no stable link/.test(picks.lone.warning) && !picks.lone.note &&
      picks.nvm.node === nvmNode && /a version manager's dir/.test(picks.nvm.warning),
    JSON.stringify(picks),
  );

  // The installer's LANG (phase 1 increment 1.7): one ending in UTF-8 becomes
  // the plist's SCRIPTORIUM_TERMINAL_LOCALE, after the state dir and before
  // PATH; any other LANG, or none, adds nothing; an --env naming that knob in
  // either spelling wins, and the LANG one is left out (one value, one spelling).
  const locales = ["de_DE.UTF-8", "C.utf8", "fr_FR.Utf-8", " ja_JP.UTF-8 ", "C", "en_GB.ISO8859-1", "UTF-8@x", "", undefined]
    .map((lang) => mod.installerLocale(lang));
  check(
    "installerLocale: a LANG ending in UTF-8 or utf8 (any case, trimmed) is kept; C, ISO8859-1, a UTF-8 not at the end, empty and unset are not",
    JSON.stringify(locales) === JSON.stringify(["de_DE.UTF-8", "C.utf8", "fr_FR.Utf-8", "ja_JP.UTF-8", "", "", "", "", ""]),
    JSON.stringify(locales),
  );
  const facts = {
    secretKeys: [], defaultLabel: "local.scriptorium-probe.locale", defaultStateDir: "/fx/state", defaultPort: 3777,
    rootDir: "/fx/co", home: "/fx/home", cwd: "/fx",
  };
  // The plist's EnvironmentVariables in order (the XML's own; plutil's JSON sorts).
  const planEnv = (records) => {
    const { problems, xml } = mod.checkInstallRequest([["node", "/fx/node-bin/node"], ...records], facts);
    if (problems.length) return problems;
    const dict = /<key>EnvironmentVariables<\/key>\n\t<dict>\n([\s\S]*?)\t<\/dict>/.exec(xml)?.[1] ?? "";
    return [...dict.matchAll(/\t\t<key>([^<]+)<\/key>\n\t\t<string>([^<]*)<\/string>/g)].map((m) => `${m[1]}=${m[2]}`);
  };
  const head = ["PORT=3777", "SCRIPTORIUM_MODE=primary", "SCRIPTORIUM_SERVICE_LABEL=local.scriptorium-probe.locale"];
  const tail = "PATH=/fx/node-bin:/usr/bin:/bin:/usr/sbin:/sbin";
  const localeCases = {
    utf8: [planEnv([["lang", "de_DE.UTF-8"]]), [...head, "SCRIPTORIUM_TERMINAL_LOCALE=de_DE.UTF-8", tail]],
    withStateDir: [planEnv([["state-dir", "/fx/s"], ["lang", "C.utf8"]]),
      [...head, "SCRIPTORIUM_STATE_DIR=/fx/s", "SCRIPTORIUM_TERMINAL_LOCALE=C.utf8", tail]],
    notUtf8: [planEnv([["lang", "en_GB.ISO8859-1"]]), [...head, tail]],
    none: [planEnv([]), [...head, tail]],
    envCanonical: [planEnv([["lang", "de_DE.UTF-8"], ["env", "SCRIPTORIUM_TERMINAL_LOCALE=fr_FR.UTF-8"]]),
      [...head, tail, "SCRIPTORIUM_TERMINAL_LOCALE=fr_FR.UTF-8"]],
    envLegacy: [planEnv([["lang", "de_DE.UTF-8"], ["env", "REPORT_VIEWER_TERMINAL_LOCALE=fr_FR.UTF-8"]]),
      [...head, tail, "REPORT_VIEWER_TERMINAL_LOCALE=fr_FR.UTF-8"]],
  };
  const twice = planEnv([["lang", "de_DE.UTF-8"], ["lang", "fr_FR.UTF-8"]]);
  check(
    "checkInstallRequest: a UTF-8 lang record is SCRIPTORIUM_TERMINAL_LOCALE (after the state dir, before PATH); a non-UTF-8 or no " +
      "lang adds none; an --env of the knob in either spelling replaces it (no second spelling); a second lang record is refused",
    Object.values(localeCases).every(([got, want]) => JSON.stringify(got) === JSON.stringify(want)) &&
      twice.length === 1 && twice[0] === 'unexpected request field "lang"',
    JSON.stringify({ ...Object.fromEntries(Object.entries(localeCases).map(([k, [got]]) => [k, got])), twice }),
  );
}

async function installCases() {
  await Promise.all([
    async () => {
      const c = makeCase("install-ok", { shell: { PATH: nodePath(NODE_DIR) }, job: true });
      const state = path.join(c.dir, "App Support", "s");
      const stub = await configStub(c, { untilBootstrap: true });
      const tricky = `a<b>&"c'd`;
      const r = await service(c, [
        "install", "--label", c.label, "--port", String(stub.port), "--state-dir", state, "--no-keepalive",
        "--env", `PROBE_NOTE=${tricky}`, "--env", "SCRIPTORIUM_LEAK_SWEEP=0",
      ]);
      const json = fs.existsSync(c.plistPath) ? plutilJson(c.plistPath) : null;
      const node = path.join(NODE_DIR, "node");
      check(
        "service.sh install: the plist 0600, lint-clean, marked; [node, <checkout>/server.js] in the checkout; exactly PORT, MODE=primary, " +
          "the label, the state dir, PATH and each --env (escaped; LANG=C: no terminal locale); RunAtLoad, no KeepAlive (--no-keepalive), " +
          "logs under the state dir",
        r.code === 0 && json !== null && modeOf(c.plistPath) === 0o600 && lintOk(c.plistPath) &&
          json.ScriptoriumGenerator === "scripts/service.sh install" && json.Label === c.label &&
          JSON.stringify(json.ProgramArguments) === JSON.stringify([node, path.join(CO, "server.js")]) && json.WorkingDirectory === CO &&
          sameDict(json.EnvironmentVariables, {
            PORT: String(stub.port), SCRIPTORIUM_MODE: "primary", SCRIPTORIUM_SERVICE_LABEL: c.label, SCRIPTORIUM_STATE_DIR: state,
            PATH: `${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`, PROBE_NOTE: tricky, SCRIPTORIUM_LEAK_SWEEP: "0",
          }) &&
          json.RunAtLoad === true && !("KeepAlive" in json) && json.StandardOutPath === path.join(state, "logs", "service.out.log") &&
          json.StandardErrorPath === path.join(state, "logs", "service.err.log"),
        `${show(r)} json=${JSON.stringify(json)}`,
      );
      const runs = c.preflightRuns();
      check(
        "service.sh install: state dir and logs dir made 0700; lint and the preflight (on the temp plist beside it, --plist) before " +
          "the bootstrap; exactly print + bootstrap + print (the job's pid, for its lock); waits for /api/config and prints the URL; " +
          "no temp file left",
        r.code === 0 && modeOf(state) === 0o700 && modeOf(path.join(state, "logs")) === 0o700 && runs.length === 1 &&
          runs[0][0] === CO && runs[0][1] === "--plist" && path.dirname(runs[0][2]) === agentsDir(c) &&
          path.basename(runs[0][2]).startsWith(`.${c.label}.plist.`) &&
          JSON.stringify(c.events()) === JSON.stringify([PRINT(c), "plutil -lint", "preflight", BOOTSTRAP(c), PRINT(c)]) &&
          r.stdout.includes(`http://localhost:${stub.port}`) && JSON.stringify(fs.readdirSync(agentsDir(c))) === JSON.stringify([`${c.label}.plist`]),
        `${show(r)} events=${JSON.stringify(c.events())} runs=${JSON.stringify(runs)}`,
      );
      // The follow-ons need the plist (no plist: status would read the default port).
      if (r.code !== 0) {
        stub.close();
        return;
      }
      const status = await service(c, ["status", "--label", c.label]);
      check(
        "service.sh status delegates to server.sh status: the generated plist is named as such, the plist's port and state dir",
        status.code === 0 && status.stdout.includes(`plist:    ${c.plistPath} (generated by scripts/service.sh install)`) &&
          status.stdout.includes(`state:    ${state} (port ${stub.port}, mode primary)`) && status.stdout.includes(`bootId boot-install-ok-1`),
        show(status),
      );
      const u = await service(c, ["uninstall", "--label", c.label]);
      check(
        "service.sh uninstall: boots the label out, waits until print fails, removes the plist, and names what is left " +
          "(state dir, terminals, worktrees, the Cursor hooks uninstall)",
        u.code === 0 && !fs.existsSync(c.plistPath) &&
          JSON.stringify(c.calls().slice(-3)) === JSON.stringify([`print gui/${UID}/${c.label}`, `bootout gui/${UID}/${c.label}`, `print gui/${UID}/${c.label}`]) &&
          u.stdout.includes(`state dir:  ${state}`) && /terminals: +none running/.test(u.stdout) &&
          // No WORKTREES_ROOT in the plist: config.js's default, <checkout dir name>-worktrees beside it.
          u.stdout.includes(`worktrees:  ${path.join(path.dirname(CO), `${path.basename(CO)}-worktrees`)} (request worktrees`) &&
          u.stdout.includes("npm run agents:uninstall-hooks") && fs.existsSync(state),
        `${show(u)} calls=${JSON.stringify(c.calls())}`,
      );
      stub.close();
    },
    async () => {
      // `command -v node` in a Cellar dir: the plist pins the prefix's stable
      // link (and its dir on PATH), saying so once; a Cellar node with no link
      // stays, warned about once.
      const [linked, lone] = [makeCase("install-cellar", { shell: { PATH: nodePath(path.dirname(CELLAR_NODE)) }, job: true }),
        makeCase("install-cellar-lone", { shell: { PATH: nodePath(path.dirname(LONE_CELLAR_NODE)) }, job: true })];
      const stubs = await Promise.all([linked, lone].map((c) => configStub(c, { untilBootstrap: true })));
      const [a, b] = await Promise.all([linked, lone].map((c, i) =>
        service(c, ["install", "--label", c.label, "--port", String(stubs[i].port), "--state-dir", c.state, "--no-keepalive"])));
      const [ja, jb] = [linked, lone].map((c) => (fs.existsSync(c.plistPath) ? plutilJson(c.plistPath) : null));
      const stable = path.join(BREW, "bin", "node");
      const count = (text, re) => (text.match(re) || []).length;
      check(
        "service.sh install: node found in Homebrew's Cellar -> the plist runs the prefix's stable bin/node (and PATH names its dir), " +
          "said once; a Cellar node with no stable link is kept and warned about once",
        a.code === 0 && ja?.ProgramArguments?.[0] === stable && ja?.EnvironmentVariables?.PATH?.startsWith(`${path.dirname(stable)}:`) &&
          count(a.stderr, /a stable link to /g) === 1 &&
          b.code === 0 && jb?.ProgramArguments?.[0] === LONE_CELLAR_NODE && count(b.stderr, /no stable link to it is on PATH/g) === 1,
        `${show(a)} ${JSON.stringify(ja?.ProgramArguments)} | ${show(b)} ${JSON.stringify(jb?.ProgramArguments)}`,
      );
      for (const stub of stubs) stub.close();
    },
    async () => {
      const c = makeCase("install-unmarked", { plist: { workdir: SVC } });
      const before = fs.readFileSync(c.plistPath);
      const r = await service(c, ["install", "--label", c.label, "--port", "1", "--state-dir", c.state]);
      check(
        "service.sh install: an existing plist without the marker key is refused; the plist byte-identical, no launchctl call, no temp file",
        r.code === 1 && /did not write it \(no ScriptoriumGenerator key\)/.test(r.stderr) && fs.readFileSync(c.plistPath).equals(before) &&
          c.calls().length === 0 && fs.readdirSync(agentsDir(c)).length === 1 && c.preflightRuns().length === 0,
        show(r),
      );
    },
    async () => {
      const c = makeCase("install-elsewhere", { loaded: null, loadedFrom: "/fixture/elsewhere/agent.plist" });
      const r = await service(c, ["install", "--label", c.label, "--port", "1", "--state-dir", c.state]);
      check(
        "service.sh install: the label loaded from another plist is refused; no plist written, only `print` called",
        r.code === 1 && r.stderr.includes(`is loaded from /fixture/elsewhere/agent.plist, not ${c.plistPath}`) && !fs.existsSync(c.plistPath) &&
          c.calls().every((line) => line.startsWith("print ")) && fs.readdirSync(agentsDir(c)).length === 0,
        show(r),
      );
    },
    async () => {
      const c = makeCase("install-secret-key");
      const r = await service(c, ["install", "--label", c.label, "--port", "1", "--state-dir", c.state, "--env", "SLACK_API_TOKEN=fixture-value-1"]);
      check(
        "service.sh install: a credential key in --env (the schema's secret rows) is refused, pointing at .env.local; " +
          "the value never echoed, nothing written, no launchctl call",
        r.code === 1 && /--env SLACK_API_TOKEN is a credential: keep it in .*\.env\.local/.test(r.stderr) && !r.out.includes("fixture-value-1") &&
          fs.readdirSync(agentsDir(c)).length === 0 && c.calls().length === 0,
        show(r),
      );
    },
    async () => {
      const c = makeCase("install-secret-values");
      const values = ["xoxb-fixture-1", "ghp_fixture2", "github_pat_fixture3", "sk-ant-fixture4", "AKIAFIXTUREFIXTURE"];
      const r = await service(c, [
        "install", "--label", c.label, "--port", "1", "--state-dir", c.state,
        ...values.flatMap((v, i) => ["--env", `PROBE_V${i}=${v}`]), "--env", "PROBE_OK=/Users/ada/notes",
      ]);
      check(
        "service.sh install: secret-shaped values (xox?-, ghp_, github_pat_, sk-ant-, AKIA) are each refused by name, never echoed; nothing written",
        r.code === 1 && values.every((v, i) => r.stderr.includes(`--env PROBE_V${i}'s value looks like`)) && !/PROBE_OK/.test(r.stderr) &&
          values.every((v) => !r.out.includes(v)) && c.calls().length === 0 && !fs.existsSync(c.plistPath),
        show(r),
      );
    },
    async () => {
      const c = makeCase("install-locked");
      const holder = await standIn(c.state, { mode: "dev" });
      const r = await service(c, ["install", "--label", c.label, "--port", "1", "--state-dir", c.state]);
      check(
        "service.sh install: a state dir whose lock a live pid holds (not the label's job) is refused; holder alive, nothing written",
        r.code === 1 && r.stderr.includes(`State dir ${c.state} is in use by pid ${holder.pid}`) && alive(holder) && !fs.existsSync(c.plistPath) &&
          c.preflightRuns().length === 0,
        show(r),
      );
      holder.kill("SIGKILL");
    },
    async () => {
      const c = makeCase("install-port");
      const stub = await configStub(c);
      const r = await service(c, ["install", "--label", c.label, "--port", String(stub.port), "--state-dir", c.state]);
      check(
        "service.sh install: a port that already answers /api/config (not as the label's job) is refused; nothing written",
        r.code === 1 && r.stderr.includes(`Port ${stub.port} already answers /api/config (bootId boot-install-port-0)`) &&
          !fs.existsSync(c.plistPath) && !c.calls().some((line) => line.startsWith("bootstrap")),
        show(r),
      );
      stub.close();
    },
    async () => {
      // No answer, yet not refused: curl's 2 s timeout (28), an HTTP error (22).
      const [slow, notApp] = [makeCase("install-port-slow"), makeCase("install-port-404")];
      const slowStub = await configStub(slow, { holdFirstMs: 3000 });
      const notAppStub = await httpStub((req, res) => {
        res.statusCode = 404;
        res.end();
      });
      const [a, b] = await Promise.all([
        service(slow, ["install", "--label", slow.label, "--port", String(slowStub.port), "--state-dir", slow.state]),
        service(notApp, ["install", "--label", notApp.label, "--port", String(notAppStub.port), "--state-dir", notApp.state]),
      ]);
      check(
        "service.sh install: a port that gives no /api/config answer but does not refuse (a 2 s timeout, an HTTP 404) is in use: " +
          "refused, nothing written, no bootstrap",
        [[a, slow, slowStub, 28], [b, notApp, notAppStub, 22]].every(([r, c, stub, rc]) =>
          r.code === 1 && r.stderr.includes(`Port ${stub.port} is in use`) && r.stderr.includes(`(curl exit ${rc})`) &&
            !fs.existsSync(c.plistPath) && !c.calls().some((line) => line.startsWith("bootstrap"))),
        `${show(a)} | ${show(b)}`,
      );
      slowStub.close();
      notAppStub.close();
    },
    async () => {
      // The port refuses at the pre-check, but what answers once the label is
      // loaded is a foreign server: the bootstrap started no job, nothing holds
      // the state dir's lock.
      const c = makeCase("install-foreign");
      const stub = await configStub(c, { untilBootstrap: true, bootId: "foreign-server" });
      const r = await service(c, ["install", "--label", c.label, "--port", String(stub.port), "--state-dir", c.state, "--no-keepalive"]);
      check(
        "service.sh install: a bootId from a server that is not the label's job (no lock, no pid) fails it: exit 1, why, the " +
          "recovery line; never \"Installed\"",
        r.code === 1 && r.stderr.includes(`port ${stub.port} answers with bootId foreign-server, not as label ${c.label}'s job`) &&
          r.stderr.includes(RECOVERY(c)) && !r.stdout.includes("Installed"),
        show(r),
      );
      stub.close();
    },
    async () => {
      // No --state-dir: the plist names none, and the server's default state
      // dir for the checkout (config.js, under HOME) holds the logs.
      const c = makeCase("install-default-state", { shell: { PATH: nodePath(NODE_DIR) }, job: true });
      const state = path.join(c.home, "Library", "Application Support", "scriptorium");
      const stub = await configStub(c, { untilBootstrap: true });
      const r = await service(c, ["install", "--label", c.label, "--port", String(stub.port), "--no-keepalive"]);
      const json = fs.existsSync(c.plistPath) ? plutilJson(c.plistPath) : null;
      const env = json?.EnvironmentVariables ?? {};
      check(
        "service.sh install without --state-dir: the plist names no state dir (either spelling); logs, and the dirs made 0700, " +
          "under the default state dir; its job answers",
        r.code === 0 && json !== null && !("SCRIPTORIUM_STATE_DIR" in env) && !("REPORT_VIEWER_STATE_DIR" in env) &&
          json.StandardErrorPath === path.join(state, "logs", "service.err.log") &&
          json.StandardOutPath === path.join(state, "logs", "service.out.log") &&
          modeOf(state) === 0o700 && modeOf(path.join(state, "logs")) === 0o700 && r.stdout.includes(`State dir: ${state}`),
        `${show(r)} json=${JSON.stringify(json)}`,
      );
      stub.close();
    },
    async () => {
      // The installer's UTF-8 LANG (1.7): service.sh passes it, and the plist
      // carries it as SCRIPTORIUM_TERMINAL_LOCALE (launchd sets no LANG).
      const c = makeCase("install-locale", { shell: { PATH: nodePath(NODE_DIR), LANG: "de_DE.UTF-8" }, job: true });
      const stub = await configStub(c, { untilBootstrap: true });
      const r = await service(c, ["install", "--label", c.label, "--port", String(stub.port), "--state-dir", c.state, "--no-keepalive"]);
      const json = fs.existsSync(c.plistPath) ? plutilJson(c.plistPath) : null;
      check(
        "service.sh install under LANG=de_DE.UTF-8: the plist carries SCRIPTORIUM_TERMINAL_LOCALE=de_DE.UTF-8 (and no legacy spelling); " +
          "its job answers",
        r.code === 0 && json?.EnvironmentVariables?.SCRIPTORIUM_TERMINAL_LOCALE === "de_DE.UTF-8" &&
          !("REPORT_VIEWER_TERMINAL_LOCALE" in (json?.EnvironmentVariables ?? {})) && !("LANG" in (json?.EnvironmentVariables ?? {})),
        `${show(r)} json=${JSON.stringify(json)}`,
      );
      stub.close();
    },
    async () => {
      const c = makeCase("install-usage");
      const linux = makeCase("install-linux");
      linux.env.PATH = `${LINUX_BIN}:${linux.env.PATH}`;
      const [bogus, misplaced, badLabel, other] = await Promise.all([
        service(c, ["install", "--bogus"]),
        service(c, ["uninstall", "--port", "1"]),
        service(c, ["reload", "--label", "bad label"]),
        service(linux, ["install", "--label", linux.label]),
      ]);
      check(
        "service.sh: an unknown option, an option another command owns or an unusable --label exits 2 touching nothing; another OS exits 2 " +
          "with the no-service-manager line",
        [bogus, misplaced, badLabel, other].every((x) => x.code === 2) && c.calls().length === 0 && linux.calls().length === 0 &&
          /is not a launchd label/.test(badLabel.stderr) && /no service manager support yet; run `npm start` under your own supervisor/.test(other.stderr),
        [bogus, misplaced, badLabel, other].map(show).join(" | "),
      );
    },
  ].map((one) => one()));
}

// A plist install wrote, for the uninstall/reload cases: the case's label and
// state dir, or (`label`, `logDir`) another label's in the same HOME.
async function generatedPlist(c, env = {}, { label = c.label, logDir = path.join(c.state, "logs") } = {}) {
  const { renderLaunchAgentPlist } = await import(pathToFileURL(path.join(ROOT, "scripts", "service-env.mjs")).href);
  const file = path.join(agentsDir(c), `${label}.plist`);
  fs.writeFileSync(file, renderLaunchAgentPlist({
    label, program: [process.execPath, path.join(SVC, "server.js")], workingDirectory: SVC, env,
    stdoutPath: path.join(logDir, "service.out.log"), stderrPath: path.join(logDir, "service.err.log"),
  }), { mode: 0o600 });
  return file;
}

async function uninstallCases() {
  await Promise.all([
    async () => {
      const c = makeCase("uninstall-missing", { loaded: null });
      const r = await service(c, ["uninstall", "--label", c.label]);
      check(
        "service.sh uninstall: no plist at ~/Library/LaunchAgents/<label>.plist -> refused, no bootout (even with the label loaded)",
        r.code === 1 && /No plist at .*; not booting/.test(r.stderr) && bootouts(c).length === 0,
        show(r),
      );
    },
    async () => {
      const c = makeCase("uninstall-unmarked", { plist: { workdir: SVC }, loaded: null });
      const r = await service(c, ["uninstall", "--label", c.label]);
      check(
        "service.sh uninstall: a plist without the marker key (hand-made) -> refused, no bootout, the plist kept",
        r.code === 1 && /was not written by scripts\/service\.sh/.test(r.stderr) && bootouts(c).length === 0 && fs.existsSync(c.plistPath),
        show(r),
      );
    },
    async () => {
      const c = makeCase("uninstall-elsewhere", { loaded: null, loadedFrom: "/fixture/elsewhere/agent.plist" });
      await generatedPlist(c);
      const r = await service(c, ["uninstall", "--label", c.label]);
      check(
        "service.sh uninstall: its marked plist present but the label loaded from another file -> refused, no bootout, the plist kept",
        r.code === 1 && r.stderr.includes("is loaded from /fixture/elsewhere/agent.plist") && bootouts(c).length === 0 && fs.existsSync(c.plistPath),
        show(r),
      );
    },
  ].map((one) => one()));
}

async function reloadCases() {
  await Promise.all([
    async () => {
      const c = makeCase("reload-missing", { loaded: null });
      const r = await service(c, ["reload", "--label", c.label]);
      check(
        "service.sh reload: no plist -> refused, no bootout, no bootstrap",
        r.code === 1 && /No plist at .*nothing to reload/.test(r.stderr) && bootouts(c).length === 0 &&
          !c.calls().some((line) => line.startsWith("bootstrap")),
        show(r),
      );
    },
    async () => {
      // A hand-made plist (reload never needs the marker), the old job pid
      // 424242 (never signalled), launchd slow to let go (2 more prints), and
      // two bootstraps failing with 5: Input/output error.
      const c = makeCase("reload-ok", { loaded: "424242", job: true });
      const stub = await configStub(c);
      fs.writeFileSync(c.plistPath, plistXml({ label: c.label, workdir: SVC, env: { PORT: String(stub.port), SCRIPTORIUM_STATE_DIR: c.state } }));
      fs.writeFileSync(path.join(c.lc, `path.${c.label}`), c.plistPath);
      fs.writeFileSync(path.join(c.lc, "linger"), "2");
      fs.writeFileSync(path.join(c.lc, "bootstrap-fails"), "2");
      writeTokenHeader(c.state);
      const before = fs.readFileSync(c.plistPath);
      const r = await service(c, ["reload", "--label", c.label]);
      const [P, B] = [PRINT(c), BOOTSTRAP(c)];
      const want = ["plutil -lint", "preflight", P, `launchctl bootout gui/${UID}/${c.label}`, P, P, P, B, P, B, P, B, P];
      const t = c.bootstrapTimes();
      check(
        "service.sh reload: lint -> preflight (--plist) -> print (old pid) -> bootout -> print until gone -> bootstrap, retried after " +
          "\"5: Input/output error\" -> a new bootId from the job's own lock and pid (print); never kickstarts",
        r.code === 0 && JSON.stringify(c.events()) === JSON.stringify(want) &&
          JSON.stringify(c.preflightRuns()) === JSON.stringify([[SVC, "--plist", c.plistPath]]) && kickstarts(c).length === 0 &&
          r.stdout.includes("pid 424242 -> ") && r.stdout.includes("bootId boot-reload-ok-0 -> boot-reload-ok-1"),
        `${show(r)} events=${JSON.stringify(c.events())}`,
      );
      check(
        "service.sh reload: every /api/config read sends the state dir's API token header (curl -H @<file>)",
        stub.tokens().length >= 2 && stub.tokens().every((t) => t === TOKEN),
        JSON.stringify(stub.tokens().map((t) => (t === TOKEN ? "<fixture>" : t))),
      );
      check(
        "service.sh reload: the retries wait 1 s then 2 s; the plist is never written",
        t.length === 3 && t[1] - t[0] >= 950 && t[1] - t[0] < 1900 && t[2] - t[1] >= 1950 && t[2] - t[1] < 2900 &&
          fs.readFileSync(c.plistPath).equals(before),
        JSON.stringify(t),
      );
      stub.close();
    },
    async () => {
      const c = makeCase("reload-fails", { loaded: null });
      const stub = await configStub(c);
      await generatedPlist(c, { PORT: String(stub.port) });
      fs.writeFileSync(path.join(c.lc, `path.${c.label}`), c.plistPath);
      fs.writeFileSync(path.join(c.lc, "bootstrap-fails"), "99");
      const r = await service(c, ["reload", "--label", c.label]);
      const t = c.bootstrapTimes();
      const gaps = t.slice(1).map((x, i) => x - t[i]);
      check(
        "service.sh reload: every bootstrap failing -> 4 attempts 1, 2, 4 s apart, exit 1, and the exact recovery line",
        r.code === 1 && t.length === 4 && gaps[0] >= 950 && gaps[1] >= 1950 && gaps[2] >= 3950 && gaps[2] < 4900 &&
          /attempt 4 of 4: Bootstrap failed: 5: Input\/output error/.test(r.stderr) && r.stderr.includes(RECOVERY(c)) &&
          !/was not booted out/.test(r.stderr),
        `${show(r)} gaps=${JSON.stringify(gaps)}`,
      );
      stub.close();
    },
    async () => {
      // The old bootId keeps answering 1.5 s after the bootstrap (the new
      // job's lock already names the new one): reload waits for the new bootId.
      const c = makeCase("reload-lag", { loaded: null, job: true });
      const stub = await configStub(c, { lagMs: 1500 });
      await generatedPlist(c, { PORT: String(stub.port), SCRIPTORIUM_STATE_DIR: c.state });
      fs.writeFileSync(path.join(c.lc, `path.${c.label}`), c.plistPath);
      const r = await service(c, ["reload", "--label", c.label]);
      const waited = Date.now() - (c.bootstrapTimes().at(-1) ?? Date.now());
      check(
        "service.sh reload: the old bootId still answering after the bootstrap is not the new boot: it waits (~1.5 s) for the new one",
        r.code === 0 && r.stdout.includes("bootId boot-reload-lag-0 -> boot-reload-lag-1") && waited >= 1400,
        `${show(r)} waited=${waited}ms`,
      );
      check(
        "service.sh reload: no header file in the state dir -> no token header (curl -H @/dev/null)",
        stub.tokens().length >= 2 && stub.tokens().every((t) => t === null),
        JSON.stringify(stub.tokens()),
      );
      stub.close();
    },
    async () => {
      // The old bootId read times out (a slow foreign server holds the port),
      // so any bootId is new; the one that comes is not the label's job's.
      const c = makeCase("reload-foreign", { loaded: null });
      const stub = await configStub(c, { holdFirstMs: 2600, bootId: "foreign-server" });
      await generatedPlist(c, { PORT: String(stub.port), SCRIPTORIUM_STATE_DIR: c.state });
      fs.writeFileSync(path.join(c.lc, `path.${c.label}`), c.plistPath);
      const r = await service(c, ["reload", "--label", c.label]);
      check(
        "service.sh reload: a bootId from a server that is not the label's job (old read timed out) fails it: exit 1, why, the " +
          "recovery line",
        r.code === 1 && r.stderr.includes(`answers with bootId foreign-server, not as label ${c.label}'s job`) &&
          r.stderr.includes(RECOVERY(c)) && !r.stdout.includes("Reloaded"),
        show(r),
      );
      stub.close();
    },
    async () => {
      const c = makeCase("reload-refused", { loaded: null, shell: { PROBE_PREFLIGHT_FAIL: "1" } });
      await generatedPlist(c, { PORT: "1" });
      fs.writeFileSync(path.join(c.lc, `path.${c.label}`), c.plistPath);
      const r = await service(c, ["reload", "--label", c.label]);
      check(
        "service.sh reload: a refused preflight -> exit 1 before any bootout (\"was not booted out\"), with the recovery line",
        r.code === 1 && /probe says no/.test(r.stderr) && r.stderr.includes(`${c.label} was not booted out.`) && r.stderr.includes(RECOVERY(c)) &&
          bootouts(c).length === 0 && !c.calls().some((line) => line.startsWith("bootstrap")),
        show(r),
      );
    },
  ].map((one) => one()));
}

// --label beats the label the env names (the shell's SCRIPTORIUM_SERVICE_LABEL,
// or an env file's): logs/status/reload/uninstall act on --label's plist alone.
// Each case has a second, marked plist under the env's label in the same HOME
// (loaded, for the second case), which a lost --label would act on.
async function labelOverrideCases() {
  await Promise.all([
    async () => {
      const c = makeCase("label-override-logs");
      const other = `${c.label}-env`;
      c.env.SCRIPTORIUM_SERVICE_LABEL = other;
      const logDir = path.join(c.state, "logs");
      const otherLogs = path.join(c.dir, "other-state", "logs");
      await generatedPlist(c, { PORT: "1", SCRIPTORIUM_STATE_DIR: c.state });
      await generatedPlist(c, { PORT: "1" }, { label: other, logDir: otherLogs });
      for (const dir of [logDir, otherLogs]) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(logDir, "service.err.log"), "err line 1\nerr line 2\nerr line 3\n");
      fs.writeFileSync(path.join(logDir, "service.out.log"), "out line 1\nout line 2\n");
      fs.writeFileSync(path.join(otherLogs, "service.err.log"), "other err line\n");
      const [logs, status] = await Promise.all([
        service(c, ["logs", "--label", c.label, "-n", "2"]),
        service(c, ["status", "--label", c.label]),
      ]);
      check(
        "service.sh logs --label: the last N lines of --label's StandardErrorPath (not its StandardOutPath, not the env label's plist)",
        logs.code === 0 && logs.stdout === "err line 2\nerr line 3\n",
        show(logs),
      );
      check(
        "service.sh status --label: server.sh reports --label, not the label the shell names",
        status.code === 0 && status.stdout.includes(`label:    ${c.label} not loaded`) && !status.stdout.includes(other),
        show(status),
      );
    },
    async () => {
      const c = makeCase("label-override-missing", { shell: { SCRIPTORIUM_SERVICE_LABEL: undefined } });
      const other = `${c.label}-env`;
      const labelFile = path.join(c.dir, "label.env");
      fs.writeFileSync(labelFile, `SCRIPTORIUM_SERVICE_LABEL=${other}\n`);
      c.env.SCRIPTORIUM_ENV_FILES = labelFile;
      const otherPlist = await generatedPlist(c, { PORT: "1" }, { label: other });
      fs.writeFileSync(path.join(c.lc, `loaded.${other}`), "");
      fs.writeFileSync(path.join(c.lc, `path.${other}`), otherPlist);
      const reload = await service(c, ["reload", "--label", c.label]);
      const uninstall = await service(c, ["uninstall", "--label", c.label]);
      check(
        "service.sh reload/uninstall --label with no plist for it: refused naming --label's plist, never the env file's label " +
          "(its plist kept, not booted out, nothing bootstrapped)",
        reload.code === 1 && reload.stderr.includes(`No plist at ${c.plistPath}; nothing to reload`) &&
          uninstall.code === 1 && uninstall.stderr.includes(`No plist at ${c.plistPath}; not booting ${c.label} out`) &&
          fs.existsSync(otherPlist) && !c.calls().some((line) => /^(bootout|bootstrap|kickstart)/.test(line)),
        `${show(reload)} | ${show(uninstall)} calls=${JSON.stringify(c.calls())}`,
      );
    },
  ].map((one) => one()));
}

// Independent groups run side by side; each case has its own HOME, state dir
// and launchctl state.
const stragglers = (
  await Promise.all([
    serviceEnvCases(), daemonCases(), directCases(), labelStopCases(), stopAllCases(), labelAllCases(), launchdRestartCases(), startCases(),
    statusCases(), staticCases(), renderCases(), installCases(), uninstallCases(), reloadCases(), labelOverrideCases(),
  ])
)
  .flat()
  .filter(Boolean);
for (const child of stragglers) if (alive(child)) child.kill("SIGKILL");
const tripped = readLines(CURL_TRIPWIRE);
check(
  "no case sent a request to port 3777 (the default the scripts fall back to; the curl stub refused and logged each)",
  tripped.length === 0,
  tripped.join(" | "),
);
finish("service-plist");
