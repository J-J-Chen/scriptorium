// @ts-check
// plugins/ticket-worktrees/manifest.js — a ticket's terminal button opens its
// git worktree (phase 3 increment 3.12, D2; docs/agents/workspaces.md, the
// owner enable map in docs/agents/plugins.md). Light: imports nothing.
//
// Off by default; off, a ticket terminal starts in the workspace's base dir and
// the FE shows no ticket buttons (/api/config.terminalTargets lacks "ticket").
// The owner's plist keeps it on through REPORT_VIEWER_TICKET_WORKTREES=1 (the
// phase 0 increment 0.8 opt-in); settings.json's
// integrations.ticketWorktrees.enabled also asks for it. No guard: 0.8 set no
// isolated requirement, and a repo with no worktree for the ticket just falls
// through (server/index.js).
export default {
  id: "ticket-worktrees",
  title: "Ticket worktrees",
  // git only.
  platforms: ["darwin", "linux"],
  order: 115,
  defaultEnabled: false,
  settingsKey: "integrations.ticketWorktrees.enabled",
  enableAliases: [{ env: "REPORT_VIEWER_TICKET_WORKTREES", when: "1" }],
  // Reported only: without git no worktree is ever listed (the base dir).
  optional: { tools: ["git"] },
  // The type the FE's ticket buttons have always sent (not this plugin's id).
  terminalTargets: ["ticket"],
  routePrefixes: ["/api/ticket-worktrees"],
  client: { entry: "client/index.js" },
  probes: { unit: ["ticket-worktrees"] },
  // plugins-off's on-leg: the owner's =1.
  probe: { env: { REPORT_VIEWER_TICKET_WORKTREES: "1" } },
};
