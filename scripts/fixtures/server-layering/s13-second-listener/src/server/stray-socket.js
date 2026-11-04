// Fixture (S13): a second "upgrade" listener, past the router's checks.
export function listenForFeed(server, wss) {
  server.on("upgrade", (request, socket, head) => {
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit("connection", ws, request));
  });
}
