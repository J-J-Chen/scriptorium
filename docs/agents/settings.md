# Settings — `config/settings.js`, `settings.json`, `/api/settings` — agent guide

This doc covers the settings store (phase 2 increment 2.9a) and what reads it
for behaviour (2.9b): `config/settings.js`,
`STATE_DIR/settings.json`, its creation (adopt-current or first-run), `config.js`'s
`SETTINGS`, `live()` and `integrationConfigured()`, the write lock shared with
the SecretStore (`config/file-lock.js`), the `/api/settings` routes and
`/api/config`'s `integrations` and `firstRun`, `scripts/settings.mjs`, and the
probes and probe-lib seed behind them. Loads, backups and restores of the file:
[state-files](state-files.md); the schema and the env layers:
[foundation](foundation.md#configjs); credentials: [secrets](secrets.md); the
probe-lib seed's wall: [process-hygiene](process-hygiene.md). Hard rules, the
worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## What reads a setting (2.9b)

Two readers, split by `restartRequired`:

- **The credential-backed four** (`integrations.{slack,linear,gmail,gcal}.enabled`,
  `restartRequired: false`) are read at call time through `server.js`'s
  `integrationEnabled(id)` (`SETTINGS.live`), so a PATCH applies at once. Off:
  the credential accessors answer none (`slackUserToken`,
  `slackRealtimeCredential`, `linearToken`; `getGmailAccessToken`, the google
  plugin's since 3.10, throws when Gmail and Calendar are both off), so no poller, socket or reader reaches
  upstream; the boot starters (`slack socket`, `slack reader`, `slack wake`)
  skip; the notification connectors and the WAKE adapters read nothing
  (`{configured: false, disabled: true}`: health `not configured`, no degraded or
  health card; the cards already in the store stay, only Disconnect purges);
  the status and list routes answer 200 `{configured: false, disabled: true}`
  with their usual fields (Gmail and Calendar keep `setup`, which the widgets
  branch on; a Slack Messages route that needs the token keeps its 401
  `not_configured`, marked `disabled: true`); routes that write upstream (Linear
  mark-read, comment, reaction; Gmail read/trash) answer 409
  `integration-disabled`. An old FE reads all of that as "not configured"; a
  2.9c FE never asks: it reads `/api/config` `integrations` and shows no chip,
  starts no poller and toasts on the bare key for an off one
  ([integrations](integrations.md), `public/js/core/integrations.js`).
  The PATCH route's `applyIntegrationToggles` then starts (on and configured)
  or stops (off) each changed one (`INTEGRATION_RUNTIME`): Slack's socket,
  recovery loop and Wake manager (`startSlackWorkers`/`stopSlackWorkers`, the
  latter Disconnect's step 3 without the purge); Linear, Gmail and Calendar
  only drop their warm caches and re-run the connector (on: backlog floor at
  now, as after a Connect). A `[integrations] <id> on|off (settings)` line logs it.
- **Every other settings row** is restart-required: `config.js` builds `SETTINGS`
  before `RESOLVED` and passes `SETTINGS.bootLayer()` (the file as it loads,
  read-only, less the four; `{}` for a missing or corrupt file, whose creation
  resolves every other row as the env alone does) as the loader's settings
  layer. So `ENV`, every `*_ENABLED` constant, `readRow`/`readRowText` (tasks,
  webgl, fork) and `/api/config.features` follow a setting no env line
  overrides, from the next boot, with every wall kept (live-instance-only,
  fixtures, platform). `readRowSource(key)` (`config/env.js`) says which layer
  decided a row; `featureReport` reads `settings` for such a value (every env
  reason unchanged; the creating boot reads `default`, the next `settings`).
  `host.cursorHooks` reaches `cursor-hooks.js` through `server.js`'s
  `CURSOR_HOOKS_ENV` (`cursorHooksEnv()`: its rows as `config.js` resolved
  them; `CURSOR_HOOKS` is the setting as `"1"`/`"0"` when settings.json decides
  it, else the raw text `readRawFlag` holds), passed to
  `ensureViewerTerminalFiles`. A stored
  value the type refuses adds a `[config] warn invalid <key> source=settings`
  line (no card). A per-state-dir file can now turn on the shell-env-only rows
  (`reviewsCodexBypass`, `resumeAssumeYolo`) and `requests`; probe-lib blanks
  them in the process env, which wins. A `paths.workspacesDir` setting also moves
  `FILE_ROOTS` after a restart.

`config.js` reads the default state dir's settings.json at load: a script that
imports it without pinning a state dir (`doctor.mjs`, probe children) reads that
file, read-only. So a probe child that compares constants pins a state dir
(`probe-config-schema`'s (k), (l) and (o) children), or, to keep a default-dir
boot, imports a copied checkout whose `.logs` is a fixture
(`probe-config-env`'s live arms); else it goes red where the default dir holds a
non-default setting (the root checkout, a fresh clone after its first run).

`agents.stateMode` (phase 4 increment 4.26) is one of those rows: `server.js`
reads it once at boot (`SETTINGS.live`, after `commitBoot`), so a change takes a restart
([agent-adapters](agent-adapters.md#hooks-first-state-426)).

## The settings rows

A settings row is a schema row (`config/schema.js`) whose `sources` lists
`"settings"`, never a credential, wire or removed row (`settingsRows(schema)`); its
dotted key is its path in `settings.json`. There are 36: every Phase 0 FEATURES key
but the shell-only `leakSweep` (`agentFork` is `agents.fork.enabled`,
`workspacesRoot`/`reportsRoot` are `paths.workspacesDir`/`paths.reportsDir`), the
credential-backed four `integrations.{slack,linear,gmail,gcal}.enabled`
(`SCRIPTORIUM_SLACK|LINEAR|GMAIL|GCAL`, `REPORT_VIEWER_` aliases, bool, default
off; new in 2.9a), `terminal.webgl`, `terminal.passEnv` (2.4a), `logging.level`
(4.9), `logging.maxBytes` (4.11, not written at creation), `agents.stateMode`
(4.26; the enum `legacy|shadow|hooks`, default `shadow`, no FEATURES key, and
not written at creation: below) and
`integrations.usage.enabled` (3.9, the usage plugin's own row: no FEATURES
key, not written at creation). The google plugin's own row
`integrations.google.enabled` (3.10, `SCRIPTORIUM_PLUGIN_GOOGLE`) is not among
them: env or `.env.local` only (`ENV_OR_FILE`), and only its `=0` turns the
plugin off. `probe-settings-store` maps each FEATURES
key (read from `server.js`'s `featureReport`) to its row with an explicit table,
so a new flag fails it until mapped. `host.sleepInhibitor` is the enum
`off|ac|display` (`1` reads `ac`, `0` `off`).

Precedence is the loader's: process > file > settings > default. A row without
`file` in its sources (`reviewsCodexBypass`, `resumeAssumeYolo`,
`logging.level`, `logging.maxBytes`, `agents.stateMode`) stays shell-env-only;
a settings value still applies to it. `requests` and `whatsapp` take a file
line on the primary only (`fileModes`, 2.11).
The file also holds `version` (1), `onboarding.completedAt` (an ISO time or null)
and `migratedFrom` (`adopt-current`, `first-run`; probe-lib's seed writes
`probe-lib`).

**Deviations from the plan's JSON** (each noted in the commit):
- `terminal.passEnv` came with 2.4a (settings-only; `compare` reads it n/a: the
  server reports no effective value, `childEnv` applies it per spawn);
- `agents.fork.enabled` gained the settings source (`ENV_OR_FILE` ->
  `ENV_FILE_OR_SETTINGS`): `agentFork` is a FEATURES key, newer than the plan's
  JSON;
- `integrations.reportWatch.enabled` keeps its schema default `true` (the JSON
  shows false): first-run writes it, and it is inert without `REPORTS_DIR`.

## The store (`config/settings.js`)

`config.js` exports `SETTINGS = createSettingsStore({...})`, built at load from a
`resolveWith(settings)` closure over its private layers and mode; building it reads
and writes nothing. `settings.json` loads lazily and read-only (the `settings`
STATE_FILES row: v1, `minVersion` 1, newer `readOnly`, one backup), through
`settingsFileValidator(schema)` (an object, a numeric `version`, each section an
object, `migratedFrom` a string or null; a value's own validity is the loader's).

- `live(key)` (`config.js` re-exports it as `live`, the plan's `config.live`): any
  non-secret input row, resolved at call time over the store's current document,
  memoized per revision. An unknown key or a credential throws.
- `rows()`: per settings row `{key, env, value, stored, source, overriddenBy, type,
  values, default, restartRequired, invalid, doc}` (`doc`: the schema's one-line
  description, the Settings page's hint); `source` is `process`, `file`,
  `settings` or `default`, `overriddenBy` the spelling actually set when an env
  line decides it; `invalid` marks a stored value the row's type refuses (it
  resolves to the default, source `settings`, a `warn invalid` diagnostic).
- `patch({key: value})`: all or nothing, checked in this order: 409
  `settings-newer`, 400 `setting-unknown`, 400 `setting-invalid` (`null` or a
  blank string unsets; a `path` row's leading `~` or `~/` is `os.homedir()`, and a
  path still not absolute is refused naming the row; a number outside the
  row's `min..max` is refused naming the range and 0's meaning, never stored
  clamped, and a 0 under `zeroMeans` is stored as 0, never as the default's
  number: `load.js` `settingInput`, which `set` shares), 409 `setting-overridden` (an env line decides the key: the
  error names the spelling and the env file, and carries `keys`, `source`, `name`),
  503 `settings-not-ready` (a missing or corrupt file before `commitBoot`). It
  applies the coerced values to a copy, returns `{changed, restartRequired,
  values}` (every changed key but the credential-backed four's; each changed
  key's live value) and arms the debounced saver (250 ms). Beside the rows it
  takes `ONBOARDING_KEY` (`"onboarding.completedAt"`, 2.10's checklist): `true`
  stamps `now()` once (a later `true` changes nothing), anything else is
  `setting-invalid`; never overridden, never `restartRequired`.
- `save()` is synchronous, never throws and answers `true`/`false`: nothing dirty or
  a newer file (also one found under the lock) is `true` unwritten; a held lock
  (503 `settings-locked` inside) or a failed write logs `[settings] save failed:
  <code>` and is `false` (re-armed). That line is rate-limited: the first failure,
  then at most once a minute with `(<n> failures so far)`, until a write succeeds
  (`[settings] settings.json written after <n> failed saves`). `flush()` saves now;
  `server.js`'s lifecycle entry `settings` runs it at `{stop: 45, flush: 45}`.
- **Another writer's change is merged, not reverted.** The store records the
  file's identity (`ino:mtimeMs:size`) when it loads it (taken before the read)
  and after each write, and keeps the keys `patch` changed since. Under the lock,
  `save()` compares: a file that changed on disk (an offline `settings.mjs set`
  during a restart gap) and still reads `ok` is re-read, only those patched keys
  are re-applied over it (an unset deletes), and it logs `[settings]
  settings.json changed on disk; merged` before writing. A changed file that
  reads missing or corrupt is overwritten with the store's document.
- `firstRun()` (`onboarding.completedAt` is null), `meta()` (`{migratedFrom,
  completedAt, status, newer}`), `fileStatus()`, `current()`, `keys`.

`config.js` also exports `integrationConfigured(id)` (the credential resolves:
SecretStore source not `none`/`suppressed`), `INTEGRATION_CREDENTIAL_KEYS`
(`slack.userToken`, `linear.apiKey`, `google.refreshToken` twice) and
`GMAIL_SCOPE`/`GCAL_SCOPE`, moved from `server.js`.

## Creation: `commitBoot()`

`SETTINGS.commitBoot({reporter, log})` runs once, right after `server.js`'s
upstream guard (`suppressRefusedUpstreams()`: a refused token reads
unconfigured; `probe-notif-settings` seeds a Slack token to prove the order) and so after
`config.js`'s `commitBoot` (the secrets import ran). It replays the read-only
load's log and problems, moves a corrupt or version-less file aside (the corrupt
card), and creates a missing one (`computeCreation`, pure):

- **adopt-current** (`workspaces.json` existed when `createSettingsStore` was
  built at `config.js` load: a stat, before the workspace store's `restore()` can
  move a corrupt one aside, or a fresh install's write one): each row's env-only
  resolution (process > file > default; unset string/path rows `null`),
  `onboarding.completedAt` now, so `firstRun` is false on that same boot. The
  `RAW_RULE_ROWS` row read from the raw string takes today's raw rule instead
  of the bool grammar, so adopting keeps what it does: `host.cursorHooks`
  (`cursorUserHooksEnabled`) is true only for exactly `1` (`true`/`on`/`yes`
  store false). `features.tasks`, `terminal.webgl` and `agents.fork.enabled`
  left the table in 2.9b: `server.js` reads them through `readRow` (the bool
  grammar, since 2.5a), so their resolved value is stored. `config.js` passes
  `rawEnv(name)`: `RAW_FLAG_ENV`, the shell's text (either spelling), else an
  env file's (a row open to files in this mode, not invalid), captured at load
  (`cursor-hooks.js` reads the same text, `readRawFlag`); `computeCreation`
  without `rawEnv` (a caller that has no process env) uses the resolved values.
- **first-run**: each row's default, `onboarding.completedAt` null (`firstRun()`
  true until the Settings page's checklist, 2.10, PATCHes it: Done or a
  dismissal).
- Either way the credential-backed four are `integrationConfigured(id)`: Slack
  `slack.userToken`, Linear `linear.apiKey`, Gmail the Google client pair and
  refresh token, Calendar also the token's `GCAL_SCOPE`.
- Either way a row whose schema sets `settingsCreate: false` is left out:
  `logging.maxBytes` (4.11: unset, it follows the default), `agents.stateMode`
  (unset, it follows the row's default, including a later version's new
  default: 4.27's flip) and `integrations.usage.enabled` (a stored false would
  outrank the provider rows that turn the plugin on). So a created file holds
  33 of the 36 rows, and `preview` labels each of those three `not created
  (unset: the default)`.

It writes under `settings.json.lock` only while the file is still missing (one that
appeared is loaded instead) and logs `[settings] created settings.json
(<migratedFrom>)`; a failed write keeps the creation in memory, raises
`state-file:settings:write-failed` and retries through the saver on its own (no
`flush()` needed); the write that succeeds clears that card (the reporter's
`clear(cardKey)`: dropped if still queued, else the notification store's
`clearSystem`). Every boot logs
`[settings] <migratedFrom> firstRun=<bool> overridden=<n>` (no values). Before
`commitBoot` a missing file reads as a provisional creation, never written.

## The budget preset (5.13)

Decision D16: a new install gets smaller budgets, and every older install
keeps its own, with no `.env.local` line and never shrunk, not even for one
boot. A schema row may set `legacyDefault` (not on a wire, secret or removed
row; checked as `default` is): under the `legacy` preset (`BUDGET_PRESETS`:
`default`, `legacy`) `resolveConfig({preset})` takes it as the row's default
(`config/load.js` `presetRow`). Precedence is unchanged: process, env file,
`settings.json`, then that default. Eleven rows have it today, all env-or-file:
`terminal.transcriptTailBytes` (10 MiB, legacy 30 MiB), 5.14's
`retention.mode` (`enforce`, legacy `report`), `terminal.transcriptIdleDays`
(14, legacy 0) and `terminal.transcriptBudgetBytes` (2 GiB, legacy 0),
5.15's `requests.runLogMaxBytes` (8 MiB, legacy 0) and `requests.runLogDays`
(30, legacy 0), 5.22's `terminal.softCap` (20, legacy 0), and 5.20's
`terminal.browserScrollback` (`/api/config` `terminalScrollback`: 20000,
legacy 50000), `mirror.idleEvictMin` (30, legacy 0) and `mirror.budgetMb`
(512, legacy 0: mirror eviction,
[terminal-backend](terminal-backend.md#mirror-eviction-520)). Each of those ten is in
`server.js`'s `BUDGET_KEYS` (`/api/diagnostics`). The eleventh, 5.9's
`fe.autoReload` (`SCRIPTORIUM_FE_AUTO_RELOAD`, `/api/config` `autoReload`:
true, legacy false: whether a hidden tab reloads itself after a restart,
[public/js/CLAUDE.md](../../public/js/CLAUDE.md)), is a behavior, not a
budget, so it is not.

`config.js` resolves `BUDGETS = {preset, rule}` once at load, read-only:
`config/budgets.js` `resolveBudgetPreset` (pure) over the settings boot layer,
whether its load found a file (`fileStatus()` not `missing`) and
`stateDirListing(STATE_DIR)`, taken before this boot writes anything. The
first rule that applies decides:

1. `stored`: `budgets.preset` is `default` or `legacy`: that one;
2. `settings`: `settings.json` exists (any `migratedFrom`, a corrupt one too):
   legacy, so every install from Phases 2-4 keeps its budgets;
3. `state`: `workspaces.json`, `terminals.json`, a non-empty `transcripts/`
   or `ptyhost/`, or a dir that exists but cannot be listed (a readdir error
   other than ENOENT; on `transcripts/` or `ptyhost/` it counts as non-empty):
   legacy, so an install never reads as new;
4. `legacy-dir`: the state dir is the checkout's own `.logs`: legacy;
5. `empty`: a missing or empty dir: default.

Persisting runs after `IMPORT_CHECK_EXIT`, so `--import-check` writes nothing
(`probe-budget-legacy-boot`). A creation writes `budgets: {preset, rule, at}`
in its own write and leaves out every `legacyDefault` row (a stored value would
pin it past a later preset change); on an existing file `commitBoot` records it
when `budgets.preset` is missing or invalid (`recordBudgets`: other `budgets`
fields and unknown keys kept, never over a newer file), logging `[settings]
recorded budgets preset=<p> rule=<r>`. A writer that stored a valid preset after
the load (`settings.mjs set` while `server.js` imports) keeps it: `save()`'s
merge drops the `budgets` patch, logging `[settings] budgets preset=<p> was
stored meanwhile; kept`. `rows()` shows a `legacyDefault` row's default under
the boot's preset. Boot logs the `budgets` mark, `[boot] budgets t+<n>ms
wall=<ms> preset=<p> rule=<r> transcriptTailBytes=<n>`, and `/api/diagnostics`
`budgets` carries `preset` and `rule` ([operations](../operations.md)); no
`/api/config` field serves it. Changing it: `scripts/settings.mjs set
budgets.preset default` with the server stopped (below), applied at the next
boot; Settings › Resources' "Use new defaults" (5.17) replaces that.
`armBudgetEnforce(at)` (5.14, retention's Apply now) adds
`budgets.enforceArmedAt` through the patched-keys path (other fields kept;
false on a newer file): an install switched to `default` stays in report
until then ([operations](../operations.md#storage-and-retention)).

## The lock (`config/file-lock.js`)

`createFileLock({busyError, tag})` is the SecretStore's lock moved verbatim: an
O_EXCL `<file>.lock` holding `{pid, at}`, a 10 s stale rule (dead, unparseable, this
process's or a recycled pid) broken under the O_EXCL `<lock>.break` guard, then the
store's 503 (`secrets-locked`, `settings-locked`). `tag` prefixes its log lines.
Details: [secrets](secrets.md).

## The routes (`server.js`)

All three sit after `/api/config`, answer `Cache-Control: no-store` and never carry
a credential value. A malformed or oversized JSON body answers JSON 400
`invalid-request` (an `/api/settings` error handler), not Express's HTML page.

- **`GET /api/settings`** -> `{version, migratedFrom, onboarding: {completedAt},
  firstRun, newer, rows}`: `version` is the STATE_FILES row's (1, even when a newer
  file is served), `rows` is `rows()`.
- **`PATCH /api/settings`** takes `{key: value, ...}`:

  | status | `code` | when |
  |---|---|---|
  | 403 | (the trust wall) | a foreign `Origin` ([api-auth](api-auth.md)) |
  | 415 | `json-required` | not `application/json` (the HTTP kit's `jsonOnly()`, before the handler) |
  | 400 | `invalid-request` | malformed or too large, or not a plain object of 1 to 64 keys |
  | 400 | `setting-unknown`, `setting-invalid` | the store's, with `keys` |
  | 409 | `settings-newer` | a newer `settings.json`: nothing is saved this session |
  | 409 | `setting-overridden` | an env line decides a key: `keys`, `source`, `name`; the sentence names the env file |
  | 503 | `settings-locked` | the write lock is held |
  | 503 | `settings-not-ready` | before `commitBoot` (not reachable once listening) |
  | 500 | `settings-error` | an unexpected throw (generic sentence; the log has it) |
  | 200 | | `{ok: true, changed, restartRequired, values}`: `values` the live value of each changed key (the stamp for `onboarding.completedAt`) |

  Every error body is the HTTP kit's envelope `{ok: false, error (a sentence),
  code}` plus those fields (the body-error handler's 400 too); no refusal
  writes `settings.json`. A 200 logs `[settings] patched <keys>` (or `(no
  change)`), changes `live()` and `/api/config.integrations` at once, starts or
  stops a credential-backed integration whose key changed (above), and the
  file follows 250 ms later; `features` changes only after a restart.
- **`GET /api/settings/status`** -> `{integrations, agents, paths, instance,
  settings, diagnostics, stateFiles}`:
  - `integrations`: one row per `integrations.<id>.enabled` key in schema order
    (18), `{id, enabled, configured, credentialSource, health}`; the
    credential-backed four carry `integrationConfigured(id)`, the
    `INTEGRATION_CREDENTIAL_KEYS` source and the notification connector's
    `connectorHealth(id)` (its latched `health()`, a pure read; null with
    notifications off; its own text, so Linear's may say `not configured` for a
    store credential); every other row null there;
  - `agents: {claude, codex, cursor}` (the `REAL_*` paths); `paths: {root,
    stateDir, workspacesDir, backupsDir, reportsDir}`; `instance: {mode, source,
    reason, port}`; `settings: {migratedFrom, firstRun, newer, status}`;
  - `diagnostics`: `CONFIG_DIAGNOSTICS` as is (level, code, key, env, source,
    reason); `stateFiles`: the state-problem reporter's `problems()` (last 50,
    `{at, name, code, file, quarantinedTo, cardKey}`, base names).
- **`/api/config`** gains `integrations: {<id>: {enabled}}` (the same 18, live) and
  `firstRun` (a boolean, never the timestamp). Both are stable across boots of
  one `settings.json`, so NOT per-boot: `PER_BOOT_CONFIG_FIELDS` is unchanged. A
  PATCH that flips one makes the Restart-clicking page reload after its restart,
  as `restartRequired` says; other tabs reconnect without reloading. The FE
  (2.9c) gates on it through `integrationEnabled(id)` (only an explicit
  `enabled: false` is off; no field, an old server: on) and re-reads it after
  a successful Connect (`refreshIntegrations`, firing `integrations:changed`),
  so that tab follows without a reload; a Disconnect's `settings.disabled` is
  adopted by its tab at once (its chip hides: [integrations](integrations.md));
  the Settings page (2.10) re-reads it
  after each PATCH; any other tab, and a `settings.mjs set`, is seen at the next
  reload. The page's Restart-reload pin keeps its load-time copy.

## The Settings page (2.10)

`public/js/settings-page.js`, opened from the top bar's gear (hidden while GET
`/api/settings` answers 404: an older server): Integrations (a toggle per
`integrations.<id>.enabled` row, disabled with "set by env" when `overriddenBy`,
tagged "on through its features" when its plugin is on with the row off (the
usage bar, 3.9), the report watcher's "on through REPORTS_DIR" when that env
alias beats a stored off (3.13); configured state and credential source; Connect for Slack, Linear and Google's
OAuth client, Disconnect through `widgets/frame.js`), Display (4.36, this
browser's alone: the theme, Dark by default, Light or Match the system, applied
at once by `core/theme.js`; desktop notifications, the browser's permission,
asked only by its "Enable desktop notifications" button while the browser has
no decision, a granted or blocked one only shown; smoke G13), Agents (the `REAL_*` paths,
`/api/agents/support` versions, the `agents.*` rows labelled), About (5.8:
`v<version>`, the commit with "(dirty)" from `/api/config` `build`, the mode
and the state dir from `/api/settings/status`; a server without `build`:
"unknown version", no commit), Paths, Instance,
Resources (5.17: `GET /api/diagnostics`, read with the others but never a
load error; totals, the budgets and their sources, and a per-terminal table
sorted by RSS, descendants, transcript or mirror, with Jump (`visitAgentTerminal`),
a Close that asks in its row first, and (5.22) a Hibernate on a live ptyhost
row that is not a review or read-only, which asks in its row the same way and
then POSTs `{}` as JSON to `/api/terminals/:id/hibernate` once, works with idle
hibernation off and shows a 409's sentence (a job, a busy agent) in the row; a
hibernated row is tagged, and only its window's Restore or Enter wakes it
([terminal-backend.md](terminal-backend.md); gate: `probe-hibernate-browser`);
a 404 says "Not supported by this server"), Storage (5.14: `GET /api/storage` the same way; bytes per category,
the retention mode, the candidates' count and bytes, what was kept and why, the
last pass, and Apply now: its confirm lists the candidates it snapshotted, with
Cancel focused, and only its confirm POSTs `{scanId}` as JSON; a 409
`scan-changed` replaces the list with the answer's; after an apply Storage is
re-read on a backoff (1.5, 3, 6, 12 s) until its `categoriesAt` is newer than
the apply (the server recounts in the background); 5.15: each candidate's
kind (`STORAGE_PROVIDERS`, the server's provider labels mirrored: an unknown
id shows as itself) and reason in words, phrases for the new providers'
skips and for why an apply left a file, and the WAKE task history row tagged
"kept for good" (absent from a 5.14 answer);
[operations](../operations.md#storage-and-retention)), Problems (diagnostics and `stateFiles`, with the `state.mjs restore <name>`
line), Plugins (`GET /api/plugins`, `pluginHost.status()` and the
`pluginHost.settings` panels `{id, order, title, render(el)}`). A PATCH answered
`restartRequired` shows "restart to apply" until the bootId changes, with the
requests plugin's `server-restart` service (the console's Restart flow) while
that plugin is on, else the `scripts/server.sh restart` hint. When `/api/config`
`firstRun` is true, boot opens it once as the checklist; Done or a dismissal
PATCHes `{"onboarding.completedAt": true}`. Gate: the settings-page row in
[public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates).

The FE module entry (moved verbatim from the FE guide, 4.33, 2026-11-02):
`settings-page` (phase 2 increment 2.10: the
  top bar gear's Settings page and first-run checklist over the 2.9a routes;
  no key, its Escape/Tab through app.js's ladder page `settings` (450); boot
  opens it once when `/api/config` `firstRun`, and Done or a dismissal PATCHes
  `onboarding.completedAt` (a refused PATCH: remembered per browser); GET
  `/api/settings` 404 hides the gear; its Restart button is the requests
  plugin's `server-restart` service (`{run, state}`), so with that plugin off
  it shows the `scripts/server.sh restart` hint; each chip resets on the
  window `integration:disconnected` any host fires; its Display section
  (4.36) sets the theme and asks the notification permission only from its
  button; its Resources panel
  (5.17) reads `GET /api/diagnostics` (a 404: "Not supported by this
  server"): totals, budgets, a sortable per-terminal table whose Jump is
  `visitAgentTerminal` and whose Close confirms in its row, then
  `closeTerminal()` plus the item's detach from a non-active workspace; its
  Storage panel (5.14) reads `GET /api/storage` the same way: bytes per
  category, the retention mode, the candidates' count and bytes, and Apply
  now, whose confirm lists the candidates it snapshotted and only then POSTs
  that list's `{scanId}` as JSON (a 409 `scan-changed` shows the new list;
  after an apply, re-reads on a backoff until the recount is newer; 5.15:
  each candidate's kind and reason in words, the WAKE task history tagged
  "kept for good")).

## `scripts/settings.mjs`

Read-only except `set`; never prints a credential or the token; never imports
`server.js` (`config.js` only for the default state dir, with its env files
emptied). State dir: `--state-dir`, else `SCRIPTORIUM_STATE_DIR` (either spelling;
two differing are a usage error) from the shell (`preview`: its process layer),
else `config.js`'s `STATE_DIR`.

- **`preview [--state-dir d] [--env-file f]... [--plist p] [--launchd-base]
  [--mode m]`**: the `settings.json` a boot would create there (`computeCreation`;
  adopt-current when `workspaces.json` exists), one `<key>  <value-json>  <rule>`
  per row in schema order (`process <SPELLING>`, `file <SPELLING> (<file>)`,
  `default`, or `configured (<credential key>=<source> ...)`; Calendar adds
  `calendar-scope=yes|no`), then `migratedFrom=<...> (...)` and whether the file
  exists. Process layer: `--plist`'s `EnvironmentVariables` (`plutil`), with
  `--launchd-base` launchd's `HOME USER LOGNAME SHELL TMPDIR PATH` under them,
  else this shell's env less npm's names and the names the server exports into
  its shells. File layer: the `--env-file` files (earlier wins), else the process
  layer's `SCRIPTORIUM_ENV_FILES`, else the checkout's `.env.local` then `.env`.
  Node itself checks an `--env-file` in argv: one that does not exist exits 9
  before the script runs (`config-gen.mjs` alike); it is never loaded into the
  env. Credentials: a read-only SecretStore on the state dir, judged by its own
  copy of `integrationConfigured`'s rule (`probe-state-cli` pins it to
  `config.js`'s); `--mode` defaults to the layer's `SCRIPTORIUM_MODE`, else
  primary, and a non-primary without the live-Slack opt-in reads Slack
  `suppressed`.
- **`compare [--port p] [--state-dir d]`**: GETs `/api/settings`,
  `/api/settings/status` and `/api/config`; per row `<key>  settings=<stored>
  effective-now=<v>  <source>  match|MISMATCH|n/a`, where effective-now is the
  `features` value (`agentFork` as on/off), `webglTerminals` for
  `terminal.webgl`, the status `configured` for the four. A row an env line
  decides is never MISMATCH, a path row compares resolved as `set` resolves it
  (`~` is HOME, relative against the cwd), `reportWatch` is n/a with no
  reports root and env-decided under an env `REPORTS_DIR` (the plugin's alias, 3.13), and `terminal.passEnv`, `logging.level`,
  `logging.maxBytes`, `agents.stateMode` and `integrations.usage.enabled` are
  n/a (no `/api/config` field serves them). Last line `<n> mismatch(es) on rows without an env
  override`. Exit 0 whatever it finds; 1 with no running server or one from
  before 2.9a.
- **`get <key> [--state-dir d] [--port p]`**: a running server -> `<key>
  value=<json> source=<s> stored=<json>`; else the file's `<key> stored=<json>`
  (exit 1 when it is missing).
  `get` and `set` with `--port` while no live lock names a server (none or
  stale) exit 1 and never use the file.
- **`set <key> <value> [--state-dir d] [--port p]`**: `<value>` is JSON when it
  parses and the row takes it, else the raw text as an env line reads it (`1`,
  `on`, `ac`); `null` or blank unsets; checked against the row first (exit 2,
  a number outside its range too: the patch's rule).
  A path row goes out absolute, as the caller's shell means it: a leading `~`
  or `~/` is HOME, the rest resolves against the cwd (`~name` exits 2). A
  running server: `PATCH /api/settings` (`set <key> (server)` or `<key> unchanged
  (server)`; stderr says when only a restart applies it: every key but the four
  integrations'); 409 `setting-overridden` exits 3, a 400 exits
  2, anything else (409 `settings-newer` too) 1. No running server: exit 1 while
  `settings.json` is missing (a file written now would stop the boot's
  adopt-current creation for good: start the server once), exit 3 while this
  shell's env or an env file decides the key, else written under
  `settings.json.lock` (5 s wait), re-read under it (newer or unreadable: exit
  1), other fields kept, 0600 (`set <key> (settings.json)`). `server.lock` is
  read again under the lock just before the write: a server that started
  meanwhile (live, or a lock that does not parse) exits 1 unchanged ("a server
  started; retry to PATCH it"), since its `save()` writes its whole doc over the
  file. The window left is that re-check to the rename.
- **`get budgets.preset` / `set budgets.preset <default|legacy>
  [--state-dir d]`** (5.13): the preset settings.json records, from the file
  alone (no route serves it; `--port` exits 2). `get` prints `budgets.preset
  stored=<json> rule=<json>`. `set` refuses (exit 1) while a server holds
  `server.lock` (live, or a lock that does not parse: stop it first) or while
  the file is missing, exits 2 on any other value, and otherwise writes
  `budgets.preset` with `budgets.rule` `set` and `budgets.at` under the same
  lock and re-read as `set`, naming on stderr each `legacyDefault` row whose
  default moves from the preset the install resolved before (config.js's
  rule; an env line or a stored value still wins), or `no budget default
  changes`. `preview` prints
  `budgets.preset=<p> (<rule>: ...)` after `migratedFrom`, the preset a boot
  there would resolve and record.

A running server is the state dir's `server.lock` naming a live pid
(`instance-lock.js` `holderState`), reached on the lock's port or `--port`; a lock
that does not parse makes `get` read the file and `set` refuse (exit 1) unless
`--port` is given. `--port` is tied to the state dir: off the port of its live
lock it exits 2 unless `--state-dir` names the dir explicitly. Requests carry
`api-token.header` only to the port the state dir's live lock names, or with an
explicit `--state-dir` (`live-snapshot.mjs`'s rule; else stderr says it was
withheld), and never `Origin` or `Sec-Fetch-Site`, which the trust wall passes.
Exit codes: 0 ok; 1 a failed read or write, a refusal, no server, a `--port`
`get`/`set` cannot tie to a live lock; 2 usage, a `--port` off the live lock's
port without `--state-dir`, or a value the row refuses; 3 an env line decides
the key.

## Probes, the probe-lib seed and `live-snapshot`

- **probe-lib's `settings`** (`spawnProbeServer`, `bootProbeServer`,
  `harness.start`/`restart`; `harness.settingsFile`): absent, the default
  `PROBE_DEFAULT_SETTINGS` (the four credential-backed integrations on,
  `onboarding.completedAt` set, `migratedFrom: "probe-lib"`, `budgets:
  {preset: "default", rule: "probe-lib"}` so a seeded probe runs under the
  new budgets) is linked in only
  when the state dir has no `settings.json` (a restart keeps what a PATCH wrote)
  and only inside the probe's dir with no live probe server on it (else skipped
  silently); `null` seeds nothing (the server creates its own, first-run in a
  fresh dir); an object is written exactly (0600, tmp + rename) with the secrets
  seed's wall, which throws. So a probe that deletes the file to test a creation
  passes `{settings: null}`. Details: [process-hygiene](process-hygiene.md).
- **`probe-settings-store`** (unit): the FEATURES mapping both ways,
  `sleepInhibitor`, `computeCreation` per row, the raw rule of `RAW_RULE_ROWS`
  (`CURSOR_HOOKS=yes`) and the grammar of tasks/webgl/fork, `restartRequired`
  (false only for the four), the boot layer in a `config.js` child (`readRow`,
  `readRowSource`, a constant, the four left out, an invalid value, an env line
  winning, nothing written), the store (nothing
  written before `commitBoot`, creation, the adopt evidence taken at build,
  appeared/corrupt/newer/write-failed files), precedence, every `patch` error, a
  path row's `~` and relative refusal, the on-disk merge (renamed and in-place),
  `save()` true/false and the lock, the saver's own retry of a blocked creation
  (short debounce, no `flush()`) clearing the write-failed card, the rate-limited
  `save failed` line, the reporter's `problems()` and `clear()`, and `config.js`
  in a child (`SETTINGS`, `live`, `integrationConfigured`, the raw rule through
  the process and file layers). The budget preset (5.13): the rule truth table,
  `stateDirListing`, the creation's `budgets`, `recordBudgets` (other fields and
  an unknown key byte-for-byte kept; a valid preset or a newer file untouched),
  `rows()` per preset, and a `config.js` child per rule (env beats the preset).
  `armBudgetEnforce` (5.14): the stamp beside preset/rule/at, idempotent once
  armed, false and unwritten on a newer or missing file, merged over an offline
  edit.
- **`probe-notif-settings`** (`probe-notif-all.sh settings`): first-run and
  adopt-current boots (`settings: null`; Linear from a seeded store key, a seeded
  Slack token that the wall keeps off: created `false`, status `suppressed`;
  `firstRun` false on the adopting boot), every PATCH status above with
  `settings.json`'s sha256 unchanged on refusals, the 200's save, a PATCH then an
  immediate restart (inside the debounce: the lifecycle entry wrote it, no
  `[lifecycle] backstop flushed settings` line) and a plain restart,
  the status shape, no seeded key in any response or log, and
  `live-snapshot.mjs`'s `settingsStatus` and its diff. Then the gating (2.9b), on
  a second server with a loopback fake (Slack Web API and Socket Mode, Linear):
  Slack and Linear seeded but off reach nothing, their status and list routes
  answer `disabled: true`, a Linear mark-read 409s, no card is ingested or
  raised; a PATCH turns Linear on and off with no restart; Slack Connect turns
  it on and opens the socket, PATCH off/on closes and reopens it, Disconnect
  turns it off; under `SCRIPTORIUM_SLACK=0` the slack plugin is off, so Connect
  is its 503 `plugin_disabled` stub, with nothing stored; a PATCHed `features.tasks` applies only after a restart
  (`tasks=on(settings)`), a PATCHed `prReviews` keeps its wall.
- `probe-state-cli` drives `scripts/settings.mjs` (temp dirs, a fake server);
  `probe-state-newer` PATCHes a newer file (409 `settings-newer`, file unchanged);
  `probe-harness-lifecycle` walls the seed.
- **`live-snapshot.mjs`** adds `settingsStatus`: the status route's integration
  rows reduced to `{id, enabled, configured, credentialSource}` (never `health`),
  sorted by id; null on a 404 (a server from before 2.9a), `{status}` on another
  failure. A pre-2.9a snapshot diffs one `(absent)` line per path, so the first
  2.9a ship's `live-snapshot --diff` needs `--allow
  integrations,firstRun,settingsStatus` (`rl ship`'s allowed deltas: all three).

## Turning a flag off

**Connect and Disconnect** (2.9b; [integrations](integrations.md)): a Connect
turns its integration on (Google's consent: Gmail, and Calendar with its scope)
just before its credential write, so a refusal (409 `settings-newer`) stores
nothing, and a write that then fails puts each key it turned on back to its
prior stored value (`undoConnectEnable`); an env line keeping it off is a 409 `setting-overridden` before any
upstream call (Google: only when both Gmail and Calendar are kept off).
Disconnect's step 6 turns it off, each key on its own; a key an env line
decides is left as the line says and named in `settings.kept` (and the
disconnect-kept card when the line keeps it on).

**Owner note.** From 2.9b, deleting a Phase 0 flag's `=1` plist line no longer
turns it off: the adopted setting (`true`) then applies. To turn one off, set its
plist value to `0` and reload the plist (`scripts/service.sh reload`
([service](service.md)): a kickstart keeps the old env), or delete the line, reload, and PATCH the setting
`false` (`node scripts/settings.mjs set <key> false` does it). A PATCH answers 409
`setting-overridden` while the line exists; a `.env.local` line likewise, until
it is removed and the server restarted. Rollback of 2.9a: revert and restart (old
code ignores `settings.json`); delete the file only to rerun the creation.
Rollback of 2.9b: revert and restart (2.9a reads no setting for behaviour; the
file and what Connect and Disconnect wrote to it stay).

**What the 2.9b deploy changes that the snapshot misses.** GET
`/api/settings` `rows[].restartRequired` is `false` for the four
credential-backed integration rows (true before), and a PATCH's
`restartRequired` list no longer names them. This is the runner-approved
deviation from the plan's "all of them are restartRequired": the four apply at
once. No value changes. `live-snapshot.mjs`'s `settingsStatus` reads
`/api/settings/status` (`{id, enabled, configured, credentialSource}`), never
GET `/api/settings`, so its diff stays empty over it.

**`agents.stateMode`.** To go back to the legacy screen rules, run
`node scripts/settings.mjs set agents.stateMode legacy`, then restart. That is
refused (409 or exit 3) while the plist or the shell sets
`SCRIPTORIUM_AGENT_STATE` in either spelling, even blank: change or delete that
line and reload the plist instead
([agent-adapters](agent-adapters.md#hooks-first-state-426)).

## Verification gates

Run the row for what you touched, nothing more. The rows every area shares are in
the root [CLAUDE.md](../../CLAUDE.md).

| touched | gate | cost |
|---|---|---|
| `config/settings.js`, `SETTINGS`/`live`/`integrationConfigured`/`INTEGRATION_CREDENTIAL_KEYS`/`GMAIL_SCOPE`/`GCAL_SCOPE` in `config.js`, a settings row in `config/schema.js` | `scripts/probe-unit.sh settings-store config-schema env-example state-cli` + `node scripts/probe-config-env.mjs` + `scripts/probe-notif-all.sh settings` (a new env name: `node scripts/env-reference.mjs --write` first); a row added or re-defaulted: `node scripts/check-upgrade-notes.mjs --base main` once committed (CI's unit job runs it) | ~30s |
| `config.js`'s settings layer (`bootLayer`, `RESOLVED`), `readRowSource`, `featureReport`'s `settings` reasons, `CURSOR_HOOKS_ENV` | that row + `scripts/probe-notif-all.sh disconnect` (+ `node scripts/probe-viewer-bin.mjs` for `CURSOR_HOOKS_ENV`) | ~1 min |
| the integration gates in `server.js` (`integrationEnabled`, `INTEGRATION_RUNTIME`, the starters, connectors, status/list routes; Gmail's and Calendar's: `plugins/google/server/**`) | the 2.9b row in [integrations](integrations.md#verification-gates) | minutes |
| `config/file-lock.js` | `scripts/probe-unit.sh secret-store settings-store state-cli` | ~25s |
| the `settings` STATE_FILES row, `problems()`/`clear()` in `state-files.js` | `scripts/probe-unit.sh state-files state-cli settings-store` + `scripts/probe-workspaces-all.sh state-boot state-newer` | ~1 min |
| the settings block in `server.js` (the `commitBoot` call, the three routes and their 400 handler, `/api/config`'s `integrations`/`firstRun`) | `scripts/probe-notif-all.sh settings` + `scripts/probe-workspaces-all.sh state-newer` + `scripts/probe-unit.sh state-dir restart-preflight` | ~45s |
| ↳ `/api/config`'s `integrations`/`firstRun` | + the `/api/config` fields row in [foundation](foundation.md#verification-gates) (`probe-restart-reload` + `probe-restart-button-browser`) | +~30s |
| ↳ the `settings` lifecycle entry | + the `shutdown()` row in [foundation](foundation.md#verification-gates) | minutes |
| `connectorHealth` in `notification-store.js` | `scripts/probe-notif-all.sh settings` + the `notification-*.js` row in [notifications](notifications.md#verification-gates) | ~45s |
| `config/budgets.js`, a schema row's `legacyDefault`, `BUDGETS` in `config.js`, `recordBudgets`/the creation's `budgets` in `config/settings.js`, the `budgets` mark in `server.js` | `scripts/probe-unit.sh settings-store config-schema env-example state-cli` + `probe-budget-legacy-boot` (ptyhost; in `scripts/probe-all.sh`) + `probe-restart-preflight` + `probe-diagnostics`; a new budget or `legacyDefault`: `node scripts/check-upgrade-notes.mjs --base main` once committed (a CHANGELOG.md upgrade note) | ~30s + ~20s |
| `scripts/settings.mjs` | `scripts/probe-unit.sh state-cli` (preview, offline get/set, the fake server's get/set/compare) | ~15s |
| `scripts/live-snapshot.mjs` (`settingsStatus`, the diff) | `scripts/probe-notif-all.sh settings` (the only probe that runs it) | ~10s |
| `scripts/probe-settings-store.mjs`, `scripts/probe-notif-settings.mjs` | the probe itself (`scripts/probe-unit.sh settings-store`, `scripts/probe-notif-all.sh settings`) + its negative self-test (red against a deliberately broken store or route, then restored) | ~10s |
| the `settings` seed in `scripts/probe-lib.mjs` | the ↳ settings-seed row in [process-hygiene](process-hygiene.md#verification-gates) | ~1 min |
