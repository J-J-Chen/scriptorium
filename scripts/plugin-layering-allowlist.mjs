// scripts/plugin-layering-allowlist.mjs — the core -> plugin import allowlist
// (phase 3 increment 3.3's rule (e); shared since phase 4 increment 4.3). Both
// probe-plugin-layering (rule (e)) and probe-server-layering (S4, and S5: every
// path named here still exists) import it, so neither runs the other and a move
// that forgets to update a path fails one of them. Import-free beyond node
// builtins, and nothing runs at import.
import path from "node:path";
import { pathToFileURL } from "node:url";

// A core import of a plugin module allowed for one merge (3.19's slack move had
// the one entry): {from: "<core file>", to: "<glob under plugins/>", since:
// "YYYY-MM-DD", until: "<increment>", why}. A stale entry fails; 3.20a emptied
// it, and since 3.25 probe-plugin-layering asserts it is empty.
export const TRANSITIONAL_CORE_IMPORTS = Object.freeze([]);
// The core files that import plugins/index.js (the composition root hands
// PLUGINS to plugin-host.js's createPluginHost).
export const INDEX_IMPORTERS = Object.freeze(["server.js", "plugin-host.js"]);

const nameOf = (node) => (node?.type === "Identifier" ? node.name : typeof node?.value === "string" ? node.value : null);
const literalOf = (node) => {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
};

// A git pathspec glob as a RegExp: `*` stays inside one path segment and `**/`
// spans any number of directories (none included).
export function globRe(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:[^/]+/)*";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function transitionalMatch(entry, from, target) {
  return entry.from === from && typeof entry.to === "string" && globRe(entry.to).test(target);
}

// A manifest's `entries` from its literal `export default {…}`: [] without
// the field, null when the export or the field is not a literal.
export function literalEntries(ast) {
  const decl = ast.body.find((stmt) => stmt.type === "ExportDefaultDeclaration")?.declaration;
  if (decl?.type !== "ObjectExpression") return null;
  const prop = decl.properties.find((p) => p.type === "Property" && !p.computed && nameOf(p.key) === "entries");
  if (!prop) return decl.properties.some((p) => p.type === "SpreadElement") ? null : [];
  if (prop.value.type !== "ArrayExpression") return null;
  const out = prop.value.elements.map(literalOf);
  return out.every((entry) => typeof entry === "string") ? out : null;
}

// Root file -> the plugin whose manifest lists it in `entries`, over
// `manifests` (repo-relative plugins/<id>/manifest.js paths) and `astOf(rel)`
// (the parsed module, or null). Only a manifest whose entries are not a
// literal is imported for them, from `root`; with no root (an in-memory
// tree) such a manifest is a problem instead.
export async function manifestEntries(root, manifests, astOf) {
  const entries = new Map();
  const problems = [];
  for (const rel of manifests) {
    const ast = astOf(rel);
    let list = ast ? literalEntries(ast) : null;
    if (list === null && !root) {
      problems.push(`${rel}: list entries literally (an in-memory tree imports no manifest)`);
      list = [];
    } else if (list === null) {
      try {
        const manifest = (await import(pathToFileURL(path.join(root, rel)).href)).default;
        list = Array.isArray(manifest?.entries) ? manifest.entries : [];
      } catch (error) {
        problems.push(`${rel}: failed to import (${String(error?.message || error).split("\n")[0]})`);
        list = [];
      }
    }
    const id = /^plugins\/([^/]+)\/manifest\.js$/.exec(rel)?.[1] ?? null;
    for (const entry of list) entries.set(entry, id);
  }
  return { entries, problems };
}
