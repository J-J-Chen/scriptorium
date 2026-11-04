# Refactor program (2026-09) — history

This doc records the 2026-09 structure-review refactor program: the seven plan docs (01–07), what each landed, and the program rules. It also owns the module-move tooling (phase 4, 4.15; [below](#module-moves-415)). The program part is history; the live module descriptions are in the topic docs the root CLAUDE.md routes to, and each design doc carries its own dated Status banner. Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## Refactor program (2026-09-16) — the plan docs are not published; this page is their summary
A structure review (12 subsystem readers + 12 adversarial verifiers; 78 confirmed
findings) produced one plan doc per subsystem, each written for an agent to pick
up cold in its own worktree as landable increments with the gate row per
increment: `01-foundation-config-and-atomic-persistence.md` (**DONE 2026-09-17** —
`config.js` bootstrap + foundation-constant exports, the shared `atomic-json.js`
writer adopted by the three stores + `terminals.json`/`slack-notifications.json`/
`requests`/notif config with corrupt-file quarantine, notif-store persistence
parity; its increment 7 (DND-config extraction) was deferred to plan 04),
`02-terminal-backend-extraction.md`,
`03-slack-backend-consolidation.md` (**DONE 2026-09-18** — the two never-met Slack
subsystems consolidated into DI modules: `slack-common.js` leaf, `slack-notif-state.js`,
`slack-transport.js` (one Web API envelope both lanes), `slack-directory.js` (one
profile/usergroup cache), `slack-socket-supervisor.js`, `slack-notifications.js`
(card builders + the `createSlackNotificationReader` orchestration factory), and the
`slack-message-service.js` split into `slack-message-normalize.js`/`slack-message-cache.js`;
the reader's mutable state gathered behind one `slackNotif` object. Follow-up
(2026-09-18): the oversized moved functions in `slack-notifications.js` were
decomposed into named phase helpers so every logic function is ≤150 lines (only the
`createSlackNotificationReader` DI composition root remains larger, by design).
(Delta 2026-10-31, phase 4 increment 4.22b: that was false.
`readSlackNotificationsForIdentity` stayed one ~620-line function until 4.22b
split it into the `discover`/`enrich`/`reconcile`/`emit` read phases, each
≤150 lines.)
Still deferred: the message write path stayed inline — deep shared state with
reads), `04-legacy-widgets-and-unified-core.md` (**DONE 2026-09-18**, the user chose
path (b) keep+dedupe over (a) retire — all increments landed incl. the plan-01 §6
`http-resilient.js` prerequisite: Gmail poll fence + DND epoch-guard parity;
`linear-api.js` one-transport; `source-cache.js` warmer + dismiss→store bridge;
`browser-steer.js`; `/api/usage` single-flight; `baseTerminalDir` validation; the
FE `linear-client.js`/`core/search-overlay.js`/`widgets/frame.js` dedups; the (b)
`makeDismissLedger`/`registerWidgetDismissRoutes`; and `notification-dnd-config.js`.
Live hand-verify of the Linear/Gmail widgets + Inbox/Plan still pending),
`05-fe-slack-messages-split.md`, `06-fe-shell-layering.md` (**DONE 2026-09-21** —
the post-split `public/js` layering drift closed across 8 increments: dead-plumbing
sweep; the FE workspaces flag deleted; the `terminals→keyboard` and
`uiscale→{terminals,requests}` up-edges broken via an injected handler +
a `ui-scale:changed` window event; the window manager pure-moved to
`public/js/layout.js`; `createTerminalView` split into named phase helpers; the
isomorphic models (`linear-{plan,inbox}-model.js` + `wake-when.js`) moved to a
repo-root `shared/` + a `/shared` express.static mount (FE imports them as
`../../shared/`, the one specifier that resolves identically in the browser and in
Node); and the three workspace-list key dispatchers collapsed into
`handleGlobalKeydown`'s single overlay ladder. NEW `scripts/probe-fe-layering.mjs`
(acorn import-graph) pins the layering rules a–g; rule (h), the Reviews modules'
isolation, followed 2026-10-01),
`07-docs-and-hygiene.md` (**DONE 2026-09-21** — all 5 increments landed, docs/scripts
only, no `server.js` change or restart: README keybindings regenerated from the real
dispatch tables; dated `Status:` banners on the design docs + `probe-doc-banners`; the
self-declared-obsolete material (`CUTOVER.md`, `REFACTOR-HANDOFF.md`,
`docs/terminal-rewrite.md`, `scripts/recreate-workspaces.mjs`, `scripts/manifests/`,
`public/wake-proto.html`) `git rm`'d with cross-refs rewritten to past-tense; `.env.example`
completed to all 145 env names it reads (grouped; test seams fenced) + a `probe-env-example`
drift probe; the probe harness consolidated onto `probe-lib`'s `check`/`finish` with a
`PROBE_QUIET` gate — 15 probes de-duplicated to exactly 3 intentional local-`check` survivors
— plus doordash/requests `pkill`-by-state-dir teardown backstops). Program rules: one increment per worktree; pure moves
(byte-identical bodies) land before behavior changes; every `server.js` increment
ends with a live restart; update the doc's `Status:` line when an increment lands
and keep this section's file list current (now: keep the root CLAUDE.md "Where
things live" table current; `probe-agent-docs` enforces it).

## Module moves (4.15)

Phase 4's moves (4.16–4.22) are faithful: a handler's tokens, the route table
and every reference to a moved path survive. The tools:

- `scripts/move-modules.mjs <manifest.json> [--write]` (a dry run by default)
  `git mv`s files and directories and rewrites what names them: relative
  import specifiers, `path.join(ROOT, "x.js")` / `new URL("../x.js",
  import.meta.url)` string paths, `MODULE_PATHS`, inline-code paths in the
  agent guides and design docs, the lint globs (`eslint.config.js`,
  `source-globs.mjs`, `package.json`) and the path-keyed tables
  (`eslint-suppressions.json`, `lint-ratchet-allow.json`, `mirror-owners.json`,
  the plugin-layering allowlist). It prints, never rewrites, the contracts
  (`PREFLIGHT_CHECKS`, `PTYHOST_BIN`, `CLAUDE_SESSION_RUNNER`/`HOOK`, the
  leak-monitor patterns, `scripts/preflight.sh`), and keeps every string path
  naming a root shim (`path.join(ROOT, "ptyhost.js")`), listed for review: the
  shim keeps answering there, so re-aim one by hand only where it reads the
  module's source. `repo` is a root name only where its file binds it to the
  checkout. `--write` commits the file-level manifest to
  `scripts/moves/<increment>.json`, which `probe-lint-ratchet` reads for
  renames, then fails on a literal in scripts, probes or `test/` whose whole
  value still names a moved path (fix those by hand) and lists, without
  failing, moved paths embedded in larger strings. Its header is the full
  contract; never `--write` over uncommitted work.
- `scripts/source-globs.mjs` `modulePath(name)` reads `MODULE_PATHS` (the
  codemod keeps it current): a probe that loads a module by path
  (`probe-config-env`'s config URL) asks it instead of naming the file.
- `scripts/verify-appjs-faithful.mjs --wrap <fn>` proves a whole-file wrap:
  one non-empty `export function <fn>() {` … `}` ending the file is removed and
  the token streams compared (numbers, regexps and templates by source text;
  relative specifiers equal when they resolve to the same file). `--routes`
  pairs every `<x>.get|post|…|use(…)` registration with a handler (a literal
  path by `METHOD path`, `--table` resolving a router-relative one; another
  path by its source; a path-less use by its arguments), compares handler
  text, and fails a pair that changed order within a file (two anonymous
  `use /` gates swapping). 4.16a2 runs `--wrap main --routes`.
- **The faithful-move layer is a refactor-ONLY tool, not a gate** (server
  moves' `--wrap`/`--routes`: above): `node
  scripts/verify-appjs-faithful.mjs --baseline <ref>:public/app.js` proves moved
  bodies byte-identical to a pre-refactor `app.js` (default ref = the
  `faithful-baseline` tag). It fails by design once you edit a function for a
  feature — it is green only for the duration of one move, so pass the ref you moved
  from and use it with `scripts/extract-module.mjs` (each move authors its own
  manifest JSON, passed as the codemod's argument; the historical applied manifests
  were removed 2026-09 and live in git history).
- `probe-route-table` boots twice (every plugin on through its manifest's
  `probe.env`, `pluginsOn`; the seam flags on, then off) and diffs
  `GET /api/_test/routes` (its `order` too: the registration sequence of core
  and of each plugin's router) plus each plugin's and feature's state against
  `scripts/fixtures/route-table.json` and `route-table.seams-off.json`. A move
  leaves both unchanged; a deliberate route change runs `--write` (darwin) and
  commits the fixture diff with it.
- Probes find code by symbol, not file name: `probe-restart-reload` locates the
  `FE_VENDOR_MOUNTS` loop across the server globs.

## Verification gates

| touched | gate | cost |
|---|---|---|
| `scripts/move-modules.mjs`, `MODULE_PATHS`/`modulePath` in `scripts/source-globs.mjs`, `scripts/moves/*.json` | `npm run lint:server` + `npm run test:unit` (`move-modules`, `gate-coverage`) + `probe-config-env` + `node scripts/probe-lint-ratchet.mjs` | ~25s + ~1 min |
| `scripts/verify-appjs-faithful.mjs` | `npm run lint:server` + `npm run test:unit` (`verify-faithful`) | ~25s |
| `scripts/probe-route-table.mjs`, `scripts/fixtures/route-table{,.seams-off}.json`, `pluginsOn` in `scripts/plugins-off-lib.mjs` | `npm run lint:server` + `probe-route-table` + `scripts/probe-plugins-all.sh plugins-off` | ~1 min |
