// @ts-check
// The relay's public edge: Slack's Request URL (POST /slack/events) and the
// laptop's routes (GET /relay/connect, GET /relay/health). Everything durable
// happens in the one Durable Object (src/relay.js); this layer authenticates
// and routes. Nothing here logs: no body, header or secret reaches a log.

import { bearerAuthorized, verifySlackSignature } from "./auth.js";

// Slack event bodies are a few KB; an unauthenticated caller must not make us
// read (and HMAC) an arbitrarily large body.
export const MAX_EVENT_BODY_BYTES = 1024 * 1024;
const RELAY_INSTANCE = "default";
// The DO is addressed by stub, never by this host; the URL only carries a path.
const RELAY_ORIGIN = "https://relay.internal";

const decoder = new TextDecoder();

function text(status, body, headers = {}) {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
}

function relayStub(env) {
  return env.RELAY.get(env.RELAY.idFromName(RELAY_INSTANCE));
}

// Slack's retry headers, bounded before they reach storage.
function retryHeaders(request) {
  const num = Number.parseInt(request.headers.get("x-slack-retry-num") || "0", 10);
  const reason = (request.headers.get("x-slack-retry-reason") || "").replace(/[^\w.-]/g, "").slice(0, 64);
  return {
    "x-relay-retry-num": String(Number.isFinite(num) && num > 0 ? Math.min(num, 100) : 0),
    "x-relay-retry-reason": reason,
  };
}

export async function handleSlackEvents(request, env, now = Date.now) {
  if (request.method !== "POST") return text(405, "method not allowed", { allow: "POST" });
  if (Number(request.headers.get("content-length")) > MAX_EVENT_BODY_BYTES) return text(413, "too large");
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > MAX_EVENT_BODY_BYTES) return text(413, "too large");
  const verified = await verifySlackSignature({
    secret: env.SLACK_SIGNING_SECRET,
    timestamp: request.headers.get("x-slack-request-timestamp"),
    signature: request.headers.get("x-slack-signature"),
    body,
    nowMs: now(),
  });
  if (!verified) return text(401, "invalid signature");
  let parsed;
  try {
    parsed = JSON.parse(decoder.decode(body));
  } catch {
    return text(400, "invalid json");
  }
  if (!parsed || typeof parsed.type !== "string") return text(400, "missing type");
  if (parsed.type === "url_verification") {
    return new Response(JSON.stringify({ challenge: String(parsed.challenge ?? "") }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  // 200 only once the DO has committed the record: anything else is a 500, so
  // Slack retries the delivery.
  try {
    const stored = await relayStub(env).fetch(`${RELAY_ORIGIN}/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json", ...retryHeaders(request) },
      body,
    });
    if (!stored.ok) return text(500, "relay store failed");
  } catch {
    return text(500, "relay store failed");
  }
  return text(200, "");
}

async function handleConnect(request, env) {
  if (request.method !== "GET") return text(405, "method not allowed", { allow: "GET" });
  if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket") {
    return text(426, "expected a websocket upgrade", { upgrade: "websocket" });
  }
  if (!(await bearerAuthorized(request, env))) return text(401, "unauthorized");
  return relayStub(env).fetch(request);
}

// Unauthenticated: a bare 200 "ok" for an uptime check, without touching the
// DO. With the bearer token: the DO's JSON stats.
async function handleHealth(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return text(405, "method not allowed", { allow: "GET" });
  if (!(await bearerAuthorized(request, env))) return text(200, "ok");
  try {
    return await relayStub(env).fetch(`${RELAY_ORIGIN}/relay/health`);
  } catch {
    return text(500, "relay unavailable");
  }
}

export async function handleRequest(request, env, now = Date.now) {
  const { pathname } = new URL(request.url);
  if (pathname === "/slack/events") return handleSlackEvents(request, env, now);
  if (pathname === "/relay/connect") return handleConnect(request, env);
  if (pathname === "/relay/health") return handleHealth(request, env);
  return text(404, "not found");
}
