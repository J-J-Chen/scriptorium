// core/plugin-host.js — the FE plugin host's registries (phase 3 increment
// 3.4, docs/agents/plugins.md "The FE plugin host"). The shell asks these
// registries for what used to be hard-wired: the key ladder's pages
// (keyboard.js), the bare command keys (search.js), the service header's groups
// (service-navigation.js), the notification openers (notifications/transport.js)
// and the refresh-on-return entries (app.js). A plugin's client registers into
// them from activate(host) (plugin-loader.js); app.js registers Settings as
// owner "legacy" (Reviews moved into the pr-reviews plugin's client, 3.16).
//
// DOM-free at import and importing only core/api.js and core/keymap.js, both
// Node-loadable (core rule (c), and probe-fe-plugin-host loads it in Node): the
// clock, the timers, the logger, the error reporter, host.api and the key
// table are injected, and the top-bar chips are only recorded here (the loader
// mounts them).

import { apiFetch } from "./api.js";
import { createKeymap, keymap as pageKeymap, pluginBinding } from "./keymap.js";

// The bare keys core owns (keyboard.js, search.js, the leader): a binding of
// one is a conflict and never wins.
export const CORE_KEYS = Object.freeze([
  "c", "p", "b", "w", "t", "e", "q", "y", "u", "v",
  "d", "s", "i", "j", "k", "g", "G", "J", "K", "l",
  ",", "/", "Enter", "Escape", "Tab", "ArrowDown", "ArrowUp", "ArrowRight",
]);
export const REFRESH_FLOOR_MS = 3000;
export const PENDING_OPEN_BOUND_MS = 10000;
// plugin-loader.js's bound on one plugin's import + activate: past it the
// plugin fails (its registrations dropped) and the next one loads.
export const ACTIVATE_BOUND_MS = 5000;
export const OLD_SERVER_NOTICE = "restart the server to load integrations";
// The window event plugin-loader.js fires once every activate settled.
export const PLUGINS_READY_EVENT = "plugins:ready";

const isFn = (value) => typeof value === "function";
const isId = (value) => typeof value === "string" && value.trim() !== "";
const byOrder = (a, b) => a.order - b.order || a.seq - b.seq;

export function createPluginHost({
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
  log = (...args) => console.warn(...args),
  // A refresh-on-return entry that throws: rethrown on a microtask, so it
  // reaches the window's error listener (the watchdog's card) as it did when
  // the refreshes were inline, without stopping the entries after it.
  reportError = (error) => queueMicrotask(() => { throw error; }),
  // host.api (4.5a): core/api.js's apiFetch, so a plugin client calls its
  // routes without importing core (the scaffold's probe imports it in Node).
  api = apiFetch,
  // The key table keys.bind registers into (4.33): the page's host shares
  // core/keymap.js's one table with keyboard.js and search.js; a probe's host
  // gets a fresh one.
  keymap = createKeymap(),
} = {}) {
  let seq = 0;
  let version = 0;
  const conflicts = [];
  const notices = [];
  const pluginStatus = new Map(); // id -> {id, state, error, dropped?}
  const listeners = { chip: [], nav: [] };
  const revoked = new Set(); // owners whose registrations were dropped
  const thrown = []; // {kind, id, owner, error}: a plugin callback that threw

  const conflict = (kind, id, owner, why) => {
    const entry = { kind, id, owner, why };
    conflicts.push(entry);
    log(`[plugins] ${kind} ${JSON.stringify(id)} from ${owner}: ${why}`);
    return false;
  };
  const ownerOf = (owner) => (isId(owner) ? owner : "legacy");

  // A plugin's callback the shell runs on every keydown or link (a page's
  // isOpen/handleKey, a key's `when`, a link's match): one that throws is
  // reported once and answers `fallback` (declines), so the walk goes on to
  // the next rung, binding or link. Legacy entries stay bare: they throw as
  // they did when they were inline.
  const reported = new Set();
  function shield(entry, kind, name, fallback) {
    const fn = entry[name];
    if (entry.owner === "legacy" || !isFn(fn)) return fn;
    return (...args) => {
      try {
        return fn(...args);
      } catch (error) {
        const tag = `${kind}:${entry.owner}:${entry.id ?? entry.key ?? entry.seq}:${name}`;
        if (!reported.has(tag)) {
          reported.add(tag);
          thrown.push({ kind, id: entry.id ?? entry.key ?? null, owner: entry.owner, error: String(error?.message || error) });
          log(`[plugins] ${kind} ${JSON.stringify(entry.id ?? entry.key ?? null)} from ${entry.owner}: ${name}() threw; it now declines`);
          reportError(error);
        }
        return fallback;
      }
    };
  }

  // --- pages: the key ladder's rungs ----------------------------------------
  // {id, order, owner, title?, open?, close?, isOpen?, handleKey(event, ctx),
  // commandKey?(key, {shiftKey})}. keyboard.js merges them with its core rungs
  // by order and calls handleKey only while isOpen() (always when isOpen is
  // absent); a truthy return stops the ladder, a falsy one goes on to the next
  // rung. commandKey: search.js's handleCommandKey asks it first for every
  // command letter, whichever path the key came by (a page's rung, the file
  // picker's, a normal-mode terminal's), so an open page gives a core letter
  // its own verb (the requests view's b, y, u, v); same isOpen rule, by
  // order, the first truthy answer wins.
  const pages = [];
  const pagesApi = {
    register(spec, owner) {
      const who = ownerOf(owner ?? spec?.owner);
      if (!isId(spec?.id)) return conflict("page", spec?.id ?? null, who, "needs an id");
      if (!Number.isFinite(spec.order)) return conflict("page", spec.id, who, "needs a numeric order");
      if (!isFn(spec.handleKey)) return conflict("page", spec.id, who, "needs handleKey(event, ctx)");
      const taken = pages.find((page) => page.id === spec.id);
      if (taken) return conflict("page", spec.id, who, `already registered by ${taken.owner}; the first one wins`);
      const page = { ...spec, owner: who, seq: (seq += 1) };
      page.isOpen = shield(page, "page", "isOpen", false);
      page.handleKey = shield(page, "page", "handleKey", false);
      page.commandKey = shield(page, "page", "commandKey", false);
      pages.push(page);
      version += 1;
      return true;
    },
    list: () => [...pages].sort(byOrder),
    get: (id) => pages.find((page) => page.id === id) || null,
    isOpen(id) {
      const page = pages.find((entry) => entry.id === id);
      return Boolean(page && isFn(page.isOpen) && page.isOpen());
    },
    commandKey(key, ctx = {}) {
      for (const page of [...pages].sort(byOrder)) {
        if (!isFn(page.commandKey) || (isFn(page.isOpen) && !page.isOpen())) continue;
        if (page.commandKey(key, ctx)) return true;
      }
      return false;
    },
  };

  // The one walk keyboard.js does: its core rungs and the registered pages,
  // by order (a core rung first on a tie). Cached until either changes.
  let ladderCache = { core: null, version: -1, rungs: [] };
  function ladder(coreRungs) {
    if (ladderCache.core === coreRungs && ladderCache.version === version) return ladderCache.rungs;
    const core = coreRungs.map((rung, index) => ({ ...rung, core: true, seq: -coreRungs.length + index }));
    const rungs = [...core, ...pages].sort(byOrder);
    ladderCache = { core: coreRungs, version, rungs };
    return rungs;
  }

  // --- keys: the bare command keys ------------------------------------------
  // {key, when?, run(ctx), help?}, a row of the key table (core/keymap.js
  // pluginBinding: context "command", or "ask" for "?"). search.js's
  // handleCommandKey dispatches the "command" rows between its core letters;
  // keyboard.js asks match("?") with its own guards. First binding wins; a
  // core key, a second binding of a key or a row the table refuses (a
  // collision) is a conflict (logged, listed in status()). The spec's `when`
  // is the row's runtime gate (`gate`): the row's own `when` is the table's.
  const keys = () => keymap.list().filter((entry) => entry.source === "plugin");
  const keysApi = {
    bind(spec, owner) {
      const who = ownerOf(owner ?? spec?.owner);
      if (!isId(spec?.key)) return conflict("key", spec?.key ?? null, who, "needs a key");
      if (!isFn(spec.run)) return conflict("key", spec.key, who, "needs run()");
      if (CORE_KEYS.includes(spec.key)) return conflict("key", spec.key, who, "is a core key");
      // search.js lowercases a letter before match(), so "X" could never fire.
      if (spec.key.length === 1 && spec.key !== spec.key.toLowerCase()) {
        return conflict("key", spec.key, who, "is uppercase: bind the lowercase key and read ctx.shiftKey");
      }
      const taken = keys().find((binding) => binding.key === spec.key);
      if (taken) return conflict("key", spec.key, who, `already bound by ${taken.owner}; the first binding wins`);
      const named = { ...spec, owner: who, seq: (seq += 1) };
      const gate = shield(named, "key", "when", false);
      const added = keymap.register(pluginBinding({ ...named, gate }), who);
      if (!added.ok) return conflict("key", spec.key, who, added.why);
      return true;
    },
    match(key, ctx = {}) {
      const binding = keys().find((entry) => entry.key === key);
      if (!binding) return null;
      if (isFn(binding.gate) && !binding.gate(ctx)) return null;
      return binding;
    },
    list: () => keys(),
  };

  // --- chips: the top bar's #topBarChips slot --------------------------------
  // {id, order, build({createChip}) -> Element}. Recorded here; the loader
  // builds and mounts each one in order (onAdd).
  const chips = [];
  const chipsApi = {
    add(spec, owner) {
      const who = ownerOf(owner ?? spec?.owner);
      if (!isId(spec?.id)) return conflict("chip", spec?.id ?? null, who, "needs an id");
      if (!isFn(spec.build)) return conflict("chip", spec.id, who, "needs build()");
      if (chips.some((chip) => chip.id === spec.id)) return conflict("chip", spec.id, who, "already added; the first one wins");
      const entry = { ...spec, order: Number.isFinite(spec.order) ? spec.order : 1000, owner: who, seq: (seq += 1) };
      chips.push(entry);
      for (const fn of listeners.chip) fn(entry);
      return true;
    },
    list: () => [...chips].sort(byOrder),
    onAdd(fn) {
      listeners.chip.push(fn);
      for (const chip of [...chips].sort(byOrder)) fn(chip);
    },
  };

  // --- service header groups (service-navigation.js) -------------------------
  // {id, order, views: [{view, isOpen}], defaultView, open(lastView),
  // close({restoreFocus}), sync(service, view), leaveRestoresFocus?(),
  // afterOpen?(), wire?({openService, handleHeaderKeydown})}. A group without
  // views is closed by Back only (Requests).
  const navGroups = [];
  const navApi = {
    register(spec, owner) {
      const who = ownerOf(owner ?? spec?.owner);
      if (!isId(spec?.id)) return conflict("nav", spec?.id ?? null, who, "needs an id");
      if (!isFn(spec.close)) return conflict("nav", spec.id, who, "needs close()");
      if (navGroups.some((group) => group.id === spec.id)) return conflict("nav", spec.id, who, "already registered; the first one wins");
      const entry = { views: [], ...spec, order: Number.isFinite(spec.order) ? spec.order : 1000, owner: who, seq: (seq += 1) };
      navGroups.push(entry);
      for (const fn of listeners.nav) fn(entry);
      return true;
    },
    list: () => [...navGroups].sort(byOrder),
    get: (id) => navGroups.find((group) => group.id === id) || null,
    onAdd(fn) {
      listeners.nav.push(fn);
    },
  };

  // --- notification openers (notifications/transport.js) ---------------------
  // {source, parse(target) -> ref | null, open(ref) -> accepted,
  // openEntity?(entity) -> handled, openUrl?(url) -> Promise, label?}. parse null
  // consumes an #open= target; open false keeps it pending (retried as
  // before); openEntity is a toast click (handled false marks the card read);
  // openUrl opens a WAKE task's URL (wake.js; a rejection opens WAKE instead).
  // agent and wake stay in core.
  const openers = new Map();
  const CORE_SOURCES = new Set(["agent", "wake", "system"]);
  const openersApi = {
    register(spec, owner) {
      const who = ownerOf(owner ?? spec?.owner);
      if (!isId(spec?.source)) return conflict("opener", spec?.source ?? null, who, "needs a source");
      if (CORE_SOURCES.has(spec.source)) return conflict("opener", spec.source, who, "is a core source");
      if (!isFn(spec.open)) return conflict("opener", spec.source, who, "needs open()");
      if (openers.has(spec.source)) return conflict("opener", spec.source, who, `already opened by ${openers.get(spec.source).owner}; the first one wins`);
      openers.set(spec.source, {
        parse: (target) => target.slice(spec.source.length + 1) || null,
        ...spec,
        owner: who,
      });
      return true;
    },
    get: (source) => openers.get(source) || null,
    // "<source>:<rest>" -> {source, opener | null}; null for a target with no source.
    forTarget(target) {
      const text = String(target || "");
      const at = text.indexOf(":");
      if (at <= 0) return null;
      const source = text.slice(0, at);
      return { source, opener: openers.get(source) || null };
    },
  };

  // --- notification subscribers ----------------------------------------------
  const subscribers = new Map(); // source -> [{fn, owner}]
  const notificationsApi = {
    subscribe(source, fn, owner) {
      const who = ownerOf(owner);
      if (!isId(source) || !isFn(fn)) return conflict("subscribe", source ?? null, who, "needs a source and a function");
      if (!subscribers.has(source)) subscribers.set(source, []);
      subscribers.get(source).push({ fn, owner: who });
      return true;
    },
    // transport.js: every entity a snapshot or delta brings ({entity, removed, snapshot}).
    emit(entity, { removed = false, snapshot = false } = {}) {
      for (const { fn } of subscribers.get(entity?.source) || []) {
        try {
          fn({ entity, removed, snapshot });
        } catch (error) {
          reportError(error);
        }
      }
    },
  };

  // --- links: URL -> open -----------------------------------------------------
  // {match(url) | RegExp, open(url, ctx) -> handled}. First match wins.
  const links = [];
  const linksApi = {
    register(spec, owner) {
      const who = ownerOf(owner ?? spec?.owner);
      const match = spec?.match instanceof RegExp ? (url) => spec.match.test(url) : spec?.match;
      if (!isFn(match) || !isFn(spec?.open)) return conflict("link", null, who, "needs match and open()");
      const link = { ...spec, match, owner: who, seq: (seq += 1) };
      link.match = shield(link, "link", "match", false);
      links.push(link);
      return true;
    },
    find: (url) => links.find((link) => link.match(String(url || ""))) || null,
    open(url, ctx) {
      const link = linksApi.find(url);
      return Boolean(link && link.open(String(url), ctx));
    },
  };

  // --- refresh on return (app.js's focus/visibility handler) -----------------
  // Each entry has its own floor (default REFRESH_FLOOR_MS) and last-run time;
  // run() calls each due entry synchronously, in registration order.
  const refreshers = [];
  const refreshApi = {
    add(fn, { floorMs = REFRESH_FLOOR_MS, id = "", owner } = {}) {
      const who = ownerOf(owner);
      if (!isFn(fn)) return conflict("refreshOnReturn", id || null, who, "needs a function");
      refreshers.push({ fn, id, floorMs: Number.isFinite(floorMs) ? floorMs : REFRESH_FLOOR_MS, owner: who, lastAt: 0 });
      return true;
    },
    run(at = now()) {
      for (const entry of refreshers) {
        if (at - entry.lastAt < entry.floorMs) continue;
        entry.lastAt = at;
        try {
          entry.fn();
        } catch (error) {
          reportError(error);
        }
      }
    },
    list: () => refreshers.map(({ id, floorMs, owner }) => ({ id, floorMs, owner })),
  };

  // --- plain registries: workspaceConfig (workspaceconfig.js, 3.5); settings
  // (settings-page.js renders it, 2.10); terminalHeader has no consumer yet
  // (each move wires its own) ------------------------------------------------
  const plainRegistry = (kind) => {
    const entries = [];
    return {
      entries,
      register(spec, owner) {
        const who = ownerOf(owner ?? spec?.owner);
        if (!isId(spec?.id)) return conflict(kind, spec?.id ?? null, who, "needs an id");
        if (entries.some((entry) => entry.id === spec.id)) return conflict(kind, spec.id, who, "already registered; the first one wins");
        entries.push({ ...spec, order: Number.isFinite(spec.order) ? spec.order : 1000, owner: who, seq: (seq += 1) });
        return true;
      },
      list: () => [...entries].sort(byOrder),
    };
  };
  const workspaceConfig = plainRegistry("workspaceConfig");
  const settingsPanels = plainRegistry("settings");
  const terminalHeader = plainRegistry("terminalHeader");

  // --- services: what plugins share --------------------------------------------
  const services = new Map();
  const servicesApi = {
    provide(name, value, owner) {
      const who = ownerOf(owner);
      if (!isId(name)) return conflict("service", name ?? null, who, "needs a name");
      if (services.has(name)) return conflict("service", name, who, `already provided by ${services.get(name).owner}`);
      services.set(name, { value, owner: who });
      return true;
    },
    get: (name) => services.get(name)?.value,
  };

  // --- events: a plugin's push topic on the page's events socket (5.19) ---------
  // The topic is the plugin's id (its manifest's `events: true`; the server's
  // ctx.events.publish takes only that name). `subscribe` is js/events.js's
  // subscribeEventsTopic, which the loader hands forOwner only when
  // /api/config `eventsSocket` is true (core imports nothing). Each callback is
  // shielded (a throw is reported once, then ignored) and none runs once the
  // owner's registrations were dropped (the socket has no unsubscribe).
  const eventTopics = new Set();
  function subscribeTopic(handlers, who, subscribe) {
    if (who === "legacy" || !isFn(subscribe) || !isFn(handlers?.onFrame)) return false;
    if (eventTopics.has(who)) return conflict("events", who, who, "already subscribed");
    const guarded = (name) => {
      if (!isFn(handlers[name])) return undefined;
      const call = shield({ owner: who, id: who, [name]: handlers[name] }, "events", name, undefined);
      return (...args) => (revoked.has(who) ? undefined : call(...args));
    };
    const ok = subscribe(who, { onFrame: guarded("onFrame"), onLink: guarded("onLink"), onOffer: guarded("onOffer") }) === true;
    if (ok) eventTopics.add(who);
    return ok;
  }

  // --- the pending #open= target of a source with no opener ------------------
  // transport.js keeps such a target pending until plugins:ready (every
  // activate settled) or PENDING_OPEN_BOUND_MS after it first saw it, then
  // falls through. onRetry's callback runs at whichever comes first: at
  // markReady() when a target is waiting, or at the deadline.
  let ready = false;
  let waiting = null; // {target, deadline, timer}
  let retry = null;
  const pendingOpen = {
    onRetry(fn) {
      retry = isFn(fn) ? fn : null;
    },
    shouldWait(target) {
      if (ready) return false;
      if (waiting?.target !== target) {
        if (waiting?.timer != null) clearTimer(waiting.timer);
        const deadline = now() + PENDING_OPEN_BOUND_MS;
        const entry = { target, deadline, timer: null, expired: false };
        entry.timer = setTimer(() => {
          entry.timer = null;
          entry.expired = true;
          if (waiting === entry) retry?.();
        }, PENDING_OPEN_BOUND_MS);
        waiting = entry;
      }
      return !waiting.expired && now() < waiting.deadline;
    },
    isReady: () => ready,
  };

  // --- status (for 2.10's Settings list) ---------------------------------------
  function setPluginStatus(id, patch) {
    pluginStatus.set(id, { id, state: "loading", error: "", ...pluginStatus.get(id), ...patch });
  }
  function markReady() {
    if (ready) return;
    ready = true;
    const wasWaiting = waiting !== null && !waiting.expired;
    if (waiting?.timer != null) clearTimer(waiting.timer);
    waiting = null;
    if (wasWaiting) retry?.();
  }

  // A plugin whose activate failed: every entry it registered leaves every
  // registry, and its scoped host refuses anything it registers later (an
  // activate still running past its bound). Returns the count per registry.
  // The loader removes its mounted chips; DOM a nav group's wire() made stays.
  function dropOwner(owner) {
    const who = ownerOf(owner);
    if (who === "legacy") return {};
    revoked.add(who);
    const dropped = {};
    const prune = (name, list) => {
      const before = list.length;
      for (let i = list.length - 1; i >= 0; i -= 1) if (list[i].owner === who) list.splice(i, 1);
      if (list.length !== before) dropped[name] = before - list.length;
    };
    prune("pages", pages);
    const keysDropped = keymap.dropOwner(who);
    if (keysDropped) dropped.keys = keysDropped;
    prune("chips", chips);
    prune("nav", navGroups);
    prune("links", links);
    prune("refreshOnReturn", refreshers);
    prune("workspaceConfig", workspaceConfig.entries);
    prune("settings", settingsPanels.entries);
    prune("terminalHeader", terminalHeader.entries);
    for (const [source, list] of subscribers) {
      prune("subscribe", list);
      if (!list.length) subscribers.delete(source);
    }
    const pruneMap = (name, map) => {
      for (const [key, entry] of map) {
        if (entry.owner !== who) continue;
        map.delete(key);
        dropped[name] = (dropped[name] || 0) + 1;
      }
    };
    pruneMap("openers", openers);
    pruneMap("services", services);
    // Its topic stays subscribed (no unsubscribe); its callbacks are muted.
    if (eventTopics.has(who)) dropped.events = 1;
    version += 1;
    return dropped;
  }
  function status() {
    return {
      ready,
      plugins: [...pluginStatus.values()].map((entry) => ({ ...entry })),
      notices: [...notices],
      conflicts: conflicts.map((entry) => ({ ...entry })),
      thrown: thrown.map((entry) => ({ ...entry })),
    };
  }

  // The API activate(host) gets: every registration tagged with its owner.
  // `features` is the plugin's /api/config.plugins row's ({name: "on" | "off" |
  // "unavailable"}, 3.21), what its activate gates on: {} for legacy, a fixture
  // or a row without the field (an older server). `subscribeEvents` (5.19):
  // what host.events.subscribe registers through; without it (an older
  // server, legacy, a fixture) that answers false.
  function forOwner(owner, { features, subscribeEvents = null } = {}) {
    const who = ownerOf(owner);
    // After dropOwner(who): every registration is refused.
    const live = (kind, fn) => (...args) => (revoked.has(who) ? conflict(kind, null, who, "failed to load; its registrations were dropped") : fn(...args));
    const ownFeatures = Object.freeze(Object.fromEntries(
      Object.entries(features && typeof features === "object" ? features : {}).filter(([, state]) => typeof state === "string"),
    ));
    return Object.freeze({
      id: who,
      features: ownFeatures,
      pages: Object.freeze({ register: live("page", (spec) => pagesApi.register(spec, who)), isOpen: pagesApi.isOpen }),
      keys: Object.freeze({ bind: live("key", (spec) => keysApi.bind(spec, who)) }),
      topbar: Object.freeze({ addChip: live("chip", (spec) => chipsApi.add(spec, who)) }),
      nav: Object.freeze({ register: live("nav", (spec) => navApi.register(spec, who)) }),
      notifications: Object.freeze({
        subscribe: live("subscribe", (source, fn) => notificationsApi.subscribe(source, fn, who)),
        // onOpen(source, open) or onOpen(source, {parse, open, openEntity}).
        onOpen: live("opener", (source, spec) => openersApi.register(isFn(spec) ? { source, open: spec } : { ...spec, source }, who)),
      }),
      links: Object.freeze({ register: live("link", (spec) => linksApi.register(spec, who)) }),
      refreshOnReturn: live("refreshOnReturn", (fn, options = {}) => refreshApi.add(fn, { ...options, owner: who })),
      // addField (3.5's name; register is 3.4's): {id, order, setup?(ctx),
      // show(ctx), close?(ctx)}, run by workspaceconfig.js.
      workspaceConfig: Object.freeze({
        addField: live("workspaceConfig", (spec) => workspaceConfig.register(spec, who)),
        register: live("workspaceConfig", (spec) => workspaceConfig.register(spec, who)),
      }),
      settings: Object.freeze({ register: live("settings", (spec) => settingsPanels.register(spec, who)) }),
      terminalHeader: Object.freeze({ register: live("terminalHeader", (spec) => terminalHeader.register(spec, who)) }),
      services: Object.freeze({
        provide: live("service", (name, value) => servicesApi.provide(name, value, who)),
        get: servicesApi.get,
      }),
      // subscribe({onFrame, onLink?, onOffer?}) -> true once this plugin's
      // topic is registered (js/events.js's semantics); false: the caller
      // keeps its SSE stream.
      events: Object.freeze({
        subscribe: live("events", (handlers) => subscribeTopic(handlers, who, subscribeEvents)),
      }),
      log: (...args) => log(`[plugin:${who}]`, ...args),
      api,
    });
  }

  return {
    pages: pagesApi,
    ladder,
    keys: keysApi,
    chips: chipsApi,
    nav: navApi,
    openers: openersApi,
    notifications: notificationsApi,
    links: linksApi,
    refresh: refreshApi,
    workspaceConfig,
    settings: settingsPanels,
    terminalHeader,
    services: servicesApi,
    pendingOpen,
    forOwner,
    setPluginStatus,
    noteNotice: (text) => {
      if (isId(text) && !notices.includes(text)) notices.push(text);
    },
    markReady,
    dropOwner,
    status,
  };
}

// The page's one host: every shell module reads the same registries, and its
// keys land in the page's one key table.
export const pluginHost = createPluginHost({ keymap: pageKeymap });
