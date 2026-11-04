#!/usr/bin/env sh
set -eu
# `claude` as a file, for every shell but the app's interactive zsh (its
# `claude` function wins there). The server's resolved claude, else the first
# $PATH hit outside a generated bin dir (any rendered .viewer-bin, this one or
# another instance's, holds an executable rv-signal-post).
REAL_CLAUDE="${REPORT_VIEWER_REAL_CLAUDE:-}"
# Only as an absolute path: -x and -ef test a bare name against the cwd, while
# exec looks it up on $PATH, which leads back here (an endless self-exec).
case "$REAL_CLAUDE" in /*) ;; *) REAL_CLAUDE="" ;; esac
if [ -z "$REAL_CLAUDE" ] || [ ! -x "$REAL_CLAUDE" ]; then
  REAL_CLAUDE=""
  rv_ifs=$IFS
  set -f
  IFS=:
  for rv_dir in $PATH; do
    case "$rv_dir" in /*) ;; *) continue ;; esac
    if [ -f "$rv_dir/claude" ] && [ -x "$rv_dir/claude" ] && [ ! -x "$rv_dir/rv-signal-post" ]; then
      REAL_CLAUDE="$rv_dir/claude"
      break
    fi
  done
  IFS=$rv_ifs
  set +f
fi
if [ -z "$REAL_CLAUDE" ]; then
  echo "report-viewer: claude: not found on PATH" >&2
  exit 127
fi
# Self-exec guard: never exec a generated shim (this one included), which would
# loop back here.
if [ -x "${REAL_CLAUDE%/*}/rv-signal-post" ] || [ "$REAL_CLAUDE" -ef "$0" ]; then
  echo "report-viewer: refusing to run $REAL_CLAUDE: it is a report-viewer shim, not claude" >&2
  exit 127
fi
# Nesting guard: only an interactive session gets the hooks. Claude Code's own
# Bash tool (CLAUDECODE, `claude -p`), scripts, pipes and the admin subcommands
# run the real claude untouched, or their hooks would post to this terminal's
# /signal with its invocation token (false done, a hot item cleared mid-turn, a
# rebound session id).
if ! { [ -t 0 ] && [ -t 1 ]; } || [ -n "${CLAUDECODE:-}" ]; then
  exec "$REAL_CLAUDE" "$@"
fi
case "${1:-}" in {{CLAUDE_ADMIN_SUBCOMMANDS}}) exec "$REAL_CLAUDE" "$@" ;; esac
for rv_arg in "$@"; do
  case "$rv_arg" in -p|--print|--print=*|-h|--help|-v|--version) exec "$REAL_CLAUDE" "$@" ;; esac
done
CLAUDE_SETTINGS="${REPORT_VIEWER_CLAUDE_SETTINGS:-{{CLAUDE_SETTINGS}}}"
if [ -n "${REPORT_VIEWER_CLAUDE_ACCOUNTS_URL:-}" ] && [ -r "${REPORT_VIEWER_CLAUDE_SESSION_RUNNER:-}" ]; then
  export REPORT_VIEWER_REAL_CLAUDE="$REAL_CLAUDE"
  exec "$REPORT_VIEWER_NODE" "$REPORT_VIEWER_CLAUDE_SESSION_RUNNER" --settings "$CLAUDE_SETTINGS" "$@"
fi
exec "$REAL_CLAUDE" --settings "$CLAUDE_SETTINGS" "$@"
