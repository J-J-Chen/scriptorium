// Bounded concurrency (phase 4 increment 4.8): the one mapLimit, replacing the
// four plugin copies (pr-review-checkout, pr-review-service, slack-wake-manager
// and slack-notifications' slackMapLimited), which had drifted apart.
//
// mapLimit(items, limit, fn, {signal}) runs fn(item, index) with at most
// `limit` calls in flight and resolves to the results in input order.
// - The first rejection rejects the whole call (Promise.all over the workers),
//   as every old copy did; the other workers keep draining their queue in the
//   background, and their later results and rejections go nowhere.
// - Once `signal` aborts, no new item starts; calls already in flight run to
//   their end, and the skipped items' results stay undefined.
// - limit is coerced as Math.min does (as before): <= 0, NaN, null, undefined
//   or a non-numeric string yields no workers, so nothing runs and the result
//   is items.length holes; a numeric string or true counts as its number ("2"
//   runs two). A limit above items.length runs one worker per item; an empty
//   array resolves to [].
// Callers that ignore the results (pr-review-service) still work.
// Imports nothing (layering rule S2).

export async function mapLimit(items, limit, fn, { signal } = {}) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length && !signal?.aborted) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) || 0 }, () => worker()));
  return results;
}
