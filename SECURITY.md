# Security

## Report a vulnerability

Report security problems privately, through GitHub's private vulnerability
reporting: open the repository's **Security** tab and choose **Report a
vulnerability**
(`https://github.com/J-J-Chen/scriptorium/security/advisories/new`).
Do not open a public issue or pull request for it.

Say what you found, how to reproduce it, and which commit you tested
(`git rev-parse HEAD`). Leave out tokens, real messages and private paths.
There are no release branches; test against the latest `main`.

## What you are protecting

scriptorium is a local web server that runs shells and coding agents as your
user. Anything that can use its API can type into your terminals, start new
ones, and read files in the folders the file viewer may open. So the question
is who can reach the server.

It is built for a **single-user machine**: one person, one OS account. It has
no login. Treat it like a terminal that is already open.

- It listens on `127.0.0.1` only; there is no setting to change that. Do not
  expose its port through a proxy, tunnel or port forward.
- It trusts your own OS account. A program that runs as you can already read
  your files and run commands; scriptorium adds no defense against it.
- Other people with accounts on the same machine can connect to `127.0.0.1`
  too. The API token refuses them (see "The API token" below), but it is not
  built for that: do not run it on a shared machine.

## What protects it today

### The trust wall: other web pages

Binding to `127.0.0.1` keeps other machines out, but not other web pages open
in your own browser. `http-trust.js` checks every request before the app sees
it:

- **Host.** Every request and WebSocket upgrade must name `127.0.0.1`,
  `localhost` or `[::1]` on the server's port, or a host you added with
  `SCRIPTORIUM_ALLOWED_HOSTS` or `SCRIPTORIUM_BASE_URL`. Anything else gets
  421. This stops DNS rebinding.
- **Sec-Fetch-Site.** A browser request marked `cross-site` or `same-site`
  gets 403 on every `/api` route and every WebSocket upgrade.
- **Origin.** An `Origin` that is present and not this server's (`null`
  included) gets 403 on every `/api` request other than GET, HEAD and OPTIONS,
  and on every WebSocket upgrade.
- Two routes skip the last two checks, never the Host check: Google's sign-in
  redirect (`GET /api/gmail/oauth/callback`, accepted only for a sign-in you
  started) and the browser's own CSP reports (`POST /api/csp-report`, which
  are only logged).

A request with no `Origin` and no `Sec-Fetch-*` header passes. That is how the
terminal hooks, `curl` and other local tools talk to the server. Browsers
always send `Sec-Fetch-Site` to `localhost`, so this does not let web pages
in. It does mean the wall cannot tell your tools from any other local program.

If you add a plain-http host under any other name to
`SCRIPTORIUM_ALLOWED_HOSTS`, browsers send no `Sec-Fetch-Site` to it, so only
the Host and Origin checks protect it; the server logs a `[trust]` warning at
boot. Prefer a `<name>.localhost:<port>` name.

### The API token: other programs on this machine

Each boot creates a random token. It is stored in the state dir as
`api-token.json` and `api-token.header` (both mode 0600). Your browser gets it
as an `HttpOnly`, `SameSite=Strict` cookie named `scriptorium_token_<port>`,
and the terminal hooks, notification clicks and the repo's tools send it as
the `x-scriptorium-token` header, read from the 0600 file.

By default the server **enforces** it. An API request or WebSocket without the
token gets 401, and a browser tab without the cookie gets a page that says
"This tab is not authorized". To authorize a browser, run `npm run open` in
the checkout: it opens a link that works once, for 60 seconds, and the server
trades it for the cookie. Run it again for a cleared cookie jar. For a browser
other than the default one, `npm run open -- --print` prints the link to
paste there. The cookie belongs to one host name: for `127.0.0.1` (or a
`SCRIPTORIUM_BASE_URL` name), run `npm run open -- --host 127.0.0.1`. A tab
keeps working across restarts.

`SCRIPTORIUM_API_AUTH` takes `off`, `report` or `enforce`. **Report** logs each
request without the token (`[api-auth] miss ...` in the server's output log)
and refuses none; set it in the service env to keep an install open the way it
was before enforcement. Going back to `enforce` starts a fresh token ring, so
every browser needs `npm run open` once again.

What the token does not cover:

- **Programs running as you.** They can read the 0600 files, and your
  browser's cookies, like any of your files.
- **Other localhost ports.** Cookies are not scoped by port. A page your
  browser loads from another `localhost` port, including one shown in a tool
  frame inside the app, is sent the cookie. A program another user runs could
  collect it once you visit its page. The fresh ring at each switch to enforce
  and a cookie that is never given to a tab without the token limit this; the
  safe setup is still a single-user machine.
- **Terminals from before the token.** A terminal whose shell started before
  its server sent the token may still post its agents' signals without it for
  14 days after enforcement starts; a notification lists the terminals to
  close and reopen.
- **The one-time link on its way to the browser.** `npm run open` hands the
  link to macOS `open` (Linux: `xdg-open` and the browser) on the command
  line, which other accounts can read with `ps`; one polling for it could use
  the link first (60 seconds, once). And `localhost` may resolve to `::1`,
  where the server does not listen, so another account listening there could
  receive the link and, later, the `localhost` cookie. Both need another
  account on the machine.

### Files

- The file viewer opens files only inside its allowed folders: by default
  your home directory, `SCRIPTORIUM_DEFAULT_PROJECT_DIR` when set, and the
  workspaces folder (`SCRIPTORIUM_FILE_ROOTS` replaces the list). A symlink
  that leads outside them is refused.
- Inside those folders it still refuses private files, among them `~/.ssh`,
  `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/Library/Keychains`, `~/.netrc`,
  the Codex and Claude credential files, `.env` and `.env.local` files, and
  the state dir's credentials, token files and terminal transcripts.
- Opened files come back as plain text, images, PDFs or downloads, with
  `X-Content-Type-Options: nosniff`; text, SVG and downloads also carry a
  sandboxing Content-Security-Policy. A file is never served as a page that
  runs script as the app.

### Data on disk and in child processes

- The state dir is mode 0700, and the server writes its state files, terminal
  transcripts and credentials (`secrets.json`) at mode 0600. Transcripts hold
  everything your terminals showed.
- On the primary instance, the server sets the checkout's `.env.local` to mode
  0600 at boot.
- The shells and agents the app starts do not inherit the credentials
  scriptorium holds or its `.env.local` settings. (Your shell still reads
  your own startup files, such as `~/.zshrc`, as usual.)

### The app page

The app shell is sent with `X-Frame-Options: SAMEORIGIN`, so other sites
cannot frame it. Its Content-Security-Policy is **enforced**: only the app's own
scripts run, its sockets connect only to the app, and it cannot be framed by
another site. A blocked load is logged as a `[csp]` line. If the policy blocks
something you need, `SCRIPTORIUM_CSP=report-only` (in `.env.local` or the shell)
logs violations without blocking them until the policy is widened.

## Features that act on their own

These are off by default. Turn one on only if you accept what it does.

| setting | what it does |
|---|---|
| `SCRIPTORIUM_REQUESTS=1` | The Requests console runs Claude Code agents with permission prompts bypassed (`--dangerously-skip-permissions`). They commit and merge into this checkout's current branch. |
| `SCRIPTORIUM_REVIEWS_CODEX_BYPASS=1` | Reviews start Codex with approvals and the sandbox off. Without it: a workspace-write sandbox and on-request approvals. |
| `SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO=1` | An agent whose permission mode is unknown resumes in bypass mode. Without it: ask mode. |
| `SCRIPTORIUM_LEAK_KILL=1` | The leak monitor may kill runaway processes left by scriptorium's own runs. Without it, it only reports them. |

The first three are read only from the shell or the service plist, never from
`.env.local`, so a line there cannot turn them on for every dev and test
server. The agents you run in terminals always have your account's full
permissions.

## What leaves your machine

Nothing in this table runs until you connect the account or set the flag. With
no account connected and no flag set, the server sends nothing to these
services.

| feature | on when | goes to | what is sent |
|---|---|---|---|
| Slack: Messages, notifications, Ask Slack search | you connect a Slack user token | Slack (`slack.com`) | your token; reads of conversations, people and files; the messages, reactions and read marks you make |
| Slack live events (Socket Mode) | you add an app token (`SLACK_APP_TOKEN`) | Slack, over a WebSocket | the app token; Slack sends events back |
| Slack live events (relay) | `SLACK_RELAY_URL` and `SLACK_RELAY_TOKEN` | a Cloudflare Worker you deploy on your own account ([relay README](cloudflare/slack-relay/README.md)) | Slack posts your app's events to the Worker, which keeps them (by default up to 24 hours and 50,000 events) until your server collects them |
| Ask Slack answers | you ask a question on the **Answer** tab (the default), or click **Get answer** after a **Messages** search; a **Messages** search alone does not use Codex (needs Slack and the `codex` CLI) | OpenAI, through your Codex login; Slack's MCP server (`mcp.slack.com`) | your question and the Slack messages found; the follow-up searches Codex asks for, which the server runs with your Slack token (Codex never gets the token) |
| Gmail and Calendar | you connect Google with your own OAuth client | Google (`oauth2.googleapis.com`, `gmail.googleapis.com`, `www.googleapis.com`) | your OAuth tokens; reads of unread mail and calendar events; marking mail read or moving it to the trash when you click |
| Linear | you connect a Linear API key | Linear (`api.linear.app`, `uploads.linear.app`) | your key; reads of notifications and issues; the comments, reactions and read marks you make |
| Reviews | `SCRIPTORIUM_PR_REVIEWS=1` | GitHub, through `gh`; OpenAI, through Codex | the server only reads from GitHub; a review session runs Codex in your local checkout of the repository (code goes to OpenAI) and posts the review you choose with `gh` |
| Window descriptions | `SCRIPTORIUM_WINDOW_DESCRIPTIONS=1` | OpenAI, through Codex | a bounded digest of an agent window's transcript, after each agent turn |
| Requests console | `SCRIPTORIUM_REQUESTS=1` | Anthropic, through Claude Code | your request and the code the agent reads |
| Usage: Claude | `SCRIPTORIUM_CLAUDE_USAGE=1` | `api.anthropic.com` | Claude Code's sign-in token, read from your Keychain |
| Usage: Claude cost | `ANTHROPIC_ADMIN_KEY` is set | `api.anthropic.com` | the admin key |
| Usage: Cursor | `SCRIPTORIUM_CURSOR_USAGE=1` | `api2.cursor.sh` | Cursor's sign-in token |
| Usage: Codex live | `SCRIPTORIUM_CODEX_LIVE_USAGE=1` | OpenAI (through `codex app-server`, and `chatgpt.com` for monthly credits) | your Codex login |

Also:
- Your browser loads some images straight from the services you connected,
  such as Slack and GitHub avatars.
- The embedded browser tab loads whatever page you open in it.
- The agent CLIs you run in terminals (`claude`, `codex`, Cursor's `agent`)
  talk to their own services under their own settings.
- These stay on your machine: the WhatsApp chip (it reads WhatsApp's local
  database), the WeChat chip (it reads the Dock badge), the Codex usage
  figures from Codex's local session files, OS notifications and the
  desktop-app links.

Each integration's page under [docs/integrations/](docs/integrations/) lists
its scopes and data. The [README](README.md) says what is stored on disk.
