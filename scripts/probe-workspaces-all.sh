#!/usr/bin/env bash
# The workspace probes: every test/probes.json entry with `group: "workspaces"`, in its
# order (workspaces, state-boot, state-newer). Headless-Chrome
# (browser-tier) members run alone after the batch under PROBE_JOBS.
# Measured (5.3, 2026-10): the runner's median at PROBE_JOBS=4 on a loaded
# laptop, beside other gate runs, is ~6s (40 runs).
#
# A wrapper (phase 5 increment 5.1): scripts/probe-run.mjs --group workspaces runs the
# selection, prints the PASS/FAIL/SKIP table and exits 1 on any FAIL.
#
# Usage:
#   scripts/probe-workspaces-all.sh                 # all of them
#   scripts/probe-workspaces-all.sh state-boot
#   scripts/probe-workspaces-all.sh --bail          # stop at the first failure (or PROBE_BAIL=1)
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/probe-run.mjs --as probe-workspaces-all.sh --group workspaces "$@"
