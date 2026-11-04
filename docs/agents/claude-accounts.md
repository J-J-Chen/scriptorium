# Claude account routing (cswap) — agent guide

Claude account routing for interactive Claude sessions is the optional plugin
`plugins/cswap-accounts/` (phase 3 increment 3.18) and its two root entries
`claude-session-runner.js` and `claude-session-hook.js`. It is private: a
published snapshot leaves out the plugin, both entries and its guide. **In an
install that has it, read `plugins/cswap-accounts/README.md` first**; this stub
keeps only what core needs without it, and the plugin's gate rows.
Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md).

## The plugin (3.18)

- Core keeps `POST /api/terminals/:id/claude-accounts` (live shells hold that
  URL). With the plugin off, unavailable, failed or absent it answers the host
  stub's 503 `{ok:false, error:{code, plugin, reason}, code, message}`; the
  runner reads `plugin_disabled`/`plugin_unavailable` as plain Claude.
- `restart-preflight.js` marks the runner and hook rows `optional`: absent with
  the plugin absent too, they pass unrun and are listed as `skipped`; with the
  plugin present a missing entry is refused.
- The `[features]` line's `claudeAccounts` is the plugin's state
  (`plugin-<state>` when neither on nor off, `plugin-missing` in a tree without
  it). Its state file `claude-accounts.json` (a `STATE_FILES` row) and
  `claude-logins/` stay at their `STATE_DIR` paths; core never reads them.
- `.gitattributes` export-ignores the plugin dir, both entries and both helper
  links (`scripts/claude-account-credentials.py`,
  `scripts/claude-login-profile.py`), and `probe-release-tree` proves the tree
  without them (archive, strip, `plugins-index --write`, import check,
  preflight, `probe-unit.sh`; in a tree without the plugin it skips).
- The plugin's probes are `test/probes.json` entries with `"owner":
  "cswap-accounts"`: they resolve in its `probes/`, `--group plugins
  cswap-accounts` runs the unit and integration ones, and a tree without the
  plugin drops them (`probe-run.mjs` `absent`; one named is a SKIP row).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `plugins/cswap-accounts/server/*.js`, `plugins/cswap-accounts/scripts/*.py`, `claude-session-{runner,hook}.js` | `probe-unit.sh claude-accounts claude-account-credentials claude-login-profile claude-session-service cswap-accounts-plugin platform-sites` (`platform-sites`: `processStamp`'s sync `ps`) + `probe-claude-login-profile --native` + `probe-claude-session-runner` + `probe-claude-inference-gateway` + `probe-claude-tool-search-native` + `probe-claude-quota-native` + `probe-claude-inference-native` (also `--workflow`, `--cooldown` and `--disconnect`) + `probe-all.sh claude-session-transport`; what each pins is in the plugin README's Gate section. Plus the terminal-host row ([terminal-backend.md](../../docs/agents/terminal-backend.md#verification-gates)) and the recovery/shim rows ([agents.md](../../docs/agents/agents.md#verification-gates)) when those modules change | not measured |
| `claudeAccountsSpawnEnv` in `claude-session-service.js`, the hooks in `plugins/cswap-accounts/server/index.js` (`onSpawnEnv`, `summaryFields`, `registerAccountRouter`, the services) | `probe-unit.sh cswap-accounts-plugin claude-session-service plugin-host` (equal to the old inline key, on and off) + `scripts/probe-all.sh terminal-env claude-session-transport` | ~3s + ~40s |
| `plugins/cswap-accounts/manifest.js`, its `.gitattributes` lines, server.js's `/claude-accounts` stub answer, `restart-preflight.js`'s optional rows, the `owner` field | `probe-unit.sh cswap-accounts-plugin restart-preflight runner manifest plugin-registry plugin-layering` + `probe-config-env` + `scripts/probe-plugins-all.sh release-tree plugins-off --only cswap-accounts` | ~1 min + ~6 min |
| `leaseForBackground` in `claude-session-service.js` | the `plugins/window-descriptions/server/*.js` row in [window-descriptions.md](../../docs/agents/window-descriptions.md#verification-gates) (`npm run probe:window-descriptions` and `:native`) + `probe-unit.sh claude-session-service` (the `plugins/cswap-accounts/server/*.js` row above for anything else in that file) | ~40s + <1s |
| `plugins/cswap-accounts/probes/probe-claude-login-profile.mjs`, `test-claude-login-profile.py` | `probe-unit.sh claude-login-profile` (includes the synthetic Python helper cases) + `probe-claude-login-profile --native`; temporary profile isolation, identity fences, sharing, permissions, preserved MCP credentials, no refresh grant copies and native access-token renewal | not measured |
