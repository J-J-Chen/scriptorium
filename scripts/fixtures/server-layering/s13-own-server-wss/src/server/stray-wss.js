// Fixture (S13): a WebSocketServer given the http server attaches its own
// "upgrade" listener.
import { WebSocketServer as FeedSocketServer } from "ws";

export const feedSockets = (server) => new FeedSocketServer({ server, path: "/api/feed/raw" });
