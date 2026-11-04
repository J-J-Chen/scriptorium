#!/usr/bin/env node
// Regression probe: the request runner must treat the root integration checkout
// as merge-only. A dirty checkout (including an untracked source file) blocks
// before a worktree or agent is created, and reports the exact paths so the user
// can resolve their own WIP safely.
//
// The console's flag (REPORT_VIEWER_REQUESTS=1, phase 0 increment 0.9) is the
// plugin host's to read (the requests manifest, phase 3 increment 3.17):
// setupRequests and register() never read it. This probe calls setupRequests
// directly, never through the host and never loading config.js, and a source
// check pins that neither module reads such a flag. The one place requests.js
// names it is the merge gate's boot-health override: the candidate tree boots
// with the console on, as the owner's restart will. That gate boots it through childEnv
// (config/child-env.js, purpose server-boot, phase 2 increment 2.4a) as a
// probe instance (SCRIPTORIUM_MODE=probe): the race run's gate server below
// resolves its mode with this checkout's real config.js, serves it on
// /api/config as server.js does, runs config.js's real commitBoot (the step
// that would import credentials into secrets.json) and records what it got.
//
// The console runs with maxMergeRetries: 0 (register() passes the row's
// value; phase 2 increment 2.4b: its zeroMeans "value" makes 0 settable, where
// `Number(x) || 2` read it as 2): a merge that fails for any reason but a dirty
// root fails its request at once, with no automatic re-run.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { check, finish, requireNeeds, scaledMs, tmpDir } from "../../../scripts/probe-lib.mjs";

// git on PATH (each case drives a real repo): a SKIP without it, never a FAIL.
requireNeeds(["git"]);

const root = tmpDir("requests-clean-main");
// State deliberately lives outside the tiny fixture repo. The real app's
// `.logs/` state is gitignored; keeping test state external makes the only
// untracked path under inspection the source file this probe created. Reaped:
// the fake agent and the merge gate's boot-health server run under it.
const stateDir = tmpDir("requests-clean-main-state", { reap: true });
const worktreesRoot = path.join(stateDir, "worktrees");

const agentReady = path.join(stateDir, "agent-ready");
const agentRelease = path.join(stateDir, "agent-release");
// The prompt the agent got on stdin (the race run's: the only one that starts).
const agentPrompt = path.join(stateDir, "agent-prompt");
// What the merge gate's boot-health server got (its fake server.js below).
const gateEnvFile = path.join(stateDir, "gate-env.json");
// Every child env is childEnv's, built on config/env.js rawEnv(): with no
// config.js loaded in this process that is process.env as the spawn finds it.
process.env.PROBE_REQUEST_AGENT_READY = agentReady;
process.env.PROBE_REQUEST_AGENT_RELEASE = agentRelease;
process.env.PROBE_REQUEST_AGENT_PROMPT = agentPrompt;
process.env.PROBE_REQUEST_GATE_ENV = gateEnvFile;

// The temp dirs above exist before the try below: a module that fails to load
// must not leave them behind.
const { requestAgentServerRule, setupRequests } = await import("../server/requests.js").catch((error) => {
  for (const dir of [root, stateDir]) fs.rmSync(dir, { recursive: true, force: true });
  throw error;
});

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRequest(port, id) {
  const deadline = Date.now() + scaledMs(5000);
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:${port}/api/requests/${id}`);
    const payload = await response.json();
    if (payload.request?.status === "failed") return payload.request;
    await sleep(25);
  }
  throw new Error(`request ${id} did not become blocked`);
}

async function waitForPath(file) {
  const deadline = Date.now() + scaledMs(5000);
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${file}`);
}

async function createRequest(port, title) {
  const response = await fetch(`http://127.0.0.1:${port}/api/requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, body: "Probe request", kind: "feature" }),
  });
  const payload = await response.json();
  if (response.status !== 201 || !payload.request?.id) {
    throw new Error(`create request failed: ${response.status} ${JSON.stringify(payload)}`);
  }
  return waitForRequest(port, payload.request.id);
}

let server;
try {
  // setupRequests mounts and runs the console below with no flag at all: the
  // plugin host decides whether register() runs.
  {
    const strip = (text) => text.replace(/\/\/[^\n]*/g, "");
    const requestsSource = strip(fs.readFileSync(new URL("../server/requests.js", import.meta.url), "utf8"));
    const registerSource = strip(fs.readFileSync(new URL("../server/index.js", import.meta.url), "utf8"));
    // Reads only: the boot-health gate's `REPORT_VIEWER_REQUESTS: "1"`
    // override (an object key it hands its child) is no read.
    const flagRead =
      /\benv(?:\.|\[\s*["'])(?:REPORT_VIEWER|SCRIPTORIUM)_REQUESTS\b|\breadEnv\(\s*["']REQUESTS["']|\bREQUESTS_ENABLED\b|\brequestsEnabled\b|"integrations\.requests\.enabled"/;
    check(
      "requests.js and register() read no console flag (env.REPORT_VIEWER_/SCRIPTORIUM_REQUESTS, readEnv, REQUESTS_ENABLED, requestsEnabled, the row)",
      !flagRead.test(requestsSource) && !flagRead.test(registerSource),
    );
    check(
      "register() mounts its REQUESTS_TEST seam only when the requests.testSeam row is on",
      /const testSeam = readRow\("requests\.testSeam"\);/.test(registerSource) &&
        /if\s*\(\s*testSeam\s*\)\s*ctx\.router\.get\("\/api\/requests\/_test\/boot-id"/.test(registerSource),
    );
  }
  fs.mkdirSync(stateDir, { recursive: true });
  git(["init", "-b", "main"]);
  git(["config", "user.email", "probe@example.test"]);
  git(["config", "user.name", "Probe"]);
  fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
  // A minimal boot-health server lets the race test reach the real merge gate
  // without copying the whole application into this intentionally tiny repo.
  // It records the env the gate launched it with (before config.js folds
  // aliases into it), then loads THIS checkout's config.js under that env:
  // the instance mode it resolves is served on /api/config in server.js's
  // `instance` shape (the gate's health fetch), and config.js's commitBoot
  // runs as server.js runs it after its lock (the secrets.json import step).
  // On the gate's /api/config fetch it records what it served and whether a
  // secrets.json sat in its state dir. Writes land only in that state dir
  // (the gate's .gate-state/<uuid>) and the record file.
  const configUrl = new URL("../../../config.js", import.meta.url).href;
  fs.writeFileSync(
    path.join(root, "server.js"),
    `"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const record = process.env.PROBE_REQUEST_GATE_ENV;
const launched = {
  requests: process.env.REPORT_VIEWER_REQUESTS ?? null,
  mode: process.env.SCRIPTORIUM_MODE ?? null,
  legacyMode: process.env.REPORT_VIEWER_MODE ?? null,
  stateDir: process.env.SCRIPTORIUM_STATE_DIR ?? null,
  apiAuth: process.env.SCRIPTORIUM_API_AUTH ?? null,
};
const quiet = { log() {}, warn() {}, error() {} };
import(${JSON.stringify(configUrl)}).then(
  (config) => {
    let secretsImport;
    try {
      const { secrets } = config.commitBoot({ log: quiet });
      secretsImport = { imported: secrets.imported, skipped: secrets.skipped };
    } catch (error) {
      secretsImport = { error: String(error && error.message || error) };
    }
    return {
      instance: { mode: config.INSTANCE_MODE, source: config.INSTANCE_MODE_SOURCE, reason: config.INSTANCE_MODE_REASON },
      stateDir: config.STATE_DIR,
      secretsImport,
    };
  },
  (error) => ({ error: String(error && error.message || error) }),
).then((boot) => {
  http.createServer((req, res) => {
    // The tree's requests plugin as the gate reads it (PROBE_REQUEST_GATE_PLUGIN: on unless a case says).
    const body = req.url === "/api/config"
      ? { instance: boot.instance || null, plugins: [{ id: "requests", state: process.env.PROBE_REQUEST_GATE_PLUGIN || "on" }] }
      : {};
    if (record && req.url === "/api/config") {
      const secretsFile = boot.stateDir ? path.join(boot.stateDir, "secrets.json") : null;
      // The token the ping sent against the one commitBoot wrote (only whether
      // they match is recorded, never the token).
      let fileToken = null;
      try {
        fileToken = /x-scriptorium-token:[ \t]*([0-9a-f]{64})/i.exec(fs.readFileSync(path.join(boot.stateDir, "api-token.header"), "utf8"))?.[1] ?? null;
      } catch {}
      const sentToken = req.headers["x-scriptorium-token"] ?? null;
      fs.writeFileSync(record, JSON.stringify({
        launched,
        served: body,
        token: { sent: sentToken !== null, file: fileToken !== null, match: sentToken !== null && sentToken === fileToken },
        stateDir: boot.stateDir || null,
        secretsFileAtServe: secretsFile ? fs.existsSync(secretsFile) : null,
        secretsImport: boot.secretsImport || null,
        error: boot.error || null,
      }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }).listen(Number(process.env.PORT || 0), "127.0.0.1");
});
`,
  );
  git(["add", "tracked.txt", "server.js"]);
  git(["commit", "-m", "base"]);

  const claudeBin = path.join(stateDir, "fake-claude");
  fs.writeFileSync(
    claudeBin,
    [
      "#!/bin/sh",
      'cat > "$PROBE_REQUEST_AGENT_PROMPT"',
      'touch "$PROBE_REQUEST_AGENT_READY"',
      'while [ ! -e "$PROBE_REQUEST_AGENT_RELEASE" ]; do sleep 0.02; done',
      'printf "feature\\n" > feature.txt',
      "git add feature.txt",
      'git commit -m "feature" >/dev/null',
      "printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\",\"result\":\"{\\\"status\\\":\\\"completed\\\",\\\"summary\\\":\\\"probe feature\\\",\\\"filesTouched\\\":[\\\"feature.txt\\\"]}\",\"is_error\":false}'",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );

  const app = express();
  app.use(express.json());
  setupRequests({
    app,
    rootDir: root,
    stateDir,
    worktreesRoot,
    claudeBin,
    // Not the primary (config.js instance mode): no Restart, no boot reconcile.
    isPrimary: false,
    livePort: 1,
    // This server's own port, as the agent prompt names it.
    currentPort: 2,
    maxMergeRetries: 0,
  });
  server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    instance.once("error", reject);
  });
  const { port } = server.address();

  fs.writeFileSync(path.join(root, "new-source.mjs"), "export const value = 1;\n");
  const untracked = await createRequest(port, "untracked main guard");
  const untrackedDetail = untracked.thread.at(-1)?.text || "";
  check(
    "untracked root file blocks before an agent run",
    untracked.runs.length === 0 && /Untracked: new-source\.mjs\./.test(untrackedDetail),
    untrackedDetail,
  );
  check(
    "untracked-root block explains the worktree policy",
    /main is merge-only/.test(untrackedDetail) && /git stash -u/.test(untrackedDetail),
  );
  check("untracked-root block creates no request worktree", !fs.existsSync(worktreesRoot));

  fs.rmSync(path.join(root, "new-source.mjs"));
  fs.writeFileSync(path.join(root, "tracked.txt"), "local WIP\n");
  const tracked = await createRequest(port, "tracked main guard");
  const trackedDetail = tracked.thread.at(-1)?.text || "";
  check(
    "tracked root edit blocks before an agent run",
    tracked.runs.length === 0 && /Modified\/staged: tracked\.txt\./.test(trackedDetail),
    trackedDetail,
  );
  check("tracked-root block names the integration branch", /main integration checkout/.test(trackedDetail));

  // Restore a clean integration checkout, let a fake agent finish its worktree
  // commit, then introduce WIP during the run. This exercises the SECOND gate
  // immediately before merge: no request may silently land over new root WIP.
  fs.writeFileSync(path.join(root, "tracked.txt"), "base\n");
  const raceCreate = await fetch(`http://127.0.0.1:${port}/api/requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "merge-race main guard", body: "Probe merge gate", kind: "feature" }),
  });
  const racePayload = await raceCreate.json();
  if (raceCreate.status !== 201 || !racePayload.request?.id) {
    throw new Error(`race request failed to start: ${raceCreate.status} ${JSON.stringify(racePayload)}`);
  }
  await waitForPath(agentReady);
  fs.writeFileSync(path.join(root, "race-wip.mjs"), "export const wip = true;\n");
  fs.writeFileSync(agentRelease, "go\n");
  const race = await waitForRequest(port, racePayload.request.id);
  const raceDetail = race.thread.at(-1)?.text || "";
  check(
    "merge gate blocks WIP introduced after a request starts",
    race.runs.length === 1 && /Untracked: race-wip\.mjs\./.test(raceDetail),
    raceDetail,
  );
  check("merge gate leaves the feature commit out of main", !fs.existsSync(path.join(root, "feature.txt")));
  // The race run passed its gates before the merge guard stopped it. Its
  // boot-health server got the console on even though this process has the
  // flag off (the gate boots the tree as the owner's restart will, so a
  // setupRequests that throws at load fails there, not in the live server),
  // and booted as a probe instance (2.4a: SCRIPTORIUM_MODE=probe through
  // childEnv purpose server-boot; the dev-era REPORT_VIEWER_MODE is gone,
  // stripped like every inherited prefixed name).
  {
    let gateEnv = null;
    try {
      gateEnv = JSON.parse(fs.readFileSync(gateEnvFile, "utf8"));
    } catch {}
    const launched = gateEnv?.launched ?? {};
    check(
      "the merge gate's boot-health server boots the tree with the console on as a probe instance with the primary's API auth (REPORT_VIEWER_REQUESTS=1, SCRIPTORIUM_MODE=probe, SCRIPTORIUM_API_AUTH=report, no REPORT_VIEWER_MODE)",
      launched.requests === "1" && launched.mode === "probe" && launched.apiAuth === "report" && launched.legacyMode === null,
      gateEnv ? JSON.stringify({ requests: launched.requests, mode: launched.mode, apiAuth: launched.apiAuth, legacyMode: launched.legacyMode }) : "no record",
    );
    check(
      "the boot-health ping sends the child's own API token header (its state dir's api-token.header)",
      gateEnv?.token?.sent === true && gateEnv?.token?.file === true && gateEnv?.token?.match === true,
      JSON.stringify(gateEnv?.token ?? null),
    );
    check(
      "the boot-health child's /api/config reports instance.mode probe (config.js resolved it from the gate's env)",
      gateEnv?.error === null &&
        gateEnv?.served?.instance?.mode === "probe" &&
        gateEnv?.served?.instance?.source === "env",
      gateEnv ? JSON.stringify({ served: gateEnv.served, error: gateEnv.error }) : "no record",
    );
    const gateStatePattern = /[\\/]req-[^\\/]+[\\/]\.gate-state[\\/][0-9a-f-]{36}$/;
    check(
      "the boot-health child's state dir is <request worktree>/.gate-state/<uuid> under this probe's worktrees root",
      typeof launched.stateDir === "string" &&
        launched.stateDir.startsWith(worktreesRoot + path.sep) &&
        gateStatePattern.test(launched.stateDir) &&
        typeof gateEnv?.stateDir === "string" &&
        gateStatePattern.test(gateEnv.stateDir),
      gateEnv ? JSON.stringify({ launched: launched.stateDir, resolved: gateEnv.stateDir }) : "no record",
    );
    // commitBoot ran in the child before it served: its one-time import is
    // the only boot step that writes secrets.json, and a probe instance skips
    // it (config/secrets.js, step 2).
    check(
      "the boot-health child writes no secrets.json into its .gate-state/<uuid> (commitBoot's import skipped: not the primary instance)",
      gateEnv?.secretsFileAtServe === false &&
        gateEnv?.secretsImport?.imported === false &&
        gateEnv?.secretsImport?.skipped === "not the primary instance",
      gateEnv
        ? JSON.stringify({ secretsFileAtServe: gateEnv.secretsFileAtServe, secretsImport: gateEnv.secretsImport })
        : "no record",
    );
    const secretsFiles = [];
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === ".git" || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === "secrets.json") secretsFiles.push(full);
      }
    };
    walk(worktreesRoot);
    check(
      "after the gate its .gate-state/<uuid> is gone and no secrets.json sits anywhere under the request worktrees",
      typeof launched.stateDir === "string" && !fs.existsSync(launched.stateDir) && secretsFiles.length === 0,
      JSON.stringify({ stateDir: launched.stateDir, secretsFiles }),
    );
  }

  // The agent prompt's never-drive rule (phase 1 increment 1.3): the primary
  // names its own port; a non-primary names the primary's AND its own, never
  // itself as the primary. Pure, then what this non-primary's agent got.
  check(
    "requestAgentServerRule: the primary names its own port as the primary",
    requestAgentServerRule({ isPrimary: true, livePort: 3777, currentPort: 3777 }) ===
      "NEVER start or drive the primary server on port 3777",
  );
  check(
    "requestAgentServerRule: a non-primary (or an unwired caller) names the primary's port and its own",
    requestAgentServerRule({ isPrimary: false, livePort: 3777, currentPort: 4100 }) ===
      "NEVER start or drive the primary server (port 3777) or this server on port 4100" &&
      requestAgentServerRule({ livePort: 3777, currentPort: 4100 }) ===
        requestAgentServerRule({ isPrimary: false, livePort: 3777, currentPort: 4100 }),
  );
  const prompt = fs.existsSync(agentPrompt) ? fs.readFileSync(agentPrompt, "utf8") : "";
  check(
    "a non-primary's agent prompt names the primary's port and its own, never itself as the primary",
    prompt.includes("NEVER start or drive the primary server (port 1) or this server on port 2; if you") &&
      !prompt.includes("primary server on port 2"),
    prompt.slice(0, 400),
  );

  // maxMergeRetries: 0: a root pre-merge-commit hook
  // that refuses makes the merge itself fail, past the clean-root preflight,
  // and the request fails at once instead of re-running. After the prompt and
  // gate-env checks: this run rewrites both files.
  {
    fs.rmSync(path.join(root, "race-wip.mjs"));
    const hook = path.join(root, ".git", "hooks", "pre-merge-commit");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\necho "probe: merge refused" >&2\nexit 1\n', { mode: 0o755 });
    try {
      const refused = await createRequest(port, "refused merge, zero retries");
      const last = refused.thread.at(-1)?.text || "";
      check(
        "maxMergeRetries 0: a failed merge (not a dirty root) fails the request with no automatic re-run",
        refused.runs.length === 1 && refused.runs[0].status === "failed" && !refused.mergeRetries &&
          /^Merge failed: [\s\S]*probe: merge refused/.test(last) &&
          !refused.thread.some((entry) => /Re-running automatically/.test(entry.text || "")),
        last.slice(0, 400),
      );
    } finally {
      fs.rmSync(hook, { force: true });
      // The refused merge leaves the root mid-merge.
      try {
        git(["merge", "--abort"]);
      } catch {}
    }
  }

  // The gate boots the tree with the console on and refuses it unless its
  // requests plugin comes up on: the plugin host catches a register() that
  // throws and boots on, so a 200 from /api/config alone would merge a tree
  // whose console (and its Restart button) the next restart loses.
  {
    process.env.PROBE_REQUEST_GATE_PLUGIN = "failed";
    try {
      const refused = await createRequest(port, "gate: requests plugin failed");
      const last = refused.thread.at(-1)?.text || "";
      check(
        "the merge gate refuses a tree whose requests plugin is not on at boot (/api/config plugins: failed)",
        refused.runs.length === 1 && refused.runs[0].status === "failed" &&
          /Implementation failed its checks:\s*The requests plugin is failed at boot/.test(last) &&
          !fs.existsSync(path.join(root, "feature.txt")),
        last.slice(0, 300),
      );
    } finally {
      delete process.env.PROBE_REQUEST_GATE_PLUGIN;
    }
  }

  // The HTTP kit's envelope (4.5b): each refusal is {ok: false, code, error},
  // its status and text as before, no-store; a missing request is
  // request-not-found on every route (DELETE's code), the two 400s' codes new.
  // None of these writes: every refusal comes before a record is read or made.
  {
    const ask = async (urlPath, { method = "POST", body, json = true } = {}) => {
      const response = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: json ? { "content-type": "application/json" } : { "content-type": "text/plain" },
        body: body === undefined ? undefined : json ? JSON.stringify(body) : String(body),
      });
      return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json().catch(() => null) };
    };
    const missing = { ok: false, code: "request-not-found", error: "Request not found." };
    const answers = {
      get: await ask("/api/requests/req_probe_missing", { method: "GET" }),
      message: await ask("/api/requests/req_probe_missing/message", { body: { text: "hello" } }),
      cancel: await ask("/api/requests/req_probe_missing/cancel", { body: {} }),
      complete: await ask("/api/requests/req_probe_missing/complete", { body: {} }),
      retry: await ask("/api/requests/req_probe_missing/retry", { body: {} }),
    };
    check(
      "envelope: a missing request is 404 {ok:false, code:request-not-found, error:\"Request not found.\"} on GET, message, cancel, complete and retry, no-store",
      Object.values(answers).every((a) => a.status === 404 && JSON.stringify(a.body) === JSON.stringify(missing) && a.cache === "no-store"),
      JSON.stringify(answers),
    );
    // An :id that is not a request id never reads outside the requests dir: a
    // request-shaped decoy beside it stays not found.
    const decoy = path.join(stateDir, "decoy-request.json");
    fs.writeFileSync(decoy, JSON.stringify({ id: "decoy-request", title: "decoy", status: "done" }));
    const traversal = await ask("/api/requests/..%2Fdecoy-request", { method: "GET" });
    fs.rmSync(decoy, { force: true });
    check(
      "a traversal :id (..%2Fdecoy-request) is 404 request-not-found, the decoy beside the requests dir unread",
      traversal.status === 404 && JSON.stringify(traversal.body) === JSON.stringify(missing),
      JSON.stringify(traversal),
    );
    const listedBefore = (await (await fetch(`http://127.0.0.1:${port}/api/requests`)).json()).requests.length;
    const noTitle = await ask("/api/requests", { body: { title: "  ", body: "x" } });
    const noText = await ask(`/api/requests/${untracked.id}/message`, { body: { text: " " } });
    const listedAfter = (await (await fetch(`http://127.0.0.1:${port}/api/requests`)).json()).requests.length;
    check(
      "envelope: the 400s keep their text and gain title_required / message_required, and create nothing",
      noTitle.status === 400 && JSON.stringify(noTitle.body) === JSON.stringify({ ok: false, code: "title_required", error: "A title is required." }) &&
        noText.status === 400 && JSON.stringify(noText.body) === JSON.stringify({ ok: false, code: "message_required", error: "Message text is required." }) &&
        listedAfter === listedBefore,
      JSON.stringify({ noTitle, noText, listedBefore, listedAfter }),
    );
    const plain = await ask("/api/requests/req_probe_missing", { method: "DELETE", body: "{}", json: false });
    const gone = await ask("/api/requests/req_probe_missing", { method: "DELETE", body: {} });
    check(
      "envelope: DELETE's jsonOnly gate answers text/plain 415 json-required (its text kept); a JSON DELETE of a missing request is 404 request-not-found",
      plain.status === 415 && JSON.stringify(plain.body) === JSON.stringify({ ok: false, error: "Send the request as JSON.", code: "json-required" }) &&
        plain.cache === "no-store" && gone.status === 404 && gone.body?.ok === false && gone.body?.code === "request-not-found" &&
        gone.body?.error === "Request not found.",
      JSON.stringify({ plain, gone }),
    );
  }

  // The Restart button's route is core's (server.js mounts createRestartRoute
  // whatever this plugin's state, phase 3 increment 3.17): setupRequests
  // mounts none.
  {
    const response = await fetch(`http://127.0.0.1:${port}/api/server/restart`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    check("setupRequests mounts no POST /api/server/restart (core's route)", response.status === 404, String(response.status));
  }
} catch (error) {
  check("probe ran to completion", false, error.message);
} finally {
  await new Promise((resolve) => server?.close(resolve) || resolve());
  fs.rmSync(root, { recursive: true, force: true });
  // Backstop (Hard rule): a fake-claude child may still be spinning under our
  // unique state dir — requests.js spawns `<stateDir>/fake-claude` in its own
  // process group, so it survives the server close. pkill -f <stateDir> matches
  // its command line; its `sleep 0.02` child exits on its own within 20ms.
  await new Promise((resolve) => {
    const pkill = spawn("pkill", ["-f", stateDir], { stdio: "ignore" });
    pkill.on("exit", resolve);
    pkill.on("error", resolve);
  });
  fs.rmSync(stateDir, { recursive: true, force: true });
}

finish("probe-requests-clean-main");
