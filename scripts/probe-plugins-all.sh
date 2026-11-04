#!/usr/bin/env bash
# The plugin probes (phase 3 increment 3.3; docs/agents/plugins.md). A name is
#   - a host probe: a test/probes.json entry with `group: "plugins"`
#     (plugins-off: an isolated server with every plugin off, then each plugin
#     on alone through its manifest's probe.env; `plugins-off --only <id>`:
#     all-off, then that plugin's on-leg alone, the plan's M9 form);
#   - a plugin id (a plugins/<id>/ with a manifest.js): its manifest's probes,
#     unit then integration.
# The whole selection is checked before anything runs: an unknown name, or an
# --only without plugins-off or naming no plugin, exits 2. A browser-tier probe
# runs alone after the batch under PROBE_JOBS.
# Measured (5.3, 2026-10): the runner's median at PROBE_JOBS=4 on a loaded
# laptop, beside other gate runs, is ~10s (5 runs, 0-26s).
#
# A wrapper (phase 5 increment 5.1): scripts/probe-run.mjs --group plugins runs
# the selection, prints the PASS/FAIL/SKIP table and exits 1 on any FAIL.
#
# Usage:
#   scripts/probe-plugins-all.sh                # plugins-off, then every plugin's probes
#   scripts/probe-plugins-all.sh plugins-off    # just the host probe
#   scripts/probe-plugins-all.sh <id> plugins-off --only <id>   # M9: that plugin's
#                                               # probes, then all-off + its on-leg
#   scripts/probe-plugins-all.sh --bail ...     # stop at the first failure (or PROBE_BAIL=1)
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/probe-run.mjs --as probe-plugins-all.sh --group plugins "$@"
