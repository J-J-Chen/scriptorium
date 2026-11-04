// widgets/chip.js — the top-bar chip factory a plugin's client builds its chip
// with (phase 3 increment 3.4; host.topbar.addChip's build({createChip})).
// It reproduces the frame every integration chip in index.html hand-writes: a
// toggle (glyph, count, latest), an optional DND toggle (frame.js
// createDndToggle) and an optional dropdown with the one shared closer
// (frame.js registerDropdownCloser). Every element carries the neutral chip-*
// class the stylesheet styles (chip, chip-toggle, chip-count, …; 3.25 deleted
// the old linear-* twins) plus the chip's own ${id}-widget, ${id}-toggle and
// ${id}-dropdown hooks for its accent, so a chip built here looks like the
// hand-written ones at every UI scale. Builds DOM only when called: nothing
// runs at import.
import { escapeHtml } from "../core/util.js";
import { html, render } from "../core/html.js";
import { notificationSourceDndState } from "../notifications/dnd.js";
import { createDndToggle, registerDropdownCloser } from "./frame.js";

const DND_ICON = html`<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path
  d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" /><path class="notif-dnd-slash" d="M4 4l16 16" /></svg>`;

function el(tag, classes, attrs = {}) {
  const node = document.createElement(tag);
  if (classes) node.className = classes;
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined && value !== null) node.setAttribute(name, String(value));
  }
  return node;
}

// createChip({id, title, glyph, dropdown, dnd, hidden}) -> the chip's parts
// and its controls. `glyph` is trusted SVG/HTML markup from the plugin's own
// client; `title` is text. `dropdown: {label, role, render(dropdownEl)}` adds a
// dropdown the toggle opens (render runs on every open); `dnd: {source, label,
// onSettle}` adds the DND toggle for that notification source.
export function createChip({ id, title = "", glyph = "", dropdown = null, dnd = null, hidden = true } = {}) {
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]*$/.test(id)) throw new Error(`createChip: bad id ${JSON.stringify(id)}`);
  const root = el("div", `chip ${id}-widget`, { id: `${id}Widget`, "data-chip": id });
  root.hidden = Boolean(hidden);
  const toggle = el("button", `chip-toggle ${id}-toggle`, {
    id: `${id}Toggle`,
    type: "button",
    title,
    "aria-label": title,
    ...(dropdown ? { "aria-haspopup": "true", "aria-expanded": "false" } : {}),
  });
  const glyphEl = el("span", "chip-glyph", { "aria-hidden": "true" });
  glyphEl.innerHTML = glyph;
  const countEl = el("span", "chip-count", { id: `${id}Count` });
  countEl.textContent = "0";
  const latestEl = el("span", "chip-latest", { id: `${id}Latest` });
  toggle.append(glyphEl, countEl, latestEl);
  root.append(toggle);

  let open = false;
  let dropdownEl = null;
  const setOpen = (next) => {
    if (!dropdownEl || next === open) return;
    open = next;
    root.classList.toggle("open", open);
    document.body.classList.toggle("chip-popover-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    dropdownEl.hidden = !open;
    if (open) dropdown.render?.(dropdownEl);
  };

  let dndButton = null;
  let dndOn = false;
  let dndPending = false;
  const renderDnd = () => {
    if (!dndButton) return;
    const name = dnd.label || title || id;
    const action = `${dndOn ? "Turn off" : "Turn on"} Do Not Disturb for ${name}`;
    root.classList.toggle("is-dnd", dndOn);
    dndButton.setAttribute("aria-pressed", String(dndOn));
    dndButton.setAttribute("aria-disabled", String(dndPending));
    dndButton.setAttribute("aria-label", action);
    dndButton.title = action;
  };
  if (dnd?.source) {
    dndOn = notificationSourceDndState(dnd.source).enabled;
    dndButton = el("button", "notif-dnd-toggle", { id: `${id}Dnd`, type: "button" });
    render(DND_ICON, dndButton);
    const toggleDnd = createDndToggle({
      source: dnd.source,
      isPending: () => dndPending,
      setPending: (value) => { dndPending = value; },
      getUi: () => dndOn,
      setUi: (value) => { dndOn = value; },
      // The revision fences a widget's own reads; a chip's owner applies a
      // read's DND through setDnd, which a pending write ignores.
      bumpRevision: () => {},
      render: renderDnd,
      takeRefreshAfterPending: () => false,
      onSettle: () => dnd.onSettle?.(),
    });
    dndButton.addEventListener("click", (event) => {
      event.stopPropagation();
      void toggleDnd();
    });
    root.append(dndButton);
    renderDnd();
  }

  if (dropdown) {
    dropdownEl = el("div", `chip-dropdown ${id}-dropdown`, {
      id: `${id}Dropdown`,
      role: dropdown.role || "menu",
      "aria-label": dropdown.label || title,
    });
    dropdownEl.hidden = true;
    root.append(dropdownEl);
    toggle.addEventListener("click", () => setOpen(!open));
    registerDropdownCloser({
      isOpen: () => open,
      contains: (target) => root.contains(target),
      close: () => setOpen(false),
    });
  }

  return {
    root,
    toggle,
    countEl,
    latestEl,
    dropdownEl,
    dndButton,
    setCount(count, { latest = "" } = {}) {
      countEl.textContent = String(count);
      latestEl.textContent = latest;
    },
    // The dropdown's header row: an optional count badge, then the title.
    headerHtml: (text, count = null) => `<div class="chip-dropdown-header">${
      count === null ? "" : `<span class="chip-dropdown-count">${escapeHtml(String(count))}</span>`
    }<span class="chip-dropdown-title">${escapeHtml(text)}</span></div>`,
    isOpen: () => open,
    open: () => setOpen(true),
    close: () => setOpen(false),
    // A DND state a poll or a policy frame brought.
    setDnd(enabled) {
      if (dndPending) return;
      dndOn = Boolean(enabled);
      renderDnd();
    },
  };
}
