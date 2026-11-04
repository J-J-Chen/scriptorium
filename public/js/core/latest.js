// @ts-check
// core/latest.js — the newest load wins (4.30). It replaces the hand-rolled
// `const generation = ++xGeneration; ...; if (generation !== xGeneration)
// return;` guards.
//
//   const notifications = createLatestResource((signal, url) => fetch(url, { signal }));
//   const result = await notifications.load(url);
//   if (result.superseded) return;
//   use(result.value);
//
// load() aborts the load in flight through its AbortController and starts a new
// one. It resolves { superseded: false, value }, or { superseded: true } once a
// newer load() or cancel() replaced it; the replaced load's value, or its
// error (the AbortError included), is dropped. A current load's error
// rejects. cancel() aborts the load in flight without starting one, for a
// fence that must keep an older answer from landing.
export function createLatestResource(fetcher) {
  let current = null;

  async function load(...args) {
    current?.abort();
    const mine = new AbortController();
    current = mine;
    try {
      const value = await fetcher(mine.signal, ...args);
      return current === mine ? { superseded: false, value } : { superseded: true };
    } catch (error) {
      if (current !== mine) return { superseded: true };
      throw error;
    } finally {
      if (current === mine) current = null;
    }
  }

  function cancel() {
    current?.abort();
    current = null;
  }

  return Object.freeze({ load, cancel });
}
