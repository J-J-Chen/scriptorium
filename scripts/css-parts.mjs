// css-parts.mjs — the shell's stylesheet parts (phase 4 increment 4.32). Pure:
// reads files, never writes. public/styles.css was split into contiguous parts
// under public/css/, which index.html links in cascade order right after
// xterm.css; a plugin's own rules are its plugins/<id>/styles.css (the FE
// plugin loader links it after these, only while the plugin is on).
//
// coreStylesheets(root) lists the parts in index.html's link order (the
// cascade order), readCoreCss(root) is their concatenation (what styles.css
// was), and partProblems(root) is the structural check test/unit/css-parts
// runs: every public/css/*.css linked exactly once and nothing else under
// /css/, no /styles.css link, and each part self-contained, since the browser
// parses each file on its own (a block or comment opened in one part and
// closed in the next would break both), with no @import or @charset (they
// only work at a sheet's top, which a part's no longer is).
import fs from "node:fs";
import path from "node:path";

export const CORE_CSS_DIR = "public/css";

const LINK = /<link\s+rel="stylesheet"\s+href="([^"]+)"\s*\/?>/g;

// Every stylesheet href index.html links, in document order.
export function linkedStylesheets(root) {
  const html = fs.readFileSync(path.join(root, "public/index.html"), "utf8");
  return [...html.matchAll(LINK)].map((m) => m[1]);
}

// The parts, as repo-relative paths, in index.html's link order.
export function coreStylesheets(root) {
  return linkedStylesheets(root)
    .filter((href) => href.startsWith("/css/"))
    .map((href) => `public${href}`);
}

export function readCoreCss(root) {
  return coreStylesheets(root).map((rel) => fs.readFileSync(path.join(root, rel), "utf8")).join("");
}

// Brace and comment balance of one stylesheet's text, strings skipped:
// {depth, low, openComment}. A self-contained sheet ends at depth 0, never
// dips below it and closes every comment it opens.
export function balance(text) {
  let depth = 0;
  let low = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return { depth, low, openComment: true };
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      i = j + 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") low = Math.min(low, --depth);
    i += 1;
  }
  return { depth, low, openComment: false };
}

export function partProblems(root) {
  const problems = [];
  const hrefs = linkedStylesheets(root);
  if (hrefs.includes("/styles.css")) problems.push("index.html still links /styles.css");
  const linked = coreStylesheets(root);
  const seen = new Set();
  for (const rel of linked) {
    if (seen.has(rel)) problems.push(`${rel} is linked twice`);
    seen.add(rel);
    if (!/^public\/css\/[a-z][a-z0-9-]*\.css$/.test(rel)) problems.push(`${rel}: a part is public/css/<name>.css`);
  }
  const dir = path.join(root, CORE_CSS_DIR);
  const onDisk = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".css")).map((name) => `${CORE_CSS_DIR}/${name}`) : [];
  for (const rel of onDisk) if (!seen.has(rel)) problems.push(`${rel} is not linked from index.html`);
  for (const rel of linked) {
    if (!onDisk.includes(rel)) {
      problems.push(`index.html links ${rel}, which does not exist`);
      continue;
    }
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const { depth, low, openComment } = balance(text);
    if (openComment) problems.push(`${rel}: a comment it opens is never closed`);
    else if (depth !== 0 || low < 0) problems.push(`${rel}: unbalanced braces (ends at depth ${depth}, dips to ${low})`);
    if (/^\s*@(?:import|charset)\b/m.test(text)) problems.push(`${rel}: @import/@charset only work at a stylesheet's top`);
    if (!text.trim()) problems.push(`${rel} is empty`);
  }
  if (linked[0] !== `${CORE_CSS_DIR}/tokens.css`) problems.push("tokens.css (the :root tokens) is not the first part");
  return problems;
}
