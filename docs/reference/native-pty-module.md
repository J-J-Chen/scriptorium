# Native pty module

Moved verbatim from [terminal-backend.md](../agents/terminal-backend.md#native-pty-module)
(phase 5 increment 5.20, to fit its size cap); that doc owns it and its gate row.

The app imports `@homebridge/node-pty-prebuilt-multiarch` 0.14.1 (5.25b;
`ptyhost.js`, `terminal-host.js`, the session runner, two probes), prebuilt for
Node 20-26 (engines `<27`; 0.12.0 compiled on 24+). `scripts/eval-node-pty.mjs
<pkg@version>` checks a candidate on this machine: install, prebuilt vs
compiled, `fd`, `spawn-helper`, a spawn/echo/resize/kill round trip, and
`probe-all.sh ptyhost-input` with the candidate swapped in under the import
name. It refuses a symlinked or main-checkout `node_modules` (`rm
node_modules`, then `npm ci` in the worktree).
`.github/workflows/node-pty-eval.yml` (dispatch) runs it on Node 22/24/26 x
darwin-arm64/x64, linux-x64.

**Verdict (5.25a, 2026-10-29): fork 0.14.x** (same import name). Upstream
`node-pty` 1.1.0's darwin `spawn-helper` is not executable (every spawn throws
`posix_spawnp failed`) and it has no linux prebuild; the fork passed all nine
cells of dispatch run 40933525756 from prebuilds. Revisit upstream at a stable
1.2.0 with an executable `spawn-helper`.
