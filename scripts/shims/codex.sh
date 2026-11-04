#!/usr/bin/env sh
set -eu
# The server's resolved codex, else the first $PATH hit outside a generated bin
# dir (any rendered .viewer-bin, this one or another instance's, holds an
# executable rv-signal-post).
REAL_CODEX="${REPORT_VIEWER_REAL_CODEX:-}"
# Only as an absolute path: -x and -ef test a bare name against the cwd, while
# exec looks it up on $PATH, which leads back here (an endless self-exec).
case "$REAL_CODEX" in /*) ;; *) REAL_CODEX="" ;; esac
if [ -z "$REAL_CODEX" ] || [ ! -x "$REAL_CODEX" ]; then
  REAL_CODEX=""
  rv_ifs=$IFS
  set -f
  IFS=:
  for rv_dir in $PATH; do
    case "$rv_dir" in /*) ;; *) continue ;; esac
    if [ -f "$rv_dir/codex" ] && [ -x "$rv_dir/codex" ] && [ ! -x "$rv_dir/rv-signal-post" ]; then
      REAL_CODEX="$rv_dir/codex"
      break
    fi
  done
  IFS=$rv_ifs
  set +f
fi
if [ -z "$REAL_CODEX" ]; then
  echo "report-viewer: codex: not found on PATH" >&2
  exit 127
fi
# Self-exec guard: never exec a generated shim (this one included), which would
# loop back here.
if [ -x "${REAL_CODEX%/*}/rv-signal-post" ] || [ "$REAL_CODEX" -ef "$0" ]; then
  echo "report-viewer: refusing to run $REAL_CODEX: it is a report-viewer shim, not codex" >&2
  exit 127
fi
sub=""
nested=""
case "${1:-}" in {{CODEX_SESSION_SUBCOMMANDS}}) sub="$1"; shift ;; esac
case "$sub" in {{CODEX_EXEC_SUBCOMMANDS}}) case "${1:-}" in {{CODEX_NESTED_SUBCOMMANDS}}) nested="$1"; shift ;; esac ;; esac
set -- {{CODEX_CONFIG_ARGS}} "$@"
[ -z "$nested" ] || set -- "$nested" "$@"
[ -z "$sub" ] || set -- "$sub" "$@"
exec "$REAL_CODEX" "$@"
