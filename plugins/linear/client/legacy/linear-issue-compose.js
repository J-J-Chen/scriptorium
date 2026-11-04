// linear-issue-compose.js — shared comment/reply posting for Plan and Inbox.
// Drafts live here so innerHTML rebuilds do not lose what you were typing.

import { setStatus } from "/js/core/persistence.js";
import { appendLinearIssueComment } from "../../../../shared/linear-plan-model.js";

const drafts = new Map();
const replyTo = new Map();
const posting = new Set();
const errors = new Map();

// A hidden tab's auto-reload after a restart (update-banner.js) asks first: a
// draft whose form a re-render or a closed ticket removed lives only here.
function linearComposeHoldsDraft() {
  for (const text of drafts.values()) {
    if (String(text || "").trim()) return true;
  }
  return false;
}

window.addEventListener("app:auto-reload", (event) => {
  if (!linearComposeHoldsDraft()) return;
  if (typeof event.detail?.holdDraft === "function") event.detail.holdDraft("linear-compose");
  else event.preventDefault();
});

function issueKey(identifier) {
  return String(identifier || "").trim().toUpperCase();
}

function draftKey(identifier, parentId = "") {
  return `${issueKey(identifier)}::${parentId || "root"}`;
}

export function linearIssueReplyTo(identifier) {
  return replyTo.get(issueKey(identifier)) || "";
}

function setLinearIssueReplyTo(identifier, commentId = "") {
  const key = issueKey(identifier);
  if (!key) return "";
  if (commentId && replyTo.get(key) === commentId) {
    replyTo.delete(key);
    return "";
  }
  if (commentId) replyTo.set(key, commentId);
  else replyTo.delete(key);
  return replyTo.get(key) || "";
}

export function focusLinearIssueComposer(root, { parentId = "" } = {}) {
  const scope = root?.isConnected ? root : document;
  const key = parentId || "root";
  const field =
    scope.querySelector(`[data-issue-compose="${CSS.escape(key)}"]`) ||
    scope.querySelector("[data-issue-compose=root]");
  if (!field) return false;
  field.focus();
  const end = field.value.length;
  field.setSelectionRange(end, end);
  field.scrollIntoView({ block: "nearest" });
  return true;
}

// A render rebuilds the ticket with innerHTML, replacing the comment field you
// are typing in. The draft survives (drafts above), but focus would fall to
// <body> and the rest of the typing would run as Inbox/Plan keys. Take a memo
// before the rebuild; restore it once the new fields are bound.
export function captureLinearComposerFocus(root) {
  const field = document.activeElement;
  if (!root || !field?.matches?.("[data-issue-compose]") || !root.contains(field)) return null;
  const id = field.closest(".plan-issue-compose")?.dataset.issueId || "";
  if (!id) return null;
  return {
    id,
    key: field.dataset.issueCompose || "root",
    start: field.selectionStart,
    end: field.selectionEnd,
    direction: field.selectionDirection || "none",
    scrollTop: field.scrollTop,
  };
}

export function restoreLinearComposerFocus(root, memo) {
  if (!root || !memo) return false;
  const field = root.querySelector(
    `.plan-issue-compose[data-issue-id="${CSS.escape(memo.id)}"] [data-issue-compose="${CSS.escape(memo.key)}"]`,
  );
  if (!field || field.disabled || document.activeElement === field) return false;
  field.focus({ preventScroll: true });
  const length = field.value.length;
  field.setSelectionRange(
    Math.min(memo.start ?? length, length),
    Math.min(memo.end ?? length, length),
    memo.direction,
  );
  field.scrollTop = memo.scrollTop || 0;
  return true;
}

async function postComment(identifier, body, parentId) {
  const res = await fetch(`/api/linear/plan/issue/${encodeURIComponent(identifier)}/comment`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      body,
      parentId: parentId || undefined,
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.comment) {
    throw new Error(json.error || `Comment failed (${res.status})`);
  }
  return json.comment;
}

function resizeComposer(field) {
  if (!field) return;
  field.style.height = "auto";
  field.style.height = `${Math.max(44, Math.min(field.scrollHeight, 220))}px`;
}

function showError(form, message) {
  const el = form?.querySelector("[data-issue-compose-error]");
  if (!el) return;
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    return;
  }
  el.hidden = false;
  el.textContent = message;
}

export function bindLinearIssueCompose(root, {
  identifier,
  getIssue,
  setIssue,
  render,
  onPosted,
} = {}) {
  const id = issueKey(identifier);
  if (!root || !id) return;
  for (const form of root.querySelectorAll(`.plan-issue-compose[data-issue-id="${CSS.escape(id)}"]`)) {
    const parentId = form.dataset.parentId || "";
    const field = form.querySelector("[data-issue-compose]");
    const submit = form.querySelector("button[type=submit]");
    if (!field) continue;
    field.value = drafts.get(draftKey(id, parentId)) || "";
    resizeComposer(field);
    showError(form, errors.get(id) || "");
    if (posting.has(id)) {
      field.disabled = true;
      if (submit) {
        submit.disabled = true;
        submit.textContent = "Posting…";
      }
    }
    field.addEventListener("input", () => {
      drafts.set(draftKey(id, parentId), field.value);
      resizeComposer(field);
      if (errors.has(id)) {
        errors.delete(id);
        showError(form, "");
      }
    });
    field.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (parentId) {
          replyTo.delete(id);
          render?.();
          return;
        }
        field.blur();
        root?.closest?.("#linearInboxView, #linearPlanView")?.focus?.({ preventScroll: true });
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (!field.value.trim() || posting.has(id)) return;
        form.requestSubmit();
      }
    });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!field.value.trim() || posting.has(id)) return;
      try {
        const comment = await submitLinearIssueComment({
          identifier: id,
          body: field.value,
          parentId,
          getIssue,
          setIssue,
          render,
          onPosted,
        });
        if (comment && !parentId) focusLinearIssueComposer(root);
      } catch {
        focusLinearIssueComposer(root, { parentId });
      }
    });
  }
  for (const button of root.querySelectorAll("[data-issue-verb=reply]")) {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setLinearIssueReplyTo(id, button.dataset.commentId || "");
      render?.();
      queueMicrotask(() => focusLinearIssueComposer(root, { parentId: linearIssueReplyTo(id) }));
    });
  }
}

async function submitLinearIssueComment({
  identifier,
  body,
  parentId = "",
  getIssue,
  setIssue,
  render,
  onPosted,
} = {}) {
  const id = issueKey(identifier);
  const text = String(body || "").trim();
  if (!id || !text || posting.has(id)) return null;
  posting.add(id);
  errors.delete(id);
  render?.();
  try {
    const comment = await postComment(id, text, parentId);
    drafts.delete(draftKey(id, parentId));
    if (parentId) replyTo.delete(id);
    const current = getIssue?.(id);
    if (current && setIssue) setIssue(id, appendLinearIssueComment(current, comment));
    setStatus(parentId ? "Replied in Linear" : "Commented in Linear");
    if (typeof onPosted === "function") await onPosted(id, comment);
    return comment;
  } catch (error) {
    errors.set(id, error.message || "Couldn't post to Linear.");
    setStatus(errors.get(id));
    throw error;
  } finally {
    posting.delete(id);
    render?.();
  }
}
