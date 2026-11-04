// Workspace store — the server-authoritative core (design docs/designs/WORKSPACES-DESIGN.md §4).
//
// One canonical entity per workspace, keyed by an opaque server-minted id. The
// store owns truth: composition ONLY (name/icon/color/dir + an ordered list of
// typed-reference items), a single global monotonic seq, apply-by-id idempotent
// commands, durable atomic JSON persistence, and a discover-only reference-health
// sweep. It is transport- and render-agnostic: subscribers (browser tabs) attach
// a `send` fn; the side-effecting bits (terminal liveness, path validation,
// move-to-trash) are injected (DI), so the store is unit-testable.
//
// Load-bearing invariants (design §9), enforced here so a caller can't break them:
//   * The store holds NO placement/layout — only what's in the workspace. All
//     geometry is device-local in the FE.
//   * Detach != delete: removeItem drops a reference only; delete() removes the
//     entity but NEVER the on-disk dir (deleteWithDir is a separate, explicit,
//     move-to-trash command).
//   * Opaque ids: workspace and item ids are minted here, never derived from a
//     path/terminal id, so re-pointing a ref can't orphan anything.
//   * The reference-health sweep is discover-only + fail-open: it marks an item
//     missing/dead, it NEVER removes it (only an explicit user removeItem does).
//   * Boot is silent: restore() loads persisted state without broadcasting; a
//     snapshot carries no side effects.
//   * The store is the SOLE writer of workspaces.json.
//   * Unknown keys a NEWER version wrote survive a load and save, at the top
//     level, per workspace and per item (state-files.js, phase 2 increment
//     2.1). Route bodies stay whitelisted: create/addItem/update never add a
//     key. Unknown item TYPES are still dropped at v1.

import fsSync from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { writeAtomicJson, createDebouncedSaver } from "./atomic-json.js";
import { loadStateFile, isPlainObject, quarantineStateFile, stateFileRow, toFiniteNumber } from "./state-files.js";
import { createChannelHub } from "./src/server/http/ws-channel.js";
import { intervalEvery } from "./src/server/core/lifecycle.js";

const DEFAULTS = {
  sweepMs: 5000, // reference-health cadence
  heartbeatMs: 15000, // server -> ws app-level keepalive
  connectionStaleMs: 45000, // drop a ws silent this long (half-open)
  saveDebounceMs: 1000,
};

const ITEM_TYPES = new Set(["file", "terminal", "iframe", "file-explorer"]);

// workspaces.json's version. A bump needs a loadStateFile migration.
const FILE_VERSION = stateFileRow("workspaces").version;
// The top-level keys this version writes; any other key is a newer version's
// and is written back as it was read.
const FILE_KEYS = ["version", "globalSeq", "order", "workspaces"];

// Only what restore cannot repair fails: a malformed `order` is rebuilt from
// createdSeq below, as it always was.
function validateFile(json) {
  if (!isPlainObject(json)) return "is not an object";
  if (json.workspaces !== undefined && !Array.isArray(json.workspaces)) return "workspaces is not a list";
  return true;
}

function mintId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function slugify(name) {
  const s = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "workspace";
}

export function createWorkspaceStore(opts = {}) {
  const stateDir = opts.stateDir;
  if (!stateDir) throw new Error("workspace store requires stateDir");
  const cfg = { ...DEFAULTS, ...(opts.config || {}) };
  const log = opts.logger || console;
  const now = opts.now || Date.now;
  // The store's intervals (5.26), workspaces.sweep and workspaces.heartbeat,
  // through every(name, ms, fn) -> cancel | null: server.js passes the
  // lifecycle registry's (unref'd, cleared by stopAll, listed in
  // /api/diagnostics); without one, intervalEvery's unref'd setInterval.
  const every = typeof opts.every === "function" ? opts.every : intervalEvery;
  // Echoed on `ready`/`shutdown` for the browser's restart detector.
  const bootId = typeof opts.bootId === "string" && opts.bootId ? opts.bootId : null;

  // Default root for auto-created workspace dirs. create() mkdir's here unless
  // an explicit (already-validated) dir is supplied (the migration adopt case).
  const workspacesRoot = opts.workspacesRoot
    ? path.resolve(opts.workspacesRoot)
    : path.join(stateDir, "workspace-dirs");
  // Injected (DI) — keep the store decoupled + testable:
  //  * assertPathAllowed(abs) -> abs | throws : the FILE_ROOTS wall (server.js).
  //  * terminalExists(id) -> bool : terminal-ref liveness for the health sweep.
  //  * moveToTrash(abs) -> Promise : deleteWithDir's safe removal (never rm -rf).
  const assertPathAllowed = opts.assertPathAllowed || ((p) => path.resolve(p));
  const terminalExists = opts.terminalExists || (() => true);
  const moveToTrash =
    opts.moveToTrash ||
    (async (p) => {
      // default: best-effort recursive remove (server injects a Trash mover).
      await fsSync.promises.rm(p, { recursive: true, force: true });
    });

  const REGISTRY_PATH = opts.registryPath || path.join(stateDir, "workspaces.json");
  // loadStateFile's backup dir (older files) and problem sink (corrupt or newer
  // files: server.js's state problem reporter turns them into system cards).
  const backupDir = opts.backupDir || path.join(stateDir, "backups");
  const onStateProblem = typeof opts.onStateProblem === "function" ? opts.onStateProblem : undefined;

  // --- state --------------------------------------------------------------
  const workspaces = new Map(); // id -> workspace entity
  let order = []; // ordered workspace ids (switcher order)
  let globalSeq = 0;
  // onChange listeners (phase 3 increment 3.5, plugin-core.js workspaces.onChange):
  // called after every delta broadcast, never during the silent restore.
  const changeListeners = new Set();
  // Connections (one WS per tab): the shared hub; this store answers hello and ping.
  const channel = createChannelHub({
    label: "workspace",
    log,
    now,
    onMessage: {
      hello: (conn) => safeSend(conn, snapshot()),
      ping: (conn) => safeSend(conn, { type: "pong", seq: globalSeq }),
    },
  });
  const { connections, safeSend } = channel; // connId -> conn
  let cancelSweep = null;
  let cancelHeartbeat = null;
  let started = false;
  let restoring = false;
  // A newer version's file: served from memory, never written (save() answers
  // true without writing, so the debounce does not retry).
  let readOnlyNewer = false;
  // The file's own top level as read, with this version's keys emptied: unknown
  // keys keep their values and their place when the file is written back.
  let rawTop = {};

  // ------------------------------------------------------------------------
  // Persistence (atomic temp+rename, debounced through createDebouncedSaver)
  // ------------------------------------------------------------------------
  // Synchronous and never throws: it runs from the saver's bare timer. false
  // re-arms the retry.
  function saveNow() {
    if (readOnlyNewer) return true;
    try {
      writeAtomicJson(REGISTRY_PATH, {
        ...rawTop,
        version: FILE_VERSION,
        globalSeq,
        order: orderedIds(),
        workspaces: orderedIds().map((id) => workspaces.get(id)),
      });
      return true;
    } catch (error) {
      log.warn?.("workspace store save failed:", error.message);
      return false;
    }
  }

  const saver = createDebouncedSaver({
    save: saveNow,
    debounceMs: cfg.saveDebounceMs,
    log,
    label: "workspace store",
  });
  const saveSoon = saver.saveSoon;

  function restore() {
    restoring = true;
    const loaded = loadStateFile(REGISTRY_PATH, {
      name: "workspaces",
      version: FILE_VERSION,
      validate: validateFile,
      defaults: () => null,
      backupDir,
      onProblem: onStateProblem,
      log,
    });
    readOnlyNewer = loaded.status === "newer";
    const data = loaded.data;
    rawTop = {};
    if (isPlainObject(data)) {
      rawTop = { ...data };
      for (const key of FILE_KEYS) if (key in rawTop) rawTop[key] = null;
    }
    try {
      if (Array.isArray(data?.workspaces)) {
        for (const w of data.workspaces) {
          if (w && typeof w.id === "string") workspaces.set(w.id, normalizeWorkspace(w));
        }
      }
      order = Array.isArray(data?.order) ? data.order.filter((id) => workspaces.has(id)) : [];
      globalSeq = toFiniteNumber(data?.globalSeq);
      // any workspace missing from `order` (older file / hand edit) appends in
      // createdSeq order so nothing silently vanishes from the switcher.
      const missing = [...workspaces.keys()].filter((id) => !order.includes(id));
      missing.sort((a, b) => (workspaces.get(a).createdSeq || 0) - (workspaces.get(b).createdSeq || 0));
      order.push(...missing);
      // seq floor: never go backward even if the file lied.
      for (const w of workspaces.values()) {
        globalSeq = Math.max(globalSeq, w.updatedSeq);
        for (const it of w.items) globalSeq = Math.max(globalSeq, it.addedSeq);
      }
    } catch (error) {
      // A file that parsed and validated but still cannot be applied: start
      // empty rather than crash the boot, and move a current-version file aside
      // (a newer one stays where it is, unwritten).
      workspaces.clear();
      order = [];
      globalSeq = 0;
      rawTop = {};
      if (!readOnlyNewer) {
        quarantineStateFile(REGISTRY_PATH, {
          name: "workspaces",
          log,
          onProblem: onStateProblem,
          detail: `could not be loaded (${error?.name || "Error"})`,
        });
      }
    } finally {
      restoring = false;
    }
  }

  // Associated Linear tickets (workspace metadata, not items). The load-bearing
  // trio is {identifier,title,url}; the rest is fail-open enrichment from the
  // Linear API. identifier is the dedupe key + drives the report watcher's
  // ticket->report-dir mapping (server.js). Malformed entries are dropped.
  function normalizeTicket(t) {
    if (!t || typeof t !== "object") return null;
    const identifier =
      typeof t.identifier === "string" ? t.identifier.trim().toUpperCase() : "";
    if (!identifier) return null;
    const str = (v) => (typeof v === "string" ? v : "");
    return {
      identifier,
      title: str(t.title),
      // The API's or the pasted URL; none without one (no built-in workspace).
      url: str(t.url),
      state: str(t.state),
      assignee: str(t.assignee),
      priority: str(t.priority),
      labels: Array.isArray(t.labels) ? t.labels.filter((l) => typeof l === "string") : [],
      source: t.source === "linear" ? "linear" : "local",
      fetchError: str(t.fetchError),
    };
  }

  // Disk only (restore): the known fields normalized, any other key kept as
  // written. Route bodies never reach this; create() builds its own literal.
  function normalizeWorkspace(w) {
    return {
      ...w,
      id: w.id,
      name: typeof w.name === "string" ? w.name : "",
      icon: typeof w.icon === "string" ? w.icon : "",
      color: typeof w.color === "string" ? w.color : "",
      dir: typeof w.dir === "string" ? w.dir : "",
      items: Array.isArray(w.items) ? w.items.map(normalizeItem).filter(Boolean) : [],
      // Associated tickets + the per-workspace auto-open-reports toggle.
      tickets: Array.isArray(w.tickets) ? w.tickets.map(normalizeTicket).filter(Boolean) : [],
      // Auto-open generated reports is ON by default (opt-out). Only fires once
      // the workspace has tickets, so a default-on workspace with none is inert.
      autoOpenReports: typeof w.autoOpenReports === "boolean" ? w.autoOpenReports : true,
      // cwd the "+" terminal button spawns in (empty = the server's default project
      // dir, SCRIPTORIUM_DEFAULT_PROJECT_DIR else $HOME, resolved server-side).
      baseTerminalDir: typeof w.baseTerminalDir === "string" ? w.baseTerminalDir : "",
      // Wall-clock metadata (not placement): the switcher groups + sorts by these.
      createdAt: typeof w.createdAt === "string" ? w.createdAt : "",
      updatedAt: typeof w.updatedAt === "string" ? w.updatedAt : "",
      createdSeq: toFiniteNumber(w.createdSeq),
      updatedSeq: toFiniteNumber(w.updatedSeq),
    };
  }

  function normalizeItem(it) {
    if (!it || !ITEM_TYPES.has(it.type)) return null;
    return {
      ...it,
      id: typeof it.id === "string" ? it.id : mintId("it"),
      type: it.type,
      ref: it.ref && typeof it.ref === "object" ? it.ref : {},
      title: typeof it.title === "string" ? it.title : "",
      health: typeof it.health === "string" ? it.health : "ok",
      addedSeq: toFiniteNumber(it.addedSeq),
    };
  }

  function orderedIds() {
    // canonical order, with any stragglers appended (defensive).
    const seen = new Set(order);
    const extra = [...workspaces.keys()].filter((id) => !seen.has(id));
    return [...order.filter((id) => workspaces.has(id)), ...extra];
  }

  // ------------------------------------------------------------------------
  // Delivery — single user, no routing criteria: every tab gets every workspace.
  // ------------------------------------------------------------------------
  function broadcastDelta(workspace, { removed = false } = {}) {
    if (restoring) return;
    const msg = { type: "delta", seq: workspace ? workspace.updatedSeq : globalSeq };
    if (removed) {
      msg.removed = true;
      msg.id = workspace.id;
    } else {
      msg.workspace = workspace;
    }
    msg.order = orderedIds();
    for (const conn of connections.values()) safeSend(conn, msg);
    if (changeListeners.size) {
      const change = removed ? { id: workspace.id, removed: true, workspace: null } : { id: workspace?.id ?? null, removed: false, workspace };
      for (const listener of [...changeListeners]) {
        try {
          listener(change);
        } catch (error) {
          log.warn?.("workspace change listener failed:", error?.message || error);
        }
      }
    }
  }

  function touch(workspace) {
    workspace.updatedSeq = ++globalSeq;
    workspace.updatedAt = new Date(now()).toISOString();
  }

  // ------------------------------------------------------------------------
  // Commands (idempotent where it matters; design §4)
  // ------------------------------------------------------------------------
  function ensureUniqueDir(name) {
    const base = slugify(name);
    fsSync.mkdirSync(workspacesRoot, { recursive: true });
    let candidate = path.join(workspacesRoot, base);
    let n = 2;
    while (fsSync.existsSync(candidate)) {
      candidate = path.join(workspacesRoot, `${base}-${n}`);
      n += 1;
      if (n > 9999) {
        candidate = path.join(workspacesRoot, `${base}-${mintId("").slice(1)}`);
        break;
      }
    }
    return candidate;
  }

  // create({name, icon, color, dir?, items?}). If `dir` is given it's adopted
  // (migration: the cwd live terminals already run in) after passing the roots
  // wall; otherwise a fresh dir is mkdir'd under workspacesRoot.
  function create(input = {}) {
    const id = mintId("ws");
    let dir;
    if (input.dir) {
      dir = assertPathAllowed(input.dir);
      fsSync.mkdirSync(dir, { recursive: true });
    } else {
      dir = ensureUniqueDir(input.name);
      assertPathAllowed(dir); // workspacesRoot must itself be inside the wall
      fsSync.mkdirSync(dir, { recursive: true });
    }
    // Restore/migration may carry the workspace's ORIGINAL timestamps so a
    // recreated space sorts by its real age (the switcher groups by updatedAt)
    // instead of bunching at "now". Validated; falls back to now(). Items added
    // inline below go through addItemInternal, which does NOT touch(), so a
    // restored stamp survives item insertion.
    const nowIso = new Date(now()).toISOString();
    const validIso = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v));
    const createdAt = validIso(input.createdAt) ? new Date(input.createdAt).toISOString() : nowIso;
    const updatedAt = validIso(input.updatedAt) ? new Date(input.updatedAt).toISOString() : createdAt;
    const workspace = {
      id,
      name: typeof input.name === "string" && input.name ? input.name : "Untitled",
      icon: typeof input.icon === "string" ? input.icon : "",
      color: typeof input.color === "string" ? input.color : "",
      dir,
      items: [],
      tickets: Array.isArray(input.tickets) ? input.tickets.map(normalizeTicket).filter(Boolean) : [],
      autoOpenReports: typeof input.autoOpenReports === "boolean" ? input.autoOpenReports : true,
      baseTerminalDir: typeof input.baseTerminalDir === "string" ? input.baseTerminalDir : "",
      createdAt,
      updatedAt,
      createdSeq: ++globalSeq,
      updatedSeq: globalSeq,
    };
    workspace.updatedSeq = workspace.createdSeq;
    workspaces.set(id, workspace);
    order.push(id);
    if (Array.isArray(input.items)) {
      for (const it of input.items) addItemInternal(workspace, it);
    }
    if (!restoring) broadcastDelta(workspace);
    saveSoon();
    return workspace;
  }

  function update(id, patch = {}) {
    const workspace = workspaces.get(id);
    if (!workspace) return null;
    let mutated = false;
    for (const key of ["name", "icon", "color"]) {
      if (patch[key] != null && patch[key] !== workspace[key]) {
        workspace[key] = String(patch[key]);
        mutated = true;
      }
    }
    // baseTerminalDir is a PATH, not free text: validate it against the
    // FILE_ROOTS wall (assertPathAllowed throws {status:403} for a path outside
    // the roots, {status:400} for a non-string/empty) instead of trusting the
    // body — the spawn only met the wall at spawn time, fail-open to $HOME. ""
    // clears it (spawn falls back to DEFAULT_PROJECT_DIR). assertPathAllowed is
    // path.resolve + root-prefix (no realpath), so a not-yet-created dir still
    // validates, matching the spawn's existingDirOr tolerance; the resolved abs
    // is stored so a repeat patch stays idempotent.
    if (patch.baseTerminalDir != null) {
      const next = String(patch.baseTerminalDir);
      if (next === "") {
        if (workspace.baseTerminalDir !== "") {
          workspace.baseTerminalDir = "";
          mutated = true;
        }
      } else {
        const abs = assertPathAllowed(next);
        if (abs !== workspace.baseTerminalDir) {
          workspace.baseTerminalDir = abs;
          mutated = true;
        }
      }
    }
    // Typed fields can't ride the string loop above. Each deep-compares so a
    // no-op patch stays idempotent (no touch/broadcast/save).
    if (
      typeof patch.autoOpenReports === "boolean" &&
      patch.autoOpenReports !== workspace.autoOpenReports
    ) {
      workspace.autoOpenReports = patch.autoOpenReports;
      mutated = true;
    }
    if (Array.isArray(patch.tickets)) {
      const next = patch.tickets.map(normalizeTicket).filter(Boolean);
      if (JSON.stringify(next) !== JSON.stringify(workspace.tickets)) {
        workspace.tickets = next;
        mutated = true;
      }
    }
    if (mutated) {
      touch(workspace);
      broadcastDelta(workspace);
      saveSoon();
    }
    return workspace;
  }

  function refKey(item) {
    return `${item.type}:${JSON.stringify(item.ref || {})}`;
  }

  function addItemInternal(workspace, input) {
    if (!input || !ITEM_TYPES.has(input.type)) return null;
    const ref = input.ref && typeof input.ref === "object" ? { ...input.ref } : {};
    // file refs must point inside the allowed roots; normalize to absolute.
    if (input.type === "file" && ref.path) {
      ref.path = assertPathAllowed(ref.path);
    }
    if (input.type === "file-explorer" && ref.rootPath) {
      ref.rootPath = assertPathAllowed(ref.rootPath);
    }
    const candidate = { type: input.type, ref };
    // idempotent add: an identical (type, ref) already present is returned as-is
    // so a retried POST doesn't double-insert. (M:N is ACROSS workspaces; within
    // one workspace a duplicate reference is meaningless.)
    const existing = workspace.items.find((it) => refKey(it) === refKey(candidate));
    if (existing) {
      if (input.title != null && input.title !== existing.title) existing.title = String(input.title);
      return existing;
    }
    const item = {
      id: mintId("it"),
      type: input.type,
      ref,
      title: typeof input.title === "string" ? input.title : "",
      health: "ok",
      addedSeq: ++globalSeq,
    };
    workspace.items.push(item);
    return item;
  }

  function addItem(id, input) {
    const workspace = workspaces.get(id);
    if (!workspace) return null;
    const item = addItemInternal(workspace, input);
    if (item) {
      touch(workspace);
      broadcastDelta(workspace);
      saveSoon();
    }
    return item;
  }

  function removeItem(id, itemId) {
    const workspace = workspaces.get(id);
    if (!workspace) return false;
    const before = workspace.items.length;
    workspace.items = workspace.items.filter((it) => it.id !== itemId);
    if (workspace.items.length === before) return false; // idempotent
    touch(workspace);
    broadcastDelta(workspace);
    saveSoon();
    return true;
  }

  // Set an item's display title (the manual window name). Empty-after-trim means
  // "no override" — the FE falls back to the derived title (cwd basename /
  // filename), so "" is the revert signal, not a separate command. Keyed by
  // itemId (not ref) so it's the general per-window rename surface. Mirrors
  // update()'s mutated-guard so a retried POST is a no-op (no touch/broadcast/save).
  function renameItem(id, itemId, title) {
    const workspace = workspaces.get(id);
    if (!workspace) return null;
    const item = workspace.items.find((it) => it.id === itemId);
    if (!item) return null; // unknown itemId = safe no-op
    const next = String(title ?? "").trim().slice(0, 120);
    if (next === item.title) return item; // idempotent
    item.title = next;
    touch(workspace);
    broadcastDelta(workspace);
    saveSoon();
    return item;
  }

  function reorderItems(id, itemIds) {
    const workspace = workspaces.get(id);
    if (!workspace || !Array.isArray(itemIds)) return false;
    const byId = new Map(workspace.items.map((it) => [it.id, it]));
    const reordered = itemIds.map((iid) => byId.get(iid)).filter(Boolean);
    // append any items the client omitted so nothing is lost.
    for (const it of workspace.items) if (!itemIds.includes(it.id)) reordered.push(it);
    workspace.items = reordered;
    touch(workspace);
    broadcastDelta(workspace);
    saveSoon();
    return true;
  }

  function reorderWorkspaces(ids) {
    if (!Array.isArray(ids)) return false;
    const known = ids.filter((id) => workspaces.has(id));
    const rest = orderedIds().filter((id) => !known.includes(id));
    order = [...known, ...rest];
    globalSeq += 1;
    if (!restoring) {
      const msg = { type: "reorder", seq: globalSeq, order: orderedIds() };
      for (const conn of connections.values()) safeSend(conn, msg);
    }
    saveSoon();
    return true;
  }

  function duplicate(id) {
    const src = workspaces.get(id);
    if (!src) return null;
    return create({
      name: `${src.name} copy`,
      icon: src.icon,
      color: src.color,
      tickets: src.tickets,
      autoOpenReports: src.autoOpenReports,
      baseTerminalDir: src.baseTerminalDir,
      items: src.items.map((it) => ({ type: it.type, ref: it.ref, title: it.title })),
    });
  }

  // delete() removes COMPOSITION ONLY — the on-disk dir is left untouched.
  function remove(id) {
    const workspace = workspaces.get(id);
    if (!workspace) return false;
    workspaces.delete(id);
    order = order.filter((wid) => wid !== id);
    globalSeq += 1;
    broadcastDelta(workspace, { removed: true });
    saveSoon();
    return true;
  }

  // deleteWithDir() is the explicit, separately-confirmed variant: it removes the
  // composition AND moves the dir to Trash (never rm -rf). Returns a promise.
  async function removeWithDir(id) {
    const workspace = workspaces.get(id);
    if (!workspace) return false;
    const dir = workspace.dir;
    remove(id);
    if (dir) {
      try {
        await moveToTrash(dir);
      } catch (error) {
        log.warn?.("workspace dir trash failed:", error.message);
      }
    }
    return true;
  }

  // ------------------------------------------------------------------------
  // Connections (one WS per tab). server.js wires the transport.
  // ------------------------------------------------------------------------
  function attachConnection({ send }) {
    const conn = channel.attach({ send });
    safeSend(conn, { type: "ready", seq: globalSeq, ...(bootId ? { bootId } : {}) });
    return conn;
  }

  function detachConnection(conn) {
    channel.detach(conn);
  }

  function snapshot() {
    return {
      type: "snapshot",
      baseSeq: globalSeq,
      order: orderedIds(),
      workspaces: orderedIds().map((id) => workspaces.get(id)),
    };
  }

  function handleConnectionMessage(conn, raw) {
    channel.handleConnectionMessage(conn, raw);
  }

  // ------------------------------------------------------------------------
  // Reference-health sweep — discover-only, fail-open (design §5/§9).
  // ------------------------------------------------------------------------
  function itemHealth(item) {
    try {
      if (item.type === "iframe") return "ok";
      if (item.type === "terminal") return terminalExists(item.ref?.terminalId) ? "ok" : "dead";
      if (item.type === "file") {
        return item.ref?.path && fsSync.existsSync(item.ref.path) ? "ok" : "missing";
      }
      if (item.type === "file-explorer") {
        return item.ref?.rootPath && fsSync.existsSync(item.ref.rootPath) ? "ok" : "missing";
      }
    } catch {
      return "ok"; // fail-open: a probe error never marks an item broken
    }
    return "ok";
  }

  function sweep() {
    const t = now();
    for (const workspace of workspaces.values()) {
      let changed = false;
      for (const item of workspace.items) {
        const health = itemHealth(item);
        if (health !== item.health) {
          item.health = health; // NEVER removed — only health changes
          changed = true;
        }
      }
      if (changed) {
        touch(workspace);
        broadcastDelta(workspace);
        saveSoon();
      }
    }
    // drop half-open sockets
    for (const conn of [...connections.values()]) {
      if (t - conn.lastSeen > cfg.connectionStaleMs) {
        try {
          conn.send({ type: "stale-close" });
        } catch {
          /* ignore */
        }
        connections.delete(conn.id);
      }
    }
  }

  // ------------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------------
  function start() {
    if (started) return;
    started = true;
    cancelSweep = every("workspaces.sweep", cfg.sweepMs, sweep);
    cancelHeartbeat = every("workspaces.heartbeat", cfg.heartbeatMs, () => {
      for (const conn of connections.values()) {
        safeSend(conn, { type: "heartbeat", seq: globalSeq, t: now() });
      }
    });
  }

  // Synchronous save of a pending debounced write; no-op when none is pending.
  // The server's exit path calls it after shutdown(): a mutation applied during
  // the shutdown drain must not be lost to the exit. A failed save leaves the
  // retry armed, so the next flush tries again.
  function flush() {
    if (!saver.pending) return { ok: true };
    return saver.flush();
  }

  function shutdown() {
    saver.flush();
    // No-ops once the registry's stopAll cleared them; the fallback's own clear.
    cancelSweep?.();
    cancelSweep = null;
    cancelHeartbeat?.();
    cancelHeartbeat = null;
    for (const conn of connections.values()) {
      try {
        conn.send({ type: "shutdown", ...(bootId ? { bootId } : {}) });
      } catch {
        /* ignore */
      }
    }
    connections.clear();
  }

  // load persisted state immediately (silent — no broadcast)
  restore();

  return {
    // lifecycle
    start,
    shutdown,
    flush,
    restore,
    // commands
    create,
    update,
    addItem,
    removeItem,
    renameItem,
    reorderItems,
    reorderWorkspaces,
    duplicate,
    delete: remove,
    deleteWithDir: removeWithDir,
    // connections
    attachConnection,
    detachConnection,
    handleConnectionMessage,
    snapshot,
    // fn({id, removed, workspace}) after each delta; returns the unsubscribe.
    onChange(fn) {
      if (typeof fn !== "function") throw new TypeError("onChange: not a function");
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },
    // introspection (HTTP fallback / tests)
    list: () => orderedIds().map((id) => workspaces.get(id)),
    get: (id) => workspaces.get(id) || null,
    stats: () => ({
      workspaces: workspaces.size,
      connections: connections.size,
      globalSeq,
    }),
    // testing seam
    _sweep: sweep,
  };
}
