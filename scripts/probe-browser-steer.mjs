// Probe for browser-steer.js + the /api/gmail/open and /api/notifications/open
// routes. The ONLY pin for /api/notifications/open (no notification probe
// reaches it: bootNotifServer runs REPORT_VIEWER_NOTIF_OS=0 so the OS-click curl
// never fires). Isolated server, both DRYRUN seams on, and
// REPORT_VIEWER_STEER_BUNDLE_ID forces a Chrome-family default so the dry-run is
// deterministic regardless of the machine's real browser. macOS-only feature
// (the routes require darwin); this probe runs there.
import { bootProbeServer, check, finish, requireNeeds } from "./probe-lib.mjs";
import { CHROME_STEER_SCRIPT } from "../browser-steer.js";

requireNeeds(["macos"]);

// Pure: the ONE script carries both match branches and guards the navigate write.
check("CHROME_STEER_SCRIPT has the prefix (starts with) branch", CHROME_STEER_SCRIPT.includes("starts with val"));
check("CHROME_STEER_SCRIPT has the contains branch", CHROME_STEER_SCRIPT.includes("u contains val"));
check(
  "CHROME_STEER_SCRIPT navigates only when the flag is set",
  CHROME_STEER_SCRIPT.includes('if navigateFlag is "1" then set URL of t to targetURL'),
);

// Runtime guard the DRY-RUN seams can't provide: this AppleScript only errors
// when actually executed against a Chrome-family app's terminology, and the
// probe deliberately never runs osascript (that would drive the user's live
// browser). A matcher local named `kind` once shipped and silently broke every
// steer with "-10006 Can't set kind" — inside a `tell application` block `kind`
// (and the other Standard-Suite properties below) is an object property, so
// `set kind to …` is a property write, not a local assignment. Pin that a bare
// `set <local> to …` never reuses a reserved property name (AppleScript is
// case-insensitive, so compare lowercased). `set <prop> of <obj> to …` writes
// are legitimate and are not matched here.
const RESERVED_APPLESCRIPT_PROPS = new Set([
  "kind", "name", "id", "index", "class", "count", "length", "result",
  "version", "text", "item", "character", "value", "title", "bounds",
  "visible", "frontmost", "url", "contents", "properties", "container",
  "position", "size", "selection", "window", "document", "application",
]);
const bareSetLocals = [
  ...CHROME_STEER_SCRIPT.matchAll(/^\s*set\s+([A-Za-z_][A-Za-z0-9_]*)\s+to\b/gm),
].map((m) => m[1]);
const collidingLocals = bareSetLocals.filter((n) => RESERVED_APPLESCRIPT_PROPS.has(n.toLowerCase()));
check(
  "CHROME_STEER_SCRIPT never assigns a bare local named after a reserved AppleScript property",
  collidingLocals.length === 0,
  `colliding locals: ${collidingLocals.join(", ") || "(none)"}`,
);

const post = async (port, route, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
};

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_GMAIL_OPEN_DRYRUN: "1",
    REPORT_VIEWER_NOTIF_OPEN_DRYRUN: "1",
    REPORT_VIEWER_STEER_BUNDLE_ID: "com.google.chrome",
  },
});
try {
  const { port } = harness;

  const gBad = await post(port, "/api/gmail/open", { url: "https://evil.example/" });
  check("gmail/open rejects a non-mail.google.com URL (400)", gBad.status === 400 && gBad.json?.ok === false);
  const gUrl = "https://mail.google.com/mail/u/0/#inbox/abc";
  const gOk = await post(port, "/api/gmail/open", { url: gUrl });
  check(
    "gmail/open dry-runs a valid URL with its {ok,dryRun,bundleId,url} shape",
    gOk.json?.ok === true &&
      gOk.json?.dryRun === true &&
      gOk.json?.bundleId === "com.google.chrome" &&
      gOk.json?.url === gUrl &&
      gOk.json?.method === undefined,
    JSON.stringify(gOk.json),
  );

  const nBad = await post(port, "/api/notifications/open", { target: "https://evil.example/" });
  check(
    "notifications/open rejects a foreign target (400, envelope invalid_target)",
    nBad.status === 400 && /local dashboard URL/.test(nBad.json?.error || "") && nBad.json?.ok === false
      && nBad.json?.code === "invalid_target",
    JSON.stringify(nBad.json),
  );
  const deepLink = `http://localhost:${port}/#open=agent:abc`;
  const nOk = await post(port, "/api/notifications/open", { target: deepLink });
  check(
    "notifications/open dry-runs the loopback deep link with its {ok,dryRun,method,bundleId,target} shape",
    nOk.json?.ok === true &&
      nOk.json?.dryRun === true &&
      nOk.json?.method === "steer" &&
      nOk.json?.bundleId === "com.google.chrome" &&
      nOk.json?.target === deepLink,
    JSON.stringify(nOk.json),
  );
} finally {
  await harness.shutdown();
}

finish("browser-steer");
