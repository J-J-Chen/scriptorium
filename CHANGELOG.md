# Changelog

All notable changes to scriptorium are recorded here. The format follows
[Keep a Changelog 1.1](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html): while the
version is 0.x, a minor release carries features or anything that needs
upgrade notes, and a patch release carries fixes.

## [Unreleased]

### Added

- Mirror eviction. The server keeps a copy of each terminal's screen and
  history (its mirror) so a reconnecting tab gets the screen back at once. A
  check every minute now frees the mirror of a terminal whose shell has
  exited, been hibernated or died once nobody has viewed it for
  `SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN` minutes (30 by default), and, while all
  mirrors together hold more than `SCRIPTORIUM_MIRROR_BUDGET_MB` MiB (512 by
  default), the least recently viewed of those first. A running terminal is
  never freed. Opening a freed terminal rebuilds its screen from its
  transcript, as after a restart. `GET /api/diagnostics` lists both budgets,
  and a freed terminal's `mirror` there reads `state: "dormant"` with the new
  `dormantReason: "evicted"` ([Budgets](docs/operations.md#budgets)).
- A terminal whose ptyhost daemon speaks a protocol version this server
  cannot talk to (one started by a newer or much older version) no longer
  freezes on "reconnecting". It keeps running and capturing to disk, its pane
  shows a read-only banner with Keep read-only and End session, typing there
  is refused at once, one notification lists such terminals, and the restart
  preflight warns before a restart into a version that would block a running
  terminal. `GET /api/terminals` and `GET /api/diagnostics` carry
  `hostProtocol` for a blocked terminal only.
- A light theme. Settings → Display picks Dark (the default), Light or Match
  the system, for this browser; terminals follow at once, and so do their
  answers to a program's colour queries. Its text greys read at WCAG AA
  (4.5:1) on its base and mantle (--text-muted and brighter on every
  surface), and each accent on every surface and on its own tinted button or
  chip; a style that sets its text colour and a plain, tinted or scrim
  background, and reads at AA in the dark theme, does in the light one too.
  Other text can read lower, such as a dimmed (faded, pending or disabled)
  row, a dim grey on a darker panel or a parent's tint, or text already
  under AA in the dark theme.
- Settings → Display → Desktop notifications: an "Enable desktop
  notifications" button while the browser has not decided, or the decision it
  made.
- Log rotation. The service log (`launchd.out.log`/`launchd.err.log`,
  `logs/service.out.log`/`logs/service.err.log` or `logs/server.log` in the
  state dir) no longer grows without bound: at boot and every 10 minutes, a
  file the server's stdout or stderr appends to that has passed
  `SCRIPTORIUM_LOG_MAX_BYTES` (10 MiB by default, at least 1 MiB; shell env or
  `settings.json`) is copied to `<name>.1`, replacing the older copy, and
  emptied, with one `[log-rotate]` line. Both files are made readable only by
  you. A log it cannot prove is opened for appending is left alone, with one
  warning, and so is one too big for the free disk space; a copy that fails
  keeps the older `<name>.1` ([Log rotation](docs/operations.md#log-rotation)).
  `scripts/settings.mjs set logging.maxBytes` and the Settings page refuse a
  value under 1 MiB, naming the range, and store 0 as 0 (the default).
- An update banner after any restart. An open tab used to keep running the
  page code it loaded until reloaded by hand, unless its own Restart button
  restarted the server. Now, after any restart (`scripts/server.sh restart`,
  a crash, an update), a tab whose page code or browser settings are out of
  date shows one "Scriptorium updated to a new build" notification with
  Reload. A hidden tab that holds no unsent text (no typed or focused text
  field, no open message edit) reloads itself instead, 2 to 10 seconds
  later; `SCRIPTORIUM_FE_AUTO_RELOAD=0` keeps it to the banner, and
  `/api/config` serves the setting as `autoReload`. A tab reloaded that way
  leaves every terminal's size alone until you look at it again.
- Build identity: `/api/config` `build` and the `[boot] build` mark; a
  Settings About row. `/api/config` serves `build: {version, sha, dirty}`:
  package.json's version, the checkout's commit (12 characters) and whether
  tracked files differed from it at boot (`sha` and `dirty` are null outside
  a git checkout). The boot log gains one `[boot] build version=… sha=…
  dirty=…` line, `GET /api/diagnostics` carries the same three in its
  `build`, and Settings → About shows the version, the commit (marked
  dirty), the mode and the state dir. The update banner now reads
  "Scriptorium updated to v<version>". A change of `build` alone (a
  server-only commit) never reloads a tab after a Restart-button restart.

### Changed

- A new install's browser terminals keep 20,000 rows of history
  (`SCRIPTORIUM_BROWSER_SCROLLBACK`, served as `/api/config`
  `terminalScrollback`) instead of 50,000. `GET /api/diagnostics` lists it
  among the budgets.
- `GET /api/diagnostics` lists the server's periodic timers in `timers`, each
  named `<area>.<name>` (for example `notifications.sweep` or
  `agents.hot-lane-floor`), with its period, runs and failures. A core timer
  whose step throws is now logged and counted in `failures`, and the timer
  keeps running; before, the throw stopped the server and the service
  restarted it. A plugin's timer still counts a failure in its plugin's health.
- The browser's notification permission is no longer asked on your first
  keypress or click. Only "Enable desktop notifications" asks: the Settings
  button, or the button on the toast a blocked calendar reminder leaves. A
  permission you already granted or blocked is left as it is.
- Muted text (hints, counts, times, key legends) is a little brighter, so it
  reads at WCAG AA (4.5:1). The workspaces sidebar is a navigation landmark
  holding one list per date group.
- For plugin clients: the toast classes are now `.toast` and `.toast-<kind>`
  (were `.report-notification*`), the toast stack is `#toastStack` (was
  `#reportNotificationStack`), and `/js/core/dom.js` and
  `/js/core/constants.js` renamed `reportNotificationStackEl` →
  `toastStackEl`, `reportListEl` → `workspaceTreeEl` and
  `REPORT_NOTIFICATION_MS` → `TOAST_MS`. The old export names and the old id
  have no alias: a client that imports one fails to load.
- A terminal's ptyhost daemon now lets go of its cached copy of the
  terminal's history once it has gone 30 seconds without sending it,
  instead of keeping it for as long as the terminal runs; a reconnect within
  those 30 seconds still reuses it. It also builds that copy in one buffer
  instead of four, so with a 30 MiB history a daemon peaks near 65 MB
  instead of 155 MB when a tab attaches, and near 110 MB when a restarted
  server attaches after those 30 seconds. The memory it lets go of returns
  to the system only after the daemon's next garbage collection, and on
  macOS some minutes after that. A daemon with a 30 MiB history runs one on
  its own; an idle one with the default 10 MiB history may not, and then
  holds about 38 MB, some 7 MB more than it settled at before this change
  (30-31 MB), until a later attach makes it collect. The daemon's log
  (`ptyhost/<id>.log` in the state dir) says `history cache released`, and
  each attach line says `cache hit` or `cache miss`
  ([ptyhost HISTORY cache](docs/reference/ptyhost-history-cache.md#memory)).

### Deprecated

- The `.report-notification*` CSS classes. Each toast rule still lists them
  beside its `.toast*` twin, so a plugin client that builds the old classes
  keeps painting. They will be removed no earlier than the next minor release.

- `GET /api/requests/events` and `GET /api/slack/notifications/stream`, the
  two Server-Sent Events streams. The events socket (`/api/events/socket`)
  carries the same events on its `requests` and `slack` topics, so a tab no
  longer holds two HTTP connections open for them. Both routes still answer
  and still send every event. They will be removed one minor release after
  the release that deprecates them.
- The top-level `whatsapp` and `wechat` fields of `GET /api/config`. They
  are computed from each plugin's state and stay only for tabs opened before
  `features` and `plugins` existed. Read `features.whatsapp` and
  `features.wechat`, or the plugin's entry in `plugins`, instead. They will be
  removed no earlier than the next minor release.
- Error answers whose `error` is an object: the 503 that a route of a disabled
  or failed plugin answers (`{error: {code, plugin, reason}}`), the 503 of a
  route whose plugin features are off (`{error: {code, plugin, feature,
  reason}}`), and the 401 of a request without the API token (`{error: {code:
  "auth-required", message}}`). Each also carries the top-level `code` and
  `message` that every other error answer has, so read those. The object form
  will be removed no earlier than the next minor release.
- A `POST /api/server/restart` with no body. The app's Restart button sends a
  JSON `{}`, and a body-less POST is still accepted. It will be removed no
  earlier than the next minor release, after the button has sent JSON for a
  full release.

### Upgrade notes

These apply to an install from before this release.

- Nothing to do for the theme: it stays dark until you pick another. If you
  never answered the browser's notification prompt, desktop notifications
  stay off until you press "Enable desktop notifications" in Settings →
  Display. A plugin client of your own should build `.toast*` classes, find
  the stack as `#toastStack` and import `toastStackEl`, `workspaceTreeEl` and
  `TOAST_MS`.

- Nothing to do for the deprecated streams. A tab opened before the upgrade
  keeps using the two streams until it reloads; after the reload it uses the
  events socket.
- Nothing to do for the deprecated `/api/config` fields, error shapes and
  body-less Restart: the app reads `features`, `plugins` and the top-level
  `code` after a reload. A script of your own that reads `error.code` should
  read `code`, and one that posts to `/api/server/restart` should send `{}`
  with `Content-Type: application/json`.
- Settings names: every setting now has a `SCRIPTORIUM_` name. The old
  `REPORT_VIEWER_` spelling is still read. When both are set, the
  `SCRIPTORIUM_` one wins with a warning; for the state dir and the other
  isolation keys, two different values stop the server. `npm run config:gen
  -- --rename-hints` lists the new spellings (`--plist <file>` covers the
  service's plist).
- State dir: a new install keeps its state outside the checkout, in
  `~/Library/Application Support/scriptorium` on macOS or
  `${XDG_STATE_HOME:-~/.local/state}/scriptorium` elsewhere. A checkout whose
  `.logs/` already holds state keeps using it, and nothing is moved.
- Settings file: the first boot creates `<state dir>/settings.json`. An
  existing install's current values are copied in, so nothing changes; the
  shell env and `.env.local` still win over it.
- Credentials: the first boot copies the credentials in `.env.local` (and the
  Gmail token file) into `<state dir>/secrets.json`, readable by you only. The
  source files are left as they are. After that, removing a line from
  `.env.local` no longer disconnects that service: use Disconnect in Settings.
  `node scripts/secrets.mjs status` shows where each credential comes from.
  `SCRIPTORIUM_ENV_LOCAL_FILE` and `SCRIPTORIUM_SLACK_ENV_FILE` are gone.
- Storage budgets: a new install gets smaller defaults for terminal
  transcripts and the Requests run logs. An existing install keeps its old
  ones and is never shrunk. To adopt the new ones, stop the server and run
  `node scripts/settings.mjs set budgets.preset default`, which lists what
  changes ([Budgets](docs/operations.md#budgets)).
- Browser scrollback and mirror eviction: nothing to do. An existing install
  runs the `legacy` budget preset, so its browser terminals keep 50,000 rows
  and no mirror is freed; a new install gets 20,000 rows and eviction after
  30 minutes or past 512 MiB. Moving to the `default` preset (above) adopts
  both, and `SCRIPTORIUM_BROWSER_SCROLLBACK`,
  `SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN` or `SCRIPTORIUM_MIRROR_BUDGET_MB` sets
  one alone. An open tab picks up a new scrollback when it reloads.
- Log rotation: nothing to do. The first boot copies a service log already
  past 10 MiB to `<name>.1` and empties it, and makes the service logs
  readable only by you; the older lines are in `<name>.1`. A script of your
  own that reads the log from a remembered byte offset should read `<name>.1`
  from that offset when the log is now shorter, then the log itself
  ([Log rotation](docs/operations.md#log-rotation)).
- Terminal protocol range: nothing to do. Every daemon still speaks protocol
  1, which this version accepts, so no terminal is blocked by the upgrade.
- Terminal history cache: nothing to do. A terminal started after the
  upgrade lets go of its cached history; one already running keeps its
  daemon's behavior until its shell exits. The new
  `SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS` is for the probes only.
- Update banner: nothing to do. An existing install runs the `legacy`
  budget preset, so its tabs only show the banner and never reload
  themselves; a new install's hidden tabs reload. `SCRIPTORIUM_FE_AUTO_RELOAD`
  sets either one alone. `SCRIPTORIUM_TEST_ASSET_SALT` is a probe seam a
  probe instance reads; never set it.
- Node: Node 22.13 or newer is required (`engines`), and `.nvmrc` names 24.
  Run `npm ci` after updating.
