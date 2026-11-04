# Slack backend (Messages, notifications reader, Socket Mode, Ask Slack) — agent guide

This doc covers the Slack backend: the `slack-*.js` modules behind Messages, the shared
transport/directory/user-name caches, the notification reader and its realtime
supervisor (Socket Mode or the events relay), per-channel notification levels, and Ask Slack (`slack-search-*.js`,
`codex-slack-answer.js`). Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).
Notification core (store, DND, OS push, watchdog): [notifications.md](notifications.md).
Paths (3.19): modules in `plugins/slack/server/`, probes in `plugins/slack/probes/`.
3.20a: server.js's Slack block is that dir's `index.js` (`register(ctx)`), named `index.js` below; 3.21: its FE client, `client/` (4.28b: modules in `legacy/`, markup in `markup.js`).

## Module map

`slack-*.js` — the Slack backend as DI modules; `index.js`
holds only the Slack routes (thin adapters), the DI wiring, the change broadcast
(5.19: the `slack` events topic + the deprecated SSE's `slackEventClients`),
and the Messages write path: `slack-api.js` (Web API client,
`SlackApiError`, raw file reads), `slack-message-service.js` (the Messages
backend composition root: normalized reads, coalescing, writes/uploads; composes
`slack-message-normalize.js`, the pure shape normalizers + constants, and
`slack-message-cache.js`, the time+size-bounded `TimedLruCache`),
`slack-rate-pacer.js` (the proactive token bucket both Slack surfaces acquire
through; interactive preempts background), `slack-socket-heartbeat.js` (realtime
socket liveness watchdog), `slack-event-delivery.js` (realtime delivery
counters + the "Slack stopped sending events" detector, below),
`slack-events-relay.js` (the events relay's laptop half, [slack-relay.md](slack-relay.md)), `slack-display.js` (mrkdwn → display text,
mention/broadcast detection), `slack-message-files.js` (file normalization +
preview limits), `slack-notify-levels.js` (per-channel level policy, below),
`slack-desktop-link.js` ("Open in Slack" in the desktop app, below).

## Sub-features (3.20b)

Decided once per boot ([plugins.md](plugins.md)'s owner map). A route joins
its feature by `ctx.router.feature()`, a worker's timers by
`ctx.timers.feature()` (`/api/plugins` `features.<f>.timers`). 5.26: the
`every()`s `slack.{notif-recovery,wake-poll,search-expiry}` (`/api/diagnostics`;
the last on `ctx.timers`): each stop path cancels its own, or a restart throws
`already registered`. Off, its routes
are the host's 503 `plugin_feature_disabled` stub and none
of its workers or timers start. Always served: `/messages/status`,
Connect, the SSE stream, the telemetry and `_test/{telemetry,non-ok-body}`.

| feature | on when | routes | workers |
|---|---|---|---|
| `messages` | with the plugin | the rest of `/messages/*` (Wake, threads, a conversation's reads and writes, files, reaction, `/messages/search`) | the Wake manager, its poll and `afterTasksStart` hook |
| `notifications` | with the plugin | `GET /notifications`, dismiss, clear, `channel-directory`, the reader's `_test/*` | the reader's recovery tick and catch-ups, the connector, the backlog floor |
| `realtime` | with the plugin | none | the supervisor, heartbeat and relay inbox; off: `socketDelivery.transport` `off`, the reader polls |
| `askSlack` | with the plugin and a `codex` (`requires.tools`) | `POST /ask` | the Codex runner (off: pathless, `codex_unavailable`) |
| `desktopOpen` | the flag, the primary, macOS (Open in Slack) | `POST /api/slack/open` | none |
| either `messages`, `notifications` | | `/notifications/{channels,mode,threads,thread}` | the follow sync, the WAKE activity source |
| either `messages`, `askSlack` | | `/messages/{directory,conversations}`, the Ask Slack page's `/search*` (no Codex) | the search service |

The owner has all five on; only `desktopOpen` has a row (the first three: the
manifest default alone). `realtime` with no credential connects nothing
(`transport` `socket`, `enabled` false, as before). The FE (3.21, `host.features`):
the chip, its poll and refresh need `notifications`; the push `notifications`, or
`messages` + `realtime` (Messages' live hints); Ask Slack's page, `?` and tab
`askSlack`.

## Shared Web API plumbing and name caches

### `slack-common.js`

The import-free Slack leaf:
the id/conversation/timestamp regexes + shape validators (`isSlackIdShape`,
`isSlackConversationId`, `isSlackTimestamp`), the string-safe ts converters
(`compareSlackTimestamps`/`slackTimestampToMs`/`slackTimestampToIso`),
`safeHttpUrl(v, { maxChars })`, `MAX_DISPLAY_MENTIONS`, the app-id pair
(`isSlackAppId`, `slackAppIdFromAppToken`: the app id an `xapp-` token embeds),
and the
`slackUserToken(env)` getter (`env` required: `index.js` passes
`credentialEnv`, [secrets](secrets.md)). `SLACK_API_TOKEN` is the live name;
`SLACK_API_KEY` a legacy alias set nowhere in this repo (the store resolves it;
`scripts/dev.sh`/the probe harnesses blank it).

### `slack-transport.js`

ONE Slack Web API envelope for BOTH surfaces over the
single `createSlackApiClient`:
`createSlackTransport({ api, pacer, cooldowns, telemetry, noteBackoff, enabled,
active })`: cooldown fast-fail, shared pacer slot, one
telemetry record, and the notification lane's non-enumerable payload decorations
(`retryAfterMs`/`slackMethod`/`slackCooldownKey`) + 429-forcing/backoff. Two
cooldown modes: `"always"` (notification lane, self-throttles even in probe
pass-through) vs `"when-active"` (message lane). Also exports
`createSlackMethodCooldowns` (the reactive per-`${fingerprint}:${method}` cooldown
map). `SlackApiError` has `slackError`/`slackMethod` alias getters over
`code`/`method`; the client's `get` takes `{ retries, okFalseAsPayload }`;
`fetchImpl` is the resilient fetch with `retries:0` so the client's loop is the
only retry layer. Pacer exemptions (unpaced) are listed in
`slack-rate-pacer.js`'s header: `getRaw`, `uploadExternal`, `apps.connections.open`
(auth.test is paced-interactive, special-tier).

### `slack-directory.js`

ONE shared profile + usergroup + channel-name cache for BOTH
Slack surfaces: `createSlackDirectory({ api,
normalizeProfile, now, …ttls })` → `getProfile`/`resolveUserName`/
`resolveUserProfiles`/`resolveUserGroups`/`fetchUserGroups`/`seedProfile`/
`knownProfile`/`knownProfiles`/`seedKnown`/`cachedConversationName`/
`seedConversationNames`/`invalidate`/`adoptIdentity`/`clear`.
index.js injects its one instance into `createSlackMessageService`; the
notification lane's `slackResolveUserName`/`slackResolveUserGroups` are thin
wrappers over it (identity-currency passed as `ctx.identityIsCurrent` so a late
resolve after an identity change can't write the next identity's cache). Stores the
canonical `compactUserProfile` (`display_name`, `real_name`, `name` = the handle,
avatar); every label goes through `slackProfileLabel` (`slack-common.js`):
`display_name`→`real_name`→handle→id, so a name never flips form between paths.
**Names are sticky (stale-while-revalidate):** an expired profile/group is kept
and served (`knownProfile`; `cachedProfile` stays fresh-only) while a refresh
runs; a failed, aborted, timed-out or paced refresh returns the stale value (also
one a same-identity `invalidate()` severs — only a hard `clear()` withholds it),
and only a definitive Slack failure (`user_not_found`, …) is negative-cached — a
local abort/timeout/429 never is (incl. the client's own deadline, a
`SlackApiError` whose cause is the `TimeoutError`). A caller joining an existing profile/group
lookup can stop waiting on its own signal without canceling the original
caller's request or its cache fill. Two resets: `invalidate()` (same identity —
a Messages reconnect, the first viewer since boot) aborts flights and bumps the
generation but KEEPS every name as stale; `clear()` (a different owner) wipes
everything. `adoptIdentity("TEAM:USER")` records the owner and hard-clears only
when a DIFFERENT owner was already set. Its `onProfile` hook reports every fenced
write so `slack-user-names.js` can persist it. Channel names are memory-only,
bounded to 2,000 entries, and learned from existing user-token
`users.conversations`/`conversations.info`
reads on both transport lanes; index.js fences seeds by identity and directory
generation. They cost no extra API calls and outlive profile TTLs, so known
channels do not fall back to IDs during metadata refresh.
`clearSlackUserNames()` (directory `clear()` + store `unbind()`) and
`clearSlackMessageCache()` hard-clear; the Messages service's `setViewerId`
(first viewer) and `refreshConnection` only `invalidate()`.

### `slack-user-names.js`

The directory's durable tier: `createSlackUserNameStore({
path, writeAtomicJson, createDebouncedSaver, chmodPrivate, backupDir,
onStateProblem, … })` → `{ load, bind, unbind, record, flush, purge, stats,
fileIdentity, boundIdentity }` over private (0o600, atomic, strict chmod on
load) `STATE_DIR/slack-user-names.json`
`{version:1, identityKey:"TEAM:USER", users:{U…:{d,r,n,a?,s}}}` — display name,
real name, handle, avatar URL, lastSeen; NEVER a token, email, title or raw
payload. ONE identity per file: binding another identity forgets the names (the
next save rewrites it). Bounded: 5,000 entries (LRU by lastSeen), 90 days, 4 MiB
(load: [state-files](state-files.md#per-store-rules)); an unchanged name (same
label + avatar, whatever the users.info/users.list field shape) re-saves at most
daily. index.js:
`adoptSlackUserNameIdentity(key)` = `directory.adoptIdentity` + `seedKnown(store.bind
(key))` (restored names are STALE: shown at once, refreshed by the next read;
only names learned BEFORE the confirmation are recorded, so a boot never
re-stamps a restored name's lastSeen and the 90-day expiry still applies),
called at every identity confirmation (Messages status after `setViewerId`, the
notification read, Connect) and at BOOT under the notification-cache restore's
fence (token present, no credential-fingerprint mismatch, the file's identity =
the persisted owner, and `lastGood`'s owner when one is recorded). The directory's
`onProfile` records only
while the directory's owner equals the store's bound identity. Flushed through
the lifecycle table (shutdown and exit). Response copies (`cloneReadResponse`) also
hand the browser known labels it may lack (Slack Connect guests, people past the
users.list cap): `label` on a `@member`/id placeholder mention and `userLabels`
on a reaction; displayText is never rewritten. Ask Slack's citation hydration prefers a
known name too.

### App marks on messages (`sentVia`, `author.isApp`)

Slack's "Sent using <app>" and APP marks, as `normalizeSlackMessage` emits them
(`slack-message-normalize.js`) and `slackMessageAppDisplay` +
`renderMessageAppBadge` / `renderMessageSentVia` paint them: APP beside the
author in the meta row, and "Sent using <app>" as a small muted footer line
(after its text, shared messages and files; UI font,
never the body's monospace), the way Slack draws it, so it never reads as part
of the message. Live shapes (2026-10-16): a person posting through a connector (Claude,
Cursor) carries ONLY `app_id`, no `bot_id`/`bot_profile`; this server's own
sends carry `app_id` + `bot_id` + a `bot_profile` with no `user_id`; an app's bot
user posting as itself has a `bot_profile.user_id` equal to `user`. So
`author.isApp` = bot_message, user-less bot, or that self-naming profile (legacy
`isBot` stays "any bot_id", which a person's app post has too), and `sentVia` =
`{ appId, name }` for every other `app_id` message. `name` is the
`bot_profile.name` of that same app, else null, and the browser names it from
the directory's bot user for that app (`appId` = `profile.api_app_id`, healed at
render time like author names). A person's app-posted message never takes the
app's `bot_profile` as its author. The viewer's own sends through this server's
app (`ownAppId`, read live off `SLACK_APP_TOKEN`, else the events relay's app
id; scrubbed, so empty, on isolated instances) carry no `sentVia`. Slack's own MCP server also STORES its
label in the message: a trailing `context` block holding only
`*Sent using* <@BOT_USER>` plus the same words on the end of `text` (all of
`text` for a file it uploaded). A message with a `sentVia` sheds both
(`slackSentUsingLine`, before display content is built), so the body is the
person's words, an agent's file upload has no text, and an edit starts without
the label; any other shape, or that line on a message with no `sentVia`, keeps
Slack's text exactly. The line's mention, named from the read's profiles, rides
along as `sentVia.statedName` (present only when a line was shed), the
browser's last resort after `name` and the directory's bot user for the app id,
since anyone can write that line. Saving an edit here is a text-only
`chat.update`, which drops Slack's stored line upstream; the footer
here still shows, because `sentVia` comes from `app_id`. Wake fingerprints hash
the normalized `text`. Not changed: notification cards
(no sender line; a file-only agent post's card still reads Slack's stored line),
shared-message cards and search hits, which draw Slack's text as sent. Gate: the `slack-message-normalize.js` row
(`probe-slack-message-service` pins the shapes, the stored-line cases and the
live `ownAppId` read, `probe-slack-messages` the `index.js` wiring,
`probe-slack-messages-browser` the badge, the footer's place and its type).

## Notification reader and Socket Mode

### Self-healing delivery

**Slack delivery is server-self-healing, not browser-owned.** It lives in DI
modules: the realtime ws
lifecycle in `slack-socket-supervisor.js`, the read/refresh/recovery/revalidate/
target-refresh orchestration in `slack-notifications.js`'s
`createSlackNotificationReader`, the durable state in `slack-notif-state.js`, and
the one Web API envelope in `slack-transport.js`. Socket Mode is a
supervised connection: `apps.connections.open`, WebSocket open, and Slack
`hello` each have deadlines; a stuck/half-open generation is terminated and a
fresh URL is requested with bounded backoff. Every outage edge triggers a
bounded REST catch-up, backed by a 6-scan/4-enrich/4-thread rotation every 10s
while Socket Mode is down. With a healthy socket, a
12-scan/6-enrich/4-thread window rotates every 60s; the broad
80-scan/25-enrich/30-thread reconstruction runs every 5m as the authoritative
fail-open backstop. Tune those cadences with
`SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS`, `SLACK_NOTIF_SERVER_REFRESH_MS`, and
`SLACK_NOTIF_FULL_REFRESH_MS`; `SLACK_NOTIF_READ_TIMEOUT_MS` bounds an entire
fan-out (8s default, below the widget's 10s request timeout). Pacer waiters carry
absolute expiry times so wake-time callbacks cannot grant already-expired work
before its delayed timeout runs. Recoverable broad
reads retry at 2/4/8/16s. A
message event takes an independent exact-target fast lane
through the normal card builder (conversation/thread only), so it never waits
behind or schedules the throttled ~100-call broad reconstruction.
Socket cards use the shared channel-name cache immediately. Newly learned names
silently update current card titles without waiting for pending history reads;
changing a title preserves the card's provisional authority and alert state.
Socket previews resolve member mentions from the shared profile cache; cold
names get a bounded realtime lookup independent of message history. A late
result can update only the same still-current provisional card's preview,
without advancing activity, promoting authority, or sending another alert.
Silent Slack metadata deltas/snapshots also patch an existing toast at the
same activity timestamp in place; they never restart its timer or revive it.
Slack `Retry-After` is credential+method scoped, so a throttled thread proof
cannot block an unrelated DM refresh. Full-read triggers share one single-flight
refresh with one queued follow-up; target batches use their own bounded queue.
A correctness read that finds activity the
current Socket generation did not deliver publishes the recovered card first,
then recycles that socket (Socket-only generation+timestamp evidence; the REST
activity index cannot mask a miss), except while Slack is sending no events at
all (`slack-event-delivery.js` below: then one recycle per 30 min). Every capped window is an OBSERVATION,
never a replacement snapshot: windows rotate, valid cards are retained until an
8-card proof pass positively confirms read/inaccessible, and partial failures
fail open. An identity-scoped `lastGood` union (plus canonical-store bootstrap
for the pre-lastGood rollout) prevents restart/window flicker. Credential
fingerprints gate cold reuse; an authenticated viewer change forgets Slack
live/history, watermarks, levels, follows, and cache before same-id rebirth;
the store's per-source generation fence prevents an already-running old-owner
reconcile from repopulating that namespace afterward.
`REPORT_VIEWER_SLACK_NOTIF_RECOVERY=0` disables only the server floor/retry
timer (isolated message-backend probe seam; default-on in the live service).
A `dev.sh` server reads no `.env.local` credential (dev mode);
`SCRIPTORIUM_DEV_SLACK_SOCKET=1` (either spelling) sets
`DEV_ALLOW_UPSTREAM`: the real Web API + Socket Mode (or the events relay) with
the tokens exported in that shell or Connected there, competing with live
:3777 for its events, so reproduce Slack bugs with the notif probes' `_test`
seams instead.

### The isolation wall

Slack is one integration under the upstream guard (2.11, foundation.md: the
primary reaches real Slack, a dev instance only with
`SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1`, a probe only loopback fakes). At boot
`server.js` suppresses each held key whose upstream is refused
(`upstream-refused`):
- the Web API token unless `REPORT_VIEWER_SLACK_API_BASE` is loopback;
- the app token unless `SLACK_CONNECTIONS_OPEN_URL` is loopback;
- the relay pair unless the relay URL is loopback ([slack-relay.md](slack-relay.md)).

One warning names what was disabled, the mode and reason, and the fix
(`upstreamRefusedWarning`), e.g. `Slack Web API and Socket Mode disabled for
isolated state (this instance is dev: …). If this is your main server, set
SCRIPTORIUM_MODE=primary in its service env …`; a probe's ends `A probe
instance only reaches loopback fakes.` (`probe-slack-messages`,
`probe-notif-slack-relay`). Connect answers 403 `upstream-refused` with the
same words (`upstreamRefusal`: `Slack Connect is disabled for isolated state
(…)`; `probe-slack-messages` pins it), and the socket supervisor's refusal of
a non-loopback target logs `Disabled for isolated state: refused a
non-loopback <transport> target.` and suppresses that credential
(`onUnsafeUrl`). A Connect that passes the wall stores its tokens in
`secrets.json` (409 first when an env value would hide them), which lifts a
suppress on those keys ([integrations](integrations.md)).

### Thread discovery and the thread probe budget

Slack has no "list my threads" call. Thread cards come from exact Socket targets
and from a persisted registry (`slackNotif.durable.threads`, at most 100 roots,
14-day age-out except followed) that Socket Mode (every reply), Messages
timeline reads, follows and the REST sweeps feed. Each REST read probes a
bounded set of roots with `conversations.replies`: 30 in the 5-minute broad
read, 4 in the 60s window and in every socket catch-up/outage rotation. That
bound never grows (Tier-3 limits). `planSlackThreadProbes` fills it in tier
order (an exact Socket target read probes only its targets):

1. **DM/group-DM roots REST discovered** (`conversations.info.latest` names a
   thread reply, or a history root's `latest_reply` equals the DM's latest).
2. **Pending channel roots** (2026-10-22,
   `discoverSlackChannelThreadsFromSlices`). A channel's `conversations.info`
   has no `latest`, so its unread history slice is REST's only view of channel
   thread activity (before, REST discovery was DM-only: a silent
   socket meant no channel thread card). Every read, a Socket target read too, registers each
   slice root that has replies with its honest hints (`subscribed`; participant
   = root author, in `reply_users`, or mentioned in the root), as a healthy
   socket would have. A root whose newest reply the registry had not seen
   joins `slackNotif.pendingChannelThreads` (volatile, identity-scoped, a
   subset of the registry) and stays there until a probe reads it without a
   failure, so an overflowed root or a failed read is retried next sweep
   instead of losing its novelty to its own registration. It leaves pending
   when it can no longer produce a card (read on its own `last_read`,
   dismissed here, priority >1, muted and not followed, aged out) or after 3
   planned tries. Pending roots take at most ceil(cap/2) slots, after the DM
   roots (so they never starve DM discovery), strongest signal and newest
   reply first; `buildSlackThreadCard` still decides the card. This sweep's
   registry tier skips a slice root read on its `last_read` or dismissed here.
3. **The registry** (`selectSlackThreadCandidates`). Weak roots (priority 3/4,
   unsubscribed or unknown) keep floor(cap/8) slots (3 of 30, none of 4): the
   head probe is the only way a stale `subscribed: false` hint learns Slack
   auto-subscribed the viewer on a mention, and those roots feed the full
   sweep's 4-key unsubscribed mention recovery. Of the remaining `strong`
   slots, followed threads take max(ceil(strong/2), strong - P) while P
   subscribed/participant (priority <=2) unfollowed roots wait, every strong
   slot when none waits; those P roots get the rest, then weak roots any
   leftover. Each tier is one channel-fair round-robin list that rotates
   across sweeps when it overflows, so a channel's turn always takes its next
   unselected root. (Amends "followed get first claim"; follows still never
   grow the bound.)
   The Messages recent-threads index runs the same selector with its own
   offsets (`slackNotif.offsets.messagesThreadIndex`); sharing the sweeps'
   reset their rotation on every page reload.

**Known limits:** a channel thread whose root is older than the channel's read
cursor is outside the unread slice; if the registry never learned that root
(Socket silent since before its first reply, never opened in Messages, not
followed), REST cannot discover it. A restart drops the pending set; the
registry's subscribed tier reaches those roots instead. A head that lags the
slice's reply settles without a card; the registry rotation retries it.

### `slack-notif-state.js`

Durable state for `slack-notifications.json`:
`createSlackNotifState({ path, writeAtomicJson, createDebouncedSaver,
normalizeThreadActivityTs, lastGoodCap, backupDir, onStateProblem })` → `{ load(),
save(snapshot), scheduleSave(getSnapshot), flush(), purge(snapshot),
forgetUnknown(), isReadOnly() }`. `load()` reads through `loadStateFile`
([state-files](state-files.md#per-store-rules)) and owns the v2–v5 upgrades (v2→v3
dismiss drop, `normalizeSlackChannelLevels` v5→v6, v3/v4 thread-registry
adoption); `save()` writes v6 INCLUDING the `mentionsOnly` legacy alias
through the atomic writer; `scheduleSave`/`flush` wrap `createDebouncedSaver` at
500ms. `restoreSlackNotificationCacheFromDurableState`
stays in index.js and runs in `register()` — `load()` is synchronous so the
restore precedes the first socket snapshot (boot is silent). The live state is
the `slackNotif` object in `index.js`.

### `slack-socket-supervisor.js`

The realtime ws lifecycle (Socket Mode or the
events relay, [slack-relay.md](slack-relay.md)): `createSlackSocketSupervisor({ getCredential, openSocketUrl,
WebSocketImpl, heartbeat, onFrame, onReady, onDown, onRestart, activitySnapshot,
label, reconnectFloorAfterClose, … })` → `{ connect, restart, stop, observation,
setActivityBaseline }`; an open result's `wsOptions` (the relay's bearer header)
reach the `WebSocket` constructor. Owns the
12 socket-lifecycle lets (connect/reconnect/restart/stop + generation fencing +
the hello/handshake deadlines); frame handling, the ready/down catch-up
(`slackSocketNeedsReadyCatchup`) and the activity index stay in index.js as
callbacks. LOAD-BEARING: `restart()` bumps the generation BEFORE terminating the
old ws, so the dying socket's close is fenced and fires no `onDown` — `onRestart`
is the only catch-up on that path. Restart/stop also abort the old generation's
pending `apps.connections.open` request, including retries. Also exports `openSlackSocketUrl` (the
`apps.connections.open` retries:2 resilient path) used by BOTH `connect()` and the
Connect route (fixing the first-attempt-after-wake failure).
`/api/slack/messages/status` still HARDCODES `realtime:false`; its `socketMode`
is the realtime connection's readiness on either transport, and it carries
`socketDelivery` (below).

### `slack-event-delivery.js` (Slack stopped sending events)

Slack can DISABLE an app's event subscriptions while its Socket Mode connection
stays healthy (hello, pings and refresh disconnects all normal): more than 95%
failed deliveries over 60 minutes, for an app getting at least 1,000 events an
hour, turns them off with an email to the owner, and re-enabling them is
manual, in the app's Event Subscriptions settings. A Socket Mode app hits it
when no connection is open for about an hour (laptop asleep, server down).
Before 2026-10-22 it showed only as late cards plus a "missed by Socket Mode
... reconnecting" warning every few minutes.
`createSlackEventDeliveryMonitor({ now, windowMs, reconnectGapMs,
recycleBackoffMs, recentProofMs, isEnabled, onSilentChange, log })` is pure, in-memory state
(a restart re-arms it). **Counters**, per generation (newest 4, kept as
`recentGenerations`) and since boot:
frames, hellos (+ Slack's `num_connections`: more than 1 means another consumer
splits the events), `events_api` frames, message events, frames the identity
check drops, events not explicitly authorized, retried envelopes
(`retry_attempt > 0`, last `retry_reason`), disconnects (+ reason), REST
missed-activity proofs, event targets the exact-target lane gave up on, and the
last `events_api` time. `handleSlackSocketFrame` counts each frame BEFORE the
identity drop; the supervisor's onReady/onDown/onRestart and the heartbeat's
observe-only `onStale` hook (called just before `slack-socket-heartbeat.js`
itself terminates a half-open socket; no caller can replace that terminate)
feed the socket span; the reader's `recycleSlackSocketIfRealtimeMissed`
feeds proofs and `requeueUnprovedSlackEventTarget` gives-ups (now logged).
`summary()` rides the recycle warning line. **Detector**: silent when the
socket is ready and has been ready across the whole window
(`REPORT_VIEWER_SLACK_EVENTS_SILENT_MS`, default 20 min, 0 = off; the span
survives a reconnect gap of up to 60s, i.e. our own recycle or Slack's refresh,
but restarts after a longer outage or a heartbeat death), no `events_api` frame
arrived in it, and REST correctness reads kept proving missed activity ACROSS
it: the first and the latest miss inside the span are at least a window apart,
and the latest is at most 5 min old. One stray miss (a reconnect race, a
late-registered event) followed by a quiet workspace never trips, since a
quiet workspace sends no events either; in the 2026-10 incident misses came
every few minutes, so it declares about a window after the first one.
Evaluated after every correctness read. Then ONE `system:slack-events-silent`
card ("Slack stopped sending live events", a fixed body, `deepLink`
`https://api.slack.com/apps/<appId>/event-subscriptions` with the app id from
`SLACK_APP_TOKEN` (on the relay, else the relay's), else `https://api.slack.com/apps`,
and `raw.linkLabel`): a system card, so never OS push; the watchdog treats it as
auto-resolving and offers the link in its toast and dropdown. Missed-activity
recycles back off to one per 30 min (logged once per generation); the
heartbeat's half-open repair never goes through this path. The first
`events_api` frame of any kind clears the state and the card, as does an
evaluate with no app token. Both also clear a card a previous process left
live in the store: across a restart that card stays unread without alerting
(boot and snapshots never alert) until then, and its clear is logged. A
Connect with a different app's token resets it. Inert on
isolated instances (the wall suppresses `SLACK_APP_TOKEN`); the probes drive it with a
fake `xapp-` token against a loopback socket. On the events relay it runs the
same, with relay wording ([slack-relay.md](slack-relay.md), Status). **Operator view**:
`GET /api/slack/messages/status` carries `socketDelivery` = `snapshot()`
(`transport`, counters, socket span, recycles, silent state; no ids, tokens or
content); an older server omits it, and nothing in the browser reads it.

### `slack-notifications.js`

It holds the reader's
pure card builders `buildSlackConversationCard(item, ctx)` /
`buildSlackThreadCard(t, ctx)` (every free variable, state to callbacks,
arrives through one `ctx`), the pure
URL/failure/target-key helpers, `slackMessageIs{ConversationVisible,
NotificationActivity}` + the `SLACK_NOISE_SUBTYPES`/`SLACK_REALTIME_IGNORED_SUBTYPES`
sets (imported back by index.js), `rankScanCandidates` and the thread
discovery/probe-budget helpers above. `createSlackNotificationReader` is the
reader ORCHESTRATION over index.js's `slackServices` (4.22a: sealed `transport`,
`identity`, `names`, `notifState`, `cards`, `readState`) plus `notifications`,
`limits`; index.js builds it once (`slackReader`), and the routes, the
socket handler and `shutdown()` call its API (`read`/`ensureFresh`/
`fullRefreshDue`/`noteCooldown`/`performTargetRefresh`/`publishSocketEvent`/
`refreshConversationNames`/`enqueueEventTarget`/`requestSocket{Down,Ready}Catchup`/
`retireTrackedThreadIfUnfollowed`/`startRecovery`/`stop`). Logic functions stay
≤150 lines (named phase helpers) except that DI root; a read runs
`{discover,enrich,reconcile,emit}SlackNotificationRead` (4.22b; tests:
`test/unit/slack/`).

**Reads on another device** (2026-10-29). Slack pushes no read-cursor event,
so `revalidateSlackCache` re-asks Slack about shown cards (8 per pass,
rotating) and resolves the proven-read ones `read-upstream`. Triggers: a
returning tab's non-cached GET; a clean full read (cards it no longer saw);
the recovery tick, 60s (`SLACK_NOTIF_REVALIDATE_MS`) after any check with no
read in flight. A tick failure never arms the broad recovery read; a proof
pass judges only its own failures. `[slack-revalidate]` lines name the cards
a check cleared; failure and unclean-full-read lines log at most per 10 min.
A DM thread read elsewhere moves only its thread cursor (the DM stays
unread): that cursor is the proof (no card, no watermark; 2026-10-30).

### Per-channel notification levels (`slack-notify-levels.js`)

The level, pure:
`all` (default, stored as ABSENCE) / `mentions-broadcasts` (@you or
@channel/@here) / `mentions` (@you only) / `muted` (nothing). Slack's own
per-channel prefs need the legacy `read` scope granular apps can't request, so
the level lives in `slack-notifications.json` (v6 `channels: {id:{name,level}}`;
the v5 `mentionsOnly` map migrates losslessly to `mentions-broadcasts` — its old
gate was mention-OR-broadcast — and is still WRITTEN as a legacy alias so a
rollback degrades to noisier, never broken). **ONE predicate
(`slackChannelCardPassesLevel`) both builds and RETRACTS**: filtering the source
alone is not a mute, because `reconcile()` is discover-only, the Slack connector
has no `probe()`, and no type rule expires dm/mention/thread-reply — a card that
merely stops being reported lingers `unread` and keeps toasting
(`decideAlert` returns `toast:true` for every priority). So the mode endpoint
retracts the cards the level map PROVES silenced (+ a backstop in the
connector's `readSlack`). The proof is never a card's ABSENCE from a read —
that would let one empty/failed read wipe every live Slack card, and the
endpoint's cache reset makes exactly that read happen. Counts ride on each card
so retraction re-applies the build decision without re-reading Slack; a
pre-split card carrying no counts is retracted only by `muted`.
**Retraction is a watermarked DISMISS, never `resolve()`** — Slack is a
SNAPSHOT source (same card, same `latestTs`, every poll, until the message is
read), and `resolve()` only reopens on a strictly ADVANCED ts: resolving would
keep the card hidden past an un-mute and then, once `resolvedRetentionMs`
evicted it to history, let the next reconcile re-create it as NEW and re-buzz
(unrecallable OS push) for a message already dealt with. Dismissed entities are
eviction-exempt for this reason. Channels only (DMs/group DMs always
notify, as in Slack). Exception: a followed thread (durable `threadSubscriptions`
in `slack-notifications.json`) overrides the level, even `muted`
(`slack-notifications.js` `threadCardSilencedByLevel`); `revalidateSlackCache`
and retraction must honor the follow, and retraction the card's `subscribed`
flag. A follow also subscribes the thread in Slack (2026-10-30,
`subscriptions.thread.add`) so reads elsewhere clear it. `upstream`
(`added` stored before the send, `existing`, `failed`) gates unfollow's
remove (first; must succeed); nothing retries; unrecorded ones settle
at boot (`[slack-follow]`). Socket-lane cards for channels you have not joined are suppressed unless
they @-mention you or @channel/@here, or are in a thread you follow or are
subscribed to (`slackSocketChannelSuppressed`; membership comes from complete
`users.conversations` reads and fails open). The FE (`client/legacy/slack-notify-levels.js`) holds LABELS
only, and `client/legacy/slack-level-menu.js` is ONE fixed-position portal shared by
both surfaces — both hosts clip (the widget dropdown scrolls, the Messages nav
list clips on both axes), and one portal also means one open menu for a channel
that has both a card and a roster chip. A channel that never produced a card is
reachable from the widget's **"Mute channels…"** picker (a dropdown mode like the
connect form: its filter survives re-renders, its keydowns never reach a page's
bare keys, and a level picked from its menu keeps the dropdown open). It lists
`GET /api/slack/notifications/channel-directory`: every joined channel (never a
DM) from a channels-only `users.conversations` walk on the interactive lane,
capped at 10 pages (`complete:false` past that), cached a minute per
credential+identity and dropped by `clearSlackMessageCache()`; levels still come
from the FE projection, not that response. Muting HIDES the channel and its threads
from the Messages nav — except the row under the cursor, so its mouse-accessible
level control stays usable for undo — behind a `N muted` reveal, and search
deliberately still spans muted channels. Muting is pointer-only: no direct
keyboard shortcut, and keyboard activation of the destructive menu option is
ignored. Bare `m` consistently opens or closes Messages.

## Open in Slack (`slack-desktop-link.js`, `POST /api/slack/open`)

The module is pure + DI (the `slack-common.js` validators and node
built-ins only). `buildSlackDesktopUrl(body, teamId)` turns `{ conversationId?,
ts?, threadTs?, fileId? }` (strings; unknown keys, a body's team among them,
ignored) into `slack://open[?team=T]`, `slack://channel?team=T&id=C[&message=TS]
[&thread_ts=ROOT]` (threadTs alone: message = thread_ts = the root) or
`slack://file?team=T&id=F`, params in that order. Timestamps are dotted 10.6, a
file takes no conversation or message, and a channel/file target without a valid
`T…`/`E…` team is `{error:"no-team"}` (the app drops a link with no team).
`openSlackDesktopUrl` re-checks the shape and runs `execFile("open", [url])` (no
shell, no `-g`), never throwing: exit 0 is ok; the 8s timeout's kill is `{ok:true,
pending:true}` (Slack is cold-launching, and a fallback would open it twice); any
other failure (exit 1 `-10814` when no app claims `slack:`, ENOENT) is ok:false.

The route is JSON-only (415 otherwise). It takes the team from the server,
synchronously and with no Slack call (`slackMessageStatusCache`'s workspace, else
the persisted activity identity while a token is set), so the browser's fallback
`window.open` stays inside its click's user activation. Answers: 200
`{ok:true[,recorded|pending]}`; 200 `{ok:false, error}` (no team = "Slack isn't
connected.", no app); 400 for bad input; never the URL. It is the `desktopOpen`
feature's (3.20b; was `config.js`'s rule): the
`REPORT_VIEWER_SLACK_DESKTOP_OPEN=1` flag or its setting (the owner's plist)
and the guard (primary, macOS), so no `.env.local` line makes a worktree or
probe boot launch Slack; off, the stub, and the browser opens the permalink.
The `_LOG` probe seam (`slackDesktopOpenLog`: off the primary only, as its
`ok:true` would swallow a live click's fallback) serves the route anyway,
recording `["<url>"]` lines. Every FE "Open in
Slack" (Messages, the widget, Ask Slack) goes app-first through
`client/legacy/slack-app-open.js`, keeps its https `href` and opens that permalink on
any non-ok answer (the stub, an old server's 404).

## Ask Slack (`slack-search-*.js`, `codex-slack-answer.js`)

`slack-search-{model,history,service,routes}.js` — Ask Slack's permission-aware
Real-time Search boundary. `index.js` injects the existing verified Slack
identity and shared interactive transport (POST reads, no retries). The service
requests public/private channels and DMs/group DMs according to verified user
search scopes (unknown grants stay public-only; Slack manages private consent).
It bounds transient evidence, fences cursors/answers by identity and grants, and limits queries
plus pagination to 10/minute/user. History saves original questions/filters/prior
user questions plus retrieved messages and verified answers, capped at 50 questions
per workspace/user in private atomic JSON. Result snapshots are bounded (400 KiB
each, 10 MiB per identity, 12 MiB total); oldest results expire before their inputs.
History lists carry metadata only; opening rechecks identity and grants before
restoring an answer and sources into a fresh context without repeating research.
Run generations prevent deleted, cleared or superseded entries being overwritten
by late completions.
`slack-search-research.js` owns a per-answer authenticated loopback MCP bridge
to Slack's official MCP server: only search, channel reads and thread reads,
with captured identity, cancellation, selected filters, and six-search/twelve-call
bounds. The shared service budget includes follow-up searches. Slack credentials
stay server-side. `slack-search-evidence.js` verifies newly cited MCP candidates
against exact Web API message reads and canonical permalinks (no read receipts).
Source-proof failures are collected without discarding the other verified
messages. The service can rewrite the answer once from verified evidence only,
without the rejected draft or research tools, under the original deadline and
identity/cancellation fences. Authentication and access failures still stop it.
`codex-slack-answer.js` (through `codex-runner.js`) runs the real CLI with the existing Codex login (any
OpenAI login, ChatGPT or an API key, never Bedrock; no `forced_login_method`, phase 0 0.7c), `REPORT_VIEWER_CODEX_MODEL` (unset: no
`--model`, so the CLI's built-in default)/low, repeated restricted tool exchanges, and ephemeral output; it never uses the
terminal shim. `client/legacy/slack-search{,-view}.js` owns the dedicated page;
previous surfaces remain inert with their geometry and drafts intact. Leaving
Ask Slack keeps its current request, evidence and drafts in memory. A new
search, explicit cancellation, connection change or page unload can stop a run;
reopening verifies identity and grants before revealing retained content. Search previews
never use Messages read-sync. The same service also backs the Messages `/`
overlay's message search: `quickSearch` at `POST /api/slack/messages/search`
(`slack-search-routes.js`, on Messages' path for its FE client) sends one
keyword RTS page (`disable_semantic_search`, no context) per call, takes at most 6 of the shared 10/minute budget (`quickLimitPerMinute`), caches
results 60s in memory, issues opaque cursors, and writes no history or contexts.
Hits name themselves from labels the directory already knows
(`resolveQuickSearchNames`, never `users.info`). `normalizeSlackSearchMatches`
reads a reply's parent from its permalink's `thread_ts` (real RTS responses omit
`thread_ts`; a root's permalink names itself and stays parentless). Gate: the
`legacy/slack-search{,-view}.js` row + `probe-codex-slack-answer --real-cli`.

`codex-runner.js`, the shared Codex exec: [agents.md](agents.md#the-codex-exec-runner-codex-runnerjs).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `codex-slack-answer.js` | `probe-codex-slack-answer` (fake CLI, Ask Slack and the structured runner; `--real-cli` also verifies tools/persistence for both against a loopback provider using the installed CLI) + `probe-slack-search-transport` | ~9s |
| `plugins/slack/**` | `npm run probe:slack` = `probe-slack-all.sh` (28 probes; takes names, e.g. `api rate-pacer`) + `probe-events-socket` (the `slack` topic) | ~3.5 min |
| ↳ `slack-common.js` | `probe-slack-common` (pure; unit tier, in the slack group too) | ~0.1s |
| ↳ `slack-desktop-link.js` / `POST /api/slack/open` in `index.js` | `scripts/probe-slack-all.sh desktop-link` (pure build/open rules over a fake execFile, then an isolated server on the log seam: 415/400/not connected, the exact recorded argv; last, off the seam behind a recording `open` shim, the feature stub) + `probe-slack-features` (`desktopOpen`'s guard, `slackDesktopOpenLog`) | ~2s |
| ↳ `manifest.js` `features`, a route's or worker's feature in `index.js`, the `timers` seams (`slack-{socket-supervisor,wake-manager,notifications,search-service}.js`) | `probe-slack-features` (a spanning unit: the real host, fake core handles: per feature off, the route census, stubs and timers; the resolver) + `probe-unit.sh plugin-host` + `probe-plugins-all.sh slack plugins-off --only slack` + the touched module's row | ~3s + ~1 min |
| ↳ `slack-notif-state.js` | `probe-slack-notif-state` (pure; unit tier) + `probe-notif-all.sh slack-identity-recovery slack-recovery slack-window-retention` + `probe-slack-upstream-read-sync` | ~0.2s + ~38s + ~25s |
| ↳ `slack-transport.js` | `probe-slack-transport` (pure; unit tier) + full `probe-notif-all.sh` (the `_test/paced-failure`/`non-ok-body` pins ride `slack-recovery`) | ~0.2s + ~2.5 min |
| ↳ `slack-directory.js` | `probe-slack-directory` (pure; unit tier) + `probe-slack-all.sh message-service messages messages-browser` + `probe-notif-all.sh slack-recovery slack-identity-recovery slack-known-names` | ~0.2s + ~28s + ~45s |
| ↳ `slack-user-names.js` (+ its `adoptSlackUserNameIdentity` wiring in `index.js`) | `probe-slack-user-names` (pure; unit tier) + `probe-slack-all.sh directory user-names message-service messages` + `probe-notif-all.sh slack-known-names slack-recovery slack-identity-recovery` (`slack-known-names` = restart over the name file) | ~0.3s + ~60s + ~45s |
| ↳ `slack-socket-supervisor.js` | `probe-slack-socket-supervisor` (pure; unit tier) + `probe-notif-all.sh slack-realtime slack-recovery slack-relay` | ~0.1s + ~70s |
| ↳ `slack-event-delivery.js` (+ its `index.js` wiring: the `handleSlackSocketFrame` counters, the supervisor/heartbeat hooks, `publishSlackEventsSilentCard`, the status `socketDelivery` field) | `probe-slack-event-delivery` (pure; unit tier) + `probe-notif-all.sh slack-events-silent slack-realtime slack-recovery slack-relay` (`slack-events-silent` = the detector above, end to end; `slack-realtime` pins the target give-up log and counter) | ~0.1s + ~80s |
| ↳ `slack-events-relay.js` (+ its `index.js` wiring) | the `slack-events-relay.js` row in [slack-relay.md](slack-relay.md#verification-gates) | see there |
| ↳ `slack-notifications.js` (card builders AND the `createSlackNotificationReader` orchestration, incl. thread discovery + the thread probe budget; also their `index.js` inputs `slackHistoryThreadRoots`, the `slackNotif.offsets` rotations and `pendingChannelThreads`) | `probe-slack-notif-builders` + `probe-slack-thread-selection` (both pure; unit tier; the latter runs the real `thread-registry.js` and pins the selector tiers, the weak reserve, the Messages index offsets, the planner's tier order and discovery's pending rules) + `npm run test:unit` + full `probe-notif-all.sh` (its `slack-read-elsewhere` = a read elsewhere clears via the tick; `slack-thread-backup` = a channel thread card born from REST alone with the socket silent, kept current through the registry with five follows competing, and an overflowed + a failed root probed by the next read, every read inside its 4-slot bound) + `probe-slack-all.sh upstream-read-sync messages message-service wake-routes` + `npm run gate:fe` (widget payload byte-stable) | ~0.2s + ~42s + ~53s + ~25s |
| ↳ `slack-message-normalize.js` / `slack-message-cache.js` | `probe-slack-all.sh message-service messages messages-browser upstream-read-sync` (`probe-slack-message-service` covers both via the service) | ~75s |
| ↳ `slack-socket-heartbeat.js` / `slack-wake-manager.js` + the Slack wake routes | narrow to `probe-slack-all.sh heartbeat` (+ `probe-notif-all.sh slack-events-silent slack-relay` for the heartbeat: the server's `onStale` wiring, a real half-open reconnect, the relay's app ping) / `wake-manager wake-routes` | 0.1s (+ ~16s) / ~3s |
| ↳ Slack notification wiring in `index.js` (the `slackNotif` state, owner reset (`forgetUnknown()`), mode and follow routes + Slack sync, `retractSilencedSlackNotifications`, the connector `readSlack` backstop, the change broadcast) | `probe-notif-all.sh slack-realtime slack-recovery slack-window-retention slack-identity-recovery slack-terminal-absence slack-follow-subscribe` + `probe-events-socket` | ~1 min |
| ↳ `thread-registry.js` (`slackTrackedThreadPriority`, `compareSlackTrackedThreads`, `registerSlackThread`, `pruneSlackThreads`, `readRecentSlackMessageThreads`, the `SLACK_THREAD_*` caps) | `probe-slack-thread-selection` (pure; runs the module) + `probe-notif-all.sh slack-thread-backup slack-recovery` + `probe-slack-all.sh messages` | ~0.3s + ~30s + ~25s |
| ↳ `connector.js` / `/read` upstream sync in `index.js` | + `probe-slack-upstream-read-sync` (read→both cursors; dismiss≠read; read elsewhere) | ~25s |
| ↳ the channel-directory route + `readSlackChannelDirectory` in `index.js` | `probe-slack-all.sh messages messages-browser` (`probe-slack-messages` owns the route contract, the browser probe the picker) | ~1 min |
| ↳ `slack-notify-levels.js`, every `slackChannelCardPassesLevel`/`slackChannelNotifyLevel` call site (`slack-notifications.js` reader/builders; in `index.js` the mode endpoint, retraction and `readSlack` backstop, via `slackNotificationSurvivesCurrentLevel`) | + `probe-slack-notify-levels` (pure policy) + `probe-notif-all.sh sources external` | 0.1s + ~3s |
| `client/**` (`legacy/`: Messages, `widgets/slack.js`; `markup.js`; Ask Slack has its own row) | `npm run gate:fe` (`probe-fe-smoke` pins the markup slots) + `probe-slack-messages-browser` (owns every nav-order / row-DOM / mute assertion, the cold `#open=`s) | ~25s + 24.4s |
| ↳ `legacy/slack-app-open.js` (every FE "Open in Slack"; Ask Slack imports it too) | + `probe-slack-all.sh search-browser` (Ask Slack's open; the Messages opens ride `probe-slack-messages-browser`, the widget's `probe-fe-smoke` in `gate:fe`) | ~20s |
| `js/slack-emoji-picker*.js` (shared with Linear reactions), `js/slack-message-text.js`: the public leaves | `npm run gate:fe` + `probe-slack-message-text` (unit) + `probe-slack-messages-browser` + `npm run probe:linear-reactions` | ~25s + 0.1s + 24.4s + ~16s |
| `legacy/slack-search{,-view}.js` (Ask Slack) | `npm run gate:fe` + `probe-slack-all.sh search-history search search-research search-transport search-browser` | ~25s + ~1 min |
