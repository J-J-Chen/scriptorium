// Unit probe for capabilities.js (phase 3 increment 3.1): the static pass
// (env override, PATH, known dirs, darwin's /bin/zsh, apps, facilities, the
// per-platform tool set), the agent CLIs' 0.7a resolution, no spawn at import
// or construction, and the refine pass that reports without changing a thing.
// Pure: a fake fs table and a fake execFile; no server, no real spawn.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { check, finish } from "./probe-lib.mjs";

function enoent(file) {
  throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
}

// A fake fs over a {path: "x" (executable file) | "f" (plain file) | "d" (dir)} table.
function fakeFs(table) {
  return {
    statSync(file) {
      const kind = table[path.resolve(file)];
      if (!kind) enoent(file);
      return { isFile: () => kind !== "d", isDirectory: () => kind === "d", mode: kind === "x" ? 0o755 : 0o644 };
    },
  };
}
const exe = (...files) => Object.fromEntries(files.map((file) => [file, "x"]));

// Prove no spawn at import: every child_process entry point records and throws
// while capabilities.js is imported and constructed with its default execFile.
const SPAWN_NAMES = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"];
const realSpawns = Object.fromEntries(SPAWN_NAMES.map((name) => [name, childProcess[name]]));
const spawnCalls = [];
for (const name of SPAWN_NAMES) {
  childProcess[name] = (...args) => {
    spawnCalls.push([name, args[0]]);
    throw new Error(`probe: ${name} at import`);
  };
}
syncBuiltinESMExports();
const caps = await import("../capabilities.js");
const {
  createCapabilities, capabilitiesLogLine, capabilitiesRefinedLogLine, resolveAgentBinariesWith,
  CAPABILITY_TOOLS,
} = caps;
const stubbedDefault = createCapabilities({ env: {}, platform: "darwin", homedir: () => "/fx/none", fs: fakeFs(exe("/bin/zsh")) });
check("no spawn at import or in the static pass (every child_process entry throws)", spawnCalls.length === 0,
  JSON.stringify(spawnCalls));
// The default execFile IS the stubbed one: refine reaches it and survives the throw.
await stubbedDefault.refine();
check("refine uses the default execFile and survives a throwing one",
  spawnCalls.length === 1 && spawnCalls[0][0] === "execFile" && stubbedDefault.summary().refine.startsWith("failed:"),
  JSON.stringify({ spawnCalls, refine: stubbedDefault.summary().refine }));
for (const name of SPAWN_NAMES) childProcess[name] = realSpawns[name];
syncBuiltinESMExports();

function noExec() {
  const calls = [];
  const execFile = (...args) => {
    calls.push(args);
    throw new Error("probe: static pass spawned");
  };
  return { calls, execFile };
}

const HOME = "/fx/home";
const make = (opts) => createCapabilities({ homedir: () => HOME, liveInstance: true, env: {}, ...opts });

// --- static pass: env, PATH, known dirs ---------------------------------------
{
  const { calls, execFile } = noExec();
  const fs = fakeFs({ ...exe("/opt/homebrew/bin/gh", "/custom/gh", "/fx/path/git", "/usr/bin/git", "/usr/sbin/lsof") });
  const c = make({
    platform: "darwin", fs, execFile, pathValue: ["/fx/path", "/opt/homebrew/bin"].join(path.delimiter),
    env: { REPORT_VIEWER_PR_REVIEWS_GH: "/custom/gh" },
  });
  check("an env override wins (gh)", c.tool("gh").path === "/custom/gh" && c.tool("gh").source === "env"
    && c.tool("gh").reason === "env REPORT_VIEWER_PR_REVIEWS_GH", JSON.stringify(c.tool("gh")));
  check("PATH order before the known dirs (git)", c.tool("git").path === "/fx/path/git" && c.tool("git").source === "path",
    JSON.stringify(c.tool("git")));
  check("a known dir finds what PATH lacks (lsof in /usr/sbin)", c.tool("lsof").path === "/usr/sbin/lsof"
    && c.tool("lsof").source === "known", JSON.stringify(c.tool("lsof")));
  check("a missing tool is '' with source missing", c.tool("sqlite3").path === "" && c.tool("sqlite3").source === "missing"
    && c.static.missing.includes("sqlite3"), JSON.stringify(c.tool("sqlite3")));
  check("the static pass made no exec call", calls.length === 0, JSON.stringify(calls));
  check("caps.static is frozen", Object.isFrozen(c.static) && Object.isFrozen(c.static.tools)
    && Object.isFrozen(c.static.tools.git));
  check("has(): tools by name", c.has("git") && !c.has("sqlite3") && !c.has("nonsense"));
}

// --- darwin zsh ----------------------------------------------------------------
{
  const fs = fakeFs(exe("/opt/homebrew/bin/zsh", "/bin/zsh"));
  const darwin = make({ platform: "darwin", fs, pathValue: ["/opt/homebrew/bin", "/bin"].join(path.delimiter) });
  check("darwin: zsh is /bin/zsh even with Homebrew zsh first on PATH", darwin.tool("zsh").path === "/bin/zsh",
    JSON.stringify(darwin.tool("zsh")));
  const linux = make({ platform: "linux", fs: fakeFs(exe("/opt/homebrew/bin/zsh", "/usr/bin/zsh")),
    pathValue: ["/opt/homebrew/bin", "/usr/bin"].join(path.delimiter) });
  check("linux: zsh follows PATH", linux.tool("zsh").path === "/opt/homebrew/bin/zsh", JSON.stringify(linux.tool("zsh")));
  const noSystemZsh = make({ platform: "darwin", fs: fakeFs(exe("/opt/homebrew/bin/zsh")), pathValue: "/opt/homebrew/bin" });
  check("darwin without /bin/zsh: PATH's zsh", noSystemZsh.tool("zsh").path === "/opt/homebrew/bin/zsh",
    JSON.stringify(noSystemZsh.tool("zsh")));
  // REPORT_VIEWER_ZSH (phase 3 increment 3.24): the agent launches' zsh, ahead
  // of /bin/zsh; as given even when missing (a probe's "no zsh"); "" is unset.
  const override = make({ platform: "darwin", fs, env: { REPORT_VIEWER_ZSH: "/opt/homebrew/bin/zsh" } });
  check("darwin: REPORT_VIEWER_ZSH comes before /bin/zsh", override.tool("zsh").path === "/opt/homebrew/bin/zsh"
    && override.tool("zsh").reason === "env REPORT_VIEWER_ZSH", JSON.stringify(override.tool("zsh")));
  const missingOverride = make({ platform: "darwin", fs, env: { REPORT_VIEWER_ZSH: "/fx/missing/zsh" } });
  check("darwin: a missing REPORT_VIEWER_ZSH is kept as given (source env)",
    missingOverride.tool("zsh").path === "/fx/missing/zsh" && missingOverride.tool("zsh").source === "env",
    JSON.stringify(missingOverride.tool("zsh")));
  const blankOverride = make({ platform: "darwin", fs, env: { REPORT_VIEWER_ZSH: "" } });
  check("darwin: a blank REPORT_VIEWER_ZSH is unset (/bin/zsh)", blankOverride.tool("zsh").path === "/bin/zsh",
    JSON.stringify(blankOverride.tool("zsh")));
}

// --- apps ------------------------------------------------------------------------
{
  const c = make({
    platform: "darwin",
    fs: fakeFs({ [`${HOME}/Applications/Slack.app`]: "d", "/Applications/Notion.app": "d", "/Applications/Linear.app": "f" }),
  });
  check("an app found only in ~/Applications counts", c.has("app:Slack") && c.static.apps.Slack === `${HOME}/Applications/Slack.app`,
    JSON.stringify(c.static.apps));
  check("/Applications counts; a plain file named .app does not; absent is false",
    c.has("app:Notion") && !c.has("app:Linear") && !c.has("app:WhatsApp"), JSON.stringify(c.static.apps));
}

// --- per-platform tools and facilities -------------------------------------------
{
  const darwinFs = fakeFs(exe("/usr/bin/osascript", "/usr/bin/open", "/usr/bin/caffeinate", "/usr/bin/security", "/bin/launchctl"));
  const darwin = make({ platform: "darwin", fs: darwinFs, pathValue: "/usr/bin:/bin" });
  check("darwin facilities: notifier falls back to osascript without terminal-notifier",
    JSON.stringify(darwin.static.facilities) === JSON.stringify({
      notifier: { available: true, via: "osascript" }, opener: { available: true, via: "open" },
      sleepInhibitor: { available: true, via: "caffeinate" }, keychain: { available: true, via: "security" },
      supervisor: { available: true, via: "launchctl" },
    }), JSON.stringify(darwin.static.facilities));
  const withTn = make({ platform: "darwin", fs: fakeFs(exe("/usr/bin/osascript", "/opt/homebrew/bin/terminal-notifier")) });
  check("darwin notifier prefers terminal-notifier", withTn.static.facilities.notifier.via === "terminal-notifier");
  const linux = make({ platform: "linux", fs: fakeFs(exe("/usr/bin/xdg-open", "/usr/bin/notify-send", "/usr/bin/systemctl")) });
  check("linux facilities: notify-send, xdg-open, systemctl; no keychain or inhibitor",
    JSON.stringify(linux.static.facilities) === JSON.stringify({
      notifier: { available: true, via: "notify-send" }, opener: { available: true, via: "xdg-open" },
      sleepInhibitor: { available: false, via: null }, keychain: { available: false, via: null },
      supervisor: { available: true, via: "systemctl" },
    }), JSON.stringify(linux.static.facilities));
  check("linux leaves the darwin-only tools out of tools and missing",
    !("osascript" in linux.static.tools) && !linux.static.missing.includes("osascript")
      && linux.tool("osascript").reason === "not used on linux" && "xdg-open" in linux.static.tools,
    JSON.stringify({ missing: linux.static.missing, osascript: linux.tool("osascript") }));
  check("darwin leaves the linux-only tools out", !("xdg-open" in darwin.static.tools) && "osascript" in darwin.static.tools);
  check("the tool list is the documented one", CAPABILITY_TOOLS.length === 23 && CAPABILITY_TOOLS[0] === "zsh" && !CAPABILITY_TOOLS.includes("dtach")
    && CAPABILITY_TOOLS.includes("cursor-agent") && CAPABILITY_TOOLS.includes("systemd-inhibit"));
}

// --- the agent CLIs keep 0.7a's resolution ------------------------------------------
{
  const shim = "/fx/other-instance/.viewer-bin";
  const table = {
    ...exe(`${shim}/claude`, `${shim}/rv-signal-post`, "/fx/path/claude", "/opt/homebrew/bin/codex",
      `${HOME}/.local/bin/agent`, "/fx/path/agent", "/fx/seam/claude"),
  };
  const fs = fakeFs(table);
  const pathValue = [shim, "/fx/path"].join(path.delimiter);
  const live = make({ platform: "darwin", fs, pathValue, liveInstance: true,
    env: { REPORT_VIEWER_AGENT_SEARCH_DIRS: "/fx/seam" } });
  check("agents: a generated bin dir is skipped; PATH then known dirs; the seam is ignored live",
    live.tool("claude").path === "/fx/path/claude" && live.tool("codex").path === "/opt/homebrew/bin/codex",
    JSON.stringify({ claude: live.tool("claude"), codex: live.tool("codex") }));
  check("agents: Cursor's `agent` counts only in ~/.local/bin", live.tool("cursor-agent").path === `${HOME}/.local/bin/agent`,
    JSON.stringify(live.tool("cursor-agent")));
  const isolated = make({ platform: "darwin", fs, pathValue: "/nowhere", liveInstance: false,
    env: { REPORT_VIEWER_AGENT_SEARCH_DIRS: "/fx/seam" } });
  check("agents: the seam replaces the known dirs on an isolated instance; '' when nothing is found",
    isolated.tool("claude").path === "/fx/seam/claude" && isolated.tool("codex").path === ""
      && isolated.tool("cursor-agent").path === "",
    JSON.stringify({ claude: isolated.tool("claude"), codex: isolated.tool("codex"), cursor: isolated.tool("cursor-agent") }));
  const aliased = make({ platform: "darwin", fs, pathValue,
    env: { REPORT_VIEWER_CLAUDE_PATH: "/alias/claude", REPORT_VIEWER_CLAUDE_BIN: "/bin-alias/claude", REPORT_VIEWER_REAL_CODEX: "" } });
  check("agents: env keys in 0.7a's order (REAL_, then _PATH, then CLAUDE_BIN); '' counts as unset",
    aliased.tool("claude").path === "/alias/claude" && aliased.tool("claude").reason === "env REPORT_VIEWER_CLAUDE_PATH"
      && aliased.tool("codex").path === "/opt/homebrew/bin/codex", JSON.stringify(aliased.tool("claude")));
  const direct = resolveAgentBinariesWith({ env: {}, liveInstance: true, home: HOME, pathDirs: pathValue.split(path.delimiter),
    isExecutable: (file) => table[file] === "x" });
  check("agents: caps.tool() equals resolveAgentBinariesWith (config.js resolveAgentBinaries' body)",
    direct.claude.path === live.tool("claude").path && direct.codex.path === live.tool("codex").path
      && direct.cursor.path === live.tool("cursor-agent").path, JSON.stringify(direct));
}

// --- refine: report-only ---------------------------------------------------------------
{
  const calls = [];
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    setImmediate(() => callback(null, "cswap=/fx/login/cswap\ngit=/fx/login/git\nsqlite3=relative\nnoise line\n", ""));
    return { stdin: { end() {} } };
  };
  const fs = fakeFs(exe("/bin/zsh", "/usr/bin/git", "/fx/login/cswap"));
  const c = make({ platform: "darwin", fs, execFile, pathValue: "/usr/bin",
    env: { ZDOTDIR: "/fx/viewer-zdotdir", HOME, FX_APP_SECRET: "s3cret" },
    shellEnv: { ZDOTDIR: "/fx/viewer-zdotdir", HOME } });
  const before = JSON.stringify(c.static);
  check("refine: nothing spawned before it is asked", calls.length === 0 && c.summary().refine === "pending");
  const first = c.refine();
  const again = c.refine();
  await first;
  check("refine: one login shell (zsh -lc, 2 s, shellEnv minus ZDOTDIR) for every missing tool, once",
    first === again && calls.length === 1 && calls[0].file === "/bin/zsh" && calls[0].args[0] === "-lc"
      && calls[0].options.timeout === 2000 && !("ZDOTDIR" in calls[0].options.env)
      && calls[0].options.env.HOME === HOME && !("FX_APP_SECRET" in calls[0].options.env)
      && calls[0].args[1].includes("cswap") && !calls[0].args[1].includes(" git "),
    JSON.stringify(calls.map(({ file, args, options }) => ({ file, args, timeout: options.timeout }))));
  const { refined } = c.summary();
  check("refine: a missing tool found by the login shell lands in refined with the restart note",
    refined.cswap?.path === "/fx/login/cswap" && /restart with that PATH/.test(refined.cswap?.note || ""),
    JSON.stringify(refined));
  check("refine: a tool the static pass found, and a relative answer, are ignored",
    !("git" in refined) && !("sqlite3" in refined), JSON.stringify(refined));
  check("refine: caps.static, tool() and has() are unchanged",
    JSON.stringify(c.static) === before && c.tool("cswap").path === "" && !c.has("cswap"),
    JSON.stringify(c.tool("cswap")));
  check("refine: the refined log line names the hit", capabilitiesRefinedLogLine(c).includes("cswap=/fx/login/cswap"),
    capabilitiesRefinedLogLine(c));

  // A generated bin dir's shim (an app terminal's .viewer-bin on the inherited
  // PATH) never counts and never hides a real install listed after it; an
  // answer that is not an executable file does not count either.
  const shimCalls = [];
  const shimAnswers = (stdout) => (file, args, options, callback) => {
    shimCalls.push(args);
    setImmediate(() => callback(null, stdout, ""));
    return {};
  };
  const shimFs = fakeFs(exe("/bin/zsh", "/fx/shim/rv-signal-post", "/fx/shim/cursor-agent", "/fx/shim/claude",
    "/fx/login/cursor-agent"));
  const shadowed = make({ platform: "darwin", fs: shimFs, pathValue: "/usr/bin",
    execFile: shimAnswers("cursor-agent=/fx/shim/cursor-agent\ncursor-agent=/fx/login/cursor-agent\nclaude=/fx/shim/claude\ncodex=/fx/gone/codex\n") });
  await shadowed.refine();
  const shadowedHits = shadowed.summary().refined;
  check("refine: a generated bin dir's shim is skipped, the real install after it counts, a missing file does not",
    shadowedHits["cursor-agent"]?.path === "/fx/login/cursor-agent" && !("claude" in shadowedHits) && !("codex" in shadowedHits)
      && /whence -ap/.test(shimCalls[0]?.[1] || ""),
    JSON.stringify(shadowedHits));

  const quiet = make({ platform: "linux", fs: fakeFs(exe("/usr/bin/zsh")), pathValue: "/usr/bin",
    execFile: (file, args, options, callback) => {
      setImmediate(() => callback(Object.assign(new Error("timeout"), { killed: true }), "", ""));
      return {};
    } });
  await quiet.refine();
  check("refine: a timed-out login shell reports it and finds nothing",
    quiet.summary().refine === "timed out" && Object.keys(quiet.summary().refined).length === 0
      && capabilitiesRefinedLogLine(quiet) === "", quiet.summary().refine);
  const noZsh = make({ platform: "linux", fs: fakeFs({}), execFile: () => { throw new Error("spawned"); } });
  await noZsh.refine();
  check("refine: no zsh, no spawn", noZsh.summary().refine === "skipped: no zsh");
  const missingZsh = make({ platform: "linux", fs: fakeFs({}), env: { REPORT_VIEWER_ZSH: "/fx/missing/zsh" },
    execFile: () => { throw new Error("spawned"); } });
  await missingZsh.refine();
  check("refine: a REPORT_VIEWER_ZSH that is not executable is no zsh, no spawn",
    missingZsh.summary().refine === "skipped: no zsh", missingZsh.summary().refine);
}

// --- the boot line ------------------------------------------------------------------------
{
  const c = make({ platform: "linux", fs: fakeFs(exe("/usr/bin/zsh", "/usr/bin/git", "/usr/bin/notify-send")), pathValue: "/usr/bin" });
  const line = capabilitiesLogLine(c);
  check("the [caps] line: platform, found/total, missing, facilities",
    /^\[caps\] platform=linux tools=3\/16 missing=gh,ps,.* notifier=notify-send opener=none sleepInhibitor=none keychain=none supervisor=none$/.test(line),
    line);
}

finish("probe-capabilities");
