# TASKS-DESIGN.md — WAKE, the wake ledger (personal task system)

> **Status:** built · **Last verified:** 2026-11-02 ·
> **Owner section:** `docs/agents/agents.md` (WAKE tasks) ·
> **Deltas:** newest first.
> - **2026-11-02** — The bare `d` rounds to `/api/config.dayStartHour`
>   (`tasks.dayStartHour`, `SCRIPTORIUM_DAY_START_HOUR`; default 0, midnight;
>   the parser's own default and probe servers stay at 4), passed to
>   `parseWhen` by `whenOptions()`; dates also take ISO `YYYY-MM-DD`; the
>   hint is `whenHint(hour)` (phase 1 increment 1.7).
> - **2026-11-02** — The FE is `public/js/wake.js`, a facade over
>   `wake/{model,detail,sleep,list}.js`, rendering through `core/html.js`
>   with rows keyed by task id (phase 4 increment 4.31c): a delta never
>   replaces the focused strip row or the sleep-time input, whose text and
>   caret survive it. No protocol change.
> - **2026-10-29** — Wording only: the owner reads as "the user" throughout
>   and a private plan-doc citation is dropped; no behavior change.
> - **2026-10-28** — `tasks.json` / `tasks-history.json` load through
>   `state-files.js` (phase 2 increment 2.2a): (e)'s quarantine and
>   `tasks-state-corrupt:<file>` card stand (the card now comes from the
>   state-problem reporter); a file from a NEWER version is never reset: both
>   files are served read-only for the session; unknown keys a newer version
>   wrote round-trip; `dripLedger` is dropped on load.
> - **2026-10-08** — **Sleep is the user's notification system** (one
>   change): (a) *every wake notifies*: each dormant→awake return stamps a
>   persisted `lastWake {at, reason, from}` and raises one `wake:<taskId>` card
>   (toast, list card, macOS push when away; its click opens the task's
>   source), once per episode (owed across restarts until delivered),
>   resolved by any disposition; see "Wake notifications". (b) *No drip
>   cap*: inv 11's "≤3/day" is gone, every due wake returns on its moment,
>   oldest first. (c) *Only the user ends a sleep*: submitted input and a proven
>   resume clear only an OPEN hot loop, never with evidence from before a
>   date/wake reopen, which reopens manual-clear unless the terminal is still
>   blocked on the prompt (answering it then clears it); a hot sleep, and every
>   agent-terminal task in any lane, ignores its activity watermark; this
>   reverses the 2026-07-28 rule (its date, a new non-quiet typed hot signal
>   or their wake/pick return it). (d) *Unwatch archives*: removing a Slack
>   watch moves its task to history as `dropped` (log `unwatch`) instead of
>   deleting it. (e) *A corrupt `tasks.json` / `tasks-history.json` is
>   quarantined* to `<file>.corrupt-<ts>` and reported by a fresh
>   `tasks-state-corrupt` system card naming that copy, even after an earlier
>   one was dismissed; WAKE boots without it (it used to
>   start empty and let the next save overwrite the file). (f) *Linear revive*:
>   an ingest partial with `revive: true` re-creates a done task (the Linear
>   Plan's sleep/pick/wait on a finished ticket). (g) The left strip lists
>   dormant tasks in its own **Sleeping** group; focus on a strip row survives
>   a repaint and its keys never reach the active terminal's hot loop
>   (`probe-fe-smoke`). (h) *A self-set date always rings*: a due date names
>   the return even when activity also moved (`date`/`parole`, never under a
>   source's DND), and an activity wake before the date keeps it owed
>   (`alarmAt`): the task rings from the Tray at that date, as a new episode,
>   unless the user moved it first. Probes: `probe-task-store`,
>   `probe-task-adapters`, `probe-task-transport`, `probe-slack-wake-manager`,
>   `probe-notif-sources`, `probe-notif-task-wake`, `probe-signal-spool`,
>   `probe-pr-review-isolation`.
> - **2026-10-08** — `Shift+Y` walks the hot lane bottom-up (the previous loop,
>   wrapping at the top; the same id cursor as `y`, so it retraces `y`'s walk)
>   from every surface that had it: the shell (the Requests page included), a
>   focused strip task row, the WAKE modal and Messages. The `Shift+Y` Tray→Today
>   task walk is gone with no other key: clicking a strip task row still makes it
>   the exact-id context for the shared verbs. Both `y` and `Shift+Y` now close
>   the file picker (and the config popup a directory-pick cancel reopens) before
>   a visit; `y` used to land the visit under the picker and strand the keyboard.
>   Probe: `probe-fe-smoke`.
> - **2026-10-08** — Source-context `d` completes only a surfaced task (hot,
>   Tray, Today), as the Normal-mode rule below always said. The code also
>   completed a dormant one, so a Slack DM slept until the next morning was
>   silently finished by a `d` meant to close its message window and never woke.
>   On an asleep/waiting/parked task `d` now leaves it dormant, still owns the
>   context (no fallthrough to a containing thread), and the surface's own `d`
>   runs (Slack Messages closes the window). `q`/`s` still open a dormant task
>   in the ledger. Probes: `probe-slack-messages-browser`, `probe-fe-smoke`
>   (terminal context).
> - **2026-10-06** — Submitted input gained a second, exact detector for Claude:
>   its root `UserPromptSubmit` hook (`claude-session-event` →
>   `/signal?type=claude-submit`). A draft typed before a server restart reached
>   the new server as a blank Enter (the restart empties the in-memory input
>   buffer), so its completion never cleared. The hook is accepted only for the
>   current invocation's root session id (a nested `claude` shares the token),
>   never for a `<task-notification>` turn, and only within 2s after an Enter
>   the server itself saw in the same agent lifecycle (automatic turns such as
>   `/loop` wakeups carry ordinary prompts, and an Enter that submitted nothing,
>   such as a dialog answer, still leaves a stamp; the hook fires ~60-95ms after
>   Enter, and a slower one fails closed); each Enter clears at most once. A
>   truly blank Enter still fires no hook and stays passive. A hook-reported
>   submit never clears a loop born after it: `claude-submit` is fenced at its
>   vouching Enter, Cursor's `beforeSubmitPrompt` and its write-ahead replay at
>   the record's raw time. A spooled `claude-submit` is dropped at boot (its
>   proof does not survive a restart). Probes: `probe-codex-stop` (route matrix:
>   window, skew, generation, Enter fence), `probe-signal-spool`,
>   `probe-claude-session-transport` (the incident through the generated hooks).
> - **2026-10-05** — `waiting-for-input` gained a second resume edge: a
>   **dismissed permission dialog**. A workflow/subagent dialog is reported as a
>   ROOT `Notification(permission_prompt)` (Claude 2.1.288 never sets `agent_id`
>   on it) while the root sits idle-but-held `running`; answering it fires no
>   hook and paints no spinner, so the item stayed open until the workflow's own
>   Stop. The screen now ends a prompt-origin wait (screen-confirmed prompt or
>   that Notification — never a Stop/notify that ends on a question, never
>   Cursor) once the screen debounced-proves Claude's own input box is back
>   (its rule/`❯`/rule structure with chrome below; `agentFooterHasInputChrome`,
>   `agent-activity.js` `applyPromptGoneSample`) or shows the user's abort, and
>   only when the screen SAW this wait's dialog (Claude keeps a request hidden
>   while the user's `!cmd` runs yet still sends its Notification). It restores
>   the pre-wait state: a resumed run clears the item through the same
>   `hotResume` as before; an aborted run or a wait raised from an idle tab
>   clears it and settles idle; a wait raised from a `finished` tab (answered
>   or aborted) reverts QUIETLY to the manual-clear completion (no re-brighten,
>   card back to "Work completed" at its existing ts). Known residual: the
>   wait's origin is memory-only, so after a server restart inside an open
>   dialog wait the item needs a submit, a busy screen or a manual clear, as
>   before. Probes: `probe-agent-activity-waiting`, `probe-codex-stop` (the
>   real route).
> - **2026-09** — WAKE chunks 1–5 are live behind `REPORT_VIEWER_TASKS=1`
>   (`server.js` `TASKS_ENABLED`); the FE is `public/js/wake.js` +
>   `shared/wake-when.js`; the two-lane model (cool = obligations, hot = in-flight
>   terminal work) shipped. Probes: `probe-task-{store,adapters,transport}`,
>   `probe-signal-spool`, `probe-wake-when`.
> - **2026-07-09** — two-lane model + generic ingestion architecture + hot lane.
> - **2026-07-02** — cool-lane design frozen.

WAKE is its own popup section of report-viewer (a dedicated open/view/manage
surface, opened by the bare `q` key), riding the house patterns
(server-authoritative store, dumb FE projections, keyboard verbs). This doc is
the reference for that build and the record of *why* each mechanic is shaped the
way it is.

**Provenance.** Produced by a 6-designer × 3-adversarial-judge panel
(2026-07-02). The full designs and verdicts, and an interactive simulation of
the cool lane (ten mornings, lifecycle map, six-framework comparison), are kept
privately.
The FE shipped as `public/js/wake.js` (the WAKE pane) + `shared/wake-when.js` (the
pure when-parser). Earlier, a fixtures-only design prototype explored four shell
candidates (full-region console / centered modal / right drawer / compact palette)
on branch `wt/wake` (`public/wake/{index,console,modal,drawer,focus}.html`); its
superseded first pass, `public/wake-proto.html`, was removed 2026-09.

## The problem

One place for everything the user owes the world — Linear tickets, Slack replies
owed, emails, waiting-on-others follow-ups, errands, events, ideas. Core pain:
**deferral = decay** ("if I put something off, it becomes stale and I forget
it"). Root cause: every tool allows deferral without a return trigger, then
relies on human memory to resurface. Staleness is a *resurfacing* problem, not
an organization problem. Linear's axis (workflow status, for the team) is not
the user's axis (**when does this next need ME**).

## The system in one sentence

Everything owed is either **awake** (in today's attention) or holds a
**guaranteed return trigger**; "later" without one is unrepresentable — so
deferral is dormancy, never decay — and **nothing enters, moves, or leaves
attention except by the user's keystroke** (or, for in-flight work, a proven
outcome); the system's only power is refusing to accept *no answer*.

## Two lanes (one system): cool + hot

WAKE holds two temperatures of "open," unified by the same verbs and the same
never-vanishes principle but with opposite reflexes:

- **The cool lane** — scheduled *obligations* (tickets, replies, follow-ups,
  errands, ideas). You *put* things here by triaging them; horizon days→weeks;
  failure mode = **staleness** (deferred and forgotten). This is the tray +
  Today + the dormant ledger. Everything below describes the cool lane unless
  marked hot.
- **The hot lane** — in-flight / just-finished *work* (an agent completes, an
  agent blocks on input; later CI/deploy/PR). Something *puts it there for you*;
  horizon minutes→hours; failure mode = **amnesia** (distracted mid-flow, lost
  your place). A persistent safety net, auto-populated, resume-oriented. See
  "The hot lane".

Shared: the verb set, and the rule that no item leaves attention except by an
explicit keystroke or a proven outcome. `pick` moves a hot item into the cool
Today lane. `sleep` is temporary hot dormancy: the item lives in the ledger,
then its timer/activity/manual wake restores that same typed loop to hot.

Origin is the clean divider: cool = **you put it there** (triaged); hot =
**something puts it there for you** (a completion, a block, walking away from a
live thing). That's why the hot lane can auto-populate and must not demand a
per-item verdict the way the cool tray does.

## The four dials (decided — the hybrid) [cool lane]

1. **Who assembles the day? The user.** Woken + new items land in a *tray*;
   every row leaves only by their verdict; *Today* holds only what they placed
   there.
   The system proposes, never places.
2. **Mental model: Gmail-snooze generalized** (TETHER). One surface of what
   returned + one ledger of dormant items. No kanban, no priority matrix, no
   per-source silos.
3. **Pressure: once per period, never repetition** (FIREWATCH smolder). A
   stale item escalates into ONE bounded decision per staleness window, then
   goes quiet. Never a daily re-nag (no re-buzzing systems, by design).
4. **LLM: narration only, zero authority** (TIDELINE, defanged). Morning brief
   + evening summary (2 calls/day, read-only) + drafted nudges (never
   auto-sent). Surfacing is 100% deterministic; with LLM off, the system loses
   prose, never tasks.

## Invariants (load-bearing — violating any one re-opens the rot hole)

1. **No wakeless deferral.** The only deferral is sleep(date, ⚡watermark) —
   hard date AND upstream-activity tripwire, returning on whichever fires
   first. A watermark alone is illegal (the world may never move); the date is
   always the backstop. "Later" is not a state.
2. **"Not today" always means "then when."** Declining a woken item is a
   one-keystroke re-sleep (default: tomorrow), counted by the bounce mirror.
   Nothing sits in an unpicked pool without its own return date. (This is the
   leak the judges found in every hand-picked system — TEND died here.)
3. **Silence is scheduled (dead-man's backstop).** waiting(who) cannot exist
   without a backstop date. No reply by then → the *silence itself* returns as
   an item, nudge pre-drafted. Works with every connector dark.
4. **Asleep means invisible.** No dimmed rows, no guilt pile in the cool tray.
   The tray is bounded by construction: only what woke today + what arrived
   since yesterday. (Scoped exception: the hot lane dims *touched* items in
   place — recency, not guilt; see "The hot lane". Since 2026-10-08 the left
   strip also lists dormant tasks, but only in its own **Sleeping** group,
   soonest return first and labelled forward ("in 3h", "tmrw 04:00"): a
   schedule of alarms the user set, never mixed into Tray/Today, never a count of
   debt.)
5. **Age is position, never debt.** No overdue counts, no red badges, no "N
   days late", ever. Untouched items rise and read hotter; they never accuse.
   (The single property the judges said decides month-one survival. The hot
   lane applies the same idea: oldest loop top-anchored, nagging by location.)
6. **Pressure fires once per staleness period.** Per-type clocks (reply ~3d,
   email ~6d, ticket ~14d, parked idea ~90d). Escalation = one bounded menu
   (do 2-min / delegate / calendar-block / park / drop); the menu never grays
   out (coercion produces dishonest verdicts); third bounce removes only bare
   re-sleep.
7. **Working in the real tool counts (evidence-resolution, fail open).** Hard
   evidence of the user's OWN action (their reply sent, their ticket closed,
   agent completion signal) *proposes* resolution — a ✓ confirm card, one-key ⏎,
   logged "resolved while you slept", one-key undo. Ambiguity keeps the card.
   Nothing silently archives. (Reading ≠ doing — see the hot-lane clear model
   for the strict form.)
8. **Rituals accelerate, never constitute.** Every item's return fires
   ritual-free (dates + watermarks + counters). No state's only exit lives in
   a skippable ceremony. (Every staleness leak in all six panel designs hid in
   a weekly ritual.)
9. **Frictionless capture.** One chord, a name, and an optional explicit Wake.
   Blank Wake lands in Tray for a later verdict; a supplied Wake creates the
   task directly asleep with that guaranteed return. Capture never asks for a
   taxonomy, and never infers one.
10. **No voids.** parked = parole date (quarterly batch, never a sampled
    lottery) + optional ⚡watermark on linked refs. drop on a live upstream is
    a *watermark dismiss*: genuinely new activity resurfaces it exactly once.
    Nothing can be silenced forever by one hurried keystroke.
11. **Lapse compacts, counters persist.** After days away: one re-entry
    screen; expired wakes reschedule FORWARD (never stack), batch verbs are
    *proposals* until the user's key. Every due wake returns ON its moment,
    oldest-first (2026-10-08: the old ≤3/day drip cap is gone, since the user
    uses sleep as their alarm clock and a capped alarm is a missed one).
    Bounce/nudge counters survive amnesty (no laundering loop).
12. **Calendar owns time; the ledger owns obligation.** Events never enter the
    ledger; only derived prep-debts cross, waking before the event.
13. **Deterministic surfacing.** What appears, when, and in what order is
    dates + watermarks + counters — never LLM judgment, never "system
    priority". The LLM may draft/summarize/propose; it may not place, move,
    silence, resolve, send, or drop anything.
14. **Quiet must be proven.** The system watches its own sweeps/connectors; an
    empty morning means "verified nothing," and a dark source announces itself
    at the top of the surface. (The notification-watchdog invariant, applied
    to the ledger.)

## Entity + lifecycle [cool lane]

Item = one line + source ref (linear/slack/gmail/manual/agent) + lane + state +
return trigger + counters (bounce, nudge) + log. Adding fields should feel
like vandalism.

States and EVERY return path (exhaustive — no state without one):
- **awake** — in the tray (awaiting verdict) or in Today (picked).
- **asleep(date, ⚡)** — returns: date fires | upstream delta past watermark
  (a slept hot loop returns on its date, a new non-quiet typed hot signal or
  the user's wake only; its watermark is ignored since 2026-10-08, as is that of
  any asleep/waiting/parked task about an agent terminal).
- **waiting(who, backstop, ⚡)** — returns: reply/completion signal (early,
  resolves the wait; not for an agent terminal since 2026-10-08) | backstop
  fires (silence returns, nudge drafted).
  Nudge ladder backs off 2/4/8d; 3rd silence forces escalate/absorb/release.
- **parked(parole, ⚡)** — returns: quarterly parole batch | watermark.
- **gone(done | dropped)** — logged + searchable forever; dropped-with-live-
  upstream returns exactly once on genuinely new activity. Removing a Slack
  watch archives its task here as `dropped` (2026-10-08), never a silent
  delete; an explicit `revive` ingest (the Linear Plan acting on a finished
  ticket) brings a done task back.

Mechanics riding the lifecycle:
- **Cuttings, not roots** (TEND): multi-week tickets never surface whole —
  only the current next move; between moves the root sleeps with a watermark.
- **Priority inheritance** (RUNQ): a wait inherits the heat of what it blocks;
  unblocked work surfaces hot (display fact only — the pick is the user's).
- **Agents as counterparties**: delegating to a Claude/Codex agent = a waiting
  row, who=agent. One mechanic for humans + software. *(2026-10-08)* No
  signal-wake for it: the terminal's activity cursor moves on the user's own
  typing as often as on the agent's, and the agent's own "Work completed"
  card already announces its completion, so an agent-terminal task (any lane,
  asleep/waiting/parked) returns on its date/backstop/parole only; a dropped
  one still resurfaces once.
  (Distinct from the hot lane, which is agents you did NOT delegate to — your
  own live terminals. A delegated agent is a cool wait; your in-flight terminal
  is a hot loop.)
- **Per-person wait board** (`,w quinn` shape): one ping batches everything
  that person owes; doubles as the pre-meeting brief.
- **Bounce mirror**: re-sleeps always legal, visibly counted (×N); 3rd
  consecutive bounce without a state-changing touch → the bounded menu (inv 6).
  Token 10-second grazes do NOT reset the counter (verdict/artifact/scope
  change only — the DOCKET loophole, closed).

## The day loop [cool lane]

- **Morning (~3 min):** BRIEF (llm prose, read-only, collapsible) → TRAY
  (woke + new; verdict per row: pick / re-sleep(d) / t / s / w / y / x / ⏎
  confirms) → TODAY (the user's picks only) → footer: asleep/waiting/parked
  counts + tomorrow's wake load (today-you protects tomorrow-you).
- **During the day:** `n` opens manual capture (required name + optional Wake).
  Blank Wake lands in Tray; a supplied Wake creates one atomic dormant task
  without flashing through Tray. Done/drop as work completes; connectors watch
  upstream. `Shift+N` nudges a returned waiting task. Dormant tasks are
  glanceable in the left WAKE strip's Sleeping group (below Hot, soonest return
  first; a row opens the ledger) and awake cool tasks below that; clicking a
  row focuses it by immutable id, and the shared `d`/`s`/`w`/`y`/`x`/`p`/`q`
  verbs act there until focus leaves that row.
- **From the source in Normal mode:** when the selected message, thread, or
  terminal has a WAKE task, `d` completes that exact task only while it is
  surfaced (hot, Tray, Today): a dormant (asleep/waiting/parked) task is never
  finished from its source, and `d` there runs the surface's own `d` instead
  (Slack Messages closes the window). `s` opens it selected (and starts the
  sleep editor when it is awake), and `q` opens WAKE with it selected, dormant
  or not. Exact message/reply watches win over a
  containing-thread watch. A quiet `dropped` watermark watch is not an active
  event and stays invisible. On an unwatched Slack message or thread, `s` names
  and sleeps an exact WAKE subscription in one action: it begins `asleep` with
  both the chosen return date and the current activity watermark, so either new
  Slack activity or the timer brings it back. `s` can also rearm a quiet dropped
  Slack watch; it never hides or reschedules an already surfaced task.
- **The when-editor** (manual Wake / sleep / wait until / park until) takes a
  DURATION or a DATE and resolves it to an absolute future instant client-side
  (`shared/wake-when.js`, pure — `probe-wake-when.mjs`): `45m` · `1.5h` ·
  `4d` · `2w` · `3months`, combos with optional spaces (`1months3d1h5m`,
  `1w 2d`), or `8/14` / `8/14/2027` / `2027-08-14` (that day, 00:00 local; a
  bare `MM/DD` takes the next occurrence). `m` is MINUTES; months are spelled
  `mo`/`month(s)`. A bare `d` is a **day boundary, not 24 hours**: `n` days out
  rounded DOWN to the day start (`/api/config.dayStartHour`, default midnight;
  04:00 in these examples), where the day BEGINS — so `1d` is
  "tomorrow at 4", and between midnight and 04:00 the small hours still belong
  to the day before (`1d` at 02:15 = 04:00 that same morning; the live preview
  spells the target out). `day`/`days` keeps the exact 24-hour multiple
  (`1day` = 24h from now), and an `h`/`m` remainder rides on top of the
  boundary (`1d1h` = tomorrow 05:00). Whole months/days use calendar arithmetic
  (day-of-month clamped, wall clock kept across DST). A zero/past/today input is refused at
  the input with the reason on the state line — the store only accepts a
  finite future date (inv 1), so a bad parse must never become a rejected POST.
- **Evening (~1 min):** SUMMARY (llm, read-only): what got done, what's
  carrying (with re-sleep proposals — this is where carry-over gets handled so
  mornings stay clean), what resolved itself while heads-down, tomorrow
  preview. Unread evenings cost nothing — the summary is a log entry, not a
  gate.
- **Re-entry after a lapse:** invariant 11. The only "ritual" is tray
  triage, and skipping it degrades safely: the tray accumulates (bounded),
  nothing rots, recovery is one pass.

## Ingestion & subscription architecture (source-agnostic — both lanes)

Both lanes are fed by external sources (Slack, Linear, Gmail, GCal, terminal
agents, manual capture, …). The design is source-agnostic by the same shape the
notification core already proves in production: a thin per-source adapter over
an injected cache read, and one manager that owns everything stateful.

**Three roles:**
- **Listener / transport** (per source, mostly already built): keeps a warm
  cache via whatever push exists (Slack Socket Mode, webhooks, Gmail Pub/Sub)
  with a poll fallback. WAKE does NOT own transports. Push is an optimization;
  **poll is the contract** — the manager must be correct on poll alone and
  treat any push purely as a latency-reducer that invalidates a cache early.
- **Adapter** (per source — the generic contract; pure + unit-testable):
  ```
  Adapter {
    source
    reconcile() -> CanonicalItem[]        // current actionable items (cache read)
    activityTs(ref) -> number | null      // ★ the universal wake signal
    probe(ref) -> "done"|"advanced"|"unknown"   // evidence the USER acted; fail-open
    health() -> ok | degraded | auth-expired
    send?(ref, payload)                   // optional egress; server-policy-gated, off by default
  }
  ```
  Adapters read the caches the widgets already keep warm — **zero added API
  load** (the notification-sources "passive cache reader" pattern).
- **Manager** (one, source-agnostic): identity/dedupe, the state machine, the
  subscription registry, the wake scheduler, persistence, health/liveness.
  Knows nothing about any specific source; sources are injected (DI).

**The universal signal is an activity cursor, not "a notification."** Every
source — DM, ticket, email, agent run — can answer one scalar: *the latest
activity ts for reference R*. Slack = thread `latestTs`; Linear = `updatedAt`;
Gmail = last-message ts; agent = last-output/exit. That single number is the
whole basis for wake-on-change, and it makes the manager source-blind: the wake
test is the same `newTs > watermark` comparison the notification store already
runs, just flipping a task `asleep → tray` instead of an alert
`dismissed → unread`.

**Canonical item:** `{ id: "<source>:<localId>", sourceRef, activityTs, title,
body, deepLink, raw }`. The WAKE item wraps it with lane + state + watermark +
backstop. A **sourceless** item (manual "buy mom a gift") is first-class and
fail-safe: no adapter, no activity cursor, so it never wakes early — only its
date fires.

**Two genuinely-new capabilities beyond notifications:**
1. **Subscribe to a *specific entity's future*, not just the current unread
   set.** A notification layer only knows what's unread *now*; WAKE must watch a
   ticket nobody's touched in 3 weeks or a thread you already read. The manager
   owns a **subscription registry**: the `(ref, watermark)` set it wants kept
   warm, deduped across items (ten tasks about one ticket = one watch) and
   **pinned by item existence** (a watch outlives a notification's TTL because a
   live item references it — e.g. Slack's 14-day/100-thread caps must not age
   out a WAKE-referenced thread). Per-source cost differs: Linear/Gmail answer
   "changed since ts?" by id cheaply; a manual note needs nothing; Slack needs
   on-demand thread-tracking — today it only auto-tracks threads you're
   Slack-`subscribed` to, so WAKE adds a writer into `slackTrackedThreads` +
   relaxes the `subscribed` gate for manually-pinned threads.
2. **Resolution evidence is source-specific but reduces to a uniform verdict.**
   "Did I already handle this?" = replied in Slack / closed the Linear issue /
   archived the email / agent posted completion. All collapse to
   `probe(ref) -> done|advanced|unknown`; `unknown` fails open (keep the card).
   Critical: *reading ≠ doing* — only evidence of the user's OWN action
   *proposes* resolution (a ✓ confirm), never auto-archives (invariant 7).

**Reuse vs parallel — the decided fork:** build **`task-store.js` as a sibling**
of `notification-store.js` (proven: canonical entity, watermark, DI connectors,
discover-only reconcile). The notification store becomes WAKE's highest-signal
input adapter (the "what's happening now" firehose), *plus* manual capture,
*plus* the direct entity-subscriptions notifications don't need. If the
subscription-registry code wants sharing later, extract it into a shared
framework then — not up front. (Mirrors how the notification core itself was
grown: stood up beside the old widgets, additive, never a big-bang rewrite.)

**Source-agnostic invariants (carried verbatim from the notification core —
paid for in blood):**
- **Watermark, never blacklist** (the 7520b23 bug): a dismiss/drop is always
  "silent until newer activity," never a permanent bare-id mute.
- **Quiet must be proven**: a dead/auth-expired source announces itself; a task
  tied to a dark connector must not silently stop waking — fail toward
  surfacing.
- **Egress stays gated**: reads (ingest/watch) are safe and generic; any *write*
  back to a source (mark-read, send the nudge, close the ticket) is per-source,
  server-policy-gated, off by default, never FE-driven, and — for the one egress
  WAKE wants (the nudge) — explicit-keystroke only.

## The hot lane (in-flight / resumption safety net)

The failure it fixes: an agent finishes (or blocks on input), you get pulled
into something else mid-flow, and you lose your place — the original was never
addressed. Notifications evaporate; the hot lane persists them until *you*
close the loop.

**Fed by a typed event stream.** The subscriber *classifies* an incoming signal
into a **type**; a per-type config decides `{ surface it? default appearance?
clear policy? }`. First two registered types (terminal-only for now, open
registry later — CI-done, deploy-finished, PR-review-requested, none
terminal-bound):
- **completion** — an agent/process finished; "review its output."
- **waiting-for-input** — an agent blocked, needs you.
"The event processor is aware of the different types" is load-bearing: adding a
type is config + a classifier rule, not new plumbing. Which types surface is
configurable.

**Temporary exception (2026-08-12):** normal-mode `s` on a focused terminal may
create its stable `hot:<terminalId>` event directly asleep when no event exists;
the server derives the normal terminal name/type and the user supplies only the
sleep time. This deliberately bends the event-fed boundary pending the planned
sleep-event redesign; it is not a generic client hot-event creation surface.

**Clear model — four paths (updated 2026-07-24):**
- **Manual clear — universal.** Every hot item, every type, always clearable by
  keystroke (`done`/`drop`). The floor, and the "I'm actually done with it"
  escape hatch.
- **Submitted terminal input — explicit disposition.** A non-empty line submitted
  to a terminal clears that terminal's current **open** hot-origin item, whether
  it is a completion or waiting-for-input event (a slept one stays asleep, see
  below). This matches the
  agent notification behavior that predates WAKE: answering the prompt or
  starting the next turn means the current terminal event has been handled. One
  narrow TUI-owned case is also a semantic non-empty submit: a plain Up-history
  key followed promptly (within one second), with no intervening input key, by
  Enter at the settled `finished` prompt. The TUI recalls the editable text internally, so the server
  sees only Up+Enter; this gesture clears only the exact **open completion** that
  existed at Up (never a slept, waiting, changed, or newer event), then starts the
  normal guessed-turn lifecycle so its later Stop can create a fresh completion.
  The same bytes while idle/running/waiting remain passive picker/menu navigation.
  A finished-state menu—or xterm's no-mouse alternate-screen wheel fallback—using
  the identical Up+Enter bytes is fundamentally indistinguishable at the server;
  the narrow boundary deliberately treats that interaction as handling the open
  completion, while its evidence-less running guess still settles back to idle.
  Draft typing, a truly empty Enter, other arrow/menu input, encoded mouse/focus
  reports, automatic terminal replies, visiting, and reading do not clear. An item
  moved into Today/Wait/Park is cool-lane work and survives later terminal input.
  A slept hot item is the user's deliberate alarm, and only the user ends it
  (2026-10-08, reversing the 2026-07-28 rule that let input clear it):
  submitted text, a proven resume, the Up-history gesture and unrelated
  terminal activity all leave it asleep. Its date, a new typed hot signal
  (not a quiet one: a later Cursor turn already surfaced or a dismissed
  dialog's quiet restore is recorded and leaves it asleep), or their own
  wake/pick returns it. A date/wake reopen is manual-clear even for a
  waiting-for-input loop (only a new typed signal re-arms auto-on-resume), and
  a submit or resume timed at or before that reopen (typed while it slept,
  delivered late or replayed at boot) does not clear it.
- **Auto-clear — per-type, opt-in, gated on an unambiguous OUTCOME-transition.**
  A state change that objectively ends the item's reason to exist. `completion`:
  no such source transition exists. `waiting-for-input`: the transition IS
  observable — **the agent resumes running** (blocked→running) → auto-clear of
  an open loop (never a slept one), including when the resume is observed
  outside the current viewer.
  *(2026-10-05)* A permission dialog that is answered while its root is idle
  (a workflow/subagent dialog over a held-`running` root) resumes nothing
  visible, so the screen's **prompt-dismissed** edge counts as the resume for a
  prompt-origin wait whose dialog the screen saw: the debounced input box back
  with no prompt row, or the user's abort, restores the pre-wait state
  (`running` → the same `hotResume`; an aborted run, or a wait raised from an
  idle tab → `hotResume` + idle; a wait raised from a `finished` tab, answered
  or aborted → back to `finished` QUIETLY: the item reverts to a manual-clear
  completion with no re-brighten, because that output is still un-reviewed). A wait whose turn ended on a question keeps its
  input box as the answer field and still needs a resume, submit, or manual
  clear.
  The clear policy tracks the loop's **current** type, both directions: a
  completion that later becomes an authoritative waiting-for-input (the agent
  finished, then raised a real prompt) is *now waiting on you* and auto-clears on
  resume; if it finishes again it reverts to manual. (Do NOT re-add a "sticky
  toward manual" rule — it stranded a completion-first loop that displayed ⌨
  "waiting for you" yet refused to clear on resume, the 2026-07-11 stuck-⌨ bug.
  `hotResume` remains proven-work-only; submitted input uses the separate
  `hotInput` disposition path.)
- **Propose-clear — ambiguous evidence.** Where a signal *suggests* you handled
  it but isn't certain, surface a ✓ you confirm (mainly a cool-lane mechanic;
  invariant 7).

Rule for future types: *is there an unambiguous transition that means it
resolved?* yes → auto-clear on it; ambiguous → propose; neither/unsure →
manual-only. Manual clear is always present regardless.

**Ordering & appearance:**
- **Oldest at top, newest appended at bottom; positions are stable.** Position
  is anchored to when the loop *opened*; nothing jumps around under you. The
  only repositioning is when a cleared item lets everything below slide up one.
  (Echoes invariant 5 — the longest-neglected loop nags by *location*,
  top-anchored, not by a red count.)
- **Touched items dim in place** (visited but not cleared) so fresh ones stand
  out; dimming NEVER changes position and NEVER clears. Re-fire (a deduped
  terminal runs+finishes again) **re-brightens in place** — anchor stable, new
  output flagged. This dim is a deliberate hot-lane-scoped exception to
  invariant 4's "no dimmed rows" (which bans the cool tray's guilt-pile;
  hot-lane dim = recency, not guilt).

**Bounded by construction.** One item per terminal (dedupe — same terminal
updates in place, never stacks), and the lane is capped by your live terminals
(~5–15), not the world — so "too busy" has a low ceiling. This is why never
auto-clearing is affordable.

**Two projections of one state:**
- A **compact strip** at the top of the left pane (halving the workspace
  switcher) — glanceable while you work; shows the oldest/at-risk hot loops,
  then a **Sleeping** group (2026-10-08: asleep/waiting/parked tasks, soonest
  return first, the next few returns; the ledger holds the rest), then awake
  cool tasks in Tray→Today order. Lowercase `y` visits hot loops top down and
  uppercase `Y` bottom up, from every strip row too; a clicked normal row's
  focus provides the exact-id context for shared task verbs. Every strip row
  (Hot, Sleeping, Tasks) is the exact-id key context for its own task: a
  repaint keeps keyboard focus in the strip (a woken sleeper keeps it as its
  Hot or Tasks row; a removed row hands it to the next row of its group, else
  a head, which then eats the row verbs; a head the mouse focused does not),
  shifted row letters and a held d/x are inert there, and an armed `,` leader
  keeps its second key, so no strip key reaches the active terminal's hot loop.
  Non-blocking placement, easily relocated later.
- A **full section** in the popup with all verbs.

**Shared verbs:** `done`/`drop` remove · `pick` → cool Today · `sleep 1h` →
the dormant ledger, then back to hot on its timer or your manual wake. Only
the user ends a sleep (2026-10-08): a submitted line, a proven resume and other
terminal activity all leave a slept loop asleep, and its activity watermark is
ignored, because the user sleeps a loop as an alarm and a sleep that quietly ends
is an alarm that never rings. (This reverses the 2026-07-28 rule that let input
and resume clear a slept loop.) A newly typed hot signal still wakes it at once
and replaces stale type/content, unless it is quiet (no card would alert, so it
is recorded and the loop sleeps on). A date return notifies (see "Wake
notifications"). If its terminal is removed, the sleeper cools but keeps its
guaranteed return instead of reopening a dead terminal row. Every exit is your
keystroke, your date, or a proven outcome-transition.

## Wake notifications (2026-10-08)

The user uses sleep as their personal notification system, so a return must
reach them the way an agent's "Work completed" does, not only wait in the Tray.

- **Every dormant→awake return** (`surface`, a hot reopen, or the user's own
  wake/pick of a dormant task) stamps a persisted `lastWake {at, reason, from,
  notified}` on the task (`reason` = date, watermark, signal, backstop, parole,
  resurface, manual...; `from` = the dormant state it left; `notified` = the
  alert went out, see Boot) and calls the store's `onWake` hook.
- **One card per episode.** `server.js` turns an eligible wake into the
  notification `wake:<taskId>` (type `task-woke`, priority action; title = the
  task's title, body = the reason, ts = `lastWake.at`, built by the pure
  `mapTaskWake` in `notification-sources.js`): an in-app toast, a list card and
  an OS push when no focused tab can toast. Its click opens the task's source
  (its terminal, Slack message or Linear ticket, otherwise WAKE with the task
  selected: deep link `#open=wake:<taskId>`, FE event
  `wake:notification-open`; on a cold load a hot loop's click stays pending
  until the workspaces projection lands, then visits its terminal). A re-sleep
  and a later wake is a new ts, so it
  alerts again even after a dismiss.
- **Not alarms:** the user's own wake/pick (`manual`, a slept hot loop's
  included), the evidence-confirm surface, any activity return of an
  agent-terminal task (a typed hot reopen, a dropped resurface: the `agent:`
  card owns agent events), a task on a review terminal (Reviews isolation),
  and a task already handled. A date/backstop/parole wake is never under DND
  (a self-set alarm, like agent alerts); an activity wake (watermark, signal,
  resurface) answers to its source's own DND bell (Slack, Linear, Gmail...),
  which silences that source's card for the same event.
- **A date is never used up early.** A due date names the return even when
  activity moved too, and an activity wake before the date (someone replied;
  the user's own Slack reaction or reply as well, which a watch cannot tell
  apart; or one its source's DND silenced) leaves the date owed
  (`alarmAt`): the task, still in the Tray, rings again at that date as a
  `date` episode (log `alarm`), unless the user moved it out of the Tray first.
  A waiting task's reply ends its backstop instead (the wait is answered).
- **One-way coupling.** Reading or dismissing the card never touches the task;
  any disposition (pick, sleep, wait, park, done, drop, a hot clear) resolves
  the card and recalls its push.
- **Boot.** A wake that came due while the server was down returns in the
  first sweep, before any tab has reconnected, so the push is held for the
  first 30s after boot. Each episode's alert stays owed (`lastWake.notified`
  false, persisted) until a push delivers it, so the `wake` connector's floor
  (right after the window, then every 30s) delivers every owed eligible
  episode once as a live alert, whatever its age and however many restarts
  came between (a second restart inside the window, a suspend), never
  re-offers a delivered one, and resolves a card whose task is gone, dormant
  again or on another episode. A disposition ends an owed episode unalerted;
  a `lastWake` persisted before the field existed counts as delivered.
- Probes: `probe-notif-task-wake` (end to end, incl. the owed alert across a
  double restart and a long gap, source DND, the corrupt-state card),
  `probe-notif-sources` (the mapper), `probe-task-store`
  (`lastWake`/`onWake`/`markWakeNotified`), `probe-pr-review-isolation`
  (review terminals).

**Scope (2026-07-09):** terminal signals only for v1, but the type registry +
clear-policy config are the seam that makes non-terminal types (CI/deploy/PR)
"easy to config and change later" — no new plumbing, just a classifier rule and
a config row.

## LLM layer (the whole of it)

MAY: write the 2 daily summaries; draft nudges in the user's voice; attach
evidence to staleness escalations ("no touches in 14d, no related commits");
propose dispositions/re-sleep dates; semantic someday-watermarks (unlinked
idea ↔ related activity) as optional garnish.
MAY NOT: send anything; place/move/silence/resolve/drop anything; choose what
surfaces or its order; act on soft evidence. Every proposal is logged +
reversible. Degradation: LLM off → clockwork ledger, fully functional.

## Rejected (guardrails — do not reintroduce)

- Status/project as the organizing axis (Linear keeps the team view; our axis
  is time-of-return).
- Mandatory morning gate / sentencing wall (DOCKET) — aversion kills the ritual.
- Daily re-presentation of undecided items (DOCKET's Overslept) — wallpaper
  blindness; smolder instead.
- Coercive menu-removal on snooze (ratchet) — produces dishonest verdicts;
  mirror + bounded third-bounce menu instead.
- Permanent someday void (TETHER's Icebox) / sampled greenhouse reviews
  (FIREWATCH) / rotation deals (RUNQ) — voids and lotteries are not returns.
- Agent-judged overflow/suppression (TIDELINE) — uninspectable, starvation-
  prone.
- Mandatory capture-time taxonomy or scheduling questions (RUNQ classes,
  TETHER tethers) — kills capture or trains reflexive defaults. A single
  optional explicit Wake is allowed; leaving it blank is the fast path.
- Auto-placing anything into Today (any framework) — decided 2026-07-02: the
  user places everything.
- **Auto-clearing a hot item on passive engagement** (visiting, reading, or
  drafting) — engaging ≠ closing the loop and loses your place a second time.
  A non-empty submitted terminal line is deliberately different: it is an
  explicit disposition and clears that terminal's current OPEN hot item
  (2026-07-24).
- **Ending a sleep on anything but the user's own act or its date**
  (2026-10-08): input, resume or activity clearing or waking a slept hot loop,
  and a daily cap that holds a due wake back to another day. Sleep is the
  user's alarm clock.
- **Hot items that expire or vanish on a timer** — a lost loop must persist
  until addressed; bounded-by-terminals makes never-clearing affordable.
- LLM (or any heuristic) choosing which hot events surface or auto-clearing on
  inferred intent — surfacing + clearing are deterministic (config + observed
  transitions), same as cool-lane surfacing.

## Build sketch (v1, non-binding — for when this gets built)

- **`task-store.js`** — sibling of notification-store: canonical entity, global
  seq, atomic temp+rename persist, apply-by-id idempotent commands, DI side
  effects. The surfacing engine (dates/watermarks/counters) is pure +
  probe-able. Holds BOTH lanes (lane is a field on the item).
- **Adapters** — the source contract above; passive readers of the existing
  notification-source caches (zero new API load). The notification store is one
  adapter (the firehose); manual capture + direct entity-subscriptions are the
  others. Evidence-resolution reuses the Slack reply/read-state + Linear +
  agent-signal plumbing that already exists.
- **Subscription registry** — `(ref, watermark)` set, deduped + pinned by item
  existence; drives the wake scheduler. New Slack work: on-demand
  `slackTrackedThreads` writer + relax the `subscribed` gate for pinned threads
  + un-age WAKE-referenced threads.
- **Hot-lane event subscriber** — classifies terminal signals (existing hooks →
  `POST /signal` → per-terminal activity machine) into typed events; a per-type
  config table (surface / appearance / clear policy); submitted input clears the
  terminal's current open event, while the resume (blocked→running) transition for
  waiting-for-input outcome-clear rides the existing activity classifier.
- **FE** — a popup section (own pane/window type), normal-mode
  verbs, server-workspaces-style WS channel (`hello`→`snapshot`→seq `delta`s,
  boot silent; a wake's alert rides the notification store instead, see "Wake
  notifications"). The compact Hot + Sleeping + awake-task strip lives at the
  top of the left pane. Design
  candidates prototyped in `public/wake/` on `wt/wake`.
- **LLM** — 2 scheduled calls/day + on-demand drafts, through the same headless
  agent infra as requests.
- **Regression** — probe suite pinning invariants 1–14 + the hot-lane clear
  model: no-wakeless-deferral, backstop-fires-with-connectors-dark,
  counters-survive-amnesty, evidence fail-open, deterministic surfacing with
  LLM seam off, passive-engagement-never-clears-hot,
  submitted-input-clears-the-open-terminal-event (never a slept one),
  every-wake-notifies-once,
  waiting-for-input-clears-on-proven-resume, subscription-pin-outlives-source-TTL.
```
