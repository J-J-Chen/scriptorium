// @ts-check
// Slack Events API relay for report-viewer: a Cloudflare Worker that takes
// Slack's HTTP event deliveries, buffers them durably in one Durable Object
// and streams them to the laptop over a WebSocket. See ../README.md.
//
// No account id, route or hostname lives in this directory: scripts/slack-relay.sh
// deploys it to whichever Cloudflare account the caller is logged into.

import { handleRequest } from "./worker.js";

export { SlackEventsRelay } from "./relay.js";

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
