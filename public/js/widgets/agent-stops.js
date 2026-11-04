// widgets/agent-stops.js — the stopped-Claude-sessions chip (#agentStopsWidget).
//
// A Claude turn that an API error ended (the gateway's 503 "No authenticated
// Claude account", the computer sleeping mid-response, a dropped connection)
// looks finished but did none of its work. The server marks such a terminal
// with `activity.stop` (shared/agent-stop-model.js); this chip lists every one
// by workspace and offers Continue / Continue all, which POST exactly the rows
// on screen to /api/agents/continue-stopped. The server re-checks each row and
// types "continue" only where that is safe, and nothing here sends without a
// click.
//
// Data: terminalsSlice.allTerminals (the events socket's pushed inventory, or the
// /api/terminals poll on an older server, plus WS frames), read on
// terminals.js's `terminals:inventory` event. Hidden at 0; a missing or
// malformed stop (an older server) shows nothing. ONE coalesced sticky toast
// announces NEW stops. The stops already there when the page loads, reconnects
// or turns visible (`detail.baseline`) are its silent baseline, so a reload
// never alerts again. A 15s clock tick keeps the clock-read parts current
// (CLOCK_TICK_MS).

import { terminalsSlice } from "../core/state.js";
import { timeAgo } from "../core/util.js";
import { html, nothing, render as renderTemplate, renderKeyed, setAttr } from "../core/html.js";
import { findWorkspace, workspaceKeyForTerminal, workspaceTitle } from "../model/workspaces.js";
import { dismissToast, showNotification } from "../notifications/toasts.js";
import { visitAgentTerminal } from "../notifications/transport.js";
import { registerDropdownCloser } from "./frame.js";
import { currentAgentStop, isAgentStopShape } from "../../../shared/agent-stop-model.js";
import { windowDescriptionTitleHeadline } from "../../../shared/window-description-model.js";

const CONTINUE_URL = "/api/agents/continue-stopped";

// A continued row leaves the list at once; the next summary (running, no stop)
// confirms it. If the same stop is still there after this, the row comes back
// marked, so a "continue" Claude never took cannot hide a session for good.
const CONTINUE_SETTLE_MS = 30_000;
// The rows' ages ("3m ago") and that settle window read the clock, and the
// pushed inventory says nothing while no summary changes: a coarse tick
// repaints while the dropdown is open or a continued row is settling.
const CLOCK_TICK_MS = 15_000;

// The server's per-row answer, as the row's note. Anything else reads "not sent".
const RESULT_NOTES = {
  stale: "changed since you looked — not sent",
  "not-continuable": "this error can't be continued",
  gone: "terminal is gone",
  review: "review session — skipped",
  exited: "Claude has exited",
  "not-claude": "not a Claude session",
  restoring: "still restoring — try again shortly",
  busy: "Claude is busy — not sent",
  dialog: "a dialog is open — not sent",
  draft: "has a draft — not sent",
  queued: "has queued messages — not sent",
  "no-paste": "can't paste into it — not sent",
  "screen-unknown": "couldn't read its screen — not sent",
  "link-down": "terminal link is down — not sent",
  "input-raced": "input changed mid-send — check its input box",
  "in-flight": "already being continued",
  failed: "couldn't send",
};
const CONTINUED_STILL_STOPPED = "continue sent — still stopped";

const widgetEl = document.querySelector("#agentStopsWidget");
const toggleEl = document.querySelector("#agentStopsToggle");
const countEl = document.querySelector("#agentStopsCount");
const dropdownEl = document.querySelector("#agentStopsDropdown");

let started = false;
// The first inventory this module sees is baseline too, whatever its flag says.
let primed = false;
const knownTerminalIds = new Set();
// terminalId -> every stop.at already surfaced (baseline or toasted).
const seenStops = new Map();
// terminalId -> { stopAt, result, detail, at }: the last answer for that stop.
const outcomes = new Map();
// terminalId -> stopAt, while a POST naming it is out.
const pending = new Map();
let continueInFlight = false;
let dropdownOpen = false;
let toastEl = null;
let clockTimer = null;
// A pointer is down inside the dropdown; a repaint that lands meanwhile waits
// for the release (releasePress), or the pressed button would lose its click.
let pressing = false;
let renderAfterPress = false;

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// A live, non-review terminal whose finished turn an API error ended. The
// same filter as the workspace tab aggregate (dead and review terminals out).
function isStopped(terminal) {
  return (
    Boolean(terminal?.id) &&
    terminal.alive !== false &&
    !terminal.review &&
    terminal.activity?.state === "finished" &&
    isAgentStopShape(terminal.activity.stop)
  );
}

// The rows on screen: every stopped terminal, minus one just continued.
function stoppedRows() {
  const now = Date.now();
  const rows = [];
  for (const terminal of terminalsSlice.get().allTerminals) {
    if (!isStopped(terminal)) continue;
    // Judged by today's rules, as the Continue route judges it.
    const stop = currentAgentStop(terminal.activity.stop);
    const known = outcomes.get(terminal.id);
    const outcome = known?.stopAt === stop.at ? known : null;
    if (outcome?.result === "continued" && now - outcome.at < CONTINUE_SETTLE_MS) continue;
    rows.push({ terminal, stop, outcome });
  }
  return rows;
}

function continuableItems(rows) {
  return rows
    .filter((row) => row.stop.continuable && !pending.has(row.terminal.id))
    .map((row) => ({ terminalId: row.terminal.id, stopAt: row.stop.at }));
}

// The window as its header names it ("CUSTOM | headline"); the cwd folder only
// when there is neither, since every terminal in one repo would read its name.
function windowName(terminal, workspace) {
  const item = (workspace?.items || []).find(
    (candidate) => candidate.type === "terminal" && candidate.ref?.terminalId === terminal.id,
  );
  const title = typeof item?.title === "string" ? item.title.trim() : "";
  const headline = windowDescriptionTitleHeadline(terminal) || "";
  if (title && headline) return `${title} | ${headline}`;
  const folder = String(terminal.cwd || "").split("/").filter(Boolean).pop() || "";
  return title || headline || folder || "Claude session";
}

// Workspaces in order of their newest stop, newest rows first; terminals in no
// workspace (detached, or the projection not loaded yet) last.
function groupedRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = workspaceKeyForTerminal(row.terminal) || "";
    if (!groups.has(key)) {
      const workspace = key ? findWorkspace(key) : null;
      groups.set(key, {
        key,
        workspace,
        title: workspace ? workspaceTitle(workspace) : "Not in a workspace",
        rows: [],
      });
    }
    groups.get(key).rows.push(row);
  }
  const atOf = (row) => Date.parse(row.stop.at) || 0;
  for (const group of groups.values()) group.rows.sort((a, b) => atOf(b) - atOf(a));
  const newest = (group) => atOf(group.rows[0]);
  return [...groups.values()].sort((a, b) => Number(!a.key) - Number(!b.key) || newest(b) - newest(a));
}

// "Computer slept · 2, No Claude account (503) · 1"
function reasonSummary(rows) {
  const counts = new Map();
  for (const { stop } of rows) counts.set(stop.label, (counts.get(stop.label) || 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, n]) => `${label} · ${n}`)
    .join(", ");
}

function rowNote(row) {
  // The row dims and its button reads "Sending…": no note on top of that.
  if (pending.get(row.terminal.id) === row.stop.at) return { text: "", tone: "pending" };
  if (row.outcome) {
    const text =
      row.outcome.result === "continued"
        ? CONTINUED_STILL_STOPPED
        : RESULT_NOTES[row.outcome.result] || "not sent";
    return { text, tone: "skipped" };
  }
  if (!row.stop.continuable) return { text: "open it to check", tone: "manual" };
  return null;
}

function paintRow(element, { row, workspace }) {
  const { terminal, stop } = row;
  const note = rowNote(row);
  const isPending = note?.tone === "pending";
  const classes = ["chip-notif", "agent-stops-row"];
  if (!stop.continuable) classes.push("is-manual");
  if (isPending) classes.push("is-pending");
  const tooltip = [stop.message || stop.label, row.outcome?.detail || ""].filter(Boolean).join("\n");
  const age = timeAgo(Date.parse(stop.at));
  setAttr(element, "class", classes.join(" "));
  setAttr(element, "tabindex", "0");
  setAttr(element, "data-terminal-id", terminal.id);
  setAttr(element, "data-stop-at", stop.at);
  setAttr(element, "title", tooltip);
  renderTemplate(html`
      <span class="chip-notif-label">${stop.label}</span>
      <span class="chip-notif-title">${windowName(terminal, workspace)}</span>
      <span class="chip-notif-meta">${age}${note?.text
        ? html`${age ? " · " : ""}<span class="agent-stops-note is-${note.tone}">${note.text}</span>`
        : nothing}</span>
      ${stop.continuable
        ? html`<button type="button" class="agent-stops-continue" data-agent-stops-continue ?disabled=${
          isPending || continueInFlight}>${isPending ? "Sending…" : "Continue"}</button>`
        : nothing}
    `, element);
}

function paintHeader(element, { rows }) {
  const continuable = rows.filter((row) => row.stop.continuable).length;
  setAttr(element, "class", "chip-dropdown-header agent-stops-header");
  renderTemplate(html`
      <span class="chip-dropdown-count">${rows.length}</span>
      <span class="chip-dropdown-title">${rows.length === 1 ? "Claude session stopped" : "Claude sessions stopped"}</span>
      <button type="button" class="agent-stops-continue-all" data-agent-stops-continue-all ?disabled=${
        !continuable || continueInFlight}>${continueInFlight ? "Continuing…" : `Continue all (${continuable})`}</button>
    `, element);
}

const keyOf = (entry) => entry.key;

// A workspace's group: its title, then its rows keyed by terminal id.
function paintGroup(element, { group }) {
  setAttr(element, "class", "agent-stops-group");
  setAttr(element, "data-workspace-key", group.key);
  const entries = [{ key: "title", title: group.title }, ...group.rows.map((row) => ({
    key: `row:${row.terminal.id}`, row, workspace: group.workspace,
  }))];
  renderKeyed(element, entries, {
    key: keyOf,
    update: (child, entry) => {
      if (!entry.row) {
        setAttr(child, "class", "agent-stops-group-title");
        renderTemplate(html`${entry.title}`, child);
      } else {
        paintRow(child, entry);
      }
    },
  });
}

// The keyboard focus inside the dropdown, by what it names: Continue all, or a
// row (and whether its Continue button) by terminal id.
function dropdownFocus() {
  const focused = dropdownEl.contains(document.activeElement) ? document.activeElement : null;
  if (!focused) return null;
  return {
    rowId: focused.closest(".agent-stops-row")?.dataset.terminalId || null,
    all: Boolean(focused.matches("[data-agent-stops-continue-all]")),
    button: Boolean(focused.matches("[data-agent-stops-continue]")),
  };
}

// Header and groups render through core/html.js, each group and row keeping its
// node by key (a group by workspace, a row by terminal id), so the focused row
// stays put while others come, go or reorder. Two cases still drop focus: a
// focused Continue that turns disabled (pending, or a request in flight) and a
// row whose terminal moved to another workspace's group. The focus then goes
// back to the same row (its live Continue when that held it) or Continue all.
function renderDropdown(rows) {
  const focus = dropdownFocus();
  const entries = [{ key: "header", rows }, ...groupedRows(rows).map((group) => ({ key: `group:${group.key}`, group }))];
  renderKeyed(dropdownEl, entries, {
    key: keyOf,
    update: (element, entry) => (entry.group ? paintGroup(element, entry) : paintHeader(element, entry)),
  });
  const active = document.activeElement;
  if (!focus || (dropdownEl.contains(active) && !active.disabled)) return;
  let target = null;
  if (focus.all) target = dropdownEl.querySelector("[data-agent-stops-continue-all]");
  else if (focus.rowId) {
    const row = dropdownEl.querySelector(`.agent-stops-row[data-terminal-id="${CSS.escape(focus.rowId)}"]`);
    target = (focus.button && row?.querySelector("[data-agent-stops-continue]:not([disabled])")) || row;
  }
  target?.focus({ preventScroll: true });
}

function render() {
  const rows = stoppedRows();
  if (!widgetEl) return rows;
  widgetEl.hidden = rows.length === 0;
  widgetEl.classList.toggle("has-notifs", rows.length > 0);
  if (!rows.length) {
    closeDropdown();
    return rows;
  }
  const continuable = rows.filter((row) => row.stop.continuable).length;
  countEl.textContent = String(rows.length);
  const label = `${plural(rows.length, "Claude session")} stopped${
    continuable ? ` · ${continuable} can continue` : ""
  }`;
  toggleEl.title = label;
  toggleEl.setAttribute("aria-label", label);
  if (dropdownOpen) {
    if (pressing) renderAfterPress = true;
    else renderDropdown(rows);
  }
  return rows;
}

// --- the one coalesced toast ----------------------------------------------------

function toastLive() {
  return Boolean(toastEl?.isConnected && !toastEl.classList.contains("dismissing"));
}

// A toast click lands on the document's dropdown closer right after its own
// handler, which would close a dropdown opened inside it: open on the next task.
function openDropdownSoon() {
  window.setTimeout(openDropdown, 0);
}

// `raise`: a NEW stop arrived. Otherwise only a toast already on screen follows
// the list (its text, its [Continue all], or gone with the last row).
function paintToast(rows, raise) {
  const live = toastLive();
  if (!rows.length) {
    if (live) dismissToast(toastEl);
    toastEl = null;
    return;
  }
  if (!live && !raise) return;
  const title = `Claude stopped in ${plural(rows.length, "session")}`;
  const body = reasonSummary(rows);
  // Never a dead button: while a POST is out the toast offers only [Show],
  // and continueStops' refresh() brings [Continue all] back when it settles.
  const canContinue = !continueInFlight && continuableItems(rows).length > 0;
  if (live && toastEl.dataset.canContinue === (canContinue ? "1" : "0")) {
    const titleEl = toastEl.querySelector(".toast-title");
    const bodyEl = toastEl.querySelector(".toast-body");
    if (titleEl) titleEl.textContent = title;
    if (bodyEl) bodyEl.textContent = body;
    return;
  }
  // Rebuild (first raise, or [Continue all] came or went) in the old one's slot.
  const previous = live ? toastEl : null;
  const parent = previous?.parentNode || null;
  const next = previous?.nextSibling || null;
  previous?.remove();
  const el = showNotification({
    title,
    body,
    kind: "agent-stop",
    sticky: true,
    onActivate: openDropdownSoon,
    actions: [
      // It opens nothing, so focus stays where it was (a terminal mid-typing);
      // [Show] and the toast body move it to the dropdown, for its Escape.
      canContinue
        ? { label: "Continue all", primary: true, keepFocus: true, onClick: () => void continueAll() }
        : null,
      { label: "Show", onClick: openDropdownSoon },
    ].filter(Boolean),
  });
  if (!el) return;
  el.dataset.canContinue = canContinue ? "1" : "0";
  if (parent && next?.parentNode === parent) parent.insertBefore(el, next);
  toastEl = el;
}

function refresh({ raise = false } = {}) {
  paintToast(render(), raise);
  syncClock();
}

// --- the clock tick ------------------------------------------------------------------

function settling() {
  const now = Date.now();
  for (const outcome of outcomes.values()) {
    if (outcome.result === "continued" && now - outcome.at < CONTINUE_SETTLE_MS) return true;
  }
  return false;
}

function syncClock() {
  const wanted = dropdownOpen || settling();
  if (wanted && !clockTimer) {
    clockTimer = window.setInterval(() => refresh(), CLOCK_TICK_MS);
  } else if (!wanted && clockTimer) {
    window.clearInterval(clockTimer);
    clockTimer = null;
  }
}

// --- inventory -------------------------------------------------------------------

function handleInventory(event) {
  const silent = !primed || event?.detail?.baseline === true;
  primed = true;
  const present = new Set();
  let fresh = 0;
  for (const terminal of terminalsSlice.get().allTerminals) {
    if (!terminal?.id) continue;
    present.add(terminal.id);
    if (!isStopped(terminal)) continue;
    const at = terminal.activity.stop.at;
    let seen = seenStops.get(terminal.id);
    if (!seen) seenStops.set(terminal.id, (seen = new Set()));
    if (seen.has(at)) continue;
    seen.add(at);
    // A terminal first seen already stopped is no more news than one seen at
    // page load (the legacy finish toast's rule).
    if (!silent && knownTerminalIds.has(terminal.id)) fresh += 1;
  }
  knownTerminalIds.clear();
  for (const id of present) knownTerminalIds.add(id);
  for (const id of [...seenStops.keys()]) if (!present.has(id)) seenStops.delete(id);
  // An answer belongs to one stop: forget it once that stop is gone.
  for (const [id, outcome] of outcomes) {
    const terminal = terminalsSlice.get().allTerminals.find((candidate) => candidate?.id === id);
    if (!isStopped(terminal) || terminal.activity.stop.at !== outcome.stopAt) outcomes.delete(id);
  }
  refresh({ raise: fresh > 0 });
}

// --- continue --------------------------------------------------------------------

// The toast's [Continue all] has no list on screen: it sends the rows the
// dropdown would show right now.
function continueAll() {
  return continueStops(continuableItems(stoppedRows()));
}

// The dropdown's Continue all sends exactly the rows it shows with a live
// Continue button, each by the stop it names.
function displayedItems() {
  return [...dropdownEl.querySelectorAll(".agent-stops-row[data-terminal-id]")]
    .filter((row) => row.querySelector("[data-agent-stops-continue]:not([disabled])"))
    .map((row) => ({ terminalId: row.dataset.terminalId, stopAt: row.dataset.stopAt }));
}

function continueOne(terminalId, stopAt) {
  const row = stoppedRows().find((candidate) => candidate.terminal.id === terminalId);
  if (!row?.stop.continuable || row.stop.at !== stopAt) return Promise.resolve();
  return continueStops([{ terminalId, stopAt }]);
}

function summaryTitle(continued, skipped) {
  if (!skipped) return `Continued ${plural(continued, "session")}`;
  if (!continued) return `Nothing continued · ${skipped} skipped`;
  return `Continued ${continued} · ${skipped} skipped`;
}

// One click, one POST, never retried. The server acts only on the rows named
// here, each by the stop the user saw (stopAt), and re-checks every one.
async function continueStops(items) {
  if (continueInFlight || !items.length) return;
  continueInFlight = true;
  for (const { terminalId, stopAt } of items) {
    pending.set(terminalId, stopAt);
    outcomes.delete(terminalId);
  }
  refresh();
  let failure = "";
  let results = null;
  try {
    const response = await fetch(CONTINUE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items }),
    });
    const payload = await response.json().catch(() => null);
    if (response.status === 404) {
      failure = "This server can't continue sessions yet. Restart it to load the update, then try again.";
    } else if (response.status === 415) {
      failure = "The server refused the request (415).";
    } else if (!response.ok) {
      failure = payload?.error || `The server answered ${response.status}.`;
    } else if (!payload?.ok || !Array.isArray(payload.results)) {
      failure = payload?.error || "The server's answer wasn't usable.";
    } else {
      results = payload.results;
    }
  } catch {
    failure = "Couldn't reach the Scriptorium server.";
  }
  continueInFlight = false;
  for (const { terminalId } of items) pending.delete(terminalId);
  if (failure) {
    // Nothing was continued: the rows stay as they were.
    refresh();
    showNotification({ title: "Couldn't continue", body: failure, kind: "agent-stop" });
    return;
  }
  const at = Date.now();
  const answers = new Map(
    results
      .filter((entry) => entry && typeof entry.terminalId === "string")
      .map((entry) => [entry.terminalId, entry]),
  );
  let continued = 0;
  const skipped = new Map();
  for (const { terminalId, stopAt } of items) {
    const answer = answers.get(terminalId);
    const result = typeof answer?.result === "string" ? answer.result : "failed";
    const detail = typeof answer?.detail === "string" ? answer.detail.slice(0, 200) : "";
    outcomes.set(terminalId, { stopAt, result, detail, at });
    if (result === "continued") {
      continued += 1;
    } else {
      const note = RESULT_NOTES[result] || "not sent";
      skipped.set(note, (skipped.get(note) || 0) + 1);
    }
  }
  refresh();
  const skippedCount = items.length - continued;
  showNotification({
    title: summaryTitle(continued, skippedCount),
    body: skippedCount
      ? [...skipped].map(([note, n]) => `${note} · ${n}`).join(", ")
      : `Sent “continue” to ${continued === 1 ? "it" : "each one"}.`,
    kind: "agent-stop",
    onActivate: skippedCount ? openDropdownSoon : null,
  });
}

// --- dropdown --------------------------------------------------------------------

function openDropdown() {
  if (dropdownOpen || !widgetEl || widgetEl.hidden) return;
  dropdownOpen = true;
  widgetEl.classList.add("open");
  // Lift the top bar above in-page overlays, like the sibling dropdowns.
  document.body.classList.add("chip-popover-open");
  toggleEl.setAttribute("aria-expanded", "true");
  renderDropdown(stoppedRows());
  dropdownEl.hidden = false;
  syncClock();
}

function closeDropdown() {
  if (!dropdownOpen) return;
  dropdownOpen = false;
  widgetEl.classList.remove("open");
  document.body.classList.remove("chip-popover-open");
  toggleEl.setAttribute("aria-expanded", "false");
  dropdownEl.hidden = true;
  syncClock();
}

// See `pressing`: the repaint held back by a press runs after its click (the
// same task as this pointerup, hence the timeout).
function releasePress() {
  if (!pressing) return;
  pressing = false;
  if (!renderAfterPress) return;
  renderAfterPress = false;
  window.setTimeout(() => {
    if (pressing) renderAfterPress = true;
    else if (dropdownOpen) renderDropdown(stoppedRows());
  }, 0);
}

// Enter/Space act here only: the shell's normal-mode Enter (window pop-out) or
// its edit-mode self-heal must not also run and cancel the activation.
function keepActivationLocal(event) {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

function visitRow(rowEl) {
  closeDropdown();
  visitAgentTerminal(rowEl.dataset.terminalId);
}

toggleEl?.addEventListener("keydown", keepActivationLocal);
toggleEl?.addEventListener("click", (event) => {
  event.stopPropagation();
  if (event.detail !== 0) toggleEl.blur();
  if (dropdownOpen) closeDropdown();
  else openDropdown();
});

dropdownEl?.addEventListener("click", (event) => {
  // The buttons repaint the dropdown before this click reaches the document's
  // closer, which would then see a detached target as an outside click.
  if (event.target.closest("[data-agent-stops-continue-all]")) {
    event.stopPropagation();
    void continueStops(displayedItems());
    return;
  }
  const row = event.target.closest(".agent-stops-row[data-terminal-id]");
  if (!row) return;
  if (event.target.closest("[data-agent-stops-continue]")) {
    event.stopPropagation();
    void continueOne(row.dataset.terminalId, row.dataset.stopAt);
    return;
  }
  visitRow(row);
});

dropdownEl?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  keepActivationLocal(event);
  if (event.target.closest("button")) return;
  const row = event.target.closest(".agent-stops-row[data-terminal-id]");
  if (!row) return;
  event.preventDefault();
  visitRow(row);
});

// Only a press that can click: a right or Ctrl-click opens the context menu,
// whose release the page may never see.
dropdownEl?.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && !event.ctrlKey) pressing = true;
});

registerDropdownCloser({
  isOpen: () => dropdownOpen,
  contains: (target) => Boolean(widgetEl?.contains(target)),
  close: closeDropdown,
});

export function initAgentStops() {
  if (started || !widgetEl) return;
  started = true;
  window.addEventListener("terminals:inventory", handleInventory);
  window.addEventListener("pointerup", releasePress, true);
  window.addEventListener("pointercancel", releasePress, true);
  // A release the page never sees (the window lost focus mid-press). Not a
  // capture listener: every element's blur would pass through it.
  window.addEventListener("blur", releasePress);
  // Whatever the inventory already holds is baseline (never toasted).
  handleInventory();
}
