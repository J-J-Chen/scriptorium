# Window hover descriptions — agent guide

This doc covers the short model-written description each Claude, Codex or
Cursor window gets when an agent turn settles: the trigger, the bounded
transcript digest, the describer chain, the carried-forward history, the
store, the wire field and the hover card: the `window-descriptions` plugin
(`plugins/window-descriptions/`, phase 3 increment 3.14; `server/` holds the
three `window-description*.js` modules, `client/` the card) and
`shared/window-description-model.js`.
Moved out of [agents.md](agents.md) (2026-10-30), which keeps the activity
machine whose settle edges trigger it. Hard rules, the worktree/git workflow
and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Window hover descriptions (`plugins/window-descriptions/`)

When a Claude, Codex or Cursor agent turn settles, its window gets a short model-written description
(a headline of at most 60 characters and 2-3 sentences of at most 320) that the
FE shows when the user hovers the window header or its describe button
(`client/window-description.js`, `shared/window-description-model.js`).
Under the description the card lists the window's history (below), oldest
first, under a small muted "Earlier" label, dimmed with the description.
An open card re-renders on each summary and on its own 15s tick, so its
elapsed text ("Working · 4m") moves while no summary changes (the pushed
inventory, 5.18, sends nothing then).
The headline also rides in the header after the title as `title | headline`
(`.terminal-title-desc`, a lighter sans face; `windowDescriptionTitleHeadline`).
It is a separate element, never part of the title: the title itself is never
renamed, a rename hides the suffix while the input is open, and the saved title
is only what was typed. The rename target is still the whole title column: a
double-click on the headline renames the title, and with no headline the title
fills its row. Under 640px of header the session-ID text hides first
(an `@container` rule) so the suffix keeps room.

- **Trigger.** `createAgentActivity({ onAgentActivity })` sees every non-review
  activity edge in `setTerminalActivity`; core passes it to the plugin's
  `terminals.onActivity` listener (`pluginCore.emitActivity`). `finished`, or `waiting` with
  `aiWaitOrigin === "message"`, marks the window dirty and arms one debounce
  (`REPORT_VIEWER_WINDOW_DESCRIPTIONS_DEBOUNCE_MS`, default 4s). `running`
  cancels it and keeps the window dirty, so the next settle or `idle` re-arms
  it. A permission prompt (`waiting`/`prompt`) and a `quietRestore` never arm,
  and a same-state call never pushes an armed timer back. A **held Stop** (the
  Stop that `applyAgentSignal` holds as `running` while background work is
  pending, `aiSignalHold`) calls the hook with `{ heldStop: true }`, which arms
  the window although it stays `running`; an ordinary `running` edge never
  cancels a held timer, so orchestrator windows get described too. A loop or
  cron re-parks its window on every iteration, so a held Stop describes at most
  once per `loopRefreshMs` (30 min since the last outcome); in between the
  window only stays dirty for its real settle. A Cursor **repeat settle**
  (`{ repeatSettle: true }`) is a later turn finishing while the
  conversation's earlier finish is still surfaced
  (`cursorConversationAlreadySurfaced`: its hot completion item open or its
  work-complete card neither dismissed nor resolved): an unattended auto-turn,
  e.g. a background task waking the agent. It is read BEFORE the finish opens
  its own hot item: a screen-confirmed Stop (`commitPendingAgentDone`) commits
  that item first and passes `surfacedBefore` down through `applyAgentSignal`
  to `setTerminalActivity` (`quietCursorFinish`, the breathe, still reads it
  after). A repeat settle describes only when nothing was described within
  `loopRefreshMs` and no call is queued or in flight; otherwise the window is
  left `floored`, owed only when it goes `idle` (and by a hover), never by a
  restart. A turn the user starts resolves the card first (`cursor-submit` ->
  `resolve "superseded"`), so it always describes, and its description, once
  owed (`dirty`), is never eaten by the floor when an auto-turn starts inside
  the debounce. A held Stop that lands while a
  call is in flight keeps its hold for the rerun. The hook is
  synchronous and O(1) because the `/signal` route must never await. A boot
  restore calls no activity hook, so `stop()` persists the windows still owed a
  description (armed, queued or in flight) and the next boot's `prune()`
  re-arms them.
- **On demand.** Opening the card on an idle, bound Claude/Codex/Cursor window with
  nothing described (`windowDescriptionWanted`) POSTs
  `/api/terminals/:id/describe` once per page, agent session and activity
  state (JSON only, 415 otherwise; it spends quota). Core keeps that route (a
  plugin's routes are literal paths) and calls the plugin's
  `window-descriptions.request` service; with the plugin off it answers
  `disabled`. `request(id)` answers a
  fixed reason (`queued|pending|described|running|not-agent|missing|
  disabled`; one other than `queued`/`pending` also comes as a snake_case
  `code`, 4.5b): `described` only when the transcript's stat key still matches
  the one the newest outcome read (a failure stores its own), so opening the
  card refreshes an out-of-date description and retries a failure only once the
  transcript moved; a held-Stop window is described although it is
  `running`. Windows from before
  the feature get described the first time you look.
- **Native session name.** Until the model has written a headline, the title
  suffix and the "new" card show the agent's own name for the session:
  Claude's `agent-name`/`ai-title` transcript records, Codex's `thread_name`
  in `session_index.jsonl`, or the `title` in a Cursor chat's `meta.json`
  (the placeholder "New Agent" is no name) (`readAgentTitle` in the digest
  module; no model call). `wantName` is sync and only queues: looks run one at a time
  (`pumpNames`), each on a later tick, so the hook never resolves a path. A
  look re-reads only when the source's size or mtime moved, retrying after 5s
  while it grows (doubling to 30s) and every 30s while it sits still, and stops
  once a name is stored or the model has described the session. Names
  are written once by the agent and go stale after a topic shift, so the model
  headline always wins. The describer prompt carries the current headline as a
  `CURRENT HEADLINE:` line and the instructions keep it word for word unless
  the work's focus clearly changed, so the title bar doesn't reshuffle every
  turn.
- **History.** The describer returns `{headline, description, history}`:
  0-4 past-tense fragments of at most 60 characters (`HISTORY_MAX_ITEMS`,
  `HISTORY_ITEM_MAX`), oldest first, on earlier work in the agent session
  that the description no longer covers. A later call in the same agent
  session gets an `<earlier>` block (the previous description and history,
  untrusted like the digest) after the digest; `CURRENT HEADLINE:` stays the
  last line. The instructions keep the items word for word, add the finished
  work as one new item and merge the two oldest past four.
  `normalizeDescription` fails an answer only for a non-array `history`:
  other bad items are dropped, a long one is clamped, a repeat of another
  item, the headline or the description is dropped, and an overshoot keeps
  the newest four. A missing `history` (null) keeps the previous one, as a
  failed call does; a different `sessionId` starts empty. Until the window
  has history, a Claude digest adds `EARLIER IN SESSION`: the newest user
  messages (at most 12) listed in the newest compaction summary in the tail,
  else its primary request. Only a heading shaped like that section's own
  ends the list, numbered lists count, and a labelled group that quotes no
  message (the summarizer's notes) is dropped. The seed is cut first to fit
  the cap and is never in the change keys; Codex and Cursor get none. The
  per-entry key is additive (no file version bump): an older server drops it
  on its next description of that window.
- **Digest** (`window-description-digest.js`). Only bounded async reads of the
  transcript, re-trusted on every job by `trustedAgentTranscriptPath`
  (`agent-resume.js`; same roots as hook capture): the head for the opening ask,
  a 1 MiB tail, and a 64 KiB tail of Codex's `session_index.jsonl`, never
  `history.jsonl`. It is redacted per field, capped at 6,000 characters and
  carries no raw command lines. A stat key and a hashed semantic key skip an
  unchanged transcript without a model call.

  **Cursor** is read from the CLI's plain-JSONL copy of the chat,
  `~/.cursor/projects/<workspace slug>/agent-transcripts/<id>/<id>.jsonl`, and
  the chat's `~/.cursor/chats/<md5(workspace)>/<id>/meta.json` (title, cwd).
  `trustedCursorDescribeFiles` (`agent-resume.js`) finds both from either
  binding form (the chat's `store.db`, or the JSONL itself), then by the meta
  cwd or the terminal's cwd, then by scanning for the chat id, and re-trusts
  each path under `REPORT_VIEWER_CURSOR_CHAT_ROOT`/`_TRANSCRIPT_ROOT` on every
  read. The SQLite `store.db` is **never opened**: even a read-only open
  creates `-wal`/`-shm` files in `~/.cursor`, and the store holds the chat's
  blob key and every tool output. `prompt_history.json` is never read either.
  The JSONL has no per-record times and no tool results: a turn starts at a
  `<user_query>` ask (its `<timestamp>`, 12-hour local time with the UTC
  offset, gives the start). A timestamp-only user record is a background-task
  notice; the CLI delivers a run of them with the next ask, so one starts a
  turn of its own only when an assistant record answers it before any ask.
  Steps come from `tool_use` blocks (Shell descriptions, file basenames,
  `mcp ns/tool`; never arguments, patch bodies or URLs), and the one
  `turn_ended` record (`success|error|aborted`) closes the last turn; without
  one the turn is still running while the app says `running` or `waiting`
  (a killed CLI leaves none and goes `idle`). The file's mtime is the turn's
  end. Reasoning models append their reasoning to the reply after a blank
  line: a GPT-style summary (a bold "-ing" heading, then first-person
  musing) is cut off; Sonnet's free-form reasoning has no marker, so a reply
  is shown from its head and its STATE question may come from that tail.
- **Providers, in order** (`describerChain` in `server/index.js`; flip the
  order there):
  1. Codex (`CODEX_MODEL` or CLI default), low effort, via
     `createCodexStructuredRunner` (`codex-runner.js`'s locked-down
     `codex exec`, on its own pool so a description never makes Ask Slack
     busy). It spawns the native `codex-<platform>-<arch>` binary that
     `nativeCodexPath` finds beside the npm launcher (0.3-1.1s faster; else
     the given path) and reuses a good `codex login status` (any OpenAI login) for
     6 hours while `auth.json` is untouched.
  2. Claude Sonnet through `window-description-claude.js`. Both injections
     are required services: `claude.inferenceGateway` (`{create,
     describeFailure}`: `createClaudeInferenceGateway`) and
     `claude.backgroundLease` (the session service's `leaseForBackground`),
     which the cswap-accounts plugin provides while on (registered first: its
     manifest order, 3.18). The
     lease works without a terminal or an assignment; which account it picks
     and how a 429 holds it are the plugin's (its README). The `claude -p` it runs gets an isolated
     empty config dir, a placeholder token, a dead proxy, an env allowlist,
     `--tools ""` and `--no-session-persistence`. Without either service the
     chain is Codex-only; it never runs a plain `claude -p` on the default
     login, which would write the digest into `~/.claude/projects`.

  A describer that fails to build (e.g. a relative binary path) drops out of
  the chain with a warning instead of throwing (`[window-descriptions] <name>
  describer off:`), so a bad path never fails the plugin's `register`.
  A quota, sign-in or unavailable failure cools that provider down for
  15 minutes. At most two descriptions run at once, one per window, and a
  settle during a call reruns once afterwards.
- **Privacy.** The digest exists only in memory and on the describer's stdin.
  `window-descriptions.json` (0600, debounced; [state-files](state-files.md):
  a newer one is served unwritten, unknown keys kept) holds only the headline, description, history
  (model-written like the description), provider, model, time, the stat key, the hashed semantic key, a fixed error code, the
  `pending` ids of owed windows and each window's native session name
  (`names`, redacted and capped at 80 characters, kept per agent session). It
  never holds a prompt, a digest or a transcript path. The digest's redaction covers known token shapes, any
  `KEY=`/`"key":` whose key ends in a secret word (`DB_PASSWORD=`,
  `"api_key":`), credential URLs and `mysql -p…`; it is a best effort, not a
  guarantee, and Codex (OpenAI) sees Claude and Cursor sessions' digests too
  (Claude, as the fallback, sees Codex and Cursor ones).
- **Wire.** `terminalSummary().agentTitle` is the native session name or
  `null` (absent with the plugin off or for a review terminal; an old server
  sends none, so the FE shows no suffix until a headline exists).
  `terminalSummary().windowDescription`:
  - absent when the plugin is off or for a review terminal (the FE then shows
    no describe button);
  - `null` when there is nothing to show;
  - otherwise `{status: "ready"|"updating"|"failed", headline, description,
    history, provider, generatedAt, error}`, where `history` is always an
    array (`[]` when none; an old server sends none and the FE shows none)
    and `error` is one of `limits|signin|timeout|invalid|unavailable`.

  A description of an earlier agent session in the same window (a different
  `agentResume.sessionId`) is not shown. Closing a window (`onSessionClosed`
  -> the facade's `terminals.onClose`) cancels its work and deletes its entry.
  Boot (`afterTerminalsRestored`, the manifest's `boot` phase) prunes entries
  for terminals that no longer exist (`terminals.ids()`). The plugin's
  `onStop` runs before `cswap-accounts`'s (`stopBefore`), whose service
  stop ends the pool, so an in-flight call is discarded rather than recorded as
  a failure; its `onFlush` writes the store.
- **Plugin and flag.** The `window-descriptions` plugin is off by default
  (D11). `REPORT_VIEWER_WINDOW_DESCRIPTIONS=1` (its `enableAliases`, either
  prefix) or `integrations.windowDescriptions.enabled` in settings.json turns
  it on (the owner's plist carries the line). Its guard keeps
  `windowDescriptionsEnabled`'s old rule: an isolated instance also needs
  `REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX=<binary>`, or it reads `off`
  (`guard: …`), so a `.env.local` line can never spend real quota from a probe
  or worktree boot. For a real dev run, set both in the shell. Off, its client
  never loads: terminals have no describe button, no card and no headline (the
  FE `terminal.describe` service is absent; a window built before the client
  activated gets its button on `plugins:ready`), and the summary has neither
  key.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `plugins/window-descriptions/server/*.js` (`index.js` and the three `window-description*.js`) | `npm run probe:window-descriptions` = `probe-unit.sh window-description window-description-digest window-descriptions-plugin window-description-claude window-description-model` (`-plugin`: the manifest and guard table, `describerChain` Codex-only without a gateway or lease, `register` over a fake ctx) + `probe-window-description-transport` (fake codex end to end: trigger, stdin-only digest, child env, plain shell, no re-describe, quota code, 0600 store across a restart, close, `agentTitle` on the row, `CURRENT HEADLINE` as the last line of a later call with the `<earlier>` block (previous description + history) before it, history in the 0600 store across a restart and on the row, a grown transcript re-described, a held Stop described while running, a Cursor window bound by its Stop hook described from its JSONL while its cold WAL `store.db` and `prompt_history.json` stay unopened, an auto-turn's Stop with the finish still surfaced making no call and the next one after `cursor-submit` making one, no `claude` ever spawned without the cswap services) + `probe-window-description-browser`; then `npm run probe:window-descriptions:native` (`probe-window-description-claude --native`: real `claude` CLI through the real gateway to a loopback provider: isolated config, no egress) | ~40s |
| ↳ `manifest.js` (the flag, guard, boot phase, `stopBefore`), the client entry, or moving code into or out of the plugin (M9) | + `npm run plugins:index` + `scripts/probe-plugins-all.sh window-descriptions plugins-off --only window-descriptions` + `probe-plugin-registry` + `probe-plugin-layering` + `probe-fe-layering` + `probe-config-env` + `probe-restart-preflight` + `probe-agent-docs` | + ~1 min |
| ↳ the `onAgentActivity` hook in `agent-activity.js` (incl. the held-Stop call in `applyAgentSignal` and the `surfacedBefore` pass-through from `commitPendingAgentDone`), the plugin's `register` hooks (`terminals.onActivity`/`summaryFields`/`onClose`, the `afterTerminalsRestored` prune, `onStop`/`onFlush`) and their core ends in `server.js` (`pluginCore.emitActivity`/`emitClose`, the `claude.*` services, the `/describe` route) | + the `agent-activity-lib.js` row in [agents.md](agents.md#verification-gates) + `npm run probe:pr-reviews` (review terminals stay out) + `scripts/probe-all.sh shutdown-fast` | + ~34s + ~2 min + ~1 min |
| ↳ `codex-runner.js` (`createCodexStructuredRunner`, `nativeCodexPath`) | its row in [agents.md](agents.md#verification-gates) | see there |
| `plugins/window-descriptions/client/*.js`, its `styles.css`, `shared/window-description-model.js`, the describe button (the `terminal.describe` service, `attachWindowDescriptions`) or the title row (`.terminal-title-row`/`.terminal-title-desc`) in `public/js/terminals.js` | `npm run gate:fe` (smoke E1c: the plugin off, no button, keys, headline or card) + `probe-window-description-model` (pure; unit tier) + `probe-window-description-browser` (headless, the plugin on; the `plugins:ready` retrofit, title suffix, rename, narrow headers, the card's Earlier list and its clock tick; `--shots <dir>` saves each card state and the headers) + the `js/terminals.js` row in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) | ~1s + ~8s |
