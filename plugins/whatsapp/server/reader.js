// plugins/whatsapp/server/reader.js — the read-only unread snapshot behind the
// WhatsApp chip (whatsapp-reader.js at the root until phase 3 increment 3.6).
//
// WhatsApp has no API for a personal account, and the linked-device protocol
// libraries risk a ban on the user's main number, so this reads WhatsApp for
// Mac's own local Core Data store (ChatStorage.sqlite, plaintext, WAL mode)
// and sends no traffic at all. Reads are strictly read-only: the sqlite3 CLI
// opens with -readonly (never immutable=1, which would ignore the WAL, and never
// agent-recovery's mode=rw fallback — that would create sidecars inside
// WhatsApp's container). Each read is one short process = one short read txn.
//
// States (an unreadable store never reads as "nothing unread"):
//   ok      — read succeeded and WhatsApp is running.
//   stale   — WhatsApp for Mac is not running: it can't receive messages, so the
//             counts are as of when it closed (or last-known, if a cold WAL can't
//             be opened read-only while the app is closed). The API says so; the
//             chip hides (2026-11-02: a closed WhatsApp is no notification, the
//             WeChat chip's rule).
//   error   — permission (Full Disk Access lost — usually a Homebrew node
//             upgrade, the grant is per binary), format (a WhatsApp update
//             changed the schema; reading stops rather than show wrong counts),
//             or read (repeated transient failures).
//   absent  — no ChatStorage.sqlite: WhatsApp isn't installed/linked here.
//
// Privacy: message bodies stay inside SQLite except the ONE newest unread
// preview per chat, which lives only in memory and in the loopback endpoint
// response. Mention detection runs in SQL and returns counts.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { promisify } from "node:util";

// pgrep, plutil, sqlite3 and open. The default is a bare promisify(execFile)
// (the unit probe's); server/index.js injects the platform adapter's execAsync
// (counted, the tool resolved through caps) as execFileImpl.
const execFileAsync = promisify(execFile);

const APPLE_EPOCH_OFFSET_S = 978307200;
export const WHATSAPP_CHAT_LIMIT = 50;
const MENTION_SCAN_CAP = 200;
const PREVIEW_MAX_CHARS = 160;
// Only a prefix of the newest message leaves SQLite (whitespace collapses and
// mention ids shorten before the 160-char clip, so take some slack).
const PREVIEW_SQL_CHARS = 400;
const IDENTITY_TTL_MS = 10 * 60_000;
const READ_ERROR_STREAK = 3;
const FRESH_FLOOR_MS = 1000;
export const WHATSAPP_BUNDLE_ID = "net.whatsapp.WhatsApp";
export const FULL_DISK_ACCESS_URL =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles";

const MEDIA_LABELS = {
  1: "📷 Photo",
  2: "🎥 Video",
  3: "🎤 Voice message",
  4: "👤 Contact",
  5: "📍 Location",
  8: "📄 Document",
  11: "GIF",
  15: "Sticker",
};

export function appleSecondsToMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round((n + APPLE_EPOCH_OFFSET_S) * 1000) : 0;
}

// The numeric user part of a WhatsApp JID (`<digits>@s.whatsapp.net` or
// `<digits>@lid`), or null. Digits only, so it is safe to inline into SQL.
export function jidUser(value) {
  const m = /^(\d{5,20})(?:@(?:s\.whatsapp\.net|lid))?$/.exec(String(value || "").trim());
  return m ? m[1] : null;
}

export function isGroupJid(jid) {
  return /@g\.us$/.test(String(jid || ""));
}

// SQL for the unread set + per-chat preview/mention count. `mentionIds`
// must already be digit-validated (jidUser) — they are inlined into GLOBs whose
// trailing [^0-9] keeps `@123` from matching `@1234`.
//
// Per-chat message work is BOUNDED: the preview and the mention window are
// newest-first scans of WhatsApp's (ZCHATSESSION, ZSORT) index that stop after
// 1 / MENTION_SCAN_CAP incoming rows, so the cost tracks the unread count, not a
// chat's whole history (this read repeats every few seconds with tabs closed).
// ZSORT is the app's own per-chat display order. Exact totals come from the
// full filtered set even when the listed chats are capped at `limit`.
//
// No sender is read: current WhatsApp stores per-message base64 data in
// ZWAMESSAGE.ZPUSHNAME (not a name), and the group-member name columns are
// mostly empty, so a "sender" would be noise.
//
// Status updates are not messages. Besides the shared `status@broadcast` feed,
// current WhatsApp keeps each contact's statuses in a session of their own
// (`<lid>@lid.status`, ZSESSIONTYPE 3, verified shape-only 2026-10-06; older
// stores are documented as `<phone>@status`) that carries an unread count like
// a chat, so the JID domain and the session type each exclude them. A NULL
// session type stays visible.
export function buildUnreadSql({ nowAppleS, mentionIds = [], limit = WHATSAPP_CHAT_LIMIT }) {
  const now = Number.isFinite(nowAppleS) ? nowAppleS.toFixed(3) : "0";
  const ids = mentionIds.filter((id) => /^\d{5,20}$/.test(id));
  const incoming = "COALESCE(m.ZISFROMME, 0) = 0 AND COALESCE(m.ZMESSAGETYPE, 0) NOT IN (6, 10)";
  const mentions = ids.length
    ? `CASE WHEN c.jid LIKE '%@g.us' OR c.sessionType = 1 THEN (
         SELECT COUNT(*) FROM (
           SELECT w.text, ROW_NUMBER() OVER (ORDER BY w.srt DESC, w.mpk DESC) AS rn
           FROM (SELECT m.ZTEXT AS text, m.ZSORT AS srt, m.Z_PK AS mpk FROM ZWAMESSAGE m
                 WHERE m.ZCHATSESSION = c.pk AND ${incoming}
                 ORDER BY m.ZSORT DESC, m.Z_PK DESC
                 LIMIT ${MENTION_SCAN_CAP}) w
         ) r
         WHERE r.rn <= MIN(MAX(c.unread, 1), ${MENTION_SCAN_CAP})
           AND (${ids.map((id) => `(r.text || ' ') GLOB '*@${id}[^0-9]*'`).join(" OR ")})
       ) ELSE 0 END`
    : "0";
  return `
WITH unread_all AS (
  SELECT s.Z_PK AS pk, s.ZCONTACTJID AS jid, s.ZPARTNERNAME AS name,
         s.ZUNREADCOUNT AS unread, s.ZLASTMESSAGEDATE AS lastDate,
         s.ZSESSIONTYPE AS sessionType,
         typeof(s.ZCONTACTJID) AS jidType, typeof(s.ZUNREADCOUNT) AS unreadType,
         typeof(s.ZLASTMESSAGEDATE) AS lastDateType
  FROM ZWACHATSESSION s
  WHERE s.ZUNREADCOUNT <> 0
    AND COALESCE(s.ZARCHIVED, 0) = 0
    AND COALESCE(s.ZHIDDEN, 0) = 0
    AND COALESCE(s.ZREMOVED, 0) = 0
    AND s.ZCONTACTJID IS NOT NULL
    AND s.ZCONTACTJID NOT LIKE '%@broadcast'
    AND s.ZCONTACTJID NOT LIKE '%.status'
    AND s.ZCONTACTJID NOT LIKE '%@status'
    AND s.ZCONTACTJID NOT LIKE '%@newsletter'
    AND COALESCE(s.ZSESSIONTYPE, 0) <> 3
    AND NOT EXISTS (SELECT 1 FROM ZWACHATPUSHCONFIG p
                    WHERE p.ZJID = s.ZCONTACTJID AND p.ZMUTEDUNTIL > ${now})
    AND NOT EXISTS (SELECT 1 FROM ZWACHATPROPERTIES q
                    WHERE q.ZCHATSESSION = s.Z_PK AND q.ZMUTEDATE > ${now})
),
totals AS (
  SELECT COUNT(*) AS allChats,
         -- a chat the user marked unread (-1) counts as one message
         COALESCE(SUM(CASE WHEN unread > 0 THEN unread ELSE 1 END), 0) AS allMessages
  FROM unread_all
),
chats AS (
  SELECT * FROM unread_all
  ORDER BY lastDate DESC, pk DESC
  LIMIT ${Number(limit) + 1}
),
tops AS (
  SELECT c.*,
         (SELECT m.Z_PK FROM ZWAMESSAGE m
           WHERE m.ZCHATSESSION = c.pk AND ${incoming}
           ORDER BY m.ZSORT DESC, m.Z_PK DESC
           LIMIT 1) AS topPk
  FROM chats c
)
SELECT c.pk, c.jid, c.name, c.unread, c.lastDate, c.sessionType,
       c.jidType, c.unreadType, c.lastDateType,
       substr(top.ZTEXT, 1, ${PREVIEW_SQL_CHARS}) AS previewText, top.ZMESSAGETYPE AS previewType,
       ${mentions} AS mentions,
       t.allChats, t.allMessages
FROM tops c
CROSS JOIN totals t
LEFT JOIN ZWAMESSAGE top ON top.Z_PK = c.topPk
ORDER BY c.lastDate DESC, c.pk DESC;`;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

// One-line preview: the text (own-id mentions shown as @you, other raw numeric
// mention ids elided), else a media label.
export function previewFor(type, text, ownIds = []) {
  let t = typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  if (t) {
    t = t.replace(/@(\d{5,20})(?!\d)/g, (_, id) => (ownIds.includes(id) ? "@you" : "@…"));
    return clip(t, PREVIEW_MAX_CHARS);
  }
  return MEDIA_LABELS[Number(type)] || "New message";
}

const ROW_TYPES_OK = (row) =>
  row.jidType === "text" &&
  row.unreadType === "integer" &&
  ["real", "integer", "null"].includes(row.lastDateType);

// rows (sqlite3 -json) -> normalized chats; null when a row fails the shape
// check (a WhatsApp update changed what a column holds).
export function normalizeRows(rows, { ownIds = [], limit = WHATSAPP_CHAT_LIMIT } = {}) {
  if (!Array.isArray(rows)) return null;
  const chats = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || !ROW_TYPES_OK(row)) return null;
    const unread = Number(row.unread);
    const kind = isGroupJid(row.jid) || Number(row.sessionType) === 1 ? "group" : "dm";
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : "";
    chats.push({
      jid: row.jid,
      name: name || (kind === "group" ? "Group chat" : "WhatsApp chat"),
      kind,
      // -1 = the user marked the chat unread (no message count).
      unread: unread > 0 ? unread : 0,
      markedUnread: unread < 0,
      mentions: kind === "group" ? Math.max(0, Number(row.mentions) || 0) : 0,
      lastTs: appleSecondsToMs(row.lastDate),
      preview: previewFor(row.previewType, row.previewText, ownIds),
    });
  }
  const truncated = chats.length > limit;
  const listed = truncated ? chats.slice(0, limit) : chats;
  // Chat/message totals are exact over the whole filtered set (every row carries
  // them); mentions are only scanned for listed chats, so when truncated the
  // mention total is a lower bound.
  const first = rows[0];
  const exact = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
  const allChats = first ? exact(first.allChats) : 0;
  const allMessages = first ? exact(first.allMessages) : 0;
  if (allChats == null || allMessages == null || allChats < chats.length) return null;
  return {
    chats: listed,
    truncated,
    totalChats: allChats,
    totalMessages: allMessages,
    totalMentions: listed.reduce((sum, c) => sum + c.mentions, 0),
  };
}

const NO_TOTALS = { totalChats: 0, totalMessages: 0, totalMentions: 0 };

function errorText(error) {
  return String(error?.stderr || error?.message || error || "").trim();
}

// Only sqlite3's own stderr is evidence about the database. A killed/timed-out
// child (or one that died without saying why) is a transient read failure, never
// a schema or permission verdict — Node's error.message embeds the whole SQL
// text, which itself contains words like "readonly".
export function classifySqliteError(error) {
  if (error?.killed || error?.signal) return "read";
  const text = String(error?.stderr ?? "").trim();
  if (!text) return "read";
  if (/no such (column|table)|malformed database schema/i.test(text)) return "format";
  if (/authorization denied|operation not permitted/i.test(text)) return "permission";
  // Cold WAL: a read-only open can't create the -shm/-wal sidecars.
  if (/unable to open database|attempt to write a readonly database/i.test(text)) {
    return "cantopen";
  }
  return "read";
}

export function createWhatsappReader({
  dbPath,
  prefsPath,
  appPlistPath = "/Applications/WhatsApp.app/Contents/Info.plist",
  sqlitePath = "sqlite3",
  execFileImpl = execFileAsync,
  openFile = (file) => fs.open(file, "r"),
  statFile = (file) => fs.stat(file),
  now = Date.now,
  ttlMs = 5000,
  appRunningOverride = null, // probe seam: true/false skips pgrep
  nodePath = process.execPath,
  log = console,
} = {}) {
  let snapshot = null;
  let lastGood = null; // { chats, truncated, totalChats, totalMessages, totalMentions, at }
  let inflight = null;
  let readFailures = 0;
  let identity = { ids: [], at: 0 };

  async function appRunning() {
    if (appRunningOverride != null) return appRunningOverride;
    try {
      await execFileImpl("pgrep", ["-x", "WhatsApp"], { timeout: 2000 });
      return true;
    } catch (error) {
      // pgrep exits 1 for "no match"; anything else is unknown -> assume running
      // so a broken pgrep can't read as "closed" and hide the chip's count.
      return error?.code === 1 ? false : null;
    }
  }

  async function plistValue(file, key) {
    try {
      const { stdout } = await execFileImpl("plutil", ["-extract", key, "raw", "-o", "-", file], {
        timeout: 2000,
      });
      return String(stdout || "").trim();
    } catch {
      return "";
    }
  }

  async function ownIds() {
    if (identity.ids.length && now() - identity.at < IDENTITY_TTL_MS) return identity.ids;
    if (!prefsPath) return [];
    const [jid, lid] = await Promise.all([
      plistValue(prefsPath, "OwnJabberID"),
      plistValue(prefsPath, "lid"),
    ]);
    const ids = [jidUser(lid), jidUser(jid)].filter(Boolean);
    identity = { ids, at: now() };
    return ids;
  }

  async function probeFile() {
    let handle;
    try {
      handle = await openFile(dbPath);
      return null;
    } catch (error) {
      if (error?.code === "ENOENT") return "absent";
      if (error?.code === "EPERM" || error?.code === "EACCES") return "permission";
      return "read";
    } finally {
      await handle?.close?.().catch(() => {});
    }
  }

  // When WhatsApp last wrote its store (db or WAL) — while the app is closed
  // this is roughly when it closed, i.e. how old the counts are.
  async function storeUpdatedAt() {
    const times = await Promise.all(
      [dbPath, `${dbPath}-wal`].map((file) =>
        statFile(file).then((st) => st.mtimeMs, () => 0),
      ),
    );
    const latest = Math.max(...times);
    return latest > 0 ? Math.round(latest) : null;
  }

  function publish(next) {
    snapshot = { ...next, checkedAt: now() };
    return snapshot;
  }

  function lastKnown() {
    if (!lastGood) return { chats: [], truncated: false, ...NO_TOTALS };
    const { chats, truncated, totalChats, totalMessages, totalMentions } = lastGood;
    return { chats, truncated, totalChats, totalMessages, totalMentions };
  }

  function failure(kind, detail, extra = {}) {
    return publish({
      state: "error",
      error: { kind, detail, ...extra },
      okAt: lastGood?.at ?? null,
      complete: false,
      appRunning: extra.appRunning ?? null,
      chats: [],
      truncated: false,
      ...NO_TOTALS,
    });
  }

  async function readOnce() {
    const running = await appRunning();
    const fileProblem = await probeFile();
    if (fileProblem === "absent") {
      readFailures = 0;
      return publish({
        state: "absent",
        error: null,
        okAt: null,
        complete: false,
        appRunning: running,
        chats: [],
        truncated: false,
        ...NO_TOTALS,
      });
    }
    if (fileProblem === "permission") {
      return failure("permission", "macOS denied access to WhatsApp's data", { nodePath, appRunning: running });
    }
    const ids = await ownIds();
    const nowAppleS = now() / 1000 - APPLE_EPOCH_OFFSET_S;
    let rows;
    try {
      const { stdout } = await execFileImpl(
        sqlitePath,
        ["-readonly", "-json", "-cmd", ".timeout 1000", dbPath, buildUnreadSql({ nowAppleS, mentionIds: ids })],
        { timeout: 5000, maxBuffer: 4 * 1024 * 1024 },
      );
      rows = JSON.parse(String(stdout || "").trim() || "[]");
    } catch (error) {
      const kind = error instanceof SyntaxError ? "format" : classifySqliteError(error);
      if (kind === "format") {
        return failure("format", "WhatsApp changed how it stores chats", {
          appVersion: await plistValue(appPlistPath, "CFBundleShortVersionString"),
          appRunning: running,
        });
      }
      if (kind === "permission") {
        return failure("permission", "macOS denied access to WhatsApp's data", { nodePath, appRunning: running });
      }
      if (kind === "cantopen" && running === false) {
        // App closed and its WAL sidecars are gone: last-known counts, no error.
        readFailures = 0;
        return publish({
          state: "stale",
          error: null,
          okAt: lastGood?.at ?? null,
          storeUpdatedAt: await storeUpdatedAt(),
          complete: false,
          appRunning: false,
          ...lastKnown(),
        });
      }
      readFailures += 1;
      log.warn?.(`whatsapp read failed (${readFailures}): ${errorText(error).slice(0, 200)}`);
      if (readFailures >= READ_ERROR_STREAK) {
        return failure("read", "Reading WhatsApp's data keeps failing", { appRunning: running });
      }
      // A transient failure keeps last-known counts. The state follows the app:
      // closed -> stale, running -> ok; only an unknown pgrep verdict inherits.
      const stale = running === false || (running == null && snapshot?.state === "stale");
      return publish({
        state: stale ? "stale" : "ok",
        error: null,
        okAt: lastGood?.at ?? null,
        storeUpdatedAt: stale ? await storeUpdatedAt() : null,
        complete: false,
        appRunning: running,
        ...lastKnown(),
      });
    }
    const normalized = normalizeRows(rows, { ownIds: ids });
    if (!normalized) {
      return failure("format", "WhatsApp changed how it stores chats", {
        appVersion: await plistValue(appPlistPath, "CFBundleShortVersionString"),
        appRunning: running,
      });
    }
    readFailures = 0;
    lastGood = { ...normalized, at: now() };
    return publish({
      state: running === false ? "stale" : "ok",
      error: null,
      okAt: lastGood.at,
      storeUpdatedAt: running === false ? await storeUpdatedAt() : null,
      complete: !normalized.truncated,
      appRunning: running,
      ...normalized,
    });
  }

  // Single-flight, TTL-cached. `fresh` (window focus) still honours a 1s floor
  // so a burst of tabs can't fan out into a burst of sqlite3 processes.
  function read({ fresh = false } = {}) {
    if (inflight) return inflight;
    const age = snapshot ? now() - snapshot.checkedAt : Infinity;
    if (age < (fresh ? FRESH_FLOOR_MS : ttlMs)) return Promise.resolve(snapshot);
    inflight = readOnce()
      .catch((error) => {
        log.warn?.(`whatsapp read crashed: ${error?.message || error}`);
        return failure("read", "Reading WhatsApp's data failed");
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  return {
    read,
    peek: () => snapshot,
    findChat: (jid) => snapshot?.chats.find((c) => c.jid === jid) || null,
  };
}

export const WHATSAPP_OPEN_TARGETS = ["app", "privacy"];

// `open` argv for a chat click ({jid}), the footer ({target:"app"}) or the
// permission banner ({target:"privacy"}). Only a phone-number DM can be
// deep-linked; groups and @lid chats just activate the app.
export function whatsappOpenArgs({ jid = null, target = null } = {}) {
  if (target === "privacy") return [FULL_DISK_ACCESS_URL];
  if (target === "app") return ["-b", WHATSAPP_BUNDLE_ID];
  const m = /^(\d{5,20})@s\.whatsapp\.net$/.exec(String(jid || ""));
  if (m) return [`whatsapp://send?phone=${m[1]}`];
  return ["-b", WHATSAPP_BUNDLE_ID];
}

// Shared helper for the endpoint: the probe seam `logPath` records the argv
// instead of launching anything.
export async function runWhatsappOpen(argv, { execFileImpl = execFileAsync, logPath = "" } = {}) {
  if (logPath) {
    await fs.appendFile(logPath, `${JSON.stringify(argv)}\n`);
    return;
  }
  await execFileImpl("open", argv, { timeout: 5000 });
}
