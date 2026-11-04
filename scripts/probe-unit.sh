#!/usr/bin/env bash
# The unit tier: every test/probes.json entry (and plugin manifest probes.unit
# name) of tier `unit` (no server boot, no browser, no pty, no network). It is
# what `npm test` runs after both lints and the node:test units, so "is the
# tree green?" has a fast answer. It is NOT a substitute for the gate-table row
# of the file you touched (those add the server/browser probes on top).
#
# A wrapper (phase 5 increment 5.1): scripts/probe-run.mjs --tier unit runs
# the selection, prints the PASS/FAIL/SKIP table and exits 1 on any FAIL. A
# named probe of another tier still runs, after a one-line note. Membership
# lives in test/probes.json, never here.
# Measured (5.3, 2026-10): serially ~4.5 min (274s, one run); at PROBE_JOBS=4
# beside other gate runs a median of ~3 min (188s over 8 runs); alone at
# PROBE_JOBS=6 ~1.5 min (92s over 26 runs).
#
# Usage:
#   scripts/probe-unit.sh                       # all of them
#   scripts/probe-unit.sh task-store deframer   # just these, in this order
#   scripts/probe-unit.sh --bail                # stop at the first failure (or PROBE_BAIL=1)
#   PROBE_JOBS=4 scripts/probe-unit.sh          # four at a time
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/probe-run.mjs --as probe-unit.sh --tier unit "$@"
