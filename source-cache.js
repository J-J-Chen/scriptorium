// source-cache.js — a small TTL cache with a mid-read invalidation guard and an
// optional on-publish nudge. Generalizes the Linear notifications GET's
// "serve-within-maxAge, else read, and if an invalidate landed mid-read keep the
// post-invalidate cache" logic so the SAME warm cache backs a browser poll AND
// the store's reconcile-driven warmer — no duplicate upstream calls beyond one
// read per TTL.
//
// createCachedRead({ read, ttlMs, retryTtlMs, freshFloorMs, now, onPublish })
//   read()        async () -> { configured, error, ... } (the source read)
//   ttlMs         cache TTL for a good read; retryTtlMs for an errored/unconfigured one
//   freshFloorMs  the max-age a { fresh:true } fetch will still serve from cache
//   onPublish     called after a fresh read is written to the cache (e.g. bump the store)
export function createCachedRead({ read, ttlMs, retryTtlMs, freshFloorMs, now = Date.now, onPublish }) {
  let cache = { at: 0, ttl: ttlMs, data: null };
  let gen = 0;

  const get = () => cache;

  // A mark-read/dismiss/connect clears the cache AND bumps the generation, so a
  // read already in flight cannot write its pre-ack snapshot back.
  function invalidate() {
    gen += 1;
    cache = { at: 0, ttl: ttlMs, data: null };
  }

  // Seed the cache directly (test seam / restore) with a caller-chosen TTL, and
  // bump the generation so an in-flight read cannot overwrite the seeded value.
  function seed(data, { at, ttl } = {}) {
    gen += 1;
    cache = { at: at ?? now(), ttl: ttl ?? ttlMs, data };
  }

  async function fetch({ fresh = false } = {}) {
    const t = now();
    const maxAge = fresh ? freshFloorMs : cache.ttl;
    if (cache.data && t - cache.at < maxAge) return cache.data;
    const startGen = gen;
    const result = await read();
    if (startGen !== gen) {
      // An invalidate()/seed() landed mid-read — prefer the post-invalidate
      // cache over writing this now-stale snapshot back for the next TTL.
      return cache.data ?? result;
    }
    const ttl = result.configured && !result.error ? ttlMs : retryTtlMs;
    cache = { at: t, ttl, data: result };
    onPublish?.();
    return result;
  }

  return { get, invalidate, seed, fetch };
}
