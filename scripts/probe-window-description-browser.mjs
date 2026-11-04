#!/usr/bin/env node
// Headless probe for the terminal window hover card (the window-descriptions
// plugin's client/window-description.js + shared/window-description-model.js).
// It boots an isolated server with the plugin ON but no describer (its
// codex seam is /dev/null) and injects terminal summaries through the FE seams
// (the probe-mode window.__terminalInventoryTransform over every inventory the
// page applies, pushed or polled, + a dispatched `terminal` frame, as
// probe-fe-smoke does; a patched /api/terminals keeps an older server's poll
// injected too), so no model is ever called. It asserts:
//   - the plugin's summary key (null for a shell), and the plugins:ready
//     retrofit (a window whose view lost its button gets one, wired);
//   - no `windowDescription` key (an old server) => a hidden button, no card
//     (the plugin off, where the client never loads: probe-fe-smoke E1c);
//   - the key => the button, after the agent-session chip, with no title;
//   - header hover opens only after the ~450ms intent delay, button hover after
//     ~120ms, and both close after the ~160ms grace; other header controls never
//     open it or light the button; click pins/unpins; a pinned card closes on an outside press;
//     keyboard focus opens it and Escape on the button closes it;
//   - hover and clicks never move focus off the xterm;
//   - every state's text (ready/updating/working/failed/new/shell/ended, the
//     exit frame), review:true => nothing; an open card's elapsed text follows
//     the clock on its own tick, with no summary change (the page's Date.now
//     moved on);
//   - the history: an "Earlier" list under the description (ready, and dimmed
//     with it while updating), smaller and quieter, the card still unscrolled;
//   - the card stays in the viewport, flips above a low header, and is placed
//     right under a non-1 UI scale (CSS zoom on <html>);
//   - the describe and close buttons fit a 1100px header, chip first;
//   - the title headline ("CUSTOM | headline"): a sibling of the title in the
//     lighter face, the model's headline else the agent's own session name,
//     none for a shell/old server/review, hover opens the card, a rename hides
//     it and never saves it, an update never moves focus, dimmed after exit;
//   - opening the card asks the server at most once per activity state, never
//     while updating, for a shell or an ended session.
// Screenshots of the ready/updating/failed/shell cards (and ready/updating
// with an Earlier list) go to --shots <dir> (default: none). Exit 0 = pass.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, freePort, launchBrowser, spawnProbeServer, tmpDir, waitForProbeServer } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const shotsArg = process.argv.indexOf("--shots");
const SHOTS = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1] || "") : null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MIN = 60e3;
const HOUR = 3600e3;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await sleep(150);
  }
  throw new Error(`no answer from ${url}`);
}

const baseDir = tmpDir("wdesc", { reap: true });
for (const dir of ["reports", "state", "workspaces", "app"]) fs.mkdirSync(path.join(baseDir, dir), { recursive: true });
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const env = {
  ...process.env,
  PORT: String(port),
  REPORT_VIEWER_STATE_DIR: path.join(baseDir, "state"),
  REPORT_VIEWER_WORKSPACES_DIR: path.join(baseDir, "workspaces"),
  REPORT_VIEWER_WORKTREES_ROOT: path.join(baseDir, "state", "worktrees"),
  REPORT_VIEWER_FILE_ROOTS: `${baseDir}:${os.tmpdir()}:${os.homedir()}`,
  REPORTS_DIR: path.join(baseDir, "reports"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(baseDir, "app"),
  SLACK_APP_TOKEN: "",
  SLACK_RELAY_URL: "",
  SLACK_RELAY_TOKEN: "",
  SLACK_API_TOKEN: "",
  SLACK_API_KEY: "",
  LINEAR_API_KEY: "",
  LINEAR_API_TOKEN: "",
  REPORT_VIEWER_WHATSAPP: "",
  REPORT_VIEWER_CURSOR_PLUGIN: "",
  REPORT_VIEWER_NOTIF_OS: "0",
  // The plugin is on (its client provides the button and card), but the
  // server never describes anything here: /dev/null is no codex binary (the
  // isolated-instance guard needs the seam set), and every summary is injected.
  REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1",
  REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: "/dev/null",
  REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
};
const server = spawnProbeServer({ dir: baseDir, cwd: ROOT, env });
let serverLog = "";
server.stdout.on("data", (data) => (serverLog += data));
server.stderr.on("data", (data) => (serverLog += data));

const READY = {
  status: "ready",
  headline: "Fixing managed Claude login errors",
  description:
    "You hit a “default Claude account changed” error after adding a Claude account. Codex made managed logins independent of the default account and stopped the Keychain password prompts.",
  provider: "codex",
  generatedAt: ago(2 * MIN),
  error: null,
};
const CLAUDE = { provider: "claude", sessionId: "7f3c2d1e-0000-4000-8000-00000000c1a0", foregroundActive: true };
const CURSOR = { provider: "cursor", sessionId: "0c0c0c0c-0000-4000-8000-00000000c0c0", foregroundActive: true };
const cursorFinished = (since) => ({ state: "finished", kind: "cursor", command: "cursor-agent", updatedAt: ago(since), pulseUntil: null });
const waiting = (since) => ({ state: "waiting", kind: "claude", command: "claude", updatedAt: ago(since), pulseUntil: null });

let browser = null;
let page = null;

const windowSel = (id) => `.terminal-window[data-terminal-id="${id}"]`;

async function rectOf(selector) {
  return page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
  }, selector);
}

async function moveTo(selector, fx = 0.5, fy = 0.5) {
  const r = await rectOf(selector);
  if (!r) throw new Error(`nothing at ${selector}`);
  const point = { x: r.left + r.width * fx, y: r.top + r.height * fy };
  await page.mouse.move(point.x, point.y);
  return point;
}

async function card() {
  return page.evaluate(() => {
    const el = document.getElementById("window-description-card");
    if (!el) return { exists: false, visible: false };
    const r = el.getBoundingClientRect();
    const text = (s) => el.querySelector(s)?.textContent ?? null;
    return {
      exists: true,
      visible: !el.hidden && r.width > 0 && r.height > 0,
      role: el.getAttribute("role"),
      state: el.dataset.state || null,
      label: text(".wdc-label"),
      tone: el.querySelector(".wdc-dot")?.dataset.tone || null,
      provider: text(".wdc-provider"),
      headline: text(".wdc-headline"),
      headlineMuted: Boolean(el.querySelector(".wdc-headline.is-muted")),
      text: text(".wdc-text"),
      note: text(".wdc-note"),
      noteTone: el.querySelector(".wdc-note")?.dataset.tone || null,
      spinner: Boolean(el.querySelector(".wdc-spin")),
      foot: text(".wdc-foot"),
      footMono: Boolean(el.querySelector(".wdc-foot.is-mono")),
      dim: Boolean(el.querySelector(".wdc-body.is-dim")),
      earlierLabel: text(".wdc-earlier-label"),
      earlier: [...el.querySelectorAll(".wdc-earlier-item")].map((item) => item.textContent),
      earlierAfterText: Boolean(el.querySelector(".wdc-body > .wdc-text + .wdc-earlier")),
      earlierDim: Boolean(el.querySelector(".wdc-body.is-dim > .wdc-earlier")),
      earlierFont: el.querySelector(".wdc-earlier-item") ? Number.parseFloat(getComputedStyle(el.querySelector(".wdc-earlier-item")).fontSize) : null,
      earlierColor: el.querySelector(".wdc-earlier-item") ? getComputedStyle(el.querySelector(".wdc-earlier-item")).color : null,
      textFont: el.querySelector(".wdc-text") ? Number.parseFloat(getComputedStyle(el.querySelector(".wdc-text")).fontSize) : null,
      textColor: el.querySelector(".wdc-text") ? getComputedStyle(el.querySelector(".wdc-text")).color : null,
      scrolls: el.scrollHeight > el.clientHeight + 1,
      above: el.classList.contains("is-above"),
      rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      zoom: Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1,
    };
  });
}

async function waitCard(visible, state = null, timeout = 3000) {
  await page.waitForFunction(
    (wantVisible, wantState) => {
      const el = document.getElementById("window-description-card");
      const shown = Boolean(el && !el.hidden && el.getBoundingClientRect().width > 0);
      if (!wantVisible) return !shown;
      return shown && (!wantState || el.dataset.state === wantState);
    },
    { timeout, polling: 16 },
    visible,
    state,
  );
  // A content refresh re-places the card on the next frame; measure after it.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function button(id) {
  return page.evaluate((s) => {
    const wrapper = document.querySelector(s);
    const b = wrapper?.querySelector(".window-describe");
    const controls = wrapper?.querySelector(".terminal-controls");
    if (!b) return { exists: false };
    const r = b.getBoundingClientRect();
    return {
      exists: true,
      hidden: b.hidden || r.width === 0,
      type: b.type,
      ariaLabel: b.getAttribute("aria-label"),
      ariaExpanded: b.getAttribute("aria-expanded"),
      describedBy: b.getAttribute("aria-describedby"),
      title: b.getAttribute("title"),
      index: [...controls.children].indexOf(b),
      chipFirst: controls.firstElementChild?.classList.contains("terminal-agent-session") === true,
      svg: Boolean(b.querySelector("svg")),
    };
  }, windowSel(id));
}

// Whether the describe button wears its lit colour (border = --blue).
async function describeLit(id) {
  return page.evaluate((s) => {
    const b = document.querySelector(s)?.querySelector(".window-describe");
    if (!b) return null;
    const swatch = document.createElement("span");
    swatch.style.color = "var(--blue)";
    document.body.append(swatch);
    const blue = getComputedStyle(swatch).color;
    swatch.remove();
    return getComputedStyle(b).borderTopColor === blue;
  }, windowSel(id));
}

// Inject a summary for `id`: every later inventory carries it too (the seam's
// transform; on an older server the patched fetch), and a `terminal` frame
// applies it now. `__omit` drops keys.
async function inject(id, overlay) {
  await page.evaluate(
    async ({ id: terminalId, overlay: fields }) => {
      if (fields) window.__wdInject.set(terminalId, fields);
      else window.__wdInject.delete(terminalId);
      const raw = await window.__wdRawRow(terminalId);
      const view = window.__terminalViews.get(terminalId);
      view.socket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type: "terminal", terminal: window.__wdApply(raw, fields) }) }),
      );
    },
    { id, overlay },
  );
}

async function focusXterm(id) {
  await page.evaluate((s) => document.querySelector(s)?.click(), windowSel(id));
  await sleep(150);
  await page.keyboard.press("i");
  await page.waitForFunction(
    (s) => document.activeElement?.classList?.contains("xterm-helper-textarea") && document.querySelector(s)?.contains(document.activeElement),
    { timeout: 4000 },
    windowSel(id),
  );
  await page.evaluate(() => {
    window.__wdFocus = document.activeElement;
  });
}

const focusKept = () => page.evaluate(() => document.activeElement === window.__wdFocus);

async function shoot(name, id) {
  if (!SHOTS) return;
  const c = await card();
  const header = await rectOf(`${windowSel(id)} .terminal-window-header`);
  if (!c.visible || !header) return;
  const left = Math.max(0, Math.min(c.rect.left, header.left) - 16);
  const top = Math.max(0, Math.min(c.rect.top, header.top) - 16);
  const right = Math.min(c.viewport.width, Math.max(c.rect.right, Math.min(header.right, c.rect.right + 240)) + 16);
  const bottom = Math.min(c.viewport.height, Math.max(c.rect.bottom, header.bottom) + 16);
  await page.screenshot({ path: path.join(SHOTS, `window-description-${name}.png`), clip: { x: left, y: top, width: right - left, height: bottom - top } });
}

const inViewport = (c) =>
  c.rect.left >= 0 && c.rect.top >= 0 && c.rect.right <= c.viewport.width + 0.5 && c.rect.bottom <= c.viewport.height + 0.5;

async function addTerminal(count) {
  await page.click("#addTerminalButton");
  await page.waitForFunction((n) => document.querySelectorAll(".terminal-window[data-terminal-id]").length >= n, { timeout: 8000 }, count);
  await page.waitForFunction(
    (n) => [...window.__terminalViews.values()].filter((v) => v.socket?.readyState === WebSocket.OPEN && v.session?.id).length >= n,
    { timeout: 8000 },
    count,
  );
  const ids = await page.$$eval(".terminal-window[data-terminal-id]", (els) => els.map((el) => el.dataset.terminalId));
  return ids;
}

try {
  await waitForProbeServer(server);
  await waitForHttp(`${url}/api/config`, 15000);
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  // launchBrowser puts the profile under baseDir: Chrome's argv names the dir, so
  // the orphan guard and pkill -f <baseDir> end it if this probe dies mid-run.
  browser = await launchBrowser({
    dir: baseDir,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.setViewport({ width: 1440, height: 900 });
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  // plugins.ready is a promise: it settles once every client has activated.
  await page.waitForFunction("Boolean(window.__plugins)", { timeout: 15000 });
  await page.evaluate(() => window.__plugins.ready());
  await page.evaluate(async () => window.__workspaces.create({ name: "WD" }));
  await sleep(600);
  let ids = await addTerminal(1);
  const T = ids[0];

  // The seams: every inventory keeps an injected summary, and timing marks
  // for the intent delays (pointerover vs the card's hidden flips, in page time).
  await page.evaluate(() => {
    const realFetch = window.fetch.bind(window);
    window.__wdInject = new Map();
    window.__wdApply = (row, fields) => {
      if (!row || !fields) return row;
      const merged = { ...row, ...fields };
      for (const key of fields.__omit || []) delete merged[key];
      delete merged.__omit;
      return merged;
    };
    // Idempotent (an injected row maps to itself), as the seam requires.
    window.__terminalInventoryTransform = (terminals) =>
      terminals.map((t) => window.__wdApply(t, window.__wdInject.get(t?.id)));
    window.__wdRawRow = async (id) => {
      const payload = await (await realFetch("/api/terminals")).json();
      return (payload.terminals || []).find((t) => t.id === id) || null;
    };
    window.__wdAsks = [];
    window.fetch = async (input, init) => {
      const target = new URL(typeof input === "string" ? input : input.url || String(input), location.href);
      const method = String(init?.method || "GET").toUpperCase();
      if (method === "POST" && /\/describe$/.test(target.pathname)) {
        window.__wdAsks.push({
          path: target.pathname, type: init?.headers?.["content-type"] || null, body: init?.body ?? null,
          state: document.getElementById("window-description-card")?.dataset.state || null,
        });
      }
      const response = await realFetch(input, init);
      if (target.pathname !== "/api/terminals" || method !== "GET" || !window.__wdInject.size) return response;
      const payload = await response.clone().json().catch(() => null);
      if (!Array.isArray(payload?.terminals)) return response;
      payload.terminals = payload.terminals.map((t) => window.__wdApply(t, window.__wdInject.get(t.id)));
      return new Response(JSON.stringify(payload), { status: response.status, headers: response.headers });
    };
    // The page clock (an open card's elapsed text reads Date.now) and a count
    // of the inventories it applies (each re-renders an open card).
    const realNow = Date.now.bind(Date);
    window.__wdClockOffset = 0;
    Date.now = () => realNow() + window.__wdClockOffset;
    window.__wdInventories = 0;
    window.addEventListener("terminals:inventory", () => {
      window.__wdInventories += 1;
    });
    window.__wdTimes = { over: 0, shown: 0, hidden: 0 };
    document.addEventListener("pointerover", () => {
      window.__wdTimes.over = performance.now();
    }, true);
    let wasShown = false;
    new MutationObserver(() => {
      const el = document.getElementById("window-description-card");
      const shown = Boolean(el && !el.hidden);
      if (shown !== wasShown) window.__wdTimes[shown ? "shown" : "hidden"] = performance.now();
      wasShown = shown;
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden"] });
  });
  const times = () => page.evaluate(() => ({ ...window.__wdTimes }));

  const header = `${windowSel(T)} .terminal-window-header`;
  const titleSel = `${windowSel(T)} .terminal-title`;
  const bodySel = `${windowSel(T)} .terminal-body`;
  const describeSel = `${windowSel(T)} .window-describe`;
  const titleBefore = await page.$eval(titleSel, (el) => ({ text: el.textContent, title: el.getAttribute("title") }));
  await focusXterm(T);

  // --- the plugin: active, and its summary key -------------------------------
  const plugin = await page.evaluate(async () => {
    const ready = await window.__plugins.ready();
    return (ready.plugins || []).find((p) => p.id === "window-descriptions")?.state || null;
  });
  check("the window-descriptions plugin is active on this page", plugin === "active", String(plugin));
  const raw = await page.evaluate((id) => window.__wdRawRow(id), T);
  check("server summary carries windowDescription: null (the plugin is on; a shell is no agent's)",
    raw && Object.hasOwn(raw, "windowDescription") && raw.windowDescription === null, JSON.stringify(raw?.windowDescription));
  // --- old server: no key => a hidden button, no card ------------------------
  await inject(T, { __omit: ["windowDescription"] });
  const noKey = await button(T);
  check("no key: the describe button exists but is hidden", noKey.exists && noKey.hidden, JSON.stringify(noKey));
  await moveTo(titleSel);
  await sleep(800);
  check("no key: header hover opens no card", !(await card()).visible);
  await moveTo(bodySel);
  check("the title has no native tooltip (the card replaces it)", titleBefore.title === null, String(titleBefore.title));
  // Detector self-test: the "not visible" checks above must be able to fail.
  const detector = await page.evaluate(() => {
    const el = document.getElementById("window-description-card") || document.body.appendChild(Object.assign(document.createElement("div"), { id: "window-description-card" }));
    const was = el.hidden;
    el.hidden = false;
    el.style.minWidth = "10px";
    el.style.minHeight = "10px";
    const r = el.getBoundingClientRect();
    const seen = !el.hidden && r.width > 0 && r.height > 0;
    el.hidden = was;
    el.style.minWidth = "";
    el.style.minHeight = "";
    if (!el.className) el.remove();
    return seen;
  });
  check("self-test: a forced-visible card is detected (the hidden checks are not vacuous)", detector);

  // --- the key: the button appears -------------------------------------------
  await inject(T, { windowDescription: READY, activity: waiting(1.7 * HOUR), agentRecovery: CLAUDE });
  await page.waitForFunction((s) => document.querySelector(s) && !document.querySelector(s).hidden, { timeout: 3000 }, describeSel);
  const shown = await button(T);
  check("key present: the describe button shows",
    shown.exists && !shown.hidden && shown.type === "button" && shown.svg, JSON.stringify(shown));
  check("button: aria-label 'Describe this window', aria-expanded=false, no title",
    shown.ariaLabel === "Describe this window" && shown.ariaExpanded === "false" && shown.title === null, JSON.stringify(shown));
  check("button order: the agent-session chip stays first, the describe button second", shown.chipFirst && shown.index === 1, JSON.stringify(shown));
  check("injection did not change the title text", (await page.$eval(titleSel, (el) => el.textContent)) === titleBefore.text);

  // --- header hover: intent delay, then the card; leave: grace, then hidden -
  await moveTo(bodySel);
  await sleep(700);
  const hoverPoint = await moveTo(titleSel, 0.3);
  await sleep(250);
  const early = await card();
  check("header hover: no card before the intent delay (250ms)", !early.visible, JSON.stringify(early.visible));
  check("header hover lights the describe button", (await describeLit(T)) === true);
  await waitCard(true, "ready");
  let t = await times();
  check("header hover: card opens ~450ms after the pointer arrives", t.shown - t.over >= 430 && t.shown - t.over < 1500, `${Math.round(t.shown - t.over)}ms`);
  let c = await card();
  const headerRect = await rectOf(header);
  check("ready card: SHORT content (status line + headline + description only)",
    c.label === "Needs you · 1.7h" && c.tone === "waiting" && c.provider === "Claude" && c.headline === READY.headline &&
      c.text === READY.description && c.note === null && c.foot === null && c.role === "tooltip" &&
      c.earlierLabel === null && c.earlier.length === 0, JSON.stringify(c));
  check("header card sits 6px below the header, left edge 52px left of the pointer, inside the viewport",
    Math.abs(c.rect.top - headerRect.bottom - 6) <= 1 && Math.abs(c.rect.left - Math.max(8, hoverPoint.x - 52)) <= 1 && inViewport(c) && !c.above,
    JSON.stringify({ card: c.rect, header: headerRect, hoverPoint }));
  check("hover kept focus on the xterm", await focusKept());
  check("open card: the button is described by it", (await button(T)).describedBy === "window-description-card");
  // The 6px gap between header and card: the ::before bridge must be
  // hit-testable (an overflow:hidden card clips it), so resting there holds it.
  const gapPoint = { x: c.rect.left + 60, y: c.rect.top - 3 };
  check("gap: the bridge (card ::before) is what the pointer hits between header and card",
    await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id === "window-description-card", gapPoint));
  await page.mouse.move(gapPoint.x, gapPoint.y);
  await sleep(400);
  check("gap: resting 400ms in the gap keeps the card open (longer than the 160ms grace)", (await card()).visible);
  await moveTo(bodySel);
  await waitCard(false);
  t = await times();
  check("leave: the card closes after the ~160ms grace", t.hidden - t.over >= 140 && t.hidden - t.over < 1500, `${Math.round(t.hidden - t.over)}ms`);
  check("closed card: aria-describedby removed", (await button(T)).describedBy === null);

  // --- the other header controls never open it ------------------------------
  await sleep(700);
  await moveTo(`${windowSel(T)} .terminal-close`);
  await sleep(800);
  check("hovering the close button opens no card", !(await card()).visible);
  check("hovering the close button leaves the describe button unlit", (await describeLit(T)) === false);
  await moveTo(`${windowSel(T)} .terminal-agent-session-id`);
  await sleep(800);
  check("hovering the agent-session chip opens no card", !(await card()).visible);
  check("hovering the agent-session chip leaves the describe button unlit", (await describeLit(T)) === false);
  await moveTo(bodySel);
  await sleep(700);

  // --- button hover: the short delay, right-aligned to the button ----------
  await moveTo(describeSel);
  await waitCard(true, "ready");
  t = await times();
  check("button hover: card opens ~120ms after the pointer arrives", t.shown - t.over >= 100 && t.shown - t.over < 430, `${Math.round(t.shown - t.over)}ms`);
  c = await card();
  let b = await rectOf(describeSel);
  check("button card: right edge aligned with the button, just below it",
    Math.abs(c.rect.right - b.right) <= 2 && c.rect.top >= b.bottom && c.rect.top - b.bottom <= 12 && inViewport(c), JSON.stringify({ card: c.rect, button: b }));
  await moveTo(bodySel);
  await waitCard(false);
  await sleep(700);

  // --- click pins, click again unpins; a pinned card ignores leave ---------
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true);
  check("click pins the card (aria-expanded=true)", (await button(T)).ariaExpanded === "true");
  check("clicking the describe button kept focus on the xterm", await focusKept());
  await moveTo(bodySel);
  await sleep(600);
  check("a pinned card stays after the pointer leaves", (await card()).visible);
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);
  check("a second click unpins and closes it", (await button(T)).ariaExpanded === "false");
  check("unpinning kept focus on the xterm", await focusKept());
  // An explicit dismissal never arms the instant (warm, 0ms) reopen: moving
  // straight onto the title right after the click-to-close still waits out
  // the 450ms header intent.
  await moveTo(titleSel, 0.3);
  await sleep(150);
  check("after a click-to-close, the header does not reopen the card at once", !(await card()).visible);
  await moveTo(bodySel);
  await sleep(600);
  await moveTo(describeSel);
  await waitCard(true);
  // A press on the card itself never takes focus either.
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true);
  const cardRect = (await card()).rect;
  await page.mouse.move(cardRect.left + 40, cardRect.top + 30);
  await page.mouse.down();
  await page.mouse.up();
  await sleep(200);
  check("pressing inside a pinned card keeps it open and keeps xterm focus", (await card()).visible && (await focusKept()));
  // Outside press (into the terminal body) closes a pinned card.
  await moveTo(bodySel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);
  check("a press outside closes a pinned card", (await button(T)).ariaExpanded === "false");
  await focusXterm(T);

  // --- keyboard: focus opens it, Escape on the button closes it ------------
  await sleep(700);
  await page.evaluate((s) => document.querySelector(s).focus(), describeSel);
  await waitCard(true);
  check("keyboard focus on the button opens the card", (await card()).visible);
  await page.keyboard.press("Escape");
  await waitCard(false);
  check("Escape on the focused button closes it (focus stays on the button)",
    await page.evaluate((s) => document.activeElement === document.querySelector(s), describeSel));
  await focusXterm(T);

  // --- every state, live-refreshed under a pinned card --------------------
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true, "ready");
  await moveTo(bodySel);
  await shoot("ready", T);

  // The history: an "Earlier" list under the description, oldest first.
  const HISTORY = [
    "Set up separate login profiles for each Claude account",
    "Fixed the Keychain password prompt on every account swap",
    "Moved the default-account check into the gateway",
    "Added a probe for the account-changed error path",
  ];
  await inject(T, { windowDescription: { ...READY, history: HISTORY }, activity: waiting(1.7 * HOUR), agentRecovery: CLAUDE });
  await page.waitForFunction(() => document.querySelectorAll("#window-description-card .wdc-earlier-item").length === 4, { timeout: 3000 });
  await waitCard(true, "ready");
  c = await card();
  check("ready + history: an 'Earlier' label and the items under the description, oldest first",
    c.earlierLabel === "Earlier" && JSON.stringify(c.earlier) === JSON.stringify(HISTORY) && c.earlierAfterText && !c.earlierDim, JSON.stringify(c));
  check("ready + history: smaller and quieter than the description",
    c.earlierFont < c.textFont && c.earlierColor !== c.textColor, JSON.stringify([c.earlierFont, c.textFont, c.earlierColor, c.textColor]));
  check("ready + history: four long items still fit the 360px card (no scrolling, in the viewport)",
    !c.scrolls && inViewport(c) && Math.abs(c.rect.width - 360) <= 1, JSON.stringify({ rect: c.rect, scrolls: c.scrolls }));
  await shoot("ready-earlier", T);
  await inject(T, { windowDescription: { ...READY, status: "updating", history: HISTORY }, activity: waiting(3 * MIN), agentRecovery: CLAUDE });
  await waitCard(true, "updating");
  c = await card();
  check("updating + history: the Earlier list stays, dimmed with the description",
    c.dim && c.earlierDim && JSON.stringify(c.earlier) === JSON.stringify(HISTORY) && c.note === "Updating the description…", JSON.stringify(c));
  await shoot("updating-earlier", T);

  await inject(T, { windowDescription: { ...READY, status: "updating" }, activity: waiting(3 * MIN), agentRecovery: CLAUDE });
  await waitCard(true, "updating");
  c = await card();
  check("updating: dimmed previous description + blue spinner note",
    c.dim && c.headline === READY.headline && c.note === "Updating the description…" && c.noteTone === "updating" && c.spinner, JSON.stringify(c));
  await shoot("updating", T);

  await inject(T, { windowDescription: { status: "updating", headline: null, description: null, provider: null, generatedAt: null, error: null }, activity: waiting(3 * MIN), agentRecovery: CLAUDE });
  await page.waitForFunction(() => document.querySelector("#window-description-card .wdc-headline")?.textContent === "Describing this session…", { timeout: 3000 });
  c = await card();
  check("updating with nothing yet: 'Describing this session…'", c.state === "updating" && c.headlineMuted && c.text === null, JSON.stringify(c));

  await inject(T, { windowDescription: READY, activity: { state: "running", kind: "claude", command: "claude", updatedAt: ago(4 * MIN), pulseUntil: null }, agentRecovery: CLAUDE });
  await waitCard(true, "working");
  c = await card();
  check("working: 'Working · 4m' + green spinner note",
    c.label === "Working · 4m" && c.tone === "running" && c.note === "Working on your next ask. This updates when the turn ends." &&
      c.noteTone === "running" && c.spinner && !c.dim && c.headline === READY.headline, JSON.stringify(c));
  // No summary changes now (nothing is pushed): the open card's elapsed text
  // must follow the clock on its own tick. 3 minutes on, "4m" reads "7m" by
  // the next one (<= 15 s).
  const tickFrom = await page.evaluate(() => window.__wdInventories);
  await page.evaluate((ms) => {
    window.__wdClockOffset += ms;
  }, 3 * MIN);
  const ticked = await page
    .waitForFunction(() => document.querySelector("#window-description-card .wdc-label")?.textContent === "Working · 7m", { timeout: 17000, polling: 250 })
    .then(() => true, () => false);
  const tickSeen = { label: (await card()).label, inventories: (await page.evaluate(() => window.__wdInventories)) - tickFrom };
  await page.evaluate(() => {
    window.__wdClockOffset = 0;
  });
  check("working: the open card's elapsed text follows the clock on its tick, with no inventory meanwhile ('4m' -> '7m')",
    ticked && tickSeen.inventories === 0, JSON.stringify(tickSeen));

  await inject(T, { windowDescription: { ...READY, status: "failed", error: "limits" }, activity: waiting(5 * MIN), agentRecovery: CLAUDE });
  await waitCard(true, "failed");
  c = await card();
  check("failed(limits): peach note with the reason, previous description kept",
    c.note === "Couldn't update this: your model allowance is used up for now. It tries again after the next turn." &&
      c.noteTone === "failed" && !c.spinner && c.headline === READY.headline && c.label === "Needs you · 5m", JSON.stringify(c));
  await shoot("failed", T);
  await inject(T, { windowDescription: { ...READY, status: "failed", error: "signin" }, activity: waiting(5 * MIN), agentRecovery: CLAUDE });
  await page.waitForFunction(() => /sign in \(ChatGPT or an OpenAI API key\)/.test(document.querySelector("#window-description-card .wdc-note")?.textContent || ""), { timeout: 3000 });
  check("failed(signin): 'Codex needs you to sign in (ChatGPT or an OpenAI API key)'",
    (await card()).note === "Couldn't update this: Codex needs you to sign in (ChatGPT or an OpenAI API key). It tries again after the next turn.");

  await page.evaluate(() => {
    window.__wdAsks = [];
  });
  await inject(T, { windowDescription: null, activity: { state: "idle", kind: "claude", command: "claude", updatedAt: ago(MIN), pulseUntil: null }, agentRecovery: CLAUDE });
  await waitCard(true, "new");
  c = await card();
  check("new (Claude): 'Not described yet' + first-reply line",
    c.headline === "Not described yet" && c.headlineMuted && c.text === "A description appears after Claude's first reply." &&
      c.label === "New session · 1m" && c.tone === "hollow", JSON.stringify(c));
  // On demand: OPENING the card asks the server once per activity state (a
  // live refresh into a state never does).
  const asks = () => page.evaluate(() => window.__wdAsks.slice());
  check("a live refresh into 'new' does not ask", (await asks()).length === 0, JSON.stringify(await asks()));
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);
  await moveTo(bodySel);
  await sleep(600);
  await moveTo(describeSel);
  await waitCard(true, "new");
  await sleep(100);
  let asked = await asks();
  check("opening the card on an idle undescribed agent window asks once (JSON POST)",
    asked.length === 1 && asked[0].path === `/api/terminals/${T}/describe` && asked[0].type === "application/json", JSON.stringify(asked));
  await moveTo(bodySel);
  await waitCard(false);
  await sleep(600);
  await moveTo(describeSel);
  await waitCard(true, "new");
  await sleep(100);
  asked = await asks();
  check("reopening it does not ask again", asked.length === 1, JSON.stringify(asked));
  check("asking kept focus on the xterm", await focusKept());
  await page.mouse.down();
  await page.mouse.up(); // re-pin
  await waitCard(true, "new");
  // A new activity state (the transcript may have grown): the next open asks
  // again, once. A described window asks too: the server answers from a stat.
  await inject(T, { windowDescription: READY, activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitCard(true, "ready");
  check("a live refresh into another state does not ask", (await asks()).length === 1, JSON.stringify(await asks()));
  await page.mouse.down();
  await page.mouse.up(); // unpin
  await waitCard(false);
  await moveTo(bodySel);
  await sleep(600);
  await moveTo(describeSel);
  await waitCard(true, "ready");
  await sleep(100);
  asked = await asks();
  check("opening it in a new activity state asks once more (a described window too)",
    asked.length === 2 && asked[1].state === "ready", JSON.stringify(asked));
  await inject(T, { windowDescription: { ...READY, status: "updating" }, activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitCard(true, "updating");
  await moveTo(bodySel);
  await waitCard(false);
  await sleep(600);
  await moveTo(describeSel);
  await waitCard(true, "updating");
  await sleep(100);
  check("a card opened while updating does not ask", (await asks()).length === 2, JSON.stringify(await asks()));
  await page.mouse.down();
  await page.mouse.up(); // re-pin for the states below
  await waitCard(true, "updating");
  await inject(T, { windowDescription: null, activity: { state: "idle", kind: "codex", command: "codex", updatedAt: ago(MIN), pulseUntil: null }, agentRecovery: null });
  await page.waitForFunction(() => /reports its session/.test(document.querySelector("#window-description-card .wdc-text")?.textContent || ""), { timeout: 3000 });
  c = await card();
  check("new (agent without agentRecovery): the generic line",
    c.state === "new" && c.text === "A description appears once this window's agent reports its session." && c.provider === "Codex", JSON.stringify(c));
  await inject(T, { windowDescription: null, activity: { state: "idle", kind: "cursor", command: "cursor-agent", updatedAt: ago(MIN), pulseUntil: null }, agentRecovery: CURSOR });
  await page.waitForFunction(() => /Cursor's first reply/.test(document.querySelector("#window-description-card .wdc-text")?.textContent || ""), { timeout: 3000 });
  c = await card();
  check("new (Cursor): the first-reply line, like Claude and Codex",
    c.state === "new" && c.headline === "Not described yet" && c.text === "A description appears after Cursor's first reply." && c.provider === "Cursor", JSON.stringify(c));

  await inject(T, { windowDescription: null, activity: { state: "idle", kind: null, command: null, updatedAt: ago(MIN), pulseUntil: null }, agentRecovery: null });
  await waitCard(true, "shell");
  c = await card();
  const shellName = (raw?.shell || "").split("/").filter(Boolean).pop() || "shell";
  const cwdTail = (raw?.cwd || "").split("/").filter(Boolean).pop() || "";
  check("shell: '<shell> · idle since HH:MM', the plain-shell line, cwd footer in mono",
    new RegExp(`^${shellName} · idle since \\d{2}:\\d{2}$`).test(c.label || "") && c.provider === null &&
      c.text === "Plain shell. There's no agent session here to describe." && c.footMono && (c.foot || "").endsWith(cwdTail), JSON.stringify(c));
  await shoot("shell", T);

  await inject(T, { windowDescription: READY, activity: waiting(2 * HOUR), agentRecovery: CLAUDE, alive: false, exitedAt: ago(2 * HOUR) });
  await waitCard(true, "ended");
  c = await card();
  check("ended: 'Exited · 2h ago', dimmed body, the stays-until-close footer",
    c.label === "Exited · 2h ago" && c.tone === "exited" && c.dim &&
      c.foot === "Session ended. The description stays until you close the window.", JSON.stringify(c));

  // review:true => no button, and an open card closes.
  await inject(T, { windowDescription: READY, activity: waiting(MIN), agentRecovery: CLAUDE, review: true });
  await waitCard(false);
  check("review:true: the describe button hides and the open card closes", (await button(T)).hidden);
  await moveTo(titleSel);
  await sleep(800);
  check("review:true: header hover opens no card", !(await card()).visible);
  await moveTo(bodySel);
  // Back to an old peer: the key disappears again.
  await inject(T, { windowDescription: READY, activity: waiting(MIN), agentRecovery: CLAUDE });
  await page.waitForFunction((s) => !document.querySelector(s).hidden, { timeout: 3000 }, describeSel);
  await inject(T, { __omit: ["windowDescription"], activity: waiting(MIN), agentRecovery: CLAUDE });
  await page.waitForFunction((s) => document.querySelector(s).hidden, { timeout: 3000 }, describeSel);
  check("losing the key (server rolled back) hides the button again", (await button(T)).hidden);
  await inject(T, { windowDescription: READY, activity: waiting(1.7 * HOUR), agentRecovery: CLAUDE });
  check("the probe-mode inventory seam is defined", await page.evaluate(() => typeof window.__reapplyTerminalInventory === "function"));
  await sleep(1700); // one poll on an older server: the patched fetch keeps the injected row
  // The server's own row (a shell: windowDescription null, no headline) goes
  // through the transform again: the injected description must survive it.
  await page.evaluate(() => window.__reapplyTerminalInventory?.());
  await sleep(150);
  const reapplied = await page.$eval(`${windowSel(T)} .terminal-title-desc`, (el) => ({ hidden: el.hidden, text: el.textContent }));
  check("a re-run of the server inventory keeps the injected summary (seam sanity)",
    !(await button(T)).hidden && !reapplied.hidden && reapplied.text === READY.headline, JSON.stringify(reapplied));
  check("title text unchanged by every non-exit state", (await page.$eval(titleSel, (el) => el.textContent)) === titleBefore.text);

  // --- the title headline: "CUSTOM | headline" -------------------------------
  const descSel = `${windowSel(T)} .terminal-title-desc`;
  const headline = () => page.evaluate((d, t) => {
    const desc = document.querySelector(d);
    const title = document.querySelector(t);
    const r = desc?.getBoundingClientRect();
    const cs = desc ? getComputedStyle(desc) : null;
    return {
      exists: Boolean(desc),
      visible: Boolean(desc && !desc.hidden && cs.display !== "none" && r.width > 0),
      text: desc?.textContent ?? null,
      sibling: desc?.previousElementSibling === title && desc?.parentElement?.classList.contains("terminal-title-row") === true,
      title: title?.textContent ?? null,
      titleWhole: title ? title.scrollWidth <= title.clientWidth + 1 : false,
      mono: /mono/i.test(cs?.fontFamily || ""),
      titleMono: /mono/i.test(title ? getComputedStyle(title).fontFamily : ""),
      color: cs?.color ?? null,
      titleColor: title ? getComputedStyle(title).color : null,
      divider: desc ? getComputedStyle(desc, "::before").content : null,
      exited: desc?.dataset.exited === "1",
      focusable: desc ? desc.tabIndex >= 0 || desc.hasAttribute("title") : false,
    };
  }, descSel, titleSel);
  const waitHeadline = (want) => page.waitForFunction((d, w) => {
    const el = document.querySelector(d);
    return w === null ? Boolean(el?.hidden) : el && !el.hidden && el.textContent === w;
  }, { timeout: 4000, polling: 50 }, descSel, want);
  await focusXterm(T);
  let hl = await headline();
  check("headline: the model's headline after the title, as its sibling",
    hl.visible && hl.text === READY.headline && hl.sibling && hl.title === titleBefore.text && hl.titleWhole, JSON.stringify(hl));
  check("headline: a lighter face than the title (sans, dimmer), a '|' divider, no tooltip or tab stop",
    hl.titleMono && !hl.mono && hl.color === "rgb(147, 153, 178)" && hl.color !== hl.titleColor && /\|/.test(hl.divider || "") && !hl.focusable,
    JSON.stringify(hl));
  await inject(T, { windowDescription: null, agentTitle: "Slack message search coverage", activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitHeadline("Slack message search coverage");
  check("headline: before any description, the agent's own session name", (await headline()).visible);
  await inject(T, { windowDescription: null, agentTitle: "Fix PR 9171 checks", activity: cursorFinished(MIN), agentRecovery: CURSOR });
  await waitHeadline("Fix PR 9171 checks");
  check("headline: a Cursor window shows its chat title the same way", (await headline()).visible);
  await inject(T, { windowDescription: READY, agentTitle: "Fix PR 9171 checks", activity: cursorFinished(MIN), agentRecovery: CURSOR });
  await waitHeadline(READY.headline);
  check("headline: ... and the model's headline wins there too", (await headline()).text === READY.headline);
  check("headline: an update never moves focus off the xterm", await focusKept());
  await inject(T, { windowDescription: READY, agentTitle: "Slack message search coverage", activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitHeadline(READY.headline);
  check("headline: the model's headline wins over the session name", (await headline()).text === READY.headline);
  await inject(T, { windowDescription: { ...READY, status: "updating" }, agentTitle: null, activity: waiting(MIN), agentRecovery: CLAUDE });
  await sleep(200);
  check("headline: kept while the description updates", (await headline()).text === READY.headline);
  await inject(T, { windowDescription: null, agentTitle: null, activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitHeadline(null);
  check("headline: none before the session has a name", !(await headline()).visible);
  await inject(T, { __omit: ["windowDescription"], agentTitle: "Old server name", activity: waiting(MIN), agentRecovery: CLAUDE });
  await sleep(300);
  check("headline: none from an old server (no windowDescription key)", !(await headline()).visible);
  await inject(T, { windowDescription: READY, agentTitle: "x", activity: waiting(MIN), agentRecovery: CLAUDE, review: true });
  await sleep(300);
  check("headline: none on a review terminal", !(await headline()).visible);
  await inject(T, { windowDescription: READY, activity: waiting(1.7 * HOUR), agentRecovery: CLAUDE });
  await waitHeadline(READY.headline);
  await moveTo(bodySel);
  await sleep(600);
  await moveTo(descSel, 0.5);
  await waitCard(true, "ready");
  check("headline: hovering it opens the card (it is part of the header)", (await card()).visible);
  await moveTo(bodySel);
  await waitCard(false);
  // The real DOM event a physical double-click emits (as probe-fe-smoke does).
  await page.$eval(titleSel, (el) => el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true })));
  const inputSel = `${windowSel(T)} .window-title-input`;
  await page.waitForSelector(inputSel, { timeout: 3000 });
  hl = await headline();
  check("rename: the headline steps aside while the title is edited", !hl.visible, JSON.stringify(hl));
  await page.waitForFunction((sel) => document.activeElement === document.querySelector(sel), { timeout: 4000 }, inputSel);
  await moveTo(inputSel, 0.5);
  check("rename: hovering the header leaves the describe button unlit", (await describeLit(T)) === false);
  await page.$eval(inputSel, (el) => {
    el.value = "";
  });
  await page.type(inputSel, "Renamed window");
  await page.keyboard.press("Enter");
  await page.waitForFunction((t) => document.querySelector(t)?.textContent === "Renamed window", { timeout: 4000 }, titleSel);
  await waitHeadline(READY.headline);
  hl = await headline();
  check("rename: the saved title is the typed name alone, the headline back after it",
    hl.title === "Renamed window" && hl.visible && hl.text === READY.headline && hl.sibling, JSON.stringify(hl));
  if (SHOTS) {
    const h = await rectOf(`${windowSel(T)} .terminal-window-header`);
    await page.screenshot({ path: path.join(SHOTS, "window-title-headline.png"), clip: { x: h.left, y: h.top, width: h.width, height: h.height } });
  }
  // The rename target is still the whole title column: a physical double-click
  // on the headline, or (no headline) far right of the title's text, renames.
  const dblclickRenames = async (sel, fx) => {
    const r = await rectOf(sel);
    await page.mouse.click(r.left + r.width * fx, r.top + r.height / 2, { count: 2 });
    const opened = await page.waitForSelector(inputSel, { timeout: 2000 }).then(() => true, () => false);
    if (opened) {
      await page.waitForFunction((s) => document.activeElement === document.querySelector(s), { timeout: 4000 }, inputSel);
      await page.keyboard.press("Escape");
      await page.waitForFunction((s) => !document.querySelector(s), { timeout: 2000 }, inputSel);
    }
    return opened;
  };
  await moveTo(bodySel);
  await waitCard(false);
  check("rename: a double-click on the headline renames the title", await dblclickRenames(descSel, 0.5));
  check("rename: ... and Escape leaves the title and headline as they were",
    (await headline()).title === "Renamed window" && (await headline()).text === READY.headline);
  await inject(T, { windowDescription: null, agentTitle: null, activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitHeadline(null);
  const rowFill = await page.evaluate((t) => {
    const title = document.querySelector(t);
    return title.getBoundingClientRect().width / title.parentElement.getBoundingClientRect().width;
  }, titleSel);
  check("rename: with no headline the title fills its row", rowFill > 0.98, String(rowFill));
  check("rename: ... so a double-click far right of its text renames", await dblclickRenames(titleSel, 0.95));
  await inject(T, { windowDescription: READY, activity: waiting(MIN), agentRecovery: CLAUDE });
  await waitHeadline(READY.headline);
  await focusXterm(T);

  // --- narrow header: everything fits, chip first ---------------------------
  await page.setViewport({ width: 1100, height: 760 });
  await sleep(400);
  const narrow = await page.evaluate((s) => {
    const wrapper = document.querySelector(s);
    const h = wrapper.querySelector(".terminal-window-header").getBoundingClientRect();
    const inside = (el) => {
      const r = el?.getBoundingClientRect();
      return Boolean(r && r.width > 0 && r.left >= h.left - 1 && r.right <= h.right + 1);
    };
    const controls = wrapper.querySelector(".terminal-controls");
    return {
      describe: inside(wrapper.querySelector(".window-describe")),
      close: inside(wrapper.querySelector(".terminal-close")),
      copy: inside(wrapper.querySelector(".terminal-agent-session-copy")),
      chipVisible: !wrapper.querySelector(".terminal-agent-session").hidden,
      chipFirst: controls.firstElementChild === wrapper.querySelector(".terminal-agent-session"),
      labelWidth: wrapper.querySelector(".terminal-agent-session-id").getBoundingClientRect().width,
    };
  }, windowSel(T));
  check("1100x760: describe + close + copy stay inside the header, chip first",
    narrow.describe && narrow.close && narrow.copy && narrow.chipVisible && narrow.chipFirst && narrow.labelWidth > 0, JSON.stringify(narrow));

  // --- a low header flips the card above ------------------------------------
  await page.setViewport({ width: 1440, height: 600 });
  for (let n = 2; n <= 4; n++) ids = await addTerminal(n);
  await sleep(800);
  for (const id of ids) await inject(id, { windowDescription: READY, activity: waiting(1.7 * HOUR), agentRecovery: CLAUDE });
  await sleep(300);
  const lowest = await page.evaluate(() => {
    let best = null;
    for (const el of document.querySelectorAll(".terminal-window[data-terminal-id]")) {
      const r = el.querySelector(".terminal-window-header").getBoundingClientRect();
      if (r.height > 0 && (!best || r.top > best.top)) best = { id: el.dataset.terminalId, top: r.top };
    }
    return best;
  });
  await moveTo(`${windowSel(lowest.id)} .window-describe`);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true);
  c = await card();
  b = await rectOf(`${windowSel(lowest.id)} .window-describe`);
  if (SHOTS) {
    for (const id of ids) {
      const h = await rectOf(`${windowSel(id)} .terminal-window-header`);
      if (h?.width) await page.screenshot({ path: path.join(SHOTS, `window-title-headline-${Math.round(h.width)}px.png`), clip: { x: h.left, y: h.top, width: h.width, height: h.height } });
    }
  }
  check("lowest header: the card flips above the button and stays in the viewport",
    c.above && c.rect.bottom <= b.top && b.top - c.rect.bottom <= 12 && inViewport(c), JSON.stringify({ card: c.rect, button: b, viewport: c.viewport }));
  await moveTo(`${windowSel(lowest.id)} .window-describe`);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);

  // --- non-1 UI scale: the app's zoom stepper, then the placement math -----
  // The scale chip is parked (display:none), so press its controls directly:
  // the same setUiScale -> applyUiScale path a click takes.
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluate(async () => {
    document.getElementById("uiScaleToggle").click();
    for (let i = 0; i < 2; i++) {
      document.querySelector('#uiScaleDropdown [data-scale-step="1"]').click();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    document.getElementById("uiScaleToggle").click();
  });
  await sleep(600);
  const zoom = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1);
  check("UI scale stepped to 125% (CSS zoom on <html>)", Math.abs(zoom - 1.25) < 0.001, String(zoom));
  await moveTo(bodySel);
  await sleep(700);
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true, "ready");
  c = await card();
  b = await rectOf(describeSel);
  check("125%: the button card is right-aligned under the button (zoom-corrected)",
    Math.abs(c.rect.right - b.right) <= 2 && (c.above ? b.top - c.rect.bottom : c.rect.top - b.bottom) >= 6 * zoom - 2 &&
      (c.above ? b.top - c.rect.bottom : c.rect.top - b.bottom) <= 6 * zoom + 2 && inViewport(c), JSON.stringify({ card: c.rect, button: b, zoom }));
  check("125%: the card scales with the UI (360px * zoom wide)", Math.abs(c.rect.width - 360 * zoom) <= 2, String(c.rect.width));
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);
  await moveTo(bodySel);
  await sleep(700);
  const pointer = await moveTo(titleSel, 0.6);
  await waitCard(true, "ready");
  c = await card();
  const h2 = await rectOf(header);
  const expectedLeft = Math.max(8 * zoom, Math.min(pointer.x - 52 * zoom, c.viewport.width - c.rect.width - 8 * zoom));
  check("125%: the header card sits near the pointer, just below the header",
    Math.abs(c.rect.left - expectedLeft) <= 2 && c.rect.top - h2.bottom >= 6 * zoom - 2 && c.rect.top - h2.bottom <= 6 * zoom + 2 && inViewport(c),
    JSON.stringify({ card: c.rect, header: h2, pointer, expectedLeft }));
  await moveTo(bodySel);
  await waitCard(false);

  // --- a disposed view (a workspace switch) keeps its "since" stamp ---------
  // The server re-stamps updatedAt on same-state calls; a re-created view must
  // not restart "Idle · 40m" from that re-stamp. Idle, because the new view's
  // ready frame carries the server's real row (an idle shell), not the overlay.
  const idle = (since) => ({ state: "idle", kind: "claude", command: "claude", updatedAt: ago(since), pulseUntil: null });
  await inject(T, { windowDescription: READY, activity: waiting(MIN), agentRecovery: CLAUDE });
  await sleep(100);
  await inject(T, { windowDescription: READY, activity: idle(40 * MIN), agentRecovery: CLAUDE });
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true, "ready");
  check("since: the card reads 'Idle · 40m'", (await card()).label === "Idle · 40m", (await card()).label);
  await moveTo(bodySel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);
  await inject(T, { windowDescription: READY, activity: idle(0), agentRecovery: CLAUDE });
  await page.evaluate(async (id) => {
    const { disposeTerminalView } = await import("/js/terminals.js");
    const { renderWindows } = await import("/js/layout.js");
    disposeTerminalView(id);
    renderWindows();
  }, T);
  await page.waitForFunction((id) => window.__terminalViews.get(id)?.disposed === false, { timeout: 5000 }, T);
  await sleep(1800); // the ready frame and a poll land
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true, "ready");
  check("since: a re-created view keeps 'Idle · 40m' across a same-state re-stamp", (await card()).label === "Idle · 40m", (await card()).label);
  await moveTo(bodySel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(false);
  await focusXterm(T);

  // --- the exit frame turns an open card into "ended" before the poll ------
  await sleep(700);
  await moveTo(describeSel);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true, "ready");
  await page.evaluate((id) => {
    window.__terminalViews.get(id).socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "exit", exitCode: 0 }) }));
  }, T);
  await waitCard(true, "ended");
  c = await card();
  check("exit frame: the open card turns 'ended' at once ('Exited · just now')", c.label === "Exited · just now" && c.dim, JSON.stringify(c));
  await page.waitForFunction((d) => document.querySelector(d)?.dataset.exited === "1", { timeout: 3000 }, `${windowSel(T)} .terminal-title-desc`);
  const exitedHeadline = await page.$eval(`${windowSel(T)} .terminal-title-desc`, (el) => ({ text: el.textContent, hidden: el.hidden, color: getComputedStyle(el).color }));
  check("exit frame: the title headline stays, dimmed further",
    exitedHeadline.text === READY.headline && !exitedHeadline.hidden && exitedHeadline.color === "rgb(127, 132, 156)", JSON.stringify(exitedHeadline));

  // --- disposing the view closes its card ------------------------------------
  await page.evaluate(async (id) => {
    const { disposeTerminalView } = await import("/js/terminals.js");
    disposeTerminalView(id);
  }, T);
  await waitCard(false);
  check("disposing the window closes its card", !(await card()).visible);

  // --- plugins:ready gives a window built before the plugin its button -------
  // (last, so a second wire of a header, which doubles its listeners, can't
  // touch the checks above; every window here was built after the client
  // activated, so R's header is wired already.) R's view loses its button as
  // if built before the client activated; the event adds one before move-up,
  // the new button is wired (a click opens the card), and a second event adds
  // none. A header hover on a never-wired window is not driven here: wire()
  // attaches the header half in the same call, which T's hover checks cover.
  const R = ids.find((id) => id !== T);
  const retrofit = await page.evaluate(async (id) => {
    const view = window.__terminalViews.get(id);
    view.describeButton?.remove();
    view.describeButton = null;
    window.dispatchEvent(new Event("plugins:ready"));
    const buttons = view.header.querySelectorAll(".window-describe");
    const first = buttons.length;
    window.dispatchEvent(new Event("plugins:ready"));
    const b = buttons[0];
    return {
      first,
      again: view.header.querySelectorAll(".window-describe").length,
      owned: Boolean(b) && view.describeButton === b,
      beforeMoveUp: Boolean(b) && b.nextElementSibling === view.moveUpButton,
    };
  }, R);
  check("plugins:ready gives a button-less window one describe button, before move-up (a second event adds none)",
    retrofit.first === 1 && retrofit.again === 1 && retrofit.owned && retrofit.beforeMoveUp, JSON.stringify(retrofit));
  await moveTo(`${windowSel(R)} .window-describe`);
  await page.mouse.down();
  await page.mouse.up();
  await waitCard(true, "ready");
  check("plugins:ready: the retrofitted button is wired (a click opens its card)", (await card()).visible);

  const allAsks = await page.evaluate(() => window.__wdAsks.slice());
  check("no ask ever came from an updating, ended or shell card",
    allAsks.length >= 2 && allAsks.every((a) => !["updating", "ended", "shell"].includes(a.state)), JSON.stringify(allAsks.map((a) => a.state)));
  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, `${error.message}\n${(error.stack || "").split("\n").slice(1, 4).join("\n")}\n${serverLog.slice(-800)}`);
} finally {
  await browser?.close().catch(() => {});
  server.kill("SIGKILL");
  // Ptyhost daemons outlive their server: end everything naming this run's dir.
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", baseDir], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  try {
    fs.rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

finish("probe-window-description-browser");
