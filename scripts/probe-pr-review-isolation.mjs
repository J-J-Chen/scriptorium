// Reviews isolation, end to end (build_spec A6/A14/A21): a review agent session
// is an ordinary terminal kept OFF the hot path. It never mints an `agent:<id>`
// card (no "Work completed" push), never enters the WAKE hot lane, /signal still
// answers 200 for it (a no-op, so the hook's journal is consumed), a terminal
// sleep rejects it, a WAKE task on it never raises a `wake:` card, and GET
// /api/terminals marks it review:true. It surfaces only as the Reviews
// source's own `reviews:<runId>` card. A legacy review terminal that collected
// an agent card and a hot item before isolation existed is cleaned by the boot
// migration. A plain terminal driven the same way is the
// CONTROL: it still produces agent cards and hot items.
//
// Sections: (1) host isolation over the registry purpose flag — BE-host only;
// (2) the legacy boot migration and (3) a real review run through the HTTP API —
// both need the Reviews service (pr-review-service.js migrate()/startRun/
// onTerminalActivity); (3) also pins that a Stop whose text asks a question ends
// a review turn READY and that a Codex exit blocks the verdict at once; (4) a
// review Stop spooled while the server was down replays to READY + one ready
// card, while a spooled real prompt replays to ASKING; (1) also pins a Claude
// question Stop; (5) the server keeps the ps sample fresh while review
// terminals live.
// Isolated server, fake gh (read-only, refuses writes), fake codex, scrubbed
// PATH, pkill teardown of every tmp dir it made.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  bootNotifServer,
  connectNotif,
  getHistory,
  listNotifs,
  check,
  finish,
  sleep,
} from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";
import { installScenario, readScenario } from "./fixtures/fake-gh-pr-reviews.mjs";
import { assertNotificationEntityShape } from "./fixtures/pr-reviews-contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GH = path.join(HERE, "fixtures", "fake-gh-pr-reviews.mjs");
const SUBS = [
  { widgetId: "agent", criteria: { source: "agent" } },
  { widgetId: "reviews", criteria: { source: "reviews" }, toast: true },
];
const IDENTITY_KEY = "github.com:1000001"; // the queue scenario's user
const PROMPT = "Please review this pr: {PR URL}\nJust review for now, dont post anything yet";
// A review final that closes with an offer: the text heuristic reads it as a
// request for input, but a review turn that says this is finished (READY).
const QUESTION_STOP = {
  hook_event_name: "Stop",
  last_assistant_message: "Two findings above.\n\nWould you like me to post these findings to the PR?",
};
const REVIEW_PS_TRUST_MS = 10_000; // server.js: a ps sample older than this is ignored

const root = fs.realpathSync(tmpDir("review-iso", { reap: true }));
const bin = path.join(root, "bin");
const repo = path.join(root, "APP");
const fixtureDir = path.join(root, "gh");
const ghLog = path.join(root, "gh.log");
const agentFile = path.join(root, "codex.json");
fs.mkdirSync(bin);
fs.mkdirSync(repo);
// The fake gh is `#!/usr/bin/env node`; the scrubbed PATH reaches node only here.
fs.symlinkSync(process.execPath, path.join(bin, "node"));
installScenario("queue", fixtureDir);
const scenario = readScenario(fixtureDir);

// The mapped repository folder: a local git repo whose origin names the GitHub
// repository (no network; nothing is ever fetched or pushed).
const git = (...args) =>
  execFileSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git("init", "-b", "main");
git("config", "user.name", "Review fixture");
git("config", "user.email", "fixture@example.invalid");
fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
git("add", ".");
git("commit", "-m", "fixture");
git("remote", "add", "origin", "https://github.com/Acme/APP.git");

// Fake Codex: answers the read-only app-server config query; the interactive
// launch records its argv/cwd/input and idles on stdin like a waiting composer.
const fakeCodex = path.join(bin, "codex");
fs.writeFileSync(
  fakeCodex,
  `#!${process.execPath}
const fs = require("node:fs");
const file = ${JSON.stringify(agentFile)};
if (process.argv.includes("app-server")) {
  const config = { model: "fixture-model", model_reasoning_effort: "ultra" };
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    let request; try { request = JSON.parse(line); } catch { return; }
    if (request.id == null) return;
    const result = request.method === "config/read" ? { config, origins: {}, layers: [] }
      : request.method === "model/list" ? { data: [], nextCursor: null } : {};
    process.stdout.write(JSON.stringify({ id: request.id, result }) + "\\n");
  });
} else {
  const record = { argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, input: "" };
  const save = () => fs.writeFileSync(file, JSON.stringify(record));
  save();
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (data) => { record.input += data.toString("hex"); save(); });
  process.stdout.write("Review fixture ready\\r\\n");
}
`,
  { mode: 0o755 },
);

const pullOf = (number) => scenario.pulls.find((pull) => pull.number === number);

let h = null;
const clients = [];

async function until(read, timeoutMs = 10_000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

async function http(method, route, body) {
  const res = await fetch(`http://127.0.0.1:${h.port}${route}`, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, json };
}
const post = (route, body = {}) => http("POST", route, body);
const get = (route) => http("GET", route);
const runView = async (runId) => (await get(`/api/pr-reviews/runs/${runId}`)).json?.run || null;
const reviewPs = async (body = {}) => (await post("/api/tasks/_test/review-ps", body)).json;
const readAgentRecord = () => {
  try {
    return JSON.parse(fs.readFileSync(agentFile, "utf8"));
  } catch {
    return null;
  }
};

const terminalSummary = async (id) =>
  ((await get("/api/terminals")).json?.terminals || []).find((t) => t.id === id) || null;
const hotItem = async (id) =>
  ((await get("/api/tasks")).json?.tasks || []).find((t) => t.id === `hot:${id}`) || null;
const liveEntity = async (id) =>
  ((await listNotifs(h.port)).notifications || []).find((n) => n.id === id) || null;
const inHistory = async (id) => ((await getHistory(h.port)).history || []).some((n) => n.id === id);
const activeCard = (entity) => Boolean(entity) && !["resolved-upstream", "dismissed"].includes(entity.state);
const registryEntry = (id) => {
  try {
    const payload = JSON.parse(fs.readFileSync(path.join(h.stateDir, "terminals.json"), "utf8"));
    return (payload.terminals || []).find((t) => t.id === id) || null;
  } catch {
    return null;
  }
};
// Every notification id any connected tab ever saw (snapshot or delta).
const seenIds = () => {
  const ids = new Set();
  for (const client of clients) {
    for (const message of client.messages) {
      if (message.type === "snapshot") for (const n of message.notifications || []) ids.add(n.id);
      if (message.type === "delta" && message.notification?.id) ids.add(message.notification.id);
    }
  }
  return ids;
};
async function tab() {
  const client = await connectNotif(h.port);
  clients.push(client);
  await client.hello({ subscriptions: SUBS, focused: false });
  return client;
}
const activity = (id, state, evidence = true) =>
  post("/api/notifications/_test/agent-activity", { id, state, evidence });
const armAgent = (id, kind = "codex") => post("/api/tasks/_test/arm-agent", { id, kind });
const signal = (id, type) => post(`/api/terminals/${id}/signal?type=${type}`, {});
// A restored session answers 503 "Terminal is still restoring." until its boot
// process-table reconcile settles; an unknown type is otherwise side-effect free.
const bootReconciled = (id) =>
  until(async () => {
    const r = await signal(id, "probe-unknown");
    return r.json?.error !== "Terminal is still restoring.";
  }, 20_000, 150);

// Proves a terminal never reached the hot path: no agent card anywhere (live,
// history, any tab's stream) and no hot item.
async function assertIsolated(label, id) {
  check(`${label}: no agent:<id> entity was ever created`,
    !seenIds().has(`agent:${id}`) && !(await liveEntity(`agent:${id}`)) && !(await inHistory(`agent:${id}`)));
  check(`${label}: no WAKE hot item`, !(await hotItem(id)));
}

try {
  h = await bootNotifServer({
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: repo,
    REPORT_VIEWER_ENV_FILES: path.join(root, "no-env-file"),
    REPORT_VIEWER_FILE_ROOTS: [root, os.tmpdir(), fs.realpathSync(os.tmpdir())].join(":"),
    REPORT_VIEWER_WORKSPACES_DIR: path.join(root, "workspaces"),
    REPORT_VIEWER_BIN_DIR_OVERRIDE: path.join(root, "shims"),
    REPORT_VIEWER_REAL_CODEX: fakeCodex,
    REPORT_VIEWER_PR_REVIEWS: "1",
    REPORT_VIEWER_PR_REVIEWS_GH: FAKE_GH,
    REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR: fixtureDir,
    REPORT_VIEWER_PR_REVIEWS_GH_LOG: ghLog,
    REPORT_VIEWER_TASKS: "1",
    REPORT_VIEWER_TASKS_TEST: "1",
    REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS: "0", // wake cards live at once after boot
    REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
    REPORT_VIEWER_CURSOR_HOOKS: "0",
    REPORT_VIEWER_REPORTS_WATCH: "0",
    REPORT_VIEWER_LEAK_SWEEP: "0",
  });
  await tab();

  // --- setup: R (review by registry flag), P/Q (plain controls), L (legacy) --
  const R = (await h.createTerminal()).id;
  const P = (await h.createTerminal()).id;
  const Q = (await h.createTerminal()).id;
  const L = (await h.createTerminal()).id;

  // L ran a review BEFORE isolation existed: it holds an agent card + hot item.
  await armAgent(L);
  await activity(L, "finished");
  check("precondition: the legacy review terminal holds an active agent card",
    activeCard(await until(() => liveEntity(`agent:${L}`), 5000)));
  check("precondition: the legacy review terminal holds a hot item",
    (await until(() => hotItem(L), 5000))?.lane === "hot");

  await h.stop();
  // R becomes a review session through the durable registry flag alone.
  const registryPath = path.join(h.stateDir, "terminals.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  for (const entry of registry.terminals) if (entry.id === R) entry.purpose = "review";
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2));
  // A legacy run record owning L, as the old service wrote it.
  const legacyPull = pullOf(12794);
  const createdAt = new Date(Date.now() - 3_600_000).toISOString();
  const legacyRunId = "review_9f000000-0000-4000-8000-000000000001";
  fs.writeFileSync(
    path.join(h.stateDir, "pr-reviews.json"),
    JSON.stringify({
      version: 1,
      settings: {
        provider: "codex", model: "", effort: "", prompt: PROMPT, includeTeams: false,
        repositories: [{ repository: "acme/app", path: repo }],
      },
      runs: [{
        id: legacyRunId, identityKey: IDENTITY_KEY, prKey: "acme/app#12794", repository: "acme/app",
        number: 12794, title: legacyPull.title, url: legacyPull.html_url, headSha: legacyPull.head.sha,
        baseSha: legacyPull.base.sha, clientRequestId: "",
        preset: { provider: "codex", model: "", effort: "", prompt: PROMPT },
        prompt: PROMPT.replace("{PR URL}", legacyPull.html_url), terminalId: L, workspaceId: null,
        state: "finished", createdAt, startedAt: createdAt, error: null,
        checkoutPath: path.join(h.stateDir, "pr-reviews", "checkouts", legacyRunId),
      }],
    }),
    { mode: 0o600 },
  );
  await h.start();
  const afterRestart = await tab();
  for (const id of [R, P, Q, L]) await bootReconciled(id);

  // --- (1) host isolation over the registry purpose flag ---------------------
  check("summary marks the flagged terminal review:true", (await terminalSummary(R))?.review === true);
  check("a plain terminal's summary carries no review flag",
    (await terminalSummary(P)) !== null && !("review" in (await terminalSummary(P))));
  check("the purpose flag survives the restart in terminals.json", registryEntry(R)?.purpose === "review");

  await armAgent(R);
  await armAgent(P);
  const signalR = await signal(R, "waiting");
  check("/signal for a review terminal answers 200 (journal consumed, never 503)",
    signalR.status === 200 && signalR.json?.ok === true, `${signalR.status} ${JSON.stringify(signalR.json)}`);
  const signalP = await signal(P, "waiting");
  check("CONTROL: /signal waiting on a plain terminal answers 200", signalP.status === 200);
  check("the review terminal's own activity still tracks the agent (waiting)",
    (await terminalSummary(R))?.activity?.state === "waiting");
  check("CONTROL: a plain waiting agent gets an active agent card",
    activeCard(await until(() => liveEntity(`agent:${P}`), 5000)));
  check("CONTROL: a plain waiting agent gets a waiting-for-input hot item",
    (await until(() => hotItem(P), 5000))?.hotType === "waiting-for-input");
  await assertIsolated("waiting review session", R);

  for (const id of [R, P]) {
    await activity(id, "running");
    await activity(id, "finished");
  }
  check("CONTROL: a plain finished turn gets an active agent card",
    activeCard(await until(async () => {
      const card = await liveEntity(`agent:${P}`);
      return activeCard(card) && card;
    }, 5000)));
  check("CONTROL: a plain finished turn gets a completion hot item",
    Boolean(await until(async () => (await hotItem(P))?.hotType === "completion", 5000)));
  await assertIsolated("finished review session", R);
  const finishedAt = Date.parse(registryEntry(R)?.activity?.updatedAt);
  check("rollback safety: the review terminal's hot watermark still advances",
    Number.isFinite(registryEntry(R)?.hotLastFinishTs) && registryEntry(R).hotLastFinishTs >= finishedAt);

  // The 30 s reconcile floor: a missed episode surfaces for a plain terminal,
  // never for a review one (whose watermark advances so nothing re-fires).
  await post("/api/tasks/_test/missed-hot-activity", { id: R, state: "finished" });
  await post("/api/tasks/_test/missed-hot-activity", { id: Q, state: "finished" });
  const floor = await post("/api/tasks/_test/hot-floor", {});
  const surfaced = floor.json?.surfaced || [];
  check("CONTROL: the hot floor surfaces a plain terminal's missed finish", surfaced.includes(Q));
  check("the hot floor never surfaces a review terminal", !surfaced.includes(R));
  const missedAt = Date.parse(registryEntry(R)?.activity?.updatedAt);
  check("the floor advances the review terminal's watermark",
    Number.isFinite(registryEntry(R)?.hotLastFinishTs) && registryEntry(R).hotLastFinishTs >= missedAt);

  const sleepR = await post("/api/tasks/sleep-terminal", {
    terminalId: R, date: Date.now() + 60_000, commandId: "iso-sleep-review",
  });
  check("sleep-terminal rejects a review session",
    sleepR.json?.ok === false && sleepR.json?.reason === "review-session", JSON.stringify(sleepR.json));
  const S = (await h.createTerminal()).id;
  const sleepS = await post("/api/tasks/sleep-terminal", {
    terminalId: S, date: Date.now() + 60_000, commandId: "iso-sleep-plain",
  });
  check("CONTROL: sleep-terminal accepts a plain terminal",
    sleepS.json?.ok === true && sleepS.json?.id === `hot:${S}`, JSON.stringify(sleepS.json));

  // The agent connector's reconcile floor must not rebuild the card either.
  await post("/api/notifications/_test/reconcile", { source: "agent" });
  await sleep(500);
  await assertIsolated("after sleep + agent reconcile", R);

  // A WAKE task that references a review session never raises a wake card
  // (2026-10-08 wake notifications) — not on its date wake, not from the floor.
  const captureOn = async (key, title) =>
    (await post("/api/tasks/capture", {
      title, sourceRef: { source: "agent", key }, wakeAt: Date.now() + 200,
    })).json?.id;
  const wakeR = await captureOn(R, "review follow-up");
  const wakeP = await captureOn(P, "plain follow-up");
  await sleep(350);
  await post("/api/tasks/_test/sweep", {});
  await post("/api/notifications/_test/reconcile", { source: "wake" });
  const wokeR = ((await get("/api/tasks")).json?.tasks || []).find((t) => t.id === wakeR);
  check("a task on the review session still wakes (WAKE itself is untouched)",
    wokeR?.state === "tray" && Number.isFinite(wokeR?.lastWake?.at), JSON.stringify(wokeR?.lastWake));
  check("CONTROL: a task on a plain terminal gets a wake card",
    activeCard(await until(() => liveEntity(`wake:${wakeP}`), 5000)));
  check("a task on a review session never gets a wake card",
    !(await liveEntity(`wake:${wakeR}`)) && !(await inHistory(`wake:${wakeR}`)));

  // Reviews also runs Claude: its Stop whose final text only asks a question
  // ends a review turn (finished, never waiting); the same Stop on a plain
  // terminal still waits (CONTROL). P then returns to a finished Codex turn so
  // section (3)'s control starts from the same state as before.
  await armAgent(R, "claude");
  await armAgent(P, "claude");
  const claudeAsks = { hook_event_name: "Stop", last_assistant_message: QUESTION_STOP.last_assistant_message };
  const claudeR = await post(`/api/terminals/${R}/signal?type=stop`, claudeAsks);
  const claudeP = await post(`/api/terminals/${P}/signal?type=stop`, claudeAsks);
  check("a review Claude Stop ending in a question finishes the turn, never waiting",
    claudeR.status === 200 &&
      Boolean(await until(async () => (await terminalSummary(R))?.activity?.state === "finished", 8000, 150)),
    `${claudeR.status} ${(await terminalSummary(R))?.activity?.state}`);
  check("CONTROL: a plain Claude Stop ending in a question is waiting",
    claudeP.status === 200 && (await terminalSummary(P))?.activity?.state === "waiting");
  await assertIsolated("review session after a Claude question Stop", R);
  await armAgent(P);
  await activity(P, "finished");
  check("precondition: the plain control is back on a finished Codex turn",
    Boolean(await until(async () => (await hotItem(P))?.hotType === "completion", 5000)));

  // --- (2) legacy migration at boot (needs the Reviews service) --------------
  const migrated = await until(async () => (await terminalSummary(L))?.review === true, 8000);
  check("migration: the legacy review terminal is marked review:true", Boolean(migrated),
    "needs pr-review-service migrate() / ownsTerminal()");
  check("migration: purpose 'review' is stamped into terminals.json",
    Boolean(await until(() => registryEntry(L)?.purpose === "review", 3000)));
  check("migration: the legacy agent card is resolved",
    Boolean(await until(async () => !activeCard(await liveEntity(`agent:${L}`)), 3000)));
  check("migration: the legacy hot item is dropped",
    Boolean(await until(async () => !(await hotItem(L)), 3000)));
  check("restart is silent: no reviews alert at boot",
    !afterRestart.alerts.some((a) => a.id.startsWith("reviews:") && a.id.includes(legacyRunId)));

  // --- (3) a review run through the HTTP API (needs the Reviews service) -----
  const refreshed = await post("/api/pr-reviews/refresh");
  check("POST /api/pr-reviews/refresh answers 200", refreshed.status === 200, `${refreshed.status}`);
  const started = await post("/api/pr-reviews/runs", {
    repository: "acme/app", number: 12760, clientRequestId: "iso-run-1",
  });
  const run = started.json?.run;
  check("POST /api/pr-reviews/runs launches a review (202 {run})",
    started.status === 202 && typeof run?.id === "string",
    `${started.status} ${JSON.stringify(started.json)?.slice(0, 300)}`);
  if (started.status === 202 && run?.id) {
    const runningRun = await until(async () => {
      const current = (await get(`/api/pr-reviews/runs/${run.id}`)).json?.run;
      return current?.terminalId && (await terminalSummary(current.terminalId)) ? current : null;
    }, 20_000, 200);
    const T = runningRun?.terminalId;
    check("the review run's terminal exists", Boolean(T));
    if (T) {
      const runEntityId = `reviews:${run.id}`;
      check("the review terminal's summary carries review:true", (await terminalSummary(T))?.review === true);
      check("the review terminal is stamped purpose 'review' in terminals.json",
        Boolean(await until(() => registryEntry(T)?.purpose === "review", 3000)));
      const launched = await until(() => {
        try { return JSON.parse(fs.readFileSync(agentFile, "utf8")); } catch { return null; }
      }, 20_000, 200);
      check("the review agent starts in the mapped repository folder (no app checkout)",
        Boolean(launched) && fs.realpathSync(launched.cwd) === repo, launched?.cwd || "codex never launched");

      await activity(T, "running");
      await activity(T, "finished");
      const ready = await until(async () => {
        const entity = await liveEntity(runEntityId);
        return entity?.type === "review-ready" ? entity : null;
      }, 15_000, 250);
      check("a finished review turn surfaces a reviews:<runId> card", Boolean(ready));
      check("the reviews card is priority action and names the terminal",
        ready?.priority === "action" && ready?.raw?.terminalId === T, JSON.stringify(ready)?.slice(0, 300));
      let shapeError = "";
      try {
        if (ready) assertNotificationEntityShape(ready);
      } catch (error) {
        shapeError = error.message;
      }
      check("the reviews card matches the notification contract", Boolean(ready) && !shapeError, shapeError);
      check("the reviews card alerted once in an away tab",
        afterRestart.alerts.filter((a) => a.id === runEntityId).length === 1);
      await activity(T, "waiting");
      check("a waiting review agent turns the card into review-asking",
        Boolean(await until(async () => (await liveEntity(runEntityId))?.type === "review-asking", 5000)));
      await assertIsolated("review run session", T);

      await armAgent(T);
      await activity(T, "running");
      const signalT = await signal(T, "waiting");
      check("/signal on the review run's terminal answers 200 and stays a no-op",
        signalT.status === 200 && !(await hotItem(T)) && !(await liveEntity(`agent:${T}`)),
        `${signalT.status} ${JSON.stringify(signalT.json)}`);
      const sleepT = await post("/api/tasks/sleep-terminal", {
        terminalId: T, date: Date.now() + 60_000, commandId: "iso-sleep-run",
      });
      check("sleep-terminal rejects the review run's terminal", sleepT.json?.reason === "review-session");
      await assertIsolated("review run session (end)", T);

      // A Codex Stop whose final text only offers to post ends the review turn
      // READY (the question stays visible in the session), never ASKING. The
      // same payload on a plain terminal still opens a waiting loop (CONTROL).
      const stopT2 = await post(`/api/terminals/${T}/signal?type=codex-stop`, QUESTION_STOP);
      check("a review Stop ending in a question answers 200", stopT2.status === 200, `${stopT2.status}`);
      const readyAfterQuestion = await until(async () => {
        const view = await runView(run.id);
        return view?.state === "ready" ? view : null;
      }, 8000, 200);
      check("a review Stop ending in a question settles READY, not ASKING",
        Boolean(readyAfterQuestion) && (await terminalSummary(T))?.activity?.state === "finished",
        `${JSON.stringify(await runView(run.id))?.slice(0, 300)}`);
      const sendable = await until(async () => {
        const view = await runView(run.id);
        return view?.canSend === true && view.sendBlockedReason === null ? view : null;
      }, 8000, 250);
      check("that READY review is sendable while Codex runs", Boolean(sendable),
        `${JSON.stringify(await runView(run.id))?.slice(0, 300)}`);
      const stopP = await post(`/api/terminals/${P}/signal?type=codex-stop`, QUESTION_STOP);
      check("CONTROL: a plain Codex Stop ending in a question is waiting",
        stopP.status === 200 && Boolean(await until(async () => (await terminalSummary(P))?.activity?.state === "waiting", 6000)));
      check("CONTROL: ... and opens a waiting-for-input hot item",
        Boolean(await until(async () => (await hotItem(P))?.hotType === "waiting-for-input", 5000)));
      await assertIsolated("review session after a question Stop", T);

      // Codex exiting to the shell prompt blocks the verdict at once, even while
      // the newest (held) ps sample — taken before the exit and still inside the
      // trust window — shows Codex in the foreground.
      const held = await reviewPs({ hold: true });
      check("precondition: a fresh pre-exit ps sample is held",
        held?.hold === true && held.sampleAgeMs != null && held.sampleAgeMs < 5000, JSON.stringify(held));
      let killed = false;
      try {
        process.kill(launched?.pid, "SIGTERM");
        killed = true;
      } catch {
        /* no recorded pid: the check below reports it */
      }
      check("precondition: the review's Codex was stopped", killed, `pid ${launched?.pid}`);
      const exitedView = await until(async () => {
        const view = await runView(run.id);
        return view?.sendBlockedReason === "exited" ? view : null;
      }, 5000, 100);
      const heldAfter = await reviewPs({ hold: false });
      check("Codex back at the prompt blocks the verdict while the pre-exit sample is still trusted",
        Boolean(exitedView) && exitedView.canSend === false &&
          heldAfter?.sampleAgeMs != null && heldAfter.sampleAgeMs < REVIEW_PS_TRUST_MS,
        `${JSON.stringify(await runView(run.id))?.slice(0, 300)} sample ${heldAfter?.sampleAgeMs}ms`);
    }
  }

  // --- (4) a review turn that ends while the server is down -----------------
  // Its Codex Stop is spooled (the hook's POST was refused) and its text ends in
  // a question. Boot replay must end the turn READY and raise one review-ready
  // card: a review terminal has no hot loop to carry the completion. A plain
  // terminal's spooled question still opens a waiting loop (CONTROL).
  try {
    fs.unlinkSync(agentFile);
  } catch {
    /* first launch already gone */
  }
  const started2 = await post("/api/pr-reviews/runs", {
    repository: "acme/app", number: 12795, clientRequestId: "iso-run-2",
  });
  const run2 = started2.json?.run;
  check("a second review launches (202 {run})", started2.status === 202 && typeof run2?.id === "string",
    `${started2.status} ${JSON.stringify(started2.json)?.slice(0, 300)}`);
  if (started2.status === 202 && run2?.id) {
    const T2 = await until(async () => {
      const current = await runView(run2.id);
      const summary = current?.terminalId ? await terminalSummary(current.terminalId) : null;
      return summary?.activity?.kind === "codex" && readAgentRecord() ? current.terminalId : null;
    }, 20_000, 200);
    check("the second review's Codex is running in its terminal", Boolean(T2));
    if (T2) {
      await activity(T2, "running");
      check("precondition: the second review is mid-turn (REVIEWING)",
        Boolean(await until(async () => (await runView(run2.id))?.state === "reviewing", 5000)));
      const C = (await h.createTerminal()).id;
      await h.stop();
      const spoolDir = path.join(h.stateDir, "signal-spool");
      fs.mkdirSync(spoolDir, { recursive: true });
      const spoolFor = (name, id) => {
        const file = path.join(spoolDir, `${name}.spool`);
        fs.writeFileSync(file,
          `http://127.0.0.1:${h.port}/api/terminals/${id}/signal?type=codex-stop\n${JSON.stringify(QUESTION_STOP)}`);
        return file;
      };
      const reviewSpool = spoolFor("iso-review-stop", T2);
      const plainSpool = spoolFor("iso-plain-stop", C);
      await h.start();
      const afterSpool = await tab();
      for (const id of [T2, C]) await bootReconciled(id);
      const replayed = await until(async () => {
        const view = await runView(run2.id);
        return view?.state === "ready" ? view : null;
      }, 10_000, 250);
      check("a review Stop replayed from the spool ends the turn READY (not stuck REVIEWING)",
        Boolean(replayed), `${JSON.stringify(await runView(run2.id))?.slice(0, 300)}`);
      check("the replayed review turn is sendable",
        Boolean(await until(async () => (await runView(run2.id))?.canSend === true, 8000, 250)),
        `${JSON.stringify(await runView(run2.id))?.slice(0, 300)}`);
      const readyCard = await until(async () => {
        const entity = await liveEntity(`reviews:${run2.id}`);
        return entity?.type === "review-ready" ? entity : null;
      }, 15_000, 250);
      check("one review-ready card follows the replayed completion",
        Boolean(readyCard) && afterSpool.alerts.filter((a) => a.id === `reviews:${run2.id}`).length === 1,
        JSON.stringify(readyCard)?.slice(0, 300));
      check("both spooled Stops were consumed", !fs.existsSync(reviewSpool) && !fs.existsSync(plainSpool));
      await assertIsolated("spool-replayed review session", T2);
      check("CONTROL: a plain terminal's spooled question still opens a waiting loop",
        (await until(() => hotItem(C), 5000))?.hotType === "waiting-for-input");

      // A spooled real prompt (an explicit wait / permission Notification) is
      // never replayed as READY: nobody could answer it while the server was
      // down, so the review stays ASKING and a verdict's Enter cannot land in it.
      await h.stop();
      const waitSpool = path.join(spoolDir, "iso-review-wait.spool");
      fs.writeFileSync(waitSpool, `http://127.0.0.1:${h.port}/api/terminals/${T2}/signal?type=waiting\n{}`);
      await h.start();
      await tab();
      await bootReconciled(T2);
      const asking = await until(async () => {
        const view = await runView(run2.id);
        return view?.state === "asking" ? view : null;
      }, 10_000, 250);
      check("a review's spooled prompt replays to ASKING (verdict blocked), never READY",
        Boolean(asking) && asking.canSend === false && asking.sendBlockedReason === "asking",
        `${JSON.stringify(await runView(run2.id))?.slice(0, 300)}`);
      check("... raising the review-asking card",
        Boolean(await until(async () => (await liveEntity(`reviews:${run2.id}`))?.type === "review-asking", 5000)));
      check("the spooled prompt was consumed", !fs.existsSync(waitSpool));
      await assertIsolated("spool-replayed review prompt", T2);
    }
  }

  // --- (5) a stale ps sample never flips a run's state --------------------------
  // No background ps runs: past the trust window the projection falls back to
  // the activity machine's synchronous view, and it must agree with a trusted
  // sample (the idle chip poll reads stale samples; it must not flicker).
  const runStates = async () => ((await get("/api/pr-reviews")).json?.cards || [])
    .filter((card) => card.run?.live)
    .map((card) => [card.run.id, card.run.state, card.run.canSend, card.run.sendBlockedReason])
    .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
  // Keep the sample fresh past CODEX EXITED's 10 s stability window first, so
  // both reads compare settled states.
  for (let i = 0; i < 7; i++) {
    await get("/api/pr-reviews"); // each GET schedules a sample
    await sleep(2000);
  }
  const fresh = await reviewPs();
  check("a GET keeps the ps sample inside the trust window", fresh?.sampleAgeMs != null && fresh.sampleAgeMs < 5000, JSON.stringify(fresh));
  const trusted = await runStates();
  await reviewPs({ hold: true });
  await sleep(11_000); // past REVIEW_PS_TRUST_MS, with no new sample
  const stale = await reviewPs();
  const fallback = await runStates();
  await reviewPs({ hold: false });
  check("no background ps: without a GET the held sample ages past the trust window",
    stale?.sampleAgeMs != null && stale.sampleAgeMs > 10_000, JSON.stringify(stale));
  check("a stale ps sample gives the same run states as a trusted one (no flicker)",
    trusted.length > 0 && JSON.stringify(trusted) === JSON.stringify(fallback),
    `trusted ${JSON.stringify(trusted)} vs stale ${JSON.stringify(fallback)}`);

  // GitHub stays read-only: every fake-gh call was a GET the fake served.
  const ghCalls = (() => {
    try {
      return fs.readFileSync(ghLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  })();
  check("every gh call was a served read-only GET",
    ghCalls.every((call) => call.refused == null && call.argv?.[0] === "api" &&
      call.argv[call.argv.indexOf("--method") + 1] === "GET"),
    `${ghCalls.length} calls`);
} catch (error) {
  check("probe ran without an exception", false, error?.stack || String(error));
} finally {
  for (const client of clients) {
    try {
      client.ws.close();
    } catch {
      /* already closed */
    }
  }
  if (h) await h.shutdown();
  // Backstop for anything spawned from this probe's own tmp root (fake codex).
  spawnSync("pkill", ["-f", root], { stdio: "ignore" });
  fs.rmSync(root, { recursive: true, force: true });
}

finish("probe-pr-review-isolation");
