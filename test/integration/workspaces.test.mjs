// Workspaces over HTTP (phase 5 increment 5.5; docs/agents/workspaces.md):
// one probe server (test/helpers/probe-server.mjs, the API token enforced,
// HOME a temp dir holding the fixture file) and the store's commands.
//   - create mkdirs a fresh dir under <state dir>/workspaces (a taken name
//     gets a suffix) and lists it; a dir outside the allowed roots is refused
//     403 path_not_allowed and creates nothing.
//   - update renames; a baseTerminalDir outside the roots is refused and
//     leaves the workspace as it was; an unknown id is 404.
//   - add-item adds a `file` item for a fixture under HOME (absolute, listed),
//     dedupes a repeat by type+ref, and refuses an unknown type (400
//     invalid_item), an unknown workspace (400 workspace_not_found) and a file
//     outside the roots (403 path_not_allowed).
//   - Detach never deletes (the invariant): remove-item drops the item from
//     the listing while the file stays on disk byte for byte, and a terminal
//     item's removal leaves its shell running with the same daemon; a repeat
//     remove is a no-op 200.
//   - home-dir derives <workspaces root>/<id> server-side and creates it only
//     with create:true.
//   - delete is composition-only: the workspace leaves the listing and its dir
//     stays; withDir:true moves the dir into HOME's .Trash, never removes it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { tmpDir, waitFor } from "../../scripts/probe-lib.mjs";
import { bootTestServer, isEnvelope } from "../helpers/probe-server.mjs";

const COVERS = ["GET /api/workspaces", "POST /api/workspaces/create", "POST /api/workspaces/update", "POST /api/workspaces/add-item", "POST /api/workspaces/remove-item", "POST /api/workspaces/home-dir", "POST /api/workspaces/delete"];

const fixtureRoot = tmpDir("workspaces-suite", { reap: true });
const emptyEnv = path.join(fixtureRoot, "empty.env");
const home = path.join(fixtureRoot, "home");
const brief = path.join(home, "acme", "launch-brief.md");
const BRIEF_BYTES = "# Acme launch\n\nOwner: ada@example.com\n";
fs.writeFileSync(emptyEnv, "");
fs.mkdirSync(path.dirname(brief), { recursive: true });
fs.writeFileSync(brief, BRIEF_BYTES);
const server = await bootTestServer({
  env: { REPORT_VIEWER_ENV_FILES: emptyEnv, HOME: home, REPORT_VIEWER_NOTIF_OS: "0" },
});
after(() => server.shutdown());

const workspacesRoot = path.join(server.stateDir, "workspaces");
const post = (route, json) => server.request("POST", `/api/workspaces/${route}`, { json });
const listWorkspaces = async () => {
  const res = await server.request("GET", "/api/workspaces");
  assert.equal(res.status, 200, res.text);
  return res.json.workspaces;
};
const findWorkspace = async (id) => (await listWorkspaces()).find((w) => w.id === id);
const findTerminal = async (id) => (await server.request("GET", "/api/terminals")).json.terminals.find((t) => t.id === id);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const refusal = (res, status, code) => {
  assert.equal(res.status, status, res.text);
  assert.ok(isEnvelope(res.json), res.text);
  assert.equal(res.json.code, code);
};

// Filled by the tests below, in order.
let workspace = null;
let fileItem = null;

test("every route this suite covers is one the server serves", async () => {
  const served = new Set((await server.request("GET", "/api/_test/routes")).json.routes.map((row) => `${row.method} ${row.path}`));
  assert.deepEqual(COVERS.filter((key) => !served.has(key)), []);
});

test("create mkdirs a fresh dir under the workspaces root and lists the workspace", async () => {
  const res = await post("create", { name: "Acme launch" });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  workspace = res.json.workspace;
  assert.match(workspace.id, /^ws_[0-9a-f]+$/);
  assert.equal(workspace.name, "Acme launch");
  assert.equal(path.dirname(workspace.dir), workspacesRoot);
  assert.ok(fs.statSync(workspace.dir).isDirectory(), workspace.dir);
  assert.deepEqual(workspace.items, []);
  assert.deepEqual(await findWorkspace(workspace.id), workspace);

  const twin = await post("create", { name: "Acme launch" });
  assert.equal(twin.status, 200, twin.text);
  assert.notEqual(twin.json.workspace.id, workspace.id);
  assert.equal(twin.json.workspace.dir, `${workspace.dir}-2`);
  assert.equal((await post("delete", { id: twin.json.workspace.id })).status, 200);
});

test("create with a dir outside the allowed roots is refused 403 and creates nothing", async () => {
  const before = (await listWorkspaces()).length;
  const outside = path.join(fixtureRoot, "outside-roots");
  refusal(await post("create", { name: "Acme outside", dir: outside }), 403, "path_not_allowed");
  assert.equal((await listWorkspaces()).length, before);
  assert.equal(fs.existsSync(outside), false);
});

test("update renames; a baseTerminalDir outside the roots or an unknown id is refused, nothing changes", async () => {
  const renamed = await post("update", { id: workspace.id, name: "Acme relaunch" });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.workspace.name, "Acme relaunch");
  refusal(await post("update", { id: workspace.id, baseTerminalDir: "/etc" }), 403, "path_not_allowed");
  refusal(await post("update", { id: "ws_zq_missing", name: "x" }), 404, "workspace_not_found");
  const listed = await findWorkspace(workspace.id);
  assert.equal(listed.name, "Acme relaunch");
  assert.equal(listed.baseTerminalDir, "");
});

test("add-item adds a file item for a fixture under HOME, lists it and dedupes a repeat", async () => {
  const added = await post("add-item", { id: workspace.id, type: "file", ref: { path: brief }, title: "Launch brief" });
  assert.equal(added.status, 200, added.text);
  fileItem = added.json.item;
  assert.match(fileItem.id, /^it_[0-9a-f]+$/);
  assert.deepEqual({ type: fileItem.type, ref: fileItem.ref, title: fileItem.title }, { type: "file", ref: { path: brief }, title: "Launch brief" });

  const repeat = await post("add-item", { id: workspace.id, type: "file", ref: { path: brief } });
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(repeat.json.item.id, fileItem.id);
  const items = (await findWorkspace(workspace.id)).items;
  assert.deepEqual(items.map((it) => it.id), [fileItem.id]);
});

test("add-item refuses an unknown type, an unknown workspace and a file outside the roots", async () => {
  refusal(await post("add-item", { id: workspace.id, type: "spreadsheet", ref: {} }), 400, "invalid_item");
  refusal(await post("add-item", { id: "ws_zq_missing", type: "file", ref: { path: brief } }), 400, "workspace_not_found");
  refusal(await post("add-item", { id: workspace.id, type: "file", ref: { path: "/etc/hosts" } }), 403, "path_not_allowed");
  assert.deepEqual((await findWorkspace(workspace.id)).items.map((it) => it.id), [fileItem.id]);
});

test("detaching a file item drops it from the listing and never touches the file", async () => {
  const removed = await post("remove-item", { id: workspace.id, itemId: fileItem.id });
  assert.equal(removed.status, 200, removed.text);
  assert.equal(removed.json.ok, true);
  assert.deepEqual((await findWorkspace(workspace.id)).items, []);
  assert.equal(fs.readFileSync(brief, "utf8"), BRIEF_BYTES);

  // Idempotent: a repeat (or an unknown workspace) is a 200 no-op.
  assert.equal((await post("remove-item", { id: workspace.id, itemId: fileItem.id })).status, 200);
  assert.equal((await post("remove-item", { id: "ws_zq_missing", itemId: fileItem.id })).status, 200);
  assert.equal(fs.readFileSync(brief, "utf8"), BRIEF_BYTES);
});

test("detaching a terminal item leaves its shell running on the same daemon", async () => {
  const opened = await server.request("POST", "/api/terminals", {
    json: { workspaceId: workspace.id, terminalTarget: { type: "home" }, cols: 80, rows: 24 },
  });
  assert.equal(opened.status, 201, opened.text);
  const terminalId = opened.json.terminal.id;
  const before = await waitFor(async () => {
    const row = await findTerminal(terminalId);
    return row?.hostPid ? row : null;
  }, { label: "the terminal's daemon" });
  const item = (await findWorkspace(workspace.id)).items.find((it) => it.ref?.terminalId === terminalId);
  assert.equal(item?.type, "terminal");

  assert.equal((await post("remove-item", { id: workspace.id, itemId: item.id })).status, 200);
  assert.deepEqual((await findWorkspace(workspace.id)).items, []);
  const afterRemove = await findTerminal(terminalId);
  assert.equal(afterRemove?.alive, true);
  assert.equal(afterRemove.hostPid, before.hostPid);
  assert.ok(alive(before.hostPid), `daemon ${before.hostPid} still runs`);

  assert.equal((await server.request("DELETE", `/api/terminals/${terminalId}`)).status, 204);
});

test("home-dir derives <workspaces root>/<id> server-side and creates it only with create:true", async () => {
  const other = (await post("create", { name: "Acme home" })).json.workspace;
  const expected = path.join(workspacesRoot, other.id);
  const peek = await post("home-dir", { id: other.id });
  assert.equal(peek.status, 200, peek.text);
  assert.deepEqual({ path: peek.json.path, exists: peek.json.exists }, { path: expected, exists: false });
  assert.equal(fs.existsSync(expected), false);

  const made = await post("home-dir", { id: other.id, create: true });
  assert.deepEqual({ path: made.json.path, exists: made.json.exists }, { path: expected, exists: true });
  assert.ok(fs.statSync(expected).isDirectory());
  refusal(await post("home-dir", { id: "ws_zq_missing", create: true }), 404, "workspace_not_found");
  assert.equal(fs.existsSync(path.join(workspacesRoot, "ws_zq_missing")), false);
  assert.equal((await post("delete", { id: other.id })).status, 200);
});

test("delete is composition-only: the workspace leaves the listing, its dir and files stay", async () => {
  const kept = path.join(workspace.dir, "notes.txt");
  fs.writeFileSync(kept, "acme notes\n");
  const res = await post("delete", { id: workspace.id });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.ok, true);
  assert.equal(await findWorkspace(workspace.id), undefined);
  assert.equal(fs.readFileSync(kept, "utf8"), "acme notes\n");
  assert.equal(fs.readFileSync(brief, "utf8"), BRIEF_BYTES);
});

test("delete withDir moves the dir into HOME's .Trash, never removes it", async () => {
  const doomed = (await post("create", { name: "Acme trash" })).json.workspace;
  fs.writeFileSync(path.join(doomed.dir, "draft.txt"), "acme draft\n");
  const res = await post("delete", { id: doomed.id, withDir: true });
  assert.equal(res.status, 200, res.text);
  assert.equal(await findWorkspace(doomed.id), undefined);
  assert.equal(fs.existsSync(doomed.dir), false);
  const trash = path.join(home, ".Trash");
  const moved = fs.readdirSync(trash).filter((name) => name.startsWith(`${path.basename(doomed.dir)}-`));
  assert.equal(moved.length, 1, fs.readdirSync(trash).join(", "));
  assert.equal(fs.readFileSync(path.join(trash, moved[0], "draft.txt"), "utf8"), "acme draft\n");
});
