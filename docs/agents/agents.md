# Agent layer — activity, completion, recovery, WAKE tasks — agent guide

This doc covers the agent layer around the terminals: the busy/waiting
heuristics and completion signals, durable session recovery, the WAKE task
system's hot/cool lanes and the Claude `UserPromptSubmit` submit path, and Fork
(a new window continuing a window's conversation). The window hover
descriptions written when an agent turn settles:
[window-descriptions.md](window-descriptions.md). A turn an API
error ended, and its Continue: [agent-stops.md](agent-stops.md). The cswap
Claude account routing: [claude-accounts.md](claude-accounts.md). Each agent
CLI's version, store paths, degraded badge and hooks-first state: [agent-adapters.md](agent-adapters.md).
Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Agent completion + recovery layer

`agent-activity-lib.js` / `agent-resume.js` / `agent-recovery.js` / `agent-process.js` / `cursor-hooks.js`
— the agent-completion + recovery layer around the terminals: pure busy/waiting
output heuristics (shared with `probe-ai-activity`); durable provider-neutral
session recovery (reboot → exact `resume <uuid>` relaunch — a security-sensitive
data boundary: only a root hook's UUID + trusted transcript path are accepted);
Codex database reads retry cold WAL opens with `mode=rw` plus `query_only=ON`
so SQLite can initialize missing sidecars without creating a database or changing
SQL data; UUID/path/settings verification still applies. Also includes
pure ps-tree classification of the live foreground agent (and, for idle
hibernation, `psTreeHibernationVerdict`: the shell alone or one resumable
agent with only its own processes under it, i.e. Codex's native binary and
code-mode host and its MCP servers (on its tty, the command naming MCP); any
other process under it, such as a Claude Code Bash command, a Codex background
terminal or a language server, is a no, and so is any process outside the
daemon's tree still on the shell's or agent's tty, a double-forked `( cmd & )`);
the opt-in merge of our Cursor CLI hooks into
`~/.cursor/hooks.json` (below).

**Hibernation and resume (phase 5 increment 5.22).** A hibernation's exit
settle clears `foregroundActive`, so `src/server/terminals/hibernation.js`
records the agent (`hibernation.agent`, `{provider, sessionId}`) with the
stamp, and only for a spec `buildAgentResumeLaunch` accepts. `POST
/api/terminals/:id/wake` (a user's Restore or the Enter the FE consumes) sets
that spec foreground again when it still names the same session, then wakes:
recovery re-checks the claim and the thread state and the rc runs the
command; nothing is typed, and nothing wakes on a timer or a connect.

**Cursor user hooks (phase 0 increment 0.8).** Cursor's CLI calls `stop`
only when a user or project `hooks.json` lists it, so each boot
(`ensureViewerTerminalFiles`) merges our `sessionStart`/`stop`/
`beforeSubmitPrompt` entries into `~/.cursor/hooks.json`, but only with
`REPORT_VIEWER_CURSOR_HOOKS=1` AND an existing `~/.cursor`: the directory is never created, and a
missing one is off. An isolated boot (`REPORT_VIEWER_STATE_DIR` or
`_BIN_DIR_OVERRIDE`) also needs an explicit `REPORT_VIEWER_CURSOR_HOOKS_PATH`
whose parent exists, and `_PATH` alone never turns it on
(`cursorUserHooksEnabled`, `home`/`exists` injected; `probe-config-env` pins
the table). The merge replaces only entries carrying our markers
(`rv-cursor-stop`, `rv-cursor-submit`, `cursor-session-start`), refuses a
malformed file, writes through temp + rename only when the bytes change, and
logs `[cursor-hooks] merged 3 entries into ~/.cursor/hooks.json` on every
pass (`(unchanged)` when nothing was written; the deploy check greps it).
`npm run agents:uninstall-hooks` (`scripts/cursor-hooks-uninstall.mjs`,
`--path <file>` optional) removes only the marker entries, the same way, and is
idempotent; unset the flag first or the next boot merges them again.

**Unrecorded permission mode (phase 0 increment 0.11).** A recorded mode
replays exactly. One never recorded or not replayable (a Codex managed
profile, any Cursor mode but `force`/`yolo`/`bypassPermissions`) resumes in ask
mode (no Claude/Codex permission flag; Cursor `--trust`, no `--force`),
labelled `assumed-ask`; recovery then sets `REPORT_VIEWER_AGENT_RESUME_NOTICE`,
which the rc now prints BEFORE the resume command. Only
`REPORT_VIEWER_AGENT_RESUME_ASSUME_YOLO=1` (shell env;
`features.resumeAssumeYolo`) keeps the old bypass, labelled `assumed-yolo`,
no notice. Recovery, cswap migration, Reviews [Resume] and Fork pass it as
`assumeYolo` (factories: `resumeAssumeYolo`); `assumedPermission` stays "full
access assumed", `assumedMode` names the fallback.

The store paths recovery and resume read, and Codex 0.162+'s resume changes:
[agent-adapters.md](agent-adapters.md#after-a-cli-update).

### Screen sampler: footer window and workflow rows

`runAgentScreenSample` (`agent-activity.js`; its sample is the adapter's
`screenState`, `agent-activity-lib.js` `readAgentScreen`:
[hooks-first state](agent-adapters.md#hooks-first-state-426)) classifies the mirror's FOOTER:
the bottom `SCREEN_FOOTER_ROWS` (12) NON-BLANK rows (`agentViewFooterLines`),
read the same way by the done confirmation and the boot stale-background
check. Claude Code
2.1.288 draws fullscreen with the input box pinned to the bottom, so a short
conversation in a tall pane leaves a blank gap above the box. A window of raw
rows held only the box (2026-10-13 `ci` workspace: the parked root's "✻ Waiting
for 1 dynamic workflow to finish" sat 50 rows up; the restart's running->idle
downgrade was never re-promoted). What the wider reach exposes, and the rules
that keep it honest:
- prose on screen above the gap is read like prose just above the box. A busy
  phrase in it is vetoed by the turn's completion row below ("✻ Worked for
  2m 10s", drawn even for a 0s turn); a prompt phrase above Claude's own box
  never counts (the box is hidden while a dialog is up), in the verdict and in
  the input-chrome veto alike;
- a read of a frame mid-repaint, whose bottom was just cleared
  (`agentViewMidFrame`), keeps the raw bottom rows instead of climbing to stale
  history, and records no workflow rows: a read inside an open DEC 2026
  synchronized update (`view.syncOutput` from `terminal-screen.js`), or, for
  the launches that never open one (the browser forwards the XTVERSION answer
  only in edit mode), an alternate-buffer read with blank rows at the bottom
  and the cursor right after the last painted text, or below it. A whole
  Claude or Codex frame parks the cursor in its input box or composer above
  the status rows (Claude passes through the start of its last row first), or
  on a select dialog's "❯" option. A dialog with neither (the /mcp OAuth wait)
  parks it at the bottom and reads as mid-repaint: `unknown`, which is safe;
- the "Waiting for N … to finish" row the root's turn ENDED on
  (`agentFooterParked`) proves only its child work. A dialog below it wins (a
  workflow's permission request, "Switch model?": `waiting`); with Claude's box
  on screen no dialog is drawn in its place, so prompt-like text in or under
  the box (a "❯ 1." draft, the agent list's "↑/↓ to select", an agent's
  progress summary) never does. It never ends a wait itself: a dialog's wait
  ends only through the prompt-gone exit (`isPromptGoneSample` takes the
  parked row with the box back like an idle box: sighted, no pending row, two
  samples), since a dialog deferred behind a draft or hidden while a `!cmd`
  runs leaves the parked row and the box up; it then resumes running. Out of
  any other state it promotes the tab but keeps the agent's open QUESTION
  (`hasOpenQuestion`) and its card (`promoteOnChildWork`: a restart downgrades
  `waiting` to idle, and a dialog answered after it fires no hook), and a
  dialog wait that opens over that question is the question's wait (message
  origin). A question is an open waiting-for-input item whose wait was not a
  dialog's (`hotWaitOrigin`, persisted in the registry; unknown counts as a
  question) and not one the user woke from sleep (manual clear);
- Codex's "Starting MCP servers (… esc to interrupt)" row is never work on its
  own: launches, resumes, idle restarts after a finished turn and a turn's
  start all draw it, and no position on screen tells them apart (each attempt
  fired fake "Work completed" cards in the 2026-10 replays). A turn running
  under it stays running, its idle samples re-arming the settle. Residual: a
  Reviews launch whose MCP startup outlasts `launchConfirmMs` (15s) shows
  DIDN'T START until Codex's "Working" row appears.

Each dynamic workflow also has a row BELOW Claude's input box ("◯ name ▰▰▱▱
10/12 · 41m15s · ↓ 2.3m tokens"; `claudeWorkflowRows`). A finished, failed or
stopped workflow's row lingers 30s frozen, so only a row that MOVED between two
samples of one `aiSession` (`claudeWorkflowRowsAdvanced`) is live work; the
completion repaint to N/N and a same-name row taking an evicted twin's rank are
not moves. On an idle/unknown/interrupted sample with the input box on screen
the tab is promoted to running (not inside the post-signal fence, never out of
`waiting` or past a pending done confirmation; an open question item stays
open), and the dead-man settle of a run with evidence holds
`AI_WORKFLOW_LIVE_HOLD_MS` (150s; elapsed moves once a minute past an hour) past
the invocation's last move, until two whole samples in a row show the input box
with every row finished, or the finished rows evicted
(`claudeWorkflowRowsPending`; one sample is a workflow between phases, and the
"?" shortcuts panel hides the rows). Inside that hold, if a row moved after the
root's own last live turn (`aiRootLiveAt`: a failed or stopped workflow's row
freezes short of N/N, and Esc on the turn its result woke is a real abort), or
while a Stop holds the run, an "interrupted" row is an earlier turn's and
settles nothing. Rows count only below the box's closing rule, so quoted rows
in prose never do; the closing rule may carry report-viewer's own
account-switch notice painted over it. Known residuals: the headless mirror's
sync flag has no timeout, so an app that dies inside a block leaves reads raw
until the next block closes; the one-shot readers (done confirmation, boot
stale-background check) decide on a mid-repaint frame's raw rows, as before
the window widened. Gate: the `agent-activity-lib.js` row below.

### TUI fixture corpus

`test/fixtures/agent-tui/<agent>/<version>/<scenario>.cast` (asciicast v2: a
`{version: 2, width, height, env}` header, then `[t, "o", data]` events) beside
`<scenario>.expect.json` (`{agent, version, scenario, recorded, synthetic,
source?, timeline: [{event, state, footer?}]}`, `event` indexing the events);
`<agent>` is the adapter kind. `probe-agent-tui-corpus` feeds each cast to the
real mirror and checks every timeline point two ways: the kind's adapter
`screenState` with the server's footer window, and the real
`createAgentActivity` through `test/helpers/activity-harness.mjs` (no hooks;
quiet and fallback scaled to 1.5s). States: `busy` is a busy or background
verdict, or a settled one under Claude's box whose workflow row moved since
the last whole sample, and `running`; `waiting` both ways; `idle` an idle or
interrupted verdict and `idle`; `finished` the same verdicts after the cast's
own turn ran, the machine `finished` once its dead-man settle fires; `unknown`
the verdict `unknown`, the machine unchanged. `footer` pins the exact verdict.
With no hooks the settle fires on quiet whatever is on screen, and a busy, idle
or unknown sample of a running turn re-arms it alike: busy against finished,
and idle against unknown inside a turn, rest on the screen path. So the
mid-frame reads sit inside a running turn, where the whole frame would read the
abort: Claude's painted top-down (the cursor rule), Codex's inside an open
synchronized update (only `syncOutput`). Synthetic files (`synthetic: true`,
`recorded: null`) are converted from the inline rows of `probe-ai-activity`,
`probe-agent-activity-waiting` and `agent-state-fixtures.mjs` by
`scripts/fixtures/agent-tui-seed.mjs` (rerun it after changing one; the probe
fails a seed file that differs from what it writes). They pin today's rules on
shapes already asserted, never that a CLI still draws them. An event where
today's reader has a blind spot it accepts (Codex's turn start under its MCP
row reads idle) carries no point: fed, never checked. Their bytes keep what
other readers see: Codex's placeholder is dim, and every empty composer must
read empty to Reviews' `reviewComposerState`. Their text is fictional;
`probe-publish-hygiene` scans it. A recorded file (`synthetic: false`, a date,
`castSha256` its cast's sha256) takes a seed path over: the generator and the
drift check skip it. `--corpus <dir>` replays another tree (seed checks off).
A top-level `steps/` (the recorder's steps files) is no stray.

**Recording (5.7c), on every SUPPORTED-matrix bump**: [docs/reference/agent-tui-recording.md](../reference/agent-tui-recording.md).

### Sleep inhibitor

While a Claude/Codex/Cursor process runs in a live terminal (`aiSession`, or
the ps-tree scan after a restart), `updateSleepInhibitor` holds one child per
server (`createSleepInhibitor`; the platform's `inhibitSleep`: `caffeinate`, or
`systemd-inhibit` on linux), in config.js's `SLEEP_INHIBITOR_MODE`
(phase 0 increment 0.8; `SCRIPTORIUM_SLEEP_INHIBITOR`, `REPORT_VIEWER_` works
too, live instance only): unset is `off` (no child, no scan); `=display` is
the pre-0.8 `caffeinate -d -i -w <pid>` (the owner's plist line); `=1` is
`ac`, `caffeinate -i -w <pid>` only on AC power (darwin-only: `pmset -g ps`
is read before each start, once per 2s burst, and each 30s
`SLEEP_INHIBITOR_RESCAN_MS` rescan, `agents.sleep-inhibitor-rescan`, stopping
it on battery, restarting it on AC). `-w` ends it with the server; a spawn
error disables it (one warning).

### Input tracker, signal spool, generated shims

- `agent-input-tracker.js` — the pure VT input-escape state machine
  (`stepAiInputEscape`) behind `observeAiInput` in `agent-activity.js`:
  keystroke escapes (arrows, F-keys, mouse reports), terminal protocol replies
  (OSC/DCS/SOS/PM/APC) and alt-chords never reach the agent's submit buffer, so a
  later empty Enter is not a phantom submit. The caller keeps the state on the
  session (a sequence can split across ws messages). Gate: its row below.
- `agent-signal.js` — the one signal-spool reader/parser (`readSignalSpool`,
  `parseSignalSpoolEntry`, `signalSpoolCohortKey`) over the write-ahead
  `.spool`/`.pending` files a hook writes when its POST is refused mid-restart
  (or with a 401: the API token's enforce mode, past an old peer's 14-day
  grace; [api-auth](api-auth.md#enforce));
  the boot/replay/redelivery policy stays in the callers. Also the hook-event
  discriminators the `/signal` route uses (`isCursorStopHookEvent`,
  `isCursorSubmitHookEvent`, `isClaudeSubmitHookEvent`,
  `isClaudeStopFailureHookEvent`) and `classifyAgentSignal`
  (with its root-thread guard `codexRootThreadMatches`), the hot-outcome
  dispatch that `agent-activity.js`'s `resolveSpooledHotDecision` (the spool replay
  path) calls. Gate: its row below.
- **`start()`'s timers** (the lifecycle entry `agent activity`) are lifecycle
  `every()` timers (5.26; `/api/diagnostics` `timers`): the rescan above, then,
  with a task store, `agents.signal-spool-replay` (`signal.replayMs`, 2s: the
  boot cohort's replay and the live redelivery) and `agents.hot-lane-floor`
  (30s), in that order. `stop()` cancels them; `stopAll()` clears them first.
  A throw is logged and counted, never fatal (an `InvariantError` aside); the
  replay's step returns nothing, so its rejections stay unhandled rejections.
- **The `/signal` handler stays synchronous**: no `await`, async function or
  `.then(` in it (an await mid-handler let a `setTerminalActivity` macrotask
  interleave and clobber the pending done), and the sync-path readers it and
  the claim seeding call (`SYNC_PATH` in `scripts/probe-server-layering.mjs`,
  with why) are never async; only timer-driven retries await.
  `probe-server-layering` S8 and S12 hold both.
- **Off-event-loop reads (4.12).** The rule: readers on `/signal`, on `seedLiveAgentResumeClaims` and at a claim boundary stay synchronous; only timer-driven retries may await.
  The async variants share their sync twins' parsers and answer `null` on a
  timeout, an abort or any failure: `discoverCodexResumeAsync`,
  `discoverCursorResumeAsync` (the adapter's `processes.openFiles`),
  `discoverClaudeResumeAsync`, `readTrustedClaudePidMapAsync` (`processes.ps`
  lstart), `discoverExistingAgentResumeAsync`, `readCodexThreadStateAsync`
  (`sqliteQuery`, the cold-WAL retry too). Two callers:
  `bootstrapExistingAgentResumeAsync`, only from
  `scheduleAgentResumeBootstrap`'s retry (5 s per read, aborted when
  `advanceAgentLifecycle` moves on; after its await it re-checks the signal,
  `closed`, `exitedAt`, the generation, the provider, `agentResume` and the
  binding (a hook that bound a new id meanwhile: no bind, a fresh retry), then
  claims with no await between), and the pre-claim thread-state read in
  `armAgentRecoveryForFreshHost` (it re-arms when `agentResume` changed
  meanwhile; the claim boundary re-reads synchronously). Sync by rule:
  `processTreeSnapshot`; `readCodexThreadState` on `/signal`, at the claim
  boundary and in the Reviews resume; the claim seeding's
  `discover*Resume`, `readTrustedClaudePidMap` and
  `bootstrapExistingAgentResume` (an awaited bind there would let one live
  UUID resume twice). S12 fails a `*Async` call in a `SYNC_PATH` function.
  `terminal-host.js`'s adoption `ps` stays sync (2-14 ms a call). Its
  `pkill -f` scans the whole process table (~1,200 processes): 24-41 ms a
  call, 60-83 ms as two (a record whose socket moved), and in loaded probe
  runs up to 105 ms for one. So every socket form goes in one pkill (an
  escaped alternation: 33-39 ms for two), and the close's runs off the loop:
  `killPtyhostDaemonForClose` reads the record, spawns a detached pkill
  (~1 ms in the turn) and unlinks the files in the caller's turn, cleans
  them and the transcript again once pkill exited, and is
  `closeTerminalSession`'s last step, awaited. The create's stale-id kill
  and `abortPendingSpawns` stay sync (the spawn and the exit follow);
  `probe-platform-sites` pins all three.
- `viewer-bin.js` — the generated terminal shim set (`.viewer-bin/*`): the
  agent-completion hook helpers (incl. `claude-session-event`,
  `claude-hooks.json`), the codex/agent/claude wrappers, the zdotdir rc and the
  Cursor plugin. `renderViewerBinFiles({ paths })` is pure (returns a Map, writes
  nothing); `ensureViewerTerminalFiles` (called by `server.js` at boot) writes
  only changed files (temp+rename) and merges the Cursor user hooks when their
  opt-in allows it (above). Shell/.cjs
  bodies are `{{VAR}}` templates under `scripts/shims/` (their curls send the
API token: [api-auth](api-auth.md)). It renders over a
  nominal `paths` object, never config's live `VIEWER_*` values: the codex
  `trusted_hash` digests a hook command that embeds the bin-dir path. Codex
  0.161.0 keeps only the deepest subcommand level's `-c` set, so both codex
  entry points (wrapper + zsh function) put the overrides right after a
  leading `resume|fork|review|exec|e` (and `exec resume|fork|review`), and
  `buildAgentResumeLaunch` keeps its own `-c` BEFORE `resume` so a shell still
  holding an older function keeps the hooks too (2026-10-08: recovery's
  `codex resume … -c … <uuid>` lost them, no completion signal). Not covered:
  a root option before the subcommand. Gate: its row below.
- **Which binary the shims run (phase 0 increment 0.7a).** `config.js`
  resolves claude, codex and the Cursor CLI once at boot (`resolveExecutable`,
  stat-only): the env overrides first (`REPORT_VIEWER_REAL_{CLAUDE,CODEX,AGENT}`
  and the `_CLAUDE_PATH`/`_CLAUDE_BIN`/`_CODEX_PATH`/`_AGENT_PATH` aliases; an
  absolute path is used as given, a bare name is scanned for like the default
  name, a relative path counts as unset), then each dir of the server's PATH, then `/opt/homebrew/bin`, `/usr/local/bin`,
  `~/.local/bin`, `~/.claude/local`. A **generated bin dir** (any dir holding an
  executable `rv-signal-post`: this instance's `.viewer-bin` or another's) is
  skipped, so a dev/probe server started from an app terminal never resolves to
  that terminal's shims. Cursor is `agent` in `~/.local/bin` only (its installer's
  dir), then `cursor-agent` anywhere: an `agent` elsewhere is someone else's.
  Not found is `""`, and every consumer treats it as "not installed" (Requests,
  the usage read, Reviews settings, `claudeSessions` routing falls back to
  unmanaged, Ask Slack and window descriptions answer `codex_unavailable`, the
  agent wrapper renders `REAL_AGENT=""`). Boot logs `[agents] claude=<path|missing>
  codex=… cursor=…`; `/api/config` serves `agents: {claude, codex, cursor}`
  (stable, not per-boot). Test seam: `REPORT_VIEWER_AGENT_SEARCH_DIRS` (isolated
  instances only; `""` = none) replaces the known dirs and `TERMINAL_PATH`'s
  Homebrew prefix. In the shell, each zsh wrapper takes an absolute
  `REPORT_VIEWER_REAL_X`, else `__rv_which X` (the first `whence -ap` hit outside
  a generated bin dir), else prints `X: not found on PATH` and returns 127; the
  `agent`/`cursor-agent` functions exist only when `REPORT_VIEWER_REAL_AGENT` is
  non-empty, so a user's own `agent` stays reachable. `codex.sh` and
  `agent-wrapper.sh` fall back to `$PATH` minus generated bin dirs, refuse (127)
  a binary in a generated dir or the same file as `$0` (the self-exec guard: no
  loop), ignore a non-absolute override (`-x` would test it against the cwd
  while `exec` finds the shim on `$PATH` again), and the agent wrapper adds `--plugin-dir` only to the Cursor CLI. Live
  shells keep their old functions until they respawn. Gate: the `config.js` row
  in [foundation.md](foundation.md#verification-gates) + the `viewer-bin.js` row
  below.
- **A server-spawned agent's env (2.4a)** is `childEnv`'s
  ([foundation](foundation.md#configjs)): `agent-run` (a Requests run),
  `server-boot` (its boot-health server), `tool` (`codex-runner.js` and the
  helpers); a terminal's agent has its shell's (`terminal`).
- **The `claude` file shim and its nesting guard (0.7b).** `.viewer-bin/claude`
  (`scripts/shims/claude.sh`) gives the hooks to an interactive `claude` in any
  shell; in the app's zsh the `claude` function still wins. Being first on
  PATH, the file is also what every non-interactive `claude` reaches (Claude
  Code's own Bash tool running `claude -p`, scripts, `claude mcp …`),
  whose hooks would post to the same terminal's `/signal` with its inherited
  invocation token: a false done, a hot item cleared mid-turn, a rebound
  session id that recovery later resumes. So it resolves and guards like
  `codex.sh` (`REPORT_VIEWER_REAL_CLAUDE`, else `$PATH` minus generated bin
  dirs; the self-exec guard; 127 + `claude: not found on PATH`), then runs the
  real claude untouched (no `--settings`, no runner) when stdin or stdout is not
  a TTY, `CLAUDECODE` is non-empty, the first argument is an admin subcommand,
  or any argument is `-p`/`--print`/`--print=*`/`-h`/`--help`/`-v`/`--version`.
  Otherwise it runs the session runner when `REPORT_VIEWER_CLAUDE_ACCOUNTS_URL`
  is set (as the zsh function does), else the real claude with `--settings`.
  The admin list is `viewer-bin.js` `CLAUDE_ADMIN_SUBCOMMANDS`, equal to
  `claude-session-runner.js` `CLAUDE_ADMINISTRATIVE_SUBCOMMANDS`
  (`isManagedClaudeInvocation`'s set); the runner exits on `--import-check`, so
  no server module imports it and `probe-viewer-bin` pins the equality. Live
  shells see the file at once (PATH is looked up per call). Both the file and
  the zsh function take `REPORT_VIEWER_REAL_CLAUDE` only as an absolute path: a
  bare name (`REPORT_VIEWER_CLAUDE_BIN=claude`) passes `-x` against a `claude`
  entry in the cwd, then `exec`/`command` look it up on PATH, which leads to
  the file again (a self-exec loop). The boot render never deletes a file, so
  rolling back past 0.7b also `rm`s `.viewer-bin/claude`. Gate: the
  `viewer-bin.js` row below.

## WAKE task system (`task-store.js` / `task-adapters.js`)

`task-store.js` / `task-adapters.js` — the WAKE task system (design:
`docs/designs/TASKS-DESIGN.md`): two lanes (cool =
obligations, hot = in-flight terminal work), passive cache-reader adapters;
`plugins/slack/server/slack-wake-manager.js` is its Slack half (exact message/thread/conversation
watches; its gate row is in [slack.md](slack.md#verification-gates)). The store's
`start()` runs boot's first sweep, then the lifecycle `every()` timers
`tasks.sweep` (5s) and `tasks.heartbeat` (15s); `shutdown()` cancels both (it
resets `started`, so a later `start()` registers them again).

### The when-parser and the day start (1.7)

Every WAKE time (the WAKE editor's sleep / wait until / park until and New
task, the Linear Plan's typed sleep and its fixed `3d` wait backstop, the Slack
wake dialog)
resolves in the FE through `shared/wake-when.js`
`parseWhen(raw, Date.now(), whenOptions())` before the POST, so the store only
ever sees an absolute future date. `whenOptions()` (`public/js/core/state.js`)
carries `/api/config.dayStartHour` (`tasks.dayStartHour`,
`SCRIPTORIUM_DAY_START_HOUR`: 0-23, default 0): the hour a bare `d` rounds down
to, the hours before it still belonging to the day before. The parser's own
default stays 4, so a page before its config or on an older server reads 4
(probe-lib pins 4 for every probe server). An error's hint is
`whenHint(hour)` ("4d (midnight)", "4d (4am)", "4d (1pm)"); `WHEN_HINT` is
gone. Dates are `M/D`, `M/D/YY`, `M/D/YYYY` or ISO `YYYY-MM-DD`, that day at
00:00 local whatever the day start. `probe-wake-when` covers it and scans the
FE for a `parseWhen(` call without `whenOptions()`; its gates are the
`shared/**/*.js` and `js/wake` rows in
[public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates).

### WAKE activity sources

Since 3.5 the adapters read a registry, not a hand-built map:
`createTaskAdapters({sources, getTerminal})`, where `sources()` returns
`plugin-core.js` `activitySources()` (read at each call, so a failed plugin's
source is gone). Each source is its plugin's `register` (`slack` 3.20a,
`linear` 3.11, `gmail` google's 3.10; until then `server.js` registered
`gmail` as core), through `tasks.registerActivitySource(id, {read,
extract, isActivityRef, getActivityTs})` (`extract` is 3.5's addition to the
spec's shape: the per-source cache extractor, `slackActivityTs`,
`linearActivityTs`, `gmailActivityTs`); `agent` stays core inside the
adapters. Dispatch per source: with `isActivityRef` (Slack's old rules) a
structured key or a scalar it claims goes to `getActivityTs` only (none or a
throw: null, never the cache); with neither `isActivityRef` nor `read`, a key
goes to `getActivityTs`; otherwise to `extract(read(), key)` (Linear, Gmail,
any key as before). Fail-open everywhere; `probe-task-adapters` checks the
registry path equals the old map's on every ref. The old
`readSlack`/`readLinear`/`readGmail`/`getSlackActivityTs`/`isSlackActivityRef`
deps still build the same three (the probes use them).

### Sleep is the user's notification system (2026-10-08)

Product rules; docs/designs/TASKS-DESIGN.md has the why ("Wake notifications" and the
2026-10-08 delta).
- **Every wake notifies.** `surface()`, `reopenHot()` and a dormant
  `wake`/`pick` stamp a persisted `lastWake {at, reason, from, notified}` (an
  allowlisted field in `normalizeItem`; `notified` starts false, a legacy
  lastWake without it reads true) and call the DI hook `onWake`; `server.js`
  turns an eligible one into a `wake:<taskId>` notification card (the WAKE
  connector in [notifications.md](notifications.md)) and records it with
  `markWakeNotified(id, at)` (no seq bump, no delta, saveSoon), so an alert a
  boot quiet window held stays owed across restarts. The store's `onDelta`
  resolves the card on any disposition.
- **No drip cap.** `sweepReturns` surfaces every due cool return at once,
  oldest first by `trigger.date` then seq; there is no `dripLedger` (an older
  file's is dropped on load).
- **Only the user ends a sleep.** `hotInput`/`hotResume` act only on an OPEN
  loop (a slept one is a noop, so a `claude-submit` clears only an open item
  too), and `evaluateReturn` ignores the watermark of a hot asleep loop and of
  every asleep/waiting/parked task whose `sourceRef.source` is `agent`, in any
  lane (that cursor moves on the user's typing; a dropped agent task still
  resurfaces once): its date, a new non-quiet typed `hotSignal` or the user's
  wake/pick returns it. A QUIET `hotSignal` on a slept loop records the
  episode and keeps it asleep (log `hot-quiet-asleep`). A date/wake reopen
  (`reopenHot` with any reason but `signal`) is manual-clear unless the DI
  predicate `isHotWaiting(terminalId)` (server: activity state `waiting`;
  fail-closed) says the terminal is still blocked on the prompt, where it
  keeps auto-on-resume so answering it clears it (else the 2026-10-05 stuck
  "waiting for you" returns). `hotResume` honors that stored policy over the
  type's until a new typed signal re-arms it, and both fence evidence timed at or before `lastWake.at` (reason
  `before-reopen`: a late claude-submit, a spool replayed after boot's first
  sweep). This reverses the 2026-07-28 rule; don't re-add input/resume
  clearing of a slept loop.
- **A date always rings.** `evaluateReturn` names an asleep/parked return
  by its due date before moved activity, and `surface()` keeps the date of an
  early `watermark` wake owed as the persisted `alarmAt`; `ringOwedAlarms`
  (each sweep) re-stamps a still-Tray task's `lastWake` as a `date` episode
  at that time (log `alarm`, `onWake`) and drops the alarm unrung once the
  task leaves the Tray.
- **Unwatch archives.** `unwatch()` moves the task to history as `dropped` (log
  `unwatch`); a failed durable flush restores the exact prior item. `watch()`
  never re-mints an id that history holds.
- **State files** load through [state-files.js](state-files.md). A corrupt
  `tasks.json` / `tasks-history.json` (or one that throws while applied) moves
  to `<file>.corrupt-<ts>`, that half boots empty, and a fresh
  `tasks-state-corrupt:<file>` card names the copy. A newer one makes both
  read-only all session (`flush()` still answers ok). Unknown keys round-trip
  (top, item, nested); mints stay whitelisted. The Slack wake manager prunes
  entries whose watch task is gone (never while tasks are read-only); a hand
  recovery re-baselines them.
- **Revive.** An `ingest` partial with `revive: true` re-creates a done task
  (the Linear Plan acting on a finished ticket); never persisted, never
  defaulted.
- The FE's left strip lists dormant tasks in a separate **Sleeping** group
  (`public/js/wake/{list,sleep}.js`); Tray/Today stay dormant-free.

### The Claude submit signal

Claude's root `UserPromptSubmit` hook (`claude-session-event` →
`/signal?type=claude-submit`) is an exact submit signal that clears the open hot
item even when a restart emptied the server's draft buffer, accepted only for
the current invocation's root session id, never for a `<task-notification>`
turn, and only within 2s after an Enter the server saw, fenced at that Enter
(a loop born after it survives; a blank Enter alone stays passive; a spooled
submit is dropped at boot).

Gates: the `claude-submit` row in [Verification gates](#verification-gates).

### API-error stops and Continue

The same shim posts Claude's root `StopFailure` (now with no matcher) as
`/signal?type=claude-stop-failure`: the turn ends like a Stop and finishes with
`activity.stop`, an `agent-stopped` card and the stops chip; a screen fallback
covers older launches. Its Continue (`agent-continue.js`) types "continue" into
the session on the user's click only, like the Reviews send (JSON, never
retried). Detail, residuals and gate rows: [agent-stops.md](agent-stops.md).

## The Codex exec runner (`codex-runner.js`)

`codex-runner.js` (moved out of `codex-slack-answer.js` in phase 3 increment
3.5b, verbatim; Ask Slack imports its machinery from there) exports
`createCodexStructuredRunner`, the shared runner for other server features:
Ask Slack's process machinery and exec,
byte for byte (env allowlist, every `-c` line, ephemeral read-only exec,
process-group kill, output cap, deadline), with caller instructions and JSON
schema in a private 0600 runtime dir, a prompt of at most 96 KiB on stdin only,
and the final message checked by the caller's `validate(text)`. Any item other
than a message or reasoning is `codex_tools_disallowed`, so it never researches.
Each runner owns its pool (structured default `maxConcurrent` 1), so a
background caller never makes Ask Slack answer `codex_busy`. It reuses a
successful `codex login status` for `statusCacheMs` (default 10 minutes; the
window describer passes 6 hours), and only while `$CODEX_HOME/auth.json`'s
inode, size and mtime are unchanged: a sign-in, sign-out or switch since the
check re-checks. A failed check or an exec-time auth failure re-checks too. Ask Slack still checks login before every answer. `nativeCodexPath`
resolves the npm launcher (`@openai/codex/bin/codex.js`) to its native
`codex-<platform>-<arch>` binary, skipping a Node start per call, and returns
its input unchanged for anything else; only the window describer uses it.
Errors use the fixed code table, whose messages are worded for Slack, so a
caller stores the code rather than the message.

## Forking a session (`agent-fork.js`)

The agent chip's Fork button (FE: [public/js/CLAUDE.md](../../public/js/CLAUDE.md))
posts `POST /api/terminals/:id/fork` `{workspaceId, cols?, rows?}` (JSON only,
`jsonOnly()`'s 415 `json-required` otherwise; never retried). The server opens a NEW window in the same
folder that continues the window's Claude or Codex conversation under a new id,
and the FE moves focus to it. `features.agentFork` lists the providers
(`claude,codex`; `SCRIPTORIUM_AGENT_FORK=0` → `off` and every fork is refused).

- **Answers.** 201 `{ok, terminal, provider, title, assumedPermission}`, with the
  workspace item `{type:"terminal", ref:{terminalId}}` and its title attached
  in the spawn's continuation (before the 201, like `POST /api/terminals`).
  Every refusal is the envelope `{ok:false, code, result, error}` (4.5b: `code`
  is the result in snake_case via `forkRefusalCode`, `zsh-missing` kept, every
  `blocked:<code>` is `blocked`): 400 `invalid_request` bad body, 404
  `not-found` (`terminal_not_found`), 503 `restarting`, 500 `spawn-failed`. 409: `gone`, `review`, `restoring`, `no-session`,
  `unsupported-provider` (Cursor), `not-owner`, `identity-drift`, `changed`,
  `in-flight`, `cwd-unavailable`, `source-not-in-workspace`,
  `unsupported-approval` (Codex `untrusted`: its CLI rejects `-a untrusted`),
  `blocked:<code>` (the resume builder's). The title is the source item's
  (else the folder's) with any ` (fork N)` stripped, then ` (fork)`,
  ` (fork 2)`, … unique in the workspace, numbered in the same synchronous
  run as the `addItem` (two concurrent forks of same-titled windows differ).
  The spawn runs under a reserved terminal id: a failure after the host
  registered the terminal (the descriptor's ready write, its 15 s deadline)
  closes it again and drops the descriptor (500 `spawn-failed`, never
  `cwd-unavailable`), so no shell outlives it outside every workspace.
- **Mid-turn is allowed.** No busy, prompt-open, workflow or routing refusal:
  the fork copies the conversation up to the last record the CLI saved, and
  the source keeps running untouched. A click within 300 ms of a hook waits
  out the flush; a build missing model/effort is retried once after 300 ms;
  a fork build (only) reads a trailing partial line up to its last complete
  line (a resume still blocks on it). An exited source forks its last bound
  session. A live Claude source must still be the conversation its PID map
  names (`currentClaudeIdentity`: a mismatch is `identity-drift`; an
  unreadable map or ps logs and allows). Every async step re-runs the gate
  pinned to the session, its `aiSession`, generation and id (`changed`).
- **Argv.** `buildAgentResumeLaunch(spec, {fork})`, pure, from the SOURCE's
  spec (never persisted, never claimed): Claude `--resume SRC --fork-session
  --session-id NEW` (NEW = a server-minted lowercase UUID ≠ SRC; never `-n`,
  which breaks account replay); Codex `fork … --no-daemon SRC` with every `-c`
  before `fork` (Codex mints the id). It reaches the shell as a version-2,
  kind `fork` one-shot descriptor in `STATE_DIR/agent-launches/` (`agent-launch.js`:
  argv re-validated at claim, ≤64 elements, each <900 B with no NUL/CR/LF;
  hour-old files swept; an old helper refuses version 2). The registry never
  holds the argv; preexec carries the bare provider word, so the launch is
  idle (Claude repaints the in-flight turn as "Interrupted"; no card).
- **Bind guard.** `session.agentForkGuard` (memory only) makes
  `recordAgentResumeHook` refuse SRC for the launch's whole life and, for
  Claude before the first bind, any id but NEW unless the pane's root Claude
  itself runs it (its PID map, `currentRootAgentResumePayload`: an in-TUI
  `/clear`, `/new` or `/resume <other>` before the fork's first turn; the
  guard then follows it). A nested CLI or stray hook has no such proof
  (logged `[agent-fork] … refused`). A precmd or a plain-shell preexec clears it. Without it the always-scheduled
  bootstrap or a Stop root refresh could bind SRC: the claim fails and the fork
  turns `duplicate-session`. `discoverCodexResume` also drops a held rollout
  that another held rollout's first `session_meta.forked_from_id` names, which
  covers a restart's re-seed (no guard then). An unbound Codex fork's bootstrap
  keeps looking for ~20 s (its rollout opens 1-2 s after spawn, 9-14 s on a slow
  start); past that it binds at its first Stop.
- **Binding.** Claude writes `<NEW>.jsonl` only at the fork's first turn, so
  the fork stays unbound until its first Stop, which can carry a metadata-only
  transcript (`effort` null until a later Stop). A reboot before then leaves a
  plain shell and the missing-session-id notice; nothing was said yet. Codex
  binds through the bootstrap at startup; its recovery is blocked until the
  first turn writes `turn_context`, like any fresh Codex session.
- **`not-owner`** only when the source is live AND another window holds its
  claim (a failed seed must not block forking).
- **Accepted, not handled.** The fork's shell is fresh (nothing the source's
  shell exported); Claude copies its own title and file history into the fork;
  each fork is a full CLI process plus a transcript copy (no cap beyond one
  in-flight fork per source); two agents may edit one checkout (worktree forks
  are a later phase); an exited source's identity cannot be re-proved; an
  in-TUI `/resume SRC` inside the fork is ignored until that CLI exits; the
  Claude account is a balanced pick (no affinity); session-only flags
  (`--mcp-config`, `--agent`, Claude `--add-dir`) are not carried; a restart
  between the descriptor and the bind loses the guard (Claude's PID map is
  exact; Codex has the filter).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `task-store.js`, `task-adapters.js` | `probe-task-{store,adapters,transport}` | ~1.3s |
| ↳ the wake path (`lastWake`/`onWake`/`markWakeNotified`/`onDelta`/`onStateProblem`) or the WAKE wake-notification block in `server.js` | + `probe-notif-all.sh task-wake sources` (+ `probe-pr-review-isolation` when review-terminal eligibility changes; + `scripts/probe-all.sh signal-spool` when the `hotInput`/`hotResume` reopen fences change: it replays a submit spooled during a sleep after boot's first sweep) | ~12s (+ ~55s; + ~3 min) |
| `agent-activity-lib.js`, `agent-input-tracker.js`, the screen-verdict / waiting exits in `agent-activity.js` | `probe-ai-activity`, `probe-screen-activity`, `probe-agent-activity-waiting` (the prompt-dismissed exit and the post-signal fence measured from the read's start), `probe-agent-activity-workflow` (the footer window and workflow-row liveness), `probe-agent-input-tracker`, `probe-agent-state-shadow` (legacy and shadow consumers equal), `probe-agent-tui-corpus` (the TUI fixture corpus, both ways) (these seven are pure, unit tier), `probe-activity-settle` (+ `scripts/probe-all.sh codex-stop` when the `/signal` route's Notification wait changes: it drives the exit end to end) | ~37s |
| ↳ the sleep inhibitor in `agent-activity.js` (`createSleepInhibitor`, `updateSleepInhibitor`, the rescan tick in `start()`), `start()`/`stop()`'s `every()` timers, or `SLEEP_INHIBITOR_MODE` in `config.js` | `probe-sleep-inhibitor` (pure; unit tier: each mode, injected and via a fake darwin/linux adapter, the rescan, an in-flight release, a spawn error, shutdown, `createAgentActivity`, the three timers' names, periods, order and cancels) (+ `probe-config-env` for `SLEEP_INHIBITOR_MODE`) | <1s |
| ↳ the grid-read start checks in `agent-activity.js` (viewer demand gate, item 10b) or its `mirrorForRead` reads (lazy seeding) | + the ↳ demand-gate row (for a `mirrorForRead` read, the ↳ lazy-seeding row) in [terminal-backend.md](terminal-backend.md#verification-gates) | see there |
| ↳ the API-error stop marker (`activity.stop`), `claudeFooterApiErrorStop`, `readClaudeComposer` | + the rows in [agent-stops.md](agent-stops.md#verification-gates) | see there |
| ↳ the `onAgentActivity` hook (incl. the held-Stop call in `applyAgentSignal` and the `surfacedBefore` pass-through from `commitPendingAgentDone`; since 3.5 `server.js` passes `pluginCore.emitActivity`, which fans out to `terminals.onActivity` listeners (the window-descriptions plugin's since 3.14; a plugin's throw is reported once, a core listener's rethrown to the "Agent activity hook failed" log)) | + the ↳ hook row in [window-descriptions.md](window-descriptions.md#verification-gates) | see there |
| `test/helpers/activity-harness.mjs` (the real `createAgentActivity` on fakes and the real task store: `isolatedStateDir`, `createActivityHarness`, its fake mirror's frames, `show`/`sample`/`parkedRead` and the card and WAKE item lookups) | `probe-agent-activity-waiting` (pure, unit tier: every case runs through the harness) + `probe-agent-tui-corpus` (its machine path, and the refusal of a state dir `config.js` did not load with) | ~4s + ~3s |
| `test/fixtures/agent-tui/**`, `scripts/fixtures/agent-tui-seed.mjs`, `scripts/probe-agent-tui-corpus.mjs` | `probe-agent-tui-corpus` (pure, unit tier: the corpus shape, the seed files as the generator writes them, each point both ways, the checker's self-tests through its own emitters) + `probe-publish-hygiene` | ~3s + ~5s |
| `scripts/record-agent-fixture.mjs`, `test/fixtures/agent-tui/steps/**` | `probe-record-agent-fixture` (unit tier: a fake CLI, never a real one; recorder runs and refusals, the shipped steps parsing) + `probe-agent-tui-corpus` + `probe-publish-hygiene` | ~12s + ~3s + ~5s |
| `agent-resume.js`, `agent-recovery.js`, `agent-process.js`, `cursor-hooks.js`, the signal-spool / hot-lane code in `server.js` | `scripts/probe-all.sh agent-resume agent-resume-lib agent-recovery agent-process codex-stop signal-spool` + `probe-server-layering` (S8 the `/signal` handler, S12 `SYNC_PATH`; pure) + `node --test test/unit/agent-recovery-async-readers.test.mjs` (4.12's async readers: timeout, abort, sync parity; fake lsof/ps/sqlite3 on PATH) | ~4 min (under load) |
| ↳ the `fork` option of `buildAgentResumeLaunch`, `transcriptState`/`transcriptUpdateSince`'s `tolerateTrailingPartial`, the `forked_from_id` filter in `discoverCodexResume`, `currentClaudeIdentity`/`agentResumeClaimOwner`, the `agentForkGuard` checks in `agent-activity.js` | + the `agent-fork.js` row below | see there |
| ↳ `cursor-hooks.js` (the opt-in rule `cursorUserHooksEnabled`, the merge, its log line, the uninstall) or `scripts/cursor-hooks-uninstall.mjs` | + `probe-cursor-hooks` (pure; unit tier; a temp HOME: no `~/.cursor` creates nothing, the merge keeps user entries and logs `merged`/`(unchanged)`, the uninstall function and CLI remove only marker entries and are idempotent, the real `~/.cursor/hooks.json` unchanged) + `probe-config-env` (the truth table); the uninstall's `owns` narrowing: + `probe-purge` | <1s + ~3s |
| ↳ `trustedCursorDescribeFiles` (or the Cursor path helpers above it) in `agent-resume.js` | + `probe-window-description-digest` (pure; unit tier: both binding forms without a scan, the scan fallbacks, the session's own files outside the roots and symlinks refused, no `store.db`/`prompt_history.json` read and no SQLite open of a cold WAL decoy) + `probe-window-description-transport` | <1s + ~20s |
| ↳ the `claude-submit` route in `server.js`, `claudeSubmitVerdict` + the Enter stamps in `agent-activity.js`, `scripts/shims/claude-session-event.sh` (+ its `viewer-bin.js` render and the golden `scripts/fixtures/viewer-bin/`) | + `scripts/probe-all.sh claude-session-transport` (the 2026-10-06 incident through the generated hooks, managed + unmanaged) + `probe-agent-signal`, `probe-viewer-bin` (pure; unit tier); `codex-stop` (window/skew/generation/Enter-fence matrix) and `signal-spool` (boot drop) are in the row above | ~30s + <1s |
| `codex-runner.js` (the shared Codex exec, process pool, structured runner and `nativeCodexPath`) | the `codex-slack-answer.js` row in [slack.md](slack.md#verification-gates) (`probe-codex-slack-answer` imports from both modules) + `npm run probe:window-descriptions` | ~9s + ~40s |
| `agent-fork.js`, the `/api/terminals/:id/fork` route + `agentFork` wiring in `server.js`, `agentForkGuard` (`terminal-registry.js` default) | `npm run lint:server` + `npm run probe:agent-fork` = `probe-agent-fork-lib` (pure; unit tier: gate matrix incl. mid-turn allowed, titles incl. concurrent forks, copy, a post-registration spawn failure closed, `resumeAssumeYolo` passed through) + `scripts/probe-all.sh agent-fork` (fake claude/codex, 415/400/404/409 spawn nothing, item before the 201, exact argv, source byte-identical, guard incl. a fork whose own PID map names SRC after the bind and an in-TUI `/clear` before it, Codex parent held open, restart re-seed) + `probe-agent-fork-browser` (the FE row in [public/js/CLAUDE.md](../../public/js/CLAUDE.md)); + `scripts/probe-all.sh agent-launch` (the version-2 fork descriptor) + `npm run probe:pr-reviews` when `agent-launch.js` changes | <1s + ~1.5 min + ~10s |
| `scripts/probe-platform-sites.mjs`, `agent-recovery.js`'s sync ps/lsof/sqlite3 sites, `terminal-host.js`'s ptyhost kills | `probe-platform-sites` (pure; unit tier: each stays sync, the close's kill off the loop in order) + `probe-server-layering` (S12: the `SYNC_PATH` readers never wait) | <1s |
| `agent-signal.js` | `probe-agent-signal` (pure; unit tier) | <1s |
| `viewer-bin.js`, `scripts/shims/*` (its templates) | `probe-viewer-bin` (pure; unit tier; byte-for-byte against the golden `scripts/fixtures/viewer-bin/`, updated in the same change; plus the wrappers' `$PATH` fallback, self-exec guard and `--plugin-dir` rule under `/bin/sh`, and the `claude` shim's nesting guard (under `script` for a TTY), runner arm and admin list against the runner's, and the rc's notice-before-resume order) + for a shim's behaviour `scripts/probe-all.sh agent-resume codex-stop signal-spool agent-launch claude-session-transport terminal-env` (+ `npm run probe:pr-reviews` for `codex.sh`; + `claude-session-runner` for `claude.sh`) | <1s + minutes |
| ↳ the agent-binary resolution (`config.js` `resolveExecutable`/`resolveAgentBinaries`, the `__rv_which` fallbacks) or a consumer's `""` = not installed | + `probe-config-env` (the truth table) + `probe-codex-slack-answer`, `probe-pr-review-agent-settings`, `probe-claude-session-service` (the `""` arms; pure, unit tier) + `npm run probe:pr-reviews` + `npm run probe:window-descriptions` (and `:native`) + `npm run probe:usage` + `scripts/probe-slack-all.sh search-transport` + `probe-requests-clean-main` + `probe-requests-reap-orphans` (the requests plugin's) | ~3s + minutes |
