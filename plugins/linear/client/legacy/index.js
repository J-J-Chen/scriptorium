// @ts-check
// plugins/linear/client/legacy/index.js — the linear legacy tree as one import
// (4.28b). activate() import()s this once its markup is in the page, so the
// modules evaluate in the order the client's static imports evaluated them
// before 4.28b, and a fetch, parse or link failure anywhere in the tree
// evaluates none of it (all or nothing, as those static imports were).
export { refreshLinearNotifications, startLinearNotifPolling } from "./widgets/linear.js";
export {
  closeLinearPlan,
  handleLinearPlanKeydown,
  initLinearPlan,
  isLinearPlanOpen,
  toggleLinearPlan,
} from "./linear-plan.js";
export { openInLinearApp } from "./linear-client.js";
export {
  closeLinearInbox,
  handleLinearInboxKeydown,
  initLinearInbox,
  isLinearInboxOpen,
  openLinearInbox,
  toggleLinearInbox,
} from "./linear-inbox.js";
export { workspaceTicketsField } from "./workspace-config-fields.js";
