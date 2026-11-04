#!/usr/bin/env node
// Isolated server + headless browser probe for the requests console's boot-aware
// "Restart server" button (restart-speed Tier 1, item 7a). The console is the
// requests plugin's (phase 3 increment 3.17), so its ✦ toggle exists only once
// the plugin activated. The restart route (core) restarts only the primary, so
// the page's POST /api/server/restart is answered in-page (what the primary's
// route answers) and the probe restarts its own server on the same state dir,
// the way launchd's kickstart would:
//   - a preflight refusal shows its detail under the button, re-enables it, and
//     never starts polling /api/config; a refusal's remedy (the install checks)
//     shows as a last "Remedy: …" line, and an older server's refusal has none;
//   - an unsupported answer (a primary launchd does not run under its label,
//     phase 1 increment 1.5) toasts its reason and keeps it under the button;
//   - an accepted restart keeps "Restarting…" while the OLD boot still answers,
//     then, once a new boot answers with the same page code and flags, keeps the
//     page (no reload), says "Server restarted.", and reopens the agent-terminal
//     peek's stream;
//   - the peek's xterm keeps the served /api/config terminalScrollback rows
//     (5.20a; the boot sets the REPORT_VIEWER_ alias spelling), across the kept
//     restart too;
//   - a new boot whose FE-visible config differs reloads the page. Each such
//     boot differs from the page in ONE field, so each reload proves that field
//     alone is not per-boot: webglTerminals flipped here, terminalScrollback
//     last (below);
//   - past the 30s slow mark (the page's Date.now is shifted, not waited out):
//     a give-up replaces the slow toast with a sticky one (never silence), and a
//     reload that becomes due is offered as a [Reload] toast, not forced;
//   - last, a boot whose terminalScrollback alone changed (5.20a: not a per-boot
//     field) reloads the page, whose peek keeps the new depth; and a page whose
//     config lacks the field (one loaded from an older server) builds the peek's
//     xterm with 50000 rows (xterm throws on an undefined depth);
//   - the button POSTs a JSON {} (core/api.js apiFetch, 4.5a), and an unreloaded
//     tab's body-less POST still reaches the real route: 200 {ok:false,
//     skipped} on this non-primary server, never a 400 or 415.
// The wait's timing and the fingerprint itself are covered by
// probe-restart-reload on a virtual clock.
//
// Usage: node scripts/probe-restart-button-browser.mjs [--verbose]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");

// Reaped: the server's env and Chrome's profile name it.
const tmp = tmpDir("restart-btn", { reap: true });
for (const d of ["workspaces", "app"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_WEBGL: "0",
  // The console (and its Restart button) is the owner's opt-in (phase 0
  // increment 0.9); probe-lib blanks it. Every restart below keeps it.
  REPORT_VIEWER_REQUESTS: "1",
  // 5.20a's browser scrollback in its legacy spelling (the alias layer), at a
  // depth that is neither the 50000 fallback nor the schema default.
  REPORT_VIEWER_BROWSER_SCROLLBACK: "24000",
};
const REQUEST_ID = "req_restart1";
const PEEK_SITE = "plugins/requests/client/requests.js";

// A request whose server-side change merged and waits on a restart. Only the
// live server clears needsRestart at boot, so it survives the probe's restarts.
function seedRequest(stateDir) {
  const at = "2026-01-01T00:00:00.000Z";
  fs.mkdirSync(path.join(stateDir, "requests"), { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "requests", `${REQUEST_ID}.json`),
    JSON.stringify({
      id: REQUEST_ID,
      title: "Restart button probe ZRST1",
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

// Installed in every document (so it survives the reload scenario). It answers
// the restart POST per window.__restartProbe.mode and counts /api/config reads,
// peek streams and toast titles. The page marker is set separately, after load,
// so a reload is visible as its absence.
function instrumentPage() {
  const probe = { mode: "accept", configFetches: 0, streams: 0, toasts: [], clockOffsetMs: 0, restartPosts: [] };
  window.__restartProbe = probe;
  // Lets the probe jump past the button's 30s/15min marks without waiting.
  const realNow = Date.now.bind(Date);
  Date.now = () => realNow() + probe.clockOffsetMs;
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input?.url || "";
    if (url.includes("/api/config")) probe.configFetches += 1;
    if (url.endsWith("/api/server/restart") && String(init.method || "GET").toUpperCase() === "POST") {
      const headers = init.headers || {};
      probe.restartPosts.push({ body: init.body ?? null, contentType: headers["content-type"] ?? headers["Content-Type"] ?? null });
      // An unreloaded tab's POST, sent as is to the real route.
      if (probe.mode === "real") return realFetch(input, init);
      const json = (body) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
      if (probe.mode === "refuse") {
        return json({
          ok: false,
          error: "The server.js imports check failed; the server was not restarted.",
          check: "server.js imports",
          detail: "SyntaxError: The requested module './boot-timing.js' does not provide an export named 'ZPROBEX'",
        });
      }
      if (probe.mode === "unsupported") {
        // A primary launchd does not run under its label (phase 1 increment 1.5).
        return json({
          ok: false,
          skipped: true,
          unsupported: true,
          reason: "Not running under the service local.scriptorium-probe.btn; restart with scripts/server.sh restart, " +
            "or install it with scripts/service.sh install.",
        });
      }
      if (probe.mode === "refuse-remedy") {
        return json({
          ok: false,
          error: "The installed dependencies check failed; the server was not restarted.",
          check: "installed dependencies",
          detail: "node_modules does not match package-lock.json:\nexpress: package-lock.json has 5.1.0, node_modules has 5.0.1",
          remedy: "npm ci",
        });
      }
      // What the live route answers after a passing preflight: this boot's id.
      const config = await (await realFetch("/api/config", { cache: "no-store" })).json();
      return json({ ok: true, restarting: true, bootId: config.bootId });
    }
    return realFetch(input, init);
  };
  const RealWebSocket = window.WebSocket;
  window.WebSocket = class extends RealWebSocket {
    constructor(url, protocols) {
      super(url, protocols);
      if (/\/api\/requests\/[^/]+\/stream$/.test(String(url))) probe.streams += 1;
    }
  };
  const observe = () => {
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== 1) continue;
          const titles = node.matches?.(".toast-title")
            ? [node]
            : [...(node.querySelectorAll?.(".toast-title") || [])];
          for (const title of titles) probe.toasts.push(title.textContent);
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.documentElement) observe();
  else document.addEventListener("DOMContentLoaded", observe);
}

// Installed in every document before the vendored xterm script defines
// window.Terminal: records each xterm the page builds, with the depth xterm
// took and the module whose code built it (from the constructing stack).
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

// The depth of the last xterm built by `site` (null: none yet).
const lastDepth = (page, site) =>
  page.evaluate((s) => (window.__xtermBuilt || []).filter((b) => b.site === s).at(-1)?.scrollback ?? null, site);
const servedDepth = (page) =>
  page.evaluate(async () => (await (await fetch("/api/config", { cache: "no-store" })).json()).terminalScrollback);

// page.evaluate that tolerates a navigation in progress (the reload scenario).
async function pollPage(page, fn, timeoutMs, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let value = null;
  for (;;) {
    try {
      value = await page.evaluate(fn);
    } catch {
      value = null;
    }
    if (value) return value;
    if (Date.now() > deadline) return value;
    await sleep(stepMs);
  }
}

// An in-page click: atomic against the thread re-renders a restart triggers (the
// requests SSE reconnect and refreshSelected redraw the button; its state
// lives in the module, so a redraw keeps it).
const clickRestart = (page) =>
  page.evaluate(() => document.querySelector('#requestsDetail [data-act="restart"]').click());

// The ✦ toggle is the requests plugin's chip: mounted from its activate(host),
// which the loader runs after the core boot (not awaited), so wait for every
// activate to settle and for the chip before clicking it.
async function clickRequestsToggle(page) {
  await page.waitForFunction("Boolean(window.__plugins)", { timeout: 8000 });
  await page.evaluate(() => window.__plugins.ready());
  await page.waitForSelector("#requestsToggle", { visible: true, timeout: 5000 });
  await page.click("#requestsToggle");
}

// The toasts on screen now (a dismissed one is gone 180ms after its fade starts).
const currentToasts = () =>
  [...document.querySelectorAll(".toast:not(.dismissing)")].map((node) => ({
    title: node.querySelector(".toast-title")?.textContent || "",
    body: node.querySelector(".toast-body")?.textContent || "",
    actions: [...node.querySelectorAll(".toast-action")].map((button) => button.textContent),
  }));

const buttonState = () => {
  const button = document.querySelector('#requestsDetail [data-act="restart"]');
  const error = document.querySelector("#requestsDetail .thread-action-error");
  return button
    ? { label: button.textContent, disabled: button.disabled, error: error ? error.textContent : null }
    : null;
};

let harness = null;
let browser = null;
try {
  harness = await bootProbeServer({ env });
  seedRequest(harness.stateDir);
  const url = `http://127.0.0.1:${harness.port}`;

  browser = await launchBrowser({
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
  });
  await page.evaluateOnNewDocument(instrumentPage);
  await page.evaluateOnNewDocument(recordXtermDepths);
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.evaluate(() => {
    window.__pageMarker = "kept";
  });
  await clickRequestsToggle(page);
  const initial = await pollPage(page, buttonState, 8000);
  check(
    "the merged server-side request shows an enabled Restart button",
    initial?.label === "Restart server" && initial.disabled === false && initial.error === null,
    JSON.stringify(initial),
  );

  // --- an old tab: a body-less POST (no content-type) still reaches the route ----
  const oldTab = await page.evaluate(async () => {
    window.__restartProbe.mode = "real";
    const res = await fetch("/api/server/restart", { method: "POST" });
    const text = await res.text();
    window.__restartProbe.mode = "accept";
    window.__restartProbe.restartPosts = [];
    return { status: res.status, text };
  });
  let oldTabBody = null;
  try {
    oldTabBody = JSON.parse(oldTab.text);
  } catch {
    /* not JSON */
  }
  check(
    "an old tab's body-less POST still reaches the route: 200 skipped (not the primary), never 400/415",
    oldTab.status === 200 && oldTabBody?.ok === false && oldTabBody.skipped === true &&
      /^Restart only applies to the primary instance/.test(oldTabBody.reason || ""),
    JSON.stringify(oldTab),
  );

  // --- refusal: nothing restarted, so nothing to wait for ----------------------
  await page.evaluate(() => {
    window.__restartProbe.mode = "refuse";
    window.__restartProbe.configFetches = 0;
  });
  await clickRestart(page);
  const refused = await pollPage(
    page,
    () => {
      const state = document.querySelector('#requestsDetail [data-act="restart"]');
      const error = document.querySelector("#requestsDetail .thread-action-error");
      return state && error && !state.disabled ? { label: state.textContent, error: error.textContent } : null;
    },
    5000,
  );
  check(
    "refusal: the check and its error show under the button, which is enabled again",
    refused?.label === "Restart server" &&
      /The server\.js imports check failed; the server was not restarted\./.test(refused.error) &&
      /does not provide an export named 'ZPROBEX'/.test(refused.error),
    JSON.stringify(refused),
  );
  await sleep(1500);
  const afterRefusal = await page.evaluate(() => ({
    configFetches: window.__restartProbe.configFetches,
    toasts: window.__restartProbe.toasts,
  }));
  check(
    "refusal: a toast names the failed check and /api/config is not polled (only the one pre-POST read)",
    afterRefusal.configFetches === 1 && afterRefusal.toasts.includes("Restart refused: the server.js imports check failed."),
    JSON.stringify(afterRefusal),
  );
  check("refusal without a remedy field (an older server): no Remedy line", !/Remedy:/.test(refused?.error || ""));
  const posted = await page.evaluate(() => window.__restartProbe.restartPosts);
  check(
    "the button's POST sends a JSON {} (apiFetch, 4.5a), not an empty body",
    posted.length === 1 && posted[0].body === "{}" && posted[0].contentType === "application/json",
    JSON.stringify(posted),
  );

  // --- refusal with a remedy (an install check) ---------------------------------
  await page.evaluate(() => {
    window.__restartProbe.mode = "refuse-remedy";
  });
  await clickRestart(page);
  const remedied = await pollPage(
    page,
    () => {
      const state = document.querySelector('#requestsDetail [data-act="restart"]');
      const error = document.querySelector("#requestsDetail .thread-action-error");
      return state && !state.disabled && /installed dependencies/.test(error?.textContent || "")
        ? { label: state.textContent, error: error.textContent }
        : null;
    },
    5000,
  );
  check(
    "refusal with a remedy: the check, its detail and a last 'Remedy: npm ci' line show under the button",
    remedied?.label === "Restart server" &&
      /The installed dependencies check failed; the server was not restarted\./.test(remedied.error) &&
      /express: package-lock\.json has 5\.1\.0, node_modules has 5\.0\.1/.test(remedied.error) &&
      remedied.error.endsWith("\nRemedy: npm ci"),
    JSON.stringify(remedied),
  );

  // --- unsupported: a primary launchd does not run under its label --------------
  await page.evaluate(() => {
    window.__restartProbe.mode = "unsupported";
    window.__restartProbe.configFetches = 0;
    window.__restartProbe.toasts = [];
  });
  await clickRestart(page);
  const unsupported = await pollPage(
    page,
    () => {
      const state = document.querySelector('#requestsDetail [data-act="restart"]');
      const error = document.querySelector("#requestsDetail .thread-action-error");
      return state && !state.disabled && /Not running under the service/.test(error?.textContent || "")
        ? { label: state.textContent, error: error.textContent }
        : null;
    },
    5000,
  );
  await sleep(500);
  const afterUnsupported = await page.evaluate(() => ({
    configFetches: window.__restartProbe.configFetches,
    toasts: window.__restartProbe.toasts,
  }));
  const UNSUPPORTED_REASON = "Not running under the service local.scriptorium-probe.btn; restart with scripts/server.sh restart, " +
    "or install it with scripts/service.sh install.";
  check(
    "unsupported (phase 1 increment 1.5): its reason is toasted and kept under the re-enabled button; nothing is polled",
    unsupported?.label === "Restart server" && unsupported.error === UNSUPPORTED_REASON &&
      afterUnsupported.toasts.includes(UNSUPPORTED_REASON) && afterUnsupported.configFetches === 1,
    JSON.stringify({ unsupported, afterUnsupported }),
  );

  // --- accepted, same page code: the page stays --------------------------------
  await page.click('#requestsDetail [data-act="peek"]');
  await pollPage(page, () => window.__restartProbe.streams >= 1, 4000);
  const served = await servedDepth(page);
  const peekDepth = await lastDepth(page, PEEK_SITE);
  check(
    "5.20a: /api/config serves REPORT_VIEWER_BROWSER_SCROLLBACK as terminalScrollback, and the peek's xterm keeps that many rows",
    served === 24000 && peekDepth === 24000,
    JSON.stringify({ served, peekDepth }),
  );
  const peeksBefore = await page.evaluate((s) => window.__xtermBuilt.filter((b) => b.site === s).length, PEEK_SITE);
  await page.evaluate(() => {
    window.__restartProbe.mode = "accept";
    window.__restartProbe.toasts = [];
  });
  const streamsBefore = await page.evaluate(() => window.__restartProbe.streams);
  await clickRestart(page);
  const restarting = await pollPage(page, () => {
    const button = document.querySelector('#requestsDetail [data-act="restart"]');
    return button?.textContent === "Restarting…" ? { disabled: button.disabled } : null;
  }, 5000);
  check("accepted: the button shows Restarting… and is disabled", restarting?.disabled === true, JSON.stringify(restarting));
  check(
    "accepted: the refusal detail is cleared",
    (await page.evaluate(buttonState))?.error === null,
  );
  await sleep(1200);
  check(
    "while the old boot still answers, it keeps waiting (no early 'restarted')",
    (await page.evaluate(buttonState))?.label === "Restarting…" &&
      !(await page.evaluate(() => window.__restartProbe.toasts)).includes("Server restarted."),
  );
  const restartStarted = Date.now();
  await harness.restart();
  const settled = await pollPage(
    page,
    () => window.__restartProbe.toasts.includes("Server restarted.") && window.__pageMarker === "kept",
    15000,
  );
  const restartToSettledMs = Date.now() - restartStarted;
  const kept = await page.evaluate(() => ({
    marker: window.__pageMarker,
    toasts: window.__restartProbe.toasts,
    streams: window.__restartProbe.streams,
  }));
  check(
    "same page code: no reload, 'Server restarted.' toast",
    Boolean(settled) && kept.marker === "kept" && kept.toasts.includes("Server restarting…"),
    JSON.stringify(kept),
  );
  const reset = await pollPage(page, () => {
    const button = document.querySelector('#requestsDetail [data-act="restart"]');
    return button && button.textContent === "Restart server" && !button.disabled;
  }, 4000);
  check("the button is back to Restart server, enabled", Boolean(reset));
  check(
    "the agent-terminal peek reopened its stream on the new boot",
    kept.streams > streamsBefore,
    `streams ${streamsBefore} -> ${kept.streams}`,
  );
  const reopened = await page.evaluate((s) => window.__xtermBuilt.filter((b) => b.site === s), PEEK_SITE);
  check(
    "the reopened peek's xterm keeps the same 24000 rows (an unchanged terminalScrollback kept the page)",
    reopened.length > peeksBefore && reopened.at(-1).scrollback === 24000,
    JSON.stringify(reopened),
  );

  // --- accepted, FE-visible config changed: the page reloads -------------------
  await page.evaluate(() => {
    window.__restartProbe.toasts = [];
  });
  await clickRestart(page);
  await pollPage(page, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restarting…", 5000);
  // Only webglTerminals differs from the page: terminalScrollback stays 24000.
  await harness.restart({ REPORT_VIEWER_WEBGL: "1" });
  const reloaded = await pollPage(
    page,
    () => window.__pageMarker === undefined && window.__workspaces?.ready?.() === true,
    20000,
  );
  check("a new boot whose webglTerminals alone flipped reloads the page", Boolean(reloaded));
  const webgl = await page.evaluate(async () => (await (await fetch("/api/config")).json()).webglTerminals);
  check("the reloaded page sees the new config", webgl === true);

  // --- past the slow mark: the old boot never goes away, then the wait gives up --
  await page.evaluate(() => {
    window.__pageMarker = "kept";
  });
  await clickRequestsToggle(page);
  await pollPage(page, buttonState, 8000);
  await clickRestart(page);
  await pollPage(page, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restarting…", 5000);
  await page.evaluate(() => {
    window.__restartProbe.clockOffsetMs = 31000;
  });
  const slow = await pollPage(
    page,
    new Function(`return (${currentToasts})().find((t) => t.title === "Server did not restart") || null;`),
    5000,
  );
  const slowButton = await page.evaluate(buttonState);
  check(
    "slow mark: a sticky toast says the old boot is still running; the button is enabled again",
    /Still running its previous boot/.test(slow?.body || "") && slowButton?.label === "Restart server" && !slowButton.disabled,
    JSON.stringify({ slow, slowButton }),
  );
  await page.evaluate(() => {
    window.__restartProbe.clockOffsetMs = 16 * 60 * 1000;
  });
  const gaveUp = await pollPage(
    page,
    new Function(`return (${currentToasts})().find((t) => /Stopped waiting/.test(t.body)) || null;`),
    8000,
  );
  await sleep(400);
  const afterGiveUp = await page.evaluate(currentToasts);
  check(
    "give-up: the slow toast is replaced by a sticky 'did not restart' toast naming the service log and scripts/server.sh restart, never just removed",
    gaveUp?.title === "Server did not restart" &&
      /See the service log \(scripts\/service\.sh logs\) or run scripts\/server\.sh restart\./.test(gaveUp.body) &&
      afterGiveUp.some((t) => /Stopped waiting/.test(t.body)) &&
      !afterGiveUp.some((t) => /Still running its previous boot/.test(t.body)),
    JSON.stringify(afterGiveUp),
  );

  // --- past the slow mark, then a boot with different page code: offer, not force --
  await page.evaluate(() => {
    window.__restartProbe.clockOffsetMs = 0;
  });
  await clickRestart(page);
  await pollPage(page, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restarting…", 5000);
  await page.evaluate(() => {
    window.__restartProbe.clockOffsetMs = 31000;
  });
  await pollPage(page, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restart server", 5000);
  await harness.restart(); // back to REPORT_VIEWER_WEBGL=0: the page's code is now out of date
  const offer = await pollPage(
    page,
    new Function(`return (${currentToasts})().find((t) => t.actions.includes("Reload")) || null;`),
    15000,
  );
  await sleep(500);
  check(
    "a reload due after the slow mark is offered as a [Reload] toast; the page stays",
    offer?.title === "Server restarted" && (await page.evaluate(() => window.__pageMarker)) === "kept",
    JSON.stringify(offer),
  );
  await page.evaluate(() => {
    [...document.querySelectorAll(".toast-action")].find((b) => b.textContent === "Reload")?.click();
  });
  const reloadedOnClick = await pollPage(
    page,
    () => window.__pageMarker === undefined && window.__workspaces?.ready?.() === true,
    20000,
  );
  check("[Reload] reloads the page", Boolean(reloadedOnClick));

  // --- accepted, only terminalScrollback changed (5.20a): the page reloads -----
  // Last, so the reloads above each changed one field: this boot differs from
  // the [Reload] page (webglTerminals back to 0, depth 24000) in the depth alone.
  await page.evaluate(() => {
    window.__pageMarker = "kept";
  });
  await clickRequestsToggle(page);
  await pollPage(page, buttonState, 8000);
  await clickRestart(page);
  await pollPage(page, () => document.querySelector('#requestsDetail [data-act="restart"]')?.textContent === "Restarting…", 5000);
  await harness.restart({ REPORT_VIEWER_BROWSER_SCROLLBACK: "30000" });
  const reloadedForDepth = await pollPage(
    page,
    () => window.__pageMarker === undefined && window.__workspaces?.ready?.() === true,
    20000,
  );
  check("a new boot whose terminalScrollback alone changed reloads the page (an FE-visible field, not per-boot)",
    Boolean(reloadedForDepth));
  await clickRequestsToggle(page);
  await pollPage(page, buttonState, 8000);
  // In page, as clickRestart: the thread re-renders as the console loads.
  await pollPage(page, () => document.querySelector('#requestsDetail [data-act="peek"]') !== null, 5000);
  await page.evaluate(() => document.querySelector('#requestsDetail [data-act="peek"]').click());
  const newDepth = await pollPage(page, new Function(
    `return (window.__xtermBuilt || []).filter((b) => b.site === ${JSON.stringify(PEEK_SITE)}).at(-1)?.scrollback ?? null;`,
  ), 4000);
  const newServed = await servedDepth(page);
  check("the reloaded page's peek xterm keeps the new boot's 30000 rows", newServed === 30000 && newDepth === 30000,
    JSON.stringify({ newServed, newDepth }));

  // --- a page whose config lacks terminalScrollback (an older server) -----------
  // The peek is reopened with the field taken out of the page's config: xterm
  // throws on an undefined depth, so only the `?? 50000` fallback builds it.
  const olderPeek = await page.evaluate(async (site) => {
    const { workspaceSlice } = await import("/js/core/state.js");
    const served = workspaceSlice.get().config;
    const { terminalScrollback: _served, ...older } = served;
    const peeks = () => window.__xtermBuilt.filter((b) => b.site === site);
    document.querySelector('#requestsDetail [data-act="peek-close"]')?.click();
    const before = peeks().length;
    workspaceSlice.set({ config: older });
    try {
      document.querySelector('#requestsDetail [data-act="peek"]').click();
    } finally {
      workspaceSlice.set({ config: served });
    }
    return { built: peeks().slice(before), restored: workspaceSlice.get().config?.terminalScrollback };
  }, PEEK_SITE);
  check(
    "a config without terminalScrollback (a page from an older server) builds the peek's xterm with 50000 rows",
    olderPeek.built.length === 1 && olderPeek.built[0].scrollback === 50000 && olderPeek.restored === 30000,
    JSON.stringify(olderPeek),
  );

  check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
  if (VERBOSE) console.log(`    restart -> settled ${restartToSettledMs}ms`);
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // Backstop for anything started under the probe's own tree (see Hard rules).
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish("probe-restart-button-browser");
