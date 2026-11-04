# Agent adapters — CLI versions, store paths, the degraded badge and hooks-first state — agent guide

This doc covers what the app knows about each agent CLI it drives (Claude Code,
Codex, the Cursor Agent): `agent-adapters.js` (the registry, the `SUPPORTED`
matrix, support levels, the cached `--version` reader, the boot store probe)
and the leaf `agent-adapter-{claude,codex,cursor}.js` (each kind's facts and
store paths), from phase 3 increment 3.23. Also here: `GET
/api/agents/support`, the terminal summary's `agentSupport` and `signalHealth`,
the degraded badge in the terminal header, the
`SCRIPTORIUM_AGENT_STOP_CLASSIFIER` flag, and the hooks-first agent state of
phase 4 increment 4.26 (each adapter's two state readers, `agents.stateMode`,
the shadow store `agent-adapter-state.js` and its report). The activity
machine, recovery and hooks these feed: [agents.md](agents.md). Hard rules,
the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## The registry and the leaves

An adapter is `{id, label, executables, detect, version(), capabilities(version),
stores, nativePath, launchArgv, resumeArgv, hookConfig, footerGrammar,
stateRules, structuredState(session), screenState(view, ctx)}` (`ADAPTERS`,
`adapterFor(kind)`, `AGENT_KINDS`).

- **Leaves** (`agent-adapter-<kind>.js`) hold one kind's facts: id, label,
  executable names, the `--version` grammar (`parseClaudeVersion` etc.), the
  capability table, the store functions, `nativePath`, the hook files and
  events `viewer-bin.js` renders for it, and its data-only state rules
  (`CLAUDE_STATE_RULES` etc., spread as `stateRules`;
  [below](#hooks-first-state-426)). They import `node:` modules only and
  do nothing at import, because `agent-resume.js`, `agent-recovery.js`,
  `codex-runner.js` and `agent-launch.js` (which also runs as the standalone
  `--claim` helper) import store and native-binary functions from them; the
  registry imports those modules, so stores there would make cycles.
  `agent-adapter-state.js` is not a leaf but the shadow store: it imports only
  `state-files.js` and `atomic-json.js`, and the registry never imports it.
- **The registry** (`agent-adapters.js`) assembles each adapter from its leaf
  and adds the delegations. They delegate and never rewrite: `launchArgv` is
  `agent-launch.js` `buildAgentLaunchArgv`, `resumeArgv` is `agent-resume.js`
  `buildAgentResumeLaunch`, `hookConfig` is `viewer-bin.js`
  `renderViewerBinFiles` filtered to the kind's files, `footerGrammar` is
  `agent-activity-lib.js` `classifyAgentFooter` (its regexes stay there),
  `detect` is `classifyAiCommand`, and `structuredState`/`screenState` are
  `agent-activity-lib.js` `structuredStateFor`/`readAgentScreen` bound to the
  leaf's `stateRules`.
- **Env reads.** The leaves read the internal key (`env.REPORT_VIEWER_CODEX_STATE_DB`)
  from an injectable `env`, never by importing `config.js` (that loads the env
  files, and a leaf that unit probes import must not). The default `env` is
  `envWithRows(<the leaf's rows>)` (`config/env.js`, 2.12): the launched env
  with those rows as `config.js` resolved them (either spelling, an env file
  too) under their internal names; before `config.js` installs, the row
  resolves from the launched env alone. `agent-adapters.js`'s store probes pass
  `env` through, so an omitted one takes the same default. Never read
  `process.env` (the lint rule) or `env.SCRIPTORIUM_*`.

## Detection: the shell's command markers

`detect` (`agent-activity-lib.js` `classifyAiCommand`) names the agent a
command line runs: its first word past the line's `NAME=value` pairs and the
prefixes `env`, `command`, `exec` and `npx` with their options, in any order
(`commandHead`; `command -v`, `env -S` and `npx -c` run none, clustered too:
`command -pv`). After `npx`, the agents' npm packages
(`@anthropic-ai/claude-code`, `@openai/codex`) name their bins. Only a list's
first command counts (`shellCommandWords` stops at an unquoted `;`, `&`, `|`
or newline; a backslash-newline continues), so `claude; make` starts no turn. The generated rc's
`__rv_preexec` (`scripts/shims/zshrc.sh`) feeds it two OSC 777 markers per
line: `preexec2;<token>;<line as typed>` (unchanged; it binds
`REPORT_VIEWER_AGENT_INVOCATION_TOKEN`) and, since phase 3 increment 3.24,
`cmd3;<token>;<line with aliases expanded>` (the first
line of zsh's `$3`, which puts each command of a `;` list on its own line;
BEL, ESC, CR and tab blanked, so the marker stays newline-free; the first 4096
characters; none when `$3` is empty, as for the rc's own launch call).
`cmd3AgentKind` adds the expanded line's agent only when the typed line named
none and the tokens match: `alias cc='claude --model opus'` starts Claude,
while an alias of `claude` to a wrapper script stays Claude.
`agent-activity.js` then starts it as a typed agent (`startShellAgent`), and
`agent-recovery.js` `latestAgentStateFromMarkerText` reads HISTORY the same
way. A SessionStart carrying the line's token that overtook both markers
(`sessionStartAwaitsMarker`) is kept by a line naming no agent, and the cmd3
start pairs with it as a typed start does. An old server ignores `cmd3` (it
starts with neither `preexec2;` nor `preexec;`); an old shell emits only
`preexec2`, read as before; a live shell keeps its rc until it respawns.
Gates: the `agent-activity-lib.js` and `viewer-bin.js` rows in
[agents.md](agents.md#verification-gates), `probe-shell-marker-lifecycle`
(pure, unit tier: the real activity and recovery through every
hook/marker order, and `;` lists), and `scripts/probe-all.sh terminal-env`
(an alias end to end).

## Store paths: one function per meaning

The store functions keep exactly the precedence of the sites they replaced.
Store resolution is byte-identical for every site, so no live session is
reclassified. Each reads its env at call time and takes `{env, homedir}` as the
probe's seam. They do **not** share semantics and are never merged. Any
`realpath` stays at the site that took it.

| function | resolves to | sites |
|---|---|---|
| `claudeConfigDir()` | `$CLAUDE_CONFIG_DIR`, else `~/.claude` (empty counts as unset) | the two below |
| `claudeSessionsDir(profile?)` | `<profile>/sessions`; `undefined` (unmanaged) uses `claudeConfigDir()`; a profile that is not an absolute path gives `null` (deny: never borrow the shared map) | `agent-recovery.js` `readTrustedClaudePidMap` (the PID map follows the cswap profile, `claudeConfigDirForSession`); the store probe |
| `claudeTranscriptTrustRoot()` | `$REPORT_VIEWER_CLAUDE_TRANSCRIPT_ROOT`, else `<claudeConfigDir()>/projects`, resolved. **Never profile-aware**: a profile's projects dir would widen the transcript trust boundary | `agent-recovery.js` `discoverClaudeResume`, `agent-resume.js` `defaultTranscriptRoot("claude")` |
| `codexHome()` | `$CODEX_HOME`, else `~/.codex` | the window-descriptions plugin's `window-description-digest.js` (`session_index.jsonl`), the usage plugin's `codex-credit-usage.js` default and its poll |
| `codexChildHome({env})` | `$CODEX_HOME`, else `$HOME/.codex` from the child's env, else the server's home | `codex-runner.js`'s login check (`auth.json`) |
| `codexTranscriptRoot()` | `$REPORT_VIEWER_CODEX_TRANSCRIPT_ROOT`, else `<codexHome()>/sessions`, resolved | `agent-recovery.js` `discoverCodexResume` (realpaths it), `agent-resume.js` `defaultTranscriptRoot("codex")` |
| `codexStateDb()` | `$REPORT_VIEWER_CODEX_STATE_DB`, else `state_5.sqlite` in `$CODEX_SQLITE_HOME`, else in `codexHome()`, resolved | `agent-recovery.js` `readCodexThreadState`; the store probe |
| `codexDefaultSessionsDir()` | `~/.codex/sessions`, ignoring `CODEX_HOME` and the override (as before) | the usage plugin's `listCodexRollouts` (rate limits) |
| `cursorChatRoot()` | `$REPORT_VIEWER_CURSOR_CHAT_ROOT`, else `~/.cursor/chats`, resolved | `agent-recovery.js` `discoverCursorResume` (realpaths it), `agent-resume.js` (the Cursor trusted roots, `defaultTranscriptRoot("cursor")`) |
| `cursorProjectsRoot()` | `$REPORT_VIEWER_CURSOR_TRANSCRIPT_ROOT`, else `~/.cursor/projects`, resolved | `agent-resume.js` (trusted after the chat root) |

`state_5.sqlite` is fixed. `codexNewerStateDbs(db)` lists any `state_N.sqlite`
with N > 5 beside it, but only for diagnostics (the store probe reports it).
It never changes which db recovery reads.

These keep their own functions on purpose: the file picker's deny list
(`server.js` `PRIVATE_FILE_PATHS`), `claude-accounts.js`'s legacy shared
profile, `cursor-hooks.js` `cursorUserHooksPath`, the usage plugin's `cursor-usage.js`
`defaultCursorStateDb`, `capabilities.js`'s `~/.claude/local` and
`window-description-claude.js`'s runtime root.

**Native Codex binary.** `agent-adapter-codex.js` holds both resolvers, moved
verbatim. `nativeCodexPath(path)` returns a path (formerly in `codex-runner.js`,
which re-exports it for `server.js` and its probes). `resolveNativeCodex(launcher)`
returns `{binary, env}` or `null`, together with `CODEX_NATIVE_TARGETS`
(formerly in `agent-launch.js`, which re-exports both). The adapter's
`nativePath` is `nativeCodexPath`.

## Version detection

`readAgentVersion(kind, {binary})` runs `<binary> --version` through
`platform.execAsync` and never throws. `binary` is `config.js`
`AGENT_BINARIES[kind]`, the CLI the shims resolve.

- **Timeout.** 2 s (`VERSION_TIMEOUT_MS`). A guard at timeout + 500 ms also
  ends the read when a grandchild keeps the CLI's stdio open.
- **Env.** The CLI gets only `HOME`, `USER`, `LOGNAME`, `PATH`, `LANG`,
  `LC_ALL`, `LC_CTYPE` and `TMPDIR`: no app secret and no `REPORT_VIEWER_*` key.
- **PATH.** The CLI's realpath dir, then the dir of `process.execPath` (node),
  then the server's `PATH`. Under launchd's short `PATH` a node-script CLI
  (`#!/usr/bin/env node`) would otherwise exit 127 before printing anything.
- **Codex.** The npm launcher is read through `nativeCodexPath`, so no Node
  process starts.
- **Cache.** Keyed by the binary's realpath plus a stamp of
  dev:inode:size:mtime, so a reinstall that keeps the mtime still misses.
  Concurrent reads share one spawn.
- **What is cached.** A parsed version, a non-zero exit and unrecognised output
  are cached. A timeout, a failed spawn and an exit 126 or 127 (the CLI's
  interpreter, or a command it runs, not found or not executable) are not
  cached: the next read retries. None is ever `degraded`: an unknown version is
  `untested`.
- **When it runs.** After listen, and when a kind first appears in a terminal
  in this boot (`agent-activity.js` `onAgentKindSeen`). It never runs on a
  request. A CLI updated after its kind first appeared shows its new version
  at the next boot.
- **Sync read.** `cachedAgentVersion(kind)` returns the last result for
  synchronous readers (the terminal summary).

Grammars, first matching line wins:

- Claude: `2.1.288 (Claude Code)`.
- Codex: `codex-cli 0.164.0`.
- Cursor: `2026.10.14-941492e`.

Versions compare on their numeric core only (`compareAgentVersions`), so a
Cursor build hash or a pre-release tag is ignored.

## SUPPORTED and the levels

`SUPPORTED[kind] = {testedMin, testedMax, degradedBelow?}`, seeded 2026-10-29
from the version pins in comments plus the CLIs installed on the dev machine:

- **Claude.** 2.1.288 to 2.1.288 (the pin in `agent-signal.js`,
  `agent-activity-lib.js` and agent-stops.md).
- **Codex.** 0.161.0 to 0.164.0 (pins in `viewer-bin.js` and `agent-resume.js`).
- **Cursor.** 2026.10.14-941492e (no pin; the installed build).
- **Floors.** No `degradedBelow` and no capability floor is known yet. Every
  capability has `since: null`, except Cursor `fork`, which is `since: false`
  and not needed.

`supportLevel(kind, version, {store})` gives `{level, reason}`:

- **`ok`.** The version is inside the tested range.
- **`untested`.** The version is past `testedMax` (after every CLI
  auto-update), below `testedMin`, unknown (a timeout, not installed,
  unparsable), or the kind has no range.
- **`degraded`.** The version is below `degradedBelow`, a `needed` capability
  is missing, or the kind's store probe says `degraded`. A degraded store
  degrades the kind whatever its version.
- **Combining.** An `untested` store lifts `ok` to `untested`. A store with no
  evidence (`level: null`) changes nothing. Reasons are joined with `; `.

`untested` is never shown in the UI. Only the API carries it:
`/api/agents/support` and a summary's `agentSupport`.

## The store probe (boot)

`probeAgentStores({claudeSessionsDirs})` runs once at boot and returns one
entry per kind.

- **Codex.** `PRAGMA table_info(threads)` on `codexStateDb()`, read-only,
  through `platform.sqliteQuery` (`query_only`, a 2 s timeout). The result
  depends on the db:
  - The db is missing or unreadable: `level: null`.
  - The db has no `threads` table, or lacks one of `CODEX_THREAD_COLUMNS` (the
    columns `readCodexThreadState` selects): `degraded`.
  - A newer `state_N.sqlite` sits beside it: `untested`.
  - Otherwise: `ok`.
- **Claude.** The dirs are the shared `claudeSessionsDir()` plus each cswap
  profile's. The probe reads the 8 newest readable `sessions/<pid>.json` and
  checks each against `CLAUDE_PID_MAP_FIELDS`:
  - A map must carry a numeric `pid` and non-empty `sessionId`, `cwd` and
    `procStart`. A `startedAt`, if present, must be a finite number.
  - A field missing or mistyped in **every** map read, two or more read (a
    shape change): `degraded`, the field named in `missing`.
  - A field missing from only some maps: `ok`, the gap noted in the reason.
    Claude 2.1.288 leaves `procStart` out of a map whenever its own `ps`
    lookup fails, so one map short of it is no evidence.
  - A gap in the one readable map: `untested` (shown in the report, no badge),
    since one map short of a field is no proof of a shape change.
  - No readable map: `level: null`, never `degraded`.
  - A map still being written is skipped and not counted.
- **Cursor.** Not probed (`level: null`).

## Exposure

- **The boot read.** `server.js` `checkAgentSupport` runs after listen. It
  reads every kind's version and runs the store probe over the shared sessions
  dir plus each restored terminal's account profile. It logs
  `[agents] support claude=ok@2.1.288 …`, plus one `[agents] <kind> degraded:`
  warning per degraded kind. A probe instance (`INSTANCE_MODE` `probe`) reads
  neither, because its agents are fixture scripts, so every kind there is
  `untested`.
- **`GET /api/agents/support`.** Returns `{checked, checking, agents}`.
  `agents[kind]` is `{version, level, reason, diagnostics}`: binary, path, raw
  output, `checkedAt`, the tested range and the store entry. It is built from
  the last reads (`agentSupportFor` → `describeAgentSupport`) and never spawns.
- **`agentSupport` on the terminal summary.** The same
  `{version, level, reason}` for the foreground agent: the live preexec's kind,
  else a tracked resume's provider. There is no key without an agent.
- **`signalHealth` on the terminal summary.** From `agent-activity-lib.js`
  `agentSignalHealth`. Its values:
  - No key: no hook-capable agent in the foreground.
  - `{state: "awaiting"}`: hooks are expected but none has arrived yet.
  - `{state: "seen"}`: a hook signal arrived for this run.
  - `{state: "missing", since}`: the 120 s fallback (`AI_FINISH_FALLBACK_MS`)
    ran out with no hook signal, so the run finishes turns by the quiet-timer
    heuristic. A `terminal` frame carries the change. The next agent start
    clears it.
- **The degraded badge.** `public/js/terminals.js` `syncAgentSupportBadge`
  shows the badge, run from `updateAgentSessionDisplay` (every summary's way
  in).
  - It renders as `.terminal-agent-support`, a peach (`--accent-warn`) pill
    reading "degraded" that ends the header's title row, with the reason as its
    title.
  - It shows **only** for `level === "degraded"`. `ok`, `untested`, a missing
    field (an older server) and `signalHealth` show nothing.
  - It is in the window-descriptions plugin's `client/window-description.js`
    `HEADER_HOVER_EXCLUDE` and the describe button's `:hover` mirror in its
    `styles.css`, so its native tooltip
    never stacks on the hover card.
  - An old FE ignores both fields.

## The stop classifier flag

`SCRIPTORIUM_AGENT_STOP_CLASSIFIER=english|off` (legacy
`REPORT_VIEWER_AGENT_STOP_CLASSIFIER`) is read once at load off `ENV`
into `config.js` `AGENT_STOP_CLASSIFIER`, from the resolved config: its
`config/schema.js` row is `agents.stopClassifier` (shell or env file, any
case). Unset, empty or any other value means `english`; any other value also
logs an `invalid` config diagnostic.

The English classifier reads an agent Stop's final message and decides two
things: a message that asks the user something is `waiting`, and one that says
it is parked on background work is `running`. It understands English phrasing
only (`agentMessageRequestsInput` and `agentMessageIndicatesBackgroundWork`).

- **Where it applies.** Every Stop site reads it through `stopTextRequestsInput`
  and `stopTextIndicatesBackgroundWork`: the live `/signal` route and the spool
  replay (`agent-signal.js` `classifyAgentSignal`).
- **`off`.** Use it for an agent that answers in another language. No final
  text is read, so a Stop is a completion unless its payload shows work, and
  the hooks, the screen and the process exit decide the rest.
- **Changing it.** Takes a restart.

## Hooks-first state (4.26)

An agent terminal's turn state rests mostly on the screen rules (the footer
regexes and position rules in `agent-activity-lib.js`), which any CLI update
can break. Phase 4 increment 4.26 adds the hook outcomes the `/signal` route
already decides as a second, structured source. `agents.stateMode` says what
the activity machine does with it. The default, `shadow`, changes nothing a user
sees and collects the evidence 4.27 reads when the 7-day S-HOOKS soak ends,
before it flips the default. The code: the readers and the resolver (pure, in
`agent-activity-lib.js`), the seams (`agent-activity.js`'s "Hooks-first agent
state" block), the store `agent-adapter-state.js` and
`scripts/agent-state-shadow-report.mjs`.

### The two readers

- **`structuredState(session)`** (`structuredStateFor(rules, session)`) returns
  `{state, source: "hook", confidence: "high", at, origin}` from
  `session.agentHook`, or null in five cases: there is no record; the record
  belongs to another `aiSession`; it belongs to another lifecycle generation
  ("Its generation" below); `aiPendingDoneMode` is one of
  `rules.deferDoneModes`; or a viewer Enter of this lifecycle generation is
  newer than the record (`aiSubmitEnters`). An Enter that a `claude-submit`
  consumed vouched for that submit, whose own record is the newer one, so it
  never voids a record.
- **`screenState(view, ctx)`** (`readAgentScreen(view, {previousRows,
  footerRows}, rules)`) is the sample `runAgentScreenSample` used to make
  inline, moved whole. It makes the same lib calls under the same mid-frame
  guard and returns its side effects instead of making them. The result is
  `{verdict, state, source: "screen", screenOnly, turnStartScreenOnly,
  confidence, evidence: {inputChrome, pendingDialog, parked,
  workflowAdvanced, apiErrorStop}, workflowRows, workflowHoldEnded}`:
  - `confidence` is `low` when `screenOnly`, else `medium`;
  - `turnStartScreenOnly` is true for a running verdict (busy or background)
    of a kind whose `turnStartHook` is false (Codex, Cursor).
    `noteAgentScreenSample` keeps it in `session.agentScreenLast`;
  - `workflowRows` is null exactly on a frame mid-repaint;
  - `state` comes from `SCREEN_VERDICT_STATE`: busy and background are
    running, waiting is waiting, interrupted and idle are idle (settled), and
    unknown is none.

  `probe-agent-adapters` pins it against a verbatim copy of the old inline
  sample.

| `stateRules` field | claude | codex | cursor |
|---|---|---|---|
| `screenOnly`: verdicts no hook reports (never masked, low confidence) | interrupted | interrupted, waiting | interrupted, waiting |
| `mcpStartupRow`: a "Starting MCP servers" footer is screen-only (`agentFooterShowsMcpStartup`) | – | ✓ | – |
| `apiErrorStop`: reads `claudeFooterApiErrorStop` off whole frames | ✓ | – | – |
| `deferDoneModes`: no structured verdict while the done confirmation runs in one | stale-background, stale-background-fallback | – | cursor-turn-settle |
| `doneVetoScreenOnly`: hooks mode keeps the done confirmation's busy veto | – | ✓ (a queued prompt runs on after a Stop) | ✓ (an auto-turn fires no hook) |
| `turnStartHook`: a hook reports every turn's start; false: a running screen wins over a Stop's record, settled or a question (`turnStartScreenOnly`) | ✓ (`UserPromptSubmit`, accepted or automatic) | – | – |

**Hook records.** At five points the `/signal` route calls
`activity.noteAgentHook(session, agentHookRecord(type, …), signalSpoolMtimeMs)`.
A record changes no response, no commit and no dispatch.

| where in the route | record (state/origin) |
|---|---|
| an accepted `cursor-submit` or `claude-submit` | running/`submit` |
| a refused `claude-submit` the agent made itself (`isClaudeAutomaticSubmit`: a root `UserPromptSubmit` of the bound conversation, such as a task notification or a `/loop` wakeup) | running/`automatic` (the 202 stays) |
| a Cursor-foreground root `stop` with `status: "aborted"` (opt-in hooks; still ignored) that passes the completed path's provenance (`isCursorAbortedRootStop`, which never throws): the current invocation's token whenever the session has one, and once this lifecycle bound a conversation, that one (`session_id` or `conversation_id`, any case) | idle/`aborted` |
| the final dispatch: `waiting`, `running`, `done` (`claude-stop-failure` included) | waiting/`prompt` (a permission prompt) or `message`; running/`work`; finished/`stop` or `stop-failure` |
| SessionStart, `resume-exited`, a child or foreign event, an aborted stop failing that provenance (a nested cursor-agent run inherits the token) | none |

- **Its time.** `at` is the hook's own time: its journal's mtime, or now for
  an unjournaled hook. A late or redelivered hook therefore never replaces a
  newer record of the same run.
- **Its generation.** The record is `{state, origin, at, aiSession,
  generation}`, `generation` being `session.agentLifecycleGeneration` when
  stored. An in-TUI `/clear`, `/resume` or `/new` advances the generation and
  keeps the `aiSession`, so the previous conversation's record decides
  nothing (compared `?? null`: a record and a session with no generation
  match, either alone does not). The route records after any advance its own
  hook makes: a Stop's root refresh runs in `recordAgentResumeHook` before the
  final `noteHook`.
- **Memory only.** `session.agentHook` is not in `activity` and is never
  serialized. After a restart a session has no record until its next hook.
- **No new file read.** A Stop's verdict is the transcript classification the
  route already makes. Interrupt, MCP startup and prompt-gone stay screen-only.
  A later transcript reader (4.27 or Phase 5) restarts S-HOOKS.

### The resolver and the modes

`resolveAgentState(structured, screen, mode)` returns `{verdict, masked,
source, confidence}`.

- **When the screen wins.** The screen wins over a structured verdict in four
  cases:
  - its sample is `screenOnly`;
  - it shows a prompt gone: the structured state is waiting with origin
    `prompt` and the verdict is a known non-waiting one (a dialog's end fires
    no hook);
  - it shows a turn no hook reports: a `turnStartScreenOnly` sample (a Codex
    or Cursor busy or background read) over a structured finished, idle or
    waiting (a Stop's question), never over running (a Cursor auto-turn, a
    Codex queued prompt);
  - it carries an exit `applyAgentScreenVerdict` takes before its verdict
    branches: `workflowAdvanced`, `parked` or `apiErrorStop`.
- **`masked`.** True when the screen does not win and its verdict's state
  contradicts the structured one. A settled verdict contradicts only running
  or waiting, and `unknown` contradicts nothing.
- **The verdict.** legacy and shadow return the screen's verdict. hooks
  returns `"unknown"` (no transition) when masked.

The modes:

- **`legacy`.** The screen rules alone, as before 4.26. No hook record is kept.
- **`shadow`** (the default). Legacy behaviour, byte-identical for every
  consumer, plus the comparison below.
- **`hooks`.** Wired for a non-review session whose kind has an adapter:

| hooks mode | how |
|---|---|
| a masked screen sample moves nothing | `runAgentScreenSample` sets `evidence.hooksMasked`. `applyAgentScreenVerdict` turns the verdict `unknown` only after `notePromptSighting` and `applyPromptGoneSample` have seen the real one, because the 2026-10-05 stuck-waiting fix needs both. The workflow, parked and API-error exits are never masked, nor is a Codex or Cursor running screen over a Stop's record (settled or a question) |
| a Claude root Stop commits over a live busy read | `agent-done-confirmation.js` (default mode) computes `parked` (`agentFooterParked`) from the same footer it classifies and asks `activity.hooksMasksDoneVerdict(session, verdict, {parked})`: true for a structured `finished` with a busy or background read that is not parked, when the kind has no `doneVetoScreenOnly` (only Claude). The verdict becomes `unknown`, which commits. A parked read keeps the veto, as `screenWinsOver` keeps a parked sample, so in practice only a non-parked busy read is skipped. Codex and Cursor keep their veto |
| a wait only the screen reported never fires an OS push or a WAKE hot item on its own | a `screenOnly` sample's wait sets `aiWaitLowConfidence`. Its card is `fyi` (a toast), `emitHotLaneSignal` opens no hot item but advances the watermark, and `reconcileHotLaneFloor` skips it. The flag lasts as long as the wait: a later hook never upgrades it in 4.26 |

These stay legacy even in hooks mode: the raw-output fallback, the boot
stale-background check, the stale-background and cursor-turn-settle
confirmations, the spool replay, and Reviews.

Some sessions are never masked or compared, in any mode: review terminals
(`isReviewTerminal`), sessions with no `aiSession`, and kinds with no adapter.
A throw on any of these paths falls back to legacy (no mask, no record) and
logs `[agent-state] shadow error: <message>` once per process. hooks mode is
accepted although only partly wired, for 4.27's probes; the live run stays in
shadow.

### What the shadow measures

The shadow does not simulate hooks mode. It compares two verdicts per agent
terminal:

- **`legacyState`** is `activity.state`: idle, running, waiting or finished (a
  stopped turn counts as finished).
- **`hooksState`** is `shadowHooksState(legacyState, structured, screen)`.
  `screen` is the summary of the last whole-frame sample
  (`session.agentScreenLast`, memory only). The result depends on the inputs:
  - no structured verdict, or a screen that wins: hooks mode runs the same
    screen machine, so the result is the legacy state (`fromHooks` false);
  - otherwise the structured state (`fromHooks` true). A settled structured
    state (finished or idle) keeps a settled legacy state.
- **The key** is `<adapter>|<legacyState>|<hooksState>`, for example
  `claude|running|finished`. Agreement is literal `legacyState === hooksState`.

`evaluateAgentShadow` runs after the legacy machine has acted, at three
points: at `setTerminalActivity`'s tail (after its whole fan-out), after each
screen sample, and in a microtask after a hook's dispatch. Episodes are
edge-triggered:

- A new key ends the current episode and starts the next.
- An agreeing key counts at once.
- A disagreeing key counts only once it has lasted 10 s (`SHADOW_GRACE_MS`;
  `createAgentActivity`'s `shadowGraceMs`, which probes shrink). Its `first`
  and its example are the episode's start.
- A disagreement that ends sooner counts in `transient` instead.
- A closed session, a new `aiSession` or a review terminal ends an episode
  uncounted.
- **The clock.** An episode's length is measured from `startedMono` on the
  grace timer's own monotonic clock (`createAgentActivity`'s `shadowMonoNow`,
  default `performance.now()`; tests inject one), so a sleep or a wall-clock
  step never lengthens one. `startedAt` (the wall clock) only dates `first`
  and the examples.
- **`fromHooks`.** An episode is `fromHooks` once the structured verdict
  decided its hooksState at some point in it, raised at most once. A user's
  Enter can start a running episode the screen decides before its
  `claude-submit` or `cursor-submit` record lands; when the same key's
  structured verdict follows and the episode is already counted, the store's
  `noteFromHooks(key)` adds it to that count.

**Reading the counts.** A count is a disagreement between the legacy state and
the hooks-first verdict that lasted at least 10 s. It is evidence for 4.27,
never a proof that hooks mode would behave identically: hooks mode has its own
timers and edges.

- A screen that leads its hook by a second, such as a dialog painted before its
  Notification, is `transient`.
- A lasting `claude|waiting|running` is a Claude dialog that raised no
  Notification, held under a submit's running record. Hooks mode would mask
  it, so 4.27 treats that key as a blocker.
- `codex|running|finished` and `cursor|running|finished` never come from a
  turn no hook reports (a Cursor auto-turn, a Codex queued prompt) or from a
  Codex or Cursor Stop read busy: the running screen wins, so those agree as
  `<kind>|running|running`, with no transient. What remains under those keys
  is a Stop record that legacy holds running past the grace on a screen that
  does not read running.
- No `claude|*|waiting` comes from a question the previous conversation
  ended on: after an in-TUI `/clear`, `/resume` or `/new` its record decides
  nothing.
- `fromHooks` per adapter is the structured coverage (episodes the structured
  verdict decided at some point). Codex and Cursor stay mostly screen.

### The store and the report

`STATE_DIR/agent-state-shadow.json` is written by `agent-adapter-state.js`. Its
STATE_FILES row is `agent-state-shadow`: v1, `minVersion` 1, newer
`readOnly`.

```
{version: 1, since, counts: {"<adapter>|<legacy>|<hooks>": {n, first, last, examples, fromHooks}},
 transient: {"<adapter>|<legacy>|<hooks>": n}}
```

- **Fields.** `since` is the earliest episode counted. `examples` holds at most
  the 3 newest episode starts, all ISO. `fromHooks` (never above `n`) counts
  the episodes the structured verdict decided at some point. `fromHooks` and
  `transient` go beyond the spec's shape. The file holds no terminal id, cwd
  or text.
- **Writes.** `record(key, {at, fromHooks})` counts an episode and
  `noteTransient(key)` a short disagreement. `noteFromHooks(key)` adds 1 to a
  counted key's `fromHooks` (never above `n`; `n` and the times unchanged,
  the save scheduled). It does nothing while not recording, for a key outside
  the vocabulary or for one with no entry.
- **Validation.** `validateShadowFile` checks the key's shape
  (`SHADOW_KEY_RE`), not its vocabulary. A newer version's well-shaped keys,
  extra entry fields and unknown top-level keys are kept and written back.
  `record` adds only vocabulary keys (3 adapters × 4 × 4 states), and each map
  is capped at 128 keys.
- **Loading.** The file loads at boot in every mode:
  - a corrupt or version-less file is quarantined, with a card;
  - a newer file is served and never written;
  - one over 1 MiB, or one that can't be stat'ed, stays memory only, the file
    untouched.
- **Recording and saving.** Only shadow mode records. Saves go through
  atomic-json's debounced saver (30 s, 0600). The lifecycle entry is `agent-state
  shadow store`: start 145, stop 135 (after agent activity), flush 25.
- **Summary line.** While recording, at the end of each hour that counted
  something, it logs `[agent-state] shadow summary keys=<n>
  disagreements=<n>` (counts only). The hour is the lifecycle `every()` timer
  `agents.state-shadow-summary` (5.26; `/api/diagnostics` `timers`), which
  `start()` registers once and `stop()` cancels (a bare interval when the
  store is built without one).

`node scripts/agent-state-shadow-report.mjs <file> [--json]` reads the file
read-only. It never calls `loadStateFile`, so it never moves a file aside.

- **Text output.** The span `since` → the newest `last` in days, then the
  totals, then one row per key with disagreements first: adapter, legacy,
  hooks, agree, n, fromHooks, transient, first, last, examples. Last comes
  fromHooks per adapter.
- **`--json`.** `{file, version, since, newest, spanDays, keys: [...],
  totals}`.
- **Exit codes.** 0, or 2 for a usage error or an unreadable or invalid file.
  A newer version's file is read with a warning.

The end-to-end probes read `GET /api/tasks/_test/agent-state?id=<terminal>`
(TASKS_TEST only). It returns `{mode, agentHook (with current), agentShadow:
{key, recorded, fromHooks}, store}`. `current` means the record is of the
session's agent run and lifecycle generation now, the one
`structuredStateFor` reads.

### The setting, the deploy check and rollback

**The setting.** `agents.stateMode` has env `SCRIPTORIUM_AGENT_STATE` (alias
`REPORT_VIEWER_AGENT_STATE`).

- **Values.** `legacy`, `shadow` or `hooks`, in any case. Anything else is
  `invalid` and reads `shadow`.
- **Sources.** The process env and settings. A `.env.local` line is ignored
  with a `file-forbidden` warning. A process value decides it, even a blank
  one.
- **When it's read.** Once at boot, through `SETTINGS.live` after
  `commitBoot`, logged as `[agent-state] mode=<m>`. A change takes a restart.
- **Not written at creation.** The row is `settingsCreate: false`, so a new
  `settings.json` leaves it unset and the install follows the default,
  including 4.27's ([settings](settings.md)).
- **In probes.** probe-lib's `bootProbeServer` blanks it, so a probe server
  runs shadow. A hooks-mode probe pins the mode in its own env.

**Deploy check** (read-only, the live state dir):
1. `grep '\[agent-state\] mode=' <the service's stdout log>` shows `mode=shadow`.
2. After a few turns plus 30 s, `jq '{since, keys: (.counts|length)}'
   <state dir>/agent-state-shadow.json` shows keys. They should keep
   accumulating over the following days.
3. The report above runs.
4. The summary line appears after the first active hour.
5. No `agent-state-shadow` warning or quarantine appears in the error log.

**Rollback.** Run `node scripts/settings.mjs set agents.stateMode legacy`, then
restart, or revert.

- While the plist or the server's shell sets either spelling, `set` is refused
  (409 `setting-overridden`, exit 3). Change or delete that line and reload the
  plist (`scripts/service.sh reload`) instead.
- Before going back to shadow, move the file aside: a kept `since` would span
  the legacy interlude, and S-HOOKS restarts anyway.

**4.16c.** 4.26 landed first, so the readers sit in the root
`agent-adapters.js` and `agent-adapter-*.js`. 4.16c's faithful moves carry them
to `src/server/agents/adapters/`, and `agent-adapter-state.js` joins its move
list.

## After a CLI update

A CLI that auto-updates past `testedMax` reads `untested`, with the reason
"X is newer than the tested Y", in `/api/agents/support`. It never shows a
badge. To move the row:

1. In a worktree, on the new CLI, run the rows that exercise it:
   - the activity, recovery/process and viewer-bin rows in
     [agents.md](agents.md#verification-gates);
   - `scripts/probe-all.sh agent-launch`;
   - for Codex, the `codex-slack-answer.js` row in
     [slack.md](slack.md#verification-gates).
2. On a dev server (`scripts/dev.sh`), confirm that a fresh session's
   `signalHealth` reaches `seen` (its hooks still fire) and that resume and
   fork still work.
3. Raise `testedMax` (or `testedMin`) in `SUPPORTED` and date the seed comment.
   Update the `probe-agent-adapters` level cases that pin the old bound (they
   use the real `SUPPORTED`), and any version pin in comments the change
   proves stale.
4. If a version is known broken, set `degradedBelow`, or give a capability its
   `since` with `needed: true`. This is the only way a version alone becomes
   `degraded`, so do it only for a verified break.

**Deploy check.** Read `GET /api/agents/support` and the terminals'
`agentSupport` (`GET /api/terminals`). No `degraded` may appear for the owner's
terminals. One that does is a matrix or store-probe bug: roll back (revert,
restart).

**Codex 0.162+ (2026-10-28)**, for resume and Fork (`agent-resume.js`):
- `--add-dir` roots come from the rollout's `runtime_workspace_roots`
  (`extractCodexResumeSettings`).
- 0.164's `-a` takes only `on-request`/`never`, so a recorded `untrusted`
  blocks every launch (`unsupported-approval`).
- No configured effort (0.7c) is an explicit null,
  `CODEX_CONFIG_DEFAULT_EFFORT`, and resume and Fork pass none.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files; the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `agent-adapters.js`, `agent-adapter-{claude,codex,cursor}.js` | `npm run lint:server` + `probe-agent-adapters` (unit tier, pure: no spawn or fs write at import, the registry's delegations equal their targets, the version grammars and order, the level table, fake CLIs (the cache by path + stamp, in-flight dedupe, the 2 s timeout never cached and never degraded, an exit 126/127 never cached, the minimal env and its PATH (a `#!/usr/bin/env <interp>` CLI with its interpreter beside it), Codex's npm launcher read natively), every switched site's current output pinned across the env-combination table (`CLAUDE_CONFIG_DIR`, the profile, `CODEX_HOME`, `CODEX_SQLITE_HOME`, `REPORT_VIEWER_`/`SCRIPTORIUM_CODEX_STATE_DB`, the transcript-root overrides, `HOME`), both native Codex resolvers, the store probe on fixture dbs and maps (Claude's degraded only when a field is gone from every recent map), `describeAgentSupport` over store levels, the `agentSignalHealth` table) + `npm test` | ~4s + ~15s |
| ↳ a store function, or a site that calls one | + the recovery/process row in [agents.md](agents.md#verification-gates) (`scripts/probe-all.sh agent-resume agent-resume-lib agent-recovery agent-process codex-stop signal-spool`) + `npm run probe:usage` + `npm run probe:window-descriptions` (and `:native`) + the `codex-slack-answer.js` row in [slack.md](slack.md#verification-gates) | minutes |
| ↳ `nativeCodexPath`, `resolveNativeCodex`, `CODEX_NATIVE_TARGETS` | + the `agent-launch.js` row in [pr-reviews.md](pr-reviews.md#verification-gates) + the `codex-runner.js` row in [agents.md](agents.md#verification-gates) | ~100s + ~9s |
| ↳ the delegations (`launchArgv`, `resumeArgv`, `hookConfig`, `footerGrammar`, `detect`), the hook-file lists, `CLAUDE_PID_MAP_FIELDS`, `CODEX_THREAD_COLUMNS` | + the `agent-activity-lib.js` and `viewer-bin.js` rows in [agents.md](agents.md#verification-gates) + the `plugins/cswap-accounts/server/*.js` row in [claude-accounts.md](claude-accounts.md#verification-gates) | minutes |
| ↳ `SUPPORTED`, a capability table, `supportLevel` | + the deploy check above (no `degraded` for the owner's terminals) | — |
| the hooks-first readers: the leaves' `*_STATE_RULES`, `stateRules`/`structuredState`/`screenState` in `agent-adapters.js`, and `SCREEN_VERDICT_STATE`, `readAgentScreen`, `agentFooterShowsMcpStartup`, `resolveAgentState`, `shadowHooksState`, `structuredStateFor`, `agentHookRecord` in `agent-activity-lib.js` | `npm run lint:server` + `probe-agent-adapters` (`FUNCTION_KEYS`/`ADAPTER_KEYS`, frozen data-only rules and the per-kind rules table, both readers bound to the lib with the kind's rules, a record of an older lifecycle generation no verdict, `screenState` equal to a verbatim copy of the pre-4.26 inline sample over views × previous rows × kinds, `turnStartScreenOnly` per kind) + `scripts/probe-unit.sh agent-state-shadow` + `npm run test:unit` (`agent-state.test.mjs`: the fixture tables through both readers, the resolver, `shadowHooksState`, `agentHookRecord`, `structuredStateFor`) + the `agent-activity-lib.js` row in [agents.md](agents.md#verification-gates) | ~4s + ~3s + ~2s + ~34s |
| ↳ the seams in `agent-activity.js` (its "Hooks-first agent state" block, the screen sample through `screenState`, `aiWaitLowConfidence` in `setTerminalActivity`/`agentCardPartial`/`emitHotLaneSignal`/`reconcileHotLaneFloor`, the `stateMode`/`shadowStore`/`shadowGraceMs`/`shadowMonoNow` options, `isCursorAbortedRootStop`), the hooks-mode check in `agent-done-confirmation.js` (its `parked` read), the `/signal` route's hook records and `_test/agent-state` in `server.js` | + the recovery/process row (its `codex-stop` pins the Cursor aborted record's provenance) and the ↳ `claude-submit` row in [agents.md](agents.md#verification-gates) (`scripts/probe-all.sh claude-session-transport` + `probe-agent-signal` + `probe-viewer-bin`) + the stop-marker row in [agent-stops.md](agent-stops.md#verification-gates) (the `claude-stop-failure` branch) + the `agent-done-confirmation.js` row in [terminal-backend.md](terminal-backend.md#verification-gates) (it includes the lazy-seeding row) + `node scripts/probe-pr-review-isolation.mjs` + `scripts/probe-all.sh agent-state-perf` (in-process p99 of shadow vs legacy within 10 ms and no fs call from the shadow code; the file across a restart) | minutes |
| `agent-adapter-state.js`, `scripts/agent-state-shadow-report.mjs`, the `agent-state-shadow` STATE_FILES row | `npm run lint:server` + `npm run test:unit` + `scripts/probe-unit.sh agent-state-shadow` + the `state-files.js` row in [state-files.md](state-files.md#verification-gates) (`probe-state-files` + `scripts/probe-workspaces-all.sh state-boot state-newer`) + `probe-state-cli` | ~2s + ~1 min |
| ↳ its wiring in `server.js` (the store built and loaded at boot, the lifecycle entry `agent-state shadow store`) | + the `shutdown()` row in [foundation.md](foundation.md#verification-gates) + `scripts/probe-all.sh agent-state-perf` | minutes |
| `agents.stateMode`: its `config/schema.js` row and `parseAgentStateMode`, `settingsCreate` (`config/load.js` `ROW_FIELDS`, `config/settings.js` `computeCreation`, `scripts/settings.mjs` `preview`), the boot read in `server.js` | the `config/settings.js` row in [settings.md](settings.md#verification-gates) (`scripts/probe-unit.sh settings-store config-schema env-example state-cli` + `node scripts/probe-config-env.mjs` + `scripts/probe-notif-all.sh settings`; `node scripts/env-reference.mjs --write` after a row's doc changes) | ~30s |
| the agent-support wiring in `server.js` (`checkAgentSupport`, `noteAgentKindSeen`, `agentSupportFor`/`agentSupportReport` and `GET /api/agents/support`, `agentSupport`/`signalHealth` in `terminalSummary`), `onAgentKindSeen` and `aiSignalMissingAt` in `agent-activity.js`, `agentSignalHealth` and `stopText*` in `agent-activity-lib.js`, `AGENT_STOP_CLASSIFIER` (`config.js`, its `agents.stopClassifier` row in `config/schema.js`, `agent-signal.js`, `agent-activity.js`) | `npm run lint:server` + `probe-agent-adapters` + the `agent-activity-lib.js`, recovery/process and `agent-signal.js` rows in [agents.md](agents.md#verification-gates) (`probe-agent-signal` pins english/off) + `probe-config-env` (the rule and a real import per spelling) + `probe-config-schema` + `probe-env-example` | minutes |
| the degraded badge: `syncAgentSupportBadge` / `.terminal-agent-support` in `public/js/terminals.js` and `public/css/terminals.css`, its `HEADER_HOVER_EXCLUDE` entry in `plugins/window-descriptions/client/window-description.js` | `npm run gate:fe` (smoke E6b: only `degraded` shows it, the reason as its title, inside the header, the headline still the title's next sibling) + the `js/terminals.js` row in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) + the `plugins/window-descriptions/client/*.js` row in [window-descriptions.md](window-descriptions.md#verification-gates) | ~25s + ~25s + ~10s |
| `scripts/probe-agent-adapters.mjs` | `probe-agent-adapters` (unit tier) | ~4s |
| `scripts/probe-agent-state-shadow.mjs`, `scripts/probe-agent-state-perf.mjs`, `test/unit/agent-state.test.mjs` and its `test/fixtures/agent-state-fixtures.mjs` (per-adapter tables Phase 5's corpus extends) | the probe or test itself (`scripts/probe-unit.sh agent-state-shadow`, pure: legacy and shadow consumer logs equal with wall-clock values normalized, the expected keys and transients, hooks-mode masking, low-confidence waits and the done skip (a parked read and Codex keep the veto), a Cursor auto-turn and a Codex queued prompt run as in legacy, `fromHooks` raised mid-episode, a record from before a `/clear` deciding nothing, review terminals excluded in all three modes; `scripts/probe-all.sh agent-state-perf`; `npm run test:unit`, which adds the episode clock, `isCursorAbortedRootStop` and the store's `noteFromHooks`) | ~3s; ~35s; ~2s |
