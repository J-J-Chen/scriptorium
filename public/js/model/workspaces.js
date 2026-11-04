// @ts-check
// model/workspaces.js — pure workspace queries: build the workspace list from
// the server projection, ordering, lookup, active/visible/sidebar selection,
// owner-key resolution. Reads state; no DOM, no orchestration.

import { workspaceSlice } from "../core/state.js";

export function workspaceTitle(workspace) {
  if (!workspace) return "[NEW]";
  return workspace.title || "[NEW]";
}

export function canRenameWorkspace(workspace) {
  // Server-authoritative workspaces are all renamable (rename = an `update`
  // command).
  return Boolean(workspace?.isServer);
}

// The switcher key that OWNS this terminal — the `workspace.key` its tab/row
// carries (dataset.terminalGroupKey). Terminal-activity aggregates must be keyed
// by THIS so the tab's lookup (terminalsSlice.terminalActivities[workspace.key]) hits and
// it breathes on finish/waiting. The owner is the workspace whose items
// explicitly reference the terminal (key = opaque ws id).
export function workspaceKeyForTerminal(terminal) {
  return terminal ? workspaceKeyForTerminalId(terminal.id) : null;
}

// The same owner lookup for a bare terminal id (a hot row or an agent card
// names the terminal by id; the terminal inventory may not have loaded it).
export function workspaceKeyForTerminalId(terminalId) {
  if (!terminalId) return null;
  const owner = workspaceSlice.get().workspaces.find((workspace) =>
    (workspace.items || []).some(
      (item) => item.type === "terminal" && item.ref?.terminalId === terminalId,
    ),
  );
  return owner ? owner.key : null;
}

// Map server-authoritative workspace entities into the shape the tab strip /
// sidebar already consume — a data-source swap. `key` is the opaque server id.
export function buildServerWorkspaces(serverList) {
  return (serverList || []).map((ws) => ({
    key: ws.id,
    title: ws.name || "[NEW]",
    icon: ws.icon || "",
    color: ws.color || "",
    // group + sort the switcher by recency (updatedAt), falling back to create.
    createdAt: ws.updatedAt || ws.createdAt || "",
    isServer: true,
    items: ws.items || [],
    dir: ws.dir || "",
    tickets: Array.isArray(ws.tickets) ? ws.tickets : [],
    autoOpenReports: Boolean(ws.autoOpenReports),
    baseTerminalDir: ws.baseTerminalDir || "",
  }));
}

export function findWorkspace(key = workspaceSlice.get().activeWorkspaceKey) {
  return workspaceSlice.get().workspaces.find((workspace) => workspace.key === key) || null;
}

export function activeWorkspace() {
  return findWorkspace();
}

export function visibleWorkspaces() {
  const hidden = new Set(workspaceSlice.get().hiddenWorkspaceKeys);
  return workspaceSlice.get().workspaces.filter((workspace) => !hidden.has(workspace.key));
}

function workspaceTimelineMs(workspace) {
  return Date.parse(workspace?.createdAt || "") || 0;
}

export function sidebarWorkspaces() {
  return [...workspaceSlice.get().workspaces].sort(
    (left, right) =>
      workspaceTimelineMs(right) - workspaceTimelineMs(left) ||
      workspaceTitle(left).localeCompare(workspaceTitle(right), undefined, { numeric: true }) ||
      left.key.localeCompare(right.key, undefined, { numeric: true }),
  );
}

export function unhideWorkspace(key) {
  if (!key || !workspaceSlice.get().hiddenWorkspaceKeys.includes(key)) return;
  workspaceSlice.set({ hiddenWorkspaceKeys: workspaceSlice.get().hiddenWorkspaceKeys.filter((item) => item !== key) });
}
