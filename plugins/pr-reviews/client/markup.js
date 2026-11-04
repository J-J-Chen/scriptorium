// plugins/pr-reviews/client/markup.js — the Reviews markup (phase 4
// increment 4.28b): each block public/index.html held until then, verbatim
// (ids, classes, attributes and text unchanged), as a static lit-html template.
// index.js renders each at its `<!-- slot:<name> -->` comment, where the block
// sat, before it imports the legacy modules (they read these nodes when they
// load), so with the plugin off none of it is in the page. Static: no binding,
// and no backtick, backslash or "${" may enter a template.
import { html } from "/js/core/html.js";

// slot:pr-reviews-nav, in #serviceNavigation after Linear's group: the Reviews
// tab (the nav group "reviews" syncs it).
export const navGroup = html`<div id="reviewsServiceNavigation" class="service-navigation-group" hidden><button id="reviewsPageTab" class="service-nav-tab" type="button" title="Reviews (o)" aria-label="Reviews" aria-pressed="true">Reviews <kbd>o</kbd></button></div>`;

// slot:pr-reviews-nav-note, first in .top-bar-right: the Reviews page's note
// takes only the bar's free space (styles.css shows it only beside the visible
// #reviewsServiceNavigation).
export const navNote = html`<span class="service-nav-note">your workspaces keep running behind this page</span>`;

// slot:pr-reviews-chip, in .top-bar-right after the Slack chip: the glyph opens
// the Reviews page (o), the counts open the quick review queue, the bell is
// Reviews' Do Not Disturb. Quiet, the counts hide and the glyph opens the queue
// instead. legacy/widgets/pr-reviews.js renders it; hidden until the first
// snapshot.
export const chip = html`<div id="prReviewsWidget" class="chip pr-reviews-widget" hidden>
            <button id="reviewsServiceToggle" class="chip-toggle service-toggle reviews-toggle" type="button" aria-label="Open Reviews" aria-pressed="false" title="Open Reviews (o)">
              <svg class="chip-glyph reviews-glyph" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="16" r="2"/><path d="M5 6v8m10 0V8a4 4 0 0 0-4-4H9m2-2L9 4l2 2"/></svg>
            </button>
            <button
              id="prReviewsToggle"
              class="chip-toggle pr-reviews-toggle"
              type="button"
              aria-haspopup="dialog"
              aria-expanded="false"
              aria-controls="prReviewsDropdown"
              title="Review queue"
              aria-label="Open the review queue"
            >
              <span id="prReviewsCount" class="chip-count reviews-count" hidden>0</span>
              <span id="prReviewsRunning" class="chip-count reviews-count is-running" hidden><svg class="reviews-spin" viewBox="0 0 16 16" aria-hidden="true"><path d="M12.7 4.1A6 6 0 1 0 14 8M10 4h3V1"/></svg><span id="prReviewsRunningCount">0</span></span>
              <span id="prReviewsFailed" class="chip-count reviews-count is-failed" hidden>!0</span>
              <span id="prReviewsPreview" class="chip-latest reviews-preview" hidden></span>
            </button>
            <button
              id="prReviewsDnd"
              class="notif-dnd-toggle"
              type="button"
              aria-pressed="false"
              aria-disabled="false"
              title="Turn on Do Not Disturb for Reviews"
              aria-label="Turn on Do Not Disturb for Reviews"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
                <path class="notif-dnd-slash" d="M4 4l16 16" />
              </svg>
            </button>
            <section
              id="prReviewsDropdown"
              class="chip-dropdown reviews-dropdown"
              role="dialog"
              aria-label="Review queue"
              tabindex="-1"
              hidden
            ></section>
          </div>`;

// slot:pr-reviews-page, in .app-shell after the Linear Inbox: the Reviews page
// (legacy/reviews-page.js builds it).
export const page = html`<section id="reviewsView" class="reviews-view" hidden tabindex="-1" aria-label="Reviews"></section>`;

// slot:pr-reviews-settings, in .app-shell before the Settings page: the Reviews
// settings, a workspace-config style modal. legacy/reviews-settings.js builds
// the form body from the snapshot; keys arrive via the router.
export const settingsModal = html`<div id="reviewsSettings" class="workspace-config reviews-settings" hidden>
        <section id="reviewsSettingsPanel" class="workspace-config-panel reviews-settings-panel" role="dialog" aria-modal="true" aria-labelledby="reviewsSettingsTitle" tabindex="-1">
          <div class="workspace-config-header">
            <span class="reviews-settings-heading">
              <svg class="reviews-glyph" viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><circle cx="5" cy="4" r="2"/><circle cx="5" cy="16" r="2"/><circle cx="15" cy="16" r="2"/><path d="M5 6v8m10 0V8a4 4 0 0 0-4-4H9m2-2L9 4l2 2"/></svg>
              <span id="reviewsSettingsTitle" class="workspace-config-title">Reviews settings</span>
            </span>
            <button id="reviewsSettingsClose" class="workspace-config-close" type="button" aria-label="Close" title="Close (esc)">✕</button>
          </div>
          <form id="reviewsSettingsForm" class="workspace-config-body reviews-settings-body" novalidate></form>
          <div class="workspace-config-hint reviews-settings-foot">
            <span id="reviewsSettingsError" class="reviews-settings-error" role="alert" hidden></span>
            <span class="reviews-settings-keys">esc to close · ⏎ saves</span>
            <button id="reviewsSettingsCancel" class="reviews-btn" type="button">Cancel</button>
            <button id="reviewsSettingsSave" class="reviews-btn is-primary" type="submit" form="reviewsSettingsForm">Save</button>
          </div>
        </section>
      </div>`;
