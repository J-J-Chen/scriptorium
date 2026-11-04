# Operations

Running Scriptorium day to day: what it costs, where to see that cost, how
its log is kept small, how to update it, and how releases are cut.

## Resource budget

Settings › Resources shows what the server costs and which terminal is
responsible for it. It reads `GET /api/diagnostics` each time Settings opens
and after each change made there (a close included); nothing polls it.

### What a unit costs

Measured on macOS; your numbers move with the terminal's size and history.

| Unit | Rough cost |
|---|---|
| An idle terminal host (one ptyhost daemon) | 17–20 MB RSS |
| A host holding a large transcript tail | about 60 MB with a 40 MB tail |
| A server-side mirror with full scrollback | 50–70 MB at 120–200 columns |
| A browser terminal | about 170 MB at 50,000 rows and 200 columns |

A browser terminal keeps `SCRIPTORIUM_BROWSER_SCROLLBACK` rows of history
(20,000 by default, 50,000 on an install from before 5.13; a value outside
1,000 to 200,000 is clamped), served to the page as `/api/config`
`terminalScrollback`. Set it in the shell or an env file and restart the
server; an open tab picks the new value up when it reloads (the requests
console's Restart button reloads its own tab when the value changed). It is
one of the `budgets` below.

### Reading the numbers

- **Mirror `estBytes`** is `bufferRows × cols × 12`: xterm keeps each cell in
  three 32-bit words. `bufferRows` grows up to the visible rows plus the
  mirror's scrollback (`SCRIPTORIUM_SCREEN_SCROLLBACK`).
- **Host RSS and descendants** come from one `ps` taken when you ask, kept for
  10 seconds unless a terminal or its host changed since, so a process that
  started inside those 10 seconds counts from the next read after them. When
  `ps` fails, the RSS columns are blank and `processError` says why.
- **Transcript** is the size of the terminal's transcript file on disk.
- **`elu`** is the event loop's utilization over the last minute at most,
  sampled every 10 seconds; `activeMs` and `idleMs` count since boot.
- **`timers`** lists the periodic steps registered through the server's
  lifecycle (`every`), with their period, run counts, failures and slowest
  run: the event-loop sampler, the daily retention pass, the stores' sweeps
  and heartbeats (`notifications.*`, `workspaces.*`, `tasks.*`), each
  notification source's reconcile (`notifications.reconcile.<source>`), the
  socket pings (`*.ws-ping`) and the agent timers (`agents.*`). When their
  feature is on it also lists `leak.sweep`, `api-auth.log-flush`,
  `requests.reap`, the mirror eviction sweep (below) and the Slack
  plugin's `slack.*` timers, and `logs.rotate` (every 10 minutes) when the
  server's stdout or stderr is a service log it may rotate ([Log
  rotation](#log-rotation): under launchd, `service.sh` or `server.sh start`,
  never under a terminal or a pipe). A core step that
  throws is logged with its stack and counted in `failures`, and its timer
  keeps running; a plugin's step counts in its plugin's health instead.
  Debounces, one-shot retries and per-connection heartbeats are not listed.
- **`spawns.byCommand`** counts the child processes started through the
  platform adapter since boot, per command. With every integration off and no
  terminals, only a diagnostics read starts one (its `ps`), plus, on the
  primary install, the leak sweep's `ps` (and sometimes `lsof`) every
  `SCRIPTORIUM_LEAK_SWEEP_MS` (5 minutes by default). On macOS a server whose
  output is a service log also counts one `lsof` from its boot (log
  rotation's append check), and no more.
- **`events`** describes the events socket that pushes the terminal list to
  open tabs: `connections` (one per tab), `terminalsSubscribers` (the tabs
  subscribed to it and visible), `ticking` (its 1-second check runs only
  while one exists) and `seq.terminals`, which counts the changes it has
  found since boot.
- **`budgets`** lists each budget's value and where it came from: `env`,
  `.env.local`, `settings` or `default`, and the budget preset in force with
  the rule that picked it (`preset`, `rule`; below).

### Budgets

| Budget | Set with | Default |
|---|---|---|
| Transcript tail kept per terminal | `SCRIPTORIUM_TRANSCRIPT_TAIL_BYTES` | 10 MiB (30 MiB on an install from before 5.13) |
| Server mirror scrollback | `SCRIPTORIUM_SCREEN_SCROLLBACK` | 20,000 rows |
| Browser terminal scrollback (above) | `SCRIPTORIUM_BROWSER_SCROLLBACK` | 20,000 rows (50,000 on an install from before 5.13) |
| Free the server mirror of an exited, hibernated or dead terminal nobody viewed for this many minutes (0: off; below) | `SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN` | 30 (0 on an install from before 5.13) |
| All server mirrors together, in MiB, before the least recently viewed of those are freed (0: off; below) | `SCRIPTORIUM_MIRROR_BUDGET_MB` | 512 (0 on an install from before 5.13) |
| Retention mode (below) | `SCRIPTORIUM_RETENTION` | `enforce` (`report` on an install from before 5.13) |
| Trim an exited terminal's transcript idle this many days (0: off) | `SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS` | 14 (0 on an install from before 5.13) |
| What an idle or over-budget transcript keeps | `SCRIPTORIUM_TRANSCRIPT_IDLE_TAIL_BYTES` | 1 MiB |
| All transcripts together (0: off) | `SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES` | 2 GiB (0 on an install from before 5.13) |
| Hibernate a terminal idle this many hours (0: off; below) | `SCRIPTORIUM_IDLE_HIBERNATE_HOURS` | 0 |
| Open terminals past which one card suggests Close or Hibernate (0: off) | `SCRIPTORIUM_TERMINAL_SOFT_CAP` | 20 (0 on an install from before 5.13) |
| Open terminals at which a new one is refused (0: off) | `SCRIPTORIUM_TERMINAL_HARD_CAP` | 0 |
| A Requests run log's size before it rotates to `.log.1` (0: no cap) | `SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES` | 8 MiB (0 on an install from before 5.13) |
| Retention removes a finished request's run logs this many days after its last update (0: off) | `SCRIPTORIUM_REQUEST_RUNLOG_DAYS` | 30 (0 on an install from before 5.13) |

**Budget presets.** A new install runs the `default` preset, the smaller
budgets above. An install that already held state when it first booted 5.13
(a `settings.json`, workspaces, terminals or transcripts, a state dir it
cannot list, or the checkout's own `.logs`) runs `legacy` and keeps its old defaults, so an upgrade never shrinks
anything. The server records the preset in `settings.json` (`budgets.preset`)
on its first boot and logs it on each boot as `[boot] budgets t+<n>ms
wall=<ms> preset=<p> rule=<r> transcriptTailBytes=<n>`. An env line or a stored setting still beats either
preset's default. To move an older install onto the new defaults, stop the
server, run `node scripts/settings.mjs set budgets.preset default` (it lists
the budgets that change) and start it again. A terminal host already running (a
ptyhost daemon) keeps its old tail until it respawns.

A fresh install's other target, which a later release switches on as its
setting lands: hidden tabs reloading on their own. Each new budget joins the
list above with its source.

**Mirror eviction.** The server keeps a copy of each terminal's screen and
history (its mirror) so a reconnecting tab gets the screen back at once. A
check every minute frees the mirror of a terminal whose shell has exited,
been hibernated or died, once nobody has viewed it for
`SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN` minutes, and, while all mirrors together
hold more than `SCRIPTORIUM_MIRROR_BUDGET_MB`, the least recently viewed of
those first. A running terminal is never freed (it still counts toward the
total), nor one that is open, waiting to confirm an agent's finish or still
being read. Opening a freed terminal rebuilds its screen from its transcript,
as after a restart; Settings › Resources shows its mirror as `dormant` (the
mirror cell's tooltip) and `/api/diagnostics` adds `dormantReason`
`evicted`. The log says `[mirror-evict]` for each check
that freed something.

**Idle hibernation and the terminal caps.** With
`SCRIPTORIUM_IDLE_HIBERNATE_HOURS` set, a check every 5 minutes hibernates up
to 4 terminals that nobody viewed and that printed nothing for that long, when
nothing but the shell, or an agent the server can resume, runs in them: a
foreground or background job keeps a terminal awake, and so does anything an
agent runs besides its MCP servers (a dev server or a watcher it left running
in the background, a language server). A hibernated terminal ends its daemon,
shell and agent with its MCP servers and keeps its history. Its window shows "Hibernated (idle 3h) — Enter or Restore"
over that history and sends nothing you type. It wakes only when you click
Restore or press Enter in it in edit mode (outside edit mode the banner says
"i then Enter"), which starts a fresh shell and resumes the agent; that Enter
is not passed on, so the agent never receives an empty prompt. Switching
workspaces, reconnecting or reloading never wakes one. Settings › Resources
hibernates a terminal by hand, whatever the setting: Hibernate asks in its row
first, and the server refuses (and says why) while a job or a busy agent runs
in it. Opening a terminal past the soft cap posts one notification; at the
hard cap the server refuses a new terminal, and the error says to close or
hibernate one first. Review sessions keep their own hibernation (Reviews).

Before rolling back to a release without idle hibernation, Restore or close
every hibernated terminal (`GET /api/terminals` marks each `hibernated`). The
release before it keeps such a terminal down with no way to wake it, so after
the rollback it can only be closed. Review sessions are not affected.

`node scripts/probe-resource-budget.mjs` checks the idle cost on an isolated
instance (no leak sweep): with every integration off and no terminals, 20
seconds of idle stay under 5% event-loop utilization, start no process through
the platform adapter and keep the server under 300 MB RSS.

## Storage and retention

Settings › Storage shows how much disk the state dir uses and what retention
would remove or trim now. It reads `GET /api/storage` each time Settings opens
and after each change made there; nothing polls it. The server keeps its
counts for 10 minutes and its list for a minute (a fresh list runs the one
`ps` below when it has a candidate). The panel shows:

- **bytes per category**, with a total; a size marked ≥ is a count that
  stopped early;
- **the mode**: `report`, `enforce`, or `enforce, waiting` (for the first
  Apply now);
- **the candidates**: how many files, their bytes and about how much a trim
  or delete frees. "Show the files" lists each one with its kind (which rule
  lists it), action, reason, size and age;
- **what was kept and why**, for example files of closed terminals under a
  day old, or the orphan rule skipped this boot;
- **the last pass**.

**Apply now** first lists the files it will delete or trim and does nothing
until you confirm (Cancel is the default). The confirm acts on exactly that
list: if the server's list changed meanwhile, nothing is done and the panel
shows the new list to confirm again. A line then says what was removed,
trimmed and freed. In `report` mode it acts that once and the mode stays
`report`; on `enforce, waiting` it also arms the daily pass.

Behind it, `GET /api/storage` counts the state dir by category (transcripts,
terminal hosts, requests, WAKE task history, logs, backups and the rest; sizes
only, never a file's contents, and never through a symlink) and lists what
retention would remove or trim now. Three rules for terminals:

- **Orphans**: a transcript or terminal-host file (`transcripts/<id>.log`,
  `ptyhost/<id>.*`, a host socket) whose terminal is gone: no registry entry,
  no workspace item, every file of it older than a day, and no running process
  naming it (one `ps`, only when there is a candidate). Skipped for the whole
  pass when `terminals.json` had a problem this boot, the boot re-adopted hosts
  it did not list, or it lists nothing beside existing transcripts.
- **Idle transcripts** (`SCRIPTORIUM_TRANSCRIPT_IDLE_DAYS`): an exited or dead
  terminal's transcript untouched that many days is trimmed to its last
  `SCRIPTORIUM_TRANSCRIPT_IDLE_TAIL_BYTES`, keeping the screen modes it ended
  in. Only a file past 1.5x that size is trimmed, so a trimmed file is not
  trimmed again. Never while a viewer, a host or a start is on it.
- **The budget** (`SCRIPTORIUM_TRANSCRIPT_BUDGET_BYTES`): while all transcripts
  together exceed it, the oldest such transcripts quiet a day or more are
  trimmed the same way (again only those past 1.5x the tail), so the total can
  stay over the budget; the panel then says nothing more can be trimmed.

And four more (5.15), each deleting whole files:

- **Request run logs** (`SCRIPTORIUM_REQUEST_RUNLOG_DAYS`, 30): the run logs
  (`request-runs/<run>.log` and `.log.1`) of a merged, followed-up, failed or
  complete request last updated more than that many days ago, never while it
  has a run or a merge in progress; the request itself stays in the list.
  Separately, a run's log that reaches `SCRIPTORIUM_REQUEST_RUNLOG_MAX_BYTES`
  (8 MiB) moves to `<run>.log.1` (replacing the older one) and a new one
  starts, so a run keeps at most twice that; the peek shows both.
  `DELETE /api/requests/:id` (the console's **Delete…** on a finished
  request, which asks first) removes the request and all its run logs at
  once.
- **Review launch receipts**: the launch files under `pr-reviews/launches/`
  ten minutes past their last use, never one a review still starting needs.
- **Quarantined state files**: a `<file>.corrupt-<time>` copy a load moved
  aside more than 30 days ago, except the newest copy of each file. Never in
  `claude-logins/` or `transcripts/`.
- **State file backups**: copies in `backups/` beyond the newest five per
  file (one for `settings.json` and `secrets.json`).

On an install from before these budgets (the legacy preset) both request run
log keys default to 0 (off) and nothing is removed without Apply now. Set
either in the env or `.env.local` (0 turns it off). WAKE task history
(`tasks-history.json`) is permanent: no rule removes or trims it; the panel
shows its size, tagged "kept for good".

**When it acts.** The server runs a pass once the terminals it restored at boot
have settled (if that takes over 10 minutes, the boot pass only lists and
acting waits for the restore), then every 24 hours, and logs `[retention] pass trigger=<boot|daily>
mode=<m> armed=<yes|no> candidates=<n> bytes=<n> ps=<0|1> ...` plus a
`[retention] removed …` or `trimmed …` line per file. In `report` mode a pass
only lists. In `enforce` mode it acts when armed: `SCRIPTORIUM_RETENTION=enforce`
in the env or `.env.local`, an install that began on the default preset, or
one Apply now. An install moved to the default preset later (`settings.mjs set
budgets.preset default`) lists until its first Apply now, which records
`budgets.enforceArmedAt` in `settings.json`. `POST /api/storage/apply` (Apply
now) acts once in either mode on the list shown (a list that changed since
answers 409 with the new one). Retention never posts a notification.

## Log rotation

The server keeps its own service log small. At boot and then every 10 minutes
it looks at the file its stdout and its stderr write to, when that is one of
these in the state dir:

- `launchd.out.log`, `launchd.err.log` (a hand-made plist's
  `StandardOutPath`/`StandardErrorPath`);
- `logs/service.out.log`, `logs/service.err.log` (`scripts/service.sh
  install`);
- `logs/server.log` (`scripts/server.sh start` with no service).

A file past `SCRIPTORIUM_LOG_MAX_BYTES` (10 MiB, 10485760 bytes, when unset or
0) is copied to `<name>.1` beside it, replacing the older copy, and then
emptied, so each log keeps at most about twice the cap. Set the key in the
shell env (the plist) or `settings.json`, never `.env.local`; a change takes a
restart. In the env or a hand-edited `settings.json` a value under the 1 MiB
floor counts as 1 MiB, with a `[config]` warning; `node scripts/settings.mjs
set logging.maxBytes <bytes>` and `PATCH /api/settings` refuse one, naming the
range, and store 0 as 0, which keeps following the default. The copy is made
as `<name>.1.tmp` and put in place, on disk, just before the live file is
emptied: a copy that fails or is cut short is removed, and both the live file
and the older `<name>.1` stay whole. It is not tried while the disk has less
free space than the file's size plus 64 MiB. Each rotation logs one stdout
line, which starts the emptied file when that is stdout's own:

```
<time> INFO [log-rotate] rotated <file> (<bytes> bytes) to <file>.1
```

Both files are readable only by you (0600); a live file under the cap is set
to 0600 at each pass too.

It acts only on a file the server writes through a descriptor opened for
appending (launchd's log paths and the shell's `>>` are), checked once at boot
with one `lsof` on macOS or `/proc/self/fdinfo` on Linux: emptying a file that
a plain descriptor writes would leave a run of NUL bytes up to that
descriptor's old offset. When it cannot prove that (no `lsof`, another
platform, a log opened some other way) it leaves the file alone and logs once
per boot, one of:

```
<time> WARN [log-rotate] not rotating <file> (fd 2: O_APPEND unproven, <why>)
<time> WARN [log-rotate] not rotating <file> (fd 2 is not O_APPEND: a truncate would leave a hole of NUL bytes)
```

Two more warnings, each logged once until the next pass that gets past it
(the file is tried again every 10 minutes):

```
<time> WARN [log-rotate] not rotating <file> for now: <bytes> bytes to copy, <free> free on its volume (a copy leaves at least 67108864)
<time> WARN [log-rotate] <file>: rotation failed: <error>
```

A server whose output is a terminal or a pipe (`npm start`, `scripts/dev.sh`,
every probe) has nothing to rotate and logs nothing about it.

**Reading a log across a rotation.** `tail -F` (`scripts/service.sh logs -f`)
follows the emptied file. A reader that keeps a byte offset treats a live file
shorter than its offset as rotated: what came after the offset is in
`<name>.1` from that offset on, then in the live file from its first byte.
`scripts/server.sh start`'s failure output and `scripts/api-auth-report.mjs`
(which reads `<log>.1` first) do so. For an older line, such as the previous
run's `[shutdown] exit=` line, look in `<name>.1` too. Settings › Storage
counts `launchd.*.log` and their `.1` copies under Logs.

## Updating

`npm run update` brings a checkout up to date with its branch's upstream (for
a clone, `origin/main`) and restarts the service when this install runs it.
`npm run update -- --check` only says what an update would do, and changes
nothing (npm keeps an option written before the `--` for itself, but
`npm run update --check` still only checks; `--yes` must follow the `--`).
`scripts/update.sh help` is the full contract.

In order, it:

1. **Refuses, changing nothing** (exit 1), when `node_modules` is a symlink
   (the checkout shares another one's install, as a worktree from
   `scripts/wt.sh` does: update the checkout that owns it), when the checkout
   has local changes (a changed, staged or untracked file; ignored files do
   not count), when HEAD is detached or the branch has no upstream, or when
   the branch has commits its upstream lacks. An update only fast-forwards.
2. **Fetches and shows the plan**: `git fetch --tags`, then the new commits,
   the `CHANGELOG.md` sections between this version and the target's (and the
   target's `[Unreleased]` entries this checkout lacks), whether npm will run
   and whether the service will restart. `--check` stops here. Otherwise it
   asks on the terminal; `--yes` skips the question. With no terminal and no
   `--yes` it refuses: a piped answer never confirms.
3. **Fast-forwards** to the commit the plan showed: `git merge --ff-only
   <target>`. Commits fetched since (by your editor while the question
   waited, say) are not merged.
4. **Installs what the new lockfile needs**: `npm ci` when
   `package-lock.json` changed (or there is no `node_modules`); else
   `npm rebuild` when the Node the service runs has another module ABI than
   the one `node_modules` was installed for. First it copies `node_modules` to
   `<state dir>/backups/node_modules.prev/<checkout>-<id>/node_modules`, one
   copy per checkout. On macOS that is an APFS clone, quick and sharing disk
   blocks; on Linux it is hard links for `npm ci`, and a full copy for
   `npm rebuild` or when the state dir is on another filesystem. npm runs
   with the service's Node first on `PATH`.
5. **Checks that the new code loads**: the restart preflight that
   `scripts/service.sh restart` runs, with the service's Node.
6. **Checks that the state files would load**: `node scripts/state.mjs
   migrate --dry-run` against the state dir. A file the new version would
   quarantine, or one it cannot read, stops the update; files it would
   migrate, or open read-only as newer, are listed and do not.
7. **Restarts only a service this install owns**: `scripts/service.sh
   restart`, when launchd's job for the label (`SCRIPTORIUM_SERVICE_LABEL`,
   else `local.scriptorium`) runs this checkout's `server.js` on this
   install's state dir. Otherwise it says why and ends with "restart your
   server": restart it the way you started it.

**A failure after the merge rolls back.** The update puts the checkout back on
the old commit (`git reset --keep`) and, when step 4 ran, moves the copy back
over `node_modules`: no reinstall, no network. It prints `Rolled back to
<commit>` and a `Remedy:` line (what npm reported, a Node to install, a state
file to restore), and exits 3. Ctrl-C, closing the terminal, or a closed
output pipe (`| head`) roll back the same way. Once the rollback starts it
cannot be stopped: another Ctrl-C is ignored, and it prints only when it is
done, so it finishes even when the terminal is gone. The service is restarted
only once every check passed, so a failed update leaves the running server as
it was. Exit 4 means the rollback itself did not finish: the message lists
each step as done or left, with the command that finishes a step left. That
happens when a file the update changed was edited while it ran (`git reset
--keep` refuses to drop the edit, and you decide), or when removing the new
`node_modules` or moving the copy back fails.

Exit status: 0 updated, already up to date, or `--check`; 1 refused, nothing
changed; 2 a usage error; 3 failed and rolled back; 4 the rollback did not
finish.

**What it leaves behind.** The copy stays at
`<state dir>/backups/node_modules.prev/<checkout>-<id>/node_modules` until
this checkout's next update that runs npm replaces it; two checkouts on one
state dir each keep their own. Settings › Storage counts it under Backups, at
its full size although a clone or hard links share disk blocks with
`node_modules`; retention never removes it, and you can delete it once the new
version has run a while. With an older install whose state dir is the
checkout's own `.logs`, the copy is inside the checkout: git ignores it, and it
is named `node_modules`, so whatever skips `node_modules` (the app's file
search among them) skips it too. `node_modules/.scriptorium-abi` records the module ABI the
install was made for, written after each successful update; an install from
before the first `npm run update` has none, so step 4 cannot see a Node
upgrade there and the preflight's native module check catches it instead
(its remedy is `npm rebuild`).

`SCRIPTORIUM_UPDATE_NPM` and `SCRIPTORIUM_UPDATE_RESTART` replace the npm
command and the restart command for `probe-update` only. Set them in the
shell, never in `.env.local` (`probe-config-env` refuses such a line). An
instance in `probe` mode refuses to update unless the restart is replaced.

## Releases

Releases are tagged snapshots of the private repository, published to the
public one. Install with `git clone -b stable …`: `stable` moves only when a
release is published, so `npm run update` on it ([Updating](#updating))
brings the next release. Read that release's **Upgrade notes** in
[CHANGELOG.md](../CHANGELOG.md) first; the update's plan shows them.

**Versions.** While the version is 0.x, a minor release (0.y.0) carries
features or anything that needs upgrade notes, and a patch release (0.y.z)
carries fixes only. The first public snapshot, 0.1.0, is one untagged commit;
the first tagged release is v0.2.0.

**What never changes.** The public `main` and `stable` are never rewritten:
branch protection refuses a force push or a deletion. A pushed tag is never
deleted; a mistake is fixed with a patch release.

**Contributions.** A pull request on the public repository, Dependabot's
included, is never merged on GitHub. `scripts/import-public.sh <number>`
applies it to a fresh private worktree, commit by commit, with its
authorship and an `Imported-From: <repo>#<number>@<sha>` trailer naming each
commit's own public sha (or `--commit <sha>` for a single commit of the public
`main`, trailer `Imported-From: <repo>@<sha>`). It is gated and
merged like any other change, and the next release prints the command that
closes the pull request with "Released in v<version>".

**The changelog.** Every change a user would notice goes under
`## [Unreleased]` in CHANGELOG.md (Keep a Changelog 1.1: Added, Changed,
Deprecated, Removed, Fixed, Security). An `### Upgrade notes` line is required
when a change bumps a state file's version (`state-files.js`), changes the
ptyhost protocol range, adds, renames, re-defaults or retires a setting
(`config/schema.js`, a budget's `legacyDefault` included), or raises `engines`
or `.nvmrc`. `node scripts/check-upgrade-notes.mjs --base <ref>` lists such
changes since `<ref>` and fails unless the diff adds an upgrade-notes line
(under `[Unreleased]`, or in a release section the diff cuts); CI
runs it on every pull request. A deprecation is listed under `### Deprecated`
with an upgrade note, and is removed no earlier than the next minor release,
by a change that names the release that deprecated it.
`node scripts/changelog.mjs check` checks the format.

**Cutting a release** (`scripts/release.sh`):

1. `scripts/release.sh prepare <version>`, in a worktree. It refuses a dirty
   tree, an empty `[Unreleased]` or a version that is not newer. It checks the
   upgrade notes since the last tag and runs `npm test`. It then needs a
   successful full CI run on the merge base with `origin/main`; if there is
   none, it prints the `gh workflow run ci.yml -f profile=full` command and
   stops. Starting that run is an owner step, because it runs macOS jobs.
   Finally it sets the version in `package.json` and `package-lock.json`,
   moves `[Unreleased]` into `## [<version>] - <date>` and commits
   `release: v<version>`. That commit merges like any other change.
2. `SCRIPTORIUM_PUBLIC_CLONE=<clone> scripts/release.sh --publish <version>`,
   where `<clone>` is a clone of the public repository outside this checkout,
   with its own `user.name` and `user.email` (the public identity), and a
   full clone (not `--depth` or `--single-branch`). It refuses unless every
   commit on public `main` after the last release tag (for the first release,
   the single 0.1.0 commit) is named by its own sha in an `Imported-From`
   trailer, so nothing merged on GitHub is lost; a merge also counts when it
   adds nothing of its own. A change already in the private tree is recorded with
   an empty private commit carrying `Imported-From: <repo>@<sha>`. It also
   refuses when `[Unreleased]` has entries at the source (`--from`, default
   `main`): publish from the release merge, `--from <sha>`. It stages
   `git archive` of that ref, without the export-ignored and private
   paths, regenerates `plugins/index.js` there, and scans the staged tree and
   the lines it adds with the publish-hygiene check (`--release`: it needs
   the denylist) and gitleaks. It refuses on any hit, and when gitleaks is
   not installed. Then, in the clone only, it commits `scriptorium
   v<version>`, tags `v<version>` and moves `stable` to the tag.
3. It prints the diffstat, the added and removed files, the scan report and
   the commands it never runs: one atomic push (`--atomic`) of `main`,
   `stable` and the tag from the clone, one `gh pr close` per imported pull
   request, and the private tag, pushed by name (never `--tags`). Reviewing
   and running them is the owner's step.

The release scripts read three shell variables, none of them an app setting:
`SCRIPTORIUM_PUBLIC_CLONE` (the public clone), `SCRIPTORIUM_PUBLIC_REPO`
(`owner/name`, when the clone's `origin` does not name the repository) and
`SCRIPTORIUM_RELEASE_REPO` (the private repository `prepare` passes to `gh
-R`, when `gh` cannot read it from `origin`, for example through an ssh
alias).

## Uninstall

`scripts/purge.sh` removes everything an install wrote and then lists what it
left alone. Run it from the checkout that runs the install:

```
scripts/purge.sh --dry-run                        # the plan; changes nothing
scripts/purge.sh                                  # asks you to type the state dir's path
scripts/purge.sh --state-dir "<dir>"              # another state dir of this checkout
scripts/purge.sh --include-legacy                 # a state dir in the checkout's .logs
```

It finds every path the way `node scripts/doctor.mjs --paths --json` reports
them (`--state-dir` overrides the state dir), prints the plan, and asks for the
state dir's full path to be typed at the terminal. `--yes` skips the question,
but only when run from a terminal. Then it:

1. **Stops the service**, if one is this install's. A LaunchAgent plist in
   `~/Library/LaunchAgents` counts only when its program is this checkout's
   `server.js` and its state dir is the one being purged; the
   `SCRIPTORIUM_SERVICE_LABEL` setting is never trusted for this. The plist is
   booted out, and purge waits until launchd lets go.
2. **Ends processes** that belong to the install: its terminal hosts (by
   where their transcript, else their socket, lives: the state dir's
   `transcripts/` and `ptyhost/`, or the terminal socket dir
   `/tmp/ptysock-<uid>-<hash>` used when the state dir's path is too long for
   a socket), everything running in its terminals, and any other process whose
   command line names a path inside those dirs. A sibling such as
   `scriptorium 2` never matches, and neither do the values of a working-dir
   flag (`--cwd`, `--add-dir`, `--cd`, `-C`). Processes in another install's
   terminals are listed but left running. The rest get SIGTERM, then SIGKILL
   after 3 seconds.
3. **Removes the plist** from step 1.
4. **Removes this checkout's Cursor hooks** from `~/.cursor/hooks.json`: only
   the entries whose command lies inside this checkout or its `.viewer-bin`.
   Another install's and your own hooks stay. All of them stay while another
   install of this checkout still uses them: a LaunchAgent that runs this
   checkout on another state dir, or a running server on its default state dir.
5. **Deletes the state dir** (workspaces, transcripts, settings and
   `secrets.json`, the stored credentials) and its socket dir, whichever
   spelling of the path the server was started with.
6. **Lists what it left alone**: the agents' own session stores
   (`~/.claude/projects`, `~/.codex/sessions`, `~/.cursor`), workspace dirs
   outside the state dir, ticket worktrees, macOS Notification Center entries,
   any Keychain items you added, the checkout and its `.viewer-bin`.

It refuses, changing nothing, when the state dir:

- is not strictly inside `~/Library/Application Support`, `$XDG_STATE_HOME`
  (else `~/.local/state`) or the temp dir, or is `$HOME` or one of those dirs
  itself. The checkout's own `.logs` (an older install's state dir) needs
  `--include-legacy`;
- holds no `terminals.json` or `workspaces.json`, no `ptyhost/` with
  `transcripts/`, and no server lock (a lone `settings.json` or `transcripts/`
  could be any app's), has a `.git` within four levels (remove an old review
  checkout under `pr-reviews/checkouts/` with `git worktree remove` first),
  contains the checkout, or is a symlink;
- holds another install's state: below its top, a `server.lock` or a stopped
  server's `ptyhost/` with `transcripts/`, or a LaunchAgent whose state dir
  lies inside it;
- is held by a running server that is not the LaunchAgent from step 1, or that
  LaunchAgent runs but does not hold it. Stop that server first;
- is the install whose terminal you are typing in (one of its terminal hosts
  is an ancestor of purge): run purge from a terminal outside Scriptorium
  (Terminal.app, iTerm), since it would end its own.

The guards run again after you confirm and before anything is deleted. A step
that fails (a service launchd will not let go of, a process that outlives
SIGKILL, a Cursor hooks file it cannot write) stops the purge before the state
dir is deleted, so it can run again.
