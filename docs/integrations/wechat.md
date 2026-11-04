# WeChat

A top-bar chip that shows WeChat's unread count: the same badge WeChat puts on
its Dock icon. It needs no special permission and reads nothing else. macOS
only. Off by default.

## What you get

- A chip in the top bar with the number on WeChat's Dock icon (`99+` or `•`
  when that is what the icon shows).
- Click the chip to bring WeChat to the front. There is no list of chats: the
  badge carries no chat names.
- The chip is hidden when nothing is unread, when WeChat is not running and
  when it is not installed.
- A red `!` ("Can't read WeChat") when the badge cannot be read: the macOS
  tool that reports it keeps failing, or a macOS update changed its output. A
  failed read never shows as "nothing unread".
- With two WeChat accounts open at once, the chip adds up both badges.

Why so little: WeChat for Mac 4.x encrypts its local databases, so scriptorium
does not try to read chats. It counts whatever WeChat counts; which chats that
includes (muted ones, for example) is WeChat's choice. If WeChat shows no badge
on its Dock icon, the chip shows nothing either.

## Requirements

- macOS.
- WeChat for Mac in `/Applications` or `~/Applications`, signed in and
  running.
- No Full Disk Access and no Accessibility permission.
- The server running as your main instance: `npm start` with the default
  state dir and port, or the service `scripts/service.sh install` sets up. On
  a dev or other isolated instance the flag alone does nothing: that instance
  reads only a test fixture.

## Setup

1. Add this line to `.env.local` (or set it in the shell or the service
   plist):

   ```sh
   SCRIPTORIUM_WECHAT=1
   ```

2. Restart the server: Ctrl-C and run the same `npm start` command again
   (with any shell-only flags), or `scripts/service.sh restart`
   (`npm run restart`) when it runs as a service.

## Scopes and data

What scriptorium reads:

- WeChat's Dock badge, through macOS's `lsappinfo` tool:
  `lsappinfo -all info -only pid -only StatusLabel com.tencent.xinWeChat`.
  When WeChat runs more than one instance it lists them with
  `lsappinfo find bundleid=com.tencent.xinWeChat` and reads each one.
- Whether `WeChat.app` exists in `/Applications` or `~/Applications`.

How often: the chip asks every 10 seconds while a scriptorium page is open, and
the server runs `lsappinfo` at most once every 5 seconds.

What it never reads: WeChat's databases, chat names or message text.

What leaves your Mac: nothing. What is stored: nothing. The count is not written
to disk and there are no notification cards for WeChat.

What a click does: `open -b com.tencent.xinWeChat`.

## Verify

1. Start the server and look at its boot log: the terminal running
   `npm start`, or `<state dir>/logs/service.out.log` for the service. The
   `[features]` line should contain `wechat=on(env=1)`.
   `wechat=off(no-fixture)` means the server is not your main instance.
2. Leave a WeChat message unread so that WeChat's Dock icon shows a badge.
   Within about 10 seconds the chip shows the same number.
3. Click the chip. WeChat comes to the front.

## Disable

Remove the `SCRIPTORIUM_WECHAT` line and restart the server. The chip
disappears and the server stops running `lsappinfo`.
