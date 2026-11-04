#!/usr/bin/env node
// probe-connection-pool-browser.mjs — four tabs never exhaust Chrome's HTTP/1.1
// pool (phase 5 increment 5.19, exit criterion 9). Chrome gives a host 6
// HTTP/1.1 connections; before 5.19 every tab held two SSE streams
// (/api/requests/events, /api/slack/notifications/stream), so three tabs
// filled the pool and every later fetch stalled with no error. Since 5.19 both
// pushes ride the events socket (a WebSocket, outside that pool) whenever
// /api/config `eventsSocket` is true.
//
// One isolated server with BOTH plugins on (requests through REQUESTS=1, slack
// through probe-lib's settings seed, no credential), so an older FE would open
// both streams. Headless Chrome, its profile under the probe's temp dir.
//   - the new leg: 4 pages in one browser context, each with the
//     EventSource constructor wrapped before any app script runs. No page
//     constructs an EventSource; each page's events socket answers the
//     requests and slack topics' full markers (the pushes subscribed there);
//     the server counts 4 subscribers on each topic (/api/diagnostics
//     `events`); and a fetch from page 4 completes within 2 s (scaled by
//     PROBE_TIME_SCALE).
//   - the old-behaviour leg (the probe would fail on it): a fresh browser
//     context whose pages see /api/config without `eventsSocket` (an older
//     server, rewritten in page): each page constructs both EventSources, and
//     once 3 pages hold their 6 open streams a fetch from page 3 does not
//     complete within the same bound (the pool is full).
// Usage: node scripts/probe-connection-pool-browser.mjs [--verbose]
import { spawn } from "node:child_process";
import fs from "node:fs";
import { bootProbeServer, check, finish, launchBrowser, scaledMs, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const PAGES = 4;
const OLD_PAGES = 3;
const FETCH_BOUND_MS = scaledMs(2000);
const STREAMS = ["/api/requests/events", "/api/slack/notifications/stream"];
const PUSH_TOPICS = ["requests", "slack"];

// Fixture root: the Chrome profile lives here, so the exit hook / orphan guard
// (a reaped tmpDir) and the final pkill end it.
const tmp = tmpDir("conn-pool", { reap: true });

// Installed before any app script: count every EventSource the page builds,
// and record the full markers its events socket receives. `old` rewrites
// /api/config as an older server's (no eventsSocket).
function instrumentPage({ old }) {
  const pool = { eventSources: [], fulls: [] };
  window.__pool = pool;
  const NativeEventSource = window.EventSource;
  function CountedEventSource(url, init) {
    const source = new NativeEventSource(url, init);
    pool.eventSources.push({ path: new URL(String(url), location.href).pathname, source });
    return source;
  }
  Object.setPrototypeOf(CountedEventSource, NativeEventSource);
  CountedEventSource.prototype = NativeEventSource.prototype;
  Object.defineProperty(window, "EventSource", { configurable: true, writable: true, value: CountedEventSource });
  const NativeWebSocket = window.WebSocket;
  function TrackedWebSocket(url, protocols) {
    const socket = protocols === undefined ? new NativeWebSocket(url) : new NativeWebSocket(url, protocols);
    if (new URL(String(url), location.href).pathname === "/api/events/socket") {
      socket.addEventListener("message", (event) => {
        try {
          const frame = JSON.parse(event.data);
          if (frame?.full === true) pool.fulls.push(frame.type);
        } catch {
          /* not JSON */
        }
      });
    }
    return socket;
  }
  Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket);
  TrackedWebSocket.prototype = NativeWebSocket.prototype;
  Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: TrackedWebSocket });
  if (!old) return;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input?.url || String(input);
    const response = await nativeFetch(input, init);
    if (new URL(raw, location.href).pathname !== "/api/config" || !response.ok) return response;
    const { eventsSocket: _dropped, ...body } = await response.json();
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
}

// The page's own counts (EventSources built and open, the topics' markers).
const pageState = (page) => page.evaluate(() => ({
  eventSources: window.__pool.eventSources.map((entry) => ({ path: entry.path, readyState: entry.source.readyState })),
  fulls: [...new Set(window.__pool.fulls)],
}));

// One fetch from the page, timed in the page; null when it did not complete
// within `boundMs` (it is aborted then, freeing nothing it never got).
const timedFetch = (page, boundMs) => page.evaluate(async (bound) => {
  const controller = new AbortController();
  const started = performance.now();
  const timer = setTimeout(() => controller.abort(), bound);
  try {
    const response = await fetch(`/api/config?pool-probe=${Date.now()}`, { cache: "no-store", signal: controller.signal });
    await response.text();
    return { ms: Math.round(performance.now() - started), status: response.status };
  } catch (error) {
    return { ms: null, error: String(error?.name || error) };
  } finally {
    clearTimeout(timer);
  }
}, boundMs);

let browser = null;
let harness = null;
try {
  harness = await bootProbeServer({ env: { REPORT_VIEWER_REQUESTS: "1" } });
  const base = `http://127.0.0.1:${harness.port}`;
  const config = await (await fetch(`${base}/api/config`)).json();
  const pluginState = (id) => config.plugins?.find((entry) => entry.id === id)?.state ?? null;
  check("the server runs the events socket and both push plugins (requests, slack): an older FE would open both SSE streams",
    config.eventsSocket === true && pluginState("requests") === "on" && pluginState("slack") === "on"
      && config.integrations?.slack?.enabled !== false,
    JSON.stringify({ eventsSocket: config.eventsSocket, requests: pluginState("requests"), slack: pluginState("slack") }));

  browser = await launchBrowser({
    // Profile under the fixture root: Chrome's argv names it, so the sweeps end it.
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const pageErrors = [];
  const openPage = async (context, { old }) => {
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("console", (msg) => {
      if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
    });
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(instrumentPage, { old });
    await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction("Boolean(window.__plugins)", { timeout: 15000 });
    await page.evaluate(() => window.__plugins.ready());
    return page;
  };

  // --- the new leg: 4 tabs, no EventSource, the pool stays free ---------------
  {
    const context = await browser.createBrowserContext();
    const pages = [];
    for (let i = 0; i < PAGES; i += 1) {
      const page = await openPage(context, { old: false });
      // Each tab's pushes are subscribed before the next tab opens.
      const subscribed = await page.waitForFunction(
        (topics) => topics.every((topic) => window.__pool.fulls.includes(topic)),
        { timeout: 10000, polling: 100 },
        PUSH_TOPICS,
      ).then(() => true, () => false);
      check(`new FE, tab ${i + 1}: its events socket answers the requests and slack topics' full markers`,
        subscribed, JSON.stringify(await pageState(page)));
      pages.push(page);
    }
    await sleep(500); // a late EventSource (none expected) would show by now
    const states = await Promise.all(pages.map(pageState));
    check(`new FE: none of the ${PAGES} tabs constructed an EventSource`,
      states.every((entry) => entry.eventSources.length === 0), JSON.stringify(states.map((entry) => entry.eventSources)));
    const events = (await (await fetch(`${base}/api/diagnostics`)).json()).events ?? null;
    check(`new FE: the server holds ${PAGES} subscribers on each push topic (one events socket per tab)`,
      events?.connections === PAGES && PUSH_TOPICS.every((topic) => events.subscribers?.[topic] === PAGES),
      JSON.stringify(events));
    const answer = await timedFetch(pages[PAGES - 1], FETCH_BOUND_MS);
    check(`new FE: a fetch from tab ${PAGES} completes within ${FETCH_BOUND_MS}ms`,
      answer.ms !== null && answer.ms < FETCH_BOUND_MS && answer.status === 200, JSON.stringify(answer));
    await context.close();
  }

  // --- the old-behaviour leg: no eventsSocket, so both streams per tab --------
  {
    const context = await browser.createBrowserContext();
    const pages = [];
    for (let i = 0; i < OLD_PAGES; i += 1) {
      const page = await openPage(context, { old: true });
      // Both streams constructed and open before the next tab loads.
      const streaming = await page.waitForFunction(
        (paths) => paths.every((p) => window.__pool.eventSources.some((entry) => entry.path === p && entry.source.readyState === 1)),
        { timeout: 15000, polling: 100 },
        STREAMS,
      ).then(() => true, () => false);
      check(`old behaviour (no eventsSocket), tab ${i + 1}: it constructs and opens both SSE streams`,
        streaming, JSON.stringify(await pageState(page)));
      pages.push(page);
    }
    const states = await Promise.all(pages.map(pageState));
    const open = states.flatMap((entry) => entry.eventSources).filter((entry) => entry.readyState === 1).length;
    const stalled = await timedFetch(pages[OLD_PAGES - 1], FETCH_BOUND_MS);
    check(`old behaviour: ${OLD_PAGES} tabs hold ${OLD_PAGES * 2} open streams and a fetch from tab ${OLD_PAGES} does not complete within ${FETCH_BOUND_MS}ms (the pool is full: what the new leg rules out)`,
      open === OLD_PAGES * 2 && stalled.ms === null, JSON.stringify({ open, stalled }));
    await context.close();
  }

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, `${error.message}\n${(error.stack || "").split("\n").slice(1, 4).join("\n")}\n${harness?.logs?.().slice(-800) || ""}`);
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

finish("probe-connection-pool-browser");
