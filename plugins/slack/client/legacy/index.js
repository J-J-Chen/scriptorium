// @ts-check
// plugins/slack/client/legacy/index.js — the slack legacy tree as one import
// (4.28b). activate() import()s this once its markup is in the page, so the
// modules evaluate in the order the client's static imports evaluated them
// before 4.28b, and a fetch, parse or link failure anywhere in the tree
// evaluates none of it (all or nothing, as those static imports were).
export { openOldestSlackNotification, refreshSlackNotifications, startSlackNotifPolling } from "./widgets/slack.js";
export { closeSlackSearch, handleSlackSearchKeydown, initSlackSearch, openSlackSearch } from "./slack-search.js";
export {
  closeSlackMessages,
  handleSlackMessagesKeydown,
  initSlackMessages,
  isSlackMessagesOpen,
  toggleSlackMessages,
} from "./slack-messages.js";
