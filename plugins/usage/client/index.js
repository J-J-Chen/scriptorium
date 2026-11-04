// @ts-check
// plugins/usage/client/index.js — the usage plugin's client entry (phase 3
// increment 3.9; app.js's boot() started the bar until then). activate(host)
// starts the bar's 60s poll and refreshes it when the page returns. The loader
// runs it only while the server runs the plugin, so #usageBar stays hidden and
// nothing polls /api/usage otherwise.
import { refreshUsage, startUsagePolling } from "./bar.js";

export function activate(host) {
  startUsagePolling();
  host.refreshOnReturn(refreshUsage, { id: "usage" });
}
