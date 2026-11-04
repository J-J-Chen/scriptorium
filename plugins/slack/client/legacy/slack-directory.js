// slack-directory.js — ONE identity-scoped cached directory (profiles/emoji),
// shared by the Messages surface AND the top-bar Slack widget.
//
// Moved from the Messages surface in the 2026-09 refactor (refactor-history.md).
// It is the single directory owner for BOTH surfaces; the widget's parallel
// loader (loadSlackWidgetDirectory + its own identity/request generation
// counters) is gone. The widget used to race a 10s AbortController against the
// fetch; both surfaces now share the api client's 20s read timeout
// (slack-messages-api.js). Readers call slackDirectory(); the widget repaints
// through subscribeSlackDirectory. Identity changes fan in through
// resetSlackDirectory (idempotent per identity key) from BOTH Messages'
// clearSlackIdentityRuntime and this module's own "slack:identity-changed"
// self-wire, so the widget no longer resets the directory itself.

import { api } from "./slack-messages-runtime.js";
import { normalizeSlackDirectory } from "/js/slack-message-text.js";
import { slackMessagesState } from "./slack-messages-state.js";
import { refreshMentionCompletion } from "./slack-composer.js";
import { messagesCtl } from "./slack-messages-controller.js";

// The in-flight shared load; slackMetadataLoading("directory") reads this live
// binding (slack-messages-metadata.js).
export let slackDirectoryLoadPromise = null;

let slackDirectoryLoadFresh = false;

let slackDirectoryFreshReplayPromise = null;

const directoryCache = new Map();

// The identity the shared cache/current directory was last reset for. A unique
// sentinel so the first reset always fires even when the identity key is null.
let resetIdentityKey = Symbol("slack-directory-unset");

const directorySubscribers = new Set();

// The shared, normalized directory. state.directory is the single copy — the
// browser probe reads it and Messages' render code already reads it; the widget
// reads it through this getter instead of holding a parallel copy.
export function slackDirectory() {
  return slackMessagesState.directory || normalizeSlackDirectory();
}

export function subscribeSlackDirectory(listener) {
  directorySubscribers.add(listener);
  return () => directorySubscribers.delete(listener);
}

function notifySlackDirectory() {
  const directory = slackDirectory();
  for (const listener of [...directorySubscribers]) {
    try {
      listener(directory);
    } catch {
      // A subscriber's repaint must not break another subscriber — or the load.
    }
  }
}

// Shared load: coalesced, with loadDirectory's fresh-replay semantics, fenced on
// identity generation AND key. Adopts into state.directory, repaints open
// Messages windows when the directory object changed, and notifies subscribers;
// the Messages-only opening-metadata flag lives in the loadDirectory adapter
// below. Returns true when it adopted, false otherwise (fail-open: an error keeps
// the last good directory).
export async function loadSlackDirectory({ fresh = false } = {}) {
  if (slackDirectoryLoadPromise) {
    if (!fresh || slackDirectoryLoadFresh) return slackDirectoryLoadPromise;
    if (!slackDirectoryFreshReplayPromise) {
      const existing = slackDirectoryLoadPromise;
      const identity = slackMessagesState.identityKey;
      const identityGeneration = slackMessagesState.identityGeneration;
      let replay;
      replay = existing.then(() => {
        // Relinquish the queue slot before asking the public coalescer to start
        // the replay. If another non-fresh load won the settlement microtask
        // race, this creates a new trailing replay instead of returning this
        // promise from its own resolution handler.
        if (slackDirectoryFreshReplayPromise === replay) {
          slackDirectoryFreshReplayPromise = null;
        }
        if (
          identityGeneration !== slackMessagesState.identityGeneration ||
          identity !== slackMessagesState.identityKey
        ) {
          return false;
        }
        return loadSlackDirectory({ fresh: true });
      }).finally(() => {
        if (slackDirectoryFreshReplayPromise === replay) {
          slackDirectoryFreshReplayPromise = null;
        }
      });
      slackDirectoryFreshReplayPromise = replay;
    }
    return slackDirectoryFreshReplayPromise;
  }
  const identity = slackMessagesState.identityKey;
  // No identity gate: the widget loads the directory while Messages is closed
  // (identityKey null) — it only gates its own call on the poll's configured
  // flag. A configured===false status still short-circuits (Messages, when the
  // connection is not configured); a null status (Messages never opened) does
  // not.
  if (slackMessagesState.status?.configured === false) return false;
  const identityGeneration = slackMessagesState.identityGeneration;
  // Every identity change bumps identityGeneration (clearSlackIdentityRuntime);
  // learning the FIRST identity (null -> key, Messages opening after the widget
  // already started this load) does not. A load started under null is therefore
  // still the current identity's directory while the generation holds — Messages
  // coalesces into it, so fencing it out would leave neither surface adopting.
  const stillCurrent = () =>
    identityGeneration === slackMessagesState.identityGeneration &&
    (identity === slackMessagesState.identityKey || identity === null);
  const load = (async () => {
    let pending = !fresh ? directoryCache.get(identity) : null;
    if (!pending) {
      pending = api.directory().then((payload) => normalizeSlackDirectory(payload));
      directoryCache.set(identity, pending);
    }
    slackMessagesState.directoryLoading = true;
    slackMessagesState.directoryError = null;
    try {
      const directory = await pending;
      if (!stillCurrent()) return false;
      const currentIdentity = slackMessagesState.identityKey;
      if (currentIdentity !== identity && directoryCache.get(identity) === pending) {
        directoryCache.delete(identity);
      }
      directoryCache.set(currentIdentity, directory);
      // The widget's poll re-adopts the SAME cached object every minute; only a
      // genuinely new directory needs the open windows repainted.
      const changed = slackMessagesState.directory !== directory;
      slackMessagesState.directory = directory;
      slackMessagesState.directoryError = null;
      messagesCtl.refreshSlackDmDisplay();
      if (changed) repaintSlackDirectoryViews();
      notifySlackDirectory();
      return true;
    } catch (error) {
      if (directoryCache.get(identity) === pending) directoryCache.delete(identity);
      if (stillCurrent()) slackMessagesState.directoryError = error;
      return false;
    } finally {
      if (stillCurrent()) slackMessagesState.directoryLoading = false;
    }
  })();
  slackDirectoryLoadPromise = load;
  slackDirectoryLoadFresh = fresh;
  return load.finally(() => {
    if (slackDirectoryLoadPromise === load) {
      slackDirectoryLoadPromise = null;
      slackDirectoryLoadFresh = false;
    }
  });
}

// Repaint every Messages window after a NEW directory is adopted, whichever
// surface loaded it: authors, mentions and reactions resolve names at render
// time, so this is what heals rows painted before the directory arrived —
// without re-reading any timeline. A no-op while no window exists.
function repaintSlackDirectoryViews() {
  for (const view of Object.values(slackMessagesState.viewsById)) {
    if (!view.element) continue;
    const restoreTop = view.timelineEl.scrollTop;
    messagesCtl.renderWindow(view, { restoreTop });
    if (document.activeElement === view.composerEl) refreshMentionCompletion(view);
  }
}

// Messages adapter: after the shared load adopts, mark the opening-metadata
// piece loaded (the window repaint now runs inside the shared load, on any new
// directory). Callers across the Messages surface keep importing loadDirectory
// unchanged.
export async function loadDirectory({ fresh = false } = {}) {
  const adopted = await loadSlackDirectory({ fresh });
  if (!adopted) return adopted;
  messagesCtl.markSlackMetadataLoaded("directory");
  return adopted;
}

export function resetSlackDirectory(identityKey, { force = false } = {}) {
  // Idempotent per identity key. One identity change is observed by BOTH the
  // "slack:identity-changed" self-wire below and Messages' clearSlackIdentityRuntime;
  // both read slackMessagesState.identityKey before it advances, so they pass the
  // same key and the second call is a no-op — an in-flight load the other surface
  // already awaits is cancelled once, not twice.
  if (identityKey === resetIdentityKey && !force) return;
  resetIdentityKey = identityKey;
  directoryCache.clear();
  slackDirectoryLoadPromise = null;
  slackDirectoryLoadFresh = false;
  slackDirectoryFreshReplayPromise = null;
  slackMessagesState.directory = normalizeSlackDirectory();
  notifySlackDirectory();
}

// The widget observes identity changes here — its own listener no longer resets
// the directory. Messages' clearSlackIdentityRuntime also calls
// resetSlackDirectory; the idempotency above collapses the two into one reset.
// The event itself always resets (force): while Messages has never learned an
// identity the key stays null across successive connections, and the widget's
// null-keyed cache must not hand the previous account's people to the next one.
// The fresh reload is left to the widget's poll and Messages' recovery, both of
// which run under the resolved (post-change) identity.
window.addEventListener("slack:identity-changed", () => {
  resetSlackDirectory(slackMessagesState.identityKey, { force: true });
});
