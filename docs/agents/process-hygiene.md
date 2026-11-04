# Process hygiene — leak monitor and probe-harness teardown — agent guide

This doc covers how report-viewer keeps stray processes from piling up: the
teardown rule every probe harness that boots a server must follow (in full; the
root keeps a condensed version under Hard rules), a checklist for writing a
probe, and `leak-monitor.js`, the live
server's sweep that cards leaked ptyhost daemons and runaway orphans and can
kill them. Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Probe-harness teardown (hard rule, full text)

- **Any harness that boots a server on a temp state dir MUST `pkill -f <its own
  tmp dir>` on teardown** (probe-lib's `shutdown()` backstop; the FE probes carry
  an inline copy). Ptyhost daemons deliberately outlive their server, so killing
  only the server strands them: ~80 smoke runs leaked 240 daemons (~9GB RSS) and
  exhausted the ~511-pty system table, breaking every new terminal spawn
  app-wide (2026-07-06).

  Spawn the server through probe-lib's
  `spawnProbeServer` (or `bootProbeServer`, which uses it) and gate readiness on
  `waitForProbeServer`: the tmp dir rides in the server's argv
  (`--rv-probe-dir=`), so that pkill matches the server too (a bare `node
  server.js` carries the dir only in its env and survived it; 2026-10-05); the
  child's OWN listen line, never a 200 from an older survivor, proves the boot;
  an exit/SIGINT/SIGTERM hook kills tracked servers and sweeps every registered
  dir by argv AND env (`scripts/probe-sweep.mjs`) — harness state dirs, and any
  fixture root a probe registers with `reapOnExit(dir)`; and one detached `scripts/probe-orphan-guard.mjs` sentinel per
  dir, started before the first server and alive across every stop/kill9/start,
  sweeps the dir if the probe dies without running the hook (SIGKILL, SIGHUP):
  server up, down, SIGSTOPped or wedged (only when the probe parent is gone,
  never on a server restart). SIGHUP is left to the sentinel so a `nohup` run
  keeps ignoring it. A headless Chrome is covered when `launchBrowser` started
  it (its profile is under the dir). A LaunchAgent a probe
  bootstrapped is booted out before any of those kills, from the dir's
  `.launchd-labels` ("Writing a probe" below).

  A state dir too long for a 103-byte socket path (a long `TMPDIR`, or a probe
  that nests its state dir) makes the server name its daemons' sockets through
  `/tmp/ptysock-<uid>-<sha256(stateDir) first 12 hex>`, outside the dir. The
  daemons still carry the state dir in `--transcript`/`--pidfile`, so `pkill -f
  <dir>` ends them, but the alias dir itself is left in `/tmp`: bootProbeServer
  logs `[probe-lib] socket path <n> bytes (alias)` when it takes the alias, and
  registers, sweeps and removes that dir with its own; a probe that builds a
  long state dir itself registers both (`reapOnExit(dir)` and
  `reapOnExit(aliasDir)`, from `probeSockBudget(stateDir)`). `isSweepableDir`
  admits exactly that shape, for this uid, and never as a symlink.

  Residual: the sentinel is
  itself a process, so a runner that SIGKILLs it together with the probe (e.g.
  by pattern) still leaks; the live leaked-daemons card's Clean up button then
  removes an `rv-` temp dir's hosts when the dir holds a ptyhost daemon (a
  dtach-only dir still needs `pkill -f <dir>`). The button is described under
  `leak-monitor.js` below.

## Writing a probe

- Boot through probe-lib's `bootProbeServer({ env })`: it mkdtemps the state
  dir (`<os.tmpdir()>/rv-probe-*`), takes a port from `freePort()`, sets the
  isolation env, waits for the child's own listen line (`waitForProbeServer`)
  and then for `/api/terminals`, and returns a harness (`start`, `stop`,
  `kill9`, `restart(env)`, `shutdown`). `env` is applied before PORT, the state
  dir, the worktrees root and the mode, so it can never move those;
  it DOES override the defaults (the `WHATSAPP`/`CURSOR_PLUGIN` blanks: that
  is the opt-in path; the pins below), and `restart(env)` can pass credentials
  (they reach loopback fakes only: the upstream guard, 2.11). End with `await
  h.shutdown()`: it deletes the terminals, stops every server it spawned, boots
  out the dir's launchd jobs, runs one SIGKILL pass over the dir's processes
  and their descendants, then `pkill -f <dir>` plus the argv/env sweep, and
  removes the dir. A probe server's shells keep their ZDOTDIR in its shims dir
  under the dir, and a dying zsh's late history or `.zcompdump` write would
  leave the dir behind (ENOTEMPTY), yet neither pkill nor the env match sees
  one: its argv is a bare shell, and macOS `ps -E` hides a platform binary's
  (`/bin/zsh`) env. So the sweep reaches it as its session host's child
  (`descendants`), before `pkill -f` hangs the host up; that sweep (and the
  exit hook's and the orphan guard's) repeats, descendants included, until a
  pass finds nothing (`killProcessesUnderUntilQuiet`), and the removal retries
  (`removeProbeDir`, ~1.5s), the only cover for a shell whose host died first.
  No sweep ever matches or expands the sweeping process or its ancestors.
- **Seeded credentials (2.6b).** `bootProbeServer({ secrets })`,
  `start(env, { secrets })`, `restart(env, { secrets })` and
  `spawnProbeServer({ ..., secrets })` write `<stateDir>/secrets.json`
  (`{version: 1, secrets: {<key>: {value, ...fields, setAt:
  "2026-01-01T00:00:00.000Z", source: "probe"}}}`, 0600, tmp + rename) before
  the spawn, replacing the whole file; a value is a string, or `{value, email,
  scope}` for `google.refreshToken`. Only a call that passes it seeds: a plain
  restart keeps what a Connect wrote, and without it no `secrets.json` is
  written (a probe boot imports nothing). A Connect over a credential in the
  launched env answers 409, so a probe that Connects over one seeds it. Keys
  are `PROBE_SECRET_KEYS` (`probe-secret-store` pins it to `store.keys`; an
  unknown key throws). It refuses a state dir outside the
  probe's temp dir (lexical or real) or one a live server of this process
  uses. `harness.secretsFile` is
  `<stateDir>/secrets.json`.
- **Seeded settings (2.9a).** A server's first boot creates
  `STATE_DIR/settings.json` ([settings](settings.md): adopt-current when
  `workspaces.json` exists, else first-run). The same four calls take
  `settings`: absent, `PROBE_DEFAULT_SETTINGS` (`integrations.{slack,linear,
  gmail,gcal}.enabled` true, `onboarding.completedAt` set, `migratedFrom:
  "probe-lib"`: an existing install, so 2.10's first-run checklist stays shut;
  `budgets.preset` `default`, so the probe runs under a new install's budgets,
  5.13: a probe that needs a size pins `REPORT_VIEWER_TRANSCRIPT_TAIL_BYTES`)
  is linked in only while the state dir has no `settings.json` (a plain restart
  keeps what the server or a PATCH wrote), and only into a state dir inside the
  probe's dir that no live probe server uses (otherwise skipped silently,
  nothing written); `null` seeds nothing, so the server creates its own; an
  object is written exactly (0600, tmp + rename, replacing the file) behind the
  secrets seed's wall, which throws. Both seeds are checked before either
  writes, so a refused one writes nothing. `harness.settingsFile` is
  `<stateDir>/settings.json`; `bootNotifServer(extra, opts)` forwards `secrets`
  and `settings`.
- Env spellings (1.1): `SCRIPTORIUM_X` is canonical,
  `REPORT_VIEWER_X` its alias, and the server refuses to boot when the two
  spellings of an isolation key differ (foundation, config.js). The harness
  builds every server env with `mergeEnv(...layers)`: per key, a later layer
  removes BOTH spellings, then sets the key as it spells it (`undefined`
  removes both; a `null` layer is skipped), so the child sees one spelling.
  Within ONE layer key order never picks a spelling: an equal pair keeps the
  canonical one; a differing pair passes through whole, so the server's loader
  judges it as it would without the harness (canonical wins with a warning, or
  an isolation key refuses to boot). A shell that exports e.g. both
  `LEAK_SWEEP` spellings differently therefore fails the boot unless the probe
  overrides that key.
  `bootProbeServer` = `mergeEnv(inherited, defaults, env, forced)`:
  `inherited` is `process.env` minus both spellings of `STATE_DIR
  WORKTREES_ROOT MODE` and of the two removed Connect files `SLACK_ENV_FILE
  ENV_LOCAL_FILE` (a stale export would add a `removed` line to every boot);
  `defaults` are `SCRIPTORIUM_CURSOR_PLUGIN` and `SCRIPTORIUM_WHATSAPP` `""`, the owner flags `SCRIPTORIUM_REQUESTS`,
  `_REVIEWS_CODEX_BYPASS` and `_AGENT_RESUME_ASSUME_YOLO` `""` (0.8: defense
  in depth against a shell that still exports one; a probe that needs one
  passes it in `env`), `SCRIPTORIUM_LOG_LEVEL=""` (4.9: a shell's `warn`
  would hide the info lines probes parse), `SCRIPTORIUM_AGENT_STATE=""` (4.26: a
  probe server runs the default `shadow`, whatever the shell exports or a seeded
  `settings.json` says; a hooks-mode probe passes the mode in `env`),
  `SCRIPTORIUM_CODEX_LIVE_USAGE=""` (0.8: the one usage
  read with no isolated requirement, so a shell or `.env.local` `=1` would run
  the real account read), `SCRIPTORIUM_DAY_START_HOUR=4`,
  `SCRIPTORIUM_DEFAULT_PROJECT_DIR=""`, `SCRIPTORIUM_GITHUB_LOGIN_SUFFIX=""`,
  `SCRIPTORIUM_LOCK_WAIT_MS=0`, and `SCRIPTORIUM_BIN_DIR_OVERRIDE=<baseDir>/viewer-bin`
  (`probeBinDir`; replacing a shell export, `harness.binDir` names it);
  `forced` is `PORT`,
  `SCRIPTORIUM_STATE_DIR`/`_WORKTREES_ROOT`, `SCRIPTORIUM_MODE=probe` and
  `_DETACH_GRACE_MS` (no credential blanks since 2.11: the mode and the
  upstream guard isolate); `start(env)`/`restart(env)` layer `env` the same way, so
  a legacy-spelled override (`restart({ REPORT_VIEWER_WHATSAPP: "1" })`)
  replaces the canonical base key. Probes keep their legacy spellings.
- `spawnProbeServer` adds the pins `SCRIPTORIUM_MODE=probe`,
  `_DAY_START_HOUR=4`, `_DEFAULT_PROJECT_DIR=""`, `_GITHUB_LOGIN_SUFFIX=""`,
  `_LOCK_WAIT_MS=0` and `_BIN_DIR_OVERRIDE=<dir>/viewer-bin` for each one the
  env sets in neither spelling, and this process's `NODE_V8_COVERAGE` (a
  coverage run) when the env lacks it. BIN_DIR_OVERRIDE gives every probe
  server its own shims (unset, servers run at once rewrote the shared
  `.viewer-bin`'s); a shim probe baking in fixture agents passes its own. MODE:
  a probe instance is never primary, reaches only loopback fakes (2.11) and
  has the leak sweep off unless it forces `LEAK_SWEEP=1` (foundation.md).
  LOCK_WAIT_MS: a held instance lock refuses at once. The other three shield a
  probe from `.env.local` preferences: no project dir (the home dir), no login
  suffix, the 4am day start; a probe that needs another passes its own.
  `waitForProbeServer`'s head line names the cause of a dead child: EADDRINUSE,
  or `the state dir's instance lock is held by pid <N>`.
- **One server per state dir (1.4).** The instance lock (foundation.md, the
  state dir) refuses, before it binds, a second boot on a dir a live server
  holds: a second `dev.sh` in one checkout, a bare `node server.js` in the root
  while the live server runs (even through its restart: only a boot that finds
  the holder already shutting down waits), a probe `start()` over a survivor. A bare boot
  in a fresh clone lands in the shared per-user default, so give it
  `SCRIPTORIUM_STATE_DIR`. A SIGKILLed server's lock self-heals (dead pid).
- `bootProbeServer({ spacedStateDir: true })` (or `PROBE_SPACED_STATE=1` in the
  environment) puts the server's state dir at `<rv-probe-x>/App
  Support/scriptorium`, a nested path with a space (a new install's state dir
  from 1.4 on). `harness.stateDir` is then what the server uses (read its files
  there) and `harness.baseDir` the `rv-probe-x` dir that is registered, named
  in `--rv-probe-dir`, guarded, pkilled, swept and removed (unspaced, the two
  are equal). The nested path takes the `/tmp` socket alias (above).
- `bootProbeServer({ cwd })` boots another checkout's `server.js`
  (`spawnProbeServer`'s `cwd`; default this checkout): a copy in a temp dir
  the probe registers with `reapOnExit(dir)`, which becomes that server's
  `REPO_ROOT` (`probe-requests-quiesce`: a request's git steps run on the copy).
- `spawnProbeServer({ dir, env })` is the primitive (`node server.js
  --rv-probe-dir=<dir>`; `dir` must sit directly under `os.tmpdir()`, and an
  `rv-` name is what the leaked-daemons Clean up button recognizes). A probe
  that calls it directly builds its own env and must replicate
  bootProbeServer's (one spelling per key; build it with `mergeEnv` over
  `process.env`): `PORT` (from `freePort()`), `REPORT_VIEWER_STATE_DIR`,
  `REPORT_VIEWER_WORKTREES_ROOT` under the dir (a Connect writes
  `STATE_DIR/secrets.json`; `secrets` seeds the state dir `env` names, which
  must lie inside `dir`; so does the default `settings` seed, unless the probe
  passes `settings: null`: an inline spawner such as `probe-fe-smoke` boots on
  `PROBE_DEFAULT_SETTINGS`, and one whose state dir is not inside `dir` gets no
  seed and the server's own first-run creation), `SCRIPTORIUM_MODE=probe` (no
  credential blanks since 2.11), and `""` for
  `REPORT_VIEWER_WHATSAPP`, `REPORT_VIEWER_CURSOR_PLUGIN` and the three owner
  flags (`REPORT_VIEWER_REQUESTS`, `_REVIEWS_CODEX_BYPASS`,
  `_AGENT_RESUME_ASSUME_YOLO`; `probe-fe-smoke` also unsets their
  `SCRIPTORIUM_` spelling). Then `await
  waitForProbeServer(child)`; a 200 on the port is not a boot.
- Report through probe-lib's `check(name, ok, detail)` and end with
  `finish(label)` (exit 1 on any failure; under `node --test`, a `nodeTest`
  entry, each check is a test and an unref'd 5 s timer ends a held process),
  not a local `check()`; a probe with its own summary calls
  `reportChecks(label, results)` before exiting (`probe-fe-smoke`), or a
  known flake of it never retries. `check` drops pass lines when
  `PROBE_QUIET=1`; `probe-unit.sh` does not set it, so a noisy probe defaults
  it itself (`process.env.PROBE_QUIET ??= "1"`, as `probe-wake-when` does).
- Assert what a viewer SEES through `renderThrough(bytes, cols, rows)` (a
  headless xterm render); raw-byte scans are vacuous against serialized
  snapshots. `numbersIn` matches 3-6 digits, so probe tokens stay ≤6 digits.
  Never assert `.xterm-rows` text under WebGL (the rows stay empty; the canvas
  is the output).
- `.env.local` reaches every probe server (`config.js` fills only unset keys;
  `""` counts as set), so pin each flag the probe depends on:
  `probe-terminal-output-browser` passes `REPORT_VIEWER_WEBGL: "0"`. For side
  effects, set what `probe-fe-smoke.mjs` sets: `REPORT_VIEWER_NOTIF_OS=0` (no
  native notifications) and a tmp-dir `SCRIPTORIUM_DEFAULT_PROJECT_DIR`
  (terminal spawn cwd and picker start),
  `REPORTS_DIR` (report watcher) and `REPORT_VIEWER_WORKSPACES_DIR` (workspace
  dirs); bootProbeServer pins `SCRIPTORIUM_DEFAULT_PROJECT_DIR=""` (the home
  dir) and sets none of the others. Since 0.12 an
  unset pair is safe too: a probe server's workspaces land in
  `<state dir>/workspaces` (its temp state dir is outside the checkout) and it
  runs no report watcher, so set `REPORTS_DIR` only to test the watcher.
- Temp dirs and Chrome (5.2): `tmpDir(kind)` makes
  `<os.tmpdir()>/rv-<kind>-<PROBE_RUN_ID>-*`, removed at exit (`{reap: true}`
  when a process may live there: `reapOnExit`). `launchBrowser({dir})` finds
  Chrome (`PROBE_INSTALL_CHROME=1` downloads one), SKIPs without it and keeps
  the profile under a reaped dir, so the sweeps end it. The runner hands each attempt a
  `PROBE_RUN_ID` and flags an `rv-*-<id>-*` left behind (the row's note; FAIL
  under `CI=true`). `probe-harness-lint` keeps every probe on these: no
  `puppeteer.launch(`, `executablePath:`, `spawn(` of server.js, local
  `freePort` or rv- `mkdtempSync(` (a short `/tmp/rv-` root excepted).
- A probe that bootstraps a LaunchAgent (1.5b) names each job
  `local.scriptorium-probe-<[a-z0-9]+>` and writes the label, one per line, to
  `<dir>/.launchd-labels` BEFORE `launchctl bootstrap`: a launchd job is not
  the probe's child, and launchd restarts a KeepAlive job a pkill ends. Every
  teardown path (the exit/signal hook, `shutdown()`, a failed boot, the orphan
  guard; `reapOnExit` dirs included) runs `probe-sweep.mjs`
  `bootoutProbeLaunchdJobs` before its kills, and once more after them (a
  process the kills ended may have bootstrapped the label right after the
  first bootout's wait saw it gone; a no-op without a labels file): `launchctl bootout
  gui/<uid>/<label>` for each line matching
  `^local\.scriptorium-probe-[a-z0-9]+$` (anything else is ignored: the file is
  untrusted), then waits until `launchctl print` fails. One 10 s budget
  covers the whole call, so a hung `launchctl` holds an exit hook ≤20 s (two
  calls); a label counts as gone only when
  `print` answered and failed, and one it could not confirm is named on
  stderr. The labels file is read only if it is a regular file ≤64 KiB (opened
  non-blocking: a FIFO there would hang the hook). Only when a dir had
  a labels file (an ordinary probe pays nothing) does it also scan `launchctl
  list` for loaded probe-shaped jobs whose `print` path lies under a swept dir
  or under a direct child of `os.tmpdir()` that no longer exists (a leak whose
  dir is gone). A plist in an EXISTING temp dir not being swept is a parallel
  probe's: never booted out.
  A child that may itself load a job (a script mid-`launchctl bootstrap`)
  runs `detached` (its own group: a Ctrl-C never reaches it) and is handed to
  probe-lib's `killGroupOnExit(child)`: the exit/SIGINT/SIGTERM hook SIGKILLs
  its whole group FIRST, before any bootout. A SIGKILLed probe leaves it to the
  orphan guard, which reaches it only if its argv or env names the dir.
  `probe-harness-lifecycle` drives all of it against a stub `launchctl` first
  on a child's PATH (a bootstrap racing the first bootout's wait; a
  killGroupOnExit racer); never test it against the real one.
- `probe-service-install` (1.5b) is the one probe that loads a REAL
  gui-domain job: by name, one run at a time (it refuses while any
  probe-shaped job is listed), in no runner. Its root is an `rv-svc-` dir
  under `os.tmpdir()` (`reapOnExit`; `.launchd-labels` written before
  install). Every `service.sh`/`server.sh` call runs under `env -i` with
  `HOME=<root>/home` (the plist never lands in `~/Library/LaunchAgents`), the
  probe label as `--label` and `SCRIPTORIUM_SERVICE_LABEL`, no env files, and
  a `launchctl` guard first on PATH (the probe's own PATH too, so probe-lib's
  teardown goes through it), detached and under `killGroupOnExit`. Its state
  dir (`<root>/App Support/s`) is past the socket budget, so the job binds
  through `/tmp/ptysock-<uid>-<hash>` (`probeSockBudget`), also `reapOnExit`ed. The guard execs `/bin/launchctl` only for `list`
  with no arguments and print/bootout/kickstart/bootstrap of a probe label in
  `gui/<uid>` (bootstrap: the file name AND the plist's `Label`); anything
  else exits 97. It is self-tested first against a recorder
  (`GUARD_REAL_LAUNCHCTL`), proven to be its exec target before a live label
  is ever tried (the default `local.scriptorium`, a prefix of the probe shape,
  refused in every form). The normal end kills its scripts, boots out (before
  and after `pkill -f` of the root and the alias dir), checks `launchctl list`
  and removes both; a SIGKILLed run is the orphan guards' (checked
  2026-10-29). Afterwards `launchctl list | grep -c local.scriptorium-probe`
  must print 0 and `pgrep -f rv-svc-` nothing; if not, boot out only labels
  matching the probe shape and `pkill -f` only that root.
- Register the probe, or it never runs: one line in `test/probes.json`
  (`"x": {"tier":"unit"}`, plus `needs`, `group`, `terminalSuite`,
  `timeoutSec` as it needs; [foundation](foundation.md#scripts)).
  `probe-manifest` fails on a probe file without one and on a tier lighter
  than the source shows (a `tierReason` excuses it). `npm test` runs the unit
  tier, `npm run test:all` all four scheduled ones. A plugin's probe lives in
  `plugins/<id>/probes/` and registers in its manifest's `probes` instead
  ([Plugin probes](#plugin-probes)). Add a row to the owning topic doc's "Verification gates" table (the root
  [CLAUDE.md](../../CLAUDE.md) keeps only the rows every area shares).
- Fixture data is fictional. A probe that reproduces a live bug rebuilds the
  shape it saw in `.logs/` with made-up people, handles, IDs, channels and
  hosts (Ada/`UADA`, `acme`), never the copied values: no coworker
  name, login, Slack or GitHub ID, no real channel name,
  real Slack app ID or employer infra. Comments, docs and commit
  messages too: the repo is pushed to GitHub. `probe-publish-hygiene`
  (in `npm test`) enforces it over every publishable file, path and content:
  the private denylist (`$SCRIPTORIUM_PUBLISH_DENYLIST`, else
  `~/.config/scriptorium/publish-denylist.txt`; one entry per line, `# ` starts a
  comment; never committed; hits reported by entry number and every printed line
  redacted), the user's home dir and `com.<login>.` label, secret and
  real-looking Slack ID shapes, GitHub avatar URLs, and every binary by sha256
  (`scripts/publish-hygiene-assets.txt`: look at it before listing it). A
  deliberate exception is a line in `scripts/publish-hygiene-allow.txt` (`<path
  glob><TAB><regex>` under a `#` reason; it never exempts a release
  placeholder), or for a secret-shaped fixture `SECRET_FIXTURE_PATHS` in the
  probe plus a line-scoped entry in `.gitleaks.toml`, whose rules CI's `secrets`
  job runs. A real value that looks fictional passes both, so still grep the
  diff for live-state values before committing.
- Give it a negative self-test: it must fail without the fix (e.g.
  `probe-screen-tracker`'s sticky-`/y` variant, `probe-demand-first`'s
  kill-switch boot).
- Wait for a condition, not a guess: `await waitFor(() => cond, { timeoutMs,
  intervalMs, label })` polls (sync or async), resolves with the first truthy
  value and throws `waitFor <label> timed out after <ms>ms`; a `sleep` that
  stands in for "until X happened" is a flake under load.

## Known flakes and the time scale

Increment 5.3; the runner side is `scripts/probe-run.mjs`'s header.

- **`test/known-flakes.json`** lists `{probe, check, since, issue, note}`:
  `check` is an exact check name from a failing run, `issue` its tracker
  (`pending` while the repo's tracker is private: the owner files them). The
  runner hands each probe `PROBE_RESULT`, where `finish()` (through
  `reportChecks`) writes `{pid, label, passed, total, failed}`. An attempt
  whose failed checks are all listed for that probe earns one more run; a pass
  then is a `FLAKY` row, `(known: <check> (issue <issue>))`, and no failure.
  An attempt that timed out, crashed before its tally or failed an unlisted
  check earns none. Under `PROBE_JOBS` every batch failure still reruns alone:
  that rerun is the retry when the batch attempt failed only listed checks,
  and otherwise it can earn the retry itself. Only the runner retries
  (`npm run smoke` and `gate:fe` run `probe-fe-smoke` directly). The seed is
  load flakes of `probe-fe-smoke`, `probe-signal-spool` and
  `probe-notif-slack-window-retention`; each entry's `note` says why.
  `probe-runner` fails when a listed check is no longer named in its probe. List a check only from a real failing run; delist it once a
  condition wait fixes it.
- **`PROBE_TIME_SCALE`** (default 1; `integration-macos` sets 2)
  multiplies upper bounds only: the runner's per-probe timeout (anything but a
  positive number exits 2) and, in probe-lib, `waitFor`, `waitForProbeServer`,
  the boot deadline, the teardown graces, the terminal client's `waitFor`,
  `waitForGeometry` and `captureReplay`, and `settle`'s cap (never its quiet
  window), plus `notif-probe-lib`'s `waitFor`/`hello` and `settle` cap. Both
  cap a bound at setTimeout's 2^31-1 ms. `sleep(ms)` never scales: most fixed sleeps are ordering steps
  against a fixed server seam (`probe-demand-first` against the 600 ms
  `REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS`), and a stretched one changes what its
  check proves. `sleepScaled(ms)` opts one in, after checking that the other
  side of the race scales too; `scaledMs(ms)` scales a probe's own bound. A
  probe's own puppeteer `{ timeout }` does not scale.

## CI (`.github/workflows/`)

Increment 5.4. `ci.yml` runs on a push to main, a pull request and a
dispatch. Its `plan` job picks the profile from the event and the repo's
visibility, never from a variable; a dispatch takes its `profile` input.

- `full` (a public repo): `unit (<os>, <node>)` on macos-latest and
  ubuntu-latest x Node 22 and 24, plus `integration-macos` (Node from
  `.nvmrc`, `PROBE_TIME_SCALE=2`; the integration tier, the terminal tier in
  ptyhost mode, the browser tier) and `quickstart` (1.15d, the same `if:`):
  `scripts/ci-quickstart.sh`, the README's quick start on a clean runner,
  MODE and PORT unset (its header).
- `skip` (a push to the private origin; owner, Q-CI-PUSH 2026-10-31): `plan`
  alone, since every landing passed its gates locally. No dispatch from a
  runner starts macOS jobs on the private origin (Q-CI-MACOS).
- `lean` (a private pull request): `plan` and `unit (ubuntu-latest, 24)` alone,
  so it spends no macOS minutes. A bare `gh workflow run ci.yml`
  (as the account that can see the repo) is `full`; `-f profile=lean` is not.
- A public pull request whose plan lacks `integration-macos` and `quickstart`
  fails the plan, since a skipped required job would pass.
- A unit job: `npm ci`, `lint`, `deexport:check`, `lint:server`, on a pull
  request `check-upgrade-notes.mjs` against its base (5.11), `typecheck`
  (4.4b), the unit tier with JUnit (`test/unit/` in it). In `full`,
  Ubuntu is `continue-on-error` until the repo variable `CI_UBUNTU_REQUIRED`
  is `true`; lean's one unit job always counts.
- In `integration-macos` a tier after a failed `npm ci` is skipped.
- `audit` (`npm audit --omit=dev --audit-level=high`) is never a required
  check. It and `secrets` ("Writing a probe") skip a push while private.
- A pull request cancels its older run; a push or a dispatch has a group per
  commit, so every merge commit keeps its result.

`nightly.yml` (07:17 UTC, and dispatch) runs each job on a dispatch, or where
the repo variable `CI_NIGHTLY` is `true` (the public repo only): macOS
`test:all`, macOS unit on Node 26, the Slack relay (`probe:slack-relay`, then
its own lock's `npm audit`), Ubuntu `test:all`, advisory, and `coverage`
(Ubuntu: below). A dispatch's `only: coverage` runs the coverage job alone,
the lean dispatch a runner may start. Actions pin full SHAs (tag in a comment).

**Coverage (5.6).** `npm run coverage` (`scripts/coverage.sh`: its header)
runs the unit and integration tiers under `NODE_V8_COVERAGE`
(`PROBE_TIME_SCALE` 2 unless set), outside the checkout, then pinned `npx c8` reports `src/`, `plugins/` (no probes or
client), `shared/` and the root modules. `childEnv` strips the name from
shells, agents, tools and git. `coverage-floor.mjs` fails an area below
`test/coverage-floor.json` (`null`: unset; set from a nightly minus 2, raised
by hand). The job uploads `nightly-coverage` and writes the job summary.

A failed `quickstart` uploads its script's logs (`$RUNNER_TEMP/quickstart`), a
failed unit or integration job its JUnit files and `$PROBE_ARTIFACT_DIR`. There
probe-lib saves, for a probe that ends non-zero (77 aside) or by SIGINT or
SIGTERM, `<probe>/server-<n>-<port>.log` (each server's last 200 output lines)
and the ptyhost daemon logs of the dirs it registered (`daemons/`), read
before a harness's `shutdown()` deletes the terminals, a failed boot or
`reapOnExit`'s release, else at exit. No screenshots yet: the browser probes
write them only under `--shots`. `probe-run.mjs` appends its table to
`$GITHUB_STEP_SUMMARY`, unless it runs inside a probe.

Ubuntu runs the unit tier, so a check of a macOS-only fact (plutil,
PlistBuddy, launchd, BSD `script` argv, a Homebrew path) goes through the
code's seam or runs on darwin only, with one log line saying so.

## Plugin probes

The probe convention for plugins (phase 3; moved here from
[plugins](plugins.md#probes) in 3.5). Its gate rows stay in plugins.md.

- **Where.** Core probes stay `scripts/probe-<name>.mjs`. A plugin's own probes
  move (`git mv`, names kept) to `plugins/<id>/probes/probe-<name>.mjs` (a
  `.py` one beside the `.mjs` that launches it) and import
  `../../../scripts/probe-lib.mjs` and `scripts/fixtures/**` by relative path.
  The manifest lists them without the `probe-` prefix: `probes.unit` (pure;
  `npm test` runs them with the unit tier) and `probes.integration` (they
  boot a server); names only (no `needs` or timeout yet: the validator takes
  strings). Probes that span core stay in `scripts/` and import the
  plugin's `server/**` by path ([layering](plugins.md#registry-and-layering)
  rule (e) allows a core probe exactly that). A stem is unique:
  a `scripts/` probe of the same stem would shadow it, and two plugins with one
  stem are refused. The probe-harness rules apply unchanged
  ([Writing a probe](#writing-a-probe)); a darwin-only
  plugin's probe calls `requireNeeds(["macos"])` first (exit 77: a SKIP row).
- **Owned entries** (3.18). A plugin probe that keeps `needs`, args, a timeout
  or a terminal tier stays a `test/probes.json` entry with `"owner": "<id>"`
  (the private cswap-accounts plugin's): it resolves in that plugin's
  `probes/` only, joins `--group plugins <id>` when unit or integration, and
  with the plugin dir absent (a published tree) leaves every run
  (`probe-run.mjs`'s `absent`: named, a SKIP row; excused by `probe-manifest`
  and `probe-runner`). A plugin's probe may import the root files its own
  manifest lists in `entries` (layering (b)). `probe-release-tree` builds that
  published tree and runs the unit tier in it ([claude-accounts](claude-accounts.md#the-plugin-318)).
- **`probe_path <stem> [mjs|py]`** (`scripts/probe-path.sh`, sourced): prints
  `scripts/<stem>.<ext>` when it exists (core first), else the one
  `plugins/*/probes/<stem>.<ext>`; repo-relative at the repo root, else
  absolute. None, two plugins, or a bad stem: the reason on
  stderr, status 1, and the missing `scripts/<stem>.<ext>` on stdout, so an
  unchecked `node "$(probe_path x)"` fails with node's "Cannot find module"
  and never runs `node ""` (which reads a script from stdin).
- **Runners.** `scripts/probe-run.mjs` reads `test/probes.json` and every
  plugin manifest (a bad one exits 2) and finds a file as `probe_path` does
  (in node); the six `probe-*.sh` runners wrap it
  ([foundation](foundation.md#scripts)). A plugin's `probes.unit` join
  `--tier unit` after the core entries, and run by name.
- **`scripts/run-probe.sh probe-x [args]`** runs one probe wherever it lives
  (exit 2 when no single probe has the name). It backs `package.json`'s
  `probe:*` scripts and is what a bare `probe-x` in a gate row means.
- **`scripts/plugin-probes.mjs <unit|integration> [<id> ...] [--root <dir>]`**
  prints the manifests' probe names for one tier, one per line, in plugin
  order, each once (manifests only; an unknown id exits 2).
- **`scripts/probe-plugins-all.sh [--bail] [plugins-off [--only <id>] | <id> ...]`**:
  a name is a host probe (a `test/probes.json` `group: "plugins"` entry:
  `plugins-off`, `release-tree`, `plugin-scaffold`) or a plugin id (its
  manifest's unit, then integration probes); none = all of them.
  `--only <id>` narrows `plugins-off` to all-off plus that plugin's on-leg
  (the plan's M9: `scripts/probe-plugins-all.sh <id> plugins-off --only
  <id>`). An unknown name and an `--only` without `plugins-off`, an id or a
  plugin of that id exit 2 before anything runs. A browser-tier probe runs
  alone (under `PROBE_JOBS`, after the batch).
- **`plugins-off`** (`scripts/probe-plugins-off.mjs`; isolated
  `bootProbeServer`s on an empty env file, every enable spelling removed,
  settings.json turning every enable key off). All-off: `/api/config.plugins`
  lists every manifest with exactly `{id, state, client, styles, features}`,
  none on; `/api/plugins` agrees (unregistered, inactive, no timers, streams,
  errors or pending); the boot line; every path answers its stub (JSON 503, a
  malformed body too, SSE 204, upgrade 503); core paths, the core error
  handler, a core WebSocket and the trust wall unchanged; the same
  `/api/config.plugins` after a restart; a drained `exit=closed`. Then an
  on-leg per manifest with `probe.env` (none off its `platforms`): that plugin on, registered and
  `running`, the others it does not require off, its prefixes past the stub, a
  clean shutdown.

## `leak-monitor.js` (the live sweep)

- `leak-monitor.js` — process-leak hygiene (the 2026-07-06 battery/pty-exhaustion
  incident): a periodic sweep on the live server (leaked = ptyhost daemons whose
  state dir is not the live one AND has no server attached; a daemon's state
  dir is its `--transcript <dir>/transcripts/` first, then its `--sock
  <dir>/ptyhost/`, because a state dir too long for a 103-byte socket path
  names its sockets through a `/tmp/ptysock-<uid>-<hash>` alias
  ([terminal-backend.md](terminal-backend.md#socket-paths-the-103-byte-budget)),
  where `--sock` names only the alias; runaway orphans = orphaned (to launchd,
  or on Linux to init or a subreaper) + tty-less + non-.app + ≥75% CPU on 3
  consecutive sweeps, cleared only
  after 2 consecutive misses) surfaced as `system` notification cards — which the
  FE treats as AUTO-RESOLVING (toast click = local suppress, pill stays lit; never
  a destructive dismiss while the condition is live). Only with
  `REPORT_VIEWER_LEAK_KILL=1` (`config.js` `leakKillEnabled`; the owner's
  plist sets it) does it AUTO-KILL, and then only the
  obviously-wrong tier: ≥90% sustained the whole streak AND cwd rooted under the
  request-worktrees/tmp dirs (our own run/probe residue) AND never claude/codex/
  cursor-agent/cursor-agent-sea/agent/ptyhost.js/server.js (`NEVER_AUTO_KILL`)
  — then clears the warning silently. Also
  `sweepStrayProcesses`, the request-runner's teardown net (kills whatever a
  finished agent run left cwd'd in its worktree — background Bash jobs live in
  their own process groups and survive the agent's death). Sweep default-on only
  for the primary instance (`config.js` `leakSweepDefault`, 1.3): with an
  explicit `SCRIPTORIUM_MODE`, iff it is `primary`; with MODE unset (or
  invalid), iff the default state dir. So a `dev.sh` or probe server (MODE
  set) never sweeps by default, even on the default state dir.
  `REPORT_VIEWER_LEAK_SWEEP` forces (=1) / kills (=0);
  without `REPORT_VIEWER_LEAK_KILL=1` the sweep is observe-only (cards, never
  a SIGKILL; before 0.8 it killed unless `=0`); tune
  `REPORT_VIEWER_LEAK_{SWEEP_MS,CPU_PCT,KILL_CPU_PCT,MIN_AGE_SEC}`. The sweep
  is the lifecycle's `every` timer `leak.sweep` (5 min, floored at 5 s; 5.26):
  `stopAll` clears it, `/api/diagnostics` lists it.

  Each
  runaway-process card is ENRICHED (server-injected `describeCwd(cwd,command)`,
  fail-open, cached per-tracker so the body stays byte-stable) with where it came
  from, and that origin LEADS the card title (the toast body is single-line
  ellipsis-clipped, so a mid-body identity never survives the glance): a workspace
  terminal (+ its agent activity) vs a request-run worktree (+ title) vs an
  unclassified orphan. A confirmed runaway that describeCwd classifies as a benign
  **macOS system daemon** (mediaanalysisd, Docker's VM, …) is DELIBERATELY NOT
  carded (2026-07-30) — it isn't report-viewer's and killing it only makes launchd
  respawn it, so it's out of scope; only OUR runaways surface.

  Each shown card
  carries a **Kill button** (watchdog dropdown row + the sticky toast). The button POSTs `/api/notifications/kill-process {pid}` →
  `leakMonitor.killRunaway(pid)`, authorized ONLY for a pid that currently holds a
  runaway-process card and re-verified as the same tty-less orphan (pid-reuse
  guard) before SIGKILL; manual consent ignores NEVER_AUTO_KILL. Loopback bind is
  the trust wall.

  The **leaked-daemons** card counts only hosts whose server is
  gone: `lsof -U` on each foreign host's socket (on macOS the listener AND each
  accepted connection carry the bound path, so one entry = no client), and a
  state dir with ANY attached host (a running dev.sh/worktree/`--keep` server)
  is excluded whole. Only dirs with a ptyhost daemon count; their dtach masters
  go with them, but a bare dtach master may be the user's own. No socket
  evidence → never killed (fail closed) and the card is left as it was (every
  foreign daemon would look leaked); only a scan failing 3 sweeps running cards
  fail-open. The card re-reports on news only (more daemons, more residue, a
  dir it didn't name), never on a shrinking count.

  Its **Clean
  up button** (toast + dropdown) POSTs `/api/notifications/clean-leaked-daemons`
  (JSON body required through `jsonOnly()`: a body-less, CORS-simple POST gets
  415 `json-required`) →
  `cleanLeakedDaemons()`: refused (403) unless that card is live; the kill set is
  computed server-side and is **probe residue only** — an `rv-` dir under a temp
  root (`os.tmpdir()`, `/tmp`, `/private/tmp`; every harness mkdtemps one). A
  stopped dev/worktree/live server's dir (`.dev-state`, `.logs`) looks just as
  orphaned but holds someone's sessions: the card names it with advice (start
  that server to re-adopt, or `pkill -f <dir>`) and the click never kills it
  (`not-probe-residue`). The proof is click-local and continuous: orphaned with
  the same command at the click AND at every 1s sample for 15s after it
  (`orphanProofMs`, longer than a server's restart gap; a missed sample or a
  changed command drops the host; a monotonic clock, so system sleep never
  counts), never a sweep's old sighting (a sweep in one restart gap and a
  click in another prove nothing about the minutes between). So every click
  takes ~16-20s. SIGTERM, then SIGKILL after 3s only for a host a fresh ps
  re-verifies (ptyhost exits 2s after SIGTERM; no ps → no SIGKILL). The card is
  then re-reported from a fresh scan (`cleared` only when nothing remains; a
  sweep that scanned before the cleanup can't revive it). The FE hides the card
  at once and brings it back unless the answer says `cleared`; a re-reported
  card rebuilds its toast (text + button).

  **Platform rules.** ps and lsof run through the platform adapter
  (`defaultPlatform()`, read at call time; [platform.md](platform.md)), whose
  locale rule pins ps's number formatting to C; no call passes its own env. The
  tty rule is platform.js `isNoTty` (`??` on macOS, `?` on Linux, or `-`: no
  controlling tty). The orphan rule is `isOrphan(ppid)`, an option of
  `classifyRunawayCandidates` and `createLeakMonitor` (the runaway candidate
  and the manual kill's identity re-check) defaulting to the adapter's
  `processes.isOrphan`: ppid 1, or on Linux a `systemd --user` subreaper above
  the server, where an orphan of ours is reparented. On Linux the bulk lsof
  scans (the cwd lookups and the `-U` socket check) need lsof, which is often
  not installed, and fail closed without it: no cwd means no auto-kill, no
  card enrichment and no stray-sweep victim; a failed socket scan means no
  leaked-daemon kill, and that card only fail-open after 3 failed sweeps.

  `REPORT_VIEWER_LEAK_SCOPE_ROOT` (probe seam)
  limits the monitor to hosts under one root. Probes (the `leak-monitor.js` row
  below):
  `probe-leak-monitor.mjs` (+ enrichment/kill/cleanup units, and the Linux
  shapes: a subreaper parent through an injected `isOrphan` or an installed
  linux adapter, the `?` tty in the candidates, the stray plan and the manual
  kill's re-check),
  `probe-runaway-kill.mjs` (endpoint e2e; it boots with `LEAK_KILL` blank, so
  a default that auto-kills again fails its card check),
  `probe-leaked-daemon-cleanup.mjs`
  (real daemons + dtach master + an attached dir, scoped).

## Server import layering (`probe-server-layering`)

A pure unit (acorn over `SERVER_GLOBS` and `shared/`; no module runs but a
manifest whose `entries` is not a literal) beside `probe-fe-layering`
(public/) and `probe-plugin-layering` (plugin isolation): S1 no import cycle;
S2/S3 `src/server/{core,platform,http}/` import only their layers and
`shared/`; S4 the core imports `plugins/**` only as `INDEX_IMPORTERS` or
`TRANSITIONAL_CORE_IMPORTS` in `scripts/plugin-layering-allowlist.mjs`
(shared with `probe-plugin-layering`) allow, or as a root file its manifest's
`entries` lists, and S5 every path those name exists; S6 nothing imports
`scripts/`/`test/`; S7 only the composition root imports a `*/routes.js`; S8
no wait in the `/signal` handler ([agents.md](agents.md)); S9 `shared/`
import-free, no `public/`; S10 the import-check targets run nothing at load
(`importCheckProblems`, exported); S11 no `let` in `main()`/`createApp()`
(from 4.21); S12 the `SYNC_PATH` readers never wait; S13 only
`src/server/http/upgrade-router.js` listens for `upgrade` and every `ws`
server is `{noServer: true}` ([api-auth](api-auth.md#the-upgrade-router)). A rule whose files do
not exist yet prints as dormant. Fixtures: `scripts/fixtures/server-layering/pass`
plus one overlay (or allowlist variant) per fail case, which must fail its
rule and no other.

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `scripts/probe-lib.mjs`, `scripts/probe-sweep.mjs`, `scripts/probe-orphan-guard.mjs` (the shared probe harness) | `scripts/probe-all.sh harness-lifecycle` (a survivor on the state dir → the next boot refused by the instance lock (or EADDRINUSE), naming its pid, in <10s; the lock released on stop and replaced after a SIGKILL, a restart booting during a held drain waits for its releasing mark, signal-death fast fail, kill9 reap before the next spawn, a SIGKILLed/SIGSTOPped/SIGINT/throwing probe with its server up or down leaves nothing, guard arming, sweep matching (a terminal's `/bin/zsh` reached as its host's child, the sweeper's own ancestors never matched or expanded); `mergeEnv` + a legacy override over a canonical base or shell key read back from the server's initial env, a differing shell pair refused by the loader, the spawn pins, each server's own `<dir>/viewer-bin` shims (a shell export replaced, a probe's own override kept, the checkout's `.viewer-bin` untouched), `spacedStateDir`, the launchd teardown against a stub `launchctl` from every teardown path, booted out again after the kills, a `killGroupOnExit` group killed before it; a throwing, SIGTERMed or after-`shutdown()` failing probe's artifacts under `PROBE_ARTIFACT_DIR`; a `launchBrowser` Chrome ended by the guard and by the hook) + `probe-runner` (a fixture's daemon logs saved, also from a released dir; none on a pass, a skip or unset; the `PROBE_RUN_ID` leak note, FAIL under `CI=true`) + `probe-harness-lint` — PLUS every runner (`npm test`, `probe-all.sh`, `probe-notif-all.sh`, `probe-workspaces-all.sh`, `probe:slack`, `probe:pr-reviews`, `gate:fe`, `probe:usage`) and each inline-spawner probe, since every probe imports it | ~31s + ~15 min |
| ↳ the `secrets` seed in `scripts/probe-lib.mjs` (`prepareProbeSecrets`, `PROBE_SECRET_KEYS`, `harness.secretsFile`; it runs only when a call passes `secrets`) | `probe-secret-store` (unit tier: `PROBE_SECRET_KEYS` is `store.keys`, in order) + `scripts/probe-all.sh harness-lifecycle` (no state dir, one outside the probe's dir in either spelling or through a symlink out, an unknown key or a stray field: throws, nothing written or spawned; a plain restart keeps a Connect's write, `restart({}, {secrets})` replaces it) + `scripts/probe-notif-all.sh slack-recovery slack-identity-recovery secrets-connect` (seeded boots and restarts, Connects over a seed, `harness.secretsFile`) + `npm run probe:slack` (`probe-slack-messages`' six seeded restarts) | ~1s + ~31s + ~40s + ~3 min |
| ↳ the `settings` seed in `scripts/probe-lib.mjs` (`prepareProbeSettings`, `PROBE_DEFAULT_SETTINGS`, `writeSeedFile`, `harness.settingsFile`; the default runs on every spawn) | `scripts/probe-all.sh harness-lifecycle` (a boot on the default (0600, `firstRun` false), which skips a walled or busy dir; an explicit object with no state dir, outside the probe's dir in either spelling, through a symlink out or on a busy dir, or a non-object, throws even beside a valid `secrets`, nothing written or spawned; a PATCH kept by a plain restart, `restart({}, {settings})` replacing it, `{settings: null}` letting the server create its own) + `scripts/probe-notif-all.sh settings` (`settings: null` creations, seeded secrets beside it) — PLUS every runner, as for the parent row, since every probe server now boots on the seed | ~31s + ~10s + ~15 min |
| ↳ the time scale and the tally in `scripts/probe-lib.mjs` (`timeScale`, `scaledMs`, `sleepScaled`, `waitFor`, `reportChecks`, `finish()` under `node --test`), `test/known-flakes.json` | `probe-runner` (unit; the retry and FLAKY cases through a fixture probe on the real probe-lib, per-check tests and the 5 s exit, `PROBE_TIME_SCALE=3` leaving `sleep` alone and tripling `waitFor`, the tally file, every listed check still named in its probe) — PLUS the parent row when a scaled bound moves | ~45s |
| `scripts/probe-harness-lint.mjs` | `probe-harness-lint` (unit: each rule against fixture snippets both ways, then every probe) | <1s |
| `scripts/ci-quickstart.sh`, `README.md`'s quick-start block | `bash -n` + `shellcheck` + `probe-runner` (`--plan`, guard, teardown, fixture server) + its header's dry run | ~1 min |
| `.github/workflows/ci.yml`, `nightly.yml` | `actionlint .github/workflows/*.yml` + `probe-runner` (pins; the job wiring; the plan job's script under bash per event and visibility, its public-PR guard; the concurrency groups; the nightly gate and its `only` input; gitleaks' checksum before unpack) + after the push, the run on the pushed commit green (`gh run watch --exit-status`) | ~1s + ~45s |
| `scripts/coverage.sh`, `scripts/coverage-floor.mjs`, `test/coverage-floor.json`, the nightly's `coverage` job | `bash -n scripts/coverage.sh` + `npm run coverage` (the report, the floor lines, the checkout unchanged) + the `.github` row + the harness row's `harness-lifecycle` (a coverage run) | ~25 min |
| `CHANGELOG.md`, `scripts/{release.sh,release-publish.mjs,release-paths.mjs,import-public.sh,changelog.mjs,check-upgrade-notes.mjs}` (5.11; policy: [operations.md](../operations.md#releases)) | `probe-changelog` (unit: the format, the cut, check-upgrade-notes over fixture repos, `bash -n`) + `probe-release-publish` (integration, git-only: a temp public bare repo and clone; a refusal changes nothing, nothing is pushed); `release-paths.mjs` also `probe-plugins-all.sh release-tree` (PRIVATE_PATHS vs `.gitattributes`) | ~12s + ~20s |
| `scripts/probe-publish-hygiene.mjs`, `scripts/publish-hygiene-allow.txt`, `scripts/publish-hygiene-assets.txt`, `.gitleaks.toml`, `.gitignore` | `probe-publish-hygiene` (unit tier; with the denylist present: its temp-repo self-test, run with `GIT_DIR`/`GIT_INDEX_FILE` aimed at a decoy repo that must stay untouched, plants a hit per rule in a line and in a path, word-bounded non-hits, an allow exemption, bad allow regexes (naming an entry, matching any line, not compiling), an export-ignored file and directory, an unlisted, changed and stale binary, `--root` over an extracted and a copied tree and `--release` on a placeholder an allow line covers, then scans this tree) + for `.gitleaks.toml`, `gitleaks dir --config .gitleaks.toml --redact .` over a copy of the publishable files, with a key planted in each file a line-scoped entry covers (none installed: dispatch `ci.yml -f profile=lean`, its `secrets` job) | ~1s |
| `leak-monitor.js` (+ the kill-process / clean-leaked-daemons routes, the watchdog buttons in `notifications/transport.js`) | `probe-leak-monitor` + `probe-runaway-kill` + `probe-leaked-daemon-cleanup` (+ `npm run gate:fe` for the FE buttons) | ~1.1s + ~16s + ~20s |
| `scripts/probe-server-layering.mjs`, `scripts/fixtures/server-layering/**`, `scripts/plugin-layering-allowlist.mjs` | `probe-server-layering` (pure; unit tier: S1–S13 over this checkout, then the fixture pass tree and each overlay failing its rule only) + for the allowlist `probe-plugin-layering` | <1s + ~2s |
