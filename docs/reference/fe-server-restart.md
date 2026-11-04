# FE restart awareness (`public/js/core/server-restart.js`)

Moved verbatim from [public/js/CLAUDE.md](../../public/js/CLAUDE.md#frontend-modules-publicjs--design-docsdesignsrefactor-designmd)
(phase 5 increment 5.9, to fit its size cap; only the api-auth link was
re-rooted); that guide owns the module, its 5.9 boot-change hooks and its gate
rows.

`server-restart` (import-free restart awareness): a 1012 close or store `shutdown` frame opens a window (60s cap: a
  live boot can take ~17s); ONE prober polls `/api/config` until a boot id other
  than the dying one answers; closed sockets register via
  `reconnectAfterRestart` and reconnect through ONE queue (≤4 connecting,
  focused terminal then notifications first) while their fallback timers re-arm
  (`restartHoldsReconnect`). Once the server is back a registration connects
  synchronously inside its close handler, so every handler skips its fallback
  schedule when its socket was replaced. The pill, terminal titles and Reviews
  status stay quiet until `restartQuietDeadline` (5s from their drop, 8s cap).
  "Announced" means a 1012, or any close before the server is back
  (`restartAnnounced()`); after back the window only lingers for queued
  connects, so a crash of the new generation shows its cue at once like any
  unannounced close, which also ends a quiet period still running from the
  announced drop (e.g. a server-back connect refused mid-handshake). A 401 from
  the prober (the API token's enforce mode: the tab's cookie is not in the
  ring) is final: the window closes and `#authExpiredBanner` says "Session
  expired: run `npm run open`" ([api-auth](../agents/api-auth.md#enforce)). A keystroke
  during an announced restart (typed keys, Shift+Enter, and Shift+Escape in a
  workspace terminal's edit or normal mode or a Reviews session's Insert mode,
  including one that left on a still-open socket the dying server drops) reveals
  that surface's cue at once; a workspace-terminal key that left on a still-open
  socket also sets an "input was not sent" status line, and normal-mode
  Shift+Escape is never reported as "Sent Escape". Connect functions close any
  superseded socket first.

## What probe-restart-seamless-browser covers

Moved verbatim from the `js/core/server-restart.js` row of
[public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates) (5.9), which
keeps the row and its gate:

one page, 9 sockets incl. the events socket (REQUESTS=1: terminals, slack and requests topics; no EventSource ever built: a down socket opens no stream; after each restart its `ready` carries the new boot id, it re-subscribes all three, each gets its full frame and its resync runs): announced restarts with ~1s/~4s refused windows on a fresh and a 4-minute-old page, an unannounced SIGKILL, a ~10s outage; pill/titles/Reviews status sampled per frame and per mutation; the server-back queue pinned causally (focused terminal constructed first within 150ms of the new boot id, then `RESTART_PRIORITY` order, ≤4 connecting); a late 1012 after back reconnects each socket exactly once; a SIGKILL mid-settle cues at once, as does a server-back connect refused mid-handshake in the drop's quiet period; keys typed as the restart is announced, normal-mode Shift+Escape (never reported as sent) and Shift+Enter into Reviews reveal at once; two pages across a restart keep the controller and the pty size, and a reconnect >60s after its drop demotes; exactly one socket per channel/terminal server-side (the stores' `_test/stats`, `/api/diagnostics` `events`, an observer's `viewers`); `--quick` skips the aging
