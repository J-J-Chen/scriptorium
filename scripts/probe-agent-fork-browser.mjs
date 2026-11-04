#!/usr/bin/env node
// Headless probe for the Fork button (public/js/terminals.js
// syncAgentForkButton + forkTerminalWindow, public/js/layout.js
// placeTerminalAfter). It boots an isolated server, opens real probe shells in
// a "Payments" workspace and injects their agent sessions through the FE seams
// probe-window-description-browser uses (the probe-mode
// window.__terminalInventoryTransform over every inventory, a patched GET
// /api/terminals + a dispatched `terminal` frame), so no agent ever runs.
// /api/config's features.agentFork is set in page memory, and every fork POST
// is held and answered in page memory the way the server's contract says (it
// attaches the item with its title, then answers 201 with a real spare shell's
// summary). It asserts:
//   - visibility: claude + codex shown with "claude,codex" (a running agent's
//     button is NOT dimmed; an exited agent's says "Fork last session"); cursor,
//     a review terminal, a plain shell and an exited pty never; "claude" alone
//     hides codex; "off" and an absent key (old server) hide every one;
//   - a click POSTs JSON {workspaceId, cols, rows} (the source view's grid)
//     once, the button is disabled while it is out, the status says
//     "Forking <title>…";
//   - the fork lands right after its source, the master stays, there is one
//     window per fork even when a reopen already appended it, it carries the
//     server's title, and focus MOVES to it (normal mode, the keyboard sink,
//     off the source's xterm); the status says "Forked <src> → <fork>" (+ the
//     assumed-permission note);
//   - copy for a 409 (the server's sentence), a 404 with no JSON ("Restart the
//     server to enable Fork") and a 503; none of them opens a window;
//   - a fork answered after the user left the workspace is placed and focused
//     there for their return, without moving the shown workspace;
//   - a fork answered after the user moved on (clicked into another window and
//     is typing there) is placed after its source but takes no focus: that
//     window stays active, in edit mode, its xterm holding the keyboard;
//   - a fork answered while the workspace's terminals are still loading
//     (openWorkspace's /api/terminals held) keeps the stored order: the fork
//     lands right after its source and the master stays;
//   - when the server has the route, one click through to it shows the copy of
//     its real answer (here a refusal: the probe shells have no agent session).
// Usage: node scripts/probe-agent-fork-browser.mjs [--shots <dir>] [--verbose]
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const shotsArg = process.argv.indexOf("--shots");
const SHOTS = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1] || "") : null;

const FORK_TITLE = "Fork: a new window continues this conversation from its last saved step (same folder)";
const EXITED_TITLE = "Fork last session";
const ASSUMED_NOTE = " · full access assumed (source's permission mode wasn't recorded)";
// Fictional session ids.
const CLAUDE_SRC = "5b0e7d2a-41c3-4e8f-9a61-0c2f3e4d5a6b";
const CODEX_SRC = "01a10000-0000-7000-8000-00000000c0de";
const CURSOR_SRC = "0c0c0c0c-0000-4000-8000-00000000c0c0";
const REVIEW_SRC = "7e7e7e7e-0000-4000-8000-0000000e7e7e";

// Fixture root: workspace dirs and the Chrome profile live here, so the exit
// hook / orphan guard (a reaped tmpDir) and the final pkill end them all.
const tmp = tmpDir("agent-fork-browser", { reap: true });
for (const dir of ["workspaces", "app", "reports"]) fs.mkdirSync(path.join(tmp, dir), { recursive: true });

let harness = null;
let browser = null;
let page = null;

async function postJson(route, body) {
  const res = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route} -> ${res.status}`);
  return res.json();
}

async function waitFor(fn, timeoutMs = 6000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

const windowSel = (id) => `.terminal-window[data-terminal-id="${id}"]`;
const forkSel = (id) => `${windowSel(id)} .terminal-agent-session-fork`;

// Inject a summary overlay for `id`: every later poll carries it (the patched
// fetch) and a `terminal` frame applies it now. null clears it.
async function inject(id, fields) {
  await page.evaluate(
    async ({ terminalId, overlay }) => {
      if (overlay) window.__fork.inject[terminalId] = overlay;
      else delete window.__fork.inject[terminalId];
      const raw = await window.__forkRawRow(terminalId);
      const view = window.__terminalViews.get(terminalId);
      view?.socket?.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type: "terminal", terminal: { ...raw, ...(overlay || {}) } }) }),
      );
    },
    { terminalId: id, overlay: fields },
  );
}

// Set features.agentFork as a page's /api/config would carry it (undefined =
// the key is absent: an old server) and repaint every chip.
async function setFeature(value) {
  await page.evaluate(async (v) => {
    const { workspaceSlice, terminalsSlice } = await import("/js/core/state.js");
    const { updateTerminalInventory } = await import("/js/terminals.js");
    workspaceSlice.get().config.features = { ...(workspaceSlice.get().config.features || {}) };
    if (v === null) delete workspaceSlice.get().config.features.agentFork;
    else workspaceSlice.get().config.features.agentFork = v;
    window.__fork.feature = v;
    updateTerminalInventory(terminalsSlice.get().allTerminals);
  }, value === undefined ? null : value);
}

const buttons = (ids) =>
  page.evaluate(
    (list) =>
      Object.fromEntries(
        list.map((id) => {
          const b = document.querySelector(`.terminal-window[data-terminal-id="${id}"] .terminal-agent-session-fork`);
          if (!b) return [id, null];
          const chip = b.closest(".terminal-agent-session");
          const r = b.getBoundingClientRect();
          return [
            id,
            {
              shown: !b.hidden && !chip?.hidden && r.width > 0,
              disabled: b.disabled,
              title: b.title,
              aria: b.getAttribute("aria-label") || "",
              opacity: getComputedStyle(b).opacity,
              afterCopy: b.previousElementSibling?.classList.contains("terminal-agent-session-copy") === true,
              svg: Boolean(b.querySelector("svg")),
            },
          ];
        }),
      ),
    ids,
  );
const shownIds = async (ids) => {
  const state = await buttons(ids);
  return ids.filter((id) => state[id]?.shown);
};

const layout = () =>
  page.evaluate(async () => {
    const { layoutSlice, workspaceSlice, terminalsSlice } = await import("/js/core/state.js");
    const masterEl = document.querySelector("#masterRegion .terminal-window");
    return {
      workspace: workspaceSlice.get().activeWorkspaceKey,
      order: terminalsSlice.get().terminals.map((t) => t.id),
      stored: layoutSlice.get().terminalOrders[workspaceSlice.get().activeWorkspaceKey] || null,
      master: masterEl?.dataset.terminalId || null,
      stack: [...document.querySelectorAll("#terminalWindows > .terminal-window")].map((el) => el.dataset.terminalId),
      windows: [...document.querySelectorAll(".terminal-window[data-terminal-id]")].map((el) => el.dataset.terminalId),
      active: layoutSlice.get().activeWindow?.type === "terminal" ? layoutSlice.get().activeWindow.terminalId : null,
      vimMode: layoutSlice.get().vimMode,
      sinkFocused: document.activeElement === document.querySelector("#keyboardSink"),
      xtermFocused: Boolean(document.activeElement?.closest?.(".terminal-body")),
      status: document.querySelector("#status")?.textContent || "",
      titles: Object.fromEntries(
        [...document.querySelectorAll(".terminal-window[data-terminal-id]")].map((el) => [
          el.dataset.terminalId,
          el.querySelector(".terminal-title")?.textContent || "",
        ]),
      ),
    };
  });
const status = () => page.evaluate(() => document.querySelector("#status")?.textContent || "");
const posts = () => page.evaluate(() => window.__fork.posts.map(({ answer, ...rest }) => rest));

async function clickFork(id, { mouse = false } = {}) {
  if (mouse) await page.click(forkSel(id));
  else await page.$eval(forkSel(id), (el) => el.click());
}

// Answer the held fork POST #index as the server would.
async function answer(index, statusCode, payload, { html = false } = {}) {
  await page.evaluate(
    ({ i, s, p, h }) => window.__fork.posts[i].answer(s, p, h),
    { i: index, s: statusCode, p: payload, h: html },
  );
}

async function rawRow(id) {
  const payload = await (await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)).json();
  return (payload.terminals || []).find((t) => t.id === id) || null;
}

async function shoot(name, id) {
  if (!SHOTS) return;
  const r = await page.evaluate((s) => {
    const rect = document.querySelector(s)?.getBoundingClientRect();
    return rect ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : null;
  }, `${windowSel(id)} .terminal-window-header`);
  if (!r) return;
  await page.screenshot({
    path: path.join(SHOTS, `agent-fork-${name}.png`),
    clip: { x: Math.max(0, r.x + r.width - 420), y: Math.max(0, r.y - 6), width: Math.min(420, r.width), height: r.height + 12 },
  });
}

try {
  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
      SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
      REPORTS_DIR: path.join(tmp, "reports"),
      REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_WINDOW_DESCRIPTIONS: "0",
      REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
      REPORT_VIEWER_WEBGL: "0",
    },
  });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  // --- fixtures: five sources in Payments, five spare shells the forks answer with
  const ids = [];
  for (let i = 0; i < 10; i += 1) ids.push((await harness.createTerminal({ cols: 100, rows: 24 })).id);
  const [S_CLAUDE, S_CODEX, S_CURSOR, S_REVIEW, S_SHELL, F1, F2, F3, F4, F5] = ids;
  const SOURCES = [S_CLAUDE, S_CODEX, S_CURSOR, S_REVIEW, S_SHELL];
  const payments = (await postJson("/api/workspaces/create", {
    name: "Payments",
    items: [
      { type: "terminal", ref: { terminalId: S_CLAUDE }, title: "api agent" },
      { type: "terminal", ref: { terminalId: S_CODEX }, title: "worker" },
      { type: "terminal", ref: { terminalId: S_CURSOR }, title: "editor" },
      { type: "terminal", ref: { terminalId: S_REVIEW }, title: "review" },
      { type: "terminal", ref: { terminalId: S_SHELL }, title: "shell" },
    ],
  })).workspace;
  const ledger = (await postJson("/api/workspaces/create", { name: "Ledger" })).workspace;

  // Does this server have the route yet? A JSON 404 for an unknown terminal is
  // the route answering; an HTML 404 is a server without it.
  const routeRes = await fetch(`http://127.0.0.1:${harness.port}/api/terminals/no-such-terminal/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: payments.id }),
  });
  const routeBody = await routeRes.json().catch(() => null);
  const ROUTE = Boolean(routeBody);
  const realConfig = await (await fetch(`http://127.0.0.1:${harness.port}/api/config`)).json();
  console.log(`  [info] server route ${ROUTE ? "present" : "absent (stubbed in page memory)"}; real features.agentFork=${JSON.stringify(realConfig.features?.agentFork)}`);
  if (ROUTE) {
    check("server: a route-era server reports features.agentFork as a provider list",
      typeof realConfig.features?.agentFork === "string" && /^(off|[a-z]+(,[a-z]+)*)$/.test(realConfig.features.agentFork),
      JSON.stringify(realConfig.features?.agentFork));
  }

  browser = await launchBrowser({
    // Profile under the fixture root: Chrome's argv names it, so the sweeps end it.
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
  });
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluateOnNewDocument(() => {
    window.__fork = { inject: {}, feature: "claude,codex", mode: "stub", posts: [] };
    // The inventory is pushed over the events socket (5.18), past the patched
    // GET below: the probe-mode seam carries the injections onto every frame.
    // Idempotent (an injected row maps to itself), as the seam requires.
    window.__terminalInventoryTransform = (terminals) =>
      terminals.map((t) => (window.__fork.inject[t?.id] ? { ...t, ...window.__fork.inject[t.id] } : t));
    const json = (status, payload, headers) =>
      new Response(JSON.stringify(payload), { status, headers: headers || { "content-type": "application/json" } });
    const realFetch = window.fetch.bind(window);
    window.__forkRawRow = async (id) => {
      const payload = await (await realFetch("/api/terminals")).json();
      return (payload.terminals || []).find((t) => t.id === id) || null;
    };
    window.fetch = async (input, init) => {
      const target = new URL(typeof input === "string" ? input : input?.url || String(input), location.href);
      const method = String(init?.method || "GET").toUpperCase();
      if (target.pathname === "/api/usage") return json(200, { codex: {}, claude: {} });
      const forkMatch = /^\/api\/terminals\/([^/]+)\/fork$/.exec(target.pathname);
      if (forkMatch) {
        let body = null;
        try {
          body = JSON.parse(init?.body);
        } catch {
          /* not JSON */
        }
        const post = {
          id: decodeURIComponent(forkMatch[1]),
          method,
          type: new Headers(init?.headers || {}).get("content-type") || "",
          body,
          at: Date.now(),
          mode: window.__fork.mode,
        };
        window.__fork.posts.push(post);
        if (window.__fork.mode === "real") {
          const response = await realFetch(input, init);
          post.realStatus = response.status;
          post.realText = await response.clone().text();
          return response;
        }
        return new Promise((resolve) => {
          post.answer = (status, payload, html) =>
            resolve(
              html
                ? new Response(String(payload), { status, headers: { "content-type": "text/html; charset=utf-8" } })
                : json(status, payload),
            );
        });
      }
      if (target.pathname === "/api/terminals" && method === "GET" && window.__fork.holdTerminals) {
        // openWorkspace's load, held: its terminals stay unloaded meanwhile.
        await window.__fork.holdTerminals;
      }
      const response = await realFetch(input, init);
      if (target.pathname === "/api/config" && method === "GET") {
        const payload = await response.clone().json().catch(() => null);
        if (!payload) return response;
        payload.features = { ...(payload.features || {}) };
        if (window.__fork.feature === null) delete payload.features.agentFork;
        else payload.features.agentFork = window.__fork.feature;
        return json(response.status, payload);
      }
      if (target.pathname !== "/api/terminals" || method !== "GET") return response;
      const payload = await response.clone().json().catch(() => null);
      if (!Array.isArray(payload?.terminals)) return response;
      payload.terminals = payload.terminals.map((t) => (window.__fork.inject[t.id] ? { ...t, ...window.__fork.inject[t.id] } : t));
      return json(response.status, payload);
    };
  });

  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.bringToFront();
  const activeKey = () => page.evaluate(async () => (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey);
  if ((await waitFor(async () => (await activeKey()) === payments.id, 4000)) !== true) {
    await page.evaluate(async (key) => (await import("/js/workspace.js")).openWorkspace(key), payments.id);
  }
  check("fixture: Payments is the shown workspace", (await waitFor(async () => (await activeKey()) === payments.id)) === true, String(await activeKey()));
  const socketsOpen = await page.waitForFunction(
    (list) => list.every((id) => window.__terminalViews.get(id)?.socket?.readyState === WebSocket.OPEN),
    { timeout: 10000 },
    SOURCES,
  ).then(() => true, () => false);
  check("fixture: the five source windows are open with live sockets", socketsOpen);
  await sleep(400); // each socket's `ready` frame lands before the injections

  const running = { state: "running", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null };
  await inject(S_CLAUDE, {
    agentRecovery: { provider: "claude", sessionId: CLAUDE_SRC, foregroundActive: true, model: "claude-model-x", effort: "high", permission: "acceptEdits", state: "tracked", errorCode: null },
    activity: running,
  });
  await inject(S_CODEX, {
    agentRecovery: { provider: "codex", sessionId: CODEX_SRC, foregroundActive: false, model: "codex-model-x", effort: "low", permission: null, state: "inactive", errorCode: null },
  });
  await inject(S_CURSOR, { agentRecovery: { provider: "cursor", sessionId: CURSOR_SRC, foregroundActive: true, state: "tracked" } });
  await inject(S_REVIEW, { agentRecovery: { provider: "claude", sessionId: REVIEW_SRC, foregroundActive: true, state: "tracked" }, review: true });
  await sleep(200);

  // --- visibility ---------------------------------------------------------------
  await waitFor(async () => (await shownIds(SOURCES)).length === 2, 4000);
  let b = await buttons(SOURCES);
  check("visibility (claude,codex): claude and codex only; cursor, a review terminal and a plain shell never",
    JSON.stringify(await shownIds(SOURCES)) === JSON.stringify([S_CLAUDE, S_CODEX]), JSON.stringify(b));
  check("visibility: inside the agent-session chip, after the copy button, an SVG glyph",
    b[S_CLAUDE]?.afterCopy && b[S_CLAUDE]?.svg && b[S_CODEX]?.afterCopy, JSON.stringify(b[S_CLAUDE]));
  check("visibility: a running agent's button is enabled and NOT dimmed (mid-turn forks are allowed)",
    b[S_CLAUDE]?.disabled === false && b[S_CLAUDE]?.opacity === "1", JSON.stringify(b[S_CLAUDE]));
  check("tooltip: a live agent's names the last saved step and the same folder",
    b[S_CLAUDE]?.title === FORK_TITLE && b[S_CLAUDE]?.aria === FORK_TITLE, b[S_CLAUDE]?.title);
  check("tooltip: an exited agent's says 'Fork last session'",
    b[S_CODEX]?.title === EXITED_TITLE && b[S_CODEX]?.aria === EXITED_TITLE, b[S_CODEX]?.title);
  await shoot("chip", S_CLAUDE);

  await setFeature("claude");
  check("visibility (claude): codex hides", JSON.stringify(await shownIds(SOURCES)) === JSON.stringify([S_CLAUDE]), JSON.stringify(await shownIds(SOURCES)));
  await setFeature("off");
  check("visibility (off): every button hides", (await shownIds(SOURCES)).length === 0, JSON.stringify(await shownIds(SOURCES)));
  await setFeature(undefined);
  check("visibility (key absent, an old server): every button hides", (await shownIds(SOURCES)).length === 0, JSON.stringify(await shownIds(SOURCES)));
  await setFeature("claude,codex");
  check("visibility: back to claude + codex", JSON.stringify(await shownIds(SOURCES)) === JSON.stringify([S_CLAUDE, S_CODEX]));

  // --- fork the master (claude, mid-turn) from its focused xterm ------------------
  await page.$eval(`${windowSel(S_CLAUDE)} .terminal-body`, (el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  await page.evaluate(async () => (await import("/js/window.js")).setVimMode("edit"));
  const before = await layout();
  check("fork 1 setup: the claude window is master, active, and its xterm holds the keyboard",
    before.master === S_CLAUDE && before.active === S_CLAUDE && before.xtermFocused && before.vimMode === "edit",
    JSON.stringify({ master: before.master, active: before.active, xterm: before.xtermFocused, mode: before.vimMode }));
  const grid = await page.evaluate((id) => {
    const v = window.__terminalViews.get(id);
    return { cols: v.terminal.cols, rows: v.terminal.rows };
  }, S_CLAUDE);
  await clickFork(S_CLAUDE, { mouse: true });
  await waitFor(async () => (await posts()).length === 1, 3000);
  let p = await posts();
  check("fork 1: one JSON POST to /api/terminals/<source>/fork with {workspaceId, cols, rows} of the source grid",
    p.length === 1 && p[0].id === S_CLAUDE && p[0].method === "POST" && /^application\/json/.test(p[0].type) &&
      JSON.stringify(Object.keys(p[0].body || {}).sort()) === JSON.stringify(["cols", "rows", "workspaceId"]) &&
      p[0].body.workspaceId === payments.id && p[0].body.cols === grid.cols && p[0].body.rows === grid.rows &&
      Number.isInteger(p[0].body.cols) && Number.isInteger(p[0].body.rows),
    JSON.stringify({ posts: p, grid }));
  b = await buttons([S_CLAUDE]);
  check("fork 1 in flight: the button is disabled and the status says 'Forking api agent…'",
    b[S_CLAUDE]?.disabled === true && (await status()) === "Forking api agent…", JSON.stringify({ b: b[S_CLAUDE], status: await status() }));
  await page.$eval(forkSel(S_CLAUDE), (el) => {
    el.disabled = false; // a stale enabled button (another render) must still send nothing
    el.click();
  });
  await sleep(250);
  check("fork 1 in flight: a second click sends nothing", (await posts()).length === 1, JSON.stringify(await posts()));

  // The server attaches the titled item before it answers: its delta lands first.
  await postJson("/api/workspaces/add-item", { id: payments.id, type: "terminal", ref: { terminalId: F1 }, title: "api agent (fork)" });
  await sleep(400);
  await answer(0, 201, { ok: true, terminal: await rawRow(F1), provider: "claude", title: "api agent (fork)", assumedPermission: false });
  await waitFor(async () => (await layout()).active === F1, 5000);
  let l = await layout();
  check("fork 1: placed right after its source; the master stays",
    JSON.stringify(l.order) === JSON.stringify([S_CLAUDE, F1, S_CODEX, S_CURSOR, S_REVIEW, S_SHELL]) &&
      l.master === S_CLAUDE && l.stack[0] === F1 && JSON.stringify(l.stored) === JSON.stringify(l.order),
    JSON.stringify({ order: l.order, master: l.master, stack: l.stack, stored: l.stored }));
  check("fork 1: one window, titled by the server", l.windows.filter((id) => id === F1).length === 1 && l.titles[F1] === "api agent (fork)",
    JSON.stringify({ windows: l.windows, title: l.titles[F1] }));
  check("fork 1: focus MOVED to the fork (active window, normal mode, keyboard sink, off the source xterm)",
    l.active === F1 && l.vimMode === "normal" && l.sinkFocused && !l.xtermFocused,
    JSON.stringify({ active: l.active, mode: l.vimMode, sink: l.sinkFocused, xterm: l.xtermFocused }));
  check("fork 1: status 'Forked api agent → api agent (fork)'", l.status === "Forked api agent → api agent (fork)", l.status);
  b = await buttons([S_CLAUDE]);
  check("fork 1: the source's button is enabled again", b[S_CLAUDE]?.shown && b[S_CLAUDE]?.disabled === false, JSON.stringify(b[S_CLAUDE]));

  // --- fork mid-stack (codex, exited) after a reopen already appended the fork ------
  await clickFork(S_CODEX);
  await waitFor(async () => (await posts()).length === 2, 3000);
  check("fork 2: the exited codex window POSTs its own id", (await posts())[1]?.id === S_CODEX, JSON.stringify((await posts())[1]));
  await postJson("/api/workspaces/add-item", { id: payments.id, type: "terminal", ref: { terminalId: F2 }, title: "worker (fork)" });
  const f2Row = await rawRow(F2);
  await page.evaluate(async (row) => {
    // What loadTerminalsForActiveWorkspace does on a reopen that sees the new
    // item: the fork appended at the END of the shown order.
    const { terminalsSlice } = await import("/js/core/state.js");
    const { renderWindows } = await import("/js/layout.js");
    terminalsSlice.set({ terminals: [...terminalsSlice.get().terminals, row] });
    renderWindows();
  }, f2Row);
  await waitFor(async () => (await layout()).windows.includes(F2), 3000);
  await answer(1, 201, { ok: true, terminal: f2Row, provider: "codex", title: "worker (fork)", assumedPermission: true });
  await waitFor(async () => (await layout()).active === F2, 5000);
  l = await layout();
  check("fork 2: moved from the end to right after its source, never doubled; the master stays",
    JSON.stringify(l.order) === JSON.stringify([S_CLAUDE, F1, S_CODEX, F2, S_CURSOR, S_REVIEW, S_SHELL]) &&
      l.windows.filter((id) => id === F2).length === 1 && l.master === S_CLAUDE &&
      l.stack.indexOf(F2) === l.stack.indexOf(S_CODEX) + 1,
    JSON.stringify({ order: l.order, stack: l.stack, master: l.master }));
  check("fork 2: focus on the fork; status carries the assumed-permission note",
    l.active === F2 && l.sinkFocused && l.status === `Forked worker → worker (fork)${ASSUMED_NOTE}`,
    JSON.stringify({ active: l.active, status: l.status }));

  // --- refusals and failures: the copy, and no window ----------------------------
  const windowsBefore = (await layout()).windows.length;
  const refusal = "api agent's folder is unavailable or outside the allowed folders.";
  const cases = [
    { name: "409 shows the server's sentence", status: 409, payload: { ok: false, result: "cwd-unavailable", error: refusal }, expect: refusal },
    { name: "404 without JSON says to restart the server", status: 404, payload: "<!DOCTYPE html><pre>Cannot POST</pre>", html: true, expect: "Restart the server to enable Fork" },
    { name: "503 says the server is restarting", status: 503, payload: { ok: false, result: "restarting" }, expect: "Server is restarting. Try again in a moment." },
  ];
  for (const c of cases) {
    const n = (await posts()).length;
    await clickFork(S_CLAUDE);
    await waitFor(async () => (await posts()).length === n + 1, 3000);
    await answer(n, c.status, c.payload, { html: c.html });
    await waitFor(async () => (await status()) === c.expect, 3000);
    b = await buttons([S_CLAUDE]);
    check(`failure: ${c.name}; no window opens; the button re-enables`,
      (await status()) === c.expect && (await layout()).windows.length === windowsBefore && b[S_CLAUDE]?.disabled === false,
      JSON.stringify({ status: await status(), windows: (await layout()).windows.length, b: b[S_CLAUDE] }));
  }

  // --- answered after the user left the workspace --------------------------------
  {
    const n = (await posts()).length;
    await clickFork(S_CLAUDE);
    await waitFor(async () => (await posts()).length === n + 1, 3000);
    await page.evaluate(async (key) => (await import("/js/workspace.js")).openWorkspace(key), ledger.id);
    await waitFor(async () => (await activeKey()) === ledger.id, 4000);
    await postJson("/api/workspaces/add-item", { id: payments.id, type: "terminal", ref: { terminalId: F3 }, title: "api agent (fork 2)" });
    await answer(n, 201, { ok: true, terminal: await rawRow(F3), provider: "claude", title: "api agent (fork 2)", assumedPermission: false });
    await waitFor(async () => /^Forked /.test(await status()), 3000);
    const away = await page.evaluate(async (key) => {
      const { layoutSlice, workspaceSlice } = await import("/js/core/state.js");
      return {
        workspace: workspaceSlice.get().activeWorkspaceKey,
        stored: layoutSlice.get().terminalOrders[key] || null,
        remembered: layoutSlice.get().activeWindowByGroup[key] || null,
        windows: [...document.querySelectorAll(".terminal-window[data-terminal-id]")].map((el) => el.dataset.terminalId),
        status: document.querySelector("#status")?.textContent || "",
      };
    }, payments.id);
    check("away: the shown workspace does not move and no fork window opens here",
      away.workspace === ledger.id && !away.windows.includes(F3) && away.status === "Forked api agent → api agent (fork 2)",
      JSON.stringify(away));
    check("away: the fork is stored right after its source and remembered as Payments' focused window",
      away.stored?.indexOf(F3) === away.stored?.indexOf(S_CLAUDE) + 1 && away.remembered?.terminalId === F3,
      JSON.stringify(away));
    await page.evaluate(async (key) => (await import("/js/workspace.js")).openWorkspace(key), payments.id);
    await waitFor(async () => (await layout()).active === F3, 6000);
    l = await layout();
    check("away: back in Payments the fork sits right after its source and has focus; the master stays",
      l.workspace === payments.id && l.order.indexOf(F3) === l.order.indexOf(S_CLAUDE) + 1 && l.active === F3 && l.master === S_CLAUDE,
      JSON.stringify({ order: l.order, active: l.active, master: l.master }));
  }

  // --- one click through to the real server -----------------------------------------
  // The reopen rebuilt every view from the `ready` frame: restore the claude
  // source's injected session so its button shows.
  await page.waitForFunction(
    (id) => window.__terminalViews.get(id)?.socket?.readyState === WebSocket.OPEN,
    { timeout: 8000 },
    S_CLAUDE,
  );
  await sleep(300);
  await inject(S_CLAUDE, {
    agentRecovery: { provider: "claude", sessionId: CLAUDE_SRC, foregroundActive: true, model: "claude-model-x", effort: "high", permission: "acceptEdits", state: "tracked", errorCode: null },
  });
  await waitFor(async () => (await buttons([S_CLAUDE]))[S_CLAUDE]?.shown, 3000);
  {
    await page.evaluate(() => {
      window.__fork.mode = "real";
    });
    const n = (await posts()).length;
    const windowsAt = (await layout()).windows.length;
    await clickFork(S_CLAUDE);
    await waitFor(async () => (await posts()).length === n + 1 && (await posts())[n].realStatus, 6000);
    const real = (await posts())[n];
    let realPayload = null;
    try {
      realPayload = JSON.parse(real.realText || "");
    } catch {
      /* the route's absence answers HTML */
    }
    const expect =
      real.realStatus === 503
        ? "Server is restarting. Try again in a moment."
        : real.realStatus === 404 && !realPayload
          ? "Restart the server to enable Fork"
          : realPayload?.error;
    await waitFor(async () => (await status()) === expect, 3000);
    check(`real route (${ROUTE ? "present" : "absent"}): the status shows the copy for its ${real.realStatus} answer and no window opens`,
      Boolean(expect) && (await status()) === expect && (await layout()).windows.length === windowsAt &&
        (ROUTE ? real.realStatus === 409 && realPayload?.ok === false : real.realStatus === 404),
      JSON.stringify({ status: await status(), real: { status: real.realStatus, text: String(real.realText).slice(0, 200) } }));
    await page.evaluate(() => {
      window.__fork.mode = "stub";
    });
  }

  // --- answered after the user moved on to another window --------------------------
  {
    const n = (await posts()).length;
    await clickFork(S_CLAUDE, { mouse: true });
    await waitFor(async () => (await posts()).length === n + 1, 3000);
    // The user clicks into the cursor window and starts typing a prompt there.
    await page.$eval(`${windowSel(S_CURSOR)} .terminal-body`, (el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await page.evaluate(async () => (await import("/js/window.js")).setVimMode("edit"));
    const typing = await layout();
    const typingFocus = await page.evaluate((id) => Boolean(window.__terminalViews.get(id)?.body.contains(document.activeElement)), S_CURSOR);
    await postJson("/api/workspaces/add-item", { id: payments.id, type: "terminal", ref: { terminalId: F4 }, title: "api agent (fork 3)" });
    await answer(n, 201, { ok: true, terminal: await rawRow(F4), provider: "claude", title: "api agent (fork 3)", assumedPermission: false });
    await waitFor(async () => (await layout()).windows.includes(F4) && /^Forked /.test(await status()), 5000);
    await sleep(200);
    l = await layout();
    const stillTyping = await page.evaluate((id) => Boolean(window.__terminalViews.get(id)?.body.contains(document.activeElement)), S_CURSOR);
    check("moved on: setup — the cursor window is active in edit mode with its xterm focused before the answer",
      typing.active === S_CURSOR && typing.vimMode === "edit" && typingFocus,
      JSON.stringify({ active: typing.active, mode: typing.vimMode, focus: typingFocus }));
    check("moved on: the fork is placed right after its source, once",
      l.order.indexOf(F4) === l.order.indexOf(S_CLAUDE) + 1 && l.windows.filter((id) => id === F4).length === 1 && l.master === S_CLAUDE,
      JSON.stringify({ order: l.order, master: l.master }));
    check("moved on: focus stays where the user is typing (active window, edit mode, its xterm)",
      l.active === S_CURSOR && l.vimMode === "edit" && stillTyping && !l.sinkFocused,
      JSON.stringify({ active: l.active, mode: l.vimMode, stillTyping, sink: l.sinkFocused }));
    await page.evaluate(async () => (await import("/js/window.js")).setVimMode("normal"));
  }

  // --- answered while the workspace's terminals are still loading -----------------
  {
    const n = (await posts()).length;
    const storedBefore = (await layout()).order;
    await clickFork(S_CLAUDE);
    await waitFor(async () => (await posts()).length === n + 1, 3000);
    await page.evaluate(async (key) => (await import("/js/workspace.js")).openWorkspace(key), ledger.id);
    await waitFor(async () => (await activeKey()) === ledger.id, 4000);
    // Back to Payments, its /api/terminals held: terminalsSlice.terminals is empty and
    // no terminal group is loaded while the 201 lands.
    await page.evaluate((key) => {
      let release;
      window.__fork.holdTerminals = new Promise((resolve) => { release = resolve; });
      window.__fork.releaseTerminals = () => { window.__fork.holdTerminals = null; release(); };
      window.__fork.reopen = import("/js/workspace.js").then((m) => m.openWorkspace(key));
    }, payments.id);
    const midLoad = await waitFor(() => page.evaluate(async (key) => {
      const { workspaceSlice, terminalsSlice } = await import("/js/core/state.js");
      return workspaceSlice.get().activeWorkspaceKey === key && terminalsSlice.get().activeTerminalGroupKey === null && terminalsSlice.get().terminals.length === 0;
    }, payments.id), 4000);
    await postJson("/api/workspaces/add-item", { id: payments.id, type: "terminal", ref: { terminalId: F5 }, title: "api agent (fork 4)" });
    await answer(n, 201, { ok: true, terminal: await rawRow(F5), provider: "claude", title: "api agent (fork 4)", assumedPermission: false });
    await waitFor(async () => /^Forked /.test(await status()), 3000);
    await page.evaluate(async () => {
      window.__fork.releaseTerminals();
      await window.__fork.reopen;
    });
    await waitFor(async () => (await layout()).windows.includes(F5), 6000);
    l = await layout();
    const expected = [...storedBefore];
    expected.splice(expected.indexOf(S_CLAUDE) + 1, 0, F5);
    check("mid-load: setup — the answer landed while Payments' terminals were unloaded", midLoad === true, String(midLoad));
    check("mid-load: the stored order is kept with the fork right after its source; the master stays",
      JSON.stringify(l.order) === JSON.stringify(expected) && l.master === S_CLAUDE,
      JSON.stringify({ order: l.order, expected, master: l.master }));
    check("mid-load: the fork has focus once the workspace shows", l.active === F5, JSON.stringify({ active: l.active }));
  }

  // --- an exited pty hides the button ------------------------------------------------
  // The mid-load reopen rebuilt every view: let the shell's `ready` frame land first.
  await page.waitForFunction(
    (id) => window.__terminalViews.get(id)?.socket?.readyState === WebSocket.OPEN,
    { timeout: 8000 },
    S_SHELL,
  );
  await sleep(300);
  await inject(S_SHELL, { agentRecovery: { provider: "claude", sessionId: "3f3f3f3f-0000-4000-8000-000000003f3f", foregroundActive: true, state: "tracked" } });
  await waitFor(async () => (await buttons([S_SHELL]))[S_SHELL]?.shown, 3000);
  const shellShown = (await buttons([S_SHELL]))[S_SHELL]?.shown;
  await page.evaluate((id) => {
    window.__terminalViews.get(id).socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "exit", exitCode: 0 }) }));
  }, S_SHELL);
  await sleep(150);
  check("exited pty: the exit frame hides the button", shellShown === true && (await buttons([S_SHELL]))[S_SHELL]?.shown === false,
    JSON.stringify({ before: shellShown, after: (await buttons([S_SHELL]))[S_SHELL] }));

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, `${error.message}\n${(error.stack || "").split("\n").slice(1, 4).join("\n")}\n${harness?.logs().slice(-800) || ""}`);
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // The Chrome profile and anything else naming the fixture root.
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", tmp], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-agent-fork-browser");
