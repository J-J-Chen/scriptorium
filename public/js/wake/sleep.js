// @ts-check
// wake/sleep.js — the WAKE strip's Sleeping rows (asleep/waiting/parked,
// soonest wake first, each with a forward-only "in 3h · 04:00" label) and
// their keys, plus what every strip row shares: its painter (paintStripRow)
// and the front of its keydown. The strip itself is wake/list.js.

import { html, render, setAttr } from "../core/html.js";
import { normalizedKey } from "../core/util.js";
import { focusWorkspace } from "../window.js";
import { DAY, DORMANT_STATES, tasks } from "./model.js";
import { command, doneWithStatus, focusPrevHotEvent, focusWakeDialog, toggle } from "./detail.js";

// The strip's Sleeping label: when it wakes, read FORWARD only (inv 5 — age is
// position, never debt). "in 23m" inside the hour, "in 3h · 04:00" inside 12h,
// then the ledger's today/tmrw/weekday/date ladder (with the time while the day
// is close). A date already reached reads "due" (the next sweep surfaces it),
// never "late" or an age.
const SLEEP_WDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SLEEP_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function sleepLabel(ts, nowMs = Date.now()) {
  if (!ts) return "";
  const left = ts - nowMs;
  if (left <= 0) return "due";
  const minutes = Math.ceil(left / 60e3);
  if (minutes < 60) return `in ${minutes}m`;
  const d = new Date(ts);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (left < 12 * 3600e3) return `in ${Math.max(1, Math.floor(left / 3600e3))}h · ${hm}`;
  const now = new Date(nowMs);
  if (d.toDateString() === now.toDateString()) return `today ${hm}`;
  if (d.toDateString() === new Date(nowMs + DAY).toDateString()) return `tmrw ${hm}`;
  if (left < 6 * DAY) return `${SLEEP_WDAYS[d.getDay()]} ${hm}`;
  return `${SLEEP_MONTHS[d.getMonth()]} ${d.getDate()}`;
}

// One strip row's button. A row keeps its node by task id in whichever group
// the task is now (a sleeper that wakes under the keyboard is the same focused
// button, now a Hot or Tasks row), so every attribute any kind sets is set or
// cleared here: only a hot row has data-term and aria-current.
export function paintStripRow(element, { className, taskId, term = null, current = false, title, content }) {
  setAttr(element, "class", className);
  setAttr(element, "data-task-id", taskId);
  setAttr(element, "data-term", term);
  setAttr(element, "aria-current", current ? "true" : null);
  setAttr(element, "title", title);
  render(content, element);
}

const SLEEP_GLYPHS = { asleep: "◌", waiting: "⏳", parked: "⏸" };

// Rows carry data-task-id ONLY (never data-term or the hot/task row classes),
// so a click opens the ledger instead of visiting a terminal.
export function paintSleepRow(element, { it, nowMs }) {
  const label = sleepLabel(it.trigger?.date, nowMs);
  const who = it.state === "waiting" && it.trigger?.who ? ` on ${it.trigger.who}` : "";
  paintStripRow(element, {
    className: `wake-strip-row wake-strip-sleep-row is-${it.state}`,
    taskId: it.id,
    title: `${it.title || "(untitled)"} — ${it.state}${who}${label ? ` · wakes ${label}` : ""} · Enter/q details · p/w wake now · d done · x drop`,
    content: html`
          <span class="g">${SLEEP_GLYPHS[it.state] || "◌"}</span><span class="nm">${it.title || "(untitled)"}</span><span class="when">${label}</span>`,
  });
}

// A Sleeping row is a visible, explicit keyboard context for ITS task (unlike a
// source-context `d`, which never ends a sleep unseen — 5aaf6ac). Every key it
// handles is consumed, even when the task already left, so none falls through
// to the normal-mode router, whose d/s/q would act on the ACTIVE terminal's hot
// loop instead of the row the user is looking at.
export function openSleepingTask(taskId, row = null) {
  row?.blur();
  // Lands selected in the ledger (selectTaskById), the proven context-q path;
  // focus moves into the dialog so the modal's own router owns the next key.
  toggle(true, { taskId });
  focusWakeDialog();
}

// The letters a strip row owns. normalizedKey lowercases a shifted letter, so a
// Shift+D a row declined would reach the normal-mode router as a bare `d` and
// act on the ACTIVE terminal's hot loop: every strip element eats these
// shifted (Shift+Y, the backward hot walk, excepted), and a held d/x
// (event.repeat) never acts again on the row its removal handed focus to.
export const STRIP_VERB_KEYS = ["d", "s", "q", "x", "p", "w", "y"];

function stripKeyIsInert(event, key) {
  if (event.shiftKey) return STRIP_VERB_KEYS.includes(key);
  return event.repeat && (key === "d" || key === "x");
}

// The front of every strip row's keydown: Shift+Y walks the hot lane backwards
// (as from every strip row), an inert key is eaten unacted, and any other
// shifted key passes. "eat", "pass" or "verb" (the row's own key).
export function stripRowKeyFront(event, key) {
  if (event.shiftKey && key === "y") {
    focusPrevHotEvent();
    return "eat";
  }
  if (stripKeyIsInert(event, key)) return "eat";
  return event.shiftKey ? "pass" : "verb";
}

export function consumeKey(event) {
  event.preventDefault();
  event.stopPropagation();
  return true;
}

export function leaveStrip(element) {
  element.blur();
  focusWorkspace();
}

// A focused hot or Sleeping row: `verbs` maps a key to what it does to the
// row's task, resolved by id at the instant of the keystroke (a delta can
// re-render the strip at any time); a task that is gone (or not one `owns`)
// only eats the key. Escape leaves the strip.
export function handleStripRowKeydown(event, row, verbs, owns) {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const key = normalizedKey(event);
  const front = stripRowKeyFront(event, key);
  if (front === "pass") return false;
  if (front === "verb") {
    if (key === "Escape") {
      leaveStrip(row);
    } else if (!verbs.has(key)) {
      return false;
    } else {
      const task = tasks.get(row.dataset.taskId);
      if (task && owns(task)) verbs.get(key)(task, row, key);
    }
  }
  return consumeKey(event);
}

// Re-sleep/park edits live in the ledger: Enter/q/s/y open it on this task.
const openInLedger = (task, row) => openSleepingTask(task.id, row);
// Wake now: the ledger's Enter (cool -> Today; slept hot -> hot).
const wakeNow = (task) => command("wake", { id: task.id });
const SLEEP_ROW_VERBS = new Map([
  ["Enter", openInLedger],
  ["q", openInLedger],
  ["s", openInLedger],
  ["y", openInLedger],
  ["p", wakeNow],
  ["w", wakeNow],
  ["d", (task) => doneWithStatus(task.id)],
  ["x", (task) => command("drop", { id: task.id })],
]);
const isDormant = (task) => DORMANT_STATES.includes(task.state);

export function handleWakeStripSleepKeydown(event, row) {
  return handleStripRowKeydown(event, row, SLEEP_ROW_VERBS, isDormant);
}
