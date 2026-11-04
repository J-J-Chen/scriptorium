// Fixture (S13): node:events' once() waits on an "upgrade" listener of its own.
import { once } from "node:events";

export async function firstUpgrade(server) {
  const [request] = await once(server, "upgrade");
  return request.url;
}
