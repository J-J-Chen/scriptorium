#!/usr/bin/env node
// Headless probe for the FE half of phase 5 increment 5.22: a hibernated
// workspace terminal's banner, Restore and the consumed Enter
// (public/js/terminals.js syncHibernatedBanner/wakeHibernatedTerminal, the
// window.js send gate) and Settings › Resources' Hibernate
// (public/js/settings-page.js). One isolated server with idle hibernation OFF
// (the owner's shape: the user's Hibernate still works), real probe shells,
// the real POST /hibernate and /wake routes; every WebSocket frame and every
// /wake or /hibernate fetch the page sends is recorded in page memory. It
// asserts:
//   - a terminal hibernated before the page loads shows "Hibernated — i then
//     Enter, or [Restore]" over its kept history ("— Enter or" once edited)
//     and " - hibernated" in its title; an idle hibernation reads
//     "Hibernated (idle 3h)" (a summary frame);
//   - keys typed into it in edit mode send no input frame;
//   - Enter in edit mode is consumed: no input frame at all, exactly one JSON
//     POST /wake with {}, the banner and the title suffix go, the SAME socket
//     then streams the fresh shell, which runs `echo woke-$((6*7))` typed
//     after the wake (the history line stays above);
//   - a terminal hibernated while viewed (another tab's Hibernate) shows the
//     banner live; a mouse click on Restore POSTs /wake once, makes that window
//     active and the banner goes;
//   - a refused wake shows the server's sentence in the banner (409) and the
//     update copy for a 404 without JSON (both answered in page memory), Restore
//     stays;
//   - waking is explicit: normal-mode Enter (pop-out) and a round trip through
//     another workspace with a hibernated terminal post no /wake, and both stay
//     hibernated on the server;
//   - Settings › Resources: a hibernated row is tagged and offers no
//     Hibernate; Hibernate asks in its row (Hibernate terminal? / Cancel,
//     Cancel focused) and sends nothing, Cancel backs out, the confirm POSTs
//     JSON {} once and the server's registry says hibernated by "user"; a
//     `sleep 600` terminal's confirm answers 409 busy, the row shows the
//     sentence naming the job and the sleep lives;
//   - no page errors.
// Teardown: browser.close, harness.shutdown (pkill -f of its state dir) and
// pkill -f of this probe's own dir (the Chrome profile), a reaped tmpDir.
// Usage: node scripts/probe-hibernate-browser.mjs [--shots <dir>] [--verbose]
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, connectTerminal, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const shotsArg = process.argv.indexOf("--shots");
const SHOTS = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1] || "") : null;

const tmp = tmpDir("hibernate-browser", { reap: true });
for (const dir of ["workspaces", "app", "reports"]) fs.mkdirSync(path.join(tmp, dir), { recursive: true });

let harness = null;
let browser = null;
let page = null;
const viewers = [];

async function waitFor(fn, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

const windowSel = (id) => `.terminal-window[data-terminal-id="${id}"]`;
const restoreSel = (id) => `${windowSel(id)} .terminal-hibernated-restore`;
const rowSel = (id) => `#settingsPageBody [data-section="resources"] tr[data-terminal-id="${id}"]`;

// --shots <dir>: a PNG of the element `sel` shows.
async function shoot(name, sel) {
  if (!SHOTS || !page) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const handle = await page.$(sel);
  await handle?.screenshot({ path: path.join(SHOTS, `hibernate-${name}.png`) }).catch(() => {});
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
      // Idle hibernation off (the owner's shape); only explicit actions act.
      SCRIPTORIUM_IDLE_HIBERNATE_HOURS: "0",
    },
  });
  const base = `http://127.0.0.1:${harness.port}`;
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  const summaryOf = async (id) => ((await api("GET", "/api/terminals")).json?.terminals || []).find((t) => t.id === id) || null;
  const registryEntry = (id) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(harness.stateDir, "terminals.json"), "utf8")).terminals.find((t) => t.id === id) || null;
    } catch {
      return null;
    }
  };
  // The user's Hibernate as another tab would send it; a prompt redraw racing
  // the check answers 409 changed, so retry that one.
  const hibernate = async (id) => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const answer = await api("POST", `/api/terminals/${id}/hibernate`, {});
      if (answer.status !== 409 || answer.json?.code !== "changed") return answer;
      await sleep(300);
    }
    return { status: 0, json: null };
  };

  // --- fixtures: Atlas (enter, restore, busy) and Harbor (away) ---------------
  const T_ENTER = (await harness.createTerminal({ cols: 100, rows: 24 })).id;
  const T_RESTORE = (await harness.createTerminal({ cols: 100, rows: 24 })).id;
  const T_BUSY = (await harness.createTerminal({ cols: 100, rows: 24 })).id;
  const T_AWAY = (await harness.createTerminal({ cols: 100, rows: 24 })).id;
  const atlas = (await api("POST", "/api/workspaces/create", {
    name: "Atlas",
    items: [
      { type: "terminal", ref: { terminalId: T_ENTER }, title: "enter shell" },
      { type: "terminal", ref: { terminalId: T_RESTORE }, title: "restore shell" },
      { type: "terminal", ref: { terminalId: T_BUSY }, title: "busy shell" },
    ],
  })).json.workspace;
  const harbor = (await api("POST", "/api/workspaces/create", {
    name: "Harbor",
    items: [{ type: "terminal", ref: { terminalId: T_AWAY }, title: "away shell" }],
  })).json.workspace;

  // History to keep, then hibernate T_ENTER and T_AWAY before the page loads.
  const printer = await connectTerminal(harness.port, T_ENTER);
  viewers.push(printer);
  await printer.settle(600, 8000);
  printer.send("echo before-$((2*21))\r");
  await printer.waitFor(/before-42/);
  await printer.settle(600, 4000);
  printer.close();
  const busy = await connectTerminal(harness.port, T_BUSY);
  viewers.push(busy);
  await busy.settle(600, 8000);
  busy.send("sleep 600\r");
  await sleep(1500);
  // The `sleep 600` under T_BUSY's own daemon (its argv names its pid file).
  const sleepPid = () => {
    try {
      const pidFile = path.join(harness.stateDir, "ptyhost", `${T_BUSY}.pid.json`);
      const [daemon] = execFileSync("pgrep", ["-f", pidFile], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
      const children = new Map();
      const commands = new Map();
      // A busy machine's full table passes execFileSync's 1 MB default.
      for (const line of execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n")) {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
        if (!match) continue;
        commands.set(Number(match[1]), match[3].trim());
        children.set(Number(match[2]), [...(children.get(Number(match[2])) || []), Number(match[1])]);
      }
      const found = [];
      const queue = daemon ? [daemon] : [];
      while (queue.length) {
        for (const child of children.get(queue.shift()) || []) {
          if (commands.get(child) === "sleep 600") found.push(child);
          queue.push(child);
        }
      }
      return found;
    } catch {
      return [];
    }
  };
  const sleepsBefore = sleepPid();
  busy.close();
  await sleep(300);
  const preEnter = await hibernate(T_ENTER);
  const preAway = await hibernate(T_AWAY);
  check("fixture: the user's Hibernate works with idle hibernation off (200 twice, by user)",
    preEnter.status === 200 && preAway.status === 200 && preEnter.json?.terminal?.hibernated?.by === "user",
    JSON.stringify({ preEnter, preAway }).slice(0, 400));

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
    window.__hib = { sent: [], posts: [], override: null };
    const realSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      const match = /\/api\/terminals\/([^/]+)\/socket/.exec(this.url || "");
      if (match) {
        let frame = null;
        try {
          frame = JSON.parse(data);
        } catch {
          /* not JSON */
        }
        window.__hib.sent.push({ id: decodeURIComponent(match[1]), type: frame?.type || "", data: frame?.data ?? frame?.key ?? null, at: Date.now() });
      }
      return realSend.call(this, data);
    };
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const target = new URL(typeof input === "string" ? input : input?.url || String(input), location.href);
      const match = /^\/api\/terminals\/([^/]+)\/(wake|hibernate)$/.exec(target.pathname);
      if (!match) return realFetch(input, init);
      const post = {
        id: decodeURIComponent(match[1]),
        route: match[2],
        method: String(init?.method || "GET").toUpperCase(),
        type: new Headers(init?.headers || {}).get("content-type") || "",
        body: init?.body ?? null,
      };
      window.__hib.posts.push(post);
      const override = window.__hib.override;
      if (override && override.route === post.route) {
        window.__hib.override = null;
        post.answered = "page";
        return override.html
          ? new Response("<!doctype html><title>Not Found</title>", { status: override.status, headers: { "content-type": "text/html" } })
          : new Response(JSON.stringify(override.payload), { status: override.status, headers: { "content-type": "application/json" } });
      }
      const response = await realFetch(input, init);
      post.status = response.status;
      return response;
    };
  });

  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.bringToFront();
  const activeKey = () => page.evaluate(async () => (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey);
  const openWorkspace = (key) => page.evaluate(async (k) => (await import("/js/workspace.js")).openWorkspace(k), key);
  if ((await waitFor(async () => (await activeKey()) === atlas.id, 4000)) !== true) await openWorkspace(atlas.id);
  const atlasIds = [T_ENTER, T_RESTORE, T_BUSY];
  const socketsOpen = await page.waitForFunction(
    (list) => list.every((id) => window.__terminalViews.get(id)?.socket?.readyState === WebSocket.OPEN),
    { timeout: 12000 },
    atlasIds,
  ).then(() => true, () => false);
  check("fixture: Atlas is shown with its three windows' sockets open", socketsOpen && (await activeKey()) === atlas.id);
  await sleep(500);

  const bannerOf = (id) =>
    page.evaluate((sel) => {
      const win = document.querySelector(sel);
      const banner = win?.querySelector(".terminal-hibernated");
      const restore = banner?.querySelector(".terminal-hibernated-restore");
      const error = banner?.querySelector(".terminal-hibernated-error");
      return {
        shown: Boolean(banner && !banner.hidden && banner.getBoundingClientRect().height > 0),
        // What shows: the waking key differs in and out of edit mode (CSS).
        text: (banner?.querySelector(".terminal-hibernated-text")?.innerText || "").replace(/\s+/g, " ").trim(),
        restore: Boolean(restore && !restore.hidden),
        error: error && !error.hidden ? error.textContent : "",
        title: win?.querySelector(".terminal-title")?.textContent || "",
      };
    }, windowSel(id));
  const bufferText = (id) =>
    page.evaluate((terminalId) => {
      const buffer = window.__terminalViews.get(terminalId)?.terminal?.buffer?.active;
      if (!buffer) return "";
      const lines = [];
      for (let i = 0; i < buffer.length; i += 1) lines.push(buffer.getLine(i)?.translateToString(true) || "");
      return lines.join("\n");
    }, id);
  const sentFor = (id, since = 0) =>
    page.evaluate((args) => window.__hib.sent.filter((f) => f.id === args.id && f.at >= args.since), { id, since });
  const postsFor = (route) => page.evaluate((r) => window.__hib.posts.filter((p) => p.route === r), route);
  const focusEdit = async (id) => {
    await page.$eval(`${windowSel(id)} .terminal-body`, (el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await page.evaluate(async () => (await import("/js/window.js")).setVimMode("edit"));
    await waitFor(() => page.evaluate((sel) => Boolean(document.activeElement?.closest?.(sel)), `${windowSel(id)} .terminal-body`), 3000);
  };

  // --- the banner ---------------------------------------------------------------
  const shown = await waitFor(async () => (await bannerOf(T_ENTER)).shown, 6000);
  let banner = await bannerOf(T_ENTER);
  check("banner: a terminal hibernated by hand shows 'Hibernated — i then Enter, or [Restore]' outside edit mode",
    shown && banner.text === "Hibernated — i then Enter, or" && banner.restore && !banner.error, JSON.stringify(banner));
  await shoot("banner", windowSel(T_ENTER));
  check("banner: its title says ' - hibernated'", / - hibernated$/.test(banner.title), banner.title);
  check("banner: an awake terminal shows none", !(await bannerOf(T_RESTORE)).shown);
  check("banner: the history stays under it (before-42)", /before-42/.test(await bufferText(T_ENTER)));
  // An idle hibernation's label, from a summary frame (the view applies it synchronously).
  const idleText = await page.evaluate(async (id) => {
    const raw = ((await (await fetch("/api/terminals")).json()).terminals || []).find((t) => t.id === id);
    const idleSince = new Date(Date.now() - (3 * 60 + 5) * 60000).toISOString();
    const view = window.__terminalViews.get(id);
    const frame = (terminal) => view.socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "terminal", terminal }) }));
    frame({ ...raw, hibernated: { ...raw.hibernated, by: "idle", idleSince } });
    const text = view.wrapper.querySelector(".terminal-hibernated-lead").textContent;
    frame(raw);
    return text;
  }, T_ENTER);
  check("banner: an idle hibernation reads 'Hibernated (idle 3h) —'", idleText === "Hibernated (idle 3h) —", idleText);

  // --- keys go nowhere; Enter is consumed and wakes --------------------------------
  await focusEdit(T_ENTER);
  const editText = (await bannerOf(T_ENTER)).text;
  check("banner: in edit mode it reads 'Hibernated — Enter or [Restore]'", editText === "Hibernated — Enter or", editText);
  const typedAt = await page.evaluate(() => Date.now());
  await page.keyboard.type("ls");
  await sleep(300);
  const typed = (await sentFor(T_ENTER, typedAt)).filter((f) => f.type === "input" || f.type === "key");
  check("keys typed into a hibernated terminal (edit mode) send no input frame", typed.length === 0, JSON.stringify(typed));
  const socketBefore = await page.evaluate((id) => {
    window.__hib.socket = window.__terminalViews.get(id).socket;
    return window.__hib.socket.readyState;
  }, T_ENTER);
  const enterAt = await page.evaluate(() => Date.now());
  await page.keyboard.press("Enter");
  const woke = await waitFor(async () => !(await bannerOf(T_ENTER)).shown, 8000);
  const wakePosts = await postsFor("wake");
  const enterFrames = (await sentFor(T_ENTER, enterAt)).filter((f) => f.type === "input" || f.type === "key");
  check("Enter: exactly one JSON POST /wake with {} (200)",
    wakePosts.length === 1 && wakePosts[0].id === T_ENTER && wakePosts[0].method === "POST" && /application\/json/i.test(wakePosts[0].type) &&
      wakePosts[0].body === "{}" && wakePosts[0].status === 200, JSON.stringify(wakePosts));
  check("Enter is consumed: no input or key frame left the page for it", enterFrames.length === 0, JSON.stringify(enterFrames));
  banner = await bannerOf(T_ENTER);
  check("Enter: the banner and the title suffix go", woke && !/hibernated/.test(banner.title), JSON.stringify(banner));
  const awake = await summaryOf(T_ENTER);
  check("Enter: the server's summary has no hibernated field", Boolean(awake) && !awake.hibernated, JSON.stringify(awake?.hibernated));
  await sleep(1200); // the fresh shell's prompt
  await page.keyboard.type("echo woke-$((6*7))");
  await page.keyboard.press("Enter");
  const echoed = await waitFor(async () => /woke-42/.test(await bufferText(T_ENTER)), 8000);
  const sameSocket = await page.evaluate((id) => window.__terminalViews.get(id).socket === window.__hib.socket, T_ENTER);
  const afterText = await bufferText(T_ENTER);
  check("after the wake the same socket streams the fresh shell: typed input runs (woke-42) under the kept history",
    socketBefore === 1 && echoed && sameSocket && afterText.indexOf("before-42") >= 0 && afterText.indexOf("before-42") < afterText.lastIndexOf("woke-42"),
    JSON.stringify({ echoed, sameSocket, tail: afterText.slice(-300) }));

  // --- Restore: hibernated while viewed, then a mouse click --------------------------
  await page.evaluate(async () => (await import("/js/window.js")).setVimMode("normal"));
  const live = await hibernate(T_RESTORE);
  const liveBanner = await waitFor(async () => (await bannerOf(T_RESTORE)).shown, 8000);
  check("Restore: a terminal hibernated while viewed (another tab) shows the banner live",
    live.status === 200 && liveBanner && (await bannerOf(T_RESTORE)).text === "Hibernated — i then Enter, or", JSON.stringify({ live: live.status, banner: await bannerOf(T_RESTORE) }));
  // A refused wake: the server's sentence, then an old server's 404.
  await page.evaluate(() => {
    window.__hib.override = { route: "wake", status: 409, payload: { ok: false, code: "exited", error: "This terminal's shell has exited." } };
  });
  await page.click(restoreSel(T_RESTORE));
  const refused = await waitFor(async () => (await bannerOf(T_RESTORE)).error, 4000);
  banner = await bannerOf(T_RESTORE);
  await shoot("refused", windowSel(T_RESTORE));
  check("a refused wake (409) shows the server's sentence; the banner and Restore stay",
    refused === "Couldn't wake it. This terminal's shell has exited." && banner.shown && banner.restore, JSON.stringify(banner));
  await page.evaluate(() => {
    window.__hib.override = { route: "wake", status: 404, html: true };
  });
  await page.click(restoreSel(T_RESTORE));
  const old = await waitFor(async () => /restart it to update/.test((await bannerOf(T_RESTORE)).error), 4000);
  check("a 404 without JSON (an older server) says to restart it to update", Boolean(old), JSON.stringify(await bannerOf(T_RESTORE)));
  check("the refused wakes left it hibernated on the server", Boolean((await summaryOf(T_RESTORE))?.hibernated));

  // Explicit only: normal-mode Enter (pop-out and back) and a workspace round trip post no /wake.
  const wakesBefore = (await postsFor("wake")).length;
  await page.$eval(`${windowSel(T_RESTORE)} .terminal-body`, (el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
  await page.evaluate(async () => (await import("/js/window.js")).setVimMode("normal"));
  await page.keyboard.press("Enter");
  await sleep(300);
  await page.keyboard.press("Enter");
  await sleep(300);
  await openWorkspace(harbor.id);
  const harborShown = await waitFor(async () => (await activeKey()) === harbor.id && (await bannerOf(T_AWAY)).shown, 8000);
  await sleep(1200);
  await openWorkspace(atlas.id);
  const backShown = await waitFor(async () => (await activeKey()) === atlas.id && (await bannerOf(T_RESTORE)).shown, 8000);
  await sleep(1200);
  const [away, restoreRow] = [await summaryOf(T_AWAY), await summaryOf(T_RESTORE)];
  check("waking is explicit: normal-mode Enter and a round trip through Harbor post no /wake; both stay hibernated with their banners",
    harborShown && backShown && (await postsFor("wake")).length === wakesBefore && Boolean(away?.hibernated) && Boolean(restoreRow?.hibernated),
    JSON.stringify({ harborShown, backShown, wakes: (await postsFor("wake")).length - wakesBefore, away: away?.hibernated, restore: restoreRow?.hibernated }));

  const beforeRestore = (await postsFor("wake")).length;
  await page.click(restoreSel(T_RESTORE));
  const restored = await waitFor(async () => !(await bannerOf(T_RESTORE)).shown, 8000);
  const restorePosts = (await postsFor("wake")).slice(beforeRestore);
  const activeAfter = await page.evaluate(async () => {
    const { layoutSlice } = await import("/js/core/state.js");
    return { window: layoutSlice.get().activeWindow, focusClass: document.activeElement?.className || "" };
  });
  check("Restore: one click POSTs /wake once (200), the banner goes and that window is active",
    restored && restorePosts.length === 1 && restorePosts[0].status === 200 && activeAfter.window?.terminalId === T_RESTORE &&
      !/terminal-hibernated-restore/.test(activeAfter.focusClass),
    JSON.stringify({ restored, restorePosts, activeAfter }));
  check("Restore: the server's summary has no hibernated field", !(await summaryOf(T_RESTORE))?.hibernated);

  // --- Settings › Resources: Hibernate -----------------------------------------------
  await page.click("#settingsToggle");
  const rows = await waitFor(() => page.evaluate((sels) => sels.every((sel) => document.querySelector(sel)), [rowSel(T_ENTER), rowSel(T_BUSY), rowSel(T_AWAY)]), 10000);
  const hibButton = (id) => page.evaluate((sel) => Boolean(document.querySelector(`${sel} [data-act="res-hibernate"]`)), rowSel(id));
  // Query and click in one page task: the page re-renders Resources after each
  // read, so a handle taken a moment earlier can be detached.
  const clickRow = (id, act) =>
    waitFor(() => page.evaluate((sel) => {
      const button = document.querySelector(sel);
      if (!button) return false;
      button.click();
      return true;
    }, `${rowSel(id)} [data-act="${act}"]`), 4000);
  const enterOffered = await waitFor(() => hibButton(T_ENTER), 6000);
  const awayRow = await page.evaluate((sel) => ({
    tag: Boolean(document.querySelector(`${sel} [data-hibernated]`)),
    hibernate: Boolean(document.querySelector(`${sel} [data-act="res-hibernate"]`)),
  }), rowSel(T_AWAY));
  check("resources: a hibernated row is tagged and offers no Hibernate; a live shell offers it",
    rows && enterOffered && awayRow.tag && !awayRow.hibernate, JSON.stringify({ rows, enterOffered, awayRow }));
  const hibernatesBefore = (await postsFor("hibernate")).length;
  await clickRow(T_ENTER, "res-hibernate");
  const asking = await waitFor(() => page.evaluate((sel) => Boolean(document.querySelector(`${sel} [data-act="res-hibernate-confirm"]`)), rowSel(T_ENTER)), 4000);
  await sleep(300);
  const askUi = await page.evaluate((sel) => ({
    text: document.querySelector(sel)?.textContent.replace(/\s+/g, " ").trim() || "",
    focus: document.activeElement?.dataset?.focusId || "",
  }), rowSel(T_ENTER));
  await shoot("resources-confirm", rowSel(T_ENTER));
  check("Hibernate asks in its row (Hibernate terminal? / Cancel, Cancel focused) and sends nothing",
    asking && askUi.text.includes("Hibernate terminal?") && askUi.text.includes("Cancel") && askUi.focus === `res-hibernate-cancel:${T_ENTER}` &&
      (await postsFor("hibernate")).length === hibernatesBefore, JSON.stringify(askUi));
  await clickRow(T_ENTER, "res-hibernate-cancel");
  const backedOut = await waitFor(() => hibButton(T_ENTER), 4000);
  check("Cancel backs out: Hibernate again, nothing sent, still awake",
    backedOut && (await postsFor("hibernate")).length === hibernatesBefore && !(await summaryOf(T_ENTER))?.hibernated);
  await clickRow(T_ENTER, "res-hibernate");
  await waitFor(() => page.evaluate((sel) => Boolean(document.querySelector(`${sel} [data-act="res-hibernate-confirm"]`)), rowSel(T_ENTER)), 4000);
  await clickRow(T_ENTER, "res-hibernate-confirm");
  const tagged = await waitFor(() => page.evaluate((sel) => Boolean(document.querySelector(`${sel} [data-hibernated]`)), rowSel(T_ENTER)), 8000);
  const hibPosts = (await postsFor("hibernate")).slice(hibernatesBefore);
  const entry = registryEntry(T_ENTER);
  check("the confirm POSTs JSON {} once (200); the row says hibernated and the registry records by user",
    tagged && hibPosts.length === 1 && hibPosts[0].status === 200 && /application\/json/i.test(hibPosts[0].type) && hibPosts[0].body === "{}" &&
      Boolean(entry?.hibernatedAt) && entry?.hibernation?.by === "user",
    JSON.stringify({ tagged, hibPosts, hibernatedAt: entry?.hibernatedAt, by: entry?.hibernation?.by }));
  // A job: 409 busy, the sentence in the row, the sleep lives.
  const busyOffered = await waitFor(() => hibButton(T_BUSY), 4000);
  await clickRow(T_BUSY, "res-hibernate");
  await waitFor(() => page.evaluate((sel) => Boolean(document.querySelector(`${sel} [data-act="res-hibernate-confirm"]`)), rowSel(T_BUSY)), 4000);
  await clickRow(T_BUSY, "res-hibernate-confirm");
  const busyError = await waitFor(() => page.evaluate((sel) => document.querySelector(`${sel} .settings-error`)?.textContent || "", rowSel(T_BUSY)), 8000);
  const busyPosts = (await postsFor("hibernate")).filter((p) => p.id === T_BUSY);
  await shoot("resources", '#settingsPageBody [data-section="resources"] table');
  const stillAsking = await page.evaluate((sel) => Boolean(document.querySelector(`${sel} [data-act="res-hibernate-confirm"]`)), rowSel(T_BUSY));
  check("a `sleep 600` terminal: the confirm answers 409 busy and the row shows the sentence naming the job (the confirm stays)",
    busyOffered && busyPosts.length === 1 && busyPosts[0].status === 409 && /sleep 600/.test(busyError) && stillAsking,
    JSON.stringify({ busyOffered, busyPosts, busyError }));
  check("…the sleep lives and the terminal is not hibernated",
    sleepsBefore.length > 0 && sleepsBefore.some((pid) => sleepPid().includes(pid)) && !(await summaryOf(T_BUSY))?.hibernated,
    JSON.stringify({ sleepsBefore, now: sleepPid() }));

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, `${error.message}\n${(error.stack || "").split("\n").slice(1, 4).join("\n")}\n${harness?.logs().slice(-800) || ""}`);
} finally {
  for (const viewer of viewers) viewer.close();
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

finish("probe-hibernate-browser");
