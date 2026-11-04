// Regression probe: fast graceful shutdown (restart-speed Tier 1). SIGTERM used
// to exit only through a 2s fallback timer whenever any tab was connected,
// because shutdown() never closed a WebSocket or SSE client. Pins:
//
//  - every WebSocket (terminal, notifications, workspaces, tasks, and the
//    events socket subscribed to terminals, 5.18) sees close code 1012, never
//    1013/4001/1006; the notification store's {type:"shutdown"} frame still
//    precedes it;
//  - both SSE streams (Slack widget + requests) advertise `retry:` and END
//    cleanly at shutdown (an un-ended stream would be reset by the straggler
//    sweep instead);
//  - exit goes through "closed" (not the 1.5s cap), well under the cap;
//  - input sent AFTER SIGTERM never reaches the shell — deterministic via the
//    REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS seam, which holds the process with
//    only the fences up, so without the input fence the still-live shell (its
//    ptyhost link) would run the command;
//  - a POST after SIGTERM gets exactly 503 (the envelope, code restarting,
//    its text kept); a new WS upgrade is refused;
//  - the workspace store commands are exempt from that fence (best effort):
//    an add-item sent during the hold AND one sent on a connection opened
//    before the teardown but unused until after it began (the store already
//    shut down) are both answered and persisted;
//  - an in-flight POST that mutates a store AFTER shutdown's first flush is
//    answered (drain) and its debounced save is persisted (final flush);
//  - SIGINT after SIGTERM causes no early exit (idempotent shutdown);
//  - slack-wake-watches.json is rewritten by shutdown, and the exit waits for
//    an in-flight Slack Wake refresh (held at a local mock Slack API) so the
//    change it finds is saved;
//  - SIGTERM while POST /api/terminals is mid-attach (held there by the
//    REPORT_VIEWER_TEST_CREATE_HOLD_MS seam) reaps the spawn (spawnsAborted),
//    refuses the create with 503, leaves no orphan ptyhost daemon and nothing
//    re-adopted on the next boot;
//  - a terminal created with a workspaceId and SIGTERM'd right after its 201
//    is registered AND has its workspace item on disk with no add-item sent:
//    the create attaches the item itself, because the FE's add-item after the
//    201 cannot reach a server that has begun shutting down (server.close()
//    refuses new connections and destroys the tab's used kept-alive socket);
//    live, that add-item is a dedupe no-op;
//  - SIGTERM on a viewer's `ready` while its connect promotes a dormant ~8 MB
//    mirror (lazy seeding: a SIGKILLed daemon; dormant before the connect and
//    still parsing just before the signal, both read from the TASKS_TEST
//    mirror-stats seam) still exits via "closed", well under the cap, with no
//    stragglers; then a K=1 boot
//    where a live ~16 MB HISTORY parse holds the only token and a second live
//    session's link waits for it at the SIGTERM: same exit, and both daemons
//    survive the dropped links.
//
// Isolated server + temp state dir; probe-lib's shutdown() pkills the tmp dir.
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { bootProbeServer, check, connectTerminal, finish, sleep } from "./probe-lib.mjs";
import { connectNotif } from "./notif-probe-lib.mjs";

const CAP_MS = 1500; // server.js SHUTDOWN_CAP_MS
const HOLD_MS = 400;
const CREATE_HOLD_MS = 800; // < CAP_MS: the drain answers the held create

function openWs(port, pathname) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${pathname}`);
    const client = { ws, code: null };
    client.closed = new Promise((r) =>
      ws.once("close", (code) => {
        client.code = code;
        r(code);
      }),
    );
    ws.once("open", () => {
      ws.on("error", () => {});
      resolve(client);
    });
    ws.once("error", reject);
  });
}

// Raw SSE reader: records the preamble and HOW the stream ended — a clean
// chunked end ("end") vs a reset by the straggler sweep ("error:…"/"aborted").
function openSse(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: pathname,
        agent: false,
        headers: { accept: "text/event-stream" },
      },
      (res) => {
        const stream = { status: res.statusCode, data: "", outcome: null };
        stream.done = new Promise((done) => {
          const settle = (outcome) => {
            if (!stream.outcome) stream.outcome = outcome;
            done(stream.outcome);
          };
          res.setEncoding("utf8");
          res.on("data", (chunk) => (stream.data += chunk));
          res.on("end", () => settle("end"));
          res.on("aborted", () => settle("aborted"));
          res.on("error", (error) => settle(`error:${error.code || error.message}`));
          res.on("close", () => settle("close"));
        });
        const deadline = Date.now() + 5000;
        const waitPreamble = () => {
          if (stream.data.includes("event: connected")) resolve(stream);
          else if (Date.now() > deadline) reject(new Error(`no SSE preamble on ${pathname}`));
          else setTimeout(waitPreamble, 20);
        };
        waitPreamble();
      },
    );
    req.on("error", reject);
  });
}

async function postJson(port, route, body) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify(body || {}),
    });
    return { status: res.status, json: await res.json().catch(() => null), at: Date.now() };
  } catch (error) {
    return { status: 0, error: error.message, at: Date.now() };
  }
}

function upgradeRefused(port) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workspaces/socket`);
    const timer = setTimeout(() => {
      ws.terminate();
      resolve(false);
    }, 3000);
    ws.once("open", () => {
      clearTimeout(timer);
      ws.terminate();
      resolve(false);
    });
    ws.once("error", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

// A connection opened now whose request is sent later: once shutdown() has
// called server.close(), only an already-open, still-UNUSED connection can
// deliver a new request (a browser preconnect). A kept-alive socket that has
// already carried a request is destroyed as idle by server.close().
function openRawConnection(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => resolve(socket));
    socket.once("error", reject);
  });
}

function rawPostJson(socket, route, body) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (response += chunk));
    const done = () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(response)?.[1] || 0), response });
    socket.once("end", done);
    socket.once("error", done);
    socket.write(
      `POST ${route} HTTP/1.1\r\nHost: 127.0.0.1:${socket.remotePort}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`,
    );
  });
}

function workspaceItemUrls(stateDir) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(path.join(stateDir, "workspaces.json"), "utf8"));
    return (parsed.workspaces || []).flatMap((w) => (w.items || []).map((item) => item.ref?.url));
  } catch {
    return [];
  }
}

function terminalItemIds(stateDir, workspaceId) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(path.join(stateDir, "workspaces.json"), "utf8"));
    const workspace = (parsed.workspaces || []).find((w) => w.id === workspaceId);
    return (workspace?.items || []).filter((item) => item.type === "terminal").map((item) => item.ref?.terminalId);
  } catch {
    return [];
  }
}

function transcriptSize(stateDir, id) {
  try {
    return fsSync.statSync(path.join(stateDir, "transcripts", `${id}.log`)).size;
  } catch {
    return 0;
  }
}

// `lines` numbered lines (~10.5 bytes each) printed with no viewer attached;
// resolves once at least `minBytes` are on disk and the size stopped growing.
async function printHistory(harness, id, label, lines, minBytes) {
  const viewer = await connectTerminal(harness.port, id);
  viewer.ws.on("error", () => {});
  await viewer.settle(500, 6000);
  viewer.send(`seq -f '${label}-%07g' 1 ${lines}\r`);
  await sleep(150);
  viewer.close();
  const deadline = Date.now() + 60000;
  let last = -1;
  let stableSince = Date.now();
  for (;;) {
    const size = transcriptSize(harness.stateDir, id);
    if (size !== last) {
      last = size;
      stableSince = Date.now();
    } else if (size >= minBytes && Date.now() - stableSince >= 300) {
      return size;
    }
    if (Date.now() > deadline) return size;
    await sleep(100);
  }
}

// The lazy-seeding state seam (REPORT_VIEWER_TASKS_TEST=1).
const TASKS_TEST_ENV = { REPORT_VIEWER_TASKS_TEST: "1" };

async function mirrorStats(harness) {
  try {
    const response = await fetch(`http://127.0.0.1:${harness.port}/api/tasks/_test/mirror-stats`);
    return await response.json();
  } catch {
    return null;
  }
}

function mirrorOf(stats, id) {
  return (stats?.sessions || []).find((session) => session.id === id) || null;
}

async function waitForStats(harness, predicate, timeoutMs = 8000, everyMs = 25) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const stats = await mirrorStats(harness);
    if (stats && predicate(stats)) return stats;
    if (Date.now() > deadline) return stats;
    await sleep(everyMs);
  }
}

async function listTerminals(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/terminals`);
    return (await response.json()).terminals || [];
  } catch {
    return [];
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fsSync.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

async function waitForLog(harness, offset, pattern, ms) {
  const deadline = Date.now() + ms;
  while (!pattern.test(harness.logs().slice(offset))) {
    if (Date.now() > deadline) return false;
    await sleep(10);
  }
  return true;
}

// A local Slack Web API for the Wake refresh: auth.test, plus
// conversations.replies that can be HELD so a refresh is in flight at SIGTERM.
const SLACK_TOKEN = "xoxp-shutdown-fast-probe-not-a-secret";
const SLACK_CHANNEL = "CSHUTDOWNPROBE";
const SLACK_ROOT_TS = "1801000000.000001";
const SLACK_REPLY_TS = "1801000001.000001";
async function bootMockSlack() {
  let replies = [{ ts: SLACK_ROOT_TS, text: "root" }];
  let hold = null; // { arrived, release } while armed
  const send = (res, payload, headers = {}) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(payload));
  };
  const server = http.createServer(async (req, res) => {
    const method = new URL(req.url || "/", "http://127.0.0.1").pathname.replace(/^\/api\//, "");
    if (req.headers.authorization !== `Bearer ${SLACK_TOKEN}`) {
      send(res, { ok: false, error: "invalid_auth" });
      return;
    }
    if (method === "auth.test") {
      send(
        res,
        { ok: true, url: "https://shutdown-probe.slack.test/", team: "Probe", team_id: "TSHUTDOWN", user: "probe", user_id: "USHUTDOWN" },
        { "x-oauth-scopes": "channels:history,channels:read" },
      );
      return;
    }
    if (method === "conversations.replies") {
      if (hold) {
        const held = hold;
        held.markArrived();
        await held.released;
      }
      send(res, { ok: true, messages: replies });
      return;
    }
    send(res, { ok: false, error: "unknown_method" });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    setReplies(next) {
      replies = next;
    },
    // Park every conversations.replies until release(); resolves on the first.
    hold() {
      let markArrived;
      let release;
      const arrived = new Promise((resolve) => (markArrived = resolve));
      const released = new Promise((resolve) => (release = resolve));
      hold = { markArrived, released };
      return {
        arrived,
        release: () => {
          hold = null;
          release();
        },
      };
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// Every store flushes through the lifecycle (phase 4 increment 4.7), so a
// normal shutdown leaves no pending debounced saver to atomic-json.js's backstop.
function noBackstop(label, logs) {
  const lines = logs.split("\n").filter((line) => line.includes("[lifecycle] backstop flushed"));
  return [`${label}: no store was left to the exit backstop (no \`backstop flushed\` line)`, lines.length === 0, lines.join(" | ")];
}

function exitLine(logs) {
  const lines = logs.split("\n").filter((line) => line.startsWith("[shutdown] exit="));
  const line = lines[lines.length - 1] || "";
  const fields = {};
  for (const match of line.matchAll(/(\w+)=(\S+)/g)) fields[match[1]] = match[2];
  return { line, fields };
}

// Send `signal`, then resolve once the server process exits.
function signalAndAwaitExit(harness, signal = "SIGTERM") {
  const proc = harness.proc;
  const exited = new Promise((resolve) =>
    proc.once("exit", (code, sig) => resolve({ code, sig, at: Date.now() })),
  );
  const sentAt = Date.now();
  proc.kill(signal);
  return {
    sentAt,
    exited: exited.then((info) => {
      if (harness.proc === proc) harness.proc = null;
      return info;
    }),
  };
}

function liveDaemonIds(stateDir) {
  let out = "";
  try {
    out = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  } catch {
    return [];
  }
  const ids = [];
  for (const line of out.split("\n")) {
    if (!line.includes("ptyhost.js") || !line.includes(path.join(stateDir, "ptyhost"))) continue;
    const match = line.match(/--id\s+([0-9a-f-]{36})/i);
    if (match) ids.push(match[1]);
  }
  return ids;
}

function registryIds(stateDir) {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(path.join(stateDir, "terminals.json"), "utf8"));
    return (parsed.terminals || []).map((t) => t.id);
  } catch {
    return [];
  }
}

async function connectAll(harness, terminalId) {
  const { port } = harness;
  const terminal = await connectTerminal(port, terminalId);
  terminal.ws.on("error", () => {});
  await terminal.settle(500, 6000);
  const notif = await connectNotif(port);
  notif.ws.on("error", () => {});
  await notif.hello({ subscriptions: [{ widgetId: "w", criteria: {} }] });
  const workspaces = await openWs(port, "/api/workspaces/socket");
  const tasks = await openWs(port, "/api/tasks/socket");
  // Subscribed and visible, so its 1 s terminals tick runs into the shutdown.
  const events = await openWs(port, "/api/events/socket");
  events.ws.send(JSON.stringify({ type: "subscribe", topics: ["terminals"] }));
  const slackSse = await openSse(port, "/api/slack/notifications/stream");
  const requestsSse = await openSse(port, "/api/requests/events");
  const codes = {};
  const sockets = { terminal: terminal.ws, notifications: notif.ws, workspaces: workspaces.ws, tasks: tasks.ws, events: events.ws };
  // The 1012 sweep runs after every store's shutdown(): the first close proves
  // the teardown (not just the hold) has begun.
  const firstClose = Promise.race(Object.values(sockets).map((ws) => new Promise((r) => ws.once("close", r))));
  const closed = Promise.all(
    Object.entries(sockets).map(
      ([name, ws]) =>
        new Promise((resolve) => {
          if (ws.readyState === WebSocket.CLOSED) {
            codes[name] = "already-closed";
            resolve();
            return;
          }
          ws.once("close", (code) => {
            codes[name] = code;
            resolve();
          });
        }),
    ),
  );
  return { terminal, notif, slackSse, requestsSse, codes, closed, firstClose };
}

function checkSockets(label, conn) {
  const bad = Object.entries(conn.codes).filter(([, code]) => code !== 1012);
  check(
    `${label}: every WebSocket closed with 1012`,
    Object.keys(conn.codes).length === 5 && bad.length === 0,
    JSON.stringify(conn.codes),
  );
  for (const [name, stream] of [
    ["Slack SSE", conn.slackSse],
    ["requests SSE", conn.requestsSse],
  ]) {
    check(`${label}: ${name} advertises retry:`, /^retry: \d+$/m.test(stream.data));
    check(`${label}: ${name} ended cleanly (not reset)`, stream.outcome === "end", stream.outcome);
  }
}

const harness = await bootProbeServer({
  env: {
    REPORT_VIEWER_NOTIF: "1",
    REPORT_VIEWER_NOTIF_TEST: "1",
    REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_TASKS: "1",
    // The requests SSE exists only with the owner's console flag (phase 0
    // increment 0.9); every restart below keeps it.
    REPORT_VIEWER_REQUESTS: "1",
    // F's live ~16 MB session needs the pre-5.13 30 MiB tail (5.13's default
    // trims at 15 MiB).
    REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES: String(30 * 1024 * 1024),
  },
});
const markerAfterSigterm = path.join(harness.stateDir, "marker-after-sigterm");
const markerControl = path.join(harness.stateDir, "marker-control");
// Workspace dirs (create mkdir's one) stay inside the temp state dir.
const workspaceEnv = {
  REPORT_VIEWER_WORKSPACES_DIR: path.join(harness.stateDir, "workspaces"),
  REPORT_VIEWER_FILE_ROOTS: os.tmpdir(),
};
const wakeFile = path.join(harness.stateDir, "slack-wake-watches.json");
let mockSlack = null;
try {
  console.log("probe-shutdown-fast");
  const term = await harness.createTerminal({ cols: 80, rows: 24 });

  // --- Phase A: the fences, the drain, and the final flush (hold seam) -------
  await harness.restart({ ...workspaceEnv, REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS: String(HOLD_MS) });
  const connA = await connectAll(harness, term.id);
  connA.terminal.send("echo READY-A\r");
  await connA.terminal.waitFor(/READY-A/, 8000);
  const drainWs = await postJson(harness.port, "/api/workspaces/create", { name: "drain" });
  const drainWsId = drainWs.json?.workspace?.id;
  check("A: setup workspace created", drainWs.status === 200 && Boolean(drainWsId), `status ${drainWs.status}`);

  // In flight before SIGTERM; ingests ~1s later — after the body's first flush.
  const emitDone = postJson(harness.port, "/api/notifications/_test/emit", {
    delayMs: HOLD_MS + 600,
    partials: [{ localId: "shutdown-drain", type: "x", ts: Date.now(), title: "drained mutation" }],
  });
  await sleep(50);
  // Removed here, so only shutdown's own save can bring it back.
  fsSync.rmSync(wakeFile, { force: true });
  const logOffsetA = harness.logs().length;
  const runA = signalAndAwaitExit(harness, "SIGTERM");
  await sleep(100);
  // Inside the hold: shuttingDown is set, every socket is still OPEN.
  connA.terminal.send(`touch '${markerAfterSigterm}'\r`);
  // A non-exempt mutation (delete moves dirs to Trash, so it stays fenced).
  const postAfter = await postJson(harness.port, "/api/workspaces/delete", { id: "ws_not_a_workspace" });
  // Restart's own POST: the old shape, no `ok` (a Restart button reads ok:false as a refusal).
  const restartAfter = await postJson(harness.port, "/api/server/restart", {});
  const refused = await upgradeRefused(harness.port);
  const holdAdd = await postJson(harness.port, "/api/workspaces/add-item", {
    id: drainWsId,
    type: "iframe",
    ref: { url: "https://drain.example.test/hold" },
  });
  // Opened after every response that could close idle connections, and used
  // once the teardown has begun: the workspace store has shut down by then.
  await sleep(30);
  const keptAlive = await openRawConnection(harness.port);
  await connA.firstClose;
  const lateAdd = await rawPostJson(keptAlive, "/api/workspaces/add-item", {
    id: drainWsId,
    type: "iframe",
    ref: { url: "https://drain.example.test/after-teardown" },
  });
  // After the teardown began (hold elapsed), while the drain waits on the emit.
  await sleep(Math.max(0, runA.sentAt + HOLD_MS + 100 - Date.now()));
  try {
    harness.proc?.kill("SIGINT");
  } catch {
    /* already gone */
  }
  const exitA = await runA.exited;
  const emit = await emitDone;
  await Promise.race([connA.closed, sleep(2000)]);
  await Promise.race([Promise.all([connA.slackSse.done, connA.requestsSse.done]), sleep(2000)]);

  const logA = exitLine(harness.logs().slice(logOffsetA));
  check("A: POST after SIGTERM gets exactly 503, the envelope {ok:false, code:restarting, error:\"Server is restarting.\"}",
    postAfter.status === 503 && JSON.stringify(postAfter.json) === JSON.stringify({ ok: false, code: "restarting", error: "Server is restarting." }),
    `status ${postAfter.status} ${JSON.stringify(postAfter.json)}`);
  check("A: Restart's POST after SIGTERM gets 503 {code:restarting, error} with no ok, so no button reads it as a preflight refusal",
    restartAfter.status === 503 && JSON.stringify(restartAfter.json) === JSON.stringify({ code: "restarting", error: "Server is restarting." }),
    `status ${restartAfter.status} ${JSON.stringify(restartAfter.json)}`);
  check(
    "A: workspace add-item during the hold is answered (exempt from the 503 fence)",
    holdAdd.status === 200,
    `status ${holdAdd.status}`,
  );
  check(
    "A: workspace add-item after the teardown began is answered (store applies after its shutdown)",
    lateAdd.status === 200,
    `status ${lateAdd.status} ${lateAdd.response.split("\r\n")[0] || ""}`,
  );
  const itemUrls = workspaceItemUrls(harness.stateDir);
  check(
    "A: both drained workspace items are in workspaces.json after exit (final flush)",
    itemUrls.includes("https://drain.example.test/hold") &&
      itemUrls.includes("https://drain.example.test/after-teardown"),
    JSON.stringify(itemUrls),
  );
  check("A: WS upgrade after SIGTERM is refused", refused);
  checkSockets("A", connA);
  const shutdownFrame = connA.notif.messages.findIndex((m) => m.type === "shutdown");
  check("A: notification store shutdown frame still sent", shutdownFrame >= 0);
  check(
    "A: in-flight POST drained to its answer",
    emit.status === 200 && Array.isArray(emit.json?.changed) && emit.json.changed.includes("test:shutdown-drain"),
    `status ${emit.status} ${emit.error || ""}`,
  );
  check(
    "A: SIGINT after SIGTERM did not exit early",
    emit.status === 200 && exitA.at >= emit.at - 5,
    `exit ${exitA.at - runA.sentAt}ms, emit answered ${emit.at - runA.sentAt}ms after SIGTERM`,
  );
  check("A: exit via closed (not the cap)", logA.fields.exit === "closed", logA.line || "(no exit line)");
  check(...noBackstop("A", harness.logs().slice(logOffsetA)));
  check(
    "A: input after SIGTERM dropped by the fence",
    Number(logA.fields.inputDropped) >= 1,
    `inputDropped=${logA.fields.inputDropped}`,
  );
  let notifFile = "";
  try {
    notifFile = fsSync.readFileSync(path.join(harness.stateDir, "notifications.json"), "utf8");
  } catch {
    /* missing */
  }
  check(
    "A: mutation made after the first flush is persisted (final flush)",
    notifFile.includes("test:shutdown-drain"),
  );
  check("A: slack-wake-watches.json rewritten by shutdown (removed just before SIGTERM)", fsSync.existsSync(wakeFile));
  await sleep(800); // a delivered `touch` would have run by now
  check("A: input sent after SIGTERM never reached the shell", !fsSync.existsSync(markerAfterSigterm));

  // --- Phase B: normal speed path (no hold) ----------------------------------
  await harness.start({ REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS: "" });
  const connB = await connectAll(harness, term.id);
  // Non-vacuity for A: the same command DOES run when the server is up.
  connB.terminal.send(`touch '${markerControl}'\r`);
  const controlDeadline = Date.now() + 8000;
  while (!fsSync.existsSync(markerControl) && Date.now() < controlDeadline) await sleep(50);
  check("B: control `touch` reaches the shell while the server is up", fsSync.existsSync(markerControl));
  await connB.terminal.settle(300, 3000);
  const logOffsetB = harness.logs().length;
  const runB = signalAndAwaitExit(harness, "SIGTERM");
  const exitB = await runB.exited;
  await Promise.race([connB.closed, sleep(2000)]);
  await Promise.race([Promise.all([connB.slackSse.done, connB.requestsSse.done]), sleep(2000)]);
  const logB = exitLine(harness.logs().slice(logOffsetB));
  checkSockets("B", connB);
  check("B: exit via closed (not the cap)", logB.fields.exit === "closed", logB.line || "(no exit line)");
  check(...noBackstop("B", harness.logs().slice(logOffsetB)));
  const elapsedB = Number(logB.fields.elapsedMs);
  check(
    "B: SIGTERM-to-exit well under the cap",
    Number.isFinite(elapsedB) && elapsedB < CAP_MS * 0.66,
    `server ${elapsedB}ms, observed ${exitB.at - runB.sentAt}ms, stragglers=${logB.fields.stragglers}`,
  );
  check("B: exit code 0", exitB.code === 0, `code=${exitB.code} sig=${exitB.sig}`);

  // --- Phase C: SIGTERM during POST /api/terminals ---------------------------
  // The create is HELD between its ptyhost attach and its registration (the
  // REPORT_VIEWER_TEST_CREATE_HOLD_MS seam logs when the hold starts), so the
  // SIGTERM lands in the spawn-abort window every time.
  await harness.start({ REPORT_VIEWER_TEST_CREATE_HOLD_MS: String(CREATE_HOLD_MS) });
  const before = new Set(liveDaemonIds(harness.stateDir));
  const logOffsetC = harness.logs().length;
  const createDone = postJson(harness.port, "/api/terminals", { cols: 80, rows: 24, workspaceKey: "probe" });
  const held = await waitForLog(harness, logOffsetC, /\[test\] terminal create held before registration/, 10000);
  const spawned = liveDaemonIds(harness.stateDir).find((id) => !before.has(id)) || null;
  check("C: the create is held after its daemon attached", held && Boolean(spawned), `held=${held}`);
  const runC = signalAndAwaitExit(harness, "SIGTERM");
  await runC.exited;
  const create = await createDone;
  const logC = exitLine(harness.logs().slice(logOffsetC));
  check(
    "C: shutdown reaped the pending spawn (spawnsAborted>=1)",
    Number(logC.fields.spawnsAborted) >= 1,
    logC.line || "(no exit line)",
  );
  check(
    "C: the held create is refused with 503, never registered",
    create.status === 503,
    `status ${create.status} ${JSON.stringify(create.json)}`,
  );
  check("C: exit via closed (the drain answered the create)", logC.fields.exit === "closed", logC.line || "(no exit line)");
  const registered = new Set(registryIds(harness.stateDir));
  // A SIGTERM'd daemon kills its shell at once but may take up to its 2s
  // teardown timer to exit (the same path closeTerminalSession uses).
  let orphans = [];
  const reapDeadline = Date.now() + 4000;
  for (;;) {
    orphans = liveDaemonIds(harness.stateDir).filter((id) => !registered.has(id));
    if (!orphans.length || Date.now() > reapDeadline) break;
    await sleep(100);
  }
  check(
    "C: no live daemon whose terminal is missing from terminals.json",
    orphans.length === 0,
    `orphans=${orphans.join(",") || "none"} create=${create.status} spawnsAborted=${logC.fields.spawnsAborted}`,
  );
  await harness.start();
  const listed = ((await (await fetch(`http://127.0.0.1:${harness.port}/api/terminals`)).json()).terminals || []).map(
    (t) => t.id,
  );
  const known = new Set([term.id, ...registered]);
  const adopted = listed.filter((id) => !known.has(id));
  check(
    "C: next boot re-adopts no unregistered terminal",
    adopted.length === 0 && (!spawned || registered.has(spawned) || !listed.includes(spawned)),
    `listed=${listed.length} adopted=${adopted.join(",") || "none"}`,
  );
  await harness.stop();

  // --- Phase D: the exit waits for an in-flight Slack Wake refresh -----------
  // shutdown() captures slackWakeManager.shutdown(), which awaits the refresh in
  // flight before its final save, and the exit gate awaits that. Hold one
  // refresh at the mock Slack API, SIGTERM, then answer it with a new reply only
  // AFTER an un-awaited exit would long be done: the changed fingerprint must
  // still reach slack-wake-watches.json.
  mockSlack = await bootMockSlack();
  await harness.start({
    REPORT_VIEWER_NOTIF: "0",
    REPORT_VIEWER_SLACK_API_BASE: mockSlack.baseUrl,
    REPORT_VIEWER_SLACK_WAKE_POLL_MS: "150",
    SLACK_API_TOKEN: SLACK_TOKEN,
  });
  const wake = await postJson(harness.port, "/api/slack/messages/wakes", {
    ref: { conversationId: SLACK_CHANNEL, threadTs: SLACK_ROOT_TS },
    title: "shutdown probe thread",
    commandId: "shutdown-fast-wake",
  });
  const fingerprintOf = () => JSON.stringify(readJsonFile(wakeFile)?.entries?.[0]?.fingerprint ?? null);
  const baseline = fingerprintOf();
  check(
    "D: setup Wake watch created and baselined",
    wake.status === 201 && baseline !== "null" && !baseline.includes(SLACK_REPLY_TS),
    `status ${wake.status}`,
  );
  const replyHold = mockSlack.hold();
  const refreshInFlight = await Promise.race([replyHold.arrived.then(() => true), sleep(5000).then(() => false)]);
  check("D: a Wake refresh is in flight (held at the mock Slack API)", refreshInFlight);
  mockSlack.setReplies([
    { ts: SLACK_ROOT_TS, text: "root", reply_count: 1, latest_reply: SLACK_REPLY_TS },
    { ts: SLACK_REPLY_TS, thread_ts: SLACK_ROOT_TS, text: "a reply while the server went down" },
  ]);
  const logOffsetD = harness.logs().length;
  const runD = signalAndAwaitExit(harness, "SIGTERM");
  await sleep(400); // past the straggler sweep: nothing else holds the exit
  const exitedBeforeRelease = harness.proc === null;
  replyHold.release();
  await runD.exited;
  const logD = exitLine(harness.logs().slice(logOffsetD));
  check(
    "D: the exit waited for the in-flight Wake refresh",
    !exitedBeforeRelease && logD.fields.exit === "closed",
    `exitedBeforeRelease=${exitedBeforeRelease} ${logD.line || "(no exit line)"}`,
  );
  check(
    "D: the refresh's change is saved to slack-wake-watches.json",
    fingerprintOf() !== baseline && fingerprintOf().includes(SLACK_REPLY_TS),
    `changed=${fingerprintOf() !== baseline} hasReply=${fingerprintOf().includes(SLACK_REPLY_TS)}`,
  );

  // --- Phase E: SIGTERM right after a workspace terminal's 201 ---------------
  // The FE creates a terminal (POST /api/terminals with its workspaceId), then
  // sends a fire-and-forget add-item. A SIGTERM between the two closes the
  // listener and destroys the tab's kept-alive socket, so that add-item never
  // reaches the server (a refused connection, not the fenced 503). No add-item
  // is sent for the SIGTERM'd create here: only the create's own attach can put
  // its item in workspaces.json.
  await harness.start(workspaceEnv);
  const wsE = await postJson(harness.port, "/api/workspaces/create", { name: "spawn-attach" });
  const wsEId = wsE.json?.workspace?.id;
  // Live, the FE's add-item after the 201 finds the item already attached.
  const liveCreate = await postJson(harness.port, "/api/terminals", { cols: 80, rows: 24, workspaceId: wsEId });
  const liveId = liveCreate.json?.terminal?.id;
  const liveAdd = await postJson(harness.port, "/api/workspaces/add-item", {
    id: wsEId,
    type: "terminal",
    ref: { terminalId: liveId },
  });
  const createE = await postJson(harness.port, "/api/terminals", { cols: 80, rows: 24, workspaceId: wsEId });
  const runE = signalAndAwaitExit(harness, "SIGTERM");
  await runE.exited;
  const termEId = createE.json?.terminal?.id;
  const itemsE = terminalItemIds(harness.stateDir, wsEId);
  check(
    "E: setup workspace and both terminals created",
    wsE.status === 200 && liveCreate.status === 201 && createE.status === 201 && Boolean(liveId && termEId),
    `workspace ${wsE.status} live ${liveCreate.status} sigterm'd ${createE.status}`,
  );
  check(
    "E: the FE's add-item after a create is a dedupe no-op (one item per terminal)",
    liveAdd.status === 200 && itemsE.filter((id) => id === liveId).length === 1,
    `status ${liveAdd.status} items=${JSON.stringify(itemsE)}`,
  );
  check(
    "E: a terminal SIGTERM'd right after its 201 is in terminals.json",
    registryIds(harness.stateDir).includes(termEId),
  );
  check(
    "E: and its workspace item is in workspaces.json, with no add-item sent",
    itemsE.includes(termEId),
    `items=${JSON.stringify(itemsE)}`,
  );

  // --- Phase F: SIGTERM while lazy seeding parses (item 10) ------------------
  // Dormant leg: a viewer's connect promotes a dormant ~8 MB mirror; SIGTERM
  // lands on its `ready`, with the promotion's parse in flight. Nothing seeds
  // after the shutdown fence and the parse in flight is plain loop work, so
  // the exit is as fast as Phase B's. Both states are read from the TASKS_TEST
  // mirror-stats seam, so the leg cannot pass against an idle server.
  await harness.start({ REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS: "" });
  const termF = await harness.createTerminal({ cols: 80, rows: 24 });
  const bytesF = await printHistory(harness, termF.id, "F", 730_000, 7_500_000);
  await harness.stop();
  try {
    process.kill(termF.hostPid, "SIGKILL"); // no exit record: dead, dormant at boot
  } catch {
    /* already gone */
  }
  check("F: setup ~8 MB of history on disk", bytesF >= 7_500_000, `${bytesF} bytes`);
  await harness.start(TASKS_TEST_ENV);
  const dormantF = mirrorOf(
    await waitForStats(harness, (stats) => mirrorOf(stats, termF.id)?.state === "dormant"),
    termF.id,
  );
  check(
    "F: the ~8 MB session is dormant at boot (dead daemon), unseeded",
    dormantF?.state === "dormant" && dormantF.reason === "dead",
    JSON.stringify(dormantF),
  );
  const viewerF = await connectTerminal(harness.port, termF.id);
  viewerF.ws.on("error", () => {});
  const readyDeadline = Date.now() + 8000;
  while (!viewerF.ready && Date.now() < readyDeadline) await sleep(2);
  // The connect seeded it synchronously; its async parse runs ~170ms (8 MB).
  const promotedF = mirrorOf(await mirrorStats(harness), termF.id);
  const logOffsetF = harness.logs().length;
  const runF = signalAndAwaitExit(harness, "SIGTERM");
  const exitF = await runF.exited;
  const logF = exitLine(harness.logs().slice(logOffsetF));
  check("F: the viewer got ready before the SIGTERM", Boolean(viewerF.ready));
  check(
    "F: the connect promoted it and its parse was still running just before the SIGTERM",
    promotedF?.state === "seeded" && ["view", "splice"].includes(promotedF.trigger) && promotedF.parsing === true,
    JSON.stringify(promotedF),
  );
  const elapsedF = Number(logF.fields.elapsedMs);
  check(
    "F: SIGTERM mid-promotion exits via closed, well under the cap, no stragglers",
    logF.fields.exit === "closed" && Number.isFinite(elapsedF) && elapsedF < CAP_MS * 0.66 &&
      logF.fields.stragglers === "0",
    logF.line || "(no exit line)",
  );
  check("F: exit code 0 (promotion)", exitF.code === 0, `code=${exitF.code} sig=${exitF.sig}`);
  viewerF.close();

  // Live leg, K=1: a live ~16 MB session's background HISTORY parse holds the
  // only token; a second live session (its daemon stopped across the boot,
  // resumed once that parse runs) holds its HISTORY waiting for the token.
  // SIGTERM lands with the parse in flight and the link token-waiting: the
  // waiter is never resolved, the exit must not wait on it, and the held
  // link's daemon survives.
  await harness.start();
  for (const terminal of await listTerminals(harness.port)) await harness.deleteTerminal(terminal.id);
  const termG = await harness.createTerminal({ cols: 80, rows: 24 });
  const bytesG = await printHistory(harness, termG.id, "G", 1_400_000, 15_000_000);
  const termW = await harness.createTerminal({ cols: 80, rows: 24 });
  check(
    "F: setup a live ~16 MB session and a small live one (the pool's whole inventory)",
    bytesG >= 15_000_000 && Boolean(termW.hostPid) && (await listTerminals(harness.port)).length === 2,
    `${bytesG} bytes`,
  );
  await harness.stop();
  let wStopped = false;
  try {
    process.kill(termW.hostPid, "SIGSTOP");
    wStopped = true;
    const logOffsetG = harness.logs().length;
    await harness.start({
      ...TASKS_TEST_ENV,
      REPORT_VIEWER_MIRROR_SEED_CONCURRENCY: "1",
      REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS: "20000",
    });
    const holding = mirrorOf(
      await waitForStats(
        harness,
        (stats) => {
          const g = mirrorOf(stats, termG.id);
          return g?.state === "seeded" && g.parsing === true;
        },
        15000,
        5,
      ),
      termG.id,
    );
    process.kill(termW.hostPid, "SIGCONT");
    wStopped = false;
    const atSigterm = await waitForStats(
      harness,
      (stats) => stats.budget?.waiting >= 1 || mirrorOf(stats, termG.id)?.parsing !== true,
      3000,
      5,
    );
    const runG = signalAndAwaitExit(harness, "SIGTERM");
    const exitG = await runG.exited;
    const logG = exitLine(harness.logs().slice(logOffsetG));
    const elapsedG = Number(logG.fields.elapsedMs);
    const gAt = mirrorOf(atSigterm, termG.id);
    const wAt = mirrorOf(atSigterm, termW.id);
    check(
      "F: K=1: the live ~16 MB HISTORY splice holds the only token, its parse running",
      holding?.trigger === "splice" && holding.parsing === true,
      JSON.stringify(holding),
    );
    check(
      "F: just before the SIGTERM, the small session's HISTORY waited for that token (parse still running)",
      atSigterm?.budget?.waiting >= 1 && atSigterm.budget.grantedActive === 1 &&
        wAt?.state === "pending-splice" && gAt?.parsing === true,
      `budget=${JSON.stringify(atSigterm?.budget)} G=${JSON.stringify(gAt)} W=${JSON.stringify(wAt)}`,
    );
    check(
      "F: SIGTERM with a token-waiting link and a background parse exits via closed, well under the cap, no stragglers",
      logG.fields.exit === "closed" && Number.isFinite(elapsedG) && elapsedG < CAP_MS * 0.66 &&
        logG.fields.stragglers === "0",
      logG.line || "(no exit line)",
    );
    check("F: exit code 0 (token wait)", exitG.code === 0, `code=${exitG.code} sig=${exitG.sig}`);
    check(
      "F: the waiting link went down with the server; both daemons survive",
      processAlive(termW.hostPid) && processAlive(termG.hostPid),
      `W=${processAlive(termW.hostPid)} G=${processAlive(termG.hostPid)}`,
    );
  } finally {
    if (wStopped) {
      try {
        process.kill(termW.hostPid, "SIGCONT");
      } catch {
        /* already gone */
      }
    }
  }
} catch (error) {
  check("probe completed without throwing", false, error.stack || error.message);
} finally {
  await harness.shutdown();
  await mockSlack?.close();
}
finish("probe-shutdown-fast");
