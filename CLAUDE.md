# scriptorium — agent guide

If `CLAUDE.local.md` exists beside this file, read it first; it overrides "Run and contribute" for this install.

Local browser workspace shell: persistent terminals (Claude/Codex agents or a
plain shell) and file-viewer windows, grouped into server-persisted
**workspaces** shown in a master+stack window pool. One Node server (`:3777`
by default, run as a service), vanilla-JS frontend in `public/`, xterm.js
terminals.

This file loads into every Claude and Codex session, so it holds only what
every task needs. **Before changing an area, read its doc from "Where things
live"**: module detail, invariants and gate rows live there.
AGENTS.md symlinks here and Codex reads only its first 32 KiB;
`probe-agent-docs` caps this file at 16 KiB. Beside a `CLAUDE.local.md`, Codex
reads the generated `AGENTS.override.md` (both files) instead: after editing
either, run `node scripts/agent-docs-overlay.mjs --write`. Change it only for a new area, a
root module no glob in "Where things live" covers, a new hard rule or a new
cross-cutting invariant; everything else goes in the topic doc.

## Hard rules
- **Develop in a worktree and keep your main checkout clean.** Every change
  starts in a worktree (`scripts/wt.sh new <name>`), is verified and committed
  there, and merges only into a clean `main`. Never get around a dirty `main`
  by gitignoring source or by deleting/stashing someone else's WIP.
- **Never test against your running instance.** Its terminals are real
  sessions (resizing one reshapes the pty under its agent). Test with
  `scripts/dev.sh`, the `scripts/probe-*.mjs` harness, or a standalone xterm
  page (`/vendor/xterm/...` outside the app).
- **Never run `scripts/server.sh stop` or `stop --all` against a running
  instance.** Under launchd a stop needs the label typed at a TTY, but a
  direct (no-label) stop kills at once. `--all` ends every terminal daemon of
  the state dir once its name is typed, or a y/N that `--yes` skips when a
  live lock says the dir is not the primary's -> `docs/agents/service.md`.
- Never commit `.env.local`, a state dir (`.logs/`, `.dev-state/`) or
  `.viewer-bin/` (git-ignored; keep it so).
- **Fixtures, comments, docs and commit messages use fictional people,
  channels and IDs.** Never copy a real person's name, login or Slack/GitHub
  ID, a real channel or customer, or employer infra from `.logs/` or live
  state into the repo. `probe-publish-hygiene` checks it; an exception goes in
  `scripts/publish-hygiene-allow.txt` -> `docs/agents/process-hygiene.md`.
- **A harness that boots a server on a temp state dir MUST `pkill -f <its tmp
  dir>` on teardown.** Ptyhost daemons outlive their server (2026-07-06: leaked
  daemons exhausted the pty table, breaking every new terminal). Boot
  through probe-lib's `bootProbeServer` (it takes your env; the primitive
  `spawnProbeServer` needs its isolation env, then `waitForProbeServer`),
  register fixture roots with `reapOnExit(dir)`, and put a headless Chrome's
  `userDataDir` under the dir -> `docs/agents/process-hygiene.md`.
- **Shell env only, never `.env.local`:** `PORT`, `SCRIPTORIUM_STATE_DIR`,
  `_MODE`, `_LEAK_SWEEP`, `_DEV_ALLOW_UPSTREAM`, `_REVIEWS_CODEX_BYPASS`,
  `_AGENT_RESUME_ASSUME_YOLO` (`REPORT_VIEWER_` works too). `.env.local` is
  symlinked into every worktree and read by every probe server, so a line
  there would set their state dir or mode, aim the leak sweep at the live
  daemons, let dev servers reach real upstreams or run bypass-mode agents
  (`probe-config-env` enforces it); its credential and integration lines reach
  only the primary (a worktree boots `dev`). A new flag that reaches live
  external state defaults OFF on isolated instances -> `docs/agents/foundation.md`.
- **Rollback hazard:** rolling server code back past the ptyhost transcript
  change ("P5") with live ptyhost sessions starts a SECOND shell on each
  transcript. `pkill -f ptyhost.js` first
  (after confirming no wanted sessions) or roll forward ->
  `docs/agents/terminal-backend.md`.

## Where things live
| Read first | Covers |
|---|---|
| `docs/agents/foundation.md` | `config.js`, `config/**` (the typed schema and loader, `REPO_ROOT`; `config/secrets.js` -> secrets), `src/server/{core,http,test-seams}/` (errors.js: the error policy), `atomic-json.js`, `env-file.js`, `http-resilient.js`, `instance-lock.js` (one server per state dir), `boot-timing.js`, `asset-fingerprint.js`, restart + drained `shutdown()`, `scripts/` (`dev.sh`, `wt.sh`, `doctor.mjs`, the probe runners, `source-globs.mjs`: where source lives), `test/unit/`, `eslint.config.js`, `jsconfig.json` (`typecheck`, `probe-ts-ratchet`), `package.json`, `.env.example` + the generated `docs/reference/environment.md` |
| `docs/agents/state-files.md` | `state-files.js` (state-file loads: quarantine, backups, newer modes, the `STATE_FILES` table), `scripts/state.mjs` |
| `docs/agents/service.md` | the service scripts: `scripts/{server,start,stop,preflight,service}.sh`, `scripts/service-env.mjs` (label, plist, installer, stop guards), `restart-preflight.js` |
| `docs/agents/secrets.md` | credentials: `config/secrets.js` (the SecretStore), `secrets.json` and its one-time import, `scripts/secrets.mjs` |
| `docs/agents/settings.md` | `config/settings.js`, `config/file-lock.js`, `settings.json`, `scripts/settings.mjs`, `/api/settings` |
| `docs/agents/terminal-backend.md` | `src/server/terminals/`, `ptyhost*.js`, `transcript-lib.js`, `terminal-*.js`, `mirror-seed-budget.js`, `agent-done-confirmation.js`, the terminal half of `server.js`, the xterm viewer (`public/js/terminals.js`, the `@xterm/*` pin) |
| `docs/agents/agents.md` | agent activity + completion signals + recovery: `agent-{activity,activity-lib,input-tracker,signal,resume,recovery,process,fork}.js`, `cursor-hooks.js`, `viewer-bin.js`, `scripts/shims/`; WAKE tasks: `task-store.js`, `task-adapters.js`, `plugins/slack/server/slack-wake-manager.js`; `plugins/window-descriptions/**` -> `docs/agents/window-descriptions.md`; the Codex exec runner `codex-runner.js` |
| `docs/agents/agent-adapters.md` | agent CLI adapters: `agent-adapter*.js` (store paths, native Codex binary, `--version` + `SUPPORTED`, the store probe, `/api/agents/support`, the degraded badge) |
| `docs/agents/claude-accounts.md` | cswap Claude account routing, the private plugin `plugins/cswap-accounts/**` and its root entries `claude-session-{runner,hook}.js` (inference gateway, session service/runner, login profiles, credentials) |
| `docs/agents/agent-stops.md` | Claude turns an API error ended (sleep, the gateway's 503): the `StopFailure` path, the `activity.stop` marker + `agent-stopped` card, `shared/agent-stop-model.js`, the one-click Continue `agent-continue.js`, the stops chip `public/js/widgets/agent-stops.js` |
| `docs/agents/pr-reviews.md` | Reviews: `plugins/pr-reviews/**` (its FE `client/legacy/**`, markup `client/markup.js`), `agent-launch.js` |
| `docs/agents/notifications.md` | `notification-*.js`, `source-cache.js`, `browser-steer.js`, `public/js/notifications/*.js`, Gmail + Calendar `plugins/google/**` |
| `docs/agents/slack.md` | `plugins/slack/**` (Messages, transport, name caches, notification reader, Socket Mode, levels, Ask Slack) |
| `docs/agents/slack-relay.md` | events relay: `plugins/slack/server/slack-events-relay.js`, `cloudflare/slack-relay/`, `scripts/slack-relay.sh` |
| `docs/agents/integrations.md` | `plugins/linear/**`, `plugins/notion/**`, `plugins/{whatsapp,wechat}/**`, the usage bar `plugins/usage/**`; an integration's rules ("Adding an integration") |
| `docs/agents/process-hygiene.md` | `leak-monitor.js`, the probe harness `scripts/probe-{lib,sweep,orphan-guard}.mjs`, writing a probe |
| `docs/agents/workspaces.md` | `workspace-store.js`, `plugins/requests/`, `plugins/ticket-worktrees/`, `plugins/report-watcher/` |
| `docs/agents/api-auth.md` | `http-trust.js` (the trust wall) and the per-boot API token: `api-token.js`, `commitBoot` in `config.js`, `scripts/api-auth-report.mjs`, the callers that send its header |
| `docs/agents/platform.md` | `capabilities.js` (tools, apps, facilities; `/api/capabilities`), `platform*.js`, the win32 exit |
| `docs/agents/plugins.md` | `plugin-*.js`, `plugins/**`, `scripts/{plugin*,probe-path.sh,run-probe.sh}`; a new plugin or chip (`npm run plugin:new`) |
| `public/js/CLAUDE.md` | the FE: `public/app.js`, `public/js/**`, `public/index.html`, `public/css/*.css`, and `shared/**` (isomorphic models `server.js` imports too) |
| `docs/agents/refactor-history.md` | the 2026-09 program (done); module moves (4.15) |

New server modules go in `src/server/<area>/`, routed by that area's row naming
the directory. `server.js` is the composition root: each block belongs to its
area's doc. The non-obvious ones: `shutdown()`/restart -> foundation;
`commitBoot` and the `/api` token middleware -> api-auth; signal spool, hot
lane, `claude-submit` -> agents; `claude-stop-failure` +
`/api/agents/continue-stopped` -> agent-stops; notification transport + agent
connector -> notifications; Linear/WhatsApp/WeChat/usage routes -> integrations.

## Run and contribute
- **Develop** in `scripts/wt.sh new <name>`: a checkout at
  `../<checkout>-worktrees/<name>` on `wt/<name>` with `node_modules` and
  `.env.local` symlinked. Run its server from INSIDE the worktree: `cd
  <worktree> && PORT=$(scripts/wt.sh port <name>) scripts/dev.sh` (dev.sh
  serves the checkout it lives in; isolated state, never your running
  instance's sessions). `scripts/wt.sh list` / `rm <name>`. It enforces the
  API token: a headless check first loads the URL `node scripts/open.mjs
  --print --state-dir <state dir>` prints (once, 60 s).
- **Contribute**: run the gates below, commit on `wt/<name>` ending the
  message with the Co-Authored-By trailer, and open a pull request. Nothing
  pushes, merges into your `main` or restarts your service without asking.
  `public/*` is served no-cache (live on reload); a server-side change needs a
  restart.
- **Restart** with `scripts/server.sh restart` (= `npm run restart`); the
  service itself is `scripts/service.sh` (install, status, reload ->
  `docs/agents/service.md`). It restarts the launchd label
  `SCRIPTORIUM_SERVICE_LABEL` names (in `.env.local`), first running the restart
  preflight against the checkout its plist runs, under the plist's env, and
  refuses a tree that would die at load; a raw `launchctl kickstart` skips
  that, and under KeepAlive a bad tree crash-loops with the old process gone.
  Tabs reconnect on their own; its stdout log shows `[shutdown] exit=...`
  then the new `[boot]` marks -> `docs/agents/foundation.md`.
- **`.env.local`** holds every other flag; an already-set env var (even `""`)
  wins. In an unquoted value a `#` at the start or after whitespace starts a
  comment; a quoted value keeps its `#`.

## Verification gates: run the row you touched, nothing more
Each area doc ends with a "Verification gates" table; find your row there.
`npm test` (`lint` + `lint:server` + `typecheck` + the unit tier, `test/unit/` in
it; ~4.5 min serially, ~3 min at `PROBE_JOBS=4`)
is the "is the tree green" umbrella; it never replaces that row. A bare
`probe-x` is `scripts/run-probe.sh probe-x` (in `scripts/` or its plugin's
`probes/`); "(unit)" is its `test/probes.json` tier. Rows every area
shares:

| touched | gate |
|---|---|
| `public/css/*.css` / `index.html` only | `npm run test:unit` |
| any root `*.js`, `config/**`, `src/` or `scripts/**/*.mjs` | `npm run lint:server` + the file's row |
| `public/js/**` | `npm run gate:fe` + the file's row in `public/js/CLAUDE.md`, or in the area doc named under that table |
| a new root module or probe | route the module in "Where things live"; give the probe its `test/probes.json` line; add a row to the topic doc's gate table |
| a new env name read by a server module | its `config/schema.js` row, then `npm run config:gen` (rewrites the reference and `.env.example`; `scripts/probe-unit.sh config-schema env-example`) |
| a `REPORT_VIEWER_` name a spawn env exports or a shim reads | its `config/schema.js` wire row, then `npm run config:gen` (`scripts/probe-unit.sh config-schema env-example`) |
| `CLAUDE.md`, `CLAUDE.local.md`, `docs/agents/*.md`, `public/js/CLAUDE.md`, a `*-DESIGN.md`/`*-HANDOFF.md` | `probe-agent-docs` + `probe-doc-banners` (after either root guide, the overlay `--write` above first) |

Runners take probe names, so verify narrow: `scripts/probe-all.sh geometry`
(terminal probes, ptyhost),
`scripts/probe-notif-all.sh reconnect dedupe`, `probe-slack-all.sh`,
`probe-workspaces-all.sh`, `probe-unit.sh`. An unknown name fails at once.

## Cross-cutting invariants
Code outside an area can break these; the area's doc has the rest.
- `import "./config.js"` stays `server.js`'s FIRST import: it loads `.env.local` before any module evaluates (foundation).
- Credentials are read through `SECRETS` (`config.js`), never `process.env`: none is in it after `config.js` loads (secrets).
- A new state file lives under `STATE_DIR`, loads through `state-files.js` with a `STATE_FILES` row (quarantine, backup, newer mode; state-files) and writes through `atomic-json.js` (temp+rename; never a ptyhost transcript); a debounced store's `save()` is synchronous, catches its own errors and returns `true`/`false` (falsy re-arms the retry; it runs from a bare timer, where a throw is fatal), and it registers in `server.js`'s `lifecycle.register` table with BOTH a `stop` that flushes (shutdown's first pass) and a `flush` (again before exit) (foundation).
- No load-time writes in an entry's module graph, and each entry keeps its `IMPORT_CHECK_EXIT` line first after its imports, or the restart preflight breaks (service).
- A new per-boot `/api/config` field joins `PER_BOOT_CONFIG_FIELDS` in `public/js/core/restart-reload.js`, or every Restart-button restart reloads the page that clicked it (foundation).
- Protocol changes work across versions both ways: `public/` goes live on reload, server code on restart, and a restart reconnects open tabs without reloading them; a missing field means "old peer" (terminal-backend).
- Read a terminal's grid only through `host.mirrorForRead`: an unseeded mirror answers with a blank grid (terminal-backend).
- Bump all `@xterm/*` packages together, and only to a VS Code-stable 6.1.0-beta build: the FE and the server mirror must parse identically (terminal-backend).
- Agent activity never types into a session or submits/dismisses a GitHub review; only a user's click types (the Reviews send/[Resume]; the stops chip's Continue, JSON-only, never from a timer, signal or retry -> agent-stops). Review terminals (`isReviewTerminal`) stay out of agent cards, OS push, WAKE hot items and activity coloring (pr-reviews).
- Notifications: `reconcile()` is discover-only, so a card merely missing from a read is never resolved; only a fail-open, seq-guarded `probe()` resolves on upstream evidence (Slack retracts with a watermarked dismiss). Boot and snapshots never alert; `system` cards never fire OS push; DND suppresses alerts in `decideAlert` only, never data (notifications).
- Never retry an upstream mutation (Linear writes pass `resilient:false`); idempotent reads use `fetchResilient` (integrations).
- `http-trust.js` is the wall: Host on everything; Sec-Fetch-Site on every `/api` method and upgrade; Origin on non-GET `/api` and every upgrade (api-auth). A NEW POST route that launches an app, kills a process or writes upstream still requires `req.is("application/json")` and answers 415 otherwise, since a JSON POST always preflights (integrations).
- The server, never the FE, resolves a terminal's spawn cwd and checks it against the allowed roots; detaching a workspace item never touches its file or pty (workspaces).
- `server.js` and root modules import `./shared/x.js`, never `public/`; `shared/*.js` stays import-free (public/js/CLAUDE.md).

## Design docs
Every `docs/designs/*-DESIGN.md` / `*-HANDOFF.md` opens with a dated `Status:`
banner naming the topic doc that owns it (`probe-doc-banners` checks its shape,
never its truth; a new doc joins its `DESIGN_DOCS` list). When a change makes a
design doc's claim false, fix the claim or add a dated delta line, and bump its
**Last verified**.
