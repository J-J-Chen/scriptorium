# GitHub reviews

The Reviews page: a queue of the pull requests waiting for your review, each
reviewed by a Codex session that runs in your own checkout. Off by default.

## What you get

- **A Reviews chip and page** (`o`). The queue holds every open pull request
  on github.com where someone requested your review directly (a request to one
  of your teams does not count). A PR stays after you post, until it merges or
  closes.
- **Review sessions.** `Enter` on a card opens a terminal in your local clone
  of that repository and starts Codex with a first prompt. The default prompt
  asks Codex to review the PR and post nothing yet. Edit it in Reviews
  settings.
- **A "Review ready" notification** when Codex finishes a turn, with an OS
  notification while no scriptorium tab has focus.
- **Verdicts.** `f` opens the Verdict menu: **Approve**, **Approve with
  findings** or **Post findings** (there is no "Request changes"). Your pick
  types its phrase into the session, and Codex posts the review with `gh`.
  The app then reads the PR back and says if the posted review does not match.
- **Housekeeping.** In the Reviews chip's quick queue, `x` (or a card's ✕)
  ignores a request until you are requested again; `u` undoes it while
  **Undo** shows. A session on a merged or closed PR shuts down after 30
  minutes unused; **Restore** brings it back for 24 hours.

Key reference: [keybindings](../keybindings.md).

## Requirements

- The GitHub CLI `gh`, signed in to github.com (`gh auth login`). The app runs
  `/opt/homebrew/bin/gh` if it exists, else `gh` on your `PATH`;
  `SCRIPTORIUM_PR_REVIEWS_GH` names another binary. GitHub Enterprise hosts are
  not supported.
- The `codex` CLI, signed in. See [agents](agents.md).
- zsh: sessions start through the app's zsh integration.
- A local clone of each repository you review, under the app's allowed file
  roots (your home directory by default). Its `origin` remote must point at
  that GitHub repository.
- Your primary instance. On a dev or probe server the flag does nothing unless
  `SCRIPTORIUM_PR_REVIEWS_GH` is also set (the probes point it at a fake `gh`).

## Setup

1. Sign in: `gh auth login`, then check with `gh auth status`.
2. Add `SCRIPTORIUM_PR_REVIEWS=1` to `.env.local` and restart the server
   (`npm run restart` when it runs as a service), then reload the page.
3. Press `o`. Open **Reviews settings** (the gear at the bottom of the queue).
   Under **Repositories**, map each `owner/repo` to its local folder, and save.
   A review of an unmapped repository does not start; the page says "No folder
   is set for this repository".
4. Optional, in the same dialog: the first prompt (`{PR URL}` becomes the PR's
   link), the verdict phrases and the launch add-ons (`Shift+Enter` on a card).

## Scopes and data

**GitHub.** The app itself only reads. It runs `gh api --method GET` for the
review search, pull requests, reviews, timelines, compares and your rate
limit, with your `gh` login. It never writes to GitHub. Reviews are posted by
Codex in your session, with your `gh` login, after you pick a verdict.

**Codex.** A session runs in your mapped folder: your own working tree, not a
copy. Codex starts with `--sandbox workspace-write --ask-for-approval
on-request`, so it can change files in that folder and its network is
blocked: its `gh` calls ask for your approval first. Model and reasoning
effort come from your Codex configuration (`SCRIPTORIUM_CODEX_EFFORT` pins the
effort). Codex sends what it reads (the PR, your code) to OpenAI under your
Codex login.

PR content is untrusted input. `SCRIPTORIUM_REVIEWS_CODEX_BYPASS=1` (shell env
or service plist only) runs Codex with approvals and the sandbox off. Leave it
off unless you trust every PR you review.

**GitHub quota.** Every `gh` on your machine shares one GitHub allowance of
5,000 REST requests an hour, and search has its own 30 a minute. The queue
searches once a minute and rechecks tracked PRs every 5 to 60 minutes,
depending on how active they are. When the limit is hit, the page says
`GitHub rate limit · resets HH:MM` and waits for the reset (see
[troubleshooting](../troubleshooting.md#reviews-github-rate-limit)).

**What leaves your machine:** `gh`'s requests to `api.github.com`, and
whatever Codex sends to OpenAI and does with its tools in the session.

**What stays on your machine**, in the state dir (see
[Where your data lives](../../README.md#where-your-data-lives)):

- `pr-reviews.json`: your settings, the tracked PRs, ignored requests and
  review runs.
- `pr-reviews/`: the short-lived launch files that hand each session its
  first prompt.
- Review sessions are terminals, so their transcripts are kept like any
  terminal's.

## Verify

- `gh auth status` shows you signed in to github.com.
- After the restart and a page reload the Reviews chip is in the top bar,
  and `o` opens the page. Its footer says when it last updated.
- A banner "Sign in to GitHub CLI with gh auth login to load review requests."
  means `gh` is not signed in.

If something is off, see [troubleshooting](../troubleshooting.md).

## Disable

1. On the Reviews page, close the sessions you no longer need: open a
   session's Verdict menu and click **Close session** (mouse only).
2. Delete the `SCRIPTORIUM_PR_REVIEWS=1` line from `.env.local` and restart
   the server. The chip goes away and GitHub polling stops.

`pr-reviews.json` stays in the state dir, so turning Reviews back on restores
your settings and queue. Delete it, with the server stopped, to start fresh.
