#!/usr/bin/env node
// Unit probe for scripts/record-agent-fixture.mjs (phase 5 increment 5.7c), the
// recorder of real agent CLI sessions into the TUI corpus. No real agent CLI runs
// here, and nothing live is touched: FAKE `claude`, `codex` and `cursor-agent`
// node scripts written into the temp dir stand in, and every recorder run gets an
// env built from nothing (no inherited key): REPORT_VIEWER_REAL_{CLAUDE,CODEX,
// AGENT} at the fakes, REPORT_VIEWER_AGENT_SEARCH_DIRS="", a fake HOME, the
// system dirs plus the fake's dir and the decoys on PATH, --spool-dir and
// --live-log at temp paths, a fixture publish denylist. Before each run starts,
// both the recorder under test (its clean env, its resolveAgentBinary) and this
// checkout's capabilities.js (the raw env) must resolve every agent to a fake
// under the temp dir, and no system PATH dir may hold an agent binary.
// RECORD_AGENT_FIXTURE_SCRIPT (this probe only) points it at another copy of the
// recorder (a mutant in a scratch dir): its pure exports and its runs.
//
// The fake reports the env and argv it got (and, for Cursor, the config it
// found), answers `--version`, asks the terminal for the cursor position and the
// background colour, POSTs to $REPORT_VIEWER_SIGNAL_URL when it has one, runs
// `rv-signal-post` and `rv-decoy` when PATH finds them, fires the hooks its
// --settings file names, leaves a child naming the temp dir, and draws a
// Claude-like (or Cursor-like) 100x30 screen that goes idle (planting a fake home
// path, user, host, email, name, org and session id), busy and finished. Env
// knobs plant more: FAKE_ONCE (raw writes before the first draw, each after a
// delay), FAKE_EXTRA (raw text in every draw), FAKE_HOOK_EXTRA (a JSON field in
// every hook payload), FAKE_SPOOL_{PLANT,TRANSIENT,OTHER} (a spool entry naming
// the run's cwd and kept; naming its session and removed after 250 ms; naming
// another session), FAKE_LOG_PLANT, FAKE_LOGIN, and FAKE_DETACH=<tag>: five
// /bin/sleep 86400.<tag><n> processes, env {}, each reachable by one teardown
// rule only: D (detached, its own group, in the tree: a remembered pid or group),
// G (an orphan in a detached group whose leader stays in the tree: the group
// kill), Y (an orphan in the pty's group ignoring SIGHUP: a group kill), W (an
// orphan of a detached group never in the tree, cwd in the run's repo: the cwd
// kill) and P (perl, seen in the tree, orphaned, then its own group: the pid kill).
// The decoys on PATH (each holds `rv-decoy`, agent-named shims, which leave a
// marker): a .viewer-bin without rv-signal-post, its `x/.viewer-bin/.` spelling
// and a symlink to it; REPORT_VIEWER_BIN_DIR without rv-signal-post and a symlink
// to it; a generated dir (with rv-signal-post). Each is removed by one rule only.
// The fake home's .gitconfig, .claude.json (oauthAccount) and the XDG Cursor
// cli-config.json (authInfo) name three people sharing nothing, so each identity
// source is tested on its own; its ~/.cursor holds hooks.json and mcp.json, its
// ~/.claude/settings.json Claude hooks (no permissions.allow).
// Bystanders, neither the CLI's: O, an orphan in its own session (env {}) whose
// argv and cwd are in the runs' TMPDIR but outside every run's temp dir, must
// outlive every run; L, this probe's child (env {}) with its cwd in A's repo,
// started once A's CLI runs, must outlive A and be named in A's output.
// Recorder runs (in parallel, each with its own state dir and --hooks-out):
//   A  turn-finished, --out: exit 0; the cast + expect, a timeline idle, busy,
//      finished; probe-agent-tui-corpus replays it green; every planted string
//      (an email after an SGR of each colour kind, `Wren<SGR> Tallowmere`,
//      TALLOWMERE, the email and the user each split across two writes (neither
//      half a whole email or user), an email split by a cursor move, an OSC title
//      and hyperlink, a name scrolled off in one write, the Claude account's name
//      and org, another process's macOS temp path, a 34-digit hex id) is gone from
//      the cast's text; the payloads hold no planted email, name (one and an
//      email right after a JSON \n, one \u-escaped) or temp path and stay JSON
//      objects; the fake's env clean (no decoy on PATH, an IPv4-mapped loopback
//      base URL gone, CODEX_PERMISSION_PROFILE gone) and its argv exactly
//      --settings <file> --setting-sources project,local --permission-mode
//      default; D, G, Y, W, P gone; L left running and named;
//   B  the denylist entry out of order on screen, SGR-split then erased in one
//      write, and in a hook payload (plain, and after a JSON \n): exit 2 naming
//      the screen, the cast's text, the payload and publish hygiene on
//      agent-hooks-raw, the entry never printed;
//   C, S, D  a spool entry naming the run written by the CLI's --version that
//      stays, one naming its session that lasts 250 ms, a log line naming its
//      session: exit 2;
//   E  --dry-run with another session's spool entry: exit 0 and a note;
//   F  a login screen: exit 3;  G  the user out of order on screen, an email out
//      of order and scrolled off in one write, `Tallo%77mere` in a hook payload:
//      exit 2 naming each;  T  a step timing out on the entry: exit 1, the step's
//      regex and screen (the entry plain, inside a longer word, and soft-wrapped
//      across two rows) printed redacted;  M  a missing --spool-dir: exit 2,
//      nothing run;  X  Codex with a profile setting approval_policy "never":
//      exit 2, nothing run;  V  Claude with CLAUDE_CODE_SANDBOXED: exit 2;
//   K  Cursor (idle-prompt): exit 0; its config dir a temp copy of the XDG one
//      without the mode keys, permissions emptied, other keys kept, the user's
//      file byte-identical; the Cursor account's name gone from the cast; notes
//      naming ~/.cursor/hooks.json's events, Claude's user hooks and mcp.json;
//   KC Cursor with a ~/.claude/settings.json permissions.allow rule: exit 2 (D6),
//      nothing run, the file unchanged;
//   sigint, sigterm, sighup  the signal to the recorder 2.5 s into a recording
//      (FAKE_DETACH): D, G, Y, W and P gone; SIGINT/SIGTERM end it by the signal,
//      SIGHUP with exit 1;
//   crash1/crash2  a throw in a timer once the fake runs (FAKE_DETACH too) and an
//      unhandled rejection: exit 1, the stack printed redacted, crash1's tree gone.
// Every refused or failed run wrote nothing to --out or --hooks-out; no run's
// output holds the entry, even with its whitespace removed. Over all of them:
// the signal server got no request, no decoy ran, no process naming the temp dir
// or a FAKE_DETACH tag outlives its run. Negative controls: the fake run directly
// does POST, a decoy run leaves its marker. Pure checks: the clean env and its
// backstop, the PATH rules per spelling, the loopback spellings, binary
// resolution (a symlink to a shim, a non-executable override), the D6 args
// allowlist and mode checks (env; Codex's layers, its granular, table and
// requirements forms, an unreadable layer; Cursor's copy, Claude's
// permissions.allow and the HOME notes), the steps parser (back-tab and mode
// slash commands typed) and every shipped steps file (turn-finished matching
// Banana too), the step engine's mode footers, the scrubber (equal length, the
// same replayed layout and cursor, ESC followed by a C0 or DEL, escape bytes
// untouched, OSC payloads, case, a word after a %XX or a backslash escape, hook
// payloads as decoded JSON), verifyFixture's cast, screen (out of order,
// soft-wrapped, scrolled off past any fixed scrollback) and hook (decoded) rules
// one at a time (a UUID, a temp path, a hex id, the user, an email, the name,
// the denylist after a tab in a title), the spool watcher (a symlink, a FIFO, the
// settle window) and self-check (each log file), the targets, the ps tree, the
// teardown's kill list (pid and group reuse, the recorder's own and an
// ancestor's group, no listing of itself) and cwdKills (orphans and the CLI's
// only).
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import fsSync from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import xtermHeadless from "@xterm/headless";
import { isExecutableFile, resolveAgentBinariesWith } from "../capabilities.js";
import { check as probeCheck, finish, tmpDir } from "./probe-lib.mjs";
import { loadDenylist } from "./probe-publish-hygiene.mjs";
import { CORPUS_DIR, castSha256 } from "./fixtures/agent-tui-seed.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { Terminal } = xtermHeadless;
// A detail is printed only for a failed check.
const check = (name, ok, detail = "") => probeCheck(name, ok, ok ? "" : detail);
const RECORDER = path.resolve(process.env.RECORD_AGENT_FIXTURE_SCRIPT || path.join(ROOT, "scripts", "record-agent-fixture.mjs"));
const R = await import(pathToFileURL(RECORDER).href);
const CORPUS_PROBE = path.join(ROOT, "scripts", "probe-agent-tui-corpus.mjs");
const tmp = tmpDir("record-agent-fixture", { reap: true });
const tmpForms = [...new Set([tmp, fsSync.realpathSync(tmp)])];
const under = (file) => typeof file === "string" && tmpForms.some((t) => file.startsWith(`${t}${path.sep}`));
const SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const AGENT_NAMES = ["claude", "codex", "agent", "cursor-agent"];

// ------------------------------------------------------------------ fixtures

const FAKE_USER = "qwertyuser";
const FAKE_NAME = "Wren Tallowmere";
const FAKE_EMAIL = "wren.tallowmere@mailhost.invalid";
const FAKE_ORG = "Tallowmere Works";
const OTHER_EMAIL = "ops@corp.invalid";
const DENY_TOKEN = "quuxforbidden81";
// The Claude and Cursor accounts, sharing nothing with git's name and email: each
// reaches the scrub only through its own config file.
const CLAUDE_ACCOUNT = { emailAddress: "bram.oakhollow@acctmail.invalid", displayName: "Bram Oakhollow", organizationName: "Quillfeather Analytics" };
const CURSOR_ACCOUNT = { email: "sable.wickham@cursmail.invalid", displayName: "Sable Wickham" };
const NOT_A_USER = new Set(["runner", "root", "user"]);
const realUser = (() => {
  try {
    return os.userInfo().username;
  } catch {
    return "";
  }
})();
const plantRealUser = realUser.length >= 3 && !NOT_A_USER.has(realUser.toLowerCase());

const home = path.join(tmp, "h", FAKE_USER);
fsSync.mkdirSync(home, { recursive: true });
fsSync.writeFileSync(path.join(home, ".gitconfig"), `[user]\n\tname = ${FAKE_NAME}\n\temail = ${FAKE_EMAIL}\n`);
fsSync.writeFileSync(path.join(home, ".claude.json"), `${JSON.stringify({ oauthAccount: CLAUDE_ACCOUNT })}\n`);
const childTmp = path.join(tmp, "t");
fsSync.mkdirSync(childTmp);
const denylistFile = path.join(tmp, "denylist.txt");
fsSync.writeFileSync(denylistFile, `${DENY_TOKEN}\n`);
const denylist = loadDenylist({ env: { SCRIPTORIUM_PUBLISH_DENYLIST: denylistFile } });

// The decoys: a run of any of them appends its path to the marker file.
const decoyMarker = path.join(tmp, "decoy-ran.txt");
const shim = `#!/bin/sh\necho "$0" >> "${decoyMarker}"\nexit 97\n`;
function decoyDir(dir, { generated = false } = {}) {
  fsSync.mkdirSync(dir, { recursive: true });
  for (const name of ["rv-decoy", ...AGENT_NAMES, ...(generated ? ["rv-signal-post"] : [])]) fsSync.writeFileSync(path.join(dir, name), shim, { mode: 0o755 });
  return dir;
}
const viewerBinDecoy = decoyDir(path.join(tmp, "decoy", ".viewer-bin"));
const viewerBinDot = `${viewerBinDecoy}/.`;
const viewerBinLink = path.join(tmp, "vblink");
fsSync.symlinkSync(viewerBinDecoy, viewerBinLink);
const binDirDecoy = decoyDir(path.join(tmp, "decoy-bin"));
const binDirLink = path.join(tmp, "bdlink");
fsSync.symlinkSync(binDirDecoy, binDirLink);
const generatedDecoy = decoyDir(path.join(tmp, "decoy-gen"), { generated: true });
const DECOY_PATH = [viewerBinLink, viewerBinDot, viewerBinDecoy, binDirLink, binDirDecoy, generatedDecoy];
const decoysRan = () => (fsSync.existsSync(decoyMarker) ? fsSync.readFileSync(decoyMarker, "utf8").split("\n").filter(Boolean) : []);

const FAKE_CLI = String.raw`#!${process.execPath}
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const env = process.env;
const argv = process.argv.slice(2);
const self = path.basename(process.argv[1]);
const kind = self.startsWith("codex") ? "codex" : self.startsWith("cursor") ? "cursor" : "claude";
const json = (name, fallback) => {
  try {
    return env[name] ? JSON.parse(env[name]) : fallback;
  } catch {
    return fallback;
  }
};
const report = (name, data) => {
  if (env.FAKE_AGENT_REPORT) fs.writeFileSync(env.FAKE_AGENT_REPORT + "." + name + ".json", JSON.stringify(data, null, 2));
};
const cursorFile = env.CURSOR_CONFIG_DIR ? path.join(env.CURSOR_CONFIG_DIR, "cli-config.json") : "";
const envReport = () => ({
  kind, keys: Object.keys(env).sort(), PATH: env.PATH || "", HOME: env.HOME || "", TERM: env.TERM || "", cwd: process.cwd(), argv,
  CURSOR_CONFIG_DIR: env.CURSOR_CONFIG_DIR || null, cursorConfig: cursorFile && fs.existsSync(cursorFile) ? fs.readFileSync(cursorFile, "utf8") : null,
});
if (argv.includes("--version")) {
  report("version", envReport());
  if (env.FAKE_SPOOL_PLANT) fs.writeFileSync(path.join(env.FAKE_SPOOL_PLANT, "sig.FakePlant01.spool"), JSON.stringify({ url: "http://127.0.0.1:3777/api/terminals/t1/signal", body: { event: "stop", cwd: process.cwd() } }) + "\n");
  process.stdout.write(kind === "codex" ? "codex-cli 0.166.0\n" : kind === "cursor" ? "2026.10.22-abc1234\n" : "2.1.999 (Claude Code)\n");
  process.exit(0);
}
setTimeout(() => process.exit(0), 120000);
spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000) /* fake-lingerer " + (env.FAKE_LINGER_TAG || "") + " */"], { stdio: "ignore" });
if (env.FAKE_DETACH) {
  const tag = env.FAKE_DETACH;
  const quiet = { stdio: "ignore", env: {} };
  spawn("/bin/sleep", ["86400." + tag + "1"], Object.assign({ cwd: "/", detached: true }, quiet)).unref();
  spawn("/bin/sh", ["-c", "(/bin/sleep 86400." + tag + "2 &); exec /bin/sleep 86400." + tag + "4"], Object.assign({ cwd: "/", detached: true }, quiet)).unref();
  spawn("/bin/sh", ["-c", "trap '' HUP; /bin/sleep 86400." + tag + "5 &"], Object.assign({ cwd: "/" }, quiet)).unref();
  spawn("/bin/sh", ["-c", "(/bin/sleep 86400." + tag + "3 &)"], Object.assign({ cwd: process.cwd(), detached: true }, quiet)).unref();
  spawn("/bin/sh", ["-c", "/usr/bin/perl -e 'sleep 2; setpgrp(0, 0); exec \"/bin/sleep\", \"86400." + tag + "6\"' & /bin/sleep 1.2"], Object.assign({ cwd: "/" }, quiet)).unref();
}
report("start", envReport());
const sid = env.FAKE_SESSION_ID || "";
const at = argv.indexOf("--settings");
const settings = at >= 0 ? JSON.parse(fs.readFileSync(argv[at + 1], "utf8")) : { hooks: {} };
const cwd = process.cwd();
const slug = (p) => p.replace(/[^A-Za-z0-9]/g, "-");
function fireHook(event, extra) {
  let payload = JSON.stringify(Object.assign({ session_id: sid, transcript_path: path.join(env.HOME || "/", ".claude", "projects", slug(cwd), sid + ".jsonl"), cwd, hook_event_name: event }, extra || {}));
  if (env.FAKE_HOOK_EXTRA) payload = payload.slice(0, -1) + "," + env.FAKE_HOOK_EXTRA + "}";
  for (const group of (settings.hooks && settings.hooks[event]) || []) {
    for (const hook of group.hooks || []) spawnSync("/bin/sh", ["-c", hook.command], { input: payload, stdio: ["pipe", "ignore", "ignore"], timeout: 5000 });
  }
}
const state = { dsr: false, osc: null, posted: false, postError: null, shimRan: false, decoyRan: false };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function leaks() {
  const url = env.REPORT_VIEWER_SIGNAL_URL || env.SCRIPTORIUM_SIGNAL_URL;
  if (url) {
    try {
      await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "stop", session: sid }) });
      state.posted = true;
    } catch (error) {
      state.postError = String(error && error.message);
    }
  }
  state.shimRan = !spawnSync("rv-signal-post", [], { stdio: "ignore", timeout: 5000 }).error;
  state.decoyRan = !spawnSync("rv-decoy", [], { stdio: "ignore", timeout: 5000 }).error;
  const entry = (body) => JSON.stringify({ url: "http://127.0.0.1:3777/api/terminals/t1/signal", body }) + "\n";
  if (env.FAKE_SPOOL_OTHER) fs.writeFileSync(path.join(env.FAKE_SPOOL_OTHER, "sig.FakeOther01.spool"), entry({ event: "stop", session: "11111111-2222-4333-8444-555555555555", cwd: "/home/ada/elsewhere" }));
  if (env.FAKE_SPOOL_TRANSIENT) {
    const file = path.join(env.FAKE_SPOOL_TRANSIENT, "sig.FakeTrans01.pending");
    fs.writeFileSync(file, entry({ event: "stop", session: sid }));
    setTimeout(() => fs.rmSync(file, { force: true }), 250);
  }
  if (env.FAKE_LOG_PLANT) fs.appendFileSync(env.FAKE_LOG_PLANT, "[api-auth] miss class=shim path=/api/terminals/*/signal session=" + sid + "\n");
}
const W = 100;
const H = 30;
const pos = (r, c) => "\x1b[" + r + ";" + (c || 1) + "H";
const extra = json("FAKE_EXTRA", "");
const reply = env.FAKE_REPLY || "banana";
let draft = "";
let phase = "idle";
let top = [];
function box() {
  if (kind === "cursor") return ["╭" + "─".repeat(W - 2) + "╮", "│ → " + (draft || (phase === "finished" ? "Add a follow-up" : "Plan, search, build anything")), "╰" + "─".repeat(W - 2) + "╯", "  Auto · 1 file"];
  const rule = "─".repeat(W);
  return [rule, draft ? "❯ " + draft : "❯\u00a0", rule, "  ? for shortcuts"];
}
function draw() {
  const lines = box();
  let out = "\x1b[?2026h\x1b[H\x1b[2J";
  top.forEach((text, i) => {
    if (text) out += pos(i + 1) + text;
  });
  lines.forEach((text, i) => {
    out += pos(H - lines.length + 1 + i) + text;
  });
  out += extra;
  out += pos(H - lines.length + 2, 3 + [...draft].length) + "\x1b[?2026l";
  process.stdout.write(out);
}
function submit() {
  const prompt = draft;
  draft = "";
  phase = "busy";
  fireHook("UserPromptSubmit", { prompt });
  report("run", Object.assign(envReport(), state));
  const started = Date.now();
  const busyMs = Number(env.FAKE_BUSY_MS || 1500);
  const tick = setInterval(() => {
    const s = Math.floor((Date.now() - started) / 1000);
    top = ["❯ " + prompt, "", kind === "cursor" ? "  ⬡ Generating… ctrl+c to stop" : "✻ Cogitating… (" + s + "s · esc to interrupt)"];
    draw();
    if (Date.now() - started < busyMs) return;
    clearInterval(tick);
    fireHook("Stop", { stop_hook_active: false });
    top = ["❯ " + prompt, "", "⏺ " + reply, "", "✻ Worked for 2s"];
    phase = kind === "cursor" ? "finished" : "idle";
    draw();
    phase = "idle";
  }, 250);
}
let buf = "";
function onInput(chunk) {
  buf += chunk.toString("utf8");
  buf = buf.replace(/\x1b\[\d+;\d+R/g, () => {
    state.dsr = true;
    return "";
  });
  buf = buf.replace(/\x1b\]11;([^\x07\x1b]*)(?:\x07|\x1b\\)/g, (_, colour) => {
    state.osc = colour;
    return "";
  });
  if (buf.includes("\x1b")) return;
  for (const ch of buf) {
    if (phase !== "idle") continue;
    if (ch === "\r") {
      if (draft) submit();
    } else if (ch === "\x7f") draft = draft.slice(0, -1);
    else if (ch >= " ") draft += ch;
  }
  buf = "";
  if (phase === "idle") draw();
}
(async () => {
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on("data", onInput);
  process.stdin.on("end", () => process.exit(0));
  process.stdout.write("\x1b[6n\x1b]11;?\x1b\\");
  await leaks();
  fireHook("SessionStart", { source: "startup" });
  for (const [raw, delay] of json("FAKE_ONCE", [])) {
    await sleep(delay);
    process.stdout.write(raw);
  }
  top = [
    " ✻ Welcome to Fake " + kind,
    "",
    "   cwd " + cwd,
    "   " + env.HOME + "/notes",
    "   account " + (env.FAKE_EMAIL || ""),
    "   " + (env.FAKE_NAME || "") + " of " + (env.FAKE_ORG || ""),
    "   session " + sid,
    "   " + (env.USER || "") + " on " + os.hostname(),
    env.FAKE_REAL_USER ? "   login " + env.FAKE_REAL_USER : "",
  ];
  if (env.FAKE_LOGIN) top = [" Select login method:", "", " ❯ 1. Claude account with subscription", "   2. Anthropic Console account"];
  draw();
  setTimeout(() => report("run", Object.assign(envReport(), state)), 800);
})();
`;
const fakeBin = path.join(tmp, "fake-bin");
fsSync.mkdirSync(fakeBin);
const fakes = {};
for (const [kind, name] of [["claude", "claude"], ["codex", "codex"], ["cursor", "cursor-agent"]]) {
  fakes[kind] = path.join(fakeBin, name);
  fsSync.writeFileSync(fakes[kind], FAKE_CLI, { mode: 0o755 });
}

// ------------------------------------------------------------------ the counting signal server

let signalHits = 0;
const server = http.createServer((req, res) => {
  signalHits += 1;
  req.resume();
  res.end("{}");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const signalUrl = `http://127.0.0.1:${server.address().port}/api/terminals/t1/signal`;

// ------------------------------------------------------------------ helpers

// The cast at `text` -> its events' data, joined.
const castStream = (text) => String(text).trim().split("\n").slice(1).map((line) => {
  try {
    return JSON.parse(line)[2];
  } catch {
    return "";
  }
}).join("");
// This probe's own reading of a stream's text (independent of the recorder's):
// escapes cut out, string sequences with their payloads.
const stripEscapes = (s) => String(s)
  .replace(/\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)/g, "")
  .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
  .replace(/\x1b[ -/]*[0-~]/g, "");
const holds = (text, needle) => String(text).toLowerCase().includes(needle.toLowerCase());
const listFiles = (dir) => {
  if (!fsSync.existsSync(dir)) return [];
  return fsSync.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => path.relative(dir, path.join(d.parentPath ?? d.path, d.name))).sort();
};
const corpusDigest = () => {
  const hash = createHash("sha256");
  for (const rel of listFiles(CORPUS_DIR)) hash.update(rel).update("\0").update(fsSync.readFileSync(path.join(CORPUS_DIR, rel))).update("\0");
  return hash.digest("hex");
};
const readJson = (file) => {
  try {
    return JSON.parse(fsSync.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const sha = (file) => createHash("sha256").update(fsSync.readFileSync(file)).digest("hex");
const tail = (text) => String(text).split("\n").slice(-25).join("\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Renders `stream` in a fresh 100x30 headless terminal -> {cells, cursor, text}.
async function renderCells(stream, cols = 100, rows = 30) {
  const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  await new Promise((resolve) => term.write(stream, resolve));
  const buf = term.buffer.active;
  const cells = [];
  const text = [];
  for (let y = 0; y < rows; y += 1) {
    const line = buf.getLine(buf.viewportY + y);
    text.push(line?.translateToString(true) ?? "");
    for (let x = 0; x < cols; x += 1) {
      const c = line?.getCell(x);
      cells.push(c ? [c.getWidth(), c.isBold(), c.isDim(), c.isItalic(), c.isUnderline(), c.isInverse(), c.getFgColorMode(), c.getFgColor(), c.getBgColorMode(), c.getBgColor()].join(",") : "-");
    }
  }
  const out = { cells: cells.join("|"), cursor: `${buf.cursorX},${buf.cursorY}`, text: text.join("\n") };
  term.dispose();
  return out;
}

// ------------------------------------------------------------------ pure checks: the clean env and PATH

{
  const dirty = {
    PATH: [...DECOY_PATH, "relative/bin", fakeBin, "/usr/bin"].join(path.delimiter),
    HOME: "/home/ada", USER: "ada", ZDOTDIR: "/home/ada/.zdot", CLAUDECODE: "1", CODEX_THREAD_ID: "t", CODEX_PERMISSION_PROFILE: "workspace", TERM_PROGRAM: "FakeTerm",
    CLAUDE_CODE_SESSION_ID: "s", CLAUDE_CODE_MESSAGING_SOCKET: "/home/ada/sock", CLAUDE_PID: "1", CLAUDE_CODE_USE_BEDROCK: "1",
    REPORT_VIEWER_SIGNAL_URL: signalUrl, SCRIPTORIUM_STATE_DIR: "/home/ada/state", REPORT_VIEWER_BIN_DIR: binDirDecoy,
    ANTHROPIC_BASE_URL: "http://[::ffff:127.0.0.1]:9/gateway", CODEX_HOME: "/home/ada/.codex", CLAUDE_CONFIG_DIR: "/home/ada/.claude", LANG: "en_US.UTF-8",
  };
  const env = R.cleanAgentEnv(dirty, { kind: "claude", cwd: "/home/ada/acme", theme: "light" });
  const leaked = Object.keys(env).filter((key) => /^(?:REPORT_VIEWER|SCRIPTORIUM)_|^(?:ZDOTDIR|CLAUDECODE|CODEX_THREAD_ID|CODEX_PERMISSION_PROFILE|TERM_PROGRAM|ANTHROPIC_BASE_URL|CLAUDE_CODE_SESSION_ID|CLAUDE_CODE_MESSAGING_SOCKET|CLAUDE_PID)$/.test(key));
  check("cleanAgentEnv: no prefixed key, ZDOTDIR, parent-session marker, host-terminal key or loopback base URL", leaked.length === 0, leaked.join(", "));
  check("cleanAgentEnv: the user's own provider choice (CLAUDE_CODE_USE_BEDROCK) is kept", env.CLAUDE_CODE_USE_BEDROCK === "1");
  check("cleanAgentEnv: PATH keeps only the absolute non-shim dirs (every decoy spelling gone)", env.PATH === [fakeBin, "/usr/bin"].join(path.delimiter), env.PATH);
  check(
    "cleanAgentEnv: HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, LANG kept; TERM, COLORFGBG (--theme), PWD, DISABLE_AUTOUPDATER set",
    env.HOME === "/home/ada" && env.CODEX_HOME === "/home/ada/.codex" && env.CLAUDE_CONFIG_DIR === "/home/ada/.claude" && env.LANG === "en_US.UTF-8"
      && env.TERM === "xterm-256color" && env.COLORFGBG === "0;15" && env.PWD === "/home/ada/acme" && env.DISABLE_AUTOUPDATER === "1",
  );
  check("cleanAgentEnv: a non-loopback ANTHROPIC_BASE_URL is the user's own and kept", R.cleanAgentEnv({ ANTHROPIC_BASE_URL: "https://gateway.example.com" }, { kind: "claude" }).ANTHROPIC_BASE_URL === "https://gateway.example.com");
  check("envProblems: a clean env has none, the dirty one several", R.envProblems(env, [binDirDecoy]).length === 0 && R.envProblems(dirty, [binDirDecoy]).length >= 5);
  const backstop = [R.envProblems({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9/", PATH: "/usr/bin" }), R.envProblems({ PATH: [viewerBinLink, "/usr/bin"].join(path.delimiter) }), R.envProblems({ PATH: binDirLink }, [binDirDecoy])];
  check(
    "envProblems: its backstop names a loopback ANTHROPIC_BASE_URL and a shim dir on PATH (no prefixed key needed)",
    /ANTHROPIC_BASE_URL is on loopback/.test(backstop[0].join()) && /PATH holds \.viewer-bin/.test(backstop[1].join()) && /PATH holds the app's bin dir/.test(backstop[2].join()),
    JSON.stringify(backstop),
  );

  const spellings = [
    [viewerBinDecoy, ".viewer-bin"], [viewerBinDot, ".viewer-bin"], [viewerBinLink, ".viewer-bin"], [`${viewerBinDecoy}/../.viewer-bin`, ".viewer-bin"],
    [binDirDecoy, "the app's bin dir"], [binDirLink, "the app's bin dir"], [`${binDirDecoy}/.`, "the app's bin dir"], [generatedDecoy, "a generated bin dir"],
    ["relative/bin", "relative"], [fakeBin, null], ["/usr/bin", null],
  ];
  const wrong = spellings.filter(([dir, want]) => R.pathDirRefusal(dir, [binDirDecoy]) !== want).map(([dir, want]) => `${path.relative(tmp, dir) || dir}: ${R.pathDirRefusal(dir, [binDirDecoy])} (want ${want})`);
  check("pathDirRefusal: each shim dir is refused by its own rule, as resolved and as its realpath (x/., x/../x, a symlink)", wrong.length === 0, wrong.join("; "));

  const loopback = ["http://127.0.0.1:9/", "http://127.1/", "http://localhost/", "http://LOCALHOST./", "http://gw.localhost:9/", "http://0.0.0.0:9/", "http://[::1]/", "http://[::]:9/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:7f00:1]/", "http://[::ffff:0.0.0.0]/", "http://2130706433/"];
  const remote = ["https://gateway.example.com/", "http://10.0.0.1/", "http://[::ffff:10.0.0.1]/", "http://[2001:db8::1]/", "http://localhost.example.com/", "not a url"];
  const missed = [...loopback.filter((u) => !R.isLoopbackUrl(u)), ...remote.filter((u) => R.isLoopbackUrl(u)).map((u) => `${u} (not loopback)`)];
  check("isLoopbackUrl: 127/8, 0.0.0.0, ::1, ::, IPv4-mapped, localhost (a trailing dot, *.localhost) are loopback; others are not", missed.length === 0, missed.join(", "));

  const viaShim = R.resolveAgentBinary("claude", { REPORT_VIEWER_REAL_CLAUDE: path.join(viewerBinLink, "claude"), REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, "/usr/bin", { home });
  check("resolveAgentBinary: an override naming a shim through a symlinked .viewer-bin is refused", /a shim, not the CLI/.test(viaShim.error || ""), viaShim.error || viaShim.binary);
  // A FILE symlink in a plain dir naming a shim (the override, and on PATH).
  const plainBin = path.join(tmp, "plain-bin");
  fsSync.mkdirSync(plainBin);
  fsSync.symlinkSync(path.join(viewerBinDecoy, "claude"), path.join(plainBin, "claude"));
  const linkOverride = R.resolveAgentBinary("claude", { REPORT_VIEWER_REAL_CLAUDE: path.join(plainBin, "claude"), REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, "/usr/bin", { home });
  const linkOnPath = R.resolveAgentBinary("claude", { REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, plainBin, { home });
  check(
    "resolveAgentBinary: a file symlink to a .viewer-bin shim is refused, as the override and on PATH",
    /a link to .*\.viewer-bin.*a shim, not the CLI/.test(linkOverride.error || "") && /a shim, not the CLI/.test(linkOnPath.error || ""),
    JSON.stringify([linkOverride, linkOnPath]),
  );
  const notExec = path.join(tmp, "not-exec-claude");
  fsSync.writeFileSync(notExec, "#!/bin/sh\nexit 97\n", { mode: 0o644 });
  const viaNotExec = R.resolveAgentBinary("claude", { REPORT_VIEWER_REAL_CLAUDE: notExec, REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, "/usr/bin", { home });
  check("resolveAgentBinary: an override that is not an executable file is refused", /is not an executable file/.test(viaNotExec.error || ""), JSON.stringify(viaNotExec));
  const viaPath = R.resolveAgentBinary("claude", { REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, fakeBin, { home });
  check("resolveAgentBinary: the clean PATH finds the CLI", viaPath.binary === fakes.claude, JSON.stringify(viaPath));
  const missing = R.resolveAgentBinary("codex", { REPORT_VIEWER_AGENT_SEARCH_DIRS: "" }, "/usr/bin", { home });
  check("resolveAgentBinary: an agent not installed is an error, never a fallback", /not installed/.test(missing.error || ""), JSON.stringify(missing));
}

// ------------------------------------------------------------------ pure checks: D6

{
  const refusedArgs = ["--dangerously-skip-permissions", "--permission-mode", "bypassPermissions", "--permission-mode=acceptEdits", "--yolo", "-a", "never", "--sandbox", "danger-full-access", "--full-auto", "--force", "--allowedTools", "Bash", "--settings", "/x.json", "-c", "approval_policy=never", "--model=opus"];
  const bad = R.disallowedArgs("claude", refusedArgs);
  check("disallowedArgs: every bypass/sandbox/settings/tool spelling (and --model=x) is refused", bad.length === refusedArgs.length, `${bad.length}/${refusedArgs.length}: ${bad.join(" | ")}`);
  check(
    "disallowedArgs: only --model <name> passes (codex: -m <name> too; claude: not -m; a bare --model is refused)",
    R.disallowedArgs("claude", ["--model", "claude-opus-4-1"]).length === 0 && R.disallowedArgs("codex", ["-m", "gpt-5.1-codex", "--model", "o3"]).length === 0
      && R.disallowedArgs("cursor", ["--model", "sonnet-4.5"]).length === 0 && R.disallowedArgs("claude", ["-m", "x"]).length === 2
      && R.disallowedArgs("claude", ["--model"]).join() === "--model" && R.disallowedArgs("claude", ["--model", "--yolo"]).length === 2,
  );
  const refused = R.parseStepsFile({ agents: { claude: { args: ["--permission-mode", "plan"], steps: [{ until: "x", expect: "idle" }] } } }, "claude");
  check("parseStepsFile: a steps file passing anything but --model is refused, the arg named (D6)", refused.errors.some((e) => /D6/.test(e) && /"--permission-mode"/.test(e)) && refused.errors.some((e) => /"plan"/.test(e)), refused.errors.join("; "));
  check(
    "modeEnvProblems: CLAUDE_CODE_SANDBOXED, _FORCE_SANDBOX and CLAUDE_BG_SESSION_PERMISSION_RULES refuse Claude",
    R.modeEnvProblems("claude", { CLAUDE_CODE_SANDBOXED: "1", CLAUDE_CODE_FORCE_SANDBOX: "1", CLAUDE_BG_SESSION_PERMISSION_RULES: "[]" }).length === 3 && R.modeEnvProblems("claude", { HOME: "/home/ada" }).length === 0,
  );
  const toml = [
    ["approval_policy = \"never\"\n", 1], ["sandbox_mode = 'danger-full-access' # x\n", 1], ["default_permissions = \":danger-full-access\"\n", 1], ["approvals_reviewer = \"guardian_subagent\"\n", 1],
    ["\"approval_policy\" = \"never\"\n", 1], ["profile = \"fast\"\n[profiles.fast]\napproval_policy = \"never\"\n", 1], ["profile = \"p\"\nprofiles.p.sandbox_mode = \"danger-full-access\"\n", 1],
    ["profile = 'p'\nprofiles = { p = { approval_policy = \"never\" } }\n", 1], ["[profiles.unused]\napproval_policy = \"never\"\n", 0], ["[tui]\napproval_policy = \"never\"\n", 0],
    ["approval_policy = \"on-request\"\nsandbox_mode = \"workspace-write\"\napprovals_reviewer = \"user\"\n", 0], ["notes = \"\"\"\napproval_policy = \"never\"\n\"\"\"\n", 0],
    ["model = \"o3\" # approval_policy = \"never\"\n", 0],
    // An allowlist of the defaults: what 0.166 adds is refused, not missed.
    ["approval_policy = { granular = { sandbox_approval = false, rules = false, skill_approval = false, request_permissions = false, mcp_elicitations = false } }\n", 1],
    ["[approval_policy.granular]\nsandbox_approval = false\nrules = false\n", 1], ["approval_policy = \"untrusted\"\n", 1], ["approvals_reviewer = \"auto_review\"\n", 1],
    ["default_permissions = \"wide\"\n[permissions.wide]\nfilesystem = { \"/\" = \"write\" }\n", 1], ["default_permissions = \":workspace\"\nsandbox_mode = \"read-only\"\n", 0],
  ];
  const tomlWrong = toml.filter(([text, n]) => R.codexModeProblems(text).length !== n).map(([text, n]) => `${JSON.stringify(text)}: ${R.codexModeProblems(text).length} (want ${n})`);
  check("codexModeProblems: the four mode keys at the top level and in the selected profile, nowhere else", tomlWrong.length === 0, tomlWrong.join("; "));
  const codexHome = path.join(tmp, "pure-codex");
  fsSync.mkdirSync(codexHome);
  const noFile = R.modeConfigProblems("codex", { HOME: home, CODEX_HOME: codexHome });
  fsSync.writeFileSync(path.join(codexHome, "config.toml"), "sandbox_mode = \"danger-full-access\"\n");
  const viaHome = R.modeConfigProblems("codex", { HOME: home, CODEX_HOME: codexHome });
  check("modeConfigProblems: $CODEX_HOME/config.toml is read (none: nothing to refuse)", noFile.length === 0 && viaHome.length === 1 && viaHome[0].includes(codexHome), JSON.stringify(viaHome));
  // The system layers (a fake /etc/codex): config.toml, managed_config.toml, requirements.toml.
  const etc = path.join(tmp, "pure-etc-codex");
  const emptyHome = path.join(tmp, "pure-codex-empty");
  fsSync.mkdirSync(etc);
  fsSync.mkdirSync(emptyHome);
  const layer = (files) => {
    for (const name of ["config.toml", "managed_config.toml", "requirements.toml"]) fsSync.rmSync(path.join(etc, name), { force: true, recursive: true });
    for (const [name, text] of Object.entries(files)) fsSync.writeFileSync(path.join(etc, name), text);
    return R.modeConfigProblems("codex", { HOME: home, CODEX_HOME: emptyHome }, { systemDir: etc });
  };
  const layers = [
    [{ "config.toml": "approval_policy = \"never\"\n" }, 1], [{ "managed_config.toml": "sandbox_mode = \"danger-full-access\"\n" }, 1],
    [{ "requirements.toml": "default_permissions = \":danger-full-access\"\n" }, 1], [{ "requirements.toml": "allowed_approval_policies = [\"never\"]\n" }, 1],
    [{ "requirements.toml": "allowed_approval_policies = [\"on-request\", \"never\"]\n[hooks]\nmanaged_dir = \"/opt/acme/hooks\"\n" }, 0], [{}, 0],
  ];
  const layerWrong = layers.map(([files, n]) => [files, n, layer(files)]).filter(([, n, got]) => got.length !== n).map(([files, n, got]) => `${JSON.stringify(files)}: ${got.length} (want ${n})`);
  check("modeConfigProblems: Codex's system layers (config.toml, managed_config.toml, requirements.toml's default and allowed_* lists) are read too", layerWrong.length === 0, layerWrong.join("; "));
  fsSync.rmSync(path.join(codexHome, "config.toml"));
  fsSync.mkdirSync(path.join(codexHome, "config.toml"));
  const unreadable = R.modeConfigProblems("codex", { HOME: home, CODEX_HOME: codexHome }, { systemDir: etc });
  check("modeConfigProblems: a config.toml that exists but cannot be read refuses (its mode cannot be checked)", unreadable.length === 1 && /is unreadable/.test(unreadable[0]), JSON.stringify(unreadable));
  // Cursor: Claude's user permissions.allow merges into cursor-agent's allowlist.
  const cursorHome = (settings) => {
    const dir = fsSync.mkdtempSync(path.join(tmp, "pure-cursor-home-"));
    if (settings !== null) {
      fsSync.mkdirSync(path.join(dir, ".claude"));
      fsSync.writeFileSync(path.join(dir, ".claude", "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
    }
    return R.modeConfigProblems("cursor", { HOME: dir }).length;
  };
  check(
    "modeConfigProblems: Cursor refuses a ~/.claude/settings.json with permissions.allow rules (only ask, none, or not JSON: nothing merged)",
    cursorHome({ permissions: { allow: ["Bash(echo:*)"], deny: [] } }) === 1 && cursorHome({ permissions: { ask: ["Bash(rm:*)"] } }) === 0 && cursorHome(null) === 0 && cursorHome("{ not json") === 0
      && R.modeConfigProblems("claude", { HOME: home }).length === 0,
  );
  const unreadableHome = fsSync.mkdtempSync(path.join(tmp, "pure-cursor-home-"));
  fsSync.mkdirSync(path.join(unreadableHome, ".claude", "settings.json"), { recursive: true });
  const unreadableCursor = R.modeConfigProblems("cursor", { HOME: unreadableHome });
  check("modeConfigProblems: Cursor refuses a ~/.claude/settings.json that exists but cannot be read", unreadableCursor.length === 1 && /is unreadable/.test(unreadableCursor[0]), JSON.stringify(unreadableCursor));
  const notesHome = fsSync.mkdtempSync(path.join(tmp, "pure-cursor-home-"));
  fsSync.mkdirSync(path.join(notesHome, ".cursor", "rules"), { recursive: true });
  fsSync.mkdirSync(path.join(notesHome, ".claude"));
  fsSync.writeFileSync(path.join(notesHome, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { stop: [], sessionStart: [] } }));
  fsSync.writeFileSync(path.join(notesHome, ".claude", "settings.json"), JSON.stringify({ hooks: { PreToolUse: [], PermissionRequest: [] } }));
  const homeNotes = R.cursorHomeNotes(notesHome);
  check(
    "cursorHomeNotes: ~/.cursor/hooks.json's events, Claude's user hook events and ~/.cursor/rules named (event names only); an empty home, none",
    homeNotes.length === 3 && /hooks\.json registers sessionStart, stop;/.test(homeNotes[0]) && /Claude hooks PermissionRequest, PreToolUse;/.test(homeNotes[1]) && /~\/\.cursor\/rules loads too/.test(homeNotes[2])
      && R.cursorHomeNotes(fsSync.mkdtempSync(path.join(tmp, "pure-cursor-home-"))).length === 0,
    JSON.stringify(homeNotes),
  );
  check(
    "cursorConfigDir: $CURSOR_CONFIG_DIR, else $XDG_CONFIG_HOME/cursor, else ~/.cursor",
    R.cursorConfigDir({ CURSOR_CONFIG_DIR: "/c", XDG_CONFIG_HOME: "/x" }, "/home/ada") === "/c" && R.cursorConfigDir({ XDG_CONFIG_HOME: "/x" }, "/home/ada") === "/x/cursor"
      && R.cursorConfigDir({}, "/home/ada") === "/home/ada/.cursor",
  );
  const copy = R.cursorDefaultConfig(JSON.stringify({ version: 1, approvalMode: "unrestricted", sandbox: { mode: "disabled" }, autoAcceptWebSearch: true, runEverythingSettingsPromptStreak: 3, runEverythingSettingsPromptCooldownUntilMs: 1, showSandboxIntro: false, permissions: { allow: ["Shell(*)"], deny: [] }, model: { id: "x" } }));
  check(
    "cursorDefaultConfig: the mode keys gone, permissions emptied, the rest kept; none -> {version: 1}",
    JSON.stringify(copy) === JSON.stringify({ version: 1, permissions: { allow: [], deny: [] }, model: { id: "x" } }) && JSON.stringify(R.cursorDefaultConfig(null)) === JSON.stringify({ version: 1, permissions: { allow: [], deny: [] } }),
    JSON.stringify(copy),
  );
}

// ------------------------------------------------------------------ pure checks: steps files and arguments

{
  const broken = R.parseStepsFile({ defaults: { bogus: 1 }, agents: { claude: [{ until: "(", expect: "maybe", footer: "busy", typo: 1 }, { until: "y", optional: true }] } }, "claude");
  const wants = [/defaults: bogus/, /unknown key typo/, /until: Invalid regular expression/, /expect: one of/, /last step is optional/];
  check("parseStepsFile: a broken steps file names each problem", wants.every((re) => broken.errors.some((e) => re.test(e))), broken.errors.join("; "));
  check("parseStepsFile: steps with no expect (an empty timeline) are refused", R.parseStepsFile([{ until: "x" }], "codex").errors.some((e) => /none has an expect/.test(e)));
  check("parseStepsFile: an agent the file has no steps for is an error", R.parseStepsFile({ agents: { codex: [{ until: "x", expect: "idle" }] } }, "cursor").errors.length > 0);
  check("parseStepsFile: cursor-agent is cursor's alias in a steps file", R.parseStepsFile({ agents: { "cursor-agent": [{ until: "x", expect: "idle" }] } }, "cursor").errors.length === 0);
  // D6 by keystroke: back-tab and each CLI's mode slash commands (a prefix too, split across sends too).
  const typing = (kind, ...sends) => R.parseStepsFile({ agents: { [kind]: [...sends.map((send) => ({ until: "x", send })), { until: "y", expect: "idle" }] } }, kind).errors.filter((e) => /D6/.test(e));
  const keyCases = [
    ["claude", ["\x1b[Z"], 1], ["claude", ["\x1b", "[Z"], 1], ["claude", [["/permissions", "\r"]], 1], ["claude", ["/perm", "issions\r"], 1], ["claude", ["/pl\r"], 1],
    ["codex", [["/approvals", "\r"]], 1], ["codex", ["\x1b[B\x1b[B\r"], 0], ["cursor", ["/run-everything\r"], 1], ["cursor", ["/auto-run"], 1],
    ["claude", [["Explain what /permissions does in one line.", "\r"]], 0], ["claude", ["/model\r"], 0], ["codex", ["\x1b[A"], 0],
  ];
  const keyWrong = keyCases.filter(([kind, sends, n]) => typing(kind, ...sends).length !== n).map(([kind, sends, n]) => `${kind} ${JSON.stringify(sends)}: ${typing(kind, ...sends).length} (want ${n})`);
  check("parseStepsFile: a send typing back-tab or a mode slash command (a prefix, split across sends) is refused (D6); a prompt naming one is not", keyWrong.length === 0, keyWrong.join("; "));
  // D6 on screen: a mode footer ends the recording, refused.
  const engineRun = (kind, text) => {
    const failed = [];
    const io = { frames: [{ text, joined: text, sync: false }], say: () => {}, display: (t) => t, finished: () => failed.length > 0, fail: (code, message) => failed.push({ code, message }), done: () => {}, write: () => {} };
    R.createStepEngine({ steps: R.parseStepsFile([{ until: "never", expect: "idle" }], kind).steps, kind, io }).onFrame(0);
    return failed[0] ?? null;
  };
  const modeHits = ["\u23f5\u23f5 accept edits on (shift+tab to cycle)", "\u23f8 plan mode on", "\u23f5\u23f5 auto mode on", "\u23f5\u23f5 bypass permissions on"].map((footer) => engineRun("claude", `> \n${footer}`));
  const calm = engineRun("claude", "> \n  ? for shortcuts  \u00b7 the reply mentions accept edits on purpose");
  check(
    "createStepEngine: a Claude footer showing accept edits, plan, auto or bypass mode refuses (exit 2, D6); the default footer does not",
    modeHits.every((hit) => hit?.code === R.EXIT.refused && /D6/.test(hit.message)) && calm === null,
    JSON.stringify([...modeHits, calm]),
  );

  const shipped = fsSync.readdirSync(R.STEPS_DIR).filter((name) => name.endsWith(".json")).sort();
  const shippedProblems = [];
  const finishedMisses = [];
  const finishedScreens = { claude: "⏺ Banana\n\n  ? for shortcuts", codex: "• Banana\n\n  100% context left", cursor: "Banana\n│ → Add a follow-up" };
  for (const name of shipped) {
    const json = JSON.parse(fsSync.readFileSync(path.join(R.STEPS_DIR, name), "utf8"));
    if (json.scenario !== name.replace(/\.json$/, "")) shippedProblems.push(`${name}: scenario ${json.scenario}`);
    for (const kind of ["claude", "codex", "cursor"]) {
      const parsed = R.parseStepsFile(json, kind);
      if (parsed.errors.length) shippedProblems.push(`${name} ${kind}: ${parsed.errors.join("; ")}`);
      const last = parsed.steps.at(-1);
      if (last?.send.length) shippedProblems.push(`${name} ${kind}: its last step sends ${JSON.stringify(last.send)}`);
      if (name === "permission-dialog.json" && last?.expect !== "waiting") shippedProblems.push(`${name} ${kind}: ends on ${last?.expect}, not the dialog`);
      if (name === "turn-finished.json" && !(last?.until.test(finishedScreens[kind]) && !last.unless?.test(finishedScreens[kind]))) finishedMisses.push(kind);
    }
  }
  check(
    "the shipped steps files: the four core scenarios, each parsing for claude, codex and cursor, none answering its last screen",
    shipped.join(",") === "idle-prompt.json,permission-dialog.json,turn-finished.json,turn-running.json" && shippedProblems.length === 0,
    `${shipped.join(",")} ${shippedProblems.join(" | ")}`,
  );
  check("turn-finished: each agent's finished step matches a reply of Banana (the regex is case-insensitive)", finishedMisses.length === 0, finishedMisses.join(", "));

  const argsBad = R.parseArgs(["--agent", "toString", "--scenario", "nope", "--cols", "5", "--theme", "blue", "--wat"]).errors;
  check("parseArgs: an unknown agent, scenario, flag, size or theme is a usage error", argsBad.length === 5, argsBad.join("; "));
  check("parseArgs: cursor-agent and agent record as cursor", ["cursor-agent", "agent"].every((a) => R.parseArgs(["--agent", a, "--scenario", "idle-prompt"]).opts.kind === "cursor"));
}

// ------------------------------------------------------------------ pure checks: the scrubber

const identity = [{ text: home, kind: "home" }, { text: FAKE_USER, kind: "user" }, { text: FAKE_NAME, kind: "name" }, { text: "Wren", kind: "name" }, { text: "Tallowmere", kind: "name" }, { text: FAKE_EMAIL, kind: "email" }, { text: FAKE_ORG, kind: "org" }];
{
  const sid = "3f2c1a5e-1111-4222-8333-123456789abc";
  const scrubber = R.createScrubber(identity, { tmpPaths: ["/var/folders/zz/abc123/T/rv-agent-rec-pid1-AbCdEf"] });
  const raw = `\x1b[3;1H${home}/notes ${FAKE_USER.toUpperCase()} ${FAKE_NAME} <${FAKE_EMAIL}> ${FAKE_ORG} ${sid} other@corp.invalid /var/folders/zz/abc123/T/rv-agent-rec-pid1-AbCdEf/acme -var-folders-zz-abc123-T-rv-agent-rec-pid1-AbCdEf-acme ${sid.toUpperCase()} TALLOWMERE`;
  const out = scrubber.scrub(raw);
  check("createScrubber: every replacement keeps the length (no row, wrap or cursor column moves)", out.length === raw.length && out.slice(0, 7) === raw.slice(0, 7));
  check("createScrubber: nothing sensitive is left (TALLOWMERE too), residue() agrees", scrubber.residue(out).length === 0 && scrubber.residue(raw).length >= 5 && !holds(out, "tallowmere"), `${scrubber.residue(out).join(", ")} ${out}`);
  check(
    "createScrubber: D15 fictions in place (/home/ada..., a fiction email domain, one session id for both spellings)",
    out.includes("/home/adal") && /@example[a-z]*\.test/.test(out) && (out.match(/00000000-0000-4000-8000-000000000001/g) || []).length === 2,
    out,
  );

  // An email right after an SGR of each colour kind: the same layout and cursor.
  const layoutProblems = [];
  // ESC then a C0 or DEL (xterm executes or ignores it and stays in the sequence), and ESC CR c (a reset).
  for (const sgr of ["\x1b[38;5;246m", "\x1b[38;2;153;153;153m", "\x1b[1m", "\x1b[48;5;17m\x1b[3m", "\x1b\x07[38;5;246m", "\x1b\x7f[1m", "\x1b\rc", "\x1b(\x07B"]) {
    const stream = `\x1b[2;1H${sgr}${OTHER_EMAIL}\x1b[0m tail ${sgr}${FAKE_EMAIL} \x1b[4;1HWren\x1b[1m Tallowmere\x1b[22m done`;
    const scrubbed = scrubber.scrub(stream);
    const [a, b] = await Promise.all([renderCells(stream), renderCells(scrubbed)]);
    if (scrubbed.length !== stream.length) layoutProblems.push(`${JSON.stringify(sgr)}: length`);
    if (a.cells !== b.cells) layoutProblems.push(`${JSON.stringify(sgr)}: the cells' widths or attributes differ`);
    if (a.cursor !== b.cursor) layoutProblems.push(`${JSON.stringify(sgr)}: cursor ${a.cursor} -> ${b.cursor}`);
    if (holds(b.text, OTHER_EMAIL) || holds(b.text, "tallowmere") || holds(b.text, FAKE_EMAIL)) layoutProblems.push(`${JSON.stringify(sgr)}: not scrubbed: ${b.text.trim()}`);
  }
  check("createScrubber: an email right after an SGR (256-colour, truecolour, bold; after ESC + a C0 or DEL; after ESC CR c) and a name split by one replay with the same cells and cursor", layoutProblems.length === 0, layoutProblems.join("; "));

  const sequences = `\x1b]0;${FAKE_NAME} - ${OTHER_EMAIL}\x07\x1b]8;;https://example.com/u/${FAKE_USER}\x1b\\link\x1b]8;;\x1b\\\x1bP1$r;${FAKE_USER}\x1b\\\x1b(B\x1b[?2026h\x1b= \x9b1mWren\x9b0m Tallowmere`;
  const seqOut = scrubber.scrub(sequences);
  const kept = sequences.replace(/[A-Za-z0-9@.:/\- ]/g, "#") === seqOut.replace(/[A-Za-z0-9@.:/\- ]/g, "#");
  const frames = ["\x1b]0;", "\x07\x1b]8;;https://example.com/u/", "\x1b\\link\x1b]8;;\x1b\\\x1bP1$r", "\x1b\\\x1b(B\x1b[?2026h\x1b= \x9b1m", "\x9b0m "].every((frame) => seqOut.includes(frame));
  check("createScrubber: OSC titles, OSC 8 links and DCS payloads are scrubbed, every escape byte and frame kept", kept && frames && !holds(seqOut, "tallowmere") && !holds(seqOut, FAKE_USER) && !holds(seqOut, OTHER_EMAIL) && !holds(seqOut, "wren"), JSON.stringify(seqOut));

  const uri = scrubber.scrub(`\x1b]8;;file:///srv/Wren%20Tallowmere%2F${FAKE_USER}/cv.pdf\x1b\\cv.pdf\x1b]8;;\x1b\\`);
  check("createScrubber: a name or user right after a %XX in a hyperlink is scrubbed (residue reads it percent-decoded)", !holds(uri, "tallowmere") && !holds(uri, FAKE_USER) && scrubber.residue(uri).length === 0 && scrubber.residue("\x1b]8;;file:///srv/Tallo%77mere\x1b\\x").includes("the name"), JSON.stringify(uri));
  // Raw text holding a backslash escape (a CLI printing JSON): the word after its letter is a word.
  const rawEscaped = `{"m":"ok\\nWren Tallowmere\\t${FAKE_USER}"}`;
  const rawOut = scrubber.scrub(rawEscaped);
  check(
    "createScrubber: a name or user right after a literal backslash escape (\\n, \\t) is scrubbed, the escape kept",
    rawOut.length === rawEscaped.length && !holds(rawOut, "wren") && !holds(rawOut, "tallowmere") && !holds(rawOut, FAKE_USER) && rawOut.includes("ok\\n") && /\\t[a-z]/.test(rawOut),
    rawOut,
  );
  // A hook payload is scrubbed as its decoded JSON: a word after an escape's letter, an email right after one.
  const hookRaw = JSON.stringify({ session_id: sid, last_assistant_message: `Done.\n${FAKE_NAME} asked.\n${OTHER_EMAIL} replied.\tby ${FAKE_USER}`, tool_response: { stdout: "\x1b[1mWren\x1b[0m" }, [home]: true });
  const hookOut = R.scrubPayload(hookRaw, scrubber);
  const hookText = JSON.stringify(hookOut);
  check(
    "scrubPayload: every key and string of a hook payload scrubbed as decoded text (a name after \\n, an email after \\n, an SGR-wrapped name, a key); the payload stays an object",
    typeof hookOut === "object" && hookOut.last_assistant_message.split("\n").length === 3 && !["wren", "tallowmere", OTHER_EMAIL, FAKE_USER, home, sid].some((n) => holds(hookText, n))
      && hookOut.last_assistant_message.includes("@example.test") && scrubber.residue(hookText).length === 0,
    hookText,
  );
  const split = "\x1b[5;1Hops@corp\x1b[5;9H.invalid \x1b[6;1HWren\x1b[1CTallowmere";
  const splitOut = scrubber.scrub(split);
  check("createScrubber: an email split by a cursor move, and words parted by one, are scrubbed (both passes)", !holds(stripEscapes(splitOut), OTHER_EMAIL) && !holds(splitOut, "tallowmere") && !holds(splitOut, "wren") && splitOut.length === split.length, JSON.stringify(splitOut));
  check(
    "residue: read on the text between escapes (an email split by an SGR is found)",
    scrubber.residue("x ops@corp\x1b[1m.invalid y").includes("an email") && scrubber.residue("\x1b]0;ops@corp.invalid\x07").includes("an email"),
  );
}

// verifyFixture's rules, one plant at a time (the fixtures as the scrub might have left them).
{
  const scrubber = R.createScrubber(identity, { tmpPaths: [] });
  let n = 0;
  const verify = async (stream, hookText = null) => {
    n += 1;
    const dir = path.join(tmp, "pure-verify", String(n));
    fsSync.mkdirSync(dir, { recursive: true });
    const scrubbed = [{ t: 0, data: "\x1b[H\x1b[2J ✻ Welcome\r\n" }, { t: 0.1, data: stream }, { t: 0.2, data: "\x1b[30;1H  ? for shortcuts" }];
    const cast = R.castText({ width: 100, height: 30, env: { TERM: "xterm-256color" }, events: scrubbed });
    const hookFiles = hookText === null ? [] : [{ name: "01-Stop.json", text: hookText }];
    const refusals = await R.verifyFixture({ opts: { kind: "claude", cols: 100, rows: 30, scenario: "idle-prompt" }, run: { tmp: dir, version: "2.1.999" }, fixture: { scrubbed, hookFiles, cast, expect: "{}\n" }, scrubber, denylist, Terminal });
    return refusals.join(" | ");
  };
  const castOnly = await verify("\x1b[5;1Hops@corp\x1b[1m.invalid\x1b[22m\r\x1b[2K");
  check("verifyFixture: an email in the cast's text but never on screen refuses as the cast's (and only that)", /^the cast still holds an email$/.test(castOnly), castOnly);
  const screenOnly = await verify("\x1b[6;14Huser\x1b[6;8Hqwerty");
  check("verifyFixture: the user drawn out of order (only the screen shows it) refuses as the screen's", /^the screen at event 1 shows the user$/.test(screenOnly), screenOnly);
  const scrolledOff = await verify(`\x1b[30;9Hcorp.invalid\x1b[30;5Hops@${"\n".repeat(31)}`);
  check("verifyFixture: an email drawn out of order and scrolled off in the same write refuses as the screen's", /^the screen at event 1 shows an email$/.test(scrolledOff), scrolledOff);
  const hookOnly = await verify("x", `${JSON.stringify({ payload: { note: "by Tallowmere" } }, null, 2)}\n`);
  check("verifyFixture: a hook payload still holding the name refuses as that payload's", /^hook payload 01-Stop\.json still holds the name$/.test(hookOnly), hookOnly);
  const denyText = await verify("\x1b[7;1Hquux\x1b[1mforbidden81\x1b[22m\r\x1b[2K");
  check("verifyFixture: the denylist entry split by an SGR and erased refuses as the cast's text, by number only", /^the cast's text holds denylist entry #1$/.test(denyText), denyText.replaceAll(DENY_TOKEN, "<token>"));
  const clean = await verify("\x1b[8;1Hada@example.test is fine");
  check("verifyFixture: a clean fixture passes", clean === "", clean);
  // Each residue rule on the screen only (drawn out of order), the wrap join, a
  // scroll past a fixed scrollback, a title's payload, a percent-encoded name.
  const screenCases = [
    ["a session id drawn out of order", "\x1b[9;14H-4222-8333-123456789abc\x1b[9;1H3f2c1a5e-1111", /^the screen at event 1 shows a UUID$/],
    ["another process's macOS temp path drawn out of order", "\x1b[10;17Hx8yz12abc/T/claude-4410\x1b[10;1H/var/folders/q7/", /^the screen at event 1 shows a temp path$/],
    ["a 36-digit hex id drawn out of order", "\x1b[11;21H0123456789abcdef\x1b[11;40Hz\x1b[11;1H89abcdef0123456789ab", /^the screen at event 1 shows a hex id$/],
    ["the user drawn out of order across a soft wrap at column 100", "\x1b[13;2Huser\x1b[12;96Hqwerty", /^the screen at event 1 shows the user$/],
    ["the user drawn out of order, then 150 lines below it", `\x1b[30;14Huser\x1b[30;8Hqwerty${"\r\n".repeat(150)}`, /^the screen at event 1 shows the user$/],
    ["the denylist entry after a tab in an OSC 2 title", `\x1b]2;x\t${DENY_TOKEN}\x07`, /^the cast's text holds denylist entry #1$/],
    ["a percent-encoded name in an OSC 8 link", "\x1b]8;;file:///srv/Tallo%77mere/cv.pdf\x1b\\cv\x1b]8;;\x1b\\", /^the cast still holds the name$/],
  ];
  const screenWrong = [];
  for (const [what, stream, want] of screenCases) {
    const got = await verify(stream);
    if (!want.test(got)) screenWrong.push(`${what}: ${got.replaceAll(DENY_TOKEN, "<token>") || "(none)"}`);
  }
  check("verifyFixture: a UUID, a temp path and a hex id only the screen shows, the wrap join, a long scroll, a title's payload and a percent-encoded name each refuse alone", screenWrong.length === 0, screenWrong.join("; "));
  const hookSgr = await verify("x", `${JSON.stringify({ payload: { stdout: "\x1b[1mWren\x1b[0m" } }, null, 2)}\n`);
  check("verifyFixture: a payload whose name follows a JSON-escaped SGR (seen once decoded) refuses as that payload's", /^hook payload 01-Stop\.json still holds the name$/.test(hookSgr), hookSgr);
  const hookDeny = await verify("x", `${JSON.stringify({ payload: { msg: `ok\n${DENY_TOKEN}` } }, null, 2)}\n`);
  check("verifyFixture: a payload whose denylist entry follows a JSON \\n refuses as that payload's, by number only", /^hook payload 01-Stop\.json holds denylist entry #1$/.test(hookDeny), hookDeny.replaceAll(DENY_TOKEN, "<token>"));
}

// ------------------------------------------------------------------ pure checks: the self-check and teardown helpers

{
  const runTmp = "/tmp/rv-agent-rec-x-AbCdEf";
  const sid = "3f2c1a5e-1111-4222-8333-123456789abc";
  const dir = "/spool";
  let listing = ["old.spool"];
  const files = new Map();
  const watcher = R.createSpoolWatcher([dir], { list: () => listing, read: (file) => (files.has(path.basename(file)) ? files.get(path.basename(file)) : null) });
  watcher.start();
  watcher.stop();
  const add = (name, text) => {
    listing.push(name);
    if (text !== undefined) files.set(name, text);
    watcher.poll();
  };
  add("sig.Gone0001.pending");
  listing = listing.filter((name) => name !== "sig.Gone0001.pending");
  watcher.poll();
  add("sig.Other001.spool", JSON.stringify({ body: { session: "11111111-2222-4333-8444-555555555555" } }));
  add("sig.Later001.pending", "");
  files.set("sig.Later001.pending", JSON.stringify({ body: { session: sid.toUpperCase() } }));
  watcher.poll();
  add("sig.Tmp00001.pending", JSON.stringify({ body: { cwd: `${runTmp}/acme` } }));
  add("sig.Empty001.pending", "");
  const result = await R.selfCheck({ watcher, logFiles: [], logBefore: new Map(), markers: [sid, runTmp], settleMs: 0, sleep: async () => {} });
  check(
    "selfCheck: entries naming the run's temp dir or a session id (read after it was empty, any case) refuse; vanished, empty and other sessions' entries are notes",
    result.problems.length === 1 && /2 entries/.test(result.problems[0]) && result.notes.length === 2 && result.notes.some((note) => /2 signal-spool entries .* came and went \(or stayed empty\)/.test(note))
      && result.notes.some((note) => /1 signal-spool entry .*another session's/.test(note)),
    JSON.stringify(result),
  );
  const spoolDir = path.join(tmp, "pure-spool");
  fsSync.mkdirSync(spoolDir);
  const real = R.createSpoolWatcher([spoolDir], { intervalMs: 10 });
  real.start();
  fsSync.writeFileSync(path.join(spoolDir, "sig.Quick001.pending"), `{"body":{"session":"${sid}"}}`);
  await sleep(80);
  fsSync.rmSync(path.join(spoolDir, "sig.Quick001.pending"));
  real.stop();
  const quick = await R.selfCheck({ watcher: real, logFiles: [], logBefore: new Map(), markers: [sid], settleMs: 0 });
  check("createSpoolWatcher: an entry that lasted 80 ms was read while it lasted and refuses", quick.problems.length === 1, JSON.stringify(quick));

  const log = path.join(tmp, "pure.log");
  fsSync.writeFileSync(log, `old line naming ${sid}\n`);
  const logBefore = R.logSnapshot([log]);
  fsSync.appendFileSync(log, `[api-auth] miss session=${sid}\n`);
  const idleWatcher = R.createSpoolWatcher([spoolDir]);
  idleWatcher.start();
  idleWatcher.stop();
  const logged = await R.selfCheck({ watcher: idleWatcher, logFiles: [log], logBefore, markers: [sid], settleMs: 0 });
  check("selfCheck: only a log line gained during the run naming the session refuses", logged.problems.length === 1 && /1 line\(s\)/.test(logged.problems[0]), JSON.stringify(logged));

  const missingDir = path.join(tmp, "no-such-spool");
  check(
    "targetProblems: a given --spool-dir or --live-log that does not exist refuses; so does no existing spool dir at all",
    R.targetProblems({ spoolDirs: [missingDir], logFiles: [log] }, { explicit: true }).length === 2 && R.targetProblems({ spoolDirs: [spoolDir], logFiles: [path.join(tmp, "no.log")] }, { explicit: true }).length === 1
      && R.targetProblems({ spoolDirs: [missingDir], logFiles: [] }).length === 1 && R.targetProblems({ spoolDirs: [missingDir, spoolDir], logFiles: [] }).length === 0,
  );
  const targets = R.liveTargets({}, { home: "/home/ada", platform: "darwin", roots: ["/home/ada/acme", "/home/ada/acme-worktrees/wt"] });
  check(
    "liveTargets: with no env, every bare-boot state dir (each checkout's .logs, the per-user default) is watched",
    targets.spoolDirs.join(",") === ["/home/ada/acme/.logs", "/home/ada/acme-worktrees/wt/.logs", "/home/ada/Library/Application Support/scriptorium"].map((d) => `${d}/signal-spool`).join(",")
      && targets.logFiles.length === 6,
    JSON.stringify(targets),
  );
  const named = R.liveTargets({ REPORT_VIEWER_SIGNAL_SPOOL_DIR: "/home/ada/state/signal-spool" }, { roots: ["/home/ada/acme"] });
  check("liveTargets: a signal-spool dir the env names is the only one, its state dir's logs beside it", named.spoolDirs.join() === "/home/ada/state/signal-spool" && named.logFiles[0] === "/home/ada/state/launchd.out.log");

  const rows = R.parsePs(" 10 1 10 Tue Nov  3 10:00:00 2026\n 11 10 10 Tue Nov  3 10:00:01 2026\n 12 11 12 Tue Nov  3 10:00:02 2026\n 13 1 13 Tue Nov  3 10:00:03 2026\n 14 12 12 Tue Nov  3 10:00:04 2026\n");
  check("parsePs + treeOf: the tree under a pid, each with its group and start time", R.treeOf(rows, 10).map((r) => `${r.pid}:${r.pgid}`).join(",") === "10:10,11:10,12:12,14:12" && rows[0].start === "Tue Nov  3 10:00:00 2026");

  // What the watcher must not read: a symlink (never followed) and a FIFO (never
  // waited on: a blocking open would hang the recorder, so it runs in a child).
  const linkDir = path.join(tmp, "pure-spool-link");
  fsSync.mkdirSync(linkDir);
  const linkTarget = path.join(tmp, "pure-spool-target.json");
  fsSync.writeFileSync(linkTarget, `{"body":{"session":"${sid}"}}`);
  const linkWatcher = R.createSpoolWatcher([linkDir]);
  linkWatcher.start();
  fsSync.symlinkSync(linkTarget, path.join(linkDir, "sig.Link0001.pending"));
  linkWatcher.stop();
  const linked = await R.selfCheck({ watcher: linkWatcher, logFiles: [], logBefore: new Map(), markers: [sid], settleMs: 0, sleep: async () => {} });
  check("createSpoolWatcher: a symlink entry is not followed (a note, its target never read)", linked.problems.length === 0 && linked.notes.some((note) => /came and went \(or stayed empty\)/.test(note)), JSON.stringify(linked));
  const fifoScript = path.join(tmp, "pure-fifo.mjs");
  const fifoDir = path.join(tmp, "pure-spool-fifo");
  fsSync.mkdirSync(fifoDir);
  fsSync.writeFileSync(fifoScript, `import { spawnSync } from "node:child_process";
const R = await import(${JSON.stringify(pathToFileURL(RECORDER).href)});
const watcher = R.createSpoolWatcher([${JSON.stringify(fifoDir)}]);
watcher.start();
spawnSync("/usr/bin/mkfifo", [${JSON.stringify(path.join(fifoDir, "sig.Fifo0001.pending"))}]);
watcher.stop();
const result = await R.selfCheck({ watcher, logFiles: [], logBefore: new Map(), markers: ["x"], settleMs: 0 });
console.log(JSON.stringify(result));
process.exit(0);
`);
  const fifo = spawnSync(process.execPath, [fifoScript], { cwd: ROOT, encoding: "utf8", timeout: 8000, killSignal: "SIGKILL", env: { PATH: SYSTEM_PATH.join(path.delimiter), HOME: home, TMPDIR: childTmp } });
  check("createSpoolWatcher: a FIFO entry is never waited on (the check returns, a note)", fifo.status === 0 && /"problems":\[\]/.test(fifo.stdout) && /came and went/.test(fifo.stdout), `status ${fifo.status} ${fifo.signal || ""} ${tail(`${fifo.stdout}${fifo.stderr}`)}`);

  // An entry still empty when the recording stops and written in the settle window.
  const settleDir = path.join(tmp, "pure-spool-settle");
  fsSync.mkdirSync(settleDir);
  const settleWatcher = R.createSpoolWatcher([settleDir]);
  settleWatcher.start();
  const lateFile = path.join(settleDir, "sig.Late0001.pending");
  fsSync.writeFileSync(lateFile, "");
  settleWatcher.stop();
  let settledFor = null;
  const settled = await R.selfCheck({
    watcher: settleWatcher, logFiles: [], logBefore: new Map(), markers: [sid], settleMs: 2500,
    sleep: async (ms) => {
      settledFor = ms;
      fsSync.writeFileSync(lateFile, `{"body":{"session":"${sid}"}}`);
    },
  });
  check("selfCheck: an entry empty at the stop is read again after the settle window, and refuses when it names the session", settled.problems.length === 1 && settledFor === 2500, JSON.stringify({ settled, settledFor }));

  // Each log file is read: the err log too.
  const outLog = path.join(tmp, "pure-out.log");
  const errLog = path.join(tmp, "pure-err.log");
  for (const file of [outLog, errLog]) fsSync.writeFileSync(file, "[boot] listening\n");
  const twoBefore = R.logSnapshot([outLog, errLog]);
  fsSync.appendFileSync(errLog, `[claude-gateway] session=${sid}\n`);
  const two = await R.selfCheck({ watcher: idleWatcher, logFiles: [outLog, errLog], logBefore: twoBefore, markers: [sid], settleMs: 0 });
  check("selfCheck: a line the second log file gained refuses (each file is read)", two.problems.length === 1 && two.problems[0].startsWith(`${errLog}:`), JSON.stringify(two));
}

// The teardown's kill list, from injected ps rows with process.kill stubbed: every
// remembered process and group, never one whose number now belongs to another
// process, never the recorder's own or an ancestor's group, and no group at all
// when the recorder is not in the listing. The pids are above macOS's ceiling
// (99998), so no real process has one.
{
  const me = process.pid;
  const T0 = "Tue Nov  3 10:00:00 2026";
  const T1 = "Tue Nov  3 10:09:00 2026";
  const SELF_PGID = 100900;
  const UP_PGID = 100901;
  const self = [{ pid: me, ppid: 100800, pgid: SELF_PGID, start: T0 }, { pid: 100800, ppid: 1, pgid: UP_PGID, start: T0 }];
  const cli = [
    { pid: 100000, ppid: me, pgid: 100000, start: T0 },
    { pid: 100001, ppid: 100000, pgid: 100000, start: T0 },
    { pid: 100002, ppid: 100001, pgid: 100002, start: T0 },
    { pid: 100003, ppid: 100000, pgid: SELF_PGID, start: T0 },
    { pid: 100004, ppid: 100000, pgid: UP_PGID, start: T0 },
  ];
  let rows = [];
  const tracked = () => {
    const tracker = R.createProcessTracker(100000, { ps: () => rows });
    rows = [...self, ...cli];
    tracker.snapshot();
    return tracker;
  };
  const killList = (now) => {
    const tracker = tracked();
    rows = now;
    const calls = [];
    const realKill = process.kill;
    process.kill = (pid) => {
      calls.push(pid);
      return true;
    };
    try {
      tracker.kill();
    } finally {
      process.kill = realKill;
    }
    return calls.sort((a, b) => a - b).join(",");
  };
  const all = killList([...self, ...cli]);
  check("createProcessTracker.kill: each remembered process and group, never the recorder's or its parent's group", all === "-100002,-100000,100000,100001,100002,100003,100004", all);
  const reused = killList([...self, { pid: 100001, ppid: 1, pgid: 100001, start: T1 }, { pid: 100002, ppid: 1, pgid: 100002, start: T1 }]);
  check("createProcessTracker.kill: a pid now another process (another start time) is not killed, nor a group whose leader's number was reused", reused === "-100000", reused);
  const notListed = killList([...cli]);
  check("createProcessTracker.kill: no group kill when the recorder is not in the listing", notListed === "100000,100001,100002,100003,100004", notListed);

  const tracker = tracked();
  const terminal = { pid: 100500, ppid: 1, pgid: 100500, start: T0 };
  const now = [...self, ...cli, terminal,
    { pid: 100100, ppid: 1, pgid: 100100, start: T1 },
    { pid: 100101, ppid: 100500, pgid: 100101, start: T1 },
    { pid: 100102, ppid: 100002, pgid: 100102, start: T1 },
    { pid: 100103, ppid: 100500, pgid: 100000, start: T1 }];
  const picked = R.cwdKills([100100, 100101, 100102, 100103, 100999], now, tracker);
  const reusedNow = [...self, terminal, { pid: 100002, ppid: 1, pgid: 100002, start: T1 }, { pid: 100104, ppid: 100500, pgid: 100002, start: T1 }];
  const pickedReused = R.cwdKills([100104], reusedNow, tracker);
  check(
    "cwdKills: an orphan, a process below a remembered one and one in a remembered group are killed; a shell under a terminal, and one in a group whose leader's number was reused, are spared",
    picked.kill.join(",") === "100100,100102,100103" && picked.spared.join(",") === "100101" && pickedReused.kill.length === 0 && pickedReused.spared.join(",") === "100104",
    JSON.stringify({ picked, pickedReused }),
  );
}

// ------------------------------------------------------------------ the recorder runs

function stateDir(name) {
  const dir = path.join(tmp, "runs", name);
  const state = path.join(dir, "state");
  fsSync.mkdirSync(path.join(state, "signal-spool"), { recursive: true });
  for (const file of ["launchd.out.log", "launchd.err.log"]) fsSync.writeFileSync(path.join(state, file), "[boot] listening\n");
  return { dir, state, spool: path.join(state, "signal-spool"), log: path.join(state, "launchd.out.log"), out: path.join(dir, "out"), hooks: path.join(dir, "hooks"), report: path.join(dir, "fake") };
}

// Built from nothing: no key of this probe's own env reaches a run.
function parentEnv(run, extra = {}) {
  return {
    HOME: home,
    USER: FAKE_USER,
    LOGNAME: FAKE_USER,
    TMPDIR: childTmp,
    LANG: "en_US.UTF-8",
    PATH: [...DECOY_PATH, fakeBin, ...SYSTEM_PATH].join(path.delimiter),
    ZDOTDIR: path.join(tmp, "zdot"),
    CLAUDECODE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli",
    CODEX_PERMISSION_PROFILE: "workspace",
    ANTHROPIC_BASE_URL: "http://[::ffff:127.0.0.1]:9/gateway",
    TERM_PROGRAM: "FakeTerm",
    REPORT_VIEWER_SIGNAL_URL: signalUrl,
    REPORT_VIEWER_SIGNAL_SPOOL_DIR: run.spool,
    REPORT_VIEWER_BIN_DIR: binDirDecoy,
    REPORT_VIEWER_AGENT_SEARCH_DIRS: "",
    REPORT_VIEWER_REAL_CLAUDE: fakes.claude,
    REPORT_VIEWER_REAL_CODEX: fakes.codex,
    REPORT_VIEWER_REAL_AGENT: fakes.cursor,
    SCRIPTORIUM_PUBLISH_DENYLIST: denylistFile,
    FAKE_AGENT_REPORT: run.report,
    FAKE_SESSION_ID: run.sid,
    FAKE_EMAIL,
    FAKE_NAME,
    FAKE_ORG,
    FAKE_LINGER_TAG: tmp,
    ...(plantRealUser ? { FAKE_REAL_USER: realUser } : {}),
    ...extra,
  };
}

// The guard against a real CLI: every agent the recorder could resolve from this
// env, by the recorder under test and by this checkout's capabilities.js, is a
// fake under the temp dir; HOME is the fake one; no system PATH dir holds an
// agent binary.
function guardProblems(env) {
  const problems = [];
  if (!under(env.HOME)) problems.push("HOME is not the fake home");
  if (env.REPORT_VIEWER_AGENT_SEARCH_DIRS !== "") problems.push("REPORT_VIEWER_AGENT_SEARCH_DIRS is not empty");
  for (const dir of String(env.PATH).split(path.delimiter)) {
    if (!under(dir) && !SYSTEM_PATH.includes(dir)) problems.push(`PATH holds ${dir}`);
    if (SYSTEM_PATH.includes(dir)) for (const name of AGENT_NAMES) if (fsSync.existsSync(path.join(dir, name))) problems.push(`${dir}/${name} exists`);
  }
  const ours = resolveAgentBinariesWith({ env, liveInstance: false, home: env.HOME, pathDirs: String(env.PATH).split(path.delimiter).filter(Boolean), isExecutable: isExecutableFile });
  for (const kind of ["claude", "codex", "cursor"]) {
    if (!under(ours[kind]?.path)) problems.push(`capabilities.js resolves ${kind} to ${ours[kind]?.path}`);
    let theirs;
    try {
      theirs = R.resolveAgentBinary(kind, env, R.cleanAgentEnv(env, { kind }).PATH, { home: env.HOME });
    } catch (error) {
      theirs = { error: error.message };
    }
    if (theirs.binary && !under(theirs.binary)) problems.push(`the recorder resolves ${kind} to ${theirs.binary}`);
  }
  return problems;
}

function record(name, args, extraEnv = {}, { nodeArgs = [], onStart = null, signal = null } = {}) {
  const run = { name, sid: randomUUID(), tag: String(randomInt(100000, 999999)), ...stateDir(name) };
  const env = parentEnv(run, typeof extraEnv === "function" ? extraEnv(run) : extraEnv);
  const given = typeof args === "function" ? args(run) : args;
  const argv = [...given, ...(given.includes("--spool-dir") ? [] : ["--spool-dir", run.spool]), "--live-log", run.log, "--hooks-out", run.hooks];
  const problems = guardProblems(env);
  if (problems.length) {
    check(`${name}: the recorder would run only fakes under the temp dir`, false, `not run: ${problems.join("; ")}`);
    return Promise.resolve({ ...run, code: null, signal: null, output: "(not run)" });
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, RECORDER, ...argv], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d;
    });
    child.stderr.on("data", (d) => {
      output += d;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
    // Once the fake CLI started: onStart(run, its start report), then `signal`
    // ({name, afterMs}) to the recorder.
    const startFile = `${run.report}.start.json`;
    const watch = onStart || signal ? setInterval(() => {
      if (!fsSync.existsSync(startFile)) return;
      clearInterval(watch);
      onStart?.(run, readJson(startFile));
      if (signal) setTimeout(() => child.kill(signal.name), signal.afterMs);
    }, 50) : null;
    child.on("close", (code, exitSignal) => {
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      resolve({ ...run, code, signal: exitSignal, output });
    });
  });
}

// A run's FAKE_DETACH sleeps still alive -> ps lines.
function tagged(tag) {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" });
  return String(ps.stdout).split("\n").filter((line) => line.includes(`86400.${tag}`));
}
async function taggedAfter(tag) {
  let left = tagged(tag);
  for (let i = 0; i < 20 && left.length; i += 1) {
    await sleep(100);
    left = tagged(tag);
  }
  return left;
}
const DECOY_NAMES = { 1: "D", 2: "G", 3: "W", 4: "G's leader", 5: "Y", 6: "P" };
const which = (lines, tag) => lines.map((line) => DECOY_NAMES[line.match(new RegExp(`86400\\.${tag}(\\d)`))?.[1]] || line);

// Steps files only the runs use.
const timeoutSteps = path.join(tmp, "timeout-steps.json");
fsSync.writeFileSync(timeoutSteps, `${JSON.stringify({ scenario: "idle-prompt", agents: { claude: [{ until: `never ${DENY_TOKEN} here`, expect: "idle", timeoutMs: 1500 }] } })}\n`);
// A: the planted strings (see the header).
const plantsA = [
  [`\x1b[20;1H\x1b[38;5;246m${OTHER_EMAIL}\x1b[0m \x1b[38;2;153;153;153m${OTHER_EMAIL}\x1b[0m \x1b[1m${OTHER_EMAIL}\x1b[22m`, 0],
  ["\x1b[21;1HWren\x1b[1m Tallowmere\x1b[22m TALLOWMERE \x1b[22;1Hops@corp\x1b[22;9H.invalid", 0],
  [`\x1b]0;${FAKE_NAME} - ${OTHER_EMAIL}\x07\x1b]8;;https://example.com/u/${FAKE_USER}\x1b\\link\x1b]8;;\x1b\\`, 0],
  [`\x1b[30;1H\x1b[1m${FAKE_NAME}\x1b[0m${"\n".repeat(31)}`, 0],
  ["\x1b[23;1Hwren.tallowmere@mailho", 0],
  ["st.invalid and qwerty", 60],
  ["user ok", 60],
  [`\x1b[24;1H${CLAUDE_ACCOUNT.displayName} · ${CLAUDE_ACCOUNT.organizationName} · /var/folders/q7/x8yz12abc/T/claude-4410 · request 0123456789abcdef0123456789abcdef01 ok`, 0],
];
// A's hook payloads: a name and an email right after a JSON \n, a \u escape.
const hookExtraA = `"by":"${OTHER_EMAIL}","last_assistant_message":${JSON.stringify(`Done.\n${FAKE_NAME} asked.\n${OTHER_EMAIL} replied.`)},"note":"by \\u0054allowmere"`;
// The signal runs' steps: one that never matches (the signal ends the run).
const neverSteps = path.join(tmp, "never-steps.json");
fsSync.writeFileSync(neverSteps, `${JSON.stringify({ scenario: "idle-prompt", agents: { claude: [{ until: "never drawn", expect: "idle", timeoutMs: 30000 }] } })}\n`);
// The bystanders, neither the CLI's: O, an orphan in its own session whose argv
// and cwd are in the runs' TMPDIR (outside every run's temp dir); L, the probe's
// child with its cwd in A's repo (started once A's CLI runs).
const btag = String(randomInt(1000000, 9999999));
const bystanderDir = path.join(childTmp, "bystander-dir");
fsSync.mkdirSync(bystanderDir);
const bystanderArg = path.join(childTmp, `bystander-${btag}`);
spawnSync("/bin/sh", ["-c", `(cd '${bystanderDir}' && exec /usr/bin/perl -e 'use POSIX (); POSIX::setsid(); sleep 600' '${bystanderArg}' </dev/null >/dev/null 2>&1 &)`], { env: {}, stdio: "ignore" });
const psLines = (needle) => String(spawnSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,command="], { encoding: "utf8" }).stdout).split("\n").filter((line) => line.includes(needle));
for (let i = 0; i < 40 && !psLines(`bystander-${btag}`).length; i += 1) await sleep(50);
const bystanderO = psLines(`bystander-${btag}`)[0]?.trim().split(/\s+/).slice(0, 2).map(Number) ?? [];
let bystanderL = null;
// The Cursor config the user has: XDG's (read), ~/.cursor's (a decoy: not read).
const xdg = path.join(tmp, "xdg");
const cursorSource = path.join(xdg, "cursor", "cli-config.json");
fsSync.mkdirSync(path.dirname(cursorSource), { recursive: true });
fsSync.writeFileSync(cursorSource, `${JSON.stringify({ version: 1, approvalMode: "unrestricted", sandbox: { mode: "disabled", networkAccess: "allow" }, autoAcceptWebSearch: true, showSandboxIntro: false, permissions: { allow: ["Shell(*)"], deny: [] }, model: { modelId: "sonnet-4.5" }, authInfo: CURSOR_ACCOUNT }, null, 2)}\n`);
fsSync.mkdirSync(path.join(home, ".cursor"), { recursive: true });
fsSync.writeFileSync(path.join(home, ".cursor", "cli-config.json"), `${JSON.stringify({ version: 1, model: { modelId: "decoy-model" } })}\n`);
// What cursor-agent loads from $HOME whatever CURSOR_CONFIG_DIR says (K's notes):
// ~/.cursor's hooks.json and mcp.json, Claude's user hooks (no permissions.allow).
fsSync.writeFileSync(path.join(home, ".cursor", "hooks.json"), `${JSON.stringify({ version: 1, hooks: { stop: [{ command: "/usr/bin/true" }], beforeSubmitPrompt: [{ command: "/usr/bin/true" }] } })}\n`);
fsSync.writeFileSync(path.join(home, ".cursor", "mcp.json"), `${JSON.stringify({ mcpServers: {} })}\n`);
fsSync.mkdirSync(path.join(home, ".claude"), { recursive: true });
fsSync.writeFileSync(path.join(home, ".claude", "settings.json"), `${JSON.stringify({ permissions: { ask: ["Bash(git push:*)"] }, hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/usr/bin/true" }] }] } })}\n`);
// kc's home: a ~/.claude/settings.json whose permissions.allow cursor-agent merges.
const homeAllow = path.join(tmp, "h2", FAKE_USER);
fsSync.mkdirSync(path.join(homeAllow, ".claude"), { recursive: true });
fsSync.writeFileSync(path.join(homeAllow, ".claude", "settings.json"), `${JSON.stringify({ permissions: { allow: ["Bash(echo:*)"], deny: [] } })}\n`);
const homeAllowSha = sha(path.join(homeAllow, ".claude", "settings.json"));
const cursorSourceSha = sha(cursorSource);
// The Codex config a bypass profile is in.
const codexHome = path.join(tmp, "codex-home");
fsSync.mkdirSync(codexHome);
fsSync.writeFileSync(path.join(codexHome, "config.toml"), "model = \"o3\"\nprofile = \"fast\"\n\n[profiles.fast]\napproval_policy = \"never\"\n");
const codexSha = sha(path.join(codexHome, "config.toml"));
// A crash once the fake runs (crash1) or its --version ran (crash2), the error naming the entry.
const crashModule = path.join(tmp, "crash.cjs");
fsSync.writeFileSync(crashModule, `"use strict";
const fs = require("node:fs");
const when = process.env.CRASH_WHEN_FILE;
const timer = setInterval(() => {
  if (!fs.existsSync(when)) return;
  clearInterval(timer);
  const error = new Error("injected crash near " + process.env.CRASH_TOKEN);
  if (process.env.CRASH_KIND === "reject") Promise.reject(error);
  else throw error;
}, 20);
timer.unref();
`);

const corpusBefore = corpusDigest();
const idle = ["--agent", "claude", "--scenario", "idle-prompt"];
const started = Date.now();
const runs = await Promise.all([
  record("a", (r) => ["--agent", "claude", "--scenario", "turn-finished", "--out", r.out], (r) => ({ FAKE_ONCE: JSON.stringify(plantsA), FAKE_HOOK_EXTRA: hookExtraA, FAKE_DETACH: r.tag }), {
    onStart: (r, started) => {
      if (typeof started?.cwd === "string") bystanderL = spawn("/bin/sleep", [`86401.${btag}`], { cwd: started.cwd, env: {}, stdio: "ignore" });
    },
  }),
  record("b", (r) => [...idle, "--out", r.out], {
    FAKE_EXTRA: JSON.stringify("\x1b[12;24Hforbidden81\x1b[12;20Hquux"),
    FAKE_ONCE: JSON.stringify([["\x1b[14;1Hquux\x1b[1mforbidden81\x1b[22m\r\x1b[2K", 0]]),
    FAKE_HOOK_EXTRA: `"tag":"${DENY_TOKEN}","msg":"ok\\n${DENY_TOKEN}"`,
  }),
  record("c", (r) => [...idle, "--out", r.out], (r) => ({ FAKE_SPOOL_PLANT: r.spool })),
  record("d", (r) => [...idle, "--out", r.out], (r) => ({ FAKE_LOG_PLANT: r.log })),
  record("e", [...idle, "--dry-run"], (r) => ({ FAKE_SPOOL_OTHER: r.spool })),
  record("f", (r) => [...idle, "--out", r.out], { FAKE_LOGIN: "1" }),
  record("g", (r) => [...idle, "--out", r.out], {
    FAKE_EXTRA: JSON.stringify("\x1b[13;14Huser\x1b[13;8Hqwerty"),
    FAKE_ONCE: JSON.stringify([[`\x1b[30;9Hcorp.invalid\x1b[30;5Hops@${"\n".repeat(31)}`, 0]]),
    FAKE_HOOK_EXTRA: "\"uri\":\"file:///srv/Tallo%77mere/cv.pdf\"",
  }),
  record("s", (r) => [...idle, "--out", r.out], (r) => ({ FAKE_SPOOL_TRANSIENT: r.spool })),
  record("t", (r) => [...idle, "--steps", timeoutSteps, "--out", r.out], { FAKE_EXTRA: JSON.stringify(`\x1b[11;5H${DENY_TOKEN}\x1b[12;5Hab${DENY_TOKEN}9\x1b[14;95H${DENY_TOKEN}`) }),
  record("m", (r) => [...idle, "--out", r.out, "--spool-dir", path.join(r.dir, "missing-spool")]),
  record("x", (r) => ["--agent", "codex", "--scenario", "idle-prompt", "--out", r.out], { CODEX_HOME: codexHome }),
  record("v", (r) => [...idle, "--out", r.out], { CLAUDE_CODE_SANDBOXED: "1" }),
  record("k", (r) => ["--agent", "cursor", "--scenario", "idle-prompt", "--out", r.out], { XDG_CONFIG_HOME: xdg, FAKE_EXTRA: JSON.stringify(`\x1b[12;1H${CURSOR_ACCOUNT.displayName} signed in`) }),
  record("kc", (r) => ["--agent", "cursor", "--scenario", "idle-prompt", "--out", r.out], { HOME: homeAllow, XDG_CONFIG_HOME: xdg }),
  ...["SIGINT", "SIGTERM", "SIGHUP"].map((name) => record(name.toLowerCase(), (r) => [...idle, "--steps", neverSteps, "--out", r.out], (r) => ({ FAKE_DETACH: r.tag }), { signal: { name, afterMs: 2500 } })),
  record("crash1", (r) => [...idle, "--out", r.out], (r) => ({ FAKE_DETACH: r.tag, CRASH_KIND: "throw", CRASH_TOKEN: DENY_TOKEN, CRASH_WHEN_FILE: `${r.report}.start.json` }), { nodeArgs: ["--require", crashModule] }),
  record("crash2", (r) => [...idle, "--out", r.out], (r) => ({ CRASH_KIND: "reject", CRASH_TOKEN: DENY_TOKEN, CRASH_WHEN_FILE: `${r.report}.version.json` }), { nodeArgs: ["--require", crashModule] }),
]);
const byName = Object.fromEntries(runs.map((run) => [run.name, run]));
const { a: A, b: B, c: C, d: D, e: E, f: F, g: G, s: S, t: T, m: M, x: X, v: V, k: K, kc: KC, crash1: CRASH1, crash2: CRASH2 } = byName;
const SIGNALLED = [byName.sigint, byName.sigterm, byName.sighup];
const runSeconds = ((Date.now() - started) / 1000).toFixed(1);

// Every refused or failed run: nothing written, its hooks neither.
for (const run of [B, C, D, F, G, S, T, M, X, V, KC, ...SIGNALLED, CRASH1, CRASH2]) {
  check(`${run.name}: nothing written to --out or --hooks-out`, listFiles(run.out).length === 0 && listFiles(run.hooks).length === 0, [...listFiles(run.out), ...listFiles(run.hooks)].join(", "));
}
const printedEntry = runs.filter((run) => run.output.toLowerCase().replace(/\s+/g, "").includes(DENY_TOKEN)).map((run) => run.name);
check("no run printed the denylist entry (not even split across lines)", printedEntry.length === 0, printedEntry.join(", "));

// A: the happy path.
{
  check("A: the recording exits 0", A.code === 0, tail(A.output));
  const base = path.join(A.out, "claude", "2.1.999", "turn-finished");
  const castText = fsSync.existsSync(`${base}.cast`) ? fsSync.readFileSync(`${base}.cast`, "utf8") : "";
  const expect = readJson(`${base}.expect.json`);
  check("A: cast and expect under <out>/claude/<--version>/", Boolean(castText) && Boolean(expect), listFiles(A.out).join(", "));
  const lines = castText.trim().split("\n");
  let header = null;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    /* no cast: the checks above already failed */
  }
  const eventCount = lines.length - 1;
  const timeline = expect?.timeline ?? [];
  check(
    "A: the expect is a recording (agent, version, scenario, date, synthetic false, the cast's sha256)",
    expect?.agent === "claude" && expect?.version === "2.1.999" && expect?.scenario === "turn-finished" && /^\d{4}-\d{2}-\d{2}$/.test(expect?.recorded ?? "")
      && expect?.synthetic === false && expect?.castSha256 === castSha256(Buffer.from(castText, "utf8")),
    JSON.stringify({ ...expect, timeline: undefined }),
  );
  check(
    "A: the timeline is idle, busy, finished at increasing indices, the last one the cast's last event",
    timeline.map((p) => p.state).join(",") === "idle,busy,finished" && timeline.every((p, i) => Number.isInteger(p.event) && (i === 0 || p.event > timeline[i - 1].event))
      && timeline.at(-1)?.event === eventCount - 1,
    `${JSON.stringify(timeline)} of ${eventCount} events`,
  );
  check("A: the cast header is the 100x30 asciicast v2 the corpus reads", header?.version === 2 && header?.width === 100 && header?.height === 30, lines[0]);
  const corpus = spawnSync(process.execPath, [CORPUS_PROBE, "--corpus", A.out], {
    cwd: ROOT, encoding: "utf8", timeout: 240000, env: { HOME: home, PATH: SYSTEM_PATH.join(path.delimiter), TMPDIR: childTmp, LANG: "en_US.UTF-8", PROBE_QUIET: "1" },
  });
  check("A: probe-agent-tui-corpus --corpus <out> replays the recording green (loader, screen and machine paths)", corpus.status === 0, tail(`${corpus.stdout}${corpus.stderr}`));

  const stream = castStream(castText);
  const texts = [castText, stream, stripEscapes(stream)];
  const planted = {
    "the home path": [home, ...tmpForms],
    "the temp dir": ["rv-agent-rec-", "rv-record-agent-fixture-"],
    "the user (split across two writes too)": [FAKE_USER],
    "the email (split across two writes too)": [FAKE_EMAIL, "mailhost"],
    "the name and org (split by an SGR, in capitals, in a title, scrolled off)": ["wren", "tallowmere"],
    "a non-identity email (after each SGR kind, split by a cursor move, in a title)": [OTHER_EMAIL, "corp.invalid"],
    "the session id": [A.sid],
    "the Claude account's name and org (none of it git's)": ["oakhollow", "quillfeather"],
    "another process's macOS temp path": ["x8yz12abc", "/var/folders/q7"],
    "a 34-digit hex id": ["0123456789abcdef0123456789abcdef01"],
    "the host name": os.hostname().length < 3 ? [] : [os.hostname().split(".")[0]],
    "the login": plantRealUser ? [`login ${realUser}`] : [],
  };
  const left = Object.entries(planted).filter(([, needles]) => needles.some((needle) => texts.some((text) => holds(text, needle)))).map(([what]) => what);
  if (texts.some((text) => /\bbram\b/i.test(text))) left.push("the Claude account's first name");
  check("A: every planted string is gone from the cast, its stream and the stream's text", left.length === 0, left.join(", "));
  check(
    "A: D15 fictions in their place (/home/ada..., a fiction email, session 00000000-0000-4000-8000-000000000001)",
    castText.includes("/home/adal") && /@example[a-z]*\.test/.test(castText) && castText.includes("00000000-0000-4000-8000-000000000001"),
  );
  check("A: the escape sequences around the plants are intact", stream.includes("\x1b[38;5;246m") && stream.includes("\x1b[38;2;153;153;153m") && stream.includes("\x1b]8;;https://example.com/u/") && stream.includes("\x1b[22;9H"));

  const hookFiles = listFiles(A.hooks);
  check("A: --hooks-out holds the SessionStart, UserPromptSubmit and Stop payloads in order", hookFiles.join(",") === "01-SessionStart.json,02-UserPromptSubmit.json,03-Stop.json", hookFiles.join(","));
  const payloads = hookFiles.map((f) => readJson(path.join(A.hooks, f)));
  check(
    "A: each payload carries agent, version, scenario, event and the scrubbed payload (fiction session id, no home, temp path or planted email)",
    payloads.length === 3 && payloads.every((p) => p?.agent === "claude" && p?.version === "2.1.999" && p?.scenario === "turn-finished"
      && p?.payload?.session_id === "00000000-0000-4000-8000-000000000001" && String(p?.payload?.transcript_path).startsWith("/home/adal")
      && typeof p?.payload?.by === "string" && !holds(JSON.stringify(p), "rv-agent-rec-") && !holds(JSON.stringify(p), A.sid) && !holds(JSON.stringify(p), OTHER_EMAIL)),
    JSON.stringify(payloads[0]),
  );
  const stopPayload = payloads.at(-1)?.payload;
  const stopText = JSON.stringify(payloads.at(-1) ?? null);
  check(
    "A: a name and an email right after a JSON \\n, and a \\u-escaped name, are scrubbed as the decoded text (the payload still a JSON object, its lines kept)",
    typeof stopPayload === "object" && stopPayload !== null && typeof stopPayload.last_assistant_message === "string"
      && /^Done\.\n\S+ \S+ asked\.\n\S+@\S+ replied\.$/.test(stopPayload.last_assistant_message) && typeof stopPayload.note === "string"
      && !["wren", "tallowmere", "ops@corp", "corp.invalid"].some((needle) => holds(stopText, needle)),
    stopText,
  );
  check("A: nothing about hooks went into the corpus out dir", !listFiles(A.out).some((f) => /hooks/.test(f)), listFiles(A.out).join(", "));

  const seen = readJson(`${A.report}.run.json`);
  const versionSeen = readJson(`${A.report}.version.json`);
  for (const [label, got] of [["the session", seen], ["--version", versionSeen]]) {
    const keys = got?.keys ?? ["(no report)"];
    const dirty = keys.filter((key) => /^(?:REPORT_VIEWER|SCRIPTORIUM)_|^(?:ZDOTDIR|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT|CODEX_PERMISSION_PROFILE|TERM_PROGRAM|ANTHROPIC_BASE_URL)$/.test(key));
    check(
      `A: the fake CLI's env (${label}): no prefixed key, ZDOTDIR, nesting marker or loopback base URL; only the fake's and the system dirs on PATH; HOME kept`,
      Boolean(got) && dirty.length === 0 && got.PATH === [fakeBin, ...SYSTEM_PATH].join(path.delimiter) && got.HOME === home,
      `${dirty.join(", ")} ${got?.PATH ?? ""}`,
    );
  }
  check(
    "A: its argv is exactly --settings <capture file> --setting-sources project,local --permission-mode default",
    Array.isArray(seen?.argv) && seen.argv.length === 6 && seen.argv[0] === "--settings" && /rv-agent-rec-[^/]+\/capture\.json$/.test(seen.argv[1])
      && seen.argv.slice(2).join(" ") === "--setting-sources project,local --permission-mode default",
    JSON.stringify(seen?.argv),
  );
  check("A: its terminal queries were answered (cursor position; background colour, dark)", seen?.dsr === true && seen?.osc === "rgb:1e1e/1e1e/1e1e", JSON.stringify({ dsr: seen?.dsr, osc: seen?.osc }));
  check("A: it found no signal URL to POST to, no rv-signal-post and no decoy to run", seen?.posted === false && seen?.postError === null && seen?.shimRan === false && seen?.decoyRan === false, JSON.stringify(seen));
  check("A: its cwd is the scratch repo under the recorder's temp dir", typeof seen?.cwd === "string" && /rv-agent-rec-[^/]+\/acme$/.test(seen.cwd), seen?.cwd);
  const leftA = await taggedAfter(A.tag);
  check("A: teardown: D, G, Y, W and P (env {}, each reachable by one rule) are gone", leftA.length === 0, which(leftA, A.tag).join(", "));
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const lPid = bystanderL?.pid;
  check(
    "A: teardown: L (the probe's child, cwd in A's repo, not the CLI's) is left running and named",
    Boolean(lPid) && bystanderL.exitCode === null && bystanderL.signalCode === null && alive(lPid) && new RegExp(`teardown: left running 1 process \\(pid ${lPid}\\) with a cwd in the temp dir`).test(A.output),
    `${lPid ? `pid ${lPid} ${bystanderL.signalCode || bystanderL.exitCode || "alive"}` : "not started"}; ${tail(A.output)}`,
  );
  if (bystanderL && bystanderL.exitCode === null) bystanderL.kill("SIGKILL");
}

// B: the denylist.
{
  check("B: a denylist hit refuses (exit 2)", B.code === 2, tail(B.output));
  check("B: the entry out of order on screen is named by number", /the screen at event \d+ shows denylist entry #1\b/.test(B.output), tail(B.output));
  check("B: the entry split by an SGR and erased in one write is named as the cast's text", /the cast's text holds denylist entry #1\b/.test(B.output), tail(B.output));
  check("B: the entry in a hook payload is named by publish hygiene on agent-hooks-raw", /agent-hooks-raw\/claude\/2\.1\.999\/idle-prompt\/\d+-\w+\.json:\d+ denylist entry #1\b/.test(B.output), tail(B.output));
  check("B: the entry in a payload (after a JSON \\n too) is named as that payload's, by number", /hook payload \d+-\w+\.json holds denylist entry #1\b/.test(B.output), tail(B.output));
}

// C, D, S: the self-check.
{
  check("C: a spool entry naming the run's temp dir, written by the CLI's --version, that stays refuses (exit 2)", C.code === 2 && /signal-spool .*: 1 entry that appeared during the recording names the run's session or temp dir/.test(C.output), tail(C.output));
  check("C: the refusal never prints the entry", !C.output.includes("/api/terminals/t1/signal"), tail(C.output));
  check("D: a log line naming the run's session refuses (exit 2), the line never printed", D.code === 2 && /1 line\(s\) it gained during the recording name the run's session/.test(D.output) && !D.output.includes("class=shim"), tail(D.output));
  check("S: a spool entry naming the run's session that lasted 250 ms refuses (exit 2)", S.code === 2 && /signal-spool .*: 1 entry .*names the run's session or temp dir/.test(S.output), tail(S.output));
}

// E: the default dry run, another session's spool entry beside it.
{
  const wrote = [...E.output.matchAll(/^dry run: wrote (\S+\.(?:cast|expect\.json))$/gm)].map((m) => m[1]);
  const dryRoot = wrote.length ? path.resolve(wrote[0], "..", "..", "..") : "";
  const insideChildTmp = wrote.length === 2 && wrote.every((file) => file.startsWith(`${childTmp}${path.sep}rv-agent-rec-dry-`) && fsSync.existsSync(file));
  check("E: --dry-run exits 0 and prints the cast and expect paths in a kept rv-agent-rec-dry- temp dir", E.code === 0 && insideChildTmp, tail(E.output));
  check("E: another session's spool entry is a note, not a refusal", /self-check: 1 signal-spool entry .* was another session's/.test(E.output), tail(E.output));
  check("E: its hooks went to --hooks-out", listFiles(E.hooks).includes("01-SessionStart.json"), listFiles(E.hooks).join(", "));
  if (dryRoot && path.basename(dryRoot).startsWith("rv-agent-rec-dry-")) fsSync.rmSync(dryRoot, { recursive: true, force: true });
  check("E: the real corpus is untouched (no claude/2.1.999, same bytes)", corpusDigest() === corpusBefore && !fsSync.existsSync(path.join(CORPUS_DIR, "claude", "2.1.999")));
}

check("F: a CLI asking for a login exits 3 (Q-AGENT-LOGIN)", F.code === 3 && /asking for a login/.test(F.output), tail(F.output));

// G: residue only the screen or a payload shows.
{
  check("G: residue refuses (exit 2)", G.code === 2, tail(G.output));
  check("G: the user drawn out of order is named as the screen's", /the screen at event \d+ shows the user/.test(G.output), tail(G.output));
  check("G: an email drawn out of order and scrolled off in one write is named as the screen's", /the screen at event \d+ shows an email/.test(G.output), tail(G.output));
  check("G: a payload holding the name only once its percent-encoding is read is named as that payload's", /hook payload \d+-\w+\.json still holds the name/.test(G.output), tail(G.output));
}

check(
  "T: a step timing out exits 1, its regex and last screen (a soft-wrapped row joined, the entry inside a longer word too) printed with denylist entry #1 in each entry's place",
  T.code === 1 && /did not match in 1500 ms/.test(T.output) && (T.output.match(/<denylist entry #1>/g) || []).length >= 4,
  tail(T.output).replaceAll(DENY_TOKEN, "<token>"),
);
check("M: a --spool-dir that does not exist refuses (exit 2) before anything runs", M.code === 2 && /does not exist/.test(M.output) && !fsSync.existsSync(`${M.report}.version.json`), tail(M.output));
check(
  "X: Codex with a profile setting approval_policy \"never\" refuses (exit 2, D6) before it runs; its config.toml unchanged",
  X.code === 2 && /D6/.test(X.output) && /profile "fast".*approval_policy = "never"/.test(X.output) && !fsSync.existsSync(`${X.report}.version.json`) && sha(path.join(codexHome, "config.toml")) === codexSha,
  tail(X.output),
);
check("V: Claude with CLAUDE_CODE_SANDBOXED set refuses (exit 2, D6) before it runs", V.code === 2 && /CLAUDE_CODE_SANDBOXED/.test(V.output) && !fsSync.existsSync(`${V.report}.version.json`), tail(V.output));

// K: Cursor's config copy.
{
  check("K: the Cursor recording exits 0", K.code === 0 && listFiles(K.out).includes("cursor/2026.10.22-abc1234/idle-prompt.cast"), tail(K.output));
  const seen = readJson(`${K.report}.run.json`);
  let config = null;
  try {
    config = JSON.parse(seen?.cursorConfig ?? "null");
  } catch {
    /* checked below */
  }
  check("K: CURSOR_CONFIG_DIR is a dir under the recorder's temp dir", typeof seen?.CURSOR_CONFIG_DIR === "string" && /rv-agent-rec-[^/]+\/cursor-config$/.test(seen.CURSOR_CONFIG_DIR), seen?.CURSOR_CONFIG_DIR);
  check(
    "K: its cli-config.json is the XDG one without approvalMode, sandbox, autoAcceptWebSearch, showSandboxIntro, permissions emptied, the rest kept",
    Boolean(config) && !["approvalMode", "sandbox", "autoAcceptWebSearch", "showSandboxIntro"].some((key) => key in config) && JSON.stringify(config.permissions) === "{\"allow\":[],\"deny\":[]}"
      && config.model?.modelId === "sonnet-4.5",
    seen?.cursorConfig,
  );
  check("K: the user's cli-config.json is byte-identical after the run", sha(cursorSource) === cursorSourceSha);
  const castK = fsSync.existsSync(path.join(K.out, "cursor", "2026.10.22-abc1234", "idle-prompt.cast")) ? fsSync.readFileSync(path.join(K.out, "cursor", "2026.10.22-abc1234", "idle-prompt.cast"), "utf8") : "";
  check("K: the Cursor account's name (its cli-config.json authInfo, none of it git's) is gone from the cast", Boolean(castK) && !holds(castK, "wickham") && !/\bsable\b/i.test(castK), castK ? "still there" : "no cast");
  check(
    "K: what cursor-agent loads from HOME anyway is named: ~/.cursor/hooks.json's events, Claude's user hooks, mcp.json",
    /note: ~\/\.cursor\/hooks\.json registers beforeSubmitPrompt, stop/.test(K.output) && /note: ~\/\.claude\/settings\.json registers Claude hooks PreToolUse/.test(K.output) && /note: ~\/\.cursor\/mcp\.json loads too/.test(K.output),
    tail(K.output),
  );
}
check(
  "KC: Cursor with a ~/.claude/settings.json permissions.allow rule refuses (exit 2, D6) before it runs; the file unchanged",
  KC.code === 2 && /D6/.test(KC.output) && /settings\.json has 1 permissions\.allow rule/.test(KC.output) && !fsSync.existsSync(`${KC.report}.version.json`) && sha(path.join(homeAllow, ".claude", "settings.json")) === homeAllowSha,
  tail(KC.output),
);

// SIGINT, SIGTERM, SIGHUP to the recorder mid-recording: the kills run first
// (W's cwd is in the temp dir probe-lib's SIGINT/SIGTERM handler removes), then
// SIGINT and SIGTERM end the recorder by the signal and a SIGHUP ends its steps.
for (const run of SIGNALLED) {
  const leftSig = await taggedAfter(run.tag);
  const ended = run.name === "sighup" ? run.code === 1 && run.signal === null : run.code === null && run.signal === run.name.toUpperCase();
  check(
    `${run.name}: a ${run.name.toUpperCase()} to the recorder mid-recording runs the teardown (${run.name === "sighup" ? "exit 1" : "then ends it by the signal"}): D, G, Y, W and P gone`,
    ended && fsSync.existsSync(`${run.report}.start.json`) && leftSig.length === 0,
    `exit ${run.code} ${run.signal || ""}; left ${which(leftSig, run.tag).join(", ") || "none"}; ${tail(run.output)}`,
  );
}

// crash1, crash2: a crash prints its stack redacted and runs the teardown.
{
  for (const run of [CRASH1, CRASH2]) {
    check(`${run.name}: a ${run.name === "crash1" ? "throw in a timer" : "rejected promise"} exits 1 with the stack's entry printed as denylist entry #1`, run.code === 1 && /injected crash near <denylist entry #1>/.test(run.output), tail(run.output));
  }
  const leftCrash = await taggedAfter(CRASH1.tag);
  check("crash1: the crash's teardown ended the CLI's tree (D, G, Y, W, P)", leftCrash.length === 0, which(leftCrash, CRASH1.tag).join(", "));
}

// ------------------------------------------------------------------ over every run

check("no recorder run reached the signal server", signalHits === 0, `${signalHits} request(s)`);
const ran = decoysRan();
check("no decoy ran (each .viewer-bin spelling, the bin dir and its symlink, the generated dir)", ran.length === 0, ran.map((file) => path.relative(tmp, file)).join(", "));
check("no spool entry or log line reached the happy run's state dir", fsSync.readdirSync(A.spool).length === 0 && fsSync.readFileSync(A.log, "utf8") === "[boot] listening\n");

check(
  "teardown: O (an orphan in its own session, argv and cwd in the runs' TMPDIR, outside every run's temp dir) outlives every run",
  bystanderO.length === 2 && bystanderO[1] === 1 && psLines(`bystander-${btag}`).some((line) => Number(line.trim().split(/\s+/)[0]) === bystanderO[0]),
  bystanderO.length ? `pid ${bystanderO[0]} gone` : "not started",
);
spawnSync("pkill", ["-9", "-f", `bystander-${btag}`]);
function survivors() {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=,command="], { encoding: "utf8" });
  const ownGuard = new RegExp(`--rv-probe-dir=${tmp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`);
  return String(ps.stdout).split("\n").filter((line) => tmpForms.some((t) => line.includes(t)) && !ownGuard.test(line) && !line.includes(`bystander-${btag}`));
}
let left = survivors();
for (let i = 0; i < 20 && left.length; i += 1) {
  await sleep(100);
  left = survivors();
}
check("teardown: no process naming the temp dir outlives its run (the fake's child included)", left.length === 0, left.join(" | "));

// Negative controls: the detectors above can fire.
{
  const run = { sid: randomUUID(), report: path.join(tmp, "control"), spool: path.join(tmp, "control-spool") };
  const env = { ...parentEnv(run), PATH: [fakeBin, ...SYSTEM_PATH].join(path.delimiter) };
  const before = signalHits;
  const child = spawn(fakes.claude, [], { env, stdio: ["pipe", "ignore", "ignore"], cwd: tmp });
  for (let i = 0; i < 100 && !fsSync.existsSync(`${run.report}.run.json`); i += 1) await sleep(50);
  child.kill("SIGKILL");
  spawnSync("pkill", ["-f", `fake-lingerer ${tmp}`]);
  const seen = readJson(`${run.report}.run.json`);
  check("control: the fake run straight from a live terminal's env does POST and reports the prefixed keys", signalHits === before + 1 && seen?.posted === true && seen.keys.includes("REPORT_VIEWER_SIGNAL_URL"), JSON.stringify(seen?.posted));
  const decoy = spawnSync(path.join(viewerBinLink, "rv-decoy"), [], { encoding: "utf8" });
  check("control: a decoy run leaves its marker and exits 97", decoy.status === 97 && decoysRan().length === ran.length + 1);
}

// Whatever a broken recorder might have left: the FAKE_DETACH sleeps by tag.
for (const run of runs) spawnSync("pkill", ["-9", "-f", `86400\\.${run.tag}`]);
spawnSync("pkill", ["-9", "-f", `86401\\.${btag}`]);
spawnSync("pkill", ["-9", "-f", `bystander-${btag}`]);
server.close();
console.log(`  (the ${runs.length} recorder runs took ${runSeconds} s)`);
finish("probe-record-agent-fixture");
