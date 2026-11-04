// The real-server harness the two Reviews browser probes share in their default
// mode: an isolated server (bootNotifServer → temp STATE_DIR + WORKTREES_ROOT)
// with REPORT_VIEWER_PR_REVIEWS=1, the fake gh (fake-gh-pr-reviews.mjs, a named
// scenario) and the fake Codex (fake-codex-pr-reviews.mjs behind a wrapper named
// `codex`, reached through the viewer shims' REPORT_VIEWER_REAL_CODEX seam) on a
// PATH scrubbed of the real gh, and a local git repo standing in for the
// reviewed repository's checkout (origin names the scenario's repository;
// nothing is fetched or pushed). The server has no built-in repository mapping
// (phase 1 increment 1.6), so before it returns the harness maps that
// repository to the checkout the way Settings does (PATCH
// /api/pr-reviews/settings) and polls once (POST /api/pr-reviews/refresh).
//
// The fake Codex runs its launch prompt as the first turn and fires the root
// Stop hook the shim configured after every turn, so review state moves on the
// real completion signal (no _test seams). REPORT_VIEWER_TASKS=1 exposes the
// WAKE hot lane (/api/tasks) for the isolation checks.
//
// Teardown: harness.shutdown() (pkill -f on its state dir) plus pkill -f on this
// harness's own temp root (bin, repo, fixture dir, logs), then removes it. The
// root is a reaped tmpDir(kind), so a probe that exits before teardown (a
// launchBrowser SKIP) leaves nothing either.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootNotifServer } from "../notif-probe-lib.mjs";
import { tmpDir } from "../probe-lib.mjs";
import { installScenario, readScenario, writeScenario } from "./fake-gh-pr-reviews.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_GH = path.join(HERE, "fake-gh-pr-reviews.mjs");
const FAKE_CODEX = path.join(HERE, "fake-codex-pr-reviews.mjs");

const readLines = (file) => {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

export const hexOf = (text) => Buffer.from(text, "utf8").toString("hex");

export async function bootReviewsRealServer({ kind = "reviews-real", scenario = "queue", workMs = 1500, env = {} } = {}) {
  const root = fs.realpathSync(tmpDir(kind, { reap: true }));
  const bin = path.join(root, "bin");
  const repo = path.join(root, "APP");
  const fixtureDir = path.join(root, "gh");
  const ghLog = path.join(root, "gh.log");
  const codexLog = path.join(root, "codex.log");
  const realGhAttempts = path.join(root, "real-gh-attempts.log");
  fs.mkdirSync(bin);
  fs.mkdirSync(repo);
  // The fake gh is `#!/usr/bin/env node`; the scrubbed PATH reaches node only here.
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  // Any `gh` resolved through PATH lands here, records the attempt and fails.
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(realGhAttempts)}\necho 'reviews probe: the real gh is forbidden' >&2\nexit 97\n`, { mode: 0o755 });
  // Named `codex` so the ps classifier sees Codex in the foreground.
  const fakeCodex = path.join(bin, "codex");
  fs.writeFileSync(fakeCodex, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(FAKE_CODEX).href)});\n`, { mode: 0o755 });
  installScenario(scenario, fixtureDir);
  // The repository the scenario's pulls target: the checkout's origin and its
  // Settings mapping (a pull-less scenario maps a fictional one).
  const fullName = readScenario(fixtureDir).pulls?.find((pull) => pull.base?.repo?.full_name)?.base.repo.full_name || "acme/widgets";
  const repository = fullName.toLowerCase();

  const git = (...args) => execFileSync("/usr/bin/git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Review fixture");
  git("config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  git("remote", "add", "origin", `https://github.com/${fullName}.git`);

  let harness = null;
  try {
    harness = await bootNotifServer({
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
      REPORT_VIEWER_CLAUDE_ACCOUNTS: "0",
      REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
      REPORT_VIEWER_CURSOR_HOOKS: "0",
      REPORT_VIEWER_REPORTS_WATCH: "0",
      REPORT_VIEWER_LEAK_SWEEP: "0",
      REVIEWS_FAKE_CODEX_LOG: codexLog,
      REVIEWS_FAKE_CODEX_WORK_MS: String(workMs),
      REVIEWS_FAKE_CODEX_LAUNCH_TURN: "1",
      REVIEWS_FAKE_CODEX_STOP_HOOK: "1",
      ...env,
    });
  } catch (error) {
    spawnSync("pkill", ["-f", root], { stdio: "ignore" });
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  const base = `http://127.0.0.1:${harness.port}`;

  async function api(method, route, body) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetch(`${base}${route}`, init);
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON */ }
    return { status: res.status, json };
  }

  // Map the repository explicitly (Settings' own PATCH), then poll once, so
  // every caller starts from a mapped, polled server.
  try {
    const mapped = await api("PATCH", "/api/pr-reviews/settings", { repositories: [{ repository, path: repo }] });
    const kept = mapped.json?.settings?.repositories || [];
    if (mapped.status !== 200 || kept.length !== 1 || kept[0].repository !== repository || kept[0].path !== repo) {
      throw new Error(`reviews harness: mapping ${repository} failed: ${mapped.status} ${JSON.stringify(mapped.json)?.slice(0, 300)}`);
    }
    const polled = await api("POST", "/api/pr-reviews/refresh");
    if (polled.status !== 200) throw new Error(`reviews harness: the first refresh failed: ${polled.status} ${JSON.stringify(polled.json)?.slice(0, 300)}`);
  } catch (error) {
    await harness.shutdown().catch(() => {});
    spawnSync("pkill", ["-f", root], { stdio: "ignore" });
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }

  const codexEntries = () => readLines(codexLog);
  const ghEntries = () => readLines(ghLog);

  return {
    root,
    repo,
    repository,
    fixtureDir,
    harness,
    base,
    api,
    codexEntries,
    codexInputHex: () => codexEntries().filter((entry) => entry.hex).map((entry) => entry.hex),
    codexStarts: () => codexEntries().filter((entry) => entry.start).map((entry) => entry.start),
    stopHooks: () => codexEntries().filter((entry) => entry.stopHook).map((entry) => entry.stopHook),
    ghEntries,
    // Every fake-gh call was an `api` GET and nothing was refused.
    ghReadOnly() {
      const lines = ghEntries();
      const bad = lines.filter((line) => line.refused || line.argv?.[0] !== "api" || (() => {
        const at = line.argv.findIndex((arg) => arg === "--method" || arg === "-X");
        return at < 0 || line.argv[at + 1] !== "GET";
      })());
      return { calls: lines.length, bad };
    },
    realGhAttempts: () => (fs.existsSync(realGhAttempts) ? fs.readFileSync(realGhAttempts, "utf8") : ""),
    scenario: () => readScenario(fixtureDir),
    // GitHub moves forward: `login` submits a review on the PR's current head,
    // and (as GitHub does) drops out of its requested reviewers.
    submitReview(prKey, state, { body = "" } = {}) {
      const next = readScenario(fixtureDir);
      const pull = next.pulls.find((item) => `${item.base?.repo?.full_name || ""}#${item.number}`.toLowerCase() === prKey
        || `acme/app#${item.number}` === prKey);
      if (!pull) throw new Error(`submitReview: no pull ${prKey}`);
      const reviews = next.reviews[prKey] || (next.reviews[prKey] = []);
      const review = {
        id: 3_400_000_000 + reviews.length + 1,
        user: { login: next.user.login, id: next.user.id, type: "User" },
        state,
        commit_id: pull.head.sha,
        submitted_at: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
        body,
        html_url: `${pull.html_url}#pullrequestreview-${reviews.length + 1}`,
      };
      reviews.push(review);
      pull.requested_reviewers = (pull.requested_reviewers || []).filter((user) => String(user.id) !== String(next.user.id));
      writeScenario(fixtureDir, next);
      return review;
    },
    // One old-style per-run checkout (a detached worktree of the repo) under the
    // server's pr-reviews/checkouts root, for the cleanup round trip.
    addLegacyCheckout(runUuid) {
      const dir = path.join(harness.stateDir, "pr-reviews", "checkouts", `review_${runUuid}`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      git("worktree", "add", "--detach", dir, "HEAD");
      return fs.realpathSync(dir);
    },
    async teardown() {
      await harness.shutdown().catch(() => {});
      spawnSync("pkill", ["-f", root], { stdio: "ignore" });
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
