# Slack

Slack in scriptorium: a notification chip, a Messages page, and Ask Slack.
Everything runs as you, through a Slack app you create in your own workspace.

## What you get

- **The Slack chip** in the top bar. It lists your unread DMs, @-mentions,
  channel messages and thread replies as cards. Each channel has a level: all
  messages, mentions and @channel/@here, mentions only, or muted. DMs always
  notify. Set a level from a card, or from **Mute channels…** in the chip's
  menu. The × on a card hides it here only.
- **OS notifications** for DMs and mentions while no scriptorium tab has
  focus. The chip's bell turns Slack's alerts off without hiding the cards.
- **Messages** (`m`): read and reply in channels, DMs and threads, react, upload
  files and follow threads. `/` searches channel names and message text.
- **Ask Slack** (`?`, or the **Ask Slack** tab): search your Slack, or ask a
  question and get an answer that cites the messages behind it. Your Codex CLI
  login writes the answer.
- **Optional**: real-time delivery over Socket Mode or the
  [events relay](#the-events-relay-optional), and links that open the Slack
  desktop app (`SCRIPTORIUM_SLACK_DESKTOP_OPEN=1`, macOS).

Key reference: [keybindings](../keybindings.md).

## Requirements

- A Slack workspace where you can create and install an app. Some workspaces
  need an admin to approve the install.
- Your primary instance. Only the primary talks to Slack. A dev server
  (`scripts/dev.sh`) or a probe keeps Slack off, logs one line saying so, and
  its Connect form answers that Slack Connect is disabled.
- For Ask Slack: the `codex` CLI, signed in (`codex login`, with ChatGPT or an
  API key). Without a `codex` the server finds, Ask Slack (its page, its tab
  and `?`) is not offered; the Messages page's `/` search needs no Codex. See
  [agents](agents.md).

## Setup

1. Open <https://api.slack.com/apps> and choose **Create New App → From a
   manifest**. Pick your workspace and paste
   [`docs/slack-app-manifest.yaml`](../slack-app-manifest.yaml).
2. **OAuth & Permissions → Install to Workspace**. Copy the **User OAuth
   Token** (it starts with `xoxp-`).
3. In scriptorium, click **Connect** on the Slack chip. Paste the user
   token and click **Connect**. The server checks it with Slack, then stores
   it in `secrets.json` in your state dir (file mode 0600).
4. Optional, real-time: in the app's **Basic Information → App-Level Tokens**,
   generate a token with the `connections:write` scope. Paste it (`xapp-…`)
   into the second field of the Connect form, or later through **⚡ Enable
   real-time** in the chip's menu. The manifest already turns on Socket Mode
   and the user events. Without this token the server polls Slack, so cards
   arrive later.
5. Optional, Ask Slack answers: in the app's settings, enable **Agents → Slack
   Model Context Protocol (MCP) Server**. Search works without it; answers
   do not. Searching DMs and private channels also needs Slack's
   [in-client consent](https://docs.slack.dev/reference/scopes/search.read.im/).

You can put the tokens in `.env.local` instead (`SLACK_API_TOKEN`,
`SLACK_APP_TOKEN`; the primary reads them). A value there wins over the
stored one, and Connect refuses a different token while that line is set.

**Changing scopes later.** After you import a newer manifest, reinstall the
app, then use **Update connection** in the chip's menu to paste the user token
again.

### The events relay (optional)

With Socket Mode, nobody answers Slack's event deliveries while the server is
down or the Mac sleeps. When deliveries keep failing for an hour, Slack can
turn off the app's event subscriptions, and turning them back on is manual.
scriptorium notices: a "Slack stopped sending live events" card links to the
app's Event Subscriptions page (see
[troubleshooting](../troubleshooting.md#slack-slack-stopped-sending-live-events)).

The relay avoids this. It is a Cloudflare Worker you deploy to your own
Cloudflare account. Slack sends events to it, it buffers them, and the server
reads them when it reconnects. Setup, costs and the rollback order are in
[`cloudflare/slack-relay/README.md`](../../cloudflare/slack-relay/README.md).
Its `activate` step stores `SLACK_RELAY_URL` and `SLACK_RELAY_TOKEN` in the
secret store (`scripts/secrets.mjs set`, in the service's state dir). It
rewrites the `SLACK_RELAY_*` lines `.env.local` already has, and adds none.

## Scopes and data

All scopes are **user** scopes: the app acts as you and sees only what you can
see.

| scope | used for |
|---|---|
| `channels:read`, `groups:read`, `im:read`, `mpim:read` | list your conversations (public, private, DMs, group DMs) |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | read messages, find unreads and mentions |
| `channels:write`, `groups:write` | mark a channel read |
| `im:write`, `mpim:write` | start or resume a DM or group DM |
| `chat:write` | send messages and thread replies |
| `reactions:read`, `reactions:write` | show, add and remove reactions |
| `files:read`, `files:write` | private image previews, file uploads |
| `users:read`, `usergroups:read`, `emoji:read` | names, @group mentions, custom emoji |
| `search:read.public` | Ask Slack and Messages `/` search; required for any search |
| `search:read.private`, `search:read.im`, `search:read.mpim` | add private channels, DMs and group DMs to search |

**Writes to Slack happen only when you act**: you send a message or reply,
react, upload a file, follow or unfollow a thread, or read a conversation or
thread here, which marks it read in Slack.

**What leaves your machine:**

- Calls to Slack's Web API at `slack.com`, with your user token. File previews
  come from Slack's file hosts (`files.slack.com`, `slack-edge.com`,
  `slack-files.com`).
- With an app-level token, a WebSocket to the Socket Mode address Slack hands
  out. With the relay, a WebSocket to your Worker instead.
- Ask Slack search: `assistant.search.context` on `slack.com`. Searches share a
  budget of 10 a minute.
- Ask Slack answers (a question asked on the **Answer** tab, the default, or
  **Get answer** after a **Messages** search): Slack's MCP server at
  `mcp.slack.com` (search,
  channel reads and thread reads; at most six searches and twelve tool calls
  per answer), and the Codex CLI. Codex sends your question, your earlier
  questions in that conversation and the Slack messages it found to OpenAI's
  model, under your Codex login. Your Slack token stays in the server: Codex
  reaches Slack only through a local bridge. Cited messages are checked
  against Slack's API before they show. The model is the Codex CLI's default
  unless `SCRIPTORIUM_CODEX_MODEL` names one.

**What stays on your machine**, in the state dir (see
[Where your data lives](../../README.md#where-your-data-lives)):

- `secrets.json`: the user and app-level tokens.
- `notifications.json`, `notifications-history.json`: the cards, with their
  message previews.
- `slack-notifications.json`: channel levels, followed threads and the
  reader's state.
- `slack-user-names.json`: names of people the app has looked up.
- `slack-search-history.json`: Ask Slack history. Up to 50 questions per Slack
  workspace and user, with their filters, **and their results and answers**:
  up to 400 KB per result and 10 MB per workspace and user. When it is full
  the oldest results go first; their questions stay. Delete one entry with ×
  in **History**, or all of them with **Clear history**.

## Verify

- The Slack chip no longer shows **Connect**. With unread items it shows a
  count.
- With an app-level token, the chip's menu has no **⚡ Enable real-time**
  button. While the menu lists cards, **⚡ live** shows beside Notifications;
  with no cards there is no header to show it in.
- Press `m`: your channels and DMs load.
- Press `?`: the line under the filters reads `Search scope: Public channels,
  private channels, DMs, group DMs`. A missing search scope is left out of
  that list.
- `node scripts/secrets.mjs status` prints `slack.userToken source=store`
  (and `slack.appToken` if you added one). It prints names, never values.

If something is off, see [troubleshooting](../troubleshooting.md).

## Disable

1. Using the relay? Roll it back first, in the order
   [its README](../../cloudflare/slack-relay/README.md#runbook) gives: remove
   the relay pair from the store and from `.env.local` (`node
   scripts/secrets.mjs unset slack.relayUrl slack.relayToken
   --update-existing-env-line .env.local --state-dir <the service's state
   dir>`), restart, then turn Socket Mode back on. Tear the Worker down after
   that if you like. Deleting only the lines leaves the server on the relay,
   because the stored pair still answers.
2. Delete any `SLACK_API_TOKEN` (or `SLACK_API_KEY`) and `SLACK_APP_TOKEN`
   lines from `.env.local`, and restart the server if you removed one. While
   any Slack token or relay line is set, Disconnect changes nothing and names
   the line to remove.
3. Click the Slack chip and choose **Disconnect Slack…** at the bottom of its
   menu, then **Disconnect**. The chip shows **Connect** again; no restart is
   needed.
4. Disconnect never revokes anything at Slack. To revoke the tokens there,
   uninstall or delete the app at <https://api.slack.com/apps>.

**What Disconnect removes:** the user and app-level tokens (and a stored relay
URL and token) from `secrets.json` and from its backup and corrupt copies;
Slack's cards; `slack-user-names.json`, `slack-search-history.json` and the
Wake watch list (`slack-wake-watches.json`). It resets
`slack-notifications.json`. It keeps your WAKE tasks and the copies in
`backups/` that were taken before a format change. If a file cannot be
removed, a card names it.

As a fallback, `node scripts/secrets.mjs unset slack.userToken
slack.appToken` followed by a restart removes the two tokens only; the files
above and the backup copies stay.
