// Unit probe for slack-transport.js: the ONE Slack Web API envelope both
// surfaces acquire through. Fake fetchImpl + fake clock +
// fake pacer — no server, no network — so the load-bearing payload/error
// decorations and the two cooldown modes are pinned directly.
//
// What must never regress (Evidence → "Payload decorations"): every returned
// object payload carries non-enumerable retryAfterMs/slackMethod/slackCooldownKey;
// any 429 is forced to code "ratelimited" regardless of body; a real upstream 429
// (header OR 200-ratelimited body) registers the shared cooldown + pacer penalty;
// the "always" lane consults the cooldown map even in probe pass-through while
// "when-active" does not; retries:0 makes exactly one fetch; one telemetry record
// per call.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import { createSlackApiClient } from "../server/slack-api.js";
import { createSlackMethodCooldowns, createSlackTransport } from "../server/slack-transport.js";

let clock = 1_000_000;
const now = () => clock;
const credentialFingerprint = (token) => (token ? `fp-${token}` : null);

function jsonResponse(status, body, { retryAfter, invalidBody = false } = {}) {
  const headers = new Map();
  if (retryAfter != null) headers.set("retry-after", String(retryAfter));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: { get: (k) => headers.get(String(k).toLowerCase()) ?? null },
    json: async () => {
      if (invalidBody) throw new SyntaxError("Unexpected token");
      return body;
    },
  };
}

function makeHarness({ active = true, enabled = true } = {}) {
  const fetches = [];
  let responder = () => jsonResponse(200, { ok: true });
  const fetchImpl = async (url, init) => {
    fetches.push({ url: String(url), init });
    return responder(url, init);
  };
  const api = createSlackApiClient({ baseUrl: "https://slack.test", fetchImpl });
  const cooldowns = createSlackMethodCooldowns({ credentialFingerprint, now, cap: 64 });
  const penalizations = [];
  const pacer = {
    acquire: async () => {},
    penalize: (key, ms, method) => penalizations.push({ key, ms, method }),
  };
  const telemetry = [];
  const noteBackoff = (key, method, ms) => {
    if (!key || !(Number(ms) > 0)) return;
    cooldowns.register(key, ms);
    if (enabled) pacer.penalize(key, ms, method);
  };
  const transport = createSlackTransport({
    api,
    pacer,
    cooldowns,
    telemetry: (method, rec) => telemetry.push({ method, ...rec }),
    noteBackoff,
    enabled,
    active,
    now,
  });
  return {
    transport,
    cooldowns,
    fetches,
    penalizations,
    telemetry,
    setResponder: (r) => {
      responder = r;
    },
  };
}

const notifOpts = { cooldown: "always", decorate: true, okFalseAsPayload: true, retries: 0 };

// --- 1. 200 ok:false ratelimited → returned + decorated + backoff registered ---
{
  const h = makeHarness();
  h.setResponder(() => jsonResponse(200, { ok: false, error: "ratelimited", retry_after: 3 }));
  const payload = await h.transport.get("conversations.info", "tok", {}, notifOpts);
  const key = h.cooldowns.methodKey("conversations.info", "tok");
  const cdDesc = Object.getOwnPropertyDescriptor(payload, "slackCooldownKey");
  check(
    "200 ratelimited body: returned (not thrown), decorated non-enumerably, backoff registered",
    payload.ok === false &&
      payload.error === "ratelimited" &&
      payload.slackMethod === "conversations.info" &&
      cdDesc && cdDesc.enumerable === false && payload.slackCooldownKey === key &&
      payload.retryAfterMs === 3000 &&
      h.cooldowns.active(key) > 0 &&
      h.penalizations.length === 1 &&
      h.telemetry.length === 1 &&
      h.telemetry[0].status === 429 &&
      h.telemetry[0].rateLimited === true,
    JSON.stringify({ retryAfterMs: payload.retryAfterMs, active: h.cooldowns.active(key), tel: h.telemetry[0] }),
  );
}

// --- 2. header 429 with EMPTY (non-JSON) body → code "ratelimited" + cooldown ---
{
  const h = makeHarness();
  h.setResponder(() => jsonResponse(429, null, { retryAfter: 2, invalidBody: true }));
  let caught = null;
  try {
    await h.transport.get("conversations.history", "tok", {}, notifOpts);
  } catch (error) {
    caught = error;
  }
  const key = h.cooldowns.methodKey("conversations.history", "tok");
  check(
    "429 with a non-JSON body is still forced to code 'ratelimited' and registers a cooldown",
    caught &&
      caught.status === 429 &&
      caught.code === "ratelimited" &&
      caught.slackError === "ratelimited" &&
      caught.retryAfterMs === 2000 &&
      h.cooldowns.active(key) > 0 &&
      h.penalizations.length === 1,
    JSON.stringify({ code: caught?.code, status: caught?.status, retryAfterMs: caught?.retryAfterMs }),
  );
}

// --- 3. ok:false 200 non-ratelimited → returned as-is, decorated, no retryAfterMs ---
{
  const h = makeHarness();
  h.setResponder(() => jsonResponse(200, { ok: false, error: "channel_not_found" }));
  const payload = await h.transport.get("conversations.info", "tok", {}, notifOpts);
  const key = h.cooldowns.methodKey("conversations.info", "tok");
  const methodDesc = Object.getOwnPropertyDescriptor(payload, "slackMethod");
  check(
    "ok:false non-ratelimited payload returned with decorations but no retryAfterMs and no backoff",
    payload.ok === false &&
      payload.error === "channel_not_found" &&
      methodDesc && methodDesc.enumerable === false && payload.slackMethod === "conversations.info" &&
      payload.slackCooldownKey === key &&
      !("retryAfterMs" in payload) &&
      h.cooldowns.active(key) === 0 &&
      h.penalizations.length === 0,
    JSON.stringify({ hasRetry: "retryAfterMs" in payload, slackMethod: payload.slackMethod }),
  );
}

// --- 4. real header-429 folds Retry-After into the shared backoff (thrown path) ---
{
  const h = makeHarness();
  h.setResponder(() => jsonResponse(429, { ok: false, error: "ratelimited" }, { retryAfter: 5 }));
  let caught = null;
  try {
    await h.transport.get("users.conversations", "tok", {}, notifOpts);
  } catch (error) {
    caught = error;
  }
  const key = h.cooldowns.methodKey("users.conversations", "tok");
  check(
    "a real header-429 registers the cooldown and penalizes the pacer with its Retry-After",
    caught?.status === 429 &&
      caught.code === "ratelimited" &&
      h.cooldowns.active(key) > 0 &&
      h.penalizations[0]?.ms === 5000,
  );
}

// --- 5. retries:0 makes exactly one fetch on a transport failure ---
{
  const h = makeHarness();
  h.setResponder(() => {
    throw new Error("ECONNRESET");
  });
  let threw = false;
  try {
    await h.transport.get("conversations.info", "tok", {}, notifOpts);
  } catch {
    threw = true;
  }
  check("retries:0 makes exactly one fetch and surfaces the transport error", threw && h.fetches.length === 1, `fetches=${h.fetches.length}`);
}

// --- 6. the message lane's default retries:1 makes two fetches on transport failure ---
{
  const h = makeHarness();
  h.setResponder(() => {
    throw new Error("ECONNRESET");
  });
  let threw = false;
  try {
    await h.transport.get("conversations.history", "tok", {}, { cooldown: "when-active" });
  } catch {
    threw = true;
  }
  check("the default (message-lane) retries:1 makes two fetches on a transport failure", threw && h.fetches.length === 2, `fetches=${h.fetches.length}`);
}

// --- 7. cooldown modes: "always" fast-fails on a live cooldown, "when-active" (fast mode) does not ---
{
  const h = makeHarness({ active: false, enabled: false });
  const key = h.cooldowns.methodKey("conversations.info", "tok");
  h.cooldowns.register(key, 30_000); // a live cooldown
  h.setResponder(() => jsonResponse(200, { ok: true }));

  // "when-active" in fast mode (active:false) ignores the cooldown map → fetches.
  const whenActive = await h.transport.get("conversations.info", "tok", {}, { cooldown: "when-active" });
  const fetchesAfterWhenActive = h.fetches.length;

  // "always" consults the map even in fast mode → fast-fails WITHOUT fetching.
  let fastFailed = null;
  try {
    await h.transport.get("conversations.info", "tok", {}, notifOpts);
  } catch (error) {
    fastFailed = error;
  }
  check(
    "'when-active' skips the cooldown map in fast mode; 'always' fast-fails on a live cooldown",
    whenActive.ok === true &&
      fetchesAfterWhenActive === 1 &&
      fastFailed &&
      fastFailed.status === 429 &&
      fastFailed.slackError === "ratelimited" &&
      h.fetches.length === 1, // the 'always' call never fetched
    JSON.stringify({ fetches: h.fetches.length, fastFailStatus: fastFailed?.status }),
  );
}

// --- 8. a cooldown fast-fail records telemetry 429 but NOT as a real rate limit ---
{
  const h = makeHarness();
  const key = h.cooldowns.methodKey("conversations.info", "tok");
  h.cooldowns.register(key, 30_000);
  h.setResponder(() => jsonResponse(200, { ok: true }));
  let fastFailed = null;
  try {
    await h.transport.get("conversations.info", "tok", {}, notifOpts);
  } catch (error) {
    fastFailed = error;
  }
  check(
    "a fast-fail is telemetry status 429 with rateLimited:false and no new penalty",
    fastFailed?.status === 429 &&
      h.telemetry.length === 1 &&
      h.telemetry[0].status === 429 &&
      h.telemetry[0].rateLimited === false &&
      h.penalizations.length === 0,
    JSON.stringify(h.telemetry[0]),
  );
}

// --- 9. expiry: an elapsed cooldown no longer fast-fails ---
{
  const h = makeHarness();
  const key = h.cooldowns.methodKey("conversations.info", "tok");
  h.cooldowns.register(key, 1_000);
  clock += 2_000; // advance past the cooldown
  h.setResponder(() => jsonResponse(200, { ok: true }));
  const payload = await h.transport.get("conversations.info", "tok", {}, notifOpts);
  clock = 1_000_000; // reset for any later test
  check("an expired cooldown no longer fast-fails", payload.ok === true && h.fetches.length === 1);
}

finish("probe-slack-transport");
