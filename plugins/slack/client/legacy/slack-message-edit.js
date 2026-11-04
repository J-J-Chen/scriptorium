// @ts-check
// An inline, memory-only edit draft belongs to its message window. Keep its
// form node across timeline paints so refreshes preserve selection and undo.
import { button } from "./slack-messages-dom.js";
import { slackMessagesState } from "./slack-messages-state.js";
import { focusWindow, renderWindow } from "./slack-messages-window.js";
import { submitMessageEdit } from "./slack-messages-timeline.js";
import { autosizeSlackMessageInput } from "./slack-composer.js";

export function canEditSlackMessage(message) {
  const viewerId = slackMessagesState.status?.viewer?.id;
  return Boolean(
    // Slack also attaches bot_id to app-posted messages owned by a human user.
    // Ownership is the user ID; that display flag is not an edit permission.
    viewerId && message.author?.id === viewerId &&
    !message.textTruncated && typeof message.text === "string" && message.text &&
    [undefined, null, "", "me_message", "thread_broadcast", "file_share", "bot_message"].includes(message.subtype),
  );
}

function cancelMessageEdit(view) {
  const edit = view.messageEdit;
  if (!edit || edit.pending) return;
  view.messageEdit = null;
  renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
  const row = [...view.timelineEl.querySelectorAll(".slack-message-row")]
    .find((candidate) => candidate.dataset.messageTs === edit.message.ts);
  (row?.querySelector(".slack-message-edit") || view.element).focus({ preventScroll: true });
}

function paintMessageEdit(view, edit) {
  const busy = edit.pending || slackMessagesState.pendingConversationWrites.has(view.ref.conversationId);
  edit.input.readOnly = busy;
  edit.save.disabled = busy || !edit.text.trim() || edit.text === edit.message.text;
  edit.save.textContent = edit.pending ? "Saving…" : "Save";
  edit.cancel.disabled = edit.pending;
  edit.errorEl.textContent = edit.error || "";
  edit.errorEl.hidden = !edit.error;
  edit.form.setAttribute("aria-busy", String(edit.pending));
}

function createMessageEdit(view, message) {
  const form = document.createElement("form");
  form.className = "slack-message-edit-form";
  form.setAttribute("aria-label", "Edit message");
  const input = document.createElement("textarea");
  input.value = message.text;
  input.maxLength = 40000;
  input.rows = 1;
  input.setAttribute("aria-label", "Edit message text");
  const controls = document.createElement("div");
  controls.className = "slack-message-edit-controls";
  const hint = document.createElement("span");
  hint.textContent = "Enter to save · Shift+Enter for a new line · Esc to cancel";
  const cancel = button("Cancel", "slack-message-edit-cancel", "Cancel editing");
  const save = button("Save", "slack-message-edit-save", "Save message");
  save.type = "submit";
  const errorEl = document.createElement("div");
  errorEl.className = "slack-message-edit-error";
  errorEl.setAttribute("role", "alert");
  controls.append(hint, cancel, save);
  form.append(input, errorEl, controls);
  const edit = { message, text: message.text, pending: false, error: null, form, input, save, cancel, errorEl };
  input.addEventListener("input", () => {
    edit.text = input.value;
    edit.error = null;
    paintMessageEdit(view, edit);
    autosizeSlackMessageInput(input);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitMessageEdit(view);
  });
  cancel.addEventListener("click", () => cancelMessageEdit(view));
  form.addEventListener("keydown", (event) => {
    // The window's normal-mode and composer shortcuts must not consume text,
    // Tab, or send a separate composer draft while the inline editor has focus.
    event.stopPropagation();
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelMessageEdit(view);
    } else if (
      event.key === "Enter" && !event.altKey &&
      (event.metaKey || event.ctrlKey || (!event.shiftKey && event.target === input))
    ) {
      event.preventDefault();
      submitMessageEdit(view);
    }
  });
  return edit;
}

export function beginMessageEdit(view, message) {
  if (!canEditSlackMessage(message) || slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)) return;
  // A second Edit click must not discard an existing unsaved message draft.
  if (!view.messageEdit) view.messageEdit = createMessageEdit(view, message);
  focusWindow(view.id);
  renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
  view.messageEdit.input.focus();
}

export function renderMessageEdit(view, message) {
  const edit = view.messageEdit;
  if (!edit || edit.message.ts !== message.ts) return null;
  paintMessageEdit(view, edit);
  return edit.form;
}
