// Unit probe for slack-directory.js: the ONE shared Slack user-profile +
// usergroup cache both surfaces acquire through. Fake api + fake clock — no
// server, no network.
//
// Pins: full profiles are stored (avatar url survives); resolveUserName derives
// the same display name the display layer does; two concurrent callers issue ONE
// users.info; TTL expiry re-fetches; a usergroups.list failure latches
// unavailableUntil (no immediate re-call); clear() bumps the generation so a late
// in-flight resolve started before the reset cannot repopulate the next identity.
// Sticky names: an expired name is still served while it re-fetches and when the
// refresh fails; a local abort (also the client's own wrapped deadline) is never
// negative-cached; invalidate() keeps names but fences + aborts, and a lookup it
// cuts off still answers with the stale name (clear() does not); adoptIdentity()
// wipes only for a DIFFERENT owner; the one canonical label order
// (display -> real -> handle) holds for users.info too.
import { check, finish } from "../../../scripts/probe-lib.mjs";
import { SlackApiError } from "../server/slack-api.js";
import { createSlackDirectory } from "../server/slack-directory.js";
import { compactUserProfile } from "../server/slack-message-service.js";

let clock = 1_000_000;
const now = () => clock;

function makeDirectory(responder, extra = {}) {
  const calls = [];
  const api = async (method, token, params) => {
    calls.push({ method, token, params });
    return responder(method, params, calls.length);
  };
  const directory = createSlackDirectory({
    api,
    normalizeProfile: compactUserProfile,
    now,
    profileTtlMs: 10_000,
    groupTtlMs: 10_000,
    failureTtlMs: 5_000,
    groupFailureTtlMs: 5_000,
    ...extra,
  });
  return { directory, calls };
}

const ctx = { token: "xoxp-t", identityIsCurrent: () => true };

// --- resolveUserName matches the display layer's profileName over compactUserProfile
// (the canonical slackProfileLabel order: display_name, real_name, then the
// username). Both Slack surfaces derive the name the same way from the ONE cache. ---
{
  const { directory } = makeDirectory((method, params) => {
    const map = {
      U1: { ok: true, user: { id: "U1", name: "raw1", real_name: "Real One", profile: { display_name: "Disp One" } } },
      U2: { ok: true, user: { id: "U2", real_name: "Real Two", profile: {} } }, // no username -> real_name
      U3: { ok: true, user: { id: "U3", name: "raw3", profile: {} } }, // username only
    };
    return map[params.user] || { ok: false, error: "user_not_found" };
  });
  const [n1, n2, n3] = await Promise.all([
    directory.resolveUserName("U1", ctx),
    directory.resolveUserName("U2", ctx),
    directory.resolveUserName("U3", ctx),
  ]);
  check(
    "resolveUserName prefers display_name, then real_name/username (consistent with the browser)",
    n1 === "Disp One" && n2 === "Real Two" && n3 === "raw3",
    JSON.stringify({ n1, n2, n3 }),
  );
}

// --- resolveUserProfiles returns full profiles incl. avatar url ---
{
  const { directory } = makeDirectory(() => ({
    ok: true,
    user: { id: "U9", profile: { display_name: "Nine", real_name: "User Nine", image_72: "https://slack/a.png" } },
  }));
  const profiles = await directory.resolveUserProfiles(["U9"], ctx);
  const p = profiles.get("U9");
  check(
    "resolveUserProfiles returns the full compact profile with avatar",
    p && p.display_name === "Nine" && p.real_name === "User Nine" && p.image_72 === "https://slack/a.png",
    JSON.stringify(p),
  );
}

// --- two concurrent callers issue ONE users.info (in-flight dedupe) ---
{
  const { directory, calls } = makeDirectory(async () => {
    await new Promise((r) => setTimeout(r, 5));
    return { ok: true, user: { id: "U5", profile: { display_name: "Five" } } };
  });
  const [a, b] = await Promise.all([directory.getProfile("U5", ctx), directory.getProfile("U5", ctx)]);
  check(
    "two concurrent getProfile(U5) issue exactly one users.info",
    a?.display_name === "Five" && b?.display_name === "Five" &&
      calls.filter((c) => c.method === "users.info").length === 1,
    `calls=${calls.length}`,
  );
}

// --- cache hit avoids a second call; TTL expiry re-fetches ---
{
  clock = 2_000_000;
  const { directory, calls } = makeDirectory(() => ({ ok: true, user: { id: "U7", profile: { display_name: "Seven" } } }));
  await directory.getProfile("U7", ctx);
  await directory.getProfile("U7", ctx); // cache hit
  const callsAfterHit = calls.length;
  clock += 10_001; // past profileTtlMs (10_000)
  await directory.getProfile("U7", ctx); // expired -> re-fetch
  check(
    "a cache hit skips users.info and an expired entry re-fetches",
    callsAfterHit === 1 && calls.length === 2,
    `afterHit=${callsAfterHit} total=${calls.length}`,
  );
}

// --- usergroups.list failure latches unavailableUntil (no immediate re-call) ---
{
  clock = 3_000_000;
  const { directory, calls } = makeDirectory((method) =>
    method === "usergroups.list" ? { ok: false, error: "ratelimited" } : { ok: false, error: "x" },
  );
  const first = await directory.resolveUserGroups(["S1"], ctx);
  const second = await directory.resolveUserGroups(["S1"], ctx); // within the latch window
  check(
    "a usergroups.list failure latches: the second resolve does not re-call",
    first.size === 0 && second.size === 0 &&
      calls.filter((c) => c.method === "usergroups.list").length === 1,
    `groupCalls=${calls.filter((c) => c.method === "usergroups.list").length}`,
  );
}

// --- usergroups success caches {handle,name}; clear() empties it ---
{
  clock = 4_000_000;
  const { directory, calls } = makeDirectory((method) =>
    method === "usergroups.list"
      ? { ok: true, usergroups: [{ id: "S2", handle: "eng", name: "Engineering" }] }
      : { ok: false },
  );
  const groups = await directory.resolveUserGroups(["S2"], ctx);
  const cachedAgain = await directory.resolveUserGroups(["S2"], ctx); // cache hit, no re-call
  directory.clear();
  const afterClear = await directory.resolveUserGroups(["S2"], ctx); // re-fetch after clear
  check(
    "usergroups resolve caches {handle,name}, hits cache, and clear() forces a re-fetch",
    groups.get("S2")?.handle === "eng" && groups.get("S2")?.name === "Engineering" &&
      cachedAgain.get("S2")?.handle === "eng" &&
      afterClear.get("S2")?.handle === "eng" &&
      calls.filter((c) => c.method === "usergroups.list").length === 2,
    `groupCalls=${calls.filter((c) => c.method === "usergroups.list").length}`,
  );
}

// --- clear() bumps generation: a late resolve started before it does NOT cache ---
{
  clock = 5_000_000;
  let release;
  const gate = new Promise((r) => (release = r));
  const { directory, calls } = makeDirectory(async () => {
    await gate;
    return { ok: true, user: { id: "U8", profile: { display_name: "Eight" } } };
  });
  const inflight = directory.getProfile("U8", ctx);
  directory.clear(); // reset while the resolve is in flight
  release();
  await inflight;
  // The late resolve must not have populated the post-clear cache: a fresh
  // getProfile issues a NEW users.info.
  const after = await directory.getProfile("U8", ctx);
  check(
    "a resolve started before clear() does not repopulate the next generation's cache",
    after?.display_name === "Eight" &&
      calls.filter((c) => c.method === "users.info").length === 2,
    `userCalls=${calls.filter((c) => c.method === "users.info").length}`,
  );
}

// --- an identity-changed ctx never writes the cache ---
{
  clock = 6_000_000;
  const { directory, calls } = makeDirectory(() => ({ ok: true, user: { id: "U0", profile: { display_name: "Zero" } } }));
  const staleCtx = { token: "xoxp-t", identityIsCurrent: () => false };
  const name = await directory.resolveUserName("U0", staleCtx);
  const cached = directory.cachedProfile("U0");
  check(
    "an identity-changed ctx resolves empty and caches nothing",
    name === "" && cached === null && calls.length === 0,
    `name='${name}' calls=${calls.length}`,
  );
}

// Channel names are passive metadata, shared across surfaces without another
// upstream lookup or profile TTL. Later list/info results also carry renames.
{
  const { directory, calls } = makeDirectory(() => ({ ok: false }));
  const seeded = directory.seedConversationNames([
    { id: "C1", name: " engineering " },
    { id: "G1", name: "private-channel", is_private: true },
  ]);
  clock += 24 * 60 * 60_000;
  check(
    "channel names survive profile TTLs and include private channels",
    JSON.stringify(seeded) === JSON.stringify([
      { id: "C1", name: "engineering" }, { id: "G1", name: "private-channel" },
    ]) && directory.cachedConversationName("C1") === "engineering" &&
      directory.cachedConversationName("G1") === "private-channel",
    JSON.stringify(seeded),
  );
  const unchanged = directory.seedConversationNames([{ id: "C1", name: "engineering" }]);
  const renamed = directory.seedConversationNames([{ id: "C1", name: "product-engineering" }]);
  check(
    "seeding reports only changed names and replaces a renamed channel",
    unchanged.length === 0 && renamed.length === 1 && renamed[0].id === "C1" &&
      renamed[0].name === "product-engineering" &&
      directory.cachedConversationName("C1") === "product-engineering",
    JSON.stringify({ unchanged, renamed }),
  );
  const ignored = directory.seedConversationNames([
    null, {}, { id: "C1" }, { id: "C1", name: "   " },
    { id: "C1", name: "C1" }, { id: "C1", name: 123 },
    { id: "invalid-id", name: "bad" }, { id: 42, name: "bad" },
    { id: "D1", name: "someone", is_im: true },
    { id: "G2", name: "mpdm-someone", is_mpim: true },
  ]);
  check(
    "invalid, missing, ID-placeholder and DM metadata cannot overwrite channel names",
    ignored.length === 0 && directory.seedConversationNames(null).length === 0 &&
      directory.cachedConversationName("C1") === "product-engineering" &&
      directory.cachedConversationName("D1") === "" &&
      directory.cachedConversationName("G2") === "" && directory.stats().conversations === 2,
    JSON.stringify(directory.stats()),
  );
  check(
    "channel-name reads and seeds never call Slack",
    directory.cachedConversationName("CUNKNOWN") === "" && calls.length === 0,
    `calls=${calls.length}`,
  );
  const generation = directory.generation;
  directory.clear();
  check(
    "clear removes channel names with the rest of the identity's directory",
    directory.generation === generation + 1 && directory.stats().conversations === 0 &&
      directory.cachedConversationName("C1") === "" && directory.cachedConversationName("G1") === "",
    JSON.stringify(directory.stats()),
  );
}

{
  const { directory } = makeDirectory(() => ({ ok: false }), { maxConversations: 2 });
  directory.seedConversationNames([{ id: "C1", name: "one" }, { id: "C2", name: "two" }]);
  const unchanged = directory.seedConversationNames([{ id: "C1", name: "one" }]);
  directory.seedConversationNames([{ id: "C3", name: "three" }]);
  check(
    "channel names are bounded and seeding the same name refreshes its LRU position",
    unchanged.length === 0 && directory.stats().conversations === 2 &&
      directory.cachedConversationName("C2") === "" && directory.cachedConversationName("C1") === "one",
    JSON.stringify(directory.stats()),
  );
  directory.seedConversationNames([{ id: "C4", name: "four" }]);
  check(
    "using a cached channel name refreshes its LRU position",
    directory.cachedConversationName("C3") === "" && directory.cachedConversationName("C1") === "one" &&
      directory.cachedConversationName("C4") === "four",
    JSON.stringify(directory.stats()),
  );
}

// Joining another surface's lookup must honor the joiner's own read deadline.
// Its abort must leave the original caller's request (and eventual cache fill)
// alone. The held API deliberately cannot finish until after these assertions.
for (const kind of ["profile", "groups", "raw-groups"]) {
  let release;
  let upstreamSignal;
  let calls = 0;
  const held = new Promise((resolve) => { release = resolve; });
  const directory = createSlackDirectory({
    normalizeProfile: compactUserProfile,
    api: (_method, _token, _params, options) => {
      calls += 1;
      upstreamSignal = options.signal;
      return held;
    },
  });
  const lookup = (options) => kind === "profile"
    ? directory.getProfile("UDEADLINE", options)
    : kind === "groups"
      ? directory.resolveUserGroups(["SDEADLINE"], options)
      : directory.fetchUserGroups(options);
  const first = lookup(ctx);
  const controller = new AbortController();
  let joinedSettled = false;
  const joined = lookup({ ...ctx, signal: controller.signal }).then((value) => {
    joinedSettled = true;
    return value;
  });
  controller.abort(new Error("notification read deadline"));
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  check(`${kind}: a joining caller stops at its own deadline`, joinedSettled);
  check(`${kind}: canceling a joiner preserves the one shared upstream request`,
    calls === 1 && !upstreamSignal.aborted);
  release(kind === "profile"
    ? { ok: true, user: { id: "UDEADLINE", profile: { display_name: "Deadline" } } }
    : { ok: true, usergroups: [{ id: "SDEADLINE", handle: "deadline" }] });
  const [original, canceled] = await Promise.all([first, joined]);
  check(`${kind}: the original lookup succeeds after the joiner cancels`,
    kind === "profile" ? original?.display_name === "Deadline"
      : kind === "groups" ? original?.get("SDEADLINE")?.handle === "deadline"
        : original?.ok === true);
  check(`${kind}: a canceled joiner does not receive the late result`,
    kind === "groups" ? canceled.size === 0 : canceled === null);
  if (kind === "profile") {
    check("the surviving shared profile lookup still warms the cache",
      directory.cachedProfile("UDEADLINE")?.display_name === "Deadline");
  }
  directory.clear();
}

// Cached partial enrichment must still obey the identity fence when a deadline
// releases a joining caller before the old identity's missing lookup completes.
{
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const { directory } = makeDirectory(() => held);
  directory.seedGroup("SCACHED", { handle: "previous-identity" });
  const owner = directory.fetchUserGroups(ctx);
  const controller = new AbortController();
  let current = true;
  const joined = directory.resolveUserGroups(["SCACHED", "SMISSING"], {
    ...ctx, signal: controller.signal, identityIsCurrent: () => current,
  });
  current = false;
  controller.abort();
  // Release the owner too so the regression cannot hang the probe.
  release({ ok: true, usergroups: [] });
  check("a canceled group lookup discards cached partials after an identity change",
    (await joined).size === 0);
  await owner;
  directory.clear();
}

// --- the canonical label order: display_name, then real_name, then the handle.
// compactUserProfile keeps the handle in `name` (it used to masquerade as
// display_name, so users.info said "handle" where users.list said "Real"). ---
{
  const { directory } = makeDirectory((method, params) => ({
    ok: true,
    user: { id: params.user, name: "handle", profile: { display_name: "", real_name: "Real" } },
  }));
  const name = await directory.resolveUserName("UORDER", ctx);
  const profile = directory.cachedProfile("UORDER");
  check(
    "an empty display name falls back to the real name before the handle",
    name === "Real" && profile?.display_name === "" && profile?.real_name === "Real" &&
      profile?.name === "handle",
    JSON.stringify({ name, profile }),
  );
}

// --- stale-while-revalidate: an expired name is served and still re-fetched ---
{
  clock = 7_000_000;
  let mode = "ok";
  let release;
  const calls = [];
  const directory = createSlackDirectory({
    normalizeProfile: compactUserProfile,
    now,
    profileTtlMs: 10_000,
    failureTtlMs: 5_000,
    // Like the real transport: a held request rejects when its signal aborts.
    api: async (method, _token, params, options) => {
      calls.push({ method, params });
      if (mode === "fail") return { ok: false, error: "fatal_error" };
      if (mode === "hold") {
        await new Promise((resolve, reject) => {
          release = resolve;
          options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
        });
      }
      return { ok: true, user: { id: "USTALE", profile: { display_name: mode === "renamed" ? "Renamed" : "Stale Name" } } };
    },
  });
  await directory.getProfile("USTALE", ctx);
  clock += 10_001; // past profileTtlMs
  check(
    "an expired name is not fresh but is still known",
    directory.cachedProfile("USTALE") === null &&
      directory.knownProfile("USTALE")?.display_name === "Stale Name",
  );
  mode = "fail";
  const onFailure = await directory.resolveUserName("USTALE", ctx);
  check(
    "a failed refresh returns the stale name instead of nothing",
    onFailure === "Stale Name" && calls.length === 2,
    `name='${onFailure}' calls=${calls.length}`,
  );
  const duringBackoff = await directory.resolveUserName("USTALE", ctx);
  check(
    "a definitive failure still backs off, and the backoff serves the stale name",
    duringBackoff === "Stale Name" && calls.length === 2 && directory.isProfileFailed("USTALE"),
    `calls=${calls.length}`,
  );
  clock += 5_001; // past failureTtlMs
  mode = "hold";
  const controller = new AbortController();
  const deadline = directory.getProfile("USTALE", { ...ctx, signal: controller.signal });
  while (!release) await Promise.resolve();
  controller.abort(new Error("read deadline"));
  const atDeadline = await deadline;
  check(
    "a refresh cut off at the caller's deadline returns the stale name",
    atDeadline?.display_name === "Stale Name" && calls.length === 3,
    JSON.stringify(atDeadline),
  );
  check("a local abort is never negative-cached", !directory.isProfileFailed("USTALE"));
  mode = "renamed";
  clock += 1;
  const refreshed = await directory.resolveUserName("USTALE", ctx);
  check(
    "the next read re-fetches immediately after a local abort and replaces the stale name",
    refreshed === "Renamed" && calls.length === 4 && directory.cachedProfile("USTALE")?.display_name === "Renamed",
    `name='${refreshed}' calls=${calls.length}`,
  );
}

// --- local failures (timeouts, pacer, cooldown fast-fails) are not negative-cached ---
{
  clock = 7_500_000;
  const errors = {
    UTIMEOUT: Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    UPACED: Object.assign(new Error("paced"), { name: "SlackPacedError", paced: true }),
    UCOOL: Object.assign(new Error("cooling down"), { status: 429, slackError: "ratelimited" }),
    UBROKEN: new Error("unexpected"),
    // The Web API client's own overall deadline arrives wrapped: a SlackApiError
    // with no status whose cause is the TimeoutError.
    UWRAPPED: new SlackApiError("Unable to reach Slack.", {
      method: "users.info",
      cause: Object.assign(new Error("Slack request timed out."), { name: "TimeoutError" }),
    }),
  };
  const { directory } = makeDirectory((method, params) => {
    if (params.user === "URATELIMITED") return { ok: false, error: "ratelimited" };
    if (params.user === "UGONE") return { ok: false, error: "user_not_found" };
    throw errors[params.user];
  });
  const ids = [...Object.keys(errors), "URATELIMITED", "UGONE"];
  for (const id of ids) await directory.getProfile(id, ctx);
  const failed = ids.filter((id) => directory.isProfileFailed(id));
  check(
    "only definitive failures earn the backoff; local and rate-limit failures do not",
    JSON.stringify(failed) === JSON.stringify(["UBROKEN", "UGONE"]),
    JSON.stringify(failed),
  );
}

// --- groups: an expired group is served stale while the shared flight refreshes ---
{
  clock = 7_800_000;
  let handle = "eng";
  let fail = false;
  const { directory, calls } = makeDirectory((method) =>
    method === "usergroups.list"
      ? fail ? { ok: false, error: "fatal_error" } : { ok: true, usergroups: [{ id: "SSTALE", handle }] }
      : { ok: false },
  );
  await directory.resolveUserGroups(["SSTALE"], ctx);
  clock += 10_001;
  fail = true;
  const stale = await directory.resolveUserGroups(["SSTALE"], ctx);
  clock += 5_001;
  fail = false;
  handle = "engineering";
  const refreshed = await directory.resolveUserGroups(["SSTALE"], ctx);
  check(
    "an expired group is served while refreshing and replaced by the fresh result",
    stale.get("SSTALE")?.handle === "eng" && refreshed.get("SSTALE")?.handle === "engineering" &&
      calls.filter((call) => call.method === "usergroups.list").length === 3,
    JSON.stringify({ stale: [...stale], refreshed: [...refreshed], calls: calls.length }),
  );
}

// --- invalidate(): keeps names (stale), fences late writes and aborts flights ---
{
  clock = 8_000_000;
  let release;
  let holdNext = false;
  const { directory, calls } = makeDirectory(async (method, params) => {
    if (method === "usergroups.list") return { ok: true, usergroups: [{ id: "SKEEP", handle: "keep" }] };
    if (holdNext) {
      holdNext = false;
      await new Promise((resolve) => { release = resolve; });
      return { ok: true, user: { id: params.user, profile: { display_name: "Late Write" } } };
    }
    return { ok: true, user: { id: params.user, profile: { display_name: `Name ${params.user}` } } };
  });
  await directory.getProfile("UKEEP", ctx);
  await directory.resolveUserGroups(["SKEEP"], ctx);
  directory.seedConversationNames([{ id: "CKEEP", name: "kept-channel" }]);
  holdNext = true;
  const late = directory.getProfile("ULATE", ctx);
  while (!release) await Promise.resolve();
  const generation = directory.generation;
  directory.invalidate();
  release();
  await late;
  check(
    "invalidate keeps names and groups as stale, keeps channel names, bumps the generation",
    directory.generation === generation + 1 &&
      directory.cachedProfile("UKEEP") === null &&
      directory.knownProfile("UKEEP")?.display_name === "Name UKEEP" &&
      directory.cachedConversationName("CKEEP") === "kept-channel" &&
      directory.stats().groups === 1,
    JSON.stringify(directory.stats()),
  );
  check(
    "a lookup started before invalidate cannot write after it",
    directory.knownProfile("ULATE") === null && directory.stats().profileInFlight === 0,
    JSON.stringify(directory.knownProfile("ULATE")),
  );
  const refreshed = await directory.resolveUserName("UKEEP", ctx);
  check(
    "an invalidated name re-fetches on the next read",
    refreshed === "Name UKEEP" && directory.cachedProfile("UKEEP")?.display_name === "Name UKEEP" &&
      calls.filter((call) => call.method === "users.info").length === 3,
    `calls=${calls.length}`,
  );
}

{
  let upstreamSignal;
  const directory = createSlackDirectory({
    normalizeProfile: compactUserProfile,
    api: (_method, _token, _params, options) => {
      upstreamSignal = options.signal;
      return new Promise(() => {});
    },
  });
  const pending = directory.getProfile("UABORT", ctx);
  directory.invalidate();
  check("invalidate aborts an already-sent profile request", upstreamSignal?.aborted === true);
  void pending;
}

// --- a refresh cut off by invalidate() still answers with the stale name ------
// The restart race: a notification read is refreshing a restored (stale) DM peer
// when the first Messages viewer invalidates the directory. The name is still
// the identity's answer — returning "" made that card "Direct message". A hard
// clear() is different: the entry is gone and nothing may be handed out.
{
  clock = 8_500_000;
  let started = 0;
  const directory = createSlackDirectory({
    normalizeProfile: compactUserProfile,
    now,
    // Like fetch: a held request rejects with the abort reason once severed.
    api: (_method, _token, _params, options) => {
      started += 1;
      return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
      });
    },
  });
  directory.seedKnown([["URESTORED", { display_name: "Alice A", real_name: "", name: "alice", image_72: null }]]);
  const pending = directory.resolveUserName("URESTORED", ctx);
  while (!started) await Promise.resolve();
  directory.invalidate();
  const afterInvalidate = await pending;
  check(
    "a refresh severed by a same-identity invalidate() returns the stale name",
    afterInvalidate === "Alice A" && directory.knownProfile("URESTORED")?.display_name === "Alice A" &&
      !directory.isProfileFailed("URESTORED"),
    `name='${afterInvalidate}'`,
  );
  started = 0;
  const wiped = directory.resolveUserName("URESTORED", ctx);
  while (!started) await Promise.resolve();
  directory.clear();
  const afterClear = await wiped;
  check(
    "a refresh severed by a hard clear() returns nothing",
    afterClear === "" && directory.knownProfile("URESTORED") === null,
    `name='${afterClear}'`,
  );
}

// --- adoptIdentity: same/null/different owner ---
{
  const { directory } = makeDirectory((method, params) => ({
    ok: true, user: { id: params.user, profile: { display_name: `Name ${params.user}` } },
  }));
  await directory.getProfile("UFIRST", ctx);
  const first = directory.adoptIdentity("T1:U1");
  check(
    "a first owner keeps what was learned under the current token",
    first === true && directory.owner === "T1:U1" && directory.knownProfile("UFIRST") !== null,
  );
  const generation = directory.generation;
  const same = directory.adoptIdentity("T1:U1");
  const empty = directory.adoptIdentity(null) || directory.adoptIdentity("");
  check(
    "the same owner and an empty key are no-ops",
    same === false && empty === false && directory.owner === "T1:U1" &&
      directory.generation === generation && directory.knownProfile("UFIRST") !== null,
  );
  directory.seedConversationNames([{ id: "COLD", name: "old-workspace" }]);
  const other = directory.adoptIdentity("T2:U2");
  check(
    "a different owner hard-wipes names and channels before taking ownership",
    other === true && directory.owner === "T2:U2" && directory.knownProfile("UFIRST") === null &&
      directory.cachedConversationName("COLD") === "" && directory.generation === generation + 1,
    JSON.stringify(directory.stats()),
  );
  directory.clear();
  check("clear() also forgets the owner", directory.owner === null);
}

// --- durable-tier seams: onProfile after fenced writes, seedKnown, knownProfiles ---
{
  clock = 9_000_000;
  const recorded = [];
  let release;
  let holdNext = false;
  const { directory } = makeDirectory(async (method, params) => {
    if (holdNext) {
      holdNext = false;
      await new Promise((resolve) => { release = resolve; });
    }
    return { ok: true, user: { id: params.user, profile: { display_name: `Name ${params.user}` } } };
  }, {
    onProfile: (id, profile) => recorded.push([id, profile.display_name]),
    maxProfiles: 3,
  });
  await directory.getProfile("ULOOKUP", ctx);
  directory.seedProfile("USEED", { display_name: "Seeded", real_name: "", name: "", image_72: null });
  holdNext = true;
  const fenced = directory.getProfile("UFENCED", ctx);
  while (!release) await Promise.resolve();
  directory.invalidate();
  release();
  await fenced;
  check(
    "onProfile sees every fenced write (lookup + seed) and never a fenced-out one",
    JSON.stringify(recorded) === JSON.stringify([["ULOOKUP", "Name ULOOKUP"], ["USEED", "Seeded"]]),
    JSON.stringify(recorded),
  );
  const seeded = directory.seedKnown([
    ["ULOOKUP", { display_name: "Restored must not win" }],
    ["UDISK", { display_name: "From Disk", real_name: "", name: "", image_72: null }],
  ]);
  check(
    "seedKnown adds stale entries without overriding known names or calling onProfile",
    seeded === 1 && directory.knownProfile("UDISK")?.display_name === "From Disk" &&
      directory.cachedProfile("UDISK") === null &&
      directory.knownProfile("ULOOKUP")?.display_name === "Name ULOOKUP" && recorded.length === 2,
    JSON.stringify(directory.knownProfiles()),
  );
  check(
    "restored entries sit behind learned ones in the LRU and the bound evicts them first",
    JSON.stringify(directory.knownProfiles().map(([id]) => id)) ===
      JSON.stringify(["UDISK", "ULOOKUP", "USEED"]),
    JSON.stringify(directory.knownProfiles().map(([id]) => id)),
  );
  directory.seedKnown([["UDISK2", { display_name: "Second Disk" }]]);
  check(
    "the profile bound counts stale entries and evicts the oldest restored one",
    directory.stats().profiles === 3 && directory.knownProfile("UDISK2") === null &&
      directory.knownProfile("UDISK")?.display_name === "From Disk",
    JSON.stringify(directory.knownProfiles().map(([id]) => id)),
  );
}

finish("probe-slack-directory");
