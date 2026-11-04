#!/usr/bin/env node
// Regression probe: renderWindows() must be transparent to the keyboard. It
// re-appends every stack window, and append() of an in-DOM node MOVES it —
// which BLURS the focused xterm inside. A background re-render (agent activity /
// workspace delta / a sibling window opening) then drops the user out of a
// focused Claude menu mid-keystroke: the self-heal eats keys, and with a
// stale/non-terminal activeWindow pointer drops them entirely (the 2026-06-25
// "can't select even in edit mode, didn't do anything" recurrence).
// Steps: 2 terminals (A=master, B=stack), run the menu in B, focus B + edit,
// add a FILE window (-> renderWindows re-appends the stack), and assert B's
// xterm KEEPS focus + arrows still reach B. Exit 0 = pass, 1 = the bug is back.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, launchBrowser, spawnProbeServer, tmpDir, waitForProbeServer } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => JSON.stringify(s).replace(/\\u001b/g, "\\x1b");
async function waitForHttp(u, t) { const dl = Date.now() + t; while (Date.now() < dl) { try { const r = await fetch(u); if (r.ok) return; } catch {} await sleep(150); } throw new Error("no server"); }

const baseDir = tmpDir("rblur", { reap: true });
for (const d of ["reports", "state", "workspaces"]) fs.mkdirSync(path.join(baseDir, d), { recursive: true });
const NOTE = path.join(baseDir, "note.txt");
fs.writeFileSync(NOTE, "hello from a file window\n");
const BLOG = path.join(baseDir, "b.log");
const PROG = path.join(baseDir, "menu.cjs");
fs.writeFileSync(PROG, `
const fs=require('fs'); const LOG=process.argv[2];
process.stdout.write('\\x1b[?1049h\\x1b[?1006h\\x1b[?1002h');
process.stdout.write('MENU\\r\\n> one\\r\\n  two\\r\\n');
try{process.stdin.setRawMode(true);}catch(e){}
process.stdin.resume();
process.stdin.on('data',d=>fs.appendFileSync(LOG,JSON.stringify(d.toString('latin1'))+'\\n'));
fs.writeFileSync(LOG+'.started','y'); setInterval(()=>{},1000);
`);

const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, PORT: String(port),
  REPORTS_DIR: path.join(baseDir, "reports"), REPORT_VIEWER_STATE_DIR: path.join(baseDir, "state"),
  REPORT_VIEWER_WORKSPACES_DIR: path.join(baseDir, "workspaces"), REPORT_VIEWER_WORKTREES_ROOT: path.join(baseDir, "state/wt"),
  REPORT_VIEWER_FILE_ROOTS: `${baseDir}:${os.tmpdir()}:${os.homedir()}`,
  SLACK_APP_TOKEN: "", SLACK_RELAY_URL: "", SLACK_RELAY_TOKEN: "", LINEAR_API_KEY: "", REPORT_VIEWER_NOTIF_OS: "0" };
// probe-lib spawn: baseDir in argv (the pkill below matches the server too),
// plus the exit hook + orphan guard if this probe dies first.
const server = spawnProbeServer({ dir: baseDir, cwd: ROOT, env });
let slog = ""; server.stdout.on("data", (d) => (slog += d)); server.stderr.on("data", (d) => (slog += d));
const say = (m) => process.stdout.write(m + "\n");
const readB = () => { try { return fs.readFileSync(BLOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
let browser = null;

try {
  await waitForProbeServer(server); // its OWN listen line, not any 200
  await waitForHttp(`${url}/api/config`, 15000);
  // Profile under baseDir: Chrome's argv names the dir, so the orphan guard /
  // pkill -f <baseDir> end it if this probe is SIGKILLed mid-test.
  browser = await launchBrowser({ dir: baseDir, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  const wsId = await page.evaluate(async () => { const c = await window.__workspaces.create({ name: "WS" }); return c && (c.id || c.workspace?.id); });
  await sleep(900);

  for (let i = 0; i < 2; i++) {
    // The terminal command is the bare `e` key now. Use the toolbar control so
    // this focus regression stays independent of whichever keyboard shortcut
    // currently creates a terminal.
    await page.click("#addTerminalButton");
    await page.waitForFunction((n) => document.querySelectorAll("[data-terminal-id]").length >= n, { timeout: 8000 }, i + 1);
    await sleep(1500);
  }
  const all = await page.$$eval("[data-terminal-id]", (els) => els.map((e) => e.dataset.terminalId));
  const A = all[0], B = all[1];
  say(`A(master)=${A.slice(0, 8)}  B(stack)=${B.slice(0, 8)}`);
  await sleep(1200);

  const clickTerm = (id) => page.evaluate((x) => { const el = document.querySelector(`[data-terminal-id="${x}"]`); (el?.closest(".terminal-window") || el)?.click(); }, id);
  const focusInfo = () => page.evaluate((b) => ({
    activeInB: document.activeElement?.closest?.(`[data-terminal-id="${b}"]`) != null,
    activeTag: (document.activeElement?.tagName || "") + "." + ((document.activeElement?.className || "").split(" ")[0] || ""),
    vimEdit: document.body.classList.contains("vim-edit-mode"),
  }), B);

  // Launch the menu in B.
  await clickTerm(B); await sleep(200);
  await page.keyboard.press("i"); await sleep(250);
  await page.keyboard.type(`node ${PROG} ${BLOG}`); await page.keyboard.press("Enter");
  for (let i = 0; i < 40 && !fs.existsSync(BLOG + ".started"); i++) await sleep(150);
  say(`menu in B started: ${fs.existsSync(BLOG + ".started")}`);

  // Baseline: B focused + edit, arrows reach B.
  await clickTerm(B); await sleep(150); await page.keyboard.press("i"); await sleep(200);
  say(`before delta: ${JSON.stringify(await focusInfo())}`);
  let before = readB().length;
  await page.keyboard.press("ArrowUp"); await page.keyboard.press("ArrowDown");
  await sleep(500);
  const baseline = readB().slice(before);
  say(`BASELINE arrows -> B got: ${baseline.map(esc).join(" ") || "(NOTHING)"}`);

  // Fire a workspace delta that adds a FILE window -> reconcileFileWindows ->
  // renderWindows (re-appends the stack, the background re-render that coincides
  // with a Claude menu appearing / a sibling window opening).
  say("\n--- adding a file window (-> renderWindows re-appends the stack) ---");
  await page.evaluate((id, p) => window.__workspaces.addItem(id, { type: "file", ref: { path: p }, title: "note" }), wsId, NOTE);
  await sleep(1100);
  const afterFocus = await focusInfo();
  say(`after delta:  ${JSON.stringify(afterFocus)}`);

  // Now press arrows WITHOUT re-focusing (the user just presses arrows at the menu).
  before = readB().length;
  await page.keyboard.press("ArrowUp"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowUp");
  await sleep(600);
  const afterDelta = readB().slice(before);
  say(`AFTER-DELTA arrows -> B got: ${afterDelta.map(esc).join(" ") || "(NOTHING)"}`);

  // The load-bearing assertion is FOCUS PRESERVATION: without the fix the
  // re-render blurs B's xterm (activeInB flips to false) — the self-heal then
  // eats keystrokes and, with a stale/non-terminal pointer, drops them entirely.
  const focusPreserved = afterFocus.activeInB === true;
  const pass = focusPreserved && baseline.length > 0 && afterDelta.length === 3;
  say("\n=== VERDICT ===");
  say(`focus on B preserved across the re-render: ${focusPreserved ? "YES" : "NO <-- BUG (renderWindows blurred the xterm)"}`);
  say(`arrows reached B  (baseline / after re-render): ${baseline.length} / ${afterDelta.length} of 3`);
  say(pass ? "\n✓ PASS — renderWindows is transparent to the keyboard"
           : "\n✗ FAIL — a re-render blurs the focused terminal (regression)");
  if (!pass) process.exitCode = 1;

  await browser.close();
  browser = null;
} catch (e) {
  say("ERROR: " + e.message + "\n" + (e.stack || "").split("\n").slice(0, 3).join("\n"));
  say(slog.slice(-1200));
  process.exitCode = 1;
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
