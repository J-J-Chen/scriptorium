// @ts-check
// The report-watcher plugin's client (phase 3 increment 3.13): the workspace
// popup's "Auto-open generated reports" toggle, a workspaceConfig field that
// builds its row in the popup's plugin slot (workspaceconfig.js ctx.slot(),
// boxless, between the tickets and the base dir) on the popup's first open.
// The autoOpenReports workspace field stays core's (workspace-store.js keeps
// it, workspace.js sends it): with the plugin off this module never loads, so
// the popup has no toggle and the stored value is kept but ignored.
export function activate(host) {
  let input = null;
  host.workspaceConfig.addField({
    id: "autoOpenReports",
    order: 200,
    setup(ctx) {
      const row = document.createElement("label");
      row.className = "workspace-config-checkbox";
      input = document.createElement("input");
      input.id = "workspaceConfigAutoOpen";
      input.type = "checkbox";
      const text = document.createElement("span");
      text.textContent = "Auto-open generated reports (.md) for these tickets";
      row.append(input, text);
      ctx.slot().append(row);
      input.addEventListener("change", () => {
        const workspace = ctx.workspace();
        if (!workspace) return;
        ctx.update(workspace.key, { autoOpenReports: input.checked });
      });
    },
    show(ctx) {
      input.checked = Boolean(ctx.workspace()?.autoOpenReports);
    },
  });
}
