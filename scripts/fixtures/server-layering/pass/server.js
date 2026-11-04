// Fixture (probe-server-layering): the root shim. It imports main(), the plugin
// index (an INDEX_IMPORTER) and, on the fixture's transitional entry, a plugin module.
import { main } from "./src/server/main.js";
import { PLUGINS } from "./plugins/index.js";
import { readFeed } from "./plugins/acme/server/feed.js";

if (process.argv[2] === "--import-check") process.exit(0);
main({ plugins: PLUGINS, readFeed });
