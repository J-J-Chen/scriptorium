#!/usr/bin/env node
// Regression probe: the requests plugin's shutdown quiesce (phase 3 increment
// 3.17: an onStop, where server.js ran it as its "requests quiesce" lifecycle
// entry). On SIGTERM the plugin parks every new root-checkout git step and
// the exit awaits the ones running (a merge's `git merge --no-ff` on main must
// never be killed half-way), bounded by the shutdown cap.
//
// The server boots from a copy of this checkout under the probe's temp dir
// (its REPO_ROOT, so the request's git steps run on the copy's own repo, never
// this one), with a `git` shim first on its PATH that holds `git status` (the
// run's first step, the clean-root preflight) while armed.
//   A: SIGTERM while the preflight is held: the process waits past the
//      straggler sweep, exits through `closed` once the held git finishes
//      (git was not killed), and no later step (the worktree add, the agent)
//      ever starts.
//   B: never released: the exit is the shutdown cap's (`exit=cap`), not a hang.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { bootProbeServer, check, finish, requireNeeds, sleep, tmpDir } from "../../../scripts/probe-lib.mjs";

// git on PATH (each case drives a real repo): a SKIP without it, never a FAIL.
requireNeeds(["git"]);

const CHECKOUT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const SHUTDOWN_CAP_MS = 1500;
const rv = tmpDir("requests-quiesce", { reap: true });
const repo = path.join(rv, "repo");
const bin = path.join(rv, "bin");
const at = (name) => path.join(rv, name);

// The checkout's files as the working tree has them (tracked and new, never
// ignored ones), minus what the server never loads; public/, scripts/ and
// node_modules are links (only module dirs must be real: REPO_ROOT is a realpath).
const LINKED = ["node_modules", "public", "scripts"];
const SKIPPED = new Set([...LINKED, "docs", "test", "cloudflare", ".github"]);
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: CHECKOUT, encoding: "utf8" })
  .split("\0").filter((file) => file && !SKIPPED.has(file.split("/")[0]) && fs.existsSync(path.join(CHECKOUT, file)));
for (const file of files) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.copyFileSync(path.join(CHECKOUT, file), path.join(repo, file));
}
for (const name of LINKED) fs.symlinkSync(path.join(CHECKOUT, name), path.join(repo, name));
const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
git(["init", "-q", "-b", "main"]);
fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), `${LINKED.map((name) => `/${name}`).join("\n")}\n`);
git(["add", "-A"]);
git(["-c", "user.email=probe@example.test", "-c", "user.name=Probe", "commit", "-q", "-m", "fixture"]);

// The shim: `git status` waits while hold.armed exists (hold.waiting names
// the dir it runs in), until hold.release (15s at most), then runs the real
// git and leaves hold.done.
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "git"), [
  "#!/bin/sh",
  `if [ "$1" = "status" ] && [ -e ${JSON.stringify(at("hold.armed"))} ]; then`,
  `  pwd -P > ${JSON.stringify(at("hold.waiting"))}`,
  "  i=0",
  `  while [ ! -e ${JSON.stringify(at("hold.release"))} ] && [ $i -lt 1500 ]; do sleep 0.01; i=$((i + 1)); done`,
  `  ${JSON.stringify(realGit)} "$@"`,
  "  code=$?",
  `  : > ${JSON.stringify(at("hold.done"))}`,
  "  exit $code",
  "fi",
  `exec ${JSON.stringify(realGit)} "$@"`,
  "",
].join("\n"), { mode: 0o755 });
// An agent that only records that it ran.
fs.writeFileSync(path.join(bin, "fake-claude"), `#!/bin/sh\n: > ${JSON.stringify(at("claude.ran"))}\nexit 1\n`, { mode: 0o755 });

const HOLD_FILES = ["hold.armed", "hold.waiting", "hold.release", "hold.done"];
const clearHold = () => HOLD_FILES.forEach((name) => fs.rmSync(at(name), { force: true }));

async function waitForFile(file, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await sleep(20);
  }
  return false;
}

function exitLine(logs) {
  const line = logs.split("\n").filter((text) => text.startsWith("[shutdown] exit=")).at(-1) || "";
  const fields = {};
  for (const match of line.matchAll(/(\w+)=(\S+)/g)) fields[match[1]] = match[2];
  return { line, fields };
}

// A same-origin JSON POST (the trust wall's shape for a browser's).
async function createRequest(port, title) {
  const response = await fetch(`http://127.0.0.1:${port}/api/requests`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" },
    body: JSON.stringify({ title, body: "Probe request", kind: "feature" }),
  });
  return response.status;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let harness = null;
try {
  harness = await bootProbeServer({
    cwd: repo,
    env: {
      REPORT_VIEWER_REQUESTS: "1",
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      SCRIPTORIUM_CLAUDE_PATH: path.join(bin, "fake-claude"),
      REPORT_VIEWER_REQUESTS_REAP_MS: "0",
    },
  });
  const config = await (await fetch(`http://127.0.0.1:${harness.port}/api/config`)).json();
  check("a probe instance serves the console", config.instance?.mode === "probe" &&
    (await fetch(`http://127.0.0.1:${harness.port}/api/requests`)).status === 200, JSON.stringify(config.instance));

  // --- A: the quiesce waits for the held git, then the exit is `closed` -----
  {
    fs.writeFileSync(at("hold.armed"), "");
    const created = await createRequest(harness.port, "quiesce: held preflight");
    const waiting = await waitForFile(at("hold.waiting"));
    const ranIn = waiting ? fs.readFileSync(at("hold.waiting"), "utf8").trim() : "";
    check("A: the request's preflight `git status` reaches the shim and holds, in the copy (its REPO_ROOT), never this checkout",
      created === 201 && waiting && ranIn === fs.realpathSync(repo), `POST=${created} ran in ${ranIn}`);
    const proc = harness.proc;
    const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal, at: Date.now() })));
    const sentAt = Date.now();
    proc.kill("SIGTERM");
    await sleep(400);
    const stillUp = alive(proc.pid);
    fs.writeFileSync(at("hold.release"), "");
    const info = await exited;
    harness.proc = null;
    const elapsed = info.at - sentAt;
    const { line, fields } = exitLine(harness.logs());
    check("A: 400ms after SIGTERM (past the straggler sweep) the server still waits on the held git", stillUp);
    check("A: released, the server exits through `closed` (the quiesce settled), well inside the cap, status 0",
      fields.exit === "closed" && Number(fields.elapsedMs) >= 400 && Number(fields.elapsedMs) < SHUTDOWN_CAP_MS &&
        info.code === 0, `${line} code=${info.code} elapsed=${elapsed}`);
    check("A: the held git finished (never killed with the process)", await waitForFile(at("hold.done"), 3000));
    check("A: no later step started: no request worktree",
      !fs.existsSync(path.join(harness.stateDir, "worktrees")) || fs.readdirSync(path.join(harness.stateDir, "worktrees")).length === 0,
      fs.existsSync(path.join(harness.stateDir, "worktrees")) ? fs.readdirSync(path.join(harness.stateDir, "worktrees")).join(",") : "");
    check("A: the agent never ran", !fs.existsSync(at("claude.ran")));
  }

  // --- B: a git step that never finishes: the cap ends the process ---------
  {
    // A clean slate: the boot reconcile would resume A's interrupted request.
    for (const dir of ["requests", "request-runs"]) fs.rmSync(path.join(harness.stateDir, dir), { recursive: true, force: true });
    clearHold();
    await harness.start();
    fs.writeFileSync(at("hold.armed"), "");
    const created = await createRequest(harness.port, "quiesce: never released");
    const waiting = await waitForFile(at("hold.waiting"));
    check("B: the preflight holds again on a fresh boot", created === 201 && waiting, `POST=${created}`);
    const proc = harness.proc;
    const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal, at: Date.now() })));
    const sentAt = Date.now();
    proc.kill("SIGTERM");
    const info = await exited;
    harness.proc = null;
    const elapsed = info.at - sentAt;
    const { line, fields } = exitLine(harness.logs());
    check("B: a git step that never settles ends at the shutdown cap (`exit=cap`), never a hang",
      fields.exit === "cap" && Number(fields.elapsedMs) >= SHUTDOWN_CAP_MS && elapsed < SHUTDOWN_CAP_MS + 1500 && info.code === 0,
      `${line} code=${info.code} elapsed=${elapsed}`);
    fs.writeFileSync(at("hold.release"), "");
  }
} catch (error) {
  check("probe ran to completion", false, error.stack || error.message);
} finally {
  fs.writeFileSync(at("hold.release"), "");
  await harness?.shutdown();
}

finish("probe-requests-quiesce");
