// The one rendering primitive (phase 4 increment 4.31): lit-html's html`…`
// templates, render() and nothing, from the /vendor/lit-html mount
// (asset-fingerprint.js FE_VENDOR_MOUNTS). This is the only module that
// imports lit-html (probe-fe-layering rules (c) and (m)); everything else
// imports these three from here, plus renderSlot, renderKeyed and setAttr
// below.
//
// render(template, container) diffs against the template last rendered into
// that container, so a re-render updates the changed parts in place and the
// focused element stays the same node. An interpolated value is text (or an
// attribute or property value), never markup: lit-html escapes it, so no
// esc() is needed and none may be added. render() appends into a container
// that already has children, and any later innerHTML or textContent write into
// a container lit renders into breaks its next render.
import { html, nothing, render } from "/vendor/lit-html/lit-html.js";

export { html, nothing, render };

// renderSlot(name, template): a plugin's page markup (4.28b) renders at its
// slot, a `<!-- slot:<name> -->` comment index.html keeps where the markup
// was, so the nodes land in that exact place with no wrapper element (the
// same tree for selectors and layout). lit-html keeps the part on the marker,
// so two slots in one parent never replace each other. False when index.html
// has no such slot (a page from before it, or a typo).
export function renderSlot(name, template) {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.data.trim() !== `slot:${name}`) continue;
    render(template, node.parentNode, { renderBefore: node });
    return true;
  }
  return false;
}

// container -> Map(key -> element), the elements renderKeyed placed there.
const keyedRows = new WeakMap();

// A list whose rows keep their node by key (4.31c). lit diffs an array by
// position, so a row inserted above a focused one would rebind the focused
// node to another item; only lit-html.js is mounted, so its `repeat` is not
// available. Instead each item gets its own element, reused for the same
// key(item) on every call: update(element, item) sets its attributes and
// render()s its content into it. Rows whose key is gone are removed. The
// container holds only these rows (its other children are cleared on the first
// call). Order is fixed by moving only out-of-place rows, and never the row
// that holds the focus: the rows before it move in front of it and the rest
// behind it, since moving a node blurs it.
export function renderKeyed(container, items, { key, tag = "div", update }) {
  let previous = keyedRows.get(container);
  if (!previous) {
    previous = new Map();
    container.replaceChildren();
  }
  const rows = new Map();
  const wanted = [];
  for (const item of items) {
    const id = key(item);
    if (rows.has(id)) throw new Error(`renderKeyed: duplicate key ${id}`);
    const element = previous.get(id) ?? document.createElement(typeof tag === "function" ? tag(item) : tag);
    rows.set(id, element);
    wanted.push(element);
  }
  for (const [id, element] of previous) if (!rows.has(id)) element.remove();
  keyedRows.set(container, rows);
  wanted.forEach((element, index) => update(element, items[index]));
  const active = document.activeElement;
  const pin = active && active !== document.body ? wanted.findIndex((element) => element.contains(active)) : -1;
  if (pin < 0) {
    placeInOrder(container, wanted, container.firstChild);
  } else {
    placeInOrder(container, wanted.slice(0, pin), container.firstChild);
    placeInOrder(container, wanted.slice(pin + 1), wanted[pin].nextSibling);
  }
}

// Set (or, for null, remove) one attribute of a renderKeyed row, never
// rewriting an unchanged value: a repaint that moved nothing leaves the live
// node (focus, hover, a click in progress, a tooltip) exactly as it was.
export function setAttr(element, name, value) {
  if (value == null || value === false) element.removeAttribute(name);
  else if (element.getAttribute(name) !== String(value)) element.setAttribute(name, String(value));
}

// Walk `elements` from `cursor`, inserting each one that is not already there.
// The focused row is never in `elements`, so the cursor stops at it and the
// rows due before it are inserted in front of it.
function placeInOrder(container, elements, cursor) {
  for (const element of elements) {
    if (element === cursor) cursor = cursor.nextSibling;
    else container.insertBefore(element, cursor);
  }
}
