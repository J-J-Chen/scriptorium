#!/usr/bin/env node
// scripts/record-agent-fixture.mjs — records a real agent CLI session as a corpus
// fixture (phase 5 increment 5.7c, seed (b) of the agent-TUI corpus):
// test/fixtures/agent-tui/<agent>/<version>/<scenario>.cast + .expect.json, the
// layout probe-agent-tui-corpus replays (docs/agents/agents.md "TUI fixture corpus").
//
//   node scripts/record-agent-fixture.mjs --agent <claude|codex|cursor> --scenario <s>
//     [--steps <json>] [--cols N] [--rows N] [--theme dark|light] [--statusline <file>]
//     [--lang <locale>] [--out <dir>] [--hooks-out <dir>] [--dry-run]
//     [--spool-dir <dir>]... [--live-log <file>]... [--max-seconds N]
//
// `--agent cursor-agent` (or `agent`) is `cursor`: the fixture dir is the adapter
// kind. `--steps` defaults to test/fixtures/agent-tui/steps/<scenario>.json.
//
// The live server must never hear from a recording, so the CLI runs in a CLEAN env
// (the primary guard; the self-check below is only a backstop):
//   - childEnv's `terminal` purpose (config/child-env.js) over the env as launched
//     (no .env.local, no terminal.passEnv): every REPORT_VIEWER_*/SCRIPTORIUM_* key
//     and app-owned row goes, credentials the app owns too; then ZDOTDIR, the
//     terminal-confusing keys node-pty drops (TMUX, COLUMNS, ...), NO_COLOR, the
//     host terminal's identity (TERM_PROGRAM*, ITERM_*, VSCODE_*, ...), a parent
//     agent's session markers (CLAUDECODE, CLAUDE_PID, CLAUDE_EFFORT,
//     CLAUDE_CODE_{ENTRYPOINT,SSE_PORT,CHILD_SESSION,EXECPATH,SESSION_*,MESSAGING_*},
//     CODEX_SANDBOX*, CODEX_THREAD_ID, CODEX_PERMISSION_PROFILE, CURSOR_AGENT) and
//     an ANTHROPIC_BASE_URL on loopback (127/8, 0/8, ::1, ::, IPv4-mapped ones,
//     localhost and *.localhost, a trailing dot too: a cswap session's private
//     gateway, which routes through this app's account broker);
//   - PATH without relative entries, any `.viewer-bin` dir, the dir
//     REPORT_VIEWER_BIN_DIR (or _OVERRIDE, either prefix) names and any generated
//     bin dir (one holding an executable rv-signal-post: capabilities.js), each
//     judged as resolved and as its realpath (a symlink or `x/.` spelling too);
//   - KEPT, so the real CLI is the user's own and logged in: HOME, USER, SHELL,
//     TMPDIR, CLAUDE_CONFIG_DIR / CLAUDE_SECURESTORAGE_CONFIG_DIR (a cswap login
//     profile included: it is Claude's config dir, not this app's key),
//     CODEX_HOME, the user's own CLI auth env, LANG. Set: TERM=xterm-256color,
//     COLORTERM=truecolor, PWD, LANG/LC_CTYPE (from --lang), COLORFGBG (--theme)
//     and, for Claude, DISABLE_AUTOUPDATER=1 (a recording never updates the install).
// The binary comes from REPORT_VIEWER_REAL_{CLAUDE,CODEX,AGENT} (and their
// aliases, read BEFORE the clean) when set, else the clean PATH, then the known
// install dirs (capabilities.js resolveAgentBinariesWith: Cursor is `agent` in
// ~/.local/bin, then `cursor-agent` anywhere). One in a removed dir (its own dir
// or, a symlink, its target's) or not executable is refused.
//
// The CLI runs under the app's pty module (@homebridge/node-pty-prebuilt-multiarch,
// as ptyhost.js) in a fresh git repo `acme` under tmpDir("agent-rec", {reap: true}),
// in its DEFAULT permission mode (D6): no skip/bypass/yolo flag is ever passed, a
// steps file's `args` may hold only `--model <name>` (Codex: also `-m <name>`),
// and its `send`s (all of them typed in order) may not type back-tab (ESC [ Z,
// which cycles the mode) or a line starting with a mode slash command or a prefix
// of one (MODE_COMMANDS: /permissions, /plan, /approvals, /run-everything, ...).
//   - Claude: `--settings <tmp>/capture.json --setting-sources project,local
//     --permission-mode default`: the user's own settings (statusLine, model,
//     plugins and their hooks, permissions, defaultMode) do not load (the fresh
//     repo has no project or local ones), only the capture hooks and an explicit
//     --statusline. An env holding CLAUDE_CODE_SANDBOXED, CLAUDE_CODE_FORCE_SANDBOX
//     or CLAUDE_BG_SESSION_PERMISSION_RULES (each sets its mode) is refused (exit 2).
//     A screen whose footer shows another mode (MODE_SCREENS: "⏵⏵ accept edits
//     on", "⏸ plan mode on", auto, bypass) ends the recording, refused (exit 2).
//   - Codex: refused (exit 2) unless each layer it reads keeps the default:
//     $CODEX_HOME/config.toml (~/.codex), then /etc/codex's config.toml and
//     managed_config.toml, at their top level and in the profile a top-level
//     `profile` selects, may set approval_policy only to "on-request" (a granular
//     table, "untrusted" or "never" refuse), sandbox_mode only "workspace-write"
//     or "read-only", default_permissions only ":workspace" or ":read-only",
//     approvals_reviewer only "user" (CODEX_DEFAULT_MODE, 0.166's keys); a
//     requirements.toml there may not set another default_permissions or an
//     allowed_* list without the default (Codex would fall back to another mode).
//     A layer that exists but cannot be read refuses too. dangerously_bypass_
//     approvals_and_sandbox is only a CLI flag there. The files are only read; no
//     `-c approval_policy` is passed. Its `-c hooks.*` set (viewer-bin.js
//     codexCommandHook, trusted the same way), `-c notify=[]` and
//     `-c check_for_update_on_startup=false` are.
//   - Cursor: CURSOR_CONFIG_DIR=<tmp>/cursor-config holding a copy of the user's
//     cli-config.json ($CURSOR_CONFIG_DIR, else $XDG_CONFIG_HOME/cursor, else
//     ~/.cursor, as cursor-agent resolves it; none: {version: 1}) without
//     approvalMode, sandbox, autoAcceptWebSearch, runEverythingSettingsPromptStreak,
//     runEverythingSettingsPromptCooldownUntilMs and showSandboxIntro, permissions
//     {allow: [], deny: []}: the default allowlist approval and sandbox. Its login
//     (auth.json under $HOME, or the keychain) is not in that dir and stays. What
//     cursor-agent reads from $HOME whatever CURSOR_CONFIG_DIR says still loads:
//     ~/.cursor's hooks.json, mcp.json and rules, and ~/.claude/settings.json's
//     permissions and Claude hooks (a PreToolUse hook runs as its preToolUse, which
//     can answer a permission prompt). A permissions.allow rule there (merged into
//     Cursor's allowlist: it auto-approves what it names) or an unreadable file
//     refuses (exit 2); the rest is named in a note (event names only). No file
//     of the user's is ever written.
// Claude's and Codex's capture sets name the events the app's own hooks register
// (viewer-bin.js's render, the adapters' hookEvents), and each hook writes its
// stdin to <tmp>/hooks; Cursor's hooks are not recorded.
// A headless xterm (@xterm/headless, the mirror's parser) reads the screen and
// answers the CLI's terminal queries (cursor position, device attributes; OSC 10/11
// colours per --theme, dark by default).
// Teardown: while the CLI runs, its process tree is walked from its pid in a `ps`
// snapshot every 500 ms (and once more before the first signal), each process
// remembered by (pid, start time) with its group and the group leader's start
// time. Then the pty's group gets SIGHUP, then SIGKILL; every remembered process
// still the same one (same start time) and every remembered group SIGKILL: never
// 0, 1, this process's or an ancestor's (none at all when this process is not in
// the listing), nor one whose number a live leader no snapshot saw now holds;
// then `pkill -f <tmp dir>` (as probe-lib's exit sweep, which follows) and SIGKILL
// to each process whose cwd is under the temp dir (lsof, best effort) that is an
// orphan (ppid 1: what the CLI left) or the CLI's (cwdKills: remembered, in a
// remembered group, or below one); any other such process is left running and
// named. A crash, SIGINT, SIGTERM or SIGHUP (node resets an inherited ignored
// SIGHUP, so nohup never protected it) runs the same kills, ahead of probe-lib's
// own handler (it removes the temp dir and re-raises SIGINT/SIGTERM: the
// recorder then ends by the signal; after a SIGHUP the CLI's exit ends the steps,
// exit 1). Beyond reach: a process forked and orphaned between two snapshots that
// also left the CLI's group and the temp dir.
//
// Steps file: {scenario?, defaults?: {timeoutMs, ...}, agents: {claude|codex|cursor:
// {args?, steps}}} (or a bare steps array for any agent). A step is
//   {until: "<regex on the screen>", flags?, unless?: "<regex>", send?: "text" |
//    ["text", "\r"], expect?: busy|idle|waiting|finished|unknown, footer?,
//    optional?, timeoutMs?, quietMs?, quietMaxMs?, at?: "first"|"last",
//    sendGapMs?, typeDelayMs?, note?}.
// The screen is the viewport's rows joined by "\n". A step matches at an event
// strictly after the previous step's (after its send, when it sends); then it
// settles: until the output is quiet for quietMs (400) or quietMaxMs (3000) pass,
// or the screen stops matching. Its timeline point is the last matching event
// outside an open DEC 2026 update (`at: "first"`: the first); then `send` is typed,
// each part `sendGapMs` (400) apart. An optional step is skipped when a later step
// up to the next required one matches first, or when it times out. The last step
// ends the recording (a permission dialog is never answered: the CLI is killed
// there). The cast stops at the last point; events in between are fed, unchecked.
// A screen asking for a login (a first run's onboarding too) exits 3 (Q-AGENT-LOGIN);
// Codex's update prompt and Claude's "use this API key?" question abort (exit 1).
// A step that times out (or a CLI that exits mid-step) prints the last screen, soft-wrapped rows
// joined (so the redaction sees an entry that wraps), scrubbed and redacted.
//
// Before anything is written:
//   - scrub (equal-length, character for character, so no row, wrap or cursor
//     column moves): the home dir, the temp dir (both spellings, and Claude's
//     project-dir slug of each), the user name, the host name, the git / Claude /
//     Cursor account's name, email and organisation (all case-insensitive; a word
//     starts after a non-word char, a %XX or a backslash escape's letter), any
//     email outside the fiction domains, every UUID (session ids:
//     00000000-0000-4000-8000-<n>), hex ids of 32+ digits and macOS temp paths, to
//     D15 fictions (/home/ada..., acme, example.com / .test). The rules run over
//     the TEXT of the cast's whole stream (so a string split across events is
//     caught): escape sequences (CSI, OSC to BEL/ST, DCS/SOS/PM/APC to ST, ESC x)
//     are cut out with a map back to stream offsets, in two passes: parted (an
//     SGR, a string sequence or a charset designation joins the text around it,
//     any other sequence, a cursor move, parts it) and then joined (every one cut
//     out). An ESC's sequence is read as xterm's parser reads it: a C0 control
//     (CAN, SUB, ESC aside) or DEL after it stays in the sequence (executed: it
//     parts the text). Replacements land on the mapped offsets only, never on an
//     escape byte; a string sequence's payload (a title, a hyperlink) is scrubbed
//     as its own run. A hook payload is parsed and each key and string scrubbed as
//     the decoded text it is (a word after `\n` or `\u001b[1m` is a word; an email
//     never eats an escape's letter), then written as JSON; not JSON, as text;
//   - verify: residue (those rules again, hex ids included) and the private
//     denylist over the scrubbed stream's text (parted and joined, and each
//     payload), each also read percent-decoded and with backslash escapes as
//     breaks; every screen it renders event by event with scrollback for the whole
//     stream (the viewport and every line scrolled off since, rows and soft-wrapped
//     rows joined; the whole buffer at the end); each payload file as written and
//     every key and string in it decoded; then probe-publish-hygiene's scanTree
//     (the denylist, the user's home, secret and Slack-ID shapes) over the files
//     as they would be committed. A hit refuses the write and names a denylist hit
//     only as "denylist entry #N" (every line printed here, a crash's stack
//     included, is redacted the same way, and again with no word boundary, so an
//     entry inside a longer word is redacted too);
//   - self-check (read-only, a backstop: it only sees a post that failed or is
//     in flight; a 2xx post removes its spool file): the live server's
//     signal-spool dirs, listed every 25 ms from before the CLI's --version to
//     after teardown; each new entry is read (a regular file, 64 KB at most, its
//     contents never printed) while it lasts until it reads non-empty. An entry
//     naming the run's temp dir (either spelling) or a session id the run
//     captured refuses the write; one that vanished unread, or another session's,
//     is only counted in a note; a symlink is never followed nor a FIFO waited on
//     (each is an entry read empty). An entry still there and empty at the end is
//     read again after a 2.5 s settle: named then, it refuses; still empty, it is
//     noted. The launchd.out/err.log lines gained during the run
//     naming the same markers refuse too. The spool dir is
//     REPORT_VIEWER_SIGNAL_SPOOL_DIR (read before the clean; its parent's logs),
//     else <SCRIPTORIUM_STATE_DIR>/signal-spool, else every place a bare boot
//     keeps state: <checkout>/.logs of the main checkout and of this one, and the
//     per-user default (config/paths.js resolveDefaultStateDir's candidates);
//     `--spool-dir` / `--live-log` replace them all (the self-test's). Refused
//     (exit 2) before anything runs: none of the spool dirs exists, or a
//     `--spool-dir` / `--live-log` given does not.
// Output: <out>/<agent>/<version>/<scenario>.cast and .expect.json ({agent, version,
// scenario, recorded: <date>, synthetic: false, source, castSha256, timeline}), out
// the corpus by default; a recording at a seed (a) path takes that seed file over
// (agent-tui-seed.mjs recordingAt). <version> is `<cli> --version` (clean env),
// parsed by the adapter. Hook payloads are raw material for 5.7b, whose layout
// (test/fixtures/agent-hooks/, with an expect per payload) has no loader yet: they
// are written only to --hooks-out (<n>-<event>.json: {agent, version, scenario,
// event, payload}) or a dry run's dir, never into the corpus. --dry-run writes to a
// kept rv-agent-rec-dry-* dir (or --out) and prints the paths.
// Exit: 0 written, 1 failed (usage, a step timed out, the CLI exited, a crash),
// 2 refused (D6, hygiene or self-check: nothing written), 3 the CLI needs an
// interactive login.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { claudeHookEvents, parseClaudeVersion } from "../agent-adapter-claude.js";
import { codexHookEvents, parseCodexVersion } from "../agent-adapter-codex.js";
import { parseCursorVersion } from "../agent-adapter-cursor.js";
import { isExecutableFile, isGeneratedBinDir, resolveAgentBinariesWith } from "../capabilities.js";
import { childEnv } from "../config/child-env.js";
import { shellQuote } from "../src/server/core/shell.js";
import { codexCommandHook, renderViewerBinFiles, viewerPaths } from "../viewer-bin.js";
import { CORPUS_DIR, SCENARIO_NAMES, castSha256, recordingAt, seedFiles } from "./fixtures/agent-tui-seed.mjs";
import { tmpDir } from "./probe-lib.mjs";
import { denylistHits, formatFindings, loadDenylist, redactDenylist, scanTree } from "./probe-publish-hygiene.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), "..");
export const STEPS_DIR = path.join(CORPUS_DIR, "steps");
export const AGENT_NAMES = Object.freeze({ claude: "claude", codex: "codex", cursor: "cursor", "cursor-agent": "cursor", agent: "cursor" });
export const STATES = Object.freeze(["busy", "idle", "waiting", "finished", "unknown"]);
const FOOTERS = Object.freeze(["busy", "background", "waiting", "idle", "interrupted", "unknown"]);
const STEP_KEYS = new Set([
  "until", "flags", "unless", "send", "expect", "footer", "optional", "timeoutMs", "quietMs", "quietMaxMs", "at", "sendGapMs", "typeDelayMs", "note",
]);
const STEP_DEFAULTS = Object.freeze({ timeoutMs: 60000, quietMs: 400, quietMaxMs: 3000, sendGapMs: 400, typeDelayMs: 0, at: "last" });
const COALESCE_MS = 8;
const TAIL_MS = 500;
const SPOOL_SETTLE_MS = 2500;
const SPOOL_POLL_MS = 25;
const SPOOL_READ_LIMIT = 64 * 1024;
const TRACK_MS = 500;
const ARGV_ELEMENT_LIMIT = 900; // a node argv element of 914+ bytes is killed (endpoint security)
export const EXIT = Object.freeze({ ok: 0, failed: 1, refused: 2, login: 3 });

// ------------------------------------------------------------------ arguments

const USAGE = `usage: node scripts/record-agent-fixture.mjs --agent <claude|codex|cursor> --scenario <scenario>
  [--steps <json>] [--cols N] [--rows N] [--theme dark|light] [--statusline <file>] [--lang <locale>]
  [--out <dir>] [--hooks-out <dir>] [--dry-run] [--spool-dir <dir>]... [--live-log <file>]... [--max-seconds N]`;

const NUMERIC_ARGS = Object.freeze({ "--cols": ["cols", 20], "--rows": ["rows", 10], "--max-seconds": ["maxSeconds", 10] });

// argv -> {opts, errors}, the flags as given.
function readArgv(argv) {
  const opts = { cols: 100, rows: 30, theme: null, dryRun: false, spoolDirs: [], liveLogs: [], maxSeconds: 900 };
  const errors = [];
  const valued = new Set(["--agent", "--scenario", "--steps", "--cols", "--rows", "--theme", "--statusline", "--lang", "--out", "--hooks-out", "--spool-dir", "--live-log", "--max-seconds"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (!valued.has(arg)) {
      errors.push(`unknown argument ${JSON.stringify(arg)}`);
      continue;
    }
    const value = argv[i + 1];
    i += 1;
    if (value === undefined || value.startsWith("--")) {
      errors.push(`${arg} needs a value`);
      continue;
    }
    if (arg === "--spool-dir") opts.spoolDirs.push(path.resolve(value));
    else if (arg === "--live-log") opts.liveLogs.push(path.resolve(value));
    else if (Object.hasOwn(NUMERIC_ARGS, arg)) {
      const [key, min] = NUMERIC_ARGS[arg];
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > 1000) errors.push(`${arg} ${value} is out of range (${min}..1000)`);
      else opts[key] = n;
    } else {
      opts[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    }
  }
  return { opts, errors };
}

// argv -> {opts, errors}.
export function parseArgs(argv) {
  const { opts, errors } = readArgv(argv);
  if (opts.help) return { opts, errors };
  opts.kind = Object.hasOwn(AGENT_NAMES, opts.agent ?? "") ? AGENT_NAMES[opts.agent] : undefined;
  if (!opts.agent) errors.push("--agent is required");
  else if (!opts.kind) errors.push(`--agent ${opts.agent}: not one of ${Object.keys(AGENT_NAMES).join(", ")}`);
  if (!opts.scenario) errors.push("--scenario is required");
  else if (!SCENARIO_NAMES.includes(opts.scenario)) errors.push(`--scenario ${opts.scenario}: not in the corpus vocabulary (${SCENARIO_NAMES.join(", ")})`);
  if (opts.theme !== null && !["dark", "light"].includes(opts.theme)) errors.push("--theme is dark or light");
  if (opts.statusline !== undefined && opts.kind && opts.kind !== "claude") errors.push("--statusline is Claude's (its settings statusLine)");
  if (opts.lang !== undefined && !/^[A-Za-z]{2,3}(?:_[A-Za-z]{2})?\.(?:UTF-8|utf8)$/.test(opts.lang)) errors.push("--lang is a UTF-8 locale (ja_JP.UTF-8)");
  if (opts.statusline) opts.statusline = path.resolve(opts.statusline);
  opts.steps = path.resolve(opts.steps || path.join(STEPS_DIR, `${opts.scenario}.json`));
  for (const key of ["out", "hooksOut"]) if (opts[key]) opts[key] = path.resolve(opts[key]);
  return { opts, errors };
}

// ------------------------------------------------------------------ steps file

// The D6 guard: a steps file's args are an allowlist, a model choice and nothing
// else (a tool allowlist, a settings file, an approval or sandbox flag could each
// skip the dialog a scenario waits for).
export const MODEL_FLAGS = Object.freeze({ claude: Object.freeze(["--model"]), codex: Object.freeze(["--model", "-m"]), cursor: Object.freeze(["--model"]) });
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@[\]/-]{0,79}$/;
// The args of `args` (for `kind`) that are not `<model flag> <name>` pairs.
export function disallowedArgs(kind, args) {
  const flags = MODEL_FLAGS[kind] || [];
  const list = (args || []).map(String);
  const bad = [];
  for (let i = 0; i < list.length; i += 1) {
    if (flags.includes(list[i]) && MODEL_NAME.test(list[i + 1] ?? "")) i += 1;
    else bad.push(list[i]);
  }
  return bad;
}

function compile(source, flags, where, errors) {
  if (typeof source !== "string" || !source) {
    errors.push(`${where}: a non-empty regex string`);
    return null;
  }
  if (flags !== undefined && (typeof flags !== "string" || !/^[imsu]*$/.test(flags))) {
    errors.push(`${where}: flags are some of imsu`);
    return null;
  }
  try {
    return new RegExp(source, flags || "");
  } catch (error) {
    errors.push(`${where}: ${error.message}`);
    return null;
  }
}

// The steps file's entry for `kind` -> {list, args, defaults}; problems into `errors`.
function agentEntry(json, kind, errors) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return { list: json, args: [], defaults: {} };
  let defaults = {};
  let args = [];
  if (json.defaults !== undefined) {
    if (!json.defaults || typeof json.defaults !== "object" || Array.isArray(json.defaults)) errors.push("defaults: an object");
    else defaults = json.defaults;
  }
  for (const key of Object.keys(defaults)) if (!Object.hasOwn(STEP_DEFAULTS, key)) errors.push(`defaults: ${key} is not a step default (${Object.keys(STEP_DEFAULTS).join(", ")})`);
  const agents = json.agents && typeof json.agents === "object" ? json.agents : {};
  const entry = Object.hasOwn(agents, kind) ? agents[kind] : kind === "cursor" ? agents["cursor-agent"] : undefined;
  if (entry === undefined || entry === null) {
    errors.push(`no steps for ${kind} (agents.${kind})`);
    return { list: null, args, defaults };
  }
  if (!Array.isArray(entry) && entry.args !== undefined) {
    if (!Array.isArray(entry.args) || !entry.args.every((a) => typeof a === "string")) errors.push(`agents.${kind}.args: an array of strings`);
    else args = entry.args;
  }
  return { list: Array.isArray(entry) ? entry : entry.steps, args, defaults };
}

// A step's timing fields onto `step`.
function stepTiming(raw, step, where, errors) {
  for (const key of ["timeoutMs", "quietMs", "quietMaxMs", "sendGapMs", "typeDelayMs"]) {
    if (raw[key] === undefined) continue;
    if (!Number.isInteger(raw[key]) || raw[key] < 0 || raw[key] > 3600000) errors.push(`${where}.${key}: a whole number of ms`);
    else step[key] = raw[key];
  }
  if (raw.at !== undefined && !["first", "last"].includes(raw.at)) errors.push(`${where}.at: first or last`);
  else if (raw.at !== undefined) step.at = raw.at;
}

function parseStep(given, i, defaults, errors) {
  const where = `step ${i + 1}`;
  if (!given || typeof given !== "object" || Array.isArray(given)) {
    errors.push(`${where}: an object`);
    return null;
  }
  for (const key of Object.keys(given)) if (!STEP_KEYS.has(key)) errors.push(`${where}: unknown key ${key}`);
  const raw = { ...Object.fromEntries(Object.entries(defaults).filter(([k]) => Object.hasOwn(STEP_DEFAULTS, k))), ...given };
  const step = { ...STEP_DEFAULTS, index: i };
  step.until = compile(raw.until, raw.flags, `${where}.until`, errors);
  step.unless = raw.unless === undefined ? null : compile(raw.unless, raw.flags, `${where}.unless`, errors);
  step.send = raw.send === undefined ? [] : [raw.send].flat();
  if (!step.send.every((part) => typeof part === "string" && part.length)) errors.push(`${where}.send: a non-empty string or an array of them`);
  if (raw.expect !== undefined && !STATES.includes(raw.expect)) errors.push(`${where}.expect: one of ${STATES.join(", ")}`);
  step.expect = raw.expect ?? null;
  if (raw.footer !== undefined && (!FOOTERS.includes(raw.footer) || !raw.expect)) errors.push(`${where}.footer: one of ${FOOTERS.join(", ")}, beside an expect`);
  step.footer = raw.footer ?? null;
  step.optional = raw.optional === true;
  stepTiming(raw, step, where, errors);
  step.note = typeof raw.note === "string" ? raw.note : "";
  return step;
}

// The keystrokes a steps file may not type (D6), since each leaves the default
// mode once the recording runs: back-tab (CSI Z, Claude's shift+tab mode cycle;
// Codex's and Cursor's mode cycles too) and the CLIs' mode slash commands, read
// from their bundles (a prefix too, which the command palette completes).
const BACK_TAB = /\x1b\[Z|\x9bZ/;
export const MODE_COMMANDS = Object.freeze({
  claude: Object.freeze(["permissions", "allowed-tools", "plan", "config"]),
  codex: Object.freeze(["permissions", "approvals", "plan"]),
  cursor: Object.freeze(["run-everything", "auto-run", "auto-review", "sandbox", "plan", "ask", "config"]),
});
// The send parts of `steps` (typed in order) -> what in them would switch `kind`'s mode.
export function modeKeystrokes(kind, steps) {
  const typed = steps.flatMap((step) => step?.send ?? []).join("");
  const found = [];
  if (BACK_TAB.test(typed)) found.push("back-tab (shift+tab, ESC [ Z: it cycles the permission mode)");
  for (const line of typed.split(/[\r\n]/)) {
    const word = /^\s*\/([A-Za-z-]*)/.exec(line)?.[1]?.toLowerCase();
    if (!word) continue;
    const command = (MODE_COMMANDS[kind] || []).find((name) => name.startsWith(word));
    if (command) found.push(`the slash command /${word}${word === command ? "" : ` (completes to /${command})`}`);
  }
  return found;
}

// A steps file's JSON (already parsed) for `kind` -> {steps, args, errors}.
export function parseStepsFile(json, kind) {
  const errors = [];
  const { list, args, defaults } = agentEntry(json, kind, errors);
  if (!Array.isArray(list) || !list.length) return { steps: [], args, errors: [...errors, "steps: a non-empty array"] };
  const allowed = (MODEL_FLAGS[kind] || []).map((flag) => `${flag} <name>`).join(" or ");
  for (const bad of disallowedArgs(kind, args)) errors.push(`agents.${kind}.args: ${JSON.stringify(bad)} is not allowed (D6: record in the default permission mode; a steps file passes only ${allowed})`);
  const steps = list.map((given, i) => parseStep(given, i, defaults, errors));
  for (const keys of modeKeystrokes(kind, steps)) errors.push(`steps: a send types ${keys}, which is not allowed (D6: record in the default permission mode)`);
  if (!steps.some((step) => step?.expect)) errors.push("steps: none has an expect (the timeline would be empty)");
  if (steps.at(-1)?.optional) errors.push("steps: the last step is optional");
  return { steps, args, errors };
}

// ------------------------------------------------------------------ the clean env

// A parent agent's session markers (a recording started from inside one): its
// session id, messaging socket, pid, effort, sandbox flags, the permission
// profile Codex exports to its own shells.
const NESTING_MARKER = /^(?:CLAUDECODE|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(?:ENTRYPOINT|SSE_PORT|CHILD_SESSION|EXECPATH|SESSION_[A-Z_]+|MESSAGING_[A-Z_]+)|CODEX_(?:SANDBOX[A-Z_]*|THREAD_ID|PERMISSION_PROFILE)|CURSOR_AGENT)$/;
const TERMINAL_CONFUSING = ["TMUX", "TMUX_PANE", "STY", "WINDOW", "WINDOWID", "TERMCAP", "COLUMNS", "LINES", "NO_COLOR", "ZDOTDIR", "OLDPWD"];
const TERMINAL_IDENTITY = /^(?:TERM_PROGRAM(?:_VERSION)?|TERM_SESSION_ID|LC_TERMINAL(?:_VERSION)?|COLORFGBG|ITERM_.*|VSCODE_.*|KITTY_.*|WEZTERM_.*|GHOSTTY_.*|ALACRITTY_.*|WT_.*)$/;
const PREFIXED = /^(?:REPORT_VIEWER|SCRIPTORIUM)_/;
const BIN_DIR_KEYS = ["REPORT_VIEWER_BIN_DIR", "SCRIPTORIUM_BIN_DIR", "REPORT_VIEWER_BIN_DIR_OVERRIDE", "SCRIPTORIUM_BIN_DIR_OVERRIDE"];
// The env names that set a CLI's permission mode (read from each CLI's bundle):
// refused, never dropped (it is the user's choice; D6 records the default).
export const MODE_ENV = Object.freeze({
  claude: Object.freeze(["CLAUDE_CODE_SANDBOXED", "CLAUDE_CODE_FORCE_SANDBOX", "CLAUDE_BG_SESSION_PERMISSION_RULES"]),
  codex: Object.freeze([]),
  cursor: Object.freeze([]),
});
export const THEME_COLORS = Object.freeze({
  dark: { fg: "rgb:e6e6/e6e6/e6e6", bg: "rgb:1e1e/1e1e/1e1e", colorfgbg: "15;0" },
  light: { fg: "rgb:1e1e/1e1e/1e1e", bg: "rgb:ffff/ffff/ffff", colorfgbg: "0;15" },
});

const realOr = (p) => {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return p;
  }
};
const samePath = (a, b) => path.resolve(a) === path.resolve(b) || realOr(a) === realOr(b);

// Whether `value` (a URL) reaches this machine: localhost (a trailing dot,
// *.localhost), 127/8, 0/8 (0.0.0.0 is this host), ::1, ::, and an IPv4-mapped or
// -compatible IPv6 of a 127/8 or 0/8 address.
export function isLoopbackUrl(value) {
  let host;
  try {
    host = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^(?:127|0)\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (host === "::1" || host === "::") return true;
  const mapped = /^(?:0{0,4}:){0,5}(?:ffff:)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+)\.\d+\.\d+\.\d+)$/.exec(host.replace(/^::/, ""));
  if (host.startsWith("::") && mapped) {
    const first = mapped[3] !== undefined ? Number(mapped[3]) : parseInt(mapped[1], 16) >> 8;
    return first === 127 || first === 0;
  }
  return false;
}

// The dirs a recording keeps off PATH: the app's shim dirs, as the parent env names them.
export function removedBinDirs(parentEnv) {
  return BIN_DIR_KEYS.map((key) => parentEnv[key]).filter((dir) => typeof dir === "string" && path.isAbsolute(dir));
}

// Why `dir` leaves PATH, or null. Judged as resolved (`x/.`, `x/../x`) and as its
// realpath (a symlink to a shim dir).
export function pathDirRefusal(dir, binDirs, isGenerated = isGeneratedBinDir) {
  if (!dir || !path.isAbsolute(dir)) return "relative";
  const resolved = path.resolve(dir);
  const forms = [...new Set([resolved, realOr(resolved)])];
  if (forms.some((form) => path.basename(form) === ".viewer-bin")) return ".viewer-bin";
  if (binDirs.some((bin) => forms.some((form) => samePath(bin, form)))) return "the app's bin dir";
  if (forms.some((form) => isGenerated(form))) return "a generated bin dir";
  return null;
}

export function cleanPath(value, binDirs, isGenerated = isGeneratedBinDir) {
  return String(value || "").split(path.delimiter).filter((dir) => pathDirRefusal(dir, binDirs, isGenerated) === null).join(path.delimiter);
}

// The env the CLI runs in (see the header).
export function cleanAgentEnv(parentEnv, { kind, cwd, lang = null, theme = null, isGenerated = isGeneratedBinDir } = {}) {
  const env = childEnv({}, { purpose: "terminal", env: parentEnv, passEnv: [], fileEnv: {}, settingsEnv: {} });
  for (const key of Object.keys(env)) {
    if (PREFIXED.test(key) || TERMINAL_IDENTITY.test(key) || NESTING_MARKER.test(key) || TERMINAL_CONFUSING.includes(key)) delete env[key];
  }
  if (env.ANTHROPIC_BASE_URL !== undefined && isLoopbackUrl(env.ANTHROPIC_BASE_URL)) delete env.ANTHROPIC_BASE_URL;
  env.PATH = cleanPath(env.PATH, removedBinDirs(parentEnv), isGenerated);
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  if (lang) {
    env.LANG = lang;
    env.LC_CTYPE = lang;
    env.LC_ALL = lang;
  } else {
    env.LANG = env.LANG || "en_US.UTF-8";
    env.LC_CTYPE = env.LC_CTYPE || env.LANG;
  }
  if (theme) env.COLORFGBG = THEME_COLORS[theme].colorfgbg;
  if (cwd) env.PWD = cwd;
  if (kind === "claude") env.DISABLE_AUTOUPDATER = "1";
  return env;
}

// What a clean env must not hold -> problems (the recorder refuses to spawn on any).
export function envProblems(env, binDirs = [], isGenerated = isGeneratedBinDir) {
  const problems = Object.keys(env).filter((key) => PREFIXED.test(key) || key === "ZDOTDIR" || NESTING_MARKER.test(key)).map((key) => `${key} is set`);
  if (env.ANTHROPIC_BASE_URL && isLoopbackUrl(env.ANTHROPIC_BASE_URL)) problems.push("ANTHROPIC_BASE_URL is on loopback");
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    const why = pathDirRefusal(dir, binDirs, isGenerated);
    if (why) problems.push(`PATH holds ${why} ${dir}`);
  }
  return problems;
}

// The real binary for `kind` -> {binary, source} or {error}.
export function resolveAgentBinary(kind, parentEnv, cleanEnvPath, { home = os.homedir(), isExecutable = isExecutableFile } = {}) {
  const pathDirs = String(cleanEnvPath || "").split(path.delimiter).filter(Boolean);
  const found = resolveAgentBinariesWith({ env: parentEnv, liveInstance: false, home, pathDirs, isExecutable })[kind];
  if (!found?.path) return { error: `${kind}: not installed (no ${kind === "cursor" ? "agent / cursor-agent" : kind} on the clean PATH or in the known dirs)` };
  const binDirs = removedBinDirs(parentEnv);
  // The file's own dir and, for a file symlink, its target's dir (a link to a shim
  // in a plain dir is still the shim).
  const real = realOr(found.path);
  for (const dir of new Set([path.dirname(found.path), path.dirname(real)])) {
    const why = pathDirRefusal(dir, binDirs, (d) => isGeneratedBinDir(d, isExecutable));
    if (why) return { error: `${kind}: ${found.key || "the resolution"} names ${found.path}${real === found.path ? "" : ` (a link to ${real})`}, in ${why}: a shim, not the CLI` };
  }
  if (!isExecutable(found.path)) return { error: `${kind}: ${found.path} is not an executable file` };
  return { binary: found.path, source: found.key ? `$${found.key}` : found.source };
}

// ------------------------------------------------------------------ D6: the CLIs' own mode config

// The env names of MODE_ENV[kind] the CLI's env holds.
export function modeEnvProblems(kind, env) {
  return (MODE_ENV[kind] || []).filter((key) => typeof env[key] === "string" && env[key] !== "").map((key) => `${key} is set (it sets ${kind}'s permission mode)`);
}

const skipWs = (src, i) => {
  let j = i;
  while (src[j] === " " || src[j] === "\t") j += 1;
  return j;
};
const TOML_ESCAPES = Object.freeze({ b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", '"': '"', "\\": "\\" });

// A basic string at src[i] === '"' -> {value, i} or null.
function readBasic(src, i) {
  let out = "";
  for (let j = i + 1; j < src.length;) {
    const c = src[j];
    if (c === '"') return { value: out, i: j + 1 };
    if (c !== "\\") {
      out += c;
      j += 1;
      continue;
    }
    const e = src[j + 1];
    if (Object.hasOwn(TOML_ESCAPES, e)) {
      out += TOML_ESCAPES[e];
      j += 2;
    } else if (e === "u" || e === "U") {
      const hex = src.slice(j + 2, j + 2 + (e === "u" ? 4 : 8));
      if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== (e === "u" ? 4 : 8)) return null;
      out += String.fromCodePoint(parseInt(hex, 16));
      j += 2 + hex.length;
    } else {
      return null;
    }
  }
  return null;
}

// A dotted key at `i` -> {key: [segments], i} or null.
function readKey(src, start) {
  const key = [];
  let i = start;
  for (;;) {
    i = skipWs(src, i);
    if (src[i] === '"') {
      const s = readBasic(src, i);
      if (!s) return null;
      key.push(s.value);
      i = s.i;
    } else if (src[i] === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      key.push(src.slice(i + 1, end));
      i = end + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
      if (!bare) return null;
      key.push(bare[0]);
      i += bare[0].length;
    }
    i = skipWs(src, i);
    if (src[i] !== ".") return { key, i };
    i += 1;
  }
}

// One value at `i` -> {value, i, nested: [{path, value}]} (an inline table's keys),
// {open} when it runs past the text, or {bad: true}.
function readValue(src, i) {
  const triple = src.slice(i, i + 3);
  if (triple === '"""' || triple === "'''") {
    const end = src.indexOf(triple, i + 3);
    return end < 0 ? { open: triple } : { value: src.slice(i + 3, end), i: end + 3, nested: [] };
  }
  if (src[i] === '"') {
    const s = readBasic(src, i);
    return s ? { value: s.value, i: s.i, nested: [] } : { bad: true };
  }
  if (src[i] === "'") {
    const end = src.indexOf("'", i + 1);
    return end < 0 ? { bad: true } : { value: src.slice(i + 1, end), i: end + 1, nested: [] };
  }
  if (src[i] === "{") return readInlineTable(src, i);
  if (src[i] === "[") {
    let depth = 0;
    for (let j = i; j < src.length;) {
      const c = src[j];
      if (c === '"' || c === "'") {
        const s = readValue(src, j);
        if (s.bad || s.open) return s;
        j = s.i;
        continue;
      }
      if (c === "[") depth += 1;
      if (c === "]" && (depth -= 1) === 0) return { value: src.slice(i, j + 1), i: j + 1, nested: [] };
      j += 1;
    }
    return { open: "]" };
  }
  const scalar = /^[^\s,#}\]]+/.exec(src.slice(i));
  return scalar ? { value: scalar[0], i: i + scalar[0].length, nested: [] } : { bad: true };
}

function readInlineTable(src, start) {
  const nested = [];
  let j = start + 1;
  for (;;) {
    j = skipWs(src.replace(/\n/g, " "), j);
    if (src[j] === "}") return { value: "{…}", i: j + 1, nested };
    if (j >= src.length) return { open: "}" };
    const k = readKey(src, j);
    if (!k) return { bad: true };
    j = skipWs(src, k.i);
    if (src[j] !== "=") return { bad: true };
    const v = readValue(src, skipWs(src, j + 1));
    if (v.bad) return v;
    if (v.open) return { open: "}" };
    nested.push({ path: k.key, value: v.value }, ...v.nested.map((e) => ({ path: [...k.key, ...e.path], value: e.value })));
    j = skipWs(src, v.i);
    if (src[j] === ",") j += 1;
  }
}

// `line` without a trailing comment (a `#` outside a one-line string).
function stripTomlComment(line) {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "#") return line.slice(0, i);
    if (line[i] === '"' || line[i] === "'") {
      const s = readValue(line, i);
      if (s.bad || s.open) return line;
      i = s.i - 1;
    }
  }
  return line;
}

// The key/value pairs of a TOML text, read line by line: [{path, value}], a
// string value decoded, any other kept as its text. Enough for a handful of keys:
// basic and literal strings, bare, quoted and dotted keys, comments, [table] and
// [[array]] headers, one-line inline tables (their keys too); a multi-line string
// is skipped, a multi-line array or inline table read to its end.
export function tomlEntries(text) {
  const entries = [];
  let table = [];
  const lines = String(text).replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let n = 0; n < lines.length; n += 1) {
    const line = stripTomlComment(lines[n]).trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      const array = line.startsWith("[[");
      const k = readKey(line, array ? 2 : 1);
      if (k && line.slice(skipWs(line, k.i)).startsWith(array ? "]]" : "]")) table = k.key;
      continue;
    }
    const k = readKey(line, 0);
    if (!k) continue;
    const eq = skipWs(line, k.i);
    if (line[eq] !== "=") continue;
    let src = line;
    let v = readValue(src, skipWs(src, eq + 1));
    while (v.open && n + 1 < lines.length) {
      n += 1;
      if (v.open === '"""' || v.open === "'''") {
        if (lines[n].includes(v.open)) v = { value: "", nested: [] };
        continue;
      }
      src += `\n${stripTomlComment(lines[n])}`;
      v = readValue(src, skipWs(src, eq + 1));
    }
    if (v.bad || v.open) continue;
    const at = [...table, ...k.key];
    entries.push({ path: at, value: v.value }, ...v.nested.map((e) => ({ path: [...at, ...e.path], value: e.value })));
  }
  return entries;
}

// Codex 0.166's mode keys and the values that keep its default mode (on-request
// approvals in a workspace sandbox, the user reviewing each approval): an
// allowlist, so a value this version adds (a granular approval_policy table,
// auto_review, a user-defined permissions profile) is refused, not missed.
export const CODEX_DEFAULT_MODE = Object.freeze({
  approval_policy: Object.freeze(["on-request"]),
  sandbox_mode: Object.freeze(["workspace-write", "read-only"]),
  default_permissions: Object.freeze([":workspace", ":read-only"]),
  approvals_reviewer: Object.freeze(["user"]),
});
// requirements.toml's allowed_* lists: a default each must still allow (Codex
// falls back to another value when requirements disallow the default).
const CODEX_REQUIRED = Object.freeze({
  allowed_approval_policies: CODEX_DEFAULT_MODE.approval_policy,
  allowed_sandbox_modes: CODEX_DEFAULT_MODE.sandbox_mode,
  allowed_approvals_reviewers: CODEX_DEFAULT_MODE.approvals_reviewer,
  allowed_permission_profiles: CODEX_DEFAULT_MODE.default_permissions,
});
const tomlStrings = (value) => [...String(value).matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]);

// A Codex config layer's text -> what in it leaves Codex's default mode: each mode
// key at its top level and in the profile a top-level `profile` selects (as a
// value, an inline table or a [table]); for requirements.toml (`requirements`),
// default_permissions and the allowed_* lists.
export function codexModeProblems(text, { requirements = false } = {}) {
  const entries = tomlEntries(text);
  const same = (a, b) => a.length === b.length && a.every((s, i) => s === b[i]);
  const get = (want) => entries.filter((e) => same(e.path, want)).at(-1)?.value;
  const table = (want) => entries.some((e) => e.path.length > want.length && same(e.path.slice(0, want.length), want));
  const problems = [];
  if (requirements) {
    const value = get(["default_permissions"]);
    if (value !== undefined && !CODEX_DEFAULT_MODE.default_permissions.includes(String(value))) problems.push(`default_permissions = ${JSON.stringify(String(value))}`);
    for (const [key, defaults] of Object.entries(CODEX_REQUIRED)) {
      const list = get([key]);
      if (list !== undefined && !tomlStrings(list).some((v) => defaults.includes(v))) problems.push(`${key} = ${list} (it disallows ${defaults.join(" and ")})`);
    }
    return problems;
  }
  const profile = get(["profile"]);
  const scopes = [[[], ""]];
  if (typeof profile === "string" && profile) scopes.push([["profiles", profile], `profile ${JSON.stringify(profile)} (selected by its top-level profile): `]);
  for (const [prefix, where] of scopes) {
    for (const [key, defaults] of Object.entries(CODEX_DEFAULT_MODE)) {
      const value = get([...prefix, key]);
      if (table([...prefix, key])) problems.push(`${where}${key} as a table`);
      else if (value !== undefined && !defaults.includes(String(value))) problems.push(`${where}${key} = ${JSON.stringify(String(value))}`);
    }
  }
  return problems;
}

// The system layers Codex 0.166 reads besides $CODEX_HOME/config.toml.
export const CODEX_SYSTEM_DIR = "/etc/codex";

// `file`'s text, null when it does not exist, or {error}.
function readConfig(file) {
  try {
    return fsSync.readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? null : { error: `${file} is unreadable (${error.code || error.message}), so its mode cannot be checked` };
  }
}

// What in the CLI's own config would leave its default mode -> problems. Read-only.
//   - Codex: $CODEX_HOME/config.toml (~/.codex), then the system layers
//     (<systemDir>/config.toml, managed_config.toml, requirements.toml);
//   - Cursor: the permissions.allow of ~/.claude/settings.json, which
//     cursor-agent merges into its own allowlist (its "default allowlist" would
//     auto-approve those commands). Its cli-config.json is replaced by a copy
//     (writeCursorConfig).
export function modeConfigProblems(kind, env, { home = env.HOME || os.homedir(), systemDir = CODEX_SYSTEM_DIR } = {}) {
  const problems = [];
  if (kind === "codex") {
    const codexHome = String(env.CODEX_HOME ?? "").trim() ? path.resolve(env.CODEX_HOME) : path.join(home, ".codex");
    const layers = [[path.join(codexHome, "config.toml"), false], [path.join(systemDir, "config.toml"), false], [path.join(systemDir, "managed_config.toml"), false], [path.join(systemDir, "requirements.toml"), true]];
    for (const [file, requirements] of layers) {
      const text = readConfig(file);
      if (text?.error) problems.push(text.error);
      else if (text !== null) problems.push(...codexModeProblems(text, { requirements }).map((problem) => `${file} sets ${problem}`));
    }
  }
  if (kind === "cursor") {
    const file = path.join(home, ".claude", "settings.json");
    const text = readConfig(file);
    if (text?.error) return [text.error];
    let json = null;
    try {
      json = text === null ? null : JSON.parse(text);
    } catch {
      /* cursor-agent cannot parse it either: nothing of it is merged */
    }
    const allow = json?.permissions?.allow;
    if (Array.isArray(allow) && allow.length) {
      problems.push(`${file} has ${plural(allow.length, "permissions.allow rule", "permissions.allow rules")}, which cursor-agent merges into its allowlist (each auto-approves what it names)`);
    }
  }
  return problems;
}

// The user config cursor-agent loads from $HOME whatever CURSOR_CONFIG_DIR says
// -> notes: ~/.cursor's hooks.json, mcp.json and rules, and Claude's user hooks
// (~/.claude/settings.json; a PreToolUse hook runs as Cursor's preToolUse, which
// may answer a permission prompt). Event names only.
export function cursorHomeNotes(home) {
  const notes = [];
  const events = (file) => {
    const text = readConfig(file);
    if (text === null || text?.error) return null;
    try {
      const hooks = JSON.parse(text)?.hooks;
      return hooks && typeof hooks === "object" ? Object.keys(hooks).sort() : [];
    } catch {
      return null;
    }
  };
  const cursorHooks = events(path.join(home, ".cursor", "hooks.json"));
  const claudeHooks = events(path.join(home, ".claude", "settings.json"));
  if (cursorHooks?.length) notes.push(`~/.cursor/hooks.json registers ${cursorHooks.join(", ")}; they run in the recording`);
  if (claudeHooks?.length) notes.push(`~/.claude/settings.json registers Claude hooks ${claudeHooks.join(", ")}; cursor-agent runs them too (a PreToolUse hook that answers a permission prompt skips its dialog)`);
  const loaded = ["mcp.json", "rules"].filter((name) => fsSync.existsSync(path.join(home, ".cursor", name)));
  if (loaded.length) notes.push(`~/.cursor/${loaded.join(" and ~/.cursor/")} load${loaded.length === 1 ? "s" : ""} too (only cli-config.json is replaced)`);
  return notes;
}

// Cursor's config dir as cursor-agent resolves it (../cursor-config/dist/paths.js).
export function cursorConfigDir(env, home = os.homedir()) {
  const dir = String(env.CURSOR_CONFIG_DIR ?? "").trim();
  if (dir) return path.resolve(dir);
  const xdg = String(env.XDG_CONFIG_HOME ?? "").trim();
  return xdg ? path.join(xdg, "cursor") : path.join(home, ".cursor");
}

// The cli-config.json keys that set Cursor's approval and sandbox mode.
export const CURSOR_MODE_KEYS = Object.freeze(["approvalMode", "sandbox", "autoAcceptWebSearch", "runEverythingSettingsPromptStreak", "runEverythingSettingsPromptCooldownUntilMs", "showSandboxIntro"]);
// The user's cli-config.json text (null: none) -> the copy a recording runs with.
export function cursorDefaultConfig(text) {
  const json = text === null ? { version: 1 } : JSON.parse(text);
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("not a JSON object");
  const copy = { ...json };
  for (const key of CURSOR_MODE_KEYS) delete copy[key];
  copy.permissions = { allow: [], deny: [] };
  return copy;
}

// <tmp>/cursor-config/cli-config.json from the user's (read-only) -> {dir} or {error}.
function writeCursorConfig(env, tmp) {
  const source = path.join(cursorConfigDir(env, env.HOME || os.homedir()), "cli-config.json");
  let text = null;
  try {
    text = fsSync.readFileSync(source, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") return { error: `${source} is unreadable (${error.code || error.message})` };
  }
  let config;
  try {
    config = cursorDefaultConfig(text);
  } catch (error) {
    return { error: `${source}: ${error.message}` };
  }
  const dir = path.join(tmp, "cursor-config");
  fsSync.mkdirSync(dir, { mode: 0o700 });
  fsSync.writeFileSync(path.join(dir, "cli-config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { dir };
}

// ------------------------------------------------------------------ escapes: the stream's text

const ABORTS_CSI = new Set([0x18, 0x1a, 0x1b]);

// A string sequence's payload from `from` -> [payloadEnd, spanEnd]: ST (ESC \ or
// 0x9c), CAN/SUB, BEL for an OSC; another ESC ends it before itself.
function stringEnd(s, from, bel) {
  for (let j = from; j < s.length; j += 1) {
    const code = s.charCodeAt(j);
    if ((bel && code === 0x07) || code === 0x9c || code === 0x18 || code === 0x1a) return [j, j + 1];
    if (code === 0x1b) return s[j + 1] === "\\" ? [j, j + 2] : [j, j];
  }
  return [s.length, s.length];
}

// A CSI's end from its parameters at `from` -> {end, join}: an SGR (final m, no
// control executed inside it) joins the text around it; any other CSI parts it.
function csiEnd(s, from) {
  let j = from;
  let executed = false;
  while (j < s.length) {
    const code = s.charCodeAt(j);
    if (code >= 0x20 && code <= 0x3f) j += 1;
    else if (code === 0x7f || (code < 0x20 && !ABORTS_CSI.has(code))) {
      executed = true;
      j += 1;
    } else break;
  }
  const final = s.charCodeAt(j);
  if (final >= 0x40 && final <= 0x7e) return { end: j + 1, join: !executed && s[j] === "m" };
  return { end: j, join: false };
}

const stringSpan = (s, start, from, bel) => {
  const [to, end] = stringEnd(s, from, bel);
  return { start, end, join: true, payload: [from, to] };
};

// xterm's ESCAPE and ESCAPE_INTERMEDIATE states execute a C0 control (CAN, SUB
// and ESC aside: they abort) and ignore DEL without leaving: such a char belongs
// to the sequence (and, executed, parts the text around it).
const inEscape = (code) => code === 0x7f || (code < 0x20 && !ABORTS_CSI.has(code));

function escSpan(s, i) {
  let j = i + 1;
  while (j < s.length && inEscape(s.charCodeAt(j))) j += 1;
  const executed = j > i + 1;
  const next = s.charCodeAt(j);
  if (next === 0x5b) {
    const csi = csiEnd(s, j + 1);
    return { start: i, end: csi.end, join: csi.join && !executed };
  }
  if (next === 0x5d) return { ...stringSpan(s, i, j + 1, true), join: !executed };
  if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) return { ...stringSpan(s, i, j + 1, false), join: !executed };
  if (next >= 0x20 && next <= 0x2f) {
    // ESC with intermediates (a charset designation, ESC ( B of sgr0): joins.
    let k = j;
    let ran = executed;
    while (k < s.length) {
      const code = s.charCodeAt(k);
      if (code >= 0x20 && code <= 0x2f) k += 1;
      else if (inEscape(code)) {
        ran = true;
        k += 1;
      } else break;
    }
    if (k < s.length && s.charCodeAt(k) >= 0x30 && s.charCodeAt(k) <= 0x7e) k += 1;
    return { start: i, end: k, join: !ran };
  }
  if (next >= 0x30 && next <= 0x7e) return { start: i, end: j + 1, join: !executed && "=>\\".includes(s[j]) };
  // A printable past ASCII (0xa0 up) is a parse error there: xterm drops it with the ESC.
  if (next >= 0xa0) return { start: i, end: j + String.fromCodePoint(s.codePointAt(j)).length, join: false };
  // CAN, SUB, ESC, a C1 control or the end: the ESC ends here (the next one is read on its own).
  return { start: i, end: j, join: false };
}

function c1Span(s, i, code) {
  if (code === 0x9b) return { start: i, ...csiEnd(s, i + 1) };
  if (code === 0x9d) return stringSpan(s, i, i + 1, true);
  if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) return stringSpan(s, i, i + 1, false);
  return { start: i, end: i + 1, join: code === 0x9c };
}

// The escape sequences of `text`, in order -> [{start, end, join, payload?: [from, to]}].
export function escapeSpans(text) {
  const s = String(text);
  const spans = [];
  for (let i = 0; i < s.length;) {
    const code = s.charCodeAt(i);
    if (code !== 0x1b && (code < 0x80 || code > 0x9f)) {
      i += 1;
      continue;
    }
    const span = code === 0x1b ? escSpan(s, i) : c1Span(s, i, code);
    spans.push(span);
    i = Math.max(span.end, i + 1);
  }
  return spans;
}

// `text` without its escapes -> {parted, joined, map, joinedMap, payloads}:
// `parted` holds a "\0" where a parting sequence was and `map` takes each of its
// chars back to its offset in `text` (-1 for a "\0"); `joined` cuts every
// sequence out (`joinedMap` its offsets); `payloads` are the string sequences'
// [from, to].
export function textViews(text, spans = escapeSpans(text)) {
  const s = String(text);
  const map = new Int32Array(s.length + spans.length);
  const parted = [];
  const joined = [];
  let n = 0;
  let at = 0;
  const take = (from, to) => {
    if (to <= from) return;
    const piece = s.slice(from, to);
    parted.push(piece);
    joined.push(piece);
    for (let k = from; k < to; k += 1) map[n++] = k;
  };
  for (const span of spans) {
    take(at, span.start);
    if (!span.join) {
      parted.push("\0");
      map[n++] = -1;
    }
    at = Math.max(at, span.end);
  }
  take(at, s.length);
  const payloads = spans.filter((span) => span.payload && span.payload[1] > span.payload[0]).map((span) => span.payload);
  const partedMap = map.subarray(0, n);
  return { parted: parted.join(""), joined: joined.join(""), map: partedMap, joinedMap: partedMap.filter((k) => k >= 0), payloads };
}

// The texts a reader of `stream` sees: parted, joined and each payload.
export function streamTexts(stream) {
  const s = String(stream);
  const spans = escapeSpans(s);
  if (!spans.length) return [s];
  const views = textViews(s, spans);
  return [views.parted, views.joined, ...views.payloads.map(([from, to]) => s.slice(from, to))];
}

// `text` with each run of %XX decoded (UTF-8; a bad byte as U+FFFD).
export function percentDecoded(text) {
  return String(text).replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8"));
}
// Other readings of plain `text` a checker must see too: percent-decoded (a URI's
// `%20Name`, `%40`) and with each backslash escape (`\n`, `\t`, `\u001b`) read as
// a break, so a word right after one is a word.
export function decodedViews(text) {
  const s = String(text);
  const views = [];
  if (/%[0-9A-Fa-f]{2}/.test(s)) views.push(percentDecoded(s));
  if (/\\(?:[A-Za-z]|u[0-9A-Fa-f]{4})/.test(s)) views.push(s.replace(/\\(?:u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|[A-Za-z])/g, " "));
  return views;
}
// Every text a reader of `stream` sees, each decoded reading of them too.
export function readerTexts(stream) {
  return streamTexts(stream).flatMap((view) => [view, ...decodedViews(view)]);
}

// ------------------------------------------------------------------ identity + scrub

const NOT_A_USER = new Set(["runner", "root", "user"]);
const NAME_STOPWORDS = new Set(["the", "and", "org", "inc", "llc", "ltd", "team", "company", "corp", "organization", "organisation", "personal", "account", "workspace"]);
const FICTION_DOMAIN = /@(?:example\.(?:com|org|net)|[a-z0-9.-]*\.test|[a-z0-9.-]*\.example|acme\.[a-z]+|e+\.ex)$/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const FICTION_UUID = /^00000000-0000-4000-8000-\d{12}$/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const LONG_HEX = /[0-9a-f]{32,}/gi;
const MAC_TMP = /(?:\/private)?\/var\/folders\/[A-Za-z0-9_+-]+\/[A-Za-z0-9_+-]+(?:\/T(?![A-Za-z0-9]))?/g;
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const slug = (p) => p.replace(/[^A-Za-z0-9]/g, "-");

// `seq`'s letters over `text`'s letters, case kept; digits -> 0; the rest kept.
function lettersLike(text, seq) {
  let i = 0;
  return text.replace(/[A-Za-z]/g, (c) => {
    const f = seq[i++ % seq.length];
    return c === c.toUpperCase() ? f.toUpperCase() : f;
  }).replace(/[0-9]/g, "0");
}
const fill = (head, length, pad = "x") => (head.length >= length ? head.slice(0, length) : head + pad.repeat(length - head.length));
function fictionDomain(length) {
  if (length === 11) return "example.com";
  if (length >= 7) return `${fill("example", length - 5)}.test`;
  return `${"e".repeat(Math.max(1, length - 3))}.ex`.slice(-length);
}
// A same-length fiction of one sensitive string.
export function fictionFor(text, kind) {
  const n = text.length;
  switch (kind) {
    case "home":
      return n >= 9 ? `/home/${fill("adalovelace", n - 6)}` : lettersLike(text, "adalovelace");
    case "tmp":
      return n >= 10 ? `/tmp/${fill("acme-rec-", n - 5)}` : fill("acme", n);
    case "user":
    case "name":
      return lettersLike(text, "adalovelace");
    case "host":
      return lettersLike(text, "acmelaptop");
    case "org":
      return lettersLike(text, "acmecorp");
    case "email": {
      const at = text.lastIndexOf("@");
      return `${lettersLike(text.slice(0, at), "adalovelace")}@${fictionDomain(n - at - 1)}`;
    }
    default:
      return fill("x", n);
  }
}

// The strings that identify this machine and its user -> [{text, kind}]; read-only.
export function collectIdentity({
  env = process.env, home = os.homedir(), username = safeUsername(), hostname = os.hostname(), platform = process.platform,
  readText = (file) => fsSync.readFileSync(file, "utf8"), run = defaultRun,
} = {}) {
  const out = [];
  const add = (text, kind) => {
    if (typeof text !== "string") return;
    const value = text.trim();
    if (value.length < 3 || out.some((e) => e.text === value)) return;
    out.push({ text: value, kind });
  };
  const addName = (name) => {
    if (typeof name !== "string") return;
    add(name, "name");
    for (const word of name.split(/[\s,.]+/)) if (word.length >= 3 && !NAME_STOPWORDS.has(word.toLowerCase())) add(word, "name");
  };
  for (const h of [home, env.HOME]) {
    if (typeof h === "string" && path.isAbsolute(h) && h.length > 1) {
      add(h, "home");
      add(realOr(h), "home");
    }
  }
  for (const u of [username, env.USER, env.LOGNAME]) if (typeof u === "string" && !NOT_A_USER.has(u.toLowerCase())) add(u, "user");
  if (hostname) {
    add(hostname, "host");
    add(hostname.split(".")[0], "host");
  }
  addName(run("git", ["config", "--global", "--get", "user.name"]));
  add(run("git", ["config", "--global", "--get", "user.email"]), "email");
  if (platform === "darwin") addName(run("id", ["-F"]));
  accountIdentity({ env, home, readText, add, addName });
  return out;
}

// The logged-in Claude and Cursor accounts (their own config files; read-only).
function accountIdentity({ env, home, readText, add, addName }) {
  const readJson = (file) => {
    try {
      return JSON.parse(readText(file));
    } catch {
      return null;
    }
  };
  const claudeFiles = [env.CLAUDE_CONFIG_DIR && path.join(env.CLAUDE_CONFIG_DIR, ".claude.json"), path.join(home, ".claude.json")].filter(Boolean);
  for (const file of claudeFiles) {
    const account = readJson(file)?.oauthAccount;
    if (!account || typeof account !== "object") continue;
    add(account.emailAddress, "email");
    addName(account.displayName);
    add(account.organizationName, "org");
  }
  const cursor = readJson(path.join(cursorConfigDir(env, home), "cli-config.json"))?.authInfo;
  if (cursor && typeof cursor === "object") {
    add(cursor.email, "email");
    addName(cursor.displayName);
  }
}

function safeUsername() {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
}

function defaultRun(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env: gitlessEnv(process.env) }).trim();
  } catch {
    return "";
  }
}

const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES"];
const gitlessEnv = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !GIT_LOCATION_ENV.includes(key)));

// A scrubber over `identity` ([{text, kind}]) and the run's temp paths (see the
// header): scrub(text) replaces each with a same-length fiction, character for
// character over the text between escapes; residue(text) lists the kinds still in
// any text a reader of it sees. The UUID map is shared across every text it scrubs.
export function createScrubber(identity, { tmpPaths = [] } = {}) {
  const rules = [];
  const literal = (from, to) => {
    if (from && from.toLowerCase() !== to.toLowerCase() && !rules.some((r) => r.from === from)) rules.push({ from, to, re: new RegExp(escapeRe(from), "gi"), kind: "path" });
  };
  for (const p of tmpPaths) {
    const to = fictionFor(p, "tmp");
    literal(p, to);
    literal(slug(p), slug(to));
  }
  for (const { text, kind } of identity) {
    if (kind === "home") {
      const to = fictionFor(text, "home");
      literal(text, to);
      literal(slug(text), slug(to));
      continue;
    }
    // A word starts after a non-word char, or right after a %XX or a backslash
    // escape (`%20Name`, a JSON `\nName`), whose last char is a letter or digit.
    const head = /[A-Za-z0-9]/.test(text[0]) ? "(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2})|(?<=\\\\[A-Za-z]))" : "";
    const tail = /[A-Za-z0-9]/.test(text.at(-1)) ? "(?![A-Za-z0-9])" : "";
    rules.push({ from: text, to: fictionFor(text, kind), re: new RegExp(`${head}${escapeRe(text)}${tail}`, "gi"), kind, caseLike: true });
  }
  rules.sort((a, b) => b.from.length - a.from.length);
  const uuids = new Map();
  const hexes = new Map();
  const caseLike = (to, match) => [...to].map((c, i) => (match[i] && match[i] !== match[i].toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
  const same = (fn) => (m) => {
    const to = fn(m);
    if (to.length !== m.length) throw new Error(`scrub: a ${m.length}-char match got a ${to.length}-char fiction`);
    return to;
  };
  // Every rule over plain text, each replacement exactly as long as its match.
  function applyRules(text) {
    let out = text;
    for (const rule of rules) out = out.replace(rule.re, same((m) => (rule.caseLike ? caseLike(rule.to, m) : rule.to)));
    out = out.replace(MAC_TMP, same((m) => fictionFor(m, "tmp")));
    out = out.replace(UUID, same((m) => {
      if (FICTION_UUID.test(m)) return m;
      const key = m.toLowerCase();
      if (!uuids.has(key)) uuids.set(key, `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, "0")}`);
      return uuids.get(key);
    }));
    out = out.replace(EMAIL, same((m) => (FICTION_DOMAIN.test(m) ? m : fictionFor(m, "email"))));
    out = out.replace(LONG_HEX, same((m) => {
      if (/^0+[0-9]*$/.test(m)) return m;
      const key = m.toLowerCase();
      if (!hexes.has(key)) hexes.set(key, String(hexes.size + 1).padStart(m.length, "0"));
      return hexes.get(key).slice(-m.length).padStart(m.length, "0");
    }));
    return out;
  }
  // The edits that scrubbing `view` (a text view of a stream) makes, onto `edits`
  // at the stream offsets `map` gives.
  function viewEdits(view, map, edits) {
    const out = applyRules(view);
    for (let k = 0; k < out.length; k += 1) {
      if (out[k] === view[k]) continue;
      if (map[k] < 0) throw new Error("scrub: a replacement landed on an escape sequence");
      edits.set(map[k], out[k]);
    }
  }
  const applyEdits = (s, edits) => {
    if (!edits.size) return s;
    const parts = [];
    let at = 0;
    for (const offset of [...edits.keys()].sort((a, b) => a - b)) {
      parts.push(s.slice(at, offset), edits.get(offset));
      at = offset + 1;
    }
    parts.push(s.slice(at));
    return parts.join("");
  };
  // Two passes over the stream's text: parted (a string split by a cursor move,
  // each piece on its own), then joined (a string split by an SGR or across the
  // cut); each string sequence's payload is its own run.
  function scrub(text) {
    let s = String(text);
    if (!escapeSpans(s).length) return applyRules(s);
    for (const pass of ["parted", "joined"]) {
      const views = textViews(s);
      const edits = new Map();
      viewEdits(views[pass], pass === "parted" ? views.map : views.joinedMap, edits);
      if (pass === "parted") {
        for (const [from, to] of views.payloads) {
          const payload = s.slice(from, to);
          const scrubbed = applyRules(payload);
          for (let k = 0; k < scrubbed.length; k += 1) if (scrubbed[k] !== payload[k]) edits.set(from + k, scrubbed[k]);
        }
      }
      s = applyEdits(s, edits);
    }
    return s;
  }
  // The kinds of sensitive text still in plain `text`.
  function detect(text, found) {
    for (const rule of rules) {
      rule.re.lastIndex = 0;
      if (rule.re.test(text)) found.add(rule.kind === "path" ? "a temp or home path" : `the ${rule.kind}`);
    }
    if ((text.match(UUID) || []).some((m) => !FICTION_UUID.test(m))) found.add("a UUID");
    if ((text.match(EMAIL) || []).some((m) => !FICTION_DOMAIN.test(m))) found.add("an email");
    if (new RegExp(MAC_TMP.source).test(text)) found.add("a temp path");
    if ((text.match(LONG_HEX) || []).some((m) => !/^0+[0-9]*$/.test(m))) found.add("a hex id");
  }
  // The kinds of sensitive text still in `text` (after a scrub: none), read the
  // way a reader of the stream would: each of readerTexts(text).
  function residue(text) {
    const found = new Set();
    for (const view of readerTexts(text)) detect(view, found);
    return [...found];
  }
  return { scrub, residue, uuids, rules };
}

// ------------------------------------------------------------------ fixture text

export function castText({ width, height, env, events }) {
  const header = { version: 2, width, height, env };
  return `${[header, ...events.map((e) => [e.t, "o", e.data])].map((line) => JSON.stringify(line)).join("\n")}\n`;
}

const inline = (object) => `{${Object.entries(object).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(", ")}}`;
// The seed generator's layout (one point per line), plus castSha256.
export function expectText({ agent, version, scenario, recorded, source, castHash, timeline }) {
  const head = { agent, version, scenario, recorded, synthetic: false, source, castSha256: castHash };
  const fields = Object.entries(head).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)},`);
  return `{\n${fields.join("\n")}\n  "timeline": [\n${timeline.map((p) => `    ${inline(p)}`).join(",\n")}\n  ]\n}\n`;
}

// ------------------------------------------------------------------ self-check

// dir -> sorted entry names, or null (missing or unreadable). Names only.
export function spoolSnapshot(dirs) {
  return new Map(dirs.map((dir) => [dir, listNames(dir)]));
}

function listNames(dir) {
  try {
    return fsSync.readdirSync(dir).sort();
  } catch {
    return null;
  }
}

// A regular file's first `limit` bytes as text, or null (gone, not a file, unreadable).
function readBounded(file, limit = SPOOL_READ_LIMIT) {
  let fd;
  try {
    fd = fsSync.openSync(file, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0));
    const stat = fsSync.fstatSync(fd);
    if (!stat.isFile()) return null;
    const buf = Buffer.alloc(Math.min(stat.size, limit));
    const got = fsSync.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, got).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fsSync.closeSync(fd);
  }
}

// Watches `dirs` (read-only) for new entries: start() takes the baseline, then a
// listing every `intervalMs`; each new entry is read while it lasts, until a read
// is non-empty. entries() -> [{dir, name, read, texts, present}].
export function createSpoolWatcher(dirs, { intervalMs = SPOOL_POLL_MS, list = listNames, read = readBounded } = {}) {
  const baseline = new Map();
  const seen = new Map();
  let timer = null;
  function poll() {
    for (const dir of dirs) {
      const names = list(dir);
      const base = baseline.get(dir) || new Set();
      const now = new Set(names || []);
      for (const entry of seen.values()) if (entry.dir === dir) entry.present = now.has(entry.name);
      for (const name of now) {
        if (base.has(name)) continue;
        const key = `${dir}\0${name}`;
        let entry = seen.get(key);
        if (!entry) {
          entry = { dir, name, read: false, texts: [], present: true };
          seen.set(key, entry);
        }
        if (entry.texts.some(Boolean)) continue;
        const text = read(path.join(dir, name));
        if (text === null) continue;
        entry.read = true;
        if (!entry.texts.includes(text)) entry.texts.push(text);
      }
    }
  }
  return {
    start() {
      for (const dir of dirs) baseline.set(dir, new Set(list(dir) || []));
      timer = setInterval(poll, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      poll();
    },
    poll,
    entries: () => [...seen.values()],
  };
}

export function logSnapshot(files) {
  return new Map(files.map((file) => {
    try {
      return [file, fsSync.statSync(file).size];
    } catch {
      return [file, null];
    }
  }));
}

// The lines `file` gained since `size` (all of it when it shrank). Read-only, bounded.
function gainedLines(file, size) {
  let fd;
  try {
    fd = fsSync.openSync(file, "r");
    const end = fsSync.fstatSync(fd).size;
    const from = size === null || end < size ? 0 : size;
    const length = Math.min(end - from, 64 * 1024 * 1024);
    if (length <= 0) return [];
    const buf = Buffer.alloc(length);
    fsSync.readSync(fd, buf, 0, length, end - length);
    return buf.toString("utf8").split("\n");
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fsSync.closeSync(fd);
  }
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// -> {problems, notes}. `watcher`: the spool watcher, stopped; `markers`: the
// run's session ids and temp dir spellings. Contents are never printed.
export async function selfCheck({ watcher, logFiles, logBefore, markers, settleMs = SPOOL_SETTLE_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const problems = [];
  const notes = [];
  const lower = markers.map((m) => m.toLowerCase()).filter(Boolean);
  const names = (text) => lower.some((m) => text.toLowerCase().includes(m));
  if (watcher.entries().some((e) => e.present && !e.texts.some(Boolean))) {
    await sleep(settleMs);
    watcher.poll();
  }
  const byDir = new Map();
  for (const entry of watcher.entries()) {
    if (!byDir.has(entry.dir)) byDir.set(entry.dir, []);
    byDir.get(entry.dir).push(entry);
  }
  for (const [dir, entries] of byDir) {
    const naming = entries.filter((e) => e.texts.some(names));
    const unread = entries.filter((e) => !e.texts.some(Boolean) && !naming.includes(e));
    const others = entries.length - naming.length - unread.length;
    if (naming.length) problems.push(`signal-spool ${dir}: ${plural(naming.length, "entry", "entries")} that appeared during the recording name${naming.length === 1 ? "s" : ""} the run's session or temp dir`);
    if (unread.length) notes.push(`${plural(unread.length, "signal-spool entry", "signal-spool entries")} in ${dir} came and went (or stayed empty) before ${unread.length === 1 ? "it" : "they"} could be read`);
    if (others) notes.push(`${plural(others, "signal-spool entry", "signal-spool entries")} in ${dir} during the recording ${others === 1 ? "was" : "were"} another session's (${others === 1 ? "it does" : "they do"} not name this run)`);
  }
  for (const file of logFiles) {
    const lines = gainedLines(file, logBefore.get(file) ?? null);
    const hits = lines.filter((line) => names(line)).length;
    if (hits) problems.push(`${file}: ${hits} line(s) it gained during the recording name the run's session or temp dir`);
  }
  return { problems, notes };
}

// Why the watched targets cannot back the self-check -> problems (refused).
// `explicit`: --spool-dir / --live-log named them, so each must exist.
export function targetProblems({ spoolDirs, logFiles }, { explicit = false } = {}) {
  const problems = [];
  const stat = (p) => {
    try {
      return fsSync.statSync(p);
    } catch {
      return null;
    }
  };
  if (explicit) for (const p of [...spoolDirs, ...logFiles]) if (!stat(p)) problems.push(`${p} (given) does not exist`);
  if (!spoolDirs.some((dir) => stat(dir)?.isDirectory())) {
    problems.push(`none of the signal-spool dirs it would watch exists (${spoolDirs.join(", ") || "none named"}): pass --spool-dir <the live state dir>/signal-spool, or set REPORT_VIEWER_SIGNAL_SPOOL_DIR`);
  }
  return problems;
}

// The live server's spool dirs and logs a recording checks (see the header). With
// no env naming them: both places a bare boot keeps state (config/paths.js
// resolveDefaultStateDir), `<checkout>/.logs` for the main checkout and this one,
// and the per-user default, all watched, so nothing else of them is read.
export function liveTargets(parentEnv, { home = os.homedir(), platform = process.platform, roots = [mainCheckoutRoot(), ROOT] } = {}) {
  const logsIn = (dir) => ["launchd.out.log", "launchd.err.log"].map((name) => path.join(dir, name));
  const spool = parentEnv.REPORT_VIEWER_SIGNAL_SPOOL_DIR || parentEnv.SCRIPTORIUM_SIGNAL_SPOOL_DIR;
  if (typeof spool === "string" && path.isAbsolute(spool)) return { spoolDirs: [spool], logFiles: logsIn(path.dirname(spool)) };
  const stateDirs = ["SCRIPTORIUM_STATE_DIR", "REPORT_VIEWER_STATE_DIR"].map((key) => parentEnv[key]).filter((dir) => typeof dir === "string" && path.isAbsolute(dir));
  if (!stateDirs.length) {
    for (const rootDir of roots.filter(Boolean)) stateDirs.push(path.join(rootDir, ".logs"));
    const xdg = typeof parentEnv.XDG_STATE_HOME === "string" && path.isAbsolute(parentEnv.XDG_STATE_HOME) ? parentEnv.XDG_STATE_HOME : null;
    stateDirs.push(platform === "darwin" ? path.join(home, "Library", "Application Support", "scriptorium") : path.join(xdg || path.join(home, ".local", "state"), "scriptorium"));
  }
  const unique = [...new Set(stateDirs.map((dir) => path.resolve(dir)))];
  return { spoolDirs: unique.map((dir) => path.join(dir, "signal-spool")), logFiles: unique.flatMap(logsIn) };
}

function mainCheckoutRoot() {
  try {
    const common = execFileSync("git", ["-C", ROOT, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], env: gitlessEnv(process.env),
    }).trim();
    return path.basename(common) === ".git" ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ hooks

const CAPTURE_HOOK = `#!/bin/sh
# record-agent-fixture: one hook payload (stdin) per file, in arrival order.
d="$1"
e="$2"
f="$(mktemp "$d/p.XXXXXXXX")" || exit 0
cat > "$f" 2>/dev/null
printf '%s\\t%s\\n' "$e" "\${f##*/}" >> "$d/index.tsv"
exit 0
`;

// The app's own hook registration for `kind`, rendered (pure) for a nominal bin dir.
function appHookFiles() {
  const paths = viewerPaths("/nonexistent/.viewer-bin", { realAgent: "", nodeExecPath: process.execPath, locale: "en_US.UTF-8" });
  const files = renderViewerBinFiles({ paths });
  const text = (abs) => files.get(path.relative(paths.binDir, abs))?.text ?? "";
  return { claude: text(paths.claudeSettings), codex: text(paths.codexWrapper) };
}

// The CLI's argv for `kind` with hooks captured under `tmp`.
export function agentArgv(kind, { tmp, statusline = null, extraArgs = [] }) {
  const hooksDir = path.join(tmp, "hooks");
  const capture = (event) => `${shellQuote(path.join(tmp, "capture-hook"))} ${shellQuote(hooksDir)} ${event}`;
  const files = appHookFiles();
  if (kind === "claude") {
    const appHooks = JSON.parse(files.claude).hooks;
    const hooks = {};
    for (const event of claudeHookEvents(files.claude)) {
      hooks[event] = appHooks[event].map((group) => ({
        ...group,
        hooks: group.hooks.map((hook) => ({ ...hook, command: capture(event) })),
      }));
    }
    const settings = { hooks, ...(statusline ? { statusLine: { type: "command", command: shellQuote(statusline) } } : {}) };
    const argv = ["--settings", path.join(tmp, "capture.json"), "--setting-sources", "project,local", "--permission-mode", "default", ...extraArgs];
    return { argv, settings, events: Object.keys(hooks) };
  }
  if (kind === "codex") {
    const events = codexHookEvents(files.codex);
    const hooks = events.map((event) => codexCommandHook(event, event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase(), capture(event)));
    const state = `hooks.state={${hooks.map(({ hookKey, trustedHash }) => `${JSON.stringify(hookKey)}={trusted_hash="${trustedHash}"}`).join(",")}}`;
    const configs = ["notify=[]", "check_for_update_on_startup=false", ...hooks.map((h) => h.hookConfig), state];
    return { argv: [...configs.flatMap((c) => ["-c", c]), ...extraArgs], settings: null, events };
  }
  return { argv: [...extraArgs], settings: null, events: [] };
}

// <tmp>/hooks -> [{event, text}] in arrival order.
function readHooks(hooksDir) {
  let index;
  try {
    index = fsSync.readFileSync(path.join(hooksDir, "index.tsv"), "utf8");
  } catch {
    return [];
  }
  return index.split("\n").filter(Boolean).map((line) => {
    const [event, name] = line.split("\t");
    let text = "";
    try {
      text = fsSync.readFileSync(path.join(hooksDir, path.basename(name || "")), "utf8");
    } catch {
      /* a payload file that vanished: an empty payload */
    }
    return { event: /^[A-Za-z]+$/.test(event) ? event : "Unknown", text };
  });
}

// ------------------------------------------------------------------ teardown

const PS_ENV = Object.freeze({ PATH: "/bin:/usr/bin", LC_ALL: "C" });
const PS_ARGS = Object.freeze(["-A", "-o", "pid=,ppid=,pgid=,lstart="]);

// `ps -A -o pid=,ppid=,pgid=,lstart=` -> [{pid, ppid, pgid, start}].
export function parsePs(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[4] });
  }
  return rows;
}

// `root` and every process below it in `rows`.
export function treeOf(rows, root) {
  const children = new Map();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const out = rows.filter((row) => row.pid === root);
  const seen = new Set(out.map((row) => row.pid));
  for (let i = 0; i < out.length; i += 1) {
    for (const child of children.get(out[i].pid) || []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
    }
  }
  return out;
}

const psSync = () => {
  const res = spawnSync("ps", PS_ARGS, { encoding: "utf8", env: PS_ENV, timeout: 10000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return res.status === 0 ? parsePs(res.stdout) : [];
};
const psAsync = () => new Promise((resolve) => {
  execFile("ps", PS_ARGS, { encoding: "utf8", env: PS_ENV, timeout: 10000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve(error ? [] : parsePs(stdout)));
});

// The groups a teardown never signals: 0, 1, this process's and each ancestor's
// (null when this process is not in `rows`: then none is signalled).
function sparedGroups(rows) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  if (!byPid.has(process.pid)) return null;
  const spared = new Set([0, 1]);
  for (let row = byPid.get(process.pid), hops = 0; row && hops < 256; row = byPid.get(row.ppid), hops += 1) {
    spared.add(row.pgid);
    if (row.pid <= 1) break;
  }
  return spared;
}

// The CLI's process tree, remembered while it runs (see the header).
export function createProcessTracker(rootPid, { intervalMs = TRACK_MS, ps = psSync, psLater = psAsync } = {}) {
  const seen = new Map();
  const groups = new Set();
  // pgid -> the start times of its leader (the process whose pid it is) seen in
  // any snapshot while the group was remembered.
  const leaders = new Map();
  let timer = null;
  let busy = false;
  const take = (rows) => {
    for (const row of treeOf(rows, rootPid)) {
      seen.set(`${row.pid}@${row.start}`, { pid: row.pid, start: row.start });
      groups.add(row.pgid);
    }
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    for (const pgid of groups) {
      const leader = byPid.get(pgid);
      if (!leader || leader.pgid !== pgid) continue;
      if (!leaders.has(pgid)) leaders.set(pgid, new Set());
      leaders.get(pgid).add(leader.start);
    }
  };
  // Whether a remembered group's number now belongs to someone else: a live
  // leader no snapshot saw. (A pid is not reused while its group lives, so a
  // group whose leader is gone is still the remembered one.)
  const reused = (pgid, live) => {
    const leader = live.get(pgid);
    return Boolean(leader && leader.pgid === pgid && !leaders.get(pgid)?.has(leader.start));
  };
  return {
    start() {
      timer = setInterval(() => {
        if (busy) return;
        busy = true;
        psLater().then(take, () => {}).finally(() => {
          busy = false;
        });
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    snapshot() {
      take(ps());
    },
    // SIGKILL every remembered process that is still the same one, then every
    // remembered group still the same one (sparedGroups never).
    kill() {
      const rows = ps();
      const live = new Map(rows.map((row) => [row.pid, row]));
      for (const { pid, start } of seen.values()) {
        if (pid === process.pid || live.get(pid)?.start !== start) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      const spared = sparedGroups(rows);
      if (!spared) return;
      for (const pgid of groups) {
        if (spared.has(pgid) || reused(pgid, live)) continue;
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    },
    // Whether `row` (a current ps row) is the CLI's: a remembered process, in a
    // remembered group, or below one of them in `rows`.
    owns(row, rows) {
      const byPid = new Map(rows.map((r) => [r.pid, r]));
      const mine = (r) => r && (seen.has(`${r.pid}@${r.start}`) || (groups.has(r.pgid) && !reused(r.pgid, byPid)));
      for (let r = row, hops = 0; r && r.pid > 1 && hops < 256; r = byPid.get(r.ppid), hops += 1) if (mine(r)) return true;
      return false;
    },
    remembered: () => ({ pids: [...seen.values()], groups: [...groups] }),
  };
}

// The pids whose cwd is under `dir` (lsof; best effort; never this process).
export function cwdHolders(dir) {
  const res = spawnSync("lsof", ["-t", "-a", "-d", "cwd", "+D", dir], {
    encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"], env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
  });
  return String(res.stdout || "").split("\n").map(Number).filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid);
}

function pkillDir(dir) {
  for (const form of new Set([dir, realOr(dir)])) spawnSync("pkill", ["-f", form], { stdio: "ignore", timeout: 10000 });
}

const killQuietly = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
};

// The cwd holders of the temp dir to kill -> {kill, spared} (pids): the CLI's
// (tracker.owns) and orphans (ppid 1: what the CLI left behind is reparented
// there; a shell a person cd'd into the dir has its terminal for a parent).
export function cwdKills(holders, rows, tracker) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const kill = [];
  const spared = [];
  for (const pid of holders) {
    const row = byPid.get(pid);
    if (!row) continue;
    if (row.ppid === 1 || tracker.owns(row, rows)) kill.push(pid);
    else spared.push(pid);
  }
  return { kill, spared };
}

// Every kill after the CLI's own: remembered processes and groups, the temp dir's
// argv holders (`pkill -f`, as probe-lib's exit sweep) and its cwd holders that
// are the CLI's (cwdKills). Synchronous (a crash handler runs it too). -> the
// cwd holders spared.
function finalKills(tracker, run) {
  tracker.kill();
  for (const dir of run.tmps) pkillDir(dir);
  const holders = cwdHolders(realOr(run.tmp));
  if (!holders.length) return [];
  const { kill, spared } = cwdKills(holders, psSync(), tracker);
  for (const pid of kill) killQuietly(pid, "SIGKILL");
  return spared;
}

// The teardown a crash or a signal runs, keyed by run (see main's handlers).
const activeTeardowns = new Set();
const TEARDOWN_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);

async function stopChild(child, exited) {
  const kill = (signal) => {
    for (const pid of [-child.pid, child.pid]) killQuietly(pid, signal);
  };
  if (!exited()) {
    kill("SIGHUP");
    const until = Date.now() + 1500;
    while (!exited() && Date.now() < until) await sleep(50);
  }
  kill("SIGKILL");
}

// ------------------------------------------------------------------ the recording

// A first run's onboarding counts as a login: the CLI has no config to record with.
const LOGIN_SCREENS = {
  claude: /Select login method|Please run \/login|Invalid API key|OAuth token (?:has )?expired|Choose the text style|Let's get started/i,
  codex: /Sign in with ChatGPT|Provide your own API key/i,
  cursor: /cursor-agent login|Press any key to (?:sign|log) in|Not logged in\b/i,
};
const HAZARDS = {
  claude: [{ re: /Do you want to use this API key\?/i, why: "Claude is asking whether to use an ANTHROPIC_API_KEY from the env: unset it (or answer once by hand), then record again" }],
  codex: [{ re: /\bUpdate now\b|Skip until next version/i, why: "Codex is offering to update itself: update or skip it by hand (codex in a terminal), then record again" }],
};
// A footer showing a mode other than the default (D6): Claude's mode labels after
// their symbols (⏵⏵ accept edits / auto mode / bypass permissions, ⏸ plan mode).
export const MODE_SCREENS = Object.freeze({
  claude: /(?:⏵⏵|⏸)\s*((?:accept edits|plan mode|auto mode|bypass permissions) on)\b/i,
});

// Lines [from, to) of `buf`, as rows and with soft-wrapped rows joined.
function bufferText(buf, from, to) {
  const rows = [];
  let joined = "";
  for (let y = from; y < to; y += 1) {
    const line = buf.getLine(y);
    const text = line?.translateToString(true) ?? "";
    rows.push(text);
    if (y > from && !line?.isWrapped) joined += "\n";
    joined += text;
  }
  return { rows: rows.join("\n"), joined };
}

// The viewport -> {text: its rows, joined: soft-wrapped rows joined}.
function screenText(term) {
  const buf = term.buffer.active;
  const view = bufferText(buf, buf.viewportY, buf.viewportY + term.rows);
  return { text: view.rows, joined: view.joined };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The step machine over the frames `io` produces (see the header). `io`: {frames,
// write(text), finished(), fail(code, message), done(), say, display}. Returns
// {timeline, onFrame(idx), onTick(now, {lastOutputAt, eventCount, exited})}.
export function createStepEngine({ steps, kind, io }) {
  const { frames, say, display } = io;
  const timeline = [];
  const state = { i: 0, phase: "seek", minIndex: 0, startedAt: Date.now(), match: null };
  const matches = (step, frame) => step.until.test(frame.text) && !(step.unless && step.unless.test(frame.text));
  const onCrash = (error) => io.fail(EXIT.failed, `the step engine failed: ${error?.message || error}`);

  function startStep(i, minIndex) {
    state.i = i;
    state.phase = i >= steps.length ? "done" : "seek";
    state.minIndex = minIndex;
    state.startedAt = Date.now();
    state.match = null;
    if (state.phase === "done") setTimeout(() => io.done(), TAIL_MS);
  }

  async function typeParts(step) {
    for (const [n, part] of step.send.entries()) {
      if (n > 0) await sleep(step.sendGapMs);
      if (io.finished()) return;
      if (step.typeDelayMs <= 0) {
        io.write(part);
        continue;
      }
      for (const ch of part) {
        io.write(ch);
        await sleep(step.typeDelayMs);
      }
    }
  }

  async function finalize(reason, changedAt = null) {
    const step = steps[state.i];
    const m = state.match;
    let point = step.at === "first" ? m.first : m.lastClean ?? m.last;
    const previous = timeline.at(-1)?.event ?? -1;
    if (point <= previous) point = m.last;
    if (step.expect) {
      if (point <= previous) return io.fail(EXIT.failed, `step ${step.index + 1} landed on event ${point}, not after the previous point (${previous})`);
      timeline.push({ event: point, state: step.expect, ...(step.footer ? { footer: step.footer } : {}) });
    }
    say(`  step ${step.index + 1}/${steps.length} ${step.expect ? `${step.expect} @${point}` : "matched"} (${reason})${step.note ? ` - ${step.note}` : ""}`);
    if (step.send.length) {
      state.phase = "sending";
      await typeParts(step);
      startStep(state.i + 1, frames.length);
      return undefined;
    }
    startStep(state.i + 1, changedAt ?? m.last + 1);
    if (changedAt !== null && state.phase === "seek") onFrame(changedAt);
    return undefined;
  }

  // The active step, and the optional ones it may skip to, against one frame.
  function seek(idx, frame) {
    if (idx < state.minIndex) return;
    let last = state.i;
    while (steps[last]?.optional && last + 1 < steps.length) last += 1;
    for (let c = state.i; c <= last; c += 1) {
      if (!matches(steps[c], frame)) continue;
      if (c !== state.i) say(`  step${c - state.i > 1 ? "s" : ""} ${state.i + 1}${c - state.i > 1 ? `-${c}` : ""} skipped (optional; step ${c + 1} matched first)`);
      state.i = c;
      state.phase = "settle";
      state.match = { first: idx, last: idx, lastClean: frame.sync ? null : idx, at: Date.now() };
      return;
    }
  }

  // Each frame in order: hazards, then the active step.
  function onFrame(idx) {
    if (io.finished()) return undefined;
    const frame = frames[idx];
    if (LOGIN_SCREENS[kind]?.test(frame.text)) {
      // The line that asks, scrubbed and redacted: Q-AGENT-LOGIN quotes it.
      const line = frame.text.split("\n").find((row) => LOGIN_SCREENS[kind].test(row)) ?? "";
      return io.fail(EXIT.login, `${kind} is asking for a login (Q-AGENT-LOGIN): log in by hand, then record again; the screen says: ${display(line.trim())}`);
    }
    for (const hazard of HAZARDS[kind] || []) if (hazard.re.test(frame.text)) return io.fail(EXIT.failed, hazard.why);
    const mode = MODE_SCREENS[kind]?.exec(frame.text);
    if (mode) return io.fail(EXIT.refused, `refused (D6: a recording runs ${kind} in its default permission mode), nothing written: the screen shows "${mode[1]}"`);
    if (state.phase === "seek") seek(idx, frame);
    else if (state.phase === "settle" && matches(steps[state.i], frame)) {
      state.match.last = idx;
      if (!frame.sync) state.match.lastClean = idx;
    } else if (state.phase === "settle") {
      state.phase = "finalizing";
      finalize("the screen moved on", idx).catch(onCrash);
    }
    return undefined;
  }

  function onTick(now, { lastOutputAt, eventCount, exited }) {
    const step = steps[state.i];
    const drawn = frames.length === eventCount;
    if (state.phase === "settle") {
      const quiet = now - lastOutputAt >= step.quietMs && drawn;
      if (quiet || now - state.match.at >= step.quietMaxMs) {
        state.phase = "finalizing";
        finalize(quiet ? "quiet" : "quietMaxMs").catch(onCrash);
      }
      return undefined;
    }
    if (state.phase !== "seek") return undefined;
    // The last screen is printed as its lines with soft-wrapped rows joined, so the
    // redaction sees a string that wraps at the right edge whole.
    const lastScreen = () => {
      const last = frames.at(-1);
      return display(last ? last.joined ?? last.text : "(nothing drawn)");
    };
    if (exited && drawn) {
      return io.fail(EXIT.failed, `${kind} exited (${exited.signal ? `signal ${exited.signal}` : `code ${exited.exitCode}`}) waiting for step ${state.i + 1}; the last screen (soft-wrapped rows joined):\n${lastScreen()}`);
    }
    if (now - state.startedAt <= step.timeoutMs) return undefined;
    if (step.optional) {
      say(`  step ${state.i + 1} skipped (optional; not seen in ${step.timeoutMs} ms)`);
      startStep(state.i + 1, state.minIndex);
      return undefined;
    }
    return io.fail(EXIT.failed, `step ${state.i + 1} (${step.until}) did not match in ${step.timeoutMs} ms; the last screen (soft-wrapped rows joined):\n${lastScreen()}`);
  }

  return { timeline, onFrame, onTick, stepIndex: () => state.i };
}

// Plays `steps` against the CLI on `child` (a node-pty), `term` reading its screen.
// -> {code, error?, timeline, events, exited}.
async function playSteps({ child, term, steps, kind, deadline, say, display }) {
  const events = [];
  const frames = [];
  const t0 = performance.now();
  let pending = "";
  let flushTimer = null;
  let exited = null;
  let lastOutputAt = Date.now();
  let finished = false;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const finish = (result) => {
    if (finished) return;
    finished = true;
    resolveDone(result);
  };
  const io = {
    frames, say, display,
    finished: () => finished,
    fail: (code, message) => finish({ code, error: message }),
    done: () => finish({ code: EXIT.ok }),
    write: (text) => {
      if (exited) return;
      try {
        child.write(text);
      } catch {
        /* the pty closed mid-send: the next tick reports the exit */
      }
    },
  };
  const engine = createStepEngine({ steps, kind, io });
  const flush = () => {
    flushTimer = null;
    if (!pending) return;
    const data = pending;
    pending = "";
    const idx = events.length;
    events.push({ t: Number(((performance.now() - t0) / 1000).toFixed(3)), data });
    lastOutputAt = Date.now();
    term.write(data, () => {
      frames[idx] = { ...screenText(term), sync: term.modes?.synchronizedOutputMode === true };
      engine.onFrame(idx);
    });
  };
  child.onData((data) => {
    pending += data;
    if (!flushTimer) flushTimer = setTimeout(flush, COALESCE_MS);
  });
  child.onExit(({ exitCode, signal }) => {
    exited = { exitCode, signal };
    flush();
  });
  const tick = setInterval(() => {
    if (finished) return;
    const now = Date.now();
    if (now > deadline) io.fail(EXIT.failed, `--max-seconds passed at step ${engine.stepIndex() + 1}`);
    else engine.onTick(now, { lastOutputAt, eventCount: events.length, exited });
  }, 50);
  const result = await done;
  clearInterval(tick);
  if (flushTimer) clearTimeout(flushTimer);
  return { ...result, timeline: engine.timeline, events, exited };
}

// Lines the stream can scroll at most: line feeds, IND/NEL, CSI n S, and a wrap
// per `width` chars of text.
function scrollBound(stream, width) {
  let feeds = 0;
  for (const m of stream.matchAll(/[\n\v\f\x85]|\x1b[DE]|\x1b\[(\d*)S/g)) feeds += m[1] ? Number(m[1]) || 1 : 1;
  return feeds + Math.ceil(stream.length / Math.max(1, width));
}

// Renders `events` (scrubbed) in a fresh headless terminal with scrollback for the
// whole stream; calls check(text, i) for each event's viewport and every line
// scrolled off since the last event (rows, and soft-wrapped rows joined), and for
// the whole normal buffer once at the end (i = the last event).
async function renderedScreens(Terminal, { width, height, events }, check) {
  const stream = events.map((e) => e.data).join("");
  const term = new Terminal({ cols: width, rows: height, allowProposedApi: true, scrollback: scrollBound(stream, width) + height + 16, convertEol: false });
  let lastBase = 0;
  for (const [i, event] of events.entries()) {
    await new Promise((resolve) => term.write(event.data, resolve));
    const buf = term.buffer.active;
    const normal = buf === term.buffer.normal;
    const from = normal ? Math.min(lastBase, buf.baseY) : buf.baseY;
    const view = bufferText(buf, from, buf.baseY + height);
    check(view.rows, i);
    check(view.joined, i);
    if (normal) lastBase = buf.baseY;
  }
  const normal = term.buffer.normal;
  const whole = bufferText(normal, 0, normal.length);
  check(whole.rows, events.length - 1);
  check(whole.joined, events.length - 1);
  term.dispose();
}

function gitInit(repo, env) {
  fsSync.mkdirSync(repo, { recursive: true });
  fsSync.writeFileSync(path.join(repo, "README.md"), "# acme\n\nA scratch repository for an agent CLI recording.\n");
  const git = (args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Ada", "-c", "user.email=ada@example.com", ...args], {
    cwd: repo, env: gitlessEnv(env), stdio: ["ignore", "ignore", "pipe"], timeout: 15000,
  });
  git(["init", "-q", "-b", "main"]);
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "Initial commit"]);
}

const VERSION_PARSERS = { claude: parseClaudeVersion, codex: parseCodexVersion, cursor: parseCursorVersion };

// `<binary> --version` in the clean env, async (the spool watcher polls meanwhile).
function readVersion(kind, binary, env, cwd) {
  return new Promise((resolve) => {
    execFile(binary, ["--version"], { env, cwd, encoding: "utf8", timeout: 20000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const version = VERSION_PARSERS[kind](stdout) ?? VERSION_PARSERS[kind](stderr);
      if (version && /^\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.test(version)) return resolve({ version });
      const why = !error ? "exit 0" : error.killed ? "timed out" : typeof error.code === "number" ? `exit ${error.code}` : String(error.code || error.message).split("\n")[0];
      return resolve({ error: `${kind} --version gave no version (${why})` });
    });
  });
}

// The run's dir, repo, clean env, binary, argv and version -> run, or {error, code}.
async function prepareRun(opts, parentEnv, extraArgs) {
  const tmp = tmpDir("agent-rec", { reap: true });
  const tmps = [...new Set([tmp, realOr(tmp)])];
  const repo = path.join(tmp, "acme");
  const env = cleanAgentEnv(parentEnv, { kind: opts.kind, cwd: repo, lang: opts.lang, theme: opts.theme });
  const problems = envProblems(env, removedBinDirs(parentEnv));
  if (problems.length) return { error: `the clean env is not clean: ${problems.join("; ")}`, code: EXIT.failed };
  const modes = [...modeEnvProblems(opts.kind, env), ...modeConfigProblems(opts.kind, env)];
  if (modes.length) {
    return { error: `refused (D6: a recording runs ${opts.kind} in its default permission mode; set it back for the recording, nothing was run): ${modes.join("; ")}`, code: EXIT.refused };
  }
  const resolved = resolveAgentBinary(opts.kind, parentEnv, env.PATH);
  if (resolved.error) return { error: resolved.error, code: EXIT.failed };
  gitInit(repo, env);
  const hooksDir = path.join(tmp, "hooks");
  fsSync.mkdirSync(hooksDir);
  fsSync.writeFileSync(path.join(tmp, "capture-hook"), CAPTURE_HOOK, { mode: 0o755 });
  if (opts.kind === "cursor") {
    const cursor = writeCursorConfig(env, tmp);
    if (cursor.error) return { error: `cursor's config: ${cursor.error}`, code: EXIT.failed };
    env.CURSOR_CONFIG_DIR = cursor.dir;
  }
  const { argv: cliArgv, settings, events: hookEvents } = agentArgv(opts.kind, { tmp, statusline: opts.statusline, extraArgs });
  if (settings) fsSync.writeFileSync(path.join(tmp, "capture.json"), `${JSON.stringify(settings, null, 2)}\n`);
  const long = cliArgv.find((arg) => Buffer.byteLength(arg) >= ARGV_ELEMENT_LIMIT);
  if (long) return { error: `an argv element is ${Buffer.byteLength(long)} bytes (a node CLI is killed at 914)`, code: EXIT.failed };
  const version = await readVersion(opts.kind, resolved.binary, env, repo);
  if (version.error) return { error: version.error, code: EXIT.failed };
  return { tmp, tmps, repo, env, resolved, hooksDir, cliArgv, hookEvents, version: version.version };
}

// The CLI under a pty until the steps end; torn down whatever happens.
async function recordSession({ opts, run, steps, Terminal, spawnPty, say, display }) {
  const term = new Terminal({ cols: opts.cols, rows: opts.rows, allowProposedApi: true, scrollback: 1000, convertEol: false });
  const colors = THEME_COLORS[opts.theme || "dark"];
  const child = spawnPty(run.resolved.binary, run.cliArgv, { name: "xterm-256color", cols: opts.cols, rows: opts.rows, cwd: run.repo, env: run.env });
  const tracker = createProcessTracker(child.pid);
  tracker.start();
  const emergency = () => {
    tracker.stop();
    tracker.snapshot();
    for (const pid of [-child.pid, child.pid]) killQuietly(pid, "SIGKILL");
    finalKills(tracker, run);
  };
  activeTeardowns.add(emergency);
  let childExited = false;
  child.onExit(() => {
    childExited = true;
  });
  const reply = (text) => {
    if (childExited) return;
    try {
      child.write(text);
    } catch {
      /* the pty closed: the step engine reports the exit */
    }
  };
  // Answer the CLI's terminal queries as the app's xterm would.
  term.onData(reply);
  for (const [ident, color] of [[10, colors.fg], [11, colors.bg]]) {
    term.parser.registerOscHandler(ident, (data) => {
      if (data !== "?") return false;
      reply(`\x1b]${ident};${color}\x1b\\`);
      return true;
    });
  }
  // A signal (SIGHUP too: the recorder's terminal closed; node resets an
  // inherited ignored SIGHUP, so nohup never kept it alive) runs the kills,
  // FIRST: probe-lib's SIGINT/SIGTERM handler removes the temp dir, and a cwd
  // holder of a removed dir is out of lsof's reach. That handler then re-raises
  // the signal (the recorder ends by it); after a SIGHUP the CLI's exit ends the
  // steps (exit 1).
  for (const signal of TEARDOWN_SIGNALS) process.prependOnceListener(signal, emergency);
  try {
    return await playSteps({ child, term, steps, kind: opts.kind, deadline: Date.now() + opts.maxSeconds * 1000, say, display });
  } finally {
    tracker.stop();
    tracker.snapshot();
    await stopChild(child, () => childExited);
    const spared = finalKills(tracker, run);
    if (spared.length) say(`  teardown: left running ${plural(spared.length, "process", "processes")} (pid ${spared.join(", ")}) with a cwd in the temp dir that ${spared.length === 1 ? "is" : "are"} not the CLI's`);
    activeTeardowns.delete(emergency);
    term.dispose();
    for (const signal of TEARDOWN_SIGNALS) process.off(signal, emergency);
  }
}

// The fixture's text, scrubbed: the cast (cut at the last point), the expect, the
// hook payload files; plus the run's markers for the self-check.
function assembleFixture({ opts, run, played, hooks, scrubber }) {
  const events = played.events.slice(0, played.timeline.at(-1).event + 1);
  const rawStream = played.events.map((e) => e.data).join("");
  const idsIn = (text) => streamTexts(text).flatMap((view) => view.match(UUID) || []);
  const sessionIds = [...new Set([...hooks.flatMap((h) => h.text.match(UUID) || []), ...idsIn(rawStream)].map((id) => id.toLowerCase()))];
  // The whole stream at once (a string split across events is still caught), cut
  // back at the same offsets (every replacement keeps its length).
  const kept = events.map((e) => e.data).join("");
  const scrubbedStream = scrubber.scrub(kept);
  if (scrubbedStream.length !== kept.length) throw new Error("scrub: the stream changed length");
  let offset = 0;
  const scrubbed = events.map((e) => {
    const data = scrubbedStream.slice(offset, offset + e.data.length);
    offset += e.data.length;
    return { t: e.t, data };
  });
  const headerEnv = { TERM: "xterm-256color", LANG: run.env.LANG, ...(opts.theme ? { COLORFGBG: run.env.COLORFGBG } : {}) };
  const cast = castText({ width: opts.cols, height: opts.rows, env: headerEnv, events: scrubbed });
  const stepsRel = path.relative(CORPUS_DIR, opts.steps);
  const stepsName = stepsRel.startsWith("..") || path.isAbsolute(stepsRel) ? path.basename(opts.steps) : stepsRel;
  const expect = expectText({
    agent: opts.kind, version: run.version, scenario: opts.scenario, recorded: localDate(),
    source: `scripts/record-agent-fixture.mjs --steps ${stepsName}`, castHash: castSha256(Buffer.from(cast, "utf8")), timeline: played.timeline,
  });
  const hookFiles = hooks.map((hook, i) => {
    const payload = scrubPayload(hook.text, scrubber);
    const body = { agent: opts.kind, version: run.version, scenario: opts.scenario, event: hook.event, payload };
    return { name: `${String(i + 1).padStart(2, "0")}-${hook.event}.json`, text: `${JSON.stringify(body, null, 2)}\n` };
  });
  return { events, scrubbed, cast, expect, hookFiles, sessionIds, markers: [...sessionIds, ...run.tmps] };
}

// A JSON value with every key and string scrubbed.
function scrubJson(value, scrubber) {
  if (typeof value === "string") return scrubber.scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubJson(item, scrubber));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubber.scrub(key), scrubJson(item, scrubber)]));
  return value;
}
// A hook payload (stdin text) -> its JSON with every key and string scrubbed as
// the decoded text it is (a JSON escape's letter never joins the word after it,
// and an email next to one never eats it), or, not JSON, the text scrubbed.
export function scrubPayload(text, scrubber) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return scrubber.scrub(text);
  }
  return scrubJson(json, scrubber);
}

// Every key and string of a JSON value, decoded.
export function jsonStrings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) jsonStrings(item, out);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      jsonStrings(item, out);
    }
  }
  return out;
}

const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// What would be written, checked: residue and the denylist over the stream's text,
// on every rendered screen (scrollback included) and in the payloads; the
// publish-hygiene scan over the files as committed.
export async function verifyFixture({ opts, run, fixture, scrubber, denylist, Terminal }) {
  const refusals = [];
  const castKinds = new Set();
  const castHits = new Set();
  // Each reading of a text: residue() reads them itself; the denylist per reading.
  const hitsIn = (text) => new Set(readerTexts(text).flatMap((view) => denylistHits(view, denylist)));
  const stream = fixture.scrubbed.map((e) => e.data).join("");
  for (const kind of scrubber.residue(stream)) castKinds.add(kind);
  for (const n of hitsIn(stream)) castHits.add(n);
  for (const kind of castKinds) refusals.push(`the cast still holds ${kind}`);
  for (const n of castHits) refusals.push(`the cast's text holds denylist entry #${n}`);
  // A payload file as written, and every key and string in it decoded (a JSON
  // escape right before a word hides it from a check of the file's text).
  for (const file of fixture.hookFiles) {
    const kinds = new Set(scrubber.residue(file.text));
    const hits = new Set();
    let strings = [];
    try {
      strings = jsonStrings(JSON.parse(file.text));
    } catch {
      kinds.add("text that is not JSON");
    }
    for (const text of strings) {
      for (const kind of scrubber.residue(text)) kinds.add(kind);
      for (const n of hitsIn(text)) hits.add(n);
    }
    for (const kind of kinds) refusals.push(`hook payload ${file.name} still holds ${kind}`);
    for (const n of hits) refusals.push(`hook payload ${file.name} holds denylist entry #${n}`);
  }
  const screenHits = new Map();
  await renderedScreens(Terminal, { width: opts.cols, height: opts.rows, events: fixture.scrubbed }, (text, i) => {
    for (const kind of scrubber.residue(text)) if (!screenHits.has(kind)) screenHits.set(kind, i);
    for (const n of hitsIn(text)) if (!screenHits.has(`denylist entry #${n}`)) screenHits.set(`denylist entry #${n}`, i);
  });
  for (const [kind, i] of screenHits) refusals.push(`the screen at event ${i} shows ${kind}`);
  const stage = path.join(run.tmp, "stage");
  const rel = path.join(opts.kind, run.version, opts.scenario);
  const relCorpus = path.join("test", "fixtures", "agent-tui", rel);
  const staged = [
    [`${relCorpus}.cast`, fixture.cast],
    [`${relCorpus}.expect.json`, fixture.expect],
    ...fixture.hookFiles.map((f) => [path.join("test", "fixtures", "agent-hooks-raw", rel, f.name), f.text]),
  ];
  for (const [file, text] of staged) {
    fsSync.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
    fsSync.writeFileSync(path.join(stage, file), text);
  }
  const findings = scanTree({ root: stage, files: staged.map(([file]) => file), denylist, user: safeUsername() });
  if (findings.length) refusals.push(`publish hygiene:\n${formatFindings(findings, denylist)}`);
  return refusals;
}

function writeFixture({ opts, run, fixture, hooks, say }) {
  const rel = path.join(opts.kind, run.version, opts.scenario);
  const dest = opts.out || (opts.dryRun ? tmpDir("agent-rec-dry", { keep: true }) : CORPUS_DIR);
  const castFile = path.join(dest, `${rel}.cast`);
  const expectFile = path.join(dest, `${rel}.expect.json`);
  if (dest === CORPUS_DIR && seedFiles().has(castFile) && !recordingAt(castFile)) {
    say(`  ${path.relative(ROOT, castFile)} was a seed (a) file: this recording takes its path over (agent-tui-seed.mjs recordingAt)`);
  }
  fsSync.mkdirSync(path.dirname(castFile), { recursive: true });
  fsSync.writeFileSync(castFile, fixture.cast);
  fsSync.writeFileSync(expectFile, fixture.expect);
  const hooksDest = opts.hooksOut ?? (opts.dryRun ? path.join(dest, `${rel}.hooks`) : null);
  if (hooksDest && fixture.hookFiles.length) {
    fsSync.mkdirSync(hooksDest, { recursive: true });
    for (const file of fixture.hookFiles) fsSync.writeFileSync(path.join(hooksDest, file.name), file.text);
  }
  const shown = (file) => (file.startsWith(`${ROOT}${path.sep}`) ? path.relative(ROOT, file) : file);
  const verb = opts.dryRun ? "dry run: wrote" : "wrote";
  say(`  timeline: ${JSON.parse(fixture.expect).timeline.map((p) => `${p.state}@${p.event}`).join(", ")} (${fixture.events.length} events, ${fixture.sessionIds.length} session id(s) scrubbed)`);
  say(`${verb} ${shown(castFile)}`);
  say(`${verb} ${shown(expectFile)}`);
  if (hooksDest && fixture.hookFiles.length) say(`${verb} ${fixture.hookFiles.length} hook payload(s) to ${shown(hooksDest)}`);
  else if (fixture.hookFiles.length) say(`  ${fixture.hookFiles.length} hook payload(s) captured (${[...new Set(hooks.map((h) => h.event))].join(", ")}); not written (pass --hooks-out for 5.7b's raw material)`);
}

// A line to print, redacted: each denylist hit as "<denylist entry #N>", then each
// entry glued to other text too (after a JSON escape's letter, inside a word):
// over-redacting a printed line costs nothing.
export function redactPrinted(text, denylist) {
  let out = redactDenylist(String(text), denylist);
  for (const entry of denylist?.entries || []) {
    const body = entry.re.source.replace(/^\(\?<!\[A-Za-z0-9\]\)/, "").replace(/\(\?!\[A-Za-z0-9\]\)$/, "");
    out = out.replace(new RegExp(body, "gi"), `<denylist entry #${entry.n}>`);
  }
  return out;
}

// argv -> {opts, steps, args, targets, explicit} or {code}: the usage, the steps file.
function loadInputs(argv, { parentEnv, sayError, log }) {
  const { opts, errors } = parseArgs(argv);
  if (opts.help) {
    log(USAGE);
    return { code: EXIT.ok };
  }
  if (errors.length) {
    sayError(`record-agent-fixture: ${errors.join("; ")}\n${USAGE}`);
    return { code: EXIT.failed };
  }
  let stepsJson;
  try {
    stepsJson = JSON.parse(fsSync.readFileSync(opts.steps, "utf8"));
  } catch (error) {
    sayError(`record-agent-fixture: --steps ${opts.steps}: ${error.code || error.message}`);
    return { code: EXIT.failed };
  }
  const { steps, args, errors: stepErrors } = parseStepsFile(stepsJson, opts.kind);
  if (typeof stepsJson?.scenario === "string" && stepsJson.scenario !== opts.scenario) stepErrors.unshift(`its scenario is ${stepsJson.scenario}, not ${opts.scenario}`);
  if (stepErrors.length) {
    sayError(`record-agent-fixture: ${path.basename(opts.steps)}: ${stepErrors.join("; ")}`);
    return { code: EXIT.failed };
  }
  const explicit = Boolean(opts.spoolDirs.length || opts.liveLogs.length);
  const targets = explicit ? { spoolDirs: opts.spoolDirs, logFiles: opts.liveLogs } : liveTargets(parentEnv);
  return { opts, steps, args, targets, explicit };
}

// The whole run: -> exit code.
export async function main(argv, { parentEnv = { ...process.env }, log = console.log, logError = console.error } = {}) {
  // Every printed line is redacted against the private denylist (paths may name an entry).
  const denylist = loadDenylist({ env: parentEnv });
  const say = (line) => log(redactPrinted(line, denylist));
  const sayError = (line) => logError(redactPrinted(line, denylist));
  const input = loadInputs(argv, { parentEnv, sayError, log });
  if (input.code !== undefined) return input.code;
  const { opts, steps, targets } = input;
  if (denylist.error) {
    sayError(`record-agent-fixture: refused: the publish denylist is ${denylist.error}`);
    return EXIT.refused;
  }
  if (!denylist.entries.length) say("record-agent-fixture: no private publish denylist here; the other hygiene rules still run");
  const targetIssues = targetProblems(targets, { explicit: input.explicit });
  if (targetIssues.length) {
    sayError(`record-agent-fixture: refused (the self-check has nothing to watch), nothing was run: ${targetIssues.join("; ")}`);
    return EXIT.refused;
  }

  // The self-check's before: the spool baseline (then a listing every 25 ms) and
  // the log sizes, ahead of the CLI's --version.
  const watcher = createSpoolWatcher(targets.spoolDirs);
  const logBefore = logSnapshot(targets.logFiles);
  watcher.start();
  try {
    const run = await prepareRun(opts, parentEnv, input.args);
    if (run.error) {
      sayError(`record-agent-fixture: ${run.error}`);
      return run.code;
    }
    say(`record-agent-fixture: ${opts.kind} ${run.version} ${opts.scenario}: ${run.resolved.binary} (from ${run.resolved.source})`);
    say(`  hooks captured: ${run.hookEvents.length ? run.hookEvents.join(", ") : "none (Cursor's are global)"}`);
    if (opts.kind === "cursor") for (const note of cursorHomeNotes(run.env.HOME || os.homedir())) say(`  note: ${note}`);
    if (opts.kind === "claude" && String(run.env.CLAUDE_CONFIG_DIR || "").includes(`${path.sep}claude-logins${path.sep}`)) {
      say("  note: CLAUDE_CONFIG_DIR is a cswap login profile (kept: Claude's own config dir); this session is stored there. Record from a plain shell to use ~/.claude");
    }

    const [ptyModule, headless] = await Promise.all([import("@homebridge/node-pty-prebuilt-multiarch"), import("@xterm/headless")]);
    const spawnPty = ptyModule.spawn ?? ptyModule.default?.spawn;
    const { Terminal } = headless.default ?? headless;
    const scrubber = createScrubber(collectIdentity({ env: parentEnv }), { tmpPaths: run.tmps });
    const display = (text) => redactPrinted(scrubber.scrub(text), denylist);
    const played = await recordSession({ opts, run, steps, Terminal, spawnPty, say, display });
    if (played.code !== EXIT.ok) {
      sayError(`record-agent-fixture: ${played.error}`);
      return played.code;
    }

    const hooks = readHooks(run.hooksDir);
    const fixture = assembleFixture({ opts, run, played, hooks, scrubber });
    // The self-check's after (the CLI and its tree are gone): a last listing.
    watcher.stop();
    const check = await selfCheck({ watcher, logFiles: targets.logFiles, logBefore, markers: fixture.markers });
    for (const note of check.notes) say(`  self-check: ${note}`);
    const refusals = [...check.problems, ...(await verifyFixture({ opts, run, fixture, scrubber, denylist, Terminal }))];
    if (refusals.length) {
      sayError(`record-agent-fixture: refused, nothing written:\n  - ${refusals.join("\n  - ")}`);
      return EXIT.refused;
    }
    writeFixture({ opts, run, fixture, hooks, say });
    return EXIT.ok;
  } finally {
    watcher.stop();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  // A crash anywhere (a rejected main(), a throw in a timer or a write callback, an
  // unhandled rejection) runs the run's kills and prints its stack redacted against
  // the denylist; probe-lib's exit teardown still runs on the exit.
  let crashDenylist = null;
  try {
    crashDenylist = loadDenylist();
  } catch {
    /* unreadable: main() refuses on it; a crash before that prints unredacted */
  }
  const crash = (error) => {
    for (const teardown of activeTeardowns) {
      try {
        teardown();
      } catch {
        /* best effort: probe-lib's exit sweep follows */
      }
    }
    try {
      fsSync.writeSync(2, `${redactPrinted(`record-agent-fixture: ${error?.stack || error}`, crashDenylist)}\n`);
    } catch {
      /* stderr is gone */
    }
    process.exit(EXIT.failed);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  main(process.argv.slice(2)).then((code) => process.exit(code), crash);
}
