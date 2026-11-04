// @ts-check
// The relay's durable buffer: one SQLite table of Slack bodies keyed by a
// monotonically increasing seq, plus a small meta table.
//
// `sql` is a Durable Object's `ctx.storage.sql` (or the probe's node:sqlite
// stand-in with the same exec(query, ...bindings) -> cursor shape). Every
// method is synchronous; the caller groups writes with transactionSync.
//
// Rows-written budget (SQLite-backed DOs bill rows written, and the Workers
// Free plan allows 100,000 a day): a relayed event costs 4, measured under
// workerd (probe-slack-relay-wrangler pins it). The insert writes the events
// row, its event_id index entry and AUTOINCREMENT's sqlite_sequence row; the
// ACK deletes the row. Nothing else is written per event: there is no index on
// received_at (it rises with seq, so purges walk seq order), no stored
// `buffered` counter (hello/health count the rows, the cap uses the seq span),
// lastEventAt/lastAckAt are exact in memory and persisted at most once a
// minute, and appId only when it changes.
//
// Rows-read discipline (also billed): nothing on a per-event path scans the
// table. The in-flight count only reads the un-ACKed rows at or below the
// connection's send cursor (at most the window), and the cap reads min/max seq.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT UNIQUE,
    received_at INTEGER NOT NULL,
    retry_num INTEGER NOT NULL,
    retry_reason TEXT NOT NULL,
    body TEXT NOT NULL
  )`,
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value)",
  // The first version indexed received_at (a row written per insert and per
  // delete); an object created by it sheds the index on its next wake.
  "DROP INDEX IF EXISTS events_received_at",
];

// lastEventAt / lastAckAt reach storage at most this often; after an eviction
// health can show one up to this much older than the truth.
export const TIMESTAMP_PERSIST_MS = 60_000;

export class RelayStore {
  constructor(sql) {
    this.sql = sql;
    for (const statement of SCHEMA) sql.exec(statement);
    // key -> { value, stored }: the exact time, and what storage holds.
    this.timestamps = new Map();
    this.appId = undefined; // the stored appId, read on first use
  }

  rows(query, ...bindings) {
    return this.sql.exec(query, ...bindings).toArray();
  }

  meta(key) {
    return this.rows("SELECT value FROM meta WHERE key = ?", key)[0]?.value ?? null;
  }

  setMeta(key, value) {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key, value,
    );
  }

  addMeta(key, delta) {
    if (!delta) return;
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = meta.value + excluded.value",
      key, delta,
    );
  }

  // Stores one Slack body. Returns its seq, or null when `eventId` is already
  // buffered (a Slack retry of a stored event is a no-op). A body without an
  // event_id (app_rate_limited) is always stored.
  insert({ eventId, receivedAt, retryNum, retryReason, body }) {
    const row = this.rows(
      `INSERT INTO events (event_id, received_at, retry_num, retry_reason, body)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING RETURNING seq`,
      eventId, receivedAt, retryNum, retryReason, body,
    )[0];
    return row ? row.seq : null;
  }

  // After an insert committed: the health/hello bookkeeping, nearly free.
  noteStored(receivedAt, appId) {
    this.touch("lastEventAt", receivedAt);
    if (this.appId === undefined) this.appId = this.meta("appId");
    if (appId && appId !== this.appId) {
      this.setMeta("appId", appId);
      this.appId = appId;
    }
  }

  // Deletes one record by seq; false when it is not buffered (unknown id).
  ack(seq) {
    return this.rows("DELETE FROM events WHERE seq = ? RETURNING seq", seq).length > 0;
  }

  // Moves a timestamp forward: exact in memory, written to storage only when it
  // is TIMESTAMP_PERSIST_MS past the stored value.
  touch(key, at) {
    const entry = this.timestamp(key);
    if (entry.value !== null && at <= entry.value) return;
    entry.value = at;
    if (entry.stored === null || at - entry.stored >= TIMESTAMP_PERSIST_MS) {
      this.setMeta(key, at);
      entry.stored = at;
    }
  }

  timestamp(key) {
    let entry = this.timestamps.get(key);
    if (!entry) {
      const stored = this.meta(key);
      entry = { value: stored, stored };
      this.timestamps.set(key, entry);
    }
    return entry;
  }

  // Records received before `cutoff` (ms) are dropped and counted. received_at
  // rises with seq, so they are the rows below the first one received since.
  purgeOlderThan(cutoff) {
    return this.dropped(this.rows(
      `DELETE FROM events WHERE seq < coalesce(
         (SELECT seq FROM events WHERE received_at >= ? ORDER BY seq LIMIT 1),
         (SELECT max(seq) + 1 FROM events)
       ) RETURNING seq`,
      cutoff,
    ).length);
  }

  // Keeps the buffer within `maxEvents`, oldest first. The seq span bounds the
  // row count from above, so this reads two rows instead of counting them all:
  // it drops every record more than `maxEvents` seqs behind the newest, which
  // with gaps (out-of-order ACKs, dedupe) can be a little before the count
  // itself passes `maxEvents`. Retention removes such old records first anyway.
  capTo(maxEvents) {
    const { lo, hi } = this.rows("SELECT min(seq) AS lo, max(seq) AS hi FROM events")[0];
    if (hi == null || hi - lo + 1 <= maxEvents) return 0;
    return this.dropped(this.rows("DELETE FROM events WHERE seq <= ? RETURNING seq", hi - maxEvents).length);
  }

  dropped(count) {
    this.addMeta("dropped", count);
    return count;
  }

  // Un-ACKed records already sent on a connection whose send cursor is `seq`.
  countThrough(seq) {
    return this.rows("SELECT count(*) AS n FROM events WHERE seq <= ?", seq)[0].n;
  }

  after(seq, limit) {
    return this.rows(
      "SELECT seq, received_at, retry_num, retry_reason, body FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
      seq, limit,
    );
  }

  maxSeq() {
    return this.rows("SELECT max(seq) AS seq FROM events")[0].seq ?? 0;
  }

  oldestReceivedAt() {
    return this.rows("SELECT received_at FROM events ORDER BY seq LIMIT 1")[0]?.received_at ?? null;
  }

  // A full count: only hello and health ask (once per connection or request).
  buffered() {
    return this.rows("SELECT count(*) AS n FROM events")[0].n;
  }

  stats() {
    const newest = this.rows("SELECT received_at FROM events ORDER BY seq DESC LIMIT 1")[0]?.received_at ?? null;
    const lastEventAt = this.timestamp("lastEventAt").value;
    if (this.appId === undefined) this.appId = this.meta("appId");
    return {
      buffered: this.buffered(),
      oldestReceivedAt: this.oldestReceivedAt(),
      // A buffered row can be newer than a timestamp an eviction left stale.
      lastEventAt: newest !== null && (lastEventAt === null || newest > lastEventAt) ? newest : lastEventAt,
      lastAckAt: this.timestamp("lastAckAt").value,
      dropped: this.meta("dropped") ?? 0,
      appId: this.appId,
    };
  }
}
