#!/usr/bin/env node
// scripts/changelog.mjs — the CHANGELOG.md contract (phase 5 increment 5.11,
// docs/operations.md "Releases"): Keep a Changelog 1.1 the way CHANGELOG.md
// writes it, checked, read and cut. A module (the exports below; importing it
// runs nothing) and a CLI that scripts/release.sh runs inside whatever repo it
// is in:
//
//   node scripts/changelog.mjs check [--file <CHANGELOG.md>] [--package <package.json>]
//       Prints every problem changelogProblems() finds on stderr and exits 1;
//       else prints "CHANGELOG.md: ok" and exits 0.
//   node scripts/changelog.mjs has-unreleased [--file <CHANGELOG.md>]
//       Exit 0 when [Unreleased] holds at least one bullet, else 1.
//   node scripts/changelog.mjs cut <x.y.z> [--date YYYY-MM-DD] [--file <CHANGELOG.md>]
//       Moves [Unreleased]'s entries into "## [x.y.z] - date" (today's local
//       date by default), in place; exit 1 with the reason when it refuses.
//
// The paths default to CHANGELOG.md and package.json in the current directory.
// A usage error exits 2.
//
// The format: one "# Changelog" title, a preamble, "## [Unreleased]" first,
// then "## [x.y.z] - YYYY-MM-DD" sections newest first (an optional
// " [YANKED]" after the date, as Keep a Changelog allows): versions strictly
// descending, dates never increasing. A section's entries sit under "### "
// subsections drawn from SUBSECTIONS, each at most once per section and each
// with at least one bullet (prose beside the bullets is fine); no text sits
// between a "## " heading and its first "### ", and a release has at least one
// subsection. A trailing block of link reference definitions ("[0.2.0]: …") is
// a footer, outside every section. Headings inside fenced code are text.
// scripts/check-upgrade-notes.mjs reads the "### Upgrade notes" bullets through
// upgradeNoteLines().
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SUBSECTIONS = Object.freeze(["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security", "Upgrade notes"]);
export const UPGRADE_NOTES = "Upgrade notes";
// The version Phase 1 1.16 publishes untagged, before any release section.
export const INITIAL_VERSION = "0.1.0";

const UNRELEASED = "Unreleased";
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEADING = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SECTION = /^\[([^\]]+)\](?: - (\S+))?( \[YANKED\])?$/;
const BULLET = /^[-*+][ \t]+(\S.*)$/;
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const LINK_REF = /^\[[^\]]+\]:[ \t]*\S/;
const SHAPES = '"## [Unreleased]" or "## [x.y.z] - YYYY-MM-DD"';

export const isVersion = (text) => typeof text === "string" && SEMVER.test(text);

// -1, 0 or 1, for two valid versions.
export function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  return 0;
}

// A real calendar date in YYYY-MM-DD (2026-02-30 is not).
export function isDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof text === "string" ? text : "");
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function localDate(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// --- parse -------------------------------------------------------------------

// The first line of the trailing link-reference block (lines.length without one).
function footerStart(lines) {
  let start = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].trim() === "") continue;
    if (!LINK_REF.test(lines[i])) break;
    start = i;
  }
  return start;
}

function newSection(index, text) {
  const match = SECTION.exec(text);
  const label = match ? match[1] : null;
  const dated = Boolean(match?.[2] || match?.[3]);
  let kind = "invalid";
  if (match && label !== UNRELEASED) kind = "release";
  else if (match && !dated) kind = "unreleased";
  return {
    heading: `## ${text}`.trimEnd(), line: index, end: index + 1, kind, label,
    version: kind === "release" ? label : null, date: match?.[2] ?? null, yanked: Boolean(match?.[3]),
    body: "", subsections: new Map(), subsectionList: [], strays: [],
  };
}

function newSubsection(section, index, name) {
  const sub = { name, line: index, known: SUBSECTIONS.includes(name), parts: [], bullets: [], body: "", end: index + 1 };
  section.subsectionList.push(sub);
  if (!section.subsections.has(name)) section.subsections.set(name, sub);
  return { sub, bullet: null, blank: false };
}

// One line of a subsection: a bullet starts an item; an indented line, or an
// unindented one right after the item's text (a lazy continuation), continues
// it; a blank line then unindented text ends it.
function addSubsectionLine(state, line) {
  const item = BULLET.exec(line);
  if (item) {
    state.bullet = [item[1]];
    state.sub.parts.push(state.bullet);
    state.blank = false;
    return;
  }
  if (line.trim() === "") {
    state.blank = true;
    return;
  }
  if (state.bullet && (/^[ \t]/.test(line) || !state.blank)) state.bullet.push(line.trim());
  else state.bullet = null;
  state.blank = false;
}

// The parsed changelog: {lines, title, titles, sections, unreleased, releases,
// strayHeadings, footer}. Each section: {heading, line (0-based), end
// (exclusive), kind ("unreleased" | "release" | "invalid"), label, version,
// date, yanked, body, subsections (Map name -> first {name, line, known,
// bullets, body}), subsectionList (every one, in order), strays (lines of text
// outside a subsection)}. A bullet is its item's text, whitespace collapsed.
export function parseChangelog(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const footer = footerStart(lines);
  const doc = { lines, titles: [], sections: [], strayHeadings: [], footer };
  let section = null;
  let state = null;
  let fence = null;
  const addText = (index, line) => {
    if (state) addSubsectionLine(state, line);
    else if (section && line.trim() !== "") section.strays.push(index);
  };
  for (let i = 0; i < footer; i += 1) {
    const line = lines[i];
    const open = fence ? null : FENCE_OPEN.exec(line);
    const close = fence ? FENCE_CLOSE.exec(line) : null;
    if (fence || open) {
      if (open) fence = open[1];
      else if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      addText(i, line);
      continue;
    }
    const heading = HEADING.exec(line);
    const level = heading ? heading[1].length : 0;
    if (level === 1) doc.titles.push({ line: i, text: heading[2] ?? "" });
    else if (level === 2) {
      section = newSection(i, heading[2] ?? "");
      doc.sections.push(section);
      state = null;
    } else if (level === 3 && section) state = newSubsection(section, i, heading[2] ?? "");
    else if (level) doc.strayHeadings.push({ line: i, text: line.trimEnd() });
    else addText(i, line);
  }
  return finishParse(doc);
}

function finishParse(doc) {
  const { lines, sections } = doc;
  sections.forEach((section, index) => {
    section.end = index + 1 < sections.length ? sections[index + 1].line : doc.footer;
    section.body = lines.slice(section.line + 1, section.end).join("\n");
    section.subsectionList.forEach((sub, subIndex) => {
      sub.end = subIndex + 1 < section.subsectionList.length ? section.subsectionList[subIndex + 1].line : section.end;
      sub.body = lines.slice(sub.line + 1, sub.end).join("\n");
      sub.bullets = sub.parts.map((part) => part.join(" ").replace(/\s+/g, " ").trim());
      delete sub.parts;
    });
  });
  doc.title = doc.titles[0]?.text ?? null;
  doc.unreleased = sections.find((section) => section.kind === "unreleased") ?? null;
  doc.releases = sections.filter((section) => section.kind === "release");
  return doc;
}

// --- check -------------------------------------------------------------------

const where = (section) => (section.kind === "unreleased" ? "[Unreleased]" : section.label ? `[${section.label}]` : `"${section.heading}"`);
const problem = (line, message) => ({ line, message });

function titleProblems(doc) {
  const [first, ...others] = doc.titles;
  if (!first) return [problem(null, 'no "# Changelog" title')];
  const out = [];
  if (first.text !== "Changelog") out.push(problem(first.line, `the title is "# ${first.text}", not "# Changelog"`));
  if (doc.sections.length && first.line > doc.sections[0].line) {
    out.push(problem(first.line, 'the "# Changelog" title comes after the first "## " section'));
  }
  for (const title of others) out.push(problem(title.line, `a second "# " title ("# ${title.text}"): a changelog has one`));
  return out;
}

function unreleasedProblems(doc) {
  const all = doc.sections.filter((section) => section.kind === "unreleased");
  if (!all.length) return [problem(null, 'no "## [Unreleased]" section (it comes first, even when empty)')];
  const out = [];
  const first = doc.sections[0];
  if (first.kind !== "unreleased") {
    out.push(problem(first.line, `"## [Unreleased]" must be the first "## " section, above "${first.heading}"`));
  }
  for (const extra of all.slice(1)) out.push(problem(extra.line, `a second "## [Unreleased]" (the first is at line ${all[0].line + 1})`));
  return out;
}

function shapeProblems(section) {
  if (section.kind === "unreleased") return [];
  if (section.kind === "invalid") {
    const hint = section.label === UNRELEASED ? " ([Unreleased] takes no date)" : "";
    return [problem(section.line, `"${section.heading}" is not ${SHAPES}${hint}`)];
  }
  const out = [];
  if (!isVersion(section.version)) {
    const hint = /^unreleased$/i.test(section.version) ? ' (write it "[Unreleased]")' : "";
    out.push(problem(section.line, `"${section.version}" is not a semver version x.y.z (digits only, no leading zeros)${hint}`));
  }
  if (section.date === null) out.push(problem(section.line, `[${section.version}] has no " - YYYY-MM-DD" date`));
  else if (!isDate(section.date)) out.push(problem(section.line, `"${section.date}" is not a real YYYY-MM-DD date`));
  return out;
}

// Newest first: versions strictly descend and dates never increase, going down.
function orderProblems(doc) {
  const out = [];
  const seen = new Map();
  let above = null;
  let datedAbove = null;
  for (const release of doc.releases) {
    if (isVersion(release.version)) {
      if (seen.has(release.version)) {
        out.push(problem(release.line, `a second [${release.version}] (the first is at line ${seen.get(release.version) + 1})`));
      } else {
        seen.set(release.version, release.line);
        if (above && compareVersions(release.version, above.version) >= 0) {
          out.push(problem(release.line, `[${release.version}] is below [${above.version}]: versions must strictly descend, newest first`));
        }
        above = release;
      }
    }
    if (isDate(release.date)) {
      if (datedAbove && release.date > datedAbove.date) {
        out.push(problem(release.line,
          `[${release.version}] is dated ${release.date}, after [${datedAbove.version}] (${datedAbove.date}) above it: dates must not increase going down`));
      }
      datedAbove = release;
    }
  }
  return out;
}

function subsectionProblems(section) {
  const out = [];
  const first = new Map();
  for (const sub of section.subsectionList) {
    if (!sub.known) {
      out.push(problem(sub.line, `unknown subsection "### ${sub.name}" in ${where(section)} (allowed: ${SUBSECTIONS.join(", ")})`));
    } else if (first.has(sub.name)) {
      out.push(problem(sub.line, `a second "### ${sub.name}" in ${where(section)} (the first is at line ${first.get(sub.name) + 1})`));
    } else first.set(sub.name, sub.line);
    if (!sub.bullets.length) out.push(problem(sub.line, `"### ${sub.name}" in ${where(section)} has no bullet`));
  }
  if (section.strays.length) {
    out.push(problem(section.strays[0], `text in ${where(section)} outside a "### " subsection (entries go under one: ${SUBSECTIONS.join(", ")})`));
  }
  if (section.kind === "release" && !section.subsectionList.length) {
    out.push(problem(section.line, `${where(section)} has no "### " subsection: a release lists at least one entry`));
  }
  return out;
}

function packageProblems(doc, packageVersion) {
  if (packageVersion === undefined) return [];
  if (!isVersion(packageVersion)) return [problem(null, `the package.json version ${JSON.stringify(packageVersion)} is not x.y.z`)];
  // The initial state, a deliberate exemption from the plan's "the package.json
  // version has an entry": Phase 1 1.16 publishes 0.1.0 as an untagged
  // snapshot with no release section, and release.sh prepare cuts the first
  // one (0.2.0) together with its npm version bump. Until then the version
  // stays 0.1.0.
  if (!doc.releases.length) {
    return packageVersion === INITIAL_VERSION ? [] : [problem(null,
      `no release section yet, so the package.json version must be ${INITIAL_VERSION} (the untagged first snapshot), not ${packageVersion}`)];
  }
  const entry = doc.releases.find((release) => release.version === packageVersion);
  if (!entry) return [problem(null, `the package.json version ${packageVersion} has no "## [${packageVersion}] - YYYY-MM-DD" section`)];
  const newest = doc.releases[0];
  if (entry !== newest) {
    return [problem(entry.line, `the package.json version ${packageVersion} is not the newest release (${where(newest)} is above it)`)];
  }
  return [];
}

// Every problem, as "line N: …" (1-based) or a whole-file sentence, by line.
// packageVersion (package.json's "version") is checked against the release
// sections; undefined skips that check.
export function changelogProblems(text, packageVersion) {
  const doc = parseChangelog(text);
  const found = [
    ...titleProblems(doc),
    ...unreleasedProblems(doc),
    ...doc.sections.flatMap(shapeProblems),
    ...doc.strayHeadings.map((h) => problem(h.line, `"${h.text}" is neither a "## " section nor a "### " subsection inside one`)),
    ...orderProblems(doc),
    ...doc.sections.flatMap(subsectionProblems),
    ...packageProblems(doc, packageVersion),
  ];
  return found
    .map((p, index) => ({ ...p, index }))
    .sort((a, b) => (a.line ?? -1) - (b.line ?? -1) || a.index - b.index)
    .map((p) => (p.line === null ? p.message : `line ${p.line + 1}: ${p.message}`));
}

// --- read ----------------------------------------------------------------------

// At least one bullet under [Unreleased] (a stray one, outside a subsection,
// counts here; check reports it).
export function unreleasedHasContent(text) {
  const doc = parseChangelog(text);
  const section = doc.unreleased;
  if (!section) return false;
  return section.subsectionList.some((sub) => sub.bullets.length > 0) || section.strays.some((index) => BULLET.test(doc.lines[index]));
}

// The bullets under [Unreleased]'s "### Upgrade notes", one string per item
// with its whitespace collapsed (so a reflowed note is the same note).
export function upgradeNoteLines(text) {
  return [...(parseChangelog(text).unreleased?.subsections.get(UPGRADE_NOTES)?.bullets ?? [])];
}

// --- cut -----------------------------------------------------------------------

function trimBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") start += 1;
  while (end > start && lines[end - 1].trim() === "") end -= 1;
  return lines.slice(start, end);
}

// [Unreleased]'s entries become "## [version] - date", right below a now-empty
// "## [Unreleased]". Throws, naming the reason, when [Unreleased] is empty, the
// version is not x.y.z, is already released or is not above the newest
// release, or when the result would not pass changelogProblems(result, version).
export function cutRelease(text, version, date) {
  if (!isVersion(version)) {
    throw new Error(`"${version}" is not a release version: x.y.z, digits only, no leading zeros, no "v" or pre-release`);
  }
  if (!isDate(date)) throw new Error(`"${date}" is not a real YYYY-MM-DD date`);
  const doc = parseChangelog(text);
  const section = doc.unreleased;
  if (!section) throw new Error('there is no "## [Unreleased]" section to cut from');
  if (!unreleasedHasContent(text)) throw new Error("[Unreleased] has no entries: nothing to release");
  if (doc.releases.some((release) => release.version === version)) throw new Error(`[${version}] is already in the changelog`);
  const newest = doc.releases.find((release) => isVersion(release.version));
  if (newest && compareVersions(version, newest.version) <= 0) {
    throw new Error(`${version} is not above the newest release, ${newest.version}`);
  }
  const { lines } = doc;
  const rest = lines.slice(section.end);
  const result = [
    ...lines.slice(0, section.line), "## [Unreleased]", "", `## [${version}] - ${date}`, "",
    ...trimBlankLines(lines.slice(section.line + 1, section.end)),
    ...(rest.length ? ["", ...rest] : [""]),
  ].join("\n");
  const problems = changelogProblems(result, version);
  if (problems.length) throw new Error(`the cut changelog would not pass its check:\n  ${problems.join("\n  ")}`);
  return result;
}

// --- CLI -----------------------------------------------------------------------

const USAGE = [
  "usage: node scripts/changelog.mjs check [--file <CHANGELOG.md>] [--package <package.json>]",
  "       node scripts/changelog.mjs has-unreleased [--file <CHANGELOG.md>]",
  "       node scripts/changelog.mjs cut <x.y.z> [--date YYYY-MM-DD] [--file <CHANGELOG.md>]",
].join("\n");
const COMMAND_FLAGS = { check: ["--file", "--package"], "has-unreleased": ["--file"], cut: ["--file", "--date"] };

// {command, file, package, date, version}, or null for a usage error.
export function parseCli(argv) {
  const [command, ...rest] = argv;
  const flags = Object.hasOwn(COMMAND_FLAGS, command) ? COMMAND_FLAGS[command] : null;
  if (!flags) return null;
  const opts = { command, file: "CHANGELOG.md", package: "package.json", date: null, version: null };
  const seen = new Set();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const value = rest[i + 1];
    if (flags.includes(arg)) {
      if (seen.has(arg) || !value || value.startsWith("-")) return null;
      seen.add(arg);
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (command === "cut" && opts.version === null && !arg.startsWith("-")) opts.version = arg;
    else return null;
  }
  if (command === "cut" && opts.version === null) return null;
  return opts;
}

const labelOf = (cwd, file) => {
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : file;
};

function readPackageVersion(file, label) {
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { error: `${label}: cannot read its version (${error.code || error.message})` };
  }
  return { version: pkg?.version === undefined ? null : pkg.version };
}

function runCheck(text, label, opts, cwd) {
  const pkgFile = path.resolve(cwd, opts.package);
  const pkg = readPackageVersion(pkgFile, labelOf(cwd, pkgFile));
  if (pkg.error) {
    process.stderr.write(`${pkg.error}\n`);
    return 1;
  }
  const problems = changelogProblems(text, pkg.version);
  if (problems.length) {
    process.stderr.write(problems.map((p) => `${label}: ${p}\n`).join(""));
    return 1;
  }
  process.stdout.write(`${label}: ok\n`);
  return 0;
}

function runCut(text, label, file, opts, now) {
  const date = opts.date ?? localDate(now);
  let result;
  try {
    result = cutRelease(text, opts.version, date);
  } catch (error) {
    process.stderr.write(`${label}: cannot cut ${opts.version}: ${error.message}\n`);
    return 1;
  }
  fs.writeFileSync(file, result);
  process.stdout.write(`${label}: cut [${opts.version}] - ${date}\n`);
  return 0;
}

export function main(argv, { cwd = process.cwd(), now = new Date() } = {}) {
  const opts = parseCli(argv);
  if (!opts) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const file = path.resolve(cwd, opts.file);
  const label = labelOf(cwd, file);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    process.stderr.write(`${label}: cannot read it (${error.code || error.message})\n`);
    return 1;
  }
  if (opts.command === "check") return runCheck(text, label, opts, cwd);
  if (opts.command === "cut") return runCut(text, label, file, opts, now);
  if (unreleasedHasContent(text)) return 0;
  process.stderr.write(`${label}: [Unreleased] has no entries\n`);
  return 1;
}

// Run only as the entry. Compared by realpath: node names the main module by
// its realpath, argv[1] as typed (a temp path through /var is a symlink on
// macOS, and a guard that misses would exit 0 having checked nothing).
function isEntry() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) process.exitCode = main(process.argv.slice(2));
