// @ts-check
// In-memory bounded cache for the Slack message service: a time + size bounded
// LRU with stale-grace reads. Pure over its injected { maxEntries, maxBytes,
// now }; no token or transport.
// Moved from slack-message-service.js in the 2026-09 refactor (refactor-history.md).

export function roughBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return 0;
  }
}

export class TimedLruCache {
  constructor({ maxEntries, maxBytes, now }) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.now = now;
    this.map = new Map();
    this.bytes = 0;
  }

  get size() {
    return this.map.size;
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.delete(key);
      return null;
    }
    // Map insertion order is our LRU order.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  getStale(key, graceMs) {
    const entry = this.map.get(key);
    if (!entry) return null;
    const boundedGrace = Math.max(0, Number(graceMs) || 0);
    if (entry.expiresAt + boundedGrace <= this.now()) {
      this.delete(key);
      return null;
    }
    // A cache-first open is real use, so it participates in the same bounded
    // LRU order as a fresh-TTL hit. Writes and identity changes still delete
    // the entry rather than allowing this path to resurrect it.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs) {
    const bytes = roughBytes(value);
    if (bytes > this.maxBytes) return false;
    this.delete(key);
    const entry = { value, expiresAt: this.now() + ttlMs, bytes };
    this.map.set(key, entry);
    this.bytes += bytes;
    this.evict();
    return true;
  }

  delete(key) {
    const entry = this.map.get(key);
    if (!entry) return;
    this.map.delete(key);
    this.bytes = Math.max(0, this.bytes - entry.bytes);
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
  }

  // Invalidating is preferable to serving an old timeline after a write. It
  // also bounds cache work to the one conversation involved in that write.
  invalidateWhere(predicate) {
    let invalidated = 0;
    for (const [key, entry] of [...this.map.entries()]) {
      if (entry.expiresAt <= this.now()) {
        this.delete(key);
        continue;
      }
      if (predicate(entry.value, key)) {
        this.delete(key);
        invalidated += 1;
      }
    }
    return invalidated;
  }

  evict() {
    while (this.map.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.map.keys().next().value;
      if (oldest == null) break;
      this.delete(oldest);
    }
  }
}
