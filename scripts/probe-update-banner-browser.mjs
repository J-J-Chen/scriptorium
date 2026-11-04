#!/usr/bin/env node
// Isolated server + headless browser probe for the stale-FE banner (phase 5
// increment 5.9: public/js/update-banner.js, the boot-change hooks in
// core/server-restart.js, the pending flag and geometry hold in
// core/restart-reload.js). The server restarts on its own state dir with a
// probe-only asset salt (SCRIPTORIUM_TEST_ASSET_SALT: a new salt reads as new
// page code, honoured on this probe instance only):
//   1. same salt -> the boot change is decided "current": no banner, no reload;
//   2. a new salt -> one sticky "Scriptorium updated to v<version>" toast
//      (/api/config build, 5.8: package.json's version; the module's title
//      for a server without build: "a new build") with Reload on
//      a visible page (no reload); a second boot change updates that toast,
//      never stacks another; its Reload reloads the page;
//   3. autoReload true (the default preset) and a hidden page with no draft
//      -> armed, then reloads after the 2-10 s jitter, having set
//      sessionStorage "app:auto-reloaded"; that page, the sole viewer of a
//      terminal (the server makes it the controller), sends no resize frame
//      (no {resize, fit:1}, no claim) while hidden, even when its window
//      shrinks, and the pty keeps its size; made visible, it fits once and the
//      flag is cleared;
//   4. a hidden page per case across ONE restart, each in a browser context of
//      its own (no localStorage shared: the Requests console restores drafts
//      from it): a page with no draft reloads, and a page stays (banner only,
//      its decision naming that case's own element) with text in each of: the Slack
//      composer, Linear compose and an open Slack message edit (no isolated
//      instance can open those without live Slack or Linear, so a textarea
//      of the same kind is placed in the plugin's own container when it
//      exists (the Slack messages master, the Linear issue master), else in
//      body, built as each module builds it), the real Reviews settings modal
//      (its plugin served in page) edited, then re-rendered by an add-on's
//      removal (the edit now in its markup, focus on a button: it holds by
//      its [data-draft]),
//      a Slack draft kept after its window closed and a Linear compose draft
//      whose form is gone (the real modules: their text lives only in
//      memory, so each holds through app:auto-reload's holdDraft),
//      the Requests composer (#rqComposer) and new-request body (#rqBody)
//      (both real, from a seeded request; the form opens once the console has
//      shown the request, and is checked in place right before the restart),
//      a focused empty text field, a
//      [data-draft] that appears during the jitter, and a cancelled
//      app:auto-reload event. The Reviews composer is the review session's
//      xterm: its text lives in the pty, so the guard skips .xterm by rule and
//      that page reloads (pinned here, a documented deviation);
//   5. the legacy budget preset -> /api/config autoReload false: a hidden,
//      draft-free page shows the banner only;
//   6. the Restart button's own restart (its POST answered in page, the clock
//      shifted past its 30 s slow mark): its [Reload] offer is the only one;
//      the banner leaves that boot to the button;
//   7. the server SIGKILLed after a hidden page armed, before its jitter
//      ended: the jitter-end /api/config read finds no server, so the page
//      stays (banner only, "server-down", no auto-reload flag); the server
//      back on a new boot re-arms it and it reloads.
// Visibility is emulated: every document overrides Document.prototype
// visibilityState/hidden from sessionStorage "probe:visibility" (set before
// load, so an auto-reloaded page boots hidden) and the probe dispatches
// visibilitychange. A real background tab's timer throttling is not modelled.
//
// Usage: node scripts/probe-update-banner-browser.mjs [--verbose]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROBE_DEFAULT_SETTINGS,
  bootProbeServer,
  check,
  finish,
  launchBrowser,
  sleep,
  stateTokenHeaders,
  tmpDir,
} from "./probe-lib.mjs";
import { CLEANUP_EXAMPLES, SNAPSHOT_VARIANTS, cloneContract } from "./fixtures/pr-reviews-contract.mjs";
import { prReviewsPluginAsset } from "./fixtures/pr-reviews-plugin-assets.mjs";

const VERBOSE = process.argv.includes("--verbose");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SALT = "SCRIPTORIUM_TEST_ASSET_SALT";
const JITTER_MAX_MS = 10000;

// Reaped: the server's env and Chrome's profile name it.
const tmp = tmpDir("update-banner", { reap: true });
for (const d of ["workspaces", "app"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_WEBGL: "0",
  REPORT_VIEWER_WINDOW_DESCRIPTIONS: "0",
  REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
  // The Requests console (its composer, new-request form and Restart button).
  REPORT_VIEWER_REQUESTS: "1",
  [SALT]: "salt-1",
};
const REQUEST_ID = "req_banner1";

// A request whose server-side change merged and waits on a restart (as
// probe-restart-button-browser seeds it): its thread has the Restart button
// and the follow-up composer.
function seedRequest(stateDir) {
  const at = "2026-01-01T00:00:00.000Z";
  fs.mkdirSync(path.join(stateDir, "requests"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "requests", `${REQUEST_ID}.json`),
    JSON.stringify({
      id: REQUEST_ID,
      title: "Update banner probe ZUPB1",
      kind: "feature",
      status: "needs-restart",
      needsRestart: true,
      createdAt: at,
      updatedAt: at,
      thread: [
        { id: "t1", role: "user", text: "A server-side change.", at },
        {
          id: "t2",
          role: "system",
          text: "Merged to main. Restart the server to ship it.",
          at,
          meta: { kind: "merged", needsRestart: true, commits: ["0123456789abcdef"], filesTouched: ["server.js"] },
        },
      ],
      runs: [],
    }),
  );
}

// Installed in every document before its scripts run.
function instrumentPage() {
  // Emulated visibility, kept per tab across reloads.
  const VIS_KEY = "probe:visibility";
  let forced = null;
  try {
    forced = sessionStorage.getItem(VIS_KEY);
  } catch {
    forced = null;
  }
  const proto = Object.getPrototypeOf(Object.getPrototypeOf(document));
  const realVisibility = Object.getOwnPropertyDescriptor(proto, "visibilityState");
  const realHidden = Object.getOwnPropertyDescriptor(proto, "hidden");
  Object.defineProperty(proto, "visibilityState", {
    configurable: true,
    get() {
      return forced || realVisibility.get.call(this);
    },
  });
  Object.defineProperty(proto, "hidden", {
    configurable: true,
    get() {
      return forced ? forced === "hidden" : realHidden.get.call(this);
    },
  });
  window.__probeSetVisibility = (next) => {
    forced = next === "hidden" ? "hidden" : "visible";
    try {
      if (forced === "hidden") sessionStorage.setItem(VIS_KEY, "hidden");
      else sessionStorage.removeItem(VIS_KEY);
    } catch {
      // the probe reads the result
    }
    document.dispatchEvent(new Event("visibilitychange"));
  };
  // Loads of this tab, and the auto-reload flag as this document booted.
  let loads = 0;
  try {
    loads = Number(sessionStorage.getItem("probe:loads") || 0) + 1;
    sessionStorage.setItem("probe:loads", String(loads));
    window.__probeBootFlag = sessionStorage.getItem("app:auto-reloaded");
  } catch {
    window.__probeBootFlag = null;
  }
  window.__probeLoads = loads;
  // The previous document's banner decisions survive its unload.
  window.addEventListener("pagehide", () => {
    try {
      sessionStorage.setItem("probe:lastDecisions", JSON.stringify(window.__updateBanner?.decisions || []));
    } catch {
      // the probe reads the result
    }
  });
  // Every resize frame any socket sends.
  const frames = [];
  window.__probeFrames = frames;
  const realSend = WebSocket.prototype.send;
  WebSocket.prototype.send = function send(data) {
    if (typeof data === "string" && data.includes('"resize"')) {
      try {
        const message = JSON.parse(data);
        if (message.type === "resize") frames.push({ ...message, url: String(this.url), at: Date.now() });
      } catch {
        // not JSON: not a frame of ours
      }
    }
    return realSend.call(this, data);
  };
  // The Restart button's POST answered in page (the route restarts only the
  // primary), and a clock shift past its slow mark.
  window.__probeClockOffset = 0;
  const realNow = Date.now.bind(Date);
  Date.now = () => realNow() + window.__probeClockOffset;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (window.__probeAnswerRestart && url.endsWith("/api/server/restart") && String(init.method || "GET").toUpperCase() === "POST") {
      const config = await (await realFetch("/api/config", { cache: "no-store" })).json();
      return new Response(JSON.stringify({ ok: true, restarting: true, bootId: config.bootId }), {
        headers: { "content-type": "application/json" },
      });
    }
    return realFetch(input, init);
  };
}

// What the page shows and decided.
function pageState() {
  const toasts = [...document.querySelectorAll(".toast:not(.dismissing)")].map((node) => ({
    id: node.id,
    title: node.querySelector(".toast-title")?.textContent || "",
    actions: [...node.querySelectorAll(".toast-action")].map((button) => button.textContent),
  }));
  return {
    loads: window.__probeLoads,
    bootFlag: window.__probeBootFlag ?? null,
    flag: (() => {
      try {
        return sessionStorage.getItem("app:auto-reloaded");
      } catch {
        return "unreadable";
      }
    })(),
    banners: toasts.filter((t) => t.id === "updateBanner"),
    reloadOffers: toasts.filter((t) => t.actions.includes("Reload")),
    decisions: window.__updateBanner?.decisions || [],
    pending: Boolean(window.__updateBanner?.pending),
  };
}

let harness = null;
let browser = null;
const pages = [];
const pageErrors = [];
try {
  harness = await bootProbeServer({ env });
  seedRequest(harness.stateDir);
  const base = `http://127.0.0.1:${harness.port}`;
  const api = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { ...stateTokenHeaders(harness.stateDir), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json().catch(() => null) };
  };
  const config = async () => (await api("GET", "/api/config")).json;
  const restart = async (salt, opts = {}) => {
    await harness.restart({ [SALT]: salt }, opts);
    return config();
  };

  browser = await launchBrowser({
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  // isolated: a browser context of its own (its own localStorage: the
  // Requests console keeps its drafts and the request it last showed there, so
  // one case page's typing would restore into the next); prepare(page) runs
  // before the first load.
  const openPage = async (label, { isolated = false, prepare = null } = {}) => {
    const page = isolated ? await (await browser.createBrowserContext()).newPage() : await browser.newPage();
    page.__label = label;
    pages.push(page);
    await page.setViewport({ width: 1400, height: 900 });
    page.on("pageerror", (err) => pageErrors.push(`${label}: ${err.message}`));
    page.on("console", (msg) => {
      if (VERBOSE) process.stdout.write(`    [${label} console.${msg.type()}] ${msg.text()}\n`);
    });
    await page.evaluateOnNewDocument(instrumentPage);
    if (prepare) await prepare(page);
    await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30000 });
    await waitReady(page);
    await page.evaluate(() => window.__probeSetVisibility("visible"));
    return page;
  };
  const waitReady = (page, timeout = 20000) =>
    page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true && Boolean(window.__updateBanner)", { timeout });
  // page.evaluate that tolerates a navigation in progress.
  const poll = async (page, fn, timeoutMs, arg, stepMs = 150) => {
    const deadline = Date.now() + timeoutMs;
    let value;
    for (;;) {
      try {
        value = await page.evaluate(fn, arg);
      } catch {
        value = null;
      }
      if (value) return value;
      if (Date.now() > deadline) return value;
      await sleep(stepMs);
    }
  };
  const state = (page) => page.evaluate(pageState);
  const decisionFor = (page, bootId, timeoutMs = 15000) =>
    poll(page, (id) => (window.__updateBanner?.decisions || []).find((d) => d.bootId === id) || null, timeoutMs, bootId);

  // --- 1. boot, and a restart with the same salt -----------------------------
  const first = await config();
  check("the default preset (a new install): /api/config autoReload is true; assetVersion is served",
    first?.autoReload === true && typeof first.assetVersion === "string", JSON.stringify({ autoReload: first?.autoReload }));
  const pageA = await openPage("A");
  const same = await restart("salt-1");
  check("same salt: the same assetVersion, a new boot id", same.assetVersion === first.assetVersion && same.bootId !== first.bootId);
  const sameDecision = await decisionFor(pageA, same.bootId);
  let a = await state(pageA);
  check("same salt: the boot change is decided current: no banner, no reload",
    sameDecision?.outcome === "current" && a.banners.length === 0 && a.loads === 1, JSON.stringify({ sameDecision, a }));

  // --- 2. a new salt: the banner, one at a time --------------------------------
  const second = await restart("salt-2");
  check("a new salt: a new assetVersion", second.assetVersion !== first.assetVersion);
  // 5.8: the server serves build, so the copy names package.json's version.
  const packageVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  check("/api/config build carries package.json's version (5.8)",
    typeof packageVersion === "string" && second.build?.version === packageVersion, JSON.stringify(second.build));
  const expectedTitle = `Scriptorium updated to v${packageVersion}`;
  const bannerDecision = await decisionFor(pageA, second.bootId);
  a = await state(pageA);
  check("a new salt, a visible page: one banner with Reload, and the page stays",
    bannerDecision?.outcome === "banner" && bannerDecision.reason === "visible" && a.banners.length === 1 &&
      a.banners[0].title === expectedTitle && a.banners[0].actions.includes("Reload") && a.loads === 1,
    JSON.stringify({ bannerDecision, banners: a.banners, loads: a.loads }));
  check(`the banner's copy names the build: "${expectedTitle}"`, a.banners[0]?.title === expectedTitle, a.banners[0]?.title);
  // A server without build (before 5.8, or a rollback): the neutral copy, from
  // the module's own title function.
  const titles = await pageA.evaluate(async () => {
    const { updateBannerTitle } = await import("/js/update-banner.js");
    return [updateBannerTitle({ bootId: "b" }), updateBannerTitle({ build: { version: null, sha: null } }), updateBannerTitle({ build: { version: "9.8.7" } })];
  });
  check("a server without build (or without its version): \"Scriptorium updated to a new build\"",
    titles[0] === "Scriptorium updated to a new build" && titles[1] === titles[0] && titles[2] === "Scriptorium updated to v9.8.7",
    JSON.stringify(titles));
  const third = await restart("salt-3");
  await decisionFor(pageA, third.bootId);
  a = await state(pageA);
  check("a second boot change updates that banner instead of stacking another",
    a.banners.length === 1 && a.reloadOffers.length === 1 && a.loads === 1, JSON.stringify(a.banners));
  await pageA.evaluate(() => {
    [...document.querySelectorAll("#updateBanner .toast-action")].find((b) => b.textContent === "Reload")?.click();
  });
  const reloadedByClick = await poll(pageA, () => window.__probeLoads === 2 && window.__workspaces?.ready?.() === true, 20000);
  await waitReady(pageA).catch(() => {});
  a = await state(pageA);
  check("its Reload reloads the page, which then shows no banner", Boolean(reloadedByClick) && a.banners.length === 0 && a.bootFlag === null,
    JSON.stringify({ loads: a.loads, banners: a.banners, bootFlag: a.bootFlag }));

  // --- 3. hidden + no draft: auto-reload; then no geometry claim while hidden ---
  const terminal = await harness.createTerminal({ cols: 100, rows: 30 });
  const T = terminal.id;
  const ws = (await api("POST", "/api/workspaces/create", {
    name: "Banner probe",
    items: [{ type: "terminal", ref: { terminalId: T }, title: "probe shell" }],
  })).json?.workspace;
  await pageA.evaluate(async (key) => (await import("/js/workspace.js")).openWorkspace(key), ws?.id);
  const viewState = (page) =>
    page.evaluate((id) => {
      const view = window.__terminalViews?.get(id);
      return view
        ? {
          open: view.socket?.readyState === WebSocket.OPEN,
          control: view.control,
          viewers: view.viewers,
          letterboxed: Boolean(view.letterboxed),
          cols: view.terminal?.cols,
          rows: view.terminal?.rows,
        }
        : null;
    }, T);
  const ptySize = async () => {
    const t = ((await api("GET", "/api/terminals")).json?.terminals || []).find((x) => x.id === T);
    return t ? { cols: t.cols, rows: t.rows } : null;
  };
  const controlled = await poll(pageA, (id) => {
    const view = window.__terminalViews?.get(id);
    return view?.socket?.readyState === WebSocket.OPEN && view.control === true && view.viewers === 1;
  }, 15000, T);
  await sleep(800);
  const fitted = await viewState(pageA);
  const sizeBefore = await ptySize();
  check("fixture: page A is the terminal's sole viewer and controller, its fit applied to the pty",
    Boolean(controlled) && sizeBefore?.cols === fitted?.cols && sizeBefore?.rows === fitted?.rows,
    JSON.stringify({ fitted, sizeBefore }));
  await pageA.evaluate(() => {
    document.activeElement?.blur?.();
    window.__probeSetVisibility("hidden");
  });
  const fourth = await restart("salt-4");
  const armedAt = Date.now();
  const autoReloaded = await poll(pageA, () => window.__probeLoads === 3 && window.__workspaces?.ready?.() === true, JITTER_MAX_MS + 12000);
  const reloadAfterMs = Date.now() - armedAt;
  await waitReady(pageA).catch(() => {});
  a = await state(pageA);
  const last = await pageA.evaluate(() => JSON.parse(sessionStorage.getItem("probe:lastDecisions") || "[]"));
  const armed = last.find((d) => d.bootId === fourth.bootId && d.outcome === "armed");
  const fired = last.find((d) => d.bootId === fourth.bootId && d.outcome === "auto-reload");
  check("autoReload, a hidden page with no draft: armed, then reloaded after the 2-10 s jitter",
    Boolean(autoReloaded) && armed && fired && fired.at - armed.at >= 2000 && fired.at - armed.at <= JITTER_MAX_MS + 1500,
    JSON.stringify({ armed, fired, reloadAfterMs }));
  check("it set sessionStorage app:auto-reloaded first: the new document booted with it and holds it while hidden",
    a.bootFlag !== null && a.flag !== null, JSON.stringify({ bootFlag: a.bootFlag, flag: a.flag }));
  const reattached = await poll(pageA, (id) => {
    const view = window.__terminalViews?.get(id);
    return view?.socket?.readyState === WebSocket.OPEN && view.control === true ? true : null;
  }, 15000, T);
  await sleep(1000);
  await pageA.setViewport({ width: 1100, height: 720 });
  await sleep(2500);
  const heldView = await viewState(pageA);
  const heldFrames = await pageA.evaluate(() => window.__probeFrames.slice());
  const sizeHeld = await ptySize();
  check("the auto-reloaded hidden page is the sole viewer, made controller by the server",
    Boolean(reattached) && heldView?.viewers === 1 && heldView?.control === true, JSON.stringify(heldView));
  check("while hidden it sends no resize frame (no fit, no claim), even after its window shrank",
    heldFrames.length === 0, JSON.stringify(heldFrames));
  check("the pty keeps its size; the view follows it, letterboxed",
    sizeHeld?.cols === sizeBefore?.cols && sizeHeld?.rows === sizeBefore?.rows &&
      heldView?.cols === sizeBefore?.cols && heldView?.rows === sizeBefore?.rows && heldView?.letterboxed === true,
    JSON.stringify({ sizeHeld, heldView }));
  await pageA.evaluate(() => window.__probeSetVisibility("visible"));
  const sentFit = await poll(pageA, () => window.__probeFrames.find((f) => f.fit === 1) || null, 5000);
  await sleep(800);
  const sizeAfter = await ptySize();
  const visibleView = await viewState(pageA);
  const framesAfter = await pageA.evaluate(() => window.__probeFrames.slice());
  a = await state(pageA);
  check("made visible, it fits once ({resize, fit:1}) and the pty takes the new size",
    Boolean(sentFit) && sizeAfter?.cols === sentFit.cols && sizeAfter?.rows === sentFit.rows &&
      (sizeAfter.cols !== sizeBefore.cols || sizeAfter.rows !== sizeBefore.rows) && visibleView?.letterboxed === false,
    JSON.stringify({ sentFit, sizeAfter, visibleView }));
  check("no claim and no bare resize at any point; the flag is cleared once visible",
    framesAfter.every((f) => f.fit === 1) && a.flag === null, JSON.stringify({ framesAfter, flag: a.flag }));

  // --- 4. drafts: a hidden page per case across one restart ----------------------
  // Typed (a real, visible field) or, for a field in a closed plugin page
  // (display: none takes no focus), set as an input event would leave it.
  const typeInto = async (page, selector, text) => {
    await page.focus(selector);
    await page.keyboard.type(text);
    await page.evaluate(() => document.activeElement?.blur?.());
  };
  const fill = (page, selector, text) =>
    page.evaluate((sel, value) => {
      const el = document.querySelector(sel);
      el.value += value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, selector, text);
  // Builds an element inside the first container that exists (else body);
  // returns where it went.
  const place = (page, containers, build) =>
    page.evaluate((list, source) => {
      const host = list.map((sel) => document.querySelector(sel)).find(Boolean) || document.body;
      const make = new Function(`return (${source})`)();
      host.append(make());
      return host.id ? `#${host.id}` : host.tagName.toLowerCase();
    }, containers, build.toString());
  // The pr-reviews plugin runs off here (it needs gh): serve its client, its
  // /api/pr-reviews reads (a contract snapshot with no cards) and a /api/config
  // that lists it on, in this page only.
  const reviewsSnapshot = cloneContract(SNAPSHOT_VARIANTS.none);
  async function serveReviewsInPage(page) {
    await page.setRequestInterception(true);
    page.on("request", async (request) => {
      const respond = (body, status = 200) =>
        request.respond({ status, contentType: "application/json", headers: { "Cache-Control": "no-store" }, body: JSON.stringify(body) }).catch(() => {});
      const pass = () => void request.continue().catch(() => {});
      let url;
      try {
        url = new URL(request.url());
      } catch {
        return pass();
      }
      if (url.origin !== base) return pass();
      const asset = prReviewsPluginAsset(url.pathname);
      if (asset) return void request.respond(asset).catch(() => {});
      const method = request.method();
      if (url.pathname === "/api/config" && method === "GET") {
        try {
          const cfg = await (await fetch(`${base}/api/config`, { headers: stateTokenHeaders(harness.stateDir) })).json();
          cfg.integrations = { ...cfg.integrations, prReviews: { enabled: true } };
          const assets = { client: "/plugins/pr-reviews/client/index.js", styles: "/plugins/pr-reviews/styles.css" };
          const list = Array.isArray(cfg.plugins) ? cfg.plugins : [];
          cfg.plugins = list.some((p) => p.id === "pr-reviews")
            ? list.map((p) => (p.id === "pr-reviews" ? { ...p, ...assets, state: "on" } : p))
            : [...list, { id: "pr-reviews", title: "Reviews", state: "on", ...assets, features: {} }];
          return void respond(cfg);
        } catch {
          return pass(); // the server is restarting: the page sees what it would
        }
      }
      if (url.pathname === "/api/pr-reviews" || url.pathname === "/api/pr-reviews/refresh") return void respond(reviewsSnapshot);
      if (url.pathname === "/api/pr-reviews/cleanup-checkouts" && method === "GET") return void respond(cloneContract(CLEANUP_EXAMPLES.listEmpty));
      if (url.pathname.startsWith("/api/pr-reviews")) return void respond({ error: "Not served by this probe", code: "not-tracked" }, 404);
      return pass();
    });
  }
  const openRequests = async (page) => {
    await page.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
    await page.evaluate(() => window.__plugins.ready());
    await page.waitForSelector("#requestsToggle", { visible: true, timeout: 5000 });
    await page.click("#requestsToggle");
  };
  const cases = [
    { label: "no draft", expect: "reload" },
    {
      label: "the Slack composer",
      expect: "draft",
      detail: "textarea#probeSlackComposer",
      setup: async (page) => {
        const where = await place(page, ["#slackMessagesMaster"], () => {
          const wrapper = document.createElement("div");
          wrapper.className = "slack-message-window";
          wrapper.innerHTML = '<div class="slack-message-composer"><div class="slack-message-composer-input"><textarea rows="1" id="probeSlackComposer" class="probe-draft"></textarea></div></div>';
          return wrapper;
        });
        await fill(page, ".slack-message-window .probe-draft", "Draft for the harbor channel");
        return where;
      },
    },
    {
      label: "Linear compose",
      expect: "draft",
      detail: "textarea#probeLinearCompose",
      setup: async (page) => {
        const where = await place(page, ["#linearPlanIssueMaster"], () => {
          const textarea = document.createElement("textarea");
          textarea.id = "probeLinearCompose";
          textarea.className = "plan-issue-compose-input probe-draft";
          textarea.dataset.issueCompose = "comment:PRB-1";
          textarea.rows = 2;
          return textarea;
        });
        await fill(page, ".plan-issue-compose-input.probe-draft", "A comment for PRB-1");
        return where;
      },
    },
    {
      // The real modal (the plugin served in page, as the Reviews probes'
      // --contract modes do): the prompt typed into, then an add-on removed,
      // which re-renders the form with the edit in its markup and focus on a
      // button, so no field reads as edited or focused; the modal's
      // [data-draft] holds.
      label: "the Reviews settings panel, edited then re-rendered",
      expect: "draft",
      detail: "div#reviewsSettings",
      prepare: serveReviewsInPage,
      setup: async (page) => {
        await page.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
        await page.evaluate(() => window.__plugins.ready());
        await page.waitForSelector("#reviewsSettings", { timeout: 8000 });
        await page.evaluate(async () => (await import("/plugins/pr-reviews/client/legacy/reviews-settings.js")).openReviewsSettings());
        const prompt = '#reviewsSettingsForm textarea[data-field="prompt"]';
        await page.waitForSelector(prompt, { visible: true, timeout: 8000 });
        await page.waitForSelector('#reviewsSettingsForm [data-act="remove-addon"]', { visible: true, timeout: 8000 });
        await page.focus(prompt);
        await page.keyboard.type(" Check the migrations.");
        await page.click('#reviewsSettingsForm [data-act="remove-addon"]');
        return "#reviewsSettings (real)";
      },
      fixture: () => {
        const prompt = document.querySelector('#reviewsSettingsForm textarea[data-field="prompt"]');
        return Boolean(prompt) && !document.querySelector("#reviewsSettings").hidden &&
          /Check the migrations\./.test(prompt.value) && prompt.value === prompt.defaultValue &&
          document.activeElement?.tagName === "BUTTON" && document.querySelectorAll(".reviews-settings-addon:not(.is-add)").length === 2;
      },
    },
    {
      // The real module: what closeMessageWindow keeps (rememberViewDraft)
      // before it removes the window's element, so no field holds the text.
      label: "a Slack draft kept after its window closed",
      expect: "draft",
      detail: "slack-messages",
      setup: async (page) => {
        await page.evaluate(async () => {
          const state = await import("/plugins/slack/client/legacy/slack-messages-state.js");
          state.rememberViewDraft({ ref: { conversationId: "C0PROBE1" }, draft: "Draft for the harbor channel", mentionBindings: [] });
        });
        return "draftsByRef (real)";
      },
    },
    {
      // The real module bound to a compose form, typed into, then the form
      // removed (a ticket re-rendered or closed): the text lives only in its
      // drafts Map.
      label: "a Linear compose draft whose form is gone",
      expect: "draft",
      detail: "linear-compose",
      setup: async (page) => {
        await page.evaluate(async () => {
          const { bindLinearIssueCompose } = await import("/plugins/linear/client/legacy/linear-issue-compose.js");
          const root = document.createElement("div");
          root.id = "probeLinearIssue";
          root.innerHTML = '<form class="plan-issue-compose" data-issue-id="PRB-2"><textarea id="probeLinearRetained" data-issue-compose="root" rows="2"></textarea><button type="submit">Comment</button></form>';
          document.body.append(root);
          bindLinearIssueCompose(root, { identifier: "PRB-2" });
        });
        await fill(page, "#probeLinearRetained", "A comment for PRB-2");
        await page.evaluate(() => document.querySelector("#probeLinearIssue").remove());
        return "drafts (real)";
      },
      fixture: () => !document.querySelector("#probeLinearRetained"),
    },
    {
      label: "an open Slack message edit (unchanged)",
      expect: "draft",
      detail: "textarea#probeSlackEdit",
      setup: async (page) =>
        place(page, ["#slackMessagesMaster"], () => {
          // As slack-message-edit.js builds it: the value set, never typed.
          const form = document.createElement("form");
          form.className = "slack-message-edit-form";
          const input = document.createElement("textarea");
          input.id = "probeSlackEdit";
          input.value = "The message as posted";
          input.rows = 1;
          form.append(input);
          return form;
        }),
    },
    {
      label: "a focused empty text field",
      expect: "draft",
      detail: "input#probeFocus",
      setup: async (page) => {
        const where = await place(page, [], () => {
          const input = document.createElement("input");
          input.type = "text";
          input.id = "probeFocus";
          input.className = "probe-focus";
          return input;
        });
        await page.focus(".probe-focus");
        return where;
      },
    },
    {
      label: "a [data-draft] that appears during the jitter",
      expect: "late-draft",
      detail: "div#probeLateDraft",
    },
    {
      label: "a cancelled app:auto-reload event",
      expect: "cancelled",
      setup: async (page) => {
        await page.evaluate(() => window.addEventListener("app:auto-reload", (event) => event.preventDefault()));
        return "window";
      },
    },
    {
      label: "the Reviews composer (an .xterm: its text lives in the pty)",
      expect: "reload",
      setup: async (page) => {
        const where = await place(page, [], () => {
          const xterm = document.createElement("div");
          xterm.className = "xterm";
          xterm.innerHTML = '<textarea class="xterm-helper-textarea probe-xterm"></textarea>';
          return xterm;
        });
        await page.evaluate(() => {
          const helper = document.querySelector(".probe-xterm");
          helper.value = "typed into the review session";
          helper.focus();
        });
        return where;
      },
    },
    {
      label: "the Requests composer (#rqComposer)",
      expect: "draft",
      detail: "textarea#rqComposer",
      setup: async (page) => {
        await openRequests(page);
        await page.waitForSelector("#rqComposer", { timeout: 8000 });
        await typeInto(page, "#rqComposer", "One more change, please");
        return "#requestsDetail (real)";
      },
    },
    {
      label: "the new-request body (#rqBody)",
      expect: "draft",
      detail: "textarea#rqBody",
      setup: async (page) => {
        // The console's first open selects the seeded request once its list
        // loads; the form opens after that render, so nothing replaces it.
        await openRequests(page);
        await page.waitForSelector("#rqComposer", { timeout: 8000 });
        await page.evaluate(async () => (await import("/plugins/requests/client/requests.js")).renderNewRequestForm("feature"));
        await page.waitForSelector("#rqBody", { timeout: 8000 });
        await typeInto(page, "#rqBody", "Make the banner blue");
        return "#requestsDetail (real)";
      },
      // Still the form right before the restart, holding the typing.
      fixture: () => /Make the banner blue/.test(document.querySelector("#rqBody")?.value || "") && !document.querySelector("#rqComposer"),
    },
  ];
  // What would keep each page now (update-banner.js autoReloadHold), and
  // whether that is this case's own hold.
  const holdNow = (page) => page.evaluate(async () => (await import("/js/update-banner.js")).autoReloadHold());
  const holdMatches = (item, hold) => {
    if (item.expect === "draft") return hold?.reason === "draft" && String(hold.detail || "").startsWith(item.detail || "");
    if (item.expect === "cancelled") return hold?.reason === "cancelled";
    return hold === null;
  };
  for (const item of cases) {
    item.page = await openPage(item.label, { isolated: true, prepare: item.prepare });
    item.where = item.setup ? await item.setup(item.page) : "";
    item.guard = await holdNow(item.page);
    await item.page.evaluate(() => window.__probeSetVisibility("hidden"));
  }
  // Again right before the restart: a plugin's own restore (the Requests
  // console reopens from localStorage) must not have changed any page's case.
  await sleep(1500);
  for (const item of cases) {
    const want = item.expect === "draft";
    const now = await holdNow(item.page);
    check(`guard: ${item.label} ${want ? "is" : "is not"} a draft${item.where ? ` (in ${item.where})` : ""}`,
      holdMatches(item, item.guard) && holdMatches(item, now), JSON.stringify({ atSetup: item.guard, beforeRestart: now }));
    if (item.fixture) check(`fixture: ${item.label} is in place right before the restart`, Boolean(await item.page.evaluate(item.fixture)));
  }
  await pageA.evaluate(() => window.__probeSetVisibility("visible"));
  const fifth = await restart("salt-5");
  const late = cases.find((c) => c.expect === "late-draft");
  const lateArmed = await poll(late.page, () => window.__updateBanner?.pending === true, 15000);
  if (lateArmed) {
    await late.page.evaluate(() => {
      const marker = document.createElement("div");
      marker.id = "probeLateDraft";
      marker.hidden = true;
      marker.setAttribute("data-draft", "");
      document.body.append(marker);
    });
  }
  check("fixture: the [data-draft] page was armed before its draft appeared", Boolean(lateArmed));
  for (const item of cases) {
    if (item.expect !== "reload") continue;
    item.reloaded = await poll(item.page, () => window.__probeLoads === 2 && window.__workspaces?.ready?.() === true, JITTER_MAX_MS + 12000);
  }
  // Past every jitter of the pages that stay.
  await sleep(JITTER_MAX_MS + 1500);
  for (const item of cases) {
    const s = await state(item.page).catch(() => null);
    const decision = (s?.decisions || []).filter((d) => d.bootId === fifth.bootId).at(-1);
    if (item.expect === "reload") {
      check(`hidden, ${item.label}: reloaded after the jitter (banner gone with the old document)`,
        Boolean(item.reloaded) && s?.loads === 2 && s?.banners.length === 0, JSON.stringify({ loads: s?.loads }));
    } else {
      // The decision names this case's own element (a draft held elsewhere on
      // the page must not pass for it).
      const reason = item.expect === "cancelled" ? "cancelled" : "draft";
      const detailOk = item.detail ? String(decision?.detail || "").startsWith(item.detail) : decision?.detail === null;
      check(`hidden, ${item.label}: stays, banner only (${reason}${item.detail ? `: ${item.detail}` : ""})`,
        s?.loads === 1 && s.banners.length === 1 && decision?.outcome === "banner" && decision.reason === reason && detailOk,
        JSON.stringify({ loads: s?.loads, banners: s?.banners.length, decision }));
    }
  }
  a = await state(pageA);
  check("the visible page shows the banner and stays", a.banners.length === 1 && a.loads === 3, JSON.stringify({ loads: a.loads, banners: a.banners }));

  // --- 5. the legacy preset: autoReload false, banner only -------------------------
  const control = cases[0].page;
  await control.evaluate(() => window.__probeSetVisibility("hidden"));
  const legacy = await restart("salt-6", {
    settings: { ...PROBE_DEFAULT_SETTINGS, budgets: { preset: "legacy", rule: "probe" } },
  });
  check("the legacy preset (an install from before 5.13): /api/config autoReload is false",
    legacy?.autoReload === false, JSON.stringify({ autoReload: legacy?.autoReload, terminalScrollback: legacy?.terminalScrollback }));
  const offDecision = await decisionFor(control, legacy.bootId);
  await sleep(JITTER_MAX_MS + 1500);
  const off = await state(control);
  check("autoReload false, a hidden page with no draft: the banner only, no reload",
    offDecision?.outcome === "banner" && offDecision.reason === "setting-off" && off.loads === 2 && off.banners.length === 1,
    JSON.stringify({ offDecision, loads: off.loads, banners: off.banners.length }));

  // --- 6. the Restart button's own restart: no duplicate offer ---------------------
  for (const item of cases) await item.page.close().catch(() => {});
  const pageR = await openPage("R");
  await openRequests(pageR);
  await pageR.waitForSelector('#requestsDetail [data-act="restart"]', { timeout: 8000 });
  await pageR.evaluate(() => {
    window.__probeAnswerRestart = true;
    document.querySelector('#requestsDetail [data-act="restart"]').click();
  });
  const restarting = await poll(pageR, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restarting…", 5000);
  await pageR.evaluate(() => {
    window.__probeClockOffset = 31000;
  });
  const slow = await poll(pageR, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restart server", 6000);
  check("fixture: the button restart is waiting past its slow mark", Boolean(restarting) && Boolean(slow));
  const buttonBoot = await restart("salt-7");
  const offered = await poll(pageR, () => {
    const toasts = [...document.querySelectorAll(".toast:not(.dismissing)")];
    return toasts.some((t) => t.querySelector(".toast-title")?.textContent === "Server restarted") ? true : null;
  }, 20000);
  await decisionFor(pageR, buttonBoot.bootId, 8000);
  await sleep(2500);
  const r = await state(pageR);
  const rDecision = r.decisions.filter((d) => d.bootId === buttonBoot.bootId).at(-1);
  check("the Restart button's restart: its own [Reload] offer is the only one; no banner",
    Boolean(offered) && r.banners.length === 0 && r.reloadOffers.length === 1 && r.reloadOffers[0].title === "Server restarted" &&
      rDecision?.outcome === "button" && r.loads === 1,
    JSON.stringify({ offers: r.reloadOffers, banners: r.banners, rDecision }));

  // --- 7. the server dies inside the jitter: no reload into a refused port ---------
  // A crash (SIGKILL: no shutdown frame, no 1012, so no restart window) after
  // the page armed and before its timer fired: the jitter-end read finds no
  // server, the page stays (a reload would land on the browser's
  // connection-refused page, which runs no app). The next boot decides anew.
  const pageD = await openPage("D", { isolated: true });
  await pageD.evaluate(() => {
    document.activeElement?.blur?.();
    window.__probeSetVisibility("hidden");
  });
  const doomed = await restart("salt-8", { settings: PROBE_DEFAULT_SETTINGS });
  const dArmed = await poll(pageD, (id) => {
    const armedNow = (window.__updateBanner?.decisions || []).find((d) => d.bootId === id && d.outcome === "armed");
    return armedNow && window.__updateBanner.pending === true ? armedNow : null;
  }, 15000, doomed.bootId, 50);
  const killedAt = Date.now();
  await harness.kill9();
  check("fixture: the hidden page armed for the new boot, and the server was SIGKILLed inside the 2 s minimum jitter",
    doomed?.autoReload === true && Boolean(dArmed) && killedAt - dArmed.at < 2000,
    JSON.stringify({ autoReload: doomed?.autoReload, dArmed, killMs: dArmed ? killedAt - dArmed.at : null }));
  const downDecision = await poll(pageD, (id) =>
    (window.__updateBanner?.decisions || []).find((d) => d.bootId === id && d.outcome !== "armed") || null,
  JITTER_MAX_MS + 8000, doomed.bootId);
  let d = await state(pageD).catch(() => ({}));
  check("the jitter's end finds no server: the page stays (banner only, server-down), no auto-reload flag set",
    downDecision?.outcome === "banner" && downDecision.reason === "server-down" && d.loads === 1 && d.flag === null && !d.pending &&
      d.banners?.length === 1,
    JSON.stringify({ downDecision, loads: d.loads, flag: d.flag, banners: d.banners?.length }));
  await harness.start({ [SALT]: "salt-9" });
  const revived = await config();
  const reloadedAfterCrash = await poll(pageD, () => window.__probeLoads === 2 && window.__workspaces?.ready?.() === true, JITTER_MAX_MS + 30000);
  await waitReady(pageD).catch(() => {});
  // Tolerant: a tab stranded on the browser's error page has no sessionStorage.
  const dLast = await pageD.evaluate(() => {
    try {
      return JSON.parse(sessionStorage.getItem("probe:lastDecisions") || "[]");
    } catch {
      return [];
    }
  }).catch(() => []);
  d = await state(pageD).catch(() => ({}));
  check("the server back on a new boot: its boot change re-arms and the page reloads into it",
    Boolean(reloadedAfterCrash) && d.loads === 2 && dLast.some((x) => x.bootId === revived?.bootId && x.outcome === "auto-reload"),
    JSON.stringify({ loads: d.loads, last: dLast.slice(-3) }));

  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // Backstop for anything started under the probe's own tree (see Hard rules).
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  if (harness?.stateDir) spawnSync("pkill", ["-f", harness.stateDir], { stdio: "ignore" });
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish("probe-update-banner-browser");
