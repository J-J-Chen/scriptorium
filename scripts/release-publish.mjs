#!/usr/bin/env node
// scripts/release-publish.mjs — `scripts/release.sh --publish <version>` (phase 5
// increment 5.11, docs/operations.md#releases): builds the public release commit
// in the public clone ($SCRIPTORIUM_PUBLIC_CLONE, a scratch clone of the public
// repo outside this checkout), tags it v<version> and moves `stable` to it. It
// never pushes: the push, the PR closes and the private tag are printed for the
// owner (OWNER STEP OS-5).
//
//   node scripts/release-publish.mjs <version> [--from <ref>] [--repo <dir>]
//        [--clone <dir>] [--public-repo <owner/name>]
//
// --repo defaults to the git toplevel of the cwd, --from to main, --clone to
// $SCRIPTORIUM_PUBLIC_CLONE. The public owner/name (the `gh pr close` lines, the
// Imported-From trailers that count) is --public-repo, else
// $SCRIPTORIUM_PUBLIC_REPO, else the one parsed from the clone's origin URL.
//
// 0. <ref> carries package.json version <version>, a `## [<version>] - `
//    CHANGELOG section and an empty [Unreleased] (changelog.mjs's own reading:
//    entries there are increments merged after `release: v<version>`, so publish
//    from the release merge with --from <sha>). The clone is a full clone (not
//    shallow, remote.origin.fetch covering refs/heads/*) on a clean main equal
//    to (or behind) origin/main after `git fetch --tags origin` (the one network
//    call), has a repo-local user.name and user.email (the public identity, D17;
//    never the global config) and no tag v<version>. gitleaks is on PATH and the
//    publish denylist loads (a release is never published unscanned).
// 1. The base: the clone's highest v* tag, which origin/main must equal. A
//    commit past it was merged on GitHub and refuses until it is accounted for:
//    a non-merge commit when an Imported-From trailer anywhere in <ref>'s
//    history names its own sha (all of it, or a 12+ hex prefix naming one
//    commit; scripts/import-public.sh adds them), a merge when it has no content
//    of its own (`git diff-tree --cc -p` prints nothing) or a trailer names it.
//    Being an ancestor of an imported commit accounts for nothing. Then
//    origin/main is the base, so public main still only fast-forwards. With no
//    tag yet (the first release) public main must be 1.16's one parentless
//    snapshot commit, and that commit is the base.
// 2. The stage (an rv-release-stage- temp dir, removed at exit): `git archive
//    <ref>` (export-ignore applies), minus release-paths.mjs's PRIVATE_PATHS
//    whatever .gitattributes says. An owner overlay left in it refuses, and an
//    AGENTS.md symlink must still be one. Then the stage's own
//    scripts/plugins-index.mjs --write (a stage without it refuses), so
//    plugins/index.js names only the plugins that ship.
// 3. The scans, refusing on any hit or error: probe-publish-hygiene's runScan in
//    --release mode (every file but .git: the archive holds only tracked
//    content, a tracked node_modules file included) and gitleaks over the
//    stage, then the same two over the lines the diff from the base adds. The
//    diff's objects go to a temp object dir (the clone's objects reached as an
//    alternate), so a refused stage writes nothing into the clone.
// 4. The commit (the clone's identity, the base its one parent), checked to hold
//    exactly the stage's files; then main moves to it, the worktree follows, the
//    annotated tag v<version> and `stable` (only ever fast-forwarded).
// 5. The report: <ref>'s commits past `release: v<version>` (informational),
//    the identity, diffstat, added and removed files, the scan summary, then the
//    commands it never runs (one atomic push).
//
// A refusal prints `release --publish: refused: <reason>` and exits 1 with the
// clone's branches, tags, HEAD and worktree as they were (the fetch may move its
// remote-tracking refs and fetch new tags; nothing else). Exit 0 published
// locally; 1 refused or failed; 2 usage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOW_FILE, ASSETS_FILE, DEFAULT_DENYLIST, DENYLIST_ENV, formatFindings, loadDenylist, redactDenylist, runScan,
} from "./probe-publish-hygiene.mjs";
import { unreleasedHasContent } from "./changelog.mjs";
import { OWNER_OVERLAYS, PRIVATE_PATHS } from "./release-paths.mjs";

const USAGE = "usage: node scripts/release-publish.mjs <version> [--from <ref>] [--repo <dir>] [--clone <dir>] [--public-repo <owner/name>]";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SLUG = /^[\w.-]+\/[\w.-]+$/;
const ZERO_SHA = "0".repeat(40);
// The shortest Imported-From sha prefix that accounts for a public commit.
const MIN_PREFIX = 12;
// Copied whole into the added-lines tree: the scan's own allow and assets lists,
// gitleaks' config, and the export-ignore rules (so both trees list alike).
const SCAN_CONFIG_FILES = [ALLOW_FILE, ASSETS_FILE, ".gitleaks.toml", ".gitattributes"];
// A hook's or a caller's repo location never redirects these git calls
// (probe-publish-hygiene's list), and no identity variable outranks the clone's.
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const IDENTITY_ENV = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"];
const baseEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !GIT_LOCATION_ENV.includes(key) && !IDENTITY_ENV.includes(key)));

class Refusal extends Error {}
const refuse = (reason) => {
  throw new Refusal(reason);
};

function git(cwd, args, { env = baseEnv, allowFail = false } = {}) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 256 << 20 });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(" ")} (in ${cwd}) exit ${r.status}: ${(r.stderr || r.stdout).trim().slice(-800)}`);
  }
  return r.stdout.replace(/\n$/, "");
}
const short = (sha) => sha.slice(0, 12);
const shq = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`);
const isInside = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`);
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function compareVersions(a, b) {
  const x = a.replace(/^v/, "").split(".").map(Number);
  const y = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// The highest vX.Y.Z tag of `dir` (below `under` when given), or null.
function highestTag(dir, under = null) {
  const tags = (git(dir, ["tag", "-l", "v*"]) || "").split("\n")
    .filter((tag) => VERSION_TAG.test(tag) && (!under || compareVersions(tag, under) < 0));
  return tags.sort(compareVersions).at(-1) || null;
}

// owner/name from an origin URL: scp-like (`git@host:owner/name.git`, an
// ~/.ssh/config alias as the host included) or a URL (`https://host/owner/name`,
// `ssh://git@host/owner/name.git`); null for anything else (a local path).
export function publicSlugFromUrl(url) {
  const text = String(url || "").trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/]+\/([^/]+)\/([^/]+)$/i.exec(text)
    || /^(?:[^@/:]+@)?[^/:]+:([^/]+)\/([^/]+)$/.exec(text);
  return match ? `${match[1]}/${match[2]}` : null;
}

export function parseArgs(argv) {
  const opts = { version: null, from: "main", repo: null, clone: null, publicRepo: null };
  const flags = { "--from": "from", "--repo": "repo", "--clone": "clone", "--public-repo": "publicRepo" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (Object.hasOwn(flags, arg)) {
      if (!argv[i + 1]) return null;
      opts[flags[arg]] = argv[(i += 1)];
    } else if (!arg.startsWith("-") && opts.version === null) {
      opts.version = arg;
    } else {
      return null;
    }
  }
  return opts.version ? opts : null;
}

function currentUser() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || "";
  }
}

function onPath(name) {
  return (baseEnv.PATH || "").split(path.delimiter).filter(Boolean).some((dir) => {
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return fs.statSync(path.join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

// Every file and symlink under `root`, as sorted posix paths.
function listFiles(root) {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else out.push(child);
    }
  };
  walk("");
  return out.sort();
}

const commonDir = (dir) => fs.realpathSync(git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));

// --- 0. the source, the clone and the scanners ------------------------------
function resolveRepo(repoArg) {
  const top = git(repoArg || process.cwd(), ["rev-parse", "--show-toplevel"], { allowFail: true });
  if (!top) refuse(`${repoArg || process.cwd()} is not inside the private checkout (pass --repo <dir>)`);
  return fs.realpathSync(top);
}

function checkSource(repo, ref, version) {
  const sha = git(repo, ["rev-parse", "-q", "--verify", `${ref}^{commit}`], { allowFail: true });
  if (!sha) refuse(`${ref} is not a commit in ${repo}`);
  let pkgVersion = null;
  try {
    pkgVersion = JSON.parse(git(repo, ["show", `${sha}:package.json`])).version;
  } catch {
    refuse(`${ref} has no readable package.json`);
  }
  if (pkgVersion !== version) {
    refuse(`${ref}:package.json says version ${pkgVersion}, not ${version} (scripts/release.sh prepare ${version}, merged, comes first)`);
  }
  const changelog = git(repo, ["show", `${sha}:CHANGELOG.md`], { allowFail: true });
  if (changelog === null) refuse(`${ref} has no CHANGELOG.md`);
  if (!new RegExp(`^## \\[${escapeRe(version)}\\] - `, "m").test(changelog)) {
    refuse(`${ref}:CHANGELOG.md has no "## [${version}] - " section`);
  }
  const release = releaseCommit(repo, sha, version);
  // The release commit leaves [Unreleased] empty; entries there are increments
  // merged after it, which a publish from this ref would ship unreleased.
  if (unreleasedHasContent(changelog)) {
    refuse(`${ref}:CHANGELOG.md's [Unreleased] has entries, so ${ref} holds increments merged after "release: v${version}": `
      + `publish from the release merge with --from <sha>${release ? ` (the newest "release: v${version}" commit is ${short(release.commit)})` : ""}`);
  }
  const agents = git(repo, ["ls-tree", sha, "--", "AGENTS.md"]);
  return { sha, agentsSymlink: agents.startsWith("120000 "), release };
}

// The newest `release: v<version>` commit in <sha>'s history and how many
// commits <sha> has after it ({commit, after}), or null. The report prints it.
function releaseCommit(repo, sha, version) {
  const subject = `release: v${version}`;
  const line = git(repo, ["log", "--format=%H %s", "--fixed-strings", `--grep=${subject}`, sha]).split("\n")
    .find((entry) => entry.slice(entry.indexOf(" ") + 1) === subject);
  if (!line) return null;
  const commit = line.slice(0, line.indexOf(" "));
  return { commit, after: Number(git(repo, ["rev-list", "--count", `${commit}..${sha}`])) };
}

function resolveClone(cloneArg, repo) {
  const raw = cloneArg || process.env.SCRIPTORIUM_PUBLIC_CLONE || "";
  if (!raw) refuse("SCRIPTORIUM_PUBLIC_CLONE is not set (a scratch clone of the public repo, outside this checkout; or --clone <dir>)");
  let clone;
  try {
    clone = fs.realpathSync(raw);
  } catch {
    refuse(`the public clone ${raw} does not exist`);
  }
  const top = git(clone, ["rev-parse", "--show-toplevel"], { allowFail: true });
  if (!top || fs.realpathSync(top) !== clone) refuse(`the public clone ${clone} is not the top of a git clone`);
  const privateCommon = commonDir(repo);
  for (const root of new Set([repo, path.dirname(privateCommon)])) {
    if (isInside(clone, root) || isInside(root, clone)) refuse(`the public clone ${clone} overlaps the private checkout ${root}`);
  }
  if (commonDir(clone) === privateCommon) refuse(`the public clone ${clone} is a worktree of the private repository`);
  return clone;
}

function checkScanners() {
  if (!onPath("gitleaks")) {
    refuse("gitleaks is not on PATH, and a release is never published unscanned: install the CI's pinned release "
      + "(GITLEAKS_VERSION in .github/workflows/ci.yml)");
  }
  const denylist = loadDenylist();
  if (denylist.error) refuse(`publish-hygiene: denylist ${denylist.error}`);
  if (!denylist.entries.length) refuse(`publish-hygiene: --release needs the denylist (${DENYLIST_ENV} or ${DEFAULT_DENYLIST})`);
  return denylist;
}

function checkClone(clone, version) {
  const head = git(clone, ["symbolic-ref", "-q", "HEAD"], { allowFail: true });
  if (head !== "refs/heads/main") refuse(`the public clone is on ${head || "a detached HEAD"}, not main`);
  const status = git(clone, ["status", "--porcelain"]);
  if (status) refuse(`the public clone ${clone} is not clean (git status --porcelain: ${status.split("\n").length} line(s))`);
  // A shallow clone's public main looks shorter than it is (two commits pass as
  // the one parentless snapshot), and --depth implies a single-branch clone,
  // which never fetches origin/stable.
  const fullClone = "make a full clone of the public repo (git clone <url>, no --depth or --single-branch)";
  if (git(clone, ["rev-parse", "--is-shallow-repository"]) === "true") {
    refuse(`the public clone ${clone} is shallow, so its history is cut short: ${fullClone}, `
      + `or git -C ${shq(clone)} fetch --unshallow origin`);
  }
  const refspecs = (git(clone, ["config", "--get-all", "remote.origin.fetch"], { allowFail: true }) || "").split("\n");
  if (!refspecs.some((spec) => spec.trim().replace(/^\+/, "") === "refs/heads/*:refs/remotes/origin/*")) {
    refuse(`the public clone ${clone} is a single-branch clone (remote.origin.fetch does not cover refs/heads/*), `
      + `so origin/stable is never fetched: ${fullClone}, or git -C ${shq(clone)} config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'`);
  }
  console.log(`fetching the public clone's origin (git -C ${shq(clone)} fetch --tags origin)`);
  if (git(clone, ["fetch", "--quiet", "--tags", "origin"], { allowFail: true }) === null) {
    refuse(`git -C ${clone} fetch --tags origin failed`);
  }
  const main = git(clone, ["rev-parse", "refs/heads/main"]);
  const originMain = git(clone, ["rev-parse", "-q", "--verify", "refs/remotes/origin/main"], { allowFail: true });
  if (!originMain) refuse("the public clone has no origin/main");
  // Behind is fine (public main moved on GitHub: step 1 judges that commit); ahead
  // or apart is an unpushed earlier publish or a stray local commit.
  if (main !== originMain && git(clone, ["merge-base", "--is-ancestor", main, originMain], { allowFail: true }) === null) {
    refuse(`the public clone's main (${short(main)}) is not origin/main (${short(originMain)}) or behind it: `
      + "an unpushed earlier publish, or a local commit (start from a fresh clone of the public repo)");
  }
  const name = git(clone, ["config", "--local", "--get", "user.name"], { allowFail: true });
  const email = git(clone, ["config", "--local", "--get", "user.email"], { allowFail: true });
  if (!name || !email) {
    refuse(`the public clone has no repo-local user.name and user.email (the public identity; the global config never stands in): `
      + `git -C ${shq(clone)} config user.name "…" and config user.email "…"`);
  }
  if (git(clone, ["rev-parse", "-q", "--verify", `refs/tags/v${version}`], { allowFail: true })) {
    refuse(`the public clone already has tag v${version}`);
  }
  const url = git(clone, ["remote", "get-url", "origin"], { allowFail: true });
  return { main, originMain, identity: { name, email }, originSlug: publicSlugFromUrl(url) };
}

// --- the trailers -------------------------------------------------------------
// `Imported-From: <owner/name>#<n>@<sha>` (a PR's commit) and `Imported-From:
// <owner/name>@<sha>` (a commit), which import-public.sh adds, each naming the
// public commit's own sha. `shas` come from all of <ref>'s history (step 1);
// the PRs to close and the other repos' trailers from the private commits since
// the previous private release tag (all of <ref>'s history before the first).
// Only the public repo's count when it is known; the others are reported.
// {range, prs: [[n, slug]] by number, shas, others}.
const TRAILER = /^Imported-From:[ \t]*([\w.-]+\/[\w.-]+)(?:#(\d+))?@([0-9a-f]{7,40})[ \t]*$/gim;
function collectTrailers(repo, sha, version, slug) {
  const ours = (from) => !slug || from.toLowerCase() === slug.toLowerCase();
  const messages = (range) => git(repo, ["log", "--format=%B", "-i", "--grep=^Imported-From:", range]);
  const shas = new Set();
  for (const [, from, , commit] of messages(sha).matchAll(TRAILER)) if (ours(from)) shas.add(commit.toLowerCase());
  const prev = highestTag(repo, version);
  const prs = new Map();
  const others = new Set();
  for (const [, from, number, commit] of messages(prev ? `${prev}..${sha}` : sha).matchAll(TRAILER)) {
    if (!ours(from)) others.add(`${from}${number ? `#${number}` : ""}@${commit.slice(0, 12)}`);
    else if (number && !prs.has(Number(number))) prs.set(Number(number), from);
  }
  return {
    range: prev ? `${prev}..${short(sha)}` : `${short(sha)} and its history`,
    prs: [...prs].sort((a, b) => a[0] - b[0]),
    shas,
    others: [...others],
  };
}

// --- 1. the base --------------------------------------------------------------
// Public main past the last tag is something merged on GitHub, which the release
// commit (the private tree on top of it) would silently revert unless its change
// is in the private tree. So each commit there must be accounted for: a
// non-merge commit when a trailer names its own sha (all 40 hex, or a prefix of
// MIN_PREFIX or more that the clone resolves to that one commit), a merge when
// its combined diff is empty (no content of its own beyond its parents') or a
// trailer names it (recorded once that content is in the private tree). Being an
// ancestor of an imported commit accounts for nothing. [{commit, merge}], oldest
// first.
function unaccountedCommits(clone, tagCommit, originMain, trailers) {
  const prefixes = [...trailers.shas].filter((sha) => sha.length >= MIN_PREFIX && sha.length < 40);
  const named = (commit) => trailers.shas.has(commit) || prefixes.some((prefix) => commit.startsWith(prefix)
    && git(clone, ["rev-parse", "-q", "--verify", `${prefix}^{commit}`], { allowFail: true }) === commit);
  const walk = git(clone, ["rev-list", "--reverse", "--parents", `${tagCommit}..${originMain}`]).split("\n").filter(Boolean);
  const missing = [];
  for (const [commit, ...parents] of walk.map((line) => line.split(" "))) {
    const merge = parents.length > 1;
    if (named(commit)) continue;
    if (merge && !git(clone, ["diff-tree", "--no-commit-id", "--no-color", "--cc", "-p", commit])) continue;
    missing.push({ commit, merge });
  }
  return missing;
}

function findBase(clone, version, originMain, trailers, slug) {
  const last = highestTag(clone);
  if (last) {
    if (compareVersions(version, last) <= 0) refuse(`v${version} is not above the last public release ${last}`);
    const tagCommit = git(clone, ["rev-parse", `${last}^{commit}`]);
    if (tagCommit === originMain) return { base: tagCommit, label: `${last} (${short(tagCommit)})` };
    if (git(clone, ["merge-base", "--is-ancestor", tagCommit, originMain], { allowFail: true }) === null) {
      refuse(`public main (${short(originMain)}) does not descend from ${last} (${short(tagCommit)}), and public main is never rewritten`);
    }
    const missing = unaccountedCommits(clone, tagCommit, originMain, trailers);
    if (missing.length) {
      const repoName = slug || "<owner/name>";
      const listed = missing.map(({ commit, merge }) => git(clone, ["log", "-1", "--format=%H %s", commit])
        + (merge ? " [a merge with content of its own]" : ""));
      refuse(`public main has ${missing.length} commit(s) after ${last} that no Imported-From trailer in the release ref's history `
        + `names by its own sha: something was merged on GitHub, and the release would revert it:\n  ${listed.join("\n  ")}\n`
        + `Import each with scripts/import-public.sh --commit <sha> (not a merge: format-patch skips merges), or, when its change `
        + `is already in the private tree, record it with an empty private commit whose message carries Imported-From: ${repoName}@<sha>; `
        + "then merge that and publish again");
    }
    const ahead = git(clone, ["rev-list", "--count", `${tagCommit}..${originMain}`]);
    return { base: originMain, label: `public main ${short(originMain)} (${last} + ${ahead} accounted-for commit(s))` };
  }
  const count = Number(git(clone, ["rev-list", "--count", originMain]));
  if (count !== 1) {
    refuse(`no v* tag yet (the first release), so public main must be the one parentless snapshot commit; it has ${count} commits`);
  }
  return { base: originMain, label: `the untagged snapshot ${short(originMain)} (first release)` };
}

// --- 2. the stage -------------------------------------------------------------
function buildStage(repo, source, stageRoot) {
  const tree = path.join(stageRoot, "tree");
  fs.mkdirSync(tree);
  // The tar sits beside the tree, never in it.
  const tar = path.join(stageRoot, "tree.tar");
  git(repo, ["archive", "--format=tar", "-o", tar, source.sha]);
  const untar = spawnSync("tar", ["-xf", tar, "-C", tree], { encoding: "utf8" });
  if (untar.status !== 0) throw new Error(`tar -xf failed: ${untar.stderr || untar.error}`);
  fs.rmSync(tar);
  for (const rel of PRIVATE_PATHS) fs.rmSync(path.join(tree, rel), { recursive: true, force: true });
  const overlays = listFiles(tree).filter((rel) => OWNER_OVERLAYS.includes(path.posix.basename(rel)));
  if (overlays.length) refuse(`the stage holds ${overlays.join(", ")}: .gitattributes must export-ignore the owner's overlays`);
  if (source.agentsSymlink && !fs.lstatSync(path.join(tree, "AGENTS.md"), { throwIfNoEntry: false })?.isSymbolicLink()) {
    refuse("AGENTS.md is a symlink at the release ref but not in the stage");
  }
  // Never skipped: without it plugins/index.js would ship naming the private plugins.
  if (!fs.existsSync(path.join(tree, "scripts", "plugins-index.mjs"))) {
    refuse("the stage has no scripts/plugins-index.mjs, so plugins/index.js cannot be regenerated for the plugins that ship");
  }
  const index = spawnSync(process.execPath, ["scripts/plugins-index.mjs", "--write"], { cwd: tree, env: baseEnv, encoding: "utf8" });
  if (index.status !== 0) refuse(`plugins-index --write failed in the stage: ${(index.stderr || index.stdout).trim()}`);
  console.log(`stage: ${index.stdout.trim()}`);
  return tree;
}

// The stage as a tree object in the clone's object db (or, with `objectsDir`,
// in a temp one that reaches the clone's as an alternate). Never touches the
// clone's index, refs or worktree.
function writeStageTree({ cloneGitDir, tree, indexFile, objectsDir = null, cloneObjects }) {
  const env = { ...baseEnv, GIT_INDEX_FILE: indexFile };
  if (objectsDir) Object.assign(env, { GIT_OBJECT_DIRECTORY: objectsDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: cloneObjects });
  const run = (args) => git(tree, [`--git-dir=${cloneGitDir}`, `--work-tree=${tree}`, ...args], { env });
  run(["read-tree", "--empty"]);
  run(["add", "-A", "-f"]);
  return { treeSha: run(["write-tree"]), run };
}

// --- 3. the scans ---------------------------------------------------------------
// Both trees come from the archive, so node_modules is tracked content here and
// scanned like the rest (only .git is skipped).
function hygiene(root, label, denylist) {
  const result = runScan({ root, mode: "root", denylist, user: currentUser(), release: true, skipNodeModules: false });
  if (result.errors.length) refuse(`publish-hygiene (${label}): ${redactDenylist(result.errors.join("; "), denylist)}`);
  if (result.findings.length) {
    refuse(`publish-hygiene (${label}): ${result.findings.length} finding(s)\n${formatFindings(result.findings, denylist)}`);
  }
  return result.files.length;
}

// The plan's `gitleaks detect --no-git --source <dir>` is the pinned 8.30.1's
// `gitleaks dir <dir>` (ci.yml's `secrets` job runs the same subcommand).
function gitleaks(root, label, denylist) {
  const args = ["dir", "--redact", "--no-banner"];
  if (fs.existsSync(path.join(root, ".gitleaks.toml"))) args.push("--config", path.join(root, ".gitleaks.toml"));
  args.push(root);
  const r = spawnSync("gitleaks", args, { cwd: root, env: baseEnv, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.error) refuse(`gitleaks (${label}) did not run: ${r.error.code || r.error.message}`);
  if (r.status !== 0) {
    refuse(`gitleaks (${label}) exit ${r.status}:\n${redactDenylist(`${r.stdout}${r.stderr}`.trim().slice(-3000), denylist)}`);
  }
}

// The lines `git diff <base> <tree>` adds, per added or modified text file at its
// own path (a binary whole), plus SCAN_CONFIG_FILES whole. Returns the file
// count written (0: the diff adds nothing).
function writeAddedLines({ run, base, treeSha, tree, added }) {
  // rel -> binary: --no-renames, so a path's records are an add, a change, a
  // delete, or (a type change) a delete and an add.
  const changed = new Map();
  for (const record of run(["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, treeSha]).split("\0")) {
    if (!record) continue;
    const [adds, , ...rest] = record.split("\t");
    const rel = rest.join("\t");
    if (adds !== "0") changed.set(rel, Boolean(changed.get(rel)) || adds === "-");
  }
  let written = 0;
  for (const [rel, binary] of changed) {
    const from = path.join(tree, rel);
    const to = path.join(added, rel);
    if (!fs.lstatSync(from, { throwIfNoEntry: false })) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (binary) {
      fs.copyFileSync(from, to);
      written += 1;
      continue;
    }
    const patch = run(["diff", "-U0", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", base, treeSha, "--", `:(literal)${rel}`]);
    const lines = [];
    let inHunk = false;
    for (const line of patch.split("\n")) {
      if (line.startsWith("diff --git ")) inHunk = false;
      else if (line.startsWith("@@")) inHunk = true;
      else if (inHunk && line.startsWith("+")) lines.push(line.slice(1));
    }
    if (!lines.length) continue;
    fs.writeFileSync(to, `${lines.join("\n")}\n`);
    written += 1;
  }
  if (written) {
    for (const rel of SCAN_CONFIG_FILES) {
      const from = path.join(tree, rel);
      if (!fs.existsSync(from)) continue;
      fs.mkdirSync(path.dirname(path.join(added, rel)), { recursive: true });
      fs.copyFileSync(from, path.join(added, rel));
    }
  }
  return written;
}

function scanAll({ tree, stageRoot, cloneGitDir, cloneObjects, base, denylist }) {
  const summary = [];
  summary.push(`publish-hygiene --release: ${hygiene(tree, "stage", denylist)} files, clean`);
  gitleaks(tree, "stage", denylist);
  summary.push("gitleaks dir: stage clean");
  const objectsDir = path.join(stageRoot, "objects");
  fs.mkdirSync(objectsDir);
  const { treeSha, run } = writeStageTree({ cloneGitDir, tree, indexFile: path.join(stageRoot, "scan.index"), objectsDir, cloneObjects });
  const added = path.join(stageRoot, "added");
  fs.mkdirSync(added);
  const written = writeAddedLines({ run, base, treeSha, tree, added });
  if (!written) {
    summary.push("added lines: the diff from the base adds nothing (skipped)");
  } else {
    summary.push(`added lines: publish-hygiene --release over ${hygiene(added, "added lines", denylist)} files, clean`);
    gitleaks(added, "added lines", denylist);
    summary.push(`added lines: gitleaks dir over ${written} changed file(s), clean`);
  }
  return { treeSha, summary };
}

// --- 4. the commit, the tag and stable -------------------------------------------
function commitRelease({ clone, cloneGitDir, cloneObjects, tree, stageRoot, scannedTree, base, main, identity, version }) {
  const { treeSha } = writeStageTree({ cloneGitDir, tree, indexFile: path.join(stageRoot, "commit.index"), cloneObjects });
  if (treeSha !== scannedTree) refuse(`the stage changed after the scan (tree ${short(treeSha)}, scanned ${short(scannedTree)})`);
  // Env outranks every config key (author.*, committer.*, user.*): the clone's identity.
  const idEnv = {
    ...baseEnv, GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email,
  };
  const commit = git(clone, ["-c", "commit.gpgsign=false", "commit-tree", treeSha, "-p", base, "-m", `scriptorium v${version}`], { env: idEnv });
  const committed = git(clone, ["ls-tree", "-r", "-z", "--name-only", commit]).split("\0").filter(Boolean).sort();
  const staged = listFiles(tree);
  if (committed.join("\0") !== staged.join("\0")) {
    const missing = staged.filter((rel) => !committed.includes(rel));
    const extra = committed.filter((rel) => !staged.includes(rel));
    refuse(`the release commit's files differ from the stage (missing: ${missing.slice(0, 5).join(" ") || "-"}; extra: ${extra.slice(0, 5).join(" ") || "-"})`);
  }
  const stables = {};
  for (const ref of ["refs/heads/stable", "refs/remotes/origin/stable"]) {
    const at = git(clone, ["rev-parse", "-q", "--verify", `${ref}^{commit}`], { allowFail: true });
    if (at && git(clone, ["merge-base", "--is-ancestor", at, commit], { allowFail: true }) === null) {
      refuse(`${ref} (${short(at)}) is not an ancestor of the release commit, and stable is never rewritten`);
    }
    stables[ref] = at;
  }
  try {
    git(clone, ["update-ref", "-m", `scriptorium v${version}`, "refs/heads/main", commit, main]);
    git(clone, ["reset", "-q", "--hard", "main"]);
    git(clone, ["-c", "tag.gpgsign=false", "-c", "tag.forceSignAnnotated=false",
      "tag", "-a", `v${version}`, "-m", `scriptorium v${version}`, "main"], { env: idEnv });
    git(clone, ["update-ref", "-m", `scriptorium v${version}`, "refs/heads/stable", commit, stables["refs/heads/stable"] || ZERO_SHA]);
  } catch (error) {
    throw new Error(`${error.message}\n  the clone is part-way; to undo: git -C ${shq(clone)} tag -d v${version}; `
      + `git -C ${shq(clone)} update-ref refs/heads/main ${main}; git -C ${shq(clone)} reset --hard main`, { cause: error });
  }
  return commit;
}

// --- 5. the report ------------------------------------------------------------------
function report({ repo, clone, from, source, version, base, identity, slug, trailers, summary, commit }) {
  const tag = `v${version}`;
  console.log(`\nrelease commit ${short(commit)} on the public clone's main (parent ${base.label}), annotated tag ${tag}, stable -> ${tag}`);
  console.log(source.release
    ? `release ref: ${from} (${short(source.sha)}) is ${source.release.after} commit(s) after "release: ${tag}" (${short(source.release.commit)})`
    : `release ref: ${from} (${short(source.sha)}) has no "release: ${tag}" commit in its history`);
  console.log(`public identity: ${identity.name} <${identity.email}> (the clone's repo-local user.name/user.email)`);
  console.log(`\n$ git diff --stat ${short(base.base)} ${tag}`);
  console.log(git(clone, ["diff", "--no-color", "--stat", base.base, tag]) || "  (no change)");
  console.log("\nadded and removed files (git diff --name-status --diff-filter=AD):");
  console.log(git(clone, ["diff", "--no-color", "--no-renames", "--name-status", "--diff-filter=AD", base.base, tag]) || "  (none)");
  console.log("\nscans:");
  for (const line of summary) console.log(`  ${line}`);
  console.log(`\nimported PRs (Imported-From trailers in ${trailers.range}): ${trailers.prs.map(([n]) => `#${n}`).join(" ") || "none"}`);
  for (const other of trailers.others) console.log(`  note: Imported-From ${other} names another repo than ${slug}: not counted`);
  if (!slug && trailers.prs.length) console.log("  note: the clone's origin is not a GitHub URL; the repo below comes from the trailers (--public-repo or SCRIPTORIUM_PUBLIC_REPO sets it)");
  console.log("\nOWNER STEP OS-5 (nothing above was pushed; review it, then run):");
  // Atomic: a rejected main (public main moved since the fetch) creates neither stable nor the tag.
  console.log(`  git -C ${shq(clone)} push --atomic origin main stable refs/tags/${tag}`);
  for (const [n, from] of trailers.prs) console.log(`  gh pr close ${n} --repo ${slug || from} --comment "Released in ${tag}"`);
  console.log(`  git -C ${shq(repo)} tag -a ${tag} -m "scriptorium ${tag}" ${source.sha}`);
  console.log(`  git -C ${shq(repo)} push origin ${tag}`);
}

function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    console.error(USAGE);
    return 2;
  }
  if (!SEMVER.test(opts.version)) refuse(`${opts.version} is not an x.y.z version`);
  const repo = resolveRepo(opts.repo);
  const source = checkSource(repo, opts.from, opts.version);
  const clone = resolveClone(opts.clone, repo);
  const denylist = checkScanners();
  const state = checkClone(clone, opts.version);
  console.log(`public identity: ${state.identity.name} <${state.identity.email}>`);
  const slug = opts.publicRepo || process.env.SCRIPTORIUM_PUBLIC_REPO || state.originSlug;
  if (slug && !SLUG.test(slug)) refuse(`the public repo "${slug}" is not owner/name (--public-repo or SCRIPTORIUM_PUBLIC_REPO)`);
  const trailers = collectTrailers(repo, source.sha, opts.version, slug);
  const base = findBase(clone, opts.version, state.originMain, trailers, slug);
  const stageRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-release-stage-")));
  process.on("exit", () => fs.rmSync(stageRoot, { recursive: true, force: true }));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(130));
  if (isInside(stageRoot, clone) || isInside(stageRoot, repo)) refuse(`the stage ${stageRoot} is inside the clone or the checkout`);
  console.log(`staging ${opts.from} (${short(source.sha)}) in ${stageRoot}`);
  const tree = buildStage(repo, source, stageRoot);
  const cloneGitDir = git(clone, ["rev-parse", "--absolute-git-dir"]);
  const cloneObjects = path.join(commonDir(clone), "objects");
  const scan = scanAll({ tree, stageRoot, cloneGitDir, cloneObjects, base: base.base, denylist });
  const commit = commitRelease({
    clone, cloneGitDir, cloneObjects, tree, stageRoot, scannedTree: scan.treeSha, base: base.base, main: state.main,
    identity: state.identity, version: opts.version,
  });
  report({ repo, clone, from: opts.from, source, version: opts.version, base, identity: state.identity, slug, trailers, summary: scan.summary, commit });
  return 0;
}

// Run only as the entry (a probe may import the helpers). Compared by realpath:
// node names the main module by its realpath, argv[1] as typed.
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`release --publish: ${error instanceof Refusal ? "refused" : "failed"}: ${error?.message || error}`);
    process.exitCode = 1;
  }
}
