#!/usr/bin/env bash
# The Slack probes: every test/probes.json entry with `group: "slack"`, in its
# order; a name is a member's short name (common = probe-slack-common) or
# its full one. Headless-Chrome
# (browser-tier) members run alone after the batch under PROBE_JOBS.
# Measured (5.3, 2026-10): the runner's median at PROBE_JOBS=4 on a loaded
# laptop, beside other gate runs, is ~3.5 min (219s over 6 runs).
#
# A wrapper (phase 5 increment 5.1): scripts/probe-run.mjs --group slack runs the
# selection, prints the PASS/FAIL/SKIP table and exits 1 on any FAIL.
#
# Usage:
#   scripts/probe-slack-all.sh                 # all of them
#   scripts/probe-slack-all.sh common transport
#   scripts/probe-slack-all.sh --bail          # stop at the first failure (or PROBE_BAIL=1)
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/probe-run.mjs --as probe-slack-all.sh --group slack "$@"
