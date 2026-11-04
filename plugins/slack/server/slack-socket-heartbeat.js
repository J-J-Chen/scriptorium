// @ts-check
// Liveness watchdog for the hand-rolled Slack Socket Mode WebSocket.
//
// We don't use @slack/socket-mode — server.js opens the wss URL from
// apps.connections.open directly with the `ws` client. Slack gives us no
// application-level keepalive we can see as a `message`, and a half-open TCP
// connection (laptop changes networks; the old interface goes away) stays
// "ESTABLISHED" locally forever, so realtime push silently dies with no close
// event (the 2026-06-15 stranded-socket incident). We watch for that.
//
// The load-bearing detail this module gets right (and the old inline version
// got wrong, causing the reconnect churn): Slack's server sends periodic
// keepalive **ping** control frames, and that inbound ping is the PRIMARY
// proof-of-life — the official client's `serverPingTimeout` is built on
// receiving them. The old code listened only for `pong` (a reply to OUR ping)
// and `message` (a real event); on a quiet workspace Slack sent neither, so a
// perfectly live socket was terminated every ~heartbeat and reconnected in a
// loop. We now count ANY inbound frame — message, pong, OR ping — as liveness,
// and declare the socket dead only after `deadMs` of TOTAL inbound silence,
// comfortably above Slack's server-ping cadence so one missed keepalive on a
// healthy link never triggers a false reconnect. We still send our own ping
// each interval as a secondary probe (its pong also refreshes liveness, and it
// prods a peer that has gone quiet).
//
// Timing is injectable (now/setInterval/clearInterval) so the policy is unit
// testable with a fake ws + fake clock — see plugins/slack/probes/probe-slack-heartbeat.mjs.
//
// `appPingFrame` (optional): a text frame also sent each interval. The Slack
// events relay (slack-events-relay.js) never pings first; its Worker answers
// both our protocol ping and the application ping ({"type":"ping"} ->
// {"type":"pong"}, its WebSocket auto-response), neither waking its Durable
// Object (verified under workerd: probe-slack-relay-wrangler/-workerd). Both go
// out each interval and either answer counts as liveness, so the link survives
// a hop that swallows one kind. Socket Mode passes none. `label` names the
// transport in the log lines.
//
// `onStale` (optional) is told about a stale socket just BEFORE this module
// terminates it (server.js restarts the event-delivery monitor's healthy span
// there). It can only observe: the terminate itself always happens here, even
// when the hook throws, so no caller can drop the half-open repair.
export function attachSlackHeartbeat(ws, opts = {}) {
  const intervalMs = opts.intervalMs ?? 25000;
  const deadMs = opts.deadMs ?? 45000;
  const now = opts.now ?? Date.now;
  const setIntervalFn = opts.setInterval ?? setInterval;
  const clearIntervalFn = opts.clearInterval ?? clearInterval;
  const onStale = typeof opts.onStale === "function" ? opts.onStale : null;
  const appPingFrame = typeof opts.appPingFrame === "string" && opts.appPingFrame ? opts.appPingFrame : null;
  const log = opts.log ?? (() => {});
  const label = typeof opts.label === "string" && opts.label ? opts.label : "Slack Socket Mode";
  const terminateStale = () => {
    try {
      onStale?.();
    } catch (error) {
      log(`${label}: stale-socket hook failed: ${error?.message || error}`);
    }
    try {
      ws.terminate(); // -> 'close' -> the caller's reconnect
    } catch {
      /* already gone; the close handler reconnects */
    }
  };

  let lastInboundAt = now();
  const markAlive = () => {
    lastInboundAt = now();
  };
  ws.on("pong", markAlive); // reply to our probe ping
  ws.on("ping", markAlive); // Slack's own server keepalive — the primary signal
  ws.on("message", markAlive); // any enveloped frame also proves the link is live

  const timer = setIntervalFn(() => {
    if (now() - lastInboundAt > deadMs) {
      log(`${label}: no inbound frames for >${Math.round(deadMs / 1000)}s — terminating stale socket.`);
      terminateStale();
      return;
    }
    try {
      ws.ping();
      if (appPingFrame) ws.send(appPingFrame);
    } catch {
      /* write failed on a dead socket; next tick declares it dead */
    }
  }, intervalMs);
  timer.unref?.();
  ws.on("close", () => clearIntervalFn(timer));

  // exposed for tests / callers that want to force-refresh or stop early
  return { markAlive, stop: () => clearIntervalFn(timer) };
}
