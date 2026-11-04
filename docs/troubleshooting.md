# Troubleshooting

Each entry says what you see, why it happens and what to do. The messages are
quoted as the app prints them; `<...>` marks a part that differs on your
machine.

## Look here first

- `npm run doctor` checks this checkout without changing anything: Node, git,
  zsh, the agent CLIs, `gh`, the optional tools, the state dir, the instance
  lock's holder, the port and the service. Only a missing requirement fails it.
- `npm run doctor -- --paths` prints where this install keeps its state, logs
  and service plist.
- `scripts/server.sh status` is read-only: the service label (loaded? pid), the
  plist, the instance lock, the running mode and the terminal daemons.
- The server log depends on how you started the server:
  - `npm start`: the terminal you started it in.
  - `scripts/server.sh start` with no service installed:
    `<state dir>/logs/server.log`.
  - the service (`scripts/service.sh install`):
    `<state dir>/logs/service.out.log` for the boot lines and
    `<state dir>/logs/service.err.log` for errors. `scripts/service.sh logs`
    prints the last 200 lines of the error log (`-f` follows it).
  - Past 10 MiB the server moves a log's older part to `<log>.1` beside it
    ([log rotation](operations.md#log-rotation)): look there for older lines.

## The server refuses to start: `[instance-lock] refused`

**What you see.** `npm start` exits at once with:

```
[instance-lock] refused: state dir <dir> is held by pid <N> (port <port>, root <checkout>, mode <mode>); stop it or set SCRIPTORIUM_STATE_DIR
```

**Why.** Only one server may use a state dir, and pid `<N>` is a running
server that already uses this one. Often it is your service, or an `npm start`
in another terminal. Fresh clones all use the same per-user state dir unless
you set `SCRIPTORIUM_STATE_DIR`. A server that crashed does not cause this:
its lock clears on the next start.

**What to do.**
- To use the running server, run `npm run open` in its checkout (it reads the
  port from the lock); `npm run open -- --state-dir <dir>` for another state
  dir.
- To restart it, run `scripts/server.sh restart` in the checkout it runs
  from (the `root` in the message).
- To stop a server you started by hand, press Ctrl-C in its terminal, or run
  `scripts/server.sh stop` in that checkout.
- To run a second, separate server, give it its own state dir and port:
  `scripts/dev.sh`, or `SCRIPTORIUM_STATE_DIR=<dir> PORT=<free port> npm start`.
  It has its own workspaces and terminals, and shows a dev badge (next entry).
- If the service's error log repeats this line, a server you started by hand
  holds the state dir, and launchd keeps retrying. Stop the hand-started one.

## A `dev` or `isolated` badge in the top bar

**What you see.** A small pill on the right of the top bar reads
`dev :<port>` or `isolated`. Hover it to see why. If you set up Slack, it does
not connect, and the server log has a line like `Slack Web API and Socket Mode
disabled for isolated state (this instance is dev: ...).`

**Why.** Only the primary instance uses your real accounts. The mode comes
from `SCRIPTORIUM_MODE` (`primary`, `dev` or `probe`), which is read only from
the shell or the service plist. When it is unset, a server started from a
linked git worktree runs as `dev` (`isolated` on the pill); any other checkout
is primary. `scripts/dev.sh` sets `dev`. A server that is not primary:
- reaches only loopback test servers, not Slack, Linear, Google or Anthropic
  (unless a dev server's shell sets `SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1`; then
  Connect in that server),
- ignores credential and integration lines in `.env.local`,
- answers the Restart button with `Restart only applies to the primary
  instance`,
- runs most opt-in features only with a test fixture or a fake binary.

**What to do.** On a dev server this is expected. If this is your everyday
server, run it from the main checkout, not a worktree, or set
`SCRIPTORIUM_MODE=primary` in the shell that starts it or in the service plist.
`scripts/service.sh install` sets it for you. A `SCRIPTORIUM_MODE` line in
`.env.local` is ignored. More:
[Instance mode](reference/environment.md#instance-mode-scriptorium_mode).

## The page says "This tab is not authorized"

**What you see.** Instead of the app, a short page: `This tab is not
authorized. Run npm run open in the checkout to open an authorized tab.`

**Why.** The server enforces its API token (`SCRIPTORIUM_API_AUTH`, `enforce`
unless set), and this browser has no valid token cookie: a new browser or
profile, a cleared cookie jar, another host name (`localhost` and `127.0.0.1`
keep separate cookies), or the server just switched to enforce, which starts a
fresh token ring.

**What to do.** Run `npm run open` in the checkout the server runs from. It
opens a link that works once, for 60 seconds. For a server on another state
dir (a `scripts/dev.sh` instance prints this line): `npm run open -- --state-dir
<dir>`. `npm run open -- --print` prints the link instead, to paste into
another browser or hand to a headless one. The link opens `localhost`; for a
tab on `127.0.0.1` or a `SCRIPTORIUM_BASE_URL` name, add `--host <name>`. Pass
options after `--`: `npm run open --print` hands `--print` to npm, and the
script refuses to run.

## "Session expired: run npm run open"

**What you see.** A banner at the top of an open tab, after a restart.

**Why.** The restarted server no longer accepts the tab's token, so waiting
will not fix it. That happens when the server switched to enforce (a fresh
ring), or its state dir changed.

**What to do.** Run `npm run open`, as in the entry above. The new tab works;
close the old one.

## A tool or hook gets 401 `auth-required`

**What you see.** A script, `curl` or hook against the server's `/api` gets
`401` with `{"ok":false,"error":{"code":"auth-required",...}}`. The server log
counts these as `[api-auth] refused class=<c> path=<prefix> n=<count>`.

**Why.** The request carried no API token. Browsers carry it as a cookie;
everything else sends the `x-scriptorium-token` header from
`<state dir>/api-token.header` (0600, rewritten each boot).

**What to do.** Send the header from the file, which keeps the token out of
your command line: `curl -H @<state dir>/api-token.header
http://127.0.0.1:<port>/api/config`. The repo's tools (`scripts/server.sh
status`, `scripts/service.sh`, `npm run doctor`, `scripts/settings.mjs`) do
this already. A terminal from before the server sent the token has until 14
days after enforcement started: close and reopen the terminals the "predate
the API token" notification lists.

## A setting in `.env.local` has no effect

**What you see.** You set something in `.env.local`, restarted, and nothing
changed, or a value seems cut short.

**Why.** One of these:
- **An inline `#` comment.** In a value without quotes, a `#` at the start or
  after a space starts a comment:

  | line | value |
  |---|---|
  | `KEY=a #b` | `a` |
  | `KEY=#b` | empty |
  | `KEY=a#b` | `a#b` |
  | `KEY="a #b"` | `a #b` |

- **The shell wins.** A variable already set in the shell or plist that
  starts the server wins over the file, even when it is set to empty.
- **A shell-only name.** `PORT`, `SCRIPTORIUM_STATE_DIR`, `SCRIPTORIUM_MODE`
  and the other names listed as shell-only in the
  [environment reference](reference/environment.md) are never read from
  `.env.local`. The app shows a card titled "An env file line is not used as
  written", and the log has a `[config]` line for each such name.
- **A credential on a server that is not primary.** Tokens and keys in
  `.env.local` are read only by the primary instance (see the badge entry
  above).
- **No restart.** The file is read when the server starts.

**What to do.** Quote a value that holds ` #` or starts with `#`. Then
restart the server: Ctrl-C and run the same `npm start` command again (with
any shell-only flags), or `scripts/service.sh restart` (`npm run restart`)
when it runs as a service. `npm run config:gen -- --precheck` lists every name your
env files and shell set, with a class such as `ok`, `forbidden` or `invalid`.
It never prints a value.

## New terminals fail: `posix_spawnp failed`

**What you see.** New terminals do not start, or close at once. The terminal's
daemon log, `<state dir>/ptyhost/<terminal id>.log`, shows
`posix_spawnp failed`. If other terminal apps also fail to open a new window
or tab, the whole system is out of pseudo-terminals (ptys).

**Why (usually).** The system's pty table is full. macOS allows 511 by default
(`sysctl kern.tty.ptmx_max`). Each scriptorium terminal holds one through a
small daemon process. The daemons outlive the server on purpose, so terminals
survive a restart. Daemons whose server is gone keep their ptys too: a stopped
dev server, a deleted worktree, a test run that was killed.

To check:

```sh
ls /dev/ttys* | wc -l        # ptys in use
sysctl kern.tty.ptmx_max     # the limit
pgrep -f ptyhost.js | wc -l  # scriptorium terminal daemons
pgrep -fl ptyhost.js         # each daemon's --transcript names its state dir
```

**What to do.** Close terminals you no longer need. For daemons of a state dir
whose server is gone, start that server again (it takes them back), or end them
all with `pkill -f <that state dir>`. That ends those shells and everything
running in them. Never run it on the state dir of the server you are using: it
ends that server and all its terminals. On the primary instance, the leak
monitor shows a card titled `<N> leaked terminal daemons` when it finds such
daemons.

**The other cause.** The terminal module's `spawn-helper` is not executable (a
broken install). `node restart-preflight.js`, run in the checkout, checks the
install; a `native terminal module` failure prints a `Remedy:` line, usually
`npm rebuild @homebridge/node-pty-prebuilt-multiarch`. Run it in your main
checkout (not in a worktree), then restart the server.

## Notifications cannot be clicked

**What you see.** macOS notifications appear, but clicking one does not open
the app at that item (it may open Script Editor). The app shows a card titled
"Install terminal-notifier for clickable alerts".

**Why.** On macOS, scriptorium sends notifications through
`terminal-notifier`, which can open a link when clicked. Without it, the server
falls back to `osascript`, whose notifications cannot link back.

**What to do.** Run `brew install terminal-notifier`, then restart the server:
it remembers a missing `terminal-notifier` until it restarts. The server looks
in `/opt/homebrew/bin` and `/usr/local/bin`, then on its `PATH`. The service
runs with a short `PATH`, so for a copy anywhere else set
`SCRIPTORIUM_NOTIF_OS_BIN=<path>` in `.env.local`. `npm run doctor` lists
`terminal-notifier` under the optional tools. If no notification appears at
all, check that terminal-notifier is allowed in System Settings, Notifications.

## WhatsApp: "Can't read WhatsApp" after a Node upgrade

**What you see.** The WhatsApp chip turns red and reads "Can't read WhatsApp".
Its dropdown says "macOS stopped letting Scriptorium read it" and
`<node path> needs Full Disk Access`.

**Why.** The chip reads WhatsApp's local chat database, which macOS protects
with Full Disk Access. macOS grants that permission to one Node binary. A Node
upgrade, for example through Homebrew, puts a new binary at a new path, and
the new one has no grant.

**What to do.** Click **Open Privacy & Security** in the dropdown, or open
System Settings, Privacy & Security, Full Disk Access. Add the path the
dropdown names (in the file dialog, Cmd-Shift-G lets you paste a path) and make
sure its switch is on. If the chip still shows the error after a few seconds,
restart the server. You need to do this again after each Node upgrade. See
[WhatsApp](integrations/whatsapp.md).

## Reviews: "GitHub rate limit"

**What you see.** The Reviews page or its queue says
`GitHub rate limit · resets <HH:MM>` or `GitHub rate limit reached`, and the
top-bar chip says `GitHub rate limit`.

**Why.** Reviews reads GitHub through the `gh` CLI. Every `gh` call made with
your account shares one quota of 5,000 requests an hour, and search has its own
limit of 30 a minute. Another tool that calls `gh` in a loop, such as a script
or a coding agent, can use the hour's quota up.

**What to do.** Wait. Reviews makes no GitHub calls until the reset time it
shows, then resumes by itself. `gh api rate_limit --jq .resources.core` shows
what is left and when it resets (Unix seconds); that call does not count
against the quota. If it keeps happening, find the other heavy user of `gh`.
See [GitHub reviews](integrations/github-reviews.md).

## Slack: "Slack stopped sending live events"

**What you see.** Slack cards arrive minutes late, and a card titled "Slack
stopped sending live events" appears. Slack may also have emailed you that
your app's event subscriptions were turned off.

**Why.** With Socket Mode, Slack delivers events only while your server is
connected. When no connection is open for about an hour (the Mac was asleep,
or the server was stopped), Slack's deliveries fail, and Slack can turn the
app's events off. Only you can turn them back on. Until then, scriptorium falls back
to slower periodic reads.

**What to do.** Follow the card's **Open Event Subscriptions** link (or open
your app at `https://api.slack.com/apps`, then Event Subscriptions) and turn
events back on. The card clears when the next event arrives. To keep this from
happening, run the [Slack events relay](../cloudflare/slack-relay/README.md):
an always-on Cloudflare Worker that accepts Slack's deliveries while your Mac
sleeps. With the relay in use, the same card means the relay itself was
unreachable for that hour. See [Slack](integrations/slack.md).

## Restart button: "Not running under the service"

**What you see.** The **Restart server** button (in the Requests console,
which `SCRIPTORIUM_REQUESTS=1` turns on) answers:

```
Not running under the service <label>; restart with scripts/server.sh restart, or install it with scripts/service.sh install.
```

**Why.** The button asks launchd to restart the service with the label
`SCRIPTORIUM_SERVICE_LABEL` names (default `local.scriptorium`). It works only
when the server is that label's running job. It is not when:
- you started the server by hand (`npm start`, or `scripts/server.sh start`
  with no service installed);
- you are on Linux, where there is no service support yet.

A service that `scripts/service.sh install` set up always knows its own label,
even one picked with `--label`: the plist sets `SCRIPTORIUM_SERVICE_LABEL`.

**What to do.** Restart by hand, with the same settings you started it with:
Ctrl-C and run the same `npm start` command again, shell-only flags included
(for example `SCRIPTORIUM_REQUESTS=1 npm start`). `npm run restart`
(`scripts/server.sh restart`) also works on a hand-started server: it runs the
same "does the code load" check, stops the server and starts it again in the
background, with the environment of the shell you run it from, so export the
shell-only flags in that shell first. For a working button on macOS, install
the service with `scripts/service.sh install` (add `--env
SCRIPTORIUM_REQUESTS=1`). If you installed it with `--label <label>`, a
`SCRIPTORIUM_SERVICE_LABEL=<label>` line in `.env.local` lets the
`scripts/server.sh` and `scripts/service.sh` commands find it; the button
does not need it. `scripts/server.sh status` shows the label, whether launchd
has it loaded and its pid.

## `scripts/service.sh reload` printed a recovery line

**What you see.** The reload ends like this (the middle line appears only when
nothing was stopped yet):

```
reload failed: <reason>
<label> was not booted out.
If launchd label <label> is not loaded now (launchctl print gui/<uid>/<label> fails), load it again with:
  launchctl bootstrap gui/$(id -u) "<plist>"
```

**Why.** `reload` applies your edits to the service plist. It checks the
plist's syntax, checks that the code loads under the plist's settings, stops
the service, waits up to 30 s for launchd to let go of it, loads it again
(retrying 3 times), then waits 20 s for the new server to answer as that
service. The reason names the step that failed:

| reason | meaning |
|---|---|
| `the plist does not lint: ...` | The plist has a syntax error. Nothing was stopped. |
| `the preflight refused the code the plist runs` | The code would not load. The output above names the check and a `Remedy:`. Nothing was stopped. |
| `launchd still has <label> 30 s after its bootout` | The old job did not go away in time. |
| `launchctl bootstrap failed 4 times` | launchd would not load the plist. |
| `loaded, but no new bootId on http://127.0.0.1:<port>/api/config within 20 s ...` | The service started but did not answer. It may be crashing at start. |
| `loaded, but port <port> answers with bootId ..., not as label <label>'s job ...` | Another process holds the port or the state dir. |

**What to do.**
1. If the output says `<label> was not booted out`, your server still runs as
   before. Fix the reason, then run `scripts/service.sh reload` again.
2. Otherwise run `launchctl print gui/$(id -u)/<label>`. If it fails, the
   service is not loaded, and it will not start at login either. Run the
   printed `launchctl bootstrap` line.
3. If it is loaded but did not answer, `scripts/service.sh logs` shows why, and
   `scripts/server.sh status` shows who holds the lock and the port. A server
   you started by hand on the same state dir is a common cause (see the first
   entry).

`scripts/service.sh install` prints the same recovery line when it fails
while stopping or loading the service.

## Still stuck

Open an issue with what you did, what you saw, and the output of
`npm run doctor`. Remove anything private from the output first, such as paths
under your home directory. For a security problem, follow
[SECURITY.md](../SECURITY.md) instead of opening an issue.
