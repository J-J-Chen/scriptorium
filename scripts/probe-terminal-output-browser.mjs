#!/usr/bin/env node
// Output backpressure across the real server WS boundary and the real browser
// terminal module. The browser uses vendored xterm and a deterministic socket so
// a parser callback can be held across replay chunks, reconnect and disposal.
// Every server/terminal/browser belongs to bootProbeServer's disposable state.
// The server runs with SCRIPTORIUM_BROWSER_SCROLLBACK set (5.20a), so the view's
// xterm must keep exactly the served /api/config terminalScrollback rows, and
// 50000 when the page's config lacks the field (an older server).
// The last case (5.12) restarts that server under the probe-only seam
// SCRIPTORIUM_TEST_PTYHOST_HELLO_V=99 for a host-blocked window.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";
import { bootProbeServer, launchBrowser, sleep } from "./probe-lib.mjs";

const WINDOW_CHARS = 256 * 1024;
const CHUNK_CHARS = 64 * 1024;
const END_MARKER = "OUTPUT-CREDIT-END";
const say = (message) => process.stdout.write(`${message}\n`);
// Neither 50000 (the fallback) nor the schema default, so a hard-coded depth fails.
const BROWSER_SCROLLBACK = 24000;

async function until(predicate, detail, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${detail}`);
    await sleep(25);
  }
}

async function checkServerCredit(harness) {
  const donePath = path.join(harness.stateDir, "output-produced");
  const scriptPath = path.join(harness.stateDir, "output-burst.cjs");
  fs.writeFileSync(scriptPath, `
const fs = require("node:fs");
process.stdout.write("x".repeat(1024 * 1024));
process.stdout.write("\\r\\n${END_MARKER}\\r\\n", () => fs.writeFileSync(${JSON.stringify(donePath)}, "done"));
`);
  const terminal = await harness.createTerminal();
  const socket = new WebSocket(`ws://127.0.0.1:${harness.port}/api/terminals/${terminal.id}/socket?outputAck=1`);
  const frames = [];
  const held = [];
  let automaticAck = true;
  let wireChars = 0;
  let largestChunk = 0;
  let bytes = "";
  let ready = false;
  let exitAfterMarker = false;
  let socketError = null;
  socket.on("error", (error) => { socketError = error; });
  const acknowledge = (chars) => socket.send(JSON.stringify({ type: "output-ack", chars }));
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    frames.push(message);
    if (message.type === "ready") ready = true;
    if (message.type === "exit") exitAfterMarker = bytes.includes(END_MARKER);
    if (message.type !== "data") return;
    bytes += message.data;
    largestChunk = Math.max(largestChunk, message.data.length);
    if (automaticAck) acknowledge(message.data.length);
    else {
      held.push(message.data.length);
      wireChars += message.data.length;
    }
  });
  try {
    await until(() => socketError || (ready && bytes.length > 0), "initial terminal replay");
    if (socketError) throw socketError;
    await sleep(300);
    automaticAck = false;
    // The marker is only in the program's output, never in the shell's echo.
    socket.send(JSON.stringify({ type: "input", data: `node '${scriptPath}'; exit\r` }));
    await until(() => fs.existsSync(donePath), "PTY produced the complete 1 MiB burst");
    await sleep(300);
    assert(wireChars > 0 && wireChars <= WINDOW_CHARS, `unacknowledged wire chars: ${wireChars}`);
    assert(largestChunk <= CHUNK_CHARS, `largest data chunk: ${largestChunk}`);
    assert(!bytes.includes(END_MARKER), "tail must wait for parser credit");
    assert(!frames.some((frame) => frame.type === "exit"), "exit must remain behind queued output");
    const blockedChars = wireChars;
    await sleep(200);
    assert.equal(wireChars, blockedChars, "no additional data while parser credit is withheld");
    automaticAck = true;
    for (const chars of held) acknowledge(chars);
    await until(() => frames.some((frame) => frame.type === "exit"), "queued output and terminal exit drain");
    assert(bytes.includes(END_MARKER), "end marker survives credit pauses");
    assert(exitAfterMarker, "process exit follows the final output frame");
    assert(largestChunk <= CHUNK_CHARS, "every resumed data chunk remains bounded");
    say(`PASS real WS: 1 MiB burst stops at ${blockedChars} unacknowledged chars, resumes through end marker, then exits`);
  } finally {
    socket.terminate();
    await harness.deleteTerminal(terminal.id);
  }
}

async function checkBrowser(harness, browser) {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.setViewport({ width: 1280, height: 900 });
  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__workspaces?.ready() === true);
  const results = await page.evaluate(async (expectedScrollback) => {
    const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
    const { createTerminalView, disposeTerminalView, syncTerminalRenderVisibility } = await import("/js/terminals.js");
    const checks = [];
    const check = (name, condition) => {
      if (!condition) throw new Error(name);
      checks.push(name);
    };
    const NativeWebSocket = window.WebSocket;
    const sockets = [];
    class ProbeWebSocket extends EventTarget {
      static OPEN = 1;
      static CONNECTING = 0;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url, protocols) {
        super();
        if (!String(url).includes("/api/terminals/output-browser-probe/socket")) {
          return protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);
        }
        this.url = String(url);
        this.readyState = ProbeWebSocket.OPEN;
        this.bufferedAmount = 0;
        this.sent = [];
        sockets.push(this);
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(raw) { this.sent.push(JSON.parse(raw)); }
      receive(message) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) })); }
      close() {
        this.readyState = ProbeWebSocket.CLOSED;
        this.dispatchEvent(new CloseEvent("close", { code: 4001 }));
      }
    }
    window.WebSocket = ProbeWebSocket;
    const session = { id: "output-browser-probe", title: "Output browser probe", alive: true, cols: 80, rows: 24 };
    layoutSlice.set({ activeWindow: { type: "terminal", terminalId: session.id, fileId: null } });
    layoutSlice.set({ vimMode: "edit" });
    const view = createTerminalView(session);
    check("the view's xterm keeps the served /api/config terminalScrollback rows (5.20a)",
      workspaceSlice.get().config?.terminalScrollback === expectedScrollback && view.terminal.options.scrollback === expectedScrollback);
    view.wrapper.style.cssText = "display:block;width:900px;height:500px";
    view.terminal.resize(80, 24);
    const write = view.terminal.write.bind(view.terminal);
    const queuedWrites = [];
    view.terminal.write = (data, callback) => queuedWrites.push({ data, callback });
    const parseNext = async ({ finish = true } = {}) => {
      const pending = queuedWrites.shift();
      if (!pending) throw new Error("Expected a pending xterm write");
      await new Promise((resolve) => write(pending.data, resolve));
      if (finish) pending.callback();
      return pending.callback;
    };
    const input = (socket) => socket.sent.filter((message) => message.type === "input");
    const acks = (socket) => socket.sent.filter((message) => message.type === "output-ack");
    const bufferText = () => {
      const buffer = view.terminal.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) || "").join("\n");
    };
    try {
      await Promise.resolve();
      const first = sockets[0];
      check("browser negotiates parser acknowledgements", new URL(first.url).searchParams.get("outputAck") === "1");
      const replayHead = "\x1bcREPLAY-HEAD\r\n\x1b[c\x1b[5n\x1b[6n\x1b[?6n\x1b]10;?\x07";
      first.receive({ type: "data", data: replayHead, more: true });
      check("received output is not acknowledged before xterm parses", acks(first).length === 0);
      const finishHead = await parseNext();
      check("parsed chunk acknowledges its UTF-16 length", acks(first)[0]?.chars === replayHead.length);
      cancelAnimationFrame(view.refreshFrame);
      view.refreshFrame = null;
      finishHead();
      check("a repeated xterm completion returns credit once and schedules no second repaint", acks(first).length === 1 && !view.refreshFrame);
      check("intermediate replay keeps input suppressed", view.suppressDataForwarding && input(first).length === 0);
      const replayTail = "REPLAY-END-😀\r\n\x1b[c\x1b[6n\x1b]11;?\x07";
      first.receive({ type: "data", data: replayTail, more: false });
      check("final replay arrival alone does not release suppression", view.suppressDataForwarding && acks(first).length === 1);
      await parseNext();
      check("every replay query is suppressed through the final parse", input(first).length === 0);
      check("final replay parse restores forwarding and renders its marker", !view.suppressDataForwarding && bufferText().includes("REPLAY-END-😀"));
      check("non-BMP replay credit counts UTF-16 code units", acks(first)[1]?.chars === replayTail.length);
      first.receive({ type: "data", data: "LIVE-END\r\n\x1b[c\x1b]10;?\x07" });
      await parseNext();
      check("live output renders and live device replies resume", bufferText().includes("LIVE-END") && input(first).some((message) => message.data.includes("\x1b[?")));
      check("live color query replies resume", input(first).some((message) => message.data.startsWith("\x1b]10;")));
      // A colour query answers with what the terminal paints when it arrives:
      // Settings → Display's light theme (app.js re-themes the open view),
      // then dark again, never the theme the view was created in (4.36).
      const { setThemeChoice } = await import("/js/core/theme.js");
      const oscReply = async (id) => {
        const before = input(first).length;
        first.receive({ type: "data", data: `\x1b]${id};?\x07` });
        await parseNext();
        return input(first).slice(before).map((message) => message.data).join("");
      };
      const darkReply = await oscReply(11);
      setThemeChoice("light");
      const lightReplies = [await oscReply(10), await oscReply(11), await oscReply(12)].join(" ");
      setThemeChoice("dark");
      const darkAgain = await oscReply(11);
      const oscOk = darkReply === "\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\" && darkAgain === darkReply &&
        lightReplies === "\x1b]10;rgb:2c2c/2f2f/4e4e\x1b\\ \x1b]11;rgb:efef/f1f1/f5f5\x1b\\ \x1b]12;rgb:6868/3e3e/0000\x1b\\";
      check(`OSC 10/11/12 replies follow a theme change (light, then dark again)${oscOk ? "" : `: ${JSON.stringify({ darkReply, lightReplies, darkAgain })}`}`, oscOk);
      layoutSlice.set({ poppedWindow: { type: "file", fileId: "probe-cover", terminalId: null } });
      syncTerminalRenderVisibility();
      first.receive({ type: "ready", terminal: { ...session, cols: 37, rows: 9 }, control: true, viewers: 1 });
      check("covered controller adopts ready geometry before replay", view.renderPaused && view.terminal.cols === 37 && view.terminal.rows === 9);
      check("covered ready never sends a local fit", !first.sent.some((m) => m.type === "resize"));
      first.receive({ type: "geometry", cols: 29, rows: 8, control: true, viewers: 1 });
      first.receive({ type: "data", data: "\x1bc" + "R".repeat(30) });
      await parseNext();
      check("covered controller parses subsequent output at wire geometry", view.terminal.cols === 29 && view.terminal.rows === 8 && view.terminal.buffer.active.getLine(1)?.translateToString(true) === "R");
      check("covered geometry never sends a resize", !first.sent.some((m) => m.type === "resize"));

      // A resize-driven TUI asks for cursor position before drawing. These are
      // parser replies, not keystrokes: the live controller must answer even
      // in normal mode, without focus, and while covered by another window.
      layoutSlice.set({ vimMode: "normal" });
      view.terminal.blur();
      let beforeQueries = input(first).length;
      first.receive({ type: "data", data: "\x1b[?1049h\x1b[3;7H\x1b[5n\x1b[6n\x1b[?6n" });
      await parseNext();
      check("covered normal-mode controller reports status and exact alternate-screen cursor",
        JSON.stringify(input(first).slice(beforeQueries).map((m) => m.data)) ===
        JSON.stringify(["\x1b[0n", "\x1b[3;7R", "\x1b[?3;7R"]));

      beforeQueries = input(first).length;
      first.receive({ type: "data", data: `\x1b[2;${view.terminal.cols}HZ\x1b[6n` });
      await parseNext();
      // The pinned xterm reports x + 1 even in its pending-wrap sentinel state.
      check("cursor reply preserves xterm's pending-wrap column",
        input(first).slice(beforeQueries).map((m) => m.data).join("") === `\x1b[2;${view.terminal.cols + 1}R`);

      beforeQueries = input(first).length;
      first.receive({ type: "data", data: "\x1b[?1049l\x1bc" + "SCROLL\r\n".repeat(view.terminal.rows + 5) + "\x1b[6n" });
      await parseNext();
      check("cursor reply uses viewport rows when normal-buffer scrollback exists",
        view.terminal.buffer.active.baseY > 0 &&
        input(first).slice(beforeQueries).map((m) => m.data).join("") === `\x1b[${view.terminal.rows};1R`);

      beforeQueries = input(first).length;
      view.terminal.input("\x1b[1;2R", true); // Shift-F3 resembles a cursor reply.
      view.terminal.input("\x1b[A", true);
      view.terminal.input("\x1b[I", false);
      check("normal-mode user keys and focus reports remain gated", input(first).length === beforeQueries);

      // In edit mode, falling through to xterm's default onData path would
      // actually forward a duplicate; normal mode alone would hide that bug.
      layoutSlice.set({ vimMode: "edit" });
      first.receive({ type: "geometry", cols: 29, rows: 8, control: false, viewers: 2 });
      for (const role of ["follower", "unconfirmed controller"]) {
        if (role === "unconfirmed controller") {
          // A restoration claim may optimistically restore local control;
          // only a server-confirmed grant permits protocol responses.
          view.control = true;
          view.serverControl = null;
        }
        first.receive({ type: "data", data: "\x1b[5n\x1b[6n\x1b[?6n" });
        await parseNext();
        check(`${role} cannot duplicate terminal-query replies`,
          input(first).length === beforeQueries);
      }
      first.receive({ type: "geometry", cols: 29, rows: 8, control: true, viewers: 1 });
      view.localOnly = true;
      first.receive({ type: "data", data: "\x1b[5n\x1b[6n\x1b[?6n" });
      await parseNext();
      check("exited terminal does not answer terminal queries", input(first).length === beforeQueries);
      view.localOnly = false;

      // Hold an old socket's FINAL REPLAY completion across the actual
      // reconnect timer: without the generation fence it would release the
      // replacement replay's input gate before its own parser finishes.
      first.close();
      await new Promise((resolve) => setTimeout(resolve, 650));
      const second = sockets[1];
      check("disconnect establishes a replacement socket", !!second && view.socket === second);
      second.receive({ type: "ready", terminal: { ...session, cols: 41, rows: 10 }, control: false, viewers: 2 });
      check("covered ex-controller adopts reconnect geometry without reclaiming", view.control === false && view.terminal.cols === 41 && view.terminal.rows === 10 && !second.sent.some((m) => m.type === "resize"));
      second.receive({ type: "data", data: "\x1bcOLD-REPLAY-FINAL\r\n\x1b[c", more: false });
      const finishOld = await parseNext({ finish: false });
      const secondAckCount = acks(second).length;
      second.close();
      await new Promise((resolve) => setTimeout(resolve, 650));
      const third = sockets[2];
      check("disconnect during replay establishes another replacement socket", !!third && view.socket === third);
      third.receive({ type: "ready", terminal: { ...session, cols: 43, rows: 11 }, control: true, viewers: 1 });
      check("covered promoted viewer adopts reconnect geometry before replay", view.terminal.cols === 43 && view.terminal.rows === 11 && !third.sent.some((m) => m.type === "resize"));
      third.receive({ type: "data", data: "\x1bcNEW-REPLAY\r\n\x1b[c\x1b[5n\x1b[6n\x1b[?6n\x1b]10;?\x07", more: true });
      finishOld();
      check("stale final replay callback cannot acknowledge either socket or release replay", acks(second).length === secondAckCount && acks(third).length === 0 && view.suppressDataForwarding);
      await parseNext();
      const pendingCount = queuedWrites.length;
      second.receive({ type: "data", data: "STALE-SOCKET-DATA" });
      check("superseded socket cannot enqueue more xterm output", queuedWrites.length === pendingCount);
      third.receive({ type: "data", data: "NEW-END\r\n\x1b[c\x1b[5n\x1b[6n\x1b[?6n\x1b]11;?\x07", more: false });
      await parseNext();
      check("replacement replay suppresses queries through its own final chunk", input(third).length === 0 && !view.suppressDataForwarding && bufferText().includes("NEW-END"));
      layoutSlice.set({ vimMode: "normal" });
      third.receive({ type: "data", data: "\x1b[4;9H\x1b[6n" });
      await parseNext();
      check("server-confirmed controller answers immediately during local promotion grace",
        view.control === null && view.serverControl === true && !!view.controlGrantTimer &&
        input(third).map((m) => m.data).join("") === "\x1b[4;9R");
      layoutSlice.set({ poppedWindow: null });
      syncTerminalRenderVisibility();
      check("revealing the reconnected view resumes painting", !view.renderPaused && !view.terminal._core._renderService._isPaused);

      third.receive({ type: "data", data: "DISPOSED-CALLBACK\r\n" });
      const finishDisposed = await parseNext({ finish: false });
      const thirdAckCount = acks(third).length;
      disposeTerminalView(session.id, { updateFocus: false });
      finishDisposed();
      check("disposed view parser callback neither acknowledges nor schedules repaint", acks(third).length === thirdAckCount && !view.refreshFrame);

      // A page loaded from a server without terminalScrollback (before 5.20a).
      const served = workspaceSlice.get().config;
      const { terminalScrollback: _served, ...older } = served;
      workspaceSlice.set({ config: older });
      try {
        const oldView = createTerminalView(session);
        check("a config without terminalScrollback (an older server) gives the xterm 50000 rows",
          oldView.terminal.options.scrollback === 50000);
        disposeTerminalView(session.id, { updateFocus: false });
      } finally {
        workspaceSlice.set({ config: served });
      }
      return checks;
    } finally {
      layoutSlice.set({ poppedWindow: null });
      syncTerminalRenderVisibility();
      disposeTerminalView(session.id, { updateFocus: false });
      window.WebSocket = NativeWebSocket;
    }
  }, BROWSER_SCROLLBACK);
  const served = await page.evaluate(async () => (await (await fetch("/api/config")).json()).terminalScrollback);
  assert.equal(served, BROWSER_SCROLLBACK, "/api/config serves SCRIPTORIUM_BROWSER_SCROLLBACK as a number");
  assert.deepEqual(pageErrors, [], "browser must not report uncaught frontend errors");
  for (const result of results) say(`PASS browser: ${result}`);
  await page.close();
}

// Exercise the real master/stack and expanded CSS: FitAddon takes its usable
// dimensions from the terminal body's computed width/height. A border-box body
// includes its padding there, silently fitting an extra clipped row/column.
async function checkBrowserGeometry(harness, browser) {
  const page = await browser.newPage();
  let controller;
  try {
    await page.setViewport({ width: 1440, height: 1004 });
    await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__workspaces?.ready() === true);
    await page.evaluate(() => window.__workspaces.create({ name: "Geometry probe" }));
    for (let count = 1; count <= 2; count++) {
      await page.click("#addTerminalButton");
      await page.waitForFunction(async (n) => {
        const { terminalViews } = await import("/js/core/state.js");
        return terminalViews.size === n && [...terminalViews.values()].every((v) => v.control === true);
      }, {}, count);
    }
    const terminalId = await page.evaluate(async () => {
      const { layoutSlice, terminalViews } = await import("/js/core/state.js");
      layoutSlice.set({ focus: "reader" });
      const id = [...terminalViews.keys()][1];
      layoutSlice.set({ activeWindow: { type: "terminal", terminalId: id, fileId: null } });
      return id;
    });
    const checkGrid = async (label) => {
      const bounds = await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const { terminalViews } = await import("/js/core/state.js");
        return [...terminalViews.values()].map((view) => {
          const body = view.body.getBoundingClientRect();
          const screen = view.terminal.element.querySelector(".xterm-screen").getBoundingClientRect();
          const style = getComputedStyle(view.body);
          return {
            cols: view.terminal.cols, rows: view.terminal.rows,
            bottomGap: body.bottom - screen.bottom - parseFloat(style.paddingBottom),
            rightGap: body.right - screen.right - parseFloat(style.paddingRight),
          };
        });
      });
      assert(bounds.every((b) => b.cols > 2 && b.rows > 1 && b.bottomGap >= -0.5 && b.rightGap >= -0.5),
        `${label}: grid must remain inside the padded body: ${JSON.stringify(bounds)}`);
      say(`PASS browser geometry: ${label} retains every terminal row and column`);
    };
    // A controller's grid must be its pty's (a follower letterboxes instead). A
    // narrower grid over a wider pty is the "letters in the last column" desync:
    // the TUI's column jumps past the grid's edge all clamp onto its last column.
    const checkPtyMatches = async (label) => {
      let last;
      for (const deadline = Date.now() + 8000; Date.now() < deadline; await sleep(100)) {
        const { terminals } = await (await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)).json();
        const views = await page.evaluate(async () => {
          const { terminalViews } = await import("/js/core/state.js");
          return [...terminalViews.values()].map((v) => ({
            id: v.sessionId, cols: v.terminal.cols, rows: v.terminal.rows,
            control: v.control, letterboxed: v.letterboxed, paused: v.renderPaused,
          }));
        });
        last = views.map((v) => ({ ...v, pty: terminals.find((t) => t.id === v.id) }));
        const inStep = (v) => v.paused || (v.control === true ? v.cols === v.pty?.cols && v.rows === v.pty?.rows : v.letterboxed);
        if (last.every(inStep)) {
          say(`PASS browser geometry: ${label} every visible controller's grid is its pty's`);
          return;
        }
      }
      assert.fail(`${label}: a view's grid differs from its pty with no letterbox: ${JSON.stringify(last)}`);
    };
    for (const scale of [1, 1.5]) {
      if (scale === 1.5) {
        await page.$eval("#uiScaleToggle", (button) => button.click());
        for (let step = 0; step < 3; step++) await page.$eval('[data-scale-step="1"]', (button) => button.click());
        await page.$eval("#uiScaleToggle", (button) => button.click());
      }
      await checkGrid(`scale ${scale} master and stack`);
      await checkPtyMatches(`scale ${scale} master and stack`);
      await page.evaluate(async () => (await import("/js/window.js")).toggleWindowPopOut());
      await checkGrid(`scale ${scale} expanded`);
      await checkPtyMatches(`scale ${scale} expanded`);
      await page.evaluate(async () => (await import("/js/window.js")).clearWindowPopOut());
      await checkGrid(`scale ${scale} restored`);
      await checkPtyMatches(`scale ${scale} restored`);
    }
    // A resize frame that never reaches the server leaves the fit dedup sure
    // the pty has the grid while it keeps the old size (the 2026-10-29 desync).
    // healTerminalGeometry must repair it within two sweeps, through the push
    // path, with a heal frame the server logs.
    await page.evaluate(async (id) => {
      const { terminalViews } = await import("/js/core/state.js");
      const socket = terminalViews.get(id).socket;
      const send = socket.send.bind(socket);
      window.__healFrames = [];
      let dropping = true;
      socket.send = (data) => {
        const message = JSON.parse(data);
        if (message.type === "resize" && dropping) return;
        if (message.heal) window.__healFrames.push(message);
        send(data);
      };
      (await import("/js/window.js")).toggleWindowPopOut();
      // Drop every fit of the expand (it can fit twice while the layout
      // settles), then let frames through: only the heal can send now.
      await new Promise((resolve) => setTimeout(resolve, 400));
      dropping = false;
    }, terminalId);
    await checkPtyMatches("a dropped expand resize, after the heal sweeps,");
    const healFrames = await page.evaluate(() => window.__healFrames);
    assert(healFrames.length === 1 && Array.isArray(healFrames[0].heal.grid), `exactly one heal frame: ${JSON.stringify(healFrames)}`);
    assert(harness.logs().includes(`[geom] terminal ${terminalId.slice(0, 8)}: heal: pty `), "the server logs the heal");
    say("PASS browser geometry: a dropped resize heals within two sweeps and the server logs it");
    await page.evaluate(async () => (await import("/js/window.js")).clearWindowPopOut());
    await checkPtyMatches("restored after the heal");
    // A smaller follower must still pan to both ends of an authoritative grid.
    controller = new WebSocket(`ws://127.0.0.1:${harness.port}/api/terminals/${terminalId}/socket`);
    controller.on("message", (raw) => {
      if (JSON.parse(String(raw)).type === "ready") {
        controller.send(JSON.stringify({ type: "resize", cols: 220, rows: 80, claim: 1 }));
      }
    });
    await page.waitForFunction(async (id) => {
      const { terminalViews } = await import("/js/core/state.js");
      const view = terminalViews.get(id);
      return view.control === false && view.letterboxed && view.terminal.cols === 220 && view.terminal.rows === 80;
    }, {}, terminalId);
    const checkFollower = async (label) => {
      const follower = await page.evaluate(async (id) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const { terminalViews } = await import("/js/core/state.js");
        const view = terminalViews.get(id);
        const body = view.body;
        const screen = view.terminal.element.querySelector(".xterm-screen");
        body.scrollTop = body.scrollLeft = 0;
        const start = screen.getBoundingClientRect();
        const stage = body.getBoundingClientRect();
        body.scrollTop = body.scrollHeight;
        body.scrollLeft = body.scrollWidth;
        const end = screen.getBoundingClientRect();
        return {
          startReachable: start.top >= stage.top && start.left >= stage.left,
          endReachable: end.bottom <= stage.bottom + 0.5 && end.right <= stage.right + 0.5,
          pans: body.scrollTop > 0 && body.scrollLeft > 0,
        };
      }, terminalId);
      assert(follower.startReachable && follower.endReachable && follower.pans, JSON.stringify(follower));
      say(`PASS browser geometry: ${label} follower pans from first to last cell`);
    };
    for (const scale of [1.5, 1]) {
      if (scale === 1) {
        for (let step = 0; step < 3; step++) await page.$eval('[data-scale-step="-1"]', (button) => button.click());
      }
      await checkFollower(`scale ${scale} stacked`);
      await page.evaluate(async () => (await import("/js/window.js")).toggleWindowPopOut());
      await checkFollower(`scale ${scale} expanded`);
      await page.evaluate(async () => (await import("/js/window.js")).clearWindowPopOut());
    }
  } finally {
    controller?.terminate();
    await page.close();
  }
}

async function checkCoveredRendering(harness, browser, webgl) {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const program = path.join(harness.stateDir, "covered-output.cjs");
  fs.writeFileSync(program, `
let frame = 0;
const timer = setInterval(() => {
  process.stdout.write("\\x1b[H\\x1b[2JCOVERED-FRAME-" + (++frame) + "\\r\\n");
  if (frame === 20) { clearInterval(timer); process.stdout.write("COVERED-DONE\\r\\n"); }
}, 20);
`);
  try {
    await page.setViewport({ width: 1600, height: 1000 });
    await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__workspaces?.ready() === true);
    const workspaceId = await page.evaluate(async (useWebgl) => {
      const { workspaceSlice } = await import("/js/core/state.js");
      workspaceSlice.get().config.webglTerminals = useWebgl;
      const ws = await window.__workspaces.create({ name: "Covered rendering" });
      const id = ws.id || ws.workspace?.id;
      await (await import("/js/workspace.js")).openWorkspace(id);
      return id;
    }, webgl);
    for (let count = 1; count <= 3; count++) {
      await page.click("#addTerminalButton");
      await page.waitForFunction((n) => window.__terminalViews.size === n &&
        [...window.__terminalViews.values()].every((v) => v.control === true && !v.suppressDataForwarding), {}, count);
    }
    await page.evaluate(async (useWebgl) => {
      const { layoutSlice } = await import("/js/core/state.js");
      const windowApi = await import("/js/window.js");
      const views = [...window.__terminalViews.values()];
      if (views.some((v) => !!v.webglAddon !== useWebgl)) throw new Error("Wrong renderer in covered probe");
      window.__coveredProbe = { views, counts: views.map(() => ({ draws: 0, ack: 0, resize: 0 })) };
      views.forEach((view, i) => {
        const counter = window.__coveredProbe.counts[i];
        const renderer = view.terminal._core._renderService._renderer.value;
        const draw = renderer.renderRows;
        renderer.renderRows = function (...args) { counter.draws++; return draw.apply(this, args); };
        const send = view.socket.send;
        view.socket.send = function (raw) {
          const message = JSON.parse(raw);
          if (message.type === "output-ack") counter.ack += message.chars;
          if (message.type === "resize") counter.resize++;
          return send.call(this, raw);
        };
      });
      layoutSlice.set({ focus: "reader" });
      layoutSlice.set({ activeWindow: { type: "terminal", terminalId: views[1].sessionId, fileId: null } });
      windowApi.toggleWindowPopOut();
    }, webgl);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate((command) => {
      for (const count of window.__coveredProbe.counts) Object.assign(count, { draws: 0, ack: 0, resize: 0 });
      window.__coveredProbe.views[2].socket.send(JSON.stringify({ type: "input", data: command }));
    }, `node '${program.replaceAll("'", "'\\''")}'\r`);
    await page.waitForFunction(() => {
      const b = window.__coveredProbe.views[2].terminal.buffer.active;
      return Array.from({ length: b.length }, (_, i) => b.getLine(i)?.translateToString(true)).some((s) => s.includes("COVERED-DONE"));
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const covered = await page.evaluate(() => window.__coveredProbe.counts[2]);
    assert(covered.ack > 0, "covered output must still parse and return WS credit");
    assert.equal(covered.draws, 0, "covered output must not paint behind the popup");
    assert.equal(covered.resize, 0, "covered layout must not resize the agent");
    // J/K uses this same handoff: the newly revealed terminal must catch up.
    const handoff = await page.evaluate(async () => {
      const { views, counts } = window.__coveredProbe;
      (await import("/js/window.js")).revealTerminalWindow(views[2].sessionId);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { draws: counts[2].draws, paused: views.map((v) => v.terminal._core._renderService._isPaused) };
    });
    assert(handoff.draws > 0, "popup handoff paints the newly revealed output");
    assert.deepEqual(handoff.paused, [true, true, false], "popup handoff pauses only covered terminals");
    await page.evaluate(async () => (await import("/js/window.js")).clearWindowPopOut());
    assert.deepEqual(await page.evaluate(() => window.__coveredProbe.views.map((v) => v.terminal._core._renderService._isPaused)), [false, false, false]);
    await page.evaluate((id, filePath) => window.__workspaces.addItem(id, { type: "file", ref: { path: filePath }, title: "Readme" }), workspaceId, path.resolve("README.md"));
    await page.waitForFunction(async () => (await import("/js/core/state.js")).fileViews.size > 0);
    const fileCovered = await page.evaluate(async () => {
      const { layoutSlice, fileViews } = await import("/js/core/state.js");
      layoutSlice.set({ focus: "reader" });
      layoutSlice.set({ activeWindow: { type: "file", fileId: [...fileViews.keys()][0], terminalId: null } });
      (await import("/js/window.js")).toggleWindowPopOut();
      return window.__coveredProbe.views.map((v) => v.terminal._core._renderService._isPaused);
    });
    assert.deepEqual(fileCovered, [true, true, true], "a popped file pauses all covered terminals");
    const disposed = await page.evaluate(async () => {
      const { views } = window.__coveredProbe;
      const api = await import("/js/window.js");
      api.revealTerminalWindow(views[1].sessionId);
      (await import("/js/terminals.js")).disposeTerminalView(views[1].sessionId);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return [views[0], views[2]].map((v) => v.terminal._core._renderService._isPaused);
    });
    assert.deepEqual(disposed, [false, false], "disposing the popped terminal resumes the survivors");
    assert.deepEqual(errors, [], "covered rendering must not throw browser errors");
    say(`PASS ${webgl ? "WebGL" : "DOM"}: covered output parses and ACKs without drawing/resizing; popup handoff, restore, file popup and disposal resume correctly`);
  } finally {
    await page.close();
  }
}

// 5.12: a window whose ptyhost daemon speaks another protocol. Boot 1 opens two
// windows (U and B) with history; the server stops, B's daemon is SIGKILLed,
// and the next boot (the probe seam SCRIPTORIUM_TEST_PTYHOST_HELLO_V=99)
// respawns it as a v99 daemon that server blocks, under this temp dir (reaped
// by shutdown()). The page shows B's banner over its history without taking
// focus; keys typed into B send no frame and produce no output while the same
// keys in U still echo; Keep read-only hides the banner, input stays refused;
// End session is the DELETE that ends B's daemon.
function hostBlockedTools(harness, browser) {
  const pidOf = (id) => {
    try {
      return Number(JSON.parse(fs.readFileSync(path.join(harness.stateDir, "ptyhost", `${id}.pid.json`), "utf8")).pid) || 0;
    } catch {
      return 0;
    }
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const transcriptOf = (id) => {
    try {
      return fs.readFileSync(path.join(harness.stateDir, "transcripts", `${id}.log`), "utf8");
    } catch {
      return "";
    }
  };
  const open = async () => {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewport({ width: 1440, height: 1004 });
    await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__workspaces?.ready() === true);
    return { page, errors };
  };
  const typeInto = async (page, id, text) => {
    await page.evaluate(async (terminalId) => {
      const api = await import("/js/window.js");
      api.setActiveWindow({ type: "terminal", terminalId }, { focus: false });
      api.setVimMode("edit");
      document.querySelector(`[data-terminal-id="${terminalId}"] .xterm-helper-textarea`)?.focus();
    }, id);
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
  };
  const screenText = (page, id) => page.evaluate(async (terminalId) => {
    const { terminalViews } = await import("/js/core/state.js");
    const buffer = terminalViews.get(terminalId)?.terminal.buffer.active;
    const lines = [];
    for (let row = 0; buffer && row < buffer.length; row++) lines.push(buffer.getLine(row)?.translateToString(true) || "");
    return lines.join("\n");
  }, id);
  return { pidOf, alive, transcriptOf, open, typeInto, screenText };
}

async function checkHostBlockedBanner(harness, browser) {
  const { pidOf, alive, transcriptOf, open, typeInto, screenText } = hostBlockedTools(harness, browser);
  // Boot 1: two windows, each with a line of history.
  let { page } = await open();
  await page.evaluate(() => window.__workspaces.create({ name: "Host-blocked probe" }));
  const made = [];
  for (let count = 1; count <= 2; count++) {
    const before = await page.evaluate(async () => [...(await import("/js/core/state.js")).terminalViews.keys()]);
    await page.click("#addTerminalButton");
    const handle = await page.waitForFunction(async (known) => {
      const { terminalViews } = await import("/js/core/state.js");
      const fresh = [...terminalViews.values()].find((v) => !known.includes(v.sessionId));
      return fresh && fresh.control === true && fresh.socket?.readyState === 1 ? fresh.sessionId : false;
    }, { timeout: 15000 }, before);
    made.push(await handle.jsonValue());
  }
  const [U, B] = made;
  await typeInto(page, B, "echo BLOCKED-HIST-$((500+55))");
  await until(() => transcriptOf(B).includes("BLOCKED-HIST-555"), "B's history");
  await page.close();
  const firstB = pidOf(B);
  assert(firstB > 0 && alive(firstB), "boot 1: B has a live daemon");
  await harness.stop();
  process.kill(firstB, "SIGKILL");
  await until(() => !alive(firstB), "B's boot-1 daemon gone", 5000);

  // Boot 2: B's next daemon reports protocol v99.
  await harness.start({ SCRIPTORIUM_TEST_PTYHOST_HELLO_V: "99" });
  const second = await open();
  page = second.page;
  const errors = second.errors;
  await page.waitForFunction(async (u, b) => {
    const { terminalViews } = await import("/js/core/state.js");
    return terminalViews.get(u)?.socket?.readyState === 1 && terminalViews.get(b)?.hostBlocked != null;
  }, { timeout: 20000 }, U, B);
  const banner = await page.evaluate(async (b) => {
    const { terminalViews } = await import("/js/core/state.js");
    const view = terminalViews.get(b);
    const el = view.hostBlockedEl;
    return {
      hostBlocked: view.hostBlocked,
      shown: Boolean(el && !el.hidden && el.getClientRects().length),
      inWrapper: el?.parentElement === view.wrapper,
      text: el?.querySelector(".terminal-host-blocked-text")?.textContent || "",
      buttons: [...(el?.querySelectorAll("button") || [])].map((button) => button.textContent.trim()),
      title: view.titleEl.textContent,
    };
  }, B);
  assert(banner.hostBlocked?.daemonVersion === 99 && banner.shown && banner.inWrapper, `B's banner shows: ${JSON.stringify(banner)}`);
  assert(banner.text.startsWith("Started by a different version (protocol v99); still running and capturing.") &&
    banner.text.includes("Update or roll back to a version supporting v99"), `the banner's words: ${banner.text}`);
  assert.deepEqual(banner.buttons, ["Keep read-only", "End session"]);
  assert(/ - read-only$/.test(banner.title), `B's title says read-only: ${banner.title}`);
  assert((await screenText(page, B)).includes("BLOCKED-HIST-555"), "B's history renders under the banner");
  const v99 = pidOf(B);
  assert(v99 > 0 && v99 !== firstB && alive(v99), "B runs a v99 daemon");
  say("PASS host-blocked: the banner (protocol v99, Keep read-only, End session) shows over B's history; the title says read-only");

  // Keys: U still echoes; B sends nothing and shows nothing, and its banner
  // never takes the keyboard.
  await page.evaluate(async (b) => {
    const { terminalViews } = await import("/js/core/state.js");
    const view = terminalViews.get(b);
    view.probeSent = [];
    const send = view.socket.send.bind(view.socket);
    view.socket.send = (raw) => {
      view.probeSent.push(JSON.parse(raw).type);
      send(raw);
    };
  }, B);
  await typeInto(page, U, "echo UNBLOCKED-$((60+6))");
  await page.waitForFunction(async (u) => {
    const { terminalViews } = await import("/js/core/state.js");
    const buffer = terminalViews.get(u).terminal.buffer.active;
    for (let row = 0; row < buffer.length; row++) if (buffer.getLine(row)?.translateToString(true).includes("UNBLOCKED-66")) return true;
    return false;
  }, { timeout: 8000 }, U);
  const transcriptBefore = transcriptOf(B).length;
  await typeInto(page, B, "echo TYPED-NOT-$((7+7))");
  await page.keyboard.down("Shift");
  await page.keyboard.press("Enter");
  await page.keyboard.up("Shift");
  await sleep(1200);
  const typed = await page.evaluate(async (b) => {
    const { terminalViews } = await import("/js/core/state.js");
    const view = terminalViews.get(b);
    return {
      sent: view.probeSent.filter((type) => type === "input" || type === "key"),
      focusInTerminal: view.body.contains(document.activeElement),
      focusInBanner: view.hostBlockedEl.contains(document.activeElement),
    };
  }, B);
  const shown = await screenText(page, B);
  assert.deepEqual(typed.sent, [], "no input or key frame leaves the page for B");
  assert(!shown.includes("TYPED-NOT") && !transcriptOf(B).slice(transcriptBefore).includes("TYPED-NOT"),
    "the keys typed into B produce no output (screen and transcript)");
  assert(typed.focusInTerminal && !typed.focusInBanner, `B's xterm keeps the focus: ${JSON.stringify(typed)}`);
  say("PASS host-blocked: keys typed into B send no frame and produce no output, while U still echoes; the focus stays in B's xterm");

  // Keep read-only: hidden, the keyboard stays where it was, input still refused.
  // A real mouse click: its mousedown must not move the focus off the xterm.
  await page.click(`[data-terminal-id="${B}"] .terminal-host-blocked-keep`);
  const kept = await page.evaluate(async (b) => {
    const { terminalViews } = await import("/js/core/state.js");
    const view = terminalViews.get(b);
    return { hidden: view.hostBlockedEl.hidden, blocked: view.hostBlocked?.daemonVersion, focusInTerminal: view.body.contains(document.activeElement) };
  }, B);
  assert(kept.hidden && kept.blocked === 99 && kept.focusInTerminal, `Keep read-only hides the banner only: ${JSON.stringify(kept)}`);
  await typeInto(page, B, "echo STILL-NOT-$((8+8))");
  await sleep(800);
  const after = await page.evaluate(async (b) => (await import("/js/core/state.js")).terminalViews.get(b).probeSent.filter((t) => t === "input" || t === "key"), B);
  assert.deepEqual(after, [], "after Keep read-only, B still sends nothing");
  assert(!(await screenText(page, B)).includes("STILL-NOT"), "after Keep read-only, B still shows nothing typed");
  say("PASS host-blocked: Keep read-only hides the banner and keeps the focus; input stays refused");

  // End session: the window's DELETE ends the v99 daemon.
  await page.evaluate(async (b) => {
    const { terminalViews } = await import("/js/core/state.js");
    const view = terminalViews.get(b);
    view.hostBlockedDismissed = false;
    view.hostBlockedEl.hidden = false;
    view.hostBlockedEl.querySelector(".terminal-host-blocked-end").click();
  }, B);
  await until(() => !alive(v99), "B's v99 daemon ended by End session", 8000);
  const { terminals } = await (await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)).json();
  assert(!terminals.some((row) => row.id === B) && terminals.some((row) => row.id === U), "End session removes B, U stays");
  assert(await page.evaluate(async (b) => !(await import("/js/core/state.js")).terminalViews.has(b), B), "B's window closes");
  assert.deepEqual(errors, [], "the host-blocked page throws no errors");
  say("PASS host-blocked: End session deletes B (its v99 daemon ends) and closes its window; U stays");
  await page.close();
  await harness.deleteTerminal(U).catch(() => {});
}

let harness;
let browser;
try {
  harness = await bootProbeServer({ env: {
    REPORT_VIEWER_NOTIF_OS: "0", REPORT_VIEWER_WEBGL: "0", SCRIPTORIUM_BROWSER_SCROLLBACK: String(BROWSER_SCROLLBACK),
  } });
  await checkServerCredit(harness);
  browser = await launchBrowser({
    dir: harness.baseDir,
    headless: true,
    // Covered-rendering checks exercise both the DOM and GPU renderers.
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
  });
  await checkBrowser(harness, browser);
  await checkBrowserGeometry(harness, browser);
  await checkCoveredRendering(harness, browser, false);
  await checkCoveredRendering(harness, browser, true);
  await checkHostBlockedBanner(harness, browser);
} catch (error) {
  process.exitCode = 1;
  console.error(error.stack || error);
  if (harness) console.error(harness.logs().slice(-2000));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown();
}
