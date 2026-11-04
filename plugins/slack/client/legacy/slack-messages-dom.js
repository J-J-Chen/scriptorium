// @ts-check
// slack-messages-dom.js — leaf: the cached #slackMessages* element refs, the
// two focus selectors (SLACK_TIMELINE_FOCUS_SELECTOR reads SLACK_FILE_FOCUS_SELECTOR
// at module-eval, so they must share a module), and the button() factory.

export const viewEl = document.querySelector("#slackMessagesView");

export const navigationEl = document.querySelector("#slackMessagesNavigation");

export const masterEl = document.querySelector("#slackMessagesMaster");

export const peersEl = document.querySelector("#slackMessagesPeers");

export const toggleEl = document.querySelector("#slackMessagesToggle");

export const pageTitleEl = document.querySelector("#slackMessagesPageTitle");

export const tabsEl = document.querySelector("#tabs");

export const conversationsRefreshEl = document.querySelector("#slackMessagesConversationsRefresh");

export const liveEl = document.querySelector("#slackMessagesLive");

export const searchOverlayEl = document.querySelector("#slackMessagesSearchOverlay");

export const searchInputEl = document.querySelector("#slackMessagesSearchInput");

export const searchResultsEl = document.querySelector("#slackMessagesSearchResults");

export const wakeDialogEl = document.querySelector("#slackMessageWakeDialog");

export const wakeFormEl = document.querySelector("#slackMessageWakeForm");

export const wakeDialogTitleEl = document.querySelector("#slackMessageWakeTitle");

export const wakeNameEl = document.querySelector("#slackMessageWakeName");

export const wakeSleepFieldEl = document.querySelector("#slackMessageWakeSleepField");

export const wakeSleepEl = document.querySelector("#slackMessageWakeSleep");

export const wakeCancelEl = document.querySelector("#slackMessageWakeCancel");

export const wakeSubmitEl = document.querySelector("#slackMessageWakeSubmit");

export const imageLightboxEl = document.querySelector("#slackMessageImageLightbox");

export const lightboxImageEl = document.querySelector("#slackMessageLightboxImage");

export const lightboxCaptionEl = document.querySelector("#slackMessageLightboxCaption");

export const lightboxCloseEl = document.querySelector("#slackMessageLightboxClose");

export const SLACK_FILE_FOCUS_SELECTOR =
  ".slack-message-file-preview:not([hidden]), .slack-message-file-card[href]";

export const SLACK_TIMELINE_FOCUS_SELECTOR = [
  ".slack-message-edit:not(:disabled)",
  ".slack-message-link[href]",
  ".slack-message-shared-source[href]",
  SLACK_FILE_FOCUS_SELECTOR,
].join(", ");

export function button(label, className, title = label) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.textContent = label;
  element.title = title;
  element.setAttribute("aria-label", title);
  return element;
}
