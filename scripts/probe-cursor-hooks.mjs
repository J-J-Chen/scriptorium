#!/usr/bin/env node
// probe-cursor-hooks.mjs — PURE probe for cursor-hooks.js's opt-in Cursor user
// hooks merge and its uninstall (phase 0 increment 0.8), against a temp HOME
// (process.env.HOME points there before any call, so even a default
// os.homedir() lands in it). No server boot.
//   - no ~/.cursor: REPORT_VIEWER_CURSOR_HOOKS=1 alone creates nothing (no dir,
//     no file, no log line), and the writer itself never mkdirs;
//   - the rule on a real filesystem (probe-config-env pins the full truth table
//     with `exists` injected);
//   - ~/.cursor without hooks.json: our three entries land, the boot line reads
//     "[cursor-hooks] merged 3 entries into ~/.cursor/hooks.json", and a second
//     pass is "(unchanged)" with no write (same inode and mtime);
//   - an existing file: the merge keeps every user entry and key, replaces only
//     our old entry, through temp + rename (a new inode, no temp left behind);
//     a malformed file is refused untouched;
//   - the uninstall, as a function and as the npm script's CLI
//     (scripts/cursor-hooks-uninstall.mjs, scrubbed env): removes only the
//     entries carrying our markers (any event), drops a list only ours filled,
//     is idempotent (removes 0 and writes nothing), leaves a missing file
//     missing, refuses a malformed one (exit 1), and honors --path;
//   - the real ~/.cursor/hooks.json is unchanged (mtime, size, digest; never
//     printed), ~/.cursor exists exactly when it did, and no temp file of this
//     process sits in it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { check, finish, tmpDir } from "./probe-lib.mjs";

process.env.PROBE_QUIET ??= "1";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const UNINSTALL = path.join(HERE, "cursor-hooks-uninstall.mjs");

// The real ~/.cursor, captured BEFORE HOME moves: compared at the end.
const realHome = os.homedir();
const realCursorDir = path.join(realHome, ".cursor");
const realCursorHooks = path.join(realCursorDir, "hooks.json");
function fingerprint(file) {
  try {
    const stat = fs.statSync(file);
    const digest = stat.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "";
    return `${stat.mtimeMs}:${stat.size}:${digest}`;
  } catch (error) {
    return `absent:${error.code}`;
  }
}
// The dir itself by existence only: Cursor may add its own files meanwhile.
const realBefore = [fs.existsSync(realCursorDir), fingerprint(realCursorHooks)];

const tmp = tmpDir("probe-cursor-hooks");
const home = path.join(tmp, "home");
fs.mkdirSync(home);
process.env.HOME = home;
const {
  cursorUserHooksEnabled,
  installCursorUserHooks,
  uninstallCursorUserHooks,
  viewerCursorHookCommands,
  writeMergedCursorUserHooks,
} = await import("../cursor-hooks.js");

const cursorDir = path.join(home, ".cursor");
const hooksFile = path.join(cursorDir, "hooks.json");
const helpers = {
  sessionHelper: "/fx/bin/agent-session",
  stopHelper: "/fx/bin/rv-cursor-stop",
  submitHelper: "/fx/bin/rv-cursor-submit",
};
const commands = viewerCursorHookCommands(helpers);
const on = { REPORT_VIEWER_CURSOR_HOOKS: "1" };
const logs = [];
const logger = {
  log: (line) => logs.push(String(line)),
  warn: (...parts) => logs.push(`WARN ${parts.join(" ")}`),
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const commandsOf = (list) => (Array.isArray(list) ? list.map((entry) => entry.command) : []);
const ours = (list, marker) => commandsOf(list).filter((command) => String(command).includes(marker));
const statOf = (file) => {
  const stat = fs.statSync(file);
  return { ino: stat.ino, mtimeMs: stat.mtimeMs };
};
const tempLeftovers = (dir) => fs.readdirSync(dir).filter((name) => name.includes(".tmp."));
const install = (env = on) => installCursorUserHooks({ ...helpers, env, home, logger });

// --- no ~/.cursor: the flag alone creates nothing ------------------------------
logs.length = 0;
check("no ~/.cursor: =1 is off (never created)", cursorUserHooksEnabled(on, { home }) === false);
const skipped = install();
check(
  "no ~/.cursor: the install skips, writes nothing and logs nothing",
  skipped.ok === true && skipped.skipped === true && fs.readdirSync(home).length === 0 && logs.length === 0,
  JSON.stringify({ skipped, entries: fs.readdirSync(home), logs }),
);
const defaultHome = installCursorUserHooks({ ...helpers, env: on, logger });
check(
  "no ~/.cursor: the default os.homedir() (the temp HOME) skips too",
  defaultHome.skipped === true && fs.readdirSync(home).length === 0,
);
const forced = writeMergedCursorUserHooks(hooksFile, commands, { logger, home });
check(
  "the writer never mkdirs: a missing parent is a write-error and ~/.cursor stays absent",
  forced.ok === false && forced.reason === "write-error" && !fs.existsSync(cursorDir),
  JSON.stringify(forced),
);

// --- the rule on a real filesystem -----------------------------------------
{
  const elsewhere = path.join(tmp, "elsewhere");
  fs.mkdirSync(elsewhere);
  const explicit = path.join(elsewhere, "hooks.json");
  const enabled = (env) => cursorUserHooksEnabled(env, { home });
  check("rule: {} is off", enabled({}) === false);
  check("rule: _PATH alone is off", enabled({ REPORT_VIEWER_CURSOR_HOOKS_PATH: explicit }) === false);
  check("rule: =1 + _PATH whose parent exists is on (no ~/.cursor needed)",
    enabled({ ...on, REPORT_VIEWER_CURSOR_HOOKS_PATH: explicit }) === true);
  check("rule: =1 + _PATH whose parent is missing is off",
    enabled({ ...on, REPORT_VIEWER_CURSOR_HOOKS_PATH: path.join(tmp, "missing", "hooks.json") }) === false);
  check("rule: an isolated =1 (STATE_DIR or BIN_DIR_OVERRIDE) without _PATH is off",
    enabled({ ...on, REPORT_VIEWER_STATE_DIR: tmp }) === false &&
      enabled({ ...on, REPORT_VIEWER_BIN_DIR_OVERRIDE: tmp }) === false);
  check("rule: =0 is off", enabled({ REPORT_VIEWER_CURSOR_HOOKS: "0", REPORT_VIEWER_CURSOR_HOOKS_PATH: explicit }) === false);
  check("rule: nothing above created a file", fs.readdirSync(elsewhere).length === 0 && !fs.existsSync(cursorDir));
}

// --- ~/.cursor exists, no hooks.json yet ----------------------------------------
fs.mkdirSync(cursorDir);
check("~/.cursor exists: =1 is on", cursorUserHooksEnabled(on, { home }) === true);
logs.length = 0;
const first = install();
const fresh = readJson(hooksFile);
check(
  "a fresh hooks.json gets our three entries",
  first.ok === true && first.changed === true && first.entries === 3 && fresh.version === 1 &&
    ours(fresh.hooks.sessionStart, "cursor-session-start").length === 1 &&
    ours(fresh.hooks.stop, "rv-cursor-stop").length === 1 &&
    ours(fresh.hooks.beforeSubmitPrompt, "rv-cursor-submit").length === 1,
  JSON.stringify(first),
);
check(
  "the pass logs \"[cursor-hooks] merged 3 entries into ~/.cursor/hooks.json\"",
  logs.length === 1 && logs[0] === "[cursor-hooks] merged 3 entries into ~/.cursor/hooks.json",
  JSON.stringify(logs),
);
const beforeSecond = statOf(hooksFile);
logs.length = 0;
const second = install();
const afterSecond = statOf(hooksFile);
check(
  "a second pass writes nothing (same inode and mtime) and still logs, \"(unchanged)\"",
  second.ok === true && second.changed === false &&
    afterSecond.ino === beforeSecond.ino && afterSecond.mtimeMs === beforeSecond.mtimeMs &&
    logs.length === 1 && logs[0] === "[cursor-hooks] merged 3 entries into ~/.cursor/hooks.json (unchanged)",
  JSON.stringify({ second, logs }),
);

// --- an existing user file: the merge preserves the user's entries --------------
const userConfig = {
  version: 1,
  userKey: "kept",
  hooks: {
    afterFileEdit: [{ command: "./hooks/format.sh" }],
    beforeShellExecution: [{ command: "./hooks/audit.sh", timeout: 3 }],
    stop: [{ command: "./hooks/notify.sh", timeout: 10 }, { command: "\"/old/bin/rv-cursor-stop\"", timeout: 5 }],
    subagentStop: [],
  },
};
fs.writeFileSync(hooksFile, `${JSON.stringify(userConfig, null, 2)}\n`);
const userInode = fs.statSync(hooksFile).ino;
logs.length = 0;
const merged = install();
const mergedConfig = readJson(hooksFile);
check(
  "merge keeps every user entry and key",
  merged.ok === true && mergedConfig.userKey === "kept" && mergedConfig.version === 1 &&
    JSON.stringify(mergedConfig.hooks.afterFileEdit) === JSON.stringify(userConfig.hooks.afterFileEdit) &&
    JSON.stringify(mergedConfig.hooks.beforeShellExecution) === JSON.stringify(userConfig.hooks.beforeShellExecution) &&
    JSON.stringify(mergedConfig.hooks.subagentStop) === "[]" &&
    mergedConfig.hooks.stop.some((entry) => entry.command === "./hooks/notify.sh" && entry.timeout === 10),
  JSON.stringify(mergedConfig),
);
check(
  "merge replaces only our old entry: one current entry per event",
  ours(mergedConfig.hooks.stop, "rv-cursor-stop").length === 1 &&
    ours(mergedConfig.hooks.stop, "rv-cursor-stop")[0] === commands.stop &&
    ours(mergedConfig.hooks.sessionStart, "cursor-session-start").length === 1 &&
    ours(mergedConfig.hooks.beforeSubmitPrompt, "rv-cursor-submit").length === 1,
  JSON.stringify(mergedConfig.hooks.stop),
);
check(
  "merge writes through temp + rename (a new inode) and leaves no temp file",
  merged.changed === true && fs.statSync(hooksFile).ino !== userInode && tempLeftovers(cursorDir).length === 0,
);

// --- a malformed file is refused untouched ------------------------------------
for (const [label, text, reason] of [
  ["unparseable JSON", "{ not json\n", "malformed"],
  ["a non-object hooks", `${JSON.stringify({ version: 1, hooks: [] })}\n`, "malformed-hooks"],
]) {
  const malformedFile = path.join(cursorDir, "malformed.json");
  fs.writeFileSync(malformedFile, text);
  const refused = writeMergedCursorUserHooks(malformedFile, commands, { logger, home });
  check(
    `merge refuses ${label} and leaves its bytes`,
    refused.ok === false && refused.reason === reason && fs.readFileSync(malformedFile, "utf8") === text,
    JSON.stringify(refused),
  );
  const refusedUninstall = uninstallCursorUserHooks(malformedFile, { logger, home });
  check(
    `uninstall refuses ${label} and leaves its bytes`,
    refusedUninstall.ok === false && refusedUninstall.reason === reason &&
      fs.readFileSync(malformedFile, "utf8") === text,
    JSON.stringify(refusedUninstall),
  );
  fs.rmSync(malformedFile);
}

// --- uninstall (the function) ------------------------------------------------------
{
  // A marker entry outside our three events goes too: the rule is "carries a marker".
  const withStray = readJson(hooksFile);
  withStray.hooks.afterFileEdit.push({ command: "\"/old/bin/rv-cursor-submit\"" });
  fs.writeFileSync(hooksFile, `${JSON.stringify(withStray, null, 2)}\n`);
  const strayInode = fs.statSync(hooksFile).ino;
  logs.length = 0;
  const removed = uninstallCursorUserHooks(hooksFile, { logger, home });
  const left = readJson(hooksFile);
  check(
    "uninstall removes every entry carrying a marker (our three and the stray one)",
    removed.ok === true && removed.removed === 4 && removed.changed === true &&
      !JSON.stringify(left).includes("rv-cursor-") && !JSON.stringify(left).includes("cursor-session-start"),
    JSON.stringify(removed),
  );
  check(
    "uninstall keeps every user entry and key, and drops the lists only ours filled",
    JSON.stringify(left) === JSON.stringify({
      version: 1,
      userKey: "kept",
      hooks: {
        afterFileEdit: [{ command: "./hooks/format.sh" }],
        beforeShellExecution: [{ command: "./hooks/audit.sh", timeout: 3 }],
        stop: [{ command: "./hooks/notify.sh", timeout: 10 }],
        subagentStop: [],
      },
    }),
    JSON.stringify(left),
  );
  check(
    "uninstall writes through temp + rename and logs the count",
    fs.statSync(hooksFile).ino !== strayInode && tempLeftovers(cursorDir).length === 0 &&
      logs.length === 1 && logs[0] === "[cursor-hooks] removed 4 entries from ~/.cursor/hooks.json",
    JSON.stringify(logs),
  );
  const bytes = fs.readFileSync(hooksFile, "utf8");
  const beforeAgain = statOf(hooksFile);
  logs.length = 0;
  const again = uninstallCursorUserHooks(hooksFile, { logger, home });
  const afterAgain = statOf(hooksFile);
  check(
    "uninstall is idempotent: a second run removes 0 and writes nothing",
    again.ok === true && again.removed === 0 && again.changed === false &&
      fs.readFileSync(hooksFile, "utf8") === bytes &&
      afterAgain.ino === beforeAgain.ino && afterAgain.mtimeMs === beforeAgain.mtimeMs &&
      logs[0] === "[cursor-hooks] removed 0 entries from ~/.cursor/hooks.json (unchanged)",
    JSON.stringify({ again, logs }),
  );
  const nowhere = path.join(tmp, "nowhere", "hooks.json");
  const missing = uninstallCursorUserHooks(nowhere, { logger, home });
  check(
    "uninstall on a missing file is a no-op that creates nothing",
    missing.ok === true && missing.removed === 0 && !fs.existsSync(path.dirname(nowhere)),
    JSON.stringify(missing),
  );
}

// --- uninstall (the npm script's CLI, scrubbed env, temp HOME) ------------------
{
  const pkg = JSON.parse(fs.readFileSync(path.join(HERE, "..", "package.json"), "utf8"));
  check(
    "package.json: npm run agents:uninstall-hooks runs the uninstall script",
    pkg.scripts?.["agents:uninstall-hooks"] === "node scripts/cursor-hooks-uninstall.mjs",
  );
  const cli = (args = []) => spawnSync(process.execPath, [UNINSTALL, ...args], {
    encoding: "utf8",
    env: { HOME: home, PATH: process.env.PATH || "" },
  });
  install();
  const userBytes = fs.readFileSync(hooksFile, "utf8");
  check("CLI precondition: our entries are merged again", userBytes.includes("rv-cursor-stop"));
  const run1 = cli();
  const afterRun1 = readJson(hooksFile);
  check(
    "CLI: removes our 3 entries from ~/.cursor/hooks.json, exit 0",
    run1.status === 0 && run1.stdout.includes("[cursor-hooks] removed 3 entries from ~/.cursor/hooks.json") &&
      afterRun1.hooks.stop.length === 1 && afterRun1.hooks.stop[0].command === "./hooks/notify.sh" &&
      afterRun1.userKey === "kept",
    `${run1.status} ${run1.stdout.trim()} ${run1.stderr.trim()}`,
  );
  const bytes1 = fs.readFileSync(hooksFile, "utf8");
  const run2 = cli();
  check(
    "CLI: a second run removes 0, says \"(unchanged)\" and leaves the bytes",
    run2.status === 0 && run2.stdout.includes("removed 0 entries from ~/.cursor/hooks.json (unchanged)") &&
      fs.readFileSync(hooksFile, "utf8") === bytes1,
    `${run2.status} ${run2.stdout.trim()}`,
  );
  const other = path.join(tmp, "elsewhere", "other-hooks.json");
  fs.writeFileSync(other, `${JSON.stringify({ version: 1, hooks: { stop: [{ command: "\"/x/rv-cursor-stop\"" }, { command: "./mine.sh" }] } })}\n`);
  const run3 = cli(["--path", other]);
  check(
    "CLI: --path targets that file",
    run3.status === 0 && JSON.stringify(readJson(other).hooks.stop) === JSON.stringify([{ command: "./mine.sh" }]),
    `${run3.status} ${run3.stdout.trim()} ${run3.stderr.trim()}`,
  );
  const garbled = path.join(tmp, "elsewhere", "garbled.json");
  fs.writeFileSync(garbled, "{ nope");
  const run4 = cli(["--path", garbled]);
  check("CLI: a malformed file exits 1, untouched", run4.status === 1 && fs.readFileSync(garbled, "utf8") === "{ nope",
    `${run4.status}`);
  const run5 = cli(["--path", path.join(tmp, "absent-dir", "hooks.json")]);
  check("CLI: a missing file exits 0 and creates nothing", run5.status === 0 && !fs.existsSync(path.join(tmp, "absent-dir")),
    `${run5.status}`);
  const run6 = cli(["--bogus"]);
  check("CLI: an unknown argument exits 2", run6.status === 2, `${run6.status}`);
}

// --- the real ~/.cursor was never touched ----------------------------------------
const realAfter = [fs.existsSync(realCursorDir), fingerprint(realCursorHooks)];
check(
  "the real ~/.cursor/hooks.json is unchanged (mtime, size, digest) and ~/.cursor exists as before",
  realAfter[0] === realBefore[0] && realAfter[1] === realBefore[1],
);
check(
  "no temp file of this probe in the real ~/.cursor",
  !fs.existsSync(`${realCursorHooks}.tmp.${process.pid}`),
);

fs.rmSync(tmp, { recursive: true, force: true });
finish("probe-cursor-hooks");
