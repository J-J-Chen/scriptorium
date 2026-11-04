// Path resolution the config loader's consumers share (phase 2 increment 2.3a).
// The checkout root (phase 4 increment 4.1) and phase 1 increment 1.4's
// state-dir default, which config.js imports and re-exports (2.3b). The root
// walk-up is this module's only load-time read; resolveDefaultStateDir is pure
// (`readdir` and `isFile` are injected).
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// The checkout root: the nearest directory, from `startDir` up, that holds both
// package.json and server.js. Every path config.js derives (ROOT_DIR is its
// alias) hangs off it, so moving a module never re-roots the state dir, the
// env files or the ptyhost argv. A tree with no such directory throws, which
// the restart preflight's import check reports before any restart.
export function findRepoRoot(startDir, { exists = fsSync.existsSync } = {}) {
  for (let dir = path.resolve(startDir); ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, "package.json")) && exists(path.join(dir, "server.js"))) return dir;
    if (path.dirname(dir) === dir) break;
  }
  throw new Error(`cannot locate the checkout root from ${path.resolve(startDir)}`);
}

export const REPO_ROOT = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

// Where a boot that names no SCRIPTORIUM_STATE_DIR keeps its state. A checkout
// whose `.logs` already holds state keeps it there (`legacy-state`: a store or
// its quarantined copy, ptyhost sockets, transcripts or an instance lock), and
// so does a linked worktree (`worktree`: its `.git` is a file, and its bare boot
// keeps today's per-checkout dir). A new install keeps it outside the checkout
// (`default`), so re-cloning, `git clean -fdx` or moving the folder neither
// destroys nor orphans it (credentials included: every Connect form writes
// its secrets.json):
// macOS `~/Library/Application Support/scriptorium`, elsewhere
// `${XDG_STATE_HOME:-~/.local/state}/scriptorium`
// (a relative XDG_STATE_HOME is ignored, as the XDG spec says). Every fresh clone
// shares that per-user dir, so instance-lock.js lets one server hold it. Pure
// (`readdir` and `isFile` are the only reads): probe-state-dir pins the matrix.
// No mkdir here: the lock creates the dir.
const LEGACY_STATE_MARKERS = Object.freeze([/^workspaces\.json/, /^terminals\.json/, /^ptyhost$/, /^transcripts$/, /^server\.lock$/]);
export function resolveDefaultStateDir({ rootDir, platform, home, env = {}, readdir, isFile }) {
  const legacy = path.resolve(rootDir, ".logs");
  let names = [];
  try {
    names = readdir(legacy);
  } catch {
    names = [];
  }
  if (names.some((name) => LEGACY_STATE_MARKERS.some((marker) => marker.test(name)))) {
    return { dir: legacy, reason: "legacy-state" };
  }
  if (isFile(path.join(rootDir, ".git"))) return { dir: legacy, reason: "worktree" };
  if (platform === "darwin") {
    return { dir: path.resolve(home, "Library", "Application Support", "scriptorium"), reason: "default" };
  }
  const xdg = typeof env.XDG_STATE_HOME === "string" && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : null;
  return { dir: path.resolve(xdg || path.join(home, ".local", "state"), "scriptorium"), reason: "default" };
}
