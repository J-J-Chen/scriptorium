// wake/detail.js — the WAKE modal (the facade is ../wake.js): its centered
// popup (the "modal" shell candidate — a swap of positioning CSS away from
// console/drawer/focus) opened by q / the ☼ button, with the day surface, the
// ledger and the New Task form; the verbs, idempotent POSTs to
// /api/tasks/:command (the server broadcast is the source of truth: no
// optimistic local mutation — the WS delta re-renders, sub-frame on loopback);
// the modal's keys; open/close; and the hot-lane walk (y / Shift+Y).
//
// The day surface and the ledger render through core/html.js: each row keeps
// its node by task id (renderKeyed), so a delta that inserts a row above the
// focused sleep-time input leaves that input, its text and its caret alone.

import { layoutSlice, overlaysSlice, whenOptions } from "../core/state.js";
import { normalizedKey, randomId } from "../core/util.js";
import { setStatus } from "../core/persistence.js";
import { apiFetch, ApiError } from "../core/api.js";
import { html, nothing, render, renderKeyed } from "../core/html.js";
import { openWorkspaceAtTerminal } from "../workspace.js";
import { workspaceKeyForTerminalId } from "../model/workspaces.js";
import { parseWhen, WHEN_PLACEHOLDER } from "../../../shared/wake-when.js";
import {
  DAY, MONTHS, WDAYS, tasks, taskSnapshotReady, tasksEnabled, hotList, trayList, todayList,
  dayList, ledgerGroups, ledgerFlat, dormantCounts, currentHotTaskId, wakeLabel,
} from "./model.js";

// --- view state (device-local, like the requests view) ---------------------
let daySel = 0;
let ledgerSel = 0;
let focusPane = "day"; // day | ledger
// Source-context opens (a selected Slack message/thread or terminal) anchor by
// immutable task id. Positional selection alone is unsafe: a WS delta can insert
// a row above the cursor between `q` and the user's next verb.
let selectionAnchorId = null;
let pendingSelectionId = null; // newly-created id awaiting its WS delta/snapshot
let menuOpen = null; // id of a smoldering row whose bounded menu is open
let durFor = null; // { id, verb } while an inline duration input is open
let manualTaskOpen = false;
let manualTaskSubmitting = false;
let manualTaskMode = "task"; // task | terminal-sleep
let manualTaskTerminalId = null;
// An idempotency key is valid for exactly one immutable submitted payload. A
// transport retry reuses both key + resolved wakeAt; editing after uncertainty
// starts a new intent instead of silently recalling the old cached response.
let manualTaskAttempt = null; // { commandId, signature, wakeAt }
let manualTaskGeneration = 0; // invalidates a response after close/reopen
let manualTaskEnterGuardUntil = 0;
let lastError = "";

const $ = (id) => document.getElementById(id);
let wakeViewEl = null;

// Idempotent command — POST /api/tasks/:command. The server broadcast is the
// source of truth (the delta re-renders). A rejected-but-valid command returns
// { ok:false, reason } at HTTP 200 (e.g. a bare re-sleep on a smoldering item) —
// surfaced on the state line, NOT treated as a transport error.
export async function command(verb, body = {}, { shouldReportProblem = null } = {}) {
  const reportProblem = (message) => {
    if (!shouldReportProblem || shouldReportProblem()) reportCommandProblem(message);
  };
  try {
    const json = (await apiFetch(`/api/tasks/${verb}`, { method: "POST", json: body })) ?? {};
    if (json.ok === false) reportProblem(reasonText(verb, json.reason));
    return json;
  } catch (error) {
    reportProblem(commandFailure(verb, error));
    return null;
  }
}

// A refused status carries the route's `error`; a transport failure (or an
// unreadable 2xx) its own message.
function commandFailure(verb, error) {
  if (error instanceof ApiError && error.status >= 300) return error.body?.error || `${verb} failed (${error.status})`;
  return error?.message || `${verb} failed`;
}

// `d` from a strip row or a source context: done, then the shell status line
// says so (the modal's state line may be shut).
export function doneWithStatus(id) {
  command("done", { id }).then((result) => {
    if (result && result.ok !== false) setStatus("Wake: done");
  });
}

function reportCommandProblem(message) {
  say(message);
  if (!wakeViewEl || wakeViewEl.hidden) setStatus(`Wake: ${message}`);
}

function reasonText(verb, reason) {
  if (reason === "smolder-bare-resleep-blocked") return "3rd bounce — pick a real disposition (bare re-sleep is off)";
  if (reason === "backstop-required") return "waiting needs a backstop date";
  if (reason === "parole-required") return "park needs a parole date";
  if (reason === "nudge-exhausted") return "ladder exhausted — escalate / absorb / release";
  if (reason === "invalid-date") return "that date isn't in the future";
  if (reason === "terminal-not-found") return "that terminal is no longer open";
  if (reason === "owned-cool") return "that terminal event already has a cool-lane disposition";
  return `${verb}: ${reason || "rejected"}`;
}

function selectTaskById(id) {
  if (!id) return false;
  const dayIndex = dayList().findIndex((task) => task.id === id);
  if (dayIndex >= 0) {
    focusPane = "day";
    daySel = dayIndex;
    return true;
  }
  const ledgerIndex = ledgerFlat().findIndex((task) => task.id === id);
  if (ledgerIndex >= 0) {
    focusPane = "ledger";
    ledgerSel = ledgerIndex;
    return true;
  }
  return false;
}

// A capture response and its task-channel delta are independent deliveries. The
// response gives us the id to select, but either one may arrive first. Hold that
// id until the projection actually contains it, then anchor by id (never index).
export function adoptPendingSelection(changedId = null) {
  if (
    !pendingSelectionId ||
    (changedId != null && changedId !== pendingSelectionId)
  ) {
    return false;
  }
  if (!selectTaskById(pendingSelectionId)) return false;
  selectionAnchorId = pendingSelectionId;
  pendingSelectionId = null;
  return true;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
const bouncePill = (count) => html`<span class="wake-pill bounce">×${count}</span>`;

// A tray row's look by its surfaceReason; any other reason reads as the last.
const TRAY_LOOKS = new Map([
  ["watermark", { g: "⚡", cls: "g-watermark", why: "activity — woke early" }],
  ["signal", { g: "⚡", cls: "g-watermark", why: "reply/completion signal" }],
  ["resurface", { g: "⚡", cls: "g-watermark", why: "new activity (was dropped)" }],
  ["backstop", { g: "⏳", cls: "g-backstop", why: "backstop fired · silence" }],
  ["capture", { g: "·", cls: "g-new", why: "new · needs a verdict" }],
  ["new", { g: "·", cls: "g-new", why: "new · needs a verdict" }],
  // A timer return: the ⏰ tells a woken reminder apart from a new capture.
  ["date", { g: "⏰", cls: "g-due", why: "came due" }],
  ["parole", { g: "⏰", cls: "g-due", why: "came due" }],
]);
const TRAY_FALLBACK = { g: "·", cls: "g-new", why: "came due" };

function hotRowLook(it) {
  const waiting = it.hotType === "waiting-for-input";
  return {
    g: waiting ? "⌨" : "⚙",
    cls: `${waiting ? "g-backstop" : "g-pick"}${it.hotDim ? " dim" : ""}`,
    why: waiting ? "waiting for you" : "review its output",
    pill: html`<span class="wake-pill hot">hot</span>`,
  };
}

function trayRowLook(it) {
  const look = TRAY_LOOKS.get(it.surfaceReason) || TRAY_FALLBACK;
  let pill = nothing;
  if (it.surfaceReason === "backstop" && it.needsNudge) pill = html`<span class="wake-pill draft">draft ✉ · N</span>`;
  else if (it.bounceCount > 0) pill = bouncePill(it.bounceCount);
  return { ...look, pill };
}

// A tray/today/hot row's display shape (glyph + class + why + pill), derived
// deterministically from the entity — never LLM/priority (inv 13).
function dayRowLook(it) {
  if (it.state === "open") return hotRowLook(it);
  if (it.resolutionProposed) {
    return { g: "✓", cls: "g-confirm", why: html`resolved by your action · <b>⏎</b> yes · x no`, pill: nothing };
  }
  if (it.smolder) return { g: "●●●", cls: "g-smolder", why: "3rd bounce — bounded menu", pill: bouncePill(it.bounceCount) };
  if (it.state === "today") {
    // Number by position WITHIN today (not the day-list index, which counts hot +
    // tray rows above it).
    return { g: String(todayList().findIndex((t) => t.id === it.id) + 1), cls: "g-pick", why: "", pill: nothing };
  }
  return trayRowLook(it);
}

const whoPrefix = (it) => (it.trigger?.who ? html`<span class="who">${it.trigger.who}</span> — ` : nothing);

function paintDayRow(element, { it, index, current }) {
  const look = dayRowLook(it);
  const selected = focusPane === "day" && index === daySel;
  element.className = `wake-row ${look.cls}${selected ? " selected" : ""}${current ? " current" : ""}`;
  element.dataset.di = String(index);
  render(html`
    <span class="g">${look.g}</span><span class="nm">${whoPrefix(it)}${it.title || "(untitled)"}</span>${look.pill}<span class="why">${look.why}</span>
  `, element);
}

const SMOLDER_MENU = html`
      <button data-m="two"><b>1</b>do the 2-min version</button>
      <button data-m="delegate"><b>2</b>delegate (wait)</button>
      <button data-m="block"><b>3</b>calendar-block</button>
      <button data-m="park"><b>4</b>park</button>
      <button data-m="drop"><b>5</b>drop</button>
    `;
const DUR_LABELS = { wait: "wait until", park: "park until", sleep: "sleep for" };

// A row's open bounded menu or sleep-time editor. The editor keeps its node
// (and its half-typed text) while it stays open on the same row.
function paintDayExtra(element, { kind }) {
  if (kind === "menu") {
    element.className = "wake-menu";
    render(SMOLDER_MENU, element);
    return;
  }
  element.className = "wake-sleep";
  render(html`<span class="lbl">${DUR_LABELS[durFor?.verb] || DUR_LABELS.sleep}</span>
      <input id="wakeDurInput" type="text" placeholder=${WHEN_PLACEHOLDER} spellcheck="false" autocomplete="off" />
      <span class="hint">⏎ confirm · esc cancel</span>`, element);
}

function paintDayHeading(element, { kind, text, count }) {
  element.className = kind === "empty" ? "wake-empty" : "wake-sec";
  render(kind === "empty" ? html`${text}` : html`${text}<span class="n">· ${count}</span>`, element);
}

const DAY_SECTIONS = [
  { lane: "hot", list: hotList, head: "hot — in-flight · agent loops ", hideEmpty: true },
  { lane: "tray", list: trayList, head: "tray — woke + new · every row leaves by your keystroke ", empty: "nothing new — verified quiet" },
  { lane: "today", list: todayList, head: "today — only what you placed here " },
];

function pushDayRow(entries, it, index, currentHotId) {
  entries.push({ key: `row:${it.id}`, kind: "row", it, index, current: it.id === currentHotId });
  if (menuOpen === it.id) entries.push({ key: `menu:${it.id}`, kind: "menu" });
  else if (durFor?.id === it.id) entries.push({ key: `dur:${it.id}`, kind: "dur" });
}

// The day surface's rows in render order: each section's head, its rows (the
// row index is the dayList index the cursor walks) and any open menu/editor.
function dayEntries(currentHotId) {
  const entries = [];
  let index = 0;
  for (const section of DAY_SECTIONS) {
    const rows = section.list();
    if (!rows.length && section.hideEmpty) continue;
    entries.push({ key: `sec:${section.lane}`, kind: "sec", text: section.head, count: rows.length });
    if (!rows.length && section.empty) entries.push({ key: `empty:${section.lane}`, kind: "empty", text: section.empty });
    for (const it of rows) pushDayRow(entries, it, index++, currentHotId);
  }
  return entries;
}

const DAY_PAINTERS = { sec: paintDayHeading, empty: paintDayHeading, row: paintDayRow, menu: paintDayExtra, dur: paintDayExtra };

function ledgerTrigger(it) {
  const date = wakeLabel(it.trigger?.date);
  const wm = it.trigger?.watermark != null ? html` + <span class="wm">⚡</span>` : nothing;
  if (it.state === "asleep") return html`${date}${wm}${it.trigger?.anchored ? " ⏰" : ""}`;
  if (it.state === "waiting") return `${date} ⏳${it.nudgeCount ? ` ·${it.nudgeCount}` : ""}`;
  if (it.state === "parked") return html`${date}${wm}`;
  return "";
}

function paintLedgerRow(element, { it, flat }) {
  const selected = focusPane === "ledger" && flat === ledgerSel;
  const isAgent = it.trigger?.who === "agent" || it.sourceRef?.source === "agent";
  element.className = `wake-lrow${isAgent ? " agent" : ""}${selected ? " selected" : ""}`;
  element.dataset.li = String(flat);
  render(html`
    <span class="nm">${whoPrefix(it)}${it.title || "(untitled)"}</span><span class="trg">${ledgerTrigger(it)}</span>`, element);
}

function paintLedgerEntry(element, entry) {
  if (entry.kind === "lrow") {
    paintLedgerRow(element, entry);
    return;
  }
  element.className = entry.kind === "empty" ? "wake-empty" : "wake-lsec";
  render(html`${entry.text}`, element);
}

function ledgerEntries() {
  const entries = [];
  let flat = 0;
  for (const g of ledgerGroups()) {
    entries.push({ key: `lsec:${g.key}`, kind: "lsec", text: g.sec });
    for (const it of g.rows) entries.push({ key: `lrow:${it.id}`, kind: "lrow", it, flat: flat++ });
  }
  if (!entries.length) entries.push({ key: "empty", kind: "empty", text: "no dormant items" });
  return entries;
}

function say(msg) {
  lastError = msg || "";
  const el = $("wakeStateLine");
  if (el) el.textContent = msg || "";
}

// say() targets #wakeStateLine, which lives inside the modal — useless for a
// strip click. Report through the shell status line too so a failed visit is
// never silent.
export function complain(msg) {
  say(msg);
  setStatus(msg);
}

function clampSel() {
  const d = dayList().length;
  daySel = Math.max(0, Math.min(d - 1, daySel));
  const l = ledgerFlat().length;
  ledgerSel = Math.max(0, Math.min(l - 1, ledgerSel));
}

// Re-pin the cursor to the row it is on now, BY ID, so renderModal() can re-find
// it after a delta (see selectionAnchorId). Positional selection alone is unsafe
// on the day surface because HOT loops clear on their own — a proven resume,
// submitted input, a closed terminal — and a clear ABOVE the cursor slides every
// later row up one. With a bare index the next keystroke then lands on a
// DIFFERENT task than the one highlighted: Enter visits the wrong terminal, and
// d/x dispose of the wrong card. Every cursor move re-anchors, so the id the user
// is looking at is the id the verb acts on.
function reanchorSelection() {
  clampSel();
  const it = focusPane === "ledger" ? ledgerFlat()[ledgerSel] : dayList()[daySel];
  selectionAnchorId = it?.id || null;
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function paintModalHeader(hotCount) {
  const now = new Date();
  setText("wakeDate", `${WDAYS[now.getDay()]} ${MONTHS[now.getMonth()]} ${now.getDate()}`);
  setText("wakeChipHot", hotCount ? `hot ${hotCount}` : "");
  const chipHot = $("wakeChipHot");
  if (chipHot) chipHot.hidden = hotCount === 0;
  setText("wakeChipTray", `tray ${trayList().length}`);
  setText("wakeChipToday", `today ${todayList().length}`);
}

function paintModalFoot() {
  const counts = dormantCounts();
  const footCounts = $("wakeFootCounts");
  if (footCounts) {
    render(html`asleep <b>${counts.asleep}</b> · waiting <b>${counts.waiting}</b> · parked <b>${counts.parked}</b>`, footCounts);
  }
  setText("wakeLedgerCount", `${counts.asleep + counts.waiting + counts.parked} dormant · ⏎ wakes`);
  const footKeys = $("wakeFootKeys");
  if (footKeys) {
    render(
      focusPane === "ledger"
        ? html`<code>n</code> new · <code>⏎</code> wake · <code>j/k</code> · <code>tab</code> day · <code>esc</code>`
        : html`<code>n</code> new · <code>tab</code> ledger · <code>⏎</code> pick/confirm · <code>d</code>one · <code>s</code>leep · <code>w</code>ait · <code>y</code> park · <code>N</code> nudge · <code>x</code> drop · <code>esc</code>`,
      footKeys,
    );
  }
}

// The modal's paint (the facade's render() also repaints the strip and the
// badge first). A no-op while the modal is shut.
export function renderModal(currentHotId = currentHotTaskId()) {
  if (!wakeViewEl || wakeViewEl.hidden) return;
  if (selectionAnchorId && !selectTaskById(selectionAnchorId)) {
    selectionAnchorId = null;
  }
  clampSel();
  paintModalHeader(hotList().length);
  const surface = $("wakeDaySurface");
  if (surface) {
    renderKeyed(surface, dayEntries(currentHotId), {
      key: (entry) => entry.key,
      update: (element, entry) => DAY_PAINTERS[entry.kind](element, entry),
    });
  }
  const ledgerScroll = $("wakeLedgerScroll");
  if (ledgerScroll) renderKeyed(ledgerScroll, ledgerEntries(), { key: (entry) => entry.key, update: paintLedgerEntry });
  const ledgerEl = wakeViewEl.querySelector(".wake-ledger");
  if (ledgerEl) ledgerEl.classList.toggle("focused", focusPane === "ledger");
  paintModalFoot();
  if (lastError) say(lastError);

  // An open duration input owns the focus (the same node across repaints, so a
  // half-typed "4d" and its caret survive a delta).
  const di = $("wakeDurInput");
  if (di && document.activeElement !== di) di.focus();
  const sel = wakeViewEl.querySelector(".wake-row.selected, .wake-lrow.selected");
  if (sel) sel.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------------------
// Terminal focus (hot rows/strip): open the owning workspace AND select the
// terminal the event actually belongs to.
// ---------------------------------------------------------------------------
// A hot row names one terminal, so visiting it must land on THAT terminal;
// openWorkspaceAtTerminal does the targeting (shared with the agent
// notification clicks). Failures are surfaced through BOTH channels: say()
// writes into the modal's state line, which is invisible when the strip was
// clicked with the modal shut.
export function focusTerminal(terminalId) {
  if (!terminalId) return;
  if (!workspaceKeyForTerminalId(terminalId)) {
    complain("that terminal isn't in a workspace anymore");
    return;
  }
  // Every wake-driven visit moves the y walk's cursor, so a strip click and a
  // chord share one position instead of each keeping their own.
  lastHotVisitId = hotList().find((it) => it.sourceRef?.key === terminalId)?.id || lastHotVisitId;
  toggle(false);
  openWorkspaceAtTerminal(terminalId)
    .then((outcome) => {
      if (outcome === "closed") complain("that terminal is no longer open");
    })
    .catch((error) => setStatus(error?.message || "open failed"));
}

// y (every surface but the requests page, where it still files a feature) walks
// the hot lane: each press visits the NEXT loop in hot order — oldest-open first,
// the same order the strip and the modal's day surface show — wrapping at the end.
// Shift+Y walks the same lane bottom-up: the PREVIOUS loop, wrapping at the top.
//
// The cursor is an id, NEVER an index: a WS delta can insert or clear a loop above
// it between two presses, so a remembered position would silently point at another
// agent's terminal. It resumes from the loop last VISITED (focusTerminal records
// every visit) and falls back to the terminal you're looking at, then to the end
// of the lane the walk starts from (top for y, bottom for Shift+Y). Both directions
// share that one cursor, so Shift+Y retraces exactly what y just walked. Loops whose
// terminal is gone are skipped — their row would only complain — and the terminal
// already focused is skipped while another loop is waiting, so the key always makes
// progress. Visiting is READ-ONLY: it must never clear a loop (only proven work
// does that).
let lastHotVisitId = null;

export function focusNextHotEvent({ beforeJump = null } = {}) {
  return stepHotEvent(1, beforeJump);
}

export function focusPrevHotEvent({ beforeJump = null } = {}) {
  return stepHotEvent(-1, beforeJump);
}

function stepHotEvent(direction, beforeJump) {
  if (!tasksEnabled()) return false;
  const loops = hotList().filter((it) => it.sourceRef?.key);
  if (!loops.length) {
    complain(taskSnapshotReady ? "no hot events" : "hot events are still syncing…");
    return false;
  }
  const visitable = loops.filter((it) => workspaceKeyForTerminalId(it.sourceRef.key));
  if (!visitable.length) {
    complain("no hot event has a terminal to visit");
    return false;
  }
  const activeTerminalId =
    layoutSlice.get().activeWindow?.type === "terminal" ? layoutSlice.get().activeWindow.terminalId : null;
  const count = visitable.length;
  let from = visitable.findIndex((it) => it.id === lastHotVisitId);
  if (from < 0) from = visitable.findIndex((it) => it.sourceRef.key === activeTerminalId);
  // No cursor: start one step outside the lane, so the first step lands on its
  // top (y) or its bottom (Shift+Y).
  if (from < 0) from = direction > 0 ? -1 : count;
  const at = (step) => visitable[(((from + direction * step) % count) + count) % count];
  let next = null;
  for (let step = 1; step <= count && !next; step += 1) {
    const candidate = at(step);
    if (candidate.sourceRef.key !== activeTerminalId) next = candidate;
  }
  // Sole loop, already focused: the key is a plain refocus rather than a dead end.
  if (!next) next = at(1);
  if (beforeJump) beforeJump();
  focusTerminal(next.sourceRef.key); // records the cursor
  return true;
}

// ---------------------------------------------------------------------------
// Verbs (user keystrokes). Non-optimistic: POST -> the server delta re-renders.
// ---------------------------------------------------------------------------
function daySelected() {
  return dayList()[daySel] || null;
}

// gg/G boundary jump, the pane peer of act's j/k: select the first/last row of
// whichever pane holds focus. Same "j/k moves, gg/G to the ends" contract used
// on the main page, Requests, Plan, Inbox, and Messages.
function jumpPane(where) {
  if (focusPane === "ledger") {
    const flat = ledgerFlat();
    if (!flat.length) return;
    ledgerSel = where === "top" ? 0 : flat.length - 1;
  } else {
    const days = dayList();
    if (!days.length) return;
    daySel = where === "top" ? 0 : days.length - 1;
    menuOpen = null;
  }
  reanchorSelection();
  renderModal();
}

function actLedger(key) {
  const it = ledgerFlat()[ledgerSel];
  if (key === "j" || key === "k") {
    ledgerSel += key === "j" ? 1 : -1;
    reanchorSelection();
    renderModal();
  } else if ((key === "Enter" || key === "p") && it) {
    command("wake", { id: it.id }); // cool -> Today; slept hot -> hot
    focusPane = "day";
  }
}

function moveDay(step) {
  daySel += step;
  reanchorSelection();
  menuOpen = null;
  renderModal();
}

function pickDayRow(it) {
  if (!it) return;
  if (it.state === "open") {
    focusTerminal(it.sourceRef?.key); // a hot loop: Enter visits its terminal
  } else if (it.resolutionProposed) {
    command("confirm", { id: it.id }); // ✓ yes, resolved by my action
  } else if (it.smolder) {
    menuOpen = menuOpen === it.id ? null : it.id;
    durFor = null;
    renderModal();
  } else {
    command("pick", { id: it.id }); // tray/hot -> today
  }
}

function sleepDayRow(it) {
  if (!it) return;
  if (it.smolder) {
    say("3rd bounce — bare re-sleep is off; pick from the menu");
    menuOpen = it.id;
    renderModal();
    return;
  }
  openDur(it.id, "sleep");
}

// The day pane's keys, each acting on the selected row (or none).
const DAY_KEYS = new Map([
  ["j", () => moveDay(1)],
  ["k", () => moveDay(-1)],
  ["Enter", pickDayRow],
  ["p", pickDayRow],
  ["d", (it) => it && command("done", { id: it.id })],
  // x on a proposed resolution is "no, not done" (keeps the card).
  ["x", (it) => it && command(it.resolutionProposed ? "dismiss" : "drop", { id: it.id })],
  ["s", sleepDayRow],
  ["w", (it) => it && openDur(it.id, "wait")],
  ["y", (it) => it && openDur(it.id, "park")],
  ["N", (it) => it && (it.state === "waiting" || it.needsNudge) && command("nudge", { id: it.id })],
]);

function act(key) {
  if (focusPane === "ledger") actLedger(key);
  else DAY_KEYS.get(key)?.(daySelected());
}

function openDur(id, verb) {
  durFor = { id, verb };
  menuOpen = null;
  renderModal();
}

function setManualTaskSubmitting(pending) {
  manualTaskSubmitting = pending;
  const form = $("wakeNewTask");
  if (!form) return;
  for (const control of form.elements) {
    const terminalName =
      manualTaskMode === "terminal-sleep" && control.id === "wakeNewTaskName";
    control.disabled = pending || terminalName;
  }
  form.classList.toggle("submitting", pending);
}

function freshManualTaskAttempt() {
  return {
    commandId: randomId(
      manualTaskMode === "terminal-sleep" ? "wake-terminal-sleep" : "wake-capture",
    ),
    signature: null,
    wakeAt: null,
  };
}

function configureManualTaskForm() {
  const terminalSleep = manualTaskMode === "terminal-sleep";
  const form = $("wakeNewTask");
  if (!form) return;
  form.classList.toggle("terminal-sleep", terminalSleep);
  setText("wakeNewTaskHeading", terminalSleep ? "Sleep terminal event" : "New task");
  const nameField = $("wakeNewTaskNameField");
  if (nameField) nameField.hidden = terminalSleep;
  const nameEl = $("wakeNewTaskName");
  if (nameEl) nameEl.required = !terminalSleep;
  const wakeEl = $("wakeNewTaskWake");
  if (wakeEl) wakeEl.required = terminalSleep;
  const wakeLabelEl = $("wakeNewTaskWakeLabel");
  if (wakeLabelEl) render(terminalSleep ? html`Sleep time` : html`Wake <em>optional</em>`, wakeLabelEl);
  setText("wakeNewTaskSubmit", terminalSleep ? "Create sleep" : "Create task");
}

function openTaskForm(mode, terminalId = null) {
  const form = $("wakeNewTask");
  if (!form || manualTaskSubmitting) return;
  manualTaskGeneration += 1;
  manualTaskMode = mode;
  manualTaskTerminalId = mode === "terminal-sleep" ? terminalId : null;
  manualTaskOpen = true;
  manualTaskAttempt = freshManualTaskAttempt();
  menuOpen = null;
  durFor = null;
  say("");
  form.reset();
  configureManualTaskForm();
  form.hidden = false;
  setManualTaskSubmitting(false);
  paintWhenPreview("", "wakeNewWhenPreview");
  renderModal();
  window.requestAnimationFrame(() => {
    if (!manualTaskOpen || manualTaskMode !== mode) return;
    $(mode === "terminal-sleep" ? "wakeNewTaskWake" : "wakeNewTaskName")?.focus();
  });
}

function openManualTaskForm() {
  openTaskForm("task");
}

export function openTerminalSleepForm(terminalId) {
  if (typeof terminalId !== "string" || !terminalId) return false;
  toggle(true);
  openTaskForm("terminal-sleep", terminalId);
  return true;
}

export function focusWakeDialog() {
  if (!wakeViewEl?.hidden) $("wakeClose")?.focus({ preventScroll: true });
}

function closeManualTaskForm({ focusDialog = true, reset = true } = {}) {
  const form = $("wakeNewTask");
  manualTaskGeneration += 1;
  manualTaskOpen = false;
  manualTaskMode = "task";
  manualTaskTerminalId = null;
  configureManualTaskForm();
  setManualTaskSubmitting(false);
  if (form) {
    form.hidden = true;
    if (reset) form.reset();
  }
  paintWhenPreview("", "wakeNewWhenPreview");
  if (reset) manualTaskAttempt = null;
  if (focusDialog) focusWakeDialog();
}

// The form's fields, or null once it said what is missing (with the focus on
// that field).
function readManualTask(terminalSleep) {
  const nameEl = $("wakeNewTaskName");
  const wakeEl = $("wakeNewTaskWake");
  const title = nameEl?.value.trim() || "";
  const rawWake = wakeEl?.value.trim() || "";
  const refuse = (message, field) => {
    say(message);
    field?.focus();
    return null;
  };
  if (!terminalSleep && !title) return refuse("give the task a name", nameEl);
  if (terminalSleep && !rawWake) return refuse("enter a sleep time", wakeEl);
  if (!rawWake) return { title, rawWake, wakeAt: null };
  const parsed = parseWhen(rawWake, Date.now(), whenOptions());
  if (!parsed.ok) return refuse(parsed.error, wakeEl);
  return { title, rawWake, wakeAt: parsed.at };
}

// The attempt (idempotency key + resolved wakeAt) for this exact payload.
function manualTaskAttemptFor(signature, wakeAt, terminalSleep) {
  if (!manualTaskAttempt) manualTaskAttempt = freshManualTaskAttempt();
  if (manualTaskAttempt.signature !== signature) {
    // The first submit keeps the key minted when the form opened. A subsequent
    // edit after an uncertain transport result is a distinct intent and gets a
    // distinct key; an unchanged retry keeps the ORIGINAL resolved timestamp.
    const commandId =
      manualTaskAttempt.signature == null
        ? manualTaskAttempt.commandId
        : randomId(terminalSleep ? "wake-terminal-sleep" : "wake-capture");
    manualTaskAttempt = { commandId, signature, wakeAt };
  }
  return manualTaskAttempt;
}

async function submitManualTask() {
  if (!manualTaskOpen || manualTaskSubmitting) return;
  const mode = manualTaskMode;
  const terminalSleep = mode === "terminal-sleep";
  const terminalId = manualTaskTerminalId;
  const input = readManualTask(terminalSleep);
  if (!input) return;
  const signature = JSON.stringify([mode, terminalSleep ? terminalId : input.title, input.rawWake]);
  const { commandId, wakeAt } = manualTaskAttemptFor(signature, input.wakeAt, terminalSleep);
  const generation = manualTaskGeneration;
  setManualTaskSubmitting(true);
  say("");
  const result = await command(
    terminalSleep ? "sleep-terminal" : "capture",
    terminalSleep
      ? { terminalId, date: wakeAt, commandId }
      : { title: input.title, ...(wakeAt == null ? {} : { wakeAt }), commandId },
    { shouldReportProblem: () => generation === manualTaskGeneration },
  );
  // The user may close WAKE (or reopen a fresh form) while fetch is in flight.
  // The task still exists if the server accepted it, but that older response
  // must not close or select inside the newer form.
  if (generation !== manualTaskGeneration) return;
  settleManualTask(result);
}

function settleManualTask(result) {
  if (!result) {
    setManualTaskSubmitting(false);
    return;
  }
  if (result.ok === false || !result.id) {
    // The server caches acknowledged commandId responses. Editing after a
    // logical rejection is a new intent, so it needs a fresh id; a transport
    // failure above keeps the old id because the server may have applied it.
    manualTaskAttempt = freshManualTaskAttempt();
    setManualTaskSubmitting(false);
    return;
  }
  pendingSelectionId = result.id;
  // A quick second Enter (or a held key's repeat) can arrive after the loopback
  // response has already hidden the form. Without a short handoff guard, that
  // same physical intent falls through to the row router and immediately picks
  // the brand-new Tray task into Today.
  manualTaskEnterGuardUntil = performance.now() + 600;
  closeManualTaskForm();
  adoptPendingSelection();
  renderModal();
}

// Live echo of what the current text resolves to (empty input = the placeholder
// does the talking; unparsable = a quiet "?" rather than a nagging error line —
// half-typed "1m" on the way to "1mo" is not a mistake yet).
function paintWhenPreview(raw, targetId, emptyText = "") {
  const el = $(targetId);
  if (!el) return;
  const text = String(raw || "").trim();
  if (!text) {
    el.textContent = emptyText;
    el.classList.remove("bad");
    return;
  }
  const res = parseWhen(text, Date.now(), whenOptions());
  el.textContent = res.ok ? `→ ${wakeLabel(res.at)}` : "→ ?";
  el.classList.toggle("bad", !res.ok);
}

// The input takes a DURATION or a DATE (wake-when.js); either way the verb gets an
// absolute timestamp. A bad/past/zero input keeps the editor open with the reason
// on the state line — never a POST the store would reject.
function confirmDur(raw) {
  if (!durFor) return;
  const when = parseWhen(raw, Date.now(), whenOptions());
  if (!when.ok) {
    say(when.error);
    return;
  }
  const { id, verb } = durFor;
  durFor = null;
  say("");
  if (verb === "sleep") command("sleep", { id, date: when.at });
  else if (verb === "wait") command("wait", { id, backstop: when.at });
  else if (verb === "park") command("park", { id, parole: when.at });
}

const SMOLDER_CHOICES = ["two", "delegate", "block", "park", "drop"];

function smolderResolve(which) {
  // Resolve against the task the MENU is for (by id), NOT the positional
  // daySelected() — a delta (e.g. a hot loop appearing) can shift dayList indices
  // while the menu is open, so daySel may point elsewhere; acting on it would fire
  // a destructive verb on the wrong task.
  const it = tasks.get(menuOpen);
  menuOpen = null;
  renderModal(); // close the menu immediately
  if (!it || !it.smolder) return;
  if (which === "two") command("done", { id: it.id });
  else if (which === "delegate") openDur(it.id, "wait");
  else if (which === "block") command("sleep", { id: it.id, date: Date.now() + DAY, anchored: true });
  else if (which === "park") openDur(it.id, "park");
  else if (which === "drop") command("drop", { id: it.id });
}

function switchPane() {
  focusPane = focusPane === "day" ? "ledger" : "day";
  reanchorSelection();
  menuOpen = null;
  durFor = null;
  renderModal();
}

// ---------------------------------------------------------------------------
// Keyboard — routed here by keyboard.js while the modal is open (it owns the kbd).
// ---------------------------------------------------------------------------
// The static New Task form stops its own keydowns before they reach this
// router. This guard also covers a focus drift while the form is open: Escape
// cancels the child form, and no row verb can fire behind it.
function manualTaskKey(event) {
  if (normalizedKey(event) === "Escape" && !manualTaskSubmitting) {
    closeManualTaskForm();
    say("");
    event.preventDefault();
  }
}

// The inline duration input owns the keyboard while open.
function durInputKey(event, input) {
  if (event.key === "Enter") {
    confirmDur(input.value);
    event.preventDefault();
  } else if (event.key === "Escape") {
    durFor = null;
    say("");
    renderModal();
    event.preventDefault();
  }
  event.stopPropagation();
}

function escapeModal() {
  if (durFor) {
    durFor = null;
    renderModal();
  } else if (menuOpen) {
    menuOpen = null;
    renderModal();
  } else if (focusPane === "ledger") {
    switchPane();
  } else {
    toggle(false);
  }
}

function gKey(key) {
  if (key === "G") {
    overlaysSlice.set({ pendingG: false });
    jumpPane("bottom");
  } else if (overlaysSlice.get().pendingG) {
    overlaysSlice.set({ pendingG: false });
    jumpPane("top");
  } else {
    overlaysSlice.set({ pendingG: true });
    window.setTimeout(() => {
      overlaysSlice.set({ pendingG: false });
    }, 900);
  }
}

const ACT_KEYS = ["j", "k", "Enter", "p", "d", "s", "w", "y", "x"];

// One modal key; true when it was the modal's (the caller prevents its default).
function modalKey(event, key) {
  if (key === "Enter" && (event.repeat || performance.now() < manualTaskEnterGuardUntil)) return true;
  // Shift+Y walks the hot lane backwards from here too (bare y is park); a visit
  // closes the modal itself, and a miss keeps it open with the reason.
  if (key === "y" && event.shiftKey) focusPrevHotEvent();
  else if (key === "n") {
    if (event.shiftKey) act("N");
    else openManualTaskForm();
  } else if (key === "Escape") escapeModal();
  // `q` opened WAKE (the bare command); pressing it inside toggles it shut, the
  // way `r`/`c` toggle the requests view / picker. Reached only past the manual-
  // task-form and duration-editor guards, so it never eats a typed `q`.
  else if (key === "q") toggle(false);
  else if (key === "Tab" || key === "l") switchPane();
  else if (menuOpen && "12345".includes(key)) smolderResolve(SMOLDER_CHOICES[+key - 1]);
  else if (key === "g" || key === "G") gKey(key);
  else if (ACT_KEYS.includes(key)) act(key);
  else return false;
  return true;
}

export function handleWakeKeydown(event) {
  if (manualTaskOpen) {
    manualTaskKey(event);
    return;
  }
  const di = $("wakeDurInput");
  if (di && event.target === di) {
    durInputKey(event, di);
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  // normalizedKey (not raw event.key): maps j/k/g/l by physical code + lowercases,
  // so the verbs survive Caps Lock and non-US layouts (matches the rest of the app).
  if (modalKey(event, normalizedKey(event))) event.preventDefault();
}

// ---------------------------------------------------------------------------
// Open/close
// ---------------------------------------------------------------------------
// Opening on a task selects it; a verb opens its sleep-time editor (or, on a
// smoldering task, the bounded menu: a bare re-sleep is off at the 3rd bounce).
function openOnTask(task, verb) {
  selectTaskById(task.id);
  if (verb === "menu") {
    menuOpen = task.id;
  } else if (task.smolder && verb === "sleep") {
    say("3rd bounce — bare re-sleep is off; pick from the menu");
    menuOpen = task.id;
  } else if (["sleep", "wait", "park"].includes(verb)) {
    durFor = { id: task.id, verb };
  }
}

export function toggle(force, { taskId = null, verb = null } = {}) {
  if (!wakeViewEl) return;
  const open = force !== undefined ? force : wakeViewEl.hidden;
  wakeViewEl.hidden = !open;
  const btn = $("wakeToggle");
  if (btn) btn.classList.toggle("active", open);
  closeManualTaskForm({ focusDialog: false });
  selectionAnchorId = open ? taskId : null;
  menuOpen = null;
  durFor = null;
  if (!open) return;
  focusPane = "day";
  say("");
  const task = taskId ? tasks.get(taskId) : null;
  if (task) openOnTask(task, verb);
  renderModal();
}

// Returns true iff it acted (feature on).
export function toggleWakeView(force) {
  if (!tasksEnabled()) return false;
  toggle(force);
  return true;
}

export function isWakeOpen() {
  return Boolean(wakeViewEl && !wakeViewEl.hidden);
}

// Open WAKE on a task by id (a woken one's notification with no source to
// open); a task already gone says so.
export function openWakeAt(taskId) {
  const known = tasks.has(taskId);
  toggle(true, { taskId: known ? taskId : null });
  focusWakeDialog();
  if (!known) say("that task is no longer in WAKE");
}

// ---------------------------------------------------------------------------
// Init (from the facade's initWake)
// ---------------------------------------------------------------------------
// New Task is static markup outside #wakeDaySurface, so task-channel renders
// cannot erase a half-typed name/wake. Its keydown owns the child form:
// native typing/Tab/Enter stay intact; Escape cancels only this form.
function trapNewTaskTab(form, event) {
  const controls = [...form.elements].filter(
    (control) => !control.disabled && !control.hidden && control.tabIndex >= 0,
  );
  if (!controls.length) return;
  const current = controls.indexOf(document.activeElement);
  const offset = event.shiftKey ? -1 : 1;
  const next = current < 0
    ? (event.shiftKey ? controls.length - 1 : 0)
    : (current + offset + controls.length) % controls.length;
  controls[next].focus();
  event.preventDefault();
}

function wireNewTaskForm() {
  const newTaskForm = $("wakeNewTask");
  // The label is lit's from here on (configureManualTaskForm renders it).
  $("wakeNewTaskWakeLabel")?.replaceChildren();
  configureManualTaskForm();
  newTaskForm?.addEventListener("keydown", (event) => {
    if (event.key === "Tab") trapNewTaskTab(newTaskForm, event);
    if (event.key === "Escape" && !manualTaskSubmitting) {
      event.preventDefault();
      closeManualTaskForm();
      say("");
    }
    event.stopPropagation();
  });
  newTaskForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    submitManualTask();
  });
  $("wakeNewTaskWake")?.addEventListener("input", (event) => {
    paintWhenPreview(event.target.value, "wakeNewWhenPreview");
  });
  $("wakeNewTaskCancel")?.addEventListener("click", () => {
    closeManualTaskForm();
    say("");
  });
}

function wireRowClicks() {
  // Row clicks (day surface): select, and act on a re-click.
  $("wakeDaySurface")?.addEventListener("click", (event) => {
    const m = event.target.closest("button[data-m]");
    if (m) {
      smolderResolve(m.dataset.m);
      return;
    }
    const row = event.target.closest(".wake-row");
    if (row && row.dataset.di !== undefined) {
      focusPane = "day";
      daySel = +row.dataset.di;
      reanchorSelection();
      menuOpen = null;
      renderModal();
    }
  });
  $("wakeLedgerScroll")?.addEventListener("click", (event) => {
    const row = event.target.closest(".wake-lrow");
    if (row && row.dataset.li !== undefined) {
      if (focusPane === "ledger" && ledgerSel === +row.dataset.li) {
        act("Enter");
        return;
      }
      focusPane = "ledger";
      ledgerSel = +row.dataset.li;
      reanchorSelection();
      renderModal();
    }
  });
}

// The modal: hidden for good with the feature off (no socket, config gate).
export function initWakeView(enabled) {
  wakeViewEl = $("wakeView");
  if (!wakeViewEl) return;
  if (!enabled) {
    wakeViewEl.hidden = true;
    return;
  }
  // Topbar ☼ toggle (hidden until the feature is confirmed on).
  const toggleBtn = $("wakeToggle");
  if (toggleBtn) {
    toggleBtn.hidden = false;
    toggleBtn.addEventListener("click", () => toggle());
  }
  // Close button + backdrop click.
  $("wakeClose")?.addEventListener("click", () => toggle(false));
  wakeViewEl.addEventListener("mousedown", (event) => {
    if (event.target === wakeViewEl) toggle(false); // click the dimmed backdrop
  });
  wireNewTaskForm();
  wireRowClicks();
}
