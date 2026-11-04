// Slack Socket Mode supervisor — owns the outbound WebSocket lifecycle to Slack
// (the app receives the signed-in user's own workspace events live). It owns
// EXACTLY the socket lifecycle state and nothing of the notification reader:
// frame handling, the ready/down catch-up, and the activity index all stay in
// server.js and are wired in as callbacks.
// Moved from server.js in the 2026-09 refactor (refactor-history.md).
//
// The same lifecycle also drives the Slack events relay (slack-events-relay.js),
// which speaks Socket Mode's frames: server.js picks the transport through
// getCredential/openSocketUrl (an open result may carry `wsOptions`, e.g. the
// relay's bearer header, for the WebSocket constructor), `label` names it in
// log lines, and `reconnectFloorAfterClose(code, reason)` may hold the next
// reconnect back (the relay's "replaced by another consumer" close).
//
// LOAD-BEARING ORDERING INVARIANT: restart() bumps the generation BEFORE
// terminating the old socket, so the dying socket's close handler fails
// isCurrent() and fires NO onDown — onRestart is the ONLY catch-up signal on the
// restart path. Inverting the order would fire a pointless "socket-down" sweep on
// every Connect. probe-slack-socket-supervisor pins this.

// The resilient apps.connections.open call, shared by connect() and the Connect
// route. retries:2 is load-bearing: undici pools a keep-alive connection to
// slack.com (kept warm by notification reads); a laptop sleep/wake silently kills
// the underlying TCP while it lingers in the pool, so the first reuse throws
// ECONNRESET but undici EVICTS it — the next attempt gets a fresh connection and
// succeeds. Without the retry every reconnect after a wake wasted its first
// attempt and fell into the backoff loop.
export async function openSlackSocketUrl(
  appToken,
  { fetchResilient, readResilientJson, url, timeoutMs, signal } = {},
) {
  const resp = await fetchResilient(
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${appToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      ...(signal ? { signal } : {}),
    },
    { timeoutMs, retries: 2, retryDelayMs: 400 },
  );
  const data = await readResilientJson(resp);
  const retryAfter = Number(resp.headers.get("retry-after") || data.retry_after);
  return { data, status: resp.status, retryAfter };
}

export function createSlackSocketSupervisor({
  // The credential that enables a connection ("" = none): the app-level token
  // for Socket Mode, the relay token for the relay. A change while a URL is
  // being opened discards that open.
  getCredential,
  openSocketUrl,
  WebSocketImpl,
  heartbeat,
  onFrame,
  onReady,
  onDown,
  onRestart,
  activitySnapshot,
  isSocketUrlAllowed,
  onUnsafeUrl,
  isShuttingDown,
  label = () => "Slack Socket Mode",
  reconnectFloorAfterClose = () => 0,
  now = Date.now,
  log = console,
  timeouts = {},
  // {setTimeout, clearTimeout}: server/index.js passes the realtime feature's
  // ctx.timers facade (3.20b, so the host counts and clears them); the globals
  // otherwise.
  timers = {},
}) {
  const setTimeout = timers.setTimeout ?? globalThis.setTimeout;
  const clearTimeout = timers.clearTimeout ?? globalThis.clearTimeout;
  const CONNECT_TIMEOUT_MS = timeouts.connectMs ?? 10_000;
  const HELLO_TIMEOUT_MS = timeouts.helloMs ?? 8_000;
  const RECONNECT_BASE_MS = timeouts.reconnectBaseMs ?? 1_000;
  const STABLE_MS = timeouts.stableMs ?? 60_000;

  // The socket lifecycle state (formerly held at module scope in server.js).
  let slackSocket = null; // current Socket Mode WebSocket (connecting or open)
  let connected = false; // true only after Slack's hello frame
  let reconnectTimer = null;
  let stableTimer = null;
  let attempts = 0;
  let nextAllowedAt = 0;
  let generation = 0;
  let openingGeneration = null;
  let openingController = null;
  let readyAt = 0;
  let baselineGeneration = 0;
  let activityBaseline = new Map();

  function observation() {
    return {
      ready: connected,
      readyAt,
      generation,
      activityBaseline: baselineGeneration === generation ? activityBaseline : null,
    };
  }

  // The reader owns the activity index; when it resets (identity change) it hands
  // the supervisor a fresh baseline stamped with the CURRENT generation.
  function setActivityBaseline(map) {
    activityBaseline = map;
    baselineGeneration = generation;
  }

  function scheduleReconnect() {
    if (isShuttingDown() || reconnectTimer || !getCredential()) return;
    attempts += 1;
    const delay = Math.min(
      30_000,
      RECONNECT_BASE_MS * 2 ** Math.min(Math.max(attempts - 1, 0), 5),
    );
    const effectiveDelay = Math.max(delay, nextAllowedAt - now());
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, effectiveDelay);
    reconnectTimer.unref?.();
  }

  async function connect() {
    const credential = getCredential();
    if (!credential || slackSocket || openingGeneration != null || isShuttingDown()) {
      return;
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const gen = ++generation;
    openingGeneration = gen;
    const controller = new AbortController();
    openingController = controller;

    let url;
    let wsOptions = null;
    try {
      const opened = await openSocketUrl(credential, {
        signal: controller.signal,
      });
      const { data, status, retryAfter } = opened;
      if (gen !== generation || credential !== getCredential() || isShuttingDown()) {
        return;
      }
      if (!data.ok || !data.url) {
        log.warn?.(`${label()} open failed:`, data.error || `HTTP ${status}`);
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          nextAllowedAt = Math.max(nextAllowedAt, now() + Math.ceil(retryAfter * 1000));
        }
        scheduleReconnect();
        return;
      }
      if (!isSocketUrlAllowed(data.url)) {
        log.warn?.(
          `Disabled for isolated state: refused a non-loopback ${label()} target.`,
        );
        onUnsafeUrl();
        return;
      }
      url = data.url;
      wsOptions = opened.wsOptions || null;
      nextAllowedAt = 0;
    } catch (error) {
      if (gen !== generation || isShuttingDown()) {
        return;
      }
      log.warn?.(`${label()} open error:`, error.message);
      scheduleReconnect();
      return;
    } finally {
      // A canceled generation may settle after restart has begun its replacement.
      // Only release the opening slot and controller owned by this attempt.
      if (openingGeneration === gen) {
        openingGeneration = null;
        openingController = null;
      }
    }
    if (gen !== generation || slackSocket || isShuttingDown()) return;

    let ws;
    try {
      ws = wsOptions ? new WebSocketImpl(url, wsOptions) : new WebSocketImpl(url);
    } catch (error) {
      log.warn?.(`${label()} websocket creation failed:`, error.message);
      scheduleReconnect();
      return;
    }
    slackSocket = ws;
    let openTimer = null;
    let helloTimer = null;
    const isCurrent = () => slackSocket === ws && generation === gen;
    const clearHandshakeTimers = () => {
      if (openTimer) clearTimeout(openTimer);
      if (helloTimer) clearTimeout(helloTimer);
      openTimer = null;
      helloTimer = null;
    };
    const failHandshake = (message) => {
      if (!isCurrent()) return;
      clearHandshakeTimers();
      log.warn?.(message);
      slackSocket = null;
      connected = false;
      readyAt = 0;
      try {
        ws.terminate();
      } catch {
        /* already gone */
      }
      scheduleReconnect();
    };
    openTimer = setTimeout(() => {
      failHandshake(
        `${label()} websocket did not open within ${CONNECT_TIMEOUT_MS}ms — reconnecting.`,
      );
    }, CONNECT_TIMEOUT_MS);
    openTimer.unref?.();
    ws.on("open", () => {
      if (!isCurrent()) {
        try {
          ws.terminate();
        } catch {
          /* stale connection already gone */
        }
        return;
      }
      if (openTimer) clearTimeout(openTimer);
      openTimer = null;
      heartbeat(ws); // detect half-open sockets (network changes)
      helloTimer = setTimeout(() => {
        failHandshake(
          `${label()} sent no hello frame within ${HELLO_TIMEOUT_MS}ms — reconnecting.`,
        );
      }, HELLO_TIMEOUT_MS);
      helloTimer.unref?.();
    });
    ws.on("message", (raw) => {
      if (!isCurrent()) return;
      const type = onFrame(ws, raw, gen);
      if (type === "hello" && !connected) {
        if (helloTimer) clearTimeout(helloTimer);
        helloTimer = null;
        connected = true;
        readyAt = now();
        baselineGeneration = gen;
        activityBaseline = activitySnapshot();
        clearTimeout(stableTimer);
        stableTimer = setTimeout(() => {
          if (isCurrent() && connected) attempts = 0;
        }, STABLE_MS);
        stableTimer.unref?.();
        log.log?.(`${label()} connected.`);
        // Only a restored generation needs a catch-up. It is bounded; the
        // minute-level correctness floor remains the sole broad reconstruction.
        onReady();
      }
    });
    ws.on("close", (code, reason) => {
      clearHandshakeTimers();
      if (!isCurrent()) return;
      clearTimeout(stableTimer);
      stableTimer = null;
      const wasReady = connected;
      slackSocket = null;
      connected = false;
      readyAt = 0;
      const floorMs = Number(reconnectFloorAfterClose(code, reason == null ? "" : String(reason)));
      if (floorMs > 0) nextAllowedAt = Math.max(nextAllowedAt, now() + floorMs);
      scheduleReconnect();
      onDown({ wasReady });
    });
    ws.on("error", (error) => {
      if (!isCurrent()) return;
      const wasReady = connected;
      log.warn?.(`${label()} error:`, error.message);
      failHandshake(`${label()} errored — reconnecting.`);
      // failHandshake invalidates the ws before its close callback, so preserve
      // the ready-socket catch-up explicitly on this error path.
      onDown({ wasReady });
    });
  }

  function cancelOpening() {
    const controller = openingController;
    openingGeneration = null;
    openingController = null;
    controller?.abort(); // release held HTTP requests and suppress their retries
  }

  // Restart after the credential changes (e.g. via the Connect form). The
  // generation bump BEFORE terminate() is load-bearing (see the header): it
  // fences the dying socket's close handler so it fires no onDown; onRestart is
  // the only catch-up signal on this path.
  function restart() {
    const ws = slackSocket;
    generation += 1; // invalidate held connections.open + every stale callback
    cancelOpening();
    slackSocket = null;
    connected = false;
    readyAt = 0;
    baselineGeneration = generation;
    activityBaseline = new Map();
    onRestart();
    if (ws) {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
    }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearTimeout(stableTimer);
    stableTimer = null;
    attempts = 0;
    nextAllowedAt = 0;
    connect();
  }

  function stop() {
    // Fence every in-flight callback so the close below cannot schedule a
    // reconnect on the way down, then clear timers and close the socket.
    generation += 1;
    cancelOpening();
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearTimeout(stableTimer);
    stableTimer = null;
    const ws = slackSocket;
    slackSocket = null;
    connected = false;
    readyAt = 0;
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  return { connect, restart, stop, observation, setActivityBaseline };
}
