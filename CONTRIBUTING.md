# Contributing

scriptorium accepts pull requests. This page covers how to set up, where to
work, how to check a change and how a pull request lands. Report a security
problem through [SECURITY.md](SECURITY.md), not a pull request.

## Before you start

- The [README](README.md) lists the requirements. macOS is fully supported,
  Linux on a best-effort basis, Windows not at all. Agent tracking needs zsh.
- [CLAUDE.md](CLAUDE.md) is written for coding agents (`AGENTS.md` is a link
  to it), and it is also the shortest list of the project's rules for people:
  the hard rules, where each area's code lives, and the doc for each area.
- Each area has a doc in [docs/agents/](docs/agents/). Read it before you
  change that area. It ends with a "Verification gates" table that says which
  checks to run.

## Set up

Fork the repository, then:

```sh
git clone https://github.com/<your-user>/scriptorium.git
cd scriptorium
npm ci
npm run doctor
```

Run `npm ci` here, in your main checkout, and not in a worktree (see below).
The browser checks (`npm run gate:fe` and the `*-browser` probes) drive a
headless Google Chrome. They look for it in `/Applications`; set
`CHROME_PATH` if yours is elsewhere.

## Work in a worktree

Keep your main checkout clean. Make every change in a worktree, verify and
commit it there.

```sh
scripts/wt.sh new badge-title    # ../scriptorium-worktrees/badge-title, on branch wt/badge-title
scripts/wt.sh port badge-title   # this worktree's dev port (3800-3949)
scripts/wt.sh list
scripts/wt.sh rm badge-title     # removes the worktree and deletes its branch
```

- `wt.sh new` links the worktree's `node_modules` and `.env.local` to your
  main checkout's.
- `wt.sh rm` forces the removal: uncommitted changes are lost, and the branch
  is deleted even if it was never merged. Push first.
- **Do not run `npm ci` or `npm install` in a worktree.** Its `node_modules`
  is a link to the main checkout's, so an install would rewrite the
  dependencies your running server uses. If your change touches dependencies,
  give the worktree its own copy first: `rm node_modules && npm ci` inside it
  (`rm` removes only the link).

## Run a dev server

```sh
cd ../scriptorium-worktrees/badge-title
PORT=$(scripts/wt.sh port badge-title) scripts/dev.sh
```

- `scripts/dev.sh` runs the checkout it is in, in the foreground (port 3778
  unless you set `PORT`). It keeps its state in `.dev-state/` inside that
  checkout (git-ignored), so your everyday server's terminals and workspaces
  are untouched.
- It sets `SCRIPTORIUM_MODE=dev`. The mode decides what a server may touch:
  `primary` is your everyday server and uses your real accounts; `dev` and
  `probe` do not. A dev server reaches Slack, Linear, Google and Anthropic
  only as loopback test servers, ignores credential and integration lines in
  `.env.local`, has the Restart button off, and runs most opt-in features
  only with a test fixture. The top bar shows a `dev :<port>` badge. See
  [Instance mode](docs/reference/environment.md#instance-mode-scriptorium_mode).
- `SCRIPTORIUM_MODE` is a shell-only name. Never put it, or any other
  shell-only name, in `.env.local`: every worktree shares that file through
  its link, so a line there would reach every dev and test server.
- For live Slack in a dev server, start it with `SCRIPTORIUM_DEV_SLACK_SOCKET=1`
  (it sets `SCRIPTORIUM_DEV_ALLOW_UPSTREAM=1`, which lets that server reach
  real upstreams) and the Slack tokens exported in that shell. It then competes with your
  everyday server for Slack's events, so do it only on purpose.
- Front-end files (`public/`) are served uncached: reload the page to see a
  change. A server-side change needs a restart: Ctrl-C, then run `dev.sh`
  again.
- To stop a dev server you put in the background, run
  `pkill -f <full path of the checkout>/.dev-state`. That also ends its
  terminals.
- Never test against the server you use every day. Its terminals are real
  sessions: resizing one reshapes the terminal under whatever runs in it.

## Check your change

### `npm test`

`npm test` runs both linters, the type check (`npm run typecheck`: `tsc` over
the files whose first line is `// @ts-check`), the `node:test` units in
`test/unit/` and every unit-tier probe ([Testing](#testing)). It tells you whether the tree is green,
and CI runs it on every pull request. It does not replace the gate row.

### The gate row

Find the row for each file you touched in its area doc's "Verification gates"
table, and run what it says. The rows every area shares are in
[CLAUDE.md](CLAUDE.md). Some of them:

| you touched | run |
|---|---|
| a root `*.js`, `config/**`, `src/` or `scripts/**/*.mjs` | `npm run lint:server`, plus the file's own row |
| `public/js/**` | `npm run gate:fe`, plus the file's row in [public/js/CLAUDE.md](public/js/CLAUDE.md) |
| a file that opens with `// @ts-check` | `npm run typecheck`; keep the pragma (`probe-ts-ratchet` fails a file that loses it or adds a later `// @ts-nocheck`), and give one to every new file under `src/server/core/` or `src/server/http/` |
| a new env name | its row in `config/schema.js`, then `npm run config:gen` |
| `CLAUDE.md` or a doc in `docs/agents/` | `node scripts/probe-agent-docs.mjs` and `node scripts/probe-doc-banners.mjs` |

In the gate tables, a bare `probe-x` means `scripts/run-probe.sh probe-x`
(it finds the probe in `scripts/` or its plugin's `probes/`), and "(unit)" or
"unit tier" marks a probe that `npm test` runs.

## Testing

The tests are probes: one Node script each, in `scripts/` or a plugin's
`probes/`, with one line in `test/probes.json` that gives its tier.

| tier | what the probe does | run the tier |
|---|---|---|
| `unit` | no server, terminal, browser or network | `npm test` |
| `integration` | boots its own server on a temporary state dir | `npm run test:integration` |
| `terminal` | starts terminal daemons and shells | `npm run test:terminal` |
| `browser` | drives a headless Chrome | `npm run test:browser` |
| `native`, `manual` | a real agent CLI, or deploy tools | by name only |

`npm run test:all` runs the first four. `npm run probes:list` lists every
probe with its tier and what it needs. `npm run coverage` runs the unit and
integration tiers with V8 coverage on and prints line coverage per area; the
HTML report goes to a temporary directory outside the checkout (`-- --out
DIR` picks one).

`node:test` files are tests too. `test/unit/**/*.test.mjs` run in the unit
tier (the `node-test-unit` entry) and `test/integration/**/*.test.mjs` in the
integration tier (`node-test-integration`); an integration suite boots its
server through `test/helpers/probe-server.mjs`. `test/integration/routes.test.mjs`
walks the trust wall for every route and WebSocket path. A new route needs a
behaviour suite that lists it on its `const COVERS = [...]` line, or a line in
`test/route-coverage.json`; that list only shrinks.

### Prerequisites

- Node and the install from [Set up](#set-up), plus git and zsh.
- The browser tier needs Chrome: the default install, or set `CHROME_PATH`.
- Some probes run only on macOS (launchd, AppleScript, the WeChat chip). A
  probe whose needs are missing is a SKIP row, never a failure (a run where
  every probe skipped exits 77: nothing ran).

### Running probes

- One probe: `node scripts/probe-run.mjs <name> ...` (a table at the end), or
  `scripts/run-probe.sh probe-<name>` (just the probe).
- `PROBE_JOBS=4` runs four at once; a probe that fails beside others reruns
  alone. `--junit <file>` writes a JUnit report, and `--node-test <dir>` one
  JUnit file per `node:test` entry, with a test case per check.

The six runners are named selections of that one runner:

| runner | covers |
|---|---|
| `scripts/probe-unit.sh` | the unit tier (what `npm test` runs) |
| `scripts/probe-all.sh` | the terminal backend |
| `scripts/probe-notif-all.sh` | notifications |
| `scripts/probe-slack-all.sh` | Slack |
| `scripts/probe-workspaces-all.sh` | the workspace store |
| `scripts/probe-plugins-all.sh` | the plugins' own probes, and `plugins-off` (each plugin off, then on) |

- Each runner takes probe names, so you can run only what you need:
  `scripts/probe-all.sh geometry`, `scripts/probe-notif-all.sh reconnect dedupe`.
  An unknown name exits 2 before anything runs.
- Every selected probe runs, even after one fails. A PASS/FAIL table ends the
  run, and any failure makes it exit 1.
- `--bail` (or `PROBE_BAIL=1`) stops at the first failure. Ctrl-C stops the
  run and prints the table so far.
- Probes start their own servers on temporary state dirs and free ports, with
  credentials blanked.

### Writing a test

- New pure tests use `node:test` in `test/unit/`.
- An integration probe boots its server through `bootProbeServer` in
  `scripts/probe-lib.mjs` and ends with the harness's `shutdown()`, which ends
  every process under the temporary state dir and removes it. A probe that
  starts a server any other way must run `pkill -f <its temp dir>` on
  teardown: terminal daemons outlive their server, and leaked ones can use up
  the system's ptys.
  A headless Chrome's `userDataDir` goes under that temp dir too.
  [docs/agents/process-hygiene.md](docs/agents/process-hygiene.md) has the
  full checklist.
- Give a new probe its line in `test/probes.json` (its tier, and any
  `needs`) and add a row to the area doc's gate table. `npm test` fails on a
  probe file without one.
- Make sure the probe fails without your fix.

## Use fictional data

The repository is public. Fixtures, comments, docs and commit messages use
made-up people, channels and IDs, such as Ada, `#release-notes`, `ACME-123`
or `acme`. Never copy in a real person's name, login or Slack or GitHub ID, a
real channel, customer or company, a token, or a path from your own machine
(`/Users/<you>`, a launchd label with your name in it).

`node scripts/probe-publish-hygiene.mjs` (part of `npm test`) scans every file
that would be published for:
- secret-shaped strings, real-looking Slack IDs and GitHub avatar URLs;
- your home directory path and a `com.<your login>.` label;
- the entries of an optional private denylist:
  `SCRIPTORIUM_PUBLISH_DENYLIST`, else
  `~/.config/scriptorium/publish-denylist.txt`, one entry per line. Put the
  names you must never publish there, such as your employer's;
- binary files: each one must be listed with its sha256 in
  `scripts/publish-hygiene-assets.txt`. Open an image and check it before you
  list it.

A deliberate exception goes in `scripts/publish-hygiene-allow.txt`, under a
`#` line that gives the reason. A real value that looks made up passes the
probe, so read your diff as well.

## Docs

- When behavior changes, update the area's doc in `docs/agents/`, and its
  gate table when the checks change.
- `docs/reference/environment.md` and `.env.example` are generated from
  `config/schema.js`. Never edit them by hand; run `npm run config:gen`
  (`-- --check` says whether they are current).
- A design doc (`docs/designs/*-DESIGN.md`, `*-HANDOFF.md`) opens with a
  dated `Status:` line. If your change makes one of its claims false, fix the
  claim or add a dated note.
- `CLAUDE.md` loads into every agent session, so it holds only what every task
  needs; `probe-agent-docs` caps it at 16 KiB. Area detail goes in the area's
  doc.

## Coding agents

Claude Code and Codex read `CLAUDE.md` on their own. Notes about your own
install, such as your service label or remotes, go in a `CLAUDE.local.md`
beside it, which git ignores. After you edit it, run
`node scripts/agent-docs-overlay.mjs --write` so Codex reads it too.

## Pull requests

1. Commit on your `wt/<name>` branch. Keep one change per pull request, and
   say why in the commit message.
2. Push the branch to your fork and open a pull request against `main`.
   Describe what changed and why, and list the gate rows you ran with their
   results.
3. CI runs the lints and the unit tier on macOS and Ubuntu, each on Node 22
   and 24 (Ubuntu is advisory for now), and `integration-macos`: the
   integration tier, the terminal tier in ptyhost mode and the browser tier.
   `quickstart` runs the README's quick start on a clean macOS runner and
   checks that its state lands outside the checkout. CI also audits the
   shipped dependencies and scans the tree for secrets with gitleaks. A
   change that bumps a state file's version, the ptyhost protocol, a
   setting's name or default, `engines` or `.nvmrc` must add an
   `### Upgrade notes` line under `[Unreleased]` in CHANGELOG.md; CI checks
   it ([Releases](docs/operations.md#releases)).
4. Pull requests are not merged on GitHub. The maintainer develops in a
   private upstream repository and applies your commits there, with you as
   the author, then runs the gates again. The public repository receives each
   release as one snapshot commit, so your commits do not show in its
   history. Your pull request is closed with a "Released in vX.Y.Z" comment
   when the release that contains it is published.

## License

scriptorium is MIT-licensed (see [LICENSE](LICENSE)). By contributing, you
agree that your contribution is released under the same license.
