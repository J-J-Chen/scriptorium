// The core extension points and facades (phase 3 increment 3.5,
// docs/agents/plugins.md "Core facades"). Core keeps the registries; server.js
// registered its integration knowledge through them as owner "core" until each
// move took it (the cswap spawn env, summary field and account router 3.18; the
// last DND bells and WAKE reader, Gmail's and Calendar's, 3.10: it registers
// nothing there now), and each plugin gets a scoped view
// in its ctx (plugin-host.js
// makeContext). So a later move is a cut and paste: the registration leaves
// server.js for the plugin's register(ctx), and core never imports a plugin.
//
//   createPluginCore({manifests, now, logger, userActionTtlMs, userActionOpenMaxMs}) -> {
//     core,                 the facades as owner "core" (server.js registers here)
//     forPlugin({id, manifest}) -> the scoped facades a plugin's ctx carries
//     withdraw(id)          a failed plugin's registrations go (markFailed)
//     bind(deps)            late core handles (the stores, terminal functions)
//     userActions           mint(req, res, owner) / isLive(token, owner) / isOpen(token, owner) / assert
//     ...the core-side readers: dndSourceIds, activitySources, resolveTarget,
//     targetTypes, spawnEnv, summaryFields, emitActivity, emitClose,
//     emitReviewActivity, isReviewOwned, agents (the account router's three
//     calls), lookupTicket
//   }
//   createUserActions({now, ttlMs, openMaxMs}) -> the userAction token registry alone
//
// The userAction token: plugin-host.js's router.postJson mints one per request
// (after the 415 check): a frozen empty object, live from the request's start
// for USER_ACTION_TTL_MS and until its response is sent, bound to the plugin
// whose router took the request. terminals.write (and resumeAgent, which types
// a command) throws `user-action-required` without a live token of its own
// plugin, so only a user's click types: a timer, a stream event or an activity
// hook has no request and so no token. Core's own Continue (agent-continue.js)
// keeps its direct path. A click may also reserve a terminal id
// (terminals.reserveId) that a launch spawns with while the click's response
// is open, so slow reads before the spawn never outlive its token.
//
// Pure: imports nothing, no write, spawn, listen or timer at load.

export const USER_ACTION_TTL_MS = 30_000;
// The longest a click's request counts as open (isOpen) when its response is
// never sent: a terminals.reserveId reservation dies with it.
export const USER_ACTION_OPEN_MAX_MS = 5 * 60_000;
// Notification sources only core owns: a plugin may never register these.
export const CORE_NOTIFICATION_SOURCES = Object.freeze(["agent", "wake", "system", "test"]);
// The terminal targets POST /api/terminals resolves itself.
export const CORE_TERMINAL_TARGETS = Object.freeze(["base", "home"]);
const CORE = "core";
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const TERMINAL_PURPOSES = new Set(["review"]);
// Every key server.js's terminalSummary may set itself, the conditional ones
// included (review, hibernated, agentSupport, signalHealth): a plugin's summaryFields
// never sets one, even where core leaves it out (a plugin's `review: true`
// would take an agent terminal out of the FE's activity coloring). A new
// terminalSummary key joins this list; claudeAccount does not (the
// cswap-accounts plugin's summaryFields hook sets it since 3.18), nor do windowDescription and
// agentTitle (the window-descriptions plugin's hook sets them since 3.14).
export const CORE_SUMMARY_KEYS = Object.freeze([
  "id", "cwd", "shell", "shellIntegration", "createdAt", "exitedAt", "exitCode", "signal", "alive", "activity",
  "cols", "rows", "host", "hostPid", "readOnly", "hostProtocol", "review", "hibernated", "agentRecovery", "agentSupport",
  "signalHealth",
]);
// What terminals.spawn passes on to createTerminalSession (an id only from this
// plugin's reserveId).
const SPAWN_OPTS = ["cwd", "cols", "rows", "purpose", "initialAgentLaunch"];

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isThenable = (value) => value !== null && (typeof value === "object" || typeof value === "function")
  && typeof value.then === "function";
const errorText = (error) => String(error?.message || error);

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// A deep-frozen copy (plain data only): what a plugin reads of core state.
function frozenCopy(value) {
  if (value === null || typeof value !== "object") return value;
  let copy;
  try {
    copy = structuredClone(value);
  } catch {
    return null;
  }
  const freeze = (v) => {
    if (v && typeof v === "object" && !Object.isFrozen(v)) {
      Object.freeze(v);
      for (const key of Object.keys(v)) freeze(v[key]);
    }
    return v;
  };
  return freeze(copy);
}

function requireFunction(value, what) {
  if (typeof value !== "function") throw new TypeError(`${what} is not a function`);
}

// The sources a manifest declares: [{id, dndBell}] (validateManifest checks the shape).
function manifestSources(manifest) {
  const list = manifest?.notifications?.sources;
  return (Array.isArray(list) ? list : [])
    .filter((source) => isPlainObject(source) && typeof source.id === "string" && ID_RE.test(source.id))
    .map((source) => ({ id: source.id, dndBell: source.dndBell === true }));
}

export function createUserActions({ now = Date.now, ttlMs = USER_ACTION_TTL_MS, openMaxMs = USER_ACTION_OPEN_MAX_MS } = {}) {
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : USER_ACTION_TTL_MS;
  const openMax = Number.isFinite(openMaxMs) && openMaxMs > 0 ? openMaxMs : USER_ACTION_OPEN_MAX_MS;
  // token -> {owner, deadline, openUntil}: a WeakMap, so a token dies with its request.
  const live = new WeakMap();
  function mint(req, res, owner = null) {
    const token = Object.freeze(Object.create(null));
    const at = now();
    live.set(token, { owner, deadline: at + ttl, openUntil: at + openMax });
    if (req && typeof req === "object") {
      Object.defineProperty(req, "userAction", { value: token, enumerable: false, configurable: true, writable: false });
    }
    // Revoked once the handler's response is sent ("finish", not "close": a
    // client that hangs up mid-send must not cut a paste off before its Enter;
    // the deadline still bounds it).
    res?.once?.("finish", () => live.delete(token));
    return token;
  }
  // An expired entry stays (isOpen needs it until the response is sent; the
  // WeakMap frees it with the token).
  function isLive(token, owner) {
    const entry = token !== null && typeof token === "object" ? live.get(token) : undefined;
    if (!entry || now() > entry.deadline) return false;
    return owner === undefined || entry.owner === owner;
  }
  // The click's request is still in flight: minted, its response not yet sent
  // ("finish" deletes the entry), and at most openMaxMs old (a request that
  // never finishes). A terminals.reserveId reservation lives on it; it types
  // nothing by itself.
  function isOpen(token, owner) {
    const entry = token !== null && typeof token === "object" ? live.get(token) : undefined;
    if (!entry || now() > entry.openUntil) return false;
    return owner === undefined || entry.owner === owner;
  }
  function assert(token, owner) {
    if (!isLive(token, owner)) {
      throw codedError("user-action-required", "user-action-required: a terminal write needs a live userAction (a user's click, inside a router.postJson handler)");
    }
  }
  return Object.freeze({ mint, isLive, isOpen, assert, ttlMs: ttl });
}

export function createPluginCore({
  manifests = [], now = Date.now, logger = console, userActionTtlMs, userActionOpenMaxMs,
} = {}) {
  const userActions = createUserActions({ now, ttlMs: userActionTtlMs, openMaxMs: userActionOpenMaxMs });
  const manifestList = manifests.map((entry) => (isPlainObject(entry?.manifest) ? entry.manifest : entry)).filter(isPlainObject);
  let deps = {};
  const withdrawn = new Set();
  const reportedThrows = new Set();

  // Registries. Each entry carries its owner ("core" or a plugin id).
  const coreSources = []; // [{id, dndBell}] in registration order
  let dndIds = null; // frozen on first read
  const pluginSources = new Map(); // id -> owner
  const connectors = new Map(); // source -> owner
  const typeRules = new Map(); // type -> owner
  const activitySources = new Map(); // id -> {owner, read, extract, isActivityRef, getActivityTs}
  const ticketProviders = new Map(); // id -> {owner, lookup}
  const targetResolvers = new Map(); // type -> {owner, fn}
  const workspaceListeners = new Map(); // owner -> [unsubscribe]
  const spawnEnvHooks = []; // {owner, fn}
  const summaryFieldFns = []; // {owner, fn}
  const activityListeners = []; // {owner, fn}
  const closeListeners = []; // {owner, fn}
  const reviewOwnerFns = []; // {owner, fn}
  const reviewActivityListeners = []; // {owner, fn}
  const launchReservations = new Map(); // terminal id -> {owner, token}
  let accountRouter = null; // {owner, configDirForSession, routingStatus, backgroundLease}

  function warn(...args) {
    logger.warn?.(...args);
  }
  // A plugin callback that threw is reported once per owner and place.
  function reportThrow(owner, where, error) {
    const key = `${owner}:${where}`;
    if (reportedThrows.has(key)) return;
    reportedThrows.add(key);
    warn(`[plugins] ${owner}: ${where} threw (reported once):`, errorText(error));
  }
  function assertActive(owner) {
    if (owner !== CORE && withdrawn.has(owner)) throw codedError("plugin-inactive", `plugin ${owner} is no longer active`);
  }
  function need(name) {
    const value = deps[name];
    if (value == null) throw codedError("not-ready", `the ${name} facade is not bound yet`);
    return value;
  }
  const dropOwned = (list, owner) => {
    for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].owner === owner) list.splice(i, 1);
  };

  // --- Notifications ------------------------------------------------------
  function coreSourceIds() {
    return new Set([...CORE_NOTIFICATION_SOURCES, ...coreSources.map((source) => source.id)]);
  }
  // The DND list: core's bells, then every manifest's (enabled or not, so it
  // never shrinks while a plugin is off), deduplicated. Frozen at the first read.
  function dndSourceIds() {
    if (!dndIds) {
      const ids = [];
      const add = (id) => {
        if (!ids.includes(id)) ids.push(id);
      };
      for (const source of coreSources) if (source.dndBell) add(source.id);
      // A core-only id (agent, wake, system, test) never comes from a manifest:
      // validateManifest refuses one, and this keeps it out of the list anyway.
      for (const manifest of manifestList) {
        for (const source of manifestSources(manifest)) {
          if (source.dndBell && !CORE_NOTIFICATION_SOURCES.includes(source.id)) add(source.id);
        }
      }
      dndIds = Object.freeze(ids);
    }
    return dndIds;
  }
  function registerCoreSource({ id, dndBell = false } = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new TypeError(`registerSource: bad source id ${JSON.stringify(id)}`);
    if (dndIds) throw new Error(`registerSource: ${id} registered after the DND list was read`);
    if (coreSources.some((source) => source.id === id)) throw new Error(`registerSource: ${id} is already registered`);
    coreSources.push({ id, dndBell: dndBell === true });
  }
  // A plugin's source: declared in its own manifest, never core's, once.
  function pluginSource(owner, manifest, id, what) {
    if (typeof id !== "string" || !id) throw new TypeError(`${what}: a source needs an id`);
    if (coreSourceIds().has(id)) throw new Error(`${what}: ${id} is a core source`);
    const declared = manifestSources(manifest).find((source) => source.id === id);
    if (!declared) throw new Error(`${what}: ${id} is not in this plugin's notifications.sources`);
    return declared;
  }
  // An activity source, ticket provider or target type a plugin may claim: its
  // own id, `<id>-…`, or one of its manifest's notifications.sources.
  function assertOwnId(owner, manifest, id, what) {
    if (owner === CORE || id === owner || id.startsWith(`${owner}-`)) return;
    if (manifestSources(manifest).some((source) => source.id === id)) return;
    throw new Error(`${what}: ${id} is not this plugin's (its id, ${owner}-…, or a notifications.sources id)`);
  }
  function notificationsFor(owner, manifest) {
    const ownSource = (id, what) => {
      assertActive(owner);
      pluginSource(owner, manifest, id, what);
    };
    return Object.freeze({
      registerSource({ id, dndBell = false } = {}) {
        assertActive(owner);
        const declared = pluginSource(owner, manifest, id, "registerSource");
        if (declared.dndBell !== (dndBell === true)) {
          throw new Error(`registerSource: ${id}'s dndBell differs from the manifest's (${declared.dndBell})`);
        }
        if (pluginSources.has(id)) throw new Error(`registerSource: ${id} is already registered`);
        pluginSources.set(id, owner);
      },
      // The store's connector contract ({source, reconcileIntervalMs, reconcile,
      // probe?, markReadUpstream?, health}); false with the store off.
      registerConnector(connector) {
        assertActive(owner);
        const source = connector?.source;
        pluginSource(owner, manifest, source, "registerConnector");
        const store = deps.notificationStore;
        if (connectors.has(source) || store?.hasConnector?.(source)) {
          throw new Error(`registerConnector: ${source} already has a connector`);
        }
        connectors.set(source, owner);
        if (!store) return false;
        store.registerConnector(connector);
        return true;
      },
      // A type nobody holds yet: never one core's store already has (gcal's
      // event-reminder). A withdrawn plugin's rule stays with its entities (so
      // they still expire), and its type stays taken.
      registerTypeRule(type, rule) {
        assertActive(owner);
        if (typeof type !== "string" || !type) throw new TypeError("registerTypeRule: a type needs a name");
        const store = deps.notificationStore;
        if (typeRules.has(type) || store?.hasTypeRule?.(type)) throw new Error(`registerTypeRule: ${type} is already registered`);
        typeRules.set(type, owner);
        store?.registerTypeRule(type, rule || {});
      },
      // Its own sources only, and a partial's explicit id inside that source
      // (the store merges into whatever card an id names).
      ingest(source, partials) {
        ownSource(source, "ingest");
        const list = Array.isArray(partials) ? partials : partials ? [partials] : [];
        for (const partial of list) {
          if (partial?.id && !String(partial.id).startsWith(`${source}:`)) {
            throw new Error(`ingest: id ${JSON.stringify(String(partial.id))} is not in source ${source}`);
          }
        }
        return deps.notificationStore ? deps.notificationStore.ingest(source, list) : [];
      },
      resolve(entityId, reason) {
        const id = String(entityId || "");
        ownSource(id.split(":")[0], "resolve");
        deps.notificationStore?.resolve(id, reason);
      },
      // A frozen copy of one card of its own sources, or null (none, or the
      // store off): a connector reads a card's held state and ts (whatsapp's
      // reopen past a probe-resolved card).
      get(entityId) {
        const id = String(entityId || "");
        ownSource(id.split(":")[0], "get");
        return frozenCopy(deps.notificationStore?.get?.(id) ?? null);
      },
      dndState(source) {
        ownSource(source, "dndState");
        return frozenCopy(need("notifDndConfig").sourceDndState(source));
      },
    });
  }

  // --- Tasks (WAKE activity readers) ---------------------------------------
  function registerActivitySource(owner, manifest, id, spec = {}) {
    assertActive(owner);
    if (typeof id !== "string" || !ID_RE.test(id)) throw new TypeError(`registerActivitySource: bad id ${JSON.stringify(id)}`);
    if (id === "agent") throw new Error("registerActivitySource: agent is core's");
    assertOwnId(owner, manifest, id, "registerActivitySource");
    if (activitySources.has(id)) throw new Error(`registerActivitySource: ${id} is already registered`);
    if (!isPlainObject(spec)) throw new TypeError("registerActivitySource: the source is not an object");
    for (const key of ["read", "extract", "isActivityRef", "getActivityTs"]) {
      if (spec[key] !== undefined) requireFunction(spec[key], `registerActivitySource: ${key}`);
    }
    if (!(spec.read && spec.extract) && !spec.getActivityTs) {
      throw new Error("registerActivitySource: needs read + extract, or getActivityTs");
    }
    activitySources.set(id, Object.freeze({
      owner, read: spec.read, extract: spec.extract, isActivityRef: spec.isActivityRef, getActivityTs: spec.getActivityTs,
    }));
  }

  // --- Workspaces and terminal targets -------------------------------------
  function registerTicketProvider(owner, manifest, { id, lookup } = {}) {
    assertActive(owner);
    if (typeof id !== "string" || !ID_RE.test(id)) throw new TypeError(`registerTicketProvider: bad id ${JSON.stringify(id)}`);
    assertOwnId(owner, manifest, id, "registerTicketProvider");
    requireFunction(lookup, "registerTicketProvider: lookup");
    if (ticketProviders.has(id)) throw new Error(`registerTicketProvider: ${id} is already registered`);
    ticketProviders.set(id, { owner, lookup });
  }
  function registerTargetResolver(owner, manifest, type, fn) {
    assertActive(owner);
    if (typeof type !== "string" || !ID_RE.test(type)) throw new TypeError(`registerTargetResolver: bad type ${JSON.stringify(type)}`);
    if (CORE_TERMINAL_TARGETS.includes(type)) throw new Error(`registerTargetResolver: ${type} is core's`);
    const claimed = Array.isArray(manifest?.terminalTargets) && manifest.terminalTargets.includes(type);
    if (!claimed) assertOwnId(owner, manifest, type, "registerTargetResolver");
    requireFunction(fn, "registerTargetResolver: the resolver");
    if (targetResolvers.has(type)) throw new Error(`registerTargetResolver: ${type} is already registered`);
    targetResolvers.set(type, { owner, fn });
  }
  // The dir a registered target type names, or null (none, a throw, a promise,
  // or not a non-empty string): POST /api/terminals then uses the base dir, as
  // it does for a dir outside the allowed roots (it checks them first).
  function resolveTarget(type, workspace, target) {
    const entry = typeof type === "string" ? targetResolvers.get(type) : null;
    if (!entry) return null;
    let dir;
    try {
      dir = entry.fn(entry.owner === CORE ? workspace : frozenCopy(workspace), frozenCopy(target ?? {}));
    } catch (error) {
      reportThrow(entry.owner, `terminal target ${type}`, error);
      return null;
    }
    if (isThenable(dir)) {
      dir.then(undefined, () => {});
      reportThrow(entry.owner, `terminal target ${type}`, new Error("returned a promise (resolvers are synchronous)"));
      return null;
    }
    return typeof dir === "string" && dir ? dir : null;
  }
  function onWorkspaceChange(owner, fn) {
    assertActive(owner);
    requireFunction(fn, "workspaces.onChange");
    const store = need("workspaceStore");
    const unsubscribe = store.onChange((change) => {
      if (owner !== CORE && withdrawn.has(owner)) return;
      fn(owner === CORE ? change : frozenCopy(change));
    });
    if (!workspaceListeners.has(owner)) workspaceListeners.set(owner, []);
    workspaceListeners.get(owner).push(unsubscribe);
    return unsubscribe;
  }

  // --- Terminals ------------------------------------------------------------
  // A read-only, stable handle per session (the same object every time, so an
  // identity check across calls holds): plain fields only, never the pty. Each
  // read is a frozen copy of the field as it is now. agentResume, activity and
  // the two settle flags (aiSignalHold: a held Stop; aiWaitOrigin: what a
  // `waiting` waits on) are what the window-descriptions store reads (3.14);
  // `review` is core's isReviewTerminal (the purpose or a reviewOwners hook).
  // agentInvocationToken (the preexec's claim token) and hostProcessPid (the
  // ptyhost daemon: a liveness stamp's pid) are what the
  // cswap-accounts session service reads (3.18); busyEvidenceAt, idleEvidenceAt
  // and waitingAt are the Reviews turn evidence (3.15).
  const handles = new WeakMap();
  const HANDLE_FIELDS = ["id", "cwd", "shell", "createdAt", "exitedAt", "exitCode", "signal", "closed", "hibernatedAt",
    "host", "purpose", "cols", "rows", "agentResume", "activity", "aiSignalHold", "aiWaitOrigin", "agentInvocationToken",
    "busyEvidenceAt", "idleEvidenceAt", "waitingAt"];
  function handleFor(session) {
    if (!session || typeof session !== "object") return null;
    let handle = handles.get(session);
    if (handle) return handle;
    const props = {};
    for (const field of HANDLE_FIELDS) props[field] = { enumerable: true, get: () => frozenCopy(session[field] ?? null) };
    props.alive = { enumerable: true, get: () => !session.closed && !session.exitedAt };
    props.activityState = { enumerable: true, get: () => session.activity?.state ?? null };
    props.hostProcessPid = { enumerable: true, get: () => session.hostPid || session.ptyProcess?.pid || null };
    props.review = { enumerable: true, get: () => deps.terminals?.isReview?.(session) === true };
    handle = Object.freeze(Object.defineProperties(Object.create(null), props));
    handles.set(session, handle);
    return handle;
  }
  const sessionOf = (id) => (typeof id === "string" && id ? need("terminals").get(id) ?? null : null);

  async function readFrameOf(session) {
    if (!session || session.closed || session.exitedAt) return null;
    const screen = need("terminals").mirrorForRead(session);
    if (!screen) return null;
    // A read parked behind a viewer's first replay (item 10b) can miss text
    // typed meanwhile: any keystroke since the read began is reported.
    // Date.now(), not the injected clock: writeInput stamps shellInputAt with it.
    const readStartedAt = Date.now();
    if (!(await screen.readViewport())) return null;
    const read = screen.readFrame();
    return read ? { ...read, typedSinceRead: (Number(session.shellInputAt) || 0) >= readStartedAt } : null;
  }
  function addHook(list, owner, fn, what) {
    assertActive(owner);
    requireFunction(fn, what);
    list.push({ owner, fn });
  }
  // Merges every onSpawnEnv hook's output (string values, env-name keys; the
  // first hook to set a key keeps it). terminal-host.js drops a key its own
  // host env sets, so a hook never overrides core's.
  function spawnEnv(session) {
    const out = {};
    for (const { owner, fn } of spawnEnvHooks) {
      let env;
      try {
        env = fn(owner === CORE ? session : handleFor(session));
      } catch (error) {
        reportThrow(owner, "onSpawnEnv", error);
        continue;
      }
      if (!isPlainObject(env)) continue;
      for (const [key, value] of Object.entries(env)) {
        if (!ENV_NAME_RE.test(key) || typeof value !== "string") continue;
        if (Object.hasOwn(out, key)) {
          reportThrow(owner, `onSpawnEnv ${key}`, new Error("another hook already sets it"));
          continue;
        }
        out[key] = value;
      }
    }
    return out;
  }
  // The terminal summary's extra fields; `reserved` (the keys terminalSummary
  // sets ahead of them) are dropped, a plugin's CORE_SUMMARY_KEYS too, and the
  // first fn to set a key keeps it.
  function summaryFields(session, reserved = {}) {
    const out = {};
    for (const { owner, fn } of summaryFieldFns) {
      let fields;
      try {
        fields = fn(owner === CORE ? session : handleFor(session));
      } catch (error) {
        reportThrow(owner, "summaryFields", error);
        continue;
      }
      if (!isPlainObject(fields)) continue;
      for (const [key, value] of Object.entries(fields)) {
        if (Object.hasOwn(reserved, key) || Object.hasOwn(out, key)) continue;
        if (owner !== CORE && CORE_SUMMARY_KEYS.includes(key)) continue;
        out[key] = owner === CORE ? value : frozenCopy(value);
      }
    }
    return out;
  }
  // agent-activity's onAgentActivity (non-review edges only, synchronous, in
  // the /signal path: never awaited). A plugin listener's throw is reported
  // once; core's first throw is rethrown after every listener ran, so
  // agent-activity logs it as before.
  function emitActivity(session, state, previousState, options) {
    let coreError = null;
    for (const { owner, fn } of [...activityListeners]) {
      try {
        const out = fn(owner === CORE ? session : handleFor(session), state, previousState, owner === CORE ? options : frozenCopy(options ?? {}));
        if (isThenable(out)) out.then(undefined, (error) => reportThrow(owner, "onActivity", error));
      } catch (error) {
        if (owner === CORE) coreError ??= error;
        else reportThrow(owner, "onActivity", error);
      }
    }
    if (coreError) throw coreError;
  }
  // A closed terminal (terminal-host.js onSessionClosed), after core's own
  // cleanup: each listener gets its handle once; a throw is reported once.
  function emitClose(session) {
    for (const { owner, fn } of [...closeListeners]) {
      try {
        const out = fn(owner === CORE ? session : handleFor(session));
        if (isThenable(out)) out.then(undefined, (error) => reportThrow(owner, "onClose", error));
      } catch (error) {
        reportThrow(owner, "onClose", error);
      }
    }
  }
  function isReviewOwned(id) {
    for (const { owner, fn } of reviewOwnerFns) {
      try {
        if (fn(id) === true) return true;
      } catch (error) {
        reportThrow(owner, "reviewOwners", error);
      }
    }
    return false;
  }
  // Whether one owner's reviewOwners fns claim the terminal (a throw is false).
  function ownedBy(owner, id) {
    for (const entry of reviewOwnerFns) {
      if (entry.owner !== owner) continue;
      try {
        if (entry.fn(id) === true) return true;
      } catch (error) {
        reportThrow(owner, "reviewOwners", error);
      }
    }
    return false;
  }
  // agent-activity's onReviewActivity (review edges only, synchronous, in the
  // /signal path: never awaited): each listener whose owner's reviewOwners fns
  // claim the terminal gets its handle; a throw or rejection is reported once.
  function emitReviewActivity(session, state, previousState) {
    if (!session || typeof session.id !== "string") return;
    for (const { owner, fn } of [...reviewActivityListeners]) {
      if (!ownedBy(owner, session.id)) continue;
      try {
        const out = fn(owner === CORE ? session : handleFor(session), state, previousState);
        if (isThenable(out)) out.then(undefined, (error) => reportThrow(owner, "reviewOwners.onActivity", error));
      } catch (error) {
        reportThrow(owner, "reviewOwners.onActivity", error);
      }
    }
  }

  function terminalsFor(owner, manifest) {
    const own = owner === CORE;
    const active = () => assertActive(owner);
    return Object.freeze({
      get(id) {
        active();
        return handleFor(sessionOf(id));
      },
      // Every terminal id core holds now (closed ones leave at once).
      ids() {
        active();
        return [...need("terminals").ids()];
      },
      // The visible grid through mirrorForRead: {lines, rows, cursorRow,
      // cursorCol, alt, syncOutput}, or null (unseeded, version-blocked, gone).
      async read(id) {
        active();
        const read = await readFrameOf(sessionOf(id));
        return read ? frozenCopy(read.view) : null;
      },
      // 3.22's one consistent read: {view, frame, modes, typedSinceRead}, or
      // null (typedSinceRead: input was written since the read began).
      async readFrame(id) {
        active();
        return frozenCopy(await readFrameOf(sessionOf(id)));
      },
      // A fresh terminal id for this plugin's next spawn, reserved by a click (a
      // live userAction) and single use. The reservation lives while that click's
      // response is open (createUserActions isOpen), so the click's own agent
      // launch survives the reads it awaits first (Reviews: gh, its per-PR queue)
      // and nothing else can spawn with the id.
      reserveId(userAction) {
        active();
        if (!own) userActions.assert(userAction, owner);
        for (const [id, entry] of launchReservations) {
          if (!userActions.isOpen(entry.token, entry.owner)) launchReservations.delete(id);
        }
        const id = need("terminals").newId();
        if (!own) launchReservations.set(id, { owner, token: userAction });
        return id;
      },
      // cwd, cols, rows, purpose, initialAgentLaunch, and an id from reserveId;
      // a launch types an agent's prompt, so it needs the click's token or its
      // reservation.
      async spawn(opts = {}, userAction) {
        active();
        if (!isPlainObject(opts)) throw new TypeError("terminals.spawn: options must be an object");
        if (opts.purpose != null && !TERMINAL_PURPOSES.has(opts.purpose)) {
          throw new TypeError(`terminals.spawn: unknown purpose ${JSON.stringify(opts.purpose)}`);
        }
        let reserved = false;
        if (!own && opts.id !== undefined) {
          const entry = typeof opts.id === "string" ? launchReservations.get(opts.id) : undefined;
          if (!entry || entry.owner !== owner) {
            throw new TypeError("terminals.spawn: an id comes only from this plugin's terminals.reserveId()");
          }
          launchReservations.delete(opts.id); // single use
          if (!userActions.isOpen(entry.token, owner)) {
            throw codedError("user-action-required", "user-action-required: the click that reserved this terminal id has ended");
          }
          reserved = true;
        }
        if (!own && opts.initialAgentLaunch != null && !reserved) userActions.assert(userAction, owner);
        const picked = {};
        for (const key of SPAWN_OPTS) if (opts[key] !== undefined) picked[key] = opts[key];
        if (reserved) picked.id = opts.id;
        return handleFor(await need("terminals").create(own ? opts : picked));
      },
      async close(id) {
        active();
        if (!sessionOf(id)) return false;
        await need("terminals").close(id);
        return true;
      },
      // Review terminals only today (isReviewTerminal), as the Reviews deps.
      hibernate(id) {
        active();
        return need("terminals").hibernate(id);
      },
      canHibernate(id) {
        active();
        return need("terminals").canHibernate(id);
      },
      restore(id) {
        active();
        return need("terminals").restore(id);
      },
      // Types `codex resume …`, so it needs the click's token like write.
      async resumeAgent(id, userAction) {
        active();
        if (!own) userActions.assert(userAction, owner);
        const session = sessionOf(id);
        return need("terminals").resumeAgent(session);
      },
      processState(id) {
        active();
        return frozenCopy(need("terminals").processState(sessionOf(id)));
      },
      liveCwds() {
        active();
        return new Map(need("terminals").liveCwds());
      },
      summary(id) {
        active();
        const session = sessionOf(id);
        return session ? frozenCopy(need("terminals").summary(session)) : null;
      },
      summaryFields: (fn) => addHook(summaryFieldFns, owner, fn, "terminals.summaryFields"),
      onSpawnEnv: (fn) => addHook(spawnEnvHooks, owner, fn, "terminals.onSpawnEnv"),
      onActivity: (fn) => addHook(activityListeners, owner, fn, "terminals.onActivity"),
      onClose: (fn) => addHook(closeListeners, owner, fn, "terminals.onClose"),
      // The durable purpose flag (terminal-registry.js cleanTerminalPurpose:
      // "review" only), saved with the registry; false when nothing changed.
      markPurpose(id, purpose) {
        active();
        if (!TERMINAL_PURPOSES.has(purpose)) throw new TypeError(`markPurpose: unknown purpose ${JSON.stringify(purpose)}`);
        const session = sessionOf(id);
        if (!session || session.closed || session.purpose === purpose) return false;
        session.purpose = purpose;
        need("terminals").saveRegistry();
        return true;
      },
      // Only inside a router.postJson handler, with req.userAction: a timer, a
      // stream or an activity hook throws user-action-required.
      write(id, data, userAction) {
        active();
        if (!own) userActions.assert(userAction, owner);
        return need("terminals").writeInput(sessionOf(id), data);
      },
      registerTargetResolver: (type, fn) => registerTargetResolver(owner, manifest, type, fn),
    });
  }

  // --- Agents: the Claude account router -------------------------------------
  function registerAccountRouter(owner, router = {}) {
    assertActive(owner);
    if (accountRouter) throw new Error(`registerAccountRouter: ${accountRouter.owner} already registered one`);
    for (const key of ["configDirForSession", "routingStatus", "backgroundLease"]) {
      requireFunction(router[key], `registerAccountRouter: ${key}`);
    }
    accountRouter = { owner, ...router };
  }
  // A plugin router's throw reads as its fallback (reported once); core's
  // propagates as the direct call did.
  function routerCall(key, args, fallback) {
    const router = accountRouter;
    if (!router) return fallback();
    if (router.owner === CORE) return router[key](...args);
    try {
      return router[key](...args);
    } catch (error) {
      reportThrow(router.owner, `account router ${key}`, error);
      return fallback();
    }
  }
  const agents = Object.freeze({
    configDirForSession: (session) => routerCall("configDirForSession", [session], () => undefined),
    routingStatus: (id) => routerCall("routingStatus", [id], () => null) ?? null,
    backgroundLease: (request) => routerCall("backgroundLease", [request], () => ({ ok: false, reason: "accounts-disabled" })),
  });

  // --- The views ------------------------------------------------------------
  function facadesFor(owner, manifest) {
    return Object.freeze({
      notifications: owner === CORE
        ? Object.freeze({ registerSource: registerCoreSource })
        : notificationsFor(owner, manifest),
      tasks: Object.freeze({
        registerActivitySource: (id, spec) => registerActivitySource(owner, manifest, id, spec),
      }),
      workspaces: Object.freeze({
        registerTicketProvider: (provider) => registerTicketProvider(owner, manifest, provider),
        onChange: (fn) => onWorkspaceChange(owner, fn),
        get(id) {
          assertActive(owner);
          const workspace = need("workspaceStore").get(id);
          return owner === CORE ? workspace : frozenCopy(workspace);
        },
        // Every workspace, as get(id) answers each (3.13, the report watcher).
        list() {
          assertActive(owner);
          const workspaces = need("workspaceStore").list();
          return owner === CORE ? workspaces : frozenCopy(workspaces);
        },
        // A file window in a workspace (3.13): the store's addItem with
        // {type: "file", ref: {path}, title}, nothing else a plugin can add; the
        // store validates it and throws as it would for the HTTP command, and
        // the FE opens the path through the file API's roots wall.
        addFile(id, { path, title } = {}) {
          assertActive(owner);
          if (typeof path !== "string" || !path) throw new TypeError("workspaces.addFile needs a path");
          const out = need("workspaceStore").addItem(id, {
            type: "file", ref: { path }, ...(typeof title === "string" && title ? { title } : {}),
          });
          return owner === CORE ? out : frozenCopy(out);
        },
      }),
      terminals: terminalsFor(owner, manifest),
      agents: Object.freeze({
        registerAccountRouter: (router) => registerAccountRouter(owner, router),
      }),
      reviewOwners: Object.freeze({
        register: (fn) => addHook(reviewOwnerFns, owner, fn, "reviewOwners.register"),
        // Review-terminal activity edges (agent-activity's onReviewActivity:
        // synchronous, in the /signal path) for terminals this owner's fns claim.
        onActivity: (fn) => addHook(reviewActivityListeners, owner, fn, "reviewOwners.onActivity"),
        // Core's boot migration (server.js claimReviewTerminals) for the ids this
        // owner's fns claim: the purpose flag, agent cards, hot items.
        claim(ids) {
          assertActive(owner);
          const list = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && id && ownedBy(owner, id));
          return list.length
            ? frozenCopy(need("terminals").claimReview(list))
            : Object.freeze({ stamped: 0, hotDropped: false });
        },
      }),
    });
  }

  function forPlugin({ id, manifest } = {}) {
    if (typeof id !== "string" || !id || id === CORE) throw new TypeError(`forPlugin: bad plugin id ${JSON.stringify(id)}`);
    return facadesFor(id, manifest ?? {});
  }

  // markFailed: every registration the plugin made goes, and later ones throw.
  function withdraw(owner) {
    if (owner === CORE || typeof owner !== "string") return;
    withdrawn.add(owner);
    for (const [id, who] of pluginSources) if (who === owner) pluginSources.delete(id);
    for (const [source, who] of connectors) {
      if (who !== owner) continue;
      connectors.delete(source);
      deps.notificationStore?.unregisterConnector?.(source);
    }
    for (const [type, who] of typeRules) if (who === owner) typeRules.delete(type);
    for (const [id, entry] of activitySources) if (entry.owner === owner) activitySources.delete(id);
    for (const [id, entry] of ticketProviders) if (entry.owner === owner) ticketProviders.delete(id);
    for (const [type, entry] of targetResolvers) if (entry.owner === owner) targetResolvers.delete(type);
    for (const unsubscribe of workspaceListeners.get(owner) ?? []) {
      try {
        unsubscribe?.();
      } catch {
        /* the listener is gated on `withdrawn` anyway */
      }
    }
    workspaceListeners.delete(owner);
    dropOwned(spawnEnvHooks, owner);
    dropOwned(summaryFieldFns, owner);
    dropOwned(activityListeners, owner);
    dropOwned(closeListeners, owner);
    dropOwned(reviewOwnerFns, owner);
    dropOwned(reviewActivityListeners, owner);
    for (const [id, entry] of launchReservations) if (entry.owner === owner) launchReservations.delete(id);
    if (accountRouter?.owner === owner) accountRouter = null;
  }

  // Late core handles, merged (server.js binds them before registerAll):
  // notificationStore, notifDndConfig, workspaceStore, and terminals: {get,
  // ids, isReview, create, close, mirrorForRead, writeInput, hibernate,
  // canHibernate, restore, resumeAgent, processState, liveCwds, summary,
  // saveRegistry, newId, claimReview}.
  function bind(next = {}) {
    deps = { ...deps, ...next };
  }

  return Object.freeze({
    core: facadesFor(CORE, null),
    forPlugin,
    withdraw,
    bind,
    userActions,
    // Core-side readers.
    dndSourceIds,
    activitySources: () => new Map(activitySources),
    resolveTarget,
    targetTypes: () => [...CORE_TERMINAL_TARGETS, ...targetResolvers.keys()],
    spawnEnv,
    summaryFields,
    emitActivity,
    emitClose,
    emitReviewActivity,
    isReviewOwned,
    agents,
    ticketProviderIds: () => [...ticketProviders.keys()],
    lookupTicket(providerId, input) {
      const provider = ticketProviders.get(providerId);
      return provider ? provider.lookup(input) : null;
    },
    registered: () => ({
      sources: [...coreSources.map((source) => source.id), ...pluginSources.keys()],
      connectors: [...connectors.keys()],
      activitySources: [...activitySources.keys()],
      targetTypes: [...targetResolvers.keys()],
      ticketProviders: [...ticketProviders.keys()],
      typeRules: [...typeRules.keys()],
      spawnEnvHooks: spawnEnvHooks.length,
      summaryFields: summaryFieldFns.length,
      activityListeners: activityListeners.length,
      closeListeners: closeListeners.length,
      reviewOwners: reviewOwnerFns.length,
      reviewActivityListeners: reviewActivityListeners.length,
      launchReservations: launchReservations.size,
      accountRouter: accountRouter?.owner ?? null,
    }),
  });
}
