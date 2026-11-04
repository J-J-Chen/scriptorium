# Gmail and Google Calendar

Two top-bar chips that share one Google sign-in. You bring your own OAuth
client from a Google Cloud project, so no third party sits between scriptorium
and Google.

## What you get

- **The Gmail chip**: your unread inbox mail, grouped by thread (the newest
  25 messages that match `in:inbox is:unread`). Each card has **Mark read** and
  **Trash**, which act in Gmail. The × hides a card here only and leaves the
  mail unread.
- Clicking a card on macOS brings your open Gmail tab to the front, in a
  Chrome-family default browser, through AppleScript. macOS may ask once for
  Automation permission. Otherwise the click opens a new tab.
  `SCRIPTORIUM_GMAIL_OPEN_NATIVE=0` turns the AppleScript off.
- **The Calendar chip**: today's next two timed events, from every calendar in
  your Google Calendar list (declined events are left out). Click it for a day
  view you can page a day at a time. Your popup reminders show as in-app
  reminders. Calendar is read-only.
- Each chip has a Do Not Disturb bell that silences its alerts but keeps the
  cards.

To count different mail, set `GMAIL_NOTIF_QUERY` in `.env.local` to any Gmail
search (for example `category:primary in:inbox is:unread`).

## Requirements

- A Google account.
- A Google Cloud project you can configure (an existing one is fine).
- A browser that can reach the server at `http://localhost:<port>`: Google
  sends you back to `http://localhost:<port>/api/gmail/oauth/callback` after
  you approve.

## Setup

In the [Google Cloud console](https://console.cloud.google.com/), in your
project:

1. Enable the [Gmail API](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
   and the [Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com).
2. Set up the [OAuth consent screen](https://console.cloud.google.com/apis/credentials/consent):
   user type **External**, publishing status **Testing**. Under **Test users**,
   add the Google account you will connect.
3. Open [Credentials](https://console.cloud.google.com/apis/credentials) →
   **Create credentials → OAuth client ID**, application type **Desktop app**.
   A Desktop client accepts a redirect to `localhost` on any port, so you
   register no redirect URI.
4. Copy the client ID (it ends in `.apps.googleusercontent.com`) and the client
   secret.

In scriptorium:

5. Click **Connect** on the Gmail chip. Paste the client ID and secret and
   click **Save**. They are stored in `secrets.json` in your state dir.
6. Click **Authorize Gmail**. A new tab opens Google's consent page. Sign in as
   the test user and approve. Google may warn that it has not verified the app;
   it is your own client, so continue. The tab says `Google connected as
   <your address>` and closes. Finish within 10 minutes, or start again.

One consent covers both chips. If the Calendar chip still shows **Connect**,
click it and authorize once more.

You can put the client in `.env.local` instead (`GMAIL_OAUTH_CLIENT_ID`,
`GMAIL_OAUTH_CLIENT_SECRET`; the primary reads them). You still authorize from
the chip.

**About Testing.** Google expires the sign-in of an app in Testing after 7
days. When that happens the Gmail chip shows **Connect** again; click it,
then **Authorize Gmail**.

## Scopes and data

| scope | used for |
|---|---|
| `https://www.googleapis.com/auth/gmail.modify` | list unread mail, read each message's sender, subject and snippet, mark read, move to trash |
| `https://www.googleapis.com/auth/calendar.readonly` | list your calendars and read their events |

`gmail.modify` is the narrowest scope that allows mark read and trash. It does
not allow permanent deletion. scriptorium reads message metadata (From,
Subject) and Gmail's short snippet, never message bodies. Nothing writes to
your calendar.

**When it reads.** The server checks Gmail about every 15 seconds, even with
no tab open. Calendar is read while a tab is open, and cached for a minute.

**What leaves your machine:** requests to Google only:
`accounts.google.com` (the consent page, in your browser),
`oauth2.googleapis.com` (tokens), `gmail.googleapis.com` and
`www.googleapis.com` (Calendar).

**What stays on your machine**, in the state dir (see
[Where your data lives](../../README.md#where-your-data-lives)):

- `secrets.json`: the client ID and secret, and the refresh token with your
  address and the granted scopes. The short-lived access token stays in
  memory.
- `notifications.json`, `notifications-history.json`: the cards (sender,
  subject, snippet).
- `gmail-notifications.json`: the IDs of mail you hid with ×.
- `notifications-gcal-dnd-occurrences.json`: a bounded record of when each
  event reminder was first seen, for Do Not Disturb.

## Verify

- The Gmail chip no longer shows **Connect**. With unread mail it shows a
  count.
- The Calendar chip shows your next events. With none left today, its
  tooltip reads "Calendar — nothing more today".
- `node scripts/secrets.mjs status` prints `google.refreshToken source=store`.
- `node scripts/secrets.mjs get google.refreshToken --field email` prints the
  address you connected.

If something is off, see [troubleshooting](../troubleshooting.md).

## Disable

1. To forget the OAuth client too, and you put it in `.env.local`, delete the
   `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET` lines and restart
   the server first. While they are set, a Disconnect that forgets the client
   changes nothing and names the lines.
2. Right-click the Gmail chip, or click the Calendar chip, and choose
   **Disconnect Google…** at the bottom of the menu, then **Disconnect**
   (before you have authorized, click the Gmail chip instead). One
   Disconnect covers both chips, and they show **Connect** again. Tick
   **Forget client credentials** to remove the client ID and secret as well;
   without it the client stays saved, and reconnecting needs only **Authorize
   Gmail**. No restart is needed.
3. Disconnect never revokes anything at Google. To remove the app's access
   there, go to <https://myaccount.google.com/permissions>. Doing only this
   also stops the reads: the next token refresh fails, and the server drops
   its stored refresh token.

**What Disconnect removes:** the refresh token (and, with **Forget client
credentials**, the client ID and secret) from `secrets.json` and from its
backup and corrupt copies; the Gmail and Calendar cards;
`gmail-notifications.json`, `notifications-gcal-dnd-occurrences.json` and
`gmail-oauth.json`, a token file from older versions. It keeps your WAKE tasks
and the copies in `backups/` that were taken before a format change. If a
file cannot be removed, a card names it.

As a fallback, `node scripts/secrets.mjs unset google.clientId
google.clientSecret google.refreshToken` followed by a restart removes the
credentials only; the files above and the backup copies stay.
