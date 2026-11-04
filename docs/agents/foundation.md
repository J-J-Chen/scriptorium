# Foundation — config, persistence, boot, restart & shutdown — agent guide

This doc covers the process foundation: the `config.js` env bootstrap and the
child env (`config/child-env.js`), the `atomic-json.js`, `env-file.js` and `http-resilient.js`
primitives (the `http-trust.js` trust wall: [api-auth](api-auth.md)), `server.js`'s drained
shutdown and the error policy, the `boot-timing.js` marks, the asset
fingerprint, `scripts/`, and how to run and restart the live, dev and isolated
servers (including the `.env.local` policy). Hard rules, the worktree/git
workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Config and persistence primitives

### `config.js`

The bootstrap. **server.js's FIRST import**
(`import "./config.js"`); loads `.env.local`/`.env` as a module-evaluation side
effect BEFORE any sibling module evaluates, so every flag can live in `.env.local`
and reach module-level readers through the loader (`readRow`, `envWithRows`,
`config.js`'s constants); no file value enters `process.env`. An already-set env var (even
`""`) always wins. Probe seam: `REPORT_VIEWER_ENV_FILES` (`:`-separated, probe-only).
Its paths hang off `ROOT_DIR` = `REPO_ROOT` (`config/paths.js`: the nearest
directory up with `package.json` and `server.js`, else a throw the preflight reports).

**The `SCRIPTORIUM_` alias layer (1.1, D1).**
`SCRIPTORIUM_X` is the canonical spelling of every knob and `REPORT_VIEWER_X`
its deprecated alias, in the shell and in env files alike; new names exist only
as `SCRIPTORIUM_X`. Nothing folds them since 2.12 (phase 1's `foldEnvAliases`
and `readEnv` are gone): `process.env` keeps both as launched; the loader
resolves each row:
- `resolveConfig` tries the canonical spelling first (so
  `SCRIPTORIUM_ENV_FILES` works). An equal pair is fine; a differing pair throws
  when `X` is in `ENV_ALIAS_ISOLATION_KEYS` (`STATE_DIR DEV_ALLOW_UPSTREAM
  LEAK_SWEEP WHATSAPP MODE WORKTREES_ROOT BIN_DIR_OVERRIDE ENV_FILES
  TEST_ASSUME_CLONE`: fail closed, the server does not boot) and otherwise the canonical value wins
  with a `conflict` diagnostic. Both name keys, never values. `ENV` (`envView`)
  holds each row under its internal `REPORT_VIEWER_` name; `launchedText(env,
  X)` reads a launched env, canonical first. A bare `SCRIPTORIUM_` is an
  ordinary name.
- `loadLocalEnvFiles` maps a `SCRIPTORIUM_X` line to `REPORT_VIEWER_X` and skips
  a key when the env already has either spelling (a shell value in either
  spelling beats a file line in either). Each file is parsed whole first: a
  file that sets both spellings follows the same rule (an isolation conflict
  throws naming the file and both keys before that file fills anything). It
  returns the internal names it filled, into `config.js`'s `FILE_ENV`.
- New code reads a row (`readRow`/`readRowText`, or a leaf reader's default
  `env = envWithRows(keys)`: `rawEnv()` with those rows as `config.js` resolved
  them, under internal names), never `process.env` (2.12's eslint rule) nor
  `env.SCRIPTORIUM_X` (`probe-config-env` fails a server module that reads it,
  destructuring included). Each name's schema row documents it in
  `docs/reference/environment.md` (`probe-env-example`).

**Instance mode (1.3; structural since 2.11).** `INSTANCE_MODE` is `primary`,
`dev` or `probe`, `INSTANCE_MODE_SOURCE` `env`, `inferred` or `invalid`,
`INSTANCE_MODE_REASON` says why (a key, never a value), and
`IS_PRIMARY_INSTANCE` is `mode === "primary"` (pure `resolveInstanceMode`).
`SCRIPTORIUM_MODE` sets it: shell env only (the plist; `dev.sh` pins `dev`,
probe-lib `probe`). Unset or `""`, the checkout decides: a linked git worktree
(`.git` is a file) is `dev`, anything else `primary` (a probe's
`SCRIPTORIUM_TEST_ASSUME_CLONE=1`: a clone). Any other value
runs as `dev`, source `invalid`, with one `[config]` warning: fail closed,
never a crash loop under KeepAlive. An env file's MODE is never read (2.3b,
`file-forbidden`; a file's `primary` is `invalid`). Only the primary reaches
live state:
- every live-instance check in `config.js` takes `IS_PRIMARY_INSTANCE` (the 0.8
  opt-ins' one-way OFF wall, the agent-search seam);
- the upstream guard (`config/upstream.js`; `config.js` `upstreamAllowed`):
  the primary reaches any URL, a dev instance only with its shell's
  `SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1` (`dev.sh`'s `DEV_SLACK_SOCKET=1`), else
  loopback, a probe loopback only. `UPSTREAM_GUARDS` holds each integration's
  URL rows (unset = the real upstream) and keys: at boot `server.js` suppresses
  a refused one's held keys (`upstream-refused`, one `disabled for isolated
  state` warning with the fix) and its Connect answers 403 `upstream-refused`
  ([slack.md](slack.md#the-isolation-wall));
- credential and `integrations.*` rows read env-file lines on the primary only
  (`fileModes`; a refused line is one aggregated info line);
- the leak sweep's default (`leakSweepDefault`): primary only; invalid, the
  default state dir ([process-hygiene.md](process-hygiene.md)).

`server.js` logs `[boot] instance mode=<m> source=<s> port=<p>` right after
the import check (an info line `probe-ptyhost-restore` exempts, not a
`bootMark`) and serves `/api/config` `instance: {mode, source, reason}`, stable
across boots, so NOT in `PER_BOOT_CONFIG_FIELDS` (nor are `platform`:
[platform.md](platform.md); `integrations`/`firstRun`:
[settings](settings.md); `terminalScrollback`; `autoReload`, 5.9). The page shows it only on a
dev instance, as the top bar's `#instanceBadge` pill (`dev :<port>`, or
`isolated` when inferred; the title gives the reason, what is off, the sweep
read from `features.leakSweep`, the fix):
`public/js/core/instance-badge.js`, gate `npm run gate:fe` (smoke G7).

**`INSTANCE_ENV`.** THIS instance's keys are read once into
the frozen `INSTANCE_ENV`: `{MODE, SERVICE_LABEL,
DEFAULT_PROJECT_DIR}`, MODE from the process layer only (`launchedText`),
SERVICE_LABEL (1.5: the launchd label the scripts and Restart manage;
`parseServiceLabel`, else `local.scriptorium`) and DEFAULT_PROJECT_DIR (1.6)
from the shell or an env file (`PRE_ENV`, the loader's first pass). Then
`scrubProcessEnv(instanceEnvSpellings())` deletes both spellings from `process.env`, before any other module evaluates. No child
(`childEnv`, below, or an implicit inherit) gets a key that claims this
instance's identity, but `self` (the Restart preflight's) keeps them; consumers read
`INSTANCE_ENV`, never `process.env`. A child that is itself an instance gets
its own override (the Requests boot-health server: `SCRIPTORIUM_MODE=probe`).

It also **exports the foundation constants** read at boot (`PORT`, `STATE_DIR`,
`INSTANCE_*`, `CAPS` ([platform.md](platform.md)), `FILE_ROOTS`, `WORKSPACES_*`,
`REPORTS_*`, `TERMINAL_*`, `PTYHOST_*`, `MIRROR_*`, `NOTIF_*`, `LEAK_*`, the shim
paths, the default-off rules, …), so modules import them, never re-reading env.
`assertPathAllowed`, `assertFilePathAllowed`, `resolveWorkspaceHomeDir` and
`NOTIF_DND_POLICY_EPOCH` stay in `server.js`.

**`config/`** (2.3a, 2.3b): typed rows (`schema.js`), the pure
`resolveConfig` (`load.js`), `rawEnv`, the `readRow*` readers, `envWithRows`, `readRawFlag` (`env.js`), the default state
dir (`paths.js`), the child env (`child-env.js`, 2.4a: below), the budget
preset (`budgets.js`, `BUDGETS`, `legacyDefault`: [settings](settings.md#the-budget-preset-513));
`settings.js`/`file-lock.js`: [settings](settings.md). `config.js` resolves the
env as launched (so a diagnostic names the spelling set) and the env files as
written; the mode comes from the process layer; under both, `settings.json` (2.9b,
read-only: [settings](settings.md#what-reads-a-setting-29b)). Its constants read `envView`
(phase 1's folded `process.env` shape), so the `(env, live)` rules hold (a row
both layers set under different names takes the process value). No file value
enters `process.env` (2.12): `config.js` touches it only through `env.js`
(`launchedEnv`, `scrubProcessEnv` of credentials and instance names,
`captureRawEnv`). Boot logs `[config] <level>
<code> <key> source=<s>`; the file layer's warnings raise one
`config-diagnostics` card. `scripts/config-gen.mjs`: `npm run config:gen`
regenerates the two env docs (2.3c, below); read-only, names only:
`--precheck`, `--child-env-diff`, `--rename-hints`.
`server.js` reads its knobs with `readRow` (2.5a; the Slack area 2.5b), except
the spawn envs (`childEnv`, 2.4a). `featureReport`'s reasons read `readRowText` (each
flag's input; a refused value reads as unset) or say `settings`
(`readRowSource`), except Cursor hooks: `CURSOR_HOOKS_ENV` (`cursorHooksEnv()`),
as `cursor-hooks.js`'s merge reads it.

**The child env (2.4a).** Every spawn that passes an env
builds it with `config/child-env.js` `childEnv(overrides, {purpose})` (no
`config.js` import: `config.js` installs its file layer).
Base: `rawEnv()` (the env as launched, both spellings, less the credentials). Stripped: every app-owned row's names (aliases,
twins, `exportAs`: `PORT`, `REPORTS_DIR`), every prefixed name, every secret
row's and, under `npm run`, npm's residue (`npm_*`, `INIT_CWD`, `NODE`,
`COLOR`, its PATH prepends: `scrubNpmPath`). An `external` row or a name no row
claims passes unless secret; `ALWAYS_PASS` (`HOME SHELL USER LOGNAME TMPDIR
PATH CODEX_HOME CLAUDE_CONFIG_DIR`) always passes. Then `terminal.passEnv`
(`SCRIPTORIUM_TERMINAL_PASS_ENV`, comma list) adds each name from the base,
else an env file, else settings, skipping a credential or instance name (an
isolation, shell-env-only or `instance.*` row) with one `invalid` `[config]`
diagnostic; then the rows whose `passTo` names the purpose (the four `tools.*`
dirs: `tool`); then `overrides`. Purposes (any other throws): `terminal`
(`terminalEnv`, both hosts), `agent-run` (a Requests run), `server-boot` (its
boot-health server), `git` (`pr-review-checkout.js`), `tool` (`CAPS`'
`shellEnv`, the platform adapter, the usage read, the pr-reviews plugin, the
helpers' default `env`), `self` (`rawEnv()` plus overrides: the Restart
route's `env`, from `server.js`; `restart-preflight.js` stays built-ins-only). A spawn with no `env` option inherits `process.env` (no env-file value since 2.12). `TERMINAL_PATH` is the server's PATH minus npm's
prepends, behind the bin dir and `/opt/homebrew/bin:/usr/local/bin`; the same
PATH resolves the agent binaries (agents.md "Which binary the shims run", with
the `REPORT_VIEWER_AGENT_SEARCH_DIRS` seam). `--child-env-diff`'s `passed` is
`childEnv`'s (purpose terminal); an external name no child gets exits 1.
`.env.local` is app config, never shell env.

**Connect writes `STATE_DIR/secrets.json`** (2.6b, [secrets](secrets.md)),
never an env file: `ENV_LOCAL_FILE`, `SLACK_ENV_FILE` and their files are gone
(the two seams' names are `removed` schema rows), so a dev or probe Connect
stays in its own state dir. On the primary only, the boot still chmods the
real file behind the checkout's `.env.local` to 0600 (terminal-backend).

### `atomic-json.js`

THE temp+rename persistence primitive. Every JSON/text state
file goes through it (`writeAtomicJson`/`writeAtomicText`: `<target>.<pid>.tmp` →
rename, symlink-safe via `resolveWriteTarget`, `0o600` by default on the tmp and
the destination via `chmodPrivate` (an explicit `mode` wins: viewer-bin's 0755
shims and 0644 data files), RETHROWS on failure) plus `quarantineCorruptFile` (readers move an unparseable
file to `<file>.corrupt-<ts>` and boot on defaults; [`state-files.js`](state-files.md) calls it) and `createDebouncedSaver`
(coalesced save-with-retry + `flush()`). NOT for ptyhost transcripts (the daemon is their sole writer).

`createDebouncedSaver({ save, debounceMs })` contract: `save` is a synchronous
`(): boolean` that must not throw. It runs from a bare `setTimeout` (a throw
there is a fatal uncaughtException: errors.js), and `writeAtomicJson` RETHROWS, so wrap the
write and return `false` on failure; a `false` return re-arms the retry
(`flush()` returns `{ ok }`). State files live under `STATE_DIR` (`config.js`),
never a fixed path. Load/quarantine/mkdir run in a `createX()` factory that
`server.js` calls after its imports, never at module evaluation (that would be
a load-time write under `--import-check`). `SECRETS` is built at `config.js`
load but writes only in `commitBoot()` and its `set`/`setMany`/`unset`
([secrets](secrets.md)).

A guard keeps new hand-rolled writers out: `probe-atomic-json` fails when a
server module outside its allowlist calls `renameSync`. The allowlist and its
reasons: `atomic-json.js` (the primitive), `ptyhost.js` (pid file, transcript
trim: their sole writer), `ptyhost-client.js`, `core/log-rotate.js` (log rotation),
`agent-activity.js` (signal-spool promotion), `cursor-hooks.js` (the user's own
file), `terminal-host.js` (the socket alias's symlink swap),
`transcript-lib.js` (5.14's at-rest trim), the requests plugin's `requests.js`
(5.15's run-log rotation).

### `env-file.js`

`formatEnvLine(key, value)`, the one formatter of a `KEY=value`
env-file line: `scripts/secrets.mjs export-env` writes the rollback env file
with it. (Its `upsertEnvFileValue`, the Connect forms' writer, went in 2.6b.)
A value with CR, LF or NUL throws an error with `status: 400`; a value with
`#`, whitespace or a leading/trailing quote is written double-quoted, which
`loadLocalEnvFiles` reads back identically (one surrounding quote pair is
stripped, the inside kept verbatim). Import-free.

### `http-resilient.js`

The resilient-fetch primitive (`fetchResilient`
wraps global `fetch` with a longer timeout + one retry for IDEMPOTENT reads;
`readResilientJson` consumes the body + fires the response's abort disposer).
Import-free leaf.

### The file sandbox and the app CSP

The app's origin can type into a shell, so nothing served from it may run
foreign script, and the file routes may not read secrets.
- **`assertFilePathAllowed`** (`server.js`, used by `/api/files/list` and
  `/api/files/content` only): an absolute `path` (a relative one is 400), the
  lexical `assertPathAllowed` check, then the realpath of the target (or of
  its nearest existing ancestor) against the roots in both forms, taken once
  at boot, so a symlinked root keeps working and a symlink out of the roots is
  403. A denylist, checked on both paths, answers 403 `This file is private.`:
  `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/Library/Keychains`,
  `~/.netrc`, `~/.codex/auth.json`, `~/.claude.json`,
  `~/.claude/.credentials.json`; the checkout's `.env`/`.env.local`; in
  `STATE_DIR`, `transcripts/`, `ptyhost/`, `gmail-oauth.json`,
  `claude-accounts.json`, `slack-message-media-salt`, `secrets.json`,
  `api-token.json`/`.header`, `api-launch.json`,
  `backups/` and any `*.env.local`, `*.corrupt-*` or `secrets.json.*` (its
  lock, a write's temp file); in `claude-logins/<profile>/`, only `.claude.json`,
  `.credentials*`, `backups/`, `session-env/`, `shell-snapshots/` (memory and
  plan `.md` files stay readable); and project dotenv files under every root
  (`.env`, `.env.local`, `.env.*.local`; `.env.example` and the like stay).
  The routes answer with the lexical path.
- **`/api/files/*` headers:** `nosniff` on every answer. Markdown/text keep
  their type with `Content-Security-Policy: sandbox; default-src 'none'`. An
  SVG is inline only when `Sec-Fetch-Dest: image` (sandboxed, inline styles
  allowed) and an attachment otherwise; a PDF gets `frame-ancestors 'self'`
  with no sandbox (Chrome's viewer breaks under one); a binary file is always
  an attachment, sandboxed (an RFC 5987 `filename*` carries any name).
- **The app shell** (`index.html` from the `public/` static mount):
  `X-Frame-Options: SAMEORIGIN` and the enforced (0.15)
  `Content-Security-Policy` from `appShellCsp` in `http-trust.js`:
  `script-src 'self'` plus the sha256 of each inline script, computed per
  response and cached by mtime (`public/` goes live on reload, so a boot-time
  hash would go stale), `connect-src 'self' ws://<Host>`, `frame-src` open to
  http/https/data/blob for the tool frame, `frame-ancestors 'self'`,
  `report-uri /api/csp-report`. `SCRIPTORIUM_CSP=report-only` (`config.js`
  `APP_CSP_REPORT_ONLY`, env file allowed; probe-lib blanks it) sends it
  Report-Only.
- **`POST /api/csp-report`** takes `application/csp-report` and
  `application/reports+json` (8 KB, route-local parser) and always answers
  204. `cspViolations` (`http-trust.js`) reduces a report to `(directive,
  blocked)`, where blocked is an origin, a scheme or a keyword, never a path
  or query; one `[csp] violation <directive> blocked=<origin>` line per pair
  per boot, capped at 100, no state file. A missed source breaks only its load.

## Boot, restart and shutdown

### `server.js` — signals and the drained shutdown

Express + `ws`. Serves `public/`, the file-content/picker API,
and the terminal backend (WebSocket per terminal). SIGTERM/SIGINT run ONE
drained exit (`shutdown()`; the OTHER signal mid-drain is a no-op, while a repeat
of the same one falls back to Node's default and kills at once — the escape hatch
for a hung shutdown), with every teardown
step best-effort (`shutdownStep`: a throw that escaped would reach the error
policy mid-drain, whose hard exit flushes but skips the drain, the
`[shutdown] exit=` line and the lock release).

From the signal on, `server.close()`
refuses new connections and destroys idle kept-alive sockets, so most requests
never arrive; one that does (an unused preconnected socket) gets `503` +
`Connection: close`, an SSE request is cut, and WS upgrades and terminal input
are refused. The idempotent workspace store commands (`POST /api/workspaces/
{update,add-item,remove-item,rename-item,reorder-items,reorder}`; not
create/duplicate, which mint a new id + dir per call) are exempt, best effort:
the store applies them after its own
shutdown and the final flush persists them. Nothing relies on that:
`POST /api/terminals` attaches the new terminal's workspace item itself,
before its 201 and with no event-loop turn after the registration, so the
FE's follow-up add-item (refused once a restart began) cannot strand it.

Every WebSocket then closes with 1012 (Service Restart; never 1013, which
terminals.js reports as "input not sent", nor 4001, the output-backlog close)
and reason `server restart <BOOT_ID>`; the stores' `ready`/`shutdown` frames
and the terminal `ready` frame carry `bootId` too, for the browser's restart
detector (`public/js/core/server-restart.js`).
Both SSE streams end and reconnect via their `retry:`. In-flight mutations drain
to their answer. A
ptyhost create caught between spawn and registration is aborted. The exit
awaits the plugins' `onStop`s (the requests quiesce: in-flight root git
steps; Slack's Wake refresh and answer runner) and up to 300ms of
queued OS alerts, then flushes every store again. A ref'd 1500ms cap backs the
whole drain; with nothing in flight it takes tens of ms.

The last line is
`[shutdown] exit=closed|cap signal= at= elapsedMs= stragglers= spawnsAborted=
inputDropped=` (+ ` reason=` and exit 1 when the error policy ended it); the next boot's `[boot]` marks follow (`boot-timing.js`).
`REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS` / `_TEST_CREATE_HOLD_MS` are the probe
seams.

Start, stop and flush order is one table, `server.js`'s `lifecycle.register`
calls (`src/server/core/lifecycle.js`): `startAll` ascends in the listen
callback, `stopAll`/`flushAll` descend in `runShutdown`/`flushStoresForExit`.
`order` is a number or `{start, stop, flush}`; duplicates throw; a failing step
is logged and the rest run, so a step that must not run after another failed
shares its entry (task store: recovery, then start). The backstop (`flushPendingSavers`)
flushes any saver still pending, logging `backstop flushed <label>`
(unregistered) or `backstop retried` (its flush failed); a normal shutdown
logs neither. `every(name, ms, fn)` timers are unref'd, timed and cleared first
by `stopAll`; `timers()` lists them for `/api/diagnostics`. A failure is logged
and counted unless `isFatal` (an `InvariantError`) rethrows it.

### The state dir and the instance lock (`instance-lock.js`)

With no `SCRIPTORIUM_STATE_DIR`, `config.js` `resolveDefaultStateDir` picks it
(1.4; `STATE_DIR_REASON`, logged once the lock is held as
`[boot] state dir=<d> (<reason>) env files=<present>`): `<root>/.logs` when it
already holds state (`legacy-state`: `workspaces.json*`, `terminals.json*`,
`ptyhost/`, `transcripts/` or `server.lock`) or the checkout is a linked
worktree (`worktree`: `.git` is a file); else (`default`) macOS
`~/Library/Application Support/scriptorium`, elsewhere
`${XDG_STATE_HOME:-~/.local/state}/scriptorium`, so re-cloning or `git clean
-fdx` never takes state with it. The owner's root, worktrees, `dev.sh` and
probes resolve as before; `IS_DEFAULT_STATE_DIR` compares with this default.

Every fresh clone shares that default, so `server.js` takes
`<STATE_DIR>/server.lock` right after the import check, before any store loads
(`acquireInstanceLock`, synchronous; creates a missing state dir 0700). It holds
`{pid, port, root, mode, bootId, startedAt}` (+ Linux `startTicks`,
`kernelBootId`) and skips `atomic-json.js`: a temp+rename would replace a live
holder's lock, so a temp sibling is hard-linked into place (EEXIST: held).
Stale: a dead pid, one now running no `server.js`, or one that started at
another time (Linux: `/proc` start ticks and boot id, immune to clock steps;
else `ps` lstart within 5 s); a `ps` that cannot tell keeps the holder. A stale
lock is unlinked under a `server.lock.takeover` guard (created the same way,
holding the boot's record) that re-checks inode and text, so racing boots never
drop a fresh one; a guard is cleared only when its boot is dead, never for age,
and a live one counts as the holder. A live holder with this root and port
whose `shutdown()` has begun (it writes `server.lock.releasing`, its pid and
`startedAt`: a restart's drain) is polled for `LOCK_WAIT_MS` (default 15000,
monotonic; probes pin 0); any other, this instance still running included (a
manual `node server.js` in the live root must not take over at the next
restart), refuses at once: `[instance-lock] refused: state dir <d> is
held by pid <N> (port <p>, root <r>, mode <m>); stop it or set
SCRIPTORIUM_STATE_DIR`, exit 1 (probe-lib's `probeDeathCause` reads it).
`shutdown()` releases it after its final flush, a sync `exit` listener on any
other exit, only while it names this pid and `startedAt`; a SIGKILL's lock
self-heals. A non-file `server.lock` is an error. ptyhost daemons never take it.

### `boot-timing.js`

Restart timing marks for `launchd.out.log` (log-only, import-free leaf):
`bootMark`, `bootMarkOnce` and `watchBootSettle`, what each writes, the marks and
their fields: [docs/reference/boot-timing-marks.md](../reference/boot-timing-marks.md).

### `src/server/core/logger.js` and `redact.js` (4.9)

`createLogger(tag)`: one line per call, `<ISO ts> <LEVEL> [tag] message`,
console-formatted, redacted (`redactLog`: token shapes and secret slots, never
SHAs, emails or `k=v` report pairs), written through `console.*` at the call
(info to stdout, warn/error to stderr). A message opening with its own `[tag]`
keeps it. `raw`/`rawWarn` write a protocol line unchanged (listen, `[boot]`,
`[config]`, `[features]`, `[plugins] on=`, `[csp]`, `[trust]`: parsed from
column 0). `logging.level` (shell or settings; probe-lib blanks it) is set by
`configureLogging` after the import check. `ptyhost.js` keeps its own log.

### `src/server/core/errors.js` — the error policy (4.10, D14)

`installProcessHandlers` runs after `createLifecycle`. An
`unhandledRejection` once listening (one macrotask after the listen callback:
Node delivers rejections only after the tick queue drains) is logged (`ERROR
[process] unhandledRejection (the server continues): <stack>`) and counted.
One before that, an `uncaughtException`, or an
`InvariantError` on either channel is fatal: the drained `shutdown()` with
exit code 1 and `reason=boot-rejection|uncaught-exception|invariant`; launchd's
KeepAlive restarts it. A fatal error during a drain, or a throwing shutdown,
flushes the stores and exits 1 at once. `swallow(tag, err, {level, context})`
is a deliberate catch, logged (debug by default) and counted by tag
(plugins: from `plugin-sdk.js`). A bare `catch {}` takes a reason comment or
`swallow`. `errorCounters()` is `/api/diagnostics`' `errors`.
`src/server/test-seams/process.js`: `POST /api/_test/process/reject` and
`/invariant` (`{"via":"reject"}`; JSON only), mounted only on a probe instance
with `SCRIPTORIUM_TEST_PROCESS_SEAMS=1`; `_TEST_PROCESS_BOOT_REJECT=1` also
rejects at load (both process env only).

### `src/server/core/retention.js` (5.14)

Storage and retention ([operations](../operations.md#storage-and-retention)):
providers (`register`/`unregister`; terminals:
[`src/server/terminals/`](terminal-backend.md#server-modules); others:
[state-files](state-files.md#retention)), category bytes (lstat, no symlink),
a pass once the restore settles (lifecycle `retention`, start 180, stop 210;
past 10 min only lists), then daily. `retentionPolicy`: `report` never acts;
`enforce` acts once armed (a mode line, rule `empty`, or Apply now). Never a
card.

### `src/server/core/log-rotate.js` (4.11)

Copy-truncates the service log (never a pipe): lifecycle
start 190, stop 220, timer `logs.rotate`; [operations](../operations.md#log-rotation);
contract: header.

### `src/server/core/build-info.js` (5.8)

`readBuildInfo`, called once in `server.js` after the import check: `/api/config`
`build` `{version, sha, dirty}` (per-boot), `/api/diagnostics`' build and the
`[boot] build` mark; contract: header.

### `src/server/http/` (4.6)

`upgrade-router.js`: [api-auth](api-auth.md#the-upgrade-router);
`route.js`, `route-table.js` (4.5a): [api-auth](api-auth.md#the-http-kit);
`ws-channel.js`: [notifications](notifications.md#transport-and-fe);
`events-socket.js` (5.18; topics and protocol in its header):
`/api/events/socket`. Plugin topics (5.19) are their ids
([plugins](plugins.md#ctx)); a publishing module's gate row names
`probe-events-socket` (`probe-agent-docs`).

`static.js` (4.34): the static mounts' caching. `public/`, `/shared`,
`/plugins/<id>/…` and `/vendor/*` answer `Cache-Control: no-cache` with
express.static's weak ETag and Last-Modified (`revalidateHeaders`): a merge
is live on the next reload, and an unchanged file answers 304. A history or
restored-tab load (navigation type `back_forward`) skips revalidation, so the
top of index.html's inline script stops it and reloads (else a stale core
meets a fresh plugin client). Never `immutable`: a
vendor URL carries no version. send() sets these headers before its freshness
check, so a 304 keeps the app shell's cookie, X-Frame-Options and CSP. A
request with `Cache-Control: no-cache` (fetch() adds it beside If-None-Match)
always gets the full body. `vendorStatic({root, files})` serves only a
`FE_VENDOR_MOUNTS` row's `files` and each one's `.map` sibling when the
package ships it; anything else under the mount is a no-store 404.

### `asset-fingerprint.js`

`assetVersion` on `/api/config` (taken once at boot,
before listen, ~2ms): a hash of path/size/mtime for every `public/`+`shared/`
file, plus each
vendored package's version. `FE_VENDOR_MOUNTS` is THE `/vendor/*` table;
server.js mounts exactly those, each narrowed to its row's `files` (the
files the FE loads; `probe-restart-reload` checks both ways), so the
fingerprint cannot miss one. Fail-open:
an unreadable entry gives a random `u…` value (it matches nothing, so the page
reloads). The Restart button (`public/js/core/restart-reload.js`) reloads
after a restart only when a config field outside its `PER_BOOT_CONFIG_FIELDS`
(`bootId`, `build`) differs from the page-load pin (root CLAUDE.md's invariant), and only the page that
clicked it. After any other restart every tab compares the same way and offers
the reload in its update banner (5.9: `public/js/update-banner.js`,
[public/js/CLAUDE.md](../../public/js/CLAUDE.md)). A probe server off the default
state dir mixes `SCRIPTORIUM_TEST_ASSET_SALT` into the hash (`server.js`
`ASSET_SALT_PROBE`; 5.9), so a restart of an unchanged tree reads as a new build.

## Scripts

`scripts/source-globs.mjs` is the one list of where source lives: `npm run lint`
lints its FE globs (browser globals), `npm run lint:server` its server, shim
(`.cjs`) and script globs (`eslint.config.js` imports the lists), and
`probe-env-example`, `probe-agent-docs`, `probe-server-layering`,
`deexport-internal`, A14 (`mirror-tripwire.mjs`) and the `config-schema`,
`atomic-json` and `config-env` source checks scan them. `npm run test:unit`
fails on a source file no list covers.

### Lint (4.2)

`eslint.config.js` runs, in every block, ESLint's recommended set
(`RECOMMENDED`: after an ESLint bump, `node scripts/gen-eslint-recommended.mjs
--write`; gate-coverage (g) fails until then), `no-empty` (catches too),
`prefer-const`, `no-unused-vars`, `complexity` ≤ 25 and functions ≤ 150
lines; the Node server block adds `no-console` and the fs naming (`node:fs` is
`fsSync`, `node:fs/promises` is `fs`). Older offenders sit in
`eslint-suppressions.json`, which ESLint reads from its cwd and fails on an
entry nothing needs: a fix prunes it (`npx eslint --prune-suppressions` over
the lint globs) in the same commit. A new offender is fixed, or disabled on its
line with `-- <reason>` for a rule outside the suppressed ones.
`probe-lint-ratchet` holds them against `git merge-base HEAD main`: no total
or file's count of their suppressions, `eslint-disable` lines and `/* eslint
<rule>: */` configs may grow (renames carry over), and an entry names one of
them and a file that exists or is export-ignored; a rule new to the list
(4.5a, 4.31c) establishes. An exception is a
`scripts/fixtures/lint-ratchet-allow.json` entry its `until` increment deletes.

### `scripts/`

The service scripts (`{server,start,stop,service,update}.sh`,
`{service,update}-env.mjs`): [service](service.md). Also `dev.sh`
(isolated dev server), `wt.sh` (worktrees), the `probe-*.mjs` probes with
their manifest `test/probes.json` and runner `probe-run.mjs` (below), plus
`deexport-internal.mjs` (FE export gate), `coverage.sh` (process-hygiene "CI") and
`live-snapshot.mjs` (an instance's stable config, GETs only;
`--diff <a> <b> --allow k,k`: proof a restart changed nothing).
`doctor.mjs` (`npm run doctor`, 1.15a; `--json`, `--paths`) reports the
install read-only, then the capability table ([platform.md](platform.md)); only
a FAIL row (win32, Node outside engines, no git or zsh) exits 1. `purge.sh`
(5.16, logic in `purge.mjs`) uninstalls: [operations](../operations.md#uninstall).

Every probe has one `test/probes.json` line (a plugin's: its manifest's
`probes`): a tier (its `tiers` says each; `npm test` runs `unit`) and, as
needed, `needs` (unmet: a SKIP row),
`group` (`notif`, `slack`, `workspaces`, `plugins`), `terminalSuite`,
`timeoutSec`, `serialSec` (first under `PROBE_JOBS`), `tierReason`, `owner` (3.18).
`probe-run.mjs` runs a selection (`--tier`, `--suite terminal`, `--group`,
names; `--list`, `--junit`, `--node-test`, `--bail`); its header is the
contract (exits 0/1/2, 77 = SKIP). The six `probe-*.sh` runners wrap it; `npm
run test:integration` (`:terminal`, `:browser`, `:all`), `npm run probes:list`.
node:test files (5.5) run as `node-test-unit` and `node-test-integration`
(`node --test` on the quoted globs `test/{unit,integration}/**/*.test.mjs`);
`test/helpers/probe-server.mjs` boots a suite's server.

CI (`.github/workflows/`: `ci.yml` on every change, `nightly.yml`) is
[process-hygiene.md](process-hygiene.md) "CI".

## Run / iterate

(Full text; the root [CLAUDE.md](../../CLAUDE.md) "Run and contribute" is the
summary, changed only for a rule every task needs. An install's runbook (live
label, ship, remote) is a `CLAUDE.local.md` beside it, read by Codex via
`AGENTS.override.md`.)

- **Live server**: the launchd label `.env.local`'s `SCRIPTORIUM_SERVICE_LABEL`
  names (plist edits: `scripts/service.sh reload`), on `:3777` by default.
  `public/*` is served no-cache (live on reload); server
  code needs **`scripts/server.sh restart`** (= `npm run restart`), which
  preflights the plist's checkout ([`restart-preflight.js`](service.md#restart-preflightjs)) and refuses to
  kickstart a tree that would die at load (a crash loop under KeepAlive); a raw
  `launchctl kickstart -k gui/$(id -u)/<label>` skips the check.

  A restart as open tabs and the stdout log see it:
  [service](service.md#what-a-restart-looks-like).
- **Isolated dev server** (use this for backend work): `scripts/dev.sh` runs
  node on `:3778` with state in `.dev-state/`, never the live server's
  terminal registry or sessions. Its header: each knob it passes in either
  spelling, the refusal when an isolation key's spellings differ, node exec'd
  with only the `SCRIPTORIUM_` spelling plus `SCRIPTORIUM_MODE=dev` and
  `DEV_ALLOW_UPSTREAM` pinned (empty unless opted in).
  The server's argv carries `--rv-dev-state-dir=<state dir>`, so tear a
  backgrounded one down with `pkill -f <checkout>/.dev-state` (the full path:
  other worktrees run dev servers too).
- **Fully isolated without `dev.sh`**: the raw `node server.js` line, in
  [docs/reference/isolated-server.md](../reference/isolated-server.md). Probes
  boot through probe-lib's `bootProbeServer` ([process-hygiene.md](process-hygiene.md)).
- **Dependencies and Node**: `wt.sh` symlinks the root `node_modules` into
  every worktree, so never `npm ci`/`npm install` through that link: it would
  empty the live server's install. A worktree that needs its own install
  takes `scripts/wt.sh own-deps <name>`: it removes the link only, runs
  `npm ci` there, and refuses a result that still resolves to the root's. A
  dependency change unlinks it, runs
  `npm install --package-lock-only`, relinks and passes
  `scripts/check-lock-additions.mjs --base main --allow <pkg>`; the live
  install changes only by a staged `npm ci` under the plist's node, a
  `node_modules` swap and a restart (`rl ship` does it when the lock changes;
  the preflight refuses a restart after a production lock change until then).
  `@xterm/*` moves only via `scripts/sync-xterm-from-vscode.mjs`
  ([terminal-backend](terminal-backend.md)), gated on the worktree's own
  `npm ci` (`wt.sh own-deps`; the link would test the old xterm). A major that moves a vendored
  file (`marked` 18) lands in three merges: add it beside (`"marked-next":
  "npm:marked@^18"`), switch its `FE_VENDOR_MOUNTS` row, drop the old, so
  `main` never names a file the live install lacks. The relay
  (`cloudflare/slack-relay`) has its own lock: `npm ci --prefix` it. `engines.node` is `>=22.13`
  (`node:sqlite` for `npm test`; puppeteer-core needs ≥ 22.12), and `.nvmrc`
  names 24.
- **`.env.local` sets every flag on the live server** (`config.js` above;
  credentials: the primary only, [secrets](secrets.md)). Its syntax, as
  `env-file.js` writes it: the reference's "How a value is read"
  (`config.js` `envFileValue`, mirrored by `slack-relay.sh` `file_value`).

  **Config rows (2.3c).** A name is a `config/schema.js` row: `key`, `env`
  (`SCRIPTORIUM_`; its `REPORT_VIEWER_` twin reads too), `type`, `default`,
  `scope`, `sources` (`ENV_ONLY`: shell or plist), `doc`, and the optional
  `load.js` `ROW_FIELDS` (`schemaProblems` refuses a bad row). Read:
  `readRow("key")`. `resolveConfig`: the process env beats `.env.local`, then
  `.env`, canonical spelling first; a set but empty value blocks the lower
  layers and takes the default (`emptyMeans` `value`: the type's empty value;
  `unset`: skipped); a refused value is `invalid`, the default. Then `npm run
  config:gen` rewrites `docs/reference/environment.md` and `.env.example`
  (each user or integration row an env file may set, commented out);
  `-- --check` and `probe-env-example` fail on drift.

  **New flags**: a flag that reaches
  state outside the app (another app's store or window, a real account, the
  Keychain, an outbound connection, other processes, the live daemons, the
  Mac's sleep) is `=1` opt-in on EVERY instance, the live one too: any other
  value is off. The live check (`IS_PRIMARY_INSTANCE`) may only add a
  requirement, never turn a flag on: an isolated
  instance's `=1` also needs its probe seam (a fixture, fake binary or
  loopback URL), and a host side effect (desktop opens, the sleep
  inhibitor) has no isolated arm. Write it as a pure `config.js` function of
  `(env, liveInstance, …injected facts)` like `slackDesktopOpenEnabled`
  (`platform` injected), export its constant beside it,
  read a new name's internal key off `env` (its schema row, then regenerate
  the reference), and pin its truth table in `probe-config-env` (`{}` off on
  both arms; `=1` on live, isolated only with the seam). The owner keeps a
  feature on with its `=1` plist line (either prefix); from 2.9b turn it off
  with `0` and a plist reload, or delete it, reload and PATCH `false` (409
  while it exists): [settings](settings.md#turning-a-flag-off).
  If it must never come from `.env.local`, its row is `ENV_ONLY`.

  **The shell-env-only rows** (`ENV_ONLY`; the root CLAUDE.md names the
  instance keys and why) go in the shell env or the plist, never
  `.env.local`. `childEnv` strips the plist's copies from every shell the
  live server starts, and `probe-config-env` asserts the checkout's
  `.env.local` sets no spelling of one (the list read from the schema).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table beats an inline "Gate:" above; the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| any root `*.js`, `src/` or `scripts/**/*.mjs` | `npm run lint:server` (the [Lint](#lint-42) rules, and 2.12's `process.env` ban outside `config/**` and `restart-preflight.js`; 0 errors on `main`) — PLUS the touched file's own row | ~4s |
| `eslint.config.js`, `eslint-suppressions.json`, `scripts/{source-globs,gen-eslint-recommended,probe-lint-ratchet}.mjs`, `scripts/fixtures/lint-ratchet-allow.json`, `test/unit/**`, the `lint`/`lint:server`/`test:unit` scripts in `package.json` | `npm run lint` + `npm run lint:server` + `npm run test:unit` + `bash scripts/probe-unit.sh plugin-layering server-layering config-schema lint-ratchet` ((q): the 2.12 ban's forms) | ~5s |
| `jsconfig.json`, a file that opens with `// @ts-check`, `scripts/probe-ts-ratchet.mjs`, the `typecheck` script | `npm run typecheck` (0 errors; checkJs is off, so it checks the pragma files) + `npm run test:unit` (`jsconfig`) + `probe-ts-ratchet` (unit; against the lint ratchet's base: keep a file's first-line `// @ts-check` (no later `@ts-nocheck`), renames followed, deleted files skipped; a new `src/server/{core,http}/` file carries it) | ~5s + ~3s |
| `config.js` | `probe-config-env` (env precedence and quoting, ESM-first ordering, the `.env.local` policy, the default-off flags and `leakSweepEnabled`, `ptyhostSockDir`, the agent binaries' `resolveExecutable`, the `SCRIPTORIUM_` alias layer, the instance mode (1.3) and the service label (1.5): its header lists each table) + the [secrets](secrets.md#verification-gates) row for the credential scrub + `probe-env-example` when you add an env name (`ptyhostSockDir`: terminal-backend's socket-path row; agent binaries: + agents.md's ↳ agent-binary row) | ~3s |
| `instance-lock.js`, `resolveDefaultStateDir`/`STATE_DIR_REASON`/`LOCK_WAIT_MS` in `config.js`, the lock's acquire/release in `server.js` | `probe-state-dir` (unit: the resolution matrix, `parseLockWaitMs`, the boot line; the lock against real holder processes: stale, recycled and torn locks, a refusing `ps`, racing boots, the guarded removal, the releasing mark, release of our own only; `server.js`'s acquire/refuse/release order) + `node scripts/probe-harness-lifecycle.mjs` (a real server holds it, refuses a second boot, releases on stop, self-heals after SIGKILL, marks it releasing on SIGTERM) + the `shutdown()` row + `PROBE_SPACED_STATE=1 scripts/probe-all.sh terminal-env signal-spool agent-resume` when the resolution changes | ~6s + ~60s |
| `.env.example`, `scripts/env-reference.mjs`, any `config/schema.js` row | `scripts/probe-unit.sh env-example` (after `npm run config:gen`) | ~1s |
| `config/**`, `scripts/config-gen.mjs` | `scripts/probe-unit.sh config-schema` (rows, wire set, precedence, grammar, diagnostics, `readRow`, each export vs its pre-2.3b expression, each 2.4b module read and 2.5a/2.5b `server.js` read vs its old one, config-gen); `config/paths.js`'s `REPO_ROOT` walk-up: + `npm run test:unit` (`repo-root.test.mjs`); `config/child-env.js`: its own row below; `config/budgets.js`: + the preset row in [settings](settings.md#verification-gates) | ~1s |
| `atomic-json.js` | `probe-atomic-json` (unit; the 0600 default, an explicit mode winning, the `renameSync` allowlist over every server module) — PLUS every store row that adopts it (in the owning topic doc's gate table) | ~0.5s |
| `env-file.js` | `scripts/probe-notif-all.sh secrets-connect` (its pure part: CR/LF/NUL refused with status 400, `#`/whitespace/`$`/quotes parse back through `parseEnvText`) + `probe-state-cli` (unit: `export-env`'s file parses back) | ~3s + ~13s |
| `config/child-env.js`, a `passTo` row, a spawn site's `purpose` | `npm run lint:server` + `bash scripts/probe-unit.sh child-env config-schema env-example restart-preflight` + `node scripts/probe-config-env.mjs` (+ what a shell gets: the ↳ `terminalEnv` row in [terminal-backend](terminal-backend.md#verification-gates)) | ~4s + ~12s + ~3s |
| the env-file load in `config.js`, the boot chmod in `server.js` | the `config.js` row + `scripts/probe-all.sh terminal-env` (the `.env.local` chmod is primary-only, so no probe reaches it) + `scripts/probe-notif-all.sh secrets-connect` (the checkout's `.env.local` sha256 and mtime kept) | ~3s + ~20s + ~3s |
| `http-resilient.js` | `probe-http-resilient` (unit) — PLUS every importer's row (linear, usage: [integrations.md](integrations.md#verification-gates)) | ~1s |
| `assertFilePathAllowed`, the `/api/files/*` routes and headers in `server.js` | `scripts/probe-unit.sh files` (fixture HOME: symlink escapes, private files, dotenv, claude-logins, SVG/PDF/binary headers) + `node --test test/integration/files.test.mjs` + `node scripts/probe-filewindow-fe.mjs` + `scripts/probe-workspaces-all.sh` when `assertPathAllowed` changes | ~5s + ~5s |
| `boot-timing.js` (+ its `bootMark` call sites in `server.js`/`terminal-host.js`) | `probe-boot-timing` (unit) + `scripts/probe-all.sh ptyhost-restore` (each boot mark once, the line shape, the pool's drained counts and identity, HELLO-decided blocked/exited verdicts, the seed chain mark) | ~1s + ~2s |
| `src/server/core/logger.js`, `src/server/core/redact.js`, `logging.level` | `npm run test:unit` (`logger`) + `scripts/probe-unit.sh window-description-digest config-schema settings-store state-cli publish-hygiene` + `scripts/probe-all.sh shutdown-fast ptyhost-restore` | ~1s + ~10s + ~60s |
| `scripts/probe-run.mjs`, `scripts/probe-needs.mjs`, the `probe-*.sh` wrappers, `test/probes.json` | `probe-runner` (fixture probes: the table, SKIPs, timeouts, the sweep, `--bail`, JUnit, `--node-test`, signals, `PROBE_JOBS`, FLAKY, `PROBE_TIME_SCALE`; the membership at the switch) + `probe-manifest` (every probe file has an entry, tiers against the source, gate names resolve) + a touched wrapper once by name, also with `PROBE_JOBS=4` | ~40s + ~2s |
| `CLAUDE.md`, `CLAUDE.local.md`, `scripts/agent-docs-overlay.mjs` | `node scripts/agent-docs-overlay.mjs --write` (`AGENTS.override.md`, tracked) + `probe-agent-docs` (unit) + `probe-doc-banners`; the loader check (headless `claude -p` and `codex exec` asked for the live label from instructions only) when the overlay's shape changes | ~1s |
| `scripts/purge.{sh,mjs}` | `probe-purge` (terminal; fake HOME, `launchctl` shim: dry run, a daemon's install purged, only its plist and hooks, refusals) + `bash -n scripts/purge.sh` | ~40s |
| `scripts/wt.sh` | `bash -n scripts/wt.sh` + `probe-update` (its `own-deps-*` cases, 5.10a) | ~55s |
| `scripts/doctor.mjs` | `probe-doctor` (unit; stub PATH, temp HOME and state dir, fake listeners: rows, exit codes, `--json`, `--paths`, nothing written) | ~7s |
| `asset-fingerprint.js`, `/api/config` fields, `public/js/core/restart-reload.js`, the requests Restart button | `probe-restart-reload` (pure; unit) + `probe-restart-button-browser` (isolated server restarted under a headless page: refusal, kept page, reload, and past the slow mark the give-up toast and the offered reload) + `probe-update-banner-browser` (5.9: the banner after any restart, hidden-tab auto-reload, the draft guard) + `npm run gate:fe` | ~0.3s + ~6s + ~70s + ~25s |
| `src/server/http/static.js`, the static mounts in `server.js`, a `FE_VENDOR_MOUNTS` row's `files` | `npm run lint:server` + `probe-static-cache` (browser: the shell, `public/`, `/shared`, a plugin's client and styles and every vendor file answer no-cache + ETag and 304, XFO/CSP kept; a shipped `.map` served, other vendor paths 404; an mtime change is a fresh 200; a Back to a changed page runs only new code) + `probe-trust-wall` (index.html's one inline script) + the `asset-fingerprint.js` row above + `npm run gate:fe` + `REPORT_VIEWER_WEBGL=1 npm run smoke` | ~8s + ~10s + ~30s + ~60s |
| `src/server/core/emoji-names.js` | `probe-slack-all.sh notif-builders message-service` | ~5s |
| `src/server/core/{async,shell}.js` (4.8) | `npm run test:unit` + each importer's row | ~1s |
| `src/server/core/errors.js`, `src/server/test-seams/`, `installProcessHandlers`/the `reason` in `server.js`, a `swallow` call | `npm run test:unit` (`errors`) + `probe-process-errors` (integration: no seams without the flag, 415 unless JSON; a rejection after listen logged and served on, one at load exits 1 (`boot-rejection`); an `InvariantError` exits 1 (`invariant`), its pending save flushed) + `probe-diagnostics` + `scripts/probe-all.sh shutdown-fast` + the touched file's row | ~1s + ~5s + ~10s + ~22s |
| `src/server/core/lifecycle.js`, `flushPendingSavers` in `atomic-json.js` | `npm run test:unit` (`lifecycle`) + the `shutdown()` row | ~1s |
| `src/server/core/diagnostics.js` + its `server.js` wiring ([operations](../operations.md)) | `probe-diagnostics` + `probe-resource-budget` | ~70s |
| `src/server/core/retention.js`, its `server.js` wiring and `/api/storage` routes | `probe-retention` (unit) + `scripts/probe-all.sh retention-transcripts shutdown-fast` + `probe-diagnostics` + `probe-resource-budget`; the answers' shape: + `probe-settings-browser` (Storage) | ~1s + ~2 min + ~70s + ~30s |
| `src/server/core/log-rotate.js` + its wiring, `logging.maxBytes`, log readers `start.sh`, `api-auth-report.mjs` | `npm run test:unit` (`log-rotate`) + `probe-log-rotate` + `probe-service-plist` + `probe-api-token` | ~1s + ~6s + ~15s + ~1s |
| `src/server/core/build-info.js` + its `server.js` wiring | `probe-build-info` (unit) + the `boot-timing.js` and `asset-fingerprint.js` rows + `probe-diagnostics` | ~1s |
| `src/server/http/events-socket.js` + its `server.js` wiring | `npm run test:unit` (`events-socket`) + `probe-events-socket` + `probe-plugin-host` + `npm run gate:fe` + `probe-agent-stops-browser` + the `shutdown()` row | ~1s + ~25s + ~4s + ~2 min |
| `shutdown()` in `server.js`, its `lifecycle.register` table (1012 close sweep, SSE end + `retry:`, post-SIGTERM input/503/upgrade fences + the workspace-command exemption, the create's own workspace-item attach, mutation drain, final store flush, the awaited plugin `onStop`s (Slack's Wake refresh), in-flight ptyhost spawn abort, `[shutdown] exit=` line) | `scripts/probe-all.sh shutdown-fast` (the spawn-abort window is held by `REPORT_VIEWER_TEST_CREATE_HOLD_MS`, the Wake refresh at a local mock Slack API) while iterating, then the full `scripts/probe-all.sh` (terminal-backend's `ptyhost*.js` row) before merging | ~22s, then ~13.5 min |
| the `bootId` on the stores'/terminal `ready`/`shutdown` frames, the 1012 close reason (`server restart <BOOT_ID>`) in `server.js` | `npm run gate:fe` + the ↳ `js/core/server-restart.js` row in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) (`probe-restart-seamless-browser` + the terminal FE probes + `npm run probe:pr-reviews` + `probe-notif-all.sh`) | ~5 min (~60s `--quick`) |

- **`--keep` / `--verbose`** (`probe-fe-smoke.mjs`, `probe-filewindow-fe.mjs`):
  `--keep` leaves the server and temp dirs up, printing the url and tmp path
  (you then own `pkill -f <that tmp dir>`); `--verbose` dumps the page console.
