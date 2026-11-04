// Workspace-store regression probe (design docs/designs/WORKSPACES-DESIGN.md §6 DoD):
//   ws connect/snapshot · create-mkdirs-dir · delta push · add-item dedupe ·
//   allowed-roots wall · multi-tab convergence · reorder · detach != delete ·
//   reference-health fail-open · restart-survival · deleteWithDir · a ticket
//   terminal's cwd with and without SCRIPTORIUM_TICKET_WORKTREES=1 and
//   SCRIPTORIUM_DEFAULT_PROJECT_DIR · the store's every() timers (5.26: a
//   recording every() over a direct store, then /api/diagnostics' timers).
// Boots its own isolated server (random port, throwaway state dir, blanked
// outbound tokens via bootProbeServer); the live :3777 server is never touched.
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { createWorkspaceStore } from "../workspace-store.js";
import { bootProbeServer, check, finish, sleep, tmpDir } from "./probe-lib.mjs";

const base = (port) => `http://127.0.0.1:${port}`;
async function post(port, route, body) {
  const res = await fetch(`${base(port)}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => null) };
}
async function getJson(port, route) {
  const res = await fetch(`${base(port)}${route}`);
  return res.json();
}
// A refusal in the HTTP kit's envelope (4.5b): its status, code and the text
// the route always answered.
const refused = (res, status, code, error) =>
  res.status === status && JSON.stringify(res.json) === JSON.stringify({ ok: false, code, error });

// A WS workspace client — applies snapshot + deltas + reorder by id, the same
// contract the FE follows, so client.workspaces is the rendered truth.
function connectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/workspaces/socket`);
    const client = {
      ws,
      messages: [],
      workspaces: new Map(),
      order: [],
      send: (o) => ws.send(JSON.stringify(o)),
      hello() {
        const got = this.waitFor((m) => m.type === "snapshot", 4000);
        this.send({ type: "hello" });
        return got;
      },
      waitFor(predicate, ms = 4000) {
        const existing = this.messages.find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            ws.off("message", onMsg);
            rej(new Error("waitFor timed out"));
          }, ms);
          const onMsg = () => {
            const hit = this.messages.find(predicate);
            if (hit) {
              clearTimeout(timer);
              ws.off("message", onMsg);
              res(hit);
            }
          };
          ws.on("message", onMsg);
        });
      },
      close() {
        ws.close();
        return new Promise((r) => ws.once("close", r));
      },
    };
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      client.messages.push(msg);
      if (msg.type === "snapshot") {
        client.workspaces = new Map();
        for (const w of msg.workspaces || []) client.workspaces.set(w.id, w);
        client.order = msg.order || [];
      } else if (msg.type === "delta") {
        if (msg.removed) client.workspaces.delete(msg.id);
        else if (msg.workspace) client.workspaces.set(msg.workspace.id, msg.workspace);
        if (msg.order) client.order = msg.order;
      } else if (msg.type === "reorder") {
        client.order = msg.order || client.order;
      }
    });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

async function bootWorkspaceServer() {
  const wsRoot = tmpDir("ws-dirs", { reap: true });
  const harness = await bootProbeServer({
    env: {
      REPORT_VIEWER_WORKSPACES_TEST: "1",
      REPORT_VIEWER_WORKSPACES_DIR: wsRoot,
      // allow file refs anywhere under tmp (workspace dirs + probe scratch files)
      REPORT_VIEWER_FILE_ROOTS: os.tmpdir(),
      REPORT_VIEWER_NOTIF: "0",
    },
  });
  harness.wsRoot = wsRoot;
  const baseShutdown = harness.shutdown.bind(harness);
  harness.shutdown = async () => {
    await baseShutdown();
    try {
      fsSync.rmSync(wsRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };
  return harness;
}

// 0) the store's intervals (5.26), on a direct store: a recording every()
// pins what start() registers (the sweep, then the heartbeat, at today's
// periods, unref'd: no options), and that shutdown() cancels both.
{
  const timerDir = tmpDir("ws-timers");
  try {
    const live = new Map();
    const registered = [];
    const every = (name, ms, fn, options) => {
      if (live.has(name)) throw new Error(`timer ${name} is already registered`);
      const entry = { ms, fn };
      live.set(name, entry);
      registered.push([name, ms, options?.unref !== false]);
      return () => {
        if (live.get(name) === entry) live.delete(name);
      };
    };
    const store = createWorkspaceStore({ stateDir: timerDir, every });
    check("timers: nothing is registered before start()", registered.length === 0);
    store.start();
    store.start();
    check("timers: start() registers workspaces.sweep (5 s) then workspaces.heartbeat (15 s), unref'd, once",
      JSON.stringify(registered) === JSON.stringify([["workspaces.sweep", 5000, true], ["workspaces.heartbeat", 15000, true]]),
      JSON.stringify(registered));
    const frames = [];
    store.attachConnection({ send: (msg) => frames.push(msg) });
    live.get("workspaces.heartbeat").fn();
    live.get("workspaces.sweep").fn();
    check("timers: a heartbeat tick sends each connection a heartbeat", frames.some((msg) => msg.type === "heartbeat"),
      JSON.stringify(frames.map((msg) => msg.type)));
    store.shutdown();
    check("timers: shutdown() cancels both", live.size === 0, JSON.stringify([...live.keys()]));
  } finally {
    fsSync.rmSync(timerDir, { recursive: true, force: true });
  }
}

const h = await bootWorkspaceServer();
const port = h.port;
let repoFixture = "";

try {
  // 1) connect + initial snapshot is empty + silent
  const a = await connectWs(port);
  const snap = await a.hello();
  check("initial snapshot is empty", (snap.workspaces || []).length === 0);
  check("snapshot carries baseSeq", typeof snap.baseSeq === "number");
  // The real boot hands the store and its socket the lifecycle's every().
  const timers = (await getJson(port, "/api/diagnostics")).timers || [];
  const listed = Object.fromEntries(timers.filter((t) => t.name.startsWith("workspaces.")).map((t) => [t.name, t.everyMs]));
  check("/api/diagnostics timers: workspaces.sweep 5 s, workspaces.heartbeat 15 s, workspaces.ws-ping 15 s",
    Object.keys(listed).length === 3 && listed["workspaces.sweep"] === 5000 &&
      listed["workspaces.heartbeat"] === 15000 && listed["workspaces.ws-ping"] === 15000,
    JSON.stringify(timers.map((t) => [t.name, t.everyMs])));

  // 2) create pushes a delta + mkdirs the dir on disk
  const created = (await post(port, "/api/workspaces/create", { name: "Alpha", icon: "🅰️" })).json;
  const wid = created.workspace.id;
  const wdir = created.workspace.dir;
  check("create returns opaque id", typeof wid === "string" && wid.startsWith("ws_"));
  check("create mkdirs the dir on disk", fsSync.existsSync(wdir) && fsSync.statSync(wdir).isDirectory());
  check("dir is under WORKSPACES_DIR root", wdir.startsWith(h.wsRoot + path.sep));
  const d1 = await a.waitFor((m) => m.type === "delta" && m.workspace?.id === wid);
  check("create broadcasts a delta to the WS client", a.workspaces.has(wid));
  check("delta carries the new order", Array.isArray(d1.order) && d1.order.includes(wid));

  // 3) add-item + idempotent dedupe (identical type+ref => same item)
  const it1 = (await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "iframe",
    ref: { url: "http://localhost:3000" },
  })).json.item;
  const it1b = (await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "iframe",
    ref: { url: "http://localhost:3000" },
  })).json.item;
  check("add-item returns an opaque item id", it1.id.startsWith("it_"));
  check("identical add-item is idempotent (same id)", it1.id === it1b.id);
  await a.waitFor((m) => m.type === "delta" && m.workspace?.id === wid && m.workspace.items.length >= 1);
  check("workspace has exactly one item after dup add", a.workspaces.get(wid).items.length === 1);

  // 3b) rename-item — the manual window name (persisted as item.title). "" clears
  //     back to the derived name; keyed by itemId; idempotent; length-capped.
  const r1 = await post(port, "/api/workspaces/rename-item", { id: wid, itemId: it1.id, title: "My iframe" });
  check("rename-item returns the updated item", r1.ok && r1.json.item?.title === "My iframe");
  await a.waitFor(
    (m) => m.type === "delta" && m.workspace?.id === wid && m.workspace.items.some((i) => i.id === it1.id && i.title === "My iframe"),
  );
  check("rename delta carries the new title", a.workspaces.get(wid).items.find((i) => i.id === it1.id)?.title === "My iframe");
  const seqAfterRename = r1.json.stats.globalSeq;
  const r1noop = await post(port, "/api/workspaces/rename-item", { id: wid, itemId: it1.id, title: "My iframe" });
  check("rename-item is idempotent (no seq bump on unchanged title)", r1noop.json.stats.globalSeq === seqAfterRename);
  const rTrim = await post(port, "/api/workspaces/rename-item", { id: wid, itemId: it1.id, title: "   spaced   " });
  check("rename-item trims surrounding whitespace", rTrim.json.item?.title === "spaced");
  const rClear = await post(port, "/api/workspaces/rename-item", { id: wid, itemId: it1.id, title: "   " });
  check("whitespace-only title clears the override to ''", rClear.json.item?.title === "");
  const rBad = await post(port, "/api/workspaces/rename-item", { id: wid, itemId: "it_nope", title: "x" });
  check("rename of unknown itemId is 404 item_not_found (safe no-op)",
    refused(rBad, 404, "item_not_found", "no such workspace or item"), JSON.stringify(rBad));
  const rCap = await post(port, "/api/workspaces/rename-item", { id: wid, itemId: it1.id, title: "z".repeat(200) });
  check("rename-item caps the title at 120 chars", rCap.json.item?.title.length === 120);
  // Leave a durable title so restart-survival (below) can assert it persists.
  await post(port, "/api/workspaces/rename-item", { id: wid, itemId: it1.id, title: "Persisted name" });
  await a.waitFor(
    (m) => m.type === "delta" && m.workspace?.id === wid && m.workspace.items.some((i) => i.id === it1.id && i.title === "Persisted name"),
  );

  // 4) allowed-roots wall
  const tmpFile = path.join(h.wsRoot, "note.md");
  fsSync.writeFileSync(tmpFile, "# hi\n");
  const okFile = await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "file",
    ref: { path: tmpFile },
  });
  check("file ref inside allowed roots is accepted", okFile.ok && okFile.json.item?.type === "file");
  const badFile = await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "file",
    ref: { path: "/etc/passwd" },
  });
  check("file ref outside allowed roots is 403 path_not_allowed",
    refused(badFile, 403, "path_not_allowed", "Path outside allowed roots"), JSON.stringify(badFile));
  // The other refusals, each before it changes anything.
  const refusals = {
    "add-item, unknown workspace": [await post(port, "/api/workspaces/add-item", { id: "ws_nope", type: "iframe", ref: {} }),
      400, "workspace_not_found", "no such workspace or invalid item"],
    "add-item, unknown type": [await post(port, "/api/workspaces/add-item", { id: wid, type: "nope", ref: {} }),
      400, "invalid_item", "no such workspace or invalid item"],
    "add-item, non-string path": [await post(port, "/api/workspaces/add-item", { id: wid, type: "file", ref: { path: 42 } }),
      400, "invalid_path", "Invalid path"],
    "rename-item, unknown workspace": [await post(port, "/api/workspaces/rename-item", { id: "ws_nope", itemId: it1.id, title: "x" }),
      404, "workspace_not_found", "no such workspace or item"],
    "update, unknown workspace": [await post(port, "/api/workspaces/update", { id: "ws_nope", name: "x" }),
      404, "workspace_not_found", "no such workspace"],
    "duplicate, unknown workspace": [await post(port, "/api/workspaces/duplicate", { id: "ws_nope" }),
      404, "workspace_not_found", "no such workspace"],
    "create, non-string dir": [await post(port, "/api/workspaces/create", { name: "Bad dir", dir: 42 }),
      400, "invalid_path", "Invalid path"],
  };
  const wrong = Object.entries(refusals).filter(([, [res, ...want]]) => !refused(res, ...want));
  check("every other workspace refusal answers its status, code and text in the envelope", wrong.length === 0,
    JSON.stringify(wrong.map(([name, [res]]) => [name, res.status, res.json])));

  // 5) multi-tab convergence — a second tab sees the same state + future deltas
  const b = await connectWs(port);
  const snapB = await b.hello();
  check("second tab snapshot includes existing workspace", (snapB.workspaces || []).some((w) => w.id === wid));
  const created2 = (await post(port, "/api/workspaces/create", { name: "Beta" })).json;
  const wid2 = created2.workspace.id;
  await b.waitFor((m) => m.type === "delta" && m.workspace?.id === wid2);
  await a.waitFor((m) => m.type === "delta" && m.workspace?.id === wid2);
  check("both tabs converge on the new workspace", a.workspaces.has(wid2) && b.workspaces.has(wid2));

  // 6) reorder broadcasts to all tabs
  await post(port, "/api/workspaces/reorder", { order: [wid2, wid] });
  await a.waitFor((m) => (m.type === "reorder" || m.type === "delta") && m.order?.[0] === wid2);
  await b.waitFor((m) => (m.type === "reorder" || m.type === "delta") && m.order?.[0] === wid2);
  check("reorder converges across tabs", a.order[0] === wid2 && b.order[0] === wid2);

  // 7) detach != delete — removing a file item leaves the file on disk
  const fileItem = okFile.json.item;
  await post(port, "/api/workspaces/remove-item", { id: wid, itemId: fileItem.id });
  await a.waitFor(
    (m) => m.type === "delta" && m.workspace?.id === wid && !m.workspace.items.some((i) => i.id === fileItem.id),
  );
  check("remove-item detaches the reference", !a.workspaces.get(wid).items.some((i) => i.id === fileItem.id));
  check("remove-item NEVER deletes the file", fsSync.existsSync(tmpFile));

  // 7b) per-workspace home dir — unique BY CONSTRUCTION (keyed on the opaque id),
  //     so it never collides with ws.dir or across workspaces. Derived server-side;
  //     created only on create:true.
  const homeExpected = path.join(h.wsRoot, wid);
  const hdPeek = await post(port, "/api/workspaces/home-dir", { id: wid });
  check("home-dir derives <WORKSPACES_DIR>/<id>", hdPeek.ok && hdPeek.json.path === homeExpected);
  check("home-dir is distinct from ws.dir", hdPeek.json.path !== wdir);
  check(
    "home-dir default does NOT create the folder",
    hdPeek.json.exists === false && !fsSync.existsSync(homeExpected),
  );
  const hdMake = await post(port, "/api/workspaces/home-dir", { id: wid, create: true });
  check(
    "home-dir create:true mkdirs the folder",
    hdMake.json.exists === true &&
      fsSync.existsSync(homeExpected) &&
      fsSync.statSync(homeExpected).isDirectory(),
  );
  const hd2 = await post(port, "/api/workspaces/home-dir", { id: wid2 });
  check(
    "distinct workspaces get distinct home dirs",
    hd2.json.path === path.join(h.wsRoot, wid2) && hd2.json.path !== homeExpected,
  );
  const hdBad = await post(port, "/api/workspaces/home-dir", { id: "ws_nope" });
  check("home-dir for unknown workspace is 404 workspace_not_found",
    refused(hdBad, 404, "workspace_not_found", "no such workspace"), JSON.stringify(hdBad));

  // 7c) the "home" terminal target spawns a shell cwd'd in that folder (end to end).
  const homeTerm = await post(port, "/api/terminals", {
    workspaceId: wid,
    terminalTarget: { type: "home" },
    cols: 80,
    rows: 24,
  });
  check("home-target terminal spawns", homeTerm.ok && !!homeTerm.json.terminal?.id);
  check("home-target terminal cwd = workspace home dir", homeTerm.json.terminal?.cwd === homeExpected);

  // 8) reference-health fail-open — a vanished file => 'missing', item KEPT
  const reAdd = (await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "file",
    ref: { path: tmpFile },
  })).json.item;
  fsSync.rmSync(tmpFile);
  await post(port, "/api/workspaces/_test/sweep", {});
  await a.waitFor(
    (m) => m.type === "delta" && m.workspace?.id === wid && m.workspace.items.some((i) => i.id === reAdd.id && i.health === "missing"),
    3000,
  ).catch(() => {});
  const missingItem = a.workspaces.get(wid).items.find((i) => i.id === reAdd.id);
  check("vanished file ref marked 'missing'", missingItem?.health === "missing");
  check("missing ref is NEVER auto-removed (fail-open)", Boolean(missingItem));

  // 9) terminal ref liveness — a bogus terminal id => 'dead'
  const term = (await post(port, "/api/workspaces/add-item", {
    id: wid,
    type: "terminal",
    ref: { terminalId: "does-not-exist" },
  })).json.item;
  await post(port, "/api/workspaces/_test/sweep", {});
  await sleep(150);
  const termSnap = await getJson(port, "/api/workspaces");
  const termItem = termSnap.workspaces.find((w) => w.id === wid).items.find((i) => i.id === term.id);
  check("dead terminal ref marked 'dead'", termItem?.health === "dead");

  // 10) restart-survival — persisted state returns after a SIGTERM+boot
  await a.close();
  await b.close();
  await h.restart();
  const c = await connectWs(port);
  const snapC = await c.hello();
  const ids = (snapC.workspaces || []).map((w) => w.id);
  check("workspaces survive a restart", ids.includes(wid) && ids.includes(wid2));
  const survived = snapC.workspaces.find((w) => w.id === wid);
  check("items survive a restart", survived.items.some((i) => i.id === reAdd.id));
  check("manual window title survives a restart", survived.items.find((i) => i.id === it1.id)?.title === "Persisted name");
  check("order survives a restart", snapC.order[0] === wid2);

  // 11) delete = composition only (dir stays); deleteWithDir trashes the dir
  const beforeDir = survived.dir;
  await post(port, "/api/workspaces/delete", { id: wid });
  await c.waitFor((m) => m.type === "delta" && m.removed && m.id === wid);
  check("delete removes the entity", !c.workspaces.has(wid));
  check("delete (no withDir) KEEPS the dir on disk", fsSync.existsSync(beforeDir));

  const created3 = (await post(port, "/api/workspaces/create", { name: "Gamma" })).json;
  const dir3 = created3.workspace.dir;
  check("fresh dir exists before deleteWithDir", fsSync.existsSync(dir3));
  await post(port, "/api/workspaces/delete", { id: created3.workspace.id, withDir: true });
  await sleep(200);
  check("deleteWithDir removes the dir from its location", !fsSync.existsSync(dir3));

  // baseTerminalDir is a PATH validated against FILE_ROOTS (= os.tmpdir() here)
  // at update time, not just at spawn.
  const bdWs = (await post(port, "/api/workspaces/create", { name: "BaseDir" })).json.workspace.id;
  const insideDir = path.join(os.tmpdir(), "rv-basedir-inside"); // inside root, not yet created
  const okInside = await post(port, "/api/workspaces/update", { id: bdWs, baseTerminalDir: insideDir });
  check(
    "baseTerminalDir inside FILE_ROOTS (even not-yet-created) is accepted + resolved",
    okInside.ok && okInside.json.workspace?.baseTerminalDir === path.resolve(insideDir),
  );
  const outsideBd = await post(port, "/api/workspaces/update", { id: bdWs, baseTerminalDir: "/etc/nope" });
  check("baseTerminalDir outside FILE_ROOTS is rejected 403 path_not_allowed",
    refused(outsideBd, 403, "path_not_allowed", "Path outside allowed roots"), JSON.stringify(outsideBd));
  const afterReject = (await getJson(port, "/api/workspaces")).workspaces.find((w) => w.id === bdWs);
  check(
    "a rejected baseTerminalDir leaves the stored value unchanged",
    afterReject?.baseTerminalDir === path.resolve(insideDir),
  );
  const clearedBd = await post(port, "/api/workspaces/update", { id: bdWs, baseTerminalDir: "" });
  check(
    "empty baseTerminalDir clears the field",
    clearedBd.ok && clearedBd.json.workspace?.baseTerminalDir === "",
  );

  await c.close();

  // 12) a ticket terminal's cwd (phase 0 increment 0.8): the ticket's git
  // worktree only with SCRIPTORIUM_TICKET_WORKTREES=1, else the workspace's
  // base dir (here SCRIPTORIUM_DEFAULT_PROJECT_DIR: a fixture repo with one
  // worktree, for ENG-41). `git worktree list` prints realpaths (/private/var/…
  // on macOS), so FILE_ROOTS also names the temp dir's realpath and the
  // project dir is one.
  const tmpReal = fsSync.realpathSync(os.tmpdir());
  // Its terminals' daemons name it (--cwd, and HOME below): swept on any exit.
  repoFixture = fsSync.realpathSync(tmpDir("ws-repo", { reap: true }));
  const projectRepo = path.join(repoFixture, "app");
  const ticketTree = path.join(repoFixture, "ENG-41-fix");
  const git = (args) =>
    execFileSync("git", args, {
      stdio: "ignore",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  git(["init", "-q", projectRepo]);
  git(["-C", projectRepo, "-c", "user.name=Probe", "-c", "user.email=probe@example.invalid",
    "commit", "-q", "--allow-empty", "-m", "init"]);
  git(["-C", projectRepo, "worktree", "add", "-q", "-b", "ENG-41-fix", ticketTree]);
  const ticketEnv = {
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: projectRepo,
    REPORT_VIEWER_FILE_ROOTS: [os.tmpdir(), tmpReal].join(":"),
  };
  const ticketTerminalCwd = async (wsId, terminalTarget = { type: "ticket", identifier: "ENG-41" }) => {
    const spawned = await post(port, "/api/terminals", {
      workspaceId: wsId,
      terminalTarget,
      cols: 80,
      rows: 24,
    });
    const terminal = spawned.json?.terminal;
    if (terminal?.id) await h.deleteTerminal(terminal.id);
    return spawned.status === 201 && terminal?.cwd ? fsSync.realpathSync(terminal.cwd) : `${spawned.status}`;
  };
  await h.restart({ ...ticketEnv, SCRIPTORIUM_TICKET_WORKTREES: "" });
  const ticketWs = (await post(port, "/api/workspaces/create", {
    name: "Tickets",
    tickets: [{ identifier: "ENG-41" }],
  })).json.workspace.id;
  const offCwd = await ticketTerminalCwd(ticketWs);
  check("ticket terminal, TICKET_WORKTREES unset: starts in the base dir (the default project dir)", offCwd === projectRepo, offCwd);
  await h.restart({ ...ticketEnv, SCRIPTORIUM_TICKET_WORKTREES: "1" });
  const onCwd = await ticketTerminalCwd(ticketWs);
  check("ticket terminal, TICKET_WORKTREES=1: starts in the ticket's git worktree", onCwd === ticketTree, onCwd);
  // 3.5: "ticket" is a registered resolver (plugin-core.js); one the workspace
  // does not own, or a type nothing registered, answers null -> the base dir.
  const foreignCwd = await ticketTerminalCwd(ticketWs, { type: "ticket", identifier: "ENG-99" });
  const unknownCwd = await ticketTerminalCwd(ticketWs, { type: "no-such-target", identifier: "ENG-41" });
  check("terminal targets: a ticket the workspace lacks and an unregistered type start in the base dir",
    foreignCwd === projectRepo && unknownCwd === projectRepo, JSON.stringify({ foreignCwd, unknownCwd }));
  const setConfig = await getJson(port, "/api/config");
  check("/api/config.terminalTargets lists base, home, then the registered ticket resolver (3.5)",
    JSON.stringify(setConfig.terminalTargets) === JSON.stringify(["base", "home", "ticket"]),
    JSON.stringify(setConfig.terminalTargets));
  check("/api/config.defaultDir is SCRIPTORIUM_DEFAULT_PROJECT_DIR when it is set", setConfig.defaultDir === projectRepo,
    JSON.stringify({ defaultDir: setConfig.defaultDir }));
  // A resolver's dir outside the allowed roots (here the ticket's worktree,
  // a sibling of the one root, the project repo): the route checks the roots
  // and falls back to the base dir, never $HOME.
  await h.restart({ ...ticketEnv, REPORT_VIEWER_FILE_ROOTS: projectRepo, SCRIPTORIUM_TICKET_WORKTREES: "1" });
  const outsideCwd = await ticketTerminalCwd(ticketWs);
  check("terminal targets: a resolver's dir outside the allowed roots starts in the base dir, not $HOME",
    outsideCwd === projectRepo, outsideCwd);
  // Phase 1 increment 1.6: no SCRIPTORIUM_DEFAULT_PROJECT_DIR (the "" beats an
  // .env.local line) means the home dir is the default, and no repo to look
  // ticket worktrees up in. HOME is the fixture repo, so a spawn that still ran
  // that lookup against the home dir would land in ENG-41's worktree.
  await h.restart({ ...ticketEnv, SCRIPTORIUM_DEFAULT_PROJECT_DIR: "", SCRIPTORIUM_TICKET_WORKTREES: "1", HOME: projectRepo });
  const unsetCwd = await ticketTerminalCwd(ticketWs);
  check("ticket terminal, TICKET_WORKTREES=1, no default project dir: starts in the base dir (home), no worktree lookup",
    unsetCwd === projectRepo, unsetCwd);
  const unsetConfig = await getJson(port, "/api/config");
  check("/api/config.defaultDir falls back to the home dir without SCRIPTORIUM_DEFAULT_PROJECT_DIR",
    unsetConfig.defaultDir === projectRepo && unsetConfig.homeDir === projectRepo,
    JSON.stringify({ defaultDir: unsetConfig.defaultDir, homeDir: unsetConfig.homeDir }));

  // 13) a stranger's defaults (phase 0 increment 0.12): no WORKSPACES_DIR, no
  // FILE_ROOTS, no REPORTS_DIR (and no default project dir, 1.6). A new
  // workspace's dir and home folder land under this server's own state dir
  // (outside the checkout, so config.js defaultWorkspacesRoot picks it), the
  // default FILE_ROOTS admit that root (it is outside $HOME), and nothing
  // appears in the real home.
  await h.restart({
    REPORT_VIEWER_WORKSPACES_DIR: "",
    REPORT_VIEWER_FILE_ROOTS: "",
    REPORTS_DIR: "",
    SCRIPTORIUM_DEFAULT_PROJECT_DIR: "",
  });
  const strangerRoot = path.join(h.stateDir, "workspaces");
  const config = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
  check("defaults: workspacesRoot is <stateDir>/workspaces, and no reports root or watcher",
    config.features?.workspacesRoot === strangerRoot && config.features?.reportsRoot === null && config.features?.reportWatch === false,
    JSON.stringify({ workspacesRoot: config.features?.workspacesRoot, reportsRoot: config.features?.reportsRoot }));
  const stranger = await post(port, "/api/workspaces/create", { name: `Probe stranger ${process.pid}` });
  const strangerWs = stranger.json?.workspace;
  check("defaults: create lands under <stateDir>/workspaces (inside the default file roots)",
    stranger.ok && strangerWs?.dir?.startsWith(strangerRoot + path.sep) && fsSync.statSync(strangerWs.dir).isDirectory(),
    JSON.stringify({ status: stranger.status, dir: strangerWs?.dir }));
  const strangerHome = strangerWs ? await post(port, "/api/workspaces/home-dir", { id: strangerWs.id, create: true }) : null;
  check("defaults: the home folder is <stateDir>/workspaces/<id>, created there",
    strangerHome?.ok && strangerHome.json.path === path.join(strangerRoot, strangerWs.id) && strangerHome.json.exists === true,
    JSON.stringify(strangerHome?.json));
  // The workspaces root did not exist at boot, so the file wall must still hold
  // its realpath form (os.tmpdir() is /var/... -> /private/var/... on macOS):
  // a file in the fresh dir reads without a restart.
  const strangerFile = strangerWs ? path.join(strangerWs.dir, "notes.md") : null;
  if (strangerFile) fsSync.writeFileSync(strangerFile, "# stranger notes\n");
  const filesRoute = (route) => fetch(`${base(port)}${route}?path=${encodeURIComponent(route.endsWith("list") ? strangerWs.dir : strangerFile)}`);
  const strangerList = strangerFile ? await filesRoute("/api/files/list") : null;
  const strangerRead = strangerFile ? await filesRoute("/api/files/content") : null;
  check("defaults: /api/files/list and /content read the fresh workspace dir before any restart",
    strangerList?.status === 200 && strangerRead?.status === 200,
    JSON.stringify({ list: strangerList?.status, content: strangerRead?.status, realRoot: fsSync.realpathSync(strangerRoot) }));
  const realHome = os.homedir();
  const leaked = strangerWs
    ? [path.join(realHome, "scriptorium-workspaces")]
      .flatMap((root) => [path.join(root, path.basename(strangerWs.dir)), path.join(root, strangerWs.id)])
      .filter((candidate) => fsSync.existsSync(candidate))
    : ["(no workspace)"];
  check("defaults: nothing of it appears under the real home", leaked.length === 0, JSON.stringify(leaked));
} finally {
  await h.shutdown();
  if (repoFixture) fsSync.rmSync(repoFixture, { recursive: true, force: true });
}

finish("probe-workspaces");
