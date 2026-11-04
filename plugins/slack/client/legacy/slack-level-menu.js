// One four-level Slack notification menu, shared by every host that offers it:
// the top-bar widget's per-card control, roster chips and "Mute channels…"
// picker rows, and the Messages navigation rows.
//
// It is a single FIXED-POSITION portal on <body>, not a child of whichever
// control opened it, because both hosts clip: the widget dropdown scrolls
// (a menu below a chip in its footer roster is simply not visible), and the
// Messages navigation list clips on both axes (overflow-y:auto computes
// overflow-x to auto). One portal also means one open menu — a shared id could
// otherwise open two identical popovers for a channel that has both a card and a
// roster chip.
//
// Presentation and geometry only. What a level MEANS is server-side policy in
// slack-notify-levels.js at the repo root.

import { SLACK_NOTIFY_LEVELS } from "./slack-notify-levels.js";

const MENU_ID = "slackLevelMenu";

let menuEl = null;
let anchorEl = null;
let session = null; // { key, id, name, onPick, reanchor }
let positionFrame = null;

/**
 * The anchor's rect, or null when it has been scrolled out of a clipping
 * ancestor. Same walk as the reaction tooltip and the emoji picker: a floating
 * portal must not keep pointing at a control the user can no longer see.
 */
function anchorVisibleRect() {
  if (!anchorEl?.isConnected) return null;
  const rect = anchorEl.getBoundingClientRect();
  let visibleLeft = Math.max(0, rect.left);
  let visibleTop = Math.max(0, rect.top);
  let visibleRight = Math.min(window.innerWidth, rect.right);
  let visibleBottom = Math.min(window.innerHeight, rect.bottom);
  for (let ancestor = anchorEl.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    if (!clipsX && !clipsY) continue;
    const ancestorRect = ancestor.getBoundingClientRect();
    if (clipsX) {
      visibleLeft = Math.max(visibleLeft, ancestorRect.left);
      visibleRight = Math.min(visibleRight, ancestorRect.right);
    }
    if (clipsY) {
      visibleTop = Math.max(visibleTop, ancestorRect.top);
      visibleBottom = Math.min(visibleBottom, ancestorRect.bottom);
    }
  }
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return null;
  return rect;
}

function menuOptions() {
  return [...(menuEl?.querySelectorAll(".slack-level-option") || [])];
}

function moveFocus(delta) {
  const options = menuOptions();
  if (!options.length) return;
  const current = options.indexOf(document.activeElement);
  const next = current < 0 ? 0 : (current + delta + options.length) % options.length;
  options[next].focus({ preventScroll: true });
}

function handleKeydown(event) {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSlackLevelMenu();
    return;
  }
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    moveFocus(event.key === "ArrowDown" ? 1 : -1);
    return;
  }
  // Every other plain key stays in the menu too. It is a portal on <body>, so a
  // menu opened from the widget sits outside every host's keyboard shield, and
  // the page router underneath would otherwise act on it: the workspace's bare
  // Enter pops a window out and its preventDefault swallows the option's native
  // activation, and a letter can land in an agent terminal. Modifier combos keep
  // reaching their app-level handlers.
  if (!event.metaKey && !event.ctrlKey && !event.altKey) event.stopPropagation();
}

function queuePosition() {
  if (positionFrame || !menuEl || menuEl.hidden) return;
  positionFrame = requestAnimationFrame(position);
}

function position() {
  positionFrame = null;
  if (!menuEl || menuEl.hidden) return;
  const anchorRect = anchorVisibleRect();
  if (!anchorRect) {
    // Scrolled out of its host. Leaving the menu floating over unrelated content
    // while still writing to an off-screen channel is worse than closing it.
    closeSlackLevelMenu({ restoreFocus: false });
    return;
  }
  const menuRect = menuEl.getBoundingClientRect();
  const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  const margin = 8 * zoom;
  const gap = 4 * zoom;
  let left = anchorRect.right - menuRect.width;
  left = Math.max(margin, Math.min(left, window.innerWidth - menuRect.width - margin));
  let top = anchorRect.bottom + gap;
  if (top + menuRect.height + margin > window.innerHeight) {
    top = anchorRect.top - menuRect.height - gap; // flip above
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - menuRect.height - margin));
  // DOMRects are post-zoom viewport pixels; fixed-position offsets inside the
  // zoomed root are pre-zoom values.
  menuEl.style.left = `${left / zoom}px`;
  menuEl.style.top = `${top / zoom}px`;
}

function ensureMenu() {
  if (menuEl) return menuEl;
  const menu = document.createElement("div");
  menu.id = MENU_ID;
  menu.className = "slack-level-menu";
  menu.setAttribute("role", "menu");
  menu.hidden = true;
  document.body.append(menu);
  menuEl = menu;
  menu.addEventListener("keydown", handleKeydown);
  document.addEventListener("scroll", queuePosition, { capture: true, passive: true });
  window.addEventListener("resize", queuePosition, { passive: true });
  // The UI-scale chip rewrites the root element's inline zoom.
  new MutationObserver(queuePosition).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });
  // Anything outside the menu and its anchor dismisses it. Capture phase, so the
  // anchor's own toggle handler still sees its click.
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (menu.hidden) return;
      if (menu.contains(event.target) || anchorEl?.contains(event.target)) return;
      closeSlackLevelMenu({ restoreFocus: false });
    },
    { capture: true },
  );
  return menu;
}

/** The open menu's key, so a host can render its control as pressed. */
export function slackLevelMenuKey() {
  return session?.key || null;
}

export function slackLevelMenuContains(target) {
  return Boolean(menuEl && !menuEl.hidden && target && menuEl.contains(target));
}

export function closeSlackLevelMenu({ restoreFocus = true } = {}) {
  if (!menuEl || menuEl.hidden) return;
  const anchor = anchorEl;
  menuEl.hidden = true;
  menuEl.replaceChildren();
  anchorEl = null;
  session = null;
  anchor?.setAttribute("aria-expanded", "false");
  if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true });
}

/**
 * Open (or re-open) the menu against `anchor`.
 *
 * `key` identifies the CONTROL, not the channel: the same channel can have a card
 * and a roster chip, and only one of them is open at a time.
 * `reanchor()` is called after a host repaint and returns the control's
 * replacement element (hosts here rebuild their DOM wholesale), or null to close.
 */
export function openSlackLevelMenu(anchor, { key, id, name = "", level, onPick, reanchor = null }) {
  if (!anchor?.isConnected || !id || typeof onPick !== "function") return;
  const menu = ensureMenu();
  closeSlackLevelMenu({ restoreFocus: false });
  anchorEl = anchor;
  session = { key: key || id, id, name, onPick, reanchor };
  menu.setAttribute("aria-label", `Notifications for ${name ? `#${name}` : id}`);
  menu.dataset.conversationId = id;
  menu.replaceChildren();
  for (const entry of SLACK_NOTIFY_LEVELS) {
    const current = entry.level === level;
    const option = document.createElement("button");
    option.type = "button";
    option.className = `slack-level-option${current ? " is-current" : ""}`;
    option.dataset.level = entry.level;
    option.title = entry.detail;
    option.setAttribute("role", "menuitemradio");
    option.setAttribute("aria-checked", String(current));
    const mark = document.createElement("span");
    mark.className = "slack-level-option-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.textContent = current ? "●" : "○";
    option.append(mark, document.createTextNode(entry.label));
    option.addEventListener("click", (event) => {
      // Muting hides both the channel and its threads, so it requires an
      // intentional pointer click. Native buttons synthesize click(detail=0)
      // for Enter/Space; ignore that destructive keyboard activation while
      // leaving the three non-destructive levels keyboard-accessible.
      if (entry.level === "muted" && event.detail === 0) return;
      const pick = session?.onPick;
      closeSlackLevelMenu({ restoreFocus: false });
      pick?.(entry.level);
    });
    menu.append(option);
  }
  menu.hidden = false;
  anchor.setAttribute("aria-expanded", "true");
  positionFrame = requestAnimationFrame(position);
  (menuOptions().find((option) => option.classList.contains("is-current")) ||
    menuOptions()[0])?.focus({ preventScroll: true });
}

/** Re-point an open menu after its host repainted the anchor away. */
export function reanchorSlackLevelMenu() {
  if (!menuEl || menuEl.hidden || !session) return;
  const replacement = session.reanchor?.(session);
  if (replacement === undefined) return; // host has no opinion; leave as-is
  if (!replacement) {
    closeSlackLevelMenu({ restoreFocus: false });
    return;
  }
  if (replacement === anchorEl) return;
  const hadFocus = menuOptions().includes(document.activeElement);
  anchorEl = replacement;
  replacement.setAttribute("aria-expanded", "true");
  if (hadFocus) document.activeElement?.focus({ preventScroll: true });
  queuePosition();
}
