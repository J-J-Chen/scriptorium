// The macOS half of the platform adapter (platform.js, phase 3 increment 3.2).
// Behaviour here is what the core did before the adapter: lsof for open files
// and cwds, `open` for URLs, caffeinate for sleep, and notification-os.js and
// browser-steer.js wrapped verbatim (terminal-notifier `-group` and its
// `-execute`/`-open` click-through, the degraded osascript path, the Chrome
// tab steer).
import os from "node:os";
import path from "node:path";
import { fireOsNotification, osFireSeam, removeOsNotification } from "./notification-os.js";
import { steerBrowserTab } from "./browser-steer.js";

const LSOF_DEFAULTS = { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 };

// `lsof -F n` output -> the names (the `n` field lines), in order.
export function parseLsofNames(output) {
  const names = [];
  for (const line of String(output || "").split("\n")) {
    if (line.startsWith("n") && line.length > 1) names.push(line.slice(1));
  }
  return names;
}

export function createDarwinPlatform(core, { notifier = null, steer = undefined } = {}) {
  const fire = notifier?.fire ?? fireOsNotification;
  const remove = notifier?.remove ?? removeOsNotification;
  const steerTab = steer === undefined ? steerBrowserTab : steer;

  function openFilesSync(pid) {
    return parseLsofNames(core.execSync("lsof", ["-Fn", "-p", String(pid)], LSOF_DEFAULTS));
  }
  // `opts` are execFile's (4.12: a timeout and an AbortSignal for the
  // agents' timer-driven reads); none by default, as before.
  async function openFiles(pid, opts = {}) {
    const { stdout } = await core.execAsync("lsof", ["-Fn", "-p", String(pid)], { ...LSOF_DEFAULTS, ...opts });
    return parseLsofNames(stdout);
  }
  function cwdSync(pid) {
    try {
      return parseLsofNames(core.execSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], LSOF_DEFAULTS))[0] ?? null;
    } catch {
      return null;
    }
  }
  async function cwd(pid) {
    try {
      const { stdout } = await core.execAsync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], LSOF_DEFAULTS);
      return parseLsofNames(stdout)[0] ?? null;
    } catch {
      return null;
    }
  }

  // `timeoutMs` is the caller's (0: none, as /api/linear/open's open had).
  // `killed`: its timeout (or a signal) ended open before it answered, so
  // the handoff may still land (the notion plugin answers that as pending).
  function openUrl(url, { timeoutMs = 5000 } = {}) {
    if (core.has("open") === false) return Promise.resolve({ ok: false, reason: "unavailable" });
    return new Promise((resolve) => {
      core.exec("open", [String(url)], { timeout: timeoutMs }, (error) =>
        resolve(error
          ? { ok: false, error: error.message, ...(error.killed || error.signal ? { killed: true } : {}) }
          : { ok: true }));
    });
  }
  // <app>.app in the dirs capabilities.js scans, stat'd now: caps are the
  // boot's, so an app installed since would otherwise stay missing until a
  // restart. Three stats, no spawn.
  function appInstalledNow(app) {
    const home = core.env.HOME || os.homedir();
    for (const dir of ["/Applications", path.join(home, "Applications"), "/System/Applications"]) {
      try {
        if (core.fs.statSync(path.join(dir, `${app}.app`)).isDirectory()) return true;
      } catch {
        // not here
      }
    }
    return false;
  }
  // A deep link into a desktop app (`linear://…`): app-missing, with no spawn,
  // when caps found no such app at boot and it is still not installed, instead
  // of an `open` that fails slowly.
  function openApp(url, { app = "", timeoutMs } = {}) {
    if (app && core.has(`app:${app}`) === false && !appInstalledNow(app)) {
      return Promise.resolve({ ok: false, reason: "app-missing" });
    }
    return openUrl(url, { timeoutMs });
  }

  // No notifier facility (caps found neither terminal-notifier nor osascript):
  // the env seams still run first, as inside fireOsNotification (the probe
  // log, a forced outcome, NOTIF_OS=0), and only then is it unavailable.
  function notify(notification = {}) {
    if (core.caps && core.caps.static?.facilities?.notifier?.available === false) {
      return Promise.resolve(osFireSeam(notification)
        ?? { ok: false, method: "none", degraded: false, reason: "unavailable" });
    }
    return fire(notification);
  }
  function removeNotification(target = {}) {
    return remove(target);
  }

  // caffeinate -w <pid> holds the assertion until that pid exits: "display"
  // keeps the screen on too (-d), "ac" only the system (-i).
  function inhibitSleep({ mode = "ac", pid = process.pid } = {}) {
    const args = mode === "display" ? ["-d", "-i", "-w", String(pid)] : ["-i", "-w", String(pid)];
    return core.spawn("caffeinate", args, { stdio: "ignore" });
  }

  return {
    openFilesSync,
    openFiles,
    cwdSync,
    cwd,
    // launchd (pid 1) is the only reaper on macOS.
    subreapers: () => new Set(),
    openUrl,
    openApp,
    notify,
    removeNotification,
    inhibitSleep,
    steerBrowserTab: steerTab
      ? (options, callback) => steerTab({ execFile: core.exec, ...options }, callback)
      : null,
    fallbackLocale: () => "en_US.UTF-8",
  };
}
