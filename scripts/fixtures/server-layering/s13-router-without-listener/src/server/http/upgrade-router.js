// Fixture (S13): the router lost its listener.
export function createUpgradeRouter() {
  return {
    handle(_request, socket) {
      socket.destroy();
    },
  };
}
