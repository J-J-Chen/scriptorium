// The key table (phase 4 increment 4.33, public/js/core/keymap.js): chord
// parsing and overlap, `when` overlap, findCollisions (the pair rule, the
// passing and default exemptions, delegation shadows, reused ids),
// the main page's router order, register()'s refusals, lookup() order and
// state, the plugin rows core/plugin-host.js keys.bind registers, the static
// plugin-key reader (scripts/keymap-plugin-keys.mjs), the help groups, and the
// generated reference (scripts/gen-keybindings.mjs --check, stale on a mangled
// copy, refusing an unread key).
// The core table itself is pinned collision-free here and in
// probe-fe-layering rule (t); smoke G12 drives the help overlay in a page.
// Fictional ids only.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CORE_BINDINGS,
  KEYMAP_CONTEXTS,
  KEYMAP_GROUPS,
  bindingProblem,
  chordsOverlap,
  createKeymap,
  findCollisions,
  formatChord,
  keymap,
  keymapHelpGroups,
  parseChord,
  pluginBinding,
  whenOverlaps,
} from "../../public/js/core/keymap.js";
import { createPluginHost } from "../../public/js/core/plugin-host.js";
import { BEGIN, END, expectedBlock, renderKeymapBlock, replaceKeymapBlock } from "../../scripts/gen-keybindings.mjs";
import { pluginKeyTable, readPluginKeys } from "../../scripts/keymap-plugin-keys.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const temps = [];
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

const row = (id, keys, when, extra = {}) => ({ id, keys, when, action: "stop", ...extra });

test("parseChord: named modifiers, either-way and refused ones, Any", () => {
  assert.deepEqual(parseChord("j"), { key: "j", shift: null, ctrl: false, meta: false, alt: false });
  assert.deepEqual(parseChord("Ctrl+d"), { key: "d", shift: null, ctrl: true, meta: false, alt: false });
  assert.deepEqual(parseChord("Shift+Escape"), { key: "Escape", shift: true, ctrl: false, meta: false, alt: false });
  assert.deepEqual(parseChord("!Shift+Escape"), { key: "Escape", shift: false, ctrl: false, meta: false, alt: false });
  assert.deepEqual(parseChord("Cmd+Ctrl?+c"), { key: "c", shift: null, ctrl: null, meta: true, alt: false });
  assert.deepEqual(parseChord("Any+*"), { key: "*", shift: null, ctrl: null, meta: null, alt: null });
  assert.throws(() => parseChord("Hyper+x"), /unknown modifier "Hyper"/);
  assert.equal(formatChord("Cmd+Ctrl?+c"), "Cmd+c");
  assert.equal(formatChord("!Shift+Escape"), "Esc");
  assert.equal(formatChord("ArrowDown"), "↓");
});

test("chordsOverlap: the same key with compatible modifiers, or a wildcard", () => {
  const overlap = (a, b) => chordsOverlap(parseChord(a), parseChord(b));
  assert.equal(overlap("j", "j"), true);
  assert.equal(overlap("j", "k"), false);
  assert.equal(overlap("Ctrl+d", "d"), false, "Ctrl up vs down");
  assert.equal(overlap("Shift+Escape", "Escape"), true, "Escape takes Shift either way");
  assert.equal(overlap("Shift+Escape", "!Shift+Escape"), false);
  assert.equal(overlap("*", "x"), true);
  assert.equal(overlap("*", "Ctrl+x"), false, "a bare * keeps Ctrl, Cmd and Alt up");
  assert.equal(overlap("Any+*", "Cmd+Alt+x"), true);
});

test("whenOverlaps: one context, and each state field absent or equal", () => {
  assert.equal(whenOverlaps({ context: "normal" }, { context: "normal" }), true);
  assert.equal(whenOverlaps({ context: "normal" }, { context: "fallback" }), false);
  assert.equal(whenOverlaps({ context: "global", mode: "edit" }, { context: "global", mode: "normal" }), false);
  assert.equal(whenOverlaps({ context: "global", mode: "edit" }, { context: "global", window: "terminal" }), true);
  assert.equal(whenOverlaps({ context: "fallback", focus: "list" }, { context: "fallback", focus: "window" }), false);
  assert.equal(whenOverlaps({ context: "global", leader: true }, { context: "global" }), true);
});

test("findCollisions: overlapping keys and whens in one context collide", () => {
  const found = findCollisions([row("acme.a", ["j"], { context: "normal" }), row("acme.b", ["j", "x"], { context: "normal" })]);
  assert.equal(found.length, 1);
  assert.match(found[0].why, /acme\.b can never fire where acme\.a takes the same key first/);
  assert.deepEqual(findCollisions([row("acme.a", ["j"], { context: "normal" }), row("acme.b", ["j"], { context: "list" })]), [], "two contexts");
  assert.deepEqual(findCollisions([row("acme.a", ["j"], { context: "global", mode: "edit" }), row("acme.b", ["j"], { context: "global", mode: "normal" })]), [], "disjoint modes");
  assert.deepEqual(findCollisions([row("acme.a", ["Ctrl+j"], { context: "normal" }), row("acme.b", ["j"], { context: "normal" })]), [], "disjoint modifiers");
});

test("findCollisions: an earlier row that can pass the key on, and a later * default, are allowed", () => {
  const normal = { context: "normal" };
  assert.deepEqual(findCollisions([row("acme.a", ["j"], normal, { fallthrough: true }), row("acme.b", ["j"], normal)]), [], "a declining row");
  assert.deepEqual(findCollisions([row("acme.a", ["j"], normal, { guard: "acmeGuard" }), row("acme.b", ["j"], normal)]), [], "a guarded row");
  assert.deepEqual(findCollisions([row("acme.a", ["j"], normal), row("acme.b", ["*"], normal)]), [], "a default after a key");
  assert.equal(findCollisions([row("acme.a", ["*"], normal), row("acme.b", ["j"], normal)]).length, 1, "a key after a default");
  assert.equal(findCollisions([row("acme.a", ["Any+*"], normal), row("acme.b", ["*"], normal)]).length, 1, "a default an earlier default covers");
  assert.deepEqual(findCollisions([row("acme.a", ["*"], normal), row("acme.b", ["Any+*"], normal)]), [], "a wider default after a narrower one");
});

test("findCollisions: a delegated context's key that an earlier row takes is shadowed; a reused id fails", () => {
  const rows = [
    row("acme.j", ["j"], { context: "normal" }),
    row("acme.delegate", ["*"], { context: "normal" }, { fallthrough: true, delegate: "command" }),
    row("acme.cmd-j", ["j"], { context: "command" }),
    row("acme.cmd-x", ["x"], { context: "command" }),
  ];
  const found = findCollisions(rows);
  assert.equal(found.length, 1);
  assert.match(found[0].why, /acme\.cmd-j \(command\) is shadowed in normal by acme\.j/);
  const reused = findCollisions([row("acme.a", ["x"], { context: "command" }), row("acme.a", ["y"], { context: "command" })]);
  assert.deepEqual(reused.map((c) => c.why), ["the same id twice"]);
});

test("findCollisions: an always-on ladder rung shadows a main-page key it takes first, unless it hands the key on or its state is disjoint", () => {
  const swap = (id, change) => CORE_BINDINGS.map((binding) => (binding.id === id ? { ...binding, ...change(binding) } : binding));
  const ask = findCollisions(swap("ask.rung", (binding) => ({ when: { context: binding.when.context } })));
  assert.deepEqual(ask.map((c) => `${c.a} ${c.b}`), ["ask.rung leader.help"], "without leader:false the rung takes , then ?");
  const escape = findCollisions(swap("dropdown.escape", () => ({ fallthrough: false }))).map((c) => c.b);
  assert.ok(escape.includes("normal.escape") && escape.includes("list.leave"), escape.join());
  const rows = [
    row("acme.rung", ["x"], { context: "rung:ask-shortcut", leader: false }, { action: "acmeAsk" }),
    row("acme.leader", ["*"], { context: "global", leader: true }, { delegate: "leader" }),
    row("acme.lead-x", ["x"], { context: "leader" }),
    row("acme.normal-y", ["y"], { context: "normal" }),
    row("acme.normal-ask", ["x"], { context: "normal" }, { action: "acmeAsk" }),
  ];
  assert.deepEqual(findCollisions(rows), [], "leader:false meets no leader key; y is free; the rung's own action is no shadow");
  const shadowed = findCollisions([...rows, row("acme.normal-x", ["x"], { context: "normal" })]);
  assert.deepEqual(shadowed.filter((c) => c.a === "acme.rung").map((c) => c.b), ["acme.normal-x"]);
});

test("findCollisions: the main page's router order (global, then list or normal, then fallback) shadows a later step's row and its delegated letters", () => {
  const before = (id, extra) => CORE_BINDINGS.flatMap((binding) => (binding.id === id ? [extra, binding] : [binding]));
  const pluginX = pluginBinding({ key: "x", owner: "acme-notes", run() {} });
  const pairs = (rows) => findCollisions(rows).map((c) => `${c.a} ${c.b}`);
  assert.deepEqual(pairs([...before("global.leader", row("acme.gx", ["x"], { context: "global" })), pluginX]),
    ["acme.gx acme-notes:x", "acme.gx acme-notes:x"], "via normal.command and fallback.command");
  assert.deepEqual(pairs([...before("list.down", row("acme.lx", ["x"], { context: "list" })), pluginX]), ["acme.lx acme-notes:x"], "the list focused: before fallback.command");
  assert.deepEqual(pairs(before("global.leader", row("acme.gj", ["j"], { context: "global" }))),
    ["acme.gj leader.workspace", "acme.gj list.down", "acme.gj normal.down", "acme.gj fallback.down"]);
  assert.deepEqual(pairs(before("global.leader", row("acme.gj", ["ArrowDown"], { context: "global", mode: "edit" }))), [],
    "an EDIT-mode ArrowDown leaves NORMAL mode's, and the list's and fallback's are still reached");
  assert.deepEqual(pairs(before("global.page-down", row("acme.ctrl-d", ["Ctrl+d"], { context: "global" }))),
    ["acme.ctrl-d global.page-down", "acme.ctrl-d normal.page-down"], "the first row of the walk that takes Ctrl+d, not the page key");
  const scoped = [
    row("acme.leader", ["*"], { context: "global", leader: true }, { delegate: "leader" }),
    row("acme.list-j", ["j"], { context: "list" }),
    row("acme.normal-j", ["j"], { context: "normal" }),
    row("acme.fallback-j", ["j"], { context: "fallback" }),
    row("acme.command", ["*"], { context: "fallback" }, { fallthrough: true, delegate: "command" }),
    row("acme.cmd-x", ["x"], { context: "command" }),
  ];
  assert.deepEqual(findCollisions(scoped), [], "list and normal never both run; fallback's j is layered; the leader takes every key the delegation would");
  assert.deepEqual(pairs([...scoped, row("acme.normal-x", ["x"], { context: "normal" }, { action: "acmeOther" })]), ["acme.normal-x acme.cmd-x"]);
  assert.deepEqual(pairs([...scoped, row("acme.normal-x", ["x"], { context: "normal" })]), [], "a row that does what the letter does is no shadow");
  const table = createKeymap({ core: before("global.leader", row("acme.gx", ["x"], { context: "global" })) });
  assert.match(table.register(pluginX, "acme-notes").why, /acme-notes:x \(command\) is shadowed on the main page by acme\.gx/);
});

test("the core table: well formed, collision-free, every context and group known, the help key and ? as designed", () => {
  for (const binding of CORE_BINDINGS) assert.equal(bindingProblem(binding), "", binding.id);
  assert.deepEqual(findCollisions(CORE_BINDINGS), []);
  const contexts = new Set(CORE_BINDINGS.map((binding) => binding.when.context));
  for (const context of contexts) assert.ok(Object.hasOwn(KEYMAP_CONTEXTS, context), context);
  for (const binding of CORE_BINDINGS.filter((entry) => entry.description)) assert.ok(KEYMAP_GROUPS.includes(binding.group), binding.id);
  const help = CORE_BINDINGS.filter((binding) => binding.when.context === "leader" && binding.keys.includes("?"));
  assert.deepEqual(help.map((binding) => binding.action), ["toggleHelp"]);
  assert.ok(!CORE_BINDINGS.some((binding) => binding.when.context === "command" && binding.keys.includes("?")), "? is not a core command letter");
  assert.ok(!CORE_BINDINGS.some((binding) => binding.when.context === "ask"), "the ask context is the slack plugin's");
});

test("register: refuses a malformed row and a collision, and the table stays as it was", () => {
  const table = createKeymap();
  const size = table.list().length;
  assert.deepEqual(table.register({ id: "acme.none", keys: [], when: { context: "command" }, action: "stop" }), { ok: false, why: "needs keys" });
  assert.match(table.register(row("acme.where", ["x"], { context: "acme-nowhere" })).why, /unknown context "acme-nowhere"/);
  assert.match(table.register(row("acme.field", ["x"], { context: "command", acme: 1 })).why, /unknown when field "acme"/);
  assert.match(table.register(row("acme.group", ["x"], { context: "command" }, { description: "Acme", group: "Acme" })).why, /unknown group "Acme"/);
  assert.match(table.register(row("acme.mod", ["Hyper+x"], { context: "command" })).why, /unknown modifier/);
  assert.match(table.register(row("acme.c", ["c"], { context: "command" }), "acme-notes").why, /acme\.c can never fire where command\.picker/);
  assert.equal(table.list().length, size);
  assert.deepEqual(table.register(row("acme.x", ["x"], { context: "command" }), "acme-notes"), { ok: true });
  assert.equal(table.list().at(-1).source, "plugin");
  assert.equal(table.dropOwner("acme-notes"), 1);
  assert.equal(table.dropOwner("core"), 0, "core rows never drop");
  assert.equal(table.list().length, size);
});

test("lookup: a context's rows matching the press and state, in table order", () => {
  const press = (key, mods = {}) => ({ key, shift: false, ctrl: false, meta: false, alt: false, ...mods });
  assert.deepEqual(keymap.lookup("normal", press("j")).map((r) => r.id), ["normal.down", "normal.command"]);
  assert.deepEqual(keymap.lookup("normal", press("d", { ctrl: true })).map((r) => r.id), ["normal.page-down"]);
  assert.deepEqual(keymap.lookup("fallback", press("J", { shift: true }), { focus: "list" }).map((r) => r.id), ["fallback.next-list", "fallback.command"]);
  assert.deepEqual(keymap.lookup("fallback", press("J", { shift: true }), { focus: "window" }).map((r) => r.id), ["fallback.next", "fallback.command"]);
  assert.deepEqual(keymap.lookup("global", press("x"), { leader: true, mode: "normal", window: "other" }).map((r) => r.id), ["global.leader"]);
  assert.deepEqual(keymap.lookup("global", press("x", { meta: true }), { leader: false }).map((r) => r.id), ["global.mods"]);
  assert.deepEqual(keymap.lookup("global", press("x", { ctrl: true }), { leader: false }).map((r) => r.id), ["global.ctrl"]);
  assert.deepEqual(keymap.lookup("leader", press("?")).map((r) => r.id), ["leader.help"]);
  assert.deepEqual(keymap.lookup("rung:keymap-help", press("Escape"), { leader: false }).map((r) => r.id), ["help.close", "help.swallow"]);
});

test("plugin rows: keys.bind registers into the host's table, ? as the ask context, with its refusals kept", () => {
  const table = createKeymap();
  const logs = [];
  const host = createPluginHost({ keymap: table, log: (...args) => logs.push(args.join(" ")) });
  const acme = host.forOwner("acme-notes");
  assert.equal(acme.keys.bind({ key: "x", help: "Notes", run() {} }), true);
  assert.equal(acme.keys.bind({ key: "?", help: "Ask notes", run() {} }), true);
  assert.equal(host.forOwner("acme-chat").keys.bind({ key: "x", run() {} }), false);
  assert.equal(acme.keys.bind({ key: "c", run() {} }), false);
  assert.equal(acme.keys.bind({ key: "Y", run() {} }), false);
  const rows = table.list().filter((entry) => entry.source === "plugin");
  assert.deepEqual(rows.map((entry) => `${entry.id}@${entry.when.context}`), ["acme-notes:x@command", "acme-notes:?@ask"]);
  assert.deepEqual(host.keys.list().map((binding) => binding.key), ["x", "?"]);
  const commandRows = table.list().filter((entry) => entry.when.context === "command");
  assert.ok(commandRows.findIndex((entry) => entry.source === "plugin") > commandRows.findLastIndex((entry) => entry.source === "core"),
    "a plugin's letter is a command row after every core letter (handleCommandKey's lookup order)");
  assert.ok(logs.some((line) => line.includes("already bound by acme-notes; the first binding wins")));
  assert.ok(logs.some((line) => line.includes('key "c" from acme-notes: is a core key')));
  assert.equal(host.dropOwner("acme-notes").keys, 2);
  assert.equal(table.list().some((entry) => entry.owner === "acme-notes"), false);
  // A row the table refuses (a collision with a core row outside CORE_KEYS) is a conflict.
  const strict = createKeymap({ core: [...CORE_BINDINGS, row("acme.core-x", ["x"], { context: "command" })] });
  const strictHost = createPluginHost({ keymap: strict, log: () => {} });
  assert.equal(strictHost.forOwner("acme-notes").keys.bind({ key: "x", run() {} }), false);
  assert.match(strictHost.status().conflicts.at(-1).why, /acme-notes:x can never fire where acme\.core-x/);
  assert.deepEqual(pluginBinding({ key: "+", owner: "acme-notes" }).chords, [{ key: "+", shift: null, ctrl: false, meta: false, alt: false }]);
});

test("the plugin-key reader: any host name and a destructured keys are read; what it cannot read is unread, and the generator refuses it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-keymap-"));
  temps.push(dir);
  const client = path.join(dir, "plugins/acme-board/client");
  fs.mkdirSync(client, { recursive: true });
  fs.writeFileSync(path.join(client, "index.js"), [
    "/* host.keys.bind({ key: \"k\" }) is a comment */",
    "export function activate(api) {",
    "  api.keys.bind({ key: \"n\", help: \"Board\", run() { const inner = { key: \"w\" }; return inner; } });",
    "  const { keys } = api;",
    "  keys.bind({ key: 'j', help: 'Board list', run() {} });",
    "  keys?.bind({ key: \"x\", help: \"Board (x: close)\" });",
    "  api.keys.bind({ key: KEY });",
    "  api.keys.bind({ key, run() {} });",
    "  api.keys.bind(spec);",
    "  const bound = api.keys.bind;",
    "  api.keys.bind.call(api.keys, { key: \"y\" });",
    "}",
    "",
  ].join("\n"));
  const read = readPluginKeys(dir);
  assert.deepEqual(read.keys.map((k) => `${k.owner}:${k.key}:${k.help}`), ["acme-board:n:Board", "acme-board:j:Board list", "acme-board:x:Board (x: close)"]);
  assert.deepEqual(read.unread.map((u) => u.line), [7, 8, 9, 10, 11]);
  const { refused, unread } = pluginKeyTable(dir);
  assert.equal(unread.length, 5);
  assert.deepEqual(refused.map((r) => r.key), ["j"], "a plugin j: NORMAL mode's and the fallback's j take it first");
  assert.throws(() => expectedBlock(dir), /refused acme-board:j/);
  fs.writeFileSync(path.join(client, "index.js"), "export function activate(api) {\n  api.keys.bind({ key: KEY });\n}\n");
  assert.throws(() => expectedBlock(dir), /cannot be read from its source.*plugins\/acme-board\/client\/index\.js:2/);
  assert.deepEqual(readPluginKeys(ROOT).unread, [], "every plugin's key in this tree is read");
});

test("help groups: described rows by group order, the leader's prefix, a plugin's owner", () => {
  const table = createKeymap();
  table.register(pluginBinding({ key: "x", help: "Notes", owner: "acme-notes", run() {} }), "acme-notes");
  const groups = keymapHelpGroups(table.list());
  assert.deepEqual(groups.map((group) => group.group), KEYMAP_GROUPS.filter((name) => groups.some((group) => group.group === name)));
  const rowsById = new Map(groups.flatMap((group) => group.rows).map((entry) => [entry.id, entry]));
  assert.deepEqual(rowsById.get("leader.help"), { id: "leader.help", prefix: ",", keys: ["?"], joiner: " ", description: "Open or close this key help", owner: "" });
  assert.equal(rowsById.get("acme-notes:x").owner, "acme-notes");
  assert.equal(rowsById.has("normal.command"), false, "plumbing rows stay out");
});

test("gen-keybindings: the doc's block is current, a stale copy fails --check, and a missing block throws", () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, "scripts/gen-keybindings.mjs"), "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.match(out, /current/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rv-keymap-"));
  temps.push(dir);
  const copy = path.join(dir, "keybindings.md");
  const doc = fs.readFileSync(path.join(ROOT, "docs/keybindings.md"), "utf8");
  fs.writeFileSync(copy, replaceKeymapBlock(doc, renderKeymapBlock([{ group: "Acme", rows: [] }])));
  assert.throws(() => execFileSync(process.execPath, [path.join(ROOT, "scripts/gen-keybindings.mjs"), "--check", "--doc", copy], { cwd: ROOT, stdio: "pipe" }), /stale/);
  execFileSync(process.execPath, [path.join(ROOT, "scripts/gen-keybindings.mjs"), "--doc", copy], { cwd: ROOT, stdio: "pipe" });
  assert.equal(fs.readFileSync(copy, "utf8"), doc);
  assert.throws(() => replaceKeymapBlock("no block here", "x"), new RegExp(`no ${BEGIN} … ${END} block`));
});
