// core/terminal-socket.js — the terminal socket client both terminal views
// share (4.35): the workspace windows (terminals.js) and a Reviews session
// (pr-review-terminal.js). It runs on core/ws-reconnect.js (one current socket,
// the caller's backoff, the server-restart wiring) and owns the terminal half
// of the protocol, so a protocol change is made once:
//   - the URL, /api/terminals/<id>/socket?outputAck=1;
//   - the inbound types: data (the replay, then live output), ready (its
//     bootId noted with core/server-restart.js before onReady), geometry,
//     terminal, state, notice, exit, host-blocked and input-refused (5.12: a
//     daemon of a protocol this server does not speak; ready may carry the
//     same state as hostBlocked); any other type is ignored;
//   - output-ack flow control: each data frame is written to xterm and
//     acknowledged once, with its UTF-16 length, only after xterm parsed it and
//     only on the socket it came from while that socket is still current.
//     Bounding unacknowledged output keeps xterm's 50 MB write limit
//     unreachable, also while Chrome throttles a background tab;
//   - the replay: a socket's first data frames (more:true until the last) are
//     its replay. onReplayParsed fires once, when THIS socket's final replay
//     chunk has parsed, so a superseded socket's late parse never lifts the
//     input gate of the socket that replaced it.
// Outbound frames (input, key, resize) stay the callers' own, through send().
//
// createTerminalSocket({
//   terminalId,
//   write(data, done),  // xterm's write, called per frame (a probe may swap
//                       // terminal.write); done may run twice, since a resize
//                       // flush revisits a completed callback: one credit per frame
//   backoff, restart, resetOnOpen, beforeReconnect, // as createReconnectingSocket
//   onSocket(ws), onOpen(ws),
//   onOutput(frame, ws),  // a data frame, before it is written;
//                         // frame = { data, isReplay, replayDone }
//   onReplayParsed(ws),   // this socket's final replay chunk parsed (before its ack)
//   onParsed(frame, ws),  // a data frame parsed (after its ack)
//   onReady(msg, ws), onGeometry, onTerminal, onState, onNotice, onExit,
//   onHostBlocked, onInputRefused,
//   onClose(event, { announced, opened }, ws),  // after noteSocketClosed;
//                         // opened = this socket had opened; false = no reconnect
// }) -> { connect(), send(msg) (true = sent on an OPEN socket), resetBackoff(),
//         dispose(), socket (getter) }

import { noteServerBootId } from "./server-restart.js";
import { createReconnectingSocket } from "./ws-reconnect.js";

export function terminalSocketUrl(terminalId) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/terminals/${encodeURIComponent(terminalId)}/socket?outputAck=1`;
}

export function createTerminalSocket({
  terminalId,
  write,
  backoff,
  restart,
  resetOnOpen,
  beforeReconnect,
  onSocket,
  onOpen,
  onOutput,
  onReplayParsed,
  onParsed,
  onReady,
  onGeometry,
  onTerminal,
  onState,
  onNotice,
  onExit,
  onHostBlocked,
  onInputRefused,
  onClose,
}) {
  // Per socket, reset for each new one: ws-reconnect delivers only the
  // current socket's events, so these always describe it.
  let opened = false;
  let awaitingReplay = true;
  const handlers = new Map([
    ["geometry", onGeometry],
    ["terminal", onTerminal],
    ["state", onState],
    ["notice", onNotice],
    ["exit", onExit],
    ["host-blocked", onHostBlocked],
    ["input-refused", onInputRefused],
  ]);

  function handleData(message, ws) {
    const isReplay = awaitingReplay;
    const replayDone = isReplay && !message.more;
    if (replayDone) awaitingReplay = false;
    const frame = { data: message.data, isReplay, replayDone };
    onOutput?.(frame, ws);
    let parsed = false;
    write(message.data, () => {
      if (parsed || conn.socket !== ws) return;
      parsed = true;
      if (replayDone) onReplayParsed?.(ws);
      if (ws.readyState === WebSocket.OPEN && message.data.length) {
        ws.send(JSON.stringify({ type: "output-ack", chars: message.data.length }));
      }
      onParsed?.(frame, ws);
    });
  }

  const conn = createReconnectingSocket({
    url: () => terminalSocketUrl(terminalId),
    backoff,
    restart,
    resetOnOpen,
    beforeReconnect,
    onSocket(ws) {
      opened = false;
      awaitingReplay = true;
      onSocket?.(ws);
    },
    onOpen(ws) {
      opened = true;
      onOpen?.(ws);
    },
    onMessage(message, ws) {
      if (message.type === "data") {
        if (typeof message.data === "string") handleData(message, ws);
      } else if (message.type === "ready") {
        noteServerBootId(message.bootId);
        onReady?.(message, ws);
      } else {
        handlers.get(message.type)?.(message, ws);
      }
    },
    onClose: (event, announced, ws) => onClose?.(event, { announced, opened }, ws),
  });

  return {
    connect: conn.connect,
    send(message) {
      const ws = conn.socket;
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(message));
      return true;
    },
    resetBackoff: conn.resetBackoff,
    dispose: conn.dispose,
    get socket() {
      return conn.socket;
    },
  };
}
