#!/usr/bin/env bash
# The terminal-backend regression matrix: every test/probes.json entry with
# `terminalSuite: true`, each run once on the ptyhost host (phase 4 increment
# 4.14 deleted the dtach host and its second mode; the old dual-mode probes
# and the single-run ones, such as the ptyhost acceptance, pure units,
# big-history splice, the signal-spool replay, lazy mirror seeding, viewer
# demand priority, the legacy dtach migration and the harness fault paths,
# are one list now). `PROBE_JOBS=4 scripts/probe-all.sh` runs four at a time
# (each probe has its own state dir, port and shims dir; the entries with
# serialSec launch first). All must pass.
# Measured (5.3, 2026-10): the runner's median at PROBE_JOBS=4 on a loaded
# laptop, beside other gate runs, is ~8 min (467s over 14 runs, 229-774s);
# serially it was ~13.5 min (an older measurement).
#
# A wrapper (phase 5 increment 5.1): scripts/probe-run.mjs --suite terminal
# runs the selection. MODES is ignored (other tooling may still export
# MODES=both): there is one host mode.
#
# Usage:
#   scripts/probe-all.sh                                # everything
#   PROBE_JOBS=4 scripts/probe-all.sh                   # four at a time; one red beside others reruns alone
#   scripts/probe-all.sh geometry                       # one probe
#   scripts/probe-all.sh snapshot geometry              # two probes, in the given order
#   scripts/probe-all.sh --bail                         # stop at the first failure (or PROBE_BAIL=1)
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/probe-run.mjs --as probe-all.sh --suite terminal "$@"
