// Transport probe for the Reviews HTTP API (pr-review-routes.js over the real
// server): an isolated server (temp STATE_DIR + WORKTREES_ROOT) with the fake
// gh (scripts/fixtures/fake-gh-pr-reviews.mjs, queue scenario) and the fake
// Codex (scripts/fixtures/fake-codex-pr-reviews.mjs) on a scrubbed PATH, and a
// local git repo standing in for the reviewed repository's checkout (origin
// names the scenario's repository; nothing is ever fetched or pushed).
//
// Hits every route in the contract (scripts/fixtures/pr-reviews-contract.mjs
// ROUTES) and asserts exact shapes and error bodies (codes + HTTP statuses),
// no built-in repository mapping (phase 1 increment 1.6: the defaults are
// empty even with SCRIPTORIUM_DEFAULT_PROJECT_DIR naming the checkout) and an
// explicit Settings mapping kept across a poll, the dnd fields, a real send
// (the fake Codex's input log shows the bracketed paste and the separate
// Enter), restart/close lifecycles, a signed-out gh, the cleanup GET/POST, the
// login suffix /api/config serves the Reviews FE, a disabled server (the
// plugin host's 503 stub, 3.15), a form post refused 415 before any launch, and that
// the fake gh only ever saw GET reads. Teardown pkills every tmp dir it made.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootNotifServer, check, finish, sleep } from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";
import { installScenario } from "./fixtures/fake-gh-pr-reviews.mjs";
import {
  assertCleanupListShape, assertCleanupResultShape, assertErrorBody, assertRunShape, assertSnapshotShape, ROUTES,
} from "./fixtures/pr-reviews-contract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GH = path.join(HERE, "fixtures", "fake-gh-pr-reviews.mjs");
const FAKE_CODEX = path.join(HERE, "fixtures", "fake-codex-pr-reviews.mjs");
const REPO = "acme/app";

const root = fs.realpathSync(tmpDir("review-transport", { reap: true }));
const bin = path.join(root, "bin");
const repo = path.join(root, "APP");
const fixtureDir = path.join(root, "gh");
const ghLog = path.join(root, "gh.log");
const codexLog = path.join(root, "codex.log");
fs.mkdirSync(bin);
fs.mkdirSync(repo);
// The fake gh is `#!/usr/bin/env node`; the scrubbed PATH reaches node only here.
fs.symlinkSync(process.execPath, path.join(bin, "node"));
// Named `codex` so the ps classifier sees Codex in the foreground.
const fakeCodex = path.join(bin, "codex");
fs.writeFileSync(fakeCodex, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(FAKE_CODEX).href)});\n`, { mode: 0o755 });
installScenario("queue", fixtureDir);

const git = (...args) => execFileSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git("init", "-b", "main");
git("config", "user.name", "Review fixture");
git("config", "user.email", "fixture@example.invalid");
fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
git("add", ".");
git("commit", "-m", "fixture");
git("remote", "add", "origin", "https://github.com/Acme/APP.git");

const baseEnv = {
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
  REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
  REPORT_VIEWER_CURSOR_HOOKS: "0",
  REPORT_VIEWER_REPORTS_WATCH: "0",
  REPORT_VIEWER_LEAK_SWEEP: "0",
  REVIEWS_FAKE_CODEX_LOG: codexLog,
  REVIEWS_FAKE_CODEX_WORK_MS: "1500",
};

let h = null;
let off = null;
let requestSeq = 0;
const exercised = new Set(); // contract route keys that answered on the enabled server
const rid = (label = "tr") => `${label}-${++requestSeq}`;

async function http(server, method, route, body, { raw = null, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (raw !== null) {
    init.headers["content-type"] = "application/json";
    init.body = raw;
  } else if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`http://127.0.0.1:${server.port}${route}`, init);
  if (server === h) exercised.add(`${method} ${route.replace(/\/runs\/[^/]+/, "/runs/:id")}`);
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json, cacheControl: res.headers.get("cache-control") };
}
const get = (route) => http(h, "GET", route);
const post = (route, body = {}, options) => http(h, "POST", route, body, options);
const patch = (route, body, options) => http(h, "PATCH", route, body, options);

async function until(read, timeoutMs = 15_000, stepMs = 150) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(stepMs);
  }
}

function shapeProblem(fn) {
  try { fn(); return ""; } catch (error) { return error.message; }
}

// An error answer: the documented code with its HTTP status and exact body,
// in the HTTP kit's envelope (4.5b: ok:false beside the kept error and code;
// `error`, when given, is the exact text, and an http() answer is no-store).
function checkError(name, route, response, code, { error = null } = {}) {
  const problem = shapeProblem(() => assertErrorBody(route, response.status, response.json));
  const ok = !problem && response.json?.code === code && response.json?.ok === false &&
    (error === null || response.json?.error === error) && (response.cacheControl === undefined || response.cacheControl === "no-store");
  check(name, ok, ok ? "" : `${response.status} ${response.cacheControl} ${JSON.stringify(response.json)?.slice(0, 200)} ${problem}`);
}

function checkSnapshot(name, response, extra = () => true) {
  const problem = response.status === 200 ? shapeProblem(() => assertSnapshotShape(response.json)) : `HTTP ${response.status}`;
  const ok = !problem && extra(response.json) && response.cacheControl === "no-store";
  check(name, ok, ok ? "" : problem || JSON.stringify(response.json)?.slice(0, 300));
}

function checkRun(name, response, status, extra = () => true) {
  const run = response.json?.run;
  const problem = response.status === status ? (run ? shapeProblem(() => assertRunShape(run)) : "no run") : `HTTP ${response.status} ${JSON.stringify(response.json)?.slice(0, 200)}`;
  const ok = !problem && extra(response.json);
  check(name, ok, ok ? "" : problem || JSON.stringify(response.json)?.slice(0, 300));
  return run;
}

const codexEntries = () => {
  try { return fs.readFileSync(codexLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
const codexInputHex = () => codexEntries().filter((entry) => entry.hex).map((entry) => entry.hex);
const ghEntries = () => {
  try { return fs.readFileSync(ghLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
const terminalIds = async () => ((await get("/api/terminals")).json?.terminals || []).map((terminal) => terminal.id);
const activity = (id, state) => post("/api/notifications/_test/agent-activity", { id, state, evidence: true });
const hex = (text) => Buffer.from(text, "utf8").toString("hex");

try {
  h = await bootNotifServer(baseEnv);

  // --- snapshot + mapping + refresh -----------------------------------------------
  const first = await get("/api/pr-reviews");
  checkSnapshot("GET /api/pr-reviews answers a contract snapshot (no-store)", first);
  check("settings: the defaults are empty (no built-in repository mapping)",
    Array.isArray(first.json?.settings?.repositories) && first.json.settings.repositories.length === 0, JSON.stringify(first.json?.settings?.repositories));
  // Map the checkout the way Settings does, then poll.
  checkSnapshot("settings: an explicit mapping answers the snapshot", await patch("/api/pr-reviews/settings", { repositories: [{ repository: REPO, path: repo }] }),
    (s) => JSON.stringify(s.settings.repositories) === JSON.stringify([{ repository: REPO, path: repo }]));
  const refreshed = await post("/api/pr-reviews/refresh", undefined);
  checkSnapshot("POST /refresh answers the polled snapshot", refreshed, (s) =>
    s.enabled && s.connected && s.identity?.login === "wren-acme" && !s.loading && s.error === null);
  const cardKeys = new Set((refreshed.json?.cards || []).map((card) => card.key));
  check("refresh: requested PRs are listed, the unrequested one is not",
    ["12794", "12795", "12796", "12797", "12798", "12799", "12760"].every((n) => cardKeys.has(`${REPO}#${n}`)) && !cardKeys.has(`${REPO}#12770`));
  check("refresh: the dnd fields are present", typeof refreshed.json?.dnd === "boolean" && typeof refreshed.json?.dndEpoch === "string" &&
    Number.isSafeInteger(refreshed.json?.dndRevision) && Object.hasOwn(refreshed.json || {}, "dndSuppressedThrough"));
  check("refresh: the explicit mapping is kept", JSON.stringify(refreshed.json?.settings?.repositories) === JSON.stringify([{ repository: REPO, path: repo }]),
    JSON.stringify(refreshed.json?.settings?.repositories));

  // --- request validation ----------------------------------------------------
  checkError("runs: an empty body is 400 invalid-request", "POST /api/pr-reviews/runs", await post("/api/pr-reviews/runs", {}), "invalid-request");
  checkError("runs: malformed JSON is 400 invalid-request (the mapper's text, in the envelope)", "POST /api/pr-reviews/runs",
    await post("/api/pr-reviews/runs", undefined, { raw: "{nope" }), "invalid-request", { error: "The request body is not valid JSON." });
  checkError("runs: a body over 32 KiB is 400 invalid-request", "POST /api/pr-reviews/runs",
    await post("/api/pr-reviews/runs", { repository: REPO, number: 12760, clientRequestId: rid(), pad: "x".repeat(40 * 1024) }), "invalid-request",
    { error: "The request is too large." });
  checkError("runs: an untracked PR is 404 not-tracked", "POST /api/pr-reviews/runs",
    await post("/api/pr-reviews/runs", { repository: REPO, number: 12770, clientRequestId: rid() }), "not-tracked");
  checkError("runs/:id: an unknown run is 404 not-found", "GET /api/pr-reviews/runs/:id", await get("/api/pr-reviews/runs/review_nope"), "not-found");
  for (const action of ["send", "restart", "resume", "restore", "close", "ack"]) {
    const body = action === "send" ? { kind: "approve", clientRequestId: rid() } : { clientRequestId: rid() };
    checkError(`runs/:id/${action}: an unknown run is 404 not-found`, `POST /api/pr-reviews/runs/:id/${action}`,
      await post(`/api/pr-reviews/runs/review_00000000-0000-4000-8000-000000000000/${action}`, body), "not-found");
  }
  let response = await patch("/api/pr-reviews/settings", { colour: "blue" });
  checkError("settings: an unknown key is 400 invalid-settings", "PATCH /api/pr-reviews/settings", response, "invalid-settings");
  check("settings: invalid-settings names the field", response.json?.field === "colour");
  response = await patch("/api/pr-reviews/settings", { effort: "turbo" });
  checkError("settings: an unsupported effort is 400 invalid-settings", "PATCH /api/pr-reviews/settings", response, "invalid-settings");
  check("settings: …with field effort", response.json?.field === "effort");
  checkError("settings: a non-object body is 400 invalid-request", "PATCH /api/pr-reviews/settings", await patch("/api/pr-reviews/settings", [1, 2]), "invalid-request");
  checkSnapshot("settings: a valid patch answers the snapshot", await patch("/api/pr-reviews/settings", { verdictPhrases: { postFindings: "post the findings as a review" } }),
    (s) => s.preferences.verdictPhrases.postFindings === "post the findings as a review");
  checkError("ignore: a malformed key is 400 invalid-request", "POST /api/pr-reviews/ignore", await post("/api/pr-reviews/ignore", { key: "nope", ignored: true, clientRequestId: rid() }), "invalid-request");
  checkError("ignore: an untracked PR is 404 not-tracked", "POST /api/pr-reviews/ignore", await post("/api/pr-reviews/ignore", { key: `${REPO}#12770`, ignored: true, clientRequestId: rid() }), "not-tracked");
  checkError("ignore: a waiting-on-author draft is 409 not-ignorable", "POST /api/pr-reviews/ignore", await post("/api/pr-reviews/ignore", { key: `${REPO}#12798`, ignored: true, clientRequestId: rid() }), "not-ignorable");
  checkSnapshot("ignore: a NEW card is ignored", await post("/api/pr-reviews/ignore", { key: `${REPO}#12799`, ignored: true, clientRequestId: rid() }),
    (s) => !s.cards.some((card) => card.key === `${REPO}#12799`));
  checkSnapshot("ignore: ignored:false brings it back", await post("/api/pr-reviews/ignore", { key: `${REPO}#12799`, ignored: false, clientRequestId: rid() }),
    (s) => s.cards.some((card) => card.key === `${REPO}#12799` && card.actions.includes("ignore")));
  checkError("skip: a malformed key is 400 invalid-request", "POST /api/pr-reviews/skip", await post("/api/pr-reviews/skip", { key: "nope", clientRequestId: rid() }), "invalid-request");
  checkError("skip: an untracked PR is 404 not-tracked", "POST /api/pr-reviews/skip", await post("/api/pr-reviews/skip", { key: `${REPO}#12770`, clientRequestId: rid() }), "not-tracked");
  checkError("skip: a needYou card is 409 not-skippable", "POST /api/pr-reviews/skip", await post("/api/pr-reviews/skip", { key: `${REPO}#12794`, clientRequestId: rid() }), "not-skippable");
  checkSnapshot("skip: a waiting-on-author draft is skipped", await post("/api/pr-reviews/skip", { key: `${REPO}#12798`, clientRequestId: rid() }),
    (s) => !s.cards.some((card) => card.key === `${REPO}#12798`));

  // --- cleanup ----------------------------------------------------------------
  response = await get("/api/pr-reviews/cleanup-checkouts");
  check("cleanup GET: a contract cleanup list", response.status === 200 && !shapeProblem(() => assertCleanupListShape(response.json)),
    `${response.status} ${shapeProblem(() => assertCleanupListShape(response.json))}`);
  checkError("cleanup POST: without confirm is 400 invalid-request", "POST /api/pr-reviews/cleanup-checkouts",
    await post("/api/pr-reviews/cleanup-checkouts", { clientRequestId: rid() }), "invalid-request");
  response = await post("/api/pr-reviews/cleanup-checkouts", { confirm: true, clientRequestId: rid() });
  check("cleanup POST: a contract cleanup result", response.status === 200 && !shapeProblem(() => assertCleanupResultShape(response.json)),
    `${response.status} ${shapeProblem(() => assertCleanupResultShape(response.json))}`);

  // --- launch -----------------------------------------------------------------
  const startBody = { repository: REPO, number: 12760, clientRequestId: "tr-run-1" };
  response = await post("/api/pr-reviews/runs", startBody);
  const run = checkRun("runs: 202 {run, reused:false}", response, 202, (body) => body.reused === false && Object.keys(body).sort().join() === "reused,run");
  const runId = run?.id;
  const firstTerminal = run?.terminalId;
  checkRun("runs: the same clientRequestId replays 202", await post("/api/pr-reviews/runs", startBody), 202, (body) => body.run.id === runId && body.reused === false);
  checkRun("runs: a live session is reused (200 reused:true)", await post("/api/pr-reviews/runs", { ...startBody, clientRequestId: rid() }), 200,
    (body) => body.run.id === runId && body.reused === true && body.run.terminalId === firstTerminal);
  checkRun("runs/:id: answers {run}", await get(`/api/pr-reviews/runs/${runId}`), 200, (body) => Object.keys(body).join() === "run" && body.run.id === runId);
  const started = await until(() => codexEntries().find((entry) => entry.start), 20_000);
  check("launch: Codex starts in the mapped repository folder", Boolean(started) && fs.realpathSync(started.start.cwd) === repo, started ? started.start.cwd : "codex never launched");
  check("launch: no launch descriptor lands in the repository", fs.readdirSync(repo).every((name) => !/\.json(\.claimed)?$/.test(name)));
  checkError("send: a launching run is 409 not-started", "POST /api/pr-reviews/runs/:id/send",
    await post(`/api/pr-reviews/runs/${runId}/send`, { kind: "approve", clientRequestId: rid() }), "not-started");
  checkError("send: an unknown kind is 400 invalid-request", "POST /api/pr-reviews/runs/:id/send",
    await post(`/api/pr-reviews/runs/${runId}/send`, { kind: "merge", clientRequestId: rid() }), "invalid-request");
  checkError("ack: nothing to acknowledge is 409 not-ackable", "POST /api/pr-reviews/runs/:id/ack",
    await post(`/api/pr-reviews/runs/${runId}/ack`, { clientRequestId: rid() }), "not-ackable");
  checkError("resume: a running Codex is 409 not-resumable", "POST /api/pr-reviews/runs/:id/resume",
    await post(`/api/pr-reviews/runs/${runId}/resume`, { clientRequestId: rid() }), "not-resumable");
  checkError("restore: a live session is 409 not-restorable", "POST /api/pr-reviews/runs/:id/restore",
    await post(`/api/pr-reviews/runs/${runId}/restore`, { clientRequestId: rid() }), "not-restorable");
  const plain = await fetch(`http://127.0.0.1:${h.port}/api/pr-reviews/runs/${runId}/restore`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: `clientRequestId=${rid()}`,
  });
  checkError("restore: a non-JSON body is 415 unsupported-media-type (jsonOnly, its own code and text)", "POST /api/pr-reviews/runs/:id/restore",
    { status: plain.status, json: await plain.json().catch(() => null), cacheControl: plain.headers.get("cache-control") }, "unsupported-media-type",
    { error: "Send the request as JSON." });
  // 3.15: the click routes are the plugin router's postJson (the host's 415
  // json-required before the token is minted), so a form post launches nothing.
  const terminalsBefore = (await get("/api/terminals")).json?.terminals?.length;
  const formStart = await fetch(`http://127.0.0.1:${h.port}/api/pr-reviews/runs`, {
    method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ repository: REPO, number: 12760, clientRequestId: rid() }),
  });
  const formBody = await formStart.json().catch(() => null);
  const terminalsAfter = (await get("/api/terminals")).json?.terminals?.length;
  checkError("runs: a text/plain POST is the host's 415 json-required", "POST /api/pr-reviews/runs",
    { status: formStart.status, json: formBody }, "json-required");
  check("runs: …and starts nothing", Number.isInteger(terminalsBefore) && terminalsAfter === terminalsBefore,
    JSON.stringify({ terminalsBefore, terminalsAfter }));

  // --- a real send through the fake Codex ---------------------------------------
  await activity(firstTerminal, "running");
  await sleep(300);
  await activity(firstTerminal, "finished");
  // Ready once the activity machine ended the turn AND a ps sample shows Codex
  // in the foreground (a sample from before the launch blocks with "exited").
  let lastSeen = null;
  const ready = await until(async () => {
    lastSeen = (await get(`/api/pr-reviews/runs/${runId}`)).json?.run;
    return lastSeen?.state === "ready" && lastSeen.canSend ? lastSeen : null;
  }, 15_000);
  check("activity: a confirmed, finished turn is ready to send", ready?.canSend === true,
    `${lastSeen?.state} ${lastSeen?.sendBlockedReason}`);
  const before = codexInputHex().length;
  const phrase = "approve without comment";
  const sendBody = { kind: "approve", clientRequestId: "tr-send-1" };
  response = await post(`/api/pr-reviews/runs/${runId}/send`, sendBody);
  checkRun("send: 202 {run} with the verdict posting", response, 202,
    (body) => Object.keys(body).join() === "run" && body.run.verdict?.kind === "approve" && body.run.verdict.readback.status === "posting");
  const inputs = await until(() => {
    const chunks = codexInputHex().slice(before);
    return chunks.join("").includes("0d") ? chunks : null;
  }, 5_000);
  const joined = (inputs || []).join("");
  const pasted = hex(`\x1b[200~${phrase}\x1b[201~`);
  check("send: Codex received the bracketed phrase, then Enter separately",
    joined === `${pasted}0d` && (inputs || []).at(-1) === "0d", JSON.stringify(inputs));
  checkRun("send: the same clientRequestId replays 202", await post(`/api/pr-reviews/runs/${runId}/send`, sendBody), 202, (body) => body.run.id === runId);
  checkError("send: a second verdict while the first is confirming is 409 send-in-progress", "POST /api/pr-reviews/runs/:id/send",
    await post(`/api/pr-reviews/runs/${runId}/send`, { kind: "postFindings", clientRequestId: rid() }), "send-in-progress");
  checkError("restart: while a send is confirming is 409 send-in-progress", "POST /api/pr-reviews/runs/:id/restart",
    await post(`/api/pr-reviews/runs/${runId}/restart`, { clientRequestId: rid() }), "send-in-progress");
  await sleep(300);
  check("send: a replay writes nothing more", codexInputHex().slice(before).join("") === joined);
  // The fake Codex's busy footer ("esc to interrupt") is the turn's evidence.
  const settled = await until(async () => {
    const current = (await get(`/api/pr-reviews/runs/${runId}`)).json?.run;
    return current && !current.sendPending ? current : null;
  }, 12_000);
  check("send: Codex's busy footer confirms the turn (no warning)", settled?.sendWarning === null && settled?.state === "posting",
    JSON.stringify(settled)?.slice(0, 300));
  checkError("send: a second verdict while the first posts is 409 posting", "POST /api/pr-reviews/runs/:id/send",
    await post(`/api/pr-reviews/runs/${runId}/send`, { kind: "postFindings", clientRequestId: rid() }), "posting");

  // --- restart, close -------------------------------------------------------------
  response = await post(`/api/pr-reviews/runs/${runId}/restart`, { clientRequestId: "tr-restart-1" });
  const restarted = checkRun("restart: 202 {run} same id, new terminal", response, 202,
    (body) => body.run.id === runId && body.run.terminalId && body.run.terminalId !== firstTerminal);
  const secondTerminal = restarted?.terminalId;
  check("restart: the previous session is closed", Boolean(await until(async () => !(await terminalIds()).includes(firstTerminal), 10_000)));
  check("restart: the new session is listed", (await terminalIds()).includes(secondTerminal));
  response = await post(`/api/pr-reviews/runs/${runId}/close`, { clientRequestId: "tr-close-1" });
  checkRun("close: 200 {run} closed", response, 200, (body) => body.run.state === "closed" && body.run.live === false);
  check("close: the session's pty is gone", Boolean(await until(async () => !(await terminalIds()).includes(secondTerminal), 10_000)));
  checkRun("close: a replay answers 200", await post(`/api/pr-reviews/runs/${runId}/close`, { clientRequestId: "tr-close-1" }), 200, (body) => body.run.state === "closed");

  // --- a signed-out gh ---------------------------------------------------------
  installScenario("auth-expired", fixtureDir);
  await sleep(3_200); // past the refresh floor
  response = await post("/api/pr-reviews/refresh", undefined);
  checkSnapshot("auth: a signed-out gh keeps identity and cards, connected false, stale", response,
    (s) => !s.connected && s.identity?.login === "wren-acme" && s.error?.code === "github_auth_required" && s.stale && s.cards.length > 0);
  checkError("auth: launching with a signed-out gh is 409 not-connected", "POST /api/pr-reviews/runs",
    await post("/api/pr-reviews/runs", { repository: REPO, number: 12794, clientRequestId: rid() }), "not-connected");
  checkError("auth: restarting with a signed-out gh is 409 not-connected", "POST /api/pr-reviews/runs/:id/restart",
    await post(`/api/pr-reviews/runs/${runId}/restart`, { clientRequestId: rid() }), "not-connected");

  // --- GitHub stays read-only ---------------------------------------------------
  const calls = ghEntries();
  const nonGet = calls.filter((entry) => entry.refused || entry.argv?.[0] !== "api" || !entry.argv.some((arg, i) => (arg === "--method" || arg === "-X") && entry.argv[i + 1] === "GET"));
  check("gh: every call was a GET api read (nothing refused)", calls.length > 0 && nonGet.length === 0, JSON.stringify(nonGet.slice(0, 3)));

  const missed = Object.keys(ROUTES).filter((key) => !exercised.has(key));
  check("routes: every contract route was exercised", missed.length === 0, missed.join(", "));

  // --- the login suffix the Reviews FE strips (/api/config) ---------------------------
  // The second server sets one; probe-lib pins the first's to "" (the default).
  check("config: no GitHub login suffix by default", (await get("/api/config")).json?.githubLoginSuffix === "");

  // --- a disabled server --------------------------------------------------------
  off = await bootNotifServer({ ...baseEnv, REPORT_VIEWER_PR_REVIEWS: "0", SCRIPTORIUM_GITHUB_LOGIN_SUFFIX: "-acme" });
  const offConfig = await http(off, "GET", "/api/config");
  check("config: SCRIPTORIUM_GITHUB_LOGIN_SUFFIX is served as githubLoginSuffix", offConfig.json?.githubLoginSuffix === "-acme",
    JSON.stringify(offConfig.json?.githubLoginSuffix));
  // 3.15: off, the pr-reviews plugin serves nothing; the host's stub answers
  // every route (the FE reads /api/config's plugins instead, reviews-api.js).
  const stubbed = (result) => result.status === 503 && result.json?.ok === false &&
    result.json?.error?.code === "plugin_disabled" && result.json.error.plugin === "pr-reviews";
  const offGet = await http(off, "GET", "/api/pr-reviews");
  check("disabled: GET is the host's 503 plugin_disabled stub", stubbed(offGet), JSON.stringify(offGet.json));
  const offPlugin = (offConfig.json?.plugins || []).find((plugin) => plugin?.id === "pr-reviews");
  check("disabled: /api/config lists the pr-reviews plugin off", offPlugin?.state === "off", JSON.stringify(offPlugin));
  for (const [method, route, contractRoute, body] of [
    ["POST", "/api/pr-reviews/refresh", "POST /api/pr-reviews/refresh", undefined],
    ["PATCH", "/api/pr-reviews/settings", "PATCH /api/pr-reviews/settings", { prompt: "x {PR URL}" }],
    ["POST", "/api/pr-reviews/runs", "POST /api/pr-reviews/runs", { repository: REPO, number: 12794, clientRequestId: rid() }],
    ["POST", "/api/pr-reviews/ignore", "POST /api/pr-reviews/ignore", { key: `${REPO}#12799`, ignored: true, clientRequestId: rid() }],
    ["GET", "/api/pr-reviews/cleanup-checkouts", "GET /api/pr-reviews/cleanup-checkouts", undefined],
  ]) {
    const result = await http(off, method, route, body);
    check(`disabled: ${contractRoute} is the host's 503 plugin_disabled stub`, stubbed(result), JSON.stringify(result.json));
  }
} catch (error) {
  check("transport probe completed without throwing", false, error?.stack || String(error));
} finally {
  for (const server of [h, off]) {
    try { await server?.shutdown(); } catch { /* best effort */ }
  }
  // Backstop for anything spawned from this probe's own tmp root (fake codex, shims).
  spawnSync("pkill", ["-f", root], { stdio: "ignore" });
  fs.rmSync(root, { recursive: true, force: true });
}
finish("probe-pr-review-transport");
