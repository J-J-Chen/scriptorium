#!/usr/bin/env node
// Fake `codex` for the Reviews probes (REPORT_VIEWER_REAL_CODEX=<a wrapper
// named codex that runs this file>, so ps still classifies it as Codex). Never
// talks to a model or the network.
//
//   codex app-server …   answers the read-only JSON-RPC calls
//       pr-review-agent-settings.js makes: config/read → a fixture config
//       (model fixture-model, effort ultra), model/list → no models, anything
//       else → {}. Notifications (no id) are ignored.
//   codex …              an interactive stand-in: enables bracketed paste
//       (CSI ?2004h), scrolls its UI to the bottom rows like the real TUI
//       (the activity sampler reads only the screen's footer rows), draws a
//       composer row "» " (Codex at Ultra effort) with the cursor on it,
//       echoes a bracketed paste (or typed characters) into that row, and on
//       Enter shows a busy footer ("esc to interrupt") for
//       REVIEWS_FAKE_CODEX_WORK_MS (default 1500) before printing a result, a
//       "Worked for" separator and an empty composer again. Ctrl-C exits.
//
// Environment:
//   REVIEWS_FAKE_CODEX_LOG  file that receives JSON lines: one
//       {at, start:{argv, cwd}} record at launch, then {at, hex} for every
//       stdin chunk (exact bytes, hex-encoded) — the probes assert the paste
//       and the separate Enter from it.
//   REVIEWS_FAKE_CODEX_WORK_MS  how long a submitted turn stays busy.
//   REVIEWS_FAKE_CODEX_LAUNCH_TURN=1  treat the prompt after `--` (the
//       launch prompt) as the first submitted turn, like the real Codex.
//   REVIEWS_FAKE_CODEX_STOP_HOOK=1  after every turn, run the root Stop hook
//       the wrapper configured (`-c hooks.Stop=[{hooks=[{…command="…"…}]}]`)
//       with a Stop payload on stdin, like the real Codex — so the server sees
//       its real completion signal instead of a test seam. The payload names
//       no transcript, so it never binds a resumable session.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";

const LOG = process.env.REVIEWS_FAKE_CODEX_LOG || "";
const WORK_MS = Math.max(0, Number(process.env.REVIEWS_FAKE_CODEX_WORK_MS) || 1500);
const LAUNCH_TURN = process.env.REVIEWS_FAKE_CODEX_LAUNCH_TURN === "1";
const STOP_HOOK = process.env.REVIEWS_FAKE_CODEX_STOP_HOOK === "1";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const SESSION_ID = randomUUID();

function record(entry) {
  if (!LOG) return;
  try { fs.appendFileSync(LOG, `${JSON.stringify({ at: Date.now(), ...entry })}\n`); } catch { /* best effort */ }
}

// The Stop hook commands from the wrapper's `-c hooks.Stop=…` config value.
function stopHookCommands(argv) {
  const commands = [];
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] !== "-c" || !argv[i + 1].startsWith("hooks.Stop=")) continue;
    for (const match of argv[i + 1].matchAll(/command=("(?:[^"\\]|\\.)*")/gu)) {
      try { commands.push(JSON.parse(match[1])); } catch { /* not a command string */ }
    }
  }
  return commands;
}

function runStopHook(turnId, message) {
  const payload = JSON.stringify({
    hook_event_name: "Stop", session_id: SESSION_ID, turn_id: turnId, cwd: process.cwd(),
    stop_hook_active: false, last_assistant_message: message,
  });
  for (const command of stopHookCommands(process.argv.slice(2))) {
    const child = spawn("/bin/sh", ["-c", command], { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(payload);
    record({ stopHook: { turnId } });
  }
}

function appServer() {
  const config = { model: "fixture-model", model_reasoning_effort: "ultra" };
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (request?.id == null) return;
    const result = request.method === "config/read" ? { config, origins: {}, layers: [] }
      : request.method === "model/list" ? { data: [], nextCursor: null } : {};
    process.stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
  });
  process.stdin.on("end", () => process.exit(0));
}

function interactive() {
  record({ start: { argv: process.argv.slice(2), cwd: process.cwd() } });
  const out = (text) => process.stdout.write(text);
  let composer = "";
  let pending = ""; // bytes not yet parsed (a split escape sequence)
  let inPaste = false;
  let busy = false;
  let turns = 0;

  const drawComposer = () => out(`\r\x1b[2K» ${composer}`);
  const submit = (text = composer) => {
    if (busy) return;
    const prompt = text.trim();
    composer = "";
    busy = true;
    turns += 1;
    const turn = turns;
    out(`\r\x1b[2K» ${prompt.slice(0, 60)}\r\n\r\n• Working (0s • esc to interrupt)\r\n`);
    setTimeout(() => {
      busy = false;
      out(`\x1b[1A\r\x1b[2K• Turn ${turn} finished: fixture review complete.\r\n─ Worked for 1s ─\r\n`);
      drawComposer();
      if (STOP_HOOK) runStopHook(`turn-${turn}`, `Turn ${turn} finished: fixture review complete.`);
    }, WORK_MS);
  };

  const consume = (text) => {
    pending += text;
    while (pending) {
      if (inPaste) {
        const end = pending.indexOf(PASTE_END);
        if (end < 0) {
          // Keep a possible partial terminator for the next chunk.
          const keep = Math.min(pending.length, PASTE_END.length - 1);
          composer += pending.slice(0, pending.length - keep).replace(/[\r\n]+/g, " ");
          pending = pending.slice(pending.length - keep);
          if (!busy) drawComposer();
          return;
        }
        composer += pending.slice(0, end).replace(/[\r\n]+/g, " ");
        pending = pending.slice(end + PASTE_END.length);
        inPaste = false;
        if (!busy) drawComposer();
        continue;
      }
      if (pending.startsWith(PASTE_START)) {
        pending = pending.slice(PASTE_START.length);
        inPaste = true;
        continue;
      }
      if (pending[0] === "\x1b") {
        if (PASTE_START.startsWith(pending)) return; // wait for the rest
        pending = pending.slice(1); // other escapes are ignored
        continue;
      }
      const char = pending[0];
      pending = pending.slice(1);
      if (char === "\x03") {
        out("\r\n");
        process.exit(0);
      }
      if (char === "\r" || char === "\n") submit();
      else if (char === "\x7f") { composer = composer.slice(0, -1); if (!busy) drawComposer(); }
      else if (char >= " ") { composer += char; if (!busy) drawComposer(); }
    }
  };

  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (data) => {
    record({ hex: Buffer.from(data, "utf8").toString("hex") });
    consume(data);
  });
  process.stdin.on("end", () => process.exit(0));
  process.on("SIGHUP", () => process.exit(0));
  out("\x1b[?2004h");
  out("OpenAI Codex (review fixture)\r\n");
  out("\r\n".repeat(Math.max(1, (process.stdout.rows || 24) - 2)));
  drawComposer();
  const args = process.argv.slice(2);
  const separator = args.indexOf("--");
  if (LAUNCH_TURN && separator >= 0 && args[separator + 1]) submit(args[separator + 1].replace(/\s+/gu, " "));
}

if (process.argv.includes("app-server")) appServer();
else interactive();
