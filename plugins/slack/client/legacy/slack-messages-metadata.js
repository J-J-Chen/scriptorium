// slack-messages-metadata.js — the metadata loaders + verifying/loaded bookkeeping:
// setSlackMessagesVerifying, the metadata-loaded-at timers, the files-capability
// focus capture/restore/rerender trio, and loadStatus/loadRecentThreads/
// loadConversations/recoverSlackIdentity. resetSlackMetadataLoaders() clears the
// in-flight load promises (from clearSlackIdentityRuntime).

import { renderComposer } from "./slack-composer.js";
import { loadDirectory, slackDirectoryLoadPromise } from "./slack-directory.js";
import { SLACK_FILE_FOCUS_SELECTOR, viewEl } from "./slack-messages-dom.js";
import { SLACK_NAVIGATION_BOXES, canonicalSlackRef } from "./slack-messages-model.js";
import { announce, api, errorNeedsIdentityReset, identityKey } from "./slack-messages-runtime.js";
import { savePreferences, slackMessagesState } from "./slack-messages-state.js";
import { loadWakes, slackWakesLoadPromise } from "./slack-messages-wake.js";
import { learnConversationActivity } from "./slack-read-sync.js";
import { conversationForId, withSlackDmDisplay } from "./slack-messages-refs.js";
import { messagesCtl, provideSlackMessagesCalls } from "./slack-messages-controller.js";

let pendingFilesCapabilityFocus = null;

let slackConversationsLoadPromise = null;
const slackConversationMetadataLoads = new Map();
const slackConversationMetadataVersions = new Map();
let slackConversationMetadataVersion = 0;

let slackRecentThreadsLoadPromise = null;

let slackRecentThreadsLoadFresh = false;

let slackRecentThreadsFreshReplayPromise = null;

export const slackMetadataLoadedAt = {
  conversations: 0,
  recentThreads: 0,
  wakes: 0,
  directory: 0,
};

export function setSlackMessagesVerifying(verifying) {
  viewEl.classList.toggle("is-verifying", verifying);
  // Ask Slack preserves this page beneath its own surface. Verification may
  // finish while covered, but must not re-enable its inputs or read receipts.
  viewEl.inert = verifying || viewEl.dataset.slackSearchCovered === "true";
  viewEl.setAttribute("aria-busy", String(verifying));
  if (!verifying && pendingFilesCapabilityFocus) {
    const focusContext = pendingFilesCapabilityFocus;
    pendingFilesCapabilityFocus = null;
    restoreFilesCapabilityFocus(focusContext);
  }
}

export function resetSlackMetadataLoadTimes() {
  for (const key of Object.keys(slackMetadataLoadedAt)) {
    slackMetadataLoadedAt[key] = 0;
  }
}

export function markSlackMetadataLoaded(kind) {
  if (Object.hasOwn(slackMetadataLoadedAt, kind)) {
    slackMetadataLoadedAt[kind] = Date.now();
  }
}

export function slackMetadataLoadedRecently(kind, staleMs) {
  const loadedAt = slackMetadataLoadedAt[kind] || 0;
  return loadedAt > 0 && Date.now() - loadedAt < staleMs;
}

export function slackMetadataLoading(kind) {
  switch (kind) {
    case "directory":
      return Boolean(slackDirectoryLoadPromise);
    case "conversations":
      return Boolean(slackConversationsLoadPromise);
    case "recentThreads":
      return Boolean(slackRecentThreadsLoadPromise);
    case "wakes":
      return Boolean(slackWakesLoadPromise);
    default:
      return false;
  }
}

function slackFileItemInView(view, fileId) {
  if (!view?.timelineEl || !fileId) return null;
  return [...view.timelineEl.querySelectorAll(".slack-message-file")]
    .find((item) => item.dataset.fileId === fileId) || null;
}

export function captureFilesCapabilityFocus() {
  const activeElement = document.activeElement;
  for (const view of Object.values(slackMessagesState.viewsById)) {
    if (!view?.element || !view.timelineEl || activeElement === view.timelineEl) continue;
    if (
      view.timelineEl.contains(activeElement)
    ) {
      const fileItem = activeElement?.closest?.(".slack-message-file");
      return {
        viewId: view.id,
        fileId: fileItem?.dataset.fileId || null,
        linkKind: activeElement?.matches?.(".slack-message-file-preview")
          ? "preview"
          : activeElement?.matches?.(".slack-message-file-card[href]")
            ? "card"
            : null,
      };
    }
  }
  return null;
}

function restoreFilesCapabilityFocus(focusContext) {
  if (!focusContext) return;
  const view = slackMessagesState.viewsById[focusContext.viewId];
  const fileItem = slackFileItemInView(view, focusContext.fileId);
  const preferredLink = focusContext.linkKind === "preview"
    ? fileItem?.querySelector(".slack-message-file-preview:not([hidden])")
    : focusContext.linkKind === "card"
      ? fileItem?.querySelector(".slack-message-file-card[href]:not([hidden])")
      : null;
  const target =
    preferredLink ||
    fileItem?.querySelector(SLACK_FILE_FOCUS_SELECTOR) ||
    view?.element;
  target?.focus({ preventScroll: true });
}

function rerenderOpenWindowsForFilesCapability(
  focusContext = captureFilesCapabilityFocus(),
) {
  for (const view of Object.values(slackMessagesState.viewsById)) {
    if (!view?.element || !view.timelineEl) continue;
    messagesCtl.renderWindow(view, { restoreTop: view.timelineEl.scrollTop });
  }

  if (!focusContext) return;
  if (viewEl.inert) pendingFilesCapabilityFocus = focusContext;
  else restoreFilesCapabilityFocus(focusContext);
}

export async function loadStatus({ filesCapabilityFocus = null } = {}) {
  const previousStatus = slackMessagesState.status;
  const previousFilesCapability = previousStatus?.capabilities?.files;
  const previousFileUploadsCapability = previousStatus?.capabilities?.fileUploads;
  const status = await api.status();
  const nextIdentity = identityKey(status);
  if (status?.configured === true && !nextIdentity) {
    throw Object.assign(
      new Error("Slack status did not include a verified workspace and viewer identity."),
      { code: "invalid_response" },
    );
  }
  const previousIdentity = slackMessagesState.identityKey;
  if (
    slackMessagesState.identityKey &&
    nextIdentity &&
    nextIdentity !== slackMessagesState.identityKey
  ) {
    throw Object.assign(new Error("Slack identity changed."), {
      code: "slack_identity_changed",
      status: 409,
    });
  }
  // Conversation IDs are only meaningful inside one Slack viewer/workspace.
  // Keep persisted references identity-scoped so switching Connect credentials
  // cannot make a pin silently address an unrelated channel with the same ID.
  if (
    nextIdentity &&
    nextIdentity !== slackMessagesState.preferenceIdentityKey
  ) {
    slackMessagesState.pinnedRefs = [];
    slackMessagesState.resumePositionsByRef.clear();
    slackMessagesState.coldResumePositionsByRef.clear();
    slackMessagesState.draftsByRef.clear();
    slackMessagesState.lastViewedRef = null;
    slackMessagesState.preferredInitialRef = null;
    slackMessagesState.navigation.activeBox = "all";
    for (const box of SLACK_NAVIGATION_BOXES) {
      slackMessagesState.navigation.selectedRefByBox[box] = null;
    }
  }
  if (
    !nextIdentity &&
    (previousIdentity ||
      slackMessagesState.conversations.length ||
      Object.keys(slackMessagesState.viewsById).length)
  ) {
    messagesCtl.clearSlackIdentityRuntime();
  }
  slackMessagesState.status = status;
  slackMessagesState.statusError = null;
  slackMessagesState.identityKey = nextIdentity;
  if (
    previousStatus &&
    previousFilesCapability !== status?.capabilities?.files
  ) {
    // File capability changes alter timeline DOM, unlike the other status
    // fields. Apply them immediately; directory refresh is independent and may
    // fail. Preserve each viewport and keep keyboard focus on the same file's
    // surviving link, or on its owning window when that content disappears.
    rerenderOpenWindowsForFilesCapability(filesCapabilityFocus || undefined);
  }
  if (
    previousStatus &&
    previousFileUploadsCapability !== status?.capabilities?.fileUploads
  ) {
    for (const view of Object.values(slackMessagesState.viewsById)) {
      if (view?.composerFormEl) renderComposer(view);
    }
  }
  // A temporary disconnect has no identity of its own. Retain the last marker
  // so reconnecting to a different viewer/workspace still clears old refs.
  if (nextIdentity) {
    slackMessagesState.preferenceIdentityKey = nextIdentity;
    savePreferences();
  }
  return status;
}

export async function loadRecentThreads({ fresh = false } = {}) {
  if (slackRecentThreadsLoadPromise) {
    if (!fresh || slackRecentThreadsLoadFresh) return slackRecentThreadsLoadPromise;
    if (!slackRecentThreadsFreshReplayPromise) {
      const existing = slackRecentThreadsLoadPromise;
      const identity = slackMessagesState.identityKey;
      const identityGeneration = slackMessagesState.identityGeneration;
      let replay;
      replay = existing.then(() => {
        if (slackRecentThreadsFreshReplayPromise === replay) {
          slackRecentThreadsFreshReplayPromise = null;
        }
        if (
          identityGeneration !== slackMessagesState.identityGeneration ||
          identity !== slackMessagesState.identityKey
        ) {
          return false;
        }
        return loadRecentThreads({ fresh: true });
      }).finally(() => {
        if (slackRecentThreadsFreshReplayPromise === replay) {
          slackRecentThreadsFreshReplayPromise = null;
        }
      });
      slackRecentThreadsFreshReplayPromise = replay;
    }
    return slackRecentThreadsFreshReplayPromise;
  }
  const identity = slackMessagesState.identityKey;
  if (!identity || slackMessagesState.status?.configured === false) return false;
  const identityGeneration = slackMessagesState.identityGeneration;
  const load = (async () => {
    slackMessagesState.recentThreadsLoading = true;
    slackMessagesState.recentThreadsError = null;
    try {
      const payload = await api.threads({ fresh, limit: 30 });
      if (
        identityGeneration !== slackMessagesState.identityGeneration ||
        identity !== slackMessagesState.identityKey
      ) {
        return false;
      }
      for (const item of payload.threads || []) {
        const ref = canonicalSlackRef(item);
        if (!ref?.threadTs) continue;
        if (
          item.metadataOnly !== true &&
          item.root?.metadataOnly !== true &&
          item.root?.ts === ref.threadTs
        ) {
          messagesCtl.rememberThread(ref.conversationId, item.root, item.latestActivityTs);
        } else {
          messagesCtl.rememberThreadSummary(item);
        }
      }
      slackMessagesState.recentThreadsError = null;
      markSlackMetadataLoaded("recentThreads");
      messagesCtl.renderNavigation();
      return true;
    } catch (error) {
      if (
        identityGeneration === slackMessagesState.identityGeneration &&
        identity === slackMessagesState.identityKey
      ) {
        slackMessagesState.recentThreadsError = error;
      }
      return false;
    } finally {
      if (
        identityGeneration === slackMessagesState.identityGeneration &&
        identity === slackMessagesState.identityKey
      ) {
        slackMessagesState.recentThreadsLoading = false;
      }
    }
  })();
  slackRecentThreadsLoadPromise = load;
  slackRecentThreadsLoadFresh = fresh;
  return load.finally(() => {
    if (slackRecentThreadsLoadPromise === load) {
      slackRecentThreadsLoadPromise = null;
      slackRecentThreadsLoadFresh = false;
    }
  });
}

export async function loadConversations({ fresh = false, reset = false } = {}) {
  if (slackConversationsLoadPromise && !fresh && !reset) return slackConversationsLoadPromise;
  if (slackMessagesState.status?.configured === false) {
    messagesCtl.renderNavigation();
    messagesCtl.renderWindowLayout();
    return false;
  }
  const load = (async () => {
    const generation = ++slackMessagesState.conversationRequestGeneration;
    const metadataVersion = ++slackConversationMetadataVersion;
    const cursor = reset ? null : slackMessagesState.nextConversationCursor;
    slackMessagesState.conversationsLoading = true;
    slackMessagesState.conversationsError = null;
    messagesCtl.renderNavigation();
    try {
      const payload = await api.conversations({ cursor, fresh, limit: 100 });
      if (generation !== slackMessagesState.conversationRequestGeneration) return;
      const conversations = reset ? [] : [...slackMessagesState.conversations];
      const byId = new Map(conversations.map((item) => [item.id, item]));
      for (const raw of payload.conversations || []) {
        const item = withSlackDmDisplay(raw, conversationForId(raw.id));
        byId.set(item.id, item);
        if (slackMessagesState.conversationMetadataById.has(item.id) ||
            slackConversationMetadataLoads.has(item.id)) {
          rememberConversationMetadata(item, { replace: true, version: metadataVersion, render: false });
        } else {
          slackConversationMetadataVersions.set(item.id, metadataVersion);
        }
        learnConversationActivity(item.id, item.latestTs, item.knownActivityTs);
      }
      slackMessagesState.conversations = [...byId.values()];
      slackMessagesState.nextConversationCursor = payload.nextCursor || null;
      slackMessagesState.conversationsError = null;
      markSlackMetadataLoaded("conversations");
      return true;
    } catch (error) {
      if (generation !== slackMessagesState.conversationRequestGeneration) return;
      if (errorNeedsIdentityReset(error)) {
        recoverSlackIdentity(error);
        return false;
      }
      slackMessagesState.conversationsError = error;
      return false;
    } finally {
      if (generation === slackMessagesState.conversationRequestGeneration) {
        slackMessagesState.conversationsLoading = false;
        messagesCtl.renderNavigation();
        for (const view of Object.values(slackMessagesState.viewsById)) messagesCtl.renderWindowHeader(view);
        window.dispatchEvent(new CustomEvent("slack:conversations-changed"));
      }
    }
  })();
  slackConversationsLoadPromise = load;
  return load.finally(() => {
    if (slackConversationsLoadPromise === load) slackConversationsLoadPromise = null;
  });
}

// Exact destination metadata survives a first-page list refresh. Keep display
// fields separately so list/read-sync activity remains authoritative.
export function rememberConversationMetadata(conversation, { replace = false, version = 0, render = true } = {}) {
  if (!conversation?.id || !conversation.title) return;
  conversation = withSlackDmDisplay(conversation, conversationForId(conversation.id));
  const nameOnly = conversation.type === "unknown";
  if (nameOnly && (!conversation.name || conversation.name === conversation.id)) return;
  const known = slackMessagesState.conversationMetadataById;
  if (known.has(conversation.id) && !replace) return;
  if ((slackConversationMetadataVersions.get(conversation.id) || 0) > version) return;
  const metadata = {};
  for (const key of nameOnly ? ["id", "name", "title"] : [
    "id", "name", "title", "type", "isPrivate", "isIm", "isMpim", "isArchived",
    "isMember", "peerUserId", "avatarUrl", "topic",
  ]) {
    if (conversation[key] !== undefined) metadata[key] = conversation[key];
  }
  known.delete(conversation.id);
  known.set(conversation.id, metadata);
  slackConversationMetadataVersions.set(conversation.id, version);
  while (known.size > 2_000) {
    const oldest = known.keys().next().value;
    known.delete(oldest);
    slackConversationMetadataVersions.delete(oldest);
  }
  if (!render) return;
  messagesCtl.renderNavigation();
  for (const view of Object.values(slackMessagesState.viewsById)) messagesCtl.renderWindowHeader(view);
  window.dispatchEvent(new CustomEvent("slack:conversations-changed"));
}

export function refreshSlackDmDisplay() {
  const conversations = new Map([
    ...slackMessagesState.conversations.map((conversation) => [conversation.id, conversation]),
    ...slackMessagesState.conversationMetadataById,
  ]);
  for (const [id, conversation] of conversations) {
    if (!(conversation.isIm || conversation.type === "im")) continue;
    const hydrated = conversationForId(id);
    // Store the resolved display fields with their existing observation version;
    // a late directory fill must not supersede newer exact conversation info.
    if (hydrated?.title === conversation.title && hydrated?.avatarUrl === conversation.avatarUrl) continue;
    rememberConversationMetadata(hydrated, {
      replace: true,
      version: slackConversationMetadataVersions.get(id) || 0,
      render: false,
    });
  }
  messagesCtl.renderNavigation();
  for (const view of Object.values(slackMessagesState.viewsById)) messagesCtl.renderWindowHeader(view);
  window.dispatchEvent(new CustomEvent("slack:conversations-changed"));
}

export function loadConversationMetadata(conversationId) {
  if (slackConversationMetadataLoads.has(conversationId)) {
    return slackConversationMetadataLoads.get(conversationId);
  }
  const identity = slackMessagesState.identityKey;
  const version = ++slackConversationMetadataVersion;
  const load = api.conversation(conversationId).then((payload) => {
    if (slackMessagesState.identityKey !== identity ||
        slackConversationMetadataLoads.get(conversationId) !== load) return;
    if (payload.conversation?.id === conversationId) {
      rememberConversationMetadata(payload.conversation, { replace: true, version });
    }
  }).catch((error) => {
    if (slackMessagesState.identityKey === identity &&
        slackConversationMetadataLoads.get(conversationId) === load &&
        errorNeedsIdentityReset(error)) recoverSlackIdentity(error);
  }).finally(() => {
    if (slackConversationMetadataLoads.get(conversationId) === load) {
      slackConversationMetadataLoads.delete(conversationId);
    }
  });
  slackConversationMetadataLoads.set(conversationId, load);
  return load;
}

export async function recoverSlackIdentity(error) {
  if (slackMessagesState.identityRecovery) return slackMessagesState.identityRecovery;
  slackMessagesState.identityRecovery = (async () => {
    slackMessagesState.identityChanging = true;
    messagesCtl.clearSlackIdentityRuntime();
    slackMessagesState.statusError = null;
    slackMessagesState.identityKey = null;
    // Refs and drafts are identity-specific too. The old window pool was
    // dropped above rather than resolving a coincidentally-equal conversation
    // ID in another workspace.
    announce(error?.message || "Slack identity changed. Reloading messages.");
    messagesCtl.renderNavigation();
    messagesCtl.renderWindowLayout();
    try {
      const status = await loadStatus();
      if (status.configured) {
        await Promise.all([
          loadConversations({ fresh: true, reset: true }),
          loadDirectory({ fresh: true }),
          loadRecentThreads({ fresh: true }),
          loadWakes(),
        ]);
      }
      messagesCtl.openInitialDestination();
    } catch (statusError) {
      slackMessagesState.statusError = statusError;
      messagesCtl.renderNavigation();
      messagesCtl.renderWindowLayout();
    }
  })().finally(() => {
    slackMessagesState.identityChanging = false;
    messagesCtl.renderNavigation();
    slackMessagesState.identityRecovery = null;
  });
  return slackMessagesState.identityRecovery;
}

export function resetSlackMetadataLoaders() {
  slackConversationsLoadPromise = null;
  slackConversationMetadataLoads.clear();
  slackConversationMetadataVersions.clear();
  slackRecentThreadsLoadPromise = null;
  slackRecentThreadsLoadFresh = false;
  slackRecentThreadsFreshReplayPromise = null;
}

// Called through slack-messages-controller.js by modules below this one in
// the family's import order.
provideSlackMessagesCalls({ markSlackMetadataLoaded, recoverSlackIdentity, refreshSlackDmDisplay });
