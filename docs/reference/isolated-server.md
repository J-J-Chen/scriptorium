# A fully isolated server without `dev.sh`

Moved verbatim from [foundation.md](../agents/foundation.md#run--iterate)
(phase 5 increment 5.10a, to fit its size cap; only the relative link changed); that
doc owns it and its gate rows.

`REPORT_VIEWER_STATE_DIR=<tmp>
REPORT_VIEWER_WORKTREES_ROOT=<tmp>/wt PORT=<free> node server.js
--rv-probe-dir=<tmp>`: server.js ignores that argv, which puts `<tmp>` in its
command line, so `pkill -f <tmp>` on teardown matches it too. Probes boot through probe-lib's
`bootProbeServer` instead ([process-hygiene.md](../agents/process-hygiene.md)).
`dev.sh` sets both itself (`WORKTREES_ROOT` under its state dir: it never
sweeps the live `req-*` worktrees).
