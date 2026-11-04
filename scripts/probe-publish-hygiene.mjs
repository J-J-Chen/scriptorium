// scripts/probe-publish-hygiene.mjs — pure probe: nothing private creeps back into what
// would be published (phase 1 increment 1.12). The 2026-10-21 history purge replaced
// copied names and IDs, and within days 26 lines had regressed: the fictional-fixture
// rule was prose only. Scans the publishable files (`git ls-files`, tracked plus
// untracked-but-not-ignored, minus the paths `git check-attr` marks export-ignore; or,
// with `--root <dir>`, every file under <dir> minus `.git`, `node_modules` and the
// export-ignore patterns of <dir>/.gitattributes: an extracted release tree; a file
// under an export-ignored directory is out too, as for git archive) line by line for:
//   (a) an entry of the private denylist ($SCRIPTORIUM_PUBLISH_DENYLIST, else
//       ~/.config/scriptorium/publish-denylist.txt; one entry per line, `# ` starts a
//       comment), case-insensitive and word-bounded (`-`, `_`, `/` and `.` are
//       boundaries, so `<entry>-acme` hits and `<entry>ish` does not), in a line or a
//       path, reported as "denylist entry #N" (its line in that file), never the text;
//       every printed line has entries redacted. No denylist: said so, the other
//       rules only (CI, a contributor's clone);
//   (b) the current user's name as a home dir (/Users/<u>, /home/<u>) or a
//       reverse-DNS label (com.<u>.), in a line or a path; not for a name under 3
//       chars or runner/root/user;
//   (c) secret shapes, outside SECRET_FIXTURE_PATHS;
//   (d) real-looking Slack IDs (8-10 characters after `[UWCDGTBA]0`, at least two of
//       them digits, no run of 4 letters: `U0123ALIC` and `C0ACMEGEN12` pass),
//       outside SLACK_ID_ALLOW;
//   (e) a real GitHub account's avatar URL, outside AVATAR_ALLOW_PATHS.
// A line whose path and text match an entry of scripts/publish-hygiene-allow.txt
// (`<path glob>\t<regex>`, a group of them after a `#` reason line) is exempt from
// every rule but a release placeholder; an allow regex that names a denylist entry,
// matches almost any line or does not compile fails the probe (the allow file is
// published too). Every binary is
// listed with its sha256 in scripts/publish-hygiene-assets.txt (`<path>\t<sha256>`), so
// a new or changed one fails until someone has looked at it and listed it.
// `--release` (1.16) also requires the denylist and fails on a leftover release
// placeholder; the default run skips that, so npm test stays green while the
// placeholders wait for their release. Self-tested first in a temp git repo.
// Run: node scripts/probe-publish-hygiene.mjs [--root <dir>] [--release]
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { check, finish, tmpDir } from "./probe-lib.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const ALLOW_FILE = "scripts/publish-hygiene-allow.txt";
export const ASSETS_FILE = "scripts/publish-hygiene-assets.txt";
export const DENYLIST_ENV = "SCRIPTORIUM_PUBLISH_DENYLIST";
export const DEFAULT_DENYLIST = path.join(os.homedir(), ".config", "scriptorium", "publish-denylist.txt");
// Built at run time, so this file never carries the literals --release hunts for.
export const RELEASE_PLACEHOLDERS = Object.freeze(
  ["COPYRIGHT_HOLDER", "GITHUB_OWNER", "PUBLIC_NAME", "PUBLIC_EMAIL"].map((name) => `<${name}>`),
);

// No regex source below matches itself, so this file scans clean.
export const SECRET_SHAPES = Object.freeze([
  { id: "slack-token", re: /xox[abposr]-\d+-/ },
  { id: "github-token", re: /ghp_[A-Za-z0-9]{36}/ },
  { id: "github-fine-grained-token", re: /github_pat_[A-Za-z0-9_]{22,}/ },
  { id: "aws-access-key", re: /AKIA[0-9A-Z]{16}/ },
  { id: "anthropic-key", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { id: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
]);

// Rule (c) only: every other rule still scans these files.
export const SECRET_FIXTURE_PATHS = Object.freeze({
  "plugins/window-descriptions/probes/probe-window-description-digest.mjs":
    "redaction fixtures: the digest must scrub these token shapes before a model reads a pane",
  "plugins/slack/probes/probe-slack-common.mjs":
    "slackAppIdFromAppToken's negative case: a user-token shape is not an app token",
  "scripts/probe-service-plist.mjs": "secretShape's own cases: the plist writer refuses token-shaped values",
  "scripts/probe-notif-secrets-connect.mjs": "made-up tokens the Connect flow stores, quotes and redacts",
  "scripts/probe-state-cli.mjs": "made-up admin keys the state CLI must redact",
  "plugins/cswap-accounts/probes/probe-claude-login-profile.mjs": "`<name>-fixture-only` access tokens in a temp credentials store",
  "plugins/cswap-accounts/probes/probe-claude-inference-native.mjs": "a placeholder OAuth token for a claude pointed at a local listener",
  "plugins/cswap-accounts/probes/probe-claude-quota-native.mjs": "a placeholder OAuth token for a claude pointed at a local listener",
  "plugins/cswap-accounts/probes/probe-claude-tool-search-native.mjs": "a placeholder OAuth token for a claude pointed at a local listener",
  "scripts/probe-window-description-claude.mjs": "pins the window-descriptions plugin's gateway placeholder token",
  "test/unit/logger.test.mjs": "redaction fixtures: the logger must scrub these fake token shapes from every line",
});
export const SLACK_ID_ALLOW = Object.freeze({});
export const AVATAR_ALLOW_PATHS = Object.freeze({});

const AVATAR = /avatars\.githubusercontent\.com\/u\/\d{6,}/;
const SLACK_ID = /(?<![A-Za-z0-9])[UWCDGTBA]0[A-Z0-9]{8,10}(?![A-Za-z0-9])/g;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|icns|bmp|tiff?|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|bz2|xz|7z|wasm|mp3|mp4|m4a|mov|webm|sqlite|db)$/i;
const NOT_A_USER = new Set(["runner", "root", "user"]);
// A hook or `git rebase -x` exports these; the self-test's temp repo must never follow
// them into the caller's repository (the list pr-review-checkout.js scrubs).
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const isolatedGitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_ENV.includes(key)));

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Word-bounded at each edge that is a letter or digit, so `<entry>-acme` hits, `<entry>ish`
// does not, and an entry like `@acme.example` still hits inside `ada@acme.example`.
const bounded = (entry) =>
  `${/^[A-Za-z0-9]/.test(entry) ? "(?<![A-Za-z0-9])" : ""}${escapeRe(entry)}${/[A-Za-z0-9]$/.test(entry) ? "(?![A-Za-z0-9])" : ""}`;
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const mask = (text) => `${text.slice(0, 4)}… (${text.length} chars)`;

function globBody(glob) {
  return glob.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => {
    if (part === "**/") return "(?:.*/)?";
    if (part === "**") return ".*";
    if (part === "*") return "[^/]*";
    if (part === "?") return "[^/]";
    return escapeRe(part);
  }).join("");
}

// A path glob: `*` and `?` within a segment, `**` across them.
export const globRe = (glob) => new RegExp(`^${globBody(glob)}$`);

export function realLookingSlackIds(line) {
  return [...line.matchAll(SLACK_ID)].map((m) => m[0])
    .filter((id) => (id.slice(2).match(/\d/g) || []).length >= 2 && !/[A-Z]{4,}/.test(id));
}

export function userPattern(user) {
  if (typeof user !== "string" || user.length < 3 || NOT_A_USER.has(user.toLowerCase())) return null;
  const name = escapeRe(user);
  return new RegExp(`/(?:Users|home)/${name}(?![A-Za-z0-9._-])|(?<![A-Za-z0-9])com\\.${name}\\.`, "i");
}

function currentUser() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || "";
  }
}

// { file, entries: [{ n, re }], any, error }. `file` is null when no denylist is set up.
// `#` alone or `# ` starts a comment line; `#acme-incidents` is an entry.
export function loadDenylist({ env = process.env, defaultPath = DEFAULT_DENYLIST } = {}) {
  const configured = env[DENYLIST_ENV] || "";
  const file = configured || defaultPath;
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (!configured && error.code === "ENOENT") return { file: null, entries: [], any: null };
    return { file, entries: [], any: null, error: `${configured ? `$${DENYLIST_ENV}` : file} unreadable (${error.code || error.message})` };
  }
  const entries = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const entry = raw.trim();
    if (entry && entry !== "#" && !entry.startsWith("# ")) entries.push({ n: i + 1, body: bounded(entry) });
  });
  return {
    file,
    entries: entries.map(({ n, body }) => ({ n, re: new RegExp(body, "i") })),
    any: entries.length ? new RegExp(entries.map((e) => `(?:${e.body})`).join("|"), "i") : null,
  };
}

export function denylistHits(text, denylist) {
  if (!denylist?.any || !denylist.any.test(text)) return [];
  return denylist.entries.filter((e) => e.re.test(text)).map((e) => e.n);
}

// Every line the probe prints goes through this: a path, a matched Slack ID or a
// quoted allow line may carry an entry too.
export function redactDenylist(text, denylist) {
  if (!denylist?.any || !denylist.any.test(text)) return text;
  return denylist.entries.reduce((out, e) => out.replace(new RegExp(e.re.source, "gi"), `<denylist entry #${e.n}>`), text);
}

// `<path glob>\t<regex>` lines; a group of them follows a `#` reason, a blank line ends it.
export function parseAllow(text, denylist) {
  const entries = [];
  const errors = [];
  let reasoned = false;
  text.split("\n").forEach((rawLine, i) => {
    const raw = rawLine.replace(/\r$/, "");
    const where = `${ALLOW_FILE}:${i + 1}`;
    if (!raw.trim()) {
      reasoned = false;
      return;
    }
    if (raw.startsWith("#")) {
      reasoned = true;
      return;
    }
    const tab = raw.indexOf("\t");
    if (tab <= 0 || tab === raw.length - 1) {
      errors.push(`${where}: expected <path glob><TAB><regex>`);
      return;
    }
    const glob = raw.slice(0, tab);
    const source = raw.slice(tab + 1);
    if (!reasoned) errors.push(`${where}: no # reason line above it`);
    const named = new Set([...denylistHits(source, denylist), ...denylistHits(source.replace(/\\(.)/g, "$1"), denylist)]);
    if (named.size) errors.push(`${where}: regex names denylist entry #${[...named].join(", #")}`);
    let re;
    try {
      re = new RegExp(source);
    } catch {
      errors.push(`${where}: regex does not compile`);
      return;
    }
    if (["", "x", " ", "0"].some((canary) => re.test(canary))) errors.push(`${where}: regex matches almost any line (exempts everything)`);
    entries.push({ line: i + 1, path: globRe(glob), re });
  });
  return { entries, errors };
}

// `<path>\t<sha256>` lines, `#` comments.
export function parseAssets(text) {
  const assets = new Map();
  const errors = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (!raw.trim() || raw.startsWith("#")) return;
    const match = /^([^\t]+)\t([0-9a-f]{64})$/.exec(raw);
    if (match) assets.set(match[1], match[2]);
    else errors.push(`${ASSETS_FILE}:${i + 1}: expected <path><TAB><sha256>`);
  });
  return { assets, errors };
}

// Ordered rules; the last matching one decides. As for git archive, only a bare
// `export-ignore` sets it (`-`/`!` unset it, `export-ignore=<value>` is not set); a pattern
// without a slash matches a name at any depth, one with a slash is anchored.
export function exportIgnoreRules(text) {
  const rules = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [pattern, ...attrs] = line.split(/\s+/);
    const attr = attrs.map((a) => /^([-!]?)export-ignore(=.*)?$/.exec(a)).find(Boolean);
    if (!attr) continue;
    const body = globBody(pattern.replace(/^\//, ""));
    rules.push({ re: new RegExp(pattern.includes("/") ? `^${body}$` : `(?:^|/)${body}$`), set: !attr[1] && !attr[2] });
  }
  return rules;
}

const ancestors = (rel) => rel.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

// A file is left out of an archive when it, or a directory above it, is export-ignored.
export function isExportIgnored(rules, rel) {
  return [...ancestors(rel), rel].some((p) => {
    let ignored = false;
    for (const rule of rules) if (rule.re.test(p)) ignored = rule.set;
    return ignored;
  });
}

export function gitPublishFiles(cwd, { env = process.env } = {}) {
  const git = (args, input) => execFileSync("git", args, { cwd, env, input, encoding: "utf8", maxBuffer: 64 << 20 });
  const files = [...new Set(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean))];
  if (!files.length) return [];
  // The directories too: git archive drops everything under an export-ignored one.
  const paths = [...new Set([...files.flatMap(ancestors), ...files])];
  const out = git(["check-attr", "-z", "--stdin", "export-ignore"], `${paths.join("\0")}\0`).split("\0");
  const ignored = new Set();
  for (let i = 0; i + 2 < out.length; i += 3) if (out[i + 2] === "set") ignored.add(out[i]);
  return files.filter((file) => ![...ancestors(file), file].some((p) => ignored.has(p))).sort();
}

// `skipNodeModules: false` (release-publish's git-archive stage, which holds only
// tracked content, so a tracked node_modules file is published) skips only `.git`.
export function rootPublishFiles(root, { skipNodeModules = true } = {}) {
  let rules = [];
  try {
    rules = exportIgnoreRules(fs.readFileSync(path.join(root, ".gitattributes"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const files = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      if (entry.name === ".git" || (skipNodeModules && entry.name === "node_modules")) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (!isExportIgnored(rules, child)) files.push(child);
    }
  };
  walk("");
  return files.sort();
}

function scanLine(rel, line, n, ctx, findings) {
  const add = (rule, detail) => findings.push({ rule, path: rel, line: n, detail });
  // No allow entry exempts a placeholder: the copyright line's entry must not hide it.
  if (ctx.release) for (const placeholder of RELEASE_PLACEHOLDERS) if (line.includes(placeholder)) add("placeholder", placeholder);
  if (ctx.allow.some((a) => a.path.test(rel) && a.re.test(line))) return;
  for (const entry of denylistHits(line, ctx.denylist)) add("denylist", `denylist entry #${entry}`);
  if (ctx.userRe?.test(line)) add("user", "the current user's name as a home dir or reverse-DNS label");
  if (!Object.hasOwn(SECRET_FIXTURE_PATHS, rel)) {
    for (const shape of SECRET_SHAPES) {
      const match = shape.re.exec(line);
      if (match) add("secret", `${shape.id} ${mask(match[0])}`);
    }
  }
  for (const id of realLookingSlackIds(line)) if (!Object.hasOwn(SLACK_ID_ALLOW, id)) add("slack-id", id);
  if (!Object.hasOwn(AVATAR_ALLOW_PATHS, rel)) {
    const match = AVATAR.exec(line);
    if (match) add("avatar", match[0]);
  }
}

// Scans `files` (relative to `root`): each path for rules (a) and (b), then its content.
// A symlink is scanned as its target text, never followed; a binary (by extension or a
// NUL in its first 8000 bytes) is checked against the assets list instead.
// `staleAssets` also flags a listed path that is no binary here.
export function scanTree({ root, files, denylist, allow = [], assets = new Map(), user = null, release = false, staleAssets = false }) {
  const ctx = { denylist, allow, userRe: userPattern(user), release };
  const findings = [];
  const binaries = new Set();
  for (const rel of files) {
    for (const entry of denylistHits(rel, denylist)) findings.push({ rule: "denylist", path: rel, line: 0, detail: `its path names denylist entry #${entry}` });
    if (ctx.userRe?.test(rel)) findings.push({ rule: "user", path: rel, line: 0, detail: "its path names the current user" });
    const abs = path.join(root, rel);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch (error) {
      if (error.code === "ENOENT") continue; // tracked, deleted in the working tree
      throw error;
    }
    let text;
    if (stat.isSymbolicLink()) {
      text = fs.readlinkSync(abs);
    } else if (stat.isFile()) {
      const buf = fs.readFileSync(abs);
      if (BINARY_EXT.test(rel) || buf.subarray(0, 8000).includes(0)) {
        binaries.add(rel);
        const sum = sha256(buf);
        if (!assets.has(rel)) findings.push({ rule: "binary", path: rel, line: 0, detail: `unlisted binary (sha256 ${sum}): look at it, then list it in ${ASSETS_FILE}` });
        else if (assets.get(rel) !== sum) findings.push({ rule: "binary", path: rel, line: 0, detail: `changed binary (sha256 ${sum}, listed ${assets.get(rel).slice(0, 12)}…): look at it, then update ${ASSETS_FILE}` });
        continue;
      }
      text = buf.toString("utf8");
    } else {
      continue;
    }
    text.split("\n").forEach((raw, i) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line) scanLine(rel, line, i + 1, ctx, findings);
    });
  }
  if (staleAssets) {
    for (const listed of assets.keys()) {
      if (!binaries.has(listed)) findings.push({ rule: "binary", path: listed, line: 0, detail: `listed in ${ASSETS_FILE} but not a publishable binary here` });
    }
  }
  return findings;
}

export const RULES = Object.freeze({
  denylist: "no private denylist entry",
  user: "no current user's name in a path or label",
  secret: "no secret shape outside the fixture paths",
  "slack-id": "no real-looking Slack ID",
  avatar: "no real GitHub avatar URL",
  binary: "every binary listed with its sha256",
  placeholder: "no leftover release placeholder",
});

export function formatFindings(findings, denylist, limit = 25) {
  const shown = findings.slice(0, limit).map((f) => `      ${f.path}${f.line ? `:${f.line}` : ""} ${f.detail}`);
  if (findings.length > limit) shown.push(`      … and ${findings.length - limit} more`);
  return redactDenylist(shown.join("\n"), denylist);
}

function readOptional(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// The whole check over one tree: { findings, errors } (errors = a broken allow, assets or
// denylist file, or --release without a denylist). `gitEnv` is the git mode's environment;
// `skipNodeModules` the root mode's (rootPublishFiles).
export function runScan({ root, mode = "git", denylist, user = null, release = false, gitEnv = process.env, skipNodeModules = true }) {
  const errors = [];
  if (denylist.error) errors.push(`denylist: ${denylist.error}`);
  if (release && !denylist.entries.length) errors.push(`--release needs the denylist (${DENYLIST_ENV} or ${DEFAULT_DENYLIST})`);
  const allowText = readOptional(path.join(root, ALLOW_FILE));
  const allow = allowText == null ? { entries: [], errors: [] } : parseAllow(allowText, denylist);
  const assetsText = readOptional(path.join(root, ASSETS_FILE));
  const assets = assetsText == null ? { assets: new Map(), errors: [] } : parseAssets(assetsText);
  errors.push(...allow.errors, ...assets.errors);
  const files = mode === "root" ? rootPublishFiles(root, { skipNodeModules }) : gitPublishFiles(root, { env: gitEnv });
  const findings = scanTree({ root, files, denylist, allow: allow.entries, assets: assets.assets, user, release, staleAssets: mode === "git" });
  return { files, findings, errors };
}

// In a temp git repo, with GIT_DIR and GIT_INDEX_FILE aimed at a decoy repo the whole time
// (as a hook or `git rebase -x` would set them), which must come out untouched.
function selfTest() {
  const tmp = tmpDir("publish-hygiene");
  const T = (name, ok, detail = "") => check(`self-test: ${name}`, ok, ok ? "" : detail);
  const decoy = path.join(tmp, "decoy");
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  fs.mkdirSync(decoy);
  execFileSync("git", ["init", "-q"], { cwd: decoy, env: isolatedGitEnv(), stdio: "ignore" });
  process.env.GIT_DIR = path.join(decoy, ".git");
  process.env.GIT_INDEX_FILE = path.join(decoy, ".git", "index");
  try {
    const repo = path.join(tmp, "repo");
    const write = (rel, content) => {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), content);
    };
    const git = (...args) => execFileSync("git", ["-c", "user.name=Probe", "-c", "user.email=probe@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, env: isolatedGitEnv(), stdio: ["ignore", "pipe", "pipe"] });
    fs.mkdirSync(repo);
    git("init", "-q");
    const denyFile = path.join(tmp, "denylist.txt");
    fs.writeFileSync(denyFile, "# fictional entries\nWexley\nquuxcorp\n#acme-incidents\n@fnord.example\n");
    const denylist = loadDenylist({ env: { [DENYLIST_ENV]: denyFile } });
    T("denylist loads its entries by file line (`# ` is a comment, `#name` an entry)", denylist.entries.map((e) => e.n).join(",") === "2,3,4,5");
    const missing = loadDenylist({ env: { [DENYLIST_ENV]: path.join(tmp, "nope.txt") } });
    T("a configured but missing denylist is an error", Boolean(missing.error));
    const absent = loadDenylist({ env: {}, defaultPath: path.join(tmp, "nope.txt") });
    T("no denylist at the default path is not an error", !absent.error && absent.file === null && !absent.entries.length);

    // Planted at run time, so neither this file nor gitleaks sees a literal.
    const slackToken = ["xox", "b-1234-", "5678-abcdef"].join("");
    const realId = ["U0", "1A2B3C4D5"].join("");
    const avatar = ["https://avatars.githubusercontent.com/u/", "12345678", "?v=4"].join("");
    write("notes.md", [
      "Ask wexley-acme about it.", // 1: (a), `-` is a boundary
      "The Wexleyan archive.", // 2: inside a longer word, no hit
      "Built in /Users/pebble/src/app.", // 3: (b)
      "Service label com.pebble.viewer.", // 4: (b)
      "Fixtures U0123ALIC and C0ACMEGEN12 stay.", // 5: fictional Slack IDs, no hit
      `Real-looking ${realId} is not.`, // 6: (d)
      `Avatar ${avatar}`, // 7: (e)
      `Released by ${RELEASE_PLACEHOLDERS[2]}`, // 8: --release only
      "See Wexley_notes and post in #acme-incidents.", // 9: (a) twice, `_` is a boundary
      "Mail ada@fnord.example today.", // 10: (a), an entry with a punctuation edge
    ].join("\n") + "\n");
    write("fixture.js", `export const token = "${slackToken}";\n`); // (c)
    write("plugins/slack/probes/probe-slack-common.mjs", `const shape = "${slackToken}"; // quuxcorp\n`); // (c) exempt, (a) still hits
    write("docs/quuxcorp-handoff.md", "Timeline of the outage.\n"); // (a) by its path
    write("deploy/com.pebble.agent.plist", "<plist/>\n"); // (b) by its path
    write("LICENSE", `Copyright (c) 2026 Wexley\nCopyright (c) 2026 ${RELEASE_PLACEHOLDERS[0]}\n`); // allowed; line 2 still a placeholder
    write(ALLOW_FILE, "# the copyright line names the holder\nLICENSE\t^Copyright \\(c\\) \\d{4} \n");
    write(".gitattributes", "private.md export-ignore\n/internal export-ignore\nvalued.md export-ignore=yes\n");
    write("private.md", "Wexley's own runbook.\n");
    write("internal/deep.md", "Wexley inside an export-ignored directory.\n");
    write("valued.md", "quuxcorp: a valued attribute is not set, so git archive keeps this.\n"); // (a)
    write("logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
    write("blob.dat", Buffer.from([0x50, 0x4b, 0, 0, 0x64, 0x61, 0x74, 0x61])); // binary by its NUL
    fs.symlinkSync("/Users/pebble/notes", path.join(repo, "link-out"));
    git("add", "-A");

    const gitEnv = isolatedGitEnv();
    const run = (opts) => runScan({ root: repo, denylist, user: "pebble", gitEnv, ...opts });
    const where = (findings, rule) => findings.filter((f) => f.rule === rule).map((f) => `${f.path}:${f.line}`).sort().join(" ");
    const sorted = (...items) => items.sort().join(" ");
    const first = run({});
    T("allow file and denylist parse clean", !first.errors.length, first.errors.join("; "));
    T("(a) word-bounded denylist hits in lines and paths; the longer word and the allowed copyright line exempt",
      where(first.findings, "denylist") === sorted("notes.md:1", "notes.md:9", "notes.md:9", "notes.md:10", "plugins/slack/probes/probe-slack-common.mjs:1", "docs/quuxcorp-handoff.md:0", "valued.md:1"),
      where(first.findings, "denylist"));
    T("(a) a hit is reported by entry number, never its text",
      [...new Set(first.findings.filter((f) => f.rule === "denylist").map((f) => f.detail))].sort().join("|") ===
        "denylist entry #2|denylist entry #3|denylist entry #4|denylist entry #5|its path names denylist entry #3");
    T("(b) the user's home dir, reverse-DNS label, symlink target and path",
      where(first.findings, "user") === sorted("deploy/com.pebble.agent.plist:0", "link-out:1", "notes.md:3", "notes.md:4"), where(first.findings, "user"));
    T("(c) a secret shape outside the fixture paths only", where(first.findings, "secret") === "fixture.js:1", where(first.findings, "secret"));
    T("(d) only the real-looking Slack ID", where(first.findings, "slack-id") === "notes.md:6", where(first.findings, "slack-id"));
    T("(e) the avatar URL", where(first.findings, "avatar") === "notes.md:7", where(first.findings, "avatar"));
    T("an export-ignored file or directory is not scanned; a valued attribute is",
      !first.files.includes("private.md") && !first.files.includes("internal/deep.md") && first.files.includes("valued.md"), first.files.join(" "));
    T("an unlisted binary fails, by extension or by a NUL", where(first.findings, "binary") === "blob.dat:0 logo.png:0", where(first.findings, "binary"));
    T("placeholders pass without --release", !first.findings.some((f) => f.rule === "placeholder"));
    const report = formatFindings(first.findings, denylist, 100);
    T("the report never prints a denylist entry (a path's included) or a whole secret",
      !/wexley|quuxcorp|acme-incidents|fnord\.example/i.test(report) && !report.includes(slackToken) && report.includes("<denylist entry #3>"), report);

    const sums = Object.fromEntries(["logo.png", "blob.dat"].map((f) => [f, sha256(fs.readFileSync(path.join(repo, f)))]));
    const listed = `# viewed: fixture bytes\nlogo.png\t${sums["logo.png"]}\nblob.dat\t${sums["blob.dat"]}\n`;
    write(ASSETS_FILE, listed);
    T("a listed binary passes", !run({}).findings.some((f) => f.rule === "binary"));
    write(ASSETS_FILE, `logo.png\t${"0".repeat(64)}\nblob.dat\t${sums["blob.dat"]}\ngone.png\t${sums["logo.png"]}\n`);
    T("a changed binary and a stale listing fail", where(run({}).findings, "binary") === "gone.png:0 logo.png:0", where(run({}).findings, "binary"));
    write(ASSETS_FILE, listed);

    write(ALLOW_FILE, [
      "# reason",
      "LICENSE\t^Copyright \\(c\\) \\d{4} Wexley$", // 2: names an entry
      "README.md\t.*", // 3: matches an empty line
      "# reason",
      "notes.md\t(unclosed", // 5: does not compile
      "notes.md\t.", // 6: matches almost any line
      "",
      "LICENSE\tunreasoned", // 8: no reason
      "# reason",
      "notes.md\tWexley(", // 10: names an entry and does not compile
    ].join("\n") + "\n");
    const badAllow = run({}).errors.join("; ");
    T("an allow regex naming a denylist entry fails, by number, compiling or not",
      badAllow.includes(":2: regex names denylist entry #2") && badAllow.includes(":10: regex names denylist entry #2") && !/wexley/i.test(badAllow), badAllow);
    T("an allow regex matching an empty or any short line fails",
      badAllow.includes(":3: regex matches almost any line") && badAllow.includes(":6: regex matches almost any line"), badAllow);
    T("a bad allow regex and an unreasoned entry fail",
      badAllow.includes(":5: regex does not compile") && badAllow.includes(":10: regex does not compile") && badAllow.includes(":8: no # reason line"), badAllow);
    write(ALLOW_FILE, "# the copyright line names the holder\nLICENSE\t^Copyright \\(c\\) \\d{4} \n");

    git("add", "-A");
    git("commit", "-qm", "fixture");
    const tar = path.join(tmp, "export.tar");
    const extracted = path.join(tmp, "export");
    fs.mkdirSync(extracted);
    git("archive", "-o", tar, "HEAD");
    execFileSync("tar", ["-xf", tar, "-C", extracted]);
    const fromRoot = runScan({ root: extracted, mode: "root", denylist, user: "pebble" });
    const fromGit = run({});
    const key = (r) => r.findings.map((f) => `${f.rule} ${f.path}:${f.line}`).sort().join("\n");
    T("--root over an extracted tree finds what the git mode finds", key(fromRoot) === key(fromGit) && fromRoot.files.join() === fromGit.files.join(), key(fromRoot));
    const copied = path.join(tmp, "copy");
    fs.cpSync(repo, copied, { recursive: true, verbatimSymlinks: true });
    const fromCopy = runScan({ root: copied, mode: "root", denylist, user: "pebble" });
    T("--root honours the tree's .gitattributes export-ignore like git archive", key(fromCopy) === key(fromGit) && fromCopy.files.join() === fromGit.files.join(), fromCopy.files.join(" "));

    const release = run({ release: true });
    T("--release fails on a leftover placeholder, even on an allowed line",
      where(release.findings, "placeholder") === "LICENSE:2 notes.md:8" && !release.errors.length, where(release.findings, "placeholder"));
    const noDeny = runScan({ root: repo, denylist: absent, user: "pebble", release: true, gitEnv });
    T("--release without a denylist fails", noDeny.errors.some((e) => e.startsWith("--release needs the denylist")));
    T("without a denylist the generic rules still run", !noDeny.findings.some((f) => f.rule === "denylist") && noDeny.findings.some((f) => f.rule === "secret"));
    T("runner/root/user and short names are not a user rule", [userPattern("runner"), userPattern("root"), userPattern("ab")].every((re) => re === null));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const decoyHead = spawnSync("git", ["rev-parse", "-q", "--verify", "HEAD"], { cwd: decoy, env: isolatedGitEnv() });
    check("self-test: a hook's GIT_DIR/GIT_INDEX_FILE never steer the fixture repo's git (the decoy repo is untouched)",
      decoyHead.status !== 0 && !fs.existsSync(path.join(decoy, ".git", "index")));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function main(argv) {
  let root = null;
  let release = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--root" && argv[i + 1]) root = path.resolve(argv[(i += 1)]);
    else if (argv[i] === "--release") release = true;
    else {
      console.error("usage: node scripts/probe-publish-hygiene.mjs [--root <dir>] [--release]");
      process.exit(2);
    }
  }
  selfTest();
  const denylist = loadDenylist();
  if (!denylist.file && !denylist.error) {
    console.log(`  (no publish denylist: ${DENYLIST_ENV} unset and ${DEFAULT_DENYLIST} absent; generic rules only)`);
  }
  const result = runScan({ root: root || REPO_ROOT, mode: root ? "root" : "git", denylist, user: currentUser(), release });
  check("allow, assets and denylist files are well-formed", !result.errors.length, redactDenylist(result.errors.join("; "), denylist));
  check(`scanned ${result.files.length} publishable files`, result.files.length > 0);
  for (const [rule, name] of Object.entries(RULES)) {
    if (rule === "placeholder" && !release) continue;
    if (rule === "denylist" && !denylist.entries.length) continue;
    const hits = result.findings.filter((f) => f.rule === rule);
    check(name, hits.length === 0, hits.length ? `${hits.length} hit(s)\n${formatFindings(hits, denylist)}` : "");
  }
  finish("probe-publish-hygiene");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main(process.argv.slice(2));
