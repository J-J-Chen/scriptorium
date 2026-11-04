#!/usr/bin/env bash
# scripts/run-probe.sh — runs one probe wherever it lives (phase 3 increment
# 3.3): `node <path> [args ...]`, the path from probe_path
# (scripts/probe-path.sh): scripts/<probe>.mjs first, else the one
# plugins/*/probes/<probe>.mjs. It backs package.json's probe:* scripts, so a
# probe that moves into its plugin's probes/ keeps its npm alias and the gate
# rows that name it. The probe runs in the caller's directory (under npm, the
# repo root) with the caller's env; the exit status is the probe's, and 2 when
# no single probe has that name.
#
# Usage:
#   scripts/run-probe.sh probe-env-example
#   scripts/run-probe.sh probe-pr-reviews-browser --contract
set -euo pipefail
. "$(dirname -- "$0")/probe-path.sh"

if [ "$#" -eq 0 ]; then
  echo "usage: scripts/run-probe.sh <probe-name> [args ...]   (e.g. probe-env-example)" >&2
  exit 2
fi
probe="$1"
shift
file="$(probe_path "$probe")" || exit 2
exec node "$file" "$@"
