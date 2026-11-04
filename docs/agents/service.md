# Service scripts — the launchd label, the installer and safe stops — agent guide

This doc covers the scripts that run the server as a service: `scripts/server.sh`,
`start.sh`, `stop.sh` and `preflight.sh` (phase 1 increment 1.5), the installer
`scripts/service.sh` (1.5b) and `scripts/service-env.mjs`, which both read for
the label, the plist and the instance (moved from foundation.md in 1.5b), and
the restart preflight they run (`restart-preflight.js`, the Restart route;
moved in 4.10), and `npm run update` (`scripts/update.sh` and its helper
`scripts/update-env.mjs`, 5.10c). The instance lock stays in [foundation](foundation.md). Hard rules, the worktree/git
workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## The label and the instance (`service-env.mjs`)

Every script starts by evaluating `node scripts/service-env.mjs --env`: `LABEL`
(`SCRIPTORIUM_SERVICE_LABEL`, shell or env file, else `local.scriptorium`),
`PLIST` (`~/Library/LaunchAgents/<label>.plist`), and the instance it runs
(`STATE_DIR`, `PORT`, `MODE`: the shell's, else the plist's
`EnvironmentVariables`, else the default for the plist's own checkout; an
unset `MODE` is `dev` only when that checkout is a linked worktree, 2.11). It
prints nothing else on stdout and exits non-zero on any failure, and the
script then touches nothing. `--daemons` lists the state dir's ptyhost
daemons; `--lock` reads `server.lock` through `instance-lock.js`.

## Start, stop, restart, status (1.5)

`start.sh`/`stop.sh`/`server.sh` (1.5; `server.sh help`) manage the launchd
label `SCRIPTORIUM_SERVICE_LABEL` names: each evals `service-env.mjs --env`
(state dir, port, mode: the shell's, else the plist's) first, touching nothing
if it fails; the pid is the lock's. A direct stop kills at once but, like a
direct restart, refuses a server a launchd label supervises; under the label a
stop needs the plist's checkout and the label typed. `stop --all` also ends
the dir's daemons (by `--transcript`, never `--cwd`) once its name is typed (a
live non-primary lock: y/N, or `--yes`); under the label, the label too, only
if its job holds the dir. Prompts read `/dev/tty`. `status` is read-only. `restart` and `start.sh` source `preflight.sh`.

### What a restart looks like

(Moved verbatim from foundation.md's "Run / iterate" in phase 4 increment 4.9.)

Either way the restart is a drained exit, not a kill ([foundation](foundation.md#serverjs--signals-and-the-drained-shutdown)). Open tabs get a 1012 close and reconnect on their own, without
pill/title flicker: one HTTP prober
waits for the new boot id, then the sockets reconnect through one queue
(`core/server-restart.js`); a mutation sent mid-drain is refused (connection
refused, or `503` on a connection that survived; workspace commands
excepted), safe to retry once the new process is up. When the new boot serves
other page code or FE flags, each tab then shows the update banner, and a
hidden tab with no draft may reload itself (5.9:
[public/js/CLAUDE.md](../../public/js/CLAUDE.md)).

The service's stdout log (the plist's `StandardOutPath`;
`<state dir>/logs/service.out.log` from `scripts/service.sh install`; past
`logging.maxBytes` its head is in `<log>.1`: [operations](../operations.md#log-rotation)) shows the old process's
`[shutdown] exit=…` line and then
the new boot's `[boot] <label> t+<ms>ms wall=<ms>` marks. `exit=cap` or
`stragglers>0` means something held the drain; `first viewer replay` and
`event loop settled` time the reload; `seed chain drained` times the bounded
background parse and `first lazy seed` the first on-demand one. Its
`bootHold=demand` means a reconnecting viewer took the boot hold over;
`bootHold=cap` means none arrived within 1.5s of `restore attach queued`.

## The installer (`service.sh`, 1.5b)

`service.sh` (macOS only, else exit 2; its contract is `service.sh help`) owns
the plist. `install` writes `~/Library/LaunchAgents/<label>.plist` (0600, temp
+ rename; `service-env.mjs` `renderLaunchAgentPlist`, marked by its
`ScriptoriumGenerator` key) to run this checkout as `SCRIPTORIUM_MODE=primary`,
lints and preflights it before it replaces anything, bootstraps it and waits for
`/api/config`. The installer's `LANG`, when it ends in UTF-8 (or utf8), becomes
the plist's `SCRIPTORIUM_TERMINAL_LOCALE` (the shells' locale, 1.7: launchd sets
no `LANG`, and `config.js` `resolveTerminalLocale` would fall back to
`en_US.UTF-8`); service.sh passes it as the request's `lang` record, and an
`--env` naming that knob in either spelling replaces it. It refuses an
unmarked plist or the label loaded from another
file (`--force` overrides), a port held by anything but the label's job (only a
refused connection is free), a lock held by a pid not the label's job, and
credential keys or secret-shaped values in `--env` (they belong in
`.env.local`); a Cellar or version-manager node gives way to a stable link to
it, else a warning. `uninstall` needs the plist present, and marked unless
`--force`; it reports what is left (state dir, daemons, worktrees).

`reload` applies an edit to the plist and never writes it: lint, preflight
under the plist's env, bootout, `print` until gone (30 s), bootstrap with 3
retries 1/2/4 s apart (launchd answers "5: Input/output error" while the old job
tears down), a new bootId (20 s). Any failure prints `launchctl bootstrap
gui/$(id -u) "<plist>"` and exits 1. `install` and `reload` take the new bootId
only from the label's own job (the state dir's lock names it, held by the pid
`launchctl print` shows); any other answer fails. `status` and `restart` are
`server.sh`'s; `logs` tails the plist's `StandardErrorPath` (`-f` is `tail -F`,
which follows the server's own copy-truncate rotation). The owner's plist
is hand-made: `install` and `uninstall` refuse it without `--force`, and a plist
edit is applied with `scripts/service.sh reload`.

## `restart-preflight.js`

(Moved from foundation.md in phase 4 increment 4.10.)

`restart-preflight.js` — the check every restart entry point runs while the old
server still serves (node built-ins only). `node server.js --import-check`
links and evaluates server.js's import graph, then exits at the first statement
after the imports (before the shim rewrite, store restores and listen),
catching syntax errors, a missing export (`node --check` misses it) or module,
and a throw at load. `ptyhost.js` and `claude-session-runner.js` carry the
same exit; `claude-session-hook.js` gets `--check` (cswap's two: skipped if absent).

The exit is `IMPORT_CHECK_EXIT`, verbatim on its own line
(`if (process.argv[2] === "--import-check") process.exit(0);`, positional so
the runner's forwarded arguments can't trip it). An entry WITHOUT it
would run, not be checked (a full boot), and checks and target can differ in
version, so each entry is read first and refused as `preflight support`, unrun,
when the line is absent or anything but imports and comments precedes it (a
line scan; `probe-restart-preflight` pins the real headers with acorn).
`runRestartPreflight` never throws; a missing node binary or app directory is
refused under its own name.

Three install checks are listed first (`PREFLIGHT_CHECKS` = them +
`IMPORT_CHECKS`), so a stale install is reported as itself, with a `remedy`:
`node version` (`engines.node` `>=x.y.z` vs the plist's node), `installed
dependencies` (package-lock.json's production, platform-matching entries vs
`node_modules/.package-lock.json`, version and integrity: `npm ci`; no hidden
lockfile only warns), `native terminal module` (a child loads the pty package
`ptyhost.js` imports; on darwin its `spawn-helper` must be executable: `npm
rebuild <pkg>`); the CLI prints `Remedy: …` last.

`createRestartRoute` is `POST /api/server/restart`, mounted by `server.js`
whatever the requests plugin's state, acting only on the primary instance
(`isPrimary`; any other answers `{ok:false, code:"not_primary", error,
skipped:true, reason}` (`error` is `reason`, 4.5b) naming its
mode and why, never preflighting), and only
when this pid is `SERVICE_LABEL`'s running job (1.5, `isServiceSupervised`:
`launchctl print`'s top-level `pid`, never `XPC_SERVICE_NAME`, which terminals
inherit), else `{ok:false, code:"not_supervised", error, skipped:true,
unsupported:true, reason}`; the check
also logs `[boot] service label=<L> supervised=<yes|no>` after listen. It
preflights BEFORE answering by running the on-disk tree's OWN CLI as an async
child (`runTargetPreflight`; in memory, import checks only, when the tree has
no copy) under the plist's `ProgramArguments[0]` (`readLaunchAgentNodeBin`; not
`process.execPath`, the versioned Cellar binary a Homebrew upgrade deletes)
and its `EnvironmentVariables` (`overlayLaunchAgentEnv`: the caller's own
knobs win, but a plist's conflicting isolation-key pair reaches the child,
whose loader throws: a refusal, not a crash loop), so
a refusal is `{ok:false, code:"preflight_failed", error, check, detail,
remedy}` (every answer a 200) (read back from the CLI's
`Preflight failed for <dir>: <check>. Not restarting.` line; the button shows
all three) and never kicks. An exit 0 counts only with the CLI's `Preflight
passed for <dir> (` stdout line (here and in `preflight.sh`). Success is
`{ok:true, bootId}` and a single-flight kickstart after the answer; a failed
kickstart, or this process alive 20s after it, lets the next click start over.

The CLI (`node restart-preflight.js <app dir> [--plist <plist>]`; `--plist`:
the same overlay; a pre-1.5 copy ignores it) is what `scripts/preflight.sh`
runs for `server.sh restart`/`start.sh`, with the plist's node against the
plist's checkout, using THAT checkout's copy (else this one's, import checks
only; realpaths, so a symlinked path still checks). Not caught: errors in the
entries' bodies. Keep the entries' module graphs free of load-time writes, or
the preflight stops being read-only.

**Running terminals the restarted server would block** (5.12; the rule is in
[terminal-backend.md](terminal-backend.md#upgrading-and-rolling-back)): after a
pass, the check WARNS, never refuses, on running ptyhost sessions whose
protocol is outside the TARGET tree's range, read by regex from its
`ptyhost-protocol.js` (`readTargetHostProtocols`: the two
`export const PTYHOST_… = <n>;` lines; no file or no line, no range, no
warning). One `Preflight warning: running terminals: N running terminal(s) speak a
ptyhost protocol the restarted server does not …` line names each (id prefix
and v); they stay read-only after the restart, still capturing. Its sources:
the Restart route passes its in-process list (`hostProtocols`: a blocked
session's `hostProtocol`, a linked one's HELLO v), logs the warning and runs
the target CLI with `--no-running-terminals`; the CLI alone reads `GET
/api/terminals` on `PORT` (default 3777) with the state dir's
`api-token.header` (`readRunningHostProtocols`, 3s timeout, the state dir as
the target would resolve it). No token file, no answer, a refusal, or no
`hostProtocol` field: no warning, never an error. It never connects to a
daemon (a second client would take the server's link). With nothing to warn
about, the output and exit codes are unchanged; an older target CLI ignores
the extra flag.

## Updating (`update.sh`, 5.10c)

`scripts/update.sh` is `npm run update [-- [--check] [--yes]]` (contract:
`update.sh help`; the user's account: [operations](../operations.md#updating);
`--` is skipped, and npm's swallowed `npm_config_check=true` counts as
`--check`). Step 0 refuses a symlinked `node_modules` (a `wt.sh` worktree) and
`MODE=probe` without `SCRIPTORIUM_UPDATE_RESTART` (the raw env in either
spelling, then the resolved mode); 1 a dirty tree (`--untracked-files=normal`;
the first 10 lines, from a here-string, never a pipe under pipefail), a
detached HEAD, no upstream, or commits `@{u}` lacks; 2 `git fetch --tags`, then
TARGET = `@{u}` (one no longer containing HEAD refuses) and prints the commits
`OLD..TARGET`, `update-env.mjs --notes`, the npm action and the restart
verdict; `--check` exits 0 there, else a `/dev/tty` y/N (`--yes` skips it; no
tty refuses). 3 `merge --ff-only TARGET`, never `@{u}` (a fetch since the plan
is not merged). 4 `npm ci` when the lock changed or there is no
`node_modules`, else `npm rebuild` when the service node's
`process.versions.modules` differs from `node_modules/.scriptorium-abi`
(written once an update is done; none means no rebuild, and the preflight's
native-module check catches it), after copying `node_modules` into
`SNAP_DIR` (`<state dir>/backups/node_modules.prev/<checkout>-<id>`, keyed by
checkout, so two sharing a state dir keep their own; the copy keeps the name
`node_modules`, so walkers that skip `node_modules` skip it; `cp -c -R`; Linux
`cp -al` for `ci`, else `cp -a`); retention never touches it. 5 the new tree's
`restart-preflight.js` under the service's node (`--plist` when owned and the
plist runs this checkout; exit 0 counts only with the pass line). 6
`state.mjs migrate --dry-run --json`: a non-zero exit, or any status but ok,
missing, migrated or newer, refuses. 7 `service.sh restart --label <L>` only
when owned. From step 3, a failure, INT/TERM/HUP (`on_signal`) or any exit no
step chose (`on_exit`: errexit on a write to a closed pipe; SIGPIPE is ignored
from step 3) runs `fail_after_merge`: it ignores INT/TERM/HUP/PIPE (inherited
by `git`, `rm`, `mv`), turns errexit off, rolls back FIRST (`git reset --keep
<old>`, then `rm -rf node_modules && mv <copy> node_modules`, or just the `rm`
when there was none), and only then prints, since a closed terminal fails
every write (EIO): exit 3 with the remedy, or 4 with each step's done/left line
(a refused `--keep` names the reset to run, a failed `rm`/`mv` the command). Exit 1 is a refusal (nothing
changed), 2 usage. The script is functions run from its last line, which
exits: git's checkout replaces the file (bash keeps the old inode), and a write
into the same inode is never read (`probe-update` pins both).

`scripts/update-env.mjs` is read-only: `--env` (`LABEL`, `PLIST`, `PLIST_HERE`,
`STATE_DIR`, `MODE`: `service-env.mjs`'s when the label's plist runs this
checkout, else this checkout's own config; `SNAP_DIR`: `snapshotDir`), `--job <state dir>` (`launchctl
print` on stdin: `OWNED`, `OWN_REASON`, `JOB_NODE`), `--notes <old> <new>`.
Owned means the job's program or arguments name this checkout's `server.js`
(naming none: its working directory is the checkout) and its environment
resolves, through `service-env.mjs` `launchedInstance` (the resolution
`resolveServiceEnv` gives a plist), to this install's state dir. Only
`launchctl print` is ever run. The seams `SCRIPTORIUM_UPDATE_NPM` and
`SCRIPTORIUM_UPDATE_RESTART` (both spellings; differing values exit 2) are
shell-env-only (`probe-config-env`) and have no schema row: no server module
reads them.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row with a leading `+`
runs on top of the row above it. The rows every area shares are in the root
[CLAUDE.md](../../CLAUDE.md).

| touched | gate | cost |
|---|---|---|
| `scripts/{server,start,stop,preflight,service}.sh`, `scripts/service-env.mjs` | `probe-service-plist` (unit; fake HOME/plist, stub `launchctl`/`curl`, stand-in pids and jobs: service-env, the stop guards, `server.sh`, `service.sh` and its refusals, its `LANG` locale (1.7), reload order/retries/recovery line, `bash -n`); `service-env.mjs` `launchedInstance`: + `probe-update` | ~12s |
| ↳ `scripts/service.sh` install/uninstall/reload | + `node scripts/probe-service-install.mjs` (macOS, by name, alone: a REAL launchd job, probe label, `launchctl` guard; [process-hygiene](process-hygiene.md)), then no `local.scriptorium-probe` job (`launchctl list`) or `rv-svc-` process is left | ~20s |
| `scripts/update.sh`, `scripts/update-env.mjs`, the `update` npm script | `bash -n scripts/update.sh` + `probe-update` (integration; bare upstream, clone and a fake app tree with its own `node_modules` of stubs and state dir, recording `launchctl`, npm and restart shims, `MODE=probe`; named cases; the pty cases need `python3`, the plist cases macOS, else they print SKIP; the `own-deps-*` cases (5.10a) run `scripts/wt.sh own-deps` on a worktree of the fake tree, a recording npm first on PATH) + `probe-config-env` (the seams' shell-env-only names) + `npm run lint:server` | ~40s + ~25s |
| `restart-preflight.js`, the `--import-check` exit in `server.js`/`ptyhost.js`/`claude-session-runner.js`, `scripts/preflight.sh`, the route's `server.js` mount | `probe-restart-preflight` (unit; node over temp trees and stub installs, no server boot; the plist-env overlay and `--plist`, the `unsupported` answer, the mount's `SERVICE_LABEL`, the route's running-terminal warning) + `bash -n` on the touched scripts; the mount: + `probe-requests-reap-orphans` (case 16: it answers with the plugin off); the running-terminal warning (5.12): + `scripts/probe-all.sh ptyhost-version` (the CLI against a real v99 session, and silent with no token file) | ~8s + ~7s |
