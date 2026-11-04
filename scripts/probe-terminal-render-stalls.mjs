#!/usr/bin/env node
// Regression probe: the FE terminal render-stall neutralization + repaint
// pipeline (core/util.js neutralizeXtermRenderStalls + terminals.js
// repaintTerminalViewport). Standalone headless page — loads the vendored
// xterm and the REAL app helper, never touches the live :3777 app.
//
// Pins (all against the actually-vendored @xterm/xterm build):
//  1. clear-repaint     — an ink/Claude-style in-place "/clear" (cursor-home +
//                         per-row CSI K rewrite, huge scrollback, 204x41,
//                         html zoom 1.5 + counter-zoom) leaves DOM == buffer
//                         for every viewport row.
//  2. sync-output-pin   — output arriving under an unclosed DEC ?2026h
//                         (synchronized output, new in xterm 6) still paints
//                         immediately: the pin holds synchronizedOutput false,
//                         so xterm's refresh-swallow (up to 1s stale, unbounded
//                         when background-throttled) can never engage.
//  3. reset-survival    — the pin survives RIS (\x1bc): reset() RECREATES
//                         decPrivateModes, so a one-shot defineProperty on the
//                         modes object would silently die on the first
//                         RIS-prefixed reconnect replay.
//  4. pause-pin         — _renderService._isPaused reads false and ignores
//                         writes (the IntersectionObserver auto-pause that the
//                         CSS zoom corrupts spuriously).
//  5. sync-flush        — the private contract repaintTerminalViewport relies
//                         on: _renderDebouncer._innerRefresh exists and paints
//                         SYNCHRONOUSLY (no extra animation frame), so the
//                         focus/visibility recovery paths cannot be stranded
//                         by a dead rAF pipeline.
//  6. webgl             — the WebGL addon (REPORT_VIEWER_WEBGL rollout) loads
//                         against this xterm build, replays the same in-place
//                         /clear with the app's webgl repaint variant (NO
//                         clearTextureAtlas), keeps the buffer correct, and
//                         the GL canvas pixels actually clear at the top —
//                         sampled inside the synchronous flush task, while the
//                         drawing buffer is still valid.
//  7. resize-output     — resizing between parser time slices consumes queued
//                         output once, without replaying the parsed prefix or
//                         repeating callbacks, and later writes still parse.
//  8. covered-output    — app-owned render pausing keeps parsing/ack callbacks
//                         live through RIS + resize, then paints on reveal;
//                         IntersectionObserver cannot override either state.
//  9. resize-jump       — anchorXtermScrollbar (used by the terminal gg/G and
//                         j/k paths): after the grid grows (at the bottom, or
//                         scrolled up with frames passing) or the font grows,
//                         a jump or line scroll lands where the buffer says;
//                         each setup self-tests that stock xterm misbehaves.
//
// Usage: node scripts/probe-terminal-render-stalls.mjs
// Env: CHROME_PATH overrides the Chrome executable.
// Exit 0 = all checks pass; 1 = any failure; 77 = no Chrome (a skip).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const XTERM = path.join(ROOT, "node_modules/@xterm/xterm");
const XTERM_WEBGL = path.join(ROOT, "node_modules/@xterm/addon-webgl");

const PAGE = /* html */ `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="/xterm/css/xterm.css">
<script src="/xterm/lib/xterm.js"></script>
<script src="/xterm-webgl/lib/addon-webgl.js"></script>
<style>
  html, body { margin: 0; padding: 0; background: #101014; }
  /* Mirror of the app's .terminal-body (styles.css): counter-zoom + the
     will-change layerization shipped for the stale-raster incident. */
  #body {
    position: relative;
    overflow: hidden;
    padding: 6px;
    background: #101014;
    zoom: var(--ui-scale-inv, 1);
    width: 3000px;
    height: 1500px;
  }
  #body .xterm-screen { will-change: transform; }
</style>
</head>
<body>
<div id="body"></div>
<script type="module">
import { neutralizeXtermRenderStalls, anchorXtermScrollbar, xtermLinkHandler } from "/util.js";

const checks = [];
const check = (name, pass, detail = "") => checks.push({ name, pass, detail });

try {
  // App environment: UI scale 1.5 exactly like uiscale.js applyUiScale().
  const root = document.documentElement;
  root.style.zoom = "1.5";
  root.style.setProperty("--ui-scale-inv", String(1 / 1.5));

  const COLS = 204, ROWS = 41;
  const term = new Terminal({
    cols: COLS,
    rows: ROWS,
    convertEol: false,
    customGlyphs: false,
    cursorBlink: true,
    cursorInactiveStyle: "bar",
    cursorStyle: "bar",
    cursorWidth: 1,
    fontFamily: '"SF Mono", Menlo, Monaco, monospace',
    fontSize: 18, // terminalFontSize() at scale 1.5
    scrollback: 50000,
    theme: { background: "#101014", foreground: "#e6e6e6" },
  });
  const container = document.getElementById("body");
  term.open(container);
  neutralizeXtermRenderStalls(term); // the REAL app helper under test

  const write = (data) => new Promise((r) => term.write(data, r));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

  // The app's repaint (terminals.js repaintTerminalViewport): refresh + a
  // synchronous debouncer flush.
  const flushDebouncer = () => term._core?._renderService?._renderDebouncer?._innerRefresh?.();
  const repaint = () => {
    term.clearTextureAtlas?.();
    term.refresh(0, Math.max(0, term.rows - 1));
    flushDebouncer();
  };

  const norm = (s) => (s || "").replace(/\\u00a0/g, " ").replace(/\\s+/g, " ").trim();
  const domRow = (r) => norm(container.querySelectorAll(".xterm-rows > div")[r]?.textContent);
  const bufRow = (r) => {
    const buf = term.buffer.active;
    return norm(buf.getLine(buf.viewportY + r)?.translateToString(true) || "");
  };
  const mismatchedRows = () => {
    const out = [];
    for (let r = 0; r < term.rows; r++) if (domRow(r) !== bufRow(r)) out.push(r);
    return out;
  };

  // ---- 1. clear-repaint: scrollback + ink-style in-place /clear ----------
  // Build history (pushes ybase well past 0) plus a full "conversation" screen.
  let fill = "";
  for (let i = 0; i < 300; i++) fill += "history line " + i + " ".repeat(20) + "\\r\\n";
  for (let i = 0; i < ROWS - 1; i++) fill += "conversation row " + i + " lorem ipsum dolor sit amet\\r\\n";
  fill += "footer";
  await write(fill);
  repaint();
  await nextFrame();

  // The captured Claude /clear shape: hide cursor, home, rewrite every row
  // (blank + CSI K for the cleared body), park an input box at the bottom.
  let clear = "\\x1b[?25l\\x1b[H";
  for (let i = 0; i < ROWS - 5; i++) clear += "\\x1b[K\\r\\n";
  clear += "\\x1b[K> fresh prompt after clear\\r\\n\\x1b[K\\r\\n\\x1b[Kfooter hint line\\x1b[" + ROWS + ";1H";
  // Chunked like pty frames, each write's cb scheduling the app repaint.
  for (let i = 0; i < clear.length; i += 512) {
    await write(clear.slice(i, i + 512));
    repaint();
  }
  await nextFrame();
  await nextFrame();
  const bad1 = mismatchedRows();
  check(
    "clear-repaint: DOM == buffer for all viewport rows after in-place /clear",
    bad1.length === 0,
    bad1.length ? "mismatched rows: " + bad1.join(",") + " dom[" + bad1[0] + "]=" + JSON.stringify(domRow(bad1[0])) + " buf=" + JSON.stringify(bufRow(bad1[0])) : "",
  );
  check(
    "clear-repaint: top region actually blank in DOM (old content gone)",
    domRow(2) === "" && bufRow(2) === "",
    "dom[2]=" + JSON.stringify(domRow(2)) + " buf[2]=" + JSON.stringify(bufRow(2)),
  );

  // ---- 2. sync-output-pin: unclosed ?2026h must not stall painting -------
  const dm1 = term._core.coreService.decPrivateModes;
  await write("\\x1b[?2026h\\x1b[H\\x1b[KSYNC-MARKER-ALPHA");
  check(
    "sync-output-pin: synchronizedOutput reads false under asserted ?2026h",
    dm1.synchronizedOutput === false,
    "reads " + String(dm1.synchronizedOutput),
  );
  repaint(); // synchronous — would be diverted into the 2026 buffer without the pin
  check(
    "sync-output-pin: row painted immediately (no 1s sync-output stall)",
    domRow(0).includes("SYNC-MARKER-ALPHA"),
    "dom[0]=" + JSON.stringify(domRow(0)),
  );

  // ---- 3. reset-survival: RIS recreates decPrivateModes ------------------
  await write("\\x1bc"); // RIS — like every reconnect replay prefix
  const dm2 = term._core.coreService.decPrivateModes;
  check("reset-survival: decPrivateModes recreated by RIS", dm2 !== dm1, "");
  await write("\\x1b[?2026h\\x1b[H\\x1b[KSYNC-MARKER-BETA");
  repaint();
  check(
    "reset-survival: pin re-applied to the new modes object (paints under ?2026h)",
    dm2.synchronizedOutput === false && domRow(0).includes("SYNC-MARKER-BETA"),
    "sync=" + String(dm2.synchronizedOutput) + " dom[0]=" + JSON.stringify(domRow(0)),
  );

  // ---- 4. pause-pin -------------------------------------------------------
  const rs = term._core._renderService;
  rs._isPaused = true; // the IntersectionObserver path writes exactly this
  check("pause-pin: _isPaused ignores writes and reads false", rs._isPaused === false, "");

  // ---- 5. sync-flush: repaint paints in the SAME task (no rAF needed) ----
  check(
    "sync-flush: _renderDebouncer._innerRefresh contract present",
    typeof term._core?._renderService?._renderDebouncer?._innerRefresh === "function",
    "",
  );
  await write("\\x1b[H\\x1b[KFLUSH-MARKER-GAMMA");
  // No animation frame between here and the assertion:
  term.refresh(0, term.rows - 1);
  flushDebouncer();
  check(
    "sync-flush: refresh + flush paints synchronously",
    domRow(0).includes("FLUSH-MARKER-GAMMA"),
    "dom[0]=" + JSON.stringify(domRow(0)),
  );

  // ---- 6. webgl: addon loads, buffer stays right, pixels really clear -----
  {
    const body2 = document.createElement("div");
    body2.id = "body2";
    body2.style.cssText = "position:relative;overflow:hidden;padding:6px;background:#101014;width:3000px;height:1500px;zoom:var(--ui-scale-inv,1)";
    document.body.appendChild(body2);
    const t2 = new Terminal({
      cols: COLS, rows: ROWS, convertEol: false, customGlyphs: false,
      fontFamily: '"SF Mono", Menlo, Monaco, monospace', fontSize: 18,
      scrollback: 50000, theme: { background: "#101014", foreground: "#e6e6e6" },
    });
    t2.open(body2);
    const setRenderPaused2 = neutralizeXtermRenderStalls(t2);
    let addon = null;
    try {
      // preserveDrawingBuffer:true is probe-only (lets drawImage sample the GL
      // canvas after the frame); the app uses the default (false).
      addon = new WebglAddon.WebglAddon({ preserveDrawingBuffer: true });
      t2.loadAddon(addon);
    } catch (e) {
      addon = null;
      check("webgl: addon loads (context created)", false, String(e));
    }
    if (addon) {
      check("webgl: addon loads (context created)", true, "");
      const allCanvases = [...body2.querySelectorAll("canvas")];
      // The addon adds TWO same-sized canvases: the 2d "xterm-link-layer" and
      // the (classless) GL canvas — sample the GL one.
      const glCanvas = allCanvases.find((c) => c.className !== "xterm-link-layer") || null;
      check(
        "webgl: renderer canvas present",
        !!glCanvas && glCanvas.width > 0,
        allCanvases.map((c) => c.className + ":" + c.width + "x" + c.height + "@" + (c.parentElement?.className || "?")).join(" | "),
      );
      const write2 = (data) => new Promise((r) => t2.write(data, r));
      const flush2 = () => t2._core?._renderService?._renderDebouncer?._innerRefresh?.();
      // The app's WEBGL repaint variant: refresh + flush, NO clearTextureAtlas.
      const repaint2 = () => { t2.refresh(0, Math.max(0, t2.rows - 1)); flush2(); };
      // Sample the top-third of the GL canvas INSIDE the same task as the
      // flush — the drawing buffer is still valid pre-composite there.
      const topPixels = () => {
        if (!glCanvas) return -1;
        const scratch = document.createElement("canvas");
        const h = Math.max(1, Math.floor(glCanvas.height / 3));
        scratch.width = glCanvas.width; scratch.height = h;
        const ctx = scratch.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(glCanvas, 0, 0);
        const d = ctx.getImageData(0, 0, scratch.width, h).data;
        let lit = 0;
        for (let i = 0; i < d.length; i += 4) {
          // background is #101014 — count pixels visibly brighter than it
          if (d[i] > 40 || d[i + 1] > 40 || d[i + 2] > 40) lit++;
        }
        return lit;
      };
      let fill2 = "";
      for (let i = 0; i < 300; i++) fill2 += "history line " + i + " ".repeat(20) + "\\r\\n";
      for (let i = 0; i < ROWS - 1; i++) fill2 += "conversation row " + i + " lorem ipsum dolor sit amet\\r\\n";
      fill2 += "footer";
      await write2(fill2);
      repaint2();
      // The GL draw runs on the addon's own animation frame — wait it out.
      await nextFrame();
      await nextFrame();
      const litBefore = topPixels();
      const gl = glCanvas.getContext("webgl2") || glCanvas.getContext("webgl");
      const diag = {
        all: allCanvases.map((c) => (c.className || "noclass") + ":" + c.width + "x" + c.height + "@" + (c.parentElement?.className || "?")).join(" | "),
        canvas: glCanvas.width + "x" + glCanvas.height,
        cssW: glCanvas.style.width,
        ctxLost: gl ? gl.isContextLost() : "no-gl-handle",
        renderer: (t2._core._renderService._renderer?.value?.constructor?.name) || "?",
        atlas: !!addon.textureAtlas,
      };
      check("webgl: content pixels present before /clear", litBefore > 500, "lit=" + litBefore + " " + JSON.stringify(diag));
      let clear2 = "\\x1b[?25l\\x1b[H";
      for (let i = 0; i < ROWS - 5; i++) clear2 += "\\x1b[K\\r\\n";
      clear2 += "\\x1b[K> fresh prompt after clear\\r\\n\\x1b[K\\r\\n\\x1b[Kfooter hint line\\x1b[" + ROWS + ";1H";
      for (let i = 0; i < clear2.length; i += 512) {
        await write2(clear2.slice(i, i + 512));
        repaint2();
      }
      await nextFrame();
      await nextFrame();
      const litAfter = topPixels();
      check(
        "webgl: top region pixels actually cleared (no stale raster)",
        litAfter >= 0 && litAfter < litBefore / 20,
        "before=" + litBefore + " after=" + litAfter,
      );
      const buf2 = t2.buffer.active;
      const row0 = (buf2.getLine(buf2.viewportY)?.translateToString(true) || "").trim();
      check("webgl: buffer top row blank after /clear", row0 === "", JSON.stringify(row0));

      const renderer = t2._core._renderService._renderer.value;
      const renderRows = renderer.renderRows;
      let coveredPaints = 0;
      renderer.renderRows = function (...args) { coveredPaints++; return renderRows.apply(this, args); };
      setRenderPaused2(true);
      await write2("\\x1bc\\x1b[?2026h");
      t2.resize(COLS - 10, ROWS - 3);
      await write2("COVERED WEBGL OUTPUT MUST APPEAR ON REVEAL");
      await nextFrame();
      await nextFrame();
      check("covered-output: WebGL parses reset/resize/output without painting", coveredPaints === 0,
        "paints=" + coveredPaints);
      setRenderPaused2(false);
      repaint2();
      check("covered-output: WebGL pixels repaint immediately on reveal", topPixels() > 50,
        "lit=" + topPixels());
      check("covered-output: WebGL buffer retains covered output",
        t2.buffer.active.getLine(0)?.translateToString(true) === "COVERED WEBGL OUTPUT MUST APPEAR ON REVEAL");
      renderer.renderRows = renderRows;
    }
  }

  // ---- 7. resize-output: a partial write batch must never replay ---------
  {
    const body3 = document.createElement("div");
    body3.style.cssText = "width:900px;height:300px";
    document.body.appendChild(body3);
    const t3 = new Terminal({ cols: 40, rows: 10, allowProposedApi: true });
    t3.open(body3);
    neutralizeXtermRenderStalls(t3);
    const wb = t3._core._writeBuffer;
    const originalAction = wb._action;
    const completions = [0, 0];
    let resized = false;
    let slowed = false;
    let partialBatch = null;
    // Force xterm's real parser to yield between these two chunks. Its async
    // path leaves consumed entries before _bufferOffset until the next slice;
    // a UI resize in that gap must not flush those entries a second time.
    wb._action = function (...args) {
      const result = originalAction.apply(this, args);
      if (!slowed) {
        slowed = true;
        const until = performance.now() + 30;
        while (performance.now() < until) { /* exhaust the parser slice */ }
      }
      return result;
    };
    const parsed = t3.onWriteParsed(() => {
      if (resized || wb._bufferOffset <= 0 || wb._bufferOffset >= wb._writeBuffer.length) return;
      resized = true;
      partialBatch = { offset: wb._bufferOffset, length: wb._writeBuffer.length };
      t3.resize(80, 12); // expansion takes the real browser -> CoreTerminal path
      // The completed sync flush leaves a large sentinel offset. A second
      // resize with an empty queue must leave the next write usable.
      t3.resize(79, 12);
    });
    try {
      t3.write("FIRST\\r\\n", () => completions[0]++);
      await new Promise((resolve) => t3.write("SECOND\\r\\n", () => { completions[1]++; resolve(); }));
      parsed.dispose();
      wb._action = originalAction;
      await new Promise((resolve) => t3.write("AFTER\\r\\n", resolve));
      const lines = Array.from({ length: 4 }, (_, i) => t3.buffer.active.getLine(i)?.translateToString(true));
      check("resize-output: expansion occurs between real parser slices", resized, JSON.stringify(partialBatch));
      check("resize-output: parsed prefix and later output appear exactly once",
        JSON.stringify(lines) === JSON.stringify(["FIRST", "SECOND", "AFTER", ""]), JSON.stringify(lines));
      check("resize-output: completion callbacks fire exactly once", completions[0] === 1 && completions[1] === 1, JSON.stringify(completions));
      // Restoring after later output must preserve normal parsing too.
      t3.resize(40, 10);
      await new Promise((resolve) => t3.write("RESTORED", resolve));
      check("resize-output: restore and a later write preserve parser state",
        t3.buffer.active.getLine(3)?.translateToString(true) === "RESTORED",
        t3.buffer.active.getLine(3)?.translateToString(true));
    } finally {
      parsed.dispose();
      wb._action = originalAction;
      t3.dispose();
      body3.remove();
    }
  }

  // ---- 8. covered-output: pausing affects paint, never parsing ----------
  {
    const coveredBody = document.createElement("div");
    coveredBody.style.cssText = "width:900px;height:300px";
    document.body.appendChild(coveredBody);
    const covered = new Terminal({ cols: 40, rows: 10, cursorBlink: false });
    covered.open(coveredBody);
    const setPaused = neutralizeXtermRenderStalls(covered);
    const rsCovered = covered._core._renderService;
    let paints = 0;
    const onRender = covered.onRender(() => paints++);
    await nextFrame();
    await nextFrame();
    setPaused(true);
    paints = 0;
    rsCovered._isPaused = false; // a spurious browser observer cannot reveal it
    let parsed = 0;
    for (const data of ["\\x1bc", "\\x1b[?2026h", "COVERED", " OUTPUT"]) {
      await new Promise((resolve) => covered.write(data, () => { parsed++; resolve(); }));
    }
    covered.resize(60, 12); // authoritative wire geometry must remain usable
    await nextFrame();
    await nextFrame();
    check("covered-output: DOM keeps consuming output without paints",
      parsed === 4 && paints === 0 && rsCovered._isPaused === true,
      JSON.stringify({ parsed, paints, paused: rsCovered._isPaused }));
    check("covered-output: RIS retains sync-output pin while paused",
      covered._core.coreService.decPrivateModes.synchronizedOutput === false);
    setPaused(false);
    rsCovered._isPaused = true; // observer cannot hide a revealed terminal
    const rd = rsCovered._renderDebouncer;
    if (rd._animationFrame) {
      cancelAnimationFrame(rd._animationFrame);
      rd._animationFrame = undefined;
    }
    rd._innerRefresh();
    check("covered-output: reveal immediately paints latest content + new geometry",
      rsCovered._isPaused === false && covered.rows === 12 &&
      coveredBody.querySelector(".xterm-rows > div")?.textContent.trim() === "COVERED OUTPUT" && paints > 0,
      JSON.stringify({ paints, rows: covered.rows, text: coveredBody.querySelector(".xterm-rows > div")?.textContent }));
    const renderer = rsCovered._renderer.value;
    const visibilityHook = renderer.handleViewportVisibilityChange;
    renderer.handleViewportVisibilityChange = () => { throw new Error("renderer changed"); };
    let handoffThrew = false;
    try { setPaused(true); } catch { handoffThrew = true; }
    check("covered-output: failed renderer handoff leaves drawing enabled",
      !handoffThrew && rsCovered._isPaused === false);
    renderer.handleViewportVisibilityChange = visibilityHook;
    setPaused(true); // disposal while covered must cancel pending callbacks
    onRender.dispose();
    covered.dispose();
    coveredBody.remove();
  }

  // ---- 9. resize-jump: scroll from the buffer row, not a stale scrollbar --
  // xterm 6 scrolls relative to its scrollbar element. A resize moves the buffer
  // row but not that element (its deferred sync fixes the position only for a
  // view parked at the bottom), and a font-size change refreshes nothing. Each
  // case runs on a fresh terminal; "stock" runs the same setup without the
  // anchor and must misbehave, or the setup no longer reproduces anything.
  {
    const lines = Array.from({ length: 300 }, (_, i) => "jump " + i).join("\\r\\n");
    const fresh = async (setup, fn) => {
      const body9 = document.createElement("div");
      body9.style.cssText = "width:900px;height:300px";
      document.body.appendChild(body9);
      const t9 = new Terminal({ cols: 60, rows: 20, fontSize: 12, scrollback: 5000 });
      t9.open(body9);
      neutralizeXtermRenderStalls(t9);
      try {
        await new Promise((resolve) => t9.write(lines + "\\r\\n", resolve));
        await nextFrame();
        await setup(t9);
        return fn(t9, t9.buffer.active);
      } finally {
        t9.dispose();
        body9.remove();
      }
    };
    const frames = async (n) => { for (let i = 0; i < n; i++) await nextFrame(); };
    // (a) The grid grows from the bottom; the scroll runs in the same task.
    const grow = (t) => t.resize(60, 48);
    // (b) Scrolled up, the grid grows, and frames pass: the offset persists.
    const scrolledGrow = async (t) => {
      t.scrollLines(-100);
      await frames(2);
      t.resize(60, 48);
      await frames(2);
    };
    // (c) The font grows (UI scale), the grid does not; frames pass.
    const fontGrow = async (t) => {
      t.scrollLines(-30);
      await frames(2);
      t.options.fontSize = 18;
      await frames(3);
    };

    check("resize-jump: _viewport.scrollToLine/queueSync contract present",
      await fresh(() => {}, (t) => typeof t._core?._viewport?.scrollToLine === "function" &&
        typeof t._core?._viewport?.queueSync === "function"));

    const stockA = await fresh(grow, (t, b) => { t.scrollToTop(); return b.viewportY; });
    const a = await fresh(grow, (t, b) => {
      const base = b.baseY;
      anchorXtermScrollbar(t);
      const anchoredStill = b.viewportY === base;
      t.scrollToTop();
      const top = b.viewportY;
      anchorXtermScrollbar(t);
      t.scrollToBottom();
      const bottom = b.viewportY;
      t.resize(60, 58); // grow again from the bottom: stale once more
      const base2 = b.baseY;
      anchorXtermScrollbar(t);
      t.scrollLines(-3);
      return { base, anchoredStill, top, bottom, base2, up: b.viewportY, stockTop: stockA };
    });
    check("resize-jump: (a) the grow-at-bottom setup reproduces stock xterm's stale jump", stockA !== 0, JSON.stringify(a));
    check("resize-jump: (a) the anchor never moves the buffer", a.anchoredStill, JSON.stringify(a));
    check("resize-jump: (a) top/bottom land after the grid grows", a.top === 0 && a.bottom === a.base, JSON.stringify(a));
    check("resize-jump: (a) a line scroll moves from the buffer row", a.up === a.base2 - 3, JSON.stringify(a));

    const stockB = await fresh(scrolledGrow, (t, b) => { t.scrollToTop(); return b.viewportY; });
    const b2 = await fresh(scrolledGrow, (t, b) => {
      const y0 = b.viewportY;
      anchorXtermScrollbar(t);
      const anchoredStill = b.viewportY === y0;
      t.scrollLines(-3);
      const up = b.viewportY;
      anchorXtermScrollbar(t);
      t.scrollToTop();
      return { y0, anchoredStill, up, top: b.viewportY, stockTop: stockB };
    });
    check("resize-jump: (b) the scrolled-up setup keeps stock xterm stale across frames", stockB !== 0, JSON.stringify(b2));
    check("resize-jump: (b) scrolled up, the anchor never moves the buffer", b2.anchoredStill, JSON.stringify(b2));
    check("resize-jump: (b) scrolled up, k and gg land from the buffer row", b2.up === b2.y0 - 3 && b2.top === 0, JSON.stringify(b2));

    const stockC = await fresh(fontGrow, (t, b) => { const y0 = b.viewportY; t.scrollLines(-3); return { y0, up: b.viewportY }; });
    const c = await fresh(fontGrow, (t, b) => {
      const y0 = b.viewportY;
      anchorXtermScrollbar(t);
      const anchoredStill = b.viewportY === y0;
      t.scrollLines(-3);
      const up = b.viewportY;
      anchorXtermScrollbar(t);
      t.scrollToBottom();
      return { y0, anchoredStill, up, bottom: b.viewportY, base: b.baseY, stock: stockC };
    });
    check("resize-jump: (c) the font-size setup reproduces stock xterm's stale scroll", stockC.up !== stockC.y0 - 3, JSON.stringify(c));
    check("resize-jump: (c) after a font change, the anchor never moves the buffer", c.anchoredStill, JSON.stringify(c));
    check("resize-jump: (c) after a font change, k and G land from the buffer row", c.up === c.y0 - 3 && c.bottom === c.base, JSON.stringify(c));
  }

  {
    const opened = [];
    let confirmCalls = 0;
    const originalOpen = window.open;
    const originalConfirm = window.confirm;
    window.open = (url, target, features) => {
      opened.push({ url, target, features });
      return null;
    };
    window.confirm = () => {
      confirmCalls += 1;
      return false;
    };
    try {
      xtermLinkHandler.activate(new MouseEvent("click"), "https://example.com/from-term");
      check(
        "link: https opens a new tab without confirm",
        opened.length === 1 &&
          opened[0].url === "https://example.com/from-term" &&
          opened[0].target === "_blank" &&
          /noopener/.test(opened[0].features || "") &&
          confirmCalls === 0,
        JSON.stringify({ opened, confirmCalls }),
      );
      opened.length = 0;
      xtermLinkHandler.activate(new MouseEvent("click"), "http://127.0.0.1:3777/");
      check(
        "link: http opens without confirm",
        opened.length === 1 && opened[0].url === "http://127.0.0.1:3777/" && confirmCalls === 0,
        JSON.stringify({ opened, confirmCalls }),
      );
      opened.length = 0;
      xtermLinkHandler.activate(new MouseEvent("click"), "javascript:alert(1)");
      xtermLinkHandler.activate(new MouseEvent("click"), "file:///etc/passwd");
      xtermLinkHandler.activate(new MouseEvent("click"), "not a url");
      check(
        "link: non-http and invalid URIs are ignored",
        opened.length === 0 && confirmCalls === 0,
        JSON.stringify({ opened, confirmCalls }),
      );
    } finally {
      window.open = originalOpen;
      window.confirm = originalConfirm;
    }
  }

  window.__result = { ok: true, checks };
} catch (err) {
  window.__result = { ok: false, error: String((err && err.stack) || err), checks };
}
</script>
</body>
</html>`;

const MIME = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(PAGE);
    return;
  }
  let file = null;
  if (url.pathname.startsWith("/xterm/")) {
    file = path.join(XTERM, url.pathname.slice("/xterm/".length));
  } else if (url.pathname.startsWith("/xterm-webgl/")) {
    file = path.join(XTERM_WEBGL, url.pathname.slice("/xterm-webgl/".length));
  } else if (url.pathname === "/util.js") {
    file = path.join(ROOT, "public/js/core/util.js");
  }
  if (!file || !fs.existsSync(file)) {
    res.writeHead(404).end("not found");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] || "application/octet-stream",
    "cache-control": "no-store",
  });
  fs.createReadStream(file).pipe(res);
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

let failures = 0;
const browser = await launchBrowser({
  headless: true,
  // NO --disable-gpu: the webgl checks need a real (or ANGLE/SwiftShader) GL
  // context; the DOM checks don't care either way.
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--window-size=2400,1300"],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 2400, height: 1250 });
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e.message)));
  if (process.env.PROBE_DEBUG) {
    page.on("console", (m) => console.error("[page]", m.type(), m.text()));
    page.on("pageerror", (e) => console.error("[pageerror]", e.message));
    page.on("requestfailed", (r) => console.error("[reqfail]", r.url(), r.failure()?.errorText));
  }
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" });
  await page.waitForFunction("!!window.__result", { timeout: 60000, polling: 100 });
  const result = await page.evaluate("window.__result");

  if (!result.ok) {
    console.error(`FAIL page error: ${result.error}`);
    failures++;
  }
  for (const c of result.checks || []) {
    const status = c.pass ? "ok " : "FAIL";
    console.log(`${status} ${c.name}${c.pass || !c.detail ? "" : ` — ${c.detail}`}`);
    if (!c.pass) failures++;
  }
  if (consoleErrors.length) {
    console.error(`FAIL page threw: ${consoleErrors.join(" | ")}`);
    failures++;
  }
  const total = (result.checks || []).length;
  console.log(`${total - Math.min(failures, total)}/${total} checks passed`);
} finally {
  await browser.close();
  server.close();
}

process.exit(failures ? 1 : 0);
