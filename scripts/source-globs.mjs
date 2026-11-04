// scripts/source-globs.mjs — the one list of where source lives (phase 4
// increment 4.1). The lint scripts, eslint.config.js and every scanner that
// walks source (probe-env-example, probe-agent-docs, deexport-internal,
// probe-lazy-seed's A14, and the env-name, renameSync and raw-canonical checks in
// probe-config-schema, probe-atomic-json and probe-config-env) read these globs,
// so a module that moves into a new directory stays linted and scanned instead of
// silently dropping out. test/unit/gate-coverage.test.mjs pins that every source
// file matches one list and that no scan walks the checkout root instead.
// Git pathspec glob syntax: `*` stays inside one path segment and `**/` spans
// any number of directories (none included). Import-free beyond node builtins,
// and nothing runs at import: eslint.config.js loads this file.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Node ESM the server runs (plus the Slack relay Worker, linted on its own globals).
export const SERVER_GLOBS = Object.freeze([
  "*.js",
  "config/**/*.js",
  "src/**/*.js",
  "plugins/index.js",
  "plugins/*/manifest.js",
  "plugins/*/server/**/*.js",
  "cloudflare/slack-relay/src/**/*.js",
]);
// CommonJS the agents' hooks run (production code, not fixtures).
export const CJS_GLOBS = Object.freeze(["scripts/shims/*.cjs"]);
// Browser modules, and the isomorphic models server.js imports too.
export const FE_GLOBS = Object.freeze(["public/**/*.js", "shared/**/*.js", "plugins/*/client/**/*.js"]);
// Probes, tooling and unit tests.
export const SCRIPT_GLOBS = Object.freeze(["scripts/**/*.mjs", "test/**/*.mjs", "plugins/*/probes/**/*.mjs"]);
// Source files no list covers on purpose.
export const EXEMPT = Object.freeze(["eslint.config.js"]);

// Where a module a probe reaches by path lives (phase 4 increment 4.15): name ->
// repo-relative posix path. scripts/move-modules.mjs rewrites these values when
// it moves a file, so a probe that asks modulePath("config") follows the move;
// 4.16 adds rows as files move.
export const MODULE_PATHS = Object.freeze({ config: "config.js" });

// The absolute path of MODULE_PATHS[name]; an unknown name throws.
export function modulePath(name) {
  if (!Object.hasOwn(MODULE_PATHS, name)) throw new Error(`modulePath: no module named ${JSON.stringify(name)} in scripts/source-globs.mjs MODULE_PATHS`);
  return path.join(ROOT, MODULE_PATHS[name]);
}

// The repo files (tracked, plus untracked ones git does not ignore) matching
// any of `globs`, repo-relative and sorted. A tracked file deleted from the
// working tree is left out.
export function listFiles(globs, { cwd = ROOT } = {}) {
  if (!globs.length) return [];
  const out = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...globs.map((glob) => `:(glob)${glob}`)],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [...new Set(out.split("\0").filter(Boolean))]
    .filter((file) => fs.existsSync(path.join(cwd, file)))
    .sort();
}
