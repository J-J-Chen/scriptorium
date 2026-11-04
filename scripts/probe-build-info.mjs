// Unit probe for src/server/core/build-info.js (phase 5 increment 5.8): the
// build identity /api/config `build`, the `[boot] build` mark and
// /api/diagnostics' `build` carry. No server boot.
//   - readBuildInfo with a fake execFileSync over temp roots: no .git -> no git
//     call, null sha and dirty, the version still read; .git as a directory and
//     as a FILE (a worktree) -> git runs; the exact argv of both calls
//     (rev-parse --short=12 HEAD; --no-optional-locks status --porcelain
//     --untracked-files=no), cwd, the 2 s timeout, stdin/stderr ignored, utf8;
//     clean vs dirty output; a throwing or timed-out rev-parse -> nulls and no
//     second call; a failing status -> dirty null, sha kept; ENOBUFS -> dirty;
//     a non-hex answer -> null; no package.json -> version null; the env
//     copied without GIT_DIR and the like, with GIT_TERMINAL_PROMPT=0 and
//     GIT_OPTIONAL_LOCKS=0, and none passed -> no env option.
//   - The same against real git (a temp repository and a worktree of it): the
//     12-hex sha, an untracked file is not dirty, a modified tracked one is.
//   - buildMarkFields: bare tokens, "unknown" for a null.
//   - The module imports no child_process and does nothing at load; server.js
//     reads it once, after its IMPORT_CHECK_EXIT line, and serves that one
//     result as /api/config build, the [boot] build mark and diagnostics' build.
import { execFileSync as realExecFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DIRTY_ARGS,
  GIT_TIMEOUT_MS,
  SHA_ARGS,
  buildMarkFields,
  readBuildInfo,
} from "../src/server/core/build-info.js";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "0123456789ab";

// A root with a package.json (none when version is null) and, optionally, a
// .git directory or file.
function fixtureRoot(name, { version = "1.2.3", git = null } = {}) {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  if (version !== null) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture", version }));
  if (git === "dir") fs.mkdirSync(path.join(dir, ".git"));
  if (git === "file") fs.writeFileSync(path.join(dir, ".git"), "gitdir: /nowhere/.git/worktrees/fixture\n");
  return dir;
}

// A fake execFileSync: records each call; `answer(args)` returns the output
// or throws.
function fakeExec(answer) {
  const calls = [];
  const exec = (cmd, args, options) => {
    calls.push({ cmd, args: [...args], options });
    return answer(args);
  };
  return { calls, exec };
}

const byArgs = ({ sha = `${SHA}\n`, status = "" } = {}) => (args) => {
  const value = args[0] === "rev-parse" ? sha : status;
  if (value instanceof Error) throw value;
  return value;
};

const TMP = tmpDir("build-info");

// The cases below share one root with a .git directory.
let gitCasesRoot = null;
function gitRoot() {
  gitCasesRoot ??= fixtureRoot("git-cases", { git: "dir" });
  return gitCasesRoot;
}
function run(answer) {
  const fake = fakeExec(answer);
  return { build: readBuildInfo({ rootDir: gitRoot(), execFileSync: fake.exec }), calls: fake.calls };
}

function noGitCase() {
  const root = fixtureRoot("no-git");
  const { calls, exec } = fakeExec(byArgs());
  const build = readBuildInfo({ rootDir: root, execFileSync: exec });
  check("no .git: no git call, null sha and dirty, the version read",
    calls.length === 0 && build.version === "1.2.3" && build.sha === null && build.dirty === null, JSON.stringify(build));
}

function gitPresentCases() {
  for (const kind of ["dir", "file"]) {
    const root = fixtureRoot(`git-${kind}`, { git: kind });
    const { calls, exec } = fakeExec(byArgs());
    const build = readBuildInfo({ rootDir: root, execFileSync: exec });
    check(`.git as a ${kind === "dir" ? "directory (a checkout)" : "FILE (a worktree)"}: git runs, twice`,
      calls.length === 2 && build.sha === SHA && build.dirty === false && build.version === "1.2.3", JSON.stringify({ build, calls: calls.length }));
    if (kind !== "file") continue;
    const [head, status] = calls;
    check("the sha call's exact argv: git rev-parse --short=12 HEAD",
      head?.cmd === "git" && JSON.stringify(head.args) === JSON.stringify(["rev-parse", "--short=12", "HEAD"]), JSON.stringify(head?.args));
    check("the dirty call's exact argv: git --no-optional-locks status --porcelain --untracked-files=no",
      status?.cmd === "git" &&
        JSON.stringify(status.args) === JSON.stringify(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]),
      JSON.stringify(status?.args));
    check("the exported argv match what runs", JSON.stringify(SHA_ARGS) === JSON.stringify(head?.args) &&
      JSON.stringify(DIRTY_ARGS) === JSON.stringify(status?.args) && Object.isFrozen(SHA_ARGS) && Object.isFrozen(DIRTY_ARGS));
    check("each call: cwd the root, a 2 s timeout, utf8, stdin and stderr ignored (no TTY prompt)",
      GIT_TIMEOUT_MS === 2000 && calls.every(({ options }) =>
        options.cwd === root && options.timeout === 2000 && options.encoding === "utf8" &&
        JSON.stringify(options.stdio) === JSON.stringify(["ignore", "pipe", "ignore"])),
      JSON.stringify(calls.map((call) => call.options)));
    check("no env given: the child inherits (no env option)", calls.every(({ options }) => !("env" in options)));
  }
}

function dirtyOutputCase() {
  const clean = run(byArgs({ status: "" })).build;
  const blank = run(byArgs({ status: "\n" })).build;
  const dirty = run(byArgs({ status: " M server.js\n" })).build;
  const staged = run(byArgs({ status: "A  new.js\n" })).build;
  check("clean output -> dirty false; any status line -> dirty true",
    clean.dirty === false && blank.dirty === false && dirty.dirty === true && staged.dirty === true,
    JSON.stringify({ clean, blank, dirty, staged }));
}

function throwingHeadCase() {
  const notRepo = Object.assign(new Error("Command failed: git rev-parse"), { status: 128 });
  const { build, calls } = run(byArgs({ sha: notRepo }));
  check("a throwing rev-parse: null sha and dirty, no second call, the version still read",
    build.sha === null && build.dirty === null && calls.length === 1 && build.version === "1.2.3", JSON.stringify({ build, calls: calls.length }));
}

function timeoutCases() {
  const timedOut = Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGTERM" });
  const { build, calls } = run(byArgs({ sha: timedOut }));
  check("a timed-out rev-parse: nulls and no second 2 s wait", build.sha === null && build.dirty === null && calls.length === 1 &&
    build.version === "1.2.3", JSON.stringify(build));
  const statusTimeout = run(byArgs({ status: timedOut })).build;
  check("a timed-out status: dirty null, the sha kept", statusTimeout.sha === SHA && statusTimeout.dirty === null, JSON.stringify(statusTimeout));
}

function noBinaryCase() {
  const missing = Object.assign(new Error("spawnSync git ENOENT"), { code: "ENOENT" });
  const { build } = run(() => {
    throw missing;
  });
  check("no git binary: nulls, never a throw", build.sha === null && build.dirty === null && build.version === "1.2.3");
}

function overflowCase() {
  const overflow = Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" });
  const { build } = run(byArgs({ status: overflow }));
  check("status output past maxBuffer (ENOBUFS): it printed something, so dirty", build.dirty === true, JSON.stringify(build));
}

function oddShaCase() {
  const odd = run(byArgs({ sha: "fatal: ambiguous argument 'HEAD'\n" })).build;
  const empty = run(byArgs({ sha: "" })).build;
  const longer = run(byArgs({ sha: "0123456789abcd\n" })).build;
  check("a non-hex or empty rev-parse answer: null sha; a longer unique prefix is kept",
    odd.sha === null && empty.sha === null && longer.sha === "0123456789abcd", JSON.stringify({ odd, empty, longer }));
}

function packageCases() {
  const root = fixtureRoot("no-package", { version: null, git: "dir" });
  const fake = fakeExec(byArgs());
  const build = readBuildInfo({ rootDir: root, execFileSync: fake.exec });
  const badJson = fixtureRoot("bad-package", { git: "dir" });
  fs.writeFileSync(path.join(badJson, "package.json"), "{ not json");
  const bad = readBuildInfo({ rootDir: badJson, execFileSync: fakeExec(byArgs()).exec });
  const numeric = fixtureRoot("numeric-version", { version: 3 });
  check("no or unreadable package.json, or a non-string version: version null, git still read",
    build.version === null && build.sha === SHA && bad.version === null && bad.sha === SHA &&
      readBuildInfo({ rootDir: numeric, execFileSync: fakeExec(byArgs()).exec }).version === null,
    JSON.stringify({ build, bad }));
}

function badInputCase() {
  const calls = [];
  const bad = [readBuildInfo(), readBuildInfo({ rootDir: "" }), readBuildInfo({ rootDir: gitRoot() })];
  const viaMissingRoot = readBuildInfo({ rootDir: path.join(TMP, "absent"), execFileSync: (...args) => calls.push(args) });
  check("no root or no execFileSync: nulls, never a throw; a missing root runs no git",
    bad.every((build) => build.sha === null && build.dirty === null) && bad[2].version === "1.2.3" &&
      viaMissingRoot.version === null && calls.length === 0, JSON.stringify(bad));
}

function envCase() {
  const env = {
    PATH: "/usr/bin:/bin", HOME: "/Users/fixture", GIT_DIR: "/elsewhere/.git", GIT_WORK_TREE: "/elsewhere",
    GIT_INDEX_FILE: "/elsewhere/index", GIT_CEILING_DIRECTORIES: "/", GIT_TERMINAL_PROMPT: "1",
  };
  const fake = fakeExec(byArgs());
  readBuildInfo({ rootDir: gitRoot(), execFileSync: fake.exec, env });
  const childEnv = fake.calls[0]?.options.env || {};
  check("an env is copied without the variables that point git elsewhere, with no prompt and no optional locks",
    childEnv.PATH === env.PATH && childEnv.HOME === env.HOME && !("GIT_DIR" in childEnv) && !("GIT_WORK_TREE" in childEnv) &&
      !("GIT_INDEX_FILE" in childEnv) && !("GIT_CEILING_DIRECTORIES" in childEnv) && childEnv.GIT_TERMINAL_PROMPT === "0" &&
      childEnv.GIT_OPTIONAL_LOCKS === "0" && env.GIT_DIR === "/elsewhere/.git" && fake.calls[1]?.options.env?.GIT_OPTIONAL_LOCKS === "0",
    JSON.stringify(childEnv));
}

function fakeChecks() {
  noGitCase();
  gitPresentCases();
  dirtyOutputCase();
  throwingHeadCase();
  timeoutCases();
  noBinaryCase();
  overflowCase();
  oddShaCase();
  packageCases();
  badInputCase();
  envCase();
}

function markChecks() {
  const LINE_FIELD = /^[\w.-]+$/;
  const full = buildMarkFields({ version: "0.1.0", sha: SHA, dirty: true });
  const none = buildMarkFields({ version: null, sha: null, dirty: null });
  const odd = buildMarkFields({ version: "1.0.0+build 7", sha: SHA, dirty: false });
  check("buildMarkFields: the three fields in order, bare tokens",
    JSON.stringify(full) === JSON.stringify({ version: "0.1.0", sha: SHA, dirty: "true" }) &&
      JSON.stringify(none) === JSON.stringify({ version: "unknown", sha: "unknown", dirty: "unknown" }) &&
      odd.version === "1.0.0_build_7" && odd.dirty === "false" && Object.values({ ...full, ...none, ...odd }).every((value) => LINE_FIELD.test(value)),
    JSON.stringify({ full, none, odd }));
  check("buildMarkFields with nothing: all unknown, never a throw", buildMarkFields().version === "unknown" && buildMarkFields(undefined).dirty === "unknown");
}

function realGitChecks() {
  const repo = fixtureRoot("real-repo");
  // The probe's own env without any GIT_* a hook or a parent git may have set.
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  };
  const git = (cwd, ...args) =>
    realExecFileSync("git", ["-c", "user.name=Probe Author", "-c", "user.email=probe@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", ...args], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git(repo, "init", "-q");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "one\n");
    git(repo, "add", "package.json", "tracked.txt");
    git(repo, "commit", "-q", "-m", "fixture");
  } catch (error) {
    check("real git: the fixture repository could be made", false, String(error?.message || error).split("\n")[0]);
    return;
  }
  const expected = git(repo, "rev-parse", "--short=12", "HEAD").trim();
  const read = () => readBuildInfo({ rootDir: repo, execFileSync: realExecFileSync, env });
  const clean = read();
  check("real git: a 12-hex sha equal to rev-parse's, clean, the version read",
    /^[0-9a-f]{12}$/.test(clean.sha || "") && clean.sha === expected && clean.dirty === false && clean.version === "1.2.3", JSON.stringify(clean));
  fs.writeFileSync(path.join(repo, "untracked.txt"), "new\n");
  check("real git: an untracked file is not dirty (--untracked-files=no)", read().dirty === false);
  fs.writeFileSync(path.join(repo, "tracked.txt"), "two\n");
  check("real git: a modified tracked file is dirty", read().dirty === true);
  check("real git: status took no index.lock (--no-optional-locks)", !fs.existsSync(path.join(repo, ".git", "index.lock")));
  const worktree = path.join(TMP, "real-worktree");
  try {
    git(repo, "worktree", "add", "-q", "--detach", worktree, "HEAD");
  } catch (error) {
    check("real git: a worktree of it could be made", false, String(error?.message || error).split("\n")[0]);
    return;
  }
  const inWorktree = readBuildInfo({ rootDir: worktree, execFileSync: realExecFileSync, env });
  check("real git: a worktree (.git is a file) reads the same commit, clean",
    fs.statSync(path.join(worktree, ".git")).isFile() && inWorktree.sha === expected && inWorktree.dirty === false, JSON.stringify(inWorktree));
}

function sourceChecks() {
  const moduleSource = fs.readFileSync(path.join(ROOT, "src/server/core/build-info.js"), "utf8");
  const code = moduleSource.replace(/^\s*\/\/.*$/gm, "");
  check("build-info.js imports no child_process (git only through the injected execFileSync)", !/child_process/.test(code));
  const topLevelCalls = code.split("\n").filter((line) => /^(?:readBuildInfo|readVersion|hasGitDir|buildMarkFields)\(|^(?:const|let|var) \w+ = (?:readBuildInfo|readVersion|hasGitDir)\(/.test(line));
  check("build-info.js does nothing at load (no top-level call)", topLevelCalls.length === 0, topLevelCalls.join(" | "));

  const server = fs.readFileSync(path.join(ROOT, "server.js"), "utf8");
  const exitAt = server.indexOf('if (process.argv[2] === "--import-check") process.exit(0);');
  const calls = [...server.matchAll(/readBuildInfo\(/g)].map((match) => match.index);
  check("server.js reads the build once, after its IMPORT_CHECK_EXIT line",
    exitAt > 0 && calls.length === 1 && calls[0] > exitAt, `exit at ${exitAt}, calls at ${calls.join(",")}`);
  const assigned = /const (\w+) = readBuildInfo\(\{ rootDir: REPO_ROOT, [^\n]*\}\);\n/.exec(server);
  const name = assigned?.[1];
  check("server.js reads REPO_ROOT's build into one constant", Boolean(name), assigned?.[0]);
  if (!name) return;
  check("server.js marks it: bootMark(\"build\", buildMarkFields(<it>))", server.includes(`bootMark("build", buildMarkFields(${name}));`));
  const configRoute = server.slice(server.indexOf('app.get("/api/config"'), server.indexOf("// --- Settings (config/settings.js"));
  check("/api/config serves build: {version, sha, dirty} from it",
    new RegExp(`\\n\\s+build: \\{ version: ${name}\\.version, sha: ${name}\\.sha, dirty: ${name}\\.dirty \\},`).test(configRoute));
  check("/api/diagnostics' build takes version, sha and dirty from it (assetVersion and bootId kept)",
    server.includes(`build: { version: ${name}.version, sha: ${name}.sha, dirty: ${name}.dirty, assetVersion: ASSET_VERSION, bootId: BOOT_ID },`) &&
      !/readPackageVersion/.test(server));
}

fakeChecks();
markChecks();
realGitChecks();
sourceChecks();
finish("probe-build-info");
