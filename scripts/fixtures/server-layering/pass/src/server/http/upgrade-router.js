// Fixture (probe-server-layering S13): the one "upgrade" listener.
export function createUpgradeRouter({ routes = [] } = {}) {
  function handle(request, socket, head) {
    const route = routes.find((r) => r.path === request.url);
    if (!route) {
      socket.destroy();
      return;
    }
    route.wss.handleUpgrade(request, socket, head, (ws) => route.wss.emit("connection", ws, request));
  }
  return {
    handle,
    listen(server) {
      server.on("upgrade", handle);
      return server;
    },
  };
}
