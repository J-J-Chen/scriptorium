// @ts-check
// The ticket-worktrees plugin's client (phase 3 increment 3.12): the workspace
// popup's "Ticket worktrees repo" row, a workspaceConfig field built in the
// popup's plugin slot (workspaceconfig.js ctx.slot()) on its first open. It
// reads and writes this workspace's entry of the plugin's repos.json
// (GET /api/ticket-worktrees/repos, POST /api/ticket-worktrees/repo); empty
// means "no repo of its own", and the placeholder names the repo the server
// falls back to. The ticket buttons themselves stay core's (terminals.js
// renderTerminalSpawnButtons), shown while /api/config terminalTargets lists
// "ticket". With the plugin off this module never loads: no row.

async function readJson(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error || `HTTP ${response.status}`);
  return payload;
}

export function activate(host) {
  let input = null;
  // What the open popup loaded: the workspace key and its stored repo. A save
  // runs only against these, so a fetch that lands after the popup closed or
  // moved to another workspace never writes.
  let loaded = null;

  const placeholderFor = (payload) =>
    payload?.defaultRepo ? `${payload.defaultRepo} (default)` : "(the base terminal dir)";

  async function save(ctx) {
    const current = loaded;
    if (!input || !current || ctx.workspace()?.key !== current.key) return;
    const repo = input.value.trim();
    if (repo === current.repo) return;
    loaded = { ...current, repo };
    try {
      const payload = await readJson(await fetch("/api/ticket-worktrees/repo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: current.key, repo }),
      }));
      const stored = payload.workspaces?.[current.key] || "";
      if (loaded?.key === current.key) {
        loaded = { key: current.key, repo: stored };
        if (input.value.trim() === repo) input.value = stored;
      }
      ctx.setStatus(stored ? `Ticket worktrees · ${stored}` : "Ticket worktrees · default repo");
    } catch (error) {
      if (loaded?.key === current.key) {
        loaded = current;
        if (input.value.trim() === repo) input.value = current.repo;
      }
      ctx.setStatus(`Ticket worktrees repo not saved: ${error.message}`);
    }
  }

  host.workspaceConfig.addField({
    id: "ticketWorktreesRepo",
    order: 150,
    setup(ctx) {
      const row = document.createElement("div");
      row.className = "workspace-config-field";
      const label = document.createElement("span");
      label.className = "workspace-config-label";
      label.textContent = "Ticket worktrees repo";
      input = document.createElement("input");
      input.id = "workspaceConfigTicketWorktreesRepo";
      input.className = "workspace-config-input";
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.setAttribute("aria-label", "Repo the ticket buttons open worktrees of");
      row.append(label, input);
      ctx.slot().append(row);
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        // Consume it: the popup's Enter must not reach the global router.
        event.preventDefault();
        event.stopPropagation();
        void save(ctx);
      });
      input.addEventListener("blur", () => void save(ctx));
    },
    show(ctx) {
      const key = ctx.workspace()?.key;
      loaded = null;
      input.value = "";
      input.placeholder = "…";
      if (!key) return;
      fetch("/api/ticket-worktrees/repos", { cache: "no-store" })
        .then(readJson)
        .then((payload) => {
          if (ctx.workspace()?.key !== key) return;
          const repo = payload.workspaces?.[key] || "";
          loaded = { key, repo };
          input.value = repo;
          input.placeholder = placeholderFor(payload);
          input.disabled = payload.readOnly === true;
          input.title = input.disabled ? "repos.json is from a newer version: read-only" : "";
        })
        .catch((error) => {
          if (ctx.workspace()?.key !== key) return;
          input.placeholder = "(unavailable)";
          ctx.setStatus(`Ticket worktrees repos unavailable: ${error.message}`);
        });
    },
    close(ctx) {
      void save(ctx);
    },
  });
}
