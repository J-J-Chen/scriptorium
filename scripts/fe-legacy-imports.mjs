// scripts/fe-legacy-imports.mjs: the shell modules a plugin's client may still
// import (phase 4 increment 4.28b). probe-fe-layering rule (j) (and
// probe-plugin-layering's client rule) allow a client only its own client/**,
// /js/core/**, /js/widgets/{frame,chip}.js and shared/**. Beyond that, a file
// under plugins/<id>/client/ may import, by absolute URL, the /js/… modules
// scripts/fixtures/fe-legacy-imports.json lists for <id>: the coupling the
// Linear, Reviews, Slack and Google trees kept when they moved out of public/js
// into client/legacy/, and what the manifests' client.legacyModules allowed
// before 4.28b deleted the field. A budget that only shrinks (rule (j) checks
// the list against the merge-base and refuses an entry nothing imports).
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const LEGACY_IMPORTS_FILE = "scripts/fixtures/fe-legacy-imports.json";
// The shell's top is never a plugin's import (rule (j)'s NEVER_LEGACY).
const NEVER = new Set(["/js/keyboard.js", "/app.js", "/js/plugin-loader.js"]);

// {id: ["/js/….js", …]} from the fixture under `root`; {} when it is absent.
export function readLegacyImports(root = ".") {
  try {
    return parseLegacyImports(readFileSync(join(root, LEGACY_IMPORTS_FILE), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
}

export function parseLegacyImports(text) {
  const plugins = JSON.parse(text)?.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) throw new Error(`${LEGACY_IMPORTS_FILE}: no "plugins" object`);
  for (const [id, list] of Object.entries(plugins)) {
    if (!Array.isArray(list) || !list.every((spec) => typeof spec === "string" && /^\/js\/.+\.js$/.test(spec))) {
      throw new Error(`${LEGACY_IMPORTS_FILE}: plugins.${id} must be a list of "/js/….js" URLs`);
    }
  }
  return plugins;
}

// `file` (repo-relative, posix) importing `spec`: allowed by the budget?
export function legacyImportAllowed(imports, file, spec) {
  const match = /^plugins\/([^/]+)\/client\//.exec(file);
  if (!match || !spec.startsWith("/") || NEVER.has(spec)) return false;
  return (imports[match[1]] ?? []).includes(spec);
}
