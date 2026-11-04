// The Requests console over HTTP (phase 5 increment 5.5; docs/agents/
// workspaces.md "Request console"): one probe server with the requests plugin
// on (REPORT_VIEWER_REQUESTS=1), booted as plugins/requests/probes/
// probe-requests-quiesce.mjs boots it: from a copy of this checkout under the
// suite's temp dir (bootProbeServer's `cwd`), committed as a fixture repo, so
// the console's root checkout (core.repoRoot) is that copy and every run's git
// steps run there, never in this checkout; a `git` shim first on its PATH logs
// each call's directory. The agent is a fake `claude` (SCRIPTORIUM_CLAUDE_PATH)
// that records where it ran and answers a failed contract, so a run never
// commits or merges; armed, it holds until killed. Before any test the suite
// refuses to run unless the console resolved that fake and its boot sweep's
// git ran in the copy.
//   - list and get: summaries, the full record and `busy`; an unknown or
//     traversal id is 404 request-not-found in the envelope.
//   - create: a blank or missing title (whatever the body's shape) is 400
//     title_required and writes nothing; a good one is 201 queued, then one
//     fake run in a fixture worktree fails it, the worktree and branch removed.
//   - complete marks it complete once (a repeat adds nothing), complete:false
//     reopens it to the status it had; retry re-runs a failed request; message
//     needs text (400 message_required) and starts a follow-up run.
//   - A busy request (its fake agent held): retry answers queued:true and
//     changes nothing, DELETE is 409 request-busy (reason status) and keeps
//     the record; cancel kills the agent and the run fails. Cancel on an idle
//     request answers ok and leaves the record byte for byte.
//   - DELETE needs JSON (415 json-required), answers 404 for an unknown id, and
//     removes a finished request's record and every run log (200 removedLogs).
//   - The change stream (GET /api/requests/events) opens with `connected` and
//     carries {requestId} for a write.
// Afterwards the fixture repo's main is where it started and clean, no request
// worktree or branch is left, and no git command ran in this checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpDir, waitFor } from "../../scripts/probe-lib.mjs";
import { bootTestServer, isEnvelope } from "../helpers/probe-server.mjs";

const COVERS = ["GET /api/requests", "GET /api/requests/:id", "GET /api/requests/events", "POST /api/requests", "POST /api/requests/:id/cancel", "POST /api/requests/:id/complete", "POST /api/requests/:id/message", "POST /api/requests/:id/retry", "DELETE /api/requests/:id"];

const CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureRoot = tmpDir("requests-suite", { reap: true });
const repo = path.join(fixtureRoot, "repo");
const bin = path.join(fixtureRoot, "bin");
const home = path.join(fixtureRoot, "home");
const emptyEnv = path.join(fixtureRoot, "empty.env");
const at = (name) => path.join(fixtureRoot, name);
const AGENT_SUMMARY = "acme fake agent: nothing to change";

// The checkout's files as the working tree has them (tracked and new, never
// ignored ones), minus what the server never loads; node_modules, public/ and
// scripts/ are links (module dirs must be real files: REPO_ROOT is a realpath).
const LINKED = ["node_modules", "public", "scripts"];
const SKIPPED = new Set([...LINKED, "docs", "test", "cloudflare", ".github"]);
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: CHECKOUT, encoding: "utf8" })
  .split("\0").filter((file) => file && !SKIPPED.has(file.split("/")[0]) && fs.existsSync(path.join(CHECKOUT, file)));
for (const file of files) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.copyFileSync(path.join(CHECKOUT, file), path.join(repo, file));
}
for (const name of LINKED) fs.symlinkSync(path.join(CHECKOUT, name), path.join(repo, name));
// GIT_OPTIONAL_LOCKS=0: this process's reads never take the index lock a run's git step needs.
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).trim();
git("init", "-q", "-b", "main");
fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), `${LINKED.map((name) => `/${name}`).join("\n")}\n`);
git("add", "-A");
git("-c", "user.email=ada@example.com", "-c", "user.name=Ada", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "acme fixture");
const baseCommit = git("rev-parse", "HEAD");

// The git shim logs `<dir>\t<args>` per call, then runs the real git.
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "git"), [
  "#!/bin/sh",
  `printf '%s\\t%s\\n' "$(pwd -P)" "$*" >> ${JSON.stringify(at("git.log"))}`,
  `exec ${JSON.stringify(realGit)} "$@"`,
  "",
].join("\n"), { mode: 0o755 });
// The fake agent: reads its prompt, records its dir, holds while agent.hold
// exists (agent.held says it got there), then answers a failed contract.
const resultLine = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: JSON.stringify({ status: "failed", summary: AGENT_SUMMARY }) });
const fakeClaude = path.join(bin, "fake-claude");
fs.writeFileSync(fakeClaude, [
  "#!/bin/sh",
  "cat > /dev/null",
  `pwd -P >> ${JSON.stringify(at("agent-runs.log"))}`,
  `if [ -e ${JSON.stringify(at("agent.hold"))} ]; then`,
  `  : > ${JSON.stringify(at("agent.held"))}`,
  `  while [ -e ${JSON.stringify(at("agent.hold"))} ]; do sleep 0.05; done`,
  "fi",
  `printf '%s\\n' '${resultLine}'`,
  "",
].join("\n"), { mode: 0o755 });
fs.writeFileSync(emptyEnv, "");
fs.mkdirSync(home);

const server = await bootTestServer({
  cwd: repo,
  env: {
    REPORT_VIEWER_ENV_FILES: emptyEnv, HOME: home, REPORT_VIEWER_NOTIF_OS: "0",
    REPORT_VIEWER_REQUESTS: "1",
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    SCRIPTORIUM_CLAUDE_PATH: fakeClaude,
    // No reaper pass mid-suite (the boot reconcile still runs: probe-lib scopes the worktrees root).
    REPORT_VIEWER_REQUESTS_REAP_MS: "0",
  },
});
after(() => server.shutdown());

const checkoutReal = fs.realpathSync(CHECKOUT);
const repoReal = fs.realpathSync(repo);
// The shim's log as [dir, args] pairs.
const gitCalls = () => (fs.existsSync(at("git.log")) ? fs.readFileSync(at("git.log"), "utf8").split("\n").filter(Boolean).map((line) => line.split("\t")) : []);
const inCheckout = ([dir]) => dir === checkoutReal || dir.startsWith(`${checkoutReal}${path.sep}`);

// Fail closed before any request exists: the console's agent must be the fake,
// and its root checkout the copy (the boot sweep's `git worktree list` ran
// there, and no git call ran here). Otherwise a create would start a real
// agent, or run git in this checkout.
{
  const claude = (await server.request("GET", "/api/capabilities")).json?.tools?.claude?.path;
  const bootSweep = await waitFor(() => gitCalls().find(([, args]) => args === "worktree list --porcelain"), {
    timeoutMs: 10_000, label: "the boot sweep's git",
  }).catch(() => null);
  if (claude !== fakeClaude || bootSweep?.[0] !== repoReal || gitCalls().some(inCheckout)) {
    await server.shutdown();
    throw new Error(`refusing to run: claude=${claude}, boot sweep in ${bootSweep?.[0] ?? "nowhere"}, ${gitCalls().filter(inCheckout).length} git call(s) in this checkout`);
  }
}

const worktreesRoot = path.join(fs.realpathSync(server.stateDir), "worktrees");
const requestFile = (id) => path.join(server.stateDir, "requests", `${id}.json`);
const getRequest = async (id) => (await server.request("GET", `/api/requests/${id}`)).json;
const listRequests = async () => (await server.request("GET", "/api/requests")).json.requests;
const post = (route, json) => server.request("POST", route, { json });
const agentRuns = () => (fs.existsSync(at("agent-runs.log")) ? fs.readFileSync(at("agent-runs.log"), "utf8").split("\n").filter(Boolean) : []);
const refusal = (res, status, code) => {
  assert.equal(res.status, status, res.text);
  assert.ok(isEnvelope(res.json), res.text);
  assert.equal(res.json.code, code);
};
// The request once its run count reaches `runs` and it is failed and idle.
const settledFailed = (id, runs) => waitFor(async () => {
  const got = await getRequest(id);
  return got?.busy === false && got.request.status === "failed" && got.request.runs.length === runs ? got.request : null;
}, { timeoutMs: 30_000, intervalMs: 100, label: `request ${id} failed after ${runs} run(s)` });

// The one request the tests below drive, in order.
let requestId = null;

test("every route this suite covers is one the server serves", async () => {
  const served = new Set((await server.request("GET", "/api/_test/routes")).json.routes.map((row) => `${row.method} ${row.path}`));
  assert.deepEqual(COVERS.filter((key) => !served.has(key)), []);
});

test("the console is on, its agent is the fake and nothing is queued", async () => {
  const plugin = (await server.request("GET", "/api/plugins")).json.plugins.find((row) => row.id === "requests");
  assert.deepEqual({ state: plugin?.state, status: plugin?.status }, { state: "on", status: "running" });
  const caps = (await server.request("GET", "/api/capabilities")).json;
  assert.equal(caps.tools?.claude?.path, fakeClaude, JSON.stringify(caps.tools?.claude));
  const res = await server.request("GET", "/api/requests");
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { requests: [] });
});

test("create refuses a blank or missing title (400 title_required) and writes nothing", async () => {
  for (const [what, options] of [
    ["a blank title", { json: { title: "   ", body: "Acme body" } }],
    ["no title", { json: { body: "Acme body", kind: "bug" } }],
    ["an array body", { json: [{ title: "Acme" }] }],
    ["a text/plain body", { body: "title=Acme", headers: { "content-type": "text/plain" } }],
  ]) {
    const res = await server.request("POST", "/api/requests", options);
    assert.equal(res.status, 400, `${what}: ${res.text}`);
    assert.deepEqual(res.json, { ok: false, code: "title_required", error: "A title is required." }, what);
  }
  assert.deepEqual(await listRequests(), []);
  assert.deepEqual(fs.readdirSync(path.join(server.stateDir, "requests")), []);
  assert.deepEqual(agentRuns(), []);
});

test("a good create is 201 queued; its one fake run in a fixture worktree fails it and leaves no worktree", async () => {
  const res = await post("/api/requests", { title: "  Acme CSV export ", body: "Add a CSV export to the acme report page.", kind: "bug" });
  assert.equal(res.status, 201, res.text);
  const summary = res.json.request;
  requestId = summary.id;
  assert.match(requestId, /^req_[a-z0-9]+_[0-9a-f]{6}$/);
  assert.deepEqual(
    { title: summary.title, kind: summary.kind, status: summary.status, body: summary.body, runCount: summary.runCount, threadCount: summary.threadCount },
    { title: "Acme CSV export", kind: "bug", status: "queued", body: "Add a CSV export to the acme report page.", runCount: 0, threadCount: 1 },
  );

  const request = await settledFailed(requestId, 1);
  const [run] = request.runs;
  assert.equal(run.status, "failed");
  assert.equal(run.summary, AGENT_SUMMARY);
  assert.equal(run.branch, `req/${requestId}/1`);
  assert.equal(run.base, baseCommit);
  assert.deepEqual(request.thread.at(-1).meta, { kind: "failed" });
  assert.equal(request.thread.at(-1).text, AGENT_SUMMARY);
  assert.deepEqual(agentRuns(), [path.join(worktreesRoot, `req-${requestId}-1`)]);
  assert.equal(fs.existsSync(run.worktree), false, "the run's worktree is removed");
  assert.equal(git("branch", "--list", "req/*"), "");
});

test("list and get answer the summary and the record; an unknown or traversal id is 404", async () => {
  const listed = (await listRequests()).find((row) => row.id === requestId);
  assert.deepEqual({ status: listed.status, runCount: listed.runCount, lastRunStatus: listed.lastRunStatus }, { status: "failed", runCount: 1, lastRunStatus: "failed" });
  const res = await server.request("GET", `/api/requests/${requestId}`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.busy, false);
  assert.deepEqual(res.json.request, JSON.parse(fs.readFileSync(requestFile(requestId), "utf8")));
  for (const id of ["req_zq_missing", "..%2Frequests%2F" + requestId]) {
    const missing = await server.request("GET", `/api/requests/${id}`);
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual(missing.json, { ok: false, code: "request-not-found", error: "Request not found." });
  }
});

test("complete marks a request complete once; complete:false reopens it to its prior status", async () => {
  const before = (await getRequest(requestId)).request;
  const done = await post(`/api/requests/${requestId}/complete`, {});
  assert.equal(done.status, 200, done.text);
  assert.deepEqual({ status: done.json.request.status, busy: done.json.busy }, { status: "complete", busy: false });
  let record = (await getRequest(requestId)).request;
  assert.equal(record.statusBeforeComplete, "failed");
  assert.equal(record.thread.length, before.thread.length + 1);
  assert.equal(record.thread.at(-1).text, "Marked complete.");

  assert.equal((await post(`/api/requests/${requestId}/complete`, {})).json.request.status, "complete");
  assert.equal((await getRequest(requestId)).request.thread.length, before.thread.length + 1, "a repeat adds nothing");

  const reopened = await post(`/api/requests/${requestId}/complete`, { complete: false });
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal(reopened.json.request.status, "failed");
  record = (await getRequest(requestId)).request;
  assert.equal(record.statusBeforeComplete, undefined);
  assert.equal(record.thread.at(-1).text, "Reopened.");
  assert.equal((await post(`/api/requests/${requestId}/complete`, { complete: false })).json.request.status, "failed");
  assert.equal((await getRequest(requestId)).request.thread.length, record.thread.length, "reopening an open request adds nothing");
  assert.deepEqual(record.runs, before.runs);
  refusal(await post("/api/requests/req_zq_missing/complete", {}), 404, "request-not-found");
});

test("retry re-runs a failed request: queued, then a second fake run fails it", async () => {
  const res = await post(`/api/requests/${requestId}/retry`, {});
  assert.equal(res.status, 200, res.text);
  assert.deepEqual({ status: res.json.request.status, queued: res.json.queued }, { status: "queued", queued: false });
  const request = await settledFailed(requestId, 2);
  assert.ok(request.thread.some((entry) => entry.role === "system" && entry.text === "Retrying…"));
  assert.deepEqual(request.runs.map((run) => [run.branch, run.status]), [[`req/${requestId}/1`, "failed"], [`req/${requestId}/2`, "failed"]]);
  assert.equal(agentRuns().length, 2);
  refusal(await post("/api/requests/req_zq_missing/retry", {}), 404, "request-not-found");
});

test("a busy request: retry changes nothing, DELETE is 409 request-busy, cancel kills the agent and fails the run", async () => {
  fs.writeFileSync(at("agent.hold"), "");
  try {
    assert.equal((await post(`/api/requests/${requestId}/retry`, {})).status, 200);
    await waitFor(() => fs.existsSync(at("agent.held")), { timeoutMs: 20_000, label: "the held agent" });
    const busy = await getRequest(requestId);
    assert.equal(busy.busy, true);
    assert.equal(busy.request.status, "implementing");
    assert.deepEqual(busy.request.runs.map((run) => run.status), ["failed", "failed", "running"]);
    const recordBefore = fs.readFileSync(requestFile(requestId), "utf8");

    const again = await post(`/api/requests/${requestId}/retry`, {});
    assert.equal(again.status, 200, again.text);
    assert.deepEqual({ queued: again.json.queued, status: again.json.request.status }, { queued: true, status: "implementing" });
    const refused = await server.request("DELETE", `/api/requests/${requestId}`, { json: {} });
    refusal(refused, 409, "request-busy");
    assert.deepEqual({ reason: refused.json.reason, status: refused.json.status }, { reason: "status", status: "implementing" });
    assert.equal(fs.readFileSync(requestFile(requestId), "utf8"), recordBefore, "retry and DELETE left the record as it was");

    const cancel = await post(`/api/requests/${requestId}/cancel`, {});
    assert.equal(cancel.status, 200, cancel.text);
    assert.deepEqual(cancel.json, { ok: true });
    const request = await settledFailed(requestId, 3);
    assert.match(request.runs[2].summary, /^Agent ended without completing/);
    assert.equal(fs.existsSync(request.runs[2].worktree), false);
    assert.ok(fs.existsSync(at("agent.hold")), "the agent was killed, never released");
  } finally {
    fs.rmSync(at("agent.hold"), { force: true });
  }
});

test("cancel on an idle request answers ok and leaves the record byte for byte; unknown is 404", async () => {
  const before = fs.readFileSync(requestFile(requestId), "utf8");
  const res = await post(`/api/requests/${requestId}/cancel`, {});
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(fs.readFileSync(requestFile(requestId), "utf8"), before);
  assert.equal((await getRequest(requestId)).busy, false);
  refusal(await post("/api/requests/req_zq_missing/cancel", {}), 404, "request-not-found");
});

test("message needs text (400 message_required) and starts a follow-up run", async () => {
  const before = (await getRequest(requestId)).request;
  refusal(await post(`/api/requests/${requestId}/message`, { text: "   " }), 400, "message_required");
  refusal(await post("/api/requests/req_zq_missing/message", { text: "hello" }), 404, "request-not-found");
  assert.equal((await getRequest(requestId)).request.thread.length, before.thread.length);

  const res = await post(`/api/requests/${requestId}/message`, { text: "Also offer a TSV option." });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual({ status: res.json.request.status, queued: res.json.queued }, { status: "follow-up", queued: false });
  const request = await settledFailed(requestId, 4);
  assert.ok(request.thread.some((entry) => entry.role === "user" && entry.text === "Also offer a TSV option."));
});

test("the change stream opens with `connected` and carries {requestId} for a write", async () => {
  const stream = await openEvents();
  try {
    assert.equal(stream.status, 200);
    assert.match(stream.headers["content-type"], /^text\/event-stream/);
    await waitFor(() => /event: connected\n/.test(stream.text()), { label: "connected" });
    assert.equal((await post(`/api/requests/${requestId}/complete`, {})).status, 200);
    const change = `event: change\ndata: ${JSON.stringify({ requestId })}\n`;
    await waitFor(() => stream.text().includes(change), { label: "the change event" });
  } finally {
    stream.close();
  }
  assert.equal((await post(`/api/requests/${requestId}/complete`, { complete: false })).json.request.status, "failed");
});

test("DELETE needs JSON, answers 404 for an unknown id and removes a finished request with its run logs", async () => {
  const { runs } = (await getRequest(requestId)).request;
  const logs = runs.map((run) => path.join(server.stateDir, "request-runs", `${run.runId}.log`));
  assert.ok(logs.every((log) => fs.existsSync(log)), "each run has its log");

  refusal(await server.request("DELETE", `/api/requests/${requestId}`, { body: "{}", headers: { "content-type": "text/plain" } }), 415, "json-required");
  refusal(await server.request("DELETE", "/api/requests/req_zq_missing", { json: {} }), 404, "request-not-found");
  assert.ok(fs.existsSync(requestFile(requestId)));

  const res = await server.request("DELETE", `/api/requests/${requestId}`, { json: {} });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json, { ok: true, id: requestId, removedLogs: runs.length });
  assert.equal(fs.existsSync(requestFile(requestId)), false);
  assert.deepEqual(logs.filter((log) => fs.existsSync(log)), []);
  refusal(await server.request("GET", `/api/requests/${requestId}`), 404, "request-not-found");
  assert.deepEqual(await listRequests(), []);
});

test("the fixture repo is untouched and no git command ran in this checkout", () => {
  assert.equal(git("rev-parse", "main"), baseCommit, "nothing merged into main");
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(git("branch", "--list", "req/*"), "");
  assert.deepEqual(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")), [`worktree ${repoReal}`]);
  const calls = gitCalls();
  assert.deepEqual(calls.filter(inCheckout), []);
  assert.ok(calls.some(([dir, args]) => dir === repoReal && args.startsWith("status --porcelain")), "the runs' preflight ran in the copy");
  assert.deepEqual(calls.filter(([, args]) => /^merge\b/.test(args)), []);
});

// GET /api/requests/events as a raw stream (the helper buffers to the end).
function openEvents() {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: server.port, path: "/api/requests/events", agent: false,
      headers: { host: server.host, accept: "text/event-stream", ...server.tokenHeaders() },
    });
    const timer = setTimeout(() => req.destroy(new Error("GET /api/requests/events: no answer in 10 s")), 10_000);
    req.on("response", (res) => {
      clearTimeout(timer);
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (buffer += chunk));
      res.on("error", () => {});
      resolve({ status: res.statusCode, headers: res.headers, text: () => buffer, close: () => req.destroy() });
    });
    req.on("error", reject);
    req.end();
  });
}
