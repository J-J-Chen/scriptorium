// Terminals over HTTP (phase 5 increment 5.5; docs/agents/terminal-backend.md,
// workspaces.md): one probe server (test/helpers/probe-server.mjs, the API
// token enforced, HOME a temp dir, a hard cap of three open terminals) and
// plain zsh shells, never an agent.
//   - A create in a workspace spawns in its home folder (<state dir>/
//     workspaces/<id>), attaches a `terminal` item before its 201 and is listed
//     alive with a live ptyhost daemon. A `cwd` in the body is never the
//     spawn dir: with no workspace the server picks $HOME.
//   - A create the server cannot take is refused and spawns nothing: a JSON
//     body that is no object (the global 400 envelope) and a create at the hard
//     cap (429 terminal-cap), which a close frees.
//   - A terminal window is renamed through its workspace item (POST
//     /api/workspaces/rename-item: the title trimmed, "" reverts, an unknown
//     item or workspace 404); the terminal itself is untouched.
//   - DELETE ends it: 204, gone from GET /api/terminals, its daemon exits; a
//     second DELETE and an unknown id answer 404 terminal_not_found.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { tmpDir, waitFor } from "../../scripts/probe-lib.mjs";
import { bootTestServer, isEnvelope } from "../helpers/probe-server.mjs";

const COVERS = ["GET /api/terminals", "POST /api/terminals", "DELETE /api/terminals/:id", "POST /api/workspaces/rename-item"];

const HARD_CAP = 3;
const fixtureRoot = tmpDir("terminals-suite", { reap: true });
const emptyEnv = path.join(fixtureRoot, "empty.env");
const home = path.join(fixtureRoot, "home");
fs.writeFileSync(emptyEnv, "");
fs.mkdirSync(home);
const server = await bootTestServer({
  env: {
    REPORT_VIEWER_ENV_FILES: emptyEnv, HOME: home, REPORT_VIEWER_NOTIF_OS: "0",
    SCRIPTORIUM_TERMINAL_HARD_CAP: String(HARD_CAP),
  },
});
after(() => server.shutdown());

const listTerminals = async () => (await server.request("GET", "/api/terminals")).json.terminals;
const findTerminal = async (id) => (await listTerminals()).find((t) => t.id === id);
const findWorkspace = async (id) => (await server.request("GET", "/api/workspaces")).json.workspaces.find((w) => w.id === id);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const createTerminal = (json) => server.request("POST", "/api/terminals", { json });
const sameDir = (a, b) => fs.realpathSync(a) === fs.realpathSync(b);

const workspace = (await server.request("POST", "/api/workspaces/create", { json: { name: "acme-terminals" } })).json.workspace;
// Filled by the tests below, in order.
let homeTerminal = null;
let plainTerminal = null;

test("every route this suite covers is one the server serves", async () => {
  const served = new Set((await server.request("GET", "/api/_test/routes")).json.routes.map((row) => `${row.method} ${row.path}`));
  assert.deepEqual(COVERS.filter((key) => !served.has(key)), []);
});

test("a create in a workspace spawns a live shell in its home folder and attaches its item", async () => {
  assert.ok(workspace?.id, "a workspace");
  const res = await createTerminal({ workspaceId: workspace.id, terminalTarget: { type: "home" }, cols: 80, rows: 24 });
  assert.equal(res.status, 201, res.text);
  homeTerminal = res.json.terminal;
  assert.match(homeTerminal.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(sameDir(homeTerminal.cwd, path.join(server.stateDir, "workspaces", workspace.id)), homeTerminal.cwd);
  assert.equal(homeTerminal.alive, true);
  assert.deepEqual([homeTerminal.cols, homeTerminal.rows], [80, 24]);

  const listed = await waitFor(async () => {
    const row = await findTerminal(homeTerminal.id);
    return row?.hostPid ? row : null;
  }, { label: "the terminal listed with its daemon" });
  assert.equal(listed.alive, true);
  assert.equal(listed.exitedAt, null);
  assert.ok(alive(listed.hostPid), `daemon ${listed.hostPid} runs`);
  homeTerminal = listed;

  const items = (await findWorkspace(workspace.id)).items.filter((it) => it.type === "terminal");
  assert.deepEqual(items.map((it) => it.ref), [{ terminalId: homeTerminal.id }]);
});

test("the server, never the body, picks the spawn dir: a cwd with no workspace gets $HOME", async () => {
  const res = await createTerminal({ cwd: "/etc", cols: 80, rows: 24 });
  assert.equal(res.status, 201, res.text);
  plainTerminal = res.json.terminal;
  assert.ok(sameDir(plainTerminal.cwd, home), plainTerminal.cwd);
  assert.equal((await findTerminal(plainTerminal.id))?.alive, true);
});

test("a JSON body that is no object is refused in the envelope and spawns nothing", async () => {
  const before = (await listTerminals()).length;
  for (const body of ["null", '"acme"', "42"]) {
    const res = await server.request("POST", "/api/terminals", { body, headers: { "content-type": "application/json" } });
    assert.equal(res.status, 400, `${body}: ${res.text}`);
    assert.ok(isEnvelope(res.json), res.text);
    assert.equal(res.json.code, "invalid_request");
  }
  assert.equal((await listTerminals()).length, before);
});

test("at the hard cap a create is refused 429 terminal-cap and spawns nothing; a close frees a slot", async () => {
  const third = await createTerminal({ cols: 80, rows: 24 });
  assert.equal(third.status, 201, third.text);
  assert.equal((await listTerminals()).length, HARD_CAP);

  const refused = await createTerminal({ cols: 80, rows: 24 });
  assert.equal(refused.status, 429, refused.text);
  assert.ok(isEnvelope(refused.json), refused.text);
  assert.equal(refused.json.code, "terminal-cap");
  assert.equal((await listTerminals()).length, HARD_CAP);

  assert.equal((await server.request("DELETE", `/api/terminals/${third.json.terminal.id}`)).status, 204);
  const freed = await createTerminal({ cols: 80, rows: 24 });
  assert.equal(freed.status, 201, freed.text);
  assert.equal((await server.request("DELETE", `/api/terminals/${freed.json.terminal.id}`)).status, 204);
});

test("a terminal window is renamed through its workspace item; the terminal is untouched", async () => {
  const item = (await findWorkspace(workspace.id)).items.find((it) => it.ref?.terminalId === homeTerminal.id);
  const rename = (json) => server.request("POST", "/api/workspaces/rename-item", { json });

  const renamed = await rename({ id: workspace.id, itemId: item.id, title: "  Acme build  " });
  assert.equal(renamed.status, 200, renamed.text);
  assert.equal(renamed.json.ok, true);
  assert.equal(renamed.json.item.title, "Acme build");
  assert.equal((await findWorkspace(workspace.id)).items.find((it) => it.id === item.id).title, "Acme build");
  const row = await findTerminal(homeTerminal.id);
  assert.equal(row.alive, true);
  assert.equal(row.hostPid, homeTerminal.hostPid);

  const missingItem = await rename({ id: workspace.id, itemId: "it_zq_missing", title: "x" });
  assert.equal(missingItem.status, 404, missingItem.text);
  assert.ok(isEnvelope(missingItem.json), missingItem.text);
  assert.equal(missingItem.json.code, "item_not_found");
  const missingWorkspace = await rename({ id: "ws_zq_missing", itemId: item.id, title: "x" });
  assert.equal(missingWorkspace.status, 404, missingWorkspace.text);
  assert.equal(missingWorkspace.json.code, "workspace_not_found");
  assert.equal((await findWorkspace(workspace.id)).items.find((it) => it.id === item.id).title, "Acme build");

  const reverted = await rename({ id: workspace.id, itemId: item.id, title: "" });
  assert.equal(reverted.status, 200, reverted.text);
  assert.equal((await findWorkspace(workspace.id)).items.find((it) => it.id === item.id).title, "");
});

test("DELETE ends a terminal: 204, gone from the listing, its daemon exits; again or unknown is 404", async () => {
  const res = await server.request("DELETE", `/api/terminals/${homeTerminal.id}`);
  assert.equal(res.status, 204, res.text);
  assert.equal(await findTerminal(homeTerminal.id), undefined);
  await waitFor(() => !alive(homeTerminal.hostPid), { timeoutMs: 10_000, label: `daemon ${homeTerminal.hostPid} exits` });
  assert.equal((await findTerminal(plainTerminal.id))?.alive, true, "the other terminal runs on");

  for (const id of [homeTerminal.id, "zq-no-such-terminal"]) {
    const again = await server.request("DELETE", `/api/terminals/${id}`);
    assert.equal(again.status, 404, again.text);
    assert.ok(isEnvelope(again.json), again.text);
    assert.equal(again.json.code, "terminal_not_found");
  }
  assert.equal((await server.request("DELETE", `/api/terminals/${plainTerminal.id}`)).status, 204);
  assert.deepEqual(await listTerminals(), []);
});
