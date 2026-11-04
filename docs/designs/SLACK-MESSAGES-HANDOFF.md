# Slack messages backend — session handoff

> **Status:** built · **Last verified:** 2026-11-02 ·
> **Owner section:** `docs/agents/slack.md` (`slack-message-service.js`) · **Deltas:** newest first.
> As of 2026-07-15 the backend and first custom message-browser frontend
> are implemented and mock-validated. The frontend follows the approved visual,
> focus, keyboard, lazy-read, and mutation-recovery contract in
> [SLACK-MESSAGES-FRONTEND-DESIGN.md](SLACK-MESSAGES-FRONTEND-DESIGN.md).
> The Wake handoff shipped (channel + thread/message wake, 2026-07-29) and
> live-edge timeline refresh rides the notification SSE (2026-08-06); a full
> real-time message reducer is still deferred (`status.realtime` stays `false`).
> This document remains the backend and sequencing source of truth.
>
> **FE paths — 2026-11-02:** the browser modules now live in
> `plugins/slack/client/legacy/` and the page markup in
> `plugins/slack/client/markup.js`, rendered at `public/index.html`'s
> `slack-*` slots (4.28b; names kept). The text and emoji-picker leaves stay in
> `public/js/`, checked by `scripts/probe-slack-message-text.mjs`.
>
> **Every error the envelope — 2026-11-02:** every Slack route's error is now
> `{ ok: false, code, error, retryAfterMs? }` (4.5b; `ok` added to each, codes
> and texts kept); Ask Slack's routes answer through the kit's `route()`.
>
> **Error envelope — 2026-11-01:** the messages routes' malformed-JSON 400 is
> now `{ ok: false, error, code: "invalid_request" }` (the HTTP kit's envelope,
> phase 4 4.5a; `ok` added, nothing removed), answered by the slack plugin's
> body-error mapper in `plugins/slack/server/index.js`, not `server.js`.
>
> **Unknown fields — 2026-10-31:** slack-user-names.json entries keep the keys a
> newer version wrote beside the five listed under "Known-names update" below,
> until this version re-records that user; another owner's bind and a Disconnect
> drop them ([state-files](../agents/state-files.md#per-store-rules)).
>
> **Paths — 2026-10-31:** the Slack server modules now live in
> `plugins/slack/server/` and the probes that import only them in
> `plugins/slack/probes/` (phase 3 increment 3.19, a faithful move: names and
> behavior unchanged); the file map below links the new paths.
>
> **Wording — 2026-10-29:** the file map's facade-leaf row no longer cites a
> private plan doc (the 2026-09 split; no behavior change).
> The worktree example path uses the fictional `/Users/you/src` (phase 1
> increment 1.9; no behavior change).
>
> **Links in messages — 2026-10-22:** a same-workspace permalink in message
> text and a shared message's source open in Messages (FE only, the existing
> history/replies reads; see the frontend design), no longer the desktop app.
>
> **Open in Slack — 2026-10-22:** every Messages "Open in Slack" (message,
> thread header, file card, the older-history notice) now opens the desktop
> app: the FE POSTs
> `{conversationId, ts, threadTs}` or `{fileId}` to `/api/slack/open`, the
> server (`slack-desktop-link.js`) builds the slack:// link and runs `open`, and
> the https permalink opens only when the answer is not ok. The permalinks this
> backend derives are unchanged and still back every href and Copy link.
>
> **Message search — 2026-10-12:** the "/" overlay now searches message text.
> `POST /api/slack/messages/search {query, cursor?}` is served by Ask Slack's
> search service (`slack-search-service.js` `quickSearch`), not this backend:
> one keyword `assistant.search.context` page (20 hits) per call, inside the
> same per-user RTS budget (at most 6 of its 10/minute), with a 60s in-memory
> result cache and opaque 10-minute page cursors. It writes no history, read
> receipts or Ask contexts, and names hits only from already-known directory
> labels (no `users.info`). The search exclusion below still holds for
> everything else here. Two read-receipt guards came with it, since search
> opens replies mid-thread and channels the viewer never joined: `getThread`
> seeds `markThreadRead`'s cursor backstop from a subscribed root's
> `last_read`, and `markConversationRead` treats `not_in_channel` as a no-op
> (`notMember: true`).
>
> **Known-names update — 2026-10-05:** A user name the shared directory has
> learned stays displayable. Expired profiles are served stale while a refresh
> runs, and a failed or aborted refresh keeps them. Responses heal author,
> shared-message, thread-root and DM-title names from the directory on the copy,
> never in the cache. The copy also carries known labels the browser's
> users.list snapshot may lack: `label` on a `@member`/id placeholder mention
> and `userLabels` on a reaction (displayText offsets are never rewritten). A post or edit echo names its author from known profiles
> without another `users.info`. Every path labels a person display name → real
> name → handle → id (`slackProfileLabel`). Names now survive a restart through
> one server-side file, `STATE_DIR/slack-user-names.json`. It is private (0o600,
> atomic) and identity-scoped to one `TEAM:USER` owner. It holds only display
> name, real name, handle, avatar URL and last-seen time per user id. Another
> owner never inherits it: binding a different identity forgets the file's
> names. Restored names are shown immediately and refreshed by the next read.
> This is the only persisted name store; names still never enter browser
> storage (see the device-local preference rule below).
>
> **Conversation metadata update — 2026-09-24:** Opening a destination can read
> exact metadata by conversation ID independently of the paginated channel list
> and timeline. The lookup shares the bounded, identity-fenced conversation cache
> and coalesces concurrent `conversations.info` calls. History/thread responses
> also include their known conversation metadata; the shared name cache retains
> channel labels after the shorter metadata TTL expires.
>
> **Reaction-picker update — 2026-07-24:** The per-message `+` control now opens
> a searchable visual picker instead of a shortcode-only field. It paints a
> small common set immediately, lazily loads the complete local
> `emoji-datasource` catalog, and combines it with the identity-bound workspace
> custom-emoji directory. Categories, arrow-key navigation, viewport-safe
> body-portal positioning, safe custom images, already-added markers, and an
> exact-shortcode fallback are covered by the credential-free browser probe.
> Selection still sends the Slack name through the existing authoritative
> reaction mutation/refresh path; the picker never guesses counts locally.
>
> **Read-receipt update — 2026-07-21:** After an authoritative timeline read,
> the frontend acknowledges only message rows that are actually visible in a
> focused, unobscured Messages page. It sends the exact highest visible Slack
> timestamp to one identity-bound local endpoint. That timestamp advances the
> legacy and unified local notification watermarks without hiding concurrent
> newer activity. Channel, private-channel, DM, and group-DM views also call
> Slack's documented `conversations.mark`; thread receipts remain local because
> Slack has no documented thread-specific mark-read mutation. Per-conversation
> serialization prevents an older concurrent receipt from moving Slack's cursor
> backward, and transient exact-timestamp writes are safely retried with bounded
> backoff. A Slack-side rejection is not recorded as an upstream acknowledgement:
> the exact timestamp is retained for a later reconnect/reopen and the affected
> window shows a visible explanation. Status exposes only per-conversation-type
> read-sync booleans, never Slack's raw scope list. This adds `channels:write`
> and `groups:write`; existing installs must
> update the manifest, reinstall, and reconnect. Existing `im:write` and
> `mpim:write` grants cover direct and group-direct read cursors.
>
> **Opening update — 2026-07-16:** Opening a channel or thread now performs an
> identity-verified cache-only read first, paints a recent stale page when one
> exists, and then replaces it with `fresh=1`. A warm Messages reopen similarly
> rechecks its browser-resident timelines through that bounded cache-only path
> after the status identity check, then refreshes them in the background. If a
> server entry has aged out or been evicted, a page-memory snapshot remains
> visible only when it is bound to the newly verified workspace, viewer, and
> media partition. Cold cache misses still remain loading until Slack answers;
> refresh failures retain prior rows with an inline retry, and writes/identity
> changes still invalidate eligible stale data. The server stale cache remains
> memory-only, LRU/byte-bounded, and age-bounded to five minutes beyond the
> normal 20-second timeline TTL. Browser message snapshots remain session-memory
> only. Device-local preferences persist only the last viewed canonical
> destination and a bounded per-destination viewport anchor (message timestamp,
> relative offset, newest-loaded timestamp, bottom state, and page depth). After a page or server restart,
> the frontend replays only that saved lazy-read depth plus a small bounded
> margin and restores the anchor; no message text, names, drafts, file metadata,
> private URLs, cursors, or generated window ids enter local storage.
> Received image previews remain ordinary private browser-cache entries. Their
> opaque credential partition is now derived with a server-only persisted salt,
> so the same Slack connection keeps the same preview URLs across server
> restarts. Fresh entries can be reused directly for the five-minute cache
> window; a browser revalidation sends the prior validated Slack media `ETag`,
> which the proxy forwards only to an allowed Slack media host. An unchanged
> representation returns `304` without transferring image bytes, while changed
> bytes return a new representation and validator. If the upstream supplies no
> valid validator, the proxy safely fetches the body instead. Changing credentials
> rotates the entire partition. Timeline JSON continues to receive its authoritative refresh
> because edits, deletions, and reactions can change without advancing the newest
> message timestamp.
>
> **Frontend update — 2026-07-14:** Added the fixed Messages page,
> Pinned/Wake/All navigation, master-plus-peer timelines, per-window composers,
> emoji reactions, fuzzy destination search, identity-scoped reference
> preferences, and credential-free browser/model probes. Follow-up display and
> composer work now interleave discovered threads after their parent in All,
> resolves Slack mention markup for both Messages and legacy notifications,
> renders standard and workspace custom emoji, and adds accessible `@`
> completion for people, user groups, and Slack built-ins. Selected completions
> stay human-readable while typing and become Slack ID/control markup only when
> submitted. The credential-free directory endpoint uses `users:read`,
> `usergroups:read`, and `emoji:read`. The manifest also includes `im:write` and
> `mpim:write` for a future new-DM flow, so existing app installs must be
> updated and reinstalled once.
>
> **Thread-list update — 2026-07-15:** All now mirrors Slack's following model.
> A bounded, identity-scoped recent-thread feed seeds roots already seen
> through Socket Mode, while opened timelines continue to discover older roots
> lazily. Participant/follow hints are prioritized and the remaining probe
> budget is spread across conversations so one noisy channel cannot crowd out
> every relevant root. A thread
> appears only when its caller-relative `subscribed` flag is true; unrelated or
> manually unfollowed threads remain directly openable from their timeline and
> can still be explicitly pinned. Known message/thread activity sorts newest
> first, while conversations for which Slack supplies no message timestamp keep
> their stable paginated order. Channel-visible timestamps learned from reads,
> root posts, Socket Mode, and history pages already fetched by the notification
> sweep are now retained in a bounded identity-scoped index, so closing a window
> no longer erases its time or latest-first position.
> Slack exposes no supported OAuth mutation for thread subscriptions, so every
> thread header now includes a safe `Slack ↗` permalink for using Slack's native
> Follow/Unfollow control.
>
> **File-preview update — 2026-07-15:** Messages now retain a bounded, safe
> projection of Slack-uploaded file metadata. Raster images and Slack-generated
> thumbnails render inline through an identity-bound local proxy; generic files
> remain compact metadata/snippet cards with a safe Slack permalink. Private
> Slack URLs and OAuth credentials never enter browser JSON. This adds the
> `files:read` user scope, so existing installations must update the manifest,
> reinstall, and reconnect before previews can load. Status derives the file
> capability from Slack's granted-scope response, so an older token now gets an
> explicit `files:read` reinstall/reconnect notice instead of a misleading
> broken-image fallback. In Normal mode, `Enter`
> on a focused message window moves keyboard focus to its first file control.
> Image previews enlarge locally and restore focus on `Escape`; metadata cards
> retain validated Slack permalinks. Decoded image dimensions correct stale or
> rotated metadata and are cached to keep pagination anchors stable.
> `Tab`/`Shift+Tab` traverse visible file controls and return to the other focus
> group at either boundary. Each message also exposes an exact, safe
> `Open in Slack ↗` action immediately beside `Reply`.
>
> **File-send update — 2026-07-16:** Each channel/thread composer can now send
> one file, either by itself or with the mention-aware draft as Slack's initial
> comment. The browser submits bounded multipart data to the local backend; the
> backend uses Slack's external-upload sequence, sends the raw bytes without an
> OAuth header, and shares the completed file into the exact destination. Files
> are capped at 25 MiB and remain only in memory. The separate `files:write`
> capability controls sending, while `files:read` continues to control private
> previews. Existing installations must reinstall and reconnect for both.
> The credential-backed multipart route rejects anything except an exact
> loopback same-origin browser request before reading its body, admits at most
> two uploads process-wide, and rejects declared or streamed overflow early.
> Ticket/raw-transfer failures are retryable; only an uncertain completion is
> retained as an ambiguous command that requires an authoritative refresh.
>
> **Session update — 2026-07-13:** Hardened post/write-vs-read invalidation,
> token-switch isolation (including profile enrichment), thread-root freshness,
> and command-ID collision handling. No Slack scope, manifest, or reinstall
> change was introduced.
>
> **Design update — 2026-07-14:** Captured the approved Pinned/Wake/All,
> master-plus-stack layout and its Normal/Insert keyboard model. Pinned storage
> is now resolved as identity-scoped reference-only browser preferences; the
> design doc continues to record the unresolved Wake reference bridge so the
> frontend does not fake it from legacy unread data.

## Start here

Read this document before changing the Slack message work. The current work is
in this isolated worktree on branch `feature/slack-message-backend`:

```bash
cd /Users/you/src/report-viewer-worktrees/slack-message-backend
git branch --show-current
git status --short
```

Expected branch: `feature/slack-message-backend`. The backend implementation is
committed at `1c0a75c` (`feat: add Slack message backend`). Preserve subsequent
design/frontend changes in this worktree; do not move them into the primary
worktree. Keep message work isolated so it does not conflict with the legacy
Slack notification widget.

At the end of each session, update the status, completed work, known gaps, and
next-step checklist in this file. A future session should be able to continue
from this document without reconstructing the design from chat history.

## Product boundary

The requested product is a small, custom Slack surface that can:

- list conversations the connected user can access;
- page through channel/DM history and a message thread;
- preview files already attached to those messages;
- post a channel message or thread reply; and
- add or remove emoji reactions.

It is **not** a Slack replacement. The backend intentionally excludes search
(message search lives in Ask Slack's service; see the 2026-10-12 delta),
generic legacy attachments/link unfurls, edit/delete, DM creation,
typing/presence, and admin/permission controls. Slack-owned message-share
attachments are the narrow exception: they are normalized only to preserve the
original author, source, timestamp, and quoted rich text. Add other attachment
families only after a concrete product need and API contract are agreed.

## Current delivery

| Area | State | Notes |
| --- | --- | --- |
| Conversation and message reads | Implemented | Lazy, cursor-paginated reads only; no whole-workspace sweep. A persisted identity-scoped timestamp index overlays known channel activity onto later conversation lists and is fed by reads, root posts, Socket Mode events, and notification history pages that were already fetched. |
| Visible read receipts | Implemented | An authoritative, focused, unobscured timeline sends its exact actually-visible high-water. Local notification watermarks always advance; supported conversation types also sync via `conversations.mark`. Threads remain explicitly local-only. |
| Threads | Implemented | Root, replies, and a chronological `messages` convenience list; an identity-scoped, fairly selected 30-root feed plus lazy timeline discovery puts Slack-subscribed threads immediately after their parent in All. Participant/follow hints rank first, but every displayed root is still verified with caller-relative `subscribed`. Known destination families and sibling threads sort newest-first. Unsubscribed threads remain directly openable and pinnable, and every thread window links to the exact Slack thread for native Follow/Unfollow. |
| Posting and replies | Implemented | `chat.postMessage`, with caller-generated command IDs. Every replyable message can open or reuse a focused thread composer; the first reply to a zero-reply root creates its thread without inventing nested threads. |
| Emoji reactions | Implemented | Add/remove plus a searchable visual picker over the full local standard catalog and known workspace custom emoji. The picker is keyboard-navigable, marks reactions already added by the viewer, and retains exact-shortcode fallback for unavailable/custom skin-tone names. Timeline reactions use Unicode or safe custom images, with hover/focus details naming known reactors. Unknown shortcodes remain honest text fallbacks; the response deliberately does not guess aggregate counts. |
| Mentions and display names | Implemented | Bounded timeline enrichment plus the identity-bound directory for actual user and user-group labels. Messages and legacy notification previews resolve known Slack markup safely. |
| Shared-message previews | Implemented | Slack-owned `is_msg_unfurl` attachments (with `is_share` when Slack supplies it) render as bounded inset quotes with their original author/source/time. Generic legacy/app unfurls remain excluded, source links are derived from the verified workspace origin, and mentions inside a quote do not become outer-message notification mentions. |
| Directory and completion | Implemented | Credential-free, bounded users/groups/custom-emoji directory. Every composer offers an accessible fuzzy `@` list for people, groups, `@channel`, `@here`, and `@everyone`; only intact selected bindings serialize to Slack markup. |
| File previews and sends | Implemented | Up to ten Slack `message.files` entries are normalized per message. Safe raster/Slack-generated thumbnails load lazily through the server-owned token; other files render bounded metadata and plain-text snippets with a Slack permalink. A composer can send one bounded file, with an optional comment, to a channel or thread. External URLs and rich attachments remain out of scope. |
| Identity/cache isolation | Implemented | Each operation binds its server-owned token through every Slack call; token/user changes clear caches and reject stale in-flight work. |
| Mutation/read race safety | Implemented | Same-conversation stale reads detach and reload after a write; unrelated timelines retain normal coalescing. |
| Real-time timeline updates | Partial | No live message *reducer* (`status.realtime` stays `false`), but live-edge refresh rides the notification SSE: `slack-changed` → `slack:activity-changed` → `refreshLiveEdgeViews` re-reads only open live-edge timelines (single page, deferred under a pending write lock). |
| Custom frontend/layout | Implemented | Fixed Messages page with Pinned/Wake/All, master-plus-peer windows, per-window reply/reaction controls, Normal/Insert routing, fuzzy destination and mention completion, and manual refresh. |
| Wake thread/message handoff | Implemented | Channel wake watches a whole conversation for the next new top-level message; thread/message wake watches an exact reply. Canonical `{ conversationId, threadTs?, ts? }` refs; `slack-messages-wake.js` + `#slackMessageWakeDialog`. |
| Durable mutation recovery | Deferred | Command de-duplication is process-local only. |

## Files to read before editing

| File | Responsibility |
| --- | --- |
| [SLACK-MESSAGES-FRONTEND-DESIGN.md](SLACK-MESSAGES-FRONTEND-DESIGN.md) | Approved layout, focus model, keymap, collection semantics, reply behavior, and frontend acceptance checklist. |
| [plugins/slack/server/index.js](../../plugins/slack/server/index.js) | Owns the local routes, connected user token, status lookup, validation, and the body-error mapper (its malformed-JSON envelope). Search `Slack message browser`. |
| [plugins/slack/server/slack-api.js](../../plugins/slack/server/slack-api.js) | Narrow Slack Web API transport. Reads and writes use distinct retry semantics. |
| [plugins/slack/server/slack-message-service.js](../../plugins/slack/server/slack-message-service.js) | Normalization, bounded in-memory cache, page coalescing, identity isolation, mutation safety. |
| [plugins/slack/server/slack-message-files.js](../../plugins/slack/server/slack-message-files.js) | Bounded public file normalization and private preview-source selection; never exposes private URLs to the browser. |
| [plugins/slack/server/slack-display.js](../../plugins/slack/server/slack-display.js) | Shared safe text rendering for mentions, rich text, standard emoji, and reaction glyphs. |
| [docs/slack-app-manifest.yaml](../slack-app-manifest.yaml) | Required user-token scopes and Socket Mode event configuration. |
| [scripts/probe-slack-messages.mjs](../../scripts/probe-slack-messages.mjs) | Isolated HTTP contract probe. |
| [plugins/slack/probes/probe-slack-message-service.mjs](../../plugins/slack/probes/probe-slack-message-service.mjs) | Service-level behavior and race-condition probe. |
| [plugins/slack/probes/probe-slack-heartbeat.mjs](../../plugins/slack/probes/probe-slack-heartbeat.mjs) | Regression probe for the existing Socket Mode heartbeat. |
| [plugins/slack/client/legacy/slack-messages.js](../../plugins/slack/client/legacy/slack-messages.js) | Message-page rendering, lazy reads, focus/keyboard routing, mutation reconciliation, and identity-safe browser state. |
| [plugins/slack/client/legacy/slack-messages-model.js](../../plugins/slack/client/legacy/slack-messages-model.js) | Pure canonical-reference, window ordering, focus-memory, pagination, and stale-request state transitions. |
| [plugins/slack/client/legacy/slack-messages-api.js](../../plugins/slack/client/legacy/slack-messages-api.js) | Narrow credential-free browser client for the local message routes. |
| [public/js/slack-message-text.js](../../public/js/slack-message-text.js) | DOM-free directory normalization, safe custom-emoji rendering, mention matching/bindings, and submit serialization. |
| [public/js/slack-emoji-picker-model.js](../../public/js/slack-emoji-picker-model.js) | DOM-free standard/custom emoji catalog normalization, category/filter behavior, and lazy local catalog fetch. |
| [public/js/slack-emoji-picker.js](../../public/js/slack-emoji-picker.js) | Searchable visual reaction-picker portal, keyboard navigation, focus cleanup, and CSS-zoom-aware positioning. |
| [plugins/slack/probes/probe-slack-messages-frontend.mjs](../../plugins/slack/probes/probe-slack-messages-frontend.mjs) | Frontend model/state and bounded browser-API behavior probe. |
| [scripts/probe-slack-message-text.mjs](../../scripts/probe-slack-message-text.mjs) | The public text and emoji-picker-model leaves: directory normalization, mentions, submit serialization, catalog filters. |
| [scripts/probe-slack-messages-browser.mjs](../../scripts/probe-slack-messages-browser.mjs) | Credential-free mocked browser probe for layout, keyboard, pagination, writes, and identity verification. |
| `plugins/slack/client/legacy/slack-messages-{state,refs,dom,runtime}.js` | Split leaves of the facade: shared `slackMessagesState`, cached DOM refs, and the api-client/announce/error + picker runtime. |
| `plugins/slack/client/legacy/slack-messages-{metadata,timeline,activity}.js` | Status/conversation/recent-thread/identity-recovery loaders; timeline reads and write reconciliation; the background live-edge + metadata refresh timers. |
| `plugins/slack/client/legacy/slack-messages-{window,nav,search,keys,wake}.js` | Master+stack window pool; navigation boxes with mute/pin/level controls; the search overlay; the keyboard router; and the Wake bridge. |
| `plugins/slack/client/legacy/slack-message-{render,attachments}.js` | Message-row + mutation rendering; the file/attachment layer, local previews, and the image lightbox (LRU-bounded preview-dimension cache). |
| `plugins/slack/client/legacy/slack-composer.js`, `slack-read-sync.js`, `slack-thread-follow.js`, `slack-reaction-tooltip.js` | Composer + mention completion; lazy read acknowledgement; per-thread follow; and the reaction hover tooltip. |
| `plugins/slack/client/legacy/slack-directory.js`, `slack-channel-levels.js` | Shared with the top-bar widget: the identity-scoped directory (profiles/emoji) and the per-channel notification-level projection (getter + pub/sub, no duplicated copy). |
| `plugins/slack/client/legacy/slack-level-menu.js`, `slack-notify-levels.js` | The shared fixed-position level-menu portal and the level label/glyph helpers. |
| [TASKS-DESIGN.md](TASKS-DESIGN.md) and [task-adapters.js](../../task-adapters.js) | Existing Wake/task integration; relevant when adding thread-aware Slack destinations. |

The legacy notification implementation is adjacent but separate. Do not fold its
workspace-wide refresh cache into the message timeline cache, and do not change
its behavior merely to add the message UI.

## Backend contract

All routes are local server routes. The browser never supplies or receives the
Slack user OAuth token; the existing Slack Connect flow owns it.

| Route | Purpose |
| --- | --- |
| `GET /api/slack/messages/status` | Connected viewer/workspace and capability hints, including safe per-conversation-type `readSync` booleans derived from Slack's granted scopes. `realtime` is currently `false`; `socketMode` only describes the legacy notification connection. |
| `GET /api/slack/messages/directory` | Identity-bound, bounded people/user-group/custom-emoji directory for safe display and composer completion. |
| `GET /api/slack/messages/files/:fileId/preview?key=` | Identity-bound raster thumbnail relay. The opaque status `mediaKey` remains stable across restarts for the same credential and rotates when credentials change. A validated Slack media `ETag` is conditionally revalidated upstream so an unchanged preview returns `304` with no image payload; the OAuth token and Slack private URL stay server-side. |
| `GET /api/slack/messages/threads?limit=&fresh=1` | Up to 30 recently active Socket-tracked roots, normalized with caller-relative follow state and sorted newest-first; never a workspace history crawl. |
| `GET /api/slack/messages/conversations?cursor=&limit=&fresh=1` | Accessible channels, private channels, DMs, and group DMs; `knownActivityTs` carries the newest real channel-visible timestamp known to the bounded identity-scoped activity index. |
| `GET /api/slack/messages/conversations/:conversationId?fresh=1` | Exact normalized `{ conversation }` metadata, including `knownActivityTs`, independent of the loaded list pages. Uses the bounded conversation cache or one `conversations.info` read. |
| `GET /api/slack/messages/conversations/:conversationId/history?cursor=&limit=&fresh=1` | One chronological page of a conversation timeline. `cached=1` is a cache-only alternative and is mutually exclusive with `fresh=1`. |
| `GET /api/slack/messages/conversations/:conversationId/threads/:threadTs?cursor=&limit=&fresh=1` | One chronological page of a thread, including `root`, `replies`, and `messages`. `cached=1` is a cache-only alternative and is mutually exclusive with `fresh=1`. |
| `POST /api/slack/messages/conversations/:conversationId/read` | Identity-bound exact visible high-water (`throughTs`, optional `threadTs`). Local notification dismissal succeeds independently; `slack` reports upstream success, unsupported thread sync, or a classifiable/retryable failure. |
| `POST /api/slack/messages/conversations/:conversationId/post` | New channel message or thread reply. |
| `POST /api/slack/messages/reaction` | Add or remove one reaction. |

Read queries accept a cursor and `limit` from 1–200 (default 50). `fresh=1`
bypasses the short in-memory cache. On history/thread routes only, `cached=1`
never calls Slack: a hit returns the normal envelope plus `cached: true`, while
a miss returns only its canonical identity fields plus `cached: false`. It may
serve a recently expired page within the bounded stale grace. Page messages are
normalized into ascending timestamp order, so a UI loading older history must
prepend the result rather than append it.

History/thread hits include a `conversation` object alongside `conversationId`.
This is the metadata already known to the service, with a shared channel-name
fallback; the timeline read itself does not fetch `conversations.info`. Fetch
the exact metadata endpoint alongside an opened timeline to resolve off-page
destinations without making message text wait for a metadata lookup. A cache-only
timeline miss still returns only its identity fields and `cached: false`.

The stable, text-first shapes are intentionally small:

```js
// Conversation (selected fields)
{
  id, type, title, name, isPrivate, isIm, isMpim,
  unreadCount, lastRead, latestTs, updatedAt
}

// Message
{
  id: `${channelId}:${ts}`, channelId, ts, threadTs, isThreadRoot,
  threadSubscribed,
  author: { id, name, avatarUrl, isBot },
  text, displayText, textTruncated, createdAt, editedAt,
  replyCount, replyUsersCount, latestReplyTs,
  reactions: [{ name, display, count, mine, userIds }],
  files: [{
    id, name, title, mimeType, filetype, prettyType, sizeBytes,
    mode, isExternal, isImage, width, height, altText,
    previewText, previewTextTruncated, permalink, previewAvailable
  }],
  filesTruncated
}

// Directory
{
  users: [{ id, name, displayName, realName, avatarUrl, isBot }],
  userGroups: [{ id, handle, name }],
  customEmojis: [{ name, url, aliasFor? }],
  truncated
}
```

`text` retains Slack's raw mrkdwn for identity/debugging; `displayText` is the
plain-text presentation with resolvable mentions and standard emoji decoded.
The frontend uses the directory as a defense-in-depth fallback for remaining
Slack mention tokens and replaces only allow-listed custom shortcodes with safe
HTTP(S) image elements. Unknown shortcodes remain literal text. Message text,
names, and emoji metadata are Slack-controlled input; never inject them as raw
HTML.

Reaction `userIds` are validated, deduplicated, and capped at 50. Slack may
also return an incomplete user list while keeping `count` authoritative, so the
tooltip resolves every available ID through the directory and reports any
`count - userIds.length` remainder as unnamed “others.”

File metadata follows the same inert-data rule. The service caps file count and
plain-text preview length, strips every `url_private`, thumbnail, download, and
external URL, and never returns Slack's HTML preview fields. When
`previewAvailable` is true, the frontend derives a same-origin URL from the file
id and current `status.mediaKey`. The server resolves that id with `files.info`,
validates every upstream hop as Slack-owned, attaches the user token only
server-side, accepts only a small raster MIME allow-list, bounds the byte stream,
and rejects stale credential partitions before and during the bounded byte
stream. The partition is derived with a persisted server-only random salt, so
it reveals neither the credential nor a direct credential fingerprint while
letting the private browser cache survive a process restart. The proxy also
validates an upstream Slack media `ETag` and forwards the browser's prior value
only to an allowed Slack media host. An authoritative `304` transfers no image
payload; changed media returns a new body and validator, while a missing or
invalid upstream validator safely falls back to a full body fetch. A
failed image leaves the generic file card and Slack permalink usable; a known
missing `files:read` grant suppresses the doomed request and renders an
actionable scope notice with that card. The browser uses file dimensions only
as a pre-decode reservation; the relayed bitmap's natural dimensions determine
the final contained aspect ratio and are cached for stable timeline rerenders.

Outbound files use a distinct bounded path. The browser keeps one selected
`File` only in the owning window's runtime state and sends it as multipart data;
the server buffers at most 25 MiB plus bounded framing, strips path components
from the filename, and fingerprints the bytes for command-ID conflict checks.
It then calls `files.getUploadURLExternal`, POSTs the exact bytes to the
validated Slack upload host without an OAuth header or redirect, and calls
`files.completeUploadExternal` once with the captured token, channel, optional
root `thread_ts`, and optional initial comment. Upload URLs, bytes, tokens, and
raw private Slack responses never enter browser JSON or persistent state.

### Mutations and command IDs

Every mutation requires a command ID generated once per user gesture:

```http
POST /api/slack/messages/conversations/C123/post
Content-Type: application/json

{
  "text": "Replying from the custom view",
  "threadTs": "1710000000.000100",
  "replyBroadcast": false,
  "commandId": "post-<uuid>"
}
```

```http
POST /api/slack/messages/reaction
Content-Type: application/json

{
  "conversationId": "C123",
  "ts": "1710000000.000100",
  "name": "eyes",
  "action": "add",
  "commandId": "reaction-<uuid>"
}
```

File sends use the same command discipline with bounded multipart input:

```http
POST /api/slack/messages/conversations/C123/files
Content-Type: multipart/form-data; boundary=...

file=<one non-empty file up to 25 MiB>
text=Optional comment
threadTs=1710000000.000100
commandId=upload-<uuid>
```

`replyBroadcast` is valid only for a thread reply. Reuse the same command ID
only when retrying the **identical** request, including across post, upload,
and reaction endpoints. A confirmed duplicate returns the original result; reuse
with different content returns `409 command_id_conflict`.

On a transport failure or ambiguous upstream response, the service does not
retry the write. The same command ID returns `409 command_outcome_unknown` for
a short local window. The client must fetch the relevant view with `fresh=1`,
show the user what Slack contains, and let them make a new deliberate action if
needed. Do not automatically resend. After every successful post, upload, or reaction,
refresh the affected history/thread as well: writes invalidate cached views,
and a reaction response intentionally has `reaction.count: null` and
`message: null`.

If a same-conversation read is already in flight when a write completes, the
service detaches that stale generation and reloads it once. If another write
invalidates the retry too, the read returns `409 slack_view_changed`; request
the view again with `fresh=1`. A write clears cached conversation-list pages as
well because Slack may reorder cursor pages after activity.

Errors use `{ ok: false, error, code, retryAfterMs? }` (`ok` on every error
since 2026-11-02, 4.5b). In particular, surface a real
`403 missing_scope` to the user; `/status` is an optimistic capability hint and
does not prove that an older Slack installation has the current scopes.

## Architecture and non-negotiable invariants

- **No message persistence.** Text lives only in bounded, TTL/LRU process
  memory. It is never written to the report-viewer state files. The activity
  index persists only identity-scoped conversation ids and Slack timestamps.
  Device-local resume preferences may likewise contain canonical destination
  ids, message timestamps, page depth, and pixel offsets, but never message
  bodies or other Slack-controlled display data. The one server-side exception
  for display data is `slack-user-names.js`: user display names, real names,
  handles and avatar URLs for ONE verified owner, in a private (0o600) state
  file that a different owner never reads. No browser storage holds names.
- **Lazy reads only.** Fetch a page when the user opens that conversation or
  thread. Do not add a background scan of every channel just to build a UI.
- **Token and viewer stay server-owned.** Cache entries and reaction ownership
  (`mine`) are scoped to the current token/viewer. Every Slack call in one
  route operation uses its captured server token. A token switch clears caches,
  command records, and in-flight work; stale work rejects with
  `409 slack_identity_changed` rather than leaking another workspace's data.
- **File bytes stay behind the same identity wall.** Browser responses contain
  only bounded metadata and Slack permalinks. Private file/thumbnail URLs are
  resolved and fetched server-side by validated file id; an opaque `mediaKey`
  partitions a short private browser cache, remains stable across process
  restarts for the same credential, and changes when the credential changes.
  Its server-only salt is persisted, but no file bytes or Slack credentials are.
  A validated Slack media `ETag` must be forwarded only after the current
  identity and file id are resolved. An authoritative upstream `304` must avoid
  transferring raw media bytes; a missing validator falls back to a safe body
  fetch.
  Never accept an upstream URL from a browser request or forward the Slack token
  to external-file providers.
- **Reads may be coalesced/cached; writes never auto-retry.** This protects
  against duplicate posts after a timeout where Slack may already have applied
  the mutation.
- **Invalidate, do not invent state.** A local post/reaction invalidates that
  conversation's cached pages and detaches matching in-flight reads. Do not
  locally add reaction counts based on arithmetic from a possibly stale
  timeline.
- **Keep message timeline and legacy notifications separate.** Existing Socket
  Mode/SSE behavior refreshes notification cards, not message bodies. Do not
  report real-time message support until a message-specific reducer exists.
- **Bound enrichment and directory reads.** `users.info` remains best-effort
  and capped per timeline read. The explicit directory paginates `users.list`
  under configured page/item caps, caps groups and custom emoji, coalesces
  callers, and uses a short identity-bound cache. Do not turn it into an
  unbounded background crawl.

## Slack setup and live check

Before testing against Slack, import/update
[docs/slack-app-manifest.yaml](../slack-app-manifest.yaml), then reinstall
the app so the connected **user OAuth token** receives the added history,
posting, reaction, directory, file-read, file-write, and read-cursor scopes. Use
the existing Slack Connect UI and its existing token persistence path; do not
add a second credentials flow.

The current manifest includes `chat:write`, `users:read`, `usergroups:read`,
`emoji:read`, `files:read`, `files:write`, all relevant conversation read/history scopes,
`channels:write`/`groups:write`, `im:write`/`mpim:write`, and
`reactions:read`/`reactions:write`.
`users:read` supplies person labels for completion, `usergroups:read` supplies
group handles for both display and completion, and `emoji:read` supplies the
workspace custom-emoji catalog. Missing one optional directory scope degrades
only that collection when another collection is available. The four
conversation write scopes authorize `conversations.mark`; `im:write` and
`mpim:write` may also support a future new direct/group-direct flow, but the
current UI does not create new DMs yet. `files:read` authorizes `files.info` and the
private thumbnail request; without it the metadata card remains usable but the
inline preview shows an explicit reinstall/reconnect notice. `files:write`
authorizes the external upload ticket and one-time completion calls; without it
the Attach control gives an explicit reinstall/reconnect notice and never
silently sends only the accompanying text. The two file capabilities remain
independent. The status route reads Slack's `x-oauth-scopes` response metadata
to advertise only file and per-conversation read-sync booleans plus the local
25 MiB limit; it never returns the raw header or credential to the browser. An
omitted scope header reports read-sync capability as unknown instead of
claiming support.
Socket Mode's existing `message.*` subscriptions continue to serve the legacy
notification system. Reaction event subscriptions were intentionally not added
because the message timeline does not yet reduce those events.

Do the first live smoke test in a safe non-production conversation after
reinstalling: list a channel and DM, load history and a thread, post a reply,
send a file-only root and a commented thread file, add and remove a reaction,
then reload with `fresh=1`. The mock probes validate
the local contract, not Slack workspace policy, token installation, or access.

## Verification runbook

Never run an isolated server using live Slack credentials. The HTTP probe
starts an isolated server and blanks token variables; it also uses a temporary
Connect-state path. Keep that property if changing the harness.

Install the locked dependencies in this worktree before testing:

```bash
npm install
npm run probe:slack   # probe-slack-all.sh — HTTP contract, message-service, heartbeat,
                      # rate-pacer, directory, messages-frontend, messages-browser, … (takes names)
npm run gate:fe       # eslint (no-undef) + deexport-internal --check + probe-fe-smoke.mjs
npm run lint:server   # Node eslint (no-undef) over the root *.js, plugins/ + scripts/**/*.mjs
node --check server.js
node --check plugins/slack/server/slack-api.js
node --check plugins/slack/server/slack-message-service.js
node --check plugins/slack/server/slack-message-files.js
git diff --check
```

The gate table in [docs/agents/slack.md](../agents/slack.md#verification-gates) (plus the
shared rows in the root [CLAUDE.md](../../CLAUDE.md)) is the authoritative map of which gate to run for a given file — run the row you touched
rather than the whole suite. `npm test` (lint + lint:server + every pure/fixture
probe) is the "is the tree green" umbrella.

Last complete backend and frontend validation (2026-07-21):

- HTTP message-route probe: **197/197 checks passed**.
- Message-service probe: **134/134 checks passed**.
- Slack heartbeat regression: **8/8 checks passed**.
- Frontend model/API probe: **92/92 checks passed**.
- Mocked frontend browser probe: **124/124 checks passed**.
- Existing frontend smoke suite: **57/57 checks passed**.
- Lint, Node syntax checks, and `git diff --check`: passed.

`npm run lint` does not lint these backend modules, which is why the explicit
Node syntax checks remain required. If a future change adds substantial behavior,
extend the relevant probe first or in the same patch; do not rely on a live
workspace as the only test.

## Ordered next work

### 1. Completed: build the custom message frontend

The approved direction in
[SLACK-MESSAGES-FRONTEND-DESIGN.md](SLACK-MESSAGES-FRONTEND-DESIGN.md) is now
implemented in this worktree. It preserves and replays loaded cursor depth,
uses one command ID per gesture, keeps affected conversation controls locked
until fresh source reads reconcile, never resends ambiguous writes, retries
`slack_view_changed` reads once with `fresh=1`, and isolates per-window failures.
Pinned owns reference-only browser preferences scoped by Slack identity. Wake
continues to show an honest unavailable state pending the bridge below.
The same completed slice now loads the identity-bound directory lazily, renders
known custom emoji in timelines/reactions/legacy notification previews, and
supports safe bound mention completion in every master and peer composer.

### 2. Design the Wake bridge around a canonical Slack reference

Wake/task code currently understands a conversation-level Slack reference, but
not a message or thread destination. Define a source reference that preserves
existing channel compatibility and can represent:

```js
{ conversationId, threadTs?, ts? }
```

Then define how a Wake item opens the custom message UI, lands on the specific
thread/message, and keeps an explicitly watched thread fresh. The service
already has `getCachedActivityTs()` support for a conversation or thread-shaped
reference; it is not wired into Wake yet. Do not pretend that the legacy unread
notification cache can track an arbitrary already-read thread.

### 3. Add real-time message invalidation only with a complete design

The next real-time slice should have its own message-change stream/reducer,
not a blanket reuse of notification SSE. On Slack message create/edit/delete
and reaction changes, invalidate the affected conversation/thread and emit a
small event such as:

```js
{ conversationId, threadTs: null, reason: "message_changed" }
```

Do not send message bodies over that event. Include reconnect/reconciliation
behavior and retain polling/`fresh=1` fallback. Add needed event subscriptions
(including reaction events if reaction UI must update live), probe identity and
ordering behavior, and only then change `status.realtime` to `true`.

### 4. Decide whether mutation recovery needs durability

Current command de-duplication is an in-memory ledger (roughly two minutes,
bounded size) and disappears on server restart or identity switch. That is
correct for the MVP's safety posture, but it is not durable exactly-once
delivery. If retry-after-restart must be safe, design a durable journal keyed
by identity + operation + command ID, retention/cleanup policy, and a recovery
UX before implementing it.

### 5. Consider scale/product improvements only when justified

Potential later work: a better scope-health diagnostic, directory/profile
caching policy for larger workspaces, rich message blocks/legacy attachments/link previews,
search, broader unread-state UI, new-DM creation, edit/delete, and permalinks.
These are intentionally not MVP requirements.

## Session handback checklist

Before stopping a Slack-message session:

1. Run the relevant isolated probes and the full verification runbook if you
   changed backend behavior.
2. Record exactly what changed and what remains in **Current delivery** and
   **Ordered next work** above.
3. Call out any changed API contract, Slack manifest scope/event requirement,
   or migration/reinstall step.
4. Preserve the invariants in this document, especially no token exposure, no
   persisted message text, no automatic write replay, and no premature
   real-time claim.
5. Do not commit or merge unrelated worktree changes. State the branch and
   validation result clearly for the handoff.
