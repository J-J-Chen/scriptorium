# scriptorium

[![ci](https://github.com/J-J-Chen/scriptorium/actions/workflows/ci.yml/badge.svg)](https://github.com/J-J-Chen/scriptorium/actions/workflows/ci.yml)

scriptorium is a workspace for coding agents and shells that runs in your
browser. It is a small Node server on your own machine and a page at
<http://localhost:3777>. Each **workspace** holds terminals, file windows and
browser tabs, laid out as one large window with a stack beside it.

![A scriptorium workspace: a Markdown file window beside a stack of two terminals, with the workspace tabs on top and the workspace list on the left](docs/images/hero.png)

- **Terminals that stay up.** Each terminal runs in its own background process
  and writes its output to disk, so it survives a page reload and a server
  restart. After a reboot it comes back with its history, and the agent that
  was running in it is resumed.
- **Agent-aware.** When Claude Code, Codex or the Cursor CLI runs in a
  terminal, the window shows whether the agent is working, waiting for you or
  done, and you get a notification when it needs you.
- **File windows** for text, code, Markdown, PDFs and images, and an embedded
  browser tab.
- **Keyboard first.** NORMAL and EDIT modes, like vim. The mouse works too.
- **Optional integrations**, all off until you set them up: Slack, Gmail and
  Calendar, Linear, GitHub review requests, WhatsApp and WeChat unread counts,
  and a usage bar for your Codex, Claude and Cursor limits.

## Platform support

| Platform | Support |
|---|---|
| macOS | Supported. This is where scriptorium is built and tested. |
| Linux | Best effort. Less tested, and the macOS-only features (WhatsApp, WeChat, opening desktop apps, Keychain reads, the launchd service) are not available. |
| Windows | Not supported. The server exits at start. WSL2 counts as Linux. |

**Shell: zsh only.** A plain terminal runs the shell in the server's `$SHELL`,
normally your login shell. Agent tracking, hooks and recovery need zsh
(`/bin/zsh` on macOS), and the agent sessions the app starts itself (Reviews,
Fork) always run in zsh, which still loads your `~/.zshrc`. In another shell a
window shows a "zsh only" notice.

## Requirements

- **Node.js 24**, the version in [`.nvmrc`](.nvmrc). `package.json` accepts
  22.13 or later; `npm run doctor` warns when yours is a different release.
- **git.** On macOS, install the Xcode Command Line Tools
  (`xcode-select --install`): without them `/usr/bin/git` is only a stub. They
  also provide the compiler `npm ci` needs if no prebuilt `node-pty` binary
  fits your machine.
- **zsh.** macOS ships it. On Linux, install it from your distribution
  (`apt install zsh`).

Optional tools. `npm run doctor` checks each one and prints how to install what
is missing.

| Tool | What it enables | Without it |
|---|---|---|
| `claude` (Claude Code), `codex`, Cursor's `agent` | agent terminals: activity, notifications, resume after a reboot | you can't start that agent |
| `gh`, signed in (`gh auth login`) | the Reviews page (your GitHub review requests) | no Reviews page |
| `terminal-notifier` (macOS) | notifications you can click to jump to their source | notifications through `osascript`, not clickable |
| `notify-send` (Linux) | OS notifications | no OS notifications |
| `sqlite3` | Codex session recovery, the Cursor usage chip, the WhatsApp chip | Node's built-in SQLite stands in for Codex recovery; the two chips need the CLI |
| `lsof` | finding leaked terminal processes, and process working dirs | the leak monitor can't list sockets or working dirs |

## Quick start

<!-- quickstart:begin -->
```sh
git clone -b stable https://github.com/J-J-Chen/scriptorium.git
cd scriptorium
npm ci
npm run doctor
npm start
```
<!-- quickstart:end -->

Then, in another terminal in the checkout, run `npm run open`. It opens
<http://localhost:3777> in your browser with a one-time link: the server
refuses a browser it has not authorized ([SECURITY.md](SECURITY.md)). For
another browser, `npm run open -- --print` prints a link to paste there.

- `stable` is the latest release and moves only when a release is published
  ([Releases](docs/operations.md#releases)). Each release's **Upgrade notes**
  in [CHANGELOG.md](CHANGELOG.md) say what updating to it changes.
- `npm run doctor` only reads. It checks Node, git, zsh, the optional tools,
  the port and where your data will go, and exits non-zero only when something
  required is missing.
- `npm start` runs the server in the foreground; `Ctrl-C` stops it. Your
  terminals keep running in their own processes, and the next start
  reconnects to them. `scripts/server.sh stop --all` stops the server and ends
  every terminal (it asks you to type the state dir's name first). Closing a
  terminal's window ends that shell.
- To update later, run `npm run update` in the checkout. It fast-forwards to
  the upstream, installs what the new lockfile needs, checks that the result
  loads, and restarts the service (below) when it runs this checkout; after
  `npm start`, restart it yourself. A failed update rolls back
  ([Updating](docs/operations.md#updating)).

**Another port.** A server on a port other than 3777, or on a state dir other
than the default, starts as an isolated instance: it reads no credentials
from `.env.local`, Slack stays off, most opt-in features stay off, and the top
bar shows an `isolated` badge (hover it to see why and what is off). To run
your everyday instance on another port, say so in the shell:

```sh
PORT=4000 SCRIPTORIUM_MODE=primary npm start
```

With the service (below), use `scripts/service.sh install --port 4000`.

## Run as a service (macOS)

To keep scriptorium running in the background, starting at login and
restarting if it exits, install it as a launchd agent. Stop a server you
started with `npm start` first (Ctrl-C): the service uses the same state dir
and port.

```sh
scripts/service.sh install     # write the plist, start it, wait until it answers
scripts/service.sh status      # the label, its pid, the instance lock, open terminals
scripts/service.sh logs -f     # follow <state dir>/logs/service.err.log
scripts/service.sh restart     # check that the code loads, then restart
scripts/service.sh uninstall   # stop it and remove the plist; your data and terminals stay
```

`install` writes `~/Library/LaunchAgents/local.scriptorium.plist` (readable
only by you). It runs this checkout's `server.js` with the `node` on your
`PATH`, as the primary instance, on port 3777. Its options:

- `--port N` and `--state-dir DIR` move the instance.
- `--env NAME=VALUE` (repeatable) sets a shell-only setting, such as
  `SCRIPTORIUM_WHATSAPP=1`. It refuses credentials: those belong in the app or
  in `.env.local`.
- `--label LABEL` picks another launchd label. Then set
  `SCRIPTORIUM_SERVICE_LABEL` to it in `.env.local` so the other commands find
  it.

To change the settings later, run `install` again with all of them, or edit
the plist and run `scripts/service.sh reload`. The service runs this checkout
in place, so updating the checkout (Quick start, above) restarts it.
`scripts/service.sh help` lists everything.

**Upgrading and rolling back.** A restart keeps your terminals: their shells
run in their own background processes, and the new server reconnects to them.
Terminals from an old install that used `dtach` are moved over on their own:
when the old session is gone, the next time you open the terminal it starts a
new shell over the same history (an agent in it resumes). One whose old
session still runs opens read-only (this version no longer runs `dtach`
sessions); end that session and restart the app to move it over. Before the first
such move the app copies `terminals.json` to `<state dir>/backups/`; leave
that copy alone unless something went wrong. A terminal created by a newer
version than the one running opens read-only. Rolling back is safe for ordinary
terminals, including the ones moved over from `dtach`: every version since
terminals got their own background processes reads them, so a rollback needs
no restore of that copy. An older version may start a second shell in a
terminal whose kind it does not know: before rolling back, close any terminal
that is read-only here and any that the newer version's notes say uses a new
kind of terminal host. Rolling back to a version from before terminals had
their own background processes starts a second shell in every terminal: close
them all first.

On Linux, `scripts/service.sh` has no service manager support yet: run
`npm start` under a supervisor of your choice. Without one,
`scripts/server.sh start` runs the server in the background and logs to
`<state dir>/logs/server.log`.

## Where your data lives

Everything the app keeps is in one **state dir**. The server picks it at
start, in this order:

1. `SCRIPTORIUM_STATE_DIR`, when the shell or the service's plist sets it.
2. `<checkout>/.logs`, when that folder already holds state (an older install)
   or the checkout is a linked git worktree.
3. Otherwise a per-user folder outside the checkout, so re-cloning or
   `git clean` never touches it:
   - macOS: `~/Library/Application Support/scriptorium`
   - Linux: `$XDG_STATE_HOME/scriptorium` when `XDG_STATE_HOME` is an absolute
     path, else `~/.local/state/scriptorium`

The server logs its choice at start (`[boot] state dir=<dir> (<reason>)`), and
`npm run doctor -- --paths` prints every location without starting anything.
One server at a time can use a state dir.

| In the state dir | What |
|---|---|
| `workspaces.json`, `terminals.json` | your workspaces and their windows; the terminal list |
| `transcripts/`, `ptyhost/` | what each terminal printed (about the last 10 MiB per terminal by default: a file is trimmed back to that once it passes 15 MiB; 30 and 45 MiB on an install from before 5.13, see [operations](docs/operations.md#budgets)); the terminal processes' sockets |
| `workspaces/` | a folder for each new workspace, where its terminals start unless you pick another folder in its settings (`~/scriptorium-workspaces` instead when the state dir is inside the checkout; `SCRIPTORIUM_WORKSPACES_DIR` moves it) |
| `secrets.json` | the credentials you connect, readable only by you |
| `notifications*.json`, `slack-*.json`, `tasks.json`, `pr-reviews/`, ... | notification cards, caches, read state and the data of the other features you use |
| `logs/` | `server.log` after `scripts/server.sh start`; `service.out.log` and `service.err.log` under the service; each one's older part in `<log>.1` past 10 MiB ([log rotation](docs/operations.md#log-rotation)) |
| `backups/` | copies of state files taken before a format change |

Outside it, the app writes `<checkout>/.viewer-bin/` (the generated agent shims
and zsh setup). Only when you turn them on, it also writes the service's plist,
Cursor's `~/.cursor/hooks.json` and the Requests console's git worktrees
(`<checkout name>-worktrees` beside the checkout).

## Configuration

Most settings go in `.env.local` at the top of the checkout:

```sh
cp .env.example .env.local   # git-ignored; uncomment what you need
```

Then restart the server (`Ctrl-C` and `npm start` again, or
`scripts/service.sh restart`). [`.env.example`](.env.example) lists every
setting and integration name `.env.local` may set, each with a note.
[docs/reference/environment.md](docs/reference/environment.md)
lists every name the app reads, with its type, default and where it may be set.

- A value already set in the shell, or in the service's plist, wins over
  `.env.local`, even when it is empty.
- In an unquoted value, a `#` at the start or after whitespace starts a
  comment: `KEY=1   # on` reads as `1`. Quote a value that holds ` #`.
- Every `SCRIPTORIUM_X` name also reads as `REPORT_VIEWER_X`, the older
  spelling. Set one of the two.
- `.env.local` configures the server only. Nothing in it reaches the shells
  and agents the app starts.
- **Shell-only names** are never read from `.env.local`, because every
  worktree, dev and test server of the checkout reads that file too: `PORT`,
  `SCRIPTORIUM_STATE_DIR`, `SCRIPTORIUM_MODE`, `SCRIPTORIUM_WHATSAPP`,
  `SCRIPTORIUM_REQUESTS`, `SCRIPTORIUM_REVIEWS_CODEX_BYPASS`,
  `SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO` and the
  [others in the reference](docs/reference/environment.md#shell-only-names).
  Set them in the shell that starts the server, or with
  `scripts/service.sh install --env NAME=VALUE`.
- **Credentials.** Connect Slack, Gmail and Linear from the app, which stores
  them in `secrets.json` in the state dir. A credential line in `.env.local`
  is copied there once, and wins over a Connect for as long as the line stays.
  Deleting the line does not disconnect the stored copy; the chip's
  **Disconnect…** item does (see each integration's guide).
  `node scripts/secrets.mjs status` shows where each credential comes from.
- The app's terminals use your own Claude Code and Codex configuration. To
  override Codex there, set `SCRIPTORIUM_CODEX_EFFORT` (the reasoning effort
  in Codex terminals and Reviews) or `SCRIPTORIUM_CODEX_MODEL` (the model for
  the app's own Codex runs: Ask Slack and window descriptions).

## What runs on your machine, and what leaves it

Everything below runs inside the server on your machine. The "What leaves
your machine" column says what each feature sends elsewhere.

| Feature | Default | What it reads or changes | What leaves your machine | Switch |
|---|---|---|---|---|
| Terminals, workspaces, file windows | on | your shells and their output (`transcripts/`); files under the allowed roots | nothing; programs you run in a terminal reach whatever they reach | — |
| Agent tracking (Claude Code, Codex, Cursor CLI) | on | generated shims and zsh setup in `.viewer-bin/`; the agents' hooks report to the local server; the agents' own session files, to resume them after a reboot | nothing; each agent talks to its own provider, as it would anywhere | Cursor's `~/.cursor/hooks.json` changes only with `SCRIPTORIUM_CURSOR_HOOKS=1` |
| OS notifications | on | — | nothing | `SCRIPTORIUM_NOTIF_OS=0` |
| Leak monitor | on (primary instance) | the process list (`ps`, `lsof`) every 5 minutes; reports leaked or runaway processes in the app | nothing | `SCRIPTORIUM_LEAK_SWEEP=0` (shell only); `SCRIPTORIUM_LEAK_KILL=1` lets it kill runaways |
| Tab focus (macOS) | on | a notification click focuses the app's tab, or your open Gmail tab, in a Chrome-family default browser (AppleScript) | nothing | `SCRIPTORIUM_GMAIL_OPEN_NATIVE=0` (Gmail clicks) |
| WAKE tasks | off | `tasks.json`; Slack wake watches read the conversations you watch | Slack, when connected | `SCRIPTORIUM_TASKS=1` |
| Keep awake (macOS) | off | runs `caffeinate -i` while an agent works: `=1` on AC power only; `=display` also keeps the screen on, on battery too | nothing | `SCRIPTORIUM_SLEEP_INHIBITOR=1` |

### Plugins

Every integration is a plugin: a folder under `plugins/`. Each one is off
until you connect it or turn it on, in Settings or with its switch. A plugin
that is off never starts: it makes no requests, runs nothing in the
background and shows no chip. `npm run doctor` lists each plugin's state and
why.

| Plugin | What you get | What it reads or changes | What leaves your machine | Switch |
|---|---|---|---|---|
| `google` | Gmail and Calendar: unread mail as notifications, a calendar widget | unread inbox mail (sender, subject, snippet) and calendar events; marks mail read or trashes it when you do | Google's APIs | Connect in the app (your own Google OAuth client) |
| `linear` | Linear notifications, the Plan and Inbox overlays | your notifications, assigned issues and tickets; marks read, comments and reacts when you do | Linear's API | Connect in the app, or `LINEAR_API_KEY`; `SCRIPTORIUM_LINEAR_DESKTOP_OPEN=1` (macOS) opens Linear links in its app |
| `notion` (macOS) | Notion links open in the Notion app | runs `open` | nothing | `SCRIPTORIUM_NOTION_DESKTOP_OPEN=1` |
| `pr-reviews` | the Reviews page: your GitHub review requests, each with a Codex review session | your review requests and their PRs, read through `gh` | GitHub (your `gh` login); the PR's code goes to OpenAI through Codex | `SCRIPTORIUM_PR_REVIEWS=1` |
| `report-watcher` | a ticket's generated reports open in its workspace | per-ticket report folders under `REPORTS_DIR` | nothing | `REPORTS_DIR` |
| `requests` | the Requests console | starts Claude agents, permissions bypassed, that commit and merge into this checkout's current branch | your prompts and code go to Anthropic through your `claude` login | `SCRIPTORIUM_REQUESTS=1` (shell only) |
| `slack` | the Messages page, Slack notifications, Ask Slack | your conversations, messages, files and people; caches and read state; sends, reacts and marks read when you do; Ask Slack's question history | Slack (Ask Slack also its search API and, while Codex answers, its MCP server); with the [events relay](cloudflare/slack-relay/README.md), your own Cloudflare Worker; for an Ask Slack answer, your question and the messages found go to OpenAI through your Codex login | Connect in the app, or `SLACK_API_TOKEN` and `SLACK_APP_TOKEN`; Ask Slack needs the `codex` CLI and the `search:read.*` user scopes; `SCRIPTORIUM_SLACK_DESKTOP_OPEN=1` (macOS) opens Slack links in its app |
| `ticket-worktrees` | a ticket's terminal opens in its git worktree | `git worktree list` in the workspace's repo (set in its popup), its Linear team's (`POST /api/ticket-worktrees/repo`), `SCRIPTORIUM_TICKET_WORKTREES_REPO` or `SCRIPTORIUM_DEFAULT_PROJECT_DIR`, then the base dir | nothing | `SCRIPTORIUM_TICKET_WORKTREES=1` |
| `usage` | the usage bar: your Codex, Claude and Cursor limits | Codex's local session files; Claude Code's sign-in token, from the Keychain (elsewhere, `~/.claude/.credentials.json`); Cursor's sign-in token (Keychain or Cursor's state database) | Codex: nothing, unless `SCRIPTORIUM_CODEX_LIVE_USAGE=1` (shell or plist) adds live reads through `codex app-server` and chatgpt.com; Claude: Anthropic's usage API; the Claude cost line: Anthropic's Admin API, whenever `ANTHROPIC_ADMIN_KEY` is set and the bar is on (any switch); Cursor: Cursor's API | `SCRIPTORIUM_PLUGIN_USAGE=1` (Codex, plus the cost line with `ANTHROPIC_ADMIN_KEY`), `SCRIPTORIUM_CLAUDE_USAGE=1`, `SCRIPTORIUM_CURSOR_USAGE=1`: each turns the bar on |
| `wechat` (macOS) | an unread count in the top bar | WeChat's Dock badge | nothing | `SCRIPTORIUM_WECHAT=1` |
| `whatsapp` (macOS) | an unread count in the top bar | WhatsApp's local chat database, read-only (needs Full Disk Access) | nothing | `SCRIPTORIUM_WHATSAPP=1` (shell only) |
| `window-descriptions` | a hover description of each agent window | a redacted digest (at most 6,000 characters) of each agent session's transcript | the digest goes to OpenAI through your Codex login | `SCRIPTORIUM_WINDOW_DESCRIPTIONS=1` |

## Privacy and data flow

- **Local by default.** The server listens on `127.0.0.1` only. It sends no
  telemetry and does not check for updates. It contacts a service only for an
  integration you connected or a feature you turned on, as the tables above
  list. Your browser loads avatars and images from the services you connect.
- **No login.** The page and its API have no password. The server answers only
  requests addressed to it on its own port, refuses API calls from other
  websites, and refuses any caller without its API token (a browser gets one
  through `npm run open`). Programs running as you can still read that token.
  Run it on a single-user machine. See [SECURITY.md](SECURITY.md).
- **Credentials** you connect are stored in `secrets.json` in the state dir,
  readable only by you. Neither they nor anything in `.env.local` reaches the
  shells and agents the app starts.
- **Files.** The file windows open files only under the allowed roots: your
  home directory, `SCRIPTORIUM_DEFAULT_PROJECT_DIR` when it is set, and the
  workspaces folder (`SCRIPTORIUM_FILE_ROOTS`, colon-separated, replaces the
  list). Even there they refuse private files: `~/.ssh`, `~/.gnupg`, `~/.aws`,
  `gh`'s config, your Keychains, `~/.netrc`, Claude Code's and Codex's
  credentials, `.env` files, and the app's own secrets and transcripts.
- **Terminal output** is kept in `transcripts/`, about the last 10 MiB per
  terminal by default (a file is trimmed back to that once it passes 15 MiB;
  30 and 45 MiB on an install from before 5.13), until you close the terminal.
- **Ask Slack keeps what it finds.** It saves a history for each Slack
  workspace and user in `slack-search-history.json` in the state dir, readable
  only by you: up to 50 questions with their filters, and with each question
  its latest result, meaning the messages it found and the generated answer.
  One result is kept to 400 KB: it drops surrounding context, then messages
  the answer does not cite, to fit, and is not saved if it still does not fit.
  When one workspace-and-user history passes 10 MB, its oldest results are
  dropped first; the questions stay. Opening a saved question shows its saved
  result while your Slack search permissions are unchanged. The `×` beside a
  question deletes it and its result; **Clear history** deletes them all.
- **Ask Slack answers use Codex.** To answer, it sends your question and the
  messages it found to OpenAI through your Codex CLI login, which counts
  against that login's allowance. While it answers, Codex can read more
  messages through the app's read-only Slack tools (at most twelve calls per
  answer), and those go to it too. The **Messages** tab searches without
  Codex.

## Integrations

Each guide covers what you get, what it needs, setup, scopes and data, how to
check it works and how to turn it off.

| Integration | What you get | Guide |
|---|---|---|
| Slack | the Messages page, Slack notifications, Ask Slack | [slack](docs/integrations/slack.md) |
| Gmail and Calendar | unread mail as notifications, a calendar widget | [gmail-calendar](docs/integrations/gmail-calendar.md) |
| Linear | notifications, the Plan and Inbox overlays | [linear](docs/integrations/linear.md) |
| GitHub reviews | the Reviews page: your review requests, each with a Codex review session | [github-reviews](docs/integrations/github-reviews.md) |
| WhatsApp (macOS) | an unread count in the top bar | [whatsapp](docs/integrations/whatsapp.md) |
| WeChat (macOS) | an unread count in the top bar | [wechat](docs/integrations/wechat.md) |
| Agents | Claude Code, Codex and the Cursor CLI: hooks, usage, window descriptions | [agents](docs/integrations/agents.md) |
| Requests | a console that runs autonomous Claude agents against this checkout | [requests](docs/integrations/requests.md) |

## Keyboard

The app is modal, like vim. In NORMAL mode single keys are commands; in EDIT
mode your keys go to the focused terminal. The ten keys to learn first:

| Key | Does |
|---|---|
| `i` / `Esc` | EDIT mode (type into the focused terminal) / back to NORMAL |
| `Shift+Esc` | send Escape to the focused terminal |
| `e` | new terminal in the active workspace |
| `c` | file picker: open a file as a window |
| `t` | embedded browser tab |
| `j` / `k` | scroll the focused window, or move in a list |
| `J` / `K` | switch the active window |
| `Enter` | pop the focused window out to a centered overlay, and back |
| `/` | find a workspace |
| `,` then `a` `s` `d` `f` `g` `h` `j` `k` `l` `;` | jump to the workspace in that slot |

In the app, `,` then `?` lists every key, plugins' included. Every key, page
by page: [docs/keybindings.md](docs/keybindings.md).

## Troubleshooting

[docs/troubleshooting.md](docs/troubleshooting.md) lists symptoms, their
causes and fixes: terminals that won't start, notifications you can't click,
Slack events that stop, a start the instance lock refuses, and more. Start
with `npm run doctor`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md); [Testing](CONTRIBUTING.md#testing)
covers the test tiers and how to run them.

## Security

See [SECURITY.md](SECURITY.md) for the threat model and how to report a
vulnerability privately.

## License

MIT: see [LICENSE](LICENSE). Third-party material is listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
