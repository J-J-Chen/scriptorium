#!/usr/bin/env node
// probe-changelog.mjs — the release contract's changelog half (phase 5
// increment 5.11): scripts/changelog.mjs and scripts/check-upgrade-notes.mjs.
// It pins:
//   - this repo's CHANGELOG.md passes with its package.json version;
//   - each format problem changelogProblems() names, one small fixture each,
//     a good fixture passing, and the initial-state exemption (no release
//     section passes with 0.1.0 only);
//   - cutRelease moving [Unreleased] into the new section and refusing each bad
//     cut, and the CLI's check / has-unreleased / cut exit codes in a temp dir;
//   - check-upgrade-notes on a temp git repo: each watched change (protocol
//     version, a new PTYHOST_MIN_COMPATIBLE, a multi-line state row's version
//     and minVersion, a state row renamed with its bump, a schema env, default
//     and legacyDefault, an added, a removed and a retired-in-place schema key,
//     engines, .nvmrc) fails with no added upgrade note and passes with one; an
//     unrelated change (a row renamed alone among them) passes; a note base
//     already had (even reflowed) or one under a back-dated release section
//     does not count; a range is taken from its merge base; a bad ref, a usage
//     error or an unreadable side exits 2;
//   - check-upgrade-notes across a move of the must-stay modules: a pure move
//     is no change, a move with bumps lists them (a moved schema loads), a move
//     rename detection misses exits 2 until FORMER_PATHS names the old path;
//   - every WATCHED path is in this checkout's HEAD tree (a mover who forgets
//     WATCHED fails here) and FORMER_PATHS has a list per WATCHED key;
//   - bash -n over scripts/release.sh and scripts/import-public.sh.
// Every git call runs isolated (no global or system config, no hooks, a
// fictional identity) on repos inside one rv- temp dir, reaped on exit; this
// checkout is only read. Unit tier (needs git).
//
// Run: scripts/run-probe.sh probe-changelog, or directly:
//   node scripts/probe-changelog.mjs
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { changelogProblems, cutRelease, parseChangelog, unreleasedHasContent, upgradeNoteLines } from "./changelog.mjs";
import {
  FORMER_PATHS, WATCHED, compareCommits, protocolValues, readBlobs, schemaChanges, stableStringify, stateFileRows,
} from "./check-upgrade-notes.mjs";
import { check, finish, requireNeeds, tmpDir } from "./probe-lib.mjs";

requireNeeds(["git"]);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHANGELOG_CLI = path.join(ROOT, "scripts", "changelog.mjs");
const UPGRADE_CLI = path.join(ROOT, "scripts", "check-upgrade-notes.mjs");

// probe-release-tree's isolation: no repo location from a hook or a caller,
// no global or system config, no prompt.
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_ENV.includes(key)));
const gitEnv = { ...baseEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const GIT_ISOLATION = [
  "-c", "user.name=Release Probe", "-c", "user.email=release-probe@example.invalid", "-c", "commit.gpgsign=false",
  "-c", "core.hooksPath=/dev/null",
];

const base = fs.realpathSync(tmpDir("changelog", { reap: true }));
// The tools' own temp dirs (check-upgrade-notes' schema copies) land in here.
const childTmp = path.join(base, "tmp");
fs.mkdirSync(childTmp);
const childEnv = { ...gitEnv, TMPDIR: childTmp };

const node = (args, cwd) => {
  const r = spawnSync(process.execPath, args, { cwd, env: childEnv, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
};
// A check's detail prints only when it fails (a run's output is long).
const verify = (name, ok, detail = "") => check(name, ok, ok ? "" : detail);
const tail = (r) => `exit ${r.status}: ${`${r.out}${r.err}`.trim().slice(-900)}`;
const thrown = (fn) => {
  try {
    fn();
    return null;
  } catch (error) {
    return error.message;
  }
};

// --- 1. this repo's changelog --------------------------------------------------------
{
  const text = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const problems = changelogProblems(text, version);
  verify("this repo's CHANGELOG.md passes with its package.json version", problems.length === 0, `${version}: ${problems.join("; ")}`);
}

// --- 2. the format -------------------------------------------------------------------
const FENCE = "```";
const GOOD = `# Changelog

All notable changes to the widgets are recorded here.

## [Unreleased]

### Added

- A sprocket view,
  with a second line.

### Upgrade notes

Prose beside the bullets is fine.

- Run \`npm ci\`
  after updating.

## [0.3.0] - 2026-11-20

### Fixed

- A cog no longer spins backwards.

${FENCE}sh
# a comment in a fence is not a heading
${FENCE}

## [0.2.0] - 2026-11-10 [YANKED]

### Changed

- Gears mesh.

### Upgrade notes

- Nothing to do.

[0.3.0]: https://example.invalid/acme/widgets/compare/v0.2.0...v0.3.0
`;
const UNRELEASED_BLOCK = GOOD.slice(GOOD.indexOf("## [Unreleased]"), GOOD.indexOf("## [0.3.0]"));
const INITIAL = "# Changelog\n\nThe widgets.\n\n## [Unreleased]\n\n### Added\n\n- The next feature.\n";
{
  const problems = changelogProblems(GOOD, "0.3.0");
  const doc = parseChangelog(GOOD);
  verify("a good changelog passes (prose in a subsection, a fence, [YANKED], a link footer)", problems.length === 0, problems.join("; "));
  verify("parseChangelog reads its sections",
    doc.title === "Changelog" && doc.unreleased?.line === 4 && [...doc.unreleased.subsections.keys()].join() === "Added,Upgrade notes"
      && doc.releases.map((r) => `${r.version}@${r.date}${r.yanked ? "!" : ""}`).join() === "0.3.0@2026-11-20,0.2.0@2026-11-10!"
      && doc.releases[0].subsections.get("Fixed")?.bullets.join() === "A cog no longer spins backwards.",
    JSON.stringify({ title: doc.title, releases: doc.releases.map((r) => [r.version, r.date]) }));
  verify("upgradeNoteLines: [Unreleased]'s Upgrade-notes bullets only, whitespace collapsed",
    JSON.stringify(upgradeNoteLines(GOOD)) === JSON.stringify(["Run `npm ci` after updating."]), JSON.stringify(upgradeNoteLines(GOOD)));
  verify("unreleasedHasContent: a bullet counts, a heading alone does not",
    unreleasedHasContent(GOOD) && !unreleasedHasContent("# Changelog\n\n## [Unreleased]\n\n### Added\n\n")
      && !unreleasedHasContent("# Changelog\n\n## [Unreleased]\n"));
}
{
  const with030 = (heading) => GOOD.replace("## [0.3.0] - 2026-11-20", heading);
  const in030 = (text) => GOOD.replace("## [0.3.0] - 2026-11-20\n\n", `## [0.3.0] - 2026-11-20\n\n${text}`);
  const CASES = [
    ["no title", GOOD.replace("# Changelog\n", ""), /no "# Changelog" title/],
    ["a second title", in030("# Widgets\n\n"), /a second "# " title/],
    ["no [Unreleased]", GOOD.replace(UNRELEASED_BLOCK, ""), /no "## \[Unreleased\]" section/],
    ["[Unreleased] below a release", GOOD.replace(UNRELEASED_BLOCK, "").replace("## [0.2.0]", `${UNRELEASED_BLOCK}## [0.2.0]`),
      /"## \[Unreleased\]" must be the first "## " section/],
    ["a second [Unreleased]", GOOD.replace("## [0.2.0]", "## [Unreleased]\n\n## [0.2.0]"), /a second "## \[Unreleased\]"/],
    ["[Unreleased] with a date", GOOD.replace("## [Unreleased]", "## [Unreleased] - 2026-11-21"), /takes no date/],
    ["a heading of another shape", with030("## 0.3.0 (2026-11-20)"), /is not "## \[Unreleased\]" or "## \[x\.y\.z\] - YYYY-MM-DD"/],
    ["a version with a leading zero", with030("## [0.03.0] - 2026-11-20"), /"0\.03\.0" is not a semver version/],
    ["a two-part version", with030("## [0.3] - 2026-11-20"), /"0\.3" is not a semver version/],
    ["a v-prefixed version", with030("## [v0.3.0] - 2026-11-20"), /"v0\.3\.0" is not a semver version/],
    ["a release with no date", with030("## [0.3.0]"), /\[0\.3\.0\] has no " - YYYY-MM-DD" date/],
    ["a malformed date", with030("## [0.3.0] - 2026-11-2"), /"2026-11-2" is not a real YYYY-MM-DD date/],
    ["an impossible date", with030("## [0.3.0] - 2026-02-30"), /"2026-02-30" is not a real YYYY-MM-DD date/],
    ["versions out of order", with030("## [0.1.0] - 2026-11-20"), /\[0\.2\.0\] is below \[0\.1\.0\]: versions must strictly descend/],
    ["a date that increases going down", GOOD.replace("2026-11-10 [YANKED]", "2026-11-21"), /dates must not increase going down/],
    ["a duplicate version", GOOD.replace("## [0.2.0] - 2026-11-10 [YANKED]", "## [0.3.0] - 2026-11-10"), /a second \[0\.3\.0\]/],
    ["an unknown subsection", GOOD.replace("### Changed", "### Notes"), /unknown subsection "### Notes" in \[0\.2\.0\]/],
    ["a duplicated subsection", GOOD.replace("### Changed", "### Upgrade notes"), /a second "### Upgrade notes" in \[0\.2\.0\]/],
    ["a subsection with no bullet", in030("### Security\n\nSee the advisory.\n\n"), /"### Security" in \[0\.3\.0\] has no bullet/],
    ["text outside a subsection", in030("A summary line.\n\n"), /text in \[0\.3\.0\] outside a "### " subsection/],
    ["a heading of another level", in030("#### Detail\n\n"), /"#### Detail" is neither a "## " section/],
    ["a release with no subsection", GOOD.replace(/(## \[0\.3\.0\] - 2026-11-20\n)[\s\S]*?(?=## \[0\.2\.0\])/, "$1\n"),
      /\[0\.3\.0\] has no "### " subsection/],
  ];
  for (const [name, text, pattern] of CASES) {
    const problems = changelogProblems(text, "0.3.0");
    verify(`changelogProblems catches ${name}`, problems.some((p) => pattern.test(p)), problems.join("; ") || "no problem");
  }
  const PACKAGE_CASES = [
    ["a package.json version with no section", GOOD, "0.4.0", /the package\.json version 0\.4\.0 has no "## \[0\.4\.0\] - YYYY-MM-DD" section/],
    ["a package.json version below the newest release", GOOD, "0.2.0", /the package\.json version 0\.2\.0 is not the newest release/],
    ["a package.json version that is not x.y.z", GOOD, "0.3", /the package\.json version "0\.3" is not x\.y\.z/],
    ["no release section with a version past 0.1.0", INITIAL, "0.2.0", /no release section yet, so the package\.json version must be 0\.1\.0/],
  ];
  for (const [name, text, version, pattern] of PACKAGE_CASES) {
    const problems = changelogProblems(text, version);
    verify(`changelogProblems catches ${name}`, problems.some((p) => pattern.test(p)), problems.join("; ") || "no problem");
  }
  const initial = [...changelogProblems(INITIAL, "0.1.0"), ...changelogProblems("# Changelog\n\n## [Unreleased]\n", "0.1.0")];
  verify("the initial state (no release section yet) passes with 0.1.0, entries or not", initial.length === 0, initial.join("; "));
}

// --- 3. cutRelease -------------------------------------------------------------------
const CUT = cutRelease(GOOD, "0.4.0", "2026-11-25");
{
  const doc = parseChangelog(CUT);
  const [unreleased, cut] = doc.sections;
  const problems = changelogProblems(CUT, "0.4.0");
  verify("cutRelease moves [Unreleased]'s entries into [0.4.0], right below an empty [Unreleased]",
    unreleased.kind === "unreleased" && unreleased.body.trim() === "" && cut.version === "0.4.0" && cut.date === "2026-11-25"
      && cut.body.trim() === parseChangelog(GOOD).unreleased.body.trim() && !unreleasedHasContent(CUT)
      && CUT.endsWith(GOOD.slice(GOOD.indexOf("## [0.3.0]"))) && problems.length === 0,
    problems.join("; ") || CUT.slice(0, 400));
  const first = cutRelease(INITIAL, "0.2.0", "2026-11-25");
  verify("cutRelease cuts the first release from the initial state, keeping one final newline",
    changelogProblems(first, "0.2.0").length === 0 && first.endsWith("- The next feature.\n") && parseChangelog(first).releases.length === 1,
    JSON.stringify(first.slice(-120)));
  const REFUSALS = [
    ["an empty [Unreleased]", () => cutRelease(CUT, "0.5.0", "2026-11-26"), /\[Unreleased\] has no entries/],
    ["no [Unreleased]", () => cutRelease(GOOD.replace(UNRELEASED_BLOCK, ""), "0.4.0", "2026-11-25"), /no "## \[Unreleased\]" section/],
    ["a two-part version", () => cutRelease(GOOD, "0.4", "2026-11-25"), /"0\.4" is not a release version/],
    ["a v-prefixed version", () => cutRelease(GOOD, "v0.4.0", "2026-11-25"), /is not a release version/],
    ["a pre-release", () => cutRelease(GOOD, "0.4.0-rc.1", "2026-11-25"), /is not a release version/],
    ["a version already released", () => cutRelease(GOOD, "0.3.0", "2026-11-25"), /\[0\.3\.0\] is already in the changelog/],
    ["a version below the newest", () => cutRelease(GOOD, "0.2.5", "2026-11-25"), /0\.2\.5 is not above the newest release, 0\.3\.0/],
    ["an impossible date", () => cutRelease(GOOD, "0.4.0", "2026-13-01"), /"2026-13-01" is not a real YYYY-MM-DD date/],
    ["a date before the newest release's", () => cutRelease(GOOD, "0.4.0", "2026-11-19"), /would not pass its check:[\s\S]*dates must not increase/],
  ];
  for (const [name, fn, pattern] of REFUSALS) {
    const message = thrown(fn);
    verify(`cutRelease refuses ${name}`, message !== null && pattern.test(message), message ?? "it cut");
  }
}

// --- 4. the changelog CLI ------------------------------------------------------------
{
  const dir = path.join(base, "cli");
  fs.mkdirSync(dir);
  const write = (rel, text) => fs.writeFileSync(path.join(dir, rel), text);
  const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
  const pkg = (version) => `${JSON.stringify({ name: "widgets", version }, null, 2)}\n`;
  const cli = (...args) => node([CHANGELOG_CLI, ...args], dir);
  write("CHANGELOG.md", GOOD);
  write("package.json", pkg("0.3.0"));
  let r = cli("check");
  verify("check: exit 0 and \"CHANGELOG.md: ok\" (the cwd's CHANGELOG.md and package.json)", r.status === 0 && r.out.trim() === "CHANGELOG.md: ok", tail(r));
  write("package.json", pkg("0.4.0"));
  r = cli("check");
  verify("check: exit 1 with each problem on stderr", r.status === 1 && /^CHANGELOG\.md: the package\.json version 0\.4\.0 has no /m.test(r.err), tail(r));
  write("first.md", INITIAL);
  write("first.json", pkg("0.1.0"));
  r = cli("check", "--file", "first.md", "--package", "first.json");
  verify("check --file --package: exit 0 on the initial state", r.status === 0 && r.out.trim() === "first.md: ok", tail(r));
  r = cli("check", "--file", "missing.md");
  verify("check: exit 1 on a missing file", r.status === 1 && /missing\.md: cannot read it/.test(r.err), tail(r));
  r = cli("has-unreleased");
  verify("has-unreleased: exit 0 with entries", r.status === 0, tail(r));
  r = cli("cut", "0.4.0", "--date", "2026-11-25");
  verify("cut 0.4.0 --date: exit 0, the file rewritten as cutRelease cuts it",
    r.status === 0 && read("CHANGELOG.md") === CUT && cli("check").status === 0, tail(r));
  r = cli("has-unreleased");
  verify("has-unreleased: exit 1 once the cut emptied [Unreleased]", r.status === 1 && /\[Unreleased\] has no entries/.test(r.err), tail(r));
  r = cli("cut", "0.5.0", "--date", "2026-11-26");
  verify("cut: exit 1 with the reason on a refusal, the file unchanged",
    r.status === 1 && /cannot cut 0\.5\.0: \[Unreleased\] has no entries/.test(r.err) && read("CHANGELOG.md") === CUT, tail(r));
  const pad = (n) => String(n).padStart(2, "0");
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const before = today();
  r = cli("cut", "0.2.0", "--file", "first.md");
  const heading = read("first.md").split("\n").find((line) => line.startsWith("## [0.2.0]"));
  verify("cut without --date dates the section today (local)", r.status === 0 && [before, today()].some((d) => heading === `## [0.2.0] - ${d}`),
    `${tail(r)}; heading ${heading}`);
  const USAGE = [[], ["bogus"], ["check", "--date", "2026-11-25"], ["check", "--file"], ["cut"], ["cut", "0.4.0", "0.5.0"], ["has-unreleased", "--package", "p.json"]];
  const usage = USAGE.map((args) => [args.join(" ") || "(none)", cli(...args)]).filter(([, res]) => res.status !== 2 || !/^usage: /.test(res.err));
  verify("an unknown command, flag or argument: usage on stderr, exit 2", usage.length === 0, usage.map(([args, res]) => `${args}: ${tail(res)}`).join("; "));
}

// --- 5. check-upgrade-notes: its readers ------------------------------------------------
const PROTOCOL = (version, min) => `// A fixture of ptyhost-protocol.js.
export const PTYHOST_PROTOCOL_VERSION = ${version};
${min === undefined ? "" : `export const PTYHOST_MIN_COMPATIBLE = ${min}; // the oldest daemon it speaks to\n`}
export const FRAME = { HELLO: 0x01 };
`;
const STATE = ({ terminals = 2, terminalsMin = 1, terminalsName = "terminals", extraRow = "" } = {}) => `import fsSync from "node:fs";

// A fixture of state-files.js: a quote ' or a brace { in a comment never counts.
const QUOTE = /["'{]/;

export const STATE_FILES = Object.freeze(
  [
    { name: "workspaces", file: "workspaces.json", version: 1, newer: "readOnly", doc: "workspaces.md" },
    // { name: "commented", version: 9 }, a row that's gone
    {
      name: "${terminalsName}",
      file: "terminals.json",
      version: ${terminals},
      minVersion: ${terminalsMin},
      newer: "writeThrough",
      cardKey: "terminal-registry-corrupt",
    },${extraRow}
  ].map((row) => Object.freeze(row)),
);

export const quoted = (file) => fsSync.existsSync(file) && QUOTE.test(file);
`;
const SCHEMA = ({
  portEnv = "WIDGETS_PORT", portDefault = 3777, budgetLegacy = 0, floor = 1, retries = true, retiresRetries = "", extra = "",
} = {}) => `// A fixture of config/schema.js: import-free.
function wholeAtLeast(floor) {
  return (raw) => (Number(raw) >= floor ? Number(raw) : undefined);
}

const ROWS = [
  { key: "widgets.port", env: "${portEnv}", aliases: ["OLD_WIDGETS_PORT"], type: "int", default: ${portDefault}, doc: "The port." },
  {
    key: "widgets.budgetBytes", env: "WIDGETS_BUDGET_BYTES", type: "bytes",
    default: 1048576, legacyDefault: ${budgetLegacy}, doc: "The budget, floor ${floor}.",
  },
${retries ? `  { key: "widgets.retries", env: "WIDGETS_RETRIES", type: "int", parse: wholeAtLeast(${floor}), default: 3, ${
  retiresRetries ? `removed: "${retiresRetries}", ` : ""}doc: "Retries." },\n` : ""}${extra}];

export const SCHEMA = Object.freeze(ROWS.map((row) => Object.freeze({ ...row })));
`;
const PACKAGE = (node = ">=22.13") => `${JSON.stringify({ name: "widgets", version: "0.2.0", engines: { node } }, null, 2)}\n`;
const BASE_CHANGELOG = `# Changelog

The widgets.

## [Unreleased]

### Upgrade notes

- Nothing to do.

## [0.2.0] - 2026-11-10

### Added

- Widgets.
`;
const NOTE = "- Restart the widget daemon after updating.";
const withNote = (text = BASE_CHANGELOG, note = NOTE) => text.replace("- Nothing to do.\n", `- Nothing to do.\n${note}\n`);
{
  const rows = stateFileRows(STATE());
  verify("stateFileRows: one-line and multi-line rows, a commented row and a quote outside the array ignored",
    [...rows.keys()].join() === "workspaces,terminals"
      && JSON.stringify(rows.get("terminals")) === '{"version":"2","minVersion":"1","file":"terminals.json"}'
      && rows.get("workspaces").minVersion === null,
    JSON.stringify([...rows]));
  const values = protocolValues(PROTOCOL(3, 2));
  verify("protocolValues: both constants (a trailing comment ignored), absent when missing",
    values.PTYHOST_PROTOCOL_VERSION === "3" && values.PTYHOST_MIN_COMPATIBLE === "2" && protocolValues(PROTOCOL(1)).PTYHOST_MIN_COMPATIBLE === null,
    JSON.stringify(values));
  const one = () => 1;
  verify("stableStringify: key order never matters, a function renders as its source, missing is \"absent\"",
    stableStringify({ b: [one], a: 2 }) === stableStringify({ a: 2, b: [one] }) && stableStringify({ b: [one] }) !== stableStringify({ b: [() => 2] })
      && stableStringify(undefined) === "absent");
  const retries = (extra = {}) => new Map([["widgets.retries", { key: "widgets.retries", env: "WIDGETS_RETRIES", default: 3, ...extra }]]);
  const changes = [
    schemaChanges(retries(), retries({ removed: "retries are automatic now", default: 0 })),
    schemaChanges(retries({ removed: "retries are automatic now" }), retries()),
    schemaChanges(retries({ removed: "automatic now" }), retries({ removed: "retries are automatic now" })),
  ];
  verify("schemaChanges: a removed: reason set in place is a removal (alone), cleared is a restore, reworded is no change",
    JSON.stringify(changes) === JSON.stringify([
      ["config/schema.js: removed widgets.retries (WIDGETS_RETRIES)"], ["config/schema.js: restored widgets.retries (WIDGETS_RETRIES)"], [],
    ]), JSON.stringify(changes));
}
{
  // ROOT is only read: its HEAD tree, with the caller's git config (a CI
  // checkout's safe.directory lives there).
  const files = Object.values(WATCHED);
  const head = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: ROOT, env: baseEnv, encoding: "utf8" });
  const blobs = head.status === 0 ? readBlobs(ROOT, files.map((file) => `HEAD:${file}`)) : new Map();
  const missing = files.filter((file) => (blobs.get(`HEAD:${file}`) ?? null) === null);
  verify("every WATCHED path is a file in this checkout's HEAD tree (moving one means pointing WATCHED at the new path)",
    head.status === 0 && missing.length === 0, head.status === 0 ? `not at HEAD: ${missing.join(" ")}` : "this checkout has no HEAD commit");
  const former = Object.values(FORMER_PATHS);
  verify("FORMER_PATHS has a list per WATCHED key, none naming a WATCHED path",
    Object.keys(FORMER_PATHS).sort().join() === Object.keys(WATCHED).sort().join() && former.every(Array.isArray)
      && !former.flat().some((file) => files.includes(file)), JSON.stringify(FORMER_PATHS));
}

// --- 6. check-upgrade-notes on a temp repo ------------------------------------------------
const repo = path.join(base, "repo");
fs.mkdirSync(repo);
const git = (args) => execFileSync("git", [...GIT_ISOLATION, ...args], { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();
function commit(files, message) {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(repo, rel);
    if (text === null) fs.rmSync(file, { force: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }
  git(["add", "-A"]);
  git(["commit", "-q", "--no-verify", "--allow-empty", "-m", message]);
  return git(["rev-parse", "HEAD"]);
}
const fromBase = (sha) => git(["checkout", "-q", "--detach", sha]);
const upgrade = (args, cwd = ROOT) => node([UPGRADE_CLI, ...args], cwd);
git(["init", "-q", "--template=", "-b", "main"]);
const BASE = commit({
  "ptyhost-protocol.js": PROTOCOL(1), "state-files.js": STATE(), "config/schema.js": SCHEMA(), "package.json": PACKAGE(),
  ".nvmrc": "24\n", "CHANGELOG.md": BASE_CHANGELOG, "README.md": "# widgets\n",
}, "base");
{
  const WATCHED_CASES = [
    ["the ptyhost protocol version", { "ptyhost-protocol.js": PROTOCOL(2) }, "ptyhost-protocol.js: PTYHOST_PROTOCOL_VERSION 1 -> 2"],
    ["a new PTYHOST_MIN_COMPATIBLE", { "ptyhost-protocol.js": PROTOCOL(1, 1) }, "ptyhost-protocol.js: PTYHOST_MIN_COMPATIBLE absent -> 1"],
    ["a multi-line state row's version", { "state-files.js": STATE({ terminals: 3 }) }, "state-files.js: terminals version 2 -> 3"],
    ["a state row's minVersion", { "state-files.js": STATE({ terminalsMin: 2 }) }, "state-files.js: terminals minVersion 1 -> 2"],
    ["a state row renamed with its version bump (paired by its file)", { "state-files.js": STATE({ terminalsName: "terminal-registry", terminals: 3 }) },
      "state-files.js: terminal-registry version 2 -> 3 (renamed from terminals)"],
    ["a schema env rename", { "config/schema.js": SCHEMA({ portEnv: "WIDGETS_LISTEN_PORT" }) },
      'config/schema.js: widgets.port env "WIDGETS_PORT" -> "WIDGETS_LISTEN_PORT"'],
    ["a schema default", { "config/schema.js": SCHEMA({ portDefault: 3778 }) }, "config/schema.js: widgets.port default 3777 -> 3778"],
    ["a schema legacyDefault", { "config/schema.js": SCHEMA({ budgetLegacy: 2097152 }) },
      "config/schema.js: widgets.budgetBytes legacyDefault 0 -> 2097152"],
    ["an added schema key", { "config/schema.js": SCHEMA({ extra: '  { key: "widgets.colour", env: "WIDGETS_COLOUR", type: "string" },\n' }) },
      "config/schema.js: added widgets.colour (WIDGETS_COLOUR)"],
    ["a removed schema key", { "config/schema.js": SCHEMA({ retries: false }) }, "config/schema.js: removed widgets.retries (WIDGETS_RETRIES)"],
    ["a schema key retired in place", { "config/schema.js": SCHEMA({ retiresRetries: "retries are automatic now" }) },
      "config/schema.js: removed widgets.retries (WIDGETS_RETRIES)"],
    ["engines", { "package.json": PACKAGE(">=24") }, 'package.json: engines {"node":">=22.13"} -> {"node":">=24"}'],
    [".nvmrc", { ".nvmrc": "25\n" }, ".nvmrc: 24 -> 25"],
  ];
  for (const [name, files, line] of WATCHED_CASES) {
    fromBase(BASE);
    const bare = commit(files, name);
    let r = upgrade(["--repo", repo, "--base", BASE, "--head", bare]);
    verify(`check-upgrade-notes: ${name} is listed and, with no note added, exits 1`,
      r.status === 1 && r.out.split("\n").includes(line) && /upgrade notes: missing\. This change needs an upgrade note/.test(r.err), tail(r));
    commit({ "CHANGELOG.md": withNote() }, `${name}: the note`);
    r = upgrade(["--repo", repo, "--base", BASE]);
    verify(`check-upgrade-notes: ${name} passes once [Unreleased] adds an Upgrade-notes bullet`,
      r.status === 0 && r.out.split("\n").includes(line) && r.out.includes('upgrade notes: ok (1 new "### Upgrade notes" bullet'), tail(r));
  }
}
{
  fromBase(BASE);
  commit({
    "README.md": "# widgets\n\nNow with sprockets.\n",
    "state-files.js": STATE({
      terminalsName: "terminal-registry", extraRow: '\n    { name: "sprockets", file: "sprockets.json", version: 4, minVersion: 2, newer: "readOnly" },',
    }),
    "config/schema.js": SCHEMA({ floor: 2 }),
    "ptyhost-protocol.js": PROTOCOL(1).replace("A fixture", "The fixture"),
  }, "unrelated");
  const r = upgrade(["--base", BASE], repo);
  verify("check-upgrade-notes: an unrelated change (a new state row, a row renamed alone, a parse or doc edit) is \"no watched change\", exit 0 (cwd, HEAD)",
    r.status === 0 && r.out.trim().endsWith("no watched change"), tail(r));
  const PROTOCOL_2 = { "ptyhost-protocol.js": PROTOCOL(2) };
  const NOTE_CASES = [
    ["a note base already had, reflowed, does not count", BASE_CHANGELOG.replace("- Nothing to do.", "- Nothing\n  to do."), 1],
    ["a second copy of a note base had counts", withNote(BASE_CHANGELOG, "- Nothing to do."), 0],
    ["a cut that only moves base's notes into a new release adds none", cutRelease(BASE_CHANGELOG, "0.3.0", "2026-11-20"), 1],
    ["a note under a release section new at head counts (a range across a cut)", cutRelease(withNote(), "0.3.0", "2026-11-20"), 0],
    ["a note under a back-dated release section new at head does not count",
      `${BASE_CHANGELOG}\n## [0.1.5] - 2026-11-05\n\n### Upgrade notes\n\n${NOTE}\n`, 1],
  ];
  for (const [name, text, want] of NOTE_CASES) {
    fromBase(BASE);
    const head = commit({ ...PROTOCOL_2, "CHANGELOG.md": text }, name);
    const res = upgrade(["--repo", repo, "--base", BASE, "--head", head]);
    verify(`check-upgrade-notes: ${name} (exit ${want})`, res.status === want, tail(res));
  }
  // main moves on (a protocol bump with its note); a branch from BASE does not
  // inherit it: the range starts at the merge base.
  fromBase(BASE);
  const mainTip = commit({ ...PROTOCOL_2, "CHANGELOG.md": withNote() }, "main moves on");
  fromBase(BASE);
  const branch = commit({ "README.md": "# widgets\n\nA branch.\n" }, "a branch");
  const res = upgrade(["--repo", repo, "--base", mainTip, "--head", branch]);
  verify("check-upgrade-notes: the range starts at the merge base, so a base that moved on lists nothing of its own",
    res.status === 0 && res.out.includes(`comparing ${BASE.slice(0, 12)}..${branch.slice(0, 12)} (the merge base of`)
      && res.out.trim().endsWith("no watched change"), tail(res));
}
{
  const ERROR_CASES = [
    ["a bad ref", null, ["--base", "0000000000000000000000000000000000000000"], /is not a commit in/],
    ["a schema that imports a module", { "config/schema.js": 'import { ROWS } from "./rows.js";\nexport const SCHEMA = ROWS;\n' }, null,
      /config\/schema\.js at head does not import on its own/],
    ["a schema that does not parse", { "config/schema.js": "export const SCHEMA = [\n" }, null, /config\/schema\.js at head does not import on its own/],
    ["a state-files.js without STATE_FILES", { "state-files.js": "export const ROWS = [];\n" }, null, /no readable `export const STATE_FILES/],
    ["a watched module gone at head", { "state-files.js": null }, null, /state-files\.js is gone at head/],
  ];
  for (const [name, files, args, pattern] of ERROR_CASES) {
    fromBase(BASE);
    const head = files ? commit(files, name) : BASE;
    const r = upgrade(["--repo", repo, ...(args ?? ["--base", BASE, "--head", head])]);
    verify(`check-upgrade-notes: ${name} exits 2`, r.status === 2 && pattern.test(r.err), tail(r));
  }
  const USAGE = [[], ["--base"], ["--head", "HEAD"], ["--base", BASE, "--bogus", "x"], ["--base", BASE, "--base", BASE]];
  const usage = USAGE.map((args) => [args.join(" ") || "(none)", upgrade(args)]).filter(([, r]) => r.status !== 2 || !/^usage: /.test(r.err));
  verify("check-upgrade-notes: a usage error exits 2 with the usage", usage.length === 0, usage.map(([args, r]) => `${args}: ${tail(r)}`).join("; "));
  const left = fs.readdirSync(childTmp).filter((name) => name.startsWith("rv-upgrade-notes-"));
  verify("check-upgrade-notes removes its temp dir every time", left.length === 0, left.join(" "));
}

// --- 7. check-upgrade-notes across a move -------------------------------------------------
{
  // OLD_LAYOUT keeps the must-stay modules under legacy/; a head moving them to
  // WATCHED's paths is a planned move (4.16a1, 4.16b) as the gate sees it.
  const LEGACY = { protocol: "legacy/ptyhost-protocol.js", stateFiles: "legacy/state-files.js", schema: "legacy/schema.js" };
  fromBase(BASE);
  const OLD_LAYOUT = commit({
    "ptyhost-protocol.js": null, "state-files.js": null, "config/schema.js": null,
    [LEGACY.protocol]: PROTOCOL(1), [LEGACY.stateFiles]: STATE(), [LEGACY.schema]: SCHEMA(),
  }, "the old layout");
  const moveIn = ({ protocol = PROTOCOL(1), stateFiles = STATE(), schema = SCHEMA() } = {}) => ({
    ...Object.fromEntries(Object.values(LEGACY).map((file) => [file, null])),
    "ptyhost-protocol.js": protocol, "state-files.js": stateFiles, "config/schema.js": schema,
  });
  const run = (files, name) => {
    fromBase(OLD_LAYOUT);
    const head = commit(files, name);
    return { head, r: upgrade(["--repo", repo, "--base", OLD_LAYOUT, "--head", head]) };
  };
  let { r } = run(moveIn(), "a pure move");
  verify("check-upgrade-notes: a pure move of the must-stay modules is \"no watched change\" (base read at each rename's source), exit 0",
    r.status === 0 && r.out.trim().endsWith("no watched change"), tail(r));
  const BUMPS = [
    "ptyhost-protocol.js: PTYHOST_PROTOCOL_VERSION 1 -> 2", "state-files.js: terminals version 2 -> 3",
    'config/schema.js: widgets.port env "WIDGETS_PORT" -> "WIDGETS_LISTEN_PORT"',
  ];
  ({ r } = run(moveIn({ protocol: PROTOCOL(2), stateFiles: STATE({ terminals: 3 }), schema: SCHEMA({ portEnv: "WIDGETS_LISTEN_PORT" }) }), "a move with bumps"));
  const listed = r.out.split("\n").filter((line) => /^(ptyhost-protocol|state-files|config\/schema)\.js: /.test(line));
  verify("check-upgrade-notes: a move with a bump in each module lists exactly the bumps (a moved schema still loads), exit 1",
    r.status === 1 && JSON.stringify(listed) === JSON.stringify(BUMPS), tail(r));
  // A rewrite outweighing what it keeps: rename detection pairs nothing.
  const padding = Array.from({ length: 60 }, (_, i) => `// Rewrite note ${i}: the acme sprocket store keeps its rows here now.\n`).join("");
  const rewrite = run(moveIn({ stateFiles: `${STATE({ terminals: 3 })}${padding}` }), "a move with a rewrite");
  ({ r } = rewrite);
  verify("check-upgrade-notes: a must-stay module at head with no base path found (no rename, no FORMER_PATHS) exits 2",
    r.status === 2 && /state-files\.js is at head but at none of its paths at base \(state-files\.js\): moved, base path unknown: add its former path to FORMER_PATHS\.stateFiles/.test(r.err),
    tail(r));
  const compared = async (formerPaths) => {
    const tmpDir = fs.mkdtempSync(path.join(base, "compare-"));
    try {
      return await compareCommits({ repo, base: OLD_LAYOUT, head: rewrite.head, tmpDir, formerPaths });
    } catch (error) {
      return { error: error.message };
    }
  };
  const named = await compared({ ...FORMER_PATHS, stateFiles: [LEGACY.stateFiles] });
  verify("check-upgrade-notes: with its old path in FORMER_PATHS, that move reports its bump only",
    JSON.stringify(named.changes) === '["state-files.js: terminals version 2 -> 3"]' && named.added?.length === 0, JSON.stringify(named));
  const wrong = await compared({ ...FORMER_PATHS, stateFiles: ["lib/state-files.js", "state-files.js"] });
  verify("check-upgrade-notes: FORMER_PATHS entries base lacks are tried and named, still exit 2",
    /\(state-files\.js, lib\/state-files\.js\): moved, base path unknown/.test(wrong.error ?? ""), JSON.stringify(wrong));
}

// --- 8. the release scripts parse ------------------------------------------------------
for (const rel of ["scripts/release.sh", "scripts/import-public.sh"]) {
  const file = path.join(ROOT, rel);
  const r = fs.existsSync(file) ? spawnSync("bash", ["-n", file], { encoding: "utf8" }) : null;
  verify(`bash -n ${rel}`, r?.status === 0, r ? r.stderr.trim() : "missing");
}

finish("probe-changelog");
