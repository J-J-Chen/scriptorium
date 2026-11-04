#!/usr/bin/env node
// The Reviews PAGE (#reviewsView) in headless Chrome: its queue column, its own
// master+stack pool of review session terminals, Normal/Insert modes, the
// Verdict menu and the single-router key wiring (o / O, the picker, the Linear
// Inbox and a workspace terminal in edit mode must never open it).
//
// Usage: node scripts/probe-reviews-page-browser.mjs [--contract] [--shots <dir>]
//   (default)   REAL-SERVER MODE: the real review service (REPORT_VIEWER_PR_REVIEWS=1)
//               over the fake gh's queue scenario and the fake Codex
//               (scripts/fixtures/pr-reviews-real-server.mjs). o opens the page
//               and its rows match the server's snapshot; ⏎ on a NEW card
//               launches a real review session in the mapped repository folder;
//               the launch turn ends on Codex's real Stop hook → READY; i / Esc
//               never type into Codex; f → 1 pastes the user's Approve phrase
//               (bracketed paste, then a separate Enter); POSTING until the fake
//               GitHub shows their review, then Shift+R reads it back as
//               APPROVED ✓. The review terminal makes no agent:<id> card and no
//               WAKE hot item, and the fake gh only ever saw GET reads.
//   --contract  serve the frozen contract snapshot (scripts/fixtures/
//               pr-reviews-contract.mjs) through request interception, with every
//               opened session backed by a REAL isolated terminal, so sockets,
//               Insert-mode input and restart-in-place are exercised end to end
//               (loading / identity-less / turned-off snapshots are swapped in
//               under open windows, which must survive them).
//   --shots     also write headless screenshots of the page, the head-moved
//               Verdict menu and the hover card into <dir>.
// Both modes boot with SCRIPTORIUM_BROWSER_SCROLLBACK (5.20a): the workspace
// terminal's xterm (js/terminals.js) and each review session's
// (pr-review-terminal.js) keep exactly the served /api/config terminalScrollback;
// the contract mode also builds a review xterm under a config without the field
// (an older server), which must get 50000 rows.
//
// Isolation: own server (probe-lib), own fixture dir, the fake gh only
// (REPORT_VIEWER_PR_REVIEWS_GH), any gh run by name taken by a refusing stub
// first on PATH (on macOS the real gh is off that PATH too). In --contract
// mode every write the page makes to /api/pr-reviews is answered here and no
// coding agent is launched, and the pr-reviews plugin's client and stylesheet
// are served from this checkout (its server runs the plugin off: 3.16,
// scripts/fixtures/pr-reviews-plugin-assets.mjs); the real-server mode
// launches only the fake Codex. Teardown kills by every temp dir.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";
import { bootReviewsRealServer, hexOf } from "./fixtures/pr-reviews-real-server.mjs";
import { prReviewsPluginAsset } from "./fixtures/pr-reviews-plugin-assets.mjs";
import {
  CLEANUP_EXAMPLES,
  CLIENT_REQUEST_ID_PATTERN,
  RUN_VARIANTS,
  SNAPSHOT_EXAMPLE,
  SNAPSHOT_VARIANTS,
  cloneContract,
} from "./fixtures/pr-reviews-contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GH = path.join(HERE, "fixtures", "fake-gh-pr-reviews.mjs");
const argv = process.argv.slice(2);
const CONTRACT = argv.includes("--contract");
const shotsAt = argv.indexOf("--shots");
const SHOTS = shotsAt >= 0 ? path.resolve(argv[shotsAt + 1] || "") : "";
// Neither the 50000 fallback nor the schema default, so a hard-coded depth fails.
const BROWSER_SCROLLBACK = 24000;
const XTERM_SITES = { workspace: "js/terminals.js", review: "plugins/pr-reviews/client/legacy/pr-review-terminal.js" };

// Reaped: the fake gh and the contract mode's terminals run in it.
const fixtureDir = tmpDir("reviews-page", { reap: true });
const binDir = path.join(fixtureDir, "bin");
fs.mkdirSync(binDir);
// The real gh and node both live in /opt/homebrew/bin on macOS: expose node
// alone. On Linux the real gh is /usr/bin/gh, a dir the server needs, so a
// refusing stub ahead of it takes any `gh` resolved by name (as
// pr-reviews-real-server.mjs's does): it records the attempt and fails.
fs.symlinkSync(process.execPath, path.join(binDir, "node"));
const stubGh = path.join(binDir, "gh");
const realGhAttempts = path.join(fixtureDir, "real-gh-attempts.log");
fs.writeFileSync(stubGh, `#!/bin/sh\necho "$*" >> ${JSON.stringify(realGhAttempts)}\necho 'reviews probe: the real gh is forbidden' >&2\nexit 97\n`, { mode: 0o755 });
const scrubbedPath = `${binDir}:/usr/bin:/bin`;
const ghLog = path.join(fixtureDir, "gh.log");
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const REPO = "acme/app";
const errors = [];
const posts = []; // {path, body} for every /api/pr-reviews write
const acks = []; // /api/notifications/ack bodies
const linearOpens = [];
const sockets = new Map(); // CDP requestId → {terminalId, frames, closed}
let harness = null;
let browser = null;
let page = null;

function pkillFixture() {
  spawnSync("pkill", ["-f", fixtureDir], { stdio: "ignore" });
}

// A `gh` run by name on the server's PATH reaches only the refusing `stub`: it
// is the first gh there, and on darwin the only one. Linux keeps /usr/bin on
// that PATH, so its real gh stays listed, behind the stub.
function checkGhStubbed(serverPath, stub) {
  const hits = spawnSync("/usr/bin/which", ["-a", "gh"], { env: { PATH: serverPath }, encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
  if (process.platform === "darwin") {
    check("the only gh on the server's PATH is the probe's refusing stub", hits.length === 1 && hits[0] === stub, hits.join(" "));
  } else {
    console.log(`  (${process.platform}: the system gh stays on the server's PATH behind the stub; "the only gh" is checked on darwin)`);
    check("the first gh on the server's PATH is the probe's refusing stub", hits[0] === stub, hits.join(" "));
  }
}

async function serverPost(route, body) {
  const response = await fetch(`http://127.0.0.1:${harness.port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(`${route} → ${response.status} ${JSON.stringify(value)}`);
  return value;
}

async function createTerminal(extra = {}) {
  return (await serverPost("/api/terminals", { cols: 100, rows: 24, ...extra })).terminal;
}

async function press(key, { shift = false } = {}) {
  if (shift) await page.keyboard.down("Shift");
  await page.keyboard.press(key);
  if (shift) await page.keyboard.up("Shift");
}

// Record a passing check when `fn` becomes truthy in the page, a failing one
// (with the page state) when it does not within the timeout.
async function expectPage(name, fn, arg, timeout = 8000) {
  try {
    await page.waitForFunction(fn, { timeout }, arg);
    check(name, true);
    return true;
  } catch (error) {
    check(name, false, `${error.message.split("\n")[0]} · ${JSON.stringify(await pageState().catch(() => null))}`);
    return false;
  }
}

function pageState() {
  return page.evaluate(() => {
    const view = document.querySelector("#reviewsView");
    const active = document.activeElement;
    return {
      open: view ? !view.hidden : null,
      mode: view?.dataset.mode,
      active: active?.id || active?.className || active?.tagName,
      selected: document.querySelector(".reviews-row.is-current")?.dataset.key || null,
      windows: [...document.querySelectorAll(".reviews-window")].map((el) => el.dataset.runId.slice(7, 15)),
      menu: document.querySelector(".reviews-menu")?.textContent.slice(0, 120) || null,
    };
  });
}

function framesFor(terminalId) {
  return [...sockets.values()].filter((entry) => entry.terminalId === terminalId).flatMap((entry) => entry.frames);
}

// Before the vendored xterm script defines window.Terminal: record each xterm
// the page builds, with the depth xterm took and the module whose code built
// it (from the constructing stack).
function recordXtermDepths() {
  const built = [];
  window.__xtermBuilt = built;
  let wrapped;
  Object.defineProperty(window, "Terminal", {
    configurable: true,
    enumerable: true,
    get: () => wrapped,
    set(Native) {
      wrapped = typeof Native !== "function" ? Native : new Proxy(Native, {
        construct(target, args, newTarget) {
          const terminal = Reflect.construct(target, args, newTarget);
          const stack = new Error("xterm built").stack || "";
          const site = /\/(js\/terminals\.js|plugins\/[\w-]+\/client\/[\w./-]+?\.js)/.exec(stack)?.[1] || "unknown";
          built.push({ site, scrollback: terminal.options.scrollback });
          return terminal;
        },
      });
    },
  });
}

// 5.20a: /api/config serves the boot's SCRIPTORIUM_BROWSER_SCROLLBACK, and the
// workspace and review xterms built so far all keep that many rows.
async function checkXtermDepths(base) {
  const served = await (await fetch(`${base}/api/config`)).json().then((config) => config.terminalScrollback, () => null);
  const built = await page.evaluate(() => window.__xtermBuilt || []);
  const of = (site) => built.filter((entry) => entry.site === site);
  check("5.20a: /api/config serves SCRIPTORIUM_BROWSER_SCROLLBACK as terminalScrollback", served === BROWSER_SCROLLBACK, String(served));
  for (const [name, site] of Object.entries(XTERM_SITES)) {
    check(`5.20a: the ${name} xterm (${site}) keeps the served ${BROWSER_SCROLLBACK} rows`,
      of(site).length > 0 && of(site).every((entry) => entry.scrollback === BROWSER_SCROLLBACK), JSON.stringify(built));
  }
}

// 5.20a: a page whose config lacks terminalScrollback (one loaded from an older
// server) still builds a review xterm, with 50000 rows: xterm throws on an
// undefined depth, so only the `?? 50000` fallback builds it. Off screen, on a
// terminal id no server has, disposed at once: no review session gains a viewer.
async function checkReviewXtermFallback() {
  const result = await page.evaluate(async (site) => {
    const { workspaceSlice } = await import("/js/core/state.js");
    const { attachReviewTerminal } = await import("/plugins/pr-reviews/client/legacy/pr-review-terminal.js");
    const served = workspaceSlice.get().config;
    const { terminalScrollback: _served, ...older } = served;
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;left:-10000px;top:0;width:640px;height:320px";
    document.body.append(host);
    const before = window.__xtermBuilt.length;
    let error = null;
    workspaceSlice.set({ config: older });
    try {
      attachReviewTerminal(host, "term_probe_older_server").dispose();
    } catch (caught) {
      error = String(caught);
    } finally {
      workspaceSlice.set({ config: served });
      host.remove();
    }
    return { built: window.__xtermBuilt.slice(before), error, restored: workspaceSlice.get().config?.terminalScrollback };
  }, XTERM_SITES.review);
  check(`5.20a: a config without terminalScrollback (an older server) builds the review xterm (${XTERM_SITES.review}) with 50000 rows`,
    result.error === null && result.built.length === 1 && result.built[0].site === XTERM_SITES.review
      && result.built[0].scrollback === 50000 && result.restored === BROWSER_SCROLLBACK, JSON.stringify(result));
}

// Every terminal WebSocket the page opens (window.__probeSockets) and, through
// CDP, every JSON frame it sends (framesFor) — what the page typed, per terminal.
async function captureTerminalSockets() {
  await page.evaluateOnNewDocument(recordXtermDepths);
  await page.evaluateOnNewDocument(() => {
    const NativeWebSocket = window.WebSocket;
    window.__probeSockets = [];
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) {
        super(...args);
        if (String(args[0]).includes("/api/terminals/")) window.__probeSockets.push(this);
      }
    };
  });
  const cdp = await page.createCDPSession();
  await cdp.send("Network.enable");
  cdp.on("Network.webSocketCreated", ({ requestId, url }) => {
    const match = /\/api\/terminals\/([^/?]+)\/socket/u.exec(url);
    if (match) sockets.set(requestId, { terminalId: decodeURIComponent(match[1]), url, frames: [], closed: false });
  });
  cdp.on("Network.webSocketFrameSent", ({ requestId, response }) => {
    const entry = sockets.get(requestId);
    if (!entry) return;
    try {
      entry.frames.push(JSON.parse(response.payloadData));
    } catch {
      /* not a JSON frame */
    }
  });
  cdp.on("Network.webSocketClosed", ({ requestId }) => {
    const entry = sockets.get(requestId);
    if (entry) entry.closed = true;
  });
}

function postsTo(suffix) {
  return posts.filter((entry) => entry.path.endsWith(suffix));
}

async function settle(ms = 300) {
  await sleep(ms);
}

// Queue rows re-render when the snapshot changes: retry a click that raced one.
async function clickFresh(selector) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await page.click(selector);
      return;
    } catch (error) {
      if (attempt >= 3 || !/detached/u.test(error.message)) throw error;
      await sleep(50);
    }
  }
}

// A send in flight blocks the Verdict button until its response lands.
async function waitSendSettled(selector) {
  await page.waitForFunction((windowSel) => {
    const button = document.querySelector(`${windowSel} [data-act="verdict"]`);
    return button && !button.classList.contains("is-blocked");
  }, { timeout: 8000 }, selector);
}

// The contract snapshot, with every opened run's session remapped onto a real
// isolated terminal (the contract's terminal ids are placeholders).
const snapshot = cloneContract(SNAPSHOT_EXAMPLE);
const cardOf = (number, repository = REPO) => snapshot.cards.find((card) => card.number === number && (number === 41 || card.repository === repository));
const runOf = (number) => cardOf(number).run;
function currentSnapshot() {
  return { ...snapshot, updatedAt: new Date(Date.now() - 12_000).toISOString() };
}
// A degraded snapshot (loading, signed out, turned off) served instead while set.
let snapshotOverride = null;
// The pr-reviews plugin's state the intercepted /api/config lists (3.15), the
// integrations.prReviews.enabled it lists (2.9c), and whether every
// /api/pr-reviews* answers the host's 503 stub (checked before the page-memory
// handlers), with what the page asked meanwhile (assets: the plugin's client
// and stylesheet files, 3.16).
let pluginState = "on";
let reviewsSetting = true;
let stubReviews = false;
const served = { reviewsGets: 0, configGets: 0, reviewsPosts: 0, assets: 0 };
// runId → the refusals its next sends answer (FIFO), before the mock's 202.
const sendRefusals = new Map();
const COMPOSER_UNKNOWN = {
  status: 409,
  payload: { error: "Couldn't recognize Codex's input box. Check the session, then Send again, or Send anyway.", code: "composer-unknown" },
};
// runId → the card fields a Restore brings back (the mock's server side).
const restoredCards = new Map();

// Serve `next` (null = the full queue again) and force the page to fetch it.
async function serveSnapshot(next) {
  snapshotOverride = next;
  await page.evaluate(async () => (await import("/plugins/pr-reviews/client/legacy/reviews-api.js")).refreshReviews({ force: true }));
}

// Every probe-marked window is still the same element and its socket is open.
function windowsSurvive(windows) {
  return page.evaluate((list) => list.every(({ selector, terminalId }) => document.querySelector(selector)?.__probeMark === selector
    && window.__probeSockets.some((ws) => ws.url.includes(`/api/terminals/${terminalId}/socket`) && ws.readyState === 1)), windows);
}

async function main() {
  checkGhStubbed(scrubbedPath, stubGh);

  harness = await bootProbeServer({ env: {
    PATH: scrubbedPath,
    REPORT_VIEWER_ENV_FILES: "",
    REPORT_VIEWER_LEAK_SWEEP: "0",
    REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_PR_REVIEWS: "0",
    REPORT_VIEWER_PR_REVIEWS_GH: FAKE_GH,
    REPORT_VIEWER_PR_REVIEWS_GH_LOG: ghLog,
    REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR: fixtureDir,
    REPORT_VIEWER_LINEAR_INBOX_TEST: "1",
    REPORT_VIEWER_FILE_ROOTS: `${os.tmpdir()}:${fixtureDir}`,
    REPORT_VIEWER_WORKSPACES_DIR: path.join(fixtureDir, "workspaces"),
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: fixtureDir,
    SCRIPTORIUM_BROWSER_SCROLLBACK: String(BROWSER_SCROLLBACK),
  } });
  const base = `http://127.0.0.1:${harness.port}`;

  // A normal workspace with its own terminal (the edit-mode check at the end).
  const { workspace } = await serverPost("/api/workspaces/create", { name: "Normal workspace", baseTerminalDir: fixtureDir });
  const workspaceTerminal = await createTerminal({ workspaceId: workspace.id });
  await serverPost("/api/workspaces/add-item", { id: workspace.id, type: "terminal", ref: { terminalId: workspaceTerminal.id } });

  const real = {};
  for (const number of [41, 12786, 12806, 12794, 12795, 12781, 12771, 12783, 12515, 12770, 12712, 12778]) {
    real[number] = (await createTerminal()).id;
    runOf(number).terminalId = real[number];
  }
  const restartTarget = (await createTerminal()).id;
  const runIds = Object.fromEntries(Object.keys(real).map((number) => [number, runOf(Number(number)).id]));
  const rowSelector = (number, repository = REPO) => `.reviews-row[data-key="${number === 41 ? "acme/analytics" : repository}#${number}"]`;
  const windowSelector = (number) => `.reviews-window[data-run-id="${runIds[number]}"]`;

  browser = await launchBrowser({ dir: harness.baseDir, headless: true, args: ["--no-first-run", "--disable-background-networking"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  page.on("pageerror", (error) => errors.push(error.message));
  await captureTerminalSockets();

  await page.setRequestInterception(true);
  page.on("request", async (request) => {
    const url = new URL(request.url());
    const method = request.method();
    const respond = (payload, status = 200) =>
      request.respond({ status, contentType: "application/json", body: JSON.stringify(payload) }).catch(() => {});
    if (url.origin !== base) return void request.continue().catch(() => {});
    const asset = prReviewsPluginAsset(url.pathname);
    if (asset) {
      served.assets += 1;
      return void request.respond(asset).catch(() => {});
    }
    if (url.pathname === "/api/notifications/ack" && method === "POST") {
      acks.push(JSON.parse(request.postData() || "{}"));
      return void respond({ ok: true });
    }
    // The server runs with PR reviews off (REPORT_VIEWER_PR_REVIEWS=0: this
    // probe serves their API from page memory), so its /api/config says
    // integrations.prReviews off and lists the plugin off: answer the real
    // config with Reviews as reviewsSetting says (on, as on a server that runs
    // them; off, `o` only toasts, 2.9c) and the pr-reviews plugin as
    // pluginState says, with its client and stylesheet (3.16: on, the loader
    // imports the client served above; off, it loads nothing).
    if (url.pathname === "/api/config" && method === "GET") {
      served.configGets += 1;
      try {
        const config = await (await fetch(`${base}/api/config`)).json();
        config.integrations = { ...config.integrations, prReviews: { enabled: reviewsSetting } };
        const plugins = Array.isArray(config.plugins) ? config.plugins : [];
        const assets = { client: "/plugins/pr-reviews/client/index.js", styles: "/plugins/pr-reviews/styles.css" };
        config.plugins = plugins.some((p) => p.id === "pr-reviews")
          ? plugins.map((p) => (p.id === "pr-reviews" ? { ...p, ...assets, state: pluginState } : p))
          : [...plugins, { id: "pr-reviews", title: "Reviews", state: pluginState, ...assets, features: {} }];
        return void respond(config);
      } catch {
        return void request.continue().catch(() => {});
      }
    }
    if (url.pathname === "/api/linear/open") {
      linearOpens.push(JSON.parse(request.postData() || "{}"));
      return void respond({ ok: true });
    }
    if (!url.pathname.startsWith("/api/pr-reviews")) return void request.continue().catch(() => {});
    if (method === "GET") served.reviewsGets += 1;
    else served.reviewsPosts += 1;
    if (stubReviews) return void respond({ ok: false, error: { code: "plugin_disabled", plugin: "pr-reviews", reason: "probe" } }, 503);
    const body = method === "GET" ? null : JSON.parse(request.postData() || "{}");
    if (method !== "GET") posts.push({ path: url.pathname, body });
    if (url.pathname === "/api/pr-reviews" || url.pathname === "/api/pr-reviews/refresh") return void respond(snapshotOverride || currentSnapshot());
    if (url.pathname === "/api/pr-reviews/cleanup-checkouts" && method === "GET") return void respond(cloneContract(CLEANUP_EXAMPLES.listEmpty));
    const match = /^\/api\/pr-reviews\/runs\/([^/]+)\/(send|restart|resume|restore|close|ack)$/u.exec(url.pathname);
    if (match) {
      const card = snapshot.cards.find((row) => row.run?.id === decodeURIComponent(match[1]));
      if (!card) return void respond({ error: "That review is gone", code: "not-found" }, 404);
      const refusal = match[2] === "send" ? sendRefusals.get(card.run.id)?.shift() : null;
      if (refusal) return void respond(refusal.payload, refusal.status);
      // Restart keeps the run id and moves it to a new terminal.
      if (match[2] === "restart") card.run = { ...card.run, terminalId: restartTarget };
      // Restore wakes the same terminal: the card is live again.
      if (match[2] === "restore" && restoredCards.has(card.run.id)) Object.assign(card, restoredCards.get(card.run.id));
      return void respond({ run: card.run }, match[2] === "close" || match[2] === "ack" ? 200 : 202);
    }
    return void respond({ error: "Not served by this probe", code: "not-tracked" }, 404);
  });

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__workspaces?.ready?.(), { timeout: 15000 });
  await page.evaluate(() => window.__plugins.ready());
  await page.evaluate(async (id) => {
    const { openWorkspace } = await import("/js/workspace.js");
    await openWorkspace(id);
  }, workspace.id);
  await page.waitForSelector("main.workspace .xterm", { timeout: 15000 });
  await expectPage("the Reviews chip shows for an enabled snapshot", () => {
    const widget = document.querySelector("#prReviewsWidget");
    return widget && !widget.hidden;
  });

  // --- o opens / leaves -------------------------------------------------------
  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("o");
  await expectPage("o opens the Reviews page and its navigation strip", () =>
    !document.querySelector("#reviewsView").hidden && !document.querySelector("#reviewsServiceNavigation").hidden
    && document.activeElement === document.querySelector("#reviewsView"));
  await expectPage("the queue lists five panels", () =>
    ["needYou", "running", "waiting", "approved", "done"].every((id) => !document.querySelector(`.reviews-panel[data-panel="${id}"]`)?.hidden));
  check("an approved PR sits in APPROVED, not WAITING ON AUTHOR", await page.evaluate((key) => {
    const rows = (panel) => [...document.querySelectorAll(`.reviews-panel[data-panel="${panel}"] .reviews-row[data-key]`)].map((row) => row.dataset.key);
    const head = document.querySelector('.reviews-panel[data-panel="approved"] .reviews-panel-head')?.textContent || "";
    return JSON.stringify(rows("approved")) === JSON.stringify([key]) && !rows("waiting").includes(key) && /APPROVED/u.test(head);
  }, `${REPO}#12768`));
  const queue = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.reviews-panel[data-panel="needYou"] .reviews-row[data-key]')];
    const done = document.querySelector('.reviews-panel[data-panel="done"] .reviews-row[data-key]');
    return {
      keys: rows.map((row) => row.dataset.key),
      failed: rows.map((row) => row.classList.contains("is-failed")),
      heights: [...new Set(rows.map((row) => row.offsetHeight))],
      doneHeight: done?.offsetHeight,
      count: document.querySelector('.reviews-panel[data-panel="needYou"] .n')?.textContent,
    };
  });
  check("NEED YOU lists the failed rows first", queue.keys[0] === "acme/analytics#41" && queue.keys[1] === `${REPO}#12786`
    && queue.failed[0] && queue.failed[1] && !queue.failed[2], JSON.stringify(queue.keys.slice(0, 3)));
  check("queue rows are 42px; DONE rows are compact", queue.heights.length === 1 && queue.heights[0] === 42 && queue.doneHeight === 34,
    JSON.stringify({ heights: queue.heights, done: queue.doneHeight }));
  check("NEED YOU counts failed + need-you cards", queue.count === "12", queue.count);
  await expectPage("the first failed session opens as the master window", (selector) => {
    const el = document.querySelector(selector);
    return el?.classList.contains("is-focused") && document.querySelectorAll(".reviews-window").length === 1;
  }, windowSelector(41));
  check("a didn't-start header offers Retry and Open session", await page.$eval(windowSelector(41), (el) =>
    el.querySelector('[data-act="retry"]')?.textContent === "Retry" && el.querySelector('[data-act="insert"]')?.textContent === "Open session"));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "page-open.png") });
  await expectPage("the review terminal connects", (selector) => {
    const el = document.querySelector(selector);
    return el?.querySelector(".xterm") && el.querySelector(".reviews-term-status")?.hidden;
  }, windowSelector(41));
  await checkXtermDepths(base);
  await checkReviewXtermFallback();

  // Two repositories are mapped: a bare "#41" is ambiguous.
  const repoRows = await page.evaluate((selectors) => selectors.map((selector) => {
    const row = document.querySelector(selector);
    return { meta: row?.querySelector(".reviews-row-meta-text")?.textContent, title: row?.title };
  }), [rowSelector(41), rowSelector(12806)]);
  check("a PR outside the first mapping names its repository in the row", repoRows[0].meta?.startsWith("acme/analytics · ")
    && repoRows[0].title?.includes("acme/analytics"), JSON.stringify(repoRows[0]));
  check("a first-mapping row keeps its meta line for the PR (the repository is in its tooltip)",
    repoRows[1].meta === "kit-acme" && repoRows[1].title?.endsWith(" — acme/app"), JSON.stringify(repoRows[1]));
  check("the #41 header's meta tooltip names the repository", await page.$eval(`${windowSelector(41)} .reviews-hmeta`, (el) =>
    el.title.includes("acme/analytics")));
  await page.hover(`${windowSelector(41)} .reviews-window-head .reviews-prc`);
  await expectPage("the #41 hover card has a Repository row", () => {
    const dt = [...document.querySelectorAll(".reviews-hover dt")].find((el) => el.textContent === "Repository");
    return dt?.nextElementSibling?.textContent === "acme/analytics";
  });
  await page.mouse.move(700, 880);
  await page.waitForFunction(() => !document.querySelector(".reviews-hover"));

  // Another reviewer already approved #12799 while you are still requested:
  // the row says who, unclipped (a bot shows without its "[bot]").
  const approvedRow = await page.$eval(rowSelector(12799), (row) => {
    const approval = row.querySelector(".reviews-row-approval");
    const meta = row.querySelector(".reviews-row-meta");
    const fits = Boolean(approval && meta) && approval.scrollWidth <= approval.clientWidth &&
      approval.getBoundingClientRect().right <= meta.getBoundingClientRect().right + 0.5;
    return { text: approval?.textContent, fits, title: row.title };
  });
  check("a row another reviewer approved reads 'Approved by review-bot' unclipped", approvedRow.text === "Approved by review-bot" && approvedRow.fits,
    JSON.stringify(approvedRow));
  check("… and its tooltip names every approver in full", approvedRow.title.includes("Approved by review-bot[bot]"), approvedRow.title);
  // A long one (many approvers, an older commit) gives the meta text's room up
  // first, then ellipsizes inside the meta line instead of running past it.
  const longRow = await page.$eval(rowSelector(12799), (row) => {
    const approval = row.querySelector(".reviews-row-approval");
    const meta = row.querySelector(".reviews-row-meta");
    const saved = approval.textContent;
    const existing = row.querySelector(".reviews-row-meta-text");
    const text = existing ?? meta.appendChild(Object.assign(document.createElement("span"), { className: "reviews-row-meta-text", textContent: "stack 1/2" }));
    approval.textContent = "Approved by a-rather-long-reviewer-login +3 · older commit";
    const result = {
      inside: approval.getBoundingClientRect().right <= meta.getBoundingClientRect().right + 0.5,
      ellipsized: approval.scrollWidth > approval.clientWidth && getComputedStyle(approval).textOverflow === "ellipsis",
      metaTextWidth: Math.round(text.getBoundingClientRect().width),
    };
    approval.textContent = saved;
    if (!existing) text.remove();
    return result;
  });
  check("… a long approval ellipsizes inside the meta line, after the meta text gave way", longRow.inside && longRow.ellipsized && longRow.metaTextWidth <= 1,
    JSON.stringify(longRow));

  // The key legend: one group per key, never split from its label (a wrapped
  // label would sit a full ~17px line below its key cap; the kbd box alone is ±2px).
  const legend = await page.evaluate(() => [...document.querySelectorAll(".reviews-side-foot .reviews-foot-key")].map((group) => {
    const range = document.createRange();
    range.selectNodeContents(group);
    const tops = [...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => Math.round(rect.top));
    return { text: group.textContent, spread: tops.length ? Math.max(...tops) - Math.min(...tops) : null, top: Math.round(group.getBoundingClientRect().top) };
  }));
  check("the footer legend has its five key groups", JSON.stringify(legend.map((group) => group.text))
    === JSON.stringify(["jk move", "⏎ open", "f verdict", "O next", "o leave"]), JSON.stringify(legend.map((group) => group.text)));
  check("every key cap stays on one line with its label", legend.length === 5 && legend.every((group) => group.spread !== null && group.spread < 8), JSON.stringify(legend));
  check("the whole legend fits on one line", new Set(legend.map((group) => group.top)).size === 1, JSON.stringify(legend.map((group) => group.top)));

  await press("o");
  await expectPage("o leaves the page and gives focus back", () =>
    document.querySelector("#reviewsView").hidden && document.querySelector("#reviewsServiceNavigation").hidden
    && !document.querySelector("#reviewsView").contains(document.activeElement));
  check("leaving the page keeps the session socket open", await page.evaluate((id) =>
    window.__probeSockets.filter((ws) => ws.url.includes(`/api/terminals/${id}/socket`)).some((ws) => ws.readyState === 1), real[41]));

  // --- O steps through what needs you ----------------------------------------
  await press("O", { shift: true });
  await expectPage("O opens the page on the first card that needs you", () =>
    !document.querySelector("#reviewsView").hidden
    && document.querySelector(".reviews-row.is-current")?.dataset.key === "acme/analytics#41");
  await press("O", { shift: true });
  await expectPage("O again moves to #12786 and opens its session as master", ({ key, selector }) =>
    document.querySelector(".reviews-row.is-current")?.dataset.key === key
    && document.querySelector(selector)?.classList.contains("is-master")
    && document.querySelector(selector)?.classList.contains("is-focused"), { key: `${REPO}#12786`, selector: windowSelector(12786) });
  check("a GitHub-disagrees header offers Dismiss it on GitHub and Got it", await page.$eval(windowSelector(12786), (el) =>
    /Dismiss it on GitHub/u.test(el.querySelector('[data-act="github"]')?.textContent || "") && el.querySelector('[data-act="ack"]')?.textContent === "Got it"));
  await page.click(`${windowSelector(12786)} [data-act="ack"]`);
  await settle();
  check("Got it acknowledges locally (POST …/ack, no GitHub write)", postsTo(`/runs/${runIds[12786]}/ack`).length === 1
    && CLIENT_REQUEST_ID_PATTERN.test(postsTo(`/runs/${runIds[12786]}/ack`)[0]?.body?.clientRequestId || ""));

  await page.evaluate((selectors) => {
    for (const selector of selectors) document.querySelector(selector).__probeMark = selector;
  }, [windowSelector(41), windowSelector(12786)]);
  await press("o");
  await page.waitForFunction(() => document.querySelector("#reviewsView").hidden);
  check("both session sockets stay open while the page is hidden", await page.evaluate((ids) => ids.every((id) =>
    window.__probeSockets.filter((ws) => ws.url.includes(`/api/terminals/${id}/socket`)).some((ws) => ws.readyState === 1)), [real[41], real[12786]]));
  await press("o");
  await expectPage("reopening keeps the same windows (never rebuilt)", (selectors) =>
    !document.querySelector("#reviewsView").hidden && selectors.every((selector) => document.querySelector(selector)?.__probeMark === selector),
  [windowSelector(41), windowSelector(12786)]);

  // --- A snapshot without the queue never closes what is open ----------------------
  // Loading (identity null) and signed-out polls carry no cards: both windows,
  // their sockets and the Insert focus survive them, and so do the headers.
  const openWindows = [{ selector: windowSelector(41), terminalId: real[41] }, { selector: windowSelector(12786), terminalId: real[12786] }];
  const insertOn12786 = (selector) => document.querySelector("#reviewsView").dataset.mode === "insert"
    && document.querySelector(selector)?.classList.contains("is-focused")
    && document.querySelector(selector)?.querySelector(".reviews-term-body")?.contains(document.activeElement);
  await press("i");
  await expectPage("i enters Insert on #12786", insertOn12786, windowSelector(12786));
  const loadingVariant = cloneContract(SNAPSHOT_VARIANTS.loading);
  for (const [label, variant] of [["a loading snapshot", loadingVariant], ["an identity-less snapshot", { ...loadingVariant, loading: false, refreshing: false }]]) {
    const refreshes = postsTo("/api/pr-reviews/refresh").length;
    await serveSnapshot(variant);
    await expectPage(`${label} empties the queue`, () => !document.querySelector(".reviews-row[data-key]"));
    check(`${label} was fetched by a forced refresh`, postsTo("/api/pr-reviews/refresh").length === refreshes + 1);
    await settle();
    check(`${label} keeps both windows and their sockets`, await windowsSurvive(openWindows));
    check(`${label} keeps Insert focus in #12786`, await page.evaluate(insertOn12786, windowSelector(12786)), JSON.stringify(await pageState()));
    check(`${label} keeps the windows' headers`, await page.evaluate((selectors) => selectors.map((selector) =>
      document.querySelector(`${selector} .reviews-wt`)?.textContent).join(" ") === "41 786", [windowSelector(41), windowSelector(12786)]));
  }
  await serveSnapshot(null);
  await expectPage("the queue comes back with its rows", (selector) => Boolean(document.querySelector(selector)), rowSelector(12786));
  check("… and the same two windows, still connected", await windowsSurvive(openWindows));
  check("… with Insert focus still in #12786", await page.evaluate(insertOn12786, windowSelector(12786)), JSON.stringify(await pageState()));
  await press("Escape");
  await expectPage("Escape returns to Normal with #12786 still selected", (key) => document.querySelector("#reviewsView").dataset.mode === "normal"
    && document.querySelector(".reviews-row.is-current")?.dataset.key === key, `${REPO}#12786`);

  // --- Insert / Normal on #12794 ------------------------------------------------
  await press("j"); // → #12806
  await press("j"); // → #12794
  await expectPage("j moves the selection down the queue", (key) => document.querySelector(".reviews-row.is-current")?.dataset.key === key, `${REPO}#12794`);
  await press("Enter");
  await expectPage("Enter opens #12794 in Insert mode", (selector) => {
    const el = document.querySelector(selector);
    return el?.classList.contains("is-master") && document.querySelector("#reviewsView").dataset.mode === "insert"
      && el.querySelector(".reviews-term-body")?.contains(document.activeElement);
  }, windowSelector(12794));
  await expectPage("the #12794 session connects", (selector) => document.querySelector(selector)?.querySelector(".reviews-term-status")?.hidden, windowSelector(12794));
  await settle(400);
  await page.keyboard.type("x");
  await page.keyboard.down("Shift"); await page.keyboard.press("Enter"); await page.keyboard.up("Shift");
  await settle();
  const insertFrames = framesFor(real[12794]);
  check("Insert mode types into the agent", insertFrames.some((frame) => frame.type === "input" && frame.data === "x"));
  check("Shift+Enter sends the shift-enter key message", insertFrames.some((frame) => frame.type === "key" && frame.key === "shift-enter"));
  check("the Enter that opened the session was not typed", !insertFrames.some((frame) => frame.type === "input" && frame.data === "\r"));
  await press("Escape");
  await expectPage("Escape returns to Normal with the page focused", () =>
    document.querySelector("#reviewsView").dataset.mode === "normal" && document.activeElement === document.querySelector("#reviewsView"));
  check("plain Escape is never sent to the agent", !framesFor(real[12794]).some((frame) => frame.type === "input" && frame.data === "\x1b"));
  await press("i");
  await expectPage("i re-enters Insert on the selected session", (selector) =>
    document.querySelector("#reviewsView").dataset.mode === "insert"
    && document.querySelector(selector)?.querySelector(".reviews-term-body")?.contains(document.activeElement), windowSelector(12794));
  await press("Escape", { shift: true });
  await settle();
  check("Shift+Escape sends Escape to the agent", framesFor(real[12794]).some((frame) => frame.type === "input" && frame.data === "\x1b"));
  check("Shift+Escape stays in Insert", await page.evaluate(() => document.querySelector("#reviewsView").dataset.mode === "insert"));
  check("the i that entered Insert was not typed", !framesFor(real[12794]).some((frame) => frame.type === "input" && frame.data === "i"));
  await press("Escape");
  await page.waitForFunction(() => document.querySelector("#reviewsView").dataset.mode === "normal");

  // --- Verdict menu --------------------------------------------------------------
  await press("f");
  await expectPage("f opens the Verdict menu for the focused session", () => {
    const menu = document.querySelector(".reviews-menu.is-verdict");
    return menu && /VERDICT · #12794/u.test(menu.textContent) && /sends to 794/u.test(menu.textContent);
  });
  const menu = await page.evaluate(() => [...document.querySelectorAll(".reviews-menu .reviews-mi[data-index]")].map((el) => ({
    label: el.querySelector(".t")?.textContent, key: el.querySelector(".kbd")?.textContent, off: el.classList.contains("is-off"), sel: el.classList.contains("is-sel"),
  })));
  check("the menu lists Approve 1 · Approve with findings 2 · Post findings 3 · Re-review latest r",
    JSON.stringify(menu.map((item) => [item.label, item.key])) === JSON.stringify([["Approve", "1"], ["Approve with findings", "2"], ["Post findings", "3"], ["Re-review latest", "r"]])
    && menu.every((item) => !item.off), JSON.stringify(menu));
  check("Post findings is preselected", menu.find((item) => item.sel)?.label === "Post findings");
  check("the session row offers Restart and Close (pointer only)", await page.evaluate(() =>
    Boolean(document.querySelector('.reviews-menu [data-session="restart"]') && document.querySelector('.reviews-menu [data-session="close"]'))));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "page-verdict.png") });
  const sendPath = `/runs/${runIds[12794]}/send`;
  for (const [key, kind] of [["1", "approve"], ["2", "approveWithFindings"], ["3", "postFindings"], ["r", "reReview"]]) {
    const before = postsTo(sendPath).length;
    if (!(await page.$(".reviews-menu.is-verdict"))) {
      await waitSendSettled(windowSelector(12794));
      await press("f");
    }
    await page.waitForSelector(".reviews-menu.is-verdict");
    await press(key);
    for (let i = 0; i < 50 && postsTo(sendPath).length === before; i += 1) await sleep(20);
    const sent = postsTo(sendPath).at(-1)?.body;
    check(`${key} sends ${kind} into the session`, postsTo(sendPath).length === before + 1 && sent?.kind === kind && !("force" in sent)
      && CLIENT_REQUEST_ID_PATTERN.test(sent?.clientRequestId || ""), JSON.stringify(sent));
    await page.waitForFunction(() => !document.querySelector(".reviews-menu"));
  }
  await waitSendSettled(windowSelector(12794));
  await expectPage("a send confirms in the flash line", () => /Sent “Re-review latest” to 794/u.test(document.querySelector(".reviews-flash")?.textContent || ""));

  // 3.22: an unrecognized composer is refused; only the flash's Send anyway
  // click posts again, with force "composer".
  const anywayFlash = () => {
    const flash = document.querySelector(".reviews-flash");
    return Boolean(flash && !flash.hidden && /^Couldn't recognize Codex's input box\./u.test(flash.textContent)
      && flash.querySelector(".reviews-flash-act")?.textContent === "Send anyway");
  };
  sendRefusals.set(runIds[12794], [COMPOSER_UNKNOWN]);
  await press("f");
  await page.waitForSelector(".reviews-menu.is-verdict");
  const refusedAt = postsTo(sendPath).length;
  await press("3");
  await expectPage("composer-unknown: the flash shows the copy and a Send anyway button", anywayFlash);
  await sleep(300);
  check("composer-unknown: nothing posts again on its own", postsTo(sendPath).length === refusedAt + 1);
  await page.$eval(".reviews-flash .reviews-flash-act", (el) => el.click());
  for (let i = 0; i < 50 && postsTo(sendPath).length < refusedAt + 2; i += 1) await sleep(20);
  const [refusedBody, anywayBody] = postsTo(sendPath).slice(refusedAt).map((entry) => entry.body);
  check('Send anyway re-posts the same phrase with force "composer" and a fresh request id',
    postsTo(sendPath).length === refusedAt + 2 && refusedBody?.kind === "postFindings" && !("force" in refusedBody)
      && anywayBody?.kind === "postFindings" && anywayBody.force === "composer" && anywayBody.clientRequestId !== refusedBody.clientRequestId,
    JSON.stringify([refusedBody, anywayBody]));
  await waitSendSettled(windowSelector(12794));
  await expectPage("… and the flash confirms the send", () => /Sent “Post findings” to 794/u.test(document.querySelector(".reviews-flash")?.textContent || ""));

  // Shift+R inside the open menu is the page's refresh, never the r verdict.
  await press("f");
  await page.waitForSelector(".reviews-menu.is-verdict");
  const sendsBefore = postsTo(sendPath).length;
  let refreshesBefore = postsTo("/api/pr-reviews/refresh").length;
  await press("R", { shift: true });
  for (let i = 0; i < 50 && postsTo("/api/pr-reviews/refresh").length === refreshesBefore; i += 1) await sleep(20);
  await settle();
  check("Shift+R in the Verdict menu refreshes instead of sending", postsTo(sendPath).length === sendsBefore
    && postsTo("/api/pr-reviews/refresh").length >= refreshesBefore + 1,
  JSON.stringify({ sends: postsTo(sendPath).length - sendsBefore, refreshes: postsTo("/api/pr-reviews/refresh").length - refreshesBefore }));
  check("… and closes the menu", await page.evaluate(() => !document.querySelector(".reviews-menu")));

  // A send already in flight (sendPending) blocks the menu.
  const ready = runOf(12794);
  cardOf(12794).run = { ...cloneContract(RUN_VARIANTS["ready-send-pending"]), terminalId: ready.terminalId };
  refreshesBefore = postsTo("/api/pr-reviews/refresh").length;
  await press("R", { shift: true });
  await expectPage("Shift+R refreshes the snapshot", (selector) =>
    document.querySelector(`${selector} [data-act="verdict"]`)?.classList.contains("is-blocked"), windowSelector(12794));
  check("Shift+R forces a GitHub poll", postsTo("/api/pr-reviews/refresh").length > refreshesBefore);
  await press("f");
  await expectPage("a pending send shows Sending… and disables every verdict", () => {
    const menu = document.querySelector(".reviews-menu.is-verdict");
    const rows = [...(menu?.querySelectorAll(".reviews-mi[data-index]") || [])];
    return menu && /Sending…/u.test(menu.querySelector(".reviews-banner")?.textContent || "") && rows.length && rows.every((el) => el.classList.contains("is-off"));
  });
  let before = postsTo(sendPath).length;
  await press("1");
  await settle();
  check("1 sends nothing while a send is pending", postsTo(sendPath).length === before);
  await press("Escape");
  await page.waitForFunction(() => !document.querySelector(".reviews-menu"));
  cardOf(12794).run = ready;
  await press("R", { shift: true });
  await page.waitForFunction((selector) => !document.querySelector(`${selector} [data-act="verdict"]`)?.classList.contains("is-blocked"), {}, windowSelector(12794));

  // REVIEWING: menu shows why, every row is off.
  await clickFresh(rowSelector(12795));
  await page.waitForSelector(`${windowSelector(12795)}.is-focused`);
  check("a reviewing session's Verdict button is blocked with the reason", await page.$eval(`${windowSelector(12795)} [data-act="verdict"]`, (el) =>
    el.classList.contains("is-blocked") && el.title === "Codex is still working — wait for this turn to finish"));
  await press("f");
  await expectPage("while REVIEWING the menu says why and every verdict is off", () => {
    const menu = document.querySelector(".reviews-menu.is-verdict");
    const rows = [...(menu?.querySelectorAll(".reviews-mi[data-index]") || [])];
    return menu && /still working/u.test(menu.textContent) && rows.length === 4 && rows.every((el) => el.classList.contains("is-off"));
  });
  before = posts.length;
  await press("1");
  await press("Enter");
  await settle();
  check("1 / Enter send nothing while REVIEWING", posts.length === before);
  await press("Escape");
  await page.waitForFunction(() => !document.querySelector(".reviews-menu"));
  check("Escape closes only the Verdict menu (the page stays open)", await page.evaluate(() => !document.querySelector("#reviewsView").hidden));

  // ASKING: f hands the keys to the session instead of opening a menu.
  await clickFresh(rowSelector(12806));
  await page.waitForSelector(`${windowSelector(12806)}.is-focused`);
  await expectPage("the #12806 session connects", (selector) => document.querySelector(selector)?.querySelector(".reviews-term-status")?.hidden, windowSelector(12806));
  await settle(300);
  await press("f");
  await expectPage("f on an ASKING session focuses it in Insert (no menu)", (selector) =>
    !document.querySelector(".reviews-menu") && document.querySelector("#reviewsView").dataset.mode === "insert"
    && document.querySelector(selector)?.querySelector(".reviews-term-body")?.contains(document.activeElement), windowSelector(12806));
  check("the f was not typed into the asking session", !framesFor(real[12806]).some((frame) => frame.type === "input" && frame.data === "f"));
  await press("Escape");
  await page.waitForFunction(() => document.querySelector("#reviewsView").dataset.mode === "normal");

  // HEAD MOVED: Re-review first leads; Approve is gated; Approve anyway is click-only.
  await clickFresh(rowSelector(12781));
  await page.waitForSelector(`${windowSelector(12781)}.is-focused`);
  check("a head-moved header offers Re-review with a Verdict caret", await page.$eval(windowSelector(12781), (el) =>
    el.querySelector('[data-act="rereview"]')?.textContent === "Re-review" && Boolean(el.querySelector('.reviews-vbtn.caret[data-act="verdict"]'))));
  await press("f");
  await page.waitForSelector(".reviews-menu.is-verdict");
  const moved = await page.evaluate(() => {
    const menu = document.querySelector(".reviews-menu.is-verdict");
    const rows = [...menu.querySelectorAll(".reviews-mi[data-index]")];
    return {
      banner: menu.querySelector(".reviews-banner")?.textContent,
      labels: rows.map((el) => el.querySelector(".t")?.textContent),
      off: rows.filter((el) => el.classList.contains("is-off")).map((el) => [el.querySelector(".t")?.textContent, el.querySelector(".e")?.textContent]),
      anyway: rows.find((el) => el.querySelector(".t")?.textContent === "Approve anyway")?.querySelector(".reviews-mi-note")?.textContent,
      selected: menu.querySelector(".reviews-mi.is-sel .t")?.textContent,
    };
  });
  check("head moved: the banner names the new commits and the head", moved.banner === "1 new commit since this review (9a3e1f0)", moved.banner);
  check("head moved: Re-review first leads", moved.labels[0] === "Re-review first", JSON.stringify(moved.labels));
  check("head moved: Approve and Approve with findings are off", JSON.stringify(moved.off) === JSON.stringify([
    ["Approve", "head moved — re-review first"], ["Approve with findings", "head moved — re-review first"]]), JSON.stringify(moved.off));
  check("head moved: Approve anyway is marked mouse only", moved.anyway === "mouse only");
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "head-moved-menu.png") });
  before = posts.length;
  await press("1");
  await press("2");
  await settle();
  check("head moved: 1 / 2 are inert", posts.length === before);
  const walked = [];
  for (const key of ["j", "j", "j", "j", "k", "k", "k", "k", "k"]) {
    await press(key);
    walked.push(await page.$eval(".reviews-menu .reviews-mi.is-sel .t", (el) => el.textContent));
  }
  check("head moved: j/k never land on an off row or Approve anyway",
    walked.every((label) => label === "Re-review first" || label === "Post findings"), JSON.stringify(walked));
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".reviews-menu .reviews-mi[data-index]")].find((el) => el.querySelector(".t")?.textContent === "Approve anyway");
    row.click();
  });
  const movedSend = `/runs/${runIds[12781]}/send`;
  for (let i = 0; i < 50 && !postsTo(movedSend).length; i += 1) await sleep(20);
  check("clicking Approve anyway sends approve with force", postsTo(movedSend).length === 1
    && postsTo(movedSend)[0].body.kind === "approve" && postsTo(movedSend)[0].body.force === true, JSON.stringify(postsTo(movedSend)[0]?.body));
  await page.waitForFunction(() => !document.querySelector(".reviews-menu"));
  await waitSendSettled(windowSelector(12781));
  await press("f");
  await page.waitForSelector(".reviews-menu.is-verdict");
  await press("r");
  for (let i = 0; i < 50 && postsTo(movedSend).length < 2; i += 1) await sleep(20);
  check("head moved: r sends the re-review phrase", postsTo(movedSend)[1]?.body?.kind === "reReview" && !postsTo(movedSend)[1]?.body?.force);
  await page.waitForFunction(() => !document.querySelector(".reviews-menu"));
  // Approve anyway into an unrecognized composer: Send anyway carries both clicks.
  await waitSendSettled(windowSelector(12781));
  sendRefusals.set(runIds[12781], [COMPOSER_UNKNOWN]);
  await press("f");
  await page.waitForSelector(".reviews-menu.is-verdict");
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".reviews-menu .reviews-mi[data-index]")].find((el) => el.querySelector(".t")?.textContent === "Approve anyway");
    row.click();
  });
  await expectPage("head moved: a refused Approve anyway offers Send anyway", anywayFlash);
  await page.$eval(".reviews-flash .reviews-flash-act", (el) => el.click());
  for (let i = 0; i < 50 && postsTo(movedSend).length < 4; i += 1) await sleep(20);
  check('head moved: Send anyway after Approve anyway posts force ["head-moved", "composer"]',
    postsTo(movedSend)[2]?.body?.force === true && postsTo(movedSend)[3]?.body?.kind === "approve"
      && JSON.stringify(postsTo(movedSend)[3]?.body?.force) === JSON.stringify(["head-moved", "composer"]),
    JSON.stringify(postsTo(movedSend).slice(2).map((entry) => entry.body)));
  await waitSendSettled(windowSelector(12781));

  // CLOSED PR: nothing to approve, findings can still be posted.
  await clickFresh(rowSelector(12771));
  await page.waitForSelector(`${windowSelector(12771)}.is-focused`);
  check("a closed PR's header offers no Verdict, only ⤢ and ×", await page.$eval(`${windowSelector(12771)} .reviews-window-head`, (el) =>
    !el.querySelector('[data-act="verdict"]') && JSON.stringify([...el.querySelectorAll(".reviews-wcs button")].map((button) => button.dataset.act))
      === JSON.stringify(["maximize", "detach"])));
  await press("f");
  await page.waitForSelector(".reviews-menu.is-verdict");
  const closed = await page.evaluate(() => [...document.querySelectorAll(".reviews-menu .reviews-mi[data-index]")].map((el) => ({
    label: el.querySelector(".t")?.textContent, off: el.classList.contains("is-off"), note: el.querySelector(".e")?.textContent,
  })));
  check("a closed PR has nothing to approve", closed.filter((item) => item.off).map((item) => `${item.label}:${item.note}`).join("|")
    === "Approve:nothing to approve|Approve with findings:nothing to approve"
    && closed.some((item) => item.label === "Post findings" && !item.off), JSON.stringify(closed));
  before = posts.length;
  await press("1");
  await settle();
  check("1 is inert on a closed PR", posts.length === before);
  await press("Escape");
  await page.waitForFunction(() => !document.querySelector(".reviews-menu"));

  // Settled headers end in ⤢ × alone; a head-moved one still offers Re-review.
  for (const [number, label] of [[12515, "a merged PR"], [12770, "a matched (commented ✓) review"], [12778, "a posting review"]]) {
    await clickFresh(rowSelector(number));
    await page.waitForSelector(`${windowSelector(number)}.is-focused`);
    check(`${label}'s header offers no Verdict, only ⤢ and ×`, await page.$eval(`${windowSelector(number)} .reviews-window-head`, (el) =>
      !el.querySelector('[data-act="verdict"]') && JSON.stringify([...el.querySelectorAll(".reviews-wcs button")].map((button) => button.dataset.act))
        === JSON.stringify(["maximize", "detach"])));
  }
  // A review posted outside the buttons (typed to Codex) settles a live session
  // as 'posted': its header says what GitHub shows, and the Verdict menu stays
  // usable (an approval may still follow).
  const matched12770 = runOf(12770);
  cardOf(12770).run = {
    ...cloneContract(matched12770), state: "posted", verdict: null, history: [],
    headerText: "you posted COMMENTED 19:54 on 19b4f6e · close when done",
  };
  await serveSnapshot(null);
  await clickFresh(rowSelector(12770));
  await expectPage("a posted session's header names the review and keeps a usable Verdict menu", (selector) => {
    const head = document.querySelector(`${selector} .reviews-window-head`);
    const verdict = head?.querySelector('[data-act="verdict"]');
    return /you posted COMMENTED 19:54 on 19b4f6e/u.test(head?.textContent || "") && verdict && !verdict.classList.contains("is-blocked");
  }, windowSelector(12770));
  // Codex then exited while the shell lives on: the header offers Resume (and
  // Restart) instead of a Verdict menu blocked as 'exited'.
  cardOf(12770).run = {
    ...cardOf(12770).run, canSend: false, sendBlockedReason: "exited", exited: { canResume: true },
  };
  await serveSnapshot(null);
  await expectPage("a posted session whose Codex exited offers Resume and Restart, not a blocked Verdict", (selector) => {
    const head = document.querySelector(`${selector} .reviews-window-head`);
    return Boolean(head?.querySelector('[data-act="resume"]')) && Boolean(head.querySelector('[data-act="restart"]')) && !head.querySelector('[data-act="verdict"]');
  }, windowSelector(12770));
  cardOf(12770).run = matched12770;
  await serveSnapshot(null);
  await page.waitForFunction((selector) => !document.querySelector(`${selector} .reviews-window-head [data-act="verdict"]`), {}, windowSelector(12770));

  await clickFresh(rowSelector(12712));
  await page.waitForSelector(`${windowSelector(12712)}.is-focused`);
  check("a re-requested header still offers Re-review with a Verdict caret", await page.$eval(windowSelector(12712), (el) =>
    el.querySelector('[data-act="rereview"]')?.textContent === "Re-review" && Boolean(el.querySelector('.reviews-vbtn.caret[data-act="verdict"]'))));
  // Its Codex then exited while the shell lives on (the #13158
  // shape): the header offers Resume and Restart, and the row's [Re-review]
  // starts a fresh session instead of pasting into the bare shell.
  const matched12712 = runOf(12712);
  cardOf(12712).run = { ...cloneContract(RUN_VARIANTS["matched-codex-exited"]), terminalId: matched12712.terminalId };
  await serveSnapshot(null);
  await expectPage("a matched session whose Codex exited offers Resume and Restart, not a blocked Verdict or Re-review", (selector) => {
    const head = document.querySelector(`${selector} .reviews-window-head`);
    return Boolean(head?.querySelector('[data-act="resume"]')) && Boolean(head.querySelector('[data-act="restart"]'))
      && !head.querySelector('[data-act="verdict"]') && !head.querySelector('[data-act="rereview"]');
  }, windowSelector(12712));
  const exitedSend = `/runs/${runIds[12712]}/send`;
  const exitedSends = postsTo(exitedSend).length;
  await page.$eval(`${rowSelector(12712)} [data-row-act="primary"]`, (el) => el.click());
  for (let i = 0; i < 50 && !postsTo("/api/pr-reviews/runs").length; i += 1) await sleep(20);
  check("its row's [Re-review] posts a fresh start for #12712, never a send",
    postsTo("/api/pr-reviews/runs").length === 1 && postsTo("/api/pr-reviews/runs")[0]?.body?.number === 12712 && postsTo(exitedSend).length === exitedSends,
    JSON.stringify(postsTo("/api/pr-reviews/runs").map((entry) => entry.body)));
  // …and so does its Re-review with add-ons (the row caret / ⇧⏎ menu).
  await page.$eval(`${rowSelector(12712)} [data-row-act="addons"]`, (el) => el.click());
  await page.waitForSelector(".reviews-menu .reviews-mi.is-addon");
  await page.$eval(".reviews-menu .reviews-mi.is-addon", (el) => el.click());
  await page.waitForSelector(".reviews-menu .reviews-mi.is-addon.is-on");
  await page.$eval(".reviews-menu .reviews-mi.is-launch", (el) => el.click());
  for (let i = 0; i < 50 && postsTo("/api/pr-reviews/runs").length < 2; i += 1) await sleep(20);
  const addOnStart = postsTo("/api/pr-reviews/runs")[1]?.body;
  check("its Re-review with an add-on also posts a fresh start (with the add-on), never a send",
    addOnStart?.number === 12712 && addOnStart.addOnIds?.length === 1 && postsTo(exitedSend).length === exitedSends, JSON.stringify(addOnStart));
  cardOf(12712).run = matched12712;
  await serveSnapshot(null);
  await page.waitForFunction((selector) => document.querySelector(`${selector} .reviews-window-head [data-act="rereview"]`), {}, windowSelector(12712));

  // --- Add-on picks reach the start, however the menu is finished ----------------------
  // 2026-10-13 ("when I do an add-on it doesn't get added"): every live start
  // reached the server with no add-ons. NEW #12799's start (answered 404 here)
  // must carry what the menu shows.
  const ADD_ONS = snapshot.preferences.addOns.map((addOn) => addOn.id);
  const menuItem = (index) => `.reviews-menu .reviews-mi[data-index="${index}"]`;
  const startsWith = async (name, act, expected) => {
    const before = postsTo("/api/pr-reviews/runs").length;
    await act();
    for (let i = 0; i < 100 && postsTo("/api/pr-reviews/runs").length <= before; i += 1) await sleep(20);
    const body = postsTo("/api/pr-reviews/runs")[before]?.body;
    check(name, body?.number === 12799 && JSON.stringify(body.addOnIds ?? []) === JSON.stringify(expected), JSON.stringify(body));
    if (await page.$(".reviews-menu")) await press("Escape");
  };
  const addOnStartsFrom = postsTo("/api/pr-reviews/runs").length;
  await clickFresh(rowSelector(12799));
  await startsWith("add-ons: picks typed with Shift still held from ⇧⏎ (⇧1, ⇧3, release, ⏎) start with both", async () => {
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.waitForSelector(".reviews-menu.is-addons");
    // Digit1/Digit3 under Shift send the real "!"/"#" keys (a bare "1" would not).
    await page.keyboard.press("Digit1");
    await page.keyboard.press("Digit3");
    await page.keyboard.up("Shift");
    await press("Enter");
  }, [ADD_ONS[0], ADD_ONS[2]]);
  await startsWith("add-ons: ticked items, then the row's own Review half above the menu, start with them", async () => {
    await clickFresh(`${rowSelector(12799)} [data-row-act="addons"]`);
    await page.waitForSelector(menuItem(0));
    await page.click(menuItem(0));
    await page.click(menuItem(2));
    await page.waitForSelector(`${menuItem(2)}.is-on`);
    await clickFresh(`${rowSelector(12799)} [data-row-act="primary"]`);
  }, [ADD_ONS[0], ADD_ONS[2]]);
  const startsAfterCaret = postsTo("/api/pr-reviews/runs").length;
  await clickFresh(`${rowSelector(12799)} [data-row-act="addons"]`);
  await page.waitForSelector(menuItem(1));
  await page.click(menuItem(1));
  await clickFresh(`${rowSelector(12799)} [data-row-act="addons"]`);
  check("add-ons: the caret again closes its menu and starts nothing",
    !(await page.$(".reviews-menu")) && postsTo("/api/pr-reviews/runs").length === startsAfterCaret);
  // A menu never outlives its card's Review: once a snapshot turns the row's
  // primary into [GitHub ↗], that button must open GitHub, not start a review.
  const card12799 = cardOf(12799);
  const asWas12799 = { primary: card12799.primary, actions: card12799.actions };
  await clickFresh(`${rowSelector(12799)} [data-row-act="addons"]`);
  await page.waitForSelector(menuItem(0));
  Object.assign(card12799, { primary: "link", actions: ["skip", "openOnGithub"] });
  await serveSnapshot(null);
  await expectPage("add-ons: the menu closes once its card no longer offers Review", () => !document.querySelector(".reviews-menu"));
  Object.assign(card12799, asWas12799);
  await serveSnapshot(null);
  await page.waitForSelector(`${rowSelector(12799)} [data-row-act="addons"]`);
  await startsWith("add-ons: a snapshot applied mid-press keeps the menu's nodes, so the pick lands", async () => {
    await clickFresh(`${rowSelector(12799)} [data-row-act="addons"]`);
    await page.waitForSelector(menuItem(1));
    await page.$eval(menuItem(1), (el) => { el.__probeMark = true; });
    const centre = await page.$eval(menuItem(1), (el) => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(centre.x, centre.y);
    await page.mouse.down();
    await serveSnapshot(null);
    check("add-ons: the pressed item is still the same node after the snapshot", await page.$eval(menuItem(1), (el) => el.__probeMark === true));
    await page.mouse.up();
    await press("Enter");
  }, [ADD_ONS[1]]);
  const addOnStarts = postsTo("/api/pr-reviews/runs").length - addOnStartsFrom;

  // --- Restart in place ------------------------------------------------------------
  await clickFresh(rowSelector(12794));
  await page.waitForSelector(`${windowSelector(12794)}.is-focused`);
  await expectPage("the #12794 session (re)connects", (selector) => document.querySelector(selector)?.querySelector(".reviews-term-status")?.hidden, windowSelector(12794));
  await page.$eval(windowSelector(12794), (el) => { el.__probeRestart = true; });
  await press("f");
  await page.waitForSelector('.reviews-menu [data-session="restart"]');
  await page.click('.reviews-menu [data-session="restart"]');
  for (let i = 0; i < 50 && !postsTo(`/runs/${runIds[12794]}/restart`).length; i += 1) await sleep(20);
  check("Restart session posts restart for that run", postsTo(`/runs/${runIds[12794]}/restart`).length === 1);
  await expectPage("restart re-attaches the SAME window to the new terminal", ({ selector, target, old }) => {
    const el = document.querySelector(selector);
    const sockets = window.__probeSockets;
    return el?.__probeRestart === true
      && sockets.some((ws) => ws.url.includes(`/api/terminals/${target}/socket`) && ws.readyState === 1)
      && sockets.filter((ws) => ws.url.includes(`/api/terminals/${old}/socket`)).every((ws) => ws.readyState === 3);
  }, { selector: windowSelector(12794), target: restartTarget, old: real[12794] });

  // --- A notification click opens its session ---------------------------------------
  await press("o");
  await page.waitForFunction(() => document.querySelector("#reviewsView").hidden);
  const accepted = await page.evaluate((runId) => !window.dispatchEvent(new CustomEvent("reviews:notification-open", { cancelable: true, detail: { runId } })), runIds[12783]);
  check("the page accepts a Reviews notification click", accepted);
  await expectPage("the notification opens that session in Insert", (selector) =>
    !document.querySelector("#reviewsView").hidden && document.querySelector(selector)?.classList.contains("is-master")
    && document.querySelector("#reviewsView").dataset.mode === "insert"
    && document.querySelector(selector)?.querySelector(".reviews-term-body")?.contains(document.activeElement), windowSelector(12783));
  for (let i = 0; i < 50 && !acks.some((ack) => ack.id === `reviews:${runIds[12783]}`); i += 1) await sleep(20);
  check("focusing the session marks its notification read", acks.some((ack) => ack.id === `reviews:${runIds[12783]}` && ack.command === "read"),
    JSON.stringify(acks.map((ack) => ack.id)));
  check("the posting-late header says GitHub has no review yet", await page.$eval(`${windowSelector(12783)} .reviews-hmeta`, (el) =>
    el.textContent.startsWith("GitHub has no review yet — check the session")));
  check("… and offers no Verdict (the send already went)", await page.$eval(windowSelector(12783), (el) => !el.querySelector('[data-act="verdict"]')));
  await press("Escape");
  await page.waitForFunction(() => document.querySelector("#reviewsView").dataset.mode === "normal");

  // --- Restore: a hibernated session's row wakes it and opens its window --------------------
  const card12771 = cardOf(12771);
  restoredCards.set(card12771.run.id, structuredClone({ primary: card12771.primary, actions: card12771.actions, note: card12771.note, run: card12771.run }));
  Object.assign(card12771, {
    primary: "restore", actions: ["restore", "openOnGithub"], note: "closed 19:00 · session closed", run: { ...card12771.run, live: false, state: "closed", canSend: false, sendBlockedReason: "no-session", headerText: "session closed", exited: null, sendPending: false, askingHint: null },
  });
  await serveSnapshot(null);
  await expectPage("restore: a hibernated session's row offers [Restore]",
    (selector) => document.querySelector(selector)?.querySelector('[data-row-act="primary"]')?.textContent.trim() === "Restore", rowSelector(12771));
  await expectPage("restore: …and its window is gone (not live)", (selector) => !document.querySelector(selector), windowSelector(12771));
  await clickFresh(`${rowSelector(12771)} [data-row-act="primary"]`);
  for (let i = 0; i < 50 && !postsTo(`/runs/${runIds[12771]}/restore`).length; i += 1) await sleep(20);
  const restorePost = postsTo(`/runs/${runIds[12771]}/restore`);
  check("restore: [Restore] posts restore for that run with a clientRequestId", restorePost.length === 1 && /^[A-Za-z0-9_-]{1,64}$/u.test(restorePost[0].body?.clientRequestId || ""),
    JSON.stringify(restorePost));
  await expectPage("restore: the restored session's window opens", (selector) => Boolean(document.querySelector(selector)), windowSelector(12771));
  await expectPage("restore: the row opens the session again (no Restore button)",
    (selector) => !document.querySelector(selector)?.querySelector('[data-row-act="primary"]'), rowSelector(12771));

  // --- Hover card + maximize ------------------------------------------------------------
  await page.hover(`${windowSelector(12783)} .reviews-window-head .reviews-prc`);
  await expectPage("hovering the header chip shows the PR card", () => {
    const hover = document.querySelector(".reviews-hover");
    return hover && [...hover.querySelectorAll("dt")].some((dt) => dt.textContent === "Requested by") && /OPS-735/u.test(hover.textContent);
  });
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "hover.png") });
  await page.mouse.move(700, 880);
  await expectPage("the hover card hides when the pointer leaves", () => !document.querySelector(".reviews-hover"));
  await page.click(`${windowSelector(12783)} [data-act="maximize"]`);
  await expectPage("maximize shows one window and covers the rest", (selector) => {
    const windows = [...document.querySelectorAll(".reviews-window")];
    return document.querySelector(".reviews-pool").classList.contains("is-maximized") && windows.length > 1
      && windows.every((el) => (el === document.querySelector(selector)) === !el.hidden);
  }, windowSelector(12783));
  await page.click(`${windowSelector(12783)} .reviews-wt`);
  await press("i");
  await expectPage("i enters Insert in the maximized session", () => document.querySelector("#reviewsView").dataset.mode === "insert");
  await page.keyboard.down("Escape");
  await expectPage("the first Escape only leaves Insert (still maximized)", () =>
    document.querySelector("#reviewsView").dataset.mode === "normal" && document.querySelector(".reviews-pool").classList.contains("is-maximized"));
  await page.keyboard.down("Escape"); // the held key's auto-repeat
  await settle();
  check("a held Escape's repeat never restores the maximized session", await page.evaluate(() =>
    document.querySelector(".reviews-pool").classList.contains("is-maximized") && !document.querySelector("#reviewsView").hidden));
  await page.keyboard.up("Escape");
  await press("Escape");
  await expectPage("Escape restores the master+stack layout (the page stays open)", () =>
    !document.querySelector(".reviews-pool").classList.contains("is-maximized") && [...document.querySelectorAll(".reviews-window")].every((el) => !el.hidden)
    && !document.querySelector("#reviewsView").hidden);
  const windowCount = await page.$$eval(".reviews-window", (rows) => rows.length);
  check("the pool keeps at most four sessions attached", windowCount <= 4, String(windowCount));

  // --- Escape closes the page, one layer per press (like Messages / Plan) -----------------
  const escWindow = windowSelector(12783);
  await page.click(`${escWindow} .reviews-wt`);
  await press("i");
  await expectPage("i enters Insert before the Escape ladder", (selector) => document.querySelector("#reviewsView").dataset.mode === "insert"
    && document.querySelector(selector)?.querySelector(".reviews-term-body")?.contains(document.activeElement), escWindow);
  const escInputs = framesFor(real[12783]).length;
  await page.keyboard.down("Escape");
  await expectPage("the first Escape only leaves Insert (the page stays open)", () =>
    document.querySelector("#reviewsView").dataset.mode === "normal" && !document.querySelector("#reviewsView").hidden);
  await page.keyboard.down("Escape"); // the held key's auto-repeat
  await settle();
  check("a held Escape's repeat never closes the page", await page.evaluate(() => !document.querySelector("#reviewsView").hidden));
  await page.keyboard.up("Escape");
  check("the held Escape never reached the agent", !framesFor(real[12783]).slice(escInputs).some((frame) => frame.type === "input"));
  await press("Escape", { shift: true });
  await settle();
  check("Shift+Escape in Normal does nothing (the page stays open, the agent gets nothing)", await page.evaluate(() => !document.querySelector("#reviewsView").hidden)
    && !framesFor(real[12783]).slice(escInputs).some((frame) => frame.type === "input"));
  await page.hover(`${escWindow} .reviews-window-head .reviews-prc`);
  await expectPage("the hover card is up before the closing Escape", () => Boolean(document.querySelector(".reviews-hover")));
  await press("Escape");
  await expectPage("Escape in Normal closes the page (the hover card is not a layer) and gives focus back", () =>
    document.querySelector("#reviewsView").hidden && document.querySelector("#reviewsServiceNavigation").hidden
    && !document.querySelector(".reviews-hover") && !document.querySelector("#reviewsView").contains(document.activeElement));
  check("closing with Escape keeps the session socket open", await page.evaluate((id) =>
    window.__probeSockets.filter((ws) => ws.url.includes(`/api/terminals/${id}/socket`)).some((ws) => ws.readyState === 1), real[12783]));
  await page.mouse.move(700, 880);
  await press("o");
  await expectPage("o reopens the page with the same sessions", (count) =>
    !document.querySelector("#reviewsView").hidden && document.querySelectorAll(".reviews-window").length === count, windowCount);

  // --- The empty pool's line follows the snapshot ------------------------------------
  const POOL_PROMPT = "Select a review on the left — ⏎ opens its session";
  const poolEmpty = () => {
    const el = document.querySelector(".reviews-pool-empty");
    return el && { shown: !el.hidden && el.getClientRects().length > 0, text: el.textContent };
  };
  for (const runId of await page.$$eval(".reviews-window", (els) => els.map((el) => el.dataset.runId))) {
    await page.click(`.reviews-window[data-run-id="${runId}"] [data-act="detach"]`);
  }
  await expectPage("with every window closed the empty pool invites a pick", (prompt) => {
    const el = document.querySelector(".reviews-pool-empty");
    return !document.querySelector(".reviews-window") && el && !el.hidden && el.textContent === prompt;
  }, POOL_PROMPT);
  // This page runs on the real clock, so the reset is set relative to it.
  const limited = cloneContract(SNAPSHOT_VARIANTS.rateLimited);
  limited.error.resetAt = new Date(Date.now() + 30 * 60_000).toISOString();
  await serveSnapshot(limited);
  await expectPage("rate limited: the banner names GitHub's reset and offers no Retry", () => {
    const el = document.querySelector(".reviews-banners .reviews-banner");
    return el && /^! GitHub rate limit · resets \d\d:\d\d · showing \d\d:\d\d data$/u.test(el.textContent) && !el.querySelector('[data-side-act="retry"]');
  });
  const reset = cloneContract(SNAPSHOT_VARIANTS.rateLimited);
  reset.error.resetAt = new Date(Date.now() - 60_000).toISOString();
  await serveSnapshot(reset);
  await expectPage("rate limited: past the reset the Retry comes back", () => {
    const el = document.querySelector(".reviews-banners .reviews-banner");
    return el && /^! GitHub rate limit reached · /u.test(el.textContent) && Boolean(el.querySelector('[data-side-act="retry"]'));
  });
  await serveSnapshot(cloneContract(SNAPSHOT_VARIANTS.disabled));
  await expectPage("turned off: the banner says so", () => /turned off on this server/u.test(document.querySelector(".reviews-banners")?.textContent || ""));
  const off = await page.evaluate(() => ({
    keys: Boolean(document.querySelector(".reviews-side-foot .reviews-foot-keys")),
    agent: Boolean(document.querySelector(".reviews-side-foot .reviews-foot-agent")),
    gear: Boolean(document.querySelector('[data-side-act="settings"]')),
  }));
  check("turned off: the empty pool says nothing", (await page.evaluate(poolEmpty))?.shown === false, JSON.stringify(await page.evaluate(poolEmpty)));
  check("turned off: the footer drops the agent line, the key legend and ⚙", !off.keys && !off.agent && !off.gear, JSON.stringify(off));
  await serveSnapshot(cloneContract(SNAPSHOT_VARIANTS.loading));
  await expectPage("loading: the queue shows its skeleton", () => Boolean(document.querySelector(".reviews-row.is-skeleton")));
  check("loading: the empty pool says nothing", (await page.evaluate(poolEmpty))?.shown === false, JSON.stringify(await page.evaluate(poolEmpty)));
  check("loading: the footer keeps the key legend and ⚙", await page.evaluate(() =>
    Boolean(document.querySelector(".reviews-side-foot .reviews-foot-keys") && document.querySelector('[data-side-act="settings"]'))));
  await serveSnapshot(null);
  await expectPage("the queue back: the empty pool invites a pick again", (prompt) => {
    const el = document.querySelector(".reviews-pool-empty");
    return Boolean(document.querySelector(".reviews-row[data-key]")) && el && !el.hidden && el.textContent === prompt;
  }, POOL_PROMPT);

  // --- ⚙ opens Reviews settings ----------------------------------------------------------
  await page.click('.reviews-side-foot [data-side-act="settings"]');
  await expectPage("⚙ in the footer opens Reviews settings", () => {
    const settings = document.querySelector("#reviewsSettings");
    return settings && !settings.hidden && settings.contains(document.activeElement)
      && /Repositories/u.test(document.querySelector("#reviewsSettingsForm")?.textContent || "");
  });
  // Opened over the page, its fields still take typing (the page's Normal mode
  // swallows bare keys; the settings modal must own them first). Escape discards.
  const promptBefore = await page.$eval("#reviewsSettingsForm textarea", (el) => el.value);
  await page.focus("#reviewsSettingsForm textarea");
  await page.keyboard.type("jko");
  const promptAfter = await page.$eval("#reviewsSettingsForm textarea", (el) => el.value);
  check("… and its fields take typing over the page", promptAfter !== promptBefore && promptAfter.replace("jko", "") === promptBefore,
    JSON.stringify(promptAfter.slice(0, 40)));
  await press("Escape");
  await expectPage("Escape closes settings back onto the Reviews page", () =>
    document.querySelector("#reviewsSettings").hidden && !document.querySelector("#reviewsView").hidden
    && document.activeElement === document.querySelector("#reviewsView"));

  // --- o / O elsewhere never open Reviews ----------------------------------------------
  await press("o");
  await page.waitForFunction(() => document.querySelector("#reviewsView").hidden);
  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("c");
  // The picker focuses its list once the listing loads; wait so that focus
  // move cannot land after (and undo) the o below.
  await page.waitForFunction(() => !document.querySelector("#filePicker").hidden
    && document.activeElement === document.querySelector("#filePickerList"));
  await press("O", { shift: true });
  await press("o");
  await settle();
  const inPicker = await page.evaluate(() => ({
    reviews: !document.querySelector("#reviewsView").hidden,
    picker: !document.querySelector("#filePicker").hidden,
    active: document.activeElement?.id || document.activeElement?.className || "",
  }));
  check("o / O inside the file picker do not open Reviews", !inPicker.reviews && inPicker.picker, JSON.stringify(inPicker));
  check("o in the picker keeps its open-by-path meaning", inPicker.active === "filePickerOpenPath", JSON.stringify(inPicker));
  await page.evaluate(async () => (await import("/js/picker.js")).closePicker());
  await page.waitForFunction(() => document.querySelector("#filePicker").hidden);

  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("a");
  await page.waitForFunction(() => !document.querySelector("#linearInboxView").hidden, { timeout: 8000 });
  await press("o");
  await settle();
  check("o inside the Linear Inbox stays the Inbox's own verb", await page.evaluate(() =>
    document.querySelector("#reviewsView").hidden && !document.querySelector("#linearInboxView").hidden));
  await page.click("#serviceBack");
  await page.waitForFunction(() => document.querySelector("#linearInboxView").hidden);

  // --- o / O with Reviews off in Settings, the plugin still on (2.9c) -----------------
  // integrations.prReviews.enabled is live: Settings can turn it off while the
  // plugin runs until a restart. The client's o then only toasts in the opening
  // direction; an open page still closes on it.
  await page.evaluate(() => {
    window.__reviewsNotices = [];
    window.addEventListener("app:notice", (event) => window.__reviewsNotices.push(event.detail?.message));
    document.querySelector("#keyboardSink")?.focus();
  });
  await press("o");
  await expectPage("setting off: o opens the page while the setting is on", () => !document.querySelector("#reviewsView").hidden);
  reviewsSetting = false;
  await page.evaluate(async () => (await import("/js/core/integrations.js")).refreshIntegrations());
  await press("o");
  await expectPage("setting off: o still closes an open page (only the opening direction is gated)", () =>
    document.querySelector("#reviewsView").hidden);
  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("o");
  await press("O", { shift: true });
  await settle();
  const settingOff = await page.evaluate(() => ({
    notices: window.__reviewsNotices.filter((text) => text === "Reviews is off: enable it in Settings").length,
    open: !document.querySelector("#reviewsView").hidden,
  }));
  check("setting off: o and O each say \"Reviews is off: enable it in Settings\" and open nothing",
    settingOff.notices === 2 && !settingOff.open, JSON.stringify(settingOff));
  reviewsSetting = true;
  await page.evaluate(async () => (await import("/js/core/integrations.js")).refreshIntegrations());

  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("i");
  let editing = await page.waitForFunction(() => document.activeElement?.closest?.("main.workspace .xterm"), { timeout: 3000 }).then(() => true, () => false);
  if (!editing) {
    await page.click("main.workspace .xterm-screen");
    editing = await page.waitForFunction(() => document.activeElement?.closest?.("main.workspace .xterm"), { timeout: 3000 }).then(() => true, () => false);
  }
  check("a workspace terminal enters edit mode", editing);
  await settle(300);
  await page.keyboard.type("of");
  await settle();
  const typed = framesFor(workspaceTerminal.id).filter((frame) => frame.type === "input").map((frame) => frame.data).join("");
  check("o / f typed in a workspace terminal reach its pty", typed.includes("o") && typed.includes("f"), JSON.stringify(typed));
  check("… and Reviews stays closed", await page.evaluate(() => document.querySelector("#reviewsView").hidden));

  // A pointer opener (the chip, a toast) takes focus before the page opens; its
  // entryFocus still lets o hand typing back to the workspace terminal.
  await page.evaluate(async () => {
    const entryFocus = document.activeElement;
    entryFocus.blur();
    (await import("/plugins/pr-reviews/client/legacy/reviews-page.js")).openReviewsPage({ entryFocus });
  });
  await expectPage("a pointer-opened page takes the keys", () =>
    !document.querySelector("#reviewsView").hidden && document.activeElement === document.querySelector("#reviewsView"));
  await press("o");
  await expectPage("o goes back to the workspace terminal the opener left", () =>
    document.querySelector("#reviewsView").hidden && document.activeElement?.closest?.("main.workspace .xterm"));
  const typedBeforeReturn = typed.length;
  await page.keyboard.type("w");
  await settle();
  const typedAfterReturn = framesFor(workspaceTerminal.id).filter((frame) => frame.type === "input").map((frame) => frame.data).join("");
  check("… where typing reaches its pty again", typedAfterReturn.length > typedBeforeReturn && typedAfterReturn.slice(typedBeforeReturn).includes("w"),
    JSON.stringify(typedAfterReturn.slice(typedBeforeReturn)));

  // The same through a real click on the chip's glyph: the press moves focus to
  // the button before the page opens.
  await page.click("#reviewsServiceToggle");
  await expectPage("a click on the Reviews glyph opens the page with the keys", () =>
    !document.querySelector("#reviewsView").hidden && document.activeElement === document.querySelector("#reviewsView"));
  await press("o");
  await expectPage("o after a glyph click goes back to the workspace terminal", () =>
    document.querySelector("#reviewsView").hidden && document.activeElement?.closest?.("main.workspace .xterm"));
  await page.keyboard.type("v");
  await settle();
  const typedAfterGlyph = framesFor(workspaceTerminal.id).filter((frame) => frame.type === "input").map((frame) => frame.data).join("");
  check("… where typing reaches its pty", typedAfterGlyph.slice(typedAfterReturn.length).includes("v"), JSON.stringify(typedAfterGlyph.slice(typedAfterReturn.length)));

  // Escape closes it the same way; a held Escape's repeats then land in the
  // workspace terminal and must not drop it out of edit mode.
  await page.click("#reviewsServiceToggle");
  await expectPage("the glyph reopens the page with the keys", () =>
    !document.querySelector("#reviewsView").hidden && document.activeElement === document.querySelector("#reviewsView"));
  const inputsBeforeEsc = framesFor(workspaceTerminal.id).filter((frame) => frame.type === "input").length;
  await page.keyboard.down("Escape");
  await expectPage("Escape after a glyph click goes back to the workspace terminal", () =>
    document.querySelector("#reviewsView").hidden && document.activeElement?.closest?.("main.workspace .xterm"));
  await page.keyboard.down("Escape"); // the held key's auto-repeat, now in the terminal
  await settle();
  await page.keyboard.up("Escape");
  await page.keyboard.type("x");
  await settle();
  const afterHeldEsc = framesFor(workspaceTerminal.id).filter((frame) => frame.type === "input").slice(inputsBeforeEsc).map((frame) => frame.data).join("");
  check("… a held Escape leaves it in edit mode (typing reaches its pty, no ESC sent)", afterHeldEsc.includes("x") && !afterHeldEsc.includes("\x1b"), JSON.stringify(afterHeldEsc));

  // --- A boot that cannot list the queue yet still restores the open windows -----------
  // gh offline / identity unverified at load: the page must not count itself
  // restored with no windows, or the first full snapshot would bring none back.
  await page.evaluate((ids) => window.localStorage.setItem("report-viewer-reviews-open-v1", JSON.stringify(ids)), [runIds[41], runIds[12786]]);
  snapshotOverride = { ...cloneContract(SNAPSHOT_VARIANTS.loading), loading: false, refreshing: false };
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__workspaces?.ready?.(), { timeout: 15000 });
  await page.evaluate(() => window.__plugins.ready());
  await page.evaluate(async () => (await import("/plugins/pr-reviews/client/legacy/reviews-page.js")).openReviewsPage());
  await expectPage("after a reload the page opens on an identity-less snapshot", () => !document.querySelector("#reviewsView").hidden
    && /Nothing needs you/u.test(document.querySelector('.reviews-panel[data-panel="needYou"]')?.textContent || ""));
  await settle();
  check("… and opens no window from it", await page.$$eval(".reviews-window", (els) => els.length === 0));
  await serveSnapshot(null);
  await expectPage("the first snapshot that lists the queue restores both remembered windows, connected", (list) =>
    list.every(({ selector, terminalId }) => document.querySelector(selector)
      && window.__probeSockets.some((ws) => ws.url.includes(`/api/terminals/${terminalId}/socket`) && ws.readyState === 1)),
  [{ selector: windowSelector(41), terminalId: real[41] }, { selector: windowSelector(12786), terminalId: real[12786] }]);

  // --- hygiene ---------------------------------------------------------------------------
  check("the page launched no review but the exited #12712's two fresh starts (plain and with an add-on) and #12799's add-on starts",
    postsTo("/api/pr-reviews/runs").length === 2 + addOnStarts
    && postsTo("/api/pr-reviews/runs").every((entry) => entry.body?.number === 12712 || entry.body?.number === 12799),
    JSON.stringify(postsTo("/api/pr-reviews/runs").map((entry) => entry.body?.number)));
  check("only run commands, refreshes, those starts and #12771's Restore were posted", posts.every((entry) =>
    entry.path === "/api/pr-reviews/refresh" || entry.path === "/api/pr-reviews/runs" || /^\/api\/pr-reviews\/runs\/[^/]+\/(send|restart|ack)$/u.test(entry.path)
    || entry.path === `/api/pr-reviews/runs/${runIds[12771]}/restore`), JSON.stringify(posts.map((entry) => entry.path)));
  const ghLines = fs.existsSync(ghLog) ? fs.readFileSync(ghLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  check("the fake gh served GETs only", ghLines.every((line) => !line.refused && line.argv[0] === "api"), `${ghLines.length} call(s)`);
  const stubCalls = fs.existsSync(realGhAttempts) ? fs.readFileSync(realGhAttempts, "utf8") : "";
  check("the real gh was never invoked", stubCalls === "", stubCalls);

  // --- plugin served flip (3.15, 3.16) ------------------------------------------------------
  // A server that lists the pr-reviews plugin off when the page loads (3.16)
  // loads no client: no o, page, opener, chip or stylesheet, and nothing asks
  // /api/pr-reviews. A tab that loaded the client keeps it: a restart that
  // turns the plugin off flips it to the turned-off banner on its next poll
  // and back (tabs reconnect, never reload).
  const offBanner = () => [...document.querySelectorAll("#reviewsView .reviews-banner")]
    .some((el) => el.textContent.includes("Reviews are turned off on this server."));
  const delta = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("reviews:notification-delta")));
  pluginState = "off";
  served.assets = 0;
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__workspaces?.ready?.(), { timeout: 15000 });
  served.reviewsGets = 0;
  const offAtLoad = await page.evaluate(async () => {
    const ready = await window.__plugins.ready();
    const { pluginHost } = await import("/js/core/plugin-host.js");
    return {
      entry: (ready.plugins || []).find((plugin) => plugin.id === "pr-reviews")?.state ?? null,
      key: Boolean(pluginHost.keys.match("o")),
      page: pluginHost.pages.list().some((entry) => entry.id === "reviews-page"),
      opener: Boolean(pluginHost.openers.get("reviews")),
      link: Boolean(document.querySelector('link[data-plugin="pr-reviews"]')),
      // 4.28b: the client renders the markup, so none of it is in the page.
      markup: ["reviewsServiceNavigation", "prReviewsWidget", "reviewsView", "reviewsSettings"].filter((id) => document.getElementById(id)),
    };
  });
  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("o");
  await settle(500);
  const offAtLoadView = await page.evaluate(() => document.querySelector("#reviewsView")?.hidden === false);
  check("served: a server listing the plugin off at load loads no client or stylesheet: no o, page, opener or markup (chip, page, settings, nav tab), and nothing asks /api/pr-reviews",
    offAtLoad.entry !== "active" && !offAtLoad.key && !offAtLoad.page && !offAtLoad.opener && !offAtLoad.link && offAtLoad.markup.length === 0
      && !offAtLoadView && served.assets === 0 && served.reviewsGets === 0,
    JSON.stringify({ ...offAtLoad, offAtLoadView, assets: served.assets, gets: served.reviewsGets }));
  pluginState = "on";
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__workspaces?.ready?.(), { timeout: 15000 });
  await page.evaluate(() => window.__plugins.ready());
  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("o");
  await expectPage("served: the plugin on again, a reload loads the client and the page lists the queue", () =>
    document.querySelectorAll("#reviewsView .reviews-row[data-key]").length > 0
    && ![...document.querySelectorAll("#reviewsView .reviews-banner")].some((el) => el.textContent.includes("turned off")), undefined, 5000);
  check("served: …read from /api/pr-reviews", served.reviewsGets >= 1, `${served.reviewsGets} GET(s)`);
  // A forced refresh that meets the stub flips the page at once, not on the
  // next poll: a delta's poll just ran, so the next is POLL_ACTIVE_MS (5 s) away.
  const getsBeforeRefresh = served.reviewsGets;
  await delta();
  for (let i = 0; i < 100 && served.reviewsGets === getsBeforeRefresh; i += 1) await sleep(20);
  await settle(100);
  stubReviews = true;
  pluginState = "off";
  const postsBeforeRefresh = served.reviewsPosts;
  await press("R", { shift: true });
  await expectPage("served: Shift+R meeting the host's stub shows the turned-off banner well before the next poll", offBanner, undefined, 1500);
  check("served: …after one stubbed POST /refresh", served.reviewsPosts === postsBeforeRefresh + 1,
    `${served.reviewsPosts - postsBeforeRefresh} POST(s)`);
  stubReviews = false;
  pluginState = "on";
  await delta();
  await expectPage("served: on again, the next poll lists the queue", () =>
    document.querySelectorAll("#reviewsView .reviews-row[data-key]").length > 0, undefined, 3000);
  stubReviews = true;
  pluginState = "off";
  await delta();
  await expectPage("served: the host's stub answer flips the page to turned off", offBanner, undefined, 3000);
  const getsWhileOff = served.reviewsGets;
  const configsWhileOff = served.configGets;
  await delta();
  await sleep(1000);
  check("served: while off, a poll reads /api/config, never /api/pr-reviews",
    served.reviewsGets === getsWhileOff && served.configGets > configsWhileOff,
    JSON.stringify({ gets: served.reviewsGets - getsWhileOff, configs: served.configGets - configsWhileOff }));
  const postsWhileOff = served.reviewsPosts;
  const offStart = await page.evaluate(() => import("/plugins/pr-reviews/client/legacy/reviews-api.js")
    .then((m) => m.startReview({ repository: "acme/widgets", number: 1 }).then(() => "started", (e) => e.code)));
  check("served: while off, a command throws 'disabled' and posts nothing", offStart === "disabled" && served.reviewsPosts === postsWhileOff,
    JSON.stringify({ offStart, posts: served.reviewsPosts - postsWhileOff }));
  stubReviews = false;
  pluginState = "on";
  await delta();
  await expectPage("served: back on, the cards come back", () =>
    document.querySelectorAll("#reviewsView .reviews-row[data-key]").length > 0, undefined, 3000);
  check("no page errors", errors.length === 0, errors.join(" | "));
}

// --- REAL-SERVER MODE ------------------------------------------------------------
// The page against the real review service: real snapshot, real launch, a real
// review terminal running the fake Codex, a real send, the fake GitHub moving
// forward and a read-only readback.
let real = null;

async function until(read, timeoutMs = 15_000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

async function realMain() {
  // The owner's server: REVIEWS_CODEX_BYPASS=1 (the plist line) keeps reviews in
  // full access (phase 0 increment 0.10; probe-pr-reviews-browser's real mode
  // pins the sandboxed default).
  real = await bootReviewsRealServer({ kind: "reviews-page-real", env: {
    SCRIPTORIUM_REVIEWS_CODEX_BYPASS: "1", SCRIPTORIUM_BROWSER_SCROLLBACK: String(BROWSER_SCROLLBACK),
  } });
  const { api } = real;
  const base = real.base;
  checkGhStubbed(`${real.root}/bin:/usr/bin:/bin:/usr/sbin:/sbin`, path.join(real.root, "bin", "gh"));

  // A normal workspace with its own terminal, as in daily use.
  const { workspace } = (await api("POST", "/api/workspaces/create", { name: "Normal workspace", baseTerminalDir: real.root })).json;
  const workspaceTerminal = (await api("POST", "/api/terminals", { cols: 100, rows: 24, workspaceId: workspace.id })).json.terminal;
  await api("POST", "/api/workspaces/add-item", { id: workspace.id, type: "terminal", ref: { terminalId: workspaceTerminal.id } });

  const snapshot = await until(async () => {
    const response = await api("GET", "/api/pr-reviews");
    return response.status === 200 && !response.json?.loading && response.json?.cards?.length ? response.json : null;
  }, 20_000, 250);
  check("the real service answers a queue snapshot", Boolean(snapshot), JSON.stringify((await api("GET", "/api/pr-reviews")).json)?.slice(0, 300));
  if (!snapshot) return;

  browser = await launchBrowser({ dir: real.harness.baseDir, headless: true, args: ["--no-first-run", "--disable-background-networking"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== base || request.method() === "GET") return;
    let body = null;
    try { body = JSON.parse(request.postData() || "{}"); } catch { body = null; }
    if (url.pathname === "/api/notifications/ack") acks.push(body);
    if (url.pathname.startsWith("/api/pr-reviews")) posts.push({ path: url.pathname, body });
  });
  await captureTerminalSockets();

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__workspaces?.ready?.(), { timeout: 15000 });
  await page.evaluate(() => window.__plugins.ready());
  await page.evaluate(async (id) => {
    const { openWorkspace } = await import("/js/workspace.js");
    await openWorkspace(id);
  }, workspace.id);
  await page.waitForSelector("main.workspace .xterm", { timeout: 15000 });
  await expectPage("the Reviews chip shows for the real service", () => {
    const widget = document.querySelector("#prReviewsWidget");
    return widget && !widget.hidden;
  }, undefined, 15000);

  // --- o opens the page; the queue is the server's ------------------------------------
  await page.evaluate(() => document.querySelector("#keyboardSink")?.focus());
  await press("o");
  await expectPage("o opens the Reviews page", () =>
    !document.querySelector("#reviewsView").hidden && document.activeElement === document.querySelector("#reviewsView"));
  // The page's stylesheet is the plugin's (3.16), linked by the loader.
  await expectPage("the moved stylesheet applies: the plugin's styles.css is loaded and #reviewsView is position: fixed", () =>
    Boolean(document.querySelector('link[data-plugin="pr-reviews"]')?.sheet)
    && getComputedStyle(document.querySelector("#reviewsView")).position === "fixed", undefined, 8000);
  const panelSections = { needYou: ["failed", "needYou"], running: ["running"], waiting: ["waitingOnAuthor"], approved: ["approved"], done: ["doneToday", "closedUpstream"] };
  const expectedRows = Object.fromEntries(Object.entries(panelSections).map(([panel, sections]) =>
    [panel, sections.flatMap((section) => snapshot.cards.filter((card) => card.section === section).map((card) => card.key))]));
  await expectPage("the page's panels list exactly the server snapshot's cards", (want) =>
    Object.entries(want).every(([panel, keys]) => JSON.stringify([...document.querySelectorAll(`.reviews-panel[data-panel="${panel}"] .reviews-row[data-key]`)]
      .map((row) => row.dataset.key)) === JSON.stringify(keys)), expectedRows, 10000);
  check("NEED YOU holds the scenario's requests", expectedRows.needYou.length >= 5 && expectedRows.waiting.length >= 1, JSON.stringify(expectedRows));

  // --- ⏎ on a NEW card launches a real session -----------------------------------------
  const KEY = `${REPO}#12760`;
  const card = snapshot.cards.find((entry) => entry.key === KEY);
  check("#12760 is a NEW request with a Review primary", card?.tag?.kind === "new" && card?.primary === "review", JSON.stringify(card?.tag));
  for (let i = 0; i < 16; i += 1) {
    if (await page.evaluate(() => document.querySelector(".reviews-row.is-current")?.dataset.key) === KEY) break;
    await press("j");
    await settle(60);
  }
  await expectPage("j walks the queue to #12760", (key) => document.querySelector(".reviews-row.is-current")?.dataset.key === key, KEY);
  await press("Enter");
  const run = await until(async () => (await api("GET", "/api/pr-reviews")).json?.cards?.find((entry) => entry.key === KEY)?.run || null, 15_000);
  check("⏎ posted exactly one launch for #12760", postsTo("/api/pr-reviews/runs").length === 1
    && postsTo("/api/pr-reviews/runs")[0]?.body?.number === 12760, JSON.stringify(postsTo("/api/pr-reviews/runs").map((entry) => entry.body)));
  check("the server tracks a run with a review terminal", Boolean(run?.id && run.terminalId), JSON.stringify(run)?.slice(0, 300));
  if (!run?.id) return;
  const windowSel = `.reviews-window[data-run-id="${run.id}"]`;
  await expectPage("the new session opens as the focused (only) window", (selector) =>
    document.querySelector(selector)?.classList.contains("is-focused") && document.querySelectorAll(".reviews-window").length === 1, windowSel, 10000);
  await expectPage("the new session's review xterm is built", (selector) => Boolean(document.querySelector(`${selector} .xterm`)), windowSel, 10000);
  await checkXtermDepths(base);

  const start = (await until(() => real.codexStarts()[0] || null, 15_000)) || null;
  check("Codex starts in the mapped repository folder", start?.cwd === real.repo, JSON.stringify(start?.cwd));
  check("Codex starts with the first prompt for #12760", String(start?.argv?.at(-1) || "").includes("/pull/12760") && start?.argv?.at(-2) === "--",
    JSON.stringify(start?.argv?.slice(-2)));
  let codexPermission = null;
  try {
    codexPermission = JSON.parse(fs.readFileSync(path.join(real.harness.stateDir, "pr-reviews", "launches", `${run.terminalId}.json.claimed`), "utf8")).codexPermission;
  } catch { /* checked below */ }
  const agent = (await api("GET", "/api/pr-reviews")).json?.agent;
  check("the owner's bypass flag: the descriptor, Codex's argv and the snapshot all say full access",
    codexPermission === "bypass" && (start?.argv || []).includes("--dangerously-bypass-approvals-and-sandbox") &&
      !(start?.argv || []).includes("--sandbox") && agent?.access === "full" && agent?.approvals === "never",
    JSON.stringify({ codexPermission, agent }));
  await expectPage("the footer's agent line says full access", () =>
    /· full access ·/u.test(document.querySelector(".reviews-side-foot .reviews-foot-agent")?.textContent || ""));

  const ready = await until(async () => {
    const view = (await api("GET", `/api/pr-reviews/runs/${run.id}`)).json?.run;
    return view?.state === "ready" && view.canSend ? view : null;
  }, 30_000, 250);
  check("the launch turn ends on Codex's real Stop hook → READY (can send)", Boolean(ready) && real.stopHooks().length >= 1,
    JSON.stringify({ hooks: real.stopHooks().length, state: (await api("GET", `/api/pr-reviews/runs/${run.id}`)).json?.run?.state }));
  await expectPage("the window header shows READY", (selector) =>
    document.querySelector(`${selector} .reviews-window-head .reviews-prc`)?.dataset.kind === "ready", windowSel, 15000);
  // The one Reviews notification, once the finished turn has settled.
  const readyCard = await until(async () =>
    ((await api("GET", "/api/notifications")).json?.notifications || []).find((entry) => entry.id === `reviews:${run.id}`) || null, 15_000, 250);
  check("READY raises the one reviews:<runId> notification (action priority)", readyCard?.source === "reviews" && readyCard.priority === "action"
    && readyCard.title === "Review ready · #12760" && readyCard.raw?.terminalId === run.terminalId, JSON.stringify(readyCard)?.slice(0, 300));

  // --- i / Esc never reach Codex -----------------------------------------------------------
  const inputsBefore = real.codexInputHex().length;
  await press("i");
  await expectPage("i enters Insert on the review session", (selector) =>
    document.querySelector("#reviewsView").dataset.mode === "insert"
    && document.querySelector(selector)?.querySelector(".reviews-term-body")?.contains(document.activeElement), windowSel);
  await settle(300);
  await press("Escape");
  await expectPage("Escape returns to Normal with the page focused", () =>
    document.querySelector("#reviewsView").dataset.mode === "normal" && document.activeElement === document.querySelector("#reviewsView"));
  await settle(600);
  check("Escape in the review xterm never reaches Codex (no input at all, no lone ESC)",
    real.codexInputHex().length === inputsBefore && !real.codexInputHex().includes("1b")
    && !framesFor(run.terminalId).some((frame) => frame.type === "input" && frame.data === "\x1b"),
  JSON.stringify(real.codexInputHex().slice(inputsBefore)));

  // --- f → 1 sends the user's Approve phrase -------------------------------------------------
  await press("f");
  await expectPage("f opens the Verdict menu for the focused session", () => {
    const menu = document.querySelector(".reviews-menu.is-verdict");
    return menu && /VERDICT · #12760/u.test(menu.textContent) && /sends to 760/u.test(menu.textContent);
  });
  const menu = await page.evaluate(() => [...document.querySelectorAll(".reviews-menu .reviews-mi[data-index]")].map((el) => ({
    label: el.querySelector(".t")?.textContent, key: el.querySelector(".kbd")?.textContent, off: el.classList.contains("is-off"),
  })));
  check("the menu offers Approve 1 · Approve with findings 2 · Post findings 3 · Re-review latest r, all enabled",
    JSON.stringify(menu.map((item) => [item.label, item.key])) === JSON.stringify([["Approve", "1"], ["Approve with findings", "2"], ["Post findings", "3"], ["Re-review latest", "r"]])
    && menu.every((item) => !item.off), JSON.stringify(menu));
  const phrase = snapshot.preferences.verdictPhrases.approve;
  check("Approve's phrase is the default", phrase === "approve without comment", phrase);
  await press("1");
  const sent = await until(() => postsTo(`/runs/${run.id}/send`)[0]?.body || null, 5000, 50);
  check("1 posts one Approve send for that run", sent?.kind === "approve" && CLIENT_REQUEST_ID_PATTERN.test(sent?.clientRequestId || ""), JSON.stringify(sent));
  const inputs = await until(() => {
    const chunks = real.codexInputHex().slice(inputsBefore);
    return chunks.join("").includes("0d") ? chunks : null;
  }, 10_000, 100);
  const pasted = hexOf(`\x1b[200~${phrase}\x1b[201~`);
  check("Codex received exactly the bracketed paste, then a separate Enter",
    (inputs || []).join("") === `${pasted}0d` && (inputs || []).at(-1) === "0d", JSON.stringify(inputs));
  check("the fake gh served GETs only so far (no write was attempted)", real.ghReadOnly().bad.length === 0 && real.ghReadOnly().calls > 0,
    JSON.stringify(real.ghReadOnly().bad.slice(0, 2)));

  await expectPage("the header shows POSTING while GitHub has no review yet", (selector) =>
    document.querySelector(`${selector} .reviews-window-head .reviews-prc`)?.dataset.kind === "posting", windowSel, 15000);
  const verdictTurn = await until(() => real.stopHooks().length >= 2, 15_000);
  check("the verdict turn ends on Codex's Stop hook too", Boolean(verdictTurn), String(real.stopHooks().length));

  // --- GitHub shows the user's review → Shift+R reads it back -------------------------------
  real.submitReview(KEY, "APPROVED");
  const refreshesBefore = postsTo("/api/pr-reviews/refresh").length;
  const approved = await until(async () => {
    if (await page.evaluate((selector) => document.querySelector(`${selector} .reviews-window-head .reviews-prc`)?.dataset.kind === "approved", windowSel)) return true;
    await page.evaluate(() => document.activeElement?.closest?.(".reviews-menu") || document.querySelector("#reviewsView").focus());
    await press("R", { shift: true });
    await sleep(3500); // the service's forced-refresh floor is 3s
    return false;
  }, 30_000, 0);
  check("Shift+R forces a GitHub refresh", postsTo("/api/pr-reviews/refresh").length > refreshesBefore);
  const chip = await page.evaluate((selector) => {
    const el = document.querySelector(`${selector} .reviews-window-head .reviews-prc`);
    return el && { label: el.querySelector(".s")?.textContent, text: el.textContent };
  }, windowSel);
  check("the readback shows APPROVED ✓ in the header", Boolean(approved) && chip?.label === "APPROVED" && chip.text.includes("✓"), JSON.stringify(chip));
  const server = (await api("GET", `/api/pr-reviews/runs/${run.id}`)).json?.run;
  const readback = server?.verdict?.readback;
  check("the server's run matched the readback (APPROVED on the PR's head)", server?.state === "matched" && readback?.status === "matched"
    && readback.review?.state === "APPROVED" && readback.review.commitId === real.scenario().pulls.find((pull) => pull.number === 12760)?.head?.sha,
  JSON.stringify({ state: server?.state, readback }));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "page-real-approved.png") });

  // --- isolation: the review terminal stays off the hot path -------------------------------
  const live = (await api("GET", "/api/notifications")).json?.notifications || [];
  const history = (await api("GET", "/api/notifications/history")).json?.history || [];
  const tasks = (await api("GET", "/api/tasks")).json?.tasks || [];
  check("no agent:<id> card for the review terminal (live or history)",
    !live.some((entry) => entry.id === `agent:${run.terminalId}`) && !history.some((entry) => entry.id === `agent:${run.terminalId}`));
  check("no WAKE hot item for the review terminal", !tasks.some((task) => task.id === `hot:${run.terminalId}`), JSON.stringify(tasks.map((task) => task.id)));
  check("… after two real Stop hooks and a Reviews notification (the checks are not vacuous)", real.stopHooks().length >= 2 && Boolean(readyCard));

  // --- leaving the page keeps the session -----------------------------------------------
  await page.evaluate(() => document.querySelector("#reviewsView").focus());
  await press("o");
  await expectPage("o leaves the page", () => document.querySelector("#reviewsView").hidden);
  check("leaving the page keeps the session socket open", await page.evaluate((id) =>
    window.__probeSockets.filter((ws) => ws.url.includes(`/api/terminals/${id}/socket`)).some((ws) => ws.readyState === 1), run.terminalId));

  // --- hygiene ------------------------------------------------------------------------------
  const gh = real.ghReadOnly();
  check("the fake gh only ever saw `gh api --method GET` reads", gh.calls > 0 && gh.bad.length === 0, JSON.stringify(gh.bad.slice(0, 2)));
  check("the real gh was never invoked", real.realGhAttempts() === "", real.realGhAttempts());
  check("the page posted only launch, send and refresh", posts.every((entry) =>
    ["/api/pr-reviews/runs", "/api/pr-reviews/refresh", `/api/pr-reviews/runs/${run.id}/send`].includes(entry.path)), JSON.stringify(posts.map((entry) => entry.path)));
  check("no page errors", errors.length === 0, errors.join(" | "));
}

try {
  if (CONTRACT) await main();
  else await realMain();
} catch (error) {
  check("probe ran to completion", false, error.stack || error.message);
  if (real) process.stdout.write(`\n--- server log (tail) ---\n${real.harness.logs().slice(-2500)}\n`);
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  await real?.teardown().catch(() => {});
  pkillFixture();
  fs.rmSync(fixtureDir, { recursive: true, force: true });
}
finish(CONTRACT ? "probe-reviews-page-browser (contract)" : "probe-reviews-page-browser");
