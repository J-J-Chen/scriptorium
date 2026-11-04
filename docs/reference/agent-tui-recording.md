# Recording agent-TUI fixtures (`record-agent-fixture.mjs`)

Moved verbatim from [agents.md](../agents/agents.md#tui-fixture-corpus) (phase 5
increment 5.7c, to fit its size cap); that doc owns the corpus and its gate rows.

**Recording (5.7c), on every SUPPORTED-matrix bump**: per CLI, the four core
scenarios, `node scripts/record-agent-fixture.mjs --agent claude|codex|cursor
--scenario <s> [--hooks-out <dir>]` (`--dry-run`: a kept temp dir), then this
probe and `probe-publish-hygiene`. The steps are
`test/fixtures/agent-tui/steps/<scenario>.json`, a list per agent (format in
the script's header); permission-dialog ends at the dialog, never answered.
Default permission mode (D6): a steps file's `args` hold only `--model <name>`
(Codex `-m` too), its sends no back-tab or mode slash command. Claude gets
`--setting-sources project,local --permission-mode default` (the user's
settings do not load); an env setting its mode (`CLAUDE_CODE_SANDBOXED`...) or
a mode footer on screen refuses. Codex is refused when a layer it reads
(`config.toml`, `/etc/codex`'s config, managed and requirements files) leaves
the default mode. Cursor runs on a temp `CURSOR_CONFIG_DIR` copy of its
`cli-config.json` without the approval and sandbox keys; `~/.cursor`'s hooks,
`mcp.json` and rules and Claude's user hooks still load (a note names them),
and a `permissions.allow` in `~/.claude/settings.json` (merged into its
allowlist) refuses. The CLI runs under node-pty in a temp git repo, in
`childEnv`'s `terminal` env minus every prefixed key, ZDOTDIR, nesting markers
and a loopback `ANTHROPIC_BASE_URL`, shim dirs off PATH (as resolved and as
realpath); HOME, the CLI config dirs and its login stay. Teardown (also on
SIGINT, SIGTERM, SIGHUP) kills the CLI's remembered tree (`ps` every 500 ms:
pids by start time, groups not renumbered), the temp dir's argv holders and its
cwd holders that are orphans or the CLI's. Hooks are captured only through the
CLI's own config (Claude `--settings`, Codex `-c hooks.*`, Cursor none) and
written only to `--hooks-out` (5.7b's raw material). Before a write: an
equal-length scrub (home, temp, user, host, the account's name, email and org
in any case; emails, UUIDs, hex ids) to D15 fictions over the stream's text
between escapes and each payload's decoded JSON strings; any residue there
(percent-decoded too), on a rendered screen (scrollback too), or a `scanTree`
hit (the private denylist, named only as `denylist entry #N`, as on every
printed line) refuses, as does the read-only self-check: a new signal-spool
entry (listed every 25 ms, read, never printed) or launchd log line naming the
run's session or temp dir. No spool dir to watch, or a given
`--spool-dir`/`--live-log` missing, is refused. Exit 0 written, 1 failed, 2
refused, 3 login needed.
