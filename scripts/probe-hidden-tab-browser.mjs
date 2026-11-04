#!/usr/bin/env node
// probe-hidden-tab-browser.mjs — a hidden tab stops polling (phase 5 increment
// 5.27, public/js/core/visible-interval.js everyWhileVisible). One isolated
// server and one headless page with every widget poll an isolated boot can
// turn on, every request the page makes logged through puppeteer's `request`
// event (a WebSocket frame is not a request: the events socket and the
// notification pings ride WebSockets):
//   (a) visible, after load and a settle: each enabled widget read its
//       endpoint with the load (its own first read, not a poll tick), and each
//       poll of 20 s or less ticked at least once more (the loop runs; not a
//       vacuous pass);
//   (b) hidden, through 2:00: no /api request but /api/pr-reviews* (Reviews
//       keeps its 2-minute grace, reviews-api.js HIDDEN_PAUSE_MS);
//   (c) hidden, 2:00 to 3:00: no /api request at all (the boundary takes 1 s
//       for the Reviews tick that starts just inside its grace);
//   (d) visible again: each enabled widget reads its endpoint exactly once,
//       within the return window, and not again before its next tick (one
//       refresh each); then it polls again one period after the return;
//   (e) hidden briefly, then visible but NOT focused (uncovered, another Space
//       or display): the same reads as (d)'s return, within the window (app.js
//       runs the host's refresh-on-return entries on turning visible, focused
//       or not).
// The widgets: the Linear chip (15 s), Gmail (15 s), Calendar (60 s), the usage
// bar (60 s), the Slack chip (60 s), the Linear Inbox (20 s, opened here over
// its test seam), WhatsApp and WeChat (10 s, over their fixtures; macOS only,
// WhatsApp also needs sqlite3), and uiscale's 2 s display check, which sends
// nothing: its ticks are counted as reads of screen.height, which only its
// displaySignature() makes after load. Linear, Gmail, Calendar and Slack run
// unconfigured (probe-lib's settings seed turns them on with no credential:
// their chips poll and the server answers without reading upstream). Slack's
// return is three reads, as before 5.27: the host's uncached refresh-on-return
// entry, its poll's runOnReturn cached read, and that cached read's replay
// after the uncached one (pinned as it is, not as one refresh).
//
// Hidden is shadowed, not real: document.visibilityState, document.hidden and
// document.hasFocus() are defined on the document before any app script runs
// (evaluateOnNewDocument), driven by window.__probeHidden (focus follows it
// unless window.__probeUnfocused), then a dispatched visibilitychange, so every
// module sees a hidden (and unfocused) tab exactly as a real one; there is no
// production hook. Only visibilitychange is dispatched (no window blur/focus).
// A real hidden tab also throttles timers, which this does not model.
//
// Usage: node scripts/probe-hidden-tab-browser.mjs [--verbose]
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootProbeServer, check, finish, launchBrowser, requireNeeds, scaledMs, sleep, tmpDir } from "./probe-lib.mjs";
import { buildWhatsappFixture } from "./fixtures/whatsapp-fixture.mjs";
import { installScenario } from "./fixtures/fake-gh-pr-reviews.mjs";

requireNeeds(["chrome"]);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERBOSE = process.argv.includes("--verbose");
const FAKE_GH = path.join(HERE, "fixtures", "fake-gh-pr-reviews.mjs");

// The app's own periods set these windows, so they are not time-scaled; only
// the waits for the page to come up are.
const SETTLE_MS = 25_000; // visible, after the Inbox opens: every <=20 s poll ticks once
const GRACE_EDGE_MS = 1_000;
const HIDDEN_FIRST_MS = 120_000; // (b): only Reviews, through its grace
const HIDDEN_TOTAL_MS = 180_000; // (c): 2:00 to 3:00, nothing
// Under the shortest period (WhatsApp/WeChat 10 s), so a period tick never lands in it.
const RETURN_WINDOW_MS = Math.min(scaledMs(4_000), 8_000);
const RESUME_MARGIN_MS = 5_000;
// A widget's own first read comes with the load (measured at about -0.2 s from
// the Inbox opening); a 10 s poll's first tick lands about 10 s after it.
const FIRST_READ_MS = 3_000;
const BRIEF_HIDE_MS = 3_000; // (e)

const darwin = process.platform === "darwin";
const sqlite3 = spawnSync("sqlite3", ["-version"], { stdio: "ignore" }).status === 0;

// Fixture root: the Chrome profile, the fixtures and the fake gh's files live
// here, so the exit hook (tmpDir's reap) and the final pkill end everything.
const tmp = tmpDir("hidden-tab", { reap: true });
for (const d of ["workspaces", "project", "bin"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });
// Any gh resolved through PATH fails loudly: Reviews reads only the fake gh.
fs.writeFileSync(path.join(tmp, "bin", "gh"), "#!/bin/sh\necho 'probe-hidden-tab-browser: the real gh is forbidden' >&2\nexit 97\n", { mode: 0o755 });
const reviewsDir = path.join(tmp, "pr-reviews");
installScenario("empty", reviewsDir);

const env = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
  SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "project"),
  REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
  REPORT_VIEWER_NOTIF_OS: "0",
  PATH: `${path.join(tmp, "bin")}:${process.env.PATH || ""}`,
  // The usage bar on its own row alone: the Codex rollouts, no account read.
  SCRIPTORIUM_PLUGIN_USAGE: "1",
  // The Inbox over its seam (seeded below), never Linear.
  REPORT_VIEWER_LINEAR_INBOX_TEST: "1",
  // Reviews over the fake gh's empty queue: its poll is the one (b) allows.
  REPORT_VIEWER_PR_REVIEWS: "1",
  REPORT_VIEWER_PR_REVIEWS_GH: FAKE_GH,
  REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR: reviewsDir,
  REPORT_VIEWER_PR_REVIEWS_GH_LOG: path.join(tmp, "gh.log"),
};

// Each widget poll: the GET it makes (`read`), its period, and why it is off
// when it is.
const WIDGETS = [
  { id: "linear", name: "the Linear chip", period: 15_000, read: (u) => u.pathname === "/api/linear/notifications" },
  { id: "gmail", name: "the Gmail chip", period: 15_000, read: (u) => u.pathname === "/api/gmail/notifications" },
  { id: "gcal", name: "the Calendar chip", period: 60_000, read: (u) => u.pathname === "/api/gcal/events" },
  { id: "usage", name: "the usage bar", period: 60_000, read: (u) => u.pathname === "/api/usage" },
  {
    id: "slack", name: "the Slack chip", period: 60_000, read: (u) => u.pathname === "/api/slack/notifications",
    // Its return is three reads, as before 5.27 (its own visibilitychange
    // listener made the first cached one until then): the host's uncached
    // entry runs first (app.js's listener is older), so the poll's
    // runOnReturn cached read finds an ordinary read in flight and is
    // replayed after it (slack.js slackNotificationReplayCachedAfterOrdinary).
    returnReads: [
      { name: "the host's uncached refresh-on-return entry", count: 1, read: (u) => !u.searchParams.has("cached") },
      {
        name: "its poll's runOnReturn cached read and the replay after the uncached one", count: 2,
        read: (u) => u.searchParams.get("cached") === "1",
      },
    ],
  },
  { id: "linear-inbox", name: "the Linear Inbox (open)", period: 20_000, read: (u) => u.pathname === "/api/linear/inbox" },
  {
    id: "whatsapp", name: "the WhatsApp chip", period: 10_000, read: (u) => u.pathname === "/api/whatsapp/unread",
    off: !darwin ? "macOS only" : !sqlite3 ? "its fixture needs sqlite3" : null,
  },
  {
    id: "wechat", name: "the WeChat chip", period: 10_000, read: (u) => u.pathname === "/api/wechat/unread",
    off: !darwin ? "macOS only" : null,
  },
];
const enabled = WIDGETS.filter((w) => !w.off);
for (const w of WIDGETS.filter((x) => x.off)) console.log(`note: ${w.name} is not enabled here (${w.off})`);

if (!WIDGETS.find((w) => w.id === "whatsapp").off) {
  const fx = buildWhatsappFixture(path.join(tmp, "whatsapp"));
  Object.assign(env, {
    REPORT_VIEWER_WHATSAPP: "1",
    REPORT_VIEWER_WHATSAPP_DB: fx.dbPath,
    REPORT_VIEWER_WHATSAPP_PREFS: fx.prefsPath,
    REPORT_VIEWER_WHATSAPP_APP_RUNNING: "1",
    REPORT_VIEWER_WHATSAPP_OPEN_LOG: path.join(tmp, "whatsapp-open.log"),
  });
}
if (!WIDGETS.find((w) => w.id === "wechat").off) {
  const fixture = path.join(tmp, "wechat-fixture.json");
  fs.writeFileSync(fixture, JSON.stringify({ running: true, label: "3" }));
  Object.assign(env, {
    REPORT_VIEWER_WECHAT: "1",
    REPORT_VIEWER_WECHAT_FIXTURE: fixture,
    REPORT_VIEWER_WECHAT_OPEN_LOG: path.join(tmp, "wechat-open.log"),
  });
}

// Before any app script: the shadowed visibility and focus, and a log of
// uiscale's ticks (each displaySignature() reads screen.height once).
function shadowVisibility() {
  window.__probeHidden = false;
  window.__probeUnfocused = false;
  window.__probeScreenReads = [];
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (window.__probeHidden ? "hidden" : "visible") });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__probeHidden });
  Object.defineProperty(document, "hasFocus", { configurable: true, writable: true, value: () => !window.__probeHidden && !window.__probeUnfocused });
  const height = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window.screen), "height").get;
  Object.defineProperty(window.screen, "height", {
    configurable: true,
    get() {
      window.__probeScreenReads.push(Date.now());
      return height.call(this);
    },
  });
}

// Flip the shadow and dispatch the event; answers the page's clock just
// before the dispatch, whose listeners (a runOnReturn call among them) run
// synchronously inside it.
const setHidden = (page, hidden) => page.evaluate((value) => {
  const at = Date.now();
  window.__probeHidden = value;
  document.dispatchEvent(new Event("visibilitychange"));
  return at;
}, hidden);

const isApi = (u) => u.pathname === "/api" || u.pathname.startsWith("/api/");
const fmt = (list, t0) => list.slice(0, 12).map((r) => `+${((r.t - t0) / 1000).toFixed(1)}s ${r.method} ${r.path}`).join("; ")
  + (list.length > 12 ? `; ... ${list.length - 12} more` : "");

let browser = null;
let harness = null;
try {
  harness = await bootProbeServer({ env });
  const base = `http://127.0.0.1:${harness.port}`;
  const seeded = await fetch(`${base}/api/linear/inbox/_test/set`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      notifications: [{ id: "n-1", type: "issueAssignedToYou", identifier: "ENG-1", title: "ENG-1 assigned", createdAt: new Date().toISOString(), readAt: null }],
    }),
  });
  check("the Linear Inbox seam seeds one notification", seeded.ok);
  const plugins = (await (await fetch(`${base}/api/plugins`)).json()).plugins ?? [];
  const pluginOn = (id) => plugins.find((p) => p.id === id)?.state === "on";
  const wantedPlugins = ["linear", "google", "slack", "usage", "pr-reviews", ...(enabled.some((w) => w.id === "whatsapp") ? ["whatsapp"] : []),
    ...(enabled.some((w) => w.id === "wechat") ? ["wechat"] : [])];
  check(`the widgets' plugins are on: ${wantedPlugins.join(", ")}`, wantedPlugins.every(pluginOn),
    JSON.stringify(plugins.map((p) => [p.id, p.state])));

  // Profile under the fixture root: Chrome's argv names it, so the sweeps end it.
  browser = await launchBrowser({
    dir: tmp,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1000 });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (msg) => {
    if (VERBOSE) process.stdout.write(`    [console.${msg.type()}] ${msg.text()}\n`);
  });
  const requests = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    const entry = { t: Date.now(), method: req.method(), path: `${url.pathname}${url.search}`, url };
    requests.push(entry);
    if (VERBOSE && isApi(url)) process.stdout.write(`    [request] ${entry.method} ${entry.path}\n`);
  });
  await page.evaluateOnNewDocument(shadowVisibility);

  await page.goto(base, { waitUntil: "domcontentloaded", timeout: scaledMs(30_000) });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: scaledMs(20_000) });
  await page.evaluate(() => window.__plugins.ready());
  // The Inbox is a page: opened through its own module (same URL, same instance).
  const inboxOpen = await page.evaluate(async () => {
    const { openLinearInbox } = await import("/plugins/linear/client/legacy/linear-inbox.js");
    openLinearInbox();
    return !document.querySelector("#linearInboxView")?.hidden;
  });
  check("the Linear Inbox opens (its 20 s poll runs while it is open)", inboxOpen);
  const tLoaded = Date.now();
  await sleep(SETTLE_MS);

  const readsOf = (w, from, to) => requests.filter((r) => r.method === "GET" && w.read(r.url) && r.t >= from && r.t <= to);
  const ticksIn = async (from, to) => (await page.evaluate(() => window.__probeScreenReads)).filter((t) => t >= from && t <= to);

  // --- (a) visible: every enabled widget polls ---------------------------------
  const tHideNode = Date.now();
  for (const w of enabled) {
    const reads = readsOf(w, 0, tHideNode);
    const want = w.period <= 20_000 ? 2 : 1;
    check(`(a) visible: ${w.name} read its endpoint with the load${want > 1 ? " and its poll ticked again" : ""} (${reads.length} reads, at least ${want})`,
      reads.length >= want && reads[0].t <= tLoaded + FIRST_READ_MS, fmt(reads, tLoaded));
  }
  const visibleTicks = await ticksIn(tLoaded, Date.now());
  check(`(a) visible: uiscale's 2 s display check ticks (${visibleTicks.length} in ${SETTLE_MS / 1000}s)`,
    visibleTicks.length >= Math.floor(SETTLE_MS / 2000) - 2, String(visibleTicks.length));
  const reviewsVisible = requests.filter((r) => r.method === "GET" && r.url.pathname.startsWith("/api/pr-reviews") && r.t <= tHideNode);
  check(`(a) visible: Reviews polls /api/pr-reviews (${reviewsVisible.length} reads), so (b)'s allowance is exercised`,
    reviewsVisible.length >= 1, fmt(reviewsVisible, tLoaded));

  // --- hide ---------------------------------------------------------------------
  const tHidePage = await setHidden(page, true);
  const tHide = Date.now();
  check("hidden: every module reads the shadowed state (visibilityState, hidden, hasFocus)",
    await page.evaluate(() => document.visibilityState === "hidden" && document.hidden === true && document.hasFocus() === false));
  await sleep(HIDDEN_FIRST_MS - (Date.now() - tHide));
  const apiIn = (from, to) => requests.filter((r) => isApi(r.url) && r.t >= from && r.t <= to);
  const firstWindow = apiIn(tHide, tHide + HIDDEN_FIRST_MS);
  const strays = firstWindow.filter((r) => !r.url.pathname.startsWith("/api/pr-reviews"));
  check("(b) hidden, the first 60 s: no /api request but /api/pr-reviews*",
    strays.filter((r) => r.t <= tHide + 60_000).length === 0, fmt(strays, tHide));
  check("(b) hidden, 1:00 to 2:00: still none but /api/pr-reviews*",
    strays.filter((r) => r.t > tHide + 60_000).length === 0, fmt(strays, tHide));
  const reviewsHidden = firstWindow.filter((r) => r.url.pathname.startsWith("/api/pr-reviews"));
  if (VERBOSE) console.log(`    Reviews while hidden, first 2:00: ${fmt(reviewsHidden, tHide) || "none"}`);
  await sleep(HIDDEN_TOTAL_MS - (Date.now() - tHide));
  const quiet = apiIn(tHide + HIDDEN_FIRST_MS + GRACE_EDGE_MS, tHide + HIDDEN_TOTAL_MS);
  check("(c) hidden, 2:00 to 3:00: no /api request at all (Reviews paused past its grace)", quiet.length === 0, fmt(quiet, tHide));
  const hiddenTicks = await ticksIn(tHidePage, Date.now());
  check("(b)(c) hidden: uiscale's display check never ticks", hiddenTicks.length === 0, String(hiddenTicks.length));

  // --- (d) show again: one refresh each, then polling resumes ------------------
  // Nothing is in flight while hidden (Reviews is paused past its grace), so
  // every read from the moment the flip is asked is the return's.
  const tShowAsked = Date.now();
  const tShowPage = await setHidden(page, false);
  await sleep(RETURN_WINDOW_MS);
  const returnTicks = await ticksIn(tShowPage, tShowPage + 1_500);
  check(`(d) return: uiscale checks the display exactly once at once (${returnTicks.length} in 1.5s)`, returnTicks.length === 1,
    returnTicks.map((t) => t - tShowPage).join(","));
  const reviewsBack = readsOf({ read: (u) => u.pathname === "/api/pr-reviews" }, tShowAsked, tShowAsked + RETURN_WINDOW_MS);
  check(`(d) return: Reviews resumes past its grace (${reviewsBack.length} reads)`, reviewsBack.length >= 1, fmt(reviewsBack, tShowPage));

  const longest = Math.max(...enabled.map((w) => w.period));
  await sleep(tShowPage + longest + RESUME_MARGIN_MS - Date.now());
  for (const w of enabled) {
    // The return's reads: every read before the poll's next tick is due.
    const nextDue = tShowPage + w.period - 2_000;
    const reads = readsOf(w, tShowAsked, nextDue);
    for (const part of w.returnReads ?? [{ name: "", count: 1, read: () => true }]) {
      const mine = reads.filter((r) => part.read(r.url));
      const times = part.count === 1 ? "exactly once" : `exactly ${part.count} times`;
      check(`(d) return: ${w.name}${part.name ? `, ${part.name},` : ""} reads its endpoint ${times}, within ${RETURN_WINDOW_MS / 1000}s, and not again before its next tick (${mine.length})`,
        mine.length === part.count && mine.every((r) => r.t <= tShowAsked + RETURN_WINDOW_MS), fmt(reads, tShowPage));
    }
    const next = readsOf(w, nextDue + 1, tShowPage + w.period + RESUME_MARGIN_MS)[0];
    check(`(d) resumed: ${w.name} polls again one period (${w.period / 1000}s) after the return`,
      Boolean(next), next ? `+${((next.t - tShowPage) / 1000).toFixed(1)}s` : "no read");
  }
  const resumedTicks = await ticksIn(tShowPage + 1_500, Date.now());
  check(`(d) resumed: uiscale's display check ticks again (${resumedTicks.length})`, resumedTicks.length >= 10, String(resumedTicks.length));

  // --- (e) a return to a visible tab that is not focused -----------------------
  // Hidden only briefly: no tick runs while hidden, and the return re-arms each
  // period, so every read inside the window (under the shortest period) is the
  // return's.
  await page.evaluate(() => { window.__probeUnfocused = true; });
  await setHidden(page, true);
  await sleep(BRIEF_HIDE_MS);
  const tUnfocusedAsked = Date.now();
  await setHidden(page, false);
  await sleep(RETURN_WINDOW_MS);
  check("(e) the page reads visible and unfocused",
    await page.evaluate(() => document.visibilityState === "visible" && document.hasFocus() === false));
  for (const w of enabled) {
    const reads = readsOf(w, tUnfocusedAsked, tUnfocusedAsked + RETURN_WINDOW_MS);
    for (const part of w.returnReads ?? [{ name: "", count: 1, read: () => true }]) {
      const mine = reads.filter((r) => part.read(r.url));
      check(`(e) unfocused return: ${w.name}${part.name ? `, ${part.name},` : ""} reads its endpoint ${part.count === 1 ? "once" : `${part.count} times`}, as a focused return does (${mine.length})`,
        mine.length === part.count, fmt(reads, tUnfocusedAsked));
    }
  }

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, `${error.message}\n${(error.stack || "").split("\n").slice(1, 4).join("\n")}\n${harness?.logs?.().slice(-800) || ""}`);
} finally {
  await browser?.close().catch(() => {});
  await harness?.shutdown().catch(() => {});
  // The Chrome profile, the fake gh and anything else naming the fixture root.
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", tmp], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-hidden-tab-browser");
