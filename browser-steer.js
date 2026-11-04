// @ts-check
// browser-steer.js — ONE macOS AppleScript tab-steerer for both /api/gmail/open
// and /api/notifications/open. Folds the two near-identical GMAIL_STEER_SCRIPT /
// REPORTVIEWER_STEER_SCRIPT into one argv-driven script (match by `p:`-prefix =
// `starts with` or `c:`-prefix = `contains`; navigate the matched tab only when
// the navigate flag is "1"), and wraps the default-browser resolve + dry-run +
// osascript dispatch in steerBrowserTab. Each route keeps its own not-found
// fallback policy.
import { execFile as childExecFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { readRow } from "./config/env.js";

// Chrome-family bundle ids share the same AppleScript dictionary (windows, tabs,
// `URL of tab`, `active tab index`). Arc/Safari are deliberately excluded —
// different/absent dictionaries — so they fall through to the caller's fallback.
const CHROME_FAMILY_BUNDLE_IDS = new Set([
  "com.google.chrome",
  "com.google.chrome.canary",
  "com.google.chrome.beta",
  "com.google.chrome.dev",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.microsoft.edgemac",
  "com.vivaldi.vivaldi",
  "org.chromium.chromium",
]);

// Resolve (and cache) the default https handler's bundle id from LaunchServices.
// REPORT_VIEWER_STEER_BUNDLE_ID forces a value (probe seam) so a test is not at
// the mercy of the machine's real default browser.
let _defaultBrowserBundleId; // undefined = unresolved; null = none/failed
function resolveDefaultBrowserBundleId(cb) {
  const forced = readRow("notifications.steerBundleId");
  if (forced) {
    cb(forced.toLowerCase());
    return;
  }
  if (_defaultBrowserBundleId !== undefined) {
    cb(_defaultBrowserBundleId);
    return;
  }
  const plist = path.join(
    os.homedir(),
    "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist",
  );
  childExecFile("plutil", ["-convert", "json", "-o", "-", plist], (err, stdout) => {
    let id = null;
    if (!err) {
      try {
        const data = JSON.parse(stdout);
        const handler = (data.LSHandlers || []).find((h) => h.LSHandlerURLScheme === "https");
        const raw = handler && handler.LSHandlerRoleAll;
        if (typeof raw === "string" && raw) id = raw.toLowerCase();
      } catch {
        /* leave null */
      }
    }
    _defaultBrowserBundleId = id;
    cb(id);
  });
}

// One AppleScript for both surfaces. argv: bundleId, targetURL, navigateFlag
// ("0"/"1"), then one or more matchers, each `p:<value>` (URL starts with) or
// `c:<value>` (URL contains). Loads the Chromium dictionary at COMPILE time via
// `using terms from application "Google Chrome"` while dispatching to the real
// default browser at RUN time via `tell application id bundleId`. Nothing is
// interpolated — every value arrives as argv.
const CHROME_STEER_SCRIPT = `on run argv
  set bundleId to item 1 of argv
  set targetURL to item 2 of argv
  set navigateFlag to item 3 of argv
  set matchers to items 4 thru -1 of argv
  using terms from application "Google Chrome"
    tell application id bundleId
      set didFind to false
      repeat with w in windows
        set tabIndex to 0
        repeat with t in tabs of w
          set tabIndex to tabIndex + 1
          set u to (URL of t)
          set matched to false
          repeat with mm in matchers
            -- Local is matchKind, never kind: inside a tell-application block
            -- kind is a reserved object property, so a bare "set kind to ..."
            -- becomes a property write and fails at RUN time (-10006 Can't set
            -- kind), silently breaking every steer. The dry-run probe seam never
            -- executes this AppleScript, so it slipped the gate once; the pure
            -- reserved-name guard in probe-browser-steer now pins it.
            set matchKind to character 1 of mm
            set val to text 3 thru -1 of mm
            if matchKind is "p" then
              if u starts with val then set matched to true
            else
              if u contains val then set matched to true
            end if
          end repeat
          if matched then
            if navigateFlag is "1" then set URL of t to targetURL
            set active tab index of w to tabIndex
            set didFind to true
            exit repeat
          end if
        end repeat
        if didFind then
          set index of w to 1
          exit repeat
        end if
      end repeat
      if not didFind then
        if (count of windows) is 0 then
          make new window
        end if
        tell front window to make new tab with properties {URL:targetURL}
        set index of front window to 1
      end if
      activate
    end tell
  end using terms from
end run`;

// The dry-run seams a route names as `dryRunEnv`, by their config/schema.js rows.
const DRY_RUN_ROWS = new Map([
  ["REPORT_VIEWER_NOTIF_OPEN_DRYRUN", "notifications.openDryRun"],
  ["REPORT_VIEWER_GMAIL_OPEN_DRYRUN", "google.gmail.openDryRun"],
]);

// steerBrowserTab({ url, match, navigate, dryRunEnv, execFile }, cb) →
//   cb({ ok, dryRun, method, bundleId, chromeFamily, error })
// `match` is [{ kind: "prefix" | "contains", value }]. `chromeFamily:false`
// tells the caller the default browser can't be steered (choose its fallback);
// a dryRunEnv seam that is on short-circuits before osascript.
function steerBrowserTab({ url, match, navigate, dryRunEnv, execFile = childExecFile }, cb) {
  resolveDefaultBrowserBundleId((bundleId) => {
    if (!bundleId || !CHROME_FAMILY_BUNDLE_IDS.has(bundleId)) {
      cb({ ok: false, chromeFamily: false, bundleId: bundleId || null, error: "Default browser is not Chrome-family." });
      return;
    }
    const dryRunRow = DRY_RUN_ROWS.get(dryRunEnv);
    if (dryRunRow && readRow(dryRunRow)) {
      cb({ ok: true, dryRun: true, method: "steer", bundleId, chromeFamily: true });
      return;
    }
    const matchers = (match || []).map((m) => `${m.kind === "prefix" ? "p" : "c"}:${m.value}`);
    execFile(
      "osascript",
      ["-e", CHROME_STEER_SCRIPT, bundleId, url, navigate ? "1" : "0", ...matchers],
      (error, _out, stderr) => {
        if (error) {
          // -1743 = Automation permission not granted yet.
          cb({
            ok: false,
            chromeFamily: true,
            method: "steer",
            bundleId,
            error: (stderr || "").trim() || "Couldn't steer the browser tab.",
          });
          return;
        }
        cb({ ok: true, method: "steer", bundleId, chromeFamily: true });
      },
    );
  });
}

export { CHROME_STEER_SCRIPT, steerBrowserTab };
