// scripts/fixtures/pr-reviews-plugin-assets.mjs — the pr-reviews plugin's
// browser files (client/**, styles.css) from this checkout, for the Reviews
// browser probes' --contract modes (phase 3 increment 3.16): their server runs
// the plugin off (the page serves /api/pr-reviews itself), and an off plugin's
// /plugins/<id>/ files answer 404, so the intercepted page would load no client.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "pr-reviews");
const CLIENT_DIR = path.join(PLUGIN_DIR, "client");
const NO_STORE = { "Cache-Control": "no-store" };

// request.respond() options for a /plugins/pr-reviews/ asset, else null.
export function prReviewsPluginAsset(pathname) {
  if (pathname === "/plugins/pr-reviews/styles.css") {
    return { status: 200, contentType: "text/css; charset=utf-8", headers: NO_STORE,
      body: fs.readFileSync(path.join(PLUGIN_DIR, "styles.css"), "utf8") };
  }
  const m = /^\/plugins\/pr-reviews\/client\/([\w./-]+\.js)$/.exec(pathname);
  if (!m) return null;
  const file = path.resolve(CLIENT_DIR, m[1]);
  if (!file.startsWith(CLIENT_DIR + path.sep) || !fs.existsSync(file)) {
    return { status: 404, contentType: "text/plain", headers: NO_STORE, body: "Not found" };
  }
  return { status: 200, contentType: "text/javascript; charset=utf-8", headers: NO_STORE, body: fs.readFileSync(file, "utf8") };
}
