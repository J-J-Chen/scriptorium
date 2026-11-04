# Workspaces, request console, report watcher — agent guide

This doc covers the server-authoritative workspace model (`workspace-store.js`, its transport in `server.js`, and the FE adapter that projects it), plus the request console (the requests plugin, `plugins/requests/`), ticket worktrees (the ticket-worktrees plugin, `plugins/ticket-worktrees/`) and the report watcher (the report-watcher plugin, `plugins/report-watcher/`). Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Workspaces (server-authoritative) — design: `docs/designs/WORKSPACES-DESIGN.md`
The **workspace** is the primary entity: a server-persisted container with its
own working `dir` and an ordered list of typed-reference **items**
(`file`/`terminal`/`iframe`; the store also accepts `file-explorer` (`ITEM_TYPES`),
whose FE renderer is v2). The store + endpoints and the
FE projection are unconditional at `server.js`; the `REPORT_VIEWER_WORKSPACES` kill
switch was removed 2026-09 (it had gated only a since-deleted legacy path). The FE
is **server-workspaces-only** — the legacy report-group/scratch
localStorage path was removed with the report viewer (2026-06-24). Persisted
`report` items from before the removal are dropped on load (the store's
`normalizeItem` skips unknown types), so old `workspaces.json` files load fine.
The file loads through `state-files.js` ([state-files](state-files.md)):
keys a newer version wrote survive a load and save at the top level, per
workspace and per item (route bodies stay whitelisted), a corrupt file is moved
aside with a card, and a newer version's is served but never written.

- **`workspace-store.js`** — the brain, modeled on `notification-store.js`:
  canonical entity per workspace keyed by opaque `ws_<hex>` id, single global
  monotonic `seq`, atomic temp+rename `workspaces.json` (debounced), apply-by-id
  idempotent commands (`create` mkdir's `dir`, `update`, `addItem` dedupes by
  `type+ref`, `removeItem`, `renameItem`, `reorderItems`, `reorderWorkspaces`, `duplicate`,
  `delete` = composition-only, `deleteWithDir` = move-to-Trash). Entity carries
  `createdAt`/`updatedAt` (composition metadata; the switcher groups/sorts by
  them). Reference-health sweep is **discover-only + fail-open** (marks
  `missing`/`dead`, NEVER removes). Its intervals are the lifecycle's `every`
  timers `workspaces.sweep` (5 s) and `workspaces.heartbeat` (15 s; 5.26),
  bare unref'd ones without `every`. Side effects injected (DI):
  `assertPathAllowed` (the FILE_ROOTS wall; lexical, since the dirs it guards
  may not exist yet), `terminalExists`, `moveToTrash`. The file routes use
  `assertFilePathAllowed` instead (symlinks resolved, private files refused;
  [foundation](foundation.md#the-file-sandbox-and-the-app-csp)).
- **Transport**: WS `/api/workspaces/socket` (`hello`→`snapshot`
  →seq `delta`s, no alerts/side-effects; the socket half is
  `src/server/http/ws-channel.js`, [notifications](notifications.md#transport-and-fe)) + idempotent `POST /api/workspaces/
  {create,update,add-item,remove-item,rename-item,reorder,reorder-items,duplicate,delete}` +
  `POST /api/workspaces/home-dir` (the workspace's home folder, derived
  server-side from its id; created only with `create:true`) +
  `GET /api/workspaces`. A refusal is the HTTP kit's envelope (4.5b:
  `workspace_not_found`, `item_not_found`, `invalid_item`, `invalid_path`,
  `path_not_allowed`, `internal`; statuses and texts as before). Test seam `REPORT_VIEWER_WORKSPACES_TEST=1`. The terminal
  spawn endpoint resolves the cwd server-side from the workspace — its
  `baseTerminalDir` (default `DEFAULT_PROJECT_DIR`, below; `terminalTarget`
  `base`), its home folder (`home`), or another type's registered resolver
  (3.5, `plugin-core.js` `terminals.registerTargetResolver(type, fn(ws, target)
  → dir | null)`, synchronous; null, a throw, a promise or a dir outside the
  allowed roots (the route checks) gives the base dir).
  `ticket` is the ticket-worktrees plugin's (3.12, below; its manifest claims
  the type through `terminalTargets`, since the FE has always sent it): the
  ticket's worktree, or null; with the plugin off nothing resolves it, so the
  base dir and no ticket buttons. `$HOME` with no workspace or a missing dir. The
  dir is checked against the allowed roots at spawn (`createTerminalSession`),
  so the FE can't dictate an arbitrary dir. `/api/config.terminalTargets` lists
  the types (`base`, `home`, then each resolver's; stable, not per-boot). (`ws.dir`
  is the workspace's own folder, NOT the spawn cwd.)
- **Listeners and providers (3.5).** `workspaceStore.onChange(fn)` calls
  `fn({id, removed, workspace})` after each delta broadcast (never during the
  silent restore; a throw is logged), returning the unsubscribe; a plugin
  subscribes through `ctx.workspaces.onChange` (frozen copies); the report
  watcher (3.13) is the first, its refresh keeping the shutdown guard.
  `ctx.workspaces.list()` reads them all (frozen) and `addFile(id, {path,
  title})` adds a `file` item through `addItem` (no other type).
  `ctx.workspaces.registerTicketProvider({id, lookup})`: the linear plugin
  registers one (3.11); no core caller reads it yet (the popup's lookup is
  `POST /api/linear/issue`).
- **FE is an ADAPTER, not a parallel path.** `model/workspaces.buildServerWorkspaces()`
  maps server entities into the shape the switcher/tabs consume (`key`=opaque id).
  `channel.js` holds the projection + commands + optimistic apply/remove helpers.
  `workspace.syncServerWorkspaces()` (wired to the `workspaces:changed` event)
  rebuilds from the projection on every delta, repaints the switcher
  (`renderWorkspaceTree` = the date-grouped workspace **sidebar**, named
  `renderReportList` until 4.36; `renderTabs` = the top strip), and **(re)opens the active workspace only
  when it changed** (a `shownWorkspaceKey` guard), reconciling file windows in
  place otherwise. CRUD routes to the server commands (optimistic, rollback via
  re-sync). Terminals are **explicit `terminal` items** (load filters by item
  `terminalId`s; create spawns with `workspaceId`, and the spawn route attaches
  the item before its 201, so the FE's follow-up `addItem` dedupes; the window's X
  kills the pty (`closeTerminal` → `DELETE /api/terminals/:id` →
  `closeTerminalSession`), while removing the ITEM detaches);
  file windows are **explicit `file` items** (the `c` picker → master+stack
  windows).
- **Invariants:** detach ≠ delete (removing an item never touches the file/pty;
  deleting a workspace keeps its `dir`); opaque ids never derived from a
  path/terminal id; references fail open (placeholder, never silently dropped);
  the server holds **no placement** and the **active-workspace pointer is
  device-local**; the store is the sole writer of `workspaces.json`; loopback bind
  + allowed-roots wall gate file reads. Boot is silent (snapshot = no alerts).
- **Regression** (commands + cost in "Verification gates" below): `probe-workspaces-all.sh`
  covers store/transport (dedupe, allowed-roots, multi-tab convergence,
  detach≠delete, health fail-open, restart-survival, deleteWithDir),
  `probe-fe-smoke.mjs` the adapter (projection drives list+strip, file windows,
  terminal spawns, create/addItem/delete round-trips, `t` browser, pop-out survives
  deltas). Run BOTH after touching workspaces.
- **Cutover** (historical, one-time): a `CUTOVER.md` runbook + a
  `recreate-workspaces.mjs` script rebuilt one workspace per report group at
  cutover. Both were removed 2026-09 (the script called the since-removed
  `/api/reports`); git history is the record.

## Request console, ticket worktrees, report watcher

- `plugins/requests/server/requests.js` — the request console (an autonomous agent run in a disposable worktree,
  its env `childEnv`'s `agent-run` purpose plus
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` ([foundation](foundation.md#configjs)), +
  a serialized merge queue; the requests plugin, on only with
  `SCRIPTORIUM_REQUESTS=1`, below). Each change (`broadcastChange`) goes to the
  events socket's `requests` topic (5.19, `ctx.events.publish`; payload
  `{requestId}`, the SSE `change` data) and to the deprecated
  `/api/requests/events` SSE. The client (`client/requests.js`
  `connectRequestEvents`) subscribes to the topic through `host.events` when
  `/api/config` `eventsSocket` is true: its full marker (each subscribe: load,
  reconnect, a gap's resync) runs the ship check and, after the first, a
  refresh of the open request, as the stream's open + `connected` did; a
  publish runs the `change` handler. Otherwise, or while a server does not
  offer the topic, it opens the EventSource
  ([public/js/CLAUDE.md](../../public/js/CLAUDE.md)). The popup's tickets field is
  an FE `workspaceConfig.addField` entry the linear plugin's client registers
  (3.5; the plugin's since 3.11; its module
  `plugins/linear/client/legacy/workspace-config-fields.js` since 4.28b, its
  markup still in `index.html`, which `core/dom.js` reads at load;
  [plugins](plugins.md#the-fe-plugin-host)).
- **Ticket worktrees (3.12: the ticket-worktrees plugin, `plugins/ticket-worktrees/`).**
  Off by default; on with `REPORT_VIEWER_TICKET_WORKTREES=1` (the owner's
  plist, the 0.8 opt-in) or `integrations.ticketWorktrees.enabled`. Its
  `"ticket"` resolver (`server/index.js` `resolveTicketDir`) takes a ticket the
  workspace names to its worktree (`server/worktrees.js`
  `ticketWorktreeDir(id, repoRoot)` over `git worktree list`) in the first
  candidate repo that has one: the workspace's repo, the team's (`OPS` of
  `OPS-462`), `SCRIPTORIUM_TICKET_WORKTREES_REPO` else the default project dir
  when set (the only candidate before 3.12), then the workspace's
  `baseTerminalDir`; none -> null. The maps are
  `STATE_DIR/plugins/ticket-worktrees/repos.json` (`server/repos-store.js`,
  row `ticket-worktrees-repos`, newer = read-only; not workspace fields, so a
  rollback ignores them; a removed workspace's entry goes on its delta), read
  and set by `GET /api/ticket-worktrees/repos` and JSON `POST
  /api/ticket-worktrees/repo` `{workspaceId|team, repo}` (an absolute dir;
  `""` clears; a refusal's `error` is its kebab word, `code` the snake_case
  form). The client is the popup's "Ticket worktrees repo" row (a
  `workspaceConfig` field); `terminals.js` shows the ticket buttons only while
  `/api/config.terminalTargets` lists `ticket` (a server without the field:
  shown).
- **The report watcher (3.13: the report-watcher plugin, `plugins/report-watcher/`).**
  `server/report-watcher.js` pops generated `<TICKET>:<slug>/*.md` reports
  open as `file` items (`ctx.workspaces.addFile`) in workspaces with
  `autoOpenReports` and a matching ticket (it outlived the report-viewer removal
  because it emits workspace items, not reader windows). `register(ctx)`
  decides the watch at the `late` boot phase and after each workspace delta,
  never once the server is stopping; `onStop` closes it. The client adds the
  ⚙️ popup's "Auto-open generated reports" checkbox through
  `workspaceConfig.addField`, into the popup's plugin slot (`ctx.slot()`,
  `#workspaceConfigPluginFields`); with the plugin off there is no checkbox
  and the stored `autoOpenReports` (a core field) is kept but ignored.
- **Default roots (phase 0 increment 0.12): nothing in a stranger's `~/src`.**
  `WORKSPACES_ROOT` (new workspace dirs and `<root>/<id>` home folders) is
  `REPORT_VIEWER_WORKSPACES_DIR`, else `config.js` `defaultWorkspacesRoot`:
  `<state dir>/workspaces` when the state dir is outside the checkout (probes,
  Phase 1's installs), else `~/scriptorium-workspaces` (a dir inside the
  checkout would put agent cwds in the app's git repo; the test compares
  realpaths, the answer keeps the lexical state dir). The default
  `FILE_ROOTS` include `WORKSPACES_ROOT`, so a root outside `$HOME` passes
  the wall; the file routes take each root's realpath through
  `realpathNearestSync` (nearest existing ancestor), so a root first created
  after boot (`/var` -> `/private/var`) reads without a restart. The report
  watcher needs a reports root (`REPORTS_DIR`; unset or `""` = `REPORTS_ROOT`
  null): its `guard` refuses without one. Setting `REPORTS_DIR` in the env
  turns it on (an alias `when: "set"`), as do `SCRIPTORIUM_REPORTS_WATCH=1` or
  a stored `integrations.reportWatch.enabled: true` (an env `REPORTS_DIR`
  beats a stored `false`); `=0` is the kill switch
  ([plugins](plugins.md#the-owner-enable-map)). A root only `settings.json`
  names, with no stored `reportWatch`, leaves it off (3.13).
  `features.reportWatch`/`reportsRoot` report it. The
  owner's plist pins both old roots (`~/src/workspaces`,
  `~/src/reports`); existing workspaces keep their stored absolute `dir`.
  `scripts/dev.sh` pins `WORKSPACES_DIR` to `<state dir>/workspaces`.
- **The default project dir (phase 1 increment 1.6): no built-in repo.**
  `config.js` `DEFAULT_PROJECT_DIR` is `SCRIPTORIUM_DEFAULT_PROJECT_DIR`
  resolved, else `$HOME`; `DEFAULT_PROJECT_DIR_SET` says one was named. It is
  an `INSTANCE_ENV` key ([foundation](foundation.md#configjs)): neither spelling
  stays in `process.env`, so no child inherits it. The dir is the
  spawn fallback (`ws.baseTerminalDir || DEFAULT_PROJECT_DIR`), the repo
  ticket worktrees come from (only when set) and a default `FILE_ROOTS`
  element (only when set and existing, between `$HOME` and `WORKSPACES_ROOT`).
  `/api/config` serves `defaultDir` (the dir when it exists, else `homeDir`):
  the `c` picker opens there when the workspace has no base dir, and the ⚙️
  base-dir placeholder reads `<dir> (default)`. The FE reads `defaultDir ||
  homeDir`; the old alias field went in phase 1 increment 1.9. A ticket's
  `url` is the stored one (the API's or the pasted link); without one it
  shows no link, since no Linear workspace is built in
  ([integrations](integrations.md#linear)).
- **The console's flag (phase 0 increment 0.9), a plugin since 3.17.** The
  console runs Claude agents with permissions bypassed that commit and merge
  `--no-ff` into this checkout's current branch, so it is the owner's opt-in.
  It is the requests plugin, `plugins/requests/` (`manifest.js`;
  `server/index.js` `register(ctx)` around `server/requests.js`
  `setupRequests`; `client/`; `styles.css`; `probes/`). The manifest's enable
  rule: `SCRIPTORIUM_REQUESTS=1` in the shell (`REPORT_VIEWER_REQUESTS=1` in
  the owner's plist), an env-file line on the primary only (2.11) or settings
  `integrations.requests.enabled`; no guard and no `liveData` (0.9 set no
  isolated requirement; 1.3's primary-only steps stay inside `setupRequests`,
  below). Only the plugin host reads the flag; `setupRequests` and
  `register()` never do. Off, the plugin is never registered: the host's stubs
  answer its paths ([plugins](plugins.md#the-host-and-serverjs): every
  `/api/requests*` path and the `REQUESTS_TEST` seam a JSON 503
  `plugin_disabled`, the SSE `/api/requests/events` 204, so an old tab's
  EventSource stops, the stream upgrade 503); no reconcile, sweep or reaper
  runs, and the client never loads (no ✦ chip, `r` unbound, no event stream,
  a persisted `requestsOpen` left as it was). `features.requests` is the
  plugin's state (`[features] requests=on(env=1)` for the owner,
  `off(default)` elsewhere). Restart is core's, not the plugin's (below). At
  shutdown the plugin's `onStop` runs `quiesce()`: no new root-checkout git
  step or reaper pass starts and the exit's `Promise.allSettled` awaits the
  running ones (a merge's `git merge --no-ff` on main), bounded by
  `shutdownCapMs`. The reaper is `ctx.timers.every("reap")` (`setupRequests`'
  `timers`; `requests.reap` in `/api/diagnostics`, cancelled when the plugin
  stops or fails; 5.26); the merge gate's 400 ms boot-health poll and the
  change stream's 25 s heartbeat stay on the globals (per run, per connection).
  probe-lib blanks the flag, so a probe that needs the console passes it
  `=1`, in either spelling (the manifest's `probe.env`, requests-reap-orphans'
  boot, requests-quiesce, restart-button-browser, shutdown-fast, fe-smoke,
  agent-stops-browser, trust-wall). A `scripts/dev.sh` server inherits it
  from its shell (an app terminal's shell carries none: `childEnv`), so run
  `SCRIPTORIUM_REQUESTS=1 scripts/dev.sh` to work on the console. The merge
  gate's boot-health server (`bootHealthCheck`, `childEnv` purpose
  `server-boot`) is the exception: it passes `REPORT_VIEWER_REQUESTS=1` as an
  override, so the candidate tree boots with the console on (in probe mode,
  `SCRIPTORIUM_MODE=probe`, with the primary's `SCRIPTORIUM_API_AUTH=report`,
  its state in `<worktree>/.gate-state/<uuid>`) as
  the owner's restart will, and it refuses the tree unless `/api/config`'s
  `plugins` row has requests `on` (the host catches a `register()` that throws
  and boots on; requests-clean-main pins it). Fork-aware
  merging is Phase 3.
- **Requests and the instance mode (phase 1 increment 1.3).** `setupRequests`
  takes `isPrimary` (`ctx.isPrimary`: `config.js` `IS_PRIMARY_INSTANCE`,
  [foundation.md](foundation.md)) where it compared `currentPort` with
  `livePort`. Only the primary clears pending restarts at boot. The boot
  reconcile, the orphan-worktree sweep and the reaper share one gate: the
  primary, or an instance scoped by `REPORT_VIEWER_WORKTREES_ROOT` (a dev boot,
  a probe); anything else touches no run, worktree or process. The reconcile
  checks that gate BEFORE its bootId probe: a non-primary misboot on the live
  state dir while the live server is down (the instance lock refuses it only
  while that server runs) must leave its runs to its next boot. The probe
  targets this server's own port (`currentPort`; 1.4): the instance lock means
  no other instance shares the state dir, so it only tells this process from
  a stranger answering there. Its port and bootId come from `ctx.services`,
  which core seeds: `core.port` (`server.js`'s `PORT`), `core.bootId` (the
  `BOOT_ID` `/api/config` serves), `core.repoRoot`, `core.stateDir`. The agent
  prompt's never-drive rule (`requestAgentServerRule`) names "the primary
  server on port `<PORT>`" on the primary; elsewhere "the primary server (port
  `<livePort>`, the literal `3777`) or this server on port `<PORT>`", so a dev
  server never calls itself the primary.
- **Run logs, retention and DELETE (5.15).** A run's log
  (`request-runs/<runId>.log`) that would pass `requests.runLogMaxBytes`
  (`SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES`, 8 MiB; 0 on a legacy-preset install:
  no cap) moves to `<runId>.log.1`, replacing the older one, and a fresh log
  starts: a run keeps at most twice the cap. `readRunLog` (`.1` then `.log`) is
  the one reader: the peek's replay; live lines come from memory, so a rotation
  never breaks an open peek; the reaper's idle clock takes the newer mtime.
  A running run writes its log through one write stream (4.12,
  `server/run-log.js` `createRunLogWriter`): `fs.createWriteStream` with flags
  `a` on an fd opened synchronously, so a rotation's rename never races its
  open; chunks in flight on the rotated-out stream land in `.log.1`, in order.
  `executeRun`'s `finally` closes it however the run ends (each return, a
  crash, a cancel's SIGKILL), the reaper when it marks a run interrupted, and
  `quiesce()` settles with `closeAll()`; from then on an append is the
  synchronous pre-4.12 path, and a chunk for a run still closing waits for its
  stream. The cap counts the bytes queued into a segment. The file trails the
  run by its writes in flight (milliseconds; longer only on a stalled disk):
  `readRunLog` takes each segment's acknowledged bytes from disk and the rest
  from memory, so a replay misses none. A failed create, open or write is
  counted in `runLogWriteFailures` (warn once per run, then debug) and never
  thrown; the next append opens a fresh segment. No `onFlush`: a stream cannot
  be flushed synchronously, so chunks still in flight at the shutdown cap are
  lost, as on a crash. `api.runLogStats` (`{open, closing, ending}`).
  The peek's xterm (`client/requests.js` `openPeek`) keeps `/api/config`
  `terminalScrollback` rows, as the workspace terminals do (50,000 from a
  server without the field; 5.20a).
  The `requests.runLogs` storage provider ([state-files](state-files.md#retention))
  lists, reason `idle`, each `.log`/`.log.1` of a merged, followed-up, failed
  or complete request (`TERMINAL_REQUEST_STATUSES`) whose `updatedAt` and the
  file's mtime are over `requests.runLogDays` days old
  (`SCRIPTORIUM_REQUEST_RUNLOG_DAYS`, 30; 0 on legacy: off), never one with a
  run or merge here (skipped `request-busy`); the record stays. Every requests
  refusal is the envelope; a missing (or non-id) request is 404
  `request-not-found` on every route. Apply
  re-checks (`status`, `busy`, `young`, `changed`, `gone`, `off`).
  `DELETE /api/requests/:id` (JSON only: send `{}`; else 415 `json-required`)
  answers 404 `{code: "request-not-found"}` (an older server: express's HTML
  404, no code), 409 `{code: "request-busy", reason, status}` (`status`: not
  terminal; `merge-queue`: its merge runs or waits; `run-active`: a run or a
  queued run here), else removes the record, then each run's `.log` and `.log.1`
  in one synchronous step, publishes the change and answers 200 `{ok, id,
  removedLogs}`. A run id that is not a plain name is never a path. A
  deleted id is never written again (`deletedRequestIds`: `saveRequest`
  answers null), so a `/message`, `/complete` or `/retry` that read the record
  before the DELETE answers 404 and starts no run. `REQUESTS_TEST` also serves
  `GET /api/requests/_test/run-log-limits` (`api.runLogLimits`).
  The client (`client/requests.js`) shows **Delete…** only for those four
  statuses, binds no key to it and asks in place ("Delete request?" and
  Cancel, Cancel focused; Escape backs out, `client/index.js`); the confirm
  sends `{}` as JSON. A 200 or the JSON 404 drop the row and show its
  neighbour (the row that slid into its slot: `markComplete`'s rule); a 409
  shows its reason under the title; an HTML 404 or a 405 says "not supported
  by this server". That line goes once a GET begun after it (a change's, a
  reconnect's, the row selected again) shows its cause gone (another status;
  a 409 `run-active`/`merge-queue` no longer busy; any other refusal: the GET
  answers). A change whose GET of the shown request answers 404 (a delete
  elsewhere) shows the neighbour the same way. The step lives in the
  module (`deleteUi`), and a header re-render keeps focus on the same
  `data-act` control (else its fallback, else the pane), never `<body>`.
- **Restart is core's (3.17).** `server.js` mounts `createRestartRoute`
  (`POST /api/server/restart`, [service](service.md#restart-preflightjs))
  whatever the plugin's state; the console's Restart button is its one FE
  caller (the Settings page's restart bar runs that flow through the
  client's `server-restart` service, 2.10). Only the primary restarts: any other instance answers `skipped`
  with its mode and reason, and since 1.5 a primary that is not its
  `launchdLabel`'s (`config.js` `SERVICE_LABEL`) running launchd job answers
  `skipped`+`unsupported`.

### The FE module (`requests`)

The FE guide's entry (moved verbatim from
[public/js/CLAUDE.md](../../public/js/CLAUDE.md), 4.33, 2026-11-02):
`requests` (the requests plugin's client
  since 3.17, [workspaces.md](../../docs/agents/workspaces.md):
  `plugins/requests/client/requests.js` is the console, incl. a finished
  request's Delete… (5.15: no key, an in-place confirm) and the boot-aware
  Restart button (wait for a new `bootId`, reload only if the page's
  code/flags changed), and exports the ✦ `#requestsToggle` it creates;
  `client/index.js` `activate(host)` adds that chip (order 9000, last in the
  slot by the plugin's `styles.css`), its two pages, `r` and nav 250, then
  runs `initRequests(host)` (its `host.events`) and a persisted `requestsOpen`'s restore. The loader
  loads it only while `/api/config.plugins` lists it `on`, so with the
  console off no chip, key, stream or socket exists (smoke G8's off arm,
  G9); `core/util.js` `requestsConsoleEnabled` still declines an open on an
  explicit `features.requests: false`).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `workspace-store.js` | `probe-workspaces-all.sh` (66 checks, the `every` timers among them, + `state-boot`'s 21: a boot on corrupt state files) + `probe-fe-smoke` + `node --test test/integration/workspaces.test.mjs` (the routes over HTTP: create, update, items, `home-dir`, delete) | 4.5s + 24.4s + ~2s |
| ↳ the ticket/`autoOpenReports` normalizers, `onChange` in `workspace-store.js` | + `probe-report-config` (the store: normalizers, `onChange`'s change shape, a throwing listener, the silent restore, the unsubscribe) | 0.2s |
| `plugins/ticket-worktrees/**` (the manifest, `server/` incl. `worktrees.js`, `repos-store.js` and `register(ctx)`, `client/`) | `scripts/probe-plugins-all.sh ticket-worktrees plugins-off --only ticket-worktrees` (`probe-ticket-worktrees`: the matcher, the manifest, the candidate order and fall-through over an injected finder and fixture git repos, the owner-shaped dry run (every pair resolves as before), the store's load/save/quarantine/read-only, `register(ctx)`'s routes and lifecycle; then the plugin off) + `probe-workspaces-all.sh workspaces` (the ticket-terminal case below) + `probe-fe-smoke` + `probe-state-cli` (its `STATE_FILES` row) + the `plugins/**` row in [plugins.md](plugins.md#verification-gates) | ~6s + 3.6s + 24s |
| `plugins/report-watcher/**` (the manifest, `server/` incl. `register(ctx)`, `client/`) | `scripts/probe-plugins-all.sh report-watcher plugins-off --only report-watcher` (`probe-report-watcher`: the manifest and guard, the watcher over fixture roots, `register(ctx)` over a fake ctx: the late refresh, `addFile` per opted-in workspace, a delta re-decides, nothing re-arms while stopping or after `onStop`; then the plugin off) + `probe-fe-smoke` (the checkbox in the slot, absent with the plugin off) + `scripts/probe-all.sh shutdown-fast` + the `plugins/**` row in [plugins.md](plugins.md#verification-gates) | ~10s + 24s + 22s |
| ↳ the `/api/terminals` target resolution (`resolveTarget`) | `probe-workspaces-all.sh workspaces` (its ticket-terminal case: a fixture repo as `SCRIPTORIUM_DEFAULT_PROJECT_DIR`, the base dir with the plugin off, the ticket's worktree with `=1`, the base dir for a worktree outside the roots) | 3.6s |
| `plugins/requests/**` (the console: the manifest, `server/` incl. `register(ctx)`, `client/`, `styles.css`) | `scripts/probe-plugins-all.sh requests` (its three probes. requests-clean-main, unit: a dirty root blocks a run, the merge gate's boot-health server (console on, probe mode, report API auth, no `secrets.json`), the never-drive rule on both arms, `maxMergeRetries: 0`, no flag read in `requests.js` or `register()`, no Restart in `setupRequests`. requests-reap-orphans: the reaper (its `every("reap")` timer: period, overlap, the `quiesce()` cancel; `requests.reap` in `/api/diagnostics`), the boot reconcile's bootId fence, the `isPrimary` gates, a source check of core's `core.bootId`/`core.port` seed and `register()`'s `isPrimary: ctx.isPrimary`, `livePort: 3777`; a real boot with `REQUESTS=1` (the served bootId is the reconcile's across a restart, list 200, stream 101), then case 16, the flag blank: the host's stubs (GETs and the seam 503 `plugin_disabled`, SSE 204, upgrade 503) and, once `/api/config` proves probe mode, a same-origin JSON Restart POST under a fictional label answering `skipped`. requests-quiesce: a boot from a copy of the checkout with a `git` shim; SIGTERM while a run's `git status` is held exits `exit=closed` once released (git not killed, no later step), never released `exit=cap`) + `scripts/probe-all.sh shutdown-fast` (the `onStop` quiesce) + `probe-events-socket` (the `requests` topic: `broadcastChange`) + `probe-retention-providers` (the run-log rotation and peeks, the stream closed at the run's end, `DELETE` in process and on a real server, a route's save after a DELETE, the limits `register()` passes per preset, the `requests.runLogs` provider in report, legacy and enforce) + `node --test test/integration/requests.test.mjs` (the nine routes over HTTP from a copied checkout, a fake `claude` and a logging `git`: no git call here) + `node --test test/unit/requests-run-log.test.mjs` (`server/run-log.js`: order, a read during writes and a rotation, the cap, a failed write or create counted not thrown, a late chunk, `closeAll`) + the `plugins/**` row in [plugins.md](plugins.md#verification-gates); `client/requests.js`'s Delete (and `client/index.js`'s Escape): + `probe-requests-delete-browser` (headless, the console on: Delete… absent for the six unfinished statuses (in page) and shown for the four finished (on disk), the in-place confirm, Cancel and Escape send nothing, one JSON DELETE, the real 200 (row, record and run logs gone, the neighbour shown, the draft cleared, focus kept in the pane), 409 run-active and status, an HTML 404 and a 405, the JSON 404, another tab's delete, each refusal's line cleared once its cause is gone; ~15s); `client/requests.js`'s peek terminal (`openPeek`): + `probe-restart-button-browser` (its xterm keeps the served `terminalScrollback` across a kept restart, and 50000 from a config without it; a changed value alone reloads the page; ~15s); `client/requests.js`'s feed (`connectRequestEvents`): + the `js/events.js` row's push-topic gates in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) (`probe-connection-pool-browser`, `probe-restart-seamless-browser`, smoke G8); the Restart route: the `restart-preflight.js` row in [service.md](service.md#verification-gates) | ~14s (3s + 7s + 4s) + ~22s + ~10s |
