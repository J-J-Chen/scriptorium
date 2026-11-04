// Review repository helpers. Reviews now run in the mapped repository folder
// itself, so this module no longer creates refs or worktrees. It validates a
// repository mapping (repositoryDir) and cleans up the per-run worktrees that
// older builds created under STATE_DIR/pr-reviews*/checkouts (A12).
//
// Cleanup safety rules:
// - Only `review_<uuid>` folders that are direct children of a checkouts root,
//   with no symlink anywhere in their real path, are considered.
// - A folder that any live terminal sits in (or inside) is never touched.
// - Removal requires a linked-worktree `.git` FILE, git's own worktree list to
//   contain the folder, a clean `status --porcelain --ignore-submodules=none
//   --untracked-files=normal` (ignored files are not work and go with it),
//   and a HEAD with no commits outside branches/tags/remotes/review refs.
// - Removal is `git worktree remove --force` (needed for submodules) and is only
//   reached after those checks. There is no `worktree prune`, no recursive
//   delete, and no `git submodule deinit`: run inside a linked worktree, deinit
//   unsets the submodule entries in the repository's SHARED .git/config, which
//   would unregister the user's main checkout's submodules. `worktree remove
//   --force` already deletes the worktree's private submodule git dirs.
// - The run's ref is deleted with an old-value guard, so a moved ref survives.
//
// Launch receipts (5.15): the same stale launch files the cleanup removes are
// retention's pr-reviews.launchReceipts provider (launchReceiptRetention).
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { childEnv, mapLimit } from "../../../plugin-sdk.js";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_SOURCE}$`);
const RUN_DIR = new RegExp(`^review_${UUID_SOURCE}$`);
// <terminalId>.json (pending), .json.claimed (hard-link receipt), and the
// atomic writer's <target>.<pid>.tmp leftovers.
const LAUNCH_FILE = new RegExp(`^(${UUID_SOURCE})\\.json(\\.claimed|\\.\\d+\\.tmp)?$`);
const LAUNCH_DESCRIPTOR_MAX_BYTES = 64 * 1024;
// Launch descriptors expire 15s after creation; after this window nothing but
// an interrupted legacy 'preparing' run reads a receipt again.
export const LAUNCH_FILE_RETENTION_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 90_000;
const DU_TIMEOUT_MS = 120_000;
const MEASURE_CONCURRENCY = 4;
// Repository-locating variables from the server's environment must never
// redirect a `git -C <dir>` command at a different repository.
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];

function failure(message, code = "checkout_failed", status = 400) {
  return Object.assign(new Error(message), { code, status });
}

export function githubRepositoryFromRemote(remote) {
  const value = String(remote || "").trim();
  const scp = /^git@github\.com:([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(value);
  if (scp) return scp[1].toLowerCase();
  try {
    const url = new URL(value);
    if (!["https:", "ssh:"].includes(url.protocol) || url.hostname !== "github.com" ||
        url.password || url.search || url.hash || (url.port && url.port !== "22")) return "";
    const match = /^\/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url.pathname);
    return match?.[1].toLowerCase() || "";
  } catch { return ""; }
}

function gitEnv(ceiling) {
  // The schema-derived child env (config/child-env.js, purpose git): no
  // credential, app knob, PORT or REPORT_VIEWER_*/SCRIPTORIUM_* name.
  const env = childEnv({}, { purpose: "git" });
  for (const name of GIT_LOCATION_ENV) delete env[name];
  // Child-process settings, not knobs this app reads (so not in .env.example).
  // A worktree whose .git pointer is broken must not fall through to an
  // enclosing repository (the legacy checkouts sit inside report-viewer's).
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}),
  };
}

function describeExit(label, result) {
  if (result.signal || result.killed) return `${label} timed out`;
  if (typeof result.exitCode === "number") return `${label} exited ${result.exitCode}`;
  return `${label} could not start`;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

async function realpathOr(value) {
  try { return await fs.realpath(value); } catch { return path.resolve(value); }
}

export function createPrReviewCheckout({
  root, assertPathAllowed, execFileImpl = execFile, now = () => Date.now(), log = console,
}) {
  function exec(file, args, { env = gitEnv(), timeout = GIT_TIMEOUT_MS } = {}) {
    return new Promise((resolve) => {
      execFileImpl(file, args, {
        encoding: "utf8", timeout, maxBuffer: 8 * 1024 * 1024, env,
      }, (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          exitCode: typeof error?.code === "number" ? error.code : (error ? null : 0),
          signal: error?.signal || null,
          killed: Boolean(error?.killed),
        });
      });
    });
  }

  function git(cwd, args, options) {
    return exec("git", ["-C", cwd, ...args], options);
  }

  // ---------------------------------------------------------------------------
  // Repository mapping (unchanged contract)
  // ---------------------------------------------------------------------------

  async function gitOutput(cwd, args) {
    const result = await git(cwd, args);
    if (!result.ok) throw failure("Could not read the configured repository folder. Check it in Review settings.");
    return result.stdout.trim();
  }

  async function repositoryDir(repositoryPath, repository) {
    if (typeof repositoryPath !== "string" || !path.isAbsolute(repositoryPath)) {
      throw failure(`Set the local checkout for ${repository} in Review settings.`, "repository_unmapped");
    }
    let dir;
    try { dir = assertPathAllowed(await fs.realpath(assertPathAllowed(repositoryPath))); }
    catch { throw failure(`The configured checkout for ${repository} is unavailable. Update Review settings.`, "repository_unavailable"); }
    const top = await gitOutput(dir, ["rev-parse", "--show-toplevel"]);
    const remote = await gitOutput(top, ["remote", "get-url", "origin"]);
    if (githubRepositoryFromRemote(remote) !== repository.toLowerCase()) {
      throw failure(`The configured folder's origin does not match ${repository}. Update Review settings.`, "repository_mismatch");
    }
    return assertPathAllowed(await fs.realpath(top));
  }

  // ---------------------------------------------------------------------------
  // Legacy checkout cleanup (A12)
  // ---------------------------------------------------------------------------

  // Set<cwd> | Map<cwd, terminalId> | iterable of cwd / [cwd, terminalId], or a
  // function returning one (re-read right before each removal).
  async function liveEntries(liveCwds) {
    const source = typeof liveCwds === "function" ? await liveCwds() : liveCwds;
    if (source == null || typeof source === "string" || typeof source[Symbol.iterator] !== "function") {
      throw failure("Cleanup needs the live terminal folders.", "invalid_cleanup_input", 500);
    }
    const live = new Map();
    for (const entry of source) {
      const [cwd, terminalId] = Array.isArray(entry) ? entry : [entry, null];
      if (typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
      const key = path.resolve(cwd);
      live.set(key, UUID.test(terminalId || "") ? terminalId : (live.get(key) ?? null));
    }
    return live;
  }

  function usedBy(item, live) {
    for (const [cwd, terminalId] of live) {
      if (item.aliases.some((dir) => cwd === dir || cwd.startsWith(`${dir}${path.sep}`))) {
        return { terminalId };
      }
    }
    return null;
  }

  function runTerminalId(run) {
    if (UUID.test(run?.terminalId || "")) return run.terminalId;
    const previous = Array.isArray(run?.previousTerminalIds) ? run.previousTerminalIds : [];
    return [...previous].reverse().find((id) => UUID.test(id || "")) || null;
  }

  function indexRuns(runs) {
    const byId = new Map();
    for (const run of Array.isArray(runs) ? runs : []) {
      if (run && typeof run === "object" && RUN_DIR.test(run.id || "")) byId.set(run.id, run);
    }
    return byId;
  }

  async function scanCheckouts(roots) {
    const found = new Map();
    for (const given of roots) {
      if (typeof given !== "string" || !path.isAbsolute(given)) continue;
      let rootReal;
      try {
        rootReal = await fs.realpath(given);
        if (!(await fs.stat(rootReal)).isDirectory()) continue;
      } catch { continue; }
      let entries;
      try { entries = await fs.readdir(rootReal, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        // Dirent.isDirectory() is false for a symlink, so a link never qualifies.
        if (!RUN_DIR.test(entry.name) || !entry.isDirectory()) continue;
        const dir = path.join(rootReal, entry.name);
        let real;
        try { real = await fs.realpath(dir); } catch { continue; }
        if (real !== dir || path.dirname(real) !== rootReal || found.has(real)) continue;
        found.set(real, {
          path: real,
          runId: entry.name,
          ref: `refs/report-viewer/reviews/${entry.name}`,
          aliases: [...new Set([real, path.join(path.resolve(given), entry.name)])],
        });
      }
    }
    return [...found.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async function measure(dir) {
    const result = await exec("du", ["-sk", dir], { timeout: DU_TIMEOUT_MS });
    const kib = Number.parseInt(result.stdout.trim().split(/\s/)[0], 10);
    return result.ok && Number.isSafeInteger(kib) && kib >= 0 ? kib * 1024 : null;
  }

  function skip(reason, detail = null, listReason = reason) {
    return { removable: false, reason, detail, listReason };
  }

  // Read-only verification of one checkout. Returns {removable:true, repo, head}
  // or a skip {reason, detail, listReason}; listReason is the GET-side reason
  // (a failed verification lists as the condition it could not rule out).
  async function verify(item, run) {
    let dotGit;
    try { dotGit = await fs.lstat(path.join(item.path, ".git")); } catch { return skip("not-a-worktree"); }
    if (!dotGit.isFile()) return skip("not-a-worktree");

    const scoped = { env: gitEnv(path.dirname(item.path)) };
    const info = await git(item.path, ["rev-parse", "--show-toplevel", "--git-common-dir", "HEAD"], scoped);
    if (!info.ok) return skip("not-a-worktree");
    const [top = "", common = "", head = ""] = info.stdout.split("\n").map((line) => line.trim());
    if (!top || !common || !SHA.test(head) || (await realpathOr(top)) !== item.path) return skip("not-a-worktree");
    const commonReal = await realpathOr(path.resolve(item.path, common));
    const repoGuess = path.basename(commonReal) === ".git" ? path.dirname(commonReal) : commonReal;

    let repo;
    try { repo = assertPathAllowed(await fs.realpath(assertPathAllowed(repoGuess))); }
    catch { return skip("unmapped-repo"); }

    const listed = await git(repo, ["worktree", "list", "--porcelain"]);
    if (!listed.ok) return skip("git-failed", describeExit("git worktree list", listed), "not-a-worktree");
    const worktrees = listed.stdout.split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
    let member = false;
    for (const listedPath of worktrees) {
      if (listedPath === item.path || (await realpathOr(listedPath)) === item.path) { member = true; break; }
    }
    if (!member) return skip("not-a-worktree");

    // --untracked-files=normal: untracked work counts even when the repository
    // hides it from `status` (status.showUntrackedFiles=no). Git-ignored files
    // are not work; they are deleted with the checkout.
    const status = await git(item.path, [
      "-c", "core.fsmonitor=false", "status", "--porcelain", "--ignore-submodules=none", "--untracked-files=normal",
    ], scoped);
    if (!status.ok) return skip("git-failed", describeExit("git status", status), "dirty");
    const changed = status.stdout.split("\n").filter((line) => line.trim()).length;
    if (changed > 0) return skip("dirty", plural(changed, "modified file"));

    // `status` cannot see commits made on the detached HEAD; force-removing the
    // worktree would orphan them. The reviewed commit itself is GitHub's.
    if (head !== run?.headSha) {
      const local = await git(repo, [
        "rev-list", "--count", head, "--not", "--branches", "--tags", "--remotes", "--glob=refs/report-viewer/reviews/*",
      ]);
      if (!local.ok) return skip("git-failed", describeExit("git rev-list", local), "dirty");
      const commits = Number.parseInt(local.stdout.trim(), 10);
      if (!Number.isSafeInteger(commits)) return skip("git-failed", "git rev-list returned no count", "dirty");
      if (commits > 0) return skip("dirty", `${plural(commits, "local commit")} not on any branch`);
    }
    return { removable: true, repo, head };
  }

  // When a launch file was last of use: its mtime, or a pending descriptor's
  // own expiry when later (it stays claimable until then). `text` is the
  // descriptor's content, read only for a pending one under the size cap.
  function launchLastUse(match, info, text) {
    let lastUse = info.mtimeMs;
    if (!match[2] && info.size <= LAUNCH_DESCRIPTOR_MAX_BYTES && typeof text === "string") {
      try {
        const descriptor = JSON.parse(text);
        if (Number.isFinite(descriptor?.expiresAt)) lastUse = Math.max(lastUse, descriptor.expiresAt);
      } catch { /* unreadable: fall back to its modification time */ }
    }
    return lastUse;
  }

  const needsDescriptor = (match, info) => !match[2] && info.size <= LAUNCH_DESCRIPTOR_MAX_BYTES;

  async function staleLaunchFiles(launchDirectory, protectedIds) {
    if (typeof launchDirectory !== "string" || !path.isAbsolute(launchDirectory)) return [];
    let dir;
    try {
      // A symlinked launch directory is not this server's private directory.
      if (!(await fs.lstat(launchDirectory)).isDirectory()) return [];
      dir = await fs.realpath(launchDirectory);
    } catch { return []; }
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
    const at = now();
    const stale = [];
    for (const entry of entries) {
      const match = LAUNCH_FILE.exec(entry.name);
      if (!match || !entry.isFile() || protectedIds.has(match[1])) continue;
      const file = path.join(dir, entry.name);
      let info;
      try { info = await fs.lstat(file); } catch { continue; }
      if (!info.isFile()) continue;
      let text = null;
      if (needsDescriptor(match, info)) {
        try { text = await fs.readFile(file, "utf8"); } catch { /* unreadable: its modification time */ }
      }
      const lastUse = launchLastUse(match, info, text);
      if (lastUse + LAUNCH_FILE_RETENTION_MS <= at) {
        stale.push({ file, name: entry.name, ino: info.ino, dev: info.dev, size: info.size, lastUse });
      }
    }
    return stale.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  }

  // One stale launch file re-checked and unlinked in one synchronous step
  // (retention's apply): its directory still the launch directory (a real
  // one), its id not protected now, the same regular file (inode), still past
  // its window. {before} when removed, else {skip}.
  function removeStaleLaunchFileNow(entry, { runs, launchDirectory, protectTerminalIds }) {
    const match = LAUNCH_FILE.exec(path.basename(entry.file));
    if (!match) return { skip: "changed" };
    let dir;
    try {
      if (!fsSync.lstatSync(launchDirectory).isDirectory()) return { skip: "changed" };
      dir = fsSync.realpathSync(launchDirectory);
    } catch { return { skip: "gone" }; }
    if (path.dirname(entry.file) !== dir) return { skip: "changed" };
    if (protectedLaunchIds(indexRuns(runs), protectTerminalIds).has(match[1])) return { skip: "in-use" };
    let info;
    try { info = fsSync.lstatSync(entry.file); } catch { return { skip: "gone" }; }
    if (!info.isFile() || info.ino !== entry.ino || info.dev !== entry.dev) return { skip: "changed" };
    let text = null;
    if (needsDescriptor(match, info)) {
      try { text = fsSync.readFileSync(entry.file, "utf8"); } catch { /* unreadable: its modification time */ }
    }
    if (!(launchLastUse(match, info, text) + LAUNCH_FILE_RETENTION_MS <= now())) return { skip: "young" };
    fsSync.unlinkSync(entry.file);
    return { before: info.size };
  }

  // Retention's pr-reviews.launchReceipts provider (5.15): the launch files
  // the manual cleanup removes (staleLaunchFiles: a claimed receipt, a pending
  // descriptor or a writer's .tmp leftover past its last use plus
  // LAUNCH_FILE_RETENTION_MS, never a protected terminal's), action delete,
  // reason expired; apply re-checks each (removeStaleLaunchFileNow), queued
  // with the cleanup (exclusive). input() -> {runs, launchDirectory,
  // protectTerminalIds}, read at each scan and each act; a path is relative
  // to stateDir's real path (a file outside it is never listed).
  function launchReceiptRetention({ input, stateDir }) {
    const relativeTo = async () => {
      try { return await fs.realpath(stateDir); } catch { return path.resolve(stateDir); }
    };
    async function scan() {
      const { runs, launchDirectory, protectTerminalIds } = input();
      const launches = await staleLaunchFiles(launchDirectory, protectedLaunchIds(indexRuns(runs), protectTerminalIds));
      const root = await relativeTo();
      const candidates = [];
      for (const launch of launches) {
        const rel = path.relative(root, launch.file);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        candidates.push({
          path: rel.split(path.sep).join("/"),
          bytes: launch.size,
          action: "delete",
          reason: "expired",
          modifiedAt: new Date(launch.lastUse).toISOString(),
          ref: { file: launch.file, ino: launch.ino, dev: launch.dev },
        });
      }
      return { candidates, skipped: [] };
    }
    function apply(candidates, ctx) {
      return exclusive(async () => {
        const done = [];
        const skipped = [];
        const failed = [];
        for (const c of candidates) {
          if (ctx.shouldStop()) { skipped.push({ path: c.path, reason: "stopping" }); continue; }
          await ctx.between(path.basename(c.ref.file));
          if (ctx.shouldStop()) { skipped.push({ path: c.path, reason: "stopping" }); continue; }
          let outcome;
          try {
            outcome = removeStaleLaunchFileNow(c.ref, input());
          } catch (error) {
            failed.push({ path: c.path, error: error?.code || "error" });
            continue;
          }
          if (outcome.skip) skipped.push({ path: c.path, reason: outcome.skip });
          else done.push({ path: c.path, action: "delete", reason: c.reason, before: outcome.before, after: 0 });
        }
        return { done, skipped, failed };
      });
    }
    return { scan, apply };
  }

  function protectedLaunchIds(runsById, protectTerminalIds) {
    const ids = new Set();
    // An interrupted legacy launch's receipt decides its recovery message.
    for (const run of runsById.values()) {
      if (run.state === "preparing" && UUID.test(run.terminalId || "")) ids.add(run.terminalId);
    }
    for (const id of protectTerminalIds || []) if (UUID.test(id || "")) ids.add(id);
    return ids;
  }

  async function inspectAll({ runs, roots, liveCwds, launchDirectory, protectTerminalIds }) {
    const runsById = indexRuns(runs);
    const live = await liveEntries(liveCwds);
    const rootList = Array.isArray(roots) ? roots : (typeof root === "string" ? [root] : []);
    const items = await scanCheckouts(rootList);
    const launches = await staleLaunchFiles(launchDirectory, protectedLaunchIds(runsById, protectTerminalIds));
    return { runsById, live, items, launches };
  }

  let queue = Promise.resolve();
  function exclusive(task) {
    const result = queue.then(task, task);
    queue = result.catch(() => {});
    return result;
  }

  async function listLegacyCheckouts(input = {}) {
    return exclusive(async () => {
      const { runsById, live, items, launches } = await inspectAll(input);
      const rows = await mapLimit(items, MEASURE_CONCURRENCY, async (item) => {
        const run = runsById.get(item.runId);
        const base = { path: item.path, runId: item.runId, ref: item.ref };
        const use = usedBy(item, live);
        if (use) {
          const terminalId = use.terminalId || runTerminalId(run);
          // Never removable; listed only when the owning terminal is known.
          return terminalId ? { bucket: "inUse", row: { ...base, terminalId, bytes: await measure(item.path) } } : null;
        }
        const verdict = await verify(item, run);
        const bytes = await measure(item.path);
        if (verdict.removable) return { bucket: "candidates", row: { ...base, bytes } };
        return { bucket: "skipped", row: { ...base, reason: verdict.listReason, bytes } };
      });
      const result = { candidates: [], inUse: [], skipped: [], totalBytes: 0, staleLaunchFiles: launches.length };
      for (const entry of rows) {
        if (!entry) continue;
        result[entry.bucket].push(entry.row);
        result.totalBytes += entry.row.bytes ?? 0;
      }
      return result;
    });
  }

  async function removeOne(item, run, liveCwds) {
    const base = { path: item.path, runId: item.runId, ref: item.ref };
    // Re-read the live folders right before acting on this checkout.
    if (usedBy(item, await liveEntries(liveCwds))) return { skipped: { ...base, reason: "in-use", detail: null } };
    const verdict = await verify(item, run);
    if (!verdict.removable) return { skipped: { ...base, reason: verdict.reason, detail: verdict.detail } };
    const { repo } = verdict;
    const bytes = await measure(item.path);
    const current = await git(repo, ["rev-parse", "--verify", "--quiet", item.ref]);
    const refValue = current.ok && SHA.test(current.stdout.trim()) ? current.stdout.trim() : null;

    const removed = await git(repo, ["worktree", "remove", "--force", item.path]);
    if (!removed.ok) {
      return { skipped: { ...base, reason: "git-failed", detail: describeExit("git worktree remove", removed) } };
    }
    try {
      await fs.lstat(item.path);
      return { skipped: { ...base, reason: "git-failed", detail: "git worktree remove left the folder in place" } };
    } catch (error) {
      if (error.code !== "ENOENT") {
        return { skipped: { ...base, reason: "git-failed", detail: "could not confirm the folder was removed" } };
      }
    }
    if (refValue) {
      // Old-value guarded: the ref is deleted only while it still holds the
      // reviewed revision (the run's recorded head, else the value read above).
      const expected = SHA.test(run?.headSha || "") ? run.headSha : refValue;
      const dropped = await git(repo, ["update-ref", "-d", item.ref, expected]);
      if (!dropped.ok) log?.warn?.(`[pr-reviews] kept ${item.ref}: ${describeExit("git update-ref", dropped)}`);
    }
    return { removed: { ...base, bytes } };
  }

  async function removeLaunchFiles(launches) {
    let removed = 0;
    for (const { file, ino, dev } of launches) {
      try {
        const info = await fs.lstat(file);
        if (!info.isFile() || info.ino !== ino || info.dev !== dev) continue;
        await fs.unlink(file);
        removed++;
      } catch { /* already gone or replaced: leave it */ }
    }
    return removed;
  }

  async function removeLegacyCheckouts(input = {}) {
    return exclusive(async () => {
      const { runsById, items, launches } = await inspectAll(input);
      const result = { removed: [], skipped: [], freedBytes: 0, removedLaunchFiles: 0 };
      for (const item of items) {
        const outcome = await removeOne(item, runsById.get(item.runId), input.liveCwds);
        if (outcome.removed) {
          result.removed.push(outcome.removed);
          result.freedBytes += outcome.removed.bytes ?? 0;
        } else {
          result.skipped.push(outcome.skipped);
        }
      }
      result.removedLaunchFiles = await removeLaunchFiles(launches);
      return result;
    });
  }

  return { githubRepositoryFromRemote, repositoryDir, listLegacyCheckouts, removeLegacyCheckouts, launchReceiptRetention };
}
