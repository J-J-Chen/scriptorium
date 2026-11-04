# Requests console

**For experienced users only.** The Requests console lets you ask for a change
to scriptorium itself in plain words. An autonomous Claude Code agent then
writes the change, commits it and merges it into the branch your scriptorium
checkout has checked out, with no review step. The agent runs with every
permission prompt turned off. Off by default; leave it off unless you
understand and accept what follows.

## What you get

- A ✦ button in the top bar (or `r`) opens the console. With it open, `y`
  starts a feature request and `u` a bug report. The full key list is in
  [Keybindings](../keybindings.md).
- For each request the server:
  1. creates a git worktree of this checkout on a new branch `req/<id>/<n>`,
     under `../<checkout dir name>-worktrees/req-<id>-<n>`;
  2. runs `claude -p --dangerously-skip-permissions` there with a prompt built
     from your request, and streams its output into the console;
  3. checks the result: `node --check` on each changed JavaScript file, then a
     boot of the changed server on a spare port with throwaway state;
  4. rebases the branch onto your current branch and merges it with
     `git merge --no-ff` (message `request <id>: <title>`), one merge at a
     time. If the rebase conflicts, an agent resolves the conflict on its own.
     A failed merge starts up to 2 fresh runs on the latest code before the
     request is marked failed;
  5. removes the worktree and its branch.
- If the agent needs a decision, the request shows "Needs you"; answer in the
  follow-up box (`v`) and it continues. A follow-up on a shipped request starts
  a new run on top of the current code.
- Browser-side changes are live when you reload the page. A server-side change
  shows "Restart to ship" and a **Restart server** button.
- A finished request (Shipped, Followed up, Failed or Complete) has a
  **Delete…** button. It asks first; the confirm removes the request, its
  conversation and its run logs for good (merged commits stay in git). A
  request whose agent or merge is still working cannot be deleted yet: the
  reason shows under its title until it no longer applies.
- Up to 7 runs work at once. Each run is killed after 25 minutes.

## Requirements

- Experience with git and with letting an AI agent run unattended on your
  machine.
- Claude Code (`claude`) installed and signed in. Requests use your login and
  its quota; your Claude Code settings pick the model.
- A clean checkout: no uncommitted changes and no untracked files (git-ignored
  files are fine). A request is blocked until you commit, stash or move that
  work, then click Retry.
- For the **Restart server** button: macOS, with the server running as the
  launchd service (`scripts/service.sh install`). Anywhere else the button
  refuses, and you restart by hand with the flag set again: Ctrl-C and run
  the same command again (for example `SCRIPTORIUM_REQUESTS=1 npm start`).
  For a server started with `npm start`, `SCRIPTORIUM_REQUESTS=1 npm run
  restart` also works: it restarts the server in the background with that
  shell's environment, so without the flag the console is off afterwards.

### What can go wrong

Read this before you turn it on.

- **No permission prompts.** The agent can read, change or delete any file
  your user account can, run any command and reach the network. Nothing limits
  it to the worktree.
- **It can read your settings and credentials.** `.env.local` and
  `node_modules` are linked into every run's worktree. The agent's environment
  does not carry the app's credentials, but the file is right there.
- **No review.** The only checks before the merge are the syntax check and the
  boot check above. The test suite does not run. Whatever the agent commits
  lands on your branch.
- **It changes the code you run.** The merge goes into the checkout the server
  runs from. A bad change can break the app after the next reload or restart.
  The Restart button refuses code that does not load, but it cannot catch
  every bug.
- It never pushes. Undo a merged change with git (for example
  `git revert -m 1 <merge commit>`).

To try it safely first, use a separate worktree, so merges land on that
worktree's branch instead of your main checkout. The agent still has full
access to your machine:

```sh
scripts/wt.sh new try-requests   # ../<checkout dir name>-worktrees/try-requests, branch wt/try-requests
cd ../<checkout dir name>-worktrees/try-requests
SCRIPTORIUM_REQUESTS=1 PORT=$(scripts/wt.sh port try-requests) scripts/dev.sh
```

`scripts/wt.sh rm try-requests` removes it again.

## Setup

`SCRIPTORIUM_REQUESTS=1` is a shell-only setting. A line in `.env.local` is
ignored with a warning, because every dev and test server of the checkout
reads that file. Set it where the server starts:

- Started by hand: `SCRIPTORIUM_REQUESTS=1 npm start`
- As a service, when you install it:
  `scripts/service.sh install --env SCRIPTORIUM_REQUESTS=1`
- As a service that is already installed: add the key to its plist, then
  reload. `local.scriptorium` is the default label; use yours if you set
  `SCRIPTORIUM_SERVICE_LABEL`.

  ```sh
  plutil -insert EnvironmentVariables.SCRIPTORIUM_REQUESTS -string 1 \
    ~/Library/LaunchAgents/local.scriptorium.plist
  scripts/service.sh reload
  ```

Optional tuning, in `.env.local` or the shell (see the
[environment reference](../reference/environment.md)):

| Setting | Default | What it does |
|---|---|---|
| `SCRIPTORIUM_MAX_RUNS` | `7` | runs that work at once; merges stay one at a time |
| `SCRIPTORIUM_MAX_MERGE_RETRIES` | `2` | automatic re-runs after a failed merge; `0` turns them off |
| `SCRIPTORIUM_AUTOCOMPACT_PCT` | `80` | the context-window percent at which a request agent compacts its context |

## Scopes and data

On your machine:

- `<state dir>/requests/<id>.json`: each request's title, conversation and run
  history (status, summary, files touched, commit IDs).
- `<state dir>/request-runs/<run id>.log`: the agent's streamed output for each
  run (and `<run id>.log.1` once a log passes its size cap). Settings ›
  Storage lists the logs of finished requests older than the retention window
  ([Storage and retention](../operations.md#storage-and-retention)).
- A worktree and branch per run while it works. They are removed when the run
  merges or fails; a run waiting for your answer keeps them.
- Merge commits on your current branch.

What leaves your machine: the request text and conversation go to Anthropic as
Claude Code's prompt, and then whatever the agent itself reads or sends. With
permissions bypassed, that can include any file it opens and any network call
it makes.

## Verify

1. Start the server with the flag and look at its boot log: the terminal
   running `npm start`, or `<state dir>/logs/service.out.log` for the service.
   The `[features]` line should contain `requests=on(env=1)`.
2. The ✦ button appears in the top bar. Press `r` to open the console.
3. File a small, harmless request (for example, fix a typo in a doc you
   choose). Watch it go from Queued to Implementing, Merge queued and Shipped.
4. `git log --merges -1` in the checkout shows `request <id>: <title>`.

## Disable

1. Remove `SCRIPTORIUM_REQUESTS` from the shell or the service plist and
   restart. For the service:

   ```sh
   plutil -remove EnvironmentVariables.SCRIPTORIUM_REQUESTS \
     ~/Library/LaunchAgents/local.scriptorium.plist
   scripts/service.sh reload
   ```

   The ✦ button goes away, `r` does nothing, and the server mounts none of the
   console's routes and runs none of its background clean-up.
2. What stays: the files under `<state dir>/requests/` and
   `<state dir>/request-runs/`, any worktree of a run that was waiting for
   you (`git worktree list` shows them; remove one with
   `git worktree remove <path>`), and the merged commits in your history.
