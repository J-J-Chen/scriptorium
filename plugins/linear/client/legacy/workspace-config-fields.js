// workspace-config-fields.js — the workspace popup's integration field
// (phase 3 increment 3.5): the associated Linear tickets (add by URL/ID with
// fail-open server enrichment, remove; they feed the "ticket" terminal target).
// The linear plugin's client registers it (3.11; app.js as owner "legacy"
// before) on the FE plugin host's workspaceConfig registry (core/plugin-host.js
// addField); workspaceconfig.js runs each registered field's setup once, then
// show at every open and close at every close. Its markup stays in index.html,
// hidden until setup shows it, so the popup looks as before with the plugin on
// and has no ticket form without it. The auto-open-reports toggle is the
// report-watcher plugin's field since 3.13 (plugins/report-watcher/client/index.js).
//
// A field: {id, order, setup?(ctx), show(ctx), close?(ctx)}. ctx (from
// workspaceconfig.js): workspace() (the workspace being edited, null once the
// popup closed), update(key, patch) (workspace.updateWorkspaceConfig:
// optimistic + rollback), setStatus(text), config() (/api/config), slot() (the
// popup body's boxless row slot for a field that builds its own markup).

import {
  workspaceConfigTicketsEl,
  workspaceConfigTicketAddEl,
  workspaceConfigTicketInputEl,
} from "/js/core/dom.js";

function renderTickets(ctx) {
  const workspace = ctx.workspace();
  const tickets = workspace?.tickets || [];
  workspaceConfigTicketsEl.innerHTML = "";
  if (!tickets.length) {
    const empty = document.createElement("div");
    empty.className = "workspace-config-tickets-empty";
    empty.textContent = "No tickets yet.";
    workspaceConfigTicketsEl.append(empty);
    return;
  }
  for (const ticket of tickets) {
    const row = document.createElement("div");
    row.className = "workspace-config-ticket";

    const id = document.createElement("a");
    id.className = "workspace-config-ticket-id";
    id.textContent = ticket.identifier;
    // Only the ticket's own URL: no link without one (no built-in workspace).
    if (ticket.url) id.href = ticket.url;
    id.target = "_blank";
    id.rel = "noreferrer";

    const title = document.createElement("span");
    title.className = "workspace-config-ticket-title";
    if (ticket.fetchError && !ticket.title) {
      title.classList.add("is-error");
      title.textContent = ticket.fetchError;
    } else {
      title.textContent = ticket.title || "";
    }
    title.title = title.textContent;

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "workspace-config-ticket-remove";
    remove.textContent = "✕";
    remove.setAttribute("aria-label", `Remove ${ticket.identifier}`);
    remove.addEventListener("click", () => removeTicket(ctx, ticket.identifier));

    row.append(id, title, remove);
    workspaceConfigTicketsEl.append(row);
  }
}

function removeTicket(ctx, identifier) {
  const workspace = ctx.workspace();
  if (!workspace) return;
  const next = (workspace.tickets || []).filter((t) => t.identifier !== identifier);
  ctx.update(workspace.key, { tickets: next });
  renderTickets(ctx);
}

async function addTicket(ctx, input) {
  const workspace = ctx.workspace();
  if (!workspace) return;
  const value = String(input || "").trim();
  if (!value) return;
  ctx.setStatus("Looking up ticket…");
  let issue;
  try {
    const res = await fetch("/api/linear/issue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: value }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(payload.error || "Could not look up that ticket.");
    issue = payload.issue;
  } catch (error) {
    ctx.setStatus(error.message);
    return;
  }
  if (!issue?.identifier) {
    ctx.setStatus("Could not find a ticket ID in that input.");
    return;
  }
  // dedupe by identifier; a re-add refreshes the enriched fields.
  const existing = (workspace.tickets || []).filter((t) => t.identifier !== issue.identifier);
  ctx.update(workspace.key, { tickets: [...existing, issue] });
  workspaceConfigTicketInputEl.value = "";
  renderTickets(ctx);
  ctx.setStatus(
    issue.fetchError ? `Added ${issue.identifier} (${issue.fetchError})` : `Added ${issue.identifier}`,
  );
}

export const workspaceTicketsField = Object.freeze({
  id: "tickets",
  order: 100,
  setup(ctx) {
    workspaceConfigTicketsEl.closest(".workspace-config-field").hidden = false;
    // The ticket input's own <form>: Enter adds a ticket (the plain fields'
    // Enter closes the popup instead).
    workspaceConfigTicketAddEl.addEventListener("submit", (event) => {
      event.preventDefault();
      addTicket(ctx, workspaceConfigTicketInputEl.value).catch((error) => ctx.setStatus(error.message));
    });
  },
  show(ctx) {
    workspaceConfigTicketInputEl.value = "";
    renderTickets(ctx);
  },
});
