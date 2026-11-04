// probe-slack-desktop-link.mjs — "Open in Slack" opens the Slack DESKTOP app:
// slack-desktop-link.js + POST /api/slack/open.
//
// Pure section (no server): every buildSlackDesktopUrl rule, rejections
// included (bad ids, p-form and short timestamps, a message without its
// conversation, a file mixed with a conversation, non-string values, a missing
// or malformed team), the exact deep-link strings and their param order, and
// openSlackDesktopUrl over a FAKE execFile (success, exit 1, ENOENT, the
// timeout kill -> pending, disabled, the log seam, a non-slack URL refused).
//
// Server section: an isolated bootProbeServer (REPORT_VIEWER_NOTIF=0, _NOTIF_OS=0)
// with REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG under a reaped tmpDir fixture dir, so
// the route records its argv and never runs `open` (an isolated instance can't
// launch the app anyway: the desktopOpen feature's guard is the primary on
// macOS; the seam serves the route off the primary). A loopback mock Slack Web API
// answers only auth.test (team TACME), which is how the server learns a team:
// the Messages status read fills slackMessageStatusCache, and the persisted
// activity identity covers a restart before any status read. Pins: 415 for
// text/plain, form-urlencoded, a JSON array and a body-less POST; 400 for
// malformed ids; ok:false "Slack isn't connected." with no identity (nothing
// recorded); the exact recorded argv per target; a body's own team ignored; the
// URL never echoed back; the route never calls Slack itself. A last boot drops
// the log seam and sets REPORT_VIEWER_SLACK_DESKTOP_OPEN=1, so the route is the
// desktopOpen feature's for real (3.20b): asked for but off on an isolated
// instance by its guard, it must answer the host's 503 plugin_feature_disabled
// stub, with a recording `open` shim first on PATH so even a regressed gate runs
// the shim, never Slack.app (probe-slack-features pins the guard's truth table).
//
// Never touches the live :3777 server, real Slack, or Slack.app.
// Run: scripts/run-probe.sh probe-slack-desktop-link (probe-slack-all.sh desktop-link)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { bootProbeServer, check, finish, tmpDir } from "../../../scripts/probe-lib.mjs";
import { buildSlackDesktopUrl, openSlackDesktopUrl } from "../server/slack-desktop-link.js";

const TEAM = "TACME";
const VIEWER = "UADA";
const CHANNEL = "CACME";
const PARENT_TS = "1700000000.000100";
const REPLY_TS = "1700000000.000200";
const FILE = "FACME01";
const TOKEN = "xoxp-slack-desktop-link-probe-not-a-secret";
const THREAD_REPLY_URL =
  `slack://channel?team=${TEAM}&id=${CHANNEL}&message=${REPLY_TS}&thread_ts=${PARENT_TS}`;

const fixtureRoot = tmpDir("slack-desktop-link", { reap: true });

// --- Pure: buildSlackDesktopUrl ---------------------------------------------

function built(body, team = TEAM) {
  return buildSlackDesktopUrl(body, team);
}

function expectUrl(name, body, team, url) {
  const result = built(body, team);
  check(name, result.url === url && !("error" in result), JSON.stringify(result));
}

function expectError(name, body, team = TEAM) {
  const result = built(body, team);
  check(
    name,
    typeof result.error === "string" && result.error && result.error !== "no-team" && !("url" in result),
    JSON.stringify(result),
  );
}

function expectNoTeam(name, body, team) {
  // Called directly: built()'s default would turn an explicit undefined into TACME.
  const result = buildSlackDesktopUrl(body, team);
  check(name, result.error === "no-team" && !("url" in result), JSON.stringify(result));
}

expectUrl("workspace: {} opens the team", {}, TEAM, `slack://open?team=${TEAM}`);
expectUrl("workspace: no team known -> bare slack://open", {}, null, "slack://open");
expectUrl("workspace: a malformed team is dropped, not used", {}, "tacme", "slack://open");
expectUrl("workspace: a user id is not a team", {}, VIEWER, "slack://open");
expectUrl("conversation: team + id", { conversationId: CHANNEL }, TEAM,
  `slack://channel?team=${TEAM}&id=${CHANNEL}`);
expectUrl("message: ts without threadTs -> message only", { conversationId: CHANNEL, ts: REPLY_TS }, TEAM,
  `slack://channel?team=${TEAM}&id=${CHANNEL}&message=${REPLY_TS}`);
expectUrl("thread reply: message=reply, thread_ts=parent",
  { conversationId: CHANNEL, ts: REPLY_TS, threadTs: PARENT_TS }, TEAM, THREAD_REPLY_URL);
expectUrl("thread root: threadTs alone -> message = thread_ts = root",
  { conversationId: CHANNEL, threadTs: PARENT_TS }, TEAM,
  `slack://channel?team=${TEAM}&id=${CHANNEL}&message=${PARENT_TS}&thread_ts=${PARENT_TS}`);
expectUrl("thread root: ts = threadTs",
  { conversationId: CHANNEL, ts: PARENT_TS, threadTs: PARENT_TS }, TEAM,
  `slack://channel?team=${TEAM}&id=${CHANNEL}&message=${PARENT_TS}&thread_ts=${PARENT_TS}`);
expectUrl("DM and group ids are conversations", { conversationId: "DACME" }, TEAM,
  `slack://channel?team=${TEAM}&id=DACME`);
expectUrl("an Enterprise (E…) team is accepted", { conversationId: "GACME" }, "EACME",
  "slack://channel?team=EACME&id=GACME");
expectUrl("file: team + id", { fileId: FILE }, TEAM, `slack://file?team=${TEAM}&id=${FILE}`);
expectUrl("unknown keys are ignored (a body's team never wins)",
  { conversationId: CHANNEL, team: "TEVIL", url: "https://evil.example/", id: "CEVIL" }, TEAM,
  `slack://channel?team=${TEAM}&id=${CHANNEL}`);
{
  const { url } = built({ conversationId: CHANNEL, threadTs: PARENT_TS, ts: REPLY_TS });
  const parsed = new URL(url);
  check(
    "params run team, id, message, thread_ts (whatever the body's key order)",
    JSON.stringify([...parsed.searchParams.keys()]) === JSON.stringify(["team", "id", "message", "thread_ts"]),
    url,
  );
  check("nothing in a deep link is percent-encoded (dots stay dots)", !url.includes("%"), url);
}

expectError("rejects a lowercase conversation id", { conversationId: "cacme" });
expectError("rejects a one-letter conversation id", { conversationId: "C" });
expectError("rejects a conversation id carrying a query", { conversationId: "CACME&id=CEVIL" });
expectError("rejects an empty conversation id", { conversationId: "" });
expectError("rejects a p-form ts", { conversationId: CHANNEL, ts: "p1700000000000200" });
expectError("rejects a 1.2 ts", { conversationId: CHANNEL, ts: "1.2" });
expectError("rejects a short fraction", { conversationId: CHANNEL, ts: "1700000000.0002" });
expectError("rejects an 11-digit seconds field", { conversationId: CHANNEL, ts: "17000000000.000200" });
expectError("rejects a malformed threadTs", { conversationId: CHANNEL, threadTs: "1700000000" });
expectError("rejects ts without a conversation", { ts: REPLY_TS });
expectError("rejects threadTs without a conversation", { threadTs: PARENT_TS });
expectError("rejects a file mixed with a conversation", { fileId: FILE, conversationId: CHANNEL });
expectError("rejects a file mixed with a ts", { fileId: FILE, ts: REPLY_TS });
expectError("rejects a file mixed with a threadTs", { fileId: FILE, threadTs: PARENT_TS });
expectError("rejects a lowercase file id", { fileId: "facme01" });
expectError("rejects a too-short file id", { fileId: "F1" });
expectError("rejects a file id with punctuation", { fileId: "FACME!" });
expectError("rejects a conversation id as a file id", { fileId: CHANNEL });
expectError("rejects a numeric conversationId", { conversationId: 42 });
expectError("rejects a numeric ts", { conversationId: CHANNEL, ts: 1700000000.0002 });
expectError("rejects a null threadTs", { conversationId: CHANNEL, threadTs: null });
expectError("rejects an array fileId", { fileId: [FILE] });
expectError("rejects an object conversationId", { conversationId: { id: CHANNEL } });
expectError("rejects a boolean ts", { conversationId: CHANNEL, ts: true });
expectError("rejects a null body", null);
expectError("rejects an array body", [CHANNEL]);
expectError("rejects a string body", CHANNEL);
expectError("a shape error wins over a missing team", { conversationId: "cacme" }, null);
expectNoTeam("conversation without a team -> no-team", { conversationId: CHANNEL, ts: REPLY_TS }, null);
expectNoTeam("file without a team -> no-team", { fileId: FILE }, undefined);
expectNoTeam("a malformed team counts as none", { conversationId: CHANNEL }, "tacme");
expectNoTeam("a user id counts as no team", { conversationId: CHANNEL }, VIEWER);
expectNoTeam("a too-short team counts as none", { conversationId: CHANNEL }, "T1");

// --- Pure: openSlackDesktopUrl over a fake execFile --------------------------

function fakeExec(behavior) {
  const calls = [];
  const impl = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (behavior) return behavior();
    return { stdout: "", stderr: "" };
  };
  return { impl, calls };
}

const readLog = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};
const logLines = (file) => readLog(file).split("\n").filter(Boolean).map((line) => JSON.parse(line));

{
  const fake = fakeExec();
  const result = await openSlackDesktopUrl(THREAD_REPLY_URL, { enabled: true, execFileImpl: fake.impl });
  check("open: success -> { ok:true }", JSON.stringify(result) === JSON.stringify({ ok: true }), JSON.stringify(result));
  check(
    "open: runs exactly `open <url>` (no shell, no -g) with the 8s timeout",
    fake.calls.length === 1 && fake.calls[0].cmd === "open" &&
      JSON.stringify(fake.calls[0].args) === JSON.stringify([THREAD_REPLY_URL]) &&
      fake.calls[0].opts?.timeout === 8000 && !("shell" in (fake.calls[0].opts || {})),
    JSON.stringify(fake.calls),
  );
}
{
  const fake = fakeExec();
  await openSlackDesktopUrl("slack://open", { enabled: true, execFileImpl: fake.impl, timeoutMs: 1234 });
  check("open: timeoutMs passes through", fake.calls[0]?.opts?.timeout === 1234, JSON.stringify(fake.calls));
}
{
  const fake = fakeExec(() => {
    throw Object.assign(new Error("Command failed: open slack://open\nLSOpenURLsWithRole() failed with error -10814"), {
      code: 1, killed: false, signal: null,
    });
  });
  const result = await openSlackDesktopUrl("slack://open", { enabled: true, execFileImpl: fake.impl });
  check("open: exit 1 (no app claims slack:) -> ok:false, code open_failed",
    result.ok === false && result.code === "open_failed" && result.error === "Slack desktop app isn't available." &&
      !result.pending,
    JSON.stringify(result));
}
{
  const fake = fakeExec(() => {
    throw Object.assign(new Error("spawn open ENOENT"), { code: "ENOENT" });
  });
  const result = await openSlackDesktopUrl("slack://open", { enabled: true, execFileImpl: fake.impl });
  check("open: no `open` binary (ENOENT) -> ok:false", result.ok === false, JSON.stringify(result));
}
{
  const fake = fakeExec(() => {
    throw Object.assign(new Error("Command failed: open slack://open"), { code: null, killed: true, signal: "SIGTERM" });
  });
  const result = await openSlackDesktopUrl("slack://open", { enabled: true, execFileImpl: fake.impl });
  check("open: timeout-killed (cold launch) -> ok:true pending, so the browser doesn't open it twice",
    JSON.stringify(result) === JSON.stringify({ ok: true, pending: true }), JSON.stringify(result));
}
{
  const impl = () => {
    throw new TypeError("synchronous failure");
  };
  let threw = false;
  let result;
  try {
    result = await openSlackDesktopUrl("slack://open", { enabled: true, execFileImpl: impl });
  } catch {
    threw = true;
  }
  check("open: a synchronous execFile throw still resolves ok:false", !threw && result?.ok === false, JSON.stringify(result));
}
{
  const fake = fakeExec();
  const result = await openSlackDesktopUrl("slack://open", { enabled: false, execFileImpl: fake.impl });
  check("open: disabled -> ok:false, code desktop_open_disabled, execFile NOT called",
    result.ok === false && result.code === "desktop_open_disabled" &&
      result.error === "Slack desktop open is off on this instance." && fake.calls.length === 0,
    JSON.stringify({ result, calls: fake.calls }));
}
{
  const fake = fakeExec();
  const result = await openSlackDesktopUrl("slack://open", { execFileImpl: fake.impl });
  check("open: enabled defaults to off", result.ok === false && fake.calls.length === 0, JSON.stringify(result));
}
{
  const logPath = path.join(fixtureRoot, "pure-open.log");
  const fake = fakeExec();
  const first = await openSlackDesktopUrl(THREAD_REPLY_URL, { enabled: true, logPath, execFileImpl: fake.impl });
  const second = await openSlackDesktopUrl("slack://open", { enabled: false, logPath, execFileImpl: fake.impl });
  check("log seam: { ok:true, recorded:true } even when disabled",
    JSON.stringify(first) === JSON.stringify({ ok: true, recorded: true }) &&
      JSON.stringify(second) === JSON.stringify({ ok: true, recorded: true }),
    JSON.stringify({ first, second }));
  check("log seam: exact JSON argv lines, one per open",
    readLog(logPath) === `${JSON.stringify([THREAD_REPLY_URL])}\n${JSON.stringify(["slack://open"])}\n`,
    JSON.stringify(readLog(logPath)));
  check("log seam: execFile NOT called", fake.calls.length === 0, JSON.stringify(fake.calls));
  // Negative self-test for the server section's "nothing recorded" checks: the
  // same reader sees lines this seam wrote, so an empty read there is real.
  check("self-test: the log reader sees recorded lines", logLines(logPath).length === 2, readLog(logPath));
}
{
  const fake = fakeExec();
  const result = await openSlackDesktopUrl("slack://open", {
    logPath: path.join(fixtureRoot, "missing-dir", "open.log"), enabled: true, execFileImpl: fake.impl,
  });
  check("log seam: an unwritable log resolves ok:false, code record_failed, and still runs nothing",
    result.ok === false && result.code === "record_failed" && fake.calls.length === 0, JSON.stringify(result));
}
for (const bad of [
  "https://acme.slack.com/archives/CACME",
  "slack:open",
  "slack://channel?team=TACME&id=CACME;open -a Calculator",
  " slack://open",
  "slack://open\n",
  "slack://open?team=TACME#frag",
  "file:///Applications/Slack.app",
  42,
  null,
]) {
  const logPath = path.join(fixtureRoot, "refused.log");
  const fake = fakeExec();
  const enabledResult = await openSlackDesktopUrl(bad, { enabled: true, execFileImpl: fake.impl });
  const loggedResult = await openSlackDesktopUrl(bad, { logPath, execFileImpl: fake.impl });
  check(`open: refuses ${JSON.stringify(bad)} (neither run nor recorded; code invalid_request)`,
    enabledResult.ok === false && loggedResult.ok === false && fake.calls.length === 0 && !readLog(logPath) &&
      enabledResult.code === "invalid_request" && loggedResult.code === "invalid_request",
    JSON.stringify({ enabledResult, loggedResult }));
}

// --- Server: POST /api/slack/open on an isolated instance -------------------

async function bootMockSlack() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const method = url.pathname.startsWith("/api/") ? url.pathname.slice(5) : "";
    calls.push(method);
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.end(JSON.stringify({ ok: false, error: "invalid_auth" }));
      return;
    }
    if (method === "auth.test") {
      res.setHeader("x-oauth-scopes", "channels:history,channels:read");
      res.end(JSON.stringify({
        ok: true, url: "https://acme.slack.com/", team: "Acme", team_id: TEAM, user: "ada", user_id: VIEWER,
      }));
      return;
    }
    res.end(JSON.stringify({ ok: false, error: "unknown_method" }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    total: () => calls.length,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const openLog = path.join(fixtureRoot, "slack-open.log");
for (const dir of ["app", "reports", "workspaces"]) fs.mkdirSync(path.join(fixtureRoot, dir));

async function post(port, { body, contentType = "application/json" } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/slack/open`, {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "content-type": contentType }, body }),
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* reported through `text` */
  }
  return { status: response.status, json, text, headers: { "cache-control": response.headers.get("cache-control") } };
}
const postJson = (port, value) => post(port, { body: JSON.stringify(value) });

let mock = null;
let harness = null;
try {
  mock = await bootMockSlack();
  harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_NOTIF: "0",
      REPORT_VIEWER_NOTIF_OS: "0",
      REPORT_VIEWER_TASKS: "0",
      // The notification reader's recovery floor runs even with NOTIF=0 and
      // would call auth.test in the background: off, so the "never calls
      // Slack" checks can't race it and boot 3's team comes only from the
      // persisted identity.
      REPORT_VIEWER_SLACK_NOTIF_RECOVERY: "0",
      REPORT_VIEWER_SLACK_API_BASE: mock.baseUrl,
      REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG: openLog,
      SCRIPTORIUM_DEFAULT_PROJECT_DIR: path.join(fixtureRoot, "app"),
      REPORTS_DIR: path.join(fixtureRoot, "reports"),
      REPORT_VIEWER_WORKSPACES_DIR: path.join(fixtureRoot, "workspaces"),
    },
  });
  const { port } = harness;

  // Boot 1: no Slack credentials (bootProbeServer blanks them).
  for (const [name, request] of [
    ["text/plain", { body: JSON.stringify({ conversationId: CHANNEL }), contentType: "text/plain" }],
    ["form-urlencoded", { body: `conversationId=${CHANNEL}`, contentType: "application/x-www-form-urlencoded" }],
    ["a JSON array", { body: JSON.stringify([{ conversationId: CHANNEL }]) }],
    ["a body-less POST", {}],
  ]) {
    const answer = await post(port, request);
    // The HTTP kit's envelope (4.5b): jsonOnly() before the handler, or the
    // handler's own refusal of a JSON body that is not an object.
    check(`415 json-required for ${name}`,
      answer.status === 415 && answer.json?.ok === false && answer.json?.code === "json-required" &&
        answer.json?.error === "Send the request as JSON.",
      `${answer.status} ${answer.text}`);
  }
  for (const [name, body] of [
    ["a lowercase conversation id", { conversationId: "cacme" }],
    ["a p-form ts", { conversationId: CHANNEL, ts: "p1700000000000200" }],
    ["a bad file id", { fileId: "XACME" }],
    ["ts without a conversation", { ts: REPLY_TS }],
    ["a numeric conversationId", { conversationId: 42 }],
    ["a file mixed with a conversation", { fileId: FILE, conversationId: CHANNEL }],
  ]) {
    const answer = await postJson(port, body);
    check(`400 invalid_request for ${name}`,
      answer.status === 400 && answer.json?.ok === false && answer.json?.code === "invalid_request" &&
        typeof answer.json?.error === "string" && answer.json.error !== "",
      `${answer.status} ${answer.text}`);
  }
  check("nothing recorded for any refused request", logLines(openLog).length === 0, readLog(openLog));

  for (const [name, body] of [
    ["a message", { conversationId: CHANNEL, ts: REPLY_TS, threadTs: PARENT_TS }],
    ["a file", { fileId: FILE }],
  ]) {
    const answer = await postJson(port, body);
    check(`no Slack identity: ${name} -> 200 ok:false not_configured "Slack isn't connected."`,
      answer.status === 200 && answer.json?.ok === false && answer.json?.code === "not_configured" &&
        answer.json?.error === "Slack isn't connected.",
      `${answer.status} ${answer.text}`);
  }
  check("no Slack identity: nothing recorded", logLines(openLog).length === 0, readLog(openLog));
  {
    const answer = await postJson(port, {});
    check("no Slack identity: {} still opens the app (bare slack://open)",
      answer.status === 200 && answer.json?.ok === true && answer.json?.recorded === true &&
        JSON.stringify(logLines(openLog).at(-1)) === JSON.stringify(["slack://open"]),
      `${answer.text} ${readLog(openLog)}`);
  }

  // Boot 2: a token; the Messages status read (auth.test at the mock) fills the
  // status cache with team TACME.
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  const status = await fetch(`http://127.0.0.1:${port}/api/slack/messages/status`).then((r) => r.json());
  check("fixture: the status read learned team TACME from the mock", status?.workspace?.id === TEAM, JSON.stringify(status));
  {
    const callsBefore = mock.total();
    const before = logLines(openLog).length;
    const answer = await postJson(port, { team: "TEVIL", threadTs: PARENT_TS, ts: REPLY_TS, conversationId: CHANNEL });
    const lines = logLines(openLog);
    check("thread reply: ok:true recorded, the exact argv (the body's team ignored)",
      answer.status === 200 && answer.json?.ok === true && answer.json?.recorded === true &&
        lines.length === before + 1 && JSON.stringify(lines.at(-1)) === JSON.stringify([THREAD_REPLY_URL]),
      `${answer.text} ${JSON.stringify(lines.at(-1))}`);
    check("the answer never echoes the deep link", !answer.text.includes("slack://"), answer.text);
    check("the route never calls Slack itself", mock.total() === callsBefore,
      `${callsBefore} -> ${mock.total()} mock calls`);
  }
  for (const [name, body, url] of [
    ["file", { fileId: FILE }, `slack://file?team=${TEAM}&id=${FILE}`],
    ["workspace", {}, `slack://open?team=${TEAM}`],
    ["conversation", { conversationId: "DACME" }, `slack://channel?team=${TEAM}&id=DACME`],
  ]) {
    const answer = await postJson(port, body);
    check(`${name}: recorded ${url}`,
      answer.json?.ok === true && JSON.stringify(logLines(openLog).at(-1)) === JSON.stringify([url]),
      `${answer.text} ${JSON.stringify(logLines(openLog).at(-1))}`);
  }

  // Boot 3: same token, no status read yet (a notification click right after a
  // restart): the persisted activity identity names the team, with no auth.test.
  await harness.restart({ SLACK_API_TOKEN: TOKEN });
  {
    const callsBefore = mock.total();
    const answer = await postJson(port, { conversationId: CHANNEL, ts: REPLY_TS, threadTs: PARENT_TS });
    check("after a restart: the persisted activity identity supplies the team",
      answer.json?.ok === true && JSON.stringify(logLines(openLog).at(-1)) === JSON.stringify([THREAD_REPLY_URL]),
      `${answer.text} ${JSON.stringify(logLines(openLog).at(-1))}`);
    check("after a restart: the route still calls no Slack method", mock.total() === callsBefore,
      `${callsBefore} -> ${mock.total()} mock calls`);
  }

  // Boot 4: the token is gone; the persisted identity alone is no connection.
  await harness.restart({ SLACK_API_TOKEN: "" });
  {
    const before = logLines(openLog).length;
    const answer = await postJson(port, { conversationId: CHANNEL });
    check("token removed: the persisted identity alone -> \"Slack isn't connected.\"",
      answer.json?.ok === false && answer.json?.error === "Slack isn't connected." && logLines(openLog).length === before,
      answer.text);
  }

  // Boot 5: no log seam and the flag on, so the route is the desktopOpen
  // feature's (3.20b), off on any isolated instance (its guard, the flag
  // notwithstanding): the host's feature stub. A recording
  // `open` shim leads PATH: should the gate ever regress, the server's
  // execFile("open") records here instead of launching Slack.app.
  const shimDir = path.join(fixtureRoot, "bin");
  const shimLog = path.join(fixtureRoot, "open-shim.log");
  const shimPath = `${shimDir}${path.delimiter}${process.env.PATH || ""}`;
  fs.mkdirSync(shimDir);
  fs.writeFileSync(
    path.join(shimDir, "open"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${shimLog}'\n`,
    { mode: 0o755 },
  );
  // Self-tests, neither of which can reach the real `open`: the shim records
  // when run by its absolute path, and PATH resolves `open` to it.
  execFileSync(path.join(shimDir, "open"), ["shim-self-test"]);
  const shimRecords = readLog(shimLog) === "shim-self-test\n";
  const resolved = execFileSync("/bin/sh", ["-c", "command -v open"], {
    env: { ...process.env, PATH: shimPath },
    encoding: "utf8",
  }).trim();
  const shimLeadsPath = resolved === path.join(shimDir, "open");
  check("self-test: the open shim records and leads PATH", shimRecords && shimLeadsPath,
    `${JSON.stringify(readLog(shimLog))} ${resolved}`);
  if (shimRecords && shimLeadsPath) {
    fs.writeFileSync(shimLog, "");
    await harness.restart({
      SLACK_API_TOKEN: "", REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG: "", REPORT_VIEWER_SLACK_DESKTOP_OPEN: "1", PATH: shimPath,
    });
    const before = logLines(openLog).length;
    const answer = await postJson(port, {});
    check("no log seam, the flag on: an isolated instance answers the 503 plugin_feature_disabled stub (desktopOpen off by its guard)",
      answer.status === 503 && answer.json?.ok === false &&
        answer.json?.error?.code === "plugin_feature_disabled" && answer.json.error.plugin === "slack" &&
        answer.json.error.feature === "desktopOpen" && String(answer.json.error.reason).startsWith("guard: ") &&
        answer.headers?.["cache-control"] === "no-store",
      `${answer.status} ${answer.text}`);
    check("no log seam: `open` never ran and nothing was recorded",
      !readLog(shimLog).includes("slack:") && logLines(openLog).length === before,
      `${JSON.stringify(readLog(shimLog))} ${readLog(openLog)}`);
  }
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  await harness?.shutdown();
  await mock?.close();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
}
finish("probe-slack-desktop-link");
