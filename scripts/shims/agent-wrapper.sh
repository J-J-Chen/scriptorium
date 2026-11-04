#!/usr/bin/env sh
set -eu
# `agent` and `cursor-agent` (byte-identical). The Cursor CLI the server resolved
# ("" when none), else the first $PATH hit for this wrapper's own name outside a
# generated bin dir (any rendered .viewer-bin holds an executable rv-signal-post).
# Only the Cursor CLI gets --plugin-dir; any other `agent` keeps its argv.
CURSOR_CLI="${REPORT_VIEWER_REAL_AGENT:-{{REAL_AGENT}}}"
# Only as an absolute path: -x and -ef test a bare name against the cwd, while
# exec looks it up on $PATH, which leads back here (an endless self-exec).
case "$CURSOR_CLI" in /*) ;; *) CURSOR_CLI="" ;; esac
rv_name="${0##*/}"
REAL_AGENT="$CURSOR_CLI"
if [ -z "$REAL_AGENT" ] || [ ! -x "$REAL_AGENT" ]; then
  REAL_AGENT=""
  rv_ifs=$IFS
  set -f
  IFS=:
  for rv_dir in $PATH; do
    case "$rv_dir" in /*) ;; *) continue ;; esac
    if [ -f "$rv_dir/$rv_name" ] && [ -x "$rv_dir/$rv_name" ] && [ ! -x "$rv_dir/rv-signal-post" ]; then
      REAL_AGENT="$rv_dir/$rv_name"
      break
    fi
  done
  IFS=$rv_ifs
  set +f
fi
if [ -z "$REAL_AGENT" ]; then
  echo "report-viewer: $rv_name: not found on PATH" >&2
  exit 127
fi
# Self-exec guard: never exec a generated shim (this one included), which would
# loop back here.
if [ -x "${REAL_AGENT%/*}/rv-signal-post" ] || [ "$REAL_AGENT" -ef "$0" ]; then
  echo "report-viewer: refusing to run $REAL_AGENT: it is a report-viewer shim, not $rv_name" >&2
  exit 127
fi
if [ "$REAL_AGENT" = "$CURSOR_CLI" ]; then
  PLUGIN_DIR="${REPORT_VIEWER_CURSOR_PLUGIN:-{{CURSOR_PLUGIN_DIR}}}"
  exec "$REAL_AGENT" --plugin-dir "$PLUGIN_DIR" "$@"
fi
exec "$REAL_AGENT" "$@"
