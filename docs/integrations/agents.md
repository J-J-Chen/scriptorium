# Agents: Claude Code, Codex and Cursor

scriptorium's terminals run the agent CLIs you already use: Claude Code
(`claude`), Codex (`codex`) and the Cursor Agent CLI (`agent` or
`cursor-agent`). You start one by typing its command in a terminal window, as
you would anywhere else. scriptorium does not install or bundle any agent. It
watches the ones you run: it shows when each is working, waiting or done,
notifies you, brings sessions back after a reboot and can fork a conversation
into a new window.

## What you get

On as soon as a CLI is installed:

- **Status and notifications.** Each agent window shows whether the agent is
  working, waiting for you or done. When a turn finishes you get a "Work
  completed" notification; when the agent needs an answer, "Agent waiting for
  input". These come from hooks the app adds to each CLI (see
  [Scopes and data](#scopes-and-data)); without a hook signal the app falls
  back to watching the terminal output.
- **Session chip.** The window header shows the agent's session ID with a copy
  button.
- **Recovery.** When a terminal is lost (after a reboot, for example), the app
  reopens it and resumes the same session with the CLI's own resume command, in
  the permission mode the session used. If that mode was never recorded, the
  session resumes in ask mode (the CLI's normal permission prompts) and the
  terminal prints a notice saying so.
- **Fork** (Claude Code and Codex). A button on the session chip opens a new
  window in the same folder that continues the conversation under a new
  session ID. The original keeps running. The fork copies the conversation up
  to the last step the CLI saved. Both agents then work in the same folder, so
  they can edit the same files.
- **Continue after an API error** (Claude Code). When an API error ends a
  Claude turn (the Mac slept, the connection dropped), a chip in the top bar
  lists the stopped sessions. Its Continue button types `continue` into a
  session, and only when you click it.

Opt-in (off until you set the flag, see [Setup](#setup)):

- **Window descriptions.** After an agent turn settles, the window gets a short
  model-written headline and summary, shown after the title and when you hover
  the header. This sends a digest of the session to Codex.
- **Usage bar.** The top bar shows your Codex limits (the 5-hour and weekly
  windows), read from Codex's own local session files, and with their own
  flags Claude and Cursor and live Codex reads. Any of those flags, or
  `SCRIPTORIUM_PLUGIN_USAGE=1` for the Codex row alone, turns it on.
- **Cursor completion hooks** in your own `~/.cursor/hooks.json`.
- **Keep the Mac awake** while an agent works.

## Requirements

- **zsh.** Agent status, hooks and recovery come from the app's zsh
  integration, and scriptorium supports zsh only for now. In another shell a
  window shows "shell integration: zsh only — activity and hooks limited".
- **At least one agent CLI**, installed and signed in:

  | Agent | Command | Where scriptorium looks | Tested version |
  |---|---|---|---|
  | Claude Code | `claude` | `SCRIPTORIUM_CLAUDE_PATH`, else the server's `PATH`, then common install dirs | 2.1.288 |
  | Codex | `codex` | `SCRIPTORIUM_CODEX_PATH`, else the server's `PATH`, then common install dirs | 0.161.0 to 0.164.0 |
  | Cursor Agent | `agent` or `cursor-agent` | `SCRIPTORIUM_AGENT_PATH`, else `~/.local/bin/agent`, then `cursor-agent` | 2026.10.14 |

  The common install dirs are `/opt/homebrew/bin`, `/usr/local/bin`,
  `~/.local/bin` and `~/.claude/local`. A version outside the tested range
  still runs and counts as "untested". The window header shows a "degraded"
  badge only when the app detects a real break.
- **For the Claude and Cursor usage reads:** macOS. They take their tokens
  from the login Keychain (Cursor can also use its app's local data, read with
  `sqlite3`). Elsewhere, Claude's comes from Claude Code's
  `~/.claude/.credentials.json`, best effort.
- **For window descriptions:** a signed-in `codex`.

## Setup

1. Install each CLI you want and sign in to it once, following its own
   instructions.
2. Run `npm run doctor`. Its Agents rows show each CLI's path and version, or
   "not found".
3. Start the server, open a terminal window (`e`) and type `claude`, `codex`
   or `agent` as usual.
4. Optional: point at a specific binary with an absolute path in `.env.local`:
   `SCRIPTORIUM_CLAUDE_PATH`, `SCRIPTORIUM_CODEX_PATH` or
   `SCRIPTORIUM_AGENT_PATH`.
5. Optional features. Put each line in `.env.local` unless noted, then
   restart the server: Ctrl-C and run the same `npm start` command again
   (with any shell-only flags), or `scripts/service.sh restart` (`npm run
   restart`) when it runs as a service:

   | Line | What it turns on |
   |---|---|
   | `SCRIPTORIUM_WINDOW_DESCRIPTIONS=1` | window descriptions |
   | `SCRIPTORIUM_PLUGIN_USAGE=1` | the usage bar with the Codex row alone (each usage line below also turns the bar on) |
   | `SCRIPTORIUM_CLAUDE_USAGE=1` | Claude in the usage bar |
   | `SCRIPTORIUM_CURSOR_USAGE=1` | Cursor in the usage bar |
   | `SCRIPTORIUM_CODEX_LIVE_USAGE=1` | live Codex usage reads. Set this one in the shell or the service plist, not `.env.local`: every dev server of the checkout reads `.env.local`, and this read has no test stand-in, so each of them would read your Codex account. |
   | `SCRIPTORIUM_CURSOR_HOOKS=1` | Cursor completion hooks in `~/.cursor/hooks.json` |
   | `SCRIPTORIUM_SLEEP_INHIBITOR=1` | keeps the Mac awake while an agent runs, on AC power only; `=display` also keeps the screen on, on battery too |
   | `SCRIPTORIUM_AGENT_STOP_CLASSIFIER=off` | use it if your agents answer in a language other than English (see below) |
   | `SCRIPTORIUM_CODEX_EFFORT=<level>` | the reasoning effort for Codex in app terminals and Reviews (default: your Codex config) |
   | `SCRIPTORIUM_CODEX_MODEL=<model>` | the model for the app's own Codex runs, such as window descriptions (default: the CLI's default) |
   | `SCRIPTORIUM_AGENT_FORK=0` | hides the Fork button (it is on by default) |

   On a dev or other isolated instance, most of these also need a test
   stand-in before they do anything. The
   [environment reference](../reference/environment.md) lists each one.

## Scopes and data

### Shims and hooks (`.viewer-bin`)

Each time the server starts it writes a set of small scripts to
`.viewer-bin/` in the checkout (git-ignored; `SCRIPTORIUM_BIN_DIR_OVERRIDE`
moves it). It rewrites only files that changed. App terminals put this folder
first on `PATH` and start zsh with a generated startup file
(`.viewer-bin/zdotdir/`). That file loads your own `~/.zshenv` and `~/.zshrc`
first, then wraps the agent commands:

- `claude` runs with `--settings .viewer-bin/claude-hooks.json`, which adds
  hooks for `SessionStart`, `UserPromptSubmit`, `Stop`, `StopFailure` and
  `Notification`. Scripts and other programs that find `claude` on `PATH`
  reach the file `.viewer-bin/claude`, which passes a non-interactive run
  (`-p`, `--help`, `--version`, an admin command such as `claude mcp`, or no
  terminal) through untouched.
- `codex` runs with `-c` overrides that add a `SessionStart` and a `Stop` hook
  and mark those two hooks as trusted.
- `agent` and `cursor-agent` run with `--plugin-dir .viewer-bin/cursor-plugin`,
  which adds `sessionStart`, `stop` and `beforeSubmitPrompt` hooks.

The app never adds a permission-bypass flag to an agent you start. Shells
outside the app are not affected. Apart from the opt-in Cursor hooks below, it
does not change anything in `~/.claude`, `~/.codex` or `~/.cursor`.

**Cursor hooks (`SCRIPTORIUM_CURSOR_HOOKS=1`).** Cursor's CLI runs a `stop`
hook only when your user or project `hooks.json` lists it, so the plugin alone
gives no completion signal. With this flag, each start merges the app's three
entries into `~/.cursor/hooks.json`, and only if `~/.cursor` already exists. It
replaces only its own entries and leaves yours alone. To take them out, unset
the flag (or the next start adds them back), then run
`npm run agents:uninstall-hooks`.

### Completion signals

The hooks post the CLI's hook data (the session ID, the transcript path and,
when a turn ends, the agent's last message) to the server at
`http://127.0.0.1:<port>/api/terminals/<id>/signal`. If the server is
restarting, the hook saves the data under `<state dir>/signal-spool/` and the
server replays it when it is back. None of this leaves your machine.

The app reads the agent's last message to tell "asked you a question" from
"done". That check understands English only. If your agents answer in another
language, set `SCRIPTORIUM_AGENT_STOP_CLASSIFIER=off`: the hooks, the screen
and the process exit then decide.

Notifications also go to the OS. On macOS a click opens the agent's window
when `terminal-notifier` is installed; without it they fall back to
`osascript`, and a click does not open anything. See
[Troubleshooting](../troubleshooting.md). `SCRIPTORIUM_NOTIF_OS=0` turns OS
notifications off.

### Recovery

To resume the right session, the app reads each CLI's own local files and
never changes their contents:

- Claude Code: its session maps and transcripts, `~/.claude/sessions` and
  `~/.claude/projects` (or under `$CLAUDE_CONFIG_DIR`).
- Codex: its session files and state database, `~/.codex/sessions` and
  `~/.codex/state_5.sqlite` (or under `$CODEX_HOME`).
- Cursor: its chat folders, `~/.cursor/chats` and `~/.cursor/projects`.

A resumed session uses the permission mode it had. An unrecorded mode resumes
in ask mode. `SCRIPTORIUM_AGENT_RESUME_ASSUME_YOLO=1` resumes those in bypass
mode instead; it is a shell-only setting (a line in `.env.local` is ignored).

### Fork

A click sends `POST /api/terminals/<id>/fork` to the local server. Claude Code
forks with `claude --resume <old id> --fork-session --session-id <new id>`;
Codex with its own `fork` command. The command reaches the new terminal through
a one-time launch file in `<state dir>/agent-launches/`. Each fork is a full
CLI process with its own copy of the transcript. Session-only flags such as
`--mcp-config`, `--agent` or Claude's `--add-dir` are not carried over. Cursor
sessions cannot be forked.

### Usage bar

The usage bar refreshes at most every 5 minutes (every minute after a failed
read) while a scriptorium page is open. Tokens stay in the server's memory;
`usage.json` in the state dir keeps only the last numbers.

| Row | Turned on by | Reads | Sends |
|---|---|---|---|
| Codex limits | `SCRIPTORIUM_PLUGIN_USAGE=1`, or any flag below | the rate-limit snapshots in `~/.codex/sessions/**/rollout-*.jsonl` | nothing |
| Codex, live | `SCRIPTORIUM_CODEX_LIVE_USAGE=1` | runs a short-lived `codex app-server`, at most every 30 minutes; may read the token in `~/.codex/auth.json` | the app-server asks OpenAI for your limits with your Codex login; the monthly credit read sends that token to ChatGPT's usage service (`chatgpt.com`) |
| Claude | `SCRIPTORIUM_CLAUDE_USAGE=1` | Claude Code's sign-in token from the login Keychain (item `Claude Code-credentials`, via `security`); without `security` (Linux), the `claudeAiOauth` token in `$CLAUDE_CONFIG_DIR` or `~/.claude`'s `.credentials.json` | that token to Anthropic's usage endpoint (`api.anthropic.com`) |
| Cursor | `SCRIPTORIUM_CURSOR_USAGE=1` | Cursor's tokens from the login Keychain (`cursor-access-token`, `cursor-refresh-token`), else from Cursor's `state.vscdb` | the token to Cursor's API (`api2.cursor.sh`), and the refresh token when the access token has expired |
| Claude API cost | an `ANTHROPIC_ADMIN_KEY`, with the bar on | — | that key to Anthropic's Admin API for this month's cost |

### Window descriptions (`SCRIPTORIUM_WINDOW_DESCRIPTIONS=1`)

About 4 seconds after an agent turn settles, the server builds a digest of that
session's transcript: your first requests, the last few turns and the steps
the agent took. A shell step appears as its description or program name, never
the full command line. Known token shapes, credential URLs and `KEY=value`
pairs whose name ends in a secret word (`DB_PASSWORD=`) are redacted first,
and the digest is cut to 6,000 characters. Redaction is a best effort, not a
guarantee. Hovering a window that has no description yet also asks for one.
It is the `window-descriptions` plugin, off by default: `=1` or
`integrations.windowDescriptions.enabled` in settings turns it on (Settings
page, then a restart). Off, windows have no describe button, no hover card and
no headline after the title.

- **Where it goes.** To Codex, through `codex exec --ephemeral` with its tools
  off, a read-only sandbox and low reasoning effort. Codex sends it to OpenAI
  under your Codex login and spends that login's allowance. This covers your
  Claude Code and Cursor sessions too, not only Codex ones.
- **Limits.** At most two run at once. A quota or sign-in failure pauses that
  provider for 15 minutes.
- **What is stored.** `window-descriptions.json` in the state dir (mode 0600)
  holds each window's headline, description, provider, model, time, the
  agent's own name for the session, change-detection keys and any error code.
  It never holds the digest, the prompt or a transcript path. The digest
  exists only in memory and on Codex's input.

## Verify

1. `npm run doctor` lists each CLI under Agents with its path and version.
2. The server's boot log (the terminal running `npm start`, or
   `<state dir>/logs/service.out.log` for the service) has a line
   `[agents] claude=<path|missing> codex=... cursor=...` and, a moment later,
   `[agents] support claude=<level>@<version> ...`, where the level is `ok`
   or `untested` (`degraded` means a real break). The `[features]` line
   shows each opt-in, for example `windowDescriptions=on(env=1)` or
   `claudeUsage=off(default)`.
3. In a terminal window, run `claude` (or `codex`, or `agent`) and send a
   prompt. The header shows the session ID; for Claude Code and Codex, the
   Fork button sits next to it. When the turn ends you get a "Work completed"
   notification.

## Disable

- **Opt-in features:** remove their lines (or set them to `0`) and restart.
- **Fork:** `SCRIPTORIUM_AGENT_FORK=0`, then restart.
- **Cursor hooks:** remove `SCRIPTORIUM_CURSOR_HOOKS`, restart, then run
  `npm run agents:uninstall-hooks`.
- **Hooks and wrappers:** they apply only inside scriptorium's terminals. A CLI
  you run in another terminal app is untouched. The server writes
  `.viewer-bin/` again at each start, so deleting it only lasts until then.
- **Usage reads:** with the three usage flags and `SCRIPTORIUM_PLUGIN_USAGE`
  unset (or `SCRIPTORIUM_PLUGIN_USAGE=0`), the usage bar is off: it reads no
  Keychain item or local file and sends no token.
