#!/usr/bin/env bash
# scripts/update.sh — `npm run update [-- [--check] [--yes]]` (phase 5
# increment 5.10c): bring this checkout up to its upstream branch, install what
# the new lockfile needs, prove the result loads, and restart the service only
# when this install owns it. Every failure after the merge puts the checkout and
# node_modules back as they were. `scripts/update.sh help` is the contract;
# docs/operations.md "Updating" is the user's account, docs/agents/service.md the
# agent's.
#
# The whole script is functions, run by the last line, which also exits: bash
# has read all of it before step 3 replaces this file, and never reads past
# that line.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

usage() {
  cat <<'EOF'
Usage: npm run update [-- [--check] [--yes]]    (scripts/update.sh [--check] [--yes])

Updates this checkout to its branch's upstream, then restarts the service:
  0. refuses at once when node_modules is a symlink (a worktree sharing another
     checkout's install) or the instance mode is probe without
     SCRIPTORIUM_UPDATE_RESTART set
  1. refuses a dirty tree (a changed, staged or untracked file; ignored ones do
     not count), a detached HEAD, a branch with no upstream, or local commits
     the upstream lacks
  2. git fetch --tags; prints the commits, the CHANGELOG.md sections between
     this version and the target's (and the target's [Unreleased] entries this
     checkout lacks), what step 4 and step 7 would do. --check stops here
     (exit 0). Otherwise it asks on the terminal (/dev/tty, never stdin);
     --yes skips the question, and with no terminal and no --yes it refuses.
  3. git merge --ff-only <the target step 2 showed> (a fetch since then does
     not change what is merged)
  4. only when package-lock.json changed (or there is no node_modules): npm ci;
     else only when Node's module ABI (process.versions.modules of the node the
     service runs) differs from the one node_modules was installed for: npm
     rebuild. First node_modules is copied to
     <state dir>/backups/node_modules.prev/<checkout>-<id>/node_modules (one
     copy per checkout; macOS: an APFS clone, cp -c -R; Linux: hard links,
     cp -al, for npm ci when they can be made, else a full copy, cp -a),
     replacing that checkout's older copy. npm runs with the service's node
     first on PATH.
  5. the restart preflight: <that node> restart-preflight.js <this checkout>
  6. node scripts/state.mjs migrate --dry-run against the state dir: a file it
     would quarantine (or one it cannot read) stops the update
  7. restarts the service only when launchd's job for the label
     (launchctl print gui/<uid>/<label>) runs this checkout's server.js on this
     install's state dir: scripts/service.sh restart. Otherwise it prints
     "restart your server" and exits 0.
A failure after step 3, an interrupt (INT, TERM, or HUP from a closed
terminal) or any other early exit runs git reset --keep <old HEAD> and, when
step 4 ran, moves the node_modules copy back (no reinstall, no network). Once
it starts nothing stops it: further signals are ignored, and it prints only
when it is done (the terminal may be gone). Then it prints the remedy. Exit: 0
updated, up to date or checked; 1 refused, nothing changed; 2 usage; 3 failed
and rolled back; 4 the rollback did not finish (it says what is left to run).

npm keeps an option written before the `--` for itself: `npm run update
--check` arrives as npm_config_check=true and counts as --check; a --yes there
is npm's and is not read (the question is asked).

Probe seams (shell env only, never .env.local): SCRIPTORIUM_UPDATE_NPM replaces
the npm command (ci or rebuild is appended), SCRIPTORIUM_UPDATE_RESTART replaces
scripts/service.sh (restart --label <label> is appended); each is split on
whitespace, never evaluated. The label is SCRIPTORIUM_SERVICE_LABEL (shell or
.env.local); the state dir is the one the label's plist gives this checkout,
else this checkout's own (scripts/update-env.mjs).
EOF
}

CHECK=0
YES=0
WORK=""
OLD=""
TARGET=""
MERGED=0
# Step 4's copy of node_modules: "" (not taken), taken, or absent (there was
# no node_modules to copy). SNAP_DIR is this checkout's dir for it
# (update-env.mjs --env), SNAP the copy.
SNAP_STATE=""
SNAP_DIR=""
SNAP=""
# STARTED: step 3 has begun, so any failure or exit rolls back. DONE: the
# update is complete, so nothing rolls back any more. FAILING:
# fail_after_merge runs (a second signal or the EXIT trap leave it alone).
STARTED=0
DONE=0
FAILING=0
RB_NOTE=""
RB_REPORT=""

say() { printf '%s\n' "$*"; }
warn() { printf 'update: %s\n' "$*" >&2; }

# A refusal before anything changed: exit 1.
refuse() {
  warn "$1"
  echo "Nothing changed." >&2
  exit 1
}

cleanup() {
  if [[ -n "$WORK" ]]; then rm -rf "$WORK"; fi
  WORK=""
}

short() { git -C "$ROOT_DIR" rev-parse --short "$1"; }

# A probe seam's value, either spelling: SCRIPTORIUM_ wins; two different
# values are a usage error. Read with printenv (bash 3.2 has no ${!name:-}).
seam() {
  local canonical legacy
  canonical="$(printenv "SCRIPTORIUM_$1" || true)"
  legacy="$(printenv "REPORT_VIEWER_$1" || true)"
  if [[ -n "$canonical" && -n "$legacy" && "$canonical" != "$legacy" ]]; then
    warn "SCRIPTORIUM_$1 and REPORT_VIEWER_$1 differ; unset one."
    exit 2
  fi
  printf '%s' "${canonical:-$legacy}"
}

# The terminal's answer to a question (scripts/stop.sh's rule): a piped answer
# never confirms, and no terminal is a refusal.
tty_answer() {
  TTY_ANSWER=""
  if ! (: </dev/tty) 2>/dev/null; then
    refuse "no terminal to confirm on (/dev/tty); run it from a terminal, or pass --yes."
  fi
  printf '%s ' "$1" >/dev/tty
  IFS= read -r TTY_ANSWER </dev/tty || TTY_ANSWER=""
}

# --- Rollback (any failure after step 3) ------------------------------------------
# git reset --keep is safe here: step 1 required a clean tree, so the only
# changes are the merge's, and --keep refuses to drop one made since (it is
# then left to the user). node_modules comes back from step 4's copy by rename.
# It prints nothing: RB_NOTE (a success's suffix) and RB_REPORT (each step's
# outcome) are for fail_after_merge to print once everything is back.
rollback() {
  local ok=0 nm="$ROOT_DIR/node_modules"
  RB_NOTE=""
  RB_REPORT=""
  if (( MERGED )); then
    if git -C "$ROOT_DIR" reset --quiet --keep "$OLD"; then
      MERGED=0
      RB_REPORT+="  done: HEAD is back at $(short "$OLD")."$'\n'
    else
      ok=1
      RB_REPORT+="  left: git reset --keep failed (above), so HEAD is still $(short HEAD); once what it names is dealt with, run: git -C \"$ROOT_DIR\" reset --keep $OLD"$'\n'
    fi
  fi
  case "$SNAP_STATE" in
    taken)
      if rm -rf "$nm" && mv "$SNAP" "$nm"; then
        SNAP_STATE=""
        RB_NOTE="; node_modules is back as it was"
        RB_REPORT+="  done: node_modules is back as it was."$'\n'
      else
        ok=1
        RB_REPORT+="  left: node_modules is not back; run: rm -rf \"$nm\" && mv \"$SNAP\" \"$nm\""$'\n'
      fi
      ;;
    absent)
      if rm -rf "$nm"; then
        SNAP_STATE=""
        RB_NOTE="; node_modules is removed again (there was none before)"
        RB_REPORT+="  done: node_modules is removed again (there was none before)."$'\n'
      else
        ok=1
        RB_REPORT+="  left: there was no node_modules before, and the half-made one is still there; run: rm -rf \"$nm\""$'\n'
      fi
      ;;
  esac
  return "$ok"
}

# A failure after step 3: put the checkout back first, then say what happened;
# exit 3, or 4 when the rollback did not finish. Nothing may stop it half way.
# From its first line INT/TERM/HUP are ignored (git, rm and mv inherit that, so
# a second Ctrl-C or a closed terminal cannot kill them), errexit is off, and
# it writes only once the rollback is done: its output may be a hung-up
# terminal (EIO) or a closed pipe (EPIPE; SIGPIPE is ignored too).
fail_after_merge() {
  FAILING=1
  trap '' INT TERM HUP PIPE
  set +e
  local reason="$1" remedy="${2:-}" rc=3
  rollback || rc=4
  warn "$reason"
  if (( rc == 3 )); then
    echo "Rolled back to $(short "$OLD")${RB_NOTE}." >&2
  else
    echo "The rollback did not finish:" >&2
    printf '%s' "$RB_REPORT" >&2
    echo "Run what is left before restarting the server." >&2
  fi
  [[ -z "$remedy" ]] || echo "Remedy: $remedy" >&2
  cleanup
  exit "$rc"
}

# INT, TERM or HUP from step 3 on. One that was pending when fail_after_merge
# began is dropped: it is already rolling back.
# shellcheck disable=SC2329 # run by the INT/TERM/HUP trap set at step 3
on_signal() {
  if (( FAILING )); then return 0; fi
  fail_after_merge "interrupted" "run npm run update again"
}

# The EXIT trap. An exit no step chose between step 3 and the end (errexit on
# a write to a closed pipe, say) rolls back like any other failure.
# shellcheck disable=SC2329 # run by the EXIT trap set before main
on_exit() {
  local rc=$?
  if (( STARTED && ! DONE && ! FAILING )); then
    fail_after_merge "stopped by an unexpected error (exit $rc), such as output to a closed terminal or pipe" \
      "run npm run update again"
  fi
  cleanup
}

# --- Facts ------------------------------------------------------------------------
# OWNED, OWN_REASON, JOB_NODE: is launchd's job for LABEL this install's service
# (scripts/update-env.mjs --job)? Only `launchctl print`, never another verb.
read_ownership() {
  local text out
  OWNED=0
  OWN_REASON=""
  JOB_NODE=""
  if ! command -v launchctl >/dev/null 2>&1; then
    OWN_REASON="there is no launchctl here, so no launchd service to restart"
    return 0
  fi
  if ! text="$(launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null)"; then
    OWN_REASON="launchd has no job $LABEL loaded"
    return 0
  fi
  if ! out="$(printf '%s\n' "$text" | node "$ROOT_DIR/scripts/update-env.mjs" --job "$STATE_DIR")"; then
    OWN_REASON="launchd job $LABEL could not be read"
    return 0
  fi
  eval "$out"
  OWN_REASON="launchd job $LABEL: $OWN_REASON"
}

# The node that runs the service: the owned job's, else the one on PATH.
pick_service_node() {
  SERVICE_NODE=""
  if (( OWNED )) && [[ -n "$JOB_NODE" && -x "$JOB_NODE" ]]; then SERVICE_NODE="$JOB_NODE"; fi
  if [[ -z "$SERVICE_NODE" ]]; then SERVICE_NODE="$(command -v node)"; fi
  SERVICE_ABI="$("$SERVICE_NODE" -p process.versions.modules)" || refuse "could not run $SERVICE_NODE"
}

# NPM_ACTION (none | ci | rebuild) and NPM_WHY.
plan_dependencies() {
  local stamp="" stamp_file="$ROOT_DIR/node_modules/.scriptorium-abi"
  NPM_ACTION=none
  NPM_WHY=""
  if [[ -f "$stamp_file" ]]; then stamp="$(tr -cd '0-9' <"$stamp_file")"; fi
  if [[ ! -d "$ROOT_DIR/node_modules" ]]; then
    NPM_ACTION=ci
    NPM_WHY="there is no node_modules"
  elif [[ "$OLD" != "$TARGET" ]] && ! git -C "$ROOT_DIR" diff --quiet "$OLD" "$TARGET" -- package-lock.json; then
    NPM_ACTION=ci
    NPM_WHY="package-lock.json changes"
  elif [[ -n "$stamp" && "$stamp" != "$SERVICE_ABI" ]]; then
    NPM_ACTION=rebuild
    NPM_WHY="Node's module ABI changed from $stamp to $SERVICE_ABI ($SERVICE_NODE)"
  fi
}

# --- Steps 4-7 --------------------------------------------------------------------
# Step 4's copy, made under SNAP_DIR/partial first so a failed copy never
# replaces a good older one: an APFS clone on macOS (cp -c falls back to a plain
# copy across volumes); hard links on Linux for npm ci, which replaces every
# file (a full copy when the state dir is on another filesystem), but a real
# copy for npm rebuild, which may write inside the tree. The copy is named
# node_modules, so a walker that skips node_modules by name skips it too.
snapshot_node_modules() {
  local partial_dir="$SNAP_DIR/partial" partial
  partial="$partial_dir/node_modules"
  SNAP="$SNAP_DIR/node_modules"
  if [[ ! -d "$ROOT_DIR/node_modules" ]]; then
    SNAP_STATE=absent
    return 0
  fi
  # -m sets only each named dir's own mode, so every level is named.
  # shellcheck disable=SC2174
  mkdir -p -m 700 "$STATE_DIR" "$STATE_DIR/backups" "$(dirname "$SNAP_DIR")" "$SNAP_DIR" "$partial_dir" || return 1
  rm -rf "$partial" || return 1
  case "$(uname -s)" in
    Darwin) cp -c -R "$ROOT_DIR/node_modules" "$partial" ;;
    Linux)
      if [[ "$NPM_ACTION" == ci ]] && cp -al "$ROOT_DIR/node_modules" "$partial" 2>/dev/null; then
        :
      else
        rm -rf "$partial" && cp -a "$ROOT_DIR/node_modules" "$partial"
      fi
      ;;
    *) cp -R -p "$ROOT_DIR/node_modules" "$partial" ;;
  esac || { rm -rf "$partial"; return 1; }
  rm -rf "$SNAP" && mv "$partial" "$SNAP" || return 1
  rmdir "$partial_dir" 2>/dev/null || true
  SNAP_STATE=taken
  # A failed write is not a failed copy (the next checked write rolls back).
  say "Copied node_modules to $SNAP." || true
}

run_npm() {
  local npm_cmd=()
  if [[ -n "$NPM_SEAM" ]]; then
    read -r -a npm_cmd <<<"$NPM_SEAM"
  else
    command -v npm >/dev/null 2>&1 || return 1
    npm_cmd=(npm)
  fi
  say "Running ${npm_cmd[*]} $1 ($NPM_WHY), with $SERVICE_NODE first on PATH..."
  (cd "$ROOT_DIR" && PATH="$(dirname "$SERVICE_NODE"):$PATH" "${npm_cmd[@]}" "$1")
}

# Step 5: the new tree's own restart-preflight.js, under the service's node (and
# its plist's env when this install owns the service), as preflight.sh runs it:
# exit 0 counts only with the pass line.
run_preflight() {
  local args=("$ROOT_DIR/restart-preflight.js" "$ROOT_DIR") rc=0 remedy
  if (( OWNED && PLIST_HERE )) && [[ -f "$PLIST" ]]; then args+=(--plist "$PLIST"); fi
  "$SERVICE_NODE" "${args[@]}" >"$WORK/preflight.out" 2>"$WORK/preflight.err" || rc=$?
  cat "$WORK/preflight.out"
  cat "$WORK/preflight.err" >&2
  if (( rc == 0 )) && grep -q "Preflight passed for " "$WORK/preflight.out"; then return 0; fi
  remedy="$(sed -n 's/^Remedy: //p' "$WORK/preflight.err" | tail -n 1)"
  fail_after_merge "the restart preflight refused the updated checkout (above)" \
    "${remedy:+$remedy, then run npm run update again}"
}

# Step 6's verdict on `state.mjs migrate --dry-run --json` (stdin): one line per
# file that is not ok or missing; exit 1 when any is neither ok, missing,
# migrated (an older file the server backs up and migrates) nor newer (served
# under its newer mode), i.e. one the server would quarantine, one it cannot
# read, or a status this script does not know. Inline, so the verdict is this
# script's whatever version state.mjs is.
# shellcheck disable=SC2016 # JS template literals, not shell
MIGRATE_VERDICT='let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{let r;try{r=JSON.parse(s).results}catch{}if(!Array.isArray(r)){console.log("  the dry run printed no results");process.exit(1)}let bad=0;for(const x of r){if(x.status==="ok"||x.status==="missing")continue;const fine=x.status==="migrated"||x.status==="newer";if(!fine)bad++;const w=x.status==="migrated"?` v${x.from} -> v${x.to}`:x.status==="newer"?` v${x.from}, newer than v${x.to} (${x.newer})`:x.detail?` (${x.detail})`:"";console.log(`  ${x.name} (${x.file}): ${x.status}${w}`)}process.exit(bad?1:0)})'

run_migrate_dry_run() {
  local rc=0
  "$SERVICE_NODE" "$ROOT_DIR/scripts/state.mjs" migrate --dry-run --state-dir "$STATE_DIR" --json \
    >"$WORK/migrate.json" 2>"$WORK/migrate.err" || rc=$?
  if (( rc != 0 )); then
    cat "$WORK/migrate.err" >&2
    fail_after_merge "scripts/state.mjs migrate --dry-run failed (exit $rc)" ""
  fi
  if ! node -e "$MIGRATE_VERDICT" <"$WORK/migrate.json" >"$WORK/migrate.verdict"; then
    cat "$WORK/migrate.verdict" >&2
    fail_after_merge "the state migration dry run refuses a state file in $STATE_DIR (above)" \
      "repair or restore it (node scripts/state.mjs list --state-dir \"$STATE_DIR\"; restore <name>), then run npm run update again"
  fi
  if [[ -s "$WORK/migrate.verdict" ]]; then
    say "State files the new version reads differently:"
    cat "$WORK/migrate.verdict"
  fi
  say "State migration dry run: nothing refused ($STATE_DIR)."
}

# What node_modules was installed for: step 4 reads it back next time. Written
# only once the update is done, so a rollback leaves node_modules as it was.
write_abi_stamp() {
  if [[ -d "$ROOT_DIR/node_modules" && ! -L "$ROOT_DIR/node_modules" ]]; then
    printf '%s\n' "$SERVICE_ABI" >"$ROOT_DIR/node_modules/.scriptorium-abi" 2>/dev/null || true
  fi
}

run_restart() {
  local restart_cmd=()
  if [[ -n "$RESTART_SEAM" ]]; then
    read -r -a restart_cmd <<<"$RESTART_SEAM"
  else
    restart_cmd=(bash "$ROOT_DIR/scripts/service.sh")
  fi
  (cd "$ROOT_DIR" && "${restart_cmd[@]}" restart --label "$LABEL")
}

# --- main -------------------------------------------------------------------------
main() {
  local arg branch upstream remote dirty count ahead behind notes env_out raw_mode
  if [[ "${npm_config_check:-}" == true ]]; then CHECK=1; fi
  for arg in "$@"; do
    case "$arg" in
      --) ;;
      --check) CHECK=1 ;;
      --yes|-y) YES=1 ;;
      -h|--help|help) usage; return 0 ;;
      *) echo "update: unknown argument $arg" >&2; usage >&2; exit 2 ;;
    esac
  done
  NPM_SEAM="$(seam UPDATE_NPM)"
  RESTART_SEAM="$(seam UPDATE_RESTART)"

  # Step 0: fail closed.
  if [[ -L "$ROOT_DIR/node_modules" ]]; then
    refuse "$ROOT_DIR/node_modules is a symlink (to $(readlink "$ROOT_DIR/node_modules")): this checkout shares another one's install, as a worktree from scripts/wt.sh does. Update the checkout that owns node_modules."
  fi
  for raw_mode in "$(printenv SCRIPTORIUM_MODE || true)" "$(printenv REPORT_VIEWER_MODE || true)"; do
    if [[ "$raw_mode" == probe && -z "$RESTART_SEAM" ]]; then
      refuse "the instance mode is probe and SCRIPTORIUM_UPDATE_RESTART is not set: a probe's update never restarts a real service."
    fi
  done
  command -v node >/dev/null 2>&1 || refuse "there is no node on PATH."
  env_out="$(node "$ROOT_DIR/scripts/update-env.mjs" --env)" || refuse "could not resolve this install's service and state dir (above)."
  eval "$env_out"
  : "${LABEL:?}" "${STATE_DIR:?}" "${MODE:?}" "${PLIST_HERE:?}" "${SNAP_DIR:?}"
  if [[ "$MODE" == probe && -z "$RESTART_SEAM" ]]; then
    refuse "the instance mode is probe and SCRIPTORIUM_UPDATE_RESTART is not set: a probe's update never restarts a real service."
  fi

  # Step 1: a clean branch that tracks an upstream and has nothing of its own.
  cd "$ROOT_DIR"
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || refuse "$ROOT_DIR is not a git checkout."
  branch="$(git symbolic-ref --quiet --short HEAD)" || refuse "HEAD is detached; check out the branch you update first."
  dirty="$(git status --porcelain --untracked-files=normal)"
  if [[ -n "$dirty" ]]; then
    # A here-string, not a pipe: head stops early, and pipefail must not end
    # the script before it says why.
    head -n 10 <<<"$dirty" >&2 || true
    count="$(wc -l <<<"$dirty" | tr -cd '0-9')"
    if (( count > 10 )); then echo "... and $((count - 10)) more" >&2; fi
    refuse "the checkout has local changes (above; untracked files count, ignored ones do not). Commit, stash or remove them first."
  fi
  upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)" ||
    refuse "branch $branch has no upstream (git branch --set-upstream-to <remote>/<branch>)."
  ahead="$(git rev-list --count '@{u}..HEAD')"
  if [[ "$ahead" != 0 ]]; then
    refuse "$branch has $ahead commit(s) that $upstream does not; an update only fast-forwards. Push or drop them first."
  fi

  # Step 2: fetch, then say what the update would do. TARGET is what the plan
  # describes and what step 3 merges, whatever @{u} becomes meanwhile.
  remote="$(git config --get "branch.$branch.remote" || true)"
  say "Fetching ${remote:-the upstream} for $branch ($upstream)..."
  git fetch --quiet --tags ${remote:+"$remote"} || refuse "git fetch failed (above)."
  OLD="$(git rev-parse HEAD)"
  TARGET="$(git rev-parse '@{u}')"
  if ! git merge-base --is-ancestor "$OLD" "$TARGET"; then
    refuse "$upstream no longer contains $branch's HEAD $(short "$OLD") (was it rewritten?); an update only fast-forwards."
  fi
  behind="$(git rev-list --count "$OLD..$TARGET")"
  read_ownership
  pick_service_node
  plan_dependencies
  if [[ "$OLD" == "$TARGET" && "$NPM_ACTION" == none ]]; then
    say "Already up to date with $upstream ($(short "$OLD")); nothing to do."
    return 0
  fi
  if [[ "$OLD" == "$TARGET" ]]; then
    say "$branch is up to date with $upstream ($(short "$OLD"))."
  else
    say "Update $branch from $(short "$OLD") to $(short "$TARGET"): $behind commit(s) from $upstream."
    git log --oneline --no-decorate -n 20 "$OLD..$TARGET" | sed 's/^/  /'
    if (( behind > 20 )); then say "  ... and $((behind - 20)) more"; fi
    if notes="$(node "$ROOT_DIR/scripts/update-env.mjs" --notes "$OLD" "$TARGET")"; then
      say ""
      printf '%s\n' "$notes"
    else
      say "(could not read the release notes)"
    fi
  fi
  say ""
  if [[ "$NPM_ACTION" == none ]]; then
    say "Dependencies: unchanged; no npm run."
  else
    say "Dependencies: npm $NPM_ACTION ($NPM_WHY), after copying node_modules to $SNAP_DIR/node_modules."
  fi
  if (( OWNED )); then
    say "Restart: scripts/service.sh restart (${OWN_REASON})."
  else
    say "Restart: none (${OWN_REASON}); restart your server yourself afterwards."
  fi
  if (( CHECK )); then
    say "--check: nothing changed."
    return 0
  fi
  if (( ! YES )); then
    tty_answer "Update now? [y/N]"
    case "$TTY_ANSWER" in
      y|Y|yes|YES) ;;
      *) refuse "not confirmed." ;;
    esac
  fi

  WORK="$(mktemp -d "${TMPDIR:-/tmp}/scriptorium-update.XXXXXX")"

  # Step 3: fast-forward to TARGET. From here every failure, signal or early
  # exit rolls back (fail_after_merge, on_signal, on_exit), and a closed output
  # pipe is a failed write (EPIPE), not a kill.
  trap on_signal INT TERM HUP
  trap '' PIPE
  STARTED=1
  if [[ "$OLD" != "$TARGET" ]]; then
    MERGED=1
    git merge --quiet --ff-only "$TARGET" || fail_after_merge "git merge --ff-only $(short "$TARGET") failed (above)" ""
    say "Merged: $branch is at $(short HEAD)."
  fi

  # Step 4: dependencies, with a copy to come back to.
  if [[ "$NPM_ACTION" != none ]]; then
    snapshot_node_modules || fail_after_merge "could not copy node_modules to $SNAP_DIR" \
      "make room or fix the permissions of $STATE_DIR/backups, then run npm run update again"
    run_npm "$NPM_ACTION" || fail_after_merge "npm $NPM_ACTION failed (above)" \
      "fix what npm reported (the network, a compiler for a native module), then run npm run update again"
  fi

  # Steps 5 and 6: the new tree loads, and its state files would load.
  run_preflight
  run_migrate_dry_run

  # Step 7: restart only what this install owns.
  if (( OWNED )); then
    say "Restarting the service (${OWN_REASON})..."
    run_restart || fail_after_merge "the restart failed (above); the service was left as it was" \
      "see scripts/service.sh status and scripts/service.sh logs, then run npm run update again"
  fi
  # Done: nothing rolls back from here, and a closed output changes nothing.
  DONE=1
  trap - INT TERM HUP
  write_abi_stamp
  if (( OWNED )); then
    say "Updated $branch to $(short HEAD) and restarted launchd job $LABEL." || true
  else
    say "Updated $branch to $(short HEAD). ${OWN_REASON}: restart your server." || true
  fi
}

trap on_exit EXIT
main "$@"; exit $?
