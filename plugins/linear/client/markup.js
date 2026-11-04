// plugins/linear/client/markup.js — the linear plugin's page markup (phase 4
// increment 4.28b), moved verbatim out of public/index.html: one static
// template (no bindings) per slot, which activate() renders at its
// `<!-- slot:<name> -->` comment (core/html.js renderSlot) where index.html had
// the block, so ids, classes, order and the whitespace between elements stay as
// they were. The legacy modules read it at module evaluation, so it renders
// before they load; with the plugin off none of it is in the page. Its CSS
// is the plugin's styles.css. Keep it free of backslashes, backticks and "${":
// a template literal would cook them.
import { html } from "/js/core/html.js";

// slot:linear-page-titles: the top bar's titles for Plan and the Inbox, after
// Messages'.
export const pageTitles = html`<div id="linearPlanPageTitle" class="slack-messages-page-title" hidden>
          Plan
        </div>
        <div id="linearInboxPageTitle" class="slack-messages-page-title" hidden>
          Linear
        </div>`;

// slot:linear-service-nav: the service header's Linear group (Inbox, Plan),
// between Slack's and Reviews'.
export const serviceNav = html`<div id="linearServiceNavigation" class="service-navigation-group" hidden>
            <button id="linearInboxToggle" class="service-nav-tab" type="button" title="Inbox (a)" aria-label="Open Linear inbox" aria-pressed="false">Inbox</button>
            <button id="linearPlanToggle" class="service-nav-tab" type="button" title="Plan (z)" aria-label="Open Plan" aria-pressed="false">Plan</button>
          </div>`;

// slot:linear-chip: the top-bar chip, between Gmail's and Slack's; hidden until
// the poll starts with Linear on.
export const chip = html`<div id="linearWidget" class="chip linear-widget" hidden>
            <button id="linearServiceToggle" class="chip-toggle service-toggle" type="button" aria-label="Open Linear" aria-pressed="false" title="Open Linear">
              <svg
                class="chip-glyph"
                viewBox="0 0 100 100"
                width="14"
                height="14"
                aria-hidden="true"
              >
                <path
                  fill="currentColor"
                  d="M1.2 61.5a1.5 1.5 0 0 1 2.5-.8l33.6 33.6a1.5 1.5 0 0 1-.8 2.5C18.6 92.6 7.4 81.4 1.2 61.5ZM.04 45.7a1.5 1.5 0 0 0 .44 1.2l52.6 52.6a1.5 1.5 0 0 0 1.2.44 49 49 0 0 0 6.6-1.06 1.5 1.5 0 0 0 .73-2.52L3.62 38.34a1.5 1.5 0 0 0-2.52.73A49 49 0 0 0 .04 45.7ZM6.1 27.2a1.5 1.5 0 0 0 .32 1.64l64.7 64.7a1.5 1.5 0 0 0 1.64.32c1.6-.7 3.16-1.48 4.66-2.34a1.5 1.5 0 0 0 .3-2.37L10.8 22.2a1.5 1.5 0 0 0-2.37.3c-.86 1.5-1.64 3.06-2.34 4.7ZM16.7 13.5a1.5 1.5 0 0 1 .12-2L18.84 9.5a1.5 1.5 0 0 1 2 .12L91.5 80.3a1.5 1.5 0 0 1-.12 2 50 50 0 0 1-7.34 6.36 1.5 1.5 0 0 1-1.92-.16L13.66 19.6a1.5 1.5 0 0 1-.16-1.92 50 50 0 0 1 3.2-4.2ZM27.1 5.7a1.5 1.5 0 0 1 1.7-.3A50 50 0 0 1 94.6 71.2a1.5 1.5 0 0 1-.3 1.7L27.1 5.7Z"
                />
              </svg>
            </button>
            <button
              id="linearToggle"
              class="chip-toggle"
              type="button"
              aria-haspopup="true"
              aria-expanded="false"
              title="Linear inbox (a)"
              aria-label="Open Linear inbox"
            >
              <span id="linearCount" class="chip-count">0</span>
              <span id="linearLatest" class="chip-latest"></span>
              <span id="linearConnect" class="chip-connect-label">Connect</span>
            </button>
            <button
              id="linearDnd"
              class="notif-dnd-toggle"
              type="button"
              aria-pressed="false"
              aria-disabled="false"
              title="Turn on Do Not Disturb for Linear"
              aria-label="Turn on Do Not Disturb for Linear"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" />
                <path class="notif-dnd-slash" d="M4 4l16 16" />
              </svg>
            </button>
            <button
              id="linearClear"
              class="chip-clear"
              type="button"
              title="Clear all notifications"
              aria-label="Clear all Linear notifications"
            >
              ✕
            </button>
            <div
              id="linearDropdown"
              class="chip-dropdown"
              hidden
              role="menu"
              aria-label="Linear notifications"
            ></div>
          </div>`;

// slot:linear-pages: the Plan (z) and Inbox (a) pages, after Messages' and
// before Reviews'.
export const pages = html`<section id="linearPlanView" class="linear-plan-view plan-view is-path" hidden tabindex="-1" aria-label="Plan" data-focus-group="next">
        <aside class="plan-sidebar">
          <section class="plan-box is-next">
            <header class="plan-box-head">
              <span>NEXT</span>
              <span class="plan-box-count" data-plan-count="next">0</span>
              <span class="plan-focus-hint" aria-hidden="true">j k</span>
              <button class="plan-refresh" data-plan-refresh type="button" title="Refresh" aria-label="Refresh Plan">↻</button>
            </header>
            <div class="plan-box-body" data-plan-list="next"></div>
          </section>
          <section class="plan-box is-projects">
            <header class="plan-box-head">
              <span>PROJECTS</span>
              <span class="plan-box-count" data-plan-count="projects">0</span>
              <span class="plan-focus-hint" aria-hidden="true">j k</span>
            </header>
            <div class="plan-box-body" data-plan-list="projects"></div>
          </section>
          <section class="plan-box is-ready">
            <header class="plan-box-head">
              <span>READY</span>
              <span class="plan-box-count" data-plan-count="ready">0</span>
              <span class="plan-focus-hint" aria-hidden="true">j k</span>
            </header>
            <div class="plan-box-body" data-plan-list="ready"></div>
          </section>
        </aside>
        <div class="plan-column-divider" aria-hidden="true"><span>⋮</span></div>
        <div class="plan-path-stage">
          <div id="linearPlanPath" class="plan-map"></div>
        </div>
        <div id="linearPlanIssue" class="plan-issue-overlay" hidden>
          <div
            id="linearPlanIssuePool"
            class="plan-issue-pool"
            role="dialog"
            aria-modal="true"
            aria-labelledby="linearPlanIssueTitle"
          >
            <div id="linearPlanIssueMaster" class="plan-issue-master"></div>
            <div id="linearPlanIssueDivider" class="plan-issue-pool-divider" hidden aria-hidden="true"><span>⋮</span></div>
            <div id="linearPlanIssueStack" class="plan-issue-stack" hidden></div>
          </div>
        </div>
        <div
          id="linearPlanLive"
          class="visually-hidden"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        ></div>
      </section>

      <section id="linearInboxView" class="linear-inbox-view plan-view" hidden tabindex="-1" aria-label="Linear inbox" data-focus-group="unread">
        <aside class="inbox-sidebar">
          <section class="plan-box inbox-box is-unread" data-inbox-box="unread">
            <header class="plan-box-head">
              <span>UNREAD</span>
              <span class="plan-box-count" data-inbox-count="unread">0</span>
              <span class="plan-focus-hint" aria-hidden="true">j k</span>
              <button class="plan-refresh" data-inbox-refresh type="button" title="Refresh" aria-label="Refresh Linear inbox">↻</button>
            </header>
            <div class="plan-box-body inbox-list" data-inbox-list="unread" role="listbox" aria-label="Unread Linear notifications"></div>
          </section>
          <section class="plan-box inbox-box is-all" data-inbox-box="all">
            <header class="plan-box-head">
              <span>ALL</span>
              <span class="plan-box-count" data-inbox-count="all">0</span>
              <span class="plan-focus-hint" aria-hidden="true">j k</span>
            </header>
            <div class="plan-box-body inbox-list" data-inbox-list="all" role="listbox" aria-label="Linear inbox history"></div>
          </section>
        </aside>
        <div class="plan-column-divider" aria-hidden="true"><span>⋮</span></div>
        <div id="linearInboxDetail" class="inbox-detail" aria-label="Notification detail"></div>
        <div
          id="linearInboxLive"
          class="visually-hidden"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        ></div>
      </section>`;

// slot:linear-search: the Inbox's and Plan's search overlays, before Messages'.
export const searchOverlays = html`<div id="linearInboxSearchOverlay" class="search-overlay linear-inbox-search-overlay" hidden>
        <section class="search-panel" role="dialog" aria-label="Search Linear inbox" aria-modal="true">
          <div class="search-fields linear-inbox-search-fields">
            <label>
              <span>Search inbox history</span>
              <input
                id="linearInboxSearchInput"
                type="search"
                placeholder="ABC-123, mention, assignee, comment"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
          </div>
          <div id="linearInboxSearchResults" class="search-results" role="listbox"></div>
        </section>
      </div>

      <div id="linearPlanSearchOverlay" class="search-overlay linear-plan-search-overlay" hidden>
        <section class="search-panel" role="dialog" aria-label="Search Plan" aria-modal="true">
          <div class="search-fields linear-plan-search-fields">
            <label>
              <span>Search tickets and projects</span>
              <input
                id="linearPlanSearchInput"
                type="search"
                placeholder="ABC-123, ready, project name, assignee"
                autocomplete="off"
                spellcheck="false"
              />
            </label>
          </div>
          <div id="linearPlanSearchResults" class="search-results" role="listbox"></div>
        </section>
      </div>`;
