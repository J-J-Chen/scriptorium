#!/usr/bin/env node
// probe-release-publish.mjs — the release contract's scripts (phase 5
// increment 5.11, docs/operations.md#releases), git-only. In one rv- temp dir:
// a fictional PRIVATE repo (package.json 0.2.0, a CHANGELOG with its [0.2.0]
// section, the owner overlay and the cswap-accounts plugin export-ignored, two
// more plugins and a plugins/index.js naming all three, the real
// plugins-index/changelog/check-upgrade-notes/wt/release scripts copied in, and
// Imported-From trailers), a bare PUBLIC repo whose main is the one parentless
// 0.1.0 snapshot, and a clone of it holding a fictional public identity. PATH
// is a temp dir of stubs (gitleaks, npm, gh) and links to the few real tools
// the scripts run, so the real gh, npm and gitleaks are never reached.
//
// It pins scripts/release-publish.mjs (through scripts/release.sh --publish
// too): every refusal (version mismatch, dirty clone, a denylist token or a
// fake secret in the stage, a denylist token in a tracked node_modules file, a
// stage without plugins-index, [Unreleased] entries at the ref, gitleaks
// absent, no denylist, a shallow or single-branch clone, a first-release main
// of two commits, a public commit not accounted for by its own sha) leaves the
// clone's HEAD, branches, tags and worktree as they were; a clean first release
// makes the commit (the clone's identity, parent the snapshot), the annotated
// tag and stable, strips the private paths, regenerates plugins/index.js and
// prints the owner's commands (one atomic push); a second release builds on an
// imported public commit (the repo from SCRIPTORIUM_PUBLIC_REPO); a third
// refuses an unimported commit under an imported one and an evil merge, then
// passes a clean merge, a 12-hex prefix and recorded commits. No run ever
// changes the bare repo's refs (only the probe's simulated owner push does).
// Then scripts/release.sh prepare's guards and its release commit, and
// scripts/import-public.sh's --commit and PR imports (each commit's own sha in
// its trailer, authorship, the refusals).
//
// Run: node scripts/probe-release-publish.mjs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish, requireNeeds, tmpDir } from "./probe-lib.mjs";
import { renderIndex } from "./plugins-index.mjs";
import { rootPublishFiles } from "./probe-publish-hygiene.mjs";
import { publicSlugFromUrl } from "./release-publish.mjs";

requireNeeds(["git"]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPTS = path.join(ROOT, "scripts");

// A hook's or a caller's repo location never redirects these git calls
// (probe-publish-hygiene's list), and no identity variable outranks a fixture's.
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const DROPPED = new Set([...GIT_LOCATION_ENV, "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]);
const baseEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !DROPPED.has(key) && !/^(SCRIPTORIUM_|REPORT_VIEWER_|GH_|GITHUB_|GITLEAKS_)/.test(key)));
const gitEnv = { ...baseEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

const PRIVATE_ID = { name: "Widget Dev", email: "widget-dev@example.invalid" };
const PUBLIC_ID = { name: "Widgets Release", email: "widgets-release@example.invalid" };
const CONTRIB_ID = { name: "Public Contributor", email: "public-contributor@example.invalid" };
const SLUG = "acme/widgets";
// Built at run time, so this file never carries the literals the scans hunt for.
const DENY_TOKEN = ["zorble", "factory"].join("");
const LEAK_RE = ["FAKE", "-LEAK-", "[0-9]+"].join("");
const LEAK = ["FAKE", "-LEAK-", "424242"].join("");
const hex40 = (seed) => seed.repeat(40).slice(0, 40);

// A check whose detail prints only when it fails.
const verify = (name, ok, detail = "") => check(name, ok, ok ? "" : detail);

const tmp = fs.realpathSync(tmpDir("release-publish", { reap: true }));
const at = (...parts) => path.join(tmp, ...parts);

function git(cwd, args, env = gitEnv) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} (in ${cwd}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}
const tryGit = (cwd, args) => {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
};
// The fixtures' commits: a fictional identity, no signing, no hooks.
const commitAs = (cwd, who, message, extra = []) => git(cwd, [
  "-c", `user.name=${who.name}`, "-c", `user.email=${who.email}`, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
  "commit", "-q", "--no-verify", ...extra, "-m", message,
]);
function write(root, rel, content) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
// A repo where every git call (the scripts' included) runs without hooks or
// signing, as `who`.
function configure(dir, who) {
  for (const [key, value] of [["user.name", who.name], ["user.email", who.email], ["core.hooksPath", "/dev/null"], ["commit.gpgsign", "false"]]) {
    git(dir, ["config", "--local", key, value]);
  }
}
function initRepo(dir, who, { bare = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q", "--template=", "-b", "main", ...(bare ? ["--bare"] : [])]);
  if (!bare) configure(dir, who);
}
function cloneOf(bare, dir, who) {
  git(tmp, ["clone", "-q", "--template=", bare, dir]);
  configure(dir, who);
}

// --- PATH: stubs and links to the real tools --------------------------------
function which(name) {
  for (const dir of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not here */
    }
  }
  return null;
}
const tools = at("tools");
const stubs = at("stubs");
fs.mkdirSync(tools);
fs.mkdirSync(stubs);
fs.symlinkSync(process.execPath, path.join(tools, "node"));
for (const name of ["git", "tar", "bash", "sh", "cat", "cp", "dirname", "basename", "mktemp", "rm", "mkdir", "ln", "cksum", "cut", "grep", "env"]) {
  const real = which(name);
  if (real) fs.symlinkSync(real, path.join(tools, name));
}
const GREP = which("grep") || "/usr/bin/grep";
function stub(name, body) {
  fs.writeFileSync(path.join(stubs, name), `#!/bin/bash\n${body}`, { mode: 0o755 });
}
// gitleaks: `dir --redact --no-banner [--config f] <dir>`; a hit is LEAK_RE anywhere
// under <dir>. GITLEAKS_STUB_COPY keeps a copy of each dir it scanned.
stub("gitleaks", `printf '%s\\n' "$*" >>"\${GITLEAKS_STUB_LOG:-/dev/null}"
[[ "\${1:-}" == dir ]] || { echo "gitleaks stub: expected dir" >&2; exit 2; }
shift
while [[ $# -gt 1 ]]; do
  case "$1" in
    --redact | --no-banner) shift ;;
    --config) [[ -f "\${2:-}" ]] || { echo "gitleaks stub: no config \${2:-}" >&2; exit 2; }; shift 2 ;;
    *) echo "gitleaks stub: unexpected $1" >&2; exit 2 ;;
  esac
done
[[ -d "\${1:-}" ]] || { echo "gitleaks stub: no dir" >&2; exit 2; }
if [[ -n "\${GITLEAKS_STUB_COPY:-}" ]]; then cp -R "$1" "$GITLEAKS_STUB_COPY/"; fi
if ${GREP} -rqE '${LEAK_RE}' "$1"; then echo "Finding:     REDACTED"; echo "leaks found: 1" >&2; exit 1; fi
echo "no leaks found" >&2
`);
// npm: NPM_STUB_TOUCH names a file it leaves behind (relative to its cwd).
stub("npm", `printf '%s\\n' "$*" >>"\${NPM_STUB_LOG:-/dev/null}"
if [[ -n "\${NPM_STUB_TOUCH:-}" ]]; then printf 'left behind\\n' >"$NPM_STUB_TOUCH"; fi
exit "\${NPM_STUB_EXIT:-0}"
`);
stub("gh", `printf '%s\\n' "$*" >>"\${GH_STUB_LOG:-/dev/null}"
case "\${1:-} \${2:-}" in
  "run list") cat "\${GH_STUB_RUNS:-/dev/null}" ;;
  "pr view") printf '%s\\n' "\${GH_STUB_HEAD:-}" ;;
  "pr diff") cat "\${GH_STUB_PATCH:-/dev/null}" ;;
  *) echo "gh stub: unexpected $*" >&2; exit 9 ;;
esac
`);
const home = at("home");
fs.mkdirSync(home);
const denylist = at("denylist.txt");
fs.writeFileSync(denylist, `# fictional entries\n${DENY_TOKEN}\n`);

// Every script run: the stubs and tools only, a temp HOME (so no default
// denylist or global config is ever read), the fixture denylist, and TMPDIR
// here, so a stage or patch file a run leaves behind is reaped with the rest.
const runEnv = (extra = {}) => {
  const env = {
    ...gitEnv, PATH: `${stubs}${path.delimiter}${tools}`, HOME: home, TMPDIR: tmp, SCRIPTORIUM_PUBLISH_DENYLIST: denylist, ...extra,
  };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return env;
};
function run(cmd, args, { cwd, env = {} } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: runEnv(env), encoding: "utf8", timeout: 120_000, maxBuffer: 64 << 20 });
  return { status: r.status, signal: r.signal, out: r.stdout || "", err: `${r.stderr || ""}${r.error ? String(r.error) : ""}` };
}
const tail = (r) => `exit ${r.status}${r.signal ? ` (${r.signal})` : ""}: ${`${r.out}\n${r.err}`.trim().slice(-1500)}`;
const publish = (args, opts = {}) => run(process.execPath, [path.join(SCRIPTS, "release-publish.mjs"), ...args], { cwd: priv, ...opts });

// --- the fixtures -------------------------------------------------------------
const CHANGELOG_HEAD = "# Changelog\n\nThe widgets fixture's changelog.\n\n";
const RELEASE_020 = "## [0.2.0] - 2026-11-02\n\n### Added\n\n- The first tagged release of the widgets fixture.\n";
const plugin = (id, order) => `export default { id: "${id}", title: "${id}", order: ${order} };\n`;
const priv = at("private");
initRepo(priv, PRIVATE_ID);
write(priv, "package.json", json({ name: "widgets-fixture", version: "0.2.0", private: true, type: "module" }));
write(priv, "package-lock.json", json({
  name: "widgets-fixture", version: "0.2.0", lockfileVersion: 3, requires: true,
  packages: { "": { name: "widgets-fixture", version: "0.2.0" } },
}));
write(priv, "CHANGELOG.md", `${CHANGELOG_HEAD}## [Unreleased]\n\n${RELEASE_020}`);
write(priv, "README.md", "# widgets\n\nA fixture app.\n");
write(priv, ".gitattributes", "CLAUDE.local.md export-ignore\nplugins/cswap-accounts export-ignore\n");
write(priv, ".gitleaks.toml", "title = \"widgets fixture\"\n");
write(priv, "CLAUDE.md", "# widgets guide\n");
fs.symlinkSync("CLAUDE.md", path.join(priv, "AGENTS.md"));
write(priv, "CLAUDE.local.md", "# the owner's runbook (fixture)\n");
write(priv, "plugins/cswap-accounts/manifest.js", plugin("cswap-accounts", 90));
write(priv, "plugins/alpha/manifest.js", plugin("alpha", 10));
write(priv, "plugins/beta/manifest.js", plugin("beta", 20));
// Stale on purpose: the archive keeps it naming the export-ignored plugin.
write(priv, "plugins/index.js", renderIndex(["alpha", "beta", "cswap-accounts"].map((id) => ({ id, hasServer: false }))));
fs.mkdirSync(path.join(priv, "scripts"));
for (const file of ["plugins-index.mjs", "changelog.mjs", "check-upgrade-notes.mjs", "wt.sh", "release.sh"]) {
  fs.copyFileSync(path.join(SCRIPTS, file), path.join(priv, "scripts", file));
  fs.chmodSync(path.join(priv, "scripts", file), fs.statSync(path.join(SCRIPTS, file)).mode);
}
git(priv, ["add", "-A"]);
commitAs(priv, PRIVATE_ID, `widgets: the 0.2.0 tree\n\nImported-From: ${SLUG}#17@${hex40("5eed")}`);
write(priv, "README.md", "# widgets\n\nA fixture app.\n\nRun it with node.\n");
git(priv, ["add", "-A"]);
// The same PR's second commit: one gh pr close line, not two.
commitAs(priv, PRIVATE_ID, `README: how to run it\n\nImported-From: ${SLUG}#17@${hex40("beef")}`);
const privMain = git(priv, ["rev-parse", "HEAD"]);
initRepo(at("private-origin.git"), PRIVATE_ID, { bare: true });
git(priv, ["remote", "add", "origin", at("private-origin.git")]);
git(priv, ["push", "-q", "origin", "main"]);

const bare = at("public.git");
initRepo(bare, PUBLIC_ID, { bare: true });
function seedPublic(dir, bareDir, commits) {
  initRepo(dir, PUBLIC_ID);
  write(dir, "package.json", json({ name: "widgets-fixture", version: "0.1.0", private: true, type: "module" }));
  write(dir, "README.md", "# widgets\n\nA fixture app.\n");
  write(dir, "plugins/alpha/manifest.js", plugin("alpha", 10));
  git(dir, ["add", "-A"]);
  commitAs(dir, PUBLIC_ID, "scriptorium 0.1.0: initial public release");
  for (let i = 1; i < commits; i += 1) {
    write(dir, "README.md", `# widgets\n\nA fixture app (edit ${i}).\n`);
    git(dir, ["add", "-A"]);
    commitAs(dir, CONTRIB_ID, `README: edit ${i} merged on GitHub`);
  }
  git(dir, ["remote", "add", "origin", bareDir]);
  git(dir, ["push", "-q", "origin", "main"]);
}
seedPublic(at("public-seed"), bare, 1);
const snapshot = git(bare, ["rev-parse", "main"]);
const clone = at("public-clone");
cloneOf(bare, clone, PUBLIC_ID);

const refsOf = (dir) => git(dir, ["for-each-ref", "--format=%(refname) %(objectname)"]);
const localState = (dir) => JSON.stringify({
  head: tryGit(dir, ["symbolic-ref", "-q", "HEAD"]),
  sha: git(dir, ["rev-parse", "HEAD"]),
  refs: git(dir, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]),
  status: git(dir, ["status", "--porcelain", "--ignored"]),
});
const cloneEnv = { SCRIPTORIUM_PUBLIC_CLONE: clone };

// A refusal: exit 1, the message, and neither the clone nor the bare repo moved.
function refused(label, r, pattern, { cloneDir = clone, bareDir = bare, before }) {
  verify(`${label}: refused (exit 1, ${pattern})`,
    r.status === 1 && r.err.includes("release --publish: refused:") && pattern.test(r.err), tail(r));
  verify(`${label}: the clone's HEAD, branches, tags and worktree are unchanged`, localState(cloneDir) === before.clone, localState(cloneDir));
  verify(`${label}: the bare public repo's refs are unchanged`, refsOf(bareDir) === before.bare);
}
const stateOf = (cloneDir = clone, bareDir = bare) => ({ clone: localState(cloneDir), bare: refsOf(bareDir) });
// A commit in `dir` of `files` (null deletes one; none: an empty commit), by the
// fixture identity. Staged by name and -f, so no global excludes file hides one.
function commitFiles(dir, files, message) {
  const rels = Object.keys(files);
  for (const rel of rels) {
    if (files[rel] === null) fs.rmSync(path.join(dir, rel));
    else write(dir, rel, files[rel]);
  }
  if (rels.length) git(dir, ["add", "-A", "-f", "--", ...rels]);
  commitAs(dir, PRIVATE_ID, message, rels.length ? [] : ["--allow-empty"]);
  return git(dir, ["rev-parse", "HEAD"]);
}
const branchDir = (name) => at(`edit-${name.replace(/\W/g, "-")}`);
// A branch of the private repo off `from`, in its own worktree, holding `files`.
function privateBranch(name, from, files, message) {
  git(priv, ["worktree", "add", "-q", "-b", name, branchDir(name), from]);
  return commitFiles(branchDir(name), files, message);
}

// --- the shells and the helpers ----------------------------------------------
for (const script of ["release.sh", "import-public.sh"]) {
  const r = spawnSync("bash", ["-n", path.join(SCRIPTS, script)], { encoding: "utf8" });
  verify(`bash -n scripts/${script}`, r.status === 0, r.stderr);
}
{
  const forms = {
    "git@github.com:acme/widgets.git": SLUG, "git@github-personal:acme/widgets.git": SLUG,
    "https://github.com/acme/widgets": SLUG, "ssh://git@github.com/acme/widgets.git": SLUG, [bare]: null,
  };
  const wrong = Object.entries(forms).filter(([url, slug]) => publicSlugFromUrl(url) !== slug);
  verify("the public owner/name parses from scp, ssh-alias, ssh and https origins (a local path is none)", !wrong.length, JSON.stringify(wrong));
  const usage = [run("bash", [path.join(SCRIPTS, "release.sh")], { cwd: priv }), publish([])];
  verify("release.sh and release-publish.mjs without arguments: usage, exit 2", usage.every((r) => r.status === 2), usage.map(tail).join(" | "));
}

// --- publish refusals on the first-release state ---------------------------------
const pristine = stateOf();
refused("version mismatch (package.json 0.2.0, asked 0.2.1)", publish(["0.2.1"], { env: cloneEnv }),
  /package\.json says version 0\.2\.0, not 0\.2\.1/, { before: pristine });
{
  write(clone, "stray.txt", "left behind\n");
  const before = stateOf();
  const r = publish(["0.2.0"], { env: cloneEnv });
  refused("a dirty public clone", r, /is not clean/, { before });
  fs.rmSync(path.join(clone, "stray.txt"));
}
verify("SCRIPTORIUM_PUBLIC_CLONE unset: refused", /SCRIPTORIUM_PUBLIC_CLONE is not set/.test(publish(["0.2.0"]).err));
privateBranch("plant-deny", "main", { "docs/notes.md": `Ask the ${DENY_TOKEN} team about it.\n` }, "docs: a planted denylist entry");
{
  const r = publish(["0.2.0", "--from", "plant-deny"], { env: cloneEnv });
  refused("a denylist token in a staged file", r, /publish-hygiene \(stage\): 1 finding[\s\S]*docs\/notes\.md:1 denylist entry #2/, { before: pristine });
  verify("the denylist refusal never prints the entry", !`${r.out}${r.err}`.toLowerCase().includes(DENY_TOKEN));
}
privateBranch("plant-secret", "main", { "config/fixture.env": `WIDGET_KEY=${LEAK}\n` }, "config: a planted fake secret");
refused("a fake secret in a staged file (the gitleaks stub)", publish(["0.2.0", "--from", "plant-secret"], { env: cloneEnv }),
  /gitleaks \(stage\) exit 1/, { before: pristine });
{
  // The archive holds only tracked content, so a tracked node_modules file ships and is scanned.
  const files = at("root-files");
  for (const rel of [".git/config", "node_modules/dep/index.js", "plugins/beta/node_modules/dep/index.js", "README.md"]) write(files, rel, "x\n");
  const plain = rootPublishFiles(files).join(" ");
  const staged = rootPublishFiles(files, { skipNodeModules: false }).join(" ");
  verify("rootPublishFiles: the default skips .git and node_modules; skipNodeModules:false (a stage) skips only .git",
    plain === "README.md" && staged === "README.md node_modules/dep/index.js plugins/beta/node_modules/dep/index.js", `${plain} | ${staged}`);
  privateBranch("plant-node-modules", "main", { "plugins/beta/node_modules/widget-dep/index.js": `// ask the ${DENY_TOKEN} team\n` },
    "beta: a vendored dependency");
  refused("a denylist token in a tracked node_modules file", publish(["0.2.0", "--from", "plant-node-modules"], { env: cloneEnv }),
    /publish-hygiene \(stage\): 1 finding[\s\S]*plugins\/beta\/node_modules\/widget-dep\/index\.js:1 denylist entry #2/, { before: pristine });
}
privateBranch("no-plugins-index", "main", { "scripts/plugins-index.mjs": null }, "scripts: drop plugins-index");
refused("a stage without scripts/plugins-index.mjs (plugins/index.js would ship stale)", publish(["0.2.0", "--from", "no-plugins-index"], { env: cloneEnv }),
  /the stage has no scripts\/plugins-index\.mjs/, { before: pristine });
{
  // A ref past the release merge: an increment's [Unreleased] entry, after a `release: v0.2.0` commit.
  const release = privateBranch("past-release", "main", {}, "release: v0.2.0");
  commitFiles(branchDir("past-release"), {
    "CHANGELOG.md": `${CHANGELOG_HEAD}## [Unreleased]\n\n### Added\n\n- A widget merged after the release.\n\n${RELEASE_020}`,
  }, "alpha: an increment merged after the release");
  refused("[Unreleased] has entries at the release ref", publish(["0.2.0", "--from", "past-release"], { env: cloneEnv }),
    new RegExp(`\\[Unreleased\\] has entries, so past-release holds increments merged after "release: v0\\.2\\.0": `
      + `publish from the release merge with --from <sha> \\(the newest "release: v0\\.2\\.0" commit is ${release.slice(0, 12)}\\)`), { before: pristine });
}
refused("gitleaks absent from PATH", publish(["0.2.0"], { env: { ...cloneEnv, PATH: tools } }), /gitleaks is not on PATH/, { before: pristine });
refused("a configured denylist that is missing", publish(["0.2.0"], { env: { ...cloneEnv, SCRIPTORIUM_PUBLISH_DENYLIST: at("missing.txt") } }),
  /denylist .*unreadable/, { before: pristine });
refused("no denylist configured (and none at HOME's default path)", publish(["0.2.0"], { env: { ...cloneEnv, SCRIPTORIUM_PUBLISH_DENYLIST: undefined } }),
  /--release needs the denylist/, { before: pristine });

// --- (1) the clean first release, through release.sh --publish ---------------------
const leaksLog = at("gitleaks-1.log");
const scanned = at("scanned-1");
fs.mkdirSync(scanned);
const first = run("bash", [path.join(SCRIPTS, "release.sh"), "--publish", "0.2.0", "--public-repo", SLUG],
  { cwd: priv, env: { ...cloneEnv, GITLEAKS_STUB_LOG: leaksLog, GITLEAKS_STUB_COPY: scanned } });
verify("first release: release.sh --publish 0.2.0 exits 0", first.status === 0, tail(first));
const released = tryGit(clone, ["rev-parse", "refs/heads/main"]);
{
  const ident = (who) => `${who.name} <${who.email}>`;
  verify("first release: the clone's main is a new commit whose one parent is the 0.1.0 snapshot",
    released !== snapshot && tryGit(clone, ["rev-list", "--parents", "-n", "1", "main"]) === `${released} ${snapshot}`);
  verify("first release: author and committer are the clone's public identity",
    tryGit(clone, ["log", "-1", "--format=%an <%ae>|%cn <%ce>|%s", "main"]) === `${ident(PUBLIC_ID)}|${ident(PUBLIC_ID)}|scriptorium v0.2.0`);
  verify("first release: v0.2.0 is an annotated tag on it, tagged by the public identity",
    tryGit(clone, ["cat-file", "-t", "refs/tags/v0.2.0"]) === "tag" && tryGit(clone, ["rev-parse", "v0.2.0^{commit}"]) === released
    && tryGit(clone, ["for-each-ref", "--format=%(taggername) %(taggeremail)", "refs/tags/v0.2.0"]) === ident(PUBLIC_ID));
  verify("first release: stable is the tag's commit", tryGit(clone, ["rev-parse", "refs/heads/stable"]) === released);
  const files = (tryGit(clone, ["ls-tree", "-r", "--name-only", "main"]) || "").split("\n");
  verify("first release: no CLAUDE.local.md and no plugins/cswap-accounts in the committed tree",
    files.includes("README.md") && !files.includes("CLAUDE.local.md") && !files.some((f) => f.startsWith("plugins/cswap-accounts")), files.join(" "));
  const index = tryGit(clone, ["show", "main:plugins/index.js"]) || "";
  verify("first release: plugins/index.js was regenerated without cswap-accounts", !index.includes("cswap") && index.includes("./beta/manifest.js"), index);
  verify("first release: AGENTS.md is still a symlink", (tryGit(clone, ["ls-tree", "main", "AGENTS.md"]) || "").startsWith("120000 "));
  verify("first release: the clone's worktree is clean and on main",
    tryGit(clone, ["status", "--porcelain"]) === "" && tryGit(clone, ["symbolic-ref", "HEAD"]) === "refs/heads/main");
  verify("first release: the bare public repo is unchanged (nothing pushed)", refsOf(bare) === pristine.bare);
  verify("first release: the private repo's refs are unchanged", git(priv, ["rev-parse", "main"]) === privMain);
  const out = first.out;
  verify("first release: prints the identity, the diffstat and the added/removed files",
    out.includes(`public identity: ${ident(PUBLIC_ID)}`) && /\d+ files? changed/.test(out) && /^A\tplugins\/beta\/manifest\.js$/m.test(out), out);
  verify("first release: prints the one atomic push command, never runs it",
    out.includes(`git -C ${clone} push --atomic origin main stable refs/tags/v0.2.0`), out);
  verify("first release: reports that main has no \"release: v0.2.0\" commit (informational)",
    out.includes(`release ref: main (${privMain.slice(0, 12)}) has no "release: v0.2.0" commit in its history`), out);
  verify("first release: one gh pr close line for #17 (two commits, one PR)",
    out.split(`gh pr close 17 --repo ${SLUG} --comment "Released in v0.2.0"`).length === 2, out);
  verify("first release: prints the private tag commands for the release ref",
    out.includes(`git -C ${priv} tag -a v0.2.0 -m "scriptorium v0.2.0" ${privMain}`) && out.includes(`git -C ${priv} push origin v0.2.0`), out);
  const calls = fs.existsSync(leaksLog) ? fs.readFileSync(leaksLog, "utf8").trim().split("\n") : [];
  verify("first release: gitleaks scanned the stage and the added lines, each with its .gitleaks.toml",
    calls.length === 2 && calls.every((line) => /^dir --redact --no-banner --config \S+\/\.gitleaks\.toml \S+$/.test(line))
    && /\/tree$/.test(calls[0]) && /\/added$/.test(calls[1]), calls.join(" | "));
  const read = (rel) => fs.readFileSync(path.join(scanned, rel), "utf8");
  const has = (rel) => fs.existsSync(path.join(scanned, rel));
  verify("first release: the added-lines tree holds a changed file's added lines only, a new file whole, the scan config",
    read("added/README.md") === "\nRun it with node.\n" && read("added/plugins/beta/manifest.js") === plugin("beta", 20)
    && !has("added/plugins/alpha/manifest.js") && has("added/.gitleaks.toml") && has("added/.gitattributes"),
  has("added") ? fs.readdirSync(path.join(scanned, "added")).join(" ") : "no added tree");
  verify("first release: the scanned stage holds no private path", has("tree/README.md") && !has("tree/CLAUDE.local.md") && !has("tree/plugins/cswap-accounts"));
  const stage = /staging main \(\w+\) in (\S+)/.exec(out)?.[1];
  verify("first release: the stage dir is removed at exit", Boolean(stage) && !fs.existsSync(stage), stage || out);
}

// --- (7) the first release on a public main of two commits ---------------------------
{
  const bare2 = at("public2.git");
  initRepo(bare2, PUBLIC_ID, { bare: true });
  seedPublic(at("public2-seed"), bare2, 2);
  const clone2 = at("public2-clone");
  cloneOf(bare2, clone2, PUBLIC_ID);
  const before = stateOf(clone2, bare2);
  refused("first release with two commits on public main and no v* tag", publish(["0.2.0", "--clone", clone2]),
    /first release.*it has 2 commits/, { cloneDir: clone2, bareDir: bare2, before });
  // A --depth 1 clone sees those two commits as one parentless root, and is single-branch too.
  const shallow = at("public2-shallow");
  git(tmp, ["clone", "-q", "--template=", "--depth", "1", `file://${bare2}`, shallow]);
  configure(shallow, PUBLIC_ID);
  verify("the shallow fixture clone sees one of public main's two commits", tryGit(shallow, ["rev-list", "--count", "HEAD"]) === "1");
  const shallowBefore = stateOf(shallow, bare2);
  refused("a shallow public clone", publish(["0.2.0", "--clone", shallow]),
    /the public clone \S+ is shallow, so its history is cut short: make a full clone of the public repo/,
    { cloneDir: shallow, bareDir: bare2, before: shallowBefore });
  const single = at("public2-single");
  git(tmp, ["clone", "-q", "--template=", "--single-branch", "--branch", "main", bare2, single]);
  configure(single, PUBLIC_ID);
  const singleBefore = stateOf(single, bare2);
  refused("a single-branch public clone", publish(["0.2.0", "--clone", single]),
    /the public clone \S+ is a single-branch clone \(remote\.origin\.fetch does not cover refs\/heads\/\*\), so origin\/stable is never fetched: make a full clone/,
    { cloneDir: single, bareDir: bare2, before: singleBefore });
}

// --- (6) a commit merged on GitHub after the release ---------------------------------
// The owner's push of (1) and the private tag, then a contributor's commit on public main.
git(clone, ["push", "-q", "--atomic", "origin", "main", "stable", "refs/tags/v0.2.0"]);
git(priv, ["-c", `user.name=${PRIVATE_ID.name}`, "-c", `user.email=${PRIVATE_ID.email}`, "-c", "tag.gpgsign=false",
  "tag", "-a", "v0.2.0", "-m", "scriptorium v0.2.0", privMain]);
const other = at("public-other");
cloneOf(bare, other, CONTRIB_ID);
write(other, "README.md", "# widgets\n\nA fixture app.\n\nRun it with node (fixed on GitHub).\n");
git(other, ["add", "-A"]);
commitAs(other, CONTRIB_ID, "README: a fix merged on GitHub");
const ghCommit = git(other, ["rev-parse", "HEAD"]);
git(other, ["push", "-q", "origin", "main"]);
const RELEASE_030 = "## [0.3.0] - 2026-11-02\n\n### Fixed\n\n- Widgets sort by name.\n\n";
const bump030 = {
  "package.json": json({ name: "widgets-fixture", version: "0.3.0", private: true, type: "module" }),
  "package-lock.json": json({
    name: "widgets-fixture", version: "0.3.0", lockfileVersion: 3, requires: true,
    packages: { "": { name: "widgets-fixture", version: "0.3.0" } },
  }),
  "CHANGELOG.md": `${CHANGELOG_HEAD}## [Unreleased]\n\n${RELEASE_030}${RELEASE_020}`,
  "plugins/beta/sort.js": "export const byName = (a, b) => a.name.localeCompare(b.name);\n",
};
privateBranch("release-0.3.0-pre", "main", bump030, `release: v0.3.0\n\nImported-From: ${SLUG}#23@${hex40("cafe")}`);
{
  const before = { clone: localState(clone), bare: refsOf(bare) };
  // The repo from SCRIPTORIUM_PUBLIC_REPO: the clone's origin is a local path, so it names none.
  const r = publish(["0.3.0", "--from", "release-0.3.0-pre"], { env: { ...cloneEnv, SCRIPTORIUM_PUBLIC_REPO: SLUG } });
  refused("a commit on public main after v0.2.0, not imported", r, new RegExp(
    "public main has 1 commit\\(s\\) after v0\\.2\\.0 that no Imported-From trailer in the release ref's history names by its own sha"
    + `[\\s\\S]*\\n  ${ghCommit} README: a fix merged on GitHub\\n[\\s\\S]*scripts/import-public\\.sh --commit <sha>`
    + "[\\s\\S]*record it with an empty private commit whose message carries Imported-From: acme/widgets@<sha>"), { before });
  verify("not imported: the fetch saw the GitHub commit (origin/main), local refs untouched",
    tryGit(clone, ["rev-parse", "refs/remotes/origin/main"]) === ghCommit);
}

// --- import-public.sh: the GitHub commit, a PR, and its refusals -----------------------
const importPublic = (args, env) => run("bash", [path.join(SCRIPTS, "import-public.sh"), ...args], { cwd: priv, env });
const importedTip = importCases();
function importCases() {
  const short = git(clone, ["rev-parse", "--short=12", ghCommit]);
  const env = { SCRIPTORIUM_PUBLIC_CLONE: clone, SCRIPTORIUM_PUBLIC_REPO: SLUG };
  const r = importPublic(["--commit", ghCommit], env);
  const wt = at("private-worktrees", `import-${short}`);
  verify("import-public --commit: exit 0, a worktree on wt/import-<sha>", r.status === 0 && fs.existsSync(wt)
    && tryGit(wt, ["rev-parse", "--abbrev-ref", "HEAD"]) === `wt/import-${short}`, tail(r));
  verify("import-public --commit: one commit on private main, the contributor's authorship, the Imported-From trailer",
    tryGit(wt, ["rev-parse", "HEAD~1"]) === privMain
    && tryGit(wt, ["log", "-1", "--format=%an <%ae>"]) === `${CONTRIB_ID.name} <${CONTRIB_ID.email}>`
    && tryGit(wt, ["log", "-1", "--format=%(trailers:key=Imported-From,valueonly)"]) === `${SLUG}@${ghCommit}`,
  tryGit(wt, ["log", "-1", "--format=%an|%B"]));
  verify("import-public --commit again: refused, the worktree exists", /refused: branch wt\/import-\w+ already exists/.test(importPublic(["--commit", ghCommit], env).err));
  // A two-commit PR off public main, served by the gh stub.
  git(other, ["checkout", "-q", "-b", "pr-31"]);
  const prCommits = [1, 2].map((n) => {
    write(other, `plugins/alpha/notes-${n}.md`, `note ${n}\n`);
    git(other, ["add", "-A"]);
    commitAs(other, CONTRIB_ID, `alpha: note ${n}`);
    return git(other, ["rev-parse", "HEAD"]);
  });
  fs.writeFileSync(at("pr-31.patch"), git(other, ["format-patch", "--stdout", `${ghCommit}..pr-31`]) + "\n");
  const ghLog = at("gh-import.log");
  const pr = importPublic(["31"], { SCRIPTORIUM_PUBLIC_REPO: SLUG, GH_STUB_LOG: ghLog, GH_STUB_PATCH: at("pr-31.patch") });
  const prWt = at("private-worktrees", "import-pr-31");
  const trailers = tryGit(prWt, ["log", "--reverse", "--format=%an|%s|%(trailers:key=Imported-From,valueonly,separator=%x2C)", `${privMain}..HEAD`]) || "";
  verify("import-public <pr>: exit 0, two commits in order, each with the contributor's authorship and Imported-From: <public>#31@<its own sha>",
    pr.status === 0 && trailers === prCommits.map((sha, i) => `${CONTRIB_ID.name}|alpha: note ${i + 1}|${SLUG}#31@${sha}`).join("\n"),
    `${tail(pr)}\n${trailers}`);
  verify("import-public <pr>: prints each commit's trailer",
    prCommits.every((sha) => pr.out.includes(`  Imported-From: ${SLUG}#31@${sha}\n`)), pr.out);
  verify("import-public <pr>: gh pr diff --patch on the public repo, nothing else",
    fs.readFileSync(ghLog, "utf8") === `pr diff 31 --repo ${SLUG} --patch\n`, fs.readFileSync(ghLog, "utf8"));
  fs.writeFileSync(at("not-a-patch"), "diff --git a/x b/x\n");
  const loose = importPublic(["33"], { SCRIPTORIUM_PUBLIC_REPO: SLUG, GH_STUB_PATCH: at("not-a-patch") });
  verify("import-public <pr> whose patch has no format-patch From line: refused, no worktree made",
    loose.status === 1 && /does not open with a format-patch "From <sha>/.test(loose.err) && !fs.existsSync(at("private-worktrees", "import-pr-33")),
    tail(loose));
  git(other, ["checkout", "-q", "-b", "pr-32", ghCommit]);
  write(other, "only-public.md", "one\n");
  git(other, ["add", "-A"]);
  commitAs(other, CONTRIB_ID, "only-public: add");
  write(other, "only-public.md", "two\n");
  commitAs(other, CONTRIB_ID, "only-public: change", ["-a"]);
  fs.writeFileSync(at("pr-32.patch"), git(other, ["format-patch", "--stdout", "-1", "HEAD"]) + "\n");
  const bad = importPublic(["32"], { SCRIPTORIUM_PUBLIC_REPO: SLUG, GH_STUB_PATCH: at("pr-32.patch") });
  verify("import-public <pr> whose patch does not apply: refused, the worktree left for inspection",
    bad.status === 1 && /the patch does not apply \(commit 1\/1, public [0-9a-f]{12}\); the worktree \S+import-pr-32 is left/.test(bad.err)
    && fs.existsSync(at("private-worktrees", "import-pr-32")), tail(bad));
  return git(wt, ["rev-parse", "HEAD"]);
}

// --- a second release on the imported commit -------------------------------------------
{
  const release = privateBranch("release-0.3.0", importedTip, bump030, `release: v0.3.0\n\nImported-From: ${SLUG}#23@${hex40("cafe")}`);
  // One more commit past the release commit, no changelog entry: published, and counted in the report.
  const tip = commitFiles(branchDir("release-0.3.0"), { "docs/after.md": "A note merged after the release commit.\n" }, "docs: a note");
  const r = publish(["0.3.0", "--from", "release-0.3.0"], { env: { ...cloneEnv, SCRIPTORIUM_PUBLIC_REPO: SLUG } });
  const next = tryGit(clone, ["rev-parse", "refs/heads/main"]);
  verify("second release: exit 0 once the GitHub commit is imported", r.status === 0, tail(r));
  verify("second release: reports the ref's 1 commit after \"release: v0.3.0\" (informational)",
    r.out.includes(`release ref: release-0.3.0 (${tip.slice(0, 12)}) is 1 commit(s) after "release: v0.3.0" (${release.slice(0, 12)})`), r.out);
  verify("second release: SCRIPTORIUM_PUBLIC_REPO names the public repo (no origin-is-not-GitHub note)",
    !r.out.includes("the clone's origin is not a GitHub URL") && r.out.includes(`--repo ${SLUG} `), r.out);
  verify("second release: the commit's parent is public main (the imported commit), so main fast-forwards",
    tryGit(clone, ["rev-list", "--parents", "-n", "1", "main"]) === `${next} ${ghCommit}`);
  verify("second release: stable moved forward to v0.3.0", tryGit(clone, ["rev-parse", "refs/heads/stable"]) === next
    && tryGit(clone, ["rev-parse", "v0.3.0^{commit}"]) === next);
  verify("second release: only #23 since the private v0.2.0 tag is closed (not #17)",
    r.out.includes(`gh pr close 23 --repo ${SLUG} --comment "Released in v0.3.0"`) && !r.out.includes("gh pr close 17"), r.out);
  verify("second release: the bare public repo is still at the owner's push", tryGit(bare, ["rev-parse", "main"]) === ghCommit);
}

// --- release.sh prepare ----------------------------------------------------------------
prepareCases();
function prepareCases() {
  const wt = at("prepare-wt");
  git(priv, ["worktree", "add", "-q", "-b", "wt/release-0.3.0", wt, "main"]);
  const prepare = (cwd, version, env = {}) => run("bash", [path.join(cwd, "scripts", "release.sh"), "prepare", version], { cwd, env });
  const ok1 = (r, pattern) => r.status === 1 && /^release prepare: refused: /m.test(r.err) && pattern.test(r.err);
  const mainCheckout = prepare(priv, "0.3.0");
  verify("prepare in the main checkout: refused", ok1(mainCheckout, /linked worktree/), tail(mainCheckout));
  write(wt, "stray.txt", "x\n");
  const dirty = prepare(wt, "0.3.0");
  verify("prepare in a dirty worktree: refused", ok1(dirty, /not clean/), tail(dirty));
  fs.rmSync(path.join(wt, "stray.txt"));
  const notAbove = prepare(wt, "0.2.0");
  verify("prepare 0.2.0 over package.json 0.2.0: refused, not above", ok1(notAbove, /not above package\.json's version 0\.2\.0/), tail(notAbove));
  const empty = prepare(wt, "0.3.0");
  verify("prepare with an empty [Unreleased]: refused", ok1(empty, /\[Unreleased\] is empty/), tail(empty));
  write(wt, "CHANGELOG.md", `${CHANGELOG_HEAD}## [Unreleased]\n\n### Fixed\n\n- Widgets sort by name.\n\n${RELEASE_020}`);
  write(wt, "plugins/beta/sort.js", bump030["plugins/beta/sort.js"]);
  git(wt, ["add", "-A"]);
  commitAs(wt, PRIVATE_ID, "beta: sort widgets by name");
  const before = localState(wt);
  const leftBehind = prepare(wt, "0.3.0", { NPM_STUB_TOUCH: "npm-left-behind.log", GH_STUB_LOG: at("gh-dirty.log") });
  verify("prepare when npm test leaves a file behind: refused before gh, nothing staged",
    ok1(leftBehind, /npm test left the worktree dirty/) && !fs.existsSync(at("gh-dirty.log"))
    && tryGit(wt, ["diff", "--cached", "--name-only"]) === "", tail(leftBehind));
  fs.rmSync(path.join(wt, "npm-left-behind.log"));
  verify("prepare: nothing committed and the worktree as it was once the left-behind file is gone", localState(wt) === before);
  const logs = { NPM_STUB_LOG: at("npm.log"), GH_STUB_LOG: at("gh-prepare.log"), GH_STUB_RUNS: at("runs.json") };
  fs.writeFileSync(logs.GH_STUB_RUNS, JSON.stringify([
    { event: "push", displayTitle: "ci (auto)", conclusion: "success" },
    { event: "workflow_dispatch", displayTitle: "ci (full)", conclusion: "failure" },
  ]));
  const noCi = prepare(wt, "0.3.0", logs);
  verify("prepare without a successful ci (full) dispatch run: exit 3, prints the owner's gh workflow run line",
    noCi.status === 3 && noCi.err.includes("gh workflow run ci.yml -f profile=full --ref main") && noCi.err.includes("OWNER step"), tail(noCi));
  verify("prepare without the CI run: the worktree is unchanged", localState(wt) === before);
  verify("prepare: upgrade notes checked against the private v0.2.0 tag, npm test run, gh asked about the merge base",
    noCi.out.includes("upgrade notes: checked against v0.2.0") && fs.readFileSync(logs.NPM_STUB_LOG, "utf8") === "test\n"
    && fs.readFileSync(logs.GH_STUB_LOG, "utf8").trim() === `run list --workflow ci.yml --commit ${privMain} --json event,displayTitle,conclusion`,
  `${noCi.out} | ${fs.readFileSync(logs.GH_STUB_LOG, "utf8")}`);
  fs.writeFileSync(logs.GH_STUB_RUNS, JSON.stringify([{ event: "workflow_dispatch", displayTitle: "ci (full)", conclusion: "success" }]));
  fs.writeFileSync(logs.NPM_STUB_LOG, "");
  fs.writeFileSync(logs.GH_STUB_LOG, "");
  const head = git(wt, ["rev-parse", "HEAD"]);
  const done = prepare(wt, "0.3.0", { ...logs, SCRIPTORIUM_RELEASE_REPO: "acme/widgets-private" });
  verify("prepare with a successful ci (full) run: exit 0", done.status === 0, tail(done));
  const read = (rel) => fs.readFileSync(path.join(wt, rel), "utf8");
  verify("prepare: package.json and package-lock.json (top and packages[\"\"]) say 0.3.0, formatting kept",
    read("package.json") === bump030["package.json"] && read("package-lock.json") === bump030["package-lock.json"], read("package-lock.json"));
  verify("prepare: the CHANGELOG was cut into [0.3.0] and checks clean",
    /^## \[Unreleased\]\n\n## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}\n\n### Fixed\n\n- Widgets sort by name\.\n/m.test(read("CHANGELOG.md"))
    && run(process.execPath, [path.join(wt, "scripts", "changelog.mjs"), "check"], { cwd: wt }).status === 0, read("CHANGELOG.md"));
  verify("prepare: one commit \"release: v0.3.0\" on the worktree branch, holding the three files, the tree clean",
    tryGit(wt, ["log", "-1", "--format=%s|%P"]) === `release: v0.3.0|${head}` && tryGit(wt, ["rev-parse", "--abbrev-ref", "HEAD"]) === "wt/release-0.3.0"
    && tryGit(wt, ["diff", "--name-only", "HEAD~1", "HEAD"]) === "CHANGELOG.md\npackage-lock.json\npackage.json" && tryGit(wt, ["status", "--porcelain"]) === "",
  tryGit(wt, ["log", "-1", "--stat", "--format=%s|%P"]));
  verify("prepare: npm ran test; gh got -R from SCRIPTORIUM_RELEASE_REPO",
    fs.readFileSync(logs.NPM_STUB_LOG, "utf8") === "test\n" && fs.readFileSync(logs.GH_STUB_LOG, "utf8").includes(" -R acme/widgets-private"),
  fs.readFileSync(logs.GH_STUB_LOG, "utf8"));
}

// --- (8) commits merged on GitHub after v0.3.0, each accounted for by its own sha ---------
thirdRelease();
function thirdRelease() {
  // The owner's push of the second release; then on public main: A, B, a clean
  // merge of a PR's C, and a merge of D with an edit of its own.
  git(clone, ["push", "-q", "--atomic", "origin", "main", "stable", "refs/tags/v0.3.0"]);
  git(other, ["fetch", "-q", "origin"]);
  git(other, ["checkout", "-q", "-B", "main", "origin/main"]);
  const publicCommit = (rel, content, message) => {
    write(other, rel, content);
    git(other, ["add", "-A"]);
    commitAs(other, CONTRIB_ID, message);
    return git(other, ["rev-parse", "HEAD"]);
  };
  const evilReadme = "# widgets\n\nA fixture app, edited inside a merge.\n";
  const a = publicCommit("plugins/alpha/a.md", "a\n", "alpha: A, merged on GitHub");
  const b = publicCommit("plugins/alpha/b.md", "b\n", "alpha: B, merged on GitHub on top of A");
  git(other, ["checkout", "-q", "-b", "pr-41"]);
  const c = publicCommit("plugins/alpha/c.md", "c\n", "alpha: C, a PR merged on GitHub");
  git(other, ["checkout", "-q", "main"]);
  git(other, ["merge", "-q", "--no-ff", "--no-edit", "pr-41"]);
  const cleanMerge = git(other, ["rev-parse", "HEAD"]);
  git(other, ["checkout", "-q", "-b", "pr-42"]);
  const d = publicCommit("plugins/alpha/d.md", "d\n", "alpha: D, a PR merged on GitHub");
  git(other, ["checkout", "-q", "main"]);
  git(other, ["merge", "-q", "--no-ff", "--no-commit", "pr-42"]);
  write(other, "README.md", evilReadme);
  git(other, ["add", "-A"]);
  commitAs(other, CONTRIB_ID, "Merge pr-42, with an edit of its own");
  const evilMerge = git(other, ["rev-parse", "HEAD"]);
  git(other, ["push", "-q", "origin", "main"]);
  verify("the fixture's merges: the clean one has no combined diff, the other has one",
    tryGit(other, ["diff-tree", "--no-commit-id", "--cc", "-p", cleanMerge]) === "" && Boolean(tryGit(other, ["diff-tree", "--no-commit-id", "--cc", "-p", evilMerge])));

  // The private 0.4.0 holds every public change; its trailers name B whole and A by 8 hex only.
  const RELEASE_040 = "## [0.4.0] - 2026-11-02\n\n### Added\n\n- Alpha notes a to d.\n\n";
  const bump040 = {
    "package.json": json({ name: "widgets-fixture", version: "0.4.0", private: true, type: "module" }),
    "package-lock.json": json({
      name: "widgets-fixture", version: "0.4.0", lockfileVersion: 3, requires: true,
      packages: { "": { name: "widgets-fixture", version: "0.4.0" } },
    }),
    "CHANGELOG.md": `${CHANGELOG_HEAD}## [Unreleased]\n\n${RELEASE_040}${RELEASE_030}${RELEASE_020}`,
    "plugins/alpha/a.md": "a\n", "plugins/alpha/b.md": "b\n", "plugins/alpha/c.md": "c\n", "plugins/alpha/d.md": "d\n",
    "README.md": evilReadme,
  };
  privateBranch("release-0.4.0", "release-0.3.0", bump040,
    `release: v0.4.0\n\nImported-From: ${SLUG}@${b}\nImported-From: ${SLUG}@${a.slice(0, 8)}`);
  const env = { ...cloneEnv, SCRIPTORIUM_PUBLIC_REPO: SLUG };
  const before = stateOf();
  const r = publish(["0.4.0", "--from", "release-0.4.0"], { env });
  refused("A under an imported B, an unimported PR's C and D, a merge with an edit", r,
    /public main has 4 commit\(s\) after v0\.3\.0 that no Imported-From trailer/, { before });
  const named = (sha) => r.err.includes(`\n  ${sha} `);
  verify("the refusal names A (an ancestor of the imported B; an 8-hex prefix is too short), C, D and the edited merge, oldest first",
    [a, c, d, evilMerge].every(named) && r.err.indexOf(a) < r.err.indexOf(c) && r.err.indexOf(d) < r.err.indexOf(evilMerge)
    && r.err.includes(`${evilMerge} Merge pr-42, with an edit of its own [a merge with content of its own]`), tail(r));
  verify("the refusal names neither B (named whole) nor the clean merge (no content of its own)", !named(b) && !r.err.includes(cleanMerge), tail(r));

  // Recorded (their change is already in the private tree): A by a 12-hex prefix, C, D and the merge whole.
  commitFiles(branchDir("release-0.4.0"), {}, ["public: record the commits merged on GitHub", "",
    `Imported-From: ${SLUG}@${a.slice(0, 12)}`, `Imported-From: ${SLUG}@${c}`, `Imported-From: ${SLUG}@${d}`, `Imported-From: ${SLUG}@${evilMerge}`].join("\n"));
  const ok = publish(["0.4.0", "--from", "release-0.4.0"], { env });
  const next = tryGit(clone, ["rev-parse", "refs/heads/main"]);
  verify("third release: exit 0 once every commit is accounted for", ok.status === 0, tail(ok));
  verify("third release: the commit's parent is public main (the edited merge), so main fast-forwards",
    tryGit(clone, ["rev-list", "--parents", "-n", "1", "main"]) === `${next} ${evilMerge}`);
  verify("third release: its diff from public main is the version and the changelog only (nothing merged on GitHub reverted)",
    tryGit(clone, ["diff", "--name-only", evilMerge, "v0.4.0"]) === "CHANGELOG.md\npackage-lock.json\npackage.json",
    tryGit(clone, ["diff", "--stat", evilMerge, "v0.4.0"]));
  verify("third release: the bare public repo is still at public main", tryGit(bare, ["rev-parse", "main"]) === evilMerge);
}
finish("probe-release-publish");
