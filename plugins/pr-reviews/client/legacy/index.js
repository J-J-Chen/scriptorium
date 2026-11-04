// @ts-check
// plugins/pr-reviews/client/legacy/index.js — the pr-reviews legacy tree as one import
// (4.28b). activate() import()s this once its markup is in the page, so the
// modules evaluate in the order the client's static imports evaluated them
// before 4.28b, and a fetch, parse or link failure anywhere in the tree
// evaluates none of it (all or nothing, as those static imports were).
export { handleReviewsDropdownKeydown, initPrReviews, isReviewsDropdownOpen } from "./widgets/pr-reviews.js";
export {
  closeReviewsPage,
  focusNextReviewNeedingYou,
  handleReviewsPageKeydown,
  initReviewsPage,
  isReviewsPageOpen,
  openReviewsPage,
  toggleReviewsPage,
} from "./reviews-page.js";
export { handleReviewsSettingsKeydown, isReviewsSettingsOpen } from "./reviews-settings.js";
