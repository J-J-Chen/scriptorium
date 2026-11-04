// Fixture (S13): a lazily loaded, destructured ws server given the http server.
export async function feedSockets(server) {
  const { WebSocketServer: FeedSockets } = await import("ws");
  return new FeedSockets({ path: "/api/feed/raw", server });
}
