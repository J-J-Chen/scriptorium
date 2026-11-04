# WhatsApp

A top-bar chip that counts your unread WhatsApp messages. scriptorium reads the
chat database that WhatsApp for Mac keeps on your disk, read-only. It never
talks to WhatsApp's servers and never sends anything. macOS only. Off by
default.

## What you get

- A chip in the top bar with your unread message count and, when someone
  @-mentions you in a group, an `@` count. The chip is hidden when nothing is
  unread, when WhatsApp for Mac is not running and when it is not installed.
  It shows counts only, never a chat name or message text.
- Click the chip for a list of unread chats: each chat's name, whether it is
  a direct message or a group, and its counts. The newest chat also shows a
  short preview of its latest incoming message. Click a chat to open it in
  WhatsApp.
- A red `!` ("Can't read WhatsApp") when the read fails: macOS blocked it (see
  Full Disk Access below), or a WhatsApp update changed its database layout. A
  failed read never shows as "nothing unread".
- Muted and archived chats, status updates and channels are left out.
- A chat leaves the list once you read it in WhatsApp. There is no dismiss
  button, and the chip never raises an OS notification.

## Requirements

- macOS.
- WhatsApp for Mac (the desktop app), signed in and linked to your phone.
- The `sqlite3` command. macOS includes one at `/usr/bin/sqlite3`.
- Full Disk Access for the server process (see Setup).
- The server running as your main instance: `npm start` with the default
  state dir and port, or the service `scripts/service.sh install` sets up. On
  a dev or other isolated instance the flag alone does nothing: that instance
  reads only test fixtures.

## Setup

1. **Turn the flag on.** `SCRIPTORIUM_WHATSAPP=1` is a shell-only setting. A
   line in `.env.local` is ignored with a warning, because every dev and test
   server of the checkout reads that file. Set it where the server starts:
   - Started by hand: `SCRIPTORIUM_WHATSAPP=1 npm start`
   - As a service, when you install it:
     `scripts/service.sh install --env SCRIPTORIUM_WHATSAPP=1`
   - As a service that is already installed: add the key to its plist, then
     reload. `local.scriptorium` is the default label; use yours if you set
     `SCRIPTORIUM_SERVICE_LABEL`.

     ```sh
     plutil -insert EnvironmentVariables.SCRIPTORIUM_WHATSAPP -string 1 \
       ~/Library/LaunchAgents/local.scriptorium.plist
     scripts/service.sh reload
     ```

2. **Grant Full Disk Access.** WhatsApp keeps its database in a protected
   folder, so macOS blocks the read until you allow it. Until then the chip
   shows a red `!`. Click it: the banner names the exact `node` binary that
   needs access (`<path> needs Full Disk Access`) and has an **Open Privacy &
   Security** button.
   - In System Settings > Privacy & Security > Full Disk Access, click `+`,
     press Cmd-Shift-G, paste that path and turn the switch on.
   - If you start the server from a terminal app with `npm start`, macOS
     usually checks that terminal app instead of `node`. Give the terminal
     app Full Disk Access in that case.
   - The grant belongs to one binary. After a Node upgrade (for example
     `brew upgrade node`) the new binary needs it again. See
     [Troubleshooting](../troubleshooting.md).
   - If the chip stays red after you grant access, restart the server.

Full Disk Access is not limited to WhatsApp: it lets that binary read all of
your protected files. Grant it only if you are comfortable with that.

## Scopes and data

What scriptorium reads, all on your Mac:

- WhatsApp's database,
  `~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite`,
  opened read-only with `sqlite3 -readonly`. It reads the unread chats, their
  names, their unread and mention counts, and the newest unread message of
  each chat.
- Your own WhatsApp ID from the app's shared preferences file in the same
  folder, to count @-mentions of you.
- Whether WhatsApp is running (`pgrep -x WhatsApp`), and the app's version
  from `/Applications/WhatsApp.app` when its database layout looks changed.

How often: at most one database read every 5 seconds. The chip asks every 10
seconds while a scriptorium page is open, and the notification store every 15
seconds.

What leaves your Mac: nothing. There is no network traffic.

What is stored:

- Message text is never written to disk. The previews live only in the
  server's memory and in its local API response to your browser.
- Each unread chat is also a low-priority card in the notification store,
  `notifications.json` in the state dir. A card holds the chat's WhatsApp ID
  (for a one-to-one chat this contains the contact's phone number), its name
  and its counts.

What a click does: a chat with a phone number opens
`whatsapp://send?phone=<number>`; any other chat just brings WhatsApp to the
front (`open -b net.whatsapp.WhatsApp`). **Open Privacy & Security** opens the
Full Disk Access settings pane.

## Verify

1. Start the server and look at its boot log: the terminal running
   `npm start`, or `<state dir>/logs/service.out.log` for the service. The
   `[features]` line should contain `whatsapp=on(env=1)`.
   `whatsapp=off(no-fixture)` means the server is not your main instance;
   `whatsapp=off(default)` means it did not see the flag;
   `whatsapp=off(plugin-unavailable)` means this is not macOS, and
   `whatsapp=off(plugin-failed)` means the plugin failed to load (see the
   `[plugins]` line).
2. Leave a WhatsApp message unread. Within about 10 seconds the chip shows its
   count. Click the chip to see the chat.
3. Quit WhatsApp for Mac. Within about 10 seconds the chip hides.

## Disable

1. Remove `SCRIPTORIUM_WHATSAPP` from the shell or the service plist and
   restart. For the service:

   ```sh
   plutil -remove EnvironmentVariables.SCRIPTORIUM_WHATSAPP \
     ~/Library/LaunchAgents/local.scriptorium.plist
   scripts/service.sh reload
   ```

   The server stops reading WhatsApp's database and the chip disappears.
2. If you granted Full Disk Access only for this, turn it off again in System
   Settings > Privacy & Security > Full Disk Access.
