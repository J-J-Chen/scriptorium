// Agent notification label: the card body (what the OS notification shows) is
// the OWNING workspace's NAME — not the raw working-dir basename. Mirrors the FE
// toast (workspaceTitle). Falls back to the dir basename for a terminal that is
// an item in no workspace.
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { bootNotifServer, connectNotif, agentActivity, check, finish } from "./notif-probe-lib.mjs";
import { tmpDir } from "./probe-lib.mjs";

const SUBS = [{ widgetId: "agent", criteria: { source: "agent" } }];

async function post(port, route, body) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}

const wsRoot = tmpDir("ws-label", { reap: true });
const harness = await bootNotifServer({
  REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS: "0",
  REPORT_VIEWER_WORKSPACES_TEST: "1",
  REPORT_VIEWER_WORKSPACES_DIR: wsRoot,
  REPORT_VIEWER_FILE_ROOTS: os.tmpdir(),
});
try {
  const port = harness.port;
  const a = await connectNotif(port);
  await a.hello({ subscriptions: SUBS, focused: false });

  // A terminal that is an item in a NAMED workspace -> the card body is the name.
  const t1 = await harness.createTerminal({ cols: 80, rows: 24 });
  const created = (await post(port, "/api/workspaces/create", { name: "Payments API" })).json;
  const wid = created.workspace.id;
  check("create returns an opaque ws id", typeof wid === "string" && wid.startsWith("ws_"));
  await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "terminal",
    ref: { terminalId: t1.id },
  });

  await agentActivity(port, t1.id, "finished");
  await a.settle(200, 2500);
  const e1 = a.entities.get(`agent:${t1.id}`);
  check(
    "agent card body is the OWNING workspace's name (not the dir)",
    e1?.body === "Payments API",
    `body=${JSON.stringify(e1?.body)}`,
  );
  check(
    "body does NOT leak the working-dir basename",
    e1?.body !== path.basename(created.workspace.dir),
    `dir=${created.workspace.dir}`,
  );

  // Renaming the workspace is reflected on the next finish (read live, not cached).
  await agentActivity(port, t1.id, "running");
  await a.settle(150, 1500);
  await post(port, "/api/workspaces/update", { id: wid, name: "Billing" });
  await agentActivity(port, t1.id, "finished");
  await a.settle(200, 2500);
  check(
    "a workspace rename is reflected in the agent card body",
    a.entities.get(`agent:${t1.id}`)?.body === "Billing",
    `body=${JSON.stringify(a.entities.get(`agent:${t1.id}`)?.body)}`,
  );

  // Multiple unnamed terminals need a recognizable identity. Ticket/worktree
  // basenames lead the fallback, with start time retained only as a uniqueness
  // suffix (the 2026-08-20 friction discoverability regression).
  const t3 = await harness.createTerminal({ cols: 80, rows: 24 });
  await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "terminal",
    ref: { terminalId: t3.id },
  });
  await agentActivity(port, t3.id, "finished");
  await a.settle(200, 2500);
  const siblingBody = a.entities.get(`agent:${t3.id}`)?.body || "";
  check(
    "unnamed workspace sibling label leads with its cwd basename",
    siblingBody.startsWith(`Billing › ${path.basename(t3.cwd)} · `),
    `body=${JSON.stringify(siblingBody)}`,
  );

  // A terminal that is an item in NO workspace falls back to the dir basename.
  const t2 = await harness.createTerminal({ cols: 80, rows: 24 });
  await agentActivity(port, t2.id, "finished");
  await a.settle(200, 2500);
  const e2 = a.entities.get(`agent:${t2.id}`);
  check(
    "an unattached terminal falls back to a non-empty dir-basename label",
    typeof e2?.body === "string" && e2.body.length > 0 && e2.body !== "Payments API" && e2.body !== "Billing",
    `body=${JSON.stringify(e2?.body)}`,
  );

  await a.close();
} finally {
  await harness.shutdown();
  try {
    fsSync.rmSync(wsRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
finish("probe-notif-agent-label");
