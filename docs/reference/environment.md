# Environment reference

Generated from `config/schema.js` by `npm run config:gen`; do not edit it
by hand. `probe-env-example` fails when it is stale. The template for your
`.env.local` is [`.env.example`](../../.env.example), generated with it: the
setting and integration names an env file may set. This page lists every name
the app reads, exports to the shells and agents it starts, or no longer reads.

## How a value is read

- **Two spellings.** Every `SCRIPTORIUM_X` also reads as `REPORT_VIEWER_X`, the
  older spelling, in the shell and in an env file alike. Set one spelling per
  name: when one layer (the shell, or one env file) sets both and they differ,
  the `SCRIPTORIUM_` value wins with a warning, and for an *isolation key* the
  server refuses to start. Across layers the order below decides, whatever the
  spelling. Unprefixed names (`PORT`, `SLACK_API_TOKEN`, ...) have one
  spelling plus any listed alias.
- **Precedence.** The process environment (your shell, or the service's plist)
  beats the env files, in either spelling, and an already-set variable wins
  even when it is empty (`""`). The env files are `.env.local`, then
  `.env`, in the checkout (`SCRIPTORIUM_ENV_FILES` names others). An unset
  name takes its default, and so does a value its type refuses, with a warning.
- **Credentials** (the rows marked *secret*) are read from the shell, then the
  env files (the primary instance only), then `secrets.json` in the state
  dir, which the server fills once from `.env.local`. So deleting or
  blanking a credential's env line does not disconnect it: the stored copy
  stays in use. `node scripts/secrets.mjs status` names the layer each one
  comes from; to drop a stored one, delete its key from `secrets.json` while
  the server is stopped.
- **Env-file syntax.** A value runs to the end of its line. In an unquoted
  value a `#` at the start or after whitespace starts a comment (`FOO=1 # on`
  is `1`; `FOO=a#b` is `a#b`). One surrounding quote pair is stripped and its
  inside kept, `#` included.
- **Restart** the server after an edit: `scripts/server.sh restart` checks
  that the code loads, then restarts.
- **What children see.** No name an env file sets, no credential and no
  `SCRIPTORIUM_`/`REPORT_VIEWER_` name of yours reaches the shells and agents
  the app starts; the names under "Exported to children" below are the ones
  the app sets there itself, among them the resolved agent CLI paths as
  `REPORT_VIEWER_REAL_CLAUDE`, `REPORT_VIEWER_REAL_CODEX` and
  `REPORT_VIEWER_REAL_AGENT`.
- **Turning a feature on.** A yes/no flag reads `1`, `true`, `on` or `yes`
  (any case) as on and `0`, `false`, `off` or `no` as off; any other
  value is a warning and the flag keeps its default. The features that reach
  outside the app (another app's data, the Keychain, a real account, other
  processes, the Mac's sleep) default to off; the few that are on by default
  say so in their description. `SCRIPTORIUM_SLEEP_INHIBITOR` is not a yes/no
  flag: it takes `1` or `ac`, or `display`.

## Shell-only names

These names are never read from an env file: `.env.local` is shared by every
worktree of a checkout and read by every dev and probe server, so a line there
would point them all at one state dir, open a competing Slack connection, aim
the leak sweep at the live terminals or run agents with permissions bypassed.
Set them in the shell that starts the server, or in the service's plist. An
env-file line for one is ignored with a warning, and `probe-config-env` also
fails when the checkout's `.env.local` sets one.

- `NODE_V8_COVERAGE`: Node writes V8 coverage into this dir (npm run coverage); stripped from shells, agents, tools and git, kept for a server this one boots; unset: no coverage.
- `PORT`: HTTP port the server binds on 127.0.0.1 (also the OS-notification click URL); unset: 3777.
- `SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO`: Resumes an agent whose permission mode is unrecorded in bypass mode; unset: ask mode (shell env only).
- `SCRIPTORIUM_AGENT_STATE`: Agent turn state: legacy (screen rules), shadow (legacy + hooks-first evidence in agent-state-shadow.json) or hooks; unset: shadow (shell env only).
- `SCRIPTORIUM_DEV_ALLOW_UPSTREAM`: Lets a dev instance reach real upstreams (Slack, Linear, Google, Anthropic) with credentials it was given; ignored on primary and probe; unset: loopback only.
- `SCRIPTORIUM_DEV_SLACK_SOCKET`: 1: scripts/dev.sh opts a dev server into real upstreams (it sets DEV_ALLOW_UPSTREAM); the server ignores it
- `SCRIPTORIUM_ENV_FILES`: Probe-only env files to load, highest priority first (:-separated); unset: &lt;checkout>/.env.local then .env.
- `SCRIPTORIUM_LEAK_SWEEP`: Forces the leak monitor sweep on (1) or off (0); unset: on only for the primary instance (shell env only).
- `SCRIPTORIUM_LOG_LEVEL`: Least severe server log line written: debug, info, warn or error (protocol lines always print); unset: info (shell env only).
- `SCRIPTORIUM_LOG_MAX_BYTES`: The service log (launchd.{out,err}.log, logs/server.log, logs/service.{out,err}.log, when it is the server's own O_APPEND stdout or stderr) past this many bytes is copied to &lt;name>.1 and emptied, checked at boot and every 10 minutes; unset or 0: 10 MiB (10485760); floor 1 MiB (shell env or settings.json).
- `SCRIPTORIUM_MODE`: primary|dev|probe; unset: dev in a linked git worktree, else primary (an invalid value runs as dev)
- `SCRIPTORIUM_REVIEWS_CODEX_BYPASS`: Launches Reviews' Codex with approvals and sandbox off. Unset: workspace-write sandbox, on-request approvals.
- `SCRIPTORIUM_STATE_DIR`: Where this instance keeps its state; unset: the checkout's .logs if it holds state or is a linked worktree, else the per-user app dir
- `SCRIPTORIUM_TEST_ASSET_SALT`: Probe seam: mixed into /api/config assetVersion, so a restart with a new value reads as new page code (probe mode off the default state dir only; 5.9). Unset: nothing mixed in.
- `SCRIPTORIUM_TEST_ASSUME_CLONE`: Probe seam: an unset MODE resolves as in a plain clone (primary) though the checkout is a linked worktree; unset: off.
- `SCRIPTORIUM_TEST_DTACH_PROBE_DELAY_MS`: Probe seam: holds a legacy dtach liveness probe's result this many ms (probe mode only); unset: 0.
- `SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS`: Probe seam: ms each new ptyhost daemon keeps its cached HISTORY frame after its last send drains or closes (1..2^31-1), passed as --history-cache-ttl-ms (probe mode off the default state dir only). Unset: 30 s.
- `SCRIPTORIUM_TEST_IDLE_HIBERNATE_MS`: Probe seam: idle hibernation's quiet window in ms (min 200) while IDLE_HIBERNATE_HOURS is set; the sweep runs every max(100, ms/4) (probe mode only). Unset: the hours, 5-minute sweep.
- `SCRIPTORIUM_TEST_MIRROR_EVICT_MS`: Probe seam: mirror eviction's idle window in ms (min 200) while MIRROR_IDLE_EVICT_MIN or MIRROR_BUDGET_MB is set; the sweep runs every max(100, ms/4) (probe mode off the default state dir only). Unset: the minutes, 60 s sweep.
- `SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT`: Probe seam: with TEST_PROCESS_SEAMS on a probe instance, leaves a rejection unhandled during module load (a failed boot); process env only.
- `SCRIPTORIUM_TEST_PROCESS_SEAMS`: Probe seam: on a probe instance, mounts POST /api/_test/process/reject and /invariant (the error policy); process env only.
- `SCRIPTORIUM_TEST_PTYHOST_HELLO_V`: Probe seam: the protocol version each new ptyhost daemon reports in HELLO, passed as --test-hello-v (probe mode off the default state dir only). Unset: the daemon's own.
- `SCRIPTORIUM_TEST_RETENTION_HOLD_MS`: Probe seam: holds a retention pass this many ms before each remove or trim (probe mode only); unset: 0.
- `SCRIPTORIUM_UPDATE_NPM`: Probe seam: the command scripts/update.sh runs for npm (split on whitespace; ci or rebuild appended; probe-update's fake); read by the script only. Unset: npm.
- `SCRIPTORIUM_UPDATE_RESTART`: Probe seam: the command scripts/update.sh runs for scripts/service.sh (split on whitespace; restart --label &lt;label> appended; required in probe mode); read by the script only. Unset: scripts/service.sh.

## Instance mode (`SCRIPTORIUM_MODE`)

One server owns a state dir, and its mode says whether it may reach live state:

- `primary`: your everyday instance. It reads credentials and integration
  lines from the env files, connects to Slack and runs the opt-in features you
  turned on.
- `dev`: an isolated instance (`scripts/dev.sh` sets it). It ignores the env
  files' credential and integration lines, reaches only loopback upstreams
  (unless its shell sets `SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1`), and most opt-in
  features also need their test seam (a fixture or a fake binary) to run there.
  `SCRIPTORIUM_CODEX_LIVE_USAGE` has no seam and reads your real account on
  any instance (set it in the primary's plist, not `.env.local`). The top bar
  shows a `dev` badge that names what is off.
- `probe`: what the probe harness sets; like `dev`, and only loopback
  upstreams, ever.

Unset or empty, the mode is structural: `dev` when the server runs from a
linked git worktree (its `.git` is a file), else `primary`. Any other value
runs as `dev` with a warning. It is a shell-only name, so a worktree that
shares your `.env.local` can never claim to be the primary. The server logs
`[boot] instance mode=<m> source=<s> port=<p>` and serves the mode and its
reason at `/api/config` (`instance`).

## Settings

What most installs set: ports, paths, agent binaries and the opt-in features.

| Name | Also read as | Type | Default | Where | Description |
|---|---|---|---|---|---|
| `PORT` | — | int | `3777` | **shell only** | HTTP port the server binds on 127.0.0.1 (also the OS-notification click URL); unset: 3777. |
| `REPORTS_DIR` | — | path | — | shell or env file | Root of per-ticket generated reports the auto-open watcher scans, resolved absolute. Unset: no root, no watcher. |
| `SCRIPTORIUM_AGENT_FORK` | `REPORT_VIEWER_AGENT_FORK` | bool | `true` | shell or env file | Shows the agent chip's Fork button and accepts fork requests (claude, codex); 0 turns it off; on when unset. |
| `SCRIPTORIUM_AGENT_PATH` | `REPORT_VIEWER_REAL_AGENT`, `REPORT_VIEWER_AGENT_PATH`, `SCRIPTORIUM_REAL_AGENT` | path | — | shell or env file | The Cursor agent CLI the shims run (an empty spelling counts as unset); unset: ~/.local/bin/agent, then cursor-agent on the PATH |
| `SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO` | `REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO` | bool | `false` | **shell only** | Resumes an agent whose permission mode is unrecorded in bypass mode; unset: ask mode (shell env only). |
| `SCRIPTORIUM_AGENT_STATE` | `REPORT_VIEWER_AGENT_STATE` | enum (custom parse) | `shadow` | **shell only** | Agent turn state: legacy (screen rules), shadow (legacy + hooks-first evidence in agent-state-shadow.json) or hooks; unset: shadow (shell env only). |
| `SCRIPTORIUM_ALLOWED_HOSTS` | `REPORT_VIEWER_ALLOWED_HOSTS` | list (,-separated) | `(empty)` | shell or env file | Extra host:port values the trust wall answers beyond loopback on PORT (lowercased); unset: loopback only. |
| `SCRIPTORIUM_API_AUTH` | `REPORT_VIEWER_API_AUTH` | one of off, report, enforce | — | shell or env file (env file: primary, dev only) | The API token check (api-token.js): off, report (log callers without the token, refuse none) or enforce (refuse them; npm run open authorizes a browser); unset: enforce, off in probe mode |
| `SCRIPTORIUM_BASE_URL` | `REPORT_VIEWER_BASE_URL` | url | — | shell or env file | Public base URL: its host/origin pass the trust wall and it roots OS-push deep links; unset: http://localhost:&lt;PORT>. |
| `SCRIPTORIUM_CLAUDE_PATH` | `REPORT_VIEWER_REAL_CLAUDE`, `REPORT_VIEWER_CLAUDE_PATH`, `REPORT_VIEWER_CLAUDE_BIN`, `SCRIPTORIUM_REAL_CLAUDE`, `SCRIPTORIUM_CLAUDE_BIN` | path | — | shell or env file | The claude CLI the shims run (an empty spelling counts as unset); unset: the first claude on the PATH, then the known dirs |
| `SCRIPTORIUM_CODEX_EFFORT` | `REPORT_VIEWER_CODEX_EFFORT` | string | — | shell or env file | Codex model_reasoning_effort the terminal wrapper and Reviews pin (e.g. ultra); unset: the user's Codex config decides. |
| `SCRIPTORIUM_CODEX_LEGACY_OVERRIDES` | `REPORT_VIEWER_CODEX_LEGACY_OVERRIDES` | bool | `false` | shell or env file | Codex wrapper also renders tui.status_line, an empty terminal title and notify=[]; unset: the user's Codex config. |
| `SCRIPTORIUM_CODEX_MODEL` | `REPORT_VIEWER_CODEX_MODEL` | string | — | shell or env file | --model for app-internal Codex runs (Ask Slack, window descriptions); unset: the CLI's built-in default. |
| `SCRIPTORIUM_CODEX_PATH` | `REPORT_VIEWER_REAL_CODEX`, `REPORT_VIEWER_CODEX_PATH`, `SCRIPTORIUM_REAL_CODEX` | path | — | shell or env file | The codex CLI the shims run (an empty spelling counts as unset); unset: the first codex on the PATH, then the known dirs |
| `SCRIPTORIUM_CSP` | `REPORT_VIEWER_CSP` | one of enforce, report-only | — | shell or env file | The app page's Content-Security-Policy: report-only logs violations as [csp] lines without blocking them (the escape hatch if the policy blocks something you need); unset: enforce |
| `SCRIPTORIUM_CURSOR_HOOKS` | `REPORT_VIEWER_CURSOR_HOOKS` | bool | `false` | shell or env file | Merges the app's Cursor CLI hooks into the user's hooks.json, only when ~/.cursor exists; unset: off. |
| `SCRIPTORIUM_DAY_START_HOUR` | `REPORT_VIEWER_DAY_START_HOUR` | int 0..23 | `0` | shell or env file | The hour a WAKE "day" starts, 0-23: a bare `d` (4d) rounds down to it; served as /api/config.dayStartHour. Unset: 0 (midnight). |
| `SCRIPTORIUM_DEFAULT_PROJECT_DIR` | `REPORT_VIEWER_DEFAULT_PROJECT_DIR` | path | — | shell or env file | Where pickers and new terminals start, the repo ticket worktrees come from, and a file root; unset: the home dir |
| `SCRIPTORIUM_FE_AUTO_RELOAD` | `REPORT_VIEWER_FE_AUTO_RELOAD` | bool | `true` (`false` on an install from before 5.13) | shell or env file | After a restart into new page code, a hidden tab holding no draft reloads itself (after a 2-10 s jitter) instead of only showing the Reload banner (served as /api/config autoReload); unset: on (off on an install from before 5.13). |
| `SCRIPTORIUM_FILE_ROOTS` | `REPORT_VIEWER_FILE_ROOTS` | list (:-separated) | — | shell or env file | Allowed roots for the file API wall (:-separated); unset: $HOME, the default project dir if set and present, and the workspaces root. |
| `SCRIPTORIUM_GITHUB_LOGIN_SUFFIX` | `REPORT_VIEWER_GITHUB_LOGIN_SUFFIX` | string | `(empty)` | shell or env file | A suffix Reviews strips from GitHub logins in author names (an org's managed-user suffix); unset: none |
| `SCRIPTORIUM_IDLE_HIBERNATE_HOURS` | `REPORT_VIEWER_IDLE_HIBERNATE_HOURS` | int 0..720 | `0` | shell or env file | Hibernates a terminal nobody viewed and that printed nothing for this many hours, when only its shell or a resumable agent runs (a 5-minute sweep, at most 4 each); 0: off. Unset: 0. |
| `SCRIPTORIUM_LEAK_KILL` | `REPORT_VIEWER_LEAK_KILL` | bool | `false` | shell or env file | Lets the leak sweep SIGKILL the runaway process tier; unset: the sweep only observes (cards). |
| `SCRIPTORIUM_LOG_LEVEL` | `REPORT_VIEWER_LOG_LEVEL` | one of debug, info, warn, error | `info` | **shell only** | Least severe server log line written: debug, info, warn or error (protocol lines always print); unset: info (shell env only). |
| `SCRIPTORIUM_LOG_MAX_BYTES` | `REPORT_VIEWER_LOG_MAX_BYTES` | bytes 1048576.. | `10485760` | **shell only** | The service log (launchd.{out,err}.log, logs/server.log, logs/service.{out,err}.log, when it is the server's own O_APPEND stdout or stderr) past this many bytes is copied to &lt;name>.1 and emptied, checked at boot and every 10 minutes; unset or 0: 10 MiB (10485760); floor 1 MiB (shell env or settings.json). |
| `SCRIPTORIUM_MIRROR_BUDGET_MB` | `REPORT_VIEWER_MIRROR_BUDGET_MB` | int 0..1048576 | `512` (`0` on an install from before 5.13) | shell or env file | MiB all server mirrors may hold before the sweep frees exited, hibernated or dead ones, least recently viewed first (live ones count, never freed); 0: off. Unset: 512 (0 on an install from before 5.13). |
| `SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN` | `REPORT_VIEWER_MIRROR_IDLE_EVICT_MIN` | int 0..10080 | `30` (`0` on an install from before 5.13) | shell or env file | Frees the server mirror of an exited, hibernated or dead terminal nobody viewed for this many minutes (the next view reseeds it from the transcript; a 60 s sweep); 0: off. Unset: 30 (0 on an install from before 5.13). |
| `SCRIPTORIUM_NOTIF_OS` | `REPORT_VIEWER_NOTIF_OS` | bool | `true` | shell or env file | Fires native OS notifications; 0 skips the fire but still writes the NOTIF_OS_LOG record; unset: on. |
| `SCRIPTORIUM_NOTIF_OS_SOUND` | `REPORT_VIEWER_NOTIF_OS_SOUND` | string | `Glass` | shell or env file | macOS sound name for OS notifications ("default" = the system alert; set empty = silent); unset: Glass. |
| `SCRIPTORIUM_REQUEST_RUNLOG_DAYS` | `REPORT_VIEWER_REQUEST_RUNLOG_DAYS` | int 0..3650 | `30` (`0` on an install from before 5.13) | shell or env file | Retention deletes the run logs of a merged, followed-up, failed or complete request last updated more than this many days ago; 0: off. Unset: 30 (0 on an install from before 5.13). |
| `SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES` | `REPORT_VIEWER_REQUEST_RUNLOG_MAX_BYTES` | bytes | `8388608` (`0` on an install from before 5.13) | shell or env file | A Requests run log at this many bytes moves to &lt;run>.log.1 (replacing the older one) and a fresh log starts, so a run keeps at most twice this; 0: no cap. Unset: 8 MiB (0 on an install from before 5.13). |
| `SCRIPTORIUM_RETENTION` | `REPORT_VIEWER_RETENTION` | one of enforce, report | `enforce` (`report` on an install from before 5.13) | shell or env file | enforce: the daily pass removes and trims what the storage budgets name; report: it only lists them (Apply now still acts). Unset: enforce (report on an install from before 5.13). |
| `SCRIPTORIUM_REVIEWS_CODEX_BYPASS` | `REPORT_VIEWER_REVIEWS_CODEX_BYPASS` | bool | `false` | **shell only** | Launches Reviews' Codex with approvals and sandbox off. Unset: workspace-write sandbox, on-request approvals. |
| `SCRIPTORIUM_SLEEP_INHIBITOR` | `REPORT_VIEWER_SLEEP_INHIBITOR` | enum (custom parse) | `off` | shell or env file | Keeps the host awake while an agent works: ac (on AC power) or display (screen too); live instance only. Unset: off. |
| `SCRIPTORIUM_STATE_DIR` | `REPORT_VIEWER_STATE_DIR` | path | — | **shell only** | Where this instance keeps its state; unset: the checkout's .logs if it holds state or is a linked worktree, else the per-user app dir *(isolation key)* |
| `SCRIPTORIUM_TASKS` | `REPORT_VIEWER_TASKS` | bool | `false` | shell or env file | Enables the WAKE task system (store, sweep, tasks.json, Slack wake watches); unset: off. |
| `SCRIPTORIUM_TERMINAL_HARD_CAP` | `REPORT_VIEWER_TERMINAL_HARD_CAP` | int 0..10000 | `0` | shell or env file | Open terminals at which POST /api/terminals answers 429 terminal-cap until one is closed or hibernated; 0: off. Unset: 0. |
| `SCRIPTORIUM_TERMINAL_LOCALE` | `REPORT_VIEWER_TERMINAL_LOCALE` | string | — | shell or env file | The shells' LANG/LC_CTYPE; unset or blank: the server's launched LC_ALL, then LANG, the first ending in UTF-8 (or utf8), else en_US.UTF-8. scripts/service.sh install writes the installer's UTF-8 LANG here. |
| `SCRIPTORIUM_TERMINAL_PASS_ENV` | `REPORT_VIEWER_TERMINAL_PASS_ENV` | list (,-separated) | `(empty)` | shell or env file | Env names every child keeps (terminal, agent and tool alike) though the schema rule drops them, comma-separated; each from the launch env, else an env file; a credential or instance name (isolation, shell-env-only, primary-only or instance.* row) is skipped with a warning. Unset: none. |
| `SCRIPTORIUM_TERMINAL_SOFT_CAP` | `REPORT_VIEWER_TERMINAL_SOFT_CAP` | int 0..10000 | `20` (`0` on an install from before 5.13) | shell or env file | Open terminals past which one system card suggests Close or Hibernate (once per crossing); 0: off. Unset: 20 (0 on an install from before 5.13). |
| `SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES` | `REPORT_VIEWER_TRANSCRIPT_BUDGET_BYTES` | bytes | `2147483648` (`0` on an install from before 5.13) | shell or env file | Total transcript bytes retention trims down to, oldest exited terminal first; 0: off. Unset: 2 GiB (0 on an install from before 5.13). |
| `SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS` | `REPORT_VIEWER_TRANSCRIPT_IDLE_DAYS` | int 0..3650 | `14` (`0` on an install from before 5.13) | shell or env file | Retention trims an exited terminal's transcript idle this many days to its last TRANSCRIPT_IDLE_TAIL_BYTES; 0: off. Unset: 14 (0 on an install from before 5.13). |
| `SCRIPTORIUM_WEBGL` | `REPORT_VIEWER_WEBGL` | bool | `false` | shell or env file | Renders terminals with the xterm WebGL addon (DOM fallback per terminal on failure); unset: off (DOM renderer). |
| `SCRIPTORIUM_WORKSPACES_DIR` | `REPORT_VIEWER_WORKSPACES_DIR` | path | — | shell or env file | Root for new workspace dirs and home folders. Unset: &lt;state dir>/workspaces, or ~/scriptorium-workspaces if in-checkout. |

## Integrations

Credentials and switches for Slack, Linear, Gmail, GitHub Reviews, usage reads and the desktop apps. The in-app Connect forms store the credentials in the state dir's secrets.json.

| Name | Also read as | Type | Default | Where | Description |
|---|---|---|---|---|---|
| `ANTHROPIC_ADMIN_KEY` | — | secret | — | shell or env file (env file: primary only) | Anthropic admin API key for the usage widget's cost read; empty: no cost row *(secret)* |
| `ANTHROPIC_COST_WORKSPACE_ID` | — | secret | — | shell or env file (env file: primary only) | The Anthropic workspace whose cost the usage widget reads *(secret)* |
| `GMAIL_NOTIF_QUERY` | — | string | `in:inbox is:unread` | shell or env file | Gmail search query that defines the unread notification set; unset uses "in:inbox is:unread". |
| `GMAIL_OAUTH_CLIENT_ID` | — | secret | — | shell or env file (env file: primary only) | Google OAuth client id for Gmail and Calendar *(secret)* |
| `GMAIL_OAUTH_CLIENT_SECRET` | — | secret | — | shell or env file (env file: primary only) | Google OAuth client secret for Gmail and Calendar *(secret)* |
| `LINEAR_API_KEY` | `LINEAR_API_TOKEN` | secret | — | shell or env file (env file: primary only) | Linear personal API key; empty: Linear off *(secret)* |
| `LINEAR_WORKSPACE` | — | string | — | shell or env file | Linear workspace URL slug for the inbox link and issue links built from a bare ticket ID; unset uses the API's org urlKey. |
| `SCRIPTORIUM_CLAUDE_ACCOUNTS` | `REPORT_VIEWER_CLAUDE_ACCOUNTS` | bool | `false` | shell or env file (env file: primary only) | Enables cswap Claude account routing when the cswap file exists; isolated also needs CSWAP_PATH; unset: off. |
| `SCRIPTORIUM_CLAUDE_USAGE` | `REPORT_VIEWER_CLAUDE_USAGE` | bool | `false` | shell or env file (env file: primary only) | The usage plugin's claudeOauth feature: the Claude usage read (the Keychain token, or ~/.claude/.credentials.json off macOS, to the usage API); isolated also needs CLAUDE_USAGE_URL; unset: off. |
| `SCRIPTORIUM_CODEX_LIVE_USAGE` | `REPORT_VIEWER_CODEX_LIVE_USAGE` | bool | `false` | shell or env file (env file: primary only) | The usage plugin's codexLive feature: the live Codex rate-limit read (codex app-server) and monthly credit analytics; unset: rollout files only. |
| `SCRIPTORIUM_CSWAP_PATH` | `REPORT_VIEWER_CSWAP_PATH` | path | — | shell or env file (env file: primary only) | cswap executable for Claude account routing; set also lets an isolated instance enable it; unset: ~/.local/bin/cswap. |
| `SCRIPTORIUM_CURSOR_USAGE` | `REPORT_VIEWER_CURSOR_USAGE` | bool | `false` | shell or env file (env file: primary only) | The usage plugin's cursor feature: the Cursor usage read (Keychain token to the dashboard API); isolated also needs the fixture; unset: off. |
| `SCRIPTORIUM_GCAL` | `REPORT_VIEWER_GCAL` | bool | `false` | shell or env file (env file: primary only) | Turns the Calendar integration on or off, at once (no restart); unset: settings.json decides. |
| `SCRIPTORIUM_GMAIL` | `REPORT_VIEWER_GMAIL` | bool | `false` | shell or env file (env file: primary only) | Turns the Gmail integration on or off, at once (no restart); unset: settings.json decides. |
| `SCRIPTORIUM_GMAIL_OPEN_NATIVE` | `REPORT_VIEWER_GMAIL_OPEN_NATIVE` | bool | `true` | shell or env file | On macOS, a Gmail click focuses the open Gmail tab of a Chrome-family default browser; 0 lets the page open a tab. |
| `SCRIPTORIUM_LINEAR` | `REPORT_VIEWER_LINEAR` | bool | `false` | shell or env file (env file: primary only) | Turns the Linear integration on or off, at once (no restart); unset: settings.json decides. |
| `SCRIPTORIUM_LINEAR_DESKTOP_OPEN` | `REPORT_VIEWER_LINEAR_DESKTOP_OPEN` | bool | `false` | shell or env file (env file: primary only) | Opens linear.app links in the Linear desktop app (macOS, primary instance only); unset: the web app opens. |
| `SCRIPTORIUM_NOTION_DESKTOP_OPEN` | `REPORT_VIEWER_NOTION_DESKTOP_OPEN` | bool | `false` | shell or env file (env file: primary only) | Opens Notion page links in the Notion desktop app (macOS, primary instance only); unset: the browser opens them. |
| `SCRIPTORIUM_PLUGIN_GOOGLE` | `REPORT_VIEWER_PLUGIN_GOOGLE` | bool | `false` | shell or env file (env file: primary only) | 0 turns the google plugin (the Gmail and Calendar chips) off at boot; unset: on, with Gmail and Calendar each gated live by integrations.gmail.enabled and integrations.gcal.enabled. |
| `SCRIPTORIUM_PLUGIN_USAGE` | `REPORT_VIEWER_PLUGIN_USAGE` | bool | `false` | shell or env file (env file: primary only) | Turns on the usage plugin (the top-bar usage bar: Codex rollouts, plus each provider its own row turns on, which also turns the plugin on); 0 turns it off with every provider. Unset: on when a provider row is on, else off. |
| `SCRIPTORIUM_PR_REVIEWS` | `REPORT_VIEWER_PR_REVIEWS` | bool | `false` | shell or env file (env file: primary only) | Polls GitHub for review requests (the Reviews page); an isolated instance also needs PR_REVIEWS_GH; unset: off. |
| `SCRIPTORIUM_PR_REVIEWS_GH` | `REPORT_VIEWER_PR_REVIEWS_GH` | path | — | shell or env file (env file: primary only) | GitHub CLI binary for Reviews; an isolated =1 needs it set. Unset: Homebrew gh if present, else gh on PATH. |
| `SCRIPTORIUM_REPORTS_WATCH` | `REPORT_VIEWER_REPORTS_WATCH` | bool | `true` | shell or env file (env file: primary only) | Runs the auto-open watcher over REPORTS_DIR; 0 turns it off. Unset: on whenever REPORTS_DIR is set. |
| `SCRIPTORIUM_REQUESTS` | `REPORT_VIEWER_REQUESTS` | bool | `false` | shell or env file (env file: primary only) | Turns on the requests plugin: the Requests console (autonomous bypass-mode agents that merge into this checkout). Unset: off; its /api/requests paths answer the plugin host's 503. The Restart route is core's either way. |
| `SCRIPTORIUM_SLACK` | `REPORT_VIEWER_SLACK` | bool | `false` | shell or env file (env file: primary only) | Turns the Slack integration on or off, at once (no restart); unset: settings.json decides. |
| `SCRIPTORIUM_SLACK_DESKTOP_OPEN` | `REPORT_VIEWER_SLACK_DESKTOP_OPEN` | bool | `false` | shell or env file (env file: primary only) | Opens Slack links in the desktop app (macOS, live instance only). Unset: the browser opens the https link. |
| `SCRIPTORIUM_TICKET_WORKTREES` | `REPORT_VIEWER_TICKET_WORKTREES` | bool | `false` | shell or env file (env file: primary only) | Turns on the ticket-worktrees plugin: a ticket's terminal button opens its git worktree. Unset: off (no ticket buttons; the base dir). |
| `SCRIPTORIUM_TICKET_WORKTREES_REPO` | `REPORT_VIEWER_TICKET_WORKTREES_REPO` | path | `(empty)` | shell or env file (env file: primary only) | The repo ticket worktrees are looked up in after a workspace's or team's own (a leading ~ is your home); unset: the default project dir. |
| `SCRIPTORIUM_WECHAT` | `REPORT_VIEWER_WECHAT` | bool | `false` | shell or env file (env file: primary only) | Shows the WeChat unread chip from the Dock badge; an isolated =1 also needs the fixture. Unset: off. |
| `SCRIPTORIUM_WHATSAPP` | `REPORT_VIEWER_WHATSAPP` | bool | `false` | shell or env file (env file: primary only) | Shows the WhatsApp unread chip from its local chat store; an isolated =1 needs both fixtures. Unset: off. *(isolation key)* |
| `SCRIPTORIUM_WINDOW_DESCRIPTIONS` | `REPORT_VIEWER_WINDOW_DESCRIPTIONS` | bool | `false` | shell or env file (env file: primary only) | Window hover descriptions from transcript digests via Codex (Claude fallback); isolated =1 needs _CODEX. Unset: off. |
| `SCRIPTORIUM_WINDOW_DESCRIPTIONS_CLAUDE` | `REPORT_VIEWER_WINDOW_DESCRIPTIONS_CLAUDE` | path | — | shell or env file (env file: primary only) | Claude binary for the window-description fallback (cswap routing only). Unset: the resolved claude binary. |
| `SCRIPTORIUM_WINDOW_DESCRIPTIONS_CODEX` | `REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX` | path | — | shell or env file (env file: primary only) | Codex binary for window descriptions; set, it enables an isolated =1. Unset: the resolved codex binary. |
| `SLACK_API_TOKEN` | `SLACK_API_KEY` | secret | — | shell or env file (env file: primary only) | Slack user token (xoxp) for the Messages backend and notifications; empty: Slack off *(secret)* |
| `SLACK_APP_TOKEN` | — | secret | — | shell or env file (env file: primary only) | Slack app-level token (xapp) for Socket Mode; empty: no Socket Mode *(secret)* |
| `SLACK_RELAY_TOKEN` | — | secret | — | shell or env file (env file: primary only) | The bearer token the Slack events relay checks; rides with SLACK_RELAY_URL *(secret)* |
| `SLACK_RELAY_URL` | — | secret | — | shell or env file (env file: primary only) | The Slack events relay's WebSocket URL; empty: events arrive over Socket Mode only *(secret)* |

## Tuning

Timers, caps and thresholds. The defaults are what the app is tested with; change one only to work around a measured problem.

| Name | Also read as | Type | Default | Where | Description |
|---|---|---|---|---|---|
| `GCAL_EVENTS_CACHE_TTL_MS` | — | ms | `60000` | shell or env file | Calendar events cache TTL in ms for each served day; 0 or unset uses 60000. |
| `GMAIL_NOTIF_CACHE_TTL_MS` | — | ms | `12000` | shell or env file | Gmail notification source-cache TTL in ms; 0 or unset uses 12000. |
| `LINEAR_INBOX_CACHE_TTL_MS` | — | ms | `20000` | shell or env file | Linear Inbox read cache TTL in ms; 0 or unset uses 20000. |
| `LINEAR_NOTIF_CACHE_TTL_MS` | — | ms | `12000` | shell or env file | Linear notification source-cache TTL in ms; 0 or unset uses 12000. |
| `LINEAR_PLAN_CACHE_TTL_MS` | — | ms | `45000` | shell or env file | Linear Plan (assigned-issue graph) cache TTL in ms; 0 or unset uses 45000. |
| `SCRIPTORIUM_AGENT_FINISH_DEBOUNCE_MS` | `REPORT_VIEWER_AGENT_FINISH_DEBOUNCE_MS` | ms (custom parse) | `8000` | shell or env file | Holds an agent work-complete notification this many ms to coalesce phases; 0 fires at once; unset 8000. |
| `SCRIPTORIUM_AGENT_PS_TTL_MS` | `REPORT_VIEWER_AGENT_PS_TTL_MS` | ms (custom parse) | `500` | shell or env file | TTL in ms of the memoized ps process-tree snapshot agent recovery shares per pass; 0 disables the memo; unset: 500. |
| `SCRIPTORIUM_AGENT_STOP_CLASSIFIER` | `REPORT_VIEWER_AGENT_STOP_CLASSIFIER` | enum (custom parse) | `english` | shell or env file | Reads an agent Stop's final message for waiting/running (English only); off reads none, hooks and screen decide; unset: english. |
| `SCRIPTORIUM_AI_FINISH_FALLBACK_MS` | `REPORT_VIEWER_AI_FINISH_FALLBACK_MS` | ms | `120000` | shell or env file | Safety-net ms before a hook-capable agent turn counts as finished without its stop signal; unset 120000. |
| `SCRIPTORIUM_AI_HISTORY_RECALL_MS` | `REPORT_VIEWER_AI_HISTORY_RECALL_MS` | ms (custom parse) | `1000` | shell or env file | Window in ms in which Enter after an Up-arrow history recall counts as a non-empty submit; unset 1000. |
| `SCRIPTORIUM_AUTOCOMPACT_PCT` | `REPORT_VIEWER_AUTOCOMPACT_PCT` | pct | — | shell or env file | Context-window percent at which Requests agents auto-compact; unset: CLAUDE_AUTOCOMPACT_PCT_OVERRIDE, else 80. |
| `SCRIPTORIUM_BROWSER_SCROLLBACK` | `REPORT_VIEWER_BROWSER_SCROLLBACK` | int 1000..200000 | `20000` (`50000` on an install from before 5.13) | shell or env file | Scrollback rows each browser terminal keeps (served as /api/config terminalScrollback); unset or 0: 20000 (50000 on an install from before 5.13); clamped to 1000..200000. |
| `SCRIPTORIUM_CODEX_LIVE_TTL_MS` | `REPORT_VIEWER_CODEX_LIVE_TTL_MS` | ms | `1800000` | shell or env file | Minimum ms between live Codex app-server usage reads and credit fetches (attempts); unset 1800000 (30 min). |
| `SCRIPTORIUM_CODEX_ROLLOUT_TRUST_MS` | `REPORT_VIEWER_CODEX_ROLLOUT_TRUST_MS` | ms | `600000` | shell or env file | How long in ms a Codex rollout rate-limit snapshot counts as current usage; unset 600000 (10 min). |
| `SCRIPTORIUM_CURSOR_TURN_SETTLE_MS` | `REPORT_VIEWER_CURSOR_TURN_SETTLE_MS` | ms (custom parse) | `60000` | shell or env file | Ms to wait out a still-busy Cursor footer after a stop hook; 0 keeps only the short fence; unset 60000. |
| `SCRIPTORIUM_FOOTER_ROWS` | `REPORT_VIEWER_FOOTER_ROWS` | int 4.. | `12` | shell or env file | Non-blank bottom screen rows the agent activity heuristic reads as the footer; minimum 4; unset 12. |
| `SCRIPTORIUM_LEAK_CPU_PCT` | `REPORT_VIEWER_LEAK_CPU_PCT` | pct | — | shell or env file | CPU percent at which a tty-less orphaned process becomes a runaway candidate; unset: leak monitor default 75. |
| `SCRIPTORIUM_LEAK_KILL_CPU_PCT` | `REPORT_VIEWER_LEAK_KILL_CPU_PCT` | pct | — | shell or env file | Sustained CPU percent for the leak monitor's auto-kill tier; 0 or unset: the leak monitor's own default, 90. |
| `SCRIPTORIUM_LEAK_MIN_AGE_SEC` | `REPORT_VIEWER_LEAK_MIN_AGE_SEC` | int | — | shell or env file | Age in seconds a foreign terminal daemon must reach before a leak check; unset: leak monitor default 1800. |
| `SCRIPTORIUM_LEAK_SWEEP_MS` | `REPORT_VIEWER_LEAK_SWEEP_MS` | ms 5000.. | — | shell or env file | Interval in ms between leak sweeps, at least 5000; 0 or unset: the leak monitor's own default, 300000 (5 min). |
| `SCRIPTORIUM_LOCK_WAIT_MS` | `REPORT_VIEWER_LOCK_WAIT_MS` | ms (custom parse) | `15000` | shell or env file | How long a boot waits for a live instance lock's holder to exit before refusing (0: refuse at once) |
| `SCRIPTORIUM_MAX_MERGE_RETRIES` | `REPORT_VIEWER_MAX_MERGE_RETRIES` | int 0.. | `2` | shell or env file | Automatic re-runs of a request whose merge failed before it is marked failed; 0 disables retries; unset: 2. |
| `SCRIPTORIUM_MAX_RUNS` | `REPORT_VIEWER_MAX_RUNS` | int 1.. | `7` | shell or env file | Maximum concurrent Requests agent runs (merges stay serialized); unset or 0: 7. |
| `SCRIPTORIUM_MIRROR_DEMAND_HOLD_MS` | `REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS` | ms (custom parse) | `5000` | shell or env file | Max ms a first viewer replay holds the mirror-parse head (boot hold min(1500, this)); 0 or less = off; else 250..20000; unset: 5000. |
| `SCRIPTORIUM_MIRROR_SEED_CONCURRENCY` | `REPORT_VIEWER_MIRROR_SEED_CONCURRENCY` | int 1..16 | `2` | shell or env file | Concurrent background terminal-mirror parses (with LAZY_SEED on); 0 = unbounded; unset: 2. |
| `SCRIPTORIUM_NOTIF_DEGRADED_GRACE_MS` | `REPORT_VIEWER_NOTIF_DEGRADED_GRACE_MS` | ms | — | shell or env file | Grace in ms before a degraded source or stalled widget mints a watchdog card; 0 = none; unset: store default 30000 |
| `SCRIPTORIUM_NOTIF_WAKE_SETTLE_MS` | `REPORT_VIEWER_NOTIF_WAKE_SETTLE_MS` | ms | — | shell or env file | Post-wake/boot window in ms that holds degrade evidence; 0 disarms the wake machinery; unset: store default 120000 |
| `SCRIPTORIUM_PTYHOST_BUFFER_BYTES` | `REPORT_VIEWER_PTYHOST_BUFFER_BYTES` | bytes | `8388608` | shell or env file | Daemon send-backlog cap in bytes before it drops the server link (daemon floor 64 KiB). Unset or 0: 8 MiB. |
| `SCRIPTORIUM_PTYHOST_HANDSHAKE_IDLE_MS` | `REPORT_VIEWER_PTYHOST_HANDSHAKE_IDLE_MS` | ms 50.. | `5000` | shell or env file | Ptyhost handshake idle timeout in ms, reset by progress; mirror read wait is max(5000, 3x). Unset or 0: 5000. |
| `SCRIPTORIUM_PTYHOST_PENDING_INPUT_BYTES` | `REPORT_VIEWER_PTYHOST_PENDING_INPUT_BYTES` | bytes 65536.. | `1048576` | shell or env file | Cap in bytes on input queued for a ptyhost link that is down (min 64 KiB). Unset or 0: 1 MiB. |
| `SCRIPTORIUM_PTYHOST_RESTORE_CONCURRENCY` | `REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY` | int 1..16 | `4` | shell or env file | Live ptyhost daemons re-adopted (handshaking) at once during boot restore, 1..16. Unset or 0: 4. |
| `SCRIPTORIUM_REQUESTS_REAP_IDLE_MS` | `REPORT_VIEWER_REQUESTS_REAP_IDLE_MS` | ms 0.. | `1500000` | shell or env file | Silence in ms before a running request no live run owns is reaped as dead; unset: 1500000 (the 25-min run cap). |
| `SCRIPTORIUM_REQUESTS_REAP_MS` | `REPORT_VIEWER_REQUESTS_REAP_MS` | ms 0.. | `180000` | shell or env file | Interval in ms of the sweep that reaps orphaned running requests; 0 disables; unset: 180000 (3 min). |
| `SCRIPTORIUM_SCREEN_SAMPLE_MS` | `REPORT_VIEWER_SCREEN_SAMPLE_MS` | ms 50.. | `300` | shell or env file | Throttle in ms between agent footer samples of the terminal mirror; unset: 300 |
| `SCRIPTORIUM_SCREEN_SCROLLBACK` | `REPORT_VIEWER_SCREEN_SCROLLBACK` | int 1000.. | `20000` | shell or env file | Scrollback rows each headless screen mirror keeps for reconnect snapshots; unset or 0: 20000; floor 1000. |
| `SCRIPTORIUM_SIGNAL_SPOOL_MAX` | `REPORT_VIEWER_SIGNAL_SPOOL_MAX` | int 1.. | `500` | shell or env file | Max agent signal spool entries kept, oldest dropped past it; unset: 500 |
| `SCRIPTORIUM_SIGNAL_SPOOL_PENDING_GRACE_MS` | `REPORT_VIEWER_SIGNAL_SPOOL_PENDING_GRACE_MS` | ms 3000.. | `5000` | shell or env file | Age in ms before an in-flight .pending spool entry is reclaimed or replayed; unset: 5000 |
| `SCRIPTORIUM_SIGNAL_SPOOL_REPLAY_MS` | `REPORT_VIEWER_SIGNAL_SPOOL_REPLAY_MS` | ms 250.. | `2000` | shell or env file | Interval in ms between signal spool replay passes; unset: 2000 |
| `SCRIPTORIUM_SLACK_CONNECT_TIMEOUT_MS` | `REPORT_VIEWER_SLACK_CONNECT_TIMEOUT_MS` | ms | `10000` | shell or env file | Deadline in ms for apps.connections.open and for the Socket Mode websocket to open; unset: 10000 |
| `SCRIPTORIUM_SLACK_DEAD_MS` | `REPORT_VIEWER_SLACK_DEAD_MS` | ms | `45000` | shell or env file | Total inbound silence in ms before the Socket Mode socket is declared dead; unset: 45000 |
| `SCRIPTORIUM_SLACK_EVENTS_SILENT_MS` | `REPORT_VIEWER_SLACK_EVENTS_SILENT_MS` | ms 0.. | `1200000` | shell or env file | Event silence in ms on a healthy socket with REST-proved misses before the events-stopped card; 0 = off; unset: 20 min |
| `SCRIPTORIUM_SLACK_HEARTBEAT_MS` | `REPORT_VIEWER_SLACK_HEARTBEAT_MS` | ms | `25000` | shell or env file | Socket Mode ping interval in ms for half-open detection; unset: 25000 |
| `SCRIPTORIUM_SLACK_HELLO_TIMEOUT_MS` | `REPORT_VIEWER_SLACK_HELLO_TIMEOUT_MS` | ms | `8000` | shell or env file | Deadline in ms for Slack's hello frame after the Socket Mode socket opens; unset: 8000 |
| `SCRIPTORIUM_SLACK_PACER_BACKGROUND_TIMEOUT_MS` | `REPORT_VIEWER_SLACK_PACER_BACKGROUND_TIMEOUT_MS` | ms | `12000` | shell or env file | Max wait in ms for a background-lane pacer slot; a negative waits unbounded; unset: 12000 |
| `SCRIPTORIUM_SLACK_PACER_INTERACTIVE_TIMEOUT_MS` | `REPORT_VIEWER_SLACK_PACER_INTERACTIVE_TIMEOUT_MS` | ms | `3500` | shell or env file | Max wait in ms for an interactive-lane pacer slot; unset: 3500 |
| `SCRIPTORIUM_SLACK_RECONNECT_BASE_MS` | `REPORT_VIEWER_SLACK_RECONNECT_BASE_MS` | ms | `1000` | shell or env file | Base delay in ms of the Socket Mode reconnect backoff; unset: 1000 |
| `SCRIPTORIUM_SLACK_STABLE_MS` | `REPORT_VIEWER_SLACK_STABLE_MS` | ms | `60000` | shell or env file | Uptime in ms after which a Socket Mode connection counts as stable and its backoff resets; unset: 60000 |
| `SCRIPTORIUM_SLACK_TELEMETRY_CALL_WARN` | `REPORT_VIEWER_SLACK_TELEMETRY_CALL_WARN` | int | `40` | shell or env file | Slack calls in one telemetry scope that trigger a logged summary; unset: 40 |
| `SCRIPTORIUM_SLACK_TELEMETRY_PACER_WARN_MS` | `REPORT_VIEWER_SLACK_TELEMETRY_PACER_WARN_MS` | ms | `1000` | shell or env file | Pacer wait in ms in one telemetry scope that triggers a logged summary; unset: 1000 |
| `SCRIPTORIUM_SLACK_TELEMETRY_SLOW_MS` | `REPORT_VIEWER_SLACK_TELEMETRY_SLOW_MS` | ms | `2000` | shell or env file | Duration in ms of a Slack telemetry scope that triggers a logged summary; unset: 2000 |
| `SCRIPTORIUM_SLACK_WAKE_POLL_CAP` | `REPORT_VIEWER_SLACK_WAKE_POLL_CAP` | int | `2` | shell or env file | Slack wake watches probed per poll round (round-robin); unset: 2. |
| `SCRIPTORIUM_SLACK_WAKE_POLL_CONCURRENCY` | `REPORT_VIEWER_SLACK_WAKE_POLL_CONCURRENCY` | int | `4` | shell or env file | Max parallel Slack reads in one wake probe batch (poll round or event rebaseline); unset: 4. |
| `SCRIPTORIUM_SLACK_WAKE_POLL_MS` | `REPORT_VIEWER_SLACK_WAKE_POLL_MS` | ms | `60000` | shell or env file | Interval between Slack wake-watch poll rounds, in ms; unset: 60000. |
| `SCRIPTORIUM_TRANSCRIPT_IDLE_TAIL_BYTES` | `REPORT_VIEWER_TRANSCRIPT_IDLE_TAIL_BYTES` | bytes 65536.. | `1048576` | shell or env file | Bytes an idle or over-budget transcript keeps when retention trims it (min 64 KiB). Unset or 0: 1 MiB. |
| `SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES` | `REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES` | bytes 1048576.. | `10485760` (`31457280` on an install from before 5.13) | shell or env file | Transcript tail cap in bytes kept for replay (trimmed at 1.5x); unset or 0: 10 MiB (30 MiB on an install from before 5.13); floor 1 MiB. |
| `SLACK_EVENT_TARGET_DEBOUNCE_MS` | — | ms | `75` | shell or env file | Debounce coalescing a socket-event burst before the exact-target card lane runs, in ms; unset: 75. |
| `SLACK_FOLLOW_SYNC_DELAY_MS` | — | ms | `30000` | shell or env file | Delay after boot before follows saved without a Slack subscription get one, in ms; unset: 30000. |
| `SLACK_NOTIF_CACHE_TTL_MS` | — | ms | `60000` | shell or env file | TTL of a successful Slack notification read in the source cache, in ms; unset: 60000. |
| `SLACK_NOTIF_FULL_REFRESH_MS` | — | ms | `300000` | shell or env file | Max age of the last full Slack notification reconstruction before a broad re-read, in ms; unset: 300000. |
| `SLACK_NOTIF_READ_TIMEOUT_MS` | — | ms 100.. | `8000` | shell or env file | Deadline for one whole Slack notification read (auth, list, fan-out), in ms, at least 100; unset: 8000. |
| `SLACK_NOTIF_RECOVERY_TICK_MS` | — | ms | `5000` | shell or env file | Cadence of the Slack notification recovery-floor timer, in ms; unset: 5000. |
| `SLACK_NOTIF_RETRY_BASE_MS` | — | ms | `2000` | shell or env file | Base of the exponential retry after a recoverable Slack notification read failure (capped 30s), in ms; unset: 2000. |
| `SLACK_NOTIF_REVALIDATE_MS` | — | ms | `60000` | shell or env file | How often the server re-checks the Slack cards it shows for reads on another device, in ms; unset: 60000. |
| `SLACK_NOTIF_SERVER_REFRESH_MS` | — | ms | `60000` | shell or env file | Healthy-socket Slack notification rotation cadence (also the late-retry delay), in ms; unset: 60000. |
| `SLACK_NOTIF_SOCKET_DOWN_REFRESH_MS` | — | ms | `10000` | shell or env file | Slack notification REST catch-up cadence while the socket is down, in ms; unset: 10000. |
| `SLACK_REVALIDATE_FLOOR_MS` | — | ms | `15000` | shell or env file | Minimum interval between Slack notification read-state revalidations, in ms; unset: 15000. |

## Internal

Hosting and wiring knobs the scripts and the service set. Not a supported way to configure an install.

| Name | Also read as | Type | Default | Where | Description |
|---|---|---|---|---|---|
| `CLAUDECODE` | — | string | — | shell or env file | Set by Claude Code in its children (the claude shim's nesting guard) *(owned by the OS or another tool)* |
| `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` | — | string | — | shell or env file | Claude Code's auto-compact threshold (percent) *(owned by the OS or another tool)* |
| `CLAUDE_CONFIG_DIR` | — | path | — | shell or env file | Claude Code's config dir; unset: ~/.claude *(owned by the OS or another tool)* |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` | — | path | — | shell or env file | Claude Code's credential storage dir *(owned by the OS or another tool)* |
| `CODEX_HOME` | — | path | — | shell or env file | Codex's config and transcript dir; unset: ~/.codex *(owned by the OS or another tool)* |
| `CODEX_SQLITE_HOME` | — | path | — | shell or env file | Codex's state database dir; unset: CODEX_HOME *(owned by the OS or another tool)* |
| `HOME` | — | path | — | shell or env file | The user's home directory *(owned by the OS or another tool)* |
| `LANG` | — | string | — | shell or env file | The locale *(owned by the OS or another tool)* |
| `LC_ALL` | — | string | — | shell or env file | The locale override for every category *(owned by the OS or another tool)* |
| `LC_CTYPE` | — | string | — | shell or env file | The character-type locale *(owned by the OS or another tool)* |
| `LOGNAME` | — | string | — | shell or env file | The login name (POSIX spelling) *(owned by the OS or another tool)* |
| `NO_COLOR` | — | string | — | shell or env file | Set: tools print no color (terminals drop it) *(owned by the OS or another tool)* |
| `PATH` | — | string | — | shell or env file | The command search path *(owned by the OS or another tool)* |
| `SCRIPTORIUM_BIN_DIR_OVERRIDE` | `REPORT_VIEWER_BIN_DIR_OVERRIDE` | path | — | shell or env file | Dir for generated agent shims and hooks; set also counts as isolated for Cursor hooks; unset: &lt;checkout>/.viewer-bin. *(isolation key)* |
| `SCRIPTORIUM_DEV_ALLOW_UPSTREAM` | `REPORT_VIEWER_DEV_ALLOW_UPSTREAM` | bool | `false` | **shell only** | Lets a dev instance reach real upstreams (Slack, Linear, Google, Anthropic) with credentials it was given; ignored on primary and probe; unset: loopback only. *(isolation key)* |
| `SCRIPTORIUM_LAZY_SEED` | `REPORT_VIEWER_LAZY_SEED` | bool | `true` | shell or env file | Seeds dead/exited terminal mirrors on demand via a bounded pool; 0 seeds every restored mirror at boot; unset: on. |
| `SCRIPTORIUM_LEAK_SWEEP` | `REPORT_VIEWER_LEAK_SWEEP` | bool | — | **shell only** | Forces the leak monitor sweep on (1) or off (0); unset: on only for the primary instance (shell env only). *(isolation key)* |
| `SCRIPTORIUM_MODE` | `REPORT_VIEWER_MODE` | one of primary, dev, probe | — | **shell only** | primary\|dev\|probe; unset: dev in a linked git worktree, else primary (an invalid value runs as dev) *(isolation key)* |
| `SCRIPTORIUM_NOTIF` | `REPORT_VIEWER_NOTIF` | bool | `true` | shell or env file | Kill switch for the unified notification core (store, sources, OS push); 0 disables; unset: on. |
| `SCRIPTORIUM_NOTIF_OS_BIN` | `REPORT_VIEWER_NOTIF_OS_BIN` | path | — | shell or env file | terminal-notifier binary for OS push; unset: the Homebrew copy in /opt/homebrew or /usr/local, else a PATH lookup. |
| `SCRIPTORIUM_SCREEN_STATE` | `REPORT_VIEWER_SCREEN_STATE` | bool | `true` | shell or env file | Headless-xterm screen mirror for exact reconnect snapshots; 0 falls back to raw replay; unset: on. |
| `SCRIPTORIUM_SERVICE_LABEL` | `REPORT_VIEWER_SERVICE_LABEL` | string | `local.scriptorium` | shell or env file | The launchd label the service scripts and the Restart button manage; letters, digits, . and - (else the default) |
| `SCRIPTORIUM_SLACK_DEBUG` | `REPORT_VIEWER_SLACK_DEBUG` | bool | `false` | shell or env file | Logs deferred Slack read-sync and follow-refresh failures to the console; unset: off |
| `SCRIPTORIUM_SLACK_PACER` | `REPORT_VIEWER_SLACK_PACER` | bool | `true` | shell or env file | Proactive Slack rate pacer shared by both Web API lanes; 0 disables it; unset: on |
| `SCRIPTORIUM_WORKTREES_ROOT` | `REPORT_VIEWER_WORKTREES_ROOT` | path | — | shell or env file | Requests run worktrees root; set, an isolated instance may reconcile/reap its runs. Unset: ../&lt;checkout dir name>-worktrees. *(isolation key)* |
| `SCRIPTORIUM_ZSH` | `REPORT_VIEWER_ZSH` | path | — | shell or env file | The zsh agent launches (Reviews, Fork) run, as given (a missing file reads as no zsh: 409 zsh-missing); unset: /bin/zsh on macOS, else the first zsh on PATH or in the known dirs. |
| `SHELL` | — | path | — | shell or env file | The user's login shell *(owned by the OS or another tool)* |
| `TMPDIR` | — | path | — | shell or env file | The per-user temp dir *(owned by the OS or another tool)* |
| `USER` | — | string | — | shell or env file | The login name *(owned by the OS or another tool)* |
| `XDG_STATE_HOME` | — | path | — | shell or env file | XDG state dir (Linux state-dir default); a relative value is ignored *(owned by the OS or another tool)* |
| `ZDOTDIR` | — | path | — | shell or env file | zsh's startup-file dir (the app points shells at its generated one) *(owned by the OS or another tool)* |

## Test seams

Fixtures, fake binaries and loopback URLs the probes inject. Never set one outside a probe or a dev instance.

| Name | Also read as | Type | Default | Where | Description |
|---|---|---|---|---|---|
| `CHROME_PATH` | — | path | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | shell or env file | Chrome binary the headless browser probes launch; unset: the standard macOS Google Chrome binary. |
| `NODE_V8_COVERAGE` | — | path | — | **shell only** | Node writes V8 coverage into this dir (npm run coverage); stripped from shells, agents, tools and git, kept for a server this one boots; unset: no coverage. |
| `SCRIPTORIUM_AGENT_SEARCH_DIRS` | `REPORT_VIEWER_AGENT_SEARCH_DIRS` | list (:-separated) | — | shell or env file | Dirs replacing the agent CLIs' known dirs and terminal PATH prefix (isolated boots only); unset: Homebrew + home dirs. |
| `SCRIPTORIUM_CLAUDE_TRANSCRIPT_ROOT` | `REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT` | path | — | shell or env file | Claude transcript projects root trusted for recovery/resume; unset: $CLAUDE_CONFIG_DIR or ~/.claude, then /projects. |
| `SCRIPTORIUM_CLAUDE_USAGE_URL` | `REPORT_VIEWER_CLAUDE_USAGE_URL` | url | — | shell or env file | Claude OAuth usage endpoint (probe fake); set also lets an isolated CLAUDE_USAGE=1 run; unset: the public usage API. |
| `SCRIPTORIUM_CODEX_STATE_DB` | `REPORT_VIEWER_CODEX_STATE_DB` | path | — | shell or env file | Codex state SQLite read for exact session recovery; unset: $CODEX_SQLITE_HOME, $CODEX_HOME or ~/.codex, /state_5.sqlite. |
| `SCRIPTORIUM_CODEX_TRANSCRIPT_ROOT` | `REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT` | path | — | shell or env file | Codex rollout transcript root trusted for recovery/resume; unset: $CODEX_HOME or ~/.codex, then /sessions. |
| `SCRIPTORIUM_COST_API_BASE` | `REPORT_VIEWER_COST_API_BASE` | url | `https://api.anthropic.com` | shell or env file | Base URL for the Claude Admin cost-report API (probe seam); unset uses the public API host. |
| `SCRIPTORIUM_CURSOR_CHAT_ROOT` | `REPORT_VIEWER_CURSOR_CHAT_ROOT` | path | — | shell or env file | Cursor chat-store root trusted for recovery, resume and window descriptions; unset: ~/.cursor/chats. |
| `SCRIPTORIUM_CURSOR_HOOKS_PATH` | `REPORT_VIEWER_CURSOR_HOOKS_PATH` | path | — | shell or env file | Target hooks.json for the Cursor hook merge (parent must exist); unset: ~/.cursor/hooks.json, off on isolated boots. |
| `SCRIPTORIUM_CURSOR_STATE_DB` | `REPORT_VIEWER_CURSOR_STATE_DB` | path | — | shell or env file | Cursor state DB read for the usage access token when Keychain has none; unset: Cursor's globalStorage state.vscdb. |
| `SCRIPTORIUM_CURSOR_TRANSCRIPT_ROOT` | `REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT` | path | — | shell or env file | Cursor projects root trusted after the chat root for resume identity and window descriptions; unset: ~/.cursor/projects. |
| `SCRIPTORIUM_CURSOR_USAGE_API_BASE` | `REPORT_VIEWER_CURSOR_USAGE_API_BASE` | url | `https://api2.cursor.sh` | shell or env file | Cursor API base for usage reads and token refresh (trailing slash stripped); unset: https://api2.cursor.sh. |
| `SCRIPTORIUM_CURSOR_USAGE_FIXTURE` | `REPORT_VIEWER_CURSOR_USAGE_FIXTURE` | path | `(empty)` | shell or env file | JSON file the Cursor usage reader reads instead of the live API; lets an isolated =1 run; unset: none. |
| `SCRIPTORIUM_DETACH_GRACE_MS` | `REPORT_VIEWER_DETACH_GRACE_MS` | ms 0.. | — | shell or env file | Not read (detach-on-hide was removed); probe-lib still pins it as defense in depth |
| `SCRIPTORIUM_DEV_SLACK_SOCKET` | `REPORT_VIEWER_DEV_SLACK_SOCKET` | bool | `false` | **shell only** | 1: scripts/dev.sh opts a dev server into real upstreams (it sets DEV_ALLOW_UPSTREAM); the server ignores it |
| `SCRIPTORIUM_ENV_FILES` | `REPORT_VIEWER_ENV_FILES` | list (:-separated) | — | **shell only** | Probe-only env files to load, highest priority first (:-separated); unset: &lt;checkout>/.env.local then .env. *(isolation key)* |
| `SCRIPTORIUM_GCAL_API_BASE` | `REPORT_VIEWER_GCAL_API_BASE` | url | `https://www.googleapis.com` | shell or env file | Base URL for the Google Calendar API (probe seam); unset uses the public Google API host. |
| `SCRIPTORIUM_GMAIL_API_BASE` | `REPORT_VIEWER_GMAIL_API_BASE` | url | `https://gmail.googleapis.com` | shell or env file | Base URL for the Gmail API (probe seam); unset uses the public Gmail API host. |
| `SCRIPTORIUM_GMAIL_OPEN_DRYRUN` | `REPORT_VIEWER_GMAIL_OPEN_DRYRUN` | bool | `false` | shell or env file | Dry-runs /api/gmail/open: reports the Gmail tab steer without running osascript; unset: off. |
| `SCRIPTORIUM_GMAIL_TOKEN_BASE` | `REPORT_VIEWER_GMAIL_TOKEN_BASE` | url | `https://oauth2.googleapis.com` | shell or env file | Base URL for the Google OAuth token endpoint (probe seam); unset uses the public OAuth host. |
| `SCRIPTORIUM_LEAK_SCOPE_ROOT` | `REPORT_VIEWER_LEAK_SCOPE_ROOT` | path | — | shell or env file | Limits the leak monitor to terminal hosts whose state dir is under this root (probe seam); unset checks all. |
| `SCRIPTORIUM_LINEAR_API_URL` | `REPORT_VIEWER_LINEAR_API_URL` | url (custom parse) | — | shell or env file | Linear GraphQL endpoint for probes (loopback http(s) only, else invalid and ignored); unset: https://api.linear.app/graphql |
| `SCRIPTORIUM_LINEAR_DESKTOP_OPEN_LOG` | `REPORT_VIEWER_LINEAR_DESKTOP_OPEN_LOG` | path | `(empty)` | shell or env file | Probe seam: records the Linear deep link to this file instead of opening it; ignored on the primary; unset: none. |
| `SCRIPTORIUM_LINEAR_INBOX_TEST` | `REPORT_VIEWER_LINEAR_INBOX_TEST` | bool | `false` | shell or env file | =1 serves Linear notifications from a probe fixture and mounts POST /api/linear/inbox/_test/set; off by default. |
| `SCRIPTORIUM_LINEAR_PLAN_TEST` | `REPORT_VIEWER_LINEAR_PLAN_TEST` | bool | `false` | shell or env file | =1 serves Linear Plan issues and emoji from probe fixtures and mounts /api/linear/plan/_test/*; off by default. |
| `SCRIPTORIUM_NOTIF_ONLINE_CHECK` | `REPORT_VIEWER_NOTIF_ONLINE_CHECK` | bool | `true` | shell or env file | Gates degrade evidence on the machine having a network; 0 pins it always online (probes); unset: on |
| `SCRIPTORIUM_NOTIF_OPEN_DRYRUN` | `REPORT_VIEWER_NOTIF_OPEN_DRYRUN` | bool | `false` | shell or env file | Dry-runs /api/notifications/open: reports the browser-tab steer without running osascript; unset: off. |
| `SCRIPTORIUM_NOTIF_OS_FORCE` | `REPORT_VIEWER_NOTIF_OS_FORCE` | one of off, fail, degraded | `off` | shell or env file | Forces every OS notification fire's outcome without spawning: fail or degraded; unset: off (a real fire). |
| `SCRIPTORIUM_NOTIF_OS_LOG` | `REPORT_VIEWER_NOTIF_OS_LOG` | path | `(empty)` | shell or env file | File that gets one JSON line per OS notification fire (the probe record); unset: no log. |
| `SCRIPTORIUM_NOTIF_TEST` | `REPORT_VIEWER_NOTIF_TEST` | bool | `false` | shell or env file | Probe seam: registers the notification test source and the _test routes (emit, Slack telemetry); unset: off. |
| `SCRIPTORIUM_NOTION_DESKTOP_OPEN_LOG` | `REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG` | path | `(empty)` | shell or env file | Probe seam: records the Notion deep link to this file instead of opening it; ignored on the primary; unset: none. |
| `SCRIPTORIUM_PR_REVIEWS_FAKE_JQ` | `REPORT_VIEWER_PR_REVIEWS_FAKE_JQ` | string | — | shell or env file | real: the probes' fake gh applies --jq with the system jq; the server ignores it |
| `SCRIPTORIUM_PR_REVIEWS_FIXTURE_DIR` | `REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR` | path | — | shell or env file | The probes' fake gh reads its canned GitHub answers here; the server ignores it |
| `SCRIPTORIUM_PR_REVIEWS_GH_LOG` | `REPORT_VIEWER_PR_REVIEWS_GH_LOG` | path | — | shell or env file | The probes' fake gh records each call here; the server ignores it |
| `SCRIPTORIUM_PTYHOST_TEST_LEGACY_INPUT_WRITER` | `REPORT_VIEWER_PTYHOST_TEST_LEGACY_INPUT_WRITER` | bool | `false` | shell or env file | 1: ptyhost daemons use the pre-queue input writer (probe-ptyhost); passed to each new daemon as --test-legacy-input-writer 1 |
| `SCRIPTORIUM_REQUESTS_TEST` | `REPORT_VIEWER_REQUESTS_TEST` | bool | `false` | shell or env file | Probe seam: mounts GET /api/requests/_test/boot-id and /_test/run-log-limits while the Requests console is on; unset: off |
| `SCRIPTORIUM_SLACK_API_BASE` | `REPORT_VIEWER_SLACK_API_BASE` | url | `https://slack.com` | shell or env file | Slack Web API base URL (probes point it at a loopback mock); unset: https://slack.com |
| `SCRIPTORIUM_SLACK_DESKTOP_OPEN_LOG` | `REPORT_VIEWER_SLACK_DESKTOP_OPEN_LOG` | path | `(empty)` | shell or env file | Records /api/slack/open deep links to this file instead of opening (isolated instances only). Unset: none. |
| `SCRIPTORIUM_SLACK_MCP_URL` | `REPORT_VIEWER_SLACK_MCP_URL` | url | — | shell or env file | Slack MCP endpoint for search research (loopback fixtures only); unset: the official Slack MCP endpoint |
| `SCRIPTORIUM_SLACK_NOTIF_RECOVERY` | `REPORT_VIEWER_SLACK_NOTIF_RECOVERY` | bool | `true` | shell or env file | Runs the Slack notification recovery floor/retry timer; 0 disables it (probe seam); unset: on |
| `SCRIPTORIUM_SLACK_PACER_FAST` | `REPORT_VIEWER_SLACK_PACER_FAST` | bool | — | shell or env file | Pacer pass-through (no pacing) for probes; unset: on when slack.apiBase is not https://slack.com (a mock), else off |
| `SCRIPTORIUM_STEER_BUNDLE_ID` | `REPORT_VIEWER_STEER_BUNDLE_ID` | string | — | shell or env file | Forces the default browser's bundle id for tab steering (lowercased); unset: read from LaunchServices. |
| `SCRIPTORIUM_TASKS_TEST` | `REPORT_VIEWER_TASKS_TEST` | bool | `false` | shell or env file | Probe seam: runs the task store, exposes /api/tasks/_test/* and arms the TASKS_TEST-gated crash/hold seams; unset: off. |
| `SCRIPTORIUM_TEST_AGENT_BOOT_RECONCILE_DELAY_MS` | `REPORT_VIEWER_TEST_AGENT_BOOT_RECONCILE_DELAY_MS` | ms 0.. | `0` | shell or env file | Probe hold in ms keeping the agent boot-reconcile barrier pending after the scan (TASKS_TEST only); unset: 0. |
| `SCRIPTORIUM_TEST_ASSET_SALT` | `REPORT_VIEWER_TEST_ASSET_SALT` | string | — | **shell only** | Probe seam: mixed into /api/config assetVersion, so a restart with a new value reads as new page code (probe mode off the default state dir only; 5.9). Unset: nothing mixed in. |
| `SCRIPTORIUM_TEST_ASSUME_CLONE` | `REPORT_VIEWER_TEST_ASSUME_CLONE` | bool | `false` | **shell only** | Probe seam: an unset MODE resolves as in a plain clone (primary) though the checkout is a linked worktree; unset: off. *(isolation key)* |
| `SCRIPTORIUM_TEST_CRASH_AFTER_SPOOL_TASK` | `REPORT_VIEWER_TEST_CRASH_AFTER_SPOOL_TASK` | bool | `false` | shell or env file | Probe seam: SIGKILLs the server after the boot spool replay persists a task (needs TASKS_TEST); unset: off. |
| `SCRIPTORIUM_TEST_CRASH_SIGNAL_AFTER_COMMIT` | `REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_COMMIT` | bool | `false` | shell or env file | Probe seam: SIGKILLs the server in /signal after commit, before the ACK (needs TASKS_TEST + a body flag); unset: off. |
| `SCRIPTORIUM_TEST_CRASH_SIGNAL_AFTER_SEMANTIC` | `REPORT_VIEWER_TEST_CRASH_SIGNAL_AFTER_SEMANTIC` | bool | `false` | shell or env file | Probe seam: SIGKILLs the server in /signal after semantic save, pre-cursor commit (TASKS_TEST + body flag); unset: off. |
| `SCRIPTORIUM_TEST_CRASH_SIGNAL_BEFORE_COMMIT` | `REPORT_VIEWER_TEST_CRASH_SIGNAL_BEFORE_COMMIT` | bool | `false` | shell or env file | Probe seam: SIGKILLs the server in /signal before any state commits (needs TASKS_TEST + a body flag); unset: off. |
| `SCRIPTORIUM_TEST_CREATE_HOLD_MS` | `REPORT_VIEWER_TEST_CREATE_HOLD_MS` | ms 0.. | `0` | shell or env file | Probe hold in ms between a ptyhost create's attach and its registration (shutdown race); unset: 0 (no hold). |
| `SCRIPTORIUM_TEST_DTACH_PROBE_DELAY_MS` | `REPORT_VIEWER_TEST_DTACH_PROBE_DELAY_MS` | ms 0.. | `0` | **shell only** | Probe seam: holds a legacy dtach liveness probe's result this many ms (probe mode only); unset: 0. |
| `SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS` | `REPORT_VIEWER_TEST_HISTORY_CACHE_TTL_MS` | ms (custom parse) | — | **shell only** | Probe seam: ms each new ptyhost daemon keeps its cached HISTORY frame after its last send drains or closes (1..2^31-1), passed as --history-cache-ttl-ms (probe mode off the default state dir only). Unset: 30 s. |
| `SCRIPTORIUM_TEST_IDLE_HIBERNATE_MS` | `REPORT_VIEWER_TEST_IDLE_HIBERNATE_MS` | ms (custom parse) | — | **shell only** | Probe seam: idle hibernation's quiet window in ms (min 200) while IDLE_HIBERNATE_HOURS is set; the sweep runs every max(100, ms/4) (probe mode only). Unset: the hours, 5-minute sweep. |
| `SCRIPTORIUM_TEST_MIRROR_EVICT_MS` | `REPORT_VIEWER_TEST_MIRROR_EVICT_MS` | ms (custom parse) | — | **shell only** | Probe seam: mirror eviction's idle window in ms (min 200) while MIRROR_IDLE_EVICT_MIN or MIRROR_BUDGET_MB is set; the sweep runs every max(100, ms/4) (probe mode off the default state dir only). Unset: the minutes, 60 s sweep. |
| `SCRIPTORIUM_TEST_PROCESS_BOOT_REJECT` | `REPORT_VIEWER_TEST_PROCESS_BOOT_REJECT` | bool | `false` | **shell only** | Probe seam: with TEST_PROCESS_SEAMS on a probe instance, leaves a rejection unhandled during module load (a failed boot); process env only. |
| `SCRIPTORIUM_TEST_PROCESS_SEAMS` | `REPORT_VIEWER_TEST_PROCESS_SEAMS` | bool | `false` | **shell only** | Probe seam: on a probe instance, mounts POST /api/_test/process/reject and /invariant (the error policy); process env only. |
| `SCRIPTORIUM_TEST_PTYHOST_HELLO_V` | `REPORT_VIEWER_TEST_PTYHOST_HELLO_V` | int (custom parse) | — | **shell only** | Probe seam: the protocol version each new ptyhost daemon reports in HELLO, passed as --test-hello-v (probe mode off the default state dir only). Unset: the daemon's own. |
| `SCRIPTORIUM_TEST_RETENTION_HOLD_MS` | `REPORT_VIEWER_TEST_RETENTION_HOLD_MS` | ms 0.. | `0` | **shell only** | Probe seam: holds a retention pass this many ms before each remove or trim (probe mode only); unset: 0. |
| `SCRIPTORIUM_TEST_REVIEW_HIBERNATE_MS` | `REPORT_VIEWER_TEST_REVIEW_HIBERNATE_MS` | ms (custom parse) | — | shell or env file | Quiet ms before a done PR's review session hibernates; sweep runs every max(100, ms/4). Unset: 30 min, 60 s sweep. |
| `SCRIPTORIUM_TEST_SEED_THROW_ID` | `REPORT_VIEWER_TEST_SEED_THROW_ID` | string | `(empty)` | shell or env file | Terminal id whose mirror disk seed throws, leaving a raw-replay mirror (probe-lazy-seed). Unset: none. |
| `SCRIPTORIUM_TEST_SHUTDOWN_HOLD_MS` | `REPORT_VIEWER_TEST_SHUTDOWN_HOLD_MS` | ms 0.. | `0` | shell or env file | Probe seam: holds shutdown this many ms with only its fences up before teardown; unset: 0 (no hold). |
| `SCRIPTORIUM_TEST_SPLICE_HOLD_ID` | `REPORT_VIEWER_TEST_SPLICE_HOLD_ID` | string | `(empty)` | shell or env file | Terminal id whose splice is held TEST_SPLICE_HOLD_MS after HISTORY; honored only with TASKS_TEST=1. Unset: none. |
| `SCRIPTORIUM_TEST_SPLICE_HOLD_MS` | `REPORT_VIEWER_TEST_SPLICE_HOLD_MS` | ms 0.. | `0` | shell or env file | How long in ms the TEST_SPLICE_HOLD_ID splice is held (TASKS_TEST only). Unset or 0: no hold. |
| `SCRIPTORIUM_UPDATE_NPM` | `REPORT_VIEWER_UPDATE_NPM` | string | — | **shell only** | Probe seam: the command scripts/update.sh runs for npm (split on whitespace; ci or rebuild appended; probe-update's fake); read by the script only. Unset: npm. |
| `SCRIPTORIUM_UPDATE_RESTART` | `REPORT_VIEWER_UPDATE_RESTART` | string | — | **shell only** | Probe seam: the command scripts/update.sh runs for scripts/service.sh (split on whitespace; restart --label &lt;label> appended; required in probe mode); read by the script only. Unset: scripts/service.sh. |
| `SCRIPTORIUM_WAKE_NOTIFY_QUIET_MS` | `REPORT_VIEWER_WAKE_NOTIFY_QUIET_MS` | ms (custom parse) | `30000` | shell or env file | Boot quiet window before wake cards push, in ms (honored only under TASKS_TEST); unset: 30000. |
| `SCRIPTORIUM_WECHAT_FIXTURE` | `REPORT_VIEWER_WECHAT_FIXTURE` | path | `(empty)` | shell or env file | JSON file standing in for lsappinfo and the WeChat app; enables an isolated =1. Unset: real app reads. |
| `SCRIPTORIUM_WECHAT_OPEN_LOG` | `REPORT_VIEWER_WECHAT_OPEN_LOG` | path | — | shell or env file | Records WeChat open argv here instead of running open. Unset: &lt;state dir>/wechat-open.log with a fixture, else none. |
| `SCRIPTORIUM_WHATSAPP_APP_RUNNING` | `REPORT_VIEWER_WHATSAPP_APP_RUNNING` | bool | — | shell or env file | Probe seam: pins whether WhatsApp counts as running (1 yes, 0 no); unset: detected with pgrep. |
| `SCRIPTORIUM_WHATSAPP_DB` | `REPORT_VIEWER_WHATSAPP_DB` | path | — | shell or env file | WhatsApp ChatStorage.sqlite path; an isolated =1 needs it and _PREFS. Unset: the app's group-container store. |
| `SCRIPTORIUM_WHATSAPP_OPEN_LOG` | `REPORT_VIEWER_WHATSAPP_OPEN_LOG` | path | — | shell or env file | Probe seam: appends /api/whatsapp/open argv to this file instead of running open; unset: launches for real. |
| `SCRIPTORIUM_WHATSAPP_PREFS` | `REPORT_VIEWER_WHATSAPP_PREFS` | path | — | shell or env file | WhatsApp shared-prefs plist (own id for mentions); an isolated =1 needs it and _DB. Unset: the app's plist. |
| `SCRIPTORIUM_WINDOW_DESCRIPTIONS_DEBOUNCE_MS` | `REPORT_VIEWER_WINDOW_DESCRIPTIONS_DEBOUNCE_MS` | ms (custom parse) | `4000` | shell or env file | Settle debounce in ms before a window-description call; 0 means no wait. Unset: 4000. |
| `SCRIPTORIUM_WORKSPACES_TEST` | `REPORT_VIEWER_WORKSPACES_TEST` | bool | `false` | shell or env file | Exposes the /api/workspaces/_test/* routes; unset: off. |
| `SLACK_CONNECTIONS_OPEN_URL` | — | url | `https://slack.com/api/apps.connections.open` | shell or env file | Socket Mode connections.open endpoint; a loopback URL keeps the app token on isolated instances; unset: slack.com. |

## Exported to children

Names the server sets in the environment of the shells, daemons and agent helpers it starts (one spelling each). Most are outputs only: setting one yourself has no effect on the server. One described as "The resolved `X`" carries that setting's value and is also read as a spelling of `X`.

| Name | Description |
|---|---|
| `REPORT_VIEWER_AGENT_INVOCATION_TOKEN` | Per-command invocation token the shell's preexec mints (recovery mints one too); agent hooks and the account broker send it back |
| `REPORT_VIEWER_AGENT_LAUNCH_CWD` | The real cwd a launch descriptor was written for |
| `REPORT_VIEWER_AGENT_LAUNCH_FILE` | The one-shot agent launch descriptor |
| `REPORT_VIEWER_AGENT_LAUNCH_HELPER` | agent-launch.js, which claims a launch descriptor |
| `REPORT_VIEWER_AGENT_LAUNCH_ID` | The terminal id a launch descriptor belongs to |
| `REPORT_VIEWER_AGENT_LAUNCH_NODE` | The node binary that runs the launch helper |
| `REPORT_VIEWER_AGENT_LAUNCH_PROVIDER` | The bare provider word of a launch (codex, claude, agent) |
| `REPORT_VIEWER_AGENT_RESUME_COMMAND` | The agent resume command a recovered shell runs |
| `REPORT_VIEWER_AGENT_RESUME_CWD` | The dir the recovered agent resumes in |
| `REPORT_VIEWER_AGENT_RESUME_NOTICE` | The one-line notice a recovered shell prints |
| `REPORT_VIEWER_BIN_DIR` | The generated shims dir, exported to every shell |
| `REPORT_VIEWER_CLAUDE_ACCOUNTS_URL` | The terminal's cswap account route, set by the cswap-accounts plugin while on (unset or empty: routing off) |
| `REPORT_VIEWER_CLAUDE_SESSION_GENERATION` | The session runner's account generation |
| `REPORT_VIEWER_CLAUDE_SESSION_HOOK` | claude-session-hook.js, for the Claude hooks |
| `REPORT_VIEWER_CLAUDE_SESSION_RUNNER` | claude-session-runner.js, for the claude shim |
| `REPORT_VIEWER_CLAUDE_SESSION_SECRET` | The session runner's per-run secret, for its Claude hooks |
| `REPORT_VIEWER_CLAUDE_SESSION_SOCKET` | The session runner's socket, for its Claude hooks |
| `REPORT_VIEWER_CLAUDE_SETTINGS` | The generated Claude hooks settings file |
| `REPORT_VIEWER_CURSOR_PLUGIN` | The Cursor plugin dir; exported only, never read back as input |
| `REPORT_VIEWER_NODE` | The server's node binary, for the shims' helpers |
| `REPORT_VIEWER_REAL_AGENT` | The resolved `SCRIPTORIUM_AGENT_PATH`. The Cursor agent CLI the shims run (an empty spelling counts as unset); unset: ~/.local/bin/agent, then cursor-agent on the PATH |
| `REPORT_VIEWER_REAL_CLAUDE` | The resolved `SCRIPTORIUM_CLAUDE_PATH`. The claude CLI the shims run (an empty spelling counts as unset); unset: the first claude on the PATH, then the known dirs |
| `REPORT_VIEWER_REAL_CODEX` | The resolved `SCRIPTORIUM_CODEX_PATH`. The codex CLI the shims run (an empty spelling counts as unset); unset: the first codex on the PATH, then the known dirs |
| `REPORT_VIEWER_REPLAYED` | 1 when the shell starts over a replayed transcript, else 0 |
| `REPORT_VIEWER_SIGNAL_SPOOL_DIR` | Where the outcome hooks journal an in-flight signal |
| `REPORT_VIEWER_SIGNAL_URL` | Where the agents' hooks post their turn state |
| `SCRIPTORIUM_API_TOKEN_HEADER` | STATE_DIR/api-token.header, which the shims pass to curl as -H @&lt;file> |

## No longer read

Setting one of these prints the reason at boot.

| Name | Also | Why |
|---|---|---|
| `SCRIPTORIUM_ALLOW_LIVE_SLACK` | `REPORT_VIEWER_ALLOW_LIVE_SLACK` | isolation is structural now; on a dev instance use SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1 and Connect in that instance |
| `SCRIPTORIUM_DOORDASH` | `REPORT_VIEWER_DOORDASH` | the DoorDash widget was deleted (phase 1 increment 1.8) |
| `SCRIPTORIUM_DOORDASH_FIXTURE` | `REPORT_VIEWER_DOORDASH_FIXTURE` | the DoorDash widget was deleted (phase 1 increment 1.8) |
| `SCRIPTORIUM_DOORDASH_PROFILE` | `REPORT_VIEWER_DOORDASH_PROFILE` | the DoorDash widget was deleted (phase 1 increment 1.8) |
| `SCRIPTORIUM_DTACH` | `REPORT_VIEWER_DTACH` | ignored: dtach hosting was removed (phase 4 increment 4.14) |
| `SCRIPTORIUM_ENV_LOCAL_FILE` | `REPORT_VIEWER_ENV_LOCAL_FILE` | Connect writes STATE_DIR/secrets.json (phase 2 increment 2.6b) |
| `SCRIPTORIUM_PTYHOST` | `REPORT_VIEWER_PTYHOST` | ignored: dtach hosting was removed (phase 4 increment 4.14); every terminal is a ptyhost daemon |
| `SCRIPTORIUM_SLACK_ENV_FILE` | `REPORT_VIEWER_SLACK_ENV_FILE` | Connect writes STATE_DIR/secrets.json (phase 2 increment 2.6b) |
| `SCRIPTORIUM_WORKSPACES` | `REPORT_VIEWER_WORKSPACES` | the workspaces kill switch was removed in 2026-09; workspaces are always on |
