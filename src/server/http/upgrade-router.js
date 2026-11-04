// src/server/http/upgrade-router.js — the one `server.on("upgrade")` listener
// (phase 4 increment 4.6; probe-server-layering S13 holds that nothing else
// listens). Every upgrade runs the same stages in this order, so no socket can
// skip a check:
//   1. the trust wall (Host, Origin, Sec-Fetch-Site), then the API token, both
//      in try/catch: a refusal is answered and the socket closed, a throw is a
//      400 (a malformed Host used to throw here, uncaught);
//   2. shutting down: destroy (a socket opened after the restart was announced
//      would miss the 1012 sweep and attach to a server that is tearing down);
//   3. the path, parsed against a fixed base (never the Host header), in
//      try/catch: a throw destroys;
//   4. the core routes: an exact `path`, or a `match(pathname)` that returns
//      the extra args the WebSocketServer's "connection" gets (null: no match);
//   5. the plugin host (`pluginUpgrade`: true when it took the socket, a
//      plugin's server or its not-on 503); plugins reach upgrades only through
//      its ctx.upgrades.register;
//   6. a terminal's socket: /api/terminals/<id>/socket for a live session;
//   7. anything else: destroy.
// Import-free (S3): server.js hands in every check, route and server.

const TERMINAL_SOCKET_RE = /^\/api\/terminals\/([^/]+)\/socket$/;

// trust(req) -> {ok, status?}; token(req) -> null to admit, else {status};
// reject(socket, status, {stage: "trust" | "token" | "error", verdict}) answers
// and closes; terminals: {wss, get(id)} or null.
export function createUpgradeRouter({
  trust, token = () => null, isShuttingDown = () => false, routes = [], pluginUpgrade = () => false,
  terminals = null, reject,
}) {
  for (const route of routes) {
    if (typeof route?.wss?.handleUpgrade !== "function") throw new TypeError("upgrade route: not a WebSocketServer");
    if (typeof route.path !== "string" && typeof route.match !== "function") throw new TypeError("upgrade route: needs a path or a match");
  }

  const accept = (wss, request, socket, head, args) => {
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request, ...args));
  };

  function handle(request, socket, head) {
    try {
      const verdict = trust(request);
      if (!verdict?.ok) {
        reject(socket, verdict?.status ?? 403, { stage: "trust", verdict });
        return;
      }
      const refused = token(request);
      if (refused) {
        reject(socket, refused.status ?? 401, { stage: "token", verdict: refused });
        return;
      }
    } catch {
      reject(socket, 400, { stage: "error", verdict: null });
      return;
    }
    if (isShuttingDown()) {
      socket.destroy();
      return;
    }
    let pathname;
    try {
      pathname = new URL(request.url, "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    for (const route of routes) {
      const args = typeof route.path === "string" ? (route.path === pathname ? [] : null) : route.match(pathname);
      if (!args) continue;
      accept(route.wss, request, socket, head, args);
      return;
    }
    if (pluginUpgrade(request, socket, head)) return;
    const match = terminals ? pathname.match(TERMINAL_SOCKET_RE) : null;
    const session = match ? terminals.get(match[1]) : null;
    if (session) {
      accept(terminals.wss, request, socket, head, [session]);
      return;
    }
    socket.destroy();
  }

  return {
    handle,
    // The core upgrade paths, in dispatch order (the route-table seam lists
    // them, 5.5): each route's literal `path` (a `match` route is listed by
    // its `pattern`, when it gives one), then the terminal socket's pattern.
    paths() {
      const out = routes.map((r) => (typeof r.path === "string" ? r.path : r.pattern)).filter((p) => typeof p === "string").map((p) => ({ path: p }));
      if (terminals) out.push({ path: "/api/terminals/:id/socket" });
      return out;
    },
    // The one place a server gains an upgrade listener.
    listen(server) {
      server.on("upgrade", handle);
      return server;
    },
  };
}
