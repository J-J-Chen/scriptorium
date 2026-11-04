# shellcheck shell=bash
# scripts/probe-path.sh — where a probe lives (phase 3 increment 3.3). Sourced,
# never run: scripts/run-probe.sh sources it, so a probe that moves into its
# plugin's probes/ keeps its npm alias and its gate rows. The runners resolve
# the same way in node (scripts/probe-run.mjs resolveProbeFile).
#
#   . scripts/probe-path.sh
#   node "$(probe_path probe-x)"     # scripts/probe-x.mjs, else its plugin's
#   probe_path probe-x py            # the Python probe of that stem
#
# probe_path <stem> [mjs|py] prints the probe's path: scripts/<stem>.<ext> when
# it exists (core first), else the one plugins/*/probes/<stem>.<ext>. Neither,
# or that probe in two plugins, is a failure: the reason goes to stderr, the
# status is 1, and stdout still gets the missing scripts/<stem>.<ext>. So a
# caller that does not check the status (`node "$(probe_path x)"`) fails with
# node's own "Cannot find module", as a missing probe always did, instead of
# handing node an empty argument (`node ""` reads a script from stdin). The
# path is repo-relative when the shell sits at the repo root, else absolute. A
# stem is one path segment of A-Z a-z 0-9 . _ - that does not start with a dot.
#
# bash 3.2 (what /usr/bin/env bash is on macOS): no nullglob, no arrays here.
# Checked by scripts/probe-runner.mjs (tier unit, test/probes.json).

PROBE_PATH_ROOT="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"

probe_path() {
  local stem="${1:-}" ext="${2:-mjs}" prefix="" hit="" hits="" n=0 f
  if [ "$(pwd -P)" != "$PROBE_PATH_ROOT" ]; then prefix="$PROBE_PATH_ROOT/"; fi
  case "$ext" in
    mjs|py) ;;
    *)
      echo "probe_path: unknown extension '$ext' (want mjs or py)" >&2
      echo "${prefix}scripts/.probe-path-invalid"
      return 1 ;;
  esac
  case "$stem" in
    ""|.*|*[!A-Za-z0-9._-]*)
      echo "probe_path: bad probe name '$stem' (one path segment of A-Z a-z 0-9 . _ -)" >&2
      echo "${prefix}scripts/.probe-path-invalid.$ext"
      return 1 ;;
  esac
  if [ -f "$PROBE_PATH_ROOT/scripts/$stem.$ext" ]; then
    echo "${prefix}scripts/$stem.$ext"
    return 0
  fi
  # Unmatched, the glob stays literal and fails the -f test.
  for f in "$PROBE_PATH_ROOT"/plugins/*/probes/"$stem.$ext"; do
    [ -f "$f" ] || continue
    n=$((n + 1))
    hit="${f#"$PROBE_PATH_ROOT"/}"
    hits="$hits $hit"
  done
  if [ "$n" -eq 1 ]; then
    echo "${prefix}$hit"
    return 0
  fi
  if [ "$n" -eq 0 ]; then
    echo "probe_path: no probe '$stem' (looked for scripts/$stem.$ext and plugins/*/probes/$stem.$ext)" >&2
  else
    echo "probe_path: probe '$stem' is ambiguous, $n plugins have it:$hits" >&2
  fi
  echo "${prefix}scripts/$stem.$ext"
  return 1
}
