// What this machine has (phase 3 increment 3.1, docs/agents/platform.md): the
// tools, apps and facilities the app reaches for, resolved ONCE per boot.
//
// createCapabilities() runs a STATIC pass at construction: synchronous and
// stat-only (no spawn, no write), so config.js builds it at load, before any
// plugin state is decided and before any spawn. caps.static is frozen and is the
// only input to plugin state and to the paths exported into shells for this boot.
// After listen, caps.refine() asks the user's login shell (`zsh -lc 'command -v
// …'`, 2 s) about the tools still missing; a hit only lands in
// caps.summary().refined with a "restart with that PATH" note, never in
// caps.static. Importing this module does nothing.
//
// The agent CLIs keep phase 0 increment 0.7a's resolution exactly (config.js
// resolveAgentBinaries is a thin call into resolveAgentBinariesWith below): its
// env keys in order, a skipped generated bin dir, the
// REPORT_VIEWER_AGENT_SEARCH_DIRS seam on isolated instances, the Cursor
// ~/.local/bin/agent rule, and "" when nothing is found.
import { execFile as nodeExecFile } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { rawEnv } from "./config/env.js";

export const AGENT_BIN_ENV_KEYS = Object.freeze({
  claude: Object.freeze(["REPORT_VIEWER_REAL_CLAUDE", "REPORT_VIEWER_CLAUDE_PATH", "REPORT_VIEWER_CLAUDE_BIN"]),
  codex: Object.freeze(["REPORT_VIEWER_REAL_CODEX", "REPORT_VIEWER_CODEX_PATH"]),
  cursor: Object.freeze(["REPORT_VIEWER_REAL_AGENT", "REPORT_VIEWER_AGENT_PATH"]),
});

const statExecutable = (fs) => (file) => {
  try {
    const st = fs.statSync(file);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
};

export const isExecutableFile = statExecutable(fsSync);

// A rendered .viewer-bin (this instance's or another's) holds an executable
// rv-signal-post; its shims are never a resolution.
export function isGeneratedBinDir(dir, isExecutable = isExecutableFile) {
  return isExecutable(path.join(dir, "rv-signal-post"));
}

// The first env override that names something, then each absolute dir in
// order. Pure over its inputs (isExecutable is the only filesystem access). An
// absolute env override wins as given, existing or not (a probe points one at a
// missing file to make the binary unavailable). A bare name is scanned for like
// the default name, so it never lands on a generated shim (a shell's `exec
// name` would find .viewer-bin first and loop); "" and a relative path count as
// unset. Relative dirs are skipped. Answers {path, source, key}: source is
// env|path|known|missing and path is "" when missing.
export function locateExecutable(name, {
  env = {}, envKeys = [], pathDirs = [], knownDirs = [], isExecutable = isExecutableFile,
} = {}) {
  for (const key of envKeys) {
    const value = env[key];
    if (typeof value !== "string" || value === "") continue;
    if (path.isAbsolute(value)) return { path: value, source: "env", key };
    if (!value.includes("/")) {
      name = value;
      break;
    }
  }
  const seen = new Set();
  const lists = [["path", pathDirs], ["known", knownDirs]];
  for (const [source, dirs] of lists) {
    for (const raw of dirs) {
      if (typeof raw !== "string" || !path.isAbsolute(raw)) continue;
      const dir = path.resolve(raw);
      if (seen.has(dir)) continue;
      seen.add(dir);
      const candidate = path.join(dir, name);
      if (isExecutable(candidate) && !isGeneratedBinDir(dir, isExecutable)) return { path: candidate, source, key: null };
    }
  }
  return { path: "", source: "missing", key: null };
}

// 0.7a's string API over locateExecutable.
export function resolveExecutable(name, options = {}) {
  return locateExecutable(name, options).path;
}

// The known install dirs, and TERMINAL_PATH's hard-coded prefix. Test seam: on
// an isolated instance only, REPORT_VIEWER_AGENT_SEARCH_DIRS (a path.delimiter
// list; "" means none) replaces both, so a probe can prove "not installed" on a
// machine that has the agents. The live instance ignores it.
export function agentSearchDirs(env, liveInstance, home = os.homedir()) {
  const seam = env.REPORT_VIEWER_AGENT_SEARCH_DIRS;
  if (liveInstance !== true && typeof seam === "string") {
    const dirs = seam.split(path.delimiter).filter(Boolean);
    return { knownDirs: dirs, terminalPrefix: dirs };
  }
  return {
    knownDirs: ["/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), path.join(home, ".claude", "local")],
    terminalPrefix: ["/opt/homebrew/bin", "/usr/local/bin"],
  };
}

// {claude, codex, cursor} as located entries. Cursor's installer puts the CLI
// in ~/.local/bin as both `agent` and `cursor-agent`; an `agent` anywhere else
// is someone else's command, so `agent` counts only in that dir (when it is a
// known dir), then `cursor-agent` anywhere.
export function resolveAgentBinariesWith({ env, liveInstance, home, pathDirs, isExecutable }) {
  const { knownDirs } = agentSearchDirs(env, liveInstance, home);
  const find = (name, envKeys) => locateExecutable(name, { env, envKeys, pathDirs, knownDirs, isExecutable });
  const cursorInstallDir = path.join(home, ".local", "bin");
  const cursorAgent = locateExecutable("agent", {
    env, envKeys: AGENT_BIN_ENV_KEYS.cursor, isExecutable,
    knownDirs: knownDirs.some((dir) => path.resolve(dir) === cursorInstallDir) ? [cursorInstallDir] : [],
  });
  return {
    claude: find("claude", AGENT_BIN_ENV_KEYS.claude),
    codex: find("codex", AGENT_BIN_ENV_KEYS.codex),
    cursor: cursorAgent.path ? cursorAgent : find("cursor-agent", []),
  };
}

// The tools, in report order. `env` lists the overrides the code already
// honours; `on` the platforms the tool is used on (absent = both). The agents
// resolve through resolveAgentBinariesWith instead of the generic scan.
const TOOLS = [
  { name: "zsh", env: ["REPORT_VIEWER_ZSH"] },
  { name: "git" },
  { name: "gh", env: ["REPORT_VIEWER_PR_REVIEWS_GH"] },
  { name: "ps" },
  { name: "pkill" },
  { name: "lsof" },
  { name: "sqlite3" },
  { name: "osascript", on: ["darwin"] },
  { name: "open", on: ["darwin"] },
  { name: "xdg-open", on: ["linux"] },
  { name: "lsappinfo", on: ["darwin"] },
  { name: "security", on: ["darwin"] },
  { name: "caffeinate", on: ["darwin"] },
  { name: "systemd-inhibit", on: ["linux"] },
  { name: "notify-send", on: ["linux"] },
  { name: "terminal-notifier", on: ["darwin"], env: ["REPORT_VIEWER_NOTIF_OS_BIN"] },
  { name: "launchctl", on: ["darwin"] },
  { name: "systemctl", on: ["linux"] },
  { name: "codex", agent: "codex" },
  { name: "claude", agent: "claude" },
  { name: "cursor-agent", agent: "cursor" },
  { name: "cswap", env: ["REPORT_VIEWER_CSWAP_PATH"] },
  { name: "python3" },
];
export const CAPABILITY_TOOLS = Object.freeze(TOOLS.map((tool) => tool.name));

// Apps the integrations open or read (`app:<Name>`).
export const CAPABILITY_APPS = Object.freeze(["Google Chrome", "Slack", "Notion", "Linear", "WhatsApp", "WeChat", "Cursor"]);

// Each facility's tools, best first, per platform. linux has no keychain tool
// in the list, so it reports none.
const FACILITIES = {
  notifier: { darwin: ["terminal-notifier", "osascript"], linux: ["notify-send"] },
  opener: { darwin: ["open"], linux: ["xdg-open"] },
  sleepInhibitor: { darwin: ["caffeinate"], linux: ["systemd-inhibit"] },
  keychain: { darwin: ["security"], linux: [] },
  supervisor: { darwin: ["launchctl"], linux: ["systemctl"] },
};

// Where install hints point (doctor): brew and apt package names.
export const INSTALL_HINTS = Object.freeze({
  zsh: { brew: "zsh", apt: "zsh" },
  git: { brew: "git", apt: "git" },
  gh: { brew: "gh", apt: "gh" },
  lsof: { apt: "lsof" },
  sqlite3: { brew: "sqlite", apt: "sqlite3" },
  "xdg-open": { apt: "xdg-utils" },
  "notify-send": { apt: "libnotify-bin" },
  "terminal-notifier": { brew: "terminal-notifier" },
  python3: { brew: "python", apt: "python3" },
});

// Whether one of a tool's env overrides is set (locateExecutable's rule: ""
// counts as unset).
function envOverride(env, keys = []) {
  return keys.some((key) => typeof env[key] === "string" && env[key] !== "");
}

// Dirs every tool may live in beyond PATH (the agents use agentSearchDirs).
function knownToolDirs(home) {
  return [
    "/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), path.join(home, ".claude", "local"),
    "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ];
}

const REFINE_TIMEOUT_MS = 2000;
const REFINE_NOTE = "found via your login shell; restart with that PATH to enable";

export function createCapabilities({
  env = rawEnv(),
  platform = process.platform,
  fs = fsSync,
  homedir = os.homedir,
  execFile = nodeExecFile,
  liveInstance = false,
  pathValue = env.PATH || "",
  isExecutable = statExecutable(fs),
  // The env the refine pass's login shell gets: config.js passes
  // childEnv({}, {purpose: "tool"}) (config/child-env.js), so no credential,
  // app knob (PORT included) or REPORT_VIEWER_*/SCRIPTORIUM_* name reaches the
  // user's login files.
  shellEnv = env,
} = {}) {
  const home = homedir();
  const pathDirs = String(pathValue || "").split(path.delimiter);
  const knownDirs = knownToolDirs(home);
  const agents = resolveAgentBinariesWith({ env, liveInstance, home, pathDirs, isExecutable });

  // Only the tools this platform uses; caps.tool() answers the others as
  // missing with a "not used on" reason.
  const usedTools = TOOLS.filter((tool) => !tool.on || tool.on.includes(platform));
  const tools = {};
  for (const tool of usedTools) {
    let found;
    if (tool.agent) {
      found = agents[tool.agent];
    } else if (tool.name === "zsh" && platform === "darwin" && !envOverride(env, tool.env) && isExecutable("/bin/zsh")) {
      // The system zsh, even when a Homebrew zsh comes first on PATH: it is the
      // one Terminal and the app's login shells use. Only its env override
      // (REPORT_VIEWER_ZSH, which a probe aims at a missing file) comes first.
      found = { path: "/bin/zsh", source: "known", key: null };
    } else {
      found = locateExecutable(tool.name, { env, envKeys: tool.env || [], pathDirs, knownDirs, isExecutable });
    }
    const reason = found.source === "env" ? `env ${found.key}`
      : found.source === "path" ? "on PATH"
        : found.source === "known" ? "known install dir"
          : "not found on PATH or in the known install dirs";
    tools[tool.name] = { path: found.path, source: found.source, reason };
  }

  const appDirs = ["/Applications", path.join(home, "Applications"), "/System/Applications"];
  const apps = {};
  for (const name of CAPABILITY_APPS) {
    let found = "";
    for (const dir of appDirs) {
      const candidate = path.join(dir, `${name}.app`);
      try {
        if (fs.statSync(candidate).isDirectory()) {
          found = candidate;
          break;
        }
      } catch {
        // not here
      }
    }
    apps[name] = found;
  }

  const facilities = {};
  for (const [facility, byPlatform] of Object.entries(FACILITIES)) {
    const via = (byPlatform[platform] || []).find((name) => tools[name]?.path) || null;
    facilities[facility] = { available: Boolean(via), via };
  }

  const frozenTools = Object.freeze(Object.fromEntries(
    Object.entries(tools).map(([name, entry]) => [name, Object.freeze(entry)]),
  ));
  const staticPass = Object.freeze({
    platform,
    tools: frozenTools,
    missing: Object.freeze(Object.keys(frozenTools).filter((name) => !frozenTools[name].path)),
    apps: Object.freeze(apps),
    facilities: Object.freeze(Object.fromEntries(
      Object.entries(facilities).map(([name, entry]) => [name, Object.freeze(entry)]),
    )),
  });


  let refined = {};
  let refineState = "pending";
  let refining = null;

  // One login shell for every missing tool. A tool name is a fixed identifier
  // from TOOLS, so it is safe inside the script. The shell prints name=path for
  // EVERY PATH hit (whence -ap), and the first one that is an executable file
  // outside a generated bin dir counts, as in the static pass: an app
  // terminal's .viewer-bin shim on the inherited PATH must neither count nor
  // hide a real install behind it.
  function refine() {
    if (refining) return refining;
    const { missing } = staticPass;
    // An env override names zsh as given, existing or not.
    const zsh = isExecutable(frozenTools.zsh.path) ? frozenTools.zsh.path : "";
    if (missing.length === 0 || !zsh) {
      refineState = zsh ? "done" : "skipped: no zsh";
      refining = Promise.resolve(refined);
      return refining;
    }
    const script = `for t in ${missing.join(" ")}; do whence -ap -- "$t" 2>/dev/null | while IFS= read -r p; do print -r -- "$t=$p"; done; done; true`;
    // The user's own login shell: an app terminal's ZDOTDIR (a dev server
    // started from one inherits it) is the viewer's, not theirs.
    const childEnv = { ...shellEnv };
    delete childEnv.ZDOTDIR;
    refining = new Promise((resolve) => {
      let child;
      try {
        child = execFile(zsh, ["-lc", script], { timeout: REFINE_TIMEOUT_MS, maxBuffer: 64 * 1024, env: childEnv }, (error, stdout) => {
          const hits = {};
          for (const line of String(stdout || "").split("\n")) {
            const at = line.indexOf("=");
            if (at <= 0) continue;
            const name = line.slice(0, at);
            const found = line.slice(at + 1).trim();
            if (!missing.includes(name) || hits[name] || !path.isAbsolute(found)) continue;
            if (!isExecutable(found) || isGeneratedBinDir(path.dirname(found), isExecutable)) continue;
            hits[name] = { path: found, note: REFINE_NOTE };
          }
          refined = hits;
          refineState = error && error.killed ? "timed out" : "done";
          resolve(refined);
        });
      } catch (error) {
        refineState = `failed: ${error?.message || error}`;
        resolve(refined);
        return;
      }
      child?.stdin?.end?.();
    });
    return refining;
  }

  return {
    static: staticPass,
    tool(name) {
      if (frozenTools[name]) return frozenTools[name];
      const known = TOOLS.some((tool) => tool.name === name);
      return { path: "", source: "missing", reason: known ? `not used on ${platform}` : "unknown tool" };
    },
    has(key) {
      if (typeof key !== "string") return false;
      if (key.startsWith("app:")) return Boolean(staticPass.apps[key.slice(4)]);
      return Boolean(frozenTools[key]?.path);
    },
    refine,
    summary() {
      return {
        platform,
        tools: staticPass.tools,
        apps: staticPass.apps,
        facilities: staticPass.facilities,
        missing: staticPass.missing,
        refined,
        refine: refineState,
      };
    },
  };
}

// The boot line: `[caps] platform=darwin tools=21/22 missing=cswap notifier=terminal-notifier …`.
export function capabilitiesLogLine(caps) {
  const { platform, tools, facilities, missing } = caps.static;
  const total = Object.keys(tools).length;
  const facilityText = Object.entries(facilities).map(([name, entry]) => `${name}=${entry.via || "none"}`).join(" ");
  return `[caps] platform=${platform} tools=${total - missing.length}/${total} missing=${missing.join(",") || "none"} ${facilityText}`;
}

// The refine pass's line, only when the login shell found something.
export function capabilitiesRefinedLogLine(caps) {
  const hits = Object.entries(caps.summary().refined);
  if (hits.length === 0) return "";
  return `[caps] refined (login shell; restart with that PATH to enable): ${hits.map(([name, hit]) => `${name}=${hit.path}`).join(" ")}`;
}
