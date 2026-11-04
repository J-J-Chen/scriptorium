// @ts-check
// core/store.js — FE state slices (4.30). core/state.js splits the page state
// into a few named slices, each one createSlice(); probe-fe-layering (s)
// checks every read and write names a field of its slice and budgets the
// writes from outside each field's owner.
//
// get() returns the slice's live view, always the same object. Each field is
// a getter whose setter throws, so `slice.get().field = value` fails even in
// sloppy code (a probe's page.evaluate) and a write can't skip the
// subscribers. Nested objects and arrays are not frozen: changing one in place
// (`get().terminalOrders[key] = order`) stays allowed and notifies no one.
//
// set(patch) assigns each listed field (an unknown field throws) and notifies
// the subscribers with the patch's keys; a subscriber reads through get().
// Every set notifies, even when a value is unchanged: a write means
// "re-render", as the call that followed each write did before. So a
// subscriber that writes a slice writes only on a real change. Delivery is
// synchronous, in subscription order. One queue serves every slice: a set()
// made while any subscriber is being notified is delivered after that round,
// never nested inside it. A subscriber's throw reaches the set() caller, as
// the render call it replaced would have, and drops the rest of the queue.
const MAX_ROUNDS = 100;
const queue = [];
let delivering = false;

function deliver(subscribers, keys) {
  queue.push({ subscribers, keys });
  if (delivering) return;
  delivering = true;
  try {
    for (let round = 0; queue.length; round += 1) {
      if (round === MAX_ROUNDS) throw new Error("state slices: a subscriber keeps setting them");
      const next = queue.shift();
      for (const subscriber of [...next.subscribers]) subscriber(next.keys);
    }
  } finally {
    delivering = false;
    queue.length = 0;
  }
}

export function createSlice(name, initial) {
  const values = { ...initial };
  const view = {};
  for (const key of Object.keys(values)) {
    Object.defineProperty(view, key, {
      enumerable: true,
      get: () => values[key],
      set: () => {
        throw new TypeError(`${name}.${key}: write it with ${name}.set()`);
      },
    });
  }
  Object.preventExtensions(view);
  const subscribers = new Set();

  function set(patch) {
    const keys = Object.keys(patch);
    for (const key of keys) {
      if (!Object.hasOwn(values, key)) throw new Error(`${name}: no field "${key}"`);
    }
    for (const key of keys) values[key] = patch[key];
    if (keys.length && subscribers.size) deliver(subscribers, keys);
  }

  return Object.freeze({
    name,
    get: () => view,
    set,
    subscribe(subscriber) {
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },
  });
}
