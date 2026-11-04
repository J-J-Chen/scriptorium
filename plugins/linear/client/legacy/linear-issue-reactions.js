// linear-issue-reactions.js — emoji reactions on a Linear ticket and its
// comments, shared by Plan and Inbox (the sibling of linear-issue-compose.js).
// A chip toggles YOUR reaction; the add button opens the Slack emoji picker as
// its own portal (no "Use :x:" fallback: Linear's emoji list is complete, and
// the workspace emoji come from /api/linear/emojis). A write is optimistic, one
// at a time per target, rolled back on failure, fences the shared ticket
// loader while it is pending, and every settle reloads the ticket so the
// shared cache ends on what Linear says.

import { setStatus } from "/js/core/persistence.js";
import { beginLinearIssueWrite } from "./linear-client.js";
import { createSlackEmojiPicker } from "/js/slack-emoji-picker.js";
import {
  applyLinearReactionChange,
  linearTargetReactions,
  setLinearTargetReactions,
} from "../../../../shared/linear-plan-model.js";

const EMOJI_DIRECTORY_TTL_MS = 10 * 60_000;
const EMOJI_DIRECTORY_RETRY_MS = 60_000;
const EMOJI_IMAGE_PREFIX = "/api/linear/emoji/";
const PICKER_ID = "linear-reaction-picker";
const CONTROL_SELECTOR = "[data-issue-verb=reaction][data-reaction-issue], [data-issue-verb=react][data-reaction-issue]";

const picker = createSlackEmojiPicker({ id: PICKER_ID, allowExactName: false });
const pending = new Set();
let pickerKey = "";
// Whether the open picker is being driven from the keyboard (a key inside it
// since its last pointer press). Only then does a choice hand focus back to
// the add button; a mouse choice leaves focus alone.
let pickerKeyboard = false;
let pickerKeysWired = false;
let emojiDirectory = null;
let emojiDirectoryCheckedAt = 0;
let emojiDirectoryFresh = false;
let emojiDirectoryInflight = null;
// The reaction control that last held KEYBOARD focus (:focus-visible). Plan and
// Inbox rebuild their ticket HTML on every render (a reload, a poll), which
// drops a focused chip's focus to <body>; the next bind puts it back. Focus
// landing anywhere else, a pointer press outside the picker, or the view
// moving to another ticket clears the memory, and a restore never takes
// focus from a live element. A mouse-focused control is never remembered.
let focusMemo = null;
// The reaction control that currently holds focus it received from the
// keyboard. Judged at focusin: by keydown time Chrome already counts any
// focused element as :focus-visible, so the key itself cannot tell.
let keyboardControl = null;

function issueKey(identifier) {
  return String(identifier || "").trim().toUpperCase();
}

function targetKey(identifier, commentId = "") {
  return `${issueKey(identifier)}::${commentId || "issue"}`;
}

function targetSelector(identifier, commentId = "") {
  return `[data-reaction-issue="${CSS.escape(issueKey(identifier))}" i][data-reaction-comment="${CSS.escape(commentId)}"]`;
}

// The view element outlives every render (Plan windows and the Inbox detail are
// rebuilt with innerHTML), so it is where a re-render's replacements are found.
function viewRootOf(element) {
  return element?.closest?.("#linearInboxView, #linearPlanView") || document.body;
}

// The picker is a portal under <body>: Plan and Inbox route their keys past it.
export function linearReactionPickerContains(element) {
  return picker.contains(element);
}

// Enter or Space on a reaction control that holds KEYBOARD focus is a button
// press, so Plan and Inbox let it through (Plan's Enter would close the ticket,
// the Inbox's would swallow it). A control focused by a mouse click leaves
// Enter to the view, so clicking a chip and then pressing Enter still closes a
// Plan ticket instead of undoing the click.
export function isLinearReactionKeyPress(event) {
  if (event.key !== "Enter" && event.key !== " ") return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const control = event.target?.closest?.(CONTROL_SELECTOR);
  return Boolean(control && control === event.target && control === keyboardControl);
}

// Hidden views keep their DOM; re-anchoring lets the picker see its anchor is
// no longer visible and close itself.
window.addEventListener("service-view:changed", () => {
  if (picker.isOpen()) picker.reanchor();
});

document.addEventListener(
  "pointerdown",
  (event) => {
    if (picker.contains(event.target)) {
      pickerKeyboard = false;
      return;
    }
    // A pointer press anywhere else is mouse modality: whatever it focuses
    // (a chip included) is not keyboard focus, and nothing is remembered.
    focusMemo = null;
    keyboardControl = null;
  },
  { capture: true },
);

// Focus landing on anything but a reaction control or the picker ends the
// memory. A render dropping focus to <body> fires no focusin, so it survives.
document.addEventListener(
  "focusin",
  (event) => {
    if (event.target?.closest?.(CONTROL_SELECTOR) || picker.contains(event.target)) return;
    focusMemo = null;
    keyboardControl = null;
  },
  { capture: true },
);

function wirePickerKeys() {
  if (pickerKeysWired) return;
  const element = document.getElementById(PICKER_ID);
  if (!element) return;
  pickerKeysWired = true;
  element.addEventListener("keydown", () => {
    pickerKeyboard = true;
  }, { capture: true });
}

function trackFocus(ctx, control) {
  control.addEventListener("focusin", () => {
    keyboardControl = control.matches(":focus-visible") ? control : null;
    if (!keyboardControl) {
      focusMemo = null;
      return;
    }
    focusMemo = {
      viewRoot: ctx.viewRoot,
      id: ctx.id,
      commentId: control.dataset.reactionComment || "",
      emoji: control.dataset.emoji || "",
    };
  });
}

function restoreFocus(ctx, root) {
  const memo = focusMemo;
  if (!memo || memo.viewRoot !== ctx.viewRoot) return;
  if (memo.id !== ctx.id) {
    // Plan binds each stacked window in turn; only a ticket no longer shown
    // anywhere in the view ends the memory.
    if (!ctx.viewRoot.querySelector(`[data-reaction-issue="${CSS.escape(memo.id)}" i]`)) focusMemo = null;
    return;
  }
  if (picker.isOpen()) return;
  const active = document.activeElement;
  if (active && active !== document.body && active.isConnected && !picker.contains(active)) return;
  const scope = targetSelector(ctx.id, memo.commentId);
  const next =
    (memo.emoji && root.querySelector(`${scope}[data-emoji="${CSS.escape(memo.emoji)}"]`)) ||
    root.querySelector(`${scope}[data-issue-verb=react]`);
  if (next && next.getClientRects().length) next.focus({ preventScroll: true });
}

function loadEmojiDirectory() {
  const age = Date.now() - emojiDirectoryCheckedAt;
  if (emojiDirectoryInflight) return emojiDirectoryInflight;
  if (emojiDirectoryCheckedAt && age < (emojiDirectoryFresh ? EMOJI_DIRECTORY_TTL_MS : EMOJI_DIRECTORY_RETRY_MS)) {
    return Promise.resolve(emojiDirectory);
  }
  emojiDirectoryInflight = (async () => {
    let fresh = false;
    try {
      const res = await fetch("/api/linear/emojis");
      const json = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(json.emojis)) {
        emojiDirectory = {
          customEmojis: json.emojis
            .filter(
              (row) =>
                typeof row?.name === "string" &&
                typeof row?.url === "string" &&
                row.url.startsWith(EMOJI_IMAGE_PREFIX),
            )
            .map((row) => ({ name: row.name, url: row.url })),
        };
        // The server says when Linear's list could not be read: ask again soon.
        fresh = json.fresh !== false;
      }
    } catch {
      /* fail open: the picker still has every standard emoji */
    } finally {
      emojiDirectoryCheckedAt = Date.now();
      emojiDirectoryFresh = fresh;
      emojiDirectoryInflight = null;
    }
    return emojiDirectory;
  })();
  return emojiDirectoryInflight;
}

function markPending(button) {
  button.classList.add("is-pending");
  button.setAttribute("aria-disabled", "true");
}

// A render replaces every chip; the bind that follows restores focus (above).
// A remembered chip the user acted on keeps the memory pointed at its emoji, so
// a chip that vanished hands focus to its target's add button instead. A
// keyboard choice in the picker returns focus to the add button that opened it
// (the dialog pattern), never onto the new chip, where a following Enter would
// undo the reaction just added.
function renderReaction(ctx, { commentId, emoji, claim = false }) {
  const memo = focusMemo;
  if (claim) {
    focusMemo = { viewRoot: ctx.viewRoot, id: ctx.id, commentId, emoji: "" };
  } else if (memo && memo.id === ctx.id && memo.viewRoot === ctx.viewRoot && memo.commentId === commentId) {
    focusMemo = { ...memo, emoji };
  }
  ctx.render?.();
}

async function postReaction(identifier, { commentId, emoji, action }) {
  const res = await fetch(`/api/linear/plan/issue/${encodeURIComponent(identifier)}/reaction`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commentId: commentId || undefined, emoji, action }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok || !Array.isArray(json.reactions)) {
    throw new Error(json.error || `Reaction failed (${res.status})`);
  }
  return json.reactions;
}

async function changeReaction(
  ctx,
  { commentId = "", emoji, action, glyph = "", imageUrl = "" },
  { fromPicker = false, claim = false } = {},
) {
  const { id } = ctx;
  const key = targetKey(id, commentId);
  if (!emoji || pending.has(key)) return;
  const before = ctx.getIssue?.(id) || null;
  const prior = linearTargetReactions(before, commentId);
  pending.add(key);
  const endWrite = beginLinearIssueWrite(id);
  if (before && ctx.setIssue) {
    ctx.setIssue(id, applyLinearReactionChange(before, { commentId, emoji, action, glyph, imageUrl }));
  }
  // A picker choice keeps any focus memory on the add button, not the chip.
  const memoEmoji = fromPicker ? "" : emoji;
  renderReaction(ctx, { commentId, emoji: memoEmoji, claim });
  try {
    const reactions = await postReaction(id, { commentId, emoji, action });
    const current = ctx.getIssue?.(id);
    if (current && ctx.setIssue) ctx.setIssue(id, setLinearTargetReactions(current, commentId, reactions));
    setStatus(action === "add" ? `Reacted :${emoji}: in Linear` : `Removed :${emoji}: in Linear`);
  } catch (error) {
    const current = ctx.getIssue?.(id);
    if (current && ctx.setIssue) ctx.setIssue(id, setLinearTargetReactions(current, commentId, prior));
    setStatus(error.message || "Couldn't update the reaction in Linear.");
  } finally {
    endWrite();
    pending.delete(key);
    renderReaction(ctx, { commentId, emoji: memoEmoji });
    // A write that timed out may still have landed: reload either way.
    try {
      await ctx.onReacted?.(id);
    } catch {
      /* the reload reports its own error on the ticket */
    }
  }
}

function openPicker(ctx, commentId, button) {
  const key = targetKey(ctx.id, commentId);
  if (picker.isOpen() && pickerKey === key) {
    picker.close({ restoreFocus: true });
    return;
  }
  if (pending.has(key)) return;
  void loadEmojiDirectory();
  pickerKey = key;
  pickerKeyboard = false;
  const scope = `${targetSelector(ctx.id, commentId)}[data-issue-verb=react]`;
  void picker.open({
    target: button,
    directory: emojiDirectory,
    ariaLabel: commentId ? "React to this comment" : "React to this issue",
    selectedNames: linearTargetReactions(ctx.getIssue?.(ctx.id), commentId)
      .filter((reaction) => reaction.mine)
      .map((reaction) => reaction.emoji),
    reanchor: () => (ctx.viewRoot.isConnected ? ctx.viewRoot.querySelector(scope) : null),
    onSelect(name, entry) {
      pickerKey = "";
      void changeReaction(
        ctx,
        {
          commentId,
          emoji: name,
          action: "add",
          glyph: typeof entry?.glyph === "string" ? entry.glyph : "",
          imageUrl: typeof entry?.imageUrl === "string" ? entry.imageUrl : "",
        },
        { fromPicker: true, claim: pickerKeyboard },
      );
    },
  });
  wirePickerKeys();
}

export function bindLinearIssueReactions(root, {
  identifier,
  getIssue,
  setIssue,
  render,
  onReacted,
} = {}) {
  const id = issueKey(identifier);
  if (!root || !id) return;
  void loadEmojiDirectory();
  const ctx = { id, getIssue, setIssue, render, onReacted, viewRoot: viewRootOf(root) };
  const scope = `[data-reaction-issue="${CSS.escape(id)}" i]`;
  for (const button of root.querySelectorAll(`[data-issue-verb=reaction]${scope}`)) {
    const commentId = button.dataset.reactionComment || "";
    const key = targetKey(id, commentId);
    if (pending.has(key)) markPending(button);
    trackFocus(ctx, button);
    // No stopPropagation: the view's own [data-issue-verb] click branch still
    // focuses this ticket's window (Plan) or the detail group (Inbox).
    button.addEventListener("click", (event) => {
      event.preventDefault();
      if (pending.has(key)) return;
      const emoji = button.dataset.emoji || "";
      const mine = button.getAttribute("aria-pressed") === "true";
      void changeReaction(ctx, { commentId, emoji, action: mine ? "remove" : "add" });
    });
  }
  for (const button of root.querySelectorAll(`[data-issue-verb=react]${scope}`)) {
    const commentId = button.dataset.reactionComment || "";
    if (pending.has(targetKey(id, commentId))) markPending(button);
    trackFocus(ctx, button);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      openPicker(ctx, commentId, button);
    });
  }
  if (picker.isOpen()) picker.reanchor();
  else restoreFocus(ctx, root);
}
