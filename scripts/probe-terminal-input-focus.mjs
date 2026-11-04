#!/usr/bin/env node
// Regression probe: terminal keystrokes must follow DOM FOCUS, not the stale
// activeWindow pointer. Reproduces the activeWindow/focus DESYNC a notification
// toast's focus-restore (or any focus bounce with many terminals) produces:
// terminal A is the activeWindow + in edit mode, but terminal B's xterm actually
// holds DOM focus (focused directly, bypassing the click handler that syncs the
// pointer). The user is "in edit mode" typing into B's visible Claude menu; we
// press arrows and assert they reach B's pty.
//   Buggy gate (activeWindow.terminalId === session.id only): DROPS them — the
//     "no input / arrows don't select even in edit mode" bug (2026-06-24).
//   Fixed gate (forward when this terminal holds DOM focus): forwards them.
// Exit 0 = pass, 1 = the bug is back.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, launchBrowser, spawnProbeServer, tmpDir, waitForProbeServer } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => JSON.stringify(s).replace(/\\u001b/g, "\\x1b");
async function waitForHttp(u, t) { const dl = Date.now() + t; while (Date.now() < dl) { try { const r = await fetch(u); if (r.ok) return; } catch {} await sleep(150); } throw new Error("no server " + u); }

const baseDir = tmpDir("desync", { reap: true });
for (const d of ["reports", "state", "workspaces"]) fs.mkdirSync(path.join(baseDir, d), { recursive: true });
fs.writeFileSync(path.join(baseDir, "reports", "a.md"), "# A\n\nx.\n");
const BLOG = path.join(baseDir, "b.log");
const PROG = path.join(baseDir, "menu.cjs");
fs.writeFileSync(PROG, `
const fs=require('fs'); const LOG=process.argv[2];
process.stdout.write('\\x1b[?1049h\\x1b[?1006h\\x1b[?1002h\\x1b[?1003h');
process.stdout.write('MENU\\r\\n> one\\r\\n  two\\r\\n');
try{process.stdin.setRawMode(true);}catch(e){}
process.stdin.resume();
let resizeSeq=0, pendingResize=null;
function finishResize(reason) {
  if (!pendingResize) return;
  const pending=pendingResize; pendingResize=null; clearTimeout(pending.timer);
  fs.appendFileSync(LOG+'.resizes',JSON.stringify({seq:pending.seq,reason,elapsed:Date.now()-pending.started})+'\\n');
  process.stdout.write('\\x1b[H\\x1b[2JRESIZE-'+reason.toUpperCase()+'-'+pending.seq);
}
process.stdout.on('resize',()=>{
  if (!fs.existsSync(LOG+'.resize-probe')) return;
  if (pendingResize) finishResize('superseded');
  pendingResize={seq:++resizeSeq,started:Date.now(),timer:setTimeout(()=>finishResize('timeout'),2000)};
  // Codex waits for this cursor-position report before repainting after SIGWINCH.
  process.stdout.write('\\x1b[3;7H\\x1b[6n');
});
let inputTail='';
process.stdin.on('data',d=>{
  const data=d.toString('latin1');
  fs.appendFileSync(LOG,JSON.stringify(data)+'\\n');
  inputTail=(inputTail+data).slice(-100);
  if (pendingResize && inputTail.includes('\\x1b[3;7R')) {
    inputTail=''; finishResize('reply');
  }
});
fs.writeFileSync(LOG+'.started','y'); setInterval(()=>{},1000);
`);

const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, PORT: String(port),
  REPORTS_DIR: path.join(baseDir, "reports"), REPORT_VIEWER_STATE_DIR: path.join(baseDir, "state"),
  REPORT_VIEWER_WORKSPACES_DIR: path.join(baseDir, "workspaces"), REPORT_VIEWER_WORKTREES_ROOT: path.join(baseDir, "state/wt"),
  REPORT_VIEWER_FILE_ROOTS: `${baseDir}:${os.tmpdir()}:${os.homedir()}`,
  SLACK_APP_TOKEN: "", SLACK_RELAY_URL: "", SLACK_RELAY_TOKEN: "", SLACK_API_TOKEN: "", SLACK_API_KEY: "", LINEAR_API_KEY: "", LINEAR_API_TOKEN: "",
  REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_LEAK_SWEEP: "0" };
// probe-lib spawn: baseDir in argv (the pkill below matches the server too),
// plus the exit hook + orphan guard if this probe dies first.
const server = spawnProbeServer({ dir: baseDir, cwd: ROOT, env });
let slog = ""; server.stdout.on("data", (d) => (slog += d)); server.stderr.on("data", (d) => (slog += d));
const say = (m) => process.stdout.write(m + "\n");
const readB = () => { try { return fs.readFileSync(BLOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
let browser;

try {
  await waitForProbeServer(server); // its OWN listen line, not any 200
  await waitForHttp(`${url}/api/config`, 15000);
  // launchBrowser puts the profile under baseDir: Chrome's argv names the dir,
  // so the orphan guard / pkill -f <baseDir> end it if this probe is SIGKILLed mid-test.
  browser = await launchBrowser({ dir: baseDir, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.evaluate(async () => { const c = await window.__workspaces.create({ name: "WS" }); return c && (c.id || c.workspace?.id); });
  await sleep(900);

  // Two terminals in the SAME workspace.
  for (let i = 0; i < 2; i++) {
    // Spawn via the toolbar button (vim-mode-agnostic) rather than a key command:
    // the new-terminal command is now the bare `e` key, which only fires in normal
    // mode, and creating a terminal can leave the app mid-edit between iterations.
    await page.click("#addTerminalButton");
    await page.waitForFunction((n) => document.querySelectorAll("[data-terminal-id]").length >= n, { timeout: 8000 }, i + 1);
    await sleep(1500);
  }
  const all = await page.$$eval("[data-terminal-id]", (els) => els.map((e) => e.dataset.terminalId));
  const A = all[0], B = all[1];
  say(`A=${A.slice(0, 8)}  B=${B.slice(0, 8)}`);
  await sleep(1500);

  const clickTerm = (id) => page.evaluate((x) => { const el = document.querySelector(`[data-terminal-id="${x}"]`); (el?.closest(".terminal-window") || el)?.click(); }, id);

  // Launch the menu+logger in B.
  await clickTerm(B); await sleep(200);
  await page.keyboard.press("i"); await sleep(250);
  await page.keyboard.type(`node ${PROG} ${BLOG}`); await page.keyboard.press("Enter");
  for (let i = 0; i < 40 && !fs.existsSync(BLOG + ".started"); i++) await sleep(150);
  say(`menu in B started: ${fs.existsSync(BLOG + ".started")}`);
  await page.keyboard.press("Escape"); await sleep(200);

  // Make A the activeWindow + edit mode.
  await clickTerm(A); await sleep(200);
  await page.keyboard.press("i"); await sleep(250);

  // DESYNC: focus B's xterm textarea DIRECTLY (no click) — models a toast/focus
  // restore that bypasses the click handler. activeWindow stays A; B holds focus.
  const desynced = await page.evaluate((b) => {
    const ta = document.querySelector(`[data-terminal-id="${b}"] .xterm-helper-textarea`);
    if (!ta) return { ok: false };
    ta.focus();
    const editing = [...document.querySelectorAll(".window-editing")].map((e) => e.dataset?.terminalId?.slice(0, 8));
    const activeIn = document.activeElement?.closest?.("[data-terminal-id]")?.dataset?.terminalId?.slice(0, 8);
    return { ok: true, editingPointer: editing, focusIsIn: activeIn };
  }, B);
  say(`desync: activeWindow(editing pointer)=${JSON.stringify(desynced.editingPointer)}  DOM-focus in=${desynced.focusIsIn}  (A=${A.slice(0,8)} B=${B.slice(0,8)})`);

  const before = readB().length;
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await sleep(700);
  const got = readB().slice(before);
  const pass = got.length > 0 && desynced.focusIsIn === B.slice(0, 8) && JSON.stringify(desynced.editingPointer) === JSON.stringify([A.slice(0, 8)]);
  say(`\nB's pty received: ${got.map(esc).join(" ") || "(NOTHING)"}`);
  say(`RESULT: arrows reach the FOCUSED terminal (pointer=A, focus=B) = ${got.length ? "YES" : "NO"}`);
  say(pass ? "\n✓ PASS — keystrokes follow DOM focus, not the stale activeWindow pointer"
           : "\n✗ FAIL — keys dropped when activeWindow lags the focused terminal (regression)");
  if (!pass) process.exitCode = 1;

  // Claude requests ?1003 any-motion mode. A browser can emit hundreds of
  // mouse samples in one paint; xterm surfaces each beside real keys via
  // onData. They must coalesce to the latest point instead of flooding the
  // daemon input queue (the 2026-08-12 ptyhost livelock trigger).
  const beforeMotion = readB().length;
  const dispatched = await page.evaluate((b) => {
    const screen = document.querySelector(`[data-terminal-id="${b}"] .xterm-screen`);
    const rect = screen?.getBoundingClientRect();
    if (!screen || !rect?.width || !rect?.height) return 0;
    for (let i = 0; i < 200; i += 1) {
      screen.dispatchEvent(new MouseEvent("mousemove", {
        bubbles: true,
        clientX: rect.left + 2 + (i % Math.max(1, Math.floor(rect.width - 4))),
        clientY: rect.top + Math.floor(rect.height / 2),
        buttons: 0,
      }));
    }
    return 200;
  }, B);
  await sleep(500);
  const motionBytes = readB().slice(beforeMotion).join("");
  const motions = [...motionBytes.matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]/g)]
    .filter((m) => (Number(m[1]) & 32) !== 0);
  const motionPass = dispatched === 200 && motions.length >= 1 && motions.length <= 3;
  say(`any-motion reports after ${dispatched} same-frame moves: ${motions.length}`);
  say(motionPass
    ? "✓ PASS — ephemeral mouse motion coalesces to the latest sample"
    : "✗ FAIL — mouse motion flooded or disappeared");
  if (!motionPass) process.exitCode = 1;

  // A durable event in the same paint invalidates the queued hover. It must
  // not be followed by an old RAF-delayed position sample.
  const beforeOrdered = readB().length;
  await page.evaluate((b) => {
    const screen = document.querySelector(`[data-terminal-id="${b}"] .xterm-screen`);
    const rect = screen?.getBoundingClientRect();
    if (!screen || !rect?.width || !rect?.height) return;
    screen.dispatchEvent(new MouseEvent("mousemove", {
      bubbles: true,
      clientX: rect.left + 10,
      clientY: rect.top + 10,
      buttons: 0,
    }));
    const textarea = document.querySelector(`[data-terminal-id="${b}"] .xterm-helper-textarea`);
    textarea?.focus();
  }, B);
  await page.keyboard.press("ArrowUp");
  await sleep(300);
  const orderedBytes = readB().slice(beforeOrdered).join("");
  const orderedMotions = [...orderedBytes.matchAll(/\x1b\[<(\d+);\d+;\d+[Mm]/g)]
    .filter((m) => (Number(m[1]) & 32) !== 0);
  const orderedPass = orderedBytes.includes("\x1b[A") && orderedMotions.length === 0;
  say(orderedPass
    ? "✓ PASS — a durable event cancels older queued hover motion"
    : `✗ FAIL — durable event was reordered with hover: ${esc(orderedBytes)}`);
  if (!orderedPass) process.exitCode = 1;

  // A real application can wait two seconds for a cursor-position response
  // before drawing its resized screen. Automatic replies must survive normal
  // mode even though that mode deliberately gates user keys and focus reports.
  await page.evaluate(async (id) => {
    const api = await import("/js/window.js");
    api.setActiveWindow({ type: "terminal", terminalId: id }, { focus: false });
    api.setVimMode("normal");
  }, B);
  fs.writeFileSync(BLOG + ".resize-probe", "armed");
  for (const [index, label] of ["expanded", "restored"].entries()) {
    const started = Date.now();
    await page.evaluate(async () => (await import("/js/window.js")).toggleWindowPopOut());
    await page.waitForFunction(async (id, seq) => {
      const { terminalViews } = await import("/js/core/state.js");
      const view = terminalViews.get(id);
      const buffer = view.terminal.buffer.active;
      const first = buffer.getLine(buffer.viewportY)?.translateToString(true) || "";
      return first.includes(`RESIZE-REPLY-${seq}`) || first.includes(`RESIZE-TIMEOUT-${seq}`);
    }, { timeout: 3000, polling: 20 }, B, index + 1);
    const elapsed = Date.now() - started;
    const completed = fs.readFileSync(BLOG + ".resizes", "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const result = completed.find((entry) => entry.seq === index + 1);
    const resizePass = result?.reason === "reply" && elapsed < 700;
    say(resizePass
      ? `✓ PASS — ${label} normal-mode terminal answers cursor query and redraws in ${elapsed}ms`
      : `✗ FAIL — ${label} normal-mode terminal waited ${elapsed}ms (${result?.reason || "no reply"})`);
    if (!resizePass) process.exitCode = 1;
  }
} catch (e) {
  process.exitCode = 1;
  say("ERROR: " + e.message + "\n" + (e.stack || "").split("\n").slice(0, 3).join("\n"));
  say(slog.slice(-1200));
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGKILL");
  // Ptyhost daemons outlive their server by design — pkill this run's unique
  // tmp dir so they don't leak (the 2026-07-06 pty-exhaustion incident; same
  // backstop probe-lib uses).
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", baseDir], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch {}
}
