#!/usr/bin/env bash
# Coverage over the unit and integration tiers (phase 5 increment 5.6):
#
#   npm run coverage [-- --out DIR]
#
# Every node process the runner starts writes V8 coverage under DIR/raw
# (NODE_V8_COVERAGE): the probes, the probe servers they boot (probe-lib's
# spawnProbeServer passes it on) and the node:test entries. Shells, agents and
# tools never get it (config/child-env.js strips it). Then c8, pinned and run
# through npx (no devDependency, no lockfile change), reports src/, plugins/
# (not their probes or browser clients), shared/ and the root modules (until
# phase 4's moves empty the root): DIR/report (index.html and
# coverage-summary.json) and DIR/summary.txt (c8's text summary, then each
# area's lines % against test/coverage-floor.json). c8 merges the raw files one
# at a time (--merge-async: a full run writes ~3.5 GB, which a one-shot merge
# cannot hold in a heap), and DIR/raw is removed once the report exists.
#
# DIR defaults to $RUNNER_TEMP, else the OS temp dir, as rv-coverage-<run id>:
# never the checkout, so a run in the root creates nothing there.
#
# Instrumented code runs slower, so PROBE_TIME_SCALE (upper bounds only)
# defaults to 2 here, as in the nightly. A failing probe is reported, not
# fatal: coverage counts what ran, and ci.yml and the nightly's other jobs
# judge the tiers. Exit 0; 1 when an area falls below its floor; 2 on a usage
# error or when c8 writes no report.
set -euo pipefail

usage() { echo "usage: npm run coverage [-- --out DIR]" >&2; }
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "coverage.sh: --out needs a dir" >&2; usage; exit 2; }
      OUT="$2"
      shift 2
      ;;
    --out=*)
      OUT="${1#--out=}"
      [ -n "$OUT" ] || { echo "coverage.sh: --out needs a dir" >&2; usage; exit 2; }
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "coverage.sh: unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

cd "$(dirname "$0")/.."
if [ -z "$OUT" ]; then
  base="${RUNNER_TEMP:-$(node -p 'require("os").tmpdir()')}"
  OUT="$base/rv-coverage-$(date -u +%Y%m%dT%H%M%SZ)-$$"
fi
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
RAW="$OUT/raw"
REPORT="$OUT/report"
rm -rf "$RAW" "$REPORT"
mkdir -p "$RAW"
echo "coverage: raw V8 data in $RAW"

set +e
NODE_V8_COVERAGE="$RAW" PROBE_TIME_SCALE="${PROBE_TIME_SCALE:-2}" node scripts/probe-run.mjs --tier unit,integration
tiers=$?
set -e
if [ "$tiers" -ne 0 ]; then
  echo "coverage: the probe run exited $tiers; the report counts what ran" >&2
fi

set +e
npx --yes c8@10.1.3 report --merge-async \
  --temp-directory "$RAW" --report-dir "$REPORT" --all --src . \
  --include 'src/**' --include 'plugins/**' --include 'shared/**' --include '*.js' \
  --exclude 'plugins/*/probes/**' --exclude 'plugins/*/client/**' --exclude 'eslint.config.js' \
  --reporter=html --reporter=json-summary --reporter=text-summary | tee "$OUT/summary.txt"
c8=${PIPESTATUS[0]}
set -e
if [ "$c8" -ne 0 ] || [ ! -f "$REPORT/coverage-summary.json" ]; then
  echo "coverage: c8 exited $c8 without a report (the raw data stays in $RAW)" >&2
  exit 2
fi
rm -rf "$RAW"

set +e
node scripts/coverage-floor.mjs "$REPORT/coverage-summary.json" --root "$PWD" --tiers-exit "$tiers" | tee -a "$OUT/summary.txt"
floor=${PIPESTATUS[0]}
set -e
echo "coverage: report in $REPORT/index.html"
exit "$floor"
