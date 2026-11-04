// Unit probe for scripts/doctor.mjs (phase 1 increment 1.15a, with phase 3
// 3.1's capability table and install hints). Pure rows first: the engines
// range reader, the platform, Node, git and zsh rows (FAIL, so exit 1) against
// the optional tools and agents (a note, exit 0), install hints and a
// login-shell hit, the lock and port verdicts, the Plugins rows (phase 3 3.3:
// none, unreadable manifests, each state's level, an on plugin's features,
// never a FAIL). Then the CLI end to end, each
// run with a temp HOME, a stub dir first on PATH (git, claude, codex, a gh
// that logs and fails on anything but `auth token`, a launchctl that logs and
// answers from the label), SCRIPTORIUM_ENV_FILES=/dev/null, a temp state dir
// and no agent env key: a free port; a fake Scriptorium on the port with a
// live lock (a holder whose argv names server.js) of the same bootId, which
// gets this state dir's token header; a non-Scriptorium listener (named by
// pid); a fixture plist whose label launchctl has loaded; win32, Linux and an
// old Node through an --import preload; `--paths` (and --json); the --json
// shape (with the Plugins section this checkout's manifests give); a PORT out
// of range; usage errors. Pure: macOS's /usr/bin/git stub
// without the developer tools FAILs. Throughout: exit 1 only on a FAIL row, the stub token
// never printed, gh never asked anything but `auth token`, nothing written
// under HOME or the state dir, an absent state dir left absent.
// Registered as `doctor` in probe-unit.sh. macOS only (the darwin rows and
// /bin/zsh); elsewhere it prints SKIP.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  LEVELS, buildReport, capabilityLines, lockRow, nodeRow, parseArgs, parseAssignments, platformRow, pluginRow, pluginRows,
  portRow, renderText, satisfiesRange,
} from "./doctor.mjs";
import { loadPlugins } from "./plugins-index.mjs";
import { check, finish, freePort, requireNeeds, tmpDir } from "./probe-lib.mjs";

requireNeeds(["macos"]);

const DOCTOR = path.join(path.dirname(fileURLToPath(import.meta.url)), "doctor.mjs");
const CHECKOUT = path.dirname(path.dirname(DOCTOR));
// The plugins the doctor's Plugins section lists for this checkout.
const CHECKOUT_PLUGIN_IDS = (await loadPlugins(CHECKOUT)).map((plugin) => plugin.id);
const root = fs.realpathSync(tmpDir("doctor", { reap: true }));
const home = path.join(root, "home");
const stubs = path.join(root, "bin");
const stateDir = path.join(root, "state");
const calls = path.join(root, "calls.log");
const tmp = path.join(root, "tmp");
const agentDirs = path.join(root, "agent-dirs");
for (const dir of [home, stubs, stateDir, tmp, agentDirs]) fs.mkdirSync(dir, { recursive: true });
const FAKE_GH_TOKEN = "gho_fixtureDoctorToken000000000000000";
const FAKE_API_TOKEN = "ab".repeat(32);
const BOOT_ID = "boot-fixture-doctor-1";

// ---------------------------------------------------------------- pure rows

{
  const cases = [
    [">=22.13", "v22.13.0", true], [">=22.13", "v22.12.9", false], [">=22.13", "v26.0.0", true],
    ["^24.1", "v24.9.0", true], ["^24.1", "v25.0.0", false], [">=22 <27", "v27.0.0", false],
    [">= 22 < 27", "v26.1.0", true], ["22.x || 24.x", "v24.3.1", true], ["22.x || 24.x", "v23.0.0", false],
    [">22", "v22.9.0", false], [">22", "v23.0.0", true], ["<=22", "v22.99.0", true], ["<=22", "v23.0.0", false],
    ["~22.13.1", "v22.13.5", true], ["~22.13.1", "v22.14.0", false], ["24", "v24.0.1", true], ["24", "v25.0.0", false],
    ["*", "v10.0.0", true], ["banana", "v24.0.0", null], ["", "v24.0.0", null],
  ];
  const wrong = cases.filter(([range, version, want]) => satisfiesRange(version, range) !== want);
  check("engines ranges read as npm reads them (>=, >, <, <=, ^, ~, x, ||; partial versions; unparseable -> null)",
    wrong.length === 0, JSON.stringify(wrong));
}

{
  const darwin = platformRow({ platform: "darwin", release: "27.2.0", arch: "arm64" });
  const linux = platformRow({ platform: "linux", release: "6.8.0", arch: "x64" });
  const win = platformRow({ platform: "win32" });
  const other = platformRow({ platform: "freebsd" });
  check("platform: darwin supported, Linux a best-effort note, win32 FAIL, anything else a warning",
    darwin.level === "ok" && darwin.summary === "macOS 27.2.0 (arm64): supported"
      && linux.level === "note" && /best effort/.test(linux.summary)
      && win.level === "FAIL" && win.summary === "Windows is not supported (use macOS, Linux or WSL2)"
      && other.level === "warn",
    JSON.stringify({ darwin, linux, win, other }));
}

{
  const outside = nodeRow({ version: "v20.1.0", engines: ">=22.13", nvmrc: "24" });
  const pinned = nodeRow({ version: "v24.3.0", engines: ">=22.13", nvmrc: "24\n" });
  const other = nodeRow({ version: "v26.0.0", engines: ">=22.13", nvmrc: "24" });
  const lts = nodeRow({ version: "v24.3.0", engines: ">=22.13", nvmrc: "lts/*" });
  const odd = nodeRow({ version: "v24.3.0", engines: "a banana", nvmrc: null });
  check("node: FAIL outside engines; .nvmrc's release ok, another release a warning; an odd .nvmrc or engines never FAILs",
    outside.level === "FAIL" && /outside package.json engines >=22.13/.test(outside.summary)
      && pinned.level === "ok" && other.level === "warn" && /\.nvmrc pins 24/.test(other.summary)
      && lts.level === "ok" && odd.level === "warn",
    JSON.stringify({ outside, pinned, other, lts, odd }));
}

// A facts object with everything present; each case breaks one thing.
function facts(change = {}) {
  const tool = (p, reason = "on PATH") => ({ path: p, source: "path", reason });
  const missing = { path: "", source: "missing", reason: "not found on PATH or in the known install dirs" };
  const tools = {
    zsh: tool("/bin/zsh", "known install dir"), git: tool("/usr/bin/git"), gh: tool("/opt/homebrew/bin/gh"),
    lsof: tool("/usr/sbin/lsof"), sqlite3: tool("/usr/bin/sqlite3"), "terminal-notifier": tool("/opt/homebrew/bin/terminal-notifier"),
    cswap: missing, claude: tool("/fixture/claude"), codex: tool("/fixture/codex"), "cursor-agent": missing,
    ...change.tools,
  };
  const capabilities = {
    platform: "darwin", tools, apps: { Slack: "/Applications/Slack.app", Cursor: "" },
    facilities: { notifier: { available: true, via: "terminal-notifier" } },
    missing: Object.keys(tools).filter((name) => !tools[name].path), refined: change.refined || {}, refine: "done",
  };
  return {
    checkout: "/fixture/checkout",
    platform: { platform: "darwin", release: "27.2.0", arch: "arm64" },
    node: { version: "v24.3.0", engines: ">=22.13", nvmrc: "24" },
    capabilities,
    installHints: { git: { brew: "git", apt: "git" }, zsh: { brew: "zsh", apt: "zsh" }, sqlite3: { brew: "sqlite", apt: "sqlite3" }, gh: { brew: "gh", apt: "gh" } },
    agents: [
      { name: "claude", label: "Claude Code", tool: tools.claude, support: { level: "ok", reason: "Claude Code 2.1.288 is tested (2.1.288)" } },
      { name: "codex", label: "Codex", tool: tools.codex, support: { level: "untested", reason: "Codex 9.0.0 is newer than the tested 0.164.0" } },
      { name: "cursor-agent", label: "Cursor Agent", tool: tools["cursor-agent"], support: null },
    ],
    ghToken: true,
    ...change.top,
  };
}
const rowOf = (report, key) => report.rows.find((row) => row.key === key);

{
  const good = buildReport(facts());
  check("all present: exit 0; an untested agent is a note, a missing one a note naming its terminals",
    good.exitCode === 0 && good.ok === true && rowOf(good, "codex").level === "note"
      && rowOf(good, "cursor-agent").level === "note" && /Cursor Agent terminals are unavailable/.test(rowOf(good, "cursor-agent").summary)
      && rowOf(good, "claude").level === "ok",
    JSON.stringify(good.rows));
  const noGit = buildReport(facts({ tools: { git: { path: "", source: "missing", reason: "x" } } }));
  check("no git: a FAIL row with its brew and apt hints, exit 1",
    noGit.exitCode === 1 && rowOf(noGit, "git").level === "FAIL" && /brew install git \| apt install git/.test(rowOf(noGit, "git").summary),
    JSON.stringify(rowOf(noGit, "git")));
  const noZsh = buildReport(facts({ tools: { zsh: { path: "", source: "missing", reason: "x" } } }));
  check("no zsh: FAIL, 'required for terminals' (D9), exit 1",
    noZsh.exitCode === 1 && rowOf(noZsh, "zsh").level === "FAIL" && /required for terminals \(zsh only, D9\)/.test(rowOf(noZsh, "zsh").summary),
    JSON.stringify(rowOf(noZsh, "zsh")));
  const oldNode = buildReport(facts({ top: { node: { version: "v18.0.0", engines: ">=22.13", nvmrc: "24" } } }));
  const win = buildReport({ checkout: "/x", platform: { platform: "win32" } });
  check("an old Node and win32 each exit 1 (win32's report holds only the platform row)",
    oldNode.exitCode === 1 && rowOf(oldNode, "node").level === "FAIL"
      && win.exitCode === 1 && win.rows.length === 1 && win.rows[0].key === "platform" && win.capabilities === null,
    JSON.stringify({ oldNode: rowOf(oldNode, "node"), win: win.rows }));
  const optionalGone = buildReport(facts({
    tools: { sqlite3: { path: "", source: "missing", reason: "x" }, gh: { path: "", source: "missing", reason: "x" }, lsof: { path: "", source: "missing", reason: "x" }, "terminal-notifier": { path: "", source: "missing", reason: "x" } },
    refined: { sqlite3: { path: "/opt/fixture/bin/sqlite3", note: "found via your login shell; restart with that PATH to enable" } },
  }));
  const sqlite = rowOf(optionalGone, "sqlite3");
  check("optional tools missing are notes (exit 0) naming what they enable, the hint and a login-shell hit",
    optionalGone.exitCode === 0 && ["gh", "sqlite3", "lsof", "terminal-notifier"].every((key) => rowOf(optionalGone, key).level === "note")
      && /node:sqlite stands in/.test(sqlite.summary) && /brew install sqlite \| apt install sqlite3/.test(sqlite.summary)
      && /\/opt\/fixture\/bin\/sqlite3 found via your login shell; restart with that PATH to enable/.test(sqlite.summary)
      && /osascript/.test(rowOf(optionalGone, "terminal-notifier").summary),
    JSON.stringify(optionalGone.rows.filter((row) => row.section === "Tools")));
  const lines = capabilityLines(optionalGone.capabilities, optionalGone.capabilities.installHints);
  const text = renderText(optionalGone);
  check("the capability table lists every tool, a missing one with its install hint and login-shell hit",
    lines.length === Object.keys(optionalGone.capabilities.tools).length
      && /^ {2}sqlite3 +missing; install: brew install sqlite \| apt install sqlite3; \/opt\/fixture\/bin\/sqlite3 found via your login shell/m.test(text)
      && /^ {2}git +\/usr\/bin\/git \(on PATH\)$/m.test(text) && /apps: Slack; not found: Cursor/.test(text),
    text);
  const shim = { path: "/usr/bin/git", source: "path", reason: "on PATH" };
  const noTools = buildReport(facts({ tools: { git: shim }, top: { gitDevTools: { ok: false, reason: "xcode-select names no developer dir" } } }));
  const withTools = buildReport(facts({ tools: { git: shim }, top: { gitDevTools: { ok: true, dir: "/Library/Developer/CommandLineTools" } } }));
  check("macOS's /usr/bin/git stub without the developer tools: FAIL naming xcode-select --install, exit 1; with them ok",
    noTools.exitCode === 1 && rowOf(noTools, "git").level === "FAIL" && /Command Line Tools stub .*xcode-select --install/.test(rowOf(noTools, "git").summary)
      && withTools.exitCode === 0 && /developer tools at \/Library\/Developer\/CommandLineTools/.test(rowOf(withTools, "git").summary),
    JSON.stringify({ noTools: rowOf(noTools, "git"), withTools: rowOf(withTools, "git") }));
  const ghStates = [true, false, "gh auth token timed out"].map((ghToken) => rowOf(buildReport(facts({ top: { ghToken } })), "gh"));
  check("gh: token present (not verified online), none stored (a warning), unknown (a warning)",
    ghStates[0].level === "ok" && /token present, not verified online/.test(ghStates[0].summary)
      && ghStates[1].level === "warn" && /gh auth login/.test(ghStates[1].summary)
      && ghStates[2].level === "warn" && /timed out/.test(ghStates[2].summary),
    JSON.stringify(ghStates));
}

{
  const live = { LOCK_SOURCE: "lock", LOCK_STATE: "live", LOCK_PID: "4242", LOCK_PORT: "3790", LOCK_MODE: "dev", LOCK_BOOT_ID: "b1", LOCK_STARTED_AT: "", LOCK_ROOT: "/x", LOCK_HERE: "1" };
  const ours = portRow(3790, { state: "scriptorium", bootId: "b1", mode: "dev" }, live);
  const theirs = portRow(3790, { state: "scriptorium", bootId: "b2", mode: "primary" }, live);
  const other = portRow(3790, { state: "other", status: 404, pids: ["77"] }, live);
  check("port: this state dir's server (same bootId) ok; another Scriptorium or another process (by pid) a warning; free ok",
    ours.level === "ok" && /this state dir's server answers \(boot b1, mode dev\)/.test(ours.summary)
      && theirs.level === "warn" && /another Scriptorium answers \(boot b2, mode primary\)/.test(theirs.summary)
      && other.level === "warn" && /pid 77 \(HTTP 404/.test(other.summary)
      && portRow(3790, { state: "free" }, live).level === "ok",
    JSON.stringify({ ours, theirs, other }));
  const rows = [
    lockRow(live), lockRow({ ...live, LOCK_STATE: "stale" }), lockRow({ ...live, LOCK_STATE: "unreadable", LOCK_PID: "" }),
    lockRow({ LOCK_SOURCE: "none", LOCK_STATE: "none" }), lockRow({ LOCK_SOURCE: "legacy-pidfile", LOCK_STATE: "live", LOCK_PID: "9", LOCK_HERE: "1" }),
    lockRow({ error: "boom" }),
  ];
  check("lock: live (pid, port, mode, boot, this checkout), stale, unreadable, none, legacy pidfile, unreadable answer",
    rows[0].level === "ok" && /held by pid 4242 \(port 3790, mode dev, boot b1, this checkout\)/.test(rows[0].summary)
      && rows[1].level === "note" && rows[2].level === "warn" && rows[3].level === "ok"
      && /legacy \.logs\/report-viewer\.pid: pid 9/.test(rows[4].summary) && rows[5].level === "warn",
    JSON.stringify(rows));
  const quoted = parseAssignments("LABEL='a'\\''b'\nPLIST='/x y/z.plist'\nnoise\n");
  check("service-env's NAME='value' lines parse back, '\\'' included",
    quoted.LABEL === "a'b" && quoted.PLIST === "/x y/z.plist" && Object.keys(quoted).length === 2, JSON.stringify(quoted));
  check("arguments: --json, --paths, both; anything else is a usage error",
    JSON.stringify(parseArgs([])) === '{"json":false,"paths":false}' && parseArgs(["--paths", "--json"]).paths === true
      && parseArgs(["--state-dir"]) === null, "");
}

// The Plugins section (phase 3 3.3): plugin-state-dryrun.mjs rows, fictional ids.
{
  const on = { id: "acme", state: "on", reason: "env REPORT_VIEWER_ACME", features: { widget: { state: "on", reason: "default" }, sync: { state: "off", reason: "settings: off" } } };
  const off = { id: "acme-off", state: "off", reason: "not enabled", features: { widget: { state: "off", reason: "plugin off" } } };
  const unavailable = { id: "acme-mac", state: "unavailable", reason: "platform: linux (needs darwin)", features: {} };
  const failed = { id: "acme-bad", state: "failed", reason: "invalid manifest: acme-bad: title must be a non-empty string", features: {} };
  const rows = [on, off, unavailable, failed].map(pluginRow);
  check("plugin rows: on ok with its features, off and unavailable notes (no feature list), failed a warning; never a FAIL",
    rows[0].level === "ok" && rows[0].summary === "on (env REPORT_VIEWER_ACME); features: widget on, sync off (settings: off)"
      && rows[1].level === "note" && rows[1].summary === "off (not enabled)"
      && rows[2].level === "note" && /^unavailable \(platform: linux/.test(rows[2].summary)
      && rows[3].level === "warn" && rows.every((row) => row.level !== "FAIL"),
    JSON.stringify(rows));
  const none = pluginRows([]);
  const unreadable = pluginRows({ error: "plugins/acme/manifest.js failed to import: boom" });
  check("plugin rows: none is one note, unreadable manifests one warning, not gathered (win32) nothing",
    none.length === 1 && none[0].key === "plugins" && none[0].level === "note" && /^none /.test(none[0].summary)
      && unreadable.length === 1 && unreadable[0].level === "warn" && /could not read the manifests: .*boom/.test(unreadable[0].summary)
      && pluginRows(undefined).length === 0 && pluginRows(null).length === 0,
    JSON.stringify({ none, unreadable }));
  const report = buildReport(facts({ top: { plugins: [on, failed] } }));
  const text = renderText(report);
  check("a Plugins section after the rows: one row per plugin, keyed by id; a failed plugin leaves the exit 0; --json carries the list",
    report.exitCode === 0 && rowOf(report, "acme").section === "Plugins" && rowOf(report, "acme-bad").level === "warn"
      && /\nPlugins\n {2}ok +acme +on \(env REPORT_VIEWER_ACME\)/.test(text) && report.plugins.length === 2,
    text);
  check("no plugins: the section says none", /\nPlugins\n {2}note +plugins +none /.test(renderText(buildReport(facts({ top: { plugins: [] } })))), "");
}

// ---------------------------------------------------------------- the CLI

const sh = (file, body) => {
  fs.writeFileSync(path.join(stubs, file), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};
const q = (text) => `'${text.replace(/'/g, "'\\''")}'`;
sh("git", 'echo "git version 2.0.0-fixture"');
sh("claude", 'echo "2.1.288 (Claude Code)"');
sh("codex", 'echo "codex-cli 99.0.0"');
// gh: `auth token` prints the stub token (or fails when the no-token flag
// exists); anything else would go online, so it is logged and fails.
sh("gh", [
  'if [ "$#" -eq 2 ] && [ "$1" = auth ] && [ "$2" = token ]; then',
  `  [ -e ${q(path.join(root, "gh-no-token"))} ] && exit 1`,
  `  echo ${FAKE_GH_TOKEN}`,
  "  exit 0",
  "fi",
  `echo "gh $*" >> ${q(calls)}`,
  "exit 1",
].join("\n"));
sh("launchctl", [
  `echo "launchctl $*" >> ${q(calls)}`,
  'case "$2" in */local.fixture.loaded) exit 0 ;; esac',
  "exit 113",
].join("\n"));

const preload = (name, lines) => {
  const file = path.join(root, `${name}.mjs`);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return pathToFileURL(file).href;
};
const WIN32 = preload("win32", ['Object.defineProperty(process, "platform", { value: "win32" });']);
const LINUX = preload("linux", ['Object.defineProperty(process, "platform", { value: "linux" });']);
const OLD_NODE = preload("old-node", ['Object.defineProperty(process, "version", { value: "v18.0.0" });']);

// The env a stranger's shell would have, minus anything of this one's: no
// agent key, no state dir, no env file but /dev/null.
function doctorEnv(change = {}) {
  return {
    HOME: home,
    PATH: [stubs, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter),
    TMPDIR: tmp,
    LANG: "C",
    SCRIPTORIUM_ENV_FILES: "/dev/null",
    SCRIPTORIUM_STATE_DIR: stateDir,
    SCRIPTORIUM_MODE: "probe",
    SCRIPTORIUM_SERVICE_LABEL: "local.fixture.doctor",
    REPORT_VIEWER_AGENT_SEARCH_DIRS: agentDirs,
    ...change,
  };
}

// Async: the fake listeners below answer from this process's event loop.
async function runDoctor(args, { env = doctorEnv(), preloadUrl = null } = {}) {
  const argv = [...(preloadUrl ? ["--import", preloadUrl] : []), DOCTOR, ...args];
  const child = spawn(process.execPath, argv, { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const code = await new Promise((resolve) => child.on("close", (status) => resolve(status)));
  clearTimeout(timer);
  let json = null;
  try {
    json = JSON.parse(out);
  } catch {
    json = null;
  }
  return { code, out, err, json };
}

const line = (out, key) => out.split("\n").find((text) => new RegExp(`^  \\S+ +${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} `).test(text)) || "";
const callLines = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean) : []);

// Every file under a dir: relative path -> size and mtime.
function snapshot(dir) {
  const out = {};
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      const stat = fs.lstatSync(full);
      out[path.relative(dir, full)] = `${entry.isDirectory() ? "d" : "f"}:${stat.size}:${stat.mtimeMs}`;
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

// The fixture service's plist (in HOME before the snapshot) and its checkout.
const fixtureCheckout = path.join(root, "fixture-checkout");
fs.mkdirSync(fixtureCheckout);
fs.mkdirSync(path.join(home, "Library", "LaunchAgents"), { recursive: true });
fs.writeFileSync(path.join(home, "Library", "LaunchAgents", "local.fixture.loaded.plist"), [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  "<key>Label</key><string>local.fixture.loaded</string>",
  `<key>WorkingDirectory</key><string>${fixtureCheckout}</string>`,
  `<key>ProgramArguments</key><array><string>/usr/bin/false</string><string>${path.join(fixtureCheckout, "server.js")}</string></array>`,
  "</dict></plist>",
].join("\n"));
fs.writeFileSync(path.join(stateDir, "api-token.header"), `x-scriptorium-token: ${FAKE_API_TOKEN}\n`, { mode: 0o600 });
const homeBefore = snapshot(home);
const stateBefore = snapshot(stateDir);
const checkoutMarks = () => [".viewer-bin", ".logs"].map((name) => fs.existsSync(path.join(CHECKOUT, name)));
const checkoutBefore = checkoutMarks();

// 1. A free port, no lock, a stored gh token, a label launchd does not know.
const port1 = await freePort();
{
  const run = await runDoctor([], { env: doctorEnv({ PORT: String(port1) }) });
  const out = run.out;
  check("a stranger's machine: exit 0 and an OK footer", run.code === 0 && /\nOK \(/.test(out), `${run.code}\n${out}\n${run.err}`);
  check("platform, git (the PATH stub), zsh (/bin/zsh, D9) rows",
    /^ {2}ok +platform +macOS .*: supported$/m.test(out) && /^ {2}ok +git +\S+\/bin\/git \(on PATH\)$/m.test(out)
      && line(out, "git").includes(stubs) && /^ {2}ok +zsh +\/bin\/zsh \(known install dir\): terminals run zsh only \(D9\)$/m.test(out),
    out);
  check("agents through the resolver: claude tested, codex newer than tested (a note), cursor-agent not found",
    /^ {2}ok +claude +.*\/bin\/claude \(on PATH\): Claude Code 2\.1\.288 is tested/m.test(out)
      && /^ {2}note +codex +.*untested: Codex 99\.0\.0 is newer than the tested/m.test(out)
      && /^ {2}note +cursor-agent +not found .*Cursor Agent terminals are unavailable/m.test(out),
    out);
  check("gh: token present, not verified online; the token itself never printed; gh asked nothing but auth token",
    /^ {2}ok +gh +.*: token present, not verified online$/m.test(out) && !out.includes(FAKE_GH_TOKEN) && !run.err.includes(FAKE_GH_TOKEN)
      && !callLines().some((text) => text.startsWith("gh ")),
    JSON.stringify(callLines()));
  check("instance rows: the state dir (env), no lock, the port free, the socket path, /dev/null named, the service unloaded, mode probe",
    line(out, "state dir").includes(`${stateDir} (env)`) && /^ {2}ok +lock +none/m.test(out)
      && new RegExp(`^ {2}ok +port ${port1} +free$`, "m").test(out) && /^ {2}ok +socket path +\d+ of 103 bytes/m.test(out)
      && /^ {2}note +env files +\/dev\/null \(read\) \[named by SCRIPTORIUM_ENV_FILES\]$/m.test(out)
      && line(out, "service").includes(`local.fixture.doctor: no plist at ${path.join(home, "Library", "LaunchAgents", "local.fixture.doctor.plist")}; not loaded`)
      && /^ {2}note +mode +probe \(env/m.test(out)
      && callLines().includes(`launchctl print gui/${process.getuid()}/local.fixture.doctor`),
    out);
  check("the capability table and facilities follow the rows",
    /\nCapabilities \(darwin\): \d+ of \d+ tools\n/.test(out) && /^ {2}facilities: notifier=/m.test(out) && /^ {2}apps: /m.test(out),
    out);
  check(`a Plugins section for this checkout's manifests (${CHECKOUT_PLUGIN_IDS.length ? CHECKOUT_PLUGIN_IDS.join(", ") : "none"})`,
    CHECKOUT_PLUGIN_IDS.length
      ? CHECKOUT_PLUGIN_IDS.every((id) => new RegExp(`^ {2}\\S+ +${id} +(?:on|off|unavailable|failed) \\(`, "m").test(out))
      : /\nPlugins\n {2}note +plugins +none \(no plugins\/<id>\/manifest\.js in this checkout\)\n/.test(out),
    out);

  const json = await runDoctor(["--json"], { env: doctorEnv({ PORT: String(port1) }) });
  const report = json.json;
  const shapeOk = report && report.ok === true && report.exitCode === 0 && report.checkout === CHECKOUT
    && Array.isArray(report.rows) && report.rows.every((row) => ["section", "key", "level", "summary"].every((k) => typeof row[k] === "string") && LEVELS.includes(row.level))
    && report.capabilities?.platform === "darwin" && typeof report.capabilities.tools?.git?.path === "string"
    && typeof report.capabilities.refined === "object" && typeof report.capabilities.refine === "string"
    && typeof report.capabilities.installHints === "object"
    && Array.isArray(report.plugins) && report.plugins.length === CHECKOUT_PLUGIN_IDS.length
    && JSON.stringify(Object.keys(report.paths)) === JSON.stringify(["serviceLabel", "state", "logs", "plist", "worktrees", "workspaces", "viewerBin", "socketDir", "legacyPidfile"]);
  check("--json: {ok, exitCode, checkout, rows[{section,key,level,summary}], capabilities (+refined, installHints), plugins, paths}",
    json.code === 0 && shapeOk, json.out.slice(0, 2000));
  check("--json rows say what the text rows say", Boolean(report) && report.rows.every((row) => out.includes(row.summary)),
    JSON.stringify(report?.rows?.filter((row) => !out.includes(row.summary))));
}

// 2. A fake Scriptorium on the port, a live lock with its bootId, the token
// header, a loaded label with a plist, no gh token.
{
  const port = await freePort();
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, token: req.headers["x-scriptorium-token"] || "" });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ bootId: BOOT_ID, instance: { mode: "dev", source: "env", reason: "x" } }));
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", path.join(root, "fixture-holder", "server.js")], { stdio: "ignore" });
  const lock = { pid: holder.pid, port, root: CHECKOUT, mode: "dev", bootId: BOOT_ID, startedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(root, "gh-no-token"), "");
  const lockFile = path.join(stateDir, "server.lock");
  fs.writeFileSync(lockFile, JSON.stringify(lock), { mode: 0o600 });
  const lockedState = snapshot(stateDir);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const run = await runDoctor([], { env: doctorEnv({ PORT: String(port), SCRIPTORIUM_SERVICE_LABEL: "local.fixture.loaded" }) });
  const out = run.out;
  check("a live lock: its pid, port, mode, boot and this checkout",
    line(out, "lock").includes(`held by pid ${holder.pid} (port ${port}, mode dev, boot ${BOOT_ID}`) && line(out, "lock").includes("this checkout"),
    out);
  check("the port answers with the lock's bootId: this state dir's server (boot, mode)",
    new RegExp(`^ {2}ok +port ${port} +this state dir's server answers \\(boot ${BOOT_ID}, mode dev\\)$`, "m").test(out), out);
  check("GET /api/config only, with this state dir's token header; the token never printed",
    seen.length >= 1 && seen.every((req) => req.method === "GET" && req.url === "/api/config" && req.token === FAKE_API_TOKEN)
      && !out.includes(FAKE_API_TOKEN) && !run.err.includes(FAKE_API_TOKEN),
    JSON.stringify(seen.map((req) => ({ method: req.method, url: req.url, token: req.token ? "set" : "" }))));
  check("service: the fixture plist, the checkout it runs, loaded (launchctl print answered)",
    line(out, "service").includes(`local.fixture.loaded: plist ${path.join(home, "Library", "LaunchAgents", "local.fixture.loaded.plist")} runs ${fixtureCheckout}; loaded`),
    out);
  check("gh with no token stored: a warning, still exit 0",
    /^ {2}warn +gh +.*no token stored \(run gh auth login\)$/m.test(out) && run.code === 0, `${run.code}\n${out}`);
  check("the lock and the state dir are left as they were", JSON.stringify(snapshot(stateDir)) === JSON.stringify(lockedState), "");
  holder.kill("SIGKILL");
  fs.rmSync(lockFile);
  fs.rmSync(path.join(root, "gh-no-token"));
  await new Promise((resolve) => server.close(resolve));
}

// 3. Another process on the port (not a Scriptorium): named by pid.
{
  const port = await freePort();
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end("nope");
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const run = await runDoctor([], { env: doctorEnv({ PORT: String(port) }) });
  check("a non-Scriptorium listener: a warning naming its pid and the HTTP answer, exit 0",
    run.code === 0 && new RegExp(`^ {2}warn +port ${port} +in use by pid [0-9, ]*\\b${process.pid}\\b.*\\(HTTP 404 on /api/config\\)`, "m").test(run.out),
    run.out);
  await new Promise((resolve) => server.close(resolve));
  const raw = net.createServer((socket) => socket.destroy());
  const rawPort = await freePort();
  await new Promise((resolve) => raw.listen(rawPort, "127.0.0.1", resolve));
  const rawRun = await runDoctor(["--json"], { env: doctorEnv({ PORT: String(rawPort) }) });
  const portEntry = rawRun.json?.rows?.find((row) => row.key === `port ${rawPort}`);
  check("a listener that hangs up without HTTP is another process too", portEntry?.level === "warn" && /in use by/.test(portEntry.summary),
    JSON.stringify(portEntry));
  await new Promise((resolve) => raw.close(resolve));
}

// 4. Platforms and Node through a preload.
{
  const win = await runDoctor([], { preloadUrl: WIN32 });
  check("win32: exit 1 with the platform FAIL row, and config.js never loaded (its own refusal line absent)",
    win.code === 1 && /^ {2}FAIL +platform +Windows is not supported \(use macOS, Linux or WSL2\)$/m.test(win.out)
      && /^FAILED: platform/m.test(win.out) && !win.err.includes("scriptorium: Windows is not supported"),
    `${win.code}\n${win.out}\n${win.err}`);
  const before = callLines().length;
  const linux = await runDoctor([], { preloadUrl: LINUX, env: doctorEnv({ PORT: String(port1) }) });
  check("Linux: a best-effort note, exit 0, the service row says launchd is macOS-only and launchctl is not asked",
    linux.code === 0 && /^ {2}note +platform +Linux .*best effort/m.test(linux.out)
      && /launchd is macOS-only/.test(line(linux.out, "service")) && callLines().length === before
      && /\nCapabilities \(linux\)/.test(linux.out),
    `${linux.code}\n${linux.out}\n${linux.err}`);
  const old = await runDoctor([], { preloadUrl: OLD_NODE, env: doctorEnv({ PORT: String(port1) }) });
  check("a Node outside package.json's engines: the node row FAILs, exit 1",
    old.code === 1 && /^ {2}FAIL +node +v18\.0\.0 .*outside package\.json engines/m.test(old.out),
    `${old.code}\n${old.out}`);
}

// 5. --paths: no check runs, nothing is spawned.
{
  const before = callLines().length;
  const run = await runDoctor(["--paths", "--json"], { env: doctorEnv({ PORT: String(port1) }) });
  const paths = run.json;
  const direct = Buffer.byteLength(path.join(stateDir, "ptyhost", `${"x".repeat(13)}.sock`)) <= 103;
  check("--paths --json: the label, state, logs, its plist, worktrees, workspaces, viewer-bin, socket dir, legacy pidfile",
    run.code === 0 && paths?.serviceLabel === "local.fixture.doctor" && paths.state === stateDir && paths.logs === path.join(stateDir, "logs")
      && paths.plist === path.join(home, "Library", "LaunchAgents", "local.fixture.doctor.plist")
      && paths.worktrees === path.join(path.dirname(CHECKOUT), `${path.basename(CHECKOUT)}-worktrees`)
      && path.isAbsolute(paths.workspaces) && paths.viewerBin === path.join(CHECKOUT, ".viewer-bin")
      && paths.legacyPidfile === path.join(CHECKOUT, ".logs", "report-viewer.pid")
      && (direct ? paths.socketDir === null : /^\/tmp\/ptysock-\d+-[0-9a-f]{12}$/.test(paths.socketDir || ""))
      && callLines().length === before,
    run.out);
  const text = await runDoctor(["--paths"], { env: doctorEnv({ PORT: String(port1) }) });
  check("--paths as text: one name and path per line", text.code === 0 && new RegExp(`^state +${stateDir}$`, "m").test(text.out)
    && text.out.trim().split("\n").length === 9, text.out);
}

// 6. An absent state dir stays absent; usage errors exit 2.
{
  const absent = path.join(root, "absent-state");
  const run = await runDoctor([], { env: doctorEnv({ PORT: String(port1), SCRIPTORIUM_STATE_DIR: absent }) });
  check("an absent state dir: 'not created yet', and still absent afterwards",
    run.code === 0 && /not created yet \(the first start creates it\)/.test(line(run.out, "state dir")) && !fs.existsSync(absent),
    run.out);
  const badPort = await runDoctor(["--json"], { env: doctorEnv({ PORT: "70000" }) });
  const portEntry = badPort.json?.rows?.find((row) => row.key === "port 70000");
  check("PORT=70000: the port row warns 'not a port number' and the rest of the report still prints, exit 0",
    badPort.code === 0 && portEntry?.level === "warn" && /PORT 70000 is not a port number/.test(portEntry.summary)
      && badPort.json.rows.some((row) => row.key === "git"),
    `${badPort.code}\n${badPort.out.slice(0, 1500)}\n${badPort.err}`);
  const bad = await runDoctor(["--state-dir", "x"]);
  check("an unknown argument: usage on stderr, exit 2", bad.code === 2 && /^usage: node scripts\/doctor\.mjs/.test(bad.err) && bad.out === "", bad.err);
}

check("gh was asked nothing but auth token in any run (token present or not)", !callLines().some((text) => text.startsWith("gh ")),
  JSON.stringify(callLines()));
check("nothing was written under HOME", JSON.stringify(snapshot(home)) === JSON.stringify(homeBefore),
  JSON.stringify(Object.keys(snapshot(home)).filter((key) => !(key in homeBefore))));
check("nothing was written under the state dir", JSON.stringify(snapshot(stateDir)) === JSON.stringify(stateBefore), "");
check("the checkout gained no .viewer-bin or .logs", JSON.stringify(checkoutMarks()) === JSON.stringify(checkoutBefore), "");

finish("probe-doctor");
