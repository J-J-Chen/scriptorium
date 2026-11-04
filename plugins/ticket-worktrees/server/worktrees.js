// plugins/ticket-worktrees/server/worktrees.js — resolve a Linear ticket
// identifier to its git worktree dir in one repo (the root worktrees.js until
// phase 3 increment 3.12; server/index.js tries each candidate repo in turn).
//
// There is NO single worktree naming convention (repo-ops-465, OPS-462_<slug>,
// APP-1073_<slug>, wt-ops516-v26, nested .claude/worktrees/…), and one ticket can
// have several worktrees. The reliable signal is matching the ticket id against
// `git worktree list` BRANCH + path basename, bounded so OPS-46 never matches
// OPS-462. Most-recently-modified wins when several match. Used by the per-ticket
// terminal buttons (the "ticket" target resolver). Pure matcher is unit-tested.

import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import path from "node:path";

// Pure: the subset of `trees` ([{path, branch}]) whose branch or path basename
// references `identifier` as a whole token (so OPS-46 != OPS-462, APP-17 != APP-170).
export function matchWorktreesForTicket(identifier, trees) {
  const id = String(identifier || "").trim().toLowerCase();
  if (!id) return [];
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[^a-z0-9])${esc}(?:[^a-z0-9]|$)`, "i");
  return (trees || []).filter((t) =>
    re.test(`${t?.branch || ""} ${path.basename(t?.path || "")}`),
  );
}

// Parse `git worktree list --porcelain` into [{path, branch}]. Fail-open to [].
export function listWorktrees(repoRoot, { exec = execFileSync } = {}) {
  if (!repoRoot) return [];
  try {
    const out = exec("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      // Suppress git's stderr ("fatal: not a git repository") when repoRoot isn't
      // a repo — we fail open to [] either way.
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trees = [];
    for (const block of String(out).split("\n\n")) {
      const wt = block.match(/^worktree (.+)$/m)?.[1];
      if (!wt) continue;
      const branch = (block.match(/^branch (.+)$/m)?.[1] || "").replace(/^refs\/heads\//, "");
      trees.push({ path: wt, branch });
    }
    return trees;
  } catch {
    return [];
  }
}

// Best existing worktree dir for a ticket, or "" if none. Most-recently-modified
// wins when a ticket has several worktrees.
export function ticketWorktreeDir(identifier, repoRoot, { exec, fs = fsSync } = {}) {
  const matches = matchWorktreesForTicket(identifier, listWorktrees(repoRoot, { exec })).filter(
    (t) => {
      try {
        return fs.statSync(t.path).isDirectory();
      } catch {
        return false;
      }
    },
  );
  if (!matches.length) return "";
  const mtime = (p) => {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {
      return 0;
    }
  };
  matches.sort((a, b) => mtime(b.path) - mtime(a.path));
  return matches[0].path;
}
