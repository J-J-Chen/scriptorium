// The Linux half of the platform adapter (platform.js, phase 3 increment 3.2),
// also the best-effort answer for any other platform. Open files and cwds come
// from /proc (no lsof by default), URLs open with xdg-open, notifications go
// through notify-send (no click-through, so always `degraded`), and sleep is
// held by systemd-inhibit around a `tail --pid` that ends with the server.
// There is no browser tab steer.
//
// notify and removeNotification run notification-os.js's env seams first
// (REPORT_VIEWER_NOTIF_OS=0, _OS_LOG, _OS_FORCE), so an isolated probe server
// never fires a real notify-send. That module's imports are builtins only, and
// it reads its env at import: safe, since platform*.js are imported only by
// modules server.js evaluates after config.js has loaded the env files.
import path from "node:path";
import { osFireSeam, osRemoveSeam } from "./notification-os.js";

const NOTIFY_TIMEOUT_MS = 5000;

export function createLinuxPlatform(core, { subreapers = null } = {}) {
  const { fs, procRoot } = core;
  const procPath = (...parts) => path.join(procRoot, ...parts.map(String));

  function openFilesSync(pid) {
    const fdDir = procPath(pid, "fd");
    const names = [];
    for (const fd of fs.readdirSync(fdDir)) {
      try {
        names.push(fs.readlinkSync(path.join(fdDir, fd)));
      } catch {
        // closed between the list and the read
      }
    }
    return names;
  }
  // /proc reads answer at once: only an already-aborted signal is honoured
  // (a timeout has nothing to cut).
  async function openFiles(pid, { signal } = {}) {
    signal?.throwIfAborted();
    return openFilesSync(pid);
  }
  function cwdSync(pid) {
    try {
      return fs.readlinkSync(procPath(pid, "cwd"));
    } catch {
      return null;
    }
  }
  async function cwd(pid) {
    return cwdSync(pid);
  }

  // The pids above this process that are a systemd manager (a user's
  // `systemd --user` is a child subreaper): an orphan of ours is reparented
  // there, not to 1. Read once.
  let reapers = null;
  function findSubreapers() {
    if (reapers) return reapers;
    reapers = new Set(subreapers || []);
    if (subreapers) return reapers;
    let pid = core.selfPid;
    for (let hops = 0; hops < 64 && pid > 1; hops += 1) {
      let stat;
      try {
        stat = fs.readFileSync(procPath(pid, "stat"), "utf8");
      } catch {
        break;
      }
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[1]);
      if (!Number.isInteger(ppid) || ppid <= 1) break;
      try {
        if (fs.readFileSync(procPath(ppid, "comm"), "utf8").trim() === "systemd") reapers.add(ppid);
      } catch {
        // gone
      }
      pid = ppid;
    }
    return reapers;
  }

  // `timeoutMs` is the caller's (0: none, as /api/linear/open's open had).
  // `killed`: its timeout (or a signal) ended xdg-open before it answered, so
  // the handoff may still land (the notion plugin answers that as pending).
  function openUrl(url, { timeoutMs = 5000 } = {}) {
    if (core.has("xdg-open") === false) return Promise.resolve({ ok: false, reason: "unavailable" });
    return new Promise((resolve) => {
      core.exec("xdg-open", [String(url)], { timeout: timeoutMs }, (error) =>
        resolve(error
          ? { ok: false, error: error.message, ...(error.killed || error.signal ? { killed: true } : {}) }
          : { ok: true }));
    });
  }
  // App bundles are a macOS notion: caps knows none here, so an app deep link
  // is app-missing at once.
  function openApp(url, { app = "", timeoutMs } = {}) {
    if (app && core.has(`app:${app}`) !== true) return Promise.resolve({ ok: false, reason: "app-missing" });
    return openUrl(url, { timeoutMs });
  }

  // No click-through (the deep link is dropped), hence degraded:true on success.
  function notify(notification = {}) {
    const seamed = osFireSeam(notification);
    if (seamed) return Promise.resolve(seamed);
    const { title, body = "" } = notification;
    if (core.has("notify-send") === false) {
      return Promise.resolve({ ok: false, method: "none", degraded: false, reason: "unavailable" });
    }
    return new Promise((resolve) => {
      core.exec("notify-send", ["--app-name=scriptorium", "--", String(title), String(body)], { timeout: NOTIFY_TIMEOUT_MS }, (error) => {
        if (error?.code === "ENOENT") resolve({ ok: false, method: "none", degraded: false, reason: "unavailable" });
        else if (error) resolve({ ok: false, method: "notify-send", degraded: true, error: error.message });
        else resolve({ ok: true, method: "notify-send", degraded: true });
      });
    });
  }
  // notify-send cannot withdraw a notification.
  function removeNotification(target = {}) {
    const seamed = osRemoveSeam(target);
    if (seamed) return Promise.resolve(seamed);
    const method = core.has("notify-send") === false ? "none" : "notify-send";
    return Promise.resolve({ ok: true, method, removed: false });
  }

  // "display" also blocks the session's idle action (screen blank and lock),
  // "ac" only suspend. The inhibitor lives as long as its command: a tail that
  // ends when `pid` exits, like caffeinate -w.
  function inhibitSleep({ mode = "ac", pid = process.pid } = {}) {
    const what = mode === "display" ? "idle:sleep" : "sleep";
    return core.spawn(
      "systemd-inhibit",
      [`--what=${what}`, "--who=scriptorium", "--why=AI agents are working", "--mode=block", "tail", `--pid=${pid}`, "-f", "/dev/null"],
      { stdio: "ignore" },
    );
  }

  return {
    openFilesSync,
    openFiles,
    cwdSync,
    cwd,
    subreapers: findSubreapers,
    openUrl,
    openApp,
    notify,
    removeNotification,
    inhibitSleep,
    steerBrowserTab: null,
    fallbackLocale: () => "C.UTF-8",
  };
}
