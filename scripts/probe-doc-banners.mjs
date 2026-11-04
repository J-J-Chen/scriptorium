// scripts/probe-doc-banners.mjs — pure probe: every design doc opens with a dated
// Status banner. Enforces the banner's PRESENCE and date SHAPE only, never its truth
// (that is the reviewer's job: `head -8 docs/designs/*-DESIGN.md docs/designs/*-HANDOFF.md`).
// Also (5.23a): the design docs live in docs/designs/, none is left at the repo
// root, each one there is listed below, and every relative link and #anchor in
// them resolves (probe-agent-docs' helpers; it checks only the agent guides).
// Run: node scripts/probe-doc-banners.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "./probe-lib.mjs";
import { anchorLinks, headingSlugs, relativeLinks } from "./probe-agent-docs.mjs";
import { listFiles } from "./source-globs.mjs";

export const DESIGN_DIR = "docs/designs";

// Every *-DESIGN.md / *-HANDOFF.md that is rationale-of-record for a live subsystem.
export const DESIGN_DOCS = [
  "docs/designs/NOTIFICATIONS-DESIGN.md",
  "docs/designs/WORKSPACES-DESIGN.md",
  "docs/designs/TASKS-DESIGN.md",
  "docs/designs/SLACK-MESSAGES-FRONTEND-DESIGN.md",
  "docs/designs/SLACK-MESSAGES-HANDOFF.md",
  "docs/designs/REFACTOR-DESIGN.md",
];

const DESIGN_NAME = /-(DESIGN|HANDOFF)\.md$/;

const BANNER_LINES = 8; // the banner must sit in the first N lines.

// Returns { status, date } when the first BANNER_LINES carry both a **Status:** value
// and an ISO **Last verified:** YYYY-MM-DD; otherwise null.
export function bannerStatus(markdown) {
  const head = markdown.split("\n").slice(0, BANNER_LINES).join("\n");
  const statusM = /\*\*Status:\*\*\s*([^\n·|]+)/.exec(head);
  const dateM = /\*\*Last verified:\*\*\s*(\d{4}-\d{2}-\d{2})\b/.exec(head);
  if (!statusM || !dateM) return null;
  return { status: statusM[1].trim(), date: dateM[1] };
}

// The paths in a file list that are design docs (*-DESIGN.md, *-HANDOFF.md).
export function designDocNames(names) {
  return names.filter((name) => DESIGN_NAME.test(name)).sort();
}

// The markdown as GitHub links it: fenced blocks (``` and ~~~) and inline code
// blanked, a link's "title" and <angle brackets> dropped, and each reference
// definition (`[r]: target`) turned into an inline link, so probe-agent-docs'
// extractors see every rendered link and nothing else.
export function linkableMarkdown(markdown) {
  return markdown
    .replace(/^ {0,3}(```|~~~)[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|$(?![\s\S]))/gm, "")
    .replace(/(`+)[^`\n][\s\S]*?\1/g, "")
    .replace(/\]\(<([^>\n]+)>/g, "]($1")
    .replace(/\]\(([^)\s]+)\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))\)/g, "]($1)")
    .replace(/^ {0,3}\[[^\]\n]+\]:\s*<?([^\s>]+)>?.*$/gm, "[ref]($1)");
}

// A design doc's relative links that resolve to nothing, and its #anchors (in
// itself or in another .md file) that name no heading. `read` takes a
// repo-relative path and returns that file's text ("" for a directory), or
// null when it does not exist. A `?query` is dropped, a `/path` starts at the
// repo root, and a target outside the repo is broken.
export function brokenLinks(doc, markdown, read) {
  const dir = path.posix.dirname(doc);
  const md = linkableMarkdown(markdown);
  const resolve = (t) => {
    const file = t.split("?")[0];
    const rel = file.startsWith("/") ? path.posix.normalize(file.slice(1) || ".") : path.posix.join(dir, file);
    return rel === ".." || rel.startsWith("../") ? null : rel.replace(/\/+$/, "");
  };
  const links = relativeLinks(md).filter((t) => { const rel = resolve(t); return rel === null || read(rel) === null; });
  const anchors = anchorLinks(md).filter(({ file, anchor }) => {
    const target = file ? resolve(file) : doc;
    if (target === null || !target.endsWith(".md")) return false;
    const text = target === doc ? markdown : read(target);
    return text !== null && !headingSlugs(text.replace(/^ {0,3}~~~[^\n]*\n[\s\S]*?(?:^ {0,3}~~~[ \t]*$|$(?![\s\S]))/gm, "")).has(anchor);
  }).map(({ file, anchor }) => `${file}#${anchor}`);
  return { links, anchors };
}

function selfTests() {
  const good = "# Title\n\n> **Status:** built · **Last verified:** 2026-09-21 ·\n> **Owner section:** CLAUDE.md\n";
  const b = bannerStatus(good);
  check("fixture: a dated banner parses", !!b && b.status === "built" && b.date === "2026-09-21");
  const noDate = "# Title\n\n> **Status:** built · **Owner section:** CLAUDE.md\n";
  check("fixture: a banner missing Last verified is null", bannerStatus(noDate) === null);
  const late = "# T\n1\n2\n3\n4\n5\n6\n7\n> **Status:** built · **Last verified:** 2026-09-21\n";
  check("fixture: a banner past the first 8 lines is null", bannerStatus(late) === null);
  check("fixture: only *-DESIGN.md / *-HANDOFF.md names are design docs",
    JSON.stringify(designDocNames(["README.md", "X-DESIGN.md", "design.md", "Y-HANDOFF.md", "Z-DESIGN.md.bak"]))
      === JSON.stringify(["X-DESIGN.md", "Y-HANDOFF.md"]));
  const files = new Map([["server.js", ""], ["docs/agents/x.md", "## Here\n"]]);
  const read = (p) => files.get(path.posix.normalize(p)) ?? null;
  const md = "# A\n## Good part\n[s](../../server.js) [g](../../gone.js) [x](../agents/x.md#here) [y](../agents/x.md#nowhere) [a](#good-part) [b](#bad) [w](https://e.com/#z)";
  const got = brokenLinks("docs/designs/A-DESIGN.md", md, read);
  check("fixture: a missing link target and two dead anchors are reported, nothing else",
    JSON.stringify(got) === JSON.stringify({ links: ["../../gone.js"], anchors: ["../agents/x.md#nowhere", "#bad"] }), JSON.stringify(got));
  const forms = [
    "```js\nhandlers[type](event);\n```text\nstill(code);\n```", "~~~md\n[f](../../nope.js)\n~~~", "Write `[x](../../nope.js)` to link.",
    "[q](../../server.js?plain=1) [b](<../../server.js>) [r](/server.js) [d](../agents/)",
    "## Dup\n## Dup\n[d](#dup-1)",
  ].join("\n");
  const formsGot = brokenLinks("docs/designs/A-DESIGN.md", forms, (p) => (p === "docs/agents" ? "" : read(p)));
  check("fixture: code is not a link; ?query, <brackets>, /root, a directory and a repeated heading's -1 resolve",
    JSON.stringify(formsGot) === JSON.stringify({ links: [], anchors: [] }), JSON.stringify(formsGot));
  const hidden = "[t](../../gone.js \"Title\") [u][r] [o](../../../x.md)\n[r]: ../../gone2.js\n";
  const hiddenGot = brokenLinks("docs/designs/A-DESIGN.md", hidden, read);
  check("fixture: a titled link, a reference definition and a target outside the repo are checked",
    JSON.stringify(hiddenGot.links) === JSON.stringify(["../../gone.js", "../../../x.md", "../../gone2.js"]), JSON.stringify(hiddenGot));
}

export function runProbe(rootDir) {
  selfTests();
  for (const doc of DESIGN_DOCS) {
    const p = path.join(rootDir, doc);
    if (!fs.existsSync(p)) {
      check(`${doc} exists`, false, "file not found");
      continue;
    }
    const markdown = fs.readFileSync(p, "utf8");
    const b = bannerStatus(markdown);
    check(`${doc} opens with a dated Status banner`, !!b,
      b ? `status="${b.status}" verified=${b.date}` : "no **Status:** + **Last verified:** YYYY-MM-DD in first 8 lines");
    const read = (rel) => {
      const file = path.join(rootDir, rel);
      return fs.existsSync(file) ? (fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : "") : null;
    };
    const { links, anchors } = brokenLinks(doc, markdown, read);
    check(`${doc}: every relative link resolves`, links.length === 0, links.join(", "));
    check(`${doc}: every #anchor names a heading`, anchors.length === 0, anchors.join(", "));
  }
  // Through listFiles (tracked plus untracked, unignored files): a `*` glob
  // stays in its directory.
  const atRoot = designDocNames(listFiles(["*.md"], { cwd: rootDir }));
  check(`no design doc at the repo root (they live in ${DESIGN_DIR}/)`, atRoot.length === 0, atRoot.join(", "));
  const unlisted = designDocNames(listFiles([`${DESIGN_DIR}/*.md`], { cwd: rootDir }))
    .filter((doc) => !DESIGN_DOCS.includes(doc));
  check(`every ${DESIGN_DIR}/ design doc is in DESIGN_DOCS`, unlisted.length === 0, unlisted.join(", "));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runProbe(process.cwd());
  finish("probe-doc-banners");
}
