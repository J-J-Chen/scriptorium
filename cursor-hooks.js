// Opt-in merge of report-viewer's Cursor CLI sessionStart/stop/
// beforeSubmitPrompt hooks into ~/.cursor/hooks.json. Cursor's CLI executor
// only *calls* `stop` (and the other user-listed events) when a user or
// project hooks.json actually lists that event — a `--plugin-dir` plugin
// is enough for sessionStart (hasHooksForStep includes plugins) but not Stop.
//
// Since phase 0 increment 0.8 the merge needs REPORT_VIEWER_CURSOR_HOOKS=1 AND
// an existing ~/.cursor (Cursor is installed): we never create the directory
// (cursorUserHooksEnabled has the truth table). Isolation: probes and
// `scripts/dev.sh` set REPORT_VIEWER_STATE_DIR (and probes often set
// REPORT_VIEWER_BIN_DIR_OVERRIDE); those boots never touch the real user file,
// and their =1 takes effect only with an explicit REPORT_VIEWER_CURSOR_HOOKS_PATH.
// The generated helpers no-op without REPORT_VIEWER_SIGNAL_URL, so an IDE/agent
// chat that inherits the merged user hooks is a cheap exit 0, not a stray POST.
// `npm run agents:uninstall-hooks` (scripts/cursor-hooks-uninstall.mjs) takes
// our entries back out. Import-free of config.js: scripts load it without
// config's .env.local bootstrap (config/env.js loads no file).

import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { envWithRows, readRawFlag, readRowSource } from "./config/env.js";

// The env the rule below reads by default: its rows as config.js resolved them
// (process > file > settings; in a script, the shell alone), under their
// REPORT_VIEWER_ names. CURSOR_HOOKS from an env line stays as written
// (readRawFlag: the rule is "1" only, so `true` stays off, as before 2.12;
// config/settings.js RAW_RULE_ROWS); when settings.json decides the row (2.9b)
// it is the setting as config.js's ENV holds it ("1"/"0"). server.js's
// CURSOR_HOOKS_ENV (the boot merge and the feature report) is this view.
export function cursorHooksEnv() {
  const env = { ...envWithRows(["host.cursorHooks", "host.cursorHooksPath", "instance.stateDir", "instance.binDir"]) };
  if (readRowSource("host.cursorHooks") !== "settings") {
    const raw = readRawFlag("CURSOR_HOOKS");
    if (raw === undefined) delete env.REPORT_VIEWER_CURSOR_HOOKS;
    else env.REPORT_VIEWER_CURSOR_HOOKS = raw;
  }
  return Object.freeze(env);
}

export const VIEWER_CURSOR_HOOK_MARKERS = [
  "rv-cursor-stop",
  "rv-cursor-submit",
  "cursor-session-start",
];

export function isViewerCursorHookCommand(command) {
  const text = String(command || "");
  return VIEWER_CURSOR_HOOK_MARKERS.some((marker) => text.includes(marker));
}

// The opt-in rule (probe-config-env pins the table, `home`/`exists` injected):
//   {}                                       -> off
//   {CURSOR_HOOKS:"1"}, no ~/.cursor          -> off (never created)
//   {CURSOR_HOOKS:"1"}, ~/.cursor exists      -> on
//   {_PATH} alone                            -> off
//   {CURSOR_HOOKS:"1", _PATH}                -> on, into _PATH, whose parent
//                                               must already exist
//   {CURSOR_HOOKS:"1", STATE_DIR or BIN_DIR_OVERRIDE}, no _PATH -> off
//   {CURSOR_HOOKS:"0"} (any value but "1")   -> off
// The check is stat-only (the target's parent dir), never a read or a write.
export function cursorUserHooksEnabled(env = cursorHooksEnv(), { home = os.homedir(), exists = fsSync.existsSync } = {}) {
  if (env.REPORT_VIEWER_CURSOR_HOOKS !== "1") return false;
  if (!env.REPORT_VIEWER_CURSOR_HOOKS_PATH &&
    (env.REPORT_VIEWER_STATE_DIR || env.REPORT_VIEWER_BIN_DIR_OVERRIDE)) {
    return false;
  }
  return Boolean(exists(path.dirname(cursorUserHooksPath(env, { home }))));
}

// The name callers and probes have always used; it follows the rule above.
export function shouldInstallCursorUserHooks(env = cursorHooksEnv(), options = {}) {
  return cursorUserHooksEnabled(env, options);
}

export function cursorUserHooksPath(env = cursorHooksEnv(), { home = os.homedir() } = {}) {
  if (env.REPORT_VIEWER_CURSOR_HOOKS_PATH) {
    return path.resolve(env.REPORT_VIEWER_CURSOR_HOOKS_PATH);
  }
  return path.join(home, ".cursor", "hooks.json");
}

// For log lines: the home prefix as `~` (the boot log never needs the login).
export function displayCursorHooksPath(file, { home = os.homedir() } = {}) {
  const resolved = path.resolve(file);
  return home && resolved.startsWith(`${path.resolve(home)}${path.sep}`)
    ? `~${resolved.slice(path.resolve(home).length)}`
    : resolved;
}

export function viewerCursorHookCommands({
  sessionHelper,
  stopHelper,
  submitHelper,
}) {
  return {
    sessionStart: `"${sessionHelper}" cursor-session-start`,
    stop: `"${stopHelper}"`,
    beforeSubmitPrompt: `"${submitHelper}"`,
  };
}

function upsertHookList(list, command) {
  if (list != null && !Array.isArray(list)) return null;
  const entries = Array.isArray(list)
    ? list.filter((entry) => !isViewerCursorHookCommand(entry?.command))
    : [];
  entries.push({ command, timeout: 5 });
  return entries;
}

export function mergeViewerCursorHooks(existing, commands) {
  if (existing != null && (typeof existing !== "object" || Array.isArray(existing))) {
    return { ok: false, reason: "malformed" };
  }
  const next = existing ? { ...existing } : { version: 1 };
  if (next.version == null) next.version = 1;
  if (next.hooks == null) {
    next.hooks = {};
  } else if (typeof next.hooks !== "object" || Array.isArray(next.hooks)) {
    return { ok: false, reason: "malformed-hooks" };
  } else {
    next.hooks = { ...next.hooks };
  }
  const sessionStart = upsertHookList(next.hooks.sessionStart, commands.sessionStart);
  const stop = upsertHookList(next.hooks.stop, commands.stop);
  if (!sessionStart || !stop) return { ok: false, reason: "malformed-hooks" };
  next.hooks.sessionStart = sessionStart;
  next.hooks.stop = stop;
  let entries = 2;
  if (commands.beforeSubmitPrompt) {
    const beforeSubmitPrompt = upsertHookList(
      next.hooks.beforeSubmitPrompt,
      commands.beforeSubmitPrompt,
    );
    if (!beforeSubmitPrompt) return { ok: false, reason: "malformed-hooks" };
    next.hooks.beforeSubmitPrompt = beforeSubmitPrompt;
    entries += 1;
  }
  return { ok: true, config: next, entries };
}

// The inverse (the uninstall): drop every entry whose command carries one of
// our markers, from any event's list, and leave everything else as it was. A
// list only our entries filled is removed with them; `version` and an emptied
// `hooks` object stay (harmless, and the user's file may have had them).
// `owns(command)` narrows it to one install's entries (scripts/purge.sh keeps
// another checkout's); by default every marked entry goes.
export function removeViewerCursorHooks(existing, { owns = () => true } = {}) {
  if (existing == null) return { ok: true, config: null, removed: 0 };
  if (typeof existing !== "object" || Array.isArray(existing)) {
    return { ok: false, reason: "malformed" };
  }
  if (existing.hooks == null) return { ok: true, config: existing, removed: 0 };
  if (typeof existing.hooks !== "object" || Array.isArray(existing.hooks)) {
    return { ok: false, reason: "malformed-hooks" };
  }
  const hooks = {};
  let removed = 0;
  for (const [event, list] of Object.entries(existing.hooks)) {
    if (!Array.isArray(list)) {
      hooks[event] = list;
      continue;
    }
    const kept = list.filter((entry) => !(isViewerCursorHookCommand(entry?.command) && owns(entry.command)));
    removed += list.length - kept.length;
    if (kept.length || kept.length === list.length) hooks[event] = kept;
  }
  return { ok: true, config: { ...existing, hooks }, removed };
}

// Reads the hooks file: { ok, raw, config } (raw/config null when it does not
// exist yet), or { ok:false, reason } for a file we must not overwrite.
function readCursorHooksFile(destPath, logger) {
  let raw;
  try {
    raw = fsSync.readFileSync(destPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { ok: true, raw: null, config: null };
    logger?.warn?.(`[cursor-hooks] unable to read ${destPath}: ${error.message}`);
    return { ok: false, reason: "read-error" };
  }
  try {
    return { ok: true, raw, config: JSON.parse(raw) };
  } catch {
    logger?.warn?.(`[cursor-hooks] refusing to overwrite malformed ${destPath}`);
    return { ok: false, reason: "malformed" };
  }
}

// Writes `config` through a temp file + rename in the same dir, and only when
// its bytes differ from `raw` (an unchanged pass leaves the user's file, its
// inode and mtime alone). Never creates the directory: a missing parent is a
// write-error. Returns { ok, changed } or { ok:false, reason }.
function writeCursorHooksFile(destPath, config, raw, logger) {
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if (raw === text) return { ok: true, changed: false };
  const tmp = `${destPath}.tmp.${process.pid}`;
  try {
    fsSync.writeFileSync(tmp, text);
    fsSync.renameSync(tmp, destPath);
    return { ok: true, changed: true };
  } catch (error) {
    logger?.warn?.(`[cursor-hooks] failed to write ${destPath}: ${error.message}`);
    try {
      fsSync.rmSync(tmp, { force: true });
    } catch {
      /* leftover temp is harmless */
    }
    return { ok: false, reason: "write-error" };
  }
}

const entriesLabel = (count) => `${count} ${count === 1 ? "entry" : "entries"}`;

// One merge pass. A successful pass always logs one line (boot's evidence the
// merge ran; the deploy check greps "[cursor-hooks] merged"), with
// "(unchanged)" when the file already held exactly these entries.
export function writeMergedCursorUserHooks(destPath, commands, { logger, home } = {}) {
  const current = readCursorHooksFile(destPath, logger);
  if (!current.ok) return current;
  const merged = mergeViewerCursorHooks(current.config, commands);
  if (!merged.ok) {
    logger?.warn?.(`[cursor-hooks] refusing to overwrite ${merged.reason} ${destPath}`);
    return merged;
  }
  const written = writeCursorHooksFile(destPath, merged.config, current.raw, logger);
  if (!written.ok) return written;
  logger?.log?.(
    `[cursor-hooks] merged ${entriesLabel(merged.entries)} into ${displayCursorHooksPath(destPath, { home })}` +
      (written.changed ? "" : " (unchanged)"),
  );
  return { ok: true, path: destPath, entries: merged.entries, changed: written.changed };
}

export function installCursorUserHooks({
  sessionHelper,
  stopHelper,
  submitHelper,
  env = cursorHooksEnv(),
  home = os.homedir(),
  logger = console,
} = {}) {
  if (!cursorUserHooksEnabled(env, { home })) return { ok: true, skipped: true };
  return writeMergedCursorUserHooks(
    cursorUserHooksPath(env, { home }),
    viewerCursorHookCommands({ sessionHelper, stopHelper, submitHelper }),
    { logger, home },
  );
}

// The uninstall (scripts/cursor-hooks-uninstall.mjs): removes only the entries
// carrying our markers (and, given `owns`, only those it owns), through temp +
// rename, and is idempotent (a second run removes 0 and writes nothing). A
// missing file is a no-op (nothing created); a malformed one is refused
// untouched.
export function uninstallCursorUserHooks(destPath, { logger, home, owns } = {}) {
  const current = readCursorHooksFile(destPath, logger);
  if (!current.ok) return current;
  const shown = displayCursorHooksPath(destPath, { home });
  if (current.raw == null) {
    logger?.log?.(`[cursor-hooks] removed ${entriesLabel(0)}: ${shown} does not exist`);
    return { ok: true, path: destPath, removed: 0, changed: false };
  }
  const stripped = removeViewerCursorHooks(current.config, { owns });
  if (!stripped.ok) {
    logger?.warn?.(`[cursor-hooks] refusing to rewrite ${stripped.reason} ${destPath}`);
    return stripped;
  }
  const written = stripped.removed
    ? writeCursorHooksFile(destPath, stripped.config, current.raw, logger)
    : { ok: true, changed: false };
  if (!written.ok) return written;
  logger?.log?.(
    `[cursor-hooks] removed ${entriesLabel(stripped.removed)} from ${shown}` + (written.changed ? "" : " (unchanged)"),
  );
  return { ok: true, path: destPath, removed: stripped.removed, changed: written.changed };
}
