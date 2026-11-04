// wake/list.js — the compact WAKE strip at the top of the left pane and the ☼
// toggle's badge (the facade is ../wake.js): oldest/at-risk hot loops, then
// SLEEPING (wake/sleep.js's rows), then awake cool tasks (Tray then Today).
// Each section is bounded. Hot preserves its oldest-first twenty-row projection;
// Sleeping shows the next eight returns (the ledger holds the rest); normal rows
// window around the focused (or last acted-on) task's immutable id so that row
// stays visible across repaints.
//
// The strip renders through core/html.js: heads and rows are direct children
// of #wakeStrip, each keeping its node by key (renderKeyed: a section head by
// its group, a row by its task id), so a repaint never moves the focused row.
//
// A hot row's text is the server's task title (agentLabel), which names the workspace
// AND the terminal within it — sibling agents must not read alike, since the row
// is a click target that navigates to one of them. The FE deliberately does not
// re-derive that label: the store is the source of truth for what a row says, as
// with every other projected field. Loops whose title predates a rename are
// refreshed server-side by hotRetitle, driven from the boot reconcile.

import { overlaysSlice } from "../core/state.js";
import { normalizedKey } from "../core/util.js";
import { setStatus } from "../core/persistence.js";
import { html, nothing, render, renderKeyed } from "../core/html.js";
import { focusWorkspace } from "../window.js";
import { tasks, tasksEnabled, hotList, sleepingList, todayList, wakeTaskList, currentHotTaskId } from "./model.js";
import { command, doneWithStatus, focusTerminal, focusWakeDialog, isWakeOpen, toggle } from "./detail.js";
import {
  STRIP_VERB_KEYS, consumeKey, handleStripRowKeydown, handleWakeStripSleepKeydown, leaveStrip,
  openSleepingTask, paintSleepRow, paintStripRow, stripRowKeyFront,
} from "./sleep.js";

const $ = (id) => document.getElementById(id);
let wakeStripEl = null;
let sleepRepaintTimer = null; // minute tick for the Sleeping group's relative labels
let lastWakeTaskVisitId = null; // immutable id of the strip task row last clicked/acted on

// The ☼ topbar toggle carries a live count of in-flight hot loops. It sits above
// the Slack Messages / requests overlays that occlude the in-pane strip, so it is the
// surface that survives them (the strip stays for when the sidebar IS visible).
// Pure read of hotList(); the new-arrival PULSE is fired from the delta path only.
export function updateWakeToggleBadge() {
  const badge = $("wakeToggleBadge");
  if (!badge) return;
  const n = hotList().length;
  badge.textContent = n ? String(n) : "";
  badge.hidden = n === 0;
  // The badge span is aria-hidden (decorative); carry the count in the button's
  // accessible name so assistive tech hears "3 loops waiting", not a bare glyph.
  const btn = $("wakeToggle");
  if (btn) {
    btn.setAttribute("aria-label", n ? `${n} loop${n === 1 ? "" : "s"} waiting — Open WAKE tasks` : "Open WAKE tasks");
  }
}

// Pulse the toggle when a hot loop ARRIVES via a delta (a fresh completion/waiting,
// or a slept loop reopening) — never on the boot snapshot for a re-hydrated loop, so a
// reconnect/restart does not animate every existing loop (mirrors the boot-silent rule).
// The one snapshot exception is a SPOOL-RECOVERED loop (see pulseRecoveredHotLoops).
export function pulseWakeToggle() {
  const btn = $("wakeToggle");
  if (!btn || btn.hidden) return;
  btn.classList.remove("wake-toggle-pulse");
  void btn.offsetWidth; // reflow so a back-to-back arrival restarts the animation
  btn.classList.add("wake-toggle-pulse");
}

// A completion/waiting that landed during a server-restart down-window is recovered by
// the server's signal-spool replay AT BOOT — so it reaches this tab only inside the
// reconnect SNAPSHOT, where the delta arrival pulse above never runs, and the badge
// count would silently tick up (the recurring "the terminal finished but I got no wake
// — there was a restart"). The server flags such loops `recoveredPulse`; pulse the ☼
// once for them. Deduped by (id, createdAt) in localStorage so a second tab, a plain
// reconnect, or a later restart re-serving the same loop never re-pulses it — only a
// genuinely-new recovered loop (fresh createdAt) does.
const PULSED_RECOVERED_KEY = "wake:pulsedRecovered";
const PULSED_RECOVERED_CAP = 200;

function loadPulsedRecoveredKeys() {
  try {
    const raw = localStorage.getItem(PULSED_RECOVERED_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.filter((k) => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function savePulsedRecoveredKeys(keys) {
  try {
    // Set preserves insertion order — keep the most recent keys under the cap so the
    // ledger can't grow without bound across a long-lived install.
    localStorage.setItem(
      PULSED_RECOVERED_KEY,
      JSON.stringify([...keys].slice(-PULSED_RECOVERED_CAP)),
    );
  } catch {
    /* private mode / quota — the pulse is best-effort, never fail the snapshot */
  }
}

export function rememberRecoveredHotLoop(task) {
  if (
    task?.lane !== "hot" ||
    task.state !== "open" ||
    !task.recoveredPulse
  ) {
    return false;
  }
  const seen = loadPulsedRecoveredKeys();
  const key = `${task.id}@${task.createdAt || 0}`;
  if (seen.has(key)) return false;
  seen.add(key);
  savePulsedRecoveredKeys(seen);
  return true;
}

export function pulseRecoveredHotLoops() {
  let fresh = false;
  const seen = loadPulsedRecoveredKeys();
  for (const t of tasks.values()) {
    if (t?.lane !== "hot" || t.state !== "open" || !t.recoveredPulse) continue;
    const key = `${t.id}@${t.createdAt || 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    fresh = true;
  }
  if (!fresh) return;
  savePulsedRecoveredKeys(seen);
  pulseWakeToggle(); // one pulse covers any number of recovered loops; badge shows count
}

const STRIP_HOT_ROWS = 20;
const STRIP_SLEEP_ROWS = 8;
const STRIP_SECTION_ROWS = 6;

function stripWindow(items, anchorId, size = STRIP_SECTION_ROWS) {
  if (items.length <= size) return items;
  const anchorIndex = items.findIndex((item) => item.id === anchorId);
  if (anchorIndex < size) return items.slice(0, size);
  const start = Math.min(anchorIndex - size + 1, items.length - size);
  return items.slice(start, start + size);
}

const STRIP_GROUPS = ["hot", "sleeping", "tasks"];
// Each group's FULL id list as last painted (not just the shown slice): when a
// focused row's task leaves the strip, its successor comes from here.
let paintedStripGroups = { hot: [], sleeping: [], tasks: [] };

// The strip element that owns keyboard focus: a task-backed row (hot, sleeping
// or awake task) by its immutable id, or a section head by its group. The
// repaint restores exactly that, whichever group the task is in now.
function focusedStripTarget() {
  const el = document.activeElement;
  if (!wakeStripEl || !el || !wakeStripEl.contains(el)) return null;
  const row = el.closest("[data-task-id]");
  if (row) return { taskId: row.dataset.taskId || null, group: null };
  const head = el.closest(".wake-strip-head");
  if (!head) return null;
  return {
    taskId: null,
    group: STRIP_GROUPS.find((name) => head.classList.contains(name)) || null,
    keyContext: head.dataset.keyContext === "1",
  };
}

// Where focus goes after this paint. A task still listed keeps it, in whichever
// group it is now (a sleeper woken by p/w or its timer is now a Hot or Tasks
// row). A task that left the strip (d/x, finished elsewhere) hands it to the
// next row of the group it was painted in (else the previous one), else to
// that group's head. Never <body>, where the next d/s/q would reach the
// normal-mode router and act on the ACTIVE terminal's hot loop instead.
function stripFocusRestore(target, groups) {
  if (!target?.taskId) return target;
  // Focus came from a row, so a head that inherits it is a key context.
  const now = STRIP_GROUPS.find((name) => groups[name].includes(target.taskId));
  if (now) return { taskId: target.taskId, group: now, keyContext: true };
  const was = STRIP_GROUPS.find((name) => paintedStripGroups[name].includes(target.taskId));
  if (!was) return { taskId: null, group: null, keyContext: true };
  const before = paintedStripGroups[was];
  const listed = new Set(groups[was]);
  const at = before.indexOf(target.taskId);
  const next =
    before.slice(at + 1).find((id) => listed.has(id)) ||
    before.slice(0, at).reverse().find((id) => listed.has(id)) ||
    null;
  return { taskId: next, group: was, keyContext: true };
}

function stripTaskGlyph(task) {
  if (task.state === "today") {
    return String(todayList().findIndex((candidate) => candidate.id === task.id) + 1);
  }
  if (["watermark", "signal", "resurface"].includes(task.surfaceReason)) return "⚡";
  if (task.surfaceReason === "backstop") return "⏳";
  if (task.surfaceReason === "date" || task.surfaceReason === "parole") return "⏰";
  return "·";
}

const HEAD_LOOKS = {
  hot: { glyph: "☼", title: "Open WAKE (q) — y visits the next hot loop, Shift+Y the previous" },
  sleeping: { glyph: "☾", title: "Open the WAKE ledger (dormant tasks, soonest first)" },
  tasks: { glyph: "◇", title: "Open WAKE (q)" },
};

// A head's keyContext (see handleWakeStripHeadKeydown) lives on its node, which
// a repaint keeps.
function paintStripHead(element, { group, count, more, after }) {
  const look = HEAD_LOOKS[group];
  const className = `wake-strip-head ${group}${after ? " after-section" : ""}`;
  if (element.className !== className) element.className = className;
  if (element.title !== look.title) element.title = look.title;
  render(html`<span class="glyph">${look.glyph}</span> ${group} <span class="c">${count}</span>${
    more > 0 ? html`<span class="wake-strip-more">+${more}</span>` : nothing}`, element);
}

function paintHotRow(element, { it, current }) {
  const waiting = it.hotType === "waiting-for-input";
  paintStripRow(element, {
    className: `wake-strip-row wake-strip-hot-row${it.hotDim ? " dim" : ""}${waiting ? " waiting" : ""}${current ? " current" : ""}`,
    taskId: it.id,
    term: it.sourceRef?.key || "",
    current,
    title: `${it.title ?? ""} — ${waiting ? "waiting for input" : "completed"}${current ? " · you're here" : ""} · Enter/p visit · d done · s sleep · w wait · y park · x drop · q details`,
    content: html`
        <span class="g">${waiting ? "⌨" : "⚙"}</span><span class="nm">${it.title || "agent"}</span>`,
  });
}

function paintTaskRow(element, { it }) {
  const stateLabel = it.state === "today" ? "today" : "tray";
  paintStripRow(element, {
    className: `wake-strip-row wake-strip-task-row ${stateLabel}`,
    taskId: it.id,
    title: `${it.title ?? ""} — ${stateLabel} · d done · s sleep · w wait · y park · x drop · p pick · q details`,
    content: html`
          <span class="g">${stripTaskGlyph(it)}</span><span class="nm">${it.title || "(untitled)"}</span><span class="lane">${stateLabel}</span>`,
  });
}

const STRIP_PAINTERS = { head: paintStripHead, hot: paintHotRow, sleep: paintSleepRow, task: paintTaskRow };

// One group's head and its shown rows (`rows`, a window of `all`); `extra(it)`
// adds a row's own fields.
function pushStripGroup(entries, group, all, rows, kind, extra) {
  if (!all.length) return;
  const after = entries.length > 0;
  entries.push({ key: `head:${group}`, kind: "head", group, count: all.length, more: all.length - rows.length, after });
  for (const it of rows) entries.push({ key: `row:${it.id}`, kind, it, ...extra(it) });
}

function stripEntries({ hot, sleeping, normal }, restore, currentHotId) {
  const entries = [];
  pushStripGroup(entries, "hot", hot, hot.slice(0, STRIP_HOT_ROWS), "hot",
    (it) => ({ current: Boolean(currentHotId) && it.id === currentHotId }));
  // Directly under Hot: what comes back next. The next eight returns, unless a
  // focused sleeper sits further down: the slice then follows it, so the row
  // under the keyboard never vanishes.
  const nowMs = Date.now();
  pushStripGroup(entries, "sleeping", sleeping,
    stripWindow(sleeping, restore?.group === "sleeping" ? restore.taskId : null, STRIP_SLEEP_ROWS),
    "sleep", () => ({ nowMs }));
  // A focused row of THIS group anchors the window; a focused row elsewhere
  // (or none) leaves it on the row last clicked or acted on.
  pushStripGroup(entries, "tasks", normal,
    stripWindow(normal, (restore?.group === "tasks" ? restore.taskId : null) || lastWakeTaskVisitId),
    "task", () => ({}));
  return entries;
}

// A task delta repaints the strip. If a strip element owned keyboard focus and
// its task is still listed, its row is the same node and keeps the focus; a
// row whose task left hands it to its group's next row, else to a head (heads
// eat the row verbs), so a subsequent d/s/x cannot land on the row that merely
// slid into its old position. The rendering rule: a re-render never moves
// focus out of the strip.
function restoreStripFocus(restore) {
  const row = restore.taskId
    ? [...wakeStripEl.querySelectorAll("[data-task-id]")]
      .find((candidate) => candidate.dataset.taskId === restore.taskId)
    : null;
  const target =
    row ||
    (restore.group && wakeStripEl.querySelector(`.wake-strip-head.${restore.group}`)) ||
    wakeStripEl.querySelector(".wake-strip-head");
  if (target && !row && restore.keyContext) target.dataset.keyContext = "1";
  if (target && document.activeElement !== target) target.focus({ preventScroll: true });
}

export function renderStrip(currentHotId = currentHotTaskId()) {
  if (!wakeStripEl) return;
  if (!tasksEnabled()) {
    wakeStripEl.hidden = true;
    return;
  }
  const lists = { hot: hotList(), sleeping: sleepingList(), normal: wakeTaskList() };
  scheduleSleepRepaint(lists.sleeping.length > 0);
  const groups = {
    hot: lists.hot.map((it) => it.id),
    sleeping: lists.sleeping.map((it) => it.id),
    tasks: lists.normal.map((it) => it.id),
  };
  const restore = stripFocusRestore(focusedStripTarget(), groups);
  paintedStripGroups = groups;
  const entries = stripEntries(lists, restore, currentHotId);
  // (An emptied strip can hold no focus; with no hot loop left either, a stray
  // d/s/q has no loop to act on.)
  wakeStripEl.hidden = entries.length === 0;
  renderKeyed(wakeStripEl, entries, {
    key: (entry) => entry.key,
    tag: "button",
    update: (element, entry) => STRIP_PAINTERS[entry.kind](element, entry),
  });
  if (restore && entries.length) restoreStripFocus(restore);
}

// Relative labels ("in 23m") go stale as time passes with no task delta, so
// repaint on the next wall-clock minute while sleepers are listed and the page
// is visible (visibilitychange repaints on return). renderStrip re-arms it.
function scheduleSleepRepaint(hasSleepers) {
  window.clearTimeout(sleepRepaintTimer);
  sleepRepaintTimer = null;
  if (!hasSleepers || document.visibilityState === "hidden") return;
  sleepRepaintTimer = window.setTimeout(() => {
    sleepRepaintTimer = null;
    renderStrip();
  }, 60e3 - (Date.now() % 60e3) + 50);
}

// A focused hot row (Tab, or a sleeper that woke under the keyboard) is the
// same explicit context for ITS loop as the modal's day row: Enter/p visit its
// terminal, d/x/s/w/y/q act on it. Every verb is consumed, even when the loop
// already cleared, so none reaches the normal-mode router's d/s/q on the
// ACTIVE terminal's loop (a different task from the row in focus).
const VERB_OF_KEY = new Map([["s", "sleep"], ["w", "wait"], ["y", "park"]]);
const visitLoop = (task) => focusTerminal(task.sourceRef?.key);
const editInModal = (task, row, key) => toggle(true, { taskId: task.id, verb: VERB_OF_KEY.get(key) });
const HOT_ROW_VERBS = new Map([
  ["Enter", visitLoop],
  ["p", visitLoop],
  ["d", (task) => doneWithStatus(task.id)],
  ["x", (task) => command("drop", { id: task.id })],
  ["s", editInModal],
  ["w", editInModal],
  ["y", editInModal],
  ["q", (task, row) => {
    row.blur();
    toggle(true, { taskId: task.id });
    focusWakeDialog();
  }],
]);
const isOpenLoop = (task) => task.state === "open";

function handleWakeStripHotKeydown(event, row) {
  return handleStripRowKeydown(event, row, HOT_ROW_VERBS, isOpenLoop);
}

// A section head names no task. When a repaint handed it the strip's keyboard
// focus (the focused row's task left and its group has no other row) it is
// still the strip context, so it eats the row verbs, and Enter and q open it as
// a click does. A head focused any other way (a mouse click leaves Chrome's
// focus on it, under WAKE and after WAKE closes) is no context: its keys reach
// the normal-mode router exactly as before the strip owned keys. With WAKE open
// the modal's router owns every key.
function handleWakeStripHeadKeydown(event, head) {
  if (event.metaKey || event.ctrlKey || event.altKey || isWakeOpen()) return false;
  if (head.dataset.keyContext !== "1") return false;
  const key = normalizedKey(event);
  if (key === "y") return false; // y/Y walk the hot lane (the Hot head says so)
  if (!event.shiftKey && (key === "Enter" || key === "q")) {
    head.click();
  } else if (key === "Escape") {
    head.blur();
    focusWorkspace();
  } else if (!STRIP_VERB_KEYS.includes(key)) {
    return false;
  }
  return consumeKey(event);
}

// An awake task row's keys: the shared verbs on ITS task. The task channel can
// insert/remove siblings at any time, so a DOM/list index is never authority.
const TASK_ROW_VERBS = new Map([
  ["d", (task) => doneWithStatus(task.id)],
  ["s", editInModal],
  ["w", editInModal],
  ["y", editInModal],
  ["x", (task) => command(task.resolutionProposed ? "dismiss" : "drop", { id: task.id })],
  ["Enter", pickTask],
  ["p", pickTask],
  ["q", (task) => toggle(true, { taskId: task.id })],
  ["Escape", (task, row) => leaveStrip(row)],
]);

function pickTask(task) {
  if (task.resolutionProposed) command("confirm", { id: task.id });
  else if (task.smolder) toggle(true, { taskId: task.id, verb: "menu" });
  else command("pick", { id: task.id });
}

// Resolve the row by id at the instant of the keystroke; a row whose task is
// gone or no longer awake passes the key on. True when it acted.
function actOnStripTask(key, row) {
  const task = tasks.get(row.dataset.taskId);
  if (!task || !["tray", "today"].includes(task.state)) return false;
  lastWakeTaskVisitId = task.id;
  const verb = TASK_ROW_VERBS.get(key);
  if (!verb) return false;
  verb(task, row, key);
  return true;
}

function handleWakeStripTaskRowKeydown(event, row) {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const key = normalizedKey(event);
  if (key === "n" && event.shiftKey) {
    const task = tasks.get(row.dataset.taskId);
    if (task?.needsNudge) command("nudge", { id: task.id });
    return consumeKey(event);
  }
  const front = stripRowKeyFront(event, key);
  if (front === "pass" || (front === "verb" && !actOnStripTask(key, row))) return false;
  return consumeKey(event);
}

// The strip element a keydown came from, in this order, picks its handler.
const STRIP_KEY_HANDLERS = [
  [".wake-strip-sleep-row", handleWakeStripSleepKeydown],
  [".wake-strip-hot-row", handleWakeStripHotKeydown],
  [".wake-strip-head", handleWakeStripHeadKeydown],
  [".wake-strip-task-row", handleWakeStripTaskRowKeydown],
];

function handleWakeStripKeydown(event) {
  // An armed `,` leader owns the next key (`,d` jumps to a workspace): no strip
  // row or head may take it as a verb.
  if (overlaysSlice.get().leader) return false;
  for (const [selector, handler] of STRIP_KEY_HANDLERS) {
    const element = event.target.closest?.(selector);
    if (element && wakeStripEl?.contains(element)) return handler(event, element);
  }
  return false;
}

// Strip clicks: a section head opens the modal (Sleeping's on the ledger,
// soonest sleeper selected); hot rows visit terminals; a sleeping row opens
// WAKE with it selected in the ledger (read-only: never its source, where
// typing could be mistaken for an answer); awake task rows become an
// explicit, visible keyboard context for the shared verbs.
function handleWakeStripClick(event) {
  if (event.target.closest(".wake-strip-head.sleeping")) {
    openSleepingTask(sleepingList()[0]?.id || null);
    return;
  }
  if (event.target.closest(".wake-strip-head")) {
    toggle(true);
    return;
  }
  const sleepRow = event.target.closest(".wake-strip-sleep-row");
  if (sleepRow) {
    openSleepingTask(sleepRow.dataset.taskId || null, sleepRow);
    return;
  }
  const hotRow = event.target.closest(".wake-strip-hot-row");
  if (hotRow) {
    focusTerminal(hotRow.dataset.term);
    return;
  }
  const taskRow = event.target.closest(".wake-strip-task-row");
  if (taskRow) {
    lastWakeTaskVisitId = taskRow.dataset.taskId || lastWakeTaskVisitId;
    taskRow.focus({ preventScroll: true });
    const task = tasks.get(taskRow.dataset.taskId);
    if (task) setStatus(`Wake: ${task.title || "(untitled)"}`);
  }
}

// The strip: hidden for good with the feature off (no socket, config gate).
export function initWakeStrip(enabled) {
  wakeStripEl = $("wakeStrip");
  if (!enabled) {
    if (wakeStripEl) wakeStripEl.hidden = true;
    return;
  }
  wakeStripEl?.addEventListener("click", handleWakeStripClick);
  wakeStripEl?.addEventListener("keydown", handleWakeStripKeydown);
  // A pointer press makes a head a plain button again (see
  // handleWakeStripHeadKeydown), and so does focus leaving it.
  wakeStripEl?.addEventListener("mousedown", (event) => {
    const head = event.target.closest?.(".wake-strip-head");
    if (head) delete head.dataset.keyContext;
  });
  wakeStripEl?.addEventListener("focusout", (event) => {
    if (event.target.classList?.contains("wake-strip-head")) delete event.target.dataset.keyContext;
  });
  // The Sleeping labels' minute tick pauses while the page is hidden; repaint
  // (and re-arm it) the moment the page is visible again.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") renderStrip();
    else scheduleSleepRepaint(false);
  });
}
