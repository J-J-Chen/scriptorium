# Stopped Claude sessions — API-error stops and one-click Continue — agent guide

This doc covers a Claude turn that an API error ENDED (the Mac slept
mid-response, the gateway's 503 "No authenticated Claude account", a dropped
connection): the two ways the server sees it (Claude's `StopFailure` hook and a
screen fallback), the `activity.stop` marker and its `agent-stopped` card, the
top-bar stops chip, and `POST /api/agents/continue-stopped`, the one place the
app types into a Claude session on its own. The activity machine it rides on is
in [agents.md](agents.md). Hard rules, the worktree/git workflow and the shared
gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Why (2026-10-16)

Until 2026-10-16 the server never saw these stops. Claude Code 2.1.288 fires
`StopFailure` INSTEAD of `Stop` when an API error ends a root turn (never for a
subagent; fire-and-forget), and tags sleep cut-offs, the gateway's 503/502 and
every network failure `error: "server_error"` alike. The only StopFailure hook
had matcher `rate_limit` and went to the cswap socket alone. On screen the turn
ends "⏺ API Error: …" above the ordinary "✻ <Verb> for <elapsed> · done <time>"
row, the footer reads idle, the 120s dead-man finishes it, and a "Work
completed" card appeared, indistinguishable from success. The Claude process
stays alive at an empty box, and typing "continue" resumed the work in every
observed case once the cause cleared. The user was doing that by hand, several
terminals at a time: 38 root stops from 10-02 to 10-16, 28 of them
`server_error` (13 no-account 503s, 7 sleeps, 4 gateway 502s, 4 network).

## Detection

### The StopFailure hook (primary)

- `viewer-bin.js` registers `StopFailure` with NO matcher (every error code),
  still at index 0 of the event's list so the cswap runner keeps reading its
  `rate_limit` off the same entry. `claude-session-runner.js` and
  `claude-session-service.js` still act only on `error: "rate_limit"`.
- `claude-session-event` posts it to
  `/signal?type=claude-stop-failure[&invocation=…]` through the write-ahead
  `SIGNAL_POST` helper, exactly like `claude-submit` (a refused or 503 delivery
  stays journaled for redelivery), prints nothing, always exits 0, and then
  forwards the event to the cswap session socket as before. Claude does not
  await it.
- A running Claude pins its `--settings` hooks at launch, so only NEW launches
  and resumes get the widened matcher. The shim BODY is re-rendered at every
  boot, though, so an older session's `rate_limit` StopFailure reaches `/signal`
  too and finishes its turn with a "Usage limit" stop (not continuable), or a
  continuable `cooldown` stop when it carries the gateway's all-accounts-on-hold
  text.
- The route (`server.js`, `claude-stop-failure`):
  1. `isClaudeStopFailureHookEvent` (`agent-signal.js`): `hook_event_name`
     StopFailure, no `agent_id`, not `is_background_agent`. Anything else is a
     202 ignore that never commits the episode (fail closed, should a later
     build fire it for a child).
  2. Identity is bound like a Stop's (`recordAgentResumeHook` with
     `requireForeground`); a terminal whose bound root this is not (same
     lifecycle generation, a bound session id) is a 202 ignore.
  3. A one-shot run (`claude -p`, `isOneShotAgentCommand`) exits with the
     turn the error ended: nothing completed, so the hook is a 202 ignore that
     spends its episode, and the exit's precmd settles it idle with no card,
     as before. One landing after the exit (the `!aiSession` block) is the
     same ignore.
  4. Otherwise `noteAgentStopFailure(session, { error, message, atMs })`, with
     `message` = `last_assistant_message` and `atMs` = the hook's own
     write-ahead record time (`signalSpoolMtimeMs`), then `type = "done"`
     confirmed against the screen, exactly as a Stop.
- `noteAgentStopFailure` (`agent-activity.js`):
  - no marker for a review terminal or a non-Claude session. A Reviews turn
    just ends, now ~2.5s after the screen confirmation instead of on the 120s
    fallback;
  - no marker when `atMs` predates `aiRunStartedAt` (stamped on every entry
    into `running`): the hook belongs to an earlier turn;
  - a turn not yet finished parks the stop on `session.aiPendingStop` (memory
    only); `markAiWorkFinished` hands it to `setTerminalActivity` as
    `extra.stop` when the done confirmation commits;
  - a turn already finished (a quiet settle or the screen won the race, a
    redelivered record) gets it in place through `setFinishedAgentStop`, but
    only while the run's start is known (not across a restart). A screen stop
    already attached keeps its `at` (the chip's identity) and takes the hook's
    richer error and message.
- A normal end of turn spends the marker: the `stop` and `codex-stop` branches
  clear `aiPendingStop`, and so does a trusted `busy` or `background` screen
  sample (outside the post-signal fence): the root went on, or is parked on
  its own work, which revives it.
- Spool replay: `classifyAgentSignal("claude-stop-failure")` is a completion,
  and `bootSpooledSignalMatchesSession` matches its `session_id` like a Stop's.
  A boot-cohort record yields only the completion hot item, never a marker (a
  restored terminal has no turn in flight to attach it to). A live redelivery
  goes through the route, so the run fence and the screen confirmation apply.

### The screen fallback (sessions launched before the hook)

`claudeFooterApiErrorStop(lines)` (`agent-activity-lib.js`) -> `{ message }` or
null reads the stop off a mirror frame. It finds Claude's input box, whose
opening rule may be the managed runner's "report-viewer: Claude inference
connection failed; …" notice painted over it in the very stop frame (runners
started before 2026-10-28 only; newer ones log it instead, see
the cswap plugin README's "Gateway failure log"). Directly
above the box it allows only chrome (a right-aligned hint row such as "new
task? /clear to save 173k tokens", the session survey rows), an optional
completion row, up to 8 wrapped rows, and then requires an event row that
OPENS with "API Error:" at column 0 (a bullet that merely quotes one, or an
indented quote in a reply, never matches). A stale runner notice anywhere
above the box is skipped: between the error and its completion row, or over a
wrapped row (the 2026-10-15 503 frame). The completion verb may be non-ASCII
("Sautéed for …", ~10% of Claude's completion rows). It
answers null when anything says work goes on: a spinner, busy, interrupted or
event row below the box, a background-shell count, a pending workflow row, a
completion row that says a shell is "still running", or a spinner where the
completion row belongs. That last one is the parked root ("✻ Waiting for 1
dynamic workflow to finish", 31 of the 174 transcript 503s): it revives on its
own when that work finishes, so it is never offered "continue".

`readAgentScreen` (`agent-activity-lib.js`, the sample `runAgentScreenSample`
takes through the adapter's `screenState`) computes it only on whole frames
(`!agentViewMidFrame`) of a kind whose `stateRules.apiErrorStop` is set
(Claude's). In `applyAgentScreenVerdict`'s idle branch, for a
`running` turn with run evidence, no signal hold, no pending done, no pending
dialog and outside the post-signal fence, `noteScreenAgentStop` parks a
`source: "screen"` stop (never over a hook marker already waiting), and the
ordinary settle (the 120s dead-man for a hook-capable session) finishes the
turn as a stop.

## The marker: `activity.stop`

```
session.activity.stop = {
  reason: "sleep" | "no-account" | "cooldown" | "gateway" | "network" | "server"
        | "overloaded" | "rate-limit" | "auth" | "request" | "other",
  label,        // "Computer slept", "No Claude account (503)", …
  continuable,  // true for sleep, no-account, cooldown, gateway, network, server, overloaded
  error,        // StopFailure `error`; null when screen-detected
  message,      // the sanitized API error text, <= 240 chars
  at,           // ISO time it was observed: the identity of this stop
  source,       // "hook" | "screen"
  finishedAt,   // the updatedAt of the finish it is bound to
}
```

- `shared/agent-stop-model.js` (import-free; the server and the FE) owns it:
  `classifyAgentStop({ error, message })` (the message regexes first, since
  Claude tags all of these `server_error`: sleep, no-account, gateway, network;
  and `cooldown`, the gateway's own 429 "Claude accounts are temporarily rate
  limited; retry after the cooldown" when every cswap account is on a hold,
  which Claude tags `rate_limit` like a real usage limit and which clears when
  a hold ends or an account is added; then the error code; then an "API Error:
  NNN" status; else `other`),
  `sanitizeAgentStopMessage`, `isAgentStopShape` (the FE's and the route's
  validator), `buildAgentStop` and `AGENT_STOP_CONTINUE_TEXT` ("continue").
- **Present only while `state === "finished"`.** `setTerminalActivity` sets it
  only on a finish that carries `extra.stop`, keeps it on a finished->finished
  refresh, and DELETES the key on every other transition (never `stop: null`:
  a turn that did not fail keeps today's byte-identical activity). Every
  transition also drops `aiPendingStop`. `dropAgentStopOnExit` drops both when
  the agent exits (`settleActivityOnSessionExit`, the zsh precmd marker, the
  resume-exited signal): a stop with no Claude left to continue is stale.
- **Bound to its finish.** Every attach stamps `finishedAt` = that finish's
  `updatedAt` (a finished->finished refresh restamps it). An older server
  keeps unknown keys through later transitions, so after a rollback and
  roll-forward a stop could ride onto a turn that finished normally; the
  restore (`terminal-host.js`) drops any stop not on a finish, or whose
  `finishedAt` is not the restored `updatedAt`.
- `setFinishedAgentStop(session, stop | null)` attaches or clears it IN PLACE:
  the same activity object and `updatedAt` (its hot item and card ts stay),
  the `state` frame broadcast, the existing agent card re-ingested at its own
  ts (a content change, never an alert), and the registry saved.
- It rides the existing wire: persisted in the registry's `activity` (a restore
  spreads it back, so `at` survives a restart) and shipped in
  `terminalSummary().activity` and WS `state` frames. A missing key means not
  stopped, or an old server.
- **The card.** `agentCardPartial` makes a finished activity with a stop an
  `agent-stopped` card on the same `agent:<id>`: title
  "Claude stopped — <label>", the same `action` priority, body, groupKey and
  ts, plus `raw.stopReason`. It OS-pushes like any agent card (one per
  terminal) and resolves `superseded` when the next turn runs. The FE never
  toasts it (`applyAlert`), and the terminal inventory's "Work completed" toast
  skips a stopped terminal: the chip's coalesced toast is the one in-page alert
  ([notifications.md](notifications.md)).
- The WAKE hot item is a plain `completion`.

## The stops chip (FE)

`public/js/widgets/agent-stops.js`: `#agentStopsWidget`, right before
`#wakeToggle`, a peach `--accent-warn` frame, hidden at 0. Its rows are
`terminalsSlice.allTerminals` with `alive !== false && !review && activity.state ===
"finished" && isAgentStopShape(activity.stop)`, re-read on terminals.js's
`terminals:inventory` window event (no import), grouped by workspace, newest
stop first. It raises one coalesced sticky toast (kind `agent-stop`) only for a
stop (terminal id + `at`) outside the page's silent baseline: everything up to
and including the first full inventory, a terminal first seen already
stopped, and the full frame the events socket sends when the tab turns
visible or reconnects (5.18: a hidden tab gets no frames, so a stop made
then shows in the count on return, untoasted). So a load, reload or
reconnect never alerts. Continue and Continue all
POST exactly the rows shown, one POST per click, never retried. A `continued`
row hides for 30s while the server still reports that stop, then returns
marked "continue sent — still stopped" (within the chip's 15s clock tick,
which runs while such a row settles or the dropdown is open, so its ages stay
current too: the pushed inventory sends nothing while no summary changes);
any other answer keeps the row with a short note. While a POST is out the toast offers only [Show] (never a dead
[Continue all]); its [Continue all] leaves focus where it was (`keepFocus`),
a dropdown repaint waits for a press's release, and Enter/Space on the chip or
dropdown stay local (no window pop-out). No hotkey. FE rules and the gate row:
[public/js/CLAUDE.md](../../public/js/CLAUDE.md).

## Continue: `POST /api/agents/continue-stopped` (`agent-continue.js`)

**The one exception to "agent activity never types into a session".** It runs
only from this route, an explicit click: never from a timer, a signal,
`setTerminalActivity` or the activity machine, and it never retries. It acts
only on the items the click names, and re-verifies each one against the
server's own state.

- Request: JSON only (`jsonOnly()`: 415 `json-required` otherwise; the CSRF rule
  in the root CLAUDE.md),
  `{ items: [{ terminalId, stopAt }] }`, where `stopAt` is the
  `activity.stop.at` the user saw; 1-64 items, deduplicated by terminal (the
  first wins); malformed -> 400 `invalid_request` (`parseContinueStoppedItems`),
  both the envelope.
- Answer: 200 `{ ok: true, results: [{ terminalId, result, detail? }] }` in
  input order, `result` one of `continued | stale | not-continuable | gone |
  review | exited | not-claude | restoring | busy | dialog | draft | queued |
  no-paste | screen-unknown | link-down | input-raced | in-flight | failed`.
  Each item logs one `[agent-continue] <id8> <result> (<detail>)` stderr line.
- Items run concurrently; a per-terminal lock answers `in-flight`.
- Per item, in order (`createAgentContinue`):
  1. **The synchronous gate**, before the first await and again after every
     one, pinned after its first pass to the same session, Claude invocation
     and lifecycle generation. Alive (not closed, exited or hibernated), else
     `gone`; not a review terminal (`review`); not shutting down; still
     finished with the SAME stop (`at`), else `stale`; continuable by
     today's rules (`currentAgentStop`: reason, label and continuable
     re-derived from the stop's stored `error` and `message`, never its stored
     flag; the chip reads its rows through it too, so a stop recorded under
     older rules, like the 2026-10-29 all-accounts-on-hold 429s stored as
     `rate-limit`, is shown and continued as what it is), else
     `not-continuable`; no boot
     reconcile pending (`restoring`); Claude is the foreground agent (the
     aiSession, the bound root's `foregroundActive`, no zsh precmd after the
     last preexec), else `exited`/`not-claude`; no pending done, signal hold or
     live workflow (`workflowLiveRemainingMs`), else `busy`; the ptyhost link
     up with no queued input (the facade would queue the keys for a later
     splice), else `link-down`; no input since the attempt began
     (`shellInputAt`), else `input-raced`; and, before the paste only, a
     managed session's runner routing `active` (else `busy`) and not
     reporting typed text (`draft-input`, else `draft`; the runner counts the
     paste itself as a draft). Its other unclean reasons
     (`unrecognized-prompt-edit` after any mouse report, hover or wheel;
     `unacknowledged-input` after a recalled or Tab-completed prompt) stick
     until the next manual Enter and say nothing about the box: the screen
     reads decide those.
  2. **A fresh ps**: Claude holds the terminal's foreground
     (`psTreeAgentDetails`), and Claude's own PID-map status is neither `busy`
     nor `waiting` (`dialog`).
  3. **One seeded mirror read** (`mirrorForRead(session, { seed: true })`,
     then `TerminalScreen.readFrame()`, the one public read of cells and
     modes: `probe-screen-tracker` fails a `_term` read outside
     `terminal-screen.js`; null is `screen-unknown`): a whole frame, an idle
     footer verdict, no pending dialog, bracketed paste on (else `no-paste`),
     no pending workflow row, and an EMPTY composer. `readClaudeComposer(frame)` reads the box cell
     by cell: dim cells (the placeholder, a suggested prompt) count as empty,
     typed text is `draft`, "Press up to edit queued messages" is `queued`, and
     a selection menu, vim NORMAL/VISUAL or the cursor outside the box is
     `screen-unknown`.
  4. **The write**: the bracketed paste `ESC[200~continue ESC[201~`, Reviews'
     300ms gap, the gate again, a second read whose footer must show no busy,
     background, waiting, dialog or pending workflow row (a turn that started
     on its own in the gap: `busy`/`dialog` with detail `after-paste`) and
     whose box must hold exactly "continue" (else `input-raced` with detail
     `box-mismatch`), and only then `\r`.
  5. **The disposition.** The server-side write skips `observeAiInput`, and
     `claude-submit` refuses a submit with no viewer Enter stamp, so the route
     does the submit's work itself: `clearHotAttentionForUserSubmit(session,
     { submittedAtMs: enterAt })` clears the open completion hot item,
     `markAiWorkStarted(session, { source: "input" })` enters `running` (which
     deletes `activity.stop` and resolves the card), `aiRunEvidence` is set
     (a verified submit, not an input guess: a retry that fails again before
     any busy sample still finishes as a new stop), and
     `scheduleAiWorkFinished` arms the settle.
- A refusal after the paste (detail `after-paste` or `box-mismatch`) leaves
  "continue" unsent in Claude's box, never with an Enter; the next click
  answers `draft`.
- There is no pre-click input-settle window: Claude enables focus reporting
  (`?1004`), so the FE's `ESC[O` on blur would refuse every click.

## Residuals (2026-10-16)

- Only new launches and resumes get the matcher-less hook. Sessions already
  running rely on the screen fallback, which needs a clean frame and fires only
  on the idle settle (~2 min after the stop).
- A workflow agent's stall or failure (a child: never a StopFailure) whose root
  then ends its turn normally is not a stop, nor is a subagent error the root
  absorbed. The 10-16 chain "the workflow stalls overnight, the root wakes on
  the failed notice, the next DarkWake cuts it" is caught only at that last cut.
- No gateway-health gate: Continue types "continue" even while the cause (no
  account, the gateway down, offline, every account still on a hold, which
  may be a quota hold of days) persists, and the turn may stop again (a new
  `at`, a new toast).
- `isAgentStopShape` accepts only the reasons its own build knows, so a tab
  loaded before `cooldown` existed (2026-10-29) drops such a stop from its chip
  and may toast "Work completed" for it until reloaded; a rolled-back server
  likewise treats it as no stop. Nothing types in either case.
- Codex and Cursor turns are not covered: Claude only.
- The hook path still marks a stop whose completion row says "· N shell still
  running", where Claude may wake on its own; the screen path excludes it.
- A restart inside the done fence loses the in-memory `aiPendingStop` (the turn
  finishes without a stop), and a boot-cohort replay carries no marker.
- The boot-time exit proofs (`agent-recovery.js`, `terminal-host.js`) do not
  call `dropAgentStopOnExit`: the stop of an agent found dead at boot lasts
  until the next transition (Continue answers `exited`).
- An in-place attach re-ingests the card's type and title but not its
  `raw.stopReason`.
- A model reply whose own bullet starts "API Error:" at column 0 right above
  the box, on a running turn with evidence and no Stop hook, reads as a screen
  stop.
- OS push is per terminal: a sleep that stops eight sessions while you are away
  pushes eight notifications. Only the in-page toast is coalesced.
- Continue is unverified against a live Claude in two places: that it echoes
  a bracketed paste within 300ms (if not: `screen-unknown` or `input-raced`,
  the word left in the box), and the vim-mode rows. Its PID-map status after a
  StopFailure was read off the 2.1.288 binary, not observed: `idle` (or
  `shell` with a background shell), `busy` only while a background agent or
  workflow runs, where the refusal is right. The `review`, `link-down`, `restoring` and routing
  refusals are unit-tested only. Routing status comes from runner heartbeats
  (~20s) and may be stale; past its `draft-input`, the screen reads decide.
- The chip shows a post-paste refusal by its result ("Claude is busy — not
  sent"), not that "continue" now sits in the box (the detail is only in the
  row's tooltip).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `shared/agent-stop-model.js` | `probe-agent-stop` (pure; unit tier: `classifyAgentStop` over the real Claude 2.1.288 error texts, the sanitizer, the shape check) + `probe-fe-layering` (import-free) + `npm run gate:fe` (the chip and `terminals.js` import it) | <1s + ~25s |
| the stop marker in `agent-activity.js` (`activity.stop`/`aiPendingStop`: `noteAgentStopFailure`, `noteScreenAgentStop`, `setFinishedAgentStop`, `dropAgentStopOnExit`, the `agent-stopped` card in `agentCardPartial`), `claudeFooterApiErrorStop` (and the `apiErrorStop` read in `readAgentScreen`), the `/signal` route's `claude-stop-failure` | the `agent-activity-lib.js` row in [agents.md](agents.md#verification-gates) + `probe-agent-stop` (the detector over real-shape mirror frames, the marker's lifecycle through the real activity machine) + `scripts/probe-all.sh codex-stop signal-spool` (a StopFailure end to end through the generated shim and a fake Claude: a child's ignored, a root's stop + card + hot item, the next turn drops it, a parked root and a normal Stop carry none, the screen fallback; a refused StopFailure journaled) | ~34s + <1s + ~4 min |
| the StopFailure entry in `viewer-bin.js`, its branch in `scripts/shims/claude-session-event.sh`, `isClaudeStopFailureHookEvent` in `agent-signal.js` | the `viewer-bin.js` and `agent-signal.js` rows in [agents.md](agents.md#verification-gates) (golden fixtures; they include `scripts/probe-all.sh codex-stop signal-spool claude-session-transport`) + `npm run probe:pr-reviews` (a Reviews Claude turn now ends on StopFailure) | see there + ~4 min |
| `agent-continue.js`, `readClaudeComposer` in `agent-activity-lib.js`, `POST /api/agents/continue-stopped` | `probe-agent-stop` (the composer over real `readFrame()` frames; every refusal with nothing written, paste-then-verify, the lock, the body parser) + `scripts/probe-all.sh agent-continue` (a fake Claude end to end: 415/400, refusals type nothing, the exact bytes on success, the card resolves and the hot item clears, a paste never shown is never Entered) + the ↳ lazy-seeding row in [terminal-backend.md](terminal-backend.md#verification-gates) | <1s + ~45s + see there |
| `public/js/widgets/agent-stops.js`, the stop skips in `public/js/terminals.js` and `public/js/notifications/transport.js` | its row in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) | see there |
