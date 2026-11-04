// probe-whatsapp.mjs — the whatsapp plugin's unit probe (phase 3 increment
// 3.6; scripts/probe-whatsapp.mjs until then). No server, no browser, no
// network: server/reader.js over a synthetic ChatStorage.sqlite
// (scripts/fixtures/whatsapp-fixture.mjs — never the user's real store), the
// notification connector (server/connector.js: mapWhatsapp, reconcile, probe,
// health) over a fake store, the manifest's enable surface (its resolver truth
// table is probe-config-env's "whatsapp plugin" block) and server/index.js
// (storePaths' defaults; register(ctx) over a fake ctx: both routes and their
// answers, the platform's execAsync injected, the connector registered and
// reading its cards through ctx.notifications.get). The connector over the
// REAL notification store: scripts/probe-whatsapp-store.mjs. plutil (own JIDs,
// the app version) is macOS-only: off darwin the fixture's fixturePlutil
// answers the reader's exact plutil argv, so every check runs on Linux too.
// Run: node plugins/whatsapp/probes/probe-whatsapp.mjs (unit tier: the
// manifest's probes.unit)
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { check, finish, requireNeeds, tmpDir } from "../../../scripts/probe-lib.mjs";
import {
  OWN,
  PUSH_DATA,
  appleSeconds,
  buildWhatsappFixture,
  defaultScenario,
  execFixtureSql,
  fixturePlutil,
  writeFixtureDb,
} from "../../../scripts/fixtures/whatsapp-fixture.mjs";
import { createWhatsappConnector, mapWhatsapp } from "../server/connector.js";
import { register, storePaths } from "../server/index.js";
import {
  createWhatsappReader,
  buildUnreadSql,
  normalizeRows,
  previewFor,
  jidUser,
  whatsappOpenArgs,
  runWhatsappOpen,
  classifySqliteError,
  appleSecondsToMs,
  FULL_DISK_ACCESS_URL,
  WHATSAPP_CHAT_LIMIT,
} from "../server/reader.js";
import manifest from "../manifest.js";

// The fixture DB and every read go through the sqlite3 CLI.
requireNeeds(["sqlite3"]);

const execFileAsync = promisify(execFile);
// Reaped: the reader's sqlite3 children name the fixture DBs in it.
const tmp = tmpDir("whatsapp", { reap: true });
const quietLog = { warn() {} };

// Every reader child runs for real (sqlite3, pgrep) except plutil off darwin,
// which the fixture answers from the XML plists it wrote.
const realPlutil = process.platform === "darwin";
if (!realPlutil) console.log(`  (${process.platform}: no plutil, the fixture answers the reader's plutil -extract reads)`);
async function hostExec(file, args, opts) {
  if (file === "plutil" && !realPlutil) return { stdout: fixturePlutil(args), stderr: "" };
  return execFileAsync(file, args, opts);
}

// Counts sqlite3 invocations and can inject failures. `running` fakes pgrep
// (true = WhatsApp running, false = not running, null = pgrep itself broke).
function spyExec({ fail = null, running = undefined } = {}) {
  const spy = {
    sqliteCalls: 0,
    fail,
    running,
    impl: async (file, args, opts) => {
      if (file === "pgrep" && spy.running !== undefined) {
        if (spy.running === true) return { stdout: "4242\n", stderr: "" };
        const error = new Error("Command failed: pgrep");
        error.code = spy.running === false ? 1 : 3;
        throw error;
      }
      if (file === "sqlite3") {
        spy.sqliteCalls += 1;
        if (spy.fail) {
          const error = new Error("Command failed");
          error.stderr = spy.fail;
          error.code = 1;
          throw error;
        }
      }
      return hostExec(file, args, opts);
    },
  };
  return spy;
}

try {
  // --- pure helpers ---------------------------------------------------------
  check("jidUser takes the digits of a phone JID", jidUser("15551112222@s.whatsapp.net") === "15551112222");
  check("jidUser takes the digits of a lid JID", jidUser(`${OWN.lid}@lid`) === OWN.lid);
  check("jidUser rejects anything that isn't digits", jidUser("1555'; DROP TABLE x;--@lid") === null);
  check("appleSecondsToMs converts the Apple epoch", appleSecondsToMs(0) === 0 && appleSecondsToMs(1) === 978307201000);
  check("previewFor labels a photo with no caption", previewFor(1, null) === "📷 Photo");
  check("previewFor falls back for unknown types", previewFor(66, "") === "New message");
  check(
    "previewFor shows own mentions as @you and elides other ids",
    previewFor(0, `hi @${OWN.lid} and @123456789`, [OWN.lid]) === "hi @you and @…",
  );
  check("previewFor clips long text", previewFor(0, "x".repeat(400)).length === 160);
  check("normalizeRows rejects a non-text JID (format change)", normalizeRows([{ jidType: "integer", unreadType: "integer", lastDateType: "real" }]) === null);
  check("classifySqliteError: missing column = format", classifySqliteError({ stderr: "Error: no such column: s.ZUNREADCOUNT" }) === "format");
  check("classifySqliteError: cold WAL = cantopen", classifySqliteError({ stderr: "Error: unable to open database file" }) === "cantopen");
  check("classifySqliteError: lock = transient read", classifySqliteError({ stderr: "Error: database is locked" }) === "read");
  check("classifySqliteError: a readonly-write refusal = cantopen", classifySqliteError({ stderr: "Error: attempt to write a readonly database" }) === "cantopen");
  // Node's error.message embeds the whole command line (-readonly + the SQL), so
  // only sqlite3's own stderr may decide a verdict.
  check(
    "classifySqliteError: a killed/timed-out child is a transient read, whatever its message says",
    classifySqliteError({ killed: true, signal: "SIGTERM", stderr: "", message: "Command failed: sqlite3 -readonly x no such column" }) === "read" &&
      classifySqliteError({ signal: "SIGKILL", stderr: "Error: no such column: x" }) === "read",
  );
  check(
    "classifySqliteError: no stderr = transient read (never format/cantopen from error.message)",
    classifySqliteError({ stderr: "", message: "Command failed: sqlite3 -readonly db SELECT ... no such table" }) === "read" &&
      classifySqliteError({ message: "unable to open database file" }) === "read" &&
      classifySqliteError(new Error("boom")) === "read",
  );
  check("classifySqliteError: a bare 'readonly' word is not a cold-WAL verdict", classifySqliteError({ stderr: "Error: something readonly happened" }) === "read");

  // --- open argv (only phone DMs deep-link; nothing else reaches `open`) -----
  check(
    "open: a phone DM deep-links to the chat",
    JSON.stringify(whatsappOpenArgs({ jid: "15551112222@s.whatsapp.net" })) === JSON.stringify(["whatsapp://send?phone=15551112222"]),
  );
  check("open: a group just activates the app", whatsappOpenArgs({ jid: "120363000000001@g.us" }).join(" ") === "-b net.whatsapp.WhatsApp");
  check("open: a lid DM just activates the app", whatsappOpenArgs({ jid: "12345678901234@lid" })[0] === "-b");
  check("open: a crafted jid cannot smuggle a URL", whatsappOpenArgs({ jid: "1555111@s.whatsapp.net&text=hi" })[0] === "-b");
  check("open: privacy opens the Full Disk Access pane", whatsappOpenArgs({ target: "privacy" })[0] === FULL_DISK_ACCESS_URL);
  check("open: target app activates WhatsApp", whatsappOpenArgs({ target: "app" }).join(" ") === "-b net.whatsapp.WhatsApp");
  const openLog = path.join(tmp, "open.log");
  await runWhatsappOpen(["-b", "net.whatsapp.WhatsApp"], { logPath: openLog });
  check("runWhatsappOpen's log seam records argv instead of launching", fs.readFileSync(openLog, "utf8").trim() === '["-b","net.whatsapp.WhatsApp"]');

  // --- the default fixture --------------------------------------------------
  const now = Date.now();
  // The fixture's paths plus hostExec: every reader below spreads it.
  const fx = { ...buildWhatsappFixture(path.join(tmp, "default"), { now }), execFileImpl: hostExec };
  const spy = spyExec();
  const reader = createWhatsappReader({
    ...fx,
    execFileImpl: spy.impl,
    appRunningOverride: true,
    log: quietLog,
  });
  const snap = await reader.read();
  const names = snap.chats.map((c) => c.name);
  check("reads ok with WhatsApp running", snap.state === "ok" && snap.error === null, JSON.stringify(snap.error));
  check("an untruncated fresh read is authoritative", snap.complete === true && snap.truncated === false);
  check(
    "lists exactly the unread, visible, unmuted chats, newest first",
    JSON.stringify(names) ===
      JSON.stringify(["Mom", "Soccer parents", "Alex Rivera", "Sam", "Mute expired", "Book club", "Lid person"]),
    names.join(", "),
  );
  for (const hidden of [
    "Archived pal", "Hidden pal", "Removed pal", "Status", "A channel", "Muted pal", "Muted group", "Read pal",
    "Lid person status", "Untyped status", "Typed status", "Phone status",
  ]) {
    check(`excludes ${hidden}`, !names.includes(hidden));
  }
  check(
    "totals: 7 chats · 13 messages (12 unread + Sam's marked-unread chat as one) · 2 mentions",
    snap.totalChats === 7 && snap.totalMessages === 13 && snap.totalMentions === 2,
    JSON.stringify({ c: snap.totalChats, m: snap.totalMessages, at: snap.totalMentions }),
  );
  const byName = Object.fromEntries(snap.chats.map((c) => [c.name, c]));
  check("DM preview is the newest incoming message", byName.Mom.preview === "Are you coming Sunday?" && byName.Mom.kind === "dm" && byName.Mom.unread === 3);
  check("DM lastTs is the chat's last-message time", Math.abs(byName.Mom.lastTs - (now - 6 * 60_000)) < 2000);
  check(
    "group: the preview is the message alone, own mention rendered @you",
    byName["Soccer parents"].kind === "group" && byName["Soccer parents"].preview === "hey @you can you drive?",
  );
  check(
    "group mentions: lid + phone forms inside the unread window; longer numbers and older mentions don't count",
    byName["Soccer parents"].mentions === 2,
    `mentions=${byName["Soccer parents"].mentions}`,
  );
  check("media preview gets a label", byName["Alex Rivera"].preview === "📷 Photo");
  check("marked-unread (-1) = 0 messages, flagged", byName.Sam.unread === 0 && byName.Sam.markedUnread === true);
  check("system messages never become the preview", byName["Book club"].preview === "chapter 3 tonight");
  const snapJson = JSON.stringify(snap);
  check(
    "no sender is read: neither group-member names nor the push-name column's data reach the snapshot",
    snap.chats.every((chat) => !("sender" in chat)) && !snapJson.includes("Priya") && !snapJson.includes("Pri\"") &&
      PUSH_DATA.every((value) => !snapJson.includes(value)),
  );
  check("a chat with no stored messages still shows", byName["Mute expired"].preview === "New message");
  check("DMs never carry mention counts (Mom's unread window holds an @me)", byName.Mom.mentions === 0 && byName["Lid person"].mentions === 0);

  // single flight + TTL
  const calls = spy.sqliteCalls;
  const [a, b] = await Promise.all([reader.read(), reader.read()]);
  check("reads within the TTL reuse the snapshot (no sqlite3)", spy.sqliteCalls === calls && a === b && a === snap);
  check("findChat resolves a listed jid", reader.findChat("15551112222@s.whatsapp.net")?.name === "Mom" && reader.findChat("nope@g.us") === null);

  // --- stale: WhatsApp closed -----------------------------------------------
  const closed = createWhatsappReader({ ...fx, appRunningOverride: false, log: quietLog });
  const staleSnap = await closed.read();
  check("WhatsApp closed -> stale with the counts as of close", staleSnap.state === "stale" && staleSnap.totalChats === 7 && staleSnap.error === null);
  check("stale carries when the store was last written", Number.isFinite(staleSnap.storeUpdatedAt) && staleSnap.storeUpdatedAt > 0);

  // Cold WAL while closed: read-only open fails -> stale + last-known, no error.
  const coldSpy = spyExec();
  let clock = now;
  const cold = createWhatsappReader({ ...fx, execFileImpl: coldSpy.impl, appRunningOverride: false, now: () => clock, log: quietLog });
  await cold.read();
  coldSpy.fail = "Error: unable to open database \"x\": unable to open database file";
  clock += 10_000;
  const coldSnap = await cold.read();
  check("cold WAL with the app closed -> stale last-known, not an error", coldSnap.state === "stale" && coldSnap.totalChats === 7 && coldSnap.complete === false && coldSnap.error === null);

  // --- transient read failures ----------------------------------------------
  const flakySpy = spyExec();
  const flaky = createWhatsappReader({ ...fx, execFileImpl: flakySpy.impl, appRunningOverride: true, now: () => clock, log: quietLog });
  await flaky.read();
  flakySpy.fail = "Error: database is locked";
  const tick = async () => {
    clock += 10_000;
    return flaky.read();
  };
  const f1 = await tick();
  const f2 = await tick();
  check("a transient failure keeps last-known counts, non-authoritative", f1.state === "ok" && f1.totalChats === 7 && f1.complete === false && f2.state === "ok");
  const f3 = await tick();
  check("3 consecutive failures -> error(read)", f3.state === "error" && f3.error?.kind === "read" && f3.chats.length === 0);
  flakySpy.fail = null;
  const f4 = await tick();
  check("recovers on the next good read", f4.state === "ok" && f4.complete === true && f4.totalChats === 7);
  check("every read attempt stamps checkedAt", f4.checkedAt === clock && f3.checkedAt === clock - 10_000);

  // A transient failure's state follows the app, not the previous snapshot:
  // closed -> stale; running -> ok (even right after a stale read); only an
  // unknown pgrep verdict inherits the previous state.
  const stateSpy = spyExec({ running: false });
  const flip = createWhatsappReader({ ...fx, execFileImpl: stateSpy.impl, now: () => clock, log: quietLog });
  clock += 10_000;
  const s0 = await flip.read();
  stateSpy.fail = "Error: database is locked";
  stateSpy.running = null;
  clock += 10_000;
  const s1 = await flip.read();
  stateSpy.running = true;
  clock += 10_000;
  const s2 = await flip.read();
  check(
    "transient failure: unknown pgrep inherits stale; WhatsApp running again -> ok, not stuck stale",
    s0.state === "stale" && s1.state === "stale" && s2.state === "ok" && s2.appRunning === true && s2.totalChats === 7,
    JSON.stringify([s0.state, s1.state, s2.state]),
  );
  stateSpy.running = false;
  stateSpy.fail = null;
  clock += 10_000;
  await flip.read();
  stateSpy.running = true;
  stateSpy.fail = "Error: database is locked";
  clock += 10_000;
  const s3 = await flip.read();
  check("a stale snapshot followed by a transient failure with the app running reads ok", s3.state === "ok", s3.state);

  // Real children that die without a verdict (killed / silent non-zero exit)
  // are transient: last-known counts, never format/permission.
  const killer = path.join(tmp, "sqlite-killed.sh");
  fs.writeFileSync(killer, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
  const silent = path.join(tmp, "sqlite-silent.sh");
  fs.writeFileSync(silent, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  // Both app states: with WhatsApp closed, a misread "cantopen" would reset
  // the failure streak and hold a benign stale snapshot forever.
  for (const running of [false, true]) {
    for (const [label, fake] of [["killed", killer], ["silent", silent]]) {
      const appState = running ? "running" : "closed";
      let fakeClock = now;
      const flakyChild = createWhatsappReader({ ...fx, sqlitePath: fake, appRunningOverride: running, now: () => fakeClock, log: quietLog });
      const first = await flakyChild.read();
      check(
        `app ${appState}: a ${label} sqlite3 child is a transient read failure (no format/permission verdict)`,
        first.state === (running ? "ok" : "stale") && first.error === null && first.complete === false,
        JSON.stringify({ state: first.state, error: first.error }),
      );
      fakeClock += 10_000;
      await flakyChild.read();
      fakeClock += 10_000;
      const third = await flakyChild.read();
      check(
        `app ${appState}: repeated ${label} children -> error(read)`,
        third.state === "error" && third.error?.kind === "read" && third.error?.appRunning === running,
        JSON.stringify(third.error),
      );
    }
  }

  // --- error states ---------------------------------------------------------
  const absent = await createWhatsappReader({ ...fx, dbPath: path.join(tmp, "missing.sqlite"), appRunningOverride: true, log: quietLog }).read();
  check("no store -> absent (chip stays hidden)", absent.state === "absent" && absent.chats.length === 0);

  const lockedPath = path.join(tmp, "locked.sqlite");
  fs.copyFileSync(fx.dbPath, lockedPath);
  fs.chmodSync(lockedPath, 0o000);
  const denied = await createWhatsappReader({ ...fx, dbPath: lockedPath, appRunningOverride: true, nodePath: "/fake/bin/node", log: quietLog }).read();
  fs.chmodSync(lockedPath, 0o600);
  check(
    "unreadable store -> error(permission) naming the node binary",
    denied.state === "error" && denied.error?.kind === "permission" && denied.error.nodePath === "/fake/bin/node",
    JSON.stringify(denied.error),
  );

  const renamed = path.join(tmp, "renamed.sqlite");
  writeFixtureDb(renamed, null, {
    sql: "CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZCONTACTJID VARCHAR, ZPARTNERNAME VARCHAR, ZUNREAD INTEGER);",
  });
  const fmt = await createWhatsappReader({ ...fx, dbPath: renamed, appRunningOverride: true, log: quietLog }).read();
  check("schema change -> error(format) with the app version", fmt.state === "error" && fmt.error?.kind === "format" && fmt.error.appVersion === "99.1.0", JSON.stringify(fmt.error));

  const retyped = path.join(tmp, "retyped.sqlite");
  fs.copyFileSync(fx.dbPath, retyped);
  execFixtureSql(retyped, "UPDATE ZWACHATSESSION SET ZUNREADCOUNT = 'many' WHERE Z_PK = 1;");
  const retypedSnap = await createWhatsappReader({ ...fx, dbPath: retyped, appRunningOverride: true, log: quietLog }).read();
  check("a column holding the wrong type -> error(format), no wrong counts", retypedSnap.state === "error" && retypedSnap.error?.kind === "format" && retypedSnap.chats.length === 0);

  // --- truncation -----------------------------------------------------------
  const many = defaultScenario(now);
  many.chats = Array.from({ length: WHATSAPP_CHAT_LIMIT + 2 }, (_, i) => ({
    pk: i + 1, jid: `1555000${String(i).padStart(4, "0")}@s.whatsapp.net`, name: `Chat ${i}`, unread: 1, last: appleSeconds(now - i * 1000), type: 0,
  }));
  many.messages = [];
  many.pushConfig = [];
  many.properties = [];
  const manyPath = writeFixtureDb(path.join(tmp, "many.sqlite"), many);
  const manySnap = await createWhatsappReader({ ...fx, dbPath: manyPath, appRunningOverride: true, log: quietLog }).read();
  check("over the cap: 50 newest, truncated, NOT authoritative", manySnap.chats.length === WHATSAPP_CHAT_LIMIT && manySnap.truncated === true && manySnap.complete === false && manySnap.chats[0].name === "Chat 0");
  check(
    "over the cap: chat/message totals are exact over every unread chat, not the listed 50",
    manySnap.totalChats === WHATSAPP_CHAT_LIMIT + 2 && manySnap.totalMessages === WHATSAPP_CHAT_LIMIT + 2,
    JSON.stringify({ chats: manySnap.totalChats, messages: manySnap.totalMessages }),
  );
  const manySpy = spyExec();
  let manyClock = now;
  const manyReader = createWhatsappReader({ ...fx, dbPath: manyPath, execFileImpl: manySpy.impl, appRunningOverride: true, now: () => manyClock, log: quietLog });
  await manyReader.read();
  manySpy.fail = "Error: database is locked";
  manyClock += 10_000;
  const manyFlaky = await manyReader.read();
  check(
    "last-known (transient failure) keeps the exact totals and the truncation flag",
    manyFlaky.totalChats === WHATSAPP_CHAT_LIMIT + 2 && manyFlaky.truncated === true && manyFlaky.chats.length === WHATSAPP_CHAT_LIMIT,
    JSON.stringify({ chats: manyFlaky.totalChats, truncated: manyFlaky.truncated }),
  );
  const manyCold = createWhatsappReader({ ...fx, dbPath: manyPath, execFileImpl: manySpy.impl, appRunningOverride: false, now: () => manyClock, log: quietLog });
  manySpy.fail = null;
  await manyCold.read();
  manySpy.fail = "Error: unable to open database file";
  manyClock += 10_000;
  const manyColdSnap = await manyCold.read();
  check("cold-WAL last-known keeps the exact totals too", manyColdSnap.state === "stale" && manyColdSnap.totalChats === WHATSAPP_CHAT_LIMIT + 2, JSON.stringify({ state: manyColdSnap.state, chats: manyColdSnap.totalChats }));

  // --- bounded per-chat scans ----------------------------------------------
  // The preview/mention window follow WhatsApp's own per-chat order (ZSORT),
  // not insertion order, and only the newest MENTION_SCAN_CAP rows are read.
  const order = defaultScenario(now);
  order.chats = [
    { pk: 1, jid: "120363000000101@g.us", name: "Ordered group", unread: 1, last: appleSeconds(now - 60_000), type: 1 },
    { pk: 2, jid: "120363000000102@g.us", name: "Long group", unread: 250, last: appleSeconds(now - 120_000), type: 1 },
    { pk: 3, jid: "15550004444@s.whatsapp.net", name: "Long text", unread: 1, last: appleSeconds(now - 180_000), type: 0 },
  ];
  order.messages = [
    // pk 1 is the newest by ZSORT although pk 2 was inserted later AND carries
    // a later date: the app's own order decides.
    { pk: 1, chat: 1, fromMe: 0, text: `newest @${OWN.lid}`, type: 0, date: appleSeconds(now - 90_000), member: null, push: null, sort: 20 },
    { pk: 2, chat: 1, fromMe: 0, text: "older, no mention", type: 0, date: appleSeconds(now - 60_000), member: null, push: null, sort: 10 },
    // Long group: the only mention sits 220 rows back, beyond the 200-row cap.
    ...Array.from({ length: 221 }, (_, i) => ({
      pk: 10 + i, chat: 2, fromMe: 0, text: i === 0 ? `@${OWN.lid} way back` : `msg ${i}`, type: 0,
      date: appleSeconds(now - 400_000 + i * 1000), member: null, push: null,
    })),
    // A 2,000-character body: only a bounded prefix may leave SQLite.
    { pk: 500, chat: 3, fromMe: 0, text: "x".repeat(2000), type: 0, date: appleSeconds(now - 180_000), member: null, push: null },
  ];
  order.pushConfig = [];
  order.properties = [];
  const orderPath = writeFixtureDb(path.join(tmp, "order.sqlite"), order);
  const orderSnap = await createWhatsappReader({ ...fx, dbPath: orderPath, appRunningOverride: true, log: quietLog }).read();
  const ordered = orderSnap.chats.find((c) => c.name === "Ordered group");
  const longGroup = orderSnap.chats.find((c) => c.name === "Long group");
  check(
    "preview + 1-unread mention window follow ZSORT (the app's order), not insertion or date order",
    ordered?.preview === "newest @you" && ordered.mentions === 1,
    JSON.stringify({ preview: ordered?.preview, mentions: ordered?.mentions }),
  );
  check("the mention scan stops at the newest 200 incoming rows", longGroup?.mentions === 0, `mentions=${longGroup?.mentions}`);
  const rawRows = JSON.parse(
    (await execFileAsync("sqlite3", ["-readonly", "-json", orderPath, buildUnreadSql({ nowAppleS: 0, mentionIds: [OWN.lid] })])).stdout || "[]",
  );
  const rawLong = rawRows.find((row) => row.name === "Long text");
  check(
    "the query returns only a 400-character preview prefix of a long body",
    typeof rawLong?.previewText === "string" && rawLong.previewText.length === 400,
    `length=${rawLong?.previewText?.length}`,
  );
  const longText = orderSnap.chats.find((c) => c.name === "Long text");
  check(
    "the normalized preview is clipped to 160 characters with an ellipsis",
    longText?.preview.length === 160 && longText.preview.endsWith("…"),
    `length=${longText?.preview?.length}`,
  );
  const plan = (
    await execFileAsync("sqlite3", ["-readonly", orderPath, `EXPLAIN QUERY PLAN ${buildUnreadSql({ nowAppleS: 0, mentionIds: [OWN.lid] }).trim().replace(/;$/, "")}`])
  ).stdout;
  const planLines = plan.split("\n");
  const messageAccess = planLines
    .map((line, i) => ({ line, next: planLines[i + 1] || "" }))
    .filter(({ line }) => /\b(SCAN|SEARCH) m\b/.test(line));
  check(
    "every ZWAMESSAGE access is a newest-first walk of the (ZCHATSESSION, ZSORT) index — no full scan, no sort of a chat's history",
    messageAccess.length >= 2 &&
      messageAccess.every(
        ({ line, next }) =>
          line.includes("USING INDEX Z_WAMessage_compoundIndex (ZCHATSESSION=?)") && !next.includes("TEMP B-TREE"),
      ),
    messageAccess.map(({ line, next }) => `${line.trim()} / ${next.trim()}`).join(" | "),
  );

  // --- notification mapping -------------------------------------------------
  const partial = mapWhatsapp(byName["Soccer parents"]);
  check(
    "mapWhatsapp: fyi card keyed by jid with name + count",
    partial.localId === "120363000000001@g.us" && partial.type === "whatsapp-chat" && partial.priority === "fyi" && partial.title === "Soccer parents" && partial.body === "3 unread",
  );
  check("mapWhatsapp never persists the message preview or sender", !JSON.stringify(partial).includes("drive") && !JSON.stringify(partial).includes("Priya"));
  check("mapWhatsapp: marked-unread body", mapWhatsapp(byName.Sam).body === "Marked unread");

  // --- connector: reconcile / probe / health --------------------------------
  let next = null;
  const connector = createWhatsappConnector({ read: async () => next });
  check("the connector: source whatsapp, a 15 s reconcile, a probe and a health",
    connector.source === "whatsapp" && connector.reconcileIntervalMs === 15000 &&
      typeof connector.probe === "function" && typeof connector.health === "function");

  const chatA = { jid: "15551112222@s.whatsapp.net", name: "Mom", kind: "dm", unread: 2, mentions: 0, lastTs: 1_000_000 };
  next = { state: "ok", complete: true, checkedAt: 5, chats: [chatA] };
  const r1 = await connector.reconcile();
  check("reconcile maps chats to cards with ts = last message", r1.length === 1 && r1[0].ts === 1_000_000);
  next = { state: "ok", complete: true, checkedAt: 6, chats: [] };
  await connector.reconcile();
  next = { state: "ok", complete: true, checkedAt: 7, chats: [chatA] };
  const r3 = await connector.reconcile();
  check("with no store-held resolved card, a reappearing chat keeps its own ts (no connector-memory bump)", r3[0].ts === 1_000_000);

  next = { state: "ok", complete: true, chats: [chatA] };
  const ids = ["whatsapp:15551112222@s.whatsapp.net", "whatsapp:120363000000001@g.us"];
  let verdicts = await connector.probe(ids);
  check("probe: listed -> unread; gone from an authoritative read -> read", verdicts.get(ids[0]) === "unread" && verdicts.get(ids[1]) === "read");
  next = { state: "ok", complete: false, chats: [chatA] };
  verdicts = await connector.probe(ids);
  check("probe: a non-authoritative read never resolves (unknown)", verdicts.get(ids[1]) === "unknown");
  next = { state: "error", complete: false, chats: [] };
  verdicts = await connector.probe(ids);
  check("probe: an error snapshot resolves nothing", verdicts.get(ids[0]) === "unknown" && verdicts.get(ids[1]) === "unknown");

  next = { state: "stale", complete: true, checkedAt: 9, chats: [] };
  await connector.reconcile();
  check("health: WhatsApp closed is not a watchdog condition", connector.health().state === "connected");
  next = { state: "error", complete: false, checkedAt: 10, chats: [], error: { kind: "permission", detail: "macOS denied access", nodePath: "/x/node" } };
  await connector.reconcile();
  const hp = connector.health();
  check("health: lost Full Disk Access -> auth-expired naming node, with checkedAt", hp.state === "auth-expired" && hp.detail.includes("/x/node") && hp.checkedAt === 10);
  next = { state: "error", complete: false, checkedAt: 11, chats: [], error: { kind: "format", detail: "changed" } };
  await connector.reconcile();
  check("health: format change -> degraded", connector.health().state === "degraded" && connector.health().checkedAt === 11);

  // --- manifest.js: the enable surface ---------------------------------------
  check(
    "manifest: macOS only, default off, enabled by its Phase 2 row and the owner's =1 (an env-file line on the primary only, 2.11)",
    manifest.id === "whatsapp" && JSON.stringify(manifest.platforms) === JSON.stringify(["darwin"]) &&
      manifest.defaultEnabled === false && manifest.settingsKey === "integrations.whatsapp.enabled" &&
      JSON.stringify(manifest.enableAliases) === JSON.stringify([{ env: "REPORT_VIEWER_WHATSAPP", when: "1" }]),
    JSON.stringify({ platforms: manifest.platforms, settingsKey: manifest.settingsKey, enableAliases: manifest.enableAliases }),
  );
  check(
    "manifest: config.js's old isolated rule is liveData's fixture pair (no guard); the app is soft (optional, never required)",
    JSON.stringify(manifest.liveData) === JSON.stringify({ fixtureEnv: ["SCRIPTORIUM_WHATSAPP_DB", "SCRIPTORIUM_WHATSAPP_PREFS"] }) &&
      manifest.guard === undefined && manifest.requires === undefined &&
      JSON.stringify(manifest.optional) === JSON.stringify({ capabilities: ["app:WhatsApp"] }),
    JSON.stringify({ liveData: manifest.liveData, optional: manifest.optional, requires: manifest.requires }),
  );
  check(
    "manifest: owns /api/whatsapp; one notification source, not a DND bell; its client, styles and unit probe",
    JSON.stringify(manifest.routePrefixes) === JSON.stringify(["/api/whatsapp"]) &&
      JSON.stringify(manifest.notifications) === JSON.stringify({ sources: [{ id: "whatsapp", dndBell: false }] }) &&
      manifest.client?.entry === "client/index.js" && manifest.styles === "styles.css" &&
      JSON.stringify(manifest.probes) === JSON.stringify({ unit: ["whatsapp"] }),
    JSON.stringify({ routePrefixes: manifest.routePrefixes, notifications: manifest.notifications, probes: manifest.probes }),
  );
  const probeEnv = manifest.probe?.env || {};
  check(
    "manifest: probe.env turns it on with the =1 and both fixture paths (none exists: the reader answers absent), the app pinned running",
    probeEnv.REPORT_VIEWER_WHATSAPP === "1" && probeEnv.REPORT_VIEWER_WHATSAPP_APP_RUNNING === "1" &&
      [probeEnv.REPORT_VIEWER_WHATSAPP_DB, probeEnv.REPORT_VIEWER_WHATSAPP_PREFS]
        .every((file) => typeof file === "string" && file.startsWith("/var/empty/") && !fs.existsSync(file)),
    JSON.stringify(manifest.probe),
  );

  // --- server/index.js: storePaths and register(ctx) ---------------------------
  const fxHome = "/Users/fx-person";
  const container = path.join(fxHome, "Library", "Group Containers", "group.net.whatsapp.WhatsApp.shared");
  check(
    "storePaths: unset rows are WhatsApp for Mac's own store and prefs under the home dir (config.js's old defaults)",
    JSON.stringify(storePaths(() => undefined, fxHome)) === JSON.stringify({
      dbPath: path.join(container, "ChatStorage.sqlite"),
      prefsPath: path.join(container, "Library", "Preferences", "group.net.whatsapp.WhatsApp.shared.plist"),
    }),
    JSON.stringify(storePaths(() => undefined, fxHome)),
  );
  const someRows = { "integrations.whatsapp.dbPath": "/fx/a.sqlite", "integrations.whatsapp.prefsPath": "" };
  check(
    "storePaths: a set row wins, an empty one is the default; the home dir defaults to os.homedir()",
    storePaths((key) => someRows[key], fxHome).dbPath === "/fx/a.sqlite" &&
      storePaths((key) => someRows[key], fxHome).prefsPath.startsWith(container + path.sep) &&
      storePaths(() => undefined).dbPath.startsWith(os.homedir() + path.sep),
  );

  // A fake ctx: the router records its routes, the platform's execAsync records
  // every child (and runs sqlite3/plutil over the fixture through hostExec;
  // never `open`).
  function fakeCtx(rows, { running = true, openFails = false, entities = {} } = {}) {
    const routes = { get: [], postJson: [] };
    const execs = [];
    const sources = [];
    const connectors = [];
    const gets = [];
    const ctx = {
      config: { value: (key) => rows[key] },
      platform: {
        execAsync: async (file, args, options) => {
          execs.push({ file, args });
          if (file === "open") {
            if (openFails) throw new Error("open: no application");
            return { stdout: "", stderr: "" };
          }
          if (file === "pgrep") {
            if (running) return { stdout: "4242\n", stderr: "" };
            const error = new Error("Command failed: pgrep");
            error.code = 1;
            throw error;
          }
          return hostExec(file, args, options);
        },
      },
      logger: quietLog,
      router: {
        get: (routePath, ...handlers) => routes.get.push({ routePath, handlers }),
        postJson: (routePath, ...handlers) => routes.postJson.push({ routePath, handlers }),
      },
      notifications: {
        registerSource: (spec) => sources.push(spec),
        registerConnector: (c) => (connectors.push(c), true),
        get: (id) => (gets.push(id), entities[id] ?? null),
      },
    };
    return { ctx, routes, execs, sources, connectors, gets };
  }
  async function call(route, req) {
    const res = {
      statusCode: 200,
      body: undefined,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(value) {
        this.body = value;
        return this;
      },
    };
    await route.handlers.at(-1)(req, res);
    return { status: res.statusCode, body: res.body };
  }
  const execNames = (execs) => execs.map((e) => e.file).join(",");
  const routeLog = path.join(tmp, "route-open.log");
  const logLines = () => (fs.existsSync(routeLog) ? fs.readFileSync(routeLog, "utf8").trim().split("\n").filter(Boolean) : []);
  const momJid = "15551112222@s.whatsapp.net";
  const heldTs = Date.now() + 60_000; // a probe-resolved card at or past Mom's last message
  const seeded = fakeCtx({
    "integrations.whatsapp.dbPath": fx.dbPath,
    "integrations.whatsapp.prefsPath": fx.prefsPath,
    "integrations.whatsapp.appRunning": true,
    "integrations.whatsapp.openLog": routeLog,
  }, { entities: { [`whatsapp:${momJid}`]: { state: "resolved-upstream", ts: heldTs } } });
  const returned = register(seeded.ctx);
  check(
    "register: synchronous; GET /api/whatsapp/unread and a JSON-only POST /api/whatsapp/open, one handler each",
    !(returned instanceof Promise) &&
      seeded.routes.get.length === 1 && seeded.routes.get[0].routePath === "/api/whatsapp/unread" && seeded.routes.get[0].handlers.length === 1 &&
      seeded.routes.postJson.length === 1 && seeded.routes.postJson[0].routePath === "/api/whatsapp/open" &&
      seeded.routes.postJson[0].handlers.length === 1,
    JSON.stringify({ get: seeded.routes.get.map((r) => r.routePath), postJson: seeded.routes.postJson.map((r) => r.routePath) }),
  );
  check(
    "register: the whatsapp source (no DND bell) and one connector (source whatsapp, 15 s)",
    JSON.stringify(seeded.sources) === JSON.stringify([{ id: "whatsapp", dndBell: false }]) && seeded.connectors.length === 1 &&
      seeded.connectors[0].source === "whatsapp" && seeded.connectors[0].reconcileIntervalMs === 15000,
    JSON.stringify(seeded.sources),
  );
  const [unreadRoute] = seeded.routes.get;
  const [openRoute] = seeded.routes.postJson;
  const unread = await call(unreadRoute, { query: {} });
  check(
    "route GET unread: {enabled:true, ...the snapshot} over the fixture rows",
    unread.status === 200 && unread.body?.enabled === true && unread.body.state === "ok" && unread.body.totalChats === 7 &&
      unread.body.chats[0]?.name === "Mom",
    JSON.stringify({ status: unread.status, state: unread.body?.state, chats: unread.body?.totalChats, error: unread.body?.error }),
  );
  check(
    "  every child runs through the platform's execAsync (sqlite3, plutil); no pgrep with the app pinned running",
    seeded.execs.some((e) => e.file === "sqlite3") && seeded.execs.some((e) => e.file === "plutil") &&
      !seeded.execs.some((e) => e.file === "pgrep"),
    execNames(seeded.execs),
  );
  const sqliteRuns = () => seeded.execs.filter((e) => e.file === "sqlite3").length;
  const runsBefore = sqliteRuns();
  const again = await call(unreadRoute, { query: {} });
  check("route GET unread: a second poll inside the TTL reuses the reader's snapshot (no sqlite3)",
    again.body?.totalChats === 7 && sqliteRuns() === runsBefore);
  const cards = await seeded.connectors[0].reconcile();
  check(
    "the registered connector reads the same snapshot and its cards through ctx.notifications.get: a probe-resolved card steps past its ts",
    cards.length === 7 && cards.find((card) => card.localId === momJid)?.ts === heldTs + 1 &&
      seeded.gets.includes(`whatsapp:${momJid}`) && sqliteRuns() === runsBefore,
    JSON.stringify({ cards: cards.length, ts: cards.find((card) => card.localId === momJid)?.ts, heldTs }),
  );
  const opened = await call(openRoute, { body: { jid: momJid } });
  check(
    "route POST open: a listed phone DM deep-links; the _OPEN_LOG seam records it and no `open` runs",
    opened.status === 200 && JSON.stringify(opened.body) === JSON.stringify({ ok: true }) &&
      logLines().at(-1) === JSON.stringify(["whatsapp://send?phone=15551112222"]) && !seeded.execs.some((e) => e.file === "open"),
    JSON.stringify({ opened, lines: logLines() }),
  );
  const recorded = logLines().length;
  // The HTTP kit's envelope (4.5b): {ok:false, code, error}, the old texts kept.
  for (const [label, body, status, code, error] of [
    ["a JSON array", [], 415, "json-required", "expected a JSON body"],
    ["no body", undefined, 415, "json-required", "expected a JSON body"],
    ["an empty object (no implicit 'activate the app')", {}, 400, "invalid_request", "provide exactly one of jid or target"],
    ["jid AND target", { jid: momJid, target: "app" }, 400, "invalid_request", "provide exactly one of jid or target"],
    ["an unknown target", { target: "https://evil.example" }, 400, "invalid_target", "unknown target"],
    ["a jid not in the snapshot", { jid: "15559999999@s.whatsapp.net" }, 404, "chat_not_found", "unknown chat"],
    ["a non-string jid", { jid: { x: 1 } }, 404, "chat_not_found", "unknown chat"],
  ]) {
    const answer = await call(openRoute, { body });
    check(`route POST open: ${status} ${code} for ${label}, in the envelope`,
      answer.status === status && JSON.stringify(answer.body) === JSON.stringify({ ok: false, code, error }), JSON.stringify(answer));
  }
  check("route POST open: the refused opens recorded nothing", logLines().length === recorded, JSON.stringify(logLines().slice(recorded)));

  // No seams: pgrep decides, and `open` runs through the platform's execAsync.
  const bare = fakeCtx({ "integrations.whatsapp.dbPath": fx.dbPath, "integrations.whatsapp.prefsPath": fx.prefsPath }, { running: false });
  register(bare.ctx);
  const bareUnread = await call(bare.routes.get[0], { query: {} });
  check(
    "no _APP_RUNNING row: pgrep through the platform decides (not running -> stale with the counts)",
    bareUnread.body?.state === "stale" && bareUnread.body.totalChats === 7 && bare.execs.some((e) => e.file === "pgrep"),
    JSON.stringify({ state: bareUnread.body?.state, execs: execNames(bare.execs) }),
  );
  const app = await call(bare.routes.postJson[0], { body: { target: "app" } });
  check(
    "no _OPEN_LOG row: {target:\"app\"} runs `open -b net.whatsapp.WhatsApp` through the platform's execAsync",
    app.status === 200 && bare.execs.some((e) => e.file === "open" && e.args.join(" ") === "-b net.whatsapp.WhatsApp"),
    JSON.stringify({ app, execs: execNames(bare.execs) }),
  );
  const failing = fakeCtx({ "integrations.whatsapp.dbPath": fx.dbPath, "integrations.whatsapp.prefsPath": fx.prefsPath }, { openFails: true });
  register(failing.ctx);
  const failed = await call(failing.routes.postJson[0], { body: { target: "privacy" } });
  check("an `open` that fails answers 500 open_failed with its message, in the envelope",
    failed.status === 500 && JSON.stringify(failed.body) === JSON.stringify({ ok: false, code: "open_failed", error: "open: no application" }),
    JSON.stringify(failed));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish("probe-whatsapp");
