#!/usr/bin/env bash
# scripts/ci-quickstart.sh: README.md's quick start on a clean machine (phase 1
# increment 1.15d; ci.yml's `quickstart` job; docs/agents/process-hygiene.md "CI").
#
# What it proves: a stranger who runs the quick-start block (between the README's
# `<!-- quickstart:begin -->` and `<!-- quickstart:end -->`) gets a primary server
# whose state lands outside the checkout, in the default per-user state dir
# (macOS "$HOME/Library/Application Support/scriptorium", a path with a space),
# and can open a workspace and a terminal in it. In order:
#   1. The plan. Each line of the block is known or the run fails (exit 1)
#      before anything runs: `git clone ...` and `cd <dir>` are skipped (the job
#      has checked the tree out), `npm ci` and `npm run doctor` run verbatim,
#      `npm start` runs in the background and must come last; blank lines and
#      the fence are ignored. A README change that adds, drops or rewords a
#      command fails here (and in probe-runner, through `--plan`) until this
#      script learns it, so the block is never silently half-tested.
#   2. The boot: GET /api/config answers within 60 s. Every call sends the state
#      dir's api-token.header with `curl -H @file` (the per-boot token never
#      reaches an argv or a log); curl sends no Origin or Sec-Fetch-*, which the
#      trust wall passes.
#   3. The checks: instance.mode is primary (in CI inferred, as a stranger's
#      is: MODE unset, a clone, not a linked worktree); the boot line names the
#      default state dir; server.lock is there, held by a live `node server.js`
#      on PORT; no .logs in the checkout; /api/config's workspaces root is
#      <state>/workspaces, its reports root unset and its default dir HOME (no
#      default names an owner's path); a workspace (POST
#      /api/workspaces/create) lands under <state>/workspaces; a plain-shell
#      terminal in its home (POST /api/terminals) is listed alive by GET
#      /api/terminals, runs there and is the workspace's item; `git status
#      --porcelain --ignored` lists nothing but node_modules/ and .viewer-bin/.
#   4. The stop: one SIGTERM to the lock's pid; the server drains (its
#      `[shutdown] exit=` line), exits within 30 s and releases its lock; its
#      terminals end (`pkill -f` of the full state path, anchored at an argv
#      boundary and never a bare pattern, must find at least the one daemon
#      step 3 started, then their shells must be gone too); HOME gained no
#      top-level entry but Library and dot-entries (tools' own: .npm, .local;
#      an app default such as ~/<company> would be a plain name); the checkout
#      is checked again. Not a Ctrl-C: under `npm start` that reaches node
#      twice (the terminal's SIGINT and npm's forward of it), and server.js
#      takes each signal once (process.once), so the second one ends it
#      mid-drain, lock left behind.
# A failure prints one `ci-quickstart: FAIL ...` line and the server log's tail
# and exits 1. The EXIT trap tears down on every path, a failure's included.
# Logs (npm-start.log, config.json, resp.json) go to $RUNNER_TEMP/quickstart in
# CI (ci.yml uploads it as the `quickstart` artifact on failure), else to a
# mktemp dir in TMPDIR; the first line says which.
#
# The guard (exit 2, before anything is installed or started):
#   - HOME must be an existing absolute directory other than / (HOME=/ would
#     make the state dir "/Library/...", a suffix of every account's);
#   - outside CI (CI=true), HOME must not be this account's home as the user
#     database records it (dscl, else getent; both ignore $HOME), compared as
#     the same directory (`-ef`: another case or a /System/Volumes/Data spelling
#     is the same one), so a stray local run never starts a primary server in,
#     or kills daemons under, a real "~/Library/Application Support/scriptorium";
#   - our env names: in CI none, nor PORT (the job boots exactly as the
#     README's `npm start` does); outside CI only SCRIPTORIUM_MODE and
#     SCRIPTORIUM_LEAK_SWEEP (either prefix), so no env-files, bin-dir,
#     state-dir, upstream or wire name aims the server at another install;
#   - PORT (default 3777) must not answer;
#   - the default state dir must not exist yet (a fresh install; it is also the
#     teardown's pkill pattern);
#   - the checkout is a fresh clone: `.git` a directory (a linked worktree
#     keeps its state in .logs), no .env.local or .env, no node_modules,
#     .viewer-bin, .logs or .dev-state (an installed checkout may be serving:
#     `npm ci` would replace the node_modules under it), and `git status
#     --porcelain --ignored` empty.
#
# `scripts/ci-quickstart.sh --plan [<readme>]` only prints the plan (step 1) of
# README.md (or <readme>), one `skip|run|start <line>` per line; it exits 1 on an
# unknown line, starts nothing and needs no guard.
#
# Local dry run (never in a checkout a live server runs): a `git archive` copy
# made a one-commit repo (the published tree's shape: plugins-index regenerated
# without the export-ignored plugin), a throwaway HOME, a free port, and `env -i`
# (a shell inside a Scriptorium terminal exports its wire names, which the guard
# refuses, and agent config dirs, which the copy's server would read). The
# script's `npm ci` gives the copy its own node_modules. PORT: :3777 is your own
# server. MODE=primary pins what the copy (a clone) would infer anyway.
# LEAK_SWEEP=0: a primary sweeps every ptyhost daemon on the machine.
#   S=$(mktemp -d)/qs; mkdir -p "$S/tree" "$S/qs-home" "$S/tmp"
#   git archive HEAD | tar -x -C "$S/tree"; cd "$S/tree"
#   node scripts/plugins-index.mjs --write && git init -q -b main && git add -A
#   git -c user.name="Quick Start" -c user.email=qs@example.invalid commit -qm tree
#   env -i PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin \
#     USER="$USER" LOGNAME="$LOGNAME" SHELL=/bin/zsh LANG=en_US.UTF-8 \
#     HOME="$S/qs-home" TMPDIR="$S/tmp" PORT=<free port> \
#     SCRIPTORIUM_MODE=primary SCRIPTORIUM_LEAK_SWEEP=0 scripts/ci-quickstart.sh
#   pkill -f "$S"; pgrep -f "$S"    # prints nothing
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
ME="ci-quickstart"
BOOT_TIMEOUT_S=60
STOP_TIMEOUT_S=30

note() { printf '%s: %s\n' "$ME" "$*"; }
refuse() {
  printf '%s: refusing to run: %s\n' "$ME" "$*" >&2
  exit 2
}
fail() {
  printf '%s: FAIL %s\n' "$ME" "$*" >&2
  exit 1
}

# --- 1. The plan --------------------------------------------------------------
# PLAN holds one `skip|run|start<TAB><line>` row per command line, in README order.
TAB=$'\t'
PLAN=""
read_plan() {
  local readme=$1 begin end block line kind seen_ci=0 seen_doctor=0 seen_start=0
  [ -f "$readme" ] || fail "no $readme"
  begin=$(grep -c -x '<!-- quickstart:begin -->' "$readme" || true)
  end=$(grep -c -x '<!-- quickstart:end -->' "$readme" || true)
  if [ "$begin" != 1 ] || [ "$end" != 1 ]; then
    fail "$readme needs exactly one <!-- quickstart:begin --> and one <!-- quickstart:end --> line (found $begin and $end)"
  fi
  block=$(awk '/^<!-- quickstart:begin -->$/ { on = 1; next } /^<!-- quickstart:end -->$/ { on = 0 } on' "$readme")
  [ -n "$block" ] || fail "the quick-start block in $readme is empty, or its end marker comes first"
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case "$line" in
      "" | '```'*) continue ;;
    esac
    [ "$seen_start" = 0 ] || fail "the quick start has '$line' after npm start. Teach $0 to run it"
    # A skipped line may hide no second command; a run line is an exact match.
    case "$line" in
      "git clone "*) case "$line" in *[\;\&\|\`\$\(\)]*) kind="" ;; *) kind=skip ;; esac ;;
      "cd "*) case "${line#cd }" in "" | *[!A-Za-z0-9._/~-]*) kind="" ;; *) kind=skip ;; esac ;;
      "npm ci") kind=run seen_ci=$((seen_ci + 1)) ;;
      "npm run doctor") kind=run seen_doctor=$((seen_doctor + 1)) ;;
      "npm start") kind=start seen_start=1 ;;
      *) kind="" ;;
    esac
    [ -n "$kind" ] || fail "the quick start has a line this script does not know: '$line'. Teach $0 to run it (or to skip it, with the reason) in the same change"
    PLAN="$PLAN$kind$TAB$line"$'\n'
  done <<<"$block"
  if [ "$seen_ci" != 1 ] || [ "$seen_doctor" != 1 ] || [ "$seen_start" != 1 ]; then
    fail "the quick start must run npm ci, npm run doctor and npm start once each (found $seen_ci, $seen_doctor, $seen_start)"
  fi
}

usage() {
  echo "usage: $0 [--plan [<readme>]]" >&2
  exit 2
}
if [ "${1:-}" = "--plan" ]; then
  [ "$#" -le 2 ] || usage
  read_plan "${2:-README.md}"
  printf '%s' "$PLAN" | tr '\t' ' '
  exit 0
fi
[ "$#" = 0 ] || usage

# --- The guard ----------------------------------------------------------------
# HOME without its trailing slashes; HOME=/ (or one -ef it) is refused: its
# state dir "/Library/Application Support/scriptorium" ends every account's.
HOME_DIR="${HOME:-}"
while [ "${HOME_DIR%/}" != "$HOME_DIR" ]; do HOME_DIR="${HOME_DIR%/}"; done
if [ -z "$HOME_DIR" ] || [ "${HOME_DIR#/}" = "$HOME_DIR" ] || [ ! -d "$HOME_DIR" ] || [ "$HOME_DIR" -ef / ]; then
  refuse "HOME must name an existing absolute directory other than / (HOME is '${HOME:-}')"
fi
canonical_dir() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s' "$1"; }
account_home() {
  local user
  user=$(id -un)
  if command -v dscl >/dev/null 2>&1; then
    dscl . -read "/Users/$user" NFSHomeDirectory 2>/dev/null | sed -n 's/^NFSHomeDirectory: *//p'
  elif command -v getent >/dev/null 2>&1; then
    getent passwd "$user" | cut -d: -f6
  fi
}
if [ "${CI:-}" != "true" ]; then
  real_home=$(account_home || true)
  [ -n "$real_home" ] || refuse "CI is not true and this account's home cannot be read from the user database (dscl, getent), so HOME cannot be proven a throwaway one"
  # The same directory, not the same string: APFS is case-insensitive and
  # /System/Volumes/Data/Users/<user> is /Users/<user>; pwd -P maps neither.
  if [ "$HOME_DIR" -ef "$real_home" ] || [ "$(canonical_dir "$real_home")" = "$(canonical_dir "$HOME_DIR")" ]; then
    refuse "CI is not true and HOME is this account's real home ($real_home, spelt $HOME). Outside CI run it only under a throwaway HOME (the dry run in this script's header): it starts a primary server in HOME's default state dir and kills every process naming that dir"
  fi
fi
# Our env names (either prefix). config.js honours ENV_FILES, BIN_DIR_OVERRIDE,
# STATE_DIR, WORKTREES_ROOT... in any mode, and a primary with another
# install's env files would open its Slack socket.
names=$(compgen -e 2>/dev/null || env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p')
ours=$(printf '%s\n' "$names" | grep -E '^(SCRIPTORIUM|REPORT_VIEWER)_' | LC_ALL=C sort -u | tr '\n' ' ' || true)
ours=${ours% }
if [ "${CI:-}" = "true" ]; then
  [ -z "$ours" ] || refuse "CI=true and $ours set: the job boots with none of our env names, as a stranger's npm start does (SCRIPTORIUM_MODE inferred)"
  [ -z "${PORT+set}" ] || refuse "CI=true and PORT is set ($PORT): the job boots as the README's npm start does, on 3777 with SCRIPTORIUM_MODE inferred"
else
  extra=""
  for n in $ours; do
    case "$n" in
      SCRIPTORIUM_MODE | REPORT_VIEWER_MODE | SCRIPTORIUM_LEAK_SWEEP | REPORT_VIEWER_LEAK_SWEEP) ;;
      *) extra="$extra $n" ;;
    esac
  done
  [ -z "$extra" ] || refuse "${extra# } set: outside CI only SCRIPTORIUM_MODE and SCRIPTORIUM_LEAK_SWEEP may be (either prefix). Run it under env -i (the dry run in this script's header): an env-files, bin-dir, state-dir, upstream or wire name aims the server at another install"
  # The agent CLIs' own dir names (config/schema.js passTo tool rows): set,
  # they would point the copy's server and its shells at the real agent dirs.
  agent_dirs=""
  for n in CLAUDE_CONFIG_DIR CLAUDE_SECURESTORAGE_CONFIG_DIR CODEX_HOME CODEX_SQLITE_HOME; do
    [ -z "${!n+set}" ] || agent_dirs="$agent_dirs $n"
  done
  [ -z "$agent_dirs" ] || refuse "${agent_dirs# } set: outside CI the agent CLIs' dirs must come from the throwaway HOME. Run it under env -i (the dry run in this script's header)"
fi
port="${PORT:-3777}"
case "$port" in "" | *[!0-9]*) refuse "PORT must be a number" ;; esac
if (: <>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
  refuse "port $port already answers on 127.0.0.1 (another server; set PORT to a free one)"
fi
case "$(uname -s)" in
  Darwin) STATE="$HOME_DIR/Library/Application Support/scriptorium" ;;
  *) refuse "the quick-start checks are macOS-only (the default state dir is checked at its macOS path)" ;;
esac
[ ! -e "$STATE" ] || refuse "$STATE already exists: the quick start is a fresh install (remove it, or use another HOME)"
[ -d .git ] || refuse "$ROOT_DIR is not a clone (.git is not a directory: a linked worktree keeps its state in .logs)"
for f in .env.local .env; do
  if [ -e "$f" ] || [ -L "$f" ]; then refuse "$f exists: a fresh clone has none, and every server started here would read it"; fi
done
# An installed checkout may be serving: npm ci would replace the node_modules
# under it, and a primary started here re-renders its .viewer-bin.
for d in node_modules .viewer-bin .logs .dev-state; do
  if [ -e "$d" ] || [ -L "$d" ]; then refuse "$d exists: the quick start needs a fresh clone, never one that was installed or ran a server (npm ci here would replace the node_modules under a server running from it)"; fi
done
listing=$(git status --porcelain --ignored)
[ -z "$listing" ] || refuse "the checkout is not a fresh clone: git status --porcelain --ignored lists $(printf '%s\n' "$listing" | head -n 5 | tr '\n' ' ')"
read_plan README.md
# HOME's top-level entries now, sorted (step 4 compares).
home_entries() { (cd "$HOME_DIR/" && LC_ALL=C ls -A) | LC_ALL=C sort; }
HOME_BEFORE=$(home_entries)

# --- Teardown (every exit) ----------------------------------------------------
# json <file> <dotted.path>: that value ("" when absent; objects as JSON).
JSON_GET='let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{let v=JSON.parse(s);for(const k of process.argv[1].split("."))v=v==null?undefined:v[k];process.stdout.write(v==null?"":typeof v==="object"?JSON.stringify(v):String(v))})'
json() { node -e "$JSON_GET" "$2" <"$1"; }
if [ -n "${RUNNER_TEMP:-}" ]; then
  WORK="$RUNNER_TEMP/quickstart"
  mkdir -p "$WORK"
else
  WORK=$(mktemp -d "${TMPDIR:-/tmp}/ci-quickstart.XXXXXX")
fi
LOG="$WORK/npm-start.log"
HEADER="$STATE/api-token.header"
BASE="http://127.0.0.1:$port"
# state_pattern <dir>: the extended regex pkill/pgrep -f match <dir> with: its
# metacharacters escaped, anchored at an argv boundary on both sides (the
# argv's start, a space or `=` before it; `/`, a space or the end after it), so
# it matches `--transcript <dir>/...` but never <another home><dir>/... nor a
# sibling <dir>-old.
state_pattern() {
  # shellcheck disable=SC2016 # the $ is one of the characters escaped, not an expansion
  printf '(^|[ =])%s(/| |$)' "$(printf '%s' "$1" | sed 's/[.[*^$()+?{}|\\]/\\&/g')"
}
STATE_RE=$(state_pattern "$STATE")
# Never a pattern that matches more than this state dir's daemons (an empty
# one matches every process): it must match one daemon argv, and none of a
# sibling's, another home's or a bare shell's.
if ! printf '%s\n' "node ptyhost.js --transcript $STATE/transcripts/t" | grep -E -q -- "$STATE_RE" ||
  printf '%s\n' "node ptyhost.js --transcript $STATE-old/t" "node ptyhost.js --transcript /elsewhere$STATE/t" zsh | grep -E -q -- "$STATE_RE"; then
  refuse "the pkill pattern for $STATE ($STATE_RE) does not match exactly its own daemons"
fi
NPM_PID=""
SERVER_PID=""
STOPPED=0

# ours <pid>: a running `node ... server.js` in npm start's process group (set
# -m made NPM_PID its leader), so never the live server, a probe's or another
# run's, nor a recycled pid.
ours() {
  local pid=${1:-0} pgid
  [ -n "$NPM_PID" ] || return 1
  case "$(ps -p "$pid" -o command= 2>/dev/null || true)" in *node*server.js*) ;; *) return 1 ;; esac
  pgid=$(ps -p "$pid" -o pgid= 2>/dev/null | tr -d ' ' || true)
  [ "$pgid" = "$NPM_PID" ]
}

# The server: one SIGTERM to the lock's pid (read here when a check failed
# before reading it; with no lock yet, to npm start's process group), then up to
# STOP_TIMEOUT_S for it to exit; SIGKILL to the group after. npm exits once its
# script has. Returns 1 when it had to be killed.
stop_server() {
  local pid deadline
  [ -n "$NPM_PID" ] || return 0
  if [ -z "$SERVER_PID" ] && [ -f "$STATE/server.lock" ]; then
    pid=$(json "$STATE/server.lock" pid 2>/dev/null || true)
    if ours "$pid"; then SERVER_PID=$pid; fi
  fi
  pid=${SERVER_PID:-$NPM_PID}
  if [ -n "$SERVER_PID" ]; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
  else
    kill -TERM -- "-$NPM_PID" 2>/dev/null || true
  fi
  deadline=$((SECONDS + STOP_TIMEOUT_S))
  while kill -0 "$pid" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do sleep 0.2; done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL -- "-$NPM_PID" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
    wait "$NPM_PID" 2>/dev/null || true
    return 1
  fi
  deadline=$((SECONDS + 5))
  while kill -0 "$NPM_PID" 2>/dev/null && [ "$SECONDS" -lt "$deadline" ]; do sleep 0.2; done
  kill -KILL -- "-$NPM_PID" 2>/dev/null || true
  wait "$NPM_PID" 2>/dev/null || true
  return 0
}

# end_terminals [<min daemons>]: each ptyhost daemon names the state dir in
# its argv (--sock, --transcript, --cwd); its shell is a bare `zsh`, so it is
# found as the daemon's child. pkill -f of STATE_RE ends the daemons, which
# hangs their shells up; anything still there after 10 s is killed. Returns 1
# (the reason in END_ERR) when something had to be killed or survived, or when
# fewer than <min> daemons matched: after step 3 opened a terminal, 0 means the
# pattern no longer finds a daemon, which a pass must never hide.
ENDED=""
END_ERR=""
end_terminals() {
  local min=${1:-0} daemons count shells="" pid deadline left
  END_ERR=""
  daemons=$(pgrep -f "$STATE_RE" || true)
  for pid in $daemons; do shells="$shells $(pgrep -P "$pid" || true)"; done
  count=$(printf '%s' "$daemons" | wc -w | tr -d ' ')
  ENDED="$count daemon(s), $(printf '%s' "$shells" | wc -w | tr -d ' ') shell(s)"
  if [ "$count" -lt "$min" ]; then
    END_ERR="pgrep -f of the state dir found $count daemon(s), not the $min this run's terminal must have: STATE_RE ($STATE_RE) no longer matches a ptyhost argv, so pkill would end nothing"
  fi
  pkill -f "$STATE_RE" 2>/dev/null || true
  deadline=$((SECONDS + 10))
  while :; do
    left=$(pgrep -f "$STATE_RE" || true)
    for pid in $shells; do kill -0 "$pid" 2>/dev/null && left="$left $pid"; done
    left=$(printf '%s' "$left" | tr -s ' \n' ' ' | sed 's/^ //;s/ $//')
    if [ -z "$left" ]; then
      [ -z "$END_ERR" ] || return 1
      return 0
    fi
    [ "$SECONDS" -lt "$deadline" ] || break
    sleep 0.2
  done
  note "still running 10 s after pkill: $left (killed)" >&2
  END_ERR="a terminal process outlived pkill -f of the state dir 10 s: $left (killed)"
  pkill -KILL -f "$STATE_RE" 2>/dev/null || true
  for pid in $shells; do kill -KILL "$pid" 2>/dev/null || true; done
  return 1
}

# A state dir past the 103-byte socket budget names its sockets through
# /tmp/ptysock-<uid>-<sha256(state dir) first 12 hex> (config.js
# ptyhostSockDir): remove that alias, if this run made one.
remove_sock_alias() {
  local hash alias
  hash=$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0, 12))' "$STATE" 2>/dev/null) || return 0
  alias="/tmp/ptysock-$(id -u)-$hash"
  if [ -L "$alias/ptyhost" ]; then
    rm -f "$alias/ptyhost"
    rmdir "$alias" 2>/dev/null || true
  fi
}

teardown() {
  local rc=$?
  set +e
  trap - EXIT INT TERM
  if [ -n "$NPM_PID" ]; then
    if [ "$STOPPED" = 0 ]; then stop_server; fi
    end_terminals
    remove_sock_alias
  fi
  if [ "$rc" != 0 ] && [ -f "$LOG" ]; then
    printf '%s: the server log (%s), last 100 lines:\n' "$ME" "$LOG" >&2
    tail -n 100 "$LOG" >&2
  fi
  exit "$rc"
}
trap teardown EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- Helpers --------------------------------------------------------------------
# api <method> <route> [<json body>]: the body lands in $WORK/resp.json, the
# status in API_STATUS.
API_STATUS=""
api() {
  local method=$1 route=$2 body=${3:-}
  local args=(-sS --max-time 30 -o "$WORK/resp.json" -w '%{http_code}' -H "@$HEADER" -X "$method")
  if [ -n "$body" ]; then args+=(-H "content-type: application/json" --data-binary "$body"); fi
  API_STATUS=$(curl "${args[@]}" "$BASE$route") || fail "$method $route: curl failed"
}
expect_status() {
  [ "$API_STATUS" = "$1" ] || fail "$2 answered $API_STATUS, not $1: $(head -c 400 "$WORK/resp.json" 2>/dev/null)"
}
check_checkout() {
  local listing extra
  [ ! -e .logs ] || fail "$1: the checkout has .logs (state must live in $STATE)"
  listing=$(git status --porcelain --ignored)
  extra=$(printf '%s\n' "$listing" | sed '/^$/d' | grep -v -x -F -e '!! node_modules/' -e '!! .viewer-bin/' || true)
  [ -z "$extra" ] || fail "$1: git status --porcelain --ignored lists more than node_modules/ and .viewer-bin/:
$extra"
  note "ok: $1: no .logs; git status --porcelain --ignored: $(printf '%s' "$listing" | tr '\n' ' ')"
}

# --- 2. Run the block ------------------------------------------------------------
note "state dir: $STATE; port $port; logs in $WORK"
# The plan on fd 3, so no command can read the rest of it from stdin.
while IFS="$TAB" read -r kind line <&3; do
  [ -n "$kind" ] || continue
  case "$kind" in
    skip) note "skip: $line (the checkout is already here)" ;;
    run)
      note "run: $line"
      case "$line" in
        "npm ci") npm ci </dev/null || fail "npm ci exited $?" ;;
        "npm run doctor") npm run doctor </dev/null || fail "npm run doctor exited $?" ;;
        *) fail "no runner for '$line'" ;;
      esac
      ;;
    start)
      note "start: $line (in the background, its own process group; log $LOG)"
      set -m
      npm start </dev/null >"$LOG" 2>&1 &
      NPM_PID=$!
      set +m
      ;;
  esac
done 3<<<"$PLAN"
[ -n "$NPM_PID" ] || fail "the plan started no server"

deadline=$((SECONDS + BOOT_TIMEOUT_S))
until [ -f "$HEADER" ] && curl -fsS --max-time 5 -o "$WORK/config.json" -H "@$HEADER" "$BASE/api/config" 2>/dev/null; do
  kill -0 "$NPM_PID" 2>/dev/null || fail "npm start exited before /api/config answered"
  [ "$SECONDS" -lt "$deadline" ] || fail "/api/config did not answer within ${BOOT_TIMEOUT_S} s"
  sleep 0.5
done
note "ok: GET /api/config answered (with $HEADER)"

# --- 3. The checks ----------------------------------------------------------------
mode=$(json "$WORK/config.json" instance.mode)
mode_source=$(json "$WORK/config.json" instance.source)
mode_reason=$(json "$WORK/config.json" instance.reason)
[ "$mode" = primary ] || fail "instance.mode is '$mode' ($mode_reason), not primary"
# In CI the guard left MODE and PORT unset, so primary must be config.js's
# inference, the one a stranger's npm start relies on (a clone, not a linked
# worktree: 2.11; a local dry run pins MODE, so only CI proves it).
if [ "${CI:-}" = "true" ]; then
  [ "$mode_source" = inferred ] && [ "$mode_reason" = "SCRIPTORIUM_MODE unset, not a linked git worktree" ] ||
    fail "in CI the mode must be inferred from the checkout (a clone, not a linked worktree), as a stranger's is; /api/config says source '$mode_source' ($mode_reason)"
fi
note "ok: instance.mode primary, source $mode_source ($mode_reason)"
root=$(json "$WORK/config.json" features.workspacesRoot)
[ "$root" = "$STATE/workspaces" ] || fail "the workspaces root is '$root', not $STATE/workspaces"
reports=$(json "$WORK/config.json" features.reportsRoot)
[ -z "$reports" ] || fail "a reports root is set by default: '$reports'"
default_dir=$(json "$WORK/config.json" defaultDir)
[ "$default_dir" = "$HOME_DIR" ] || fail "the default dir is '$default_dir', not HOME ($HOME_DIR)"
note "ok: workspaces root $root, no reports root, default dir HOME"
grep -q -F "[boot] state dir=$STATE (default)" "$LOG" || fail "the log has no '[boot] state dir=$STATE (default)' line"
note "ok: the boot line names the default state dir"

[ -f "$STATE/server.lock" ] || fail "no $STATE/server.lock"
# SERVER_PID only once ps says it is our server: teardown SIGTERMs SERVER_PID
# as is, so a recycled or foreign pid must never reach it.
lock_pid=$(json "$STATE/server.lock" pid)
lock_port=$(json "$STATE/server.lock" port)
command=$(ps -p "${lock_pid:-0}" -o command= 2>/dev/null || true)
ours "$lock_pid" || fail "server.lock's pid $lock_pid is not a running node server.js in npm start's process group ('$command')"
SERVER_PID=$lock_pid
[ "$lock_port" = "$port" ] || fail "server.lock's port is $lock_port, not $port"
note "ok: $STATE/server.lock held by pid $SERVER_PID ($command) on $lock_port"
check_checkout "running"

api POST /api/workspaces/create '{"name":"quickstart"}'
expect_status 200 "POST /api/workspaces/create"
ws_id=$(json "$WORK/resp.json" workspace.id)
ws_dir=$(json "$WORK/resp.json" workspace.dir)
[ -n "$ws_id" ] || fail "POST /api/workspaces/create returned no workspace id"
case "$ws_dir" in
  "$STATE/workspaces/"*) ;;
  *) fail "workspace $ws_id's dir is '$ws_dir', not under $STATE/workspaces" ;;
esac
[ -d "$ws_dir" ] || fail "workspace $ws_id's dir $ws_dir does not exist"
note "ok: workspace $ws_id at $ws_dir"

api POST /api/terminals "{\"workspaceId\":\"$ws_id\",\"terminalTarget\":{\"type\":\"home\"},\"cols\":80,\"rows\":24}"
expect_status 201 "POST /api/terminals"
term_id=$(json "$WORK/resp.json" terminal.id)
term_cwd=$(json "$WORK/resp.json" terminal.cwd)
[ -n "$term_id" ] || fail "POST /api/terminals returned no terminal id"
case "$term_cwd" in
  "$STATE/workspaces/$ws_id") ;;
  *) fail "terminal $term_id runs in '$term_cwd', not the workspace home $STATE/workspaces/$ws_id" ;;
esac
api GET /api/terminals
expect_status 200 "GET /api/terminals"
listed=$(node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{const t=(JSON.parse(s).terminals||[]).find((x)=>x.id===process.argv[1]);process.stdout.write(t?(t.alive?"alive":"exited"):"missing")})' "$term_id" <"$WORK/resp.json")
[ "$listed" = alive ] || fail "GET /api/terminals lists terminal $term_id as $listed"
api GET /api/workspaces
expect_status 200 "GET /api/workspaces"
item=$(node -e 'let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{const w=(JSON.parse(s).workspaces||[]).find((x)=>x.id===process.argv[1]);process.stdout.write(w&&(w.items||[]).some((i)=>i.type==="terminal"&&i.ref&&i.ref.terminalId===process.argv[2])?"yes":"no")})' "$ws_id" "$term_id" <"$WORK/resp.json")
[ "$item" = yes ] || fail "workspace $ws_id has no item for terminal $term_id"
note "ok: terminal $term_id alive in $term_cwd, the workspace's item"
check_checkout "with a workspace and a terminal"

# --- 4. The stop ---------------------------------------------------------------------
STOPPED=1
stop_server || fail "the server (pid $SERVER_PID) was still running ${STOP_TIMEOUT_S} s after SIGTERM (killed)"
[ ! -e "$STATE/server.lock" ] || fail "the server exited but left $STATE/server.lock"
shutdown_line=$(grep -E '^\[shutdown\] exit=' "$LOG" | tail -n 1 || true)
[ -n "$shutdown_line" ] || fail "the server exited without its [shutdown] exit= line"
note "ok: SIGTERM stopped the server, which released its lock (${shutdown_line%% at=*})"
end_terminals 1 || fail "$END_ERR"
remaining=$(pgrep -f "$STATE_RE" || true)
[ -z "$remaining" ] || fail "processes still name $STATE: $remaining"
note "ok: pkill -f of the state dir ended $ENDED; no process names $STATE"
# HOME: no new top-level entry but Library (the state dir's) and dot-entries
# (tools' own: npm's cache, gh's .local/state, codex's .codex/tmp); a plain
# name is an app default writing outside the state dir (an owner's ~/<company>).
added=$(LC_ALL=C comm -13 <(printf '%s\n' "$HOME_BEFORE" | sed '/^$/d') <(home_entries | sed '/^$/d') || true)
plain=$(printf '%s\n' "$added" | sed '/^$/d' | grep -v -x -e Library -e '\..*' | tr '\n' ' ' || true)
[ -z "$plain" ] || fail "HOME ($HOME_DIR) gained ${plain% }: only Library and tools' dot-entries may appear there; a default must stay in $STATE"
note "ok: HOME's new top-level entries: $(printf '%s' "${added:-none}" | tr '\n' ' ') (no plain name)"
check_checkout "after the stop"
note "PASS: the README quick start (state in $STATE)"
