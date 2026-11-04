#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: scripts/stop.sh [--all [--yes]]

  (none)  Stop the server. Under launchd (its label loaded): only from the
          checkout the label's plist runs, after typing the label. Directly
          (label not loaded): at once, no question, and only a server.js
          holding this state dir's lock for this checkout that no launchd
          label supervises.
  --all   Also end the state dir's ptyhost daemons (every open terminal):
          SIGTERM, 3 s, then SIGKILL. Asks for the state dir's name, unless the
          instance lock says the dir is not the primary's: then a y/N question,
          which --yes answers. Under launchd it first asks for the label too,
          and refuses unless the label's job holds the state dir's lock (or,
          none running, the state dir is the one its plist names).
  --check Touch nothing: exit 1 (saying why) when a direct stop would be
          refused (scripts/server.sh restart runs it before its preflight).

Confirmations are read from the terminal (/dev/tty), never stdin: a piped
answer never confirms, and a run that needs one with no terminal is refused.
EOF
}

ALL=0
YES=0
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --all) ALL=1 ;;
    --yes) YES=1 ;;
    --check) CHECK=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if (( YES && !ALL )) || (( CHECK && ALL )); then
  usage >&2
  exit 2
fi

# Which service and instance this checkout manages (scripts/service-env.mjs):
# LABEL STATE_DIR PORT ROOT_DIR LOG_DIR PLIST PLIST_WORKDIR MODE.
out="$(node "$ROOT_DIR/scripts/service-env.mjs" --env)" || { echo "service-env failed; not touching the server" >&2; exit 1; }
eval "$out"
: "${LABEL:?}" "${STATE_DIR:?}"
GUI_DOMAIN="gui/$(id -u)"
# Written by start.sh before 1.5; read (service-env.mjs --lock) for one release.
LEGACY_PID_FILE="$ROOT_DIR/.logs/report-viewer.pid"

label_loaded() {
  command -v launchctl >/dev/null 2>&1 && launchctl print "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1
}

# The label's running pid, from launchctl print ("" when none).
label_pid() {
  local info
  info="$(launchctl print "$GUI_DOMAIN/$LABEL" 2>/dev/null)" || return 0
  printf '%s\n' "$info" | awk '$1 == "pid" && $2 == "=" { print $3; exit }'
}

# The instance lock as LOCK_* variables (service-env.mjs --lock).
read_lock() {
  local lock_out
  lock_out="$(node "$ROOT_DIR/scripts/service-env.mjs" --lock "$STATE_DIR" "$ROOT_DIR")" || {
    echo "Could not read the instance lock in $STATE_DIR; not stopping anything." >&2
    return 1
  }
  eval "$lock_out"
}

# The same directory, compared physically; false when either is empty or gone.
same_dir() {
  [[ -n "$1" && -n "$2" ]] || return 1
  local a b
  a="$(CDPATH='' cd -- "$1" 2>/dev/null && pwd -P)" || return 1
  b="$(CDPATH='' cd -- "$2" 2>/dev/null && pwd -P)" || return 1
  [[ "$a" == "$b" ]]
}

# Sets SERVER_PID to the server.js this checkout may stop directly ("" when
# none runs on the state dir), or says why not and returns 1. It must hold the
# lock live (holderState: a recycled pid is stale), run server.js, serve THIS
# checkout, and be no launchd label's job: a supervised server killed directly
# is respawned by KeepAlive beside whatever this script starts next. PPID 1 is
# no proof either way (a nohup-started server is reparented to launchd too).
direct_target() {
  SERVER_PID=""
  read_lock || return 1
  case "$LOCK_STATE" in
    none|stale) return 0 ;;
    unreadable)
      echo "The instance lock ($LOCK_SOURCE) in $STATE_DIR is unreadable; not stopping anything." >&2
      return 1
      ;;
  esac
  local command="" listing="" supervisor=""
  command="$(ps -p "$LOCK_PID" -o command= 2>/dev/null || true)"
  [[ "$command" == *server.js* ]] || return 0
  if [[ "$LOCK_HERE" != 1 ]]; then
    echo "pid $LOCK_PID serves ${LOCK_ROOT:-a checkout its lock does not name}, not $ROOT_DIR; stop it from its own checkout." >&2
    return 1
  fi
  if command -v launchctl >/dev/null 2>&1; then
    listing="$(launchctl list 2>/dev/null)" || {
      echo "launchctl list failed, so pid $LOCK_PID may be supervised; not stopping it." >&2
      return 1
    }
    supervisor="$(printf '%s\n' "$listing" | awk -v p="$LOCK_PID" '$1 == p { print $3; exit }')"
    if [[ -n "$supervisor" ]]; then
      echo "pid $LOCK_PID is supervised by launchd label $supervisor; set SCRIPTORIUM_SERVICE_LABEL=$supervisor (or restart through that label)" >&2
      return 1
    fi
  fi
  SERVER_PID="$LOCK_PID"
}

# One line typed at the controlling terminal, into TTY_ANSWER. Never stdin, so
# a piped `echo … |` never confirms; no terminal (a detached or cron run) is a
# refusal.
tty_answer() {
  TTY_ANSWER=""
  if ! (: </dev/tty) 2>/dev/null; then
    echo "No terminal to confirm on (/dev/tty); nothing stopped. Run it from an interactive terminal." >&2
    return 1
  fi
  printf '%s ' "$1" >/dev/tty
  IFS= read -r TTY_ANSWER </dev/tty || TTY_ANSWER=""
}

# Is STATE_DIR positively not the primary's? Only a live lock whose mode is
# set and not primary, on a dir other than the plist checkout's .logs; a
# missing or stale lock counts as primary. PRIMARY_WHY says why not.
non_primary_dir() {
  PRIMARY_WHY=""
  if [[ "$LOCK_SOURCE" != lock || "$LOCK_STATE" != live ]]; then
    PRIMARY_WHY="no live instance lock says it is not the primary's"
  elif [[ -z "$LOCK_MODE" || "$LOCK_MODE" == primary ]]; then
    PRIMARY_WHY="its lock says mode ${LOCK_MODE:-unset}"
  elif [[ -n "$PLIST_WORKDIR" ]] && { [[ "$STATE_DIR" == "$PLIST_WORKDIR/.logs" ]] || same_dir "$STATE_DIR" "$PLIST_WORKDIR/.logs"; }; then
    PRIMARY_WHY="it is the .logs of $PLIST_WORKDIR, the checkout label $LABEL runs"
  fi
  [[ -z "$PRIMARY_WHY" ]]
}

daemon_pids() {
  node "$ROOT_DIR/scripts/service-env.mjs" --daemons "$STATE_DIR" | awk 'NF { print $1 }'
}

# Typing the label, for anything that boots it out.
confirm_label() {
  tty_answer "$1 Type the label to confirm:" || return 1
  [[ "$TTY_ANSWER" == "$LABEL" ]] && return 0
  echo "Not confirmed; nothing stopped." >&2
  return 1
}

# The state dir the label's plist names: service-env --env again with the
# shell's STATE_DIR spellings unset (STATE_DIR is shell-env only, so then the
# plist decides).
plist_state_dir() {
  local plist_out
  plist_out="$(env -u SCRIPTORIUM_STATE_DIR -u REPORT_VIEWER_STATE_DIR node "$ROOT_DIR/scripts/service-env.mjs" --env)" || return 1
  (eval "$plist_out" && printf '%s\n' "$STATE_DIR")
}

# --all under the label boots it out and then ends STATE_DIR's daemons, so
# STATE_DIR must be the label's: its running job (service_pid, set here) holds
# STATE_DIR's lock live; with no job running, nothing holds it and it is the
# dir the plist names. A shell STATE_DIR (which beats the plist's) may name
# another instance's dir: booting the label out would then stop a server on
# one dir and end the terminals of another.
label_owns_state_dir() {
  local plist_dir=""
  read_lock || return 1
  service_pid="$(label_pid)"
  if [[ -n "$service_pid" ]]; then
    [[ "$LOCK_STATE" == live && "$LOCK_PID" == "$service_pid" ]] && return 0
    echo "launchd label $LABEL's job (pid $service_pid) does not hold $STATE_DIR (its lock: $LOCK_STATE${LOCK_PID:+, pid $LOCK_PID}), so it serves another state dir; unset the shell's SCRIPTORIUM_STATE_DIR/REPORT_VIEWER_STATE_DIR override. Nothing stopped." >&2
    return 1
  fi
  case "$LOCK_STATE" in
    live)
      echo "pid $LOCK_PID holds $STATE_DIR but is not label $LABEL's job (not running); stop it first." >&2
      return 1
      ;;
    unreadable)
      echo "The instance lock ($LOCK_SOURCE) in $STATE_DIR is unreadable; not stopping anything." >&2
      return 1
      ;;
  esac
  plist_dir="$(plist_state_dir)" || {
    echo "Could not read the state dir $PLIST names; not stopping anything." >&2
    return 1
  }
  if [[ "$STATE_DIR" != "$plist_dir" ]] && ! same_dir "$STATE_DIR" "$plist_dir"; then
    echo "launchd label $LABEL serves $plist_dir, not $STATE_DIR; unset the shell's SCRIPTORIUM_STATE_DIR/REPORT_VIEWER_STATE_DIR override. Nothing stopped." >&2
    return 1
  fi
}

# --all's one confirmation, for the server and every terminal daemon.
confirm_all() {
  local name count
  name="$(basename "$STATE_DIR")"
  count="$(daemon_pids | awk 'END { print NR }')"
  if non_primary_dir; then
    (( YES )) && return 0
    tty_answer "Stop the server on $STATE_DIR (mode $LOCK_MODE) and end its $count terminal daemon(s)? [y/N]" || return 1
    case "$TTY_ANSWER" in
      y|Y|yes) return 0 ;;
    esac
  else
    (( YES )) && echo "--yes does not apply here: $PRIMARY_WHY." >&2
    tty_answer "This ends every terminal of $STATE_DIR ($count daemon(s)); $PRIMARY_WHY. Type its name ($name) to confirm:" || return 1
    [[ "$TTY_ANSWER" == "$name" ]] && return 0
  fi
  echo "Not confirmed; nothing stopped." >&2
  return 1
}

# Up to 10 s for `pid` to exit (shutdown() drains in under 2 s).
wait_gone() {
  local pid="$1" remaining=100
  while kill -0 "$pid" 2>/dev/null && (( remaining > 0 )); do
    sleep 0.1
    remaining=$((remaining - 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    echo "pid $pid did not exit within 10 s." >&2
    return 1
  fi
}

# SIGTERM every ptyhost daemon of STATE_DIR, 3 s, then SIGKILL the ones still
# there: re-listed by argv, so a pid reused meanwhile is never signalled.
stop_daemons() {
  local pids pid count=0 left="" killed=0 remaining=30
  pids="$(daemon_pids | tr '\n' ' ')" || { echo "Could not list the terminal daemons of $STATE_DIR." >&2; return 1; }
  for pid in $pids; do count=$((count + 1)); done
  if (( count == 0 )); then
    echo "No terminal daemons in $STATE_DIR."
    return 0
  fi
  for pid in $pids; do kill -TERM "$pid" 2>/dev/null || true; done
  while (( remaining > 0 )); do
    left=""
    for pid in $pids; do
      if kill -0 "$pid" 2>/dev/null; then left="$left $pid"; fi
    done
    [[ -n "$left" ]] || break
    sleep 0.1
    remaining=$((remaining - 1))
  done
  if [[ -n "$left" ]]; then
    for pid in $(daemon_pids); do
      case " $pids " in
        *" $pid "*) kill -KILL "$pid" 2>/dev/null && killed=$((killed + 1)) ;;
      esac
    done
  fi
  echo "Ended $count terminal daemon(s) in $STATE_DIR ($killed after SIGKILL)."
}

if (( CHECK )); then
  direct_target || exit 1
  exit 0
fi

if label_loaded; then
  if ! same_dir "$ROOT_DIR" "$PLIST_WORKDIR"; then
    echo "launchd label $LABEL runs ${PLIST_WORKDIR:-a checkout its plist does not name}, not $ROOT_DIR: stop the service from its own checkout." >&2
    exit 1
  fi
  if (( ALL )); then
    # Two confirmations: the label (it is booted out) and then the state dir's
    # (every terminal ends), so --yes never skips the first.
    label_owns_state_dir || exit 1
    confirm_label "Stop launchd label $LABEL (until the next login or start) and end every terminal of $STATE_DIR?" || exit 1
    confirm_all || exit 1
    # Again after the prompts: they may have waited a while.
    label_owns_state_dir || exit 1
  else
    service_pid="$(label_pid)"
    confirm_label "Stop launchd label $LABEL (until the next login or start)?" || exit 1
  fi
  if ! launchctl bootout "$GUI_DOMAIN/$LABEL"; then
    echo "launchctl bootout $GUI_DOMAIN/$LABEL failed." >&2
    exit 1
  fi
  echo "Stopped launchd label $LABEL."
  rm -f "$LEGACY_PID_FILE"
  if [[ -n "$service_pid" ]]; then wait_gone "$service_pid" || exit 1; fi
else
  direct_target || exit 1
  if (( ALL )); then
    confirm_all || exit 1
    # Again after the prompt: it may have waited a while.
    direct_target || exit 1
  fi
  if [[ -n "$SERVER_PID" ]]; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait_gone "$SERVER_PID" || exit 1
    echo "Stopped server pid $SERVER_PID."
  else
    echo "Server is not running."
  fi
  rm -f "$LEGACY_PID_FILE"
fi

if (( ALL )); then stop_daemons; fi
