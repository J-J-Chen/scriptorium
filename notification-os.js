// @ts-check
// Server-native OS notifications for the unified notification core.
//
// The notification store fires exactly ONE native macOS notification per alert
// (singular by construction — no browser election, works with every tab
// closed). This module is the only place that talks to the macOS notifiers.
// It prefers `terminal-notifier` (clickable -> focuses the dashboard at a deep
// link) and degrades to `osascript display notification` (no click) when it's
// absent, reporting `degraded:true` so the store can raise a one-time "install
// terminal-notifier" system notice (fail-loud).
//
// The platform adapter (platform.js) wraps this module on macOS; its Linux half
// (platform-linux.js, notify-send) runs the same env seams first through
// osFireSeam/osRemoveSeam below.
//
// Env seams, read once at import through their config/schema.js rows (readRow:
// the server's resolved config, or the process env when a probe imports this
// module alone):
//   REPORT_VIEWER_NOTIF_OS=0          disable the native fire (still records to
//                                     the mock log if one is configured)
//   REPORT_VIEWER_NOTIF_OS_LOG=<path> append every fire as one JSON line — the
//                                     test seam probes assert against
//   REPORT_VIEWER_NOTIF_OS_BIN=<bin>  override the terminal-notifier binary
//   REPORT_VIEWER_NOTIF_OS_SOUND=<n>  notification sound name (default "Glass";
//                                     "" = silent). A macOS system sound name
//                                     (/System/Library/Sounds, ~/Library/Sounds)
//                                     or "default" for the user's default alert.
//   REPORT_VIEWER_BASE_URL=<url>      base for the click deep link (unset:
//                                     http://localhost:<PORT>)
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import { readRow } from "./config/env.js";
import { shellQuote } from "./src/server/core/shell.js";

const OS_ENABLED = readRow("notifications.os.enabled");
const OS_LOG = readRow("notifications.os.log");
// Sound is shared by both backends: terminal-notifier `-sound NAME` and
// osascript `sound name "NAME"` both accept macOS system sound names. An
// explicit empty value silences it (the row's emptyMeans "value"); unset falls
// back to a gentle default.
const OS_SOUND = readRow("notifications.os.sound");

// Resolve terminal-notifier by ABSOLUTE path. The launchd-managed server runs
// with a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin — no Homebrew), so a bare
// "terminal-notifier" ENOENTs and we'd wrongly fall back to osascript (whose
// notifications open Script Editor on click). An env override wins.
function resolveTerminalNotifier() {
  const override = readRow("notifications.os.bin");
  if (override) return override;
  for (const p of ["/opt/homebrew/bin/terminal-notifier", "/usr/local/bin/terminal-notifier"]) {
    try {
      if (fsSync.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return "terminal-notifier"; // last resort: PATH lookup
}
// Test seam: force a fire OUTCOME without spawning anything — "fail" returns the
// permission-denied shape ({ok:false}, no reason), "degraded" the osascript
// fallback shape. Lets a probe exercise the watchdog's os-failure escalation
// deterministically and prove it does NOT self-re-fire. Default "off": a real fire.
const OS_FORCE = readRow("notifications.os.force");
const TN_BIN = resolveTerminalNotifier();
const BASE_URL = (readRow("server.baseUrl") || `http://localhost:${readRow("server.port")}`).replace(/\/$/, "");

// null = unknown (probe on first fire); false = known absent (skip straight to
// osascript so we don't ENOENT-spawn every time).
let terminalNotifierAvailable = null;

function run(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 8000 }, (error, _stdout, stderr) => {
      if (error) {
        if (stderr && !error.stderr) error.stderr = stderr;
        reject(error);
      } else resolve();
    });
  });
}

// User-visible / card-raw reason. Never the execFile "Command failed: <argv>"
// reconstruction — that string is unique per Slack title and used to resurrect
// a dismissed os-fire-failed card on every later miss.
function describeExecError(error) {
  if (!error) return "native notification could not be delivered";
  if (error.killed || error.signal === "SIGTERM") return "timed out";
  const stderr = String(error.stderr || "").trim();
  if (stderr) return stderr.split("\n").filter(Boolean).at(-1).slice(0, 400);
  if (error.code === "ENOENT") return "binary not found";
  if (typeof error.code === "number") return `exited ${error.code}`;
  return "native notification could not be delivered";
}

// Values starting with `@` or `-` are ambiguous to some notifier parsers
// (`@file` = read from disk). Use the `=` form so a Slack "@name · thread"
// title cannot be mistaken for a path.
function tnArg(flag, value) {
  const s = String(value);
  if (s.startsWith("@") || s.startsWith("-")) return [`${flag}=${s}`];
  return [flag, s];
}

function clickUrl({ deepLink, id }) {
  if (deepLink && /^https?:/i.test(deepLink)) return deepLink;
  const frag = deepLink || (id ? `#open=${encodeURIComponent(id)}` : "");
  return `${BASE_URL}/${frag.startsWith("#") || frag === "" ? frag : `#${frag}`}`;
}

// shellQuote (src/server/core/shell.js) single-quotes a value for safe
// embedding in the terminal-notifier -execute shell command (the only place we
// hand a string to a shell).

// What a notification CLICK should do. terminal-notifier runs these on click:
//   • EXTERNAL http(s) target (for example, a Linear issue) -> open it directly.
//     Slack alerts carry an internal #open target so they focus Messages.
//   • INTERNAL dashboard target -> ping the loopback steer endpoint, which
//     focuses the EXISTING report-viewer tab and routes it to the deep link.
//     `-open` can't do that: macOS `open` always spawns a NEW tab for a changed
//     #hash, so every agent-completion click used to pile up duplicate tabs.
//     The ping carries the API token header from the header file (server.js
//     sets its path once, api-token.js): `-H @<file>`, so the token is never in
//     the command, and the file is read at click time, so a notification posted
//     before a restart still sends the current token. No readable file (or none
//     set): `-H @/dev/null`, no header.
let clickTokenHeaderFile = "";
export function setClickTokenHeaderFile(file) {
  clickTokenHeaderFile = typeof file === "string" ? file : "";
}

export function clickArgs({ deepLink, id }) {
  const url = clickUrl({ deepLink, id });
  if (!url.startsWith(BASE_URL)) return ["-open", url];
  const auth = clickTokenHeaderFile
    ? `h=${shellQuote(clickTokenHeaderFile)}; [ -r "$h" ] || h=/dev/null; `
    : "h=/dev/null; ";
  const cmd =
    `${auth}curl -fsS -m 5 -X POST -H "@$h" -H 'content-type: application/json' ` +
    `--data ${shellQuote(JSON.stringify({ target: url }))} ` +
    `${shellQuote(`${BASE_URL}/api/notifications/open`)} >/dev/null 2>&1`;
  return ["-execute", cmd];
}

// AppleScript string literal escape for the osascript fallback (no shell — args
// are passed through execFile — but the string is embedded in AppleScript).
function asEscape(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function fireViaOsascript({ title, body }) {
  const soundClause = OS_SOUND ? ` sound name "${asEscape(OS_SOUND)}"` : "";
  const script = `display notification "${asEscape(body)}" with title "${asEscape(title)}"${soundClause}`;
  await run("osascript", ["-e", script]);
}

// The pre-dispatch seams every OS notifier runs before it spawns (this
// module's fire below on macOS, notify-send on Linux), in order: no title
// answers no-title; REPORT_VIEWER_NOTIF_OS_LOG gets the fire as one JSON line;
// REPORT_VIEWER_NOTIF_OS_FORCE answers its forced outcome; and
// REPORT_VIEWER_NOTIF_OS=0 answers disabled-logged. Returns that answer, or null
// when the caller goes on to fire. Synchronous.
export function osFireSeam({ title, body = "", deepLink = "", id = "" }) {
  if (!title) return { ok: false, reason: "no-title" };

  if (OS_LOG) {
    try {
      fsSync.appendFileSync(
        OS_LOG,
        `${JSON.stringify({ at: Date.now(), title, body, deepLink, id, sound: OS_SOUND })}\n`,
      );
    } catch {
      /* the mock log is best-effort */
    }
  }

  if (OS_FORCE === "fail") return { ok: false, method: "forced", degraded: false, error: "forced failure" };
  if (OS_FORCE === "degraded") return { ok: true, method: "forced", degraded: true };

  if (!OS_ENABLED) return { ok: true, method: "disabled-logged", degraded: false };
  return null;
}

// The removal twin: no id answers no-id; REPORT_VIEWER_NOTIF_OS=0 answers
// disabled. Returns that answer, or null when the caller goes on to remove.
export function osRemoveSeam({ id = "" } = {}) {
  if (!id) return { ok: false, reason: "no-id" };
  if (!OS_ENABLED) return { ok: true, method: "disabled", removed: false };
  return null;
}

// Fire one native OS notification. Always resolves (never throws) — a failed
// fire is a reported condition, not an exception that could break the caller's
// alert loop. Returns { ok, method, degraded, error? }.
export async function fireOsNotification({ title, body = "", deepLink = "", id = "" }) {
  const seamed = osFireSeam({ title, body, deepLink, id });
  if (seamed) return seamed;

  // Known-absent terminal-notifier -> straight to the degraded osascript path.
  if (terminalNotifierAvailable === false) {
    try {
      await fireViaOsascript({ title, body });
      return { ok: true, method: "osascript", degraded: true };
    } catch (error) {
      return { ok: false, method: "osascript", degraded: true, error: describeExecError(error) };
    }
  }

  try {
    await run(TN_BIN, [
      ...tnArg("-title", title),
      ...tnArg("-message", body || " "),
      ...(id ? tnArg("-group", id) : []),
      ...clickArgs({ deepLink, id }),
      ...(OS_SOUND ? tnArg("-sound", OS_SOUND) : []),
    ]);
    terminalNotifierAvailable = true;
    return { ok: true, method: "terminal-notifier", degraded: false };
  } catch (error) {
    // ENOENT (binary missing) -> remember and degrade. Any other failure
    // (e.g. the sender lacks macOS notification permission) is surfaced too.
    if (error.code === "ENOENT") {
      terminalNotifierAvailable = false;
      try {
        await fireViaOsascript({ title, body });
        return { ok: true, method: "osascript", degraded: true };
      } catch (innerError) {
        return { ok: false, method: "osascript", degraded: true, error: describeExecError(innerError) };
      }
    }
    return { ok: false, method: "terminal-notifier", degraded: false, error: describeExecError(error) };
  }
}

// Recall a terminal-notifier notification by its stable entity group. There is
// no equivalent for the osascript fallback, so removal deliberately never
// falls back. Like fireOsNotification, this is best-effort and never throws.
export async function removeOsNotification({ id = "" } = {}) {
  const seamed = osRemoveSeam({ id });
  if (seamed) return seamed;
  if (terminalNotifierAvailable === false) {
    return { ok: true, method: "terminal-notifier-unavailable", removed: false };
  }

  try {
    await run(TN_BIN, tnArg("-remove", id));
    terminalNotifierAvailable = true;
    return { ok: true, method: "terminal-notifier", removed: true };
  } catch (error) {
    if (error.code === "ENOENT") terminalNotifierAvailable = false;
    return {
      ok: false,
      method: "terminal-notifier",
      removed: false,
      error: error.message,
    };
  }
}
