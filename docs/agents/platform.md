# Platform — capabilities and the platform adapter — agent guide

This doc covers what the app knows about the machine it runs on:
`capabilities.js` (which tools, apps and facilities exist, resolved once per
boot) and, from phase 3 increment 3.2, the `platform*.js` adapter the core
calls instead of reaching for a macOS tool itself. Hard rules, the worktree/git
workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Supported platforms

macOS and Linux. `config.js` exits at once on Windows with one line
(`scriptorium: Windows is not supported (use macOS, Linux or WSL2)`), before
the env files load, instead of a boot that half-works. Path lists
(`REPORT_VIEWER_ENV_FILES`, `REPORT_VIEWER_FILE_ROOTS`,
`REPORT_VIEWER_AGENT_SEARCH_DIRS`, `PATH`, `TERMINAL_PATH`) split and join on
`path.delimiter`.

## capabilities.js

`createCapabilities({env, platform, fs, homedir, execFile, liveInstance,
pathValue})` is pure over its inputs and does nothing at import.
`config.js` builds the boot's `CAPS` at load, after the instance mode and
`SERVER_PATH` and before anything spawns.

- **Static pass** (construction; synchronous, stat-only, no spawn, no write).
  For each tool: its env override, then each dir of the server's `PATH`, then
  the known dirs (`/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`,
  `~/.claude/local`, then `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`). A generated
  bin dir (any dir holding an executable `rv-signal-post`) is skipped. On
  darwin, `zsh` is `/bin/zsh` when it exists, even with a Homebrew zsh first on
  `PATH`. Apps are `<Name>.app` dirs in `/Applications`, `~/Applications` or
  `/System/Applications`. `caps.static` is frozen: `{platform, tools, apps,
  facilities, missing}`. It is the only input to plugin state and to the paths
  exported into shells for this boot.
- **Tools** (`CAPABILITY_TOOLS`): zsh, git, gh, ps, pkill, lsof, sqlite3,
  osascript, open, xdg-open, lsappinfo, security, caffeinate, systemd-inhibit,
  notify-send, terminal-notifier, launchctl, systemctl, codex, claude,
  cursor-agent, cswap, python3. A tool the platform does not use (osascript on
  linux, xdg-open on darwin) is left out of `tools` and `missing`;
  `caps.tool()` answers it as missing, "not used on <platform>". The env
  overrides are the ones the code already honours: `REPORT_VIEWER_PR_REVIEWS_GH`,
  `REPORT_VIEWER_NOTIF_OS_BIN`,
  `REPORT_VIEWER_CSWAP_PATH`, and the agents' keys below.
- **The agent CLIs** keep phase 0 increment 0.7a's resolution exactly:
  `resolveAgentBinariesWith` is the one body behind both `caps.tool("claude" |
  "codex" | "cursor-agent")` and `config.js` `resolveAgentBinaries` (a thin
  call), so `AGENT_BINARIES`, `/api/config.agents` and the shells'
  `REPORT_VIEWER_REAL_*` are unchanged. Its rules: `AGENT_BIN_ENV_KEYS` in
  order (`REAL_`, `_PATH`, then `CLAUDE_BIN`; an absolute value wins as given,
  a bare name is scanned for, `""` is unset), the
  `REPORT_VIEWER_AGENT_SEARCH_DIRS` seam replacing the known dirs on an
  isolated instance only, Cursor's `agent` only in `~/.local/bin` then
  `cursor-agent` anywhere, and `""` when nothing is found.
- **Facilities**, best tool first: notifier (terminal-notifier, osascript |
  notify-send), opener (open | xdg-open), sleepInhibitor (caffeinate |
  systemd-inhibit), keychain (security | none), supervisor (launchctl |
  systemctl). Each is `{available, via}`.
- **API**: `caps.tool(name)` → `{path, source: env|path|known|missing,
  reason}`; `caps.has(key)` for a tool or `app:<Name>`; `caps.summary()` →
  the static pass plus `refined` and the refine state.
- **Refine pass** (after listen, `server.js`): when a tool is missing, ONE
  `zsh -lc` login shell (2 s timeout) lists every PATH hit (`whence -ap`) for
  every missing tool. Its env is `childEnv({}, {purpose: "tool"})` (no
  credential, app knob or prefixed name reaches the user's login files) minus
  `ZDOTDIR` (an app terminal's, not the user's). The first hit that is an
  executable file outside a generated bin dir lands in `caps.summary().refined`
  with "found via your login shell; restart with that PATH to enable", so an app
  terminal's `.viewer-bin` shim on the inherited PATH never counts. It never
  changes `caps.static`, a plugin state or an exported path within the boot.
  Nothing missing, or no zsh: no spawn.
- **Boot log**: `[caps] platform=<p> tools=<found>/<total> missing=<list|none>
  notifier=<tool|none> …` after the `[agents]` line; a second `[caps] refined
  …` line only when the login shell found something.
- **Endpoints**: `GET /api/capabilities` returns `caps.summary()` plus
  `adapter: {name, installed, spawnCounts}` (the platform adapter below:
  `installed` is `defaultPlatform() === PLATFORM`). `/api/config` gains only `platform` (`process.platform`; stable, so not in
  `PER_BOOT_CONFIG_FIELDS`: the first Restart-button restart after it landed
  reloads the page once). Capabilities never enter `/api/config`.
- **Doctor**: `npm run doctor` (`scripts/doctor.mjs`, phase 1 increment 1.15a;
  foundation.md) reads `config.js`'s `CAPS`, awaits `refine()` and prints the
  capability table: each tool's path and source, or `missing` with its install
  hint (`INSTALL_HINTS`: brew and apt names) and any login-shell hit, then the
  facilities and apps. Its rows FAIL (exit 1) on node, git and zsh ("required
  for terminals", D9; a `/usr/bin/git` whose developer dir, per `xcode-select
  -p`, holds no git is the stub and FAILs too). A missing gh, terminal-notifier
  (macOS), sqlite3, lsof or agent is a note naming what it enables; any other
  tool shows only in the table, with its hint. Its agent rows add each CLI's `--version` against `SUPPORTED`
  (`readAgentVersion` + `describeAgentSupport`): `untested` is a note there.

## Shell integration (phase 3 increment 3.24)

Agent status, cwd and the hooks come from the generated zsh rc
(terminal-backend.md "Shell startup"), so they are zsh-only (D9).

- **Which shell.** A plain terminal runs the server's `$SHELL` (else zsh, else
  `/bin/sh`). An agent launch (a Reviews session, a Fork window) runs this
  boot's zsh, `caps.tool("zsh")`, never `$SHELL`; on darwin that is
  `/bin/zsh`, so the owner's launches are unchanged. `REPORT_VIEWER_ZSH`
  overrides it, ahead of `/bin/zsh`, as given (a probe aims it at a missing
  file). With no executable zsh, `terminal-host.js` throws `zsh-missing`
  (status 409) before it writes anything: Reviews answers 409 `zsh-missing` on
  a start and a restart (`pr-reviews-contract.mjs`; `reviews-page.js`
  `ERROR_COPY`), Fork a 409 refusal with its sentence. A ptyhost daemon
  re-adopted after a torn registry keeps the `--shell` its argv names
  (`parsePtyhostArgv`); a restored entry with no shell at all gets zsh, else
  the plain default.
- **`shellIntegration`** on every terminal summary: `{shell, state}` from
  `terminal-registry.js` `terminalShellIntegration`. `shell` is the binary's
  name; `state` is `unsupported` for any shell but zsh, `active` once the rc
  ran, else `pending`. "Ran": its live `ready` marker (`hooksReady`; a
  restored terminal counts as ready), or any rc marker in a
  ptyhost splice's HISTORY (`shellMarkersSeen`): a fresh spawn's `ready`
  lands there, and HISTORY never reaches the marker handler. An old FE
  ignores the field.
- **The FE.** `unsupported` shows a muted pill in the window's title row,
  "shell integration: zsh only — activity and hooks limited", with Phase 0's
  notice sentence as its title (`public/js/terminals.js`
  `syncShellIntegrationBadge`; just before the degraded badge, out of the
  header hover card). Phase 0's one-time notice (`noticeNonZshShell`) stays.
- **Residual.** `hooksReady` itself stays false on a fresh ptyhost terminal
  until a restart restores it, and Reviews' shell-at-prompt proof
  (`server.js` `reviewShellAtPrompt`) reads it; 3.24 left that alone.

## The platform adapter (platform*.js)

`platform.js` is the one place the core reaches an OS tool.
`createPlatform({caps, platform, execFile, execFileSync, spawn, fs, procRoot,
env, …})` picks `platform-darwin.js` or `platform-linux.js` (any other platform
gets the linux half, best-effort) and does nothing at import. `server.js` builds
the boot's `PLATFORM` from `CAPS` after its import-check line, before anything
spawns, and installs it with `useDefaultPlatform()`; not `config.js`, whose
imports evaluate before its body loads the env files, while both halves import
`notification-os.js`, which reads its env at import. Every other module calls
`defaultPlatform()` AT CALL TIME, inside the function that spawns, never at
module load: the install runs after every import has evaluated. Where the
server never ran (a unit probe importing a lib), `defaultPlatform()` is a
caps-less instance whose commands resolve on `PATH`, as before the adapter. A
module's own seam (an injected `execFile`, `listProcesses`, `execFileImpl`, …)
stays; only its default goes through the adapter.

- **exec**: `exec`, `execSync` and `execAsync` are `execFile`, `execFileSync`
  and `promisify(execFile)`: same signatures, return values and errors. Each
  resolves a bare command through `caps.static.tools` (a name with a slash runs
  as given) and counts it by basename (`spawnCounts()`, read by phase 5).
- **The locale rule** (`ps` and `lsof` only; no other tool's env changes): over
  the caller's env (else the adapter's `env`: `server.js` passes
  `childEnv({}, {purpose: "tool"})`), `LC_TIME=C` and `LC_NUMERIC=C` for
  the two parsed fields that move (under a German locale `lstart` does not
  `Date.parse` and `pcpu` prints `99,1`); `LC_ALL` removed; `LC_CTYPE` kept when
  set, else a UTF-8 `LC_ALL`'s, else left to a UTF-8 `LANG`, else
  `fallbackLocale()`. Never `LC_ALL=C`: a C ctype makes macOS ps and lsof escape
  non-ASCII path bytes (`M-CM-<`, `\xc3\xbc`), so a socket path or cwd under a
  non-ASCII home or `STATE_DIR` would never match.
- **Sync stays sync.** A sync site calls a `*Sync` method or `execSync` and gets
  a string, never a promise; a callback site keeps its callback through `exec`.
  The `/signal` route's atomicity depends on its one sync `ps`
  ([agents.md](agents.md)). Every method keeps the caller's `timeout` and
  `maxBuffer`; an async one also its `signal` (4.12: an `AbortSignal` ends the
  child, the promise rejects with execFile's `AbortError`). An async failure
  is execFile's error: its exit status is `code`, never `status`.
- **processes**: `psSync`/`ps(args)`; `listSync`/`list(fields)` (`ps -axo`;
  utf8, 8 MB by default); `openFilesSync`/`openFiles(pid, {timeout, signal})`
  (`lsof -Fn` on darwin, the options passed to execFile; `/proc/<pid>/fd` on
  linux, read synchronously after a `signal.throwIfAborted()`; throws when the
  pid cannot be read, as lsof's exit does); `cwdSync`/`cwd(pid)` (null when unreadable); `isNoTty(tty)`
  (`??`, `?` or `-`; also a named export); `isOrphan(ppid)` (1, or on linux a
  `systemd` manager above the server: a subreaper).
- **sqlite**: `sqliteQuerySync`/`sqliteQuery(db, sql, {readonly = true, json,
  args, timeout = 2000, maxBuffer = 1 MB, signal})` → stdout (`signal`: async
  only; an aborted one rejects before any spawn, and it ends a running CLI). The `sqlite3` CLI (argv
  `[-readonly] [-json] ...args db sql`) when caps has it or there are no caps,
  its failure being `execFileSync`'s own error (`status`, `stderr`; the CLI
  exits 1 for every error); else `node:sqlite`. That backend prints sqlite3's
  list and `-json` shapes for plain values (`""` for no rows; columns in the row
  object's key order, numbers as JS prints them: `100.0` is `100`), ignores
  `args` (CLI flags), and fails with `stderr` and `status`, SQLite's primary
  result code, which only agent-recovery's cold-WAL retry (14/8) reads.
- **notify** / **removeNotification**: darwin wraps `notification-os.js`
  verbatim (terminal-notifier `-group`, the `-execute`/`-open` click-through,
  the degraded osascript path); linux runs notify-send (no click-through, so
  `degraded:true`, and nothing to withdraw). Both halves run notification-os.js's
  env seams first (`osFireSeam`/`osRemoveSeam`: `REPORT_VIEWER_NOTIF_OS=0`,
  `_OS_LOG`, `_OS_FORCE`), so an isolated server spawns no notifier anywhere.
  No notifier answers `{ok:false, method:"none", reason:"unavailable"}`, which
  the notification store exempts from its os-fire-failed card (it cards only an
  `ok:false` without a `reason`); its "install terminal-notifier" os-degraded
  card follows only darwin's fallback (`method` `osascript`, or the seam's
  `forced`), never notify-send.
- **openUrl(url)** / **openApp(url, {app})** → `{ok, reason?, error?, killed?}`
  through `open` or `xdg-open` (`killed`: its `timeoutMs` or a signal ended it,
  so the handoff may still land; the notion plugin answers that as pending):
  `reason:"unavailable"` with no opener; `"app-missing"`,
  with no spawn, when caps lacks `app:<Name>` (always on linux) and, on darwin,
  a re-stat of `<Name>.app` in `/Applications`, `~/Applications` and
  `/System/Applications` finds none now (an app installed since boot opens;
  `/api/linear/open` answers this). **steerBrowserTab** is
  `browser-steer.js`'s, its `execFile` defaulted to `platform.exec`, on darwin;
  `null` elsewhere.
- **inhibitSleep({mode, pid})** spawns `caffeinate [-d] -i -w <pid>` or
  `systemd-inhibit --what=[idle:]sleep … tail --pid=<pid> -f /dev/null` and
  returns the child. **fallbackLocale()**: `en_US.UTF-8` on darwin, `C.UTF-8`
  on linux.
- **Linux limits**: leak-monitor's bulk cwd scans (`lsof -d cwd`) need lsof
  there; without it they read nothing and fail closed (no stray or runaway
  kill, no cwd enrichment). The sleep inhibitor's `ac` mode reads `pmset -g
  ps`, so it is darwin-only (on linux `ac` never holds; `display` does).
  notify-send has no click-through and no withdraw. `node:sqlite` runs only
  where caps has no `sqlite3` CLI.
- **One-platform probes**: an entry's `needs` in `test/probes.json` (`macos`,
  `chrome`, `sqlite3`, …) makes it a SKIP row where unmet, never started;
  inside, probe-lib's `requireNeeds(["macos"])` prints `SKIP: needs macos
  (macOS only)` and exits 77, so a direct run skips too
  (`probe-claude-login-profile`, `probe-browser-steer`, `probe-doctor`,
  `probe-service-plist`, `probe-service-install`).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. This table is the authoritative gate list for these files; the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `capabilities.js` | `probe-capabilities` (unit, pure: fake fs and exec tables for darwin and linux; env override, PATH and known dirs, darwin `/bin/zsh`, `~/Applications`, facilities, the per-platform tool set, the agents' 0.7a rules, no spawn at import or in the static pass, refine report-only) + `probe-config-env` (the win32 exit, a real import's `AGENT_BINARIES`) + `probe-env-example` + `probe-doctor` (the table it prints) | ~0.1s + ~3s + ~0.1s + ~7s |
| ↳ the agent CLIs (`resolveAgentBinariesWith`, `locateExecutable`, `AGENT_BIN_ENV_KEYS`) | + the ↳ agent-binary row in [agents.md](agents.md#verification-gates) | minutes |
| the shell integration server half: `agentShell`/`userShell`/`zshMissingError` and the splice's `shellMarkersSeen` in `terminal-host.js`, `terminalShellIntegration` in `terminal-registry.js`, `shellIntegration` in `terminalSummary`, the `zsh-missing` mapping in `pr-review-service.js` and `agent-fork.js` | `scripts/probe-all.sh terminal-env agent-launch ptyhost-rediscovery` (a zsh terminal `active`, still `active` once restored by a restart whose `$SHELL` is bash, where a new terminal is `unsupported`; agent launches run zsh under `SHELL=/bin/bash`, a missing `REPORT_VIEWER_ZSH` is `zsh-missing` with nothing written; bash daemons re-adopted after a torn registry stay bash) + `probe-pr-review-service` + `probe-agent-fork-lib` (409 `zsh-missing`) + the `terminal-host.js` row in [terminal-backend.md](terminal-backend.md#verification-gates) | ~3 min + ~10 min |
| ↳ the badge: `syncShellIntegrationBadge` / `.terminal-shell-integration` in `public/js/terminals.js` and `public/css/terminals.css`, its `HEADER_HOVER_EXCLUDE` entry | `npm run gate:fe` (smoke E6c: only `unsupported` shows it, Phase 0's sentence as its title, before the degraded badge, inside the header) + the `js/terminals.js` row in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) | ~25s + ~25s |
| ↳ `/api/capabilities`, `/api/config` `platform`, the boot `[caps]` lines | + the `/api/config` fields row in [foundation.md](foundation.md#verification-gates) | ~30s |
| `platform*.js` | `probe-platform` (unit; fake exec and caps, a temp `/proc`: the locale rule on every `ps`/`lsof` and no other tool's env, a real non-ASCII `ps`/`lsof` round trip, caps resolution, sync methods get the injected `execFileSync` and return strings, timeout/maxBuffer pass-through, the tty set and the orphan rule, the lsof and `/proc` readers, the sqlite backend choice, CLI argv and a real `node:sqlite` query, notify on both halves, the env seams on linux (node children), the store's exemption and darwin-only os-degraded card, openApp's re-stat, openUrl's `killed`, inhibitSleep argv, spawnCounts, defaultPlatform, fallbackLocale, `requireNeeds`: an unmet or unknown need exits 77) + `probe-platform-smoke` (one isolated server: `/api/capabilities` with `adapter.installed`, a terminal's echoed marker through the probe read route, the adapter's cwd/tty/open-files readers on that shell) + the ↳ row of what you changed | ~1s + ~3s |
| ↳ `exec*`, `processes`, the locale rule | + `probe-platform-sites` (unit: the agents', session service's and ptyhost re-adoption's sync `ps`/`lsof`/`sqlite3` sites stay sync through the adapter) + the recovery/process row in [agents.md](agents.md#verification-gates) + the `leak-monitor.js` row in [process-hygiene.md](process-hygiene.md#verification-gates) + `probe-unit.sh claude-session-service` + the `terminal-host.js` row in [terminal-backend.md](terminal-backend.md#verification-gates) | ~15 min |
| ↳ `notify`, `removeNotification` | + `scripts/probe-notif-all.sh` | ~2.5 min |
| ↳ `openUrl`, `openApp`, `steerBrowserTab` | + `probe-browser-steer` + `npm run probe:linear-inbox` (`/api/linear/open`) + `npm run probe:notion` (`/api/notion/open`) | ~2s + ~4.3s + ~1s |
| ↳ `sqliteQuery*` | + `probe-platform-sites` + `probe-whatsapp` + `npm run probe:usage` (the usage plugin's `cursor-usage.js`) + the recovery/process row in [agents.md](agents.md#verification-gates) (`agent-recovery.js`) | ~1s + ~7s + ~4 min |
| ↳ `inhibitSleep` | + `probe-sleep-inhibitor` (the injected spawn and the adapter path, darwin and linux argv) | <1s |
| `scripts/probe-platform.mjs` | `probe-platform` (unit tier) | ~1s |
| `scripts/probe-platform-sites.mjs` | `probe-platform-sites` (unit tier; it evaluates `terminal-host.js`'s `rediscoverPtyhostSessions` source with its free names stubbed, so a new free name there needs a stub) | <1s |
| `scripts/probe-platform-smoke.mjs` | `probe-platform-smoke` (terminal tier: macOS here and in CI's `integration-macos`; Linux in `nightly.yml`'s `ubuntu-full`) | ~3s |
