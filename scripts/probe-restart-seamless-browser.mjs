#!/usr/bin/env node
// Isolated server + headless browser probe for restart awareness (restart-speed
// item 6, public/js/core/server-restart.js): one page holding 9 sockets
// (notifications, events, workspaces, tasks, 4 workspace terminals and an
// in-page Reviews terminal view) rides announced server restarts without UI
// flicker.
//
// Scenarios, all in ONE page (a second page joins for the last one):
//   1. fresh page, announced restart (~1s refused window, a 2nd restart follows)
//   2. late 1012 from the already-replaced generation: the window opens "already
//      back", each close handler connects synchronously, and exactly one
//      reconnect follows per socket (no fallback timer over it)
//   3. unannounced SIGKILL: the watchdog pill and terminal titles flip at once
//   4. unannounced SIGKILL while a restart window still lingers after server
//      back (a slow queued connect): still immediate
//   5. the NEW server refuses a server-back connect mid-handshake while the
//      announced drop's quiet period still runs: nothing announced that close,
//      so the pill, its terminal's title and the Reviews status show at once
//   6. the page ages (--age-ms, default 240000 = 4 min; --quick skips it)
//   7. aged page, announced restart with a ~1s refused window
//   8. aged page, announced restart with a ~4s refused window
//   9. announced restart with typing: a key typed into the focused terminal and
//      a normal-mode Shift+Escape as the shutdown frame lands, then a
//      normal-mode Shift+Escape into another terminal and Shift+Enter into the
//      Reviews view during the outage, each show their cue at once (dropped
//      input is never silent, and never reported as "Sent Escape")
//  10. long outage (~10s down): the cues appear at ~5s (pill hard cap 8s from the
//      first signal); a dropped keystroke reveals its terminal's cue at once
//  11. two viewers (page A controls, page B follows): an announced restart keeps
//      A in control with no geometry change from B; a prompt reconnect of A's
//      dropped socket reclaims control, one landing >60s after its drop demotes
// Announced checks: the pill (hidden / is-offline), every terminal title and
// the Reviews status line sampled every animation frame AND on every DOM
// mutation never change; no WebSocket is constructed between the restart signal
// and the prober's first new-boot-id answer; the reconnects are CAUSED by that
// answer through the queue — the focused terminal is constructed first within
// FIRST_CONNECT_MS of it, then notifications, events, workspaces, tasks, then
// the other terminals (RESTART_PRIORITY order, which a fallback-timer path can't
// produce),
// never more than MAX_CONNECTING at once; the server then holds exactly ONE
// socket per channel (the stores' _test/stats, the events socket's
// /api/diagnostics `events`) and per terminal (an observer's
// ready.viewers === 2), and the page holds exactly one OPEN socket per URL.
// The events socket (5.18) carries terminals and, since 5.19, the requests
// (REQUESTS=1 here) and slack push topics: the page opens no EventSource, and
// after every restart its new socket's `ready` carries the new boot id, its
// subscribe names all three topics, each is answered with its full frame, and
// each topic's resync runs (a quiet inventory, Slack's full activity resync,
// the requests ship check's GET). A down socket opens no stream: no EventSource
// is even built during any restart scenario or the late 1012 (a stream built and
// closed before it opened counts too). "Every EventSource reopened" applies only
// to a page that opened one.
//
// Usage: node scripts/probe-restart-seamless-browser.mjs [--quick] [--age-ms N] [--verbose]
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { bootProbeServer, check, connectTerminal, finish, launchBrowser, sleep, tmpDir } from "./probe-lib.mjs";

const VERBOSE = process.argv.includes("--verbose");
const QUICK = process.argv.includes("--quick");
const ageArg = process.argv.indexOf("--age-ms");
const AGE_MS = QUICK ? 0 : ageArg > 0 ? Number(process.argv[ageArg + 1]) : 240000;
const WORKSPACE_TERMINALS = 4;
// A loose ceiling only; the causal queue checks below are what pin 6a.
const OPEN_AFTER_ANSWER_MS = 2000;
// The queue starts inside the prober's own fetch callback (measured +0-5ms).
const FIRST_CONNECT_MS = 150;
// core/server-restart.js MAX_CONNECTING / CONNECT_SLOT_MS.
const MAX_CONNECTING = 4;
const CONNECT_SLOT_MS = 3000;
const CUE_IMMEDIATE_MS = 250;
// core/server-restart.js QUIET_MS: the announced drop's quiet deadline.
const QUIET_MS = 5000;
const CONNECTION_LOST = "Connection lost · reconnecting…";
const RESTART_INPUT_STATUS = "Terminal input was not sent while the server restarts — retry after reconnect";
const SENT_ESCAPE_STATUS = "Sent Escape - Terminal";

const tmp = tmpDir("restart-fe", { reap: true });
for (const d of ["workspaces", "app", "reports"]) fs.mkdirSync(path.join(tmp, d), { recursive: true });

const SOCKET_PATHS = {
  notifications: "/api/notifications/socket",
  events: "/api/events/socket",
  workspaces: "/api/workspaces/socket",
  tasks: "/api/tasks/socket",
};
const terminalPath = (id) => `/api/terminals/${encodeURIComponent(id)}/socket`;
// The events socket's topics this page subscribes (terminals.js; the slack
// widget and the requests console through host.events, 5.19).
const EVENT_TOPICS = ["terminals", "slack", "requests"];
const PUSH_TOPICS = EVENT_TOPICS.filter((topic) => topic !== "terminals");

// --- page instrumentation (installed before any app script runs) -------------
function instrument() {
  // ws/es/fetches/states/resizes are plain records (returned to the probe);
  // sockets[i] is the live WebSocket behind ws[i]. divert[path] = a URL the
  // next connect to that path dials instead (once), still recorded as `path`.
  // events: the events socket's frames ({at, ws, dir, type, ...}); resyncs: each
  // topic's resync seen in the app ({at, topic}).
  const log = { ws: [], sockets: [], es: [], fetches: [], states: [], resizes: [], events: [], resyncs: [], divert: {}, frameCount: 0 };
  window.__rs = log;
  const EVENTS_PATH = "/api/events/socket";
  const noteEventsFrame = (ws, dir, data) => {
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (!frame || typeof frame.type !== "string") return;
    log.events.push({
      at: Date.now(), ws, dir, type: frame.type, bootId: frame.bootId ?? null,
      topics: Array.isArray(frame.topics) ? frame.topics : null, full: frame.full === true, seq: frame.seq ?? null,
    });
  };
  window.addEventListener("terminals:inventory", (event) => {
    if (event.detail?.baseline === true) log.resyncs.push({ at: Date.now(), topic: "terminals" });
  });
  window.addEventListener("slack:activity-changed", (event) => {
    if (event.detail?.full === true) log.resyncs.push({ at: Date.now(), topic: "slack" });
  });
  const NativeWebSocket = window.WebSocket;
  function TrackedWebSocket(url, protocols) {
    const recPath = new URL(String(url), location.href).pathname;
    const divert = log.divert[recPath];
    if (divert) delete log.divert[recPath];
    const target = divert || url;
    const socket = protocols === undefined ? new NativeWebSocket(target) : new NativeWebSocket(target, protocols);
    const rec = { id: log.ws.length, path: recPath, diverted: Boolean(divert), at: Date.now(), openedAt: 0, closedAt: 0, code: 0, reason: "", rewriteClose: null };
    log.ws.push(rec);
    log.sockets.push(socket);
    if (recPath === EVENTS_PATH) socket.addEventListener("message", (event) => noteEventsFrame(rec.id, "in", event.data));
    socket.addEventListener("open", () => {
      rec.openedAt = Date.now();
    });
    // Registered before the app's own listener: a probe-initiated close can be
    // re-delivered as a different close (e.g. a 1012 from a retired generation,
    // which a client cannot send) on the now-CLOSED socket.
    socket.addEventListener("close", (event) => {
      if (event.isTrusted && rec.rewriteClose) {
        const init = rec.rewriteClose;
        rec.rewriteClose = null;
        event.stopImmediatePropagation();
        socket.dispatchEvent(new CloseEvent("close", init));
        return;
      }
      rec.closedAt = Date.now();
      rec.code = event.code;
      rec.reason = event.reason;
    });
    return socket;
  }
  Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket);
  TrackedWebSocket.prototype = NativeWebSocket.prototype;
  Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: TrackedWebSocket });
  // Every geometry message the page sends (claims and fits).
  const nativeSend = NativeWebSocket.prototype.send;
  NativeWebSocket.prototype.send = function send(data) {
    if (typeof data === "string" && new URL(this.url).pathname === EVENTS_PATH) {
      noteEventsFrame(log.sockets.indexOf(this), "out", data);
    }
    if (typeof data === "string" && data.includes('"type":"resize"')) {
      try {
        const message = JSON.parse(data);
        log.resizes.push({ path: new URL(this.url).pathname, at: Date.now(), cols: message.cols, rows: message.rows, fit: message.fit ?? 0, claim: message.claim ?? 0 });
      } catch {
        /* not ours to judge */
      }
    }
    return nativeSend.call(this, data);
  };

  const NativeEventSource = window.EventSource;
  function TrackedEventSource(url, init) {
    const source = new NativeEventSource(url, init);
    const rec = { path: new URL(String(url), location.href).pathname, at: Date.now(), opens: [], errors: [], source };
    log.es.push(rec);
    source.addEventListener("open", () => rec.opens.push(Date.now()));
    source.addEventListener("error", () => rec.errors.push(Date.now()));
    return source;
  }
  Object.setPrototypeOf(TrackedEventSource, NativeEventSource);
  TrackedEventSource.prototype = NativeEventSource.prototype;
  Object.defineProperty(window, "EventSource", { configurable: true, writable: true, value: TrackedEventSource });

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const raw = typeof input === "string" ? input : input?.url || String(input);
    const isConfig = new URL(raw, location.href).pathname === "/api/config";
    const started = Date.now();
    // The requests console's ship check (its resync) reads the list.
    if (new URL(raw, location.href).pathname === "/api/requests") log.resyncs.push({ at: started, topic: "requests" });
    try {
      const response = await nativeFetch(input, init);
      if (isConfig) {
        const rec = { started, at: Date.now(), status: response.status, bootId: null };
        log.fetches.push(rec);
        response.clone().json().then((body) => { rec.bootId = body?.bootId ?? null; }, () => {});
      }
      return response;
    } catch (error) {
      if (isConfig) log.fetches.push({ started, at: Date.now(), status: 0, bootId: null });
      throw error;
    }
  };

  // Pill + titles + Reviews status + status line, recorded on every animation
  // frame AND on every DOM mutation (a change between two frames still counts).
  let last = "";
  const snapshot = () => {
    const pill = document.querySelector("#notifWatchdog");
    const titles = {};
    for (const el of document.querySelectorAll(".terminal-window[data-terminal-id]")) {
      titles[el.dataset.terminalId] = el.querySelector(".terminal-title")?.textContent ?? "";
    }
    const review = window.__reviewStatus?.length ? window.__reviewStatus[window.__reviewStatus.length - 1].text : null;
    const status = document.querySelector("#status")?.textContent ?? null;
    return { hidden: pill ? pill.hidden : null, offline: pill ? pill.classList.contains("is-offline") : null, titles, review, status };
  };
  const record = () => {
    const state = snapshot();
    const key = JSON.stringify(state);
    if (key === last) return;
    last = key;
    log.states.push({ t: Date.now(), ...state });
  };
  window.__rsRecord = record;
  const tick = () => {
    log.frameCount += 1;
    record();
    requestAnimationFrame(tick);
  };
  document.addEventListener("DOMContentLoaded", () => {
    new MutationObserver(record).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["hidden", "class"] });
    requestAnimationFrame(tick);
  });
}

let harness = null;
let browser = null;
let sink = null;
let refuser = null;

const json = async (route, init) => (await fetch(`http://127.0.0.1:${harness.port}${route}`, init)).json();
const post = (route, body) =>
  json(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

async function bootIdNow() {
  try {
    const response = await fetch(`http://127.0.0.1:${harness.port}/api/config`);
    return response.ok ? (await response.json()).bootId : null;
  } catch {
    return null;
  }
}

// Node-side: the first time the NEW server answers /api/config (20ms poll).
function watchFirstAnswer(oldBootId) {
  let stopped = false;
  const result = { at: 0, bootId: null };
  const done = (async () => {
    while (!stopped) {
      const bootId = await bootIdNow();
      if (bootId && bootId !== oldBootId) {
        result.at = Date.now();
        result.bootId = bootId;
        return;
      }
      await sleep(20);
    }
  })();
  // Called once the new server is up: give the poll a moment to see it.
  const stop = async () => {
    const deadline = Date.now() + 3000;
    while (!result.at && Date.now() < deadline) await sleep(10);
    stopped = true;
    return done;
  };
  return { result, stop };
}

async function waitForPage(page, fn, arg, timeout, label) {
  try {
    await page.waitForFunction(fn, { timeout, polling: 50 }, arg);
    return true;
  } catch (error) {
    if (VERBOSE) console.log(`    wait failed (${label}): ${error.message}`);
    return false;
  }
}

// Every channel and terminal socket open, every workspace view past `ready`.
function pageRecovered({ paths, terminalCount }) {
  const open = (p) => window.__rs.ws.filter((r) => r.path === p && r.openedAt && !r.closedAt).length;
  if (!paths.every((p) => open(p) === 1)) return false;
  const views = [...window.__terminalViews.values()];
  return views.length === terminalCount && views.every((v) => v.socket?.readyState === 1 && v.control !== null);
}

// The terminal the user types into: active window + edit mode + DOM focus.
// Its restart registration is the queue's focusedTerminal priority.
async function focusEditTerminal(page, id) {
  return page.evaluate(async (tid) => {
    const { setActiveWindow, setVimMode } = await import("/js/window.js");
    setActiveWindow({ type: "terminal", terminalId: tid });
    setVimMode("edit");
    window.__terminalViews.get(tid).terminal.focus();
    return window.__terminalViews.get(tid).body.contains(document.activeElement);
  }, id);
}

async function serverSideSingles(label, ids) {
  const [notif, ws, tasks] = await Promise.all([
    json("/api/notifications/_test/stats"),
    json("/api/workspaces/_test/stats"),
    json("/api/tasks/_test/stats"),
  ]);
  // The events socket's count is /api/diagnostics `events` (its stats()); a
  // close the server has not processed yet may trail by a moment, a duplicate
  // held until the 15s keepalive would not.
  let events = null;
  for (const deadline = Date.now() + 3000; ; await sleep(100)) {
    events = (await json("/api/diagnostics")).events?.connections ?? null;
    if (events === 1 || Date.now() > deadline) break;
  }
  check(
    `${label}: server holds exactly one socket per channel (notifications/events/workspaces/tasks)`,
    notif.connections === 1 && events === 1 && ws.connections === 1 && tasks.connections === 1,
    JSON.stringify({ notifications: notif.connections, events, workspaces: ws.connections, tasks: tasks.connections }),
  );
  const viewers = {};
  for (const id of ids) {
    const observer = await connectTerminal(harness.port, id);
    const deadline = Date.now() + 5000;
    while (!observer.ready && Date.now() < deadline) await sleep(20);
    viewers[id.slice(0, 8)] = observer.ready?.viewers ?? null;
    observer.close();
    await observer.closed;
    await sleep(50);
  }
  check(
    `${label}: server holds exactly one page socket per terminal (observer sees viewers === 2)`,
    Object.values(viewers).every((v) => v === 2),
    JSON.stringify(viewers),
  );
}

async function snapshotSegment(page, since) {
  return page.evaluate((t0) => ({
    ws: window.__rs.ws.filter((r) => r.at >= t0 || r.closedAt >= t0 || !r.closedAt),
    es: window.__rs.es.map((r) => ({ path: r.path, at: r.at, opens: r.opens, errors: r.errors, readyState: r.source.readyState })),
    fetches: window.__rs.fetches.filter((r) => r.at >= t0),
    states: window.__rs.states.filter((s) => s.t >= t0),
    resizes: window.__rs.resizes.filter((r) => r.at >= t0),
    events: window.__rs.events.filter((e) => e.at >= t0),
    resyncs: window.__rs.resyncs.filter((e) => e.at >= t0),
    lastStateBefore: [...window.__rs.states].reverse().find((s) => s.t < t0) || null,
    frameCount: window.__rs.frameCount,
    at: Date.now(),
  }), since);
}

const socketName = (p, reviewId) =>
  p.startsWith("/api/terminals/")
    ? `term:${decodeURIComponent(p.split("/")[3]).slice(0, 8)}${p === terminalPath(reviewId) ? "(review)" : ""}`
    : p.split("/")[2];

async function restartScenario(page, label, { extraDownMs = 0, unannounced = false, ids, reviewId, focusedId, prepare = null, duringOutage = null }) {
  const trackedPaths = [...Object.values(SOCKET_PATHS), ...ids.map(terminalPath), terminalPath(reviewId)];
  if (focusedId) check(`${label}: the focused terminal holds DOM focus in edit mode`, await focusEditTerminal(page, focusedId));
  if (prepare) await prepare();
  const pre = await page.evaluate(() => {
    window.__rsRecord();
    const s = window.__rs.states[window.__rs.states.length - 1];
    return { state: s, frameCount: window.__rs.frameCount, at: Date.now() };
  });
  const oldBootId = await bootIdNow();
  const t0 = Date.now();
  const watcher = watchFirstAnswer(oldBootId);
  let exitAt;
  if (unannounced) {
    harness.kill9();
    exitAt = Date.now();
  } else {
    await harness.stop();
    exitAt = Date.now();
  }
  const outageTask = duringOutage ? duringOutage(t0) : null;
  if (extraDownMs) await sleep(extraDownMs);
  await harness.start();
  await watcher.stop();
  await outageTask;
  const answer = watcher.result;
  const recovered = await waitForPage(
    page,
    pageRecovered,
    { paths: trackedPaths, terminalCount: ids.length },
    30000,
    `${label} recovery`,
  );
  const recoveredAt = Date.now();
  check(`${label}: every socket reconnected`, recovered);
  await sleep(300); // let a straggling duplicate (if any) show up
  const seg = await snapshotSegment(page, t0);
  const refused = answer.at ? answer.at - exitAt : null;

  const closes = seg.ws.filter((r) => r.closedAt >= t0 && trackedPaths.includes(r.path));
  const signalAt = Math.min(...closes.map((r) => r.closedAt));
  const newBootId = answer.bootId;
  const backFetch = seg.fetches.find((f) => f.bootId === newBootId && f.status === 200);
  const backAt = backFetch ? backFetch.at : Infinity;

  // Per-socket: first post-signal open vs the server's first answer.
  const latencies = {};
  for (const p of trackedPaths) {
    const opened = seg.ws.filter((r) => r.path === p && r.at >= signalAt && r.openedAt).sort((a, b) => a.openedAt - b.openedAt)[0];
    latencies[socketName(p, reviewId)] = opened && answer.at ? opened.openedAt - answer.at : null;
  }
  const latencyValues = Object.values(latencies).filter((v) => v !== null);
  console.log(
    `    [${label}] refused window ${refused}ms; page saw back +${Number.isFinite(backAt) && answer.at ? backAt - answer.at : "?"}ms after first answer; ` +
      `socket opens after first answer (ms): ${JSON.stringify(latencies)}; max ${Math.max(...latencyValues)}ms`,
  );

  const openNow = {};
  for (const p of trackedPaths) openNow[p] = seg.ws.filter((r) => r.path === p && r.openedAt && !r.closedAt).length;
  check(`${label}: page holds exactly one OPEN socket per URL`, Object.values(openNow).every((n) => n === 1), JSON.stringify(openNow));

  // SSE: every stream open before the restart reopens natively (wave-1 retry);
  // only for a page that opened one (5.19: the pushes ride the events socket).
  if (seg.es.some((r) => r.opens.length)) {
    const esStale = seg.es.filter((r) => r.opens.length && r.readyState !== 1).map((r) => r.path);
    check(`${label}: every EventSource reopened`, esStale.length === 0, JSON.stringify(esStale));
    const esReopen = seg.es
      .map((r) => ({ path: r.path, at: r.opens.find((t) => t >= signalAt) }))
      .filter((r) => r.at)
      .map((r) => `${r.path}:+${answer.at ? r.at - answer.at : "?"}ms`);
    if (esReopen.length) console.log(`    [${label}] SSE reopen after first answer: ${esReopen.join(", ")}`);
  }
  eventsSocketChecks(label, seg, { newBootId, signalAt });
  await noStreamCheck(label, seg, t0);

  return { pre, seg, t0, exitAt, signalAt, backAt, answer, oldBootId, recoveredAt, latencies, latencyValues, closes, refused, trackedPaths };
}

// The events socket after a restart: the current one (opened after the signal)
// got `ready` with the new boot id offering every topic, subscribed to all of
// them, and got each one's full frame; each topic's resync then ran in the app.
function eventsSocketChecks(label, seg, { newBootId, signalAt }) {
  const current = seg.ws.filter((r) => r.path === SOCKET_PATHS.events && r.at >= signalAt && r.openedAt && !r.closedAt).pop();
  const frames = current ? seg.events.filter((e) => e.ws === current.id) : [];
  const ready = frames.find((e) => e.dir === "in" && e.type === "ready");
  const subscribed = frames.filter((e) => e.dir === "out" && e.type === "subscribe").flatMap((e) => e.topics || []);
  const fulls = frames.filter((e) => e.dir === "in" && e.full).map((e) => e.type);
  check(
    `${label}: the events socket re-subscribed on the new server: ready carries the new bootId and offers ${EVENT_TOPICS.join("/")}, its subscribe names each, each answered with its full frame`,
    Boolean(ready) && Boolean(newBootId) && ready.bootId === newBootId
      && EVENT_TOPICS.every((topic) => ready.topics?.includes(topic) && subscribed.includes(topic) && fulls.includes(topic)),
    JSON.stringify({ socket: current?.id ?? null, ready: ready ? { bootId: ready.bootId, topics: ready.topics } : null, newBootId, subscribed, fulls }),
  );
  const ran = Object.fromEntries(EVENT_TOPICS.map((topic) => [topic, Boolean(ready) && seg.resyncs.some((r) => r.topic === topic && r.at >= ready.at)]));
  check(
    `${label}: each topic's resync ran after that ready (terminals: a quiet inventory; slack: a full activity resync; requests: the ship check's GET)`,
    Object.values(ran).every(Boolean),
    JSON.stringify(ran),
  );
}

// A down socket opens no stream (5.19): with /api/config `eventsSocket` on and the
// current events socket's `ready` offering both push topics, no EventSource is BUILT
// from the scenario's start on, opened or not. A close read as "not offered" builds
// both while the server is down, and the next `ready` closes them before they ever
// open, so the "every EventSource reopened" check (opened streams only) never sees them.
async function noStreamCheck(label, seg, since) {
  const current = seg.ws.filter((r) => r.path === SOCKET_PATHS.events && r.at >= since && r.openedAt && !r.closedAt).pop();
  const ready = current ? seg.events.find((e) => e.ws === current.id && e.dir === "in" && e.type === "ready") : null;
  const eventsSocket = (await json("/api/config").catch(() => null))?.eventsSocket ?? null;
  const offered = PUSH_TOPICS.every((topic) => ready?.topics?.includes(topic));
  const built = seg.es.filter((r) => r.at >= since).map((r) => ({ path: r.path, at: r.at - since, opens: r.opens.length }));
  check(
    `${label}: eventsSocket on and the new ready offers ${PUSH_TOPICS.join("/")}, and no EventSource was built since the scenario began, opened or not (a down socket opens no stream)`,
    eventsSocket === true && offered && built.length === 0,
    JSON.stringify({ eventsSocket, readyTopics: ready?.topics ?? null, built }),
  );
}

// The server-back fetch CAUSES the reconnects, through the queue: the first
// MAX_CONNECTING start inside its callback in RESTART_PRIORITY order, the rest
// as slots free. A fallback-timer path dials on its own 500ms×n grid, in close
// order, all at once — none of these hold for it.
function queueChecks(label, r, { reviewId, focusedId }) {
  const { seg, backAt, trackedPaths } = r;
  const rank = (p) =>
    p === terminalPath(focusedId) ? 0
      : p === SOCKET_PATHS.notifications ? 1
        : p === SOCKET_PATHS.events ? 2
          : p === SOCKET_PATHS.workspaces ? 3
            : p === SOCKET_PATHS.tasks ? 4
              : 5;
  // seg.ws is in construction order.
  const built = Number.isFinite(backAt) ? seg.ws.filter((rec) => trackedPaths.includes(rec.path) && rec.at >= backAt) : [];
  const ranks = built.map((rec) => rank(rec.path));
  const order = built.map((rec) => `${socketName(rec.path, reviewId)}@+${rec.at - backAt}`);
  check(
    `${label}: the server-back answer starts the queue — the focused terminal is constructed first, within ${FIRST_CONNECT_MS}ms`,
    built.length > 0 && ranks[0] === 0 && built[0].at - backAt <= FIRST_CONNECT_MS,
    JSON.stringify(order),
  );
  check(
    `${label}: one connect per socket in RESTART_PRIORITY order (focused terminal, notifications, events, workspaces, tasks, then terminals)`,
    built.length === trackedPaths.length &&
      JSON.stringify(ranks.slice(0, 5)) === "[0,1,2,3,4]" &&
      ranks.every((value, i) => i === 0 || value >= ranks[i - 1]),
    JSON.stringify(order),
  );
  const ends = built.map((rec) => Math.min(rec.openedAt || Infinity, rec.closedAt || Infinity, rec.at + CONNECT_SLOT_MS));
  let peak = 0;
  for (const rec of built) peak = Math.max(peak, built.filter((other, j) => other.at <= rec.at && ends[j] > rec.at).length);
  check(`${label}: never more than ${MAX_CONNECTING} sockets connecting at once`, peak > 0 && peak <= MAX_CONNECTING, `peak ${peak}`);
}

function announcedChecks(label, r, { ids, reviewId, focusedId, exemptTitleIds = [], reviewMayChange = false }) {
  const { pre, seg, signalAt, backAt, latencyValues, closes, trackedPaths } = r;
  check(
    `${label}: the restart was announced (1012 closes carrying the old boot id)`,
    closes.length >= trackedPaths.length && closes.every((c) => c.code === 1012 && /^server restart \S+$/.test(c.reason)),
    JSON.stringify(closes.map((c) => [c.path.split("/").slice(2, 4).join("/"), c.code, c.reason]).slice(0, 10)),
  );
  // Everything from the signal until the snapshot (300ms past recovery).
  const during = seg.states.filter((s) => s.t >= signalAt);
  const baseline = pre.state;
  const pillFlips = during.filter((s) => s.offline || s.hidden !== baseline.hidden);
  check(`${label}: watchdog pill never flickered (no is-offline, hidden unchanged)`, pillFlips.length === 0, JSON.stringify(pillFlips.slice(0, 3)));
  const quietIds = ids.filter((id) => !exemptTitleIds.includes(id));
  const titleFlips = during.filter((s) => quietIds.some((id) => s.titles[id] !== baseline.titles[id]));
  check(`${label}: terminal titles never changed`, titleFlips.length === 0, JSON.stringify(titleFlips.slice(0, 3).map((s) => s.titles)));
  if (!reviewMayChange) {
    const reviewFlips = during.filter((s) => s.review !== baseline.review);
    check(`${label}: Reviews status never changed (no Connecting… / Connection lost)`, reviewFlips.length === 0, JSON.stringify(reviewFlips.slice(0, 3).map((s) => s.review)));
  }
  const early = seg.ws.filter((rec) => rec.at >= signalAt && rec.at < backAt);
  check(
    `${label}: zero WebSocket constructions between the restart signal and server back`,
    Number.isFinite(backAt) && early.length === 0,
    `back=${Number.isFinite(backAt)} early=${JSON.stringify(early.map((e) => e.path))}`,
  );
  queueChecks(label, r, { reviewId, focusedId });
  check(
    `${label}: every socket opened within ${OPEN_AFTER_ANSWER_MS}ms of the server's first answer`,
    latencyValues.length === trackedPaths.length && Math.max(...latencyValues) <= OPEN_AFTER_ANSWER_MS,
    JSON.stringify(r.latencies),
  );
  // Proof the per-frame sampler kept running (headless on a loaded machine
  // paints well below 60fps; the MutationObserver catches every DOM change).
  const frames = seg.frameCount - pre.frameCount;
  const seconds = (seg.at - pre.at) / 1000;
  check(`${label}: sampled every animation frame (${Math.round(frames / seconds)} fps)`, frames / seconds >= 8, `${frames} frames in ${seconds}s`);
}

// An unannounced close (SIGKILL: 1006, no shutdown frame) shows every cue at once.
function unannouncedChecks(label, r, { ids, reviewId }) {
  const notifClose = r.closes.find((c) => c.path === SOCKET_PATHS.notifications);
  const pillAt = r.seg.states.find((s) => s.t >= r.t0 && s.offline)?.t;
  check(
    `${label}: pill shows is-offline within ${CUE_IMMEDIATE_MS}ms of the notification socket's close`,
    notifClose && pillAt !== undefined && pillAt - notifClose.closedAt <= CUE_IMMEDIATE_MS,
    `close=${notifClose?.code} delta=${pillAt !== undefined && notifClose ? pillAt - notifClose.closedAt : "never"}ms`,
  );
  const titleDeltas = ids.map((id) => {
    const close = r.closes.find((c) => c.path === terminalPath(id));
    const shown = r.seg.states.find((s) => s.t >= r.t0 && s.titles[id] === "disconnected")?.t;
    return close && shown !== undefined ? shown - close.closedAt : null;
  });
  check(
    `${label}: every terminal title reads "disconnected" within ${CUE_IMMEDIATE_MS}ms of its close`,
    titleDeltas.every((d) => d !== null && d <= CUE_IMMEDIATE_MS),
    JSON.stringify(titleDeltas),
  );
  const reviewLost = r.seg.states.find((s) => s.t >= r.t0 && s.review === CONNECTION_LOST);
  const reviewClose = r.closes.find((c) => c.path === terminalPath(reviewId));
  check(
    `${label}: Reviews status reads Connection lost within ${CUE_IMMEDIATE_MS}ms of its close`,
    Boolean(reviewLost && reviewClose) && reviewLost.t - reviewClose.closedAt <= CUE_IMMEDIATE_MS,
    reviewLost && reviewClose ? `+${reviewLost.t - reviewClose.closedAt}ms` : "never",
  );
  console.log(`    [${label}] reconnect after first answer (ms): ${JSON.stringify(r.latencies)}`);
}

// A 1012 from the already-replaced generation lands after the server is back
// (its close frame queued behind a backlog): the window opens "already back",
// so each close handler's registration connects synchronously. The handler
// must not also arm its fallback timer, which would tear that socket down.
async function lateCloseScenario(page, label, { retiredBootId, ids, reviewId, focusedId }) {
  const trackedPaths = [...Object.values(SOCKET_PATHS), ...ids.map(terminalPath), terminalPath(reviewId)];
  const targets = [terminalPath(ids[2]), SOCKET_PATHS.notifications, SOCKET_PATHS.events, SOCKET_PATHS.workspaces, SOCKET_PATHS.tasks];
  await focusEditTerminal(page, focusedId);
  const pre = await page.evaluate(() => {
    window.__rsRecord();
    return window.__rs.states[window.__rs.states.length - 1];
  });
  const t0 = await page.evaluate(({ paths, reason }) => {
    const at = Date.now();
    for (const p of paths) {
      const index = window.__rs.ws.findLastIndex((r) => r.path === p && r.openedAt && !r.closedAt);
      window.__rs.ws[index].rewriteClose = { code: 1012, reason, wasClean: true };
      window.__rs.sockets[index].close();
    }
    return at;
  }, { paths: targets, reason: `server restart ${retiredBootId}` });
  // Several fallback delays (500ms) pass: a duplicate would show by now.
  await sleep(2500);
  const recovered = await waitForPage(page, pageRecovered, { paths: trackedPaths, terminalCount: ids.length }, 10000, label);
  const seg = await snapshotSegment(page, t0);
  const closes = seg.ws.filter((r) => r.closedAt >= t0 && targets.includes(r.path));
  check(
    `${label}: each socket closed with the retired generation's 1012`,
    closes.length === targets.length && closes.every((c) => c.code === 1012 && c.reason === `server restart ${retiredBootId}`),
    JSON.stringify(closes.map((c) => [socketName(c.path, reviewId), c.code, c.reason])),
  );
  // Construction delay after this socket's own (re-delivered) close.
  const built = Object.fromEntries(targets.map((p) => {
    const closedAt = closes.find((c) => c.path === p)?.closedAt ?? t0;
    return [socketName(p, reviewId), seg.ws.filter((r) => r.path === p && r.at >= t0).map((r) => r.at - closedAt)];
  }));
  check(
    `${label}: exactly one reconnect per socket, started inside its close (no fallback timer over it)`,
    Object.values(built).every((list) => list.length === 1 && list[0] >= 0 && list[0] <= FIRST_CONNECT_MS),
    JSON.stringify(built),
  );
  const openNow = {};
  for (const p of trackedPaths) openNow[socketName(p, reviewId)] = seg.ws.filter((r) => r.path === p && r.openedAt && !r.closedAt).length;
  check(`${label}: every socket open again, one per URL`, recovered && Object.values(openNow).every((n) => n === 1), JSON.stringify(openNow));
  const during = seg.states.filter((s) => s.t >= t0);
  const pillFlips = during.filter((s) => s.offline || s.hidden !== pre.hidden);
  check(`${label}: watchdog pill never flickered`, pillFlips.length === 0, JSON.stringify(pillFlips.slice(0, 3)));
  const titleFlips = during.filter((s) => ids.some((id) => s.titles[id] !== pre.titles[id]));
  check(`${label}: terminal titles never changed`, titleFlips.length === 0, JSON.stringify(titleFlips.slice(0, 3).map((s) => s.titles)));
  await noStreamCheck(label, seg, t0);
}

const geometryOf = async (ids) => {
  const { terminals } = await json("/api/terminals");
  return Object.fromEntries(ids.map((id) => {
    const t = terminals.find((row) => row.id === id);
    return [id, t ? `${t.cols}x${t.rows}` : null];
  }));
};
const controlsOf = (page, ids) => page.evaluate((list) => list.map((id) => window.__terminalViews.get(id)?.control ?? null), ids);

try {
  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_WORKSPACES_DIR: path.join(tmp, "workspaces"),
      SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(tmp, "app"),
      REPORTS_DIR: path.join(tmp, "reports"),
      REPORT_VIEWER_FILE_ROOTS: `${tmp}:${os.tmpdir()}`,
      REPORT_VIEWER_TASKS: "1",
      REPORT_VIEWER_TASKS_TEST: "1",
      REPORT_VIEWER_NOTIF_TEST: "1",
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_WORKSPACES_TEST: "1",
      // The pr-reviews plugin ON (its manifest's probe.env): the in-page Reviews
      // view's module is its client/legacy/pr-review-terminal.js, served only
      // while the plugin runs (4.28b). The /dev/null gh seam makes this isolated
      // instance eligible (its poll fails), and no Codex runs.
      REPORT_VIEWER_PR_REVIEWS: "1",
      REPORT_VIEWER_PR_REVIEWS_GH: "/dev/null",
      REPORT_VIEWER_REAL_CODEX: "/dev/null",
      // The requests plugin, so its push topic rides the events socket beside
      // slack's (on through probe-lib's settings seed).
      REPORT_VIEWER_REQUESTS: "1",
    },
  });
  // A TCP listener that accepts and never answers: a WebSocket to it stays
  // CONNECTING, holding a queue slot (and so the restart window) open.
  sink = net.createServer(() => {});
  await new Promise((resolve) => sink.listen(0, "127.0.0.1", resolve));
  const sinkPort = sink.address().port;
  // An upgrade endpoint that holds each handshake until released, then
  // refuses it (503): the new generation turning a server-back connect away.
  const refusal = { held: new Set(), released: false };
  const refuse = (s) => s.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  refuser = net.createServer((s) => {
    s.on("error", () => {});
    s.once("data", () => {
      if (refusal.released) refuse(s);
      else refusal.held.add(s);
    });
  });
  await new Promise((resolve) => refuser.listen(0, "127.0.0.1", resolve));
  const refuserPort = refuser.address().port;

  // One workspace with 4 terminals (the snapshot opens it), plus one terminal
  // for the in-page Reviews view.
  const created = await post("/api/workspaces/create", { name: "Restart WS" });
  const workspaceId = created.workspace?.id;
  check("seed workspace", Boolean(workspaceId), JSON.stringify(created));
  const ids = [];
  for (let i = 0; i < WORKSPACE_TERMINALS; i += 1) {
    const t = await post("/api/terminals", { workspaceId, cols: 100, rows: 30 });
    ids.push(t.terminal.id);
  }
  const reviewId = (await harness.createTerminal({ cols: 100, rows: 30 })).id;

  browser = await launchBrowser({
    dir: harness.baseDir,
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
  // Scenario 5 diverts connects to the refuser's port, which the app's enforced
  // connect-src blocks (0.15); the probe, not the app, dials it.
  await page.setBypassCSP(true);
  await page.evaluateOnNewDocument(instrument);
  await page.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction("window.__workspaces && window.__workspaces.ready() === true", { timeout: 15000 });
  await page.evaluate(async (id) => {
    const { attachReviewTerminal } = await import("/plugins/pr-reviews/client/legacy/pr-review-terminal.js");
    const host = document.createElement("div");
    host.style.cssText = "position:fixed;right:0;bottom:0;width:640px;height:320px;z-index:9999;background:#000";
    document.body.append(host);
    window.__reviewStatus = [];
    window.__reviewView = attachReviewTerminal(host, id, {
      onStatus: (text) => window.__reviewStatus.push({ t: Date.now(), text }),
      getMode: () => "insert",
    });
  }, reviewId);
  const trackedPaths = [...Object.values(SOCKET_PATHS), ...ids.map(terminalPath), terminalPath(reviewId)];
  const booted = await waitForPage(page, pageRecovered, { paths: trackedPaths, terminalCount: ids.length }, 30000, "boot");
  check(`page boots with ${trackedPaths.length} sockets open (4 channels, ${ids.length} terminals, 1 Reviews view)`,
    booted && trackedPaths.length === 4 + ids.length + 1);
  // 5.19: the requests and slack pushes subscribe on the events socket.
  const bootTopics = await waitForPage(
    page,
    (topics) => topics.every((topic) => window.__rs.events.some((e) => e.dir === "in" && e.type === topic && e.full)),
    EVENT_TOPICS,
    10000,
    "boot topics",
  );
  const bootEs = await page.evaluate(() => window.__rs.es.map((r) => r.path));
  check(`page boots on the events socket: ${EVENT_TOPICS.join("/")} each answered with its full frame, and no EventSource opened`,
    bootTopics && bootEs.length === 0, JSON.stringify({ bootTopics, bootEs }));
  await sleep(1500); // let titles/replays settle
  // ids[0] is the terminal the user types into (the queue's first connect).
  const focusedId = ids[0];
  const context = { ids, reviewId, focusedId };

  // 1. fresh page, announced, ~1s refused window.
  // The probe server boots in ~0.2s, so extraDownMs sets the refused window.
  const fresh = await restartScenario(page, "fresh/announced", { ...context, extraDownMs: 850 });
  announcedChecks("fresh/announced", fresh, context);
  await serverSideSingles("fresh/announced", [...ids, reviewId]);
  await sleep(2000);

  // 2. a late 1012 from the generation that just retired.
  await lateCloseScenario(page, "late-1012", { ...context, retiredBootId: fresh.oldBootId });
  await serverSideSingles("late-1012", [...ids, reviewId]);
  await sleep(1000);

  // 3. unannounced SIGKILL: the cues must still be immediate.
  const crash = await restartScenario(page, "unannounced", { ...context, unannounced: true });
  unannouncedChecks("unannounced", crash, context);
  await serverSideSingles("unannounced", [...ids, reviewId]);

  // 4. the NEW generation dies (SIGKILL) while a restart window still lingers
  // after server back, held open by a queued connect that never answers.
  const settling = await restartScenario(page, "crash-while-settling", {
    ...context,
    unannounced: true,
    prepare: async () => {
      const backed = await page.evaluate(async (port) => {
        const m = await import("/js/core/server-restart.js");
        const since = Date.now();
        m.noteServerRestart("probe-retiring-generation");
        m.reconnectAfterRestart("probe-slow-connect", m.RESTART_PRIORITY.terminal, () => new WebSocket(`ws://127.0.0.1:${port}/`));
        // Server back (the prober's answer from the live generation) starts the
        // slow connect, which now holds the window open.
        const slow = () => window.__rs.ws.some((r) => r.path === "/" && r.at >= since && !r.openedAt && !r.closedAt);
        for (let i = 0; i < 60 && !slow(); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
        return window.__rs.fetches.some((f) => f.at >= since && f.status === 200) && slow();
      }, sinkPort);
      check("crash-while-settling: the restart window is back but still held open by a slow queued connect", backed);
    },
  });
  unannouncedChecks("crash-while-settling", settling, context);
  await serverSideSingles("crash-while-settling", [...ids, reviewId]);
  await sleep(Math.max(0, CONNECT_SLOT_MS - 1000)); // the held window has closed by now

  // 5. an announced restart whose server-back connects for the notifications
  // socket, one terminal and the Reviews view are refused mid-handshake (1006)
  // while the announced drop's quiet period is still running. Nothing
  // announced that close: each cue shows at once, not at the quiet deadline.
  {
    const label = "refused-after-back";
    const refusedId = ids[3];
    const diverted = [SOCKET_PATHS.notifications, terminalPath(refusedId), terminalPath(reviewId)];
    let releasedAt = 0;
    const r = await restartScenario(page, label, {
      ...context,
      extraDownMs: 300,
      prepare: async () => {
        refusal.released = false;
        await page.evaluate(({ paths, port }) => {
          for (const p of paths) window.__rs.divert[p] = `ws://127.0.0.1:${port}${p}`;
        }, { paths: diverted, port: refuserPort });
      },
      duringOutage: async (t0) => {
        // Every diverted server-back connect is constructed and CONNECTING...
        const deadline = Date.now() + 20000;
        let built = 0;
        while (Date.now() < deadline) {
          built = await page.evaluate((since) => window.__rs.ws.filter((rec) => rec.diverted && rec.at >= since).length, t0);
          if (built >= diverted.length) break;
          await sleep(20);
        }
        check(`${label}: each diverted socket's server-back connect is in flight`, built === diverted.length, `built ${built}/${diverted.length}`);
        // ...then the new generation refuses the upgrades.
        await sleep(300);
        releasedAt = Date.now();
        refusal.released = true;
        for (const s of refusal.held) refuse(s);
        refusal.held.clear();
      },
    });
    const { seg, pre, signalAt } = r;
    const refusedClose = Object.fromEntries(diverted.map((p) => [p, seg.ws.find((rec) => rec.diverted && rec.path === p && rec.at >= r.t0)]));
    check(
      `${label}: each diverted connect closed mid-handshake without an announcement`,
      Object.values(refusedClose).every((rec) => rec && rec.closedAt >= releasedAt && !rec.openedAt && rec.code !== 1012),
      JSON.stringify(Object.values(refusedClose).map((rec) => rec && [socketName(rec.path, reviewId), rec.code, rec.openedAt, rec.closedAt - releasedAt])),
    );
    const firstClose = Math.min(...Object.values(refusedClose).map((rec) => rec?.closedAt || Infinity));
    const before = seg.states.filter((s) => s.t >= signalAt && s.t < firstClose);
    check(
      `${label}: the announced drop's quiet period was still running when the connects were refused`,
      Number.isFinite(firstClose) &&
        firstClose - signalAt < QUIET_MS - 1000 &&
        before.every((s) => !s.offline && s.hidden === pre.state.hidden && s.titles[refusedId] === pre.state.titles[refusedId] && s.review === pre.state.review),
      `refused +${firstClose - signalAt}ms after the signal; ${JSON.stringify(before.find((s) => s.offline || s.titles[refusedId] !== pre.state.titles[refusedId] || s.review !== pre.state.review) || null)}`,
    );
    const cueAfter = (p, pred) => {
      const closedAt = refusedClose[p]?.closedAt;
      const shown = closedAt ? seg.states.find((s) => s.t >= closedAt - 5 && pred(s))?.t : undefined;
      return shown !== undefined ? { delta: shown - closedAt, sinceSignal: shown - signalAt } : null;
    };
    const cues = {
      pill: cueAfter(SOCKET_PATHS.notifications, (s) => s.offline && !s.hidden),
      title: cueAfter(terminalPath(refusedId), (s) => s.titles[refusedId] === "disconnected" || s.titles[refusedId] === "reconnecting"),
      review: cueAfter(terminalPath(reviewId), (s) => s.review === CONNECTION_LOST),
    };
    for (const [name, what] of [["pill", "the pill shows is-offline"], ["title", "the refused terminal's title shows its cue"], ["review", "the Reviews status reads Connection lost"]]) {
      const cue = cues[name];
      check(
        `${label}: ${what} within ${CUE_IMMEDIATE_MS}ms of its refused connect, well before the ${QUIET_MS / 1000}s quiet deadline`,
        cue !== null && cue.delta <= CUE_IMMEDIATE_MS && cue.sinceSignal <= QUIET_MS - 1000,
        cue ? `+${cue.delta}ms after the close, +${cue.sinceSignal}ms after the signal` : "never",
      );
    }
    const otherIds = ids.filter((id) => id !== refusedId);
    const titleFlips = seg.states.filter((s) => s.t >= signalAt && otherIds.some((id) => s.titles[id] !== pre.state.titles[id]));
    check(`${label}: the other terminals' titles (announced closes) never changed`, titleFlips.length === 0, JSON.stringify(titleFlips.slice(0, 3).map((s) => s.titles)));
    const latest = seg.states[seg.states.length - 1] || pre.state;
    check(
      `${label}: the pill, the refused terminal's title and the Reviews status recover`,
      !latest.offline && latest.hidden === pre.state.hidden && latest.titles[refusedId] === pre.state.titles[refusedId] && latest.review === pre.state.review,
      JSON.stringify({ offline: latest.offline, hidden: latest.hidden, title: latest.titles[refusedId], review: latest.review }),
    );
    await serverSideSingles(label, [...ids, reviewId]);
    await sleep(2000);
  }

  // 6. age the page.
  if (AGE_MS > 0) {
    console.log(`    aging the page ${Math.round(AGE_MS / 1000)}s…`);
    await sleep(AGE_MS);
  }
  const aged = AGE_MS >= 240000 ? "aged" : `aged(${Math.round(AGE_MS / 1000)}s)`;

  // 7 + 8. aged page, ~1s and ~4s refused windows (more announced restarts).
  for (const [name, extraDownMs] of [[`${aged}/1s`, 850], [`${aged}/4s`, 3850]]) {
    const result = await restartScenario(page, name, { ...context, extraDownMs });
    announcedChecks(name, result, context);
    await serverSideSingles(name, [...ids, reviewId]);
    await sleep(2000);
  }

  // 9. typing through an announced restart. A key typed into the focused
  // terminal as the shutdown frame lands, and a normal-mode Shift+Escape right
  // after it, go out on a socket that still reads OPEN (or CLOSING) to a server
  // that drops them; a normal-mode Shift+Escape into another terminal and
  // Shift+Enter into the Reviews view during the outage can't be sent at all.
  // Each shows at once, and the Escape is never reported as sent.
  let shiftEnterAt = 0;
  let shiftEscapeAt = 0;
  const escapeId = ids[2];
  const typing = await restartScenario(page, "announced/typing", {
    ...context,
    extraDownMs: 2500,
    prepare: async () => {
      await page.evaluate(async (id) => {
        const { setVimMode } = await import("/js/window.js");
        const index = window.__rs.ws.findLastIndex((r) => r.path === "/api/notifications/socket" && r.openedAt && !r.closedAt);
        window.__rsTyped = null;
        // Added after the app's own listener: runs once the shutdown frame has
        // opened the restart window.
        window.__rs.sockets[index].addEventListener("message", (event) => {
          let message;
          try {
            message = JSON.parse(event.data);
          } catch {
            return;
          }
          if (message.type !== "shutdown" || window.__rsTyped) return;
          const view = window.__terminalViews.get(id);
          window.__rsTyped = { at: Date.now(), readyState: view.socket.readyState };
          view.terminal.input("y", true);
          window.__rsRecord();
          // Still ahead of the 1012 close: normal-mode Shift+Escape on the
          // same (active) terminal, which keyboard.js sends on that socket.
          setVimMode("normal");
          window.__rsTyped.escapeReadyState = view.socket.readyState;
          document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", shiftKey: true, bubbles: true, cancelable: true }));
          window.__rsRecord();
        });
      }, focusedId);
    },
    duringOutage: async (t0) => {
      await sleep(Math.max(0, t0 + 1000 - Date.now()));
      await page.evaluate(async (id) => {
        const { setActiveWindow, setVimMode } = await import("/js/window.js");
        setActiveWindow({ type: "terminal", terminalId: id });
        setVimMode("normal");
      }, escapeId);
      await page.keyboard.down("Shift");
      shiftEscapeAt = Date.now();
      await page.keyboard.press("Escape");
      await page.keyboard.up("Shift");
      await page.evaluate(() => window.__reviewView.focus());
      await page.keyboard.down("Shift");
      shiftEnterAt = Date.now();
      await page.keyboard.press("Enter");
      await page.keyboard.up("Shift");
    },
  });
  announcedChecks("announced/typing", typing, { ...context, exemptTitleIds: [focusedId, escapeId], reviewMayChange: true });
  {
    const { seg, pre } = typing;
    const typed = await page.evaluate(() => window.__rsTyped);
    const first = (since, pred) => seg.states.find((s) => s.t >= since && pred(s))?.t;
    const titleAt = typed ? first(typed.at, (s) => s.titles[focusedId] !== pre.state.titles[focusedId]) : undefined;
    console.log(`    [announced/typing] key typed with the socket in readyState ${typed?.readyState ?? "?"} (1 = OPEN, 2 = CLOSING)`);
    check(
      `announced/typing: a key typed as the restart is announced reveals its terminal's cue within ${CUE_IMMEDIATE_MS}ms`,
      Boolean(typed) && titleAt !== undefined && titleAt - typed.at <= CUE_IMMEDIATE_MS,
      `title=${titleAt !== undefined ? `+${titleAt - typed.at}ms` : "never"}`,
    );
    if (typed?.readyState === 1) {
      const statusAt = first(typed.at, (s) => s.status === RESTART_INPUT_STATUS);
      check(
        `announced/typing: a key that left on the still-open socket says it was not sent within ${CUE_IMMEDIATE_MS}ms`,
        statusAt !== undefined && statusAt - typed.at <= CUE_IMMEDIATE_MS,
        `status=${statusAt !== undefined ? `+${statusAt - typed.at}ms` : "never"}`,
      );
    }
    console.log(`    [announced/typing] normal-mode Shift+Escape sent with the socket in readyState ${typed?.escapeReadyState ?? "?"}`);
    const sentEscape = typed ? seg.states.find((s) => s.t >= typed.at && s.status === SENT_ESCAPE_STATUS) : undefined;
    check(
      `announced/typing: a normal-mode Shift+Escape during the restart is never reported as "${SENT_ESCAPE_STATUS}"`,
      Boolean(typed) && typed.escapeReadyState !== undefined && !sentEscape,
      sentEscape ? `status at +${sentEscape.t - typed.at}ms` : `escape readyState ${typed?.escapeReadyState}`,
    );
    const escapeTitleAt = shiftEscapeAt ? first(shiftEscapeAt - 5, (s) => s.titles[escapeId] !== pre.state.titles[escapeId]) : undefined;
    check(
      `announced/typing: a normal-mode Shift+Escape into another terminal during the outage reveals its cue within ${CUE_IMMEDIATE_MS}ms`,
      escapeTitleAt !== undefined && escapeTitleAt - shiftEscapeAt <= CUE_IMMEDIATE_MS,
      `+${escapeTitleAt !== undefined ? escapeTitleAt - shiftEscapeAt : "never"}ms`,
    );
    const reviewAt = shiftEnterAt ? first(shiftEnterAt - 5, (s) => s.review === CONNECTION_LOST) : undefined;
    check(
      `announced/typing: Shift+Enter into the Reviews view during the outage reveals Connection lost within ${CUE_IMMEDIATE_MS}ms`,
      reviewAt !== undefined && reviewAt - shiftEnterAt <= CUE_IMMEDIATE_MS,
      `+${reviewAt !== undefined ? reviewAt - shiftEnterAt : "never"}ms`,
    );
    const latest = seg.states[seg.states.length - 1];
    check(
      "announced/typing: the typed terminals' titles and the Reviews status recover",
      latest.titles[focusedId] === pre.state.titles[focusedId] && latest.titles[escapeId] === pre.state.titles[escapeId] && latest.review === pre.state.review,
      JSON.stringify({ title: latest.titles[focusedId], escapeTitle: latest.titles[escapeId], review: latest.review }),
    );
  }
  await serverSideSingles("announced/typing", [...ids, reviewId]);
  await sleep(2000);

  // 10. long outage: cues at ~5s (pill capped at 8s from the first signal); a
  // dropped keystroke shows its terminal's cue immediately.
  let keyAt = 0;
  const keyId = ids[1];
  const long = await restartScenario(page, "long-outage", {
    ...context,
    // ~10s down in all; boot time on top must stay inside the 60s window cap.
    extraDownMs: 9800,
    duringOutage: async (t0) => {
      await sleep(Math.max(0, t0 + 2000 - Date.now()));
      keyAt = await page.evaluate((id) => {
        window.__terminalViews.get(id).terminal.input("x", true);
        return Date.now();
      }, keyId);
    },
  });
  {
    const { seg, signalAt } = long;
    const first = (pred) => seg.states.find((s) => s.t >= signalAt && pred(s))?.t;
    const pillAt = first((s) => s.offline);
    check(
      "long-outage: pill stays hidden ~5s, then shows (never later than 8s from the signal)",
      pillAt !== undefined && pillAt - signalAt >= 4500 && pillAt - signalAt <= 8500,
      `+${pillAt !== undefined ? pillAt - signalAt : "never"}ms`,
    );
    const titleAt = ids
      .filter((id) => id !== keyId)
      .map((id) => {
        const t = first((s) => s.titles[id] !== long.pre.state.titles[id]);
        return t !== undefined ? t - signalAt : null;
      });
    check(
      "long-outage: quiet titles reveal their cue at ~5s",
      titleAt.every((d) => d !== null && d >= 4500 && d <= 8500),
      JSON.stringify(titleAt),
    );
    const keyTitleAt = first((s) => s.titles[keyId] !== long.pre.state.titles[keyId]);
    check(
      `long-outage: a dropped keystroke reveals its terminal's cue within ${CUE_IMMEDIATE_MS}ms`,
      keyAt > 0 && keyTitleAt !== undefined && keyTitleAt - keyAt >= -5 && keyTitleAt - keyAt <= CUE_IMMEDIATE_MS,
      `key=+${keyAt - signalAt}ms title=+${keyTitleAt !== undefined ? keyTitleAt - signalAt : "never"}ms`,
    );
    const reviewAt = first((s) => s.review === CONNECTION_LOST);
    check(
      "long-outage: Reviews status reveals Connection lost at ~5s",
      reviewAt !== undefined && reviewAt - signalAt >= 4500 && reviewAt - signalAt <= 8500,
      `+${reviewAt !== undefined ? reviewAt - signalAt : "never"}ms`,
    );
    const latest = long.seg.states[long.seg.states.length - 1];
    check("long-outage: titles, pill and Reviews status restored", !latest.offline && ids.every((id) => latest.titles[id] === long.pre.state.titles[id]) && latest.review === long.pre.state.review, JSON.stringify(latest));
    queueChecks("long-outage", long, context);
    check(
      `long-outage: every socket opened within ${OPEN_AFTER_ANSWER_MS}ms of the server's first answer`,
      long.latencyValues.length === long.trackedPaths.length && Math.max(...long.latencyValues) <= OPEN_AFTER_ANSWER_MS,
      JSON.stringify(long.latencies),
    );
  }
  await serverSideSingles("long-outage", [...ids, reviewId]);

  // 11. two viewers. Page A (this one: focused, active) controls every
  // terminal; page B (smaller, inactive) follows. The restoration claim
  // (wasController at open) must only be made by a prompt reconnect.
  {
    await page.evaluate(() => {
      Object.defineProperty(document, "hasFocus", { configurable: true, value: () => true });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    });
    const pageB = await browser.newPage();
    await pageB.setViewport({ width: 1180, height: 760 });
    pageB.on("pageerror", (err) => pageErrors.push(`[B] ${err.message}`));
    await pageB.evaluateOnNewDocument(instrument);
    await pageB.evaluateOnNewDocument(() => {
      Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
    });
    await pageB.goto(`http://127.0.0.1:${harness.port}`, { waitUntil: "domcontentloaded", timeout: 30000 });
    const bPaths = [...Object.values(SOCKET_PATHS), ...ids.map(terminalPath)];
    const bFollowing = await waitForPage(
      pageB,
      ({ paths, list }) =>
        window.__rs.ws.length > 0 &&
        paths.every((p) => window.__rs.ws.filter((r) => r.path === p && r.openedAt && !r.closedAt).length === 1) &&
        list.every((id) => window.__terminalViews?.get(id)?.control === false),
      { paths: bPaths, list: ids },
      30000,
      "page B follows",
    );
    await sleep(1000);
    const geometry0 = await geometryOf(ids);
    check(
      "two-viewers: page A controls every terminal, page B follows",
      bFollowing && (await controlsOf(page, ids)).every((c) => c === true) && (await controlsOf(pageB, ids)).every((c) => c === false),
      JSON.stringify({ a: await controlsOf(page, ids), b: await controlsOf(pageB, ids) }),
    );

    // An announced restart: whichever page reconnects first, A ends in control
    // (its prompt restoration claim) and B never moves the pty.
    const t0 = Date.now();
    await harness.stop();
    await sleep(850);
    await harness.start();
    const aBack = await waitForPage(page, pageRecovered, { paths: trackedPaths, terminalCount: ids.length }, 30000, "two-viewers A");
    const bBack = await waitForPage(pageB, pageRecovered, { paths: bPaths, terminalCount: ids.length }, 30000, "two-viewers B");
    await sleep(2500); // past the 1500ms restoration grace
    const [aControl, bControl, geometry1] = [await controlsOf(page, ids), await controlsOf(pageB, ids), await geometryOf(ids)];
    const bResizes = (await snapshotSegment(pageB, t0)).resizes;
    const aResizes = (await snapshotSegment(page, t0)).resizes;
    check(
      "two-viewers/restart: A is still the controller of every terminal and B a follower",
      aBack && bBack && aControl.every((c) => c === true) && bControl.every((c) => c === false),
      JSON.stringify({ a: aControl, b: bControl }),
    );
    check("two-viewers/restart: page B sent no geometry (no fit, no claim)", bResizes.length === 0, JSON.stringify(bResizes));
    check(
      "two-viewers/restart: the server's pty geometry never changed",
      JSON.stringify(geometry1) === JSON.stringify(geometry0) &&
        aResizes.every((r) => geometry0[decodeURIComponent(r.path.split("/")[3])] === `${r.cols}x${r.rows}`),
      JSON.stringify({ before: geometry0, after: geometry1, aResizes }),
    );

    // A's socket for ids[0] drops on its own; B, the sole survivor, is promoted
    // and fits the pty to its size. A's prompt reconnect reclaims control...
    const dropId = ids[0];
    const dropAndReconnect = async (ageMs) => {
      await page.evaluate(async ({ id, age }) => {
        const view = window.__terminalViews.get(id);
        const socket = view.socket;
        await new Promise((resolve) => {
          socket.addEventListener("close", resolve, { once: true });
          socket.close();
        });
        // The app's close handler ran first and stamped droppedAt; age it as
        // if this tab's reconnect were landing long after the drop.
        view.droppedAt -= age;
      }, { id: dropId, age: ageMs });
      await waitForPage(page, (id) => window.__terminalViews.get(id)?.socket?.readyState === 1 && window.__terminalViews.get(id).control !== null, dropId, 10000, "drop reconnect");
      await sleep(2500);
      return { a: (await controlsOf(page, [dropId]))[0], b: (await controlsOf(pageB, [dropId]))[0], geometry: (await geometryOf([dropId]))[dropId] };
    };
    const prompt = await dropAndReconnect(0);
    check(
      "two-viewers/prompt-drop: A's reconnect within the window reclaims control at its own size",
      prompt.a === true && prompt.b === false && prompt.geometry === geometry0[dropId],
      JSON.stringify(prompt),
    );
    // ...but one landing more than 60s after its drop demotes to follower.
    const late = await dropAndReconnect(70000);
    check(
      "two-viewers/late-drop: A's reconnect >60s after its drop demotes instead of claiming (B keeps control)",
      late.a === false && late.b === true,
      JSON.stringify(late),
    );
    await pageB.close();
  }

  check("no page errors", pageErrors.length === 0, pageErrors.join(" | "));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  if (browser) await browser.close().catch(() => {});
  if (harness) await harness.shutdown().catch(() => {});
  sink?.close();
  refuser?.close();
  spawnSync("pkill", ["-f", tmp], { stdio: "ignore" });
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-restart-seamless-browser");
