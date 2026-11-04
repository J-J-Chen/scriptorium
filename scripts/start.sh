#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT_OVERRIDE="${PORT:-}"

# Which service and instance this checkout manages (scripts/service-env.mjs):
# LABEL STATE_DIR PORT ROOT_DIR LOG_DIR PLIST PLIST_WORKDIR MODE.
out="$(node "$ROOT_DIR/scripts/service-env.mjs" --env)" || { echo "service-env failed; not touching the server" >&2; exit 1; }
eval "$out"
: "${LABEL:?}" "${STATE_DIR:?}"
GUI_DOMAIN="gui/$(id -u)"

# shellcheck source=preflight.sh
source "$ROOT_DIR/scripts/preflight.sh"

# The instance lock as LOCK_* variables (service-env.mjs --lock).
read_lock() {
  local lock_out
  lock_out="$(node "$ROOT_DIR/scripts/service-env.mjs" --lock "$STATE_DIR" "$ROOT_DIR")" || return 1
  eval "$lock_out"
}

if [[ -f "$PLIST" ]] && command -v launchctl >/dev/null 2>&1; then
  if [[ -n "$PORT_OVERRIDE" ]]; then
    echo "The port is configured by the plist of launchd label $LABEL; ignoring PORT=$PORT_OVERRIDE." >&2
  fi
  # kickstart -k below restarts a running server: check the code loads first.
  run_restart_preflight "$PLIST" || exit 1
  if ! launchctl print "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1; then
    launchctl bootstrap "$GUI_DOMAIN" "$PLIST"
  fi
  launchctl kickstart -k "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1 || true
  echo "Started through launchd label $LABEL."
  exit 0
fi

# Directly. The instance lock is the pidfile: a live holder means a server
# already runs on this state dir (the server itself would refuse a second).
read_lock || { echo "Could not read the instance lock in $STATE_DIR; not starting." >&2; exit 1; }
case "$LOCK_STATE" in
  live)
    if [[ "$LOCK_HERE" == 1 ]]; then
      echo "Already running: http://localhost:${LOCK_PORT:-$PORT}"
      echo "PID: $LOCK_PID"
      exit 0
    fi
    echo "State dir $STATE_DIR is held by pid $LOCK_PID (${LOCK_ROOT:-another checkout}); not starting a second server." >&2
    exit 1
    ;;
  unreadable)
    echo "$STATE_DIR/server.lock is unreadable; not starting (see instance-lock.js)." >&2
    exit 1
    ;;
esac

mkdir -p -m 700 "$STATE_DIR" "$LOG_DIR"
LOG_FILE="$LOG_DIR/server.log"
# Appended, never truncated: the previous run's last words stay readable.
log_start=0
if [[ -f "$LOG_FILE" ]]; then log_start="$(wc -c <"$LOG_FILE" | tr -d '[:space:]')"; fi

# This run's part of the log, from log_start on. The server rotates its own log
# (src/server/core/log-rotate.js: copied to .1, then emptied), so a log now
# shorter than log_start was rotated: this run's start is in .1 from
# log_start on, the rest in the live file from its first byte.
run_log() {
  local size
  size="$(wc -c <"$LOG_FILE" | tr -d '[:space:]')"
  if (( size < log_start )) && [[ -f "$LOG_FILE.1" ]]; then
    tail -c +"$((log_start + 1))" "$LOG_FILE.1"
    cat "$LOG_FILE"
  else
    tail -c +"$((log_start + 1))" "$LOG_FILE"
  fi
}
cd "$ROOT_DIR"
nohup env PORT="$PORT" node "$ROOT_DIR/server.js" >>"$LOG_FILE" 2>&1 &
PID="$!"

# Up to 10 s for the server to take the lock (it does before it listens), or
# to die (a refused lock, a load error): an honest answer either way.
remaining=50
while (( remaining > 0 )); do
  if ! kill -0 "$PID" 2>/dev/null; then
    echo "Server failed to start. Log ($LOG_FILE, this run):" >&2
    run_log | sed -n '1,120p' >&2
    exit 1
  fi
  if read_lock && [[ "$LOCK_STATE" == live && "$LOCK_PID" == "$PID" ]]; then
    echo "Server: http://localhost:$PORT"
    echo "PID: $PID"
    echo "Log: $LOG_FILE"
    exit 0
  fi
  sleep 0.2
  remaining=$((remaining - 1))
done
echo "Server pid $PID is still starting (it has not taken $STATE_DIR/server.lock yet)."
echo "Log: $LOG_FILE"
