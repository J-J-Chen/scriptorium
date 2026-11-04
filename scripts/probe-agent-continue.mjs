// probe-agent-continue.mjs — the stops chip's one-click Continue end to end
// (POST /api/agents/continue-stopped, agent-continue.js) against a real
// isolated server, a real pty and a FAKE Claude TUI: no provider account or API
// call. The fake runs as the foreground `claude` (the generated zsh function
// runs REPORT_VIEWER_REAL_CLAUDE, `node …/claude`, so preexec and ps both see
// Claude), turns bracketed paste on, draws a Claude-like frame (the "⏺ API
// Error: …" row, the turn's completion row, its input box with a dim
// placeholder, the status rows), echoes a paste into the box, starts a turn on
// Enter, and records every byte it receives.
//   - the route: 415 json-required for a non-JSON body, 400 invalid_request for
//     a malformed one, both the HTTP kit's envelope ({ok: false, code, error});
//   - a Claude root StopFailure finishes the turn with activity.stop;
//   - refusals type nothing: a stale stopAt, Claude's own PID-map status
//     "waiting" (a dialog), a typed draft on screen, a stray keystroke, a stop
//     that is not continuable, a Claude that exited back to zsh;
//   - continued: exactly ESC[200~continue ESC[201~ then \r reach Claude (also
//     with the runner's notice painted over the box's opening rule, the real
//     post-sleep frame); the terminal runs again without its stop, the
//     agent-stopped card resolves and the completion hot item clears; the same
//     click again is stale;
//   - a paste Claude never shows in its box is never Entered.
// Teardown: harness.shutdown() (pkill of its state dir) and the fixture root,
// a reaped tmpDir (the fake Claude's argv names it).
// Run: node scripts/probe-agent-continue.mjs (registered in probe-all.sh).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, connectTerminal, finish, sleep, tmpDir } from "./probe-lib.mjs";

const root = tmpDir("agent-continue", { reap: true });
const viewerBin = path.join(root, "viewer-bin");
const fakeClaude = path.join(root, "claude");
const controlPath = path.join(root, "claude-control.json");
const inputLogPath = path.join(root, "claude-input.log");
const pidPath = path.join(root, "claude-pid");
const tokenPath = path.join(root, "claude-token");
const claudeConfig = path.join(root, "claude-config");
const transcriptRoot = path.join(root, "claude-projects");
const project = path.join(transcriptRoot, "fixture");
const SESSION_ID = "c0471a0e-5555-4666-8777-888899990000";
const transcriptPath = path.join(project, `${SESSION_ID}.jsonl`);
const SLEEP_ERROR = "API Error: Your computer went to sleep mid-response. The response above may be incomplete.";
const PASTE = "\x1b[200~continue\x1b[201~";

for (const dir of [viewerBin, path.join(claudeConfig, "sessions"), project, path.join(root, "app"), path.join(root, "reports"), path.join(root, "workspaces")]) {
  fs.mkdirSync(dir, { recursive: true });
}
// .viewer-bin inherits report-viewer's `"type": "module"` in a checkout.
fs.writeFileSync(path.join(viewerBin, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
fs.writeFileSync(
  transcriptPath,
  [
    JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId: SESSION_ID }),
    JSON.stringify({ type: "assistant", effort: "xhigh", message: { model: "claude-opus-4-8" }, sessionId: SESSION_ID }),
  ].join("\n") + "\n",
);
fs.writeFileSync(inputLogPath, "");

// The fake Claude. State comes from the control file ({seq, mode, notice,
// draft, echo, exit}); every paint ends its status row with "p<seq>" so the
// probe can wait for the frame to reach the server.
fs.writeFileSync(
  fakeClaude,
  `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(tokenPath)}, process.env.REPORT_VIEWER_AGENT_INVOCATION_TOKEN || "");
const RULE = "─".repeat(100);
const NOTICE = "report-viewer: Claude inference connection failed; the request was not replayed.";
const state = { seq: 0, mode: "busy", notice: false, box: "", echo: true, history: "" };
const at = (row, text) => "\\x1b[" + row + ";1H" + text;
function paint() {
  let frame = "\\x1b[2J\\x1b[H" + at(1, "⏺ Working on the weekly audit.");
  if (state.history) frame += at(6, "\\x1b[48;2;55;55;55m❯ " + state.history + "\\x1b[49m");
  if (state.mode === "stop") {
    frame += at(3, "⏺ ${SLEEP_ERROR}") + at(4, "✻ Cooked for 1m 3s · done 8:59 AM");
  } else {
    frame += at(17, "✻ Thinking… (esc to interrupt · " + ticks + "s)");
  }
  frame += at(18, state.notice ? NOTICE + "─".repeat(100 - NOTICE.length) : RULE);
  frame += at(19, "❯\\u00a0" + (state.box || "\\x1b[2mTry \\"fix lint errors\\"\\x1b[22m"));
  frame += at(20, RULE) + at(21, "  Opus 4.8 (1M) · xhigh · ▓▓▓ 93% left · p" + state.seq);
  frame += at(22, "  ⏵⏵ bypass permissions on (shift+tab to cycle)");
  frame += "\\x1b[19;" + (3 + [...state.box].length) + "H";
  process.stdout.write(frame);
}
// A working turn's spinner ticks (every tick is output the sampler reads).
let ticks = 1;
setInterval(() => {
  if (state.mode !== "busy") return;
  ticks += 1;
  process.stdout.write(at(17, "\\x1b[2K✻ Thinking… (esc to interrupt · " + ticks + "s)") + "\\x1b[19;" + (3 + [...state.box].length) + "H");
}, 400);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write("\\x1b[?1049h\\x1b[?2004h");
paint();
let pending = "";
let pasting = false;
let pasted = "";
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  fs.appendFileSync(${JSON.stringify(inputLogPath)}, text);
  pending += text;
  while (pending) {
    if (pasting) {
      const end = pending.indexOf("\\x1b[201~");
      if (end < 0) { pasted += pending; pending = ""; break; }
      pasted += pending.slice(0, end);
      pending = pending.slice(end + 6);
      pasting = false;
      if (state.echo) state.box += pasted;
      pasted = "";
      paint();
      continue;
    }
    if (pending.startsWith("\\x1b[200~")) { pasting = true; pending = pending.slice(6); continue; }
    if (pending[0] === "\\x1b") {
      const csi = /^\\x1b\\[[0-9;?]*[ -\\/]*[@-~]/.exec(pending);
      if (!csi && pending.length < 8) break;
      pending = pending.slice(csi ? csi[0].length : 1);
      continue;
    }
    const ch = pending[0];
    pending = pending.slice(1);
    if (ch === "\\r") {
      if (state.box) { state.history = state.box; state.box = ""; state.mode = "busy"; paint(); }
    } else if (ch >= " ") {
      state.box += ch;
      paint();
    }
  }
});
setInterval(() => {
  let next;
  try { next = JSON.parse(fs.readFileSync(${JSON.stringify(controlPath)}, "utf8")); } catch { return; }
  if (!next || next.seq === state.seq) return;
  if (next.exit) { process.stdout.write("\\x1b[?2004l\\x1b[?1049l"); process.exit(0); }
  Object.assign(state, { seq: next.seq, mode: next.mode || state.mode, notice: Boolean(next.notice), echo: next.echo !== false });
  if (typeof next.draft === "string") state.box = next.draft;
  paint();
}, 50);
`,
  { mode: 0o755 },
);

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_NOTIF: "1",
    REPORT_VIEWER_NOTIF_TEST: "1",
    REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS: "0",
    REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS: "0",
    REPORT_VIEWER_NOTIF_ONLINE_CHECK: "0",
    REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1",
    REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
    REPORT_VIEWER_WINDOW_DESCRIPTIONS: "0",
    REPORT_VIEWER_BIN_DIR_OVERRIDE: viewerBin,
    REPORT_VIEWER_REAL_CLAUDE: fakeClaude,
    REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT: transcriptRoot,
    CLAUDE_CONFIG_DIR: claudeConfig,
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(root, "app"),
    REPORTS_DIR: path.join(root, "reports"),
    REPORT_VIEWER_WORKSPACES_DIR: path.join(root, "workspaces"),
  },
});
const base = `http://127.0.0.1:${harness.port}`;

const getJson = async (route) => (await fetch(`${base}${route}`)).json();
async function postContinue(body, contentType = "application/json") {
  const response = await fetch(`${base}/api/agents/continue-stopped`, {
    method: "POST",
    headers: { "content-type": contentType },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const summary = async (id) => (await getJson("/api/terminals")).terminals.find((entry) => entry.id === id) || null;
const agentCard = async (id) =>
  (await getJson("/api/notifications")).notifications.find((entity) => entity.id === `agent:${id}`) || null;
const hotItem = async (id) => (await getJson("/api/tasks")).tasks.find((task) => task.id === `hot:${id}`) || null;
const inputLog = () => fs.readFileSync(inputLogPath, "utf8");
async function until(predicate, timeoutMs = 10000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(50);
  }
}

// Claude's own PID-map record (readTrustedClaudePidMap: bound to the process
// start and the session the root's hooks bound).
function writeClaudePidMap(status) {
  const pid = Number(fs.readFileSync(pidPath, "utf8"));
  const localStart = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim();
  const startedAt = Date.parse(localStart);
  fs.writeFileSync(
    path.join(claudeConfig, "sessions", `${pid}.json`),
    JSON.stringify({
      pid,
      sessionId: SESSION_ID,
      cwd: os.homedir(),
      startedAt: startedAt + 10,
      procStart: new Date(startedAt).toUTCString().replace(/ GMT$/, ""),
      status,
      updatedAt: Date.now() - 1000,
      statusUpdatedAt: Date.now() - 1000,
    }),
  );
}

let controlSeq = 0;
let viewer = null;
// Repaint the fake and wait until its frame reached the server.
async function paint(fields) {
  controlSeq += 1;
  fs.writeFileSync(controlPath, JSON.stringify({ ...fields, seq: controlSeq }));
  await viewer.waitFor(new RegExp(`p${controlSeq}\\b`), 8000);
  await sleep(150);
}

try {
  const terminal = await harness.createTerminal({ cols: 100, rows: 24 });
  const id = terminal.id;
  viewer = await connectTerminal(harness.port, id);
  await viewer.settle(300, 5000);
  viewer.send("claude\r");
  await viewer.waitFor(/Thinking/, 8000);
  await until(async () => (await summary(id))?.activity?.state === "running", 8000, "running");
  const token = fs.readFileSync(tokenPath, "utf8");
  const signal = async (type, body) => {
    const response = await fetch(`${base}/api/terminals/${id}/signal?type=${type}&invocation=${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json().catch(() => ({}))) };
  };
  const bound = await signal("claude-session-start", {
    hook_event_name: "SessionStart",
    session_id: SESSION_ID,
    transcript_path: transcriptPath,
    cwd: os.homedir(),
    source: "startup",
    model: "claude-opus-4-8",
    permission_mode: "bypassPermissions",
  });
  check("setup: the fake Claude's root is bound", bound.status === 200, JSON.stringify(bound));
  writeClaudePidMap("idle");

  // A root StopFailure ends the turn as a stop (the frame first, like Claude).
  async function stopTurn({ notice = false, error = "server_error", message = SLEEP_ERROR } = {}) {
    const before = (await summary(id))?.activity?.stop?.at || null;
    await paint({ mode: "stop", notice, draft: "" });
    const posted = await signal("claude-stop-failure", {
      hook_event_name: "StopFailure",
      session_id: SESSION_ID,
      transcript_path: transcriptPath,
      cwd: os.homedir(),
      error,
      error_details: "",
      last_assistant_message: message,
    });
    const stopped = await until(async () => {
      const entry = await summary(id);
      return entry?.activity?.state === "finished" && entry.activity.stop && entry.activity.stop.at !== before
        ? entry.activity
        : null;
    }, 12000, "a finished turn with a stop");
    return { posted, activity: stopped };
  }
  // A Continue that must type nothing.
  async function refused(name, items, want) {
    const logBefore = inputLog();
    const answer = await postContinue({ items });
    await sleep(400);
    const got = answer.body?.results?.[0];
    check(
      `${name} -> ${want}, nothing typed`,
      answer.status === 200 && answer.body?.ok === true && got?.terminalId === items[0].terminalId &&
        (Array.isArray(want) ? want.includes(got?.result) : got?.result === want) && inputLog() === logBefore,
      JSON.stringify({ answer: answer.body, typed: inputLog().slice(logBefore.length) }),
    );
    return got;
  }
  // A Continue that must type exactly the paste and Enter, and run the turn.
  async function continued(name, stop) {
    const logBefore = inputLog();
    const answer = await postContinue({ items: [{ terminalId: id, stopAt: stop.at }] });
    const got = answer.body?.results?.[0];
    await until(() => inputLog().length >= logBefore.length + PASTE.length + 1, 5000, "the Enter").catch(() => {});
    await sleep(300);
    const after = await summary(id);
    const card = await agentCard(id);
    const hot = await hotItem(id);
    check(
      `${name}: continued`,
      answer.status === 200 && got?.result === "continued",
      JSON.stringify(answer.body),
    );
    check(
      `${name}: Claude received exactly ESC[200~continue ESC[201~ then \\r`,
      inputLog().slice(logBefore.length) === `${PASTE}\r`,
      JSON.stringify(inputLog().slice(logBefore.length)),
    );
    check(
      `${name}: the terminal runs again without its stop`,
      after?.activity?.state === "running" && !Object.prototype.hasOwnProperty.call(after.activity, "stop"),
      JSON.stringify(after?.activity),
    );
    check(
      `${name}: the agent-stopped card resolved (superseded by the new turn)`,
      !card || (/^resolved/.test(card.state) && card.resolvedReason === "superseded"),
      JSON.stringify(card),
    );
    check(`${name}: the completion hot item cleared`, !hot || hot.state !== "open", JSON.stringify(hot));
    await viewer.waitFor(/❯ continue/, 5000).catch(() => {});
    return got;
  }

  // --- 1. the route's shape ---------------------------------------------------------
  const first = await stopTurn({ notice: true });
  const firstCard = await agentCard(id);
  const firstHot = await hotItem(id);
  check(
    "setup: the StopFailure finished the turn with a continuable sleep stop",
    first.posted.status === 200 && first.activity.stop.reason === "sleep" && first.activity.stop.continuable === true,
    JSON.stringify(first),
  );
  check("setup: an agent-stopped card and an open completion item", firstCard?.type === "agent-stopped" && firstHot?.state === "open",
    JSON.stringify({ firstCard, firstHot }));
  {
    const logBefore = inputLog();
    const text = await postContinue(JSON.stringify({ items: [{ terminalId: id, stopAt: first.activity.stop.at }] }), "text/plain");
    const form = await postContinue(`items=${id}`, "application/x-www-form-urlencoded");
    check(
      "route: a non-JSON body -> 415 json-required in the envelope (a CORS-simple POST never types)",
      [text, form].every((answer) => answer.status === 415 && answer.body?.ok === false && answer.body.code === "json-required" &&
        answer.body.error === "Send the request as JSON.") && inputLog() === logBefore,
      JSON.stringify({ text, form }),
    );
    const malformed = [
      await postContinue({ items: "all" }),
      await postContinue({ items: [] }),
      await postContinue({ items: [{ terminalId: id }] }),
      await postContinue({ items: Array.from({ length: 65 }, (_, i) => ({ terminalId: `t${i}`, stopAt: first.activity.stop.at })) }),
      await postContinue("{"),
    ];
    check(
      "route: a malformed body -> 400 invalid_request in the envelope",
      malformed.every((answer) => answer.status === 400 && answer.body?.ok === false && answer.body.code === "invalid_request" &&
        typeof answer.body.error === "string" && answer.body.error !== "") && inputLog() === logBefore,
      JSON.stringify(malformed),
    );
  }

  // --- 2. refusals type nothing --------------------------------------------------------
  await refused("a stale stopAt", [{ terminalId: id, stopAt: "2026-01-01T00:00:00.000Z" }], "stale");
  writeClaudePidMap("waiting");
  await refused("Claude's own status says a dialog is up", [{ terminalId: id, stopAt: first.activity.stop.at }], "dialog");
  writeClaudePidMap("idle");
  await paint({ mode: "stop", notice: true, draft: "half typed" });
  await refused("a typed draft in the box", [{ terminalId: id, stopAt: first.activity.stop.at }], "draft");
  await paint({ mode: "stop", notice: true, draft: "" });
  {
    // A keystroke right before the click: refused either way it races (the
    // box shows it, input since the checks began, or it sits in front of the
    // paste), and never Entered.
    const logBefore = inputLog();
    viewer.send("x");
    const answer = await postContinue({ items: [{ terminalId: id, stopAt: first.activity.stop.at }] });
    await sleep(400);
    const typed = inputLog().slice(logBefore.length);
    check(
      "a stray keystroke before the click is never Entered",
      answer.status === 200 && ["draft", "input-raced"].includes(answer.body?.results?.[0]?.result) && !typed.includes("\r"),
      JSON.stringify({ answer: answer.body, typed }),
    );
    await paint({ mode: "stop", notice: true, draft: "" });
  }

  // --- 3. continued: the real post-sleep frame (notice over the opening rule) ----------
  await continued("the runner notice over the opening rule", first.activity.stop);
  await refused("the same click again", [{ terminalId: id, stopAt: first.activity.stop.at }], "stale");

  // --- 4. continued: a plain box ----------------------------------------------------------
  const second = await stopTurn({ notice: false });
  await continued("a plain empty box", second.activity.stop);

  // --- 5. a paste Claude never shows is never Entered --------------------------------
  const third = await stopTurn({ notice: false });
  await paint({ mode: "stop", notice: false, draft: "", echo: false });
  {
    const logBefore = inputLog();
    const answer = await postContinue({ items: [{ terminalId: id, stopAt: third.activity.stop.at }] });
    await sleep(400);
    const got = answer.body?.results?.[0];
    check(
      "a paste the box never shows -> input-raced, no Enter",
      got?.result === "input-raced" && inputLog().slice(logBefore.length) === PASTE,
      JSON.stringify({ answer: answer.body, typed: inputLog().slice(logBefore.length) }),
    );
  }

  // --- 6. a usage-limit stop is not offered ---------------------------------------------
  await paint({ mode: "busy", notice: false, draft: "", echo: true });
  await until(async () => (await summary(id))?.activity?.state === "running", 8000, "running again");
  const limited = await stopTurn({ error: "rate_limit", message: "API Error: You've hit your usage limit · resets 3pm" });
  check("a usage-limit stop is not continuable", limited.activity.stop.continuable === false, JSON.stringify(limited.activity.stop));
  await refused("a usage-limit stop", [{ terminalId: id, stopAt: limited.activity.stop.at }], "not-continuable");

  // --- 7. a Claude that exited: zsh never gets the word -----------------------------------
  {
    const bytesBefore = viewer.bytes.length;
    controlSeq += 1;
    fs.writeFileSync(controlPath, JSON.stringify({ seq: controlSeq, exit: true }));
    await until(async () => !(await summary(id))?.activity?.stop, 8000, "the stop dropped on exit");
    await refused("a Claude that exited to zsh", [{ terminalId: id, stopAt: limited.activity.stop.at }], ["stale", "exited"]);
    check("zsh never received the word", !viewer.bytes.slice(bytesBefore).includes("continue"));
  }
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  viewer?.close();
  await harness.shutdown();
  // The fake Claude's argv names the fixture root, not the state dir.
  try {
    execFileSync("pkill", ["-f", root], { stdio: "ignore" });
  } catch {
    /* nothing left to end */
  }
  fs.rmSync(root, { recursive: true, force: true });
}
finish("probe-agent-continue");
