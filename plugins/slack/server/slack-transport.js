// One Slack Web API transport for BOTH surfaces — the notification widget and
// the message browser — over the single createSlackApiClient. It folds the two
// previously-drifted envelopes (server.js `slackApiGet` and
// `runPacedSlackMessageCall`) into one: a per-(credential, method) cooldown
// fast-fail, a shared proactive pacer slot, one telemetry record, and the
// notification lane's load-bearing payload/error decorations.
//
// Load-bearing contract the notification lane depends on (do not drop any):
//   (a) every returned object payload (from a `decorate` GET) carries three
//       NON-ENUMERABLE props — retryAfterMs (when the body gives one), slackMethod,
//       slackCooldownKey — because slackListConversations and slackReadFailure read
//       them off an ok:false payload;
//   (b) any thrown error with status 429 is forced to code/slackError
//       "ratelimited" regardless of whether the body was JSON, and a real upstream
//       429 (not our own paced timeout) folds its Retry-After into the shared
//       backoff;
//   (c) an HTTP-200 {ok:false,error:"ratelimited"} body records telemetry status
//       429 and the same backoff;
//   (d) thrown errors carry .method + .cooldownKey (plus the .slackMethod /
//       .slackCooldownKey aliases) so slackReadFailure / noteSlackNotificationCooldown
//       keep classifying;
//   (e) the held-body guarantee lives in the client: it reads the body (bounded by
//       its own request deadline / the caller signal) before deciding, so a stalled
//       non-2xx body is drained-or-deadline-aborted with status + Retry-After kept.
//
// Everything is injected (DI): the client, the pacer, the method-cooldown map, the
// telemetry sink, and noteBackoff (which registers the cooldown AND penalizes the
// pacer). `enabled` gates pacer acquisition; `active` gates the message lane's
// "when-active" cooldown (registering a cooldown in probe pass-through would leak a
// simulated 429 across tests — the notification lane's "always" mode is what
// probe-notif-slack-recovery pins).

import { SlackApiError } from "./slack-api.js";

// The per-(credential, method) reactive cooldown map. A real 429's Retry-After is
// registered here so a later PATH-A call fast-fails instead of parking, and the
// interactive lane backs off through the pacer penalty (see noteBackoff).
export function createSlackMethodCooldowns({ credentialFingerprint, now = Date.now, cap = 64 }) {
  const cooldowns = new Map();
  function methodKey(method, token) {
    const fingerprint = credentialFingerprint(token);
    return fingerprint && method ? `${fingerprint}:${method}` : null;
  }
  function register(key, retryAfterMs) {
    const wait = Number(retryAfterMs);
    if (!key || !Number.isFinite(wait) || wait <= 0) return 0;
    const until = Math.max(cooldowns.get(key) || 0, now() + wait);
    cooldowns.delete(key);
    cooldowns.set(key, until);
    while (cooldowns.size > cap) {
      cooldowns.delete(cooldowns.keys().next().value);
    }
    return until;
  }
  function active(key) {
    if (!key) return 0;
    const until = Number(cooldowns.get(key)) || 0;
    if (until > now()) return until;
    cooldowns.delete(key);
    return 0;
  }
  return { methodKey, register, active };
}

export function createSlackTransport({
  api,
  pacer,
  cooldowns,
  telemetry,
  noteBackoff,
  enabled,
  active,
  now = Date.now,
}) {
  // Re-apply the three non-enumerable decorations exactly as the pre-consolidation
  // slackApiGet did, so the notification lane reads them off the returned payload.
  // (For a 200 response the effective Retry-After is a body field; Slack only sends
  // the Retry-After HEADER on a 429, which is thrown, not returned.)
  function decoratePayload(payload, method, cooldownKey) {
    if (!payload || typeof payload !== "object") return;
    const bodyRetryMs = Number(payload.retry_after) * 1000;
    const effectiveRetryMs =
      Number.isFinite(bodyRetryMs) && bodyRetryMs > 0 ? Math.ceil(bodyRetryMs) : 0;
    if (effectiveRetryMs) {
      Object.defineProperty(payload, "retryAfterMs", {
        configurable: true,
        enumerable: false,
        value: effectiveRetryMs,
      });
    }
    Object.defineProperty(payload, "slackMethod", {
      configurable: true,
      enumerable: false,
      value: method,
    });
    Object.defineProperty(payload, "slackCooldownKey", {
      configurable: true,
      enumerable: false,
      value: cooldownKey,
    });
  }

  // The ONE envelope. `execute()` runs the underlying client call; `decorate`
  // (notification-lane GETs) applies the payload decorations and the
  // 200-ratelimited handling.
  async function runEnvelope(
    method,
    token,
    { priority = "background", signal, cooldown = "always", decorate = false } = {},
    execute,
  ) {
    const startedAt = now();
    let pacerWaitMs = 0;
    let upstreamStartedAt = 0;
    let telemetryStatus = 200;
    let paced = false;
    let rateLimited = false;
    const useCooldownMap = cooldown === "always" || (cooldown === "when-active" && active);
    const cooldownKey = useCooldownMap ? cooldowns.methodKey(method, token) : null;
    try {
      if (cooldownKey) {
        // A known active penalty fast-fails instead of parking for Retry-After.
        const cooldownUntil = cooldowns.active(cooldownKey);
        if (cooldownUntil) {
          const error = new Error(`Slack ${method} is rate limited; retrying shortly.`);
          error.status = 429;
          error.slackError = "ratelimited";
          error.code = "ratelimited";
          error.retryAfterMs = Math.max(1, cooldownUntil - now());
          error.method = method;
          error.slackMethod = method;
          error.cooldownKey = cooldownKey;
          error.slackCooldownKey = cooldownKey;
          throw error;
        }
      }
      if (enabled && cooldownKey) {
        const pacerStartedAt = now();
        await pacer.acquire(cooldownKey, method, { priority, signal });
        pacerWaitMs = now() - pacerStartedAt;
      }
      upstreamStartedAt = now();
      const payload = await execute();
      if (decorate) {
        decoratePayload(payload, method, cooldownKey);
        if (
          payload &&
          typeof payload === "object" &&
          payload.ok === false &&
          payload.error === "ratelimited"
        ) {
          telemetryStatus = 429;
          rateLimited = true;
          const effectiveRetryMs = Number(payload.retryAfterMs) || 0;
          if (effectiveRetryMs) noteBackoff(cooldownKey, method, effectiveRetryMs);
        }
      }
      return payload;
    } catch (error) {
      const status = Number(error?.status) || 0;
      paced = error?.paced === true;
      // A REAL upstream 429 (the call actually ran and Slack rate-limited it),
      // never our own paced timeout or a cooldown fast-fail (upstreamStartedAt 0).
      const realRateLimit = upstreamStartedAt > 0 && status === 429 && !paced;
      if (status === 429) {
        // Force the notification lane's ratelimited verdict regardless of body —
        // SlackApiError alone leaves code null on a non-JSON 429 body.
        if (error instanceof SlackApiError) {
          error.code = "ratelimited"; // .slackError getter reflects this
        } else if (error && typeof error === "object") {
          error.code = "ratelimited";
          error.slackError = "ratelimited";
        }
      }
      if (error && typeof error === "object") {
        // (d) carry method + cooldownKey (+ aliases) so the read-failure classifier
        // and the recovery cooldown scheduler keep working. .method/.slackMethod
        // are already present on a client SlackApiError / the synthetic fast-fail.
        if (!error.method) error.method = method;
        if (cooldownKey) {
          if (!error.cooldownKey) error.cooldownKey = cooldownKey;
          if (!error.slackCooldownKey) error.slackCooldownKey = cooldownKey;
        }
      }
      if (realRateLimit) {
        noteBackoff(cooldownKey, method, Number(error?.retryAfterMs) || 0);
        rateLimited = true;
      }
      telemetryStatus = status || telemetryStatus || 0;
      throw error;
    } finally {
      telemetry(method, {
        pacerWaitMs:
          pacerWaitMs ||
          (upstreamStartedAt ? upstreamStartedAt - startedAt : now() - startedAt),
        upstreamMs: upstreamStartedAt ? now() - upstreamStartedAt : 0,
        status: telemetryStatus,
        paced,
        rateLimited,
      });
    }
  }

  return {
    // The notification lane calls this via slackApiGet (retries:0,
    // okFalseAsPayload:true, cooldown:"always", decorate:true); the message-read
    // lane calls it with cooldown:"when-active" and the client's default retry.
    get(
      method,
      token,
      params = {},
      {
        priority = "background",
        signal,
        retries = 1,
        okFalseAsPayload = false,
        cooldown = "always",
        decorate = false,
      } = {},
    ) {
      return runEnvelope(method, token, { priority, signal, cooldown, decorate }, () =>
        api.get(method, token, params, { signal, retries, okFalseAsPayload }),
      );
    },
    post(method, token, body = {}, { priority = "interactive", signal, cooldown = "when-active", timeoutMs } = {}) {
      return runEnvelope(method, token, { priority, signal, cooldown }, () =>
        api.post(method, token, body, { signal, ...(timeoutMs ? { timeoutMs } : {}) }),
      );
    },
    postForm(method, token, body = {}, { priority = "interactive", signal, cooldown = "when-active", timeoutMs } = {}) {
      return runEnvelope(method, token, { priority, signal, cooldown }, () =>
        api.postForm(method, token, body, { signal, ...(timeoutMs ? { timeoutMs } : {}) }),
      );
    },
    // auth.test is a user-triggered read (Messages status): paced interactive,
    // message-lane cooldown. auth.test is Slack's own special tier, so the slot is
    // effectively free. Returns the client's { payload, oauthScopesHeader } wrapper.
    getAuthTest(token, { priority = "interactive", signal, cooldown = "when-active" } = {}) {
      return runEnvelope("auth.test", token, { priority, signal, cooldown }, () =>
        api.getAuthTest(token, { signal }),
      );
    },
    // Not Web API methods → unpaced by design (documented in slack-rate-pacer.js):
    // getRaw streams private file bytes from files.slack.com; uploadExternal PUTs to
    // a one-use capability URL that never carries the xoxp token.
    getRaw(url, token, opts = {}) {
      return api.getRaw(url, token, opts);
    },
    uploadExternal(url, bytes, opts = {}) {
      return api.uploadExternal(url, bytes, opts);
    },
  };
}
