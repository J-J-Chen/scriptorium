// Server probe for state-files.js at boot (phase 2 increment 2.1): a server
// whose state dir holds corrupt workspaces.json, notifications.json,
// linear-notifications.json and slack-wake-watches.json still boots, moves each
// file aside as `<file>.corrupt-<ts>`, raises one `system` card per file (the
// notification store's own card waits in the reporter until the store exists),
// never serves or logs the corrupt bytes, and never overwrites them. An
// older-version gmail-notifications.json is backed up under STATE_DIR/backups
// at 0600 before it loads. The file routes refuse both kinds of raw copy. A
// second boot adds no card and quarantines nothing more.
//
// Isolated: bootProbeServer's throwaway state dir (it pkills and removes the
// dir on shutdown), WAKE on (REPORT_VIEWER_TASKS=1) so the Slack wake manager
// restores its registry, the state dir added to the file roots so the 403s come
// from the private-file denylist, not the roots wall. Registered as
// `state-boot` in probe-workspaces-all.sh.
import fsSync from "node:fs";
import path from "node:path";
import { bootProbeServer, check, finish, reapOnExit } from "./probe-lib.mjs";

const MARK = "state-boot-probe-content";
const CORRUPT = {
  workspaces: "workspaces.json",
  notifications: "notifications.json",
  "linear-dismissed": "linear-notifications.json",
  "slack-wake": "slack-wake-watches.json",
};

const base = (port) => `http://127.0.0.1:${port}`;

async function getJson(port, route) {
  const res = await fetch(`${base(port)}${route}`);
  let json = null;
  try {
    json = await res.json();
  } catch {
    // A non-JSON answer: the status is what the check reads.
  }
  return { status: res.status, json };
}

const contentUrl = (p) => `/api/files/content?path=${encodeURIComponent(p)}`;

function quarantinesOf(stateDir, file) {
  return fsSync.readdirSync(stateDir).filter((n) => n.startsWith(`${file}.corrupt-`));
}

async function stateCards(port) {
  const { json } = await getJson(port, "/api/notifications?source=system");
  return (json?.notifications || []).filter((n) => n.id.startsWith("system:state-file:"));
}

async function main() {
  const harness = await bootProbeServer({ env: { REPORT_VIEWER_TASKS: "1" } });
  // The harness owns and reaps its dir; registering it again is idempotent and
  // keeps the orphan guard on it should this probe die between boots.
  const unregister = reapOnExit(harness.baseDir);
  const { port, stateDir } = harness;
  try {
    await harness.stop();
    for (const file of Object.values(CORRUPT)) {
      fsSync.writeFileSync(path.join(stateDir, file), `{"version":1,"x":["${MARK}"`);
    }
    // An older (v0) ledger: backed up first, then loaded.
    fsSync.writeFileSync(path.join(stateDir, "gmail-notifications.json"), JSON.stringify({ version: 0, dismissed: ["g-1"] }));
    const control = path.join(stateDir, "state-boot-control.txt");
    fsSync.writeFileSync(control, "readable\n");
    await harness.start({ REPORT_VIEWER_FILE_ROOTS: stateDir });

    const config = await getJson(port, "/api/config");
    check("the server answers /api/config on corrupt state", config.status === 200 && typeof config.json?.bootId === "string",
      `status ${config.status}`);

    for (const file of Object.values(CORRUPT)) {
      const moved = quarantinesOf(stateDir, file);
      const copy = moved[0] ? fsSync.readFileSync(path.join(stateDir, moved[0]), "utf8") : "";
      check(`${file}: moved aside as ${file}.corrupt-<ts> with its bytes`, moved.length === 1 && copy.includes(MARK),
        moved.join(",") || "(none)");
      const live = path.join(stateDir, file);
      const current = fsSync.existsSync(live) ? fsSync.readFileSync(live, "utf8") : "";
      check(`${file}: the corrupt bytes were not written back in place`, !current.includes(MARK));
    }

    const cards = await stateCards(port);
    const keys = cards.map((c) => c.id.slice("system:".length)).sort();
    const expected = Object.keys(CORRUPT).map((name) => `state-file:${name}:corrupt`).sort();
    check("one corrupt card per file, the notification store's own included", keys.join(",") === expected.join(","),
      keys.join(","));
    check("no card exists twice (unique ids and titles)",
      new Set(cards.map((c) => c.id)).size === cards.length && new Set(cards.map((c) => c.title)).size === cards.length);
    check("each card names its quarantine copy and never the file's content",
      cards.every((c) => /\.corrupt-\d+/.test(c.body) && !`${c.title} ${c.body}`.includes(MARK)),
      cards.map((c) => c.body).join(" | "));
    check("the cards are action-priority system cards", cards.every((c) => c.source === "system" && c.priority === "action"));

    const workspaces = await getJson(port, "/api/workspaces");
    check("nothing from the corrupt workspaces.json is served", workspaces.status === 200 && !JSON.stringify(workspaces.json).includes(MARK));
    check("the server log never quotes the corrupt bytes", !harness.logs().includes(MARK));

    const backups = fsSync.existsSync(path.join(stateDir, "backups"))
      ? fsSync.readdirSync(path.join(stateDir, "backups")).filter((n) => n.startsWith("gmail-notifications.json.v0."))
      : [];
    const backupPath = backups[0] ? path.join(stateDir, "backups", backups[0]) : null;
    check("an older ledger was backed up under STATE_DIR/backups at 0600 before loading",
      backupPath && (fsSync.statSync(backupPath).mode & 0o777) === 0o600 &&
        JSON.parse(fsSync.readFileSync(backupPath, "utf8")).dismissed[0] === "g-1",
      backups.join(",") || "(none)");

    const backupRead = await getJson(port, contentUrl(backupPath || path.join(stateDir, "backups", "x")));
    const quarantineRead = await getJson(port, contentUrl(path.join(stateDir, quarantinesOf(stateDir, CORRUPT.workspaces)[0] || "x.corrupt-1")));
    const controlRead = await fetch(`${base(port)}${contentUrl(control)}`);
    check("GET /api/files/content refuses a backups/ file: 403 'This file is private.'",
      backupRead.status === 403 && backupRead.json?.error === "This file is private.", `status ${backupRead.status}`);
    check("GET /api/files/content refuses a *.corrupt-* file: 403 'This file is private.'",
      quarantineRead.status === 403 && quarantineRead.json?.error === "This file is private.", `status ${quarantineRead.status}`);
    check("a plain file in the same state dir still reads (the 403s are the denylist's)", controlRead.status === 200,
      `status ${controlRead.status}`);

    // A second boot: the quarantines stand, no new card, no new copy.
    await harness.restart({ REPORT_VIEWER_FILE_ROOTS: stateDir });
    const again = await stateCards(port);
    check("a second boot raises no new card",
      again.length === cards.length && again.every((c) => cards.some((d) => d.id === c.id && d.ts === c.ts)),
      again.map((c) => c.id).join(","));
    check("a second boot quarantines nothing more",
      Object.values(CORRUPT).every((file) => quarantinesOf(stateDir, file).length === 1));
  } finally {
    await harness.shutdown();
    unregister();
  }
  finish("state-boot");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
