// keymap-plugin-keys.mjs — the plugins' bare keys read from their clients'
// source (phase 4 increment 4.33), for what runs without a browser: the key
// table's collision check (probe-fe-layering rule (t)) and the generated
// reference (gen-keybindings.mjs). Each `keys.bind({ key: "<k>", help:
// "<text>", … })` in plugins/<id>/client/**/*.js (on any name: `host.keys`,
// `api.keys`, a destructured `keys`) with a literal top-level key is one
// entry. Fail closed: any other reference to a keys.bind (a computed key, a
// spread or shorthand spec, a spec that is not an object literal, an alias,
// `.call`, a `bind` destructured off `keys`) is listed in `unread`, never
// skipped. pluginKeyTable() registers the entries into a fresh
// core/keymap.js table the way core/plugin-host.js keys.bind does at run time.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { createKeymap, pluginBinding } from "../public/js/core/keymap.js";

const toPosix = (p) => p.split(sep).join("/");

function walk(dir, out = []) {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".js")) out.push(p);
  }
  return out;
}

// The index just past the string literal that opens at `at` (", ' or `; a
// template's ${…} is skipped whole), or source.length if it never closes.
function stringEnd(source, at) {
  const quote = source[at];
  for (let i = at + 1; i < source.length; i += 1) {
    if (source[i] === "\\") i += 1;
    else if (source[i] === quote) return i + 1;
  }
  return source.length;
}

// The source with its comments blanked (newlines kept), strings untouched,
// so a keys.bind in a comment is not a bind.
export function blankComments(source) {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = stringEnd(source, i);
      out += source.slice(i, end);
      i = end;
    } else if (ch === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      out += " ".repeat(stop - i);
      i = stop;
    } else if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

// The object literal opening at `at` ("{"): its depth-1 text (nested
// brackets' contents left out, string literals kept whole), or null when it
// never closes.
function topLevelOf(source, at) {
  let depth = 0;
  let text = "";
  for (let i = at; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = stringEnd(source, i);
      if (depth === 1) text += source.slice(i, end);
      i = end - 1;
      continue;
    }
    if ("{[(".includes(ch)) {
      depth += 1;
      if (depth === 2) text += ch;
      continue;
    }
    if ("}])".includes(ch)) {
      depth -= 1;
      if (depth === 0) return text;
      if (depth === 1) text += ch;
      continue;
    }
    if (depth === 1) text += ch;
  }
  return null;
}

const literalProp = (text, name) => text.match(new RegExp(`(?:^|[\\s,])["']?${name}["']?\\s*:\\s*(?:"([^"\\\\\\n]*)"|'([^'\\\\\\n]*)')\\s*(?:,|$)`));
const valueOf = (match) => match?.[1] ?? match?.[2];

// One keys.bind reference at `end` (just past `bind`): {key, help}, or null
// when its spec cannot be read.
function readBind(source, end) {
  const call = source.slice(end).match(/^\s*(?:\?\.\s*)?\(\s*/);
  if (!call) return null;
  const open = end + call[0].length;
  if (source[open] !== "{") return null;
  const text = topLevelOf(source, open);
  if (text === null || /\.\.\./.test(text)) return null;
  const key = valueOf(literalProp(text, "key"));
  if (!key) return null;
  return { key, help: valueOf(literalProp(text, "help")) ?? "" };
}

const BIND = /\bkeys\s*(?:\?\.|\.)\s*bind\b/g;
const BIND_TAKEN = /\{[^{}]*\bbind\b[^{}]*\}\s*=\s*[\w$.?]*\bkeys\b/g;

// {keys: [{owner, key, help, file}], unread: [{owner, file, line}]}, plugin
// dirs in name order, each file's binds in source order.
export function readPluginKeys(root = ".") {
  const dir = join(root, "plugins");
  const keys = [];
  const unread = [];
  if (!existsSync(dir)) return { keys, unread };
  for (const owner of readdirSync(dir).sort()) {
    const client = join(dir, owner, "client");
    if (owner.startsWith(".") || !existsSync(client) || !statSync(client).isDirectory()) continue;
    for (const path of walk(client)) {
      const source = blankComments(readFileSync(path, "utf8"));
      const file = toPosix(relative(root, path));
      const lineAt = (index) => source.slice(0, index).split("\n").length;
      for (const m of source.matchAll(BIND)) {
        const bind = readBind(source, m.index + m[0].length);
        if (bind) keys.push({ owner, ...bind, file });
        else unread.push({ owner, file, line: lineAt(m.index) });
      }
      for (const m of source.matchAll(BIND_TAKEN)) unread.push({ owner, file, line: lineAt(m.index) });
    }
  }
  return { keys, unread };
}

// The core table plus every readable plugin key, registered in order: {table,
// refused: [{owner, key, why}], unread} (refused: a key the table refused, as
// keys.bind would log it; unread: readPluginKeys').
export function pluginKeyTable(root = ".", { core } = {}) {
  const table = createKeymap(core ? { core } : {});
  const refused = [];
  const { keys, unread } = readPluginKeys(root);
  let seq = 0;
  for (const { owner, key, help } of keys) {
    const result = table.register(pluginBinding({ key, help, owner, run: () => {}, seq: (seq += 1) }), owner);
    if (!result.ok) refused.push({ owner, key, why: result.why });
  }
  return { table, refused, unread };
}
