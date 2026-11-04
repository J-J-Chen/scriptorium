// One shared Slack user-profile, usergroup + channel-name cache for BOTH surfaces —
// the notification widget (name resolution during a sweep) and the message
// browser (author/mention avatars + names). Before this, each kept its own
// users.info / usergroups.list cache: double API spend against one bucket, and
// the two could disagree right after a Connect. This is the single cache both
// acquire through.
//
// Self-contained: it owns its Map-based caches (no import of the service's
// TimedLruCache — avoids a cycle, since the service imports this) and takes the
// Web API `api` (server.js slackApiGet) and the profile normalizer
// (compactUserProfile) by injection. It owns its own generation counter;
// clear()/invalidate() bump it so a late in-flight resolve cannot repopulate the
// cache. Identity-currency is a per-call predicate (ctx.identityIsCurrent) so
// the notification lane (epoch/token) and the message service (reset/identity
// epoch) each supply their own.
//
// Names are STICKY (stale-while-revalidate): an expired profile is kept and
// served whenever its refresh yields nothing, so a known person never regresses
// to a raw U-id because users.info was slow, paced or briefly failing.
// cachedProfile() still answers FRESH only (callers use it to decide whether a
// lookup is due); knownProfile() answers fresh-or-stale. The directory is owned
// by one Slack identity at a time (adoptIdentity): a different owner hard-wipes
// it, the same one keeps what it learned. onProfile/seedKnown/knownProfiles are
// the seams a durable tier (slack-user-names.js) hangs off.

import { isSlackConversationId, slackProfileLabel } from "./slack-common.js";

// A lookup that ended locally — our own deadline/abort, the rate pacer, or a
// method cooldown fast-fail (also any real 429: the transport's cooldown map
// already paces the retry) — says nothing about the user. Only a definitive
// answer (user_not_found, another ok:false, an unexpected throw) earns the
// failure backoff; a local one must not hide this id from the next read. The
// Web API client wraps its own overall deadline as SlackApiError("Unable to
// reach Slack.") with the TimeoutError as its cause, so the cause counts too.
const LOCAL_FAILURE_NAMES = ["AbortError", "TimeoutError", "SlackPacedError"];
function isLocalLookupFailure(error, signal) {
  return Boolean(
    signal?.aborted ||
      LOCAL_FAILURE_NAMES.includes(error?.name) ||
      LOCAL_FAILURE_NAMES.includes(error?.cause?.name) ||
      error?.paced === true ||
      Number(error?.status) === 429 ||
      error?.slackError === "ratelimited" ||
      error?.code === "ratelimited",
  );
}

// Always returns its own AbortController so clear() can sever an in-flight
// request. It forwards the caller's signal and, when a local deadline is given,
// a timeout — matching the message service's per-lookup bound.
function makeLookupAbort(signal, timeoutMs) {
  const controller = new AbortController();
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener?.("abort", forward, { once: true });
  let timer = null;
  if (timeoutMs) {
    timer = setTimeout(() => {
      const error = new Error("Slack directory lookup timed out.");
      error.name = "AbortError";
      controller.abort(error);
    }, timeoutMs);
    timer.unref?.();
  }
  return {
    controller,
    signal: controller.signal,
    dispose() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", forward);
    },
  };
}

// A shared request belongs to its first caller. A later notification read must
// be able to stop waiting at its own deadline without aborting the first read
// or preventing that request from warming the cache for other callers.
function waitForLookup(promise, signal, budgetMs = 0) {
  if (signal?.aborted) return Promise.resolve(null);
  if (!signal && !(budgetMs > 0)) return promise;
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve(null);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (budgetMs > 0) {
      timer = setTimeout(onAbort, budgetMs);
      timer.unref?.();
    }
    promise.then((value) => {
      cleanup();
      resolve(value);
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
}

const USER_GROUP_ID_RE = /^S[A-Z0-9]{1,63}$/;

export function createSlackDirectory({
  api,
  normalizeProfile,
  now = Date.now,
  profileTtlMs = 15 * 60_000,
  groupTtlMs = 15 * 60_000,
  failureTtlMs = 30_000,
  groupFailureTtlMs = 60_000,
  profileLookupTimeoutMs = 0,
  groupLookupTimeoutMs = 0,
  // Expired (stale) entries count against this bound too; it covers a default
  // users.list sweep plus the durable name tier's 5,000 restored entries.
  maxProfiles = 5_000,
  maxGroups = 500,
  maxConversations = 2_000,
  // Called after every fenced profile write (a current lookup's result, a
  // seedProfile) so a persistence layer can record it. Never for seedKnown.
  onProfile = null,
} = {}) {
  // id -> { profile, expiresAt } (expiresAt <= now = stale but still served);
  // id -> expiresAt (failure backoff); id -> promise
  const profiles = new Map();
  const profileFailures = new Map();
  const profileInFlight = new Map();
  // id -> { value: { handle, name }, expiresAt }; one shared usergroups.list flight
  const groups = new Map();
  // Channel names arrive passively from users.conversations/conversations.info. Keep them
  // beyond profile TTLs so an expired lookup never turns a known channel into
  // an ID while Slack's rate-limited metadata reads catch up.
  const conversationNames = new Map();
  let groupFlight = null;
  let groupUnavailableUntil = 0;
  // Bumped by clear() and invalidate(): a late resolve started before the reset
  // checks this and refuses to write the cache.
  let generation = 0;
  // Bumped by clear() only. The stale fallback below answers from entries that
  // invalidate() deliberately keeps, so only a hard wipe may fence it.
  let wipeGeneration = 0;
  // The "TEAM:USER" key whose names these are (adoptIdentity); null = not yet
  // confirmed. Everything learned while null came from the current token.
  let owner = null;

  function boundMap(map) {
    while (map.size > maxProfiles) map.delete(map.keys().next().value);
  }
  function notifyProfile(id, profile) {
    // Persistence is best effort: a recorder failure must never break a lookup.
    try {
      onProfile?.(id, profile);
    } catch {
      /* the directory itself stays correct */
    }
  }
  function setProfile(id, profile) {
    profiles.delete(id);
    profiles.set(id, { profile, expiresAt: now() + profileTtlMs });
    boundMap(profiles);
    notifyProfile(id, profile);
  }
  // The stale answer for a caller whose refresh yielded nothing — only while
  // no hard wipe happened and the caller's identity is unchanged, so an old
  // lookup can never hand out the next owner's (or a wiped) entry. A
  // same-identity invalidate() (the first Messages viewer after a restart, a
  // Connect scope refresh) aborts the lookup but keeps the name: it is still the
  // answer, or a DM card in flight would fall back to "Direct message".
  function staleFallback(id, ctx, startWipeGeneration) {
    if (startWipeGeneration !== wipeGeneration) return null;
    if (ctx.identityIsCurrent && !ctx.identityIsCurrent()) return null;
    return profiles.get(id)?.profile || null;
  }

  async function getProfile(id, ctx = {}) {
    if (!id || ctx.signal?.aborted) return null;
    if (ctx.identityIsCurrent && !ctx.identityIsCurrent()) return null;
    const startGeneration = generation;
    const startWipeGeneration = wipeGeneration;
    const cached = profiles.get(id);
    if (cached) {
      // Map insertion order is the LRU order.
      profiles.delete(id);
      profiles.set(id, cached);
      if (cached.expiresAt > now()) return cached.profile;
      // Expired: keep it (it is the answer if the refresh below fails) and
      // re-fetch exactly as an unknown id would.
    }
    const failedUntil = profileFailures.get(id);
    if (failedUntil && failedUntil > now()) return cached?.profile || null;
    if (failedUntil) profileFailures.delete(id);

    const existing = profileInFlight.get(id);
    const result = existing
      ? await waitForLookup(existing.promise, ctx.signal, ctx.timeoutMs || profileLookupTimeoutMs)
      : await lookupProfile(id, ctx, startGeneration);
    return result || staleFallback(id, ctx, startWipeGeneration);
  }

  async function lookupProfile(id, ctx, startGeneration) {
    // Always an abortable controller so clear()/invalidate() can sever an
    // already-sent request, not just fence its late result out of the cache.
    const abort = makeLookupAbort(ctx.signal, ctx.timeoutMs || profileLookupTimeoutMs);
    const flight = { promise: null, abort: (reason) => abort.controller.abort(reason) };
    flight.promise = (async () => {
      let profile = null;
      let local = false;
      try {
        if (!abort.signal?.aborted) {
          const payload = await api(
            "users.info",
            ctx.token,
            { user: id },
            { priority: ctx.priority, signal: abort.signal },
          );
          if (payload?.ok) profile = normalizeProfile(payload.user, id) || null;
          else if (payload?.error === "ratelimited") local = true;
        } else {
          local = true;
        }
      } catch (error) {
        // A deleted/restricted user or a users.info failure is display
        // enrichment only. Back off briefly instead of retrying on every read —
        // unless the failure was ours (deadline/abort/pacer), see above.
        local = isLocalLookupFailure(error, abort.signal);
      } finally {
        abort.dispose();
      }
      const stillCurrent =
        startGeneration === generation &&
        (!ctx.identityIsCurrent || ctx.identityIsCurrent());
      if (profile) {
        if (stillCurrent) {
          profileFailures.delete(id);
          setProfile(id, profile);
        }
        return profile;
      }
      if (stillCurrent && !local) profileFailures.set(id, now() + failureTtlMs);
      return null;
    })();
    profileInFlight.set(id, flight);
    try {
      return await flight.promise;
    } finally {
      if (profileInFlight.get(id) === flight) profileInFlight.delete(id);
    }
  }

  // Synchronous accessors for the message service's own budget/batch loop, so it
  // keeps its maxUserLookupsPerRead accounting over the shared cache. FRESH only:
  // a stale entry is "due for a lookup" (knownProfile still displays it).
  function cachedProfile(id) {
    const cached = profiles.get(id);
    return cached && cached.expiresAt > now() ? cached.profile : null;
  }
  // Fresh-or-stale: the best name this identity knows, with no API call. For
  // display only (response healing, Socket cards, writes' own echo).
  function knownProfile(id) {
    return profiles.get(id)?.profile || null;
  }
  // Every known [id, profile], oldest first (the LRU order).
  function knownProfiles() {
    return [...profiles].map(([id, entry]) => [id, entry.profile]);
  }
  // Restore a durable tier's names as STALE entries: displayable at once, still
  // refreshed by the next read. Never overrides a name this process already
  // holds, and sits behind them in the LRU (restored knowledge is the oldest).
  function seedKnown(entries) {
    const seeds = new Map();
    for (const [id, profile] of Array.isArray(entries) ? entries : []) {
      if (id && profile && typeof profile === "object" && !profiles.has(id)) seeds.set(id, profile);
    }
    if (!seeds.size) return 0;
    const learned = [...profiles];
    profiles.clear();
    for (const [id, profile] of seeds) profiles.set(id, { profile, expiresAt: 0 });
    for (const [id, entry] of learned) profiles.set(id, entry);
    boundMap(profiles);
    return seeds.size;
  }
  function isProfileFailed(id) {
    const until = profileFailures.get(id);
    if (until && until > now()) return true;
    if (until) profileFailures.delete(id);
    return false;
  }
  function seedProfile(id, profile) {
    if (!id || !profile) return;
    profileFailures.delete(id);
    setProfile(id, profile);
  }
  // Seed a usergroup from the bulk directory load so timeline enrichment and the
  // directory tab share one usergroups.list cache.
  function seedGroup(id, value) {
    if (!id || !value) return;
    groups.delete(id);
    groups.set(id, { value, expiresAt: now() + groupTtlMs });
    while (groups.size > maxGroups) groups.delete(groups.keys().next().value);
  }
  function cachedConversationName(id) {
    const name = conversationNames.get(id) || "";
    if (name) {
      conversationNames.delete(id);
      conversationNames.set(id, name);
    }
    return name;
  }
  // The caller fences the metadata read by identity + directory generation
  // before seeding. Missing metadata must not erase an already-known name.
  function seedConversationNames(rawConversations) {
    const changed = [];
    for (const raw of Array.isArray(rawConversations) ? rawConversations : []) {
      const id = raw?.id;
      const name = typeof raw?.name === "string" ? raw.name.trim() : "";
      if (!isSlackConversationId(id) || raw?.is_im || raw?.is_mpim || !name || name === id) continue;
      if (conversationNames.get(id) !== name) changed.push({ id, name });
      conversationNames.delete(id);
      conversationNames.set(id, name);
      while (conversationNames.size > maxConversations && conversationNames.size) {
        conversationNames.delete(conversationNames.keys().next().value);
      }
    }
    return changed;
  }
  function stats() {
    return {
      profiles: profiles.size,
      profileFailures: profileFailures.size,
      profileInFlight: profileInFlight.size,
      groups: groups.size,
      conversations: conversationNames.size,
      groupInFlight: groupFlight ? 1 : 0,
    };
  }

  async function resolveUserName(id, ctx = {}) {
    return slackProfileLabel(await getProfile(id, ctx));
  }

  async function resolveUserProfiles(ids, ctx = {}) {
    const out = new Map();
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (!unique.length) return out;
    const concurrency = Math.max(1, Math.min(4, unique.length));
    let next = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (next < unique.length) {
          if (ctx.identityIsCurrent && !ctx.identityIsCurrent()) return;
          const id = unique[next];
          next += 1;
          const profile = await getProfile(id, ctx);
          if (profile) out.set(id, profile);
        }
      }),
    );
    return out;
  }

  // ONE shared usergroups.list flight for both timeline mention enrichment and
  // the directory tab (they must not double-spend the method bucket). Resolves to
  // the raw payload so the directory tab can build its richer normalized list.
  function runGroupFlight(ctx) {
    if (groupFlight) return groupFlight;
    const startGeneration = generation;
    const abort = makeLookupAbort(ctx.signal, groupLookupTimeoutMs);
    const flight = { promise: null, abort: (reason) => abort.controller.abort(reason) };
    flight.promise = (async () => {
      try {
        if (abort.signal?.aborted) return null;
        const payload = await api(
          "usergroups.list",
          ctx.token,
          { include_users: false, include_disabled: true },
          { priority: ctx.priority, signal: abort.signal },
        );
        const stillCurrent =
          startGeneration === generation &&
          (!ctx.identityIsCurrent || ctx.identityIsCurrent());
        if (!payload?.ok) {
          if (stillCurrent) {
            groupUnavailableUntil =
              now() + (payload?.error === "missing_scope" ? groupTtlMs : groupFailureTtlMs);
          }
          return payload || null;
        }
        if (stillCurrent) {
          for (const raw of Array.isArray(payload.usergroups) ? payload.usergroups : []) {
            const id = typeof raw?.id === "string" ? raw.id : "";
            const handle = raw?.handle || raw?.name || "";
            if (!USER_GROUP_ID_RE.test(id) || !handle) continue;
            groups.delete(id);
            groups.set(id, {
              value: { handle, name: raw?.name || handle },
              expiresAt: now() + groupTtlMs,
            });
            while (groups.size > maxGroups) groups.delete(groups.keys().next().value);
          }
          groupUnavailableUntil = 0;
        }
        return payload;
      } catch {
        if (startGeneration === generation && (!ctx.identityIsCurrent || ctx.identityIsCurrent())) {
          groupUnavailableUntil = now() + groupFailureTtlMs;
        }
        return null;
      } finally {
        abort.dispose();
        if (groupFlight === flight) groupFlight = null;
      }
    })();
    groupFlight = flight;
    return flight;
  }

  // The raw usergroups.list payload via the shared flight — for the directory tab,
  // which needs the full list to build its own normalized entries AND the ok/error
  // status so a missing_scope total-authorization failure still propagates. It
  // also seeds the shared { handle, name } cache as a side effect. Returns null if
  // the flight was aborted/failed at the transport level.
  async function fetchUserGroups(ctx = {}) {
    if (ctx.signal?.aborted) return null;
    return waitForLookup(runGroupFlight(ctx).promise, ctx.signal);
  }

  async function resolveUserGroups(ids, ctx = {}) {
    const out = new Map();
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (
      !unique.length ||
      ctx.signal?.aborted ||
      (ctx.identityIsCurrent && !ctx.identityIsCurrent())
    ) {
      return out;
    }
    const missing = [];
    for (const id of unique) {
      const cached = groups.get(id);
      // A stale group is served as-is and still counts as missing, so the shared
      // flight refreshes it; a fresh result below replaces it.
      if (cached) out.set(id, cached.value);
      if (!cached || cached.expiresAt <= now()) missing.push(id);
    }
    if (!missing.length || ctx.signal?.aborted || groupUnavailableUntil > now()) return out;
    const flight = runGroupFlight(ctx).promise;
    // The message browser passes a short display budget so a cold usergroups.list
    // never delays the timeline; the shared flight continues and seeds the cache
    // for the next read. The notification lane passes none and awaits the flight.
    await waitForLookup(flight, ctx.signal, Number(ctx.budgetMs));
    if (ctx.identityIsCurrent && !ctx.identityIsCurrent()) return new Map();
    if (ctx.signal?.aborted) return out;
    for (const id of missing) {
      const cached = groups.get(id);
      if (cached && cached.expiresAt > now()) out.set(id, cached.value);
    }
    return out;
  }

  // Bump the generation and sever in-flight requests: after either reset an
  // already-sent request must be abandoned, not just fenced out of the cache.
  function severFlights() {
    generation += 1;
    for (const flight of profileInFlight.values()) {
      flight.abort(new Error("Slack directory was invalidated."));
    }
    groupFlight?.abort(new Error("Slack directory was invalidated."));
    profileFailures.clear();
    profileInFlight.clear();
    groupFlight = null;
    groupUnavailableUntil = 0;
  }

  // Hard wipe: the identity/token changed, so nothing learned may survive.
  function clear() {
    severFlights();
    wipeGeneration += 1;
    profiles.clear();
    groups.clear();
    conversationNames.clear();
    owner = null;
  }

  // Same-identity reset (a scope refresh, the first viewer after boot): fence
  // and abort in-flight work like clear(), but keep every name as STALE — still
  // displayed, re-fetched on the next read. Channel names are kept as-is.
  function invalidate() {
    severFlights();
    for (const entry of profiles.values()) entry.expiresAt = 0;
    for (const entry of groups.values()) entry.expiresAt = 0;
  }

  // Bind the names to one Slack identity ("TEAM:USER"). The same owner keeps
  // everything; a first owner keeps what was learned under the current token;
  // a DIFFERENT owner hard-wipes first. Returns true when ownership changed.
  function adoptIdentity(key) {
    if (!key || key === owner) return false;
    if (owner) clear();
    owner = key;
    return true;
  }

  return {
    getProfile,
    resolveUserName,
    resolveUserProfiles,
    resolveUserGroups,
    fetchUserGroups,
    cachedProfile,
    knownProfile,
    knownProfiles,
    isProfileFailed,
    seedProfile,
    seedKnown,
    seedGroup,
    cachedConversationName,
    seedConversationNames,
    stats,
    clear,
    invalidate,
    adoptIdentity,
    get owner() {
      return owner;
    },
    // Exposed for the directory's own unit probe.
    get generation() {
      return generation;
    },
  };
}
