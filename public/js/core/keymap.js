// @ts-check
// core/keymap.js — the declarative key table (phase 4 increment 4.33). Every
// key the shell answers is a binding here: {id, keys, when, action,
// description, group} plus how it consumes the event. keyboard.js and search.js
// dispatch from it by context (the table names its action; the module that owns
// the handler resolves the name), plugin-host.js's keys.bind registers a
// plugin's key into the same table, the help overlay (`,` then `?`,
// keymap-help.js) renders it, scripts/gen-keybindings.mjs writes the generated
// block of docs/keybindings.md from it, and probe-fe-layering rule (t) runs
// findCollisions() over it. Pure data and pure functions: Node imports it (it
// imports only the import-free constants.js), so keep it DOM-free.
//
// A binding:
//   keys     chords, each "[Mod+]…key": Shift, Ctrl, Cmd (metaKey) and Alt
//            require the modifier, "Shift?" (etc.) takes either, "!Shift" (etc.)
//            refuses it, "Any+" takes any of the four. Unnamed: Shift either
//            way, Ctrl, Cmd and Alt up. The key is core/util.js normalizedKey's
//            ("j"/"J" by Shift, other letters lowercased, "?" stays "?") or "*",
//            any key.
//   when     {context, mode?, window?, focus?, leader?}: the dispatch site that
//            asks (KEYMAP_CONTEXTS) and the state it requires; an absent field
//            takes any value. mode "normal" | "edit" (layoutSlice vimMode),
//            window "terminal" | "other" (the active window), focus "list" |
//            "window" (window.js isListFocused), leader true | false (a `,`
//            pending).
//   action   the handler's name, resolved by the dispatching module
//            (keyboard.js ACTIONS, search.js COMMAND_ACTIONS/LEADER_ACTIONS); a
//            plugin binding carries its own run() instead (action "plugin").
//   guard    optional named runtime predicate the dispatcher checks first; false
//            passes the key on to the next binding.
//   fallthrough  the action may decline (returns false): the key goes on.
//   consume  "pd" (preventDefault), "pd+sp" (and stopPropagation) or "none":
//            applied before the action, or after it when it can decline.
//   delegate "command" | "leader": the action hands the key to that context.
//   arg      passed to the action; display: the help's key labels.
//   description, group: the help overlay's row; "" keeps a row out of it.
// Within a context the table order is the dispatch order and the first match
// wins (a declined or guarded one passes on); the contexts' own order is the
// router's (keyboard.js handleGlobalKeydown).
import { TAB_KEYS } from "./constants.js";

// The dispatch sites, in the router's precedence order. `terminal` is
// documentation: terminals.js's xterm key handler dispatches it by hand.
export const KEYMAP_CONTEXTS = Object.freeze({
  "rung:dropdown-escape": "the ladder's first rung: frame.js closed a dropdown on this Escape",
  "rung:keymap-help": "the key help overlay, while open (ladder order 50)",
  "rung:tool-frame": "the embedded browser, while open (200)",
  "rung:image-lightbox": "the image viewer, while open (300)",
  "rung:workspace-config": "the workspace settings popup, while open (400)",
  "rung:wake": "the WAKE popup, while open (600)",
  "rung:file-picker": "the file picker, while open (700)",
  "rung:workspace-search": "the workspace search overlay, while open (900)",
  "rung:ask-shortcut": "the `?` rung (1100)",
  ask: "the Ask Slack key the `?` rung and the NORMAL-mode keys ask for",
  global: "the main page, not typing, after the ladder",
  leader: "the key after `,` (main page, help, WAKE, file picker, requests console)",
  list: "the workspace list focused",
  normal: "NORMAL mode with a window active (and a focused xterm's NORMAL-mode keys)",
  fallback: "what the list or NORMAL mode passed on (also EDIT mode off a terminal)",
  command: "the bare command letters (search.js handleCommandKey)",
  terminal: "a focused xterm (terminals.js installTerminalKeyHandler dispatches it by hand)",
});

// The help overlay's and the generated doc's sections, in order.
export const KEYMAP_GROUPS = Object.freeze([
  "Modes", "Windows", "Workspaces", "Workspace list", "Commands", "Pages", "Hot loop", "Overlays", "Help",
]);

const KEYMAP_DIMS = Object.freeze(["mode", "window", "focus", "leader"]);
const MODS = ["shift", "ctrl", "meta", "alt"];
const MOD_TOKENS = { Shift: "shift", Ctrl: "ctrl", Cmd: "meta", Alt: "alt" };

// "Ctrl+d" -> {key: "d", shift: null, ctrl: true, meta: false, alt: false};
// null takes either. Throws on an unknown modifier.
export function parseChord(text) {
  const parts = String(text).split("+");
  const key = parts.pop();
  const chord = { key, shift: null, ctrl: false, meta: false, alt: false };
  for (const token of parts) {
    if (token === "Any") {
      for (const mod of MODS) chord[mod] = null;
      continue;
    }
    const not = token.startsWith("!");
    const either = token.endsWith("?");
    const name = token.replace(/^!/, "").replace(/\?$/, "");
    const mod = MOD_TOKENS[name];
    if (!mod) throw new Error(`keymap: unknown modifier ${JSON.stringify(token)} in ${JSON.stringify(text)}`);
    chord[mod] = either ? null : !not;
  }
  return chord;
}

const modsOverlap = (a, b) => MODS.every((mod) => a[mod] === null || b[mod] === null || a[mod] === b[mod]);
// Two chords can match one key press.
export function chordsOverlap(a, b) {
  return (a.key === "*" || b.key === "*" || a.key === b.key) && modsOverlap(a, b);
}
// A chord matches a concrete press {key, shift, ctrl, meta, alt} (booleans).
function chordMatches(chord, press) {
  return (chord.key === "*" || chord.key === press.key)
    && MODS.every((mod) => chord[mod] === null || chord[mod] === Boolean(press[mod]));
}

// Two whens can hold at once: the same context, and every state field either
// absent on one side or equal.
export function whenOverlaps(a, b) {
  return a?.context === b?.context && statesMeet(a, b);
}
// The state fields alone (any context).
const statesMeet = (a, b) => KEYMAP_DIMS.every((dim) => a[dim] === undefined || b[dim] === undefined || a[dim] === b[dim]);
function whenHolds(when, state) {
  return KEYMAP_DIMS.every((dim) => when[dim] === undefined || state[dim] === undefined || when[dim] === state[dim]);
}

const chordsOf = (binding) => binding.chords ?? binding.keys.map(parseChord);
const isDefault = (binding) => chordsOf(binding).every((chord) => chord.key === "*");
// A guarded or declining binding can hand the key on.
const passes = (binding) => Boolean(binding.fallthrough || binding.guard);
function keysOverlap(a, b) {
  return chordsOf(a).some((x) => chordsOf(b).some((y) => chordsOverlap(x, y)));
}

// Every collision in a list (in dispatch order): two bindings of one context
// whose keys and `when` overlap, unless the earlier one can hand the key on or
// the later one is a `*` default the earlier does not cover; a command or leader key
// an earlier binding shadows in a context that delegates to it; a main-page
// key an always-on ladder rung takes first; a main-page key an earlier step of
// the router takes first (mainPageShadows); a reused id.
// Pure; returns [{a, b, context, why}].
export function findCollisions(bindings) {
  const out = [];
  const seen = new Map();
  const byContext = new Map();
  for (const binding of bindings) {
    if (seen.has(binding.id)) out.push({ a: seen.get(binding.id).id, b: binding.id, context: binding.when.context, why: "the same id twice" });
    else seen.set(binding.id, binding);
    if (!byContext.has(binding.when.context)) byContext.set(binding.when.context, []);
    byContext.get(binding.when.context).push(binding);
  }
  for (const [context, list] of byContext) {
    list.forEach((binding, j) => {
      out.push(...pairCollisions(context, list.slice(0, j), binding));
      if (binding.delegate) out.push(...shadowCollisions(context, list.slice(0, j), binding, byContext.get(binding.delegate) || []));
    });
  }
  out.push(...rungShadows(byContext));
  out.push(...mainPageShadows(byContext));
  return out;
}

// A state's fields alone; meet() joins states (null: no state holds both).
const stateOf = (when) => Object.fromEntries(KEYMAP_DIMS.filter((dim) => when?.[dim] !== undefined).map((dim) => [dim, when[dim]]));
function meet(...states) {
  const out = {};
  for (const state of states) {
    for (const [dim, value] of Object.entries(stateOf(state))) {
      if (out[dim] !== undefined && out[dim] !== value) return null;
      out[dim] = value;
    }
  }
  return out;
}
// Every state `inner` holds in, `outer` holds in too.
const stateCovers = (outer, inner) => KEYMAP_DIMS.every((dim) => outer[dim] === undefined || outer[dim] === inner[dim]);
// Every press `y` takes, `x` takes too.
const chordCovers = (x, y) => (x.key === "*" || x.key === y.key) && MODS.every((mod) => x[mod] === null || x[mod] === y[mod]);
// Two rows that do the same thing (global.page-down and normal.page-down,
// the copy a focused xterm's NORMAL mode reaches).
const sameVerb = (a, b) => a.action === b.action && a.arg === b.arg && a.action !== "plugin";

// The main page's walk after the ladder (keyboard.js handleGlobalKeydown):
// global, then list (the list focused) or normal (NORMAL mode, a window
// focused), then fallback; `reach` is the state the router asks a step in.
const MAIN_STEPS = Object.freeze([
  { context: "global", reach: {} },
  { context: "list", reach: { focus: "list" } },
  { context: "normal", reach: { focus: "window", mode: "normal" } },
  { context: "fallback", reach: {} },
]);
// A key an earlier step takes (a row that cannot hand it on) before a later
// step's row sees it. The later steps' own rows are layered on purpose
// (fallback is what the list or NORMAL mode passed on), so such a row
// collides only on a chord an earlier row takes in every state the row is
// reached in (it can never fire on the main page), unless both do the same
// thing. A command or leader key a later step delegates is one verb wherever
// it is reached, so an earlier row that takes it in any state the delegation
// reaches it collides, unless that row takes every key the delegating row
// would (the step is not reached there: global.leader while a `,` is pending).
function mainPageShadows(byContext) {
  const out = [];
  const taken = [];
  for (const step of MAIN_STEPS) {
    const rows = byContext.get(step.context) || [];
    const earlier = taken.filter((entry) => meet(entry.state, step.reach));
    for (const target of rows) {
      const state = meet(target.when, step.reach);
      if (!state) continue;
      if (target.delegate) out.push(...delegatedShadows(step, earlier, target, state, byContext.get(target.delegate) || []));
      if (isDefault(target)) continue;
      const firsts = new Set();
      for (const chord of chordsOf(target)) {
        const first = earlier.find((entry) => chordsOf(entry.row).some((x) => chordCovers(x, chord)) && stateCovers(entry.state, state));
        if (first && !sameVerb(first.row, target)) firsts.add(first.row);
      }
      for (const first of firsts) {
        out.push({ a: first.id, b: target.id, context: step.context, why: `${target.id} can never fire on the main page: ${first.id} (${first.when.context}) takes its key first` });
      }
    }
    for (const row of rows.filter((entry) => !passes(entry))) {
      const state = meet(row.when, step.reach);
      if (state) taken.push({ row, state });
    }
  }
  return out;
}

function delegatedShadows(step, earlier, delegating, state, targets) {
  const out = [];
  for (const target of targets) {
    if (!keysOverlap(target, delegating)) continue;
    for (const { row: first, state: firstState } of earlier) {
      if (sameVerb(first, target) || !keysOverlap(first, target) || !meet(firstState, state, target.when)) continue;
      if (chordsOf(delegating).every((y) => chordsOf(first).some((x) => chordCovers(x, y)))) continue;
      out.push({ a: first.id, b: target.id, context: step.context,
        why: `${target.id} (${delegating.delegate}) is shadowed on the main page by ${first.id}, which ${first.when.context} runs before ${step.context}` });
    }
  }
  return out;
}

// The ladder's always-on rungs (no isOpen) run before the main page's rows,
// so a key they take shadows that key in the main page's contexts and in what
// those delegate to (the leader's second key, the command letters), unless
// their states are disjoint. A guarded rung row counts (its guard is a page
// state that normally holds); a declining one (fallthrough) does not, nor does
// a main-page row with the rung's own action (normal.ask: the same Ask Slack
// when the rung's guard declines).
const ALWAYS_ON_RUNGS = ["rung:dropdown-escape", "rung:ask-shortcut"];
const MAIN_CONTEXTS = ["global", "list", "normal", "fallback"];
function rungShadows(byContext) {
  const out = [];
  const reached = MAIN_CONTEXTS.flatMap((context) => (byContext.get(context) || []).flatMap((row) => [
    [row, row],
    ...(row.delegate ? (byContext.get(row.delegate) || []).map((target) => [target, row]) : []),
  ]));
  for (const context of ALWAYS_ON_RUNGS) {
    for (const first of (byContext.get(context) || []).filter((row) => !row.fallthrough)) {
      for (const [target, via] of reached) {
        if (isDefault(target) || target.action === first.action || !keysOverlap(first, target) || !keysOverlap(target, via) || !statesMeet(first.when, via.when)) continue;
        out.push({ a: first.id, b: target.id, context, why: `${target.id} is shadowed by ${first.id}, an always-on ladder rung that runs first` });
      }
    }
  }
  return out;
}

// Every press and state `b` takes, `a` takes too.
function covers(a, b) {
  return chordsOf(b).every((y) => chordsOf(a).some((x) => chordCovers(x, y)))
    && KEYMAP_DIMS.every((dim) => a.when[dim] === undefined || a.when[dim] === b.when[dim]);
}

// `later` against each earlier row of its context; a later `*` default only
// when an earlier row already takes all of it.
function pairCollisions(context, earlier, later) {
  return earlier
    .filter((first) => keysOverlap(first, later) && whenOverlaps(first.when, later.when) && !passes(first))
    .filter((first) => !isDefault(later) || covers(first, later))
    .map((first) => ({ a: first.id, b: later.id, context, why: `${later.id} can never fire where ${first.id} takes the same key first` }));
}

// A delegating row hands its keys to `targets`; an earlier row that takes one
// of their keys first shadows it here.
function shadowCollisions(context, earlier, delegating, targets) {
  const out = [];
  for (const first of earlier) {
    if (passes(first) || !whenOverlaps(first.when, delegating.when)) continue;
    for (const target of targets) {
      if (keysOverlap(first, target) && keysOverlap(target, delegating)) {
        out.push({ a: first.id, b: target.id, context, why: `${target.id} (${delegating.delegate}) is shadowed in ${context} by ${first.id}` });
      }
    }
  }
  return out;
}

// A binding's shape; a reason string, or "" when it is well formed.
export function bindingProblem(binding) {
  if (!binding || typeof binding !== "object") return "is not an object";
  if (typeof binding.id !== "string" || !binding.id.trim()) return "needs an id";
  if (!Array.isArray(binding.keys) || !binding.keys.length || !binding.keys.every((key) => typeof key === "string" && key)) return "needs keys";
  if (typeof binding.action !== "string" || !binding.action) return "needs an action name";
  return whenProblem(binding.when) || fieldProblem(binding) || (binding.chords ? "" : chordProblem(binding.keys));
}

function whenProblem(when) {
  if (!when || !Object.hasOwn(KEYMAP_CONTEXTS, when.context)) return `has an unknown context ${JSON.stringify(when?.context)}`;
  const extra = Object.keys(when).find((field) => field !== "context" && !KEYMAP_DIMS.includes(field));
  return extra ? `has an unknown when field ${JSON.stringify(extra)}` : "";
}

function fieldProblem(binding) {
  if (binding.description && !KEYMAP_GROUPS.includes(binding.group)) return `has an unknown group ${JSON.stringify(binding.group)}`;
  if (binding.consume && !["pd", "pd+sp", "none"].includes(binding.consume)) return `has an unknown consume ${JSON.stringify(binding.consume)}`;
  if (binding.delegate && !Object.hasOwn(KEYMAP_CONTEXTS, binding.delegate)) return `delegates to an unknown context ${JSON.stringify(binding.delegate)}`;
  return "";
}

function chordProblem(keys) {
  try {
    keys.forEach(parseChord);
    return "";
  } catch (error) {
    return error.message;
  }
}

const row = (id, keys, context, action, description = "", group = "", extra = {}) => ({
  id, keys, when: { context, ...extra.when }, action, description, group,
  consume: extra.consume ?? "none",
  ...Object.fromEntries(Object.entries(extra).filter(([name]) => name !== "when" && name !== "consume")),
});
const ANY = ["Any+*"];
const swallow = (id, context) => row(id, ANY, context, "stop");
const leaderRows = (prefix, context, guard) => [
  row(`${prefix}.leader`, ["*"], context, "leaderKey", "", "", { when: { leader: true }, consume: "pd", delegate: "leader", ...(guard ? { guard } : {}) }),
  row(`${prefix}.comma`, [","], context, "startLeader", "", "", { when: { leader: false }, consume: "pd", ...(guard ? { guard } : {}) }),
];

// The core table, transcribed from keyboard.js/search.js before 4.33 (the
// scratch inventory bindings-before.txt), in context then dispatch order.
export const CORE_BINDINGS = Object.freeze([
  // --- the ladder's core rungs ------------------------------------------------
  row("dropdown.escape", ["Any+Escape"], "rung:dropdown-escape", "dropdownEscape", "", "", { fallthrough: true }),
  ...leaderRows("help", "rung:keymap-help"),
  row("help.close", ["Escape"], "rung:keymap-help", "closeHelp", "Close this help", "Help", { when: { leader: false }, consume: "pd", display: ["Esc"] }),
  row("help.down", ["j", "ArrowDown"], "rung:keymap-help", "scrollHelp", "", "", { when: { leader: false }, consume: "pd", arg: 1 }),
  row("help.up", ["k", "ArrowUp"], "rung:keymap-help", "scrollHelp", "", "", { when: { leader: false }, consume: "pd", arg: -1 }),
  swallow("help.swallow", "rung:keymap-help"),
  swallow("toolframe.swallow", "rung:tool-frame"),
  row("lightbox.close", ["Any+Escape"], "rung:image-lightbox", "closeLightbox", "Close the image viewer", "Overlays", { consume: "pd", display: ["Esc"] }),
  swallow("lightbox.swallow", "rung:image-lightbox"),
  row("config.close", ["Any+Escape"], "rung:workspace-config", "closeWorkspaceConfig", "Close the workspace settings popup", "Overlays", { consume: "pd", display: ["Esc"] }),
  swallow("config.swallow", "rung:workspace-config"),
  ...leaderRows("wake", "rung:wake", "wakeNotEditing"),
  row("wake.keys", ANY, "rung:wake", "wakeKeydown"),
  row("picker.taken", ANY, "rung:file-picker", "stop", "", "", { guard: "defaultPrevented" }),
  ...leaderRows("picker", "rung:file-picker", "notInPickerInput"),
  row("picker.command", ["*"], "rung:file-picker", "commandKey", "", "", { guard: "notInPickerInput", fallthrough: true, consume: "pd", delegate: "command" }),
  swallow("picker.swallow", "rung:file-picker"),
  swallow("wsearch.swallow", "rung:workspace-search"),
  // Not while a `,` is pending (4.33): `,` then `?` is the help, whose leader
  // row this always-on rung would otherwise take first.
  row("ask.rung", ["?"], "rung:ask-shortcut", "askSlack", "", "", { when: { leader: false }, guard: "askShortcutOpen", consume: "pd" }),
  // --- the main page, after the typing guard ------------------------------------
  row("global.refocus", ["*"], "global", "refocusTerminal", "", "", { when: { mode: "edit", window: "terminal" }, guard: "terminalView", consume: "pd" }),
  row("global.copy", ["Cmd+Ctrl?+c", "Ctrl+c"], "global", "copySelection", "Copy the terminal's selection (NORMAL mode, text selected)", "Windows",
    { when: { mode: "normal", window: "terminal" }, guard: "terminalSelection", consume: "pd+sp", display: ["Cmd+c", "Ctrl+c"] }),
  row("global.escape-terminal", ["Shift+Escape"], "global", "sendEscape", "Send Escape to the focused terminal", "Modes",
    { when: { window: "terminal" }, fallthrough: true, consume: "pd+sp" }),
  row("global.page-down", ["Ctrl+d"], "global", "pageWindow", "Page the focused window down", "Windows", { consume: "pd", arg: 1 }),
  row("global.page-up", ["Ctrl+u"], "global", "pageWindow", "Page the focused window up", "Windows", { consume: "pd", arg: -1 }),
  row("global.ctrl", ["Ctrl+*"], "global", "stop"),
  row("global.mods", ["Cmd+Ctrl?+Alt?+*", "Alt+Ctrl?+*"], "global", "stop"),
  ...leaderRows("global", "global"),
  // --- the key after `,` --------------------------------------------------------
  row("leader.workspace", [...TAB_KEYS], "leader", "workspaceSlot", "Switch to the workspace in that slot (tab-strip order)", "Workspaces"),
  row("leader.help", ["?"], "leader", "toggleHelp", "Open or close this key help", "Help"),
  // --- the workspace list -------------------------------------------------------
  row("list.down", ["j", "ArrowDown"], "list", "moveList", "Move down the list", "Workspace list", { consume: "pd", arg: 1 }),
  row("list.up", ["k", "ArrowUp"], "list", "moveList", "Move up the list", "Workspace list", { consume: "pd", arg: -1 }),
  row("list.top", ["g"], "list", "listTop", "Jump to the first workspace", "Workspace list", { consume: "pd", display: ["gg"] }),
  row("list.bottom", ["G"], "list", "listBottom", "Jump to the last workspace", "Workspace list", { consume: "pd" }),
  row("list.open", ["Enter", "l", "ArrowRight"], "list", "openSelectedWorkspace", "Open the selected workspace", "Workspace list", { consume: "pd" }),
  row("list.leave", ["Escape"], "list", "leaveList", "Leave the list", "Workspace list", { consume: "pd" }),
  // --- NORMAL mode (also a focused xterm's, from terminals.js) --------------------
  row("normal.ask", ["?"], "normal", "askSlack", "", "", { guard: "askBound", consume: "pd+sp" }),
  row("normal.page-down", ["Ctrl+d"], "normal", "pageWindow", "", "", { consume: "pd+sp", arg: 1 }),
  row("normal.page-up", ["Ctrl+u"], "normal", "pageWindow", "", "", { consume: "pd+sp", arg: -1 }),
  row("normal.hot-loop", ["d", "s", "q"], "normal", "wakeContextKey", "On a terminal that owns a WAKE hot loop: d done, s sleep, q open it in WAKE", "Hot loop",
    { fallthrough: true, consume: "pd+sp" }),
  row("normal.edit", ["i"], "normal", "enterEdit", "EDIT mode: type into the focused terminal", "Modes", { consume: "pd+sp" }),
  row("normal.down", ["j", "ArrowDown"], "normal", "scrollWindow", "Scroll the focused window down", "Windows", { consume: "pd+sp", arg: 1 }),
  row("normal.up", ["k", "ArrowUp"], "normal", "scrollWindow", "Scroll the focused window up", "Windows", { consume: "pd+sp", arg: -1 }),
  row("normal.next", ["J"], "normal", "switchWindow", "Switch to the next window", "Windows", { consume: "pd+sp", arg: 1 }),
  row("normal.prev", ["K"], "normal", "switchWindow", "Switch to the previous window", "Windows", { consume: "pd+sp", arg: -1 }),
  row("normal.jump", ["g", "G"], "normal", "jumpKey", "Jump to the top / bottom of the focused window", "Windows", { consume: "pd+sp", display: ["gg", "G"] }),
  row("normal.pop-out", ["Enter"], "normal", "popOut", "Pop the focused window out to a centered overlay, and back", "Windows", { consume: "pd+sp" }),
  row("normal.escape", ["Escape"], "normal", "normalMode", "", "", { consume: "pd+sp" }),
  row("normal.command", ["*"], "normal", "commandKey", "", "", { fallthrough: true, consume: "pd+sp", delegate: "command" }),
  // --- what the list or NORMAL mode passed on --------------------------------------
  row("fallback.down", ["j", "ArrowDown"], "fallback", "scrollWindow", "", "", { consume: "pd", arg: 1 }),
  row("fallback.up", ["k", "ArrowUp"], "fallback", "scrollWindow", "", "", { consume: "pd", arg: -1 }),
  row("fallback.next", ["J"], "fallback", "scrollWindow", "", "", { when: { focus: "window" }, consume: "pd", arg: 1 }),
  row("fallback.next-list", ["J"], "fallback", "stop", "", "", { when: { focus: "list" }, consume: "pd" }),
  row("fallback.prev", ["K"], "fallback", "scrollWindow", "", "", { when: { focus: "window" }, consume: "pd", arg: -1 }),
  row("fallback.prev-list", ["K"], "fallback", "stop", "", "", { when: { focus: "list" }, consume: "pd" }),
  row("fallback.search", ["/"], "fallback", "workspaceSearch", "Find a workspace (fuzzy search)", "Workspaces", { consume: "pd" }),
  row("fallback.jump", ["g", "G"], "fallback", "jumpKey", "", "", { consume: "pd" }),
  row("fallback.escape", ["Escape"], "fallback", "clearPending", "", "", { consume: "pd" }),
  row("fallback.command", ["*"], "fallback", "commandKey", "", "", { fallthrough: true, consume: "pd", delegate: "command" }),
  // --- the bare command letters (the callers consume) ------------------------------
  row("command.picker", ["c"], "command", "togglePicker", "Toggle the file picker (open a file as a window)", "Commands"),
  row("command.config", ["p"], "command", "toggleWorkspaceConfig", "Toggle the workspace settings popup", "Commands"),
  row("command.b", ["b"], "command", "none", "Nothing, but in the requests console: mark the open request complete", "Commands"),
  row("command.hide", ["w"], "command", "hideWorkspace", "Hide the active workspace from the tab strip", "Commands"),
  row("command.browser", ["t"], "command", "openToolFrame", "Open the embedded browser", "Commands"),
  row("command.terminal", ["e"], "command", "newTerminal", "Open a new terminal in the active workspace", "Commands"),
  row("command.wake", ["q"], "command", "toggleWake", "Toggle the WAKE task queue", "Commands"),
  row("command.hot", ["y"], "command", "hotLane", "Next WAKE hot-loop event (Y: previous); in the requests console y files a feature", "Commands", { display: ["y", "Y"] }),
  row("command.unread", ["u"], "command", "oldestSlack", "Open the oldest unread Slack notification; in the requests console: file a bug", "Commands"),
  row("command.v", ["v"], "command", "none", "Nothing, but in the requests console: focus the follow-up composer", "Commands"),
  // --- a focused xterm (terminals.js dispatches these by hand) ---------------------
  row("terminal.copy", ["Cmd+Ctrl?+c", "Ctrl+c"], "terminal", "copySelection", "", "", { when: { mode: "normal" }, guard: "terminalSelection", consume: "pd+sp" }),
  row("terminal.meta", ["Cmd+Ctrl?+Alt?+*"], "terminal", "xterm", "", "", { when: { mode: "normal" } }),
  row("terminal.normal", ["Ctrl?+Alt?+*"], "terminal", "normalModeKey", "", "", { when: { mode: "normal" }, delegate: "normal" }),
  row("terminal.wake", ["Enter"], "terminal", "wakeHibernated", "EDIT mode, a hibernated terminal: wake it (the Enter is not sent)", "Modes",
    { when: { mode: "edit" }, guard: "hibernated", consume: "pd" }),
  row("terminal.shift-enter", ["Shift+Enter"], "terminal", "sendShiftEnter", "EDIT mode: send Shift+Enter (a new line in an agent's prompt)", "Modes",
    { when: { mode: "edit" }, fallthrough: true, consume: "pd" }),
  row("terminal.shift-escape", ["Shift+Escape"], "terminal", "sendEscape", "", "", { when: { mode: "edit" }, fallthrough: true, consume: "pd" }),
  row("terminal.escape", ["!Shift+Escape"], "terminal", "normalMode", "EDIT mode: back to NORMAL mode", "Modes", { when: { mode: "edit" }, consume: "pd", display: ["Esc"] }),
  row("terminal.type", ANY, "terminal", "xterm", "", "", { when: { mode: "edit" } }),
].map((binding) => Object.freeze(binding)));

// A plugin's host.keys.bind spec as a table row (plugin-host.js): `?` is the
// Ask Slack key keyboard.js asks for, any other key a command letter.
export function pluginBinding({ key, help = "", run, gate, owner, seq }) {
  return {
    id: `${owner}:${key}`,
    keys: [key],
    // The key itself, not chord syntax (a "+" is a key here); Shift either way.
    chords: [{ key, shift: null, ctrl: false, meta: false, alt: false }],
    display: [key],
    when: { context: key === "?" ? "ask" : "command" },
    action: "plugin",
    description: typeof help === "string" ? help : "",
    group: "Pages",
    consume: "none",
    source: "plugin",
    owner,
    key,
    help,
    run,
    gate,
    seq,
  };
}

// The table: the core rows, then what register() adds. lookup() is the
// dispatchers' read: the rows of a context that match a press and a state, in
// order.
export function createKeymap({ core = CORE_BINDINGS } = {}) {
  const entries = [];
  const keymap = {
    // {ok: true} or {ok: false, why}: a malformed row, or one that collides
    // with a row already in the table (it is never added).
    register(binding, owner = "core") {
      const problem = bindingProblem(binding);
      if (problem) return { ok: false, why: problem };
      const entry = { source: owner === "core" ? "core" : "plugin", ...binding, owner, chords: binding.chords ?? binding.keys.map(parseChord) };
      const clash = findCollisions([...entries, entry]).find((collision) => collision.a === entry.id || collision.b === entry.id);
      if (clash) return { ok: false, why: clash.why };
      entries.push(entry);
      return { ok: true };
    },
    list: () => [...entries],
    lookup(context, press, state = {}) {
      return entries.filter((entry) => entry.when.context === context
        && whenHolds(entry.when, state)
        && entry.chords.some((chord) => chordMatches(chord, press)));
    },
    // A failed plugin's rows leave (plugin-host.js dropOwner); the count.
    dropOwner(owner) {
      let dropped = 0;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i].owner === owner && owner !== "core") {
          entries.splice(i, 1);
          dropped += 1;
        }
      }
      return dropped;
    },
  };
  for (const binding of core) {
    const result = keymap.register(binding, "core");
    if (!result.ok) throw new Error(`keymap: core binding ${binding?.id}: ${result.why}`);
  }
  return keymap;
}

// --- the help overlay's and the generated doc's rows ---------------------------
const KEY_NAMES = { Escape: "Esc", ArrowDown: "↓", ArrowUp: "↑", ArrowRight: "→", ArrowLeft: "←" };
// "Shift+Escape" -> "Shift+Esc"; "Cmd+Ctrl?+c" -> "Cmd+c" (either-way and
// refused modifiers are not shown).
export function formatChord(text) {
  const parts = String(text).split("+");
  const key = parts.pop();
  const shown = parts.filter((token) => !token.endsWith("?") && !token.startsWith("!") && token !== "Any");
  return [...shown, KEY_NAMES[key] ?? key].join("+");
}

// Rows with a description, by KEYMAP_GROUPS, each {id, prefix, keys, joiner,
// description, owner}: prefix "," for the leader's second keys, keys the
// labels (display, else the formatted chords), owner a plugin's id.
export function keymapHelpGroups(bindings) {
  const groups = new Map(KEYMAP_GROUPS.map((group) => [group, []]));
  for (const binding of bindings) {
    if (!binding.description || !groups.has(binding.group)) continue;
    const leader = binding.when.context === "leader";
    groups.get(binding.group).push({
      id: binding.id,
      prefix: leader ? "," : "",
      keys: binding.display ?? binding.keys.map(formatChord),
      joiner: leader ? " " : " / ",
      description: binding.description,
      owner: binding.source === "plugin" ? binding.owner : "",
    });
  }
  return [...groups].filter(([, rows]) => rows.length).map(([group, rows]) => ({ group, rows }));
}

// The page's one table: core's rows, and every plugin's key through
// plugin-host.js's keys.bind.
export const keymap = createKeymap();
