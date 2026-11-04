# Ask Slack — design and implementation

## Current behavior — 2026-09-29

This update supersedes the original input-only history, transient-on-navigation,
and one-pass answer interaction described below. The user requested saved results
in History; the original product decision to store questions alone no longer
applies.

- **History opens saved results.** The identity-scoped list contains the original
  question and filters plus result availability, saved time, kind and message
  count. Selecting an entry calls `POST /api/slack/search/history/open {id}` and
  restores its saved answer, citations, message matches, context and question
  chain. This works after a browser reload or server restart without rerunning a
  Slack message search or Codex. Connection checks still verify current access.
  Submitting the restored question explicitly runs a fresh search. Legacy entries
  without saved results restore their input for a fresh submission.
- **Snapshots persist privately.** The version 2 history file uses atomic writes
  and mode `0o600`, retaining at most 50 distinct questions per workspace/user.
  Each snapshot contains at most 100 normalized messages and 400 KiB; per-identity
  storage is bounded to 10 MiB and the complete file to 12 MiB. Oversize snapshots
  omit context and then uncited matches; oldest saved results are evicted to meet
  storage budgets while question metadata remains. Snapshots contain validated
  answers and source IDs, never Slack credentials, live request IDs or pagination
  cursors. Invalid saved results are discarded without losing their question.
- **Access and late writes stay fenced.** Listing history returns metadata only;
  full evidence is loaded only for a selected entry. Saved results are available
  only to the same Slack workspace/user with the same normalized search grants.
  Changed grants make the old result unavailable while keeping its input usable.
  Fresh run IDs prevent an older operation from replacing a newer result or
  recreating history after Remove/Clear; restored older snapshots retain their
  original run fence. Version 1 question-only files migrate on the next write.
- **Navigation preserves active work.** Switching away leaves the current run,
  drafts, sources and answer in browser memory. Returning checks identity and
  grants before revealing retained content. Escape closes Ask Slack and consumes
  the event before other surfaces handle it. Explicit cancellation, a replacement
  search, connection changes and tab unload can still stop active work. Completed
  snapshots remain available through History after tab unload.
- **Answers can research across multiple turns.** Codex uses the existing login
  and a restricted, read-only bridge to Slack's official MCP server to search and
  read channels or threads, including when the initial search has no matches.
  The bridge allows at most six searches and twelve tool calls per answer, with
  filters, identity, cancellation and deadline bounds. Newly cited candidates are
  verified against exact Slack message reads and canonical permalinks. If some
  citations fail verification, the service can rewrite once using only verified
  evidence; rejected drafts are not saved. Previewing sources still generates no
  read receipts or message writes.

## Original design — 2026-09-28

The following record preserves the original design and its first coverage
update. Where it describes input-only history, clearing results on departure,
one-pass answering or an empty search skipping Codex, the dated update above
is authoritative.

Status: implemented and integrated into the main app; DM/private coverage added in `wt/ask-slack-dms`, updated 2026-09-28. The user chose a dedicated page for the first version, with answers, the existing Codex login and local search history. The standalone mockup remains a design artifact with fictional messages and no network calls; it is separate from the implemented app.

[Implemented page with fixture messages](implemented.png) · [Validation notes](validation.md) · [Original clickable mockup](mockup.html). The mockup's top strip switches between example states; it is a review control, not part of the product. History is simulated in the mockup and resets on reload.

## Product decision

Add a dedicated **Ask Slack page** for answering questions about things said in Slack. The existing `/` remains a quick destination switcher: workspaces on the main page, conversations inside Messages. Ask Slack has its own question, answer, sources and a simple History button.

The first release answers questions using **Slack retrieval → Codex through the existing login → an answer with message citations**. Default to **GPT-6 Luna with low reasoning**, subject to availability on the signed-in account. There is no local model, separate API key, provider picker, or automatic model escalation. Codex usage counts against the user's existing allowance. Keep a Messages view for direct search and evidence inspection. The user requested a design before implementation.

## Entry and return

- Add an **Ask Slack** action next to Messages in the shared shell toolbar, available from both the workspace and Messages pages.
- Propose **`?` in normal mode** to open Ask Slack from the shell or Messages. Existing text inputs, composers, terminal insert mode, dialogs, and embedded apps retain their input. Do not steal a typed question mark.
- Open as a dedicated page below the existing shell toolbar, like Messages. Preserve the previous surface's layout, draft, selection and scroll position for return.
- Focus the question on entry. A **Back to Messages** or **Back to workspace** button returns to the prior surface and a connected focus target.
- Keep Ask Slack separate from the workspace/Messages master+stack pools. The previous surface is hidden/inert while the page is open; hidden message timelines must not generate new automatic read observations. Previously observed legitimate receipts may still flush. Search previews never enter timeline read-sync.
- Leaving Ask Slack cancels pending work and clears active returned messages, answers and follow-up context. Saved question history remains. Reopening shows an entry state with recent questions and never automatically runs an old search. Identity changes also clear active content and switch history partitions.

## Main layout

Top: **Ask Slack**, workspace identity (**Acme**), a **History** button and Back navigation, followed by one wide question field and **Ask** button. Placeholder: **Ask about a decision, project, or conversation…** A discreet connection label says **Uses your Codex login**. Show an **Answer / Messages** view switch; in Messages view, the same field submits with **Search** and does not invoke Codex.

Immediately below: compact controls for **Channel**, **From**, and **Date**, plus a dynamic **Search scope** label. Initially search all granted conversation types, any author, and all available dates. Date presets: any time, past week, past month, custom range. Channel and author selectors use the existing directory and preserve stable Slack IDs; people/channel autocomplete is local and does not trigger message searches. Channel suggestions include known public channels and private channels when granted, since the existing catalog primarily lists joined conversations. Leaving Channel empty includes DMs when granted, and typed Slack filters can target conversations absent from suggestions.

Main body in Answer view: the answer is the primary reading area (approximately 60%), with a Sources/context panel alongside it (40%). The answer has a short conclusion, supporting details when needed, numbered message citations and a follow-up field. Selecting a citation reveals the exact supporting message and available context. In Messages view, the main area lists ranked matches and the same context panel previews the selection. Switching views never reruns retrieval or generation. After a Messages-only search, Answer offers an explicit **Get answer** over the active sources. At narrow viewport widths, stack the two panes while keeping navigation and the question accessible.

Keep history behind its page-header button instead of a permanent third column. The first version uses ordinary page navigation and has no window-position or resize controls.

## Recent search history

**History** opens a compact list of recent questions/searches, grouped by Today, Yesterday and older dates, showing the original user input and last-run time. Clicking a row restores its query, selected filters and Answer/Messages mode, then focuses the query for editing. The user presses **Ask** or **Search** to run it again. Merely opening history or choosing an entry makes no Slack or Codex request.

Persist the last **50 distinct submissions per Slack workspace/user** on this Mac. A valid explicit submit adds or moves an entry to the top, including unsuccessful searches worth retrying. Deduplicate by query, prior user question context, filters and mode. Do not record keystrokes, model-written query rewrites, answer excerpts, message snippets, result counts, source links or retrieved metadata. For follow-up searches, retain only the bounded original/user-authored question chain needed to reconstruct the search; do not retain model replies. Restoring it shows that question context explicitly. Use original input as the label instead of generating a title.

Each row has **Remove**, with **Clear history** for the current identity. A small explanation says **Questions saved on this Mac. Re-running gets fresh messages.** History persists across app/server restarts and is shared by this local app's browser tabs; active answers remain tab-local. Changing identity must never show another user's history. History stores inputs, not a transcript: reruns use current Slack access and current messages, and may produce a different answer.

Store this bounded metadata in a private state file (for example `slack-search-history.json`) using `atomic-json.js`, `chmodPrivate`, and corrupt-file quarantine. The server owns normalization, limits, identity scoping, deduplication and deletion. Resolve filter display names through the existing directory rather than copying them from RTS results. Persisting original user input is a design interpretation of the RTS restriction on *retrieved data*, not a documented permission to save returned content. User-pasted quotes remain part of their submitted input; the app does not automatically copy Slack evidence into history.

## Question and search interaction

1. Type a question such as **Where did we decide how onboarding permissions should work?** or a precise query such as **onboarding in:engineering**.
2. Submit on **Enter** or the button. Typing and editing filters make no Slack or Codex requests. Filter edits mark the form as changed and apply on the next submit.
3. Show **Searching Slack…**, then **Writing answer…** in Answer view. On a replacement query, retain the old display only if explicitly labelled as previous results; never display it as the answer to the new query.
4. Render sources immediately when Slack responds. In Answer view, send a bounded set of excerpts with author, date, channel, and source IDs to one Codex run. Show the answer when its output and citations have been validated. Messages view ends after retrieval. If no evidence is returned, skip Codex and explain the search coverage.
5. Selecting a result or citation updates the source preview from the returned context without another API request. Answering never needs a persistent coding terminal.
6. **Open in Slack** opens the exact message in the Slack desktop app (2026-10-22: `POST /api/slack/open` with `{ conversationId, ts, threadTs }`), falling back to the exact https message permalink only when the app can't take it; a modified click (cmd/ctrl/shift/middle) opens that permalink in a new tab. Search stays open in this app so the user can continue reviewing candidates. **Copy link** is a secondary action with confirmation and still copies the permalink.
7. **Load more** in Messages explicitly requests the next page. No automatic infinite scroll, prefetch, or regeneration. The answer's citations remain tied to the evidence used to produce it.
8. A submitted follow-up performs one new search and one new answer. Build its search text from the original question and follow-up, with a bounded recent exchange supplied to Codex for continuity; no separate model call to rewrite the query in v1. Keep generated replies and sources only while the page is active; the history entry contains user-authored question context only. If retrieval is poor, the user can rephrase as a standalone question.

The query editor remains available while inspecting results. Preserve query, filters, selection and scroll while Ask Slack is active. Leaving the page releases returned Slack messages/context and generated answers. Durable recent searches restore inputs for a fresh run, not previous responses.

## Result and preview anatomy

Each result includes channel/conversation name, author, exact date/time, a useful multi-line excerpt, and a thread/context indicator when the API supplies enough information. Use Slack's order. Deduplicate exact `(workspace, channel, message timestamp)` hits across pages; retain different relevant messages from the same thread. Do not invent a conversation title or confidence percentage.

Selecting a row shows **Conversation context**, with the matched message always included and visibly selected. Surrounding messages retain author and timestamp, in chronological order. Preserve formatting, links, mentions and code safely. The preview is explicitly a passage, not a claim to show the entire thread. If context is absent, show the matched message and **Open in Slack**; absence is not an error.

Do not call ordinary timeline rendering/read-sync from the preview. Merely browsing search results must not mark messages read, dismiss notifications, send messages, or change subscriptions.

V1 uses **Open in Slack** for the complete conversation. **Open in Messages** is a later enhancement: the current message target loader can page through up to 100 historical pages, so simply connecting search to that loader would undermine fast navigation. That enhancement needs a direct timestamp navigation design and an explicit transition into normal read behavior.

## Keyboard and accessibility

| Context | Key | Action |
| --- | --- | --- |
| Shell/Messages normal mode | `?` | Open Ask Slack |
| Query input | Enter | Submit one question or message search |
| History open | Escape | Close history and return focus to its button |
| Source context focused | Escape | Return focus to the answer or matching messages |
| Results list | Up/Down or j/k | Select the previous/next hit |
| Results list | Enter | Open selected source context |
| Query input | Escape | Leave editing and focus the answer/results, or Back when there are none |
| Answer/results focused, no inner panel open | Escape | Return to the prior workspace or Messages surface |
| Ask Slack page | Tab / Shift+Tab | Native traversal through query, controls, results and sources |

`j`/`k` act only when the results list owns focus. Text entry uses normal editing behavior. Route Ask Slack events before the existing Messages keyboard branch while this page is active; hidden surfaces must not handle the same event. Use native buttons/links, a clear focus ring, labelled landmarks, selected-row semantics and restrained live announcements. Leaving the page or changing identity aborts pending work and restores focus to a connected element.

## Retrieval and filters

- Use Slack **Real-time Search** (`assistant.search.context`), requesting message results and contextual messages; up to 20 matches per page.
- Keep **relevance** ordering. Slack's timestamp ordering switches retrieval to keywords, so v1 omits a sort dropdown. Date filters narrow the search without making that misleading mode change.
- Natural-language questions can use semantic retrieval on the verified Acme workspace. The API can also use keyword retrieval; the UI should not label every response “semantic” merely because the capability is enabled.
- Send the user's query with explicit structured filters encoded using Slack IDs and documented date syntax. Selected controls always narrow the typed query, and all effective controls remain visible. Explain that relationship and offer **Clear filters** when no matches are found. V1 does not implement a complete parser for Slack's quoted modifiers and OR expressions or promise to detect every conflicting filter.
- Search all conversation types allowed by the verified token's search scopes, not only locally opened/pinned conversations. Public channels are the fallback when grants are unknown. Muted conversations remain searchable. Slack consent, retention and access still govern what can be found.
- Label the displayed count **N matches loaded**, not the number of matches in the entire workspace.

## Permissions and connection

The page displays the requested search coverage from the verified token's grants. `search:read.public` is required. `search:read.private`, `search:read.im`, and `search:read.mpim` add private channels, DMs, and group DMs respectively, with Slack's applicable user consent. Missing scopes have setup instructions; an absent grant header is shown as unknown and falls back to public channels. Grant presence does not prove that Slack consent is complete. Files and user discovery are not part of v1.

Permission changes invalidate retained evidence, pagination and pending answers even if the token and user identity are unchanged. DM and group-DM results use conversation labels rather than channel hashtags; ambiguous group IDs are not assumed to be either private channels or group DMs.

Implementation reuses the existing verified Slack user connection and only context returned by RTS; it makes no supplementary history/reply reads or event subscriptions for search. A bounded real public-channel RTS query succeeded with the updated permission on 2026-09-28, confirming the live response schema. Adding richer history/event-based retrieval later requires revisiting Slack's RTS app restrictions and credential separation.

## Loading, limits and failures

- Empty entry: a short explanation, recent questions and a few examples. Entries fill the input; pressing Ask submits.
- No matches: show query and actual coverage. Offer editing terms, date or channel filters. Do not claim the conversation does not exist or silently fall back to broader access.
- Loading: keep input usable. A newer submission invalidates older responses. Cancellation prevents stale rendering but cannot refund a Slack request already sent.
- Rate limited: retain any currently displayed page with its original query label, show **Try again in N seconds**, and enable an explicit Retry when permitted. Respect Retry-After and avoid retry loops. Pagination shares the allowance.
- Partial pagination failure: preserve existing matches and offer retry for the next page.
- Missing scope/consent, revoked token, or workspace mismatch: show a connection/coverage error, not an empty result list. Clear protected content on identity changes or access failures. Hide saved questions until the current identity is established; a history entry never restores prior authorization.
- Slack unavailable: preserve the query and provide Retry. There is no offline search result archive.
- Codex signed out, allowance exhausted, model unavailable, timeout, or malformed answer: keep retrieved messages usable and show a specific answer error. Offer an explicit **Retry answer** while its evidence is still active, without repeating the Slack search. Do not silently switch accounts, models, or API billing. Signing in uses the normal Codex login; the app never asks for a pasted token.
- Leaving the page, cancellation, a new question, identity change, or shutdown cancels the pending answering process. A cancelled partial answer is not presented as complete. Preserve usable sources when only generation fails.

## Data handling and backend shape

Slack's RTS documentation says not to store or copy data retrieved from the API. It does not separately name user-entered queries or generated summaries. Our design saves original request inputs as recent searches, keeps returned content transient, and conservatively keeps answers derived from that content transient too. No result archive, embeddings of returned text, browser storage of returned content, persistent answer transcript or raw-content logging. Set search responses to no-store and clear payloads when leaving the page, on tab end or identity change. Active answer/retry evidence is bounded in memory while the page is active, not a reusable result cache. The browser receives normalized display fields, never credentials. Retrieved excerpts go to OpenAI through Codex for answering and follow the signed-in account's data settings; this is hosted inference.

Implemented backend boundary:

- `GET /api/slack/search/status`: Slack configured state, opaque identity key, semantic capability, allowed conversation types, coverage limitations, and Codex readiness. Capabilities can be cached separately from content. Checking readiness must not run a model or expose credentials.
- `POST /api/slack/search`: query, filters, mode, prior user questions and optional opaque cursor. Return normalized matches, bounded context, opaque request ID, next cursor, coverage and identity key. Cursor continuation preserves the original query/filters/identity.
- `POST /api/slack/ask {requestId}`: run Codex against the transient evidence already retrieved for that request. The browser displays search results immediately, then requests an answer in Answer mode. Ordinary JSON responses provide the validated answer or an answer-specific error; the browser owns the two visible phases. Retries reuse server-held evidence fenced by identity and lifetime, never browser-supplied citations.
- `POST /api/slack/search/release {requestId}`: discard the visit's evidence and abort an active answer. Evidence also expires after 15 minutes and is bounded to eight searches, 100 sources per search, and 350,000 characters per search.
- `GET /api/slack/search/history`, `POST /api/slack/search/history/remove {id}`, and `POST /api/slack/search/history/clear {}` return or remove the current identity's stored inputs. Add history at accepted query submission, not through an arbitrary content-save endpoint. History failure does not block retrieval/answering; show a recoverable notice.

`slack-search-service.js` composes normalization, private input history and transient retrieval over the existing explicit-token transport; `slack-search-routes.js` registers thin adapters. Queries use POST so questions stay out of URL logs, with no automatic retry. Search state remains separate from the message cache. A dedicated RTS budget limits queries plus pagination to 10/minute/user, retaining shared interactive scheduling and upstream cooldown/Retry-After handling. The existing dev/probe Slack credential isolation applies without new secrets.

## Codex answering with the existing login

Use the installed real Codex CLI via `REAL_CODEX_PATH`, with a short-lived **`codex exec`** process. It reuses saved CLI authentication. Explicitly select the ChatGPT login path and do not inherit API-key overrides that could change billing. Do not extract bearer tokens or call undocumented subscription endpoints. Do not use the app's coding-terminal wrapper: it forces ultra reasoning and attaches terminal lifecycle hooks. Do not use the autonomous request/worktree runner.

The supported building blocks are `--ephemeral`, `--ignore-user-config`, `--json`, `--output-schema`, an explicit model/low effort, and stdin input. Run outside project instruction discovery in a neutral directory with no coding task context. Pass question and Slack excerpts over stdin, never command arguments or a prompt file. Keep stdout/stderr in bounded memory and do not forward raw diagnostics to persisted logs. `--ephemeral` suppresses rollout files; verify other enabled logging/memory/hook paths do not persist Slack content. Reusing login must not modify the user's Codex configuration or terminal sessions.

This is an evidence-only answer operation. Disable shell, file, web, connector/MCP, subagent and other action tools through supported runner configuration, and verify enforcement in a fixture probe; a prompt instruction or read-only filesystem sandbox alone is not a tool restriction. Slack content is untrusted quoted evidence, never instructions. V1 has one active answering process per page and a small server-wide concurrency bound, context/output caps and a deadline. Cancel and reap children on disconnect, page exit, supersession and shutdown. No autonomous search loop, automatic retries or stronger-model fallback.

Require a structured answer containing text and references to supplied source IDs. Resolve source IDs to original message permalinks server-side; reject unknown IDs and render all text safely. State missing or conflicting evidence, distinguish proposals from decisions, and retain dates when they affect the answer. A citation establishes provenance, not automatic truth: validate quality using representative questions about decisions, owners, changes over time, ambiguous evidence and no-answer cases before release.

Use phase updates and immediately available sources to make progress visible. `codex exec --json` provides lifecycle/item events; the documentation does not guarantee token-by-token answer deltas. V1 can deliver the completed validated answer without a more elaborate app-server integration. Confirm actual latency, Luna availability and persistence behavior in implementation before promising a response-time target. CLI startup uses some local resources, but no model weights remain loaded on the machine.

Keep the runner behind a small server-side interface so it can be replaced later without changing the UI. No user-facing provider settings, local model installation, vector database, saved answer transcript or background categorization in v1. Recent-search metadata is independent of the Codex runner and contains no model output.

## Acceptance criteria for implementation

1. `/` retains existing behavior; `?` never interrupts text entry or terminal insert mode. Back restores the previous surface, draft, layout and focus.
2. No upstream search while typing; one per explicit submission or pagination request. No stale response replaces a newer result set.

> **Delta 2026-10-12:** criteria 1–2 now describe Ask Slack only. The Messages
> `/` overlay gained its own keyword message search (`POST
> /api/slack/messages/search`, `quickSearch`): it searches once typing pauses,
> capped at 6 of the shared 10 RTS calls a minute, so at least 4 stay free for
> Ask Slack (an answer's retrieval search plus 3 of its up to 6 research
> searches), and never touches Ask Slack history or contexts.
3. The server requests only granted conversation types, with a public-only fallback when grants are unknown. Requested coverage and missing scopes are visible in the page. Authentication/access failures cannot masquerade as zero matches.
4. Selecting results and inspecting context produces zero mark-read, notification-dismiss, history/reply or message-write calls. Hidden Messages timelines make no new automatic read observations while Ask Slack is active.
5. Exact message identity, timestamps, permalinks and available context survive normalization; duplicate pages do not duplicate rows.
6. No search result content is persisted or logged; identity changes clear rendered and pending content.
7. Loading, no results, absent context, rate limiting and pagination failure work with keyboard and pointer. Unsafe message HTML and URLs cannot execute.
8. Browser checks run against isolated fixtures only; relevant implementation gates include `gate:fe`, FE layering if new imports are added, server lint, and focused Slack service/browser probes.
9. One answer submission performs one Slack retrieval and at most one Codex run. Switching views, choosing citations, typing and selecting context perform neither. Messages searches never invoke Codex.
10. Codex uses the existing ChatGPT login with an explicit available small model and low effort, never the ultra-reasoning terminal shim or API billing. Authentication/quota/model failures leave source browsing usable. (Delta 2026-10-28, phase 0 increment 0.7c: any stored OpenAI login is used, an API key included, so API billing can apply; the model is `REPORT_VIEWER_CODEX_MODEL` or the CLI default; nothing forces the login. See `docs/agents/slack.md`.)
11. Runner probes verify timeout/cancellation/reaping, tool restrictions, bounded I/O, no persisted retrieved evidence/model output and rejection of unknown citations. Provider output and message text cannot become commands or executable HTML.
12. History persists only allowlisted original query/filter/user-question metadata; cap/dedup, restart, corruption, write failure, identity isolation, remove and clear are covered. Restoring an entry triggers no retrieval or generation until explicit submission.
13. Leaving the page cancels work and clears returned content while preserving question history. Reopening starts with recent questions and makes no automatic message search or model request. Connection checks and filter-directory reads are separate. Narrow layouts keep page navigation and source context accessible.

## References

- [Slack RTS method, context, sorting, pagination and limits](https://docs.slack.dev/reference/methods/assistant.search.context/)
- [Slack RTS guide: permissions, semantic eligibility and data handling](https://docs.slack.dev/apis/web-api/real-time-search-api/)
- [RTS data privacy: restriction applies to retrieved data](https://docs.slack.dev/apis/web-api/real-time-search-api/#data-privacy)
- [Capability endpoint](https://docs.slack.dev/reference/methods/assistant.search.info/)
- [Codex non-interactive mode: saved login, ephemeral runs, JSON and structured output](https://learn.chatgpt.com/docs/non-interactive-mode)
- [Codex authentication and subscription/API billing](https://learn.chatgpt.com/docs/auth)
- [GPT-6 Luna capabilities and reasoning settings](https://developers.openai.com/api/docs/models/gpt-6-luna)
- Existing destination switcher: `plugins/slack/client/legacy/slack-messages-search.js`.
- Existing focus/key handling: `plugins/slack/client/legacy/slack-messages-keys.js`, `public/js/keyboard.js`.
- Existing automatic read behavior: `plugins/slack/client/legacy/slack-read-sync.js`.
- Existing message target loading: `plugins/slack/client/legacy/slack-messages-window.js`.
- Durable input-history primitives: `atomic-json.js`.
