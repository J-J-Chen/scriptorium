# Ask Slack implementation validation

## Validation update — 2026-09-29

The current implementation adds saved answers and message results to History,
superseding the original input-only checks below. History lists metadata, while
`POST /api/slack/search/history/open {id}` restores a bounded saved snapshot after
verifying identity and grants. Opening a saved result makes no message search or
model request, including after server restart; legacy question-only entries
restore editable input. Navigation retention, Escape consumption, multi-turn
research and verified-citation recovery were implemented before this history
change; the original departure/one-pass statements below describe the earlier
version.

Current focused validation:

- `node scripts/probe-slack-search-history.mjs`: **10 checks passed**, covering
  private atomic persistence/restart, version 1 migration, metadata-only lists,
  identity isolation, citation validation, Unicode byte limits, oldest-result
  eviction, run fencing, Remove/Clear, corrupt-result fallback and failed-write
  rollback. Snapshots are limited to 400 KiB/100 messages, with 50 questions per
  identity, a 10 MiB per-identity budget and a 12 MiB file budget.
- `probe-slack-search` (`scripts/run-probe.sh`; in `plugins/slack/probes/` since 3.19): **43 grouped checks passed**, including
  saved results, service identity/access boundaries, and save-warning retention.
- `node scripts/probe-slack-search-transport.mjs`: **33 checks passed**, including
  the history-open HTTP route with fixture Slack data.
- `npm run lint:server`: passed with zero errors and existing repository warnings.
- `node scripts/probe-slack-search-browser.mjs`: passed, including saved answers
  and sources after a full page reload without retrieval/generation, follow-ups,
  message-only snapshots, unavailable results, and delayed restore responses
  across navigation, supersession and identity changes.
- `npm run probe:slack`: full suite passed, including existing Messages and
  upstream read-sync behavior.
- `npm run gate:fe`: passed, including **169/169 smoke checks**.

All servers and browser checks used isolated fixtures. No live Slack content
was used in the new persistence tests; the live app was not driven for testing.

## Original validation — 2026-09-28

The following observations and results apply to the original release and its
same-day DM/private update. Input-only history, transient-on-navigation results
and one-pass answering have since been superseded as described above and in the
[current design update](design.md#current-behavior--2026-09-29).

Implemented on 2026-09-28 in `wt/ask-slack`, based on `main` at `31fdf7a`.
The live app on port 3777 and the root `main` checkout were not used for testing.

[Implemented page](implemented.png) uses fictional Slack messages in an isolated
browser fixture. The screenshot is generated only when explicitly requested;
ordinary regression runs do not change tracked artifacts.

## Behavior checked

- Search and pagination use Slack RTS with public-channel message coverage, the
  shared interactive transport, and a shared 10/minute/user budget. Questions go
  in POST bodies. Pages remain bound to their query, filters, token and identity.
- Answers use only active retrieved evidence, validate citations, and can retry
  without another Slack search. Empty results skip the model. Cancellation,
  identity changes, page departure, expiry and shutdown discard active work.
- History saves only the original question, filters, mode and bounded prior
  user questions. It is private, atomic, capped at 50 per identity, survives
  restart, and supports removal/clear. Restoring a question never submits it;
  a late history refresh cannot restore rows after removal or clearing.
- The page preserves the previous layout and Messages draft, renders untrusted
  text safely, and never calls mark-read, message writes or history/reply reads
  to preview sources. Search evidence and generated answers do not enter the
  app's durable state or logs.
- A Messages verification refresh completing behind Ask keeps the covered
  timeline inert. The read gate separately checks Ask's visibility, and Back
  restores the current verification state instead of a stale inert snapshot.

## Integration observations

A single bounded real Slack RTS query succeeded with the updated
`search:read.public` permission and confirmed the response shape. Only response
metadata was printed; returned message content was neither printed nor saved.

The installed Codex CLI (0.158.0) produced a valid cited answer using the existing
ChatGPT login, `gpt-6-luna`, and low reasoning. One synthetic test completed in
4.375 seconds; this is an observation, not a latency guarantee. No real Slack
content was used in that model test.

The installed-CLI loopback test verified an empty action-tool catalog and the
explicit model/reasoning settings. For the live synthetic test, checks found no
ephemeral thread, turn or thread-history record, no rollout file, and no evidence
marker in Codex logs or temporary runtime files. The runner retains the existing
metadata database: assigning a fresh database made Codex rebuild prior session
metadata before answering. User authentication and configuration are unchanged.

## Regression commands

The full Slack suite passed, covering existing Slack behavior and the new
service, transport and browser probes. The frontend gate passed all 169 smoke
checks; the existing Messages browser probe passed all 262 checks again after
the visibility fix. The Codex runner passed 33 fixture checks and 39 checks with
the installed CLI. Server lint has zero errors; existing repository warnings
remain.

Commands used:

```sh
npm run probe:slack
npm run gate:fe
npm run lint:server
node scripts/probe-fe-layering.mjs
node scripts/probe-codex-slack-answer.mjs --real-cli
node scripts/probe-env-example.mjs
node scripts/probe-doc-banners.mjs
git diff --check
```

The default Codex probe uses a fake CLI. `--real-cli` adds an installed-CLI check
against a local fixture provider; it does not send a model request to OpenAI.
The separately described live synthetic test was a one-time integration check.

The initial version covered public channels. Answers and source messages last
only for the active page visit; history is a list of inputs for fresh searches.

## DM/private coverage update — 2026-09-28

Implemented in `wt/ask-slack-dms`. The server derives search coverage from
the connected user token's verified OAuth grants. DMs, group DMs, and private
channels are requested only when the corresponding search scopes are granted;
unknown grant metadata retains public-only behavior. Missing the required
public search grant disables retrieval with setup guidance. Slack remains
responsible for private-data consent and access to individual conversations.

Conversation IDs and labels survive normalization and reach the answer model.
Ambiguous group IDs are not assumed to identify either a group DM or a private
channel. Changes to grants invalidate retained results, cursors, cached answers
and pending work even when the token and identity stay the same. Private message
content follows the same transient handling as public search evidence.

The search service probe passes 20 grouped checks, including scope combinations,
normalization and permission changes. The real-server transport probe passes
27 checks with fixture Slack grants/results, and the browser fixture covers
coverage/setup text, private-channel suggestions and DM/group labels. The fake
Codex runner passes 34 checks, including conversation metadata in its prompt.
Existing Messages checks pass (239 server, 270 browser), and upstream read-sync
passes 28 checks. All Slack probes passed across the initial run and its resumed
selection: the first run stopped on a transient connection reset in the WAKE
route probe, which passed on rerun without changes. The frontend gate passes
all 169 smoke checks; server lint has zero errors.

With only `search:read.public` granted, search reads public channels.
No live DM retrieval or consent claim was made. Add `search:read.im` and
`search:read.mpim` under User Token Scopes (optionally `search:read.private`),
reauthorize/reconnect, and complete Slack's in-client consent to use the expanded
coverage. This update does not change query planning or answer retrieval depth.
