// Regression probe for the workspace-config feature's store side:
//   * workspace-store: tickets[] + autoOpenReports round-trip through
//     create/update/normalize + restart-survival (unit, no server); onChange.
// The watcher cases live in the report-watcher plugin's probe-report-watcher
// and the worktree matcher in probe-ticket-worktrees (phase 3 increments
// 3.12/3.13 split this probe three ways). With the plugin off the stored
// autoOpenReports field is kept: these cases never load the watcher.
// Isolated: temp state dirs only; the live server is never touched.
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { createWorkspaceStore } from "../workspace-store.js";
import { check, finish } from "./probe-lib.mjs";

function tmpDir(prefix) {
  return fsSync.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// Part A — store: tickets + autoOpenReports
// ---------------------------------------------------------------------------
{
  const stateDir = tmpDir("rv-cfg-state-");
  const wsRoot = tmpDir("rv-cfg-wsroot-");
  const registryPath = path.join(stateDir, "workspaces.json");
  const mk = () => createWorkspaceStore({ stateDir, registryPath, workspacesRoot: wsRoot });

  let store = mk();
  const ws = store.create({
    name: "OPS-462",
    tickets: [{ identifier: "ops-462", title: "Widget service" }, { nope: 1 }],
    autoOpenReports: true,
  });
  check("create defaults: tickets normalized (uppercased, malformed dropped)",
    ws.tickets.length === 1 && ws.tickets[0].identifier === "OPS-462");
  // No built-in Linear workspace (phase 1 increment 1.6): a ticket keeps only
  // its own (pasted or API) URL, and one without gets none.
  check("create: a ticket without a url gets none (no built-in workspace link)",
    ws.tickets[0].url === "", JSON.stringify(ws.tickets[0].url));
  const withUrl = store.create({
    name: "url",
    tickets: [{ identifier: "abc-7", url: "https://linear.app/acme/issue/ABC-7" }],
  }).tickets[0];
  check("create: a ticket's own url is kept",
    withUrl?.identifier === "ABC-7" && withUrl.url === "https://linear.app/acme/issue/ABC-7", JSON.stringify(withUrl));
  check("create: autoOpenReports stored", ws.autoOpenReports === true);
  check("create: baseTerminalDir defaults to empty", ws.baseTerminalDir === "");
  check("create: autoOpenReports defaults to true (opt-out)", store.create({ name: "def" }).autoOpenReports === true);

  store.update(ws.id, { baseTerminalDir: "/Users/you/src/APP" });
  check("update: baseTerminalDir set", store.get(ws.id).baseTerminalDir === "/Users/you/src/APP");
  store.update(ws.id, { baseTerminalDir: "" });
  check("update: baseTerminalDir cleared (back to default)", store.get(ws.id).baseTerminalDir === "");
  store.update(ws.id, { baseTerminalDir: "/Users/you/src/APP" });

  const flipped = store.update(ws.id, { autoOpenReports: false });
  check("update: autoOpenReports flips", flipped.autoOpenReports === false);

  const beforeSeq = store.get(ws.id).updatedSeq;
  store.update(ws.id, { autoOpenReports: false }); // no-op
  check("update: no-op autoOpenReports is idempotent (no touch)",
    store.get(ws.id).updatedSeq === beforeSeq);

  store.update(ws.id, { tickets: [{ identifier: "APP-1073" }, { identifier: "OPS-462" }] });
  check("update: tickets replaced", store.get(ws.id).tickets.map((t) => t.identifier).join(",") === "APP-1073,OPS-462");

  const seqAfterTickets = store.get(ws.id).updatedSeq;
  store.update(ws.id, { tickets: [{ identifier: "app-1073" }, { identifier: "ops-462" }] }); // same after normalize
  check("update: same tickets (after normalize) is idempotent",
    store.get(ws.id).updatedSeq === seqAfterTickets);

  store.shutdown();

  // restart survival
  store = mk();
  const restored = store.get(ws.id);
  check("restart: tickets survive", restored.tickets.length === 2 && restored.tickets[0].identifier === "APP-1073");
  check("restart: autoOpenReports survives", restored.autoOpenReports === false);
  check("restart: baseTerminalDir survives", restored.baseTerminalDir === "/Users/you/src/APP");

  // duplicate copies the new fields
  store.update(ws.id, { autoOpenReports: true });
  const dup = store.duplicate(ws.id);
  check("duplicate: copies tickets + autoOpenReports + baseTerminalDir",
    dup.tickets.length === 2 && dup.autoOpenReports === true && dup.baseTerminalDir === "/Users/you/src/APP");
  store.shutdown();
}

// Load-path default: a legacy persisted workspace with no autoOpenReports field
// loads as ON (opt-out default).
{
  const stateDir = tmpDir("rv-cfg-legacy-");
  const registryPath = path.join(stateDir, "workspaces.json");
  fsSync.mkdirSync(stateDir, { recursive: true });
  fsSync.writeFileSync(
    registryPath,
    JSON.stringify({
      version: 1,
      globalSeq: 1,
      order: ["ws_legacy"],
      workspaces: [{ id: "ws_legacy", name: "legacy", dir: "/tmp", items: [] }],
    }),
  );
  const store = createWorkspaceStore({
    stateDir,
    registryPath,
    workspacesRoot: tmpDir("rv-cfg-legacy-wsroot-"),
  });
  check("normalize: legacy workspace (no field) loads autoOpenReports=true",
    store.get("ws_legacy").autoOpenReports === true);
  store.shutdown();
}

// ---------------------------------------------------------------------------
// Part A2 — store.onChange (phase 3 increment 3.5, plugin-core.js
// workspaces.onChange): {id, removed, workspace} after each delta, a throwing
// listener logged while the rest still run, the silent restore firing none,
// and the unsubscribe.
// ---------------------------------------------------------------------------
{
  const stateDir = tmpDir("rv-cfg-change-");
  const registryPath = path.join(stateDir, "workspaces.json");
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args.join(" ")), info() {}, error() {}, log() {} };
  const store = createWorkspaceStore({ stateDir, registryPath, workspacesRoot: tmpDir("rv-cfg-change-wsroot-"), logger });
  const seen = [];
  store.onChange(() => {
    throw new Error("listener throws on purpose");
  });
  const unsubscribe = store.onChange((change) => seen.push(change));
  const ws = store.create({ name: "Change feed" });
  store.update(ws.id, { name: "Change feed 2" });
  check("onChange: create and update each deliver {id, removed: false, workspace}",
    seen.length === 2 && seen.every((c) => c.id === ws.id && c.removed === false && c.workspace?.id === ws.id)
      && seen[1].workspace.name === "Change feed 2", JSON.stringify(seen.map((c) => [c.id, c.removed, c.workspace?.name])));
  check("onChange: a throwing listener is logged and the others still run",
    warnings.some((w) => w.includes("workspace change listener failed") && w.includes("listener throws on purpose")),
    JSON.stringify(warnings));
  store.flush();
  seen.length = 0;
  store.restore();
  check("onChange: the silent restore fires none", seen.length === 0 && store.get(ws.id)?.name === "Change feed 2",
    JSON.stringify(seen));
  store.delete(ws.id);
  check("onChange: a delete delivers {id, removed: true, workspace: null}",
    seen.length === 1 && seen[0].id === ws.id && seen[0].removed === true && seen[0].workspace === null, JSON.stringify(seen));
  unsubscribe();
  store.create({ name: "After unsubscribe" });
  check("onChange: the unsubscribe stops delivery", seen.length === 1, JSON.stringify(seen.length));
  store.shutdown();
}

finish("probe-report-config");
