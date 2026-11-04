#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMMAND="${1:-help}"
if [[ $# -gt 0 ]]; then shift; fi

usage() {
  cat <<'EOF'
Usage: scripts/service.sh <command> [options]   (macOS: a launchd LaunchAgent)

  install [--force] [--label L] [--port N] [--state-dir D] [--env K=V]... [--no-keepalive]
           Write ~/Library/LaunchAgents/<label>.plist (0600) to run this
           checkout's server.js with the `node` on PATH (one in Homebrew's
           Cellar or a version manager's dir: a stable link to it, else a
           warning), as the primary instance (SCRIPTORIUM_MODE=primary), on
           port N (default 3777) and state dir D (default: the server's own
           default), with SCRIPTORIUM_TERMINAL_LOCALE=$LANG when your LANG
           ends in UTF-8 (the terminals' locale: launchd sets no LANG; an
           --env of that knob wins), then load it and wait until its own job
           answers (the state dir's lock names the bootId /api/config gives
           and launchd's pid). Refuses: an existing plist this script did not
           write, the label loaded from another plist (--force overrides
           both), a port something else holds (anything but a refused
           connection), a state dir another live server holds, credentials or
           secret-shaped values in --env (keep those in .env.local).
           --no-keepalive: launchd does not restart it when it exits (for
           probes).
  uninstall [--force] [--label L]
           Boot the label out, wait until launchd let go, remove its plist and
           say what is left (state dir, terminal daemons, worktrees). Only a
           plist this script wrote (--force: any), and only the job loaded
           from that plist.
  reload [--label L]
           Apply edits to the plist (never writes it): lint, preflight, boot
           the label out, wait until it is gone, load the plist again (3
           retries) and wait for a new bootId from the label's own job. On a
           failure it prints the line that loads the plist back.
  status [--label L]     scripts/server.sh status for the label.
  restart [--label L]    scripts/server.sh restart for the label.
  logs [--label L] [-n N] [-f]
           The last N (200) lines of the plist's StandardErrorPath; -f follows.

The label is --label, else SCRIPTORIUM_SERVICE_LABEL (shell or .env.local),
else local.scriptorium.
EOF
}

case "$COMMAND" in
  -h|--help|help)
    usage
    exit 0
    ;;
  install|uninstall|reload|status|restart|logs) ;;
  *)
    echo "Unknown command: $COMMAND" >&2
    usage >&2
    exit 2
    ;;
esac

if [[ "$(uname -s)" != Darwin ]]; then
  echo "scripts/service.sh: no service manager support yet; run \`npm start\` under your own supervisor." >&2
  exit 2
fi

# --- Options -------------------------------------------------------------------
FORCE=0
LABEL_OPT=""
HAVE_LABEL=0
PORT_OPT=""
STATE_DIR_OPT=""
HAVE_STATE_DIR=0
KEEPALIVE=1
FOLLOW=0
LINES_OPT=200
ENV_PAIRS=()

bad_usage() {
  echo "scripts/service.sh $COMMAND: $1" >&2
  usage >&2
  exit 2
}
# Is option $1 one of command's? ("install uninstall" etc.)
takes() {
  case " $1 " in *" $COMMAND "*) return 0 ;; esac
  bad_usage "$2 does not apply to $COMMAND"
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --label|--port|--state-dir|--env|-n)
      [[ $# -ge 2 ]] || bad_usage "$1 needs a value"
      case "$1" in
        --label) takes "install uninstall reload status restart logs" "$1"; LABEL_OPT="$2"; HAVE_LABEL=1 ;;
        --port) takes install "$1"; PORT_OPT="$2" ;;
        --state-dir) takes install "$1"; STATE_DIR_OPT="$2"; HAVE_STATE_DIR=1 ;;
        --env) takes install "$1"; ENV_PAIRS+=("$2") ;;
        -n) takes logs "$1"; LINES_OPT="$2" ;;
      esac
      shift 2
      ;;
    --force) takes "install uninstall" "$1"; FORCE=1; shift ;;
    --no-keepalive) takes install "$1"; KEEPALIVE=0; shift ;;
    -f|--follow) takes logs "$1"; FOLLOW=1; shift ;;
    *) bad_usage "unknown option $1" ;;
  esac
done
[[ "$LINES_OPT" =~ ^[0-9]+$ ]] || bad_usage "-n needs a number"

# --label names the label outright: it must be one (no fallback to another
# label, ever), and it reaches service-env.mjs and server.sh as the one
# spelling of SCRIPTORIUM_SERVICE_LABEL.
if (( HAVE_LABEL )); then
  [[ "$LABEL_OPT" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || bad_usage "--label \"$LABEL_OPT\" is not a launchd label (letters, digits, \".\" and \"-\")"
  unset REPORT_VIEWER_SERVICE_LABEL
  export SCRIPTORIUM_SERVICE_LABEL="$LABEL_OPT"
fi

case "$COMMAND" in
  status|restart)
    exec bash "$ROOT_DIR/scripts/server.sh" "$COMMAND"
    ;;
esac

GUI_DOMAIN="gui/$(id -u)"
# The plist key a generated plist carries (scripts/service-env.mjs
# GENERATOR_MARKER_KEY; server.sh status reads the same key).
GENERATOR_MARKER_KEY="ScriptoriumGenerator"

# shellcheck source=preflight.sh
source "$ROOT_DIR/scripts/preflight.sh"

# The service as its plist describes it (scripts/service-env.mjs --env): LABEL
# STATE_DIR PORT ROOT_DIR LOG_DIR PLIST PLIST_WORKDIR MODE. The shell's PORT,
# STATE_DIR and MODE are dropped first: they would beat the plist's, and these
# commands act on the service the plist runs.
load_service_env() {
  local out
  out="$(env -u PORT -u SCRIPTORIUM_STATE_DIR -u REPORT_VIEWER_STATE_DIR -u SCRIPTORIUM_MODE -u REPORT_VIEWER_MODE \
    node "$ROOT_DIR/scripts/service-env.mjs" --env)" || { echo "service-env failed; not touching the service" >&2; exit 1; }
  eval "$out"
  : "${LABEL:?}" "${PLIST:?}"
  check_label
}

# The label service-env resolved must be the one asked for: config.js answers
# an unusable SCRIPTORIUM_SERVICE_LABEL with the default label, which these
# commands must never act on instead.
check_label() {
  local asked="${SCRIPTORIUM_SERVICE_LABEL:-${REPORT_VIEWER_SERVICE_LABEL:-}}"
  if [[ -n "$asked" && "$asked" != "$LABEL" ]]; then
    echo "SCRIPTORIUM_SERVICE_LABEL \"$asked\" resolved to $LABEL; not touching either." >&2
    exit 1
  fi
}

# A path with its directory's symlinks resolved (the file itself need not exist).
real_path() {
  local dir
  dir="$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" || { printf '%s\n' "$1"; return 0; }
  printf '%s/%s\n' "$dir" "$(basename "$1")"
}

# LOADED (0|1), LOADED_PID and LOADED_PATH (the plist launchd loaded it from),
# from `launchctl print`'s top-level lines (one tab in).
read_label() {
  local info
  LOADED=0
  LOADED_PID=""
  LOADED_PATH=""
  info="$(launchctl print "$GUI_DOMAIN/$LABEL" 2>/dev/null)" || return 0
  LOADED=1
  LOADED_PID="$(printf '%s\n' "$info" | awk '/^\tpid = [0-9]+[ \t]*$/ { print $3; exit }')"
  LOADED_PATH="$(printf '%s\n' "$info" | awk '/^\tpath = / { sub(/^\tpath = /, ""); print; exit }')"
}

# Is the label loaded from a plist other than $PLIST?
loaded_elsewhere() {
  [[ "$LOADED" == 1 && -n "$LOADED_PATH" && "$(real_path "$LOADED_PATH")" != "$(real_path "$PLIST")" ]]
}

marker_of() {
  /usr/libexec/PlistBuddy -c "Print :$GENERATOR_MARKER_KEY" "$1" 2>/dev/null || true
}

# GET /api/config on 127.0.0.1:$PORT (server.sh status's read, with the state
# dir's API token header): ANSWERED (0|1), BOOT_ID ("?" for an answer that
# is not the app's JSON) and CURL_RC, curl's exit when it got no answer. Only
# 7 (connection refused) means nothing listens: a timeout (28), an HTTP error
# (22) or a reset means something holds the port.
read_config() {
  local body auth="$STATE_DIR/api-token.header"
  ANSWERED=0
  BOOT_ID=""
  CURL_RC=0
  # The state dir's API token header file (api-token.js) as -H @<file>, so the
  # token never enters argv; @/dev/null before the server first writes it.
  [[ -r "$auth" ]] || auth=/dev/null
  body="$(curl -fsS --noproxy '*' --max-time 2 -H "@$auth" "http://127.0.0.1:$PORT/api/config" 2>/dev/null)" || { CURL_RC=$?; return 0; }
  ANSWERED=1
  BOOT_ID="$(printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{let id="";try{id=JSON.parse(s).bootId}catch{}console.log(typeof id==="string"&&id?id:"?")})')"
}

# Waits up to $2 s for /api/config to answer with a bootId other than $1, then
# requires that answer to be this label's job: STATE_DIR's lock live, naming
# that bootId, held by the pid launchd runs for the label (LOADED_PID after
# it). Whatever else answers the port (a server that took it, a slow one the
# pre-check missed) fails at once, never passes. VERIFY_ERR says why.
wait_own_boot() {
  local old="$1" deadline=$(( $(date +%s) + $2 )) lock_out
  VERIFY_ERR=""
  while :; do
    read_config
    if [[ "$ANSWERED" == 1 && "$BOOT_ID" != "?" && "$BOOT_ID" != "$old" ]]; then break; fi
    if (( $(date +%s) >= deadline )); then
      VERIFY_ERR="no new bootId on http://127.0.0.1:$PORT/api/config within $2 s"
      return 1
    fi
    sleep 0.5
  done
  read_label
  lock_out="$(node "$ROOT_DIR/scripts/service-env.mjs" --lock "$STATE_DIR" "$ROOT_DIR")" || { VERIFY_ERR="could not read the lock in $STATE_DIR"; return 1; }
  eval "$lock_out"
  if [[ -n "$LOADED_PID" && "$LOCK_STATE" == live && "$LOCK_PID" == "$LOADED_PID" && "$LOCK_BOOT_ID" == "$BOOT_ID" ]]; then return 0; fi
  VERIFY_ERR="port $PORT answers with bootId $BOOT_ID, not as label $LABEL's job (the label's pid ${LOADED_PID:-none}; the lock in $STATE_DIR: $LOCK_STATE${LOCK_PID:+, pid $LOCK_PID}${LOCK_BOOT_ID:+, bootId $LOCK_BOOT_ID})"
  return 1
}

# Polls `launchctl print` until it fails (launchd let go of the label), up to $1 s.
wait_label_gone() {
  local deadline=$(( $(date +%s) + $1 ))
  while launchctl print "$GUI_DOMAIN/$LABEL" >/dev/null 2>&1; do
    (( $(date +%s) < deadline )) || return 1
    sleep 0.2
  done
}

# Bootout, then wait until gone (30 s): bootout can return before launchd has
# torn the old job down, and a bootstrap then fails with "5: Input/output
# error". Its own exit status is not the verdict; the poll is.
bootout_and_wait() {
  launchctl bootout "$GUI_DOMAIN/$LABEL" >&2 || true
  wait_label_gone 30
}

# `launchctl bootstrap`, retried 3 times (1, 2, 4 s apart). A failed attempt
# that loaded the plist anyway counts.
bootstrap_with_retries() {
  local attempt=1 delay out
  for delay in 1 2 4 0; do
    if out="$(launchctl bootstrap "$GUI_DOMAIN" "$PLIST" 2>&1)"; then return 0; fi
    read_label
    if [[ "$LOADED" == 1 ]] && ! loaded_elsewhere; then return 0; fi
    echo "launchctl bootstrap, attempt $attempt of 4: ${out:-failed}" >&2
    if [[ "$delay" == 0 ]]; then return 1; fi
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

recovery_line() {
  echo "If launchd label $LABEL is not loaded now (launchctl print $GUI_DOMAIN/$LABEL fails), load it again with:" >&2
  echo "  launchctl bootstrap gui/\$(id -u) \"$PLIST\"" >&2
}

# --- install -------------------------------------------------------------------
install_service() {
  local node_bin plan marker lint old_boot="" lock_out

  # The node on PATH; service-env swaps one in a versioned dir (Homebrew's
  # Cellar, a version manager's) for a stable link to it, or warns (NODE).
  node_bin="$(command -v node || true)"
  [[ -n "$node_bin" ]] || { echo "No node on PATH; install Node.js first. Nothing installed." >&2; exit 1; }
  [[ "$node_bin" == /* ]] || node_bin="$(real_path "$node_bin")"

  # The request as NUL-terminated records on stdin (service-env.mjs --install).
  install_records() {
    printf '%s\0' "node=$node_bin" "keepalive=$KEEPALIVE"
    if (( HAVE_LABEL )); then printf '%s\0' "label=$LABEL_OPT"; fi
    if [[ -n "$PORT_OPT" ]]; then printf '%s\0' "port=$PORT_OPT"; fi
    if (( HAVE_STATE_DIR )); then printf '%s\0' "state-dir=$STATE_DIR_OPT"; fi
    # This shell's LANG: a UTF-8 one becomes the plist's SCRIPTORIUM_TERMINAL_LOCALE.
    if [[ -n "${LANG:-}" ]]; then printf '%s\0' "lang=$LANG"; fi
    local pair
    for pair in ${ENV_PAIRS[@]+"${ENV_PAIRS[@]}"}; do printf '%s\0' "env=$pair"; done
    if [[ -n "$1" ]]; then printf '%s\0' "out=$1"; fi
  }
  # LABEL PLIST ROOT_DIR STATE_DIR LOG_DIR PORT ERR_LOG NODE.
  plan="$(install_records "" | node "$ROOT_DIR/scripts/service-env.mjs" --install)" || { echo "Nothing installed." >&2; exit 1; }
  eval "$plan"
  check_label
  node_bin="${NODE:?}"

  # What is there already: the plist file, the loaded label, the state dir's
  # lock, the port.
  if [[ -e "$PLIST" || -L "$PLIST" ]]; then
    marker="$(marker_of "$PLIST")"
    if [[ -z "$marker" ]] && (( ! FORCE )); then
      echo "$PLIST exists and scripts/service.sh did not write it (no $GENERATOR_MARKER_KEY key); not replacing it." >&2
      echo "Apply edits to it with scripts/service.sh reload, or pass --force to replace it." >&2
      exit 1
    fi
  fi
  read_label
  if loaded_elsewhere && (( ! FORCE )); then
    echo "launchd label $LABEL is loaded from $LOADED_PATH, not $PLIST; not installing over it (--force replaces it)." >&2
    exit 1
  fi
  lock_out="$(node "$ROOT_DIR/scripts/service-env.mjs" --lock "$STATE_DIR" "$ROOT_DIR")" || { echo "Could not read the lock in $STATE_DIR; nothing installed." >&2; exit 1; }
  eval "$lock_out"
  if [[ "$LOCK_STATE" == live && "$LOCK_PID" != "$LOADED_PID" ]]; then
    echo "State dir $STATE_DIR is in use by pid $LOCK_PID (port ${LOCK_PORT:-?}, mode ${LOCK_MODE:-?}, root ${LOCK_ROOT:-?}), not label $LABEL's job;" >&2
    echo "stop it first (scripts/server.sh stop) or pick another --state-dir. Nothing installed." >&2
    exit 1
  fi
  read_config
  if [[ "$ANSWERED" == 1 ]]; then
    # Only this label's own job may answer: it holds the lock with this bootId.
    if [[ -z "$LOADED_PID" || "$LOCK_STATE" != live || "$LOCK_PID" != "$LOADED_PID" || "$LOCK_BOOT_ID" != "$BOOT_ID" ]]; then
      echo "Port $PORT already answers /api/config (bootId $BOOT_ID), and not as label $LABEL's job; pick another --port. Nothing installed." >&2
      exit 1
    fi
    old_boot="$BOOT_ID"
  elif [[ "$CURL_RC" != 7 ]]; then
    # No answer, yet not refused: a slow or foreign server holds the port (a
    # new job would die on it, crash-looping under KeepAlive).
    echo "Port $PORT is in use: no /api/config answer within 2 s, but not refused either (curl exit $CURL_RC); pick another --port" >&2
    echo "(a hung job of label $LABEL itself: scripts/service.sh uninstall --label $LABEL first). Nothing installed." >&2
    exit 1
  fi

  # The plist, written beside its final name and checked before it replaces
  # anything: a preflight refusal leaves no plist launchd would load at login.
  mkdir -p "$(dirname "$PLIST")"
  TMP_PLIST="$(mktemp "$(dirname "$PLIST")/.$LABEL.plist.XXXXXX")"
  trap 'rm -f "$TMP_PLIST"' EXIT
  install_records "$TMP_PLIST" | node "$ROOT_DIR/scripts/service-env.mjs" --install >/dev/null || { echo "Nothing installed." >&2; exit 1; }
  chmod 600 "$TMP_PLIST"
  if ! lint="$(plutil -lint "$TMP_PLIST" 2>&1)"; then
    echo "The rendered plist does not lint: $lint. Nothing installed." >&2
    exit 1
  fi
  run_restart_preflight "$TMP_PLIST" || { echo "Nothing installed." >&2; exit 1; }
  mv -f "$TMP_PLIST" "$PLIST"
  trap - EXIT
  # launchd opens the log files but never creates their directory.
  mkdir -p -m 700 "$STATE_DIR" "$LOG_DIR"

  if [[ "$LOADED" == 1 ]]; then
    echo "Booting out the loaded $LABEL first."
    if ! bootout_and_wait; then
      echo "launchd still has $LABEL after 30 s; the new plist is in place." >&2
      recovery_line
      exit 1
    fi
  fi
  if ! bootstrap_with_retries; then
    recovery_line
    exit 1
  fi
  if ! wait_own_boot "$old_boot" 20; then
    echo "Loaded $LABEL, but $VERIFY_ERR; see $ERR_LOG (scripts/service.sh uninstall --label $LABEL removes it)." >&2
    recovery_line
    exit 1
  fi
  echo "Installed launchd label $LABEL ($PLIST): http://localhost:$PORT"
  echo "State dir: $STATE_DIR (logs: $LOG_DIR)"
}

# --- uninstall -----------------------------------------------------------------
uninstall_service() {
  local marker workdir worktrees daemons count=0
  load_service_env
  # Never a bootout without this label's own plist: no plist, no uninstall.
  if [[ ! -f "$PLIST" ]]; then
    echo "No plist at $PLIST; not booting $LABEL out (uninstall acts only on a label installed there)." >&2
    exit 1
  fi
  marker="$(marker_of "$PLIST")"
  if [[ -z "$marker" ]] && (( ! FORCE )); then
    echo "$PLIST was not written by scripts/service.sh (no $GENERATOR_MARKER_KEY key); not uninstalling it (--force does)." >&2
    exit 1
  fi
  read_label
  if loaded_elsewhere; then
    echo "launchd label $LABEL is loaded from $LOADED_PATH, not $PLIST; not booting it out." >&2
    exit 1
  fi
  # What the plist says, before it goes: the request worktrees root (config.js's
  # default: <checkout dir name>-worktrees beside the checkout).
  workdir="${PLIST_WORKDIR:-$ROOT_DIR}"
  worktrees="$(/usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:SCRIPTORIUM_WORKTREES_ROOT' "$PLIST" 2>/dev/null ||
    /usr/libexec/PlistBuddy -c 'Print :EnvironmentVariables:REPORT_VIEWER_WORKTREES_ROOT' "$PLIST" 2>/dev/null ||
    printf '%s/%s-worktrees' "$(dirname "$workdir")" "$(basename "$workdir")")"

  if [[ "$LOADED" == 1 ]]; then
    if ! bootout_and_wait; then
      echo "launchd still has $LABEL after 30 s; its plist is kept, so uninstall can run again." >&2
      exit 1
    fi
    echo "Booted out launchd label $LABEL."
  else
    echo "launchd label $LABEL was not loaded."
  fi
  rm -f "$PLIST"
  echo "Removed $PLIST."

  echo "Left in place:"
  echo "  state dir:  $STATE_DIR (workspaces, transcripts, settings; delete it yourself when done)"
  if daemons="$(node "$ROOT_DIR/scripts/service-env.mjs" --daemons "$STATE_DIR")"; then
    [[ -z "$daemons" ]] || count="$(printf '%s\n' "$daemons" | awk 'NF { n++ } END { print n + 0 }')"
    if [[ "$count" -gt 0 ]]; then
      echo "  terminals:  $count ptyhost daemon(s) still run; end them with"
      echo "              SCRIPTORIUM_STATE_DIR=\"$STATE_DIR\" scripts/server.sh stop --all"
    else
      echo "  terminals:  none running"
    fi
  fi
  echo "  worktrees:  $worktrees (request worktrees, if any)"
  echo "  Cursor CLI hooks (only if SCRIPTORIUM_CURSOR_HOOKS was on): npm run agents:uninstall-hooks"
}

# --- reload --------------------------------------------------------------------
# Never writes the plist. A failure from the bootout on may leave the label
# unloaded: every failure ends with the line that loads it back.
RELOAD_BOOTED_OUT=0
fail_reload() {
  echo "reload failed: $1" >&2
  if [[ "$RELOAD_BOOTED_OUT" == 0 ]]; then echo "$LABEL was not booted out." >&2; fi
  recovery_line
  exit 1
}

reload_service() {
  local lint old_pid old_boot
  load_service_env
  if [[ ! -f "$PLIST" ]]; then
    echo "No plist at $PLIST; nothing to reload (scripts/service.sh install writes one)." >&2
    exit 1
  fi
  lint="$(plutil -lint "$PLIST" 2>&1)" || fail_reload "the plist does not lint: $lint"
  run_restart_preflight "$PLIST" || fail_reload "the preflight refused the code the plist runs"
  read_label
  if loaded_elsewhere; then
    echo "launchd label $LABEL is loaded from $LOADED_PATH, not $PLIST; not reloading." >&2
    exit 1
  fi
  old_pid="$LOADED_PID"
  read_config
  old_boot=""
  if [[ "$ANSWERED" == 1 ]]; then old_boot="$BOOT_ID"; fi
  if [[ "$LOADED" == 1 ]]; then
    RELOAD_BOOTED_OUT=1
    bootout_and_wait || fail_reload "launchd still has $LABEL 30 s after its bootout"
  else
    echo "launchd label $LABEL is not loaded; loading it."
  fi
  bootstrap_with_retries || fail_reload "launchctl bootstrap failed 4 times"
  wait_own_boot "$old_boot" 20 || fail_reload "loaded, but $VERIFY_ERR (see the plist's StandardErrorPath)"
  echo "Reloaded launchd label $LABEL: pid ${old_pid:-none} -> ${LOADED_PID:-?}, bootId ${old_boot:-none} -> $BOOT_ID; http://localhost:$PORT"
}

# --- logs ----------------------------------------------------------------------
logs_service() {
  local err
  load_service_env
  [[ -f "$PLIST" ]] || { echo "No plist at $PLIST." >&2; exit 1; }
  err="$(/usr/libexec/PlistBuddy -c 'Print :StandardErrorPath' "$PLIST" 2>/dev/null || true)"
  [[ -n "$err" ]] || { echo "$PLIST names no StandardErrorPath." >&2; exit 1; }
  [[ "$err" == /* ]] || err="${PLIST_WORKDIR:-/}/$err"
  [[ -f "$err" ]] || { echo "No log yet at $err." >&2; exit 1; }
  if (( FOLLOW )); then exec tail -n "$LINES_OPT" -F "$err"; fi
  exec tail -n "$LINES_OPT" "$err"
}

case "$COMMAND" in
  install) install_service ;;
  uninstall) uninstall_service ;;
  reload) reload_service ;;
  logs) logs_service ;;
esac
