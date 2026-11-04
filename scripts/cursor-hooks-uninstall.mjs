// `npm run agents:uninstall-hooks`: takes report-viewer's Cursor CLI hooks back
// out of the user's Cursor hooks file (phase 0 increment 0.8). It removes ONLY
// the entries whose command carries one of our markers (rv-cursor-stop,
// rv-cursor-submit, cursor-session-start), keeps every other entry, writes
// through a temp file + rename, and is idempotent: a second run removes 0 and
// writes nothing. A missing file is left missing; a malformed one is refused
// untouched (exit 1).
//
// The file: `--path <file>` if given, else the one the server merges into
// (REPORT_VIEWER_CURSOR_HOOKS_PATH, SCRIPTORIUM_ spelling too, else
// ~/.cursor/hooks.json). The server merges them again on its next boot while
// REPORT_VIEWER_CURSOR_HOOKS=1, so unset that first (the launchd plist line).
// Run with node, no server needed; probe-cursor-hooks drives it on a temp HOME.

import { cursorUserHooksPath, uninstallCursorUserHooks } from "../cursor-hooks.js";

function usage(message) {
  if (message) console.error(`cursor-hooks-uninstall: ${message}`);
  console.error("usage: node scripts/cursor-hooks-uninstall.mjs [--path <hooks.json>]");
  process.exit(2);
}

const args = process.argv.slice(2);
let explicitPath = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--path") {
    explicitPath = args[i + 1] || usage("--path needs a file");
    i += 1;
  } else if (args[i] === "-h" || args[i] === "--help") {
    usage();
  } else {
    usage(`unknown argument ${args[i]}`);
  }
}

// cursor-hooks.js is import-free of config.js (no .env.local bootstrap here), so
// fold the two names read below the way config.js would: the canonical wins.
const env = { ...process.env };
for (const name of ["CURSOR_HOOKS", "CURSOR_HOOKS_PATH"]) {
  if (env[`SCRIPTORIUM_${name}`] != null) env[`REPORT_VIEWER_${name}`] = env[`SCRIPTORIUM_${name}`];
}
const target = explicitPath || cursorUserHooksPath(env);
const result = uninstallCursorUserHooks(target, { logger: console });
if (result.ok && result.removed > 0 && env.REPORT_VIEWER_CURSOR_HOOKS === "1") {
  console.log("[cursor-hooks] CURSOR_HOOKS=1 is set in this shell: a server booted with it merges them again");
}
process.exitCode = result.ok ? 0 : 1;
