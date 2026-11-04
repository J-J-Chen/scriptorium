# Terminal backend (ptyhost daemons, screen mirror, transcript, geometry) — agent guide

This doc covers the terminal backend: the per-terminal ptyhost daemons and legacy dtach entries, the server-side headless-xterm screen mirror (lazy seeding and the viewer-demand gate), transcripts, server-authoritative geometry, the server modules that host them, and the browser-viewer (xterm) invariants that keep terminals correct. Hard rules, the worktree/git workflow and the shared gate rows: [root CLAUDE.md](../../CLAUDE.md). Read it before touching `ptyhost*.js`, `transcript-lib.js`, `terminal-*.js`, `mirror-seed-budget.js`, the terminal half of `server.js`, or `public/js/terminals.js`.

## Terminal backend (ptyhost daemons + screen mirror + transcript)
NEW terminals are hosted by a **per-terminal detached node daemon**
(`ptyhost.js`, P5): it owns the pty AND appends every output byte to
`STATE_DIR/transcripts/<id>.log` itself, so capture survives **server
restarts** — output produced during a deploy/crash is on disk when the server
returns. The server connects to each daemon's unix socket as a client
(`ptyhost-protocol.js`: HELLO → HISTORY(endOffset) → offset-contiguous OUTPUT
frames; append-before-frame makes the splice gapless/dup-free by
construction), feeds a **per-terminal headless-xterm mirror**
(`terminal-screen.js` — the canonical screen state), and broadcasts to WS
viewers. Every terminal is a ptyhost daemon; dtach hosting was removed (4.14,
see "Legacy dtach entries").

On WS connect the server sends `ready` (now carrying geometry + control
state), then a RIS-prefixed (`\x1bc`) replay: normally a **serialized
snapshot** of the mirror (bounded ~KBs, always-correct screen/modes/cursor,
mid-escape-sequence splice-safe), falling back to the raw tail-capped
transcript replay when the mirror is unavailable (`REPORT_VIEWER_SCREEN_STATE=0`
is the kill switch). All messages queue behind a pending snapshot so order
stays ready → data → state → exit. Credit-enabled viewers receive the replay
in chunks (`more:true` until its final chunk) and acknowledge character counts
only after xterm parses each chunk. Query replies remain suppressed until the
whole replay finishes. Mirror scrollback (= reconnect scrollback
depth) defaults to 20,000 (`REPORT_VIEWER_SCREEN_SCROLLBACK`; a browser xterm holds
`/api/config` `terminalScrollback`, 20,000 (legacy preset 50,000), and matching it costs server memory per busy terminal).

The terminal WS protocol's FE client is `public/js/core/terminal-socket.js`
(URL, inbound types, replay gate, output-ack); its views, `terminals.js`
and the Reviews `pr-review-terminal.js`, each handle `ready`/`geometry`/restart:
change both. Fake `ready` frames also live in
`scripts/probe-{terminal-output,pr-reviews}-browser.mjs`. A protocol change must work across
versions both ways: `public/` files go live on reload while server code waits
for a restart, and a restart reconnects open tabs without reloading them. Treat
a missing field as the old behavior (e.g. `message.control ?? true` in both
consumers' `ready` handlers: absent means an old server). A `notice` message
(`code:"read-only"`) tells a viewer of a foreign entry why input is refused;
an old tab ignores the unknown type.

## The shell env (child env)
A shell (either host) gets `terminalEnv(terminalHostEnv(session))`:
`terminalEnv` is `childEnv(overrides, {purpose: "terminal"})`
([foundation](foundation.md#configjs)): no credential, no app knob (`.env.local`
is app config, not shell env; no `PORT`/`REPORTS_DIR`, so a live shell's
script can't aim at :3777), no `REPORT_VIEWER_*`/`SCRIPTORIUM_*`, under `npm
start` no npm lifecycle env (nvm refuses `npm_config_prefix`) or
`node_modules/.bin`; plus `terminal.passEnv`. It then drops `TMUX`,
`TMUX_PANE`, `STY`, `WINDOW`, `WINDOWID`, `TERMCAP`, `COLUMNS`, `LINES`
(node-pty scrubs only `process.env` itself) and `NO_COLOR`, and
defaults `LANG`/`LC_CTYPE`. What a shell, shim, hook or agent needs from the
server comes through `terminalHostEnv` (host keys, `onSpawnEnv` hooks,
recovery and launch env); a shim's new key goes there. The ptyhost
daemon runs in it and reads no config: its shell gets `rawEnv()`
(`config/env.js`; `probe-child-env` keeps `config.js` out of its import graph),
its tail cap is `config.js` `TRANSCRIPT_TAIL_BYTES` (10 MiB, legacy 30:
[settings](settings.md#the-budget-preset-513)) as `--tail-bytes`
(`transcript-lib.js` reads no env) and its probe seams ride on argv
(`--test-legacy-input-writer 1`, `--test-hello-v`, `--history-cache-ttl-ms`). Live
shells keep their env until they respawn. Transcripts are private: 0600
files (a trim re-creates 0600) in 0700 dirs, and boot tightens older ones
("Boot permissions" below). Gate: `scripts/probe-all.sh terminal-env`.

**Shell startup (0.7d)**: the generated `ZDOTDIR`, the user's own startup
files and the non-zsh notice: [docs/reference/shell-startup.md](../reference/shell-startup.md).

## Boot permissions

After listen, `server.js` `tightenStatePermissions()` chmods `STATE_DIR`,
`STATE_DIR/transcripts` and `STATE_DIR/ptyhost` to 0700, each existing
transcript to 0600 (metadata only; the ptyhost daemon stays its file's sole
writer) and, on the primary only, the real file behind the checkout's
`.env.local` to 0600 (a dev or probe boot leaves the shared symlinked file
alone). No recursive chmod (`pr-reviews/checkouts` and
`claude-logins/` hold trees git and Claude own) and no `process.umask` (shells
and agents would inherit it). New files are private at creation: the daemon
opens its transcript `0o600`, the
transcript and ptyhost dirs are made 0700, and atomic writes default to 0600.
Best effort, never throws. Gate: `scripts/probe-all.sh terminal-env`.

## Socket paths (the 103-byte budget)
How `config.js` `ptyhostSockDir` names daemon sockets (direct, or the `/tmp/ptysock-…` alias): [docs/reference/ptyhost-socket-paths.md](../reference/ptyhost-socket-paths.md).

## Server modules
- `terminal-registry.js` — the `terminals` Map + registry serialize/save/read as a
  DI factory (`createTerminalRegistry`), mirroring the
  store shape. Atomic write via the injected `writeAtomicJson` (RETHROWS at the
  synchronous commit sites; the debounced `saveTerminalRegistrySoon` timer swallows
  + logs so an ENOSPC can't crash the server). The boot restore reads through
  `loadTerminalRegistry` ([state-files](state-files.md) row `terminals`: v2,
  `writeThrough`); `readTerminalRegistry` stays the light runtime reader for
  `durableSignalEpisodeState` (no version check, so the newer card fires once,
  at boot). A corrupt file goes to `terminals.json.corrupt-<ts>` (`[]`, a
  `terminal-registry-corrupt` card); an older one is backed up and rewritten
  as v2. **The registry contract: v2 is never bumped; changes add optional
  keys only.** A save keeps unknown top-level and entry keys
  (`{...registryRaw, ...serialized}`; a known key's unknown value is normalized
  away, `agentResume` stays whitelisted); a foreign entry (unknown `host`,
  `restoredHostKind`) is written back verbatim (`foreignEntry`); a newer file is written
  through at its own version under an fyi card. `session.registryRaw` is the
  entry as read minus `hibernatedAt` (a wake clears it) and the in-memory
  `aiPendingDone*` names; never sent to the FE, null for created and
  rediscovered sessions. Restore normalizes every entry before rediscovery: one
  that throws is dropped (a live ptyhost daemon behind it is re-adopted) and
  the file moved aside once (`quarantineTerminalRegistry`). `stop()` flushes on
  shutdown. Gate: its row below.
- `terminal-host.js` — the terminal HOST layer as a DI factory (`createTerminalHost`):
  server-authoritative geometry, the deliver/broadcast
  queue, transcript read, the legacy dtach liveness check, ptyhost spawn/facade/attach/splice/
  link-down/exit, close, restore + attach pool, `sendTerminalKey`,
  `waitForAgentBootReconcile`, the shared `terminalHostEnv` (the spool dir). Config/other-module deps are imported directly; `registry`, `existingDirOr`,
  `assertPathAllowed`, `isShuttingDown` are injected. The host→activity/recovery
  direction is a late-bound `hooks` object (`host.setHooks({...})` in server.js:
  no ESM cycle). `onSessionClosed(session)` wraps closeTerminalSession's card/hot-lane/claim
  trio. Restored mirrors seed lazily (item 10): `session.mirrorSeed` is
  `pending-splice` | `dormant` | `seeded`; dead, exited and version-blocked
  mirrors stay dormant until `promoteMirrorForViewer` (connect),
  `mirrorForRead(session, {seed:true})` (decision reads) or a respawn seeds
  them; every grid read goes through `mirrorForRead` (null while unseeded or
  version-blocked). One disk seed (`seedMirrorNow`) and the HISTORY splice each
  release their waiting viewers in the same synchronous step; nothing seeds
  during shutdown. A viewer's first replay parses ahead of other mirror work
  (item 10b): `beginViewerDemand`/`endViewerDemand` bracket it, the boot hold
  is armed in `startRestoredTerminalAttach`, and shutdown calls
  `releaseMirrorDemands`. The HELLO handler also sets `session.hostPid`, which
  Claude account routing (`claude-session-service.js`) reads to count an unmanaged
  session's load only while its host runs ([claude-accounts.md](claude-accounts.md)). Gate:
  its row below.
- `terminal-output-flow.js` — per-viewer output credits negotiated by
  `?outputAck=1`: 64 Ki-character chunks, at most 256 Ki characters awaiting
  xterm parse acknowledgments. Ordered control messages follow queued output;
  a stalled viewer exceeding its bounded live backlog reconnects for a snapshot
  without stopping the agent. Legacy viewers keep their original protocol.
  Gates: `probe-terminal-output-flow` (pure) + `probe-terminal-output-browser`.
- `mirror-seed-budget.js` — bounded background mirror parsing (item 10),
  import-free leaf: `createMirrorSeedBudget({ limit, stuckMs, onSettle, held })`
  (`acquire({priority})` gives a waiter with `expedite`/`cancel`). A
  restore-pool attach asks for a token only once its HISTORY arrived (the link
  waits un-started), and holds it through that HISTORY's parse
  (`TerminalScreen.whenParsed()`), so a wedged daemon never holds parse
  capacity; a waiting viewer expedites it. Eager legacy seeds, decision reads
  and viewer-less re-splices are forced jobs; demand parses (a viewer,
  including a watched re-splice) never wait and pause new grants.
  `REPORT_VIEWER_MIRROR_SEED_CONCURRENCY` (default 2, `0` = unbounded;
  `REPORT_VIEWER_LAZY_SEED=0` also unbounds it). In `seed chain drained` (and
  `stats()`), `maxGranted` is the bound's oracle (granted tokens only, never
  above K); `maxActive` also counts forced jobs; `heldBytes` is the most
  output a splice queued before its link started. `held()` (item 10b)
  withholds NEW grants while a viewer demand holds the mirrors; forced,
  expedited and demand work is unaffected, an unbounded budget ignores it,
  and the host pokes the grant loop when the hold ends. Gate: its row below.
- `ptyhost-client.js` — the server-side ptyhost transport (`spawnPtyhostDaemon`,
  `openPtyhostLink`): spawn a detached daemon, connect + HELLO/HISTORY handshake,
  pump post-handshake frames. A connect EINVAL/ENAMETOOLONG/ENOENT on a socket path
  over 103 bytes rejects as `PTYHOST_SOCKET_PATH_TOO_LONG` with the remedy
  (move the checkout or set `REPORT_VIEWER_STATE_DIR`), which `POST
  /api/terminals` answers as its `{error}` at once (the create's attach does not
  retry it to its 8s deadline). It knows nothing about sessions (`terminal-host.js` owns
  splice, reconnect and exit).
- `src/server/terminals/retention.js` (5.14) — the terminals' provider for
  `core/retention.js`: orphans (an id's files, all 24 h old, that no registry
  entry, workspace item or create names; off after a registry problem, a
  rediscovery or an empty registry), idle and budget trims (past 1.5x the idle
  tail). One async `ps` per scan with a candidate; each act re-checks and acts
  in one synchronous step. Facts: `host.retentionFacts`.
- `src/server/terminals/hibernation.js` (5.22) — opt-in idle hibernation
  (`SCRIPTORIUM_IDLE_HIBERNATE_HOURS`, 0: no timer, no ps), `POST
  /api/terminals/:id/{hibernate,wake}`, the soft and hard caps; rule: its
  header.
- `src/server/terminals/mirror-budget.js` (5.20) — mirror eviction ("Mirror
  eviction" below; rule: its header).
- `agent-done-confirmation.js` — the agent "done" confirmation fence: a provider
  Stop is held briefly and confirmed once against the mirror footer (and, for
  Claude, the provider PID-map status) before a finished transition publishes;
  persisted so a deploy inside the window resumes it. Its grid read goes through
  `mirrorForRead(session, {seed:true})`; the pure `decidePendingDone` picks the
  branch. Gate: `probe-agent-done-confirmation` (unit tier) + the
  lazy-seeding row below.

## Lazy boot seeding (item 10)
Every restored mirror is allocated at
boot, but only live HISTORY splices and non-exited legacy entries seed eagerly.
A dead, exited or version-blocked session stays `dormant` until a viewer
connects (seeded synchronously in the connect handler, before the ws joins and
before the snapshot queue arms), a decision read asks (`confirmPendingDone`,
stale-Stop corroboration), or a respawn needs the fresh-shell reset in place. A
pending-done confirmation on a not-yet-spliced live session waits for the
splice (bounded) instead of reading a blank grid. Background parsing is bounded
by `mirror-seed-budget.js`; the restore pool runs dead-certain sessions first
(they parse nothing), then pending-done, then review, then registry order.
`REPORT_VIEWER_LAZY_SEED=0` seeds everything at boot, unbounded, as before.

## Mirror eviction (5.20)
`src/server/terminals/mirror-budget.js` makes a seeded mirror `dormant` again
(`mirrorDormantReason` `evicted`: a fresh unseeded screen, the old one
disposed) when nothing can write it and nobody reads it: ptyhost with no
`hostLink`, attach or spawn, and exited, hibernated or dead-certain (never a
live, link-down, legacy, foreign or blocked one); 0 viewers, a free demand
slot, nothing unparsed, no pending done or screen sample; not shutting down or
in the boot hold. A non-exited one gets `freshShellResetPending` back, so the
reseed re-applies the reset (I4). The next view or decision read reseeds it
through `promoteMirrorForViewer` / `mirrorForRead({seed:true})`: the
unseeded-mirror invariant holds. Triggers (D16 budgets,
[settings](settings.md#the-budget-preset-513)): `SCRIPTORIUM_MIRROR_IDLE_EVICT_MIN`
(30, legacy 0; unused since the later of `lastViewedAt` and the first sweep
that saw it seeded) and `SCRIPTORIUM_MIRROR_BUDGET_MB` (512 MiB, legacy 0;
least recently used first over the summed `estBytes`; live mirrors count and
stay). One 60 s `lifecycle.every` sweep once the restore settled; both 0 or
`LAZY_SEED=0`: no timer. `[mirror-evict]` logs each sweep that evicted;
`/api/diagnostics` mirror rows add `dormantReason`. Seam:
`SCRIPTORIUM_TEST_MIRROR_EVICT_MS` (probe mode, never the default state dir).

## The viewer demand gate (item 10b)
**The viewed terminal parses first.** `terminal-screen.js` keeps
one FIFO of viewer demands across every mirror. While it is non-empty only
the head demand's mirror starts new parse ops; every other mirror (eager legacy
seeds, granted splices, re-splices, live output) parks at its next op
boundary, and the parse budget grants no new token. An op already in xterm
finishes, so every chunk still parses exactly once and in order; a release
resumes the parked mirrors in a microtask. A demand begins only with a
viewer's FIRST snapshot on a mirror that is behind (a pending splice, or ops
fed but not parsed); refreshes of a displayed viewer wait like any other work.

Order is arrival order, not focus: the browser's restart queue connects the
focused terminal first, and the server cannot see focus across pages. A mirror
keeps the head for at most `REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS` (default
5000, clamped 250-20000) in a row, shared by all of its viewers; at the cap
they are all released and the mirror is refused new demands until it parses
something (a stopped daemon cannot hold the head once per tab). The boot hold,
a head entry with no mirror, is armed at `restore attach start` before the
eager seeds, so background parsing waits for the reconnecting viewer and its
WebSocket upgrade sees an idle loop. The first viewer demand takes it over;
the first replay, its cap (1.5s, re-armed at `restore attach queued`) or
shutdown ends it. A grid read can now wait behind a replay, so its consumers
measure from when the read began: the agent verdict's post-signal fence, the
Reviews composer check (a keystroke since then counts as unsent text) and
Resume's process sample, plus the waiting exit's dialog sighting and clear
times and its gone-sample span (from the first sample's landing to the next
sample's read start). A parked mirror queues at most one tail-capped seed plus
16 MiB of live output (`parkMaxChars`); past that it parses on, counted in
`backlogStarts`. The per-session `demands` stat counts only queued entries (a
refused or released handle reads `active: false`).
`REPORT_VIEWER_MIRROR_DEMAND_HOLD_MS` set to any number <= 0 turns it all off
(only its first word is read, so `0 # off` in `.env.local` works).

Known residuals: a displayed viewer's refresh (re-splice, exit re-seed,
respawn HISTORY) takes no demand, so behind other viewers' first replays the
watched terminal's output pauses for up to their tenures; the Reviews check
also counts the terminal's automatic replies (a cursor-position report) as
typed, costing a retried send; input to an unviewed restored terminal whose
link waits behind the hold sits in `pendingHostInput` slightly longer
(delayed, never dropped).

## Geometry (P3)
**Geometry is server-authoritative**: one controller ws per terminal;
`{resize, fit:1}` applies only from the controller (others get a unicast
re-sync); bare `resize` = legacy claim-by-resizing (old tabs, probes);
`geometry` broadcasts ride the pending-snapshot queue. Client followers pin
the grid (`terminal.resize`) and letterbox; control moves ONLY via chip
click, sole-viewer/sole-survivor promotion, legacy bare resize, or the
focused-window restoration claim after a deploy (within 60s of that view's
drop; later ones demote). Server side: the geometry invariant below
(`session.pendingHostResize`, `terminal-host.js`, wins).
Fits get no ack: `healTerminalGeometry` refits a view out of step for 4s
(two sweeps); `[geom]` logs claims, refused fits, heals.

## Load-bearing invariants
Regressions here caused the old bug treadmill.

### Capture, seeding, the mirror and the daemon link (server side)
- **Capture is decoupled from viewing AND from the server's lifetime.** Never
  drop the host link while a session merely goes unviewed (the old dtach host
  discarded unobserved output: the 2026-06-09 root cause); never make the
  server a second writer of a ptyhost transcript (the daemon is the sole
  writer/trimmer; offsets are cumulative and trim-immune). Delta 2026-10-31
  (5.14): retention's at-rest trim rewrites one only while no daemon can
  (`atRestIneligible`, one synchronous step); a later daemon appends to it.
- **Never read an unseeded mirror.** An unseeded `TerminalScreen` answers
  barriers at once with a blank grid (footer `"unknown"`, bracketed paste off,
  empty prompt). All grid reads go through `host.mirrorForRead` (null while
  unseeded or version-blocked unless the caller asks to seed); Reviews, resume
  and the stops chip's Continue (`agent-continue.js`) fail closed.
  `probe-lazy-seed` pins it, plus a source tripwire (`mirror-tripwire.mjs`;
  owners: `scripts/fixtures/mirror-owners.json`). Eviction (5.20) makes a
  seeded mirror dormant again; the same accessors reseed it.
- **Seeding and releasing waiters are one synchronous step.** `seedMirrorNow`
  (disk) and the HISTORY splice (which releases BEFORE `link.start()`, so frames
  drained from the link queue behind each viewer's snapshot and arrive exactly
  once) are the only writers of `mirrorSeed = "seeded"`.
- **A demand never outlives its snapshot.** It ends at sent, raw, ws close,
  screen dispose/broken, the tenure cap or shutdown (released after the 1012
  sweep, so a drain-awaited read answers). The gate acts only at op
  boundaries, and resumes are microtasks, never inside a write callback, a
  barrier or a release. `probe-mirror-demand` + `probe-demand-first` pin it.
- Geometry (`cols`/`rows`) persists in the registry; boot re-attaches at the
  persisted size; a ptyhost HELLO adopts the daemon's size unless a resize
  arrived while the link was down (the user acted later — it wins). Never
  impose a default on a running pty.
- The zsh rc skips its clear when `REPORT_VIEWER_REPLAYED=1` (set on a
  respawn with history).
- Tail-capped replays/trims carry a **mode prelude**: still-active DEC private
  modes (alt screen, mouse, bracketed paste…) from the discarded prefix are
  re-asserted ahead of the tail, or a long claude session replays onto the
  wrong buffer (the 2026-06-10 replay-modes incident). One source of truth:
  `transcript-lib.js`, shared by server and daemon.
- **A restart closes every terminal socket with 1012 and fences input from the
  signal on.** ws keeps emitting frames that arrive while a socket is CLOSING;
  input sent before the browser saw the 1012 would land in a detached link's
  `pendingHostInput` (lost at exit), so
  `input`/`key`/resize frames after SIGTERM are dropped, counted as
  `inputDropped=` in the `[shutdown]` line. The input-loss window narrows to
  about one round trip; those keys are not delivered. Never close with 1013 for
  a restart (terminals.js shows "input was not sent") or 4001 (the output-backlog
  close). A ptyhost create still between spawn and registration
  (`spawningPtyhostIds`) is killed by `abortPendingSpawns()` (`spawnsAborted=`)
  and refused with 503 after its attach, so no unregistered daemon survives to
  be re-adopted without a workspace item. Gate: `scripts/probe-all.sh
  shutdown-fast`; `REPORT_VIEWER_TEST_CREATE_HOLD_MS` holds that create window
  so the check is deterministic.
- **A fresh shell respawned over kept history neutralizes the dead process's
  terminal modes** (mouse/focus-report/paste/DECCKM plus alternate-screen
  selectors — `FRESH_SHELL_TERMINAL_RESET`, transcript-lib.js): the zsh rc's
  `REPLAYED=1` branch prints it as ordinary output (durable, once per fresh
  shell), and dead-host discovery (attachPtyhost `!alive`,
  `migrateDeadDtachSession`) feeds it to the mirror so the first post-boot
  snapshot is already clean. On ptyhost the order is load-bearing. At boot the
  mirror is still unseeded, and a disk seed opens with RIS, so a reset fed first
  would be wiped. The dead branch therefore only sets `freshShellResetPending`:
  the dead verdict leaves the mirror dormant with the reset pending; whichever
  comes first (a viewer's connect promotion, the respawn path when the verdict
  was still unknown, or a decision read) seeds it (`seedMirrorNow`) and feeds
  the reset right after the seed, before any byte of the new incarnation. That
  pre-spawn reset is the guarantee: the new daemon's HISTORY may predate the
  rc's durable copy, and a reset landing after the new shell's HISTORY would
  turn off zle's bracketed paste. `probe-respawn-modes` pins it, plus a
  viewer-first respawn and a dormant connect promotion
  (ptyhost only, `REPORT_VIEWER_PTYHOST_RESTORE_CONCURRENCY=1`).
  Without the input reset, a post-reboot replay re-arms mouse reporting and
  types hover/click escapes into zsh (2026-07-01); without the display reset,
  inline output stays trapped on the dead TUI's no-scrollback alternate buffer
  after mouse is disabled (2026-07-30).
  Pre-fix durable resets are upgraded in memory during history reconstruction;
  their live pre-fix daemons receive a one-time output-path display reset during
  rollout, so the daemon remains the sole transcript writer before its old
  trimmer can discard that migration boundary. New tail-prelude scanning uses
  the same semantics so later trims cannot resurrect stale alt state.
  LIVE-session reconnects must still re-assert every mode the running process
  owns (the 2026-06-10 replay-modes class) — `probe-respawn-modes.mjs` pins
  both directions.
- The daemon's one-time **HISTORY burst is NOT viewer backlog**: it's written
  raw at connect and can be the whole tail cap (≫ the 8MB `BUFFER_BYTES`
  overflow budget), so `clientWrite`'s drop measures `writableLength` against a
  decaying per-connection `historyFloor` (the burst's residue), NOT the raw
  total. Without it, a big HISTORY's first live byte dropped the client
  mid-handshake, a reconnect loop (the 2026-06-23 storm, 99% daemon CPU). A
  slow LIVE consumer that piles NEW backlog past the budget is still dropped
  (lossless). The daemon also **caches the framed HISTORY** keyed on `(totalWritten, trimGen)` so a
  reconnect storm can't recompose it per connect (GC thrash), and drops it after 30 s with no send
  pending (5.21; logs `history cache released` to `ptyhost/<id>.log`; seam `SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS`
  -> `--history-cache-ttl-ms`; details: [ptyhost-history-cache.md](../reference/ptyhost-history-cache.md)).
  The server's `Deframer` reassembles a multi-MB frame in **O(n)** (chunk list + one concat),
  not O(n²) per TCP read; `onPtyhostLinkDown` backs off (capped) on repeated
  sub-second re-splices but never latches. The server-side mirror runs
  `logLevel:"off"` — it parses garbage transcript bytes and must not dump the
  xterm parser state per malformed byte.
- **PTY input must yield under backpressure.** Never route server INPUT through
  node-pty's public `write()` on Unix: its libuv path can busy-loop at 100% CPU
  when a TUI stops reading. The rule binds the ptyhost daemon (it writes the pty fd
  itself). The daemon retains bytes in order, pumps bounded
  `fs.writeSync` chunks, and retries `EAGAIN` on a timer. Hover-only mouse motion
  (`?1003`, no button down) is ephemeral: the FE coalesces it per animation
  frame, and both transport layers drop stale samples rather than replaying
  them after an outage; keys, paste, wheel, buttons, and drag remain ordered.
  Since daemon code is immutable for a live shell, pre-fix daemons advertise no
  safe-writer capability and the server suppresses hover-only motion for them
  until they exit naturally; it never kills a live shell merely to roll code.
  Input waiting for a DOWN host link is capped (producer is closed explicitly;
  bytes are never silently trimmed). Protocol v1 has no cumulative INPUT ACK,
  so connected input accepted by the kernel is not replayable across an
  independent server takeover; adding credits/ACKs is separate hardening.
  Boot re-adoption is a fair bounded pool, and the handshake deadline is an
  IDLE timeout reset by progress — a slow HISTORY must not make every live
  daemon retransmit its tail in lockstep. `link.history` is released after the
  splice. `probe-ptyhost-{input,client,restore}.mjs` pin these invariants.
- The mirror's resize/pump rule (pump gated until a microtask after the write
  callback; never resize the mirror reentrantly from one) lives in "Resizing must
  parse each output chunk exactly once" under the browser subsection below.
- **A hibernated terminal stays down until something wakes it.**
  `hibernateTerminalSession(id, {guard, mark})` (ptyhost, a daemon this server
  owns; mechanics: its comment) has two callers: the Reviews sweep
  (`hibernateReviewTerminal`) and `src/server/terminals/hibernation.js` (5.22:
  the idle sweep and `POST /hibernate`; rule: its header). It ends the daemon
  by socket argv with no exit record (reboot parity) and settles activity like
  an exit. The registry keeps the entry (`hibernatedAt`, `hibernation`,
  written only when set) and the transcript, and the mirror gets the
  fresh-shell reset at once. From the stamp until the old daemon is gone
  (~2 s), `session.hibernating` is set: `wakeTerminalSession` refuses and
  `POST /wake` waits (a wake that joined the dying daemon left the terminal
  exited). While `hibernatedAt` is set: `attachPtyhost` returns at once, connect
  never attaches, input and keys drop (a resize records geometry),
  `writeTerminalInput`/resume refuse, the restore pool skips it.
  `wakeTerminalSession` clears both and runs the lazy-view respawn, so
  `armAgentRecoveryForFreshHost` resumes an agent whose spec is foreground
  (`restoreReviewTerminal` and `POST /wake` set that first). Rollback: a server
  from before 5.22 keeps every `hibernatedAt` terminal down too but wakes only
  review ones, so Restore or close each hibernated workspace terminal
  (`hibernated` in `GET /api/terminals`) before reverting; afterwards it can
  only be closed. `probe-review-hibernate` and `probe-idle-hibernate` pin it.

### Browser viewer (xterm) and the shared xterm pin
- Client geometry has ONE push path (`fitTerminalView`); the old
  `terminal.onResize` echo sender is deliberately deleted — a follower must be
  physically unable to emit a resize.
- **Live terminal status queries must not depend on edit mode or focus.** Codex
  sends `CSI 6 n` on resize and waits 2s for a dropped cursor-position
  reply. `installTerminalStatusQueryHandlers` answers through xterm's public
  parser API from the active buffer's cursor, whatever the keyboard gate;
  OSC 10/11/12 replies read the terminal's own theme at reply time (a theme
  change re-sets it). Only the live controller replies, covered or not;
  replay, followers and exited views stay silent. Gate:
  `probe-terminal-input-focus` + `probe-terminal-output-browser`.
- **FE viewers pin xterm's auto-stalls OFF** (`core/util.js
  neutralizeXtermRenderStalls`, after every `open()` — workspace terminals, the
  Reviews terminal (`pr-review-terminal.js`) AND the requests peek): the IntersectionObserver render-pause (the UI-scale CSS
  zoom corrupts its geometry, so it fires on visible terminals) and xterm 6's
  DEC-2026 synchronized-output (it swallows even the app's forced
  `refresh()`; the pin survives RIS via a CoreService property interceptor —
  `reset()` RECREATES `decPrivateModes`). `repaintTerminalViewport` flushes
  xterm's render debouncer synchronously (refresh() alone needs one more rAF),
  and `.xterm-screen` is layerized (`will-change`) because Chrome's paint-damage
  tracking can go stale inside the zoom pair — the 2026-07-02
  "/clear left the top half stale until scroll" incident (only the raster was
  stale). `probe-terminal-render-stalls.mjs`
  pins the pipeline + the private-API contract.
- **Keyboard scrolls start from the buffer row, not xterm's scrollbar.** xterm
  6 scrolls relative to its scrollbar element's position. A resize moves the
  buffer row without moving that element (its deferred sync refreshes only the
  dimensions, so only a view parked at the bottom gets clamped back), and a
  font-size change refreshes nothing; until the buffer next scrolls, `gg`/`G`/
  `j`/`k` landed rows off (`gg` stopped at row 28 after the grid grew 28: the
  smoke's load-dependent gg/G flake, 2026-10-06). `scrollTerminalViewTo`
  and `scrollTerminalView` call `anchorXtermScrollbar` (core/util.js) first: it
  queues and flushes xterm's viewport sync, then pins the scrollbar to
  `buffer.viewportY` (skipped while `renderPaused`). Not covered: xterm's own
  scroll paths (edit-mode Shift+PageUp/PageDown, selection drag-scroll, its
  wheel). Gates: `probe-terminal-render-stalls` (resize-jump: grow at the
  bottom, grow while scrolled up, font change; each self-tests stock xterm) +
  `probe-fe-smoke` (gg/G Path 3: a local resize and keys through the real
  router in one task). The `g` chord timer is one handle (`setPendingG`,
  keyboard.js): a leftover timer used to eat the next chord (smoke Path 4).
- **Resizing must parse each output chunk exactly once.** The pinned xterm
  beta's synchronous resize flush ignores the already-consumed queue prefix.
  `neutralizeXtermRenderStalls` compacts that prefix before the browser flush;
  the server mirror keeps its pump gated until a microtask after the write
  callback returns (xterm has not retired the current chunk inside that callback).
  Never resize the mirror reentrantly from a write callback. Gates:
  `probe-terminal-render-stalls` + `probe-snapshot` (both hosts).
- `.terminal-body` uses `box-sizing: content-box`: FitAddon reads the parent's
  computed width/height as usable grid space. Border-box would count its
  padding and clip rows/columns. `probe-terminal-output-browser` covers
  master/stack, expand/restore at 100%/150% scale, and follower scrolling.
- **A host-blocked session (5.12) shows a banner and sends nothing**:
  `terminals.js` `syncHostBlockedBanner`, `pr-review-terminal.js`
  `syncReviewHostBlocked` (`core/html.js`); Keep read-only hides it, End session
  is the DELETE; its buttons never take focus. Gates:
  `probe-terminal-output-browser`, `probe-pr-reviews-browser --contract`.
- **Expanded windows pause their covered terminals' painting and local fits.**
  `neutralizeXtermRenderStalls` returns an app-owned pause setter; intersection
  observer writes remain ignored. `syncTerminalRenderVisibility` applies the
  `layoutSlice.poppedWindow` policy on pop, handoff, restore, and view creation.
  Covered terminals still parse/ACK every byte and adopt follower geometry;
  reveal flushes deferred renderer sizing, fits, and repaints current output
  at once. Unchanged WebGL fits skip forced full redraws; DOM retains its
  repaint workaround. Gates: `probe-terminal-render-stalls` (both renderers) +
  `probe-terminal-output-browser` (real covered output, ACK, popup lifecycle).
- **xterm is pinned to the 6.1.0-beta channel** — exactly the build VS Code
  STABLE ships (their QA is the canary); 6.0.0 is a dead branch (no patches —
  all fixes land in 6.1.0-beta.*, which becomes 7.0). The set and its VS
  Code tag: `test/fixtures/xterm-vscode-stable.json`, written by
  `scripts/sync-xterm-from-vscode.mjs <tag>` (builds matched by gitHead).
  Bump ALL together (the FE and the server mirror must parse identically);
  gate: the `@xterm/*` row below (#5893 is an open
  DOM-renderer emoji regression in the beta line; not present at beta.285 with
  SF Mono). Rename hazard (burned at beta.285): `coreMouseService` →
  `mouseStateService` (public, NO underscore) and mouse-event synthesis moved
  to `_mouseService._triggerMouseEvent` — `terminalCoreMouseService` /
  `triggerTerminalMouseEvent` (terminals.js) and terminal-screen.js keep every
  known name in fallback chains so a version hop degrades instead of breaking;
  `probe-xterm-internals` lists the files on private fields.
- **WebGL renderer is opt-in** (`REPORT_VIEWER_WEBGL=1` → `/api/config`
  `.webglTerminals` → `enableWebglRenderer`, terminals.js): canvas rendering
  bypasses the zoom-pair raster-staleness class entirely and cuts repaint CPU
  ~3×. The addon has NO automatic fallback — on context loss (GPU
  reset/sleep-wake/context-limit) the FE disposes it and that terminal reverts
  to the DOM renderer (the will-change layerization still covers that path);
  context-creation failure falls back the same way. `clearTextureAtlas` is
  gated to DOM-renderer views (under webgl it re-rasterizes the whole glyph
  atlas per repaint and trips the shared-atlas bug xterm.js#6018). Probes must
  NOT assert `.xterm-rows` text under webgl (rows stay empty; the canvas is
  the output): smoke's "terminal painted" signals are renderer-agnostic, and
  `REPORT_VIEWER_WEBGL=1 npm run smoke` is the flag-on variant (adds a check
  pinning that webgl is actually active, not silently fallen back).

## Regression probes
`scripts/probe-all.sh` runs every terminal probe (`test/probes.json`
`terminalSuite`); there is one host mode since 4.14 (a set `MODES` is ignored).
The rows below name the narrow set per file. All must pass. Assertions about
what a viewer SEES go through `renderThrough` (probe-lib); raw-byte scans are
vacuous against serialized snapshots, and `numbersIn` matches at most 6 digits
(probe tokens stay ≤6).

## Native pty module
The pty package (5.25b), `scripts/eval-node-pty.mjs` and the 5.25a verdict:
[docs/reference/native-pty-module.md](../reference/native-pty-module.md).

## Upgrading and rolling back
- **Legacy dtach entries** (4.13 migrates, 4.14 removed the host): an entry
  with `host` `"dtach"` or none is probed with `dtachMasterAlive` on
  `dtachSocketForId` (`LEGACY_DTACH_SOCKET_DIR`, the old `<state>/dtach`: a wrong
  path reads as dead and would respawn a second shell over a live master).
  Alive, it is **read-only** (`readOnly:"dtach"`, `markLegacyDtachReadOnly`):
  listed and viewable, never attached, respawned, written or closed (input,
  close and `/signal` refused like a foreign one, with `LEGACY_DTACH_NOTICE`),
  its entry written back with host `"dtach"` so 4.13 re-attaches it; a restart
  after its master ends migrates it. Unknown (below) also spawns nothing and
  refuses a close. Setting `SCRIPTORIUM_DTACH` or `SCRIPTORIUM_PTYHOST` only
  warns (removed rows).
  `test/unit/dtach-residue.test.mjs` pins what dtach code may remain.
- **Upgrading**: a restart re-adopts live daemons. A legacy dtach entry whose
  master is proven dead (`dtachMasterAlive` false: ENOENT, ENOTDIR, ENOTSOCK or
  ECONNREFUSED, at boot or on view) migrates to ptyhost with no spawn at boot:
  once per boot the file is first copied to `backups/terminals.json.v2.<ts>`
  (the bytes the load read until the boot probes settle, then the file as it
  is; never restore it over live state without the owner), the entry gets
  `migratedFrom:"dtach"`, one `[terminals] migrated dtach→ptyhost` line is
  logged, and its next view spawns one daemon over the same transcript with the
  fresh-shell reset; an agent resumes through recovery. A timeout or any other
  connect error (EACCES, EMFILE: null) stays legacy and re-probes on view.
- **Foreign hosts**: an unknown `host` is a newer build's entry: listed,
  viewable (its transcript replays) and read-only. It is never spawned,
  respawned, hibernated, recovered or killed; input, close (409
  `read-only`) and `/signal` are refused; it is written back verbatim.
- **Protocol range (5.12)**: a HELLO `v` outside `PTYHOST_MIN_COMPATIBLE..
  PTYHOST_PROTOCOL_VERSION` (`ptyhost-protocol.js`, both 1;
  `hostProtocolSupported` at both `terminal-host.js` sites) blocks the session
  for the boot (`blockHostProtocol`; `hostVersionBlocked`, `hostProtocol`): its
  daemon keeps capturing, viewers get the disk snapshot and `host-blocked`
  (`ready.hostBlocked`), input/key an immediate `input-refused` (no buffer, no
  1013); summary and `/api/diagnostics` carry `hostProtocol`; one fyi system
  card (`ptyhost-host-blocked`, after restore, no OS push) lists them. Evolve
  by additive HELLO fields (`host-protocol.js` header). The preflight warns
  ([service.md](service.md#restart-preflightjs)). Seam:
  `SCRIPTORIUM_TEST_PTYHOST_HELLO_V` -> `--test-hello-v` (probe mode, never
  the default state dir).
- **Rolling back** to any post-P5 build is safe for migrated entries: they are
  ordinary ptyhost entries every post-P5 build reads, so no backup restore.
  4.14 back to 4.13 changes no state (4.13 re-attaches a live legacy master).
  A build before 4.13 coerces a foreign host to dtach and `dtach -A`s a SECOND
  shell onto its transcript. Past P5 itself, live ptyhost sessions are treated
  as dtach the same way: `pkill -f ptyhost.js` first (after confirming no wanted sessions), or roll forward.
  Socket-alias variant (0.6): an older server judges a `/tmp/ptysock-<uid>-…`
  alias daemon (long-path state dirs only, never the live one) dead and
  respawns a second shell: `pgrep -f "/tmp/ptysock-$(id -u)-"`, confirm none is
  wanted, `pkill` it first. Past the 64MB frame raise, an older deframer
  rejects a HISTORY over 16MB and that attach loops until roll-forward.

## Known residuals
By design: a daemon SIGKILL/reboot kills its shell (exit is
crash-marked when detected mid-session; after a reboot the next view respawns
a fresh shell over the kept history); reconnect scrollback depth
is bounded by the mirror's scrollback setting (20,000 rows by default; tune
`REPORT_VIEWER_SCREEN_SCROLLBACK` deliberately); ~35-50MB RSS per ptyhost daemon
(`--max-old-space-size=64`), more after a big HISTORY until a GC (an idle
one may not run one) and a macOS reclaim minutes later
([ptyhost-history-cache.md](../reference/ptyhost-history-cache.md#memory)).

## Verification gates

Run the row for what you touched, nothing more. A `↳` row narrows the nearest non-`↳` row above it: with a leading `+` it runs on top of that row's gate, without one it replaces it. A reference to a `↳` row means its full gate, its parent's included. This table is the authoritative gate list for these files (where an inline "Gate:" in the text above differs, the row here wins); the rows every area shares (lint, `gate:fe`, a new module, these guides) are in the root [CLAUDE.md](../../CLAUDE.md). A new module or probe adds its row here.

| touched | gate | cost |
|---|---|---|
| `ptyhost*.js`, `transcript-lib.js`, `terminal-screen.js`, terminal half of `server.js` | `scripts/probe-all.sh` + `probe-unit.sh child-env` (no `config.js` in `ptyhost.js`'s graph) | ~14 min |
| ↳ lazy seeding (seed state, promotion, `mirrorForRead` consumers, `agent-done-confirmation.js` read path) | + `probe-agent-done-confirmation` (unit) + `scripts/probe-all.sh lazy-seed demand-first respawn-modes shutdown-fast` + `npm run probe:pr-reviews` | ~100s + ~3 min |
| ↳ the viewer demand gate (item 10b: the demand FIFO in `terminal-screen.js`, the host's begin/end points and boot hold, the budget's `held()`, the read-start checks in `agent-activity.js` and `plugin-core.js` `readFrameOf`/resume) | + `probe-mirror-demand` (pure; unit tier: head priority, FIFO, per-screen tenure and bar, boot hold, byte identity, no reentrancy, the park bound, the gate-off negative self-test; a mirror that never resumes fails a named check) + `scripts/probe-all.sh demand-first lazy-seed shutdown-fast` (`demand-first`: nine boots, stopped daemons, every release path incl. the release at snapshot sent, the idle poke, no demand for a displayed re-splice, the Reviews composer read's typed-since-read check, the kill switch as its negative self-test) + `probe-agent-activity-waiting` (cases Q-S: the post-signal fence, dialog sightings and the gone-sample span measured from the read's start) + `npm run probe:pr-reviews` + `probe-config-env` (the hold's truth table) | ~2s + ~2 min + ~0.5s + ~100s |
| ↳ `terminal-screen.js` (the escape-sequence tail tracker, `whenParsed()`, the parse-activity counter, `readFrame()`) | + `probe-screen-tracker` (pure; unit tier: `readFrame()`, differential vs the legacy per-candidate scan, state compared after every push, a sticky-`/y` negative self-test, + a same-run ≥5x speed ratio over the legacy scan on OSC-dense input, which catches a revert to the quadratic loop) + `probe-mirror-seed-budget` (pure; unit tier: U10 `whenParsed()`, U11 `fail()`, U12 the parse-activity counter) | ~1s + ~0.4s |
| ↳ geometry/controller handoff across a restart (HELLO size adoption, the restoration claim) | + `probe-restart-seamless-browser --quick` (two pages keep the controller and the pty size across a restart; a reconnect >60s after its drop demotes) | ~60s |
| ↳ `terminal-registry.js`'s `saveTerminalRegistry`/`readTerminalRegistry`/`loadTerminalRegistry` (`terminals.json` atomic write, corrupt-file quarantine, the newer write-through) | + `probe-registry-atomic` + the state-files row in [state-files.md](state-files.md#verification-gates) | ~15s |
| `terminal-registry.js` | `probe-terminal-registry` (unit tier) + `probe-registry-atomic` + `scripts/probe-all.sh signal-spool ptyhost-restore dtach-migrate` | ~0.1s + ~40s |
| ↳ the restore host mapping (`restoredHostKind`), `migrateDeadDtachSession`, the foreign read-only guards | + `scripts/probe-all.sh dtach-migrate ptyhost-restore registry-atomic respawn-modes lazy-seed` | ~3 min |
| `terminal-host.js` | `scripts/probe-all.sh` + `node --test test/unit/dtach-residue.test.mjs` + `npm run gate:fe` + `REPORT_VIEWER_WEBGL=1 npm run smoke` (+ `probe-restart-seamless-browser --quick` for geometry/controller handoff across a restart) + `probe-platform-sites` (its sync `ps` in `rediscoverPtyhostSessions` and the daemon kills, 4.12, evaluated with stubbed free names: a new free name there needs a stub) + `probe-diagnostics` (`terminalDiagnostics`) | ~14 min |
| ↳ `terminalEnv`/`terminalHostEnv`, `TERMINAL_PATH` (what a shell inherits; `childEnv`: + its [foundation](foundation.md#verification-gates) row), the transcript/dir modes | + `scripts/probe-all.sh terminal-env` (a real shell under an `npm start`-shaped server env shows no secret, env-file key, `PORT`/`REPORTS_DIR`, `npm_*`/`INIT_CWD`, inherited `REPORT_VIEWER_*` or `node_modules/.bin`, keeps `REPORT_VIEWER_SIGNAL_URL`/`_BIN_DIR`, nvm's stand-in works; transcript 0600, state dir 0700, and boot re-tightens a widened state dir, transcripts dir and transcript; the agent binaries: a missing `claude` is 127 with the not-found line and a fake on PATH runs, `codex --version` past a foreign `.viewer-bin` runs the fake with no loop, a user `agent` runs untouched with no Cursor CLI) | ~20s |
| ↳ hibernate/wake (`hibernateTerminalSession`, `wakeTerminalSession`, the `hibernatedAt` guards in attach/connect/input/restore) | + `node scripts/probe-review-hibernate.mjs` + `probe-terminal-registry` + `scripts/probe-all.sh idle-hibernate ptyhost-restore lazy-seed respawn-modes` | ~25s + ~3 min |
| ↳ the protocol range (`ptyhost-protocol.js`'s constants, `src/server/terminals/host-protocol.js`, `blockHostProtocol`, `--test-hello-v`, the frames, card and `hostProtocol` in `server.js`) | + `scripts/probe-all.sh ptyhost-version` (a v99 daemon in the probe dir; its header lists each check) + `probe-terminal-output-browser` + `npm run probe:pr-reviews` + `probe-restart-preflight` | ~10s + ~6 min |
| ↳ the socket path budget (`config.js` `ptyhostSockDir`, `ensureSockAlias` and the socket-path forms in `terminal-host.js`, `ptyhost.js`'s exit 12 and listen-error kill) | + `scripts/probe-all.sh ptyhost-long-path` (in the bare run too; a ≥120-byte state dir through the alias, a wiped alias healed, exit 12, the listen-error kill, 103 bytes staying direct: its header lists each check) + `probe-config-env` (the `ptyhostSockDir` truth table, exactly-103 included, and probe-lib's mirror of it) + `probe-leak-monitor` (attribution by `--transcript`) | ~35s + ~10s + ~1s |
| `scripts/eval-node-pty.mjs`, `.github/workflows/node-pty-eval.yml` | `probe-eval-node-pty` (unit tier: the spec parser, the refusal) + a run of it in a worktree with its own install | ~0.1s + ~10s |
| `terminal-output-flow.js` | `probe-terminal-output-flow` + `probe-terminal-output-browser` | ~3s |
| `mirror-seed-budget.js` | `probe-mirror-seed-budget` (unit tier) + `scripts/probe-all.sh lazy-seed demand-first ptyhost-restore` | ~0.4s + ~60s |
| `src/server/terminals/hibernation.js`, `agent-process.js` `psTreeHibernationVerdict`, the `/hibernate` and `/wake` routes, the caps in `POST /api/terminals` | `node --test test/unit/terminal-hibernation.test.mjs test/integration/terminals.test.mjs` + the hibernate/wake row + `scripts/probe-unit.sh config-schema env-example` + `probe-hibernate-browser` | ~1s + ~3 min |
| `src/server/terminals/retention.js`, `transcript-lib.js` `trimTranscriptAtRest`, the retention hooks in `terminal-host.js` | `probe-retention` (unit) + `scripts/probe-all.sh retention-transcripts registry-atomic ptyhost-rediscovery` + the lazy-seeding and hibernate/wake rows | ~1s + ~2 min |
| `src/server/terminals/mirror-budget.js`, its `server.js` wiring | `node --test test/unit/mirror-budget.test.mjs` + `scripts/probe-all.sh mirror-evict budget-legacy-boot` + `scripts/probe-unit.sh config-schema env-example` + `probe-diagnostics` + the lazy-seeding row | ~1s + ~1 min + ~5s + ~70s |
| `agent-done-confirmation.js` | `probe-agent-done-confirmation` (pure: `decidePendingDone` + the scheduler over injected timers; unit tier) + the lazy-seeding row above | <1s + the lazy-seeding row |
| the `@xterm/*` versions in `package.json` (all together; only a VS Code-stable 6.1.0-beta build) | `probe-xterm-{pins,internals}` (unit) + `scripts/probe-all.sh` (the server mirror is `@xterm/headless`) + `npm run gate:fe` + `REPORT_VIEWER_WEBGL=1 npm run smoke` + `probe-terminal-{render-stalls,render-focus,input-focus,output-browser}` + an emoji/spinner screenshot compare | ~10 min + ~1 min |

The browser viewer (`public/js/terminals.js`, `public/js/core/util.js`) is gated
in [public/js/CLAUDE.md](../../public/js/CLAUDE.md#verification-gates):
`npm run gate:fe` + `probe-terminal-{render-stalls,render-focus,input-focus,output-browser}`.
