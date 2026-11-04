// slack-reaction-tooltip.js — leaf: the reaction-hover tooltip (position/show/
// hide/attach) over slackMessagesState, the refs leaf's directory lookup and the
// server's reactor labels.

import { slackMessagesState } from "./slack-messages-state.js";
import { slackDirectoryUser } from "./slack-messages-refs.js";
import { slackServerUserLabel } from "/js/slack-message-text.js";

const SLACK_REACTION_TOOLTIP_ID = "slack-message-reaction-tooltip";

const MAX_SLACK_REACTION_TOOLTIP_NAMES = 8;

const MAX_SLACK_REACTION_TOOLTIP_NAME_CHARS = 64;

let slackReactionTooltipEl = null;

let slackReactionTooltipTarget = null;

let slackReactionTooltipFrame = null;

let slackReactionTooltipHideTimer = null;

function reactionPersonList(parts) {
  if (parts.length <= 1) return parts[0] || "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
}

// The shared directory first; then the server's label for a reactor that
// directory lacks (Slack Connect guests, people past the users.list cap).
function reactionUserName(userId, reaction) {
  if (userId === slackMessagesState.status?.viewer?.id) return "You";
  const user = slackDirectoryUser(userId);
  const name = user?.displayName || user?.realName || user?.name ||
    slackServerUserLabel(reaction?.userLabels?.[userId]) || userId;
  return name.length > MAX_SLACK_REACTION_TOOLTIP_NAME_CHARS
    ? `${name.slice(0, MAX_SLACK_REACTION_TOOLTIP_NAME_CHARS - 1)}…`
    : name;
}

function reactionDetailsText(reaction) {
  const count = Math.max(0, Math.floor(Number(reaction?.count) || 0));
  const userIds = [];
  const seen = new Set();
  for (const id of Array.isArray(reaction?.userIds) ? reaction.userIds : []) {
    if (!/^[UW][A-Z0-9]{1,63}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    if (userIds.length < count) userIds.push(id);
  }
  const names = userIds
    .slice(0, MAX_SLACK_REACTION_TOOLTIP_NAMES)
    .map((id) => reactionUserName(id, reaction));
  const unnamedCount = Math.max(0, count - names.length);
  if (unnamedCount > 0 && names.length) {
    names.push(`${unnamedCount} ${unnamedCount === 1 ? "other" : "others"}`);
  }
  const reactionName = `:${reaction?.name || "reaction"}:`;
  if (names.length) return `${reactionPersonList(names)} reacted with ${reactionName}`;
  if (count === 1) return `1 person reacted with ${reactionName}`;
  if (count > 1) return `${count} people reacted with ${reactionName}`;
  return `No one has reacted with ${reactionName} yet`;
}

export function hideSlackReactionTooltip(target = null) {
  if (target && target !== slackReactionTooltipTarget) return;
  window.clearTimeout(slackReactionTooltipHideTimer);
  slackReactionTooltipHideTimer = null;
  if (slackReactionTooltipFrame != null) {
    cancelAnimationFrame(slackReactionTooltipFrame);
    slackReactionTooltipFrame = null;
  }
  if (slackReactionTooltipTarget?.getAttribute("aria-describedby") === SLACK_REACTION_TOOLTIP_ID) {
    slackReactionTooltipTarget.removeAttribute("aria-describedby");
  }
  slackReactionTooltipTarget = null;
  if (slackReactionTooltipEl) slackReactionTooltipEl.hidden = true;
}

function scheduleSlackReactionTooltipHide(target) {
  window.clearTimeout(slackReactionTooltipHideTimer);
  slackReactionTooltipHideTimer = window.setTimeout(() => {
    slackReactionTooltipHideTimer = null;
    if (
      target !== slackReactionTooltipTarget ||
      document.activeElement === target ||
      slackReactionTooltipEl?.matches(":hover")
    ) {
      return;
    }
    hideSlackReactionTooltip(target);
  }, 140);
}

function queueSlackReactionTooltipPosition() {
  if (!slackReactionTooltipTarget || slackReactionTooltipEl?.hidden) return;
  if (slackReactionTooltipFrame != null) cancelAnimationFrame(slackReactionTooltipFrame);
  slackReactionTooltipFrame = requestAnimationFrame(positionSlackReactionTooltip);
}

function ensureSlackReactionTooltip() {
  if (slackReactionTooltipEl) return slackReactionTooltipEl;
  const tooltip = document.createElement("div");
  tooltip.id = SLACK_REACTION_TOOLTIP_ID;
  tooltip.className = "slack-message-reaction-tooltip";
  tooltip.setAttribute("role", "tooltip");
  tooltip.hidden = true;
  document.body.append(tooltip);
  slackReactionTooltipEl = tooltip;
  tooltip.addEventListener("pointerenter", () => {
    window.clearTimeout(slackReactionTooltipHideTimer);
    slackReactionTooltipHideTimer = null;
  });
  tooltip.addEventListener("pointerleave", () => {
    if (slackReactionTooltipTarget) {
      scheduleSlackReactionTooltipHide(slackReactionTooltipTarget);
    }
  });
  document.addEventListener("scroll", queueSlackReactionTooltipPosition, {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", queueSlackReactionTooltipPosition, { passive: true });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !slackReactionTooltipTarget) return;
      hideSlackReactionTooltip();
      // A visible tooltip owns this Escape: dismiss it and stop here so the same
      // key does not also fall through to the page router — which now closes the
      // Messages page on Escape. (Previously only the focused-chip path consumed
      // it; the hover path fell through, which was harmless until Esc = close.)
      event.preventDefault();
      event.stopPropagation();
    },
    { capture: true },
  );
  const zoomObserver = new MutationObserver(queueSlackReactionTooltipPosition);
  zoomObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style"],
  });
  return tooltip;
}

function positionSlackReactionTooltip() {
  slackReactionTooltipFrame = null;
  const target = slackReactionTooltipTarget;
  const tooltip = slackReactionTooltipEl;
  if (!target?.isConnected || !tooltip || tooltip.hidden) {
    hideSlackReactionTooltip();
    return;
  }
  const targetRect = target.getBoundingClientRect();
  let visibleLeft = Math.max(0, targetRect.left);
  let visibleTop = Math.max(0, targetRect.top);
  let visibleRight = Math.min(window.innerWidth, targetRect.right);
  let visibleBottom = Math.min(window.innerHeight, targetRect.bottom);
  for (let ancestor = target.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    const clipsX = style.overflowX !== "visible";
    const clipsY = style.overflowY !== "visible";
    if (!clipsX && !clipsY) continue;
    const rect = ancestor.getBoundingClientRect();
    if (clipsX) {
      visibleLeft = Math.max(visibleLeft, rect.left);
      visibleRight = Math.min(visibleRight, rect.right);
    }
    if (clipsY) {
      visibleTop = Math.max(visibleTop, rect.top);
      visibleBottom = Math.min(visibleBottom, rect.bottom);
    }
  }
  if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
    hideSlackReactionTooltip(target);
    return;
  }
  const tooltipRect = tooltip.getBoundingClientRect();
  const zoom = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  const margin = 8 * zoom;
  const gap = 7 * zoom;
  let left = targetRect.left + (targetRect.width - tooltipRect.width) / 2;
  left = Math.max(margin, Math.min(left, window.innerWidth - tooltipRect.width - margin));
  let top = targetRect.top - tooltipRect.height - gap;
  let below = false;
  if (top < margin) {
    below = true;
    top = targetRect.bottom + gap;
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - tooltipRect.height - margin));
  tooltip.classList.toggle("is-below", below);
  // The whole app supports CSS zoom. DOMRects are post-zoom viewport pixels,
  // while fixed-position offsets inside the zoomed root are pre-zoom values.
  tooltip.style.left = `${left / zoom}px`;
  tooltip.style.top = `${top / zoom}px`;
}

export function showSlackReactionTooltip(target, text) {
  if (!target?.isConnected || !text) return;
  hideSlackReactionTooltip();
  const tooltip = ensureSlackReactionTooltip();
  slackReactionTooltipTarget = target;
  tooltip.textContent = text;
  tooltip.hidden = false;
  target.setAttribute("aria-describedby", SLACK_REACTION_TOOLTIP_ID);
  slackReactionTooltipFrame = requestAnimationFrame(positionSlackReactionTooltip);
}

export function attachSlackReactionTooltip(chip, reaction) {
  const details = reactionDetailsText(reaction);
  chip.removeAttribute("title");
  for (const image of chip.querySelectorAll("img[title]")) image.removeAttribute("title");
  chip.dataset.reactionName = reaction.name;
  chip.dataset.reactionDetails = details;
  chip.addEventListener("pointerenter", () => showSlackReactionTooltip(chip, details));
  chip.addEventListener("pointerleave", () => scheduleSlackReactionTooltipHide(chip));
  chip.addEventListener("focus", () => showSlackReactionTooltip(chip, details));
  chip.addEventListener("blur", () => {
    if (!chip.matches(":hover")) hideSlackReactionTooltip(chip);
  });
}
