#!/usr/bin/env node
// probe-pr-reviews-browser.mjs — the Reviews top-bar chip, its quick queue
// dropdown, the Reviews settings modal and the review toast, driven in a real
// headless Chrome against an ISOLATED server (never :3777, never real GitHub).
//
//   --contract   The real FE against the frozen API contract: every
//                /api/pr-reviews* answer is a fixture from
//                scripts/fixtures/pr-reviews-contract.mjs served by puppeteer
//                request interception (each one shape-checked before it is
//                served), and review toasts are injected into the real
//                notification socket. Pins: the chip states (nothing to do / new
//                request / agents working / mixed / muted / stale / gh signed
//                out / disabled), the queue (sections, tags, stacks, the
//                [Review all N] concurrency cap, j/k ⏎ ⇧⏎ 1–9 Esc Shift+R, skip,
//                failure actions, banners, skeleton), settings (changed-fields-only
//                PATCH, inline 400 error, client validation, add-ons, cleanup,
//                ~/… folders saved absolute), the review toast's [Open]/[Later],
//                one Escape closing one layer over the Linear inbox, the quiet
//                chip's glyph → queue → settings/page path (no empty pill), a
//                session's bounded transient-exit retry (fake terminal socket),
//                a host-blocked session's banner (5.12: a daemon of another
//                protocol; fake terminal socket, the real DELETE),
//                and pointer opens returning focus to a workspace terminal.
//   (default)    Real-server mode: the same surfaces against the real review
//                service (scripts/fixtures/pr-reviews-real-server.mjs:
//                REPORT_VIEWER_PR_REVIEWS=1, the fake gh's queue scenario, the
//                fake Codex). Pins: the chip and the queue equal the server's
//                snapshot, Shift+R refreshes, settings show the server's values
//                with Codex read-only, an old checkout is listed and removed, a
//                changed phrase persists, ⏎ launches a real session on the Reviews
//                page, the real READY toast's [Open] lands on it and reads the
//                card, no agent:<id> card / WAKE hot item, GitHub reads only.
//
//   --shots <dir>  also save a PNG of every state (design review against the mockups).
//   --verbose      echo the page console.
//
// Isolation: bootProbeServer's temp state dir + worktrees root. Contract mode
// turns the feature off (REPORT_VIEWER_PR_REVIEWS=0: the probe serves the API,
// and the plugin's client and stylesheet from this checkout, since an off
// server 404s /plugins/pr-reviews/: 3.16) with a PATH-first `gh` stub that
// fails loudly; the real-server mode scrubs the
// real gh from PATH (only a refusing stub is reachable) and points the gh
// selector at the fake. Teardown: harness.shutdown() (pkill -f on the temp state
// dir) plus pkill -f backstops on this probe's own temp dirs.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootProbeServer, check, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";
import { bootReviewsRealServer } from "./fixtures/pr-reviews-real-server.mjs";
import {
  CLEANUP_EXAMPLES,
  CLIENT_REQUEST_ID_PATTERN,
  CONTRACT_NOW,
  CONTRACT_TIME_ZONE,
  DEFAULT_PREFERENCES,
  NOTIFICATION_ENTITY_EXAMPLE,
  RUN_EXAMPLES,
  RUN_VARIANTS,
  SECTION_LABELS,
  SECTION_ORDER,
  SNAPSHOT_EXAMPLE,
  SNAPSHOT_VARIANTS,
  assertCleanupListShape,
  assertCleanupResultShape,
  assertErrorBody,
  assertNotificationEntityShape,
  assertSnapshotShape,
  cloneContract,
} from "./fixtures/pr-reviews-contract.mjs";
import { prReviewsPluginAsset } from "./fixtures/pr-reviews-plugin-assets.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const CONTRACT = argv.includes("--contract");
const VERBOSE = argv.includes("--verbose");
const shotsAt = argv.indexOf("--shots");
const SHOTS = shotsAt >= 0 && argv[shotsAt + 1] ? path.resolve(argv[shotsAt + 1]) : null;
const FAKE_GH = path.join(ROOT, "scripts/fixtures/fake-gh-pr-reviews.mjs");
const WAIT = { timeout: 6000 };

// --- fixtures ----------------------------------------------------------------

const ZERO_COUNTS = Object.fromEntries(SECTION_ORDER.map((section) => [section, 0]));

// A contract-valid sub-queue of SNAPSHOT_EXAMPLE: only the cards `keep` selects,
// stacks whose members all survive, counts/preview/concurrency re-derived the way
// the server derives them.
function subsetSnapshot(keep, from = SNAPSHOT_EXAMPLE) {
  const snap = cloneContract(from);
  snap.cards = snap.cards.filter(keep);
  const keys = new Set(snap.cards.map((card) => card.key));
  snap.stacks = snap.stacks.filter((stack) => stack.keys.every((key) => keys.has(key)));
  const stackIds = new Set(snap.stacks.map((stack) => stack.id));
  for (const card of snap.cards) {
    if (card.stackId && !stackIds.has(card.stackId)) Object.assign(card, { stackId: null, stackIndex: null, stackSize: null });
  }
  snap.counts = { ...ZERO_COUNTS };
  for (const card of snap.cards) snap.counts[card.section] += 1;
  const first = snap.cards.find((card) => card.section === "failed") || snap.cards.find((card) => card.section === "needYou");
  snap.preview = first
    ? {
      key: first.key,
      number: first.number,
      text: `#${first.number} ${first.tag.label.toLowerCase()} · ${first.title}`.slice(0, 300),
      tone: first.section === "failed" ? "red" : first.tag.tone === "yellow" ? "yellow" : "sapphire",
    }
    : null;
  snap.concurrency = {
    ...snap.concurrency,
    active: snap.cards.filter((card) => card.run && ["launching", "reviewing"].includes(card.run.state)).length,
  };
  return snap;
}

const VARIANTS = {
  main: SNAPSHOT_EXAMPLE,
  needYouOnly: subsetSnapshot((card) => card.section === "needYou"),
  runningOnly: subsetSnapshot((card) => card.section === "running"),
  ...SNAPSHOT_VARIANTS,
};

const cardOf = (predicate) => SNAPSHOT_EXAMPLE.cards.find(predicate);
const KEY_ARI_BASE = SNAPSHOT_EXAMPLE.stacks.find((stack) => stack.reviewAllEligible).reviewAllKeys[0];
const ARI_STACK = SNAPSHOT_EXAMPLE.stacks.find((stack) => stack.reviewAllEligible);
const DEX_STACK = SNAPSHOT_EXAMPLE.stacks.find((stack) => !stack.reviewAllEligible);
const DISAGREES = cardOf((card) => card.tag.kind === "github-disagrees");
const EXITED = cardOf((card) => card.tag.kind === "codex-exited" && card.actions.includes("resume"));
const DIDNT_START = cardOf((card) => card.tag.kind === "didnt-start");
const PEER_APPROVED = cardOf((card) => card.approval !== null);
const SKIPPABLE = cardOf((card) => card.section === "waitingOnAuthor" && card.actions.includes("skip"));
const RUNNING = cardOf((card) => card.section === "running");
const SECOND_NEW = cardOf((card) => card.primary === "review" && card.key !== KEY_ARI_BASE && card.stackId === null);
const RE_REQUESTED_LIVE = cardOf((card) => card.tag.kind === "re-requested" && card.primary === "reReview" && card.run?.live && !card.run.exited);
// The same card after its session's Codex exited (the shell kept).
const RE_REQUESTED_EXITED_SNAPSHOT = (() => {
  const snap = cloneContract(SNAPSHOT_EXAMPLE);
  const card = snap.cards.find((candidate) => candidate.key === RE_REQUESTED_LIVE.key);
  card.run = { ...cloneContract(RUN_VARIANTS["matched-codex-exited"]), id: card.run.id, prKey: card.key, terminalId: card.run.terminalId };
  return snap;
})();

// A closed PR whose session hibernated: its compact card offers [Restore].
const RESTORABLE_SNAPSHOT = (() => {
  const snap = cloneContract(SNAPSHOT_EXAMPLE);
  const card = snap.cards.find((candidate) => candidate.section === "closedUpstream" && candidate.run);
  Object.assign(card, {
    primary: "restore", actions: ["restore", "openOnGithub"], note: `${card.note.replace(/ · session still open$/u, "")} · session closed`,
    run: { ...card.run, live: false, state: "closed", canSend: false, sendBlockedReason: "no-session", headerText: "session closed", exited: null, sendPending: false, askingHint: null },
  });
  return snap;
})();
const RESTORABLE = RESTORABLE_SNAPSHOT.cards.find((card) => card.primary === "restore");

// --- harness -------------------------------------------------------------------

const probeTmp = tmpDir("pr-reviews-browser", { reap: true });
const stubBin = path.join(probeTmp, "bin");
fs.mkdirSync(stubBin);
// Any `gh` resolved through PATH lands here and fails loudly — GitHub is read-only
// for this probe and the contract mode needs no GitHub at all.
fs.writeFileSync(path.join(stubBin, "gh"), "#!/bin/sh\necho 'probe-pr-reviews-browser: the real gh is forbidden' >&2\nexit 97\n", { mode: 0o755 });
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

let harness = null;
let real = null; // the real-server harness (default mode)
let browser = null;
let base = "";

async function bootServer(extraEnv) {
  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_ENV_FILES: "",
      REPORT_VIEWER_LEAK_SWEEP: "0",
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_NOTIF_TEST: "1",
      REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
      REPORT_VIEWER_PR_REVIEWS_GH: FAKE_GH,
      PATH: `${stubBin}:${process.env.PATH || ""}`,
      ...extraEnv,
    },
  });
  base = `http://127.0.0.1:${harness.port}`;
}

async function teardown() {
  await browser?.close().catch(() => {});
  browser = null;
  if (harness) await harness.shutdown().catch(() => {});
  harness = null;
  await real?.teardown().catch(() => {});
  real = null;
  spawnSync("pkill", ["-f", probeTmp], { stdio: "ignore" });
  fs.rmSync(probeTmp, { recursive: true, force: true });
}

async function step(name, fn) {
  try {
    await fn();
  } catch (error) {
    check(name, false, error?.message || String(error));
  }
}

function eq(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  check(name, ok, ok ? "" : `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  return ok;
}

// --- the contract API (request interception) ----------------------------------------

const api = {
  current: SNAPSHOT_EXAMPLE,
  token: 0,
  calls: [], // {route, body}
  acks: [], // reviews notification acks
  rejectSettings: null, // {field, error} → the next PATCH answers 400 invalid-settings
  cleanupList: CLEANUP_EXAMPLES.list,
  cleanupResult: CLEANUP_EXAMPLES.result,
  served: [], // shape-check failures of what we served
  ignored: new Map(), // key → ignoredAt: what POST /ignore hid (served as a subset of ignoreBase)
  ignoreBase: null,
  configPatch: null, // fields merged over the isolated server's GET /api/config
};

const callsTo = (route) => api.calls.filter((call) => call.route === route);
// reviews-settings.js's unfocused folder form.
const homeRelative = (value) => value.replace(/^\/Users\/[^/]+(?=\/|$)/u, "~");

// The server stamps its own DND policy (epoch/revision/suppressedThrough and the
// reviews bell) onto every snapshot; mirror that from the isolated server so the
// FE's epoch fence sees exactly what the real backend would send.
async function withServerDnd(snapshot) {
  const out = cloneContract(snapshot);
  const config = await fetch(`${base}/api/notifications/config`).then((res) => res.json()).catch(() => null);
  const dnd = config?.dnd;
  if (dnd?.epoch && Number.isSafeInteger(dnd.revision)) {
    out.dnd = dnd.sources?.reviews === true;
    out.dndEpoch = dnd.epoch;
    out.dndRevision = dnd.revision;
    out.dndSuppressedThrough = dnd.suppressedThrough?.reviews ?? null;
  }
  return out;
}

async function serveSnapshot(snapshot, token) {
  const out = await withServerDnd(snapshot);
  try {
    assertSnapshotShape(out);
  } catch (error) {
    api.served.push(error.message);
  }
  out.__probeToken = token; // lets the probe wait for exactly this snapshot
  return out;
}

function mergeSettings(snapshot, patch) {
  const next = cloneContract(snapshot);
  if (typeof patch.prompt === "string") next.settings.prompt = patch.prompt;
  if (Array.isArray(patch.repositories)) next.settings.repositories = patch.repositories;
  if (patch.verdictPhrases) next.preferences.verdictPhrases = { ...next.preferences.verdictPhrases, ...patch.verdictPhrases };
  if (Array.isArray(patch.addOns)) {
    next.preferences.addOns = patch.addOns.map((addOn) => ({
      id: addOn.id || addOn.label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, ""),
      label: addOn.label,
      text: addOn.text || addOn.label,
    }));
  }
  return next;
}

async function routeRequest(request) {
  const url = new URL(request.url());
  const json = (status, body) => request.respond({ status, contentType: "application/json", body: JSON.stringify(body) });
  if (url.origin !== base) return request.continue();
  const asset = prReviewsPluginAsset(url.pathname);
  if (asset) return request.respond(asset);
  const method = request.method();
  let body = null;
  try {
    body = request.postData() ? JSON.parse(request.postData()) : null;
  } catch {
    body = null;
  }
  if (url.pathname === "/api/notifications/ack" && String(body?.id || "").startsWith("reviews:")) {
    api.acks.push(body);
    return json(200, { ok: true });
  }
  // Contract mode's server runs PR reviews off (this page serves their API),
  // so its /api/config says integrations.prReviews off and `o` would only
  // toast (2.9c): every config read answers Reviews on, as on a server that
  // runs them, plus any per-step configPatch. The pr-reviews plugin reads on
  // too (3.15), with its client and stylesheet (3.16: served above), or the
  // loader loads no Reviews FE at all.
  if (url.pathname === "/api/config" && method === "GET") {
    const config = await fetch(`${base}/api/config`).then((res) => res.json());
    const integrations = { ...config.integrations, prReviews: { enabled: true } };
    const plugins = (config.plugins || []).map((p) => (p.id === "pr-reviews"
      ? { ...p, state: "on", client: "/plugins/pr-reviews/client/index.js", styles: "/plugins/pr-reviews/styles.css" } : p));
    return json(200, { ...config, integrations, plugins, ...api.configPatch });
  }
  if (url.pathname !== "/api/pr-reviews" && !url.pathname.startsWith("/api/pr-reviews/")) return request.continue();
  const route = `${method} ${url.pathname}`;
  api.calls.push({ route, body });
  const token = api.token;
  if (route === "GET /api/pr-reviews" || route === "POST /api/pr-reviews/refresh") {
    return json(200, await serveSnapshot(api.current, token));
  }
  if (route === "PATCH /api/pr-reviews/settings") {
    if (api.rejectSettings) {
      const reject = { error: api.rejectSettings.error, code: "invalid-settings", field: api.rejectSettings.field };
      api.rejectSettings = null;
      try {
        assertErrorBody("PATCH /api/pr-reviews/settings", 400, reject);
      } catch (error) {
        api.served.push(error.message);
      }
      return json(400, reject);
    }
    api.current = mergeSettings(api.current, body || {});
    return json(200, await serveSnapshot(api.current, token));
  }
  if (route === "POST /api/pr-reviews/runs") {
    const run = { ...cloneContract(RUN_EXAMPLES.launching), prKey: `${body?.repository}#${body?.number}` };
    return json(202, { run, reused: false });
  }
  if (route === "POST /api/pr-reviews/skip") return json(200, await serveSnapshot(api.current, token));
  if (route === "POST /api/pr-reviews/ignore") {
    api.ignoreBase ??= api.current;
    if (body?.ignored === true) api.ignored.set(body.key, new Date(Date.parse(CONTRACT_NOW) + api.calls.length * 1000).toISOString());
    else api.ignored.delete(body?.key);
    api.current = subsetSnapshot((card) => !api.ignored.has(card.key), api.ignoreBase);
    api.current.ignored = [...api.ignored].map(([key, ignoredAt]) => {
      const card = api.ignoreBase.cards.find((item) => item.key === key);
      return { key, repository: card.repository, number: card.number, title: card.title, ignoredAt };
    }).sort((a, b) => Date.parse(b.ignoredAt) - Date.parse(a.ignoredAt));
    return json(200, await serveSnapshot(api.current, token));
  }
  if (route === "GET /api/pr-reviews/cleanup-checkouts") return json(200, api.cleanupList);
  if (route === "POST /api/pr-reviews/cleanup-checkouts") return json(200, api.cleanupResult);
  const runMatch = /^\/api\/pr-reviews\/runs\/([^/]+)\/(send|restart|resume|restore|close|ack)$/u.exec(url.pathname);
  if (runMatch && method === "POST") {
    const runId = decodeURIComponent(runMatch[1]);
    const card = api.current.cards.find((candidate) => candidate.run?.id === runId);
    if (!card) return json(404, { error: "Review session not found", code: "not-found" });
    return json(runMatch[2] === "close" || runMatch[2] === "ack" ? 200 : 202, { run: card.run });
  }
  return json(404, { error: "Not found", code: "not-found" });
}

// --- the page ----------------------------------------------------------------------

const pageErrors = [];

async function newPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.emulateTimezone(CONTRACT_TIME_ZONE);
  await page.evaluateOnNewDocument((nowIso) => {
    // The contract's "now" (19:56 in Los Angeles): relative times and clocks then
    // read exactly as in the mockups. Only the wall clock shifts.
    const RealDate = Date;
    const shift = RealDate.parse(nowIso) - RealDate.now();
    function ShiftedDate(...args) {
      if (!new.target) return new RealDate(RealDate.now() + shift).toString();
      return args.length ? new RealDate(...args) : new RealDate(RealDate.now() + shift);
    }
    ShiftedDate.prototype = RealDate.prototype;
    Object.setPrototypeOf(ShiftedDate, RealDate);
    ShiftedDate.now = () => RealDate.now() + shift;
    window.Date = ShiftedDate;

    // The notification socket, so the probe can deliver a review delta through
    // the real transport → toast path.
    const NativeWebSocket = window.WebSocket;
    window.__probeNotifSockets = [];
    // A review session's terminal socket can be faked (__probeFakeTerminals lists
    // terminal ids): every connect answers ready + an empty replay + a transient
    // exit, the server's "attach failed" answer, and is counted per terminal.
    // __probeFakeTerminalHealthy: the attach works instead (live output, no exit).
    // __probeFakeTerminalBlocked (5.12): the session's daemon speaks protocol
    // v99, so ready carries hostBlocked and a live cursor query follows.
    // __probeTerminalSent: the frame types each fake socket was sent;
    // __probeTerminalRaw: the frames themselves, and
    // __probeTerminalDeliver[id](message) answers as the server would.
    window.__probeFakeTerminals = [];
    window.__probeFakeTerminalHealthy = false;
    window.__probeFakeTerminalBlocked = false;
    window.__probeTerminalConnects = {};
    window.__probeTerminalSent = {};
    window.__probeTerminalRaw = {};
    window.__probeTerminalDeliver = {};
    const fakeTerminalSocket = (url) => {
      const id = decodeURIComponent(/\/api\/terminals\/([^/?]+)\/socket/u.exec(url)?.[1] || "");
      if (!id || !window.__probeFakeTerminals.includes(id)) return null;
      window.__probeTerminalConnects[id] = (window.__probeTerminalConnects[id] || 0) + 1;
      const socket = new EventTarget();
      Object.assign(socket, { url, readyState: 0, bufferedAmount: 0, protocol: "", extensions: "", binaryType: "blob" });
      const deliver = (message) => {
        if (socket.readyState === 1) socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
      };
      socket.send = (raw) => {
        (window.__probeTerminalRaw[id] ||= []).push(String(raw));
        (window.__probeTerminalSent[id] ||= []).push(JSON.parse(raw).type);
      };
      window.__probeTerminalDeliver[id] = deliver;
      socket.close = (code = 1000) => {
        if (socket.readyState >= 2) return;
        socket.readyState = 3;
        setTimeout(() => socket.dispatchEvent(new CloseEvent("close", { code, wasClean: true })), 0);
      };
      setTimeout(() => {
        if (socket.readyState !== 0) return;
        socket.readyState = 1;
        socket.dispatchEvent(new Event("open"));
        if (window.__probeFakeTerminalBlocked) {
          deliver({
            type: "ready", control: true, viewers: 1, hostBlocked: { daemonVersion: 99, supported: [1, 1] },
            terminal: { cols: 80, rows: 24, alive: true, hostProtocol: 99 },
          });
          deliver({ type: "data", data: "\u001bcREVIEW-HISTORY\r\n", more: false });
          setTimeout(() => deliver({ type: "data", data: "\u001b[6n" }), 30);
          return;
        }
        deliver({ type: "ready", control: true, viewers: 1, terminal: { cols: 80, rows: 24, alive: true } });
        deliver({ type: "data", data: "\u001bc", more: false });
        if (window.__probeFakeTerminalHealthy) setTimeout(() => deliver({ type: "data", data: "$ " }), 30);
        else deliver({ type: "exit", transient: true });
      }, 30);
      return socket;
    };
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args) {
        const fake = fakeTerminalSocket(String(args[0]));
        if (fake) return fake;
        super(...args);
        if (String(args[0]).includes("/api/notifications/socket")) {
          window.__probeNotifSockets.push(this);
          this.addEventListener("message", (event) => {
            try {
              if (JSON.parse(event.data)?.type === "snapshot") window.__probeNotifSnapshot = true;
            } catch {
              /* not JSON */
            }
          });
        }
      }
    };
    window.__probeInjectNotification = (message) => {
      const socket = window.__probeNotifSockets.find((candidate) => candidate.readyState === 1);
      if (!socket) return false;
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
      return true;
    };

    // Which snapshot the Reviews client applied last.
    window.addEventListener("reviews:changed", (event) => {
      window.__probeReviewsToken = event.detail?.snapshot?.__probeToken ?? null;
    });
    // The toast's [Open] route. Registered before the app's own listener, so the
    // probe can record it and (when asked) accept it on the page's behalf.
    window.__probeReviewOpens = [];
    window.__probeSwallowReviewOpens = true;
    window.addEventListener("reviews:notification-open", (event) => {
      window.__probeReviewOpens.push(event.detail);
      if (window.__probeSwallowReviewOpens) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    });
  }, CONTRACT_NOW);
  page.on("pageerror", (error) => pageErrors.push(error.message));
  if (VERBOSE) page.on("console", (message) => process.stdout.write(`    [console.${message.type()}] ${message.text()}\n`));
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    routeRequest(request).catch((error) => {
      api.served.push(`interceptor: ${error.message}`);
      request.continue().catch(() => {});
    });
  });
  return page;
}

// Serve `snapshot` from now on and wait until the Reviews client has applied it
// (a 'reviews' notification delta is the real refetch trigger).
async function setVariant(page, snapshot) {
  api.current = snapshot;
  api.token += 1;
  const token = api.token;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("reviews:notification-delta")));
  await page.waitForFunction((want) => window.__probeReviewsToken === want, WAIT, token);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}

async function loadApp(page, snapshot = SNAPSHOT_EXAMPLE) {
  api.current = snapshot;
  api.token += 1;
  const token = api.token;
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForFunction((want) => window.__probeReviewsToken === want, { timeout: 15000 }, token);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}

async function shot(page, name, selectors, pad = 10) {
  if (!SHOTS) return;
  // A click leaves the pointer parked on its target; move it off so a :hover
  // style from an earlier step never shows up in a state screenshot.
  await page.mouse.move(2, 600);
  const rect = await page.evaluate((list) => {
    let box = null;
    for (const selector of list) {
      for (const el of document.querySelectorAll(selector)) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        box = box
          ? { left: Math.min(box.left, r.left), top: Math.min(box.top, r.top), right: Math.max(box.right, r.right), bottom: Math.max(box.bottom, r.bottom) }
          : { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      }
    }
    return box;
  }, selectors);
  if (!rect) return;
  const x = Math.max(0, rect.left - pad);
  const y = Math.max(0, rect.top - pad);
  await page.screenshot({
    path: path.join(SHOTS, `${name}.png`),
    clip: { x, y, width: rect.right + pad - x, height: rect.bottom + pad - y },
  });
}

function chipState(page) {
  return page.evaluate(() => {
    const widget = document.querySelector("#prReviewsWidget");
    const shown = (selector) => {
      const el = document.querySelector(selector);
      return Boolean(el && !el.hidden && el.getClientRects().length && getComputedStyle(el).display !== "none");
    };
    const preview = document.querySelector("#prReviewsPreview");
    return {
      hidden: widget.hidden,
      classes: ["has-notifs", "is-disconnected", "is-empty", "is-loading", "is-dnd"].filter((name) => widget.classList.contains(name)),
      toggle: shown("#prReviewsToggle"),
      glyph: shown("#reviewsServiceToggle"),
      bell: shown("#prReviewsDnd"),
      count: shown("#prReviewsCount") ? document.querySelector("#prReviewsCount").textContent : null,
      running: shown("#prReviewsRunning") ? document.querySelector("#prReviewsRunningCount").textContent : null,
      runningSpinner: Boolean(document.querySelector("#prReviewsRunning svg.reviews-spin")),
      failed: shown("#prReviewsFailed") ? document.querySelector("#prReviewsFailed").textContent : null,
      preview: shown("#prReviewsPreview") ? preview.textContent : null,
      previewTone: preview.dataset.tone || "",
      bellPressed: document.querySelector("#prReviewsDnd").getAttribute("aria-pressed"),
    };
  });
}

const CHIP_SHOT = ["#prReviewsWidget"];
const DROPDOWN_SHOT = ["#prReviewsWidget", "#prReviewsDropdown"];

async function openDropdown(page) {
  const open = await page.evaluate(() => !document.querySelector("#prReviewsDropdown").hidden);
  if (!open) await page.click("#prReviewsToggle");
  await page.waitForFunction(() => !document.querySelector("#prReviewsDropdown").hidden && document.querySelector(".reviews-dd-head"), WAIT);
}

function dropdownState(page) {
  return page.evaluate(() => {
    const dd = document.querySelector("#prReviewsDropdown");
    const text = (selector) => dd.querySelector(selector)?.textContent.replace(/\s+/gu, " ").trim() ?? null;
    return {
      open: !dd.hidden,
      focusInside: dd.contains(document.activeElement),
      status: text(".reviews-dd-status"),
      banner: dd.querySelector(".reviews-banner")
        ? [...dd.querySelector(".reviews-banner").children].map((el) => el.textContent.replace(/\s+/gu, " ").trim()).join(" ")
        : null,
      bannerKind: dd.querySelector(".reviews-banner")?.classList.contains("is-bad") ? "bad" : dd.querySelector(".reviews-banner") ? "warn" : null,
      notice: text(".reviews-dd-notice"),
      foot: text(".reviews-dd-foot"),
      skeleton: Boolean(dd.querySelector(".reviews-skeleton")),
      sections: [...dd.querySelectorAll(".reviews-sec")].map((el) => ({
        section: el.dataset.section,
        label: el.firstElementChild?.textContent.trim(),
        count: el.querySelector(".reviews-sec-n")?.textContent.trim(),
      })),
      cards: [...dd.querySelectorAll(".reviews-card")].map((el) => ({
        key: el.dataset.key,
        kind: el.querySelector(".reviews-tag")?.dataset.kind ?? null,
        compact: el.classList.contains("is-compact"),
        selected: el.classList.contains("is-selected"),
      })),
      stacks: [...dd.querySelectorAll(".reviews-stack")].map((el) => {
        const button = el.querySelector('[data-act="review-all"]');
        return {
          id: el.dataset.stack,
          label: el.querySelector(".reviews-stack-head > span")?.textContent.trim(),
          members: [...el.querySelectorAll(".reviews-card")].map((card) => card.dataset.key),
          reviewAll: button ? { text: button.textContent.trim(), title: button.title, disabled: button.disabled } : null,
        };
      }),
      selected: dd.querySelector(".reviews-card.is-selected")?.dataset.key ?? null,
      addOnsFor: dd.querySelector(".reviews-addons")?.closest(".reviews-card")?.dataset.key ?? null,
      addOnPicks: [...dd.querySelectorAll('.reviews-addon-chip[aria-pressed="true"]')].map((el) => el.dataset.id),
    };
  });
}

async function press(page, key, modifiers = []) {
  for (const modifier of modifiers) await page.keyboard.down(modifier);
  await page.keyboard.press(key);
  for (const modifier of modifiers.reverse()) await page.keyboard.up(modifier);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
}

// A real pointer click on a control the queue may re-render underneath us (a
// command's own response and the follow-up snapshot both repaint it): retry
// when the node was replaced between lookup and click.
async function clickStable(page, selector) {
  for (let attempt = 0; ; attempt += 1) {
    await page.waitForSelector(selector, { visible: true, ...WAIT });
    try {
      await page.click(selector);
      return;
    } catch (error) {
      if (attempt >= 8 || !/detached|not clickable|not an Element/iu.test(error.message)) throw error;
      await sleep(60);
    }
  }
}

async function waitForCalls(route, count) {
  for (let i = 0; i < 150 && callsTo(route).length < count; i += 1) await sleep(20);
  return callsTo(route).length >= count;
}

// --- scenarios ------------------------------------------------------------------------

async function chipScenarios(page) {
  await loadApp(page, VARIANTS.none);
  await step("chip: nothing to do", async () => {
    const chip = await chipState(page);
    eq("chip/nothing: glyph + bell only, dimmed (is-empty), no pills, no preview", chip, {
      ...chip, hidden: false, classes: ["is-empty"], toggle: false, glyph: true, bell: true,
      count: null, running: null, failed: null, preview: null,
    });
    await shot(page, "chip-nothing", CHIP_SHOT);
  });

  await setVariant(page, VARIANTS.needYouOnly);
  await step("chip: new request", async () => {
    const chip = await chipState(page);
    const snap = VARIANTS.needYouOnly;
    eq("chip/new request: need-you count + sapphire/yellow preview, no running/failed pills", {
      classes: chip.classes, count: chip.count, running: chip.running, failed: chip.failed, preview: chip.preview, tone: chip.previewTone,
    }, {
      classes: ["has-notifs"], count: String(snap.counts.needYou), running: null, failed: null, preview: snap.preview.text, tone: snap.preview.tone,
    });
    await shot(page, "chip-new", CHIP_SHOT);
  });

  await setVariant(page, VARIANTS.runningOnly);
  await step("chip: agents working", async () => {
    const chip = await chipState(page);
    eq("chip/agents working: spinner ghost pill only, no preview", {
      classes: chip.classes, count: chip.count, running: chip.running, spinner: chip.runningSpinner, failed: chip.failed, preview: chip.preview,
    }, {
      classes: ["has-notifs"], count: null, running: String(VARIANTS.runningOnly.counts.running), spinner: true, failed: null, preview: null,
    });
    await shot(page, "chip-running", CHIP_SHOT);
  });

  await setVariant(page, VARIANTS.main);
  await step("chip: mixed", async () => {
    const chip = await chipState(page);
    const { counts, preview } = SNAPSHOT_EXAMPLE;
    eq("chip/mixed: need-you · ⟳running · !failed pills + the red failed preview", {
      count: chip.count, running: chip.running, failed: chip.failed, preview: chip.preview, tone: chip.previewTone,
    }, {
      count: String(counts.needYou), running: String(counts.running), failed: `!${counts.failed}`, preview: preview.text, tone: "red",
    });
    await shot(page, "chip-mixed", CHIP_SHOT);
  });

  await step("chip: muted via the server's Reviews DND", async () => {
    const set = await fetch(`${base}/api/notifications/config`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ dnd: { sources: { reviews: true } } }),
    }).then((res) => res.json());
    check("dnd: the isolated server accepts the 'reviews' DND source", set?.dnd?.sources?.reviews === true, JSON.stringify(set?.dnd?.sources));
    await setVariant(page, VARIANTS.dnd);
    await page.waitForFunction(() => document.querySelector("#prReviewsWidget").classList.contains("is-dnd"), WAIT);
    const chip = await chipState(page);
    eq("chip/muted: counts stay, preview hidden, bell pressed", {
      count: chip.count, running: chip.running, failed: chip.failed, preview: chip.preview, bell: chip.bellPressed,
    }, {
      count: String(SNAPSHOT_EXAMPLE.counts.needYou), running: String(SNAPSHOT_EXAMPLE.counts.running),
      failed: `!${SNAPSHOT_EXAMPLE.counts.failed}`, preview: null, bell: "true",
    });
    await shot(page, "chip-muted", CHIP_SHOT);
  });

  await step("chip: the bell toggles Reviews DND through the server", async () => {
    await page.click("#prReviewsDnd");
    await page.waitForFunction(() => !document.querySelector("#prReviewsWidget").classList.contains("is-dnd") &&
      document.querySelector("#prReviewsDnd").getAttribute("aria-disabled") === "false", WAIT);
    const off = await fetch(`${base}/api/notifications/config`).then((res) => res.json());
    check("dnd: bell off → server reviews DND false, preview back", off?.dnd?.sources?.reviews !== true &&
      (await chipState(page)).preview === SNAPSHOT_EXAMPLE.preview.text);
    await page.click("#prReviewsDnd");
    await page.waitForFunction(() => document.querySelector("#prReviewsWidget").classList.contains("is-dnd") &&
      document.querySelector("#prReviewsDnd").getAttribute("aria-disabled") === "false", WAIT);
    const on = await fetch(`${base}/api/notifications/config`).then((res) => res.json());
    check("dnd: bell on → server reviews DND true, preview hidden, counts kept", on?.dnd?.sources?.reviews === true &&
      (await chipState(page)).preview === null && (await chipState(page)).count === String(SNAPSHOT_EXAMPLE.counts.needYou));
    await page.click("#prReviewsDnd");
    await page.waitForFunction(() => !document.querySelector("#prReviewsWidget").classList.contains("is-dnd") &&
      document.querySelector("#prReviewsDnd").getAttribute("aria-disabled") === "false", WAIT);
  });

  await setVariant(page, VARIANTS.stale);
  await step("chip: GitHub didn't answer", async () => {
    const chip = await chipState(page);
    eq("chip/stale: disconnected outline, counts and preview kept", {
      classes: chip.classes, count: chip.count, preview: chip.preview,
    }, {
      classes: ["has-notifs", "is-disconnected"], count: String(VARIANTS.stale.counts.needYou), preview: VARIANTS.stale.preview.text,
    });
    await shot(page, "chip-stale", CHIP_SHOT);
  });

  await setVariant(page, VARIANTS.rateLimited);
  await step("chip: GitHub rate limit", async () => {
    const chip = await chipState(page);
    const label = await page.$eval("#prReviewsToggle", (el) => el.getAttribute("aria-label"));
    eq("chip/rate limited: disconnected outline, preview kept, the label names the rate limit", {
      classes: chip.classes, preview: chip.preview, label: /· GitHub rate limit$/u.test(label),
    }, {
      classes: ["has-notifs", "is-disconnected"], preview: VARIANTS.rateLimited.preview.text, label: true,
    });
    const { updatedAt, stale, error } = VARIANTS.rateLimited;
    await setVariant(page, { ...VARIANTS.none, updatedAt, stale, error });
    eq("chip/rate limited: with no preview card the chip itself says so", (await chipState(page)).preview, "GitHub rate limit");
  });

  await setVariant(page, VARIANTS.ghAuth);
  await step("chip: gh signed out", async () => {
    const chip = await chipState(page);
    eq("chip/gh signed out: disconnected, red 'gh signed out' preview", {
      disconnected: chip.classes.includes("is-disconnected"), preview: chip.preview, tone: chip.previewTone,
    }, { disconnected: true, preview: "gh signed out", tone: "red" });
    await shot(page, "chip-ghauth", CHIP_SHOT);
  });

  await setVariant(page, VARIANTS.disabled);
  await step("chip: feature off", async () => {
    check("chip/disabled: enabled:false hides the whole chip", (await chipState(page)).hidden === true);
  });
}

async function dropdownScenarios(page) {
  await loadApp(page, SNAPSHOT_EXAMPLE);
  await openDropdown(page);
  const state = await dropdownState(page);

  await step("dropdown: structure", async () => {
    check("dropdown: opens on the count button with focus inside the queue", state.open && state.focusInside);
    // Approved PRs show only on the Reviews page, never in this queue.
    const queued = SNAPSHOT_EXAMPLE.cards.filter((card) => card.section !== "approved");
    const expectedSections = SECTION_ORDER.filter((section) => queued.some((card) => card.section === section))
      .map((section) => ({ section, label: SECTION_LABELS[section], count: String(SNAPSHOT_EXAMPLE.counts[section]) }));
    eq("dropdown: sections in contract order with their labels and counts", state.sections, expectedSections);
    eq("dropdown: status line", state.status, "2 failed · 10 need you · 4 running");
    const byKey = new Map(queued.map((card) => [card.key, card]));
    eq("dropdown: every card rendered exactly once", state.cards.map((card) => card.key).sort(), [...byKey.keys()].sort());
    const wrongTags = state.cards.filter((card) => card.kind !== byKey.get(card.key).tag.kind);
    check("dropdown: every card carries its contract tag kind", wrongTags.length === 0, JSON.stringify(wrongTags));
    const compactWrong = state.cards.filter((card) => card.compact !== ["doneToday", "closedUpstream"].includes(byKey.get(card.key).section));
    check("dropdown: done/closed cards render compact, the rest as 3-line cards", compactWrong.length === 0, JSON.stringify(compactWrong));
    const dom = state.stacks.find((stack) => stack.id === DEX_STACK.id);
    const ana = state.stacks.find((stack) => stack.id === ARI_STACK.id);
    eq("dropdown: the 3-PR chain stack groups its members, no [Review all]", dom && { label: dom.label, members: dom.members, reviewAll: dom.reviewAll },
      { label: DEX_STACK.label, members: DEX_STACK.keys, reviewAll: null });
    eq("dropdown: the all-NEW stack offers [Review all 2], capped by free concurrency", ana && { label: ana.label, members: ana.members, reviewAll: ana.reviewAll },
      { label: ARI_STACK.label, members: ARI_STACK.keys, reviewAll: { text: "Review all 2", title: "Starts 1 now (4 at once); the rest stay NEW", disabled: false } });
    check("dropdown: footer names the agent and the page", /Codex · ultra · full access · APP/u.test(state.foot || "") && /Sessions run on the Reviews page · o · Updated \d+s ago/u.test(state.foot || ""), state.foot);
    check("dropdown: no banner on a fresh snapshot", state.banner === null);
    await shot(page, "dropdown-main", DROPDOWN_SHOT);
  });

  await step("dropdown: another reviewer's approval reads whole; each PR names its repository", async () => {
    const lines = await page.evaluate((keys) => keys.map((key) => {
      const el = document.querySelector(`#prReviewsDropdown .reviews-card[data-key="${CSS.escape(key)}"]`);
      const l2 = el?.querySelector(".reviews-l2");
      const note = l2?.querySelector(".reviews-note");
      const box = (node) => node?.getBoundingClientRect();
      return {
        text: l2?.textContent.replace(/\s+/gu, " ").trim() ?? null,
        // The note's two parts are spaced by CSS (gap), not by text.
        note: note ? [...note.children].map((part) => part.textContent.trim()).join(" ") : null,
        noteFirst: Boolean(note && l2.firstElementChild === note),
        noteTitle: note?.title ?? null,
        nameWhole: note ? note.firstElementChild.scrollWidth <= note.firstElementChild.clientWidth + 1 : null,
        repo: el?.querySelector(".reviews-l1 .reviews-title > .reviews-repo")?.textContent.trim() ?? null,
        title: el?.querySelector(".reviews-l1 .reviews-title")?.textContent.replace(/\s+/gu, " ").trim() ?? null,
        tooltip: el?.querySelector(".reviews-l1 .reviews-title")?.title ?? null,
        noteWhole: note ? note.scrollWidth <= note.clientWidth + 1 && box(note).right <= box(l2).right + 0.5 : null,
      };
    }), [PEER_APPROVED.key, DIDNT_START.key]);
    eq("dropdown: 'APPROVED BY <reviewer>' leads its line, whole (mockup 03), with every approver in its tooltip",
      { note: lines[0].note, first: lines[0].noteFirst, whole: lines[0].noteWhole, nameWhole: lines[0].nameWhole, title: lines[0].noteTitle },
      { note: "APPROVED BY review-bot", first: true, whole: true, nameWhole: true, title: "Approved by review-bot[bot]" });
    // Both mapped repositories are acme's, so the queue drops the shared owner.
    // Only a PR outside the first mapping shows it; every ambiguous one has it in
    // its tooltip.
    const first = SNAPSHOT_EXAMPLE.settings.repositories[0].repository;
    const shortRepo = (card) => card.repository.slice(card.repository.indexOf("/") + 1);
    check("fixture: the card another reviewer approved is from the first mapping, #41 from the second",
      PEER_APPROVED.repository === first && DIDNT_START.repository !== first);
    eq("dropdown: with two repositories mapped, only a PR outside the first mapping names its repository after the number (#41 DIDN'T START is analytics)",
      lines.map((line) => [line.repo, line.title, line.tooltip]),
      [PEER_APPROVED, DIDNT_START].map((card) => card.repository === first
        ? [null, card.title, `${card.repository} · ${card.title}`]
        : [shortRepo(card), `${shortRepo(card)}${card.title}`, `${card.repository} · ${card.title}`]));
  });

  await step("dropdown: j/k move the selection in on-screen order", async () => {
    const order = (await dropdownState(page)).cards.map((card) => card.key);
    eq("keys: the first card is selected on open", (await dropdownState(page)).selected, order[0]);
    await press(page, "j");
    eq("keys: j selects the next card", (await dropdownState(page)).selected, order[1]);
    await press(page, "ArrowDown");
    eq("keys: ↓ selects the next card", (await dropdownState(page)).selected, order[2]);
    await press(page, "k");
    await press(page, "ArrowUp");
    eq("keys: k / ↑ move back", (await dropdownState(page)).selected, order[0]);
    const target = order.indexOf(KEY_ARI_BASE);
    for (let i = 0; i < target; i += 1) await press(page, "j");
    eq("keys: j walks into the stack's members", (await dropdownState(page)).selected, KEY_ARI_BASE);
  });

  await step("dropdown: ⇧⏎ add-ons, 1–9 toggles, Esc closes one layer", async () => {
    await press(page, "Enter", ["Shift"]);
    let dd = await dropdownState(page);
    eq("keys: ⇧⏎ opens the add-on chooser under the selected card", dd.addOnsFor, KEY_ARI_BASE);
    await press(page, "1");
    await press(page, "3");
    dd = await dropdownState(page);
    eq("keys: 1 and 3 toggle the first and third add-ons", dd.addOnPicks, [DEFAULT_PREFERENCES.addOns[0].id, DEFAULT_PREFERENCES.addOns[2].id]);
    await shot(page, "dropdown-addons", DROPDOWN_SHOT);
    await press(page, "Escape");
    dd = await dropdownState(page);
    check("keys: the first Esc closes only the chooser", dd.open && dd.addOnsFor === null);
    await press(page, "Enter", ["Shift"]);
    await press(page, "1");
    await press(page, "3");
    const before = callsTo("POST /api/pr-reviews/runs").length;
    await press(page, "Enter");
    check("keys: ⏎ launches with the picked add-ons", await waitForCalls("POST /api/pr-reviews/runs", before + 1));
    const launch = callsTo("POST /api/pr-reviews/runs").at(-1)?.body;
    const card = SNAPSHOT_EXAMPLE.cards.find((candidate) => candidate.key === KEY_ARI_BASE);
    eq("launch: body is {repository, number, clientRequestId, addOnIds}", launch && {
      repository: launch.repository, number: launch.number, addOnIds: launch.addOnIds, keys: Object.keys(launch).sort(),
    }, {
      repository: card.repository, number: card.number, addOnIds: [DEFAULT_PREFERENCES.addOns[0].id, DEFAULT_PREFERENCES.addOns[2].id],
      keys: ["addOnIds", "clientRequestId", "number", "repository"],
    });
    check("launch: clientRequestId matches the contract pattern", CLIENT_REQUEST_ID_PATTERN.test(launch?.clientRequestId || ""));
    await page.waitForFunction(() => document.querySelector("#prReviewsDropdown").hidden, WAIT);
    check("launch: a started review closes the queue and opens its session on the Reviews page",
      await page.evaluate(() => document.querySelector("#prReviewsDropdown").hidden && !document.querySelector("#reviewsView").hidden));
  });

  await loadApp(page, SNAPSHOT_EXAMPLE);
  await openDropdown(page);
  await step("dropdown: plain ⏎ starts a review without add-ons", async () => {
    const order = (await dropdownState(page)).cards.map((card) => card.key);
    for (let i = 0; i < order.indexOf(SECOND_NEW.key); i += 1) await press(page, "j");
    eq("keys: the next NEW card is selected", (await dropdownState(page)).selected, SECOND_NEW.key);
    const before = callsTo("POST /api/pr-reviews/runs").length;
    await press(page, "Enter");
    check("keys: ⏎ posts one launch", await waitForCalls("POST /api/pr-reviews/runs", before + 1));
    const launch = callsTo("POST /api/pr-reviews/runs").at(-1)?.body;
    eq("launch: no addOnIds without add-ons", launch && Object.keys(launch).sort(), ["clientRequestId", "number", "repository"]);
  });

  // 2026-10-13 ("when I do an add-on it doesn't get added"): every live start
  // reached the server with no add-ons. Each way a person finishes a pick must
  // carry it; every launch closes the queue, so each case loads afresh.
  const ADD_ON_IDS = DEFAULT_PREFERENCES.addOns.map((addOn) => addOn.id);
  const pickCard = `#prReviewsDropdown .reviews-card[data-key="${SECOND_NEW.key}"]`;
  const launchesWith = async (name, act, expected) => {
    await loadApp(page, SNAPSHOT_EXAMPLE);
    await openDropdown(page);
    const before = callsTo("POST /api/pr-reviews/runs").length;
    await act();
    const posted = await waitForCalls("POST /api/pr-reviews/runs", before + 1);
    eq(name, posted ? callsTo("POST /api/pr-reviews/runs").at(-1)?.body?.addOnIds ?? [] : "no launch", expected);
  };
  // A control's centre, read in the page in one go: the queue may re-render
  // under a held element handle (its own response, a poll).
  const centreOf = async (selector) => {
    await page.waitForSelector(selector, { visible: true, ...WAIT });
    return page.$eval(selector, (el) => {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
  };
  const selectPickCard = async () => {
    const order = (await dropdownState(page)).cards.map((card) => card.key);
    for (let i = 0; i < order.indexOf(SECOND_NEW.key); i += 1) await press(page, "j");
  };
  await step("dropdown: add-on picks survive how a person finishes them", async () => {
    await launchesWith("picks: Shift still held from ⇧⏎ (⇧1, ⇧3, release, ⏎) launches with both", async () => {
      await selectPickCard();
      await page.keyboard.down("Shift");
      await page.keyboard.press("Enter");
      // Digit1/Digit3 under Shift send the real "!"/"#" keys (a bare "1" would not).
      await page.keyboard.press("Digit1");
      await page.keyboard.press("Digit3");
      await page.keyboard.up("Shift");
      await press(page, "Enter");
    }, [ADD_ON_IDS[0], ADD_ON_IDS[2]]);
    await launchesWith("picks: chips, then the card's own [Review] (not the chooser's) launches with them", async () => {
      await clickStable(page, `${pickCard} [data-act="addons"]`);
      await clickStable(page, `${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[0]}"]`);
      await clickStable(page, `${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[2]}"]`);
      await clickStable(page, `${pickCard} [data-act="primary"]`);
    }, [ADD_ON_IDS[0], ADD_ON_IDS[2]]);
    await launchesWith("picks: caret click, 1, ⏎ (focus on the caret) launches instead of closing the chooser", async () => {
      await clickStable(page, `${pickCard} [data-act="addons"]`);
      await press(page, "1");
      await press(page, "Enter");
    }, [ADD_ON_IDS[0]]);
    await launchesWith("picks: chip clicks, then ⏎ (focus on a chip) launches instead of unticking it", async () => {
      await clickStable(page, `${pickCard} [data-act="addons"]`);
      await clickStable(page, `${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[1]}"]`);
      await clickStable(page, `${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[2]}"]`);
      await press(page, "Enter");
    }, [ADD_ON_IDS[1], ADD_ON_IDS[2]]);
    await launchesWith("picks: a quick press on the next chip that counts as a double click still ticks it", async () => {
      await clickStable(page, `${pickCard} [data-act="addons"]`);
      await clickStable(page, `${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[0]}"]`);
      const next = await centreOf(`${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[1]}"]`);
      await page.mouse.move(next.x, next.y);
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
      await clickStable(page, `${pickCard} [data-act="launch"]`);
    }, [ADD_ON_IDS[0], ADD_ON_IDS[1]]);
    await launchesWith("picks: a double click on one chip leaves it ticked (its second press is dropped)", async () => {
      await clickStable(page, `${pickCard} [data-act="addons"]`);
      const chip = await centreOf(`${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[2]}"]`);
      await page.mouse.move(chip.x, chip.y);
      await page.mouse.down({ clickCount: 1 });
      await page.mouse.up({ clickCount: 1 });
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
      await clickStable(page, `${pickCard} [data-act="launch"]`);
    }, [ADD_ON_IDS[2]]);
    await launchesWith("picks: a snapshot landing mid-press does not swallow the chip's click", async () => {
      await clickStable(page, `${pickCard} [data-act="addons"]`);
      const chip = await centreOf(`${pickCard} [data-act="addon"][data-id="${ADD_ON_IDS[2]}"]`);
      await page.mouse.move(chip.x, chip.y);
      await page.mouse.down();
      await setVariant(page, { ...SNAPSHOT_EXAMPLE, updatedAt: new Date().toISOString() });
      await page.mouse.up();
      await clickStable(page, `${pickCard} [data-act="launch"]`);
    }, [ADD_ON_IDS[2]]);
  });

  await loadApp(page, SNAPSHOT_EXAMPLE);
  await openDropdown(page);
  await step("dropdown: Re-review sends into a live Codex session", async () => {
    const sends = callsTo(`POST /api/pr-reviews/runs/${RE_REQUESTED_LIVE.run.id}/send`).length;
    const launches = callsTo("POST /api/pr-reviews/runs").length;
    await clickStable(page, `#prReviewsDropdown .reviews-card[data-key="${RE_REQUESTED_LIVE.key}"] [data-act="primary"]`);
    check("re-review: [Re-review] on a live session posts a reReview send", await waitForCalls(`POST /api/pr-reviews/runs/${RE_REQUESTED_LIVE.run.id}/send`, sends + 1));
    const send = callsTo(`POST /api/pr-reviews/runs/${RE_REQUESTED_LIVE.run.id}/send`).at(-1)?.body;
    check("re-review: …kind reReview, and no fresh launch", send?.kind === "reReview" && callsTo("POST /api/pr-reviews/runs").length === launches, JSON.stringify(send));
  });

  await loadApp(page, RE_REQUESTED_EXITED_SNAPSHOT);
  await openDropdown(page);
  await step("dropdown: Re-review on a session Codex has left starts a fresh one", async () => {
    const sends = callsTo(`POST /api/pr-reviews/runs/${RE_REQUESTED_LIVE.run.id}/send`).length;
    const launches = callsTo("POST /api/pr-reviews/runs").length;
    await clickStable(page, `#prReviewsDropdown .reviews-card[data-key="${RE_REQUESTED_LIVE.key}"] [data-act="primary"]`);
    check("re-review/exited: [Re-review] posts a launch for that PR", await waitForCalls("POST /api/pr-reviews/runs", launches + 1));
    const launch = callsTo("POST /api/pr-reviews/runs").at(-1)?.body;
    check("re-review/exited: …for that PR, never a send into the bare shell",
      launch?.number === RE_REQUESTED_LIVE.number && callsTo(`POST /api/pr-reviews/runs/${RE_REQUESTED_LIVE.run.id}/send`).length === sends, JSON.stringify(launch));
  });

  await loadApp(page, RESTORABLE_SNAPSHOT);
  await openDropdown(page);
  await step("dropdown: a hibernated session's card restores it", async () => {
    const cardSelector = `#prReviewsDropdown .reviews-card[data-key="${RESTORABLE.key}"]`;
    const shown = await page.$eval(cardSelector, (el) => ({
      button: el.querySelector('.reviews-l1 [data-act="primary"]')?.textContent.trim() ?? null,
      note: el.querySelector(".reviews-card-time")?.textContent.trim() ?? "",
    })).catch(() => null);
    check("restore: the compact closed card shows its note and [Restore]", shown?.button === "Restore" && /session closed$/u.test(shown.note), JSON.stringify(shown));
    const plain = SNAPSHOT_EXAMPLE.cards.find((card) => card.section === "closedUpstream" && card.primary === "link");
    check("restore: a closed card without a session has no button",
      await page.$eval(`#prReviewsDropdown .reviews-card[data-key="${plain.key}"]`, (el) => !el.querySelector(".reviews-l1 [data-act]")).catch(() => false));
    await clickStable(page, `${cardSelector} .reviews-l1 [data-act="primary"]`);
    check("restore: [Restore] posts restore for that run", await waitForCalls(`POST /api/pr-reviews/runs/${RESTORABLE.run.id}/restore`, 1));
    const body = callsTo(`POST /api/pr-reviews/runs/${RESTORABLE.run.id}/restore`)[0]?.body;
    check("restore: …with a clientRequestId", CLIENT_REQUEST_ID_PATTERN.test(body?.clientRequestId || ""), JSON.stringify(body));
  });

  await loadApp(page, SNAPSHOT_EXAMPLE);
  await openDropdown(page);
  await step("dropdown: failure cards", async () => {
    const failed = await page.evaluate((keys) => keys.map((key) => {
      const el = document.querySelector(`#prReviewsDropdown .reviews-card[data-key="${CSS.escape(key)}"]`);
      return {
        bad: el?.classList.contains("is-bad") ?? false,
        actions: [...(el?.querySelectorAll(".reviews-acts [data-act]") || [])].map((button) => button.textContent.trim()),
        detail: el?.querySelector(".reviews-l2")?.textContent.replace(/\s+/gu, " ").trim() ?? "",
      };
    }), [DISAGREES.key, DIDNT_START.key]);
    eq("dropdown: GITHUB DISAGREES card → [Dismiss it on GitHub] [Got it]", { bad: failed[0].bad, actions: failed[0].actions }, { bad: true, actions: ["Dismiss it on GitHub", "Got it"] });
    check("dropdown: GITHUB DISAGREES detail names GitHub's state and your choice", /GitHub shows CHANGES_REQUESTED at \S+ · you chose /u.test(failed[0].detail), failed[0].detail);
    eq("dropdown: DIDN'T START card → [Retry] [Open session]", { bad: failed[1].bad, actions: failed[1].actions }, { bad: true, actions: ["Retry", "Open session"] });
    await clickStable(page, `#prReviewsDropdown .reviews-card[data-key="${DISAGREES.key}"] [data-act="ack"]`);
    check("dropdown: [Got it] posts a local ack for that run (no GitHub write)", await waitForCalls(`POST /api/pr-reviews/runs/${DISAGREES.run.id}/ack`, 1));
    const ack = callsTo(`POST /api/pr-reviews/runs/${DISAGREES.run.id}/ack`)[0]?.body;
    check("dropdown: the ack carries a clientRequestId", CLIENT_REQUEST_ID_PATTERN.test(ack?.clientRequestId || ""), JSON.stringify(ack));
    await sleep(150);
    check("dropdown: a pointer click that re-renders the queue keeps it open (no detached-target close)", (await dropdownState(page)).open);
    await clickStable(page, `#prReviewsDropdown .reviews-card[data-key="${EXITED.key}"] [data-act="resume"]`);
    check("dropdown: CODEX EXITED [Resume] posts resume for that run", await waitForCalls(`POST /api/pr-reviews/runs/${EXITED.run.id}/resume`, 1));
  });

  await step("dropdown: Shift+R, [Review all], skip, Esc", async () => {
    const refreshes = callsTo("POST /api/pr-reviews/refresh").length;
    await press(page, "R", ["Shift"]);
    check("keys: Shift+R forces a GitHub refresh", await waitForCalls("POST /api/pr-reviews/refresh", refreshes + 1));

    const launches = callsTo("POST /api/pr-reviews/runs").length;
    await clickStable(page, `#prReviewsDropdown [data-act="review-all"][data-stack="${ARI_STACK.id}"]`);
    await page.waitForFunction(() => /Started/u.test(document.querySelector(".reviews-dd-notice")?.textContent || ""), WAIT);
    await sleep(300);
    const started = callsTo("POST /api/pr-reviews/runs").slice(launches).map((call) => call.body.number);
    eq("review all: concurrency 3/4 starts exactly the base PR", started, [SNAPSHOT_EXAMPLE.cards.find((card) => card.key === KEY_ARI_BASE).number]);
    eq("review all: says how many stay NEW", (await dropdownState(page)).notice, "Started 1 review · 1 stays NEW (4 at once)");
    check("review all: the queue stays open", (await dropdownState(page)).open);

    await clickStable(page, `#prReviewsDropdown .reviews-card[data-key="${SKIPPABLE.key}"] [data-act="skip"]`);
    check("skip: ✕ on a waiting-on-author card posts /skip", await waitForCalls("POST /api/pr-reviews/skip", 1));
    const skip = callsTo("POST /api/pr-reviews/skip")[0]?.body;
    eq("skip: body is {key, clientRequestId}", skip && { key: skip.key, keys: Object.keys(skip).sort() }, { key: SKIPPABLE.key, keys: ["clientRequestId", "key"] });

    await page.focus("#prReviewsDropdown");
    await press(page, "Escape");
    check("keys: Esc closes the queue", !(await dropdownState(page)).open);
  });

  await loadApp(page, SNAPSHOT_EXAMPLE);
  await openDropdown(page);
  await step("dropdown: ✕ ignores a request, [Undo] / x / u", async () => {
    const cardSelector = (key) => `#prReviewsDropdown .reviews-card[data-key="${key}"]`;
    const gone = (key) => page.waitForFunction((selector) => !document.querySelector(selector), WAIT, cardSelector(key));
    const back = (key) => page.waitForSelector(cardSelector(key), WAIT);
    const ignoreCalls = () => callsTo("POST /api/pr-reviews/ignore");
    check("ignore: a NEW card has an ✕ ignore button", Boolean(await page.$(`${cardSelector(SECOND_NEW.key)} [data-act="ignore"]`)));
    check("ignore: a running card has none", Boolean(await page.$(cardSelector(RUNNING.key))) && !(await page.$(`${cardSelector(RUNNING.key)} [data-act="ignore"]`)));
    await clickStable(page, `${cardSelector(SECOND_NEW.key)} [data-act="ignore"]`);
    check("ignore: ✕ posts /ignore", await waitForCalls("POST /api/pr-reviews/ignore", 1));
    let body = ignoreCalls()[0]?.body;
    eq("ignore: body is {key, ignored:true, clientRequestId}", body && { key: body.key, ignored: body.ignored, keys: Object.keys(body).sort() },
      { key: SECOND_NEW.key, ignored: true, keys: ["clientRequestId", "ignored", "key"] });
    check("ignore: clientRequestId matches the contract pattern", CLIENT_REQUEST_ID_PATTERN.test(body?.clientRequestId || ""));
    await gone(SECOND_NEW.key);
    let state = await dropdownState(page);
    eq("ignore: the queue names the ignored PR and offers Undo", state.notice, `Ignored #${SECOND_NEW.number} · Undo u`);
    check("ignore: the queue stays open", state.open);
    eq("ignore: the queue counts what it ignored", await page.$eval('#prReviewsDropdown [data-act="ignored-toggle"]', (el) => el.textContent.trim()), "1 ignored");
    await clickStable(page, '#prReviewsDropdown [data-act="unignore"]');
    check("ignore: [Undo] posts again", await waitForCalls("POST /api/pr-reviews/ignore", 2));
    body = ignoreCalls()[1]?.body;
    eq("ignore: [Undo] is ignored:false for the same key", body && { key: body.key, ignored: body.ignored }, { key: SECOND_NEW.key, ignored: false });
    await back(SECOND_NEW.key);
    state = await dropdownState(page);
    check("ignore: after Undo the card is back, selected, and the notice gone", state.selected === SECOND_NEW.key && state.notice === null, JSON.stringify([state.selected, state.notice]));
    const order = state.cards.map((card) => card.key);
    const neighbour = order[order.indexOf(SECOND_NEW.key) + 1];
    await page.focus("#prReviewsDropdown");
    await press(page, "x");
    check("keys: x ignores the selected request", await waitForCalls("POST /api/pr-reviews/ignore", 3) &&
      ignoreCalls()[2]?.body.key === SECOND_NEW.key && ignoreCalls()[2]?.body.ignored === true);
    await gone(SECOND_NEW.key);
    eq("keys: the selection moves to the next card, not the top", (await dropdownState(page)).selected, neighbour);
    await press(page, "u");
    check("keys: u undoes it", await waitForCalls("POST /api/pr-reviews/ignore", 4) && ignoreCalls()[3]?.body.ignored === false);
    await back(SECOND_NEW.key);
    check("ignore: nothing ignored → no ignored list", !(await page.$('#prReviewsDropdown [data-act="ignored-toggle"]')));

    // A double click's second press lands wherever the queue re-rendered: never a second ignore.
    const box = await (await page.$(`${cardSelector(SECOND_NEW.key)} [data-act="ignore"]`)).boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.click(x, y);
    check("ignore: the first click posts", await waitForCalls("POST /api/pr-reviews/ignore", 5));
    await gone(SECOND_NEW.key);
    // The second press of that double click, on the ✕ that is now under it (cards shift up).
    const next = await (await page.$('#prReviewsDropdown .reviews-card [data-act="ignore"]')).boundingBox();
    await page.mouse.move(next.x + next.width / 2, next.y + next.height / 2);
    const under = await page.evaluate((px, py) => document.elementFromPoint(px, py)?.closest("[data-act]")?.dataset.act ?? null, next.x + next.width / 2, next.y + next.height / 2);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    await sleep(200);
    check("ignore: a double click's second press on the next card's ✕ ignores nothing more", under === "ignore" && ignoreCalls().length === 5, `under the pointer: ${under}`);
    // Every ignored request has a way back once the queue's [Undo] is gone.
    await press(page, "Escape");
    await openDropdown(page);
    check("ignore: [Undo] does not outlive the queue", (await dropdownState(page)).notice === null);
    await clickStable(page, '#prReviewsDropdown [data-act="ignored-toggle"]');
    await clickStable(page, `#prReviewsDropdown .reviews-ignored-row [data-act="unignore"][data-key="${SECOND_NEW.key}"]`);
    check("ignore: [Unignore] in the ignored list posts ignored:false", await waitForCalls("POST /api/pr-reviews/ignore", 6) &&
      ignoreCalls()[5]?.body.key === SECOND_NEW.key && ignoreCalls()[5]?.body.ignored === false);
    await back(SECOND_NEW.key);
    check("ignore: the request is back and the list gone", !(await page.$('#prReviewsDropdown [data-act="ignored-toggle"]')));

    // In the add-on chooser `x` does nothing (it never ignores the PR being launched).
    await page.click(`${cardSelector(SECOND_NEW.key)} .reviews-title`);
    await page.focus("#prReviewsDropdown");
    await press(page, "Enter", ["Shift"]);
    eq("keys: ⇧⏎ opened the add-on chooser", (await dropdownState(page)).addOnsFor, SECOND_NEW.key);
    await press(page, "x");
    await sleep(150);
    check("keys: x in the add-on chooser ignores nothing", ignoreCalls().length === 6 && Boolean(await page.$(cardSelector(SECOND_NEW.key))));
    await press(page, "Escape");
    await page.click(`${cardSelector(SKIPPABLE.key)} .reviews-title`);
    eq("keys: a click on a card body selects it", (await dropdownState(page)).selected, SKIPPABLE.key);
    await page.focus("#prReviewsDropdown");
    const skips = callsTo("POST /api/pr-reviews/skip").length;
    await press(page, "x");
    check("keys: x on a settled card skips it", await waitForCalls("POST /api/pr-reviews/skip", skips + 1) && callsTo("POST /api/pr-reviews/skip").at(-1)?.body.key === SKIPPABLE.key);
    // With no [Undo] showing, `u` is not the queue's (the global `u` goes on).
    await press(page, "u");
    await sleep(150);
    check("keys: u with nothing to undo posts nothing", ignoreCalls().length === 6);

    // Keys the queue takes whole (default prevented): passed on, they would reach
    // the shell (an edit-mode terminal's self-heal, the global `u`).
    await page.evaluate(() => {
      window.__probeKeys = [];
      window.addEventListener("keydown", (event) => window.__probeKeys.push({ key: event.key, repeat: event.repeat, prevented: event.defaultPrevented }));
    });
    const lastKey = () => page.evaluate(() => window.__probeKeys.at(-1) ?? null);
    const queueHasFocus = () => page.evaluate(() => document.getElementById("prReviewsDropdown").contains(document.activeElement));
    await page.click(`${cardSelector(RUNNING.key)} .reviews-title`);
    await page.focus("#prReviewsDropdown");
    await press(page, "x");
    let key = await lastKey();
    check("keys: x on a card with no ✕ is still the queue's (never passed on)",
      key?.key === "x" && key.prevented && ignoreCalls().length === 6 && await queueHasFocus(), JSON.stringify(key));
    // A held ⏎ on a ✕: the press ignores it, the repeat (now on the queue) starts nothing.
    const launches = callsTo("POST /api/pr-reviews/runs").length;
    await page.focus(`${cardSelector(SECOND_NEW.key)} [data-act="ignore"]`);
    await page.keyboard.down("Enter");
    check("keys: ⏎ on a focused ✕ ignores the request", await waitForCalls("POST /api/pr-reviews/ignore", 7) && ignoreCalls()[6]?.body.key === SECOND_NEW.key);
    await gone(SECOND_NEW.key);
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await sleep(150);
    key = await lastKey();
    check("keys: that held ⏎'s repeat starts no review of the next card",
      key?.key === "Enter" && key.repeat && key.prevented && callsTo("POST /api/pr-reviews/runs").length === launches && (await dropdownState(page)).open, JSON.stringify(key));
    // A held `u`: the press undoes, the repeats stay the queue's (never the global `u`).
    await page.keyboard.down("u");
    check("keys: u undoes the ignore", await waitForCalls("POST /api/pr-reviews/ignore", 8) && ignoreCalls()[7]?.body.ignored === false);
    await page.keyboard.down("u");
    await page.keyboard.up("u");
    key = await lastKey();
    check("keys: a held u's repeat stays the queue's", key?.key === "u" && key.repeat && key.prevented, JSON.stringify(key));
    await back(SECOND_NEW.key);
    // A re-render keeps focus on the ignored row's [Unignore], not the [Undo] for the same PR.
    await page.focus("#prReviewsDropdown");
    await press(page, "x");
    check("keys: x ignores the request again", await waitForCalls("POST /api/pr-reviews/ignore", 9));
    await gone(SECOND_NEW.key);
    if (await page.$eval('#prReviewsDropdown [data-act="ignored-toggle"]', (el) => el.getAttribute("aria-expanded") !== "true")) {
      await clickStable(page, '#prReviewsDropdown [data-act="ignored-toggle"]');
    }
    const row = `#prReviewsDropdown .reviews-ignored-row [data-act="unignore"][data-key="${SECOND_NEW.key}"]`;
    await page.focus(row);
    const refreshes = callsTo("POST /api/pr-reviews/refresh").length;
    await press(page, "R", ["Shift"]);
    await waitForCalls("POST /api/pr-reviews/refresh", refreshes + 1);
    await sleep(150);
    check("ignore: a re-render keeps focus on the row's [Unignore] (not the [Undo])",
      await page.evaluate(() => Boolean(document.activeElement?.closest(".reviews-ignored-row"))), await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120)));
    // A double click's second press is dropped whatever it lands on.
    await page.$eval(row, (el) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 })));
    await sleep(150);
    check("ignore: a double click's second press on [Unignore] does nothing", ignoreCalls().length === 9);
    await page.$eval(`#prReviewsDropdown .reviews-card[data-key="${KEY_ARI_BASE}"] [data-act="primary"]`, (el) => el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 })));
    await sleep(150);
    check("ignore: …nor on a card's Review button", callsTo("POST /api/pr-reviews/runs").length === launches && (await dropdownState(page)).open);
    await clickStable(page, row);
    check("ignore: a single click on [Unignore] still works", await waitForCalls("POST /api/pr-reviews/ignore", 10) && ignoreCalls()[9]?.body.ignored === false);
    await back(SECOND_NEW.key);
    api.ignored = new Map();
    api.ignoreBase = null;
  });
  await loadApp(page, SNAPSHOT_EXAMPLE);

  await step("dropdown: degraded and quiet states", async () => {
    await setVariant(page, SNAPSHOT_EXAMPLE);
    await openDropdown(page);
    {
      // APPROVED is the Reviews page's alone: the queue shows no approved card,
      // no APPROVED heading, and doesn't count them in its status line.
      const approvedKeys = SNAPSHOT_EXAMPLE.cards.filter((item) => item.section === "approved").map((item) => item.key);
      const queue = await page.evaluate(() => ({
        sections: [...document.querySelectorAll("#prReviewsDropdown .reviews-sec")].map((el) => el.dataset.section),
        keys: [...document.querySelectorAll("#prReviewsDropdown .reviews-card")].map((el) => el.dataset.key),
        status: document.querySelector("#prReviewsDropdown .reviews-dd-status")?.textContent || "",
      }));
      check("approved: the queue hides approved PRs (heading, cards, status count)",
        approvedKeys.length > 0 && !queue.sections.includes("approved") && approvedKeys.every((key) => !queue.keys.includes(key)) && !/approved/u.test(queue.status),
        JSON.stringify(queue));
    }
    {
      // A run a review posted outside the buttons settled names that review on
      // line 2, not an older turn's verdict left in its history.
      const posted = structuredClone(SNAPSHOT_EXAMPLE);
      const card = posted.cards.find((item) => item.number === 12770);
      card.myReview = { ...card.myReview, state: "COMMENTED" };
      card.tag = { ...card.tag, kind: "commented", label: "COMMENTED ✓", tone: "quiet" };
      card.run = {
        ...card.run, state: "posted", verdict: null, headerText: "you posted COMMENTED 19:54 on 19b4f6e · close when done",
        history: [{ kind: "approve", label: "Approve", sentAt: card.run.startedAt, headSha: card.run.reviewedSha, result: "matched" }],
      };
      await setVariant(page, posted);
      const line = await page.$eval(`#prReviewsDropdown .reviews-card[data-key="${card.key}"] .reviews-l2`, (el) => el.textContent.replace(/\s+/gu, " ").trim()).catch(() => null);
      check("posted: line 2 names the review that settled it, not the older verdict in history",
        /you commented/u.test(line || "") && !/you approved/u.test(line || ""), line);
      await setVariant(page, SNAPSHOT_EXAMPLE);
    }
    {
      // A stack never carries an approved member under WAITING ON AUTHOR (and
      // the queue hides approved PRs altogether).
      const mixed = structuredClone(SNAPSHOT_EXAMPLE);
      const waiting = mixed.cards.find((item) => item.number === 12770);
      const approvedCard = mixed.cards.find((item) => item.number === 12768);
      check("fixture: #12770 waits on the author and #12768 is approved, neither stacked",
        waiting.section === "waitingOnAuthor" && approvedCard.section === "approved" && waiting.stackId === null && approvedCard.stackId === null);
      const id = `stack:${waiting.repository}:${waiting.headRef}`;
      approvedCard.baseRef = waiting.headRef;
      Object.assign(waiting, { stackId: id, stackIndex: 0, stackSize: 2 });
      Object.assign(approvedCard, { stackId: id, stackIndex: 1, stackSize: 2 });
      mixed.stacks.push({
        id, repository: waiting.repository, label: `${waiting.author.login.toUpperCase()} · STACK OF 2`, linear: null,
        section: "waitingOnAuthor", keys: [waiting.key, approvedCard.key], reviewAllKeys: [], reviewAllEligible: false,
      });
      await setVariant(page, mixed);
      const placed = await page.evaluate(() => {
        let section = null;
        const out = {};
        for (const el of document.querySelectorAll("#prReviewsDropdown .reviews-sec, #prReviewsDropdown .reviews-card")) {
          if (el.classList.contains("reviews-sec")) section = el.dataset.section;
          else out[el.dataset.key] = { section, stacked: Boolean(el.closest(".reviews-stack")) };
        }
        return out;
      });
      eq("stack: a waiting/approved stack shows only its waiting member in the queue", { waiting: placed[waiting.key], approved: placed[approvedCard.key] ?? null },
        { waiting: { section: "waitingOnAuthor", stacked: true }, approved: null });
      const keys = await page.evaluate(() => [...document.querySelectorAll("#prReviewsDropdown .reviews-card")].map((el) => el.dataset.key));
      check("stack: no card renders twice", keys.length === new Set(keys).size, JSON.stringify(keys));
      await setVariant(page, SNAPSHOT_EXAMPLE);
    }
    await setVariant(page, VARIANTS.stale);
    let dd = await dropdownState(page);
    eq("stale: yellow banner with the last good data's clock", { kind: dd.bannerKind, banner: dd.banner }, { kind: "warn", banner: "! GitHub didn't answer · showing 09:41 data Retry" });
    await shot(page, "dropdown-stale", DROPDOWN_SHOT);
    const refreshes = callsTo("POST /api/pr-reviews/refresh").length;
    await clickStable(page, '#prReviewsDropdown .reviews-banner [data-act="refresh"]');
    check("stale: [Retry] forces a refresh", await waitForCalls("POST /api/pr-reviews/refresh", refreshes + 1));

    await setVariant(page, VARIANTS.rateLimited);
    dd = await dropdownState(page);
    eq("rate limited: the banner names GitHub's reset and offers no Retry", { kind: dd.bannerKind, banner: dd.banner },
      { kind: "warn", banner: "! GitHub rate limit · resets 20:06 · showing 19:41 data" });
    await shot(page, "dropdown-rate-limited", DROPDOWN_SHOT);
    await setVariant(page, { ...VARIANTS.rateLimited, error: { ...VARIANTS.rateLimited.error, resetAt: "2026-10-02T02:50:00.000Z" } });
    dd = await dropdownState(page);
    eq("rate limited: past the reset the Retry comes back", dd.banner, "! GitHub rate limit reached · showing 19:41 data Retry");

    await setVariant(page, VARIANTS.ghAuth);
    dd = await dropdownState(page);
    eq("gh signed out: red banner, queue kept", { kind: dd.bannerKind, banner: dd.banner, cards: dd.cards.length },
      { kind: "bad", banner: "! gh is signed out — run gh auth login", cards: VARIANTS.ghAuth.cards.length });
    await shot(page, "dropdown-ghauth", DROPDOWN_SHOT);

    await setVariant(page, VARIANTS.empty);
    dd = await dropdownState(page);
    check("quiet: 'Nothing needs you · 1 waiting on author · Updated …'", /^Nothing needs you · 1 waiting on author · Updated \d+s ago$/u.test(dd.status || ""), dd.status);
    eq("quiet: only the quiet sections render", dd.sections.map((section) => section.section), ["waitingOnAuthor", "doneToday", "closedUpstream"]);
    await shot(page, "dropdown-empty", DROPDOWN_SHOT);

    await setVariant(page, VARIANTS.loading);
    dd = await dropdownState(page);
    check("loading: skeleton, no sections", dd.skeleton && dd.sections.length === 0);
    await shot(page, "dropdown-loading", DROPDOWN_SHOT);

    await setVariant(page, VARIANTS.disabled);
    check("disabled: the queue closes with the chip", !(await dropdownState(page)).open && (await chipState(page)).hidden);
  });
}

// A settled card with a live session names its author on line 3 without the
// org's managed-user suffix (/api/config githubLoginSuffix, from
// SCRIPTORIUM_GITHUB_LOGIN_SUFFIX): unset (probe-lib pins it to "") the login
// shows whole; set (served through the config patch) it is stripped.
async function loginSuffixScenarios(page) {
  const snap = cloneContract(SNAPSHOT_EXAMPLE);
  const card = snap.cards.find((item) => item.number === 12770);
  card.author = { ...card.author, login: "ari-acme" };
  const line3 = () => page.$eval(`#prReviewsDropdown .reviews-card[data-key="${card.key}"] .reviews-l3`,
    (el) => el.textContent.replace(/\s+/gu, " ").trim()).catch(() => null);
  await step("author: the GitHub login suffix", async () => {
    check("fixture: #12770 waits on the author with a live session", card.section === "waitingOnAuthor" && card.run?.live === true);
    await loadApp(page, snap);
    await openDropdown(page);
    const config = await page.evaluate(() => fetch("/api/config").then((res) => res.json()));
    check("author: the isolated server serves no suffix", config.githubLoginSuffix === "", JSON.stringify(config.githubLoginSuffix));
    let line = await line3();
    check("author: no suffix configured → the login shows whole", /comes back here when ari-acme re-requests/u.test(line || ""), line);
    api.configPatch = { githubLoginSuffix: "-acme" };
    try {
      await loadApp(page, snap);
      await openDropdown(page);
      line = await line3();
      check("author: a configured suffix is stripped", /comes back here when ari re-requests/u.test(line || ""), line);
    } finally {
      api.configPatch = null;
    }
  });
}

// No repository mapped (a fresh install: there is no built-in mapping since
// phase 1 increment 1.6): a bare "#41" could be any repository, so every PR
// names its owner/name, in full, after the number and in its tooltip.
async function unmappedScenarios(page) {
  const snap = cloneContract(SNAPSHOT_EXAMPLE);
  snap.settings.repositories = [];
  await step("dropdown: no repository mapped", async () => {
    await loadApp(page, snap);
    await openDropdown(page);
    const lines = await page.evaluate((keys) => keys.map((key) => {
      const title = document.querySelector(`#prReviewsDropdown .reviews-card[data-key="${CSS.escape(key)}"] .reviews-l1 .reviews-title`);
      return [title?.querySelector(":scope > .reviews-repo")?.textContent.trim() ?? null, title?.title ?? null];
    }), [PEER_APPROVED.key, DIDNT_START.key]);
    eq("dropdown: with no repository mapped, every PR names its owner/name in full, after the number and in its tooltip",
      lines, [PEER_APPROVED, DIDNT_START].map((card) => [card.repository, `${card.repository} · ${card.title}`]));
  });
}

async function settingsScenarios(page) {
  await loadApp(page, SNAPSHOT_EXAMPLE);
  await openDropdown(page);
  api.cleanupList = CLEANUP_EXAMPLES.list;
  api.cleanupResult = CLEANUP_EXAMPLES.result;
  for (const [name, value, assertShape] of [
    ["list", CLEANUP_EXAMPLES.list, assertCleanupListShape],
    ["result", CLEANUP_EXAMPLES.result, assertCleanupResultShape],
  ]) {
    try {
      assertShape(value);
    } catch (error) {
      api.served.push(`cleanup ${name}: ${error.message}`);
    }
  }

  const settingsText = () => page.evaluate(() => document.querySelector("#reviewsSettingsForm").textContent.replace(/\s+/gu, " "));
  const fieldError = (field) => page.evaluate((name) => {
    const input = document.querySelector(`#reviewsSettingsForm [data-field="${CSS.escape(name)}"]`);
    const group = input?.closest(".workspace-config-field");
    return {
      invalid: input?.getAttribute("aria-invalid") === "true",
      message: group?.querySelector(".reviews-settings-field-error")?.textContent.trim() ?? null,
    };
  }, field);
  const setField = (field, value) => page.evaluate((name, text) => {
    const input = document.querySelector(`#reviewsSettingsForm [data-field="${CSS.escape(name)}"]`);
    input.focus();
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, field, value);

  await step("settings: opens from the queue's gear", async () => {
    await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsSettings").hidden, WAIT);
    const opened = await page.evaluate(() => ({
      dropdownClosed: document.querySelector("#prReviewsDropdown").hidden,
      focusInside: document.querySelector("#reviewsSettingsPanel").contains(document.activeElement),
      prompt: document.querySelector('#reviewsSettingsForm [data-field="prompt"]')?.value,
      phrases: [...document.querySelectorAll('#reviewsSettingsForm [data-field^="verdictPhrases."]')].map((el) => el.value),
      addOns: [...document.querySelectorAll("#reviewsSettingsForm .reviews-settings-addon:not(.is-add) > span")].map((el) => el.textContent),
      repositories: [...document.querySelectorAll("#reviewsSettingsForm .reviews-settings-repo")].map((row) => [
        row.querySelector(".reviews-settings-repo-name")?.textContent.trim(), row.querySelector('[data-field$=".path"]')?.value,
        row.querySelector('[data-field$=".path"]')?.title,
      ]),
    }));
    check("settings: the gear closes the queue and focuses the dialog", opened.dropdownClosed && opened.focusInside);
    eq("settings: the form shows the snapshot's prompt, phrases, add-ons and repositories (folders ~/… until focused, absolute in the tooltip)", {
      prompt: opened.prompt, phrases: opened.phrases, addOns: opened.addOns, repositories: opened.repositories,
    }, {
      prompt: SNAPSHOT_EXAMPLE.settings.prompt,
      phrases: Object.values(SNAPSHOT_EXAMPLE.preferences.verdictPhrases),
      addOns: SNAPSHOT_EXAMPLE.preferences.addOns.map((addOn) => addOn.label),
      repositories: SNAPSHOT_EXAMPLE.settings.repositories.map((row) => [row.repository, homeRelative(row.path), row.path]),
    });
    const pathField = '#reviewsSettingsForm [data-field="repositories.0.path"]';
    await page.focus(pathField);
    const focused = await page.$eval(pathField, (el) => el.value);
    await page.focus('#reviewsSettingsForm [data-field="prompt"]');
    const blurred = await page.$eval(pathField, (el) => el.value);
    eq("settings: a folder shows its absolute path while edited and ~/… again after", { focused, blurred },
      { focused: SNAPSHOT_EXAMPLE.settings.repositories[0].path, blurred: homeRelative(SNAPSHOT_EXAMPLE.settings.repositories[0].path) });
    const text = await settingsText();
    check("settings: A20 note — sessions share the repository's working tree", text.includes("Sessions start in this folder, like yours — reviews share the working tree."));
    check("settings: read-only agent line", text.includes("Codex · gpt-6-astra · reasoning ultra") && text.includes("Full access · no approval prompts · same as your normal sessions"));
  });

  await step("settings: old checkout cleanup", async () => {
    await page.waitForFunction(() => /left 4 checkouts behind/u.test(document.querySelector("#reviewsSettingsForm [data-cleanup]")?.textContent || ""), WAIT);
    const text = await settingsText();
    check("cleanup: lists what the old Auto review left (count + size)", text.includes("The old Auto review left 4 checkouts behind (1.5 GB). New sessions don't make any."));
    check("cleanup: says the in-use checkouts stay", text.includes("3 still open in a session stay."));
    check("cleanup: says what [Remove them] deletes with a checkout and which checkouts it keeps", text.includes(
      "Removing a checkout also deletes its git-ignored files (build output, installed dependencies). Checkouts with uncommitted, untracked or unpushed work are kept."));
    await shot(page, "settings", ["#reviewsSettingsPanel"], 0);
    await clickStable(page, '#reviewsSettingsForm [data-act="cleanup-run"]');
    await page.waitForFunction(() => document.querySelector("#reviewsSettingsForm .reviews-settings-cleanup-result"), WAIT);
    const post = callsTo("POST /api/pr-reviews/cleanup-checkouts")[0]?.body;
    check("cleanup: [Remove them] posts {confirm:true, clientRequestId}", post?.confirm === true && CLIENT_REQUEST_ID_PATTERN.test(post?.clientRequestId || ""), JSON.stringify(post));
    const result = await page.evaluate(() => document.querySelector("#reviewsSettingsForm .reviews-settings-cleanup-result").textContent.replace(/\s+/gu, " ").trim());
    check("cleanup: reports what was removed and what was kept", result.startsWith("Removed 1 checkout · freed 374 MB · cleared 4 launch files.") &&
      (result.match(/still open in a session/gu) || []).length === 3, result);
    await shot(page, "settings-cleanup-done", ["#reviewsSettingsPanel"], 0);
  });

  await step("settings: client-side validation stops an empty phrase", async () => {
    const before = callsTo("PATCH /api/pr-reviews/settings").length;
    await setField("verdictPhrases.approve", "   ");
    await page.click("#reviewsSettingsSave");
    await sleep(150);
    const error = await fieldError("verdictPhrases.approve");
    eq("validation: inline error on the field, nothing sent", { ...error, sent: callsTo("PATCH /api/pr-reviews/settings").length - before },
      { invalid: true, message: "Can't be empty", sent: 0 });
    await setField("verdictPhrases.approve", SNAPSHOT_EXAMPLE.preferences.verdictPhrases.approve);
    check("validation: editing the field clears its error", (await fieldError("verdictPhrases.approve")).message === null);
  });

  const newPrompt = "Please review this pr: {url}\nJust review for now, dont post anything yet\nKeep it short.";
  await step("settings: a 400 invalid-settings lands inline on its field", async () => {
    await setField("prompt", newPrompt);
    api.rejectSettings = { field: "verdictPhrases.postFindings", error: "Keep it on one line" };
    await page.click("#reviewsSettingsSave");
    await page.waitForFunction(() => document.querySelector("#reviewsSettingsForm .reviews-settings-field-error"), WAIT);
    eq("save: the PATCH carries only what changed", callsTo("PATCH /api/pr-reviews/settings").at(-1)?.body, { prompt: newPrompt });
    eq("save: the server's field error is shown on that field", await fieldError("verdictPhrases.postFindings"), { invalid: true, message: "Keep it on one line" });
    check("save: the dialog stays open with the draft", await page.evaluate((prompt) =>
      !document.querySelector("#reviewsSettings").hidden && document.querySelector('#reviewsSettingsForm [data-field="prompt"]').value === prompt, newPrompt));
    await shot(page, "settings-error", ["#reviewsSettingsPanel"], 0);
  });

  await step("settings: add an add-on, Save sends prompt + add-ons only", async () => {
    await clickStable(page, '#reviewsSettingsForm [data-act="add-addon"]');
    await page.waitForFunction(() => document.activeElement?.dataset?.act === "addon-input", WAIT);
    await page.keyboard.type("check the migrations");
    await press(page, "Enter");
    const labels = await page.evaluate(() => [...document.querySelectorAll("#reviewsSettingsForm .reviews-settings-addon:not(.is-add) > span")].map((el) => el.textContent));
    eq("add-ons: ⏎ adds the typed add-on", labels, [...DEFAULT_PREFERENCES.addOns.map((addOn) => addOn.label), "check the migrations"]);
    await press(page, "Escape");
    check("add-ons: Esc in the add-on field closes only the field", await page.evaluate(() => !document.querySelector("#reviewsSettings").hidden));
    const before = callsTo("PATCH /api/pr-reviews/settings").length;
    await page.click("#reviewsSettingsSave");
    await page.waitForFunction(() => document.querySelector("#reviewsSettings").hidden, WAIT);
    check("save: one PATCH", callsTo("PATCH /api/pr-reviews/settings").length === before + 1);
    eq("save: body = the changed prompt + the full add-on list (new one without an id)", callsTo("PATCH /api/pr-reviews/settings").at(-1)?.body, {
      prompt: newPrompt,
      addOns: [...DEFAULT_PREFERENCES.addOns, { label: "check the migrations", text: "check the migrations" }],
    });
  });

  await step("settings: Esc closes without saving", async () => {
    const before = callsTo("PATCH /api/pr-reviews/settings").length;
    await page.evaluate(() => document.activeElement?.blur?.());
    await openDropdown(page);
    await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsSettings").hidden, WAIT);
    await press(page, "Escape");
    check("settings: Esc closes the dialog", await page.evaluate(() => document.querySelector("#reviewsSettings").hidden));
    check("settings: closing sends nothing", callsTo("PATCH /api/pr-reviews/settings").length === before);
  });

  await step("settings: an edited folder saves as typed (absolute), never the ~ form", async () => {
    await openDropdown(page);
    await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsSettings").hidden, WAIT);
    const edited = "/Users/you/src/APP-review";
    await setField("repositories.0.path", edited);
    await page.focus('#reviewsSettingsForm [data-field="prompt"]');
    const shown = await page.$eval('#reviewsSettingsForm [data-field="repositories.0.path"]', (el) => [el.value, el.title]);
    eq("settings: the edited folder reads ~/… unfocused, absolute in its tooltip", shown, [homeRelative(edited), edited]);
    const before = callsTo("PATCH /api/pr-reviews/settings").length;
    await page.click("#reviewsSettingsSave");
    await page.waitForFunction(() => document.querySelector("#reviewsSettings").hidden, WAIT);
    eq("settings: the PATCH carries the absolute folder", callsTo("PATCH /api/pr-reviews/settings").slice(before).map((call) => call.body?.repositories),
      [[{ ...SNAPSHOT_EXAMPLE.settings.repositories[0], path: edited }, SNAPSHOT_EXAMPLE.settings.repositories[1]]]);
  });

  await step("settings: cleanup with nothing left", async () => {
    api.cleanupList = CLEANUP_EXAMPLES.listEmpty;
    await openDropdown(page);
    await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
    await page.waitForFunction(() => /No old review checkouts left/u.test(document.querySelector("#reviewsSettingsForm [data-cleanup]")?.textContent || ""), WAIT);
    check("cleanup: an empty list says so and offers no button", await page.evaluate(() => !document.querySelector('#reviewsSettingsForm [data-act="cleanup-run"]')));
    await press(page, "Escape");
  });

  // The field shows `~/…`, so a folder may be typed that way too: it saves
  // expanded against /api/config homeDir (served through the config patch).
  await step("settings: a folder typed as ~/… saves absolute", async () => {
    api.configPatch = { homeDir: "/Users/you" };
    try {
      await loadApp(page, SNAPSHOT_EXAMPLE);
      await openDropdown(page);
      await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
      await page.waitForFunction(() => !document.querySelector("#reviewsSettings").hidden, WAIT);
      await clickStable(page, '#reviewsSettingsForm [data-act="add-repo"]');
      const index = SNAPSHOT_EXAMPLE.settings.repositories.length;
      await page.waitForSelector(`#reviewsSettingsForm [data-field="repositories.${index}.repository"]`, WAIT);
      await setField(`repositories.${index}.repository`, "acme/web");
      const before = callsTo("PATCH /api/pr-reviews/settings").length;
      await setField(`repositories.${index}.path`, "src/WEB");
      await page.click("#reviewsSettingsSave");
      await sleep(150);
      eq("validation: a relative folder is refused inline, nothing sent", {
        ...await fieldError(`repositories.${index}.path`), sent: callsTo("PATCH /api/pr-reviews/settings").length - before,
      }, { invalid: true, message: "Use the folder's full path (starts with / or ~/)", sent: 0 });
      await setField(`repositories.${index}.path`, " ~/src/WEB ");
      await page.focus('#reviewsSettingsForm [data-field="prompt"]');
      check("settings: editing the folder clears its error",
        (await fieldError(`repositories.${index}.path`)).message === null);
      await page.click("#reviewsSettingsSave");
      await page.waitForFunction(() => document.querySelector("#reviewsSettings").hidden, WAIT);
      eq("settings: the PATCH carries the folder expanded against homeDir", callsTo("PATCH /api/pr-reviews/settings").slice(before).map((call) => call.body?.repositories),
        [[...SNAPSHOT_EXAMPLE.settings.repositories, { repository: "acme/web", path: "/Users/you/src/WEB" }]]);
    } finally {
      api.configPatch = null;
    }
  });
}

async function toastScenarios(page) {
  await loadApp(page, SNAPSHOT_EXAMPLE);
  await page.waitForFunction(() => window.__probeNotifSnapshot === true, { timeout: 10000 });
  const entity = { ...NOTIFICATION_ENTITY_EXAMPLE, state: "unread" };
  try {
    assertNotificationEntityShape(NOTIFICATION_ENTITY_EXAMPLE);
  } catch (error) {
    api.served.push(`notification entity: ${error.message}`);
  }
  const toast = () => page.evaluate((id) => {
    const el = [...document.querySelectorAll(".toast-review")].find((node) => !node.classList.contains("dismissing"));
    if (!el) return null;
    return {
      id,
      title: el.querySelector(".toast-title")?.textContent.trim(),
      body: el.querySelector(".toast-body")?.textContent.trim(),
      actions: [...el.querySelectorAll(".toast-action")].map((button) => ({
        label: button.textContent.trim(), primary: button.classList.contains("is-primary"),
      })),
    };
  }, entity.id);

  await step("toast: a review delta shows [Open] / [Later]", async () => {
    const delivered = await page.evaluate((message) => window.__probeInjectNotification(message),
      { type: "delta", notification: entity, alert: { toast: true } });
    check("toast: delivered through the real notification socket", delivered);
    await page.waitForFunction(() => document.querySelector(".toast-review:not(.dismissing)"), WAIT);
    eq("toast: names the PR and offers [Open] (primary) and [Later]", await toast(), {
      id: entity.id, title: entity.title, body: entity.body,
      actions: [{ label: "Open", primary: true }, { label: "Later", primary: false }],
    });
    await shot(page, "toast-review", [".toast-review"], 6);
  });

  await step("toast: [Later] only closes the toast", async () => {
    const acks = api.acks.length;
    await page.click(".toast-review:not(.dismissing) .toast-action:not(.is-primary)");
    await page.waitForFunction(() => !document.querySelector(".toast-review:not(.dismissing)"), WAIT);
    await sleep(200);
    check("toast: [Later] sends no read and opens nothing", api.acks.length === acks &&
      (await page.evaluate(() => window.__probeReviewOpens.length)) === 0);
  });

  await step("toast: [Open] routes to the session and reads the card", async () => {
    const acksBefore = api.acks.length;
    await page.evaluate((message) => window.__probeInjectNotification(message),
      { type: "delta", notification: { ...entity, ts: entity.ts + 1000 }, alert: { toast: true } });
    await page.waitForFunction(() => document.querySelector(".toast-review:not(.dismissing)"), WAIT);
    await page.click(".toast-review:not(.dismissing) .toast-action.is-primary");
    await page.waitForFunction(() => window.__probeReviewOpens.length === 1, WAIT);
    eq("toast: [Open] dispatches the cancelable reviews:notification-open {runId}", await page.evaluate(() => window.__probeReviewOpens[0]),
      { runId: entity.raw.runId });
    const opened = () => api.acks.slice(acksBefore).find((ack) => ack.id === entity.id);
    for (let i = 0; i < 100 && !opened(); i += 1) await sleep(20);
    eq("toast: [Open] marks the card read via the global center", opened(), { id: entity.id, command: "read", widgetId: "global-center" });
    check("toast: the toast closes", await page.evaluate(() => !document.querySelector(".toast-review:not(.dismissing)")));
  });

  // An OS click's cold #open=reviews:<runId> (3.16): the opener is the plugin
  // client's, registered after the core boot, so transport holds the target
  // until the client runs, then routes it (the host's pending open).
  await step("deep link: a cold #open=reviews:<runId> waits for the client, then reaches its opener", async () => {
    api.current = SNAPSHOT_EXAMPLE;
    api.token += 1;
    const token = api.token;
    await page.goto("about:blank");
    await page.goto(`${base}/#open=${encodeURIComponent(`reviews:${entity.raw.runId}`)}`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__probeReviewOpens?.length === 1, { timeout: 15000 });
    eq("deep link: the plugin's opener dispatches reviews:notification-open {runId}", await page.evaluate(() => window.__probeReviewOpens[0]),
      { runId: entity.raw.runId });
    check("deep link: the #open= hash is cleared", await page.evaluate(() => !location.hash.startsWith("#open=")));
    await page.waitForFunction((want) => window.__probeReviewsToken === want, { timeout: 15000 }, token);
  });
}

// One Escape closes one layer: the Reviews dropdown over the Linear inbox.
async function layerScenarios(page) {
  await loadApp(page, SNAPSHOT_EXAMPLE);
  await step("escape: the dropdown over the Linear inbox closes alone", async () => {
    await page.focus("#keyboardSink");
    await press(page, "a");
    await page.waitForFunction(() => !document.querySelector("#linearInboxView").hidden, WAIT);
    await openDropdown(page);
    await press(page, "Escape");
    const layers = () => page.evaluate(() => ({
      dropdown: !document.querySelector("#prReviewsDropdown").hidden,
      inbox: !document.querySelector("#linearInboxView").hidden,
    }));
    eq("escape: the first Esc closes the dropdown and leaves the inbox open", await layers(), { dropdown: false, inbox: true });
    await press(page, "Escape");
    eq("escape: the next Esc closes the inbox", await layers(), { dropdown: false, inbox: false });
  });
  await step("escape: the dropdown over Plan closes alone", async () => {
    await page.focus("#keyboardSink");
    await press(page, "z");
    await page.waitForFunction(() => !document.querySelector("#linearPlanView").hidden, WAIT);
    await openDropdown(page);
    await press(page, "Escape");
    const layers = () => page.evaluate(() => ({
      dropdown: !document.querySelector("#prReviewsDropdown").hidden,
      plan: !document.querySelector("#linearPlanView").hidden,
    }));
    eq("escape: the first Esc closes the dropdown and leaves Plan open", await layers(), { dropdown: false, plan: true });
    await press(page, "Escape");
    eq("escape: the next Esc closes Plan", await layers(), { dropdown: false, plan: false });
  });
  const reviewsLayers = () => page.evaluate(() => ({
    dropdown: !document.querySelector("#prReviewsDropdown").hidden,
    page: !document.querySelector("#reviewsView").hidden,
  }));
  await step("escape: the dropdown over the Reviews page closes alone", async () => {
    await page.focus("#keyboardSink");
    await press(page, "o");
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT);
    await openDropdown(page);
    await press(page, "Escape");
    eq("escape: the first Esc closes the dropdown and leaves the Reviews page open", await reviewsLayers(), { dropdown: false, page: true });
    await press(page, "Escape");
    eq("escape: the next Esc closes the Reviews page", await reviewsLayers(), { dropdown: false, page: false });
  });
  await step("escape: the page still closes after the add-on chooser handed off to it", async () => {
    await page.focus("#keyboardSink");
    await openDropdown(page);
    const order = (await dropdownState(page)).cards.map((card) => card.key);
    for (let i = 0; i < order.indexOf(KEY_ARI_BASE); i += 1) await press(page, "j");
    await press(page, "Enter", ["Shift"]);
    await page.waitForFunction(() => document.querySelector("#prReviewsDropdown .reviews-addons"), WAIT);
    check("escape: the add-on chooser's caret is expanded before the handoff", await page.evaluate(() =>
      Boolean(document.querySelector('#prReviewsDropdown [data-act="addons"][aria-expanded="true"]'))));
    await press(page, "o");
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden && document.querySelector("#prReviewsDropdown").hidden, WAIT);
    await press(page, "Escape");
    eq("escape: a closed queue's stale add-ons caret never swallows the page's Esc", await reviewsLayers(), { dropdown: false, page: false });
  });
}

// The quiet chip (nothing active): no count button, so the glyph is the pointer
// path to the queue, and the queue's gear and footer link lead on to settings
// and the page. The count pill never lingers empty while the queue is open.
async function quietChipScenarios(page) {
  await loadApp(page, VARIANTS.empty);
  const glyph = () => page.evaluate(() => {
    const el = document.querySelector("#reviewsServiceToggle");
    return { haspopup: el.getAttribute("aria-haspopup"), expanded: el.getAttribute("aria-expanded"), label: el.getAttribute("aria-label"), title: el.title };
  });
  const open = () => page.evaluate(() => ({
    dropdown: !document.querySelector("#prReviewsDropdown").hidden,
    page: !document.querySelector("#reviewsView").hidden,
    settings: !document.querySelector("#reviewsSettings").hidden,
  }));

  await step("quiet chip: the glyph opens the queue", async () => {
    eq("quiet: the glyph is labelled as the queue's button", await glyph(), {
      haspopup: "dialog", expanded: "false", label: "Open the review queue: nothing needs you",
      title: "Review queue · nothing needs you · o opens the Reviews page",
    });
    await page.click("#reviewsServiceToggle");
    await page.waitForFunction(() => !document.querySelector("#prReviewsDropdown").hidden, WAIT);
    const chip = await chipState(page);
    eq("quiet: a glyph click opens the queue, not the page, with no count pill", {
      ...(await open()), toggle: chip.toggle, expanded: (await glyph()).expanded,
    }, { dropdown: true, page: false, settings: false, toggle: false, expanded: "true" });
    await shot(page, "chip-quiet-open", DROPDOWN_SHOT);
    await page.click("#reviewsServiceToggle");
    await page.waitForFunction(() => document.querySelector("#prReviewsDropdown").hidden, WAIT);
    eq("quiet: a second glyph click closes the queue", { ...(await open()), expanded: (await glyph()).expanded },
      { dropdown: false, page: false, settings: false, expanded: "false" });
  });

  await step("quiet chip: settings and the page are one click past the queue", async () => {
    await page.click("#reviewsServiceToggle");
    await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsSettings").hidden, WAIT);
    eq("quiet: the queue's gear opens settings", await open(), { dropdown: false, page: false, settings: true });
    await press(page, "Escape");
    await page.waitForFunction(() => document.querySelector("#reviewsSettings").hidden, WAIT);

    await page.click("#reviewsServiceToggle");
    await clickStable(page, '#prReviewsDropdown [data-act="page"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT);
    eq("quiet: the footer's 'Reviews page' link opens the page and closes the queue", await open(), { dropdown: false, page: true, settings: false });
    const onPage = await glyph();
    eq("quiet: on the page the glyph is the page's close button again", { haspopup: onPage.haspopup, label: onPage.label }, { haspopup: null, label: "Close Reviews" });
    await page.click("#reviewsServiceToggle");
    await page.waitForFunction(() => document.querySelector("#reviewsView").hidden, WAIT);
    eq("quiet: the glyph leaves the page and is the queue's button again", { ...(await open()), haspopup: (await glyph()).haspopup },
      { dropdown: false, page: false, settings: false, haspopup: "dialog" });
    await page.focus("#keyboardSink");
    await press(page, "o");
    check("quiet: `o` still opens the page", (await open()).page);
    await press(page, "o");
  });

  await setVariant(page, SNAPSHOT_EXAMPLE);
  await step("chip: the queue emptying while open leaves no empty pill", async () => {
    await openDropdown(page);
    await setVariant(page, VARIANTS.empty);
    const chip = await chipState(page);
    eq("emptied: the dropdown stays open, the count pill is gone, the glyph shows it open", {
      open: (await open()).dropdown, toggle: chip.toggle, classes: chip.classes, expanded: (await glyph()).expanded,
    }, { open: true, toggle: false, classes: ["is-empty"], expanded: "true" });
    await shot(page, "chip-emptied-open", DROPDOWN_SHOT);
    await press(page, "Escape");
  });
}

// A session whose host keeps failing to attach (every connect: ready, replay,
// exit{transient}) retries on a backoff, says so, and waits while covered.
async function transientExitScenarios(page) {
  const created = await fetch(`${base}/api/terminals`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cols: 100, rows: 24 }),
  }).then((res) => res.json());
  const terminalId = created?.terminal?.id;
  const live = cardOf((card) => card.run?.state === "ready" && card.run.live);
  const snap = subsetSnapshot((card) => card.key === live.key);
  snap.cards[0].run.terminalId = terminalId;
  const reviewsPage = (action, runId) => page.evaluate(async (what, id) => {
    const mod = await import("/plugins/pr-reviews/client/legacy/reviews-page.js");
    if (what === "open") mod.openReviewsPage({ runId: id, focusSession: true });
    else mod.closeReviewsPage();
  }, action, runId);
  const connects = () => page.evaluate((id) => window.__probeTerminalConnects[id] || 0, terminalId);
  const statusTexts = () => page.evaluate(() => [...document.querySelectorAll("#reviewsView .reviews-term-status")]
    .filter((el) => !el.hidden).map((el) => el.textContent.trim()));

  await step("transient exit: bounded retries, a 'not running' status, none while covered", async () => {
    const spawned = typeof terminalId === "string" && terminalId.length > 0;
    check("transient: the isolated server spawned a terminal to stand in for the session", spawned, spawned ? "" : JSON.stringify(created));
    await loadApp(page, snap);
    await page.evaluate((id) => {
      window.__probeFakeTerminals = [id];
      window.__probeFakeTerminalHealthy = false;
    }, terminalId);
    await reviewsPage("open", live.run.id);
    await page.waitForFunction((id) => (window.__probeTerminalConnects[id] || 0) >= 1, WAIT, terminalId);
    await page.waitForFunction(() => [...document.querySelectorAll(".reviews-term-status")]
      .some((el) => !el.hidden && el.textContent.includes("Terminal is not running — will retry")), WAIT).catch(() => {});
    eq("transient: the session window says 'Terminal is not running — will retry'", await statusTexts(),
      ["Terminal is not running — will retry"]);
    await reviewsPage("close");
    await sleep(2500);
    eq("transient: no reconnect while the page is closed (the view is covered)", await connects(), 1);
    await reviewsPage("open", live.run.id);
    await sleep(500);
    eq("transient: reopening the page retries at once", await connects(), 2);
    await sleep(4500);
    const total = await connects();
    check("transient: at most 4 connects in the 5s after reopening (1s → 2s → 4s backoff), and it keeps retrying",
      total - 1 >= 2 && total - 1 <= 4, `connects since reopening: ${total - 1}`);
    // The host comes back: the next backoff retry attaches (live output), the
    // status clears, and the view stays on that socket.
    await page.evaluate(() => {
      window.__probeFakeTerminalHealthy = true;
    });
    await page.waitForFunction((id, before) => (window.__probeTerminalConnects[id] || 0) > before, { timeout: 12000 }, terminalId, total)
      .catch(() => {});
    await page.waitForFunction(() => ![...document.querySelectorAll("#reviewsView .reviews-term-status")]
      .some((el) => !el.hidden && el.textContent.includes("not running")), WAIT).catch(() => {});
    const attached = await connects();
    eq("transient: once an attach works the 'not running' status clears", await statusTexts(), []);
    await sleep(2500);
    eq("transient: a working attach stops the retries", await connects(), attached);
    await reviewsPage("close");
  });

  // A colour query answers with what the session paints when it arrives: the
  // session re-themes on Settings → Display (onThemeChange), so a program
  // started after the switch picks its palette for the new theme (4.36).
  await step("theme: a session re-themes live and its OSC 10/11/12 replies follow", async () => {
    await page.evaluate((id) => {
      window.__probeFakeTerminals = [id];
      window.__probeFakeTerminalHealthy = true;
      window.__probeTerminalRaw[id] = [];
    }, terminalId);
    const replies = await page.evaluate(async (id) => {
      const { attachReviewTerminal } = await import("/plugins/pr-reviews/client/legacy/pr-review-terminal.js");
      const { setThemeChoice } = await import("/js/core/theme.js");
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;left:0;top:0;width:640px;height:360px";
      document.body.append(host);
      const session = attachReviewTerminal(host, id, {});
      const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      for (let i = 0; i < 100 && !window.__probeTerminalDeliver[id]; i += 1) await settle(20);
      await settle(150); // ready (control) + the replay
      const ask = async (osc) => {
        const before = window.__probeTerminalRaw[id].length;
        window.__probeTerminalDeliver[id]({ type: "data", data: `\x1b]${osc};?\x07` });
        for (let i = 0; i < 50 && window.__probeTerminalRaw[id].length === before; i += 1) await settle(20);
        return window.__probeTerminalRaw[id].slice(before).map((raw) => {
          try { return JSON.parse(raw).data ?? ""; } catch { return ""; }
        }).join("");
      };
      const out = { dark: await ask(11) };
      setThemeChoice("light");
      out.light = [await ask(10), await ask(11), await ask(12)].join(" ");
      setThemeChoice("dark");
      out.darkAgain = await ask(11);
      session.dispose();
      host.remove();
      return out;
    }, terminalId);
    eq("theme: OSC 11 in dark, OSC 10/11/12 after Settings → Light, OSC 11 after Dark again", replies, {
      dark: "\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\",
      light: "\x1b]10;rgb:2c2c/2f2f/4e4e\x1b\\ \x1b]11;rgb:efef/f1f1/f5f5\x1b\\ \x1b]12;rgb:6868/3e3e/0000\x1b\\",
      darkAgain: "\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\",
    });
  });
  await page.evaluate(() => {
    window.__probeFakeTerminals = [];
    window.__probeFakeTerminalHealthy = false;
  });
  if (terminalId) await fetch(`${base}/api/terminals/${encodeURIComponent(terminalId)}`, { method: "DELETE" }).catch(() => {});
}

// A session whose daemon speaks another protocol (5.12; the fake socket's ready
// carries hostBlocked): the banner beside the session, the status says
// read-only, nothing is sent (its live cursor query goes unanswered), Keep
// read-only hides the banner, End session is the real DELETE.
async function hostBlockedScenarios(page) {
  const created = await fetch(`${base}/api/terminals`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cols: 100, rows: 24 }),
  }).then((res) => res.json());
  const terminalId = created?.terminal?.id;
  const live = cardOf((card) => card.run?.state === "ready" && card.run.live);
  const snap = subsetSnapshot((card) => card.key === live.key);
  snap.cards[0].run.terminalId = terminalId;
  const banner = () => page.evaluate(() => {
    const el = document.querySelector("#reviewsView .terminal-host-blocked-review");
    return el ? {
      shown: !el.hidden && el.getClientRects().length > 0,
      text: el.querySelector(".terminal-host-blocked-text")?.textContent || "",
      buttons: [...el.querySelectorAll("button")].map((button) => button.textContent.trim()),
    } : null;
  });
  const statusTexts = () => page.evaluate(() => [...document.querySelectorAll("#reviewsView .reviews-term-status")]
    .filter((el) => !el.hidden).map((el) => el.textContent.trim()));
  const sent = () => page.evaluate((id) => (window.__probeTerminalSent[id] || []).filter((type) => type === "input" || type === "key"), terminalId);
  const listed = async () => ((await fetch(`${base}/api/terminals`).then((res) => res.json()))?.terminals || []).some((row) => row.id === terminalId);

  await step("host-blocked: the banner, read-only status, nothing sent, Keep read-only, End session", async () => {
    check("host-blocked: the isolated server spawned a terminal to stand in for the session", typeof terminalId === "string" && terminalId.length > 0);
    await loadApp(page, snap);
    await page.evaluate((id) => {
      window.__probeFakeTerminals = [id];
      window.__probeFakeTerminalBlocked = true;
    }, terminalId);
    await page.evaluate(async (id) => {
      (await import("/plugins/pr-reviews/client/legacy/reviews-page.js")).openReviewsPage({ runId: id, focusSession: true });
    }, live.run.id);
    await page.waitForFunction(() => {
      const el = document.querySelector("#reviewsView .terminal-host-blocked-review");
      return el && !el.hidden;
    }, WAIT).catch(() => {});
    const shown = await banner();
    check("host-blocked: the session shows the banner beside its terminal",
      shown?.shown === true && shown.text.startsWith("Started by a different version (protocol v99); still running and capturing.") &&
        shown.text.includes("Update or roll back to a version supporting v99"), JSON.stringify(shown));
    eq("host-blocked: its buttons", shown?.buttons, ["Keep read-only", "End session"]);
    eq("host-blocked: the status line says read-only", await statusTexts(), ["Read-only · started by a different version"]);
    await sleep(400);
    eq("host-blocked: nothing is sent (the live cursor query goes unanswered)", await sent(), []);
    check("host-blocked: the banner never holds the focus",
      await page.evaluate(() => !document.querySelector("#reviewsView .terminal-host-blocked-review")?.contains(document.activeElement)));
    await page.click("#reviewsView .terminal-host-blocked-keep");
    eq("host-blocked: Keep read-only hides the banner; the status still says read-only",
      { shown: (await banner())?.shown, status: await statusTexts(), sent: await sent() },
      { shown: false, status: ["Read-only · started by a different version"], sent: [] });
    await page.evaluate(() => document.querySelector("#reviewsView .terminal-host-blocked-end").click());
    for (const deadline = Date.now() + 6000; Date.now() < deadline && (await listed()); ) await sleep(100);
    check("host-blocked: End session DELETEs the session's terminal", !(await listed()));
    await page.evaluate(async () => (await import("/plugins/pr-reviews/client/legacy/reviews-page.js")).closeReviewsPage());
  });
  await page.evaluate(() => {
    window.__probeFakeTerminals = [];
    window.__probeFakeTerminalBlocked = false;
  });
  if (terminalId) await fetch(`${base}/api/terminals/${encodeURIComponent(terminalId)}`, { method: "DELETE" }).catch(() => {});
}

// A pointer open (the glyph, a queue row, a toast's [Open]) while a workspace
// terminal is in edit mode: leaving the page puts focus back in that terminal.
async function entryFocusScenarios(page) {
  await loadApp(page, SNAPSHOT_EXAMPLE);
  await page.waitForFunction(() => window.__workspaces && window.__workspaces.ready() === true, { timeout: 15000 });
  await page.evaluate(async () => {
    await window.__workspaces.create({ name: "WS" });
  });
  await sleep(600);
  await page.click("#addTerminalButton");
  await page.waitForFunction(() => document.querySelector("main.workspace [data-terminal-id] .xterm-helper-textarea"), { timeout: 10000 });
  const terminalId = await page.$eval("main.workspace [data-terminal-id]", (el) => el.dataset.terminalId);
  const focusIn = () => page.evaluate(() => {
    const el = document.activeElement;
    return {
      terminal: el?.matches?.(".xterm-helper-textarea") && el.closest("main.workspace") ? el.closest("[data-terminal-id]")?.dataset.terminalId ?? null : null,
      page: Boolean(el && document.querySelector("#reviewsView").contains(el)),
    };
  });
  const editTerminal = async () => {
    await page.evaluate((id) => {
      const el = document.querySelector(`[data-terminal-id="${id}"]`);
      (el?.closest(".terminal-window") || el)?.click();
    }, terminalId);
    await sleep(200);
    if ((await focusIn()).terminal !== terminalId) await page.keyboard.press("i");
    await sleep(200);
    return focusIn();
  };
  const pageOpen = () => page.evaluate(() => !document.querySelector("#reviewsView").hidden);

  await step("entry focus: the glyph's pointer open returns to the workspace terminal", async () => {
    eq("focus: the workspace terminal is in edit mode", (await editTerminal()).terminal, terminalId);
    await page.click("#reviewsServiceToggle");
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT);
    check("focus: the page took focus", (await focusIn()).page);
    await press(page, "o");
    check("focus: `o` left the page", !(await pageOpen()));
    eq("focus: back in the workspace terminal", (await focusIn()).terminal, terminalId);
  });

  await step("entry focus: the queue's page link returns to the workspace terminal", async () => {
    eq("focus: the workspace terminal is in edit mode", (await editTerminal()).terminal, terminalId);
    await page.click("#prReviewsToggle");
    await page.waitForFunction(() => !document.querySelector("#prReviewsDropdown").hidden, WAIT);
    await clickStable(page, '#prReviewsDropdown [data-act="page"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT);
    await press(page, "o");
    eq("focus: back in the workspace terminal", (await focusIn()).terminal, terminalId);
  });

  // The footer advertises `o` for the page: from a pointer-opened queue it
  // carries the queue's entry focus too (not the queue itself, which is gone).
  await step("entry focus: `o` from a pointer-opened queue returns to the workspace terminal", async () => {
    eq("focus: the workspace terminal is in edit mode", (await editTerminal()).terminal, terminalId);
    await page.click("#prReviewsToggle");
    await page.waitForFunction(() => !document.querySelector("#prReviewsDropdown").hidden, WAIT);
    await press(page, "o");
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT).catch(() => {});
    eq("focus: `o` in the queue opens the page and closes the queue", await page.evaluate(() => ({
      page: !document.querySelector("#reviewsView").hidden,
      dropdown: !document.querySelector("#prReviewsDropdown").hidden,
    })), { page: true, dropdown: false });
    await press(page, "o");
    eq("focus: back in the workspace terminal", (await focusIn()).terminal, terminalId);
  });

  await step("entry focus: a toast's [Open] keeps the workspace terminal as the page's way back", async () => {
    await page.waitForFunction(() => window.__probeNotifSnapshot === true, { timeout: 10000 });
    eq("focus: the workspace terminal is in edit mode", (await editTerminal()).terminal, terminalId);
    const entity = { ...NOTIFICATION_ENTITY_EXAMPLE, state: "unread", ts: NOTIFICATION_ENTITY_EXAMPLE.ts + 5000 };
    await page.evaluate((message) => window.__probeInjectNotification(message), { type: "delta", notification: entity, alert: { toast: true } });
    await page.waitForFunction(() => document.querySelector(".toast-review:not(.dismissing)"), WAIT);
    await page.click(".toast-review:not(.dismissing) .toast-action.is-primary");
    await page.waitForFunction(() => window.__probeReviewOpens.length >= 1, WAIT);
    eq("focus: clicking [Open] leaves focus in the workspace terminal", (await focusIn()).terminal, terminalId);
    await page.evaluate(() => {
      window.__probeSwallowReviewOpens = false;
    });
    await page.evaluate((message) => window.__probeInjectNotification(message), { type: "delta", notification: { ...entity, ts: entity.ts + 1000 }, alert: { toast: true } });
    await page.waitForFunction(() => document.querySelector(".toast-review:not(.dismissing)"), WAIT);
    await page.click(".toast-review:not(.dismissing) .toast-action.is-primary");
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT);
    await page.evaluate(async () => (await import("/plugins/pr-reviews/client/legacy/reviews-page.js")).closeReviewsPage());
    eq("focus: leaving the page the toast opened returns to the workspace terminal", (await focusIn()).terminal, terminalId);
    await page.evaluate(() => {
      window.__probeSwallowReviewOpens = true;
    });
  });

  // A click anywhere on a review toast is the same open as its [Open].
  await step("entry focus: a click on a review toast's text keeps the workspace terminal as the page's way back", async () => {
    eq("focus: the workspace terminal is in edit mode", (await editTerminal()).terminal, terminalId);
    const entity = { ...NOTIFICATION_ENTITY_EXAMPLE, state: "unread", ts: NOTIFICATION_ENTITY_EXAMPLE.ts + 9000 };
    await page.evaluate(() => {
      window.__probeSwallowReviewOpens = false;
    });
    await page.evaluate((message) => window.__probeInjectNotification(message), { type: "delta", notification: entity, alert: { toast: true } });
    await page.waitForFunction(() => document.querySelector(".toast-review:not(.dismissing)"), WAIT);
    await page.click(".toast-review:not(.dismissing) .toast-title");
    await page.waitForFunction(() => !document.querySelector("#reviewsView").hidden, WAIT);
    await page.evaluate(async () => (await import("/plugins/pr-reviews/client/legacy/reviews-page.js")).closeReviewsPage());
    eq("focus: leaving the page the toast opened returns to the workspace terminal", (await focusIn()).terminal, terminalId);
    await page.evaluate(() => {
      window.__probeSwallowReviewOpens = true;
    });
  });
  await fetch(`${base}/api/terminals/${encodeURIComponent(terminalId)}`, { method: "DELETE" }).catch(() => {});
}

// ============================================================================
// REAL-SERVER MODE (default): the chip, the queue, settings and the review toast
// against the real review service (scripts/fixtures/pr-reviews-real-server.mjs:
// REPORT_VIEWER_PR_REVIEWS=1, the fake gh's queue scenario, the fake Codex). No
// /api/pr-reviews interception; the page's requests are only recorded.
// ============================================================================

async function until(read, timeoutMs = 15_000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

async function newRealPage() {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  await page.evaluateOnNewDocument(() => {
    window.addEventListener("reviews:changed", (event) => {
      window.__probeReviewsSnapshot = event.detail?.snapshot ?? null;
    });
    window.__probeReviewOpens = [];
    window.addEventListener("reviews:notification-open", (event) => window.__probeReviewOpens.push(event.detail));
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  if (VERBOSE) page.on("console", (message) => process.stdout.write(`    [console.${message.type()}] ${message.text()}\n`));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== base) return;
    let body = null;
    try { body = request.postData() ? JSON.parse(request.postData()) : null; } catch { body = null; }
    if (url.pathname === "/api/notifications/ack") api.acks.push(body);
    if (url.pathname === "/api/pr-reviews" || url.pathname.startsWith("/api/pr-reviews/")) api.calls.push({ route: `${request.method()} ${url.pathname}`, body });
  });
  return page;
}

// The queue as rendered: every section header, then the cards under it (stack
// members included) until the next header.
function renderedSections(page) {
  return page.evaluate(() => {
    const out = [];
    for (const el of document.querySelectorAll("#prReviewsDropdown .reviews-dd-list .reviews-sec, #prReviewsDropdown .reviews-dd-list .reviews-card")) {
      if (el.classList.contains("reviews-sec")) {
        out.push({ section: el.dataset.section, count: el.querySelector(".reviews-sec-n")?.textContent.trim(), cards: [] });
      } else if (out.length) {
        out.at(-1).cards.push([el.dataset.key, el.querySelector(".reviews-tag")?.dataset.kind ?? null]);
      }
    }
    for (const section of out) section.cards.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return out;
  });
}

async function runRealServerMode() {
  real = await bootReviewsRealServer({ kind: "pr-reviews-browser-real" });
  base = real.base;
  const KEY = "acme/app#12760";
  const server = await until(async () => {
    const response = await real.api("GET", "/api/pr-reviews");
    return response.status === 200 && !response.json?.loading && response.json?.cards?.length ? response.json : null;
  }, 20_000, 250);
  check("real: the review service answers a queue snapshot", Boolean(server));
  if (!server) return;
  try {
    assertSnapshotShape(server);
    check("real: the server's snapshot passes the contract shape checks", true);
  } catch (error) {
    check("real: the server's snapshot passes the contract shape checks", false, error.message);
  }

  // The profile under the real harness's dir, so its sweep ends Chrome with the server.
  browser = await launchBrowser({
    dir: real.harness.baseDir,
    headless: true,
    args: ["--no-first-run", "--disable-background-networking", "--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await newRealPage();
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__probeReviewsSnapshot && !window.__probeReviewsSnapshot.loading
    && window.__probeReviewsSnapshot.cards?.length, { timeout: 20000 });
  await page.evaluate(() => window.__plugins.ready());

  // The real server runs the plugin, so its loader links the plugin's own
  // stylesheet (3.16; public/reviews.css until then) after core's.
  await step("real plugin: the pr-reviews client is active and its stylesheet linked after xterm.css and the shell's css/ parts, no /reviews.css", async () => {
    await page.waitForFunction(() => Boolean(document.querySelector('link[data-plugin="pr-reviews"]')?.sheet), WAIT);
    const sheets = await page.evaluate(() => {
      const links = [...document.querySelectorAll('link[rel="stylesheet"]')];
      const at = (match) => links.findIndex((link) => match(new URL(link.href, location.href).pathname));
      const own = document.querySelector('link[rel="stylesheet"][data-plugin="pr-reviews"]');
      return {
        state: (window.__plugins.status().plugins || []).find((plugin) => plugin.id === "pr-reviews")?.state ?? null,
        href: own ? new URL(own.href, location.href).pathname : null,
        legacy: Boolean(document.querySelector('link[href="/reviews.css"]')),
        own: links.indexOf(own),
        xterm: at((pathname) => pathname.endsWith("/xterm.css")),
        // The shell's parts (public/css/*.css, 4.32): the plugin's sheet follows the last.
        core: links.findLastIndex((link) => new URL(link.href, location.href).pathname.startsWith("/css/")),
        rules: own?.sheet?.cssRules?.length ?? 0,
      };
    });
    check("real plugin: client active, its styles.css linked after xterm.css and the css/ parts (and no /reviews.css), with rules",
      sheets.state === "active" && sheets.href === "/plugins/pr-reviews/styles.css" && !sheets.legacy
        && sheets.xterm >= 0 && sheets.core >= 0 && sheets.own > sheets.xterm && sheets.own > sheets.core && sheets.rules > 0,
      JSON.stringify(sheets));
  });

  await step("real chip: reflects the server's queue", async () => {
    const applied = await page.evaluate(() => ({ counts: window.__probeReviewsSnapshot.counts, preview: window.__probeReviewsSnapshot.preview }));
    eq("real chip: the FE applied the server's counts and preview", applied, { counts: server.counts, preview: server.preview });
    const chip = await chipState(page);
    eq("real chip: need-you count, the most urgent preview, no running/failed pills, Reviews bell off", {
      hidden: chip.hidden, classes: chip.classes, glyph: chip.glyph, bell: chip.bell, bellPressed: chip.bellPressed,
      count: chip.count, running: chip.running, failed: chip.failed, preview: chip.preview, tone: chip.previewTone,
    }, {
      hidden: false, classes: ["has-notifs"], glyph: true, bell: true, bellPressed: "false",
      count: String(server.counts.needYou), running: null, failed: null, preview: server.preview.text, tone: server.preview.tone,
    });
    check("real chip: the queue scenario has requests waiting", server.counts.needYou >= 5 && server.preview.key.startsWith("acme/app#"), JSON.stringify(server.counts));
    await shot(page, "real-chip", CHIP_SHOT);
  });

  await step("real dropdown: sections, cards and tags are the server's", async () => {
    await openDropdown(page);
    const dd = await dropdownState(page);
    const expected = (server.sectionOrder || SECTION_ORDER)
      .map((section) => ({
        section,
        count: String(server.counts[section]),
        cards: server.cards.filter((card) => card.section === section).map((card) => [card.key, card.tag.kind])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      }))
      .filter((section) => section.cards.length);
    eq("real dropdown: every non-empty section with its count, cards and tag kinds", await renderedSections(page), expected);
    eq("real dropdown: the status line", dd.status, `${server.counts.needYou} need${server.counts.needYou === 1 ? "s" : ""} you`);
    check("real dropdown: the footer points at the Reviews page", (dd.foot || "").includes("Sessions run on the Reviews page · o"), dd.foot);
    check("real dropdown: the footer names the default server's sandbox", /Codex · ultra · workspace-write access · APP/u.test(dd.foot || ""), dd.foot);
    check("real dropdown: no banner (gh answered)", dd.banner === null, dd.banner);
    await shot(page, "real-dropdown", DROPDOWN_SHOT);

    const refreshes = callsTo("POST /api/pr-reviews/refresh").length;
    await press(page, "R", ["Shift"]);
    check("real keys: Shift+R posts a refresh", await waitForCalls("POST /api/pr-reviews/refresh", refreshes + 1));
  });

  await step("real settings: the server's values, read-only agent, cleanup and a persisted phrase", async () => {
    const legacy = real.addLegacyCheckout(randomUUID());
    await openDropdown(page);
    await clickStable(page, '#prReviewsDropdown [data-act="settings"]');
    await page.waitForFunction(() => !document.querySelector("#reviewsSettings").hidden, WAIT);
    const form = await page.evaluate(() => ({
      prompt: document.querySelector('#reviewsSettingsForm [data-field="prompt"]')?.value,
      phrases: Object.fromEntries([...document.querySelectorAll('#reviewsSettingsForm [data-field^="verdictPhrases."]')]
        .map((el) => [el.dataset.field.slice("verdictPhrases.".length), el.value])),
      repositories: [...document.querySelectorAll("#reviewsSettingsForm .reviews-settings-repo")].map((row) => [
        row.querySelector(".reviews-settings-repo-name")?.textContent.trim() || row.querySelector(".reviews-settings-repo-name")?.value,
        row.querySelector('[data-field$=".path"]')?.value,
      ]),
      agentInputs: [...document.querySelectorAll("#reviewsSettingsForm [data-field]")].map((el) => el.dataset.field)
        .filter((field) => /model|effort|reasoning|provider|access/iu.test(field)),
      text: document.querySelector("#reviewsSettingsForm").textContent.replace(/\s+/gu, " "),
    }));
    eq("real settings: the form shows the server's prompt, phrases and repository folder", {
      prompt: form.prompt, phrases: form.phrases, repositories: form.repositories,
    }, {
      prompt: server.settings.prompt, phrases: server.preferences.verdictPhrases, repositories: [["acme/app", real.repo]],
    });
    check("real settings: Codex reasoning is shown read-only (no model/effort/access field)",
      form.agentInputs.length === 0 && /reasoning ultra/u.test(form.text), JSON.stringify(form.agentInputs));
    // A server without the owner's REVIEWS_CODEX_BYPASS=1 runs reviews sandboxed
    // (phase 0 increment 0.10), and says so.
    check("real settings: the default server's Codex is sandboxed, labelled truthfully",
      form.text.includes("workspace-write access · approvals: on-request") && !form.text.includes("Full access") &&
      !form.text.includes("same as your normal sessions"), form.text.slice(0, 400));

    await page.waitForFunction(() => /left 1 checkout behind/u.test(document.querySelector("#reviewsSettingsForm [data-cleanup]")?.textContent || ""), WAIT);
    await clickStable(page, '#reviewsSettingsForm [data-act="cleanup-run"]');
    await page.waitForFunction(() => document.querySelector("#reviewsSettingsForm .reviews-settings-cleanup-result"), { timeout: 15000 });
    const result = await page.evaluate(() => document.querySelector("#reviewsSettingsForm .reviews-settings-cleanup-result").textContent.replace(/\s+/gu, " ").trim());
    check("real cleanup: [Remove them] removes the old checkout the server listed", result.startsWith("Removed 1 checkout") && !fs.existsSync(legacy), result);

    const phrase = "post the findings to the pr as a review. only the findings. dont approve";
    const setField = (field, value) => page.evaluate((name, text) => {
      const input = document.querySelector(`#reviewsSettingsForm [data-field="${CSS.escape(name)}"]`);
      input.focus();
      input.value = text;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, field, value);
    await setField("verdictPhrases.postFindings", phrase);
    await page.click("#reviewsSettingsSave");
    await page.waitForFunction(() => document.querySelector("#reviewsSettings").hidden, WAIT);
    const sent = callsTo("PATCH /api/pr-reviews/settings").at(-1)?.body;
    check("real save: the PATCH carries only the changed phrase", JSON.stringify(Object.keys(sent || {})) === '["verdictPhrases"]'
      && sent.verdictPhrases.postFindings === phrase, JSON.stringify(sent));
    const saved = (await real.api("GET", "/api/pr-reviews")).json;
    eq("real save: the server persisted it (and kept the other phrases)", saved?.preferences?.verdictPhrases,
      { ...server.preferences.verdictPhrases, postFindings: phrase });
  });

  let run = null;
  await step("real launch: ⏎ in the queue starts a session on the Reviews page", async () => {
    await page.evaluate(() => document.activeElement?.blur?.());
    await openDropdown(page);
    for (let i = 0; i < 16 && (await dropdownState(page)).selected !== KEY; i += 1) await press(page, "j");
    eq("real keys: j walks the queue to #12760", (await dropdownState(page)).selected, KEY);
    await press(page, "Enter");
    check("real launch: ⏎ posts one launch", await waitForCalls("POST /api/pr-reviews/runs", 1));
    eq("real launch: for #12760 with no add-ons", Object.keys(callsTo("POST /api/pr-reviews/runs")[0]?.body || {}).sort(), ["clientRequestId", "number", "repository"]);
    run = await until(async () => (await real.api("GET", "/api/pr-reviews")).json?.cards?.find((card) => card.key === KEY)?.run || null);
    check("real launch: the server tracks the run and its terminal", Boolean(run?.id && run.terminalId), JSON.stringify(run)?.slice(0, 200));
    await page.waitForFunction((runId) => !document.querySelector("#reviewsView").hidden
      && document.querySelector(`.reviews-window[data-run-id="${runId}"]`)?.classList.contains("is-focused"), { timeout: 10000 }, run.id);
    check("real launch: the queue closes and the Reviews page shows the focused session", await page.evaluate(() => document.querySelector("#prReviewsDropdown").hidden));
    const footAgent = await page.evaluate(() => document.querySelector(".reviews-side-foot .reviews-foot-agent")?.textContent || "");
    check("real launch: the Reviews page footer names the default server's sandbox", /· workspace-write access ·/u.test(footAgent), footAgent);
    const start = await until(() => real.codexStarts()[0] || null);
    check("real launch: Codex runs in the mapped repository folder", start?.cwd === real.repo, JSON.stringify(start?.cwd));
    // The server's decision rides the descriptor to the shell's claim helper.
    const claimed = path.join(real.harness.stateDir, "pr-reviews", "launches", `${run.terminalId}.json.claimed`);
    let codexPermission = null;
    try { codexPermission = JSON.parse(fs.readFileSync(claimed, "utf8")).codexPermission; } catch { /* checked below */ }
    const argv = start?.argv || [];
    const at = argv.indexOf("--sandbox");
    check("real launch: the default server's Codex runs sandboxed (descriptor, then argv)",
      codexPermission === "sandbox" && !argv.includes("--dangerously-bypass-approvals-and-sandbox") &&
      JSON.stringify(argv.slice(at, at + 4)) === JSON.stringify(["--sandbox", "workspace-write", "--ask-for-approval", "on-request"]),
      JSON.stringify({ codexPermission, argv: argv.filter((arg) => !arg.startsWith("hooks.")).slice(0, 12) }));
  });
  if (!run?.id) return;

  await step("real toast: READY → [Open] lands on the session and reads the card", async () => {
    const ready = await until(async () => (await real.api("GET", `/api/pr-reviews/runs/${run.id}`)).json?.run?.state === "ready", 30_000, 250);
    check("real toast: the launch turn ends on Codex's Stop hook → READY", Boolean(ready) && real.stopHooks().length >= 1);
    await page.evaluate(() => document.querySelector("#reviewsView").focus());
    await press(page, "o");
    await page.waitForFunction(() => document.querySelector("#reviewsView").hidden, WAIT);
    await page.waitForSelector(".toast-review:not(.dismissing)", { timeout: 20000 });
    const toast = await page.evaluate(() => {
      const el = document.querySelector(".toast-review:not(.dismissing)");
      return {
        title: el.querySelector(".toast-title")?.textContent.trim(),
        body: el.querySelector(".toast-body")?.textContent.trim(),
        actions: [...el.querySelectorAll(".toast-action")].map((button) => ({
          label: button.textContent.trim(), primary: button.classList.contains("is-primary"),
        })),
      };
    });
    eq("real toast: 'Review ready · #12760' with [Open] (primary) and [Later]", toast, {
      title: "Review ready · #12760", body: "Typo in README", actions: [{ label: "Open", primary: true }, { label: "Later", primary: false }],
    });
    await shot(page, "real-toast", [".toast-review"], 6);
    const acks = api.acks.length;
    await page.click(".toast-review:not(.dismissing) .toast-action.is-primary");
    await page.waitForFunction((runId) => !document.querySelector("#reviewsView").hidden
      && document.querySelector(`.reviews-window[data-run-id="${runId}"]`)?.classList.contains("is-focused"), { timeout: 10000 }, run.id);
    check("real toast: [Open] lands on the Reviews page with that session focused", true);
    eq("real toast: [Open] routed the run id", await page.evaluate(() => window.__probeReviewOpens.at(-1)), { runId: run.id });
    const ack = await until(() => api.acks.slice(acks).find((entry) => entry?.id === `reviews:${run.id}`) || null, 3000, 50);
    eq("real toast: [Open] marks the card read via the global center", ack, { id: `reviews:${run.id}`, command: "read", widgetId: "global-center" });
    const entity = await until(async () => ((await real.api("GET", "/api/notifications")).json?.notifications || [])
      .find((entry) => entry.id === `reviews:${run.id}` && entry.state === "read") || null, 5000);
    check("real toast: the server's reviews card is read", Boolean(entity));
  });

  await step("real isolation and hygiene", async () => {
    const live = (await real.api("GET", "/api/notifications")).json?.notifications || [];
    const history = (await real.api("GET", "/api/notifications/history")).json?.history || [];
    const tasks = (await real.api("GET", "/api/tasks")).json?.tasks || [];
    check("real isolation: no agent:<id> card for the review terminal",
      ![...live, ...history].some((entry) => entry.id === `agent:${run.terminalId}`));
    check("real isolation: no WAKE hot item for the review terminal", !tasks.some((task) => task.id === `hot:${run.terminalId}`));
    const gh = real.ghReadOnly();
    check("real: the fake gh only ever saw `gh api --method GET` reads", gh.calls > 0 && gh.bad.length === 0, JSON.stringify(gh.bad.slice(0, 2)));
    check("real: the real gh was never invoked", real.realGhAttempts() === "", real.realGhAttempts());
  });
  check("no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}

async function runContractMode() {
  await bootServer({ REPORT_VIEWER_PR_REVIEWS: "0" });
  // The profile under the harness dir, so its sweep ends Chrome with the server.
  browser = await launchBrowser({
    dir: harness.baseDir,
    headless: true,
    args: ["--no-first-run", "--disable-background-networking", "--no-sandbox", "--disable-dev-shm-usage"],
  });
  const page = await newPage();
  await chipScenarios(page);
  await dropdownScenarios(page);
  await loginSuffixScenarios(page);
  await unmappedScenarios(page);
  await settingsScenarios(page);
  await toastScenarios(page);
  await layerScenarios(page);
  await quietChipScenarios(page);
  await transientExitScenarios(page);
  await hostBlockedScenarios(page);
  await entryFocusScenarios(page);
  check("contract: every served snapshot/error/cleanup body passes the contract shape checks", api.served.length === 0, api.served.slice(0, 3).join(" | "));
  check("no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
}

try {
  if (CONTRACT) await runContractMode();
  else await runRealServerMode();
} catch (error) {
  check("harness ran to completion", false, error?.stack || String(error));
  const logs = harness?.logs() || real?.harness.logs();
  if (logs) process.stdout.write(`\n--- server log (tail) ---\n${logs.slice(-2000)}\n`);
} finally {
  await teardown();
}
if (SHOTS) console.log(`  screenshots: ${SHOTS}`);
finish(CONTRACT ? "PR reviews browser (contract)" : "PR reviews browser");
