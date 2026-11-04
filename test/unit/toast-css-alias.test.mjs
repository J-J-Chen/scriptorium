// The toast CSS alias (phase 4 increment 4.36): the toasts' classes were
// renamed `.report-notification*` -> `.toast*`, and for one release every rule
// that paints a toast lists both selectors (`.report-notification, .toast
// {…}`), so a plugin client that still builds the old class keeps painting
// (only CSS: the renamed JS exports and the stack's old id have no alias). The
// JS emits, and the probes select, only the new names. Phase 5's release
// contract retires the old selectors, and this test with them.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readCoreCss } from "../../scripts/css-parts.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const OLD = "report-notification";
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// A selector list split on its top-level commas (a comma inside :not(…),
// [attr="…"] or a string stays in its selector).
function splitSelectors(head) {
  const out = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < head.length; i += 1) {
    const ch = head[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (ch === "," && depth === 0) {
      out.push(head.slice(start, i));
      start = i + 1;
    }
  }
  out.push(head.slice(start));
  return out.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
}

// Every rule head (the text before a `{`) of a stylesheet, comments removed;
// at-rule heads (@media, @keyframes) and keyframe steps are skipped.
function ruleHeads(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const heads = [];
  for (const match of text.matchAll(/([^{};]+)\{/g)) {
    const head = match[1].trim();
    if (!head || head.startsWith("@") || /^(from|to|\d+%)(\s*,\s*(from|to|\d+%))*$/.test(head)) continue;
    heads.push(splitSelectors(head));
  }
  return { text, heads };
}

const hasToastClass = (selector) => /\.toast(?![\w-])|\.toast-[\w-]+/.test(selector);
const toNew = (selector) => selector.replaceAll(OLD, "toast");

function aliasProblems(css) {
  const { text, heads } = ruleHeads(css);
  const problems = [];
  let aliased = 0;
  let oldInHeads = 0;
  for (const selectors of heads) {
    const olds = selectors.filter((s) => s.includes(OLD));
    oldInHeads += olds.reduce((n, s) => n + s.split(OLD).length - 1, 0);
    const news = selectors.filter(hasToastClass);
    if (!olds.length && !news.length) continue;
    const want = olds.map(toNew);
    const missing = want.filter((s) => !news.includes(s));
    const extra = news.filter((s) => !want.includes(s));
    if (missing.length) problems.push(`${selectors.join(", ")}: no new twin for ${missing.join(", ")}`);
    if (extra.length) problems.push(`${selectors.join(", ")}: ${extra.join(", ")} has no .${OLD} alias`);
    if (olds.length) aliased += 1;
  }
  // The old name lives only in those selector lists: no keyframes, animation
  // or custom property keeps it.
  const total = text.split(OLD).length - 1;
  if (total !== oldInHeads) problems.push(`${total - oldInHeads} use(s) of ${OLD} outside a selector list`);
  return { problems, aliased };
}

test("the shell's stylesheet (public/css/*.css): each toast rule lists the old and the new selector, the old only as an alias", () => {
  const core = readCoreCss(ROOT);
  const { problems, aliased } = aliasProblems(core);
  assert.deepEqual(problems, []);
  assert.ok(aliased >= 40, `expected the ~43 toast rules, saw ${aliased}`);
  const { heads } = ruleHeads(core);
  for (const pair of [[".report-notification", ".toast"], [".report-notification-stack", ".toast-stack"], [".report-notification-review", ".toast-review"]]) {
    assert.ok(heads.some((selectors) => pair.every((s) => selectors.includes(s))), `${pair.join(", ")} share a rule`);
  }
  assert.match(core, /@keyframes toast-timer\b/);
});

test("plugin stylesheets follow the same alias rule", () => {
  for (const dir of fs.readdirSync(path.join(ROOT, "plugins"))) {
    const rel = path.join("plugins", dir, "styles.css");
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    assert.deepEqual(aliasProblems(read(rel)).problems, [], rel);
  }
});

// The files that emit or select a toast: the shell, the plugins' clients, and
// the probes (scripts/**, plugins/*/probes), whose old selector in an absence
// check ("no toast") would pass against a page that never builds that class.
function emittersAndSelectors() {
  const files = ["public/index.html", "public/app.js"];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = path.join(rel, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "vendor" && entry.name !== "node_modules") walk(child);
      } else if (/\.(m?js|cjs|html|sh|json|py)$/.test(entry.name)) files.push(child);
    }
  };
  walk("public/js");
  walk("scripts");
  for (const dir of fs.readdirSync(path.join(ROOT, "plugins"))) {
    for (const sub of ["client", "probes"]) {
      if (fs.existsSync(path.join(ROOT, "plugins", dir, sub))) walk(path.join("plugins", dir, sub));
    }
  }
  return files;
}

test("the shell, the clients and the probes use only the new names", () => {
  const files = emittersAndSelectors();
  for (const rel of ["public/js/notifications/toasts.js", "scripts/probe-fe-smoke.mjs", "plugins/slack/client/legacy/slack-search.js", "plugins/slack/probes/probe-slack-api.mjs"]) {
    assert.ok(files.includes(rel), `scanned: ${rel}`);
  }
  const old = /renderReportList|reportListEl|reportNotificationStack|dismissReportNotification|REPORT_NOTIFICATION_MS|report-notification/;
  // probe-css-dead-selectors' ALLOW names the alias prefix it lets stay dead
  // (4.32); it neither emits nor selects it, and names no old JS identifier.
  const allowNamer = "scripts/probe-css-dead-selectors.mjs";
  assert.deepEqual(files.filter((rel) => rel !== allowNamer && old.test(read(rel))), []);
  assert.doesNotMatch(read(allowNamer).replaceAll("report-notification", ""), old);
  assert.match(read("public/index.html"), /id="toastStack"\s+class="toast-stack"/);
});

test("fixture: a rule missing its twin, a twin missing its alias and a stray old name all fail", () => {
  const css = `
    .report-notification, .toast { color: red; }
    .report-notification-title { color: blue; }
    .toast-body { color: green; }
    .report-notification-a .report-notification-b,
    .toast-a .toast-b { color: gray; }
    .x:not(.a, .b), .notif-toast-kill { color: pink; }
    @keyframes report-notification-timer { from { opacity: 1; } to { opacity: 0; } }
  `;
  const { problems, aliased } = aliasProblems(css);
  assert.equal(aliased, 3);
  assert.deepEqual(problems, [
    ".report-notification-title: no new twin for .toast-title",
    ".toast-body: .toast-body has no .report-notification alias",
    "1 use(s) of report-notification outside a selector list",
  ]);
  assert.deepEqual(splitSelectors('.x:not(.a, .b), [data-x="a,b"], .y'), [".x:not(.a, .b)", '[data-x="a,b"]', ".y"]);
});
