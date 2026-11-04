# Plugins — the server plugin host, the core facades and the registry — agent guide

This doc covers the server plugin host (`plugin-host.js`: manifests, the
once-per-boot state, `ctx`, boot phases, stops, stubs), the core facades
(`plugin-core.js`), `plugin-sdk.js`, `plugins/**`, the registry tools
(`scripts/plugins-index.mjs`, `plugin-probes.mjs`, the scaffold
`plugin-new.mjs`, the dry run `plugin-state-dryrun.mjs`), the probe runners' gate rows ([Probes](#probes)),
the host's `server.js` slots and the FE plugin host ([below](#the-fe-plugin-host);
modules: [public/js/CLAUDE.md](../../public/js/CLAUDE.md)). Hard rules and
shared gates: [root CLAUDE.md](../../CLAUDE.md).

## Where it stands

Every integration is a plugin (3.6–3.21): the [owner enable map](#the-owner-enable-map)
names each dir. A new one starts with `npm run plugin:new`
([Writing a plugin](#writing-a-plugin)).

A plugin that is not on is never registered: its paths answer a stub, it runs
no timers, opens no streams or sockets, its `/plugins/<id>/` files answer 404
and (3.4) its client never loads, so it paints no chip. Its state is decided
once per boot, so a Settings toggle applies at the next restart (but
`liveSetting`).

## Layout

- `plugins/<id>/manifest.js`: the manifest, as its default export. It stays
  light (doctor, the dry run and `plugins-index.mjs` import every manifest):
  it reaches only own-dir modules importing neither `plugin-sdk.js` nor npm.
- `plugins/<id>/server/index.js` exports `register(ctx)`; its other
  server modules sit under `server/**`.
- `plugins/<id>/client/index.js`, `client/**` (browser modules, 3.4's FE host)
  and `styles.css`.
- `plugins/<id>/probes/probe-<name>.mjs` (or a `.py` its `.mjs` sibling
  launches): [Probes](#probes).
- `plugins/<id>/scripts/`: helpers a server module reaches by
  `new URL("../scripts/<x>.py", import.meta.url)` (registry rule (d)).
- No other plugin path holds JS. `scripts/source-globs.mjs` puts
  `plugins/index.js`, `plugins/*/manifest.js` and `plugins/*/server/**` in the
  server globs, `plugins/*/client/**` in the FE globs and `plugins/*/probes/**`
  in the script globs, so lint, `probe-env-example`, `probe-agent-docs`,
  `deexport-internal` and A14 (`probe-lazy-seed`) see them;
  `probe-restart-preflight`'s temp trees copy `plugins/`.
- **`plugins/index.js` is generated and committed.** `npm run plugins:index`
  (`node scripts/plugins-index.mjs [--write | --check] [--root <dir>]`) scans
  the `plugins/<id>/` dirs that hold a `manifest.js` (dot dirs skipped), sorts
  them by `order`, then id, and writes static imports of each manifest and
  `server/index.js` as `PLUGINS = [{manifest, server}]` (`server` null without
  one); temp+rename, only when the text changes. The static imports put every
  plugin in the restart preflight's `server.js --import-check` graph. Run it after adding, removing or
  re-ordering a plugin, or giving one a `server/index.js`, and commit the
  result; `--check` (exit 1 when stale) runs in `probe-plugin-registry`.
  An archive that export-ignores a plugin regenerates cleanly: a release runs
  `--write` in the archived tree before committing (5.11).
- **State.** Existing `STATE_DIR` files the manifest lists in `stateFiles` keep
  their paths, never migrated; new state goes under
  `STATE_DIR/plugins/<id>/` (`ctx.statePath(name)`).

## The manifest

`validateManifest(manifest)` (pure) returns one `"<id>: <problem>"` string per
problem (`[]` = valid); an unknown field is a problem. `probe-plugin-registry`
adds the checkout rules ([Registry and layering](#registry-and-layering)).

| field | rule |
|---|---|
| `id` | lowercase words joined by dashes; its `plugins/<id>` dir name |
| `title` | non-empty |
| `platforms` | a non-empty subset of `darwin`, `linux` |
| `order` | a number: `/api/config.plugins` lists by (order, id); registration and boot hooks run in that order, but a plugin runs after every plugin its `requires.plugins` names; stops and flushes run in reverse |
| `defaultEnabled` | a boolean; `false` for every shipped plugin (registry) |
| `settingsKey` | the dotted schema key that enables it: its Phase 2 key ([owner enable map](#the-owner-enable-map)), or for a plugin with none, its own `config` row `integrations.<camelId>.enabled` with env `SCRIPTORIUM_PLUGIN_<ID>` (`pluginSettingsKey(id)`, `pluginEnvName(id)`; dashes become `_`) |
| `enableAliases` | `[{env, when: "1" \| "set", shellOnly?}]`: env names that also enable it |
| `enableByFeature` | `true`: a feature its row, alias or setting turns on also makes the plugin a candidate (step 3) |
| `liveSetting` | `true` (slack, linear: a 2.9b live gate the plugin reads; google: an env-only row): only an env `=0` keeps it off (step 3) |
| `guard(ctx)` | synchronous `→ {ok, reason}` (or a boolean): the Phase 0 isolated-instance rule, verbatim. Its ctx is `{config, settings, caps (caps.static), platform, mode, isPrimary}`; a throw or a promise refuses |
| `liveData` | `true` (the primary only) or `{fixtureEnv: [names]}` (a non-primary instance needs every one set) |
| `requires` / `optional` | `{tools, capabilities, plugins}`: hard, or reported only (`optionalMissing`). A tool or capability is a name or `{name, unlessEnv: [names]}`, met when any `unlessEnv` name is set; a capability is `app:<Name>`, a `capabilities.js` facility or a tool ([platform](platform.md)); `plugins` are ids that must be on |
| `features` | `{<camelName>: {default, settingsKey?, enableAliases?, requires?, guard?}}` |
| `routePrefixes`, `legacyPaths`, `upgradePaths`, `streams` | literal absolute paths; it owns each one and everything below it. Never `/` or `/api`. `legacyPaths` are old core URLs kept for old tabs (`ctx.mountLegacy`); `streams` are SSE paths |
| `stateFiles` | existing `STATE_DIR` file names |
| `terminalTargets` | resolver types beyond the id rule (never `base`, `home`; 3.12: `ticket`) |
| `config` | `config/schema.js` rows the plugin adds; an enable key is `restartRequired: true` ([Open items](#open-items)) |
| `notifications` | `{sources: [{id, dndBell?}]}` |
| `boot` | the boot phase that completes its boot ([Boot](#registration-and-the-boot-phases)); default `late` |
| `stopBefore` | plugin ids this one stops ahead of |
| `events` | `true`: it owns the events-socket topic `<id>` (`ctx.events`) |
| `client`, `styles` | `{entry: "client/….js"}` (other `/js/` imports: `scripts/fixtures/fe-legacy-imports.json`, `probe-fe-layering` (j)) and exactly `"styles.css"`, served under `/plugins/<id>/` while it is on |
| `probes`, `probe` | `{unit?, integration?}` probe names without `probe-`; `{env?, fixtures?}`, the env `plugins-off`'s on-leg boots it with |
| `entries` | root files live shells execute by path that this plugin owns ([Root entries](#root-entries-m8)) |

## Plugin state

`resolvePluginState({manifest, config, settings, caps, platform, mode,
plugins})` (pure) decides one plugin; `resolvePluginStates` decides them all,
sorted by (order, id), each `requires.plugins` resolved first (a cycle leaves
every plugin on it unavailable; an invalid manifest is `failed`, reason
`invalid manifest: …`, logged at boot). The order:

1. a platform the manifest omits: `unavailable` (`platform: …`), even
   over `=0`;
2. the `settingsKey` row or any alias `=0` in an env layer: `off` (`env X=0`);
3. a candidate when that row is `1` or an alias matches its `when` (`"1"`, or
   `"set"`: any non-empty value) in an env layer, else when settings.json holds
   true, else (`enableByFeature`) when a feature's own step 3 asks (its `=0`
   never turns the plugin off), else by default (`defaultEnabled`; a
   feature's `default`); with `liveSetting`, whatever settings.json says;
4. a failed `guard`: `off` (`guard: …`); `liveData` on a non-primary instance
   without its fixture env: `off` (`isolated: …`);
5. a hard requirement missing and not excused by its `unlessEnv`:
   `unavailable` (`missing tool x, capability y, plugin z`);
6. otherwise `on`. Features resolve by steps 2–5 inside an on plugin; a plugin
   not on has every feature `off` (`plugin <state>`).

Precedence is process env > env file (`.env.local`) > settings.json > default,
and `source` says which decided (`process`, `file`, `settings`, `default`).
Provenance comes from Phase 2's loader (`config/load.js` `resolveConfig`).
Names reach schema rows through `keyOf` (`spellingIndex`), so both
spellings of a row are one switch: `REPORT_VIEWER_X=0` turns off a plugin
whose key's env is `SCRIPTORIUM_X`. Provenance is per row, so a `shellOnly`
alias makes its whole row shell-only: a value from the file layer counts as
unset. An enable row set to `""` reads as `0` (the loader types it `false`),
following the root rule that a set env var, even `""`, wins. A settings.json
value counts when it is a boolean or `1`/`true`/`on`/`yes`, `0`/`false`/
`off`/`no`.

After construction nothing moves a state except a failure: a throw in
`register()` or a boot hook (or a rejected boot hook) marks that plugin
`failed` (D14), and with it every plugin still on that requires it (`requires
plugin <id>, which failed`; one not yet registered never is). From then on
`/api/config` and `/api/plugins` list its features `off` (`plugin failed`), as
`isOn` answers. A Settings toggle shows as `pending` in `/api/plugins`; a row
an env layer decides never goes pending. A tool only
`caps.refine()` (the login shell) found leaves the plugin `unavailable`, its
reason gaining `(<tool> found via your login shell: restart to enable)`.

## The owner enable map

What keeps each plugin on for the owner; re-grepped 2026-10-31 against
`config/schema.js`, `config.js`. Every Phase 0 flag below except `REPORTS_DIR`
is the legacy spelling of its `settingsKey` row, so its canonical
`SCRIPTORIUM_` spelling reads the same; the alias keeps `shellOnly` and
`when`. A merge that adds a plugin or changes its enable fields updates its row
([The dry run](#the-dry-run) checks it).

| plugin (feature) | where | Phase 0 flag in the owner's plist (`enableAliases`) | Phase 2 key (`settingsKey`) | isolated-instance guard (Phase 0, verbatim) | owner state |
|---|---|---|---|---|---|
| whatsapp | `plugins/whatsapp/`, live only | `REPORT_VIEWER_WHATSAPP=1` | `integrations.whatsapp.enabled` | `liveData.fixtureEnv`: `_DB` + `_PREFS` | on |
| wechat | `plugins/wechat/`, darwin | `REPORT_VIEWER_WECHAT=1` | `integrations.wechat.enabled` | `liveData.fixtureEnv`: `_FIXTURE` | on |
| notion | `plugins/notion/`, darwin + live | `REPORT_VIEWER_NOTION_DESKTOP_OPEN=1` | `integrations.notionDesktopOpen.enabled` | its `guard`: primary only; the `_LOG` seam only off-primary | on |
| usage | `plugins/usage` | `REPORT_VIEWER_CLAUDE_USAGE`, `_CODEX_LIVE_USAGE`, `_CURSOR_USAGE` `=1` (features, `enableByFeature`) | plugin: `integrations.usage.enabled` (a core row, env `SCRIPTORIUM_PLUGIN_USAGE`); features: `integrations.{claudeUsage,codexLiveUsage,cursorUsage}.enabled` | feature guards: `_CLAUDE_USAGE_URL`, `_CURSOR_USAGE_FIXTURE` | on, all features |
| google (gmail, gcal) | `plugins/google/`, `liveSetting` | none | plugin: `integrations.google.enabled` (a core row, env `SCRIPTORIUM_PLUGIN_GOOGLE`); features: `integrations.{gmail,gcal}.enabled` (live) | none: no probe store holds a Google token | on; features as the 2.9 preset wrote |
| linear | `plugins/linear/`, `liveSetting` | none | `integrations.linear.enabled` | the upstream guard (2.11) | as the preset wrote |
| linear (desktopOpen) | its feature | `REPORT_VIEWER_LINEAR_DESKTOP_OPEN=1` | `integrations.linearDesktopOpen.enabled` | its `guard`: primary only; the `_LOG` seam only off-primary | on |
| ticket-worktrees | `plugins/ticket-worktrees` | `REPORT_VIEWER_TICKET_WORKTREES=1` | `integrations.ticketWorktrees.enabled` | none | on |
| report-watcher | `plugins/report-watcher` | `REPORTS_DIR` set (`when: "set"`) | `integrations.reportWatch.enabled` | its `guard`: a root | on |
| window-descriptions | `plugins/window-descriptions` | `REPORT_VIEWER_WINDOW_DESCRIPTIONS=1` | `integrations.windowDescriptions.enabled` | its `guard`: off-primary needs `_CODEX` | on |
| pr-reviews | `plugins/pr-reviews` | `REPORT_VIEWER_PR_REVIEWS=1` | `integrations.prReviews.enabled` | needs `_GH` | on |
| requests | `plugins/requests` | `REPORT_VIEWER_REQUESTS=1` | `integrations.requests.enabled` | none (1.3's stay in `setupRequests`) | on |
| cswap-accounts | `plugins/cswap-accounts`, cswap exists | `REPORT_VIEWER_CLAUDE_ACCOUNTS=1` | `integrations.claudeAccounts.enabled` | its `guard`: off-primary needs `_CSWAP_PATH` | on |
| slack (messages, notifications, realtime) | `plugins/slack`; features on by default, realtime's transport from the credentials | none | `integrations.slack.enabled` (`liveSetting`) | the upstream guard (2.11) | as the preset wrote (on) |
| slack (askSlack) | default on, `requires.tools: ["codex"]` | none | none | a codex | on |
| slack (desktopOpen) | the feature | `REPORT_VIEWER_SLACK_DESKTOP_OPEN=1` | `integrations.slackDesktopOpen.enabled` | its `guard`: primary + darwin; the `_LOG` seam only off-primary | on |

## The host and `server.js`

`plugin-host.js` does nothing at import; building the host
(`createPluginHost({manifests, caps, config, settings, platform, mode, core})`)
runs only the guards. `server.js` builds it after `SETTINGS.commitBoot`
from `PLUGINS`, `CAPS`, a config adapter over `config.js`'s installed
resolution (settings.json's boot layer reads as a `"settings"` source; no
credentials: `value` = `readRow`; `source`, `spelling` = `readRowOrigin`;
`keyOf` = `spellingIndex(SCHEMA)`; `live` = `SETTINGS.live`),
`{value: settingsValue(SETTINGS.current(), key)}`, the platform adapter,
`INSTANCE_MODE` and `core: {stateDir, secrets, logger, createLogger,
shutdownCapMs, isShuttingDown, extensions, services, events}` (`events`: 5.19's
events-socket publisher; `services`:
`core.{bootId,repoRoot,stateDir,port,stateProblems,terminalPath,assertPathAllowed,claudeSettings,resumeAssumeYolo}`
and `core.{slack,linear,google}`, the handles those plugins' `register`
reads; core reads theirs back as `<id>.core`). Each slot below is commented
"plugin host" in `server.js`; with no plugin each passes through.

- **Dispatcher.** One `app.use(pluginHost.middleware)` right after
  `express.json` and its `req.body ??= {}` step: behind the trust wall, the API
  token and the shutdown fence, ahead of the statics, every
  core route and the error handler. A path no plugin owns goes on; one a
  serving plugin owns goes to its router, and on when nothing there matches;
  one a non-serving plugin owns gets the stub. Ownership is the
  manifests' four path fields, longest first. Path-scoped core middleware
  mounted after it never sees an owned path: a plugin that takes over paths
  core wraps (Slack's telemetry, 3.20a) mounts that middleware on
  `ctx.router` itself.
- **Stubs** (a plugin off, unavailable, failed, or on but not yet
  registered): JSON gets 503 `{ok: false, error: {code: "plugin_disabled" |
  "plugin_unavailable" | "plugin_failed", plugin, reason}}`, no-store, for
  every method. An EventSource (`Accept: text/event-stream`) gets 204 when off
  or unavailable (it stops) and its socket destroyed when failed or not yet
  running (it retries), the shutdown fence's rule: a non-200 ends an
  EventSource for good. A `router.feature()` route with
  every feature off (3.20b): `plugin_feature_disabled` and `feature` (`a|b`:
  any-of); an EventSource 204.
- **Error handler.** Its first line asks `pluginHost.handleBodyError`: the stub
  for a path of a non-serving plugin or of an off feature, a plugin's
  body-error mapper for its own paths, else core's handling.
- **Upgrade router** (`src/server/http/upgrade-router.js`, the one `upgrade`
  listener: [api-auth](api-auth.md#the-upgrade-router)). After the wall, the
  token, the shutdown check and the core sockets, `pluginHost.upgrade` takes a
  plugin path: `HTTP/1.1 503` then close when the plugin is not serving (the
  socket gets its own `error` listener first, as `rejectUpgrade`'s does: Node
  drops the server's before `upgrade`, and a peer reset mid-write would be an
  unhandled `error` that ends the process), its registered WebSocketServer
  otherwise; anything else falls through to the terminals match. A plugin
  never listens itself.
- **The `/plugins` mount** (3.4), right after `/shared`:
  `pluginHost.assetRouter({rootDir, setHeaders: revalidateHeaders})`.
  While a plugin is on (`isOn`: one that failed after boot stops being
  served), `/plugins/<id>/client/**` is `express.static` (no index, no
  redirect, no dotfiles) and `/plugins/<id>/styles.css` is its stylesheet
  (GET/HEAD), both no-cache + ETag like `public/`. Anything else under `/plugins`
  (an off, failed or unknown id, `index.js`, a manifest, `server/**`,
  `probes/**`) is a no-store 404. CSP `'self'` allows the loader's `import()`
  and `<link>`. `asset-fingerprint.js` hashes each plugin's `client/**`,
  `styles.css` and `manifest.js` (a missing one is skipped), so a client
  change reloads the page on the Restart button like a `public/` change.
- **`/api/config.plugins`**: `[{id, state, client, styles, features: {name:
  state}}]`, `client`/`styles` as `/plugins/<id>/<file>` or null. Stable across
  boots (no status, health, pending or time): not in `PER_BOOT_CONFIG_FIELDS`.
- **`GET /api/plugins`** (no-store): `{plugins: [{id, title, state, reason,
  source, registered, status, health: {errors, lastError}, timers, streams,
  pending, features: {name: {state, reason, source, pending, timers}}, client,
  styles}]}`. `status` is `inactive | booting | running | failed | stopped`.
- **Logs.** `[plugins] on=a,b off=c unavailable= failed=` after the `[caps]`
  line (none with no plugin); `[plugins] <id> failed: <where> threw: …`;
  `[plugins] <id>: invalid manifest: …`; `ctx.logger` is
  `createLogger("plugin:<id>")` (4.9: timestamped, levelled, redacted; a core
  without `createLogger`, as in `probe-plugin-host`, prefixes `[plugin:<id>]`).

## `ctx`

`register(ctx)` runs synchronously, before listen, and registers everything:
routes, upgrades, body-error mappers, stops and flushes, and its
[core facade](#core-facades) registrations. A returned promise, a throw, or a server module without `register`
fails that plugin alone: its timers clear, its streams end, its topic,
providers and services go.

| member | what |
|---|---|
| `id`, `manifest`, `mode`, `isPrimary`, `features` | identity; `features` is `{name: state}` for this boot |
| `config.value(key)`, `.source(key)`, `.live(key)` | a schema row from the boot's resolution, its layer, and `config.js` `live` (process > file > settings.json now > default) |
| `secrets` | the SecretStore (`SECRETS`): credentials never come from the env |
| `statePath(name)` | a `stateFiles` name → `STATE_DIR/<name>`, any other → `STATE_DIR/plugins/<id>/<name>` (the plugin makes the dir); absolute or `..` throws |
| `logger` | `debug`/`log`/`info`/`warn`/`error` (+ `child`, `raw` from `createLogger`), tagged `[plugin:<id>]` |
| `router` | an `express.Router` that sees full paths (`/api/<id>/…`), only ones the manifest owns |
| `router.postJson(path, ...h)` | 415 `{ok: false, error: "Send the request as JSON.", code: "json-required"}` unless `req.is("application/json")`: every POST that launches an app, kills a process or writes upstream uses it (the root invariant). Then it mints [`req.userAction`](#core-facades) |
| `router.feature(name or [names])` | 3.20b: `{on, stub(req, res)}` and the router's methods with `postJson`: its own while a named feature is on, else each registers the feature stub and drops the handlers; an undeclared name throws |
| `mountLegacy(path, ...h)` | `router.all` for a path in `legacyPaths` (anything else throws) |
| `upgrades.register(match, wss)` | a `{noServer: true}` WebSocketServer for an owned path; `match` is a literal path (it and below), a RegExp or `fn(pathname, req)`; `wss` gets `connection (ws, req, match)`; its clients get shutdown's 1012 |
| `streams.sse(req, res, {headers = true, retryMs})` | tracks an SSE response until it closes (the `streams` count, the shutdown end loop); sets the event-stream headers unless `headers: false`; returns `{send(event, data), end()}` |
| `retention.register(p)` | a [storage provider](state-files.md#retention) |
| `events.publish(topic, payload)` | a frame on its [push topic](foundation.md#srcserverhttp-46) `<id>` (manifest `events`; offered before `register()`, withdrawn on failure); else `false` (another name: once in `health`) |
| `bodyErrors.register(match, map)` | `map(error, req, res)` answers an `express.json` error on its paths, synchronously; sending nothing leaves it to core |
| `timers` | `setTimeout`, `setInterval`, `every` (5.26), `clearTimeout`, `clearInterval`, `clear`, `count`: tracked, cleared when the plugin stops or fails (one made later comes back cleared); a throwing callback is logged and counted, never fatal. Server code may not reach the global ones ([Timers](#timers)). `timers.feature(name)` (3.20b): the same, counted as `features[name].timers` |
| `lifecycle.on(phase, fn)` | a boot hook ([Boot](#registration-and-the-boot-phases)); a promise keeps the plugin `booting` until it settles; a throw or rejection fails it; a hook for a phase that already ran is ignored (logged) |
| `lifecycle.onStop(fn)` | runs at shutdown, last registered first; a promise is awaited up to `SHUTDOWN_CAP_MS` |
| `lifecycle.onFlush(fn)` | synchronous: shutdown's first pass and the final flush. A debounced store registers a flushing `onStop` AND an `onFlush` (the root state-file invariant) |
| `isShuttingDown()` | true from the signal (or the host's own stop) on |
| `services.provide(name, value)`, `.get(name)` | a shared registry, seeded with `core.services`; a second provide of a name throws; a failed plugin's services go; core reads one with `pluginHost.service(name)` |
| `platform` | the platform adapter ([platform](platform.md)) |
| `caps` | `{static, tool(name), has(key), summary()}` |

`notifications`, `tasks`, `workspaces`, `terminals`, `agents` and
`reviewOwners` are the [core facades](#core-facades).

## Core facades

`plugin-core.js` (3.5; pure, imports nothing) holds the registries core's
integration knowledge goes through, so a move is a cut and paste. `server.js`
builds it (`createPluginCore({manifests: PLUGINS})`) before the DND config,
`bind()`s the stores and terminal
functions before `registerAll` and passes it as `core.extensions`; each ctx
spreads `forPlugin({id, manifest})`. `markFailed` calls `withdraw(id)`: every
registration goes (connectors via `unregisterConnector`), later calls throw
`plugin-inactive`. Callbacks get frozen copies and per-session handles.

| member | rule |
|---|---|
| `notifications.registerSource({id, dndBell})`, `registerConnector(c)`, `registerTypeRule`, `ingest`, `resolve`, `get(id)` (a frozen card or null), `dndState` | only its manifest's `notifications.sources`: a core id (`agent`, `wake`, `system`, `test`, core's bells), a source with a connector, a `dndBell` unlike the manifest's, a second registration, a type the store holds or a partial `id` outside its source throws |
| `tasks.registerActivitySource(id, {read, extract, isActivityRef, getActivityTs})` | a WAKE cursor ([agents](agents.md#wake-activity-sources)); `agent` and taken ids throw. This, ticket and target ids: its id, `<id>-…` or a manifest source |
| `workspaces.registerTicketProvider({id, lookup})`, `onChange(fn)`, `get(id)`, `list()`, `addFile` | providers: linear's, no core consumer yet; `onChange` gets `{id, removed, workspace}` per delta ([workspaces](workspaces.md)); `addFile`: files only |
| `terminals.registerTargetResolver(type, fn(ws, target))` | synchronous dir or null (a throw, a promise or a dir outside the roots: the base dir); `base`, `home` are core; a type off the id rule needs `terminalTargets`; `/api/config.terminalTargets` lists the types |
| `terminals.get`, `ids`, `read`, `readFrame`, `spawn`, `reserveId`, `close`, `processState`, `liveCwds`, `summary`, `markPurpose`, `hibernate`, `canHibernate`, `restore` | `get`: one stable read-only handle per session (no pty; `HANDLE_FIELDS`, `review`); `ids`: live ids; `read`/`readFrame` (+ `typedSinceRead`) through `mirrorForRead`; `markPurpose`: `"review"` only, saved; `spawn`: cwd, cols, rows, purpose, `initialAgentLaunch` (a `userAction`, or an `id` from `reserveId`); the last three are the Reviews deps' (review terminals only) |
| `terminals.write(id, data, userAction)`, `resumeAgent(id, userAction)` | `user-action-required` without a live token |
| `terminals.summaryFields(fn)`, `onSpawnEnv(fn)`, `onActivity(fn)`, `onClose(fn)` | after core's; the first to set a key keeps it; a plugin sets no `CORE_SUMMARY_KEYS` one ([terminal-backend](terminal-backend.md)); `onActivity`: synchronous, non-review edges, a plugin's throw reported once; `onClose`: a closed terminal's handle (`emitClose`) |
| `agents.registerAccountRouter({configDirForSession, routingStatus, backgroundLease})` | one; without it `undefined`, `null`, `{ok: false, reason: "accounts-disabled"}` |
| `reviewOwners.register(fn(id))`, `onActivity`, `claim` | `isReviewTerminal` = `purpose === "review"` or any owner (a throw is false); [more](pr-reviews.md#the-plugin-315) |

- **`req.userAction`.** `router.postJson` mints it after the 415: a frozen
  token (non-enumerable on `req`), that plugin's only, live 30 s
  (`USER_ACTION_TTL_MS`, on `createPluginCore({now})`'s clock) and until its
  response is sent (a hang-up does not cut a paste off). A timer, stream or
  hook has none, so only a click types. Core's Continue keeps its direct path.
- **The DND list** (`dndSourceIds()`): every manifest's
  `dndBell: true` source, enabled or not, frozen at the first read
  ([notifications](notifications.md)).

## Registration and the boot phases

`pluginHost.registerAll()` runs right after `registerNotificationConnectors()`,
once the stores exist and before the WAKE task adapters and listen. Each boot
phase is an entry in `server.js`'s lifecycle table, at today's slot for it:

| phase | `start` order | slot |
|---|---|---|
| `afterTerminalsRestored` | 5 | first in the listen callback's `lifecycle.startAll()`, right after `restoreTerminalSessions` and its `terminals restored` mark; pr-reviews' migration runs here, before the task store's spool replay (120) |
| `beforeNotificationsStart` | 75 | before `notificationStore.start()` (80): Slack's socket and recovery |
| `afterTasksStart` | 155 | after the task store (120) and agent activity (140): Slack's Wake manager |
| `late` (the default) | 165 | before `capabilities refine` (170, report-only) |

`runBootPhase(name)` runs each phase once, hooks in run order (plugin order,
dependencies first), and returns
the async hooks' promises (never rejecting). A plugin's `status` goes
`inactive` → `booting` (at `registerAll`) → `running` once its `boot` phase ran
and its async hooks settled.

## Shutdown: the stop and flush order

- The lifecycle entry `plugins` (`stop: 200`, `flush: 80`) is the first stop
  `runShutdown` runs, right after it arms the cap timer.
- `stopAll()`, once: every plugin `registerAll` reached, in reverse run order
  (a dependent before what it requires) with each `stopBefore` moved ahead of the plugins it names
  (window-descriptions before cswap-accounts; a cycle keeps the reverse order,
  logged). Per plugin its `ctx.timers` close, then its `onStop`s run last
  first. Each async `onStop` is bounded by `SHUTDOWN_CAP_MS` (an unref'd timer)
  and resolves `{id, status: "fulfilled" | "rejected" | "capped"}`;
  `runShutdown` spreads them into the exit's `Promise.allSettled` beside the
  OS drain. A plugin that failed after `registerAll` reached it still
  runs the stops it registered.
- `flushAll()`: every `onFlush`, in stop order, synchronously; the first pass
  right after `stopAll` (same step), again first in `flushStoresForExit`. A
  throw is logged and counted in `health`; a promise is not waited for.
- `socketServers` gains `pluginHost.socketServers()` (the 1012 sweep and the
  straggler terminate); the SSE end loop ends `pluginHost.sseClients()` with
  `res.end()`, so an EventSource retries into the next boot.

## `plugin-sdk.js`

The one core module a plugin's server imports; it re-exports only what
plugins import from core. A plugin needing another core name adds it
here first (`probe-plugin-layering` fails an import the SDK lacks).

- `atomic-json.js`: `chmodPrivate`, `createDebouncedSaver`,
  `quarantineCorruptFile`, `writeAtomicJson`, `writeAtomicText`;
- `http-resilient.js`: `fetchResilient`, `readResilientJson`;
- `agent-launch.js` (a root entry): `validateAgentLaunchSettings`;
- `agent-resume.js`: `buildAgentResumeLaunch`, `normalizeAgentResume`,
  `trustedAgentTranscriptPath`, `trustedCursorDescribeFiles`;
- `terminal-registry.js`: `cleanAgentInvocationToken`;
- `leak-monitor.js`: `sweepStrayProcesses`; `source-cache.js`:
  `createCachedRead`; `notification-sources.js`: `slackTs`, `healthFromResult`;
  `task-adapters.js`: `{gmail,linear,slack}ActivityTs`; `src/server/core/emoji-names.js`:
  `slackEmojiForName`, `slackUnicodeToEmoji`; `src/server/core/errors.js`:
  `swallow`;
- `codex-runner.js`: `ERRORS`, `MAX_ANSWER_CHARS`, `MAX_PROMPT_BYTES`,
  `createCodexProcesses`, `createCodexStructuredRunner`, `execStructured`,
  `failure`, `nativeCodexPath`;
- `agent-adapters.js`: `ADAPTERS`, `AGENT_KINDS`, `adapterFor`;
  `agent-adapter-codex.js`: `codexDefaultSessionsDir`, `codexHome`;
  `agent-adapter-claude.js`: `claudeConfigDir`;
- `config/child-env.js`: `childEnv(overrides, {purpose})`, the child-process
  env builder. A plugin never imports `config.js` or `config/` itself;
- `state-files.js` (the Slack stores; 3.9, usage): `isPlainObject`,
  `loadStateFile`, `quarantineStateFile`, `stateFileRow`, `toFiniteNumber`;
- `src/server/core/{async,shell}.js` (4.8): `mapLimit`, `shellQuote`;
- `src/server/http/route.js` (4.5b): `HttpError`, `jsonOnly`, `route`, `sendError`.

Several SDK modules import `config.js`, which reads the env files (into its
loader, never `process.env`): a plugin's unit probe importing the SDK loads
`.env.local` like any `config.js` importer. `probe-plugin-layering` reads each
re-exported name in its module (never importing it), so a core rename fails
there, not as a link error in a plugin's load.

## Registry and layering

`probe-plugin-registry` (unit) holds the checkout to: (a) a fresh, ordered
`plugins/index.js`; (b) every manifest valid, its id its dir name,
`defaultEnabled: false`; (c) unique ids, no plugin path covering another's,
no prefix, stream or upgrade path in a core namespace (the `/api/<x>` of a
literal core route, a core mount, `/plugins`, `/vendor`, `/shared`, public/'s
top level), no legacy path matching or covering a core route; (d) every literal
`new URL(…, import.meta.url)` under `plugins/` resolving; (e) a dir without a
manifest only on `TRANSITIONAL_DIRS`; (f) each declared probe a
`plugins/<id>/probes/probe-<name>.mjs`, not shadowed by `scripts/` and in no
other plugin; (g) every enable key, alias, fixture and `unlessEnv` name a
config row (`config/schema.js` or the manifest's own `config` rows): a name no
row claims is never read; (h) `client.entry`, `styles` and `entries` existing;
(i) a `probe.env` that enables its plugin as the server reads the env today
(`config/schema.js` rows only, so not through the manifest's own enable row:
[Open items](#open-items)).

`probe-plugin-layering` (unit, acorn; no plugin code runs) holds: (a) plugin JS
only in `manifest.js`, `server/**`, `client/**`, `probes/**`; (b) a plugin
imports only its own dir, `shared/`, `plugin-sdk.js` (never from `client/**`;
a client: its `client/**` and the `client` row's modules, by absolute URL),
Node built-ins and npm packages in `package.json` `dependencies` (a probe also
`devDependencies`, `scripts/probe-lib.mjs`, `scripts/fixtures/**`, its manifest's `entries`): never
another plugin, `plugins/index.js`, a core module by path, an absolute path or
a URL, and no computed `import()` in `server/**` or `manifest.js`; (c) a
manifest stays light; (d) only names the SDK exports, statically, and every
name the SDK re-exports exported by the module it names; (e) the core
never imports `plugins/**`, except `server.js` (and `plugin-host.js`) importing
`plugins/index.js`, a root file a manifest lists in `entries` importing its own
plugin, a core probe (`scripts/probe-*.mjs`, not the `probe-lib.mjs` harness)
or unit test (`test/unit/**/*.test.mjs`)
importing a plugin's `server/**` (M5's spanning probes; never `plugins/index.js`,
`client/**` or another dir), and `TRANSITIONAL_CORE_IMPORTS`; (f) no write, spawn, listen, timer or
SDK write or sweep helper at the top level of a `server/**` module or a
manifest (the import-check and every tool load them).

`TRANSITIONAL_DIRS` (exported by `probe-plugin-registry`) and
`TRANSITIONAL_CORE_IMPORTS` (in `scripts/plugin-layering-allowlist.mjs` with
`INDEX_IMPORTERS` and the `entries` reader, imported by `probe-plugin-layering`
and by `probe-server-layering`, whose S5 fails a path there that no longer
exists) are empty since 3.20a; from 3.25 their probes fail any entry in this
checkout (a fixture tree passes its own).

## The FE plugin host

Since 3.4: `public/js/core/plugin-host.js` (registries),
`public/js/plugin-loader.js` (loader), `public/js/widgets/chip.js` (chip
factory); module detail in [public/js/CLAUDE.md](../../public/js/CLAUDE.md).

- **Loading.** app.js calls `loadPlugins(config)` at the end of
  `boot()`, not awaited. Each `/api/config.plugins` entry with `state: "on"`,
  in order, one at a time: `styles` becomes a `<link>`, `client` (only a
  `/plugins/<id>/…js` URL) is `import()`ed and `activate(host)` awaited in
  try/catch, both bounded at 5s. A failure (import error, no `activate`, a
  throw, the bound) marks it `failed`, drops its registrations (`dropOwner`:
  every registry, its chips and `<link>`; later ones refused) and toasts
  "Couldn't load the <id> integration"; the others still load. Then
  `markReady()`, `plugins.ready` resolves with `status()` and `plugins:ready`
  fires. An off plugin is never fetched.
- **Markup (4.28b).** `activate` may `renderSlot` `client/markup.js` at
  `index.html`'s `<!-- slot:<id>-<name> -->`, then `import()`
  `client/legacy/**` (it reads the DOM at load).
- **The host** (`activate(host)`; `host.id` tags every registration;
  `host.features`: its row's, 3.21):
  `pages.register` (a rung of keyboard.js's one ladder; `commandKey(key,
  {shiftKey})`, asked first by `search.js`, lends a core letter a verb while
  open), `keys.bind` (first wins; a `CORE_KEYS` key, an uppercase letter or a
  keymap collision is a logged conflict in `status().conflicts`, never fatal),
  `topbar.addChip` (into `#topBarChips` by order), `nav.register`,
  `notifications.subscribe` (only sources the global center in
  `notifications/transport.js` subscribes to) and
  `onOpen` (agent, wake, system stay core), `links.register`,
  `refreshOnReturn(fn, {floorMs})` (3000ms default),
  `workspaceConfig.addField` (and `register`: `{id, order, setup?,
  show, close?}`, run by `workspaceconfig.js`; linear's tickets field;
  `ctx.slot()`: the plugin slot), `settings` (Settings renders `{id, order,
  title, render(el)}`), `terminalHeader` (no consumer yet),
  `services.provide/get`, `events.subscribe` (5.19: its `<id>` topic; false
  without `eventsSocket`), `log`, `api` (`apiFetch`, 4.5a). An opener's `openUrl(url)` opens a
  WAKE task's URL (linear's). A plugin's throwing
  `isOpen`/`handleKey`/`commandKey`/`when`/`match` is reported once (`status().thrown`)
  and declines; a legacy one throws as before.
- **Legacy registrations.** app.js registers what is not a plugin (Settings)
  as owner `"legacy"` (`probe-fe-plugin-host` pins the list) and provides
  `core.wake` (Slack's Messages keys).
- **Deep links.** `#open=<source>:<rest>`: agent and wake are core; any other
  source goes to its opener (`parse` null consumes, `open` false keeps it
  pending). A source with no opener waits for `plugins:ready` (at most 10s
  from first sight), then the hash is cleared and the notification marked
  read (`/api/notifications/ack`).
- **Status for Settings.** `pluginHost.status()` (`window.__plugins.status()`)
  = `{ready, plugins: [{id, state: loading | active | failed, error,
  dropped?}], notices, conflicts, thrown}`. The Settings page (2.10) renders
  it beside `GET /api/plugins` and `/api/settings/status`.
- **Compatibility.** New FE + old server loads nothing (ship a plugin's FE
  and server together); old FE + new server ignores `plugins`.

## Root entries (M8)

Files live shells execute by path never move: `claude-session-runner.js`,
`claude-session-hook.js`, `agent-launch.js`, `ptyhost.js` and `.viewer-bin/*`.
A plugin that owns one lists it in its manifest's `entries`; the file stays at
the repo root and may import its own plugin's dir (layering (e)). An entry runs
from the root checkout in live shells as soon as the merge lands, against the
still-running old server, so it stays protocol-compatible both ways between
the merge and the restart: a new entry treats an old server's answers exactly
as before (a new fallback keys on a NEW answer: 3.18's runner, only on
`plugin_disabled`/`plugin_unavailable`), and the old entry keeps working
against the new server until its shell restarts; so does a path the old
server spawns (3.18's helper links).

## Probes

Where a plugin's probes live and how the runners find them (`probe_path`,
`run-probe.sh`, `plugin-probes.mjs`, `probe-plugins-all.sh`, `plugins-off`):
[process-hygiene](process-hygiene.md#plugin-probes).

## Timers

`eslint.config.js`'s plugin timer block holds every
`plugins/*/server/**` file to `ctx.timers`: it flags global
`setTimeout`/`setInterval` (bare, aliased, `globalThis.`/`global.`, computed
too) and `node:timers` (`/promises` too, static or dynamic import). A module a
move brings in with bare timers keeps its DI seams until Phase 4 in
`PLUGIN_TIMER_EXEMPT` (never a new file). `setImmediate` is not covered (it
outlives no stop). `probe-plugin-layering` lints a sample through the real
config, so the block cannot match nothing. `ctx.timers` is all
`probe-plugin-host` tracks; its `every(name, ms, fn)`, a singleton interval on
core's `lifecycle.every`, is named `<id>.<name>` in `/api/diagnostics`; a
per-connection one stays on `setInterval` (names are unique).

## The dry run

M1, before a merge that adds a plugin or changes how a manifest enables or
guards it: the state each plugin in this checkout would come up in on the
owner's primary instance. It must predict the
[owner enable map](#the-owner-enable-map); a difference stops the merge.

```sh
node scripts/plugin-state-dryrun.mjs --plist "$PLIST" --env-file .env.local \
  --settings-url http://127.0.0.1:<port>/api/settings -H @"$STATE_DIR/api-token.header"
```

- Inputs: the plist's `EnvironmentVariables` (PlistBuddy, keeping only
  `REPORT_VIEWER_*`, `SCRIPTORIUM_*` and `REPORTS_DIR`) as the process layer;
  each `--env-file` as the file layer (an earlier file wins a key; Node itself
  checks the file exists, exit 9); settings.json from a loopback
  `--settings-url` (each row's `stored`) or `--settings-file`. No plist is read
  unless named. `--root <dir>` reads another checkout's `plugins/`.
- It runs `resolvePluginStates` over the manifests (`loadPlugins`: no server
  module) with mode `primary` and this machine's `caps.static`, and prints
  `[{id, state, reason, features: {name: {state, reason}}}]` (`[]` with no
  plugin). It never prints a value: a path- or token-like value in a reason
  becomes `<value>`, and secret rows never reach a guard. Read-only; exit 1
  when it cannot run, 2 on usage.
- `npm run doctor` shows the same rows in its Plugins section (on ok; off and
  unavailable notes; failed a warning, never a FAIL) for the instance this
  shell would start: its own env, env files and mode, settings.json as it is.
  It never calls `register()` or `/api/plugins`.

## Writing a plugin

`npm run plugin:new -- <id> [--title …]` (`scripts/plugin-new.mjs`; a taken,
clashing or bad id is refused, nothing written) writes `plugins/<id>/`: `manifest.js`
(`defaultEnabled: false`, its own enable row `integrations.<camelId>.enabled`
/ `SCRIPTORIUM_PLUGIN_<ID>`, an `/api/<id>` prefix, `client`, `styles`,
`probes.unit`), `server/index.js` (`register(ctx)`, one route),
`client/index.js` (a chip through `host.topbar.addChip`), `styles.css` and
`probes/probe-<id>-plugin.mjs`, then adds it to `plugins/index.js`. Nothing else
changes (`plugin-scaffold` holds that, then validates the plugin and its
layering). Then:

- fill in the [manifest](#the-manifest): paths, `stateFiles`, `requires`,
  and for live data a `guard` or `liveData`, so an isolated boot never reads it;
- reach core only through `ctx`, its [facades](#core-facades) and
  `plugin-sdk.js`: timers through `ctx.timers`, a side-effect POST through
  `router.postJson`; the client through `host`;
- turning it on takes a `config/schema.js` row for its key ([Open items](#open-items));
- credentials, connectors, Disconnect: [integrations](integrations.md#adding-an-integration);
- add its row to the [owner enable map](#the-owner-enable-map) (`off`) and
  run [the dry run](#the-dry-run) before the merge; gates: the `plugins/**` row.

`plugins/whatsapp/` is the full reference: `liveData.fixtureEnv`, an
`enableAliases` flag, an `optional` app, `probe.env`, `postJson` routes, a
connector, `client/chip.js`, unit and browser probes.

## Open items

- **A manifest's `config` rows are not merged into the resolver**: the
  config adapter, the dry run, doctor and Settings (`setting-unknown`) read
  `config/schema.js` only, so a new plugin turns on only once its enable row
  is a `config/schema.js` row too (a core edit; then `npm run
  config:gen`), as usage's and requests' are. To merge: `config.js`
  exports a resolver over extra rows on its boot layers (credentials out) for
  the adapter and settings; then drop `probe-plugin-registry` rule (i) and
  flip the dry-run check that pins today.

## Rollback

Revert and restart. The host keeps no state of its own; a plugin's state lives
where its manifest's `stateFiles` and `statePath` put it.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. This table is the authoritative gate list for these files; the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `plugin-host.js` | `npm run lint:server` + `probe-plugin-host` (unit, pure, fake manifests: the resolver truth table (provenance, guards, requirements, features), `resolvePluginStates`, `validateManifest`, a refine-only tool, `pending`, the stubs (JSON 503, SSE 204/destroy, upgrade 503, a mid-upgrade reset), the 415, failure isolation, `ctx.timers`, `router.feature`/`timers.feature` (3.20b), `ctx.events` (5.19), boot-phase order, `requires.plugins` (run order, cascade), stop order and the cap, upgrades, body-error mappers, `publicList`, `statePath`) + `probe-plugin-registry` (the dry run shares the resolver) + `scripts/probe-plugins-all.sh plugins-off` | ~4s + ~1s + ~3s + ~1s |
| the plugin host's slots in `server.js` (each commented "plugin host": the construction and its config adapter, `SHUTDOWN_CAP_MS`, the dispatcher, the error handler's first line, `registerAll()`, the boot-phase and `plugins` lifecycle entries, `capabilities refine`, the upgrade router, `socketServers`, the SSE end loop, `/api/config.plugins`, `GET /api/plugins`, the `[plugins]` line) | `npm run lint:server` + `scripts/probe-plugins-all.sh plugins-off` + `probe-restart-preflight` + `scripts/probe-all.sh shutdown-fast` + the `/api/config` fields row in [foundation.md](foundation.md#verification-gates) | ~4s + ~1s + ~11s + ~22s + ~30s |
| `plugin-core.js` (the facades), `server.js`'s `bind()` | `npm run lint:server` + `probe-plugin-host` (registry scoping and withdrawal, the DND list, targets, the spawn-env hook equal to today's, summary fields, the activity fan-out, review owners, the account router, `userAction` from a handler, a timer, a 30 s clock, forged and kept tokens) + `scripts/probe-notif-all.sh dnd dnd-config` + `scripts/probe-workspaces-all.sh` + `scripts/probe-all.sh terminal-env shutdown-fast` + `npm run probe:pr-reviews` + `probe-restart-preflight` | ~4s + ~5s + ~8s + ~40s + ~2 min + ~11s |
| `plugin-sdk.js` | `npm run lint:server` + `probe-plugin-layering` (rule (d): a plugin imports only names it exports, and each name it re-exports is in the module it names) + `probe-restart-preflight` (its import graph) | ~4s + ~2s + ~11s |
| `plugins/**` (a plugin: `manifest.js`, `server/**`, `client/**`, `styles.css`, `probes/**`) | `npm run plugins:index` (commit the index) + `npm run lint:server` + `npm test` (`probe-plugin-registry`, `probe-plugin-layering` and its `probes.unit`) + `probe-restart-preflight` + `scripts/probe-plugins-all.sh <id> plugins-off --only <id>` + `probe-config-env` + `probe-agent-docs` + its area doc's rows (M9) | minutes |
| ↳ `client/**`, `styles.css` | + `npm run gate:fe` (deexport keeps every export of a manifest's `client.entry`) + `probe-fe-layering` (rule (j)) + `probe-fe-plugin-host` | ~25s + <1s |
| ↳ a notification connector | + the full `scripts/probe-notif-all.sh` | ~2.5 min |
| ↳ a boot hook or stop | + `scripts/probe-all.sh shutdown-fast` | ~22s |
| the `/plugins` mount (`plugin-host.js` `assetRouter`, its `server.js` line) | `npm run lint:server` + `probe-plugin-host` (an on plugin's client and styles served no-store; off, failed, unknown ids, `plugins/index.js`, a manifest, `server/**`, dotfiles, `..` and another `.css` 404) + `scripts/probe-plugins-all.sh plugins-off` (the real server: every manifest's assets 404 all-off, served on its on-leg) + `node scripts/probe-restart-reload.mjs` (the fingerprint over `plugins/*/client`, `styles.css`, `manifest.js`) | ~1s + ~3s + <1s |
| `plugins/index.js`, `scripts/plugins-index.mjs` | `node scripts/plugins-index.mjs --check` + `probe-plugin-registry` (rule (a) on fixtures: imports, order, the empty list) + `probe-restart-preflight` (a tree with `plugins/` passes `--import-check`; once the checkout indexes a plugin, a missing export in a fixture plugin fails it) | <1s + ~3s + ~11s |
| `scripts/plugin-probes.mjs` | `probe-plugin-registry` (rule (f)) | ~3s |
| `scripts/plugin-{new,paths}.mjs`, `scripts/probe-plugin-scaffold.mjs`, `package.json`'s `plugin:new` | `npm run lint:server` + `scripts/probe-plugins-all.sh plugin-scaffold` (an `rv-` temp copy: only `plugins/<id>/` and its index lines change; the plugin valid and layered, its own probe green; a bad, taken or clashing id refused) + `probe-plugin-registry` | ~4s + ~20s + ~5s |
| `scripts/probe-release-tree.mjs`, `.gitattributes` | `scripts/probe-plugins-all.sh release-tree` (no cswap-accounts: import check, preflight, unit tier) | ~6 min |
| `scripts/plugin-state-dryrun.mjs` | `probe-plugin-registry` (the plist reader and filter, the env-file layer, precedence, `shellOnly` from the file layer, settings rows, a missing tool, redaction; the CLI over a PlistBuddy fixture plist and a 127.0.0.1 settings URL with `-H @file`, no value printed) + `probe-doctor` (the shared rows) | ~3s + ~7s |
| `scripts/probe-path.sh`, `scripts/run-probe.sh`, a `probe:*` script in `package.json` | `probe-runner` (`probe_path`: core first, the one plugin hit, ambiguous, none, a directory, `.py`, bad names, relative vs absolute, never `node ""`; `run-probe.sh`'s args, status and exit 2) + `probe-manifest` (every probe a `package.json` script names resolves) + `bash -n` on the touched script + the touched `npm run probe:x` | ~40s |
| `scripts/probe-plugins-all.sh`, `scripts/probe-plugins-off.mjs` | `probe-runner` (a fixture plugin: its probes by id and name, `plugins-off --only <id>`, the `--only` errors, a bad manifest's exit 2) + `scripts/probe-plugins-all.sh plugins-off` | ~40s, plus a boot per on-leg |
| the plugin timer block in `eslint.config.js` (`PLUGIN_TIMER_EXEMPT` included) | the `eslint.config.js` row in [foundation.md](foundation.md#verification-gates) + `probe-plugin-layering` (lints a sample `plugins/<id>/server/` file through the config) | ~5s + ~2s |
| `scripts/probe-plugin-host.mjs`, `scripts/probe-plugin-registry.mjs`, `scripts/probe-plugin-layering.mjs` | that probe (unit tier) | ~1–3s |
| `scripts/plugin-layering-allowlist.mjs` (`INDEX_IMPORTERS`, `TRANSITIONAL_CORE_IMPORTS`, the `entries` reader) | `probe-plugin-layering` + `probe-server-layering` (S4, S5) | ~2s + <1s |
| this doc's owner enable map | the dry run above (M1) against the owner's plist, env file and settings | ~2s |
