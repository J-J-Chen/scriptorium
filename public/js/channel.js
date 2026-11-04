// channel.js — the server-authoritative workspaces projection: one WS per tab
// (hello/cursor -> snapshot -> seq deltas), the serverWorkspaces map + order,
// and idempotent ws* HTTP commands. The FE-side of the workspaces re-rooting;
// renders via the onWorkspaceProjectionChanged hook. (window.__workspaces in
// boot reads serverWorkspaceList/order + the ws* commands from here.)

import { reportFeErrorOnce } from "./core/errors.js";
import { noteServerBootId, noteServerRestart, RESTART_PRIORITY } from "./core/server-restart.js";
import { createReconnectingSocket } from "./core/ws-reconnect.js";

// --- Unified workspace channel (design docs/designs/WORKSPACES-DESIGN.md §6/§8) ---
// One WS per tab to the server-authoritative workspace store: hello -> snapshot
// -> seq-ordered deltas. The FE is a PROJECTION — `serverWorkspaces` is the
// rendered truth, hydrated from the server (NOT localStorage; the active-
// workspace pointer stays device-local). Commands are idempotent POSTs; the
// server broadcast is the source of truth. Always on: the store + endpoints are
// unconditional (docs/agents/workspaces.md).
const serverWorkspaces = new Map();

// id -> workspace entity (composition truth)
export let serverWorkspaceOrder = [];

const WORKSPACE_RESTART_KEY = "workspaces";

export let workspaceProjectionReady = false;

function workspaceSocketUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/api/workspaces/socket`;
}

// One projection socket per tab (core/ws-reconnect.js): backoff 500ms x
// attempts, capped at 8s, reset on open; an announced restart reconnects once
// the server is back (core/server-restart.js).
const workspaceChannel = createReconnectingSocket({
  url: workspaceSocketUrl,
  backoff: (attempts) => Math.min(8000, 500 * attempts),
  restart: { key: WORKSPACE_RESTART_KEY, priority: RESTART_PRIORITY.workspaces },
  onOpen: () => sendWorkspace({ type: "hello" }),
  onMessage: (msg) => handleWorkspaceMessage(msg),
});

function sendWorkspace(msg) {
  workspaceChannel.send(msg);
}

export function connectWorkspaceSocket() {
  return workspaceChannel.connect();
}

function handleWorkspaceMessage(msg) {
  // A malformed payload must never tear out of the socket loop (mirrors the
  // notifier's fail-loud guard).
  try {
    handleWorkspaceMessageInner(msg);
  } catch (error) {
    reportFeErrorOnce(`workspaces: ${error?.message || error}`);
  }
}

function handleWorkspaceMessageInner(msg) {
  switch (msg.type) {
    case "ready":
      noteServerBootId(msg.bootId);
      break;
    case "snapshot":
      // Full truth for this tab: reset then apply (boot is silent server-side).
      serverWorkspaces.clear();
      for (const w of msg.workspaces || []) serverWorkspaces.set(w.id, w);
      serverWorkspaceOrder = msg.order || [...serverWorkspaces.keys()];
      workspaceProjectionReady = true;
      onWorkspaceProjectionChanged();
      break;
    case "delta":
      if (msg.removed) serverWorkspaces.delete(msg.id);
      else if (msg.workspace) serverWorkspaces.set(msg.workspace.id, msg.workspace);
      if (Array.isArray(msg.order)) serverWorkspaceOrder = msg.order;
      onWorkspaceProjectionChanged();
      break;
    case "reorder":
      if (Array.isArray(msg.order)) serverWorkspaceOrder = msg.order;
      onWorkspaceProjectionChanged();
      break;
    case "heartbeat":
    case "pong":
      break;
    case "stale-close":
      // Server dropped us as stale (it can only forget us, not close our socket);
      // close locally to drive the reconnect path and re-hello.
      try {
        workspaceChannel.socket?.close();
      } catch {
        /* ignore */
      }
      break;
    case "shutdown":
      noteServerRestart(msg.bootId);
      break;
    default:
      break;
  }
}

// Optimistically fold a just-created/updated entity into the projection so the
// FE can render + open it immediately, without waiting for its broadcast delta
// to be processed (POST ack and WS delta race). The delta/snapshot reconciles
// it idempotently (same id overwrites). Mirrors the notifier's optimistic path.
export function applyOptimisticWorkspace(ws) {
  if (!ws || !ws.id) return;
  serverWorkspaces.set(ws.id, ws);
  if (!serverWorkspaceOrder.includes(ws.id)) {
    serverWorkspaceOrder = [...serverWorkspaceOrder, ws.id];
  }
}

// Ordered projection — the switcher render source once the FE cuts over.
export function serverWorkspaceList() {
  const seen = new Set(serverWorkspaceOrder);
  const tail = [...serverWorkspaces.keys()].filter((id) => !seen.has(id));
  return [...serverWorkspaceOrder, ...tail].map((id) => serverWorkspaces.get(id)).filter(Boolean);
}

// Idempotent commands. The server broadcast is the source of truth; these
// resolve to the server's JSON (incl. the new entity/seq) so callers can react.
async function workspaceCommand(route, body) {
  const res = await fetch(`/api/workspaces/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `workspace ${route} ${res.status}`);
  }
  return res.json();
}

// The workspace-mutation command API. Exported as the module's public surface
// even where not yet consumed: the switcher/pane-host (WORKSPACES tasks 6/7)
// wires update/remove-item/reorder/duplicate. Listed in deexport-internal.mjs's
// KEEP set so the export-tightening tool won't strip them before that lands.
export const wsCreate = (input) => workspaceCommand("create", input);

export const wsUpdate = (id, patch) => workspaceCommand("update", { id, ...patch });

export const wsAddItem = (id, item) => workspaceCommand("add-item", { id, ...item });

export const wsRemoveItem = (id, itemId) => workspaceCommand("remove-item", { id, itemId });

export const wsRenameItem = (id, itemId, title) =>
  workspaceCommand("rename-item", { id, itemId, title });

export const wsReorderItems = (id, itemIds) => workspaceCommand("reorder-items", { id, itemIds });

export const wsReorderWorkspaces = (order) => workspaceCommand("reorder", { order });

export const wsDuplicate = (id) => workspaceCommand("duplicate", { id });

export const wsDelete = (id, withDir = false) => workspaceCommand("delete", { id, withDir });

// Projection hook: every snapshot/delta fires `workspaces:changed`; app.js wires
// it to `syncServerWorkspaces`.
function onWorkspaceProjectionChanged() {
  window.dispatchEvent(new CustomEvent("workspaces:changed"));
}
