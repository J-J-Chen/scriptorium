// scripts/release-paths.mjs — what a published tree never holds (phase 3
// increment 3.18's list, moved here by phase 5 increment 5.11 so the release
// itself and its probes share one copy). probe-release-tree proves a tree
// without these; scripts/release-publish.mjs strips them from every stage.
// Node built-ins only, and nothing runs at import.

// Left out of every published tree, whatever .gitattributes says (Q-CSWAP),
// and each one export-ignored there. The two scripts/ helpers are symlinks into
// the plugin, kept for a server from before 3.18 that spawns them by those
// paths until it restarts.
export const PRIVATE_PATHS = Object.freeze([
  "plugins/cswap-accounts", "claude-session-runner.js", "claude-session-hook.js",
  "scripts/claude-account-credentials.py", "scripts/claude-login-profile.py",
]);

// The owner's agent-guide overlays (CLAUDE.local.md and the AGENTS.override.md
// generated from it), export-ignored. Unlike PRIVATE_PATHS they are never
// stripped quietly: a stage that still holds one (at any depth) means the
// export-ignore lines are gone, and the release refuses.
export const OWNER_OVERLAYS = Object.freeze(["CLAUDE.local.md", "AGENTS.override.md"]);
