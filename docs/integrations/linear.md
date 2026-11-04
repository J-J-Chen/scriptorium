# Linear

Your Linear inbox and assigned tickets inside scriptorium, through a personal
API key.

## What you get

- **The Linear chip** in the top bar: your unread Linear inbox notifications.
  Clicking a card opens the ticket in Linear and marks the notification read
  there. The × hides a card here only and leaves it unread in Linear.
- **Inbox** (`a`): your Linear inbox with ticket details. `d` marks a
  notification read in Linear.
- **Plan** (`z`): the tickets assigned to you. Expand one to read it.
- From Plan and Inbox you can post a comment on a ticket and add or remove
  your emoji reactions.
- **Workspace tickets**: paste a Linear URL or ID into a workspace's settings
  (`p`) and the app looks the ticket up.
- OS notifications for assignments and mentions while no scriptorium tab has
  focus. The chip's bell silences Linear's alerts and keeps the cards.
- **Optional**: Linear links open the desktop app
  (`SCRIPTORIUM_LINEAR_DESKTOP_OPEN=1`, macOS), and a ticket's terminal can
  start in that ticket's git worktree (`SCRIPTORIUM_TICKET_WORKTREES=1`; the
  repo is the workspace's, set in its settings popup, else its team's, set
  through the API, else `SCRIPTORIUM_TICKET_WORKTREES_REPO` or
  `SCRIPTORIUM_DEFAULT_PROJECT_DIR`, then the base dir).

Key reference: [keybindings](../keybindings.md).

## Requirements

- A Linear account that can create a personal API key.

## Setup

1. In Linear, open **Settings → API** (<https://linear.app/settings/api>).
2. Under **Personal API keys**, create a key and copy it (`lin_api_…`).
3. In scriptorium, click **Connect** on the Linear chip. Paste the key
   and click **Connect**. The server checks it with Linear, then stores it in
   `secrets.json` in your state dir.

You can put the key in `.env.local` instead (`LINEAR_API_KEY`, or the older
`LINEAR_API_TOKEN`; the primary reads it). A value there wins over the stored
one, and Connect refuses a different key while that line is set.

Links built from a bare ticket ID use your workspace's URL slug, which the app
learns from the API. Set `LINEAR_WORKSPACE` in `.env.local` to pin it.

## Scopes and data

The key acts as you, with your Linear access. scriptorium reads your
notifications, your assigned tickets and the tickets you open. It writes to
Linear only when you act:

| you | Linear call |
|---|---|
| open a card, or press `d` in Inbox | `notificationUpdate` (sets the notification's read time) |
| post a comment | `commentCreate` |
| add or remove a reaction | `reactionCreate` / `reactionDelete` (only your own reactions) |

A write is never retried, so a timeout cannot post a comment twice.

**When it reads.** The server checks your notifications about every 15
seconds, even with no tab open. Plan and Inbox read when you open them, from
short caches (under a minute).

**What leaves your machine:** GraphQL requests to `api.linear.app`, with your
key. Custom emoji images come from `uploads.linear.app`, the only other host
that receives the key.

**What stays on your machine**, in the state dir (see
[Where your data lives](../../README.md#where-your-data-lives)):

- `secrets.json`: the API key.
- `notifications.json`, `notifications-history.json`: the cards (title and
  summary).
- `linear-notifications.json`: the IDs of notifications you hid with ×.

## Verify

- The Linear chip no longer shows **Connect**. With unread notifications it
  shows a count.
- Press `z`: your assigned tickets load.
- `node scripts/secrets.mjs status` prints `linear.apiKey source=store`.

If something is off, see [troubleshooting](../troubleshooting.md).

## Disable

1. Delete any `LINEAR_API_KEY` or `LINEAR_API_TOKEN` line from `.env.local`,
   and restart the server if you removed one. While such a line is set,
   Disconnect changes nothing and names the line to remove.
2. Right-click the Linear chip (a left click opens Inbox) and choose
   **Disconnect Linear…** at the bottom of its menu, then **Disconnect**. The
   chip shows **Connect** again; no restart is needed.
3. Disconnect never revokes anything at Linear. To revoke the key itself,
   delete it under **Settings → API** in Linear.

**What Disconnect removes:** the key from `secrets.json` and from its backup
and corrupt copies, Linear's cards, and `linear-notifications.json`. It keeps
your WAKE tasks and the copies in `backups/` that were taken before a format
change. If a file cannot be removed, a card names it.

As a fallback, `node scripts/secrets.mjs unset linear.apiKey` followed by a
restart removes the key only; the files above and the backup copies stay.
