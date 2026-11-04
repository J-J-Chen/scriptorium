# Notification core — unified store, connectors, DND, OS push, watchdog — agent guide

This doc covers the unified notification core: the store, the external and agent connectors and their source caches, DND alert policy and its config core, server-native OS push, the WS/HTTP transport, the FE watchdog, and the core's load-bearing invariants and regression probes. Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Notification core (unified store + watchdog) — design: `docs/designs/NOTIFICATIONS-DESIGN.md`

A server-authoritative notification system stood up **beside** the legacy
per-source widgets (gcal/gmail/linear/slack). **Steps 0–5 are built**: the core
+ all six source connectors (agent/slack/linear/gmail/gcal/system) ingest into
one store (a seventh, read-only `whatsapp` connector landed 2026-10-01 — since
3.6 the whatsapp plugin's, the first plugin connector: `plugins/whatsapp/` in [integrations.md](integrations.md)); the `reviews` connector (the pr-reviews plugin's, see
[pr-reviews.md](pr-reviews.md)) and the `wake` connector (WAKE task wakes,
below) feed it too. The old top-bar widgets still render from their own endpoints; their
FE retire is the open §11 strangler step (retire each old path only at parity —
see docs/designs/NOTIFICATIONS-DESIGN.md §11 and the `notification-sources.js` note below).
Kill switch `REPORT_VIEWER_NOTIF=0`.

## Module map

- `notification-store.js` — the brain: canonical entities, watermark dismiss,
  global seq, type rules, per-source live caps, persistence.
- `notification-os.js` — server-native OS push (`terminal-notifier` →
  `osascript`), recall by entity-id group.
- `notification-sources.js` — the connectors' shared helpers (`slackTs`,
  `mapTaskWake`, `healthFromResult`). Every external connector is its plugin's
  `server/connector.js` through `ctx.notifications.registerConnector` (Slack,
  WhatsApp, Linear; Gmail and Calendar: google, 3.10).
- `notification-dnd-config.js` — the DND-alert-policy config core
  (`notifications-config.json`, loaded through `state-files.js` once per boot).
- `source-cache.js` — `createCachedRead`, the TTL cache shared by the
  Linear/Gmail GET routes and the store's reconcile warmer.
- `browser-steer.js` — the macOS AppleScript tab-steerer behind
  `/api/notifications/open` and `/api/gmail/open` (the google plugin's, through
  `ctx.platform.steerBrowserTab`).

## The store

- **`notification-store.js`** — the brain (transport/source-agnostic). One
  canonical entity per notification keyed by global id `"<source>:<localId>"`;
  state machine `unread→read→dismissed`+`resolved-upstream`; **watermark dismiss**
  (`dismissWatermarkTs=ts`, only newer activity resurfaces — never a bare-id
  blacklist); apply-by-id dedupe; a single **global monotonic seq**; server-owned
  **type-rule lifecycle** (supersede/expiry) swept periodically; per-connection
  delivery routing by `criteria`. Atomic temp+rename JSON persistence
  (`notifications.json` live set + `notifications-history.json`), debounced (like
  `terminals.json`'s geometry saves — the terminal registry itself is written
  synchronously at its commit points and debounced only for geometry). Both
  files load through `state-files.js` ([state-files](state-files.md)):
  a corrupt one is moved aside with a `system` card (the store's own card waits
  for the reporter's attach), a newer version's makes the store read-only, and
  top-level keys this version does not know are written back. Connectors
  and the OS-fire are **injected** (DI), as is the
  server-authoritative `getWidgetPolicy` (ack-upstream policy lives in
  `notifications-config.json`, NEVER the FE — a dumb FE can't drive a destructive
  upstream write). `connectorHealth(source)` returns a connector's latched
  `health()` (null when none or it throws): a pure read, never a fetch, for
  `GET /api/settings/status` ([settings](settings.md)). Its intervals are
  the lifecycle's `every` timers (5.26, listed in `/api/diagnostics`; bare
  unref'd ones without `every`): `notifications.sweep` (5 s; its tick gap is
  the suspension detector), `notifications.heartbeat` (15 s) and a
  `notifications.reconcile.<source>` per connector with a `reconcileIntervalMs`.
- **Per-source purge and the backlog floor** (2.7, for an integration's
  Disconnect: [integrations.md](integrations.md)). `purgeSource(source |
  sources[])` drops every live and history entity of those sources with no
  tombstone (never `resolved-upstream`: a reconnect re-births the same ids),
  recalls their OS alerts, bumps their generations (an in-flight reconcile is
  discarded), clears their degrade/health trackers and `system` cards, flushes
  both files, and sends every connection ONE full snapshot (the FE replaces its
  set on a snapshot; a delta per card would toast-churn); it returns `{live,
  history, persisted, readOnlyNewer}`, `persisted` true only once both files
  no longer hold them (a failed write retries; a newer version's files are
  never written, so the Disconnect lists the source as `kept`).
  `setBacklogFloor(source, ts)`: a reconcile-born entity of that source older
  than `ts` is silent, like the boot backlog (`bootTs`); a push still alerts. In memory only (a restart's `bootTs` is later anyway).
  Every Connect sets its sources' floor (Linear, Slack, Gmail+gcal on the
  client save and the OAuth callback), and so does a Disconnect. Gate:
  `probe-notif-all.sh store-persist disconnect`.

## DND (alert policy) and its config core

- **Slack, Linear, Gmail, Calendar, and Reviews DND is alert policy, never data filtering.** Independent
  top-bar bell toggles persist under `notifications-config.json`
  `dnd.sources.{slack,linear,gmail,gcal,reviews}` (the DND list, below). The injected server predicate short-circuits both
  toast metadata and native OS delivery in `decideAlert`, while connectors keep
  ingesting and widgets keep their total count + deliberate-open card list. For
  Calendar, count-only means the number of remaining timed events today; its
  client reminder toast/browser alert/glow also obey the confirmed policy, and
  the server retains a bounded 36-hour DND-interval ledger (including across a
  malformed/rolled-back-config fail-open) so `/api/gcal/events` can mark covered
  occurrences even when every tab missed the interval. A separate, bounded,
  atomic ledger records when each `[event id,start,fireAt]` occurrence was first
  seen. Invitations created during DND remain covered even if fetched afterward;
  a prior fingerprint lets old-event reschedules and reminder changes first seen
  after DND remain eligible without replaying an unchanged occurrence missed
  between polls. Same-process malformed-config repair merges the reconciled DND
  ledger into the last fully parsed config, so it cannot reset unrelated widget
  or OS settings; without that last-good evidence it does not rewrite the file.
  Each tab
  persists those occurrence versions under independent localStorage keys
  (separate from acknowledgement), preventing reload/new-tab replay and
  cross-tab last-writer loss. DND
  hides inline preview text while keeping Slack's DM/@-mention sub-count visible,
  does not dismiss/read entities, and disabling it never replays accumulated
  activity. System watchdog cards remain fail-loud and cannot be silenced by source DND. A
  boot-scoped `dnd.epoch` + monotonic `dnd.revision` ride server-authorized
  alert metadata, while the persisted per-source `dnd.suppressedThrough`
  `{epoch,revision}` watermark permanently retires pre-enable frames across an
  enable→disable cycle. Every notification socket gets the full policy after
  `ready`, and effective changes push it to every tab, so count-only rendering
  converges without waiting for widget polls. A new epoch distinguishes a
  restart even after config loss/rollback; queued native alerts recheck the
  matching-epoch watermark immediately before firing. Thus a tab drops genuinely
  old in-flight alerts without dropping the first new alert after DND is disabled.
- **The DND list** (3.5) is `plugin-core.js` `dndSourceIds()`: core's bells
  (none since 3.10; `server.js` registered gmail and gcal through
  `registerSource({id, dndBell: true})`), then every manifest's
  `notifications.sources` with `dndBell: true` (google's gmail and gcal, 3.10,
  order 85; linear, 3.11; reviews, 3.15; slack, 3.20a), enabled or not, in manifest order, so it never
  shrinks while a plugin is off; frozen at its first read. Before 3.5 it was
  three copies (the server's `NOTIF_DND_SOURCES`, `public/js/notifications/dnd.js`
  and `probe-notif-dnd`). The policy frame carries it as `dndSourceIds` beside
  the old fields (an older FE ignores it). `dnd.js`'s
  `applyNotificationDndPolicy` walks it, and falls back to its frozen constant
  (the pre-3.5 five; never derived, so a rolled-back server loses no bell)
  when the field is missing or malformed. `probe-notif-dnd` reads it from the
  first policy frame (before hello; its subscription is built from it) and
  checks it equals, as a set, `dnd.js`'s fallback parsed from source; it also
  imports `dnd.js` in-process (`toasts.js` stubbed) and proves a served sixth
  id is applied and a missing, malformed or non-array list falls back. A
  manifest's core-only id (`agent`, `wake`, `system`, `test`) never joins the
  list (`validateManifest` refuses one too).
- `notification-dnd-config.js` — the DND-alert-policy config core:
  `createNotifDndConfig({ configPath, epoch, sources, now,
  intervalRetentionMs, publish, log, stateLog, backupDir, onStateProblem })` →
  `{ read, write, merge, sourceDndState,
  policySnapshot, setPublish, invalidate }`; `sources` (the DND list) has no
  default, and only its ids survive a read or a merge. Owns `notifications-config.json`
  parse/normalize/reconcile/persist + the revision/epoch/watermark/interval
  fences; `read()` is STAT-GATED (unchanged file within 5s → cached, but an
  external truncation is still observed next read). The file loads through
  `state-files.js` once, at construction (row `notifications-config`,
  roundTrip; [state-files](state-files.md#per-store-rules)): a corrupt one is
  moved aside with a card (DND then reads as off), a newer one gets an fyi
  card and is saved as v1 keeping its unknown top-level and `dnd` keys. In-session
  reads stay fail-open with the repair write: no quarantine, no card. A POST
  body gives `widgets`, `os` and `dnd.sources` only. `NOTIF_DND_POLICY_EPOCH` +
  the 36h retention window stay in `server.js`; the gcal-occurrence ledger is
  the google plugin's (3.10; the window reaches it through `core.google`).
  Gate: `probe-notif-all.sh dnd dnd-config alert`.

Slack notification levels and Slack delivery/self-healing: see [slack.md](slack.md).

## Server-native OS push

- **`notification-os.js`** — server-native OS push (`terminal-notifier` →
  `osascript` fallback). The server fires exactly ONE native notification per
  alert (singular by construction; works tab-closed; only when no tab reports
  focused). `terminal-notifier` alerts use the canonical entity id as their
  `-group`; read/dismiss/resolve recalls that exact group, with per-entity
  fire/remove ordering so a fast acknowledgement cannot race a late fire and a
  slow removal cannot erase newer activity. The `osascript` fallback is not
  recallable. Test seams: `REPORT_VIEWER_NOTIF_OS=0` (log-only via
  `REPORT_VIEWER_NOTIF_OS_LOG`), `REPORT_VIEWER_NOTIF_OS_FORCE=fail|degraded`;
  `osFireSeam`/`osRemoveSeam` export them, so the platform adapter's Linux
  notify-send honours them too ([platform.md](platform.md)). The server reaches
  this module through `PLATFORM.notify`. The store's "install
  terminal-notifier" `os-degraded` card follows only a degraded `osascript` (or
  `forced`) result, never Linux's always-degraded notify-send.

## Connectors and source caches

- **A plugin's connector** (3.5) registers through its ctx
  (`ctx.notifications.registerConnector`, [plugins](plugins.md#core-facades)):
  only for a source its manifest declares, never a core one, once. The store's
  `hasConnector(source)` refuses one core already serves, and
  `unregisterConnector(source)` (its reconcile timer is cancelled, as on a
  same-source re-register; its entities stay) withdraws a failed plugin's.
  Core's own connectors still call `registerConnector`.
  `hasTypeRule(type)` refuses a plugin's type rule for a type the store
  already holds (gcal's `event-reminder`); a withdrawn plugin's rule stays
  with its entities. The facade's `ingest` refuses a partial whose `id` lies
  outside its source (the store merges into whatever card an id names).

- **The external connectors** — each its plugin's `connector.js` (`whatsapp`
  (3.6), Slack (3.20a), Linear (3.11), gmail/gcal (google, 3.10); see [integrations.md](integrations.md)): pure `mapX()` fns (source shape → canonical partial; unit-testable) +
  a `register…Connectors(store, deps)`. **Passive cache readers** — they
  ingest from the SAME source caches rather than duplicating API calls. Slack's
  cache is kept warm by the server recovery loop even with every tab closed; the
  Linear/Gmail caches are now warmed by the store's own 15s reconcile through
  `createCachedRead` (`source-cache.js`) — the connector read
  actively fetches, so a new Linear/Gmail card is discovered and "OS push when
  away" holds with every tab closed. Widget × / clear also bridge into the store
  (`notificationStore.applyCommand({command:"dismiss", widgetId})`), and the
  connector birth-filters by the widget's dismiss ledger so an ×'d card is never
  re-born past it. GCal still discovers only while a tab polls, and since 5.27
  only a visible tab polls (Calendar's reminder tick, excluded, may still read
  `/api/gcal/events` for its evidence while hidden). A source turned
  off in Settings (2.9b) reads nothing: its plugin's read answers
  `{configured: false, disabled: true}` (health `not configured`, no degraded
  card) and its cards stay until a Disconnect purges them.
  Priorities (v1):
  slack DM/@-mention + linear assign/mention/PR =
  `action` (OS when away); slack channel-all, gmail, gcal-reminder, whatsapp = `fyi`
  (the WhatsApp connector reads its local store itself, so it discovers tab-closed). GCal
  reminders are `fyi` for now so they don't double the client reminder loop's
  buzz; `markReadUpstream` egress is omitted in v1 (local-only default).
- `source-cache.js` — `createCachedRead({ read, ttlMs, retryTtlMs, freshFloorMs,
  now, onPublish })` → `{ get, invalidate, seed, fetch }`: a TTL
  cache with a mid-read invalidation guard + an on-publish nudge, shared by the
  Linear/Gmail notification GET routes AND the store's reconcile warmer.
  Gate: `probe-notif-all.sh warmer`.
- **AGENT connector** is wired inline in `server.js`: event-driven from the
  state machine (`ingestAgentNotification` in `setTerminalActivity`, per-terminal
  id, resolve-on-new-turn), reconcile as the floor. OS moved server-native; the
  FE `showSystemNotification` path in `notifyTerminalWorkCompleted` is retired.
  Cursor `stop` is a turn boundary, not conversation completion: a `done` uses
  the short TUI fence so a fast idle turn still publishes; only a still-busy
  footer holds for `REPORT_VIEWER_CURSOR_TURN_SETTLE_MS` (60s default; 0 =
  fence only). Later turns in the same conversation do not re-pulse, re-toast,
  or re-brighten the existing loop.
  A Claude turn an API error ended (2026-10-16; `activity.stop`,
  [agent-stops.md](agent-stops.md)) is a third type, `agent-stopped`, on the
  same `agent:<id>`: "Claude stopped — <label>", `action`, the same
  groupKey/ts, plus `raw.stopReason`. A stop attached to an already-finished
  terminal re-ingests the existing card at its own ts (a content change, never
  an alert). It OS-pushes like any agent card (per terminal, not coalesced),
  but the FE never toasts it: `applyAlert` returns before painting it (the
  visible-terminal mark-read still runs first), and `terminals.js` skips its
  "Work completed" toast for a stopped terminal. The stops chip
  (`widgets/agent-stops.js`) raises the one coalesced in-page toast instead.

- **WAKE connector** (`wake`, 2026-10-08; inline in `server.js`, the "WAKE wake
  notifications" block): every WAKE dormant→awake return is one
  `wake:<taskId>` card (`task-woke`, `action`, ts = the task's persisted
  `lastWake.at`; pure `mapTaskWake` in `notification-sources.js`). Push = the
  task store's `onWake` → `notifyTaskWake` → `pushTaskWake` (a push ingest,
  then `taskStore.markWakeNotified`; eligibility `wakeNotifyEligible`: not
  `manual`/`confirm`, not a typed hot reopen nor any activity return of an
  agent-ref task, task in Tray or an open hot loop, never a review terminal).
  Resolve = the store's `onDelta` on any disposition (`resolveTaskWakeCard`,
  which skips an already-resolved card, because `resolve()` recalls the OS
  alert again; it also marks a still-owed episode settled). Floor =
  `reconcileWakeCards` every 30s: pushes (never `fromReconcile`, so the
  `bootTs` backlog rule cannot silence it) every eligible episode whose alert
  is still OWED (`lastWake.notified` false, persisted on the task), whatever
  its age; never re-offers a delivered one; returns no offers; and resolves a
  live card whose task is gone, no longer eligible or on another episode (a
  server-owned resolve on authoritative task state). Boot policy: wakes that
  came due while the server was down surface in `taskStore.start()`'s first
  sweep, so `onWake` pushes nothing for 30s after it
  (`WAKE_NOTIFY_BOOT_QUIET_MS`, probe seam `REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS`
  under `TASKS_TEST` only); those stay owed (through a second restart inside
  the window, or a suspend) until `bump("wake")` runs the floor after a window.
  DND: `getAlertPolicy` maps an entity through `notifAlertPolicySource`, so a
  `wake` card for an activity return (watermark/signal/resurface) takes its
  task source's DND bell (`raw.source`: slack/linear/gmail...), while a
  date/backstop/parole wake has none (a self-set alarm, like agent alerts).
  Registered even with WAKE off, so stale cards still resolve. A quarantined
  corrupt WAKE state file raises a fresh `tasks-state-corrupt` system card
  naming the quarantined copy (the state-problem reporter: `clearSystem` then
  `reportSystem`, so a dismissed older card cannot swallow it). The body's
  day and time (`fmtWakeWhen`, `fmtClock`) are in the server's default
  locale, both from one (1.7): en-US when `LANG` is unset, as under launchd.
  Gate: `probe-notif-all.sh task-wake sources`.

**Adding a connector.** Worked examples are in [integrations.md](integrations.md).
WhatsApp: `probe()` resolves only on a complete, fresh, untruncated read that
omits the chat (anything else is `unknown`); a chat marked unread again reopens
at the STORE entity's `ts + 1`; permission → `auth-expired`, format/read →
`degraded`; fixture seams `REPORT_VIEWER_WHATSAPP_{DB,PREFS,APP_RUNNING,OPEN_LOG}`
and the shell-env-only `REPORT_VIEWER_WHATSAPP` flag. A source with several
cards per item keeps stable ids + a source-activity ts, so a re-poll is
idempotent and a boot never re-buzzes; `registerTypeRule(type,
{supersededByTypes})` lets a final card supersede the earlier ones. A discover-only
connector should get a per-source live cap (`sourceLiveMax` in
`notification-store.js`, default `{ gmail: 100, linear: 100 }`): the newest N by
ts stay live, the rest evict to history, dismissed entities are never
cap-evicted. Keep the connector's own read window inside the cap (Linear reads
`first: 50`), or an evicted card is re-discovered and re-toasts. A widget ×/clear
reuses `makeDismissLedger` + `registerWidgetDismissRoutes` (`server.js`; a
plugin's through its `core.<id>` service, as google's and linear's) and
bridges into the store via `applyCommand({command:"dismiss", widgetId})`.

### The google plugin (3.10)

`plugins/google/` holds what `server.js`'s Gmail and Calendar block held: the
`/api/gmail/*` and `/api/gcal/*` routes (the chips' reads, the dismiss ledger,
Gmail's read/trash, the shared OAuth client's Connect, `auth/start` and
`oauth/callback`, the open steer), both connectors (`server/connector.js`:
`mapGmail`, `mapGcalReminder`, `registerGoogleConnectors`), the two DND bells,
the gcal occurrence ledger and Gmail's WAKE activity source
([agents](agents.md#wake-activity-sources)). Its client starts both chips and
their refresh on return (gcal behind a 250 ms floor, gmail the default; Calendar's
60 s and Gmail's 15 s polls rest while the tab is hidden, `everyWhileVisible` with
`runOnReturn: false`, so a return refreshes once, through that entry) and
provides `google.notifications` (Settings' Connect refreshes both through it);
the widgets live in `plugins/google/client/legacy/widgets/` (4.28b) and the
chips' markup in `index.html`.

- **Its row** `integrations.google.enabled` is a core env-only row
  (`SCRIPTORIUM_PLUGIN_GOOGLE`) with `liveSetting`: on unless an env `=0`,
  which gives the 503 `plugin_disabled` stub until a restart. Gmail and
  Calendar stay gated live by `integrations.{gmail,gcal}.enabled` (2.9b); the
  manifest's features are a boot snapshot nothing reads.
- **Seams**: core hands its handles over as `core.google` (the stores, the
  integration gates, Connect's helpers, the dismiss-route factory, the scopes,
  the 36h window); the plugin hands back `google.core` `{runtime, purge,
  seedNotificationCache}` for Settings' gmail/gcal restart
  (`INTEGRATION_RUNTIME`), Disconnect's file steps and the `_test` seed. With
  the plugin off, Disconnect removes its two files itself; `gmail-oauth.json`
  stays core's either way.
- **Core keeps** the `event-reminder` type rule (sticky + expiry, in
  `registerNotificationConnectors`), `browser-steer.js` and the trust wall.
- **Quirks the move kept** (flagged, not fixed): `mapGmail` reads `n.subject`,
  which the item lacks (it has `title`), so Gmail cards read "(no subject)";
  the Gmail POSTs answer no JSON 415; `gmailApi`'s writes go through
  `fetchResilient`.

## Transport and FE

- **Transport**: one WS per tab at `/api/notifications/socket`
  (`hello{subscriptions,cursor,focused}` → full `snapshot` → seq-ordered
  `delta`s; ws-level ping + app heartbeat + per-widget liveness ping). The
  socket half is `src/server/http/ws-channel.js` (4.6), shared with the
  workspace and task stores: `attachStoreChannel` (attach, pump, detach, the
  15 s ping: with `every` + `name`, server.js's `<store>.ws-ping` timer for
  notifications, workspaces, tasks and events; `raw` adds `sendRaw`,
  `connectionOptions` the DND policy) and the
  store's `createChannelHub` (ids, `lastSeen`, `safeSend`, a type → handler
  map: hello, resubscribe, focus, ping, widget-ping). Idempotent
  HTTP commands: `POST /api/notifications/{ack,bulk,report-error,config}`. Test
  seam (`REPORT_VIEWER_NOTIF_TEST=1`): `_test/{emit,connector,system,sweep,rule,
  source-cache,agent-activity,reviews,reconcile,stats}` + a manually-driven `test`
  connector.
- `browser-steer.js` — ONE macOS AppleScript tab-steerer (`CHROME_STEER_SCRIPT` +
  `steerBrowserTab`) for `/api/gmail/open` and `/api/notifications/open`;
  argv-driven prefix/contains matchers + a navigate flag; probe seam
  `REPORT_VIEWER_STEER_BUNDLE_ID`. Gate: `probe-browser-steer`.
- **FE** (`public/js/notifications/{transport,toasts,dnd}.js`; `transport.js` holds
  the WS client — the `Unified notification channel` banner in `app.js` is just a
  comment): the WS client +
  the **central notifier / watchdog** (`#notifWatchdog` pill) — renders `system`
  notifications as sticky toasts, captures `window.onerror`/`unhandledrejection`
  + per-widget `guard()` throws (both through `core/errors.js`
  `reportFeErrorOnce`, which any module may call: one POST per distinct
  message, then the bus's `fe-error:reported`, which `transport` turns into the
  sticky "Frontend error" toast) + silent stalls (the server flags a widget
  whose `widget-ping` goes stale), observes transport health
  **locally**, and is fail-loud (never swallows). Optimistic commands roll back
  on an unacked POST (card reappears). A system card may carry an https
  `deepLink` (`reportSystem({ deepLink })`; part of its identical-content
  guard): the watchdog's sticky toast and dropdown row offer it as a link
  labelled by `raw.linkLabel` (the Slack "stopped sending live events" card,
  [slack.md](slack.md)); any other scheme gets no link.
- **Toasts** (`toasts.js`): `.toast` + `.toast-<kind>` (`-title`, `-body`,
  `-action`, …) in `#toastStack`. 4.36 renamed them from
  `.report-notification*`; the CSS keeps those selectors as aliases for
  one release, until Phase 5's release contract
  (`test/unit/toast-css-alias.test.mjs`). They cover only a plugin client
  that still builds the old classes into `#toastStack` (an open tab keeps its
  own old stylesheet until it reloads). The JS names have no alias: the old
  `/js/core/dom.js` exports (`reportNotificationStackEl`, `reportListEl`), the
  `/js/core/constants.js` `REPORT_NOTIFICATION_MS` and the old stack id
  `#reportNotificationStack` are gone, so a client importing one fails to link
  and the loader marks its plugin failed (CHANGELOG, Changed). The browser's
  Notification permission, which only the calendar reminders' OS alert uses
  (`showSystemNotification`), is asked only from an explicit control: Settings
  → Display's "Enable desktop notifications", or the blocked toast's button of
  the same name, never as that toast appears. Never on load or a first
  keypress, and a granted or denied decision is left as it is (smoke G13).
- **Agent card click** (the unified toast, the terminal inventory's own "Work
  completed" toast, or an OS push: `#open=agent:<id>` via
  `/api/notifications/open` → hashchange → `tryResolveOpenTarget`, retried on
  each terminal inventory and on `workspaces:changed` while its terminal or the
  projection is missing: 5.18's pushed inventory is silent when nothing changes) goes through
  `visitAgentTerminal` → `openWorkspaceAtTerminal` (`workspace.js`, shared with
  WAKE hot rows and `y`; `transport` reaches it through the `core/bus.js` event
  `workspace:open-at-terminal`, never an import): it closes any page covering the window pool, opens the
  owning workspace with the target pre-seeded as its remembered window, and
  reveals that terminal (focus, not placement). Never call `openWorkspace` alone
  for a gesture that names a terminal: it restores the remembered window, and
  restoring a sibling first acknowledges that sibling's own alert unseen.
- **Every other `#open=<source>:…` and toast click** (agent and wake stay in
  `transport.js`) goes to that source's opener on the FE plugin host
  (each its plugin's client: Linear's 3.11, Reviews' 3.16, Slack's 3.21): a target
  its opener declines stays pending as before; one whose source has no
  opener waits for `plugins:ready` (at most 10s), then is cleared and that
  notification marked read ([plugins.md](plugins.md#the-fe-plugin-host)).
  A toast click does not wait: one whose source has no opener yet (a Slack or
  Reviews toast clicked before its client ran, or after it failed to load)
  only marks its card read, without opening (3.21 left the toast path as is).

## Invariants and regression probes

**Load-bearing invariants (paid for in the first review):**
- `reconcile()` is **discover-only** — never resolves an omitted item.
  Upstream evidence reaches `resolved-upstream` ONLY via `probe()`, which
  **fails open** ('unknown'/error keeps the card; only 'read' resolves) AND is
  **seq-guarded** (a verdict is discarded if the entity advanced during the
  probe await). The other ways in are server-owned, never a read's omission:
  type-rule supersede and expiry (the sweep), `clearSystem`, and an explicit
  `resolve()`/`forget()` (e.g. an agent card whose terminal is gone).
- **Boot is silent; snapshots carry no alert flags** — only deltas alert, so a
  reconnect/restart never re-buzzes.
- A **persistent `system` condition re-reported with unchanged content does NOT
  advance `ts`** (else it re-alerts every sweep and resurrects a dismissed card).
  The `os-fire-failed` card must **never re-enter the OS path** (self-re-fire loop).
- **`system`-source cards never fire native OS push** (`decideAlert` forces
  `os:false` for `source==="system"`). Health/source-degraded/auth-expired/
  widget-stalled/fe-error are the watchdog's LOCAL fail-loud surface — pill + a
  sticky in-app toast that auto-clears on resolve/reconnect. Native OS push is
  not universally recallable (`osascript` has no group-removal API), so a
  transient infra blip — the network down for seconds after a laptop sleep/wake,
  no tab focused — could otherwise strand "notifications are down" alerts in
  Notification Center, one fresh entry per degrade↔recover flap (the 2026-06-18
  sleep/wake incident). OS push stays reserved for individually-meaningful
  product notifications.
- Per-widget stall is aggregated **across all tabs** (freshest wins); the FE
  heartbeat is **proof-of-life unless the widget's render threw**, so an idle
  widget isn't mistaken for a dead one.
- **The degrade watchdog is sleep-aware** (the 2026-07-10 "notifications keep
  being degraded" root cause — wall-clock accrued across a suspension is NOT
  persistence): the store detects suspension by sweep tick-gap, resets unshown
  streaks on wake (pre-sleep evidence is stale), and quarantines ALL degrade
  evidence for `wakeSettleMs` (120s; `REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS`,
  0=disarm) after every wake AND boot — dark-wake/post-wake polls fail with the
  radio down and connector `health()` is a latch that can only clear on the next
  successful read. Promotion needs ≥2 distinct failed FETCHES (`checkedAt`
  evidence timestamps from the caches — a frozen latch never accumulates
  attempts; paths without a ts count per call: reconcile-throw/widget-stall/test,
  where each call IS fresh) + grace + failing right now (`tr.failing`); the
  recovery-forget window spans a full poll cycle (`minSpanMs`) so slow fail/ok
  alternation can't erase the streak. Connector evidence is held while the
  machine is offline, and an offline→online transition wipes stale network
  streaks like a wake does (`isOnline` DI over `os.networkInterfaces`;
  `REPORT_VIEWER_NOTIF_ONLINE_CHECK=0` pins online for probes); widget stalls
  are loopback-local — never network-gated. Recovery (`noteHealthy`) is never
  gated.
- **Regression probes**: `scripts/probe-notif-all.sh` (the full list is `PROBES` in
  `scripts/probe-notif-all.sh`) — reconnect,
  dedupe+watermark, restart-survival, source-down fail-open, multi-tab single-alert,
  Slack/Linear/Gmail/Calendar DND policy+delivery ordering, routing, lifecycle
  supersede/expiry/probe-race, watchdog, degrade-grace,
  wake-blindness (sleep-aware watchdog, injected clock), agent, agent-label,
  task-wake (WAKE wake cards end to end, incl. the boot quiet window, owed
  alerts across restarts, source DND and the corrupt-state card), sources,
  external, Slack realtime cache→connector handoff, Slack events-silent
  detector (`slack-events-silent`), `warmer`
  (Linear/Gmail source-cache warmer + widget-dismiss→store bridge + birth filter),
  `slack-thread-backup` (a channel thread card born from REST alone while Socket
  Mode is connected but silent; see [slack.md](slack.md)), `disconnect` (an
  integration's Disconnect end to end: keys, copies, files, cards, the floor),
  `disconnect-browser` (the chips' Disconnect items, headless).
  Gate rows: "Verification gates" below.
  Run after touching the notification core; all must pass. Test seam
  `REPORT_VIEWER_NOTIF_TEST=1` exposes a manually-driven `test` connector +
  `_test/{emit,connector,system,sweep,rule,agent-activity,source-cache,reviews,reconcile,stats}` —
  never registered in production.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `source-cache.js` | `probe-notif-all.sh warmer` + `probe-task-{store,adapters,transport}` | ~40s |
| `plugins/google/**` (manifest, `server/**`, `client/**`) | the `plugins/**` row in [plugins](plugins.md#verification-gates) (`probe-plugins-all.sh google`, `plugins-off --only google`) + `probe-google-plugin` (unit) + `probe-google-routes` (isolated server, fake Google) + `probe-notif-all.sh` + `probe-browser-steer` + `probe-config-env` + `npm run gate:fe` | ~4 min |
| `browser-steer.js` | `probe-browser-steer` (isolated server, both DRYRUN seams) — the only pin for `/api/notifications/open` | ~2s |
| `src/server/http/ws-channel.js` | `npm run test:unit` (`ws-channel.test.mjs`) + `probe-notif-all.sh` + `probe-task-transport` + `probe-workspaces-all.sh` + `probe-events-socket` + the `bootId`/1012 row in [foundation.md](foundation.md#verification-gates) | ~1s + minutes |
| `notification-*.js` | `probe-notif-all.sh` (36 probes; incl. `store-persist` = HISTORY-first/evict-saves/retry/flush/0o600/the `every` timers, `warmer` = source-cache warmer + dismiss→store bridge, `dnd-config` = the DND-config factory + stat-gate) | ~2.5 min |
| `notification-dnd-config.js`, `public/js/notifications/dnd.js` (+ `npm run gate:fe`) | `probe-notif-all.sh dnd dnd-config alert` (the malformed-external-write net stays green; a TTL-only cache fails it) | ~5s |
| ↳ `purgeSource` / `setBacklogFloor` / `alertFor` in `notification-store.js` | `probe-notif-all.sh store-persist disconnect alert` (the unit cases, then the route end to end) | ~15s |

FE: `public/js/notifications/*.js` runs `npm run gate:fe`; the Kill / Clean up
watchdog buttons in `transport.js` also run the `leak-monitor.js` row in
[process-hygiene.md](process-hygiene.md#verification-gates), its restart
wiring the ↳ `js/core/server-restart.js` row in
[public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates), and its
`agent-stopped` skip in `applyAlert` the ↳ `js/widgets/agent-stops.js` row
there. The `agent-stopped` card itself: [agent-stops.md](agent-stops.md#verification-gates).
