// Fixture (S13): a computed member and prependListener still listen.
export function listenFirst(server, handle) {
  server["prependListener"](`upgrade`, handle);
}
