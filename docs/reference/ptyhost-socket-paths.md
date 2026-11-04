# ptyhost socket paths (the 103-byte budget)

Moved verbatim from [terminal-backend.md](../agents/terminal-backend.md#socket-paths-the-103-byte-budget)
(phase 5 increment 5.12, to fit its size cap); that doc owns it and its gate row.

A unix socket path may be at most 103 bytes on macOS (`sun_path` is 104 with
its NUL; Node's `listen` gives `EINVAL` past it). `config.js`
`ptyhostSockDir` decides where daemon sockets are named, as a pure function of
the state dir, so an install never switches forms: in `PTYHOST_DIR` itself
when `<PTYHOST_DIR>/<13 chars>.sock` fits (the owner's live ~65-byte path,
byte-identical to before), otherwise through the alias
`/tmp/ptysock-<uid>-<sha256(STATE_DIR) first 12 hex>/ptyhost` (a deep clone, a
probe's `/var/folders` state dir). `ensureSockAlias` (`terminal-host.js`)
creates the alias dir 0700, refuses loudly unless it is a real directory this
uid owns with mode 0700 (the name is predictable and `/tmp` is shared), and
points its `ptyhost` symlink at `PTYHOST_DIR`. It runs at boot, before each
spawn and before each reconnect, so a `/tmp` cleanup heals. Binding through the
link puts the socket inode in `PTYHOST_DIR`, so state stays in the state dir.
Only `--sock` takes the alias form: `--transcript` and `--pidfile` keep the
state-dir paths, so `pkill -f <stateDir>` still ends the daemon and
`leak-monitor.js` attributes it by `--transcript`. Liveness, rediscovery,
hibernate and close accept either the configured path or the `sock` the
daemon's own `pid.json` records. `ptyhost.js` exits 12 on a `--sock` over 103
bytes before it spawns the pty; on a listen error it SIGKILLs the pty before
exiting (the shell is spawned first, and one that ignores SIGHUP outlived the
master's hangup). Each boot logs `[ptyhost] socket dir <path> (<n> bytes;
alias|direct)`, where `<n>` is a socket path's length in that dir. The alias
prefix is deliberately not `rv-` (leak-monitor's Clean up kills `rv-` temp
dirs). A legacy dtach entry's socket stays `<state>/dtach/<id13>.sock`
(read only by its liveness check).
