// scripts/probe-css-dead-selectors.mjs — pure probe (phase 4 increment 4.32):
// every class a stylesheet selects is a class name the frontend can emit. The
// stylesheets are the shell's parts (public/css/*.css, index.html's link
// order: scripts/css-parts.mjs) and each plugins/<id>/styles.css; a class
// counts as emitted when it appears as a whole word in the FE source:
// public/** (JS, HTML, index.html; not public/css itself), plugins/*/client/**
// (markup.js included) and shared/** (the isomorphic models the FE imports).
// Comments are dropped first (JS `//` and `/* */` wherever they start outside
// a string, template or regex literal; HTML `<!-- -->`, and JS comments in an
// inline <script>), so a class only a comment names is still dead. A
// selector's classes include those inside :not()/:is()/:has() (a class no
// element carries makes its :not() vacuous), those of a nested rule (native
// CSS nesting) and of an @scope prelude, and an escaped name whole
// (`.sm\:hidden` is `sm:hidden`); attribute values, strings and
// @keyframes/@font-face/@property bodies are not selectors.
//
// A chip widgets/chip.js's createChip builds also carries the classes the
// factory makes from its id (`${id}-widget`, `${id}-toggle`, `${id}-dropdown`,
// read from chip.js itself), so each createChip({id}) call's id adds those
// names (a string literal, or a const the same file sets to one; any other id
// fails the probe, which could not tell what it emits).
//
// ALLOW lists the names the source builds at run time instead of spelling
// out, each with its reason. A dynamic prefix must still be built (a
// `<prefix>${` template in the source: a stale entry fails), a server-fed
// name must still be in its server file, and a vendor name in its package
// when the package is installed. The report-notification aliases are dead by
// design: no JS emits them (test/unit/toast-css-alias.test.mjs pins that).
// Run: node scripts/probe-css-dead-selectors.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { check, finish } from "./probe-lib.mjs";
import { coreStylesheets } from "./css-parts.mjs";

export const ALLOW = [
  {
    prefix: "toast-",
    reason: "a toast's kind: public/js/notifications/toasts.js builds `toast toast-${kind}` (4.36)",
  },
  {
    prefix: "report-notification",
    alias: true,
    reason: "4.36's one-release CSS aliases of the toast classes (`.report-notification*` beside `.toast*`): no JS emits them, by design, until Phase 5's release contract removes them",
  },
  {
    prefix: "is-",
    reason: "state modifiers built as `is-${state}`: the Slack levels and mutations, the WAKE sleep rows, the stops chip's notes, the Calendar RSVP, the Reviews panels and menus, Linear's issue kinds, the Settings problems",
  },
  {
    prefix: "tone-",
    reason: "the Reviews tags' and PR chips' tone: reviews-format.js and reviews-page.js build `tone-${tone}` from the server's verdicts",
  },
  {
    name: "clarification",
    server: "plugins/requests/server/requests.js",
    reason: "a request thread entry's kind, sent by the server (addThread(..., { kind })) and added as a class by plugins/requests/client/requests.js",
  },
  {
    name: "xterm-viewport",
    vendor: "node_modules/@xterm/xterm/lib/xterm.js",
    reason: "xterm.js builds the viewport element (the vendored package, not FE source)",
  },
  {
    name: "allow-transparency",
    vendor: "node_modules/@xterm/xterm/lib/xterm.js",
    reason: "xterm.js sets it on .xterm when the terminal allows transparency (the vendored package)",
  },
];

// The chip factory (host.topbar.addChip's build({createChip})).
export const CHIP_FACTORY = "public/js/widgets/chip.js";

const blankOut = (s) => s.replace(/[^\n]/g, " ");

// A stylesheet's text with comments, strings and attribute selectors blanked
// (newlines kept, so offsets keep their line). A backslash escape outside a
// string stays as written (`\:`, `\[`, `\31 `), never opening a string or an
// attribute selector.
function blank(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  // The end of the quoted string that opens at i (its closing quote, or the
  // line's end: an unclosed string ends there).
  const stringEnd = (at) => {
    const q = text[at];
    let j = at + 1;
    while (j < n && text[j] !== q && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
    return Math.min(j + 1, n);
  };
  while (i < n) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      out += blankOut(text.slice(i, stop));
      i = stop;
    } else if (ch === '"' || ch === "'") {
      const stop = stringEnd(i);
      out += blankOut(text.slice(i, stop));
      i = stop;
    } else if (ch === "\\") {
      out += text.slice(i, i + 2);
      i += 2;
    } else if (ch === "[") {
      // an attribute selector (or a grid line name in a declaration): to its
      // `]` on this line, its strings and escapes skipped
      let j = i + 1;
      while (j < n && text[j] !== "]" && text[j] !== "\n") {
        if (text[j] === '"' || text[j] === "'") j = stringEnd(j);
        else j += text[j] === "\\" ? 2 : 1;
      }
      const stop = text[j] === "]" ? j + 1 : j;
      out += blankOut(text.slice(i, stop));
      i = stop;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

const OPAQUE = /^@(?:-webkit-)?(?:keyframes|font-face|property|page|counter-style|font-feature-values)\b/;
// A class: a dot, then an identifier whose characters may be escaped (`\:`,
// `\31 `).
const ESC = String.raw`\\(?:[0-9a-fA-F]{1,6}[ \t]?|[^\n0-9a-fA-F])`;
const CLASS_RE = new RegExp(String.raw`\.(-?(?:[_A-Za-z]|${ESC})(?:[\w-]|${ESC})*)`, "g");
const unescapeCss = (name) => name.replace(new RegExp(ESC, "g"), (esc) => {
  const hex = /^\\([0-9a-fA-F]{1,6})/.exec(esc);
  return hex ? String.fromCodePoint(parseInt(hex[1], 16)) : esc.slice(1);
});

// Every class a stylesheet's selectors name: [{cls, line}], in order. A
// style rule's body holds declarations and, with native CSS nesting, nested
// rules: a `{` there opens a nested rule whose prelude is a selector (a
// custom property's `{` value aside). An opaque at-rule's body is no
// selector, nor anything nested in it.
export function stylesheetClasses(text) {
  const t = blank(text);
  const out = [];
  const stack = []; // per open block: true when its contents are opaque
  let start = 0;
  const collect = (prelude, base) => {
    for (const m of prelude.matchAll(CLASS_RE)) {
      out.push({ cls: unescapeCss(m[1]), line: t.slice(0, base + m.index).split("\n").length });
    }
  };
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (ch === "{") {
      const prelude = t.slice(start, i);
      const head = prelude.trim();
      const inOpaque = stack.includes(true);
      const customProperty = /^--[\w-]*\s*:/.test(head);
      if (!inOpaque && head && !customProperty && (!head.startsWith("@") || /^@scope\b/.test(head))) collect(prelude, start);
      stack.push(inOpaque || customProperty || OPAQUE.test(head));
      start = i + 1;
    } else if (ch === "}") {
      stack.pop();
      start = i + 1;
    } else if (ch === ";") {
      start = i + 1;
    }
  }
  return out;
}

const REGEX_AFTER_KEYWORDS = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const WORD = /[\w$]+/y;
// A `/` starts a regex when the last token cannot end an operand: an
// operator, an opening bracket, a keyword such as return, or nothing.
const regexMayStart = (prev) => prev === "" || /^[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) || REGEX_AFTER_KEYWORDS.has(prev);

// The end of the comment that opens at src[i], or i when none does.
function commentEnd(src, i) {
  if (src[i] !== "/" || (src[i + 1] !== "/" && src[i + 1] !== "*")) return i;
  const end = src[i + 1] === "/" ? src.indexOf("\n", i) : src.indexOf("*/", i + 2);
  if (end < 0) return src.length;
  return src[i + 1] === "/" ? end : end + 2;
}

// The end of the quoted string, or of the regex literal (its flags too),
// that opens at src[i]; one that does not close ends at its line's end.
function quotedEnd(src, i) {
  let j = i + 1;
  while (j < src.length && src[j] !== src[i] && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
  return Math.min(j + 1, src.length);
}
function regexEnd(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length && src[j] !== "\n") {
    const c = src[j];
    if (c === "\\") j += 1;
    else if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) break;
    j += 1;
  }
  WORD.lastIndex = j + 1;
  return WORD.test(src) ? WORD.lastIndex : Math.min(j + 1, src.length);
}

// One step of the scan inside a template literal's text, and one in code
// (s: {i, prev, depth, exprs, inTemplate}; prev is the last token: a
// punctuator, a word, or "v" for a value; exprs the code depth each open
// `${` closes at).
function templateStep(src, s) {
  const c = src[s.i];
  if (c === "\\") s.i += 2;
  else if (c === "`") {
    s.inTemplate = false;
    s.prev = "v";
    s.i += 1;
  } else if (c === "$" && src[s.i + 1] === "{") {
    s.inTemplate = false;
    s.exprs.push(s.depth);
    s.depth += 1;
    s.prev = "{";
    s.i += 2;
  } else s.i += 1;
}
function codeStep(src, s) {
  const c = src[s.i];
  if (c === "/" && regexMayStart(s.prev)) {
    s.i = regexEnd(src, s.i);
    s.prev = "v";
  } else if (c === '"' || c === "'") {
    s.i = quotedEnd(src, s.i);
    s.prev = "v";
  } else if (c === "`") {
    s.inTemplate = true;
    s.i += 1;
  } else if (c === "}" && s.exprs.at(-1) === s.depth - 1) {
    s.exprs.pop();
    s.depth -= 1;
    s.inTemplate = true;
    s.i += 1;
  } else if (/[\w$]/.test(c)) {
    WORD.lastIndex = s.i;
    WORD.test(src);
    s.prev = /\d/.test(c) ? "v" : src.slice(s.i, WORD.lastIndex);
    s.i = WORD.lastIndex;
  } else {
    if (c === "{") s.depth += 1;
    else if (c === "}") s.depth -= 1;
    if (!/\s/.test(c)) s.prev = c;
    s.i += 1;
  }
}

// A JS source with its comments blanked (newlines kept). Strings, template
// literals (and the code in their `${}`) and regex literals are kept as
// written, so a `//` or `/*` inside one opens no comment. An unclosed string
// or regex ends at its line's end, so a misread one spoils one line at most.
export function stripJsComments(src) {
  const s = { i: 0, prev: "", depth: 0, exprs: [], inTemplate: false };
  const parts = [];
  let from = 0; // the start of the source not yet copied
  while (s.i < src.length) {
    if (s.inTemplate) {
      templateStep(src, s);
      continue;
    }
    const end = commentEnd(src, s.i);
    if (end > s.i) {
      parts.push(src.slice(from, s.i), blankOut(src.slice(s.i, end)));
      from = end;
      s.i = end;
    } else codeStep(src, s);
  }
  parts.push(src.slice(from));
  return parts.join("");
}

// An HTML file with its comments blanked, and the JS comments of each inline
// <script>.
export function stripHtmlComments(html) {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, blankOut)
    .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_, open, body, close) => open + stripJsComments(body) + close);
}

// A source file's code: its text with its comments blanked.
export function codeOf({ rel, text }) {
  return /\.html?$/.test(rel) ? stripHtmlComments(text) : stripJsComments(text);
}

// The words of the FE code (comments already dropped: codeOf).
export function sourceWords(codes) {
  const words = new Set();
  for (const code of codes) for (const m of code.matchAll(/-?[A-Za-z_][\w-]*/g)) words.add(m[0]);
  return words;
}

// The static stems the code builds names from (`foo-${...}`).
export function dynamicStems(codes) {
  const stems = new Set();
  for (const code of codes) for (const m of code.matchAll(/(?<![\w-])([A-Za-z][\w-]*-)\$\{/g)) stems.add(m[1]);
  return stems;
}

// The object literal that opens at code[at] (a `{`), with what is nested in
// it blanked and its strings' contents masked (`"…"` keeps its quotes and
// length), so its own keys can be matched; null when it does not close.
function objectLiteral(code, at) {
  let flat = "";
  let depth = 0;
  let i = at;
  while (i < code.length) {
    const c = code[i];
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1;
      const lit = code.slice(i, j + 1);
      flat += depth === 1 ? c + "_".repeat(Math.max(lit.length - 2, 0)) + c : " ".repeat(lit.length);
      i = j + 1;
      continue;
    }
    if (c === "{" || c === "(" || c === "[") depth += 1;
    else if (c === "}" || c === ")" || c === "]") depth -= 1;
    flat += depth > 1 || (depth === 1 && /[)\]}]/.test(c)) ? " " : c;
    i += 1;
    if (depth === 0) return flat;
  }
  return null;
}

// The classes createChip builds from a chip's id: {suffixes, classes, unresolved}.
// The suffixes are the factory's own `${…}-<suffix>` templates; each
// createChip({id}) call (not the factory's definition) adds `<id>-<suffix>`
// for each. An id that is neither a string literal nor a const the same file
// sets to one, or a call whose argument is no object literal, is
// unresolved: [{rel, id}].
export function chipClasses(sources) {
  const factory = sources.find((s) => s.rel === CHIP_FACTORY);
  const suffixes = factory ? [...new Set([...codeOf(factory).matchAll(/\$\{[^}`]*\}-([a-z][\w-]*)/g)].map((m) => m[1]))] : [];
  const classes = new Set();
  const unresolved = [];
  for (const source of sources) {
    const code = codeOf(source);
    for (const call of code.matchAll(/(?<!function\s+)\bcreateChip\(\s*/g)) {
      const at = call.index + call[0].length;
      const object = code[at] === "{" ? objectLiteral(code, at) : null;
      const key = object && /[{,]\s*id\s*(?::\s*(["']_*["']|[A-Za-z_$][\w$]*)\s*)?(?=[,}])/.exec(object);
      if (!key) {
        unresolved.push({ rel: source.rel, id: code.slice(at, at + 40).split("\n")[0] });
        continue;
      }
      // `{ id, … }`: the shorthand names a binding `id`
      const expr = key[1] === undefined ? "id" : /^["']/.test(key[1]) ? code.substr(at + key.index + key[0].indexOf(key[1]), key[1].length) : key[1];
      let id = /^["']/.test(expr) ? expr.slice(1, -1) : null;
      if (id === null) {
        const bound = new RegExp(String.raw`\bconst\s+${expr.replace(/\$/g, "\\$")}\s*=\s*("[^"\\\n]*"|'[^'\\\n]*')(?!\s*[-+.?[(*/%&|])`).exec(code);
        id = bound ? bound[1].slice(1, -1) : null;
      }
      if (id === null) unresolved.push({ rel: source.rel, id: expr });
      else for (const suffix of suffixes) classes.add(`${id}-${suffix}`);
    }
  }
  return { suffixes, classes, unresolved };
}

export function allowedBy(cls, allow) {
  return allow.find((entry) => (entry.prefix ? cls.startsWith(entry.prefix) : entry.name === cls)) || null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The dead classes: [{cls, rel, line}] for every selector class no source
// word names, no chip builds and no ALLOW entry covers. A class with
// characters a word cannot hold (an escaped `sm:hidden`) is looked for as a
// whole token of the code.
export function deadClasses({ sheets, sources, allow = ALLOW }) {
  const codes = sources.map(codeOf);
  const words = sourceWords(codes);
  for (const cls of chipClasses(sources).classes) words.add(cls);
  let joined = null;
  const emitted = (cls) => {
    if (words.has(cls)) return true;
    if (/^-?[A-Za-z_][\w-]*$/.test(cls)) return false;
    joined ??= codes.join("\n");
    return new RegExp(String.raw`(?<![\w-])${escapeRe(cls)}(?![\w-])`).test(joined);
  };
  const dead = [];
  for (const { rel, text } of sheets) {
    for (const { cls, line } of stylesheetClasses(text)) {
      if (!emitted(cls) && !allowedBy(cls, allow)) dead.push({ cls, rel, line });
    }
  }
  return dead;
}

// ALLOW entries that no longer hold: [{entry, why}].
export function staleAllow({ sources, allow = ALLOW, read }) {
  const stems = dynamicStems(sources.map(codeOf));
  const out = [];
  for (const entry of allow) {
    if (entry.prefix && !entry.alias && !stems.has(entry.prefix)) out.push({ entry, why: `no source builds \`${entry.prefix}\${…}\`` });
    if (entry.server) {
      const text = read(entry.server);
      if (text === null || !new RegExp(`["'\`]${entry.name}["'\`]`).test(text)) out.push({ entry, why: `${entry.server} no longer sends "${entry.name}"` });
    }
    if (entry.vendor) {
      const text = read(entry.vendor);
      if (text !== null && !text.includes(entry.name)) out.push({ entry, why: `${entry.vendor} no longer has ${entry.name}` });
    }
  }
  return out;
}

function walk(root, rel, test, out = []) {
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) walk(root, child, test, out);
    else if (test(child)) out.push(child);
  }
  return out;
}

// The tree's stylesheets and FE sources: {sheets, sources} as {rel, text}.
export function collect(root) {
  const read = (rel) => ({ rel, text: fs.readFileSync(path.join(root, rel), "utf8") });
  const pluginIds = fs.existsSync(path.join(root, "plugins"))
    ? fs.readdirSync(path.join(root, "plugins"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()
    : [];
  const sheets = [
    ...coreStylesheets(root),
    ...pluginIds.map((id) => `plugins/${id}/styles.css`).filter((rel) => fs.existsSync(path.join(root, rel))),
  ].map(read);
  const fe = (rel) => /\.(?:m?js|html)$/.test(rel) && !rel.startsWith("public/css/");
  const sources = [
    ...walk(root, "public", fe),
    ...walk(root, "shared", fe),
    ...pluginIds.flatMap((id) => walk(root, `plugins/${id}/client`, fe)),
  ].map(read);
  return { sheets, sources };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function selfTests() {
  const sheets = [{
    rel: "fixture.css",
    text: [
      "/* .commented-out { } */",
      ".used-a, .unused-b:hover { color: red; }",
      ".toast-wobble { color: blue; }",
      '.used-a[data-x=".not-a-class"] { content: ".nor-this"; }',
      "@media (max-width: 900.5px) { .used-a:not(.unused-c) { margin: 0; } }",
      "@keyframes spin { 0.5% { opacity: 0.5; } to { opacity: 1; } }",
      ".only-in-a-comment { }",
    ].join("\n"),
  }];
  const sources = [{ rel: "fixture.js", text: 'el.className = "used-a";\n// only-in-a-comment\nconst t = `toast-${kind}`;\n' }];
  const allow = [{ prefix: "toast-", reason: "fixture" }];
  const found = stylesheetClasses(sheets[0].text).map(({ cls }) => cls);
  check("fixture: selector classes only (lists, :not(), @media), not comments, attribute values, strings or keyframe steps",
    same(found, ["used-a", "unused-b", "toast-wobble", "used-a", "used-a", "unused-c", "only-in-a-comment"]), JSON.stringify(found));
  const dead = deadClasses({ sheets, sources, allow }).map(({ cls, line }) => `${cls}:${line}`);
  check("fixture: a used class passes, an unused one fails (in a list and inside :not()), an allowlisted dynamic prefix passes, a comment is no use",
    same(dead, ["unused-b:2", "unused-c:5", "only-in-a-comment:7"]), JSON.stringify(dead));
  const stale = staleAllow({ sources, allow: [...allow, { prefix: "gone-", reason: "fixture" }, { prefix: "old-alias", alias: true, reason: "fixture" }], read: () => null });
  check("fixture: an allowlisted prefix no source builds is stale (an alias entry is exempt)",
    stale.length === 1 && stale[0].entry.prefix === "gone-", JSON.stringify(stale.map((s) => s.why)));
  const server = staleAllow({ sources, allow: [{ name: "kinda", server: "s.js", reason: "fixture" }], read: () => 'add({ kind: "kindb" })' });
  check("fixture: a server-fed name its server no longer sends is stale", server.length === 1, JSON.stringify(server.map((s) => s.why)));
  const commented = staleAllow({ sources: [{ rel: "c.js", text: "// `gone-${x}` was built here\n" }], allow: [{ prefix: "gone-", reason: "fixture" }], read: () => null });
  check("fixture: a prefix only a comment builds is stale", commented.length === 1, JSON.stringify(commented.map((s) => s.why)));

  // Comments in every form: an HTML comment, a block comment whose lines have
  // no leading `*`, a `//` after code, a JS comment in an inline <script>.
  // A `//` or `/*` inside a string, template, regex or URL opens none.
  const commentSheet = [{
    rel: "c.css",
    text: [".html-comment-only, .block-comment-only, .trailing-comment-only, .script-comment-only {}",
      ".in-string, .in-template, .after-regex, .after-url, .in-template-expr, .after-glob {}",
      ".after-division {}"].join("\n"),
  }];
  const commentSources = [
    { rel: "i.html", text: '<!-- html-comment-only -->\n<a href="https://x.test/y">after-url</a>\n<script>\n  var x = 1; // script-comment-only\n</script>\n' },
    { rel: "a.js", text: "/*\n  block-comment-only was removed\n*/\nconst x = 1; // trailing-comment-only\n" },
    { rel: "b.js", text: 'const s = "a // b in-string";\nconst t = `x /* ${"y"} in-template */`;\nconst r = /\\/\\//g; const u = "after-regex";\n' },
    { rel: "d.js", text: 'const g = "public/**/*.js"; const v = "after-glob"; // */\nconst e = `${a ? "q" : `/* ${b}`} in-template-expr`;\nconst h = total / count; const w = "after-division"; // a / b\n' },
  ];
  const commentDead = deadClasses({ sheets: commentSheet, sources: commentSources, allow: [] }).map(({ cls }) => cls);
  check("fixture: a class only an HTML comment, a block comment without leading `*`s, a trailing `//` or an inline script's comment names is dead",
    same(commentDead, ["html-comment-only", "block-comment-only", "trailing-comment-only", "script-comment-only"]), JSON.stringify(commentDead));

  // Native CSS nesting and escaped names.
  const nested = stylesheetClasses(".sm\\:hidden {} .a { color: red; .nested-dead { color: blue; } &.is-on, & .kid { margin: 0; } @media (x) { .in-media { top: 0; } } --x: { .not-a-rule: 1 }; }\n@scope (.scope-root) to (.scope-limit) { .inner {} }\n.\\31 0col {}")
    .map(({ cls }) => cls);
  check("fixture: nested rules' classes (CSS nesting, @media inside a rule, an @scope prelude) and escaped names whole; a custom property's braces are no rule",
    same(nested, ["sm:hidden", "a", "nested-dead", "is-on", "kid", "in-media", "scope-root", "scope-limit", "inner", "10col"]), JSON.stringify(nested));
  const nestedDead = deadClasses({
    sheets: [{ rel: "n.css", text: ".sm\\:hidden {} .a { .nested-dead { color: blue; } }\n.md\\:gone {}" }],
    sources: [{ rel: "n.js", text: 'el.className = "a sm:hidden";\n' }],
    allow: [],
  }).map(({ cls, line }) => `${cls}:${line}`);
  check("fixture: a dead nested class fails; an escaped name the source emits passes, one it does not fails",
    same(nestedDead, ["nested-dead:1", "md:gone:2"]), JSON.stringify(nestedDead));

  // createChip's id-built classes.
  const factory = { rel: CHIP_FACTORY, text: "// `${id}-commented` is no class\nexport function createChip({ id }) {\n  const root = el(\"div\", `chip ${id}-widget`);\n  const t = el(\"button\", `chip-toggle ${id}-toggle`, { id: `${id}Toggle` });\n  root.classList.toggle(\"open\", true);\n}\n" };
  const chipSources = [
    factory,
    { rel: "plugins/acme-notes/client/index.js", text: 'const ID = "acme-notes";\nexport function activate(host) {\n  host.topbar.addChip({ id: ID, build: ({ createChip }) => createChip({ id: ID, title: "Acme" }).root });\n}\n' },
    { rel: "plugins/acme-pins/client/index.js", text: "build: ({ createChip }) => createChip({ title: 'Pins', id: 'acme-pins' })\n" },
    { rel: "plugins/acme-odd/client/index.js", text: "const chip = createChip({ id: pickId(), title: 'x' });\n" },
  ];
  const chips = chipClasses(chipSources);
  check("fixture: createChip's suffixes come from the factory's own templates (not its comments or element ids)",
    same(chips.suffixes, ["widget", "toggle"]), JSON.stringify(chips.suffixes));
  check("fixture: each createChip({id}) call adds <id>-<suffix> (a const id, a literal id; the definition is no call); an id it cannot resolve is reported",
    same([...chips.classes].sort(), ["acme-notes-toggle", "acme-notes-widget", "acme-pins-toggle", "acme-pins-widget"])
      && same(chips.unresolved, [{ rel: "plugins/acme-odd/client/index.js", id: "pickId" }]),
    JSON.stringify({ classes: [...chips.classes], unresolved: chips.unresolved }));
  const chipDead = deadClasses({
    sheets: [{ rel: "plugins/acme-notes/styles.css", text: ".acme-notes-widget { b: c; }\n.acme-notes-toggle:hover, .acme-notes-widget.open .acme-notes-toggle { b: c; }\n.acme-notes-dropdown {}\n" }],
    sources: chipSources,
    allow: [],
  }).map(({ cls, line }) => `${cls}:${line}`);
  check("fixture: a plugin chip's createChip classes pass (plugin:new's styles.css); one the factory does not build fails",
    same(chipDead, ["acme-notes-dropdown:3"]), JSON.stringify(chipDead));
}

export function runProbe(root) {
  selfTests();
  const { sheets, sources } = collect(root);
  check("the tree: the shell's parts and the plugin sheets are read", sheets.some((s) => s.rel.startsWith("public/css/")) && sheets.some((s) => s.rel.startsWith("plugins/")),
    sheets.map((s) => s.rel).join(", "));
  const chips = chipClasses(sources);
  check(`the tree: ${CHIP_FACTORY} builds its id classes (\`\${id}-widget\`, -toggle, -dropdown)`,
    ["widget", "toggle", "dropdown"].every((s) => chips.suffixes.includes(s)), JSON.stringify(chips.suffixes));
  check("the tree: every createChip({id}) call's id is a string literal or a const the same file sets to one",
    chips.unresolved.length === 0, chips.unresolved.map(({ rel, id }) => `${rel}: id ${id}`).join(", "));
  const dead = deadClasses({ sheets, sources });
  check("every class a stylesheet selects is emitted by the FE source or allowlisted (ALLOW)", dead.length === 0,
    dead.map(({ cls, rel, line }) => `.${cls} (${rel}:${line})`).join(", "));
  const read = (rel) => {
    const abs = path.join(root, rel);
    return fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
  };
  const stale = staleAllow({ sources, read });
  check("every ALLOW entry still holds (its prefix built, its server name sent, its vendor name shipped)", stale.length === 0,
    stale.map(({ entry, why }) => `${entry.prefix || entry.name}: ${why}`).join("; "));
  const unused = ALLOW.filter((entry) => !sheets.some(({ text }) => stylesheetClasses(text).some(({ cls }) => allowedBy(cls, [entry]))));
  check("every ALLOW entry covers a class some stylesheet selects", unused.length === 0, unused.map((e) => e.prefix || e.name).join(", "));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runProbe(process.cwd());
  finish("probe-css-dead-selectors");
}
