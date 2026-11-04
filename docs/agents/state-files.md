# State files — `state-files.js`, the version contract, `scripts/state.mjs` — agent guide

This doc covers how a server-side JSON state file under `STATE_DIR` is loaded,
versioned, backed up, quarantined and restored: `state-files.js` (the one load
path and its `STATE_FILES` table), the contract every store follows, and the
`scripts/state.mjs` CLI. Writes stay in `atomic-json.js`
([foundation](foundation.md#atomic-jsonjs)). Hard rules, the worktree/git
workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## `state-files.js`

`loadStateFile(file, opts)` is the one load path for a JSON state file
(imports only `atomic-json.js`; its header lists the options). It answers `missing`, `ok`, `migrated` (an older version: the raw
bytes first go to `STATE_BACKUP_DIR` = `STATE_DIR/backups` at 0600, newest 5
per base; the caller then saves), `quarantined` (moved aside, defaults) or
`newer` (handled by the store's newer mode, below). Problems name paths, never
content. `createStateProblemReporter` makes each a `system` card, queued until
`server.js` attaches the notification store (with notifications off it logs
only). The corrupt card is keyed by the store's legacy `cardKey` when it has
one (`terminal-registry-corrupt`, `tasks-state-corrupt:<file>`), every other
card `state-file:<name>:<code>`. The reporter's `problems()` lists the last 50 it
was handed as `{at, name, code, file, quarantinedTo, cardKey}` (base names: the
file, and the moved-aside copy beside it or null; never a path or content) for
`GET /api/settings/status` and the Settings page's Problems section (2.10). Its `clear(cardKey)` ends a problem a
store recovered from (settings.json's `write-failed` card once the saver's
retry writes): a still-queued problem is dropped, a delivered card goes through
the notification store's `clearSystem`; `problems()` keeps the entry.

`STATE_FILES` is the one list of files on it: `{name, file, version,
minVersion?, newer, cardKey?, keepBackups?, doc}` (`file`: top-level, or a
plugin's `plugins/<id>/<name>.json` (3.12), its base name unique, since
backups share `backups/` by base name; `keepBackups`: how many
backups of that file to keep when not the default 5; `secrets.json`, plaintext
credentials, and `settings.json` keep 1). A store takes its version, newer mode and legacy key from its
row (`stateFileRow(name)`), so the table cannot drift from the code; a store
that adopts `loadStateFile` adds its row; `scripts/state.mjs` and
`probe-state-newer` walk it (a row without a seed there fails it), and
`probe-state-files` checks each row's shape.

## The contract

- **A bump needs a migration.** `migrations[n]` turns vN into vN+1; a missing
  step passes the data through. The older file's exact bytes are backed up
  first, and a store saves the migrated form on its next write. A missing
  version reads as v0; a row's `minVersion` makes anything below it
  (missing included) corrupt instead (claude-accounts, secrets, settings,
  the agent-state shadow, Slack user names, Ask Slack history and Reviews:
  1). Upgrade code that needs the file's own version may stay in the
  store's normalizer and run after the backup, with no `migrations` step
  (Slack notification state's v2–v5, [below](#per-store-rules)).
- **Unknown fields are kept** by workspaces, notifications (top level),
  terminals, WAKE tasks, `claude-accounts.json`, window descriptions, the
  agent-state shadow (its top level, its entries, and any well-shaped key a
  newer version counts; [agent-adapters](agent-adapters.md#the-store-and-the-report)),
  and (2.2b) the Slack notification state (top, channels, subscriptions,
  threads), Slack user names (top, entries), Ask Slack history (top,
  entries), the Slack wake registry (top, entries), Reviews (top-level
  sections, settings, preferences, verdict phrases; runs and tracked entries
  whole), the DND config (top, `dnd`) and (3.12) the ticket-worktrees repo
  maps (top): each loads `{...raw, ...normalized}`
  at the levels it persists, so an older server's rewrite keeps a newer
  version's fields. Request and route bodies, and records this version mints,
  stay whitelisted. Additive means new KEYS: a known key with a value this
  version does not know is normalized away. The dismiss ledgers, gcal DND
  evidence and `usage.json` still rewrite whitelisted fields only, so an added
  field there still needs a version bump.
- **A newer file is never reset.** The store applies its newer mode and raises
  a `state-file:<name>:newer` card:

  | newer mode | rows | what happens | card |
  |---|---|---|---|
  | `readOnly` | workspaces, notifications (+ history), the Linear and Gmail dismiss ledgers, gcal DND evidence, `usage.json`, the Slack wake registry, `slack-notifications.json`, `slack-user-names.json`, `slack-search-history.json`, `pr-reviews.json`, WAKE tasks (+ history), window descriptions, `settings.json`, `agent-state-shadow.json`, `plugins/ticket-worktrees/repos.json` (a POST answers 409 `repos-newer`, code `repos_newer`) | served when it validates; `save()` answers `true` unwritten all session (settings: a PATCH answers 409 `settings-newer`, [settings](settings.md)) | action |
  | `refuseNew` | `claude-accounts.json`, `secrets.json` | the cswap service's `loadFailed` refusals; the SecretStore serves it read-only ([secrets](secrets.md)); nothing is written | action |
  | `roundTrip` | `notifications-config.json` | loads once per boot, then saves as usual: a write (its DND repair write included) stamps v1 and keeps unknown top-level and `dnd` keys, so the next boot reads it as current | fyi |
  | `writeThrough` | `terminals.json`, `api-token.json`, `api-launch.json` | keeps being written with its version and unknown fields | fyi |

  A newer file that fails validation is served as empty under `readOnly` and
  `refuseNew` (never moved), and quarantined under `roundTrip` and
  `writeThrough`, since the store would otherwise write over it.
- **The terminal registry is additive-only.** It never bumps past v2 (its WAL
  saves and ptyhost re-adoption need it writable): new optional keys only
  ([terminal-backend](terminal-backend.md)).

## Per-store rules

What each 2.2b store does around `loadStateFile`, beyond the contract.
**Memory-only** means the file is left untouched and the store neither reads
nor writes it this session (a `[state]` warn, no card): its version is
unknown, and a newer version's file is never moved aside or written over.
**Rebuilt** levels are normalized from known keys only.

- **Slack notification state** (`slack-notifications.json`,
  `plugins/slack/server/slack-notif-state.js`; v6, readOnly, no
  `minVersion`). Quarantined: unreadable, not JSON, not an object, or a
  normalizer that throws. A v0–v5 file is backed up, then its normalizer runs
  the v2–v5 upgrades (they need the file's own version, so there is no
  `migrations` step; a v7 bump adds `migrations[6]`). Unknown keys kept at the
  top, per channel, per thread subscription and per thread; `dismissed`,
  `activity` and `lastGood` are rebuilt; a known optional key whose value is
  invalid is dropped. Newer: served, `save()` answers true unwritten
  (`isReadOnly()`). Disconnect's `purge(snapshot)` writes the emptied state
  even over a newer file and clears read-only; a Slack owner change drops the
  top-level unknown keys (`forgetUnknown()`), which may be the old viewer's.
  While read-only, neither a follow nor the boot sync adds a Slack thread
  subscription, whose `upstream` record could not be saved.
- **Slack user names** (`slack-user-names.json`; v1, readOnly, `minVersion`
  1). Before the read: not a regular file → quarantined; over the 4 MiB cap,
  or a stat or 0600 chmod that fails → memory-only. Quarantined: corrupt,
  version-less, a bad `identityKey`, or `users` that is not an object. Unknown
  keys kept at the top and per entry until this version re-records that user
  (a fresh entry); `bind()` to another identity drops the top-level ones.
  Newer: served, never written (`stats().readOnly`); `purge()` removes it (a
  memory-only one too) and clears both.
- **Ask Slack history** (`slack-search-history.json`; v2, readOnly,
  `minVersion` 1). A v1 file (input-only history, still rerunnable) is backed
  up and passes through: the normalizer reads it. Before the read: not a file
  → quarantined; over 16 MiB, or a stat or chmod that fails → history
  unavailable (503 `history_unavailable`), the file untouched. Metadata over
  the 12 MiB write budget at load (results already dropped) → quarantined (a
  newer file stays, served empty). Unknown keys kept at the top and per
  entry; `filters` and `result` are rebuilt, and an unknown identity key is
  dropped (a privacy namespace). `list()` and `get()` return known keys only.
  Newer: served; a record, result or removal holds in memory only;
  `clearAll()` removes it and clears read-only.
- **Slack wake registry** (`slack-wake-watches.json`; v1, readOnly). Unknown
  keys kept at the top and per entry; `sourceRef` stays canonical (rebuilt).
  Newer: served, never written; `purge()` removes it.
- **Reviews** (`pr-reviews.json`, `pr-review-store.js`; v1, readOnly,
  `minVersion` 1). Before the read: not a file → quarantined; over 16 MiB, or
  a stat or read error (EACCES, EPERM, EIO included; it crashed the boot
  before) → memory-only, never moved aside; a chmod error on a readable file
  only warns, and it loads. Validation checks only what restore cannot repair
  (an object, `settings` an object, valid runs with unique ids, the KNOWN
  settings keys): an unknown settings key no longer quarantines the file; a
  known key with an unknown value still does. Unknown keys kept: top-level
  sections, settings and preference keys, verdict kinds; runs and tracked
  entries round-trip whole; `skipped`, the file's own `migrations` markers and
  add-ons are rebuilt. `getSettings()` and `getPreferences()` never return the
  unknown keys. Newer: served, never written (`isReadOnly()`). Servers before
  2.2b drop or quarantine those keys, so new Reviews data is still a new
  section or an additive run field, never a settings key
  ([pr-reviews](pr-reviews.md)).
- **DND config** (`notifications-config.json`, `notification-dnd-config.js`;
  v1, roundTrip, no `minVersion`). `loadStateFile` runs once, at
  construction: a corrupt file (unreadable, not JSON, not an object) is moved
  aside with an action card and the first read serves defaults (DND off: it
  fails open); a version-less one is backed up; a newer one raises an fyi
  card. In-session reads keep the fail-open-and-repair path: a malformed file
  reads as DND off and is rewritten from the last good copy, never moved
  aside, no card. A save writes v1 with the unknown top-level and `dnd` keys
  (never `dnd.epoch`, a per-boot fence); the per-source maps keep known
  sources only, so a newer version's bell reads as off. A `POST
  /api/notifications/config` body gives `widgets`, `os` and `dnd.sources`
  only ([notifications](notifications.md)).

## Retention

Retention ([foundation](foundation.md#srcservercoreretentionjs-514), the user
view in [operations](../operations.md#storage-and-retention)) lists and acts
through providers: `{id, label, scan(ctx), apply(candidates, ctx)}`. `scan`
answers `{candidates, skipped: [{reason, count}], processChecks?}`; a candidate
is `{path (relative to STATE_DIR), bytes, action: "delete" | "trim" (+
afterBytes), reason, modifiedAt?, ref}` (`ref` stays on the server). `apply`
re-checks each candidate in one synchronous step before it acts (between
`await ctx.between(name)` and `ctx.shouldStop()`) and answers `{done, skipped:
[{path, reason}], failed}`. Reasons: `RETENTION_REASONS` in `retention.js`.
`unregister(id)` takes one out of the next plan.

- **`state.quarantine`, `state.backups`** (5.15,
  `src/server/core/state-retention.js`, built-ins only: `server.js` passes
  `STATE_FILES` and `listBackups`). Quarantine: a `<file>.corrupt-<ts>` copy
  in the top level or a row's dir (never `claude-logins/`, `transcripts/` or
  below), quarantined (its `<ts>`, else ctime) over 30 days ago, reason
  `expired`; the newest copy of each file stays at any age (`secrets.json`'s
  import refusal reads it). Skips: `quarantine-newest`, `quarantine-young`.
  Backups: a row's `backups/` copies beyond its `keepBackups` (5 unless the
  row says), oldest first, reason `superseded`; an unknown base is left alone.
  Both lstat (a symlink never counts or goes), never name a live file, and
  re-check the inode and the rule at apply (`kept`, `gone`, `changed`).
- **Plugins** (`ctx.retention.register({name, label, scan, apply})`,
  [plugins](plugins.md#ctx)): the id is `<plugin id>.<name>` (lowerCamel);
  `null` without a core. The host drops a candidate outside the state dir or
  the plugin's own state (a manifest `stateFiles` entry or below it, or
  `plugins/<id>/`), or malformed, at scan and at apply (skipped
  `outside-plugin-state`, once in `health`); a failed plugin's providers are
  unregistered; once it is not running a scan is empty and an apply skips
  `plugin-not-running`. `requests.runLogs` ([workspaces](workspaces.md#request-console-ticket-worktrees-report-watcher))
  and `pr-reviews.launchReceipts` ([pr-reviews](pr-reviews.md#legacy-checkout-cleanup-pr-review-checkoutjs-and-boot-migration))
  are the two.

Provider order: `terminals`, `state.quarantine`, `state.backups`, then the
plugins'. Nothing acts in `report` (the owner's legacy preset) without Apply
now.

## `scripts/state.mjs`

`node scripts/state.mjs` walks `STATE_FILES` and never imports `server.js`
(its header has every option). State dir: `--state-dir`, else
`SCRIPTORIUM_STATE_DIR`/`REPORT_VIEWER_STATE_DIR`, else `config.js`'s
`STATE_DIR` with no env file read; **from the root checkout that is the live
dir**.

- `list [--json]` is read-only: per row the path, on-disk vs supported version
  (missing, ok, older, newer, unreadable), newer mode, size, mtime, its backups
  and `.corrupt-` copies, and who holds `server.lock`.
- `restore <name> [--from <path>] [--yes]` puts the newest backup this
  checkout can load (or `--from`, which must parse as a versioned JSON object) in place with
  `writeAtomicJson` at 0600, after copying the current file into `backups/`
  (a restore can be undone). It deletes a backup only to honour a row's
  `keepBackups`: a `secrets` restore leaves one plaintext backup, the copy of
  the file it replaced. Without `--yes` it only
  says what it would do. It refuses (exit 3) while a live server holds
  `STATE_DIR/server.lock` (`instance-lock.js` `holderState`; an unreadable
  lock counts as held), since that server's next save would overwrite it.
- `migrate --dry-run [--json]` runs `loadStateFile` on temp copies with each
  row's version, `minVersion` and newer mode; the stores' own migrations and
  shape checks run only at their load.

Exit codes: 0 ok, 1 a refused or failed restore, 2 usage, 3 a live lock.

**Live restore** (a runner restores a live file only after an owner question:
it replaces the owner's current data): `launchctl bootout gui/$(id -u)/$LABEL`,
then `node scripts/state.mjs restore <name> --from <path> --state-dir <live
.logs> --yes`, then `launchctl bootstrap gui/$(id -u) "$PLIST"`. The ptyhost
daemons survive the bootout.

## Verification gates

Run the row for what you touched, nothing more. This table is the authoritative gate list for these files; the rows every area shares (lint, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `state-files.js`, a store's `loadStateFile` wiring | `probe-state-files` (unit tier: each status, backups, the newer modes, the reporter, `STATE_FILES`' shape, the workspace/notification round-trips) + `scripts/probe-workspaces-all.sh state-boot state-newer` (a boot on four corrupt files; a boot on a newer copy of every row: `probe-state-newer` boots with Reviews on, fake gh) + the adopting store's own row | ~1s + ~1s + ~9s |
| `scripts/state.mjs` | `probe-state-cli` (unit tier: list, restore from a backup or `--from`, the pre-restore copy, the `keepBackups` prune, no write without `--yes`, the live-lock refusal and the restore after it, `migrate --dry-run` leaving the dir byte-identical) | ~13s |
| `src/server/core/state-retention.js`, its `server.js` registration | `npm run lint:server` + `probe-retention-providers` (integration: (e) the quarantine and backups plans and apply's re-checks in process; (f) a real server's report, legacy and enforce passes) + `probe-retention` + `probe-state-files`; a provider's id, reason or skip names: + `probe-settings-browser` (boot 4: the panel's words for them) | ~10s + ~1s + ~1s + ~30s |
