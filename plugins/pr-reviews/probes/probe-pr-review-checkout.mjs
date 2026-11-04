// Probe for pr-review-checkout.js on REAL temporary git repositories (no
// network): the repository mapping (repositoryDir + githubRepositoryFromRemote)
// and the A12 cleanup of legacy per-run worktrees. The fixture mirrors
// production: the state dir lives inside a host git repository (like
// report-viewer/.logs), the reviewed repository has a REAL submodule that is
// initialized both in the main checkout and inside the legacy worktrees, and
// there are two STATE_DIR/pr-reviews*/checkouts roots. Every git/du call the
// module makes is spied; the probe asserts no prune/deinit/rm, that
// `worktree remove --force` follows the clean check, that refs are deleted
// old-value guarded, that the main checkout's shared git config and submodule
// git dirs are untouched, and that the GET/POST results match the frozen
// contract shapes.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check, finish, requireNeeds } from "../../../scripts/probe-lib.mjs";
import { assertCleanupListShape, assertCleanupResultShape } from "../../../scripts/fixtures/pr-reviews-contract.mjs";
import { createPrReviewCheckout, githubRepositoryFromRemote, LAUNCH_FILE_RETENTION_MS } from "../server/pr-review-checkout.js";

requireNeeds(["git"]);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "probe-pr-review-checkout-")));
const SETUP_ENV = {
  ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
};
for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete SETUP_ENV[name];
// The module inherits process.env: keep the user's global config out of it,
// and plant a bogus GIT_DIR the module must scrub before every `git -C`.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
process.env.GIT_DIR = path.join(root, "not-a-repo.git");

const git = (cwd, ...args) => execFileSync("git", [
  "-c", "user.email=probe@example.test", "-c", "user.name=Review Probe", "-c", "commit.gpgsign=false",
  "-c", "protocol.file.allow=always", "-c", "core.hooksPath=/dev/null", "-C", cwd, ...args,
], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: SETUP_ENV }).trim();
const exists = (file) => { try { fs.lstatSync(file); return true; } catch { return false; } };
const refValue = (repo, ref) => spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8", env: SETUP_ENV }).stdout.trim();
const uuid = (seed) => `${seed}${"0".repeat(8)}`.slice(0, 8) + "-1111-4111-8111-111111111111";
const runIdFor = (seed) => `review_${uuid(seed)}`;
async function rejects(promise, test) {
  try { await promise; return false; } catch (error) { return test(error); }
}
function shapeOk(assertShape, value) {
  try { assertShape(value); return ""; } catch (error) { return error.message; }
}

// Paths under <root>/forbidden are outside the allowed-roots wall.
function allowed(value) {
  if (typeof value !== "string") throw Object.assign(new Error("not a path"), { status: 403 });
  const resolved = path.resolve(value);
  const inside = resolved === root || resolved.startsWith(`${root}${path.sep}`);
  if (!inside || resolved.startsWith(path.join(root, "forbidden"))) throw Object.assign(new Error("outside roots"), { status: 403 });
  return resolved;
}

try {
  // --- githubRepositoryFromRemote ---------------------------------------------------
  {
    const accepted = ["git@github.com:Example/Repo.git", "https://github.com/Example/Repo.git", "ssh://git@github.com/Example/Repo.git", "https://github.com/Example/Repo"];
    check("githubRepositoryFromRemote accepts GitHub https/ssh/scp remotes", accepted.every((remote) => githubRepositoryFromRemote(remote) === "example/repo"));
    const rejected = ["https://evil.test/owner/repo", "git@github.com.evil.test:owner/repo.git", "https://github.com/owner/repo?secret=value", "https://token:secret@github.com/owner/repo", "file:///tmp/repo", "-c core.sshCommand=evil"];
    check("githubRepositoryFromRemote rejects non-GitHub, credentialed and option-like remotes", rejected.every((remote) => githubRepositoryFromRemote(remote) === ""));
  }

  // --- fixture: submodule source, reviewed repo, host repo holding the state dir ----
  const sub = path.join(root, "sub");
  fs.mkdirSync(sub);
  git(sub, "init", "-q", "--initial-branch=main");
  fs.writeFileSync(path.join(sub, "s.txt"), "submodule\n");
  git(sub, "add", "s.txt");
  git(sub, "commit", "-qm", "submodule");

  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "--initial-branch=main");
  fs.writeFileSync(path.join(repo, "r.txt"), "base\n");
  git(repo, "add", "r.txt");
  git(repo, "commit", "-qm", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  git(repo, "submodule", "add", "-q", sub, "vendor/sub");
  git(repo, "commit", "-qm", "add submodule");
  const headSha = git(repo, "rev-parse", "HEAD");
  git(repo, "remote", "add", "origin", "https://github.com/example/repo.git");
  const sharedConfigBefore = fs.readFileSync(path.join(repo, ".git", "config"), "utf8");
  const mainModulesBefore = fs.readdirSync(path.join(repo, ".git", "modules"), { recursive: true }).sort().join("\n");
  check("fixture: the main checkout's submodule is registered in the shared config", /\[submodule "vendor\/sub"\]/.test(sharedConfigBefore));

  const forbiddenRepo = path.join(root, "forbidden", "repo2");
  fs.mkdirSync(forbiddenRepo, { recursive: true });
  git(forbiddenRepo, "init", "-q", "--initial-branch=main");
  fs.writeFileSync(path.join(forbiddenRepo, "x.txt"), "x\n");
  git(forbiddenRepo, "add", "x.txt");
  git(forbiddenRepo, "commit", "-qm", "x");
  const forbiddenHead = git(forbiddenRepo, "rev-parse", "HEAD");

  const host = path.join(root, "host");
  fs.mkdirSync(host);
  git(host, "init", "-q", "--initial-branch=main");
  fs.writeFileSync(path.join(host, ".gitignore"), ".logs/\n");
  git(host, "add", ".gitignore");
  git(host, "commit", "-qm", "host");
  const stateDir = path.join(host, ".logs");
  const rootA = path.join(stateDir, "pr-reviews", "checkouts");
  const rootB = path.join(stateDir, "pr-reviews-old", "checkouts");
  const launches = path.join(stateDir, "pr-reviews", "launches");
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.mkdirSync(launches, { recursive: true, mode: 0o700 });

  // A legacy checkout exactly as the old prepare() made it: a unique ref per
  // run, a detached worktree at that revision; then the submodule initialized.
  function legacyCheckout(checkoutsRoot, seed, { repository = repo, sha = headSha, initSubmodule = true } = {}) {
    const runId = runIdFor(seed);
    const dir = path.join(checkoutsRoot, runId);
    git(repository, "update-ref", `refs/report-viewer/reviews/${runId}`, sha);
    git(repository, "worktree", "add", "-q", "--detach", dir, sha);
    if (initSubmodule) git(dir, "submodule", "update", "-q", "--init");
    return { runId, dir, ref: `refs/report-viewer/reviews/${runId}` };
  }
  const A = legacyCheckout(rootA, "a0000001");                 // clean -> removed
  const B = legacyCheckout(rootA, "b0000002");                 // a live terminal sits inside -> in use
  const C = legacyCheckout(rootA, "c0000003");                 // modified tracked file -> dirty
  fs.writeFileSync(path.join(C.dir, "r.txt"), "agent edit\n");
  const D = legacyCheckout(rootA, "d0000004");                 // untracked file inside the submodule -> dirty
  fs.writeFileSync(path.join(D.dir, "vendor", "sub", "notes.txt"), "scratch\n");
  const E = { runId: runIdFor("e0000005") };                   // plain folder, no .git -> not-a-worktree
  E.dir = path.join(rootA, E.runId);
  fs.mkdirSync(E.dir);
  fs.writeFileSync(path.join(E.dir, "keep.txt"), "not a worktree\n");
  const F = legacyCheckout(rootA, "f0000006");                 // clean status but a local commit -> dirty
  fs.writeFileSync(path.join(F.dir, "r.txt"), "committed by the agent\n");
  git(F.dir, "commit", "-qam", "local work");
  const G = legacyCheckout(rootA, "a0000007");                 // ref moved since -> removed, ref kept
  git(repo, "update-ref", G.ref, baseSha);
  const H = legacyCheckout(rootB, "a0000008");                 // second root, no run record -> removed
  const I = legacyCheckout(rootA, "a0000009", { repository: forbiddenRepo, sha: forbiddenHead, initSubmodule: false }); // repo outside the wall
  const M = legacyCheckout(rootA, "a000000a");                 // locked worktree -> git refuses a single --force
  git(repo, "worktree", "lock", M.dir);
  const N = legacyCheckout(rootA, "a000000b");                 // becomes in use between the scan and its removal
  const P = legacyCheckout(rootA, "a000000c", { initSubmodule: false }); // admin dir gone (pruned elsewhere) -> not-a-worktree
  fs.rmSync(path.join(repo, ".git", "worktrees", P.runId), { recursive: true });
  // Never considered: a symlinked run folder, a run checkout outside every root,
  // and a folder whose name is not a run id.
  const elsewhere = legacyCheckout(path.join(root, "elsewhere"), "a000000d");
  const J = path.join(rootA, runIdFor("a000000e"));
  fs.symlinkSync(elsewhere.dir, J);
  fs.mkdirSync(path.join(rootA, "notes"));

  const T_B = uuid("7b000001");
  const T_N = uuid("7e000002");
  const runs = [
    { id: A.runId, state: "finished", headSha, terminalId: uuid("7a000001"), checkoutPath: A.dir, repoPath: repo },
    { id: B.runId, state: "waiting", headSha, terminalId: T_B, checkoutPath: B.dir, repoPath: repo },
    { id: C.runId, state: "finished", headSha, terminalId: uuid("7c000001"), checkoutPath: C.dir, repoPath: repo },
    { id: D.runId, state: "finished", headSha, terminalId: uuid("7d000001"), checkoutPath: D.dir, repoPath: repo },
    { id: E.runId, state: "failed", headSha, checkoutPath: E.dir, repoPath: repo },
    { id: F.runId, state: "finished", headSha, terminalId: uuid("7f000001"), checkoutPath: F.dir, repoPath: repo },
    { id: G.runId, state: "finished", headSha, terminalId: uuid("70000007"), checkoutPath: G.dir, repoPath: repo },
    { id: I.runId, state: "finished", headSha: forbiddenHead, terminalId: uuid("70000009"), checkoutPath: I.dir, repoPath: forbiddenRepo },
    { id: M.runId, state: "finished", headSha, terminalId: uuid("7000000a"), checkoutPath: M.dir, repoPath: repo },
    { id: N.runId, state: "finished", headSha, terminalId: T_N, checkoutPath: N.dir, repoPath: repo },
    { id: P.runId, state: "interrupted", headSha, terminalId: uuid("7000000c"), checkoutPath: P.dir, repoPath: repo },
    { id: elsewhere.runId, state: "finished", headSha, terminalId: uuid("7000000d"), checkoutPath: elsewhere.dir, repoPath: repo },
    { id: runIdFor("a000000f"), state: "preparing", headSha, terminalId: uuid("6f000006") },
  ];

  // --- launch descriptors -------------------------------------------------------------
  const old = (Date.now() - LAUNCH_FILE_RETENTION_MS - 60_000) / 1000;
  function launchFile(name, body, { stale = true } = {}) {
    const file = path.join(launches, name);
    fs.writeFileSync(file, body, { mode: 0o600 });
    if (stale) fs.utimesSync(file, old, old);
    return file;
  }
  const descriptor = (id, expiresAt) => JSON.stringify({ version: 1, terminalId: id, prompt: "private", expiresAt });
  const staleFiles = [
    launchFile(`${uuid("6a000001")}.json.claimed`, descriptor(uuid("6a000001"), old * 1000)),   // old receipt
    launchFile(`${uuid("6b000002")}.json`, descriptor(uuid("6b000002"), old * 1000)),            // expired, unclaimed
    launchFile(`${uuid("6c000003")}.json.4242.tmp`, "{"),                                         // writer leftover
    launchFile(`${uuid("6d000004")}.json`, "not json"),                                            // unreadable and old
  ];
  const keptFiles = [
    launchFile(`${uuid("6e000005")}.json.claimed`, descriptor(uuid("6e000005"), Date.now()), { stale: false }), // fresh receipt
    launchFile(`${uuid("6e000007")}.json`, descriptor(uuid("6e000007"), Date.now() + 15_000), { stale: false }), // pending launch
    launchFile(`${uuid("6f000006")}.json.claimed`, descriptor(uuid("6f000006"), old * 1000)),    // a 'preparing' run's receipt
    launchFile("notes.txt", "unrelated"),
  ];
  const outsideTarget = path.join(root, "outside-launch.json");
  fs.writeFileSync(outsideTarget, "{}");
  const linkedLaunch = path.join(launches, `${uuid("6e000008")}.json.claimed`);
  fs.symlinkSync(outsideTarget, linkedLaunch);
  fs.lutimesSync(linkedLaunch, old, old);
  keptFiles.push(linkedLaunch);

  // --- the module, with every subprocess spied ------------------------------------------
  const calls = [];
  const warnings = [];
  const checkout = createPrReviewCheckout({
    root: rootA,
    assertPathAllowed: allowed,
    log: { warn: (line) => warnings.push(line) },
    execFileImpl(file, args, options, callback) {
      calls.push({ file, args: [...args], env: options.env });
      return execFile(file, args, options, callback);
    },
  });
  check("prepare() is gone; the cleanup API is present", !("prepare" in checkout) &&
    ["githubRepositoryFromRemote", "repositoryDir", "listLegacyCheckouts", "removeLegacyCheckouts"].every((name) => typeof checkout[name] === "function"));

  // --- repositoryDir ------------------------------------------------------------------------
  check("repositoryDir returns the realpath of a mapped checkout whose origin matches", (await checkout.repositoryDir(repo, "example/repo")) === repo);
  check("repositoryDir rejects a relative path (repository_unmapped)", await rejects(checkout.repositoryDir("relative/path", "example/repo"), (error) => error.code === "repository_unmapped"));
  check("repositoryDir rejects a missing folder (repository_unavailable)", await rejects(checkout.repositoryDir(path.join(root, "missing"), "example/repo"), (error) => error.code === "repository_unavailable"));
  check("repositoryDir rejects a folder outside the allowed roots (repository_unavailable)", await rejects(checkout.repositoryDir(forbiddenRepo, "example/repo"), (error) => error.code === "repository_unavailable"));
  check("repositoryDir rejects an origin for another repository (repository_mismatch)", await rejects(checkout.repositoryDir(repo, "example/other"), (error) => error.code === "repository_mismatch"));
  const scrubbed = calls.every((call) => call.env && !("GIT_DIR" in call.env) && call.env.GIT_TERMINAL_PROMPT === "0");
  check("every git call scrubs an inherited GIT_DIR and disables prompts", scrubbed);

  // --- GET: listLegacyCheckouts (read-only) ----------------------------------------------------
  const roots = [rootA, rootB, path.join(stateDir, "pr-reviews-missing", "checkouts")];
  const liveMap = new Map([[path.join(B.dir, "vendor", "sub"), T_B], [path.join(root, "unrelated"), uuid("7f00000f")]]);
  check("listLegacyCheckouts requires the live terminal folders", await rejects(checkout.listLegacyCheckouts({ runs, roots, launchDirectory: launches }), (error) => error.code === "invalid_cleanup_input"));
  const callsBeforeList = calls.length;
  const list = await checkout.listLegacyCheckouts({ runs, roots, liveCwds: liveMap, launchDirectory: launches });
  const listCalls = calls.slice(callsBeforeList);
  const shapeError = shapeOk(assertCleanupListShape, list);
  check("GET result matches the CleanupList contract", !shapeError, shapeError);
  const ids = (rows) => rows.map((row) => row.runId).sort();
  check("candidates = the clean, unused worktrees in every pr-reviews* root",
    JSON.stringify(ids(list.candidates)) === JSON.stringify([A.runId, G.runId, H.runId, M.runId, N.runId].sort()), ids(list.candidates).join(","));
  check("in use = the checkout a live terminal sits inside, with its terminal id",
    list.inUse.length === 1 && list.inUse[0].runId === B.runId && list.inUse[0].terminalId === T_B);
  const reasons = Object.fromEntries(list.skipped.map((row) => [row.runId, row.reason]));
  check("skipped: modified file and untracked submodule content are dirty", reasons[C.runId] === "dirty" && reasons[D.runId] === "dirty");
  check("skipped: a local commit on the detached HEAD is dirty", reasons[F.runId] === "dirty");
  check("skipped: a plain folder and an orphaned worktree are not-a-worktree", reasons[E.runId] === "not-a-worktree" && reasons[P.runId] === "not-a-worktree");
  check("skipped: a worktree of a repository outside the allowed roots is unmapped-repo", reasons[I.runId] === "unmapped-repo");
  const listedPaths = [...list.candidates, ...list.inUse, ...list.skipped].map((row) => row.path);
  check("symlinked, outside-root and non-run folders are never listed",
    !listedPaths.includes(J) && !listedPaths.includes(elsewhere.dir) && !listedPaths.some((p) => p.endsWith("/notes")) && listedPaths.length === 12);
  check("every listed path is a direct child of a checkouts root",
    listedPaths.every((p) => [rootA, rootB].includes(path.dirname(p))));
  const allRows = [...list.candidates, ...list.inUse, ...list.skipped];
  check("bytes come from du (positive integers) and totalBytes sums every listed row",
    allRows.every((row) => Number.isSafeInteger(row.bytes) && row.bytes > 0) && list.totalBytes === allRows.reduce((sum, row) => sum + row.bytes, 0));
  check("stale launch descriptors are counted (old receipt, expired, temp leftover, unreadable)", list.staleLaunchFiles === staleFiles.length, String(list.staleLaunchFiles));
  check("GET makes no write: no remove/update-ref/prune/deinit/worktree add", listCalls.every(({ args }) =>
    !args.some((arg) => ["remove", "update-ref", "prune", "deinit", "add", "lock", "unlock", "gc"].includes(arg))));
  check("GET left every checkout, ref and launch file in place",
    [A, B, C, D, F, G, H, M, N].every((item) => exists(item.dir) && refValue(repo, item.ref)) &&
    [...staleFiles, ...keptFiles].every(exists));
  check("git status runs with submodules included and optional locks off",
    listCalls.filter(({ args }) => args.includes("status")).every(({ args, env }) => args.includes("--ignore-submodules=none") && args.includes("--porcelain") && env.GIT_OPTIONAL_LOCKS === "0"));
  check("worktree-scoped git calls set GIT_CEILING_DIRECTORIES to the checkouts root",
    listCalls.filter(({ file, args }) => file === "git" && [rootA, rootB].includes(path.dirname(args[1]))).every(({ args, env }) => env.GIT_CEILING_DIRECTORIES === path.dirname(args[1])));

  {
    // A plain Set (what server.js's listLiveCwds returns): the terminal id comes
    // from the run record; an in-use folder with no run record is withheld
    // from the listing (never offered for removal).
    const setList = await checkout.listLegacyCheckouts({ runs, roots, liveCwds: new Set([B.dir, path.join(H.dir, "vendor")]), launchDirectory: launches });
    check("Set input: in-use terminal id falls back to the run's terminalId", setList.inUse.length === 1 && setList.inUse[0].runId === B.runId && setList.inUse[0].terminalId === T_B);
    check("Set input: an in-use folder without a known terminal is withheld, never a candidate",
      ![...setList.candidates, ...setList.inUse, ...setList.skipped].some((row) => row.runId === H.runId));
    const emptyList = await checkout.listLegacyCheckouts({ runs: [], roots: [path.join(root, "none")], liveCwds: new Set(), launchDirectory: path.join(root, "no-launches") });
    check("no roots and no launch dir -> the empty contract example", JSON.stringify(emptyList) === JSON.stringify({ candidates: [], inUse: [], skipped: [], totalBytes: 0, staleLaunchFiles: 0 }));
  }

  // --- POST: removeLegacyCheckouts --------------------------------------------------------------
  let liveReads = 0;
  const liveNow = () => {
    liveReads += 1;
    // N becomes busy after the initial scan: the per-item re-read must catch it.
    return liveReads === 1 ? new Map(liveMap) : new Map([...liveMap, [N.dir, T_N]]);
  };
  const callsBeforeRemove = calls.length;
  const listedBytes = Object.fromEntries(allRows.map((row) => [row.runId, row.bytes]));
  const result = await checkout.removeLegacyCheckouts({ runs, roots, liveCwds: liveNow, launchDirectory: launches });
  const removeCalls = calls.slice(callsBeforeRemove);
  const resultError = shapeOk(assertCleanupResultShape, result);
  check("POST result matches the CleanupResult contract", !resultError, resultError);
  check("removed = the clean candidates (A, G, H)", JSON.stringify(ids(result.removed)) === JSON.stringify([A.runId, G.runId, H.runId].sort()), ids(result.removed).join(","));
  check("freedBytes sums the removed checkouts' du sizes",
    result.freedBytes === result.removed.reduce((sum, row) => sum + row.bytes, 0) && result.removed.every((row) => row.bytes === listedBytes[row.runId]));
  const skippedBy = Object.fromEntries(result.skipped.map((row) => [row.runId, row]));
  check("in-use checkouts are skipped with detail null", skippedBy[B.runId]?.reason === "in-use" && skippedBy[B.runId].detail === null);
  check("a checkout that became busy after the scan is skipped (live folders re-read per item)", skippedBy[N.runId]?.reason === "in-use" && exists(N.dir) && liveReads > 2);
  check("dirty details count modified files", skippedBy[C.runId]?.reason === "dirty" && skippedBy[C.runId].detail === "1 modified file" &&
    skippedBy[D.runId]?.reason === "dirty" && skippedBy[D.runId].detail === "1 modified file");
  check("a local commit is reported as dirty with its count", skippedBy[F.runId]?.reason === "dirty" && skippedBy[F.runId].detail === "1 local commit not on any branch");
  check("not-a-worktree and unmapped-repo carry over to POST", skippedBy[E.runId]?.reason === "not-a-worktree" && skippedBy[P.runId]?.reason === "not-a-worktree" && skippedBy[I.runId]?.reason === "unmapped-repo");
  check("a locked worktree is git-failed with the exit code (never forced twice)",
    skippedBy[M.runId]?.reason === "git-failed" && skippedBy[M.runId].detail === "git worktree remove exited 128" && exists(M.dir));
  check("removed checkouts are gone; every skipped one is intact",
    [A, G, H].every((item) => !exists(item.dir)) && [B, C, D, F, M, N, P].every((item) => exists(item.dir)) && exists(path.join(E.dir, "keep.txt")) && exists(I.dir));
  check("dirty work survives (modified file, submodule scratch, local commit)",
    fs.readFileSync(path.join(C.dir, "r.txt"), "utf8") === "agent edit\n" && exists(path.join(D.dir, "vendor", "sub", "notes.txt")) &&
    git(F.dir, "log", "-1", "--format=%s") === "local work");
  check("symlinked and outside-root checkouts are untouched", exists(J) && exists(elsewhere.dir) && exists(path.join(rootA, "notes")));
  const worktreeList = git(repo, "worktree", "list", "--porcelain");
  check("git no longer lists the removed worktrees, and their admin dirs are gone",
    [A, G, H].every((item) => !worktreeList.includes(item.dir) && !exists(path.join(repo, ".git", "worktrees", item.runId))));
  check("removed runs' refs are deleted (run head, and read-back value when no run record)", !refValue(repo, A.ref) && !refValue(repo, H.ref));
  check("a ref that moved since the review is kept (old-value guard)", refValue(repo, G.ref) === baseSha && warnings.some((line) => line.includes(G.ref)));
  check("skipped checkouts keep their refs at the reviewed head", [B, C, D, F, M, N].every((item) => refValue(repo, item.ref) === headSha));
  check("the main checkout's shared git config is byte-identical (no submodule deinit)", fs.readFileSync(path.join(repo, ".git", "config"), "utf8") === sharedConfigBefore);
  check("the main checkout's submodule git dirs are untouched and still initialized",
    fs.readdirSync(path.join(repo, ".git", "modules"), { recursive: true }).sort().join("\n") === mainModulesBefore && /^[0-9a-f]{40} vendor\/sub\b/.test(git(repo, "submodule", "status")));
  check("the host repository holding the state dir is untouched", git(host, "status", "--porcelain") === "" && git(host, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length === 1);

  const argvOf = (call) => [call.file, ...call.args];
  check("POST never runs prune, submodule deinit, rm, or a doubled --force",
    removeCalls.every((call) => call.file !== "rm" && !call.args.some((arg) => ["prune", "deinit", "-rf"].includes(arg)) && call.args.filter((arg) => arg === "--force").length <= 1));
  const removes = removeCalls.filter((call) => call.args.includes("worktree") && call.args.includes("remove"));
  check("every worktree remove is `--force` on a path inside a checkouts root",
    removes.length === 4 && removes.every((call) => call.args.at(-2) === "--force" && [rootA, rootB].includes(path.dirname(call.args.at(-1)))));
  check("--force only after that checkout's clean status and worktree-list checks", removes.every((call) => {
    const target = call.args.at(-1);
    const at = removeCalls.indexOf(call);
    const before = removeCalls.slice(0, at);
    const statusAt = before.findLastIndex((c) => c.args[1] === target && c.args.includes("status"));
    const listAt = before.findLastIndex((c) => c.args.includes("worktree") && c.args.includes("list"));
    return statusAt >= 0 && listAt >= 0;
  }));
  const updateRefs = removeCalls.filter((call) => call.args.includes("update-ref"));
  check("every update-ref is `-d <ref> <oldSha>` (old-value guarded)",
    updateRefs.length === 3 && updateRefs.every((call) => {
      const at = call.args.indexOf("update-ref");
      const [flag, ref, oldSha, ...rest] = call.args.slice(at + 1);
      return flag === "-d" && /^refs\/report-viewer\/reviews\/review_[0-9a-f-]{36}$/.test(ref) && /^[0-9a-f]{40}$/.test(oldSha) && rest.length === 0;
    }), updateRefs.map((call) => argvOf(call).join(" ")).join(" | "));
  check("update-ref only follows a successful removal", updateRefs.every((call) => {
    const ref = call.args[call.args.indexOf("update-ref") + 2];
    return [A, G, H].some((item) => item.ref === ref);
  }));

  check("stale launch descriptors are removed; fresh, pending, protected, symlinked and unrelated files stay",
    result.removedLaunchFiles === staleFiles.length && staleFiles.every((file) => !exists(file)) && keptFiles.every(exists) && exists(outsideTarget));

  // --- idempotent re-run, then concurrent callers ---------------------------------------------------
  const busy = new Map([...liveMap, [N.dir, T_N]]);
  const again = await checkout.removeLegacyCheckouts({ runs, roots, liveCwds: busy, launchDirectory: launches });
  check("a second POST removes nothing new and reports the same skips",
    again.removed.length === 0 && again.removedLaunchFiles === 0 && again.freedBytes === 0 &&
    JSON.stringify(again.skipped.map((row) => [row.runId, row.reason]).sort()) === JSON.stringify(result.skipped.map((row) => [row.runId, row.reason]).sort()));
  const Q = legacyCheckout(rootA, "a0000010");
  const [first, second] = await Promise.all([
    checkout.removeLegacyCheckouts({ runs, roots, liveCwds: busy, launchDirectory: launches }),
    checkout.removeLegacyCheckouts({ runs, roots, liveCwds: busy, launchDirectory: launches }),
  ]);
  check("concurrent POSTs are serialized: one removes, the other finds nothing",
    first.removed.map((row) => row.runId).join() === Q.runId && second.removed.length === 0 && !exists(Q.dir) && !shapeOk(assertCleanupResultShape, second));
  check("no git call anywhere inherited GIT_DIR", calls.filter((call) => call.file === "git").every((call) => !("GIT_DIR" in call.env)));
} catch (error) {
  check("probe ran to completion", false, error?.stack || String(error));
} finally {
  spawnSync("/usr/bin/pkill", ["-f", root]);
  fs.rmSync(root, { recursive: true, force: true });
}

finish("probe-pr-review-checkout");
