// The shell stylesheet's parts (phase 4 increment 4.32): public/styles.css
// became contiguous public/css/*.css parts, linked from index.html in cascade
// order. The split's own proof was one-off (the parts concatenated in link
// order were byte-identical to styles.css, sha256 d2fb695e…99e30; the commit
// message records it); what must stay true after it is checked here, git-free:
// every part linked exactly once and in a self-contained state the browser
// can parse alone, the tokens first. scripts/css-parts.mjs. The tree half of
// probe-css-dead-selectors runs here too, so `npm run test:unit` (a CSS
// edit's gate) catches a dead or stale-allowlisted class; `npm run gate:fe`
// (a JS edit's gate: an edit there can drop the last place a class is
// emitted) runs the probe itself, pinned below.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { balance, coreStylesheets, partProblems, readCoreCss } from "../../scripts/css-parts.mjs";
import { collect, deadClasses, staleAllow } from "../../scripts/probe-css-dead-selectors.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("the tree: every part linked once, self-contained, tokens first", () => {
  assert.deepEqual(partProblems(ROOT), []);
  const parts = coreStylesheets(ROOT);
  assert.ok(parts.length > 5, `parts: ${parts.join(", ")}`);
  assert.ok(!fs.existsSync(path.join(ROOT, "public/styles.css")), "public/styles.css is gone (its parts replace it)");
  assert.match(readCoreCss(ROOT), /^:root \{\n {2}color-scheme: dark;/, "the concatenation opens with the :root tokens");
});

test("the tree: no dead class, no stale ALLOW entry (probe-css-dead-selectors)", () => {
  const { sheets, sources } = collect(ROOT);
  assert.deepEqual(deadClasses({ sheets, sources }).map(({ cls, rel, line }) => `.${cls} (${rel}:${line})`), []);
  const read = (rel) => (fs.existsSync(path.join(ROOT, rel)) ? fs.readFileSync(path.join(ROOT, rel), "utf8") : null);
  assert.deepEqual(staleAllow({ sources, read }).map(({ entry, why }) => `${entry.prefix || entry.name}: ${why}`), []);
});

test("gate:fe runs probe-css-dead-selectors (a JS-only edit can leave a class dead)", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.scripts["gate:fe"], /(?:^|&& )node scripts\/probe-css-dead-selectors\.mjs(?: &&|$)/);
});

test("balance: strings and comments skipped, a straddling block or comment caught", () => {
  assert.deepEqual(balance('.a { content: "}"; } /* { */'), { depth: 0, low: 0, openComment: false });
  assert.deepEqual(balance("@media (x) {\n.a { b: c; }\n"), { depth: 1, low: 0, openComment: false });
  assert.deepEqual(balance("}\n.a {}"), { depth: -1, low: -1, openComment: false });
  assert.equal(balance(".a {} /* open").openComment, true);
});

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-css-parts-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const page = (...hrefs) => `<head>${hrefs.map((h) => `<link rel="stylesheet" href="${h}" />`).join("\n")}</head>`;

test("partProblems: an unlinked part, a missing one, a straddling block, the old link", (t) => {
  const dir = fixture({
    "public/index.html": page("/vendor/xterm/css/xterm.css", "/styles.css", "/css/tokens.css", "/css/a.css", "/css/gone.css"),
    "public/css/tokens.css": ":root { --x: 1; }\n",
    "public/css/a.css": "@media (x) {\n.a { b: c; }\n",
    "public/css/orphan.css": ".o {}\n",
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const problems = partProblems(dir);
  assert.ok(problems.includes("index.html still links /styles.css"), problems.join("\n"));
  assert.ok(problems.includes("public/css/orphan.css is not linked from index.html"));
  assert.ok(problems.includes("index.html links public/css/gone.css, which does not exist"));
  assert.ok(problems.some((p) => p.startsWith("public/css/a.css: unbalanced braces")));
  assert.deepEqual(coreStylesheets(dir), ["public/css/tokens.css", "public/css/a.css", "public/css/gone.css"]);
});

test("partProblems: a clean fixture passes; tokens must lead", (t) => {
  const dir = fixture({
    "public/index.html": page("/css/shell.css", "/css/tokens.css"),
    "public/css/tokens.css": ":root { --x: 1; }\n",
    "public/css/shell.css": ".a { b: c; }\n",
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(partProblems(dir), ["tokens.css (the :root tokens) is not the first part"]);
  fs.writeFileSync(path.join(dir, "public/index.html"), page("/css/tokens.css", "/css/shell.css"));
  assert.deepEqual(partProblems(dir), []);
  assert.equal(readCoreCss(dir), ":root { --x: 1; }\n.a { b: c; }\n");
});
