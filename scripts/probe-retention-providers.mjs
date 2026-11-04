// probe-retention-providers.mjs — the storage providers phase 5 increment 5.15
// adds to src/server/core/retention.js, and DELETE /api/requests/:id
// (docs/agents/workspaces.md, pr-reviews.md, state-files.md, plugins.md;
// docs/operations.md "Storage and retention"). Integration tier: in-process
// requests consoles (setupRequests over HTTP, a temp git repo, a fake claude
// and a pre-merge-commit hook that holds a merge) and one isolated server
// (bootProbeServer with the requests and pr-reviews plugins on), restarted per
// case on the same state dir.
//
//   (a) rotation at the cap (in-process, cap 4 KiB): a run's log moves to
//       <run>.log.1 (each file within the cap), a later rotation replaces the
//       .1, a peek connected before it keeps receiving every line in order,
//       and a peek connected after the run replays .1 + .log: a suffix of the
//       whole log within 2x the cap. The cap off (0): one growing log, no .1.
//       4.12: the run's write stream is closed once the run ended (the
//       writer's stats: none open, closing or ending) before the files are read.
//   (b) DELETE over HTTP (in-process): 409 request-busy for each non-terminal
//       status (reason status), for a run in progress marked complete (reason
//       run-active), for a merge running and one waiting in the merge queue
//       (reason merge-queue); 200 for each terminal status (the record and
//       every run's .log and .log.1 gone, a change published, others
//       untouched, a run id that is a path never followed); 404 JSON
//       request-not-found (unknown, a traversal id); 415 json-required (no
//       body, a body-less JSON content type). A /retry, /message or
//       /complete that read the record before a DELETE (its read held past
//       the delete) answers 404: the record stays gone and no run starts.
//   (c) the requests.runLogs provider in-process: a terminal request's logs
//       older than runLogDays listed (reason idle), a young request, a young
//       log, a non-terminal one and an orphan log not; apply re-checks (a
//       status changed, a log touched, a file replaced since the scan: kept);
//       runLogDays 0 lists nothing.
//   (d) the pr-reviews.launchReceipts provider in-process: stale claimed and
//       expired receipts listed (reason expired), a pending descriptor before
//       its expiry, a young receipt and protected terminals' not; apply
//       re-checks (protected since, touched, replaced: kept).
//   (e) the state providers in-process: quarantined copies over 30 days
//       (newest per file kept), backups beyond keepBackups (5, settings 1);
//       apply re-checks (the newest removed since: kept; a kept backup gone
//       since: kept); symlinks, claude-logins/ and transcripts/ never touched.
//   (f) a real server: the four providers registered (an apply naming them is
//       200, not unknown-provider), the WAKE task history category; the
//       run-log limits register() hands setupRequests (the REQUESTS_TEST
//       seam) and /api/diagnostics' budgets for them: 8 MiB and 30 days on
//       the default preset, an env line's value, 0 and 0 on the legacy one;
//       report mode lists every fixture's candidates and deletes nothing; the
//       owner's legacy preset with the keys unset lists no run log and
//       deletes nothing; enforce (env) deletes exactly the candidates; DELETE
//       over the real wall (415, 404 JSON vs an unrouted path's non-JSON 404,
//       a cross-origin 403, 409, 200 with the change on the SSE stream).
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import express from "express";
import {
  PROBE_DEFAULT_SETTINGS,
  bootProbeServer,
  check,
  finish,
  freePort,
  reapOnExit,
  requireNeeds,
  sleep,
  tmpDir,
  waitFor,
} from "./probe-lib.mjs";
import { STORAGE_CATEGORIES } from "../src/server/core/retention.js";
import { createStateRetentionProviders } from "../src/server/core/state-retention.js";
import { STATE_FILES, listBackups } from "../state-files.js";
import { setupRequests } from "../plugins/requests/server/requests.js";
import { createPrReviewCheckout, LAUNCH_FILE_RETENTION_MS } from "../plugins/pr-reviews/server/pr-review-checkout.js";

requireNeeds(["git"]);

const DAY = 86_400_000;
const CAP = 4096;
const tmp = tmpDir("retprov", { reap: true });
const repo = path.join(tmp, "repo");
const gates = path.join(tmp, "gates");
fsSync.mkdirSync(repo, { recursive: true });
fsSync.mkdirSync(gates, { recursive: true });

const exists = (file) => fsSync.existsSync(file);
const age = (file, ms) => {
  const at = new Date(Date.now() - ms);
  fsSync.utimesSync(file, at, at);
};
const gate = (name) => path.join(gates, name);
const ctxStub = { now: Date.now, shouldStop: () => false, between: async () => {} };
function git(args, cwd = repo) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// --- the repo, the fake claude and the merge hold ---------------------------------------------
git(["init", "-b", "main"]);
git(["config", "user.email", "probe@example.test"]);
git(["config", "user.name", "Probe"]);
// A global core.hooksPath would hide the repo's own hooks.
git(["config", "core.hooksPath", path.join(repo, ".git", "hooks")]);
fsSync.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
fsSync.writeFileSync(
  path.join(repo, "server.js"),
  [
    'const http = require("node:http");',
    "const port = Number(process.env.PORT || 0);",
    "const body = JSON.stringify({ plugins: [{ id: 'requests', state: 'on' }] });",
    "http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); }).listen(port, '127.0.0.1');",
    "",
  ].join("\n"),
);
git(["add", "tracked.txt", "server.js"]);
git(["commit", "-m", "base"]);
fsSync.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
fsSync.writeFileSync(
  path.join(repo, ".git", "hooks", "pre-merge-commit"),
  [
    "#!/bin/sh",
    `if [ -e '${gate("merge.hold")}' ]; then`,
    `  touch '${gate("merge.ready")}'`,
    `  while [ ! -e '${gate("merge.release")}' ]; do sleep 0.05; done`,
    "fi",
    "exit 0",
    "",
  ].join("\n"),
  { mode: 0o755 },
);
// The agent: PROBE-MODE rotate (40 lines, gate mid, 50 more), hold (gate
// agent) or plain; then a commit of its own file and a completed contract.
const claudeBin = path.join(tmp, "fake-claude");
fsSync.writeFileSync(
  claudeBin,
  [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const { execFileSync } = require("node:child_process");',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const mode = (/PROBE-MODE:(\\w+)/.exec(prompt) || [])[1] || "plain";',
    'const tag = (/PROBE-TAG:(\\w+)/.exec(prompt) || [])[1] || "x";',
    `const GATES = ${JSON.stringify(gates)};`,
    "const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
    'const hold = (name) => { fs.writeFileSync(`${GATES}/${tag}.${name}.ready`, ""); while (!fs.existsSync(`${GATES}/${tag}.${name}.release`)) nap(); };',
    'const say = (text) => fs.writeSync(1, JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }) + "\\n");',
    'const line = (i) => `${tag} L${String(i).padStart(3, "0")} ${"x".repeat(150)}`;',
    'if (mode === "rotate") { for (let i = 0; i < 40; i++) say(line(i)); hold("mid"); for (let i = 40; i < 90; i++) say(line(i)); }',
    'if (mode === "hold") hold("agent");',
    'fs.writeFileSync(`feature-${tag}.txt`, `${tag}\\n`);',
    'execFileSync("git", ["add", `feature-${tag}.txt`], { stdio: "ignore" });',
    'execFileSync("git", ["commit", "-m", `feature ${tag}`], { stdio: "ignore" });',
    'const contract = JSON.stringify({ status: "completed", summary: `probe ${tag}`, filesTouched: [`feature-${tag}.txt`] });',
    'fs.writeSync(1, JSON.stringify({ type: "result", subtype: "success", result: contract, is_error: false }) + "\\n");',
    "",
  ].join("\n"),
  { mode: 0o755 },
);

// One held read, for (b)'s delete race: fs.promises.readFile (the in-process
// consoles' loadRequest), patched in this process, hands back a file whose
// name ends with `suffix` only after release(). Its bytes are read first, so
// the handler resumes with the record as it was before the DELETE that runs
// in the gap.
let heldRead = null;
const realReadFile = fsPromises.readFile;
fsPromises.readFile = async function readFileHeld(file, ...rest) {
  const data = await realReadFile.call(this, file, ...rest);
  const hold = heldRead;
  if (hold && typeof file === "string" && file.endsWith(hold.suffix)) {
    heldRead = null;
    hold.reach();
    await hold.released;
  }
  return data;
};
function holdNextRead(suffix) {
  let reach;
  let release;
  const reached = new Promise((resolve) => {
    reach = resolve;
  });
  const released = new Promise((resolve) => {
    release = resolve;
  });
  heldRead = { suffix, reach, released };
  return { reached, release };
}

// One in-process console served over HTTP.
const servers = [];
async function consoleOn({ name, runLogMaxBytes, runLogDays }) {
  const stateDir = path.join(tmp, `state-${name}`);
  const published = [];
  const app = express();
  app.use(express.json());
  const api = setupRequests({
    app,
    rootDir: repo,
    stateDir,
    worktreesRoot: path.join(tmp, `worktrees-${name}`),
    claudeBin,
    isPrimary: false,
    livePort: 1,
    reapIntervalMs: 0,
    runLogMaxBytes,
    runLogDays,
    events: { publish: (topic, payload) => published.push({ topic, payload }) },
    log: { warn: () => {}, info: () => {}, log: () => {}, error: () => {} },
  });
  const port = await freePort();
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(port, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  servers.push(server);
  const base = `http://127.0.0.1:${port}`;
  return {
    api,
    published,
    stateDir,
    requestsDir: path.join(stateDir, "requests"),
    runsDir: path.join(stateDir, "request-runs"),
    base,
    async create(body) {
      const res = await fetch(`${base}/api/requests`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: body, body }) });
      return (await res.json()).request;
    },
    async get(id) {
      const res = await fetch(`${base}/api/requests/${id}`);
      return res.ok ? (await res.json()).request : null;
    },
    async complete(id) {
      await fetch(`${base}/api/requests/${id}/complete`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    },
    del(id, init = { headers: { "content-type": "application/json" }, body: "{}" }) {
      return fetch(`${base}/api/requests/${id}`, { method: "DELETE", ...init }).then(async (res) => ({
        status: res.status, type: res.headers.get("content-type") || "", body: await res.json().catch(() => null),
      }));
    },
  };
}

// A fake peek socket: collects the data frames handleStreamConnection sends.
function fakePeek() {
  const peek = {
    data: "",
    closed: false,
    readyState: 1,
    OPEN: 1,
    send(message) {
      const frame = JSON.parse(message);
      if (frame.type === "data") peek.data += frame.data;
    },
    close() {
      peek.closed = true;
    },
    on() {},
  };
  return peek;
}

const record = (id, over = {}) => ({
  id, title: id, kind: "feature", status: "merged", createdAt: new Date(Date.now() - 60 * DAY).toISOString(),
  updatedAt: new Date().toISOString(), needsRestart: false, thread: [], runs: [], mergedCommits: [], ...over,
});
function plant(dir, req) {
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(path.join(dir, `${req.id}.json`), JSON.stringify(req));
}
function plantLog(dir, name, ageMs = 0, text = `${name} bytes\n`) {
  fsSync.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fsSync.writeFileSync(file, text);
  if (ageMs) age(file, ageMs);
  return file;
}
const run = (runId) => ({ runId, status: "merged" });
// A new file (a new inode) renamed over `file`, aged like the one it replaces.
function replaceFile(file, ageMs, text = "replaced\n") {
  fsSync.writeFileSync(`${file}.new`, text);
  age(`${file}.new`, ageMs);
  fsSync.renameSync(`${file}.new`, file);
}
const lines = (text, tag) => [...text.matchAll(new RegExp(`${tag} L(\\d{3})`, "g"))].map((m) => Number(m[1]));
const shipped = (req) => req && (req.status === "merged" || req.status === "followed-up");

let h = null;
try {
  // --- (a) rotation ---------------------------------------------------------------------------
  const P = await consoleOn({ name: "p", runLogMaxBytes: CAP, runLogDays: 30 });
  const r1 = await P.create("rotate PROBE-MODE:rotate PROBE-TAG:ra");
  await waitFor(() => exists(gate("ra.mid.ready")), { timeoutMs: 30_000, label: "ra mid" });
  const r1Run = (await P.get(r1.id)).runs.at(-1).runId;
  const log = path.join(P.runsDir, `${r1Run}.log`);
  const log1 = `${log}.1`;
  const both = () => (exists(log1) ? fsSync.readFileSync(log1, "utf8") : "") + (exists(log) ? fsSync.readFileSync(log, "utf8") : "");
  // The agent holds after its 40th line: wait until the server wrote it.
  await waitFor(() => both().includes("ra L039"), { timeoutMs: 10_000, label: "ra L039 logged" });
  const midOne = fsSync.readFileSync(log1, "utf8");
  check("(a) rotation: at the cap the log moved to <run>.log.1 and a fresh <run>.log continues, each within the cap",
    exists(log1) && exists(log) && fsSync.statSync(log1).size <= CAP && fsSync.statSync(log).size <= CAP && fsSync.statSync(log).size > 0,
    JSON.stringify({ one: exists(log1) && fsSync.statSync(log1).size, cur: exists(log) && fsSync.statSync(log).size }));
  const peekA = fakePeek();
  P.api.handleStreamConnection(peekA, r1.id);
  const midJoined = midOne + fsSync.readFileSync(log, "utf8");
  check("(a) a peek's replay is .1 then .log, one stream (every line so far, in order)",
    peekA.data === midJoined && lines(peekA.data, "ra").join() === [...Array(40).keys()].join(), JSON.stringify(lines(peekA.data, "ra")));
  fsSync.writeFileSync(gate("ra.mid.release"), "");
  const r1Done = await waitFor(async () => {
    const req = await P.get(r1.id);
    return shipped(req) || req?.status === "failed" ? req : null;
  }, { timeoutMs: 60_000, label: "ra shipped" });
  check("(a) the rotating run still ships", shipped(r1Done), r1Done?.status);
  const streamsClosed = await waitFor(() => {
    const stats = P.api.runLogStats;
    return stats.open === 0 && stats.closing === 0 && stats.ending === 0;
  }, { timeoutMs: 5_000, label: "ra run log closed" }).catch(() => false);
  check("(a) the run's log stream closed when the run ended (4.12: none open, closing or ending)", streamsClosed, JSON.stringify(P.api.runLogStats));
  const endOne = fsSync.readFileSync(log1, "utf8");
  check("(a) a later rotation replaces the older .1 (never a .2), both files within the cap",
    endOne !== midOne && !exists(`${log}.2`) && fsSync.statSync(log1).size <= CAP && fsSync.statSync(log).size <= CAP && !lines(endOne, "ra").includes(0),
    JSON.stringify({ first: lines(endOne, "ra")[0] }));
  check("(a) the peek connected before it got every line live, in order, once (rotation never breaks a live reader)",
    lines(peekA.data, "ra").join() === [...Array(90).keys()].join() && /merged \(1 commit/.test(peekA.data), JSON.stringify(lines(peekA.data, "ra").slice(-5)));
  const peekB = fakePeek();
  P.api.handleStreamConnection(peekB, r1.id);
  // Its replay, less the "(run finished)" note a finished run's peek ends with.
  const replayB = peekB.data.replace(/\r\n\x1b\[2m\(run finished\)\x1b\[0m\r\n$/, "");
  check("(a) a peek after the run replays .1 + .log: a suffix of the whole log, within 2x the cap",
    replayB.length > CAP && replayB !== peekB.data && Buffer.byteLength(replayB) <= 2 * CAP && peekA.data.endsWith(replayB) && peekB.closed,
    JSON.stringify({ replay: Buffer.byteLength(replayB), whole: Buffer.byteLength(peekA.data) }));

  // --- (b) DELETE: busy runs and the merge queue ---------------------------------------------
  // Both agents start (and pass the clean-main check) before any merge holds
  // the root checkout.
  const r2 = await P.create("hold PROBE-MODE:hold PROBE-TAG:rb");
  const r3 = await P.create("queued PROBE-MODE:hold PROBE-TAG:rc");
  await waitFor(() => exists(gate("rb.agent.ready")) && exists(gate("rc.agent.ready")), { timeoutMs: 30_000, label: "rb rc agents" });
  const busyImpl = await P.del(r2.id);
  check("(b) DELETE an implementing request: 409 request-busy, reason status",
    busyImpl.status === 409 && busyImpl.body?.code === "request-busy" && busyImpl.body.reason === "status" && busyImpl.body.status === "implementing",
    JSON.stringify(busyImpl));
  await P.complete(r2.id);
  const busyRun = await P.del(r2.id);
  check("(b) its run in progress, marked complete: 409 reason run-active, the record kept",
    busyRun.status === 409 && busyRun.body?.reason === "run-active" && busyRun.body.status === "complete" &&
      exists(path.join(P.requestsDir, `${r2.id}.json`)), JSON.stringify(busyRun));
  fsSync.writeFileSync(gate("merge.hold"), "");
  fsSync.writeFileSync(gate("rb.agent.release"), "");
  await waitFor(() => exists(gate("merge.ready")), { timeoutMs: 30_000, label: "rb merge held" });
  fsSync.writeFileSync(gate("rc.agent.release"), "");
  // rc's "merge queued" line is written in the step that joins the queue.
  const queuedLine = async (id) => {
    const req = await P.get(id);
    const runId = req?.runs?.at(-1)?.runId;
    return req?.status === "merging" && runId && fsSync.readFileSync(path.join(P.runsDir, `${runId}.log`), "utf8").includes("merge queued");
  };
  await waitFor(() => queuedLine(r3.id), { timeoutMs: 30_000, label: "rc in the merge queue" });
  await P.complete(r2.id);
  await P.complete(r3.id);
  const busyMerge = await P.del(r2.id);
  const busyQueued = await P.del(r3.id);
  check("(b) a merge running (marked complete): 409 reason merge-queue", busyMerge.status === 409 && busyMerge.body?.reason === "merge-queue" &&
    busyMerge.body.status === "complete", JSON.stringify(busyMerge));
  check("(b) a merge waiting in the queue behind it (marked complete): 409 reason merge-queue",
    busyQueued.status === 409 && busyQueued.body?.reason === "merge-queue" && exists(path.join(P.requestsDir, `${r3.id}.json`)), JSON.stringify(busyQueued));
  fsSync.rmSync(gate("merge.hold"));
  fsSync.writeFileSync(gate("merge.release"), "");
  await waitFor(async () => shipped(await P.get(r2.id)) && shipped(await P.get(r3.id)), { timeoutMs: 60_000, label: "rb rc shipped" });
  const r3Runs = (await P.get(r3.id)).runs.map((r) => r.runId);
  const r3Gone = await P.del(r3.id);
  check("(b) once merged: 200, its record and run log gone, the other requests' kept",
    r3Gone.status === 200 && r3Gone.body?.ok === true && r3Gone.body.id === r3.id && r3Gone.body.removedLogs === 1 &&
      !exists(path.join(P.requestsDir, `${r3.id}.json`)) && r3Runs.every((id) => !exists(path.join(P.runsDir, `${id}.log`))) &&
      exists(path.join(P.requestsDir, `${r2.id}.json`)) && exists(log) && exists(log1) && (await P.get(r3.id)) === null,
    JSON.stringify(r3Gone));
  check("(b) the delete is published as a change ({requestId})", P.published.some((p) => p.topic === "requests" && p.payload?.requestId === r3.id));

  // Planted records, one per status.
  const NON_TERMINAL = ["queued", "follow-up", "implementing", "clarifying", "merging", "needs-restart"];
  const TERMINAL = ["merged", "followed-up", "failed", "complete"];
  for (const [i, status] of NON_TERMINAL.entries()) plant(P.requestsDir, record(`req_probenon_${i}`, { status }));
  const outside = plantLog(tmp, "outside.log");
  for (const [i, status] of TERMINAL.entries()) {
    plant(P.requestsDir, record(`req_probeterm_${i}`, { status, runs: [run(`run_probeterm_${i}a`), run(`run_probeterm_${i}b`), { runId: "../../outside" }] }));
    for (const name of [`run_probeterm_${i}a.log`, `run_probeterm_${i}a.log.1`, `run_probeterm_${i}b.log`]) plantLog(P.runsDir, name);
  }
  plant(P.requestsDir, record("req_probekeep_0", { status: "merged", runs: [run("run_probekeep_0")] }));
  plantLog(P.runsDir, "run_probekeep_0.log");
  const nonTerminal = await Promise.all(NON_TERMINAL.map((_s, i) => P.del(`req_probenon_${i}`)));
  check("(b) DELETE each non-terminal status (queued, follow-up, implementing, clarifying, merging, needs-restart): 409 reason status, kept",
    nonTerminal.every((r, i) => r.status === 409 && r.body?.code === "request-busy" && r.body.reason === "status" && r.body.status === NON_TERMINAL[i]) &&
      NON_TERMINAL.every((_s, i) => exists(path.join(P.requestsDir, `req_probenon_${i}.json`))), JSON.stringify(nonTerminal.map((r) => r.body?.reason)));
  const terminal = [];
  for (const [i] of TERMINAL.entries()) terminal.push(await P.del(`req_probeterm_${i}`));
  check("(b) DELETE each terminal status (merged, followed-up, failed, complete): 200, record + every .log and .log.1 gone",
    terminal.every((r, i) => r.status === 200 && r.body?.removedLogs === 3 && !exists(path.join(P.requestsDir, `req_probeterm_${i}.json`)) &&
      ![`a.log`, `a.log.1`, `b.log`].some((tail) => exists(path.join(P.runsDir, `run_probeterm_${i}${tail}`)))),
    JSON.stringify(terminal.map((r) => [r.status, r.body?.removedLogs])));
  check("(b) …another request's record and log untouched, a run id that is a path never followed",
    exists(path.join(P.requestsDir, "req_probekeep_0.json")) && exists(path.join(P.runsDir, "run_probekeep_0.log")) && exists(outside));
  const unknown = await P.del("req_probe_nosuch");
  const traversal = await P.del("..%2F..%2Fstate-p%2Frequests%2Freq_probekeep_0");
  check("(b) 404 JSON {code: request-not-found} for an unknown id and a traversal id (nothing removed)",
    [unknown, traversal].every((r) => r.status === 404 && r.type.startsWith("application/json") && r.body?.code === "request-not-found") &&
      exists(path.join(P.requestsDir, "req_probekeep_0.json")), JSON.stringify([unknown, traversal]));
  const noJson = await P.del("req_probekeep_0", {});
  const bodyless = await P.del("req_probekeep_0", { headers: { "content-type": "application/json" } });
  check("(b) 415 json-required without a JSON body (none at all; a JSON content type with no body): send {}",
    [noJson, bodyless].every((r) => r.status === 415 && r.body?.code === "json-required") && exists(path.join(P.requestsDir, "req_probekeep_0.json")),
    JSON.stringify([noJson.status, bodyless.status]));

  // A route that read the record before a DELETE (its read held until the
  // delete answered) must not write it back nor start a run: /retry of a
  // failed request (a new run), /message on a merged one (a follow-up run),
  // /complete of a failed one (the record alone).
  {
    const R = await consoleOn({ name: "r", runLogMaxBytes: 0, runLogDays: 0 });
    const raced = {};
    for (const [route, status, body] of [["retry", "failed", {}], ["message", "merged", { text: "one more change" }], ["complete", "failed", {}]]) {
      const id = `req_proberace_${route}`;
      plant(R.requestsDir, record(id, { status, runs: [run(`run_proberace_${route}`)] }));
      plantLog(R.runsDir, `run_proberace_${route}.log`);
      const held = holdNextRead(`${id}.json`);
      const answer = fetch(`${R.base}/api/requests/${id}/${route}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }).then(async (res) => ({ status: res.status, body: await res.json().catch(() => null) }));
      const reached = await Promise.race([held.reached.then(() => true), sleep(10_000).then(() => false)]);
      const deleted = await R.del(id);
      held.release();
      const got = await answer;
      raced[route] = { reached, deleted: deleted.status, answer: got.status, back: exists(path.join(R.requestsDir, `${id}.json`)) };
    }
    heldRead = null;
    // A run, had one started, writes its log (and saves its record) within this.
    await sleep(1500);
    const runLogs = fsSync.readdirSync(R.runsDir);
    check("(b) /retry, /message and /complete that read the record before a DELETE: 404, the record stays gone, no run starts",
      Object.values(raced).every((r) => r.reached && r.deleted === 200 && r.answer === 404 && !r.back) &&
        Object.keys(raced).every((route) => !exists(path.join(R.requestsDir, `req_proberace_${route}.json`))) && runLogs.length === 0,
      JSON.stringify({ raced, runLogs }));
  }

  // --- (c) the requests.runLogs provider ------------------------------------------------------
  const OLD = 40 * DAY;
  const oldIso = new Date(Date.now() - OLD).toISOString();
  plant(P.requestsDir, record("req_probeold_m", { status: "merged", updatedAt: oldIso, runs: [run("run_probeold_m1"), run("run_probeold_m2")] }));
  plant(P.requestsDir, record("req_probeold_f", { status: "failed", updatedAt: oldIso, runs: [run("run_probeold_f1")] }));
  plant(P.requestsDir, record("req_probeold_u", { status: "followed-up", updatedAt: oldIso, runs: [run("run_probeold_u1")] }));
  plant(P.requestsDir, record("req_probeold_c", { status: "complete", updatedAt: oldIso, runs: [run("run_probeold_c1")] }));
  plant(P.requestsDir, record("req_probeyoung", { status: "merged", updatedAt: new Date(Date.now() - 5 * DAY).toISOString(), runs: [run("run_probeyoung")] }));
  plant(P.requestsDir, record("req_probefresh", { status: "merged", updatedAt: oldIso, runs: [run("run_probefresh")] }));
  plant(P.requestsDir, record("req_probeclar", { status: "clarifying", updatedAt: oldIso, runs: [run("run_probeclar")] }));
  for (const name of ["run_probeold_m1.log", "run_probeold_m1.log.1", "run_probeold_m2.log", "run_probeold_f1.log", "run_probeold_u1.log",
    "run_probeold_c1.log", "run_probeyoung.log", "run_probeclar.log", "run_probeorphan.log"]) plantLog(P.runsDir, name, OLD);
  plantLog(P.runsDir, "run_probefresh.log");
  const plan = await P.api.retentionProvider.scan(ctxStub);
  const want = ["run_probeold_c1.log", "run_probeold_f1.log", "run_probeold_m1.log", "run_probeold_m1.log.1", "run_probeold_m2.log", "run_probeold_u1.log"];
  const listed = plan.candidates.map((c) => c.path).sort();
  check("(c) runLogs: a terminal request's logs (.log and .log.1) older than runLogDays, delete/idle, paths under request-runs/",
    JSON.stringify(listed) === JSON.stringify(want.map((n) => `request-runs/${n}`)) &&
      plan.candidates.every((c) => c.action === "delete" && c.reason === "idle" && c.bytes > 0 && Number.isFinite(Date.parse(c.modifiedAt))),
    JSON.stringify(listed));
  // Since the scan: one request reopened, one log touched, one replaced.
  plant(P.requestsDir, record("req_probeold_u", { status: "follow-up", updatedAt: oldIso, runs: [run("run_probeold_u1")] }));
  fsSync.utimesSync(path.join(P.runsDir, "run_probeold_c1.log"), new Date(), new Date());
  replaceFile(path.join(P.runsDir, "run_probeold_f1.log"), OLD);
  const applied = await P.api.retentionProvider.apply(plan.candidates, ctxStub);
  const skippedBy = Object.fromEntries(applied.skipped.map((s) => [s.path.split("/").pop(), s.reason]));
  check("(c) apply re-checks each: reopened (status), touched (young), replaced (changed) kept; the rest deleted",
    applied.done.length === 3 && skippedBy["run_probeold_u1.log"] === "status" && skippedBy["run_probeold_c1.log"] === "young" &&
      skippedBy["run_probeold_f1.log"] === "changed" && !exists(path.join(P.runsDir, "run_probeold_m1.log")) &&
      !exists(path.join(P.runsDir, "run_probeold_m1.log.1")) && !exists(path.join(P.runsDir, "run_probeold_m2.log")) &&
      ["run_probeyoung.log", "run_probefresh.log", "run_probeclar.log", "run_probeorphan.log"].every((n) => exists(path.join(P.runsDir, n))) &&
      exists(path.join(P.requestsDir, "req_probeold_m.json")), JSON.stringify({ done: applied.done.length, skippedBy }));

  // The cap and the expiry off (0): no .1, nothing listed.
  const L = await consoleOn({ name: "l", runLogMaxBytes: 0, runLogDays: 0 });
  plant(L.requestsDir, record("req_probelegacy", { status: "merged", updatedAt: oldIso, runs: [run("run_probelegacy")] }));
  plantLog(L.runsDir, "run_probelegacy.log", OLD);
  const legacyPlan = await L.api.retentionProvider.scan(ctxStub);
  check("(c) runLogDays 0: nothing listed", legacyPlan.candidates.length === 0, JSON.stringify(legacyPlan));
  const r4 = await L.create("rotate off PROBE-MODE:rotate PROBE-TAG:rd");
  await waitFor(() => exists(gate("rd.mid.ready")), { timeoutMs: 30_000, label: "rd mid" });
  const r4Log = path.join(L.runsDir, `${(await L.get(r4.id)).runs.at(-1).runId}.log`);
  check("(a) the cap off (0): one log past 4 KiB, no .1", fsSync.statSync(r4Log).size > CAP && !exists(`${r4Log}.1`),
    String(fsSync.statSync(r4Log).size));
  fsSync.writeFileSync(gate("rd.mid.release"), "");
  await waitFor(async () => shipped(await L.get(r4.id)), { timeoutMs: 60_000, label: "rd shipped" });

  // --- (d) the pr-reviews.launchReceipts provider ---------------------------------------------
  {
    const stateDir = path.join(tmp, "state-reviews");
    const launches = path.join(stateDir, "pr-reviews", "launches");
    fsSync.mkdirSync(launches, { recursive: true });
    const U = (n) => `0000b00${n}-1111-4222-8333-44445555666${n}`;
    const at = (n, ext) => path.join(launches, `${U(n)}${ext}`);
    const old = LAUNCH_FILE_RETENTION_MS + 60_000;
    plantLog(launches, `${U(1)}.json.claimed`, old, "{}");
    plantLog(launches, `${U(2)}.json`, old, JSON.stringify({ expiresAt: Date.now() - old }));
    plantLog(launches, `${U(3)}.json`, old, JSON.stringify({ expiresAt: Date.now() + 60 * 60_000 }));
    plantLog(launches, `${U(4)}.json.claimed`, 60_000, "{}");
    plantLog(launches, `${U(5)}.json.claimed`, old, "{}");
    plantLog(launches, `${U(6)}.json.claimed`, old, "{}");
    plantLog(launches, `${U(7)}.json.claimed`, old, "{}");
    plantLog(launches, `${U(8)}.json.4242.tmp`, old, "{");
    plantLog(launches, "notes.txt", old);
    let protectedIds = [U(6)];
    const input = () => ({ runs: [{ id: `review_${U(5)}`, state: "preparing", terminalId: U(5) }], launchDirectory: launches, protectTerminalIds: protectedIds });
    const provider = createPrReviewCheckout({ root: path.join(stateDir, "pr-reviews", "checkouts"), assertPathAllowed: (p) => p })
      .launchReceiptRetention({ input, stateDir });
    const receipts = await provider.scan(ctxStub);
    const names = receipts.candidates.map((c) => c.path).sort();
    check("(d) launchReceipts: stale claimed/expired receipts and a writer's .tmp, delete/expired, under pr-reviews/launches/",
      JSON.stringify(names) === JSON.stringify([`${U(1)}.json.claimed`, `${U(2)}.json`, `${U(7)}.json.claimed`, `${U(8)}.json.4242.tmp`].map((n) => `pr-reviews/launches/${n}`)) &&
        receipts.candidates.every((c) => c.action === "delete" && c.reason === "expired"), JSON.stringify(names));
    protectedIds = [U(6), U(1)];
    fsSync.utimesSync(at(2, ".json"), new Date(), new Date());
    fsSync.writeFileSync(at(2, ".json"), JSON.stringify({ expiresAt: Date.now() }));
    replaceFile(at(7, ".json.claimed"), old, "{}");
    const done = await provider.apply(receipts.candidates, ctxStub);
    const kept = Object.fromEntries(done.skipped.map((s) => [s.path.split("/").pop(), s.reason]));
    check("(d) apply re-checks: protected since (in-use), touched (young), replaced (changed) kept; the .tmp deleted",
      done.done.length === 1 && !exists(at(8, ".json.4242.tmp")) && kept[`${U(1)}.json.claimed`] === "in-use" && kept[`${U(2)}.json`] === "young" &&
        kept[`${U(7)}.json.claimed`] === "changed" && [3, 4, 5, 6].every((n) => exists(at(n, n === 3 ? ".json" : ".json.claimed"))) &&
        exists(path.join(launches, "notes.txt")), JSON.stringify({ done: done.done.map((d) => d.path), kept }));
  }

  // --- (e) the state providers ----------------------------------------------------------------
  {
    const stateDir = path.join(tmp, "state-files");
    const backupDir = path.join(stateDir, "backups");
    fsSync.mkdirSync(path.join(stateDir, "plugins", "ticket-worktrees"), { recursive: true });
    fsSync.mkdirSync(path.join(stateDir, "claude-logins"), { recursive: true });
    fsSync.mkdirSync(path.join(stateDir, "transcripts"), { recursive: true });
    fsSync.mkdirSync(backupDir, { recursive: true });
    const q = (rel, daysAgo) => plantLog(stateDir, `${rel}.corrupt-${Date.now() - daysAgo * DAY}`, daysAgo * DAY);
    q("workspaces.json", 40);
    q("workspaces.json", 35);
    q("tasks.json", 50);
    q("tasks.json", 3);
    q("tasks.json", 1);
    q("settings.json", 60);
    q("plugins/ticket-worktrees/repos.json", 40);
    q("plugins/ticket-worktrees/repos.json", 39);
    q("claude-logins/acct.json", 90);
    q("claude-logins/acct.json", 80);
    q("transcripts/old.log", 90);
    q("transcripts/old.log", 80);
    fsSync.writeFileSync(path.join(stateDir, "workspaces.json"), "{}");
    fsSync.symlinkSync(path.join(tmp, "outside.log"), path.join(stateDir, `usage.json.corrupt-${Date.now() - 70 * DAY}`));
    q("usage.json", 80);
    const stamp = (i) => `2026-0${Math.floor(i / 10) + 1}-0${(i % 9) + 1}T00-00-00-000Z`;
    for (let i = 0; i < 7; i++) plantLog(backupDir, `notifications.json.v0.${stamp(i)}`);
    for (let i = 0; i < 3; i++) plantLog(backupDir, `settings.json.v0.${stamp(i)}`);
    for (let i = 0; i < 8; i++) plantLog(backupDir, `unknown-store.json.v1.${stamp(i)}`);
    fsSync.symlinkSync(path.join(tmp, "outside.log"), path.join(backupDir, "workspaces.json.v0.2025-01-01T00-00-00-000Z"));
    for (let i = 0; i < 5; i++) plantLog(backupDir, `workspaces.json.v0.${stamp(i)}`);
    const [quarantine, backups] = createStateRetentionProviders({ stateDir, backupDir, rows: STATE_FILES, listBackups });
    const qPlan = await quarantine.scan(ctxStub);
    const qPaths = qPlan.candidates.map((c) => c.path.replace(/\d+$/, "<ts>")).sort();
    check("(e) quarantine: copies over 30 days except the newest per file (top level and a row's plugins/ dir), delete/expired",
      JSON.stringify(qPaths) === JSON.stringify(["plugins/ticket-worktrees/repos.json.corrupt-<ts>", "tasks.json.corrupt-<ts>", "workspaces.json.corrupt-<ts>"]) &&
        qPlan.candidates.every((c) => c.action === "delete" && c.reason === "expired") &&
        qPlan.skipped.some((s) => s.reason === "quarantine-newest") && qPlan.skipped.some((s) => s.reason === "quarantine-young"),
      JSON.stringify({ qPaths, skipped: qPlan.skipped }));
    check("(e) quarantine: never a live file, a symlink, claude-logins/ or transcripts/",
      !qPlan.candidates.some((c) => /^(?:claude-logins|transcripts)\/|usage\.json|^workspaces\.json$/.test(c.path)) &&
        qPlan.candidates.every((c) => c.path.includes(".corrupt-")));
    const bPlan = await backups.scan(ctxStub);
    const bNames = bPlan.candidates.map((c) => c.path).sort();
    check("(e) backups: beyond the newest 5 (notifications: 2), settings' keepBackups 1 (2), none of an unknown base, a symlink not counted",
      JSON.stringify(bNames) === JSON.stringify([
        `backups/notifications.json.v0.${stamp(0)}`, `backups/notifications.json.v0.${stamp(1)}`,
        `backups/settings.json.v0.${stamp(0)}`, `backups/settings.json.v0.${stamp(1)}`,
      ]) && bPlan.candidates.every((c) => c.reason === "superseded"), JSON.stringify(bNames));
    // Since the scan: the newest workspaces copy and one kept notifications backup removed.
    const wsNewest = fsSync.readdirSync(stateDir).filter((n) => n.startsWith("workspaces.json.corrupt-")).sort().at(-1);
    fsSync.rmSync(path.join(stateDir, wsNewest));
    fsSync.rmSync(path.join(backupDir, `notifications.json.v0.${stamp(6)}`));
    const qDone = await quarantine.apply(qPlan.candidates, ctxStub);
    const bDone = await backups.apply(bPlan.candidates, ctxStub);
    check("(e) apply re-checks: a copy that became the newest is kept; the rest deleted",
      qDone.done.length === 2 && qDone.skipped.length === 1 && qDone.skipped[0].reason === "kept" &&
        fsSync.readdirSync(stateDir).filter((n) => n.startsWith("workspaces.json.corrupt-")).length === 1, JSON.stringify(qDone));
    check("(e) apply re-checks: a backup no longer beyond the count is kept (notifications: 1 deleted, settings: 2)",
      bDone.done.length === 3 && bDone.skipped.length === 1 && bDone.skipped[0].reason === "kept" &&
        listBackups(backupDir, "notifications.json").length === 5 && listBackups(backupDir, "settings.json").length === 1 &&
        listBackups(backupDir, "unknown-store.json").length === 8, JSON.stringify({ done: bDone.done.map((d) => d.path), skipped: bDone.skipped }));
    check("(e) the symlinked copies and their target untouched", fsSync.lstatSync(path.join(backupDir, "workspaces.json.v0.2025-01-01T00-00-00-000Z")).isSymbolicLink() &&
      exists(path.join(tmp, "outside.log")));
  }

  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));

  // --- (f) a real server ----------------------------------------------------------------------
  const PLUGINS = {
    REPORT_VIEWER_REQUESTS: "1",
    REPORT_VIEWER_PR_REVIEWS: "1",
    REPORT_VIEWER_PR_REVIEWS_GH: "/dev/null",
    REPORT_VIEWER_REAL_CODEX: "/dev/null",
    // The run-log limits seam (GET /api/requests/_test/run-log-limits).
    REPORT_VIEWER_REQUESTS_TEST: "1",
  };
  const KEYS = { SCRIPTORIUM_RETENTION: undefined, SCRIPTORIUM_REQUEST_RUNLOG_DAYS: undefined, SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES: undefined };
  h = await bootProbeServer({ env: { ...PLUGINS, SCRIPTORIUM_RETENTION: "report" } });
  reapOnExit(h.baseDir);
  const base = () => `http://127.0.0.1:${h.port}`;
  const json = async (url, init) => {
    const res = await fetch(`${base()}${url}`, init);
    return { status: res.status, type: res.headers.get("content-type") || "", body: await res.json().catch(() => null) };
  };
  const del = (id, init = { headers: { "content-type": "application/json" }, body: "{}" }) => json(`/api/requests/${id}`, { method: "DELETE", ...init });
  const bootPass = () => waitFor(async () => {
    const { body } = await json("/api/storage");
    return body && body.pending === false && body.lastPass?.trigger === "boot" ? body : null;
  }, { timeoutMs: 30_000, label: "boot pass" });
  const S = h.stateDir;
  // What setupRequests runs with (the seam), beside what /api/diagnostics
  // lists for the two rows (value and source) and the preset in force.
  const runLogWiring = async () => {
    const seam = await json("/api/requests/_test/run-log-limits");
    const diag = (await json("/api/diagnostics")).body?.budgets;
    const item = (key) => diag?.items?.find((i) => i.key === key);
    return {
      seam: seam.status === 200 ? seam.body : seam.status,
      preset: diag?.preset,
      maxBytes: item("requests.runLogMaxBytes") && [item("requests.runLogMaxBytes").value, item("requests.runLogMaxBytes").source, item("requests.runLogMaxBytes").env],
      days: item("requests.runLogDays") && [item("requests.runLogDays").value, item("requests.runLogDays").source, item("requests.runLogDays").env],
    };
  };
  const wired = (got, preset, maxBytes, days, source) =>
    got.preset === preset && got.seam?.maxBytes === maxBytes && got.seam?.days === days &&
    JSON.stringify(got.maxBytes) === JSON.stringify([maxBytes, source.maxBytes, "SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES"]) &&
    JSON.stringify(got.days) === JSON.stringify([days, source.days, "SCRIPTORIUM_REQUEST_RUNLOG_DAYS"]);

  const first = await bootPass();
  const fresh = await runLogWiring();
  check("(f) the default preset, keys unset: the console runs with an 8 MiB cap and 30 days, and diagnostics lists both (default)",
    wired(fresh, "default", 8_388_608, 30, { maxBytes: "default", days: "default" }), JSON.stringify(fresh));
  const providerApply = await json("/api/storage/apply", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ providers: ["requests.runLogs", "pr-reviews.launchReceipts", "state.quarantine", "state.backups"] }),
  });
  check("(f) the four 5.15 providers are registered (an apply naming them is 200, nothing to do)",
    providerApply.status === 200 && providerApply.body?.removed === 0, JSON.stringify(providerApply.body));
  check("(f) /api/storage carries the WAKE task history category (5.15) in the core's order",
    JSON.stringify(first.categories.map((c) => c.id)) === JSON.stringify([...STORAGE_CATEGORIES.map((c) => c.id)]) &&
      first.categories.find((c) => c.id === "tasksHistory")?.label === "WAKE task history", JSON.stringify(first.categories.map((c) => c.id)));

  // The fixtures, planted while the server is down.
  await h.stop();
  const REQ = path.join(S, "requests");
  const RUNS = path.join(S, "request-runs");
  plant(REQ, record("req_srv_old_m", { status: "merged", updatedAt: oldIso, runs: [run("run_srv_m1"), run("run_srv_m2")] }));
  plant(REQ, record("req_srv_old_f", { status: "failed", updatedAt: oldIso, runs: [run("run_srv_f1")] }));
  plant(REQ, record("req_srv_young", { status: "merged", updatedAt: new Date(Date.now() - 5 * DAY).toISOString(), runs: [run("run_srv_y1")] }));
  plant(REQ, record("req_srv_clar", { status: "clarifying", updatedAt: oldIso, runs: [run("run_srv_c1")] }));
  plant(REQ, record("req_srv_restart", { status: "needs-restart", updatedAt: oldIso, runs: [run("run_srv_r1")] }));
  for (const name of ["run_srv_m1.log", "run_srv_m1.log.1", "run_srv_m2.log", "run_srv_f1.log", "run_srv_y1.log", "run_srv_c1.log",
    "run_srv_r1.log", "run_srv_orphan.log"]) plantLog(RUNS, name, OLD);
  const LAUNCHES = path.join(S, "pr-reviews", "launches");
  const UL = (n) => `0000c00${n}-1111-4222-8333-44445555666${n}`;
  plantLog(LAUNCHES, `${UL(1)}.json.claimed`, LAUNCH_FILE_RETENTION_MS + 60_000, "{}");
  plantLog(LAUNCHES, `${UL(2)}.json.claimed`, 60_000, "{}");
  const qOld = `workspaces.json.corrupt-${Date.now() - 40 * DAY}`;
  const qNew = `workspaces.json.corrupt-${Date.now() - 35 * DAY}`;
  plantLog(S, qOld, 40 * DAY);
  plantLog(S, qNew, 35 * DAY);
  const BACKUPS = path.join(S, "backups");
  for (let i = 0; i < 7; i++) plantLog(BACKUPS, `notifications-history.json.v0.2026-0${i + 1}-01T00-00-00-000Z`);
  const expectRemoved = [
    ...["run_srv_m1.log", "run_srv_m1.log.1", "run_srv_m2.log", "run_srv_f1.log"].map((n) => `request-runs/${n}`),
    `pr-reviews/launches/${UL(1)}.json.claimed`,
    qOld,
    "backups/notifications-history.json.v0.2026-01-01T00-00-00-000Z",
    "backups/notifications-history.json.v0.2026-02-01T00-00-00-000Z",
  ].sort();
  const expectKept = [
    ...["run_srv_y1.log", "run_srv_c1.log", "run_srv_r1.log", "run_srv_orphan.log"].map((n) => `request-runs/${n}`),
    `pr-reviews/launches/${UL(2)}.json.claimed`, qNew,
  ];
  const allExist = (list) => list.every((rel) => exists(path.join(S, rel)));
  const byProvider = (body) => Object.fromEntries(["requests.runLogs", "pr-reviews.launchReceipts", "state.quarantine", "state.backups"]
    .map((id) => [id, body.candidates.filter((c) => c.provider === id).map((c) => c.path).sort()]));

  await h.start({ ...PLUGINS, SCRIPTORIUM_RETENTION: "report", SCRIPTORIUM_REQUEST_RUNLOG_DAYS: "30", SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES: "1048576" });
  const report = await bootPass();
  const pinned = await runLogWiring();
  check("(f) env lines: the console runs with their values (a 1 MiB cap, 30 days), diagnostics says env",
    wired(pinned, "default", 1_048_576, 30, { maxBytes: "env", days: "env" }), JSON.stringify(pinned));
  const reported = byProvider(report);
  check("(f) report: every provider lists its fixtures (run logs, a receipt, a quarantined copy, two backups)",
    JSON.stringify(report.candidates.map((c) => c.path).sort()) === JSON.stringify(expectRemoved) &&
      reported["requests.runLogs"].length === 4 && reported["pr-reviews.launchReceipts"].length === 1 &&
      reported["state.quarantine"].length === 1 && reported["state.backups"].length === 2, JSON.stringify(reported));
  check("(f) report: the pass acted on nothing, every file kept", report.lastPass?.acted === false && report.mode === "report" &&
    allExist(expectRemoved) && allExist(expectKept), JSON.stringify(report.lastPass));

  await h.stop();
  await h.start({ ...PLUGINS, ...KEYS }, { settings: { ...PROBE_DEFAULT_SETTINGS, budgets: { preset: "legacy", rule: "settings", at: "2026-10-01T00:00:00.000Z" } } });
  const owner = await bootPass();
  const legacy = await runLogWiring();
  check("(f) the owner's legacy preset, keys unset: the console runs with no cap and no expiry (0, 0), diagnostics lists both (default)",
    wired(legacy, "legacy", 0, 0, { maxBytes: "default", days: "default" }), JSON.stringify(legacy));
  check("(f) the owner's legacy preset, keys unset: report, no run log listed (days 0), nothing deleted",
    owner.mode === "report" && owner.preset === "legacy" && !owner.candidates.some((c) => c.provider === "requests.runLogs") &&
      owner.lastPass?.acted === false && allExist(expectRemoved) && allExist(expectKept),
    JSON.stringify({ mode: owner.mode, preset: owner.preset, listed: byProvider(owner) }));

  await h.stop();
  await h.start({ ...PLUGINS, SCRIPTORIUM_RETENTION: "enforce", SCRIPTORIUM_REQUEST_RUNLOG_DAYS: "30" }, { settings: { ...PROBE_DEFAULT_SETTINGS } });
  const enforced = await bootPass();
  check("(f) enforce (env, armed): the boot pass deletes exactly the candidates, the rest kept",
    enforced.lastPass?.acted === true && enforced.lastPass.removed === expectRemoved.length &&
      expectRemoved.every((rel) => !exists(path.join(S, rel))) && allExist(expectKept) &&
      expectRemoved.every((rel) => h.logs().includes(`[retention] removed ${rel} (`)), JSON.stringify(enforced.lastPass));
  check("(f) …the requests' records stay (only their logs expire)", ["req_srv_old_m", "req_srv_old_f"].every((id) => exists(path.join(REQ, `${id}.json`))));

  // DELETE through the real wall.
  const srvNoJson = await del("req_srv_old_m", {});
  const srvUnknown = await del("req_srv_nosuch");
  const unrouted = await json("/api/requests/req_srv_old_m/unrouted", { method: "DELETE", headers: { "content-type": "application/json" }, body: "{}" });
  check("(f) DELETE: 415 json-required; 404 JSON request-not-found; an unrouted DELETE's 404 is not JSON (an older server's shape)",
    srvNoJson.status === 415 && srvNoJson.body?.code === "json-required" && srvUnknown.status === 404 && srvUnknown.body?.code === "request-not-found" &&
      unrouted.status === 404 && !unrouted.type.startsWith("application/json") && unrouted.body === null,
    JSON.stringify({ srvNoJson: srvNoJson.status, unknown: srvUnknown.body, unrouted: [unrouted.status, unrouted.type] }));
  const crossSite = await new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1", port: h.port, method: "DELETE", path: "/api/requests/req_srv_old_m",
      headers: { origin: "http://evil.example", "content-type": "application/json", "content-length": 2 },
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve("error"));
    req.end("{}");
  });
  check("(f) DELETE from another origin: 403 by the trust wall, the record kept", crossSite === 403 && exists(path.join(REQ, "req_srv_old_m.json")), String(crossSite));
  const busy = await Promise.all([del("req_srv_clar"), del("req_srv_restart")]);
  check("(f) DELETE clarifying and needs-restart: 409 reason status", busy.every((r) => r.status === 409 && r.body?.reason === "status"),
    JSON.stringify(busy.map((r) => r.body)));
  // The SSE stream carries the change.
  const changes = [];
  const sse = http.get({ host: "127.0.0.1", port: h.port, path: "/api/requests/events", headers: { accept: "text/event-stream" } }, (res) => {
    res.setEncoding("utf8");
    res.on("data", (chunk) => changes.push(chunk));
  });
  sse.on("error", () => {});
  await waitFor(() => changes.join("").includes("event: connected"), { timeoutMs: 10_000, label: "sse connected" });
  const gone = await del("req_srv_young");
  await waitFor(() => changes.join("").includes('"requestId":"req_srv_young"'), { timeoutMs: 10_000, label: "sse change" }).catch(() => null);
  sse.destroy();
  check("(f) DELETE a terminal request: 200, its record and log gone, the change on /api/requests/events",
    gone.status === 200 && gone.body?.removedLogs === 1 && !exists(path.join(REQ, "req_srv_young.json")) && !exists(path.join(RUNS, "run_srv_y1.log")) &&
      changes.join("").includes('"requestId":"req_srv_young"') && (await json("/api/requests/req_srv_young")).status === 404,
    JSON.stringify(gone));
  await sleep(50);
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  for (const server of servers) server.close();
  for (const name of ["ra.mid.release", "rb.agent.release", "rc.agent.release", "rd.mid.release", "merge.release"]) {
    try {
      fsSync.writeFileSync(gate(name), "");
    } catch {
      /* the dir is gone */
    }
  }
  if (h) await h.shutdown();
}
finish("probe-retention-providers");
