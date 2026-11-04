// A root file the acme manifest lists in `entries`: it may import its plugin.
import { readFeed } from "./plugins/acme/server/feed.js";

export function acmeEntry() {
  return readFeed();
}
