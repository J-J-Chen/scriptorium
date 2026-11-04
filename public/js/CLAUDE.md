# Frontend (public/js) — agent guide

Claude Code loads this file when it reads files under `public/js/`. It covers the frontend module graph (`public/js/**`, the `public/app.js` entry, the `public/{index.html,css/*.css}` shell) and the isomorphic `shared/` models the FE and `server.js` both import; the first section collects the load-bearing FE rules. Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Load-bearing FE rules (read first)

- `terminals.js` gets `handleNormalModeKey` by injection
  from app.js (`setTerminalNormalModeKeyHandler`), so keyboard.js has no importer
  below it (pinned by `probe-fe-layering`). `handleGlobalKeydown` is
  **the ONLY document keydown router** — list keys, overlays and
  normal-mode keys all go through its one overlay ladder (list keys are the key
  table's `list` rows, reached only when `isListFocused()`); never add a
  second `document.addEventListener("keydown")` (pinned by `probe-fe-layering`
  rule (g)). Rule (g) allows two other document keydown listeners,
  `widgets/frame.js`'s dropdown closer and `slack-reaction-tooltip.js`'s
  capture-phase Escape (`ROUTER_EXCEPTIONS` in `scripts/probe-fe-layering.mjs`);
  a new one needs a reason recorded there. The ladder is ONE walk, by
  `order`, over keyboard.js's `CORE_RUNGS` and the pages registered on the
  plugin host (`pluginHost.ladder`): a rung runs only while its `isOpen()`
  holds, a truthy `handleKey(event, ctx)` stops the walk (`ctx` carries
  `key`, `typing`, `activeElement` and the router's `handleCommandKey`/
  `handleLeaderKey`/`startLeader`, so a page never needs its own listener).
  Today's integration pages are app.js's owner-"legacy" Settings 450, the
  pr-reviews plugin's (Reviews settings 500, Reviews dropdown 1000, the only
  rung that answers false and falls through, Reviews page 1500;
  `plugins/pr-reviews/client/index.js`), the slack
  plugin's (Ask Slack 100 with its askSlack feature, Messages 1200;
  `plugins/slack/client/index.js`), the linear plugin's (Plan 1300, Inbox 1400;
  `plugins/linear/client/index.js`) and the requests plugin's (requests search
  800, Requests 1600; `plugins/requests/client/index.js`) between the core
  rungs (dropdown Escape 0, key help 50, tool frame 200, lightbox 300,
  workspace config 400, WAKE 600, picker 700, workspace search 900, `?` 1100,
  which declines while a `,` is pending: `,` then `?` is the help).
- **New shortcut:** a core key is a `core/keymap.js` `CORE_BINDINGS` row
  (its context's dispatch site runs its named action); probe-fe-layering (t)
  fails a collision, and `node scripts/gen-keybindings.mjs` rewrites
  `docs/keybindings.md`'s generated block (`--check` is in gate:fe). Bare keys
  go through `handleGlobalKeydown` →
  `handleCommandKey` (`search.js`). `handleCommandKey` lowercases
  single-character keys, so a Shift variant shares its letter's row and must
  test the `shiftKey` option (as `O` does). A core letter is a `command` row; an
  integration's page key is a plugin-host binding (`host.keys.bind({key, when,
  run, help})`, a `command` row (`?`: `ask`) after the core letters, refused on
  any collision; `o` (`O`) the pr-reviews plugin's,
  `m ?` the slack plugin's, `z a` the linear plugin's and `r` the requests
  plugin's, 2.9c gates inside their `run`),
  and a core letter (`CORE_KEYS`) or a key already bound is a logged conflict
  (first wins). An open page can give a core letter its own verb:
  `handleCommandKey` first asks `pluginHost.pages.commandKey(key, {shiftKey})`
  (each page's optional `commandKey`, by order, only while its `isOpen()`;
  first truthy wins), whichever path the key came by (the requests console's
  `b y u v`, outside the table). Update `docs/keybindings.md`'s prose (and
  README's hand-written ten-key table if the key is listed there) in the
  same change.
- **Keyboard vs mouse focus:** Chrome reports any focused button as
  `:focus-visible` at keydown, so judge keyboard focus at focusin (see
  `linear-issue-reactions` below).
- `terminals.js`, `core/util.js`, `core/terminal-socket.js` (the terminal
  socket client both views share), `pr-review-terminal.js`: the browser-viewer
  invariants (one geometry push path `fitTerminalView`, status-query replies,
  render-stall pins, scroll anchor, covered-window pause, xterm pin/WebGL; the
  depth `/api/config` `terminalScrollback ?? 50000`, shared with the Requests peek) and
  the terminal WS protocol live in
  [terminal-backend.md](../../docs/agents/terminal-backend.md); read it before
  editing them.
- Slack level/mute semantics (the FE holds labels only; build/retract is
  server-side) → [slack.md](../../docs/agents/slack.md); toast/watchdog
  semantics → [notifications.md](../../docs/agents/notifications.md).
- **A module's `export`s are its real public contract** — only symbols another
  module imports are exported. `scripts/deexport-internal.mjs --check` enforces it
  inside `gate:fe`, scanning every server module, probe and test as consumers
  (`scripts/source-globs.mjs`; a name only the server or a probe imports stays exported); `--write`
  applies. So `no-undef` catches missing imports and `no-unused-vars` flags
  now-dead internals. Forward-API exports awaiting a
  consumer go in the tool's `KEEP` set.
- **The FE gate** — keep it green after every FE change: `npm run gate:fe`
  (its parts: the `public/js/**` row at the end; eslint runs foundation's [Lint](../../docs/agents/foundation.md#lint-42) rules);
  "Verification gates" at the end of this file lists the
  per-module probes that go on top. Needs devDeps `eslint` + `puppeteer-core`
  (Chrome at the standard macOS path, or `CHROME_PATH`).
- `app.js` — the entry/composition-root ("Entry, shell" below). **`workspace ⇄ terminals ⇄ window ⇄ layout` (each pair) are
  intentional ESM import cycles** (runtime-only calls, smoke-proven), the
  "window manager" entry of
  `scripts/fixtures/fe-scc-budget.json`, its only one since 4.29 broke Slack's
  Messages cycle (`slack-messages-controller`, below). `probe-fe-layering` (o) fails a new or grown cycle,
  so a module below the four reaches up through a `core/bus.js` event, never an
  import: `notifications/transport.js` emits `workspace:open-at-terminal`,
  `filewindow.js`'s controls `window:*`.

## Frontend modules (`public/js/`) — design: `docs/designs/REFACTOR-DESIGN.md`
The Linear, Reviews, Slack and Google trees below live in
`plugins/<id>/client/legacy/` (4.28b). Dependencies flow
**downward** (no module imports from `app.js`):
- `core/` — `state` (4.30: `layoutSlice`, `workspaceSlice`, `terminalsSlice`,
  `overlaysSlice` + the `terminalViews`/`toolFrames`/`fileViews` Maps; read
  `xSlice.get().field`, write `xSlice.set({ field })`, which notifies its
  subscribers (the workspace tree); field owners and outside writes:
  `scripts/fixtures/fe-slice-writes.json`, probe-fe-layering (s)), `store`
  (`createSlice`), `latest` (`createLatestResource`: a newer load aborts the
  older; the Linear poll), `visible-interval` (5.27, import-free:
  `everyWhileVisible(fn, ms)` → stop, the widget polls' and `uiscale`'s timer:
  no tick while hidden, one call on return (`runOnReturn: false` where a host
  `refreshOnReturn` entry, run by `app.js` on turning visible, makes that read), a failure doubles the delay to
  `backoffMaxMs`; `pageHidden()`), `dom` (cached `*El` refs), `constants`, `util` (pure helpers: `copyText` +
  persisted-shape normalizers + `neutralizeXtermRenderStalls` and
  `anchorXtermScrollbar`, which poke a passed xterm instance; keep util
  import-free — a probe serves it standalone),
  `html` (the one rendering primitive, 4.31: lit-html's `html`, `render`,
  `nothing` re-exported from `/vendor/lit-html`, its only importer; a value
  interpolated into a template is text, and a re-render keeps the focused
  node; `renderKeyed` keeps list rows by key; ESLint bans `.innerHTML`/`.outerHTML` writes and
  `insertAdjacentHTML`, older sinks ratcheted: 4.31c),
  `bus` (4.28a: `on(name, fn)` → unsubscribe, `emit(name, payload)` → the
  handlers' return values, over the frozen `BUS_EVENTS`; an unknown name
  throws, a handler's throw reaches the emitter, and `probe-fe-layering` (p)
  checks each literal name has a handler and an emitter), `api` (4.5a:
  `apiFetch`/`ApiError`, the one server call: import-free, a write always sends
  JSON, a 2xx `ok:false` body resolves; ESLint bans a raw `fetch` elsewhere),
  `errors`
  (`reportFeErrorOnce`: dedupe, POST `/api/notifications/report-error`, then
  `fe-error:reported`, which `notifications/transport.js` turns into the sticky
  "Frontend error" toast),
  `persistence` (localStorage + `setStatus`, which writes the HIDDEN
  `#status`: neutral text such as the `,` hint, picker counts and "Copied …"
  stays there; an error the user must see goes through `reportError`, a notice
  through `reportNotice`, which also dispatch `app:error`/`app:notice` on
  window for `notifications/toasts.js` `initAppMessageToasts` to toast: one per
  distinct message per 10s, an error sticky until its Dismiss), `search-overlay`
  (`createSearchOverlay` — the shared Requests/Plan/Inbox search skeleton:
  selected index, wrap/clamp arrow nav, Escape/Enter dispatch, input/backdrop
  wiring; import-free), `server-restart` (import-free restart awareness: one `/api/config` prober,
  one bounded reconnect queue, the restart-quiet deadline, the 401 "Session
  expired" banner and the lost-keystroke cues:
  [docs/reference/fe-server-restart.md](../../docs/reference/fe-server-restart.md);
  5.9: `onServerBootChange(fn)` hears each boot change, announced or not (a
  known id replaced, then retired; the page's first is none), and
  `restartQueueIdle()` resolves once no window is open and the queue drained), `ws-reconnect` (`createReconnectingSocket`, the one
  reconnect loop of `channel.js`, `wake/model.js`, `events.js`,
  `notifications/transport.js` and, through `terminal-socket`, both terminal views: one current socket,
  JSON frames, the caller's `backoff(attempts)` and the server-restart wiring
  above; Reviews keeps its attach-proof reset, covered retry and inventory
  pre-check in hooks; the API is in its header), `restart-reload` (the Restart button's page-load
  config pin (`pinPageConfig`, app.js), the pure `shouldReloadAfterRestart`
  decision (reload-neutral: `bootId`, `build`), the `waitForNewBoot` poller, and `restartWaitOutcome`: a give-up
  stays loud, and a reload that falls due after the 30s slow mark is offered,
  never forced; 5.9: `setButtonRestartPending`/`buttonRestartPending`
  (`restartServer` brackets its flow, with the boot it ended on, so the banner
  leaves it alone) and a hidden auto-reloaded page's hold (`markAutoReloaded`,
  sessionStorage `app:auto-reloaded`; `geometryClaimsHeld`,
  `onGeometryClaimsReleased`): no fit, claim or restoration claim from
  `terminals.js` or the Reviews terminal until first visible, then one refit;
  import-free), `instance-badge` (the top bar's `#instanceBadge`,
  1.3: the pure `instanceBadgeModel(config, {port})` shows a
  pill only when `/api/config` `instance.mode` is `dev`, reading `dev :<port>`
  (the page's own port), or `isolated` when the mode was inferred; its title
  gives the reason, what is off (the leak sweep read from `features.leakSweep`:
  an inferred or invalid dev on the default state dir keeps it) and the
  `SCRIPTORIUM_MODE=primary` fix; nothing for primary, probe, or a server older
  than the field. app.js renders it once at boot (`renderInstanceBadge`);
  import-free; smoke G7), `theme` (4.36: dark (default), light or system
  per browser (`report-viewer-theme-v1`) as `<html data-theme>`; import-free), `plugin-host` (3.4: the FE
  plugin host's registries, DOM-free at import (it imports only `api`), its
  clock, timers, logger, error reporter and `host.api` injected; `pluginHost` is the page's one
  instance, `createPluginHost` the probe's. Pages (the key ladder, and
  `pages.commandKey` for `search.js`), keys,
  chips, nav groups (service-navigation.js), notification openers (an
  opener's `openUrl` is how `wake.js` opens a task's URL, 3.5) and
  subscribers (notifications/transport.js), links (no Linear entry: it would
  take Linear URLs in Slack text), refresh-on-return (each
  entry its own floor, default 3000ms), workspaceConfig fields
  (`addField`, run by `workspaceconfig`, 3.5), settings panels (rendered by
  `settings-page`), terminal-header services (no consumer yet) and
  services, and `events.subscribe` (5.19: the push topic named its own id, a
  shielded callback muted once dropped; `forOwner`'s `subscribeEvents`);
  `forOwner(id)` is the API activate(host) gets, every registration
  tagged with its owner (`dropOwner` removes a failed plugin's; a plugin's
  page/key/link predicate that throws declines, reported once); `pendingOpen` holds an `#open=` target whose source
  has no opener until plugins:ready or 10s; `status()` is what 2.10's Settings
  renders: each plugin's load state, notices, conflicts; probe
  `fe-plugin-host`; [plugins.md](../../docs/agents/plugins.md#the-fe-plugin-host)),
  `keymap` (4.33: the key table, Node-importable, importing only `constants`:
  `CORE_BINDINGS` rows `{id, keys, when, action, description, group}` plus
  `guard`/`fallthrough`/`consume`/`delegate`; `when` is `{context, mode,
  window, focus, leader}`, a context one dispatch site (`rung:<id>`, `global`,
  `list`, `normal`, `fallback`, `leader`, `command`; `terminal` documents
  terminals.js's own handler); `register` (what `host.keys.bind` calls)
  refuses a malformed row or one `findCollisions` flags; keyboard.js and
  `search.js` dispatch by `lookup`; `keymapHelpGroups` feeds the help and
  `gen-keybindings.mjs`), `router` (4.33: `#view=<name>` at load, after
  plugins:ready, and on hashchange opens a plugin-host page's `open()`
  (`reviews` = `reviews-page`), an `addRouteView` name (app.js's `help`) or
  `workspace`; the hash is consumed, an unknown name only sets a status;
  `#open=` stays transport.js's),
  `integrations` (2.9c: the
  settings gate. `integrationEnabled(id)` reads `/api/config`
  `integrations.<id>.enabled`, and only an explicit `false` is off, so a server
  older than the field keeps everything on; `integrationChipOn(id)` is the
  four chips' gate (false until the config is known, then exactly
  `integrationEnabled`: 2.10 retired 2.9c's localStorage reconnect marks, so a
  Disconnect hides its chip, and a leftover mark is dropped at load);
  `integrationOffNotice(id)` is the
  page keys' toast "<Name> is off: enable it in Settings" (the pr-reviews
  plugin's `o`, slack's `m`, linear's `z`, `a`, requests' `r`; `slack-search.js`: `?`); `refreshIntegrations()` re-reads
  the config after a Connect and fires `integrations:changed`. Imports `state`
  and `persistence` only; smoke G9).
  Leaf; imported by everything.
- `model/` — `workspaces`: **pure queries** (build/find/order/select);
  read `state`, no DOM, no orchestration.
- features — `terminals` (WS+xterm view, server-authoritative geometry, activity,
  mouse; the agent-session chip's Fork button, shown for the providers in
  `/api/config` `features.agentFork`, never dimmed mid-turn: one plain JSON POST
  to `/api/terminals/:id/fork`, never retried, then `layout.placeTerminalAfter`
  puts the fork after its source and moves focus to it unless the user has
  moved on since the click (another window, a terminal, a title or a text
  field holds the keyboard); server half and
  semantics: [agents.md](../../docs/agents/agents.md); the title row's
  degraded-agent badge, shown only for `agentSupport.level` `degraded`:
  [agent-adapters.md](../../docs/agents/agent-adapters.md)), `layout` (the master+stack window manager `renderWindows`, the
  per-workspace layout/order model, the drag-resize + left-bar handlers, and
  `makeRenamableTitle` — moved out of `terminals`), `window`
  (active-window/focus state machine, vim, pop-out, window-pool scroll),
  `filewindow` (file-viewer window:
  markdown/pdf/image/text), `imageviewer`, `picker` (file picker overlay; it
  opens at the workspace's base dir, else `/api/config` `defaultDir`, else
  `homeDir`; the ⚙️ base-dir placeholder names that default),
  `search` (the `,` leader and `handleCommandKey`, running the key table's
  `leader` and `command` rows, + the workspace search overlay), `keymap-help`
  (4.33: the `,` then `?` overlay, rung 50: the table's described rows by
  group through `core/html.js`, a plugin's key tagged with its owner; Escape
  or `,?` closes; smoke G12), `workspace` (the sidebar
  workspace switcher + tabs + file windows + the
  `openWorkspace`/`syncServerWorkspaces` navigation), `workspaceconfig` (the ⚙️
  per-workspace settings modal: name and base dir, then each registered field's
  `setup` once, `show` and `close`; `ctx.slot()` is the plugin slot
  `#workspaceConfigPluginFields`), `workspace-config-fields` (3.5: the
  tickets field the linear plugin's client registers since 3.11, its markup
  `hidden` until its `setup`; auto-open-reports
  is the report-watcher plugin's since 3.13), `settings-page` (the Settings page: [settings.md](../../docs/agents/settings.md#the-settings-page-210)), `requests` (the requests plugin's console: [workspaces.md](../../docs/agents/workspaces.md#the-fe-module-requests)), `toolframe` (embedded browser),
  `uiscale`, `devicons`, `channel` (server-workspaces WS), `events` (5.18; imports `core/` only: the page's one `/api/events/socket`, restart key
  `events`, `RESTART_PRIORITY.events` 2, after notifications. On every open it
  sends `visibility` then `subscribe`, and `visibility` on each
  visibilitychange: a hidden tab gets no terminals frames, turning visible
  brings a full one. It checks each topic's seq (a gap re-subscribes and drops
  deltas until the full frame) and pings every 30s, replacing a socket that
  answered nothing. `subscribeEventsTopic` answers true once registered; its
  `onOffer(offered)` (5.19) fires when the server's offer of the topic changes
  (a `ready`, or `subscribed`'s `unknown`; a down socket changes nothing).
  Push topics (5.19, `requests` and `slack`, one per plugin with `events:
  true`, named its id) ignore visibility (no "visible" full frame) and reach
  plugins only through `host.events.subscribe` (core/plugin-host; the loader
  passes it only with `eventsSocket`, else it answers false). Their full
  marker (each subscribe: load, reconnect, a gap's resync) is the SSE
  stream's open + `connected`, a publish its event with the same data: the
  requests console's `connectRequestEvents` (the ship check, plus a refresh
  of the open request after the first) and the Slack widget's
  `connectSlackEvents` (the first marker skipped, later ones a full cached
  resync + `slack:activity-changed` `full`; a publish the targeted one). No
  EventSource opens then, so tabs no longer fill the HTTP/1.1 pool (6 per
  host; `probe-connection-pool-browser`). A server that does not offer the
  topic (`onOffer(false)`: an older one behind this page, or a restart
  without the plugin) gets the EventSource until a later `ready` offers it
  (then closed); a down socket opens no stream (not even one built and closed
  unopened): its reconnect's marker runs the resync. Terminals' subscriber is
  `terminals.js` `startTerminalActivityPolling`: with `/api/config` `eventsSocket` (not
  per-boot, so an older tab reloads once on the next Restart-button restart)
  the inventory is pushed (a full frame, then deltas merged in GET
  `/api/terminals`' order), a 5s poll stands in while the socket is down
  (stopped at `ready`), and an older server keeps the 1.5s poll; all reach
  `updateTerminalInventory`. A full frame from a turn visible or a
  (re)connect applies `quiet`: no "Work completed" or stops toast, but unseen
  attention keeps its tab color. The page's first inventory alone is
  `acknowledgeAll`, judged when it lands (`applyServerInventory` reads
  `terminalActivityBaselineComplete`), so a frame after the workspace load's
  GET took it stays `quiet`. A tab hidden before any inventory reads one over
  GET (as the first poll did) at start and on its turn hidden, retrying 1.5s
  after a failure, so a finish before it shows still colors. Nothing re-renders
  on a timer any more: a surface that shows a clock-read age keeps its own
  tick while open (`widgets/agent-stops`, the window-description card, 15s).
  Probe-mode seam
  (`instance.mode` `probe` only): every inventory goes through a probe's
  idempotent `window.__terminalInventoryTransform`, and
  `window.__reapplyTerminalInventory()` re-runs the last server one; a pending
  `#open=` target also retries on `workspaces:changed`, since the inventory no
  longer ticks),
  `update-banner` (5.9, `initUpdateBanner` from app.js: on each boot change it
  awaits `restartQueueIdle()`, reads `/api/config` no-store and, when
  `shouldReloadAfterRestart` over the pin says stale, shows ONE sticky
  `#updateBanner` toast, "Scriptorium updated to v<build.version>" ("a new
  build" without `build`) with Reload/Later, updated in place by the next
  change and removed by a boot serving the page's code; a boot
  `buttonRestartPending` names is the button's. It reloads only with
  `autoReload` true, the page hidden, no draft (`autoReloadHold()`: no focused
  or edited textarea, text input or editable outside `.xterm`/`aria-hidden`,
  no `[data-draft]`: Reviews settings while unsaved) and no `app:auto-reload`
  listener calling `detail.holdDraft` (Slack's, Linear's in-memory drafts) or
  cancelling, at the change and after a 2-10s jitter (then also no restart
  announced and `/api/config` answering the armed boot), calling
  `markAutoReloaded()` first;
  `window.__updateBanner` is its debug surface),
  `notifications/{toasts,transport,dnd}` (`transport` = the unified-notification
  WS client + the central watchdog; `dnd` walks the policy frame's
  `dndSourceIds`, else its frozen five (an older server)), `wake` (facade of `wake/{model,detail,sleep,list}`: the WAKE task pane and the left
  strip's Hot / Sleeping / Tasks groups, where every row is the key context for
  its own task and a repaint never moves focus out of the strip, so no strip
  key reaches the active terminal's hot loop; it routes a `wake` notification click
  from the cancelable `wake:notification-open` window event, because
  `transport` must not import it; a task's URL opens through its source's
  `pluginHost.openers` `openUrl` (Linear's: the linear plugin's client), never an
  import (`probe-fe-layering` (k)); its pure
  when-parser `wake-when` lives in `shared/`, import-free and unit-probed),
  `linear-plan`, `linear-inbox`, `linear-issue-view` (an issue links only
  through its own `url`: no Linear workspace is built in, 1.6),
  `linear-issue-compose`, `linear-issue-reactions` (emoji reactions on a
  ticket and its comments: chips toggle YOUR reaction, the add button opens the
  Slack emoji picker as its own portal `#linear-reaction-picker` with no exact-
  shortcode fallback; optimistic, one write per target, rollback + reload; the
  server half is the linear plugin's `linear-reactions.js`. A pending write fences the shared
  ticket loader (`beginLinearIssueWrite`): a GET started before it, or landing
  during it, is dropped, so a stale reload never repaints over it. Enter/Space
  press a control only when it got KEYBOARD focus, judged at focusin (the
  focus rule above), so a mouse-focused
  chip leaves Enter to Plan/Inbox; only keyboard focus is remembered across the
  re-renders a write causes, and focus going anywhere else, a pointer press or
  another ticket ends it; a keyboard pick returns focus to the add button) (the
  Plan/Inbox overlays; their pure models
  `shared/linear-{plan,inbox}-model.js` are `server.js`'s too: `shared/`
  below), `linear-client` (the shared Linear FE client:
  `openInLinearApp` + the ONE issue-detail cache `linearIssueEntry`/
  `loadLinearIssue`/`forget*` that Inbox+Plan share, plus its write fence
  `beginLinearIssueWrite`; a cached ticket is never trusted for long:
  `linearIssueNeedsReread` rereads it when the Inbox knows a notification on it
  newer than the mark its last read covered (`notifiedAt`, Linear's clock, so
  browser skew can't hide one) or, on `revalidate` (a select, a Plan open),
  once it is older than `LINEAR_ISSUE_REVALIDATE_MS`; the stale copy stays on
  screen meanwhile, and a quiet Inbox poll rereads nothing), `slack-app-open`
  (import-free leaf behind every FE "Open in Slack": `openInSlackApp` POSTs
  `{conversationId, ts, threadTs}` / `{fileId}` / `{}` to `/api/slack/open`,
  where the server builds the slack:// link and hands it to the desktop app;
  only an answer that is not a 2xx `ok:true` opens the https permalink, and
  only on a Slack host. `slackAppLinkClick` takes only an unmodified primary
  click, so links keep their https href/target/rel for modified clicks and Copy
  link; `slackPermalinkTarget` parses same-workspace permalinks, which in
  message text or as a shared message's source open in Messages instead
  (`slack-message-render` `openSlackLinkInReader`: a peer at the exact message).
  Messages, the widget and Ask Slack use it, Ask Slack via `actions.openInSlack`
  so `slack-search-view` stays import-free; server half `slack-desktop-link.js`,
  [slack.md](../../docs/agents/slack.md)); a Notion page link in Slack message
  text is the notion plugin's (3.8: `plugins/notion/client/`, registered with
  `pluginHost.links`, which `slack-message-render` `openLinkThroughPlugin` asks
  on an unmodified primary click; off, the link stays plain; see
  [integrations.md](../../docs/agents/integrations.md)), `slack-messages` (the
  Messages surface — a ~540-line facade (2026-09, from an ~8.4k-line
  monolith) + flat modules: `slack-messages-{state,refs,dom,runtime,
  metadata,timeline,activity,window,nav,search,keys,wake,api,model}` +
  `slack-message-{text,render,edit,attachments}` + `slack-composer` /
  `slack-read-sync` / `slack-thread-follow` / `slack-reaction-tooltip` /
  `slack-emoji-picker(-model)` / `slack-level-menu` / `slack-notify-levels`
  (labels only), plus `slack-directory` & `slack-channel-levels` SHARED with the
  widget; the family imports in one fixed order (`slack-messages-controller.js`
  lists it) and a call up that order goes through `messagesCtl.<name>`, which
  the provider registers at its end (4.29, probe-fe-layering (r)) — each module owns its identity-scoped state behind one `reset*()` the
  facade's `clearSlackIdentityRuntime` calls, and shared state is read through a
  getter/pub-sub, never a duplicated copy; since 3.21 the slack plugin's
  client loads it, `slack-search` and `widgets/slack`
  and no shell module imports them (probe-fe-layering (l); `search.js`'s `u` and
  Settings use its `slack.notifications` service, its page keys read core's
  WAKE bridges from the `core.wake` service; `window.__slackMessages` exists
  only once the client ran; the widget renders, polls and streams only once the
  client arms it from its features), `widgets/{linear,slack,gmail,gcal,
  pr-reviews}` (each in its plugin's `client/legacy/widgets/` since 4.28b;
  `gmail` and `gcal` the google plugin's since 3.10: its client starts them;
  `pr-reviews` the pr-reviews plugin's since 3.16, its
  client starts it, probe-fe-layering (q); the usage bar is the usage plugin's client, 3.9; the WhatsApp and WeChat chips the whatsapp and wechat plugins', 3.6 and 3.7) (the `slack`, `linear`, `gmail` and `gcal` chips
ship `hidden` and show, poll and re-render only while `core/integrations`
says their integration is on; [integrations.md](../../docs/agents/integrations.md)) + `widgets/frame` (the shared DND toggle `createDndToggle` + the ONE
  document-level dropdown closer `registerDropdownCloser`),
  `widgets/agent-stops` (the stopped-Claude-sessions chip `#agentStopsWidget`;
  it reads the `terminals:inventory` window event, so `terminals.js` never
  imports it: [agent-stops.md](../../docs/agents/agent-stops.md#the-stops-chip-fe)),
  `keyboard` (key dispatch; **the top of the graph, imported ONLY by app.js**;
  its injection seam and the one keydown router: "Load-bearing FE rules" above).
- shell: `plugin-loader` (3.4, imported only by app.js:
  `loadPlugins(config)` after the core boot, not awaited: per
  `/api/config.plugins` entry that is on, in order, a stylesheet `<link>`, an
  `import()` of its `/plugins/<id>/` client and `activate(host)` in try/catch,
  bounded at 5s (a failure is a failed status, its registrations dropped,
  plus one error toast); `plugins.ready` and the
  `plugins:ready` window event once every activate settled; no `plugins`
  field (an older server) loads nothing, records "restart the server to load
  integrations" and is ready at once; with `eventsSocket` each host's
  `events.subscribe` reaches `events.js` (5.19); it mounts the host's chips in
  `#topBarChips` (display: contents, before the Calendar chip) by order;
  `window.__plugins` is its debug surface; smoke G10), `widgets/chip` (the
  chip factory `createChip({id, title, glyph, dropdown, dnd})` a plugin's
  `addChip` build gets: toggle, glyph, count, latest, dropdown with frame.js's
  closer, DND via frame.js `createDndToggle`; every element carries its
  neutral `chip-*` class, plus the chip's own `<id>-widget`, `<id>-toggle`
  and `<id>-dropdown` hooks for its accent).
- **Chip class names** (3.25 deleted the `linear-*` twins 3.4 added): the
  frame `chip`, `chip-{toggle,glyph,count,latest,clear,connect-label}`; the
  dropdown `chip-dropdown`, `chip-dropdown-{header,count,title}`,
  `chip-{notif,empty}`, `chip-notif-{label,latest,summary,title,meta,close}`
  and the Connect form `chip-connect{,-help,-steps,-form,-input,-submit,-error}`
  (the Disconnect item and the Settings page reuse `chip-connect-submit`);
  the body's `chip-popover-open` lifts the bar. Slack's per-card level button
  is `slack-notif-mode`. The generic rules are mauve, Linear's look:
  `#linearWidget` carries only its own `<id>-widget` hook, with no rules; the
  `#linearToggle`/`#slackToggle`/`.is-inbox-open` hooks in the generic rules
  stay with those chips (Linear's stayed at 3.11).
- also: `service-navigation` (one header entry per service: the plugin
  host's nav groups by order, Slack 100 (the slack plugin's), Linear 200 (the
  linear plugin's), Requests 250 (Back only; the requests plugin's), Reviews
  300 (the pr-reviews plugin's)), `slack-search` +
  `slack-search-view` (the Ask Slack page), `reviews-{page,pool,api,format,settings}`
  + `pr-review-terminal` (the Reviews page, loaded by the pr-reviews plugin's
  client since 3.16, its `styles.css`; [pr-reviews.md](../../docs/agents/pr-reviews.md)).

## Entry, shell and isomorphic models

- `public/app.js` — frontend **entry/composition-root** (~430 lines): imports
  the modules, configures marked, wires the shell's DOM listeners, registers
  what is not a plugin yet (Settings) on the plugin host as owner
  "legacy" (its page and the `core.wake` service;
  refresh-on-return none since 3.10, each entry its plugin's; 3.4, before the keydown router and `boot()`; each
  plugin move takes its entries), runs `boot()` (which ends by
  `loadPlugins`), exposes `window.__workspaces` and `window.__plugins`. Loaded as `<script type="module">`.
- `public/{index.html,css/*.css}` — shell + styles (link order = cascade). `index.html`'s one inline
  script reloads a `back_forward` load (foundation: `static.js`), then applies
  the pre-paint scale (mirrors `uiscale.applyUiScale` — keep in sync) and
  theme (mirrors `core/theme.js`; `fe-theme` runs it). A
  plugin's client renders its markup at `<!-- slot:<id>-<name> -->` comments
  (`core/html.js` `renderSlot`, 4.28b).
- `shared/` — the pure isomorphic models imported by BOTH `server.js` and
  `public/js`: `linear-plan-model.js` (the linear plugin's server + Plan/Inbox/
  issue FE), `linear-inbox-model.js` (it, server.js + `slack-notifications.js` +
  Inbox FE), `wake-when.js` (the WAKE/Plan/Slack "when" parser, FE + probe;
  FE calls pass `state` `whenOptions()`: the day start),
  `agent-stop-model.js` (the `activity.stop` classifier and shape check:
  `agent-activity.js`, `agent-continue.js`, `terminals.js`, the stops chip),
  `notion-links.js` (which links open in the Notion app, and the deep link:
  the notion plugin's server and client, `plugins/notion/`). They
  are **import-free by rule** (probe `fe-layering` (f)) so a probe loads them
  standalone in Node and the browser serves them from the `/shared/` mount; a
  `public/js` module reaches them as `../../shared/x.js` — which resolves to
  repo-root `shared/` in Node (so a probe importing a FE module works) AND to
  `/shared/x.js` in the browser (root-clamped from `/js/`); `server.js`/root
  modules import `./shared/x.js`. **`server.js` imports
  from `shared/` only, never from `public/`.** Gate: the `shared/**/*.js` row below.

## Refactor-only tooling

The faithful-move layer for `app.js` (`verify-appjs-faithful.mjs --baseline`,
`extract-module.mjs`) is a refactor-ONLY tool, not a gate:
[refactor-history.md](../../docs/agents/refactor-history.md#module-moves-415).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `public/css/*.css` / `index.html` only | `npm run test:unit` + `probe-css-dead-selectors` (unit); a plugin's `styles.css`: its row (WhatsApp/WeChat "!" pills: [integrations.md](../../docs/agents/integrations.md#verification-gates)) | — |
| `public/js/**` | `npm run gate:fe` = eslint + `deexport-internal --check` + `gen-keybindings --check` + `probe-css-dead-selectors` + `probe-fe-smoke.mjs` | 0.7s + 0.2s + 0.1s + 0.4s + 24.4s |
| ↳ any FE import/move (module graph), `scripts/{fe-legacy-imports.mjs,fixtures/fe-legacy-imports.json}` | + `probe-fe-layering` (pure; unit tier) — pins no-import-of-keyboard.js/app.js, core/⊆core (but `core/html.js` imports `/vendor/`), model/⊆core, uiscale⊆core, shared/ import-free (a–f), one document keydown router (g), Reviews modules off the workspace window-manager chain (h), nothing in `public/**` importing `plugins/**` (i), a plugin client importing only its `client/**`, `/js/core/**`, `/js/widgets/{frame,chip}.js`, `shared/**` and its shrink-only `fe-legacy-imports.json` budget (j), `linear-client.js` imported only by the linear plugin's client and Linear's own modules, never app.js or a shell module (k), the Slack FE (`plugins/slack/client/**`) only by itself, its `js/slack-*.js` leaves by it, each other and Linear's reactions (l), `/vendor/lit-html/**` imported by `core/html.js` alone (m), every import cycle equal to its `scripts/fixtures/fe-scc-budget.json` entry, no new, grown, shrunk or gone one (o), every `core/bus.js` `on()`/`emit()` naming a `BUS_EVENTS` event and every event handled and emitted (p), the Reviews FE (`reviews-*.js`, `pr-review-terminal.js`, `widgets/pr-reviews.js`) only by the pr-reviews plugin's client and itself (q), every `messagesCtl.<name>` a `SLACK_MESSAGES_CALLS` entry provided exactly once by a module `slack-messages.js` loads and called, and no other use of `messagesCtl` (r), every slice read and write naming a field of its slice and each file's writes to fields it does not own equal to its `scripts/fixtures/fe-slice-writes.json` budget (s), the key table (core's and every plugin's keys) collision-free (t); (i), (j) also on fixture trees, (k), (l), (q) on synthetic edges, (o) graphs, (p), (r), (s) sources | <1s |
| ↳ `js/core/theme.js`, `js/notifications/toasts.js` | + `node --test test/unit/{fe-theme,toast-css-alias}.test.mjs` (+ smoke G13) | <1s |
| ↳ `js/core/{state,store,latest}.js`, a slice field's owner | + `probe-fe-layering` (s) + `test/unit/fe-{store,latest}.test.mjs` + `scripts/probe-workspaces-all.sh` + smoke (the tree's subscription) + `npm run probe:linear-fresh` (`latest.js`) | <1s + ~5 min |
| ↳ `js/core/visible-interval.js` | + `node --test test/unit/visible-interval.test.mjs` + `probe-hidden-tab-browser` (hidden: only Reviews' `/api` reads, in its 2 min grace, none 2:00-3:00; on return, focused or not, one refresh each, Slack's 3 reads as before; polls resume) + each caller's row (`uiscale.js`: smoke) | <1s + ~5 min |
| ↳ `js/core/bus.js`, `js/core/errors.js`, a bus handler or emitter | + `probe-fe-layering` ((o), (p)) + the row of each module that handles or emits the event (`window.js`/`filewindow.js` `window:*`: `probe-filewindow-fe`; `workspace.js` `workspace:open-at-terminal`: `scripts/probe-workspaces-all.sh` + smoke; `notifications/transport.js`: the browser rows of `scripts/probe-notif-all.sh`) | <1s + per row |
| ↳ `js/core/plugin-host.js`, `js/plugin-loader.js`, `js/widgets/chip.js`, `plugins/linear/client/legacy/workspace-config-fields.js`, the legacy registrations in `app.js`, `plugins/{slack,google,pr-reviews}/client/**`, the ladder (`keyboard.js` `CORE_RUNGS`), the page keys (`search.js`), `service-navigation.js`, the openers in `js/notifications/transport.js` | + `probe-fe-plugin-host` (pure, unit tier: registries, ladder order, `pages.commandKey`, key conflicts, owners, refresh floors, the pending open and its 10s bound, the legacy registrations at source level) + `probe-fe-layering` (smoke G10: the loader in a page, with none, an old server, fictional plugins) + `probe-agent-stops-browser`, `probe-whatsapp-fe`, `probe-wechat-fe` (the chips beside the slot) + `probe-slack-messages-browser`, `probe-reviews-page-browser`, `npm run probe:linear-plan`, `npm run probe:linear-inbox`, `npm run probe:linear-fresh` (the plugins' pages) | <1s + ~5 min |
| ↳ `js/core/{keymap,router}.js`, `js/keymap-help.js`, the key rows' dispatch (`keyboard.js`, `search.js`), `scripts/{gen-keybindings,keymap-plugin-keys}.mjs`, `docs/keybindings.md` | + `node --test test/unit/keymap.test.mjs test/unit/fe-router.test.mjs` + `probe-fe-layering` ((t) and its mutations) + `npm run keybindings:check` + `probe-fe-plugin-host` + `probe-terminal-input-focus` + smoke G12 (the help, `#view=`) | <1s + ~1 min |
| ↳ `js/settings-page.js`, its gear and markup in `index.html`, its `app.js` wiring | + `probe-settings-browser` (isolated server seeded first-run: the checklist opens once, the sections, an env-decided key disabled, Disconnect's confirm step and the real disconnect, a toggle's PATCH and "restart to apply", Linear on re-reads `/api/config` (`workspaceSlice.config.integrations`) and offers Connect (answered in page), no reconnect mark after a Disconnect, plugin panels, Done and Escape set `completedAt`, a refused dismissal is remembered per browser, a reload opens nothing, every unbound printable key (case-folded) opens no ladder page, About (5.8: the served build, mode, state dir; no `build`: "unknown version"), Resources: a row per real terminal labelled workspace › window, the header sort, Close's in-row confirm (one DELETE, the row and its non-active workspace item gone), Jump reveals the terminal, a 404 `/api/diagnostics` or `/api/storage` says "Not supported by this server", a 404 `/api/settings` hides the gear; boot 3, Storage in report mode over fictional orphans: the categories and candidates, Apply now's confirm lists them and posts nothing until confirmed, Cancel backs out, a list changed meanwhile answers 409 and shows the new one, the confirm posts JSON `{scanId}` once and the counts follow past two stale answers, then the re-reads stop; boot 4 (5.15): each new provider's file with its kind and reason in words, the task history's size tagged kept for good, a 5.14 answer without the row) + `probe-fe-layering` + the legacy-registrations row above (`app.js`) | ~30s |
| ↳ `js/core/api.js`, a module's move to `apiFetch` | + `npm run test:unit` (`fe-api`) + `probe-fe-layering` + `probe-slack-messages-frontend` + `npm run probe:pr-reviews` + `probe-restart-button-browser` + that module's own row | <1s + ~5 min |
| ↳ `js/core/html.js`, the `/vendor/lit-html` row | + `probe-fe-layering` ((c), (m)) + smoke G11 (a template renders through it: values are text, a re-render keeps the focused input) + the `asset-fingerprint.js` and `static.js` rows in [foundation](../../docs/agents/foundation.md#verification-gates) | <1s + ~60s + ~40s |
| ↳ `js/terminals.js`, `js/core/util.js`, `js/core/terminal-socket.js` | + `probe-terminal-{render-stalls,render-focus,input-focus,output-browser}` + `probe-hibernate-browser` (its banner) + `npm run test:unit` (`terminal-socket.test.mjs`); `terminal-socket.js` also `npm run probe:pr-reviews` and the server-restart row below | 1.3s + ~11s + ~11s |
| ↳ `js/events.js`, the inventory in `js/terminals.js` (`startTerminalActivityPolling`, `applyServerInventory`, `applyTerminalsFrame`, the fallback poll, `readHiddenBaseline`, `updateTerminalInventory`'s `quiet` and probe seam) | + `probe-agent-stops-browser` (its transport steps: no GET while the socket is up, hidden or not; a reconnect's quiet full frame; the 5s fallback poll while the socket is refused, stopped at `ready`; an old server's 1.5s poll and no socket; a tab hidden before its first frame; the hidden-page and hidden-load steps) + `probe-window-description-browser` + `probe-events-socket` + the `js/terminals.js` row above and the server-restart row below; the push topics (5.19: `onOffer`, `host.events` in `core/plugin-host.js`/`plugin-loader.js`, `connectRequestEvents`, `connectSlackEvents`): + `probe-connection-pool-browser` (an isolated server with requests and slack on, 4 tabs: no EventSource constructed, each tab's socket answers both topics' markers, 4 subscribers per topic, a fetch from tab 4 under 2s (`PROBE_TIME_SCALE`); then tabs seeing no `eventsSocket` open both streams and 3 of them stall a fetch) + `probe-fe-plugin-host` + `probe-slack-messages-browser` (its push through the socket's `slack` topic) + `probe-fe-smoke` (G8: the requests topic up, an older server's SSE) + the `plugins/requests/**` row in [workspaces.md](../../docs/agents/workspaces.md#verification-gates) | ~2 min + ~5 min + ~40s |
| ↳ `js/core/server-restart.js`, `js/core/ws-reconnect.js` (also `npm run test:unit`), the restart wiring in `channel.js`/`wake/model.js`/`events.js`/`notifications/transport.js`/`terminals.js`/`pr-review-terminal.js`, the `bootId` on `ready`/`shutdown` frames and the 1012 reason | + `probe-api-token-browser` (a prober 401 shows the Session expired banner) + `probe-restart-seamless-browser` (coverage: [fe-server-restart.md](../../docs/reference/fe-server-restart.md#what-probe-restart-seamless-browser-covers)) + the terminal row above + `npm run probe:pr-reviews` + `probe-notif-all.sh` | ~5 min (~60s `--quick`) |
| ↳ `js/update-banner.js`, `onServerBootChange`/`restartQueueIdle`, the pending flag and geometry hold in `js/core/restart-reload.js` | + `probe-update-banner-browser` (an isolated server restarted with the asset salt: same salt no banner; new salt one banner, updated not stacked; hidden with no draft reloads after the jitter (not into a server killed inside it) and, sole viewer, sends no resize frame until visible; each draft kind (a context each, the decision naming it; Slack's, Linear's in-memory ones via the real modules), a late `[data-draft]` and a cancelled `app:auto-reload` stay; the legacy preset banner only; the Restart button's restart no banner) + `probe-restart-reload` + the server-restart row above; the geometry hold: + `probe-restart-seamless-browser --quick` and `npm run probe:pr-reviews` | ~70s + ~0.3s |
| ↳ `js/layout.js` (window manager / drag / renderWindows) | + `probe-terminal-render-focus`, `probe-filewindow-fe` | ~11s + 3.1s |
| ↳ the Fork button (`js/terminals.js` `syncAgentForkButton`/`forkTerminalWindow`, `js/layout.js` `placeTerminalAfter`) | + `probe-agent-fork-browser` (isolated server, sessions injected, the fork POST answered in page memory: visibility per provider/review/exited pty and per `features.agentFork` (`off`, absent), never dimmed while busy; one JSON POST `{workspaceId, cols, rows}` per click, disabled while out; the fork lands right after its source (moved, never doubled, when a reopen appended it first), the master stays, focus moves to it; the server's title; 409/404-without-JSON/503 copy opens nothing; an answer after leaving the workspace places and remembers it there; an answer after the user clicked into another window and typed there takes no focus; an answer while the workspace's terminals are still loading keeps the stored order; one click through to the real route; `--shots <dir>` saves the chip; also in `npm run probe:agent-fork`) + the `js/terminals.js` / `js/layout.js` rows above | ~8s |
| ↳ `js/picker.js`, `js/filewindow.js` | + `probe-filewindow-fe`, `probe-files` | 3.1s + 0.3s |
| ↳ `js/wake.js`, `js/wake/**`, `shared/wake-when.js` | + `probe-wake-when` (pure sleep/wait/park when-parser); its plugin openers (Linear's `openUrl`, Slack's watches) and the `plugins:ready` snapshot replay: + `probe-fe-plugin-host` + `probe-slack-messages-browser` (a cold `#open=wake:`) | 0.1s + ~5 min |
| ↳ `js/widgets/agent-stops.js`, the `activity.stop` skips in `js/terminals.js` (`maybeToastFinish`, the `terminals:inventory` event) and `js/notifications/transport.js` (`applyAlert`) | + `probe-agent-stops-browser` (isolated server, injected summaries, the POST answered in page memory: count + placement + peach accent, no toast at load, one coalesced toast for new stops, no "Work completed" toast for a stopped terminal, the dropdown grouped by workspace, Continue all POSTs exactly the continuable rows, a partial answer keeps its row, a row click lands on its terminal; a stop and a finish while the page is hidden (another tab in front): no events frame or server tick meanwhile, then the chip and the unseen-finish tab color on return with no toast; a tab loaded hidden keeps the color of a finish after its load (its first reads refused, a retry); the 15s clock tick with no inventory: a continued row back after the settle window, the open dropdown's ages; the transport steps of the `js/events.js` row; `--shots <dir>` saves screenshots) (smoke runs the G6 chip check; a `terminals.js` change adds its row above) | ~90s |
| `shared/**/*.js` (isomorphic models: `linear-{plan,inbox}-model.js`, `wake-when.js`) | `npm run probe:linear-plan` + `npm run probe:linear-inbox` + `probe-wake-when` + `probe-fe-layering` (rule (f) import-free) + `npm run gate:fe` (its `npm run lint` covers `shared/`; smoke boots `server.js`, so a broken `./shared/` import fails at link) | ~15s |

Some FE files have rows in the gate table of the area that owns them (each adds
to `npm run gate:fe`): `plugins/{linear,whatsapp,wechat}/client/**` ->
[integrations.md](../../docs/agents/integrations.md#verification-gates);
`plugins/slack/client/**` and `js/slack-*.js` ->
[slack.md](../../docs/agents/slack.md#verification-gates); the Reviews FE (`plugins/pr-reviews/{client/**,styles.css}`) ->
[pr-reviews.md](../../docs/agents/pr-reviews.md#verification-gates);
the watchdog buttons in `js/notifications/transport.js` ->
[process-hygiene.md](../../docs/agents/process-hygiene.md#verification-gates);
`js/core/restart-reload.js` and the Restart button in `plugins/requests/client/requests.js` ->
[foundation.md](../../docs/agents/foundation.md#verification-gates);
`plugins/window-descriptions/client/`, `shared/window-description-model.js`, the
`terminal.describe` service in `js/terminals.js` and the header's title row
(the hover card and the `title | headline` suffix) -> [window-descriptions.md](../../docs/agents/window-descriptions.md#verification-gates);
`shared/agent-stop-model.js` -> [agent-stops.md](../../docs/agents/agent-stops.md#verification-gates);
the degraded-agent badge in `js/terminals.js` (`syncAgentSupportBadge`) -> [agent-adapters.md](../../docs/agents/agent-adapters.md#verification-gates);
the shell integration badge (`syncShellIntegrationBadge`) -> [platform.md](../../docs/agents/platform.md#verification-gates);
`plugins/notion/client/**`, `shared/notion-links.js`, `openLinkThroughPlugin` in `plugins/slack/client/legacy/slack-message-render.js`,
the Disconnect items (`wireDisconnectItem` in `js/widgets/frame.js`, used by the slack, linear, gmail and gcal chips),
`js/core/integrations.js` and the gates it drives (the four chips and the plugins' page keys) -> [integrations.md](../../docs/agents/integrations.md#verification-gates).
`--keep`/`--verbose` on the FE probes: foundation.md, same section.
