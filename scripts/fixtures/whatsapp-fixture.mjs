// Synthetic WhatsApp for Mac store for the WhatsApp probes. Builds a tiny
// ChatStorage.sqlite with the columns plugins/whatsapp/server/reader.js reads
// (Core Data naming, TIMESTAMP = Apple-epoch seconds) plus the shared-prefs
// plist that carries the own JID, and a plutil stand-in for reading those
// plists off macOS. Probes must ALWAYS point the reader at this fixture — never
// at the user's real store.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const APPLE_EPOCH_OFFSET_S = 978307200;
export const appleSeconds = (ms) => Math.round(ms / 1000 - APPLE_EPOCH_OFFSET_S);

export const OWN = { phone: "15550000001", lid: "987654321012345" };
// Current WhatsApp stores per-message base64 data in ZWAMESSAGE.ZPUSHNAME, not a
// display name (verified shape-only against a real store, 2026-10-02).
export const PUSH_DATA = ["q7Lx/2bQmE4tYc7Rk1nWz8pHs3uJd6fXaB0=", "Zm9vYmFyYmF6cXV4/3NhbXBsZWRhdGEx0a=", "AA=="];

const SCHEMA = `
CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID VARCHAR, ZPARTNERNAME VARCHAR,
  ZUNREADCOUNT INTEGER, ZLASTMESSAGEDATE TIMESTAMP, ZSESSIONTYPE INTEGER, ZARCHIVED INTEGER,
  ZHIDDEN INTEGER, ZREMOVED INTEGER);
CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZISFROMME INTEGER,
  ZTEXT VARCHAR, ZMESSAGETYPE INTEGER, ZMESSAGEDATE TIMESTAMP, ZGROUPMEMBER INTEGER, ZPUSHNAME VARCHAR,
  ZSORT INTEGER);
CREATE INDEX Z_WAMessage_compoundIndex ON ZWAMESSAGE (ZCHATSESSION, ZSORT);
CREATE TABLE ZWACHATPUSHCONFIG (Z_PK INTEGER PRIMARY KEY, ZJID VARCHAR, ZMUTEDUNTIL TIMESTAMP);
CREATE TABLE ZWACHATPROPERTIES (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZMUTEDATE TIMESTAMP);
CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZMEMBERJID VARCHAR, ZCONTACTNAME VARCHAR,
  ZFIRSTNAME VARCHAR);
`;

const q = (v) => (v == null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

// The default scenario every probe shares. `now` anchors the relative times.
export function defaultScenario(now = Date.now()) {
  const min = 60_000;
  const t = (ago) => appleSeconds(now - ago);
  const future = appleSeconds(now + 7 * 24 * 60 * min);
  const past = appleSeconds(now - 24 * 60 * min);
  const chats = [
    { pk: 1, jid: "15551112222@s.whatsapp.net", name: "Mom", unread: 3, last: t(6 * min), type: 0 },
    { pk: 2, jid: "120363000000001@g.us", name: "Soccer parents", unread: 3, last: t(41 * min), type: 1 },
    { pk: 3, jid: "15553334444@s.whatsapp.net", name: "Alex Rivera", unread: 1, last: t(180 * min), type: 0 },
    { pk: 4, jid: "15555556666@s.whatsapp.net", name: "Sam", unread: -1, last: t(300 * min), type: 0 },
    { pk: 5, jid: "15557778888@s.whatsapp.net", name: "Archived pal", unread: 5, last: t(2 * min), type: 0, archived: 1 },
    { pk: 6, jid: "15559990000@s.whatsapp.net", name: "Hidden pal", unread: 2, last: t(3 * min), type: 0, hidden: 1 },
    { pk: 7, jid: "15559990001@s.whatsapp.net", name: "Removed pal", unread: 2, last: t(4 * min), type: 0, removed: 1 },
    { pk: 8, jid: "status@broadcast", name: "Status", unread: 4, last: t(1 * min), type: 2 },
    { pk: 9, jid: "120363999999999@newsletter", name: "A channel", unread: 9, last: t(1 * min), type: 2 },
    { pk: 10, jid: "15550001111@s.whatsapp.net", name: "Muted pal", unread: 2, last: t(5 * min), type: 0 },
    { pk: 11, jid: "15550002222@s.whatsapp.net", name: "Mute expired", unread: 1, last: t(400 * min), type: 0 },
    { pk: 12, jid: "120363000000012@g.us", name: "Muted group", unread: 6, last: t(7 * min), type: 1 },
    { pk: 13, jid: "15550003333@s.whatsapp.net", name: "Read pal", unread: 0, last: t(1 * min), type: 0 },
    { pk: 14, jid: "120363000000014@g.us", name: "Book club", unread: 2, last: t(500 * min), type: 1 },
    // NULL session type: still a chat (pins the reader's COALESCE).
    { pk: 15, jid: "12345678901234@lid", name: "Lid person", unread: 2, last: t(600 * min), type: null },
    // A contact's status updates: the real shape is its own `<lid>@lid.status`
    // session with ZSESSIONTYPE 3 and an unread count. The other rows each
    // carry only one of those marks, so every filter alone is pinned.
    { pk: 16, jid: "12345678901234@lid.status", name: "Lid person status", unread: 1, last: t(0.5 * min), type: 3 },
    { pk: 17, jid: "23456789012345@lid.status", name: "Untyped status", unread: 2, last: t(0.5 * min), type: 0 },
    { pk: 18, jid: "15556667777@s.whatsapp.net", name: "Typed status", unread: 1, last: t(0.5 * min), type: 3 },
    { pk: 19, jid: "15558889999@status", name: "Phone status", unread: 1, last: t(0.5 * min), type: 0 },
  ];
  const members = [{ pk: 1, jid: "15551231234@s.whatsapp.net", contact: "Priya", first: "Pri" }];
  // Listed oldest-first per chat, so pk order (= ZSORT, WhatsApp's per-chat
  // display order) is chronological, as in the real store.
  let pk = 0;
  const msg = (chat, ago, text, extra = {}) => ({
    pk: ++pk, chat, fromMe: 0, text, type: 0, date: t(ago), member: null, push: null, ...extra,
  });
  const messages = [
    msg(1, 30 * min, "older from me", { fromMe: 1 }),
    msg(1, 10 * min, "first"),
    msg(1, 8 * min, "second"),
    // A DM that @-mentions me, inside the unread window: DMs never carry
    // mention counts (the DM itself is the notification).
    msg(1, 7 * min, `ping @${OWN.phone} ok`),
    msg(1, 6 * min, "Are you coming Sunday?"),
    // Soccer parents: rn1 + rn2 mention me (lid + phone forms); rn3 is a longer
    // number (boundary); rn4 is an older mention outside the 3-unread window.
    msg(2, 50 * min, `@${OWN.lid} old mention`, { member: 1, push: PUSH_DATA[2] }),
    msg(2, 45 * min, `@${OWN.lid}6 not you`, { member: 1 }),
    msg(2, 43 * min, `@${OWN.phone} phone mention`, { member: 1 }),
    msg(2, 41 * min, `hey @${OWN.lid} can you drive?`, { member: 1, push: PUSH_DATA[0] }),
    msg(3, 180 * min, null, { type: 1 }),
    msg(4, 300 * min, "marked unread msg"),
    msg(14, 520 * min, "chapter 3 tonight", { push: PUSH_DATA[1] }),
    msg(14, 500 * min, null, { type: 6 }),
    msg(15, 600 * min, "hello from lid"),
    msg(16, 0.5 * min, "a text status"),
  ];
  return {
    chats,
    members,
    messages,
    pushConfig: [
      { pk: 1, jid: "15550001111@s.whatsapp.net", until: future },
      { pk: 2, jid: "15550002222@s.whatsapp.net", until: past },
    ],
    properties: [{ pk: 1, chat: 12, muteDate: future }],
  };
}

export function scenarioSql(s) {
  const lines = [SCHEMA];
  for (const c of s.chats) {
    lines.push(
      `INSERT INTO ZWACHATSESSION VALUES (${c.pk}, ${q(c.jid)}, ${q(c.name)}, ${q(c.unread)}, ${q(c.last)}, ${q(c.type === undefined ? 0 : c.type)}, ${q(c.archived ?? 0)}, ${q(c.hidden ?? 0)}, ${q(c.removed ?? 0)});`,
    );
  }
  for (const m of s.messages || []) {
    lines.push(
      `INSERT INTO ZWAMESSAGE VALUES (${m.pk}, ${m.chat}, ${m.fromMe}, ${q(m.text)}, ${m.type}, ${q(m.date)}, ${q(m.member)}, ${q(m.push)}, ${q(m.sort ?? m.pk)});`,
    );
  }
  for (const p of s.pushConfig || []) lines.push(`INSERT INTO ZWACHATPUSHCONFIG VALUES (${p.pk}, ${q(p.jid)}, ${q(p.until)});`);
  for (const p of s.properties || []) lines.push(`INSERT INTO ZWACHATPROPERTIES VALUES (${p.pk}, ${p.chat}, ${q(p.muteDate)});`);
  for (const g of s.members || []) lines.push(`INSERT INTO ZWAGROUPMEMBER VALUES (${g.pk}, ${q(g.jid)}, ${q(g.contact)}, ${q(g.first)});`);
  return lines.join("\n");
}

export function writeFixtureDb(dbPath, scenario, { sql = null } = {}) {
  fs.rmSync(dbPath, { force: true });
  execFileSync("sqlite3", [dbPath], { input: sql ?? scenarioSql(scenario) });
  return dbPath;
}

export function execFixtureSql(dbPath, sql) {
  execFileSync("sqlite3", [dbPath], { input: sql });
}

export function writeFixturePlist(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = Object.entries(entries)
    .map(([k, v]) => `  <key>${k}</key>\n  <string>${v}</string>`)
    .join("\n");
  fs.writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}\n</dict>\n</plist>\n`,
  );
  return file;
}

// plutil is macOS-only: off darwin this is what the reader's own
// `plutil -extract <key> raw -o - <file>` prints for a plist writeFixturePlist
// wrote (its values are bare strings). Any other argv, a missing file or a
// missing key throws, as plutil exits non-zero.
export function fixturePlutil(args) {
  const [verb, key, format, outFlag, out, file, ...rest] = args;
  if (verb !== "-extract" || format !== "raw" || outFlag !== "-o" || out !== "-" || !file || rest.length) {
    throw new Error(`fixture plutil: unsupported argv ${JSON.stringify(args)}`);
  }
  const entries = fs.readFileSync(file, "utf8").matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g);
  for (const [, name, value] of entries) {
    if (name === key) return `${value}\n`;
  }
  throw new Error(`No value at that key path or invalid key path: ${key}`);
}

// The full default fixture in `dir`: { dbPath, prefsPath, appPlistPath }.
export function buildWhatsappFixture(dir, { now = Date.now(), scenario = null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = writeFixtureDb(path.join(dir, "ChatStorage.sqlite"), scenario || defaultScenario(now));
  const prefsPath = writeFixturePlist(path.join(dir, "prefs.plist"), {
    OwnJabberID: `${OWN.phone}@s.whatsapp.net`,
    lid: `${OWN.lid}@lid`,
  });
  const appPlistPath = writeFixturePlist(path.join(dir, "Info.plist"), {
    CFBundleShortVersionString: "99.1.0",
  });
  return { dbPath, prefsPath, appPlistPath };
}
