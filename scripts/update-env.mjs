// `node scripts/update-env.mjs`: what scripts/update.sh (`npm run update`,
// phase 5 increment 5.10c) asks node, one command per call. Read-only: it reads
// config.js, the plist, git objects and its stdin, and never writes, signals or
// starts anything.
//
//   --env
//     NAME='value' lines for update.sh to eval: LABEL, PLIST, PLIST_HERE (1
//     when the label's plist runs this checkout), STATE_DIR, MODE and
//     SNAP_DIR. The label and plist are scripts/service-env.mjs's (--env). The
//     state dir and mode are the plist's (service-env's rule: the shell's,
//     else the plist's EnvironmentVariables, else the default of the checkout
//     the plist runs) only when that plist runs THIS checkout; otherwise this
//     checkout's own (config.js STATE_DIR / INSTANCE_MODE: the shell's, else
//     its default), so an update never takes the state dir of a plist that
//     runs another checkout. Two checkouts can still resolve to one state dir
//     (two clones on the per-user default): SNAP_DIR (snapshotDir) is keyed by
//     checkout, so neither replaces or restores the other's node_modules copy.
//
//   --job STATE_DIR   (stdin: `launchctl print gui/<uid>/<label>`)
//     OWNED (1|0), OWN_REASON and JOB_NODE lines: whether that loaded job is
//     this install's service. Owned only when it runs exactly this checkout's
//     server.js (an argument naming a server.js, relative to its working
//     directory, must be <this ROOT>/server.js; with no such argument, its
//     working directory must be ROOT) AND its environment's state dir, resolved
//     as that job's config.js resolves it (service-env.mjs launchedInstance: an
//     explicit SCRIPTORIUM_/REPORT_VIEWER_STATE_DIR against its working
//     directory, else its checkout's default), is STATE_DIR (by realpath).
//     JOB_NODE is the job's program when that is a node binary, else ''.
//
//   --notes OLD NEW
//     The release notes between two revisions, for a person: the sections of
//     NEW's CHANGELOG.md whose version v has OLD's package.json version < v <=
//     NEW's (Keep a Changelog `## [x.y.z] - date` headings), then NEW's
//     `[Unreleased]` entries that OLD's CHANGELOG.md does not have anywhere
//     (an entry: a `-`/`*`/`+` list item with its indented continuation
//     lines, compared line by line, trimmed), under their `###` headings.
//
// parseLaunchctlPrint, changelogNotes, compareVersions and snapshotDir are
// exports probe-update calls directly; importing this file runs nothing. In the CLI, console.log/info/debug
// go to stderr before config.js evaluates, so a module's log line never reaches
// the eval. Any failure: exit 1 with the reason on stderr and nothing on stdout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../src/server/core/shell.js";
import { launchedInstance, resolveServiceEnv } from "./service-env.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = [
  "usage: node scripts/update-env.mjs --env",
  "       node scripts/update-env.mjs --job STATE_DIR < launchctl-print-output",
  "       node scripts/update-env.mjs --notes OLD_REV NEW_REV",
].join("\n");

const assignments = (record) => Object.entries(record).map(([name, value]) => `${name}=${shellQuote(value ?? "")}\n`).join("");

const realpathOr = (file) => {
  try {
    return fsSync.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};
const samePath = (a, b) => Boolean(a) && Boolean(b) && realpathOr(a) === realpathOr(b);

// --- --env ---------------------------------------------------------------------
// update.sh's dir for its copy of `root`'s node_modules under `stateDir`:
// backups/node_modules.prev/<checkout's name>-<10 hex of sha256(realpath)>.
// The copy inside it is named node_modules, so a walker that skips
// node_modules by name (a legacy state dir is the checkout's own .logs) skips it.
export function snapshotDir(stateDir, root) {
  const real = realpathOr(root);
  const name = path.basename(real).replace(/[^A-Za-z0-9._-]/g, "_") || "checkout";
  const id = createHash("sha256").update(real).digest("hex").slice(0, 10);
  return path.join(stateDir, "backups", "node_modules.prev", `${name}-${id}`);
}

async function updateEnv() {
  const config = await import("../config.js");
  const service = await resolveServiceEnv();
  const here = samePath(service.PLIST_CHECKOUT, config.ROOT_DIR);
  const stateDir = here ? service.STATE_DIR : config.STATE_DIR;
  return {
    LABEL: service.LABEL,
    PLIST: service.PLIST,
    PLIST_HERE: here ? "1" : "0",
    STATE_DIR: stateDir,
    MODE: here ? service.MODE : config.INSTANCE_MODE,
    SNAP_DIR: snapshotDir(stateDir, ROOT),
  };
}

// --- --job ---------------------------------------------------------------------
// `launchctl print`'s top-level `program`, `working directory`, `arguments`
// block and `environment` block (one tab in; `inherited environment`, `default
// environment` and every other block skipped whole). A block closes at a line
// that is exactly one tab and `}`.
export function parseLaunchctlPrint(text) {
  const job = { program: "", arguments: [], workingDirectory: "", environment: {} };
  let block = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (block) {
      if (line === "\t}") {
        block = null;
      } else if (block === "arguments") {
        const arg = /^\t\t(.*)$/.exec(line);
        if (arg) job.arguments.push(arg[1]);
      } else if (block === "environment") {
        const pair = /^\t\t([A-Za-z_][A-Za-z0-9_]*) => (.*)$/.exec(line);
        if (pair) job.environment[pair[1]] = pair[2];
      }
      continue;
    }
    const open = /^\t([a-z][a-z ]*) = \{$/.exec(line);
    if (open) {
      block = open[1] === "arguments" || open[1] === "environment" ? open[1] : "skipped";
      continue;
    }
    const program = /^\tprogram = (.+)$/.exec(line);
    if (program) job.program = program[1];
    const workdir = /^\tworking directory = (.+)$/.exec(line);
    if (workdir) job.workingDirectory = workdir[1];
  }
  return job;
}

const isServerJs = (arg) => typeof arg === "string" && /(?:^|\/)server\.js$/.test(arg);

async function jobVerdict(stateDir, text) {
  const job = parseLaunchctlPrint(text);
  const node = /^node(?:js)?(?:\d[\w.-]*)?$/.test(path.basename(job.program)) ? job.program : "";
  const verdict = (owned, reason) => ({ OWNED: owned ? "1" : "0", OWN_REASON: reason, JOB_NODE: node });
  if (!job.program && !job.arguments.length) return verdict(false, "its launchctl print names no program");
  const cwd = job.workingDirectory || "/";
  const entry = [...job.arguments.slice(1), job.program, job.arguments[0]].find(isServerJs);
  if (entry) {
    const runs = path.resolve(cwd, entry);
    if (!samePath(runs, path.join(ROOT, "server.js"))) return verdict(false, `it runs ${runs}, not this checkout's server.js`);
  } else if (!samePath(job.workingDirectory, ROOT)) {
    return verdict(false, `it names no server.js and its working directory is ${job.workingDirectory || "unset"}, not this checkout`);
  }
  let instance;
  try {
    instance = await launchedInstance({
      ProgramArguments: job.arguments.length ? job.arguments : [job.program],
      WorkingDirectory: job.workingDirectory,
      EnvironmentVariables: job.environment,
    });
  } catch (error) {
    return verdict(false, `its environment does not resolve (${String(error?.message || error).split("\n")[0]})`);
  }
  if (!samePath(instance.stateDir, stateDir)) {
    return verdict(false, `it runs this checkout on the state dir ${instance.stateDir}, not ${stateDir}`);
  }
  return verdict(true, `it runs this checkout on the state dir ${stateDir}`);
}

// --- --notes -------------------------------------------------------------------
// SemVer 2.0.0: build metadata (`+…`) is parsed and has no say in the order.
const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(text) {
  const match = SEMVER.exec(String(text ?? "").trim());
  return match ? { core: match.slice(1, 4).map(Number), pre: match[4] || "" } : null;
}

// SemVer §11.4: dot-separated identifiers left to right, numeric ones
// numerically and below alphanumeric ones (ASCII order); with every shared one
// equal, the shorter list is lower (rc.9 < rc.10, alpha < alpha.1).
function comparePrerelease(a, b) {
  const x = a.split(".");
  const y = b.split(".");
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const xNum = /^\d+$/.test(x[i]);
    const yNum = /^\d+$/.test(y[i]);
    if (xNum && yNum && Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
    if (xNum !== yNum) return xNum ? -1 : 1;
    if (!xNum && x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

// <0, 0, >0 for two version strings (null when either is not SemVer). A
// prerelease sorts below its release.
export function compareVersions(left, right) {
  const a = typeof left === "string" ? parseVersion(left) : left;
  const b = typeof right === "string" ? parseVersion(right) : right;
  if (!a || !b) return null;
  for (let i = 0; i < 3; i += 1) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  return comparePrerelease(a.pre, b.pre);
}

// `## [name] …` sections in file order: {name, heading, lines}. Any other `## `
// heading ends a section; link reference lines (`[x]: url`) are dropped.
function changelogSections(text) {
  const sections = [];
  let current = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const heading = /^## \[([^\]]+)\]/.exec(line);
    if (heading) {
      current = { name: heading[1], heading: line.trimEnd(), lines: [] };
      sections.push(current);
    } else if (/^## /.test(line)) {
      current = null;
    } else if (current && !/^\[[^\]]+\]:\s/.test(line)) {
      current.lines.push(line.trimEnd());
    }
  }
  return sections;
}

const trimBlank = (lines) => {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
};

// A section's list items with the `###` heading each sits under: [{heading,
// lines}]. An item is a `-`/`*`/`+` line and the indented lines after it.
function sectionItems(lines) {
  const items = [];
  let heading = "";
  let item = null;
  for (const line of lines) {
    if (/^### /.test(line)) {
      heading = line;
      item = null;
    } else if (/^\s{0,3}[-*+]\s/.test(line)) {
      item = { heading, lines: [line] };
      items.push(item);
    } else if (item && /^\s+\S/.test(line)) {
      item.lines.push(line);
    } else if (!line.trim()) {
      // A blank line between items; a continuation needs its indent.
    } else {
      item = null;
    }
  }
  return items;
}

const itemKey = (item) => item.lines.map((line) => line.trim()).join("\n");

// The notes text for an update from `from` to `to` (package.json versions, as
// read) given both CHANGELOG.md texts (null: none at that revision).
export function changelogNotes({ fromVersion, toVersion, fromLog, toLog }) {
  const lead = `Version ${fromVersion || "?"} -> ${toVersion || "?"}.`;
  if (toLog === null || toLog === undefined) return `${lead} The target has no CHANGELOG.md.\n`;
  const from = parseVersion(fromVersion) || parseVersion("0.0.0");
  const to = parseVersion(toVersion);
  const out = [];
  for (const section of changelogSections(toLog)) {
    const version = parseVersion(section.name);
    if (!version || !to) continue;
    if (compareVersions(version, from) > 0 && compareVersions(version, to) <= 0) {
      out.push(section.heading, "", ...trimBlank(section.lines), "");
    }
  }
  const unreleased = changelogSections(toLog).find((section) => section.name.toLowerCase() === "unreleased");
  if (unreleased) {
    const known = new Set(changelogSections(fromLog).flatMap((section) => sectionItems(section.lines)).map(itemKey));
    const fresh = sectionItems(unreleased.lines).filter((item) => !known.has(itemKey(item)));
    if (fresh.length) {
      out.push(`${unreleased.heading} (entries this checkout does not have yet)`, "");
      let heading = null;
      for (const item of fresh) {
        if (item.heading && item.heading !== heading) out.push(item.heading, "");
        heading = item.heading;
        out.push(...item.lines, "");
      }
    }
  }
  if (!out.length) return `${lead} CHANGELOG.md has no entries for this update.\n`;
  return `${lead} From CHANGELOG.md:\n\n${trimBlank(out).join("\n")}\n`;
}

// A file at a revision, or null when the revision has none.
function gitShow(rev, file) {
  try {
    return execFileSync("git", ["-C", ROOT, "show", `${rev}:${file}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10000,
    });
  } catch {
    return null;
  }
}

function versionAt(rev) {
  try {
    const version = JSON.parse(gitShow(rev, "package.json") ?? "null")?.version;
    return typeof version === "string" ? version : "";
  } catch {
    return "";
  }
}

function notes(oldRev, newRev) {
  return changelogNotes({
    fromVersion: versionAt(oldRev),
    toVersion: versionAt(newRev),
    fromLog: gitShow(oldRev, "CHANGELOG.md"),
    toLog: gitShow(newRev, "CHANGELOG.md"),
  });
}

// --- CLI -----------------------------------------------------------------------
const readStdin = () => fsSync.readFileSync(0, "utf8");

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === "--env" && rest.length === 0) {
    process.stdout.write(assignments(await updateEnv()));
    return;
  }
  if (command === "--job" && rest.length === 1 && rest[0]) {
    process.stdout.write(assignments(await jobVerdict(rest[0], readStdin())));
    return;
  }
  if (command === "--notes" && rest.length === 2 && rest.every(Boolean)) {
    process.stdout.write(notes(rest[0], rest[1]));
    return;
  }
  console.error(USAGE);
  process.exitCode = 2;
}

// Realpaths on both sides (as service-env.mjs): an import from a probe never runs the CLI.
function isMainModule() {
  try {
    return Boolean(process.argv[1]) && fsSync.realpathSync(process.argv[1]) === fsSync.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  for (const name of ["log", "info", "debug"]) console[name] = (...args) => console.error(...args);
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`update-env: ${String(error?.message || error)}`);
    process.exitCode = 1;
  }
}
