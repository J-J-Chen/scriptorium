#!/usr/bin/env node
// scripts/check-upgrade-notes.mjs — the upgrade-notes gate (phase 5 increment
// 5.11, docs/operations.md "Releases"; CI's unit job runs it on pull requests):
//
//   node scripts/check-upgrade-notes.mjs --base <ref> [--head <ref>] [--repo <dir>]
//
// It compares head (default HEAD) with its merge base with <ref> (the ref itself
// when it is an ancestor, as a pull request's base is) in <dir> (default: the
// current directory), reading each side's files from git objects (a path
// missing at a ref is absent; the work tree is never read), and lists every
// WATCHED change, the ones an upgrading install may have to act on:
//   ptyhost-protocol.js  PTYHOST_PROTOCOL_VERSION and PTYHOST_MIN_COMPATIBLE
//                        (absent is a value: adding one is a change)
//   state-files.js       a STATE_FILES row's version or minVersion, for a row on
//                        both sides, paired by name or, for a row renamed, by
//                        its literal file (a new or removed row migrates
//                        nothing); the array is read as text, by brace depth,
//                        since the module imports others
//   config/schema.js     a SCHEMA key added, removed or retired in place (a
//                        `removed:` reason set on it), or a key's env, aliases,
//                        default or legacyDefault (each side imported from a
//                        temp copy: the schema is import-free)
//   package.json         engines
//   .nvmrc               its trimmed text
// Head is read at WATCHED's paths. Base is read at the same path or, when base
// has nothing there, at the path git's rename detection says head's file came
// from, then at the key's FORMER_PATHS: a move alone is no change.
// With one, head's CHANGELOG.md must add a "### Upgrade notes" bullet under
// [Unreleased] (or under a release section above every version base's
// changelog has, as a cut makes, for a range that spans one) to the ones base's
// [Unreleased] has. Bullets are compared with their whitespace collapsed and
// counted per copy: a reflowed note is not new, a second "Nothing to do." is.
//
// Exit 0: no watched change, or a note added; 1: a watched change and no note;
// 2: usage, a bad ref, or a side it cannot read (a schema that does not import
// on its own, a STATE_FILES it cannot find, a watched module gone at head or
// at head with no base path found): never a silent pass.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { UPGRADE_NOTES, compareVersions, isVersion, parseChangelog, upgradeNoteLines } from "./changelog.mjs";

const USAGE = "usage: node scripts/check-upgrade-notes.mjs --base <ref> [--head <ref>] [--repo <dir>]";
const ABSENT = "absent";
export const WATCHED = Object.freeze({
  protocol: "ptyhost-protocol.js",
  stateFiles: "state-files.js",
  schema: "config/schema.js",
  packageJson: "package.json",
  nvmrc: ".nvmrc",
  changelog: "CHANGELOG.md",
});
// Each WATCHED key's earlier paths, tried at base after rename detection (a
// move with a heavy edit, or a range past git's rename limit, is no rename).
// Moving a watched file: point WATCHED at the new path and append the old one
// here; keep it while a ref someone may compare against still has it there.
export const FORMER_PATHS = Object.freeze({
  protocol: Object.freeze([]),
  stateFiles: Object.freeze([]),
  schema: Object.freeze([]),
  packageJson: Object.freeze([]),
  nvmrc: Object.freeze([]),
  changelog: Object.freeze([]),
});
// Gone at head means moved: point WATCHED at the new path. At head with no
// base path found means moved from a path FORMER_PATHS does not name yet.
const MUST_STAY = ["protocol", "stateFiles", "schema"];
export const PROTOCOL_NAMES = Object.freeze(["PTYHOST_PROTOCOL_VERSION", "PTYHOST_MIN_COMPATIBLE"]);
export const SCHEMA_FIELDS = Object.freeze(["env", "aliases", "default", "legacyDefault"]);

// A hook's or a caller's repo location never redirects these git calls; --repo
// (or the cwd) names the repo.
const GIT_LOCATION_ENV = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM",
];
const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !GIT_LOCATION_ENV.includes(key))),
  GIT_TERMINAL_PROMPT: "0",
};
const git = (repo, args) => execFileSync("git", args, {
  cwd: repo, env: gitEnv, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"],
});

function resolveCommit(repo, ref) {
  try {
    return git(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`"${ref}" is not a commit in ${repo}`);
  }
}

function mergeBase(repo, a, b) {
  try {
    return git(repo, ["merge-base", a, b]).trim();
  } catch {
    throw new Error(`${a.slice(0, 12)} and ${b.slice(0, 12)} share no history`);
  }
}

// Each "<sha>:<path>" spec's text, or null when the path is absent there (or
// is not a file): one `git cat-file --batch` for them all, sized in bytes.
export function readBlobs(repo, specs) {
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repo, env: gitEnv, input: specs.map((spec) => `${spec}\n`).join(""), maxBuffer: 256 << 20, stdio: ["pipe", "pipe", "pipe"],
  });
  const texts = new Map();
  let at = 0;
  for (const spec of specs) {
    const eol = out.indexOf(0x0a, at);
    const header = /^\S+ (\S+) (\d+)$/.exec(out.toString("utf8", at, eol));
    at = eol + 1;
    if (!header) {
      texts.set(spec, null); // "<spec> missing"
      continue;
    }
    const size = Number(header[2]);
    texts.set(spec, header[1] === "blob" ? out.toString("utf8", at, at + size) : null);
    at += size + 1;
  }
  return texts;
}

// Head path -> the base path git's rename detection pairs it with over the
// whole range (an exact move always; a similar one within the rename limit).
// The flags pin what a config could change: root-relative paths, no color.
export function renamedFrom(repo, base, head) {
  const fields = git(repo, ["diff", "-M", "--diff-filter=R", "--name-status", "-z", "--no-color", "--no-relative", base, head]).split("\0");
  const sources = new Map();
  for (let i = 0; i + 1 < fields.length;) {
    const status = fields[i];
    if (/^[RC]/.test(status)) {
      if (status[0] === "R") sources.set(fields[i + 2], fields[i + 1]);
      i += 3;
    } else {
      i += 2;
    }
  }
  return sources;
}

// JSON with sorted keys, a function as its source, and a missing value as
// "absent": two rows render alike exactly when they mean the same.
export function stableStringify(value) {
  if (value === undefined) return ABSENT;
  const normal = (v) => {
    if (typeof v === "function") return `[function ${v.toString()}]`;
    if (typeof v === "bigint" || (typeof v === "number" && !Number.isFinite(v))) return String(v);
    if (Array.isArray(v)) return v.map(normal);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((key) => [key, normal(v[key])]));
    return v === undefined ? null : v;
  };
  return JSON.stringify(normal(value));
}

const shown = (text) => (text.length > 120 ? `${text.slice(0, 117)}...` : text);

// --- ptyhost-protocol.js ---------------------------------------------------------

export function protocolValues(text) {
  const values = {};
  for (const name of PROTOCOL_NAMES) {
    const match = new RegExp(`^export const ${name}\\s*=\\s*([^;\\n]+?)\\s*;?[ \\t]*(?://.*)?$`, "m").exec(text ?? "");
    values[name] = match ? match[1] : null;
  }
  return values;
}

export function protocolChanges(baseText, headText) {
  const before = protocolValues(baseText);
  const after = protocolValues(headText);
  return PROTOCOL_NAMES.filter((name) => before[name] !== after[name])
    .map((name) => `${WATCHED.protocol}: ${name} ${before[name] ?? ABSENT} -> ${after[name] ?? ABSENT}`);
}

// --- state-files.js ----------------------------------------------------------------

// The end of the string literal opening at `start` (its closing quote + 1).
function stringEnd(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === quote) return i + 1;
  }
  return text.length;
}

// The text with every comment blanked to spaces (strings kept, newlines kept),
// so a brace or a field name in a comment never counts.
export function blankComments(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    let end = i + 1;
    if (`"'\``.includes(text[i])) end = stringEnd(text, i);
    else if (two === "//") end = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
    else if (two === "/*") end = text.indexOf("*/", i + 2) < 0 ? text.length : text.indexOf("*/", i + 2) + 2;
    const piece = text.slice(i, end);
    out += two === "//" || two === "/*" ? piece.replace(/[^\n]/g, " ") : piece;
    i = end;
  }
  return out;
}

// Each top-level "{…}" of the first array after `from` (comments blanked).
function arrayObjects(code, from) {
  const objects = [];
  let depth = 0;
  let objectStart = -1;
  for (let i = from; i < code.length; i += 1) {
    const ch = code[i];
    if (`"'\``.includes(ch)) {
      i = stringEnd(code, i) - 1;
    } else if (depth === 0) {
      if (ch === "[") depth = 1;
    } else if ("[({".includes(ch)) {
      depth += 1;
      if (ch === "{" && depth === 2) objectStart = i;
    } else if ("])}".includes(ch)) {
      if (ch === "}" && depth === 2) objects.push(code.slice(objectStart, i + 1));
      depth -= 1;
      if (depth === 0) return objects;
    }
  }
  return null;
}

const fieldOf = (object, name) => {
  const match = new RegExp(`(?<![\\w$])${name}\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^,}\\s]+)`).exec(object);
  return match ? match[1] : null;
};

const literal = (source) => (source && /^["']/.test(source) ? source.slice(1, -1) : null);

// STATE_FILES rows by name: {version, minVersion} as their source text (null:
// the field is absent) and file, the on-disk name (null: not a literal). An
// absent file has no rows; a file without a readable STATE_FILES array throws,
// naming `label` (the path it was read at). Only the text from the declaration
// on is scanned, so the module's code above it (a regex literal holding a
// quote) never counts.
export function stateFileRows(text, label = WATCHED.stateFiles) {
  const rows = new Map();
  if (text === null) return rows;
  const start = text.search(/^export const STATE_FILES\b/m);
  const objects = start < 0 ? null : arrayObjects(blankComments(text.slice(start)), 0);
  if (!objects) throw new Error(`${label}: no readable \`export const STATE_FILES = [...]\``);
  for (const object of objects) {
    const key = literal(fieldOf(object, "name"));
    if (key === null) throw new Error(`${label}: a STATE_FILES row without a literal name: ${shown(object.replace(/\s+/g, " "))}`);
    if (!rows.has(key)) {
      rows.set(key, { version: fieldOf(object, "version"), minVersion: fieldOf(object, "minVersion"), file: literal(fieldOf(object, "file")) });
    }
  }
  return rows;
}

// Each head row against base's row of its name or, when base has none, the
// row a rename left: base's row of the same literal file whose name head no
// longer has (listed under head's name).
export function stateFileChanges(before, after) {
  const vanished = [...before].filter(([name, row]) => !after.has(name) && row.file !== null);
  const out = [];
  for (const [name, row] of after) {
    let old = before.get(name);
    let renamed = "";
    const at = old || row.file === null ? -1 : vanished.findIndex(([, gone]) => gone.file === row.file);
    if (at >= 0) {
      const [[was, gone]] = vanished.splice(at, 1);
      old = gone;
      renamed = ` (renamed from ${was})`;
    }
    if (!old) continue;
    for (const field of ["version", "minVersion"]) {
      if (old[field] !== row[field]) out.push(`${WATCHED.stateFiles}: ${name} ${field} ${old[field] ?? ABSENT} -> ${row[field] ?? ABSENT}${renamed}`);
    }
  }
  return out;
}

// --- config/schema.js ----------------------------------------------------------------

// SCHEMA rows by key, from one side's text imported as <dir>/<side>/schema.mjs
// (whatever path `label` names it read at: the copy is all that loads, so a
// moved schema loads the same).
export async function schemaRows(text, dir, side, label = WATCHED.schema) {
  const rows = new Map();
  if (text === null) return rows;
  const sideDir = path.join(dir, side);
  fs.mkdirSync(sideDir, { recursive: true });
  const file = path.join(sideDir, "schema.mjs");
  fs.writeFileSync(file, text);
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (error) {
    throw new Error(`${label} at ${side} does not import on its own (it must stay import-free): ${error.message}`, { cause: error });
  }
  if (!Array.isArray(mod.SCHEMA)) throw new Error(`${label} at ${side} exports no SCHEMA array`);
  for (const row of mod.SCHEMA) {
    if (typeof row?.key !== "string") throw new Error(`${label} at ${side}: a SCHEMA row without a key`);
    if (!rows.has(row.key)) rows.set(row.key, row);
  }
  return rows;
}

// A row given a `removed:` reason in place is a removal (its other fields no
// longer matter); one losing it is read again. A reworded reason is no change.
export function schemaChanges(before, after) {
  const out = [];
  const env = (row) => (typeof row.env === "string" ? row.env : "no env");
  const retired = (row) => Boolean(row.removed);
  for (const [key, row] of after) {
    const old = before.get(key);
    if (!old) {
      out.push(`${WATCHED.schema}: added ${key} (${env(row)})`);
      continue;
    }
    if (retired(row) && !retired(old)) {
      out.push(`${WATCHED.schema}: removed ${key} (${env(row)})`);
      continue;
    }
    if (retired(old) && !retired(row)) out.push(`${WATCHED.schema}: restored ${key} (${env(row)})`);
    for (const field of SCHEMA_FIELDS) {
      const a = stableStringify(old[field]);
      const b = stableStringify(row[field]);
      if (a !== b) out.push(`${WATCHED.schema}: ${key} ${field} ${shown(a)} -> ${shown(b)}`);
    }
  }
  for (const [key, row] of before) if (!after.has(key)) out.push(`${WATCHED.schema}: removed ${key} (${env(row)})`);
  return out;
}

// --- package.json, .nvmrc ----------------------------------------------------------

function enginesOf(text, side) {
  if (text === null) return ABSENT;
  try {
    return stableStringify(JSON.parse(text)?.engines);
  } catch (error) {
    throw new Error(`${WATCHED.packageJson} at ${side} is not JSON: ${error.message}`, { cause: error });
  }
}

export function enginesChanges(baseText, headText) {
  const before = enginesOf(baseText, "base");
  const after = enginesOf(headText, "head");
  return before === after ? [] : [`${WATCHED.packageJson}: engines ${before} -> ${after}`];
}

export function nvmrcChanges(baseText, headText) {
  const value = (text) => (text === null ? ABSENT : text.trim() || "(empty)");
  const before = value(baseText);
  const after = value(headText);
  return before === after ? [] : [`${WATCHED.nvmrc}: ${before} -> ${after}`];
}

// --- CHANGELOG.md ----------------------------------------------------------------

// Head's upgrade-note bullets that base's [Unreleased] does not have, counting
// copies: under head's [Unreleased], or under a release section whose version
// is above every one in base's changelog (what a cut makes; a back-dated
// section, or one that is not x.y.z, counts for nothing).
export function addedUpgradeNotes(baseText, headText) {
  const left = new Map();
  for (const line of upgradeNoteLines(baseText ?? "")) left.set(line, (left.get(line) ?? 0) + 1);
  const newest = parseChangelog(baseText ?? "").releases.map((release) => release.version).filter(isVersion)
    .reduce((top, version) => (top === null || compareVersions(version, top) > 0 ? version : top), null);
  const newReleases = parseChangelog(headText ?? "").releases
    .filter((release) => isVersion(release.version) && (newest === null || compareVersions(release.version, newest) > 0));
  const candidates = [
    ...upgradeNoteLines(headText ?? ""),
    ...newReleases.flatMap((release) => release.subsections.get(UPGRADE_NOTES)?.bullets ?? []),
  ];
  const added = [];
  for (const line of candidates) {
    const count = left.get(line) ?? 0;
    if (count > 0) left.set(line, count - 1);
    else added.push(line);
  }
  return added;
}

// --- the comparison ------------------------------------------------------------------

// Each WATCHED key's {base, head, basePath}: head's text at WATCHED's path,
// base's at basePath, the first of that path, its rename source and the key's
// formerPaths that base has (the path itself when none: base's text is null).
// A must-stay module throws when it is at base but not head, or at head with
// no base path found (a move WATCHED or FORMER_PATHS does not know yet).
export function readSides(repo, base, head, formerPaths = FORMER_PATHS) {
  const keys = Object.keys(WATCHED);
  const blobs = readBlobs(repo, [base, head].flatMap((sha) => keys.map((key) => `${sha}:${WATCHED[key]}`)));
  const sides = Object.fromEntries(keys.map((key) => [key, {
    base: blobs.get(`${base}:${WATCHED[key]}`), head: blobs.get(`${head}:${WATCHED[key]}`), basePath: WATCHED[key],
  }]));
  const lost = keys.filter((key) => sides[key].base === null && sides[key].head !== null);
  const tried = new Map();
  if (lost.length) {
    const renames = renamedFrom(repo, base, head);
    for (const key of lost) {
      tried.set(key, [...new Set([renames.get(WATCHED[key]), ...(formerPaths[key] ?? [])])].filter((file) => file && file !== WATCHED[key]));
    }
    const more = readBlobs(repo, [...new Set([...tried.values()].flat())].map((file) => `${base}:${file}`));
    for (const [key, files] of tried) {
      const file = files.find((candidate) => more.get(`${base}:${candidate}`) !== null);
      if (file) Object.assign(sides[key], { base: more.get(`${base}:${file}`), basePath: file });
    }
  }
  for (const key of MUST_STAY) {
    const { base: before, head: after } = sides[key];
    if (before !== null && after === null) {
      throw new Error(`${WATCHED[key]} is gone at head: if it moved, point WATCHED in scripts/check-upgrade-notes.mjs at its new path `
        + `and add this one to FORMER_PATHS.${key}`);
    }
    if (before === null && after !== null) {
      const paths = [WATCHED[key], ...tried.get(key)].join(", ");
      throw new Error(`${WATCHED[key]} is at head but at none of its paths at base (${paths}): moved, base path unknown: `
        + `add its former path to FORMER_PATHS.${key} in scripts/check-upgrade-notes.mjs (or the base predates the module)`);
    }
  }
  return sides;
}

// {changes, added}: every watched change from base to head (two commits), and
// the upgrade notes head adds. formerPaths stands in for FORMER_PATHS.
export async function compareCommits({ repo, base, head, tmpDir, formerPaths = FORMER_PATHS }) {
  const sides = readSides(repo, base, head, formerPaths);
  const pair = (key) => [sides[key].base, sides[key].head];
  const { stateFiles, schema } = sides;
  const changes = [
    ...protocolChanges(...pair("protocol")),
    ...stateFileChanges(stateFileRows(stateFiles.base, stateFiles.basePath), stateFileRows(stateFiles.head, WATCHED.stateFiles)),
    ...schemaChanges(await schemaRows(schema.base, tmpDir, "base", schema.basePath), await schemaRows(schema.head, tmpDir, "head", WATCHED.schema)),
    ...enginesChanges(...pair("packageJson")),
    ...nvmrcChanges(...pair("nvmrc")),
  ];
  return { changes, added: addedUpgradeNotes(...pair("changelog")) };
}

// --- CLI ---------------------------------------------------------------------------

// {base, head, repo}, or null for a usage error.
export function parseArgs(argv, cwd = process.cwd()) {
  const opts = { base: null, head: "HEAD", repo: cwd };
  const names = { "--base": "base", "--head": "head", "--repo": "repo" };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 2) {
    const key = Object.hasOwn(names, argv[i]) ? names[argv[i]] : null;
    const value = argv[i + 1];
    if (!key || seen.has(key) || !value || value.startsWith("-")) return null;
    seen.add(key);
    opts[key] = value;
  }
  if (!opts.base) return null;
  return { ...opts, repo: path.resolve(cwd, opts.repo) };
}

function report({ changes, added }) {
  if (!changes.length) {
    process.stdout.write("no watched change\n");
    return 0;
  }
  process.stdout.write(changes.map((line) => `${line}\n`).join(""));
  if (added.length) {
    process.stdout.write(`upgrade notes: ok (${added.length} new "### ${UPGRADE_NOTES}" bullet${added.length === 1 ? "" : "s"} in ${WATCHED.changelog})\n`);
    return 0;
  }
  process.stderr.write(`upgrade notes: missing. ${changes.length === 1 ? "This change needs" : "These changes need"} an upgrade note: `
    + `add a "### ${UPGRADE_NOTES}" bullet under [Unreleased] in ${WATCHED.changelog} saying what an upgrading install `
    + "must do (\"Nothing to do.\" and why is a note too).\n");
  return 1;
}

export async function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let tmpDir = null;
  try {
    const head = resolveCommit(opts.repo, opts.head);
    const tip = resolveCommit(opts.repo, opts.base);
    const base = mergeBase(opts.repo, tip, head);
    const via = base === tip ? "" : ` (the merge base of ${opts.base} and ${opts.head})`;
    process.stdout.write(`comparing ${base.slice(0, 12)}..${head.slice(0, 12)}${via}\n`);
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rv-upgrade-notes-")));
    return report(await compareCommits({ repo: opts.repo, base, head, tmpDir }));
  } catch (error) {
    process.stderr.write(`check-upgrade-notes: ${error.message}\n`);
    return 2;
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Run only as the entry, compared by realpath (scripts/changelog.mjs's guard).
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) process.exitCode = await main(process.argv.slice(2));
