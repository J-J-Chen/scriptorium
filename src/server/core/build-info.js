// This checkout's build identity (phase 5 increment 5.8): the version, the
// commit and whether tracked files differ from it, so a bug report can name
// what ran. server.js reads it ONCE, after its import check (never at a
// module's load time: the restart preflight's `--import-check` stays
// read-only and spawn-free), and serves the one result as /api/config `build`,
// the `[boot] build` mark and /api/diagnostics' `build`.
//
// readBuildInfo({rootDir, execFileSync, env}) -> {version, sha, dirty}:
//   - version: <rootDir>/package.json's "version" (null when unreadable);
//   - git runs only when <rootDir>/.git exists (a directory in a checkout, a
//     file in a worktree), so an install from a tarball never runs git (on
//     macOS without the command line tools, /usr/bin/git opens an install
//     dialog);
//   - sha: `git rev-parse --short=12 HEAD` (hex, else null);
//   - dirty: `git --no-optional-locks status --porcelain --untracked-files=no`,
//     true when it prints anything. --no-optional-locks: status never takes
//     .git/index.lock to refresh the index, so it cannot collide with a merge
//     running in the same checkout (the Requests auto-merge, a ship). Read only
//     when sha was: a failed or timed-out first read never costs a second 2 s.
//     Output past maxBuffer (ENOBUFS) still means "printed something": true;
//   - each call: cwd rootDir, a 2 s timeout, stdin and stderr ignored (no
//     prompt ever reaches a TTY, no git error reaches the service log), and
//     any failure (no git, not a repo, no HEAD, the timeout) is null, never a
//     throw. `env` (server.js passes childEnv's `git` purpose) is copied
//     without the variables that would point git at another repository, plus
//     GIT_TERMINAL_PROMPT=0 and GIT_OPTIONAL_LOCKS=0; without it the child
//     inherits the process env.
// buildMarkFields(build): the mark's fields as bare tokens (boot-timing.js:
// fixed labels only), "unknown" for a null.
import fsSync from "node:fs";
import path from "node:path";

export const GIT_TIMEOUT_MS = 2000;
export const SHA_ARGS = Object.freeze(["rev-parse", "--short=12", "HEAD"]);
export const DIRTY_ARGS = Object.freeze(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]);
// Variables that would make git read another repository than rootDir's.
const GIT_LOCATION_ENV = Object.freeze([
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
]);
const SHA_RE = /^[0-9a-f]{7,64}$/;

function readVersion(rootDir) {
  try {
    const version = JSON.parse(fsSync.readFileSync(path.join(rootDir, "package.json"), "utf8"))?.version;
    return typeof version === "string" && version.trim() ? version.trim() : null;
  } catch {
    return null; // No or unreadable package.json: an unknown version, never a throw.
  }
}

function hasGitDir(rootDir) {
  try {
    return fsSync.existsSync(path.join(rootDir, ".git"));
  } catch {
    return false; // An unreadable root reads as "not a checkout": no git call.
  }
}

function gitEnv(env) {
  if (!env || typeof env !== "object") return undefined;
  const copy = { ...env };
  for (const name of GIT_LOCATION_ENV) delete copy[name];
  return { ...copy, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
}

export function readBuildInfo({ rootDir, execFileSync, env } = {}) {
  const root = typeof rootDir === "string" && rootDir ? rootDir : null;
  const version = root ? readVersion(root) : null;
  if (!root || typeof execFileSync !== "function" || !hasGitDir(root)) return { version, sha: null, dirty: null };
  const childEnv = gitEnv(env);
  const options = {
    cwd: root,
    timeout: GIT_TIMEOUT_MS,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    ...(childEnv ? { env: childEnv } : {}),
  };
  const run = (args) => {
    try {
      return { out: String(execFileSync("git", [...args], { ...options }) ?? "") };
    } catch (error) {
      return { error };
    }
  };
  const head = run(SHA_ARGS);
  const shaText = head.out?.trim() ?? "";
  const sha = SHA_RE.test(shaText) ? shaText : null;
  if (!sha) return { version, sha: null, dirty: null };
  const status = run(DIRTY_ARGS);
  let dirty = null;
  if (typeof status.out === "string") dirty = status.out.trim().length > 0;
  else if (status.error?.code === "ENOBUFS") dirty = true;
  return { version, sha, dirty };
}

export function buildMarkFields({ version = null, sha = null, dirty = null } = {}) {
  const token = (value) => (typeof value === "string" && value ? value.replace(/[^\w.-]/g, "_").slice(0, 64) : "unknown");
  return { version: token(version), sha: token(sha), dirty: typeof dirty === "boolean" ? String(dirty) : "unknown" };
}
