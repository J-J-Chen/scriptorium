# Secrets — `config/secrets.js`, `secrets.json`, `scripts/secrets.mjs` — agent guide

This doc covers how the server holds credentials (phase 2 increments 2.6a,
2.6b): the SecretStore (`config/secrets.js`), `config.js`'s scrub of
`process.env`, the primary-only file layer, `commitBoot()`'s one-time import
into `STATE_DIR/secrets.json`, the writes (`set`/`setMany`/`unset` under
`secrets.json.lock`: Connect, the Gmail OAuth callback, the CLI) and
`scripts/secrets.mjs`. Loads, backups and restores of the file:
[state-files](state-files.md); the env files and the child env:
[foundation](foundation.md#configjs); the Connect forms:
[integrations](integrations.md). Hard rules, the worktree/git workflow and the
shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## The SecretStore (`config/secrets.js`)

Its keys are the schema's `secret: true` rows that are not wire rows (9:
`slack.appToken`, `slack.relayToken`, `slack.relayUrl`, `slack.userToken`,
`linear.apiKey`, `google.clientId`, `google.clientSecret`,
`anthropic.adminKey`, `anthropic.costWorkspaceId`) plus the store-only
`google.refreshToken` (no env name; its entry carries `email` and `scope`).
Their 11 env spellings are `credentialSpellings(SCHEMA)`. An unknown key throws.
`config.js` exports `SECRETS = createSecretStore({...})`, built at load from the
layers it captured; building it reads and writes nothing.

`get(key)` takes the first layer that answers:

| layer | answers with |
|---|---|
| suppressed | undefined, after a `suppress([key], reason)`, until a `set` of that key |
| process | the env the server was launched with (`PROCESS_LAYER`) |
| file | the env files, only where the row's `fileModes` allow this instance mode: the primary (below) |
| store | `secrets.json`, loaded lazily and read-only on first use |

In the process and file layers a row's first SET spelling decides (canonical,
then aliases); `""` or blanks there skips the other env layer but NOT the
store. A value comes back exactly as written (callers trim).

**No runtime layer (2.6b).** 2.6a put a `runtime` layer on top (`setRuntime`:
a Connect's value, over an env line, as its `process.env` write had been).
2.6b deleted it: a Connect writes the store, and refuses with 409 a value an
env line would hide (below), so what serves is what the next boot reads.

- `source(key)`: `suppressed` (a suppress, or an env blank with nothing
  stored), `process`, `file`, `store` or `none`. `status()`: `[{key, source,
  stored, setAt, storedSource, suppressed, reason, fileMatch}]`, never a
  value. `fileStatus()`: `missing|ok|newer|corrupt|quarantined`. `meta(key)`:
  a stored entry's fields other than `value`. `sourcesLine()`: the boot line
  below. The writes (`overriddenBy`, `set`, `setMany`, `checkSet`, `checkUnset`, `unset`): below.
  `importPending()`: the keys the one-time import would copy were
  `commitBoot` to run now (its step 2 conditions, nothing written), else
  `[]`; `secrets.mjs` refuses a write while it is not empty.
- **`view()` = `credentialEnv`**: a frozen object with a non-enumerable getter
  per env name (`credentialEnv.SLACK_API_TOKEN` is `get("slack.userToken")`; an
  alias spelling's getter answers undefined, since the store already resolved
  it). The getters read live: a Connect captures the value it replaces before
  its write. `{...credentialEnv}` is `{}`; JSON, `String()` and `util.inspect` give
  `[credentialEnv: NAME, NAME, ...]`, names only. `server.js` (a plugin:
  `ctx.secrets.view()`) passes it to the
  leaf helpers, whose `env` is now required (no `process.env` default):
  `slackUserToken` (`slack-common.js`), `linearToken` (the linear plugin's `linear-api.js`),
  `slackRelayConfig` (`slack-events-relay.js`).
  `linearGraphql` requires `opts.token` as a string (`""` = not configured);
  the linear plugin's wrapper fills the stored key only when `opts.token ===
  undefined`. `readClaudeCost` and `gmailClientCreds` (the google plugin's, through
  `ctx.secrets`, 3.10) call `SECRETS.get`.
- **`suppress`** replaces the old `process.env` blanking: the upstream guard
  (2.11, `server.js` `suppressRefusedUpstreams`: each held key of an
  integration whose upstream is refused, reason `upstream-refused`;
  [foundation](foundation.md), [slack](slack.md#the-isolation-wall)) and the
  socket supervisor's `onUnsafeUrl`. A successful `set`/`setMany` of that key
  lifts it (a Connect after `onUnsafeUrl` applies at once); `unset` never
  does. The guard's Connect 403 keeps a Connect from lifting its own.

## No credential in `process.env` (`config.js`)

- Right after taking `PROCESS_LAYER`, `config.js` deletes every credential
  spelling from `process.env` (`scrubProcessEnv(CREDENTIAL_SPELLINGS)`); `PROCESS_LAYER` keeps
  the launched values for the store. No module can read one there and no child
  inherits one: terminals and agents, and the `execFile`s that inherit
  `process.env` implicitly (gh, git, osascript, the import-check child).
- No env-file value enters `process.env` (2.12 deleted the fill), so none comes
  back. `readRow()`/`installResolved` and the private `ENV` exclude the
  credential rows (`resolveConfig` still resolves them, for their diagnostics
  only).
- `config/child-env.js` `childEnv` strips every secret row's names from any
  env it is given, even one `terminal.passEnv` names (a `[config]` warning:
  [foundation](foundation.md#configjs)); `scripts/service-env.mjs` refuses one
  in a plist (`credentialSpellings`).
- Read a credential through `SECRETS` (or `credentialEnv`), never
  `process.env`, `readRow` or `ENV`.

## The file layer is the primary's

The 9 rows carry `fileModes: ["primary"]` (`PRIMARY_ONLY`, `config/schema.js`):
every worktree symlinks the owner's `.env.local`, so a dev or probe instance
would otherwise use the owner's accounts. A refused credential line is an
`info` `file-forbidden` diagnostic, aggregated into ONE boot line `[config]
info file-forbidden <N> credential lines in the env files are not used: only
the primary instance reads them`, and never raises the `config-diagnostics`
card (a non-secret row's refused line stays a warning). So:
- dev and probe instances get no credential from `.env.local` (before 2.6a
  Linear, Gmail and Anthropic reached them, and Slack unless blanked);
- `scripts/dev.sh`'s `DEV_SLACK_SOCKET=1` needs the Slack tokens (or the relay
  pair) exported in that shell: the process layer. A shell in an app terminal
  has none (`childEnv`);
- a probe passes a credential in its server's env or seeds `secrets.json`
  (probe-lib's `secrets`: [process-hygiene](process-hygiene.md#writing-a-probe)),
  never in a fixture env file; one that Connects over a credential seeds it,
  since an env value would answer 409.

## `commitBoot()` — the boot step and the one-time import

`server.js` calls `config.js`'s `commitBoot({reporter: stateProblems})` after
the instance lock and the state-problem reporter (the DND config's boot load
queues on it first), before any credential read. A second call returns the
first result `{status, imported, keys, skipped}`. In order:
1. It replays the read-only load's buffered log lines. **Corrupt** (unparseable,
   a bad shape, or no `version`: `minVersion` 1): `quarantineStateFile` moves it
   to `secrets.json.corrupt-<ts>` and raises `state-file:secrets:corrupt`
   ("secrets.json was corrupt"; the body names `node scripts/state.mjs restore
   secrets --from <copy>`, server stopped); the env files keep serving.
   **Newer**: the standard refuseNew card `state-file:secrets:newer` (action);
   served when it validates, never written.
2. The import runs only when the file is missing, the mode is `primary`, no
   `secrets.json.corrupt-*` sits beside it (a file just quarantined counts), and
   the state dir, lexical or realpath, is under no `refuseImportUnder` root
   (default `[os.tmpdir(), "/tmp"]`, compared in both forms, so `/var` and
   `/private/var` match), not inside `worktreeRoot` (`config.js` passes the
   checkout when its `.git` is a file: a linked worktree's bare boot is
   inferred primary and would copy the owner's symlinked `.env.local`) and has
   no `.gate-state` segment. A skip logs `[secrets] import skipped: <reason>`,
   on the primary only.
3. The import copies the FILE layer's non-blank values (never the process
   env's: a plist or shell value is not persisted, and a file value the
   launched env blanks is skipped, since the store answers past a blank and
   would turn it back on: `[secrets] not imported (blank in the launched env):
   <keys>`) and `gmail-oauth.json`'s
   `{refreshToken, email, scope}` as `google.refreshToken`, each with `setAt`
   and `source: "import"`, through `writeAtomicJson` at 0600; both sources stay
   untouched. It writes under `secrets.json.lock` and only while the file is
   still missing: a `secrets.mjs set` since the load is never overwritten
   (`import skipped: secrets.json appeared`), and a held lock skips it
   (`import skipped: secrets.json.lock is held (pid N)`). It logs `[secrets]
   imported <keys|none>` and, when keys were copied, raises the `fyi` card `system:secrets-imported` ("Credentials copied
   into secrets.json", `reporter.onProblem` with `cardKey: "secrets-imported"`):
   env-file lines still win, and deleting one leaves the stored copy in use
   (the relay pair's too since 2.8, so the body names no exception).
   With nothing to import it writes `{version: 1, secrets: {}}`, so it never
   runs again. A write failure logs `[secrets] import failed: ...` and the boot
   goes on.
4. It logs `[secrets] sources slack.appToken=<source> ...
   google.refreshToken=<source>` (schema order, `google.refreshToken` last).

## Writes: `set`, `setMany`, `unset` (2.6b)

`set(key, value, {source, fields})` is `setMany([{key, value, fields}],
{source})` → `{written: [keys]}`; `unset(keys)` → `{removed: [the keys that
were stored]}`, with no write when none was. Each reads `secrets.json` again
under `secrets.json.lock`, changes only the keys named and writes the file
whole (`writeAtomicJson`, 0600): other entries, invalid ones, `imported` and
unknown top-level fields stay as read, and the memo becomes what was written
(a running server sees a CLI write at its restart or its own next write). An
entry is `{value, ...fields, setAt, source}`, `source` `connect` or `cli`.
- **Before the lock** (400 `secrets-value`, the message naming the key only):
  a value is a non-blank string of at most 8 KiB with no CR, LF or NUL; only
  `google.refreshToken` takes `fields` (strings under the same rule, never
  `value`, `setAt` or `source`); a key given twice is refused.
- **The 409 rule.** `overriddenBy(key, value)` answers `{key, source:
  "process"|"file", name, file}` when that layer holds a different non-blank
  value: its line would keep answering over the stored one. The same value
  (trimmed) or a blank there (the store answers past it) is no conflict,
  `google.refreshToken` (no env name) never is, and a suppress is ignored.
  `name` is the spelling the layer read; `file` is the first env file whose
  text sets it (read on this path only; `null` for the process layer).
  `set`/`setMany` check every key before writing any and throw 409
  `credential-overridden` (`.source`, `.name`, `.file`), so a refused pair
  changes nothing. Its one sentence, `credentialOverriddenMessage({source,
  name, file})` (`server.js` imports it): `<NAME> is set in <file, else "an env
  file"> and overrides a Connect: remove that line and restart, then Connect
  again.`; for
  the process layer `<NAME> is set in the server's launch environment (the
  launchd plist or the shell) and overrides a Connect: remove it there and
  restart, then Connect again.`
- **`checkSet(entries, {source})`** and **`checkUnset(keys)`** (2.8) throw
  what `setMany` and `unset` would short of the lock (the rules above, then a
  newer or unreadable file) and write nothing; `checkUnset` returns
  `{removed}` as the file reads now. They are the preflights of `secrets.mjs
  set --check` and `unset --check`.
- **A newer `secrets.json`** (at load or on the re-read) refuses every write
  this session (409 `secrets-newer`: refuseNew). **A corrupt one** is never
  overwritten (500 `secrets-corrupt`: restart, which moves it aside, or
  restore it). Once `commitBoot` has quarantined it the file is missing, and a
  write creates a new one: `[secrets] wrote a new secrets.json; the
  quarantined copy is kept`.
- **The lock** lives in `config/file-lock.js` (2.9a moved it there from
  `config/secrets.js` for the settings store too; not `instance-lock.js`):
  `secrets.json.lock`, created O_EXCL at 0600 holding `{pid, at}`. One 10 s
  old either way (a clock set back) is stale when its pid does not parse, is
  dead (`kill(pid, 0)`; EPERM is alive), is this process (a write is
  synchronous, so it never holds the lock across calls) or is alive but
  started over 5 s after the lock's mtime: a recycled pid, say after a reboot
  (`ps -p <pid> -o lstart=` under `LC_ALL=C TZ=UTC`, as `instance-lock.js`
  reads it; run only on this path, once per pid per write). Breaking one takes
  the O_EXCL guard `secrets.json.lock.break` (one 2 s old is a dead
  breaker's and is removed), reads the lock again under it and unlinks it
  only while it is the same file (dev, ino, mtime, pid) and still stale, so
  two breakers never both unlink (the second would delete the lock the first
  just took); then it logs `[secrets] replaced a stale secrets.json.lock (pid
  N)` and retries. Else a write polls every 20 ms with `Atomics.wait`, which
  blocks the server's event loop, up to `lockWaitMs` (500 ms in the server,
  5 s in the CLI), then throws 503 `secrets-locked` naming the pid and the
  lock path. A lock (or guard) that is not a regular file is never taken or
  waited on (503: remove it by hand). Release unlinks only its own lock
  (dev/ino); no lock, guard or temp file is left behind, written or not.

Every error carries `.code` and `.status`: `secrets-value` 400,
`credential-overridden` 409, `secrets-newer` 409, `secrets-locked` 503,
`secrets-corrupt` 500, an fs error 500. No message carries a value.

## Connect writes the store (2.6b)

| route | writes (one `setMany`) |
|---|---|
| `POST /api/linear/notifications/connect` | `linear.apiKey` |
| `POST /api/gmail/connect` (the google plugin's) | `google.clientId` + `google.clientSecret` |
| `GET /api/gmail/oauth/callback` (the google plugin's) | `google.refreshToken` with `email` and `scope` (`set`) |
| `POST /api/slack/notifications/connect` | `slack.userToken` and/or `slack.appToken` |

A Connect takes effect at once and on every later boot; no Connect writes an
env file any more (`upsertEnvFileValue`, `ENV_LOCAL_FILE`, `SLACK_ENV_FILE`, the
state dir's `app.env.local`/`slack.env.local` and both seams are gone; the
seams' names are `removed` schema rows). Route order and the Linear seam:
[integrations](integrations.md). **The 409 body** is `{ok: false, error: "<the
sentence>", code: "credential-overridden", source: "process"|"file", name:
"<ENV NAME>", names: ["<ENV NAME>", ...]}`, answered before any upstream
call: `source`/`name` are the first hit's, `names` and the sentence every
overriding line of a two-key Connect, so one edit and restart clears it
(`credentialOverriddenMessage` for one hit). Deviation from the plan's
`{error: {code, source}}`: every Connect widget shows `data.error` as text, so
`error` stays the sentence and a tab opened before 2.6b shows it without a
reload (no FE change). On the live server the `.env.local` lines still win
until P2.D, so a Connect of a different value answers 409 naming the line; the
same value is a 200. A failed write answers the store's status (400, 409
`secrets-newer`, 503, else 500) with `{ok: false, error: "Could not save <thing>:
<code>", code}` (the store's code, else `error`; 4.5b) and applies nothing.

**Gmail's refresh token.** `loadGmailTokens()` (the google plugin's, 3.10) builds `{refreshToken, email,
scope}` from `SECRETS.get`/`meta("google.refreshToken")` (an empty `scope`, a
token from before scope tracking, means Gmail only). The callback stores it
and keeps the access token in memory only; a failed write ("Couldn't save the
Google sign-in") or a consent that returns no refresh token answers its error
page and keeps the token stored before. An `invalid_grant` clears it in memory
and `unset`s it only while the store still holds the token that failed (a
re-consent during the refresh stored a new one); a store failure there is
logged. A refresh that succeeds after such a re-consent is dropped and the
read retries with the current tokens, so the new account's access token
stays in use. Past the one-time import, nothing reads or writes
`gmail-oauth.json` (only a Google Disconnect deletes it, core's step even with
the plugin off): the primary's 2.6a
boot imported it, and it stays as the rollback copy (old code reading a dead token there gets `invalid_grant` and
deletes it itself).

## `secrets.json`

```json
{ "version": 1,
  "secrets": {
    "linear.apiKey": { "value": "lin_api_fake...", "setAt": "<iso>", "source": "import" },
    "google.refreshToken": { "value": "...", "email": "...", "scope": "...", "setAt": "<iso>", "source": "import" } },
  "imported": { "at": "<iso>", "from": ["<env files that exist>", "<gmail-oauth.json, if used>"], "keys": ["..."] } }
```

`source` is `import` (2.6a), `connect` or `cli` (2.6b), or `probe` (probe-lib's
seed). An entry without a
non-blank string `value` is ignored, not fatal; a `secrets` that is not an
object makes the file corrupt. Its `STATE_FILES` row: `{name: "secrets", file:
"secrets.json", version: 1, minVersion: 1, newer: "refuseNew", keepBackups: 1,
doc: "secrets.md"}`: plaintext credentials, so at most one backup (`state.mjs
restore`'s copy of the file it replaces). The file routes deny it and every
`secrets.json.*` sibling: the lock, a write's temp file, any copy
([foundation](foundation.md#the-file-sandbox-and-the-app-csp)).

**Removing a credential**: `node scripts/secrets.mjs unset <key>` (with
`--update-existing-env-line .env.local`, its lines there too). An env blank
(`""`) hides the other env layer, not the store, and deleting the
`.env.local` line leaves the stored copy in use: the relay pair's too, since
2.8 (`scripts/slack-relay.sh` writes it to the store, and its `teardown` and
the relay rollback unset both copies). A relay pair imported before 2.8 and
rotated since is stale in the store (`status`: `match=no`): delete its lines
only through `unset --update-existing-env-line` or after a `set` matched it.

**Disconnect** (2.7; the route: [integrations](integrations.md)).
`disconnectPlan(store, id, {forgetClient})` → `{keys, overridden}` over
`DISCONNECT_KEYS` (null for any other id): slack the two tokens and the relay
pair, linear `linear.apiKey`, google `google.refreshToken` (plus
`google.clientId`/`clientSecret` only with `forgetClient`), anthropic
`anthropic.adminKey` and `anthropic.costWorkspaceId`. `overridden` is
`overriddenBy(key)` with no value: any non-blank process or (primary) env
file value, which would keep answering once the store's copy is gone; the
route answers 409 before writing when it is not empty. After `unset`,
`scrubCopies(keys)` → `{scrubbed, unscrubbed}` (paths under the state dir):
under `secrets.json.lock`, every `secrets.json.corrupt-*` and
`backups/secrets.json.*` copy holding one of the keys is rewritten without
them (`writeAtomicJson`, 0600; the rest as read); a copy that is not a regular
file (a symlink is never followed), does not parse or has a non-object
`secrets` goes in `unscrubbed`, as does a `backups` that is not a directory.
`secrets.mjs unset` does not scrub.

**The import is a one-time snapshot.** A Connect, an `.env.local` edit or a
Gmail re-consent between 2.6a and 2.6b left the stored copy stale (`secrets.mjs
status` says `match=no`). 2.6a promised that 2.6b's first boot would re-import
a differing `gmail-oauth.json`: **retracted**, nothing reconciles it. Instead
2.6b's runner confirms before shipping that `status` on the live dir shows
`google.refreshToken ... match=yes`. From 2.6b on a re-consent updates only the
store, so that `match=no` means the rollback copy is stale. P2.D refuses while
any `file=yes` line shows `match=no` (`secrets.mjs set` fixes one).

## `scripts/secrets.mjs`

It never imports `config.js` statically (that would scrub its env and read
the checkout's files) nor `server.js`, and never calls `commitBoot`: it
captures its own `process.env`, resolves the state dir like `state.mjs`
(`--state-dir`, else `SCRIPTORIUM_STATE_DIR`/`REPORT_VIEWER_STATE_DIR`, two
different spellings a usage error, else a dynamic import's `STATE_DIR`:
**from the root checkout that is the live dir**) and parses the env files
(`SCRIPTORIUM_ENV_FILES`/`REPORT_VIEWER_ENV_FILES`, else
`<checkout>/.env.local` and `.env`) with `parseEnvText`.

- `status [--state-dir <dir>] [--mode primary|dev|probe] [--json]`:
  read-only, the store built for `--mode` (default `primary`). Output:
  `secrets.json: <fileStatus>`, then per key `<key> source=<s> store=yes|no
  file=yes|no env=yes|no setAt=<iso|-> stored=<import|connect|cli|->
  match=yes|no|-` (`file=`/`env=`: the env files / this shell set a non-blank
  spelling; from an app terminal `env=` is `no` unless you exported one there;
  `match=`: the stored value equals the env files' (`gmail-oauth.json`'s for
  `google.refreshToken`), compared in-process, `-` when either is missing).
  `--json`: `{file, status, keys: [{key, source, store, file, env, setAt,
  storedSource, match}]}`.
- `set <key> [--state-dir <dir>]`: the value on stdin (one trailing `\n` or
  `\r\n` stripped; a terminal there is refused, it would echo), stored with
  `source: "cli"` by a store built for the primary (process layer: this
  shell's env; file layer: the env files) that waits 5 s for the lock. Prints
  `set <key> (secrets.json)`. A different non-blank value in this shell or an
  env file exits 3 naming that line, in the CLI's own words (the store's
  "Connect again" fits no CLI); `google.refreshToken` exits 2 (reconnect
  Google: the callback stores its email and scope).
  `--update-existing-env-line <file>` (2.8, for `scripts/slack-relay.sh`):
  after the store's write, the key's existing lines in `<file>` (any
  spelling, blank or not, through a symlink) are rewritten in place,
  atomically at the file's mode, line endings kept; a line is never added (no
  line or no file: only the store changes), and the 409 rule reads `<file>` as
  rewritten. Prints `updated <NAME> in <file>`. `--check` refuses as `set`
  would (`checkSet`; not the lock) and writes nothing.
- `unset <key> [<key> ...]`: one write (none when nothing was stored);
  prints `unset <key>` or `<key> was not stored` per key;
  `--update-existing-env-line <file>` then removes the keys' lines (`removed
  <NAME> from <file>`). After the store's write, a failed line rewrite exits 1
  saying the line still holds the old value. `--check` refuses as `unset`
  would (`checkUnset`) and writes nothing: `scripts/slack-relay.sh teardown`
  runs it before it deletes the Worker.
- `set` and `unset` exit 1 while the one-time import is still to run in that
  dir (the store's `importPending()`: no `secrets.json` on a primary the
  import is not refused for, with an env-file credential or
  `gmail-oauth.json`'s token to copy; `worktreeRoot` as `config.js` passes
  it): a file the CLI created would stop that import for good, and 2.6b reads
  no `gmail-oauth.json` past it. Start the server once, then retry.
- `get <key> --field host|email` reads the store's entry, never the env
  layers: `host` is `slack.relayUrl`'s host (its query carries the relay
  token), `email` `google.refreshToken`'s. `get <key> --stdout-fd <n>` writes
  the value, no newline, to fd `n`, which the caller opened (`3>file`), and
  prints nothing; `n` must be 3 or more, since stdout and stderr end up in
  logs. Not stored: exit 1.
- `export-env <file>`: creates `<file>` O_EXCL at 0600 (never overwrites) with
  one `formatEnvLine` `NAME=value` line per stored credential, canonical names
  in schema order, `google.refreshToken` skipped (no env name). Prints the
  names. Exit 2: a basename not like `.env.<name>.local` (`server.js`'s
  `PROJECT_DOTENV`, which every instance's file routes refuse in every root,
  so an export is never served; say `.env.secrets-export.local`), and a path
  inside this checkout or any git work tree (`git -C <real parent> rev-parse
  --show-toplevel`: the root checkout, a sibling worktree), both compared
  through `realpathSync.native` (a case-insensitive volume's on-disk case).

`set` and `unset` refuse a state dir that does not exist. Exit codes: 0 ok; 1
a failed read or write (the lock held past 5 s, a newer or unreadable
`secrets.json`, the import still to run, an fs error, an existing export
file, `get` finding nothing); 2 usage, a value `set` refuses or an export path
refused; 3 an env line that overrides a `set`.
Arguments are checked before stdin is read. Output names keys, env names and
files, never a value: only `--stdout-fd`'s fd carries one.

**Live restore** of a corrupt live file: the
[state-files](state-files.md#scriptsstatemjs) recipe (bootout, `node scripts/state.mjs restore secrets --from <copy>
--state-dir <live .logs> --yes`, bootstrap; repair a copy that does not parse by
hand first). `state.mjs` does not take `secrets.json.lock`: run no
`secrets.mjs set`/`unset` meanwhile. Until then the env files serve and the
import stays off.

**Rolling 2.8 back** (2026-10-31): code before 2.8 never serves the relay
pair from `secrets.json`. With no `SLACK_RELAY_*` line in `.env.local` (2.8's
`activate` adds none, and its rollback removes them), the reverted server
reads no pair and dials Socket Mode while Slack delivers to the relay: first
put both lines back (`export-env`, then the line recipe under "Rolling back
past 2.6a"), or roll forward. Every rollback below past 2.8 needs the same.

**Rolling 2.6b back** (to 2.6a): revert and restart; no export is needed.
2.6a serves every stored key but the relay pair from `secrets.json`, under
the env lines as 2.6b does, and reads 2.6b's entries as written; only
`google.refreshToken` comes from `gmail-oauth.json` there, so a Google
re-consent made since 2.6b (in the store only) needs the owner's reconnect.
**Rolling back past 2.6a** (code that never reads the store): a Connect made
since 2.6b lives only in `secrets.json`, so its line must take effect in
`.env.local` first. `node scripts/secrets.mjs export-env
../report-viewer-backups/.env.secrets-export.local --state-dir <live .logs>`,
then per needed name REPLACE the first `NAME=` line of `.env.local` (through
its symlink, at 0600; append only when there is none, after making sure the
file ends in a newline): the loader keeps a file's first line of a name, so a
line appended after a blank `NAME=` (a copy of a pre-2.3c `.env.example` has
those) is shadowed, and one appended to a file with no trailing newline joins
its last line.
Check by parsing `.env.local` with `parseEnvText` (first line wins) and
comparing each name with the export in-process, printing match yes/no only
(a `grep -c` passes on a shadowed line), then delete the export. A runner step
under the ship lock (the plan's runner note); no value is ever printed. Leave
`secrets.json` in place either way.

## Invariants

- Never print, log or card a credential value: the `[secrets]` lines,
  `status()`, every store error, the CLI (bar `--stdout-fd`'s fd) and
  `credentialEnv`'s serializations carry names and sources only.
- Nothing is written at `config.js` load: building the store reads nothing,
  the file loads lazily and read-only, and the only writes are `commitBoot()`'s
  (quarantine, import), `set`/`setMany`/`unset`'s and `scrubCopies`' (a copy
  only, never `secrets.json`), after the instance lock (the CLI's under
  `secrets.json.lock` alone).
- A credential is written only through `set`/`setMany`/`unset` (the lock, the
  re-read, the 409 rule): never an env file, and never `secrets.json` by hand
  while a server runs. `config/secrets.js` writes through `writeAtomicJson`
  (no `renameSync`: `probe-atomic-json`).
- Never call `createSecretStore` in `server.js`: only `config.js` saw the
  launched env before its scrub, so use its `SECRETS` (and `probe-state-dir`'s
  order check takes the first `\bcreate\w*Store\(` in `server.js` for the first
  store, which must come after the lock).
- A new credential is a `secret: true` row with `fileModes: PRIMARY_ONLY`; its
  spellings leave `process.env` and every child env with no list to edit
  (`credentialSpellings`, `childEnv`), and it is read through `SECRETS`.

## Verification gates

Run the row for what you touched, nothing more. This table is the authoritative gate list for these files; the rows every area shares (lint, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `config/secrets.js` (the layers, the writes, the lock), the scrub, `SECRETS` or `commitBoot` in `config.js`, a credential read (`credentialEnv`, `SECRETS.get`) | `probe-secret-store` (unit tier) + `probe-config-env` + `probe-config-schema` (unit tier) — PLUS the touched integration's row ([slack](slack.md#verification-gates), [slack-relay](slack-relay.md#verification-gates), [integrations](integrations.md#verification-gates)); a write or `credentialOverriddenMessage`: + the Connect row below | ~3s + ~3s + ~1s |
| `DISCONNECT_KEYS`, `disconnectPlan` or `scrubCopies` in `config/secrets.js` | the row above + `scripts/probe-notif-all.sh disconnect` (the route end to end; its row in [integrations](integrations.md#verification-gates)) | ~15s |
| `scripts/secrets.mjs` | `probe-state-cli` (unit tier: `status`'s lines and `--json`, `--mode dev`, the state-dir resolution, usage errors, no value printed; `set` from stdin (exit 2/3, the lock, the newer/corrupt refusals), `unset`, both refused while the import is pending, `--update-existing-env-line` (in place, symlink, CRLF, mode, never added) and `set`/`unset --check`, `get --field`/`--stdout-fd 3` only, `export-env` at 0600, never overwriting, refused for a non-`.env.<name>.local` name and inside the checkout (a symlink, another letter case) or any git work tree); `set`/`unset`/`get`'s flags: + `probe-slack-relay-script` (the relay script's calls) | ~28s + ~25s |
| the Connect routes, the OAuth callback and `loadGmailTokens`/`forgetGmailTokens` (Gmail's: `plugins/google/server/index.js`) | the Connect row in [integrations](integrations.md#verification-gates): `scripts/probe-notif-all.sh secrets-connect slack-recovery slack-identity-recovery` + `npm run probe:slack`; Gmail's add `probe-google-routes` | ~40s + ~3 min |
