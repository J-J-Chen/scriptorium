// plugins/slack/client/markup.js — the slack plugin's page markup (phase 4
// increment 4.28b; public/index.html held it, hidden, until then): one static
// template per `<!-- slot:<name> -->` comment index.html keeps where the block
// sat, moved verbatim (ids, classes, attributes and text unchanged), so the
// nodes land in the same place among the same siblings. activate() renders
// each at its slot (core/html.js renderSlot) before it imports the legacy
// modules, which read these elements when they load. With the plugin off none
// of it is in the page. No interpolation: a backtick, a backslash or a "${"
// in a block would change it.
import { html } from "/js/core/html.js";

// slack-page-title: the top bar's Messages title (beside the workspace tabs).
export const pageTitle = html`<div id="slackMessagesPageTitle" class="slack-messages-page-title" hidden>
          Messages
        </div>`;

// slack-service-nav: the Slack group of the service header (#serviceNavigation).
export const serviceNav = html`<div id="slackServiceNavigation" class="service-navigation-group" hidden>
            <button id="slackMessagesToggle" class="service-nav-tab" type="button" title="Slack messages (m)" aria-label="Open Slack messages" aria-pressed="false">Messages</button>
            <!-- Ask Slack: the slack plugin's askSlack feature (3.21); hidden until its client shows it. -->
            <button id="slackSearchToggle" class="service-nav-tab" type="button" title="Ask Slack (?)" aria-label="Ask Slack" aria-pressed="false" hidden>Ask Slack</button>
            <button id="slackUpdatesToggle" class="service-nav-tab" type="button" title="Slack notifications and connection settings" aria-haspopup="true" aria-expanded="false">Updates</button>
            <button id="slackSearchReturn" class="service-return" type="button" title="Back to answer" hidden>← Back to answer</button>
          </div>`;

// slack-chip: the top-bar chip (after Linear's, before Reviews').
export const chip = html`<div id="slackWidget" class="chip slack-widget" hidden>
            <button id="slackServiceToggle" class="chip-toggle service-toggle slack-toggle" type="button" aria-label="Open Slack" aria-pressed="false" title="Open Slack">
              <svg
                class="chip-glyph slack-glyph"
                viewBox="0 0 24 24"
                width="14"
                height="14"
                aria-hidden="true"
              >
                <path
                  fill="currentColor"
                  d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"
                />
              </svg>
            </button>
            <button
              id="slackToggle"
              class="chip-toggle slack-toggle"
              type="button"
              aria-haspopup="true"
              aria-expanded="false"
              title="Slack notifications"
              aria-label="Slack notifications"
            >
              <span id="slackCount" class="chip-count slack-count">0</span>
              <span id="slackDirect" class="slack-direct" hidden></span>
              <span id="slackLatest" class="chip-latest"></span>
              <span id="slackConnect" class="chip-connect-label">Connect</span>
            </button>
            <button
              id="slackDnd"
              class="notif-dnd-toggle"
              type="button"
              aria-pressed="false"
              aria-disabled="false"
              title="Turn on Do Not Disturb for Slack"
              aria-label="Turn on Do Not Disturb for Slack"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
                <path class="notif-dnd-slash" d="M4 4l16 16" />
              </svg>
            </button>
            <button
              id="slackClear"
              class="chip-clear"
              type="button"
              title="Clear all notifications"
              aria-label="Clear all Slack notifications"
            >
              ✕
            </button>
            <div
              id="slackDropdown"
              class="chip-dropdown slack-dropdown"
              hidden
              role="menu"
              aria-label="Slack notifications"
            ></div>
          </div>`;

// slack-pages: the Ask Slack page, then the Messages page.
export const pages = html`<section id="slackSearchView" class="slack-search-view" hidden aria-label="Ask Slack">
        <header class="slack-search-heading"><div><h1>Ask Slack</h1><p>Answers from your conversations, with the messages to back them up.</p></div><div class="slack-search-heading-actions"><span id="slackSearchCodex">Uses your Codex login</span><button id="slackSearchHistory" type="button" aria-expanded="false" aria-controls="slackSearchHistoryPanel">History</button><button id="slackSearchBack" type="button">← Back</button></div></header>
        <section id="slackSearchHistoryPanel" class="slack-search-history" hidden aria-label="Recent questions"></section>
        <form id="slackSearchForm" role="search">
          <div class="slack-search-query"><input id="slackSearchQuery" type="search" autocomplete="off" maxlength="4000" aria-label="Ask Slack" placeholder="Ask a question or find a conversation you remember…"><button id="slackSearchSubmit" type="submit">Ask Slack</button><button id="slackSearchCancel" type="button" hidden>Cancel</button></div>
          <div class="slack-search-filters"><div class="slack-search-filter-fields"><label>Channel<input id="slackSearchChannel" list="slackSearchChannels" placeholder="Filter by channel" title="Optional channel filter. Leave empty to include all available conversation types." autocomplete="off"><datalist id="slackSearchChannels"></datalist></label><label>From<input id="slackSearchFrom" list="slackSearchPeople" placeholder="Anyone" autocomplete="off"><datalist id="slackSearchPeople"></datalist></label><label>When<select id="slackSearchDate"><option value="all">Any time</option><option value="7">Past 7 days</option><option value="30">Past 30 days</option><option value="custom">Custom dates</option></select></label><span id="slackSearchCustomDates" class="slack-search-custom-dates" hidden><label>After<input id="slackSearchAfter" type="date"></label><label>Before<input id="slackSearchBefore" type="date"></label></span><button id="slackSearchClearFilters" type="button">Clear</button></div><span id="slackSearchCoverage">Checking search coverage…</span></div>
        </form>
        <details id="slackSearchSetup" class="slack-search-setup" hidden><summary></summary><p></p></details>
        <div id="slackSearchPrior" class="slack-search-prior" hidden></div>
        <div id="slackSearchNotice" class="slack-search-notice" role="status" hidden></div>
        <section class="slack-search-content">
          <section class="slack-search-main"><div class="slack-search-toolbar"><div class="slack-search-tabs" role="tablist" aria-label="Answer or messages"><button id="slackSearchAnswerTab" type="button" role="tab" aria-controls="slackSearchAnswer" aria-selected="true">Answer</button><button id="slackSearchMessagesTab" type="button" role="tab" aria-controls="slackSearchMessagePanel" aria-selected="false">Messages <span id="slackSearchCount">0</span></button></div><span id="slackSearchProgress" role="status"></span></div>
            <div id="slackSearchAnswer" class="slack-search-answer" role="tabpanel" aria-labelledby="slackSearchAnswerTab"></div>
            <div id="slackSearchMessagePanel" class="slack-search-message-panel" role="tabpanel" aria-labelledby="slackSearchMessagesTab" hidden><header><strong id="slackSearchMatchCount">0 matches loaded</strong><span>Most relevant first</span></header><div id="slackSearchResults" tabindex="-1" aria-label="Matching messages"></div><button id="slackSearchMore" class="slack-search-action" type="button" hidden>Load more messages</button></div>
            <form id="slackSearchFollowupForm" class="slack-search-followup" hidden><label for="slackSearchFollowup">Continue this conversation</label><div><input id="slackSearchFollowup" placeholder="Ask a follow-up…" maxlength="4000" autocomplete="off"><button id="slackSearchFollowupSubmit" type="submit" aria-label="Send follow-up">↑</button></div><small>Follow-ups search Slack with this question as context.</small></form>
          </section>
          <aside id="slackSearchContext" class="slack-search-context" aria-label="Source messages and conversation context"></aside>
        </section>
        <footer class="slack-search-footer"><span>Previewing sources does not mark messages read.</span><span>Slack retrieval · Codex answers</span></footer><div id="slackSearchLive" class="visually-hidden" role="status" aria-live="polite"></div>
      </section>

      <section id="slackMessagesView" class="slack-messages-view" hidden aria-label="Slack messages">
        <aside id="slackMessagesNavigation" class="slack-messages-navigation" tabindex="-1" aria-label="Message destinations">
          <section class="slack-messages-nav-box is-pinned" data-message-box="pinned">
            <header class="slack-messages-nav-header">
              <span class="slack-messages-nav-glyph" aria-hidden="true">⌖</span>
              <span>PINNED</span>
              <span class="slack-messages-nav-count" data-message-count="pinned"></span>
            </header>
            <div class="slack-messages-nav-list" data-message-list="pinned" role="listbox" aria-label="Pinned Slack destinations"></div>
          </section>
          <section class="slack-messages-nav-box is-wake" data-message-box="wake">
            <header class="slack-messages-nav-header">
              <span class="slack-messages-nav-glyph" aria-hidden="true">◉</span>
              <span>WAKE</span>
              <span class="slack-messages-nav-count" data-message-count="wake"></span>
            </header>
            <div class="slack-messages-nav-list" data-message-list="wake" role="listbox" aria-label="Wake Slack destinations"></div>
          </section>
          <section class="slack-messages-nav-box is-all" data-message-box="all">
            <header class="slack-messages-nav-header">
              <span class="slack-messages-nav-glyph" aria-hidden="true">#</span>
              <span>ALL</span>
              <span class="slack-messages-nav-count" data-message-count="all"></span>
              <button class="slack-messages-nav-refresh" id="slackMessagesConversationsRefresh" type="button" title="Refresh conversations" aria-label="Refresh conversations">↻</button>
            </header>
            <div class="slack-messages-nav-list" data-message-list="all" role="listbox" aria-label="All Slack destinations"></div>
          </section>
        </aside>

        <div class="slack-messages-column-divider" aria-hidden="true"><span>⋮</span></div>

        <section class="slack-messages-window-layout" aria-label="Open message windows">
          <div id="slackMessagesMaster" class="slack-messages-master" aria-label="Master message window"></div>
          <div class="slack-messages-window-divider" aria-hidden="true"><span>⋮</span></div>
          <div id="slackMessagesPeers" class="slack-messages-peers" aria-label="Peer message windows"></div>
        </section>
        <div
          id="slackMessagesLive"
          class="visually-hidden"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        ></div>
      </section>`;

// slack-overlays: Messages' search overlay, its Wake dialog and its image lightbox.
export const overlays = html`<div id="slackMessagesSearchOverlay" class="search-overlay slack-messages-search-overlay" hidden>
        <section class="search-panel" role="dialog" aria-label="Search Slack" aria-modal="true">
          <div class="search-fields slack-messages-search-fields">
            <label>
              <span>Search channels and messages</span>
              <input
                id="slackMessagesSearchInput"
                type="search"
                placeholder="Channel, person, or words from a message"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
          </div>
          <div id="slackMessagesSearchResults" class="search-results" role="listbox"></div>
        </section>
      </div>

      <div id="slackMessageWakeDialog" class="search-overlay slack-message-wake-dialog" hidden>
        <form
          id="slackMessageWakeForm"
          class="slack-message-wake-panel"
          role="dialog"
          aria-modal="true"
          aria-labelledby="slackMessageWakeTitle"
        >
          <div class="slack-message-wake-heading" id="slackMessageWakeTitle">Name this Wake</div>
          <label class="slack-message-wake-field" for="slackMessageWakeName">
            <span>Wake name</span>
            <input
              id="slackMessageWakeName"
              type="text"
              maxlength="240"
              autocomplete="off"
              spellcheck="true"
            />
          </label>
          <label
            id="slackMessageWakeSleepField"
            class="slack-message-wake-field"
            for="slackMessageWakeSleep"
            hidden
          >
            <span>Sleep until</span>
            <input
              id="slackMessageWakeSleep"
              type="text"
              placeholder="e.g. 2h, 1d, or 8/14"
              autocomplete="off"
              spellcheck="false"
            />
          </label>
          <div class="slack-message-wake-actions">
            <button id="slackMessageWakeCancel" type="button">Cancel</button>
            <button id="slackMessageWakeSubmit" class="is-primary" type="submit">Wake</button>
          </div>
        </form>
      </div>

      <div
        id="slackMessageImageLightbox"
        class="image-lightbox slack-message-image-lightbox"
        role="dialog"
        aria-modal="true"
        aria-labelledby="slackMessageLightboxCaption"
        hidden
      >
        <button
          id="slackMessageLightboxClose"
          class="slack-message-lightbox-close"
          type="button"
          title="Close image preview"
          aria-label="Close image preview"
        >
          ×
        </button>
        <figure class="slack-message-lightbox-figure">
          <img id="slackMessageLightboxImage" alt="" />
          <figcaption id="slackMessageLightboxCaption"></figcaption>
        </figure>
      </div>`;
