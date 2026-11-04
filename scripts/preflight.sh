# Sourced by scripts/server.sh and scripts/start.sh (not run on its own; needs
# ROOT_DIR). Refuses a restart that would boot a broken server: launchd's
# KeepAlive turns a server that dies at load into a crash loop, and by then the
# old process is gone. The checks live in restart-preflight.js, shared with the
# requests console's Restart button (POST /api/server/restart); the target
# checkout's copy runs, so they always match the code being checked.
#
# run_restart_preflight [plist]
#   With a LaunchAgent plist: check the checkout the plist runs (its
#   WorkingDirectory + ProgramArguments[1]) with the plist's own node binary
#   (ProgramArguments[0]), which can differ from the `node` on PATH, using that
#   checkout's restart-preflight.js, given `--plist <plist>` so its import
#   checks run under the plist's EnvironmentVariables (1.5: a fold conflict the
#   plist introduces refuses the restart here instead of crash-looping under
#   KeepAlive; a copy from before 1.5 ignores the extra argv). Without one:
#   this checkout, with `node` from PATH and this shell's env. Returns non-zero
#   (the error is on stderr) when the server would fail to load.
run_restart_preflight() {
  local plist="${1:-}" node_bin="" entry="" workdir="" app_dir="$ROOT_DIR"
  if [[ -n "$plist" && -f "$plist" && -x /usr/libexec/PlistBuddy ]]; then
    node_bin="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$plist" 2>/dev/null || true)"
    entry="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:1' "$plist" 2>/dev/null || true)"
    workdir="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$plist" 2>/dev/null || true)"
    if [[ -n "$entry" ]]; then
      [[ "$entry" == /* ]] || entry="${workdir:-$ROOT_DIR}/$entry"
      app_dir="$(dirname "$entry")"
    fi
  fi
  if [[ -z "$node_bin" ]]; then
    node_bin="$(command -v node || true)"
  fi
  if [[ -z "$node_bin" ]]; then
    echo "Preflight: no node binary found; not restarting." >&2
    return 1
  fi
  # The target checkout's own copy of the checks: they match its files, whatever
  # checkout this script runs from (a worktree's server.sh restart checks the
  # plist's checkout). This checkout's copy only when the target has none, i.e.
  # it predates the preflight; that copy then refuses the target's server.js
  # (no --import-check exit) without running it, never boots it.
  local checks="$app_dir/restart-preflight.js"
  [[ -f "$checks" ]] || checks="$ROOT_DIR/restart-preflight.js"
  local out
  if [[ -n "$plist" && -f "$plist" ]]; then
    out="$("$node_bin" "$checks" "$app_dir" --plist "$plist")" || return 1
  else
    out="$("$node_bin" "$checks" "$app_dir")" || return 1
  fi
  [[ -z "$out" ]] || printf '%s\n' "$out"
  # Exit 0 without the pass line (a truncated copy, its CLI moved out) ran no
  # checks: a refusal, as the Restart button reads it too.
  if [[ "$out" != *"Preflight passed for "* ]]; then
    echo "Preflight: $checks exited without reporting a result; not restarting." >&2
    return 1
  fi
}
