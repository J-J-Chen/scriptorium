#!/usr/bin/env node
// Headless probe for the stopped-Claude-sessions chip (public/js/widgets/
// agent-stops.js). It boots an isolated server and injects terminal summaries
// through the FE seam probe-fe-smoke and probe-window-description-browser use
// (the probe-mode window.__terminalInventoryTransform, installed before the
// page loads, over every inventory, pushed by the events socket or polled; a
// change is delivered by window.__reapplyTerminalInventory(); a patched GET
// /api/terminals keeps an older server's poll injected too), so no
// Claude ever runs and nothing is typed anywhere: the continue POST is held
// and answered in page memory. Two workspaces: "Billing API" names fake
// terminals (never opened), "Docs site" three real probe shells (the row-click
// jump target). It asserts:
//   - the stops present at load show as a count, placed right before
//     #wakeToggle in the peach accent, with no toast; review and dead
//     terminals with a stop are not counted;
//   - two NEW stops raise exactly one coalesced toast (peach, [Continue all]
//     [Show]); the stopped terminal gets no "Work completed" toast while a
//     sibling that finished normally does (the control);
//   - a toast click opens the dropdown (and it stays open), grouped by
//     workspace, a usage-limit row without Continue, inside the viewport;
//   - Continue all POSTs JSON naming exactly the continuable rows shown, marks
//     them pending, and a partial answer keeps the `draft` row with its reason;
//   - while the page is hidden (another tab in front, so the FE sends
//     visibility hidden for real) the server sends no terminals frame, not even
//     for a terminal it creates meanwhile, and its 1 s tick stops; a stop and a
//     normal finish that happen then update the chip and the workspace's
//     unseen-finish color on return (the full frame the turn visible brings)
//     and raise no toast;
//   - the widget's 15 s clock tick, with no inventory: a continued row whose
//     stop stays comes back once the 30 s settle window is over (dropdown
//     closed), and an open dropdown's ages follow the clock (the page's
//     Date.now is moved on);
//   - while the events socket is up no GET /api/terminals runs (hidden or not);
//     a reconnect's full frame is a quiet baseline (a stop made before it
//     counts, no toast); with the socket refused while the server stays up the
//     5 s fallback poll carries a change (applied as news) and stops at the
//     next `ready`;
//   - an older server (no `eventsSocket`): no events socket, the 1.5 s poll, the
//     first poll silent, a new stop one toast (the patched GET alone injects);
//   - a tab hidden before its first frame (loaded visible, socket refused, then
//     hidden while its socket opens; its baseline the workspace load's read, or
//     with that read failed the one its turn hidden takes) keeps a finish made
//     while hidden;
//   - a row click lands on its terminal's workspace and closes the dropdown;
//   - a tab LOADED hidden (opened behind the first) reads its baseline at load,
//     retrying after failed reads, so a finish after that load still colors
//     its workspace when it shows.
// Usage: node scripts/probe-agent-stops-browser.mjs [--shots <dir>] [--verbose]
//   --shots <dir> saves clipped PNGs: the chip, the toast, the dropdown, the
//   pending state and the partial result.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const shotsArg = process.argv.indexOf("--shots");
const SHOTS = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1] || "") : null;
const MIN = 60e3;
const T0 = Date.now();
const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

// Fixture root: workspace dirs, the spawn cwd and the Chrome profile live here,
// so the exit hook / orphan guard (tmpDir's reap) and the final pkill end them all.
const tmp = tmpDir("agent-stops", { reap: true });
for (const dir of ["workspaces", "app", "reports"]) fs.mkdirSync(path.join(tmp, dir), { recursive: true });

const stop = (reason, label, continuable, msAgo, message, error = "server_error") => ({
  reason, label, continuable, error, message, at: iso(msAgo), source: "hook",
});
const finished = (s, updatedMsAgo = 2 * MIN) => ({
  state: "finished", kind: "claude", command: "claude", updatedAt: iso(updatedMsAgo), pulseUntil: null,
  ...(s ? { stop: s } : {}),
});
const running = () => ({ state: "running", kind: "claude", command: "claude", updatedAt: iso(20 * MIN), pulseUntil: null });
const described = (headline) => ({
  windowDescription: { status: "ready", headline, description: "", provider: "claude", generatedAt: iso(30 * MIN), error: null },
});
const fake = (id, activity, extra = {}) => ({
  id, cwd: "/Users/probe/src/billing-api", alive: true, exitCode: null, activity, review: false, ...extra,
});

let harness = null;
let browser = null;
let page = null;

// Runs in each page before its scripts (evaluateOnNewDocument). mode:
//   transform: false = no __terminalInventoryTransform, so only the patched GET
//     /api/terminals injects (the old-server path's fetch patch);
//   oldServer: answer /api/config without `eventsSocket` (a server before 5.18);
//   refuseEvents: the page's events socket dials a path the upgrade router
//     destroys until window.__refuseEvents is cleared.
// Logs: __eventsLog (terminals frames, `ready`s, sends, every events socket
// made), __terminalsGets (each GET /api/terminals; __failTerminalsGets, from
// mode.failGets, answers that many with 503) and __inventoryEvents
// (terminals:inventory dispatches).
// __clockOffset moves the page's Date.now (never back).
function initStopsPage({ fx, mode }) {
  window.__stops = fx;
  window.__stopsPosts = [];
  // The injected inventory: real rows with their overrides, then the fakes.
  // Idempotent (a fake already there is replaced), as the seam requires.
  window.__stopsApply = (terminals) => {
    const fakeIds = new Set(window.__stops.fakes.map((t) => t.id));
    return [
      ...terminals
        .filter((t) => !fakeIds.has(t.id))
        .map((t) => (window.__stops.inject[t.id] ? { ...t, ...window.__stops.inject[t.id] } : t)),
      ...window.__stops.fakes.map((t) => ({ ...t })),
    ];
  };
  if (mode.transform !== false) window.__terminalInventoryTransform = (terminals) => window.__stopsApply(terminals);
  const realNow = Date.now.bind(Date);
  window.__clockOffset = 0;
  Date.now = () => realNow() + window.__clockOffset;
  window.__inventoryEvents = 0;
  window.addEventListener("terminals:inventory", () => {
    window.__inventoryEvents += 1;
  });
  // The events socket's terminals frames, its `ready`s and the page's own
  // messages on it; every events socket constructed (refused or not).
  window.__eventsLog = { frames: [], ready: [], sent: [], created: [], sockets: [] };
  window.__refuseEvents = mode.refuseEvents === true;
  window.__dropEvents = () => {
    for (const socket of window.__eventsLog.sockets) if (socket.readyState <= 1) socket.close();
  };
  const NativeWebSocket = window.WebSocket;
  function TrackedWebSocket(socketUrl, protocols) {
    const target = new URL(String(socketUrl), location.href);
    const events = target.pathname === "/api/events/socket";
    const refused = events && window.__refuseEvents;
    if (refused) target.pathname = "/api/events/socket-refused";
    const dial = refused ? target.href : socketUrl;
    const socket = protocols === undefined ? new NativeWebSocket(dial) : new NativeWebSocket(dial, protocols);
    if (events) {
      window.__eventsLog.created.push({ at: Date.now(), refused });
      window.__eventsLog.sockets.push(socket);
      socket.addEventListener("message", (event) => {
        try {
          const m = JSON.parse(event.data);
          if (m.type === "ready") window.__eventsLog.ready.push({ at: Date.now() });
          if (m.type !== "terminals") return;
          window.__eventsLog.frames.push({
            at: Date.now(), seq: m.seq, full: m.full === true,
            ids: (m.full ? m.terminals : m.changed || []).map((t) => t.id), removed: m.removed || [],
          });
        } catch {
          /* not JSON */
        }
      });
      const nativeSend = socket.send.bind(socket);
      socket.send = (data) => {
        try {
          window.__eventsLog.sent.push({ at: Date.now(), ...JSON.parse(data) });
        } catch {
          /* not JSON */
        }
        return nativeSend(data);
      };
    }
    return socket;
  }
  Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket);
  TrackedWebSocket.prototype = NativeWebSocket.prototype;
  Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: TrackedWebSocket });
  const json = (status, payload) =>
    new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  window.__terminalsGets = [];
  window.__failTerminalsGets = mode.failGets ?? 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const target = new URL(typeof input === "string" ? input : input?.url || String(input), location.href);
    const method = String(init?.method || "GET").toUpperCase();
    if (target.pathname === "/api/usage") return json(200, { codex: {}, claude: {} });
    if (target.pathname === "/api/agents/continue-stopped") {
      let body = null;
      try {
        body = JSON.parse(init?.body);
      } catch {
        /* not JSON */
      }
      const post = { method, type: new Headers(init?.headers || {}).get("content-type") || "", body };
      window.__stopsPosts.push(post);
      return new Promise((resolve) => {
        post.answer = (status, payload) => resolve(json(status, payload));
      });
    }
    if (mode.oldServer && target.pathname === "/api/config") {
      const response = await realFetch(input, init);
      const payload = await response.clone().json().catch(() => null);
      if (!payload || typeof payload !== "object") return response;
      delete payload.eventsSocket;
      return json(response.status, payload);
    }
    const terminalsGet = target.pathname === "/api/terminals" && method === "GET";
    if (terminalsGet) {
      const failed = window.__failTerminalsGets > 0;
      window.__terminalsGets.push({ at: Date.now(), failed });
      if (failed) {
        window.__failTerminalsGets -= 1;
        return json(503, { error: "probe: refused" });
      }
    }
    const response = await realFetch(input, init);
    if (!terminalsGet) return response;
    const payload = await response.clone().json().catch(() => null);
    if (!Array.isArray(payload?.terminals)) return response;
    payload.terminals = window.__stopsApply(payload.terminals);
    return json(response.status, payload);
  };
}

async function postJson(route, body) {
  const res = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route} -> ${res.status}`);
  return res.json();
}

async function rectOf(selector) {
  return page.evaluate((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r && r.width ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } : null;
  }, selector);
}

// A clip around the given element rects, padded, kept inside the viewport.
async function shoot(name, selectors, { pad = 16, minLeft = null } = {}) {
  if (!SHOTS) return;
  const rects = (await Promise.all(selectors.map(rectOf))).filter(Boolean);
  if (!rects.length) return;
  const vw = await page.evaluate(() => window.innerWidth);
  const vh = await page.evaluate(() => window.innerHeight);
  let left = Math.max(0, Math.min(...rects.map((r) => r.left)) - pad);
  if (minLeft != null) left = Math.min(left, minLeft);
  const top = Math.max(0, Math.min(...rects.map((r) => r.top)) - pad);
  const right = Math.min(vw, Math.max(...rects.map((r) => r.right)) + pad);
  const bottom = Math.min(vh, Math.max(...rects.map((r) => r.bottom)) + pad);
  await page.screenshot({
    path: path.join(SHOTS, `agent-stops-${name}.png`),
    clip: { x: left, y: top, width: right - left, height: bottom - top },
  });
}

// A colour expression as the page computes it (color-mix resolves to a
// color(srgb …) string, so compare like with like).
const resolvedColor = (expression) =>
  page.evaluate((value) => {
    const el = document.createElement("div");
    el.style.borderTop = `1px solid ${value}`;
    document.body.append(el);
    const color = getComputedStyle(el).borderTopColor;
    el.remove();
    return color;
  }, expression);

async function waitFor(fn, timeoutMs = 6000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

const chip = () =>
  page.evaluate(() => {
    const widget = document.querySelector("#agentStopsWidget");
    const style = getComputedStyle(widget);
    const right = document.querySelector(".top-bar-right");
    return {
      hidden: widget.hidden,
      count: document.querySelector("#agentStopsCount")?.textContent || "",
      label: document.querySelector("#agentStopsToggle")?.getAttribute("aria-label") || "",
      beforeWake: widget.nextElementSibling?.id === "wakeToggle",
      border: style.borderTopColor,
      countBg: getComputedStyle(document.querySelector("#agentStopsCount")).backgroundColor,
      toggleColor: getComputedStyle(document.querySelector("#agentStopsToggle")).color,
      barOverflow: right.scrollWidth > right.clientWidth + 1,
      inViewport: widget.getBoundingClientRect().right <= window.innerWidth,
      height: widget.getBoundingClientRect().height,
    };
  });

const toasts = () =>
  page.evaluate(() =>
    [...document.querySelectorAll(".toast")]
      .filter((el) => !el.classList.contains("dismissing"))
      .map((el) => ({
        id: el.dataset.notificationId || "",
        kind: [...el.classList].find((c) => c.startsWith("toast-") && c !== "toast") || "",
        title: el.querySelector(".toast-title")?.textContent || "",
        body: el.querySelector(".toast-body")?.textContent || "",
        actions: [...el.querySelectorAll(".toast-action")].map((b) => b.textContent),
        border: getComputedStyle(el).borderTopColor,
      })),
  );
const coalesced = async () => (await toasts()).filter((t) => /^Claude stopped in /.test(t.title));

const dropdown = () =>
  page.evaluate(() => {
    const dd = document.querySelector("#agentStopsDropdown");
    const r = dd.getBoundingClientRect();
    return {
      open: !dd.hidden,
      lifted: document.body.classList.contains("chip-popover-open"),
      inViewport: r.left >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
      header: dd.querySelector(".chip-dropdown-title")?.textContent || "",
      headerCount: dd.querySelector(".chip-dropdown-count")?.textContent || "",
      allLabel: dd.querySelector("[data-agent-stops-continue-all]")?.textContent || "",
      allDisabled: dd.querySelector("[data-agent-stops-continue-all]")?.disabled ?? null,
      groups: [...dd.querySelectorAll(".agent-stops-group")].map((g) => ({
        title: g.querySelector(".agent-stops-group-title")?.textContent || "",
        rows: [...g.querySelectorAll(".agent-stops-row")].map((row) => ({
          id: row.dataset.terminalId,
          label: row.querySelector(".chip-notif-label")?.textContent || "",
          name: row.querySelector(".chip-notif-title")?.textContent || "",
          meta: row.querySelector(".chip-notif-meta")?.textContent || "",
          note: row.querySelector(".agent-stops-note")?.textContent || "",
          tooltip: row.title,
          pending: row.classList.contains("is-pending"),
          button: row.querySelector("[data-agent-stops-continue]")
            ? { text: row.querySelector("[data-agent-stops-continue]").textContent, disabled: row.querySelector("[data-agent-stops-continue]").disabled }
            : null,
          clipped: row.scrollWidth > row.clientWidth + 1,
        })),
      })),
    };
  });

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
      // The chip's layout and screenshot sit beside #requestsToggle, shown
      // only with the owner's console flag (phase 0 increment 0.9).
      REPORT_VIEWER_REQUESTS: "1",
    },
  });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

  // --- fixtures: an empty active workspace, fake Billing terminals, real Docs shells
  const docs = [];
  for (let i = 0; i < 3; i += 1) docs.push((await harness.createTerminal({ cols: 100, rows: 24 })).id);
  const [D_BUILD, D_PREVIEW, D_CONTROL] = docs;
  const scratch = (await postJson("/api/workspaces/create", { name: "Scratch" })).workspace;
  const billing = (await postJson("/api/workspaces/create", {
    name: "Billing API",
    items: [
      { type: "terminal", ref: { terminalId: "t-billing-1" }, title: "api server" },
      { type: "terminal", ref: { terminalId: "t-billing-2" } },
      { type: "terminal", ref: { terminalId: "t-billing-3" } },
      { type: "terminal", ref: { terminalId: "t-billing-4" } },
    ],
  })).workspace;
  const docsWs = (await postJson("/api/workspaces/create", {
    name: "Docs site",
    items: [
      { type: "terminal", ref: { terminalId: D_BUILD }, title: "build" },
      { type: "terminal", ref: { terminalId: D_PREVIEW }, title: "docs preview" },
      { type: "terminal", ref: { terminalId: D_CONTROL }, title: "changelog" },
    ],
  })).workspace;

  const sleepStop = stop("sleep", "Computer slept", true, 12 * MIN,
    "API Error: Your computer went to sleep mid-response. The response above may be incomplete.");
  // Stored as a server before 2026-10-29 filed the gateway's all-accounts-on-hold
  // 429: "Usage limit", not continuable. The chip judges it by today's rules.
  const accountStop = stop("rate-limit", "Usage limit", false, 3 * MIN,
    "API Error: Server is temporarily limiting requests (not your usage limit) · Claude accounts are temporarily rate limited; retry after the cooldown",
    "rate_limit");
  const limitStop = stop("rate-limit", "Usage limit", false, 25 * MIN,
    "API Error: 429 You've hit your usage limit · resets 6pm", "rate_limit");
  const fixture = {
    inject: {
      [D_BUILD]: { activity: finished(limitStop, 25 * MIN) },
      [D_PREVIEW]: { activity: running() },
      [D_CONTROL]: { activity: running() },
    },
    fakes: [
      fake("t-billing-1", finished(sleepStop, 12 * MIN), described("Fix the invoice export retry")),
      fake("t-billing-2", finished(accountStop, 3 * MIN), described("Migrate billing webhooks to v2")),
      fake("t-billing-3", running()),
      // Running until the hidden-page step stops it.
      fake("t-billing-4", running()),
      fake("t-review", finished(stop("server", "API error", true, MIN, "API Error: 500")), { review: true }),
      fake("t-dead", finished(stop("network", "Connection lost", true, MIN, "API Error: Connection lost")), { alive: false }),
    ],
  };

  // launchBrowser puts the profile under the fixture root: Chrome's argv names it, so the sweeps end it.
  browser = await launchBrowser({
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
  await page.evaluateOnNewDocument(initStopsPage, { fx: fixture, mode: {} });

  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.bringToFront();
  const activeKey = () => page.evaluate(async () => (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey);
  check("fixture: the empty Scratch workspace is the active one", (await waitFor(async () => (await activeKey()) === scratch.id)) === true, String(await activeKey()));

  // --- baseline: the count shows, nothing toasts ----------------------------------
  check("the probe-mode inventory seam is defined and the inventory is pushed (eventsSocket)",
    await page.evaluate(async () => typeof window.__reapplyTerminalInventory === "function" &&
      (await import("/js/core/state.js")).workspaceSlice.get().config.eventsSocket === true));
  // Re-run the inventory through the seam (on an older server the poll does).
  const redeliver = () => page.evaluate(() => window.__reapplyTerminalInventory?.());
  await waitFor(async () => (await chip()).count === "3" && !(await chip()).hidden, 8000);
  await sleep(1800); // one more poll of the same rows
  await redeliver();
  const base = await chip();
  // Page-clock helpers (Date.now there carries __clockOffset).
  const pageNow = () => page.evaluate(() => Date.now());
  const getsSince = (t0) => page.evaluate((t) => window.__terminalsGets.filter((g) => g.at >= t), t0);
  const inventoryEvents = () => page.evaluate(() => window.__inventoryEvents);
  const shiftClock = (ms) => page.evaluate((d) => {
    window.__clockOffset += d;
  }, ms);
  // The inventory is pushed from here on: a GET /api/terminals would be a
  // fallback poll that never stopped (the load's workspace read is behind us).
  const steadyFrom = await pageNow();
  check("baseline: the chip shows the 3 stops present at load (review + dead terminals not counted)",
    !base.hidden && base.count === "3", JSON.stringify(base));
  check("baseline: no toast for stops that were already there", (await coalesced()).length === 0, JSON.stringify(await toasts()));
  check("chip: sits right before #wakeToggle, peach frame, count and glyph, 3 stopped · 2 can continue",
    base.beforeWake && base.countBg === "rgb(250, 179, 135)" && base.toggleColor === "rgb(250, 179, 135)" &&
      base.border === (await resolvedColor("color-mix(in srgb, var(--accent-warn) 50%, var(--surface-1))")) &&
      base.label === "3 Claude sessions stopped · 2 can continue",
    JSON.stringify(base));
  check("chip: the top bar does not overflow and the chip is inside the viewport",
    !base.barOverflow && base.inViewport && base.height <= 40, JSON.stringify(base));
  await shoot("chip", ["#agentStopsWidget", "#requestsToggle"], { minLeft: (await rectOf("#agentStopsWidget")).left - 360, pad: 10 });

  // --- two NEW stops: one coalesced toast; the legacy finish toast stays out -------
  const gatewayStop = { ...stop("gateway", "Gateway error", true, 0, "API Error: 502 Inference connection failed"), at: new Date().toISOString() };
  const networkStop = { ...stop("network", "Connection lost", true, 0, "API Error: Connection lost mid-response"), at: new Date(Date.now() - 1000).toISOString() };
  await page.evaluate(({ docsPreview, docsControl, gateway, network, finishedAt }) => {
    const fin = (s) => ({ state: "finished", kind: "claude", command: "claude", updatedAt: finishedAt, pulseUntil: null, ...(s ? { stop: s } : {}) });
    window.__stops.inject[docsPreview] = { activity: fin(network) };
    window.__stops.inject[docsControl] = { activity: fin(null) };
    window.__stops.fakes = window.__stops.fakes.map((t) => (t.id === "t-billing-3" ? { ...t, activity: fin(gateway) } : t));
    window.__reapplyTerminalInventory?.();
  }, { docsPreview: D_PREVIEW, docsControl: D_CONTROL, gateway: gatewayStop, network: networkStop, finishedAt: new Date().toISOString() });
  const flippedAt = Date.now();
  await waitFor(async () => (await coalesced()).length === 1, 6000);
  await sleep(1700); // the next poll must not add a second toast
  await redeliver();
  const raised = await coalesced();
  check("new stops: exactly one coalesced toast, 'Claude stopped in 5 sessions', [Continue all] [Show]",
    raised.length === 1 && raised[0].title === "Claude stopped in 5 sessions" &&
      JSON.stringify(raised[0].actions) === JSON.stringify(["Continue all", "Show"]) &&
      raised[0].kind === "toast-agent-stop",
    JSON.stringify(raised));
  check("new stops: the toast body sums the reasons",
    raised[0]?.body === "All Claude accounts on hold (429) · 1, Computer slept · 1, Connection lost · 1, Gateway error · 1, Usage limit · 1",
    raised[0]?.body);
  check("new stops: the toast border is the peach accent (not the blue work toast)",
    raised[0]?.border === (await resolvedColor("color-mix(in srgb, var(--accent-warn) 55%, var(--surface-1))")),
    raised[0]?.border);
  check("new stops: the chip counts 5", (await chip()).count === "5", JSON.stringify(await chip()));
  await shoot("toast", [".toast-agent-stop", "#agentStopsWidget"], { pad: 12 });

  // The legacy "Work completed" toast debounces 8s: the control (a normal
  // finish in a background workspace) must get one, the stopped terminal none.
  await sleep(Math.max(0, flippedAt + 9500 - Date.now()));
  const legacy = await toasts();
  const legacyFor = (id) => legacy.filter((t) => t.id === `agent:${id}` && t.title === "Work completed");
  check("legacy finish toast: none for the stopped terminal, one for the normal finish (control)",
    legacyFor(D_PREVIEW).length === 0 && legacyFor(D_CONTROL).length === 1,
    JSON.stringify(legacy.map((t) => `${t.id}:${t.title}`)));
  await page.evaluate(() => {
    for (const el of document.querySelectorAll(".toast-work")) el.remove();
  });

  // --- a toast click opens the dropdown ------------------------------------------------
  await page.evaluate(() => {
    document.querySelector(".toast-agent-stop .toast-title")?.click();
  });
  await waitFor(async () => (await dropdown()).open, 3000);
  await sleep(150);
  let dd = await dropdown();
  check("toast click: the dropdown opens, stays open, lifts the bar and fits the viewport",
    dd.open && dd.lifted && dd.inViewport, JSON.stringify({ open: dd.open, lifted: dd.lifted, inViewport: dd.inViewport }));
  check("dropdown: header '5 · Claude sessions stopped' + 'Continue all (4)'",
    dd.headerCount === "5" && dd.header === "Claude sessions stopped" && dd.allLabel === "Continue all (4)" && dd.allDisabled === false,
    JSON.stringify({ headerCount: dd.headerCount, header: dd.header, allLabel: dd.allLabel }));
  check("dropdown: grouped by workspace, the newest stop's first",
    JSON.stringify(dd.groups.map((g) => g.title)) === JSON.stringify(["Billing API", "Docs site"]) &&
      JSON.stringify(dd.groups[0].rows.map((r) => r.id)) === JSON.stringify(["t-billing-3", "t-billing-2", "t-billing-1"]) &&
      JSON.stringify(dd.groups[1].rows.map((r) => r.id)) === JSON.stringify([D_PREVIEW, D_BUILD]),
    JSON.stringify(dd.groups.map((g) => ({ title: g.title, rows: g.rows.map((r) => r.id) }))));
  const rowOf = (state, id) => state.groups.flatMap((g) => g.rows).find((r) => r.id === id) || null;
  check("dropdown: rows name the window ('title | headline', headline, folder) and the reason",
    rowOf(dd, "t-billing-1")?.name === "api server | Fix the invoice export retry" &&
      rowOf(dd, "t-billing-2")?.name === "Migrate billing webhooks to v2" &&
      rowOf(dd, "t-billing-3")?.name === "billing-api" &&
      rowOf(dd, D_BUILD)?.name === "build" &&
      rowOf(dd, "t-billing-1")?.label === "Computer slept" &&
      rowOf(dd, "t-billing-2")?.label === "All Claude accounts on hold (429)" && rowOf(dd, "t-billing-2")?.button?.text === "Continue" &&
      /^12m ago/.test(rowOf(dd, "t-billing-1")?.meta || ""),
    JSON.stringify(dd.groups.flatMap((g) => g.rows).map((r) => [r.name, r.label, r.meta])));
  check("dropdown: the usage-limit row has no Continue and says why; the message is its tooltip",
    rowOf(dd, D_BUILD)?.button === null && rowOf(dd, D_BUILD)?.note === "open it to check" &&
      rowOf(dd, D_BUILD)?.tooltip === limitStop.message && rowOf(dd, "t-billing-1")?.button?.text === "Continue",
    JSON.stringify(rowOf(dd, D_BUILD)));
  check("dropdown: review and dead terminals are not listed",
    !rowOf(dd, "t-review") && !rowOf(dd, "t-dead"), JSON.stringify(dd.groups.flatMap((g) => g.rows).map((r) => r.id)));
  check("dropdown: no row text spills out of its row", dd.groups.flatMap((g) => g.rows).every((r) => !r.clipped));
  await shoot("dropdown", ["#agentStopsDropdown", "#agentStopsWidget"], { pad: 12 });

  // --- Continue all: exactly the continuable rows shown, pending while out --------------
  await page.click("[data-agent-stops-continue-all]");
  await waitFor(() => page.evaluate(() => window.__stopsPosts.length === 1), 3000);
  const post = await page.evaluate(() => ({ ...window.__stopsPosts[0], answer: undefined }));
  const sent = (post.body?.items || []).map((item) => `${item.terminalId}@${item.stopAt}`).sort();
  const expected = [
    `t-billing-1@${sleepStop.at}`,
    `t-billing-2@${accountStop.at}`,
    `t-billing-3@${gatewayStop.at}`,
    `${D_PREVIEW}@${networkStop.at}`,
  ].sort();
  check("Continue all: one JSON POST naming exactly the 4 continuable rows shown, each by its stop",
    post.method === "POST" && /^application\/json/.test(post.type) && JSON.stringify(sent) === JSON.stringify(expected) &&
      Object.keys(post.body || {}).join() === "items",
    JSON.stringify(post));
  dd = await dropdown();
  const pendingIds = dd.groups.flatMap((g) => g.rows).filter((r) => r.pending).map((r) => r.id).sort();
  check("Continue all: those rows are pending and every Continue is disabled while it is out",
    JSON.stringify(pendingIds) === JSON.stringify(["t-billing-1", "t-billing-2", "t-billing-3", D_PREVIEW].sort()) &&
      dd.allDisabled === true && dd.allLabel === "Continuing…" &&
      dd.groups.flatMap((g) => g.rows).every((r) => r.button === null || r.button.disabled),
    JSON.stringify({ pendingIds, allLabel: dd.allLabel }));
  await shoot("pending", ["#agentStopsDropdown", "#agentStopsWidget"], { pad: 12 });

  await page.evaluate(() => {
    window.__stopsPosts[0].answer(200, {
      ok: true,
      results: [
        { terminalId: "t-billing-1", result: "draft" },
        { terminalId: "t-billing-2", result: "continued" },
        { terminalId: "t-billing-3", result: "continued" },
      ],
    });
  });
  // D_PREVIEW has no answer at all: it must read as not sent, never as continued.
  await waitFor(async () => !(await dropdown()).allDisabled, 3000);
  await sleep(200);
  dd = await dropdown();
  const left = dd.groups.flatMap((g) => g.rows);
  check("partial answer: the continued rows leave; the draft row stays with its reason",
    JSON.stringify(left.map((r) => r.id).sort()) === JSON.stringify(["t-billing-1", D_BUILD, D_PREVIEW].sort()) &&
      rowOf(dd, "t-billing-1")?.note === "has a draft — not sent" && rowOf(dd, "t-billing-1")?.button?.disabled === false,
    JSON.stringify(left.map((r) => [r.id, r.note])));
  check("partial answer: a row the server did not answer reads 'couldn't send'",
    rowOf(dd, D_PREVIEW)?.note === "couldn't send", JSON.stringify(rowOf(dd, D_PREVIEW)));
  const summary = (await toasts()).find((t) => /^Continued /.test(t.title));
  check("partial answer: a summary toast 'Continued 2 · 2 skipped'",
    summary?.title === "Continued 2 · 2 skipped" && /has a draft — not sent · 1/.test(summary?.body || ""),
    JSON.stringify(summary));
  // The toast click above consumed the coalesced toast; an answer is not a new
  // stop, so none comes back.
  check("partial answer: the chip counts the 3 left and no stop toast is raised again",
    (await chip()).count === "3" && (await coalesced()).length === 0,
    JSON.stringify({ chip: (await chip()).count, toasts: (await coalesced()).map((t) => t.title) }));
  await shoot("partial", ["#agentStopsDropdown", "#agentStopsWidget"], { pad: 12 });

  // --- the settle window ends on the widget's clock tick --------------------------------
  // t-billing-2 and -3 were continued, but their stops are still there and no
  // summary changes (nothing is pushed): with the dropdown closed, only the
  // widget's own 15s tick can bring them back once the 30s window is over.
  await page.click("#agentStopsToggle");
  await waitFor(async () => !(await dropdown()).open, 3000);
  const settleEvents = await inventoryEvents();
  await shiftClock(31e3);
  const settled = await waitFor(async () => (await chip()).count === "5", 17000, 250);
  const settleSeen = { chip: (await chip()).count, inventories: (await inventoryEvents()) - settleEvents, toasts: (await coalesced()).map((t) => t.title) };
  check("settle window: with the dropdown closed and no inventory, the continued rows whose stops stay come back on the clock tick (5), no toast",
    settled === true && settleSeen.inventories === 0 && settleSeen.toasts.length === 0, JSON.stringify(settleSeen));
  await page.click("#agentStopsToggle");
  await waitFor(async () => (await dropdown()).open, 3000);
  dd = await dropdown();
  check("settle window: those rows read 'continue sent — still stopped'",
    ["t-billing-2", "t-billing-3"].every((id) => rowOf(dd, id)?.note === "continue sent — still stopped"),
    JSON.stringify(["t-billing-2", "t-billing-3"].map((id) => rowOf(dd, id)?.note ?? null)));

  // --- a stop and a finish while the page is hidden ------------------------------------
  // The continued sessions run again, the control finish is reset to running,
  // and t-billing-4 runs: Billing API then shows green (its one finished
  // terminal was seen at load), and this is all delivered while visible.
  if ((await dropdown()).open) {
    await page.click("#agentStopsToggle");
    await waitFor(async () => !(await dropdown()).open, 3000);
  }
  await page.evaluate((docsControl) => {
    const run = () => ({ state: "running", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null });
    window.__stops.inject[docsControl] = { activity: run() };
    window.__stops.fakes = window.__stops.fakes.map((t) =>
      (["t-billing-2", "t-billing-3", "t-billing-4"].includes(t.id) ? { ...t, activity: run() } : t));
    window.__reapplyTerminalInventory?.();
  }, D_CONTROL);
  await sleep(300);
  const groupClasses = (key) => page.evaluate((k) =>
    [...document.querySelectorAll(`[data-terminal-group-key="${k}"]`)].map((el) =>
      [...el.classList].filter((c) => c.startsWith("report-ai-")).join(" ")), key);
  const tickTimer = async () => {
    const res = await fetch(`http://127.0.0.1:${harness.port}/api/diagnostics`);
    return ((await res.json()).timers || []).find((t) => t.name === "events terminals") || null;
  };
  const beforeHide = { chip: (await chip()).count, billing: await groupClasses(billing.id), timer: Boolean(await tickTimer()) };
  check("before hiding: 3 stops, Billing API breathes green, the server's 1 s events tick runs",
    beforeHide.chip === "3" && beforeHide.billing.length > 0 && beforeHide.billing.every((c) => c === "report-ai-running") && beforeHide.timer,
    JSON.stringify(beforeHide));
  const steady = { gets: await getsSince(steadyFrom), forS: Math.round(((await pageNow()) - steadyFrom - 31e3) / 1000) };
  check("socket up: no GET /api/terminals since the baseline (the 5 s fallback poll stopped at `ready`)",
    steady.gets.length === 0 && steady.forS >= 10, JSON.stringify(steady));

  // Page clock marks: frames and sent messages are stamped in page time.
  const markAt = await page.evaluate(() => Date.now());
  const hider = await browser.newPage();
  await hider.bringToFront();
  const hiddenNow = await waitFor(() => page.evaluate(() => document.visibilityState === "hidden"), 4000);
  await sleep(300);
  const sentHidden = await page.evaluate((t0) =>
    window.__eventsLog.sent.filter((m) => m.at >= t0 && m.type === "visibility").map((m) => m.hidden), markAt);
  check("hidden: another tab in front hides the page, and the FE tells the events socket (visibility hidden)",
    hiddenNow === true && JSON.stringify(sentHidden) === "[true]", JSON.stringify({ hiddenNow, sentHidden }));
  // While hidden: a stop and a normal finish (injected), and a real terminal
  // the server creates (a change it would push to a visible tab within ~1 s).
  const hiddenStop = { ...stop("gateway", "Gateway error", true, 0, "API Error: 502 Inference connection failed"), at: new Date().toISOString() };
  await page.evaluate(({ docsControl, s }) => {
    const fin = (st) => ({ state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null, ...(st ? { stop: st } : {}) });
    window.__stops.inject[docsControl] = { activity: fin(null) };
    window.__stops.fakes = window.__stops.fakes.map((t) => (t.id === "t-billing-4" ? { ...t, activity: fin(s) } : t));
  }, { docsControl: D_CONTROL, s: hiddenStop });
  const extra = (await harness.createTerminal({ cols: 80, rows: 24 })).id;
  await sleep(2500);
  const returnStart = await page.evaluate(() => Date.now());
  const whileHidden = await page.evaluate((t0) => ({
    frames: window.__eventsLog.frames.filter((f) => f.at >= t0),
    count: document.querySelector("#agentStopsCount")?.textContent || "",
  }), markAt);
  const hiddenTimer = await tickTimer();
  const hiddenGets = await getsSince(markAt);
  check("hidden: no terminals frame arrives (not even for the terminal the server created), the 1 s tick stops, no GET either",
    whileHidden.frames.length === 0 && hiddenTimer === null && hiddenGets.length === 0,
    JSON.stringify({ frames: whileHidden.frames, timer: hiddenTimer, gets: hiddenGets }));
  check("hidden: the chip still counts 3 (nothing applied while hidden)", whileHidden.count === "3", whileHidden.count);

  await page.bringToFront();
  await waitFor(() => page.evaluate((t0) => window.__eventsLog.frames.some((f) => f.at >= t0), returnStart), 6000);
  await waitFor(async () => (await chip()).count === "4", 4000);
  const onReturn = await page.evaluate((t0) => ({
    frames: window.__eventsLog.frames.filter((f) => f.at >= t0),
    sent: window.__eventsLog.sent.filter((m) => m.at >= t0 && m.type === "visibility").map((m) => m.hidden),
    active: document.visibilityState === "visible" && document.hasFocus(),
  }), returnStart);
  const backChip = await chip();
  check("visible again: the FE says so and the server's first frame is a full one carrying the new terminal",
    JSON.stringify(onReturn.sent) === "[false]" && onReturn.frames[0]?.full === true && onReturn.frames[0].ids.includes(extra),
    JSON.stringify(onReturn));
  check("visible again: the chip counts the stop made while hidden (4), and no stop toast is raised",
    backChip.count === "4" && (await coalesced()).length === 0, JSON.stringify({ chip: backChip.count, toasts: (await coalesced()).map((t) => t.title) }));
  await page.click("#agentStopsToggle");
  await waitFor(async () => (await dropdown()).open, 3000);
  const listed = rowOf(await dropdown(), "t-billing-4");
  check("visible again: the hidden stop is listed with its reason", listed?.label === "Gateway error" && listed?.button?.text === "Continue",
    JSON.stringify(listed));
  // The open dropdown's ages follow the clock with no summary change: moved 5
  // minutes on, "just now" must read "5m ago" by the next tick (<= 15 s).
  const tickEvents = await inventoryEvents();
  await shiftClock(5 * MIN);
  check("visible again: Billing API keeps the unseen finish (not acknowledged by the resync)",
    (await groupClasses(billing.id)).some((c) => c.split(" ").includes("report-ai-finished")),
    JSON.stringify(await groupClasses(billing.id)));
  // The legacy finish toast debounces 8s; the page is active, so a finish
  // applied as news would toast by now (the control above did).
  await sleep(9500);
  const late = await toasts();
  const stillActive = await page.evaluate(() => document.visibilityState === "visible" && document.hasFocus());
  check("visible again: the finish made while hidden raises no 'Work completed' toast (page active throughout)",
    onReturn.active && stillActive && !late.some((t) => t.title === "Work completed") && !late.some((t) => /^Claude stopped in /.test(t.title)),
    JSON.stringify({ active: onReturn.active, stillActive, toasts: late.map((t) => `${t.id}:${t.title}`) }));
  const aged = await waitFor(async () => /^5m ago/.test(rowOf(await dropdown(), "t-billing-4")?.meta || ""), 8000, 250);
  const agedSeen = { meta: rowOf(await dropdown(), "t-billing-4")?.meta, was: listed?.meta, inventories: (await inventoryEvents()) - tickEvents };
  check("open dropdown: a row's age follows the clock on the widget's tick, with no inventory meanwhile ('just now' -> '5m ago')",
    aged === true && agedSeen.was === "just now" && agedSeen.inventories === 0, JSON.stringify(agedSeen));
  await hider.close().catch(() => {});
  await page.bringToFront();
  // The row click below opens from the dropdown, left open here as before.

  // --- a reconnect's full frame is a quiet baseline ---------------------------------------
  // A stop made just before the events socket drops reaches the page only on
  // the reconnect's full frame (no delta can carry it: the change is in page
  // memory): it counts, and raises no toast, as a hidden tab's return.
  const reconnectStop = { ...stop("network", "Connection lost", true, 0, "API Error: Connection lost mid-response"), at: new Date().toISOString() };
  const dropMark = await pageNow();
  const beforeDrop = (await chip()).count;
  await page.evaluate((s) => {
    const fin = { state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null, stop: s };
    window.__stops.fakes = window.__stops.fakes.map((t) => (t.id === "t-billing-2" ? { ...t, activity: fin } : t));
    window.__dropEvents();
  }, reconnectStop);
  await waitFor(() => page.evaluate((t0) => window.__eventsLog.frames.some((f) => f.at >= t0 && f.full), dropMark), 6000);
  await waitFor(async () => (await chip()).count === "5", 3000);
  const reconnected = await page.evaluate((t0) => ({
    sockets: window.__eventsLog.created.filter((c) => c.at >= t0).length,
    frames: window.__eventsLog.frames.filter((f) => f.at >= t0).map((f) => f.full),
  }), dropMark);
  check("reconnect: a new events socket, whose first frame is a full one (seq resets with the socket)",
    reconnected.sockets === 1 && reconnected.frames[0] === true, JSON.stringify(reconnected));
  check("reconnect: the stop made before it counts (4 -> 5), and no stop toast is raised",
    beforeDrop === "4" && (await chip()).count === "5" && (await coalesced()).length === 0,
    JSON.stringify({ before: beforeDrop, chip: (await chip()).count, toasts: (await coalesced()).map((t) => t.title) }));

  // --- the events socket down: the 5 s fallback poll carries the inventory ---------------
  // Every reconnect is refused (the upgrade router destroys an unknown path)
  // while the server stays up. A stop made then arrives through GET
  // /api/terminals, applied as news (one coalesced toast: the page is
  // visible); once a socket gets `ready`, the polling stops.
  const fallbackStop = { ...stop("server", "API error", true, 0, "API Error: 500 Internal server error"), at: new Date().toISOString() };
  const downMark = await pageNow();
  await page.evaluate((s) => {
    window.__refuseEvents = true;
    window.__dropEvents();
    const fin = { state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null, stop: s };
    window.__stops.fakes = window.__stops.fakes.map((t) => (t.id === "t-billing-3" ? { ...t, activity: fin } : t));
  }, fallbackStop);
  const polled = await waitFor(async () => (await chip()).count === "6", 7500, 100);
  const polledAt = await pageNow();
  check("socket down: the stop made meanwhile reaches the chip through the fallback poll (5 -> 6), one coalesced toast",
    polled === true && (await coalesced()).length === 1 && (await coalesced())[0]?.title === "Claude stopped in 6 sessions",
    JSON.stringify({ chip: (await chip()).count, afterMs: polledAt - downMark, toasts: (await coalesced()).map((t) => t.title) }));
  await waitFor(async () => (await getsSince(downMark)).length >= 2, 7000, 200);
  const downGets = (await getsSince(downMark)).map((g) => g.at - downMark);
  const downFrames = await page.evaluate((t0) => window.__eventsLog.frames.filter((f) => f.at >= t0).length, downMark);
  const gap = downGets[1] - downGets[0];
  check("socket down: GET /api/terminals every ~5 s (first ~5 s after the drop), no terminals frame meanwhile",
    downGets.length >= 2 && downGets[0] >= 4000 && downGets[0] <= 7000 && gap >= 4000 && gap <= 7000 && downFrames === 0,
    JSON.stringify({ gets: downGets, frames: downFrames }));
  await page.evaluate(() => {
    window.__refuseEvents = false;
  });
  const backReady = await waitFor(() => page.evaluate((t0) => window.__eventsLog.ready.some((r) => r.at >= t0), downMark), 9000, 100);
  const upAt = await page.evaluate((t0) => window.__eventsLog.ready.find((r) => r.at >= t0)?.at ?? null, downMark);
  await sleep(6500);
  const upGets = upAt ? await getsSince(upAt + 50) : null;
  check("socket back: `ready` stops the fallback poll (no GET /api/terminals in the 6.5 s after it)",
    backReady === true && Array.isArray(upGets) && upGets.length === 0,
    JSON.stringify({ backReady, upAfterMs: upAt && upAt - downMark, gets: upGets }));
  await page.evaluate(() => {
    for (const el of document.querySelectorAll(".toast-agent-stop")) el.remove();
  });

  // --- an older server: no events socket, the 1.5 s poll -------------------------------
  // A page whose /api/config has no `eventsSocket` (a server before 5.18), and
  // no probe transform either: the patched GET alone injects, as on such a server.
  const mainPage = page;
  page = await browser.newPage();
  page.on("pageerror", (error) => pageErrors.push(`old-server: ${error.message}`));
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluateOnNewDocument(initStopsPage, { fx: fixture, mode: { transform: false, oldServer: true } });
  await page.bringToFront();
  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await waitFor(async () => (await chip()).count === "3" && !(await chip()).hidden, 8000);
  await sleep(1600); // past the workspace load's own read
  const oldFrom = await pageNow();
  await sleep(5000);
  const oldGets = (await getsSince(oldFrom)).map((g) => g.at);
  const oldGaps = oldGets.slice(1).map((at, i) => at - oldGets[i]);
  const oldLoad = await page.evaluate(async () => {
    const { workspaceSlice, terminalsSlice } = await import("/js/core/state.js");
    return {
      eventsSocket: workspaceSlice.get().config.eventsSocket ?? null,
      transform: typeof window.__terminalInventoryTransform,
      sockets: window.__eventsLog.created.length,
      baseline: terminalsSlice.get().terminalActivityBaselineComplete === true,
    };
  });
  check("old server: no eventsSocket in its config, no transform, and no /api/events/socket WebSocket is constructed",
    oldLoad.eventsSocket === null && oldLoad.transform === "undefined" && oldLoad.sockets === 0, JSON.stringify(oldLoad));
  check("old server: GET /api/terminals every ~1.5 s",
    oldGets.length >= 3 && oldGaps.every((g) => g >= 1000 && g <= 2600), JSON.stringify({ gaps: oldGaps }));
  check("old server: the first poll is the silent baseline (3 stops, no toast)",
    oldLoad.baseline && (await chip()).count === "3" && (await coalesced()).length === 0,
    JSON.stringify({ chip: (await chip()).count, toasts: (await coalesced()).map((t) => t.title) }));
  await page.evaluate((s) => {
    const fin = { state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null, stop: s };
    window.__stops.fakes = window.__stops.fakes.map((t) => (t.id === "t-billing-3" ? { ...t, activity: fin } : t));
  }, fallbackStop);
  await waitFor(async () => (await chip()).count === "4", 4000);
  await sleep(1700); // one more poll of the same rows: no second toast
  const oldRaised = await coalesced();
  check("old server: a new stop the poll delivers raises exactly one coalesced toast",
    (await chip()).count === "4" && oldRaised.length === 1 && oldRaised[0].title === "Claude stopped in 4 sessions",
    JSON.stringify({ chip: (await chip()).count, toasts: oldRaised.map((t) => t.title) }));
  await page.close().catch(() => {});

  // --- a tab hidden before its first pushed frame -----------------------------------------
  // It loads visible with its events socket refused, so no frame comes; its
  // baseline is the workspace load's GET ("workspace read"), or, when that
  // read fails, the read its turn hidden takes ("hidden read", well before the
  // 5 s fallback poll's first tick). Hidden, with every GET now refused, it
  // gets a finish and then its socket (no frame while hidden); the frame on its
  // return must not acknowledge that finish as the page's first inventory.
  for (const variant of ["workspace read", "hidden read"]) {
    page = await browser.newPage();
    page.on("pageerror", (error) => pageErrors.push(`early-hidden: ${error.message}`));
    await page.setViewport({ width: 1440, height: 900 });
    await page.evaluateOnNewDocument(initStopsPage, {
      fx: fixture, mode: { refuseEvents: true, failGets: variant === "hidden read" ? 1 : 0 },
    });
    await page.bringToFront();
    await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
    const early = page;
    const baselined = () => early.evaluate(async () => (await import("/js/core/state.js")).terminalsSlice.get().terminalActivityBaselineComplete === true);
    let visibleBaseline = false;
    if (variant === "workspace read") {
      visibleBaseline = (await waitFor(baselined, 6000, 50)) === true;
    } else {
      await waitFor(() => early.evaluate(() => window.__terminalsGets.length >= 1), 6000, 50);
      await sleep(200);
      visibleBaseline = await baselined();
    }
    const startAt = await early.evaluate(() => window.__eventsLog.created[0]?.at ?? null);
    const earlyLoad = {
      visibleBaseline,
      frames: await early.evaluate(() => window.__eventsLog.frames.length),
      refused: await early.evaluate(() => window.__eventsLog.created.every((c) => c.refused)),
    };
    const hiddenAt = await early.evaluate(() => Date.now());
    page = mainPage;
    await page.bringToFront();
    await waitFor(() => early.evaluate(() => document.visibilityState === "hidden"), 4000, 50);
    const hiddenBaseline = (await waitFor(baselined, 2500, 50)) === true;
    const earlyHiddenAt = await early.evaluate(() => {
      window.__failTerminalsGets = Infinity;
      const fin = { state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null };
      window.__stops.fakes = window.__stops.fakes.map((t) => (t.id === "t-billing-3" ? { ...t, activity: fin } : t));
      window.__refuseEvents = false;
      return Date.now();
    });
    const baselineGets = await early.evaluate((t0) => window.__terminalsGets.filter((g) => g.at >= t0 && !g.failed).map((g) => g.at - t0), hiddenAt);
    const earlyReady = await waitFor(() => early.evaluate((t0) => window.__eventsLog.ready.some((r) => r.at >= t0), earlyHiddenAt), 9000, 100);
    await sleep(500);
    const earlyHidden = await early.evaluate(() => ({ hidden: document.visibilityState === "hidden", frames: window.__eventsLog.frames.length }));
    page = early;
    const billingAtHide = await groupClasses(billing.id);
    const loadedRight = variant === "workspace read"
      ? earlyLoad.visibleBaseline
      // The hidden read: no baseline while visible, then one GET answered soon
      // after the turn hidden and before the fallback poll could have run.
      : !earlyLoad.visibleBaseline && hiddenBaseline && baselineGets.length === 1 && baselineGets[0] < 1500 &&
        startAt !== null && hiddenAt + baselineGets[0] < startAt + 4500;
    check(`early hidden (${variant}): loaded visible with no frame (socket refused); the baseline from the ${variant}; hidden, its socket opens and sends no frame`,
      loadedRight && earlyLoad.frames === 0 && earlyLoad.refused && billingAtHide.length > 0 &&
        billingAtHide.every((c) => c === "report-ai-running") && earlyReady === true && earlyHidden.hidden && earlyHidden.frames === 0,
      JSON.stringify({ earlyLoad, hiddenBaseline, baselineGets, sinceStart: startAt && hiddenAt - startAt, billingAtHide, earlyReady, earlyHidden }));
    await page.bringToFront();
    await waitFor(() => page.evaluate(() => window.__eventsLog.frames.some((f) => f.full)), 6000);
    await waitFor(async () => (await groupClasses(billing.id)).some((c) => c.split(" ").includes("report-ai-finished")), 3000);
    const earlyBack = { frames: await page.evaluate(() => window.__eventsLog.frames.map((f) => f.full)), billing: await groupClasses(billing.id) };
    check(`early hidden (${variant}): on its return the first (full) frame keeps the finish made while hidden (Billing API unseen-finished)`,
      earlyBack.frames[0] === true && earlyBack.billing.some((c) => c.split(" ").includes("report-ai-finished")),
      JSON.stringify(earlyBack));
    await page.close().catch(() => {});
    page = mainPage;
    await page.bringToFront();
  }

  // --- a row click lands on its terminal's workspace ------------------------------------
  await page.evaluate((id) => {
    document.querySelector(`#agentStopsDropdown .agent-stops-row[data-terminal-id="${id}"] .chip-notif-title`)?.click();
  }, D_BUILD);
  const landed = await waitFor(async () => (await activeKey()) === docsWs.id, 8000);
  const after = await dropdown();
  check("row click: the dropdown closes and the Docs site workspace opens on that terminal",
    landed === true && !after.open && !after.lifted,
    JSON.stringify({ active: await activeKey(), docs: docsWs.id, billing: billing.id, open: after.open }));
  await waitFor(
    () => page.evaluate((id) => window.__terminals?.().activeWindow === `terminal:${id.slice(0, 8)}`, D_BUILD),
    6000,
  );
  check("row click: the named terminal is the active window",
    await page.evaluate((id) => window.__terminals?.().activeWindow === `terminal:${id.slice(0, 8)}`, D_BUILD),
    await page.evaluate(() => window.__terminals?.().activeWindow));

  // --- a tab LOADED hidden reads its baseline at load --------------------------------
  // It gets no frame until it shows, so it reads GET /api/terminals, as the
  // first poll did: a finish after that load stays unseen (colored) on the
  // turn visible instead of being absorbed by the first-inventory baseline.
  // Its first two reads (that one and the workspace load's) answer 503: the
  // baseline read retries 1.5 s later until one lands.
  const cold = await browser.newPage();
  cold.on("pageerror", (error) => pageErrors.push(`cold: ${error.message}`));
  await cold.setViewport({ width: 1440, height: 900 });
  await cold.evaluateOnNewDocument((billingFake) => {
    window.__coldBilling = billingFake;
    window.__terminalInventoryTransform = (terminals) =>
      [...terminals.filter((t) => t.id !== window.__coldBilling.id), { ...window.__coldBilling }];
    window.__coldFrames = [];
    const NativeWebSocket = window.WebSocket;
    function ColdWebSocket(socketUrl, protocols) {
      const socket = protocols === undefined ? new NativeWebSocket(socketUrl) : new NativeWebSocket(socketUrl, protocols);
      if (new URL(String(socketUrl), location.href).pathname === "/api/events/socket") {
        socket.addEventListener("message", (event) => {
          try {
            const m = JSON.parse(event.data);
            if (m.type === "terminals") window.__coldFrames.push({ at: Date.now(), full: m.full === true });
          } catch {
            /* not JSON */
          }
        });
      }
      return socket;
    }
    Object.setPrototypeOf(ColdWebSocket, NativeWebSocket);
    ColdWebSocket.prototype = NativeWebSocket.prototype;
    Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: ColdWebSocket });
    window.__coldGets = [];
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const target = new URL(typeof input === "string" ? input : input?.url || String(input), location.href);
      if (target.pathname === "/api/terminals" && String(init?.method || "GET").toUpperCase() === "GET") {
        const failed = window.__coldGets.length < 2;
        window.__coldGets.push({ at: Date.now(), failed });
        if (failed) {
          return Promise.resolve(new Response(JSON.stringify({ error: "probe: refused" }), {
            status: 503, headers: { "content-type": "application/json" },
          }));
        }
      }
      return realFetch(input, init);
    };
  }, fake("t-billing-3", running()));
  await page.bringToFront();
  await cold.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await cold.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  const coldClasses = (key) => cold.evaluate((k) =>
    [...document.querySelectorAll(`[data-terminal-group-key="${k}"]`)].map((el) =>
      [...el.classList].filter((c) => c.startsWith("report-ai-")).join(" ")), key);
  await waitFor(async () => (await coldClasses(billing.id)).some((c) => c.split(" ").includes("report-ai-running")), 6000);
  await sleep(1500);
  const coldLoad = await cold.evaluate(async () => ({
    hidden: document.visibilityState === "hidden",
    frames: window.__coldFrames.length,
    baseline: (await import("/js/core/state.js")).terminalsSlice.get().terminalActivityBaselineComplete === true,
    active: (await import("/js/core/state.js")).workspaceSlice.get().activeWorkspaceKey,
    gets: window.__coldGets.map((g) => ({ afterMs: g.at - window.__coldGets[0].at, failed: g.failed })),
  }));
  const coldBilling = await coldClasses(billing.id);
  check("hidden load: a tab opened behind another loads hidden, gets no frame, and has its baseline (Billing API running)",
    coldLoad.hidden && coldLoad.frames === 0 && coldLoad.baseline && coldLoad.active !== billing.id &&
      coldBilling.length > 0 && coldBilling.every((c) => c === "report-ai-running"),
    JSON.stringify({ ...coldLoad, billing: coldBilling }));
  check("hidden load: both first reads failed (503) and a retry ~1.5 s later took the baseline",
    coldLoad.gets.length >= 3 && coldLoad.gets[0].failed && coldLoad.gets[1].failed && !coldLoad.gets[2].failed &&
      coldLoad.gets[2].afterMs >= 1200, JSON.stringify(coldLoad.gets));
  await cold.evaluate(() => {
    window.__coldBilling = { ...window.__coldBilling, activity: { state: "finished", kind: "claude", command: "claude", updatedAt: new Date().toISOString(), pulseUntil: null } };
  });
  const coldShown = await cold.evaluate(() => Date.now());
  await cold.bringToFront();
  await waitFor(() => cold.evaluate((t0) => window.__coldFrames.some((f) => f.at >= t0), coldShown), 6000);
  await waitFor(async () => (await coldClasses(billing.id)).some((c) => c.split(" ").includes("report-ai-finished")), 3000);
  const coldBack = { frames: await cold.evaluate(() => window.__coldFrames), billing: await coldClasses(billing.id) };
  check("hidden load: on showing, the first frame is full and Billing API keeps the finish made after the load (unseen)",
    coldBack.frames[0]?.full === true && coldBack.billing.some((c) => c.split(" ").includes("report-ai-finished")),
    JSON.stringify(coldBack));
  await cold.close().catch(() => {});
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

finish("probe-agent-stops-browser");
