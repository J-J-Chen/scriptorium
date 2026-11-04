# Slack messages frontend design

> **Status:** built · **Last verified:** 2026-11-02 ·
> **Owner section:** `public/js/CLAUDE.md` → `slack-messages` ·
> **Deltas:** newest first. Implemented and mock-browser validated; the first
> frontend slice shipped 2026-07-14, and the features it originally deferred (the
> Wake bridge and live timeline updates) have since landed. Changelog:
> - **2026-11-02** — the modules moved to `plugins/slack/client/legacy/` (4.28b,
>   names kept; the text and emoji-picker leaves stay in `public/js/`) and the
>   page markup to `plugins/slack/client/markup.js`, which `activate` renders at
>   `public/index.html`'s `slack-*` slots before it imports the legacy tree.
> - **2026-10-31** — Messages loads through the slack plugin's client (phase 3
>   increment 3.21: `plugins/slack/client/index.js`, its `legacyModules`); the
>   WAKE bridges come from the host's `core.wake` service and WAKE's task
>   snapshot is replayed at `plugins:ready`. The live-edge refresh rides the push
>   stream, which opens with the notifications feature, or messages + realtime.
> - **2026-10-30** — The Notion opener is the notion plugin's (phase 3
>   increment 3.8: `plugins/notion/client/`, asked through the FE host's links
>   registry by `slack-message-render.js` `openLinkThroughPlugin`); with the
>   plugin off (its default) a Notion page link stays a plain new-tab link. The
>   2026-10-23 entry below names the old module.
> - **2026-10-29** — wording only: the 2026-09 split entry no longer cites a
>   private plan doc.
> - **2026-10-23** — A Notion page linked in message text (a shared message's
>   text too) opens the Notion desktop app: an unmodified click POSTs `{ url }`
>   to `/api/notion/open` (`public/js/notion-app-open.js`, page rule
>   `shared/notion-links.js`, docs/agents/integrations.md) and opens the https
>   URL in a new tab only when that answer is not ok. A modified or middle
>   click, a page-less Notion link and a lookalike host keep the browser's tab.
> - **2026-10-22** — A same-workspace permalink in message text (a shared
>   message's text too) and a shared message's source now open in Messages, not
>   the desktop app: a window beside the one clicked in, at that exact message,
>   with a search hit's 20-page walk and its "older than the history loaded
>   here" notice. A modified click keeps the permalink tab; a window whose
>   conversation is gone or unreadable offers `Open in Slack ↗` (app-first).
> - **2026-10-22** — "Open in Slack" opens the Slack desktop app: each
>   message's link, the thread header's `Slack ↗`, a file card, the
>   older-history notice, the widget's Open Slack and Ask Slack's source link (a
>   shared message's source and permalinks in message text did too, until the
>   delta above). An unmodified
>   click POSTs its target to `/api/slack/open` (the server builds the slack://
>   link) and opens the https permalink only when that answer is not ok. Links
>   keep their https href, so a modified click and Copy link still get the
>   permalink; the widget's hidden slack:// iframe and 700ms web race are gone.
> - **2026-10-12** — `/` also searches message text. Destinations still match
>   per keystroke; once typing pauses (700ms, 3+ characters; Enter with nothing
>   listed searches at once) a Messages section lists server hits, and the best
>   six destinations stay above it. `Enter` opens a hit at its exact message
>   (a reply in its thread, anything else in its channel) through the pending
>   target walk, capped at 20 older pages for a search hit (notifications keep
>   100); past the cap the window says the message is older than the loaded
>   history and offers it in Slack (the next open in that window drops the
>   notice; it never covers a pending write's Retry refresh, and the given-up
>   ts is not kept for the next cold open). `Shift+Enter` opens it below the
>   remembered window. DOM focus never leaves the input; Tab moves the
>   selection. A reply opened mid-thread cannot move Slack's thread cursor
>   back: `getThread` seeds the mark backstop from a subscribed root's
>   `last_read`. A channel mark that answers `not_in_channel` (a public channel
>   never joined) is a quiet no-op.
> - **2026-09-24** — reader input cancels an unfinished exact-message history
>   search without acknowledging its unseen target. Older-page responses preserve
>   the reader's current position, including scrolling during the request.
> - **2026-09-24** — opening any destination resolves its exact conversation
>   metadata independently of history; names survive first-page list refreshes.
>   Destination search loads remaining conversation pages (up to 20 per opening,
>   with an explicit continuation), updates results as pages arrive, and stops
>   fetching when closed. Threads remain limited to discovered destinations.
> - **2026-07-16** — file uploads.
> - **2026-07-29** — channel wake plus thread/message wake — the Wake bridge is live.
> - **2026-07-30** — thread follow.
> - **2026-08-06** — live-edge timeline refresh over the notification SSE.
> - emoji picker for reactions and the composer, including custom emoji.
> - **2026-09** — the ~8.4k-line `slack-messages.js` monolith was split into flat
>   `public/js/slack-*.js` modules. The facade `slack-messages.js`
>   composes: `slack-messages-{state,refs,dom,runtime,metadata,timeline,activity,
>   window,nav,search,keys,wake,api,model}.js`, `slack-message-{text,render,
>   attachments}.js`, `slack-directory.js`, `slack-channel-levels.js`,
>   `slack-composer.js`, `slack-read-sync.js`, `slack-thread-follow.js`,
>   `slack-reaction-tooltip.js`, `slack-emoji-picker{,-model}.js`,
>   `slack-level-menu.js`, and `slack-notify-levels.js`. Each module owns its
>   module-level state and exposes one `reset*()` the facade's
>   `clearSlackIdentityRuntime` calls; `slack-directory.js` and
>   `slack-channel-levels.js` are shared with the top-bar widget (`widgets/slack.js`).
> This document is the durable source of truth for the Slack message UI. Read it
> with [SLACK-MESSAGES-HANDOFF.md](SLACK-MESSAGES-HANDOFF.md), which owns the
> backend contract and operational invariants.
>
> **File-preview update — 2026-07-15:** Existing Slack-uploaded files now render
> inside their message as lazy inline thumbnails or compact generic file cards.
> Private media uses the identity-bound local proxy defined in the backend
> handoff; rich blocks and external link previews remain out of scope. Outgoing
> composer file sends were added on 2026-07-16 and are specified below. Inline
> image previews now open a local enlarged view, preserve the decoded bitmap's
> real aspect ratio, and leave Slack navigation to an explicit message action.

![Approved Slack messages layout](../slack-messages-frontend-mock.png)

The image is a spatial reference, not a pixel specification. The written design
below overrides two artifacts still visible in the mock:

- do **not** show `Press i to enter INSERT` or other mode tutorial copy; and
- every message window, including compact stacked thread windows, can reply.

Minor alignment in the image is not normative. Build the real layout from shared
pane, window-header, timeline, and composer primitives.

## Product intent

The message UI should feel like a native Report Viewer workspace, not a Slack
clone or a separate inbox application. It combines three prioritized navigation
collections with the existing master-plus-stack window grammar:

- **Pinned** channels and threads;
- **Wake** channels and threads;
- **All** accessible conversations plus lazily discovered Slack-subscribed threads; and
- a master message window plus a vertical stack of peer message windows.

The UI remains dense, desktop-first, and keyboard-driven. Slack branding, chat
bubbles, card-heavy layouts, and persistent shortcut tutorials are out of scope.

## Locked layout

### Application chrome

- Keep a slim Report Viewer top bar with a quiet `Messages` page title.
- Do not add workspace-style tabs to the message view.
- Do not add a bottom status, mode, or keyboard-help bar.
- Search may be exposed from the global chrome and by `/`; it does not need a
  permanent input in the left pane.

### Left navigation

The left column is roughly 28% of the content width. It contains three separate
bordered boxes stacked with a small consistent gap:

1. `PINNED`
2. `WAKE`
3. `ALL`

There is no outer `Messages`/`Sources` bounding box around these boxes. Each box
has a compact header and dense rows. A row represents a destination, not a
cached message body:

```js
{
  conversationId,
  threadTs: null | "1710000000.000100"
}
```

A channel row has `threadTs: null`; a thread row carries its root timestamp.
Titles, previews, timestamps, and badges are display metadata resolved from the
current lazy read. They are not a reason to persist Slack message text.

Recommended accent vocabulary follows the current app:

- Pinned: peach;
- Wake: mauve;
- All: neutral surface/subtext;
- current Normal-mode focus: blue; and
- remembered selection in the unfocused group: Catppuccin Overlay/Subtext gray,
  such as `#7f849c` or `#9399b2`.

The remembered outline must be visibly different from active focus. It answers
“where will Tab return me?” without suggesting that both groups own the keyboard.

### Message windows

The space to the right of navigation uses the existing window geometry:

- a large master window in the center (about 48% of total content width); and
- a narrower right column (about 24%) containing peer windows stacked vertically.

There is no outer `Windows` group frame or header. Every message surface is an
individual peer window with the same basic anatomy:

1. compact technical header;
2. channel/thread identity and small window controls;
3. independently scrollable chronological timeline; and
4. its own reply composer.

Thread headers include a safe HTTPS `Slack ↗` permalink control so the user can
manage Slack's native Follow/Unfollow state. Channel windows do not show this
thread-only control.

The master uses the full center height. Stacked peers divide the right column
vertically and remain independently scrollable. There is no dotted insertion
marker; insertion order is expressed by the resulting window placement.

Both a channel timeline and a thread may occupy the master or any peer slot.
Every slot supports reply. A compact peer does not become read-only merely
because it is small.

Every ordinary message action row places a safe `Open in Slack ↗` permalink
immediately beside `Reply`. The path targets that exact message and retains its
root thread context when applicable. A plain click on it (or on the thread
header's `Slack ↗`) opens the desktop app at that target, the permalink tab being
the fallback (`plugins/slack/client/legacy/slack-app-open.js`).

A permalink into this workspace inside a message (its text, a shared message's
text or source) is a link within the reader instead: a plain click opens that
conversation or thread as a peer beside the window it was clicked in, walking to
the exact message like a search hit (at most 20 older pages, then the "older
than the history loaded here" notice with `Open in Slack ↗`). A modified click,
another workspace's link and any other non-Slack link (a Notion page aside, see
the 2026-10-23 delta) keep the browser's new tab. When the reader cannot read
the conversation, the window says so and offers `Open in Slack ↗`.

### Attached files

- Render attached files after the message text/truncation notice and before its
  thread summary and reaction/reply actions.
- An available raster or Slack-generated thumbnail appears inline above a
  persistent metadata card. Activating the thumbnail opens a local modal-sized
  preview; it does not navigate to Slack. The card remains when image loading
  fails and may retain its validated Slack file permalink.
- When verified status says the connected token lacks `files:read`, suppress
  the doomed image request and show an explicit reinstall/reconnect notice;
  do not describe that authorization failure as a missing file.
- Generic files show a dense name/type/size card and, when Slack supplied one,
  a bounded plain-text snippet. A validated Slack permalink opens the file in
  the desktop app (a new tab of the permalink on a modified click or as the
  fallback); raw private, thumbnail, download, and external URLs never enter the DOM.
- Use validated metadata only to reserve space before lazy loading. Once the
  preview decodes, its `naturalWidth`/`naturalHeight` become authoritative and
  are cached for later renders so rotated/portrait media stays fully contained
  without breaking timeline pagination scroll restoration. Master and peer
  windows use the same component with tighter peer height limits.
- Preview source URLs are same-origin and include the current opaque
  `status.mediaKey` solely to partition the short private browser cache across
  Slack credential changes. A server-only persisted salt keeps that partition
  stable across process restarts for the same credential. Fresh preview bytes
  remain reusable during the five-minute cache window; if the browser
  revalidates, the proxy forwards the prior validated media `ETag` only to the
  allowed Slack host. An authoritative `304` transfers no image payload;
  changed bytes return a new representation and validator, and a missing
  validator safely falls back to fetching the body. The URL contains neither
  the OAuth token nor a direct token fingerprint.
- In Normal mode, `Enter` on a selected message with an existing thread opens
  that thread. Otherwise, `Enter` on the focused message-window container moves
  DOM focus to its first file preview/card control. `Enter` enlarges a preview
  or uses a linked card's native action. Inline message links never take over
  this locked `Enter` behavior: `Command+Enter`/`Control+Enter` moves focus to
  the selected row's first inline link or file control. `Tab`/`Shift+Tab` then
  roves across every visible inline link and file control and swaps focus groups
  at either boundary. Message-level motion returns focus to the window container
  so the next `Enter` acts on the newly selected message, not a stale control.

### Reply composer

- Every message window owns a composer anchored to its bottom edge.
- Normal mode leaves the composer inactive.
- `i` activates the focused window's composer and enters **Insert mode**.
- `Escape` leaves Insert mode and returns to Normal mode.
- Do not call the mode `Edit`.
- Do not show mode instructions such as `Press i to enter INSERT` inside the
  composer. A neutral reply placeholder is acceptable, but tutorial copy is not.
- A channel composer posts a root message. A thread composer posts with that
  window's root `threadTs`.
- `Enter` in the composer sends, exactly as in Slack; `Shift+Enter` opens a new
  line. `Command+Enter`/`Control+Enter` also sends, and it is the only send chord
  while an attachment control rather than the textarea holds focus, where bare
  `Enter` is that button's own activation. Text-local gestures that consume
  `Enter` at the textarea — accepting a mention candidate, or a `Shift+Enter`
  list edit — keep it.
- The composer grows with its draft rather than scrolling inside one row, to a
  ceiling of about ten visible lines in a master window and fewer in a compact
  peer, and returns to its resting height once the draft is sent or cleared.
  The cap is CSS (`max-height`), so a long draft can never squeeze the timeline
  below its budget. Channel and thread composers behave identically.
- Each composer may hold one in-memory file. The draft becomes an optional
  mention-aware initial comment, so a selected file also enables a file-only
  send. Never create a separate text post for that comment. Pasting an image
  into the textarea stages the first clipboard image through this same path and
  replaces any pending file; text-only and non-image clipboard payloads keep
  their native paste behavior.
- Attach/Replace and Remove render a compact literal metadata strip. Only
  raster MIME types may use a local blob preview; revoke that URL on replace,
  remove, successful send, window close, and Slack identity reset.
- Reject empty files and files over the advertised 25 MiB local limit without
  replacing an already-valid selection. During upload, lock every composer
  control and expose `aria-busy`.
- A known or ambiguous failure retains both draft and file. Never retry the
  upload automatically or fabricate the file-share message locally; refresh
  the authoritative channel/thread and require a deliberate next action.
- `capabilities.fileUploads === false` must surface explicit `files:write`
  reinstall/reconnect guidance. It must not reuse the `files:read` preview flag
  or silently send only text while a blocked file remains selected.
- Every replyable message exposes a **Reply** action. It opens or reuses the
  message's thread window and focuses that window's composer in Insert mode;
  replying to a zero-reply root creates the thread on send. Replies and
  broadcast replies already inside a thread always resolve to their existing
  root, so the UI never attempts to create a nested Slack thread.

The focused composer/caret is sufficient to communicate Insert mode. The
implementation may reuse Report Viewer's existing pink input-focus treatment,
but it must not add a persistent mode bar just to label the state.

## Focus and keyboard model

There are exactly two logical focus groups even though the right side has two
visual columns:

- **navigation group:** Pinned, Wake, and All; and
- **window group:** master plus every stacked peer.

Each group remembers its last target. `Tab` swaps groups and restores the
destination group's remembered target. In particular, moving from navigation
back to windows must return to the last-focused peer when that peer was active;
it must not always reset to the master.

One nested-focus exception is entered explicitly with `Enter` on a message
window when the selected message does not have an existing thread: while a file
preview/card owns DOM focus, `Tab` and `Shift+Tab` move across the active
timeline's visible file controls. Moving past either end performs the normal
focus-group swap. An enlarged image owns `Escape`, which closes it and restores
focus to its thumbnail.

Insert mode has a second narrow exception for attachment controls:
`Shift+Tab` from the textarea reaches Attach/Replace and then Remove when it is
present; forward `Tab` returns through those controls to the textarea. Crossing
the attachment-control boundary performs the normal focus-group swap.

Inside a composer bullet row, `Tab` and `Shift+Tab` instead indent and outdent
the selected list rows. Typing `*` or `-` followed by Space starts a bullet;
`Shift+Enter` — the newline key, since plain Enter sends — continues the list,
and an empty item unwinds one level before exiting the list. These text-local
gestures take priority over attachment/group traversal only when a list edit
applies.

### Locked keys

| Key | Navigation group | Window group |
| --- | --- | --- |
| `Tab` | Focus the last-focused message window | Focus the last-focused navigation box/row |
| `J` / `K` | Select next/previous box (Pinned, Wake, All) | Select next/previous window in visual order (master, then peers) |
| `j` / `k` | Select next/previous channel or thread in the current box | Select the next/previous message and keep it centered when possible |
| `G` / `gg` | Select the last/first loaded destination in the current box | Select the last/first loaded message |
| `Enter` | Open the selected destination as master | Open the selected message's existing thread as master; otherwise focus the first attached-file control, where Enter enlarges a preview or activates a linked card |
| `Shift+Enter` | Open the selected destination directly below the remembered selected window | Open the selected message's existing thread directly below the remembered selected window |
| `Command+Enter` / `Control+Enter` | No alternate action | Focus the selected message's first inline link or file control; native Enter then activates it |
| `r` | No reaction action | Focus the selected message's first reaction; native Enter then adds or removes it |
| `d` | No close action | Close the focused window |
| `i` | Does not enter a navigation text mode | Enter Insert mode in the focused window's composer |
| `Escape` | Preserve normal navigation semantics | Leave Insert mode and return to Normal mode |
| `/` | Open search: fuzzy channel/thread names plus message text | Open the same search while in Normal mode |

`j`/`k` stays inside the current box; crossing Pinned/Wake/All is the job of
`J`/`K`. On the right, `J`/`K` changes the active window while `j`/`k` changes
the selected, outlined message inside that window. The selected message remains
centered except where the beginning or end of the loaded timeline prevents it.

### Opening and inserting windows

`Enter` on the left makes the selected destination the master. The existing
master becomes a peer according to the window manager's normal promote/swap
behavior. Keyboard opening transfers state and actual DOM focus to that opened
master immediately; `Tab` is not required.

`Shift+Enter` uses the remembered right-side target even though navigation
currently owns focus:

- if the remembered target is the master, insert at the top of the peer stack;
- if it is a peer, insert immediately after that peer; and
- focus the newly inserted window after opening it.

Both `Enter` and `Shift+Enter` therefore leave the keyboard in the newly opened
message window.

The same placement convention applies to an existing thread opened from the
selected message. A zero-reply message does not create or open an empty thread
from Normal mode; its explicit Reply action remains the way to start one.

After `d` closes a window, focus should move to the nearest surviving window.
If the master closes, the top peer becomes master, matching the existing window
manager's fallback behavior.

Implementation settled the remaining interaction choices as follows:

- a duplicate destination reuses its existing window and does not issue a
  duplicate read; `Enter` promotes that window to master, while `Shift+Enter`
  focuses it without reordering the peer stack;
- plain `Enter` sends the focused composer and `Shift+Enter` is the newline —
  outside a bullet row it opens a line, inside one it continues the list — with
  `Command+Enter`/`Control+Enter` kept as an equivalent send, including in
  compact peer composers;
- `Command+Shift+8` or `Control+Shift+8` toggles Slack-style bullets on the
  current or selected rows; and
- the top-bar `Messages` control and bare `m` open or close the view;
- channel notification levels change through their on-screen controls, with no
  direct keyboard mute shortcut; and
- bare `u` opens the OLDEST unread Slack notification here, from every surface
  but the requests page (where `u` keeps filing a bug). Reading a card
  retires it, so repeated presses walk the backlog in arrival order. The card
  list is the notification widget's (`widgets/slack.js`), routed through the same
  `slack:notification-open` event a card click uses; a covering overlay (the WAKE
  popup, the file picker) is closed first, and only once there is a card to
  visit.

These choices use normal controls and focus treatment; no persistent shortcut
help was added.

## Collection semantics and current gaps

The three boxes are product concepts, not three Slack API endpoints.

### Pinned

Pinned items are manually chosen local destinations. Persist only a canonical
channel/thread reference and UI ordering/focus metadata. Do not persist timeline
messages. Resolve names and thread context lazily from Slack when the item opens.

Pinned references are owned by identity-scoped browser `localStorage`. The
stored payload contains only canonical conversation/thread references, the
active box, per-box selected references, and a workspace/viewer identity marker.
Names, previews, timelines, drafts, and mutation state remain memory-only and
are discarded when the Slack identity cannot be verified.

### Wake

The Wake box is the destination view for Wake items that reference a Slack
channel or thread. The bridge is **implemented** (`slack-messages-wake.js`; the
in-view Wake dialog is `#slackMessageWakeDialog`, in `plugins/slack/client/markup.js`'s
`overlays`). It
uses a canonical reference compatible with:

```js
{ conversationId, threadTs?, ts? }
```

Channel wake watches a whole conversation for the next new top-level message;
thread/message wake watches an exact reply. Wake is never populated from legacy
Slack unread notifications, and a Wake row never claims those notifications track
an arbitrary thread.

### All

`GET /api/slack/messages/conversations` can enumerate accessible conversations,
but the backend intentionally does not scan every conversation to build a global
thread index. Therefore:

- All can list every paged conversation returned by the backend;
- a bounded, identity-scoped recent-thread feed probes roots already observed
  through Socket Mode. Participant/follow hints rank first and the rest of the
  probe budget is distributed across conversations, allowing followed threads
  outside the initially opened conversation to appear without letting one busy
  unrelated channel consume every probe;
- subscribed thread rows may be added when discovered through an already-loaded
  history, a Pinned/Wake reference, or a thread the user opened;
- only roots whose caller-relative Slack `subscribed` flag is true appear in
  All; unrelated/unfollowed threads remain directly openable and pinnable;
- subscribed discovered threads are interleaved immediately after their parent
  conversation; sibling threads and destination families with known Slack
  activity sort newest-first, while unknown-activity conversations retain their
  stable paginated order. The visible navigation-row anchor is preserved if
  insertion or reordering happens above a scrolled viewport; and
- channel-visible activity learned from successful history reads, root posts,
  Socket Mode events, and notification history pages already fetched for unread
  reconstruction is retained in a bounded identity-scoped timestamp index.
  Closing a window therefore cannot erase its known time or change its position.
  Ordinary thread replies update only their thread; broadcast replies update
  both the thread and channel timeline; and
- the frontend must not background-fetch every channel merely to discover all
  threads.

If “every thread in the workspace” becomes a strict product requirement, it
needs a separate paginated/indexing design rather than violating lazy reads.
`search.messages` is not an authoritative substitute: Slack search is affected
by the viewer's search exclusions, may collapse nearby matches, has no
documented mention-only query, and does not expose thread follow state. A future
`search:read` integration may use authored thread matches only as bounded
candidate hints, with every root still verified through `conversations.replies`.

## Suggested UI state model

The implementation does not need this exact object shape, but it must preserve
the same concepts explicitly:

```js
{
  mode: "normal" | "insert",
  focusGroup: "navigation" | "windows",
  navigation: {
    activeBox: "pinned" | "wake" | "all",
    selectedRefByBox: { pinned, wake, all }
  },
  windows: {
    masterId,
    orderedPeerIds: [],
    activeId,
    lastFocusedId
  },
  viewsById: {
    // ref, pagination cursor, loading/error state, composer state
  }
}
```

Persist only safe layout/reference preferences when useful. Timeline pages,
draft policy, and Slack-controlled display text need an explicit privacy/product
decision before persistence; message bodies remain memory-only by default.

## Backend contract the UI must preserve

The full contract lives in [SLACK-MESSAGES-HANDOFF.md](SLACK-MESSAGES-HANDOFF.md).
Frontend implementation must retain these behaviors:

- Slack OAuth credentials remain server-owned and never enter browser state.
- Reads are lazy and cursor-paginated (`limit` 1–200, default 50).
- Message pages arrive in chronological order; older pages prepend.
- Render Slack-controlled text/names as text or sanitize deliberately. Never
  inject message text as raw HTML.
- Generate one stable command ID per post/reaction gesture. Reuse it only for
  an identical retry.
- Never automatically resend an ambiguous write. On
  `command_outcome_unknown`, load the affected view with `fresh=1`, show what
  Slack contains, and require a new deliberate action.
- After a successful post or reaction, refresh the affected history/thread with
  `fresh=1`; do not invent reaction counts locally.
- Retry `slack_view_changed` through a new `fresh=1` read.
- Discard stale view work on `slack_identity_changed` and reload under the new
  identity.
- Surface actual `missing_scope` errors.
- `status.realtime` is currently false, so there is no live message *reducer*.
  But live-edge refresh now rides the notification SSE: `slack-changed` →
  `slack:activity-changed` → `refreshLiveEdgeViews` re-reads only the open
  timelines that sit at the live edge (a single page, deferred under a pending
  write lock). Manual refresh and bounded polling remain the backstop; the legacy
  notification SSE is still not a full live message timeline.

## Loading, empty, and failure behavior

Each window owns its own loading/error/pagination state. One failed peer must
not blank the master or other peers.

Opening a destination is stale-while-revalidate: after the Slack identity is
verified, request its bounded cache-only page, paint a hit for at least one
frame, and then issue `fresh=1`. A cold cache miss stays in the loading state
until the fresh request resolves; it is not an empty timeline. On warm reopen,
an expired server entry does not discard a page-memory timeline bound to the
newly verified workspace, viewer, and media partition. Keep those rows and the
viewport visible while the fresh request runs. While any opening refresh is
pending, disable refresh/older-page controls and surface a failure inline. Only
the fresh result may update
conversation activity or thread-discovery indexes. On a cold open, directory,
thread-feed, and authoritative navigation refreshes may enrich the page after
the cached destination is visible; they do not sit on the timeline paint path.

Restart continuity is metadata-only. Persist the last viewed canonical
destination and a bounded identity-scoped anchor per destination: message
timestamp, row-relative offset, newest-loaded timestamp, whether the viewport
was at bottom, and the number of pages the user had explicitly loaded. Do not persist rows, text,
names, drafts, files, cursors, or generated window ids. A cold reopen suppresses
the default bottom jump, replays the saved page depth plus a small bounded
margin until the anchor is found, and restores its relative offset. A missing
or deleted anchor falls forward to the nearest loaded message. Changing the
verified Slack viewer/workspace clears all resume metadata. A saved bottom
position follows the bottom only when no newer timestamp arrived while the
viewer was away; otherwise the saved anchor remains above the unread arrivals.

At minimum, provide:

- initial loading and empty-history states;
- older-page loading without losing scroll position;
- safe retry for reads;
- explicit pending, failed, and unknown mutation states;
- missing-scope and disconnected/identity-changed states;
- a manual refresh affordance; and
- clear empty states for Pinned and the Wake bridge.

## Implementation guidance

- Keep the Slack message UI in focused modules rather than growing
  `public/app.js` — or `slack-messages.js` — into a second implementation
  monolith. The module inventory is in the status changelog above; the split's
  load-bearing rule is **one `let`/Map owner, one `reset*()`**: every module that
  holds identity-scoped module-level state exports a single `reset*()` and the
  facade's `clearSlackIdentityRuntime` calls it, so an identity change clears
  every namespace exactly once (a missed writer is a `no-import-assign` lint
  error). Shared cross-surface state (`slack-directory.js`,
  `slack-channel-levels.js`) is read through a getter/pub-sub, never a duplicated
  copy.
- Reuse the existing window manager's focus, master promotion, splitters, and
  Normal/Insert visual vocabulary where possible.
- Give the message surface its own keyboard router while open so its `j/k`,
  `J/K`, `Tab`, `d`, and `i` meanings do not leak into background terminals.
- Use shared window and composer components for master and peer windows; peer
  reply support must not be a separate late feature.
- Keep the legacy Slack notification widget behaviorally separate.
- Add frontend probes for focus restoration, window insertion order, close
  handoff, Normal/Insert transitions, pagination scroll preservation, and
  mutation recovery.

## Non-goals for the first frontend slice

- real-time message reducers;
- full-workspace thread indexing or background scans;
- generic legacy attachments/link unfurls and external image URLs (Slack-owned
  shared-message quotes are now the narrow supported exception; file uploads
  shipped 2026-07-16 and are no longer a non-goal);
- edit/delete message operations;
- durable exactly-once mutation recovery.

(The custom emoji picker and the Wake thread bridge were first-slice non-goals;
both have since shipped — see the changelog above.)

## Implementation acceptance checklist

- [x] Pinned, Wake, and All are separate boxes without an outer navigation frame.
- [x] The master and peer stack have no outer Windows frame.
- [x] There are no workspace tabs or bottom mode/help bar in the message view.
- [x] Active focus and remembered inactive selection use distinct outlines.
- [x] Tab restores the last target in both logical focus groups.
- [x] `J/K`, `j/k`, `Enter`, `Shift+Enter`, `d`, `i`, and `Escape` follow the
      locked behavior above.
- [x] Every channel/thread window can reply, including compact peers.
- [x] Every message exposes its exact safe Slack permalink beside Reply.
- [x] Every thread window can open its exact Slack thread permalink safely.
- [x] Attached Slack files render bounded metadata/snippets, with safe inline
      thumbnails that preserve decoded aspect ratio, enlarge locally, and retain
      a usable card on preview failure.
- [x] Every composer can send one bounded file, alone or with a mention-aware
      comment, to its exact channel or thread destination.
- [x] A keyboard-only user can move from a focused message window to its first
      file preview/card, traverse every later control in both directions,
      and return to navigation at either boundary.
- [x] Insert mode has no instructional placeholder or persistent mode label.
- [x] Reads, writes, refreshes, errors, and identity changes honor the backend
      contract above.
- [x] An authoritative, focused timeline acknowledges only message rows that are
      actually visible. The exact visible high-water clears the matching local
      notification without swallowing newer activity; channel/DM reads also
      sync through Slack when the token has the required write scope. An
      upstream rejection remains unsynced and produces a visible window notice
      instead of being silently treated as acknowledged.
- [x] Timeline opens paint an identity-safe cache hit before their authoritative
      refresh; warm server misses retain matching page-memory rows, while cold
      misses, refresh failures, and user-scrolled viewports retain distinct
      correct states.
- [x] Page/server restarts reopen the last viewed destination at a bounded,
      identity-scoped message anchor without persisting Slack-controlled
      content.
- [x] Received preview URLs remain stable across a same-credential server
      restart, allowing the private browser cache to reuse unchanged images or
      revalidate them through an authoritative upstream `304` without
      transferring media bytes; credential changes still rotate the cache
      partition.
- [x] Pinned stores references only; Wake remains honest about bridge readiness;
      All seeds recent tracked roots, filters them by Slack's `subscribed`
      signal, sorts known activity newest-first, and does not trigger a
      workspace-wide thread crawl.
