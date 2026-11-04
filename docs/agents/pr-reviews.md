# Reviews (PR review sessions) — agent guide

This doc covers Reviews: the pr-reviews plugin (`plugins/pr-reviews/`, since
3.15; its `server/pr-review-*.js` backend: GitHub reads, queue projection,
store, session service, HTTP routes, legacy checkout cleanup, agent settings),
its isolation from the agent hot path, its one notification surface, and the
Reviews frontend (the plugin's `client/` since 3.16). Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Overview and GitHub (`pr-review-github.js`)

`plugins/pr-reviews/server/pr-review-{github,store,queue,checkout,service,routes}.js` — Reviews (the
2026-10-01 redesign): PRs where you are directly requested to review, run as
Codex sessions on their OWN Reviews page, isolated from the hot path. GitHub is
read-only by construction: `pr-review-github.js` only spawns `gh api --method
GET` (search, pulls, reviews, timeline, compare, rate_limit) and retries a
transient read once; a PR stays queued
after you post (GitHub drops you from the search) until it merges/closes.

### GitHub quota

Every `gh` on the machine shares one 5,000/h REST bucket per account (search
has its own 30/min), so the poll spends it sparingly (an agent's
CI deep-dive once emptied it, and Reviews' blind 5-min rechecks of merged PRs
were most of its hourly spend). A tracked PR outside the search gets a detail read
(pulls/{n} + reviews, ~2 calls) on `recheckInterval`: every 5 min while open
and updated within a day or under a review session (the approve gate and a
re-review's commit note read the head), every 30 min once quiet, hourly once
closed (5 min in the last hour before the queue's 24 h drop, so a reopen is
seen first), never once merged; a re-request shows in the search first. A
posting verdict's PR is read every poll for 15 min after the send while its
session is open, then falls back to those tiers. A PR you reviewed under 5
min ago that the search still lists is read every poll until a detail begun
past the review's slack lists you (~5 reads per review at the poll interval,
more with forced refreshes; "Request evidence after your review" below). A
failed detail read backs off 2 min, doubling to 30, unless a posting readback needs it, it just left
the search, or its search updatedAt moves past the failure; a reviews read
that stopped partway to count inline comments (`continues`) is progress, not
a failure. Conditional requests don't help: pulls/{n} returns a new ETag on
every read. A rate limit reads GitHub's reset (`gh api rate_limit` costs
nothing), puts it in the snapshot as `error.resetAt` and polls next at the
reset (5 min when unknown: a secondary limit); until then a forced refresh,
readbacks and the ready read touch nothing. The queue and page banners say
"GitHub rate limit · resets HH:MM" (no reset known: "GitHub rate limit
reached") with no [Retry]; the chip says "GitHub rate limit".

### Transient GitHub failures

Most "GitHub didn't answer" banners (2026-10) were one failed `gh` call: a
poll that came due at a lid-closed wake before Wi-Fi was back, or one dropped
connection on a lossy network. Four layers keep those quiet:

- **The kill timer.** execFile's own `timeout` killed `gh` processes that had
  already answered: after a sleep or a loop stall its overdue timer ran before
  the loop read the exit, so a finished read came back empty
  (`github_invalid_response`) or killed (`github_timeout`). `runGh` keeps its
  own timer: one that fires more than 250 ms late re-arms a 1 s grace (at most
  3), the kill waits a `setImmediate` and sends SIGTERM with the pipes left
  open, and a 2 s backstop SIGKILLs a `gh` that ignores it, so a read always
  ends. Complete JSON wins over a late kill. The 15 s per-attempt timeout stays.
- **One retry.** Each error carries `failureClass` and `transient`. Transient,
  read once more 1 s later and fresh (never a cached list): a timeout or
  signal, HTTP 5xx, TLS handshake timeout, DNS, connect (refused, no route,
  i/o timeout, deadline), reset/EOF/http2, an HTML or empty body, and non-JSON
  output. Never retried: auth, rate limit, 403/SSO, 404, 422, x509, maxBuffer
  (`too_large`) and any unrecognized stderr, nor errors raised after the read
  (shape checks, `continues`, the inline-comment lag). A failed poll spends at
  most one extra search (30/min); a read takes at most ~31 s (+~5 s of grace
  and backstop when the loop stalls), so a launch's three reads can take ~93 s
  (serialized per PR).
- **Identity.** A transient failure re-verifying the account (the 10-min cache
  expired mid-outage) keeps the verified account for that poll only.
  Launches (`actingIdentity`) and the `force` re-read of an account change
  stay strict.
- **When the banner shows.** A transient poll failure stays out of the
  snapshot (`error` null, `stale` false; the footer's "Updated Nm ago" still
  ages) until a second poll in a row fails. A timed poll that starts more than
  30 s late, or a failing poll that ran over 150 s, spanned a sleep and
  restarts the count at 1 (`Date.now`, which counts sleep: the wake detector).
  Non-transient failures and a forced refresh show at once. Until the first
  good poll since boot (`updatedAt` null, even with the account read) a quiet
  failure keeps the skeleton (`loading`; persisted cards still render). A
  sustained awake outage shows after ~65 s (reads fail fast), ~122 s (reads hang, identity
  cached) or ~184 s (identity re-read too), plus the FE's 5-20 s.

The poll, read and retry lines in `launchd.err.log` are timestamped and carry
only fixed tokens and a `<key>` (`owner/repo#n`), never an endpoint or stderr
(the route-failure and checkout-cleanup lines are neither): `gh <kind>
attempt 1/2 failed: <class> after <ms>ms; retrying`; `poll failed: <code>
(<kind> · <n> attempts · <ms>ms · <class>) · <n> in a row[ (not shown
yet)][ · after sleep]`; `poll recovered after <n> failed polls`; and the
same trace on `could not read <key>` and `<label> for <key> failed`.

## Queue projection (`pr-review-queue.js`)

`pr-review-queue.js` is the pure projection (`deriveQueue`/`deriveRunState`:
sections FAILED / NEED YOU / RUNNING / WAITING ON AUTHOR / APPROVED / DONE · 24H
/ closed, tags, stacks, send gating). A settled card goes to APPROVED when your
latest substantive review approved it (thread replies don't count; a newer
review of yours outranks a settled verdict's frozen readback), otherwise
WAITING ON AUTHOR; both are skippable, and a stack never carries a member
across them.

An open PR's card also carries `approval` (`{by, stale}` or null): every
OTHER reviewer, bots included, whose latest APPROVED / CHANGES_REQUESTED /
DISMISSED review is an approval (a later COMMENTED one never takes it back, as
on GitHub), newest first, keyed by GitHub id. `stale` means none of them is on
the head commit. The queue and the page show it as "APPROVED BY ana +2"
(page row: "Approved by …") beside the card's own note, so a request someone
already approved says so. It never moves a card: the reviews list can't tell
whether your approval is still required. The tracked entry persists it as
`approvals` (the old single-bot `botApproved` flag is dropped on load).

### Request evidence after your review

GitHub drops you from a PR's requested reviewers when you review it, so a
sighting or detail that still lists you must be NEWER than your review to mean
a re-request (`requestEvidence`). Three things blur "newer" (2026-11-02: an
approval showed RE-REQUESTED · no new commits for a minute, from the posting
readback's pulls/{n} read in flight as the review landed):

- **Stamps.** A sighting (`lastRequestedAt`) and a detail (`detailAt`) are
  stamped when their read BEGAN (`performPoll` before `listRequested`;
  `getPullRequest` before its GET): an answer can predate its arrival by a
  whole read. `lastCheckedAt` stays the end (the recheck clock).
- **The slack.** GitHub stamps `submitted_at` to the second, a replica can
  trail it and this Mac's clock can run ahead: a review answers a detail
  listing you that began up to `requestAnswerSlackMs` (10 s) after it.
- **Index lag.** The search can keep listing you after the review, so a
  sighting begun under `searchLagMs` (5 min) after it proves nothing alone,
  then or later: a detail begun past the slack that lists you confirms a
  re-request, and it stands while the search lists you. In that window the
  poll reads such a PR's detail each poll until one lists you
  (`reRequestUnconfirmed`), so a real re-request shows on the poll that first
  sees it. If those reads fail (a rate limit, a timeout's backoff), it shows
  on the first search that succeeds past the window, whose sighting counts
  alone again, as before. That waits out a search outage on purpose: a stale
  in-window sighting plus a failed read is the false "RE-REQUESTED · no new
  commits" this rule exists for, and far likelier than a re-request within
  5 min of your review. An index lagging longer than the window still shows
  RE-REQUESTED until it catches up, as before.

### Ignoring a request

A NEW or RE-REQUESTED card with no live session carries `ignore`
(`POST /api/pr-reviews/ignore {key, ignored, clientRequestId}`; `ignored:false`
undoes it; local state only, never a GitHub write). It stamps `ignoredAt` on the
tracked entry, so it survives a rollback and dies with `untrack`. While set, the
PR's cards are left out of cards, stacks, counts and preview, never out of
drops or concurrency: the request cards (NEW, RE-REQUESTED, a requested DRAFT,
a withdrawn request still lingering), the settled card a withdrawn re-request
falls back to (P/O), and the MERGED/CLOSED card. The snapshot's `ignored` list
carries them (`{key, repository, number, title, ignoredAt}`, newest first) so
the queue can offer them back. It comes back when:

- you act on the PR: a review, or a review session's start or latest turn, at
  least as new as the ignore;
- or you are requested AGAIN. A fresh pulls/{n} detail that no longer lists you
  stamps `requestLapsedAt` (ignoring a withdrawn request's lingering card
  stamps it at once). After such a lapse the ignore ends when a later detail
  lists you again, or the PR re-enters the search after a complete poll missed
  it. A detail that lists you with no lapse seen also reads the timeline
  (`reviewRequester`): a request for you newer than the ignore ends it, which
  catches a remove and re-add between two polls and a lapse read that failed.
  A search miss alone proves nothing (index lag).

A push or comment never brings it back (unlike skip's `updatedAt` watermark),
and a live session's card is never hidden. The poll applies a detail's
ignore fields only if no ignore or undo landed during that read.

## Store (`pr-review-store.js`)

`pr-review-store.js` keeps settings (incl. `repositories`, each GitHub
repository's local checkout; the plugin passes `defaultRepositories: []`
since phase 1 increment 1.6, so a fresh store maps none until Settings does,
and a saved `repositories` wins over the defaults), preferences
(verdict phrases, launch add-ons), tracked PRs (each with an optional
`ignoredAt` / `requestLapsedAt`), skips and runs in private
atomic `STATE_DIR/pr-reviews.json` (still `version: 1`; row `pr-reviews`,
readOnly, minVersion 1: [state-files](state-files.md#per-store-rules): a newer
file is served and never written, an oversize or unreadable one keeps Reviews
in memory only). From 2.2b, unknown top-level sections and settings,
preference and verdict-phrase keys round-trip (written back, never served).
Servers before 2.2b drop the sections and quarantine the file over an unknown
settings key, so new data is still a new top-level section or an additive run
field, never a settings key. The default review prompt questions the premise
first (one line when it holds, never a finding; a backed doubt is the first
finding) and asks for each finding's likelihood and impact; a saved prompt
equal to an earlier default (`PREVIOUS_DEFAULT_PR_REVIEW_PROMPTS`) loads as the
current default, and any other saved prompt loads as saved. With the default
prompt in effect, an unedited add-on it now covers (`RETIRED_DEFAULT_ADD_ONS`:
"question the premise", retired 2026-10-15) loads dropped; an edited one, or
any beside a customized prompt, loads as saved.

## Sessions and verdict sends (`pr-review-service.js`)

`pr-review-service.js` launches each session with
cwd = the MAPPED REPOSITORY FOLDER (like a manual session; no built-in
mapping, so an unmapped repository's start is 409 `repository-unmapped` until
Settings maps it; no app-made checkouts; Codex sandboxed unless the owner's
bypass flag is set, see "Launch permission" below),
restarts and re-reviews in place (same run, same slot), and SENDS a verdict
phrase only on an explicit click/key (`f` → 1/2/3/r): a bracketed paste, a
300ms gap, then Enter, under a per-run send lock. First one mirror read
(`host-adapter.js` `readTerminalScreen` over the facade's `readFrame`, classified
by `reviewComposerState`: "›", "»" at Ultra effort, an older "▌"; each send
logs the composer state it saw): typed text, or Codex's shell mode ("!"), is
409 `unsent-text`, and any composer but an empty one is 409
`composer-unknown` (3.22; it used to send).
The page's flash then offers [Send anyway], whose click alone re-posts with
`force: "composer"`. `force` is `true` or `"head-moved"` (Approve anyway),
`"composer"`, or a list of both; nothing forces past unsent text, paste mode
off or an unread screen. After a send the run shows
POSTING until a read-only readback (forced refresh, 3s floor, or the backoff
timers) finds your newest review on that PR: a match settles quietly
(`APPROVED ✓`), a contradiction is GITHUB DISAGREES with [Dismiss it on GitHub ↗]
(opens the PR, no API write) and [Got it] (local ack).

### Hibernating done sessions

A review session on a merged or closed PR holds ~150 MB (the ptyhost daemon,
zsh, an idle Codex and its MCP servers) and an `aiSession` that keeps the Mac
awake. The service's sweep (every 60 s, at most 4 per sweep) hibernates one
once it has sat unused 30 min: nothing running, and no use stamp newer than
that (the merge/close, the run's start, a Restore, the last turn's start/end,
a verdict send, typed input, busy/idle evidence, a question). The use stamps
in memory start over at a restart, so the process start also counts as use.
The host vets it first (`canHibernateTerminal` → the facade → server.js
`reviewTerminalHibernatable`): a ptyhost daemon, and a fresh ps sample showing
the shell or Codex holding the tty. Any other foreground job (a test run, a dev
server) is use the activity machine never sees, and no trusted sample is a no.
Only then does the run close (`phase: "closed"`, `hibernated: {at,
terminalId}`, its notification resolved), and `hibernateTerminal` (server.js →
`terminal-host.hibernateTerminalSession`) ends the daemon. That stops the
shell, Codex and its tool servers but keeps the registry entry
(`hibernatedAt`), the transcript and the Codex session id. If the vet or the
host says no, the run stays (or goes back to) as it was and the sweep asks
again no sooner than the quiet window. The card stays in DONE/CLOSED with "· session closed" and
[Restore]. Its drop clock is a day past the LATER of the close and the
hibernation, so the session can be restored for 24 h. Restore
(`POST …/runs/:id/restore`, JSON only, 415 otherwise) wakes the same terminal:
a fresh shell over the kept history, with the recorded Codex session's resume
armed (the post-reboot path). The run is active again, and the Restore counts
as use. When the card drops, or a day after the hibernation without a
successful poll, the sweep closes the terminal for good. Close session on a
hibernated run is final at once; Restart starts a new terminal and closes the
hibernated one. A reopened PR's hibernated run offers no Restore: Review
starts afresh. `REPORT_VIEWER_TEST_REVIEW_HIBERNATE_MS` (probe seam) shortens
the 30 min (the quiet window and the retry). Core's idle hibernation and its
`/hibernate` and `/wake` routes (5.22, [terminal-backend](terminal-backend.md))
refuse every review terminal (409 `review`), and its summary key `hibernated`
is never set on one, so this sweep and Restore stay the only path here.

### Counting inline-comment reviews

Codex posts findings
as a COMMENTED review with an EMPTY body plus inline comments, and a thread
reply is also an empty COMMENTED review: `listReviews({viewerId})` reads the
comments (GET, cached by review id) of the viewer's empty COMMENTED reviews
newer than their last review that is substantive by itself, newest first,
stopping at the first that opens a thread (`in_reply_to_id` null →
`inlineComments`); only those count as a review. A count it can't learn (a
failed read, more than 5 uncounted, a review under 2 min old with no comments
yet) FAILS the list like a failed page, and a failed read drops the in-memory
list so the queue uses the persisted evidence — never
report an unknown review as a reply, or a restart untracks the PR. There is no "Request
changes" anywhere.

## Hard rule and the isolation predicate

**Hard rule: agent activity never submits or dismisses a
GitHub review request and never types into a session** — `onTerminalActivity`
only records turn evidence; only the explicit send and [Resume] routes and the
stops chip's Continue (`agent-continue.js`, which refuses a review terminal
with `review`) reach `writeTerminalInput`, and that path never calls
`observeAiInput` (Continue marks its submit itself;
[agent-stops.md](agent-stops.md)). A Claude review turn that an API error ends
(its `StopFailure`) ends like a Stop, ~2.5s after the screen confirmation
rather than on the 120s fallback, and never carries a stop marker or card.

**Isolation predicate**
(`isReviewTerminal` in `server.js`): registry `purpose: "review"` (persisted by
`terminal-registry.js`, set before spawn by `terminal-host.js`), or any
`reviewOwners.register(fn)` owner (`plugin-core.js`; a throw is false): the
pr-reviews plugin's `reviewOwners` owner is the service's `ownsTerminal`.
`agent-activity.js` routes such a terminal's edges
to the service (`reviewOwners.onActivity`) instead of `agent:<id>` cards/OS pushes, `durableHotSignal`
no-ops its WAKE hot item (durable, so the hot watermark `hotLastFinishTs` keeps
advancing — an older server after rollback sees those episodes as handled), and
the FE keeps it out of workspace activity coloring.

## The plugin (3.15)

`plugins/pr-reviews/` (order 95, before window-descriptions; default off;
`guard`: the primary, or an isolated instance with `integrations.prReviews.ghPath`;
`stateFiles` keep `STATE_DIR/pr-reviews.json` and `pr-reviews/`; `probe.env`
seams gh and Codex to `/dev/null`). `server/index.js` `register(ctx)` builds
the store, gh reads, checkout cleanup, agent settings and the service;
`host-adapter.js` maps each service dep to one facade method. Facade members
3.15 added (`plugin-core.js`):

- `terminals.reserveId(userAction)`: a single-use launch id a click reserves
  at its handler's entry, live while that click's response is open (≤ 5 min,
  `USER_ACTION_OPEN_MAX_MS`); a plugin's `spawn` takes an `id` only from it,
  so a Start's slow gh reads and per-PR queue never outlive the 30 s token.
- `readFrame`'s `typedSinceRead` (input since the read began → `"text"`).
- the handle's `busyEvidenceAt`/`idleEvidenceAt`/`waitingAt`.
- `reviewOwners.onActivity` (review edges of terminals its own fn claims,
  core's `emitReviewActivity`) and `reviewOwners.claim` (core's
  `claimReviewTerminals`: purpose flag, agent cards, hot items), run in
  `afterTerminalsRestored` (5), so review terminals never get hot items before
  the spool replay (120). It stops inside `plugins` (200).

Token: runs/send/restart/resume are `postJson` (415 `json-required`, then
`req.userAction`); send types on the 30 s token (checked at each write);
resume checks it when it starts, then core finishes the resume (its idle-prompt
proof re-runs right before the write); a launch on its reservation; a timer or
another plugin's token is refused and types nothing.
Restore stays `post` behind its own `jsonOnly` gate (415 `unsupported-media-type`;
it types nothing). Every error is the kit's envelope (4.5b: `handle()` is
`route()`, a `PrReviewError` an `HttpError`, status and kebab code kept; any
other throw 500 `internal`). Off: every
`/api/pr-reviews` route is the host's 503 `plugin_*` stub, and (3.16) off,
unavailable or failed at the server's start the loader fetches neither its
client nor `styles.css`: a tab loaded then has no chip, page, `o`/`O` or
opener. A tab that loaded the client keeps it across a restart that turns it
off: the first stub answer flips `reviews-api.js` `served` off; it then asks
nothing there, publishes an `enabled:false` snapshot (chip hidden, page
banner) and re-reads `/api/config` each poll, flipping back when it is on
again; a restart that turns it on reaches a tab at its next load. Review
terminals stay isolated by purpose alone; `reviews:*` cards are not reconciled.

### The client (3.16)

`plugins/pr-reviews/client/index.js` (manifest `client`) is the Reviews FE's
entry. Its `activate(host)` first renders `client/markup.js` (4.28b: the nav
tab, its note, the chip, the page and the settings modal, verbatim from
`index.html`) at their `<!-- slot:pr-reviews-* -->` comments (`renderSlot`),
then `import()`s the legacy modules, which read that markup when they load;
after its only awaits it registers, in one task, the page `reviews-page`
(1500; first, and a refused registration starts nothing and clears the markup), `reviews-settings`
(500) and `reviews-dropdown` (1000), the key `o` (`O`: the next review that
needs you; 2.9c's "Reviews is off: enable it in Settings" gate kept), the nav
group `reviews` (300) and the `reviews` opener (`client/open-target.js`:
`#open=reviews:<runId>` and a card's entity dispatch
`reviews:notification-open`), then runs `initReviewsPage()` and
`initPrReviews()`. Since 4.28b the Reviews FE is `client/legacy/**` (out of
`public/js`; its manifest's `client` is just the entry) and imports the shell only by
`/js/` URL: core, `widgets/frame.js` and its `scripts/fixtures/fe-legacy-imports.json`
budget; `probe-fe-layering` (q) keeps it out of core's graph. Plugin off, none
of its markup is in the page; on, it renders hidden (no `addChip`, like slack,
google and linear). `styles.css` (the page;
`public/reviews.css` until 3.16) is linked after `xterm.css` and `public/css/`,
and the loader does not wait for it: a page opened in that instant (an `o` at
once, or a cold `#open=reviews:` link, which waits for `plugins:ready`, ≤10s,
and may close a page Requests just restored) can `fit()` a review terminal to
an unstyled body and send that size to its pty; the ResizeObserver refits
(accepted). Compatibility: a 3.15 server lists `client`/`styles` null, so a
new FE shows no Reviews until the restart; restart right after the merge.

## Turn endings and reviews posted outside the buttons

A review turn whose final
text merely asks a question ends READY (only a Notification hook or a
screen-confirmed wait is ASKING); a Stop spooled across a restart replays into
the review path; the send withholds Enter once the shell provably owns the
line. A review the viewer posts outside the verdict buttons (typed to Codex,
which posts with `gh`, or on GitHub) during the current turn settles the run as
derived state `posted` (never persisted; settled like a matched verdict,
Resume kept while the shell outlives Codex): only with no app-sent
verdict, never a DISMISSED review, one an earlier readback claimed, or the
review known when an app-started turn began (`turn.priorReviewId`; only the
first turn gets the readback skew). The ready timer reads that PR's reviews
first, so such a turn ends without a Review ready toast, and
`settlePostedRuns` resolves a card already shown. No background `ps` runs: past its 10s trust window the projection uses
the activity machine's synchronous view (aiSession/precmd/agentResume).

Any settled run (posted, matched, acked) whose live shell outlived Codex
(absent 10s) stays settled but carries `exited`: its header offers
Resume/Restart, and a Re-review (a RE-REQUESTED card) goes through `startRun`,
which relaunches a run whose live shell Codex has left instead of reusing it.
The re-review is never pasted into the bare shell (that send is 409 `exited`).

## Notification surface

Its one surface is the
`reviews:<runId>` notification (source `reviews`, action priority, after an
8s settle): "Review ready · #N" (a PR outside the first mapping adds its repo
name) with [Open]/[Later], whose toast + OS alert obey
the Reviews DND bell (`dnd.sources.reviews`).

## Legacy checkout cleanup (`pr-review-checkout.js`) and boot migration

`pr-review-checkout.js` is legacy
cleanup only: Settings lists the OLD per-run detached checkouts under
`STATE_DIR/pr-reviews*/checkouts` (+ stale launch files) and [Remove them]
removes only verified, clean ones no live session sits in (`listLiveCwds`),
with their `refs/report-viewer/reviews/*` refs; it never deinits submodules
(that would unregister the shared `.git/config` entry). Boot migration (the
plugin's `afterTerminalsRestored` hook: the service's `start()`, then
`reviewOwners.claim` → core's `claimReviewTerminals`) stamps pre-redesign
review terminals `purpose: "review"` and retires their agent cards/hot items.

Retention (5.15): the plugin registers `pr-reviews.launchReceipts`
([state-files](state-files.md#retention)) from `checkout.launchReceiptRetention`
over `service.launchReceiptInput()` (`{runs, launchDirectory,
protectTerminalIds}`, read at each scan and apply): the stale launch files the
cleanup removes (`staleLaunchFiles`: a claimed receipt, a pending descriptor
past its `expiresAt` or a writer's `.tmp`, past its last use plus
`LAUNCH_FILE_RETENTION_MS`, never a `preparing` run's or a pending spawn's),
reason `expired`, paths relative to the state dir's real path. Apply runs in
the cleanup's queue (`exclusive`) and re-checks each
(`removeStaleLaunchFileNow`: `in-use`, `young`, `changed`, `gone`).

## Agent settings and launch (`pr-review-agent-settings.js`, `agent-launch.js`)

`pr-review-agent-settings.js`
reads effective Codex config through its read-only app-server API; model and
reasoning are SHOWN read-only (never a knob). The user's Codex config decides
them; `REPORT_VIEWER_CODEX_EFFORT`, when set, is the effort the shim pins
(`terminalEffort`, effortSource `terminal`; phase 0 increment 0.7c).
`agent-launch.js` + the zsh shim deliver a private, expiring, single-claim
initial command only after terminal registration is durable; reboot uses agent
recovery and never replays that prompt. A Codex launch runs the native binary
the npm launcher (`bin/codex.js`, `#!/usr/bin/env node`) would spawn, with that
launcher's `CODEX_MANAGED_*` env, still through the shim's `codex` function
(`resolveNativeCodex`; a pnpm/bun/vite-plus install or anything it can't prove
keeps the launcher): endpoint security on the owner's Mac SIGKILLs an
interpreter started by name or through `env` (`node x.mjs …`, `env node|sh`)
when one argv element reaches 914 bytes, so since the 2026-10-15 default
prompt (~1.2 KB) every review died as `zsh: killed` → DIDN'T START. Never put a
prompt in a script's argv; stdin (as the one-shot Codex calls do) or a native
binary only. Still exposed (no UI picks them; only a settings API call):
a Claude review with account routing (`claude-session-runner.js`) and a Cursor
review (`agent` runs node).
A version-2 `fork` descriptor carries a validated provider argv instead of a
prompt (the Fork button, [agents.md](agents.md#forking-a-session-agent-forkjs));
an old helper refuses it.

**Launch permission (phase 0 increment 0.10).** PR content is untrusted input,
so a review's Codex runs `--sandbox workspace-write --ask-for-approval
on-request` unless the server runs with `REPORT_VIEWER_REVIEWS_CODEX_BYPASS=1`
(the owner's plist line; the `agents.reviewsCodexBypass` row, shell env only),
which keeps `--dangerously-bypass-approvals-and-sandbox`. The SERVER decides:
the plugin's `register(ctx)` passes `codexPermission` (`"bypass"` | `"sandbox"`) to
`createPrReviewService`, `spawn()` writes it into the v1 descriptor, and
`buildAgentLaunchArgv` reads only the descriptor, never env (the claiming shell
inherits no `REPORT_VIEWER_*` flags). Any other value throws; a descriptor
WITHOUT the field means bypass, so an old server's descriptor claimed by a new
helper (the merge-to-restart window) and a reverted helper both launch as
before. `agentSummary` reports it truthfully (`workspace-write`/`on-request`
for a sandboxed Codex, `full`/`never` otherwise; Claude and Cursor get no
permission flag and keep the full label), and `/api/config` exposes
`features.reviewsCodexBypass`. `workspace-write` blocks the network, so a
sandboxed review's `gh` calls ask first. Phase 2's Settings toggle will feed the
same server-side value.

## Config

Config: `REPORT_VIEWER_PR_REVIEWS=1` enables (the plugin's manifest guard, the
old `prReviewsEnabled` wall; an `=1` opt-in on every instance since phase 0
increment 0.8, and the owner's plist sets it); unset is off (the host's 503
stub, and the FE loads no client; "The plugin (3.15)").
`REPORT_VIEWER_PR_REVIEWS_GH` selects the CLI (unset: the gh `capabilities.js`
located, else `gh`), and an isolated instance's `=1` takes effect only with it
set (probes: the fake `scripts/fixtures/fake-gh-pr-reviews.mjs`, which refuses
any write).

## Frontend and keys

FE: the plugin's client `plugins/pr-reviews/client/index.js` (3.16) starts the
top-bar chip + quick queue `client/legacy/widgets/pr-reviews.js` and the page
`client/legacy/reviews-page.js` (its own master+stack pool `reviews-pool.js`, the
terminal view `pr-review-terminal.js`: view, composer and socket parts over
`core/terminal-socket.js`, 4.35; its xterm keeps `/api/config`
`terminalScrollback` rows as the workspace terminals do, 50,000 from a server
without the field, 5.20a; a session whose ptyhost daemon speaks another
protocol (5.12, [terminal-backend.md](terminal-backend.md#upgrading-and-rolling-back))
shows the workspace windows' host-blocked banner beside its body, says
read-only in its status line and sends nothing; its End session is `DELETE
/api/terminals/:id`; `probe-pr-reviews-browser --contract` covers it over a
fake socket), `reviews-settings.js` (unsaved changes mark `#reviewsSettings`
`[data-draft]`, so a hidden tab's auto-reload after a restart keeps the page,
5.9; `probe-update-banner-browser` drives the real modal), `reviews-api.js`
(snapshot client), `reviews-format.js`; the page's stylesheet is
`plugins/pr-reviews/styles.css` (manifest `styles`), while the chip's and the
shared `.reviews-*` rules stay in `public/css/widgets.css`. The queue's
kept-session line ("comes back here when <author> re-requests") strips
`/api/config` `githubLoginSuffix` (`SCRIPTORIUM_GITHUB_LOGIN_SUFFIX`, an org's
managed-user suffix; default none) from the login (`stripLoginSuffix`); no
suffix is built in. Keys (all through
`handleGlobalKeydown`): bare `o` (the client's binding: unbound while the
plugin is off; with Reviews turned off in Settings it only toasts, 2.9c, until
the restart that turns the plugin off) opens/leaves the page, `O` jumps to the next
session that needs you, `f` opens the Verdict menu of the focused session; in
the queue ⏎ reviews/opens, ⇧⏎ adds launch add-ons (while a card's add-on
chooser is open its own [Review]/[Re-review] half and ⏎, even on a clicked
chip or caret, launch with the picks; picks typed with Shift still held count;
a snapshot never re-renders the chooser under a press), Shift+R refreshes, `x`
presses the selected card's ✕ (ignore a request, or skip a settled card; never
a key repeat or in the add-on chooser; taken even with no ✕, since an
edit-mode `x` passed on would focus the terminal behind the queue), and `u`
undoes the last ignore while the inline [Undo] shows or that undo is in flight
(otherwise the global `u` goes on). The queue's "N ignored" list has an
[Unignore] per request. A held ⏎'s repeats and a double click's second press
are dropped: each would land on whatever the first one's re-render put there
(except a quick press on ANOTHER add-on chip, which a pick never moves).

## Gate

Gate: `npm run probe:pr-reviews` + `gate:fe` + `probe-notif-all.sh reviews dnd`;
host/shim/activity changes also require the terminal-host row in
[terminal-backend.md](terminal-backend.md#verification-gates) and the agent rows in
[agents.md](agents.md#verification-gates).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `agent-launch.js` | `scripts/probe-all.sh agent-launch` (the single-claim initial command over the zsh shim) + `npm run probe:pr-reviews` | ~100s |
| `plugins/pr-reviews/**` (manifest, `client/`, `styles.css`, `server/`, `probes/`), its `server.js` half (`isReviewTerminal`, `claimReviewTerminals`, the two `_test` routes); its FE `client/legacy/**` and markup `client/markup.js` | `npm run probe:pr-reviews` (units incl. `pr-reviews-plugin` + `pr-reviews-facade` + agent-launch + transport + isolation + `probe-review-hibernate` + both browser probes, contract AND real-server modes; `probe-reviews-page-browser` also pins the review and workspace xterms' served `terminalScrollback` and the review xterm's 50000 when a config lacks it) + `probe-notif-all.sh reviews dnd` + `npm run gate:fe` + `scripts/probe-plugins-all.sh pr-reviews plugins-off --only pr-reviews` + `probe-fe-layering` ((h), (j), (q)) + `probe-fe-plugin-host` | ~130s + ~5s + ~30s + ~60s |
| ↳ the launch receipts provider (`launchReceiptRetention`, `removeStaleLaunchFileNow`, `launchReceiptInput`, its `register(ctx)` line) | + `probe-retention-providers` ((d): the plan, the protected ids, apply's re-checks; (f): registered and pruned on a real server) | ~10s |
| ↳ `reviewComposerState` (`server/pr-review-service.js`) | + `probe-agent-tui-corpus` (pure, unit tier: every empty Codex composer of the TUI corpus reads empty) | ~3s |
| ↳ `server.js` `/api/tasks/_test/review-screen-read` | + `scripts/probe-all.sh demand-first` (E13 reads its `composer`/`typedSinceRead`) | ~2 min |
| ↳ hibernation (the sweep, `restoreRun`, server.js `reviewTerminalHibernatable`/`hibernateReviewTerminal`/`restoreReviewTerminal`) | + `node scripts/probe-review-hibernate.mjs` (real server: the daemon, shell and Codex end, a viewer/typing/restart never respawn it, Restore wakes it with the Codex resume armed, a foreground shell job keeps it up) and the terminal-host row in [terminal-backend.md](terminal-backend.md#verification-gates) when `hibernateTerminalSession`/`wakeTerminalSession` change | ~25s |
