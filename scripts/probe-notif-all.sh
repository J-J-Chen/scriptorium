#!/usr/bin/env bash
# The notification probes: every test/probes.json entry with `group: "notif"`, in its
# order; a name is a member's short name (reconnect = probe-notif-reconnect)
# or its full one. Headless-Chrome
# (browser-tier) members run alone after the batch under PROBE_JOBS.
# Measured (5.3, 2026-10): the runner's median at PROBE_JOBS=4 on a loaded
# laptop, beside other gate runs, is ~2.5 min (147s over 29 runs).
#
# A wrapper (phase 5 increment 5.1): scripts/probe-run.mjs --group notif runs the
# selection, prints the PASS/FAIL/SKIP table and exits 1 on any FAIL.
#
# Usage:
#   scripts/probe-notif-all.sh                 # all of them
#   scripts/probe-notif-all.sh reconnect dedupe
#   scripts/probe-notif-all.sh --bail          # stop at the first failure (or PROBE_BAIL=1)
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/probe-run.mjs --as probe-notif-all.sh --group notif "$@"
