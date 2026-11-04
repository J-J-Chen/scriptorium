// keymap-help.js — the key help overlay (phase 4 increment 4.33): `,` then `?`
// opens it from NORMAL mode (search.js's leader table, core/keymap.js
// "leader.help"), Escape or `,` `?` again close it. It renders the key table
// (core/keymap.js keymapHelpGroups: core's rows and every plugin's bound key)
// through core/html.js on each open, so a plugin key bound since shows. Its
// keys ride keyboard.js's one router as the ladder's "keymap-help" rung (order
// 50): no listener of its own beyond the close button and the backdrop click.

import { html, nothing, render } from "./core/html.js";
import { keymap, keymapHelpGroups } from "./core/keymap.js";

const SCROLL_STEP_PX = 48;
let wired = false;
let returnFocus = null;

const helpEl = () => document.getElementById("keymapHelp");
const bodyEl = () => document.getElementById("keymapHelpBody");

export function isKeymapHelpOpen() {
  const el = helpEl();
  return Boolean(el && !el.hidden);
}

const keyLabels = (row) => html`${row.prefix ? html`<kbd>${row.prefix}</kbd> then ` : nothing}${row.keys.map(
  (key, index) => html`${index ? row.joiner : ""}<kbd>${key}</kbd>`,
)}`;

const helpView = (groups) => html`${groups.map(({ group, rows }) => html`
  <section class="keymap-help-group" data-group=${group}>
    <h3>${group}</h3>
    <dl>${rows.map((row) => html`
      <div class="keymap-help-row" data-binding=${row.id}>
        <dt>${keyLabels(row)}</dt>
        <dd>${row.description}${row.owner ? html` <span class="keymap-help-owner">${row.owner}</span>` : nothing}</dd>
      </div>`)}
    </dl>
  </section>`)}`;

function wire(el) {
  if (wired) return;
  wired = true;
  el.addEventListener("click", (event) => {
    if (event.target === el || event.target.closest('[data-act="close"]')) closeKeymapHelp();
  });
}

export function openKeymapHelp() {
  const el = helpEl();
  const body = bodyEl();
  if (!el || !body) return false;
  wire(el);
  render(helpView(keymapHelpGroups(keymap.list())), body);
  if (el.hidden) {
    returnFocus = document.activeElement;
    el.hidden = false;
    body.scrollTop = 0;
    el.querySelector(".keymap-help-panel")?.focus({ preventScroll: true });
  }
  return true;
}

export function closeKeymapHelp() {
  const el = helpEl();
  if (!el || el.hidden) return;
  const hadFocus = el.contains(document.activeElement);
  el.hidden = true;
  const back = returnFocus;
  returnFocus = null;
  if (hadFocus && back?.isConnected && typeof back.focus === "function") back.focus({ preventScroll: true });
}

export function toggleKeymapHelp() {
  if (isKeymapHelpOpen()) closeKeymapHelp();
  else openKeymapHelp();
}

export function scrollKeymapHelp(direction) {
  bodyEl()?.scrollBy({ top: direction * SCROLL_STEP_PX });
}
