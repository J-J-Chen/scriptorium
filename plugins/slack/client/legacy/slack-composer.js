// slack-composer.js — the composer + reaction/emoji picker + mention completion:
// the reaction picker, the composer emoji picker, mention-completion
// (render/move/select/keydown), the composer text-edit history, bullet-list
// handling, autosize, and renderComposer. MAX_SLACK_COMPOSER_EDIT_HISTORY lives
// here.

import { announce, slackReactionPicker } from "./slack-messages-runtime.js";
import { button } from "./slack-messages-dom.js";
import { cloneSlackMentionBindings, editSlackBulletList, filterSlackMentionCandidates, initials, insertSlackMention, reconcileSlackMentionBindings, slackMentionQueryAt } from "/js/slack-message-text.js";
import { hideSlackReactionTooltip } from "./slack-reaction-tooltip.js";
import { rememberViewDraft, slackMessagesState } from "./slack-messages-state.js";
import { messagesCtl } from "./slack-messages-controller.js";

const MAX_SLACK_COMPOSER_EDIT_HISTORY = 100;

export function showReactionPicker(view, message, target) {
  hideSlackReactionTooltip();
  messagesCtl.focusWindow(view.id);
  slackReactionPicker.open({
    target,
    directory: slackMessagesState.directory,
    selectedNames: (Array.isArray(message.reactions) ? message.reactions : [])
      .filter((reaction) => reaction.mine)
      .map((reaction) => reaction.name),
    reanchor() {
      const currentView = slackMessagesState.viewsById[view.id];
      const row = [...(currentView?.timelineEl?.querySelectorAll(".slack-message-row") || [])]
        .find((candidate) => candidate.dataset.messageTs === message.ts);
      const replacement = row?.querySelector(".slack-message-reaction-add") || null;
      if (replacement || !currentView) return replacement;
      return (
        currentView.loading ||
        currentView.loadingOlder ||
        currentView.openingRefreshPending ||
        currentView.refreshingLoadedDepth > 0 ||
        currentView.pendingResume ||
        currentView.pendingTargetTs
      ) ? undefined : null;
    },
    onSelect(name) {
      const currentView = slackMessagesState.viewsById[view.id];
      const currentMessage = currentView?.messages.find(
        (candidate) => candidate.ts === message.ts,
      );
      if (!currentView) return;
      messagesCtl.focusWindow(currentView.id);
      messagesCtl.changeReaction(currentView, currentMessage || message, name, "add");
    },
  });
}

function composerEmojiText(name, entry) {
  return typeof entry?.glyph === "string" && entry.glyph
    ? entry.glyph
    : `:${name}:`;
}

export function showComposerEmojiPicker(view, target) {
  if (
    view.posting ||
    slackMessagesState.pendingConversationWrites.has(view.ref.conversationId)
  ) {
    return;
  }
  const selection = slackComposerSnapshot(view);
  messagesCtl.focusWindow(view.id, { insert: true });
  closeMentionCompletion(view);
  slackReactionPicker.open({
    target,
    directory: slackMessagesState.directory,
    ariaLabel: "Choose an emoji for this message",
    returnFocus: view.composerEl,
    reanchor() {
      return slackMessagesState.viewsById[view.id]?.emojiButtonEl || null;
    },
    onSelect(name, entry) {
      const currentView = slackMessagesState.viewsById[view.id];
      if (!currentView?.composerEl?.isConnected) return;
      messagesCtl.focusWindow(currentView.id, { insert: true });
      const start = Math.max(0, Math.min(currentView.draft.length, selection.selectionStart));
      const end = Math.max(start, Math.min(currentView.draft.length, selection.selectionEnd));
      const replacement = composerEmojiText(name, entry);
      const cursor = start + replacement.length;
      const applied = applySlackComposerTextEdit(currentView, {
        text: `${currentView.draft.slice(0, start)}${replacement}${currentView.draft.slice(end)}`,
        selectionStart: cursor,
        selectionEnd: cursor,
        selectionDirection: "none",
        edits: [{
          start,
          end,
          replacement,
          inputType: start === end ? "insertText" : "insertReplacementText",
        }],
        refreshMentionCompletion: false,
      });
      if (!applied) announce("The emoji could not be inserted into this message.");
    },
  });
}

export function closeMentionCompletion(view) {
  view.mentionCompletion = null;
  if (view.mentionPopupEl) {
    view.mentionPopupEl.hidden = true;
    view.mentionPopupEl.replaceChildren();
  }
  view.composerEl?.setAttribute("aria-expanded", "false");
  view.composerEl?.removeAttribute("aria-activedescendant");
}

function renderMentionCompletion(view) {
  const completion = view.mentionCompletion;
  const popup = view.mentionPopupEl;
  if (!completion?.candidates?.length || !popup) {
    closeMentionCompletion(view);
    return;
  }
  const fragment = document.createDocumentFragment();
  completion.candidates.forEach((candidate, index) => {
    const option = button("", "slack-mention-option", `Insert ${candidate.label}`);
    const optionId = `${popup.id}-option-${index}`;
    option.id = optionId;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", String(index === completion.index));
    option.classList.toggle("is-selected", index === completion.index);

    const glyph = document.createElement("span");
    glyph.className = `slack-mention-option-glyph is-${candidate.kind}`;
    if (candidate.avatarUrl) {
      const image = document.createElement("img");
      image.src = candidate.avatarUrl;
      image.alt = "";
      image.loading = "lazy";
      glyph.append(image);
    } else {
      glyph.textContent = candidate.kind === "group" ? "@@" :
        candidate.kind === "builtin" ? "!" : initials(candidate.label.slice(1));
    }
    const copy = document.createElement("span");
    copy.className = "slack-mention-option-copy";
    const label = document.createElement("span");
    label.className = "slack-mention-option-label";
    label.textContent = candidate.label;
    const detail = document.createElement("span");
    detail.className = "slack-mention-option-detail";
    detail.textContent = candidate.title || candidate.kind;
    copy.append(label, detail);
    option.append(glyph, copy);
    option.addEventListener("pointerdown", (event) => {
      // Keep the textarea selection/caret intact until the candidate is
      // inserted, then return focus there for uninterrupted typing.
      event.preventDefault();
      selectMentionCompletion(view, index);
    });
    fragment.append(option);
  });
  popup.replaceChildren(fragment);
  popup.hidden = false;
  view.composerEl.setAttribute("aria-expanded", "true");
  view.composerEl.setAttribute(
    "aria-activedescendant",
    `${popup.id}-option-${completion.index}`,
  );
  popup.querySelector(".slack-mention-option.is-selected")?.scrollIntoView({ block: "nearest" });
}

export function refreshMentionCompletion(view) {
  if (
    slackMessagesState.mode !== "insert" ||
    slackMessagesState.windows.activeId !== view.id ||
    document.activeElement !== view.composerEl ||
    view.composerEl.selectionStart !== view.composerEl.selectionEnd
  ) {
    closeMentionCompletion(view);
    return;
  }
  const range = slackMentionQueryAt(view.draft, view.composerEl.selectionStart);
  if (!range) {
    closeMentionCompletion(view);
    return;
  }
  const intactBinding = view.mentionBindings.some((binding) =>
    binding.start === range.start &&
    binding.end === range.end &&
    binding.label === view.draft.slice(range.start, range.end)
  );
  if (intactBinding) {
    closeMentionCompletion(view);
    return;
  }
  const candidates = filterSlackMentionCandidates(
    slackMessagesState.directory,
    range.query,
    8,
  );
  if (!candidates.length) {
    closeMentionCompletion(view);
    return;
  }
  const preserveSelection = view.mentionCompletion?.range?.query === range.query;
  const previousKey = preserveSelection
    ? view.mentionCompletion?.candidates?.[view.mentionCompletion.index]?.key
    : null;
  const previousIndex = candidates.findIndex((candidate) => candidate.key === previousKey);
  view.mentionCompletion = {
    range,
    candidates,
    index: previousIndex >= 0 ? previousIndex : 0,
  };
  renderMentionCompletion(view);
}

function moveMentionCompletion(view, delta) {
  const completion = view.mentionCompletion;
  if (!completion?.candidates?.length) return false;
  completion.index =
    (completion.index + delta + completion.candidates.length) % completion.candidates.length;
  renderMentionCompletion(view);
  return true;
}

function selectMentionCompletion(view, index = view.mentionCompletion?.index) {
  const completion = view.mentionCompletion;
  const candidate = completion?.candidates?.[index];
  if (!candidate) return false;
  const oldDraft = view.draft;
  const inserted = insertSlackMention(oldDraft, completion.range, candidate);
  if (!inserted) return false;
  const bindings = reconcileSlackMentionBindings(
    oldDraft,
    inserted.text,
    view.mentionBindings,
    {
      start: completion.range.start,
      end: completion.range.end,
      inputType: "insertReplacementText",
    },
  );
  bindings.push(inserted.binding);
  bindings.sort((left, right) => left.start - right.start);
  view.composerEl.focus({ preventScroll: true });
  return applySlackComposerTextEdit(view, {
    text: inserted.text,
    selectionStart: inserted.cursor,
    selectionEnd: inserted.cursor,
    selectionDirection: "none",
    bindings,
    edits: [{
      start: completion.range.start,
      end: completion.range.end,
      replacement: inserted.text.slice(completion.range.start, inserted.cursor),
      inputType: "insertReplacementText",
    }],
    refreshMentionCompletion: false,
  });
}

export function handleMentionCompletionKeydown(view, event) {
  if (!view.mentionCompletion) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    event.stopPropagation();
    moveMentionCompletion(view, event.key === "ArrowDown" ? 1 : -1);
    return true;
  }
  if ((event.key === "Enter" || event.key === "Tab") && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    event.stopPropagation();
    selectMentionCompletion(view);
    return true;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeMentionCompletion(view);
    return true;
  }
  return false;
}

function reconcileSlackComposerTextEdits(draft, bindings, result) {
  let nextDraft = draft;
  let nextBindings = bindings;
  for (const edit of result.edits) {
    const editedDraft = `${nextDraft.slice(0, edit.start)}${edit.replacement}${
      nextDraft.slice(edit.end)
    }`;
    nextBindings = reconcileSlackMentionBindings(nextDraft, editedDraft, nextBindings, {
      start: edit.start,
      end: edit.end,
      inputType: edit.inputType,
    });
    nextDraft = editedDraft;
  }
  return nextDraft === result.text
    ? { draft: nextDraft, bindings: nextBindings }
    : null;
}

function slackComposerReplacementRange(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let suffix = 0;
  while (
    suffix < before.length - start &&
    suffix < after.length - start &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  ) {
    suffix += 1;
  }
  return {
    start,
    end: before.length - suffix,
    replacement: after.slice(start, after.length - suffix),
  };
}

export function setSlackComposerSelection(element, snapshot) {
  const start = Math.max(0, Math.min(element.value.length, snapshot.selectionStart));
  const end = Math.max(start, Math.min(element.value.length, snapshot.selectionEnd));
  const direction = ["forward", "backward"].includes(snapshot.selectionDirection)
    ? snapshot.selectionDirection
    : "none";
  element.setSelectionRange(start, end, direction);
}

function slackComposerSnapshot(view, selection = null) {
  const source = selection || view.composerEl;
  return {
    text: view.draft,
    bindings: cloneSlackMentionBindings(view.mentionBindings),
    selectionStart: source.selectionStart,
    selectionEnd: source.selectionEnd,
    selectionDirection: source.selectionDirection || "none",
  };
}

function trimSlackComposerEditHistory(entries) {
  if (entries.length > MAX_SLACK_COMPOSER_EDIT_HISTORY) {
    entries.splice(0, entries.length - MAX_SLACK_COMPOSER_EDIT_HISTORY);
  }
}

function rememberSlackComposerEdit(view, before, after) {
  view.composerEditUndo.push({ before, after });
  trimSlackComposerEditHistory(view.composerEditUndo);
  view.composerEditRedo = [];
}

export function restoreSlackComposerEditHistory(view, inputType, oldDraft, newDraft) {
  const undoing = inputType === "historyUndo";
  const redoing = inputType === "historyRedo";
  if (!undoing && !redoing) return null;
  const source = undoing ? view.composerEditUndo : view.composerEditRedo;
  const destination = undoing ? view.composerEditRedo : view.composerEditUndo;
  const entry = source.at(-1);
  const from = undoing ? entry?.after : entry?.before;
  const to = undoing ? entry?.before : entry?.after;
  if (!entry || from.text !== oldDraft || to.text !== newDraft) return null;
  source.pop();
  destination.push(entry);
  trimSlackComposerEditHistory(destination);
  return {
    ...to,
    bindings: cloneSlackMentionBindings(to.bindings),
  };
}

function applySlackComposerTextEdit(view, result) {
  const composer = view.composerEl;
  if (composer.readOnly) return false;
  if (composer.maxLength >= 0 && result.text.length > composer.maxLength) return false;
  if (!result.edits.length) {
    setSlackComposerSelection(composer, result);
    return true;
  }
  const before = slackComposerSnapshot(view);
  let draft = view.draft;
  let bindings = view.mentionBindings;
  const edited = reconcileSlackComposerTextEdits(draft, bindings, result);
  if (!edited) return false;
  const reconciled = Array.isArray(result.bindings)
    ? { draft: edited.draft, bindings: cloneSlackMentionBindings(result.bindings) }
    : edited;

  const replacement = slackComposerReplacementRange(draft, result.text);
  const pendingEdit = {
    oldValue: draft,
    composerResult: result,
    composerBindings: reconciled.bindings,
  };
  const scrollTop = composer.scrollTop;
  const scrollLeft = composer.scrollLeft;
  view.pendingComposerEdit = pendingEdit;
  composer.setSelectionRange(replacement.start, replacement.end);
  let commandApplied = false;
  try {
    // Direct value/setRangeText writes bypass Chromium's textarea undo stack.
    // insertText is retained here specifically as the undo-aware edit
    // transaction; the input listener still owns draft and binding state.
    document.execCommand("insertText", false, replacement.replacement);
    commandApplied = composer.value === result.text && view.draft === result.text;
  } catch {
    commandApplied = false;
  }

  if (!commandApplied) {
    if (view.pendingComposerEdit === pendingEdit) view.pendingComposerEdit = null;
    view.mentionBindings = reconciled.bindings;
    view.draft = reconciled.draft;
    rememberViewDraft(view);
    composer.value = reconciled.draft;
    renderComposer(view);
  }

  setSlackComposerSelection(composer, result);
  composer.scrollTop = scrollTop;
  composer.scrollLeft = scrollLeft;
  if (result.refreshMentionCompletion === false) closeMentionCompletion(view);
  else refreshMentionCompletion(view);
  if (commandApplied) {
    rememberSlackComposerEdit(view, before, {
      text: result.text,
      bindings: cloneSlackMentionBindings(reconciled.bindings),
      selectionStart: result.selectionStart,
      selectionEnd: result.selectionEnd,
      selectionDirection: result.selectionDirection,
    });
  }
  return true;
}

export function handleSlackBulletListKeydown(view, event) {
  if (view.composerEl.readOnly) return false;
  const result = editSlackBulletList(view.draft, {
    key: event.key,
    code: event.code,
    selectionStart: view.composerEl.selectionStart,
    selectionEnd: view.composerEl.selectionEnd,
    selectionDirection: view.composerEl.selectionDirection,
    shiftKey: event.shiftKey,
    metaKey: event.metaKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    isComposing: event.isComposing,
    maxLength: view.composerEl.maxLength,
  });
  if (!result) return false;
  event.preventDefault();
  event.stopPropagation();
  return applySlackComposerTextEdit(view, result);
}

/**
 * Grow the composer with its draft instead of scrolling inside a single row.
 * CSS owns the ceiling (`max-height`: ~10 rows in a master window, fewer in a
 * compact peer), so this only asks for the content height and lets that cap
 * clamp it — the timeline above can never be squeezed past the CSS budget.
 */
function autosizeComposer(view) {
  const el = view.composerEl;
  // A composer that is not laid out yet has nothing to measure; the render that
  // follows its attach sizes it.
  if (!el?.clientWidth) return;
  const sizedFor = `${el.clientWidth}|${el.value}`;
  if (view.composerSizedFor === sizedFor) return;
  view.composerSizedFor = sizedFor;
  autosizeSlackMessageInput(el);
}

export function autosizeSlackMessageInput(el) {
  if (!el?.clientWidth) return;
  // box-sizing is border-box app-wide and scrollHeight excludes the border, so
  // the border has to be added back or the box scrolls by exactly that much.
  const style = window.getComputedStyle(el);
  const border =
    (Number.parseFloat(style.borderTopWidth) || 0) +
    (Number.parseFloat(style.borderBottomWidth) || 0);
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight + border}px`;
}

export function renderComposer(view) {
  const active = slackMessagesState.windows.activeId === view.id;
  const inserting =
    slackMessagesState.focusGroup === "windows" &&
    active &&
    slackMessagesState.mode === "insert";
  const pendingWrite = slackMessagesState.pendingConversationWrites.has(
    view.ref.conversationId,
  );
  const busy = view.posting || pendingWrite;
  const uploadAuthorized =
    slackMessagesState.status?.capabilities?.fileUploads !== false;
  const meta = messagesCtl.destinationMeta(view.ref);
  messagesCtl.renderPendingFile(view);
  view.composerEl.readOnly = !inserting || busy;
  view.composerEl.tabIndex = inserting && !busy ? 0 : -1;
  view.composerEl.placeholder = view.ref.threadTs
    ? `Reply in ${meta.title} thread`
    : `Reply to ${meta.title}`;
  if (view.composerEl.value !== view.draft) view.composerEl.value = view.draft;
  autosizeComposer(view);
  // Both fields are attached now, including after a timeline repaint or a
  // master/peer swap. Editing uses the same sizing and compact CSS budget.
  autosizeSlackMessageInput(view.messageEdit?.input);
  const hasPayload = Boolean(view.draft.trim() || view.pendingFile);
  const uploadBlocked = Boolean(view.pendingFile) && !uploadAuthorized;
  // Keep a blocked file send actionable. A natively disabled button swallows
  // pointer activation before the form can explain that files:write is
  // missing; submitPost owns that fail-closed check and never sends the text by
  // itself while a file is staged. Attach follows the same aria-disabled
  // pattern for this reason.
  view.sendButtonEl.disabled = !inserting || busy || !hasPayload;
  view.sendButtonEl.textContent = view.posting ? "Sending…" : "Send";
  const sendLabel = view.posting
    ? "Sending message"
    : uploadBlocked
      ? "File uploads require files:write — reinstall the Slack app, then reconnect"
      : "Send message (Enter; Shift+Enter for a new line)";
  view.sendButtonEl.title = sendLabel;
  view.sendButtonEl.setAttribute("aria-label", sendLabel);
  view.sendButtonEl.setAttribute("aria-disabled", String(uploadBlocked));
  if (view.attachButtonEl) {
    view.attachButtonEl.disabled = busy;
    view.attachButtonEl.tabIndex = inserting && !busy ? 0 : -1;
    view.attachButtonEl.setAttribute("aria-disabled", String(!uploadAuthorized));
    const attachLabel = !uploadAuthorized
      ? "File uploads require files:write — reinstall the Slack app, then reconnect"
      : view.pendingFile
        ? "Replace attached file"
        : "Attach a file";
    view.attachButtonEl.title = attachLabel;
    view.attachButtonEl.setAttribute("aria-label", attachLabel);
  }
  if (view.emojiButtonEl) {
    view.emojiButtonEl.disabled = busy;
    view.emojiButtonEl.tabIndex = inserting && !busy ? 0 : -1;
  }
  if (view.attachmentRemoveEl) {
    view.attachmentRemoveEl.disabled = busy;
    view.attachmentRemoveEl.tabIndex = inserting && !busy ? 0 : -1;
  }
  if (view.fileInputEl) view.fileInputEl.disabled = busy;
  view.composerFormEl.setAttribute("aria-busy", String(busy));
  view.composerFormEl.classList.toggle("is-active", inserting);
  view.composerFormEl.classList.toggle("is-posting", view.posting);
  if (!inserting || busy) closeMentionCompletion(view);
}
