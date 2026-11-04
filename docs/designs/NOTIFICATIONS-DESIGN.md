# Notifications — unified architecture (design)

**Status:** built · **Last verified:** 2026-10-31 · **Owner:** the user ·
**Owner section:** `docs/agents/notifications.md` ·
**Deltas:** newest first — 2026-10-31: the `gmail` and `gcal` connectors,
their DND bells and the gcal occurrence ledger are the google plugin's
(`plugins/google/`, 3.10; core keeps the `event-reminder` type rule); the DND
list order is unchanged. 2026-10-31: the `linear` connector and its DND bell
are the linear plugin's (`plugins/linear/server/connector.js` and its manifest,
3.11). 2026-10-31: the `whatsapp` connector is the whatsapp
plugin's (`plugins/whatsapp/server/connector.js`, 3.6), registered through
`ctx.notifications.registerConnector`. 2026-10-30: the DND list is one server list
(core's bells, then every plugin manifest's, enabled or not), sent in the
policy frame as `dndSourceIds`; `dnd.js` keeps its five for an older server.
2026-10-29: wording only (no owner name).
2026-10-16: the `agent` source gains a third type,
`agent-stopped` ("Claude stopped — <label>", `action`, `raw.stopReason`), on the
same `agent:<id>` for a Claude turn an API error ended (`activity.stop`;
`docs/agents/agent-stops.md`). It OS-pushes per terminal like any agent card,
but the FE never toasts it: the top-bar stops chip raises one coalesced toast
for every new stop. 2026-10-08: a `wake` source. Every WAKE dormant→awake
return is one `wake:<taskId>` card (`task-woke`, always `action`, ts = the
task's `lastWake.at`; TASKS-DESIGN.md "Wake notifications"), pushed by the task
store's `onWake`, resolved by any task disposition, and reconciled by a 30s floor
that pushes every alert still owed (`lastWake.notified` false: held by a 30s boot
quiet window, across later restarts too). Not a DND source of its own: a date wake
is a self-set alarm, like agent alerts, while an activity wake takes its task
source's DND (`getAlertPolicy` keys it by `raw.source`); a review terminal's task
or an agent-terminal activity return never gets one. Plus a `tasks-state-corrupt`
system card, fresh on every quarantine of a WAKE state file.
2026-10-01: two more sources. `reviews` (Reviews page):
one `reviews:<runId>` card per review session ("Review ready"/"Codex is asking",
always `action`, ingested by the review service, reconcile floor = its current
runs), alerting under its own DND bell `dnd.sources.reviews`; review terminals
(`purpose: "review"`) never mint `agent:<id>` cards. And a read-only `whatsapp`
connector (local WhatsApp for Mac store, `fyi`, counts only; §5 table). Steps 0–5
built (2026-06-17): the store, all six source connectors
(agent/slack/linear/gmail/gcal/system), server-native OS push, and the FE watchdog
are live. Legacy top-bar widget FE retire is the open §11 strangler step.
**Goal:** make notifications a rock-solid, core feature — never a missed alert,
never a duplicate, never a silent failure — and make adding a source cheap.

This is a design doc, not an implementation. It captures what we're building and
why, grounded in how the current system actually works (file:line anchors
throughout). Build order is in §11.

---

## 0. Decisions locked (from the design conversation)

- **Server-authoritative store; the FE is dumb.** Truth, state, and history live
  server-side. The FE animates and emits intents. (Same philosophy that ended the
  terminal "bug treadmill": canonical server-owned screen mirror, FE physically
  unable to drive geometry.)
- **Replace the *core*, keep the *adapters*.** The source integrations
  (Claude/Codex hooks, Slack Socket Mode, Linear GraphQL, Gmail/GCal OAuth) are
  hard-won and stay. The fragmented per-source state/dedupe/read models get
  replaced by one store + one pipeline + one UI.
- **Polling is the reliability floor; push is latency sugar.** Every source
  reconciles on a timer; push (where it exists) just triggers an early reconcile
  or emits early. Confirmed by the user: push sources must have pull fallbacks.
- **State machine, unified & server-owned:** `unread → read → dismissed`, plus
  `resolved-upstream`, each timestamped. There is exactly **one** state per
  notification; an ack from any widget changes it and **broadcasts to all**
  subscribers (the inbox and the ticker can never disagree). ("delivered" is a
  *transport* fact tracked by the cursor, not a user state — see §7.)
- **Three-way ownership split.** *Connector* = pure protocol adapter (ingest +
  upstream-write I/O), **zero lifecycle/policy**. *Store* = the one unified state +
  generic mechanics (dedupe, watermark resurface, broadcast) + **server-owned
  auto-resolve type-rules** (supersede/expiry). *Subscriber/widget* (declared at
  registration) = its filter, its **gesture→command map** (polymorphic ack:
  workspace-switch / click / ×) and how it **renders each state**. State divergence
  is impossible; only rendering differs.
- **Delivery = cursor + snapshot + idempotent-apply-by-id**, with **bidirectional
  FE↔server heartbeats** (channel liveness) **plus per-widget liveness pings** so a
  widget that silently *stalls* — without throwing or disconnecting — is detected
  and surfaced too.
- **Persist the materialized live set + a capped history** — not an unbounded
  event log.
- **WS for push, idempotent HTTP POST for commands.**
- **Subscribers route by server-side subscription.** A widget subscribes with
  server-side **routing criteria** (`source/type/priority/groupKey`); the server
  sends it **only its subscribed notifications** (no broadcast-all, no second FE
  filter — the subscription *is* the filter, applied once). Server-side per
  subscriber: criteria + `ackUpstreamPolicy` (keyed by `widgetId`) + delivery prefs.
  **FE-only** (server never sees them): `gestureMap` (gesture→command) and
  `renderPolicy`. Multiple widgets can subscribe to the same notification; they
  share one state but render / ack-trigger differently.
- **Two-way upstream sync is per-gesture, per-subscriber, configurable — v1
  defaults local-only.** Gestures (`read`/open, `dismiss`/×, bulk
  `mark-all-read`/`dismiss-all`) each have their own propagate flag per subscriber.
  An ack carries the widget id + gesture; the server propagates upstream only if
  *that gesture on that subscriber* is opted in (and an upstream write API exists),
  then **broadcasts read-state to all subscribers regardless**. Read-state stays
  globally coherent; only the *side-effect* of acking-here varies. The capability
  ships in v1 but defaults to local-only everywhere.
- **Fan-out:** notification data + state push to **every** subscriber and tab. The
  **OS notification is fired natively by the server** (`terminal-notifier` →
  `osascript` fallback) — singular by construction, no browser election, and it
  reaches you even with every tab closed; it fires only when no tab is focused.
- **Sticky vs state-mirror is per-type.** Heuristic: **state-mirrors ≈
  upstream/3rd-party** (Slack/Linear/Gmail — live reflections, resolved by an
  upstream read-probe) and **sticky ≈ internal** (agent completion, calendar
  reminder — persist until acked / superseded / expired), with exceptions.
  `agent:waiting` is sticky for now (dynamic-workflow edge cases deferred). Sticky
  items live until acked — "ack" being whatever gesture the widget maps. Supersede
  and expiry are server-owned (§4).
- **Priority / DND / snooze:** the schema carries `priority` and every alert routes
  through one policy function. Source-scoped DND is built for Slack, Linear,
  Gmail, and Calendar;
  quiet hours and snooze remain future policy inputs.
- **The central notifier is the watchdog of last resort** and must be the most
  defensively-built thing in the FE (§9).
- **Probes are definition-of-done**, per source (§11) — the discipline that
  stopped the terminal backend from regressing.

---

## 1. Why replace the core

Today there are five notification sources and **no shared pipeline** — each
reinvents ingest, dedupe, read/dismiss, transport, and error handling, and each
reinvention is a different shape. The recurring bug history (permanent-blacklist
Slack dismissals, Linear dead cards, aggregate-swallowed agent finishes) is one
root cause repeating: *the same concern solved differently and partially in five
places.*

| Source | Ingest | Transport→FE | Dedupe key | Dismiss model | Resolve / "read" | Upstream write | Persistence |
|---|---|---|---|---|---|---|---|
| **Agent** | push (hooks) + output heuristic + 1.5s poll | per-terminal **WS** + poll | terminal id | FE-local ack (lost on reload) | server state transition | n/a (agent is local) | inside `terminals.json` |
| **Slack** | supervised Socket push + exact-target fast read; small rotating 10s emergency read while Socket is down + 60s full floor | **WS unified delta** + legacy SSE/widget adapter | conv id / `chan:thread_ts` | **watermark** (correct) | bounded positive read/access proof, fail-open | none | `slack-notifications.json` v6 + unified store |
| **Linear** | 15s poll only | poll only | Linear notif UUID | **bare id array** (cap 2000) | upstream `readAt` on re-poll | only on click-to-open | `linear-notifications.json` |
| **Gmail** | 15s poll only | poll only | message id | **bare id array** (cap 2000) | disappears from `is:unread` re-poll | on explicit action | `gmail-notifications.json` |
| **GCal** | 60s poll only | poll only | event id | **browser localStorage** (36h) | ages out client-side | read-only | none server-side |

Consequences that block "rock-solid":

- **N tabs = N OS notifications.** Each tab independently decides `showSystemNotification`
  when `!isPageActive()` (`app.js:3588`). Multi-display = duplicate buzzes.
- **No canonical entity, no global id namespace.** A Linear UUID and a Slack conv
  id could collide in any unified store; nothing guards it today.
- **Dismiss is the regression site.** Slack's watermark is correct; Linear/Gmail's
  bare-id arrays are exactly the model that caused the permanent-blacklist bug
  (`server.js:4697-4713`).
- **Read state is never stored** — it's re-derived from upstream each poll. Fine
  until you want one coherent inbox with history.
- **Failures are silent.** Every widget poll swallows errors ("keep last good
  values"); there is **no `window.onerror`/`unhandledrejection` anywhere**; server
  errors are `console.warn`-only. The *one* fail-loud path is the blocked-OS-
  permission sticky toast (`app.js:1878-1904`) — that pattern should be the rule,
  not the exception.

What's already good and gets **lifted, not rebuilt** (see §10): the Slack
watermark + fail-open read-probe + Socket Mode heartbeat; the agent three-tier
signal precedence with self-healing fallback; the OAuth/refresh machinery; the
per-terminal-id transition tracking; the blocked-permission fail-loud toast.

---

## 2. Target architecture

```
            ┌─────────────────────────────────────────────────────────┐
  SOURCES   │  Connectors (thin adapters — one per source)             │
            │  agent · slack · linear · gmail · gcal · system          │
            │   reconcile() on a timer  +  optional onPush()           │
            └───────────────┬─────────────────────────────────────────┘
                            │ emits/reconciles canonical Notifications
                            ▼
            ┌─────────────────────────────────────────────────────────┐
  CORE      │  Notification Store (server-authoritative)               │
            │   • canonical entities keyed by global id                │
            │   • state machine: unread/read/dismissed/resolved        │
            │   • watermark dismiss · lifecycle/expiry · dedupe         │
            │   • durable: materialized live set + capped history       │
            │   • monotonic seq for every change                        │
            └───────┬───────────────────────────────┬──────────────────┘
                    │ commands (HTTP POST)           │ state events (WS push)
                    │ ack/read/dismiss/snooze        │ snapshot + seq deltas
                    ▼                                ▼
            ┌─────────────────────────────────────────────────────────┐
  EDGE      │  Subscriber registry + delivery + alerting policy        │
            │   • subscribers {id, filter, ackUpstreamPolicy, prefs}   │
            │   • broadcast to ALL matching subscribers/tabs           │
            │   • singular OS-push election (server-decided)           │
            └───────────────┬─────────────────────────────────────────┘
                            │ WS channel (one per tab)
                            ▼
            ┌─────────────────────────────────────────────────────────┐
  FE        │  Dumb widgets (render + animate + emit intents)          │
            │  ───────────────────────────────────────────────────    │
            │  CENTRAL NOTIFIER (watchdog) — max stability, fail-loud  │
            │   surfaces: source health · transport health · FE errors │
            └─────────────────────────────────────────────────────────┘
```

Four layers, each with one job: **connectors** turn source reality into canonical
notifications; the **store** owns truth and history; the **edge** decides who sees
what and who buzzes; the **FE** draws. The central notifier is special — it spans
the FE and watches everything, including itself.

---

## 3. The canonical notification entity

One shape for every source. Connectors normalize into this; the store persists it;
subscribers filter on it.

```js
Notification = {
  id,            // "<source>:<sourceLocalId>" — GLOBALLY unique, stable across re-poll/restart
  source,        // 'agent' | 'slack' | 'linear' | 'gmail' | 'gcal' | 'system' |
                 //   'reviews' | 'wake' ...
  type,          // 'work-complete'|'waiting'|'agent-stopped' | 'dm'|'mention'|'thread-reply' |
                 //   'assignment'|'pr' | 'email' | 'event-reminder' | 'task-woke' |
                 //   'source-degraded' ...
  priority,      // 'action' (needs you) | 'fyi'  — extensible; drives alerting + ordering
  groupKey,      // collapse key: workspace / channel / sender / calendar (for grouping)
  title, body,   // SERVER-composed (today the FE composes these — move server-side)
  deepLink,      // dashboard route, opaque '#open=<id>'. OS-click focuses the app there;
                 //   the FE resolves id -> action: in-app nav (focus workspace) OR a
                 //   server-side external open (slack:// / linear:// / mailto — Chrome-prompt
                 //   fix §10). Action is decided by source/type, not encoded in the link.
  ts,            // newest-activity time — drives ordering AND the dismiss watermark
  state,         // 'unread' | 'read' | 'dismissed' | 'resolved-upstream'
  stateTimes,    // { deliveredAt, readAt, dismissedAt, resolvedAt }
  dismissWatermarkTs, // ts at which it was dismissed; activity newer than this resurfaces it
  dedupeKey,     // usually == id; conversation-level for Slack (one card per conversation)
  expiry,        // optional auto-resolve trigger (event end time, etc.)
  seq,           // single GLOBAL monotonic counter; persisted, never resets / goes backward.
                 //   One per-connection cursor covers all a tab's subscriptions.
  raw,           // source payload, for rich widget rendering
}
```

Notes:

- **Global id `"<source>:<localId>"`** removes the collision hazard and makes
  every command unambiguous.
- **`dedupeKey` ≠ per-message for Slack.** A Slack card is conversation-level (one
  card aggregates the unread slice); `groupKey` + "newest in slice" `ts` model
  that. Keep that — per-message granularity would re-introduce noise.
- **`ts` is the watermark.** Dismiss stamps `dismissWatermarkTs = ts`; a later
  reconcile that sees activity `> dismissWatermarkTs` flips it back to `unread`.
  This is the Slack lesson, applied to *every* source.

---

## 4. The store

The single source of truth. Everything below is server-side and durable.

**State machine** (per entity):
- `unread` — default on create / on resurface.
- `read` — user (or an upstream read-probe) marked it read.
- `dismissed` — user cleared it; stamped with `dismissWatermarkTs`. **Newer
  activity resurfaces it** (never a permanent blacklist).
- `resolved-upstream` — the source says it's gone (read in Slack, archived in
  Linear, message left `is:unread`, calendar event ended). Driven by the
  connector's reconcile/probe, which **must fail open** (a probe error never
  resolves an item).

**Dedupe & idempotency:** apply-by-id. Re-poll, re-push, reconnect, and restart
all converge to the same entity — creating it if new, updating `ts`/`raw` if the
activity advanced, never duplicating.

**Lifecycle — server-owned type-rule registry.** Auto-resolves that fire with *no
user gesture* (so they belong to neither the connector nor any widget) are declared
once per `type` and enforced by a periodic store sweep:
- **sticky vs state-mirror** — persist until acted on, or mirror a live upstream
  condition (resolved by read-probe)?
- **supersede** — e.g. `agent:work-complete` is `superseded-by agent:running`
  (same `groupKey`): new work auto-resolves the stale completion.
- **expiry** — e.g. `gcal:event-reminder` resolves at `expiry = event.end` even if
  never acked.

This registry is the *only* place source-specific lifecycle semantics live;
connectors stay dumb pipes and widgets stay presentation.

**Persistence:** the **materialized live set** (all non-expired entities + their
state) persists to `STATE_DIR` and survives restart intact. A **capped history**
(last N resolved/dismissed, time-bounded) backs the inbox. *Not* an unbounded event
log — on restart, connectors re-reconcile to close any gap that opened while the
server was down (the agent source already models the gold standard: capture
decoupled from server lifetime via the on-disk transcript).

**Substrate: flat JSON, atomic + debounced** — `notifications.json` (live set) +
`notifications-history.json` (capped, time-bounded archive), written temp+rename
and debounced like `terminals.json` (`server.js:806/820`). No database (the project
has none; volume is dozens–hundreds). SQLite stays a clean later swap behind the
store interface if the inbox ever needs range queries — decided then, not now.

**Why not re-derive everything from upstream on restart (like today)?** Because
read/dismissed are *our* state, not the source's — they must be durable. Upstream
re-derivation only refreshes `resolved-upstream` and new arrivals.

---

## 5. The connector contract

The key abstraction for "easy to extend." A connector is a **pure protocol
adapter** — it does the source-specific I/O (ingest in, upstream-write out) and
**owns no lifecycle or policy**: sticky-vs-mirror, supersede, and expiry live in
the store's type-rules (§4); ack-triggers and rendering live on the subscriber
(§6). It must handle three I/O shapes the current code exhibits, so the contract
is deliberately permissive:

```js
interface Connector {            // pure protocol adapter — no lifecycle, no policy
  source: string

  // DISCOVER (reliability floor). Runs on a timer. Returns new arrivals + a refresh
  // of whatever is in the source's query window. The store ADDS/UPDATES from this —
  // it NEVER resolves an item just because reconcile() omitted it (it may have
  // fallen out of the window). Fail open: on error, keep prior entities + surface
  // source-degraded.
  reconcile(): Promise<Notification[]>

  // CONFIRM. For store-held items the reconcile didn't return, is each still unread
  // upstream? 'read' → store resolves it; 'unread' → keep (fell out of window);
  // 'unknown'/error → KEEP (fail-open). This is the ONLY path to resolved-upstream.
  // Targeted + cheap (Slack conversations.info; Linear per-id; Gmail per-message
  // labels). The store caps probes/cycle and round-robins; a cap hit is LOGGED,
  // never silent.
  probe(ids): Promise<Map<id, 'read'|'unread'|'unknown'>>

  // OPTIONAL latency sugar. A push event (Socket Mode frame, agent hook POST).
  // Emits/patches an entity directly, or just calls bump() to trigger an early
  // reconcile(). Payload-less push (Slack) is fine — a "something changed" nudge.
  // Idempotent apply means push+poll converge with no doubles.
  onPush?(event): void

  // OPTIONAL upstream write, invoked by the edge ONLY when a subscriber's per-gesture
  // ackUpstreamPolicy opts in (and the source supports it). Failure is surfaced.
  markReadUpstream?(id): Promise<void>   // Slack conversations.mark / Linear readAt / Gmail modify

  // Connector health for the watchdog. 'connected' | 'degraded' | 'auth-expired' | 'failing'
  health(): SourceHealth
}
```

How each current source maps:

| Source | `reconcile()` | `onPush()` | `markReadUpstream()` |
|---|---|---|---|
| **agent** | terminals currently in `finished`/`waiting`, from the server state machine | hook POST `/signal` → emit transition immediately | n/a |
| **slack** | rotating bounded unread observations + retained union + positive read/access proof (`revalidateSlackCache`) | supervised Socket Mode frame → independent exact-target read + throttled full-read backstop; server correctness/retry floors operate tab-closed | `conversations.mark` remains on the exact Messages read path only |
| **linear** | GraphQL `notifications(first:50)`, filter `readAt` | — (poll only) | `notificationUpdate.readAt` (exists) |
| **gmail** | `messages.list q="is:unread"` + metadata | — (poll only) | `messages.modify removeLabelIds:[UNREAD]` (exists) |
| **gcal** | events for the day window, mapped to reminders w/ `expiry=end` | — (poll only) | n/a (read-only) |
| **whatsapp** | unread, unmuted, unarchived chats from WhatsApp for Mac's local store (`plugins/whatsapp/server/reader.js`, read-only SQLite); name + counts only, never message text; `probe()` says `read` only when a complete fresh read omits the chat | — (poll only, 15s) | n/a (read-only; reading on the phone/Mac clears it) |
| **wake** | returns no offers: it PUSHES every WAKE task whose wake alert is still owed (`lastWake.notified` false) and that still sits where the wake put it (Tray, or an open hot loop), mapped by `mapTaskWake`, then marks it delivered; it also resolves a live card whose task is gone, dormant again or on a newer episode (server-owned, on authoritative task state); does nothing during the 30s boot quiet window | the task store's `onWake` on every dormant→awake return (held during that window, left owed) | n/a (one-way: the card never changes the task) |
| **system** | source-health snapshot + queued FE-error reports | direct emit | n/a |

`probe()` and `resolved-upstream` apply only to **state-mirror** sources; sticky
internal sources (agent completion, calendar reminders) have no upstream to probe —
they resolve via the server's type-rules (ack / supersede / expiry), §4.

**Rate-limit safety is load-bearing** and lives in the source controller:
Slack's reconstruction is many API calls, so refreshes are single-flight,
Socket events coalesce, scan/enrich/proof windows are bounded and rotated, and
`Retry-After` gates only the affected credential+method while unrelated event
refreshes continue; Linear's 12s cache ceiling (≤300 calls/hr under a 1,500/hr
key) stays. The store calls `reconcile()` on the timer each connector declares,
while Slack's server-owned cache warmer supplies its floor.

---

## 6. Subscribers & delivery

A **subscriber** is a widget that declared a **subscription** to the server. Split
by where each concern lives:

```js
// Server-side (routing + policy) — the server needs these:
Subscription = {
  widgetId,           // stable widget identity ('slack-inbox', 'agent-ticker', 'global-center')
  criteria,           // routing predicate: source / type / priority / groupKey
  ackUpstreamPolicy,  // per command: { read:bool, dismiss:bool, bulk:bool } — v1 all false
  toast,              // does THIS widget pop in-app toasts? (stored here, enforced FE-side)
}

// FE-only (presentation/interaction) — the server NEVER sees these:
//   gestureMap   { 'workspace-switch':'read', 'click':'read', 'x':'dismiss' }
//   renderPolicy how this widget shows each state (ticker hides 'read'; inbox archives it)
```

The server **routes by `criteria`**: each subscription receives only its matching
notifications, and only state-changes for notifications it received — so a tab holds
just what its widgets subscribed to, never the whole set. One notification can match
many subscriptions; because state lives on the *entity*, reading it once is coherent
in every view.

**Ack flow (the per-subscriber two-way sync):**

1. FE widget resolves its gesture to a command via its own `gestureMap`, then emits
   `POST /api/notifications/ack {id, command, widgetId}` — `command` is
   `read`/`dismiss`/`bulk` (idempotent; carries the widget id).
2. Server checks the **per-command `ackUpstreamPolicy`** for that `widgetId`. If
   opted in (and the connector supports `markReadUpstream`), it calls it. Upstream
   failure is **surfaced, not swallowed** (becomes a `system` notification) but
   never blocks the local state change.
3. Server applies the state change and **broadcasts the new state to every
   subscription that received this notification**, with a new `seq`.

So a "triage inbox" widget can be configured to push reads upstream to Slack,
while a glanceable ticker marks read locally only — and both always show the same
read state.

**Default policy: local-only in v1; propagation is per-gesture + per-subscriber +
configurable.** The gestures — `read`/open, `dismiss`/×, and the bulk
`mark-all-read`/`dismiss-all` buttons — each carry their own upstream-propagate
flag on a subscriber. The capability ships, but **every gesture defaults to
local-only**; a subscriber (e.g. a triage inbox) can opt a gesture in. Rationale: a
`dismiss` that silently marks-read upstream is destructive — it erases the unread
cue you were keeping (the §10 Linear invariant) — so local-only is the safe
default, and `read` vs `dismiss` stay distinct so opting one in never drags the
other.

---

## 7. Transport

**Two channels, by design:**

- **Push (server→FE): one WebSocket per tab, carrying its subscriptions.** On
  connect the FE declares its subscriptions and sends its **cursor** (highest `seq`
  applied); the server replies with a **snapshot of each subscription's matching
  set** (cheap at these volumes) and thereafter streams **seq-ordered deltas** for
  matching notifications. Apply is idempotent by `id`, so re-sending the snapshot on
  every reconnect is always safe. This is how "push until I ack it" is achieved
  *structurally*: an `unread` entity is persisted and re-sent on every reconnect
  until a command changes it — **no retransmit loop, no flicker.**
- **Commands (FE→server): idempotent HTTP POST.** `ack`, `dismiss`, `snooze`,
  `connect`. Retryable, no ordering coupling with the push stream. The FE renders
  **only from server-pushed state**, with an optimistic command as a *provisional
  overlay*: confirmed when the server broadcasts the resulting state (idempotent),
  and **rolled back if the command isn't acked** (server down/error) — so a dismiss
  that never reached the server makes the card **reappear** rather than vanish into
  phantom-dismissed local state. The watchdog surfaces the failure (§9). (This
  generalizes today's Gmail optimistic-then-restore behavior, `app.js:7905-7922`.)

**"delivered" vs the user states:** *delivered* is a transport fact — the FE's
cursor reached this `seq`. It is **not** a user state and is never shown. The
entity `state` enum is `unread/read/dismissed/resolved-upstream`. (This refines
the "four states" from the conversation: delivered is the cursor; the other three
+ resolved are the entity.)

**Heartbeats — three granularities.** (1) **Channel:** the server pings; the FE
pings. The Slack Socket Mode half-open incident (`server.js:5024-5061`) proved a
socket can sit `ESTABLISHED` forever after a network change with no close event — so
liveness must be *actively probed*, and the FE must detect its own dead channel
locally (feeds the watchdog, §9). Reconnect uses exponential backoff (reuse
`scheduleSlackSocketReconnect`). (2) **Per-widget liveness:** each subscription
sends a periodic ping; the server tracks last-seen per `widgetId` and raises a
`system` alert if a widget goes silent past a threshold — catching the *silent
stall* (update loop died without throwing) that the per-widget `try/catch` guard
(§9) cannot see. (3) **Upstream:** the connector's `health()` (§5).

This replaces today's three transports (per-terminal WS, Slack SSE-nudge, five
independent polls) with **one** notification channel.

---

## 8. Alerting policy (toast / OS / sound)

Delivery (get the data to every subscriber) is separate from **alerting** (decide
whether to buzz the human). One server-side policy function, even if v1 is
trivial:

- **In-app toasts: broadcast to all tabs** whose `deliveryPrefs`/filter match
  (suppressed for the actively-viewed context, as today: an agent finish in the
  active workspace doesn't toast — `app.js:3579`).
- **OS notification: fired by the SERVER, natively — no browser election.** The
  server fires exactly one native macOS notification (`terminal-notifier`, falling
  back to `osascript`), so "singular" holds by construction and OS alerts work
  **even with every tab closed**. It is suppressed only when a connected tab
  reports focused+visible **and has a matching, toast-enabled subscription**; a
  merely focused system-only/no-toast tab cannot replace the native alert. This
  deletes the N-tabs-N-buzzes problem and all the election / tab-liveness
  bookkeeping without creating a focused-tab delivery black hole.
  - Click → `terminal-notifier -open http://localhost:3777/#<deeplink>` focuses the
    dashboard at the right place. If `terminal-notifier` is absent, degrade to
    `osascript display notification` (no click) **and** raise a one-time `system`
    notice recommending the install — fail-loud.
  - Every `terminal-notifier` alert uses the canonical entity id as its `-group`.
    Read/dismiss/resolve recalls that group with `-remove`; operations are ordered
    per entity so an acknowledgement cannot race an in-flight fire, and newer
    activity cannot be erased by an older removal. The `osascript` fallback has
    no recall API and remains best-effort fire-only.
  - A failed native fire (e.g. the sender lacks macOS notification permission) is
    **surfaced by the watchdog**, never swallowed — the same principle as today's
    blocked-permission explainer, moved server-side.
- **Re-alert on every new activity (v1).** New activity on an already-known
  notification fires a **fresh** OS notification unless its source is in DND.
  The store still bumps `ts`/count and resurfaces dismissed items on the watermark;
  DND changes only the alert decision, never ingestion or unread state.
- **Priority / DND / quiet hours / snooze:** normally `action` → toast +
  OS-when-away and `fyi` → toast + badge. `dnd.sources.{slack,linear,gmail,gcal}` in
  `notifications-config.json` short-circuits both deliveries for that source;
  the legacy widget keeps showing the total count and deliberate-open card list.
  Calendar's count is its remaining timed events today; its client-timed reminder
  toast, browser alert, and attention glow use the same confirmed `gcal` policy.
  The server keeps a bounded 36-hour DND-interval ledger (retained through a
  malformed/rolled-back-config fail-open) and marks covered occurrences in
  `/api/gcal/events`, including intervals missed by every tab. A separate,
  bounded, atomic first-seen ledger keyed by `[event id,start,fireAt]` keeps an
  invitation created during DND covered even if fetched afterward. A prior
  fingerprint lets old-event reschedules and reminder changes first seen after
  DND remain eligible without replaying an unchanged occurrence missed between
  polls.
  Same-process malformed-config repair merges the reconciled DND state into the
  last fully parsed config so unrelated widget/OS settings survive; without
  last-good evidence it leaves the malformed file untouched.
  Tabs persist suppressed occurrence versions under independent localStorage keys,
  separately from acknowledgement, so reloads/new tabs cannot replay them and
  concurrent tabs cannot overwrite one another's evidence.
  System/watchdog cards are never suppressible. A boot epoch plus DND revision
  is copied onto permitted alert metadata, ordering independently-delivered
  HTTP config confirmations and WS alerts across tabs without relying on wall
  time. A persisted per-source `suppressedThrough` `{epoch,revision}` token
  prevents a pre-enable frame from resurfacing after DND is disabled, while an
  epoch change makes restart/config-reset alerts fail open. Queued native alerts
  recheck the matching-epoch watermark just before firing. The notification WS
  sends a full policy snapshot immediately after `ready` and broadcasts each
  effective transition, so all tabs reconcile count-only UI and in-flight toast
  fences without waiting for the legacy widget polls. Quiet hours and snooze can
  use the same injected policy seam later.

---

## 9. The central notifier (the watchdog)

The alerting surface of last resort. Its job: **nothing ever fails silently — even
if the FE itself breaks.** It is the most defensively-built component in the app
and depends on as little as possible.

**Three independent error inputs**, two of them *local* so it doesn't depend on
the thing it's watching:

1. **Source health** — from the server over the channel (`system` notifications:
   "Slack disconnected — may be missing messages", "Gmail auth expired").
2. **Transport health** — observed **locally** by the WS client. It sees its own
   socket drop and says so; it does **not** wait for the server to report the
   server is gone.
3. **FE failure — three modes, all covered.** *Throws:* a per-widget
   `guard(widgetId, fn)` wraps each render/update; on throw it emits a `system`
   "{widget} stopped updating" card, keeps the **last-good render**, and retries
   next cycle. *Uncaught:* global `window.onerror` / `unhandledrejection` (neither
   exists today) become a deduped `system` notice. *Silent stalls* (the loop died
   without throwing): caught server-side by the **missing per-widget heartbeat**
   (§7) and surfaced as a `system` alert. So a broken Slack widget becomes a loud
   card, never a frozen rectangle you miss for an hour.

**Design rules:**
- Smallest possible dependency surface; its own isolated render path.
- Wrapped so a malformed notification payload can't crash the notifier itself.
- **Fail-loud invariant:** never swallow. Generalize the existing
  blocked-permission sticky-toast pattern (`app.js:1878-1904`) to *every* failure
  mode.
- Must render and alert even when the channel is down (it has local inputs).

This component effectively trusts nothing, including itself.

---

## 10. Hard-won invariants to preserve

These were paid for in incidents. A rewrite that loses them re-opens closed bugs.
Carry each forward into the new layer named.

**Dismiss / read (store §4):**
- **Never dismiss by bare id — always carry a watermark/ts.** The v2 Slack
  bare-id set hid conversations *forever* and swallowed every future DM/mention
  (the missing-Slack-notifications bug, `server.js:4697-4713`). Universal watermark
  dismiss in the entity model.
- **Read-resolution must be an active probe and must fail open.** Any upstream
  check error keeps the card (`server.js:4629/4638/4646`). Slack/Linear/Gmail have
  no read-cursor push (`channel_marked` etc. are dead RTM).
- **Local-dismiss ≠ upstream-read by default.** Hiding a card must not erase its
  unread cue upstream; only *acting on* it (open) writes read — unless a
  subscriber opts into `always` (§6) (`server.js:3082-3085`).

**Connectors (§5):**
- **Channels expose no unread signal via `conversations.info`** — must read
  history, or every @-mention channel gets dropped (`server.js:4480-4496`).
- **Thread replies are invisible to channel history/cursor and have no list API.**
  Discovery is *only* the Socket Mode event; read state is probed at the thread
  level (`server.js:4332-4360`). Without push, threads are undiscoverable.
- **Slack reconstruction is many calls — single-flight full-read triggers, keep
  exact-target Socket reads on their own bounded lane, rotate the bounded
  scan/enrich/proof windows, and honor method-scoped `Retry-After`**, or
  a busy workspace triggers a rate-limit storm. A bounded read is an observation,
  not authority to remove every omitted card; only a targeted positive proof
  removes. During a persistent Socket outage, a small rotating read stays on the
  10s emergency floor while the full bounded sweep retains its 60s floor, so
  discovery stays responsive without continuously saturating the API pacer.
- **Linear cache TTL is sized to the rate limit** (12s ≈ ≤300/hr under 1,500/hr).
- **Linear cards need title/url from the base Notification interface** for *every*
  type, or PR notifications become url-less dead cards (`server.js:2880-2883`).
- **Gmail: trash (recoverable 30d), never permanent delete; `gmail.modify` is the
  narrowest scope** (`server.js:3604-3606`). Gmail dedupe is plain message-id
  (born-once), deliberately *not* watermark — a watermark is still safe (new mail =
  new id), but the point stands: don't over-model.
- **OAuth `invalid_grant` is permanent → clear token, demote to "authorize"**, or
  the widget errors forever (`server.js:3394-3399`). One consent grants Gmail+GCal;
  track `scope` on the token file. GCal: one flaky calendar must not blank the day
  (`server.js:3963-3972`).
- **Socket Mode:** deadline `connections.open`, WebSocket open, and Slack `hello`;
  heartbeat-and-terminate half-open sockets; ACK every envelope within 3s before
  doing work; handle `disconnect`, reconnect with backoff, and REST-catch-up while
  reconnecting. Each message event proves only its affected conversation/thread
  on an independent fast lane, so a workspace-wide read already in flight cannot
  delay it; the throttled full read remains the correctness backstop. A small
  rotating outage read stays on a 10s floor until `hello`, while the full sweep
  keeps its minute floor so a long outage cannot saturate every Slack API bucket.
  Connector health reports degraded while the expected realtime transport is
  down. Socket health never substitutes for the server correctness floor.
  Miss detection uses Socket-only evidence scoped to the exact connection
  generation and activity timestamp: REST/Message history may recover a card,
  but must never convince the supervisor that a missing Socket event arrived.

**Agent (§5 agent connector):**
- **Per-terminal-id transitions, never workspace-aggregate** — the aggregate
  swallowed one agent's finish while a sibling ran (`app.js:3549-3551`, commit
  2ddb87d). The store keys on the entity, not the group.
- **Exact hook signal beats the quiet-timer guess** once a session emits signals;
  6s timer false-fires on mid-turn pauses → 120s self-healing fallback only
  (`server.js:1137-1156`).
- **Re-fire guards:** never promote a settled tab back to `running` from a
  redraw/replay; `waiting` only from an actively-running turn
  (`server.js:1186-1217`). Baseline-silently on first sight; downgrade
  `running/waiting`→`idle` on restart so boot never re-fires a stale completion
  (`server.js:2239-2246`).

**Degraded-watchdog evidence (store, `noteDegraded`/`sweep`) — added 2026-07-10
after the "notifications keep being degraded" treadmill:**
- **The degrade machinery must be sleep-aware.** Wall-clock time accrued across a
  process suspension is NOT persistence: macOS dark-wakes the laptop every ~15min
  for 2-15s slices with the radio effectively off, every poll in those slices
  fails instantly, and connector `health()` is a latch that can only clear on the
  next SUCCESSFUL read — so wall-clock grace minted "gmail: degraded" cards
  DURING dark wakes. The store detects suspension by sweep tick-gap
  (`suspendGapMs`), drops unshown streaks on wake (pre-sleep evidence is stale),
  and quarantines all degrade evidence for `wakeSettleMs` (default 120s, env
  `REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS`, 0 = disarm) after every wake AND boot.
  Recovery (`noteHealthy`) is never gated.
- **Promotion counts distinct failed FETCHES, not observations of a latched
  error.** Connector `health()` re-serves the cache's last error until the next
  successful fetch, and the caches refresh on their own (sometimes much slower —
  hidden-tab throttling, retry TTLs, no tab at all) cadence — so any TIME-based
  floor is satisfiable by one transient blip just sitting in the cache. The
  cache readers stamp `checkedAt` (when the underlying fetch actually ran);
  `healthFromResult` passes it through; `noteDegraded` counts a new attempt only
  when it advances. Promotion = failing right now (`tr.failing`, cleared by a
  healthy verdict) + ≥2 attempts + grace elapsed (+ online if network-gated).
  Paths without a ts (reconcile-throw, widget-stall, the test connector) count
  per call — there each call IS a fresh observation, and a health() source that
  omits `checkedAt` degrades to that legacy per-call behavior (fail-loud
  direction). `degradedGraceMs=0` (the probe seam) drops the attempt floor to 1.
- **The recovery-forget window spans a full poll cycle** (`max(grace,
  minSpanMs)`, minSpan = intervalMs + 15s): with a bare 30s grace, a one-poll
  recovery on a 60s-interval connector erased the streak between alternating
  failures — a chronically half-failing source would never card (fail-loud
  violation, caught in review).
- **An offline machine proves nothing about a source.** Failure evidence from
  connector paths is held while the injected `isOnline()` (server:
  `os.networkInterfaces`, fail-open to online, link-local excluded,
  `REPORT_VIEWER_NOTIF_ONLINE_CHECK=0` pins online for probes) says offline, and
  an offline→online transition wipes unshown NETWORK streaks (the awake analog
  of the wake reset — trackers frozen through an outage must not promote on
  wall-clock accrued while offline). Widget-stall evidence is NOT network-gated
  anywhere, including promotion (tabs reach the loopback server offline).
- Probe: `scripts/probe-notif-wake-blindness.mjs` (store-level, injected clock).

**Alerting / FE (§8, §9):**
- **OS notifications only when `!isPageActive()`**; on-page the toast + colored
  workspace suffice.
- **Permission asked from a user gesture, once;** a blocked notification leaves a
  sticky explainer — never silence.
- **Usage-style last-good disk fallback**: in-memory caches are wiped on restart
  and rate-limited endpoints 429 on first fetch — persist last-good so widgets
  don't vanish (`server.js:2506-2512`).

---

## 11. Migration plan (strangler — agents first)

Stand up the core beside the live system; move one source at a time; retire each
old path only at parity. The app stays shippable throughout.

**Step 0 — Core + watchdog (no source value yet).**
Store + canonical entity + global-id namespace + WS channel (snapshot/seq/cursor +
heartbeats) + HTTP command endpoints + subscriber registry + the central notifier
with all three error inputs + the `system` source (source-health + FE-error
intake). The watchdog ships first so everything after it fails loud.

**Step 1 — Agents.** Highest value, server already authoritative, no external
rate limits. Wrap the existing state machine as the `agent` connector
(`reconcile()` = terminals in finished/waiting; `onPush()` = the hook signal).
Move OS notifications to the **server-native** path (kills multi-tab double-buzz;
works tab-closed). Render agent notifications from the unified channel; delete the
per-tab `notifyTerminalWorkCompleted` decision once at parity.

**Step 2 — Slack.** Most complex; reuse wholesale: watermark dismiss, fail-open
revalidate probe, Socket Mode + heartbeat, thread registry, throttle. `onPush` =
the existing event→bump. Add optional `conversations.mark` upstream write (off by
default).

**Step 3 — Linear.** Poll-only, simplest external. Replace the bare-id dismiss
array with the entity watermark model; keep `readAt` upstream write as `on-open`.

**Step 4 — Gmail.** Poll + OAuth. Lift the OAuth/refresh/scope machinery as-is;
map modify/trash to `markReadUpstream`/actions.

**Step 5 — GCal.** Move reminders from browser localStorage into the server store
as entities with `expiry = event.end`; server-decided singular OS push replaces
the per-browser fire-once Set.

**Definition of done per step — probes** (the discipline behind the terminal
backend's 194-check `probe-all.sh`):
- **reconnect/replay:** drop the WS mid-stream → FE catches up via cursor+snapshot,
  no dupes, no misses.
- **dedupe:** push + poll for the same item → exactly one entity.
- **restart-survival:** kill the server with `unread`/`dismissed` items → state
  intact on boot; no stale re-fire.
- **source-down (fail-open):** upstream errors → cards kept, `source-degraded`
  surfaced, nothing wrongly resolved.
- **multi-tab single-alert:** two tabs, away → exactly one OS notification; data on
  both.

---

## 12. Open questions / deferred

- **Config namespaces (decided).** Three distinct surfaces: **notification config**
  (`/api/notifications/config` → `notifications-config.json`, keyed by `widgetId`:
  per-command `ackUpstreamPolicy`, per-widget `toast`, plus global OS/sound and
  `dnd.sources`),
  **FE/UI config** (client `STORAGE_KEY`), and **workspace settings** (`/api/config`,
  stays `reportsRoot`-only, `server.js:2492`). Product-source DND lives under
  notification config as an alerting-policy short-circuit (§8) and does not shape
  store entities, connectors, or read/dismiss state.
- **Inbox vs widgets (resolved).** No privileged "primary surface" — the inbox and
  the top-bar widgets are both **subscribers to the same events**, both may raise
  notifications. The inbox's *visual* design is a later FE concern; the core
  doesn't depend on it.
- **Dismiss-vs-read upstream propagation (resolved).** Split into per-gesture flags
  (read / dismiss / bulk), per-subscriber configurable; **v1 default local-only**
  for all. See §6.
- **History depth & retention** for the inbox (count, age, per-source).
- **Grouping/coalescing UX** — deferred with quiet hours / snooze work.
- **Agent completion during server downtime (known v1 gap).** The best-effort
  `done` curl is lost if the agent finishes while the server is restarting; v1
  accepts it and raises a `system` "states re-derived, may have missed completions"
  notice. **v2 (deferred, low priority):** the agent connector replays the on-disk
  transcript tail past its persisted offset, matches `precmd` markers, and emits the
  missed `work-complete` with its real timestamp.
