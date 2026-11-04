// @ts-check
// core/ws-reconnect.js — the one reconnect loop behind the page's long-lived
// WebSockets (workspaces channel.js, WAKE wake/model.js, notifications/transport.js,
// and, through core/terminal-socket.js, both terminal views since 4.35).
// It owns: one current socket per instance (connect() closes a superseded one
// still connecting/open first, and every event of a socket that is no longer
// current is dropped), JSON frame parsing (a bad frame is skipped silently),
// the backoff timer, and the core/server-restart.js wiring every caller shared:
// a close calls noteSocketClosed FIRST, an announced close registers the
// server-back connect, the backoff timer re-arms with the same delay while
// restartHoldsReconnect(key), and a close whose socket a synchronous server-back
// connect already replaced arms no fallback. Nothing connects until connect().
//
// createReconnectingSocket({
//   url,            // string or () => string, read at every connect
//   backoff,        // (attempts) => ms; attempts counts schedules since the
//                   // last reset (1 on the first); the delay is computed once
//                   // per schedule and reused when a restart hold re-arms it
//   restart,        // { key, priority, allowed? }: server-restart key; priority
//                   // is a RESTART_PRIORITY value or () => one, read at the
//                   // close; allowed() (default: always) gates both the
//                   // registration and the server-back connect itself
//   resetOnOpen,    // default true: an open resets attempts; false = the caller
//                   // calls resetBackoff() on its own proof (the Reviews attach)
//   onSocket(ws),   // each new socket, synchronously, before any of its events
//   onOpen(ws), onFrame(event, ws) (every frame, before parsing),
//   onMessage(msg, ws) (parsed JSON),
//   onClose(event, announced, ws): runs after noteSocketClosed, before the
//                   // restart registration; return false = no reconnect at all
//   onConnectError(),  // the WebSocket constructor threw (then backoff)
//   beforeReconnect(ws) // optional, when a backoff timer fires outside a
//                   // restart hold: return (or resolve) false to skip that
//                   // connect; ws is the socket whose close scheduled it. A
//                   // plain (non-promise) answer connects synchronously.
// }) -> { connect(), send(msg), resetBackoff(), dispose(), socket (getter) }
//
// connect() returns the new socket (null if the constructor threw); send()
// JSON-encodes and sends only on an OPEN socket, swallowing a send error (the
// close handler reconnects); dispose() stops the timer, drops the restart
// registration and closes the socket without any reconnect.

import {
  cancelRestartReconnect,
  noteSocketClosed,
  reconnectAfterRestart,
  restartHoldsReconnect,
} from "./server-restart.js";

export function createReconnectingSocket({
  url,
  backoff,
  restart,
  resetOnOpen = true,
  onSocket,
  onOpen,
  onFrame,
  onMessage,
  onClose,
  onConnectError,
  beforeReconnect,
}) {
  let socket = null;
  let timer = null;
  let attempts = 0;
  let disposed = false;
  const restartAllowed = () => !restart.allowed || restart.allowed();

  function connect() {
    if (socket && socket.readyState < WebSocket.CLOSING) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    let ws;
    try {
      ws = new WebSocket(typeof url === "function" ? url() : url);
    } catch {
      onConnectError?.();
      schedule(null);
      return null;
    }
    socket = ws;
    onSocket?.(ws);
    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      if (resetOnOpen) attempts = 0;
      onOpen?.(ws);
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws) return;
      onFrame?.(event, ws);
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      onMessage?.(msg, ws);
    });
    ws.addEventListener("close", (event) => {
      if (socket !== ws) return;
      const announced = noteSocketClosed(event);
      if (onClose?.(event, announced, ws) === false) return;
      if (announced && restartAllowed()) {
        const priority = typeof restart.priority === "function" ? restart.priority() : restart.priority;
        reconnectAfterRestart(restart.key, priority, reconnectAfterServerBack);
      }
      // Once the server is back that connect is synchronous: no fallback over it.
      if (socket !== ws) return;
      schedule(ws);
    });
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {
        /* the close handler reconnects */
      }
    });
    return ws;
  }

  // The server-back connect (core/server-restart.js). Idempotent: a socket
  // already connecting or open (a fallback timer won) stays.
  function reconnectAfterServerBack() {
    if (disposed || !restartAllowed()) return null;
    if (socket && socket.readyState < WebSocket.CLOSING) return null;
    clearTimeout(timer);
    timer = null;
    return connect();
  }

  function schedule(ws) {
    if (disposed || timer) return;
    attempts += 1;
    const delay = backoff(attempts);
    const fire = () => {
      timer = null;
      // Inside a restart window the queued server-back connect owns this
      // reconnect; dialing the refused port only earns Chrome's throttle.
      if (restartHoldsReconnect(restart.key)) {
        timer = setTimeout(fire, delay);
        return;
      }
      if (!beforeReconnect) {
        connect();
        return;
      }
      const go = beforeReconnect(ws);
      if (typeof go?.then !== "function") {
        if (go !== false) connect();
        return;
      }
      void go.then((answer) => {
        if (answer !== false && !disposed) connect();
      });
    };
    timer = setTimeout(fire, delay);
  }

  return {
    connect,
    send(msg) {
      if (socket && socket.readyState === 1) {
        try {
          socket.send(JSON.stringify(msg));
        } catch {
          /* the close handler will reconnect */
        }
      }
    },
    resetBackoff() {
      attempts = 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      timer = null;
      cancelRestartReconnect(restart.key);
      const current = socket;
      socket = null;
      current?.close();
    },
    get socket() {
      return socket;
    },
  };
}
