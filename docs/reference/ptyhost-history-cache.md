# ptyhost HISTORY cache

Split out of [terminal-backend.md](../agents/terminal-backend.md#capture-seeding-the-mirror-and-the-daemon-link-server-side)
(its HISTORY-burst invariant; phase 5 increment 5.21, to fit its size cap);
that doc owns it and its gate row (`ptyhost*.js`, `transcript-lib.js`:
`scripts/probe-all.sh`).

## The cache
The framed HISTORY a daemon (`ptyhost.js` `getHistoryFrame`) sends at each
connect is byte-identical for every client until the next append or trim, so
it is cached, keyed on `(totalWritten, trimGen)`: a reconnect storm costs one
`socket.write` of a shared buffer instead of re-reading the transcript and
re-composing the tail per connect (the GC thrash half of the 2026-06-23 spin).
The cached frame's endOffset is the `totalWritten` of the HELLO written in the
same synchronous connect turn, which keeps the splice gapless. HISTORY is never
streamed from disk: that would break the same-turn HELLO+HISTORY splice.

A compose allocates the frame once: `transcript-lib.js` `readTailReplay` reads
the kept tail straight into the frame's buffer, after its 13-byte head, and
only the discarded prefix plus the cut's 4 KiB search window goes through a
scratch read (the mode prelude scans it). It is byte for byte the prelude and
tail `composeTailReplay` gives on the whole file. Before 5.21's review a
compose made four tail-sized copies (the file read, the tail concat, the
offset concat, the frame), three of them garbage at once.

## The release (5.21)
Kept for the daemon's whole life, a tail-cap-sized frame stayed resident in
every daemon. Now each send of it (`sendHistory`, `socket.write(frame, cb)`)
is counted in the cache entry until it settles, once, on whichever comes
first: the write callback (drained, or failed: a socket destroyed mid-send
calls it with an error) or the socket's `close`. Node runs that failed
callback before `close`, so the close listener is a backstop no probe can
tell apart. Each settle restarts the daemon's one unref'd timer, and when it
fires the frame is dropped unless a send of it is still pending (that send's
own settle restarts it), so the frame goes once no send of it has been
pending for the TTL. Never at the write itself: a frame still queued on a
socket is pinned by it, so releasing it then would free nothing and make the
next connect compose a second copy.

- A cache hit still queued on a client that has not drained it holds the
  frame past an earlier send's TTL. A settle for a frame no longer cached (a
  newer one replaced it, or it was released) changes nothing, so a superseded
  link's late settle can't count against the newer frame's sends. The timer
  holds nothing: when it fires, the pending count alone decides.
- The TTL is 30 s. A reconnect inside it, or while a send is pending, is a
  cache hit; one after it recomposes from disk: correct either way, slower,
  and it can cost memory ([Memory](#memory)).
- The release logs one `history cache released (<bytes> bytes, unused <ms>
  ms)` line to the daemon's log, `STATE_DIR/ptyhost/<id>.log` (its stdout and
  stderr), and each attach line ends `cache hit` or `cache miss`.
- Probe seam: `SCRIPTORIUM_TEST_HISTORY_CACHE_TTL_MS` (alias
  `REPORT_VIEWER_TEST_HISTORY_CACHE_TTL_MS`; shell env only, a whole number of
  ms in 1..2^31-1). `terminal-host.js` reads it only in probe mode off the
  default state dir and passes it to each new daemon as
  `--history-cache-ttl-ms <ms>` (`spawnPtyhostDaemon` `testHistoryCacheTtlMs`).
  The daemon reads no config: an absent flag, or one that is not a whole number
  in that range, is 30 s.
- Rollout: `ptyhost.js` and `transcript-lib.js` are read from disk at each
  spawn, so a daemon spawned after the merge has the release and the one-copy
  compose (30 s: an old server passes no flag); a live daemon keeps its code
  until its shell exits. The protocol is unchanged. Rolling back leaves the
  daemons spawned in between releasing, which is harmless.
- `probe-bighistory` pins it (its header lists each check) with a 200 ms TTL.
  Before any boot: the one-copy compose against `composeTailReplay` (edge
  cases and a seeded fuzz); source tripwires for the TTL parse (verbatim), for
  `settleHistorySend` returning before the count and the timer on a frame no
  longer cached, and for the seam's probe-mode guard; a daemon spawned
  without the flag hits its cache 1.5 s after a drained send, then releases
  once, `unused 30000 ms`, 30 to 30.75 s after that attach, its client still
  attached and reading (it idles beside the rest and is checked last: the
  probe takes about 33 s; a frame that small never fills the socket, so only
  the write callback, never a `drain` event, can settle it); and a bare daemon
  queuing one 16 MiB frame on three clients that never read (a miss, two hits)
  grows its RSS by about one frame (a copy per send or at the compose: 1.85x;
  pre-5.21's compose: 3.8x). Then: the
  server's attach releases; a client that never reads holds the HISTORY with no
  release, and destroying it mid-HISTORY releases; a drained client that stays
  attached sees the release; a reconnect after it splices gaplessly and
  byte-identically to the transcript; a reconnect half a TTL after a drained
  send is a hit, released once; a queued hit holds the frame past the earlier
  send's TTL; a newer client (a miss) that supersedes it holds its own frame
  while queued; a third client, a hit on that frame, holds it past the TTL
  once the newer client's send has settled, so the first client's late
  settle did not count against it; a restarted server splices the released
  daemon. Over the whole daemon log, every release comes at least the TTL
  after the attach before it, and the first attach after every release is a
  miss. That a late settle also leaves the timer alone is pinned by source
  text only: it lands in the loop turn of the connect that superseded its
  client, so restarting the timer there could postpone the newer frame's
  release by that turn at most, which no probe can observe.

## Memory
Releasing the frame drops the daemon's reference; V8 frees the Buffer at its
next major GC, and macOS takes the memory back later still: libmalloc keeps a
freed block that size in the process's footprint until the system reclaims
it. In these runs most of it came back at moments shared by every daemon on
the machine, pre-5.21's included (2 to 8 minutes in, and not always at the
first of them), not at the GC itself.

A 30 MiB compose sets off a major GC itself (`external memory pressure`, then
V8's memory reducer). A compose of the default 10 MiB tail leaves too little
garbage to start one: in every idle single-attach run (5 here, 7 more in the
review's verification, 400 to 780 s each) the daemon held 38 MB to the end,
through the reclaim moments that dropped every other daemon, so no GC had
freed the released frame (two traced runs had no major GC at all). A later
compose (an attach past the TTL) brings a GC; a line of output does not (an
`echo`: no GC in the next 60 s). Pre-5.21 holds its frame for good, but its
four-copy compose sets GCs off: it settled at 30-31 MB after 3 to 6 minutes
in six of ten single-attach runs, and was still at 41-51 when the other four
ended (600 to 780 s). So an idle daemon attached once at the default tail can
sit about 7 MB above pre-5.21 (38 vs 30-31 MB) until something makes it
collect.

Measured 2026-11-03 (macOS, Node 26): scratch daemons spawned from each
tree's `ptyhost.js` and `transcript-lib.js` with the live argv
(`--max-old-space-size=64`, no TTL flag: the live 30 s), over a pre-filled
transcript and a quiet shell, 18 to 24 side by side; physical footprint
(`footprint`, MB, every 10 s), times after the first attach. "Restart" is the
server-restart pattern: the first link closes at 40 s and a second attaches at
42 s, past the TTL. Ranges span the runs (two at 30 MiB, five at 10 MiB).
"Forced GC" is the candidate below, not shipped.

| 30 MiB tail, 40 MB transcript | attach | +90 s | +3 min | +6 min | +10 min |
|---|---|---|---|---|---|
| single: before 5.21 (no release) | 154 | 154 | 123-124 | 55-56 | 55-56 |
| single: 5.21 | 65 | 65 | 55 | 25 | 25 |
| single: 5.21 + forced GC | 65 | 56 | 25 | 25-26 | 25-26 |
| restart: before 5.21 | 154 | 154 | 123-124 | 55 | 55 |
| restart: 5.21 | 65 | 102 | 63-102 | 25-64 | 25-64 |
| restart: 5.21 + forced GC | 65 | 73 | 64 | 26 | 26 |

| 10 MiB tail, 14 MB transcript | attach | +90 s | +3 min | +6 min | +10 min |
|---|---|---|---|---|---|
| single: before 5.21 | 65-66 | 65-66 | 50-64 | 30-41 | 30-41 |
| single: 5.21 | 38 | 38 | 38 | 38 | 38 |
| single: 5.21 + forced GC | 38-39 | 35-36 | 30-34 | 20-21 | 20-21 |
| restart: before 5.21 | 65-66 | 51-65 | 50-52 | 31 | 31 |
| restart: 5.21 | 38-39 | 52 | 34-51 | 21-34 | 21-34 |
| restart: 5.21 + forced GC | 38 | 38 | 30-38 | 20-31 | 20-31 |

- The re-attach peaks (at +42 s) were 154 and 65 before 5.21 (a cache hit, no
  compose), 110 and 52 with 5.21 (the rebuilt frame beside the released one,
  still allocated), 73 and 39 with the forced GC. The four-copy compose 5.21
  was first built with peaked at 198 and 66-90 there (the review's finding).
- After that re-attach 5.21 can also stay above pre-5.21: one of two 30 MiB
  runs held 64 MB to the end (pre-5.21 55), one of five 10 MiB runs 34 (31).
- Forced GC, measured and not adopted: `--expose-gc` on the daemon argv and
  `globalThis.gc?.()` right after the release, called from a frame that no
  longer holds the entry (a `const` holding it in the same frame keeps the
  frame alive through the `gc()`). The call took 1.0-4.6 ms (21 calls, 30 MiB
  included). It frees the frame, but at the default tail, attached once, the
  footprint went from 38 to 35-36 MB a minute after the release, still above
  pre-5.21's 30-31; the rest came back only at the next machine-wide reclaim.
  It lowered the re-attach peaks, but was not better everywhere: in one batch
  its two 10 MiB restart runs settled at 30-31 MB where 5.21's reached 21 and
  34. A daemon spawned by an older server would get no `--expose-gc` (a no-op
  `gc?.()`). `MallocLargeCache=0` in the daemon's env would hand freed blocks
  back at once (earlier scratch runs at 30 MiB: 17 MB after a forced GC);
  neither is done here.
