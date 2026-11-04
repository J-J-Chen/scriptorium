# Integrations — Linear, Notion, WhatsApp, WeChat, usage widgets — agent guide

This doc covers the external integrations that are not Slack: the linear
plugin, opening Notion links in the desktop app, the WhatsApp unread chip's read-only
reader, the WeChat Dock-badge chip (the whatsapp and wechat plugins) and the usage widget's data sources (Claude,
Codex, Cursor). Hard rules, the worktree/git workflow and the shared gate rows:
[root CLAUDE.md](../../CLAUDE.md).

## Linear

The linear plugin (`plugins/linear/`, 3.11): `server/index.js` `register(ctx)` holds the `/api/linear` routes, caches,
connector (`server/connector.js`), WAKE reader and ticket provider, and
provides `linear.core` (core's toggle, Disconnect purge, seed);
`client/index.js` renders `client/markup.js` at `index.html`'s slots, loads the
legacy FE (`client/legacy/`; 4.28b) and registers `z`/`a`, the nav group, the
`linear` opener and the ⚙️ tickets field (its markup stays in `index.html`).
Its row is `liveSetting`; the desktop open is its `desktopOpen` feature.

- `server/linear-api.js` — ONE Linear GraphQL transport for every server caller:
  `LINEAR_GRAPHQL_URL`, `linearToken(env)`, `linearGraphql(query, vars, {
  token, timeoutMs, retries, resilient, fetchImpl, url }) → { ok, status, payload,
  error }`. Both take the key explicitly (2.6a; no `process.env` default):
  `env` is required and `opts.token` must be a string (`""` = not configured,
  no fetch). `server/index.js` wraps them: `linearToken()` reads `credentialEnv`, and
  its `linearGraphql` fills the stored key only when `opts.token` is undefined
  ([secrets](secrets.md)) and `url` when a caller passes none: `LINEAR_GRAPHQL_URL`, or
  the probe seam `SCRIPTORIUM_LINEAR_API_URL` (2.6b; row `linear.apiUrl`): its
  `parse` admits only a loopback http(s) URL without userinfo, so a stray
  value never sends the key off the machine. Reads ride `http-resilient`; the two MUTATIONS
  (`notificationUpdate`,
  `commentCreate`) pass `resilient:false` (a retried write can double-post), as
  do `linear-reactions.js`'s `reactionCreate`/`reactionDelete`.
  Gate: `probe-linear-api` (unit tier).
- `server/linear-reactions.js` — the server half of emoji reactions on Linear tickets
  and comments (Plan + Inbox), with Linear injected (`graphql` = `linearGraphql`'s
  signature, `fetchImpl` = fetch): `changeLinearReaction` reads the target first
  (add is a no-op when you already reacted, remove deletes only YOUR reaction
  ids; a comment must belong to the ticket by issue UUID, since `issue(id:)` also
  resolves previous identifiers; Linear's "Entity not found" answers 404), then
  writes with `resilient:false` and a create id minted here, so a write is never
  re-issued or doubled; `createLinearEmojiNames` is the stale-while-revalidate
  workspace-emoji list (only a cold cache waits, bounded; `fresh:false` after a
  failed read, which keeps the last good list); `fetchLinearEmojiImage` sends
  the API key ONLY to `https://uploads.linear.app` (default port, no
  credentials), refuses redirects and non-raster types, and caps the body while
  it streams (1 MiB).

  Routes: `POST /api/linear/plan/issue/:id/
  reaction`, `GET /api/linear/emojis` (`{fresh, emojis}`), `GET /api/linear/
  emoji/:name` (only names from Linear's list; cached 1h, 64 entries, nosniff +
  `default-src 'none'`). Test seam (`REPORT_VIEWER_LINEAR_PLAN_TEST`): `_test/set`,
  `_test/reactions`, `_test/stats` (`probe-linear-inbox` drives them). The FE is `client/legacy/linear-issue-reactions.js` (see
  [public/js/CLAUDE.md](../../public/js/CLAUDE.md)).
  Gate: `probe-linear-reactions` (pure; unit tier) + `npm run
  probe:linear-inbox` + `npm run probe:linear-reactions`.
- `POST /api/linear/open` (`postJson`) — opens a linear.app URL in the Linear
  DESKTOP app: JSON-only (415), a strict `https://linear.app/…` URL (400
  otherwise), then the platform adapter's `PLATFORM.openApp("linear://<path>",
  {app: "Linear"})` (`open`, no shell; [platform.md](platform.md)). The real
  `open` runs only with `desktopOpen` on: `SCRIPTORIUM_LINEAR_DESKTOP_OPEN=1`
  (`REPORT_VIEWER_` too; the owner's plist sets it) or its settings row, on
  macOS, on the primary (its guard, as Slack's rule and the notion plugin's
  below: no isolated arm). On, `openApp` answers `{ok:false, reason:"app-missing"}` at
  once, with no spawn, when Linear.app is not installed (caps and a re-stat
  find none). Off, it answers 200 `{ok:false, reason:"off"}`. On either, the FE's
  one opener, `client/legacy/linear-client.js` `openInLinearApp`, opens the
  https URL even for the Inbox, Plan and WAKE callers that pass
  `fallbackToBrowser:false` (any other ok:false still throws to their status
  line). With no user activation (WAKE's OS-push click arrives as a
  hashchange, and the popup blocker would drop the tab silently) it throws
  instead, so WAKE opens on the task with the error. WAKE reaches it through
  the FE host (3.5): the plugin client's `linear` opener's `openUrl`, never an
  import (`probe-fe-layering` (k)).
  `SCRIPTORIUM_LINEAR_DESKTOP_OPEN_LOG` is the probe seam (isolated instances
  only): it records `["linear://…"]` lines and answers
  `{ok:true, recorded:true}`. Gate: `npm run probe:linear-inbox` (a recording
  `open` shim leads its server's PATH, so a regressed gate never launches
  Linear.app).
- **The workspace slug (1.6): no built-in workspace.** The plugin's links
  (`inboxUrl` on `/api/linear/notifications` and `/api/linear/inbox`, a pasted
  bare ticket ID's URL) take `linearWorkspaceSlug()`: `LINEAR_WORKSPACE`
  (`config.js`, default `""`) pins it, else the org `urlKey` that
  `noteLinearOrganization` learns from Linear's reads and the Connect check
  (memory only; a non-slug is ignored). Without one, `inboxUrl` is
  `https://linear.app/` and a pasted ID gets `url: ""` unless
  `fetchLinearIssue` fills the API's own. The FE builds no
  `linear.app/<workspace>` link: it uses the item's `url`, else shows none.
  Gate: the `plugins/linear/**` rows below.

## Notion (the notion plugin: `plugins/notion/`, `POST /api/notion/open`)

A Notion page linked in a Slack message opens in the Notion DESKTOP app, the
way "Open in Slack" opens Slack ([slack.md](slack.md), same contract). The page
rule is `shared/notion-links.js` `notionDesktopUrl`, which the server and the FE
both apply: https on `notion.so` / `www.notion.so` / `notion.com` /
`www.notion.com` / `app.notion.com` (never `*.notion.site`, `mail.` or
`calendar.`), no userinfo, port or empty path segment, and a last path segment
that ends in the page's 32-hex id, so help, pricing and template pages stay
browser links. The deep link follows the app's own handling (Notion 7.37's
bundle; its open-url handler keeps only path + query + hash and puts them on
`app.notion.com`): an `app.notion.com` path is kept as is (the app loads the
URL the browser would); a classic `/<page>` or `/<workspace>/<page>` moves
under `/p/` (`app.notion.com` answers 404 without it), the rewrite the app
applies to an https `www.notion.so` link but never to a `notion://` one; a
classic `/<x>/<id>` whose `<x>` is a Notion route (`RESERVED_FIRST_SEGMENTS`:
every `/<name>/:param` route in 7.37's table, `agent`, `chat`, `team`, …, plus
reserved prefixes like `templates` or `invite`) stays a browser link, since
under `/p/` it would open as a missing page; and
`deepLinkOpenNewTab=true` is set, or a running app replaces its focused tab
(with it the app surfaces a tab already on that page or opens one, and strips
it). So `https://www.notion.so/acme/Plan-<id>?v=…#…` ->
`notion://app.notion.com/p/acme/Plan-<id>?v=…&deepLinkOpenNewTab=true#…`.
Every form was run through the bundle's own normalizer and route parser; a
live click is the only proof the page opens.

Since 3.8 it is the notion plugin ([plugins.md](plugins.md)):
`plugins/notion/manifest.js` (darwin only, default off), enabled by its Phase 2
row `integrations.notionDesktopOpen.enabled`
(`SCRIPTORIUM_`/`REPORT_VIEWER_NOTION_DESKTOP_OPEN=1`, an `=1` opt-in since
0.8; the owner's plist sets it; settings.json too). Its guard
is the old `config.js` rule: the primary only, since `open` launches the real
app and `.env.local` reaches every worktree and probe boot; an isolated
instance comes up only with the `_LOG` probe seam
(`REPORT_VIEWER_NOTION_DESKTOP_OPEN_LOG`), which records `["<url>"]` lines
instead and is honoured off the primary only (on the primary a stray line
would answer ok:true and swallow every click). Off, `/api/notion/open` is the
host's 503 stub and the client never loads.

`plugins/notion/server/notion-desktop-link.js` (pure + DI, imports only the
shared model) has `buildNotionDesktopUrl({ url })` (other keys ignored; 400
text for a non-page) and `openNotionDesktopUrl`, slack-desktop-link's opener
with Notion's strings: the deep-link shape re-checked, then the injected
`openApp` (`server/index.js` passes the platform adapter's
`openApp(url, {app: "Notion", timeoutMs: 8000})`: `open`, no shell, no `-g`,
app-missing with no spawn when Notion.app is absent; [platform.md](platform.md)),
opened ok, a kill by the 8s timeout (`killed`) `{ok:true,pending:true}` (a cold
launch; a fallback would open it twice), any other failure ok:false.
`server/index.js` `register(ctx)` mounts the route through `ctx.router.postJson`
(415 for a non-JSON Content-Type or a JSON array; a JSON scalar is
express.json's strict-parse 400), answers 200
`{ok:true[,recorded|pending]}` / 200 / 400 `{ok:false,code,error}`, and never echoes
the URL; `openOptions` keeps only the primary launching. `/api/config`'s legacy
`features.notionDesktopOpen` is the plugin on the primary
(`pluginHost.isOn("notion")`; off it, the seam's on never counts).

FE: `plugins/notion/client/index.js` registers `{match: a Notion page link
(notionDesktopUrl), open}` with the FE host's links registry;
`client/notion-app-open.js` (`openInNotionApp`, `notionAppLinkClick`) is the
opener. Today only Slack message text asks the registry
(`slack-message-render.js` `openLinkThroughPlugin`, a row listener after
`openSlackLinkInReader`, `pluginHost.links.open(href, {event})`): an unmodified
primary click POSTs `{ url }` and opens the https URL in a new tab only on a
non-ok answer (an old server's 404 and the disabled plugin's 503 included); a
modified or middle click, and any click while the plugin is off or not loaded
yet, keeps the href. Terminal links and Linear attachments still open the
browser.

## WhatsApp

- `plugins/whatsapp/` (the whatsapp plugin since 3.6, the [reference](plugins.md#writing-a-plugin); was
  `whatsapp-reader.js`): `server/reader.js` is the unread chip's data source (2026-10-01).
  WhatsApp has no consumer API, so it reads WhatsApp for Mac's own Core Data
  store (`ChatStorage.sqlite` in the `group.net.whatsapp.WhatsApp.shared` group
  container) READ-ONLY through `sqlite3 -readonly -json` (execFile, `.timeout
  1000`; never `immutable=1`, never a write-capable fallback). It lists unread
  chats (`ZUNREADCOUNT>0`, `-1` = marked unread), dropping archived/hidden/removed
  chats, status updates (`status@broadcast` and each contact's own
  `<lid>@lid.status` session, ZSESSIONTYPE 3), `@newsletter` channels and muted chats (push-config
  `ZMUTEDUNTIL` or chat-properties `ZMUTEDATE` in the future), and counts
  @-mentions of the user's own phone/LID (read from the shared prefs plist) in the
  newest unread incoming group messages.

  Per-chat message work is BOUNDED: the
  preview and the ≤200-row mention window are newest-first walks of WhatsApp's
  `(ZCHATSESSION, ZSORT)` index (`ZSORT` = the app's per-chat order; never a
  window over a chat's whole history — the read repeats every few seconds).
  Chat/message totals are exact over every unread chat even past the 50 listed
  (a chat marked unread, `ZUNREADCOUNT = -1`, counts as one message); the
  mention total is then a lower bound (FE shows `@ N+`). No SENDER is read:
  current WhatsApp keeps per-message base64 data in `ZWAMESSAGE.ZPUSHNAME` (not
  a name) and the group-member name columns are mostly empty (verified
  shape-only 2026-10-02), so group previews are the message alone. 5s single-flight
  cache.

  States: `ok`; `stale` = WhatsApp isn't running (the store stops
  updating; the API keeps the last counts, the chip hides: 2026-11-02);
  `error` `permission` (the launchd node binary lost Full Disk Access, typically
  after a Homebrew node upgrade) / `format` (a WhatsApp update changed the schema)
  / `read` (3 consecutive transient failures); `absent` (not installed). Only
  sqlite3's own stderr classifies a failure — a killed/silent child is transient
  (Node's `error.message` embeds the SQL).

  Message text is used ONLY for the
  dropdown's newest-chat preview and is never persisted: the `whatsapp` connector
  (`server/connector.js`, via `ctx.notifications.registerConnector`) maps chats to `fyi` `whatsapp-chat` cards (no OS
  push) carrying name + counts only, resolves a card only when a complete, fresh,
  untruncated read omits it, and maps permission → `auth-expired`, format/read →
  `degraded`. A chat marked unread again with no new message reopens its
  probe-resolved card at the STORE entity's `ts + 1` (keyed on the store, not
  connector memory, via the facade's `get`, so it survives restarts and
  probe-before-reconcile order).

  Routes (`server/index.js`; the plugin off: the host's 503 stub): `GET
  /api/whatsapp/unread` + `POST /api/whatsapp/open` (`postJson`), which requires
  a JSON body naming exactly one of `{jid}` (must be in the current snapshot:
  `whatsapp://send?phone=` for phone DMs, otherwise the app), `{target:"app"}` or
  `{target:"privacy"}` (Full Disk Access settings) — a JSON POST always
  preflights, so another website can't launch WhatsApp. FE: `client/index.js`
  builds the markup and `host.topbar.addChip`s it; `client/chip.js` is an auto-hiding top-bar chip (hidden at zero
  unread chats and while WhatsApp is closed; red "Can't read WhatsApp" stays visible)
  that is COUNT-ONLY — unread MESSAGE count (not chats) + @ pill, never a chat
  name or message text
  (by design, 2026-10-02: names/preview appear only in the click-open dropdown)
  — no bell, no dismiss (read on the phone/Mac to clear); a click on
  a chat the server no longer lists activates the app and refreshes.

  Flag
  `REPORT_VIEWER_WHATSAPP` follows the Reviews pattern (`REPORT_VIEWER_PR_REVIEWS`,
  see [pr-reviews.md](pr-reviews.md)): `=1` opt-in on every instance (since
  0.8; the owner's plist sets it), and an isolated
  instance's `=1` also needs both fixture paths (`_DB` + `_PREFS`; the
  manifest's `liveData.fixtureEnv`, so a bare `=1` can never read the real
  store); unset, `0` or empty is off (any loader bool word is on); an env-file
  line counts on the primary only (2.11; `probe-config-env` pins the manifest's
  truth table; probe-lib and `dev.sh` pin it from the shell). Probe seams `REPORT_VIEWER_WHATSAPP_{DB,PREFS,
  APP_RUNNING,OPEN_LOG}`. Probes run only against `scripts/fixtures/
  whatsapp-fixture.mjs`, never the real store. Unverified on real data at landing:
  that phone-side reads clear `ZUNREADCOUNT` promptly, and that mutes sync to the
  Mac tables.

## WeChat

The **wechat plugin** (`plugins/wechat/`, 3.7, from the
whatsapp template): macOS only (elsewhere `unavailable`, never a chip that
turns red after three failed reads), `lsappinfo` required unless the fixture
stands in, `app:WeChat` soft.

- `server/reader.js` — the WeChat unread chip's data source (2026-10-07). Not
  WhatsApp's route: WeChat for Mac 4.x encrypts every database (SQLCipher; the
  key lives only in the app's memory, and getting it means a debugger on WeChat),
  so the reader takes the one thing WeChat publishes in the clear, the count on
  its Dock badge, via `lsappinfo -all info -only pid -only StatusLabel
  com.tencent.xinWeChat` (async execFile, 2s timeout). No permission (no Full
  Disk Access, no Accessibility), nothing decrypted, no chat name or message text
  anywhere. Output shapes seen on macOS 26.7.1 (without `-all`): one `"key"=value`
  line per key; `"StatusLabel"={ "label"="" }` (WeChat with no badge), `[ NULL ]`
  and `{ "label"=kCFNULL }` (other apps) for no badge; `"•"` on Slack. On macOS
  27.0.1 (2026-10-08) `info` ignores `-only` unless the global `-all` precedes it
  (after `info` it is read as the app to look up): without it the summary record
  comes back with every field `[ NULL ]`, which was the `format` error behind
  that day's "Can't read WeChat". With `-all` each record is one dict line, `{
  "LSASN"=ASN:…:, "StatusLabel"={ "label"="" }, "pid"=13183 }`, then `---`; an
  app that never badged has no StatusLabel key, and badge text prints verbatim
  (`"` and `\` unescaped). What `-all` prints on 26.x is unknown, so the parser
  takes both shapes; a summary record or 2+ records is `format`, never a guess.
  Both versions print nothing when not running. WeChat's own badge text was not
  seen yet (`"99+"` is assumed). A bundle id running 2+ instances (WeChat's
  second-account mode) ALSO prints nothing, so an empty read asks `lsappinfo
  find bundleid=…` and reads each ASN (max 4, one call each so each output is
  one record: 27.0.1's `-all info` takes several targets but prints a record per
  target, which the parser refuses as `format`), summing the badges (a dot or
  `99+` beside a count makes it `atLeast`); only no ASNs means closed.
  `countKind` is `none` | `exact` | `atLeast` | `dot` (a mark with no number).
  States: `ok`; `stale` =
  WeChat installed but not running (it has no badge then; the API says so, the
  chip hides: a closed WeChat is no notification, 2026-10-08); `error`
  `read` (3 consecutive lsappinfo failures; 1-2
  keep the last reading) / `format` (output that no longer parses, at once:
  never a wrong 0); `absent` (no `/Applications/WeChat.app` or
  `~/Applications/WeChat.app`). 5s single-flight cache, 1s floor for
  `?fresh=1`. NO notification connector and no store
  cards: WhatsApp's cards never reach the browser either (its notification
  subscription is system/slack/agent/reviews), and a badge has no per-chat
  identity to card. Routes (`server/index.js`; the plugin off: the host's 503
  stub, which the chip reads as "keep the last snapshot"): `GET
  /api/wechat/unread` + `POST /api/wechat/open` (`postJson`, body
  `{target:"app"}` only, so a CORS-simple POST can't launch WeChat; runs `open
  -b com.tencent.xinWeChat`). FE: `client/index.js` builds the markup and
  `addChip`s it (order 9100: the slot's last, before Calendar) before
  `client/chip.js` binds to it (no DOM query at import), a lavender count-only
  chip: hidden at 0 and while WeChat is
  closed, `N` / `99+` / `•`, red "Can't read WeChat"; NO dropdown (nothing to
  list), a click opens WeChat and re-reads 2.5s later. Its red "!" mirrors the
  WhatsApp chip's `is-error` CSS (`plugins/wechat/styles.css`; neither chip has a "closed" state).
  Flag `REPORT_VIEWER_WECHAT`: `=1` opt-in on every instance (since 0.8;
  the owner's plist sets it), and an isolated instance's `=1`
  also needs `REPORT_VIEWER_WECHAT_FIXTURE` (the manifest's `liveData`);
  unset is off. Like every `integrations.*` row's, a `.env.local` line counts
  on the primary only (2.11). Probe seams
  `REPORT_VIEWER_WECHAT_{FIXTURE,OPEN_LOG}`; the fixture JSON is re-read per
  call (`{installed, running, label, instances, fail, stdout}`; an `-all info`
  call gets the macOS 27 dict shape), and under a
  fixture `open` is always recorded, never run (`openLogPath`: the
  explicit log, else `<state dir>/wechat-open.log`, a `stateFiles` name). Unverified on real data at
  landing: which unread chats WeChat badges (muted ones?), and what text it
  badges (a number, `99+`, `•`).

## Usage widget data sources

The top-bar usage bar is the **usage plugin** (`plugins/usage/**`, 3.9:
`server/usage.js` is server.js's old usage block, `client/bar.js`
the old `js/widgets/usage.js`). One manifest feature per provider, each keeping
its 0.8 `=1` row: `claudeOauth`
(`SCRIPTORIUM_CLAUDE_USAGE`), `codexLive` (`REPORT_VIEWER_CODEX_LIVE_USAGE`),
`cursor` (`REPORT_VIEWER_CURSOR_USAGE`), plus `codex` (the rollout files) and
`anthropicAdminCost` (the cost line), which default on. A provider row turned on also
turns the plugin on (`enableByFeature`, [plugins.md](plugins.md)), so the
owner's plist flags keep the bar; the plugin's own row
(`SCRIPTORIUM_PLUGIN_USAGE`, `integrations.usage.enabled`) turns it on with the
defaults alone, or `=0` off with every provider. Off, `/api/usage` is the
host's 503 and the bar stays hidden. `ANTHROPIC_ADMIN_KEY` and
`ANTHROPIC_COST_WORKSPACE_ID` are read through `ctx.secrets`, so a dev or probe
instance never takes them from `.env.local`.

- `claudeOauth` reads Claude Code's OAuth token (`claudeOauthToken`: the login
  Keychain through `security` on macOS, else `<claudeConfigDir>/.credentials.json`)
  and sends it to the usage endpoint; its guard (the old `claudeUsageEnabled`)
  lets an isolated instance read only with `REPORT_VIEWER_CLAUDE_USAGE_URL`.
  Off, no `security` runs, no Claude windows are served (a persisted last-good
  row included; the cost line stays), and a null Claude keeps the 5-minute TTL,
  as signed out does (5.27); a failed read, a locked Keychain's too, retries at 60s.
- `codexLive` allows the `codex app-server` read (the binary is
  `ctx.caps.tool("codex")`) and the credit analytics below; the rollout files
  are read either way. No isolated wall: `bootProbeServer` blanks its flag.
- `anthropicAdminCost`: the cost line with an admin key. A stored cost line with no key
  is dropped at load (a Disconnect while the plugin was off). The anthropic
  Disconnect reaches the plugin through its `usage.claudeCost` service (core's
  `pluginHost.service`); the plugin keeps its own anthropic epoch.
- `usage-credits.js` / `codex-usage.js`: pure shape helpers.
- `codex-credit-usage.js`: the current UTC month's consumed credits from
  Codex's workspace-user daily analytics, using its CLI login. The usage route
  falls back here when rate-limit snapshots lack numeric individual credits.
  Sum model credits once (the surface breakdown repeats them); analytics has no
  individual cap, so never attach a cached allowance or percentage. Keep its
  provider freshness, and keep its refresh floor separate from the rate windows.
- `cursor-usage.js`: Cursor billing-cycle usage from the signed-in CLI/IDE
  login (keychain `cursor-access-token` through the platform adapter's
  `execAsync`, then the IDE `state.vscdb`). It reads
  DashboardService/GetCurrentPeriodUsage for the included-total-usage percent
  (the seat's whole included allowance, not the includedSpend/limit
  meter) and, on a team plan, GetTeamSpend for this user's
  on-demand cents over the team cap. Tokens and the team roster stay in memory
  and are never persisted. The `cursor` feature's guard (the old
  `cursorUsageEnabled`) lets an isolated instance read only with
  `REPORT_VIEWER_CURSOR_USAGE_FIXTURE`; off, a persisted last-good card is
  hidden too.

## Adding an integration

A new integration is a plugin: start with `npm run plugin:new -- <id>` and
[Writing a plugin](plugins.md#writing-a-plugin). On top of that:

- **An `=1` opt-in, with a seam for isolated state dirs.** Model it on
  the whatsapp plugin's manifest (`liveData.fixtureEnv`; the rule: foundation.md, "New flags"): off
  unless `=1` on every instance, the primary included, and an isolated `=1`
  takes effect only with explicit fixture
  paths, so a dev/probe/worktree boot never reads real data; the owner turns
  it on with a plist line. A flag that must never come from `.env.local` is a
  shell-env-only row (`sources: ENV_ONLY`; `probe-config-env` polices it). Every
  env name a root module reads gets its schema row, then `npm run config:gen`
  (the reference, and `.env.example` for a user or integration row;
  `probe-env-example`).
- **Guard its upstream (2.11).** Add its URL rows and keys to
  `config/upstream.js` `UPSTREAM_GUARDS` (`probe-config-schema` fails a
  credential row no guard holds) and call `refuseUpstream(res, what, urls)`
  first in its Connect: a dev or probe instance then reaches only loopback
  fakes. No launcher blanks credentials (dev and probe read no env-file
  credential; `probe-config-env` (g) checks none sets one).
- **Connect forms validate, then write the SecretStore** (2.6b;
  [secrets](secrets.md#connect-writes-the-store-26b)). The Linear, Gmail and
  Slack Connect routes check the pasted values' shape and answer 400 (a token
  is visible ASCII with no space; a Gmail client id is
  `^[A-Za-z0-9.-]+\.apps\.googleusercontent\.com$` and its secret printable
  ASCII), then `refuseOverriddenConnect`: 409 `{error: <sentence naming
  every overriding env line>, code: "credential-overridden", source, name,
  names}` (`source`/`name` the first hit's) when the launched env or, on the
  primary, `.env.local` holds a different non-blank value for any key the
  route would write (the same value or a blank is no conflict), BEFORE any
  upstream call. Then the upstream check (Linear's viewer query
  with the pasted key; Slack's `auth.test` and the app token's
  `apps.connections.open`, then its non-loopback socket 400), then ONE
  synchronous `storeConnectValues` (`SECRETS.setMany`, `source: "connect"`:
  the Gmail client and Slack's two tokens land together or not at all; a
  failure answers the store's status, `{ok:false, error: "Could not save ...: <code>", code}`,
  nothing applied), then the in-memory effects (Slack captures its previous
  token and app id before the write) and
  `notificationStore?.setBacklogFloor?.(<source>, Date.now())` for each of its
  sources (Google's `gmail` and `gcal`, on the client save and the callback),
  so its first reconcile alerts on nothing older ([notifications](notifications.md)).
  The guard's 403 `upstream-refused` comes first: the
  409 after it, so an isolated instance names its real problem. The
  OAuth callback stores `google.refreshToken` with `email` and `scope`; Gmail
  reads it from the store; only the one-time import reads `gmail-oauth.json`.
  No Connect writes an env file (`upsertEnvFileValue`, `ENV_LOCAL_FILE`,
  `SLACK_ENV_FILE` are gone), so a dev or probe Connect lands in its own
  `STATE_DIR/secrets.json`.
  A new credential the app holds is a `secret: true` schema row with
  `fileModes: ["primary"]`: the SecretStore serves it, `config.js` deletes it
  from `process.env`, and `childEnv` strips its spellings, so no shell or
  agent inherits it ([secrets](secrets.md)); its Connect uses the two
  helpers above, never an env file.
- **Disconnect** (2.7): `POST /api/integrations/:id/disconnect` for `slack`,
  `linear`, `google` and `anthropic` (any other id 404 `integration_not_found`; JSON only, `jsonOnly()`'s 415
  `json-required`; every refusal the envelope; body
  `{forgetClient: true}` for Google's OAuth client too). `disconnectPlan`
  (`config/secrets.js`, [secrets](secrets.md)) picks the store keys; an env
  value holding any of them (the launched env, or an env file on the
  primary) would keep it connected, so 409 with the Connect's body
  (`credential-overridden`, `source`, `name`, `names`) before anything
  changes. Then `SECRETS.unset`, `SECRETS.scrubCopies` (an unreadable copy of
  `secrets.json` is listed in `unscrubbed` and named on a
  `secrets-unscrubbed:<id>` card), `purgeIntegration` (`server.js`: only that
  integration's memory and files under `STATE_DIR`: Slack stops its socket,
  relay inbox, recovery loop and Wake manager, then resets its notification
  state and drops user names, search history, the Wake registry and the
  message caches (the slack plugin's `purge`; with the plugin off, an env
  `=0`, core removes the notification state, user names and search history);
  Linear its dismiss ledger and caches (the linear plugin's `purge`; off,
  core removes its ledger); Google its tokens,
  dismiss ledger, Gmail and Calendar caches, the DND occurrence ledger (the
  google plugin's `purge`; off, core removes both files) and
  `gmail-oauth.json` with its corrupt copies; Anthropic `usage.json`'s
  `claudeCost` and the usage cache through the usage plugin's
  `usage.claudeCost` service, or, while the plugin is not serving, the cost
  line rewritten out of `usage.json` itself; the Claude, Codex and Cursor
  numbers kept), each source's backlog floor, and ONE
  `notificationStore.purgeSource(sources)`. Each plugin's own epoch fences a read
  in flight across it (Gmail's message meta, the calendar, Linear's, usage's)
  so it cannot refill a cache. Upstream is never
  revoked: `{ok, revokedUpstream: false, removed, scrubbed, purged, kept,
  unscrubbed}`. `purged` names only what left memory or disk; a state file
  that still holds the data is in `kept` with why, and a
  `disconnect-kept:<id>` card names it: a removal or write that failed (a
  ledger, the Wake registry once its purge rejects, `slack-notifications.json`),
  or a newer version's file this one only reads (`purgeSource`'s
  `persisted: false` for `notifications.json`, the service's `forget()` false
  for `usage.json`; both hold other integrations' data, so never removed
  whole). A newer `slack-notifications.json`, user-names, search-history or
  Wake file holds only Slack's data, so Disconnect rewrites (the first) or
  removes it, as it does the ledgers. Kept by design: WAKE tasks and
  `backups/<file>.v*` copies of the purged data files. Step 6 (2.9b):
  `integrations.<id>.enabled = false` (Google:
  Gmail and Calendar; Anthropic has none), each key patched on its own, the
  answer's `settings: {disabled, kept}`; a key an env line decides is left as
  the line says (the purge stands) and named in `settings.kept`, and in `kept`
  and the `disconnect-kept` card when the line keeps it on. The chips: a "Disconnect
  <Name>…" item with a confirm step (`wireDisconnectItem` in
  `widgets/frame.js`; Slack's sits under the connection actions, and a
  connected Linear or Gmail chip opens its dropdown on a right-click anywhere
  on it, the Linear mark and the bell included; Google's step offers "Forget
  client credentials"; a closed dropdown forgets an unanswered step),
  and a 404 from an older server reads "update the server". Each render of
  the item keeps focus on the control that held it (`keepDisconnectFocus`:
  the widget's poll rebuilds its dropdown with innerHTML), and the in-flight
  buttons are `aria-disabled`, not `disabled`, so focus never falls to
  `<body>`, where Enter would act on the page underneath. Anthropic has no
  chip, so its Disconnect is API only.
- **Turned off in Settings** (2.9b, [settings](settings.md#what-reads-a-setting-29b)):
  each of Slack, Linear, Gmail and Calendar runs only while
  `integrations.<id>.enabled` is on (core's `integrationEnabled`, read at
  call time; a PATCH applies at once). Off, it reads, polls and starts nothing,
  its status and list routes answer `{configured: false, disabled: true}` and
  its upstream writes 409 `integration-disabled` (a Slack unfollow that must
  unsubscribe in Slack included); `/api/linear/emoji/:name` answers 404, and
  `/api/slack/open` answers `ok: false` (the browser opens the https
  permalink). The Linear and Notion desktop-open routes, the dismiss pairs and
  the Connect routes stay ungated. A Connect turns its integration on in the
  same turn as its credential write (a refusal stores nothing; a failed write
  puts the setting back, `undoConnectEnable`); an env line keeping it off
  answers 409 `setting-overridden` naming that line before any upstream call
  (Google: both Gmail and Calendar kept off). A Google consent turns Gmail on,
  and Calendar when its scope came back, from either chip.
  **The FE half** (2.9c, `public/js/core/integrations.js`
  `integrationEnabled(id)`: only `/api/config` `integrations.<id>.enabled ===
  false` is off, so a server without the field keeps everything on): the four
  chips start `hidden` in their markup; the widget gate `integrationChipOn(id)`
  is false until `/api/config` has answered, then on exactly when the
  integration is. Each starter
  (`start{Slack,Linear,Gmail}NotifPolling`, `startGcalPolling`) runs only when
  the gate is open and then unhides its chip at once (off, it re-renders, which
  hides the chip), and each render and refresh returns early while it is
  closed, so a disabled one shows no chip and sends no poll (nor Slack's push
  stream, Calendar's reminder loop or a focus-return refresh, including one
  that beats the config at boot). The bare keys `m` (slack), `z`/`a` (linear),
  `o`/`O` (prReviews), `r` (requests) and `?` (Ask Slack, gated in
  `openSlackSearch`) only toast "<Name> is off: enable it in Settings" when
  they would open a page for an off integration; a page already open still
  closes on its key. With Gmail off, Calendar's "needs the Google client" text
  says so instead of pointing at the hidden Gmail chip. A successful Connect
  (Slack, Linear, the Gmail client save, and the first poll that finds Google
  connected after the consent tab) re-reads `/api/config`
  (`refreshIntegrations`), adopts its `integrations` and fires
  `integrations:changed`, on which each chip re-renders and starts its poller
  if it is now on. **A Disconnect hides the chip**: it turns its integration
  off (step 6), the answer's `settings.disabled` keys are adopted into the
  tab's config at once, and each chip resets on frame.js's window event
  `integration:disconnected` (whichever host fired it: a chip or the Settings
  page). The way back on is Settings (2.10): a disabled chip never nags. 2.9c
  kept a disconnected chip's Connect through a per-browser localStorage
  reconnect mark until Settings existed; 2.10 retired it, and a leftover mark
  is dropped at load. An old tab ignores the field and keeps polling
  (answered `disabled: true`) until reloaded.
- **New side-effect POSTs refuse a non-JSON body with 415.** A new route that
  launches an app, kills a process or writes upstream is a plugin's
  `ctx.router.postJson` (core's check `req.is("application/json")` first), as
  `/api/whatsapp/open` and `/api/linear/open` are (Linear's reaction POST
  checks `req.is` itself). Older routes
  (`/api/notifications/kill-process`, the Linear comment route,
  `/api/notifications/open`, `/api/gmail/open`) rely on `express.json` leaving a
  non-JSON body empty and answer 400; `/api/server/restart` reads no body at
  all. Behind the trust wall ([api-auth](api-auth.md)) the JSON rule is the
  second layer for curl-shaped callers; a JSON POST always preflights.
- **Reads retry, writes never.** Idempotent upstream reads use
  `fetchResilient` + `readResilientJson` (`http-resilient.js`: 12s timeout, one
  retry); a write goes out once (`resilient:false` on every Linear mutation).
- **One server cache per source.** Serve widget data from a server-side cache
  that every tab's poll and the notification connector share, not one upstream
  call per poll: `source-cache.js` `createCachedRead` (a TTL cache with a
  mid-read invalidation guard; not single-flight, so concurrent cold misses
  each read) or a reader's own single-flight cache (`plugins/whatsapp/server/reader.js`).
- **Alerts go through a connector** (a plugin's `ctx.notifications.registerConnector`,
  as `plugins/whatsapp/server/connector.js`): the store dedupes and persists the cards and
  decides the alert; auth/infra failures are connector health
  (`auth-expired`/`degraded`) for the local FE watchdog, never OS push. See
  [notifications.md](notifications.md).
- **The chip.** The scaffold's `host.topbar.addChip` (`widgets/chip.js`;
  `refreshOnReturn`; no poll; any goes through `/js/core/visible-interval.js`,
  `runOnReturn: false`: 5.27) on `widgets/frame.js`'s primitives
  (`registerDropdownCloser`; `createDndToggle` with a bell), never a second
  document keydown listener ([public/js/CLAUDE.md](../../public/js/CLAUDE.md)).
  The legacy chips (each plugin's `legacy/widgets/<x>.js`; Google's markup still
  in `index.html`; `hidden` until `integrationChipOn`) wait for Phase 4.
- **Route and gate it.** `plugins/**` routes a plugin and its row in
  [plugins](plugins.md#verification-gates) gates it, plus its own rows below;
  a new root `*.js` module goes in the root [CLAUDE.md](../../CLAUDE.md)
  "Where things live" table (`probe-agent-docs`).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `plugins/linear/**` (`manifest.js`, `server/**`) | the `plugins/**` row in [plugins.md](plugins.md#verification-gates) (M9) + the manifest's unit probes `probe-linear-{api,plan,reactions,plugin}` (pure; `-plugin`: the manifest, its guard, `register(ctx)`) + `npm run probe:linear-inbox` + `probe-notif-all.sh external` + `probe-config-env` (`desktopOpen`'s row) | ~1s + 4.3s + ~10s + ~3s |
| ↳ `server/linear-reactions.js`, the reaction/emoji routes + their test seam | + `npm run probe:linear-reactions` (`probe:linear-inbox` drives the routes over the seam: read-then-one-write, `resilient:false`, 404s, the proxy's refusals) | ~16s |
| ↳ `plugins/linear/client/**` (+ the plugin's routes) | + the `client/**` ↳ row in [plugins.md](plugins.md#verification-gates) + `npm run probe:linear-plan` + `npm run probe:linear-inbox` (with `POST /api/linear/open`: 415/400, the isolated `reason:"off"` with `=1` set and `open` never run, `openInLinearApp` opening the https URL on `off` and `app-missing` under `fallbackToBrowser:false` in a click and throwing with no user activation, the `_LOG` seam's argv) + `npm run probe:linear-reactions` (headless Inbox + Plan: chips, mouse vs keyboard Enter, focus memory, picker key isolation, one write per target, rollback, the write fence against a late reload, a ticket closed mid-write) + `npm run probe:linear-fresh` (headless: a notification on a cached ticket rereads it, a quiet poll never does, a toast/OS click newer than the Inbox list selects its row fresh, `r` rereads the ticket, Plan rereads past the revalidate window, a cold `#open=linear:` after `plugins:ready`) | ~25s + 0.1s + 4.3s + ~16s + ~22s |
| `plugins/notion/**` (`manifest.js`, `server/**`), `shared/notion-links.js` | the `plugins/**` row in [plugins.md](plugins.md#verification-gates) (M9) + `npm run probe:notion` = `probe-notion-links` (pure, the manifest's unit probe: the page rule, the deep link, the opener over a fake `openApp` (killed -> pending), the manifest and its guard's truth table, `openOptions`, `register(ctx)` over a fake ctx; unit tier) + `probe-notion-desktop-link` (macOS; isolated server on `=1` + the log seam: the plugin on, 415/400, the exact recorded argv, then off the seam behind a recording `open` shim: the guard's off and the host's 503 stub) + `probe-config-env` | ~0.2s + ~1s + ~3s |
| ↳ `plugins/notion/client/**`, `shared/notion-links.js` (the FE half), `openLinkThroughPlugin` | + the `client/**` ↳ row in [plugins.md](plugins.md#verification-gates) + `probe-slack-messages-browser` (the client loaded; a Notion page in message text POSTs its URL, the non-ok fallback (503 included), modified/middle clicks, a page-less link and a lookalike stay plain, and with the plugin's client dropped the link is plain) | ~25s + ~25s |
| `plugins/whatsapp/**` (`server/{reader,connector,index}.js`, `client/**`, `styles.css`, the manifest) | the `plugins/**` row in [plugins](plugins.md#verification-gates) (M9: `probe-plugins-all.sh whatsapp`, `plugins-off --only whatsapp`, the full `probe-notif-all.sh`) + `probe-whatsapp` (pure, fixture DB, the manifest and `register` on a fake ctx; the plugin's unit probe) + `probe-whatsapp-store` (the connector on a real store; unit) + `probe-whatsapp-fe` (isolated server + headless chip states, hidden while closed, the off 503 and its kept snapshot; `--shots <dir>` saves screenshots) + `probe-wechat-fe` (the slot's other chip) + `probe-config-env` (the manifest's truth table) + `npm run gate:fe` | ~1s + ~1s + ~20s + ~15s + ~3s + ~25s |
| `plugins/wechat/**` (`server/{reader,index}.js`, `client/**`, `styles.css`, the manifest) | the `plugins/**` row in [plugins](plugins.md#verification-gates) (M9: `probe-plugins-all.sh wechat`, `plugins-off --only wechat`) + `probe-wechat` (pure, injected lsappinfo: the real macOS 26.7.1 and 27.0.1 shapes, `-all` before `info`, the 2-instance `find` path; the manifest and `register` on a fake ctx; the plugin's unit probe) + `probe-wechat-fe` (isolated server + headless chip states and colours over the fixture file, hidden while closed, the off 503 and its kept snapshot; `--shots <dir>` saves screenshots) + `probe-config-env` (the manifest's truth table: macOS, lsappinfo, the fixture) + `npm run gate:fe` (+ `probe-whatsapp-fe` when the "!" pill rules change: both FE probes pin the resolved colours) | ~0.2s + ~30s + ~3s + ~25s |
| `plugins/usage/**` (the usage bar: `manifest.js`, `server/**`, `client/**`) | the `plugins/**` row in [plugins.md](plugins.md#verification-gates) (M9) + `npm run probe:usage` (`probe-codex-credit-reader` + `probe-usage-features`, the manifest's unit probes: the manifest and its guards, `claudeOauthToken` over a fake `security`, `createUsage` per feature over a fixture `usage.json` and its TTL, `register(ctx)`; + `probe-codex-usage` + `probe-cursor-usage`, isolated servers: the 503 with the plugin off, each feature off) + `probe-config-env` (the manifest over the real resolver) + `npm run gate:fe` (smoke G0, the bar) + `probe-slack-messages-browser` + `scripts/probe-notif-all.sh disconnect` | ~10s + ~3s + ~30s + ~25s + ~10s |
| Disconnect: `POST /api/integrations/:id/disconnect`, `purgeIntegration` in `server.js` (Slack's, Linear's and Google's steps: their plugins' `purge`), `disconnectPlan`/`scrubCopies` in `config/secrets.js`, the purge helpers (`slack-user-names.js` `purge`, `slack-wake-manager.js` `purge`, `slack-search-history.js` `clearAll`, `slack-search-service.js` `purgeHistory`) | `scripts/probe-notif-all.sh disconnect` (fakes for Linear, Google, Slack with a Socket Mode WebSocket, and the cost report: per id the keys gone from `secrets.json`, a backup and a corrupt copy (0600), an unparsable copy and a symlink listed with a card, the symlink's target byte-identical, its files gone or reset, no card and ONE snapshot, each Disconnect with every other integration seeded and connected and their keys, copies, files, cards and Slack socket untouched, the socket closed, no upstream request while it is in flight and no revoke anywhere (the fake records every path); each Connect again after a Disconnect alerting only on newer items; 409 for a launched-env key and for Google's `forgetClient` with an env-held client, each with `secrets.json` byte-identical, the cards and ledger kept and no `purged`; Google's client env-held no 409 without `forgetClient`, 415, 404; `kept`, not `purged`, for a newer version's `notifications.json` and `usage.json`, a ledger and a Wake registry that cannot be removed; `purged` for a newer Slack notification state (rewritten at v6), user names and history (removed); no fake value in any output) + `store-persist` + `probe-secret-store` (the plan and the scrub) + the Connect row below + `npm run probe:linear-plan && npm run probe:linear-inbox` + `npm run probe:usage` + `scripts/probe-slack-all.sh wake-manager wake-routes user-names search-history` (each helper's purge, pure; a failed removal answers false or rejects) | ~10s + ~1s + ~6s + the Connect row + ~10s + ~7s + ~20s |
| the integration gates (2.9b): `integrationEnabled`, `INTEGRATION_RUNTIME`/`applyIntegrationToggles`, `startSlackWorkers`/`stopSlackWorkers` (`plugins/slack/server/index.js`; the manifest's `liveSetting`), the gated credential accessors, the starters, connector reads, status/list routes and upstream writes of Slack, Linear, Gmail and Calendar, Connect's enable, Disconnect's step 6 | `scripts/probe-notif-all.sh settings disconnect secrets-connect slack-follow-subscribe` (settings: disabled Slack, Linear, Gmail and Calendar reach no loopback fake, answer `disabled: true`, ingest nothing; PATCH on/off at once; Connect opens the socket, a failed key write puts the setting back; a consent turns Calendar on only with its scope; Disconnect off; the env-line refusals (Slack's and Linear's: their plugins' 503 stubs); slack-follow-subscribe: the Slack-off unfollow 409) + `npm run probe:slack` + `npm run probe:linear-plan && npm run probe:linear-inbox` + `npm run probe:usage` | ~1 min + ~3 min + ~10s + ~7s |
| ↳ the Disconnect items (`widgets/frame.js` `wireDisconnectItem`/`keepDisconnectFocus`, the three plugins' `legacy/widgets/*.js`) | + `npm run gate:fe` + `scripts/probe-notif-all.sh disconnect-browser` (isolated server + headless page over a loopback Linear: the Linear chip's right-click menu, the confirm step, Cancel, a closed dropdown forgetting the step; focus kept on the step's control across a poll re-render and across the held in-flight and 409 re-renders; the 404 "update the server" and 409 copy with `secrets.json` unchanged; Enter disconnecting and the chip hiding (Linear off); Gmail's authorize-stage item posting `{forgetClient: true}`; the Slack and Calendar items are not driven) | ~25s + ~17s |
| the FE integrations gate (2.9c): `js/core/integrations.js`, the gated starters, renders, refreshes and Connect re-reads in the three plugins' `legacy/widgets/*.js`, the page keys (`o` the pr-reviews, `m`/`?` the slack, `z`/`a` the linear plugin's), Ask Slack's gate in `slack-search.js`, the four chips' `hidden` (Slack's, Linear's in `markup.js`) | `npm run gate:fe` (smoke G9: the default seed's four chips show; a second server seeded with the four off keeps them hidden and sends no poll, even on a focus return; `m`/`z`/`a`/`r`/`?` toast and open nothing; a config re-read (`refreshIntegrations`) that finds Linear on shows its chip and starts its poll; a Linear Disconnect hides its chip across a config re-read and a reload, a leftover 2.9c mark is dropped, and Linear on again shows it; a config without the field keeps the chips; plus Reviews off: `o`/`O` unbound) + `scripts/probe-unit.sh fe-layering` + `probe-slack-messages-browser` (`m`) + `probe-reviews-page-browser` (`o`/`O`; the setting-off toast) + `probe-whatsapp-fe` + `probe-wechat-fe` | ~30s + 1s + ~25s + ~1 min + ~17s + ~30s |
| the Connect routes (`/api/linear/notifications/connect` (the linear plugin's), `/api/gmail/connect` and `/api/gmail/oauth/callback` (google's), `/api/slack/notifications/connect` (the slack plugin's): shape checks, `refuseOverriddenConnect`/`credentialOverriddenBody`, `storeConnectValues`, `loadGmailTokens`/`forgetGmailTokens`; the `linear.apiUrl` seam) | `scripts/probe-notif-all.sh secrets-connect` (fakes for Linear, Google and Slack on loopback seams: CR/LF and spaced values 400 before any upstream call and nothing stored; each Connect and the callback store a `source: "connect"` entry in a 0600 `secrets.json` over probe-lib's blanks, a consent with no refresh token keeping the stored one; a good Slack user token with a refused app token storing and applying neither; another app's token resetting delivery evidence; a held `secrets.json.lock` answering 503 with nothing stored; a restart serving the store; a refresh in flight across a re-consent (a late `invalid_grant` keeps the new token, a late success the new access token); a revoked token removed; a different launched-env value 409 with the string body for every key of a two-key Connect (one 409 naming both Gmail lines), `secrets.json` byte-identical, the same value 200; no lock or temp file left; the checkout's `.env.local` sha256 and mtime kept; no fake value in any output) + `slack-recovery slack-identity-recovery` (Connects over a seeded token) + `npm run probe:slack` (the isolated 403s; `secrets.json` holds no `slack.*` key after them) + `scripts/probe-unit.sh config-schema` + `probe-config-env` (the seam: loopback kept, anything else invalid and ignored, in either layer) | ~40s + ~3 min + ~1s + ~3s |
