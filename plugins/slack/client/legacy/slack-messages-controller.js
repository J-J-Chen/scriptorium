// @ts-check
// slack-messages-controller.js — the Slack Messages family's calls that run
// against its import order (4.29). The family imports in one fixed order, low
// to high:
//   slack-read-sync, slack-thread-follow, slack-composer, slack-messages-wake,
//   slack-directory, slack-messages-metadata, slack-messages-activity,
//   slack-messages-nav, slack-message-attachments, slack-messages-window,
//   slack-messages-timeline, slack-message-edit, slack-messages-search,
//   slack-messages-keys, slack-message-render, slack-messages (the entry).
// A module imports only modules below it. To call one above it, it uses
// messagesCtl.<name>, so the family has no import cycle (probe-fe-layering (o)).
// Mostly these are the data side asking the views to re-render or refocus.
// Pure helpers live in the leaves instead (text, refs, runtime).
//
// Each provider registers its functions once, at the end of its module, with
// provideSlackMessagesCalls(). The entry imports every provider, so all are
// registered before the first call; no call runs while the modules load. A
// name outside SLACK_MESSAGES_CALLS, or one registered twice, throws at load.
// Calling a name nobody registered throws, as the import it replaced would have
// failed to link. probe-fe-layering (r) checks every messagesCtl.<name> and
// registration against the list. This module imports nothing.

const SLACK_MESSAGES_CALLS = Object.freeze([
  // slack-message-render.js
  "refreshThreadReplyContexts",
  "renderMutation",
  "renderTimeline",
  "setConversationWritePending",
  "setMutation",
  // slack-messages-metadata.js
  "markSlackMetadataLoaded",
  "recoverSlackIdentity",
  "refreshSlackDmDisplay",
  // slack-messages-nav.js
  "destinationMeta",
  "normalizeNavigationSelections",
  "renderNavigation",
  // slack-messages-window.js
  "focusNavigation",
  "focusWindow",
  "openDestinationAsMaster",
  "renderWindow",
  "renderWindowHeader",
  "renderWindowLayout",
  // slack-message-attachments.js
  "renderPendingFile",
  // slack-messages-timeline.js
  "changeReaction",
  "loadView",
  "loadViewCacheFirst",
  "refreshLoadedView",
  "rememberThread",
  "rememberThreadSummary",
  "submitPost",
  // slack-messages.js
  "clearSlackIdentityRuntime",
  "closeSlackMessages",
  "openInitialDestination",
  // slack-messages-keys.js
  "applyPendingMessageTarget",
  "clearLocalMotionPrefix",
  "restoreWindowMessageCursor",
  "selectedMessageInView",
]);

const providers = new Map();

// One forwarding function per name: stable values, so a caller may pass one
// as a callback.
export const messagesCtl = Object.freeze(
  Object.fromEntries(
    SLACK_MESSAGES_CALLS.map((name) => [
      name,
      (...args) => {
        const fn = providers.get(name);
        if (!fn) throw new Error(`slack-messages-controller: nothing provides "${name}"`);
        return fn(...args);
      },
    ]),
  ),
);

export function provideSlackMessagesCalls(entries) {
  for (const [name, fn] of Object.entries(entries)) {
    if (!SLACK_MESSAGES_CALLS.includes(name)) throw new Error(`slack-messages-controller: unknown call "${name}"`);
    if (typeof fn !== "function") throw new TypeError(`slack-messages-controller: "${name}" needs a function`);
    if (providers.has(name)) throw new Error(`slack-messages-controller: "${name}" provided twice`);
    providers.set(name, fn);
  }
}
