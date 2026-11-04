// Server probe for newer-version state files (phase 2 increments 2.2a and
// 2.2b): every STATE_FILES row is seeded at its version + 1 with an extra
// top-level field (a shape that passes the store's own checks), and a real
// server boots on them. Each row raises exactly one `state-file-newer` card
// (fyi for a store that keeps writing, action otherwise; gcal-dnd's file loads
// lazily, so the gcal test seam is poked first), nothing is moved aside or
// backed up, and the marker never reaches a card or the log. Per newer mode:
//   readOnly      the file's sha256 and inode (a seed no store writes in that
//                 shape: compact, no newline) are unchanged after a mutation
//                 route that would save it (where one exists: workspace
//                 create, a test notification, the Linear/Gmail dismiss, the
//                 gcal seam, a Codex usage read, a task capture, the
//                 window-description boot prune of a seeded pending id, a
//                 Slack channel level (POST /api/slack/notifications/mode,
//                 a synchronous save), a Reviews PATCH /api/pr-reviews/settings
//                 (Reviews on through a fake gh; its boot migrate() also tries
//                 to save the marker the seed lacks), a PATCH /api/settings,
//                 which answers 409 settings-newer, a POST
//                 /api/ticket-worktrees/repo (the plugin on through =1, 3.12),
//                 which answers 409 repos-newer; slack-wake,
//                 slack-user-names and slack-search-history have no
//                 credential-free mutation route, so their boot load and the
//                 shutdown flush are the attempts) and after a SIGTERM stop
//                 whose flushStoresForExit ran (its `[shutdown] exit=` line);
//   refuseNew     claude-accounts: a claim answers 409 before any
//                 authorization check, and neither the file nor its
//                 .initialized marker is written; secrets (nothing writes it
//                 in 2.6a: the one-time import needs a missing file) is
//                 unchanged through both boots and stops, its card raised
//                 by the SecretStore's commitBoot;
//   roundTrip     notifications-config: the boot load leaves the file alone
//                 (an fyi card) and so do reads with every DND bell off; a
//                 POST /api/notifications/config saves it as usual, at this
//                 version (v1), keeping the extra field and dropping the body's
//                 own extras (its version, an unknown key). The next boot then
//                 reads it as current: no card for that row on the second boot;
//   writeThrough  terminals: creating and deleting a terminal writes the file
//                 at version 3 with the extra field kept, through a stop and a
//                 second boot.
// Isolated: bootProbeServer's throwaway state dir (it pkills and removes the
// dir on shutdown) plus a fixture root, a reaped tmpDir (fake cswap,
// claude, codex, the describer's codex wrapper and the Reviews gh wrapper with
// its scenario dir and log; HOME, CODEX_HOME, the bin dir and the workspaces
// root live there too). Registered as `state-newer` in probe-workspaces-all.sh.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintLaunchNonce } from "../api-token.js";
import { STATE_FILES } from "../state-files.js";
import { installScenario } from "./fixtures/fake-gh-pr-reviews.mjs";
import { bootProbeServer, check, finish, reapOnExit, sleep, tmpDir } from "./probe-lib.mjs";

const MARK = "state-newer-probe";
const FUTURE = { marker: MARK, nested: { list: [1, 2] } };
// Per row: a body that passes the store's current shape check, so its data is
// served, not refused. A row added to STATE_FILES without one fails below.
// The workspace and the task are recognisable, so the probe sees the newer
// file's data served (an empty body would look like a store's defaults).
const SEED_WORKSPACE = { id: "ws_newerseed", name: "Newer seed workspace", createdSeq: 1, items: [] };
const SEED_TASK = { id: "manual:newer-seed", source: "manual", title: "Newer seed task", state: "tray", lane: "cool", seq: 1 };
const SEED_SLACK_CHANNEL = "C0NEWERSEED";
const SEED_REVIEW_PROMPT = "Newer seed prompt {PR URL}";
const SEED_REPO = "/newer-seed-repo";
// Rows no probe-mode boot loads, so they raise no card; each is written
// through by its own caller below.
const ON_DEMAND = new Set(["api-launch"]);
const SHAPES = {
  workspaces: { workspaces: [SEED_WORKSPACE], order: [SEED_WORKSPACE.id], globalSeq: 1 },
  notifications: { entities: [], globalSeq: 0 },
  "notifications-history": { history: [] },
  "linear-dismissed": { dismissed: [] },
  "gmail-dismissed": { dismissed: [] },
  "gcal-dnd": { entries: [] },
  // A zero attempt floor: the Codex usage read below stamps it, so the store
  // tries to save.
  usage: { codexLiveAttemptAt: 0, codexCreditAttemptAt: 0 },
  "slack-wake": { entries: [] },
  terminals: { terminals: [] },
  tasks: { globalSeq: 1, items: [SEED_TASK] },
  "tasks-history": { history: [] },
  "claude-accounts": { entries: {}, rateLimits: {} },
  // A pending id with no terminal: the boot prune drops it and saves.
  "window-descriptions": { entries: {}, pending: ["ghost-terminal"] },
  // Every boot writes its new token through (a probe runs with auth off; the
  // files are written all the same).
  "api-token": { mode: "off", enforceSince: null, tokens: [{ value: "a".repeat(64), issuedAt: 1 }] },
  // Read only by `npm run open` and an enforce server's launch link (a probe
  // runs with auth off), so no boot loads it: see ON_DEMAND.
  "api-launch": { nonces: [] },
  // No credential value: an empty process value (probe-lib's blanks) does not
  // hide the store, so a stored one would reach the probe server's reads.
  secrets: { secrets: {} },
  // An existing install's settings (2.9a): commitBoot creates nothing over it.
  settings: { features: { tasks: true }, onboarding: { completedAt: "2026-01-01T00:00:00.000Z" }, migratedFrom: "adopt-current" },
  // The shadow counts (4.26): loaded eagerly at boot in every mode; nothing in
  // this probe records an episode, so its lifecycle flush is the save attempt.
  "agent-state-shadow": {
    since: "2026-01-01T00:00:00.000Z",
    counts: { "claude|running|running": { n: 1, first: "2026-01-01T00:00:00.000Z", last: "2026-01-01T00:00:00.000Z", examples: [] } },
  },
  // 2.2b. A muted channel, so the served data is recognisable.
  "slack-notif-state": {
    dismissed: {},
    channels: { [SEED_SLACK_CHANNEL]: { name: "newer-seed", level: "muted" } },
    mentionsOnly: { [SEED_SLACK_CHANNEL]: "newer-seed" },
    threadSubscriptions: {},
    threads: {},
    activity: { identityKey: null, conversations: {} },
    lastGood: null,
    lastFullSuccessAt: 0,
  },
  "slack-user-names": { identityKey: "TNEWERSEED:UNEWERSEED", users: {} },
  "slack-search-history": { identities: {} },
  // No migrations marker: the boot's Reviews migrate() is a save attempt.
  "pr-reviews": { settings: { prompt: SEED_REVIEW_PROMPT }, runs: [] },
  // 3.12: the ticket-worktrees plugin's repos (plugins/ticket-worktrees/).
  "ticket-worktrees-repos": { workspaces: { [SEED_WORKSPACE.id]: SEED_REPO }, teams: {} },
  // Every bell off: no repair write before the POST below.
  "notifications-config": {
    widgets: {},
    os: { enabled: true },
    dnd: { revision: 0, sources: {}, suppressedThrough: {}, suppressedIntervals: {} },
  },
};
const WRITING = new Set(["roundTrip", "writeThrough"]);
// Per roundTrip row: the route that saves its file, with a body carrying keys a
// request never persists (its own version and an unknown top-level key). A
// roundTrip row added without one fails below.
const BODY_EXTRA = "probeBodyExtra";
const ROUND_TRIP_SAVES = {
  "notifications-config": (request) =>
    request("POST", "/api/notifications/config", { os: { enabled: true }, [BODY_EXTRA]: "x", version: 9 }),
};

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const root = fs.realpathSync(tmpDir("state-newer", { reap: true }));
const fixtures = path.join(root, "fixtures");
const home = path.join(root, "home");
const codexHome = path.join(root, "codex-home");
const workspacesDir = path.join(root, "workspaces");
for (const dir of [fixtures, home, codexHome, workspacesDir]) fs.mkdirSync(dir, { recursive: true });

// cswap: the roster read answers an empty pool; anything else exits 81. The
// refusal under test comes before any roster read.
const cswap = path.join(fixtures, "cswap");
fs.writeFileSync(cswap, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "list" && args[1] === "--json") console.log(JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [] }));
else process.exit(81);
`, { mode: 0o755 });
// A claude binary must resolve, or account routing answers "not installed"
// before its refusal. Never run here.
const fakeClaude = path.join(fixtures, "claude");
fs.writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
// The live Codex usage read: an app-server that exits at once (no answer).
const fakeCodex = path.join(fixtures, "codex");
fs.writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
// The window describer's codex, as probe-window-description-transport wraps it.
const describer = path.join(fixtures, "codex-describer");
fs.writeFileSync(describer,
  `#!/bin/sh\nexec "${process.execPath}" "${path.join(scriptsDir, "fixtures", "window-description-codex-cli.mjs")}" "${path.join(root, "codex-calls.jsonl")}" "$@"\n`,
  { mode: 0o755 });
// Reviews' gh: the probes' read-only fake (it refuses any write) over an empty
// queue, through a sh wrapper so its `env node` shebang need not find node on
// the server's PATH.
const ghFixtureDir = path.join(root, "pr-reviews-fixture");
installScenario("empty", ghFixtureDir);
const fakeGh = path.join(fixtures, "gh");
fs.writeFileSync(fakeGh,
  `#!/bin/sh\nexec "${process.execPath}" "${path.join(scriptsDir, "fixtures", "fake-gh-pr-reviews.mjs")}" "$@"\n`,
  { mode: 0o755 });

const ENV = {
  REPORT_VIEWER_TASKS: "1",
  REPORT_VIEWER_CLAUDE_ACCOUNTS: "1",
  REPORT_VIEWER_CSWAP_PATH: cswap,
  REPORT_VIEWER_REAL_CLAUDE: fakeClaude,
  REPORT_VIEWER_WINDOW_DESCRIPTIONS: "1",
  REPORT_VIEWER_WINDOW_DESCRIPTIONS_CODEX: describer,
  REPORT_VIEWER_NOTIF_TEST: "1",
  REPORT_VIEWER_NOTIF_OS: "0",
  REPORT_VIEWER_BIN_DIR_OVERRIDE: path.join(root, "bin"),
  REPORT_VIEWER_WORKSPACES_DIR: workspacesDir,
  REPORT_VIEWER_CODEX_LIVE_USAGE: "1",
  REPORT_VIEWER_REAL_CODEX: fakeCodex,
  // Reviews: an isolated instance's =1 needs an explicit gh (config.js).
  REPORT_VIEWER_PR_REVIEWS: "1",
  REPORT_VIEWER_PR_REVIEWS_GH: fakeGh,
  REPORT_VIEWER_PR_REVIEWS_FIXTURE_DIR: ghFixtureDir,
  REPORT_VIEWER_PR_REVIEWS_GH_LOG: path.join(root, "gh.log"),
  REPORT_VIEWER_TICKET_WORKTREES: "1",
  // The cost read's key (probe-lib does not blank it; .env.local may hold it).
  ANTHROPIC_ADMIN_KEY: "",
  HOME: home,
  CODEX_HOME: codexHome,
};

const seedOf = (row) => ({ version: row.version + 1, ...SHAPES[row.name], probeFutureField: FUTURE });

// A file's sha256 and inode: a store's atomic save renames a new file over it
// (a new inode), so even a rewrite of identical bytes shows.
function fingerprint(file) {
  try {
    return `${createHash("sha256").update(fs.readFileSync(file)).digest("hex")}:${fs.statSync(file).ino}`;
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Every `.corrupt-` copy under the state dir, at any depth.
function corruptCopies(dir) {
  const found = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(d, entry.name));
      else if (entry.name.includes(".corrupt-")) found.push(path.relative(dir, path.join(d, entry.name)));
    }
  };
  walk(dir);
  return found;
}

const shutdownLines = (harness) => (harness.logs().match(/\[shutdown\] exit=(?:closed|cap)\b/g) || []).length;

async function main() {
  const harness = await bootProbeServer({ env: ENV });
  // The harness owns and reaps its dir; registering it again keeps the orphan
  // guard on it should this probe die between boots.
  const unregister = reapOnExit(harness.baseDir);
  const { port, stateDir } = harness;
  const base = `http://127.0.0.1:${port}`;
  const fileOf = (row) => path.join(stateDir, row.file);
  const request = async (method, route, body) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // The status is what a caller reads.
    }
    return { status: res.status, json };
  };
  const pokeGcal = () => {
    const start = new Date(Date.now() + 2 * 3600_000).toISOString();
    const end = new Date(Date.now() + 3 * 3600_000).toISOString();
    return request("POST", "/api/notifications/_test/source-cache", {
      source: "gcal",
      data: { events: [{ id: "probe-event-1", start, end, reminders: [10] }] },
    });
  };
  const newerCards = async () => {
    const { json } = await request("GET", "/api/notifications?source=system");
    return (json?.notifications || []).filter((n) => n.type === "state-file-newer");
  };
  const quiet = STATE_FILES.filter((row) => !WRITING.has(row.newer));
  const writers = STATE_FILES.filter((row) => row.newer === "writeThrough");
  const roundTrips = STATE_FILES.filter((row) => row.newer === "roundTrip");
  const initialized = path.join(stateDir, "claude-accounts.json.initialized");

  // One card per row still newer on disk (`expected`: every row on the first
  // boot), the mode's priority, never the file's content; none for a row the
  // previous boot saved at this version.
  const loaded = STATE_FILES.filter((row) => !ON_DEMAND.has(row.name));
  const checkCards = async (when, expected = loaded) => {
    const cards = await newerCards();
    for (const row of STATE_FILES) {
      const mine = cards.filter((c) => c.id === `system:state-file:${row.name}:newer`);
      if (ON_DEMAND.has(row.name)) {
        check(`${when}: ${row.name} (loaded only on demand) raised no card`, mine.length === 0, mine.map((c) => c.id).join(","));
        continue;
      }
      if (!expected.includes(row)) {
        check(`${when}: ${row.name} raised no card (the last boot saved it at v${row.version})`, mine.length === 0,
          mine.map((c) => c.id).join(","));
        continue;
      }
      const priority = WRITING.has(row.newer) ? "fyi" : "action";
      check(`${when}: ${row.name} raised one state-file-newer card (${priority})`,
        mine.length === 1 && mine[0].priority === priority && mine[0].title.includes(path.basename(row.file)),
        mine.map((c) => `${c.id} ${c.priority}`).join(",") || "(none)");
    }
    check(`${when}: no other newer card (${expected.length}), none names the file's content`,
      cards.length === expected.length && !JSON.stringify(cards).includes(MARK), cards.map((c) => c.id).join(","));
  };
  const checkUnchanged = (when, baseline) => {
    for (const row of quiet) {
      const now = fingerprint(fileOf(row));
      check(`${when}: ${row.name} (${row.newer}) is unchanged`, now === baseline[row.name],
        now === baseline[row.name] ? "" : now === null ? "file gone" : "rewritten");
    }
  };
  const checkWrittenThrough = (when, extra = () => true) => {
    for (const row of writers) {
      const json = readJson(fileOf(row));
      check(`${when}: ${row.name} (${row.newer}) keeps v${row.version + 1} and its extra top-level field`,
        json?.version === row.version + 1 && JSON.stringify(json?.probeFutureField) === JSON.stringify(FUTURE) && extra(row, json),
        json ? `v${json.version}, field ${json.probeFutureField ? "kept" : "dropped"}` : "unreadable");
    }
  };
  // roundTrip: untouched (v+1, the seed's bytes) until its save; from then on
  // this version's version with the extra field kept and the body's dropped.
  const checkRoundTrip = (when, saved, baseline) => {
    for (const row of roundTrips) {
      const json = readJson(fileOf(row));
      const field = JSON.stringify(json?.probeFutureField) === JSON.stringify(FUTURE);
      const detail = json
        ? `v${json.version}, field ${field ? "kept" : "dropped"}${json[BODY_EXTRA] === undefined ? "" : ", body extra persisted"}`
        : "unreadable";
      if (!saved) {
        check(`${when}: ${row.name} (${row.newer}) is untouched at v${row.version + 1}`,
          json?.version === row.version + 1 && field && fingerprint(fileOf(row)) === baseline[row.name], detail);
      } else {
        check(`${when}: ${row.name} (${row.newer}) saved at v${row.version}, its extra field kept, the body's dropped`,
          json?.version === row.version && field && json[BODY_EXTRA] === undefined, detail);
      }
    }
  };

  try {
    await harness.stop();
    const missingShapes = STATE_FILES.filter((row) => !SHAPES[row.name]).map((row) => row.name);
    check("every STATE_FILES row has a newer seed", missingShapes.length === 0, missingShapes.join(","));
    const missingSaves = roundTrips.filter((row) => !ROUND_TRIP_SAVES[row.name]).map((row) => row.name);
    check("every roundTrip row has a save route", missingSaves.length === 0, missingSaves.join(","));
    fs.rmSync(initialized, { force: true });
    for (const row of STATE_FILES) {
      if (!SHAPES[row.name]) continue;
      // Compact, no trailing newline: no store writes that shape. A plugin's
      // file sits in its own dir (plugins/<id>/).
      fs.mkdirSync(path.dirname(fileOf(row)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(fileOf(row), JSON.stringify(seedOf(row)), { mode: 0o600 });
      fs.chmodSync(fileOf(row), 0o600);
    }
    const seeded = Object.fromEntries(STATE_FILES.map((row) => [row.name, fingerprint(fileOf(row))]));
    await harness.start();

    const config = await request("GET", "/api/config");
    const f = config.json?.features || {};
    check("the server boots on newer files, with WAKE, Claude accounts, window descriptions, the Codex usage read and Reviews on",
      config.status === 200 && f.tasks === true && f.claudeAccounts === true && f.windowDescriptions === true &&
        f.codexLiveUsage === true && f.prReviews === true && config.json?.agents?.claude === fakeClaude,
      `tasks=${f.tasks} claudeAccounts=${f.claudeAccounts} windowDescriptions=${f.windowDescriptions} ` +
        `codexLiveUsage=${f.codexLiveUsage} prReviews=${f.prReviews}`);

    const served = {
      workspaces: await request("GET", "/api/workspaces"),
      tasks: await request("GET", "/api/tasks"),
      slackChannels: await request("GET", "/api/slack/notifications/channels"),
      prReviews: await request("GET", "/api/pr-reviews"),
      ticketRepos: await request("GET", "/api/ticket-worktrees/repos"),
    };
    check("readOnly rows serve the newer file's data: the seeded workspace and task are listed",
      (served.workspaces.json?.workspaces || []).some((w) => w.id === SEED_WORKSPACE.id && w.name === SEED_WORKSPACE.name) &&
        (served.tasks.json?.tasks || []).some((t) => t.id === SEED_TASK.id && t.title === SEED_TASK.title),
      `workspaces ${served.workspaces.status}, tasks ${served.tasks.status}`);
    const slackChannels = served.slackChannels.json?.channels || [];
    check("slack-notif-state (readOnly) serves the newer file's muted channel",
      slackChannels.some((c) => c.id === SEED_SLACK_CHANNEL && c.level === "muted"),
      `${served.slackChannels.status} ${JSON.stringify(slackChannels).slice(0, 200)}`);
    check("pr-reviews (readOnly) serves the newer file's prompt",
      served.prReviews.status === 200 && served.prReviews.json?.settings?.prompt === SEED_REVIEW_PROMPT,
      `${served.prReviews.status} ${served.prReviews.json?.settings?.prompt ?? ""}`);
    check("ticket-worktrees-repos (readOnly) serves the newer file's repo, read-only",
      served.ticketRepos.status === 200 && served.ticketRepos.json?.readOnly === true &&
        served.ticketRepos.json?.workspaces?.[SEED_WORKSPACE.id] === SEED_REPO,
      `${served.ticketRepos.status} ${JSON.stringify(served.ticketRepos.json || {}).slice(0, 200)}`);

    // gcal-dnd loads on its first observation: this raises its card and is
    // also its mutation.
    const gcal = await pokeGcal();
    const mutations = {
      workspaces: await request("POST", "/api/workspaces/create", { name: "Newer probe" }),
      notifications: await request("POST", "/api/notifications/_test/emit", {
        partials: [{ localId: "newer-probe-1", type: "probe", ts: Date.now(), title: "A probe notification" }],
      }),
      linear: await request("POST", "/api/linear/notifications/dismiss", { ids: ["probe-linear-1"] }),
      gmail: await request("POST", "/api/gmail/notifications/dismiss", { ids: ["probe-gmail-1"] }),
      usage: await request("GET", "/api/usage"),
      tasks: await request("POST", "/api/tasks/capture", { title: "Newer probe task" }),
      gcal,
      // A level change saves synchronously (no debounce).
      slackMode: await request("POST", "/api/slack/notifications/mode", { id: "C0NEWERPROBE", name: "newer-probe", level: "muted" }),
      prReviews: await request("PATCH", "/api/pr-reviews/settings", { includeTeams: true }),
    };
    const failed = Object.entries(mutations).filter(([, r]) => r.status !== 200).map(([k, r]) => `${k} ${r.status}`);
    check("each mutation route answered 200 (served from the newer files)", failed.length === 0, failed.join(", "));
    const afterMode = await request("GET", "/api/slack/notifications/channels");
    check("slack-notif-state (readOnly): the new level holds in memory beside the seeded one",
      ["C0NEWERPROBE", SEED_SLACK_CHANNEL].every((id) => (afterMode.json?.channels || []).some((c) => c.id === id && c.level === "muted")),
      JSON.stringify(afterMode.json?.channels || []).slice(0, 200));
    // settings (readOnly, 2.9a): a PATCH is refused before any write. The route
    // is server.js's (2.9a's server stage), not a store seam.
    const settingsPatch = await request("PATCH", "/api/settings", { "integrations.ticketWorktrees.enabled": true });
    check("settings (readOnly): a PATCH /api/settings answers 409 settings-newer",
      settingsPatch.status === 409 && settingsPatch.json?.code === "settings-newer",
      `${settingsPatch.status} ${settingsPatch.json?.code || ""}`);
    const repoSet = await request("POST", "/api/ticket-worktrees/repo", { team: "OPS", repo: root });
    check("ticket-worktrees-repos (readOnly): a POST /api/ticket-worktrees/repo answers 409 repos-newer",
      repoSet.status === 409 && repoSet.json?.error === "repos-newer", `${repoSet.status} ${repoSet.json?.error || ""}`);

    // writeThrough: a terminal's create and delete write the file through.
    const terminal = await harness.createTerminal();
    checkWrittenThrough("after a terminal create", (row, json) =>
      row.name !== "terminals" || (json.terminals || []).some((t) => t.id === terminal.id));

    // refuseNew: the claim is refused before any authorization check.
    const claim = await request("POST", `/api/terminals/${terminal.id}/claude-accounts`, { action: "claim" });
    check("claude-accounts (refuseNew): a claim answers 409, refused before authorization",
      claim.status === 409 && !/no longer (?:available|current)/.test(claim.json?.error || ""),
      `${claim.status} ${claim.json?.error || ""}`);
    await harness.deleteTerminal(terminal.id);
    checkWrittenThrough("after its delete", (row, json) =>
      row.name !== "terminals" || !(json.terminals || []).some((t) => t.id === terminal.id));

    // Past every debounced save (notifications, workspaces, tasks 1s; window
    // descriptions 1.5s).
    await sleep(2500);
    checkUnchanged("after its mutation and the save debounce", seeded);
    check("claude-accounts.json.initialized was not written", !fs.existsSync(initialized));
    // roundTrip: the boot load and the reads above left it alone; its save
    // route writes it at this version.
    checkRoundTrip("before its save", false, seeded);
    const saves = Object.fromEntries(await Promise.all(roundTrips.map(async (row) => [row.name, await ROUND_TRIP_SAVES[row.name](request)])));
    const failedSaves = Object.entries(saves).filter(([, r]) => r.status !== 200).map(([k, r]) => `${k} ${r.status}`);
    check("each roundTrip save route answered 200, without the body's extras",
      failedSaves.length === 0 && Object.values(saves).every((r) => r.json?.[BODY_EXTRA] === undefined), failedSaves.join(", "));
    checkRoundTrip("after its save", true);

    await checkCards("first boot");
    check("the server log never quotes a newer file's content", !harness.logs().includes(MARK));

    const before = shutdownLines(harness);
    await harness.stop();
    check("the stop ran the shutdown flush (one more [shutdown] exit= line)", shutdownLines(harness) === before + 1,
      `${before} -> ${shutdownLines(harness)}`);
    checkUnchanged("after the stop's flushStoresForExit", seeded);
    checkWrittenThrough("after the stop");
    checkRoundTrip("after the stop", true);
    check("nothing was moved aside (no .corrupt- copy)", corruptCopies(stateDir).length === 0, corruptCopies(stateDir).join(","));
    const backups = fs.existsSync(path.join(stateDir, "backups")) ? fs.readdirSync(path.join(stateDir, "backups")) : [];
    check("nothing was backed up (a newer file is never migrated)", backups.length === 0, backups.join(","));

    // A second boot on the same files: a roundTrip row the first boot saved is
    // current now, so it raises no card.
    const rewritten = new Set(roundTrips.filter((row) => readJson(fileOf(row))?.version === row.version));
    await harness.start();
    await pokeGcal();
    await checkCards("second boot", loaded.filter((row) => !rewritten.has(row)));
    checkWrittenThrough("after a second boot");
    checkRoundTrip("after a second boot", true);
    const again = shutdownLines(harness);
    await harness.stop();
    check("the second stop flushed too", shutdownLines(harness) === again + 1);
    checkUnchanged("after a second boot and stop", seeded);
    checkWrittenThrough("after the second stop");
    checkRoundTrip("after the second stop", true);
    // npm run open's mint on the newer api-launch.json writes it through: v+1
    // and the unknown field kept, the new nonce's hash appended.
    mintLaunchNonce(stateDir);
    const launch = readJson(path.join(stateDir, "api-launch.json"));
    check("api-launch (on demand): open's mint writes a newer file through (v+1, its field kept, one nonce added)",
      launch?.version === STATE_FILES.find((row) => row.name === "api-launch").version + 1 &&
        JSON.stringify(launch?.probeFutureField) === JSON.stringify(FUTURE) && launch?.nonces?.length === 1,
      launch ? `v${launch.version} ${launch.nonces?.length} nonces` : "unreadable");
    check("still nothing moved aside after a second boot", corruptCopies(stateDir).length === 0, corruptCopies(stateDir).join(","));
    check("the log never quotes a newer file's content, across both boots", !harness.logs().includes(MARK));
  } finally {
    await harness.shutdown();
    unregister();
  }
  // The fixture root stays registered: the exit hook sweeps whatever still
  // names it (argv or env: a shell's HOME) and removes it.
  finish("state-newer");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
