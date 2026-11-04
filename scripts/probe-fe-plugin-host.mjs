#!/usr/bin/env node
// probe-fe-plugin-host.mjs — PURE unit for the FE plugin host's registries
// (public/js/core/plugin-host.js, phase 3 increment 3.4; docs/agents/plugins.md
// "The FE plugin host"). No server, no browser: the module imports only the
// import-free core/api.js and is DOM-free at import, so Node loads it as the
// browser does, with an injected
// clock, timers, logger and error reporter. It pins: the pages registry and the
// key ladder's merged order (a core rung first on a tie); pages.commandKey (an
// open page's verbs for core letters: asked by order while open, the first
// truthy answer wins, a plugin's throw declines); the key bindings
// (first wins, a core key or a second binding is a logged conflict listed in
// status(), `when`); chips, nav groups, links and services; the notification
// openers and subscribers; refresh-on-return floors (gcal's 250ms beside the
// 3000ms default, each entry its own); every registration's owner ("legacy"
// by default, the plugin's id through forOwner); a plugin's throwing page,
// `when` or link predicate declining (legacy ones throw); an uppercase key
// refused; dropOwner (a failed plugin's entries leave every registry, later
// ones refused); the pending #open= target of a source with no opener (waits
// until plugins:ready or its 10s bound, then falls through; the retry at
// markReady, once, or at the bound); the status() Settings reads; a
// plugin's host.features (its row's, 3.21); host.events (5.19: its own id as
// the topic, false without a subscriber, shielded and muted once dropped);
// the keys' rows in the key table (core/keymap.js, 4.33: the page's host
// shares its one table, a drop takes the rows out);
// and, source-level, that app.js registers what is not a plugin yet
// (Settings) as owner "legacy" in today's order, that search.js asks
// pages.commandKey before its core letters, and that the requests (3.17),
// linear (3.11), slack (3.21), google (3.10) and pr-reviews (3.16) plugins'
// clients register what app.js no longer does.
// Fictional ids only.
// Run: node scripts/probe-fe-plugin-host.mjs
import { readFileSync } from "node:fs";
import {
  CORE_KEYS,
  OLD_SERVER_NOTICE,
  PENDING_OPEN_BOUND_MS,
  PLUGINS_READY_EVENT,
  REFRESH_FLOOR_MS,
  createPluginHost,
  pluginHost,
} from "../public/js/core/plugin-host.js";
import { createKeymap, keymap as pageKeymap } from "../public/js/core/keymap.js";
import { check, finish } from "./probe-lib.mjs";

process.env.PROBE_QUIET ??= "1";

// A host on a fake clock and fake timers.
function makeHost() {
  const clock = { now: 1_000_000 };
  const timers = [];
  const logs = [];
  const errors = [];
  const host = createPluginHost({
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, at: clock.now + ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    },
    log: (...args) => logs.push(args.join(" ")),
    reportError: (error) => errors.push(String(error?.message || error)),
  });
  const advance = (ms) => {
    clock.now += ms;
    for (const timer of timers) {
      if (!timer.cleared && !timer.fired && timer.at <= clock.now) {
        timer.fired = true;
        timer.fn();
      }
    }
  };
  return { host, clock, timers, logs, errors, advance };
}

// --- module shape ---------------------------------------------------------------
check("the page's one host exists at import (no DOM needed)", typeof pluginHost?.pages?.register === "function");
check("constants: the 3000ms refresh floor, the 10s pending-open bound, the ready event, the old-server notice",
  REFRESH_FLOOR_MS === 3000 && PENDING_OPEN_BOUND_MS === 10000 && PLUGINS_READY_EVENT === "plugins:ready"
    && OLD_SERVER_NOTICE === "restart the server to load integrations");
check("core keys: the bare command letters and the router's own keys are reserved",
  ["c", "p", "b", "w", "t", "e", "q", "y", "u", "v", "j", "k", "g", "G", "i", "J", "K", ",", "/", "Enter", "Escape"].every((k) => CORE_KEYS.includes(k))
    && !["r", "m", "o", "z", "a", "?"].some((k) => CORE_KEYS.includes(k)));

// --- pages and the ladder ---------------------------------------------------------
{
  const { host, logs } = makeHost();
  const legacy = host.forOwner("legacy");
  const acme = host.forOwner("acme-notes");
  let open = false;
  check("pages: a valid page registers", legacy.pages.register({ id: "acme-page", order: 1200, handleKey: () => true, isOpen: () => open }) === true);
  legacy.pages.register({ id: "acme-early", order: 100, handleKey: () => false });
  acme.pages.register({ id: "acme-tie", order: 600, handleKey: () => true });
  check("pages: a second page with the same id is a conflict; the first wins",
    acme.pages.register({ id: "acme-page", order: 5, handleKey: () => false }) === false
      && host.pages.get("acme-page").order === 1200 && host.pages.get("acme-page").owner === "legacy"
      && logs.some((line) => line.includes('page "acme-page" from acme-notes: already registered by legacy')), logs.join(" | "));
  check("pages: no id, no numeric order, or no handleKey is refused",
    host.pages.register({ order: 1, handleKey: () => true }) === false
      && host.pages.register({ id: "x", order: "1", handleKey: () => true }) === false
      && host.pages.register({ id: "y", order: 1 }) === false);
  check("pages: isOpen asks the page's predicate; an unknown or predicate-less page is closed",
    host.pages.isOpen("acme-page") === false && (open = true) && host.pages.isOpen("acme-page") === true
      && host.pages.isOpen("acme-early") === false && host.pages.isOpen("nobody") === false);
  check("pages: owners are recorded (legacy, or the plugin's id)",
    host.pages.get("acme-tie").owner === "acme-notes" && host.pages.get("acme-early").owner === "legacy");
  const CORE = [
    { id: "core-zero", order: 0, handleKey: () => false },
    { id: "core-tie", order: 600, handleKey: () => false },
    { id: "core-late", order: 1100, handleKey: () => false },
  ];
  const ids = host.ladder(CORE).map((rung) => rung.id).join(",");
  check("ladder: core rungs and pages merge by order; a core rung first on a tie",
    ids === "core-zero,acme-early,core-tie,acme-tie,core-late,acme-page", ids);
  check("ladder: cached while nothing changes", host.ladder(CORE) === host.ladder(CORE));
  const before = host.ladder(CORE);
  legacy.pages.register({ id: "acme-mid", order: 700, handleKey: () => true });
  const after = host.ladder(CORE);
  check("ladder: a new page invalidates the cache and joins in order",
    after !== before && after.map((rung) => rung.id).indexOf("acme-mid") === 4, after.map((rung) => rung.id).join(","));
  check("ladder: core rungs are marked core, pages are not", after[0].core === true && !after.find((rung) => rung.id === "acme-page").core);
  check("owner: a registration through the bare host (no forOwner) is owner \"legacy\"",
    host.pages.register({ id: "acme-bare", order: 900, handleKey: () => false }) === true && host.pages.get("acme-bare").owner === "legacy"
      && host.refresh.add(() => {}, { id: "acme-bare" }) === true && host.refresh.list().at(-1).owner === "legacy");
}

// --- a plugin callback that throws declines; a legacy one throws as before ---------
{
  const { host, errors, logs } = makeHost();
  const acme = host.forOwner("acme-notes");
  const legacy = host.forOwner("legacy");
  let calls = 0;
  acme.pages.register({ id: "acme-broken", order: 50, isOpen: () => { calls += 1; throw new Error("isOpen threw on purpose"); }, handleKey: () => true });
  acme.pages.register({ id: "acme-loud", order: 60, handleKey: () => { throw new Error("handleKey threw on purpose"); } });
  legacy.pages.register({ id: "acme-legacy", order: 70, isOpen: () => { throw new Error("legacy threw"); }, handleKey: () => true });
  const handled = [];
  const CORE = [{ id: "core-after", order: 100, handleKey: () => handled.push("core-after") > 0 }];
  const walk = () => {
    for (const rung of host.ladder(CORE)) {
      if (rung.id === "acme-legacy") continue; // its throw is the caller's (below)
      if (rung.isOpen && !rung.isOpen()) continue;
      if (rung.handleKey({}, {})) return rung.id;
    }
    return null;
  };
  check("shield: a plugin page whose isOpen or handleKey throws is skipped; the core rung after it still runs",
    walk() === "core-after" && walk() === "core-after" && handled.length === 2, handled.join());
  check("shield: each throwing callback is reported once (not per keydown), listed in status().thrown",
    errors.filter((e) => e.endsWith("threw on purpose")).length === 2 && calls === 2
      && host.status().thrown.map((entry) => `${entry.kind}:${entry.id}:${entry.owner}`).join() === "page:acme-broken:acme-notes,page:acme-loud:acme-notes"
      && logs.some((line) => line.includes('page "acme-broken" from acme-notes: isOpen() threw')), `${errors.join()} | ${JSON.stringify(host.status().thrown)}`);
  check("shield: pages.isOpen of a throwing plugin page answers false", host.pages.isOpen("acme-broken") === false);
  let legacyThrew = false;
  try {
    host.pages.get("acme-legacy").isOpen();
  } catch {
    legacyThrew = true;
  }
  check("shield: a legacy page's throw is not caught (it reaches the window as when it was inline)", legacyThrew);
  acme.keys.bind({ key: "x", when: () => { throw new Error("when threw on purpose"); }, run() {} });
  acme.links.register({ match: () => { throw new Error("match threw on purpose"); }, open: () => true });
  acme.links.register({ match: /notes/, open: () => true });
  check("shield: a key whose `when` throws does not match; a link whose match throws is passed over for the next",
    host.keys.match("x") === null && host.links.open("https://notes.example.test/1") === true
      && errors.includes("when threw on purpose") && errors.includes("match threw on purpose"), errors.join());
}

// --- pages.commandKey: an open page's verbs for core letters (search.js asks it first) ---
{
  const { host, errors, logs } = makeHost();
  const legacy = host.forOwner("legacy");
  const acme = host.forOwner("acme-notes");
  const asked = [];
  let notesOpen = false;
  // Registered before the lower-order pages: the walk is by order, not registration.
  acme.pages.register({
    id: "acme-notes-page",
    order: 1600,
    isOpen: () => notesOpen,
    handleKey: () => true,
    commandKey(key, { shiftKey } = {}) {
      asked.push(`notes:${key}:${Boolean(shiftKey)}`);
      return key === "b" || (key === "y" && !shiftKey);
    },
  });
  legacy.pages.register({ id: "acme-board", order: 900, isOpen: () => true, handleKey: () => true, commandKey: (key) => asked.push(`board:${key}`) && key === "u" });
  // No isOpen: always asked (like handleKey).
  legacy.pages.register({ id: "acme-always", order: 2000, handleKey: () => true, commandKey: (key) => asked.push(`always:${key}`) && key === "v" });
  // No commandKey: skipped.
  legacy.pages.register({ id: "acme-plain", order: 100, handleKey: () => true });
  const ask = (key, ctx) => {
    asked.length = 0;
    const answer = ctx ? host.pages.commandKey(key, ctx) : host.pages.commandKey(key);
    return `${answer}|${asked.join()}`;
  };
  check("commandKey: nobody answers -> false; a closed page is not asked, an isOpen-less one is, a page without commandKey is skipped",
    ask("b") === "false|board:b,always:b", ask("b"));
  notesOpen = true;
  check("commandKey: an open page is asked, by order; the first truthy answer wins and a later page is not asked",
    ask("b") === "true|board:b,notes:b:false", ask("b"));
  check("commandKey: an earlier page's answer stops the walk before the later ones",
    ask("u") === "true|board:u", ask("u"));
  check("commandKey: the ctx reaches the page (Shift+Y declined there, so the walk goes on)",
    ask("y", { shiftKey: true }) === "false|board:y,notes:y:true,always:y" && ask("y") === "true|board:y,notes:y:false",
    `${ask("y", { shiftKey: true })} / ${ask("y")}`);
  check("commandKey: an isOpen-less page answers its own letter", ask("v") === "true|board:v,notes:v:false,always:v", ask("v"));

  acme.pages.register({ id: "acme-throws", order: 50, handleKey: () => true, commandKey: () => { throw new Error("commandKey threw on purpose"); } });
  check("commandKey: a plugin page's throw declines (the pages after it are still asked), reported once, listed in status().thrown",
    ask("u") === "true|board:u" && ask("u") === "true|board:u"
      && errors.filter((e) => e === "commandKey threw on purpose").length === 1
      && host.status().thrown.some((entry) => entry.kind === "page" && entry.id === "acme-throws" && entry.owner === "acme-notes")
      && logs.some((line) => line.includes('page "acme-throws" from acme-notes: commandKey() threw')),
    `${errors.join()} | ${JSON.stringify(host.status().thrown)}`);
  host.dropOwner("acme-notes");
  check("commandKey: a dropped plugin's pages are no longer asked", ask("b") === "false|board:b,always:b", ask("b"));

  const { host: bare } = makeHost();
  bare.forOwner("legacy").pages.register({ id: "acme-legacy-throws", order: 10, handleKey: () => true, commandKey: () => { throw new Error("legacy commandKey threw"); } });
  let legacyThrew = false;
  try {
    bare.pages.commandKey("b");
  } catch (error) {
    legacyThrew = error.message === "legacy commandKey threw";
  }
  check("commandKey: a legacy page's throw is not caught", legacyThrew);
  check("commandKey: with no pages, false", makeHost().host.pages.commandKey("b", { shiftKey: false }) === false);
}

// --- a failed plugin's registrations are dropped ----------------------------------
{
  const { host, logs } = makeHost();
  const legacy = host.forOwner("legacy");
  const acme = host.forOwner("acme-notes");
  legacy.pages.register({ id: "legacy-page", order: 10, handleKey: () => false });
  acme.pages.register({ id: "acme-page", order: 20, handleKey: () => true });
  acme.keys.bind({ key: "x", run() {} });
  acme.topbar.addChip({ id: "acme-chip", build: () => null });
  acme.nav.register({ id: "acme-nav", close() {} });
  acme.notifications.onOpen("acme-notes", () => true);
  acme.notifications.subscribe("acme-notes", () => {});
  acme.links.register({ match: /notes/, open: () => true });
  acme.refreshOnReturn(() => {}, { id: "acme" });
  acme.settings.register({ id: "acme-panel" });
  acme.workspaceConfig.addField({ id: "acme-field", show() {} });
  acme.services.provide("acme.notes", 1);
  const ladderBefore = host.ladder([]);
  const dropped = host.dropOwner("acme-notes");
  check("drop: every registry loses the failed plugin's entries, and says how many",
    JSON.stringify(dropped) === JSON.stringify({ pages: 1, keys: 1, chips: 1, nav: 1, links: 1, refreshOnReturn: 1, workspaceConfig: 1, settings: 1, subscribe: 1, openers: 1, services: 1 })
      && host.pages.get("acme-page") === null && host.keys.match("x") === null && host.chips.list().length === 0
      && host.nav.list().length === 0 && host.openers.get("acme-notes") === null && host.links.find("notes") === null
      && host.refresh.list().length === 0 && host.settings.list().length === 0 && host.workspaceConfig.list().length === 0
      && host.services.get("acme.notes") === undefined,
    JSON.stringify(dropped));
  check("drop: the ladder is rebuilt without it; legacy entries stay",
    host.ladder([]) !== ladderBefore && host.ladder([]).map((rung) => rung.id).join() === "legacy-page");
  check("drop: a registration after the drop (an activate past its bound) is refused and logged",
    acme.pages.register({ id: "acme-late", order: 5, handleKey: () => true }) === false && host.pages.get("acme-late") === null
      && logs.some((line) => line.includes("from acme-notes: failed to load")));
  check("drop: legacy is never dropped", JSON.stringify(host.dropOwner("legacy")) === "{}" && host.pages.get("legacy-page") !== null);
}

// --- keys ---------------------------------------------------------------------------
{
  const { host, logs } = makeHost();
  const legacy = host.forOwner("legacy");
  const acme = host.forOwner("acme-notes");
  const ran = [];
  check("keys: a free letter binds", legacy.keys.bind({ key: "m", run: () => ran.push("legacy-m"), help: "Messages" }) === true);
  check("keys: a second binding of the key is a conflict; the first binding wins",
    acme.keys.bind({ key: "m", run: () => ran.push("acme-m") }) === false
      && host.keys.match("m").owner === "legacy" && logs.some((line) => line.includes('key "m" from acme-notes: already bound by legacy; the first binding wins')));
  check("keys: a core key is a conflict and never binds", acme.keys.bind({ key: "q", run: () => ran.push("acme-q") }) === false
    && host.keys.match("q") === null && logs.some((line) => line.includes('key "q" from acme-notes: is a core key')));
  check("keys: so are the leader, Enter and Escape",
    ["," , "Enter", "Escape", "/"].every((key) => acme.keys.bind({ key, run() {} }) === false));
  check("keys: a binding needs run()", acme.keys.bind({ key: "x" }) === false);
  acme.keys.bind({ key: "x", when: ({ shiftKey }) => shiftKey, run: (ctx) => ran.push(`acme-x:${ctx.shiftKey}`) });
  check("keys: `when` gates the match", host.keys.match("x", { shiftKey: false }) === null && host.keys.match("x", { shiftKey: true })?.owner === "acme-notes");
  host.keys.match("m").run({});
  host.keys.match("x", { shiftKey: true }).run({ shiftKey: true });
  check("keys: run gets the ctx", ran.join() === "legacy-m,acme-x:true", ran.join());
  const conflicts = host.status().conflicts;
  check("keys: every conflict is listed in status() for Settings, with kind, key and owner",
    conflicts.filter((entry) => entry.kind === "key").length === 7
      && conflicts.some((entry) => entry.kind === "key" && entry.id === "m" && entry.owner === "acme-notes"), JSON.stringify(conflicts));
  check("keys: list() keeps registration order", host.keys.list().map((binding) => binding.key).join() === "m,x");
  check("keys: an uppercase letter is a conflict (search.js lowercases before match: it could never fire)",
    acme.keys.bind({ key: "X", run() {} }) === false && host.keys.match("X") === null
      && logs.some((line) => line.includes('key "X" from acme-notes: is uppercase: bind the lowercase key and read ctx.shiftKey')));
}

// --- keys are rows of the key table (4.33, core/keymap.js) ---------------------------
{
  const table = createKeymap();
  const host = createPluginHost({ keymap: table, log: () => {} });
  const acme = host.forOwner("acme-notes");
  acme.keys.bind({ key: "x", help: "Notes", run() {} });
  acme.keys.bind({ key: "?", help: "Ask notes", run() {} });
  const rows = table.list().filter((entry) => entry.owner === "acme-notes");
  check("keys: a binding is a row of the host's key table (a command letter; ? the ask context), its help the row's description",
    rows.map((entry) => `${entry.id}@${entry.when.context}:${entry.description}`).join() === "acme-notes:x@command:Notes,acme-notes:?@ask:Ask notes"
      && host.keys.match("x") === rows[0], rows.map((entry) => entry.id).join());
  check("keys: dropOwner takes its rows out of the table", host.dropOwner("acme-notes").keys === 2 && !table.list().some((entry) => entry.owner === "acme-notes"));
  const before = pageKeymap.list().length;
  pluginHost.forOwner("acme-probe").keys.bind({ key: "x", run() {} });
  check("keys: the page's host binds into core/keymap.js's one table (the one keyboard.js, search.js and the help read)",
    pageKeymap.list().length === before + 1 && pageKeymap.list().at(-1).id === "acme-probe:x" && pluginHost.keys.match("x")?.owner === "acme-probe");
  pluginHost.dropOwner("acme-probe");
}

// --- chips, nav groups, links, services, the empty registries --------------------
{
  const { host } = makeHost();
  const acme = host.forOwner("acme-notes");
  acme.topbar.addChip({ id: "acme-b", order: 20, build: () => null });
  acme.topbar.addChip({ id: "acme-a", order: 10, build: () => null });
  const seen = [];
  host.chips.onAdd((chip) => seen.push(chip.id));
  acme.topbar.addChip({ id: "acme-c", order: 5, build: () => null });
  check("chips: onAdd replays the chips so far in order, then each new one",
    seen.join() === "acme-a,acme-b,acme-c" && host.chips.list().map((chip) => chip.id).join() === "acme-c,acme-a,acme-b", seen.join());
  check("chips: a duplicate id or no build() is refused", acme.topbar.addChip({ id: "acme-a", build: () => null }) === false
    && acme.topbar.addChip({ id: "acme-d" }) === false);
  check("chips: owner recorded", host.chips.list()[0].owner === "acme-notes");

  const legacy = host.forOwner("legacy");
  const navSeen = [];
  host.nav.onAdd((group) => navSeen.push(group.id));
  legacy.nav.register({ id: "acme-reviews", order: 300, views: [{ view: "r", isOpen: () => false }], close() {} });
  legacy.nav.register({ id: "acme-slack", order: 100, views: [], close() {} });
  legacy.nav.register({ id: "acme-requests", order: 250, close() {} });
  check("nav: groups list by order, a group without views gets []",
    host.nav.list().map((group) => group.id).join() === "acme-slack,acme-requests,acme-reviews"
      && Array.isArray(host.nav.get("acme-requests").views) && host.nav.get("acme-requests").views.length === 0);
  check("nav: onAdd sees each new group", navSeen.join() === "acme-reviews,acme-slack,acme-requests");
  check("nav: a group needs close(); a duplicate id is refused",
    legacy.nav.register({ id: "acme-x" }) === false && legacy.nav.register({ id: "acme-slack", close() {} }) === false);

  acme.links.register({ match: /^https:\/\/notes\.example\.test\//, open: (url) => url.endsWith("/1") });
  acme.links.register({ match: (url) => url.includes("example.test"), open: () => true });
  check("links: the first match wins; open answers whether it handled the URL",
    host.links.find("https://notes.example.test/1").owner === "acme-notes"
      && host.links.open("https://notes.example.test/1") === true
      && host.links.open("https://notes.example.test/2") === false
      && host.links.open("https://other.example.test/") === true
      && host.links.open("https://nowhere.test/") === false);
  check("links: match and open() are required", acme.links.register({ match: /x/ }) === false);

  check("services: provide once, get anywhere; a second provide of a name is refused",
    acme.services.provide("acme.notes", 42) === true && legacy.services.provide("acme.notes", 1) === false
      && legacy.services.get("acme.notes") === 42 && host.services.get("nothing") === undefined);
  check("workspaceConfig, settings and terminalHeader registries start empty and take entries",
    host.workspaceConfig.list().length === 0 && host.settings.list().length === 0 && host.terminalHeader.list().length === 0
      && acme.workspaceConfig.register({ id: "acme-field" }) && acme.settings.register({ id: "acme-panel" })
      && acme.terminalHeader.register({ id: "acme-service" })
      && host.terminalHeader.list()[0].owner === "acme-notes");
  check("the scoped host is frozen (a plugin cannot swap a registry)", Object.isFrozen(acme) && Object.isFrozen(acme.pages));
}

// --- notification openers and subscribers -----------------------------------------
{
  const { host, errors } = makeHost();
  const legacy = host.forOwner("legacy");
  const acme = host.forOwner("acme-notes");
  const opened = [];
  check("openers: a source registers with parse/open/openEntity",
    legacy.notifications.onOpen("acme-chat", { parse: (t) => t.slice(10) || null, open: (ref) => opened.push(ref) > 0 }) === true);
  check("openers: onOpen(source, fn) takes a bare open with the default parse (the rest of the target)",
    acme.notifications.onOpen("acme-notes", (ref) => opened.push(`notes:${ref}`) > 0) === true
      && host.openers.get("acme-notes").parse("acme-notes:abc") === "abc" && host.openers.get("acme-notes").parse("acme-notes:") === null);
  check("openers: agent, wake and system stay core", ["agent", "wake", "system"].every((source) => acme.notifications.onOpen(source, () => true) === false));
  check("openers: the first opener of a source wins", acme.notifications.onOpen("acme-chat", () => true) === false
    && host.openers.get("acme-chat").owner === "legacy");
  const route = host.openers.forTarget("acme-chat:C1:2");
  check("openers: forTarget splits at the first colon",
    route.source === "acme-chat" && route.opener.owner === "legacy" && host.openers.forTarget("acme-unknown:1").opener === null
      && host.openers.forTarget("no-colon") === null && host.openers.forTarget(":x") === null);
  check("openers: open answers accepted", route.opener.open(route.opener.parse("acme-chat:C1:2")) === true && opened.join() === "C1:2");
  const openUrl = (url) => Promise.resolve(`url:${url}`);
  acme.notifications.onOpen("acme-tickets", { open: () => true, openUrl, label: "Acme Tickets" });
  check("openers: openUrl and label ride along (wake.js opens a task's URL through them, 3.5)",
    host.openers.get("acme-tickets").openUrl === openUrl && host.openers.get("acme-tickets").label === "Acme Tickets"
      && host.openers.get("acme-chat").openUrl === undefined);

  const got = [];
  acme.notifications.subscribe("acme-chat", (event) => got.push(`${event.entity.id}:${event.removed}:${event.snapshot}`));
  acme.notifications.subscribe("acme-chat", () => {
    throw new Error("subscriber threw on purpose");
  });
  acme.notifications.subscribe("acme-chat", (event) => got.push(`second:${event.entity.id}`));
  host.notifications.emit({ id: "acme-chat:1", source: "acme-chat" }, { snapshot: true });
  host.notifications.emit({ id: "acme-chat:1", source: "acme-chat" }, { removed: true });
  host.notifications.emit({ id: "other:1", source: "other" });
  check("subscribe: every entity of its source, with removed and snapshot; a throwing subscriber is reported, the next still runs",
    got.join() === "acme-chat:1:false:true,second:acme-chat:1,acme-chat:1:true:false,second:acme-chat:1"
      && errors.filter((e) => e === "subscriber threw on purpose").length === 2, `${got.join()} | ${errors.join()}`);
}

// --- refresh on return ------------------------------------------------------------------
{
  const { host, errors } = makeHost();
  const legacy = host.forOwner("legacy");
  const ran = [];
  const entry = (id) => () => ran.push(id);
  // Today's app.js wiring: gcal on its own 250ms floor, the rest on 3000ms.
  legacy.refreshOnReturn(entry("gcal"), { id: "gcal", floorMs: 250 });
  for (const id of ["gmail", "linear", "slack", "whatsapp", "wechat"]) legacy.refreshOnReturn(entry(id), { id });
  check("refresh: the default floor is 3000ms", host.refresh.list().every((e) => e.floorMs === (e.id === "gcal" ? 250 : 3000) && e.owner === "legacy"));
  const run = (at) => {
    ran.length = 0;
    host.refresh.run(at);
    return ran.join();
  };
  check("refresh: the first return runs every entry, in registration order", run(10_000) === "gcal,gmail,linear,slack,whatsapp,wechat");
  check("refresh: a paired focus+visibility event 100ms later runs nothing", run(10_100) === "");
  check("refresh: gcal again after its 250ms floor, the rest still held", run(10_250) === "gcal");
  check("refresh: 2999ms after the first, only gcal", run(12_999) === "gcal");
  check("refresh: 3000ms after the first, the rest again (gcal's floor is its own)", run(13_000) === "gmail,linear,slack,whatsapp,wechat");
  check("refresh: then gcal at its floor", run(13_249) === "gcal");
  const { host: throwing, errors: thrown } = makeHost();
  const order = [];
  throwing.refresh.add(() => order.push("one"), { id: "one" });
  throwing.refresh.add(() => {
    throw new Error("refresh threw on purpose");
  }, { id: "two" });
  throwing.refresh.add(() => order.push("three"), { id: "three" });
  throwing.refresh.run(50_000);
  check("refresh: a synchronous throw is reported and the entries after it still run",
    order.join() === "one,three" && thrown.join() === "refresh threw on purpose", `${order.join()} | ${thrown.join()}`);
  check("refresh: a returned promise is not awaited or caught here (an async rejection stays unhandled, the watchdog's)",
    (() => {
      const { host: asyncHost } = makeHost();
      let called = false;
      asyncHost.refresh.add(() => {
        called = true;
        return { then() {} };
      });
      asyncHost.refresh.run(9_000);
      return called;
    })());
  check("refresh: a non-function is refused", legacy.refreshOnReturn(null) === false && errors.length === 0);
}

// --- the pending #open= target of a source with no opener ---------------------------------
{
  const { host, timers, advance } = makeHost();
  let retries = 0;
  host.pendingOpen.onRetry(() => {
    retries += 1;
  });
  check("pending open: before plugins:ready it waits", host.pendingOpen.shouldWait("acme-chat:1") === true);
  check("pending open: one bound timer at 10s", timers.length === 1 && timers[0].at - 1_000_000 === PENDING_OPEN_BOUND_MS);
  check("pending open: asking again for the same target keeps the same deadline", host.pendingOpen.shouldWait("acme-chat:1") === true && timers.length === 1);
  advance(9_999);
  check("pending open: still waiting at 9.999s, no retry yet", host.pendingOpen.shouldWait("acme-chat:1") === true && retries === 0);
  advance(1);
  check("pending open: at 10s the bound retries it once", retries === 1);
  check("pending open: past the bound it falls through", host.pendingOpen.shouldWait("acme-chat:1") === false);
  check("pending open: the bound is not plugins:ready (status stays not ready)", host.pendingOpen.isReady() === false && host.status().ready === false);
  check("pending open: a new target gets its own 10s", host.pendingOpen.shouldWait("acme-chat:2") === true && timers.length === 2);
  host.markReady();
  check("pending open: plugins:ready retries the waiting target once, at once (not at its bound)", retries === 2, String(retries));
  check("pending open: plugins:ready ends every wait and clears the bound timer",
    host.pendingOpen.shouldWait("acme-chat:2") === false && timers[1].cleared === true && host.status().ready === true);
  host.markReady();
  check("pending open: a second markReady retries nothing", retries === 2, String(retries));
  check("pending open: once ready, a new target never waits (no plugins: today's fall-through at once)",
    host.pendingOpen.shouldWait("acme-chat:3") === false && timers.length === 2);
  advance(20_000);
  check("pending open: a cleared bound never retries", retries === 2);
}
{
  const { host, timers, advance } = makeHost();
  let retries = 0;
  host.pendingOpen.onRetry(() => {
    retries += 1;
  });
  host.pendingOpen.shouldWait("acme-chat:1");
  host.pendingOpen.shouldWait("acme-chat:9");
  check("pending open: a newer target supersedes the older one's timer", timers[0].cleared === true && timers.length === 2);
  advance(PENDING_OPEN_BOUND_MS);
  check("pending open: only the current target's bound retries", retries === 1);
  // A timer firing a hair early (clock granularity) still ends the wait.
  const { host: early, timers: earlyTimers } = makeHost();
  early.pendingOpen.shouldWait("acme-chat:1");
  earlyTimers[0].fn();
  check("pending open: the bound's timer ends the wait even if the clock reads a hair early",
    early.pendingOpen.shouldWait("acme-chat:1") === false);
  const { host: idle } = makeHost();
  let idleRetries = 0;
  idle.pendingOpen.onRetry(() => {
    idleRetries += 1;
  });
  idle.markReady();
  check("pending open: plugins:ready with no target waiting retries nothing", idleRetries === 0);
  const { host: lapsed, advance: lapse } = makeHost();
  let lapsedRetries = 0;
  lapsed.pendingOpen.onRetry(() => {
    lapsedRetries += 1;
  });
  lapsed.pendingOpen.shouldWait("acme-chat:1");
  lapse(PENDING_OPEN_BOUND_MS);
  lapsed.markReady();
  check("pending open: a target already retried at its bound is not retried again at plugins:ready", lapsedRetries === 1, String(lapsedRetries));
}

// --- status ---------------------------------------------------------------------------
{
  const { host } = makeHost();
  host.setPluginStatus("acme-notes", { state: "loading" });
  host.setPluginStatus("acme-notes", { state: "failed", error: "its client exports no activate(host)" });
  host.setPluginStatus("acme-chat", { state: "active" });
  host.noteNotice(OLD_SERVER_NOTICE);
  host.noteNotice(OLD_SERVER_NOTICE);
  const status = host.status();
  check("status: each plugin's state and error, the notices once, ready",
    JSON.stringify(status.plugins) === JSON.stringify([
      { id: "acme-notes", state: "failed", error: "its client exports no activate(host)" },
      { id: "acme-chat", state: "active", error: "" },
    ]) && status.notices.join() === OLD_SERVER_NOTICE && status.ready === false, JSON.stringify(status));
  status.plugins[0].state = "mutated";
  check("status: a copy (a reader cannot change the host)", host.status().plugins[0].state === "failed");
}

// --- host.features: the plugin's /api/config row's features (3.21) ---------------------
{
  const host = makeHost().host;
  const acme = host.forOwner("acme-notes", { features: { alpha: "on", beta: "off", gamma: "unavailable", junk: 3 } });
  check("host.features: the row's string states, frozen (a non-string entry dropped)",
    JSON.stringify(acme.features) === JSON.stringify({ alpha: "on", beta: "off", gamma: "unavailable" }) && Object.isFrozen(acme.features),
    JSON.stringify(acme.features));
  check("host.features: {} for legacy, a bare forOwner and a row without the field (an older server)",
    [host.forOwner("legacy"), host.forOwner("acme-chat"), host.forOwner("acme-chat", { features: null })]
      .every((scoped) => JSON.stringify(scoped.features) === "{}" && Object.isFrozen(scoped.features)));
  const loader = readFileSync(new URL("../public/js/plugin-loader.js", import.meta.url), "utf8");
  check("plugin-loader.js: activate gets the entry's features and, only with /api/config eventsSocket, events.js's subscribe",
    loader.includes("pluginHost.forOwner(id, { features: entry.features, subscribeEvents })")
      && loader.includes("const subscribeEvents = config.eventsSocket === true ? subscribeEventsTopic : null;")
      && /import \{ subscribeEventsTopic \} from "\.\/events\.js";/.test(loader));
}

// --- host.api: core/api.js's apiFetch, or the injected one (4.5a) -----------------------
{
  const injected = async () => ({ ok: true });
  const host = createPluginHost({ api: injected });
  check("host.api: the injected client for every owner, legacy included",
    host.forOwner("acme-notes").api === injected && host.forOwner("legacy").api === injected);
  const { apiFetch } = await import("../public/js/core/api.js");
  check("host.api: core/api.js's apiFetch by default", pluginHost.forOwner("acme-notes").api === apiFetch);
}

// --- host.events: the plugin's push topic on the events socket (5.19) -------------------
{
  const { host, logs, errors } = makeHost();
  const calls = [];
  // A stand-in for js/events.js's subscribeEventsTopic: records each
  // registration and refuses a topic twice, as it does.
  const registered = new Map();
  const subscribeEvents = (topic, handlers) => {
    calls.push(topic);
    if (registered.has(topic)) return false;
    registered.set(topic, handlers);
    return true;
  };
  const seen = [];
  const acme = host.forOwner("acme-notes", { subscribeEvents });
  const ok = acme.events.subscribe({
    onFrame: (frame, reason) => seen.push(["frame", frame.seq, reason]),
    onLink: (up) => seen.push(["link", up]),
    onOffer: (offered) => seen.push(["offer", offered]),
  });
  check("host.events.subscribe: registers the plugin's own id as the topic (never a name it picks) and answers true",
    ok === true && calls.join() === "acme-notes" && registered.has("acme-notes") && Object.isFrozen(acme.events));
  const h = registered.get("acme-notes");
  h.onOffer(true);
  h.onLink(true);
  h.onFrame({ type: "acme-notes", seq: 4, full: true }, "subscribe");
  h.onFrame({ type: "acme-notes", seq: 5, payload: {} }, "delta");
  check("host.events: the frames, link and offer reach the plugin's callbacks",
    JSON.stringify(seen) === JSON.stringify([["offer", true], ["link", true], ["frame", 4, "subscribe"], ["frame", 5, "delta"]]), JSON.stringify(seen));
  check("host.events: a second subscribe is a logged conflict (false), never a second registration",
    acme.events.subscribe({ onFrame() {} }) === false && calls.length === 1
      && host.status().conflicts.some((c) => c.kind === "events" && c.owner === "acme-notes"));
  const without = [
    host.forOwner("acme-chat").events.subscribe({ onFrame() {} }),
    host.forOwner("acme-chat", { subscribeEvents: null }).events.subscribe({ onFrame() {} }),
    host.forOwner("legacy", { subscribeEvents }).events.subscribe({ onFrame() {} }),
    host.forOwner("acme-mail", { subscribeEvents }).events.subscribe({}),
  ];
  check("host.events.subscribe: false (the caller keeps its SSE stream) without a subscriber (an older server, a fixture), for legacy and without onFrame",
    without.every((answer) => answer === false) && calls.length === 1, JSON.stringify(without));
  // A throwing callback is reported once and declines; the next call still runs.
  const throwing = host.forOwner("acme-chat", { subscribeEvents });
  let thrownCalls = 0;
  throwing.events.subscribe({ onFrame: () => { thrownCalls += 1; throw new Error("frame threw on purpose"); } });
  const t = registered.get("acme-chat");
  let escaped = false;
  try {
    t.onFrame({ seq: 1, full: true }, "subscribe");
    t.onFrame({ seq: 2, payload: {} }, "delta");
  } catch {
    escaped = true;
  }
  check("host.events: a throwing callback never escapes into the socket loop, is reported once, and still runs next time",
    !escaped && thrownCalls === 2 && errors.filter((e) => e === "frame threw on purpose").length === 1
      && host.status().thrown.filter((entry) => entry.kind === "events" && entry.owner === "acme-chat").length === 1,
    JSON.stringify({ escaped, thrownCalls, errors, thrown: host.status().thrown }));
  // dropOwner: the topic stays subscribed (no unsubscribe), its callbacks go quiet.
  const before = seen.length;
  const dropped = host.dropOwner("acme-notes");
  h.onFrame({ type: "acme-notes", seq: 6, payload: {} }, "delta");
  h.onLink(false);
  h.onOffer(false);
  check("host.events: after dropOwner the plugin's callbacks never run again (dropped counts events: 1), and a later subscribe is refused",
    seen.length === before && dropped.events === 1 && acme.events.subscribe({ onFrame() {} }) === false
      && logs.some((line) => line.includes("events") && line.includes("from acme-notes: failed to load")), JSON.stringify(dropped));
}

// --- the legacy registrations in app.js (source level) -----------------------------------
{
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const between = (from, to) => app.slice(app.indexOf(from), to ? app.indexOf(to) : undefined);
  const legacyBlock = between('pluginHost.forOwner("legacy")', 'document.addEventListener("keydown", handleGlobalKeydown)');
  const pages = [...legacyBlock.matchAll(/legacy\.pages\.register\(\{\s*id: "([^"]+)",\s*order: (\d+)/g)].map((m) => `${m[1]}@${m[2]}`);
  check("legacy pages: Settings only (2.10's settings@450; Reviews' rungs are the pr-reviews plugin's since 3.16, requests' since 3.17, Linear's 3.11, Slack's 3.21)",
    pages.join() === "settings@450",
    pages.join());
  const keys = [...legacyBlock.matchAll(/legacy\.keys\.bind\(\{\s*key: "([^"]+)"/g)].map((m) => m[1]);
  check("legacy keys: none (o is the pr-reviews plugin's, r the requests', z and a the linear', m and ? the slack plugin's)", keys.length === 0, keys.join());
  check("legacy keys: no 2.9c gate is left in app.js (each rides its plugin client's key)",
    !legacyBlock.includes("integrationOffNotice(") && !/\bintegrationOffNotice\b/.test(app));
  const nav = [...legacyBlock.matchAll(/legacy\.nav\.register\(\{\s*id: "([^"]+)",\s*order: (\d+)/g)].map((m) => `${m[1]}@${m[2]}`);
  check("legacy nav groups: none (Reviews, Linear, Slack and requests' Back entry are their plugins')", nav.length === 0, nav.join());
  const openers = [...legacyBlock.matchAll(/legacy\.notifications\.onOpen\("([^"]+)"/g)].map((m) => m[1]);
  check("legacy openers: none (agent and wake stay in transport.js; reviews, linear and slack are their plugins')", openers.length === 0, openers.join());
  const importsReviews = /\bfrom\s+["'][^"']*\/(?:reviews-[a-z-]+|pr-review-terminal|widgets\/pr-reviews)\.js["']|\b(?:reviewsRunIdFromEntity|dispatchReviewsNotificationOpen|reviewsRunIdFromOpenTarget|setReviewsServed|reviewsServedBy)\b/;
  check("app.js imports no Reviews module and no Reviews opener half (the pr-reviews plugin's client owns them)",
    !importsReviews.test(app), (app.match(importsReviews) || [""])[0]);
  const importsSlack = /\bfrom\s+["'][^"']*\/(?:slack-[a-z-]+|widgets\/slack)\.js["']|\b(?:slackRefFromOpenTarget|dispatchSlackNotificationOpen)\b/;
  check("app.js imports no Slack module and no Slack opener half (the slack plugin's client owns them)",
    !importsSlack.test(app), (app.match(importsSlack) || [""])[0]);
  const transport = readFileSync(new URL("../public/js/notifications/transport.js", import.meta.url), "utf8");
  check("transport.js holds no Slack opener half (plugins/slack/client/open-target.js)",
    !/\b(?:slackRefFromOpenTarget|dispatchSlackNotificationOpen)\b/.test(transport));
  check("transport.js holds no Reviews opener half (plugins/pr-reviews/client/open-target.js)",
    !/\b(?:reviewsRunIdFromEntity|dispatchReviewsNotificationOpen)\b/.test(transport)
      && !transport.includes('new CustomEvent("reviews:notification-open"'));
  check("legacy provides core.wake: the three WAKE bridges the slack plugin's Messages page injects",
    /legacy\.services\.provide\("core\.wake", Object\.freeze\(\{ handleWakeContextKey, focusNextHotEvent, focusPrevHotEvent \}\)\);/.test(legacyBlock));
  const fields = [...legacyBlock.matchAll(/legacy\.workspaceConfig\.addField\((\w+)\)/g)].map((m) => m[1]);
  check("legacy workspace popup fields: none (the tickets are the linear plugin's since 3.11, auto-open reports the report-watcher plugin's since 3.13)",
    fields.length === 0, fields.join());
  const importsLinear = /\bfrom\s+["'][^"']*\/(?:linear-[a-z-]+|widgets\/linear|workspace-config-fields)\.js["']/;
  check("app.js imports no Linear module and no tickets field (the linear plugin's client owns them)",
    !importsLinear.test(app), (app.match(importsLinear) || [""])[0]);
  const fieldsSource = readFileSync(new URL("../plugins/linear/client/legacy/workspace-config-fields.js", import.meta.url), "utf8");
  const fieldOrder = [...fieldsSource.matchAll(/id: "([^"]+)",\s*order: (\d+)/g)].map((m) => `${m[1]}@${m[2]}`);
  const pluginFieldSource = readFileSync(new URL("../plugins/report-watcher/client/index.js", import.meta.url), "utf8");
  const pluginFieldOrder = [...pluginFieldSource.matchAll(/id: "([^"]+)",\s*order: (\d+)/g)].map((m) => `${m[1]}@${m[2]}`);
  check("workspace popup fields: tickets@100, then the report-watcher plugin's autoOpenReports@200 (its slot sits after the tickets)",
    fieldOrder.join() === "tickets@100" && pluginFieldOrder.join() === "autoOpenReports@200", `${fieldOrder.join()} | ${pluginFieldOrder.join()}`);
  const wake = readFileSync(new URL("../public/js/wake.js", import.meta.url), "utf8");
  check("wake.js opens a task's URL through host.openers (no Linear import, no linear hard-code)",
    wake.includes("pluginHost.openers.get(source)") && !/linear-client\.js/.test(wake) && !/source === "linear"/.test(wake));
  check("wake.js opens a Slack watch through the slack plugin's opener, never by firing slack:notification-open itself",
    wake.includes('pluginHost.openers.get("slack")') && !/new CustomEvent\("slack:notification-open"/.test(wake)
      && !/\bfrom\s+["'][^"']*\/(?:slack-[a-z-]+|widgets\/slack)\.js["']/.test(wake));
  check("wake.js replays its task snapshot at plugins:ready (a plugin surface that loaded after it)",
    /window\.addEventListener\(PLUGINS_READY_EVENT, \(\) => \{\s*if \(taskSnapshotReady\) dispatchTaskSnapshot\(\);\s*\}\);/.test(wake));
  const refresh = [...legacyBlock.matchAll(/legacy\.refreshOnReturn\([^\n]*\{ id: "([^"]+)"(?:, floorMs: (\d+))? \}\)/g)].map((m) => `${m[1]}${m[2] ? `@${m[2]}` : ""}`);
  check("legacy refresh-on-return: none (gcal's, gmail's, whatsapp's, wechat's, linear's and slack's are their plugins')",
    refresh.length === 0 && !/legacy\.refreshOnReturn\(/.test(app), refresh.join());
  const importsGoogle = /\bfrom\s+["'][^"']*\/widgets\/(?:gmail|gcal)\.js["']/;
  check("app.js imports no Google widget module and starts no Google poll (the google plugin's client owns them)",
    !importsGoogle.test(app) && !/\bstart(?:Gcal|GmailNotif)Polling\(/.test(app), (app.match(importsGoogle) || [""])[0]);
  check("legacy registrations run before the keydown router and boot()",
    app.indexOf('pluginHost.forOwner("legacy")') < app.indexOf('document.addEventListener("keydown", handleGlobalKeydown)')
      && app.indexOf('pluginHost.forOwner("legacy")') < app.lastIndexOf("boot();"));
  check("the plugins load after the core boot, not awaited", /setStatus\(`\$\{layoutSlice\.get\(\)\.focus[^\n]*\n[\s\S]{0,800}void loadPlugins\(workspaceSlice\.get\(\)\.config\);/.test(app));
  check("the hand-off: a top-level-view:open from boot's end on sets viewOpenedSinceBoot, armed before the plugins load",
    /setStatus\(`\$\{layoutSlice\.get\(\)\.focus[^\n]*\n[\s\S]{0,400}addEventListener\("top-level-view:open", \(\) => \{\s*overlaysSlice\.set\(\{ viewOpenedSinceBoot: true \}\);\s*\}, \{ once: true \}\);[\s\S]{0,400}void loadPlugins\(workspaceSlice\.get\(\)\.config\);/.test(app));
}

// --- search.js asks the open pages first (source level) ------------------------------
{
  const search = readFileSync(new URL("../public/js/search.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const body = search.slice(search.indexOf("export function handleCommandKey("));
  const lower = body.match(/\n\s*key = key\.length === 1 \? key\.toLowerCase\(\) : key;/);
  const asks = body.match(/\n\s*if \(\s*pluginHost\.pages\.commandKey\(\s*key\s*,\s*\{\s*shiftKey\s*\}\s*\)\s*\)\s*return true;/);
  // The core letters are the key table's "command" rows since 4.33 (core/keymap.js):
  // the ask comes before that table's dispatch.
  const firstCore = body.search(/\n\s*for \(const row of keymap\.lookup\("command", /);
  // Only blank lines and comments between the lowercasing and the ask.
  const gap = lower && asks ? body.slice(lower.index + lower[0].length, asks.index).replace(/\/\/[^\n]*/g, "").trim() : null;
  check("search.js: handleCommandKey asks pluginHost.pages.commandKey(key, { shiftKey }) right after lowercasing, before the key table's command rows",
    search.indexOf("export function handleCommandKey(") >= 0 && Boolean(lower) && Boolean(asks) && gap === ""
      && firstCore > asks.index && /import \{[^}]*\bpluginHost\b[^}]*\} from "\.\/core\/plugin-host\.js";/.test(search),
    JSON.stringify({ lower: lower?.index ?? null, asks: asks?.index ?? null, firstCore, gap }));
  const settings = readFileSync(new URL("../public/js/settings-page.js", import.meta.url), "utf8");
  const importsSlackWidget = /\bfrom\s+["'][^"']*\/widgets\/slack\.js["']/;
  check("search.js's u walks Slack's cards through the slack plugin's service; Settings refreshes its chip the same way (no widgets/slack import)",
    /pluginHost\.services\.get\("slack\.notifications"\)\?\.openOldest\?\.\(/.test(search)
      && settings.includes('pluginHost.services.get("slack.notifications")?.refresh()')
      && !importsSlackWidget.test(search) && !importsSlackWidget.test(settings));
  const importsRequests = (source) => /\bfrom\s+["'][^"']*\brequests\.js["']|\bimport\(\s*["'][^"']*\brequests\.js["']/.test(source);
  check("search.js and app.js no longer import requests.js (the requests plugin's client owns it)",
    !importsRequests(search) && !importsRequests(app));
}

// --- the requests plugin's client registrations (source level, 3.17) ------------------
{
  const client = readFileSync(new URL("../plugins/requests/client/index.js", import.meta.url), "utf8");
  // Each `host.<registry>(...)` call's text, up to the next host call.
  const starts = [...client.matchAll(/\bhost\.[A-Za-z.]+\(/g)].map((m) => m.index);
  const calls = (callee) => [...client.matchAll(new RegExp(`\\bhost\\.${callee.replace(".", "\\.")}\\(`, "g"))]
    .map((m) => client.slice(m.index, starts.find((at) => at > m.index) ?? client.length));
  const field = (text, name) => {
    const m = text.match(new RegExp(`\\b${name}\\s*:\\s*(?:["']([^"']*)["']|(\\d+))`));
    return m ? m[1] ?? m[2] : null;
  };
  check("requests client: exports activate(host)", /export\s+(?:async\s+)?function\s+activate\s*\(\s*host\s*\)/.test(client));
  const chips = calls("topbar.addChip").map((text) => field(text, "id"));
  check("requests client: the chip \"requests\"", chips.join() === "requests", chips.join());
  const pageCalls = calls("pages.register");
  const pages = pageCalls.map((text) => `${field(text, "id")}@${field(text, "order")}`);
  check("requests client: pages requests-search@800 and requests@1600", pages.join() === "requests-search@800,requests@1600", pages.join());
  const consolePage = pageCalls.find((text) => field(text, "id") === "requests") || "";
  check("requests client: the requests page has commandKey (its b, y, u, v) and isOpen",
    /\bcommandKey\s*(?:\(|:)/.test(consolePage) && /\bisOpen\s*(?:\(|:)/.test(consolePage));
  const keys = calls("keys.bind");
  check("requests client: key \"r\", gated by integrationOffNotice(\"requests\")",
    keys.map((text) => field(text, "key")).join() === "r" && keys[0].includes('integrationOffNotice("requests")'), keys.map((text) => field(text, "key")).join());
  const nav = calls("nav.register").map((text) => `${field(text, "id")}@${field(text, "order")}`);
  check("requests client: nav group requests@250 (Back only)", nav.join() === "requests@250", nav.join());
  const lastRegistration = Math.max(...starts);
  const init = client.indexOf("initRequests(host);");
  // A page opened since boot handed off wins: the flag is cleared, the console stays shut.
  const handoff = client.search(/if \(\s*overlaysSlice\.get\(\)\.requestsOpen && overlaysSlice\.get\(\)\.viewOpenedSinceBoot\s*\)\s*\{\s*overlaysSlice\.set\(\{ requestsOpen: false \}\);\s*saveStateSoon\(\);\s*\}/);
  const restore = client.search(/\} else if \(\s*overlaysSlice\.get\(\)\.requestsOpen\s*\)\s*\{\s*openRequestsView\(\);\s*\}/);
  check("requests client: initRequests(host) (its host.events: the requests topic, 5.19), then the hand-off check, then the persisted-open restore, after every registration",
    init > lastRegistration && handoff > init && restore > handoff, JSON.stringify({ lastRegistration, init, handoff, restore }));
}

// 4.28b: a plugin's legacy tree loads through one import of client/legacy/index.js,
// export-from statements only (all or nothing, in the old static import order).
function legacyAggregator(id) {
  const text = readFileSync(new URL(`../plugins/${id}/client/legacy/index.js`, import.meta.url), "utf8");
  const code = text.replace(/^\s*\/\/.*$/gm, "").trim();
  const sources = [...code.matchAll(/export\s*\{[^}]*\}\s*from\s*"([^"]+)";/g)].map((m) => m[1]);
  const rest = code.replace(/export\s*\{[^}]*\}\s*from\s*"[^"]+";/g, "").trim();
  return { sources, onlyReexports: rest === "" };
}
// activate renders its markup, then awaits exactly one import("./legacy/index.js"),
// all before its first host.* call.
function awaitsOneAggregator(client, renderedMarker) {
  const body = client.slice(client.search(/export\s+async\s+function\s+activate\s*\(/));
  const firstHost = body.search(/\bhost\.[A-Za-z.]+\(/);
  const awaits = [...body.matchAll(/\bawait\b/g)].map((m) => m.index);
  const imports = [...body.matchAll(/\bawait import\("([^"]+)"\)/g)].map((m) => m[1]);
  const rendered = body.lastIndexOf(renderedMarker, firstHost);
  return { ok: rendered >= 0 && firstHost > rendered && imports.join() === "./legacy/index.js"
    && awaits.length === 1 && awaits[0] > rendered && awaits[0] < firstHost, imports, awaits, rendered, firstHost };
}

// --- the linear plugin's client registrations (source level, 3.11) --------------------
{
  const client = readFileSync(new URL("../plugins/linear/client/index.js", import.meta.url), "utf8");
  const starts = [...client.matchAll(/\bhost\.[A-Za-z.]+\(/g)].map((m) => m.index);
  const calls = (callee) => [...client.matchAll(new RegExp(`\\bhost\\.${callee.replace(".", "\\.")}\\(`, "g"))]
    .map((m) => client.slice(m.index, starts.find((at) => at > m.index) ?? client.length));
  const field = (text, name) => {
    const m = text.match(new RegExp(`\\b${name}\\s*:\\s*(?:["']([^"']*)["']|(\\d+))`));
    return m ? m[1] ?? m[2] : null;
  };
  check("linear client: exports activate(host)", /export\s+(?:async\s+)?function\s+activate\s*\(\s*host\s*\)/.test(client));
  const pages = calls("pages.register").map((text) => `${field(text, "id")}@${field(text, "order")}`);
  check("linear client: pages linear-plan@1300 and linear-inbox@1400 (between Messages and Reviews, as in app.js)",
    pages.join() === "linear-plan@1300,linear-inbox@1400", pages.join());
  const keys = calls("keys.bind");
  check("linear client: keys z and a, each gated by integrationOffNotice(\"linear\")",
    keys.map((text) => field(text, "key")).join() === "z,a" && keys.every((text) => text.includes('integrationOffNotice("linear")')),
    keys.map((text) => field(text, "key")).join());
  const nav = calls("nav.register");
  check("linear client: nav group linear@200 (between Slack and Reviews); opening it closes Ask Slack through the host",
    nav.map((text) => `${field(text, "id")}@${field(text, "order")}`).join() === "linear@200"
      && /pluginHost\.pages\.get\("slack-search"\)\?\.close\?\.\(\{ restoreFocus: false \}\)/.test(nav[0] || ""));
  const opener = calls("notifications.onOpen");
  check("linear client: the linear opener; openUrl is the one Linear opener with no browser fallback (WAKE falls back itself)",
    opener.length === 1 && opener[0].startsWith('host.notifications.onOpen("linear"') && opener[0].includes('label: "Linear"')
      && opener[0].includes("openUrl: (url) => openInLinearApp(url, { fallbackToBrowser: false })"));
  check("linear client: the workspace popup's tickets field",
    calls("workspaceConfig.addField").map((text) => text.match(/addField\((\w+)\)/)?.[1]).join() === "workspaceTicketsField");
  const refresh = calls("refreshOnReturn");
  check("linear client: refresh on return as \"linear\" on the default floor",
    refresh.length === 1 && /\{ id: "linear" \}\)/.test(refresh[0]) && !/floorMs/.test(refresh[0]));
  check("linear client: provides linear.notifications (Settings' Connect refresh)",
    /host\.services\.provide\("linear\.notifications"/.test(client));
  const settings = readFileSync(new URL("../public/js/settings-page.js", import.meta.url), "utf8");
  check("settings-page.js refreshes the Linear chip through the host service, with no widgets/linear import",
    settings.includes('pluginHost.services.get("linear.notifications")?.refresh()') && !/widgets\/linear\.js/.test(settings));
  const lastRegistration = Math.max(...starts);
  const inits = ["initLinearPlan();", "initLinearInbox();", "startLinearNotifPolling();"].map((text) => client.indexOf(text));
  check("linear client: initLinearPlan, initLinearInbox, then the chip's poll, after every registration",
    inits[0] > lastRegistration && inits[1] > inits[0] && inits[2] > inits[1], JSON.stringify({ lastRegistration, inits }));
  const load = awaitsOneAggregator(client, 'renderSlot("linear-search", searchOverlays);');
  const tree = legacyAggregator("linear");
  check("linear client: activate renders its five slots, then awaits one import(\"./legacy/index.js\") (the chip's widget, Plan, the opener, Inbox, the tickets field, re-exported in that order), before its first registration",
    load.ok && tree.onlyReexports && tree.sources.join() === "./widgets/linear.js,./linear-plan.js,./linear-client.js,./linear-inbox.js,./workspace-config-fields.js",
    JSON.stringify({ ...load, tree }));
}

// --- the slack plugin's client registrations (source level, 3.21) ---------------------
{
  const client = readFileSync(new URL("../plugins/slack/client/index.js", import.meta.url), "utf8");
  const starts = [...client.matchAll(/\bhost\.[A-Za-z.]+\(/g)].map((m) => m.index);
  const calls = (callee) => [...client.matchAll(new RegExp(`\\bhost\\.${callee.replace(".", "\\.")}\\(`, "g"))]
    .map((m) => client.slice(m.index, starts.find((at) => at > m.index) ?? client.length));
  const field = (text, name) => {
    const m = text.match(new RegExp(`\\b${name}\\s*:\\s*(?:["']([^"']*)["']|(\\d+))`));
    return m ? m[1] ?? m[2] : null;
  };
  // 4.28b: activate renders markup.js at index.html's slots, then imports the
  // legacy modules (they read that markup at load), then registers. Its static
  // graph (index.js, open-target.js, markup.js) imports no legacy module, and
  // every await comes before the first registration.
  const body = client.slice(client.search(/export\s+async\s+function\s+activate\s*\(/));
  const firstRegistration = body.search(/\bhost\.[A-Za-z.]+\(/);
  const awaits = [...body.matchAll(/\bawait\b/g)].map((m) => m.index);
  const rendered = body.indexOf("for (const [slot, template] of MARKUP) renderSlot(slot, template);");
  const staticGraph = ["index.js", "open-target.js", "markup.js"]
    .map((file) => readFileSync(new URL(`../plugins/slack/client/${file}`, import.meta.url), "utf8"));
  const tree = legacyAggregator("slack");
  check("slack client: an async activate(host) renders its markup at the slots, then awaits one import(\"./legacy/index.js\") (the chip's, Ask Slack's and Messages' modules re-exported in that order; none imported statically), every await before the first registration (the opener and its pages wire in one task)",
    /export\s+async\s+function\s+activate\s*\(\s*host\s*\)/.test(client) && rendered >= 0 && firstRegistration > rendered
      && awaits.length === 1 && awaits.every((at) => at > rendered && at < firstRegistration)
      && body.indexOf('await import("./legacy/index.js")') > rendered
      && tree.onlyReexports && tree.sources.join() === "./widgets/slack.js,./slack-search.js,./slack-messages.js"
      && staticGraph.every((text) => !/^\s*(?:import|export)\s[^;]*?from\s+["'][^"']*legacy\//m.test(text)),
    JSON.stringify({ rendered, firstRegistration, awaits, tree }));
  check("slack client: features from host.features; one the row does not name is on (an older server); ask, cards, stream",
    /const on = \(name\) => !\(name in features\) \|\| features\[name\] === "on";/.test(client)
      && /const ask = on\("askSlack"\);/.test(client) && /const cards = on\("notifications"\);/.test(client)
      && /const stream = cards \|\| \(on\("messages"\) && on\("realtime"\)\);/.test(client));
  const pageCalls = calls("pages.register");
  const pages = pageCalls.map((text) => `${field(text, "id")}@${field(text, "order")}`);
  check("slack client: pages slack-messages@1200 (first: a refused registration starts nothing), then slack-search@100",
    pages.join() === "slack-messages@1200,slack-search@100"
      && /const registered = host\.pages\.register\(\{\s*id: "slack-messages"/.test(client) && /if \(!registered\) return;/.test(client),
    pages.join());
  const handleKey = client.slice(client.indexOf("handleKey(event) {"), client.indexOf("if (!registered) return;"));
  check("slack client: Messages reads the WAKE bridges from core.wake per key (no wake.js import)",
    /const wake = host\.services\.get\("core\.wake"\);/.test(handleKey)
      && /wake\?\.handleWakeContextKey,\s*wake\?\.focusNextHotEvent,\s*wake\?\.focusPrevHotEvent,/.test(handleKey)
      && !/wake\.js["']/.test(client), handleKey.slice(0, 80));
  const keys = calls("keys.bind");
  check("slack client: keys m (gated by integrationOffNotice(\"slack\")) and ?",
    keys.map((text) => field(text, "key")).join() === "m,?" && keys[0].includes('integrationOffNotice("slack")'),
    keys.map((text) => field(text, "key")).join());
  check("slack client: Ask Slack's page, key and tab only with askSlack on",
    /if \(ask\) \{\s*host\.pages\.register\(\{\s*id: "slack-search"/.test(client)
      && /if \(ask\) host\.keys\.bind\(\{ key: "\?"/.test(client) && /navEl\("slackSearchToggle"\)\.hidden = !ask;/.test(client)
      && /if \(ask\) initSlackSearch\(\);/.test(client));
  const nav = calls("nav.register");
  check("slack client: nav group slack@100 (before Linear and Reviews)",
    nav.map((text) => `${field(text, "id")}@${field(text, "order")}`).join() === "slack@100");
  const opener = calls("notifications.onOpen");
  check("slack client: the slack opener with its parse, open and openEntity halves (open-target.js)",
    opener.length === 1 && opener[0].startsWith('host.notifications.onOpen("slack"')
      && /parse: slackRefFromOpenTarget,\s*open: dispatchSlackNotificationOpen,\s*openEntity: openSlackNotificationEntity,/.test(opener[0]));
  const refresh = calls("refreshOnReturn");
  check("slack client: refresh on return as \"slack\" on the default floor, only with notifications on",
    refresh.length === 1 && /\{ id: "slack" \}\)/.test(refresh[0]) && !/floorMs/.test(refresh[0])
      && /if \(cards\) host\.refreshOnReturn\(/.test(client));
  check("slack client: provides slack.notifications (search.js's u, Settings' Connect)",
    /host\.services\.provide\("slack\.notifications", Object\.freeze\(\{\s*refresh: [^\n]*\n\s*openOldest: /.test(client));
  const lastRegistration = Math.max(...starts);
  const inits = ["initSlackMessages();", "if (ask) initSlackSearch();", "startSlackNotifPolling({ cards, stream, events: host.events });"].map((text) => client.indexOf(text));
  check("slack client: initSlackMessages, Ask Slack's init, then the chip and stream (armed with cards, stream and host.events: the slack topic, 5.19), after every registration",
    inits[0] > lastRegistration && inits[1] > inits[0] && inits[2] > inits[1], JSON.stringify({ lastRegistration, inits }));
}

// --- the google plugin's client registrations (source level, 3.10) --------------------
{
  const client = readFileSync(new URL("../plugins/google/client/index.js", import.meta.url), "utf8");
  const starts = [...client.matchAll(/\bhost\.[A-Za-z.]+\(/g)].map((m) => m.index);
  const calls = (callee) => [...client.matchAll(new RegExp(`\\bhost\\.${callee.replace(".", "\\.")}\\(`, "g"))]
    .map((m) => client.slice(m.index, starts.find((at) => at > m.index) ?? client.length));
  const body = client.slice(client.search(/export\s+function\s+activate\s*\(/));
  check("google client: exports a synchronous activate(host)",
    /export\s+function\s+activate\s*\(\s*host\s*\)/.test(client) && !/\bawait\b/.test(body));
  const provide = calls("services.provide");
  check("google client: provides google.notifications first (Settings' Connect refreshes both chips); a refused one starts nothing",
    provide.length === 1 && starts[0] === client.indexOf('host.services.provide("google.notifications"')
      && /const registered = host\.services\.provide\("google\.notifications"/.test(client) && /if \(!registered\) return;/.test(client)
      && /refresh: \(\) => Promise\.all\(\[refreshGmailNotifications\(\), refreshGcalNotifications\(\)\]\)/.test(provide[0] || ""));
  const refresh = calls("refreshOnReturn").map((text) => {
    const m = text.match(/\{ id: "([^"]+)"(?:, floorMs: (\d+))? \}\)/);
    return m ? `${m[1]}${m[2] ? `@${m[2]}` : ""}` : "?";
  });
  check("google client: refresh on return gcal@250 then gmail on the default floor (app.js's two entries)",
    refresh.join() === "gcal@250,gmail", refresh.join());
  const lastRegistration = Math.max(...starts);
  const inits = ["startGcalPolling();", "startGmailNotifPolling();"].map((text) => client.indexOf(text));
  check("google client: Calendar's poll, then Gmail's, after every registration",
    inits[0] > lastRegistration && inits[1] > inits[0], JSON.stringify({ lastRegistration, inits }));
  check("google client: never reads host.features (the gates are live, the features a boot snapshot)",
    !/host\.features/.test(client.replace(/\/\/[^\n]*/g, "")));
  const settings = readFileSync(new URL("../public/js/settings-page.js", import.meta.url), "utf8");
  check("settings-page.js refreshes Google's chips through the google.notifications service, importing neither widget",
    settings.includes('else void pluginHost.services.get("google.notifications")?.refresh();')
      && !/widgets\/(?:gmail|gcal)\.js/.test(settings));
}

// --- the pr-reviews plugin's client registrations (source level, 3.16) ----------------
{
  const client = readFileSync(new URL("../plugins/pr-reviews/client/index.js", import.meta.url), "utf8");
  const starts = [...client.matchAll(/\bhost\.[A-Za-z.]+\(/g)].map((m) => m.index);
  const calls = (callee) => [...client.matchAll(new RegExp(`\\bhost\\.${callee.replace(".", "\\.")}\\(`, "g"))]
    .map((m) => client.slice(m.index, starts.find((at) => at > m.index) ?? client.length));
  const field = (text, name) => {
    const m = text.match(new RegExp(`\\b${name}\\s*:\\s*(?:["']([^"']*)["']|(\\d+))`));
    return m ? m[1] ?? m[2] : null;
  };
  // 4.28b: activate renders the markup at its slots, then awaits the legacy
  // modules (they read it when they load), and awaits nothing after its first
  // registration (the opener and the page it opens wire in one task).
  const body = client.slice(client.search(/export\s+async\s+function\s+activate\s*\(/));
  const firstHost = body.search(/\bhost\.[A-Za-z.]+\(/);
  const awaits = [...body.matchAll(/\bawait\b/g)].map((m) => m.index);
  const imports = [...body.matchAll(/\bawait import\("([^"]+)"\)/g)].map((m) => m[1]);
  const rendered = body.search(/\brenderSlot\(slot, template\)/);
  const tree = legacyAggregator("pr-reviews");
  check("pr-reviews client: an async activate(host) renders its markup, then awaits only one import(\"./legacy/index.js\") (the chip's, the page's and the settings modules re-exported in that order), before its first registration",
    /export\s+async\s+function\s+activate\s*\(\s*host\s*\)/.test(client) && firstHost > 0
      && imports.join() === "./legacy/index.js" && tree.onlyReexports
      && tree.sources.join() === "./widgets/pr-reviews.js,./reviews-page.js,./reviews-settings.js"
      && awaits.length === imports.length && awaits.every((at) => at > rendered && at < firstHost) && rendered >= 0,
    JSON.stringify({ imports, awaits, rendered, firstHost, tree }));
  const staticSpecs = (file) => [...readFileSync(new URL(`../plugins/pr-reviews/client/${file}`, import.meta.url), "utf8")
    .matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map((m) => m[1]);
  const early = ["index.js", "open-target.js", "markup.js"].flatMap((file) => staticSpecs(file).filter((spec) => /legacy\//.test(spec)).map((spec) => `${file}: ${spec}`));
  check("pr-reviews client: index.js, open-target.js and markup.js import no legacy/** module statically (it would load before its markup)",
    early.length === 0, early.join("; "));
  const markupSrc = readFileSync(new URL("../plugins/pr-reviews/client/markup.js", import.meta.url), "utf8");
  const slots = [...client.matchAll(/\["(pr-reviews-[a-z-]+)", (\w+)\]/g)].map((m) => `${m[1]}=${m[2]}`);
  const exported = [...markupSrc.matchAll(/^export const (\w+) = html`/gm)].map((m) => m[1]);
  check("pr-reviews client: each markup.js template renders at its own slot (nav, nav-note, chip, page, settings), and a refused registration clears them",
    slots.join() === "pr-reviews-nav=navGroup,pr-reviews-nav-note=navNote,pr-reviews-chip=chip,pr-reviews-page=page,pr-reviews-settings=settingsModal"
      && exported.join() === "navGroup,navNote,chip,page,settingsModal" && !/\$\{/.test(markupSrc.replace(/^\/\/.*$/gm, ""))
      && /if \(!registered\) \{\s*for \(const \[slot\] of MARKUP\) renderSlot\(slot, nothing\);\s*return;\s*\}/.test(client),
    JSON.stringify({ slots, exported }));
  const pageCalls = calls("pages.register");
  const pages = pageCalls.map((text) => `${field(text, "id")}@${field(text, "order")}`);
  check("pr-reviews client: pages reviews-page@1500 (first: a refused registration starts nothing), reviews-settings@500, reviews-dropdown@1000",
    pages.join() === "reviews-page@1500,reviews-settings@500,reviews-dropdown@1000"
      && /const registered = host\.pages\.register\(\{\s*id: "reviews-page"/.test(client) && /if \(!registered\) \{[^}]*return;\s*\}/.test(client),
    pages.join());
  check("pr-reviews client: the page swallows every bare key the command table declines; the dropdown is the one rung that answers false",
    /if \(!handleReviewsPageKeydown\(event\) && ctx\.handleCommandKey\(ctx\.key, \{ shiftKey: event\.shiftKey \}\)\) \{\s*event\.preventDefault\(\);\s*\}\s*return true;/.test(pageCalls[0] || "")
      && /handleKey: \(event\) => handleReviewsDropdownKeydown\(event\)/.test(pageCalls[2] || ""));
  const keys = calls("keys.bind");
  check("pr-reviews client: key o (O by shiftKey), gated by integrationOffNotice(\"prReviews\") in the opening direction only",
    keys.map((text) => field(text, "key")).join() === "o"
      && (keys[0] || "").includes('if (!(isReviewsPageOpen() && !shiftKey) && !integrationOffNotice("prReviews")) return;')
      && /if \(shiftKey\) focusNextReviewNeedingYou\(\);\s*else toggleReviewsPage\(\);/.test(keys[0] || ""));
  const nav = calls("nav.register");
  check("pr-reviews client: nav group reviews@300 over the reviews view; its toggle titled \" (o)\"",
    nav.map((text) => `${field(text, "id")}@${field(text, "order")}`).join() === "reviews@300"
      && /views: \[\{ view: "reviews", isOpen: isReviewsPageOpen \}\]/.test(nav[0] || "") && /"Reviews", " \(o\)"/.test(nav[0] || ""));
  const opener = calls("notifications.onOpen");
  check("pr-reviews client: the reviews opener (open-target.js halves); a toast click answers false so transport reads the card too",
    opener.length === 1 && opener[0].startsWith('host.notifications.onOpen("reviews"')
      && /parse: reviewsRunIdFromOpenTarget,\s*open: dispatchReviewsNotificationOpen,/.test(opener[0])
      && /openEntity\(entity\) \{\s*dispatchReviewsNotificationOpen\(reviewsRunIdFromEntity\(entity\)\);\s*return false;\s*\}/.test(opener[0]));
  const inits = ["initReviewsPage();", "initPrReviews();"].map((text) => client.indexOf(text));
  check("pr-reviews client: initReviewsPage, then initPrReviews, after every registration",
    inits[0] > Math.max(...starts) && inits[1] > inits[0], JSON.stringify({ starts, inits }));
}

finish("probe-fe-plugin-host");
